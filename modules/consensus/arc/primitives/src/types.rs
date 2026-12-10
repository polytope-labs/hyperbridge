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

//! Type definitions for Arc consensus.

use alloc::{collections::BTreeMap, vec::Vec};
use codec::{Decode, Encode};
use core::cmp::Reverse;
use geth_primitives::CodecHeader;
use ismp::messaging::Keccak256;
use primitive_types::{H160, H256};

/// An ed25519 signature over the SSZ-encoded precommit vote.
pub type VoteSignature = [u8; 64];

/// A validator in the active set.
///
/// The address is the first 20 bytes of `keccak256(public_key)` — Arc's
/// consensus-layer address derivation, which is what commit signatures
/// are keyed by.
#[derive(Debug, Clone, PartialEq, Eq, Default, Encode, Decode)]
#[cfg_attr(feature = "std", derive(serde::Serialize, serde::Deserialize))]
pub struct Validator {
	/// Consensus address, `keccak256(public_key)[..20]`
	pub address: H160,
	/// The validator's ed25519 public key
	pub public_key: H256,
	/// The validator's voting power
	pub voting_power: u64,
}

impl Validator {
	/// Construct a validator from its public key, deriving the address.
	pub fn new<H: Keccak256>(public_key: H256, voting_power: u64) -> Self {
		Self { address: derive_address::<H>(&public_key), public_key, voting_power }
	}
}

/// Derive the consensus address from an ed25519 public key.
pub fn derive_address<H: Keccak256>(public_key: &H256) -> H160 {
	H160::from_slice(&H::keccak256(public_key.as_bytes()).0[..20])
}

/// The active validator set, keyed by consensus address.
#[derive(Debug, Clone, PartialEq, Eq, Default, Encode, Decode)]
#[cfg_attr(feature = "std", derive(serde::Serialize, serde::Deserialize))]
pub struct ValidatorSet {
	/// Validators keyed by consensus address
	pub validators: BTreeMap<H160, Validator>,
	/// Total voting power across all validators
	pub total_voting_power: u64,
}

impl ValidatorSet {
	/// Build a validator set, deduplicating by address the way the Arc node
	/// does: the entry with the highest voting power is kept, and the lesser
	/// public key on a tie. Returns `None` if the set is empty or the total
	/// voting power overflows.
	pub fn new(validators: impl IntoIterator<Item = Validator>) -> Option<Self> {
		let mut map = BTreeMap::<H160, Validator>::new();
		for validator in validators {
			let rank = |v: &Validator| (Reverse(v.voting_power), v.public_key);
			match map.get(&validator.address) {
				Some(kept) if rank(kept) <= rank(&validator) => {},
				_ => {
					map.insert(validator.address, validator);
				},
			}
		}
		if map.is_empty() {
			return None;
		}
		let total_voting_power = map
			.values()
			.try_fold(0u64, |acc, validator| acc.checked_add(validator.voting_power))?;
		Some(Self { validators: map, total_voting_power })
	}

	/// Look up a validator by consensus address.
	pub fn get(&self, address: &H160) -> Option<&Validator> {
		self.validators.get(address)
	}

	/// The number of validators in the set.
	pub fn len(&self) -> usize {
		self.validators.len()
	}

	/// Whether the set is empty.
	pub fn is_empty(&self) -> bool {
		self.validators.is_empty()
	}

	/// Whether `signed_power` constitutes a quorum (strictly more than 2/3 of
	/// the total voting power), matching Malachite's threshold rule.
	pub fn has_quorum(&self, signed_power: u64) -> bool {
		(signed_power as u128) * 3 > (self.total_voting_power as u128) * 2
	}

	/// Whether `signed_power` is enough for the set to vouch for a block:
	/// strictly more than 1/3 of the total voting power, so that with fewer
	/// than 1/3 of the set malicious at least one signer is honest.
	pub fn vouches(&self, signed_power: u64) -> bool {
		(signed_power as u128) * 3 > self.total_voting_power as u128
	}

	/// Whether the set is what [`Self::new`] builds from its own validators:
	/// each keyed by the address its public key derives, with the total their
	/// summed power. A set decoded from storage is not otherwise checked.
	pub fn is_well_formed<H: Keccak256>(&self) -> bool {
		let rebuilt =
			Self::new(self.validators.values().map(|validator| {
				Validator::new::<H>(validator.public_key, validator.voting_power)
			}));
		rebuilt.as_ref() == Some(self)
	}
}

/// A single validator's precommit signature within a commit certificate.
#[derive(Debug, Clone, PartialEq, Eq, Encode, Decode)]
pub struct CommitSignature {
	/// The signing validator's consensus address
	pub address: H160,
	/// ed25519 signature over the SSZ-encoded precommit vote
	pub signature: VoteSignature,
}

/// Arc's finality artifact: 2/3+ of the active validator set's precommits for
/// an execution block hash, as served by `arc_getCertificate`.
#[derive(Debug, Clone, PartialEq, Eq, Encode, Decode)]
pub struct CommitCertificate {
	/// The finalized height
	pub height: u64,
	/// The consensus round in which the value was decided
	pub round: u32,
	/// The decided value: the execution-layer block hash
	pub block_hash: H256,
	/// Precommit signatures from the active validator set
	pub commit_signatures: Vec<CommitSignature>,
}

/// EIP-1186 proof of the ValidatorRegistry contract's active validator set
/// against an execution header's state root.
#[derive(Debug, Clone, PartialEq, Eq, Default, Encode, Decode)]
#[cfg_attr(feature = "std", derive(serde::Serialize, serde::Deserialize))]
pub struct ValidatorSetProof {
	/// Merkle-Patricia proof of the ValidatorRegistry account
	pub account_proof: Vec<Vec<u8>>,
	/// Merkle-Patricia proof nodes for all storage slots that make up the
	/// active validator set (set length, registration ids, and each
	/// validator's status, public key and voting power)
	pub storage_proof: Vec<Vec<u8>>,
}

/// The trusted state maintained by the Arc consensus client.
#[derive(Debug, Clone, Encode, Decode)]
pub struct VerifierState {
	/// The most recently proven active validator set. It vouches for updates
	/// that skip ahead of `finalized_height`; it is not assumed to be the set
	/// that signs any later block.
	pub current_validators: ValidatorSet,
	/// The latest finalized block number
	pub finalized_height: u64,
	/// The hash of the latest finalized header
	pub finalized_hash: H256,
}

/// Data required to advance the verifier state.
///
/// Arc's validators for a block are the registry's active set in the state
/// its parent committed, and that set can change at any block (there are no
/// epochs). So every update carries the parent header and proves the signing
/// set against the parent's state root; the certificate must carry a quorum
/// of that set.
#[derive(Debug, Clone, Encode, Decode)]
pub struct VerifierStateUpdate {
	/// The execution header being finalized
	pub header: CodecHeader,
	/// The parent of `header`
	pub parent_header: CodecHeader,
	/// The commit certificate for `header`'s block hash
	pub certificate: CommitCertificate,
	/// Proof of the active validator set against `parent_header.state_root`
	pub validator_set_proof: ValidatorSetProof,
}

#[cfg(test)]
mod tests {
	use super::*;

	fn entry(public_key: u8, voting_power: u64) -> Validator {
		Validator {
			address: H160::repeat_byte(1),
			public_key: H256::repeat_byte(public_key),
			voting_power,
		}
	}

	#[test]
	fn a_duplicate_address_keeps_the_highest_power_then_the_lesser_key() {
		let set = ValidatorSet::new([entry(3, 5), entry(2, 9), entry(1, 9), entry(4, 7)]).unwrap();

		assert_eq!(set.len(), 1);
		assert_eq!(set.total_voting_power, 9);
		assert_eq!(set.get(&H160::repeat_byte(1)).unwrap().public_key, H256::repeat_byte(1));
	}
}
