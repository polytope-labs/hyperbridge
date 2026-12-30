use std::{
	future::Future,
	sync::{
		atomic::{AtomicU64, Ordering},
		Arc,
	},
	time::Duration,
};

use alloy::{
	network::{AnyNetwork, AnyRpcBlock, AnyTransactionReceipt},
	primitives::{Address, Bloom, BloomInput, Bytes, TxHash, B256, U64},
	providers::{DynProvider, Provider, ProviderBuilder},
	rpc::{
		client::ClientBuilder,
		types::{trace::parity::LocalizedTransactionTrace, Filter, Log},
	},
	transports::{
		http::Http,
		layers::{RateLimitRetryPolicy, RetryBackoffLayer, RetryPolicy},
		TransportError,
	},
};
use alloy_chains::Chain;
use async_trait::async_trait;
use rindexer::{
	event::RindexerEventFilter,
	layer_extensions::RpcLoggingLayer,
	notifications::ChainStateNotification,
	provider::{ChainProvider, JsonRpcCachedProvider, ProviderError},
};
use tokio::sync::{broadcast::Sender, Mutex};

use crate::{
	errors::is_answer,
	failover::Failover,
	head_poll::{self, HeadCache, HeadPoll},
	metrics::RpcLabels,
};

/** Public RPCs cap the addresses in one `eth_getLogs` (publicnode allows 10), so larger address
 * sets are split into concurrent requests, as rindexer's own fetcher does. */
const MAX_ADDRESSES_PER_REQUEST: usize = 10;

/**
 * Re-asks of a range whose tip block came back without our logs although the block's bloom
 * says it can have them, when the tip's logs asked by its hash don't settle it: they are there,
 * or the RPC takes no hash filter, or the request fails. Also the re-reads of a tip block a
 * node answers without. Each wait is 250 ms longer.
 */
const TIP_RETRIES: u32 = 2;
const TIP_RETRY_DELAY: Duration = Duration::from_millis(250);

/**
 * The blocks at the end of a window that reaches the tip which are checked one by one. With the
 * head read once per interval, a live window covers the blocks since the last read, about six
 * on a chain with sub-second blocks, and a wait for an RPC makes it longer. Windows up to this
 * long are also treated as short.
 */
const LIVE_WINDOW_BLOCKS: u64 = 32;

/**
 * How long one RPC gets to answer a call before the next is tried. rindexer's client retries a
 * rate limit or a 503 for over an hour without returning, so a load balancer with no healthy
 * node behind it would otherwise hold every call. It matches that client's request timeout.
 *
 * Two things a timeout leaves behind, both in rindexer's client, which this crate can't change:
 * alloy's retry layer counts each call it starts until it returns, so every call cut short adds
 * one for good, and past about 30 the node's later rate-limit retries wait longer; and a block
 * batch's spawned chunk requests keep running against that node.
 */
const ATTEMPT_TIMEOUT: Duration = Duration::from_secs(90);

/**
 * Wordings of an RPC whose head hasn't reached a range's last block: geth's, Nitro's and
 * reth's `-32602` answer when `toBlock` is past their head, and substrate-eth-rpc's. The range
 * is fine, so it is asked again once the node catches up, never shrunk. A load balancer whose
 * backends trail each other answers this for a window ending at a head another backend gave.
 */
const BEHIND_RANGE: &[&str] = &["extends beyond current head", "is beyond finalized head"];

/** How many of a range's retries for a node that hasn't reached it are logged at debug: a
 * node a block or two behind catches up within these. */
const QUIET_BEHIND_RETRIES: u32 = 2;

/** Infura's wording of its cap on the logs in one answer. It comes with -32005, the code of its
 * rate limits, which alloy retries. */
const RESULT_CAP: &str = "query returned more than";

/** Wordings of an RPC that limits the blocks one `eth_getLogs` may span, or the logs one
 * answer may hold, as Dwellir's, Infura's and Alchemy's caps. */
const RANGE_LIMITS: &[&str] = &[
	"this block range should work",
	"try with this block range",
	"block range is too wide",
	"limited to a",
	"block range too large",
	"exceeds max results",
	RESULT_CAP,
	"log response size exceeded",
];

/** alloy's retries of rate limits, except for [`RESULT_CAP`], which a retry can't meet. */
#[derive(Debug, Clone, Copy)]
struct LogRetries;

impl RetryPolicy for LogRetries {
	fn should_retry(&self, err: &TransportError) -> bool {
		!err.to_string().to_lowercase().contains(RESULT_CAP) &&
			RateLimitRetryPolicy::default().should_retry(err)
	}

	fn backoff_hint(&self, err: &TransportError) -> Option<Duration> {
		RateLimitRetryPolicy::default().backoff_hint(err)
	}
}

/** The clients of one RPC: rindexer's, and one for `eth_getLogs` that is set up the same but
 * retries by [`LogRetries`]. */
#[derive(Debug)]
pub struct RpcClient {
	rindexer: Arc<JsonRpcCachedProvider>,
	logs: DynProvider<AnyNetwork>,
}

impl RpcClient {
	pub fn new(
		rindexer: Arc<JsonRpcCachedProvider>,
		url: &str,
		chain_id: u64,
		compute_units_per_second: Option<u64>,
	) -> anyhow::Result<Self> {
		let http = alloy::transports::http::reqwest::Client::builder()
			.timeout(ATTEMPT_TIMEOUT)
			.build()?;
		let retries = RetryBackoffLayer::new_with_policy(
			5000,
			1000,
			compute_units_per_second.unwrap_or(660),
			LogRetries,
		);
		let client = ClientBuilder::default()
			.layer(retries)
			.layer(RpcLoggingLayer::new(chain_id, url.to_string()))
			.transport(Http::with_client(http, url.parse()?), false);
		let logs = ProviderBuilder::new().network::<AnyNetwork>().connect_client(client).erased();
		Ok(Self { rindexer, logs })
	}
}

impl std::ops::Deref for RpcClient {
	type Target = JsonRpcCachedProvider;

	fn deref(&self) -> &Self::Target {
		&self.rindexer
	}
}

/**
 * rindexer's provider, except that `eth_getLogs` asks for every topic the chain's handlers
 * subscribe to. rindexer then runs one stream per chain, and handlers see the chain's logs in
 * block order, as SubQuery delivered them.
 *
 * Every call goes through rindexer's own client, or for `eth_getLogs` one like it (see
 * [`RpcClient`]), which retries rate limits and times out. The chain has one per RPC URL, and a
 * call fails over between them: see [`Failover`]. Two cases rindexer's live loop can't recover
 * from are handled here: an error on a short range, and an empty answer for the tip block from
 * an RPC that hasn't caught up.
 */
#[derive(Debug)]
pub struct AllTopicsProvider {
	/** The clients for each of the chain's RPCs that answered at startup, with its
	 * position among the chain's URLs. */
	clients: Vec<(usize, RpcClient)>,
	failover: Failover,
	attempt_timeout: Duration,
	topics: Vec<B256>,
	reorg_safe_distance: u64,
	/** The highest tip block seen. A window that ends below it is history, with no tip to
	 * check. */
	tip_seen: AtomicU64,
	labels: RpcLabels,
	/** Whether the hint to configure the chain's `max_block_range` was logged. */
	range_limit_hinted: std::sync::atomic::AtomicBool,
	/** The head, read again once the chain's head-poll interval has passed. */
	head: Mutex<HeadCache>,
}

impl AllTopicsProvider {
	/** A provider over `clients`, of which there is at least one. */
	pub fn new(
		clients: Vec<(usize, RpcClient)>,
		topics: Vec<B256>,
		reorg_safe_distance: u64,
	) -> Self {
		assert!(!clients.is_empty(), "a chain needs an RPC");
		Self {
			clients,
			failover: Failover::default(),
			attempt_timeout: ATTEMPT_TIMEOUT,
			topics,
			reorg_safe_distance,
			tip_seen: AtomicU64::new(0),
			labels: Default::default(),
			range_limit_hinted: Default::default(),
			head: Mutex::new(HeadCache::new(HeadPoll::Fixed(Duration::ZERO))),
		}
	}

	/** Reads the head at most once per interval of `poll`. Without this, every call reads it. */
	pub fn with_head_poll(mut self, poll: HeadPoll) -> Self {
		self.head = Mutex::new(HeadCache::new(poll));
		self
	}

	/**
	 * Measures the chain's block time now and then for a measured head-poll interval: at once,
	 * every [`head_poll::REMEASURE_EVERY`] after, and [`head_poll::RETRY_MEASURE_AFTER`] after
	 * a failure. It runs on a task of its own, so no head read waits on it.
	 */
	pub fn spawn_block_time_measurement(self: &Arc<Self>) {
		let provider = self.clone();
		tokio::spawn(async move {
			loop {
				let next = provider.measure().await;
				tokio::time::sleep(next).await;
			}
		});
	}

	/** Measures the block time once, sets the interval from it, and says when to measure again. */
	async fn measure(&self) -> Duration {
		let block_time = match self.get_latest_block().await {
			Ok(Some(head)) => self.measure_block_time(&head).await,
			Ok(None) => None,
			Err(err) => {
				tracing::warn!("reading the head to measure the block time failed: {err}");
				None
			},
		};
		let mut head = self.head.lock().await;
		let next = head.measured(block_time);
		let (chain, interval) = (self.labels.chain(), head.interval());
		match block_time {
			Some(block_time) =>
				tracing::info!(chain, ?block_time, ?interval, "reading the head once per interval"),
			None => tracing::warn!(
				chain,
				?interval,
				"couldn't measure the block time, reading the head once per interval"
			),
		}
		next
	}

	/** Counts each request in the RPC metrics under `labels`, by the position of the client's
	 * URL among the chain's. */
	pub fn with_labels(mut self, labels: RpcLabels) -> Self {
		self.labels = labels;
		self
	}

	/**
	 * Says once that an RPC limits the blocks one `eth_getLogs` may span. rindexer finds the
	 * limit by failing and forgets it after each live window; `max_block_range` in the chain's
	 * config keeps every request within it.
	 */
	fn hint_range_limit(&self, from: u64, to: u64, err: &ProviderError) {
		if !self.range_limit_hinted.swap(true, Ordering::Relaxed) {
			let chain = self.labels.chain();
			let blocks = to - from + 1;
			tracing::warn!(
				chain,
				blocks,
				"an RPC refuses eth_getLogs over {blocks} blocks; set max_block_range for \
				 {chain} in the config to the RPC's limit, so requests stay within it: {err}"
			);
		}
	}

	/** Counts a request sent again to every client, after each failed it. */
	fn retry_all(&self, method: &str) {
		for (position, _) in &self.clients {
			self.labels.retry(*position, method);
		}
	}

	/** Counts a request sent again to the client that answered it last. */
	fn retry_current(&self, method: &str) {
		if let Some(index) = self.failover.order(self.clients.len()).next() {
			self.labels.retry(self.clients[index].0, method);
		}
	}

	/**
	 * Runs `call` with the client of the RPC that answered last, then with each other client in
	 * turn while it fails. The first to answer is tried first from then on. With several RPCs,
	 * each gets [`ATTEMPT_TIMEOUT`]. When none answers, the error is the first RPC's answer
	 * there was, such as a revert or a range limit, which says more than no answer.
	 */
	async fn first_answer<'a, T, F, Fut>(
		&'a self,
		method: &str,
		call: F,
	) -> Result<T, ProviderError>
	where
		F: Fn(&'a RpcClient) -> Fut,
		Fut: Future<Output = Result<T, ProviderError>>,
	{
		self.first_answer_calls(method, 1, call).await
	}

	/** [`Self::first_answer`] for a batch of `calls` calls, each counted as a request. */
	async fn first_answer_calls<'a, T, F, Fut>(
		&'a self,
		method: &str,
		calls: usize,
		call: F,
	) -> Result<T, ProviderError>
	where
		F: Fn(&'a RpcClient) -> Fut,
		Fut: Future<Output = Result<T, ProviderError>>,
	{
		let several = self.clients.len() > 1;
		let mut failure: Option<ProviderError> = None;
		let order: Vec<usize> = self.failover.order(self.clients.len()).collect();
		for (attempt, &index) in order.iter().enumerate() {
			let (position, client) = &self.clients[index];
			for _ in 0..calls.max(1) {
				self.labels.request(*position, method);
			}
			let result = match several {
				false => call(client).await,
				true => tokio::time::timeout(self.attempt_timeout, call(client))
					.await
					.unwrap_or_else(|_| {
						Err(ProviderError::CustomError(format!(
							"no answer in {:?}",
							self.attempt_timeout
						)))
					}),
			};
			match result {
				Ok(value) => {
					self.failover.answered(index);
					return Ok(value);
				},
				Err(err) => {
					self.labels.error(*position, method);
					if attempt + 1 < order.len() {
						self.labels.retry(*position, method);
					}
					if several {
						tracing::warn!(rpc = position, "RPC failed, trying the next: {err}");
					}
					let answered = |err: &ProviderError| matches!(err, ProviderError::RequestFailed(err) if is_answer(err));
					if failure.as_ref().is_none_or(|kept| !answered(kept) && answered(&err)) {
						failure = Some(err);
					}
				},
			}
		}
		Err(failure.expect("a chain has an RPC"))
	}

	/**
	 * The logs `addresses` have from `from` to `to`. A short range an RPC says is too long is
	 * fetched in halves: handed back to rindexer, it could stop the stream (see [`is_short`]).
	 * A single block with more logs than the RPC returns at once is asked for half the
	 * addresses at a time.
	 */
	async fn range_logs(
		&self,
		addresses: &[Address],
		from: u64,
		to: u64,
		short: bool,
		window: &[Arc<AnyRpcBlock>],
	) -> Result<Vec<Log>, ProviderError> {
		let mut ranges = vec![(addresses, from, to)];
		let mut logs = vec![];
		while let Some((addresses, from, to)) = ranges.pop() {
			match self.request_logs(addresses, from, to, short, window).await {
				Ok(found) => logs.extend(found),
				Err(err) if short && splittable(addresses, from, to) && limits_the_range(&err) => {
					self.hint_range_limit(from, to, &err);
					self.retry_all("eth_getLogs");
					if from < to {
						let middle = from + (to - from) / 2;
						ranges.push((addresses, middle + 1, to));
						ranges.push((addresses, from, middle));
					} else {
						let (first, second) = addresses.split_at(addresses.len() / 2);
						ranges.push((second, from, to));
						ranges.push((first, from, to));
					}
				},
				Err(err) => {
					if limits_the_range(&err) {
						self.hint_range_limit(from, to, &err);
					}
					return Err(err);
				},
			}
		}
		Ok(logs)
	}

	/**
	 * One request's logs. On a short range, errors are retried here instead of returned, after
	 * 1 s, doubling up to 16 s, except a range limit that splitting can still meet. An RPC that
	 * hasn't reached the range's last block is waited for the same way on any range: handed
	 * back, rindexer would shrink a range that was never too long.
	 *
	 * Each block of `window` in the range whose bloom says it can have our logs, and that the
	 * answer has none in, is suspect: a node behind it answered. Asked by their hashes, the
	 * suspect blocks settle it. Without logs there, the blooms matched other logs and the
	 * answer stands. With logs, the range is asked again, as another answer can come from a
	 * node that has them, and after [`TIP_RETRIES`] the hashes' answers supply them.
	 */
	async fn request_logs(
		&self,
		addresses: &[Address],
		from: u64,
		to: u64,
		short: bool,
		window: &[Arc<AnyRpcBlock>],
	) -> Result<Vec<Log>, ProviderError> {
		let request = Filter::new()
			.address(addresses.to_vec())
			.event_signature(self.topics.clone())
			.from_block(from)
			.to_block(to);
		let checked: Vec<&AnyRpcBlock> = window
			.iter()
			.map(|block| &**block)
			.filter(|block| (from..=to).contains(&block.header.number))
			.collect();
		let (mut errors, mut tip_checks, mut behind) = (0u32, 0u32, 0u32);
		loop {
			let answer = self
				.first_answer("eth_getLogs", |client| {
					let request = &request;
					async move { Ok(client.logs.get_logs(request).await?) }
				})
				.await;
			match answer {
				Ok(mut logs) => {
					let suspects: Vec<&AnyRpcBlock> = checked
						.iter()
						.copied()
						.filter(|block| {
							let (bloom, number) = (&block.header.logs_bloom, block.header.number);
							lacks_block_logs(bloom, number, addresses, &self.topics, &logs)
						})
						.collect();
					if suspects.is_empty() {
						return Ok(logs);
					}
					tip_checks += 1;
					let by_hash = futures::future::join_all(
						suspects.iter().map(|block| self.tip_logs(addresses, block)),
					)
					.await;
					// The blooms matched other logs, so the blocks have none of ours.
					let none_of_ours = |answer: &Result<Option<Vec<Log>>, ProviderError>| matches!(answer, Ok(Some(found)) if found.is_empty());
					if by_hash.iter().all(none_of_ours) {
						return Ok(logs);
					}
					if tip_checks <= TIP_RETRIES {
						// A node behind the tip answered the range. Another answer can come from
						// a node with the blocks, and so with the whole range.
						match by_hash.iter().find_map(|answer| answer.as_ref().err()) {
							Some(err) => tracing::warn!(
								to,
								"a block's logs by hash failed; asking again: {err}"
							),
							None if by_hash.iter().any(|answer| matches!(answer, Ok(Some(_)))) =>
								tracing::warn!(
									to,
									"eth_getLogs missed logs in the window; asking again"
								),
							None => {},
						}
						self.retry_current("eth_getLogs");
						tokio::time::sleep(TIP_RETRY_DELAY * tip_checks).await;
						continue;
					}
					// The range kept missing them, so the hashes' answers supply the logs of each
					// block not replaced since it was read. Nothing else settled, so the rest of
					// the answer stands, as rindexer took it.
					for (block, answer) in suspects.iter().zip(by_hash) {
						let Ok(Some(found)) = answer else { continue };
						if found.is_empty() {
							continue;
						}
						let replaced = self
							.block_at(block.header.number)
							.await
							.is_some_and(|now| now.header.hash != block.header.hash);
						if !replaced {
							logs.extend(found);
						}
					}
					return Ok(logs);
				},
				Err(err) if is_behind_range(&err) => {
					self.retry_all("eth_getLogs");
					behind += 1;
					let delay = retry_delay(behind);
					if behind <= QUIET_BEHIND_RETRIES {
						tracing::debug!(
							from,
							to,
							"the RPC hasn't reached block {to}, asking again in {delay:?}: {err}"
						);
					} else {
						tracing::warn!(from, to, "the RPC still hasn't reached block {to}, asking again in {delay:?}: {err}");
					}
					tokio::time::sleep(delay).await;
				},
				Err(err)
					if short && !(splittable(addresses, from, to) && limits_the_range(&err)) =>
				{
					self.retry_all("eth_getLogs");
					errors += 1;
					let delay = retry_delay(errors);
					tracing::warn!(from, to, "eth_getLogs failed, retrying in {delay:?}: {err}");
					tokio::time::sleep(delay).await;
				},
				Err(err) => return Err(err),
			}
		}
	}

	/**
	 * A block's logs, asked by its hash. A node without the block fails such a request
	 * (EIP-234) instead of answering empty, so an answer is definitive. `None` when the RPC
	 * takes no hash filter, as substrate-eth-rpc, which refuses a range past its head instead.
	 */
	async fn tip_logs(
		&self,
		addresses: &[Address],
		block: &AnyRpcBlock,
	) -> Result<Option<Vec<Log>>, ProviderError> {
		let request = Filter::new()
			.address(addresses.to_vec())
			.event_signature(self.topics.clone())
			.at_block_hash(block.header.hash);
		let answer = self
			.first_answer("eth_getLogs", |client| {
				let request = &request;
				async move { Ok(client.logs.get_logs(request).await?) }
			})
			.await;
		match answer {
			Ok(logs) => Ok(Some(logs)),
			Err(err) if refuses_hash_filters(&err) => Ok(None),
			Err(err) => Err(err),
		}
	}

	/**
	 * Block `to`, for the tip check. rindexer has just read it as the head, which is kept for
	 * the chain's head-poll interval, so the head is usually it. When the head has moved on, or
	 * came from a node behind it, the block is read by its number.
	 *
	 * Without the block there is no check, and a node behind the tip could answer the range
	 * empty. So a short range, live windows included, waits for the block, as it waits out a
	 * failed `eth_getLogs`, and a longer one fails.
	 */
	async fn tip_block(&self, to: u64, short: bool) -> Result<Arc<AnyRpcBlock>, ProviderError> {
		if let Ok(Some(head)) = self.get_latest_block().await {
			if head.header.number == to {
				return Ok(head);
			}
		}
		let mut misses = 0u32;
		loop {
			if let Some(block) = self.block_at(to).await {
				return Ok(block);
			}
			if !short {
				return Err(ProviderError::CustomError(format!("no RPC has the tip block {to}")));
			}
			self.retry_all("eth_getBlockByNumber");
			misses += 1;
			let delay = retry_delay(misses);
			tracing::warn!(to, "no RPC has the tip block, reading it again in {delay:?}");
			tokio::time::sleep(delay).await;
		}
	}

	/**
	 * Blocks `from` to `to`, for the check of a window's last blocks. They are read in one
	 * batch, and a node behind them answers without some, so the batch is asked again up to
	 * [`TIP_RETRIES`] times, 250 ms longer each wait. Blocks still missing, or every block when
	 * the RPC fails the batch, as one that takes no batches does, are then read one by one. A
	 * block no RPC has goes unchecked, as every block before the tip was before live windows
	 * were checked block by block, so the live loop never waits on it for long.
	 */
	async fn window_blocks(&self, from: u64, to: u64) -> Vec<Arc<AnyRpcBlock>> {
		let mut blocks = std::collections::BTreeMap::<u64, Arc<AnyRpcBlock>>::new();
		let missing = |blocks: &std::collections::BTreeMap<u64, Arc<AnyRpcBlock>>| {
			(from..=to).filter(|number| !blocks.contains_key(number)).collect::<Vec<_>>()
		};
		for attempt in 1..=TIP_RETRIES + 1 {
			let numbers: Vec<U64> = missing(&blocks).into_iter().map(U64::from).collect();
			let answer = self
				.first_answer_calls("eth_getBlockByNumber", numbers.len(), |client| {
					client.get_block_by_number_batch(&numbers, false)
				})
				.await;
			match answer {
				Ok(found) => blocks.extend(
					found
						.into_iter()
						.filter(|block| (from..=to).contains(&block.header.number))
						.map(|block| (block.header.number, Arc::new(block))),
				),
				Err(err) => {
					tracing::warn!(
						from,
						to,
						"reading the window's blocks in a batch failed: {err}"
					);
					break;
				},
			}
			if missing(&blocks).is_empty() {
				return blocks.into_values().collect();
			}
			if attempt <= TIP_RETRIES {
				self.retry_all("eth_getBlockByNumber");
				tokio::time::sleep(TIP_RETRY_DELAY * attempt).await;
			}
		}
		let missing = missing(&blocks);
		let read = futures::future::join_all(missing.iter().map(|number| self.block_at(*number)));
		blocks.extend(read.await.into_iter().flatten().map(|block| (block.header.number, block)));
		let unchecked = (to - from + 1) as usize - blocks.len();
		if unchecked > 0 {
			tracing::warn!(
				from,
				to,
				unchecked,
				"no RPC has some of the window's blocks, so their logs go unchecked"
			);
		}
		blocks.into_values().collect()
	}

	/**
	 * The chain's average block time over the [`head_poll::SAMPLE_BLOCKS`] blocks up to `head`,
	 * from their timestamps. `None` when the earlier block can't be read.
	 */
	async fn measure_block_time(&self, head: &AnyRpcBlock) -> Option<Duration> {
		let number = head.header.number.saturating_sub(head_poll::SAMPLE_BLOCKS);
		let sample = self
			.first_answer("eth_getBlockByNumber", |client| async move {
				Ok(client.get_inner_provider().get_block_by_number(number.into()).await?)
			})
			.await;
		match sample {
			Ok(Some(sample)) => head_poll::block_time(head, &sample),
			Ok(None) => {
				tracing::warn!(number, "no RPC has the block to measure the block time with");
				None
			},
			Err(err) => {
				tracing::warn!(
					number,
					"reading the block to measure the block time with failed: {err}"
				);
				None
			},
		}
	}

	/**
	 * Block `number`, read by its number. A node behind it answers without it, which counts as
	 * a failure, so the next RPC is asked. The block is read again up to [`TIP_RETRIES`] times.
	 */
	async fn block_at(&self, number: u64) -> Option<Arc<AnyRpcBlock>> {
		for attempt in 1..=TIP_RETRIES + 1 {
			let answer = self
				.first_answer("eth_getBlockByNumber", |client| async move {
					let block =
						client.get_inner_provider().get_block_by_number(number.into()).await?;
					block.map(Arc::new).ok_or_else(|| {
						ProviderError::CustomError(format!("block {number} not found"))
					})
				})
				.await;
			match answer {
				Ok(block) => return Some(block),
				Err(err) => tracing::warn!(number, "reading the block failed: {err}"),
			}
			if attempt <= TIP_RETRIES {
				self.retry_all("eth_getBlockByNumber");
				tokio::time::sleep(TIP_RETRY_DELAY * attempt).await;
			}
		}
		None
	}
}

/** The wait before a short range's retry after this many failures: 1 s, doubling up to 16 s. */
fn retry_delay(failures: u32) -> Duration {
	Duration::from_secs(1 << (failures.clamp(1, 5) - 1))
}

/** Whether an RPC refused an `eth_getLogs` by block hash as a filter it doesn't take. */
fn refuses_hash_filters(err: &ProviderError) -> bool {
	let ProviderError::RequestFailed(err) = err else { return false };
	err.as_error_resp().is_some_and(|answer| {
		let message = answer.message.to_lowercase();
		answer.code == -32602 &&
			(message.contains("not supported") || message.contains("blockhash"))
	})
}

/**
 * Whether rindexer can't recover from an error on this range (v0.43.4, `fetch_logs.rs`).
 * After a live error, rindexer caps its head a little past the range's start until a fetch
 * succeeds: at a step from its fallback table, or two blocks for a one-block range. It only
 * fetches below that cap less the reorg-safe distance, so after an error on a range about as
 * short as twice that distance it never fetches again. With no distance, a one-block range's
 * cap passes the head, and an empty answer then skips the blocks up to it. This covers every
 * distance under 76; the configs use at most 24. Live windows can be longer, since the head is
 * read once per interval, and `get_logs` treats every one up to [`LIVE_WINDOW_BLOCKS`] as short
 * too. History ranges are longer, and their errors go back to rindexer, which shrinks the
 * range.
 */
fn is_short(from: u64, to: u64, reorg_safe_distance: u64) -> bool {
	to.saturating_sub(from) < 2 * (reorg_safe_distance + 2)
}

/** Whether a request over a range limit can still be split, by blocks or else by addresses. */
fn splittable(addresses: &[Address], from: u64, to: u64) -> bool {
	from < to || addresses.len() > 1
}

/** Whether an `eth_getLogs` error says the request spans too many blocks or logs. */
fn limits_the_range(err: &ProviderError) -> bool {
	let text = error_text(err);
	RANGE_LIMITS.iter().any(|limit| text.contains(limit))
}

/** Whether an `eth_getLogs` error says the RPC hasn't reached the range's last block. */
fn is_behind_range(err: &ProviderError) -> bool {
	let text = error_text(err);
	BEHIND_RANGE.iter().any(|behind| text.contains(behind))
}

/** An RPC error's message and data, lowercased. */
fn error_text(err: &ProviderError) -> String {
	let text = match err {
		ProviderError::RequestFailed(err) => match err.as_error_resp() {
			Some(answer) => {
				let data = answer.data.as_ref().map(|data| data.get()).unwrap_or_default();
				format!("{} {data}", answer.message)
			},
			None => err.to_string(),
		},
		other => other.to_string(),
	};
	text.to_lowercase()
}

/**
 * Whether `logs` has none in block `number` although its bloom says `addresses` can have logs
 * with `topics` there. A bloom has no false negatives, so the likely reason is an RPC that
 * hasn't caught up, such as one backend of a load balancer.
 */
fn lacks_block_logs(
	bloom: &Bloom,
	number: u64,
	addresses: &[Address],
	topics: &[B256],
	logs: &[Log],
) -> bool {
	let has = |bytes: &[u8]| bloom.contains_input(BloomInput::Raw(bytes));
	let may_have_logs = addresses.iter().any(|address| has(address.as_slice())) &&
		topics.iter().any(|topic| has(topic.as_slice()));
	may_have_logs && !logs.iter().any(|log| log.block_number == Some(number))
}

#[async_trait]
impl ChainProvider for AllTopicsProvider {
	fn chain(&self) -> Chain {
		self.clients[0].1.chain()
	}

	fn max_block_range(&self) -> Option<U64> {
		self.clients[0].1.max_block_range()
	}

	fn chain_state_notification(&self) -> Option<Sender<ChainStateNotification>> {
		self.clients[0].1.chain_state_notification()
	}

	/**
	 * The head, read from an RPC once the chain's head-poll interval has passed since the last
	 * read. Calls in between, rindexer's live loop every 200 ms and the tip check, get the head
	 * last read, and send no request. Concurrent calls wait for the one read. A head below the
	 * highest read, from a node behind it, is read again on the next call (see
	 * [`HeadCache::store`]). A measured interval is set by
	 * [`Self::spawn_block_time_measurement`].
	 */
	async fn get_latest_block(&self) -> Result<Option<Arc<AnyRpcBlock>>, ProviderError> {
		let mut head = self.head.lock().await;
		if let Some(block) = head.fresh() {
			return Ok(Some(block));
		}
		let block = self
			.first_answer("eth_getBlockByNumber", |client| client.get_latest_block())
			.await?;
		if let Some(block) = &block {
			self.tip_seen.fetch_max(block.header.number, Ordering::Relaxed);
			head.store(block.clone());
		}
		Ok(block)
	}

	async fn get_block_number(&self) -> Result<U64, ProviderError> {
		self.first_answer("eth_blockNumber", |client| client.get_block_number()).await
	}

	async fn get_logs(&self, filter: &RindexerEventFilter) -> Result<Vec<Log>, ProviderError> {
		let mut addresses: Vec<_> = match filter.contract_addresses().await {
			Some(addresses) if addresses.is_empty() => return Ok(vec![]),
			Some(addresses) => addresses.into_iter().collect(),
			None =>
				return Err(ProviderError::CustomError(
					"refusing an eth_getLogs with no address filter".into(),
				)),
		};
		addresses.sort();
		let (from, to) = (filter.from_block().to::<u64>(), filter.to_block().to::<u64>());
		// A window that reaches the tip, which an RPC behind it answers without its last blocks,
		// at any length. History windows end below the tip seen, and skip the lookup. The last
		// `LIVE_WINDOW_BLOCKS` blocks of a window that reaches the tip are checked one by one, and
		// a live window's errors are retried here, as a short range's.
		let reaches_tip = to >= self.tip_seen.load(Ordering::Relaxed);
		let live = reaches_tip && to - from < LIVE_WINDOW_BLOCKS;
		let short = live || is_short(from, to, self.reorg_safe_distance);
		let mut window = vec![];
		if reaches_tip {
			let first = from.max((to + 1).saturating_sub(LIVE_WINDOW_BLOCKS));
			if first < to {
				window = self.window_blocks(first, to - 1).await;
			}
			window.push(self.tip_block(to, short).await?);
		}
		let requests = addresses
			.chunks(MAX_ADDRESSES_PER_REQUEST)
			.map(|chunk| self.range_logs(chunk, from, to, short, &window));
		let mut logs: Vec<Log> = futures::future::try_join_all(requests).await?.concat();
		logs.sort_by_key(|log| (log.block_number, log.log_index));
		Ok(logs)
	}

	async fn get_block_by_number_batch(
		&self,
		block_numbers: &[U64],
		include_txs: bool,
	) -> Result<Vec<AnyRpcBlock>, ProviderError> {
		self.first_answer_calls("eth_getBlockByNumber", block_numbers.len(), |client| {
			client.get_block_by_number_batch(block_numbers, include_txs)
		})
		.await
	}

	async fn get_block_by_number_batch_with_size(
		&self,
		block_numbers: &[U64],
		include_txs: bool,
		rpc_batch_size: Option<usize>,
	) -> Result<Vec<AnyRpcBlock>, ProviderError> {
		self.first_answer_calls("eth_getBlockByNumber", block_numbers.len(), |client| {
			client.get_block_by_number_batch_with_size(block_numbers, include_txs, rpc_batch_size)
		})
		.await
	}

	async fn get_tx_receipts_batch(
		&self,
		hashes: &[TxHash],
	) -> Result<Vec<AnyTransactionReceipt>, ProviderError> {
		self.first_answer_calls("eth_getTransactionReceipt", hashes.len(), |client| {
			client.get_tx_receipts_batch(hashes)
		})
		.await
	}

	async fn trace_block(
		&self,
		block_number: U64,
	) -> Result<Vec<LocalizedTransactionTrace>, ProviderError> {
		self.first_answer("trace_block", |client| client.trace_block(block_number))
			.await
	}

	async fn debug_trace_block_by_number(
		&self,
		block_number: U64,
	) -> Result<Vec<LocalizedTransactionTrace>, ProviderError> {
		self.first_answer("debug_traceBlockByNumber", |client| {
			client.debug_trace_block_by_number(block_number)
		})
		.await
	}

	async fn eth_call(
		&self,
		to: alloy::primitives::Address,
		data: Bytes,
		block_number: u64,
	) -> Result<String, ProviderError> {
		self.first_answer("eth_call", |client| client.eth_call(to, data.clone(), block_number))
			.await
	}

	async fn eth_call_latest(
		&self,
		to: alloy::primitives::Address,
		data: Bytes,
	) -> Result<String, ProviderError> {
		self.first_answer("eth_call", |client| client.eth_call_latest(to, data.clone()))
			.await
	}
}

#[cfg(test)]
mod tests {
	use std::sync::atomic::AtomicUsize;

	use alloy::rpc::types::ValueOrArray;
	use rindexer::event::contract_setup::AddressDetails;

	use super::*;
	use crate::failover::tests::{MockRpc, Reply};

	/**
	 * Where rindexer v0.43.4 caps its head, past `from`, after an error on `[from, from +
	 * span]` that names no range: its fallback table's step (`FallbackBlockRange`), one lower
	 * when it equals the span, or two blocks for a one-block range (`halved_block_number`).
	 */
	fn rindexer_cap(span: u64) -> u64 {
		const STEPS: [u64; 14] = [5000, 500, 75, 50, 45, 40, 35, 30, 25, 20, 15, 10, 5, 1];
		if span == 0 {
			return 2;
		}
		let index = STEPS.iter().position(|step| span >= *step).expect("1 is a step");
		match STEPS[index] == span {
			true => STEPS.get(index + 1).copied().unwrap_or(1),
			false => STEPS[index],
		}
	}

	/** Whether rindexer then stops fetching for good, or fetches past the last block it may. */
	fn rindexer_cannot_recover(span: u64, reorg_safe_distance: u64) -> bool {
		let cap = rindexer_cap(span);
		cap < reorg_safe_distance || cap > span + reorg_safe_distance
	}

	#[test]
	fn the_cap_model_matches_rindexers_own_tests() {
		// fetch_logs.rs: (600, 603) is retried as (600, 601), and an unknown error on
		// (100, 10100) as (100, 5100).
		assert_eq!(rindexer_cap(3), 1);
		assert_eq!(rindexer_cap(10_000), 5000);
		assert_eq!(rindexer_cap(0), 2);
	}

	#[test]
	fn every_range_rindexer_cannot_recover_from_is_short() {
		for distance in 0..76 {
			for span in 0..6000 {
				if rindexer_cannot_recover(span, distance) {
					assert!(
						is_short(1_000, 1_000 + span, distance),
						"span {span}, distance {distance}"
					);
				}
			}
			// History ranges are far longer, and keep rindexer's range shrinking.
			assert!(!is_short(0, 5_000, distance));
		}
	}

	async fn client(url: &str) -> (usize, RpcClient) {
		let headers = rindexer::HeaderMap::new();
		let client =
			rindexer::provider::create_client(url, 1, None, None, None, headers, None, None);
		(0, RpcClient::new(client.await.unwrap(), url, 1, None).unwrap())
	}

	#[tokio::test]
	async fn calls_move_past_an_rpc_that_went_down() {
		let first = MockRpc::start(Reply::Result("0x1")).await;
		let second = MockRpc::start(Reply::Result("0x1")).await;
		let clients = vec![client(&first.url).await, client(&second.url).await];
		// The first RPC answered at startup, then went down.
		first.server.abort();
		let _ = first.server.await;
		let provider = AllTopicsProvider::new(clients, vec![], 0);
		assert_eq!(provider.get_block_number().await.unwrap(), U64::from(1));
		assert_eq!(provider.failover.order(2).collect::<Vec<_>>(), [1, 0]);
	}

	#[tokio::test]
	async fn calls_move_past_an_rpc_whose_answers_rindexer_keeps_retrying() {
		let first = MockRpc::start(Reply::Result("0x1")).await;
		let second = MockRpc::start(Reply::Result("0x1")).await;
		let clients = vec![client(&first.url).await, client(&second.url).await];
		// A load balancer with no node behind it: rindexer's client retries its 503s for an hour.
		first.set(Reply::Status(503));
		let mut provider = AllTopicsProvider::new(clients, vec![], 0);
		// Long enough for the healthy node on a busy machine, well short of rindexer's retries.
		provider.attempt_timeout = Duration::from_secs(2);
		assert_eq!(provider.get_block_number().await.unwrap(), U64::from(1));
		assert_eq!(provider.failover.order(2).collect::<Vec<_>>(), [1, 0]);
	}

	#[tokio::test]
	async fn with_no_rpc_answering_well_the_answer_beats_no_answer() {
		let first = MockRpc::start(Reply::Result("0x1")).await;
		let second = MockRpc::start(Reply::Result("0x1")).await;
		let clients = vec![client(&first.url).await, client(&second.url).await];
		first.server.abort();
		let _ = first.server.await;
		second.set(Reply::Error(-32602, "invalid params"));
		let provider = AllTopicsProvider::new(clients, vec![], 0);
		// The first RPC is tried first and doesn't answer; the second's answer is the error.
		let err = provider.get_block_number().await.unwrap_err();
		let answered =
			matches!(&err, ProviderError::RequestFailed(err) if err.as_error_resp().is_some());
		assert!(answered, "{err}");
	}

	#[tokio::test]
	async fn a_short_range_an_rpc_says_is_too_long_is_fetched_in_halves() {
		let limited = MockRpc::start(Reply::LogsWithin(3)).await;
		let provider = AllTopicsProvider::new(vec![client(&limited.url).await], vec![], 4);
		let address = [Address::repeat_byte(0x11)];
		assert!(is_short(100, 109, 4));
		let logs = tokio::time::timeout(
			Duration::from_secs(10),
			provider.range_logs(&address, 100, 109, true, &[]),
		)
		.await
		.expect("halving meets the limit");
		assert!(logs.unwrap().is_empty());
		// A history range goes back to rindexer, which shrinks it itself.
		assert!(provider.range_logs(&address, 0, 5_000, false, &[]).await.is_err());
	}

	/**
	 * An RPC that caps the logs of one answer, as Dwellir's 20,000, gets a short range in
	 * halves and then a block over the cap half its addresses at a time.
	 */
	#[tokio::test]
	async fn a_short_range_over_an_rpcs_result_cap_is_split_until_it_fits() {
		let capped = MockRpc::start(Reply::ResultsWithin(1)).await;
		let provider = AllTopicsProvider::new(vec![client(&capped.url).await], vec![], 4);
		let addresses = [Address::repeat_byte(0x11), Address::repeat_byte(0x22)];
		let logs = tokio::time::timeout(
			Duration::from_secs(10),
			provider.range_logs(&addresses, 100, 109, true, &[]),
		)
		.await
		.expect("splitting meets the cap");
		assert!(logs.unwrap().is_empty());
	}

	/**
	 * Infura's result cap comes with the code of a rate limit, which the client would retry for
	 * over an hour. It is returned at once instead, while a rate limit is still retried.
	 */
	#[tokio::test]
	async fn a_result_cap_sent_as_a_rate_limit_is_returned() {
		let rpc = MockRpc::start(Reply::Result("0x1")).await;
		let provider = AllTopicsProvider::new(vec![client(&rpc.url).await], vec![], 0);
		rpc.set(Reply::Error(-32005, "query returned more than 10000 results"));
		let address = [Address::repeat_byte(0x11)];
		let err = tokio::time::timeout(
			Duration::from_secs(10),
			provider.range_logs(&address, 0, 5_000, false, &[]),
		)
		.await
		.expect("the client doesn't retry it")
		.unwrap_err();
		assert!(limits_the_range(&err), "{err}");

		let limited = serde_json::from_str(r#"{"code":-32005,"message":"rate limit exceeded"}"#);
		assert!(LogRetries.should_retry(&TransportError::ErrorResp(limited.unwrap())));
	}

	/**
	 * An RPC behind a range's last block, as a load balancer's trailing backend answers, is
	 * asked again until it has caught up, on a range of any length. rindexer would shrink it.
	 */
	#[tokio::test]
	async fn a_range_past_the_rpcs_head_waits_for_it() {
		for (code, message) in [
			(-32602, "block range extends beyond current head block"),
			(-32000, "toBlock 0x1388 is beyond finalized head 0x1380"),
		] {
			let rpc = MockRpc::start(Reply::Result("0x1")).await;
			let provider = AllTopicsProvider::new(vec![client(&rpc.url).await], vec![], 0);
			rpc.set(Reply::Error(code, message));
			let address = [Address::repeat_byte(0x11)];
			assert!(!is_short(0, 5_000, 0));
			let fetch = provider.range_logs(&address, 0, 5_000, false, &[]);
			let catch_up = async {
				tokio::time::sleep(Duration::from_millis(1_500)).await;
				rpc.set(Reply::Body(r#"{"result":[]}"#));
			};
			let (logs, ()) = tokio::time::timeout(Duration::from_secs(10), async {
				tokio::join!(fetch, catch_up)
			})
			.await
			.expect("asked again once the node caught up");
			assert!(logs.unwrap().is_empty(), "{message}");
		}
		// It is not a range limit, so it isn't halved.
		let behind = ProviderError::CustomError("block range extends beyond current head".into());
		assert!(!limits_the_range(&behind) && is_behind_range(&behind));
	}

	/** A tip block whose bloom holds `address` and `topic`. */
	fn tip_block(number: u64, address: Address, topic: B256) -> AnyRpcBlock {
		block_with_hash(number, B256::repeat_byte(0x77), address, topic)
	}

	fn block_with_hash(number: u64, hash: B256, address: Address, topic: B256) -> AnyRpcBlock {
		let mut bloom = Bloom::default();
		bloom.accrue(BloomInput::Raw(address.as_slice()));
		bloom.accrue(BloomInput::Raw(topic.as_slice()));
		let zero = B256::ZERO;
		serde_json::from_value(serde_json::json!({
			"hash": hash, "parentHash": zero, "sha3Uncles": zero,
			"miner": Address::ZERO, "stateRoot": zero, "transactionsRoot": zero,
			"receiptsRoot": zero, "logsBloom": bloom, "difficulty": "0x0",
			"number": format!("{number:#x}"), "gasLimit": "0x0", "gasUsed": "0x0",
			"timestamp": "0x0", "extraData": "0x", "mixHash": zero,
			"nonce": "0x0000000000000000", "transactions": [], "uncles": [],
		}))
		.unwrap()
	}

	/** One log of `address` with `topic` in `tip`, as an RPC sends it. */
	fn tip_log(tip: &AnyRpcBlock, address: Address, topic: B256) -> &'static str {
		let log = serde_json::json!({
			"address": address, "topics": [topic], "data": "0x",
			"blockNumber": format!("{:#x}", tip.header.number), "blockHash": tip.header.hash,
			"transactionHash": B256::repeat_byte(0x88), "transactionIndex": "0x0",
			"logIndex": "0x0", "removed": false,
		});
		Box::leak(log.to_string().into_boxed_str())
	}

	fn leak_json(block: &AnyRpcBlock) -> &'static str {
		Box::leak(serde_json::to_string(block).unwrap().into_boxed_str())
	}

	/**
	 * A tip check against an RPC whose range answers miss the tip's logs `misses` times. When
	 * `replaced`, another block now has the tip's height.
	 */
	async fn tip_check(
		misses: usize,
		hash_error: Option<(i64, &'static str)>,
		replaced: bool,
	) -> (usize, usize) {
		let (address, topic) = (Address::repeat_byte(0x11), B256::repeat_byte(0x22));
		let tip = tip_block(10, address, topic);
		let canonical = match replaced {
			true => leak_json(&block_with_hash(10, B256::repeat_byte(0x99), address, topic)),
			false => leak_json(&tip),
		};
		let misses = Arc::new(AtomicUsize::new(misses));
		let log = tip_log(&tip, address, topic);
		let reply = Reply::TipLogs { log, misses: misses.clone(), hash_error, canonical };
		let rpc = MockRpc::start(reply).await;
		let provider = AllTopicsProvider::new(vec![client(&rpc.url).await], vec![topic], 0);
		let logs = tokio::time::timeout(
			Duration::from_secs(20),
			provider.range_logs(&[address], 9, 10, true, &[Arc::new(tip.clone())]),
		)
		.await
		.expect("the tip check ends")
		.unwrap();
		(logs.len(), misses.load(Ordering::SeqCst))
	}

	/**
	 * A node behind the tip answers the range without the tip's logs. Asked by hash, the tip
	 * has them, so the range is asked again, and the next answer has them.
	 */
	#[tokio::test]
	async fn a_range_answer_missing_the_tips_logs_is_asked_again() {
		assert_eq!(tip_check(1, None, false).await, (1, 0));
	}

	/**
	 * After two more answers without them, the tip's logs come from the hash's answer. Not if
	 * another block has the tip's height by then: the range's answers had it right.
	 */
	#[tokio::test]
	async fn a_range_that_keeps_missing_the_tips_logs_takes_them_by_hash() {
		assert_eq!(tip_check(10, None, false).await, (1, 7), "the range was asked three times");
		assert_eq!(tip_check(10, None, true).await, (0, 7));
	}

	/**
	 * An RPC that takes no hash filter, or fails the request in a way not known, gets the range
	 * asked twice more, then its answer stands.
	 */
	#[tokio::test]
	async fn an_unsettled_tip_is_asked_twice_more() {
		let refused = (-32602, "blockHash filter not supported");
		assert_eq!(tip_check(5, Some(refused), false).await, (0, 2));
		assert_eq!(tip_check(5, Some((-32000, "unknown block")), false).await, (0, 2));
	}

	/**
	 * With no interval configured, the head is read once per six measured blocks. The
	 * measurement reads a block 100 back, and reads within the interval send nothing.
	 */
	#[tokio::test]
	async fn the_head_is_read_once_per_measured_interval() {
		let reads = Arc::new(AtomicUsize::new(0));
		let reply = Reply::Chain { head: 1_000, block_ms: 250, reads: reads.clone() };
		let rpc = MockRpc::start(reply).await;
		let provider = AllTopicsProvider::new(vec![client(&rpc.url).await], vec![], 0)
			.with_head_poll(HeadPoll::Measured);
		assert_eq!(provider.measure().await, head_poll::REMEASURE_EVERY);
		assert_eq!(reads.load(Ordering::SeqCst), 2, "the head and the block measured against");
		assert_eq!(provider.head.lock().await.interval(), Duration::from_millis(1_500));
		for _ in 0..5 {
			let head = provider.get_latest_block().await.unwrap().unwrap();
			assert_eq!(head.header.number, 1_000);
		}
		assert_eq!(reads.load(Ordering::SeqCst), 2, "reads within the interval send nothing");
		tokio::time::sleep(Duration::from_millis(1_600)).await;
		provider.get_latest_block().await.unwrap();
		assert_eq!(reads.load(Ordering::SeqCst), 3, "read again after the interval");
	}

	/** A configured interval is used as it is, with nothing measured. */
	#[tokio::test]
	async fn a_configured_interval_is_not_measured() {
		let reads = Arc::new(AtomicUsize::new(0));
		let reply = Reply::Chain { head: 1_000, block_ms: 250, reads: reads.clone() };
		let rpc = MockRpc::start(reply).await;
		let poll = HeadPoll::from_config(Some(60_000));
		let provider =
			AllTopicsProvider::new(vec![client(&rpc.url).await], vec![], 0).with_head_poll(poll);
		for _ in 0..3 {
			provider.get_latest_block().await.unwrap();
		}
		assert_eq!(reads.load(Ordering::SeqCst), 1);
		assert_eq!(provider.head.lock().await.interval(), Duration::from_secs(60));
	}

	/** A node behind the tip answers without the block, so it's read again, up to twice. */
	#[tokio::test]
	async fn the_tip_block_is_read_again_until_a_node_has_it() {
		let (address, topic) = (Address::repeat_byte(0x11), B256::repeat_byte(0x22));
		let block = leak_json(&tip_block(10, address, topic));
		for (nulls, found) in [(2, true), (3, false)] {
			let rpc = MockRpc::start(Reply::Block { block, nulls: Arc::new(nulls.into()) }).await;
			let provider = AllTopicsProvider::new(vec![client(&rpc.url).await], vec![topic], 0);
			let tip = provider.block_at(10).await;
			assert_eq!(tip.map(|tip| tip.header.number), found.then_some(10), "{nulls} nulls");
		}
	}

	/**
	 * With no node having the tip block, a window that reaches the tip fails when it is long,
	 * and waits for the block when it is short, as a live window is.
	 */
	#[tokio::test]
	async fn a_range_is_not_fetched_without_its_tip_block() {
		let (address, topic) = (Address::repeat_byte(0x11), B256::repeat_byte(0x22));
		let block = leak_json(&tip_block(100, address, topic));
		// Each call reads the head once, then the block three times.
		let rpc = MockRpc::start(Reply::Block { block, nulls: Arc::new(8.into()) }).await;
		let provider = AllTopicsProvider::new(vec![client(&rpc.url).await], vec![topic], 0);
		let err = provider.tip_block(100, false).await.unwrap_err();
		assert!(err.to_string().ends_with("no RPC has the tip block 100"), "{err}");
		let tip = tokio::time::timeout(Duration::from_secs(20), provider.tip_block(100, true))
			.await
			.expect("the node catches up");
		assert_eq!(tip.unwrap().header.number, 100);
	}

	/**
	 * The logs of block 1,004 in a window ending at 1,005, the tip, whose bloom doesn't have
	 * them. A node behind the window's end answers the range without them once.
	 */
	async fn window_check(from: u64, batches: bool) -> (Vec<Option<u64>>, usize) {
		let (address, topic) = (Address::repeat_byte(0x11), B256::repeat_byte(0x22));
		let with_logs = block_with_hash(1_004, B256::repeat_byte(0x44), address, topic);
		let log = tip_log(&with_logs, address, topic);
		let blocks: std::collections::BTreeMap<u64, &'static str> = (from..=1_005)
			.map(|number| match number {
				1_004 => (number, leak_json(&with_logs)),
				_ => (number, leak_json(&crate::head_poll::tests::block(number, 0))),
			})
			.collect();
		let misses = Arc::new(AtomicUsize::new(1));
		let reply =
			Reply::Window { blocks: Arc::new(blocks), log, misses: misses.clone(), batches };
		let rpc = MockRpc::start(reply).await;
		let provider = AllTopicsProvider::new(vec![client(&rpc.url).await], vec![topic], 0);
		assert_eq!(provider.get_latest_block().await.unwrap().unwrap().header.number, 1_005);
		let details =
			AddressDetails { address: ValueOrArray::Value(address), indexed_filters: None };
		let range = (U64::from(from), U64::from(1_005));
		let window =
			RindexerEventFilter::new_address_filter(&topic, "Event", &details, range.0, range.1)
				.unwrap();
		let logs = tokio::time::timeout(Duration::from_secs(20), provider.get_logs(&window))
			.await
			.expect("the window check ends")
			.unwrap();
		(logs.iter().map(|log| log.block_number).collect(), misses.load(Ordering::SeqCst))
	}

	/**
	 * A window covers every block since the last head read. Its last blocks are checked one by
	 * one, so the range is asked again and the logs are found, in a window of a few blocks and
	 * in one longer than [`LIVE_WINDOW_BLOCKS`], as after a wait for an RPC.
	 */
	#[tokio::test]
	async fn a_window_at_the_tip_is_checked_block_by_block() {
		assert_eq!(window_check(1_000, true).await, (vec![Some(1_004)], 0));
		assert_eq!(window_check(940, true).await, (vec![Some(1_004)], 0));
	}

	/** An RPC that takes no batches gets the window's blocks read one by one. */
	#[tokio::test]
	async fn the_window_is_read_block_by_block_without_batches() {
		assert_eq!(window_check(1_000, false).await, (vec![Some(1_004)], 0));
	}

	#[test]
	fn errors_that_limit_the_range_are_recognised() {
		let custom = |message: &str| limits_the_range(&ProviderError::CustomError(message.into()));
		assert!(custom("this block range should work: [0x100, 0x109]"));
		assert!(custom("eth_getLogs is limited to a 10,000 block range"));
		assert!(custom("block range too large"));
		assert!(custom(
			"query exceeds max results 20000, retry with the range 141076998-141077007"
		));
		assert!(custom("query returned more than 10000 results"));
		assert!(custom("Log response size exceeded. You can make eth_getLogs requests with up to a 2K block range"));
		assert!(!custom("rate limit exceeded"));
		assert!(!custom("error sending request for url: connection refused"));
		// A hint carried in the answer's data.
		let answer = serde_json::from_str(
			r#"{"code":-32000,"message":"query exceeds limits","data":"try with this block range [0x1, 0x2]"}"#,
		)
		.unwrap();
		let err = ProviderError::RequestFailed(alloy::transports::RpcError::ErrorResp(answer));
		assert!(limits_the_range(&err));
	}

	#[test]
	fn an_empty_answer_for_a_bloom_positive_tip_is_suspect() {
		let (host, other) = (Address::repeat_byte(0x11), Address::repeat_byte(0x22));
		let topic = B256::repeat_byte(0x33);
		let mut bloom = Bloom::default();
		bloom.accrue(BloomInput::Raw(host.as_slice()));
		bloom.accrue(BloomInput::Raw(topic.as_slice()));
		let at = |block: u64| Log { block_number: Some(block), ..Default::default() };

		assert!(lacks_block_logs(&bloom, 10, &[host], &[topic], &[]));
		assert!(lacks_block_logs(&bloom, 10, &[host], &[topic], &[at(9)]));
		assert!(!lacks_block_logs(&bloom, 10, &[host], &[topic], &[at(10)]));
		// The bloom rules the block out for this request's addresses or topics.
		assert!(!lacks_block_logs(&bloom, 10, &[other], &[topic], &[]));
		assert!(!lacks_block_logs(&bloom, 10, &[host], &[B256::repeat_byte(0x44)], &[]));
	}
}
