pub mod chains;
pub mod config;
pub mod db;
pub mod errors;
pub mod explorer_api;
pub mod failover;
pub mod handlers;
pub mod head_poll;
pub mod logging;
pub mod manifest;
pub mod metadata;
pub mod metrics;
pub mod provider;
pub mod registry;
pub mod services;
pub mod store;
pub mod subquery;
pub mod substrate;

use std::{
	collections::{BTreeMap, HashMap},
	path::Path,
	sync::Arc,
};

use anyhow::{anyhow, Context};
use rindexer::{
	event::callback_registry::{EventCallbackRegistry, TraceCallbackRegistry},
	provider::{create_client, ChainProvider, RetryClientError},
	start_rindexer, GraphqlOverrideSettings, HeaderMap, IndexingDetails, PostgresClient,
	StartDetails,
};

use crate::{
	chains::Chain,
	config::{env_key, ChainHandlers, ChainKind, Config},
	head_poll::HeadPoll,
	substrate::SubstrateRpc,
};

/** How long each of a chain's several nodes gets at startup to answer the chain-id check of
 * rindexer's client. */
const CLIENT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);

/** How a run reports on itself. */
#[derive(Debug, Clone)]
pub struct RunOptions {
	/** Where `/metrics` and `/health` are served, if anywhere. */
	pub metrics_listen: Option<std::net::SocketAddr>,
	/** How long a chain's synced block may stay put while its tip moves before the chain is
	 * unhealthy. */
	pub stall_after: std::time::Duration,
}

/** Services shared by every handler. */
pub struct Indexer {
	pub config: Config,
	pub db: Arc<PostgresClient>,
	pub chains: BTreeMap<String, Chain>,
	pub http: reqwest::Client,
	pub orderbook: services::prices::Orderbook,
}

impl Indexer {
	pub fn chain(&self, network: &str) -> anyhow::Result<&Chain> {
		self.chains.get(network).ok_or_else(|| anyhow!("unknown network {network}"))
	}

	/** The chain with this ISMP state machine id, if the indexer follows it. A governance entry
	 * follows a chain the indexer's own entry does, so it never answers. */
	pub fn chain_by_state_machine(&self, state_machine_id: &str) -> Option<&Chain> {
		self.chains.values().find(|c| {
			c.config.handlers == ChainHandlers::Indexer && c.state_machine_id() == state_machine_id
		})
	}
}

/// The chains a run indexes: those named, or every entry with the indexer's handlers and any
/// other entry given an end block.
fn indexed_chains<'a>(
	config: &'a Config,
	selected: &[String],
	end_blocks: &[(String, u64)],
) -> Vec<&'a String> {
	config
		.chains
		.iter()
		.filter(|(name, chain)| match selected.is_empty() {
			true =>
				chain.handlers == ChainHandlers::Indexer ||
					end_blocks.iter().any(|(ended, _)| ended == *name),
			false => selected.contains(name),
		})
		.map(|(name, _)| name)
		.collect()
}

/**
 * Connects, migrates, and indexes `selected` chains until shutdown, or up to a chain's block
 * in `end_blocks`. With none selected it indexes every indexer entry, and governance entries
 * only when named in `selected` or `end_blocks`, since their backfill would hold back every
 * other chain. rindexer finishes
 * every chain's history before any chain goes live, so one process per chain keeps a slow or
 * stuck chain from holding back the others.
 */
pub async fn run(
	config_path: &Path,
	run_dir: &Path,
	selected: &[String],
	end_blocks: &[(String, u64)],
	options: &RunOptions,
) -> anyhow::Result<()> {
	let mut config = Config::load(config_path)?;
	for name in selected {
		if !config.chains.contains_key(name) {
			return Err(anyhow!("--chains: {name} is not in {}", config_path.display()));
		}
	}
	for (name, block) in end_blocks {
		let chain = config
			.chains
			.get_mut(name)
			.ok_or_else(|| anyhow!("--end-blocks: {name} is not in {}", config_path.display()))?;
		chain.end_block = Some(*block);
	}
	let indexed = indexed_chains(&config, selected, end_blocks);
	// Up from the start, so a probe reaches a process that is still starting. The health clock
	// starts with the upkeep, once indexing does.
	let health =
		Arc::new(metrics::Health::new(indexed.iter().map(|c| c.to_string()), options.stall_after));
	if let Some(listen) = options.metrics_listen {
		metrics::serve(listen, health.clone()).await?;
	}

	// Each chain's batch holds a connection for its transaction, and rindexer's default pool
	// is 10. Leave room for each chain's upkeep, the flusher and the watchlist.
	if std::env::var_os("DATABASE_POOL_SIZE").is_none() {
		std::env::set_var("DATABASE_POOL_SIZE", (indexed.len() * 2 + 4).max(10).to_string());
	}
	let db = Arc::new(PostgresClient::new().await.context("connecting to DATABASE_URL")?);
	// A chain rindexer has no progress for, as after a SubQuery import, starts at its cursor.
	// rindexer checks the manifest's start block against the node's head before it reads its
	// own progress, so a chain with progress keeps the config's, far behind any head.
	let cursors = {
		let mut conn = db.raw_connection().await?;
		db::apply_migrations(&mut conn).await?;
		let cursors = db::cursor_blocks(&conn).await?;
		let tx = conn.transaction().await?;
		let mut unsynced = BTreeMap::new();
		for (network, block) in cursors {
			if registry::rindexer_progress(&tx, &network).await?.is_none() {
				unsynced.insert(network, block);
			}
		}
		unsynced
	};

	let http = reqwest::Client::builder().build()?;
	let mut chains = BTreeMap::new();
	for name in indexed {
		chains.insert(name.clone(), Chain::connect(name, &config.chains[name], &http)?);
	}
	// Every read of a `<CHAIN>_SUBSTRATE` that isn't a Substrate node fails for good, so each
	// block would be indexed without its handlers' work.
	for chain in chains.values() {
		if let Some(node) = &chain.substrate {
			let key = format!("{}_SUBSTRATE", env_key(&chain.name));
			node.ensure_substrate_node(&chain.name)
				.await
				.with_context(|| format!("{key} is not a Substrate node's RPC"))?;
		}
	}
	// rindexer's manifest names one RPC per chain. It builds no client from it: every call goes
	// through `AllTopicsProvider`, which fails over between all of them.
	let rpc_urls: BTreeMap<String, String> = chains
		.iter()
		.map(|(name, chain)| (name.clone(), chain.rpc_urls[0].clone()))
		.collect();

	// Each entry runs its own handlers, so the governance entry and the indexer's Nexus entry
	// never run each other's.
	let routes: HashMap<String, Arc<registry::ChainRoutes>> = config
		.chains
		.iter()
		.filter(|(name, _)| chains.contains_key(*name))
		.map(|(name, chain)| {
			let handlers = handlers::for_chain(&config, chain);
			let routes =
				registry::ChainRoutes::new(chain, &handlers.subscriptions, &handlers.hooks);
			(name.clone(), Arc::new(routes))
		})
		.collect();

	let (manifest_path, manifest) =
		manifest::write(run_dir, &config, &rpc_urls, &cursors, &routes, metrics::reserve_port()?)?;
	db::migrate(&db, &manifest_path, &manifest).await?;

	let mut providers: HashMap<String, Arc<dyn ChainProvider>> = HashMap::new();
	for network in &manifest.networks {
		let chain = &chains[&network.name];
		let mut clients = vec![];
		let mut failure = None;
		for (position, url) in chain.rpc_urls.iter().enumerate() {
			let client = create_client(
				url,
				network.chain_id,
				network.compute_units_per_second,
				network.max_block_range,
				network.block_poll_frequency,
				HeaderMap::new(),
				None,
				None,
			);
			// rindexer's client checks the node's chain id when it's built, and retries a 503
			// for an hour. With several URLs, a node that doesn't answer in time is left out
			// until the next start; with one, the start waits for it. A node of another chain
			// is a mistake in the config.
			let client = if chain.rpc_urls.len() > 1 {
				tokio::time::timeout(CLIENT_TIMEOUT, client).await
			} else {
				Ok(client.await)
			};
			match client {
				Ok(Ok(client)) => {
					let units = network.compute_units_per_second;
					let client = provider::RpcClient::new(client, url, network.chain_id, units)?;
					clients.push((position, client));
				},
				Ok(Err(e @ RetryClientError::InvalidClientChainId(..))) =>
					return Err(anyhow!("rpc client for {}: {e}", network.name)),
				Ok(Err(e)) => {
					tracing::warn!(network = %network.name, rpc = position, "RPC left out: {e}");
					failure = Some(e.to_string());
				},
				Err(_) => {
					let e = format!("no answer in {CLIENT_TIMEOUT:?}");
					tracing::warn!(network = %network.name, rpc = position, "RPC left out: {e}");
					failure = Some(e);
				},
			}
		}
		if clients.is_empty() {
			let failure = failure.unwrap_or_default();
			return Err(anyhow!("rpc client for {}: {failure}", network.name));
		}
		let topics = routes[&network.name].topics().into_iter().collect();
		let distance = chain.config.reorg_safe_distance;
		let labels = metrics::RpcLabels::new(&network.name, &chain.rpc_urls);
		let head_poll = HeadPoll::from_config(chain.config.head_poll_interval_ms);
		let provider = provider::AllTopicsProvider::new(clients, topics, distance)
			.with_labels(labels)
			.with_head_poll(head_poll);
		let provider = Arc::new(provider);
		if head_poll == HeadPoll::Measured {
			provider.spawn_block_time_measurement();
		}
		providers.insert(network.name.clone(), provider);
	}

	let indexer = Arc::new(Indexer {
		config,
		db,
		chains,
		orderbook: services::prices::Orderbook::from_env(http.clone()),
		http,
	});
	// The background jobs serve the indexer's handlers, so a process that runs only governance
	// entries, or an explorer, starts none. The explorer's chains keep no SubQuery metadata.
	let explorer = indexer.config.explorer;
	let runs_indexer = indexer.chains.values().any(|c| c.config.handlers == ChainHandlers::Indexer);
	if !explorer && runs_indexer {
		handlers::spawn_tasks(&indexer);
	}
	let mut registry = EventCallbackRegistry::new();
	registry::register_all(
		&indexer,
		&manifest,
		&manifest_path,
		&routes,
		&providers,
		&mut registry,
	)?;
	registry::spawn_upkeep(indexer.clone(), &routes, health.clone());

	start_rindexer(StartDetails {
		manifest_path: &manifest_path,
		indexing_details: Some(IndexingDetails {
			registry,
			trace_registry: TraceCallbackRegistry { events: vec![], on_reorg: vec![] },
			event_stream: None,
		}),
		graphql_details: GraphqlOverrideSettings { enabled: false, override_port: None },
		cron_scheduler_handle: None,
		watch: false,
	})
	.await
	.map_err(|e| anyhow!("rindexer: {e:?}"))?;
	// With end blocks nothing goes live, so rindexer returns once history is done.
	if !end_blocks.is_empty() && !explorer {
		registry::finish_upkeep(&indexer, &routes, &health).await;
	}
	Ok(())
}

/**
 * Turns the copy of SubQuery's database at `DATABASE_URL` into this indexer's, so each chain
 * continues after the last block SubQuery indexed. `new_chains` are the chains SubQuery never
 * indexed, which start at their start block, as governance entries do. A Substrate chain's
 * node, at `<CHAIN>_SUBSTRATE`, gives the name SubQuery's metadata knows it by. A new chain
 * needs no node: without one, the import checks instead that SubQuery has no height it can't
 * place.
 */
pub async fn import_subquery(config_path: &Path, new_chains: &[String]) -> anyhow::Result<()> {
	let config = Config::load(config_path)?;
	let http = reqwest::Client::builder().build()?;
	let mut names = BTreeMap::new();
	let indexed = config
		.chains
		.iter()
		.filter(|(_, chain)| chain.handlers == ChainHandlers::Indexer);
	for (network, chain) in indexed {
		let node = match chain.kind {
			ChainKind::Substrate => {
				let key = format!("{}_SUBSTRATE", env_key(network));
				// An env file's `KEY=` line sets it empty, which counts as unset.
				let unset = std::env::var_os(&key)
					.is_none_or(|value| value.to_string_lossy().trim().is_empty());
				if new_chains.contains(network) && unset {
					tracing::info!(%network, "{key} is not set, so the new chain goes unnamed");
					continue;
				}
				let urls = chain.substrate_urls(network).map_err(|e| {
					anyhow!(
						"{e}. Its node names the chain in SubQuery's metadata; if SubQuery never \
						 indexed {network}, pass --new-chains {network}"
					)
				})?;
				Some(SubstrateRpc::new(&urls, http.clone()))
			},
			ChainKind::Evm => None,
		};
		let name = metadata::name(chain, node.as_ref()).await.with_context(|| network.clone())?;
		names.insert(network.clone(), name);
	}
	// A pool of one, so every other session the import sees is another client's.
	std::env::set_var("DATABASE_POOL_SIZE", "1");
	let db = PostgresClient::new().await.context("connecting to DATABASE_URL")?;
	let mut conn = db.raw_connection().await?;
	let imported = subquery::import(&mut conn, &config, &names, new_chains).await?;
	for (table, rows) in &imported.rows {
		tracing::info!(table, rows, "copied");
	}
	for (table, rows) in &imported.retired {
		tracing::info!(table, rows, "dropped a table SubQuery's schema no longer has");
	}
	tracing::info!(
		orders = imported.settled_orders,
		"moved cross-chain orders SubQuery left FILLED on to their release or refund"
	);
	for (network, block) in &imported.cursors {
		tracing::info!(%network, block, "continues after SubQuery's last block");
	}
	Ok(())
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn a_run_without_chains_leaves_out_the_governance_backfill() {
		let root = Path::new(env!("CARGO_MANIFEST_DIR"));
		let config = Config::load(&root.join("config/mainnet.toml")).unwrap();
		let governance = "nexus-governance".to_owned();

		let all = indexed_chains(&config, &[], &[]);
		assert!(!all.contains(&&governance));
		assert!(all.iter().any(|name| *name == "hyperbridge-nexus"));
		assert_eq!(indexed_chains(&config, &[governance.clone()], &[]), vec![&governance]);

		// An end block names the entry as well, so it isn't dropped without a word.
		let ended = indexed_chains(&config, &[], &[(governance.clone(), 6_000_000)]);
		assert!(ended.contains(&&governance));
		assert_eq!(ended.len(), all.len() + 1);
	}
}
