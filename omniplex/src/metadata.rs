//! SubQuery's per-chain `_metadata` tables. omnihedron serves each `app._metadata_0x…` table as
//! one `_metadatas` node. The explorer matches a node to a network by `chain` and reads its
//! `lastProcessedHeight`. The SDK's CI waits until `lastProcessedHeight` is close to
//! `targetHeight`. Consumers that check the indexer through `_metadatas` read `indexerHealthy`
//! and `lastProcessedTimestamp`. A governance entry records its progress in
//! `governance._metadata` instead, which the governance API reads, since it follows a chain the
//! indexer also does.
//!
//! The keys are SubQuery's: `chain`, `specName` and `genesisHash`, which name the chain;
//! `lastProcessedHeight`, `lastProcessedTimestamp` and `targetHeight`, which say how far it is
//! indexed; and `indexerHealthy`. The tables' names are this indexer's own hash of `chain`, not
//! SubQuery's, so a reader must find them by prefix, as omnihedron does, not by name.

use std::time::{SystemTime, UNIX_EPOCH};

use alloy::{eips::BlockNumberOrTag, hex, primitives::keccak256, providers::Provider};
use anyhow::{anyhow, Context};
use blake2::{Blake2b512, Digest};
use serde_json::{json, Value};
use tokio_postgres::Transaction;

use crate::{
	chains::Chain,
	config::{ChainConfig, ChainHandlers, ChainKind},
	substrate::SubstrateRpc,
};

/**
 * The metadata table for the chain named `chain`. omnihedron lists the tables whose name starts
 * `_metadata_0x`. Naming them after `chain` keeps one node per chain.
 */
pub fn table(chain: &str) -> String {
	format!("app.\"_metadata_0x{}\"", hex::encode(&keccak256(chain.as_bytes())[..8]))
}

/** The governance entry's metadata table, which migration `0004_governance` creates. */
pub const GOVERNANCE_TABLE: &str = "governance._metadata";

/** Where a chain entry named `chain` records how far it is indexed. */
pub fn table_for(config: &ChainConfig, chain: &str) -> String {
	match config.handlers {
		ChainHandlers::Indexer => table(chain),
		ChainHandlers::Governance => GOVERNANCE_TABLE.into(),
	}
}

/**
 * The chain's name as SubQuery wrote it: the EVM chain id, or a Substrate node's
 * `system_chain`.
 */
pub async fn chain_name(chain: &Chain) -> anyhow::Result<String> {
	let node = match chain.config.kind {
		ChainKind::Substrate => Some(chain.substrate()?),
		ChainKind::Evm => None,
	};
	name(&chain.config, node).await.with_context(|| chain.name.clone())
}

/** As [`chain_name`], from the chain's config and, for a Substrate chain, its node. */
pub async fn name(config: &ChainConfig, node: Option<&SubstrateRpc>) -> anyhow::Result<String> {
	match (config.kind, node) {
		(ChainKind::Evm, _) => Ok(config.chain_id.to_string()),
		(ChainKind::Substrate, Some(node)) => node.call("system_chain", json!([])).await,
		(ChainKind::Substrate, None) => Err(anyhow!("a Substrate chain's name needs its node")),
	}
}

/**
 * Creates the metadata `table` when it is missing, and records the chain's name in it.
 * omnihedron reads the schema only at startup and on SubQuery's `schema_updated` notification,
 * so a new table is announced on commit.
 */
pub async fn register(db: &Transaction<'_>, table: &str, chain: &str) -> anyhow::Result<()> {
	let new: bool = db.query_one("SELECT to_regclass($1) IS NULL", &[&table]).await?.get(0);
	db.batch_execute(&format!(
		"CREATE TABLE IF NOT EXISTS {table} (
			key character varying(255) NOT NULL PRIMARY KEY,
			value jsonb,
			\"createdAt\" timestamp with time zone NOT NULL,
			\"updatedAt\" timestamp with time zone NOT NULL
		)"
	))
	.await?;
	if new {
		announce_schema_change(db).await?;
	}
	write(db, table, &[("chain", json!(chain))]).await
}

/** Tells omnihedron to read the schema again once `db` commits. */
pub async fn announce_schema_change(db: &Transaction<'_>) -> anyhow::Result<()> {
	db.batch_execute(&format!("NOTIFY \"{}\", 'schema_updated'", schema_channel()))
		.await?;
	Ok(())
}

/** The channel omnihedron listens on for schema changes, named as SubQuery's `hashName` names
 * it. */
fn schema_channel() -> String {
	let digest = Blake2b512::digest(b"app__metadata_schema_channel");
	hex::encode(digest)[..63].to_string()
}

/**
 * Blocks SubQuery's Ethereum node took the genesis hash from, on chains whose RPC doesn't serve
 * block 0: Polkadot Hub mainnet and testnet, and BEVM Canary. Every other chain's is its
 * earliest block's.
 */
const GENESIS_BLOCKS: &[(u64, u64)] =
	&[(420420419, 11_405_259), (420420417, 4_367_914), (1501, 4_157_986)];

/**
 * The chain's `specName` and `genesisHash`, as SubQuery wrote them. For an EVM chain that is
 * `ethereum` and its genesis block's hash, or "" when the RPC has no such block. For a
 * Substrate chain, its runtime's spec name and its block 0's hash, from its node.
 */
pub async fn network_meta(chain: &Chain) -> anyhow::Result<(String, String)> {
	match chain.config.kind {
		ChainKind::Evm => {
			let genesis = GENESIS_BLOCKS
				.iter()
				.find(|(chain_id, _)| *chain_id == chain.config.chain_id)
				.map_or(BlockNumberOrTag::Earliest, |(_, block)| BlockNumberOrTag::Number(*block));
			let block = chain.provider.get_block_by_number(genesis).await?;
			let hash = block.map(|block| block.header.hash.to_string()).unwrap_or_default();
			Ok(("ethereum".into(), hash))
		},
		ChainKind::Substrate => {
			let node = chain.substrate()?;
			let version: Value = node.call("state_getRuntimeVersion", json!([])).await?;
			let spec_name = version["specName"]
				.as_str()
				.ok_or_else(|| anyhow!("state_getRuntimeVersion has no specName: {version}"))?;
			let genesis: String = node.call("chain_getBlockHash", json!([0])).await?;
			Ok((spec_name.to_string(), genesis))
		},
	}
}

/** Records the `specName` and `genesisHash` that name the chain. */
pub async fn describe(
	db: &Transaction<'_>,
	table: &str,
	spec_name: &str,
	genesis_hash: &str,
) -> anyhow::Result<()> {
	write(db, table, &[("specName", json!(spec_name)), ("genesisHash", json!(genesis_hash))]).await
}

/**
 * Records how far a chain is indexed, the block indexing is heading for when the head could be
 * read, and whether the indexer is healthy. `lastProcessedTimestamp`, in Unix milliseconds,
 * moves only with `lastProcessedHeight`, as in SubQuery, so on a chain whose height stays put
 * it says since when. It is a JSON string: omnihedron serves the key as a GraphQL `String` and
 * answers null for a number, which is how SubQuery stored it. SubQuery's own query service
 * served the same digits as a string.
 */
pub async fn record_progress(
	db: &Transaction<'_>,
	table: &str,
	processed: u64,
	target: Option<u64>,
	healthy: bool,
) -> anyhow::Result<()> {
	let recorded: Option<(Option<Value>, bool)> = db
		.query_opt(
			&format!(
				"SELECT max(value::text) FILTER (WHERE key = 'lastProcessedHeight')::jsonb,
				        bool_or(key = 'lastProcessedTimestamp')
				 FROM {table}"
			),
			&[],
		)
		.await?
		.map(|row| (row.get(0), row.get::<_, Option<bool>>(1).unwrap_or(false)));
	let (height, has_timestamp) = recorded.unwrap_or((None, false));
	let mut entries =
		vec![("lastProcessedHeight", json!(processed)), ("indexerHealthy", json!(healthy))];
	if let Some(target) = target {
		entries.push(("targetHeight", json!(target)));
	}
	if !has_timestamp || height.as_ref().and_then(Value::as_u64) != Some(processed) {
		let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
		entries.push(("lastProcessedTimestamp", json!(now.as_millis().to_string())));
	}
	write(db, table, &entries).await
}

async fn write(db: &Transaction<'_>, table: &str, entries: &[(&str, Value)]) -> anyhow::Result<()> {
	let sql = format!(
		"INSERT INTO {table} (key, value, \"createdAt\", \"updatedAt\") VALUES ($1, $2, now(), now())
		 ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, \"updatedAt\" = now()"
	);
	for (key, value) in entries {
		db.execute(&sql, &[key, value]).await?;
	}
	Ok(())
}

#[cfg(test)]
mod tests {
	use super::*;

	/** The channel omnihedron logged when it started against the `app` schema. */
	#[test]
	fn the_schema_channel_is_the_one_omnihedron_listens_on() {
		assert_eq!(
			schema_channel(),
			"9d679a5c8ab87467a7e5a14e0e727eb318af1e19cdf781e2aafa793629461a4"
		);
	}
}
