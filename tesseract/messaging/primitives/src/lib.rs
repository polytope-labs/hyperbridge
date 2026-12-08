// Copyright (C) Polytope Labs Ltd.
// SPDX-License-Identifier: Apache-2.0

// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
// 	http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

//! Traits and types required to compose the tesseract relayer

/// Log/tracing target for this crate.
pub const LOG_TARGET: &str = "messaging-primitives";
pub mod config;
#[cfg(feature = "testing")]
pub mod mocks;
pub mod queue;
pub mod serde_adapters;

use anyhow::anyhow;
use futures::{Stream, StreamExt};
pub use ismp::events::StateMachineUpdated;

/// `ProofAccepted` event from `pallet-beefy-consensus-proofs`. `new_set_id.is_some()`
/// indicates an authority-set rotation — treat as mandatory (must propagate to every
/// destination even when no user messages target it).
#[derive(Debug, Clone)]
pub struct ProofAccepted {
	pub height: u64,
	pub new_set_id: Option<u64>,
}

/// Names the slot an accepted BEEFY proof was stored under. The pallet keeps mandatory
/// and messaging proofs in separate offchain namespaces because a rotation may finalize a
/// head an earlier messaging proof already covered, so height alone is ambiguous.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProofKey {
	/// A messaging proof, keyed by the parachain height it advanced Hyperbridge to.
	Messaging(u64),
	/// A mandatory proof, keyed by the authority set id it rotated to.
	Rotation(u64),
}

/// Pulls the raw `payload.proof` bytes for an accepted BEEFY consensus proof.
/// Implementations live downstream: the relayer binary reads from HB's offchain
/// storage via RPC, but tests mock it. Callers wrap the returned bytes in a
/// [`ConsensusMessage`](ismp::messaging::ConsensusMessage).
#[async_trait::async_trait]
pub trait ConsensusProofSource: Send + Sync {
	/// Fetch the proof bytes stored under `key`.
	async fn fetch(&self, key: ProofKey) -> Result<Vec<u8>, anyhow::Error>;

	/// Return every stored rotation proof with `set_id > from_set_id`,
	/// ordered ascending by set_id. Used by outbound to catch a lagging EVM
	/// destination up across multiple authority-set epochs before submitting
	/// the current update — BEEFY verification on the destination rejects a
	/// messaging proof whose set_id is ahead of the locally-known authorities.
	///
	/// The default implementation returns an empty vec so mock / test
	/// implementations don't have to care.
	async fn rotation_proofs_from(
		&self,
		_from_set_id: u64,
	) -> Result<Vec<RotationProof>, anyhow::Error> {
		Ok(Vec::new())
	}
}

/// One entry of [`ConsensusProofSource::rotation_proofs_from`]: a rotation
/// proof plus the `(set_id, height)` it rotated the parachain to.
#[derive(Debug, Clone)]
pub struct RotationProof {
	/// The BEEFY authority set id the parachain rotated to.
	pub set_id: u64,
	/// The parachain height the proof advanced to.
	pub height: u64,
	/// Raw `payload.proof` bytes to wrap in a `ConsensusMessage`.
	pub proof: Vec<u8>,
}

/// BEEFY `ConsensusStateId` — matches the solidity `BEEFY_CONSENSUS_ID` and
/// `pallet_beefy_consensus_proofs::BEEFY_CONSENSUS_ID`.
pub const BEEFY_CONSENSUS_STATE_ID: [u8; 4] = *b"BEEF";

/// Receipt emitted by the outbound pipeline after a successful delivery of a
/// mandatory (authority-set rotation) consensus proof to a destination chain.
///
/// Trigger pushed by the outbound delivery task into the claim channel. The
/// claim task consumes these and, mirroring the fee accumulation pattern,
/// waits for Hyperbridge's consensus client for `destination` to verify a
/// destination block at or past `delivery_height`, then builds a state
/// proof of `EvmHost._epochs[set_id]`, signs with the EVM key, and
/// submits `pallet_ismp_relayer::claim_outbound_consensus_delivery_reward`.
#[derive(Debug, Clone)]
pub struct PendingConsensusDeliveryClaim {
	/// EVM destination chain the rotation was delivered to.
	pub destination: StateMachine,
	/// Destination block height at which the rotation was delivered (the
	/// block that contains the HandlerV2 transaction whose receipt has the
	/// `NewEpoch` log).
	pub delivery_height: u64,
	/// Authority set id brought in by the rotation.
	pub set_id: u64,
	/// Failed claim attempts so far.
	pub retry: RetryState,
}

/// Retry bookkeeping for a parked message or a pending reward claim.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct RetryState {
	/// Retry passes that already failed to deliver this message.
	pub attempts: u32,
	/// Unix seconds when the message was first parked, or when a claim first
	/// failed. Zero means a row written by an older build; the retry loop
	/// treats it as parked now.
	pub created_at: u64,
	/// Unix seconds before which the retry loop leaves the row alone.
	pub next_attempt_at: u64,
}

/// In-flight outbound request delivery reward claim.
///
/// Pushed by the outbound task after a hyperbridge-originated request is
/// delivered to `request.dest`. The claim task waits for Hyperbridge's
/// consensus client for the destination to verify `delivery_height`, builds
/// a state proof of `RequestReceipts[commitment]`, signs the claim message
/// with the destination's signing key, and submits
/// `pallet_ismp_relayer::claim_outbound_request_delivery_reward`.
///
/// Carries the full [`PostRequest`] so the on-chain extrinsic can hash it,
/// verify the source, and look up the reward by `request.from`. Supports
/// both EVM and substrate destinations.
#[derive(Debug, Clone)]
pub struct PendingRequestDeliveryClaim {
	/// The hyperbridge-originated request being claimed against.
	pub request: PostRequest,
	/// Destination block height at which the request was delivered.
	pub delivery_height: u64,
	/// Failed claim attempts so far.
	pub retry: RetryState,
}

impl PendingRequestDeliveryClaim {
	/// Destination chain the request was delivered to.
	pub fn destination(&self) -> StateMachine {
		self.request.dest
	}

	/// Hyperbridge-side commitment of the delivered request, derived from
	/// the request bytes. Computed locally with [`Hasher`] (keccak), which
	/// matches what hyperbridge runs on chain.
	pub fn commitment(&self) -> H256 {
		ismp::messaging::hash_request::<Hasher>(&ismp::router::Request::Post(self.request.clone()))
	}
}
use ismp::{
	consensus::{ConsensusStateId, StateCommitment, StateMachineHeight, StateMachineId},
	events::{Event, StateCommitmentVetoed},
	host::StateMachine,
	messaging::{hash_request, CreateConsensusState, Keccak256, Message},
	router::{PostRequest, Request},
};
use pallet_ismp_host_executive::HostParam;
pub use pallet_ismp_relayer::withdrawal::{Signature, WithdrawalProof};
use pallet_state_coprocessor::impls::GetRequestsWithProof;
use parity_scale_codec::{Decode, Encode};
use primitive_types::{H160, H256, U256};
use sp_crypto_hashing::keccak_256;
use std::{
	fmt::{Debug, Display, Formatter},
	ops::{Add, Mul},
	pin::Pin,
	sync::Arc,
	time::Duration,
};

use tracing::instrument;

/// Ideal Currency unit denominated in 18 decimals
#[derive(Copy, Clone, Default, Ord, PartialOrd, Eq, PartialEq)]
pub struct Cost(pub U256);

impl Mul<U256> for Cost {
	type Output = Cost;

	fn mul(self, rhs: U256) -> Self::Output {
		Cost(self.0 * rhs)
	}
}

impl Add<Cost> for Cost {
	type Output = Self;

	fn add(self, rhs: Cost) -> Self::Output {
		Cost(self.0 + rhs.0)
	}
}

impl Add<U256> for Cost {
	type Output = Self;

	fn add(self, rhs: U256) -> Self::Output {
		Cost(self.0 + rhs)
	}
}

impl Cost {
	pub fn display(&self, f: &mut Formatter<'_>) -> std::fmt::Result {
		let val_as_str = self.0.to_string();
		let mut characters = val_as_str.chars().collect::<Vec<_>>();
		// pad with zeros if length is less than 18
		if characters.len() <= 18 {
			let rem = 18 - characters.len();
			(0..=rem).into_iter().for_each(|_| characters.insert(0, '0'));
		}
		// Insert decimal point
		let pointer = characters.len().saturating_sub(18);
		characters.insert(pointer, '.');
		let value = characters.into_iter().collect::<String>();
		f.write_str(&value)
	}
}

impl Debug for Cost {
	fn fmt(&self, f: &mut Formatter<'_>) -> std::fmt::Result {
		self.display(f)
	}
}

impl Display for Cost {
	fn fmt(&self, f: &mut Formatter<'_>) -> std::fmt::Result {
		self.display(f)
	}
}

impl From<U256> for Cost {
	fn from(value: U256) -> Self {
		Cost(value)
	}
}

/// Why a simulated delivery did not do its work.
///
/// Only EVM providers fill this in — they have a call trace that names the
/// reverting frame. Other providers leave it `None` and keep the boolean.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SimulationFailure {
	/// The ISMP host, or the handler it exposes, refused the message before
	/// dispatching it. `permanent` means another attempt cannot help.
	HostRejected { reason: String, permanent: bool },
	/// The destination module's callback reverted. The host rolled the receipt
	/// back, so the message is worth another attempt until it goes stale.
	ModuleReverted { reason: String },
	/// Gas ran out in some frame, so the trace says nothing about the message.
	OutOfGas,
	/// Another failed or unusable trace.
	Unknown { reason: String },
}

impl Display for SimulationFailure {
	fn fmt(&self, f: &mut Formatter<'_>) -> std::fmt::Result {
		match self {
			SimulationFailure::HostRejected { reason, permanent } =>
				write!(f, "host rejected: {reason}{}", if *permanent { " (permanent)" } else { "" }),
			SimulationFailure::ModuleReverted { reason } => write!(f, "module reverted: {reason}"),
			SimulationFailure::OutOfGas => f.write_str("out of gas"),
			SimulationFailure::Unknown { reason } => write!(f, "unknown: {reason}"),
		}
	}
}

#[derive(Clone, Debug, Default)]
pub struct EstimateGasReturnParams {
	pub execution_cost: Cost,
	pub successful_execution: bool,
	/// Explains a `successful_execution == false`. Only EVM providers fill it in.
	pub failure: Option<SimulationFailure>,
}

/// Provides an interface for accessing new events and ISMP data on the chain which must be
/// relayed to the counterparty chain.

#[derive(Copy, Clone, Debug)]
pub struct Query {
	pub source_chain: StateMachine,
	pub dest_chain: StateMachine,
	pub nonce: u64,
	pub commitment: H256,
}

impl From<&Request> for Query {
	fn from(request: &Request) -> Self {
		Query {
			source_chain: request.source_chain(),
			dest_chain: request.dest_chain(),
			nonce: request.nonce(),
			commitment: hash_request::<Hasher>(request),
		}
	}
}

/// A type that should be returned when messages are submitted successfully.
///
/// Only requests are represented since the protocol no longer carries
/// `PostResponse`s (removed in #840) and `GetResponse` deliveries are
/// dispatched on-chain rather than surfaced back to the relayer for fee
/// accumulation.
#[derive(Debug, Clone, Copy)]
pub struct TxReceipt {
	pub query: Query,
	pub height: u64,
}

impl TxReceipt {
	pub fn height(&self) -> u64 {
		self.height
	}

	pub fn source(&self) -> StateMachine {
		self.query.source_chain
	}
}

/// A type that represents the location where state proof queries should be directed
#[derive(Debug, Clone)]
pub enum StateProofQueryType {
	/// Query the proof for these keys from the ismp module
	Ismp(Vec<Vec<u8>>),
	/// Query the proof for these keys from the global state
	Arbitrary(Vec<Vec<u8>>),
}

/// Chain-agnostic storage read target. The provider's [`IsmpProvider::query_storage`]
/// implementation chooses the appropriate access pattern (substrate `state_getStorage` vs EVM
/// `eth_getStorageAt`) based on the variant supplied.
#[derive(Debug, Clone)]
pub enum StorageKey {
	/// Full substrate pallet storage key (pallet prefix + item prefix + hashed map keys).
	Substrate(Vec<u8>),
	/// EVM contract storage slot, read via `eth_getStorageAt(contract, slot, latest)`.
	Evm {
		/// Contract address.
		contract: H160,
		/// 32-byte storage slot key.
		slot: H256,
	},
}

/// Cloneable error, used in place of `anyhow::Error`` which does not implement `Clone` required by
/// tokio::sync::broadcast
#[derive(Clone, Debug)]
pub struct StreamError(pub String);

impl From<StreamError> for anyhow::Error {
	fn from(value: StreamError) -> Self {
		anyhow!("{value:?}")
	}
}

impl From<anyhow::Error> for StreamError {
	fn from(value: anyhow::Error) -> Self {
		Self(format!("{value:?}"))
	}
}

/// Stream alias
pub type BoxStream<I> = Pin<Box<dyn Stream<Item = Result<I, StreamError>> + Send + 'static>>;

pub struct Hasher;

impl Keccak256 for Hasher {
	fn keccak256(bytes: &[u8]) -> H256 {
		keccak_256(bytes).into()
	}
}

/// One `EvmHost::NewEpoch(set_id, relayer)` log emitted by the destination
/// chain in response to a consensus delivery, attributed to this relayer.
///
/// `block_number` is the destination's block in which the log was emitted —
/// i.e. the block at which `_epochs[set_id]` was actually written to the
/// EvmHost contract. The outbound-claim task uses it as `delivery_height`
/// so the storage proof we build is over a height the destination has
/// already mined past, eliminating the prior race where we'd query the
/// destination's `finalized` head before the outbound tx had even landed.
#[derive(Debug, Clone, Copy)]
pub struct NewEpochEvent {
	pub set_id: u64,
	pub block_number: u64,
}

#[derive(Debug, Default)]
pub struct TxResult {
	pub receipts: Vec<TxReceipt>,
	pub unsuccessful: Vec<Message>,
	/// Every `EvmHost::NewEpoch(set_id, relayer)` log in this submission's
	/// receipts whose `relayer` matches `self.address()`. A single tx can
	/// carry several consensus messages (catch-up batches), and each one
	/// that lands a new authority set on chain emits its own log — each
	/// entry here earns a separate per-chain `OutboundConsensusDeliveryReward`.
	/// Always empty for non-EVM submissions and for EVM tx receipts with
	/// no matching `NewEpoch` log.
	///
	/// Each entry carries the destination block number that emitted the log,
	/// so the claim task can build its state proof at exactly that height
	/// (the slot is guaranteed populated there) instead of guessing a
	/// post-tx finalized head.
	pub new_epochs: Vec<NewEpochEvent>,
}

#[async_trait::async_trait]
pub trait IsmpProvider: ByzantineHandler + Send + Sync {
	/// Query the latest consensus state of a client
	async fn query_consensus_state(
		&self,
		at: Option<u64>,
		id: ConsensusStateId,
	) -> Result<Vec<u8>, anyhow::Error>;

	/// Query the latest height at which some state machine was last updated
	async fn query_latest_height(&self, id: StateMachineId) -> Result<u32, anyhow::Error>;

	/// Query the finalized latest height of this host
	async fn query_finalized_height(&self) -> Result<u64, anyhow::Error>;

	/// Query the State machine commitment at the provided height
	async fn query_state_machine_commitment(
		&self,
		height: StateMachineHeight,
	) -> Result<StateCommitment, anyhow::Error>;

	/// Query the timestamp at which the client was last updated
	async fn query_state_machine_update_time(
		&self,
		height: StateMachineHeight,
	) -> Result<Duration, anyhow::Error>;

	/// Query the challenge period for client
	async fn query_challenge_period(&self, id: StateMachineId) -> Result<Duration, anyhow::Error>;

	/// Query the latest timestamp for chain
	async fn query_timestamp(&self) -> Result<Duration, anyhow::Error>;

	/// Query a requests proof
	/// Return the scale encoded proof
	async fn query_requests_proof(
		&self,
		at: u64,
		keys: Vec<Query>,
		counterparty: StateMachine,
	) -> Result<Vec<u8>, anyhow::Error>;

	/// Query a membership proof for a batch of GetResponse commitments. Mirrors
	/// [`IsmpProvider::query_requests_proof`] but over the response mmr leaves.
	/// Only the coprocessor commits GetResponses, so other backends return an error.
	async fn query_responses_proof(
		&self,
		_at: u64,
		_commitments: Vec<H256>,
		_counterparty: StateMachine,
	) -> Result<Vec<u8>, anyhow::Error> {
		Err(anyhow!("query_responses_proof is not supported on {}", self.name()))
	}

	/// Query state proof for some keys, return scaled encoded proof
	async fn query_state_proof(
		&self,
		at: u64,
		keys: StateProofQueryType,
	) -> Result<Vec<u8>, anyhow::Error>;

	/// Fetch a raw storage value from the underlying chain. Substrate backends consume the
	/// [`StorageKey::Substrate`] variant as a full pallet storage key; EVM backends consume
	/// [`StorageKey::Evm`] as an `eth_getStorageAt(address, slot)` call. Providers return an
	/// error when asked for a variant they don't support.
	///
	/// `at` anchors the read at a specific block number (finalized is the
	/// typical caller intent). `None` defaults to the chain tip — callers
	/// racing with unfinalized reorgs should pass a finalized height.
	async fn query_storage(
		&self,
		_key: StorageKey,
		_at: Option<u64>,
	) -> Result<Option<Vec<u8>>, anyhow::Error> {
		Err(anyhow!("query_storage is not supported on {}", self.name()))
	}

	/// Query all ismp events on naive that can be processed for a [`StateMachineUpdated`]
	/// event on the counterparty
	async fn query_ismp_events(
		&self,
		previous_height: u64,
		event: StateMachineUpdated,
	) -> Result<Vec<Event>, anyhow::Error>;

	/// Name of this chain, used in logs.
	fn name(&self) -> String;

	/// State Machine Id for this client which would be it's state machine id
	/// on the counterparty chain
	fn state_machine_id(&self) -> StateMachineId;

	/// The address of the `IsmpHost` contract on this chain, for EVM
	/// destinations. Returns `None` for chains that don't expose an on-chain
	/// contract address (substrate). Used by the outbound-consensus claim
	/// task to derive the destination-side storage slot for
	/// `_stateCommitments[hbStateMachineId][rotation_height]`, which is
	/// what the pallet's state proof verifier looks up.
	fn ismp_host_contract(&self) -> Option<sp_core::H160>;

	/// Should return a numerical value for the max gas allowed for transactions in a block.
	fn block_max_gas(&self) -> u64;

	/// Should return the initial height at which events should be queried
	fn initial_height(&self) -> u64;

	/// Should return a numerical estimate of the gas to be consumed for a batch of messages.
	/// NOTE: Results must be returned in the same order as the messages
	async fn estimate_gas(
		&self,
		msg: Vec<Message>,
	) -> Result<Vec<EstimateGasReturnParams>, anyhow::Error>;

	/// Estimate gas for a list of messages where each non-consensus entry is
	/// simulated *together with* the supplied consensus prelude in the same
	/// batch call. Used by the outbound fan-out so per-message estimates
	/// reflect the light-client update that lands alongside them in the same
	/// tx — on EVM chains that's materially different from estimating the
	/// message against the pre-update state, because the state commitment
	/// the verifier reads is only written by the consensus call.
	///
	/// The default implementation ignores `prelude` and delegates to
	/// [`estimate_gas`] — substrate-family providers submit consensus and
	/// messages as separate pallet extrinsics rather than a batched call, so
	/// standalone estimation is already accurate there.
	async fn estimate_gas_batched(
		&self,
		prelude: Option<Message>,
		msgs: Vec<Message>,
	) -> Result<Vec<EstimateGasReturnParams>, anyhow::Error> {
		let _ = prelude;
		self.estimate_gas(msgs).await
	}

	/// Should return fee relayer would be recieving to relay a request mesage giving a hash
	/// (message commiment)
	/// Should return Erc20 standard type with 18 decimals value
	async fn query_request_fee_metadata(&self, hash: H256) -> Result<U256, anyhow::Error>;

	/// Should return the relayer delivered this request
	/// if it has been delivered
	async fn query_request_receipt(&self, _hash: H256) -> Result<Vec<u8>, anyhow::Error>;

	/// Should return the relayer delivered this response
	/// if it has been delivered
	async fn query_response_receipt(&self, _hash: H256) -> Result<Vec<u8>, anyhow::Error>;

	/// Return a stream that watches for updates to [`counterparty_state_id`], yields when new
	/// [`StateMachineUpdated`] event is observed for [`counterparty_state_id`]
	async fn state_machine_update_notification(
		&self,
		counterparty_state_id: StateMachineId,
	) -> Result<BoxStream<StateMachineUpdated>, anyhow::Error>;

	/// Return a stream of [`ProofAccepted`] events emitted by
	/// `pallet-beefy-consensus-proofs`. Only Hyperbridge runs this pallet — other
	/// providers fall back to the default implementation which errors.
	///
	/// The stream reads blocks after `from`, or after the finalized head when it is `None`, so
	/// proofs accepted while the relayer was down can be replayed.
	async fn proof_accepted_notification(
		&self,
		_from: Option<u64>,
	) -> Result<BoxStream<ProofAccepted>, anyhow::Error> {
		Err(anyhow!(
			"proof_accepted_notification is only supported on Hyperbridge substrate clients"
		))
	}

	/// Return a stream that watches for state machine commitment vetoes, starting at [`from`]
	/// yields when a [`StateCommitmentVetoed`] event is observed for [`height`]
	async fn state_commitment_vetoed_notification(
		&self,
		from: u64,
		height: StateMachineHeight,
	) -> BoxStream<StateCommitmentVetoed>;

	/// This should be used to submit new messages [`Vec<Message>`] from a counterparty chain to
	/// this chain.
	///
	/// Should only return Ok if the transaction was successfully inserted into a block.
	/// Should return a list of requests and responses that where successfully processed.
	///
	/// EVM implementations transparently dispatch through `IHandlerV2.batchCall` when
	/// the chain's handler contract supports it (one tx per call) and fall back to
	/// the legacy one-tx-per-message path otherwise; both are wire-compatible from
	/// the caller's perspective.
	///
	/// The substrate implementation sends all consensus messages of a call as one
	/// `handle_unsigned`. They are applied in order and atomically, so one invalid update
	/// rejects them all. Every other message goes as its own extrinsic.
	async fn submit(
		&self,
		messages: Vec<Message>,
		coprocessor: StateMachine,
	) -> Result<TxResult, anyhow::Error>;

	/// This method should return the key used to be used to query the state proof for the request
	/// commitment
	fn request_commitment_full_key(&self, commitment: H256) -> Vec<Vec<u8>>;

	/// This method should return the key used to be used to query the state proof for the request
	/// receipt
	fn request_receipt_full_key(&self, commitment: H256) -> Vec<Vec<u8>>;

	/// Relayer's address on this chain
	fn address(&self) -> Vec<u8>;

	/// Sign a prehashed message using the Relayer's private key
	fn sign(&self, msg: &[u8]) -> Signature;

	/// Set the initial height with the finalized height on counterparty
	async fn set_latest_finalized_height(
		&mut self,
		counterparty: Arc<dyn IsmpProvider>,
	) -> Result<(), anyhow::Error>;

	/// Set the initial consensus state for a given consensus state id on this chain
	async fn set_initial_consensus_state(
		&self,
		message: CreateConsensusState,
	) -> Result<(), anyhow::Error>;

	/// Temporary: Veto a misrepresentative state commiment at the provided height
	async fn veto_state_commitment(&self, height: StateMachineHeight) -> Result<(), anyhow::Error>;

	/// Fetch the host params for given state machine
	async fn query_host_params(
		&self,
		state_machine: StateMachine,
	) -> Result<HostParam, anyhow::Error>;

	/// The max number of concurrent queries that can be made to the rpc node
	fn max_concurrent_queries(&self) -> usize {
		10
	}

	async fn fee_token_decimals(&self) -> Result<u8, anyhow::Error>;
}

/// Provides an interface for handling byzantine behaviour. Implementations of this should watch for
/// eclipse attacks, as well as invalid state transitions.
#[async_trait::async_trait]
pub trait ByzantineHandler {
	/// Check the state machine update event for byzantine behaviour and challenge it.
	async fn check_for_byzantine_attack(
		&self,
		coprocessor: StateMachine,
		counterparty: Arc<dyn IsmpProvider>,
		challenge_event: StateMachineUpdated,
	) -> Result<(), anyhow::Error>;

	/// Return a stream that watches for updates to [`counterparty_state_id`], yields when new
	/// [`Vec<StateMachineUpdated>`] event is observed for [`counterparty_state_id`]
	async fn state_machine_updates(
		&self,
		counterparty_state_id: StateMachineId,
	) -> Result<BoxStream<Vec<StateMachineUpdated>>, anyhow::Error>;
}

/// Provides an interface for the chain to the relayer core for submitting Ismp messages as well as
#[async_trait::async_trait]
pub trait IsmpHost: Send + Sync {
	/// Begin the task of submitting [`ConsensusMessage`](ismp::messaging::ConsensusMessage) to the
	/// counterparty chain. Implementations are free to submit these messages however frequently
	/// they like. This method should never return unless it encounters an unrecoverable error, in
	/// which case the consensus relayer will be shut down.
	async fn start_consensus(
		&self,
		counterparty: Arc<dyn IsmpProvider>,
	) -> Result<(), anyhow::Error>;

	/// Query the trusted, intitial consensus state for this host
	async fn query_initial_consensus_state(
		&self,
	) -> Result<Option<CreateConsensusState>, anyhow::Error>;

	/// Return the instance of the [`IsmpProvider`] associated with this host
	fn provider(&self) -> Arc<dyn IsmpProvider>;

	/// Advance the counterparty's state machine height for this host's chain
	/// to at least `target_height` by submitting a consensus proof. Used by
	/// the manual claim command when the counterparty has fallen behind a
	/// delivery height and cannot update on its own (e.g. Polkadot Hub when
	/// parachain inherents are absent). The default is a no-op; only parachain
	/// hosts override this.
	async fn advance_counterparty_to(
		&self,
		_counterparty: Arc<dyn IsmpProvider>,
		_target_height: u64,
	) -> anyhow::Result<()> {
		Ok(())
	}
}

#[async_trait::async_trait]
pub trait HyperbridgeClaim {
	async fn available_amount(
		&self,
		_client: Arc<dyn IsmpProvider>,
		_chain: &StateMachine,
	) -> anyhow::Result<U256> {
		Ok(U256::from(0))
	}
	async fn accumulate_fees(&self, proof: WithdrawalProof) -> anyhow::Result<()>;
	async fn withdraw_funds(
		&self,
		client: Arc<dyn IsmpProvider>,
		chain: StateMachine,
	) -> anyhow::Result<Vec<WithdrawFundsResult>>;
	/// Check if this commitment has been claimed
	async fn check_claimed(&self, commitment: H256) -> anyhow::Result<bool>;
	/// Current relayer signature nonce stored on Hyperbridge for this `(address, chain)`
	/// pair. Used to pin a beneficiary redirect signature to one accumulate call.
	async fn relayer_nonce(&self, address: Vec<u8>, chain: StateMachine) -> anyhow::Result<u64>;
}

/// Submit `pallet-fishermen` blacklist extrinsics. Implemented only on the hyperbridge
/// substrate client — these calls have no meaning on EVM providers — so the trait is kept
/// off `IsmpProvider` and parallels the [`HyperbridgeClaim`] / [`HandleGetResponse`] split.
#[async_trait::async_trait]
pub trait FishermanClaim {
	/// Submit a `pallet-fishermen::blacklist_dispute_game` extrinsic. Used by the off-chain
	/// fisherman watcher to permanently blacklist an opstack dispute-game proxy that an L2
	/// RPC quorum has identified as fraudulent.
	async fn blacklist_dispute_game(
		&self,
		state_machine_id: StateMachineId,
		proxy: H160,
	) -> Result<(), anyhow::Error>;

	/// Submit a `pallet-fishermen::blacklist_arbitrum_claim` extrinsic. Used by the off-chain
	/// fisherman watcher to permanently blacklist an arbitrum claim hash (BoLD `assertionHash`
	/// or the Orbit derived hash).
	async fn blacklist_arbitrum_claim(
		&self,
		state_machine_id: StateMachineId,
		claim: H256,
	) -> Result<(), anyhow::Error>;
}

#[async_trait::async_trait]
pub trait HandleGetResponse {
	async fn submit_get_response(&self, _msg: GetRequestsWithProof) -> anyhow::Result<()> {
		Ok(())
	}

	async fn dry_run_submission(&self, _msg: GetRequestsWithProof) -> anyhow::Result<()> {
		Ok(())
	}
}

#[derive(Encode, Decode, Clone)]
pub struct WithdrawFundsResult {
	/// Post request emitted by the withdraw request
	pub post: PostRequest,
	/// Block height at which the post request was emitted
	pub block: u64,
}

#[derive(Clone, Debug)]
pub struct NonceProvider {
	nonce: Arc<tokio::sync::Mutex<u64>>,
}

impl NonceProvider {
	pub fn new(nonce: u64) -> Self {
		Self { nonce: Arc::new(tokio::sync::Mutex::new(nonce)) }
	}

	pub async fn get_nonce(&self) -> u64 {
		let mut guard = self.nonce.lock().await;
		let nonce = *guard;
		*guard = nonce + 1;
		nonce
	}

	pub async fn read_nonce(&self) -> u64 {
		let guard = self.nonce.lock().await;
		let nonce = *guard;
		nonce
	}
}

pub async fn wait_for_challenge_period(
	client: Arc<dyn IsmpProvider>,
	last_consensus_update: Duration,
	counterparty_state_id: StateMachineId,
) -> anyhow::Result<()> {
	let challenge_period = client.query_challenge_period(counterparty_state_id).await?;
	if challenge_period != Duration::ZERO {
		log::info!(
			target: LOG_TARGET, "Waiting for challenge period {challenge_period:?} for {} on {}",
			counterparty_state_id.state_id,
			client.name()
		);
	}

	tokio::time::sleep(challenge_period).await;
	let current_timestamp = client.query_timestamp().await?;
	let mut delay = current_timestamp.saturating_sub(last_consensus_update);

	while delay <= challenge_period {
		tokio::time::sleep(challenge_period - delay).await;
		let current_timestamp = client.query_timestamp().await?;
		delay = current_timestamp.saturating_sub(last_consensus_update);
	}
	Ok(())
}

#[instrument(name = "Waiting for state machine update on hyperbridge", skip_all)]
pub async fn wait_for_state_machine_update(
	state_id: StateMachineId,
	hyperbridge: Arc<dyn IsmpProvider>,
	counterparty: Arc<dyn IsmpProvider>,
	height: u64,
) -> anyhow::Result<u64> {
	tracing::debug!(
		target: LOG_TARGET,
		?state_id,
		height,
		"querying hyperbridge for latest state machine height",
	);
	let latest_height = hyperbridge.query_latest_height(state_id).await?.into();
	if latest_height >= height {
		observe_challenge_period(counterparty, hyperbridge, latest_height).await?;
		return Ok(latest_height);
	}

	let mut stream = hyperbridge.state_machine_update_notification(state_id).await?;

	while let Some(res) = stream.next().await {
		match res {
			Ok(event) =>
				if event.latest_height >= height {
					return Ok(event.latest_height);
				},
			Err(err) => {
				log::error!(target: LOG_TARGET, "State machine update stream returned an error {err:?}")
			},
		}
	}

	Err(anyhow::anyhow!("State Machine update stream returned None"))
}

#[instrument(name = "Waiting for challenge period to elapse on hyperbridge", skip_all)]
pub async fn observe_challenge_period(
	chain: Arc<dyn IsmpProvider>,
	hyperbridge: Arc<dyn IsmpProvider>,
	height: u64,
) -> anyhow::Result<()> {
	let height = StateMachineHeight { id: chain.state_machine_id(), height };
	let last_consensus_update = hyperbridge.query_state_machine_update_time(height).await?;
	wait_for_challenge_period(hyperbridge, last_consensus_update, chain.state_machine_id()).await?;
	Ok(())
}
