//! `filler_bids`: one row per `intentsCoprocessor.BidPlaced` on Hyperbridge, with the bid's
//! user operation recovered from the `place_bid` call that raised it, and one per bid the HyperFX
//! orderbook serves on an order when its fill is indexed.

use std::{
	collections::{HashMap, HashSet},
	sync::atomic::Ordering,
	time::{Duration, Instant},
};

use alloy::primitives::{keccak256, Address, B256};
use codec::{Compact, Decode, DecodeAll};
use serde::Deserialize;
use serde_json::{json, Value};
use tokio_postgres::Transaction;

use crate::{
	chains::Chain,
	registry::LogMeta,
	services::prices::Orderbook,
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
/** The most bids stored on one order from one read. The orderbook serves them best first. */
pub const MAX_ORDERBOOK_BIDS: usize = 64;
/** How many orders one request reads the bids of. */
pub const ORDERS_PER_REQUEST: usize = 50;
/**
 * How long a read of orders' bids may take. It runs before the batch's transactions open, so
 * the chain's indexing waits on it.
 */
const BIDS_TIMEOUT: Duration = Duration::from_secs(2);
/** How long reads of orders' bids stop after one fails, so a dead orderbook costs one wait. */
pub const BIDS_FAILURE_PAUSE: Duration = Duration::from_secs(10);

/** The bids the orderbook served on the orders a batch fills, by commitment. */
pub type OrderbookBids = HashMap<B256, Vec<OrderbookBid>>;

/** The query for `count` orders' bids: `$c{i}` is the commitment, `c{i}` its bids. */
fn bids_query(count: usize) -> String {
	let params: Vec<String> = (0..count).map(|i| format!("$c{i}: Bytes!")).collect();
	let fields: Vec<String> = (0..count)
		.map(|i| format!("c{i}: bids(commitment: $c{i}) {{ userOp }}"))
		.collect();
	format!(
		"query Bids({}) {{ serverInfo {{ bidTtlSecs }} {} }}",
		params.join(", "),
		fields.join(" ")
	)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ServerInfo {
	bid_ttl_secs: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ServedBid {
	user_op: String,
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
 * order is read once, [`ORDERS_PER_REQUEST`] to a request, and keeps its first
 * [`MAX_ORDERBOOK_BIDS`] bids. The read is best-effort, as the orderbook's prices are: a
 * failure is logged, the orders keep the bids Hyperbridge has, and reads stop for
 * [`BIDS_FAILURE_PAUSE`]. An op that doesn't decode is skipped on its own.
 */
pub async fn read_orderbook_bids(
	orderbook: &Orderbook,
	fills: impl IntoIterator<Item = (B256, u64)>,
	now: u64,
) -> OrderbookBids {
	let ttl = match orderbook.bid_ttl_secs.load(Ordering::Relaxed) {
		0 => DEFAULT_BID_TTL_SECS,
		ttl => ttl,
	};
	let mut seen = HashSet::new();
	let orders: Vec<B256> = fills
		.into_iter()
		.filter(|(commitment, timestamp)| {
			now.saturating_sub(*timestamp) <= ttl && seen.insert(*commitment)
		})
		.map(|(commitment, _)| commitment)
		.collect();
	let mut bids = OrderbookBids::new();
	for chunk in orders.chunks(ORDERS_PER_REQUEST) {
		let paused_until = *orderbook.bids_paused_until.lock().unwrap();
		if paused_until.is_some_and(|until| until > Instant::now()) {
			tracing::debug!(orders = chunk.len(), "orderbook bids not read: a recent read failed");
			break;
		}
		match read_chunk(orderbook, chunk).await {
			Ok(Some(read)) => bids.extend(read),
			Ok(None) => break,
			Err(err) => {
				tracing::warn!(
					orders = chunk.len(),
					"could not read the orderbook's bids, pausing reads for {}s: {err:#}",
					BIDS_FAILURE_PAUSE.as_secs()
				);
				*orderbook.bids_paused_until.lock().unwrap() =
					Some(Instant::now() + BIDS_FAILURE_PAUSE);
				break;
			},
		}
	}
	bids
}

/** One request for `orders`' bids, or `None` when `HYPERFX_ORDERBOOK_URL` is unset. */
async fn read_chunk(
	orderbook: &Orderbook,
	orders: &[B256],
) -> anyhow::Result<Option<OrderbookBids>> {
	let variables: serde_json::Map<String, Value> = orders
		.iter()
		.enumerate()
		.map(|(i, commitment)| (format!("c{i}"), json!(commitment)))
		.collect();
	let Some(mut data) = orderbook
		.graphql(&bids_query(orders.len()), Value::Object(variables), BIDS_TIMEOUT)
		.await?
	else {
		return Ok(None);
	};
	let server_info: ServerInfo = serde_json::from_value(data["serverInfo"].take())?;
	orderbook.bid_ttl_secs.store(server_info.bid_ttl_secs, Ordering::Relaxed);
	let mut read = OrderbookBids::new();
	for (i, commitment) in orders.iter().enumerate() {
		let served: Vec<ServedBid> = serde_json::from_value(data[format!("c{i}")].take())?;
		let bids: Vec<OrderbookBid> = served
			.into_iter()
			.filter_map(|served| {
				let bid = hex::decode(served.user_op.trim_start_matches("0x"))
					.ok()
					.and_then(OrderbookBid::decode);
				if bid.is_none() {
					tracing::warn!(%commitment, "skipping an orderbook bid whose op doesn't decode");
				}
				bid
			})
			.take(MAX_ORDERBOOK_BIDS)
			.collect();
		if !bids.is_empty() {
			read.insert(*commitment, bids);
		}
	}
	Ok(Some(read))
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
			 c0: bids(commitment: $c0) { userOp } c1: bids(commitment: $c1) { userOp } }"
		);
	}

	#[tokio::test]
	async fn orderbook_bids_are_read_once_per_order_while_the_orderbook_serves_them() {
		use crate::failover::tests::{MockRpc, Reply};
		let op = user_op(Address::repeat_byte(0xab), b"fillOrder");
		let many: Vec<String> = (0..70u8)
			.map(|i| {
				format!(
					r#"{{"userOp":"0x{}"}}"#,
					hex::encode(user_op(Address::repeat_byte(i), b"x"))
				)
			})
			.collect();
		// The mock answers every request alike, so a request for more than two orders, or for
		// one twice, would find no `c2` and fail.
		let body = format!(
			r#"{{"data":{{"serverInfo":{{"bidTtlSecs":900}},"c0":[{{"userOp":"0x{}"}},{{"userOp":"0x1234"}}],"c1":[{}]}}}}"#,
			hex::encode(&op),
			many.join(",")
		);
		let body: &'static str = Box::leak(body.into_boxed_str());
		let mock = MockRpc::start(Reply::Body(body)).await;
		let orderbook = Orderbook::new(Some(mock.url.clone()), reqwest::Client::new());
		let (a, b, old) = (B256::repeat_byte(1), B256::repeat_byte(2), B256::repeat_byte(3));
		let now = 1_800_000_000;

		// Past the default TTL nothing is asked, so the orderbook's own TTL is still unknown.
		assert!(read_orderbook_bids(&orderbook, [(old, now - 700)], now).await.is_empty());
		assert_eq!(orderbook.bid_ttl_secs.load(Ordering::Relaxed), 0);
		// A partial and a full fill of `a`, a fill of `b`, and an old fill: `a` and `b` are read.
		let fills = [(a, now - 10), (b, now - 5), (a, now), (old, now - 700)];
		let read = read_orderbook_bids(&orderbook, fills, now).await;
		assert_eq!(read.len(), 2);
		// The op that doesn't decode is skipped, and `b` keeps its best 64 of 70.
		assert_eq!(read[&a], vec![OrderbookBid::decode(op.clone()).unwrap()]);
		assert_eq!(read[&b].len(), MAX_ORDERBOOK_BIDS);
		assert_eq!(read[&b][0].solver, Address::repeat_byte(0));
		// The orderbook's own TTL now decides which fills are read.
		assert_eq!(orderbook.bid_ttl_secs.load(Ordering::Relaxed), 900);
		assert_eq!(read_orderbook_bids(&orderbook, [(a, now - 700)], now).await.len(), 1);
		assert!(read_orderbook_bids(&orderbook, [(a, now - 901)], now).await.is_empty());

		// A failed read is no bids rather than an error, and pauses reads.
		mock.set(Reply::Body(r#"{"errors":[{"message":"down"}],"data":null}"#));
		assert!(read_orderbook_bids(&orderbook, [(a, now)], now).await.is_empty());
		mock.set(Reply::Body(body));
		assert!(read_orderbook_bids(&orderbook, [(a, now)], now).await.is_empty());
		*orderbook.bids_paused_until.lock().unwrap() = None;
		assert_eq!(read_orderbook_bids(&orderbook, [(a, now)], now).await.len(), 1);
		mock.set(Reply::Status(503));
		assert!(read_orderbook_bids(&orderbook, [(a, now)], now).await.is_empty());
		assert!(orderbook.bids_paused_until.lock().unwrap().is_some());
		let unset = Orderbook::new(None, reqwest::Client::new());
		assert!(read_orderbook_bids(&unset, [(a, now)], now).await.is_empty());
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
