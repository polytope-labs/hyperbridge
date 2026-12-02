//! Prometheus metrics, and the health check that reads the same progress. Both are served on
//! `--metrics-listen` (`INDEXER_METRICS_LISTEN`), with rindexer's own `rindexer_*` metrics.

use std::{
	collections::{BTreeMap, HashMap},
	net::SocketAddr,
	sync::{Arc, LazyLock, Mutex, OnceLock},
	time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use anyhow::Context;
use axum::{http::StatusCode, response::IntoResponse, routing::get, Json, Router};
use hyper_util::{
	rt::{TokioIo, TokioTimer},
	service::TowerToHyperService,
};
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

static LAST_COMMITTED_BLOCK: LazyLock<IntGaugeVec> = LazyLock::new(|| {
	register_int_gauge_vec!(
		"omniplex_last_committed_block",
		"The last block whose logs were committed. It moves within a batch, which rindexer's \
		 synced block only passes once the whole batch is done",
		&["chain"]
	)
	.expect("registers once")
});

/** When each chain last committed a block's logs, which counts as progress for the health
 * check. Batches run in `registry::process_batch`, which has no handle on the health check. */
static COMMITTED: LazyLock<Mutex<HashMap<String, Instant>>> = LazyLock::new(Default::default);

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

/** Records that `chain` committed the logs of `block`. */
pub fn block_committed(chain: &str, block: u64) {
	LAST_COMMITTED_BLOCK.with_label_values(&[chain]).set(block as i64);
	record_commit(chain, Instant::now());
}

fn record_commit(chain: &str, at: Instant) {
	COMMITTED.lock().expect("never poisoned").insert(chain.to_string(), at);
}

fn committed_at(chain: &str) -> Option<Instant> {
	COMMITTED.lock().expect("never poisoned").get(chain).copied()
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
 * Whether each chain is indexing. A chain is unhealthy when it hasn't advanced for
 * `stall_after` although the tip moved past it in that time, or when no tip has been read for
 * `stall_after`. It advances when its last synced block moves or it commits a block's logs, so
 * a long batch counts. A quiet chain, whose tip doesn't move, stays healthy however long it is
 * quiet, and so does a chain the indexer keeps up with, however far behind it is.
 *
 * The clock starts once indexing does ([`Health::start`]). Until then every chain is healthy
 * and `starting`, so slow migrations or an RPC the start waits for can't fail a liveness probe.
 */
pub struct Health {
	stall_after: Duration,
	started: OnceLock<Instant>,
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
	/** Indexing hasn't started, so nothing is judged yet. */
	pub starting: bool,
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
		Self { stall_after, started: OnceLock::new(), chains: Mutex::new(chains) }
	}

	/** Starts the clock: from now on a chain that doesn't advance can fail the check. */
	pub fn start(&self) {
		self.started.get_or_init(Instant::now);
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
			self.judge(chain, progress, now)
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

	fn judge(&self, chain: &str, progress: &Progress, now: Instant) -> ChainHealth {
		let Some(&started) = self.started.get() else {
			return ChainHealth {
				healthy: true,
				starting: true,
				problem: None,
				synced: progress.synced,
				target: progress.target,
				since_advanced: Duration::ZERO,
				since_tip_read: None,
			};
		};
		let committed = committed_at(chain).filter(|at| *at > started);
		let advanced_at = progress.advanced_at.unwrap_or(started).max(committed.unwrap_or(started));
		let since_advanced = now.saturating_duration_since(advanced_at);
		let since_tip_read = progress.tip_read_at.map(|at| now.saturating_duration_since(at));
		let behind = progress.target.is_some_and(|target| match progress.synced {
			Some(synced) => target > synced,
			None => true,
		});
		let tip_moved_since = progress.target_moved_at.is_some_and(|moved| moved > advanced_at);
		let problem = if since_advanced >= self.stall_after && behind && tip_moved_since {
			Some("the last synced block hasn't moved while the tip did")
		} else if since_tip_read.unwrap_or(now.saturating_duration_since(started)) >=
			self.stall_after
		{
			Some("no RPC has answered for the tip")
		} else {
			None
		};
		ChainHealth {
			healthy: problem.is_none(),
			starting: false,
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
		self.judge(chain, &chains.get(chain).cloned().unwrap_or_default(), Instant::now())
	}

	/** Every chain's health, and whether all are healthy. */
	pub fn report(&self) -> (bool, Value) {
		let now = Instant::now();
		let chains = self.chains.lock().expect("never poisoned");
		let mut healthy = true;
		let mut report = serde_json::Map::new();
		let mut starting = false;
		for (chain, progress) in chains.iter() {
			let health = self.judge(chain, progress, now);
			healthy &= health.healthy;
			starting |= health.starting;
			report.insert(
				chain.clone(),
				json!({
					"healthy": health.healthy,
					"starting": health.starting,
					"problem": health.problem,
					"lastSyncedBlock": health.synced,
					"targetBlock": health.target,
					"secondsSinceAdvanced": health.since_advanced.as_secs(),
					"secondsSinceTipRead": health.since_tip_read.map(|d| d.as_secs()),
				}),
			);
		}
		(healthy, json!({ "healthy": healthy, "starting": starting, "chains": report }))
	}
}

/** Connections served at once. A scraper and a probe need a few; past this, a new connection
 * is closed at once, so clients can't hold the sockets the indexer's RPC and database
 * connections need. */
const MAX_CONNECTIONS: usize = 32;
/** How long a client has to send a request's headers. */
const HEADER_READ_TIMEOUT: Duration = Duration::from_secs(5);
/** How long a connection stays open, idle or not. */
const CONNECTION_TIMEOUT: Duration = Duration::from_secs(30);

/**
 * Binds `listen` and serves `/metrics`, every registered metric including rindexer's, and
 * `/health`: 200 while every chain of `health` is healthy, else 503, with each chain's
 * progress. Returns the bound address. Fails when the address is taken, as by another process
 * on the same host. At most [`MAX_CONNECTIONS`] are served at once, and none for longer than
 * [`CONNECTION_TIMEOUT`].
 */
pub async fn serve(listen: SocketAddr, health: Arc<Health>) -> anyhow::Result<SocketAddr> {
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
	let bound = listener.local_addr()?;
	tracing::info!(listen = %bound, "serving /metrics and /health");
	let slots = Arc::new(tokio::sync::Semaphore::new(MAX_CONNECTIONS));
	tokio::spawn(async move {
		loop {
			let stream = match listener.accept().await {
				Ok((stream, _)) => stream,
				// Such as running out of file descriptors: wait rather than spin.
				Err(err) => {
					tracing::warn!("accepting a metrics connection failed: {err}");
					tokio::time::sleep(Duration::from_millis(100)).await;
					continue;
				},
			};
			let Ok(slot) = slots.clone().try_acquire_owned() else { continue };
			let service = TowerToHyperService::new(app.clone());
			tokio::spawn(async move {
				let _slot = slot;
				let mut http = hyper::server::conn::http1::Builder::new();
				http.timer(TokioTimer::new()).header_read_timeout(HEADER_READ_TIMEOUT);
				let connection = http.serve_connection(TokioIo::new(stream), service);
				let _ = tokio::time::timeout(CONNECTION_TIMEOUT, connection).await;
			});
		}
	});
	Ok(bound)
}

/**
 * A port that can't be listened on while the process runs: bound without `SO_REUSEADDR` and
 * never listening, so binding it again fails and connecting to it is refused. rindexer always
 * starts a health server of its own on the manifest's `health_port`, on every interface and
 * without timeouts; given this port, it fails to bind and serves nothing.
 */
pub fn reserve_port() -> anyhow::Result<u16> {
	let socket = tokio::net::TcpSocket::new_v4()?;
	socket.bind(SocketAddr::from(([0, 0, 0, 0], 0)))?;
	let port = socket.local_addr()?.port();
	// Held for the life of the process.
	std::mem::forget(socket);
	Ok(port)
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

	/** A started health check of `chain`, and when it started. */
	fn started(chain: &str) -> (Health, Instant) {
		let health = Health::new([chain.to_string()], 10 * MINUTE);
		health.start();
		let start = *health.started.get().unwrap();
		(health, start)
	}

	fn judge(health: &Health, chain: &str, now: Instant) -> ChainHealth {
		health.judge(chain, &health.chains.lock().unwrap()[chain], now)
	}

	#[test]
	fn a_quiet_chain_stays_healthy() {
		let (health, start) = started("quiet");
		health.observe_at("quiet", Some(100), Some(100), 0, start);
		// Hours later the tip still hasn't moved, so neither has the synced block.
		for hours in 1..=5 {
			let now = start + hours * 60 * MINUTE;
			health.observe_at("quiet", Some(100), Some(100), 0, now);
			assert!(judge(&health, "quiet", now).healthy);
		}
	}

	#[test]
	fn a_chain_is_stalled_when_the_tip_moves_and_it_does_not() {
		let (health, start) = started("stuck");
		health.observe_at("stuck", Some(100), Some(104), 4, start);
		// The tip moves on and the synced block doesn't, but not yet for long.
		health.observe_at("stuck", Some(100), Some(110), 4, start + 5 * MINUTE);
		assert!(judge(&health, "stuck", start + 5 * MINUTE).healthy);
		health.observe_at("stuck", Some(100), Some(130), 4, start + 11 * MINUTE);
		let stalled = judge(&health, "stuck", start + 11 * MINUTE);
		assert!(!stalled.healthy);
		assert_eq!(stalled.problem, Some("the last synced block hasn't moved while the tip did"));
		// It catches up, and is healthy again.
		health.observe_at("stuck", Some(126), Some(130), 4, start + 12 * MINUTE);
		assert!(judge(&health, "stuck", start + 12 * MINUTE).healthy);
	}

	#[test]
	fn a_chain_far_behind_but_advancing_is_healthy() {
		let (health, start) = started("backfill");
		for minute in 0..60u32 {
			let now = start + minute * MINUTE;
			health.observe_at("backfill", Some(1_000 * minute as u64), Some(10_000_000), 0, now);
			assert!(judge(&health, "backfill", now).healthy);
		}
	}

	/** rindexer moves its synced block only once a batch is done, so a backfill batch longer
	 * than the stall limit advances by the blocks it commits. */
	#[test]
	fn a_long_batch_advances_by_the_blocks_it_commits() {
		let chain = "long-batch";
		let (health, start) = started(chain);
		health.observe_at(chain, Some(100), Some(10_000), 0, start);
		health.observe_at(chain, Some(100), Some(10_050), 0, start + 5 * MINUTE);
		record_commit(chain, start + 10 * MINUTE);
		health.observe_at(chain, Some(100), Some(10_100), 0, start + 14 * MINUTE);
		assert!(judge(&health, chain, start + 14 * MINUTE).healthy);
		// No commit since, and the tip moved on: stalled.
		health.observe_at(chain, Some(100), Some(10_200), 0, start + 21 * MINUTE);
		assert!(!judge(&health, chain, start + 21 * MINUTE).healthy);
	}

	#[test]
	fn a_chain_whose_tip_cannot_be_read_is_unhealthy() {
		let (health, start) = started("dark");
		health.observe_at("dark", Some(100), Some(100), 0, start);
		health.observe_at("dark", Some(100), None, 0, start + 11 * MINUTE);
		let dark = judge(&health, "dark", start + 11 * MINUTE);
		assert_eq!(dark.problem, Some("no RPC has answered for the tip"));
		// Never read at all counts from the start.
		let (never, start) = started("new");
		assert!(never.chain("new").healthy);
		assert!(!never.judge("new", &Progress::default(), start + 11 * MINUTE).healthy);
	}

	/** Migrations, or an RPC the start waits for, can take longer than the stall limit. */
	#[test]
	fn a_process_still_starting_is_healthy() {
		let health = Health::new(["slow-start".to_string()], 10 * MINUTE);
		let later = Instant::now() + 60 * MINUTE;
		let starting = health.judge("slow-start", &Progress::default(), later);
		assert!(starting.healthy && starting.starting, "{starting:?}");
		let (healthy, report) = health.report();
		assert!(healthy && report["starting"] == true, "{report}");
		health.start();
		assert!(!health.chain("slow-start").starting);
	}

	async fn read_all(stream: &mut tokio::net::TcpStream) -> String {
		use tokio::io::AsyncReadExt;
		let mut answer = vec![];
		let _ =
			tokio::time::timeout(Duration::from_secs(15), stream.read_to_end(&mut answer)).await;
		String::from_utf8_lossy(&answer).into_owned()
	}

	#[tokio::test]
	async fn the_server_answers_and_drops_slow_or_excess_clients() {
		use tokio::{io::AsyncWriteExt, net::TcpStream};
		let health = Arc::new(Health::new(["served".to_string()], 10 * MINUTE));
		let address = serve("127.0.0.1:0".parse().unwrap(), health).await.unwrap();

		let mut client = TcpStream::connect(address).await.unwrap();
		client.write_all(b"GET /health HTTP/1.0\r\n\r\n").await.unwrap();
		let answer = read_all(&mut client).await;
		assert!(answer.starts_with("HTTP/1.0 200"), "{answer}");
		assert!(answer.contains(r#""starting":true"#), "{answer}");

		// A client that never finishes its headers is cut off.
		let mut slow = TcpStream::connect(address).await.unwrap();
		slow.write_all(b"GET /metrics HTTP/1.1\r\nHost: x\r\n").await.unwrap();
		let began = Instant::now();
		read_all(&mut slow).await;
		let waited = began.elapsed();
		assert!(waited >= HEADER_READ_TIMEOUT && waited < CONNECTION_TIMEOUT, "{waited:?}");

		// Past the limit, a connection is closed at once.
		let mut idle = vec![];
		for _ in 0..MAX_CONNECTIONS {
			idle.push(TcpStream::connect(address).await.unwrap());
		}
		tokio::time::sleep(Duration::from_millis(200)).await;
		let mut excess = TcpStream::connect(address).await.unwrap();
		let began = Instant::now();
		assert_eq!(read_all(&mut excess).await, "");
		assert!(began.elapsed() < HEADER_READ_TIMEOUT, "{:?}", began.elapsed());
	}

	#[test]
	fn a_reserved_port_cannot_be_served_on() {
		let port = reserve_port().unwrap();
		let taken = std::net::TcpListener::bind(("0.0.0.0", port)).unwrap_err();
		assert_eq!(taken.kind(), std::io::ErrorKind::AddrInUse);
		assert!(std::net::TcpStream::connect(("127.0.0.1", port)).is_err());
	}

	#[test]
	fn the_listen_address_can_be_turned_off() {
		assert_eq!(parse_listen("off"), Ok(None));
		assert_eq!(parse_listen(""), Ok(None));
		assert_eq!(parse_listen("0.0.0.0:8080"), Ok(Some("0.0.0.0:8080".parse().unwrap())));
		assert!(parse_listen("8080").is_err());
	}
}
