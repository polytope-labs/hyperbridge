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

//! Periodic task that claims outbound request delivery rewards.
//!
//! Each time the relayer delivers a hyperbridge-originated request, the delivery path writes a
//! row to the local DB. This task wakes on a fixed interval, reads those rows, skips anything
//! already claimed on Hyperbridge, and submits the remaining claims in parallel.

use std::{collections::HashMap, sync::Arc, time::Duration};

use anyhow::{anyhow, Context as _};
use codec::Decode;
use futures::StreamExt;
use ismp::{
	consensus::StateMachineHeight, host::StateMachine, messaging::Proof, router::PostRequest,
};
use pallet_ismp::child_trie::request_receipt_storage_key;
use pallet_ismp_relayer::{
	outbound_request_delivery_message, OutboundRequestDeliveryClaim, REQUEST_RECEIPTS_SLOT,
};
use primitive_types::{H160, H256};
use sp_core::Pair;
use subxt_utils::outbound_requests_claimed_storage_key;
use tesseract_evm::derive_map_key;
use tesseract_primitives::{
	observe_challenge_period, IsmpHost, IsmpProvider, PendingRequestDeliveryClaim,
	StateProofQueryType,
};
use tesseract_substrate::{config::KeccakSubstrateChain, SubstrateClient};
use tokio::time::MissedTickBehavior;
use tracing::Instrument;
use transaction_fees::{unix_now, TransactionPayment};

use crate::{
	outbound_claim::{advance_lagging_destinations, claim_step, committed_heights, ClaimStep},
	retries::next_retry_state,
};

const LOG_TARGET: &str = "messaging-outbound-request-claim";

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

		let pending = read_pending_claims(&tx_payment).await;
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

		let committed = committed_heights(
			&hyperbridge,
			&destinations,
			unclaimed.iter().map(|c| c.destination()),
		)
		.await;

		// Bring Hyperbridge's view of any lagging destination up to the highest
		// pending delivery height before fanning out — once per destination,
		// not per claim, so concurrent claims don't submit byte-identical
		// consensus proofs that collide in Hyperbridge's transaction pool.
		advance_lagging_destinations(
			&hb_provider,
			&consensus_hosts,
			&committed,
			unclaimed.iter().map(|c| (c.destination(), c.delivery_height)),
		)
		.await;

		let now = unix_now();
		let mut dropped = Vec::new();
		let mut claims = Vec::new();
		for pending in unclaimed {
			let Some(dest) = destinations.get(&pending.destination()).cloned() else {
				tracing::warn!(
					target: LOG_TARGET,
					destination = %pending.destination(),
					commitment = %pending.commitment(),
					"no provider for destination; dropping claim",
				);
				dropped.push(pending);
				continue;
			};
			let committed = committed.get(&pending.destination()).copied();
			match claim_step(pending.retry, committed, pending.delivery_height, now) {
				ClaimStep::Expired => {
					tracing::warn!(
						target: LOG_TARGET,
						destination = %pending.destination(),
						commitment = %pending.commitment(),
						attempts = pending.retry.attempts,
						"claim kept failing; dropping it",
					);
					dropped.push(pending);
				},
				ClaimStep::Wait => {},
				ClaimStep::Claim(dest_height) => claims.push((pending, dest, dest_height)),
			}
		}
		delete_claims(&tx_payment, &dropped).await;

		futures::stream::iter(claims)
			.for_each_concurrent(
				hb_provider.max_concurrent_queries(),
				|(pending, dest, dest_height)| {
					let span = tracing::info_span!(
						"outbound_request_claim",
						destination = %pending.destination(),
						delivery_height = pending.delivery_height,
						commitment = %pending.commitment(),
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
							Err(err) => {
								tracing::error!(target: LOG_TARGET, ?err, "claim failed");
								let Some(tp) = &tp else { return };
								let retry = next_retry_state(
									pending.retry,
									unix_now(),
									Duration::from_secs(crate::CLAIM_INTERVAL_SECS),
									true,
								);
								let commitment = hex::encode(pending.commitment().0);
								if let Err(err) = tp
									.record_request_claim_failure(
										&commitment,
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
	claims: &[PendingRequestDeliveryClaim],
) {
	let Some(tp) = tx_payment else { return };
	for claim in claims {
		if let Err(err) = tp.delete_request_claim(&hex::encode(claim.commitment().0)).await {
			tracing::warn!(
				target: LOG_TARGET,
				?err,
				commitment = %claim.commitment(),
				"failed to delete claim row",
			);
		}
	}
}

async fn read_pending_claims(
	tx_payment: &Option<Arc<TransactionPayment>>,
) -> Vec<PendingRequestDeliveryClaim> {
	let Some(tp) = tx_payment else { return Vec::new() };
	match tp.list_pending_request_claims().await {
		Ok(rows) => {
			let mut claims: Vec<PendingRequestDeliveryClaim> = rows
				.into_iter()
				.filter_map(|row| {
					let request = match PostRequest::decode(&mut &*row.encoded_request) {
						Ok(r) => r,
						Err(err) => {
							tracing::warn!(
								target: LOG_TARGET,
								commitment = %row.commitment,
								?err,
								"undecodable encoded_request in DB; skipping row",
							);
							return None;
						},
					};
					Some(PendingRequestDeliveryClaim {
						request,
						delivery_height: row.delivery_height as u64,
						retry: row.retry,
					})
				})
				.collect();
			claims.sort_by_key(|c| c.delivery_height);
			claims
		},
		Err(err) => {
			tracing::warn!(
				target: LOG_TARGET,
				?err,
				"could not read pending claims; skipping tick"
			);
			Vec::new()
		},
	}
}

pub async fn partition_claimed(
	hyperbridge: &SubstrateClient<KeccakSubstrateChain>,
	pending: &[PendingRequestDeliveryClaim],
) -> anyhow::Result<(Vec<PendingRequestDeliveryClaim>, Vec<PendingRequestDeliveryClaim>)> {
	let block_hash = hyperbridge
		.rpc
		.chain_get_block_hash(None)
		.await?
		.ok_or_else(|| anyhow!("failed to fetch latest Hyperbridge block hash"))?;

	let mut claimed = Vec::new();
	let mut unclaimed = Vec::new();

	for item in pending {
		let commitment = item.commitment();
		let key = outbound_requests_claimed_storage_key(commitment);
		let raw = hyperbridge
			.client
			.storage()
			.at(block_hash)
			.fetch_raw(key)
			.await
			.with_context(|| format!("OutboundRequestsClaimed lookup ({})", commitment))?;

		if raw.is_some() {
			claimed.push(item.clone());
		} else {
			unclaimed.push(item.clone());
		}
	}

	Ok((claimed, unclaimed))
}

pub async fn process_claim(
	hyperbridge: &SubstrateClient<KeccakSubstrateChain>,
	hb_provider: Arc<dyn IsmpProvider>,
	dest: Arc<dyn IsmpProvider>,
	pending: &PendingRequestDeliveryClaim,
	payee: [u8; 32],
	dest_height: u64,
) -> anyhow::Result<()> {
	let destination = pending.destination();
	let commitment = pending.commitment();

	observe_challenge_period(dest.clone(), hb_provider.clone(), dest_height)
		.await
		.context("observe_challenge_period")?;

	let key = receipt_key_for(destination, commitment, dest.ismp_host_contract())?;

	let proof_bytes = dest
		.query_state_proof(dest_height, StateProofQueryType::Arbitrary(vec![key]))
		.await
		.context("query_state_proof on destination")?;

	let msg = outbound_request_delivery_message(commitment, destination, payee);
	let signature = dest.sign(&msg);

	let claim = OutboundRequestDeliveryClaim {
		request: pending.request.clone(),
		state_proof: Proof {
			height: StateMachineHeight { id: dest.state_machine_id(), height: dest_height },
			proof: proof_bytes,
		},
		payee,
		signature,
	};

	tracing::info!(
		target: LOG_TARGET,
		destination = %destination,
		commitment = %commitment,
		dest_height,
		"submitting outbound request delivery claim",
	);

	hyperbridge
		.submit_outbound_request_delivery_claim(claim)
		.await
		.context("submit_outbound_request_delivery_claim")?;

	Ok(())
}

fn receipt_key_for(
	destination: StateMachine,
	commitment: H256,
	ismp_host: Option<H160>,
) -> anyhow::Result<Vec<u8>> {
	if destination.is_evm() {
		let host = ismp_host.ok_or_else(|| {
			anyhow!("no IsmpHost contract address for EVM destination {destination}")
		})?;
		let slot = derive_map_key(commitment.0.to_vec(), REQUEST_RECEIPTS_SLOT);
		let mut key = host.0.to_vec();
		key.extend_from_slice(&slot.0);
		Ok(key)
	} else if destination.is_substrate() {
		Ok(request_receipt_storage_key(commitment))
	} else {
		Err(anyhow!("unsupported destination state machine: {destination}"))
	}
}
