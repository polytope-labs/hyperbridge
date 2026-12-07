// Copyright (C) 2023 Polytope Labs.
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

/// Log/tracing target for this crate.
pub const LOG_TARGET: &str = "messaging-substrate";

use anyhow::Context;
use std::sync::Arc;

use polkadot_sdk::sp_core::{bytes::from_hex, sr25519, Pair};
use serde::{Deserialize, Serialize};
use subxt::{
	backend::legacy::LegacyRpcMethods,
	config::{ExtrinsicParams, HashFor, Header},
	ext::subxt_rpcs::RpcClient,
	tx::DefaultParams,
	utils::{AccountId32, MultiSignature, H256},
	OnlineClient,
};

use ismp::{consensus::ConsensusStateId, host::StateMachine};
use pallet_ismp::child_trie::{
	request_commitment_storage_key, request_receipt_storage_key, response_receipt_storage_key,
};
use substrate_state_machine::HashAlgorithm;
use tesseract_primitives::{IsmpProvider, StateMachineUpdated, StreamError};

pub use crate::provider::system_events_key;

mod byzantine;
pub mod calls;
pub mod config;
pub mod extrinsic;
mod provider;
pub mod registry;

#[cfg(feature = "testing")]
mod testing;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SubstrateConfig {
	/// Hyperbridge network. When omitted, [`SubstrateClient::new`]
	/// derives it from `system_chain` + `ParachainInfo::parachainId` via
	/// [`crate::registry::fetch_state_machine`].
	#[serde(default, with = "tesseract_primitives::serde_adapters::option_state_machine")]
	pub state_machine: Option<StateMachine>,
	/// The hashing algorithm that substrate chain uses.
	pub hashing: Option<HashAlgorithm>,
	/// Consensus state id
	pub consensus_state_id: Option<String>,
	/// Websocket RPC url for the chain
	pub rpc_ws: String,
	/// Maximum size in bytes for the rpc payloads, both requests & responses.
	pub max_rpc_payload_size: Option<u32>,
	/// Relayer account seed. When omitted, the chain runs in inbound-only
	/// mode: events are read but no extrinsics are submitted on this chain,
	/// so it's excluded from outbound delivery and fee withdrawal.
	#[serde(default)]
	pub signer: Option<String>,
	/// Initial height from which to start querying messages
	pub initial_height: Option<u64>,
	/// Max concurrent rpc requests allowed
	pub max_concurent_queries: Option<u64>,
	/// Frequency at which state machine updates will be queried in seconds
	pub poll_interval: Option<u64>,
	/// Decimals for the fee token on this substrate chain
	pub fee_token_decimals: Option<u8>,
}

impl SubstrateConfig {
	/// Returns the resolved `state_machine`. Panics if the config has not
	/// been resolved via [`SubstrateConfig::resolve`].
	pub fn state_machine(&self) -> StateMachine {
		self.state_machine.expect(
			"SubstrateConfig::state_machine called before resolve(); the parser must call \
			 SubstrateConfig::resolve / AnyConfig::resolve before any consumer reads this field",
		)
	}

	/// Fill in `state_machine` from the chain RPC and derive
	/// `consensus_state_id` from the network when the operator left them
	/// unset. Returns a new config with both guaranteed `Some(...)`;
	/// explicit values are preserved untouched.
	pub async fn resolve(self) -> anyhow::Result<Self> {
		let state_machine = crate::registry::fetch_state_machine(&self.rpc_ws).await?;
		let consensus_state_id = match self.consensus_state_id.clone() {
			Some(s) => s,
			None => match state_machine {
				StateMachine::Kusama(_) => "PAS0".into(),
				StateMachine::Polkadot(_) => "DOT0".into(),
				other =>
					return Err(anyhow::anyhow!(
					"no default consensus_state_id for {other:?}; set consensus_state_id explicitly"
				)),
			},
		};
		Ok(Self {
			state_machine: Some(state_machine),
			consensus_state_id: Some(consensus_state_id),
			..self
		})
	}
}

/// Core substrate client.
pub struct SubstrateClient<C: subxt::Config> {
	/// Subxt client for the substrate chain
	pub client: OnlineClient<C>,
	/// Legacy subxt rpc client
	pub rpc: LegacyRpcMethods<C>,
	/// Raw rpc client
	pub rpc_client: RpcClient,
	/// Consensus state Id
	consensus_state_id: ConsensusStateId,
	/// State machine Identifier for this client.
	state_machine: StateMachine,
	/// The hashing algorithm that substrate chain uses.
	hashing: HashAlgorithm,
	/// Private key of the signing account. For chains the operator did not
	/// configure a signer for, this is freshly generated. The relayer's
	/// `outbound_enabled()` filter keeps signer-less chains out of any task
	/// that would actually broadcast an extrinsic, so the dummy is never
	/// used to send anything.
	pub signer: sr25519::Pair,
	/// Public Address
	pub address: Vec<u8>,
	/// Initial height from which to start querying messages
	initial_height: u64,
	/// Max concurrent rpc requests allowed
	max_concurent_queries: Option<u64>,
	/// Producer for state machine updated stream
	state_machine_update_sender: Arc<
		tokio::sync::Mutex<
			Option<tokio::sync::broadcast::Sender<Result<StateMachineUpdated, StreamError>>>,
		>,
	>,
	/// Substrate config
	config: SubstrateConfig,
	/// Keeps the metadata current until the last clone of the client is dropped.
	runtime_updater: Arc<RuntimeUpdater>,
}

/// Follows runtime upgrades so the client's metadata and runtime version stay current. subxt
/// already resubscribes when the socket drops, so the updater only starts again after an error,
/// backing off up to [`RuntimeUpdater::MAX_BACKOFF`]. It stops when dropped.
struct RuntimeUpdater(tokio::task::AbortHandle);

impl RuntimeUpdater {
	const MAX_BACKOFF: std::time::Duration = std::time::Duration::from_secs(600);

	fn spawn<C: subxt::Config>(client: &OnlineClient<C>) -> Self {
		let updater = client.updater();
		let task = tokio::spawn(async move {
			let mut backoff = std::time::Duration::from_secs(5);
			loop {
				if let Err(err) = updater.perform_runtime_updates().await {
					log::warn!(target: LOG_TARGET, "runtime update subscription failed: {err:?}");
				}
				tokio::time::sleep(backoff).await;
				backoff = (backoff * 2).min(Self::MAX_BACKOFF);
			}
		});
		Self(task.abort_handle())
	}
}

impl Drop for RuntimeUpdater {
	fn drop(&mut self) {
		self.0.abort();
	}
}

impl<C> SubstrateClient<C>
where
	C: subxt::Config + Send + Sync + Clone,
	C::Signature: From<MultiSignature> + Send + Sync,
	C::AccountId: From<AccountId32> + Into<C::Address> + Clone + 'static + Send + Sync,
	<C::ExtrinsicParams as ExtrinsicParams<C>>::Params: Send + Sync + DefaultParams,
	H256: From<HashFor<C>>,
{
	pub async fn new(config: SubstrateConfig) -> Result<Self, anyhow::Error> {
		let config_clone = config.clone();
		let max_rpc_payload_size = config.max_rpc_payload_size.unwrap_or(300u32 * 1024 * 1024);
		let (client, rpc_client) =
			subxt_utils::client::ws_client::<C>(&config.rpc_ws, max_rpc_payload_size).await?;
		let rpc = LegacyRpcMethods::<C>::new(rpc_client.clone());

		// If latest height of the state machine on the counterparty is not provided in config
		// Set it to the latest parachain height
		let initial_height = if let Some(initial_height) = config.initial_height {
			initial_height
		} else {
			rpc.chain_get_header(None)
				.await?
				.expect("block header should be available")
				.number()
				.into()
		};
		// If the operator configured a signer, parse it; otherwise generate a
		// throwaway one so all the signer-shaped fields downstream still
		// type-check. Inbound-only chains never reach a path that signs,
		// because the relayer's `outbound_enabled()` filter keeps them out
		// of outbound and fee-withdrawal tasks before any signing call.
		let signer = match config.signer.as_deref() {
			Some(raw) => {
				let bytes = from_hex(raw).context("Signer must be a valid hex-encoded String")?;
				sr25519::Pair::from_seed_slice(&bytes)?
			},
			None => sr25519::Pair::generate().0,
		};
		let address = signer.public().0.to_vec();
		let mut consensus_state_id: ConsensusStateId = Default::default();
		consensus_state_id.copy_from_slice(config.consensus_state_id.expect("Resolved").as_bytes());

		let runtime_updater = Arc::new(RuntimeUpdater::spawn(&client));

		Ok(Self {
			runtime_updater,
			client,
			rpc,
			rpc_client,
			consensus_state_id,
			state_machine: config.state_machine.expect("Resolved"),
			hashing: config_clone.hashing.clone().unwrap_or(HashAlgorithm::Keccak),
			signer,
			address,
			initial_height,
			max_concurent_queries: config.max_concurent_queries,
			state_machine_update_sender: Arc::new(tokio::sync::Mutex::new(None)),
			config: config_clone,
		})
	}

	pub fn signer(&self) -> sr25519::Pair {
		self.signer.clone()
	}

	/// Resolved state machine identifier for this client.
	pub fn state_machine(&self) -> StateMachine {
		self.state_machine
	}

	/// Resolved consensus state identifier for this client.
	pub fn consensus_state_id(&self) -> ConsensusStateId {
		self.consensus_state_id
	}

	pub fn account(&self) -> C::AccountId {
		let binding = self.signer.public();
		let public_key_slice: &[u8] = binding.as_ref();

		let public_key_array: [u8; 32] =
			public_key_slice.try_into().expect("Public key must be 32 bytes");

		let account_id = subxt::utils::AccountId32::from(public_key_array);

		account_id.into()
	}

	pub async fn set_latest_finalized_height(
		&mut self,
		counterparty: Arc<dyn IsmpProvider>,
	) -> Result<(), anyhow::Error> {
		let name = counterparty.name();
		if self.config.initial_height.is_none() {
			self.initial_height = self.query_finalized_height().await?.into();
		}
		log::info!(
			target: LOG_TARGET, "Initialized height for {:?}->{name} at {}",
			self.state_machine,
			self.initial_height
		);
		Ok(())
	}

	pub fn req_commitments_key(&self, commitment: H256) -> Vec<u8> {
		request_commitment_storage_key(commitment)
	}

	pub fn req_receipts_key(&self, commitment: H256) -> Vec<u8> {
		request_receipt_storage_key(commitment)
	}

	pub fn res_receipt_key(&self, commitment: H256) -> Vec<u8> {
		response_receipt_storage_key(commitment)
	}
}

impl<C: subxt::Config> Clone for SubstrateClient<C> {
	fn clone(&self) -> Self {
		Self {
			client: self.client.clone(),
			rpc: self.rpc.clone(),
			rpc_client: self.rpc_client.clone(),
			consensus_state_id: self.consensus_state_id,
			state_machine: self.state_machine,
			hashing: self.hashing.clone(),
			signer: self.signer.clone(),
			address: self.address.clone(),
			initial_height: self.initial_height,
			max_concurent_queries: self.max_concurent_queries,
			state_machine_update_sender: self.state_machine_update_sender.clone(),
			config: self.config.clone(),
			runtime_updater: self.runtime_updater.clone(),
		}
	}
}
