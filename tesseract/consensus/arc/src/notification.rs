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

use crate::ArcHost;
use arc_primitives::{VerifierState, VerifierStateUpdate};
use arc_prover::{header_hash, Keccak256Hasher, ProverError};
use arc_verifier::{error::Error as VerifierError, verify_arc_update, verify_vouching};
use codec::Decode;
use ismp_arc::ConsensusState;
use std::{sync::Arc, time::Duration};
use tesseract_primitives::IsmpProvider;

/// Blocks behind the observed tip at which to capture updates when the node
/// serves historical proofs, keeping the target within every load-balanced
/// backend's view of the chain while staying cheap to prove.
const TIP_BUFFER: u64 = 4;

/// Attempts at capturing a tip update before giving up on the tip. A node
/// stores a bare quorum of signatures when a block is decided and fills in the
/// rest about a second later, and load-balanced backends hold different sets,
/// so a certificate that falls short of vouching is often complete on the
/// next look.
const CAPTURE_ATTEMPTS: usize = 3;

/// What capturing the newest finalized block came to.
enum Newest {
	/// Nothing past the trusted height yet
	UpToDate,
	/// An update the client will accept
	Verified(VerifierStateUpdate),
	/// The trusted validator set does not vouch for the block at this height
	Unvouched {
		height: u64,
		/// Whether the node proved it at an exact height
		historical: bool,
	},
}

/// Notification logic for the Arc relayer, returning the updates to submit in
/// order.
///
/// Submits the newest finalized block for as long as the counterparty's
/// trusted validator set vouches for it, which it does while its members still
/// sign with more than 1/3 of its voting power. Once the active set has moved
/// further than that, the client is stepped through the change instead: to the
/// newest block the trusted set does vouch for, then to that block's child,
/// which is verified from its parent's state and needs no vouching. Stepping
/// needs a node that serves historical proofs.
pub async fn consensus_notification(
	client: &ArcHost,
	counterparty: Arc<dyn IsmpProvider>,
) -> anyhow::Result<Vec<VerifierStateUpdate>> {
	let consensus_state_serialized: Vec<u8> =
		counterparty.query_consensus_state(None, client.consensus_state_id).await?;
	let consensus_state: ConsensusState =
		ConsensusState::decode(&mut &consensus_state_serialized[..])?;
	let trusted: VerifierState = consensus_state.into();

	let mut unvouched = None;
	let mut last_error = None;
	for attempt in 0..CAPTURE_ATTEMPTS {
		if attempt > 0 {
			tokio::time::sleep(Duration::from_secs(1)).await;
		}
		match capture_newest(client, &trusted).await {
			Ok(Newest::UpToDate) => return Ok(Vec::new()),
			Ok(Newest::Verified(update)) => return Ok(vec![update]),
			Ok(Newest::Unvouched { height, historical }) => unvouched = Some((height, historical)),
			Err(e) => {
				log::debug!(
					target: crate::LOG_TARGET,
					"Capture attempt {attempt} at the tip failed: {e:?}"
				);
				last_error = Some(e);
			},
		}
	}

	let Some((unvouched_height, historical)) = unvouched else {
		return Err(last_error.expect("every attempt returned, errored or found an unvouched tip"));
	};

	if !historical {
		log::warn!(
			target: crate::LOG_TARGET,
			"Can't step through the validator set change: the node doesn't serve historical \
			 proofs. Retrying at the next tip; if this persists, point `rpc_url` at a node with \
			 an `eth_getProof` window"
		);
		return Ok(Vec::new());
	}

	// Find the newest block the trusted set still vouches for, keeping the
	// certificate it was judged by. Every block up to the first validator set
	// change is vouched for and the captured tip is not, so the search always
	// ends on a vouched block followed by an unvouched one.
	let mut vouched = None;
	let mut vouched_height = trusted.finalized_height;
	let mut unvouched_height = unvouched_height;
	while unvouched_height - vouched_height > 1 {
		let height = vouched_height + (unvouched_height - vouched_height) / 2;
		let certificate = client.prover.fetch_certificate(height).await?;
		if verify_vouching(&trusted.current_validators, &certificate).is_ok() {
			vouched_height = height;
			vouched = Some(certificate);
		} else {
			unvouched_height = height;
		}
	}

	let mut updates = Vec::new();
	let mut state = trusted.clone();
	match vouched {
		Some(certificate) => {
			let update = client.prover.fetch_update_for(certificate).await?;
			state = verify_arc_update::<Keccak256Hasher>(state, update.clone())?;
			updates.push(update);
		},
		// Nothing past the trusted height is vouched for, so everything rests
		// on the trusted block itself being this chain's.
		None => {
			let header = client.prover.fetch_header(trusted.finalized_height).await?;
			let hash = header_hash(&header);
			anyhow::ensure!(
				hash == trusted.finalized_hash,
				"The consensus state's finalized hash {:?} is not block {} of this chain ({hash:?}), \
				 so the client can't be stepped forward from it",
				trusted.finalized_hash,
				trusted.finalized_height,
			);
		},
	}

	// The next block's validators are read from the block just reached, which
	// is where the set the trusted validators couldn't vouch for comes from.
	let child = client.prover.fetch_update(state.finalized_height + 1).await?;
	verify_arc_update::<Keccak256Hasher>(state, child.clone())?;
	updates.push(child);

	Ok(updates)
}

/// Capture the newest finalized update: deterministically at a height just
/// behind the tip, or, only when the node reports it can't serve historical
/// proofs, via the `"latest"`-anchored capture.
async fn capture_newest(client: &ArcHost, trusted: &VerifierState) -> anyhow::Result<Newest> {
	let latest_height = client.prover.latest_height().await?;
	if latest_height <= trusted.finalized_height {
		log::trace!(target: crate::LOG_TARGET, "No new finalized blocks");
		return Ok(Newest::UpToDate);
	}

	let (update, historical) =
		match client.prover.fetch_update(latest_height.saturating_sub(TIP_BUFFER)).await {
			Ok(update) => (update, true),
			Err(ProverError::HistoricalProofsUnavailable { message, .. }) => {
				log::debug!(
					target: crate::LOG_TARGET,
					"Node doesn't serve historical proofs ({message}), using latest-anchored capture"
				);
				(client.prover.fetch_latest_update().await?, false)
			},
			Err(e) => return Err(e.into()),
		};

	let height = update.certificate.height;
	if height <= trusted.finalized_height {
		return Ok(Newest::UpToDate);
	}

	match verify_arc_update::<Keccak256Hasher>(trusted.clone(), update.clone()) {
		Ok(_) => Ok(Newest::Verified(update)),
		Err(VerifierError::InsufficientTrustedPower { signed, total }) => {
			log::info!(
				target: crate::LOG_TARGET,
				"The trusted validator set doesn't vouch for block {height} ({signed} of {total} \
				 voting power signed)"
			);
			Ok(Newest::Unvouched { height, historical })
		},
		Err(e) => Err(e.into()),
	}
}
