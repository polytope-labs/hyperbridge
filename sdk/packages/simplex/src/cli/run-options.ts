import { Option, type Command } from "commander"
import { DEFAULT_CONFIG_FILENAME } from "@/cli/discover-config"
import { DEFAULT_LOG_FORMAT, LOG_FORMATS } from "@/cli/log-format"

/** Port the local web UI binds when `--ui` names no other one. */
export const DEFAULT_UI_PORT = 8686

/** What `run`'s action handler receives, in the shape `addRunOptions` produces. */
export interface RunOptions {
	config?: string
	dataDir?: string
	watchOnly?: boolean
	/**
	 * A bind address from `--ui <addr>`, `true` from a bare `--ui`, `false` from
	 * `--no-ui`, and absent when neither flag is passed.
	 */
	ui?: string | boolean
	/** A socket path from `--ui-socket <path>`; absent when the flag is not passed. */
	uiSocket?: string
	/** Desktop-only, one-shot encryption key inherited on stdin. */
	configKeyStdin?: boolean
	/** Desktop-only: remote access is on unless the config says `enabled = false`. */
	remoteAccessDefaultOn?: boolean
	/** `false` from `--no-open`, otherwise `true`. Only the wizard path reads it. */
	open?: boolean
	/**
	 * `--log-format` is deliberately absent. It is read straight from argv by
	 * `logFormatFromArgv`, because the console sink is built while `bin/simplex.ts`
	 * is still evaluating — before commander runs. The sink is already writing by
	 * the time an action is called, so reading the parsed value too would let the
	 * two disagree over a malformed command line and put a banner in the middle of
	 * the NDJSON. It is declared below only so `--help` lists it and a bad value is
	 * rejected.
	 */
}

/**
 * Declares the flags of `simplex run`. Split out of the bin so tests can parse
 * them: importing the bin runs `program.parse(process.argv)` at module load.
 */
export function addRunOptions(command: Command): Command {
	// The `--ui` placeholder must contain no angle brackets. Commander derives
	// `required` from a `<` *anywhere* in the flags string, and required beats
	// optional — so the earlier `[<[host:]port>]` turned a valueless `--ui` into
	// an "argument missing" error.
	return command
		.option("-c, --config <path>", `Path to TOML configuration file (default: ./${DEFAULT_CONFIG_FILENAME})`)
		.option("-d, --data-dir <path>", "Directory for persistent data storage (bids database, etc.)")
		.option("--watch-only", "Watch-only mode: monitor orders without executing fills", false)
		.option(
			"--ui [host:port]",
			`Bind address for the local web UI (status, pause/resume, limit orders); a bare port keeps the host at 127.0.0.1. Unauthenticated; default 127.0.0.1:${DEFAULT_UI_PORT}`,
		)
		.option(
			"--ui-socket <path>",
			"Serve the web UI on a Unix domain socket at <path> instead of a TCP port. The socket is created 0600, so no other local user and no web page can reach it. On Windows this is a named pipe, whose default ACL is weaker (see docs/ai/Decisions.md). For embedding simplex in a desktop application",
		)
		.option("--no-ui", "Disable the local web UI")
		.option("--no-open", "Don't launch a browser for the setup wizard; it still starts and reports its URL")
		.addOption(new Option("--config-key-stdin", "Read the desktop config key from stdin").hideHelp())
		.addOption(
			new Option(
				"--remote-access-default-on",
				"Turn remote access on unless the config sets enabled = false; the desktop app passes this",
			).hideHelp(),
		)
		.addOption(
			new Option("--log-format <format>", "How to render this process's logs on stdout")
				.choices([...LOG_FORMATS])
				.default(DEFAULT_LOG_FORMAT),
		)
}
