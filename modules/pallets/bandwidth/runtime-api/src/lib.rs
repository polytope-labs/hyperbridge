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

//! Runtime API for `pallet-bandwidth`.

#![cfg_attr(not(feature = "std"), no_std)]
#![deny(missing_docs)]

extern crate alloc;

use alloc::vec::Vec;
use ismp::host::StateMachine;
use pallet_bandwidth::TierIndex;
use polkadot_sdk::*;

sp_api::decl_runtime_apis! {
	/// Queries on bandwidth purchases.
	pub trait BandwidthRuntimeApi {
		/// The tiers a purchase crediting `chain` would be credited for. A purchase of any other
		/// tier is paid for and credits nothing.
		fn available_tiers(chain: StateMachine) -> Vec<TierIndex>;
	}
}
