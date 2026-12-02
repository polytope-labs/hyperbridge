//! The per-chain `_metadata` tables omnihedron serves. Set `INDEXER_TEST_DATABASE_URL` to run.

mod common;

use std::time::Duration;

use common::{database, text};
use futures::{channel::mpsc::UnboundedReceiver, StreamExt};
use omniplex::{
	config::ChainConfig,
	metadata::{describe, record_progress, register, table, table_for, GOVERNANCE_TABLE},
};
use tokio_postgres::{AsyncMessage, NoTls};

#[tokio::test]
async fn each_chain_keeps_one_metadata_table_omnihedron_lists() {
	let Some(mut client) = database().await else { return };
	let db = client.transaction().await.unwrap();
	let chain = "Hyperbridge (Test)";
	register(&db, &table(chain), chain).await.unwrap();
	describe(&db, &table(chain), "gargantua", "0xabc").await.unwrap();
	record_progress(&db, &table(chain), 100, Some(105), true).await.unwrap();
	// A restart registers again, and progress overwrites the last.
	register(&db, &table(chain), chain).await.unwrap();
	record_progress(&db, &table(chain), 104, Some(110), false).await.unwrap();

	// SubQuery's seven keys, with the timestamp left out since it is the time of the write.
	let rows = text(
		&db,
		&format!(
			"SELECT string_agg(key || '=' || value::text, ',' ORDER BY key) FROM {}
			 WHERE key <> 'lastProcessedTimestamp'",
			table(chain)
		),
	)
	.await;
	assert_eq!(
		rows.as_deref(),
		Some(
			r#"chain="Hyperbridge (Test)",genesisHash="0xabc",indexerHealthy=false,lastProcessedHeight=104,specName="gargantua",targetHeight=110"#
		)
	);
	// A string, which omnihedron's `String` field serves, of Unix milliseconds.
	let timestamp = format!(
		"SELECT jsonb_typeof(value) || ' ' || ((value #>> '{{}}')::numeric > 1.7e12)::text
		 FROM {} WHERE key = 'lastProcessedTimestamp'",
		table(chain)
	);
	assert_eq!(text(&db, &timestamp).await.as_deref(), Some("string true"));

	// omnihedron serves every `_metadata_0x…` table, and the plain `_metadata` one first. With no
	// rows, a plain table would answer `_metadata` with nulls and add a node whose `chain` is null.
	let listed = text(
		&db,
		&format!(
			"SELECT count(*)::text FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
			 WHERE n.nspname = 'app' AND c.relkind = 'r' AND c.relname LIKE '\\_metadata\\_0x%'
			   AND format('app.\"%s\"', c.relname) = '{}'",
			table(chain)
		),
	)
	.await;
	assert_eq!(listed.as_deref(), Some("1"));
	let plain_absent = text(&db, "SELECT (to_regclass('app._metadata') IS NULL)::text").await;
	assert_eq!(plain_absent.as_deref(), Some("true"));
}

/**
 * The governance entry follows Nexus like the indexer's entry, so it records its progress in
 * the governance schema and leaves the indexer's table, which omnihedron serves, alone.
 */
#[tokio::test]
async fn the_governance_entry_keeps_its_progress_apart_from_the_indexers() {
	let Some(mut client) = database().await else { return };
	let db = client.transaction().await.unwrap();
	let entry = |handlers: &str| -> ChainConfig {
		toml::from_str(&format!(
			"kind = \"substrate\"\nhandlers = \"{handlers}\"\nchain_id = 1\n\
			 state_machine_id = \"POLKADOT-3367\"\nstart_block = 0\nreorg_safe_distance = 0"
		))
		.unwrap()
	};
	let chain = "Hyperbridge (Governance Test)";
	let (indexer, governance) =
		(table_for(&entry("indexer"), chain), table_for(&entry("governance"), chain));
	assert_eq!((indexer.as_str(), governance.as_str()), (table(chain).as_str(), GOVERNANCE_TABLE));

	register(&db, &indexer, chain).await.unwrap();
	record_progress(&db, &indexer, 12_000_000, Some(12_000_010), true)
		.await
		.unwrap();
	register(&db, &governance, chain).await.unwrap();
	record_progress(&db, &governance, 6_000_000, Some(12_000_010), true)
		.await
		.unwrap();
	let height =
		|table: &str| format!("SELECT value::text FROM {table} WHERE key = 'lastProcessedHeight'");
	assert_eq!(text(&db, &height(&indexer)).await.as_deref(), Some("12000000"));
	assert_eq!(text(&db, &height(&governance)).await.as_deref(), Some("6000000"));
}

/** `lastProcessedTimestamp` is when `lastProcessedHeight` last moved, in Unix milliseconds, so
 * on a chain whose height stays put it says since when. */
#[tokio::test]
async fn the_processed_timestamp_moves_with_the_height() {
	let Some(mut client) = database().await else { return };
	let db = client.transaction().await.unwrap();
	let chain = "Hyperbridge (Timestamp Test)";
	register(&db, &table(chain), chain).await.unwrap();
	let timestamp = format!(
		"SELECT value #>> '{{}}' FROM {} WHERE key = 'lastProcessedTimestamp'",
		table(chain)
	);
	// Stand-in for a write long ago, which the next writes would show over.
	let set_old = format!(
		"UPDATE {} SET value = '\"1000\"' WHERE key = 'lastProcessedTimestamp'",
		table(chain)
	);

	record_progress(&db, &table(chain), 100, Some(100), true).await.unwrap();
	db.batch_execute(&set_old).await.unwrap();
	record_progress(&db, &table(chain), 100, None, true).await.unwrap();
	assert_eq!(text(&db, &timestamp).await.as_deref(), Some("1000"), "the height stayed put");

	record_progress(&db, &table(chain), 101, Some(101), true).await.unwrap();
	let moved: u64 = text(&db, &timestamp).await.unwrap().parse().unwrap();
	assert!(moved > 1_700_000_000_000, "{moved}");
	// The head couldn't be read, so the target stays.
	let target = format!("SELECT value::text FROM {} WHERE key = 'targetHeight'", table(chain));
	assert_eq!(text(&db, &target).await.as_deref(), Some("101"));
}

/** The next notification within two seconds. */
async fn next(notifications: &mut UnboundedReceiver<String>) -> Option<String> {
	tokio::time::timeout(Duration::from_secs(2), notifications.next())
		.await
		.ok()
		.flatten()
}

/**
 * The payloads sent on the channel omnihedron listens on for schema changes, while the
 * returned client is kept.
 */
async fn listen(url: &str) -> (tokio_postgres::Client, UnboundedReceiver<String>) {
	let (listener, mut connection) = tokio_postgres::connect(url, NoTls).await.unwrap();
	let (sender, notifications) = futures::channel::mpsc::unbounded();
	tokio::spawn(async move {
		while let Some(Ok(message)) =
			futures::future::poll_fn(|cx| connection.poll_message(cx)).await
		{
			if let AsyncMessage::Notification(notification) = message {
				let _ = sender.unbounded_send(notification.payload().to_string());
			}
		}
	});
	listener
		.batch_execute(
			r#"LISTEN "9d679a5c8ab87467a7e5a14e0e727eb318af1e19cdf781e2aafa793629461a4""#,
		)
		.await
		.unwrap();
	(listener, notifications)
}

/**
 * A database of a notify test's own. LISTEN and NOTIFY are per database, so tests running at
 * once don't hear each other's notifications.
 */
struct OwnDatabase {
	admin: tokio_postgres::Client,
	name: String,
	url: String,
}

impl OwnDatabase {
	async fn create(test: &str) -> Option<Self> {
		let url = std::env::var("INDEXER_TEST_DATABASE_URL").ok()?;
		let (admin, connection) = tokio_postgres::connect(&url, NoTls).await.unwrap();
		tokio::spawn(connection);
		let name = format!("notify_{test}_{}", std::process::id());
		admin
			.batch_execute(&format!("DROP DATABASE IF EXISTS {name} WITH (FORCE)"))
			.await
			.unwrap();
		admin.batch_execute(&format!("CREATE DATABASE {name}")).await.unwrap();
		let url = format!("{}/{name}", url.rsplit_once('/').unwrap().0);
		Some(Self { admin, name, url })
	}

	async fn client(&self) -> tokio_postgres::Client {
		let (client, connection) = tokio_postgres::connect(&self.url, NoTls).await.unwrap();
		tokio::spawn(connection);
		client
	}

	async fn drop(self) {
		let drop = format!("DROP DATABASE {} WITH (FORCE)", self.name);
		self.admin.batch_execute(&drop).await.unwrap();
	}
}

/** omnihedron reads the schema at startup, so a new chain's table is announced on the channel
 * omnihedron listens on, and only when the table is new. */
#[tokio::test]
async fn a_new_metadata_table_tells_omnihedron_to_reload() {
	let Some(database) = OwnDatabase::create("metadata_table").await else { return };
	let mut client = database.client().await;
	omniplex::db::apply_migrations(&mut client).await.unwrap();
	let (_listener, mut notifications) = listen(&database.url).await;

	let chain = "Hyperbridge (Notify Test)";
	let db = client.transaction().await.unwrap();
	register(&db, &table(chain), chain).await.unwrap();
	db.commit().await.unwrap();
	assert_eq!(next(&mut notifications).await.as_deref(), Some("schema_updated"));

	let db = client.transaction().await.unwrap();
	register(&db, &table(chain), chain).await.unwrap();
	db.commit().await.unwrap();
	assert_eq!(next(&mut notifications).await, None, "an existing table is not announced");
	database.drop().await;
}

/**
 * A migration can change what omnihedron serves, such as `FillerBid.blockNumber` becoming
 * nullable, so applying one tells omnihedron to read the schema again, and finding none to
 * apply doesn't.
 */
#[tokio::test]
async fn an_applied_migration_tells_omnihedron_to_reload() {
	let Some(database) = OwnDatabase::create("migrations").await else { return };
	let (_listener, mut notifications) = listen(&database.url).await;
	let mut client = database.client().await;
	omniplex::db::apply_migrations(&mut client).await.unwrap();
	assert_eq!(next(&mut notifications).await.as_deref(), Some("schema_updated"));
	assert_eq!(next(&mut notifications).await, None, "one notification for the run");
	omniplex::db::apply_migrations(&mut client).await.unwrap();
	assert_eq!(next(&mut notifications).await, None, "nothing applied, nothing announced");
	database.drop().await;
}
