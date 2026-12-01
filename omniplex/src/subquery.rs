//! Starting from a copy of SubQuery's database. SubQuery keeps every version of a row in its
//! `app` tables, keyed by `_id`, with the time each version held in `_block_range`. This
//! indexer keeps the current version, keyed by `id`, except in `solver_inventories`. The
//! import turns the copy into this indexer's database, and each chain continues after the last
//! block SubQuery indexed.

use std::{collections::BTreeMap, time::Duration};

use anyhow::{bail, Context};
use serde_json::Value;
use tokio_postgres::{Client, IsolationLevel, Transaction};

use crate::{
	config::{ChainHandlers, Config},
	db,
};

/** Where SubQuery's tables wait while the import copies them, before they are dropped. */
const OLD_SCHEMA: &str = "subquery";

/**
 * Tables of entities SubQuery's schema no longer has: the dust events, since renamed
 * `protocol_dust_*`, and the phantom order and liquidity provider entities. SubQuery stopped
 * writing them but never drops a table, so its mainnet database still holds all six and its
 * testnet one all but `liquidity_provider_balances`. Their rows are discarded with
 * SubQuery's schema. Any other table only SubQuery has fails the import.
 */
const RETIRED_TABLES: &[&str] = &[
	"dust_collecteds",
	"dust_swepts",
	"liquidity_provider_balances",
	"phantom_order_lp_balances",
	"phantom_order_price_snapshots",
	"phantom_orders",
];

/** What an import did. */
#[derive(Debug, Default)]
pub struct Imported {
	/** Each chain's cursor: the last block SubQuery indexed. */
	pub cursors: BTreeMap<String, u64>,
	/** The rows copied into each table. */
	pub rows: BTreeMap<String, u64>,
	/** The retired tables the copy had, which were dropped, with their current rows. */
	pub retired: BTreeMap<String, u64>,
	/** The cross-chain orders whose status was moved on from `FILLED` to their settlement. */
	pub settled_orders: u64,
}

/**
 * Turns a copy of SubQuery's database into this indexer's, in one transaction, so a failure
 * leaves the copy as it was. `names` holds the name SubQuery's metadata gives each chain of
 * the config's indexer entries. `new_chains` are the chains SubQuery never indexed: they start
 * at their start block. Every other indexer entry needs a height in SubQuery's metadata.
 */
pub async fn import(
	conn: &mut Client,
	config: &Config,
	names: &BTreeMap<String, String>,
	new_chains: &[String],
) -> anyhow::Result<Imported> {
	refuse_other_clients(conn).await?;
	// One snapshot for the heights and the rows, so a writer that commits during the import
	// can't put copied rows past the cursors.
	let tx = conn
		.build_transaction()
		.isolation_level(IsolationLevel::RepeatableRead)
		.start()
		.await?;
	tx.batch_execute("SET LOCAL statement_timeout = 0").await?;
	if flag(&tx, "SELECT to_regclass('indexer.migrations') IS NOT NULL").await? {
		bail!("this database is already the indexer's");
	}
	if !flag(
		&tx,
		"SELECT EXISTS (SELECT 1 FROM information_schema.columns
		   WHERE table_schema = 'app' AND column_name = '_block_range')",
	)
	.await?
	{
		bail!("schema app holds no SubQuery tables");
	}
	if flag(&tx, &format!("SELECT to_regnamespace('{OLD_SCHEMA}') IS NOT NULL")).await? {
		bail!("schema {OLD_SCHEMA} exists; the import needs the name for SubQuery's tables");
	}
	refuse_rewind(&tx).await?;

	let heights = subquery_heights(&tx).await?;
	let cursors = chain_cursors(config, names, new_chains, &heights)?;
	for (name, height) in &heights {
		if !names.values().any(|known| known == name) {
			tracing::info!(
				chain = name,
				height,
				"SubQuery indexed a chain the config doesn't have; its rows stay as they are"
			);
		}
	}

	tx.batch_execute(&format!("ALTER SCHEMA app RENAME TO {OLD_SCHEMA}")).await?;
	// An extension in SubQuery's schema would go when it is dropped, with the indexes that use it.
	let extensions = tx
		.query(
			&format!(
				"SELECT extname::text FROM pg_extension WHERE extnamespace = '{OLD_SCHEMA}'::regnamespace"
			),
			&[],
		)
		.await?;
	for row in extensions {
		let extension: String = row.get(0);
		tx.batch_execute(&format!("ALTER EXTENSION \"{extension}\" SET SCHEMA public"))
			.await?;
	}
	db::apply_in(&tx).await?;

	// SubQuery's own tables start with `_`, and go with its schema.
	let tables = entity_tables(&tx, "app").await?;
	let (retired_tables, only_subquery): (Vec<String>, Vec<String>) =
		entity_tables(&tx, OLD_SCHEMA)
			.await?
			.into_iter()
			.filter(|table| !tables.contains(table))
			.partition(|table| RETIRED_TABLES.contains(&table.as_str()));
	if !only_subquery.is_empty() {
		bail!("only SubQuery has the tables {only_subquery:?}, which the import would drop");
	}
	let mut retired = BTreeMap::new();
	for table in retired_tables {
		// Count rows, not their history's versions, as the copied tables are counted.
		let history = columns(&tx, OLD_SCHEMA, &table)
			.await?
			.iter()
			.any(|column| column.name == "_block_range");
		let current = if history { " WHERE upper_inf(_block_range)" } else { "" };
		let rows: i64 = tx
			.query_one(&format!("SELECT count(*) FROM {OLD_SCHEMA}.\"{table}\"{current}"), &[])
			.await?
			.get(0);
		retired.insert(table, rows as u64);
	}
	let mut rows = BTreeMap::new();
	for table in tables {
		let copied = copy_table(&tx, &table).await.with_context(|| format!("copying {table}"))?;
		rows.insert(table, copied);
	}
	let settled_orders = settle_reversed_orders(&tx).await?;
	for (network, block) in &cursors {
		tx.execute(
			"INSERT INTO indexer.cursors (network, block_number, log_index) VALUES ($1, $2, $3)",
			&[network, &(*block as i64), &i64::MAX],
		)
		.await?;
	}
	refuse_outside_dependents(&tx).await?;
	tx.batch_execute(&format!("DROP SCHEMA {OLD_SCHEMA} CASCADE")).await?;
	tx.commit().await?;
	Ok(Imported { cursors, rows, retired, settled_orders })
}

/**
 * Moves each cross-chain order SubQuery left `FILLED` after its release or refund on to that
 * settlement, its latest when it has both, as `OrderStatus::supersedes` keeps new ones.
 * SubQuery set the order back to `FILLED` when the destination's fill was indexed after the
 * source's settlement. Same-chain orders keep `FILLED`, which the indexer writes too.
 */
async fn settle_reversed_orders(tx: &Transaction<'_>) -> anyhow::Result<u64> {
	Ok(tx
		.execute(
			"UPDATE app.i_order_v3s o SET status = s.status
			 FROM (SELECT DISTINCT ON (order_id) order_id, status FROM app.i_order_v3_status_metadata
			       WHERE status IN ('REDEEMED', 'REFUNDED')
			       ORDER BY order_id, \"timestamp\" DESC, block_number::numeric DESC) s
			 WHERE o.id = s.order_id AND o.status = 'FILLED' AND o.source_chain <> o.dest_chain",
			&[],
		)
		.await?)
}

/**
 * Fails when an object outside SubQuery's schema depends on one inside it, such as a view of
 * its tables or a column of one of its types: dropping the schema would drop that too. Rules,
 * triggers, column defaults and policies carry no schema of their own, so they count by their
 * table's.
 */
async fn refuse_outside_dependents(tx: &Transaction<'_>) -> anyhow::Result<()> {
	let dependents: Vec<String> = tx
		.query(
			"SELECT DISTINCT dependent.type || ' ' || dependent.identity
			 FROM pg_depend d
			 CROSS JOIN LATERAL pg_identify_object(d.refclassid, d.refobjid, d.refobjsubid) referenced
			 CROSS JOIN LATERAL pg_identify_object(d.classid, d.objid, d.objsubid) dependent
			 LEFT JOIN pg_rewrite r ON d.classid = 'pg_rewrite'::regclass AND r.oid = d.objid
			 LEFT JOIN pg_trigger g ON d.classid = 'pg_trigger'::regclass AND g.oid = d.objid
			 LEFT JOIN pg_attrdef a ON d.classid = 'pg_attrdef'::regclass AND a.oid = d.objid
			 LEFT JOIN pg_policy p ON d.classid = 'pg_policy'::regclass AND p.oid = d.objid
			 LEFT JOIN pg_class owner
			   ON owner.oid = coalesce(r.ev_class, g.tgrelid, a.adrelid, p.polrelid)
			 WHERE referenced.schema = $1 AND d.deptype IN ('n', 'a')
			   AND coalesce(dependent.schema, owner.relnamespace::regnamespace::text)
			     IS DISTINCT FROM $1
			 ORDER BY 1",
			&[&OLD_SCHEMA],
		)
		.await?
		.iter()
		.map(|row| row.get(0))
		.collect();
	if !dependents.is_empty() {
		bail!(
			"objects outside SubQuery's schema depend on it, and would be dropped with it: \
			 {dependents:?}. Drop or change them, then import again"
		);
	}
	Ok(())
}

/**
 * Fails while another client is connected: the import runs on a copy, never on the database
 * SubQuery writes to. A session that just closed can linger for a moment, so this looks three
 * times, a second apart.
 */
async fn refuse_other_clients(conn: &Client) -> anyhow::Result<()> {
	let mut others = 0;
	for _ in 0..3 {
		others = conn
			.query_one(
				"SELECT count(*) FROM pg_stat_activity
				 WHERE datname = current_database() AND pid <> pg_backend_pid()
				   AND backend_type = 'client backend'",
				&[],
			)
			.await?
			.get::<_, i64>(0);
		if others == 0 {
			return Ok(());
		}
		tokio::time::sleep(Duration::from_secs(1)).await;
	}
	bail!(
		"{others} other clients are connected to this database. Import a copy of SubQuery's \
		 database that nothing else uses"
	)
}

/** Fails on a copy taken while SubQuery was rewinding its chains together, which is half done. */
async fn refuse_rewind(tx: &Transaction<'_>) -> anyhow::Result<()> {
	if !flag(tx, "SELECT to_regclass('app._global') IS NOT NULL").await? {
		return Ok(());
	}
	if flag(
		tx,
		"SELECT EXISTS (SELECT 1 FROM app._global WHERE status::text IS DISTINCT FROM 'complete')",
	)
	.await?
	{
		bail!("SubQuery was rewinding when this copy was taken; take another");
	}
	Ok(())
}

/**
 * The last block SubQuery indexed on each chain, by the chain's name in its `_metadata`
 * tables. Fails when a table says SubQuery kept history by anything but timestamp, the way
 * `solver_inventories` keeps it here.
 */
async fn subquery_heights(tx: &Transaction<'_>) -> anyhow::Result<BTreeMap<String, u64>> {
	let tables = tx
		.query(
			"SELECT c.relname::text FROM pg_class c
			 WHERE c.relnamespace = 'app'::regnamespace AND c.relkind = 'r'
			   AND c.relname LIKE '\\_metadata%'",
			&[],
		)
		.await?;
	let mut heights = BTreeMap::new();
	for row in tables {
		let table: String = row.get(0);
		let entries: BTreeMap<String, Value> = tx
			.query(
				&format!(
					"SELECT key::text, value FROM app.\"{table}\"
					 WHERE key IN ('chain', 'lastProcessedHeight', 'historicalStateEnabled')"
				),
				&[],
			)
			.await?
			.iter()
			.map(|row| (row.get(0), row.get(1)))
			.collect();
		if let Some(history) = entries.get("historicalStateEnabled") {
			if history.as_str() != Some("timestamp") {
				bail!("{table}: SubQuery keeps history by {history}, not by timestamp");
			}
		}
		let (Some(chain), Some(height)) = (
			entries.get("chain").and_then(Value::as_str),
			entries.get("lastProcessedHeight").and_then(Value::as_u64),
		) else {
			tracing::warn!(table, "SubQuery metadata without a chain and a height; skipped");
			continue;
		};
		if heights.insert(chain.to_string(), height).is_some() {
			bail!("two SubQuery metadata tables name the chain {chain}");
		}
	}
	Ok(heights)
}

/**
 * Each chain's cursor at SubQuery's height. A chain without a height must be one of
 * `new_chains`: started at its start block on data SubQuery already indexed, it would count
 * everything twice. A governance entry starts at its start block, since SubQuery's database
 * holds none of its tables.
 */
fn chain_cursors(
	config: &Config,
	names: &BTreeMap<String, String>,
	new_chains: &[String],
	heights: &BTreeMap<String, u64>,
) -> anyhow::Result<BTreeMap<String, u64>> {
	if let Some(unknown) = new_chains.iter().find(|chain| !config.chains.contains_key(*chain)) {
		bail!("--new-chains: {unknown} is not a chain of the config");
	}
	let mut cursors = BTreeMap::new();
	let mut missing = vec![];
	let indexed = config
		.chains
		.iter()
		.filter(|(_, chain)| chain.handlers == ChainHandlers::Indexer);
	for (network, _) in indexed {
		let new = new_chains.contains(network);
		let Some(name) = names.get(network) else {
			// A new chain whose node wasn't given: SubQuery may still know it under a name of its
			// own, which only a height no other chain claims could be. Chains dropped from the
			// config leave such heights too. An EVM chain's name is its decimal chain id, and a
			// Substrate node's `system_chain` never is, so only the others could be this chain's.
			let unclaimed: Vec<&String> = heights
				.keys()
				.filter(|name| !names.values().any(|known| known == *name))
				.filter(|name| !name.bytes().all(|b| b.is_ascii_digit()))
				.collect();
			match (new, unclaimed.is_empty()) {
				(true, true) => continue,
				(true, false) => bail!(
					"SubQuery has heights for {unclaimed:?}, which may be {network}'s. Set its \
					 node's URL so the import can tell"
				),
				(false, _) => bail!("no SubQuery name for {network}"),
			}
		};
		match (heights.get(name), new) {
			(Some(height), false) => {
				cursors.insert(network.clone(), *height);
			},
			(Some(height), true) =>
				bail!("SubQuery indexed {network} up to block {height}, so it isn't new"),
			(None, true) => {},
			(None, false) => missing.push(network.as_str()),
		}
	}
	if !missing.is_empty() {
		let known: Vec<&String> = heights.keys().collect();
		bail!(
			"SubQuery's metadata has no height for {missing:?}; it has {known:?}. A chain \
			 SubQuery never indexed starts at its start block once named in --new-chains"
		);
	}
	Ok(cursors)
}

/**
 * A schema's tables, apart from the internal ones whose names start with `_`. Read from the
 * catalog, which, unlike `information_schema`, also lists tables the role has no rights on.
 */
async fn entity_tables(tx: &Transaction<'_>, schema: &str) -> anyhow::Result<Vec<String>> {
	Ok(tx
		.query(
			"SELECT c.relname::text FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
			 WHERE n.nspname = $1 AND c.relkind IN ('r', 'p') AND NOT c.relispartition
			   AND c.relname NOT LIKE '\\_%'
			 ORDER BY 1",
			&[&schema],
		)
		.await?
		.iter()
		.map(|row| row.get(0))
		.collect())
}

/** A column of a table in one of the two schemas. */
struct Column {
	name: String,
	data_type: String,
	udt_name: String,
}

async fn columns(tx: &Transaction<'_>, schema: &str, table: &str) -> anyhow::Result<Vec<Column>> {
	Ok(tx
		.query(
			"SELECT column_name::text, data_type::text, udt_name::text FROM information_schema.columns
			 WHERE table_schema = $1 AND table_name = $2 ORDER BY ordinal_position",
			&[&schema, &table],
		)
		.await?
		.iter()
		.map(|row| Column { name: row.get(0), data_type: row.get(1), udt_name: row.get(2) })
		.collect())
}

/**
 * Copies a table's rows from SubQuery's schema: every version where this indexer keeps the
 * history too, else each row's current version. Fails when the two tables' columns differ,
 * other than SubQuery's history columns, since the copy would lose or invent values.
 */
async fn copy_table(tx: &Transaction<'_>, table: &str) -> anyhow::Result<u64> {
	let target = columns(tx, "app", table).await?;
	let source = columns(tx, OLD_SCHEMA, table).await?;
	if source.is_empty() {
		bail!("SubQuery has no such table");
	}
	let has = |columns: &[Column], name: &str| columns.iter().any(|column| column.name == name);
	let history = |name: &str| name == "_id" || name == "_block_range";
	let only_subquery: Vec<&str> = source
		.iter()
		.filter(|column| !history(&column.name) && !has(&target, &column.name))
		.map(|column| column.name.as_str())
		.collect();
	let only_here: Vec<&str> = target
		.iter()
		.filter(|column| !has(&source, &column.name))
		.map(|column| column.name.as_str())
		.collect();
	if !only_subquery.is_empty() || !only_here.is_empty() {
		bail!("columns differ: only SubQuery has {only_subquery:?}, only this indexer has {only_here:?}");
	}

	let names: Vec<String> = target.iter().map(|column| format!("\"{}\"", column.name)).collect();
	// Enums are types of their schema, so SubQuery's values go through text.
	let values: Vec<String> = target
		.iter()
		.map(|column| match column.data_type.as_str() {
			"USER-DEFINED" => format!("s.\"{}\"::text::app.\"{}\"", column.name, column.udt_name),
			_ => format!("s.\"{}\"", column.name),
		})
		.collect();
	let (names, values) = (names.join(", "), values.join(", "));
	let current_only = has(&source, "_block_range") && !has(&target, "_block_range");
	let sql =
		if current_only {
			format!(
				"INSERT INTO app.\"{table}\" ({names})
			 SELECT DISTINCT ON (s.id) {values} FROM {OLD_SCHEMA}.\"{table}\" s
			 WHERE upper_inf(s._block_range) ORDER BY s.id, lower(s._block_range) DESC"
			)
		} else {
			format!("INSERT INTO app.\"{table}\" ({names}) SELECT {values} FROM {OLD_SCHEMA}.\"{table}\" s")
		};
	let copied = tx.execute(&sql, &[]).await?;
	if current_only {
		// SubQuery's multichain history can leave a row with two open versions. The copy keeps
		// the later one, and the count tells a parity check those rows apart.
		let open: i64 = tx
			.query_one(
				&format!(
					"SELECT count(*) FROM {OLD_SCHEMA}.\"{table}\" WHERE upper_inf(_block_range)"
				),
				&[],
			)
			.await?
			.get(0);
		let extra = (open as u64).saturating_sub(copied);
		if extra > 0 {
			tracing::warn!(table, extra, "rows with several current versions; kept the latest");
		}
	}
	Ok(copied)
}

async fn flag(tx: &Transaction<'_>, sql: &str) -> anyhow::Result<bool> {
	Ok(tx.query_one(sql, &[]).await?.get(0))
}

#[cfg(test)]
mod tests {
	use super::*;

	fn testnet() -> Config {
		let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
		let mut config = Config::load(&root.join("config/testnet.toml")).unwrap();
		config.chains.retain(|network, _| {
			["hyperbridge-gargantua", "polkadex-testnet", "bsc-chapel"].contains(&network.as_str())
		});
		config
	}

	fn map(pairs: &[(&str, &str)]) -> BTreeMap<String, String> {
		pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect()
	}

	/** A new chain whose node isn't given has no name, which is fine while every height
	 * SubQuery has belongs to another chain. */
	#[test]
	fn a_new_chain_needs_no_node_when_every_height_is_placed() {
		let config = testnet();
		let names =
			map(&[("hyperbridge-gargantua", "Hyperbridge (Gargantua)"), ("bsc-chapel", "97")]);
		let new = vec!["polkadex-testnet".to_string()];
		// A chain dropped from the config, Optimism Sepolia, left its height too.
		let heights = BTreeMap::from([
			("Hyperbridge (Gargantua)".to_string(), 10),
			("97".to_string(), 20),
			("11155420".to_string(), 40),
		]);
		let cursors = chain_cursors(&config, &names, &new, &heights).unwrap();
		let expected = [("bsc-chapel".to_string(), 20), ("hyperbridge-gargantua".to_string(), 10)];
		assert_eq!(cursors, BTreeMap::from(expected));

		// A height no chain claims could be the new chain's, under the name only its node knows.
		let unplaced = BTreeMap::from([
			("Hyperbridge (Gargantua)".to_string(), 10),
			("97".to_string(), 20),
			("Polkadex".to_string(), 30),
		]);
		let err = chain_cursors(&config, &names, &new, &unplaced).unwrap_err();
		assert!(err.to_string().contains("\"Polkadex\""), "{err:#}");
	}
}
