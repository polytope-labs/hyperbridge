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

//! Live integration tests against the Arc testnet.
//!
//! Configuration:
//! - `ARC_RPC_URL`: execution JSON-RPC for headers/proofs/storage (defaults to the public drpc
//!   endpoint — the official rpc.testnet.arc.network no longer serves `eth_getProof`, and providers
//!   like Alchemy don't proxy `arc_getCertificate`).
//! - `ARC_CERT_RPC_URL`: endpoint serving `arc_getCertificate` (defaults to the same drpc endpoint,
//!   which proxies the consensus node).
//! - `ARC_HISTORICAL_RPC_URL`: endpoint with a historical `eth_getProof` window that also serves
//!   `arc_getCertificate` (e.g. Dwellir's Arc mainnet). There is no public default, so
//!   `test_arc_historical_consensus_client` skips itself when this is unset or empty.

use crate::{header_hash, ArcProver, Keccak256Hasher};
use arc_primitives::{Validator, ValidatorSet};
use arc_verifier::{error::Error as VerifierError, verify_arc_update};
use primitive_types::H256;
use std::time::Duration;

/// Public Arc testnet JSON-RPC endpoint serving both `eth_getProof` (at
/// `"latest"` only) and `arc_getCertificate`.
const DEFAULT_ARC_TESTNET_RPC: &str = "https://arc-testnet.drpc.org";

/// How many consecutive updates to follow.
const UPDATES_TO_FOLLOW: u64 = 5;

/// Read an endpoint variable, treating an unset or empty one as absent so that
/// CI passing through an unconfigured secret behaves like no override at all.
fn env_endpoint(var: &str) -> Option<String> {
	std::env::var(var).ok().filter(|url| !url.trim().is_empty())
}

/// Read an endpoint override, falling back to the public testnet endpoint.
fn endpoint(var: &str) -> String {
	env_endpoint(var).unwrap_or_else(|| DEFAULT_ARC_TESTNET_RPC.to_string())
}

fn prover() -> Result<ArcProver, anyhow::Error> {
	Ok(ArcProver::with_certificate_endpoint(endpoint("ARC_RPC_URL"), endpoint("ARC_CERT_RPC_URL"))?)
}

fn init_tracing() {
	let _ = tracing_subscriber::fmt()
		.with_env_filter(
			tracing_subscriber::EnvFilter::try_from_default_env()
				.unwrap_or_else(|_| "arc_prover=trace,info".into()),
		)
		.try_init();
}

/// Follows Arc testnet consensus, mirroring `test_beefy_consensus_client`:
/// bootstrap a trusted state from a storage proof, then repeatedly fetch
/// finalized updates (commit certificate + header + validator set proof) and
/// run them through the exact verification the on-chain client performs.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires network access to the Arc testnet — set ARC_RPC_URL / ARC_CERT_RPC_URL to override the default RPC and run with --ignored"]
async fn test_arc_consensus_client() -> Result<(), anyhow::Error> {
	init_tracing();

	let prover = prover()?;

	let mut trusted = prover.fetch_latest_verifier_state().await?;
	tracing::info!(
		"bootstrapped at height {} with {} validators (total power {})",
		trusted.finalized_height,
		trusted.current_validators.len(),
		trusted.current_validators.total_voting_power,
	);
	assert!(!trusted.current_validators.is_empty());

	let mut verified = 0u64;
	let mut attempts = 0u64;
	while verified < UPDATES_TO_FOLLOW {
		attempts += 1;
		anyhow::ensure!(attempts <= 5 * UPDATES_TO_FOLLOW, "too many failed update attempts");

		let update = match prover.fetch_latest_update().await {
			Ok(update) => update,
			Err(e) => {
				tracing::warn!("transient update fetch failure: {e}");
				tokio::time::sleep(Duration::from_secs(1)).await;
				continue;
			},
		};
		let target = update.certificate.height;
		if target <= trusted.finalized_height {
			tokio::time::sleep(Duration::from_secs(1)).await;
			continue;
		}

		assert_eq!(update.certificate.block_hash, header_hash(&update.header));

		let new_state = verify_arc_update::<Keccak256Hasher>(trusted.clone(), update.clone())?;
		assert_eq!(new_state.finalized_height, target);
		assert_eq!(new_state.finalized_hash, update.certificate.block_hash);
		assert!(!new_state.current_validators.is_empty());

		tracing::info!(
			"verified certificate for height {} ({} signatures, {} validators)",
			target,
			update.certificate.commit_signatures.len(),
			new_state.current_validators.len(),
		);

		trusted = new_state;
		verified += 1;
	}

	Ok(())
}

/// Follows finality through exact historical heights against an endpoint with
/// a real `eth_getProof` window (e.g. Dwellir's Arc mainnet). Exercises the
/// deterministic height-parameterised prover path: a historical bootstrap,
/// the two ways a block's parent is authenticated, then 10-block jumps
/// forward through already-finalized history.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires ARC_HISTORICAL_RPC_URL, an Arc endpoint serving historical eth_getProof (public testnet RPCs do not); run with --ignored"]
async fn test_arc_historical_consensus_client() -> Result<(), anyhow::Error> {
	init_tracing();

	let Some(rpc_url) = env_endpoint("ARC_HISTORICAL_RPC_URL") else {
		eprintln!(
			"skipping test_arc_historical_consensus_client: set ARC_HISTORICAL_RPC_URL to an \
			 endpoint with a historical eth_getProof window"
		);
		return Ok(());
	};
	let prover = ArcProver::new(rpc_url)?;

	let tip = prover.latest_height().await?;
	let start = tip.saturating_sub(60);
	let mut trusted = prover.fetch_verifier_state(start).await?;
	tracing::info!(
		"bootstrapped historically at height {} with {} validators (total power {})",
		trusted.finalized_height,
		trusted.current_validators.len(),
		trusted.current_validators.total_voting_power,
	);

	// The child of the trusted block takes its validators from the trusted
	// block's own state, so it verifies even when the trusted validator set
	// has nothing in common with the chain's...
	let mut unanchored = trusted.clone();
	unanchored.current_validators =
		ValidatorSet::new([Validator::new::<Keccak256Hasher>(H256::repeat_byte(7), 1)])
			.expect("one validator is a valid set");
	let child = prover.fetch_update(start + 1).await?;
	let child_state = verify_arc_update::<Keccak256Hasher>(unanchored.clone(), child)?;
	assert_eq!(child_state.current_validators, trusted.current_validators);

	// ...while a block further ahead has nothing vouching for it.
	let skipped = prover.fetch_update(start + 10).await?;
	let result = verify_arc_update::<Keccak256Hasher>(unanchored, skipped);
	assert!(
		matches!(result, Err(VerifierError::InsufficientTrustedPower { .. })),
		"a skipping update must be vouched for by the trusted set, got {result:?}"
	);

	for step in 1..=UPDATES_TO_FOLLOW {
		let target = start + step * 10;
		let update = prover.fetch_update(target).await?;
		assert_eq!(update.certificate.height, target);
		assert_eq!(update.certificate.block_hash, header_hash(&update.header));

		let new_state = verify_arc_update::<Keccak256Hasher>(trusted.clone(), update.clone())?;
		assert_eq!(new_state.finalized_height, target);
		assert!(!new_state.current_validators.is_empty());

		tracing::info!(
			"verified historical certificate for height {target} ({} signatures)",
			update.certificate.commit_signatures.len(),
		);

		trusted = new_state;
	}

	Ok(())
}

/// The verifier must reject a certificate whose signatures were produced for a
/// different block hash.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires network access to the Arc testnet — set ARC_RPC_URL / ARC_CERT_RPC_URL to override the default RPC and run with --ignored"]
async fn test_arc_rejects_tampered_certificate() -> Result<(), anyhow::Error> {
	init_tracing();

	let prover = prover()?;

	let trusted = prover.fetch_latest_verifier_state().await?;

	let mut update = loop {
		let update = prover.fetch_latest_update().await?;
		if update.certificate.height > trusted.finalized_height {
			break update;
		}
		tokio::time::sleep(Duration::from_secs(1)).await;
	};

	// Graft on the signatures from the parent block's certificate: genuine,
	// but over a different block. The header bindings and the validator set
	// proof all still hold, so verification must fail on the signatures
	// themselves.
	let parent_certificate = prover.fetch_certificate(update.certificate.height - 1).await?;
	update.certificate.commit_signatures = parent_certificate.commit_signatures;

	let result = verify_arc_update::<Keccak256Hasher>(trusted, update);
	assert!(
		matches!(result, Err(VerifierError::InvalidSignature { .. })),
		"tampered certificate must fail signature verification, got {result:?}"
	);

	Ok(())
}
