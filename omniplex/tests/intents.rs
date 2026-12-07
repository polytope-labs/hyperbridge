//! The intent gateway's order service against the real `app` schema. Set
//! `INDEXER_TEST_DATABASE_URL` to run. `INDEXER_TEST_NEXUS_RPC` (a Nexus node's HTTP RPC) runs
//! the live bid test.

mod common;

use std::{
	collections::{BTreeMap, HashMap},
	sync::Arc,
};

use alloy::{
	primitives::{Address, Bytes, B256, U256},
	providers::{Provider, ProviderBuilder},
	transports::mock::Asserter,
};
use async_trait::async_trait;
use common::{database, text};
use omniplex::{
	chains::Chain,
	config::{ChainConfig, ChainKind, Config, Contracts, Environment},
	handlers::{
		abi::{pallets::IntentsCoprocessor, IntentGatewayV3},
		intents::{
			bids::{
				drop_orderbook_copy, extract_user_op, record_orderbook_bids, OrderbookBid,
				OrderbookBids,
			},
			calls::{Order, TokenAmount},
			dust::{record_dust, Dust},
			orders::{FeeToken, FillKind, FillReceipt, Gateway, Market, TxMeta},
			BidPlaced, PartialFill,
		},
	},
	registry::{EventContext, EventHandler, LogMeta},
	services::{decimal::Dec, prices::Orderbook},
	store::OrderStatus,
	substrate::SubstrateRpc,
	Indexer,
};
use tokio_postgres::Transaction;

const USDC: Address = alloy::primitives::address!("833589fcd6edb6e08f4c7c32d4f71b54bda02913");
const WETH: Address = alloy::primitives::address!("4200000000000000000000000000000000000006");
const CNGN: Address = alloy::primitives::address!("46c85152bfe9f96829aa94755d9f915f9b10ef5f");
const USER: Address = alloy::primitives::address!("3c43ad0f71bb11ba2cc9466c2c8614bbb2589d3d");
const BENEFICIARY: Address =
	alloy::primitives::address!("da64d52fa817be25a7e492bb470b621adc3d40c2");
const FILLER: &str = "0xce319986ca4D5d0893751a628D0db3Dc8fc91d62";
const REFERRER: &str = "0x4879706572465800000000000000000000000000000000000000000000000000";

/** USDC at $1 with 6 decimals, WETH at $3 with no decimals, cNGN unpriced. */
struct TestMarket {
	tokens: HashMap<Address, (&'static str, u8)>,
	prices: HashMap<&'static str, &'static str>,
}

impl TestMarket {
	fn new() -> Self {
		Self {
			tokens: HashMap::from([(USDC, ("USDC", 6)), (WETH, ("WETH", 0)), (CNGN, ("cNGN", 6))]),
			prices: HashMap::from([("USDC", "1"), ("WETH", "3")]),
		}
	}
}

#[async_trait]
impl Market for TestMarket {
	async fn token_metadata(&self, token: Address) -> anyhow::Result<(String, u8)> {
		let (symbol, decimals) =
			self.tokens.get(&token).ok_or_else(|| anyhow::anyhow!("{token} has no code"))?;
		Ok((symbol.to_string(), *decimals))
	}

	async fn usd_price(&self, symbol: &str) -> Option<Dec> {
		self.prices.get(symbol).map(|p| Dec::parse(p).unwrap())
	}
}

fn gateway<'a>(db: &'a Transaction<'a>, market: &'a TestMarket) -> Gateway<'a> {
	Gateway { db, chain: "8453", state_machine: "EVM-8453", market }
}

fn token(address: Address, amount: u64) -> TokenAmount {
	TokenAmount { token: address.into_word(), amount: U256::from(amount) }
}

fn order(inputs: Vec<TokenAmount>, outputs: Vec<TokenAmount>, nonce: u64) -> Order {
	Order {
		user: USER.into_word(),
		source: "EVM-8453".into(),
		destination: "EVM-8453".into(),
		deadline: U256::from(53459566u64),
		nonce: U256::from(nonce),
		fees: U256::from(15086),
		session: "0xF162C33f96613888C86c1F95ab66F93A3Ed72303".parse().unwrap(),
		predispatch: vec![],
		predispatch_call: Bytes::new(),
		inputs,
		beneficiary: BENEFICIARY.into_word(),
		outputs,
		output_call: Bytes::new(),
	}
}

fn tx(byte: u8, block_number: u64, log_index: u64) -> TxMeta {
	TxMeta {
		transaction_hash: B256::repeat_byte(byte).to_string(),
		block_number,
		timestamp: 1_793_708_000 + block_number,
		log_index,
	}
}

async fn place(g: &Gateway<'_>, order: &Order, tx: &TxMeta) -> String {
	let commitment = order.commitment().to_string();
	let fee = FeeToken { address: format!("{:#x}", USDC), decimals: 6 };
	g.get_or_create_order(order, &commitment, REFERRER, Some(&fee), Some("0xop"), tx)
		.await
		.unwrap();
	g.update_order_status(&commitment, OrderStatus::Placed, tx, None).await.unwrap();
	commitment
}

async fn one(db: &Transaction<'_>, sql: &str) -> Option<String> {
	text(db, sql).await
}

/**
 * Lets rows reference an order that isn't indexed yet. The migration has no foreign key
 * constraints (relations are `@foreignKey` comments), so this is a no-op there; it keeps the
 * tests working against a database built with SubQuery's constraints.
 */
async fn defer_foreign_keys(db: &Transaction<'_>) {
	db.batch_execute("SET CONSTRAINTS ALL DEFERRED").await.unwrap();
}

#[tokio::test]
async fn placement_writes_the_order_points_volume_and_user() {
	let Some(mut client) = database().await else { return };
	let db = client.transaction().await.unwrap();
	let market = TestMarket::new();
	let g = gateway(&db, &market);
	let order = order(vec![token(USDC, 8_256_869_500)], vec![token(CNGN, 11_311_911_214_988)], 1);
	let placed = tx(0xaa, 100, 3);
	let c = place(&g, &order, &placed).await;

	let row = one(
		&db,
		&format!(
			"SELECT concat_ws(' ', \"user\", input_u_s_d, status, session, fee_token, fee_token_decimals,
			   referrer, block_number, block_timestamp, user_op_hash, created_at)
			 FROM app.i_order_v3s WHERE id = '{c}'"
		),
	)
	.await;
	assert_eq!(
		row.as_deref(),
		Some(
			"0x3c43ad0f71bb11ba2cc9466c2c8614bbb2589d3d 8256 PLACED 0xF162C33f96613888C86c1F95ab66F93A3Ed72303 \
			 0x833589fcd6edb6e08f4c7c32d4f71b54bda02913 6 0x4879706572465800000000000000000000000000000000000000000000000000 \
			 100 1793708100 0xop 2026-11-03 12:15:00"
		)
	);
	let output = one(
		&db,
		&format!("SELECT token || ' ' || beneficiary FROM app.i_order_v3_output_assets WHERE id = '{c}-output-0'"),
	)
	.await;
	assert_eq!(
		output.as_deref(),
		Some(
			"0x00000000000000000000000046c85152bfe9f96829aa94755d9f915f9b10ef5f \
			 0x000000000000000000000000da64d52fa817be25a7e492bb470b621adc3d40c2"
		)
	);
	let status = one(
		&db,
		&format!(
			"SELECT chain || ' ' || block_number || ' ' || coalesce(filler, 'null')
			 FROM app.i_order_v3_status_metadata WHERE id = '{c}.PLACED'"
		),
	)
	.await;
	assert_eq!(status.as_deref(), Some("8453 100 null"));
	let points = one(
		&db,
		"SELECT points::text FROM app.rewards WHERE id = '0x3c43ad0f71bb11ba2cc9466c2c8614bbb2589d3d-EVM-8453-USER'",
	)
	.await;
	assert_eq!(points.as_deref(), Some("8256"));
	let log = one(
		&db,
		&format!(
			"SELECT description FROM app.rewards_activity_logs
			 WHERE id = '0x3c43ad0f71bb11ba2cc9466c2c8614bbb2589d3d-USER-{}'",
			placed.transaction_hash
		),
	)
	.await;
	assert_eq!(
		log,
		Some(format!(
			"Points awarded for placing orderV3 {c} with value 8256.869500000000000000 USD"
		))
	);
	let volume = one(
		&db,
		"SELECT volume_u_s_d::text FROM app.cumulative_volume_u_s_ds WHERE id = 'IntentGatewayV3.USER.EVM-8453'",
	)
	.await;
	assert_eq!(volume.as_deref(), Some("8256869500000000000000"));
	let user = one(
		&db,
		"SELECT concat_ws(' ', referrer, total_orders_placed, total_order_placed_volume_u_s_d, created_at)
		 FROM app.user_activity_v2s WHERE id = '0x3c43ad0f71bb11ba2cc9466c2c8614bbb2589d3d'",
	)
	.await;
	assert_eq!(user, Some(format!("{REFERRER} 1 8256.8695 2026-11-03 12:15:00")));
}

#[tokio::test]
async fn a_filled_order_credits_the_user_and_the_first_referrer_and_replays_keep_status() {
	let Some(mut client) = database().await else { return };
	let db = client.transaction().await.unwrap();
	let market = TestMarket::new();
	let g = gateway(&db, &market);
	let order = order(vec![token(USDC, 8_256_869_500)], vec![token(CNGN, 1)], 2);
	let c = place(&g, &order, &tx(0xaa, 100, 3)).await;
	g.update_order_status(&c, OrderStatus::Filled, &tx(0xbb, 110, 5), Some(FILLER))
		.await
		.unwrap();

	let user = one(
		&db,
		"SELECT total_filled_orders || ' ' || total_order_filled_volume_u_s_d FROM app.user_activity_v2s
		 WHERE id = '0x3c43ad0f71bb11ba2cc9466c2c8614bbb2589d3d'",
	)
	.await;
	assert_eq!(user.as_deref(), Some("1 8256"));
	let referred = one(
		&db,
		&format!("SELECT points::text FROM app.rewards WHERE id = '{REFERRER}-EVM-8453-REFERRER'"),
	)
	.await;
	assert_eq!(referred.as_deref(), Some("4128"));

	// A replay of the placement without receipt or fee token keeps what is known.
	g.get_or_create_order(&order, &c, REFERRER, None, None, &tx(0xaa, 100, 3))
		.await
		.unwrap();
	let row = one(
		&db,
		&format!("SELECT concat_ws(' ', status, fee_token, user_op_hash) FROM app.i_order_v3s WHERE id = '{c}'"),
	)
	.await;
	assert_eq!(row.as_deref(), Some("FILLED 0x833589fcd6edb6e08f4c7c32d4f71b54bda02913 0xop"));
	// FILLED orders don't earn the USER points again.
	let points = one(
		&db,
		"SELECT points::text FROM app.rewards WHERE id = '0x3c43ad0f71bb11ba2cc9466c2c8614bbb2589d3d-EVM-8453-USER'",
	)
	.await;
	assert_eq!(points.as_deref(), Some("8256"));
}

#[tokio::test]
async fn an_early_fill_is_backfilled_when_the_order_arrives() {
	let Some(mut client) = database().await else { return };
	let db = client.transaction().await.unwrap();
	defer_foreign_keys(&db).await;
	let market = TestMarket::new();
	let g = gateway(&db, &market);
	let order = order(vec![token(USDC, 5_000_000)], vec![token(WETH, 1000)], 3);
	let c = order.commitment().to_string();
	let filled = tx(0xcc, 90, 9);
	let receipt = FillReceipt {
		user_op_hash: Some("0xfillop".into()),
		amounts_received: Some(vec![Some(U256::from(1005))]),
	};
	g.record_fill(FillKind::Full, &c, FILLER, &[token(WETH, 1000)], &[], &filled, &receipt)
		.await
		.unwrap();
	g.update_order_status(&c, OrderStatus::Filled, &filled, Some(FILLER))
		.await
		.unwrap();

	let fill_id = format!("{}.9", filled.transaction_hash);
	let output = one(
		&db,
		&format!(
			"SELECT amount || ' ' || amount_received FROM app.i_order_v3_fill_output_assets WHERE id = '{fill_id}-output-0'"
		),
	)
	.await;
	assert_eq!(output.as_deref(), Some("1000 1005"));
	let pending = one(
		&db,
		&format!("SELECT filler || ' ' || block_hash || '.' FROM app.pending_status_metadata WHERE id = '{c}.IOrderV3.FILLED'"),
	)
	.await;
	assert_eq!(pending, Some(format!("{FILLER} .")));
	let filler_volume = one(
		&db,
		&format!(
			"SELECT volume_u_s_d::text FROM app.cumulative_volume_u_s_ds WHERE id = 'IntentGatewayV3.FILLER.{FILLER}.EVM-8453'"
		),
	)
	.await;
	assert_eq!(filler_volume.as_deref(), Some("3000000000000000000000"));
	// The aggregate was seeded empty before this fill, then credited with it.
	let filled_volume =
		one(&db, "SELECT volume_u_s_d::text FROM app.cumulative_volume_u_s_ds WHERE id = 'IntentGatewayV3.FILLED.EVM-8453'")
			.await;
	assert_eq!(filled_volume.as_deref(), Some("3000000000000000000000"));
	let no_points = one(
		&db,
		&format!("SELECT points::text FROM app.rewards WHERE id = '{FILLER}-EVM-8453-FILLER'"),
	)
	.await;
	assert_eq!(no_points, None);

	place(&g, &order, &tx(0xaa, 100, 3)).await;
	let output_filled = one(
		&db,
		&format!("SELECT filled::text FROM app.i_order_v3_output_assets WHERE id = '{c}-output-0'"),
	)
	.await;
	assert_eq!(output_filled.as_deref(), Some("1000"));
	let points = one(
		&db,
		&format!("SELECT points::text FROM app.rewards WHERE id = '{FILLER}-EVM-8453-FILLER'"),
	)
	.await;
	assert_eq!(points.as_deref(), Some("3000"));
	// The pending FILLED becomes metadata, but the order row stays PLACED.
	let status = one(
		&db,
		&format!(
			"SELECT o.status || ' ' || m.filler FROM app.i_order_v3s o
			 JOIN app.i_order_v3_status_metadata m ON m.id = o.id || '.FILLED' WHERE o.id = '{c}'"
		),
	)
	.await;
	assert_eq!(status, Some(format!("PLACED {FILLER}")));
	assert_eq!(
		one(&db, &format!("SELECT id FROM app.pending_status_metadata WHERE commitment = '{c}'"))
			.await,
		None
	);
}

#[tokio::test]
async fn a_fill_from_a_later_block_than_the_placement_is_backfilled() {
	let Some(mut client) = database().await else { return };
	let db = client.transaction().await.unwrap();
	defer_foreign_keys(&db).await;
	let market = TestMarket::new();
	let g = gateway(&db, &market);
	let order = order(vec![token(USDC, 5_000_000)], vec![token(WETH, 1000)], 11);
	let c = order.commitment().to_string();
	// Indexed first, as when the destination runs ahead, and from a later block than the
	// placement, as fills are. SubQuery's historical filter hid such fills from its backfill.
	let later = tx(0xcf, 110, 4);
	g.record_fill(
		FillKind::Full,
		&c,
		FILLER,
		&[token(WETH, 1000)],
		&[],
		&later,
		&Default::default(),
	)
	.await
	.unwrap();
	place(&g, &order, &tx(0xab, 100, 3)).await;

	let filled = one(
		&db,
		&format!("SELECT filled::text FROM app.i_order_v3_output_assets WHERE id = '{c}-output-0'"),
	)
	.await;
	assert_eq!(filled.as_deref(), Some("1000"));
	let points = one(
		&db,
		&format!("SELECT points::text FROM app.rewards WHERE id = '{FILLER}-EVM-8453-FILLER'"),
	)
	.await;
	assert_eq!(points.as_deref(), Some("3000"));
	let deferred =
		one(&db, &format!("SELECT id FROM indexer.deferred_fill_points WHERE commitment = '{c}'"))
			.await;
	assert_eq!(deferred, None);
}

#[tokio::test]
async fn partial_fills_take_the_order_beneficiary_or_a_zero_address() {
	let Some(mut client) = database().await else { return };
	let db = client.transaction().await.unwrap();
	defer_foreign_keys(&db).await;
	let market = TestMarket::new();
	let g = gateway(&db, &market);
	let order = order(vec![token(USDC, 5_000_000)], vec![token(WETH, 1000)], 4);
	let c = order.commitment().to_string();
	let early = tx(0xd1, 90, 1);
	g.record_fill(
		FillKind::Partial,
		&c,
		FILLER,
		&[token(WETH, 400)],
		&[],
		&early,
		&FillReceipt::default(),
	)
	.await
	.unwrap();
	place(&g, &order, &tx(0xaa, 100, 3)).await;
	let late = tx(0xd2, 120, 1);
	g.record_fill(
		FillKind::Partial,
		&c,
		FILLER,
		&[token(WETH, 600)],
		&[],
		&late,
		&FillReceipt::default(),
	)
	.await
	.unwrap();
	let beneficiaries = one(
		&db,
		"SELECT string_agg(beneficiary, ' ' ORDER BY id) FROM app.i_order_v3_partial_fill_output_assets",
	)
	.await;
	assert_eq!(
		beneficiaries.as_deref(),
		Some(
			"0x0000000000000000000000000000000000000000 \
			 0x000000000000000000000000da64d52fa817be25a7e492bb470b621adc3d40c2"
		)
	);
	let filled = one(
		&db,
		&format!("SELECT filled::text FROM app.i_order_v3_output_assets WHERE id = '{c}-output-0'"),
	)
	.await;
	assert_eq!(filled.as_deref(), Some("1000"));
	// Partial fills don't change the order's status.
	let status =
		one(&db, &format!("SELECT status::text FROM app.i_order_v3s WHERE id = '{c}'")).await;
	assert_eq!(status.as_deref(), Some("PLACED"));
	let points = one(
		&db,
		&format!("SELECT points::text FROM app.rewards WHERE id = '{FILLER}-EVM-8453-FILLER'"),
	)
	.await;
	assert_eq!(points.as_deref(), Some("3000"));
}

#[tokio::test]
async fn releases_accumulate_until_the_order_is_redeemed() {
	let Some(mut client) = database().await else { return };
	let db = client.transaction().await.unwrap();
	let market = TestMarket::new();
	let g = gateway(&db, &market);
	let order = order(vec![token(USDC, 100)], vec![token(WETH, 1)], 5);
	let c = place(&g, &order, &tx(0xaa, 100, 3)).await;
	g.record_escrow_release(&c, Some(FILLER), &[token(USDC, 40)], &tx(0xe1, 110, 2))
		.await
		.unwrap();
	let released = one(
		&db,
		&format!("SELECT released::text FROM app.i_order_v3_input_assets WHERE id = '{c}-input-0'"),
	)
	.await;
	assert_eq!(released.as_deref(), Some("40"));
	assert_eq!(
		one(
			&db,
			&format!("SELECT id FROM app.i_order_v3_status_metadata WHERE id = '{c}.REDEEMED'")
		)
		.await,
		None
	);

	g.record_escrow_release(&c, Some(FILLER), &[token(USDC, 60)], &tx(0xe2, 120, 2))
		.await
		.unwrap();
	// The same log again is skipped.
	g.record_escrow_release(&c, Some(FILLER), &[token(USDC, 60)], &tx(0xe2, 120, 2))
		.await
		.unwrap();
	let row = one(
		&db,
		&format!(
			"SELECT a.released || ' ' || o.status || ' ' || m.filler FROM app.i_order_v3_input_assets a
			 JOIN app.i_order_v3s o ON o.id = a.order_id JOIN app.i_order_v3_status_metadata m ON m.id = o.id || '.REDEEMED'
			 WHERE a.id = '{c}-input-0'"
		),
	)
	.await;
	assert_eq!(row, Some(format!("100 REDEEMED {FILLER}")));
	let tokens = one(&db, "SELECT count(*)::text FROM app.i_order_v3_escrow_release_tokens").await;
	assert_eq!(tokens.as_deref(), Some("2"));
}

/**
 * A cross-chain order's source chain ran ahead: the release or refund was indexed before the
 * destination's fill. The fill writes its status row, the user's stats and the referrer's
 * points, but leaves the order settled. A same-chain order takes its statuses in log order.
 */
#[tokio::test]
async fn a_fill_indexed_after_the_settlement_leaves_a_cross_chain_order_settled() {
	let Some(mut client) = database().await else { return };
	let db = client.transaction().await.unwrap();
	let market = TestMarket::new();
	let source = gateway(&db, &market);
	let destination = Gateway { db: &db, chain: "56", state_machine: "EVM-56", market: &market };
	let cross_chain = |nonce| Order {
		destination: "EVM-56".into(),
		..order(vec![token(USDC, 8_256_869_500)], vec![token(WETH, 1)], nonce)
	};
	let statuses = |c: &str| {
		format!(
			"SELECT o.status || ' ' || string_agg(m.status::text, ',' ORDER BY m.id) FROM app.i_order_v3s o
			 JOIN app.i_order_v3_status_metadata m ON m.order_id = o.id WHERE o.id = '{c}' GROUP BY o.status"
		)
	};

	let c = place(&source, &cross_chain(11), &tx(0xaa, 100, 3)).await;
	source
		.record_escrow_release(&c, Some(FILLER), &[token(USDC, 8_256_869_500)], &tx(0xe1, 120, 2))
		.await
		.unwrap();
	destination
		.update_order_status(&c, OrderStatus::Filled, &tx(0xbb, 110, 5), Some(FILLER))
		.await
		.unwrap();
	assert_eq!(one(&db, &statuses(&c)).await.as_deref(), Some("REDEEMED FILLED,PLACED,REDEEMED"));
	let user = one(
		&db,
		"SELECT total_filled_orders::text FROM app.user_activity_v2s
		 WHERE id = '0x3c43ad0f71bb11ba2cc9466c2c8614bbb2589d3d'",
	)
	.await;
	assert_eq!(user.as_deref(), Some("1"));
	let referred = one(
		&db,
		&format!("SELECT points::text FROM app.rewards WHERE id = '{REFERRER}-EVM-8453-REFERRER'"),
	)
	.await;
	assert_eq!(referred.as_deref(), Some("4128"));

	let c = place(&source, &cross_chain(12), &tx(0xa2, 100, 4)).await;
	source
		.update_order_status(&c, OrderStatus::Refunded, &tx(0xf2, 130, 1), None)
		.await
		.unwrap();
	destination
		.update_order_status(&c, OrderStatus::Filled, &tx(0xb2, 110, 6), Some(FILLER))
		.await
		.unwrap();
	assert_eq!(one(&db, &statuses(&c)).await.as_deref(), Some("REFUNDED FILLED,PLACED,REFUNDED"));

	// A same-chain fill releases the escrow before it emits `OrderFilled`, in one transaction.
	let same_chain = order(vec![token(USDC, 100)], vec![token(WETH, 1)], 13);
	let c = place(&source, &same_chain, &tx(0xa3, 100, 5)).await;
	source
		.record_escrow_release(&c, Some(FILLER), &[token(USDC, 100)], &tx(0xc3, 140, 1))
		.await
		.unwrap();
	source
		.update_order_status(&c, OrderStatus::Filled, &tx(0xc3, 140, 2), Some(FILLER))
		.await
		.unwrap();
	assert_eq!(one(&db, &statuses(&c)).await.as_deref(), Some("FILLED FILLED,PLACED,REDEEMED"));
}

#[tokio::test]
async fn cancellations_write_metadata_never_the_order_row() {
	let Some(mut client) = database().await else { return };
	let db = client.transaction().await.unwrap();
	defer_foreign_keys(&db).await;
	let market = TestMarket::new();
	let g = gateway(&db, &market);
	let canceller = "0x7f929bC0C702370d5E94e00240ba3E6b1e69f605";
	let order = order(vec![token(USDC, 100)], vec![token(WETH, 1)], 6);
	let c = order.commitment().to_string();
	let event = TxMeta {
		transaction_hash: B256::repeat_byte(0xf1).to_string(),
		block_number: 123,
		timestamp: 456,
		log_index: 7,
	};

	// Before the order: the cancellation row, and a pending status.
	g.record_order_cancellation(&c, canceller, &event).await.unwrap();
	let pending = one(
		&db,
		&format!("SELECT chain || ' ' || status || ' ' || block_number FROM app.pending_status_metadata WHERE id = '{c}.IOrderV3.CANCELLED'"),
	)
	.await;
	assert_eq!(pending.as_deref(), Some("8453 CANCELLED 123"));
	place(&g, &order, &tx(0xaa, 100, 3)).await;
	assert_eq!(
		one(&db, &format!("SELECT id FROM app.pending_status_metadata WHERE commitment = '{c}'"))
			.await,
		None
	);

	g.record_order_cancellation(&c, canceller, &event).await.unwrap();
	g.record_order_cancellation(&c, canceller, &TxMeta { log_index: 8, ..event.clone() })
		.await
		.unwrap();
	let rows = one(
		&db,
		&format!(
			"SELECT count(*) || ' ' || min(canceller) || ' ' || min(chain) || ' ' || min(timestamp) FROM app.i_order_v3_cancellations
			 WHERE order_id = '{c}'"
		),
	)
	.await;
	assert_eq!(rows, Some(format!("2 {canceller} 8453 456")));
	let status =
		one(&db, &format!("SELECT status::text FROM app.i_order_v3s WHERE id = '{c}'")).await;
	assert_eq!(status.as_deref(), Some("PLACED"));

	// The same-chain refund completes the order.
	g.record_escrow_refund(&c, &[token(USDC, 100)], &event).await.unwrap();
	g.update_order_status(&c, OrderStatus::Refunded, &event, None).await.unwrap();
	let statuses = one(
		&db,
		&format!(
			"SELECT o.status || ' ' || string_agg(m.status::text, ',' ORDER BY m.id) FROM app.i_order_v3s o
			 JOIN app.i_order_v3_status_metadata m ON m.order_id = o.id WHERE o.id = '{c}' GROUP BY o.status"
		),
	)
	.await;
	assert_eq!(statuses.as_deref(), Some("REFUNDED CANCELLED,PLACED,REFUNDED"));
}

#[tokio::test]
async fn protocol_fee_refunds_keep_their_first_write_without_an_order() {
	let Some(mut client) = database().await else { return };
	let db = client.transaction().await.unwrap();
	defer_foreign_keys(&db).await;
	let market = TestMarket::new();
	let g = gateway(&db, &market);
	let commitment = B256::repeat_byte(0x99).to_string();
	let event = TxMeta {
		transaction_hash: B256::repeat_byte(0xf2).to_string(),
		block_number: 7,
		timestamp: 9,
		log_index: 4,
	};
	let token = "0x46C85152bFe9f96829aA94755D9f915F9B10EF5F";
	g.record_protocol_fee_refund(&commitment, token, U256::from(5), &event)
		.await
		.unwrap();
	g.record_protocol_fee_refund(&commitment, token, U256::from(6), &event)
		.await
		.unwrap();
	let row = one(
		&db,
		&format!(
			"SELECT concat_ws(' ', order_id, chain, token, amount, block_number) FROM app.i_order_v3_protocol_fee_refunds
			 WHERE id = '{}.4'",
			event.transaction_hash
		),
	)
	.await;
	assert_eq!(row, Some(format!("{commitment} 8453 {token} 5 7")));
}

#[tokio::test]
async fn dust_adds_raw_amounts_per_token_without_valuing_them() {
	let Some(mut client) = database().await else { return };
	let db = client.transaction().await.unwrap();
	record_dust(&db, Dust::Collected, "EVM-8453", Address::ZERO, U256::from(60), 1_000, "eth")
		.await
		.unwrap();
	record_dust(&db, Dust::Collected, "EVM-8453", Address::ZERO, U256::from(5), 2_000, "eth")
		.await
		.unwrap();
	record_dust(&db, Dust::Swept, "EVM-8453", USDC, U256::from(7), 2_000, "USDC")
		.await
		.unwrap();
	let collected = one(
		&db,
		"SELECT token_symbol || ' ' || amount || ' ' || last_updated FROM app.protocol_dust_collecteds
		 WHERE id = 'EVM-8453-0x0000000000000000000000000000000000000000'",
	)
	.await;
	// The second amount's time, 2,000 s.
	assert_eq!(collected.as_deref(), Some("eth 65 1970-01-01 00:33:20"));
	let swept =
		one(&db, "SELECT id || ' ' || token_symbol || ' ' || amount FROM app.protocol_dust_swepts")
			.await;
	assert_eq!(
		swept.as_deref(),
		Some("EVM-8453-0x833589fcd6edb6e08f4c7c32d4f71b54bda02913 USDC 7")
	);
	let totals = one(
		&db,
		"SELECT (SELECT count(*) FROM app.cumulative_dust_collected_per_chains) +
		   (SELECT count(*) FROM app.cumulative_dust_swept_per_chains) || ''",
	)
	.await;
	assert_eq!(totals.as_deref(), Some("0"));
}

/** Crafted amounts that sum past U256 sum exactly, as SubQuery's BigInt did, so the order
 * still ends REDEEMED. */
#[tokio::test]
async fn amounts_past_u256_sum_exactly() {
	let Some(mut client) = database().await else { return };
	let db = client.transaction().await.unwrap();
	let market = TestMarket::new();
	let g = gateway(&db, &market);
	let fake = Address::repeat_byte(0x66);
	let amount = |amount: U256| TokenAmount { token: fake.into_word(), amount };
	let half = U256::from(1) << 255;
	let order = order(vec![amount(U256::MAX)], vec![token(WETH, 1)], 6);
	let c = place(&g, &order, &tx(0xab, 100, 3)).await;
	for (hash, block) in [(0xe3, 110), (0xe4, 120)] {
		g.record_escrow_release(&c, Some(FILLER), &[amount(half)], &tx(hash, block, 2))
			.await
			.unwrap();
	}
	let row = one(
		&db,
		&format!(
			"SELECT a.released || ' ' || o.status FROM app.i_order_v3_input_assets a
			 JOIN app.i_order_v3s o ON o.id = a.order_id WHERE a.id = '{c}-input-0'"
		),
	)
	.await;
	let two_to_256 = (alloy::primitives::U512::from(1u8) << 256usize).to_string();
	assert_eq!(row, Some(format!("{two_to_256} REDEEMED")));

	// cNGN has metadata but no price, so only its amount is summed.
	let cngn = |amount: U256| TokenAmount { token: CNGN.into_word(), amount };
	g.record_order_volume("FILLED", &[cngn(half), cngn(half)], 7).await.unwrap();
	let volume = one(
		&db,
		"SELECT amount::text FROM app.intent_gateway_token_volumes
		 WHERE id = 'EVM-8453-0x46c85152bfe9f96829aa94755d9f915f9b10ef5f-FILLED'",
	)
	.await;
	assert_eq!(volume, Some(two_to_256));
}

#[tokio::test]
async fn order_volume_prices_stables_and_keeps_unpriced_amounts() {
	let Some(mut client) = database().await else { return };
	let db = client.transaction().await.unwrap();
	let market = TestMarket::new();
	let g = Gateway { db: &db, chain: "137", state_machine: "EVM-137", market: &market };
	g.record_order_volume("PLACED", &[token(USDC, 100_000_000)], 2).await.unwrap();
	g.record_order_volume("PLACED", &[token(USDC, 10_000_000), token(USDC, 5_000_000)], 3)
		.await
		.unwrap();
	let row = one(
		&db,
		"SELECT t.token_symbol || ' ' || t.amount || ' ' || c.volume_u_s_d || ' ' || c.last_updated_at
		 FROM app.intent_gateway_token_volumes t JOIN app.cumulative_intent_gateway_volume_u_s_ds c ON c.id = 'EVM-137-PLACED'
		 WHERE t.id = 'EVM-137-0x833589fcd6edb6e08f4c7c32d4f71b54bda02913-PLACED'",
	)
	.await;
	assert_eq!(row.as_deref(), Some("USDC 115000000 115000000000000000000 3"));

	g.record_order_volume("FILLED", &[token(CNGN, 3_000_000_000)], 4).await.unwrap();
	let cngn = one(
		&db,
		"SELECT amount::text FROM app.intent_gateway_token_volumes WHERE id = 'EVM-137-0x46c85152bfe9f96829aa94755d9f915f9b10ef5f-FILLED'",
	)
	.await;
	assert_eq!(cngn.as_deref(), Some("3000000000"));
	assert_eq!(one(&db, "SELECT id FROM app.cumulative_intent_gateway_volume_u_s_ds WHERE id = 'EVM-137-FILLED'").await, None);

	// A token without readable metadata skips the USD total but not the other tokens' amounts.
	let unknown = Address::repeat_byte(0x77);
	g.record_order_volume("PLACED", &[token(USDC, 1_000_000), token(unknown, 1)], 5)
		.await
		.unwrap();
	let after = one(
		&db,
		"SELECT t.amount || ' ' || c.volume_u_s_d FROM app.intent_gateway_token_volumes t
		 JOIN app.cumulative_intent_gateway_volume_u_s_ds c ON c.id = 'EVM-137-PLACED'
		 WHERE t.id = 'EVM-137-0x833589fcd6edb6e08f4c7c32d4f71b54bda02913-PLACED'",
	)
	.await;
	assert_eq!(after.as_deref(), Some("116000000 115000000000000000000"));
}

#[tokio::test]
async fn bid_payload_matches_the_live_indexer() {
	let Ok(url) = std::env::var("INDEXER_TEST_NEXUS_RPC") else { return };
	let rpc = SubstrateRpc::new(&[url], reqwest::Client::new());
	// Nexus block 12597100, event 7: filler_bids row
	// 0x1e5aac55…-12hJWxswyBApyLeoiwzyLDScSrK3MLe5KAKVSdMd7MJLmdjc-12597100-7.
	let hash: String = rpc.call("chain_getBlockHash", serde_json::json!([12597100])).await.unwrap();
	let block: serde_json::Value =
		rpc.call("chain_getBlock", serde_json::json!([hash])).await.unwrap();
	let extrinsic = block["block"]["extrinsics"][2].as_str().unwrap();
	let extrinsic = hex::decode(extrinsic.trim_start_matches("0x")).unwrap();
	assert_eq!(
		alloy::primitives::keccak256(&extrinsic).to_string(),
		"0xe3d0f21fc38ef7ea9e6300ea230a3a0d7d324870c0c4ba028a212b8ac8686920"
	);
	let commitment: B256 = "0x1e5aac55b5069b58d6a053f332b737a26d4b7d3837cdcecc5a4485f460927307"
		.parse()
		.unwrap();
	let bid: B256 = "0xc00aee40ddec7fc8dcfe182b676c930c546e563c5aae2e558138b6dd5192a20e"
		.parse()
		.unwrap();
	let user_op = extract_user_op(&extrinsic, &commitment, &bid).unwrap();
	// The same op from the orderbook names the filler's account and the bid's identifier.
	let decoded = OrderbookBid::decode(user_op.clone()).unwrap();
	assert_eq!(decoded.solver, FILLER.parse::<Address>().unwrap());
	assert_eq!(decoded.bid, bid);
	let user_op = hex::encode(user_op);
	assert_eq!(user_op.len(), 6612);
	assert!(user_op.starts_with("ce319986ca4d5d0893751a628d0db3dc8fc91d621c1945e2739b22af62eb0bf9"));
	assert!(user_op.ends_with("dc0c3381bc50420375b382c6054eb85559c19f8fb57ac774c2577150d47bed1b"));
}

/** A SCALE-encoded `PackedUserOperation` from `sender` calling `call_data`. */
fn scale_user_op(sender: Address, call_data: &[u8]) -> Vec<u8> {
	use codec::Encode;
	let mut op = sender.to_vec();
	op.extend([7u8; 32]); // nonce
	op.extend(Vec::<u8>::new().encode()); // initCode
	op.extend(call_data.to_vec().encode());
	op.extend([1u8; 96]); // accountGasLimits, preVerificationGas, gasFees
	op.extend(Vec::<u8>::new().encode()); // paymasterAndData
	op.extend(vec![9u8; 65].encode()); // signature
	op
}

#[tokio::test]
async fn orderbook_bids_are_stored_once_per_op_and_give_way_to_hyperbridge() {
	let Some(mut client) = database().await else { return };
	let db = client.transaction().await.unwrap();
	let commitment = B256::repeat_byte(0x5a);
	let solver: Address = FILLER.parse().unwrap();
	let a = OrderbookBid::decode(scale_user_op(solver, b"first price")).unwrap();
	let b = OrderbookBid::decode(scale_user_op(solver, b"second price")).unwrap();
	let rows = format!(
		"SELECT string_agg(concat_ws(' ', id, filler, bid, coalesce(block_number::text, '-'),
		   coalesce(extrinsic_hash, '-'), bid_data), ',' ORDER BY id)
		 FROM app.filler_bids WHERE commitment = '{commitment}'"
	);
	let row = |bid: &OrderbookBid| {
		format!("{} {solver} {} - - 0x{}", bid.id(&commitment), bid.bid, hex::encode(&bid.user_op))
	};
	let mut expected = [row(&a), row(&b)];
	expected.sort();

	record_orderbook_bids(&db, &commitment, &[a, b]).await.unwrap();
	assert_eq!(one(&db, &rows).await, Some(expected.join(",")));
	// The next fill reads the same bids again.
	let a = OrderbookBid::decode(scale_user_op(solver, b"first price")).unwrap();
	let b = OrderbookBid::decode(scale_user_op(solver, b"second price")).unwrap();
	record_orderbook_bids(&db, &commitment, &[a, b]).await.unwrap();
	assert_eq!(one(&db, &rows).await, Some(expected.join(",")));

	// Hyperbridge's BidPlaced for the first op lands: its row replaces the orderbook's copy.
	let a = OrderbookBid::decode(scale_user_op(solver, b"first price")).unwrap();
	let b = OrderbookBid::decode(scale_user_op(solver, b"second price")).unwrap();
	let placed = format!("0x{}", hex::encode_upper(&a.user_op));
	let placed_id = format!("hyperbridge-{commitment}");
	db.execute(
		"INSERT INTO app.filler_bids (id, commitment, filler, bid, bid_data, extrinsic_hash, block_number)
		 VALUES ($1, $2, 'ss58', $3, $4, '0xext', 9)",
		&[&placed_id, &commitment.to_string(), &a.bid.to_string(), &placed],
	)
	.await
	.unwrap();
	drop_orderbook_copy(&db, &commitment, &placed).await.unwrap();
	let ids = format!(
		"SELECT string_agg(id, ',' ORDER BY id) FROM app.filler_bids WHERE commitment = '{commitment}'"
	);
	let remaining = format!("{},{placed_id}", b.id(&commitment));
	assert_eq!(one(&db, &ids).await, Some(remaining.clone()));
	// And an op Hyperbridge has isn't stored from the orderbook again.
	record_orderbook_bids(&db, &commitment, &[a, b]).await.unwrap();
	assert_eq!(one(&db, &ids).await, Some(remaining));
}

const BID_GATEWAY: Address =
	alloy::primitives::address!("ae041f7b0cb581876832830baeb6a2aa2a3c9716");

/**
 * An indexer of Base, whose RPCs `base` answers, and of Hyperbridge, whose node answers every
 * `chain_getBlock` with a block holding `extrinsics`.
 */
async fn bids_indexer(base: &Asserter, extrinsics: &[Vec<u8>]) -> Indexer {
	let _ = rustls::crypto::ring::default_provider().install_default();
	if std::env::var("DATABASE_URL").is_err() {
		std::env::set_var("DATABASE_URL", std::env::var("INDEXER_TEST_DATABASE_URL").unwrap());
	}
	let block = serde_json::json!({
		"block": { "extrinsics": extrinsics.iter().map(|e| format!("0x{}", hex::encode(e))).collect::<Vec<_>>() }
	});
	let node =
		axum::Router::new().fallback(move |axum::Json(request): axum::Json<serde_json::Value>| {
			let block = block.clone();
			async move {
				axum::Json(
					serde_json::json!({ "jsonrpc": "2.0", "id": request["id"], "result": block }),
				)
			}
		});
	let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
	let node_url = format!("http://{}", listener.local_addr().unwrap());
	tokio::spawn(async move { axum::serve(listener, node).await.unwrap() });

	let chain_config = |kind, chain_id, state_machine_id: &str| ChainConfig {
		kind,
		handlers: Default::default(),
		chain_id,
		state_machine_id: state_machine_id.into(),
		start_block: 0,
		reorg_safe_distance: 0,
		max_block_range: None,
		head_poll_interval_ms: None,
		op_stack: false,
		contracts: Contracts { intent_gateway_v3: Some(BID_GATEWAY), ..Default::default() },
		end_block: None,
	};
	let http = reqwest::Client::new();
	let base_config = chain_config(ChainKind::Evm, 8453, "EVM-8453");
	let nexus_config = chain_config(ChainKind::Substrate, 3367, "POLKADOT-3367");
	let chains = BTreeMap::from([
		(
			"base".to_string(),
			Chain {
				name: "base".into(),
				config: base_config.clone(),
				rpc_urls: vec![],
				provider: ProviderBuilder::new().connect_mocked_client(base.clone()).erased(),
				substrate: None,
			},
		),
		(
			"nexus".to_string(),
			Chain {
				name: "nexus".into(),
				config: nexus_config.clone(),
				rpc_urls: vec![node_url.clone()],
				provider: ProviderBuilder::new().connect_http(node_url.parse().unwrap()).erased(),
				substrate: Some(SubstrateRpc::new(&[&node_url], http.clone())),
			},
		),
	]);
	Indexer {
		config: Config {
			environment: Environment::Mainnet,
			explorer: false,
			chains: BTreeMap::from([("base".into(), base_config), ("nexus".into(), nexus_config)]),
		},
		db: Arc::new(rindexer::PostgresClient::new().await.unwrap()),
		chains,
		orderbook: Orderbook::new(None, http.clone()),
		http,
	}
}

/** `place_bid(commitment, bid, op)` in a signed extrinsic. */
fn place_bid_extrinsic(commitment: B256, bid: B256, op: &[u8]) -> Vec<u8> {
	use codec::Encode;
	let mut extrinsic = vec![0x84, 0x00, 0xaa, 0xbb, 94, 0];
	extrinsic.extend_from_slice(commitment.as_slice());
	extrinsic.extend_from_slice(bid.as_slice());
	extrinsic.extend(op.to_vec().encode());
	extrinsic
}

/** Runs the real `BidPlaced` handler for `extrinsic`'s bid, at Nexus block 9. */
async fn bid_placed(indexer: &Indexer, db: &Transaction<'_>, commitment: B256, extrinsic: &[u8]) {
	let log = LogMeta {
		address: Address::ZERO,
		block_number: 9,
		block_hash: B256::repeat_byte(9),
		block_timestamp: 1_800_000_000,
		transaction_hash: alloy::primitives::keccak256(extrinsic),
		transaction_index: 0,
		log_index: 0,
	};
	let ctx = EventContext {
		indexer,
		chain: &indexer.chains["nexus"],
		db,
		log: &log,
		skip_non_critical: false,
		orderbook_bids: &Default::default(),
	};
	let event = IntentsCoprocessor::BidPlaced {
		filler: B256::repeat_byte(0xd4),
		commitment,
		bid: B256::repeat_byte(0xb1),
		deposit: 0,
	};
	BidPlaced.handle(&ctx, event).await.unwrap();
}

/** Runs the real `PartialFill` handler on Base, with the orderbook having served `op`. */
async fn filled(
	indexer: &Indexer,
	base: &Asserter,
	db: &Transaction<'_>,
	commitment: B256,
	op: &[u8],
) {
	// The fill's reads: a receipt with no logs, then calldata and a trace that name no order.
	base.push_success(&serde_json::json!({ "logs": [] }));
	base.push_success(&serde_json::json!({ "input": "0x" }));
	base.push_success(&serde_json::json!({ "to": BID_GATEWAY, "input": "0x" }));
	let served: OrderbookBids =
		HashMap::from([(commitment, vec![OrderbookBid::decode(op.to_vec()).unwrap()])]);
	let log = LogMeta {
		address: BID_GATEWAY,
		block_number: 100,
		block_hash: B256::repeat_byte(0x10),
		block_timestamp: 1_800_000_000,
		transaction_hash: alloy::primitives::keccak256(commitment),
		transaction_index: 0,
		log_index: 0,
	};
	let ctx = EventContext {
		indexer,
		chain: &indexer.chains["base"],
		db,
		log: &log,
		skip_non_critical: false,
		orderbook_bids: &served,
	};
	let event = IntentGatewayV3::PartialFill {
		commitment,
		filler: FILLER.parse().unwrap(),
		outputs: vec![],
		inputs: vec![],
	};
	PartialFill.handle(&ctx, event).await.unwrap();
}

/**
 * A fill stores the orderbook's copy of a bid on its destination's process while `BidPlaced`
 * stores Hyperbridge's on Hyperbridge's, in transactions that can't see each other. The real
 * handlers both take the order's lock before those writes, so whichever runs second waits for
 * the first to commit, sees its row, and the op is listed once, as Hyperbridge's.
 */
#[tokio::test]
async fn a_bid_is_listed_once_whichever_chain_indexes_it_first() {
	let Some(mut first_client) = database().await else { return };
	let mut second_client = database().await.unwrap();
	let op = scale_user_op(FILLER.parse().unwrap(), b"both venues");
	let orders: Vec<B256> = (0..2)
		.map(|i| alloy::primitives::keccak256(format!("lock-{}-{i}", std::process::id())))
		.collect();
	let extrinsics: Vec<Vec<u8>> = orders
		.iter()
		.map(|order| place_bid_extrinsic(*order, B256::repeat_byte(0xb1), &op))
		.collect();
	let base = Asserter::new();
	let indexer = bids_indexer(&base, &extrinsics).await;

	for (i, hyperbridge_first) in [true, false].into_iter().enumerate() {
		let (order, extrinsic) = (orders[i], &extrinsics[i]);
		let first = first_client.transaction().await.unwrap();
		match hyperbridge_first {
			true => bid_placed(&indexer, &first, order, extrinsic).await,
			false => filled(&indexer, &base, &first, order, &op).await,
		}
		// The other chain's process waits for the order's lock until the first commits.
		let second = async {
			let db = second_client.transaction().await.unwrap();
			match hyperbridge_first {
				true => filled(&indexer, &base, &db, order, &op).await,
				false => bid_placed(&indexer, &db, order, extrinsic).await,
			}
			db.commit().await.unwrap();
		};
		tokio::pin!(second);
		let waited = tokio::time::timeout(std::time::Duration::from_millis(300), &mut second).await;
		assert!(waited.is_err(), "the second chain waits for the order's lock");
		first.commit().await.unwrap();
		second.await;

		let ids: Vec<String> = first_client
			.query("SELECT id FROM app.filler_bids WHERE commitment = $1", &[&order.to_string()])
			.await
			.unwrap()
			.iter()
			.map(|row| row.get(0))
			.collect();
		let placed = format!(
			"{order}-{}-9-0",
			omniplex::substrate::ss58(&[0xd4; 32], omniplex::handlers::intents::bids::SS58_PREFIX)
		);
		assert_eq!(ids, [placed], "Hyperbridge first: {hyperbridge_first}");
	}
	for order in &orders {
		let order = order.to_string();
		for table in
			["app.filler_bids WHERE commitment", "app.i_order_v3_partial_fills WHERE order_id"]
		{
			first_client
				.execute(&format!("DELETE FROM {table} = $1"), &[&order])
				.await
				.unwrap();
		}
	}
}

/** A token's metadata read fails with a transport error, which should retry. */
struct FlakyMarket;

#[async_trait]
impl Market for FlakyMarket {
	async fn token_metadata(&self, token: Address) -> anyhow::Result<(String, u8)> {
		Err(anyhow::anyhow!(omniplex::errors::Retry(format!("{token}: timed out"))))
	}

	async fn usd_price(&self, _symbol: &str) -> Option<Dec> {
		None
	}
}

#[tokio::test]
async fn an_unreadable_token_is_worth_zero_but_a_transient_read_fails() {
	let Some(mut client) = database().await else { return };
	let db = client.transaction().await.unwrap();
	let market = TestMarket::new();
	let g = gateway(&db, &market);
	let no_code = Address::repeat_byte(0x77);
	let order = order(vec![token(USDC, 5_000_000), token(no_code, 1)], vec![token(WETH, 1)], 6);
	let c = place(&g, &order, &tx(0xab, 100, 3)).await;
	let input_usd =
		one(&db, &format!("SELECT input_u_s_d::text FROM app.i_order_v3s WHERE id = '{c}'")).await;
	assert_eq!(input_usd.as_deref(), Some("5"));

	let flaky = Gateway { db: &db, chain: "8453", state_machine: "EVM-8453", market: &FlakyMarket };
	assert!(flaky.token_values_usd(&[token(USDC, 1)]).await.is_err());
}

#[tokio::test]
async fn an_early_fill_keeps_the_destination_chains_valuation() {
	let Some(mut client) = database().await else { return };
	let db = client.transaction().await.unwrap();
	defer_foreign_keys(&db).await;
	// The destination knows WETH; the source chain has no such token.
	let destination_market = TestMarket::new();
	let source_market = TestMarket {
		tokens: HashMap::from([(USDC, ("USDC", 6))]),
		prices: HashMap::from([("USDC", "1")]),
	};
	let destination = gateway(&db, &destination_market);
	let source = Gateway { db: &db, chain: "56", state_machine: "EVM-56", market: &source_market };

	let mut order = order(vec![token(USDC, 5_000_000)], vec![token(WETH, 1000)], 7);
	order.source = "EVM-56".into();
	let c = order.commitment().to_string();
	let filled = tx(0xce, 90, 2);
	destination
		.record_fill(
			FillKind::Full,
			&c,
			FILLER,
			&[token(WETH, 1000)],
			&[],
			&filled,
			&FillReceipt::default(),
		)
		.await
		.unwrap();
	let deferred =
		one(&db, &format!("SELECT usd FROM indexer.deferred_fill_points WHERE commitment = '{c}'"))
			.await;
	assert_eq!(deferred.as_deref(), Some("3000.000000000000000000"));

	// SubQuery re-read WETH on the source chain here and failed the block.
	place(&source, &order, &tx(0xad, 100, 3)).await;
	let points = one(
		&db,
		&format!("SELECT points::text FROM app.rewards WHERE id = '{FILLER}-EVM-8453-FILLER'"),
	)
	.await;
	assert_eq!(points.as_deref(), Some("3000"));
	let left =
		one(&db, &format!("SELECT id FROM indexer.deferred_fill_points WHERE commitment = '{c}'"))
			.await;
	assert_eq!(left, None);
}

#[tokio::test]
async fn early_fills_in_one_transaction_are_awarded_partials_first() {
	let Some(mut client) = database().await else { return };
	let db = client.transaction().await.unwrap();
	defer_foreign_keys(&db).await;
	let market = TestMarket::new();
	let destination = gateway(&db, &market);
	let source = Gateway { db: &db, chain: "56", state_machine: "EVM-56", market: &market };

	let mut order = order(vec![token(USDC, 5_000_000)], vec![token(WETH, 1000)], 8);
	order.source = "EVM-56".into();
	let c = order.commitment().to_string();
	// Log 12 sorts before log 5 as text, which is how the deferred rows' ids compare.
	for (kind, amount, log_index) in [(FillKind::Partial, 400, 5), (FillKind::Full, 600, 12)] {
		destination
			.record_fill(
				kind,
				&c,
				FILLER,
				&[token(WETH, amount)],
				&[],
				&tx(0xcf, 90, log_index),
				&FillReceipt::default(),
			)
			.await
			.unwrap();
	}

	place(&source, &order, &tx(0xae, 100, 3)).await;
	let points = one(
		&db,
		&format!("SELECT points::text FROM app.rewards WHERE id = '{FILLER}-EVM-8453-FILLER'"),
	)
	.await;
	assert_eq!(points.as_deref(), Some("3000"));
	// Both fills write one activity row, and SubQuery awarded the partial before the full.
	let fill_hash = B256::repeat_byte(0xcf).to_string();
	let logged = one(
		&db,
		&format!(
			"SELECT string_agg(points::text, ',') FROM app.rewards_activity_logs
			 WHERE transaction_hash = '{fill_hash}'"
		),
	)
	.await;
	assert_eq!(logged.as_deref(), Some("1800"));
	let left =
		one(&db, &format!("SELECT id FROM indexer.deferred_fill_points WHERE commitment = '{c}'"))
			.await;
	assert_eq!(left, None);
}
