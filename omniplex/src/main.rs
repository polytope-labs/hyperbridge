use std::{path::PathBuf, process::ExitCode};

use anyhow::Context;
use clap::{Parser, Subcommand};

#[derive(Parser)]
#[command(name = "omniplex", about = "Indexes Hyperbridge into the tables omnihedron serves")]
struct Cli {
	/** Chain config, e.g. config/mainnet.toml. Every command but `explorer-api` needs one. */
	#[arg(long, env = "INDEXER_CONFIG")]
	config: Option<PathBuf>,
	/// How log lines are written: `text`, coloured only on a terminal without `NO_COLOR`, or
	/// `json`, one object a line.
	#[arg(long, env = "INDEXER_LOG_FORMAT", value_enum, default_value = "text")]
	log_format: omniplex::logging::LogFormat,
	/** Where the generated rindexer manifest is written, in a folder per set of chains. */
	#[arg(long, env = "INDEXER_RUN_DIR", default_value = "/tmp/omniplex")]
	run_dir: PathBuf,
	/// Chains to index, comma-separated; all of the config's when unset. Run one process per
	/// chain so a slow or stuck chain can't hold back the others.
	#[arg(long, env = "INDEXER_CHAINS", value_delimiter = ',')]
	chains: Vec<String>,
	/// Stops chains at these blocks instead of going live, as `chain=block` pairs separated by
	/// commas. For checking parity with SubQuery at a copy's heights.
	#[arg(long, env = "INDEXER_END_BLOCKS", value_delimiter = ',', value_parser = parse_end_block)]
	end_blocks: Vec<(String, u64)>,
	/// Where a run serves Prometheus `/metrics` and `/health`, or `off`. Processes that share a
	/// host need an address each. The Docker image listens on every interface.
	#[arg(long, env = "INDEXER_METRICS_LISTEN", default_value = "127.0.0.1:8080")]
	metrics_listen: String,
	/// Seconds a chain's synced block may stay put while its tip moves before `/health` fails.
	/// A quiet chain, whose tip doesn't move, never fails it.
	#[arg(long, env = "INDEXER_STALL_AFTER", default_value_t = 900)]
	stall_after: u64,
	#[command(subcommand)]
	command: Option<Command>,
}

#[derive(Subcommand)]
enum Command {
	/** Turns a copy of SubQuery's database, at DATABASE_URL, into this indexer's. */
	ImportSubquery {
		/** Chains SubQuery never indexed, comma-separated. They start at their start block. */
		#[arg(long, value_delimiter = ',')]
		new_chains: Vec<String>,
	},
	/** Serves the block explorer's tables to the Statescan site. */
	ExplorerApi {
		#[arg(long, env = "EXPLORER_API_LISTEN", default_value = "0.0.0.0:7011")]
		listen: std::net::SocketAddr,
	},
}

/**
 * Runs the command. Its error, and any panic, goes through the logger, so it is redacted and
 * in the chosen format: std would print it to stderr as it is, RPC URLs and their keys
 * included, as rindexer's connection errors carry them.
 */
#[tokio::main]
async fn main() -> ExitCode {
	let cli = Cli::parse();
	omniplex::logging::init(cli.log_format);
	omniplex::logging::log_panics();
	match run(cli).await {
		Ok(()) => ExitCode::SUCCESS,
		Err(err) => {
			tracing::error!("{err:#}");
			ExitCode::FAILURE
		},
	}
}

async fn run(cli: Cli) -> anyhow::Result<()> {
	// rindexer and reqwest compile in different rustls backends, so pick one for the process.
	rustls::crypto::ring::default_provider()
		.install_default()
		.map_err(|_| anyhow::anyhow!("a rustls crypto provider was already installed"))?;
	let config = || cli.config.as_deref().context("--config or INDEXER_CONFIG is required");
	match cli.command {
		None => {
			let metrics_listen = omniplex::metrics::parse_listen(&cli.metrics_listen)
				.map_err(|e| anyhow::anyhow!("--metrics-listen: {e}"))?;
			let options = omniplex::RunOptions {
				metrics_listen,
				stall_after: std::time::Duration::from_secs(cli.stall_after),
			};
			omniplex::run(config()?, &cli.run_dir, &cli.chains, &cli.end_blocks, &options).await
		},
		Some(Command::ImportSubquery { ref new_chains }) =>
			omniplex::import_subquery(config()?, new_chains).await,
		Some(Command::ExplorerApi { listen }) => omniplex::explorer_api::serve(listen).await,
	}
}

fn parse_end_block(value: &str) -> Result<(String, u64), String> {
	let (chain, block) = value.split_once('=').ok_or("expected chain=block")?;
	let block = block.parse().map_err(|e| format!("{chain}: {e}"))?;
	Ok((chain.to_string(), block))
}
