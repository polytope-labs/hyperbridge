//! `filler_bids`: one row per `intentsCoprocessor.BidPlaced` on Hyperbridge, with the bid's
//! user operation recovered from the `place_bid` call that raised it, and one per bid the HyperFX
//! orderbook serves on an order when its fill is indexed.

use std::{
	collections::{HashMap, HashSet},
	fmt,
	ops::RangeInclusive,
	sync::{
		atomic::{AtomicBool, AtomicUsize, Ordering},
		Mutex,
	},
	time::{Duration, Instant},
};

use alloy::primitives::{keccak256, Address, B256};
use codec::{Compact, Decode, DecodeAll};
use futures::future::join_all;
use serde::{
	de::{IgnoredAny, MapAccess, SeqAccess, Visitor},
	Deserialize, Deserializer,
};
use serde_json::{json, Value};
use tokio::sync::Semaphore;
use tokio_postgres::Transaction;

use crate::{
	chains::Chain,
	registry::LogMeta,
	services::{
		lenient::{Object, Scalar},
		prices::{GraphqlAnswer, GraphqlFailure, Orderbook, MAX_ANSWER_BYTES},
	},
	substrate::{ss58, SubstrateRpc},
};

/** Hyperbridge's SS58 prefix, on Nexus and Gargantua alike. */
pub const SS58_PREFIX: u8 = 0;
/** `place_bid`'s call index in the intents coprocessor pallet. */
const PLACE_BID_CALL_INDEX: u8 = 0;

/**
 * The `user_op` of the `place_bid(commitment, bid, user_op)` call inside a SCALE-encoded
 * extrinsic, wherever the call is nested (batches, proxies, sudo). The call is found by its
 * arguments: the 64 bytes of `commitment ‖ bid` behind `place_bid`'s call index, then the
 * compact-prefixed `user_op`. The commitment and bid make the match unambiguous without
 * decoding the rest of the extrinsic against runtime metadata.
 */
pub fn extract_user_op(extrinsic: &[u8], commitment: &B256, bid: &B256) -> Option<Vec<u8>> {
	let mut needle = [0u8; 64];
	needle[..32].copy_from_slice(commitment.as_slice());
	needle[32..].copy_from_slice(bid.as_slice());
	(2..extrinsic.len().saturating_sub(63)).find_map(|start| {
		if extrinsic[start..start + 64] != needle || extrinsic[start - 1] != PLACE_BID_CALL_INDEX {
			return None;
		}
		let mut rest = &extrinsic[start + 64..];
		let Compact(length) = Compact::<u32>::decode(&mut rest).ok()?;
		rest.get(..length as usize).map(<[u8]>::to_vec)
	})
}

/** What the filler bid row needs beyond the log. */
pub struct BidSource {
	/** The bid's user operation, hex. */
	pub bid_data: Option<String>,
	/** The extrinsic's hash, or `None` when the event wasn't raised by an extrinsic. */
	pub extrinsic_hash: Option<String>,
}

#[derive(Deserialize)]
struct RpcBid {
	filler: Option<String>,
	bid: Option<String>,
	user_op: Option<String>,
}

/**
 * The extrinsics of the log's block, or `None` when the node pruned the block's body. The bid's
 * data then comes from `intents_getBidsForOrder`.
 *
 * A node also answers null for a block it hasn't imported. So after a null, the body is read
 * again once a node has the block, from that node.
 */
async fn block_extrinsics(rpc: &SubstrateRpc, log: &LogMeta) -> anyhow::Result<Option<Vec<Value>>> {
	let read_body = || async {
		let block: Value = rpc.call("chain_getBlock", json!([log.block_hash])).await?;
		anyhow::Ok(block.pointer("/block/extrinsics").and_then(Value::as_array).cloned())
	};
	if let Some(body) = read_body().await? {
		return Ok(Some(body));
	}
	rpc.ensure_imported(log.block_number).await?;
	read_body().await
}

/**
 * `resolveBidData`: the extrinsic from `chain_getBlock`, else the node's
 * `intents_getBidsForOrder`, which only knows bids that are still live. Failing to read the
 * block fails the event, so a transient RPC error retries rather than storing no payload.
 */
pub async fn resolve_bid_source(
	chain: &Chain,
	log: &LogMeta,
	filler: &B256,
	commitment: &B256,
	bid: &B256,
) -> anyhow::Result<BidSource> {
	let rpc = chain.substrate()?;
	let extrinsics: Vec<Vec<u8>> = match block_extrinsics(rpc, log).await? {
		Some(extrinsics) => extrinsics
			.iter()
			.map(|e| hex::decode(e.as_str().unwrap_or_default().trim_start_matches("0x")))
			.collect::<Result<_, _>>()?,
		None => {
			tracing::warn!(block = %log.block_hash, "chain_getBlock returned no body; bid data from the node's live bids");
			vec![]
		},
	};
	// The facade hashes extrinsics with the chain's hasher (keccak on Hyperbridge); prefer the
	// extrinsic with the log's hash and fall back to its index.
	let extrinsic = extrinsics
		.iter()
		.find(|e| keccak256(e) == log.transaction_hash)
		.or_else(|| extrinsics.get(log.transaction_index as usize));
	let extrinsic_hash = extrinsic.map(|_| log.transaction_hash.to_string());
	if let Some(user_op) = extrinsic.and_then(|e| extract_user_op(e, commitment, bid)) {
		return Ok(BidSource {
			bid_data: Some(format!("0x{}", hex::encode(user_op))),
			extrinsic_hash,
		});
	}

	let filler_hex = filler.to_string();
	let bid_hex = bid.to_string();
	let bid_data =
		match rpc.call::<Vec<RpcBid>>("intents_getBidsForOrder", json!([commitment])).await {
			Ok(bids) => bids
				.into_iter()
				.find(|entry| {
					entry.filler.as_deref().is_some_and(|f| f.eq_ignore_ascii_case(&filler_hex)) &&
						entry.bid.as_deref().is_some_and(|b| b.eq_ignore_ascii_case(&bid_hex))
				})
				.and_then(|entry| entry.user_op)
				.filter(|user_op| !user_op.is_empty()),
			Err(err) if crate::errors::is_transient(&err) => return Err(err),
			Err(err) => {
				tracing::warn!(%commitment, "intents_getBidsForOrder failed: {err:#}");
				None
			},
		};
	Ok(BidSource { bid_data, extrinsic_hash })
}

/** `filler_bids` id: a filler may bid on an order again, so the block and event are in it. */
pub fn bid_id(commitment: &B256, filler: &B256, block_number: u64, log_index: u64) -> String {
	format!("{commitment}-{}-{block_number}-{log_index}", ss58(&filler.0, SS58_PREFIX))
}

/**
 * Removes the orderbook's copy of a bid Hyperbridge now has, so the order lists the op once,
 * with Hyperbridge's block and extrinsic. A solver with BRIDGE posts each bid to both.
 */
pub async fn drop_orderbook_copy(
	db: &Transaction<'_>,
	commitment: &B256,
	bid_data: &str,
) -> anyhow::Result<()> {
	db.execute(
		"DELETE FROM app.filler_bids
		 WHERE commitment = $1::text AND block_number IS NULL AND lower(bid_data) = lower($2::text)",
		&[&commitment.to_string(), &bid_data],
	)
	.await?;
	Ok(())
}

/** How long the orderbook serves a bid, until it reports its own `serverInfo.bidTtlSecs`. */
pub const DEFAULT_BID_TTL_SECS: u64 = 600;
/**
 * The bounds a reported `bidTtlSecs` is held to. Past the upper one, a chain catching up on
 * history would ask about every fill; below the lower one, live fills would go unread.
 */
pub const BID_TTL_BOUNDS: RangeInclusive<u64> = 60..=3600;
/** The most bids stored on one order from one read. The orderbook serves them best first. */
pub const MAX_ORDERBOOK_BIDS: usize = 64;
/** The most of those from one solver on one leg, so one solver's bids can't hide the rest. */
pub const MAX_BIDS_PER_SOLVER_LEG: usize = 8;
/** How many orders one request reads the bids of. An answer too large is read an order at a
 * time. */
pub const ORDERS_PER_REQUEST: usize = 10;
/**
 * How many requests a read has in flight at once, those for an oversized answer's orders
 * included, so a read holds at most this many answers of up to [`MAX_ANSWER_BYTES`].
 */
const CONCURRENT_REQUESTS: usize = 4;
/**
 * How long a whole read of a batch's bids may take. It runs before the batch's transactions
 * open, so the chain's indexing waits on it.
 */
pub const BIDS_DEADLINE: Duration = Duration::from_secs(3);
/**
 * One request's own timeout, only a backstop: it runs past [`BIDS_DEADLINE`], so a slow request
 * is ended by the read's deadline, which weighs whether any answer arrived, rather than failing
 * as unreachable in the same instant.
 */
const REQUEST_TIMEOUT: Duration = Duration::from_secs(6);
/**
 * How long reads stop after one couldn't reach the orderbook, for every chain, so an outage
 * costs one wait.
 */
pub const BIDS_FAILURE_PAUSE: Duration = Duration::from_secs(10);

/** The bids the orderbook served on the orders a batch fills, by commitment. */
pub type OrderbookBids = HashMap<B256, Vec<OrderbookBid>>;

/** The query for `count` orders' bids: `$c{i}` is the commitment, `c{i}` its bids. */
fn bids_query(count: usize) -> String {
	let params: Vec<String> = (0..count).map(|i| format!("$c{i}: Bytes!")).collect();
	let fields: Vec<String> = (0..count)
		.map(|i| format!("c{i}: bids(commitment: $c{i}) {{ leg userOp }}"))
		.collect();
	format!(
		"query Bids({}) {{ serverInfo {{ bidTtlSecs }} {} }}",
		params.join(", "),
		fields.join(" ")
	)
}

/**
 * A bids query's `data`: the TTL `serverInfo` reports, and each order's bids by the index in
 * its alias. Read without failing on any one order's value, and without keeping what it skips.
 */
#[derive(Default)]
struct BidsData {
	ttl_secs: Option<u64>,
	orders: HashMap<usize, ServedBids>,
}

impl<'de> Deserialize<'de> for BidsData {
	fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
		struct DataVisitor;

		impl<'de> Visitor<'de> for DataVisitor {
			type Value = BidsData;

			fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
				f.write_str("a bids query's data")
			}

			fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<BidsData, A::Error> {
				let mut data = BidsData::default();
				while let Some(key) = map.next_key::<String>()? {
					let order = key.strip_prefix('c').and_then(|index| index.parse::<usize>().ok());
					if key == "serverInfo" {
						let info = map.next_value::<Object<ServerInfo>>()?;
						data.ttl_secs = info.0.and_then(|info| info.bid_ttl_secs.int());
					} else if let Some(index) = order {
						data.orders.insert(index, map.next_value()?);
					} else {
						map.next_value::<IgnoredAny>()?;
					}
				}
				Ok(data)
			}
		}

		deserializer.deserialize_map(DataVisitor)
	}
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ServerInfo {
	#[serde(default)]
	bid_ttl_secs: Scalar,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ServedBid {
	#[serde(default)]
	leg: Scalar,
	#[serde(default)]
	user_op: Scalar,
}

impl ServedBid {
	/** The bid and the leg it quotes, or `None` for an entry that isn't a decodable bid. */
	fn decode(self) -> Option<(OrderbookBid, u64)> {
		let leg = self.leg.int()?;
		let op = hex::decode(self.user_op.text()?.trim_start_matches("0x")).ok()?;
		Some((OrderbookBid::decode(op)?, leg))
	}
}

/**
 * One order's bids as the orderbook served them, best first, kept within
 * [`MAX_BIDS_PER_SOLVER_LEG`] and [`MAX_ORDERBOOK_BIDS`] as they're read.
 */
#[derive(Debug, Default)]
struct ServedBids {
	bids: Vec<OrderbookBid>,
	/** Entries that weren't a bid, such as an op that doesn't decode. A value that isn't a list
	 * counts as one. */
	skipped: usize,
	/** Bids left out by the caps. */
	capped: usize,
}

impl<'de> Deserialize<'de> for ServedBids {
	fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
		struct BidsVisitor;

		impl<'de> Visitor<'de> for BidsVisitor {
			type Value = ServedBids;

			fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
				f.write_str("an order's bids")
			}

			fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<ServedBids, A::Error> {
				let mut served = ServedBids::default();
				let mut per_solver_leg: HashMap<(Address, u64), usize> = HashMap::new();
				while let Some(entry) = seq.next_element::<Object<ServedBid>>()? {
					let Some((bid, leg)) = entry.0.and_then(ServedBid::decode) else {
						served.skipped += 1;
						continue;
					};
					let share = per_solver_leg.entry((bid.solver, leg)).or_default();
					if served.bids.len() >= MAX_ORDERBOOK_BIDS || *share >= MAX_BIDS_PER_SOLVER_LEG
					{
						served.capped += 1;
						continue;
					}
					*share += 1;
					served.bids.push(bid);
				}
				Ok(served)
			}

			fn visit_unit<E>(self) -> Result<ServedBids, E> {
				Ok(ServedBids::default())
			}

			fn visit_none<E>(self) -> Result<ServedBids, E> {
				Ok(ServedBids::default())
			}

			fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<ServedBids, A::Error> {
				while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
				Ok(ServedBids { skipped: 1, ..Default::default() })
			}

			fn visit_str<E>(self, _: &str) -> Result<ServedBids, E> {
				Ok(ServedBids { skipped: 1, ..Default::default() })
			}

			fn visit_u64<E>(self, _: u64) -> Result<ServedBids, E> {
				Ok(ServedBids { skipped: 1, ..Default::default() })
			}

			fn visit_i64<E>(self, _: i64) -> Result<ServedBids, E> {
				Ok(ServedBids { skipped: 1, ..Default::default() })
			}

			fn visit_f64<E>(self, _: f64) -> Result<ServedBids, E> {
				Ok(ServedBids { skipped: 1, ..Default::default() })
			}

			fn visit_bool<E>(self, _: bool) -> Result<ServedBids, E> {
				Ok(ServedBids { skipped: 1, ..Default::default() })
			}
		}

		deserializer.deserialize_any(BidsVisitor)
	}
}

/** A bid's `PackedUserOperation`, SCALE-encoded as Hyperbridge and the orderbook both take it. */
#[derive(Decode)]
struct PackedUserOperation {
	sender: [u8; 20],
	_nonce: [u8; 32],
	_init_code: Vec<u8>,
	call_data: Vec<u8>,
	_account_gas_limits: [u8; 32],
	_pre_verification_gas: [u8; 32],
	_gas_fees: [u8; 32],
	_paymaster_and_data: Vec<u8>,
	_signature: Vec<u8>,
}

/** A bid the HyperFX orderbook serves on an order. */
#[derive(Debug, PartialEq)]
pub struct OrderbookBid {
	/** The op's sender: the solver's account, which signed it. */
	pub solver: Address,
	/** `keccak256(callData)`, the identifier simplex files the same op under on Hyperbridge. */
	pub bid: B256,
	/** The SCALE-encoded op. */
	pub user_op: Vec<u8>,
}

impl OrderbookBid {
	/** The bid a SCALE-encoded op makes, or `None` when the op doesn't decode. */
	pub fn decode(user_op: Vec<u8>) -> Option<Self> {
		let op = PackedUserOperation::decode_all(&mut user_op.as_slice()).ok()?;
		Some(Self { solver: Address::from(op.sender), bid: keccak256(&op.call_data), user_op })
	}

	/** `filler_bids` id. The orderbook keeps one copy of an op, so the op's hash keys it. */
	pub fn id(&self, commitment: &B256) -> String {
		format!("{commitment}-{}-{}", self.solver, keccak256(&self.user_op))
	}
}

/**
 * The bids the orderbook serves on the orders that `fills` (commitment, block timestamp in
 * seconds) fill, read before the batch's transactions open so no lock waits on the request.
 *
 * The orderbook serves a bid for `serverInfo.bidTtlSecs` from receipt, then deletes it, so it
 * holds no bid on an older fill, and a chain still in its history sends no requests. Each
 * order is read once, [`ORDERS_PER_REQUEST`] to a request, with at most
 * [`CONCURRENT_REQUESTS`] requests in flight, all within [`BIDS_DEADLINE`].
 *
 * The read is best-effort, as the orderbook's prices are. An order or a bid the answer can't
 * give is skipped on its own, and an answer carrying `errors` still gives its `data`. Bids read
 * before the deadline are kept. Reads stop for [`BIDS_FAILURE_PAUSE`] only when a request
 * can't reach the orderbook, or when the deadline passes before any answer arrived. The orders
 * a read misses keep the bids Hyperbridge has.
 */
pub async fn read_orderbook_bids(
	orderbook: &Orderbook,
	fills: impl IntoIterator<Item = (B256, u64)>,
	now: u64,
) -> OrderbookBids {
	let (ttl, paused) = {
		let reads = orderbook.bid_reads.lock().unwrap();
		let paused = reads.paused_until.is_some_and(|until| until > Instant::now());
		(reads.ttl_secs.unwrap_or(DEFAULT_BID_TTL_SECS), paused)
	};
	let mut seen = HashSet::new();
	let orders: Vec<B256> = fills
		.into_iter()
		.filter(|(commitment, timestamp)| {
			now.saturating_sub(*timestamp) <= ttl && seen.insert(*commitment)
		})
		.map(|(commitment, _)| commitment)
		.collect();
	if orders.is_empty() {
		return OrderbookBids::new();
	}
	if paused {
		tracing::debug!(orders = orders.len(), "orderbook bids not read: a recent read failed");
		return OrderbookBids::new();
	}
	let read = BidsRead {
		orderbook,
		permits: Semaphore::new(CONCURRENT_REQUESTS),
		answered: AtomicBool::new(false),
		unreachable: Mutex::new(None),
		settled: AtomicUsize::new(0),
		bids: Mutex::new(OrderbookBids::new()),
	};
	let requests: Vec<_> =
		orders.chunks(ORDERS_PER_REQUEST).map(|chunk| read.chunk(chunk)).collect();
	let finished = tokio::time::timeout(BIDS_DEADLINE, join_all(requests)).await.is_ok();
	let BidsRead { answered, unreachable, settled, bids, .. } = read;
	let pause = match unreachable.into_inner().unwrap() {
		Some(reason) => Some(reason),
		None if !finished && !answered.into_inner() =>
			Some(format!("no answer within {}s", BIDS_DEADLINE.as_secs())),
		None => None,
	};
	if let Some(reason) = pause {
		tracing::warn!(
			orders = orders.len(),
			"could not read the orderbook's bids, pausing reads for {}s: {reason}",
			BIDS_FAILURE_PAUSE.as_secs()
		);
		orderbook.bid_reads.lock().unwrap().paused_until =
			Some(Instant::now() + BIDS_FAILURE_PAUSE);
	} else if !finished {
		tracing::warn!(
			orders = orders.len(),
			unread = orders.len().saturating_sub(settled.into_inner()),
			"the orderbook's bids on some orders weren't read within {}s",
			BIDS_DEADLINE.as_secs()
		);
	}
	bids.into_inner().unwrap()
}

/**
 * One read of a batch's orderbook bids. Its requests share its permits, so at most
 * [`CONCURRENT_REQUESTS`] answers are downloaded and held at once, and each request keeps what
 * it gave as soon as it has it, so the deadline costs only the requests still in flight.
 */
struct BidsRead<'a> {
	orderbook: &'a Orderbook,
	permits: Semaphore,
	/** Whether any request got an answer from the orderbook, whatever it held. */
	answered: AtomicBool,
	/** Why a request couldn't reach the orderbook, if one couldn't. */
	unreachable: Mutex<Option<String>>,
	/** How many orders' requests have finished. */
	settled: AtomicUsize,
	bids: Mutex<OrderbookBids>,
}

type BidsOutcome = Result<Option<GraphqlAnswer<BidsData>>, GraphqlFailure>;

impl BidsRead<'_> {
	/**
	 * `orders`' bids in one request. An answer over [`MAX_ANSWER_BYTES`] is read again one
	 * order to a request, so a busy order costs one more oversized answer, and only itself.
	 */
	async fn chunk(&self, orders: &[B256]) {
		match self.request(orders).await {
			Err(GraphqlFailure::TooLarge) if orders.len() > 1 => {
				join_all(orders.iter().map(|order| async move {
					let order = std::slice::from_ref(order);
					let outcome = self.request(order).await;
					self.keep(order, outcome);
				}))
				.await;
			},
			outcome => self.keep(orders, outcome),
		}
	}

	/** One request for `orders`' bids, sent once one of the read's permits is free. */
	async fn request(&self, orders: &[B256]) -> BidsOutcome {
		let _permit = self.permits.acquire().await;
		let variables: serde_json::Map<String, Value> = orders
			.iter()
			.enumerate()
			.map(|(i, commitment)| (format!("c{i}"), json!(commitment)))
			.collect();
		let query = bids_query(orders.len());
		let outcome =
			self.orderbook.graphql(&query, Value::Object(variables), REQUEST_TIMEOUT).await;
		if !matches!(outcome, Err(GraphqlFailure::Unreachable(_))) {
			self.answered.store(true, Ordering::Relaxed);
		}
		outcome
	}

	/** Keeps the bids one request gave on `orders`, and logs what it couldn't give. */
	fn keep(&self, orders: &[B256], outcome: BidsOutcome) {
		match outcome {
			Ok(None) => {},
			Ok(Some(answer)) => {
				let read = take_answer(self.orderbook, orders, answer);
				self.bids.lock().unwrap().extend(read);
			},
			Err(GraphqlFailure::Unreachable(err)) => {
				self.unreachable.lock().unwrap().get_or_insert_with(|| format!("{err:#}"));
			},
			Err(GraphqlFailure::TooLarge) =>
				for commitment in orders {
					tracing::warn!(
						%commitment,
						"the orderbook's bids on the order are over {MAX_ANSWER_BYTES} bytes; none stored"
					);
				},
			Err(failure @ GraphqlFailure::Malformed(_)) => {
				tracing::warn!(
					orders = orders.len(),
					"could not read the orderbook's bids: {failure}"
				);
			},
		}
		self.settled.fetch_add(orders.len(), Ordering::Relaxed);
	}
}

/** The bids an answer gives on `orders`, logging once per order what it left out. */
fn take_answer(
	orderbook: &Orderbook,
	orders: &[B256],
	answer: GraphqlAnswer<BidsData>,
) -> OrderbookBids {
	if let Some(summary) = answer.error_summary() {
		tracing::warn!(
			orders = orders.len(),
			"the orderbook's bids answer has errors: {summary:?}"
		);
	}
	let Some(data) = answer.data else { return OrderbookBids::new() };
	if let Some(ttl) = data.ttl_secs {
		let ttl = ttl.clamp(*BID_TTL_BOUNDS.start(), *BID_TTL_BOUNDS.end());
		orderbook.bid_reads.lock().unwrap().ttl_secs = Some(ttl);
	}
	let mut read = OrderbookBids::new();
	for (index, served) in data.orders {
		let Some(commitment) = orders.get(index) else { continue };
		if served.skipped > 0 {
			tracing::warn!(%commitment, entries = served.skipped, "skipped orderbook entries that aren't bids");
		}
		if served.capped > 0 {
			tracing::debug!(%commitment, bids = served.capped, "orderbook bids past the caps not stored");
		}
		if !served.bids.is_empty() {
			read.insert(*commitment, served.bids);
		}
	}
	read
}

/**
 * Stores the orderbook's bids on an order, in one statement. An op Hyperbridge already has a
 * row for is left to that row, and [`drop_orderbook_copy`] removes this one when Hyperbridge's
 * lands later. Reading the same bids again changes nothing.
 *
 * The caller holds the order's lock (`Gateway::lock`), which `BidPlaced` takes too: the two run
 * on different chains' transactions, and without it neither would see the other's row.
 */
pub async fn record_orderbook_bids(
	db: &Transaction<'_>,
	commitment: &B256,
	bids: &[OrderbookBid],
) -> anyhow::Result<()> {
	if bids.is_empty() {
		return Ok(());
	}
	let ids: Vec<String> = bids.iter().map(|bid| bid.id(commitment)).collect();
	let fillers: Vec<String> = bids.iter().map(|bid| bid.solver.to_string()).collect();
	let hashes: Vec<String> = bids.iter().map(|bid| bid.bid.to_string()).collect();
	let data: Vec<String> =
		bids.iter().map(|bid| format!("0x{}", hex::encode(&bid.user_op))).collect();
	db.execute(
		"INSERT INTO app.filler_bids (id, commitment, filler, bid, bid_data)
		 SELECT served.id, $1::text, served.filler, served.bid, served.bid_data
		 FROM unnest($2::text[], $3::text[], $4::text[], $5::text[])
		   AS served(id, filler, bid, bid_data)
		 WHERE NOT EXISTS (
		   SELECT 1 FROM app.filler_bids placed
		   WHERE placed.commitment = $1::text AND lower(placed.bid_data) = served.bid_data
		 )
		 ON CONFLICT (id) DO NOTHING",
		&[&commitment.to_string(), &ids, &fillers, &hashes, &data],
	)
	.await?;
	Ok(())
}

#[cfg(test)]
mod tests {
	use super::*;
	use codec::Encode;

	#[tokio::test]
	async fn a_block_one_node_is_behind_is_read_from_the_node_that_has_it() {
		use crate::failover::tests::{MockRpc, Reply};
		let log = LogMeta {
			address: Default::default(),
			block_number: 7,
			block_hash: B256::repeat_byte(7),
			block_timestamp: 0,
			transaction_hash: B256::ZERO,
			transaction_index: 0,
			log_index: 0,
		};
		let behind = MockRpc::start(Reply::Null).await;
		let ahead =
			MockRpc::start(Reply::Body(r#"{"result":{"block":{"extrinsics":["0x01"]}}}"#)).await;
		let rpc = SubstrateRpc::new(&[&behind.url, &ahead.url], reqwest::Client::new());
		assert_eq!(block_extrinsics(&rpc, &log).await.unwrap(), Some(vec![json!("0x01")]));
		// With every node behind, the bid is retried rather than stored without its extrinsic.
		let rpc = SubstrateRpc::new(&[&behind.url], reqwest::Client::new());
		let err = block_extrinsics(&rpc, &log).await.unwrap_err();
		assert!(crate::errors::is_transient(&err), "{err:#}");
		// A node that has the block and still answers without a body has pruned it.
		let pruned = MockRpc::start(Reply::Body(r#"{"result":"0x07"}"#)).await;
		let rpc = SubstrateRpc::new(&[&pruned.url], reqwest::Client::new());
		assert_eq!(block_extrinsics(&rpc, &log).await.unwrap(), None);
	}

	/** A SCALE-encoded `PackedUserOperation` from `sender` calling `call_data`. */
	fn user_op(sender: Address, call_data: &[u8]) -> Vec<u8> {
		let mut op = sender.to_vec();
		op.extend([7u8; 32]); // nonce
		op.extend(Vec::<u8>::new().encode()); // initCode
		op.extend(call_data.to_vec().encode());
		op.extend([1u8; 96]); // accountGasLimits, preVerificationGas, gasFees
		op.extend(Vec::<u8>::new().encode()); // paymasterAndData
		op.extend(vec![9u8; 65].encode()); // signature
		op
	}

	#[test]
	fn an_orderbook_op_names_its_sender_and_call_data_hash() {
		let solver = Address::repeat_byte(0xab);
		let op = user_op(solver, b"fillOrder");
		let bid = OrderbookBid::decode(op.clone()).unwrap();
		assert_eq!(bid.solver, solver);
		assert_eq!(bid.bid, keccak256(b"fillOrder"));
		let commitment = B256::repeat_byte(1);
		assert_eq!(bid.id(&commitment), format!("{commitment}-{solver}-{}", keccak256(&op)));
		// An op with bytes to spare, or short of them, is no op.
		assert_eq!(OrderbookBid::decode([op.clone(), vec![0]].concat()), None);
		assert_eq!(OrderbookBid::decode(op[..op.len() - 1].to_vec()), None);
	}

	#[test]
	fn one_request_reads_each_order_under_its_own_alias() {
		assert_eq!(
			bids_query(2),
			"query Bids($c0: Bytes!, $c1: Bytes!) { serverInfo { bidTtlSecs } \
			 c0: bids(commitment: $c0) { leg userOp } c1: bids(commitment: $c1) { leg userOp } }"
		);
	}

	/** What a mock orderbook was asked. */
	#[derive(Default)]
	struct Served {
		requests: AtomicUsize,
		in_flight: AtomicUsize,
		most_in_flight: AtomicUsize,
	}

	impl Served {
		fn requests(&self) -> usize {
			self.requests.load(Ordering::SeqCst)
		}
	}

	/**
	 * An orderbook on a local port that answers each request as `answer` says, from the
	 * commitments it asks about. Returns the URL and what it was asked.
	 */
	async fn orderbook_answering(
		answer: impl Fn(Vec<String>) -> (u16, String) + Clone + Send + Sync + 'static,
	) -> (String, std::sync::Arc<Served>) {
		orderbook_answering_after(|_| Duration::ZERO, answer).await
	}

	/** [`orderbook_answering`], each answer sent after the wait `delay` gives its commitments. */
	async fn orderbook_answering_after(
		delay: impl Fn(&[String]) -> Duration + Clone + Send + Sync + 'static,
		answer: impl Fn(Vec<String>) -> (u16, String) + Clone + Send + Sync + 'static,
	) -> (String, std::sync::Arc<Served>) {
		let served = std::sync::Arc::new(Served::default());
		let counted = served.clone();
		let app = axum::Router::new().fallback(move |axum::Json(request): axum::Json<Value>| {
			let (delay, answer, counted) = (delay.clone(), answer.clone(), counted.clone());
			async move {
				counted.requests.fetch_add(1, Ordering::SeqCst);
				let in_flight = counted.in_flight.fetch_add(1, Ordering::SeqCst) + 1;
				counted.most_in_flight.fetch_max(in_flight, Ordering::SeqCst);
				let variables = request["variables"].as_object().cloned().unwrap_or_default();
				let mut orders: Vec<(usize, String)> = variables
					.into_iter()
					.map(|(name, value)| {
						(name[1..].parse().unwrap(), value.as_str().unwrap().to_string())
					})
					.collect();
				orders.sort();
				let orders: Vec<String> = orders.into_iter().map(|(_, c)| c).collect();
				tokio::time::sleep(delay(&orders)).await;
				let (status, body) = answer(orders);
				counted.in_flight.fetch_sub(1, Ordering::SeqCst);
				let status = axum::http::StatusCode::from_u16(status).unwrap();
				(status, [("content-type", "application/json")], body)
			}
		});
		let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
		let url = format!("http://{}/graphql", listener.local_addr().unwrap());
		tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
		(url, served)
	}

	/** `data` giving each of `orders` the entries `entries(order)` returns, as JSON text. */
	fn data(ttl: u64, orders: &[String], entries: impl Fn(&str) -> String) -> String {
		let aliases: Vec<String> = orders
			.iter()
			.enumerate()
			.map(|(i, order)| format!(r#""c{i}":{}"#, entries(order)))
			.collect();
		format!(r#"{{"serverInfo":{{"bidTtlSecs":{ttl}}},{}}}"#, aliases.join(","))
	}

	fn entry(leg: u64, op: &[u8]) -> String {
		format!(r#"{{"leg":{leg},"userOp":"0x{}"}}"#, hex::encode(op))
	}

	fn paused(orderbook: &Orderbook) -> bool {
		orderbook.bid_reads.lock().unwrap().paused_until.is_some()
	}

	#[tokio::test]
	async fn orderbook_bids_are_read_once_per_order_while_the_orderbook_serves_them() {
		let op = user_op(Address::repeat_byte(0xab), b"fillOrder");
		let entries = format!("[{},{{\"leg\":0,\"userOp\":\"0x1234\"}}]", entry(0, &op));
		let (url, served) = orderbook_answering(move |orders| {
			(200, format!(r#"{{"data":{}}}"#, data(900, &orders, |_| entries.clone())))
		})
		.await;
		let orderbook = Orderbook::new(Some(url), reqwest::Client::new());
		let (a, b, old) = (B256::repeat_byte(1), B256::repeat_byte(2), B256::repeat_byte(3));
		let now = 1_800_000_000;

		// Past the default TTL nothing is asked, so the orderbook's own TTL is still unknown.
		assert!(read_orderbook_bids(&orderbook, [(old, now - 700)], now).await.is_empty());
		assert_eq!(served.requests(), 0);
		assert_eq!(orderbook.bid_reads.lock().unwrap().ttl_secs, None);
		// A partial and a full fill of `a`, a fill of `b`, and an old fill: `a` and `b` are read,
		// in one request, each without the op that doesn't decode.
		let fills = [(a, now - 10), (b, now - 5), (a, now), (old, now - 700)];
		let read = read_orderbook_bids(&orderbook, fills, now).await;
		assert_eq!(served.requests(), 1);
		let expected = vec![OrderbookBid::decode(op.clone()).unwrap()];
		assert_eq!((read.len(), &read[&a], &read[&b]), (2, &expected, &expected));
		// The orderbook's own TTL now decides which fills are read.
		assert_eq!(orderbook.bid_reads.lock().unwrap().ttl_secs, Some(900));
		assert_eq!(read_orderbook_bids(&orderbook, [(a, now - 700)], now).await.len(), 1);
		assert!(read_orderbook_bids(&orderbook, [(a, now - 901)], now).await.is_empty());
		let unset = Orderbook::new(None, reqwest::Client::new());
		assert!(read_orderbook_bids(&unset, [(a, now)], now).await.is_empty());
	}

	/** One solver's bids on one leg can't fill an order's share, and an order keeps 64. */
	#[tokio::test]
	async fn an_order_keeps_a_few_bids_per_solver_and_leg() {
		let busy = Address::repeat_byte(0xee);
		let mut entries: Vec<String> = (0..12u8).map(|i| entry(0, &user_op(busy, &[i]))).collect();
		entries.extend((0..3u8).map(|i| entry(1, &user_op(busy, &[i]))));
		entries.extend((0..70u8).map(|i| entry(0, &user_op(Address::repeat_byte(i), b"x"))));
		let entries = format!("[{}]", entries.join(","));
		let (url, _) = orderbook_answering(move |orders| {
			(200, format!(r#"{{"data":{}}}"#, data(600, &orders, |_| entries.clone())))
		})
		.await;
		let orderbook = Orderbook::new(Some(url), reqwest::Client::new());
		let order = B256::repeat_byte(1);
		let read = read_orderbook_bids(&orderbook, [(order, 0)], 0).await;
		let bids = &read[&order];
		assert_eq!(bids.len(), MAX_ORDERBOOK_BIDS);
		// 8 of the busy solver's 12 on leg 0, its 3 on leg 1, then the best 53 others.
		assert_eq!(bids.iter().filter(|bid| bid.solver == busy).count(), 11);
		assert_eq!(bids[11].solver, Address::repeat_byte(0));
		assert_eq!(bids[63].solver, Address::repeat_byte(52));
	}

	/**
	 * An answer the orderbook shouldn't give costs only what it breaks: no panic, no pause, and
	 * one order's or one bid's odd value doesn't cost the rest.
	 */
	#[tokio::test]
	async fn an_odd_answer_costs_only_what_it_breaks() {
		let op = user_op(Address::repeat_byte(0xab), b"fillOrder");
		let good = entry(0, &op);
		let body = std::sync::Arc::new(std::sync::Mutex::new(String::new()));
		let current = body.clone();
		let (url, _) = orderbook_answering(move |_| (200, current.lock().unwrap().clone())).await;
		let orderbook = Orderbook::new(Some(url), reqwest::Client::new());
		let orders = [B256::repeat_byte(1), B256::repeat_byte(2), B256::repeat_byte(3)];
		let read = |answer: String| {
			*body.lock().unwrap() = answer;
			read_orderbook_bids(&orderbook, orders.map(|order| (order, 0)), 0)
		};

		for answer in [r#"{"data":[]}"#, r#"{"data":1}"#, "not json", r#"{"data":null}"#, "[]"] {
			assert!(read(answer.into()).await.is_empty(), "{answer}");
		}
		assert!(!paused(&orderbook), "an answer that arrived doesn't pause reads");

		// One order's value is null, one's isn't a list, and the last has odd entries around a bid.
		let odd = format!(
			r#"{{"errors":[{{"message":"line\nbreak"}}],"data":{{"serverInfo":null,"c0":null,"c1":{{"leg":0}},"c2":[7,{{}},{{"leg":"0","userOp":"0x{op}"}},{{"leg":0,"userOp":[1]}},{good}],"c9":[{good}]}}}}"#,
			op = hex::encode(&op)
		);
		let bids = read(odd).await;
		assert_eq!(bids.len(), 1);
		assert_eq!(bids[&orders[2]], vec![OrderbookBid::decode(op).unwrap()]);
		assert_eq!(orderbook.bid_reads.lock().unwrap().ttl_secs, None);
	}

	#[tokio::test]
	async fn a_reported_ttl_is_held_to_its_bounds() {
		let ttl = std::sync::Arc::new(std::sync::atomic::AtomicU64::new(0));
		let reported = ttl.clone();
		let (url, _) = orderbook_answering(move |orders| {
			let ttl = reported.load(std::sync::atomic::Ordering::SeqCst);
			(200, format!(r#"{{"data":{}}}"#, data(ttl, &orders, |_| "[]".into())))
		})
		.await;
		let orderbook = Orderbook::new(Some(url), reqwest::Client::new());
		for (served, held) in [(0, 60), (999_999, 3600), (900, 900)] {
			ttl.store(served, std::sync::atomic::Ordering::SeqCst);
			read_orderbook_bids(&orderbook, [(B256::ZERO, 0)], 0).await;
			assert_eq!(orderbook.bid_reads.lock().unwrap().ttl_secs, Some(held));
		}
	}

	/**
	 * An answer over the cap is read again one order to a request, and only an order whose own
	 * bids pass the cap goes without. Those requests share the read's permits with the rest, so
	 * no more than [`CONCURRENT_REQUESTS`] are ever in flight.
	 */
	#[tokio::test]
	async fn an_answer_over_the_cap_is_read_again_an_order_at_a_time() {
		let op = user_op(Address::repeat_byte(0xab), b"fillOrder");
		let good = format!("[{}]", entry(0, &op));
		let busy = B256::repeat_byte(9).to_string();
		let oversized = std::sync::Arc::new(format!(
			r#"{{"data":{{"padding":"{}"}}}}"#,
			"x".repeat(MAX_ANSWER_BYTES)
		));
		let (url, served) = orderbook_answering_after(
			|_| Duration::from_millis(5),
			move |orders| {
				if orders.len() > 1 || orders.contains(&busy) {
					return (200, oversized.to_string());
				}
				(200, format!(r#"{{"data":{}}}"#, data(600, &orders, |_| good.clone())))
			},
		)
		.await;
		let orderbook = Orderbook::new(Some(url), reqwest::Client::new());
		let orders: Vec<B256> = (1..=12).map(B256::repeat_byte).collect();
		let read = read_orderbook_bids(&orderbook, orders.iter().map(|o| (*o, 0)), 0).await;
		// Two requests of 10 and 2 orders, then each order alone.
		assert_eq!(served.requests(), 2 + 12);
		assert_eq!(served.most_in_flight.load(Ordering::SeqCst), CONCURRENT_REQUESTS);
		let mut kept: Vec<B256> = read.keys().copied().collect();
		kept.sort();
		let expected: Vec<B256> = orders.iter().copied().filter(|o| *o != orders[8]).collect();
		assert_eq!(kept, expected);
		assert!(!paused(&orderbook));
	}

	/**
	 * A read that runs out of time after the orderbook answered keeps the bids it read, and
	 * doesn't pause reads: the orderbook is up, only some orders took too long.
	 */
	#[tokio::test]
	async fn a_read_out_of_time_after_an_answer_keeps_it_without_pausing() {
		let op = user_op(Address::repeat_byte(0xab), b"fillOrder");
		let good = format!("[{}]", entry(0, &op));
		let slow = B256::repeat_byte(35).to_string();
		let (url, _) = orderbook_answering_after(
			move |orders| {
				if orders.contains(&slow) {
					BIDS_DEADLINE * 10
				} else {
					Duration::ZERO
				}
			},
			move |orders| (200, format!(r#"{{"data":{}}}"#, data(600, &orders, |_| good.clone()))),
		)
		.await;
		let orderbook = Orderbook::new(Some(url), reqwest::Client::new());
		// The first request's 10 orders are answered; the second's, holding the slow one, aren't.
		let orders: Vec<B256> = (21..=40).map(B256::repeat_byte).collect();
		let started = Instant::now();
		let read = read_orderbook_bids(&orderbook, orders.iter().map(|o| (*o, 0)), 0).await;
		assert!(started.elapsed() < BIDS_DEADLINE + Duration::from_secs(1));
		let mut kept: Vec<B256> = read.keys().copied().collect();
		kept.sort();
		assert_eq!(kept, orders[..ORDERS_PER_REQUEST]);
		assert!(!paused(&orderbook));
	}

	/**
	 * A read has one deadline for all its requests, which run together, and an orderbook that
	 * doesn't answer, or answers with an error status, pauses reads.
	 */
	#[tokio::test]
	async fn an_orderbook_that_doesnt_answer_costs_one_deadline_then_pauses_reads() {
		let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
		let url = format!("http://{}/graphql", listener.local_addr().unwrap());
		tokio::spawn(async move {
			let mut held = vec![];
			while let Ok((socket, _)) = listener.accept().await {
				held.push(socket);
			}
		});
		let orderbook = Orderbook::new(Some(url), reqwest::Client::new());
		let orders = (0..25u8).map(|i| (B256::repeat_byte(i), 0));
		let started = Instant::now();
		assert!(read_orderbook_bids(&orderbook, orders.clone(), 0).await.is_empty());
		let waited = started.elapsed();
		assert!(
			waited >= BIDS_DEADLINE && waited < BIDS_DEADLINE + Duration::from_secs(1),
			"{waited:?}"
		);
		assert!(paused(&orderbook));
		// While paused, nothing is asked.
		let started = Instant::now();
		assert!(read_orderbook_bids(&orderbook, orders, 0).await.is_empty());
		assert!(started.elapsed() < Duration::from_millis(100));

		let (url, _) = orderbook_answering(|_| (503, "{}".into())).await;
		let orderbook = Orderbook::new(Some(url), reqwest::Client::new());
		assert!(read_orderbook_bids(&orderbook, [(B256::ZERO, 0)], 0).await.is_empty());
		assert!(paused(&orderbook));
	}

	fn place_bid(pallet: u8, commitment: B256, bid: B256, user_op: &[u8]) -> Vec<u8> {
		let mut call = vec![pallet, PLACE_BID_CALL_INDEX];
		call.extend_from_slice(commitment.as_slice());
		call.extend_from_slice(bid.as_slice());
		call.extend(user_op.to_vec().encode());
		call
	}

	#[test]
	fn finds_the_matching_bid_wherever_it_is_nested() {
		let commitment = B256::repeat_byte(0x11);
		let bid = B256::repeat_byte(0x22);
		let other = B256::repeat_byte(0x33);
		// A signed extrinsic's header, then the call.
		let header = [0x84u8, 0x00, 0xaa, 0xbb];
		let direct = [&header[..], &place_bid(94, commitment, bid, b"op")].concat();
		assert_eq!(extract_user_op(&direct, &commitment, &bid), Some(b"op".to_vec()));

		// utility.batch(vec![place_bid(other order), place_bid(this), place_bid(same order, other
		// bid)])
		let mut batch = vec![0x28, 0x00];
		batch.extend(Compact(3u32).encode());
		batch.extend(place_bid(94, other, bid, b"first"));
		batch.extend(place_bid(94, commitment, bid, b"second"));
		batch.extend(place_bid(94, commitment, other, b"third"));
		let batched = [&header[..], &batch].concat();
		assert_eq!(extract_user_op(&batched, &commitment, &bid), Some(b"second".to_vec()));
		assert_eq!(extract_user_op(&batched, &commitment, &other), Some(b"third".to_vec()));
		assert_eq!(extract_user_op(&batched, &other, &other), None);

		// The same bytes behind another call index aren't a place_bid.
		let mut wrong_call = place_bid(94, commitment, bid, b"op");
		wrong_call[1] = 1;
		assert_eq!(extract_user_op(&[&header[..], &wrong_call].concat(), &commitment, &bid), None);
		// A truncated payload is no match.
		let truncated = &direct[..direct.len() - 1];
		assert_eq!(extract_user_op(truncated, &commitment, &bid), None);
	}

	#[test]
	fn bid_ids_use_the_ss58_filler() {
		let commitment: B256 = "0x1e5aac55b5069b58d6a053f332b737a26d4b7d3837cdcecc5a4485f460927307"
			.parse()
			.unwrap();
		let alice: B256 = "0xd43593c715fdd31c61141abd04a99fd6822c8558854ccde39a5684e7a56da27d"
			.parse()
			.unwrap();
		assert_eq!(
			bid_id(&commitment, &alice, 12597100, 7),
			"0x1e5aac55b5069b58d6a053f332b737a26d4b7d3837cdcecc5a4485f460927307-15oF4uVJwmo4TdGW7VfQxNLavjCXviqxT9S1MgbjMNHr6Sp5-12597100-7"
		);
	}
}
