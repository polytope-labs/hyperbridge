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

//! Prometheus metrics for the relayer. They are recorded only after [`register`] has run, so a
//! relayer started without a Prometheus port records nothing.

use std::sync::OnceLock;

use ismp::{host::StateMachine, messaging::Message};
use polkadot_sdk::substrate_prometheus_endpoint::{
	register as add, CounterVec, Gauge, GaugeVec, Opts, PrometheusError, Registry, U64,
};
use tesseract_primitives::TxResult;

static METRICS: OnceLock<Metrics> = OnceLock::new();

struct Metrics {
	delivered: CounterVec<U64>,
	cancelled: CounterVec<U64>,
	failed: CounterVec<U64>,
	proof_accepted_height: Gauge<U64>,
	consensus_height: GaugeVec<U64>,
	consensus_update_age: GaugeVec<U64>,
}

/// Which side of a consensus client a consensus metric describes.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Direction {
	/// Hyperbridge's view of the chain.
	Inbound,
	/// The chain's view of hyperbridge.
	Outbound,
}

impl Direction {
	fn label(self) -> &'static str {
		match self {
			Direction::Inbound => "inbound",
			Direction::Outbound => "outbound",
		}
	}
}

/// Registers the relayer's metrics with `registry`. Only the first call has any effect.
pub fn register(registry: &Registry) -> Result<(), PrometheusError> {
	if METRICS.get().is_some() {
		return Ok(());
	}
	let route = |name: &str, help: &str| {
		add(CounterVec::new(Opts::new(name, help), &["source", "dest"])?, registry)
	};
	let consensus = |name: &str, help: &str| {
		add(GaugeVec::new(Opts::new(name, help), &["chain", "direction"])?, registry)
	};
	let metrics = Metrics {
		delivered: route(
			"tesseract_messages_delivered_total",
			"POST requests the destination handled in a delivery transaction that landed",
		)?,
		cancelled: route(
			"tesseract_messages_cancelled_total",
			"POST requests in a delivery transaction that landed which the destination did not handle",
		)?,
		failed: route(
			"tesseract_submission_failures_total",
			"Delivery submissions that returned an error, including transactions cancelled after a timeout",
		)?,
		proof_accepted_height: add(
			Gauge::new(
				"tesseract_proof_accepted_height",
				"Height of the latest ProofAccepted event the outbound task has processed",
			)?,
			registry,
		)?,
		consensus_height: consensus(
			"tesseract_consensus_height",
			"Latest height of the counterparty that a consensus client has accepted",
		)?,
		consensus_update_age: consensus(
			"tesseract_consensus_update_age_seconds",
			"Seconds since a consensus client last accepted an update",
		)?,
	};
	let _ = METRICS.set(metrics);
	Ok(())
}

/// Records the outcome of submitting a batch from `source` to `dest`. Both delivery counters count
/// POST requests. A GET response yields no receipt, so it is left out of both.
pub fn submitted(
	source: StateMachine,
	dest: StateMachine,
	result: Result<&TxResult, &anyhow::Error>,
) {
	let Some(metrics) = METRICS.get() else { return };
	let labels = [source.to_string(), dest.to_string()];
	let labels = [labels[0].as_str(), labels[1].as_str()];
	// Every series of the route exists from its first submission, so a first failure is a rise
	// from zero that `increase()` sees, not a new series starting at one.
	let delivered = metrics.delivered.with_label_values(&labels);
	let cancelled = metrics.cancelled.with_label_values(&labels);
	let failed = metrics.failed.with_label_values(&labels);
	match result {
		Ok(result) => {
			let undelivered = result
				.unsuccessful
				.iter()
				.map(|message| match message {
					Message::Request(message) => message.requests.len() as u64,
					_ => 0,
				})
				.sum::<u64>();
			delivered.inc_by(result.receipts.len() as u64);
			cancelled.inc_by(undelivered);
		},
		Err(_) => failed.inc(),
	}
}

/// Records the height of the latest `ProofAccepted` event the outbound task has processed.
pub fn proof_accepted(height: u64) {
	if let Some(metrics) = METRICS.get() {
		metrics.proof_accepted_height.set(height);
	}
}

/// Records the latest height a consensus client accepted for `chain`, and how long ago it did.
pub fn consensus_updated(chain: StateMachine, direction: Direction, height: u64, age_secs: u64) {
	let Some(metrics) = METRICS.get() else { return };
	let chain = chain.to_string();
	let labels = [chain.as_str(), direction.label()];
	metrics.consensus_height.with_label_values(&labels).set(height);
	metrics.consensus_update_age.with_label_values(&labels).set(age_secs);
}

#[cfg(test)]
mod tests {
	use super::*;
	use ismp::{
		consensus::{StateMachineHeight, StateMachineId},
		messaging::{Proof, RequestMessage},
		router::PostRequest,
	};
	use tesseract_primitives::{Query, TxReceipt};

	/// Reads the series of `name` whose labels include every pair in `labels`.
	fn value(registry: &Registry, name: &str, labels: &[(&str, &str)]) -> f64 {
		registry
			.gather()
			.into_iter()
			.find(|family| family.get_name() == name)
			.and_then(|family| {
				family
					.get_metric()
					.iter()
					.find(|metric| {
						labels.iter().all(|(key, value)| {
							metric
								.get_label()
								.iter()
								.any(|pair| pair.get_name() == *key && pair.get_value() == *value)
						})
					})
					.cloned()
			})
			.map(|metric| metric.get_counter().get_value() + metric.get_gauge().get_value())
			.unwrap_or_default()
	}

	#[test]
	fn records_submissions_once_registered() {
		// The metrics are process-wide, and other tests in this crate record deliveries to them
		// while this one runs. This test uses a route no other test uses and reads only its series.
		let (source, dest) = (StateMachine::Polkadot(3367), StateMachine::Evm(56));
		// Nothing is recorded, and nothing panics, before registration.
		submitted(source, dest, Err(&anyhow::anyhow!("unregistered")));

		let registry = Registry::new();
		register(&registry).unwrap();
		let query = Query {
			source_chain: dest,
			dest_chain: source,
			nonce: 0,
			commitment: Default::default(),
		};
		let receipt = || TxReceipt { query, height: 1 };
		let post = |nonce| PostRequest {
			source,
			dest,
			nonce,
			from: vec![],
			to: vec![],
			timeout_timestamp: 0,
			body: vec![],
		};
		// One message carrying three requests the destination did not handle counts three times.
		let undelivered = Message::Request(RequestMessage {
			requests: vec![post(1), post(2), post(3)],
			proof: Proof {
				height: StateMachineHeight {
					id: StateMachineId { state_id: source, consensus_state_id: *b"BEEF" },
					height: 1,
				},
				proof: vec![],
			},
			signer: vec![],
		});
		let result = TxResult {
			receipts: vec![receipt(), receipt()],
			unsuccessful: vec![undelivered],
			..Default::default()
		};
		submitted(source, dest, Ok(&result));
		submitted(source, dest, Err(&anyhow::anyhow!("rpc down")));
		proof_accepted(42);

		let (source, dest) = (source.to_string(), dest.to_string());
		let route = [("source", source.as_str()), ("dest", dest.as_str())];
		assert_eq!(value(&registry, "tesseract_messages_delivered_total", &route), 2.0);
		assert_eq!(value(&registry, "tesseract_messages_cancelled_total", &route), 3.0);
		assert_eq!(value(&registry, "tesseract_submission_failures_total", &route), 1.0);
		assert_eq!(value(&registry, "tesseract_proof_accepted_height", &[]), 42.0);
	}
}
