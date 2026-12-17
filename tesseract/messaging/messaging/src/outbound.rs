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

use std::{
	collections::{BTreeMap, BTreeSet, HashMap},
	sync::Arc,
};

use anyhow::{anyhow, Context as _};
use codec::{Decode, Encode};
use futures::{stream::FuturesUnordered, FutureExt, StreamExt};
use ismp::{
	consensus::{StateMachineHeight, StateMachineId},
	events::Event,
	host::StateMachine,
	messaging::{hash_request, ConsensusMessage, Message},
	router::{PostRequest, Request},
};
use primitive_types::H256;
use tesseract_primitives::{
	config::RelayerConfig, ConsensusProofSource, Hasher, IsmpHost, IsmpProvider, NewEpochEvent,
	PendingRequestDeliveryClaim, ProofAccepted, ProofKey, RotationProof, StateMachineUpdated,
	TxReceipt, BEEFY_CONSENSUS_STATE_ID,
};
use tesseract_substrate::{config::KeccakSubstrateChain, SubstrateClient};
use tokio::sync::mpsc::Sender;
use tracing::Instrument;
use transaction_fees::{unix_now, ParkedMessage, RetryState, TransactionPayment};

use crate::events::{
	filter_events, is_explicitly_filtered, is_retry_module, translate_events_to_messages,
};

/// Log/tracing target for the outbound pipeline.
const LOG_TARGET: &str = concat!("messaging", "-outbound");

/// Checkpoint dest for the newest proof height the outbound fan-out has read. Each destination
/// also keeps its own cursor under [`dest_checkpoint`]. It falls behind this one while that
/// destination's events can't be read or translated, or while it is left out of the config, but
/// never by more than [`MAX_CURSOR_LAG`] blocks.
const OUTBOUND_CHECKPOINT_DEST: &str = "outbound";

/// How many Hyperbridge blocks a destination's cursor may fall behind the newest proof. Past this
/// its unread range is given up, so a destination that was down for long, or left out of the
/// config, doesn't make every proof read a huge range.
const MAX_CURSOR_LAG: u64 = 1_000;

/// Where the `ProofAccepted` stream starts at startup, so proofs accepted since the checkpoint are
/// replayed, but never more than [`MAX_CURSOR_LAG`] blocks behind the finalized head.
fn replay_from(latest: u64, finalized: u64) -> u64 {
	latest.max(finalized.saturating_sub(MAX_CURSOR_LAG))
}

/// Messaging proofs at or below the checkpoint were relayed already. Rotations are always relayed:
/// the pallet accepts rotations that don't advance the parachain height while it is stalled, and
/// one accepted just after a first start attests a height below the head the checkpoint starts
/// at. A rotation a destination already has is skipped by [`rotation_landed`].
fn needs_relaying(proof: &ProofAccepted, latest: u64) -> bool {
	proof.height > latest || proof.new_set_id.is_some()
}

fn dest_checkpoint(dest: StateMachine) -> String {
	format!("{OUTBOUND_CHECKPOINT_DEST}-{dest}")
}

/// Cap on consensus proofs bundled into a single `submit` call. EVM destinations
/// enforce calldata and gas limits that a large rotation catch-up would blow
/// through — three BEEFY proofs is the empirical ceiling that still fits under
/// mainnet block gas on the hottest destinations.
const MAX_CONSENSUS_PROOFS_PER_BATCH: usize = 3;

// BEEFY consensus-proof wire prefix bytes, mirroring
// `pallet_beefy_consensus_proofs::types::{PROOF_TYPE_NAIVE, PROOF_TYPE_SP1}`.
const PROOF_TYPE_NAIVE: u8 = 0x00;
const PROOF_TYPE_SP1: u8 = 0x01;

/// Re-encode a BEEFY consensus proof into canonical ABI before it is sent to an
/// EVM destination.
///
/// `pallet-beefy-consensus-proofs` archives the submitter's *original* wire bytes
/// for the first proof of each rotation/messaging slot, not a re-encoding of the
/// value it verified. Its alloy decoder ignores dirty ABI padding (a `uint8` etc.
/// keeps only its low byte), so a submitter can flip a leading padding byte and
/// still pass verification, while the destination's Solidity `abi.decode` runs the
/// type validator solc inserts and reverts on the same bytes with empty
/// returndata. A single such byte in an archived rotation would freeze every EVM
/// destination that catches up through it (HYPERBR-2512).
///
/// The proof was already verified on Hyperbridge, so decoding it here and
/// re-encoding with `abi_encode_params` yields the identical typed value with
/// canonical (zero) padding — idempotent for an honest proof, and healing for a
/// poisoned one. Any proof we cannot decode (unknown type byte, truncated bytes)
/// is forwarded unchanged; canonicalisation is best-effort and never blocks
/// delivery.
fn canonicalize_beefy_proof(proof: &[u8]) -> Vec<u8> {
	use alloy_sol_types::{SolType, SolValue};

	let Some((&proof_type, payload)) = proof.split_first() else { return proof.to_vec() };
	let canonical = match proof_type {
		PROOF_TYPE_SP1 =>
			<ismp_abi::sp1_beefy::SP1Beefy::SP1BeefyProof as SolType>::abi_decode_params(payload)
				.ok()
				.map(|value| [&[PROOF_TYPE_SP1], value.abi_encode_params().as_slice()].concat()),
		PROOF_TYPE_NAIVE =>
			<ismp_abi::ecdsa_beefy::BeefyConsensusProof as SolType>::abi_decode_params(payload)
				.ok()
				.map(|value| [&[PROOF_TYPE_NAIVE], value.abi_encode_params().as_slice()].concat()),
		_ => None,
	};

	match canonical {
		Some(bytes) if bytes != proof => {
			tracing::debug!(
				target: LOG_TARGET,
				proof_type,
				"re-encoded non-canonical BEEFY proof before dispatch",
			);
			bytes
		},
		Some(bytes) => bytes,
		None => proof.to_vec(),
	}
}

/// The on-chain allowlist of `(destination, source_module_id)` pairs that earn a relayer reward.
/// `None` when it can't be read, which callers take as not filtering this time.
pub(crate) async fn incentivized_modules(
	hyperbridge: &SubstrateClient<KeccakSubstrateChain>,
) -> Option<Arc<BTreeSet<Vec<u8>>>> {
	match hyperbridge.incentivized_outbound_request_modules().await {
		Ok(set) => Some(Arc::new(set)),
		Err(err) => {
			tracing::warn!(
				target: LOG_TARGET,
				?err,
				"incentivized_outbound_request_modules fetch failed; not filtering this cycle",
			);
			None
		},
	}
}

pub async fn run(
	hyperbridge: Arc<dyn IsmpProvider>,
	hyperbridge_sub: SubstrateClient<KeccakSubstrateChain>,
	destinations: BTreeMap<StateMachine, Arc<dyn IsmpProvider>>,
	proof_source: Arc<dyn ConsensusProofSource>,
	relayer_config: RelayerConfig,
	client_map: HashMap<StateMachine, Arc<dyn IsmpProvider>>,
	fee_senders: HashMap<StateMachine, Sender<Vec<TxReceipt>>>,
	claim_tx_payment: Option<Arc<TransactionPayment>>,
) -> Result<(), anyhow::Error> {
	let hb_state_machine_id = hyperbridge.state_machine_id();
	let coprocessor = hb_state_machine_id.state_id;
	let source_name = hyperbridge.name();
	let source = hb_state_machine_id.state_id.to_string();
	let mut latest: u64 = match claim_tx_payment.as_ref() {
		Some(tx_payment) =>
			crate::resume_height(
				tx_payment,
				&source,
				OUTBOUND_CHECKPOINT_DEST,
				hyperbridge.initial_height(),
			)
			.await?,
		// Without a database the cursors start at `initial_height()`, and no checkpoint is read
		// or written.
		None => hyperbridge.initial_height(),
	};
	crate::metrics::proof_accepted(latest);
	let mut cursors = BTreeMap::new();
	for dest in destinations.keys() {
		let start = match claim_tx_payment.as_ref() {
			Some(tx_payment) =>
				crate::resume_height(tx_payment, &source, &dest_checkpoint(*dest), latest).await?,
			None => latest,
		};
		cursors.insert(*dest, start);
	}

	// Proofs accepted since the checkpoint are replayed, so messages that already have a proof are
	// relayed right away instead of waiting for the next one.
	let finalized = hyperbridge.query_finalized_height().await?;
	let mut stream = hyperbridge
		.proof_accepted_notification(Some(replay_from(latest, finalized)))
		.await?;

	tracing::info!(target: LOG_TARGET, source = %source_name, ?cursors, "Subscribed to Beefy Proof Notifications");

	// Startup catch-up: before draining the live stream, walk every
	// destination once and try to land any mandatory rotation proofs
	// the destination is behind on. This covers the case where the
	// relayer was offline through one or more authority-set rotations —
	// without this pass, the destination's BEEFY light client stays at
	// the old set_id, every subsequent messaging proof's signature
	// verification fails, and the relayer can't deliver until a fresh
	// mandatory proof arrives on Hyperbridge.
	//
	// Subscription happens before this call so live `ProofAccepted`
	// events buffer in the stream while catch-up runs. Each
	// `catch_up_rotations` invocation is idempotent on the
	// `_epochs[set_id]` slot, so the per-proof catch-up inside
	// `submit_for_dest` will see "dest already current" and return an
	// empty vec the first time it fires after this. `current_set_id =
	// None` means "no in-flight rotation to filter out" — every
	// rotation the destination is behind on is eligible.
	{
		let mut startup_tasks = FuturesUnordered::new();
		for dest in destinations.values() {
			let hb = hyperbridge.clone();
			let dest = dest.clone();
			let proof_source = proof_source.clone();
			let claim_tx_payment = claim_tx_payment.clone();
			let dest_name = dest.name();
			let dest_state_machine = dest.state_machine_id().state_id;
			startup_tasks.push(
				async move {
					let result = catch_up_rotations(&hb, &dest, &proof_source, None).await;
					(dest_name, dest_state_machine, result, claim_tx_payment)
				}
				.boxed(),
			);
		}
		while let Some((dest_name, dest_state_machine, result, claim_tx_payment)) =
			startup_tasks.next().await
		{
			match result {
				Ok(new_epochs) =>
					if !new_epochs.is_empty() {
						tracing::info!(
							target: LOG_TARGET,
							source = %source_name,
							dest = %dest_name,
							rotations = new_epochs.len(),
							"startup rotation catch-up landed rotations",
						);
						forward_consensus_delivery_claims(
							&dest_name,
							dest_state_machine,
							new_epochs,
							&claim_tx_payment,
						)
						.await;
					},
				Err(err) => {
					tracing::warn!(
						target: LOG_TARGET,
						source = %source_name,
						dest = %dest_name,
						?err,
						"startup rotation catch-up failed; proceeding to stream loop",
					);
				},
			}
		}
	}

	while let Some(item) = stream.next().await {
		let accepted: ProofAccepted = match item {
			Ok(ev) => ev,
			Err(err) => {
				tracing::error!(target: LOG_TARGET, source = %source_name, ?err, "proof_accepted stream error");
				continue;
			},
		};

		if !needs_relaying(&accepted, latest) {
			continue;
		}
		let new_height = accepted.height;
		let is_mandatory = accepted.new_set_id.is_some();
		let new_set_id = accepted.new_set_id;

		// A rotation below the checkpoint is relayed on its own. Its proof can't carry messages
		// above its height, and the checkpoint and cursors don't move back.
		let rotation_only = new_height < latest;
		let synth = StateMachineUpdated {
			state_machine_id: hb_state_machine_id,
			latest_height: new_height,
		};

		let events = if rotation_only {
			Ok(Vec::new())
		} else {
			hyperbridge.query_ismp_events(latest, synth).await
		};
		let events = match events {
			Ok(events) => events,
			Err(err) => {
				tracing::error!(
					target: LOG_TARGET,
					source = %source_name,
					cursor = latest,
					to = new_height,
					?err,
					"query_ismp_events failed",
				);
				continue;
			},
		};

		let proof_key = new_set_id.map_or(ProofKey::Messaging(new_height), ProofKey::Rotation);
		let proof_bytes = match proof_source.fetch(proof_key).await {
			Ok(bytes) => bytes,
			Err(err) => {
				tracing::error!(
					target: LOG_TARGET,
					source = %source_name,
					height = new_height,
					set_id = ?new_set_id,
					?err,
					"proof fetch failed",
				);
				continue;
			},
		};

		tracing::info!(
			target: LOG_TARGET,
			source = %source_name,
			height = new_height,
			set_id = ?new_set_id,
			mandatory = is_mandatory,
			events = events.len(),
			"Received New Beefy Proof",
		);

		// Fetched once per BEEFY notification so governance updates take effect
		// within one cycle (~6s on hyperbridge).
		let incentivized = incentivized_modules(&hyperbridge_sub).await;

		let mut tasks = FuturesUnordered::new();
		for (dest, cursor) in cursors.iter_mut() {
			if latest.saturating_sub(*cursor) > MAX_CURSOR_LAG {
				tracing::warn!(
					target: LOG_TARGET,
					source = %source_name,
					%dest,
					cursor = *cursor,
					latest,
					"destination fell too far behind; giving up its unread events",
				);
				*cursor = latest;
			}
		}

		for (&dest_state_machine, dest) in &destinations {
			let cursor = cursors.get(&dest_state_machine).copied().unwrap_or(latest);
			let fee_sender = fee_senders.get(&dest.state_machine_id().state_id).cloned();
			let dest_name = dest.name();
			let dest_span = tracing::info_span!(
				"dest",
				source = %source_name,
				dest = %dest_name,
				height = new_height,
				mandatory = is_mandatory,
			);
			let mut event_ctx = OutboundEventContext {
				hyperbridge: hyperbridge.clone(),
				hb_state_machine_id,
				coprocessor,
				relayer_config: relayer_config.clone(),
				client_map: client_map.clone(),
				proof_source: proof_source.clone(),
				events: events.clone(),
				proof_bytes: proof_bytes.clone(),
				is_mandatory,
				new_height,
				new_set_id,
				incentivized: incentivized.clone(),
			};
			let dest_ctx = DestinationContext {
				dest: dest.clone(),
				fee_sender,
				claim_tx_payment: claim_tx_payment.clone(),
			};
			// A destination behind the others reads its own earlier range here, so it doesn't hold
			// up their batches.
			let backlog = (!rotation_only && cursor < latest).then_some(StateMachineUpdated {
				state_machine_id: hb_state_machine_id,
				latest_height: latest,
			});
			tasks.push(
				async move {
					if let Some(backlog) = backlog {
						let earlier = event_ctx
							.hyperbridge
							.query_ismp_events(cursor, backlog)
							.await
							.context(EventsUnread)?;
						event_ctx.events.splice(0..0, earlier);
					}
					submit_for_dest(event_ctx, dest_ctx).await
				}
				.instrument(dest_span)
				.map(move |r| (dest_state_machine, dest_name, r)),
			);
		}
		while let Some((dest_state_machine, dest_name, res)) = tasks.next().await {
			let Err(err) = res else {
				if !rotation_only {
					cursors.insert(dest_state_machine, new_height);
				}
				continue;
			};
			tracing::error!(
				target: LOG_TARGET,
				source = %source_name,
				dest = %dest_name,
				?err,
				"submit_for_dest failed",
			);
			if err.is::<EventsUnread>() {
				tracing::warn!(
					target: LOG_TARGET,
					source = %source_name,
					dest = %dest_name,
					to = new_height,
					"keeping this destination's cursor so its events are read again with the next proof",
				);
			} else if !rotation_only {
				cursors.insert(dest_state_machine, new_height);
			}
		}

		if rotation_only {
			continue;
		}
		latest = new_height;
		crate::metrics::proof_accepted(latest);
		if let Some(tx_payment) = claim_tx_payment.as_ref() {
			crate::save_height(tx_payment, &source, OUTBOUND_CHECKPOINT_DEST, latest).await;
			for (dest, cursor) in &cursors {
				crate::save_height(tx_payment, &source, &dest_checkpoint(*dest), *cursor).await;
			}
		}
	}

	Err(anyhow::anyhow!("proof_accepted stream ended (source={source_name})"))
}

/// Per-`ProofAccepted` context shared across every destination's
/// [`submit_for_dest`] invocation in the same outbound fan-out cycle.
/// Carved out so each destination only needs the dest-specific bits at
/// the call site instead of a 12+ argument list.
struct OutboundEventContext {
	hyperbridge: Arc<dyn IsmpProvider>,
	hb_state_machine_id: StateMachineId,
	coprocessor: StateMachine,
	relayer_config: RelayerConfig,
	client_map: HashMap<StateMachine, Arc<dyn IsmpProvider>>,
	proof_source: Arc<dyn ConsensusProofSource>,
	events: Vec<Event>,
	proof_bytes: Vec<u8>,
	is_mandatory: bool,
	new_height: u64,
	new_set_id: Option<u64>,
	/// Snapshot of allowlisted `module_id`s for this fan-out cycle. `None`
	/// means the fetch failed and the filter should not run.
	incentivized: Option<Arc<BTreeSet<Vec<u8>>>>,
}

/// Per-destination args. Splits cleanly from [`OutboundEventContext`] so
/// the cycle context can be cloned cheaply once and passed to every
/// destination, with only the dest-specific bits varying per call.
struct DestinationContext {
	dest: Arc<dyn IsmpProvider>,
	fee_sender: Option<Sender<Vec<TxReceipt>>>,
	claim_tx_payment: Option<Arc<TransactionPayment>>,
}

async fn submit_for_dest(
	event_ctx: OutboundEventContext,
	dest_ctx: DestinationContext,
) -> Result<(), anyhow::Error> {
	let OutboundEventContext {
		hyperbridge,
		hb_state_machine_id,
		coprocessor,
		relayer_config,
		client_map,
		proof_source,
		events,
		proof_bytes,
		is_mandatory,
		new_height,
		new_set_id,
		incentivized,
	} = event_ctx;
	let DestinationContext { dest, fee_sender, claim_tx_payment } = dest_ctx;
	let dest_state_machine = dest.state_machine_id().state_id;
	let dest_name = dest.name();
	// Bring the destination's BEEFY light client up to HB's current
	// authority-set id before submitting the current update. A messaging
	// proof whose set_id is ahead of the destination's locally-known
	// authorities gets rejected by the BEEFY verifier, so any missing
	// rotations have to land first. Best-effort: if we can't read the
	// destination's consensus state we assume it's current and fall through.
	//
	// `new_set_id` is threaded through so catch-up skips the rotation that
	// the main batch is about to submit via `consensus_msg` (which is the
	// proof for `new_set_id` when this notification is mandatory). Any
	// `NewEpoch` set_ids the catch-up chunks land are merged into the
	// claim list below so each one earns its delivery reward.
	let catchup_new_epochs =
		match catch_up_rotations(&hyperbridge, &dest, &proof_source, new_set_id).await {
			Ok(epochs) => epochs,
			Err(err) => {
				tracing::warn!(
					target: LOG_TARGET,
					dest = %dest_name,
					?err,
					"rotation catch-up failed; proceeding with current update",
				);
				Vec::new()
			},
		};

	// Only events relevant to this destination matter; skip the RPC-heavy
	// translate_events_to_messages entirely when there's nothing to do.
	// `dest_state_machine` is the counterparty whose batch we're building,
	// so the filter keeps every event routed to this destination.
	let mut events = events
		.into_iter()
		.filter(|ev| filter_events(&relayer_config, dest_state_machine, coprocessor, ev))
		.collect::<Vec<_>>();

	retain_incentivized_requests(
		&mut events,
		&relayer_config,
		coprocessor,
		incentivized.as_deref(),
	);
	let has_events_for_dest = events.iter().any(|ev| match ev {
		Event::PostRequest(req) => req.dest == dest_state_machine,
		// GetResponses are delivered back to the chain that made the request.
		Event::GetResponse(res) => res.get.source == dest_state_machine,
		_ => false,
	});

	if !has_events_for_dest && !is_mandatory {
		// Messaging-only proof with nothing for this chain — skip. Rotation
		// proofs (mandatory) must propagate even without user messages so future
		// messaging proofs remain verifiable on the destination.
		tracing::trace!(target: LOG_TARGET, dest = %dest_name, "skipping — no events for this chain, not mandatory");
		// Even though we're not submitting anything else, the catch-up
		// loop above may already have landed rotation proofs on this dest
		// — persist those new_epochs so the claim task can collect their
		// `OutboundConsensusDeliveryReward`.
		forward_consensus_delivery_claims(
			&dest_name,
			dest_state_machine,
			catchup_new_epochs,
			&claim_tx_payment,
		)
		.await;
		return Ok(());
	}

	let consensus_msg = Message::Consensus(ConsensusMessage {
		consensus_proof: canonicalize_beefy_proof(&proof_bytes),
		consensus_state_id: BEEFY_CONSENSUS_STATE_ID,
		signer: dest.address(),
	});
	let mut batch: Vec<Message> = vec![consensus_msg.clone()];

	let translated = if has_events_for_dest {
		let state_machine_height =
			StateMachineHeight { id: hb_state_machine_id, height: new_height };

		match translate_events_to_messages(
			hyperbridge.clone(),
			dest.clone(),
			events,
			state_machine_height,
			relayer_config.clone(),
			coprocessor,
			&client_map,
			// Pass the consensus update as the gas-estimation prelude so EVM
			// sinks simulate each message inside `batchCall([consensus, msg])`
			// — matching the real on-chain dispatch order.
			Some(consensus_msg),
		)
		.await
		{
			Ok((deliverable, unprofitable)) => {
				park_undelivered(
					&dest_name,
					dest_state_machine,
					&relayer_config,
					unprofitable,
					&claim_tx_payment,
				)
				.await;
				batch.extend(deliverable);
				Ok(())
			},
			Err(err) => Err(err.context(EventsUnread)),
		}
	} else {
		Ok(())
	};

	// If translate returned no deliverable messages we may be left with only
	// the consensus entry — only worth sending on mandatory (rotation) proofs.
	let rotation_landed = batch.len() == 1 && rotation_landed(&dest, new_set_id).await;
	if batch.len() == 1 && (!is_mandatory || rotation_landed) {
		tracing::trace!(target: LOG_TARGET, dest = %dest_name, "skipping consensus-only batch the destination doesn't need");
		// As above: catch-up rotations already landed on the dest carry
		// claim-eligible new_epochs; persist them before bailing out.
		forward_consensus_delivery_claims(
			&dest_name,
			dest_state_machine,
			catchup_new_epochs,
			&claim_tx_payment,
		)
		.await;
		return translated;
	}

	if batch.len() == 1 && is_mandatory {
		tracing::info!(target: "tesseract", msgs = batch.len(), "🛰️ Transmitting Mandatory Consensus Message to {dest_name}");
	} else {
		tracing::info!(target: "tesseract", msgs = batch.len(), "🛰️ Transmitting ismp messages to {dest_name}");
	}
	// Keep a copy of the request messages before submit consumes the batch:
	// the request-claim forwarder indexes them by commitment, and a submission
	// that never lands parks them for the retry task.
	let requests: Vec<Message> =
		batch.iter().filter(|msg| matches!(msg, Message::Request(_))).cloned().collect();
	let batch_requests: Vec<PostRequest> = requests
		.iter()
		.flat_map(|msg| match msg {
			Message::Request(req_msg) => req_msg.requests.clone(),
			_ => Vec::new(),
		})
		.collect();

	// `submit` transparently picks the right transport — EVM destinations
	// whose handler supports IHandlerV2 dispatch the whole batch as a single
	// `batchCall(bytes[])` tx; everything else uses the legacy serial path.
	let result = dest.submit(batch, hb_state_machine_id.state_id).await;
	crate::metrics::submitted(hb_state_machine_id.state_id, dest_state_machine, result.as_ref());
	let result = match result {
		Ok(result) => result,
		Err(err) => {
			park_undelivered(
				&dest_name,
				dest_state_machine,
				&relayer_config,
				requests,
				&claim_tx_payment,
			)
			.await;
			// The catch-up rotations landed before this batch failed, and the destination won't
			// take them again, so their rewards have to be claimed now.
			forward_consensus_delivery_claims(
				&dest_name,
				dest_state_machine,
				catchup_new_epochs,
				&claim_tx_payment,
			)
			.await;
			return translated.and(Err(err));
		},
	};

	park_undelivered(
		&dest_name,
		dest_state_machine,
		&relayer_config,
		result.unsuccessful,
		&claim_tx_payment,
	)
	.await;

	// Forward a claim for every hyperbridge-originated request just delivered.
	forward_request_delivery_claims(
		&dest_name,
		dest_state_machine,
		coprocessor,
		&batch_requests,
		&result.receipts,
		incentivized.as_deref(),
		&claim_tx_payment,
	)
	.await;

	// Forward receipts for fee accumulation. `try_send` so the outbound
	// task never blocks on the fee-accumulator consumer; on `Full`,
	// persist the receipts to the local DB so the fee-accumulator
	// restart / `accumulate-fees` subcommand can replay them. On
	// `Closed` (shutdown), persist for the same reason. Receipts are
	// otherwise only seen in-memory on this path — unlike the inbound
	// flows in `lib.rs` / `retries.rs`, the outbound side doesn't
	// pre-persist before sending.
	if let (Some(sender), false) = (fee_sender, result.receipts.is_empty()) {
		match sender.try_send(result.receipts) {
			Ok(()) => {},
			Err(tokio::sync::mpsc::error::TrySendError::Full(receipts)) => {
				tracing::warn!(
					target: LOG_TARGET,
					count = receipts.len(),
					"fee-accumulation channel full; persisting receipts to DB instead of dropping",
				);
				if let Some(tx_payment) = &claim_tx_payment {
					if let Err(err) = tx_payment.store_messages(receipts).await {
						tracing::error!(
							target: LOG_TARGET,
							?err,
							"failed to persist outbound receipts to DB after channel-full",
						);
					}
				} else {
					tracing::warn!(
						target: LOG_TARGET,
						"no tx_payment handle available; receipts dropped (fees disabled)",
					);
				}
			},
			Err(tokio::sync::mpsc::error::TrySendError::Closed(receipts)) => {
				tracing::warn!(
					target: LOG_TARGET,
					count = receipts.len(),
					"fee-accumulation channel closed; persisting receipts to DB",
				);
				if let Some(tx_payment) = &claim_tx_payment {
					if let Err(err) = tx_payment.store_messages(receipts).await {
						tracing::error!(
							target: LOG_TARGET,
							?err,
							"failed to persist outbound receipts to DB after channel-closed",
						);
					}
				}
			},
		}
	}

	// Forward a claim for the outbound consensus delivery reward, one per
	// `NewEpoch(set_id, self_address)` log earned by this submission.
	// Combine `catchup_new_epochs` (rotations the catch-up landed) with
	// `result.new_epochs` (rotations the main batch landed) — both groups
	// contribute set_ids whose `_epochs[set_id]` slot now points at this
	// relayer's address, so both earn rewards. Order is preserved
	// (catch-up first, main batch second) which matches on-chain order.
	let mut combined_new_epochs = catchup_new_epochs;
	combined_new_epochs.extend(result.new_epochs.iter().copied());
	forward_consensus_delivery_claims(
		&dest_name,
		dest_state_machine,
		combined_new_epochs,
		&claim_tx_payment,
	)
	.await;

	translated
}

/// The events for a destination could not be read or turned into messages, so that destination's
/// cursor has to stay where it is for them to be read again with the next proof.
#[derive(Debug)]
struct EventsUnread;

impl std::fmt::Display for EventsUnread {
	fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		f.write_str("events for this destination were not read or translated")
	}
}

/// Park requests the destination never received so the retry task can try them
/// again.
///
/// Only requests addressed to a module the operator listed in `retry_modules`
/// are kept, matched on the request's `to`. Which modules those are is the
/// operator's call: deliveries out of hyperbridge are gated to a whitelisted
/// relayer, so nobody else is coming for those, while a user's request merely
/// routed through hyperbridge is still up for grabs for any relayer. Consensus
/// messages are dropped since the next proof along supersedes them, and so are
/// get responses, which are paid for on delivery rather than claimed.
///
/// Parking is pointless with nothing draining the rows, so it is gated on the
/// same non empty `retry_modules` that spawns the retry task.
async fn park_undelivered(
	dest_name: &str,
	dest_state_machine: StateMachine,
	config: &RelayerConfig,
	messages: Vec<Message>,
	tx_payment: &Option<Arc<TransactionPayment>>,
) {
	let Some(tx_payment) = tx_payment.as_ref().filter(|_| config.retries_enabled()) else { return };
	let now = unix_now();
	let requests = messages
		.into_iter()
		.filter_map(|message| match message {
			Message::Request(mut msg) => {
				msg.requests.retain(|post| is_retry_module(config, &post.to));
				(!msg.requests.is_empty()).then(|| ParkedMessage {
					message: Message::Request(msg),
					state: RetryState { created_at: now, ..Default::default() },
					id: None,
				})
			},
			_ => None,
		})
		.collect::<Vec<_>>();
	if requests.is_empty() {
		return;
	}

	tracing::debug!(
		target: LOG_TARGET,
		dest = %dest_name,
		count = requests.len(),
		"parking undelivered messages for retry",
	);
	if let Err(err) = tx_payment.store_unprofitable_messages(requests, dest_state_machine).await {
		tracing::error!(
			target: LOG_TARGET,
			dest = %dest_name,
			?err,
			"failed to park undelivered messages",
		);
	}
}

/// Drop hyperbridge-originated requests whose `source_module` is neither on the
/// on-chain reward allowlist nor named in the operator's `module_filter`.
/// User-originated requests and non-request events pass through. `None` means
/// the snapshot fetch failed this cycle; deliver everything as a no-op
/// fallback.
///
/// The reward allowlist decides what the relayer is paid for, the
/// `module_filter` decides what the operator is willing to deliver, and a
/// module on either list is delivered. Modules with no reward configured, such
/// as `pallet-hyper-fungible-token`, are otherwise dropped here before a batch
/// is ever built.
fn retain_incentivized_requests(
	events: &mut Vec<Event>,
	config: &RelayerConfig,
	coprocessor: StateMachine,
	incentivized: Option<&BTreeSet<Vec<u8>>>,
) {
	let Some(incentivized) = incentivized else { return };
	events.retain(|ev| match ev {
		Event::PostRequest(post) =>
			post.source != coprocessor ||
				incentivized.contains(&post.from) ||
				is_explicitly_filtered(config, &post.from),
		_ => true,
	});
}

async fn forward_consensus_delivery_claims(
	dest_name: &str,
	dest_state_machine: StateMachine,
	new_epochs: Vec<NewEpochEvent>,
	claim_tx_payment: &Option<Arc<TransactionPayment>>,
) {
	if new_epochs.is_empty() {
		return;
	}

	let Some(tx_payment) = claim_tx_payment else { return };

	let dest_str = dest_state_machine.to_string();
	let claim_rows: Vec<(u64, u64)> =
		new_epochs.iter().map(|ev| (ev.set_id, ev.block_number)).collect();

	if let Err(err) = tx_payment.insert_pending_rotation_claims(&dest_str, &claim_rows).await {
		tracing::warn!(
			target: LOG_TARGET,
			?err,
			dest = %dest_name,
			?claim_rows,
			"failed to persist outbound-consensus claims to DB; will retry on next delivery",
		);
	}
}

/// Sibling of [`forward_consensus_delivery_claims`] for the request reward.
/// Indexes the batch's `PostRequest`s by commitment, then for every
/// [`TxReceipt`] whose `source_chain` is the hyperbridge coprocessor,
/// recovers the original request from the batch and persists a
/// [`PendingRequestDeliveryClaim`] row to the local DB. The periodic claim
/// task picks these up on its next tick.
pub(crate) async fn forward_request_delivery_claims(
	dest_name: &str,
	dest_state_machine: StateMachine,
	coprocessor: StateMachine,
	batch_requests: &[PostRequest],
	receipts: &[TxReceipt],
	incentivized: Option<&BTreeSet<Vec<u8>>>,
	claim_tx_payment: &Option<Arc<TransactionPayment>>,
) {
	let Some(tx_payment) = claim_tx_payment else {
		return;
	};

	let claims =
		collect_hyperbridge_request_claims(coprocessor, batch_requests, receipts, incentivized);
	if claims.is_empty() {
		return;
	}

	let rows: Vec<(String, Vec<u8>, u64)> = claims
		.iter()
		.map(|c| (hex::encode(c.commitment().0), c.request.encode(), c.delivery_height))
		.collect();
	if let Err(err) = tx_payment
		.insert_pending_request_claims(&dest_state_machine.to_string(), &rows)
		.await
	{
		tracing::warn!(
			target: LOG_TARGET,
			?err,
			dest = %dest_name,
			count = rows.len(),
			"failed to persist outbound-request claims; will retry on next delivery",
		);
	}
}

/// Filters receipts to those originating from the hyperbridge coprocessor and
/// pairs each one with its source request. Returns an empty vec when nothing
/// in the batch is hyperbridge-originated.
///
/// Requests from a module that is not on the reward allowlist are skipped:
/// they can only be here because the operator named the module in their
/// `module_filter`, and `process_outbound_request_delivery_claim` would reject
/// the claim with `OutboundRequestNoRewardConfigured`. A row persisted for one
/// is never deleted, since the claim task only removes rows on success, so it
/// would be retried on every claim cycle for good. `None` means the snapshot
/// fetch failed this cycle, so every hyperbridge-originated receipt is kept and
/// the claim task sorts it out.
fn collect_hyperbridge_request_claims(
	coprocessor: StateMachine,
	batch_requests: &[PostRequest],
	receipts: &[TxReceipt],
	incentivized: Option<&BTreeSet<Vec<u8>>>,
) -> Vec<PendingRequestDeliveryClaim> {
	// Index every PostRequest in the batch by its commitment so receipts
	// can be paired back to their source request. BTreeMap keeps iteration
	// deterministic when building the claim list.
	let by_commitment: BTreeMap<H256, PostRequest> = batch_requests
		.iter()
		.map(|req| (hash_request::<Hasher>(&Request::Post(req.clone())), req.clone()))
		.collect();

	receipts
		.iter()
		.filter_map(|TxReceipt { query, height }| {
			(query.source_chain == coprocessor)
				.then(|| by_commitment.get(&query.commitment).cloned())
				.flatten()
				.filter(|request| incentivized.map_or(true, |set| set.contains(&request.from)))
				.map(|request| PendingRequestDeliveryClaim {
					request,
					delivery_height: *height,
					retry: Default::default(),
				})
		})
		.collect()
}

/// Read the BEEFY `current_authorities.id` out of a SCALE-encoded
/// [`beefy_verifier_primitives::ConsensusState`]. Returns `None` when the
/// bytes can't be decoded — treated by callers as "assume it's in sync".
fn decode_current_set_id_scale(encoded: &[u8]) -> Option<u64> {
	beefy_verifier_primitives::ConsensusState::decode(&mut &encoded[..])
		.ok()
		.map(|s| s.current_authorities.id)
}

/// The BEEFY authority set the destination's light client is on, `None` when its consensus state
/// can't be decoded.
async fn dest_set_id(dest: &Arc<dyn IsmpProvider>) -> Result<Option<u64>, anyhow::Error> {
	let encoded = dest
		.query_consensus_state(None, BEEFY_CONSENSUS_STATE_ID)
		.await
		.map_err(|err| anyhow::anyhow!("query dest consensus_state: {err:?}"))?;
	Ok(decode_current_set_id_scale(&encoded))
}

/// Whether the destination is already on rotation `set_id` or a later one, so sending that
/// rotation again, as a replay after a restart does, would only cost an empty transaction.
async fn rotation_landed(dest: &Arc<dyn IsmpProvider>, set_id: Option<u64>) -> bool {
	let Some(set_id) = set_id else { return false };
	matches!(dest_set_id(dest).await, Ok(Some(current)) if current >= set_id)
}

/// If the destination's BEEFY `current_authorities.id` is behind HB's, fetch
/// every intervening rotation proof and submit them before the current update
/// lands. Rotations are submitted in chunks of
/// [`MAX_CONSENSUS_PROOFS_PER_BATCH`] to stay inside EVM calldata/gas limits.
///
/// `current_set_id` is the rotation that the *current* `ProofAccepted`
/// notification is about to land via the main batch's consensus message
/// (`Some(set_id)` when the current notification is a mandatory update,
/// `None` when it's messaging-only). Catch-up filters that set_id out of
/// the rotation list so it isn't submitted twice — the duplicate would be
/// a wasted batch slot at best and a contract revert at worst.
///
/// Returns every `NewEpoch(set_id, self)` log observed across the catch-up
/// chunks' receipts (i.e. the rotations this relayer was the first to
/// land). The caller forwards them to the outbound-claim task alongside
/// the main batch's `new_epochs` so each one earns its
/// `OutboundConsensusDeliveryReward`.
///
/// This is a best-effort catch-up: any failure (stale offchain proofs, submit
/// reverts on one chunk) is logged and surfaced to the caller, which then
/// decides whether to still attempt the current update.
async fn catch_up_rotations(
	hyperbridge: &Arc<dyn IsmpProvider>,
	dest: &Arc<dyn IsmpProvider>,
	proof_source: &Arc<dyn ConsensusProofSource>,
	current_set_id: Option<u64>,
) -> Result<Vec<NewEpochEvent>, anyhow::Error> {
	let dest_name = dest.name();
	let Some(dest_set_id) = dest_set_id(dest).await? else {
		tracing::debug!(
			target: LOG_TARGET,
			"dest consensus state undecodable; skipping rotation catch-up",
		);
		return Ok(Vec::new());
	};

	let hb_consensus = hyperbridge
		.query_consensus_state(None, BEEFY_CONSENSUS_STATE_ID)
		.await
		.map_err(|err| anyhow::anyhow!("query hb consensus_state: {err:?}"))?;
	let Some(hb_set_id) = decode_current_set_id_scale(&hb_consensus) else {
		tracing::debug!(
			target: LOG_TARGET,
			"hb consensus state undecodable; skipping rotation catch-up",
		);
		return Ok(Vec::new());
	};

	if dest_set_id >= hb_set_id {
		return Ok(Vec::new());
	}

	let rotations: Vec<RotationProof> = proof_source
		.rotation_proofs_from(dest_set_id)
		.await
		.map_err(|err| anyhow::anyhow!("rotation_proofs_from({dest_set_id}): {err:?}"))?;
	if rotations.is_empty() {
		return Err(anyhow!("dest is lagging but no rotation proofs are cached on HB"));
	}

	// Drop the rotation that matches the current notification's set_id —
	// the main batch will submit that one via its `consensus_msg`. Without
	// this filter the same proof would land twice on the destination: once
	// here, once via the main batch.
	let rotations: Vec<RotationProof> =
		rotations.into_iter().filter(|r| Some(r.set_id) != current_set_id).collect();
	if rotations.is_empty() {
		return Ok(Vec::new());
	}

	tracing::info!(
		target: LOG_TARGET,
		dest = %dest_name,
		dest_set_id,
		hb_set_id,
		current_set_id = ?current_set_id,
		rotations = rotations.len(),
		"catching destination up across authority-set epochs",
	);

	let mut new_epochs: Vec<NewEpochEvent> = Vec::new();
	for chunk in rotations.chunks(MAX_CONSENSUS_PROOFS_PER_BATCH) {
		let batch: Vec<Message> = chunk
			.iter()
			.map(|r| {
				Message::Consensus(ConsensusMessage {
					consensus_proof: canonicalize_beefy_proof(&r.proof),
					consensus_state_id: BEEFY_CONSENSUS_STATE_ID,
					signer: dest.address(),
				})
			})
			.collect();
		let set_ids: Vec<u64> = chunk.iter().map(|r| r.set_id).collect();
		tracing::info!(
			target: "tesseract",
			?set_ids,
			msgs = batch.len(),
			"🛰️ Transmitting Mandatory Consensus Message to {dest_name}",
		);
		let result = dest.submit(batch, hyperbridge.state_machine_id().state_id).await;
		crate::metrics::submitted(
			hyperbridge.state_machine_id().state_id,
			dest.state_machine_id().state_id,
			result.as_ref(),
		);
		new_epochs.extend(result?.new_epochs);
	}

	Ok(new_epochs)
}

/// Static-friendly inputs for [`initialize`]. Lives next to the spawn
/// responsibility itself so cli.rs only has to assemble values; it
/// doesn't have to know how outbound stitches its tasks together.
pub struct OutboundInitParams {
	/// Plain HB substrate config — used to build per-task substrate
	/// clients (each task owns its own connection to avoid sharing one
	/// `OnlineClient` across multiple tokio tasks).
	pub hyperbridge_config: tesseract_substrate::SubstrateConfig,
	/// HB as an `IsmpProvider` for the outbound `run` loop subscription.
	pub hyperbridge_provider: Arc<dyn IsmpProvider>,
	/// Outbound-enabled destinations (chains with a configured signer).
	pub destinations: BTreeMap<StateMachine, Arc<dyn IsmpProvider>>,
	/// Full provider map (including HB) for downstream `client_map`
	/// lookups inside the spawned tasks.
	pub provider_clients: HashMap<StateMachine, Arc<dyn IsmpProvider>>,
	/// HB-side `ConsensusProofSource` used by both outbound (for
	/// destination delivery) and the fee-withdrawal task.
	pub proof_source: Arc<dyn ConsensusProofSource>,
	/// Messaging-side relayer config (profitability, deliver_failed,
	/// etc.).
	pub relayer_config: RelayerConfig,
	/// Local SQLite tracker.
	pub tx_payment: Arc<TransactionPayment>,
	/// When `true`, no fee-accumulation tasks are spawned and the
	/// outbound loop runs without forwarding receipts.
	pub fees_disabled: bool,
	/// Consensus hosts for substrate-backed destinations like Polkadot Hub that need an
	/// explicit consensus proof before their claim heights advance on Hyperbridge.
	pub consensus_hosts: HashMap<StateMachine, Arc<dyn IsmpHost>>,
}

/// Spawn the full outbound pipeline:
///
/// 1. Per-destination [`crate::fee_accumulation`] task (skipped when `fees_disabled`).
/// 2. [`outbound_claim::run`](crate::outbound_claim::run) for the consensus delivery reward.
/// 3. [`run`] itself — the `ProofAccepted` subscriber that fans out to every destination.
///
/// All three are essential tasks: if any of them ends, the surrounding
/// [`TaskManager`] terminates the relayer process. cli.rs just assembles
/// the [`OutboundInitParams`] and calls this once.
pub async fn initialize(
	params: OutboundInitParams,
	task_manager: &polkadot_sdk::sc_service::TaskManager,
) -> Result<(), anyhow::Error> {
	let OutboundInitParams {
		hyperbridge_config,
		hyperbridge_provider,
		destinations,
		provider_clients,
		proof_source,
		relayer_config,
		tx_payment,
		fees_disabled,
		consensus_hosts,
	} = params;

	if destinations.is_empty() {
		tracing::info!(target: LOG_TARGET, "no outbound-enabled destinations; skipping outbound pipeline");
		return Ok(());
	}

	// Per-destination fee accumulation. Each task owns its own substrate
	// client so the connection isn't shared across tokio tasks.
	let mut fee_senders: HashMap<StateMachine, Sender<Vec<TxReceipt>>> = HashMap::new();
	if !fees_disabled {
		for (sm, provider) in &destinations {
			let (fee_sender, fee_receiver) = tokio::sync::mpsc::channel::<Vec<TxReceipt>>(512);
			fee_senders.insert(*sm, fee_sender);

			let hb_for_fees =
				SubstrateClient::<KeccakSubstrateChain>::new(hyperbridge_config.clone()).await?;
			let dest = provider.clone();
			let client_map = provider_clients.clone();
			let tx_payment_for_fees = tx_payment.clone();
			let name = format!("fee-acc-{}-{}", provider.name(), hyperbridge_provider.name());
			let span = tracing::info_span!(
				"fee_accumulation",
				chain = %provider.name(),
				hb = %hyperbridge_provider.name(),
			);
			task_manager.spawn_essential_handle().spawn_blocking(
				Box::leak(Box::new(name)),
				"fees",
				async move {
					tracing::trace!(target: LOG_TARGET, "task started");
					let res = crate::fee_accumulation(
						fee_receiver,
						dest,
						hb_for_fees,
						client_map,
						tx_payment_for_fees,
					)
					.await;
					tracing::error!(target: LOG_TARGET, ?res, "task terminated");
				}
				.instrument(span)
				.boxed(),
			);
		}
	}

	// Periodic task that claims outbound consensus delivery rewards from the DB.
	let claim_hb = SubstrateClient::<KeccakSubstrateChain>::new(hyperbridge_config.clone()).await?;
	let claim_destinations: HashMap<StateMachine, Arc<dyn IsmpProvider>> =
		destinations.iter().map(|(sm, p)| (*sm, p.clone())).collect();
	let claim_tx_payment = tx_payment.clone();
	let claim_consensus_hosts = consensus_hosts.clone();
	let claim_name = format!("outbound-claim-{}", hyperbridge_provider.name());
	let claim_span = tracing::info_span!("outbound_claim", hb = %hyperbridge_provider.name());
	task_manager.spawn_essential_handle().spawn_blocking(
		Box::leak(Box::new(claim_name)),
		"outbound",
		async move {
			tracing::trace!(target: LOG_TARGET, "task started");
			let res = crate::outbound_claim::run(
				claim_hb,
				claim_destinations,
				claim_consensus_hosts,
				Some(claim_tx_payment),
			)
			.await;
			tracing::error!(target: LOG_TARGET, ?res, "task terminated");
		}
		.instrument(claim_span)
		.boxed(),
	);

	// Outbound request delivery reward claim task. Sibling of the consensus
	// claim task; periodic 600s timer, DB-backed, keyed by request commitment.
	let request_claim_hb =
		SubstrateClient::<KeccakSubstrateChain>::new(hyperbridge_config.clone()).await?;
	let request_claim_destinations: HashMap<StateMachine, Arc<dyn IsmpProvider>> =
		destinations.iter().map(|(sm, p)| (*sm, p.clone())).collect();
	let request_claim_tx_payment = tx_payment.clone();
	let request_claim_consensus_hosts = consensus_hosts.clone();
	let request_claim_name = format!("outbound-request-claim-{}", hyperbridge_provider.name());
	let request_claim_span =
		tracing::info_span!("outbound_request_claim", hb = %hyperbridge_provider.name());
	task_manager.spawn_essential_handle().spawn_blocking(
		Box::leak(Box::new(request_claim_name)),
		"outbound",
		async move {
			tracing::trace!(target: LOG_TARGET, "task started");
			let res = crate::outbound_request_claim::run(
				request_claim_hb,
				request_claim_destinations,
				request_claim_consensus_hosts,
				Some(request_claim_tx_payment),
			)
			.await;
			tracing::error!(target: LOG_TARGET, ?res, "task terminated");
		}
		.instrument(request_claim_span)
		.boxed(),
	);

	// One retry loop per destination, draining the requests the fan-out parked
	// when a batch never landed. Listing a module in `retry_modules` is what
	// switches this on; `retry_frequency` only paces it.
	if relayer_config.retries_enabled() {
		// Shared by every retry loop, which only reads the reward allowlist through it.
		let retry_hb_sub =
			SubstrateClient::<KeccakSubstrateChain>::new(hyperbridge_config.clone()).await?;
		for (state_machine, dest) in &destinations {
			let ctx = crate::retries::RetryContext {
				dest: dest.clone(),
				hyperbridge: hyperbridge_provider.clone(),
				hyperbridge_sub: Some(retry_hb_sub.clone()),
				proof_source: proof_source.clone(),
				client_map: provider_clients.clone(),
				tx_payment: tx_payment.clone(),
				config: relayer_config.clone(),
				coprocessor: hyperbridge_provider.state_machine_id().state_id,
				fee_acc_sender: fee_senders.get(state_machine).cloned(),
			};
			let name = format!("retries-{}-{}", hyperbridge_provider.name(), dest.name());
			let span = tracing::info_span!(
				"retries",
				hb = %hyperbridge_provider.name(),
				chain = %dest.name(),
			);
			task_manager.spawn_essential_handle().spawn_blocking(
				Box::leak(Box::new(name)),
				"outbound",
				async move {
					tracing::trace!(target: LOG_TARGET, "task started");
					let res = crate::retries::retry_undelivered_messages(ctx).await;
					tracing::error!(target: LOG_TARGET, ?res, "task terminated");
				}
				.instrument(span)
				.boxed(),
			);
		}
	}

	// Outbound fan-out itself.
	let outbound_name = format!("outbound-{}", hyperbridge_provider.name());
	let destinations_len = destinations.len();
	let outbound_tx_payment = tx_payment;
	let outbound_hb_sub =
		SubstrateClient::<KeccakSubstrateChain>::new(hyperbridge_config.clone()).await?;
	let outbound_span = tracing::info_span!(
		"outbound",
		hb = %hyperbridge_provider.name(),
		destinations = destinations_len,
	);
	task_manager.spawn_essential_handle().spawn_blocking(
		Box::leak(Box::new(outbound_name)),
		"outbound",
		async move {
			tracing::trace!(target: LOG_TARGET, "task started");
			let res = run(
				hyperbridge_provider,
				outbound_hb_sub,
				destinations,
				proof_source,
				relayer_config,
				provider_clients,
				fee_senders,
				Some(outbound_tx_payment),
			)
			.await;
			tracing::error!(target: LOG_TARGET, ?res, "task terminated");
		}
		.instrument(outbound_span)
		.boxed(),
	);

	tracing::trace!(
		target: LOG_TARGET,
		destinations = destinations_len,
		"initialized outbound pipeline (fee accumulation + claim + fan-out)",
	);
	Ok(())
}

#[cfg(test)]
mod tests {
	use super::{needs_relaying, replay_from, MAX_CURSOR_LAG};
	use tesseract_primitives::ProofAccepted;

	#[test]
	fn a_restart_replays_proofs_accepted_since_the_checkpoint() {
		const CHECKPOINT: u64 = 1_000_000;
		assert_eq!(replay_from(CHECKPOINT, CHECKPOINT + 50), CHECKPOINT);
		let finalized = CHECKPOINT + MAX_CURSOR_LAG + 50;
		assert_eq!(replay_from(CHECKPOINT, finalized), CHECKPOINT + 50);

		let messaging = |height| ProofAccepted { height, new_set_id: None };
		let rotation = |height| ProofAccepted { height, new_set_id: Some(7) };
		assert!(needs_relaying(&messaging(CHECKPOINT + 1), CHECKPOINT));
		assert!(!needs_relaying(&messaging(CHECKPOINT), CHECKPOINT));
		assert!(needs_relaying(&rotation(CHECKPOINT), CHECKPOINT));
		assert!(needs_relaying(&rotation(CHECKPOINT - 1), CHECKPOINT));
	}

	// ---- HYPERBR-2512: canonicalisation of archived BEEFY proofs ----

	/// Build a canonical SP1 rotation wire (`[type] ++ abi_encode_params(SP1BeefyProof)`)
	/// with `mmrLeaf.version` set to `version`. Only the integer fields matter; the rest are
	/// zeroed, which is enough to exercise ABI padding.
	fn sp1_wire(version: u8) -> Vec<u8> {
		use alloy_sol_types::SolValue;
		use ismp_abi::sp1_beefy::SP1Beefy::{
			AuthoritySetCommitment, MiniCommitment, PartialBeefyMmrLeaf, SP1BeefyProof,
		};

		let value = SP1BeefyProof {
			commitment: MiniCommitment {
				blockNumber: Default::default(),
				validatorSetId: Default::default(),
			},
			mmrLeaf: PartialBeefyMmrLeaf {
				version,
				parentNumber: 0,
				parentHash: Default::default(),
				nextAuthoritySet: AuthoritySetCommitment {
					id: 0,
					len: 0,
					root: Default::default(),
				},
				extra: Default::default(),
			},
			headers: Vec::new(),
			proof: Default::default(),
			nonce: Default::default(),
		};
		[&[super::PROOF_TYPE_SP1], value.abi_encode_params().as_slice()].concat()
	}

	#[test]
	fn canonicalize_heals_dirty_abi_padding() {
		let canonical = sp1_wire(0);

		// Locate `mmrLeaf.version`'s low byte by diffing two encodings that differ only in it;
		// the byte immediately before it is leading padding of the same 32-byte word.
		let alt = sp1_wire(7);
		let diffs: Vec<usize> = canonical
			.iter()
			.zip(&alt)
			.enumerate()
			.filter(|(_, (a, b))| a != b)
			.map(|(i, _)| i)
			.collect();
		assert_eq!(diffs.len(), 1, "version is a single-byte field: exactly one byte differs");
		let padding_byte = diffs[0] - 1;

		// A submitter can flip that padding byte: the value is unchanged (alloy ignores it) but a
		// destination's Solidity `abi.decode` reverts on it.
		let mut dirty = canonical.clone();
		dirty[padding_byte] = 0x01;
		assert_ne!(dirty, canonical, "the flip is observable at the byte level");

		// The relayer re-encodes it back to canonical bytes before dispatch.
		assert_eq!(
			super::canonicalize_beefy_proof(&dirty),
			canonical,
			"dirty padding must be healed to the canonical encoding"
		);
	}

	#[test]
	fn canonicalize_is_idempotent_on_canonical_input() {
		let canonical = sp1_wire(1);
		assert_eq!(super::canonicalize_beefy_proof(&canonical), canonical);
	}

	#[test]
	fn canonicalize_passes_through_undecodable_input() {
		// Unknown type byte, truncated SP1 body, and empty input are all forwarded unchanged —
		// canonicalisation never blocks delivery.
		let unknown = vec![0x7f, 1, 2, 3, 4];
		assert_eq!(super::canonicalize_beefy_proof(&unknown), unknown);

		let truncated = vec![super::PROOF_TYPE_SP1, 0xaa, 0xbb];
		assert_eq!(super::canonicalize_beefy_proof(&truncated), truncated);

		assert_eq!(super::canonicalize_beefy_proof(&[]), Vec::<u8>::new());
	}
	use super::*;
	use ismp::router::PostRequest;
	use std::sync::Arc;
	use tesseract_primitives::mocks::MockHost;

	const HB: StateMachine = StateMachine::Kusama(4009);
	const DEST_A: StateMachine = StateMachine::Evm(1);
	const DEST_B: StateMachine = StateMachine::Evm(42161);

	fn post_req(source: StateMachine, dest: StateMachine, nonce: u64) -> PostRequest {
		PostRequest {
			source,
			dest,
			nonce,
			from: vec![1],
			to: vec![2],
			timeout_timestamp: 0,
			body: vec![],
		}
	}

	fn mock(state_machine: StateMachine) -> MockHost<()> {
		MockHost::new((), 0, state_machine).with_address(vec![0xab])
	}

	/// Test double for `ConsensusProofSource`: `fetch` returns a sentinel blob,
	/// `rotation_proofs_from` hands back the empty vec (tests don't exercise
	/// the catch-up path — `MockHost::query_consensus_state` returns bytes
	/// that fail to decode as a BEEFY `ConsensusState`, so catch-up is
	/// short-circuited before `rotation_proofs_from` would fire).
	struct NoopProofSource;
	#[async_trait::async_trait]
	impl ConsensusProofSource for NoopProofSource {
		async fn fetch(&self, _key: ProofKey) -> Result<Vec<u8>, anyhow::Error> {
			Ok(vec![0xcc])
		}
	}

	fn proof_source() -> Arc<dyn ConsensusProofSource> {
		Arc::new(NoopProofSource)
	}

	fn hb_id() -> StateMachineId {
		StateMachineId { state_id: HB, consensus_state_id: *b"BEEF" }
	}

	fn client_map_with(
		hb: Arc<dyn IsmpProvider>,
		dest: Arc<dyn IsmpProvider>,
	) -> HashMap<StateMachine, Arc<dyn IsmpProvider>> {
		let mut m: HashMap<StateMachine, Arc<dyn IsmpProvider>> = HashMap::new();
		m.insert(HB, hb);
		m.insert(dest.state_machine_id().state_id, dest);
		m
	}

	#[tokio::test]
	async fn skips_when_no_messages_and_not_mandatory() {
		let hb: Arc<dyn IsmpProvider> = Arc::new(mock(HB));
		let dest_mock = mock(DEST_A);
		let submitted_log = dest_mock.submitted.clone();
		let dest: Arc<dyn IsmpProvider> = Arc::new(dest_mock);
		let client_map = client_map_with(hb.clone(), dest.clone());

		submit_for_dest(
			OutboundEventContext {
				hyperbridge: hb,
				hb_state_machine_id: hb_id(),
				coprocessor: HB,
				relayer_config: RelayerConfig::default(),
				client_map,
				proof_source: proof_source(),
				events: Vec::new(),
				proof_bytes: vec![0xcc],
				is_mandatory: false,
				new_height: 100,
				new_set_id: None,
				incentivized: None,
			},
			DestinationContext { dest, fee_sender: None, claim_tx_payment: None },
		)
		.await
		.unwrap();

		assert!(
			submitted_log.lock().unwrap().is_empty(),
			"should not submit without messages or rotation"
		);
	}

	#[tokio::test]
	async fn submits_consensus_only_when_mandatory_no_messages() {
		let hb: Arc<dyn IsmpProvider> = Arc::new(mock(HB));
		let dest_mock = mock(DEST_A);
		let submitted_log = dest_mock.submitted.clone();
		let dest: Arc<dyn IsmpProvider> = Arc::new(dest_mock);
		let client_map = client_map_with(hb.clone(), dest.clone());

		submit_for_dest(
			OutboundEventContext {
				hyperbridge: hb,
				hb_state_machine_id: hb_id(),
				coprocessor: HB,
				relayer_config: RelayerConfig::default(),
				client_map,
				proof_source: proof_source(),
				events: Vec::new(),
				proof_bytes: vec![0xcc],
				is_mandatory: true,
				new_height: 100,
				new_set_id: Some(1),
				incentivized: None,
			},
			DestinationContext { dest, fee_sender: None, claim_tx_payment: None },
		)
		.await
		.unwrap();

		let submissions = submitted_log.lock().unwrap().clone();
		assert_eq!(submissions.len(), 1);
		assert_eq!(submissions[0].len(), 1);
		assert!(matches!(submissions[0][0], Message::Consensus(_)));
	}

	#[tokio::test]
	async fn events_for_other_destinations_are_ignored() {
		let hb: Arc<dyn IsmpProvider> = Arc::new(mock(HB));
		let dest_mock = mock(DEST_A);
		let submitted_log = dest_mock.submitted.clone();
		let dest: Arc<dyn IsmpProvider> = Arc::new(dest_mock);
		let client_map = client_map_with(hb.clone(), dest.clone());

		// Only DEST_B-targeted events; messaging-only proof for DEST_A.
		let events = vec![Event::PostRequest(post_req(HB, DEST_B, 1))];

		submit_for_dest(
			OutboundEventContext {
				hyperbridge: hb,
				hb_state_machine_id: hb_id(),
				coprocessor: HB,
				relayer_config: RelayerConfig::default(),
				client_map,
				proof_source: proof_source(),
				events,
				proof_bytes: vec![0xcc],
				is_mandatory: false,
				new_height: 100,
				new_set_id: None,
				incentivized: None,
			},
			DestinationContext { dest, fee_sender: None, claim_tx_payment: None },
		)
		.await
		.unwrap();

		assert!(
			submitted_log.lock().unwrap().is_empty(),
			"DEST_A should see nothing when events target DEST_B"
		);
	}

	use tesseract_primitives::Query;

	/// Build a PostRequest with `source` so we can produce a matching receipt.
	fn build_post(source: StateMachine, nonce_marker: u8) -> PostRequest {
		PostRequest {
			source,
			dest: DEST_A,
			nonce: nonce_marker as u64,
			from: vec![0x77; 8],
			to: vec![0x88; 20],
			timeout_timestamp: 0,
			body: vec![nonce_marker],
		}
	}

	fn request_receipt_for(req: &PostRequest, height: u64) -> TxReceipt {
		let commitment = hash_request::<Hasher>(&Request::Post(req.clone()));
		TxReceipt {
			query: Query {
				source_chain: req.source,
				dest_chain: req.dest,
				nonce: req.nonce,
				commitment,
			},
			height,
		}
	}

	#[test]
	fn collect_claims_only_hyperbridge_originated() {
		let hb_req_a = build_post(HB, 0x11);
		let user_req = build_post(DEST_B, 0x22);
		let hb_req_b = build_post(HB, 0x33);
		let batch_requests = vec![hb_req_a.clone(), user_req.clone(), hb_req_b.clone()];
		let receipts = vec![
			request_receipt_for(&hb_req_a, 100),
			request_receipt_for(&user_req, 101),
			request_receipt_for(&hb_req_b, 102),
		];

		let claims = collect_hyperbridge_request_claims(HB, &batch_requests, &receipts, None);

		assert_eq!(claims.len(), 2, "only hyperbridge-originated requests forwarded");
		assert!(claims.iter().all(|c| c.request.source == HB));
		let heights: std::collections::BTreeSet<u64> =
			claims.iter().map(|c| c.delivery_height).collect();
		assert_eq!(heights, [100u64, 102u64].into_iter().collect());
	}

	#[test]
	fn collect_claims_empty_receipts_is_empty() {
		let hb_req = build_post(HB, 0x11);
		let claims = collect_hyperbridge_request_claims(HB, &[hb_req], &[], None);
		assert!(claims.is_empty());
	}

	#[test]
	fn collect_claims_no_hyperbridge_requests_is_empty() {
		let user_req = build_post(DEST_B, 0x11);
		let receipts = vec![request_receipt_for(&user_req, 100)];
		let claims = collect_hyperbridge_request_claims(HB, &[user_req], &receipts, None);
		assert!(claims.is_empty());
	}

	#[test]
	fn retain_incentivized_drops_unallowlisted_hyperbridge_requests() {
		let allowed_module = vec![0xAA, 0xBB];
		let other_module = vec![0xCC, 0xDD];
		let allowlist: BTreeSet<Vec<u8>> = [allowed_module.clone()].into_iter().collect();

		let mut allowed = post_req(HB, DEST_A, 1);
		allowed.from = allowed_module;
		let mut unallowlisted = post_req(HB, DEST_A, 2);
		unallowlisted.from = other_module.clone();
		let mut user_originated = post_req(DEST_B, DEST_A, 3);
		user_originated.from = other_module;

		let mut events = vec![
			Event::PostRequest(allowed.clone()),
			Event::PostRequest(unallowlisted.clone()),
			Event::PostRequest(user_originated.clone()),
		];

		retain_incentivized_requests(&mut events, &RelayerConfig::default(), HB, Some(&allowlist));

		let nonces: Vec<u64> = events
			.iter()
			.filter_map(|ev| match ev {
				Event::PostRequest(p) => Some(p.nonce),
				_ => None,
			})
			.collect();
		assert_eq!(nonces, vec![1, 3]);
	}

	#[test]
	fn retain_incentivized_keeps_modules_named_in_the_module_filter() {
		// `pallet-hyper-fungible-token` has no reward registered, so it only
		// survives because the operator named it in `module_filter`.
		let hft_module = b"pall_hft".to_vec();
		let rewarded_module = vec![0xAA, 0xBB];
		let allowlist: BTreeSet<Vec<u8>> = [rewarded_module.clone()].into_iter().collect();
		let config = RelayerConfig {
			module_filter: Some(vec![hex::encode(&hft_module)]),
			..Default::default()
		};

		let mut rewarded = post_req(HB, DEST_A, 1);
		rewarded.from = rewarded_module;
		let mut hft = post_req(HB, DEST_A, 2);
		hft.from = hft_module;
		let mut unlisted = post_req(HB, DEST_A, 3);
		unlisted.from = vec![0xCC, 0xDD];

		let mut events = vec![
			Event::PostRequest(rewarded),
			Event::PostRequest(hft),
			Event::PostRequest(unlisted),
		];

		retain_incentivized_requests(&mut events, &config, HB, Some(&allowlist));

		let nonces: Vec<u64> = events
			.iter()
			.filter_map(|ev| match ev {
				Event::PostRequest(p) => Some(p.nonce),
				_ => None,
			})
			.collect();
		assert_eq!(nonces, vec![1, 2], "reward allowlist and module_filter are additive");
	}

	#[test]
	fn retain_incentivized_none_is_noop() {
		let mut events = vec![
			Event::PostRequest(post_req(HB, DEST_A, 1)),
			Event::PostRequest(post_req(HB, DEST_A, 2)),
		];
		retain_incentivized_requests(&mut events, &RelayerConfig::default(), HB, None);
		assert_eq!(events.len(), 2);
	}

	#[test]
	fn retain_incentivized_passes_non_request_events() {
		let allowlist: BTreeSet<Vec<u8>> = BTreeSet::new();
		// A non-`PostRequest` event (e.g. a state-machine update) must pass
		// through untouched regardless of the allowlist.
		let mut events = vec![Event::StateMachineUpdated(StateMachineUpdated {
			state_machine_id: hb_id(),
			latest_height: 1,
		})];
		retain_incentivized_requests(&mut events, &RelayerConfig::default(), HB, Some(&allowlist));
		assert_eq!(events.len(), 1);
	}

	#[test]
	fn collect_claims_skips_modules_with_no_reward() {
		// An HFT delivery only reached the wire because the operator named it
		// in `module_filter`. Claiming for it would be rejected on chain with
		// `OutboundRequestNoRewardConfigured` and the row retried forever, so
		// no row is persisted.
		let rewarded_module = vec![0x77; 8];
		let allowlist: BTreeSet<Vec<u8>> = [rewarded_module].into_iter().collect();

		let rewarded = build_post(HB, 0x11);
		let mut hft = build_post(HB, 0x22);
		hft.from = b"pall_hft".to_vec();
		let batch = vec![rewarded.clone(), hft.clone()];
		let receipts = vec![request_receipt_for(&rewarded, 100), request_receipt_for(&hft, 101)];

		let claims = collect_hyperbridge_request_claims(HB, &batch, &receipts, Some(&allowlist));

		assert_eq!(claims.len(), 1, "only the rewarded module is claimable");
		assert_eq!(claims[0].delivery_height, 100);
	}

	#[test]
	fn collect_claims_drops_receipts_with_no_matching_batch_request() {
		// A receipt whose commitment is HB-sourced but whose request wasn't in
		// the batch produces no claim (shouldn't happen in practice).
		let orphan = build_post(HB, 0x11);
		let receipts = vec![request_receipt_for(&orphan, 100)];
		// orphan is NOT in batch_requests.
		let claims = collect_hyperbridge_request_claims(HB, &[], &receipts, None);
		assert!(claims.is_empty());
	}
}
