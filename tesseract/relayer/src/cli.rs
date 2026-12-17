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

use std::{
	collections::{BTreeMap, HashMap},
	net::{Ipv4Addr, SocketAddr},
	sync::Arc,
};

use anyhow::Context;
use clap::Parser;
use futures::FutureExt;
use ismp::host::StateMachine;
use polkadot_sdk::{
	sc_service::TaskManager,
	substrate_prometheus_endpoint::{init_prometheus, Registry},
};
use tesseract_consensus_config::create_client_map;
use tesseract_primitives::IsmpProvider;
use tesseract_substrate::{config::KeccakSubstrateChain, SubstrateClient};
use tracing::Instrument;
use transaction_fees::TransactionPayment;

use crate::{
	claim_rewards::ClaimRewards,
	config::{setup_logging, HyperbridgeConfig},
	fees::AccumulateFees,
	provider::{ConsensusProofSource, OffchainProofSource},
};

#[derive(Parser, Debug)]
#[command(
	version,
	about = "Consolidated Hyperbridge relayer — inbound messaging, inbound consensus, and outbound fan-out in one process",
	long_about = "Reads one TOML config and spawns:\n\
	\n\
	  • Inbound messaging (chain → Hyperbridge) for every chain in [chains.*].\n\
	\n\
	  • Inbound consensus (chain → Hyperbridge) only for chains that declare a\n\
	    [chains.X.consensus] sub-table. Host essentials (rpc_urls, signer, ...) are\n\
	    inherited from the parent so they don't need to be re-specified.\n\
	\n\
	  • Outbound (Hyperbridge → chain). A single task subscribed to pallet\n\
	    `beefy-consensus-proofs::ProofAccepted` events on Hyperbridge; on each event\n\
	    it fetches the accepted proof from the HB node's offchain storage and fans\n\
	    out a batched (consensus + messages) submission to every chain that has a\n\
	    non-empty `signer` configured (signer presence is the toggle).\n\
	    Authority-set rotations (mandatory proofs) always propagate; messaging-only\n\
	    proofs skip chains with no pending messages.\n\
	\n\
	The Hyperbridge node must expose `offchain_localStorageGet` for outbound to read proofs\n\
	(typically requires `--rpc-methods Unsafe`). See `docs/` or module-level docs in\n\
	`tesseract/relayer/src/{config,outbound,provider}.rs` for full details."
)]
pub struct Cli {
	/// Optional subcommand. When absent, runs the relayer in the usual
	/// long-running mode.
	#[command(subcommand)]
	pub subcommand: Option<Subcommand>,
	/// Path to the relayer config file
	#[arg(short, long)]
	pub config: String,
	/// Path to the relayer database file (for fee tracking)
	#[arg(short, long)]
	pub db: String,
	/// Serve Prometheus metrics on this port. Metrics are off when it isn't set.
	#[arg(long)]
	pub prometheus_port: Option<u16>,
	/// Serve Prometheus metrics on all IPv4 interfaces instead of only on localhost.
	#[arg(long, requires = "prometheus_port")]
	pub prometheus_external: bool,
}

#[derive(clap::Subcommand, Debug)]
pub enum Subcommand {
	/// Fetch and print the initial ConsensusState for a given state machine,
	/// hex-encoded.
	LogConsensusState {
		/// State machine whose consensus state should be logged, e.g.
		/// `EVM-97`, `POLKADOT-1000`.
		state_machine: String,
	},
	/// Run a one-shot fee-withdrawal pass over every configured destination,
	/// then exit. Uses the same code path as the periodic `auto_withdraw`
	/// loop; `relayer.minimum_withdrawal_amount` still gates.
	Withdraw,
	/// Claim fees for every past delivery recorded in the local DB, in both
	/// directions, and (optionally) withdraw the resulting hyperbridge
	/// balance to each destination.
	AccumulateFees(AccumulateFees),
	/// Manually claim outbound consensus delivery rewards for all pending
	/// rotation claims in the local DB. For Polkadot Hub deliveries, submits
	/// a parachain consensus proof to Hyperbridge first so the claim proof can
	/// be anchored against a known state commitment.
	ClaimRewards(ClaimRewards),
}

const BANNER: &str = r"
 ████████╗███████╗███████╗███████╗███████╗██████╗  █████╗  ██████╗████████╗
 ╚══██╔══╝██╔════╝██╔════╝██╔════╝██╔════╝██╔══██╗██╔══██╗██╔════╝╚══██╔══╝
    ██║   █████╗  ███████╗███████╗█████╗  ██████╔╝███████║██║        ██║
    ██║   ██╔══╝  ╚════██║╚════██║██╔══╝  ██╔══██╗██╔══██║██║        ██║
    ██║   ███████╗███████║███████║███████╗██║  ██║██║  ██║╚██████╗   ██║
    ╚═╝   ╚══════╝╚══════╝╚══════╝╚══════╝╚═╝  ╚═╝╚═╝  ╚═╝ ╚═════╝   ╚═╝

                       Copyright (C) 2026 Polytope Labs.
";

impl Cli {
	pub async fn run(self) -> Result<(), anyhow::Error> {
		eprintln!("{BANNER}");
		setup_logging()?;

		tracing::info!(
			target: crate::LOG_TARGET, version = env!("CARGO_PKG_VERSION"),
			config = %self.config,
			"starting tesseract-relayer",
		);

		let config = HyperbridgeConfig::parse_conf(&self.config).await?;
		let relayer = config.relayer.clone();

		let prometheus = match self.prometheus_port {
			Some(port) => {
				let registry = Registry::new();
				messaging::metrics::register(&registry)?;
				let ip = if self.prometheus_external {
					Ipv4Addr::UNSPECIFIED
				} else {
					Ipv4Addr::LOCALHOST
				};
				Some((SocketAddr::from((ip, port)), registry))
			},
			None => None,
		};

		let tokio_handle = tokio::runtime::Handle::current();
		let mut task_manager =
			TaskManager::new(tokio_handle, prometheus.as_ref().map(|(_, registry)| registry))?;
		let metrics_enabled = prometheus.is_some();
		if let Some((addr, registry)) = prometheus {
			// Not essential, as in sc-service: a metrics port that can't be bound must not stop
			// relaying.
			task_manager.spawn_handle().spawn(
				"prometheus",
				"metrics",
				async move {
					let res = init_prometheus(addr, registry).await;
					tracing::error!(target: crate::LOG_TARGET, ?res, "prometheus server stopped");
				}
				.boxed(),
			);
			tracing::info!(target: crate::LOG_TARGET, %addr, "starting prometheus metrics server");
		}

		let tx_payment = Arc::new(
			TransactionPayment::initialize(&self.db)
				.await
				.context("Error initializing fee database")?,
		);

		// Hyperbridge is a plain substrate client here — no BEEFY prover/host.
		// The prover lives in a separate binary; this relayer only consumes its
		// output (accepted consensus proofs in the pallet's offchain storage).
		let hyperbridge_substrate =
			SubstrateClient::<KeccakSubstrateChain>::new(config.hyperbridge.substrate.clone())
				.await?;
		let hyperbridge_provider: Arc<dyn IsmpProvider> = Arc::new(hyperbridge_substrate.clone());
		let coprocessor = hyperbridge_provider.state_machine_id().state_id;
		let hb_rpc_client = hyperbridge_substrate.rpc_client.clone();
		// Shared between outbound fan-out and periodic fee-withdraw — both
		// need to fetch accepted BEEFY proofs from HB's offchain storage.
		let proof_source: Arc<dyn ConsensusProofSource> =
			Arc::new(OffchainProofSource::new(hb_rpc_client));
		tracing::info!(target: crate::LOG_TARGET, hb = %hyperbridge_provider.name(), %coprocessor, "connected to Hyperbridge");

		// Build the IsmpHost for every chain that opted into inbound consensus.
		// `create_client_map` takes paired (consensus variant, host kind)
		// entries — we assemble those from each chain's `PerChainConfig`.
		let consensus_hosts = create_client_map(config.consensus_chains()).await?;
		// Redundant with the final "relayer tasks initialized" summary below.
		tracing::trace!(target: crate::LOG_TARGET, count = consensus_hosts.len(), "consensus hosts built");

		// One `Arc<dyn IsmpProvider>` per chain. Recreate providers for messaging DO NOT reuse the
		// consensus host's provider; Some consensus hosts like op-host and arb-host overwrite the
		// consensus state id for their internal needs
		let mut providers: HashMap<StateMachine, Arc<dyn IsmpProvider>> = HashMap::new();
		for (sm, pc) in &config.chains {
			let provider = pc
				.messaging
				.clone()
				.into_client(hyperbridge_provider.clone())
				.await
				.with_context(|| format!("failed to build messaging client for {sm}"))?;
			providers.insert(*sm, provider);
		}
		tracing::trace!(target: crate::LOG_TARGET, count = providers.len(), "chain providers built");

		let mut provider_clients = providers.clone();
		provider_clients.insert(coprocessor, hyperbridge_provider.clone());

		let messaging_config: tesseract_primitives::config::RelayerConfig = relayer.clone().into();
		let fees_disabled = messaging_config.disable_fee_accumulation.unwrap_or_default();

		// Hyperbridge's own consensus host (if `[hyperbridge.consensus]` is
		// set) gets pulled out of the map first — we don't want it to appear
		// in the chain→hyperbridge loop (that would submit HB proofs to HB
		// itself) and we need it separately to fan out HB→substrate
		// counterparty tasks below.
		let hb_state_machine = hyperbridge_provider.state_machine_id().state_id;
		let hb_consensus_host = consensus_hosts.get(&hb_state_machine).cloned();

		// Inbound consensus — chain → hyperbridge. One task per chain with a
		// `[<chain>.consensus]` sub-table, excluding hyperbridge itself.
		for (state_machine, host) in &consensus_hosts {
			if *state_machine == hb_state_machine {
				continue;
			}
			let hb = hyperbridge_provider.clone();
			let name = format!("inbound-consensus-{}-{}", host.provider().name(), hb.name());
			let host = host.clone();
			let span = tracing::info_span!(
				"inbound_consensus",
				chain = %host.provider().name(),
				hb = %hb.name(),
			);

			task_manager.spawn_essential_handle().spawn_blocking(
				Box::leak(Box::new(name)),
				"consensus",
				async move {
					tracing::trace!(target: crate::LOG_TARGET, "task started");
					let res = host.start_consensus(hb).await;
					tracing::error!(target: crate::LOG_TARGET, ?res, "task terminated");
				}
				.instrument(span)
				.boxed(),
			);

			tracing::trace!(target: crate::LOG_TARGET, %state_machine, "initialized consensus task");
		}

		// Hyperbridge → substrate counterparty consensus. When
		// `[hyperbridge.consensus]` is configured, spawn one task per
		// substrate counterparty that ships hyperbridge's own consensus
		// proofs (e.g. parachain headers) to that counterparty. EVM
		// counterparties are skipped — their hyperbridge consensus path runs
		// via the BEEFY consensus proofs pipeline, not this one.
		if let Some(hb_host) = hb_consensus_host {
			for (state_machine, provider) in &providers {
				if *state_machine == hb_state_machine || !state_machine.is_substrate() {
					continue;
				}
				let host = hb_host.clone();
				let counterparty = provider.clone();
				let name = format!(
					"outbound-consensus-{}-{}",
					hb_host.provider().name(),
					counterparty.name(),
				);
				let span = tracing::info_span!(
					"outbound_consensus",
					hb = %hb_host.provider().name(),
					chain = %counterparty.name(),
				);
				task_manager.spawn_essential_handle().spawn_blocking(
					Box::leak(Box::new(name)),
					"consensus",
					async move {
						tracing::trace!(target: crate::LOG_TARGET, "task started");
						let res = host.start_consensus(counterparty).await;
						tracing::error!(target: crate::LOG_TARGET, ?res, "task terminated");
					}
					.instrument(span)
					.boxed(),
				);
				tracing::trace!(
					target: crate::LOG_TARGET,
					%state_machine,
					"initialized hyperbridge->substrate consensus task",
				);
			}
		}

		// Inbound messaging — every chain in `[chains.*]` gets an inbound
		// messaging task. There's no opt-in gate: if you configured the chain,
		// you want its inbound messages relayed. Fee accumulation is NOT wired
		// here — it's an outbound-relayer concern and is spawned below only for
		// chains that opted into outbound.
		for (state_machine, provider) in &providers {
			let mut hb_for_messaging =
				SubstrateClient::<KeccakSubstrateChain>::new(config.hyperbridge.substrate.clone())
					.await?;
			hb_for_messaging.set_latest_finalized_height(provider.clone()).await?;

			messaging::inbound(
				hb_for_messaging,
				provider.clone(),
				messaging_config.clone(),
				coprocessor,
				tx_payment.clone(),
				provider_clients.clone(),
				&task_manager,
				None,
			)
			.await?;

			tracing::trace!(target: crate::LOG_TARGET, %state_machine, "initialized inbound messaging task");
		}

		// Outbound: one task, fans out over every chain that has a non-empty
		// signer configured. The signer's presence is the toggle (a chain
		// without a signer cannot submit transactions, so it stays inbound
		// only). Fee accumulation is part of the outbound pipeline: each
		// outbound-enabled chain gets a dedicated fee-accumulation task that
		// drains the receipts the outbound fan-out produces after a
		// successful destination submit.
		// Outbound fan-out only targets EVM destinations. The HB→substrate
		// consensus path runs through the dedicated parachain-consensus task
		// spawned above; outbound messaging is currently an EVM-only flow
		// driven by the BEEFY consensus proofs pipeline.
		let destinations: BTreeMap<StateMachine, Arc<dyn IsmpProvider>> = config
			.chains
			.iter()
			.filter(|(sm, pc)| matches!(sm, StateMachine::Evm(_)) && pc.outbound_enabled())
			.filter_map(|(sm, _)| providers.get(sm).map(|p| (*sm, p.clone())))
			.collect();

		// Outbound pipeline. The initializer owns the spawn responsibility
		// for fee accumulation + outbound_claim + outbound::run; cli.rs
		// just hands it the inputs.
		messaging::outbound::initialize(
			messaging::outbound::OutboundInitParams {
				hyperbridge_config: config.hyperbridge.substrate.clone(),
				hyperbridge_provider: hyperbridge_provider.clone(),
				destinations,
				provider_clients: provider_clients.clone(),
				proof_source: proof_source.clone(),
				relayer_config: messaging_config.clone(),
				tx_payment: tx_payment.clone(),
				fees_disabled,
				consensus_hosts: consensus_hosts.clone(),
			},
			&task_manager,
		)
		.await?;

		// Fee withdrawal: one global task, periodic per
		// `relayer.withdrawal_frequency`. Queries each destination's unclaimed
		// balance on HB, submits a withdrawal request once the minimum
		// threshold is crossed. The withdrawal POST that comes back is
		// delivered by the relayer on the destination chain, so it requires
		// a signer there. Skip chains without one.
		{
			let hb_for_withdraw =
				SubstrateClient::<KeccakSubstrateChain>::new(config.hyperbridge.substrate.clone())
					.await?;
			let withdraw_clients: HashMap<StateMachine, Arc<dyn IsmpProvider>> = config
				.chains
				.iter()
				.filter(|(_, pc)| pc.outbound_enabled())
				.filter_map(|(sm, _)| providers.get(sm).map(|p| (*sm, p.clone())))
				.collect();
			let withdraw_cfg = messaging_config.clone();
			let withdraw_db = tx_payment.clone();
			let withdraw_proof_source = proof_source.clone();
			let name = format!("fee-withdraw-{}", hyperbridge_provider.name());
			let span = tracing::info_span!("fee_withdrawal", hb = %hyperbridge_provider.name());
			task_manager.spawn_essential_handle().spawn_blocking(
				Box::leak(Box::new(name)),
				"fees",
				async move {
					tracing::trace!(target: crate::LOG_TARGET, "task started");
					let res = messaging::fees::auto_withdraw(
						hb_for_withdraw,
						withdraw_clients,
						withdraw_cfg,
						withdraw_db,
						withdraw_proof_source,
					)
					.await;
					tracing::error!(target: crate::LOG_TARGET, ?res, "task terminated");
				}
				.instrument(span)
				.boxed(),
			);
		}

		// Liveness monitor — opt-in via `relayer.maximum_update_intervals`.
		// Watches each listed `(state_machine, max_interval)` for staleness on
		// both the inbound consensus side (HB's view of the chain) and the
		// outbound HB → substrate side (the chain's view of HB). When any
		// update goes past its interval the task returns Ok(()) and the
		// essential-task handle terminates the process so an external
		// supervisor can restart it.
		if let Some(intervals) = relayer.maximum_update_intervals.clone().filter(|v| !v.is_empty())
		{
			let monitor_hb = hyperbridge_provider.clone();
			let monitor_providers = providers.clone();
			let name = format!("monitor-{}", hyperbridge_provider.name());
			let span = tracing::info_span!(
				"monitor",
				hb = %hyperbridge_provider.name(),
				entries = intervals.len(),
			);
			task_manager.spawn_essential_handle().spawn_blocking(
				Box::leak(Box::new(name)),
				"monitor",
				async move {
					tracing::trace!(target: crate::LOG_TARGET, "task started");
					let res =
						crate::monitor::monitor_clients(monitor_hb, monitor_providers, intervals)
							.await;
					tracing::error!(target: crate::LOG_TARGET, ?res, "task terminated");
				}
				.instrument(span)
				.boxed(),
			);
			tracing::info!(target: crate::LOG_TARGET, "initialized liveness monitor task");
		}

		if metrics_enabled {
			let hb = hyperbridge_provider.clone();
			let chains = providers.clone();
			task_manager.spawn_handle().spawn(
				"consensus-metrics",
				"metrics",
				crate::monitor::record_consensus_metrics(hb, chains).boxed(),
			);
		}

		tracing::info!(
			target: crate::LOG_TARGET, chains = config.chains.len(),
			consensus_enabled = consensus_hosts.len(),
			fees = !fees_disabled,
			"relayer tasks initialized",
		);
		task_manager.future().await?;
		Ok(())
	}

	/// `log-consensus-state <STATE_MACHINE>` — one-shot: fetch and print the
	/// initial ConsensusState for the given chain hex-encoded.
	pub async fn log_consensus_state(
		&self,
		state_machine_str: String,
	) -> Result<(), anyhow::Error> {
		setup_logging()?;
		use std::str::FromStr;
		let state_machine = StateMachine::from_str(&state_machine_str)
			.map_err(|err| anyhow::anyhow!("invalid state machine '{state_machine_str}': {err}"))?;

		tracing::info!(target: crate::LOG_TARGET, %state_machine, "fetching consensus state");
		let config = HyperbridgeConfig::parse_conf(&self.config).await?;
		let consensus_hosts = create_client_map(config.consensus_chains()).await?;
		let host = consensus_hosts.get(&state_machine).ok_or_else(|| {
			anyhow::anyhow!(
				"no consensus host for {state_machine} — did you forget `[chains.{state_machine}.consensus]`?"
			)
		})?;

		let consensus_state = host.query_initial_consensus_state().await?.ok_or_else(|| {
			anyhow::anyhow!("{state_machine} has no queryable initial consensus state")
		})?;
		tracing::info!(
			target: crate::LOG_TARGET, %state_machine,
			"ConsensusState:\n0x{}",
			hex::encode(&consensus_state.consensus_state)
		);
		Ok(())
	}

	/// `withdraw` — one-shot: run a single pass of fee withdrawal across every
	/// configured destination, then exit. Uses the same logic as the periodic
	/// `auto_withdraw` loop (threshold gating, DB persistence, etc.).
	pub async fn withdraw_once(&self) -> Result<(), anyhow::Error> {
		let _ = setup_logging();
		tracing::info!(target: crate::LOG_TARGET, "one-shot withdrawal starting");
		let config = HyperbridgeConfig::parse_conf(&self.config).await?;
		let messaging_config: tesseract_primitives::config::RelayerConfig =
			config.relayer.clone().into();

		let tx_payment = Arc::new(
			TransactionPayment::initialize(&self.db)
				.await
				.context("Error initializing fee database")?,
		);
		let hyperbridge_substrate =
			SubstrateClient::<KeccakSubstrateChain>::new(config.hyperbridge.substrate.clone())
				.await?;
		let hyperbridge_provider: Arc<dyn IsmpProvider> = Arc::new(hyperbridge_substrate.clone());
		let proof_source: Arc<dyn ConsensusProofSource> =
			Arc::new(OffchainProofSource::new(hyperbridge_substrate.rpc_client.clone()));

		// Build one messaging client per configured chain so `withdraw_once`
		// can deliver withdrawal receipts back to each destination.
		let mut providers: HashMap<StateMachine, Arc<dyn IsmpProvider>> = HashMap::new();
		for (sm, pc) in &config.chains {
			let provider = pc
				.messaging
				.clone()
				.into_client(hyperbridge_provider.clone())
				.await
				.with_context(|| format!("failed to build messaging client for {sm}"))?;
			providers.insert(*sm, provider);
		}

		messaging::fees::withdraw_once(
			&hyperbridge_substrate,
			&providers,
			&messaging_config,
			&tx_payment,
			&proof_source,
		)
		.await;
		tracing::info!(target: crate::LOG_TARGET, "one-shot withdrawal complete");
		Ok(())
	}
}
