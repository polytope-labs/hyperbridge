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
use arc_prover::{Keccak256Hasher, ProverError};
use arc_verifier::{error::Error as VerifierError, verify_arc_update, verify_certificate};
use codec::Decode;
use ismp_arc::ConsensusState;
use std::sync::Arc;
use tesseract_primitives::IsmpProvider;

/// Blocks behind the observed tip at which to capture updates when the node
/// serves historical proofs, keeping the target within every load-balanced
/// backend's view of the chain while staying cheap to prove.
const TIP_BUFFER: u64 = 4;

/// Notification logic for the Arc relayer.
///
/// Submits the newest finalized block for as long as the counterparty's
/// trusted validator set vouches for it, which it does while its members still
/// sign with more than 2/3 of its voting power. Once the active set has moved
/// further than that, the client is stepped through the change instead: first
/// to the newest block the trusted set does vouch for, then to that block's
/// child, which is verified from its parent's state and needs no vouching.
/// Both steps need a node that serves historical proofs.
pub async fn consensus_notification(
	client: &ArcHost,
	counterparty: Arc<dyn IsmpProvider>,
) -> anyhow::Result<Option<VerifierStateUpdate>> {
	let latest_height = client.prover.latest_height().await?;

	let consensus_state_serialized: Vec<u8> =
		counterparty.query_consensus_state(None, client.consensus_state_id).await?;
	let consensus_state: ConsensusState =
		ConsensusState::decode(&mut &consensus_state_serialized[..])?;
	let trusted: VerifierState = consensus_state.into();

	if latest_height <= trusted.finalized_height {
		log::trace!(target: crate::LOG_TARGET, "No new finalized blocks");
		return Ok(None);
	}

	// Capture the newest finalized update: deterministically at a height just
	// behind the tip, or, only when the node reports it can't serve historical
	// proofs, via the `"latest"`-anchored capture.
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

	if update.certificate.height <= trusted.finalized_height {
		return Ok(None);
	}

	match verify_arc_update::<Keccak256Hasher>(trusted.clone(), update.clone()) {
		Ok(_) => return Ok(Some(update)),
		Err(VerifierError::InsufficientTrustedPower { signed, total }) => log::info!(
			target: crate::LOG_TARGET,
			"The trusted validator set no longer vouches for block {} ({signed} of {total} \
			 voting power signed), stepping through the validator set change",
			update.certificate.height
		),
		Err(e) => return Err(e.into()),
	}

	if !historical {
		log::warn!(
			target: crate::LOG_TARGET,
			"Can't step through the validator set change: the node doesn't serve historical \
			 proofs. Retrying at the next tip; if this persists, point `rpc_url` at a node with \
			 an `eth_getProof` window"
		);
		return Ok(None);
	}

	// Find the newest block the trusted set still vouches for. Every block up
	// to the first validator set change is vouched for and the captured update
	// is not, so the search always ends on a vouched block followed by an
	// unvouched one.
	let mut vouched = trusted.finalized_height;
	let mut unvouched = update.certificate.height;
	while unvouched - vouched > 1 {
		let height = vouched + (unvouched - vouched) / 2;
		let certificate = client.prover.fetch_certificate(height).await?;
		if verify_certificate(&trusted.current_validators, &certificate).is_ok() {
			vouched = height;
		} else {
			unvouched = height;
		}
	}

	// When nothing past the trusted height is vouched for, its child is still
	// provable: the child's validators are read from the trusted block itself.
	let target = vouched.max(trusted.finalized_height + 1);
	let update = client.prover.fetch_update(target).await?;
	verify_arc_update::<Keccak256Hasher>(trusted, update.clone())?;

	Ok(Some(update))
}
