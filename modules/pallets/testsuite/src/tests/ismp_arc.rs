// Copyright (c) 2025 Polytope Labs.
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

#![cfg(test)]

use crate::runtime::{new_test_ext, set_timestamp, Ismp, Test};
use arc_primitives::{
	active_set_element_slot, active_set_length_slot, derive_address, precommit_sign_bytes,
	validator_slots, CommitCertificate, CommitSignature, Validator, ValidatorSet,
	ValidatorSetProof, VerifierState, VerifierStateUpdate, ARC_MAINNET_CHAIN_ID,
	ARC_TESTNET_CHAIN_ID, VALIDATOR_REGISTRY_ADDRESS,
};
use arc_prover::{header_hash, ArcProver, Keccak256Hasher};
use codec::{Decode, Encode};
use ethereum_triedb::{
	keccak::{keccak_256, KeccakHasher},
	new_memory_db, EIP1186Layout,
};
use evm_state_machine::types::Account;
use geth_primitives::CodecHeader;
use ismp::{
	consensus::{ConsensusClient, StateMachineId},
	host::{IsmpHost, StateMachine},
};
use ismp_arc::{ArcClient, ConsensusState, ARC_CONSENSUS_CLIENT_ID};
use primitive_types::{H160, H256, U256};
use sp_core::{ed25519, Pair};
use trie_db::{TrieDBMutBuilder, TrieMut};

/// Public Arc testnet endpoint, serving both `eth_getProof` (at `"latest"`
/// only) and `arc_getCertificate`.
const DEFAULT_ARC_TESTNET_RPC: &str = "https://arc-testnet.drpc.org";

/// The unbonding period the tests configure for the Arc client, in seconds.
const UNBONDING_PERIOD: u64 = 82 * 3600;

/// Read an endpoint override, treating an unset or empty variable as absent.
fn endpoint(var: &str) -> String {
	std::env::var(var)
		.ok()
		.filter(|url| !url.trim().is_empty())
		.unwrap_or_else(|| DEFAULT_ARC_TESTNET_RPC.to_string())
}

fn prover() -> ArcProver {
	ArcProver::with_certificate_endpoint(endpoint("ARC_RPC_URL"), endpoint("ARC_CERT_RPC_URL"))
		.expect("Failed to create the Arc prover")
}

fn client() -> ArcClient<Ismp, Test> {
	ArcClient::<Ismp, Test>::default()
}

/// Run `test` against a host that has the Arc client's unbonding period set,
/// as creating its consensus state would.
fn with_host<R>(test: impl FnOnce(&Ismp) -> R) -> R {
	new_test_ext().execute_with(|| {
		let host = Ismp::default();
		host.store_unbonding_period(ARC_CONSENSUS_CLIENT_ID, UNBONDING_PERIOD)
			.expect("Failed to store the unbonding period");
		test(&host)
	})
}

/// An all-zero header.
fn empty_header(number: u64) -> CodecHeader {
	CodecHeader {
		parent_hash: H256::zero(),
		uncle_hash: H256::zero(),
		coinbase: H160::zero(),
		state_root: H256::zero(),
		transactions_root: H256::zero(),
		receipts_root: H256::zero(),
		logs_bloom: Default::default(),
		difficulty: U256::zero(),
		number: U256::from(number),
		gas_limit: 0,
		gas_used: 0,
		timestamp: 0,
		extra_data: Default::default(),
		mix_hash: H256::zero(),
		nonce: Default::default(),
		base_fee_per_gas: None,
		withdrawals_hash: None,
		blob_gas_used: None,
		excess_blob_gas_used: None,
		parent_beacon_root: None,
		requests_hash: None,
	}
}

fn consensus_state(trusted: &VerifierState, finalized_timestamp: u64) -> ConsensusState {
	ConsensusState {
		current_validators: trusted.current_validators.clone(),
		finalized_height: trusted.finalized_height,
		finalized_hash: trusted.finalized_hash,
		finalized_timestamp,
		chain_id: ARC_TESTNET_CHAIN_ID,
	}
}

/// Build a secure Merkle-Patricia trie, returning its root and every node.
fn trie(entries: impl IntoIterator<Item = (Vec<u8>, Vec<u8>)>) -> (H256, Vec<Vec<u8>>) {
	let mut db = new_memory_db::<KeccakHasher>();
	let mut root = H256::zero();
	{
		let mut trie =
			TrieDBMutBuilder::<EIP1186Layout<KeccakHasher>>::new(&mut db, &mut root).build();
		for (key, value) in entries {
			trie.insert(&keccak_256(&key), &value).expect("Failed to insert into the trie");
		}
	}
	let nodes = db.drain().into_values().map(|(node, _)| node).collect();
	(root, nodes)
}

/// A state whose ValidatorRegistry storage holds exactly `slots`, with the
/// proof of every one of them.
fn registry_state(slots: Vec<(H256, U256)>) -> (H256, ValidatorSetProof) {
	let (storage_root, storage_proof) = trie(slots.into_iter().map(|(slot, value)| {
		let bytes = value.to_big_endian();
		let trimmed = &bytes[bytes.iter().take_while(|byte| **byte == 0).count()..];
		(slot.as_bytes().to_vec(), alloy_rlp::encode(trimmed))
	}));

	let account = Account {
		nonce: 1,
		balance: Default::default(),
		storage_root: storage_root.0.into(),
		code_hash: Default::default(),
	};
	let (state_root, account_proof) =
		trie([(VALIDATOR_REGISTRY_ADDRESS.as_bytes().to_vec(), alloy_rlp::encode(&account))]);

	(state_root, ValidatorSetProof { account_proof, storage_proof })
}

/// A state whose ValidatorRegistry lists `validators` as its active set.
fn registry_with(validators: &[Validator]) -> (H256, ValidatorSetProof) {
	let mut slots = vec![(active_set_length_slot(), U256::from(validators.len()))];
	for (index, validator) in validators.iter().enumerate() {
		let id = H256(U256::from(index + 1).to_big_endian());
		let record = validator_slots::<Keccak256Hasher>(id);
		slots.extend([
			(active_set_element_slot::<Keccak256Hasher>(index as u64), U256::from(index + 1)),
			(record.status, U256::from(2)),
			(record.public_key_header, U256::from(65)),
			(record.public_key_data, U256::from_big_endian(validator.public_key.as_bytes())),
			(record.voting_power, U256::from(validator.voting_power)),
		]);
	}
	registry_state(slots)
}

fn validator(pair: &ed25519::Pair) -> Validator {
	Validator::new::<Keccak256Hasher>(H256(pair.public().0), 1)
}

/// A commit certificate for `header` carrying the precommits of `signers`.
fn certificate(header: &CodecHeader, signers: &[&ed25519::Pair]) -> CommitCertificate {
	let height = header.number.low_u64();
	let block_hash = header_hash(header);
	let commit_signatures = signers
		.iter()
		.map(|pair| {
			let address = derive_address::<Keccak256Hasher>(&H256(pair.public().0));
			let message = precommit_sign_bytes(height, 0, &block_hash, &address);
			CommitSignature { address, signature: pair.sign(&message).0 }
		})
		.collect();
	CommitCertificate { height, round: 0, block_hash, commit_signatures }
}

/// A chain built in the test: four validators with known keys, the block at
/// height 100 whose state lists them, and a consensus state trusting it.
struct Chain {
	pairs: Vec<ed25519::Pair>,
	trusted_header: CodecHeader,
	validator_set_proof: ValidatorSetProof,
	state: ConsensusState,
}

impl Chain {
	const TRUSTED_TIMESTAMP: u64 = 1_700_000_000;

	fn new() -> Self {
		let pairs: Vec<_> = (1..=4u8).map(|seed| ed25519::Pair::from_seed(&[seed; 32])).collect();
		let validators: Vec<_> = pairs.iter().map(validator).collect();
		let (state_root, validator_set_proof) = registry_with(&validators);

		let trusted_header =
			CodecHeader { state_root, timestamp: Self::TRUSTED_TIMESTAMP, ..empty_header(100) };
		let state = ConsensusState {
			current_validators: ValidatorSet::new(validators).expect("the set is not empty"),
			finalized_height: 100,
			finalized_hash: header_hash(&trusted_header),
			finalized_timestamp: Self::TRUSTED_TIMESTAMP,
			chain_id: ARC_TESTNET_CHAIN_ID,
		};

		Self { pairs, trusted_header, validator_set_proof, state }
	}

	/// The update for a child of the trusted block, told apart from its
	/// siblings by `salt` and certified by the validators at `signers`.
	fn child(&self, salt: u8, signers: &[usize]) -> VerifierStateUpdate {
		let header = CodecHeader {
			parent_hash: self.state.finalized_hash,
			state_root: H256::repeat_byte(salt),
			timestamp: Self::TRUSTED_TIMESTAMP + 1,
			..empty_header(101)
		};
		let signers: Vec<_> = signers.iter().map(|index| &self.pairs[*index]).collect();
		VerifierStateUpdate {
			certificate: certificate(&header, &signers),
			header,
			parent_header: self.trusted_header.clone(),
			validator_set_proof: self.validator_set_proof.clone(),
		}
	}
}

/// The child of the trusted block is verified from the trusted block's own
/// state, and the client moves to it.
#[test]
fn test_arc_verifies_the_child_of_the_trusted_block() {
	let chain = Chain::new();
	let update = chain.child(1, &[0, 1, 2]);

	let (new_state, commitments) = with_host(|host| {
		client()
			.verify_consensus(host, ARC_CONSENSUS_CLIENT_ID, chain.state.encode(), update.encode())
			.expect("Consensus verification failed")
	});

	let new_state = ConsensusState::decode(&mut &new_state[..]).expect("Failed to decode");
	assert_eq!(new_state.finalized_height, 101);
	assert_eq!(new_state.finalized_hash, update.certificate.block_hash);
	assert_eq!(new_state.finalized_timestamp, update.header.timestamp);
	assert_eq!(new_state.current_validators, chain.state.current_validators);
	assert_eq!(new_state.chain_id, ARC_TESTNET_CHAIN_ID);

	let state_machine_id = StateMachineId {
		state_id: StateMachine::Evm(ARC_TESTNET_CHAIN_ID),
		consensus_state_id: ARC_CONSENSUS_CLIENT_ID,
	};
	let heights = commitments.get(&state_machine_id).expect("Missing state commitment");
	assert_eq!(heights.len(), 1);
	assert_eq!(heights[0].height, 101);
	assert_eq!(heights[0].commitment.state_root, update.header.state_root);
	assert_eq!(heights[0].commitment.timestamp, update.header.timestamp);
}

/// A block further ahead is accepted when the trusted set vouches for it, and
/// the client adopts the set that signed it, here one validator larger.
#[test]
fn test_arc_skips_ahead_when_the_trusted_set_vouches() {
	let chain = Chain::new();

	let mut pairs = chain.pairs.clone();
	pairs.push(ed25519::Pair::from_seed(&[5; 32]));
	let validators: Vec<_> = pairs.iter().map(validator).collect();
	let (state_root, validator_set_proof) = registry_with(&validators);

	let parent_header = CodecHeader { state_root, ..empty_header(104) };
	let header = CodecHeader { parent_hash: header_hash(&parent_header), ..empty_header(105) };
	let update = |signers: &[&ed25519::Pair]| VerifierStateUpdate {
		certificate: certificate(&header, signers),
		header: header.clone(),
		parent_header: parent_header.clone(),
		validator_set_proof: validator_set_proof.clone(),
	};
	let verify = |update: VerifierStateUpdate| {
		with_host(|host| {
			client().verify_consensus(
				host,
				ARC_CONSENSUS_CLIENT_ID,
				chain.state.encode(),
				update.encode(),
			)
		})
	};

	let (new_state, _) =
		verify(update(&pairs.iter().collect::<Vec<_>>())).expect("Consensus verification failed");
	let new_state = ConsensusState::decode(&mut &new_state[..]).expect("Failed to decode");
	assert_eq!(new_state.finalized_height, 105);
	assert_eq!(new_state.current_validators.len(), 5);

	// One trusted validator of four is not more than 1/3 of the trusted set.
	let error = verify(update(&[&pairs[0], &pairs[4]])).expect_err("nothing vouches for the block");
	assert!(
		format!("{error:?}").contains("Insufficient trusted voting power"),
		"expected a vouching failure, got {error:?}"
	);
}

/// Feeding in real blocks slowly keeps the host from expiring the client, so
/// the client itself refuses to build on a block older than the unbonding
/// period.
#[test]
fn test_arc_rejects_updates_once_the_trusted_block_is_too_old() {
	let chain = Chain::new();
	let update = chain.child(1, &[0, 1, 2]);
	let verify_at = |seconds: u64| {
		with_host(|host| {
			set_timestamp::<Test>(seconds * 1000);
			client().verify_consensus(
				host,
				ARC_CONSENSUS_CLIENT_ID,
				chain.state.encode(),
				update.encode(),
			)
		})
	};

	assert!(verify_at(Chain::TRUSTED_TIMESTAMP + UNBONDING_PERIOD - 1).is_ok());

	let error = verify_at(Chain::TRUSTED_TIMESTAMP + UNBONDING_PERIOD)
		.expect_err("the trusted block is past the unbonding period");
	assert!(
		format!("{error:?}").contains("past the unbonding period"),
		"expected the trusted block to be too old, got {error:?}"
	);
}

/// A consensus state created by hand never went through verification, so a
/// validator set whose total doesn't add up is refused.
#[test]
fn test_arc_rejects_a_malformed_trusted_validator_set() {
	let chain = Chain::new();
	let update = chain.child(1, &[0, 1, 2]);
	let mut state = chain.state.clone();
	state.current_validators.total_voting_power = 0;

	let error = with_host(|host| {
		client().verify_consensus(host, ARC_CONSENSUS_CLIENT_ID, state.encode(), update.encode())
	})
	.expect_err("a validator set with a wrong total must be refused");
	assert!(
		format!("{error:?}").contains("Trusted validator set is malformed"),
		"expected a malformed validator set, got {error:?}"
	);
}

/// An update may only prove a bounded validator set.
#[test]
fn test_arc_rejects_a_registry_larger_than_an_update_may_prove() {
	let mut chain = Chain::new();
	let (state_root, validator_set_proof) =
		registry_state(vec![(active_set_length_slot(), U256::from(5_000))]);
	chain.trusted_header.state_root = state_root;
	chain.state.finalized_hash = header_hash(&chain.trusted_header);
	chain.validator_set_proof = validator_set_proof;
	let update = chain.child(1, &[0, 1, 2]);

	let error = with_host(|host| {
		client().verify_consensus(
			host,
			ARC_CONSENSUS_CLIENT_ID,
			chain.state.encode(),
			update.encode(),
		)
	})
	.expect_err("a registry of 5000 validators is over the limit");
	assert!(
		format!("{error:?}").contains("Too many validators"),
		"expected the validator set to be too large, got {error:?}"
	);
}

/// Drives a live Arc testnet update through the pallet's consensus client,
/// which is the code path `pallet_ismp` actually executes on a consensus
/// message.
#[tokio::test]
#[ignore = "requires network access to the Arc testnet — set ARC_RPC_URL / ARC_CERT_RPC_URL to override the default RPC and run with --ignored"]
async fn test_ismp_arc_consensus_verification() {
	let prover = prover();

	let trusted = prover
		.fetch_latest_verifier_state()
		.await
		.expect("Failed to bootstrap the trusted state");
	println!(
		"Bootstrapped at height {} with {} validators (total power {})",
		trusted.finalized_height,
		trusted.current_validators.len(),
		trusted.current_validators.total_voting_power,
	);
	assert!(!trusted.current_validators.is_empty());

	let update = loop {
		let update = prover.fetch_latest_update().await.expect("Failed to fetch an update");
		if update.certificate.height > trusted.finalized_height {
			break update;
		}
		tokio::time::sleep(std::time::Duration::from_secs(1)).await;
	};
	let height = update.certificate.height;
	println!(
		"Verifying certificate for height {height} ({} signatures)",
		update.certificate.commit_signatures.len()
	);

	let trusted_state = consensus_state(&trusted, update.parent_header.timestamp);

	let (new_state, commitments, stale) = with_host(|host| {
		let (new_state, commitments) = client()
			.verify_consensus(
				host,
				ARC_CONSENSUS_CLIENT_ID,
				trusted_state.encode(),
				update.encode(),
			)
			.expect("Consensus verification failed");

		// The same update must not replay against the state it just produced.
		let stale = client().verify_consensus(
			host,
			ARC_CONSENSUS_CLIENT_ID,
			new_state.clone(),
			update.encode(),
		);
		(new_state, commitments, stale)
	});

	let new_state = ConsensusState::decode(&mut &new_state[..])
		.expect("Failed to decode the new consensus state");
	assert_eq!(new_state.finalized_height, height);
	assert_eq!(new_state.finalized_hash, update.certificate.block_hash);
	assert_eq!(new_state.finalized_timestamp, update.header.timestamp);
	assert_eq!(new_state.chain_id, ARC_TESTNET_CHAIN_ID);
	assert!(!new_state.current_validators.is_empty());

	let state_machine_id = StateMachineId {
		state_id: StateMachine::Evm(ARC_TESTNET_CHAIN_ID),
		consensus_state_id: ARC_CONSENSUS_CLIENT_ID,
	};
	let heights = commitments.get(&state_machine_id).expect("Missing state commitment");
	assert_eq!(heights.len(), 1);
	assert_eq!(heights[0].height, height);
	assert_eq!(heights[0].commitment.state_root, update.header.state_root);
	assert_eq!(heights[0].commitment.timestamp, update.header.timestamp);
	assert_eq!(heights[0].commitment.overlay_root, None);

	let error = stale.expect_err("a replayed update must be rejected as stale");
	assert!(
		format!("{error:?}").contains("Stale update"),
		"expected a stale update, got {error:?}"
	);
}

/// The certificate binds to a header, so an update carrying a header that
/// doesn't hash to the certified block hash must be rejected before any
/// signature is checked.
#[tokio::test]
#[ignore = "requires network access to the Arc testnet — set ARC_RPC_URL / ARC_CERT_RPC_URL to override the default RPC and run with --ignored"]
async fn test_ismp_arc_rejects_mismatched_header() {
	let prover = prover();

	let trusted = prover
		.fetch_latest_verifier_state()
		.await
		.expect("Failed to bootstrap the trusted state");

	let mut update = loop {
		let update = prover.fetch_latest_update().await.expect("Failed to fetch an update");
		if update.certificate.height > trusted.finalized_height {
			break update;
		}
		tokio::time::sleep(std::time::Duration::from_secs(1)).await;
	};
	// Alter a field the height check doesn't look at, leaving the certificate
	// untouched.
	update.header.extra_data.push(0);
	assert_ne!(header_hash(&update.header), update.certificate.block_hash);

	let trusted_state = consensus_state(&trusted, update.parent_header.timestamp);
	let error = with_host(|host| {
		client().verify_consensus(
			host,
			ARC_CONSENSUS_CLIENT_ID,
			trusted_state.encode(),
			update.encode(),
		)
	})
	.expect_err("an update whose header doesn't match the certificate must fail");
	assert!(
		format!("{error:?}").contains("does not match computed header hash"),
		"expected a block hash mismatch, got {error:?}"
	);
}

/// Two different blocks at one height, each final by the rule an update is
/// held to, are proof that validators signed both.
#[test]
fn test_arc_fraud_proof_accepts_two_final_blocks_at_one_height() {
	let chain = Chain::new();

	let result = with_host(|host| {
		client().verify_fraud_proof(
			host,
			chain.state.encode(),
			chain.child(1, &[0, 1, 2]).encode(),
			chain.child(2, &[1, 2, 3]).encode(),
		)
	});
	assert!(result.is_ok(), "two final blocks at one height are a fraud proof, got {result:?}");
}

/// Precommits from a round that never decided fall short of a quorum, so they
/// prove nothing against the block that was decided.
#[test]
fn test_arc_fraud_proof_rejects_a_block_that_is_not_final() {
	let chain = Chain::new();

	let error = with_host(|host| {
		client().verify_fraud_proof(
			host,
			chain.state.encode(),
			chain.child(1, &[0, 1, 2]).encode(),
			chain.child(2, &[2, 3]).encode(),
		)
	})
	.expect_err("a block without a quorum is not final");
	assert!(
		format!("{error:?}").contains("Insufficient voting power"),
		"expected the second block to fall short of a quorum, got {error:?}"
	);
}

/// Two certificates at different heights aren't equivocation.
#[test]
fn test_arc_fraud_proof_rejects_different_heights() {
	let chain = Chain::new();
	let mut other = chain.child(2, &[1, 2, 3]);
	other.certificate.height += 1;

	let error = with_host(|host| {
		client().verify_fraud_proof(
			host,
			chain.state.encode(),
			chain.child(1, &[0, 1, 2]).encode(),
			other.encode(),
		)
	})
	.expect_err("certificates at different heights are not a fraud proof");
	assert!(format!("{error:?}").contains("different block heights"), "got {error:?}");
}

/// Neither is the same certificate submitted twice.
#[test]
fn test_arc_fraud_proof_rejects_identical_block_hashes() {
	let chain = Chain::new();
	let update = chain.child(1, &[0, 1, 2]);

	let error = with_host(|host| {
		client().verify_fraud_proof(host, chain.state.encode(), update.encode(), update.encode())
	})
	.expect_err("identical block hashes are not a fraud proof");
	assert!(format!("{error:?}").contains("identical block hashes"), "got {error:?}");
}

/// Only the Arc chain ids the client knows about get a state machine.
#[test]
fn test_arc_state_machine_dispatch() {
	assert!(client().state_machine(StateMachine::Evm(ARC_TESTNET_CHAIN_ID)).is_ok());
	assert!(client().state_machine(StateMachine::Evm(ARC_MAINNET_CHAIN_ID)).is_ok());
	assert!(client().state_machine(StateMachine::Evm(1)).is_err());
	assert!(client().state_machine(StateMachine::Polkadot(2000)).is_err());
}

/// The client must report the id the runtime registers it under.
#[test]
fn test_arc_consensus_client_id() {
	assert_eq!(client().consensus_client_id(), ARC_CONSENSUS_CLIENT_ID);
	assert_eq!(&ARC_CONSENSUS_CLIENT_ID, b"ARCC");
}
