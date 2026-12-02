use std::{
	collections::{BTreeSet, HashMap, HashSet},
	path::Path,
	sync::Arc,
	time::Duration,
};

use alloy::{
	primitives::{Address, Log, B256},
	providers::Provider,
	sol_types::SolEvent,
};
use anyhow::{anyhow, Context};
use async_trait::async_trait;
use futures::FutureExt;
use rindexer::{
	blockclock::BlockClock,
	event::{
		callback_registry::{
			noop_decoder, EventCallbackRegistry, EventCallbackRegistryInformation, EventResult,
		},
		contract_setup::{ContractInformation, NetworkContract},
	},
	generate_random_id,
	manifest::core::Manifest,
	provider::ChainProvider,
};
use tokio_postgres::Transaction;

use crate::{
	chains::Chain,
	config::{ChainConfig, ChainKind},
	errors::is_transient,
	handlers::intents::{
		self,
		bids::{read_orderbook_bids, OrderbookBids},
	},
	metrics::Health,
	Indexer,
};

/** Where an event comes from: an EVM contract or a Substrate pallet behind substrate-eth-rpc. */
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Source {
	EthereumHost,
	Erc6160Ext20,
	IntentGatewayV3,
	/** The same gateway address, read with the pre-quote `OrderPlaced` ABI. */
	IntentGatewayV3Legacy,
	/** Every ERC-4626 vault in `contracts.yield_vaults`. */
	YieldVaults,
	/** Every token in `contracts.yield_vaults`, for solver balance transfers. */
	SupportedTokens,
	Pallet(&'static str),
}

impl Source {
	pub fn name(&self) -> String {
		match self {
			Source::EthereumHost => "EthereumHost".into(),
			Source::Erc6160Ext20 => "Erc6160Ext20".into(),
			Source::IntentGatewayV3 => "IntentGatewayV3".into(),
			Source::IntentGatewayV3Legacy => "IntentGatewayV3Legacy".into(),
			Source::YieldVaults => "YieldVaults".into(),
			Source::SupportedTokens => "SupportedTokens".into(),
			Source::Pallet(key) => format!("Pallet_{key}"),
		}
	}

	/** The ABI file rindexer reads for this source, relative to the crate root. */
	pub fn abi(&self) -> String {
		match self {
			Source::EthereumHost => "abis/EthereumHost.abi.json".into(),
			Source::Erc6160Ext20 => "abis/ERC6160Ext20.abi.json".into(),
			Source::IntentGatewayV3 => "abis/IntentGatewayV3.abi.json".into(),
			Source::IntentGatewayV3Legacy => "abis/IntentGatewayV3Legacy.abi.json".into(),
			Source::YieldVaults => "abis/Erc4626.abi.json".into(),
			Source::SupportedTokens => "abis/Erc20.abi.json".into(),
			Source::Pallet(key) =>
				format!("../modules/utils/substrate-eth-rpc/abis/{key}.abi.json"),
		}
	}

	/** The addresses to watch on a chain. Empty means the source doesn't exist there. */
	pub fn addresses(&self, chain: &ChainConfig) -> Vec<Address> {
		let contracts = &chain.contracts;
		match (self, chain.kind) {
			(Source::Pallet(key), ChainKind::Substrate) => vec![pallet_address(key)],
			(Source::Pallet(_), ChainKind::Evm) => vec![],
			(_, ChainKind::Substrate) => vec![],
			(Source::EthereumHost, _) => contracts.ethereum_host.into_iter().collect(),
			(Source::Erc6160Ext20, _) => contracts.erc6160ext20.into_iter().collect(),
			(Source::IntentGatewayV3 | Source::IntentGatewayV3Legacy, _) =>
				contracts.intent_gateway_v3.into_iter().collect(),
			(Source::YieldVaults, _) =>
				contracts.yield_vaults.values().flat_map(|v| v.vaults.iter().copied()).collect(),
			(Source::SupportedTokens, _) => contracts.yield_vaults.keys().copied().collect(),
		}
	}
}

/** The synthetic address substrate-eth-rpc gives a pallet's logs. */
pub fn pallet_address(key: &str) -> Address {
	let preimage = format!("substrate-pallet:{key}");
	Address::from_slice(&alloy::primitives::keccak256(preimage.as_bytes())[12..])
}

/** Where a log sits on its chain. */
#[derive(Debug, Clone)]
pub struct LogMeta {
	pub address: Address,
	pub block_number: u64,
	pub block_hash: B256,
	/** Block timestamp in seconds. */
	pub block_timestamp: u64,
	pub transaction_hash: B256,
	pub transaction_index: u64,
	pub log_index: u64,
}

/** What a handler sees for one log: shared services, its chain, and its block's transaction. */
pub struct EventContext<'a> {
	pub indexer: &'a Indexer,
	pub chain: &'a Chain,
	pub db: &'a Transaction<'a>,
	pub log: &'a LogMeta,
	/** Set when the block is replayed because this handler's non-critical work failed for good:
	 * the replay leaves that work out. */
	pub skip_non_critical: bool,
	/** The bids the HyperFX orderbook served on the orders the batch fills, read before the
	 * batch's transactions opened. */
	pub orderbook_bids: &'a OrderbookBids,
}

/**
 * Context on an error from a handler's non-critical work: see
 * `handlers::ismp::non_critical`. A replay of the block can then leave out only that work.
 */
#[derive(Debug)]
pub struct NonCriticalFailure(pub String);

impl std::fmt::Display for NonCriticalFailure {
	fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		write!(f, "{}", self.0)
	}
}

/** Handles one decoded event. Writes go through `ctx.db`, which commits with the log's block. */
#[async_trait]
pub trait EventHandler: Send + Sync + 'static {
	type Event: SolEvent + Send + Sync + 'static;

	async fn handle(&self, ctx: &EventContext<'_>, event: Self::Event) -> anyhow::Result<()>;
}

#[async_trait]
trait LogHandler: Send + Sync {
	fn topic(&self) -> B256;
	async fn handle_log(&self, ctx: &EventContext<'_>, log: &Log) -> anyhow::Result<()>;
}

#[async_trait]
impl<H: EventHandler> LogHandler for H {
	fn topic(&self) -> B256 {
		H::Event::SIGNATURE_HASH
	}

	async fn handle_log(&self, ctx: &EventContext<'_>, log: &Log) -> anyhow::Result<()> {
		let event = H::Event::decode_log(log)
			.with_context(|| format!("decoding {} at {:?}", H::Event::SIGNATURE, ctx.log))?;
		self.handle(ctx, event.data).await
	}
}

/** One event from one source, and the handler that indexes it. */
#[derive(Clone)]
pub struct Subscription {
	pub source: Source,
	handler: Arc<dyn LogHandler>,
}

impl Subscription {
	pub fn new(source: Source, handler: impl EventHandler) -> Self {
		Self { source, handler: Arc::new(handler) }
	}

	/** The event name rindexer matches against the ABI, e.g. `PostRequestEvent`. */
	pub fn topic(&self) -> B256 {
		self.handler.topic()
	}
}

/** The one event each chain's rindexer stream is registered under. `AllTopicsProvider` widens
 * its `eth_getLogs` to every topic the chain's handlers subscribe to. */
pub const STREAM_EVENT: &str = "AllEvents";

pub fn stream_topic() -> B256 {
	alloy::primitives::keccak256(format!("{STREAM_EVENT}()"))
}

/** The manifest contract name of a chain's stream. */
pub fn stream_name(network: &str) -> String {
	format!("Chain__{}", network.replace('-', "_"))
}

/** The ABI rindexer is given for every stream: one event with no inputs. */
pub fn stream_abi() -> String {
	format!(r#"[{{"type":"event","name":"{STREAM_EVENT}","inputs":[],"anonymous":false}}]"#)
}

/** Where a chain's stream stands at the end of a batch: every log up to this block is applied. */
pub struct BlockContext<'a> {
	pub indexer: &'a Indexer,
	pub chain: &'a Chain,
	pub db: &'a Transaction<'a>,
	pub block_number: u64,
	/** Block timestamp in seconds. */
	pub block_timestamp: u64,
	/** The block before this batch: where the last batch or idle run ended, even when the
	 * batch is a replay. `None` before the chain's first. */
	pub previous_block: Option<u64>,
}

/**
 * Work SubQuery ran as a block handler. It runs after each batch's logs, in the transaction of
 * the batch's last block, at the last block the batch applied. rindexer only calls back for
 * ranges with logs, so a hook runs as often as its chain has logs we subscribe to.
 */
#[async_trait]
pub trait BlockHook: Send + Sync + 'static {
	/** Whether the hook runs on this chain. */
	fn applies_to(&self, chain: &ChainConfig) -> bool;

	async fn after_batch(&self, ctx: &BlockContext<'_>) -> anyhow::Result<()>;
}

/** A chain's handlers, keyed by the address and topic of the logs they take. */
#[derive(Default)]
pub struct ChainRoutes {
	routes: HashMap<(Address, B256), Vec<Arc<dyn LogHandler>>>,
	hooks: Vec<Arc<dyn BlockHook>>,
	/** Held while a batch or an idle hook run writes, so the two never interleave. */
	writing: tokio::sync::Mutex<()>,
	/** rindexer's progress table for this chain, once found. */
	progress_table: std::sync::OnceLock<String>,
}

impl ChainRoutes {
	pub fn new(
		chain: &ChainConfig,
		subscriptions: &[Subscription],
		hooks: &[Arc<dyn BlockHook>],
	) -> Self {
		let mut routes: HashMap<(Address, B256), Vec<Arc<dyn LogHandler>>> = HashMap::new();
		for subscription in subscriptions {
			for address in subscription.source.addresses(chain) {
				routes
					.entry((address, subscription.topic()))
					.or_default()
					.push(subscription.handler.clone());
			}
		}
		let hooks = hooks.iter().filter(|hook| hook.applies_to(chain)).cloned().collect();
		Self { routes, hooks, writing: Default::default(), progress_table: Default::default() }
	}

	pub fn addresses(&self) -> BTreeSet<Address> {
		self.routes.keys().map(|(address, _)| *address).collect()
	}

	pub fn topics(&self) -> BTreeSet<B256> {
		self.routes.keys().map(|(_, topic)| *topic).collect()
	}

	fn handlers(&self, address: Address, topic: B256) -> &[Arc<dyn LogHandler>] {
		self.routes.get(&(address, topic)).map(Vec::as_slice).unwrap_or_default()
	}
}

/** Registers each chain's stream with rindexer. */
pub fn register_all(
	indexer: &Arc<Indexer>,
	manifest: &Manifest,
	manifest_path: &Path,
	routes: &HashMap<String, Arc<ChainRoutes>>,
	providers: &HashMap<String, Arc<dyn ChainProvider>>,
	registry: &mut EventCallbackRegistry,
) -> anyhow::Result<()> {
	for contract in &manifest.contracts {
		let [detail] = contract.details.as_slice() else {
			return Err(anyhow!("contract {} must list exactly one network", contract.name));
		};
		let network = detail.network.clone();
		let provider = providers
			.get(&network)
			.ok_or_else(|| anyhow!("no provider for {network}"))?
			.clone();
		let chain_routes =
			routes.get(&network).ok_or_else(|| anyhow!("no routes for {network}"))?.clone();

		let network_contract = NetworkContract {
			id: generate_random_id(10),
			network: network.clone(),
			cached_provider: provider.clone(),
			block_clock: BlockClock::new(
				manifest.timestamps,
				manifest.config.timestamp_sample_rate,
				provider.clone(),
			),
			decoder: noop_decoder(),
			indexing_contract_setup: detail.indexing_contract_setup(manifest_path),
			start_block: detail.start_block,
			end_block: detail.end_block,
			// The bloom pre-check only knows the stream's placeholder topic.
			disable_logs_bloom_checks: true,
		};

		let callback = {
			let indexer = indexer.clone();
			let network = network.clone();
			let failures = Arc::new(BatchFailures::default());
			Arc::new(move |results: Vec<EventResult>| {
				let indexer = indexer.clone();
				let network = network.clone();
				let chain_routes = chain_routes.clone();
				let failures = failures.clone();
				async move {
					let processed = process_batch(&indexer, &network, &chain_routes, results).await;
					failures.record(&network, processed.as_ref().err());
					processed.map_err(|err| format!("{err:#}"))
				}
				.boxed()
			})
		};

		registry.register_event(EventCallbackRegistryInformation {
			id: generate_random_id(10),
			indexer_name: manifest.name.clone(),
			event_name: STREAM_EVENT.to_string(),
			index_event_in_order: true,
			topic_id: stream_topic(),
			contract: ContractInformation {
				name: contract.name.clone(),
				details: vec![network_contract],
				abi: contract.abi.clone(),
				reorg_safe_distance: contract.reorg_safe_distance,
			},
			callback,
			tables: Arc::new(vec![]),
			reorg_sender: None,
			streams_clients: Arc::new(None),
			providers: Arc::new(HashMap::from([(network.clone(), provider)])),
			constants: Arc::new(manifest.constants.clone()),
			multicall_addresses: Arc::new(
				manifest
					.networks
					.iter()
					.map(|n| (n.name.clone(), n.multicall3_address.clone()))
					.collect(),
			),
		});
	}
	Ok(())
}

/** How long a chain's batches fail before the failure is logged as an error rather than a
 * warning. rindexer retries a failed batch for good, about every 15 s once its backoff grows,
 * and most failures are an RPC's or the database's that pass on a retry. */
const BATCH_FAILURE_ESCALATION: Duration = Duration::from_secs(300);

/** A chain's consecutive batch failures, for their log level. */
#[derive(Default)]
struct BatchFailures {
	/** When the first of the current run of failures happened. */
	since: std::sync::Mutex<Option<std::time::Instant>>,
}

impl BatchFailures {
	/** Records a batch's outcome, and logs a failure: as a warning while it is recent, as an
	 * error once the chain has failed for [`BATCH_FAILURE_ESCALATION`]. */
	fn record(&self, network: &str, failure: Option<&anyhow::Error>) {
		let mut since = self.since.lock().expect("never poisoned");
		let Some(err) = failure else {
			if let Some(since) = since.take() {
				tracing::info!(network, failing_for = ?since.elapsed(), "batches succeed again");
			}
			return;
		};
		crate::metrics::batch_failed(network);
		let failing_for = since.get_or_insert_with(std::time::Instant::now).elapsed();
		if failing_for < BATCH_FAILURE_ESCALATION {
			tracing::warn!(network, ?failing_for, "batch failed, rindexer retries it: {err:#}");
		} else {
			tracing::error!(network, ?failing_for, "batches keep failing: {err:#}");
		}
	}
}

/**
 * Runs a batch of one chain's logs in block order. Each block commits in one database
 * transaction together with the chain's cursor, as SubQuery flushed each block. So rows other
 * chains' processes also write, such as a relayer's, stay locked for one block's work rather
 * than a whole batch's. rindexer records its own progress after the callback returns, so a
 * crash or a failed block can replay a batch; the cursor makes the replay skip committed logs.
 *
 * A transient error fails the batch, for rindexer to retry. Any other error would fail the same
 * way on every retry and stop the chain. So the block is rolled back and run again without the
 * work that failed: the handler, only its non-critical work, or the hook. Each run leaves out
 * one more piece, so the block ends.
 */
pub async fn process_batch(
	indexer: &Indexer,
	network: &str,
	routes: &ChainRoutes,
	mut results: Vec<EventResult>,
) -> anyhow::Result<()> {
	if results.is_empty() {
		return Ok(());
	}
	let chain = indexer.chain(network)?;
	results.sort_by_key(|r| (r.tx_information.block_number, r.tx_information.log_index));
	let blocks: Vec<&[EventResult]> = results
		.chunk_by(|a, b| a.tx_information.block_number == b.tx_information.block_number)
		.collect();
	// rindexer fetched the batch's logs from where the last batch ended. It retries a failed
	// batch as it was, and refetches from there after a restart, though some of the batch's
	// blocks may have committed in a run that failed.
	let fetched_from = results.iter().map(|r| r.found_in_request.from_block.to::<u64>()).min();
	let orderbook_bids = batch_orderbook_bids(indexer, routes, &results).await;

	let _writing = routes.writing.lock().await;
	let mut conn = indexer.db.raw_connection().await?;
	let (mut previous_block, mut applied_to) = (None, None);
	for (index, block) in blocks.iter().enumerate() {
		let mut skips = HashSet::new();
		loop {
			let tx = conn.transaction().await?;
			let cursor = tx
				.query_opt(
					"SELECT block_number, log_index FROM indexer.cursors WHERE network = $1 FOR UPDATE",
					&[&network],
				)
				.await?
				.map(|row| (row.get::<_, i64>(0) as u64, row.get::<_, i64>(1) as u64));
			if index == 0 {
				previous_block = cursor.map(|(block, _)| match fetched_from {
					Some(from) => block.min(from.saturating_sub(1)),
					None => block,
				});
			}
			let run = BlockRun {
				indexer,
				chain,
				routes,
				tx: &tx,
				block,
				orderbook_bids: &orderbook_bids,
				cursor,
				applied_to,
				hooks_at_end: index + 1 == blocks.len(),
				previous_block,
				skips: &skips,
			};
			match run.apply().await {
				Ok((last, applied, handled)) => {
					let moved = last.filter(|_| last != cursor);
					if let Some((block_number, log_index)) = moved {
						tx.execute(
							"INSERT INTO indexer.cursors (network, block_number, log_index) VALUES ($1, $2, $3)
							 ON CONFLICT (network) DO UPDATE SET block_number = $2, log_index = $3",
							&[&network, &(block_number as i64), &(log_index as i64)],
						)
						.await?;
					}
					tx.commit().await?;
					crate::metrics::events_processed(network, handled);
					if let Some((block_number, _)) = moved {
						crate::metrics::block_committed(network, block_number);
					}
					applied_to = applied;
					break;
				},
				Err(Failure::Lasting(skip, err)) => {
					tx.rollback().await?;
					let block_number = block[0].tx_information.block_number;
					tracing::warn!(
						network,
						block = block_number,
						?skip,
						"replaying the block without work that can't apply: {err:#}"
					);
					skips.insert(skip);
				},
				Err(Failure::Batch(err)) => return Err(err),
			}
		}
	}
	Ok(())
}

/**
 * The orderbook's bids on the orders the batch's routed fills fill. They're read here, outside
 * any transaction, so no row or order lock waits on the request, and a block's replay reuses
 * them.
 */
async fn batch_orderbook_bids(
	indexer: &Indexer,
	routes: &ChainRoutes,
	results: &[EventResult],
) -> OrderbookBids {
	let fills = results.iter().filter_map(|result| {
		let info = &result.tx_information;
		let topic = *result.log.inner.topics().first()?;
		if routes.handlers(info.address, topic).is_empty() {
			return None;
		}
		let commitment = intents::filled_commitment(&result.log.inner)?;
		Some((commitment, info.block_timestamp?.to::<u64>()))
	});
	let now = std::time::SystemTime::now()
		.duration_since(std::time::UNIX_EPOCH)
		.map_or(0, |elapsed| elapsed.as_secs());
	read_orderbook_bids(&indexer.orderbook, fills, now).await
}

/** Work a block's replay leaves out. */
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
enum Skip {
	/** The `handler`th handler of the block's log at `log_index`. */
	Handler { log_index: u64, handler: usize },
	/** Only that handler's non-critical work. */
	NonCritical { log_index: u64, handler: usize },
	/** The `n`th block hook. */
	Hook(usize),
}

/** Why a run of a block stopped. */
enum Failure {
	/** The error repeats on a retry, so the block runs again without `Skip`. */
	Lasting(Skip, anyhow::Error),
	/** rindexer retries the batch. */
	Batch(anyhow::Error),
}

impl From<anyhow::Error> for Failure {
	fn from(err: anyhow::Error) -> Self {
		Failure::Batch(err)
	}
}

/** The work of a failed handler or hook, as a [`Failure`]. */
fn failed(skip: Skip, err: anyhow::Error) -> Failure {
	match is_transient(&err) {
		true => Failure::Batch(err),
		false => Failure::Lasting(skip, err),
	}
}

/** One run of one block of a batch, in the block's transaction. */
struct BlockRun<'a> {
	indexer: &'a Indexer,
	chain: &'a Chain,
	routes: &'a ChainRoutes,
	tx: &'a Transaction<'a>,
	block: &'a [EventResult],
	orderbook_bids: &'a OrderbookBids,
	cursor: Option<(u64, u64)>,
	/** The last log this batch applied before the block. */
	applied_to: Option<(u64, u64)>,
	/** Whether the hooks run after this block: it is the batch's last. */
	hooks_at_end: bool,
	previous_block: Option<u64>,
	skips: &'a HashSet<Skip>,
}

impl BlockRun<'_> {
	/**
	 * Applies the block's logs past the cursor, then the hooks if the block is the batch's
	 * last. Returns the last log seen, for the cursor, the last log applied, and how many logs
	 * a handler took.
	 */
	async fn apply(&self) -> Result<(Option<(u64, u64)>, Option<(u64, u64)>, u64), Failure> {
		let (mut last, mut applied_to) = (self.cursor, self.applied_to);
		let mut handled = 0;
		for result in self.block {
			let info = &result.tx_information;
			let position = (info.block_number, info.log_index.to::<u64>());
			if last.is_some_and(|done| position <= done) {
				continue;
			}
			last = Some(position);
			let Some(topic) = result.log.inner.topics().first().copied() else { continue };
			// The request is every address crossed with every topic, so some logs match no route.
			let handlers = self.routes.handlers(info.address, topic);
			if handlers.is_empty() {
				continue;
			}
			let meta = LogMeta {
				address: info.address,
				block_number: info.block_number,
				block_hash: info.block_hash,
				block_timestamp: info.block_timestamp.map(|t| t.to::<u64>()).ok_or_else(|| {
					anyhow!("log at block {} has no timestamp", info.block_number)
				})?,
				transaction_hash: info.transaction_hash,
				transaction_index: info.transaction_index,
				log_index: position.1,
			};
			for (handler_index, handler) in handlers.iter().enumerate() {
				let (log_index, handler) = (meta.log_index, handler.as_ref());
				if self.skips.contains(&Skip::Handler { log_index, handler: handler_index }) {
					continue;
				}
				let non_critical = Skip::NonCritical { log_index, handler: handler_index };
				let skip_non_critical = self.skips.contains(&non_critical);
				let ctx = EventContext {
					indexer: self.indexer,
					chain: self.chain,
					db: self.tx,
					log: &meta,
					skip_non_critical,
					orderbook_bids: self.orderbook_bids,
				};
				if let Err(err) = handler.handle_log(&ctx, &result.log.inner).await {
					let only_non_critical =
						!skip_non_critical && err.downcast_ref::<NonCriticalFailure>().is_some();
					let skip = match only_non_critical {
						true => non_critical,
						false => Skip::Handler { log_index, handler: handler_index },
					};
					return Err(failed(skip, err));
				}
			}
			applied_to = Some((meta.block_number, meta.block_timestamp));
			handled += 1;
		}

		// The hooks run once, after the batch's logs, at the last block this run applied.
		if let Some((block_number, block_timestamp)) = applied_to.filter(|_| self.hooks_at_end) {
			let ctx = BlockContext {
				indexer: self.indexer,
				chain: self.chain,
				db: self.tx,
				block_number,
				block_timestamp,
				previous_block: self.previous_block,
			};
			run_hooks(self.routes, &ctx, self.skips).await?;
		}
		Ok((last, applied_to, handled))
	}
}

/** Runs the chain's hooks at `ctx`'s block, but those `skips` leaves out. */
async fn run_hooks(
	routes: &ChainRoutes,
	ctx: &BlockContext<'_>,
	skips: &HashSet<Skip>,
) -> Result<(), Failure> {
	for (index, hook) in routes.hooks.iter().enumerate() {
		if skips.contains(&Skip::Hook(index)) {
			continue;
		}
		hook.after_batch(ctx).await.map_err(|err| failed(Skip::Hook(index), err))?;
	}
	Ok(())
}

/** How often each chain's hooks, cursor and metadata catch up with the synced block. */
const UPKEEP_INTERVAL: Duration = Duration::from_secs(15);

/**
 * Work that follows the block rindexer has synced to rather than the logs, every
 * [`UPKEEP_INTERVAL`] per chain. rindexer only calls back for ranges that have logs, so on a
 * quiet chain the hooks would stop and the cursor would stay put: when the synced block is
 * past the chain's cursor, the hooks run here and the cursor moves to it. Then the synced
 * block and the tip go to the health check and the metrics, and the chain's metadata records
 * how far it is indexed, once the chain's name is known. An explorer keeps no metadata and
 * runs its hooks only after batches, so it only reports its progress.
 */
pub fn spawn_upkeep(
	indexer: Arc<Indexer>,
	routes: &HashMap<String, Arc<ChainRoutes>>,
	health: Arc<Health>,
) {
	health.start();
	for (network, chain_routes) in routes {
		let (indexer, network, chain_routes, health) =
			(indexer.clone(), network.clone(), chain_routes.clone(), health.clone());
		tokio::spawn(async move {
			let mut interval = tokio::time::interval(UPKEEP_INTERVAL);
			let mut metadata = Metadata::default();
			loop {
				interval.tick().await;
				upkeep(&indexer, &network, &chain_routes, &health, &mut metadata, Batch::Skip)
					.await;
			}
		});
	}
}

/**
 * One last upkeep per chain, for a process that stops at its end blocks: the timer task ends
 * with the process, so without this the hooks and the metadata would trail the end block.
 */
pub async fn finish_upkeep(
	indexer: &Indexer,
	routes: &HashMap<String, Arc<ChainRoutes>>,
	health: &Health,
) {
	for (network, chain_routes) in routes {
		let metadata = &mut Metadata::default();
		upkeep(indexer, network, chain_routes, health, metadata, Batch::Wait).await;
	}
}

/** What the catch-up does when a batch is writing the chain. */
#[derive(Clone, Copy, PartialEq, Eq)]
enum Batch {
	/** Leaves the chain to the batch, which moves the cursor and runs the hooks itself. */
	Skip,
	/** Waits for it, as the last upkeep of a run that stops does. */
	Wait,
}

/** What a chain's upkeep has written to its metadata so far. */
#[derive(Default)]
struct Metadata {
	/** The table, once the chain's name is known. */
	table: Option<String>,
	/** Whether `specName` and `genesisHash` are written. */
	described: bool,
}

/**
 * Reports the chain's progress to the health check, catches its hooks and cursor up with the
 * synced block, and records its progress in its metadata. The report comes first and waits on
 * nothing a batch holds, so a long batch can't stop the health check from reading the tip.
 */
async fn upkeep(
	indexer: &Indexer,
	network: &str,
	routes: &ChainRoutes,
	health: &Health,
	metadata: &mut Metadata,
	batch: Batch,
) {
	let keeps_metadata = !indexer.config.explorer;
	let Ok(chain) = indexer.chain(network) else { return };
	let head = match chain.provider.get_block_number().await {
		Ok(head) => Some(head),
		Err(err) => {
			tracing::warn!(%network, "reading the chain's head failed: {err:#}");
			None
		},
	};
	let synced = match read_synced_block(indexer, network, routes).await {
		Ok(synced) => synced,
		Err(err) => {
			tracing::warn!(%network, "reading the synced block failed: {err:#}");
			return;
		},
	};
	health.observe(network, synced, head, chain.config.reorg_safe_distance);
	if !keeps_metadata {
		return;
	}
	// The metadata then records the block read above: the hooks have run there, or a batch
	// running now is past it.
	if let Err(err) = catch_up(indexer, network, routes, batch).await {
		tracing::warn!(%network, "catching the cursor up to the synced block failed: {err:#}");
	}
	let table = match &metadata.table {
		Some(table) => table.clone(),
		None => match register_metadata(indexer, network).await {
			Ok(table) => metadata.table.insert(table).clone(),
			Err(err) => {
				tracing::warn!(%network, "metadata registration failed: {err:#}");
				return;
			},
		},
	};
	// Apart from the progress, so an RPC that can't serve the genesis block holds up nothing.
	if !metadata.described {
		match describe_metadata(indexer, chain, &table).await {
			Ok(()) => metadata.described = true,
			Err(err) =>
				tracing::warn!(%network, "recording specName and genesisHash failed: {err:#}"),
		}
	}
	if let Some(synced) = synced {
		let healthy = health.chain(network).healthy;
		if let Err(err) = record_progress(indexer, chain, &table, synced, head, healthy).await {
			tracing::warn!(%network, "metadata update failed: {err:#}");
		}
	}
}

/** Records the chain's `specName` and `genesisHash` in its metadata `table`. */
async fn describe_metadata(indexer: &Indexer, chain: &Chain, table: &str) -> anyhow::Result<()> {
	let (spec_name, genesis_hash) = crate::metadata::network_meta(chain).await?;
	let mut conn = indexer.db.raw_connection().await?;
	let tx = conn.transaction().await?;
	crate::metadata::describe(&tx, table, &spec_name, &genesis_hash).await?;
	tx.commit().await?;
	Ok(())
}

/** The block rindexer has synced the chain to, in a transaction of its own. */
async fn read_synced_block(
	indexer: &Indexer,
	network: &str,
	routes: &ChainRoutes,
) -> anyhow::Result<Option<u64>> {
	let mut conn = indexer.db.raw_connection().await?;
	let tx = conn.transaction().await?;
	synced_block(&tx, network, routes).await
}

/**
 * rindexer's progress table for a chain's stream. Its name is derived from ours by rindexer's
 * snake-casing and hashed when long, so it's found by the row it holds for the chain instead.
 */
async fn find_progress_table(
	tx: &Transaction<'_>,
	network: &str,
) -> anyhow::Result<Option<String>> {
	let candidates = tx
		.query(
			"SELECT table_name::text FROM information_schema.tables
			 WHERE table_schema = 'rindexer_internal' AND table_name LIKE 'omniplex_chain%'",
			&[],
		)
		.await?;
	for row in candidates {
		let table: String = row.get(0);
		let sql = format!("SELECT 1 FROM rindexer_internal.\"{table}\" WHERE network = $1");
		if tx.query_opt(&sql, &[&network]).await?.is_some() {
			return Ok(Some(table));
		}
	}
	Ok(None)
}

/**
 * The block rindexer has synced a chain to, or `None` before its first sync. rindexer records
 * it only after the callbacks for every range up to it returned, so every log up to it is
 * applied.
 */
async fn synced_block(
	tx: &Transaction<'_>,
	network: &str,
	routes: &ChainRoutes,
) -> anyhow::Result<Option<u64>> {
	let table = match routes.progress_table.get() {
		Some(table) => table.clone(),
		None => match find_progress_table(tx, network).await? {
			Some(table) => routes.progress_table.get_or_init(|| table).clone(),
			None => {
				// Expected before rindexer's first sync. After it, this is a rindexer change.
				let cursor = tx
					.query_opt("SELECT 1 FROM indexer.cursors WHERE network = $1", &[&network])
					.await?;
				if cursor.is_some() {
					tracing::warn!(
						%network,
						"no rindexer progress table found; idle hooks and metadata are off"
					);
				}
				return Ok(None);
			},
		},
	};
	read_progress(tx, &table, network).await
}

/** As [`synced_block`], for a chain whose progress table isn't known yet. */
pub async fn rindexer_progress(tx: &Transaction<'_>, network: &str) -> anyhow::Result<Option<u64>> {
	match find_progress_table(tx, network).await? {
		Some(table) => read_progress(tx, &table, network).await,
		None => Ok(None),
	}
}

async fn read_progress(
	tx: &Transaction<'_>,
	table: &str,
	network: &str,
) -> anyhow::Result<Option<u64>> {
	let synced: Option<String> = tx
		.query_opt(
			&format!(
				"SELECT last_synced_block::text FROM rindexer_internal.\"{table}\" WHERE network = $1"
			),
			&[&network],
		)
		.await?
		.and_then(|row| row.get(0));
	Ok(synced.and_then(|s| s.parse::<u64>().ok()).filter(|b| *b > 0))
}

/**
 * Runs the chain's hooks at the block rindexer has synced to, when that is past the chain's
 * cursor, and moves the cursor there. rindexer records a synced block only once every log up
 * to it is applied, so the cursor can say the whole block is. A chain without hooks only moves
 * its cursor, so on a quiet chain it still tells how far the chain is indexed.
 */
async fn catch_up(
	indexer: &Indexer,
	network: &str,
	routes: &ChainRoutes,
	batch: Batch,
) -> anyhow::Result<()> {
	let chain = indexer.chain(network)?;
	let _writing = match batch {
		Batch::Wait => routes.writing.lock().await,
		Batch::Skip => match routes.writing.try_lock() {
			Ok(writing) => writing,
			Err(_) => return Ok(()),
		},
	};
	let mut conn = indexer.db.raw_connection().await?;
	// A hook that fails for good is left out of a second run at the same block, as in a batch.
	let (mut skips, mut target) = (HashSet::new(), None);
	loop {
		let tx = conn.transaction().await?;
		let synced = match target {
			Some(synced) => synced,
			None => match synced_block(&tx, network, routes).await? {
				Some(synced) => *target.insert(synced),
				None => return Ok(()),
			},
		};
		let cursor: Option<i64> = tx
			.query_opt(
				"SELECT block_number FROM indexer.cursors WHERE network = $1 FOR UPDATE",
				&[&network],
			)
			.await?
			.map(|row| row.get(0));
		if cursor.is_some_and(|block| block as u64 >= synced) {
			return Ok(());
		}
		if !routes.hooks.is_empty() {
			let block = chain
				.provider
				.get_block_by_number(synced.into())
				.await?
				.ok_or_else(|| anyhow!("{network}: block {synced} not found"))?;
			let ctx = BlockContext {
				indexer,
				chain,
				db: &tx,
				block_number: synced,
				block_timestamp: block.header.timestamp,
				previous_block: cursor.map(|block| block as u64),
			};
			match run_hooks(routes, &ctx, &skips).await {
				Ok(()) => {},
				Err(Failure::Lasting(skip, err)) => {
					tx.rollback().await?;
					tracing::warn!(%network, block_number = synced, ?skip, "running the hooks again without one that can't apply: {err:#}");
					skips.insert(skip);
					continue;
				},
				Err(Failure::Batch(err)) => return Err(err),
			}
		}
		// The whole block is applied, so its log index is the largest there is.
		tx.execute(
			"INSERT INTO indexer.cursors (network, block_number, log_index) VALUES ($1, $2, $3)
			 ON CONFLICT (network) DO UPDATE SET block_number = $2, log_index = $3",
			&[&network, &(synced as i64), &i64::MAX],
		)
		.await?;
		tx.commit().await?;
		return Ok(());
	}
}

/** Creates the chain entry's metadata table, and returns the table. */
async fn register_metadata(indexer: &Indexer, network: &str) -> anyhow::Result<String> {
	let chain = indexer.chain(network)?;
	let name = crate::metadata::chain_name(chain).await?;
	let table = crate::metadata::table_for(&chain.config, &name);
	let mut conn = indexer.db.raw_connection().await?;
	let tx = conn.transaction().await?;
	crate::metadata::register(&tx, &table, &name).await?;
	tx.commit().await?;
	Ok(table)
}

/**
 * Records the synced block as the chain's `lastProcessedHeight`, and whether the chain is
 * healthy. Its `targetHeight` is the head less the reorg-safe distance, the last block rindexer
 * indexes, and stays as it was when the head couldn't be read.
 */
async fn record_progress(
	indexer: &Indexer,
	chain: &Chain,
	table: &str,
	synced: u64,
	head: Option<u64>,
	healthy: bool,
) -> anyhow::Result<()> {
	let mut conn = indexer.db.raw_connection().await?;
	let tx = conn.transaction().await?;
	let target = head.map(|head| head.saturating_sub(chain.config.reorg_safe_distance).max(synced));
	crate::metadata::record_progress(&tx, table, synced, target, healthy).await?;
	tx.commit().await?;
	Ok(())
}
