//! Prometheus metrics, and the health check that reads the same progress. Both are served on
//! `--metrics-listen` (`INDEXER_METRICS_LISTEN`), with rindexer's own `rindexer_*` metrics.

use std::{
	collections::BTreeMap,
	net::SocketAddr,
	sync::{Arc, LazyLock, Mutex},
	time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use anyhow::Context;
use axum::{http::StatusCode, response::IntoResponse, routing::get, Json, Router};
use prometheus::{
	register_gauge_vec, register_int_counter_vec, register_int_gauge_vec, Encoder, GaugeVec,
	IntCounterVec, IntGaugeVec, TextEncoder,
};
use serde_json::{json, Value};

static LAST_SYNCED_BLOCK: LazyLock<IntGaugeVec> = LazyLock::new(|| {
	register_int_gauge_vec!(
		"omniplex_last_synced_block",
		"The block every log up to which is indexed",
		&["chain"]
	)
	.expect("registers once")
});

static CHAIN_TIP_BLOCK: LazyLock<IntGaugeVec> = LazyLock::new(|| {
	register_int_gauge_vec!("omniplex_chain_tip_block", "The chain's head block", &["chain"])
		.expect("registers once")
});

static LAG_BLOCKS: LazyLock<IntGaugeVec> = LazyLock::new(|| {
	register_int_gauge_vec!(
		"omniplex_lag_blocks",
		"Blocks past the last synced block that the indexer could already have indexed: the \
		 tip less the reorg-safe distance, less the last synced block",
		&["chain"]
	)
	.expect("registers once")
});

static LAST_ADVANCED: LazyLock<GaugeVec> = LazyLock::new(|| {
	register_gauge_vec!(
		"omniplex_last_synced_block_advanced_timestamp_seconds",
		"When the last synced block last moved, or the process first read it, in Unix seconds",
		&["chain"]
	)
	.expect("registers once")
});

static CHAIN_HEALTHY: LazyLock<IntGaugeVec> = LazyLock::new(|| {
	register_int_gauge_vec!(
		"omniplex_chain_healthy",
		"1 while the chain passes the health check, else 0",
		&["chain"]
	)
	.expect("registers once")
});

static EVENTS_PROCESSED: LazyLock<IntCounterVec> = LazyLock::new(|| {
	register_int_counter_vec!(
		"omniplex_events_processed_total",
		"Logs handled and committed",
		&["chain"]
	)
	.expect("registers once")
});

static BATCH_FAILURES: LazyLock<IntCounterVec> = LazyLock::new(|| {
	register_int_counter_vec!(
		"omniplex_batch_failures_total",
		"Batches that failed and that rindexer retries",
		&["chain"]
	)
	.expect("registers once")
});

static RPC_REQUESTS: LazyLock<IntCounterVec> = LazyLock::new(|| {
	register_int_counter_vec!(
		"omniplex_rpc_requests_total",
		"Requests sent to an RPC, each attempt counted",
		&["chain", "host", "method"]
	)
	.expect("registers once")
});

static RPC_ERRORS: LazyLock<IntCounterVec> = LazyLock::new(|| {
	register_int_counter_vec!(
		"omniplex_rpc_errors_total",
		"Requests an RPC didn't serve: no answer, an HTTP error, or an error answer other than \
		 the call's own failure, such as a revert",
		&["chain", "host", "method"]
	)
	.expect("registers once")
});

static RPC_RETRIES: LazyLock<IntCounterVec> = LazyLock::new(|| {
	register_int_counter_vec!(
		"omniplex_rpc_retries_total",
		"Failed requests that were sent again, to the same RPC or the next, by the host that \
		 failed",
		&["chain", "host", "method"]
	)
	.expect("registers once")
});

/** Counts `count` logs a chain committed. */
pub fn events_processed(chain: &str, count: u64) {
	if count > 0 {
		EVENTS_PROCESSED.with_label_values(&[chain]).inc_by(count);
	}
}

/** Counts a failed batch of `chain`. */
pub fn batch_failed(chain: &str) {
	BATCH_FAILURES.with_label_values(&[chain]).inc();
}

/** The host, and port if any, of an RPC URL: never its path, query or credentials, which can
 * hold an API key. */
pub fn host(url: &str) -> String {
	match reqwest::Url::parse(url) {
		Ok(url) => match (url.host_str(), url.port()) {
			(Some(host), Some(port)) => format!("{host}:{port}"),
			(Some(host), None) => host.to_string(),
			(None, _) => "unknown".into(),
		},
		Err(_) => "unknown".into(),
	}
}

/** The labels of a chain's RPC metrics, by the position of the URL a request went to. */
#[derive(Debug, Clone, Default)]
pub struct RpcLabels {
	chain: Arc<str>,
	hosts: Arc<Vec<String>>,
}

impl RpcLabels {
	pub fn new(chain: &str, urls: &[impl AsRef<str>]) -> Self {
		let hosts = urls.iter().map(|url| host(url.as_ref())).collect();
		Self { chain: chain.into(), hosts: Arc::new(hosts) }
	}

	/** The chain the labels are for. */
	pub fn chain(&self) -> &str {
		&self.chain
	}

	fn values<'a>(&'a self, rpc: usize, method: &'a str) -> [&'a str; 3] {
		[&self.chain, self.hosts.get(rpc).map_or("unknown", String::as_str), method]
	}

	/** An attempt sent to the chain's `rpc`th URL. */
	pub fn request(&self, rpc: usize, method: &str) {
		RPC_REQUESTS.with_label_values(&self.values(rpc, method)).inc();
	}

	/** An attempt the `rpc`th URL didn't serve. */
	pub fn error(&self, rpc: usize, method: &str) {
		RPC_ERRORS.with_label_values(&self.values(rpc, method)).inc();
	}

	/** A failed attempt at the `rpc`th URL that is sent again. */
	pub fn retry(&self, rpc: usize, method: &str) {
		RPC_RETRIES.with_label_values(&self.values(rpc, method)).inc();
	}
}

/**
 * Whether each chain is indexing. A chain is unhealthy when its last synced block hasn't moved
 * for `stall_after` although the tip moved past it in that time, or when no tip has been read
 * for `stall_after`. A quiet chain, whose tip doesn't move, stays healthy however long it is
 * quiet, and so does a chain the indexer keeps up with, however far behind it is.
 */
pub struct Health {
	stall_after: Duration,
	started: Instant,
	chains: Mutex<BTreeMap<String, Progress>>,
}

/** What the health check has seen of one chain. */
#[derive(Debug, Clone, Default)]
struct Progress {
	synced: Option<u64>,
	/** When `synced` last moved. */
	advanced_at: Option<Instant>,
	/** The tip less the reorg-safe distance, at the last tip read that answered. */
	target: Option<u64>,
	/** When `target` last moved. */
	target_moved_at: Option<Instant>,
	tip_read_at: Option<Instant>,
}

/** One chain's health. */
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChainHealth {
	pub healthy: bool,
	/** Why the chain is unhealthy. */
	pub problem: Option<&'static str>,
	pub synced: Option<u64>,
	pub target: Option<u64>,
	pub since_advanced: Duration,
	pub since_tip_read: Option<Duration>,
}

impl Health {
	/** Health checks of `chains`, which count as advanced when the check starts. */
	pub fn new(chains: impl IntoIterator<Item = String>, stall_after: Duration) -> Self {
		let chains: BTreeMap<_, _> =
			chains.into_iter().map(|chain| (chain, Progress::default())).collect();
		// Counters start at 0, so a rate over them has a value before the first event.
		for chain in chains.keys() {
			EVENTS_PROCESSED.with_label_values(&[chain]);
			BATCH_FAILURES.with_label_values(&[chain]);
		}
		Self { stall_after, started: Instant::now(), chains: Mutex::new(chains) }
	}

	/**
	 * Records the chain's last synced block, and its tip less the reorg-safe distance when the
	 * tip could be read. Updates the chain's metrics.
	 */
	pub fn observe(
		&self,
		chain: &str,
		synced: Option<u64>,
		tip: Option<u64>,
		reorg_safe_distance: u64,
	) {
		self.observe_at(chain, synced, tip, reorg_safe_distance, Instant::now());
	}

	fn observe_at(
		&self,
		chain: &str,
		synced: Option<u64>,
		tip: Option<u64>,
		reorg_safe_distance: u64,
		now: Instant,
	) {
		let health = {
			let mut chains = self.chains.lock().expect("never poisoned");
			let progress = chains.entry(chain.to_string()).or_default();
			if synced.is_some_and(|synced| progress.synced.is_none_or(|was| synced > was)) {
				progress.synced = synced;
				progress.advanced_at = Some(now);
				let unix = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
				LAST_ADVANCED.with_label_values(&[chain]).set(unix.as_secs_f64());
			}
			if let Some(tip) = tip {
				let target = tip.saturating_sub(reorg_safe_distance);
				if progress.target.is_none_or(|was| target > was) {
					progress.target_moved_at = Some(now);
				}
				progress.target = Some(target);
				progress.tip_read_at = Some(now);
				CHAIN_TIP_BLOCK.with_label_values(&[chain]).set(tip as i64);
			}
			self.judge(progress, now)
		};
		if let Some(synced) = health.synced {
			LAST_SYNCED_BLOCK.with_label_values(&[chain]).set(synced as i64);
		}
		if let Some(target) = health.target {
			let lag = target.saturating_sub(health.synced.unwrap_or_default());
			LAG_BLOCKS.with_label_values(&[chain]).set(lag as i64);
		}
		CHAIN_HEALTHY.with_label_values(&[chain]).set(health.healthy as i64);
	}

	fn judge(&self, progress: &Progress, now: Instant) -> ChainHealth {
		let advanced_at = progress.advanced_at.unwrap_or(self.started);
		let since_advanced = now.saturating_duration_since(advanced_at);
		let since_tip_read = progress.tip_read_at.map(|at| now.saturating_duration_since(at));
		let behind = progress.target.is_some_and(|target| match progress.synced {
			Some(synced) => target > synced,
			None => true,
		});
		let tip_moved_since = progress.target_moved_at.is_some_and(|moved| moved > advanced_at);
		let problem = if since_advanced >= self.stall_after && behind && tip_moved_since {
			Some("the last synced block hasn't moved while the tip did")
		} else if since_tip_read.unwrap_or(now.saturating_duration_since(self.started)) >=
			self.stall_after
		{
			Some("no RPC has answered for the tip")
		} else {
			None
		};
		ChainHealth {
			healthy: problem.is_none(),
			problem,
			synced: progress.synced,
			target: progress.target,
			since_advanced,
			since_tip_read,
		}
	}

	/** The chain's health now. */
	pub fn chain(&self, chain: &str) -> ChainHealth {
		let chains = self.chains.lock().expect("never poisoned");
		self.judge(&chains.get(chain).cloned().unwrap_or_default(), Instant::now())
	}

	/** Every chain's health, and whether all are healthy. */
	pub fn report(&self) -> (bool, Value) {
		let now = Instant::now();
		let chains = self.chains.lock().expect("never poisoned");
		let mut healthy = true;
		let mut report = serde_json::Map::new();
		for (chain, progress) in chains.iter() {
			let health = self.judge(progress, now);
			healthy &= health.healthy;
			report.insert(
				chain.clone(),
				json!({
					"healthy": health.healthy,
					"problem": health.problem,
					"lastSyncedBlock": health.synced,
					"targetBlock": health.target,
					"secondsSinceAdvanced": health.since_advanced.as_secs(),
					"secondsSinceTipRead": health.since_tip_read.map(|d| d.as_secs()),
				}),
			);
		}
		(healthy, json!({ "healthy": healthy, "chains": report }))
	}
}

/**
 * Binds `listen` and serves `/metrics`, every registered metric including rindexer's, and
 * `/health`: 200 while every chain of `health` is healthy, else 503, with each chain's
 * progress. Fails when the address is taken, as by another process on the same host.
 */
pub async fn serve(listen: SocketAddr, health: Arc<Health>) -> anyhow::Result<()> {
	let listener = tokio::net::TcpListener::bind(listen).await.with_context(|| {
		format!(
			"serving metrics on {listen}. Give each process on a host its own \
			 INDEXER_METRICS_LISTEN, or set it to off"
		)
	})?;
	let app = Router::new().route("/metrics", get(metrics)).route(
		"/health",
		get(move || {
			let health = health.clone();
			async move {
				let (healthy, report) = health.report();
				let status = if healthy { StatusCode::OK } else { StatusCode::SERVICE_UNAVAILABLE };
				(status, Json(report))
			}
		}),
	);
	tracing::info!(%listen, "serving /metrics and /health");
	tokio::spawn(async move {
		if let Err(err) = axum::serve(listener, app).await {
			tracing::error!("the metrics server stopped: {err}");
		}
	});
	Ok(())
}

async fn metrics() -> impl IntoResponse {
	let mut body = vec![];
	match TextEncoder::new().encode(&prometheus::gather(), &mut body) {
		Ok(()) => (StatusCode::OK, [("content-type", "text/plain; version=0.0.4")], body),
		Err(err) => (
			StatusCode::INTERNAL_SERVER_ERROR,
			[("content-type", "text/plain")],
			err.to_string().into_bytes(),
		),
	}
}

/** `--metrics-listen`: an address, or `off`. */
pub fn parse_listen(value: &str) -> Result<Option<SocketAddr>, String> {
	match value.trim() {
		"" | "off" => Ok(None),
		address => address.parse().map(Some).map_err(|e| format!("{address}: {e}")),
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	const MINUTE: Duration = Duration::from_secs(60);

	#[test]
	fn hosts_leave_out_paths_and_credentials() {
		assert_eq!(
			host("https://bnb-testnet.g.alchemy.com/v2/secret"),
			"bnb-testnet.g.alchemy.com"
		);
		assert_eq!(host("http://user:pass@node:9944/?key=1"), "node:9944");
		assert_eq!(host("not a url"), "unknown");
	}

	#[test]
	fn a_quiet_chain_stays_healthy() {
		let health = Health::new(["quiet".to_string()], 10 * MINUTE);
		let start = health.started;
		health.observe_at("quiet", Some(100), Some(100), 0, start);
		// Hours later the tip still hasn't moved, so neither has the synced block.
		for hours in 1..=5 {
			let now = start + hours * 60 * MINUTE;
			health.observe_at("quiet", Some(100), Some(100), 0, now);
			assert!(health.judge(&health.chains.lock().unwrap()["quiet"], now).healthy);
		}
	}

	#[test]
	fn a_chain_is_stalled_when_the_tip_moves_and_it_does_not() {
		let health = Health::new(["stuck".to_string()], 10 * MINUTE);
		let start = health.started;
		health.observe_at("stuck", Some(100), Some(104), 4, start);
		let judge = |now| health.judge(&health.chains.lock().unwrap()["stuck"], now);
		// The tip moves on and the synced block doesn't, but not yet for long.
		health.observe_at("stuck", Some(100), Some(110), 4, start + 5 * MINUTE);
		assert!(judge(start + 5 * MINUTE).healthy);
		health.observe_at("stuck", Some(100), Some(130), 4, start + 11 * MINUTE);
		let stalled = judge(start + 11 * MINUTE);
		assert!(!stalled.healthy);
		assert_eq!(stalled.problem, Some("the last synced block hasn't moved while the tip did"));
		// It catches up, and is healthy again.
		health.observe_at("stuck", Some(126), Some(130), 4, start + 12 * MINUTE);
		assert!(judge(start + 12 * MINUTE).healthy);
	}

	#[test]
	fn a_chain_far_behind_but_advancing_is_healthy() {
		let health = Health::new(["backfill".to_string()], 10 * MINUTE);
		let start = health.started;
		for minute in 0..60u32 {
			let now = start + minute * MINUTE;
			health.observe_at("backfill", Some(1_000 * minute as u64), Some(10_000_000), 0, now);
			assert!(health.judge(&health.chains.lock().unwrap()["backfill"], now).healthy);
		}
	}

	#[test]
	fn a_chain_whose_tip_cannot_be_read_is_unhealthy() {
		let health = Health::new(["dark".to_string()], 10 * MINUTE);
		let start = health.started;
		health.observe_at("dark", Some(100), Some(100), 0, start);
		health.observe_at("dark", Some(100), None, 0, start + 11 * MINUTE);
		let dark = health.judge(&health.chains.lock().unwrap()["dark"], start + 11 * MINUTE);
		assert_eq!(dark.problem, Some("no RPC has answered for the tip"));
		// Never read at all counts from the start.
		let never = Health::new(["new".to_string()], 10 * MINUTE);
		assert!(never.chain("new").healthy);
		let later = never.started + 11 * MINUTE;
		assert!(!never.judge(&Progress::default(), later).healthy);
	}

	#[test]
	fn the_listen_address_can_be_turned_off() {
		assert_eq!(parse_listen("off"), Ok(None));
		assert_eq!(parse_listen(""), Ok(None));
		assert_eq!(parse_listen("0.0.0.0:8080"), Ok(Some("0.0.0.0:8080".parse().unwrap())));
		assert!(parse_listen("8080").is_err());
	}
}
