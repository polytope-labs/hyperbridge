//! A batch commits block by block. Set `INDEXER_TEST_DATABASE_URL` to run.

// Only `database` is used here.
#[allow(dead_code)]
mod common;

use std::{
	collections::{BTreeMap, HashMap},
	sync::{
		atomic::{AtomicU64, AtomicUsize, Ordering},
		Arc, Mutex,
	},
	time::Duration,
};

use alloy::{
	primitives::{Address, Bytes, LogData, B256, U256, U64},
	providers::{Provider, ProviderBuilder},
	sol,
	sol_types::SolEvent,
};
use async_trait::async_trait;
use omniplex::{
	chains::Chain,
	config::{ChainConfig, ChainKind, Config, Contracts, Environment},
	errors::Retry,
	handlers::{abi::IntentGatewayV3, ismp::non_critical},
	metrics::Health,
	registry::{
		finish_upkeep, process_batch, BlockContext, BlockHook, ChainRoutes, EventContext,
		EventHandler, Source, Subscription,
	},
	services::prices::Orderbook,
	Indexer,
};
use rindexer::{
	event::callback_registry::{EventResult, LogFoundInRequest, TxInformation},
	PostgresClient,
};

sol! {
	event Ping();
}

const HOST: Address = Address::repeat_byte(0x11);
const GATEWAY: Address = Address::repeat_byte(0x22);

/** Records the logs it handles, and fails the first log of `fail_at` while it is set. */
#[derive(Clone, Default)]
struct Recorder {
	handled: Arc<Mutex<Vec<(u64, u64)>>>,
	fail_at: Arc<AtomicU64>,
}

#[async_trait]
impl EventHandler for Recorder {
	type Event = Ping;

	async fn handle(&self, ctx: &EventContext<'_>, _: Ping) -> anyhow::Result<()> {
		let position = (ctx.log.block_number, ctx.log.log_index);
		self.handled.lock().unwrap().push(position);
		if self.fail_at.load(Ordering::SeqCst) == ctx.log.block_number {
			return Err(Retry("the RPC failed".into()).into());
		}
		Ok(())
	}
}

/** Counts its runs, and keeps the blocks of the last. */
#[derive(Clone, Default)]
struct Counter {
	runs: Arc<AtomicUsize>,
	block: Arc<AtomicU64>,
	previous_block: Arc<Mutex<Option<u64>>>,
}

#[async_trait]
impl BlockHook for Counter {
	fn applies_to(&self, _: &ChainConfig) -> bool {
		true
	}

	async fn after_batch(&self, ctx: &BlockContext<'_>) -> anyhow::Result<()> {
		self.runs.fetch_add(1, Ordering::SeqCst);
		self.block.store(ctx.block_number, Ordering::SeqCst);
		*self.previous_block.lock().unwrap() = ctx.previous_block;
		Ok(())
	}
}

/** A hook that writes a row, then fails for good. */
struct BrokenHook;

#[async_trait]
impl BlockHook for BrokenHook {
	fn applies_to(&self, _: &ChainConfig) -> bool {
		true
	}

	async fn after_batch(&self, ctx: &BlockContext<'_>) -> anyhow::Result<()> {
		ctx.db
			.execute(
				"INSERT INTO public.batch_writes (network, block, note) VALUES ($1, $2, 'hook')",
				&[&ctx.chain.name, &(ctx.block_number as i64)],
			)
			.await?;
		anyhow::bail!("this hook can never apply")
	}
}

/** A log of `block`, from a fetch of `range`. */
fn result(network: &str, range: (u64, u64), block: u64, log_index: u64) -> EventResult {
	let mut log = alloy::rpc::types::Log::default();
	log.inner = alloy::primitives::Log {
		address: HOST,
		data: LogData::new_unchecked(vec![Ping::SIGNATURE_HASH], Bytes::new()),
	};
	EventResult {
		log,
		decoded_data: Arc::new(()),
		tx_information: TxInformation {
			chain_id: 1,
			network: network.to_string(),
			address: HOST,
			block_hash: B256::repeat_byte(block as u8),
			block_number: block,
			block_timestamp: Some(U256::from(1_750_000_000 + block)),
			transaction_hash: B256::repeat_byte(0xaa),
			log_index: U256::from(log_index),
			transaction_index: 0,
		},
		found_in_request: LogFoundInRequest {
			from_block: U64::from(range.0),
			to_block: U64::from(range.1),
		},
	}
}

/** An indexer of one EVM chain named `network`, on `INDEXER_TEST_DATABASE_URL`. */
async fn test_indexer(network: &str) -> (Indexer, ChainConfig) {
	// As in `main`: rindexer connects to `DATABASE_URL`, over rustls.
	let _ = rustls::crypto::ring::default_provider().install_default();
	std::env::set_var("DATABASE_URL", std::env::var("INDEXER_TEST_DATABASE_URL").unwrap());
	let chain_config = ChainConfig {
		kind: ChainKind::Evm,
		handlers: Default::default(),
		chain_id: 1,
		state_machine_id: "EVM-1".into(),
		start_block: 0,
		reorg_safe_distance: 0,
		max_block_range: None,
		head_poll_interval_ms: None,
		op_stack: false,
		contracts: Contracts {
			ethereum_host: Some(HOST),
			intent_gateway_v3: Some(GATEWAY),
			..Default::default()
		},
		end_block: None,
	};
	let chain = Chain {
		name: network.to_string(),
		config: chain_config.clone(),
		rpc_urls: vec!["http://127.0.0.1:9".into()],
		provider: ProviderBuilder::new()
			.connect_http("http://127.0.0.1:9".parse().unwrap())
			.erased(),
		substrate: None,
	};
	let http = reqwest::Client::new();
	let indexer = Indexer {
		config: Config {
			environment: Environment::Testnet,
			explorer: false,
			chains: BTreeMap::from([(network.to_string(), chain_config.clone())]),
		},
		db: Arc::new(PostgresClient::new().await.unwrap()),
		chains: BTreeMap::from([(network.to_string(), chain)]),
		orderbook: Orderbook::from_env(http.clone()),
		http,
	};
	(indexer, chain_config)
}

/**
 * Writes a row for each log. At `lasting_at` it then fails for good, and at `nul_at` it writes
 * text Postgres refuses: neither would succeed on a retry. At `non_critical_nul_at`, the
 * refused text is in work whose failures are only logged, and a write follows it.
 */
#[derive(Clone)]
struct Writer {
	lasting_at: u64,
	nul_at: u64,
	non_critical_nul_at: u64,
}

impl Writer {
	async fn write(ctx: &EventContext<'_>, note: &str) -> anyhow::Result<()> {
		ctx.db
			.execute(
				"INSERT INTO public.batch_writes (network, block, note) VALUES ($1, $2, $3)",
				&[&ctx.chain.name, &(ctx.log.block_number as i64), &note],
			)
			.await?;
		Ok(())
	}
}

#[async_trait]
impl EventHandler for Writer {
	type Event = Ping;

	async fn handle(&self, ctx: &EventContext<'_>, _: Ping) -> anyhow::Result<()> {
		let block = ctx.log.block_number;
		Self::write(ctx, if block == self.nul_at { "a\0b" } else { "written" }).await?;
		if block == self.non_critical_nul_at {
			non_critical(ctx, "a refused note", Self::write(ctx, "a\0b")).await?;
			Self::write(ctx, "after").await?;
		}
		if block == self.lasting_at {
			anyhow::bail!("this log's data can never apply");
		}
		Ok(())
	}
}

/**
 * A handler that fails for good loses its own writes, not the batch: the block runs again
 * without it, and the chain goes on. When the refused write was in work that only logs its
 * failures, the block runs again without just that work, and the handler's other writes stay.
 * A hook that fails for good is left out the same way.
 */
#[tokio::test]
async fn a_log_that_can_never_apply_is_skipped_with_its_writes() {
	let Some(admin) = common::database().await else { return };
	let network = format!("batch-skip-{}", std::process::id());
	let (indexer, chain_config) = test_indexer(&network).await;
	admin
		.batch_execute(
			"CREATE TABLE IF NOT EXISTS public.batch_writes (network text, block bigint, note text)",
		)
		.await
		.unwrap();
	let writer = Writer { lasting_at: 2, nul_at: 3, non_critical_nul_at: 5 };
	let subscriptions = [Subscription::new(Source::EthereumHost, writer)];
	let routes = ChainRoutes::new(&chain_config, &subscriptions, &[Arc::new(BrokenHook)]);
	let batch = [(1, 0), (2, 0), (3, 0), (4, 0), (5, 0)]
		.map(|(block, log)| result(&network, (1, 5), block, log));
	process_batch(&indexer, &network, &routes, batch.into()).await.unwrap();
	let written = admin
		.query(
			"SELECT block || ' ' || note FROM public.batch_writes WHERE network = $1 ORDER BY block, note",
			&[&network],
		)
		.await
		.unwrap()
		.iter()
		.map(|row| row.get::<_, String>(0))
		.collect::<Vec<_>>();
	assert_eq!(written, ["1 written", "4 written", "5 after", "5 written"]);
	let cursor = admin
		.query_one("SELECT block_number FROM indexer.cursors WHERE network = $1", &[&network])
		.await
		.unwrap()
		.get::<_, i64>(0);
	assert_eq!(cursor, 5);
	admin
		.execute("DELETE FROM public.batch_writes WHERE network = $1", &[&network])
		.await
		.unwrap();
	admin
		.execute("DELETE FROM indexer.cursors WHERE network = $1", &[&network])
		.await
		.unwrap();
}

#[tokio::test]
async fn a_failed_block_keeps_the_blocks_before_it_and_the_replay_runs_hooks_once() {
	let Some(admin) = common::database().await else { return };
	let network = format!("batch-test-{}", std::process::id());
	let (indexer, chain_config) = test_indexer(&network).await;
	let recorder = Recorder::default();
	let counter = Counter::default();
	let routes = ChainRoutes::new(
		&chain_config,
		&[Subscription::new(Source::EthereumHost, recorder.clone())],
		&[Arc::new(counter.clone())],
	);
	let batch = || {
		[(1, 0), (1, 1), (2, 0), (3, 0), (4, 0)]
			.map(|(block, log)| result(&network, (1, 4), block, log))
	};
	let cursor = || async {
		let row = admin
			.query_opt(
				"SELECT block_number, log_index FROM indexer.cursors WHERE network = $1",
				&[&network],
			)
			.await
			.unwrap();
		row.map(|row| (row.get::<_, i64>(0), row.get::<_, i64>(1)))
	};
	let handled = || std::mem::take(&mut *recorder.handled.lock().unwrap());

	recorder.fail_at.store(3, Ordering::SeqCst);
	let failed = process_batch(&indexer, &network, &routes, batch().into()).await;
	assert!(failed.is_err());
	assert_eq!(handled(), [(1, 0), (1, 1), (2, 0), (3, 0)]);
	assert_eq!(cursor().await, Some((2, 0)));
	assert_eq!(counter.runs.load(Ordering::SeqCst), 0);

	// rindexer retries the batch: blocks 1 and 2 committed, so only 3 and 4 run.
	recorder.fail_at.store(0, Ordering::SeqCst);
	process_batch(&indexer, &network, &routes, batch().into()).await.unwrap();
	assert_eq!(handled(), [(3, 0), (4, 0)]);
	assert_eq!(cursor().await, Some((4, 0)));
	assert_eq!(counter.runs.load(Ordering::SeqCst), 1);
	assert_eq!(counter.block.load(Ordering::SeqCst), 4);
	// The hooks still see the whole batch, though blocks 1 and 2 committed in the failed run.
	assert_eq!(*counter.previous_block.lock().unwrap(), Some(0));

	// A replay of a batch that committed runs nothing again, hooks included.
	process_batch(&indexer, &network, &routes, batch().into()).await.unwrap();
	assert!(handled().is_empty());
	assert_eq!(counter.runs.load(Ordering::SeqCst), 1);

	// Hooks see where the batch started, though each of its blocks has committed by then.
	let next = [(5, 0), (6, 0), (7, 0)].map(|(block, log)| result(&network, (5, 7), block, log));
	process_batch(&indexer, &network, &routes, next.into()).await.unwrap();
	assert_eq!(handled(), [(5, 0), (6, 0), (7, 0)]);
	assert_eq!(counter.block.load(Ordering::SeqCst), 7);
	assert_eq!(*counter.previous_block.lock().unwrap(), Some(4));

	admin
		.execute("DELETE FROM indexer.cursors WHERE network = $1", &[&network])
		.await
		.unwrap();
}

/** Notes, for each fill it handles, how many orderbook bids the batch read for its order. */
#[derive(Clone, Default)]
struct FillWatcher {
	seen: Arc<Mutex<Vec<(u64, usize)>>>,
}

#[async_trait]
impl EventHandler for FillWatcher {
	type Event = IntentGatewayV3::OrderFilled;

	async fn handle(&self, ctx: &EventContext<'_>, fill: Self::Event) -> anyhow::Result<()> {
		let bids = ctx.orderbook_bids.get(&fill.commitment).map_or(0, Vec::len);
		self.seen.lock().unwrap().push((ctx.log.block_number, bids));
		Ok(())
	}
}

/** The gateway's `OrderFilled` for `commitment` at `block`, stamped `timestamp`. */
fn fill(network: &str, block: u64, timestamp: u64, commitment: B256) -> EventResult {
	let event = IntentGatewayV3::OrderFilled {
		commitment,
		filler: Address::ZERO,
		outputs: vec![],
		inputs: vec![],
	};
	let mut result = result(network, (1, 3), block, 0);
	result.log.inner = alloy::primitives::Log { address: GATEWAY, data: event.encode_log_data() };
	result.tx_information.address = GATEWAY;
	result.tx_information.block_timestamp = Some(U256::from(timestamp));
	result
}

/** An orderbook answering every request with `body`, and a count of its requests. */
async fn orderbook(body: String) -> (String, Arc<AtomicUsize>) {
	use tokio::io::{AsyncReadExt, AsyncWriteExt};
	let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
	let url = format!("http://{}/graphql", listener.local_addr().unwrap());
	let requests = Arc::new(AtomicUsize::new(0));
	let counted = requests.clone();
	tokio::spawn(async move {
		loop {
			let (mut socket, _) = listener.accept().await.unwrap();
			let _ = socket.read(&mut [0u8; 8192]).await;
			counted.fetch_add(1, Ordering::SeqCst);
			let reply = format!(
				"HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
				body.len()
			);
			socket.write_all(reply.as_bytes()).await.unwrap();
		}
	});
	(url, requests)
}

/**
 * The orderbook's bids on the orders a batch fills are read once, before its blocks run, and
 * only for fills recent enough that the orderbook still serves their bids.
 */
#[tokio::test]
async fn a_batch_reads_its_recent_fills_bids_in_one_request() {
	use codec::Encode;
	let Some(admin) = common::database().await else { return };
	let network = format!("batch-bids-{}", std::process::id());
	let (mut indexer, chain_config) = test_indexer(&network).await;
	let mut op = Address::repeat_byte(0xab).to_vec();
	op.extend([7u8; 32]);
	op.extend(Vec::<u8>::new().encode());
	op.extend(b"fillOrder".to_vec().encode());
	op.extend([1u8; 96]);
	op.extend(Vec::<u8>::new().encode());
	op.extend(vec![9u8; 65].encode());
	let (url, requests) = orderbook(format!(
		r#"{{"data":{{"serverInfo":{{"bidTtlSecs":600}},"c0":[{{"leg":0,"userOp":"0x{}"}}]}}}}"#,
		hex::encode(op)
	))
	.await;
	indexer.orderbook = Orderbook::new(Some(url), indexer.http.clone());
	let watcher = FillWatcher::default();
	let routes = ChainRoutes::new(
		&chain_config,
		&[Subscription::new(Source::IntentGatewayV3, watcher.clone())],
		&[],
	);
	let now = std::time::SystemTime::now()
		.duration_since(std::time::UNIX_EPOCH)
		.unwrap()
		.as_secs();
	let (recent, old) = (B256::repeat_byte(1), B256::repeat_byte(2));
	// A partial and a full fill of one recent order, and a fill from history.
	let batch = [
		fill(&network, 1, now - 20, recent),
		fill(&network, 2, now - 10, recent),
		fill(&network, 3, 1_750_000_000, old),
	];
	process_batch(&indexer, &network, &routes, batch.into()).await.unwrap();
	assert_eq!(*watcher.seen.lock().unwrap(), [(1, 1), (2, 1), (3, 0)]);
	assert_eq!(requests.load(Ordering::SeqCst), 1);

	admin
		.execute("DELETE FROM indexer.cursors WHERE network = $1", &[&network])
		.await
		.unwrap();
}

/**
 * On a quiet chain rindexer syncs past the last log without calling back, and a chain with no
 * hooks has none to run there. The upkeep still moves its cursor to the synced block, so the
 * cursor says how far the chain is indexed. It needs no RPC for that.
 */
#[tokio::test]
async fn a_quiet_chain_without_hooks_keeps_its_cursor_current() {
	let Some(admin) = common::database().await else { return };
	let network = format!("batch-quiet-{}", std::process::id());
	let (indexer, chain_config) = test_indexer(&network).await;
	let progress =
		format!("rindexer_internal.omniplex_chain__{}_all_events", network.replace('-', "_"));
	admin
		.batch_execute(&format!(
			"CREATE SCHEMA IF NOT EXISTS rindexer_internal;
			 CREATE TABLE {progress} (network text PRIMARY KEY, last_synced_block numeric)"
		))
		.await
		.unwrap();
	admin
		.execute(&format!("INSERT INTO {progress} VALUES ($1, 500)"), &[&network])
		.await
		.unwrap();
	admin
		.execute("INSERT INTO indexer.cursors VALUES ($1, 100, 3)", &[&network])
		.await
		.unwrap();
	let routes = ChainRoutes::new(&chain_config, &[], &[]);
	let routes = HashMap::from([(network.clone(), Arc::new(routes))]);
	let health = Health::new([network.clone()], Duration::from_secs(900));

	finish_upkeep(&indexer, &routes, &health).await;

	let cursor = admin
		.query_one(
			"SELECT block_number, log_index FROM indexer.cursors WHERE network = $1",
			&[&network],
		)
		.await
		.unwrap();
	let cursor = (cursor.get::<_, i64>(0), cursor.get::<_, i64>(1));
	admin.batch_execute(&format!("DROP TABLE {progress}")).await.unwrap();
	admin
		.execute("DELETE FROM indexer.cursors WHERE network = $1", &[&network])
		.await
		.unwrap();
	let metadata = omniplex::metadata::table(&chain_config.chain_id.to_string());
	admin.batch_execute(&format!("DROP TABLE IF EXISTS {metadata}")).await.unwrap();
	assert_eq!(cursor, (500, i64::MAX));
	assert_eq!(health.chain(&network).synced, Some(500));
}
