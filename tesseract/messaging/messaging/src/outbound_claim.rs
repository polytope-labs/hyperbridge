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

//! Periodic task that claims outbound consensus delivery rewards.
//!
//! Each time the relayer delivers a mandatory BEEFY rotation to an EVM destination, the delivery
//! path writes a row to the local DB. This task wakes on a fixed interval, reads those rows,
//! skips anything already claimed on Hyperbridge, and submits the remaining claims in parallel.

use std::{
	collections::{BTreeMap, BTreeSet, HashMap},
	str::FromStr,
	sync::Arc,
	time::Duration,
};

use anyhow::{anyhow, Context as _};
use codec::Decode;
use futures::StreamExt;
use ismp::{consensus::StateMachineHeight, host::StateMachine, messaging::Proof};
use pallet_ismp_relayer::{
	outbound_consensus_delivery_message, OutboundConsensusDeliveryClaim, EVM_HOST_EPOCHS_SLOT,
};
use primitive_types::{H160, H256, U256};
use sp_core::Pair;
use subxt_utils::{
	latest_state_machine_height_storage_key, outbound_consensus_rotations_claimed_storage_key,
};
use tesseract_evm::derive_map_key;
use tesseract_primitives::{
	observe_challenge_period, IsmpHost, IsmpProvider, PendingConsensusDeliveryClaim, RetryState,
	StateProofQueryType, StorageKey,
};
use tesseract_substrate::{config::KeccakSubstrateChain, SubstrateClient};
use tokio::time::MissedTickBehavior;
use tracing::Instrument;
use transaction_fees::{unix_now, TransactionPayment};

use crate::retries::{next_retry_state, retry_is_due, RetryDue};

const LOG_TARGET: &str = "messaging-outbound-claim";

pub async fn run(
	hyperbridge: SubstrateClient<KeccakSubstrateChain>,
	destinations: HashMap<StateMachine, Arc<dyn IsmpProvider>>,
	consensus_hosts: HashMap<StateMachine, Arc<dyn IsmpHost>>,
	tx_payment: Option<Arc<TransactionPayment>>,
) -> Result<(), anyhow::Error> {
	let hb_provider: Arc<dyn IsmpProvider> = Arc::new(hyperbridge.clone());
	let payee_bytes: [u8; 32] = hyperbridge.signer.public().0;

	let mut interval = tokio::time::interval(Duration::from_secs(crate::CLAIM_INTERVAL_SECS));
	interval.set_missed_tick_behavior(MissedTickBehavior::Delay);

	loop {
		interval.tick().await;
		let now = unix_now();

		let pending =
			live_claims(read_pending_claims(&tx_payment).await, &destinations, now, |c| {
				(c.destination, c.retry)
			});
		if pending.is_empty() {
			continue;
		}

		let (claimed, unclaimed) = match partition_claimed(&hyperbridge, &pending).await {
			Ok(parts) => parts,
			Err(err) => {
				tracing::warn!(
					target: LOG_TARGET,
					?err,
					"could not check claimed status on Hyperbridge; processing all rows without filtering",
				);
				(Vec::new(), pending)
			},
		};

		if !claimed.is_empty() {
			tracing::info!(
				target: LOG_TARGET,
				count = claimed.len(),
				"dropping claims already redeemed on Hyperbridge",
			);
			delete_claims(&tx_payment, &claimed).await;
		}

		let mut committed =
			committed_heights(&hyperbridge, &destinations, unclaimed.iter().map(|c| c.destination))
				.await;

		// Bring Hyperbridge's view of any lagging destination up to the highest
		// pending delivery height before fanning out — once per destination,
		// not per claim, so concurrent claims don't submit byte-identical
		// consensus proofs that collide in Hyperbridge's transaction pool.
		let advanced = advance_lagging_destinations(
			&hb_provider,
			&consensus_hosts,
			&committed,
			unclaimed.iter().map(|c| (c.destination, c.delivery_height)),
		)
		.await;
		committed
			.extend(committed_heights(&hyperbridge, &destinations, advanced.into_iter()).await);

		let claims = unclaimed.into_iter().filter_map(|pending| {
			let dest = destinations.get(&pending.destination)?.clone();
			let committed = committed.get(&pending.destination).copied();
			let dest_height = claim_height(pending.retry, committed, pending.delivery_height, now)?;
			Some((pending, dest, dest_height))
		});

		futures::stream::iter(claims)
			.for_each_concurrent(
				hb_provider.max_concurrent_queries(),
				|(pending, dest, dest_height)| {
					let span = tracing::info_span!(
						"outbound_claim",
						destination = %pending.destination,
						delivery_height = pending.delivery_height,
						set_id = pending.set_id,
					);
					let hb = &hyperbridge;
					let hb_view = hb_provider.clone();
					let tp = tx_payment.clone();
					async move {
						match process_claim(hb, hb_view, dest, &pending, payee_bytes, dest_height)
							.await
						{
							Ok(()) => {
								tracing::info!(target: LOG_TARGET, "claim submitted");
								delete_claims(&tp, std::slice::from_ref(&pending)).await;
							},
							Err(err) if err.is::<DeliveredByAnotherRelayer>() => {
								tracing::warn!(target: LOG_TARGET, %err, "dropping claim");
								delete_claims(&tp, std::slice::from_ref(&pending)).await;
							},
							Err(err) => {
								tracing::error!(target: LOG_TARGET, ?err, "claim failed");
								let Some(tp) = &tp else { return };
								let retry = next_retry_state(
									pending.retry,
									now,
									Duration::from_secs(crate::CLAIM_INTERVAL_SECS),
									true,
								);
								if retry_is_due(retry, now) == RetryDue::Expired {
									tracing::warn!(
										target: LOG_TARGET,
										attempts = retry.attempts,
										"claim kept failing; leaving it with its last error for an operator",
									);
								}
								if let Err(err) = tp
									.record_rotation_claim_failure(
										&pending.destination.to_string(),
										pending.set_id,
										retry,
										format!("{err:#}"),
									)
									.await
								{
									tracing::warn!(target: LOG_TARGET, ?err, "failed to record claim failure");
								}
							},
						}
					}
					.instrument(span)
				},
			)
			.await;
	}
}

async fn delete_claims(
	tx_payment: &Option<Arc<TransactionPayment>>,
	claims: &[PendingConsensusDeliveryClaim],
) {
	let Some(tp) = tx_payment else { return };
	for claim in claims {
		if let Err(err) =
			tp.delete_rotation_claim(&claim.destination.to_string(), claim.set_id).await
		{
			tracing::warn!(
				target: LOG_TARGET,
				?err,
				destination = %claim.destination,
				set_id = claim.set_id,
				"failed to delete claim row",
			);
		}
	}
}

async fn read_pending_claims(
	tx_payment: &Option<Arc<TransactionPayment>>,
) -> Vec<PendingConsensusDeliveryClaim> {
	let Some(tp) = tx_payment else { return Vec::new() };
	match tp.list_pending_rotation_claims().await {
		Ok(rows) => {
			let mut claims: Vec<PendingConsensusDeliveryClaim> = rows
				.into_iter()
				.filter_map(|row| {
					let destination = match StateMachine::from_str(&row.dest) {
						Ok(sm) => sm,
						Err(err) => {
							tracing::warn!(
								target: LOG_TARGET,
								dest = %row.dest,
								?err,
								"unparseable state machine in DB row; skipping",
							);
							return None;
						},
					};
					Some(PendingConsensusDeliveryClaim {
						destination,
						delivery_height: row.rotation_height as u64,
						set_id: row.set_id as u64,
						retry: row.retry,
					})
				})
				.collect();
			claims.sort_by_key(|c| (c.delivery_height, c.set_id));
			claims
		},
		Err(err) => {
			tracing::warn!(target: LOG_TARGET, ?err, "could not read pending claims; skipping tick");
			Vec::new()
		},
	}
}

pub async fn partition_claimed(
	hyperbridge: &SubstrateClient<KeccakSubstrateChain>,
	pending: &[PendingConsensusDeliveryClaim],
) -> anyhow::Result<(Vec<PendingConsensusDeliveryClaim>, Vec<PendingConsensusDeliveryClaim>)> {
	let block_hash = hyperbridge
		.rpc
		.chain_get_block_hash(None)
		.await?
		.ok_or_else(|| anyhow!("failed to fetch latest Hyperbridge block hash"))?;

	let mut claimed = Vec::new();
	let mut unclaimed = Vec::new();

	for item in pending {
		let key = outbound_consensus_rotations_claimed_storage_key(item.destination, item.set_id);
		let raw = hyperbridge.client.storage().at(block_hash).fetch_raw(key).await.with_context(
			|| {
				format!(
					"OutboundConsensusRotationsClaimed lookup ({:?}, {})",
					item.destination, item.set_id,
				)
			},
		)?;

		// The stored value is `()` — any presence (including empty bytes from OptionQuery)
		// means the slot is taken.
		let is_claimed = match raw {
			Some(bytes) => <()>::decode(&mut &*bytes).is_ok() || bytes.is_empty(),
			None => false,
		};

		if is_claimed {
			claimed.push(item.clone());
		} else {
			unclaimed.push(item.clone());
		}
	}

	Ok((claimed, unclaimed))
}

/// Log target for the helpers shared by both claim tasks. `tracing` requires a const target, so
/// they can't log under each caller's own target.
const ADVANCE_LOG_TARGET: &str = "messaging-claim-advance";

/// Claims worth looking at this tick. Expired rows stay in the database with their last error in
/// `note`, and rows for a destination that isn't configured wait until it is again.
pub fn live_claims<T>(
	pending: Vec<T>,
	destinations: &HashMap<StateMachine, Arc<dyn IsmpProvider>>,
	now: u64,
	key: impl Fn(&T) -> (StateMachine, RetryState),
) -> Vec<T> {
	let unconfigured: BTreeSet<StateMachine> = pending
		.iter()
		.map(|claim| key(claim).0)
		.filter(|destination| !destinations.contains_key(destination))
		.collect();
	for destination in unconfigured {
		tracing::warn!(
			target: ADVANCE_LOG_TARGET,
			%destination,
			"destination is not configured; its claims wait until it is",
		);
	}

	pending
		.into_iter()
		.filter(|claim| {
			let (destination, retry) = key(claim);
			destinations.contains_key(&destination) && retry_is_due(retry, now) != RetryDue::Expired
		})
		.collect()
}

/// Hyperbridge's latest committed height for every given destination. It reads the best block so a
/// height [`advance_lagging_destinations`] just posted is seen right away. A destination
/// Hyperbridge has never committed a height for reads as zero, so its first height can be posted.
/// Destinations whose height can't be read are left out and their claims wait for the next tick.
pub async fn committed_heights(
	hyperbridge: &SubstrateClient<KeccakSubstrateChain>,
	destinations: &HashMap<StateMachine, Arc<dyn IsmpProvider>>,
	pending: impl Iterator<Item = StateMachine>,
) -> BTreeMap<StateMachine, u64> {
	let pending: BTreeSet<_> = pending.collect();
	if pending.is_empty() {
		return BTreeMap::new();
	}
	let best = hyperbridge
		.rpc
		.chain_get_block_hash(None)
		.await
		.map_err(anyhow::Error::from)
		.and_then(|hash| hash.ok_or_else(|| anyhow!("no best block")));
	let storage = match best {
		Ok(hash) => hyperbridge.client.storage().at(hash),
		Err(err) => {
			tracing::warn!(target: ADVANCE_LOG_TARGET, ?err, "could not read Hyperbridge storage");
			return BTreeMap::new();
		},
	};

	let mut heights = BTreeMap::new();
	for destination in pending {
		let Some(dest) = destinations.get(&destination) else { continue };
		let key = latest_state_machine_height_storage_key(dest.state_machine_id());
		let height = storage
			.fetch_raw(key)
			.await
			.map_err(anyhow::Error::from)
			.and_then(|raw| Ok(raw.map(|bytes| u64::decode(&mut &*bytes)).transpose()?));
		match height {
			Ok(height) => {
				heights.insert(destination, height.unwrap_or_default());
			},
			Err(err) => tracing::warn!(
				target: ADVANCE_LOG_TARGET,
				%destination,
				?err,
				"could not read committed height; claims wait for the next tick",
			),
		}
	}
	heights
}

/// Submit a consensus proof for every destination whose committed height on
/// Hyperbridge is behind a pending delivery height, targeting the highest
/// height pending for that destination.
///
/// Called once per tick before the per-claim fan-out. Advancing inside each
/// claim future would submit byte-identical consensus proofs concurrently,
/// which collide in Hyperbridge's transaction pool (the unsigned extrinsic's
/// `provides` tag hashes the proof content) and fail all but one of the
/// claims for that tick; it would also submit a redundant proof even when
/// Hyperbridge is already past the delivery height.
///
/// Destinations whose consensus host can't advance the counterparty are
/// covered by the default no-op `advance_counterparty_to`. Failures here are
/// logged and the claims wait for the next tick. Returns the destinations
/// that were advanced, whose heights are worth reading again.
pub async fn advance_lagging_destinations(
	hb_provider: &Arc<dyn IsmpProvider>,
	consensus_hosts: &HashMap<StateMachine, Arc<dyn IsmpHost>>,
	committed: &BTreeMap<StateMachine, u64>,
	pending: impl Iterator<Item = (StateMachine, u64)>,
) -> BTreeSet<StateMachine> {
	let mut max_heights: BTreeMap<StateMachine, u64> = BTreeMap::new();
	for (destination, delivery_height) in pending {
		let entry = max_heights.entry(destination).or_default();
		*entry = (*entry).max(delivery_height);
	}

	let mut advanced = BTreeSet::new();
	for (destination, target_height) in max_heights {
		let Some(host) = consensus_hosts.get(&destination) else { continue };
		let Some(&committed) = committed.get(&destination) else { continue };
		if committed >= target_height {
			continue;
		}

		tracing::info!(
			target: ADVANCE_LOG_TARGET,
			%destination,
			committed,
			target_height,
			"advancing Hyperbridge's view of destination for pending claims",
		);
		match host.advance_counterparty_to(hb_provider.clone(), target_height).await {
			Ok(()) => {
				advanced.insert(destination);
			},
			Err(err) => tracing::warn!(
				target: ADVANCE_LOG_TARGET,
				%destination,
				?err,
				"failed to advance destination height; claims will retry on next tick",
			),
		}
	}
	advanced
}

/// The committed destination height to claim at, once the backoff has passed and Hyperbridge has
/// reached the delivery height. Waiting for that height never counts as a failed attempt, only a
/// claim that was actually tried and failed does.
pub(crate) fn claim_height(
	retry: RetryState,
	committed: Option<u64>,
	delivery_height: u64,
	now: u64,
) -> Option<u64> {
	committed.filter(|committed| {
		*committed >= delivery_height && retry_is_due(retry, now) == RetryDue::Due
	})
}

/// The destination recorded another relayer for this rotation, so the claim can never succeed.
#[derive(Debug)]
pub struct DeliveredByAnotherRelayer(pub H160);

impl std::fmt::Display for DeliveredByAnotherRelayer {
	fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		write!(f, "rotation was delivered by another relayer {:?}", self.0)
	}
}

impl std::error::Error for DeliveredByAnotherRelayer {}

pub async fn process_claim(
	hyperbridge: &SubstrateClient<KeccakSubstrateChain>,
	hb_provider: Arc<dyn IsmpProvider>,
	dest: Arc<dyn IsmpProvider>,
	pending: &PendingConsensusDeliveryClaim,
	payee: [u8; 32],
	dest_height: u64,
) -> anyhow::Result<()> {
	observe_challenge_period(dest.clone(), hb_provider.clone(), dest_height)
		.await
		.context("observe_challenge_period")?;

	let evm_host = dest
		.ismp_host_contract()
		.ok_or_else(|| anyhow!("destination {} has no EvmHost address", pending.destination))?;

	// Only a slot that clearly names someone else drops the claim. Providers that can't read raw
	// storage fall through to the claim itself.
	let slot = epochs_slot(pending.set_id);
	if let Ok(Some(value)) = dest
		.query_storage(StorageKey::Evm { contract: evm_host, slot }, Some(dest_height))
		.await
	{
		let relayer = value.len().checked_sub(20).map(|start| H160::from_slice(&value[start..]));
		if let Some(relayer) = relayer
			.filter(|relayer| !relayer.is_zero() && relayer.as_bytes() != dest.address().as_slice())
		{
			return Err(DeliveredByAnotherRelayer(relayer).into());
		}
	}

	let proof_bytes = dest
		.query_state_proof(
			dest_height,
			StateProofQueryType::Arbitrary(vec![epochs_slot_key(evm_host, pending.set_id)]),
		)
		.await
		.context("query_state_proof")?;

	let msg = outbound_consensus_delivery_message(pending.set_id, pending.destination, payee);
	let claim = OutboundConsensusDeliveryClaim {
		state_proof: Proof {
			height: StateMachineHeight { id: dest.state_machine_id(), height: dest_height },
			proof: proof_bytes,
		},
		set_id: pending.set_id,
		payee,
		signature: dest.sign(&msg),
	};

	tracing::info!(
		target: LOG_TARGET,
		destination = %pending.destination,
		set_id = pending.set_id,
		dest_height,
		"submitting outbound consensus delivery claim",
	);

	hyperbridge
		.submit_outbound_consensus_delivery_claim(claim)
		.await
		.context("submit_outbound_consensus_delivery_claim")
}

/// The storage slot of `EvmHost._epochs[set_id]`.
fn epochs_slot(set_id: u64) -> H256 {
	derive_map_key(U256::from(set_id).to_big_endian().to_vec(), EVM_HOST_EPOCHS_SLOT)
}

/// Builds the 52-byte EIP-1186 storage key for `EvmHost._epochs[set_id]`.
fn epochs_slot_key(evm_host: H160, set_id: u64) -> Vec<u8> {
	[evm_host.as_bytes(), epochs_slot(set_id).as_bytes()].concat()
}

#[cfg(test)]
mod tests {
	use super::*;
	use tesseract_primitives::mocks::MockHost;

	const NOW: u64 = 1_700_000_000;

	#[test]
	fn claims_wait_until_hyperbridge_reaches_the_delivery_height() {
		let fresh = RetryState::default();
		assert_eq!(claim_height(fresh, None, 10, NOW), None);
		assert_eq!(claim_height(fresh, Some(9), 10, NOW), None);
		assert_eq!(claim_height(fresh, Some(12), 10, NOW), Some(12));
	}

	#[test]
	fn failed_claims_back_off_then_expire() {
		let backing_off = RetryState { attempts: 1, created_at: NOW, next_attempt_at: NOW + 1 };
		assert_eq!(claim_height(backing_off, Some(12), 10, NOW), None);

		let worn_out = RetryState { attempts: u32::MAX, created_at: NOW, next_attempt_at: 0 };
		assert_eq!(claim_height(worn_out, Some(12), 10, NOW), None);
	}

	#[test]
	fn expired_and_unconfigured_claims_are_kept_but_not_tried() {
		let destination = StateMachine::Evm(1);
		let fresh = (destination, RetryState::default());
		let worn_out = (destination, RetryState { attempts: u32::MAX, ..Default::default() });
		let unconfigured = (StateMachine::Evm(2), RetryState::default());

		let provider: Arc<dyn IsmpProvider> = Arc::new(MockHost::new((), 0, destination));
		let destinations = HashMap::from([(destination, provider)]);
		let live = live_claims(vec![fresh, worn_out, unconfigured], &destinations, NOW, |c| *c);
		assert_eq!(live, vec![fresh]);
	}
}
