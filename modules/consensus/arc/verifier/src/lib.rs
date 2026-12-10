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

//! Arc consensus verifier.
//!
//! A block is final on Arc once validators holding more than 2/3 of the voting
//! power have precommitted its hash: per-validator ed25519 signatures over
//! SSZ-encoded precommits, collected in a Malachite commit certificate. The
//! validators that sign a block are the ValidatorRegistry's active set in the
//! state its parent committed, so an update proves that set against the parent
//! header's state root (an EIP-1186 proof) and the certificate must carry a
//! quorum of it.
//!
//! That only proves finality if the parent is itself a block of the chain.
//! Either it is the block the client last finalized, or the update skips ahead
//! and the client's trusted validator set has to vouch for the block:
//! validators holding more than 1/3 of its voting power must have signed the
//! same certificate. With fewer than 1/3 of that set malicious, one of those
//! signers is honest, and an honest validator only signs a block built on the
//! chain.
//!
//! Properties of Arc that this verifier depends on and cannot check:
//!
//! - Precommit sign-bytes carry no chain id. A validator key used on two Arc networks signs
//!   interchangeably for both, so the networks' validator keys must stay disjoint.
//! - The sign-bytes are the SSZ encoding in [`arc_primitives::precommit_sign_bytes`], and a block
//!   hash is `keccak256` of the standard Ethereum header encoding. A hardfork that changes either
//!   has to be mirrored here before it activates, or every update is rejected.
//! - The validator set is read from the ValidatorRegistry's storage at the slots in
//!   [`arc_primitives::registry`]. The registry sits behind an upgradeable proxy, so an upgrade
//!   that moves those slots has to be mirrored here as well.

#![cfg_attr(not(feature = "std"), no_std)]

extern crate alloc;

pub mod error;

use alloc::{collections::BTreeSet, format, vec::Vec};
use arc_primitives::{
	active_set_element_slot, active_set_length_slot, derive_address, precommit_sign_bytes,
	validator_slots, CommitCertificate, Validator, ValidatorSet, ValidatorSetProof, VerifierState,
	VerifierStateUpdate, PUBLIC_KEY_HEADER_VALUE, VALIDATOR_REGISTRY_ADDRESS,
	VALIDATOR_STATUS_ACTIVE,
};
use curve25519_dalek::edwards::CompressedEdwardsY;
use error::Error;
use evm_state_machine::{get_contract_account, get_values_from_proof};
use geth_primitives::Header;
use ismp::messaging::Keccak256;
use polkadot_sdk::{sp_core::ed25519, sp_io};
use primitive_types::{H256, U256};

/// Upper bound on the active validator set an update may prove, which bounds
/// the storage reads and signature checks a single update can ask for. Arc's
/// sets are a few dozen validators.
const MAX_VALIDATORS: u64 = 4096;

/// Verifies an Arc block update and returns the new trusted state.
pub fn verify_arc_update<H: Keccak256 + Send + Sync>(
	trusted_state: VerifierState,
	update: VerifierStateUpdate,
) -> Result<VerifierState, Error> {
	let update_height = update.certificate.height;
	if update_height <= trusted_state.finalized_height {
		return Err(Error::StaleUpdate {
			current: trusted_state.finalized_height,
			update: update_height,
		});
	}

	verify_finality::<H>(&trusted_state, &update)
}

/// Verifies that the block in `update` is final, whatever its height relative
/// to the trusted state, and returns the state the client would hold after
/// adopting it.
pub fn verify_finality<H: Keccak256 + Send + Sync>(
	trusted_state: &VerifierState,
	update: &VerifierStateUpdate,
) -> Result<VerifierState, Error> {
	let certificate = &update.certificate;

	if update.header.number != U256::from(certificate.height) {
		return Err(Error::HeightMismatch {
			certificate: certificate.height,
			header: update.header.number.low_u64(),
		});
	}

	let block_hash = Header::from(&update.header).hash::<H>();
	if block_hash != certificate.block_hash {
		return Err(Error::BlockHashMismatch {
			certificate: certificate.block_hash,
			computed: block_hash,
		});
	}

	let parent_hash = Header::from(&update.parent_header).hash::<H>();
	if parent_hash != update.header.parent_hash {
		return Err(Error::ParentHashMismatch {
			header: update.header.parent_hash,
			computed: parent_hash,
		});
	}

	let signing_validators = verify_signers(trusted_state, parent_hash, certificate, || {
		extract_validator_set::<H>(update.parent_header.state_root, &update.validator_set_proof)
	})?;

	Ok(VerifierState {
		current_validators: signing_validators,
		finalized_height: certificate.height,
		finalized_hash: block_hash,
	})
}

/// Checks what a certificate has to establish for a block whose signing set
/// is proven from its parent: that the parent the set is read from is a block
/// of the chain, and that the block is final. Returns the signing set.
///
/// The set is only read once the parent is known to be genuine. Updates are
/// submitted unsigned and reading the set costs work proportional to a length
/// taken from the parent's state, so a made-up parent has to be turned away
/// first.
fn verify_signers(
	trusted_state: &VerifierState,
	parent_hash: H256,
	certificate: &CommitCertificate,
	signing_validators: impl FnOnce() -> Result<ValidatorSet, Error>,
) -> Result<ValidatorSet, Error> {
	let trusted_validators = &trusted_state.current_validators;

	// The parent is on the chain when it is the block the client last
	// finalized. Otherwise the trusted set has to vouch for the block.
	let adjacent = parent_hash == trusted_state.finalized_hash;
	let vouching_power =
		if adjacent { None } else { Some(verify_vouching(trusted_validators, certificate)?) };

	let signing_validators = signing_validators()?;

	// The power counted for vouching is the signing set's own when the two
	// sets are the same.
	let signed = match vouching_power {
		Some(power) if signing_validators == *trusted_validators => power,
		_ => signed_voting_power(&signing_validators, certificate)?,
	};
	if !signing_validators.has_quorum(signed) {
		return Err(Error::InsufficientVotingPower {
			signed,
			total: signing_validators.total_voting_power,
		});
	}

	Ok(signing_validators)
}

/// Verify that a commit certificate carries a quorum of `validators`: valid
/// signatures from validators holding strictly more than 2/3 of the set's
/// voting power.
pub fn verify_certificate(
	validators: &ValidatorSet,
	certificate: &CommitCertificate,
) -> Result<(), Error> {
	let signed = signed_voting_power(validators, certificate)?;
	if !validators.has_quorum(signed) {
		return Err(Error::InsufficientVotingPower { signed, total: validators.total_voting_power });
	}

	Ok(())
}

/// Verify that `validators` vouch for the block a certificate commits to:
/// valid signatures from validators holding strictly more than 1/3 of the
/// set's voting power. Returns the voting power that signed.
pub fn verify_vouching(
	validators: &ValidatorSet,
	certificate: &CommitCertificate,
) -> Result<u64, Error> {
	let signed = signed_voting_power(validators, certificate)?;
	if !validators.vouches(signed) {
		return Err(Error::InsufficientTrustedPower {
			signed,
			total: validators.total_voting_power,
		});
	}

	Ok(signed)
}

/// The voting power of `validators` behind a certificate: the power of every
/// member with a valid signature over the reconstructed precommit sign-bytes.
///
/// Signatures from addresses outside `validators` carry no weight. They are
/// expected whenever the certificate was signed by a different set than the
/// one being checked, and a relayer could always strip them, so rejecting the
/// certificate over them would add nothing.
pub fn signed_voting_power(
	validators: &ValidatorSet,
	certificate: &CommitCertificate,
) -> Result<u64, Error> {
	let mut seen = BTreeSet::new();
	let mut signed_power = 0u64;

	for commit_signature in &certificate.commit_signatures {
		let address = commit_signature.address;
		if !seen.insert(address) {
			return Err(Error::DuplicateVote { address });
		}
		let Some(validator) = validators.get(&address) else { continue };

		let message = precommit_sign_bytes(
			certificate.height,
			certificate.round,
			&certificate.block_hash,
			&address,
		);
		let signature = ed25519::Signature::from_raw(commit_signature.signature);
		let public_key = ed25519::Public::from_raw(validator.public_key.0);
		if !sp_io::crypto::ed25519_verify(&signature, &message, &public_key) {
			return Err(Error::InvalidSignature { address });
		}

		signed_power = signed_power.saturating_add(validator.voting_power);
	}

	Ok(signed_power)
}

/// Verify the ValidatorRegistry account proof against `state_root` and return
/// the contract's storage root.
///
/// Also used by provers to discover which block a `"latest"`-anchored
/// `eth_getProof` response actually proves: the account proof only verifies
/// against the state root of its anchor block.
pub fn registry_storage_root<H: Keccak256 + Send + Sync>(
	state_root: H256,
	account_proof: Vec<Vec<u8>>,
) -> Result<H256, Error> {
	let account =
		get_contract_account::<H>(account_proof, VALIDATOR_REGISTRY_ADDRESS.as_bytes(), state_root)
			.map_err(|e| Error::ValidatorSetProof(format!("account proof: {e:?}")))?;
	Ok(H256(account.storage_root.0))
}

/// Reconstruct the active validator set from an EIP-1186 proof of the
/// ValidatorRegistry contract against `state_root`.
///
/// Mirrors the filtering the Arc node applies to `getActiveValidatorSet()`:
/// only validators with `status == Active`, non-zero voting power and a
/// well-formed 32-byte public key are included. Slots proven absent decode as
/// zero, exactly as an `eth_call` would read them.
pub fn extract_validator_set<H: Keccak256 + Send + Sync>(
	state_root: H256,
	proof: &ValidatorSetProof,
) -> Result<ValidatorSet, Error> {
	let storage_root = registry_storage_root::<H>(state_root, proof.account_proof.clone())?;

	let length = {
		let values = read_slots::<H>(storage_root, proof, &[active_set_length_slot()])?;
		word_to_u64(values[0].unwrap_or_default())
			.ok_or_else(|| Error::ValidatorSetProof("invalid active set length".into()))?
	};
	if length == 0 {
		return Err(Error::InvalidValidatorSet("active validator set is empty".into()));
	}
	if length > MAX_VALIDATORS {
		return Err(Error::TooManyValidators { count: length, max: MAX_VALIDATORS });
	}

	let element_slots: Vec<H256> = (0..length).map(active_set_element_slot::<H>).collect();
	let registration_ids: Vec<H256> = read_slots::<H>(storage_root, proof, &element_slots)?
		.into_iter()
		.map(Option::unwrap_or_default)
		.collect();

	// [status, public key header, public key data, voting power] per validator
	let record_slots: Vec<H256> = registration_ids
		.iter()
		.flat_map(|id| {
			let slots = validator_slots::<H>(*id);
			[slots.status, slots.public_key_header, slots.public_key_data, slots.voting_power]
		})
		.collect();
	let records = read_slots::<H>(storage_root, proof, &record_slots)?;

	let mut validators = Vec::new();
	for record in records.chunks_exact(4) {
		let status = record[0].unwrap_or_default().0[31];
		let public_key_header = word_to_u64(record[1].unwrap_or_default());
		let voting_power = word_to_u64(record[3].unwrap_or_default())
			.ok_or_else(|| Error::ValidatorSetProof("voting power exceeds u64".into()))?;

		if status != VALIDATOR_STATUS_ACTIVE || voting_power == 0 {
			continue;
		}
		// The registry enforces 32-byte keys at registration; skip anything
		// else the same way the Arc node skips malformed keys.
		if public_key_header != Some(PUBLIC_KEY_HEADER_VALUE) {
			continue;
		}
		// An absent data slot reads as zero, exactly as `eth_call` would.
		let public_key = record[2].unwrap_or_default();
		// Mirror the node's `PublicKey::from_bytes`: keys that don't
		// decompress to a curve point are skipped and their power excluded
		// from the quorum denominator.
		if CompressedEdwardsY(public_key.0).decompress().is_none() {
			continue;
		}

		validators.push(Validator::new::<H>(public_key, voting_power));
	}

	ValidatorSet::new(validators).ok_or_else(|| {
		Error::InvalidValidatorSet(
			"no active validators with valid public keys, or voting power overflow".into(),
		)
	})
}

/// Read the given storage slots from the proof, decoding each present value
/// to a left-padded 32-byte word.
fn read_slots<H: Keccak256 + Send + Sync>(
	storage_root: H256,
	proof: &ValidatorSetProof,
	slots: &[H256],
) -> Result<Vec<Option<H256>>, Error> {
	let keys = slots.iter().map(|slot| H::keccak256(slot.as_bytes()).0.to_vec()).collect();
	let values = get_values_from_proof::<H>(keys, storage_root, proof.storage_proof.clone())
		.map_err(|e| Error::ValidatorSetProof(format!("storage proof: {e:?}")))?;

	values
		.into_iter()
		.map(|value| value.map(|raw| decode_storage_value(&raw)).transpose())
		.collect()
}

/// Decode an RLP-encoded storage trie value to a left-padded 32-byte word.
fn decode_storage_value(raw: &[u8]) -> Result<H256, Error> {
	let mut buf = raw;
	let data = alloy_rlp::Header::decode_bytes(&mut buf, false)
		.map_err(|e| Error::ValidatorSetProof(format!("storage value rlp: {e:?}")))?;
	if data.len() > 32 {
		return Err(Error::ValidatorSetProof("storage value exceeds 32 bytes".into()));
	}
	let mut word = [0u8; 32];
	word[32 - data.len()..].copy_from_slice(data);
	Ok(H256(word))
}

/// Interpret a 32-byte storage word as a u64, rejecting larger values.
fn word_to_u64(word: H256) -> Option<u64> {
	let value = U256::from_big_endian(word.as_bytes());
	if value > U256::from(u64::MAX) {
		return None;
	}
	Some(value.low_u64())
}

/// Derive the consensus address for an ed25519 public key using the runtime's
/// keccak host function. Re-exported for provers and tests.
pub fn validator_address<H: Keccak256>(public_key: &H256) -> primitive_types::H160 {
	derive_address::<H>(public_key)
}

#[cfg(test)]
mod tests {
	use super::*;
	use arc_primitives::{CommitSignature, Validator};
	use polkadot_sdk::sp_core::{ed25519, Pair};

	struct Hasher;

	impl Keccak256 for Hasher {
		fn keccak256(bytes: &[u8]) -> H256 {
			sp_io::hashing::keccak_256(bytes).into()
		}
	}

	fn validator(seed: u8, voting_power: u64) -> (ed25519::Pair, Validator) {
		let pair = ed25519::Pair::from_seed(&[seed; 32]);
		let validator = Validator::new::<Hasher>(H256(pair.public().0), voting_power);
		(pair, validator)
	}

	fn sign(pair: &ed25519::Pair, certificate: &CommitCertificate) -> CommitSignature {
		let address = derive_address::<Hasher>(&H256(pair.public().0));
		let message = precommit_sign_bytes(
			certificate.height,
			certificate.round,
			&certificate.block_hash,
			&address,
		);
		CommitSignature { address, signature: pair.sign(&message).0 }
	}

	fn certificate() -> CommitCertificate {
		CommitCertificate {
			height: 42,
			round: 1,
			block_hash: H256::repeat_byte(0xAB),
			commit_signatures: Vec::new(),
		}
	}

	#[test]
	fn accepts_a_quorum_of_valid_signatures() {
		let (pairs, validators): (Vec<_>, Vec<_>) =
			(1..=4u8).map(|seed| validator(seed, 1)).unzip();
		let set = ValidatorSet::new(validators).unwrap();

		let mut cert = certificate();
		cert.commit_signatures = pairs.iter().take(3).map(|pair| sign(pair, &cert)).collect();

		// 3 of 4: 9 > 8
		assert!(verify_certificate(&set, &cert).is_ok());
	}

	#[test]
	fn rejects_exactly_two_thirds() {
		let (pairs, validators): (Vec<_>, Vec<_>) =
			(1..=3u8).map(|seed| validator(seed, 1)).unzip();
		let set = ValidatorSet::new(validators).unwrap();

		let mut cert = certificate();
		cert.commit_signatures = pairs.iter().take(2).map(|pair| sign(pair, &cert)).collect();

		// Malachite's quorum rule is strict: 2 of 3 is 6 > 6, not met.
		assert!(matches!(
			verify_certificate(&set, &cert),
			Err(Error::InsufficientVotingPower { signed: 2, total: 3 })
		));
	}

	#[test]
	fn rejects_duplicate_votes() {
		let (pairs, validators): (Vec<_>, Vec<_>) =
			(1..=3u8).map(|seed| validator(seed, 1)).unzip();
		let set = ValidatorSet::new(validators).unwrap();

		let mut cert = certificate();
		let signature = sign(&pairs[0], &cert);
		cert.commit_signatures = alloc::vec![signature.clone(), signature];

		assert!(matches!(verify_certificate(&set, &cert), Err(Error::DuplicateVote { .. })));
	}

	#[test]
	fn ignores_signers_outside_the_set() {
		let (pairs, validators): (Vec<_>, Vec<_>) =
			(1..=4u8).map(|seed| validator(seed, 1)).unzip();
		let set = ValidatorSet::new(validators.into_iter().skip(1).collect::<Vec<_>>()).unwrap();

		let mut cert = certificate();
		cert.commit_signatures = pairs.iter().map(|pair| sign(pair, &cert)).collect();

		// 3 of the set's 3 signed; the outsider's signature isn't counted
		assert!(verify_certificate(&set, &cert).is_ok());

		cert.commit_signatures = alloc::vec![sign(&pairs[0], &cert)];

		assert!(matches!(
			verify_certificate(&set, &cert),
			Err(Error::InsufficientVotingPower { signed: 0, total: 3 })
		));
	}

	#[test]
	fn rejects_signatures_over_a_different_block_hash() {
		let (pairs, validators): (Vec<_>, Vec<_>) =
			(1..=3u8).map(|seed| validator(seed, 1)).unzip();
		let set = ValidatorSet::new(validators).unwrap();

		let mut cert = certificate();
		cert.commit_signatures = pairs.iter().map(|pair| sign(pair, &cert)).collect();
		cert.block_hash = H256::repeat_byte(0xCD);

		assert!(matches!(verify_certificate(&set, &cert), Err(Error::InvalidSignature { .. })));
	}

	#[test]
	fn weighs_quorum_by_voting_power() {
		let (heavy_pair, heavy) = validator(1, 10);
		let (_, light_a) = validator(2, 1);
		let (_, light_b) = validator(3, 1);
		let set = ValidatorSet::new(alloc::vec![heavy, light_a, light_b]).unwrap();

		let mut cert = certificate();
		cert.commit_signatures = alloc::vec![sign(&heavy_pair, &cert)];

		// 10 of 12: 30 > 24
		assert!(verify_certificate(&set, &cert).is_ok());
	}

	const FINALIZED_HASH: H256 = H256::repeat_byte(0x11);
	const OTHER_PARENT_HASH: H256 = H256::repeat_byte(0x22);

	fn trusted_state(validators: &[Validator]) -> VerifierState {
		VerifierState {
			current_validators: ValidatorSet::new(validators.to_vec()).unwrap(),
			finalized_height: 30,
			finalized_hash: FINALIZED_HASH,
		}
	}

	#[test]
	fn a_quorum_of_a_stale_trusted_set_is_not_finality() {
		let (pairs, validators): (Vec<_>, Vec<_>) =
			(1..=10u8).map(|seed| validator(seed, 1)).unzip();
		// The client trusts three validators; the block is signed by a set of
		// ten in which those three hold under 1/3.
		let trusted = trusted_state(&validators[..3]);
		let signing = ValidatorSet::new(validators).unwrap();

		let mut cert = certificate();
		cert.commit_signatures = pairs.iter().take(3).map(|pair| sign(pair, &cert)).collect();

		assert!(matches!(
			verify_signers(&trusted, OTHER_PARENT_HASH, &cert, || Ok(signing)),
			Err(Error::InsufficientVotingPower { signed: 3, total: 10 })
		));
	}

	#[test]
	fn skipping_ahead_needs_the_trusted_set_to_vouch() {
		let (pairs, validators): (Vec<_>, Vec<_>) =
			(1..=6u8).map(|seed| validator(seed, 1)).unzip();
		let trusted = trusted_state(&validators[..3]);
		let signing = ValidatorSet::new(validators[3..].to_vec()).unwrap();

		let mut cert = certificate();
		cert.commit_signatures = pairs.iter().skip(3).map(|pair| sign(pair, &cert)).collect();

		assert!(matches!(
			verify_signers(&trusted, OTHER_PARENT_HASH, &cert, || Ok(signing)),
			Err(Error::InsufficientTrustedPower { signed: 0, total: 3 })
		));
	}

	#[test]
	fn the_child_of_the_finalized_block_needs_no_vouching() {
		let (pairs, validators): (Vec<_>, Vec<_>) =
			(1..=6u8).map(|seed| validator(seed, 1)).unzip();
		let trusted = trusted_state(&validators[..3]);
		let signing = ValidatorSet::new(validators[3..].to_vec()).unwrap();

		let mut cert = certificate();
		cert.commit_signatures = pairs.iter().skip(3).map(|pair| sign(pair, &cert)).collect();

		assert!(verify_signers(&trusted, FINALIZED_HASH, &cert, || Ok(signing)).is_ok());
	}

	#[test]
	fn skips_ahead_across_a_validator_joining() {
		let (pairs, validators): (Vec<_>, Vec<_>) =
			(1..=4u8).map(|seed| validator(seed, 1)).unzip();
		// The signing set gained a validator the trusted set has never seen.
		let trusted = trusted_state(&validators[..3]);
		let signing = ValidatorSet::new(validators).unwrap();

		let mut cert = certificate();
		cert.commit_signatures = pairs.iter().map(|pair| sign(pair, &cert)).collect();

		assert!(verify_signers(&trusted, OTHER_PARENT_HASH, &cert, || Ok(signing)).is_ok());
	}

	#[test]
	fn vouching_takes_more_than_a_third_of_the_trusted_set() {
		let (pairs, validators): (Vec<_>, Vec<_>) =
			(1..=5u8).map(|seed| validator(seed, 1)).unzip();
		let trusted = trusted_state(&validators[..3]);

		// One trusted validator of three signs: exactly 1/3, not more.
		let signing = ValidatorSet::new([
			validators[0].clone(),
			validators[3].clone(),
			validators[4].clone(),
		])
		.unwrap();
		let mut cert = certificate();
		cert.commit_signatures =
			[0, 3, 4].iter().map(|&i| sign(&pairs[i], &cert)).collect::<Vec<_>>();
		assert!(matches!(
			verify_signers(&trusted, OTHER_PARENT_HASH, &cert, || Ok(signing)),
			Err(Error::InsufficientTrustedPower { signed: 1, total: 3 })
		));

		// Two of three do.
		let signing = ValidatorSet::new([
			validators[0].clone(),
			validators[1].clone(),
			validators[3].clone(),
			validators[4].clone(),
		])
		.unwrap();
		cert.commit_signatures =
			[0, 1, 3, 4].iter().map(|&i| sign(&pairs[i], &cert)).collect::<Vec<_>>();
		assert!(verify_signers(&trusted, OTHER_PARENT_HASH, &cert, || Ok(signing)).is_ok());
	}

	#[test]
	fn a_bare_quorum_of_a_grown_set_still_vouches() {
		// Twenty-four validators of power 1000, then one of power 1 joins.
		let (pairs, validators): (Vec<_>, Vec<_>) = (1..=25u8)
			.map(|seed| validator(seed, if seed == 25 { 1 } else { 1000 }))
			.unzip();
		let trusted = trusted_state(&validators[..24]);
		let signing = ValidatorSet::new(validators).unwrap();

		// 16001 of 24001 is a quorum of the new set, but only 16000 of the
		// trusted 24000: exactly 2/3 of it.
		let mut cert = certificate();
		cert.commit_signatures = pairs[..16]
			.iter()
			.chain(&pairs[24..])
			.map(|pair| sign(pair, &cert))
			.collect::<Vec<_>>();

		assert!(verify_signers(&trusted, OTHER_PARENT_HASH, &cert, || Ok(signing)).is_ok());
	}

	#[test]
	fn a_parent_nothing_vouches_for_is_never_read() {
		let (pairs, validators): (Vec<_>, Vec<_>) =
			(1..=6u8).map(|seed| validator(seed, 1)).unzip();
		let trusted = trusted_state(&validators[..3]);

		let mut cert = certificate();
		cert.commit_signatures = pairs.iter().skip(3).map(|pair| sign(pair, &cert)).collect();

		let result = verify_signers(&trusted, OTHER_PARENT_HASH, &cert, || {
			panic!("the signing set must not be read from an unvouched parent")
		});

		assert!(matches!(result, Err(Error::InsufficientTrustedPower { signed: 0, total: 3 })));
	}
}
