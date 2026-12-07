use std::{
	collections::{BTreeMap, HashMap},
	path::{Path, PathBuf},
	sync::Arc,
};

use anyhow::anyhow;
use rindexer::manifest::{core::Manifest, yaml::read_manifest};
use serde_json::{json, Value};

use crate::{
	config::{ChainConfig, Config},
	registry::{stream_abi, stream_name, ChainRoutes, STREAM_EVENT},
};

/**
 * Writes the rindexer manifest and the stream ABI it names, and reads the manifest back as
 * rindexer will. They go in a folder of `dir` named after the chains in `rpc_urls`: rindexer
 * reads the manifest again when it starts, so processes that share `dir` must not overwrite
 * each other's. Only this user can read them: the manifest holds RPC URLs, which can carry
 * keys. rindexer's own health server goes on `health_port`.
 */
pub fn write(
	dir: &Path,
	config: &Config,
	rpc_urls: &BTreeMap<String, String>,
	cursors: &BTreeMap<String, u64>,
	routes: &HashMap<String, Arc<ChainRoutes>>,
	health_port: u16,
) -> anyhow::Result<(PathBuf, Manifest)> {
	let dir = dir.join(rpc_urls.keys().map(String::as_str).collect::<Vec<_>>().join("+"));
	let abi = write_private(&dir, "stream.abi.json", &stream_abi())?;
	let manifest = build(config, rpc_urls, cursors, routes, &abi, health_port);
	// Written as JSON, which is valid YAML. serde_yaml writes numbers as maps when the build turns
	// on serde_json's `arbitrary_precision`, as a build alongside the runtimes does.
	let path = write_private(&dir, "rindexer.yaml", &serde_json::to_string_pretty(&manifest)?)?;
	let manifest = read_manifest(&path).map_err(|e| anyhow!("rindexer manifest: {e}"))?;
	Ok((path, manifest))
}

fn write_private(dir: &Path, name: &str, contents: &str) -> anyhow::Result<PathBuf> {
	use std::{fs, os::unix::fs::PermissionsExt};
	fs::create_dir_all(dir)?;
	fs::set_permissions(dir, fs::Permissions::from_mode(0o700))?;
	let path = dir.join(name);
	fs::write(&path, contents)?;
	fs::set_permissions(&path, fs::Permissions::from_mode(0o600))?;
	Ok(path)
}

/**
 * Builds the rindexer manifest: one stream per chain over every address its handlers watch,
 * with the chain's start block, end block if it has one, and reorg-safe distance. rindexer's
 * table creation and reorg rollback are off: handlers write the `app` tables themselves and
 * only see blocks past the safe distance.
 */
pub fn build(
	config: &Config,
	rpc_urls: &BTreeMap<String, String>,
	cursors: &BTreeMap<String, u64>,
	routes: &HashMap<String, Arc<ChainRoutes>>,
	stream_abi: &Path,
	health_port: u16,
) -> Value {
	let networks: Vec<Value> = config
		.chains
		.iter()
		.filter(|(name, _)| rpc_urls.contains_key(*name))
		.map(|(name, chain)| {
			let mut network = json!({
				"name": name,
				"chain_id": chain.chain_id,
				"rpc": rpc_urls[name],
				"disable_logs_bloom_checks": true,
				"reorg_handling": { "enabled": false },
			});
			if let Some(range) = chain.max_block_range {
				network["max_block_range"] = json!(range);
			}
			// rindexer's client then keeps the head as long. A measured interval changes while
			// running, so it is kept by `AllTopicsProvider` alone, in front of rindexer's client.
			if let Some(interval) = chain.head_poll_interval_ms {
				network["block_poll_frequency"] = json!(interval.to_string());
			}
			network
		})
		.collect();

	let contracts: Vec<Value> = config
		.chains
		.iter()
		.filter_map(|(network, chain)| {
			let addresses = routes.get(network)?.addresses();
			if addresses.is_empty() {
				return None;
			}
			let mut details = json!({
				"network": network,
				"address": addresses.iter().map(|a| a.to_string()).collect::<Vec<_>>(),
				"start_block": start_block(chain, cursors.get(network)).to_string(),
			});
			if let Some(end_block) = chain.end_block {
				details["end_block"] = json!(end_block.to_string());
			}
			Some(json!({
				"name": stream_name(network),
				"details": [details],
				"abi": stream_abi.to_string_lossy(),
				"include_events": [STREAM_EVENT],
				"index_event_in_order": [STREAM_EVENT],
				"reorg_safe_distance": chain.reorg_safe_distance,
			}))
		})
		.collect();

	json!({
		"name": "Omniplex",
		"project_type": "rust",
		"timestamps": true,
		"networks": networks,
		"storage": { "postgres": { "enabled": true, "disable_create_tables": true } },
		"contracts": contracts,
		// rindexer always starts a health server, on 8080 unless told otherwise, and there is
		// no turning it off. Omniplex serves its own `/health` and `/metrics`, rindexer's
		// metrics included, and gives rindexer's a port it can't bind: see
		// `metrics::reserve_port`.
		"global": { "health_port": health_port },
	})
}

/**
 * Where rindexer starts a chain it has no progress for: the config's start block, or the
 * chain's cursor block when that is later, as after a SubQuery import. The cursor skips the
 * logs of its own block, and rindexer refuses a start past the node's head, which SubQuery's
 * last block can be. With progress of its own, rindexer resumes from that instead.
 */
fn start_block(chain: &ChainConfig, cursor: Option<&u64>) -> u64 {
	cursor.map_or(chain.start_block, |block| chain.start_block.max(*block))
}

#[cfg(test)]
mod tests {
	use super::*;
	use crate::handlers;

	/** No database needed, so this runs in every build, including those that turn on
	 * serde_json's `arbitrary_precision`. */
	#[test]
	fn every_chain_reads_back_as_rindexer_parses_it() {
		for env in ["mainnet", "testnet", "explorer-mainnet", "explorer-testnet"] {
			let root = Path::new(env!("CARGO_MANIFEST_DIR"));
			let config = Config::load(&root.join(format!("config/{env}.toml"))).unwrap();
			let routes = config
				.chains
				.iter()
				.map(|(name, chain)| {
					let handlers = handlers::for_chain(&config, chain);
					let routes = ChainRoutes::new(chain, &handlers.subscriptions, &handlers.hooks);
					(name.clone(), Arc::new(routes))
				})
				.collect();
			let rpc_urls = config
				.chains
				.keys()
				.map(|name| (name.clone(), "http://127.0.0.1:9".into()))
				.collect();
			let dir =
				std::env::temp_dir().join(format!("indexer-manifest-{env}-{}", std::process::id()));
			let written = write(&dir, &config, &rpc_urls, &BTreeMap::new(), &routes, 0);
			let _ = std::fs::remove_dir_all(&dir);
			let (_, manifest) = written.unwrap();
			assert_eq!(manifest.networks.len(), config.chains.len(), "{env}");
			for network in &manifest.networks {
				let chain = &config.chains[&network.name];
				assert_eq!(network.chain_id, chain.chain_id, "{env} {}", network.name);
			}
		}
	}

	/** Both Nexus entries of the mainnet config read the same chain, each with only its own
	 * handlers: governance logs on the governance entry, the indexer's pallets on the other. */
	#[test]
	fn each_nexus_entry_runs_only_its_own_handlers() {
		let root = Path::new(env!("CARGO_MANIFEST_DIR"));
		let config = Config::load(&root.join("config/mainnet.toml")).unwrap();
		let addresses = |name: &str| {
			let chain = &config.chains[name];
			let handlers = handlers::for_chain(&config, chain);
			ChainRoutes::new(chain, &handlers.subscriptions, &handlers.hooks).addresses()
		};
		let governance = crate::registry::pallet_address("governance");
		assert_eq!(addresses("nexus-governance"), std::collections::BTreeSet::from([governance]));
		let nexus = addresses("hyperbridge-nexus");
		assert!(!nexus.is_empty() && !nexus.contains(&governance), "{nexus:?}");
	}

	/** Writes the manifest that a process indexing `names` would write into `dir`. */
	fn write_for(
		config: &Config,
		dir: &Path,
		names: &[&str],
	) -> anyhow::Result<(PathBuf, Manifest)> {
		let handlers = handlers::all();
		let routes = names
			.iter()
			.map(|name| {
				let chain = &config.chains[*name];
				let routes = ChainRoutes::new(chain, &handlers.subscriptions, &handlers.hooks);
				(name.to_string(), Arc::new(routes))
			})
			.collect();
		let rpc_urls = names
			.iter()
			.map(|name| (name.to_string(), "http://127.0.0.1:9".into()))
			.collect();
		write(dir, config, &rpc_urls, &BTreeMap::new(), &routes, 0)
	}

	/** Processes for different chains can share a run dir: each gets its own manifest. */
	#[test]
	fn each_set_of_chains_gets_its_own_manifest() {
		let root = Path::new(env!("CARGO_MANIFEST_DIR"));
		let config = Config::load(&root.join("config/mainnet.toml")).unwrap();
		let dir =
			std::env::temp_dir().join(format!("indexer-manifest-sets-{}", std::process::id()));
		let bsc = write_for(&config, &dir, &["bsc-mainnet"]);
		let others = write_for(&config, &dir, &["base-mainnet", "ethereum-mainnet"]);
		let _ = std::fs::remove_dir_all(&dir);
		let ((bsc_path, bsc), (others_path, others)) = (bsc.unwrap(), others.unwrap());
		assert_ne!(bsc_path, others_path);
		let names = |manifest: &Manifest| {
			let mut names: Vec<_> = manifest.networks.iter().map(|n| n.name.clone()).collect();
			names.sort();
			names
		};
		assert_eq!(names(&bsc), ["bsc-mainnet"]);
		assert_eq!(names(&others), ["base-mainnet", "ethereum-mainnet"]);
	}

	/** A configured head-poll interval reaches rindexer's client. A measured one stays with
	 * omniplex, which changes it while running. */
	#[test]
	fn a_configured_head_poll_interval_reaches_rindexer() {
		use rindexer::manifest::network::BlockPollFrequency;
		let root = Path::new(env!("CARGO_MANIFEST_DIR"));
		let mut config = Config::load(&root.join("config/mainnet.toml")).unwrap();
		config.chains.get_mut("bsc-mainnet").unwrap().head_poll_interval_ms = Some(1_500);
		let dir =
			std::env::temp_dir().join(format!("indexer-manifest-poll-{}", std::process::id()));
		let written = write_for(&config, &dir, &["bsc-mainnet", "base-mainnet"]);
		let _ = std::fs::remove_dir_all(&dir);
		let (_, manifest) = written.unwrap();
		let poll = |name: &str| {
			manifest.networks.iter().find(|n| n.name == name).unwrap().block_poll_frequency
		};
		assert_eq!(poll("bsc-mainnet"), Some(BlockPollFrequency::PollRateMs { millis: 1_500 }));
		assert_eq!(poll("base-mainnet"), None);
	}

	/** A chain with an end block stops there, and one without goes live. */
	#[test]
	fn an_end_block_stops_the_chain() {
		let root = Path::new(env!("CARGO_MANIFEST_DIR"));
		let mut config = Config::load(&root.join("config/mainnet.toml")).unwrap();
		config.chains.get_mut("bsc-mainnet").unwrap().end_block = Some(70_000_000);
		let dir = std::env::temp_dir().join(format!("indexer-manifest-end-{}", std::process::id()));
		let written = write_for(&config, &dir, &["bsc-mainnet", "base-mainnet"]);
		let _ = std::fs::remove_dir_all(&dir);
		let (_, manifest) = written.unwrap();
		let end_block = |network: &str| {
			manifest
				.contracts
				.iter()
				.flat_map(|c| c.details.iter())
				.find(|d| d.network == network)
				.unwrap()
				.end_block
				.map(|b| b.to::<u64>())
		};
		assert_eq!(end_block("bsc-mainnet"), Some(70_000_000));
		assert_eq!(end_block("base-mainnet"), None);
	}

	/** A chain whose cursor is past its start block, as after a SubQuery import, starts at the
	 * cursor. */
	#[test]
	fn a_chain_starts_at_its_cursor() {
		let root = Path::new(env!("CARGO_MANIFEST_DIR"));
		let config = Config::load(&root.join("config/mainnet.toml")).unwrap();
		let chain = &config.chains["bsc-mainnet"];
		assert_eq!(start_block(chain, None), chain.start_block);
		assert_eq!(start_block(chain, Some(&(chain.start_block + 41))), chain.start_block + 41);
		assert_eq!(start_block(chain, Some(&(chain.start_block - 1))), chain.start_block);
	}
}
