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

//! Offline verification of a real Arc mainnet update.
//!
//! The fixture is the SCALE encoding of `(VerifierState, VerifierStateUpdate)`
//! for block 35303018, captured with `ArcProver::fetch_update` and a trusted
//! state from `ArcProver::fetch_verifier_state` ten blocks earlier. It holds
//! the sign-bytes, the header hashing and the registry slot derivation to what
//! the chain actually produced, without needing a network.

use arc_primitives::{Validator, ValidatorSet, VerifierState, VerifierStateUpdate};
use arc_verifier::{error::Error, verify_arc_update};
use codec::Decode;
use ismp::messaging::Keccak256;
use polkadot_sdk::sp_io;
use primitive_types::H256;

const FIXTURE: &[u8] = include_bytes!("fixtures/mainnet_update.bin");

struct Hasher;

impl Keccak256 for Hasher {
	fn keccak256(bytes: &[u8]) -> H256 {
		sp_io::hashing::keccak_256(bytes).into()
	}
}

fn fixture() -> (VerifierState, VerifierStateUpdate) {
	Decode::decode(&mut &FIXTURE[..]).expect("the fixture is a valid encoding")
}

/// A validator set with nothing in common with the chain's.
fn strangers() -> ValidatorSet {
	ValidatorSet::new([Validator::new::<Hasher>(H256::repeat_byte(7), 1)])
		.expect("one validator is a valid set")
}

#[test]
fn verifies_a_real_update() {
	let (trusted, update) = fixture();

	let new_state = verify_arc_update::<Hasher>(trusted.clone(), update.clone()).unwrap();

	assert_eq!(new_state.finalized_height, 35303018);
	assert_eq!(new_state.finalized_hash, update.certificate.block_hash);
	assert_eq!(new_state.current_validators.len(), 15);
	assert_eq!(new_state.current_validators.total_voting_power, 26000);
	assert_eq!(new_state.current_validators, trusted.current_validators);
}

#[test]
fn rejects_an_altered_header() {
	let (trusted, mut update) = fixture();
	update.header.extra_data.push(0);

	assert!(matches!(
		verify_arc_update::<Hasher>(trusted, update),
		Err(Error::BlockHashMismatch { .. })
	));
}

#[test]
fn rejects_a_parent_the_header_does_not_commit_to() {
	let (trusted, mut update) = fixture();
	update.parent_header.extra_data.push(0);

	assert!(matches!(
		verify_arc_update::<Hasher>(trusted, update),
		Err(Error::ParentHashMismatch { .. })
	));
}

#[test]
fn rejects_signatures_made_for_another_round() {
	let (trusted, mut update) = fixture();
	update.certificate.round += 1;

	assert!(matches!(
		verify_arc_update::<Hasher>(trusted, update),
		Err(Error::InvalidSignature { .. })
	));
}

#[test]
fn rejects_a_validator_set_proof_with_a_node_missing() {
	let (trusted, mut update) = fixture();
	update.validator_set_proof.storage_proof.pop();

	assert!(matches!(
		verify_arc_update::<Hasher>(trusted, update),
		Err(Error::ValidatorSetProof(_))
	));
}

#[test]
fn a_skipping_update_needs_the_trusted_set_to_vouch() {
	let (mut trusted, update) = fixture();
	trusted.current_validators = strangers();

	assert!(matches!(
		verify_arc_update::<Hasher>(trusted, update),
		Err(Error::InsufficientTrustedPower { signed: 0, total: 1 })
	));
}

/// An update is unsigned, so the proof of a parent nothing vouches for must
/// not be read at all: the certificate is what turns the update away.
#[test]
fn an_unvouched_parent_is_rejected_before_its_proof_is_read() {
	let (mut trusted, mut update) = fixture();
	trusted.current_validators = strangers();
	update.validator_set_proof.account_proof.clear();
	update.validator_set_proof.storage_proof.clear();

	assert!(matches!(
		verify_arc_update::<Hasher>(trusted, update),
		Err(Error::InsufficientTrustedPower { .. })
	));
}

#[test]
fn the_child_of_the_finalized_block_needs_no_vouching() {
	let (mut trusted, update) = fixture();
	trusted.current_validators = strangers();
	trusted.finalized_height = update.certificate.height - 1;
	trusted.finalized_hash = update.header.parent_hash;

	let new_state = verify_arc_update::<Hasher>(trusted, update).unwrap();

	assert_eq!(new_state.current_validators.len(), 15);
}
