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

#![allow(non_local_definitions)]
#![cfg_attr(not(feature = "std"), no_std)]
// `construct_runtime!` does a lot of recursion and requires us to increase the limit to 256.
#![recursion_limit = "512"]

// Make the WASM binary available.
#[cfg(feature = "std")]
include!(concat!(env!("OUT_DIR"), "/wasm_binary.rs"));

extern crate alloc;

mod genesis_config;
pub mod governance;
mod ismp;
mod weights;
pub mod xcm;
#[cfg(feature = "runtime-benchmarks")]
use alloc::sync::Arc;

use cumulus_primitives_core::AggregateMessageOrigin;
use frame_support::traits::{TransformOrigin, WithdrawReasons};
use parachains_common::message_queue::{NarrowOriginToSibling, ParaIdToSibling};

use alloc::borrow::Cow;
use codec::{Decode, DecodeWithMemTracking, Encode, MaxEncodedLen};
use cumulus_pallet_parachain_system::{RelayChainState, RelayNumberMonotonicallyIncreases};
#[cfg(feature = "runtime-benchmarks")]
use pallet_asset_rate::AssetKindFactory;
use polkadot_sdk::{pallet_session::disabling::UpToLimitDisablingStrategy, *};
use scale_info::TypeInfo;
use smallvec::smallvec;
use sp_api::impl_runtime_apis;
use sp_core::{crypto::KeyTypeId, OpaqueMetadata, H256};
use sp_runtime::{
	generic, impl_opaque_keys,
	traits::{AccountIdLookup, Block as BlockT, IdentifyAccount, Keccak256, Verify},
	transaction_validity::{TransactionSource, TransactionValidity},
	ApplyExtrinsicResult, MultiSignature,
};

use crate::governance::TreasurySpender;
use sp_core::Get;
use sp_std::prelude::*;
#[cfg(feature = "std")]
use sp_version::NativeVersion;
use sp_version::RuntimeVersion;

use ::ismp::{
	consensus::{ConsensusClientId, StateMachineHeight, StateMachineId},
	host::StateMachine,
	router::{GetResponse, Request},
};
use frame_support::{
	dispatch::DispatchClass,
	genesis_builder_helper::{build_state, get_preset},
	parameter_types,
	traits::{ConstU32, ConstU64, ConstU8, Contains, InsideBoth, InstanceFilter},
	weights::{
		constants::WEIGHT_REF_TIME_PER_SECOND, ConstantMultiplier, Weight, WeightToFeeCoefficient,
		WeightToFeeCoefficients, WeightToFeePolynomial,
	},
	PalletId,
};
use frame_system::{
	limits::{BlockLength, BlockWeights},
	EnsureRoot, EnsureRootWithSuccess,
};
use mmr_primitives::INDEXING_PREFIX;
use pallet_ismp::offchain::{Proof, ProofKeys};
pub use sp_consensus_aura::sr25519::AuthorityId as AuraId;
use sp_mmr_primitives::LeafIndex;
pub use sp_runtime::{MultiAddress, Perbill, Permill};
use xcm::XcmOriginToTransactDispatchOrigin;

#[cfg(any(feature = "std", test))]
pub use sp_runtime::BuildStorage;

// Polkadot imports
use polkadot_runtime_common::{BlockHashCount, SlowAdjustingFeeUpdate};

use weights::{BlockExecutionWeight, ExtrinsicBaseWeight, RocksDbWeight};

// XCM Imports
use crate::pallet_collective::PrimeDefaultVote;
use cumulus_primitives_core::ParaId;

use frame_support::traits::ConstBool;
use polkadot_runtime_common::xcm_sender::NoPriceForMessageDelivery;
use staging_xcm::latest::prelude::BodyId;

/// Alias to 512-bit hash when used in the context of a transaction signature on the chain.
pub type Signature = MultiSignature;

/// Some way of identifying an account on the chain. We intentionally make it equivalent
/// to the public key of our transaction signing scheme.
pub type AccountId = <<Signature as Verify>::Signer as IdentifyAccount>::AccountId;

/// Balance of an account.
pub type Balance = u128;

/// Index of a transaction in the chain.
pub type Index = u32;

/// A hash of some data used by the chain.
pub type Hash = sp_core::H256;

/// An index to a block.
pub type BlockNumber = u32;

/// The address format for describing accounts.
pub type Address = MultiAddress<AccountId, ()>;

/// Block header type as expected by this runtime.
pub type Header = generic::Header<BlockNumber, Keccak256>;

/// Block type as expected by this runtime.
pub type Block = generic::Block<Header, UncheckedExtrinsic>;

/// A Block signed with a Justification
pub type SignedBlock = generic::SignedBlock<Block>;

/// BlockId type as expected by this runtime.
pub type BlockId = generic::BlockId<Block>;

/// The SignedExtension to the basic transaction logic.
pub type SignedExtra = (
	frame_system::CheckNonZeroSender<Runtime>,
	frame_system::CheckSpecVersion<Runtime>,
	frame_system::CheckTxVersion<Runtime>,
	frame_system::CheckGenesis<Runtime>,
	frame_system::CheckEra<Runtime>,
	frame_system::CheckNonce<Runtime>,
	frame_system::CheckWeight<Runtime>,
	pallet_transaction_payment::ChargeTransactionPayment<Runtime>,
	frame_metadata_hash_extension::CheckMetadataHash<Runtime>,
	pallet_fishermen::PrioritizeVeto<Runtime>,
);

/// Unchecked extrinsic type as expected by this runtime.
pub type UncheckedExtrinsic =
	generic::UncheckedExtrinsic<Address, RuntimeCall, Signature, SignedExtra>;

/// Extrinsic type that has already been checked.
pub type CheckedExtrinsic = generic::CheckedExtrinsic<AccountId, RuntimeCall, SignedExtra>;

/// Executive: handles dispatch to the various modules.
pub type Executive = frame_executive::Executive<
	Runtime,
	Block,
	frame_system::ChainContext<Runtime>,
	Runtime,
	AllPalletsWithSystem,
	Migrations,
>;

/// All runtime migrations executed on each runtime upgrade in order.
pub type Migrations = (
	pallet_mmr_tree::migrations::ResetMmrTree<Runtime>,
	ismp_optimism::migrations::SeedDisputeGameConfigs<Runtime>,
	pallet_ismp_host_executive::migrations::ClearLegacyHostParams<Runtime>,
	pallet_beefy_consensus_proofs::migrations::ClearAcceptedProofHashes<Runtime>,
	pallet_collator_manager::migrations::MigrateBondsToReserves<Runtime>,
	pallet_collator_manager::migrations::ReserveUnreservedBonds<Runtime>,
	pallet_ismp::migrations::SeedCommitmentCaps<Runtime>,
	frame_support::migrations::RemovePallet<IsmpTendermintPalletName, RocksDbWeight>,
);

parameter_types! {
	pub const IsmpTendermintPalletName: &'static str = "IsmpTendermint";
}

/// Handles converting a weight scalar to a fee value, based on the scale and granularity of the
/// node's balance type.
///
/// This should typically create a mapping between the following ranges:
///   - `[0, MAXIMUM_BLOCK_WEIGHT]`
///   - `[Balance::min, Balance::max]`
///
/// Yet, it can be used for any other sort of change to weight-fee. Some examples being:
///   - Setting it to `0` will essentially disable the weight fee.
///   - Setting it to `1` will cause the literal `#[weight = x]` values to be charged.
pub struct WeightToFee;
impl WeightToFeePolynomial for WeightToFee {
	type Balance = Balance;
	fn polynomial() -> WeightToFeeCoefficients<Self::Balance> {
		// in Rococo, extrinsic base weight (smallest non-zero weight) is mapped to 1 MILLIUNIT:
		// in our template, we map to 1/10 of that, or 1/10 MILLIUNIT
		let p = MILLIUNIT / 10;
		let q = 100 * Balance::from(ExtrinsicBaseWeight::get().ref_time());
		smallvec![WeightToFeeCoefficient {
			degree: 1,
			negative: false,
			coeff_frac: Perbill::from_rational(p % q, q),
			coeff_integer: p / q,
		}]
	}
}

/// Opaque types. These are used by the CLI to instantiate machinery that don't need to know
/// the specifics of the runtime. They can then be made to be agnostic over specific formats
/// of data like extrinsics, allowing for them to continue syncing the network through upgrades
/// to even the core data structures.
pub mod opaque {
	use super::*;
	use sp_runtime::{
		generic,
		traits::{Hash as HashT, Keccak256},
	};

	pub use sp_runtime::OpaqueExtrinsic as UncheckedExtrinsic;
	/// Opaque block header type.
	pub type Header = generic::Header<BlockNumber, Keccak256>;
	/// Opaque block type.
	pub type Block = generic::Block<Header, UncheckedExtrinsic>;
	/// Opaque block identifier type.
	pub type BlockId = generic::BlockId<Block>;
	/// Opaque block hash type.
	pub type Hash = <Keccak256 as HashT>::Output;
}

impl_opaque_keys! {
	pub struct SessionKeys {
		pub aura: Aura,
	}
}

#[sp_version::runtime_version]
pub const VERSION: RuntimeVersion = RuntimeVersion {
	spec_name: Cow::Borrowed("nexus"),
	impl_name: Cow::Borrowed("nexus"),
	authoring_version: 1,
	spec_version: 8_900,
	impl_version: 0,
	apis: RUNTIME_API_VERSIONS,
	transaction_version: 1,
	system_version: 1,
};

/// This determines the average expected block time that we are targeting.
/// Blocks will be produced at a minimum duration defined by `SLOT_DURATION`.
/// `SLOT_DURATION` is picked up by `pallet_timestamp` which is in turn picked
/// up by `pallet_aura` to implement `fn slot_duration()`.
///
/// Change this to adjust the block time.
pub const MILLISECS_PER_BLOCK: u64 = 12_000;

// NOTE: Currently it is not possible to change the slot duration after the chain has started.
//       Attempting to do so will brick block production.
pub const SLOT_DURATION: u64 = MILLISECS_PER_BLOCK;

// Time is measured by number of blocks.
pub const MINUTES: BlockNumber = 60_000 / (MILLISECS_PER_BLOCK as BlockNumber);
pub const HOURS: BlockNumber = MINUTES * 60;
pub const DAYS: BlockNumber = HOURS * 24;

/// Maximum number of blocks simultaneously accepted by the Runtime, not yet included /// into the
/// relay chain.
const UNINCLUDED_SEGMENT_CAPACITY: u32 = 3;
/// How many parachain blocks are processed by the relay chain per parent. Limits the /// number of
/// blocks authored per slot.
const BLOCK_PROCESSING_VELOCITY: u32 = 1;
/// Relay chain slot duration, in milliseconds.
const RELAY_CHAIN_SLOT_DURATION_MILLIS: u32 = 6000;

// Unit = the base number of indivisible units for balances
pub const UNIT: Balance = 1_000_000_000_000;
pub const MILLIUNIT: Balance = 1_000_000_000;
pub const MICROUNIT: Balance = 1_000_000;

/// The existential deposit. Set to 1/10 of the Connected Relay Chain.
pub const EXISTENTIAL_DEPOSIT: Balance = MILLIUNIT;

/// We assume that ~5% of the block weight is consumed by `on_initialize` handlers. This is
/// used to limit the maximal weight of a single extrinsic.
const AVERAGE_ON_INITIALIZE_RATIO: Perbill = Perbill::from_percent(5);

/// We allow `Normal` extrinsics to fill up the block up to 75%, the rest can be used by
/// `Operational` extrinsics.
const NORMAL_DISPATCH_RATIO: Perbill = Perbill::from_percent(75);

/// We allow for 2 seconds of compute with a 12 second average block time.
const MAXIMUM_BLOCK_WEIGHT: Weight = Weight::from_parts(
	WEIGHT_REF_TIME_PER_SECOND.saturating_mul(2),
	cumulus_primitives_core::relay_chain::MAX_POV_SIZE as u64,
);

/// Minimum number of technical collective to agree for the Technical collective Origin to be used.
pub const MIN_TECH_COLLECTIVE_APPROVAL: u32 = 2;

/// The version information used to identify this runtime when compiled natively.
#[cfg(feature = "std")]
pub fn native_version() -> NativeVersion {
	NativeVersion { runtime_version: VERSION, can_author_with: Default::default() }
}

parameter_types! {
	pub const Version: RuntimeVersion = VERSION;

	// This part is copied from Substrate's `bin/node/runtime/src/lib.rs`.
	//  The `RuntimeBlockLength` and `RuntimeBlockWeights` exist here because the
	// `DeletionWeightLimit` and `DeletionQueueDepth` depend on those to parameterize
	// the lazy contract deletion.
	pub RuntimeBlockLength: BlockLength =
		BlockLength::max_with_normal_ratio(5 * 1024 * 1024, NORMAL_DISPATCH_RATIO);
	pub RuntimeBlockWeights: BlockWeights = BlockWeights::builder()
		.base_block(BlockExecutionWeight::get())
		.for_class(DispatchClass::all(), |weights| {
			weights.base_extrinsic = ExtrinsicBaseWeight::get();
		})
		.for_class(DispatchClass::Normal, |weights| {
			weights.max_total = Some(NORMAL_DISPATCH_RATIO * MAXIMUM_BLOCK_WEIGHT);
		})
		.for_class(DispatchClass::Operational, |weights| {
			weights.max_total = Some(MAXIMUM_BLOCK_WEIGHT);
			// Operational transactions have some extra reserved space, so that they
			// are included even if block reached `MAXIMUM_BLOCK_WEIGHT`.
			weights.reserved = Some(
				MAXIMUM_BLOCK_WEIGHT - NORMAL_DISPATCH_RATIO * MAXIMUM_BLOCK_WEIGHT
			);
		})
		.avg_block_initialization(AVERAGE_ON_INITIALIZE_RATIO)
		.build_or_panic();
	pub const SS58Prefix: u16 = 0;
}

// Configure FRAME pallets to include in runtime.

use frame_support::{derive_impl, traits::tokens::pay::PayAssetFromAccount};
use pallet_ismp::offchain::Leaf;
#[cfg(feature = "runtime-benchmarks")]
use pallet_treasury::ArgumentsFactory;
use sp_core::crypto::AccountId32;
#[cfg(feature = "runtime-benchmarks")]
use sp_core::crypto::FromEntropy;
use sp_runtime::traits::{ConvertInto, IdentityLookup};
#[cfg(feature = "runtime-benchmarks")]
use staging_xcm::latest::Location;
#[cfg(feature = "runtime-benchmarks")]
use staging_xcm::latest::{Junction, Junctions::X1};

pub type TechnicalCollectiveInstance = pallet_collective::Instance1;

#[derive_impl(frame_system::config_preludes::ParaChainDefaultConfig as frame_system::DefaultConfig)]
impl frame_system::Config for Runtime {
	/// The identifier used to distinguish between accounts.
	type AccountId = AccountId;
	/// The aggregated dispatch type that is available for extrinsics.
	type RuntimeCall = RuntimeCall;
	/// The lookup mechanism to get account ID from whatever is passed in dispatchers.
	type Lookup = AccountIdLookup<AccountId, ()>;
	/// The index type for storing how many extrinsics an account has signed.
	type Nonce = u32;
	/// The index type for blocks.
	type Block = Block;
	/// The type for hashing blocks and tries.
	type Hash = Hash;
	/// The hashing algorithm used.
	type Hashing = Keccak256;
	/// The ubiquitous event type.
	type RuntimeEvent = RuntimeEvent;
	/// The ubiquitous origin type.
	type RuntimeOrigin = RuntimeOrigin;
	/// Maximum number of block number to block hash mappings to keep (oldest pruned first).
	type BlockHashCount = BlockHashCount;
	/// Runtime version.
	type Version = Version;
	/// Converts a module to an index of this module in the runtime.
	type PalletInfo = PalletInfo;
	/// The data to be stored in an account.
	type AccountData = pallet_balances::AccountData<Balance>;
	/// What to do if a new account is created.
	type OnNewAccount = ();
	/// What to do if an account is fully reaped from the system.
	type OnKilledAccount = ();
	/// The weight of database operations that the runtime can invoke.
	type DbWeight = RocksDbWeight;
	/// The basic call filter to use in dispatchable.
	type BaseCallFilter = InsideBoth<
		InsideBoth<InsideBoth<ReputationCallFilter, IsmpCallFilter>, CollatorSelectionCallFilter>,
		TxPause,
	>;
	/// Weight information for the extrinsics of this pallet.
	type SystemWeightInfo = weights::frame_system::WeightInfo<Runtime>;
	/// Block & extrinsics weights: base values and limits.
	type BlockWeights = RuntimeBlockWeights;
	/// The maximum length of a block (in bytes).
	type BlockLength = RuntimeBlockLength;
	/// This is used as an identifier of the chain. 42 is the generic substrate prefix.
	type SS58Prefix = SS58Prefix;
	/// The action to take on a Runtime Upgrade
	type OnSetCode = cumulus_pallet_parachain_system::ParachainSetCode<Self>;
	type MaxConsumers = frame_support::traits::ConstU32<16>;
	type MultiBlockMigrator = ();
}

impl pallet_timestamp::Config for Runtime {
	/// A timestamp: milliseconds since the unix epoch.
	type Moment = u64;
	type OnTimestampSet = Aura;
	type MinimumPeriod = ConstU64<0>;
	type WeightInfo = weights::pallet_timestamp::WeightInfo<Runtime>;
}

impl pallet_authorship::Config for Runtime {
	type FindAuthor = pallet_session::FindAccountFromAuthorIndex<Self, Aura>;
	type EventHandler = (CollatorManager,);
}

parameter_types! {
	pub const ExistentialDeposit: Balance = EXISTENTIAL_DEPOSIT;
}

/// A reason for placing a hold on funds.
#[derive(
	Copy, Clone, Eq, PartialEq, Ord, PartialOrd, Encode, Decode, MaxEncodedLen, Debug, TypeInfo,
)]
pub enum HoldReason {
	/// The NIS Pallet has reserved it for a non-fungible receipt.
	Nis,
}

impl pallet_balances::Config for Runtime {
	/// The type for recording an account's balance.
	type Balance = Balance;
	type DustRemoval = ();
	/// The ubiquitous event type.
	type RuntimeEvent = RuntimeEvent;
	type ExistentialDeposit = ExistentialDeposit;
	type AccountStore = System;
	type WeightInfo = weights::pallet_balances::WeightInfo<Runtime>;
	type MaxLocks = ConstU32<50>;
	type MaxReserves = ConstU32<50>;
	type ReserveIdentifier = [u8; 8];
	type FreezeIdentifier = ();
	type MaxFreezes = ();
	type RuntimeHoldReason = RuntimeHoldReason;

	type RuntimeFreezeReason = RuntimeFreezeReason;
	type DoneSlashHandler = ();
}

parameter_types! {
	/// Relay Chain `TransactionByteFee` / 10
	pub const TransactionByteFee: Balance = 10 * MICROUNIT;
}

impl pallet_transaction_payment::Config for Runtime {
	type RuntimeEvent = RuntimeEvent;
	type OnChargeTransaction = pallet_transaction_payment::FungibleAdapter<Balances, ()>;
	type WeightToFee = WeightToFee;
	type LengthToFee = ConstantMultiplier<Balance, TransactionByteFee>;
	type FeeMultiplierUpdate = SlowAdjustingFeeUpdate<Self>;
	type OperationalFeeMultiplier = ConstU8<5>;
	type WeightInfo = weights::pallet_transaction_payment::WeightInfo<Runtime>;
}

parameter_types! {
	pub const ReservedXcmpWeight: Weight = MAXIMUM_BLOCK_WEIGHT.saturating_div(4);
	pub const ReservedDmpWeight: Weight = MAXIMUM_BLOCK_WEIGHT.saturating_div(4);
	pub const RelayOrigin: AggregateMessageOrigin = AggregateMessageOrigin::Parent;

}

impl cumulus_pallet_parachain_system::Config for Runtime {
	type RuntimeEvent = RuntimeEvent;
	type OnSystemEvent = ();
	type SelfParaId = staging_parachain_info::Pallet<Runtime>;
	type OutboundXcmpMessageSource = XcmpQueue;
	type ReservedDmpWeight = ReservedDmpWeight;
	type XcmpMessageHandler = XcmpQueue;
	type ReservedXcmpWeight = ReservedXcmpWeight;
	type CheckAssociatedRelayNumber = RelayNumberMonotonicallyIncreases;
	type DmpQueue = frame_support::traits::EnqueueWithOrigin<MessageQueue, RelayOrigin>;
	type WeightInfo = weights::cumulus_pallet_parachain_system::WeightInfo<Runtime>;
	type ConsensusHook = ConsensusHook;
	type RelayParentOffset = ConstU32<0>;
	type SchedulingSignatureVerifier = ();
}

type ConsensusHook = cumulus_pallet_aura_ext::FixedVelocityConsensusHook<
	Runtime,
	RELAY_CHAIN_SLOT_DURATION_MILLIS,
	BLOCK_PROCESSING_VELOCITY,
	UNINCLUDED_SEGMENT_CAPACITY,
>;

impl staging_parachain_info::Config for Runtime {}

impl cumulus_pallet_aura_ext::Config for Runtime {}

impl cumulus_pallet_xcmp_queue::Config for Runtime {
	type RuntimeEvent = RuntimeEvent;
	type VersionWrapper = PolkadotXcm;
	type ChannelInfo = ParachainSystem;
	type ControllerOrigin = EnsureRoot<AccountId>;
	type ControllerOriginConverter = XcmOriginToTransactDispatchOrigin;
	type PriceForSiblingDelivery = NoPriceForMessageDelivery<ParaId>;
	type XcmpQueue = TransformOrigin<MessageQueue, AggregateMessageOrigin, ParaId, ParaIdToSibling>;
	type MaxInboundSuspended = sp_core::ConstU32<1_000>;
	type WeightInfo = weights::cumulus_pallet_xcmp_queue::WeightInfo<Runtime>;
	type MaxActiveOutboundChannels = sp_core::ConstU32<128>;
	type MaxPageSize = sp_core::ConstU32<{ 103 * 1024 }>;
}

parameter_types! {
	pub MessageQueueServiceWeight: Weight = Perbill::from_percent(35) * RuntimeBlockWeights::get().max_block;
}

impl pallet_message_queue::Config for Runtime {
	type RuntimeEvent = RuntimeEvent;
	type WeightInfo = weights::pallet_message_queue::WeightInfo<Runtime>;
	#[cfg(feature = "runtime-benchmarks")]
	type MessageProcessor = pallet_message_queue::mock_helpers::NoopMessageProcessor<
		cumulus_primitives_core::AggregateMessageOrigin,
	>;
	#[cfg(not(feature = "runtime-benchmarks"))]
	type MessageProcessor = staging_xcm_builder::ProcessXcmMessage<
		AggregateMessageOrigin,
		staging_xcm_executor::XcmExecutor<xcm::XcmConfig>,
		RuntimeCall,
	>;
	type Size = u32;
	// The XCMP queue pallet is only ever able to handle the `Sibling(ParaId)` origin:
	type QueueChangeHandler = NarrowOriginToSibling<XcmpQueue>;
	type QueuePausedQuery = NarrowOriginToSibling<XcmpQueue>;
	type HeapSize = sp_core::ConstU32<{ 64 * 1024 }>;
	type MaxStale = sp_core::ConstU32<8>;
	type ServiceWeight = MessageQueueServiceWeight;
	type IdleMaxServiceWeight = MessageQueueServiceWeight;
}

parameter_types! {
	pub const Period: u32 = 24 * HOURS;
	pub const Offset: u32 = 0;
	pub const SessionKeyDeposit: Balance = EXISTENTIAL_DEPOSIT * 10;
}

impl pallet_session::Config for Runtime {
	type RuntimeEvent = RuntimeEvent;
	type ValidatorId = <Self as frame_system::Config>::AccountId;
	// we don't have stash and controller, thus we don't need the convert as well.
	type ValidatorIdOf = pallet_collator_selection::IdentityCollator;
	type ShouldEndSession = pallet_session::PeriodicSessions<Period, Offset>;
	type NextSessionRotation = pallet_session::PeriodicSessions<Period, Offset>;
	type SessionManager = CollatorManager;
	// Essentially just Aura, but let's be pedantic.
	type SessionHandler = <SessionKeys as sp_runtime::traits::OpaqueKeys>::KeyTypeIdProviders;
	type Keys = SessionKeys;
	type DisablingStrategy = UpToLimitDisablingStrategy;
	type WeightInfo = weights::pallet_session::WeightInfo<Runtime>;
	type Currency = Balances;
	type KeyDeposit = SessionKeyDeposit;
}

impl pallet_aura::Config for Runtime {
	type AuthorityId = AuraId;
	type DisabledValidators = ();
	type MaxAuthorities = ConstU32<100_000>;
	type AllowMultipleBlocksPerSlot = ConstBool<true>;
	type SlotDuration = ConstU64<SLOT_DURATION>;
}

parameter_types! {
	pub const PotId: PalletId = PalletId(*b"PotStake");
	pub const MaxCandidates: u32 = 1000;
	pub const MinEligibleCollators: u32 = 5;
	pub const MaxInvulnerables: u32 = 100;
	pub const ExecutiveBody: BodyId = BodyId::Executive;
}

// We allow root only to execute privileged collator selection operations.
pub type CollatorSelectionUpdateOrigin = EnsureRoot<AccountId>;

impl pallet_collator_selection::Config for Runtime {
	type RuntimeEvent = RuntimeEvent;
	type Currency = Balances;
	type UpdateOrigin = CollatorSelectionUpdateOrigin;
	type PotId = PotId;
	type MaxCandidates = MaxCandidates;
	type MinEligibleCollators = MinEligibleCollators;
	type MaxInvulnerables = MaxInvulnerables;
	// should be a multiple of session or things will get inconsistent
	type KickThreshold = Period;
	type ValidatorId = <Self as frame_system::Config>::AccountId;
	type ValidatorIdOf = pallet_collator_selection::IdentityCollator;
	type ValidatorRegistration = CollatorManager;
	type WeightInfo = weights::pallet_collator_selection::WeightInfo<Runtime>;
}

impl pallet_utility::Config for Runtime {
	type RuntimeEvent = RuntimeEvent;
	type RuntimeCall = RuntimeCall;
	type PalletsOrigin = OriginCaller;
	type WeightInfo = weights::pallet_utility::WeightInfo<Runtime>;
}

parameter_types! {
	/// Maximum length of a SCALE-encoded pallet or call name that
	/// `pallet-tx-pause` will accept when pausing / unpausing. Anything longer
	/// is treated as **paused** by the pallet, so keep this comfortably above
	/// the longest on-chain name.
	pub const MaxTxPauseNameLen: u32 = 256;
}

/// Calls that [`pallet_tx_pause`] is never allowed to pause.
///
/// Governance pallets are exempt so that on-chain democracy and voting remain
/// available even during an emergency pause — users must always be able to
/// participate in referenda and cast conviction votes.
pub struct TxPauseWhitelistedCalls;
impl frame_support::traits::Contains<pallet_tx_pause::RuntimeCallNameOf<Runtime>>
	for TxPauseWhitelistedCalls
{
	fn contains(full_name: &pallet_tx_pause::RuntimeCallNameOf<Runtime>) -> bool {
		matches!(full_name.0.as_slice(), b"Referenda" | b"ConvictionVoting")
	}
}

impl pallet_tx_pause::Config for Runtime {
	type RuntimeEvent = RuntimeEvent;
	type RuntimeCall = RuntimeCall;
	// Pause and unpause require the same governance origin used for other
	// privileged ISMP actions on this runtime.
	type PauseOrigin = pallet_collective::EnsureMembers<
		AccountId,
		TechnicalCollectiveInstance,
		MIN_TECH_COLLECTIVE_APPROVAL,
	>;
	type UnpauseOrigin = EnsureRoot<AccountId>;
	type WhitelistedCalls = TxPauseWhitelistedCalls;
	type MaxNameLen = MaxTxPauseNameLen;
	type WeightInfo = weights::pallet_tx_pause::WeightInfo<Runtime>;
}

impl pallet_mmr_tree::Config for Runtime {
	const INDEXING_PREFIX: &'static [u8] = INDEXING_PREFIX;
	type Hashing = Keccak256;
	type Leaf = Leaf;
	type ForkIdentifierProvider = Ismp;
}

parameter_types! {
	pub const SpendingPeriod: BlockNumber = 24 * DAYS;
	pub const TreasuryPalletId: PalletId = PalletId(*b"hb/trsry");
	pub const PayoutPeriod: BlockNumber = 30 * DAYS;
	pub const MaxBalance: Balance = Balance::max_value();
	pub TreasuryAccount: AccountId = Treasury::account_id();
	pub const TechnicalMotionDuration: BlockNumber = 5 * DAYS;
	pub const TechnicalMaxProposals: u32 = 100;
	pub const TechnicalMaxMembers: u32 = 10;
	pub MaxCollectivesProposalWeight: Weight = Perbill::from_percent(50) * RuntimeBlockWeights::get().max_block;
}

#[cfg(feature = "runtime-benchmarks")]
pub struct TreasuryAssetFactory {}

#[cfg(feature = "runtime-benchmarks")]
impl<A, B> ArgumentsFactory<A, B> for TreasuryAssetFactory
where
	A: From<[u8; 32]>,
	B: FromEntropy,
{
	fn create_asset_kind(seed: u32) -> A {
		sp_io::hashing::keccak_256(
			&Location {
				parents: 0,
				interior: X1(Arc::new([Junction::GeneralIndex(seed as u128)])),
			}
			.encode(),
		)
		.into()
	}

	fn create_beneficiary(seed: [u8; 32]) -> B {
		B::from_entropy(&mut seed.as_slice()).unwrap()
	}
}

#[cfg(feature = "runtime-benchmarks")]
impl<A> AssetKindFactory<A> for TreasuryAssetFactory
where
	A: From<[u8; 32]>,
{
	fn create_asset_kind(seed: u32) -> A {
		sp_io::hashing::keccak_256(
			&Location {
				parents: 0,
				interior: X1(Arc::new([Junction::GeneralIndex(seed as u128)])),
			}
			.encode(),
		)
		.into()
	}
}

pub type ReputationAsset =
	frame_support::traits::tokens::fungible::ItemOf<Assets, ReputationAssetId, AccountId32>;

parameter_types! {
	pub const ReputationAssetId: H256 = H256([0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,1]);
}

/// Reputation tokens are soulbound — credited via the incentive pallets
/// and consumed only by `pallet-collator-manager`'s per-session reset.
/// The holder must not be able to send them anywhere, so this filter
/// rejects every dispatched `Assets` call that could move balance out
/// of a holder's account when the target asset is the reputation asset.
/// Programmatic `fungible::Mutate` (mint / burn from runtime pallets)
/// bypasses dispatch and is therefore unaffected.
///
/// `force_transfer` is left allowed because it already requires the
/// asset's admin origin (privileged escape hatch). `cancel_approval` is
/// allowed because `approve_transfer` is blocked, so there shouldn't be
/// any approvals to cancel; if one slips through, letting the holder
/// undo it is strictly safer.
pub struct ReputationCallFilter;
impl Contains<RuntimeCall> for ReputationCallFilter {
	fn contains(call: &RuntimeCall) -> bool {
		let rep = ReputationAssetId::get();
		match call {
			RuntimeCall::Assets(
				pallet_assets::Call::transfer { id, .. } |
				pallet_assets::Call::transfer_keep_alive { id, .. } |
				pallet_assets::Call::transfer_all { id, .. } |
				pallet_assets::Call::approve_transfer { id, .. } |
				pallet_assets::Call::transfer_approved { id, .. },
			) => *id != rep,
			_ => true,
		}
	}
}

/// Nexus routes all BEEFY consensus updates through `pallet-beefy-consensus-proofs`, which
/// requires each proof to pass SP1 zkVM verification before it can advance the BEEFY state.
/// Allowing raw updates through `handle_unsigned` would bypass that requirement entirely, so
/// any batch that carries a BEEFY consensus message is rejected here. `fund_message` is also
/// disabled because it will change the child trie root allowing beefy proofs that have no economic
/// value
///
/// A consensus message only names the state it updates, so we ask the host which client owns
/// that state and compare against BEEFY. Reading from the host remains correct even as more
/// states (Polkadot, Paseo) are bound to the same client over time.
pub struct IsmpCallFilter;
impl Contains<RuntimeCall> for IsmpCallFilter {
	fn contains(call: &RuntimeCall) -> bool {
		use ::ismp::{host::IsmpHost, messaging::Message};
		match call {
			RuntimeCall::Ismp(pallet_ismp::Call::fund_message { .. }) => false,
			RuntimeCall::Ismp(pallet_ismp::Call::handle_unsigned { messages }) => {
				let host = Ismp::default();
				!messages.iter().any(|message| match message {
					Message::Consensus(consensus) =>
						host.consensus_client_id(consensus.consensus_state_id) ==
							Some(ismp_beefy::BEEFY_CONSENSUS_ID),
					_ => false,
				})
			},
			_ => true,
		}
	}
}

/// Collator exits on nexus go through `pallet-collator-manager`'s `unbond` flow, which holds
/// the bond for seven days before it can be reclaimed. That window exists so the protocol can
/// act on any detected misbehaviour — a fisherman veto or a future slashing condition — before
/// the operator walks away with their stake. `leave_intent` would bypass that delay entirely,
/// so it is closed off here.
pub struct CollatorSelectionCallFilter;
impl Contains<RuntimeCall> for CollatorSelectionCallFilter {
	fn contains(call: &RuntimeCall) -> bool {
		!matches!(
			call,
			RuntimeCall::CollatorSelection(
				pallet_collator_selection::Call::leave_intent { .. } |
					// `take_candidate_slot` is the inherited pallet's deposit auction: it evicts a
					// named candidate for one unit more than their bond, with no regard for
					// reputation. `CollatorManager::new_session` ranks only the stashes still in
					// `CandidateList`, so an eviction removes an operator's reputation from the
					// selection domain entirely. Leaving this open lets bonded-but-unreputed
					// accounts replace the whole candidate set, which is the opposite of what the
					// reputation-based session manager exists to decide.
					pallet_collator_selection::Call::take_candidate_slot { .. }
			)
		)
	}
}

/// A way to pay from treasury
impl pallet_treasury::Config for Runtime {
	type Currency = Balances;
	type RejectOrigin = EnsureRoot<AccountId32>;
	type RuntimeEvent = RuntimeEvent;
	type SpendPeriod = SpendingPeriod;
	type Burn = ();
	type PalletId = TreasuryPalletId;
	type BurnDestination = ();
	type WeightInfo = weights::pallet_treasury::WeightInfo<Runtime>;
	type SpendFunds = ();
	type MaxApprovals = ConstU32<1>; // number of technical collectives
	type SpendOrigin = TreasurySpender;
	type AssetKind = H256;
	type Beneficiary = AccountId32;
	type BeneficiaryLookup = IdentityLookup<Self::Beneficiary>;
	type Paymaster = PayAssetFromAccount<Assets, TreasuryAccount>;
	type BalanceConverter = AssetRate;
	type PayoutPeriod = PayoutPeriod;
	type BlockNumberProvider = System;
	#[cfg(feature = "runtime-benchmarks")]
	type BenchmarkHelper = TreasuryAssetFactory;
}

impl pallet_asset_rate::Config for Runtime {
	type WeightInfo = weights::pallet_asset_rate::WeightInfo<Runtime>;
	type RuntimeEvent = RuntimeEvent;
	type CreateOrigin = EnsureRoot<AccountId32>;
	type RemoveOrigin = EnsureRoot<AccountId32>;
	type UpdateOrigin = EnsureRoot<AccountId32>;
	type Currency = Balances;
	type AssetKind = H256;
	#[cfg(feature = "runtime-benchmarks")]
	type BenchmarkHelper = TreasuryAssetFactory;
}

impl pallet_collective::Config<TechnicalCollectiveInstance> for Runtime {
	type RuntimeOrigin = RuntimeOrigin;
	type Proposal = RuntimeCall;
	type RuntimeEvent = RuntimeEvent;
	type MotionDuration = TechnicalMotionDuration;
	type MaxProposals = TechnicalMaxProposals;
	type MaxMembers = TechnicalMaxMembers;
	type DefaultVote = PrimeDefaultVote;
	type WeightInfo = weights::pallet_collective::WeightInfo<Runtime>;
	type SetMembersOrigin = EnsureRoot<Self::AccountId>;
	type MaxProposalWeight = MaxCollectivesProposalWeight;
	type DisapproveOrigin = EnsureRoot<Self::AccountId>;
	type KillOrigin = EnsureRoot<Self::AccountId>;
	type Consideration = ();
}

parameter_types! {
	// One storage item; key size is 32; value is size 4+4+16+32 bytes = 56 bytes.
	pub const DepositBase: Balance = EXISTENTIAL_DEPOSIT * 5;
	// Additional storage item size of 32 bytes.
	pub const DepositFactor: Balance = EXISTENTIAL_DEPOSIT * 2;
	pub const MaxSignatories: u32 = 100;
}

impl pallet_multisig::Config for Runtime {
	type RuntimeEvent = RuntimeEvent;
	type RuntimeCall = RuntimeCall;
	type Currency = Balances;
	type DepositBase = DepositBase;
	type DepositFactor = DepositFactor;
	type MaxSignatories = MaxSignatories;
	type WeightInfo = weights::pallet_multisig::WeightInfo<Runtime>;
	type BlockNumberProvider = System;
}

parameter_types! {
	pub const MinVestedTransfer: Balance = EXISTENTIAL_DEPOSIT;
	pub UnvestedFundsAllowedWithdrawReasons: WithdrawReasons =
		WithdrawReasons::except(WithdrawReasons::TRANSFER | WithdrawReasons::RESERVE);
}

impl pallet_vesting::Config for Runtime {
	type BlockNumberToBalance = ConvertInto;
	type Currency = Balances;
	type RuntimeEvent = RuntimeEvent;
	const MAX_VESTING_SCHEDULES: u32 = 28;
	type MinVestedTransfer = MinVestedTransfer;
	type WeightInfo = weights::pallet_vesting::WeightInfo<Runtime>;
	type UnvestedFundsAllowedWithdrawReasons = UnvestedFundsAllowedWithdrawReasons;
	type BlockNumberProvider = System;
}

parameter_types! {
	// One storage item; key size 32, value size 8; .
	pub const ProxyDepositBase: Balance = EXISTENTIAL_DEPOSIT * 5;
	// Additional storage item size of 33 bytes.
	pub const ProxyDepositFactor: Balance = EXISTENTIAL_DEPOSIT * 2;
	pub const MaxProxies: u16 = 32;
	// One storage item; key size 32, value size 16
	pub const AnnouncementDepositBase: Balance = EXISTENTIAL_DEPOSIT * 5;
	pub const AnnouncementDepositFactor: Balance = EXISTENTIAL_DEPOSIT * 2;
	pub const MaxPending: u16 = 32;
}

/// The type used to represent the kinds of proxying allowed.
#[derive(
	Copy,
	Clone,
	Eq,
	PartialEq,
	Ord,
	PartialOrd,
	Encode,
	Decode,
	DecodeWithMemTracking,
	Debug,
	MaxEncodedLen,
	scale_info::TypeInfo,
)]
pub enum ProxyType {
	/// Fully permissioned proxy. Can execute any call on behalf of _proxied_.
	Any,
	/// Collator selection proxy. Can execute calls related to collator selection mechanism.
	Collator,
	/// Can execute any call that does not transfer funds or assets.
	NonTransfer,
	/// Proxy with the ability to reject time-delay proxy announcements.
	CancelProxy,
}

impl Default for ProxyType {
	fn default() -> Self {
		Self::Any
	}
}

impl InstanceFilter<RuntimeCall> for ProxyType {
	fn filter(&self, c: &RuntimeCall) -> bool {
		match self {
			ProxyType::Any => true,
			ProxyType::NonTransfer => !matches!(
				c,
				RuntimeCall::Balances { .. } |
					RuntimeCall::Assets { .. } |
					RuntimeCall::Vesting { .. }
			),
			ProxyType::CancelProxy => matches!(
				c,
				RuntimeCall::Proxy(pallet_proxy::Call::reject_announcement { .. }) |
					RuntimeCall::Utility { .. } |
					RuntimeCall::Multisig { .. }
			),
			ProxyType::Collator => matches!(
				c,
				RuntimeCall::CollatorSelection { .. } |
					RuntimeCall::Utility { .. } |
					RuntimeCall::Multisig { .. }
			),
		}
	}

	fn is_superset(&self, o: &Self) -> bool {
		match (self, o) {
			(x, y) if x == y => true,
			(ProxyType::Any, _) => true,
			(_, ProxyType::Any) => false,
			(ProxyType::NonTransfer, ProxyType::Collator) => true,
			_ => false,
		}
	}
}

impl pallet_proxy::Config for Runtime {
	type RuntimeEvent = RuntimeEvent;
	type RuntimeCall = RuntimeCall;
	type Currency = Balances;
	type ProxyType = ProxyType;
	type ProxyDepositBase = ProxyDepositBase;
	type ProxyDepositFactor = ProxyDepositFactor;
	type MaxProxies = MaxProxies;
	type WeightInfo = weights::pallet_proxy::WeightInfo<Runtime>;
	type MaxPending = MaxPending;
	type CallHasher = Keccak256;
	type AnnouncementDepositBase = AnnouncementDepositBase;
	type AnnouncementDepositFactor = AnnouncementDepositFactor;
	type BlockNumberProvider = System;
}

impl pallet_messaging_incentives::Config for Runtime {
	type ReputationAsset = ReputationAsset;
	type AdminOrigin = EnsureRoot<AccountId>;
}

parameter_types! {
	/// Collators wait seven days between `unbond` and withdrawing their candidacy bond.
	pub const CollatorUnbondingPeriod: BlockNumber = 7 * DAYS;
}

impl pallet_collator_manager::Config for Runtime {
	type ReputationAsset = ReputationAsset;
	type Balance = Balance;
	type NativeCurrency = Balances;
	type TreasuryAccount = TreasuryPalletId;
	type AdminOrigin = EnsureRoot<AccountId>;
	type IncentivesManager = MessagingIncentives;
	type UnbondingPeriod = CollatorUnbondingPeriod;
	type WeightInfo = ();
}

parameter_types! {
	/// `ConsensusStateId` used by `pallet-beefy-consensus-proofs`. Matches the on-chain
	/// `BEEFY_CONSENSUS_ID` used by Polkadot mainnet consensus clients.
	pub const BeefyConsensusStateId: ::ismp::consensus::ConsensusStateId = *b"DOT0";
	/// Unbonding period handed to `pallet-ismp` on first `initialize_state` (21 days in
	/// seconds), aligning with other BEEFY clients in the runtime.
	pub const BeefyUnbondingPeriod: u64 = 21 * 24 * 60 * 60;
	/// Maximum size in bytes of a single proof passed to `submit_proof`.
	pub const MaxBeefyProofSize: u32 = 1_048_576;
	/// Per-bucket ring-buffer size for `MessagingProofs` and `RotationProofs`.
	pub const MaxStoredBeefyProofs: u32 = 512;
	/// Maximum number of unique provers rewarded per BEEFY block (first + uncles).
	pub const MaxBeefyUncleProvers: u32 = 5;
}

impl pallet_beefy_consensus_proofs::Config for Runtime {
	type AdminOrigin = EnsureRoot<AccountId>;
	type Currency = Balances;
	type TreasuryPalletId = TreasuryPalletId;
	type MaxProofSize = MaxBeefyProofSize;
	type MaxStoredProofs = MaxStoredBeefyProofs;
	type ConsensusStateId = BeefyConsensusStateId;
	type UnbondingPeriod = BeefyUnbondingPeriod;
	type MaxUncleProvers = MaxBeefyUncleProvers;
	type ReputationAsset = ReputationAsset;
	type WeightInfo = weights::pallet_beefy_consensus_proofs::WeightInfo<Runtime>;
}

#[frame_support::runtime]
mod runtime {
	use governance::Origin;

	#[runtime::runtime]
	#[runtime::derive(
		RuntimeCall,
		RuntimeEvent,
		RuntimeError,
		RuntimeOrigin,
		RuntimeFreezeReason,
		RuntimeHoldReason,
		RuntimeSlashReason,
		RuntimeLockId,
		RuntimeTask,
		RuntimeViewFunction
	)]
	pub struct Runtime;

	// System support stuff.
	#[runtime::pallet_index(0)]
	pub type System = frame_system;
	#[runtime::pallet_index(1)]
	pub type Timestamp = pallet_timestamp;
	#[runtime::pallet_index(2)]
	pub type ParachainSystem = cumulus_pallet_parachain_system;
	#[runtime::pallet_index(3)]
	pub type ParachainInfo = staging_parachain_info;
	#[runtime::pallet_index(4)]
	pub type Utility = pallet_utility;

	// Monetary stuff.
	#[runtime::pallet_index(10)]
	pub type Balances = pallet_balances;
	#[runtime::pallet_index(11)]
	pub type TransactionPayment = pallet_transaction_payment;
	#[runtime::pallet_index(12)]
	pub type Treasury = pallet_treasury;
	#[runtime::pallet_index(13)]
	pub type AssetRate = pallet_asset_rate;
	#[runtime::pallet_index(14)]
	pub type Multisig = pallet_multisig;
	#[runtime::pallet_index(15)]
	pub type Proxy = pallet_proxy;

	// Collator support. The order of these 4 are important and shall not change.
	#[runtime::pallet_index(20)]
	pub type Authorship = pallet_authorship;
	#[runtime::pallet_index(21)]
	pub type CollatorSelection = pallet_collator_selection;
	#[runtime::pallet_index(22)]
	pub type Session = pallet_session;
	#[runtime::pallet_index(23)]
	pub type Aura = pallet_aura;
	#[runtime::pallet_index(24)]
	pub type AuraExt = cumulus_pallet_aura_ext;

	// XCM helpers.
	#[runtime::pallet_index(30)]
	pub type XcmpQueue = cumulus_pallet_xcmp_queue;
	#[runtime::pallet_index(31)]
	pub type PolkadotXcm = pallet_xcm;
	#[runtime::pallet_index(32)]
	pub type CumulusXcm = cumulus_pallet_xcm;

	// ISMP stuff
	// Xcm messages are executed in on_initialize of the message queue,
	// pallet ismp must come before the queue so it can setup the mmr
	#[runtime::pallet_index(40)]
	pub type Mmr = pallet_mmr_tree;
	#[runtime::pallet_index(41)]
	pub type Ismp = pallet_ismp;
	#[runtime::pallet_index(42)]
	pub type MessageQueue = pallet_message_queue;

	// supporting ismp pallets
	#[runtime::pallet_index(50)]
	pub type IsmpParachain = ismp_parachain;
	#[runtime::pallet_index(51)]
	pub type IsmpSyncCommitteeEth = ismp_sync_committee::pallet<Instance1>;
	#[runtime::pallet_index(52)]
	pub type Relayer = pallet_ismp_relayer;
	#[runtime::pallet_index(53)]
	pub type HostExecutive = pallet_ismp_host_executive;
	#[runtime::pallet_index(54)]
	pub type CallDecompressor = pallet_call_decompressor;
	#[runtime::pallet_index(56)]
	pub type Assets = pallet_assets;
	#[runtime::pallet_index(58)]
	pub type StateCoprocessor = pallet_state_coprocessor;
	#[runtime::pallet_index(59)]
	pub type Fishermen = pallet_fishermen;
	#[runtime::pallet_index(61)]
	pub type IsmpSyncCommitteeGno = ismp_sync_committee::pallet<Instance2>;
	#[runtime::pallet_index(62)]
	pub type IsmpBsc = ismp_bsc::pallet;

	// Governance
	#[runtime::pallet_index(80)]
	pub type TechnicalCollective = pallet_collective::pallet<Instance1>;
	#[runtime::pallet_index(81)]
	pub type Origins = governance::custom_origins;
	#[runtime::pallet_index(82)]
	pub type Referenda = pallet_referenda;
	#[runtime::pallet_index(83)]
	pub type Whitelist = pallet_whitelist;
	#[runtime::pallet_index(84)]
	pub type ConvictionVoting = pallet_conviction_voting;
	#[runtime::pallet_index(85)]
	pub type Scheduler = pallet_scheduler;
	#[runtime::pallet_index(86)]
	pub type Preimage = pallet_preimage;
	#[runtime::pallet_index(88)]
	pub type Vesting = pallet_vesting;
	#[runtime::pallet_index(89)]
	pub type IsmpArbitrum = ismp_arbitrum::pallet;
	#[runtime::pallet_index(90)]
	pub type IsmpOptimism = ismp_optimism::pallet;
	#[runtime::pallet_index(91)]
	pub type ConsensusIncentives = pallet_consensus_incentives::pallet;
	#[runtime::pallet_index(92)]
	pub type MessagingIncentives = pallet_messaging_incentives;
	#[runtime::pallet_index(93)]
	pub type CollatorManager = pallet_collator_manager;
	#[runtime::pallet_index(94)]
	pub type IntentsCoprocessor = pallet_intents_coprocessor;
	#[runtime::pallet_index(95)]
	pub type TxPause = pallet_tx_pause;
	#[runtime::pallet_index(96)]
	pub type Bandwidth = pallet_bandwidth;
	#[runtime::pallet_index(97)]
	pub type BeefyConsensusProofs = pallet_beefy_consensus_proofs;
	#[runtime::pallet_index(98)]
	pub type HyperFungibleToken = pallet_hyper_fungible_token;

	// consensus clients
	#[runtime::pallet_index(255)]
	pub type IsmpGrandpa = ismp_grandpa;
}

#[cfg(feature = "runtime-benchmarks")]
#[macro_use]
extern crate frame_benchmarking;

#[cfg(feature = "runtime-benchmarks")]
mod benches {
	define_benchmarks!(
	   [frame_system, SystemBench::<Runtime>]
		[pallet_balances, Balances]
		[pallet_session, SessionBench::<Runtime>]
		[pallet_timestamp, Timestamp]
		[pallet_collator_selection, CollatorSelection]
		// todo: benchmarking requires painful configuration steps
		// [pallet_xcm, pallet_xcm::benchmarking::Pallet::<Runtime>]
		[cumulus_pallet_xcmp_queue, XcmpQueue]
		[pallet_message_queue, MessageQueue]
		[pallet_assets, Assets]
		[pallet_utility, Utility]
		[pallet_treasury, Treasury]
		[pallet_asset_rate, AssetRate]
		[pallet_collective, TechnicalCollective]
		[pallet_multisig, Multisig]
		[pallet_proxy, Proxy]
		[cumulus_pallet_parachain_system, ParachainSystem]
		[pallet_session, SessionBench::<Runtime>]
		[ismp_grandpa, IsmpGrandpa]
		[ismp_parachain, IsmpParachain]
		[pallet_intents_coprocessor, IntentsCoprocessor]
		[pallet_call_decompressor, CallDecompressor]
		[pallet_transaction_payment, TransactionPayment]
		[pallet_referenda, Referenda]
		[pallet_whitelist, Whitelist]
		[pallet_conviction_voting, ConvictionVoting]
		[pallet_scheduler, Scheduler]
		[pallet_preimage, Preimage]
		[pallet_vesting, Vesting]
		[pallet_tx_pause, TxPause]
		[pallet_beefy_consensus_proofs, BeefyConsensusProofs]
		[pallet_hyper_fungible_token, HyperFungibleToken]
	);
}

impl_runtime_apis! {
	impl sp_consensus_aura::AuraApi<Block, AuraId> for Runtime {
		fn slot_duration() -> sp_consensus_aura::SlotDuration {
			sp_consensus_aura::SlotDuration::from_millis(Aura::slot_duration())
		}

		fn authorities() -> Vec<AuraId> {
			pallet_aura::Authorities::<Runtime>::get().into_inner()
		}
	}

	impl cumulus_primitives_aura::AuraUnincludedSegmentApi<Block> for Runtime {
		fn can_build_upon(
			included_hash: <Block as BlockT>::Hash, slot: cumulus_primitives_aura::Slot,
		) -> bool {
			ConsensusHook::can_build_upon(included_hash, slot)
		}
	}

	impl sp_api::Core<Block> for Runtime {
		fn version() -> RuntimeVersion {
			VERSION
		}

		fn execute_block(block: <Block as BlockT>::LazyBlock) {
			Executive::execute_block(block)
		}

		fn initialize_block(header: &<Block as BlockT>::Header) -> sp_runtime::ExtrinsicInclusionMode {
			Executive::initialize_block(header)
		}
	}

	impl sp_api::Metadata<Block> for Runtime {
		fn metadata() -> OpaqueMetadata {
			OpaqueMetadata::new(Runtime::metadata().into())
		}

		fn metadata_at_version(version: u32) -> Option<OpaqueMetadata> {
			Runtime::metadata_at_version(version)
		}

		fn metadata_versions() -> sp_std::vec::Vec<u32> {
			Runtime::metadata_versions()
		}

	}

	impl sp_block_builder::BlockBuilder<Block> for Runtime {
		fn apply_extrinsic(extrinsic: <Block as BlockT>::Extrinsic) -> ApplyExtrinsicResult {
			Executive::apply_extrinsic(extrinsic)
		}

		fn finalize_block() -> <Block as BlockT>::Header {
			Executive::finalize_block()
		}

		fn inherent_extrinsics(data: sp_inherents::InherentData) -> Vec<<Block as BlockT>::Extrinsic> {
			data.create_extrinsics()
		}

		fn check_inherents(
			block: <Block as BlockT>::LazyBlock,
			data: sp_inherents::InherentData,
		) -> sp_inherents::CheckInherentsResult {
			data.check_extrinsics(&block)
		}
	}

	impl sp_transaction_pool::runtime_api::TaggedTransactionQueue<Block> for Runtime {
		fn validate_transaction(
			source: TransactionSource,
			tx: <Block as BlockT>::Extrinsic,
			block_hash: <Block as BlockT>::Hash,
		) -> TransactionValidity {
			Executive::validate_transaction(source, tx, block_hash)
		}
	}

	impl sp_offchain::OffchainWorkerApi<Block> for Runtime {
		fn offchain_worker(header: &<Block as BlockT>::Header) {
			Executive::offchain_worker(header)
		}
	}

	impl sp_session::SessionKeys<Block> for Runtime {
		fn generate_session_keys(owner: Vec<u8>, seed: Option<Vec<u8>>) -> sp_session::OpaqueGeneratedSessionKeys {
			SessionKeys::generate(&owner, seed).into()
		}

		fn decode_session_keys(
			encoded: Vec<u8>,
		) -> Option<Vec<(Vec<u8>, KeyTypeId)>> {
			SessionKeys::decode_into_raw_public_keys(&encoded)
		}
	}

	impl frame_system_rpc_runtime_api::AccountNonceApi<Block, AccountId, Index> for Runtime {
		fn account_nonce(account: AccountId) -> Index {
			System::account_nonce(account)
		}
	}

	impl pallet_transaction_payment_rpc_runtime_api::TransactionPaymentApi<Block, Balance> for Runtime {
		fn query_info(
			uxt: <Block as BlockT>::Extrinsic,
			len: u32,
		) -> pallet_transaction_payment_rpc_runtime_api::RuntimeDispatchInfo<Balance> {
			TransactionPayment::query_info(uxt, len)
		}
		fn query_weight_to_fee(weight: Weight) -> Balance {
			TransactionPayment::weight_to_fee(weight)
		}
		fn query_length_to_fee(length: u32) -> Balance {
			TransactionPayment::length_to_fee(length)
		}
		fn query_fee_details(
			uxt: <Block as BlockT>::Extrinsic,
			len: u32,
		) -> pallet_transaction_payment::FeeDetails<Balance> {
			TransactionPayment::query_fee_details(uxt, len)
		}
	}

	impl pallet_transaction_payment_rpc_runtime_api::TransactionPaymentCallApi<Block, Balance, RuntimeCall>
		for Runtime
	{
		fn query_call_info(
			call: RuntimeCall,
			len: u32,
		) -> pallet_transaction_payment::RuntimeDispatchInfo<Balance> {
			TransactionPayment::query_call_info(call, len)
		}
		fn query_call_fee_details(
			call: RuntimeCall,
			len: u32,
		) -> pallet_transaction_payment::FeeDetails<Balance> {
			TransactionPayment::query_call_fee_details(call, len)
		}

		fn query_weight_to_fee(weight: Weight) -> Balance {
			TransactionPayment::weight_to_fee(weight)
		}
		fn query_length_to_fee(length: u32) -> Balance {
			TransactionPayment::length_to_fee(length)
		}
	}

	impl sp_genesis_builder::GenesisBuilder<Block> for Runtime {
		fn build_state(config: Vec<u8>) -> sp_genesis_builder::Result {
			build_state::<RuntimeGenesisConfig>(config)
		}

		fn get_preset(id: &Option<sp_genesis_builder::PresetId>) -> Option<Vec<u8>> {
			get_preset::<RuntimeGenesisConfig>(id, crate::genesis_config::get_preset)
		}

		fn preset_names() -> Vec<sp_genesis_builder::PresetId> {
			crate::genesis_config::preset_names()
		}
	}

	impl pallet_mmr_runtime_api::MmrRuntimeApi<Block, <Block as BlockT>::Hash, BlockNumber, Leaf> for Runtime {
		/// Return Block number where pallet-mmr was added to the runtime
		fn pallet_genesis() -> Result<Option<BlockNumber>, sp_mmr_primitives::Error> {
			Ok(Mmr::initial_height())
		}

		/// Return the number of MMR leaves.
		fn mmr_leaf_count() -> Result<LeafIndex, sp_mmr_primitives::Error> {
			Ok(Mmr::leaf_count())
		}

		/// Return the on-chain MMR root hash.
		fn mmr_root() -> Result<Hash, sp_mmr_primitives::Error> {
			Ok(Mmr::mmr_root_hash())
		}

		fn fork_identifier() -> Result<Hash, sp_mmr_primitives::Error> {
			Ok(Ismp::child_trie_root())
		}

		/// Generate a proof for the provided leaf indices
		fn generate_proof(
			keys: ProofKeys
		) -> Result<(Vec<Leaf>, Proof<<Block as BlockT>::Hash>), sp_mmr_primitives::Error> {
			Mmr::generate_proof(keys)
		}
	}

	impl pallet_ismp_runtime_api::IsmpRuntimeApi<Block, <Block as BlockT>::Hash> for Runtime {
		fn host_state_machine() -> StateMachine {
			<Runtime as pallet_ismp::Config>::HostStateMachine::get()
		}

		fn challenge_period(id: StateMachineId) -> Option<u64> {
			Ismp::challenge_period(id)
		}

		/// Fetch all ISMP events and their extrinsic metadata
		fn block_events_with_metadata() -> Vec<(::ismp::events::Event, Option<u32>)> {
			Ismp::block_events_with_metadata()
		}

		/// Fetch all ISMP events
		fn block_events() -> Vec<::ismp::events::Event> {
			Ismp::block_events()
		}

		/// Return the scale encoded consensus state
		fn consensus_state(id: ConsensusClientId) -> Option<Vec<u8>> {
			Ismp::consensus_states(id)
		}

		/// Return the timestamp this client was last updated in seconds
		fn state_machine_update_time(height: StateMachineHeight) -> Option<u64> {
			Ismp::state_machine_update_time(height.id, height.height)
		}

		/// Return the latest height of the state machine
		fn latest_state_machine_height(id: StateMachineId) -> Option<u64> {
			Ismp::latest_state_machine_height(id)
		}

		/// Get actual requests
		fn requests(commitments: Vec<H256>) -> Vec<Request> {
			Ismp::requests(commitments)
		}

		/// Get actual requests
		fn responses(commitments: Vec<H256>) -> Vec<GetResponse> {
			Ismp::responses(commitments)
		}
	}

	impl pallet_bandwidth_runtime_api::BandwidthRuntimeApi<Block> for Runtime {
		fn available_tiers(chain: StateMachine) -> Vec<pallet_bandwidth::TierIndex> {
			pallet_bandwidth::Pallet::<Runtime>::available_tiers(&chain)
		}
	}

	impl ismp_parachain_runtime_api::IsmpParachainApi<Block> for Runtime {
		fn para_ids() -> Vec<u32> {
			IsmpParachain::para_ids()
		}

		fn current_relay_chain_state() -> RelayChainState {
			IsmpParachain::current_relay_chain_state()
		}
	}

	impl cumulus_primitives_core::CollectCollationInfo<Block> for Runtime {
		fn collect_collation_info(header: &<Block as BlockT>::Header) -> cumulus_primitives_core::CollationInfo {
			ParachainSystem::collect_collation_info(header)
		}
	}

	impl cumulus_primitives_core::KeyToIncludeInRelayProof<Block> for Runtime {
		fn keys_to_prove() -> cumulus_primitives_core::RelayProofRequest {
			// This runtime reads no extra relay chain storage, so no keys need proving.
			Default::default()
		}
	}

	#[cfg(feature = "try-runtime")]
	impl frame_try_runtime::TryRuntime<Block> for Runtime {
		fn on_runtime_upgrade(checks: frame_try_runtime::UpgradeCheckSelect) -> (Weight, Weight) {
			let weight = Executive::try_runtime_upgrade(checks).unwrap();
			(weight, RuntimeBlockWeights::get().max_block)
		}

		fn execute_block(
			block: <Block as sp_runtime::traits::Block>::LazyBlock,
			state_root_check: bool,
			signature_check: bool,
			select: frame_try_runtime::TryStateSelect,
		) -> Weight {
			// NOTE: intentional unwrap: we don't want to propagate the error backwards, and want to
			// have a backtrace here.
			Executive::try_execute_block(block, state_root_check, signature_check, select).unwrap()
		}
	}

	#[cfg(feature = "runtime-benchmarks")]
	impl frame_benchmarking::Benchmark<Block> for Runtime {
		fn benchmark_metadata(extra: bool) -> (
			Vec<frame_benchmarking::BenchmarkList>,
			Vec<frame_support::traits::StorageInfo>,
		) {
			use frame_benchmarking::BenchmarkList;
			use frame_support::traits::StorageInfoTrait;
			use frame_system_benchmarking::Pallet as SystemBench;
			use cumulus_pallet_session_benchmarking::Pallet as SessionBench;

			let mut list = Vec::<BenchmarkList>::new();
			list_benchmarks!(list, extra);

			let storage_info = AllPalletsWithSystem::storage_info();
			return (list, storage_info)
		}

		fn dispatch_benchmark(
			config: frame_benchmarking::BenchmarkConfig
		) -> Result<Vec<frame_benchmarking::BenchmarkBatch>, alloc::string::String> {
			use frame_benchmarking::BenchmarkBatch;
			use frame_system_benchmarking::Pallet as SystemBench;

			impl frame_system_benchmarking::Config for Runtime {
				fn setup_set_code_requirements(code: &sp_std::vec::Vec<u8>) -> Result<(), frame_benchmarking::BenchmarkError> {
					ParachainSystem::initialize_for_set_code_benchmark(code.len() as u32);
					Ok(())
				}

				fn verify_set_code() {
					System::assert_last_event(cumulus_pallet_parachain_system::Event::<Runtime>::ValidationFunctionStored.into());
				}
			}


			use cumulus_pallet_session_benchmarking::Pallet as SessionBench;
			impl cumulus_pallet_session_benchmarking::Config for Runtime {
				fn generate_session_keys_and_proof(
					owner: AccountId,
				) -> (SessionKeys, sp_std::vec::Vec<u8>) {
					use codec::Encode;
					// Mirror the session-keys runtime API: generate the keys in the
					// keystore and a proof-of-possession over the owner account.
					let generated =
						owner.using_encoded(|owner| SessionKeys::generate(owner, None));
					(generated.keys, generated.proof.encode())
				}
			}
			impl pallet_transaction_payment::BenchmarkConfig for Runtime {}

			use frame_support::traits::WhitelistedStorageKeys;
			let whitelist = AllPalletsWithSystem::whitelisted_storage_keys();

			let mut batches = Vec::<BenchmarkBatch>::new();
			let params = (&config, &*whitelist);
			add_benchmarks!(params, batches);

			if batches.is_empty() { return Err("Benchmark not found for this pallet.".into()) }
			Ok(batches)
		}
	}


	impl<RuntimeCall, AccountId> simnode_runtime_api::CreateTransactionApi<Block, RuntimeCall, AccountId> for Runtime
		where
			RuntimeCall: codec::Codec,
			Block: sp_runtime::traits::Block,
			AccountId: codec::Codec + codec::EncodeLike<sp_runtime::AccountId32>
				+ Into<sp_runtime::AccountId32> + Clone + PartialEq
				+ scale_info::TypeInfo + core::fmt::Debug,
	{
		fn create_transaction(account: AccountId, call: RuntimeCall) -> Vec<u8> {
			use sp_runtime::{
				generic::Era, MultiSignature,
				traits::StaticLookup,
			};
			use codec::Encode;
			use sp_core::sr25519;
			let nonce = frame_system::Pallet::<Runtime>::account_nonce(account.clone());
			let extra = (
				frame_system::CheckNonZeroSender::<Runtime>::new(),
				frame_system::CheckSpecVersion::<Runtime>::new(),
				frame_system::CheckTxVersion::<Runtime>::new(),
				frame_system::CheckGenesis::<Runtime>::new(),
				frame_system::CheckEra::<Runtime>::from(Era::Immortal),
				frame_system::CheckNonce::<Runtime>::from(nonce),
				frame_system::CheckWeight::<Runtime>::new(),
				pallet_transaction_payment::ChargeTransactionPayment::<Runtime>::from(0),
				frame_metadata_hash_extension::CheckMetadataHash::new(false),
				pallet_fishermen::PrioritizeVeto::<Runtime>::new(),
			);
			let signature = MultiSignature::from(sr25519::Signature::default());
			let address = sp_runtime::traits::AccountIdLookup::unlookup(account.into());
			let ext = generic::UncheckedExtrinsic::<Address, RuntimeCall, Signature, SignedExtra>::new_signed(
				call,
				address,
				signature,
				extra,
			);
			ext.encode()
		}
	}
}

cumulus_pallet_parachain_system::register_validate_block! {
	Runtime = Runtime,
	BlockExecutor = cumulus_pallet_aura_ext::BlockExecutor::<Runtime, Executive>,
}

#[cfg(test)]
mod collator_selection_filter_tests {
	use super::*;
	use frame_support::traits::Contains;

	fn account(byte: u8) -> AccountId {
		AccountId::new([byte; 32])
	}

	/// The deposit auction must stay closed: it evicts a named candidate for one unit over their
	/// bond, which would let an unreputed but funded account displace a ranked operator.
	#[test]
	fn take_candidate_slot_is_filtered() {
		let call = RuntimeCall::CollatorSelection(
			pallet_collator_selection::Call::take_candidate_slot {
				deposit: 1,
				target: account(1),
			},
		);
		assert!(!CollatorSelectionCallFilter::contains(&call));
	}

	#[test]
	fn leave_intent_is_filtered() {
		let call =
			RuntimeCall::CollatorSelection(pallet_collator_selection::Call::leave_intent {});
		assert!(!CollatorSelectionCallFilter::contains(&call));
	}

	/// The filter must stay narrow: candidates still need to be able to register and to top up
	/// their own bond, otherwise the collator set cannot be joined or maintained at all.
	#[test]
	fn ordinary_candidate_calls_are_not_filtered() {
		let register = RuntimeCall::CollatorSelection(
			pallet_collator_selection::Call::register_as_candidate {},
		);
		assert!(CollatorSelectionCallFilter::contains(&register));

		let update_bond = RuntimeCall::CollatorSelection(
			pallet_collator_selection::Call::update_bond { new_deposit: 1 },
		);
		assert!(CollatorSelectionCallFilter::contains(&update_bond));
	}
}

#[cfg(test)]
mod proxy_filter_tests {
	use super::*;
	use frame_support::traits::InstanceFilter;

	fn account(byte: u8) -> AccountId {
		AccountId::new([byte; 32])
	}

	#[test]
	fn non_transfer_proxy_cannot_call_vesting() {
		let call = RuntimeCall::Vesting(pallet_vesting::Call::vested_transfer {
			target: MultiAddress::Id(account(2)),
			schedule: pallet_vesting::VestingInfo::new(100, 10, 0),
		});
		assert!(!ProxyType::NonTransfer.filter(&call));
	}

	#[test]
	fn non_transfer_proxy_still_blocks_balance_transfers() {
		let call = RuntimeCall::Balances(pallet_balances::Call::transfer_keep_alive {
			dest: MultiAddress::Id(account(2)),
			value: 1,
		});
		assert!(!ProxyType::NonTransfer.filter(&call));
	}

	#[test]
	fn non_transfer_proxy_allows_non_financial_calls() {
		let call = RuntimeCall::System(frame_system::Call::remark { remark: vec![] });
		assert!(ProxyType::NonTransfer.filter(&call));
	}
}
