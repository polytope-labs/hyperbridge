use std::{collections::BTreeMap, path::Path};

use alloy::primitives::Address;
use anyhow::{bail, Context};
use serde::Deserialize;

/** Every chain the indexer follows, keyed by network name (e.g. `bsc-mainnet`). */
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Config {
	pub environment: Environment,
	/** Runs the block explorer's handlers instead of the indexer's. */
	#[serde(default)]
	pub explorer: bool,
	pub chains: BTreeMap<String, ChainConfig>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Environment {
	Mainnet,
	/** Prices read as 0 on testnets, as they did in SubQuery. */
	Testnet,
}

impl Environment {
	/** Hyperbridge's own state machine id. */
	pub fn hyperbridge(&self) -> &'static str {
		match self {
			Environment::Mainnet => "POLKADOT-3367",
			Environment::Testnet => "KUSAMA-4009",
		}
	}
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ChainKind {
	Evm,
	/** A Substrate chain read through substrate-eth-rpc. */
	Substrate,
}

/** The handlers a chain entry runs. */
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ChainHandlers {
	/** The Hyperbridge indexer's, whose tables omnihedron serves. */
	#[default]
	Indexer,
	/** The governance forum's, on a Substrate chain. The entry follows the same chain as its
	 * indexer entry on a cursor of its own, so it can index governance history from before the
	 * indexer's start block. */
	Governance,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ChainConfig {
	pub kind: ChainKind,
	/** Ignored by an explorer config, whose chains run the explorer's handlers. */
	#[serde(default)]
	pub handlers: ChainHandlers,
	/** The `eth_chainId` the RPC answers. For Substrate chains, the facade's chain id. */
	pub chain_id: u64,
	/** The ISMP state machine id, e.g. `EVM-56` or `POLKADOT-3367`. */
	pub state_machine_id: String,
	pub start_block: u64,
	/** Blocks behind the head that rindexer waits before delivering logs. */
	pub reorg_safe_distance: u64,
	/** Largest `eth_getLogs` span the RPC accepts. */
	#[serde(default)]
	pub max_block_range: Option<u64>,
	/** How often the chain's head is read, in milliseconds, above 0. Unset, it is min(6 × the
	 * chain's block time, 2 s), with the block time measured from the chain's block
	 * timestamps at start and every 10 minutes after: see `head_poll`. Indexing trails the
	 * head by up to this, on top of `reorg_safe_distance`. */
	#[serde(default)]
	pub head_poll_interval_ms: Option<u64>,
	/** An OP-stack chain, whose receipts carry an `l1Fee` paid on top of gas. */
	#[serde(default)]
	pub op_stack: bool,
	#[serde(default)]
	pub contracts: Contracts,
	/** The last block to index, set by `--end-blocks` for a parity run. rindexer stops the
	 * chain there instead of going live. */
	#[serde(skip)]
	pub end_block: Option<u64>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Contracts {
	pub ethereum_host: Option<Address>,
	pub handler_v2: Option<Address>,
	pub erc6160ext20: Option<Address>,
	pub intent_gateway_v3: Option<Address>,
	/** Chainlink native-currency/USD feed, for pricing gas. */
	pub native_usd_feed: Option<Address>,
	#[serde(default)]
	pub solver_accounts: Vec<Address>,
	/** Tokens the solver inventory tracks, each with the ERC-4626 vaults that hold it. */
	#[serde(default)]
	pub yield_vaults: BTreeMap<Address, YieldVaults>,
	#[serde(default)]
	pub token_slots: BTreeMap<Address, TokenSlots>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct YieldVaults {
	pub description: String,
	#[serde(default)]
	pub vaults: Vec<Address>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TokenSlots {
	pub description: String,
	pub balance_slot: u64,
	pub allowance_slot: u64,
}

impl Config {
	pub fn load(path: &Path) -> anyhow::Result<Self> {
		let text =
			std::fs::read_to_string(path).with_context(|| format!("reading {}", path.display()))?;
		let config: Config =
			toml::from_str(&text).with_context(|| format!("parsing {}", path.display()))?;
		for (name, chain) in &config.chains {
			if chain.kind == ChainKind::Evm && chain.contracts.ethereum_host.is_none() {
				bail!("chain {name}: EVM chains need contracts.ethereum_host");
			}
			if chain.handlers == ChainHandlers::Governance && chain.kind == ChainKind::Evm {
				bail!("chain {name}: governance handlers run on Substrate chains only");
			}
			// rindexer reads `0` as no client cache at all, and the head would be read on every
			// pass of the live loop.
			if chain.head_poll_interval_ms == Some(0) {
				bail!("chain {name}: head_poll_interval_ms must be above 0");
			}
			if config.explorer && chain.handlers != ChainHandlers::Indexer {
				bail!("chain {name}: an explorer config runs the explorer's handlers only");
			}
			if config.explorer && chain.kind == ChainKind::Evm {
				bail!("chain {name}: the explorer follows Substrate chains only");
			}
		}
		// The explorer's tables hold one chain, so each explorer has a database of its own.
		if config.explorer && config.chains.len() != 1 {
			bail!("an explorer config follows exactly one chain");
		}
		Ok(config)
	}
}

impl ChainConfig {
	/** The RPC URLs, read from the chain's env var: `bsc-mainnet` reads `BSC_MAINNET`. Read only
	 * for a chain a command needs, so a config can list chains a deployment doesn't run. */
	pub fn rpc_urls(&self, name: &str) -> anyhow::Result<Vec<String>> {
		chain_urls(name, &env_key(name))
	}

	/** A Substrate chain's node URLs, from `<CHAIN>_SUBSTRATE`. */
	pub fn substrate_urls(&self, name: &str) -> anyhow::Result<Vec<String>> {
		chain_urls(name, &format!("{}_SUBSTRATE", env_key(name)))
	}
}

/** [`env_urls`], with an error that names the chain too. */
fn chain_urls(chain: &str, key: &str) -> anyhow::Result<Vec<String>> {
	env_urls(key).map_err(|e| anyhow::anyhow!("chain {chain}: {e}"))
}

pub fn env_key(name: &str) -> String {
	name.replace('-', "_").to_uppercase()
}

/**
 * The comma-separated URLs in env var `key`, in the order they're first tried. Reads fail over
 * between them, as SubQuery did: see `failover`.
 */
pub fn env_urls(key: &str) -> anyhow::Result<Vec<String>> {
	let value = match std::env::var(key) {
		Ok(value) => value,
		Err(std::env::VarError::NotPresent) => bail!("{key} is not set"),
		Err(std::env::VarError::NotUnicode(_)) => bail!("{key} is not valid UTF-8"),
	};
	let urls: Vec<String> = value
		.split(',')
		.map(str::trim)
		.filter(|url| !url.is_empty())
		.map(String::from)
		.collect();
	if urls.is_empty() {
		bail!("{key} is empty");
	}
	Ok(urls)
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn an_rpc_variable_lists_urls_in_order() {
		let read = |value: &str| {
			let key = format!("INDEXER_TEST_URL_{}", value.len());
			std::env::set_var(&key, value);
			env_urls(&key).map_err(|e| e.to_string())
		};
		assert_eq!(read(" http://node:9944 ").unwrap(), ["http://node:9944"]);
		assert_eq!(
			read("http://a:8545, http://b:8546,").unwrap(),
			["http://a:8545", "http://b:8546"]
		);
		assert!(read(" , ").unwrap_err().contains("empty"));
		assert!(env_urls("INDEXER_TEST_URL_UNSET").unwrap_err().to_string().contains("not set"));
	}

	#[test]
	fn a_missing_rpc_variable_names_its_chain() {
		let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("config/testnet.toml");
		let config = Config::load(&path).unwrap();
		let chain = &config.chains["polkadex-testnet"];
		std::env::remove_var("POLKADEX_TESTNET_SUBSTRATE");
		let err = chain.substrate_urls("polkadex-testnet").unwrap_err();
		assert_eq!(
			format!("{err:#}"),
			"chain polkadex-testnet: POLKADEX_TESTNET_SUBSTRATE is not set"
		);
	}

	#[test]
	fn a_zero_head_poll_interval_is_refused() {
		let root = Path::new(env!("CARGO_MANIFEST_DIR"));
		let text = std::fs::read_to_string(root.join("config/testnet.toml")).unwrap();
		let text =
			text.replacen("[chains.sepolia]\n", "[chains.sepolia]\nhead_poll_interval_ms = 0\n", 1);
		assert!(text.contains("head_poll_interval_ms = 0"));
		let path =
			std::env::temp_dir().join(format!("omniplex-zero-poll-{}.toml", std::process::id()));
		std::fs::write(&path, text).unwrap();
		let err = Config::load(&path).unwrap_err();
		let _ = std::fs::remove_file(&path);
		assert_eq!(err.to_string(), "chain sepolia: head_poll_interval_ms must be above 0");
	}

	#[test]
	fn committed_configs_load() {
		for env in ["mainnet", "testnet"] {
			let path = Path::new(env!("CARGO_MANIFEST_DIR")).join(format!("config/{env}.toml"));
			let config = Config::load(&path).unwrap();
			// A governance entry follows a chain the config also indexes.
			let indexed: Vec<_> = config
				.chains
				.values()
				.filter(|c| c.handlers == ChainHandlers::Indexer)
				.collect();
			let ids: std::collections::BTreeSet<_> = indexed.iter().map(|c| c.chain_id).collect();
			assert_eq!(ids.len(), indexed.len(), "{env}: chain ids must be unique");
		}
	}
}
