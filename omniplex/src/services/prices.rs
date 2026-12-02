//! Token prices from the HyperFX orderbook, Chainlink native prices, and ERC-20 metadata.

use std::{
	collections::HashMap,
	sync::Arc,
	time::{Duration, Instant},
};

use alloy::{
	eips::BlockId,
	primitives::{Address, U256},
	sol,
};
use anyhow::Context;
use serde::{
	de::{DeserializeOwned, IgnoredAny, MapAccess, SeqAccess, Visitor},
	Deserialize, Deserializer,
};
use serde_json::{json, Value};
use tokio::sync::Mutex;
use tokio_postgres::Transaction;

use crate::{
	chains::Chain,
	config::Environment,
	errors::untrusted_call_error,
	services::{
		decimal::Dec,
		lenient::{Object, Scalar},
	},
	store::{normalize_timestamp, numeric, postgres_text, timestamp_to_date},
};

sol! {
	#[sol(rpc)]
	interface Erc20Metadata {
		function symbol() external view returns (string);
		function decimals() external view returns (uint8);
	}

	#[sol(rpc)]
	interface ChainlinkAggregator {
		function decimals() external view returns (uint8);
		function latestRoundData() external view returns (
			uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound
		);
	}
}

/** Symbols worth exactly $1. The first two are the quote currencies, in the order they're tried. */
const STABLE_QUOTES: [&str; 2] = ["USDC", "USDT"];
const STABLE_ALIASES: [&str; 2] = ["USDT0", "USD₮0"];
const FETCH_TIMEOUT: Duration = Duration::from_secs(5);
const PRICE_TTL: Duration = Duration::from_secs(60);
const FAILURE_TTL: Duration = Duration::from_secs(5);
const MAX_SYMBOL_LENGTH: usize = 32;
/**
 * The most bytes of a symbol stored. `token_symbol` columns are indexed, and a btree index
 * can't hold a value over about 2.7 KB, so a longer symbol would fail its insert on every
 * retry.
 */
const MAX_STORED_SYMBOL_BYTES: usize = 256;
/**
 * Gas for a token's `symbol()` or `decimals()`, which take a few thousand (Polkadot Hub's take
 * about 1,200). Tokens are anyone's code: with this cap, one can't run until the node's time
 * limit, so a node that times the call out is busy, and a retry can succeed.
 */
const TOKEN_CALL_GAS: u64 = 500_000;
/** How old a stored `token_prices` row may be before it's priced again. */
const PRICE_REFRESH_INTERVAL_MS: u64 = 600_000;
/**
 * The largest GraphQL answer read from the orderbook. A popular order can carry many bids,
 * each a few KB of hex, so an answer past this is refused rather than held in memory.
 */
pub const MAX_ANSWER_BYTES: usize = 8 << 20;

/** Why a GraphQL request to the orderbook gave nothing to read. */
#[derive(Debug)]
pub enum GraphqlFailure {
	/** No answer: the request failed or timed out, or the answer had an HTTP error status. */
	Unreachable(reqwest::Error),
	/** An answer over [`MAX_ANSWER_BYTES`]. */
	TooLarge,
	/** An answer that isn't JSON of the expected shape. */
	Malformed(serde_json::Error),
}

impl std::fmt::Display for GraphqlFailure {
	fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		match self {
			GraphqlFailure::Unreachable(err) => write!(f, "no answer: {err}"),
			GraphqlFailure::TooLarge => write!(f, "the answer is over {MAX_ANSWER_BYTES} bytes"),
			GraphqlFailure::Malformed(err) => write!(f, "the answer doesn't parse: {err}"),
		}
	}
}

impl std::error::Error for GraphqlFailure {}

/** A GraphQL answer: its `data` when it has any, alongside whatever `errors` it carries. */
#[derive(Debug, Deserialize)]
pub struct GraphqlAnswer<T> {
	pub data: Option<T>,
	#[serde(default)]
	pub errors: GraphqlErrors,
}

/** How many of an answer's error messages are kept for the log. The rest are only counted. */
const LOGGED_ERRORS: usize = 3;
/** How much of a kept error message is logged. */
const LOGGED_ERROR_CHARS: usize = 200;

/**
 * An answer's `errors`: the first [`LOGGED_ERRORS`] messages, cut for a log line, and how many
 * errors there were. The rest are counted without being held, so a long list costs no memory.
 * Null is no errors, and any other value that isn't a list counts as one error with no message.
 */
#[derive(Debug, Default)]
pub struct GraphqlErrors {
	/** The kept messages, `None` for an error without a text message. */
	pub messages: Vec<Option<String>>,
	pub count: usize,
}

#[derive(Debug, Default, Deserialize)]
struct GraphqlError {
	#[serde(default)]
	message: Scalar,
}

impl GraphqlErrors {
	fn one_without_message() -> Self {
		Self { messages: vec![None], count: 1 }
	}
}

impl<'de> Deserialize<'de> for GraphqlErrors {
	fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
		struct ErrorsVisitor;

		impl<'de> Visitor<'de> for ErrorsVisitor {
			type Value = GraphqlErrors;

			fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
				f.write_str("any JSON value")
			}

			fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<GraphqlErrors, A::Error> {
				let mut errors = GraphqlErrors::default();
				while errors.count < LOGGED_ERRORS {
					let Some(error) = seq.next_element::<Object<GraphqlError>>()? else {
						return Ok(errors);
					};
					let message = error.0.and_then(|error| error.message.text());
					errors
						.messages
						.push(message.map(|text| text.chars().take(LOGGED_ERROR_CHARS).collect()));
					errors.count += 1;
				}
				while seq.next_element::<IgnoredAny>()?.is_some() {
					errors.count += 1;
				}
				Ok(errors)
			}

			fn visit_some<D: Deserializer<'de>>(self, inner: D) -> Result<GraphqlErrors, D::Error> {
				GraphqlErrors::deserialize(inner)
			}

			fn visit_none<E>(self) -> Result<GraphqlErrors, E> {
				Ok(GraphqlErrors::default())
			}

			fn visit_unit<E>(self) -> Result<GraphqlErrors, E> {
				Ok(GraphqlErrors::default())
			}

			fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<GraphqlErrors, A::Error> {
				while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
				Ok(GraphqlErrors::one_without_message())
			}

			fn visit_str<E>(self, _: &str) -> Result<GraphqlErrors, E> {
				Ok(GraphqlErrors::one_without_message())
			}

			fn visit_u64<E>(self, _: u64) -> Result<GraphqlErrors, E> {
				Ok(GraphqlErrors::one_without_message())
			}

			fn visit_i64<E>(self, _: i64) -> Result<GraphqlErrors, E> {
				Ok(GraphqlErrors::one_without_message())
			}

			fn visit_f64<E>(self, _: f64) -> Result<GraphqlErrors, E> {
				Ok(GraphqlErrors::one_without_message())
			}

			fn visit_bool<E>(self, _: bool) -> Result<GraphqlErrors, E> {
				Ok(GraphqlErrors::one_without_message())
			}
		}

		deserializer.deserialize_any(ErrorsVisitor)
	}
}

impl<T> GraphqlAnswer<T> {
	/**
	 * The answer's error messages for a log line: the kept ones, then how many more there were.
	 * Log it with `{:?}`, so a message can't break the line.
	 */
	pub fn error_summary(&self) -> Option<String> {
		let errors = &self.errors;
		if errors.count == 0 {
			return None;
		}
		let mut messages: Vec<String> = errors
			.messages
			.iter()
			.map(|message| message.clone().unwrap_or_else(|| "(no message)".into()))
			.collect();
		if errors.count > errors.messages.len() {
			messages.push(format!("and {} more", errors.count - errors.messages.len()));
		}
		Some(messages.join("; "))
	}
}

/** What reads of orders' bids have learned of the orderbook. */
#[derive(Debug, Default)]
pub struct BidReads {
	/** `serverInfo.bidTtlSecs` as last reported, clamped; `None` before any answer has one. */
	pub ttl_secs: Option<u64>,
	/** Until when reads are skipped, after one couldn't reach the orderbook. */
	pub paused_until: Option<Instant>,
}

/** A response's body, refused once it passes `max` bytes, before the rest is downloaded. */
pub async fn read_capped(
	mut response: reqwest::Response,
	max: usize,
) -> Result<Vec<u8>, GraphqlFailure> {
	if response.content_length().is_some_and(|length| length > max as u64) {
		return Err(GraphqlFailure::TooLarge);
	}
	let mut body = Vec::new();
	while let Some(chunk) = response.chunk().await.map_err(GraphqlFailure::Unreachable)? {
		if body.len() + chunk.len() > max {
			return Err(GraphqlFailure::TooLarge);
		}
		body.extend_from_slice(&chunk);
	}
	Ok(body)
}

pub fn is_stable_symbol(symbol: &str) -> bool {
	let upper = symbol.to_uppercase();
	STABLE_QUOTES.contains(&upper.as_str()) || STABLE_ALIASES.contains(&upper.as_str())
}

type Answer = Option<(Option<Dec>, Instant)>;

/**
 * The HyperFX orderbook's GraphQL API. Its rates are cached per symbol, and callers asking for
 * one symbol share one request.
 */
pub struct Orderbook {
	url: Option<reqwest::Url>,
	http: reqwest::Client,
	cache: std::sync::Mutex<HashMap<String, Arc<Mutex<Answer>>>>,
	/** What reads of orders' bids have learned, shared by every chain's batches. */
	pub(crate) bid_reads: std::sync::Mutex<BidReads>,
}

impl Orderbook {
	/** Reads `HYPERFX_ORDERBOOK_URL`, the host that serves the watchlist and the rates API. */
	pub fn from_env(http: reqwest::Client) -> Self {
		Self::new(std::env::var("HYPERFX_ORDERBOOK_URL").ok(), http)
	}

	pub fn new(configured: Option<String>, http: reqwest::Client) -> Self {
		let url = configured.and_then(|configured| {
			let endpoint = orderbook_endpoint(&configured, "graphql");
			if endpoint.is_none() {
				tracing::warn!("HYPERFX_ORDERBOOK_URL is not a URL: {configured}");
			}
			endpoint
		});
		if url.is_none() {
			tracing::info!(
				"HYPERFX_ORDERBOOK_URL is not set: tokens other than stables go unpriced"
			);
		}
		Self { url, http, cache: Default::default(), bid_reads: Default::default() }
	}

	/**
	 * One GraphQL request's answer, read straight into `T`, or `None` when
	 * `HYPERFX_ORDERBOOK_URL` is unset. Its `data` is kept alongside its `errors`, for the
	 * caller to weigh.
	 */
	pub async fn graphql<T: DeserializeOwned>(
		&self,
		query: &str,
		variables: Value,
		timeout: Duration,
	) -> Result<Option<GraphqlAnswer<T>>, GraphqlFailure> {
		let Some(url) = &self.url else { return Ok(None) };
		let response = self
			.http
			.post(url.clone())
			.header("accept", "application/json")
			.timeout(timeout)
			.json(&json!({ "query": query, "variables": variables }))
			.send()
			.await
			.and_then(reqwest::Response::error_for_status)
			.map_err(GraphqlFailure::Unreachable)?;
		let body = read_capped(response, MAX_ANSWER_BYTES).await?;
		serde_json::from_slice(&body).map(Some).map_err(GraphqlFailure::Malformed)
	}

	/** `fetchTokenUsdPrice`: $1 for a stable, else the orderbook's rate, else none. */
	pub async fn token_usd_price(&self, symbol: &str) -> Option<Dec> {
		if is_stable_symbol(symbol) {
			return Some(Dec::one());
		}
		self.orderbook_usd_price(symbol).await
	}

	async fn orderbook_usd_price(&self, symbol: &str) -> Option<Dec> {
		let url = self.url.as_ref()?;
		if symbol.is_empty() || symbol.chars().count() > MAX_SYMBOL_LENGTH {
			return None;
		}
		let slot = self.cache.lock().unwrap().entry(symbol.to_string()).or_default().clone();
		let mut answer = slot.lock().await;
		if let Some((price, expires)) = answer.as_ref() {
			if *expires > Instant::now() {
				return price.clone();
			}
		}
		let (price, failed) = self.fetch(url, symbol).await;
		let ttl = if failed { FAILURE_TTL } else { PRICE_TTL };
		*answer = Some((price.clone(), Instant::now() + ttl));
		price
	}

	/** One request. Returns the price, and whether the orderbook failed to answer at all. */
	async fn fetch(&self, url: &reqwest::Url, symbol: &str) -> (Option<Dec>, bool) {
		let query = format!(
			"query Rates($symbol: String!) {{ {} }}",
			STABLE_QUOTES
				.iter()
				.enumerate()
				.map(|(index, stable)| format!(
					"q{index}: bestRate(tokenIn: $symbol, tokenOut: \"{stable}\") {{ base quote rate }}"
				))
				.collect::<Vec<_>>()
				.join(" ")
		);
		let sent = self
			.http
			.post(url.clone())
			.header("accept", "application/json")
			.timeout(FETCH_TIMEOUT)
			.json(&json!({ "query": query, "variables": { "symbol": symbol } }))
			.send()
			.await;
		let body: Value = match sent {
			Ok(response) if response.status().is_success() => match response.json().await {
				Ok(body) => body,
				Err(err) => {
					tracing::warn!("orderbook: pricing {symbol} failed; retrying later: {err}");
					return (None, true);
				},
			},
			Ok(response) => {
				tracing::warn!(
					"orderbook answered {} pricing {symbol}; retrying later",
					response.status()
				);
				return (None, true);
			},
			Err(err) => {
				tracing::warn!("orderbook: pricing {symbol} failed; retrying later: {err}");
				return (None, true);
			},
		};
		let Some(envelope) =
			body.as_object().filter(|o| o.contains_key("data") || o.contains_key("errors"))
		else {
			tracing::warn!(
				"orderbook returned an unrecognised body pricing {symbol}; retrying later"
			);
			return (None, true);
		};
		for (index, stable) in STABLE_QUOTES.iter().enumerate() {
			let entry = envelope.get("data").and_then(|data| data.get(format!("q{index}")));
			if let Some(price) = entry.and_then(|entry| usd_price(entry, stable)) {
				return (Some(price), false);
			}
		}
		if let Some(errors) = envelope.get("errors").and_then(Value::as_array) {
			let messages: Vec<&str> =
				errors.iter().filter_map(|e| e.get("message").and_then(Value::as_str)).collect();
			if !messages.is_empty() {
				tracing::info!("orderbook priced no {symbol}: {}", messages.join("; "));
			}
		}
		(None, false)
	}
}

/** One `bestRate` answer as USD per whole token. `rate` is quote per base, at 1e18. */
fn usd_price(entry: &Value, stable: &str) -> Option<Dec> {
	let stable_is_quote = entry.get("quote").and_then(Value::as_str) == Some(stable);
	if !stable_is_quote && entry.get("base").and_then(Value::as_str) != Some(stable) {
		return None;
	}
	let rate = match entry.get("rate")? {
		Value::String(text) => Dec::parse(text).ok()?,
		Value::Number(number) => Dec::from_f64(number.as_f64()?).ok()?,
		_ => return None,
	};
	if !rate.is_positive() {
		return None;
	}
	let wad = Dec::pow10(18);
	if stable_is_quote {
		rate.div(&wad).ok()
	} else {
		wad.div(&rate).ok()
	}
}

/** `orderbookEndpoint`: `path` under the configured host, dropping a trailing endpoint segment. */
pub fn orderbook_endpoint(configured: &str, path: &str) -> Option<reqwest::Url> {
	let mut base = reqwest::Url::parse(configured).ok()?;
	let mut segments: Vec<String> =
		base.path().split('/').filter(|s| !s.is_empty()).map(str::to_string).collect();
	if segments.last().is_some_and(|last| last == "solvers" || last == "graphql") {
		segments.pop();
	}
	let directory =
		if segments.is_empty() { "/".to_string() } else { format!("/{}/", segments.join("/")) };
	base.set_path(&directory);
	base.join(path).ok()
}

/**
 * `TokenPriceService.getPrice`: the stored price while it is under 10 minutes old, otherwise a
 * fresh one from the orderbook, falling back to the stale price. 0 on testnets and on errors.
 * `timestamp` is the block's, in seconds or milliseconds.
 *
 * A fresh price comes back with the [`PriceRefresh`] that stores it, for the caller to write
 * with its other writes. The stored row is shared by every chain's process, and a write keeps
 * it locked until the block commits.
 */
pub async fn token_price(
	orderbook: &Orderbook,
	environment: Environment,
	db: &Transaction<'_>,
	symbol: &str,
	timestamp: u64,
) -> anyhow::Result<(Dec, Option<PriceRefresh>)> {
	if environment == Environment::Testnet {
		return Ok((Dec::zero(), None));
	}
	let stored = db
		.query_opt(
			"SELECT price, last_updated_at::text FROM app.token_prices WHERE id = $1",
			&[&symbol],
		)
		.await?
		.map(|row| (row.get::<_, String>(0), row.get::<_, String>(1)));
	let fresh = |last_updated: &str| {
		let last: u64 = last_updated.parse().unwrap_or(0);
		normalize_timestamp(timestamp).saturating_sub(last) < PRICE_REFRESH_INTERVAL_MS
	};
	match stored {
		Some((price, last_updated)) if fresh(&last_updated) => Ok((parse_js_number(&price)?, None)),
		stored => match fresh_price(orderbook, symbol, timestamp).await? {
			Some(refresh) => Ok((parse_js_number(&refresh.price)?, Some(refresh))),
			None => match stored {
				Some((price, _)) => Ok((parse_js_number(&price)?, None)),
				None => Ok((Dec::zero(), None)),
			},
		},
	}
}

/** The orderbook's price for a symbol whose stored one is stale, to store with [`Self::store`]. */
#[derive(Debug, Clone)]
pub struct PriceRefresh {
	symbol: String,
	/** The TypeScript stored `price.toNumber().toString()`. */
	price: String,
	timestamp: u64,
}

impl PriceRefresh {
	/** `updateTokenPrices([symbol])`'s writes: the price, and its log row. */
	pub async fn store(&self, db: &Transaction<'_>) -> anyhow::Result<()> {
		let (symbol, timestamp) = (&self.symbol, self.timestamp);
		let normalized = numeric(normalize_timestamp(timestamp));
		db.execute(
			"INSERT INTO app.token_prices (id, symbol, currency, price, last_updated_at)
			 VALUES ($1, $1, 'USD', $2, $3)
			 ON CONFLICT (id) DO UPDATE SET price = EXCLUDED.price, last_updated_at = EXCLUDED.last_updated_at",
			&[symbol, &self.price, &normalized],
		)
		.await?;
		db.execute(
			"INSERT INTO app.token_price_logs (id, symbol, currency, price, provider, timestamp, created_at)
			 VALUES ($1, $2, 'USD', $3, 'HYPERFX', $4, $5)
			 ON CONFLICT (id) DO UPDATE SET price = EXCLUDED.price, timestamp = EXCLUDED.timestamp,
			   created_at = EXCLUDED.created_at",
			&[&format!("{symbol}-{timestamp}"), symbol, &self.price, &normalized, &timestamp_to_date(timestamp)],
		)
		.await?;
		Ok(())
	}
}

/** The orderbook's price, or none when it quotes none. */
async fn fresh_price(
	orderbook: &Orderbook,
	symbol: &str,
	timestamp: u64,
) -> anyhow::Result<Option<PriceRefresh>> {
	let Some(price) = orderbook.token_usd_price(symbol).await.filter(Dec::is_positive) else {
		tracing::warn!("the orderbook quotes no price for {symbol}");
		return Ok(None);
	};
	let number: f64 = price.to_string().parse()?;
	let price = Dec::from_f64(number)?.to_string();
	Ok(Some(PriceRefresh { symbol: symbol.to_string(), price, timestamp }))
}

/** `parseFloat` of a stored price, carried back into a decimal the way JavaScript would. */
fn parse_js_number(text: &str) -> anyhow::Result<Dec> {
	let number: f64 = text.parse().with_context(|| format!("stored price {text:?}"))?;
	Dec::from_f64(number)
}

/**
 * `PriceHelper.getNativeCurrencyPrice`: USD per native token at 18 decimals, from the chain's
 * Chainlink feed at `block`. 0 when the chain has no feed.
 */
pub async fn native_currency_price(chain: &Chain, block: u64) -> anyhow::Result<U256> {
	let Some(feed) = chain.config.contracts.native_usd_feed else { return Ok(U256::ZERO) };
	let aggregator = ChainlinkAggregator::new(feed, &chain.provider);
	let at = BlockId::number(block);
	let round = aggregator.latestRoundData().block(at).call().await?;
	let decimals = aggregator.decimals().block(at).call().await?;
	let answer = U256::try_from(round.answer).unwrap_or_default();
	Ok(answer * U256::from(10).pow(U256::from(18u8.saturating_sub(decimals))))
}

/**
 * An ERC-20's `symbol()` and `decimals()` as of `block`. Anyone can deploy a token, so a call
 * that fails is final unless the node couldn't serve it: see [`untrusted_call_error`].
 */
pub async fn token_metadata(
	chain: &Chain,
	token: Address,
	block: u64,
) -> anyhow::Result<(String, u8)> {
	let erc20 = Erc20Metadata::new(token, &chain.provider);
	let at = BlockId::number(block);
	let symbol = erc20
		.symbol()
		.block(at)
		.gas(TOKEN_CALL_GAS)
		.call()
		.await
		.map_err(untrusted_call_error)
		.with_context(|| format!("{token} symbol()"))?;
	let decimals = erc20
		.decimals()
		.block(at)
		.gas(TOKEN_CALL_GAS)
		.call()
		.await
		.map_err(untrusted_call_error)
		.with_context(|| format!("{token} decimals()"))?;
	Ok((stored_symbol(&symbol), decimals))
}

/** A symbol as a `token_symbol` column can hold it: without NUL, and cut to the stored maximum. */
fn stored_symbol(symbol: &str) -> String {
	let mut symbol = postgres_text(symbol).into_owned();
	if symbol.len() > MAX_STORED_SYMBOL_BYTES {
		let mut end = MAX_STORED_SYMBOL_BYTES;
		while !symbol.is_char_boundary(end) {
			end -= 1;
		}
		symbol.truncate(end);
	}
	symbol
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn endpoint_resolution() {
		let resolve = |url: &str| orderbook_endpoint(url, "graphql").map(|u| u.to_string());
		assert_eq!(resolve("https://ob.example/").as_deref(), Some("https://ob.example/graphql"));
		assert_eq!(
			resolve("https://ob.example/solvers").as_deref(),
			Some("https://ob.example/graphql")
		);
		assert_eq!(
			resolve("https://ob.example/api/graphql").as_deref(),
			Some("https://ob.example/api/graphql")
		);
		assert_eq!(
			resolve("https://ob.example/api").as_deref(),
			Some("https://ob.example/api/graphql")
		);
		assert_eq!(resolve("not a url"), None);
	}

	#[tokio::test]
	async fn an_answer_past_the_cap_is_refused() {
		use crate::failover::tests::{MockRpc, Reply};
		let mock = MockRpc::start(Reply::Body(r#"{"data":{"padding":"0123456789"}}"#)).await;
		let http = reqwest::Client::new();
		let answer = || async { http.post(&mock.url).json(&json!({})).send().await.unwrap() };
		let length = read_capped(answer().await, 1_000).await.unwrap().len();
		assert!(read_capped(answer().await, length).await.is_ok());
		let refused = read_capped(answer().await, length - 1).await;
		assert!(matches!(refused, Err(GraphqlFailure::TooLarge)), "{refused:?}");
	}

	#[test]
	fn error_messages_are_summarised_for_one_log_line() {
		let answer: GraphqlAnswer<IgnoredData> = serde_json::from_str(&format!(
			r#"{{"errors":[{{"message":"{}"}},{{"message":7}},{{}},"text",{{"message":"d"}}]}}"#,
			"x".repeat(300)
		))
		.unwrap();
		let summary = answer.error_summary().unwrap();
		assert_eq!(summary, format!("{}; (no message); (no message); and 2 more", "x".repeat(200)));
		let summary = |json: &str| {
			serde_json::from_str::<GraphqlAnswer<IgnoredData>>(json)
				.unwrap()
				.error_summary()
		};
		assert_eq!(summary(r#"{"errors":[]}"#), None);
		assert_eq!(summary(r#"{"errors":null}"#), None);
		assert_eq!(summary(r#"{"data":{}}"#), None);
		assert_eq!(summary(r#"{"errors":"down"}"#).as_deref(), Some("(no message)"));
	}

	/** Past the logged few, errors are counted, not kept, however many an answer carries. */
	#[test]
	fn a_long_error_list_keeps_only_what_is_logged() {
		let errors = vec![r#"{"message":"m"}"#; 100_000].join(",");
		let answer: GraphqlAnswer<IgnoredData> =
			serde_json::from_str(&format!(r#"{{"errors":[{errors}]}}"#)).unwrap();
		assert_eq!(answer.errors.messages.len(), LOGGED_ERRORS);
		assert_eq!(answer.errors.count, 100_000);
		assert_eq!(answer.error_summary().as_deref(), Some("m; m; m; and 99997 more"));
	}

	#[derive(Debug, Deserialize)]
	struct IgnoredData {}

	#[test]
	fn rates_become_usd_prices() {
		let quoted = json!({ "base": "WETH", "quote": "USDC", "rate": "3000000000000000000000" });
		assert_eq!(usd_price(&quoted, "USDC").unwrap().to_string(), "3000");
		let inverted = json!({ "base": "USDC", "quote": "cNGN", "rate": "1500500000000000000000" });
		assert_eq!(usd_price(&inverted, "USDC").unwrap().to_string(), "0.0006664445184938353882");
		let other = json!({ "base": "WETH", "quote": "DAI", "rate": "1" });
		assert!(usd_price(&other, "USDC").is_none());
		assert!(usd_price(&json!({ "base": "X", "quote": "USDC", "rate": "0" }), "USDC").is_none());
	}

	#[test]
	fn symbols_are_stored_as_postgres_can_index_them() {
		assert_eq!(stored_symbol("USDC"), "USDC");
		assert_eq!(stored_symbol("US\0DC\0"), "USDC");
		let long = "€".repeat(200);
		let stored = stored_symbol(&long);
		assert!(stored.len() <= MAX_STORED_SYMBOL_BYTES && long.starts_with(&stored));
		assert_eq!(stored.chars().count(), MAX_STORED_SYMBOL_BYTES / 3);
	}

	#[test]
	fn stables() {
		assert!(is_stable_symbol("usdc") && is_stable_symbol("USD₮0") && !is_stable_symbol("DAI"));
	}
}
