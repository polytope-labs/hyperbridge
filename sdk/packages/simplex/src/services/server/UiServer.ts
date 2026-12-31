import { createHash, createHmac, randomBytes } from "node:crypto"
import { lstatSync, mkdirSync, readFileSync, unlinkSync, type Stats } from "node:fs"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import { connect } from "node:net"
import { tmpdir } from "node:os"
import { join, resolve as resolvePath } from "node:path"
import type { Duplex } from "node:stream"
import { formatChainKey, parseChainKey } from "@/config/interpolated-curve"
import { hyperbridgeBundlerUrl } from "@/config/bundlers"
import { ERROR_REPORTING_ENV, errorReportingDisabled } from "@/config/error-reporting"
import { AssetRegistry, registrySymbols } from "@/config/asset-registry"
import { VaultFundingPlanner, type VaultSweepResult } from "@/funding/vault/VaultFundingPlanner"
import { chainByChainId, chainsForNetwork, INIT_CHAINS, nativeTokenSymbol, type InitNetwork } from "@/cli/init/chains"
import { TESTNET_CONFIRMATION_POINTS } from "@/cli/init/state"
import { ChainConfigService } from "@hyperbridge/sdk"
import {
	assertConfirmationCoverage,
	validateRebalancingConfig,
	type FillerConfigFile,
	type FillerTomlConfig,
	type VaultToml,
} from "@/config/filler-toml"
import { emitFillerToml, writeConfigFileAtomic } from "@/cli/init/emit-toml"
import { formatUnits } from "viem"
import { validateRpcUrls, type AllowlistConfig } from "@/services/FillerConfigService"
import { withTimeout, PROBE_TIMEOUT_MS } from "@/cli/init/prompt-utils"
import type { ActivityRecorder } from "@/data/recorder"
import type {
	ActivityEvent,
	BidStore,
	LimitOrderFilter,
	StateStore,
} from "@/data/types"
import { OrderbookRequestError } from "@/orderbook/client"
import {
	LimitOrderValidationError,
	orderStoredBefore,
	type CreateLimitOrderRequest,
	type PostedLimitOrder,
} from "@/orderbook/limit-orders"
import { isProfitPeriod } from "@/orderbook/profitability"
import type { LimitOrderController } from "@/simplex"
import type { BalanceProvider } from "../BalanceProvider"
import type { BridgeTopUp, TopUpPayToken } from "../BridgeTopUp"
import { getAuditLogger, getLogger, type LogLevel } from "../Logger"
import { PendingOpOnNonceError, SubmittedUnconfirmedError } from "../submission"
import { DEFAULT_TUNNEL_RELAY, parseRelayAddress, relayKey, type TunnelControls } from "../tunnel/TunnelService"
import {
	readBody,
	sendJson,
	isLoopbackHost,
	isContainerized,
	hostHeaderAllowed,
	isTunnelled,
	deviceOf,
	markProvenance,
	provenanceOf,
	type Provenance,
} from "./http-util"
import { matchesLogQuery, type LogQuery, type LogTail } from "./LogStore"
import { serveStatic } from "./static"
import {
	handleSetupRequest,
	maskToml,
	resolveSetupDeps,
	validateAlchemyKey,
	validateRpc,
	validateToken,
	type SetupDeps,
} from "./setup-api"
import {
	LOG_LEVELS,
	LOG_LEVEL_RANK,
	type ChainRowDto,
	type ChainsDto,
	type ConfigDto,
	type LogRecordDto,
	type LogRecordLevel,
	type LogsDto,
	type SendTokenOption,
	type SolverWork,
	type StatusInit,
	type StatusOperator,
	type WalletTxDto,
	type VaultSweepDto,
	type OrderHistoryDto,
	type LedgerLeg,
} from "./dto"
import { filledTotal, fillLedger, orderLegs } from "./fill-ledger"

const SSE_HEARTBEAT_INTERVAL_MS = 25_000

/** Opens one self-cleaning SSE response. */
function openSseStream(req: IncomingMessage, res: ServerResponse, clients: Set<ServerResponse>): void {
	res.writeHead(200, {
		"Content-Type": "text/event-stream",
		"Cache-Control": "no-store",
		Connection: "keep-alive",
	})
	clients.add(res)
	res.write(":ok\n\n")

	const heartbeat = setInterval(() => {
		if (!res.destroyed) res.write(":keepalive\n\n")
	}, SSE_HEARTBEAT_INTERVAL_MS)
	heartbeat.unref()

	const cleanup = () => {
		clearInterval(heartbeat)
		clients.delete(res)
		req.off("close", cleanup)
		res.off("close", cleanup)
		res.off("error", cleanup)
	}
	req.once("close", cleanup)
	res.once("close", cleanup)
	res.once("error", cleanup)
}

export type UiMode = "init" | "operator"

/**
 * Where the UI server listens.
 *
 * A TCP port is the CLI's mode and reaches every local user, so it carries the
 * host-header defense and the loopback rules below. A `socketPath` binds a Unix
 * domain socket instead (a named pipe on Windows) — the filesystem decides who
 * may connect, and no web page can open one at all, which is what lets an
 * embedding application (the desktop app) expose the API without a port.
 *
 * The two are alternatives, not layers: a server listens on one or the other.
 */
export type ListenTarget = { host?: string; port: number } | { socketPath: string }

/** Narrow view of the IntentFiller, so tests can stub it. */
export interface PauseControl {
	pause(): void
	resume(): void
	isPaused(): boolean
	getWorkSnapshot(): SolverWork
	getWatchOnly(): Record<number, boolean>
}

export interface OperatorContext {
	filler: PauseControl
	/** `refresh` re-reads every chain now; absent, the snapshot is served as last refreshed. */
	balances: Pick<BalanceProvider, "getSnapshot" | "on" | "off"> & Partial<Pick<BalanceProvider, "refresh">>
	/** The running config; runtime edits (curves, log level) are persisted back into it at configPath. */
	/**
	 * The running config. Typed as the file shape because `persistConfig`
	 * regenerates the TOML from it: a `[simplex.signer]` block the binary parsed
	 * rides along untouched, and dropping it here would erase the operator's
	 * signer from their config file on the next curve edit.
	 */
	config: FillerConfigFile
	/** Drains the filler and exits the process (the UI's graceful Stop). */
	stop(): Promise<void>
	activity: Pick<
		ActivityRecorder,
		"recent" | "on" | "off" | "record" | "recordWalletTx" | "walletTxs" | "fills" | "orderHistory"
	>
	/** Durable operator state, where a pause is kept. */
	state: StateStore
	bids?: Pick<BidStore, "recent" | "stats" | "byCommitments">
	/** The operator's limit orders. Always present: simplex prices from them. */
	limitOrders: Pick<
		LimitOrderController,
		| "list"
		| "get"
		| "withFills"
		| "create"
		| "cancel"
		| "books"
		| "orderbookSnapshot"
		| "orderbookLevelOrders"
		| "profitability"
		| "fillHistory"
	>
	/** Persists an operator pause so it survives a restart. */
	setPaused(paused: boolean): Promise<void>
	/**
	 * Sets the running filler's verbosity. Logging is scoped per filler, so
	 * `configureLogger` alone moves only the process-wide fallback context and
	 * leaves this filler's own output untouched.
	 */
	setLogLevel(level: LogLevel): void
	/**
	 * This launch's log history, as read by the Logs page. Absent when nothing
	 * registered a {@link LogStore} — an embedded filler, or a test — and the log
	 * routes then report the page as unavailable rather than showing an empty feed.
	 */
	logs?: LogTail
	vault?: {
		/** Runs one sweep pass now and reports what it did — and, per vault, why it did nothing. */
		sweepNow(): Promise<VaultSweepResult>
		redeemAll(): Promise<void>
		/** Re-hydrates the shared venue with a new vault set; rejects on bad vaults. */
		reconfigure(vaults: VaultToml[], sweepIntervalMs?: number): Promise<void>
	}
	rebalancing?: { checkTriggers(): Promise<unknown> }
	/** Drops the order allowlist from the running filler; the next order is checked against none. */
	clearAllowlist(): void
	/** Applies rebalancing settings to the running filler; trigger checks read them live. */
	applyRebalancing(rebalancing: FillerTomlConfig["rebalancing"]): void
	/** First RPC URL for a running chain (state machine id) — backs the custom-token verify probe. */
	rpcUrlFor?: (chain: string) => string | undefined
	/**
	 * Hydration-level validation of a prospective vault set (unconfigured chain,
	 * same-asset duplicates, non-vault address) without touching any live venue.
	 */
	vaultPreflight?: (vaults: VaultToml[]) => Promise<void>
	/** Outbound transfer from the filler wallet; vault shares are redeemed to the recipient. */
	send?: (params: { chain: string; token: string; amount: string; to: `0x${string}` }) => Promise<{
		txHash: string
		sponsored: boolean
		redeemed: boolean
	}>
	/** Buys BRIDGE for the filler's Hyperbridge account; absent without a substrate key. */
	bridgeTopUp?: Pick<BridgeTopUp, "sources" | "quote" | "start" | "current" | "reclaim" | "sync">
	/** Remote-access tunnel controls; absent when the binary runs without a data dir for keys (embedded fillers). */
	tunnel?: TunnelControls
	version: string
	startedAt: number
	/** Where runtime config edits are written back. Absent for a config-object filler. */
	configPath?: string
	/** Desktop persistence encrypts every config edit before it reaches disk. */
	writeConfigFile?: (path: string, content: string) => void
	chains: number[]
	/** Delegates the wallet on a running chain so it fills without a restart; rejects while unfunded. */
	enableFills?: (chainId: number) => Promise<void>
	/** Filler accounts, shown permanently on the dashboard for funding. */
	addresses?: { evm: string; substrate?: string }
}

export interface SetupContext {
	/** Default path the wizard writes the config to. */
	configPath: string
	writeConfigFile?: (path: string, content: string) => void
	/** Writes the config and boots the filler; the caller flips the server into operator mode. */
	onSaveAndStart(config: FillerConfigFile, toml: string, path: string): Promise<void>
	/** Stops the init-mode process when onboarding has not started booting the filler. */
	stop?: () => Promise<void>
	/** Test injection for the network-facing validators. */
	deps?: SetupDeps
}

export type StartState = "idle" | "starting" | "running" | "failed"

/** Setup routes that stay open in operator mode: stateless probes with no wizard state. */
const OPERATOR_PROBES = ["/api/setup/validate-token", "/api/setup/validate-rpc", "/api/setup/validate-alchemy-key"]

const LOGS_UNAVAILABLE = "Log capture is not enabled for this filler"

/**
 * Records a log tail will hold for a reader that is behind before it starts
 * dropping the oldest.
 *
 * Counted in records rather than in `res.writableLength`: the replay writes its
 * whole page without yielding, so socket bytes accumulate monotonically through
 * it and a byte threshold fires on a *healthy* reader who was simply never given
 * a chance to drain. Sized above `MAX_LOG_PAGE` so a legitimate replay can never
 * trip it, leaving it to mean what it says — a reader that has stopped reading.
 */
const MAX_LOG_STREAM_QUEUE = 5000

/** The most records one `GET /api/logs` will return, whatever the caller asks for. */
const MAX_LOG_PAGE = 2000

/** `?level=&q=&after=&limit=` for both log routes. Unparseable values fall back rather than 400. */
function logQueryFrom(url: string | undefined): LogQuery {
	const params = new URL(url ?? "/", "http://localhost").searchParams
	const level = params.get("level")
	const q = params.get("q")?.trim()
	const after = Number(params.get("after"))
	const limit = Number(params.get("limit"))
	return {
		level: level && level in LOG_LEVEL_RANK ? (level as LogRecordLevel) : undefined,
		q: q ? q.slice(0, 200) : undefined,
		after: Number.isFinite(after) && after > 0 ? after : undefined,
		limit: Number.isFinite(limit) && limit > 0 ? Math.min(limit, MAX_LOG_PAGE) : MAX_LOG_PAGE,
	}
}

/** Resolves on the response's next drain, or as soon as it can no longer drain. */
function drained(res: ServerResponse): Promise<void> {
	return new Promise((resolve) => {
		const done = () => {
			res.removeListener("drain", done)
			res.removeListener("close", done)
			res.removeListener("error", done)
			resolve()
		}
		res.once("drain", done)
		res.once("close", done)
		res.once("error", done)
	})
}

const UI_NOT_BUILT_HTML = `<!doctype html><meta charset="utf-8"><title>simplex</title>
<body style="font-family:system-ui;margin:4rem auto;max-width:32rem">
<h1>UI not built</h1><p>The simplex web UI is missing from this build.
Run <code>pnpm ui:build</code> (or a full <code>pnpm build</code>) and restart.</p>
<p>The JSON API under <code>/api</code> is unaffected.</p></body>`

/**
 * `sun_path` in `sockaddr_un` is a fixed-size field: 108 bytes on Linux, 104 on
 * macOS and the BSDs, terminating NUL included. Past it bind(2) fails with a
 * message naming neither the limit nor the offending path.
 *
 * It bites in practice rather than in theory: a desktop application's natural
 * home for such a file is its user-data directory, which on macOS is already
 * `~/Library/Application Support/<app>/` before a filename is added.
 */
const SUN_PATH_MAX_BYTES = process.platform === "darwin" ? 103 : 107

/** The file in the data directory that holds the secret a server on a socket proves itself with. */
const UI_SOCKET_KEY_FILENAME = "ui-socket.key"

/** Signed ahead of the caller's nonce, so a proof is good for nothing but this question. */
const UI_SOCKET_PROOF_CONTEXT = "simplex-ui-socket-proof:"

/** What a nonce may be: long enough not to repeat, bounded so that signing one costs nothing. */
const UI_SOCKET_NONCE = /^[A-Za-z0-9_-]{16,128}$/

/** What the `requestId` of a limit-order create may be: a name the client makes up for one submission. */
const CREATE_REQUEST_ID = /^[A-Za-z0-9_-]{8,64}$/

/** How long a create that named itself is remembered once it has been answered. */
const CREATE_MEMORY_MS = 10 * 60 * 1000

/** One limit-order create that named itself with a `requestId`. */
interface RememberedCreate {
	/** What the create came to, shared with every repeat. Pending while it is being handled. */
	outcome: Promise<PostedLimitOrder>
	/** When it was answered. Unset while it is being handled. */
	answeredAt?: number
}

/** `value` as JSON with each object's keys in order, so the same content reads the same however it was written. */
function canonicalJson(value: unknown): string {
	return JSON.stringify(value, (_key, inner: unknown) =>
		inner !== null && typeof inner === "object" && !Array.isArray(inner)
			? Object.fromEntries(Object.entries(inner).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
			: inner,
	)
}

/**
 * Windows names a pipe `\\.\pipe\name`, which is not a filesystem path.
 *
 * Gated on the platform as well as the shape: on Linux such a string is just an
 * oddly-named file, and treating it as a pipe there would skip the path
 * resolution and the cleanup that every other path gets.
 */
function isWindowsPipe(path: string): boolean {
	return process.platform === "win32" && /^\\\\[.?]\\pipe\\/i.test(path)
}

/** Names what is sitting at a socket path, for an error the operator can act on. */
function describeEntry(entry: Stats): string {
	if (entry.isSymbolicLink()) return "a symbolic link"
	if (entry.isDirectory()) return "a directory"
	if (entry.isFIFO()) return "a FIFO"
	if (entry.isFile()) return "a regular file"
	return "not a socket"
}

/**
 * Refuses an over-long socket path up front, with the limit and a way out,
 * rather than letting bind(2) produce an opaque failure.
 *
 * Refusing beats silently relocating to a shorter path: the caller uses this
 * path to find the daemon again, so moving it would trade a clear error at
 * startup for a daemon nothing can attach to.
 */
function assertSocketPathFits(path: string): void {
	// A Windows pipe is not a sockaddr_un; its own cap is the 256-character pipe
	// name, which no plausible path approaches.
	if (process.platform === "win32") return
	// Bytes, not characters: a non-ASCII path spends more of the field than it looks.
	const bytes = Buffer.byteLength(path)
	if (bytes <= SUN_PATH_MAX_BYTES) return
	throw new Error(
		`UI socket path is ${bytes} bytes, over this platform's ${SUN_PATH_MAX_BYTES}-byte limit for a Unix socket: ${path}. ` +
			`Use a shorter path in a directory only this user can write — on Linux $XDG_RUNTIME_DIR ` +
			`(${process.env.XDG_RUNTIME_DIR ?? "/run/user/<uid>"}) is both short and already private. ` +
			`Avoid a shared directory such as ${tmpdir()}: anything that can create names there can take this address first.`,
	)
}

/**
 * Loopback HTTP server embedded in the simplex process. Serves the bundled SPA
 * and a JSON API in one of two modes: `init` (setup wizard endpoints, before a
 * config exists) or `operator` (status/pause/balances, limit orders and the
 * other runtime controls). Unauthenticated: binding is the boundary —
 * init mode refuses non-loopback hosts outright.
 */
export class UiServer {
	private server: Server
	private logger = getLogger("ui")
	/**
	 * For the lines the log level must not hide: what a paired device asked for,
	 * and a change of the level itself. A device can change the level like any
	 * other setting, and these are the lines that say what was done from a phone
	 * its owner no longer holds.
	 */
	private audit = getAuditLogger("ui")
	private mode: UiMode
	private operator?: OperatorContext
	private setup?: SetupContext
	private uiDistDir?: string
	private startState: StartState = "idle"
	private startError?: string
	/** Keeps the listener recognizable while the filler drains during graceful shutdown. */
	private stopping = false
	private sseClients = new Set<ServerResponse>()
	/** Open log tails, each mapped to the unsubscribe that detaches it from the buffer. */
	private logClients = new Map<ServerResponse, () => void>()
	private activityListener?: (event: ActivityEvent) => void
	private boundLoopback = true
	/** How connections this server accepted arrived; stamped onto each socket. */
	private listenProvenance: Provenance = "tcp"
	/** Set while a Unix socket is bound, so shutdown can take the path back down with it. */
	private socketPath?: string
	/**
	 * Limit-order creates that carried a `requestId`, by that id and a digest of
	 * their order fields: the ones being handled and the ones that stored an
	 * order. In memory only, so a restart forgets them.
	 */
	private readonly creates = new Map<string, RememberedCreate>()
	/** Where a server started on a socket keeps the secret it proves itself with; absent, it writes none. */
	private readonly dataDir?: string
	/** This run's secret and the file it was written to, from just before the socket is bound until it is taken down. */
	private socketKey?: { secret: Buffer; path: string }
	private deps: Required<SetupDeps>
	/**
	 * Chain ids aligned with `config.chains` rows. The TOML records no chain id
	 * — boot derives it from each row's RPC — so the running set supplies the
	 * mapping until the operator edits the chain list, after which the edited
	 * ids stand in (the file is authoritative again on the next boot).
	 */
	private configuredChainIds?: number[]
	private readonly version: string
	/** Whether the config file is saved encrypted. The setup wizard tells the operator which it is. */
	readonly configEncrypted: boolean

	constructor(opts: {
		mode: UiMode
		configEncrypted?: boolean
		uiDistDir?: string
		setup?: SetupContext
		operator?: OperatorContext
		/** Binary version, required by setup mode before an operator context exists. */
		version?: string
		/**
		 * The filler's data directory. Given, a server started on a socket writes a
		 * fresh secret to `ui-socket.key` there and answers `/health?nonce=` with a
		 * proof of it, which is how an application attaching to the socket tells this
		 * process from another one answering on the same path.
		 */
		dataDir?: string
		/** Test injection for the operator-mode network probes (chain editor, token verify). */
		deps?: SetupDeps
	}) {
		this.mode = opts.mode
		this.configEncrypted = opts.configEncrypted === true
		this.dataDir = opts.dataDir
		this.operator = opts.operator
		this.setup = opts.setup
		this.uiDistDir = opts.uiDistDir
		this.version = opts.version ?? opts.operator?.version ?? "unknown"
		this.deps = resolveSetupDeps(opts.deps)
		if (this.mode === "operator") this.startState = "running"
		if (this.operator) this.subscribeActivity()
		this.server = createServer((req, res) => {
			this.handle(req, res).catch((err) => {
				this.logger.error({ err }, "Unhandled UI request error")
				if (!res.headersSent) {
					sendJson(res, 500, { error: "Internal server error" })
				}
			})
		})
		// Prepended so the stamp lands before http's own connection listener attaches
		// a parser, which makes `provenanceOf(req.socket)` total by the time `handle`
		// runs. `accept()` stamps its channels first and `markProvenance` keeps the
		// first stamp, so an injected connection is never relabelled as a listened-for
		// one. Tagging the socket, rather than reading what the server happens to be
		// listening on, is what keeps the rules right for a server serving both.
		this.server.prependListener("connection", (socket) => markProvenance(socket, this.listenProvenance))
	}

	/**
	 * Serves one connection handed over by the remote-access tunnel. It never
	 * touches the network: the device's SSH channel becomes this server's socket
	 * directly, which is also what lets `handle` tell the two apart.
	 */
	accept(socket: Duplex): boolean {
		if (!this.server.listening) return false
		// The tunnel is the only caller, and this is the one place that holds
		// regardless of how the channel was built — so the tunnel provenance is
		// settled here, ahead of the listener stamp the emit below would otherwise
		// apply.
		markProvenance(socket, "tunnel")
		this.server.emit("connection", socket)
		return true
	}

	/** Resolves with the bound port once listening (pass port 0 for an ephemeral port). */
	start(port: number, host?: string): Promise<number>
	/** Resolves once listening; the bound port for a TCP target, 0 for a Unix socket. */
	start(target: ListenTarget): Promise<number>
	async start(target: number | ListenTarget, host = "127.0.0.1"): Promise<number> {
		if (typeof target === "number") return this.listenOnPort(target, host)
		if ("socketPath" in target) return this.listenOnSocket(target.socketPath)
		return this.listenOnPort(target.port, target.host ?? host)
	}

	/**
	 * Binds a Unix domain socket (a named pipe on Windows) rather than a port.
	 * Node's `listen(path)` speaks HTTP over one natively, so the route table,
	 * the handlers and the SSE stream are the same code either way.
	 *
	 * Resolves 0: there is no port to report. A listening TCP server never reports
	 * 0 either, so the two are not confusable.
	 */
	private async listenOnSocket(socketPath: string): Promise<number> {
		// A named pipe name is not a filesystem path; resolving one would mangle it.
		const path = isWindowsPipe(socketPath) ? socketPath : resolvePath(socketPath)
		assertSocketPathFits(path)
		// Refused rather than attempted: `listen` throws ERR_SERVER_ALREADY_LISTEN here,
		// and the provenance set below decides whether the DNS-rebinding check runs.
		// Setting it for a bind that cannot happen would relabel a live TCP listener's
		// connections as socket-arrived and switch that check off for them.
		if (this.server.listening) {
			throw new Error("This UI server is already listening; build a second UiServer for a second address")
		}
		await this.clearStaleSocket(path)
		// After the check above, so a start that finds another instance serving here
		// leaves that instance's key alone, and before the bind, so the file is in
		// place by the time anything can connect.
		const earlierKey = this.writeSocketKey()
		try {
			await new Promise<void>((resolve, reject) => {
				this.server.once("error", reject)
				this.listenPrivate(path, () => {
					// Assigned here, not before the bind: these describe how requests on this
					// server are judged, so they must describe a listener that came up. The
					// callback runs before the loop can deliver a connection, so nothing is
					// ever served under the previous values.
					//
					// A socket file is reachable by strictly fewer callers than loopback is, so
					// the loopback branch of the host rule is the right default for anything
					// that consults it — though `handle` skips that check outright here.
					this.boundLoopback = true
					this.listenProvenance = "unix"
					resolve()
				})
			})
		} catch (err) {
			// The address was not this server's to take. A named pipe is only found to
			// be held here, by the bind, and its holder wrote the key that was in the
			// file, so the file goes back to what it held.
			this.removeSocketKey(earlierKey)
			throw err
		}
		this.socketPath = path
		try {
			this.assertSocketIsPrivate(path)
		} catch (err) {
			// Never keep serving a fund-moving API on a socket we cannot prove is
			// owner-only. The bind succeeded, so it has to be taken back down.
			this.server.close()
			this.unlinkSocket()
			throw err
		}
		this.logger.info({ bind: path }, `Simplex UI available on the socket at ${path}`)
		return 0
	}

	/**
	 * Binds the socket with a umask that makes it `0600` at creation.
	 *
	 * It cannot be narrowed after the fact instead. libuv creates the file with
	 * `0777 & ~umask` — 0775 under the common `umask 002` — and Linux checks that
	 * mode at connect(2) and never again, so a local user who connects in the gap
	 * before a follow-up chmod keeps a fully privileged, unauthenticated session for
	 * the life of the daemon: tightening the mode does not revoke a connection that
	 * already exists. The gap is around a millisecond, which a connect loop wins
	 * reliably. The mode has to be right before the socket is reachable at all.
	 *
	 * `process.umask` is process-wide, which is why this wraps only the synchronous
	 * `listen` call: libuv binds inside it, and no other JavaScript in this process
	 * can run in between. It throws on a worker thread, hence the guard.
	 */
	private listenPrivate(path: string, onListening: () => void): void {
		if (process.platform === "win32" || isWindowsPipe(path)) {
			// A named pipe carries no file mode; see docs/ai/Decisions.md.
			this.server.listen(path, onListening)
			return
		}
		let previous: number | undefined
		try {
			previous = process.umask(0o177)
		} catch {
			previous = undefined
		}
		try {
			this.server.listen(path, onListening)
		} finally {
			if (previous !== undefined) process.umask(previous)
		}
	}

	/**
	 * Proves the socket is owner-only, and refuses to serve when it is not.
	 *
	 * `listenPrivate` has already made it `0600`; this is purely the post-condition.
	 * It asserts rather than repairs on purpose: a chmod here would "fix" the mode
	 * only after the socket had been reachable at the wrong one, which is precisely
	 * the window `listenPrivate` exists to close — so a repair would hide the very
	 * regression this checks for, while leaving the vulnerability in place.
	 *
	 * `lstat`, not `stat`, so a symlink swapped in at the path is rejected rather
	 * than followed.
	 *
	 * Fails closed deliberately. This mode is the entire access control for the
	 * socket listen mode, and an earlier version logged a warning and kept serving.
	 */
	private assertSocketIsPrivate(path: string): void {
		if (process.platform === "win32" || isWindowsPipe(path)) return
		const entry = lstatSync(path)
		if (!entry.isSocket()) {
			throw new Error(`${path} is ${describeEntry(entry)}, not the socket just bound — refusing to serve`)
		}
		const mode = entry.mode & 0o777
		if (mode !== 0o600) {
			throw new Error(
				`${path} was created mode 0${mode.toString(8)} rather than 0600, so other users could reach the UI. ` +
					"A default ACL on the containing directory is the usual cause; use a directory without one.",
			)
		}
	}

	/**
	 * Clears a socket file left behind by a run that was killed before it could
	 * remove its own; without this a `SIGKILL`ed predecessor makes every later
	 * start fail with EADDRINUSE.
	 *
	 * Existence proves nothing — a live socket has a file too — so the test is to
	 * dial it. `ECONNREFUSED` means the file outlived its listener and is a corpse.
	 * Anything that answers belongs to a running instance, and taking its path
	 * would silently steal its clients, so that is an error instead. That doubles
	 * as the single-instance lock an embedding application wants.
	 *
	 * Windows needs none of it: a named pipe is refcounted by its handles and
	 * vanishes with the process that made it, so nothing stale can exist and the
	 * existence check below returns first.
	 */
	private async clearStaleSocket(path: string): Promise<void> {
		// `lstat`, not `existsSync`: existsSync follows symlinks, so a dangling one
		// reads as absent, nothing is cleaned up, and the bind then fails EADDRINUSE.
		const entry = lstatSync(path, { throwIfNoEntry: false })
		if (!entry) return
		// The type test comes before the probe, not after: connect(2) answers
		// ECONNREFUSED for a regular file, a FIFO and a directory exactly as it does
		// for an orphaned socket, so probing alone would read an operator's file as a
		// corpse and delete it. Only a socket is ever a candidate for removal.
		if (!entry.isSocket()) {
			throw new Error(`${path} already exists and is ${describeEntry(entry)}; refusing to remove it`)
		}
		const code = await new Promise<string | undefined>((resolve) => {
			const probe = connect(path)
			const settle = (result: string | undefined) => {
				probe.destroy()
				resolve(result)
			}
			probe.once("connect", () => settle(undefined))
			probe.once("error", (err) => settle((err as NodeJS.ErrnoException).code ?? "UNKNOWN"))
		})
		// Vanished between the check and the dial: nothing to clear.
		if (code === "ENOENT") return
		if (code === undefined) {
			throw new Error(`Another simplex is already serving its UI on ${path}`)
		}
		if (code !== "ECONNREFUSED") {
			// EACCES on somebody else's socket, say. Not ours to delete.
			throw new Error(
				`Cannot tell whether ${path} is in use (${code}); remove it by hand if no simplex is running`,
			)
		}
		try {
			unlinkSync(path)
			this.logger.warn({ path }, "Removed a stale UI socket left behind by a previous run")
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err
		}
	}

	private listenOnPort(port: number, host: string): Promise<number> {
		if (this.mode === "init" && !isLoopbackHost(host)) {
			// Outside a container the host's interfaces are the real ones, and the wizard
			// collects private keys — the bind is refused. Inside one, see isContainerized().
			if (!isContainerized()) {
				return Promise.reject(
					new Error(`The setup wizard carries secrets and only binds loopback addresses, not ${host}`),
				)
			}
			this.logger.warn(
				{ host },
				"Setup wizard bound a non-loopback address inside a container — it collects private keys, so publish its port to 127.0.0.1 only",
			)
		}
		if (this.mode === "operator" && !isLoopbackHost(host)) {
			this.logger.warn(
				{ host },
				"UI server binding a non-loopback address — it is unauthenticated, make sure the network is trusted",
			)
		}
		return new Promise((resolve, reject) => {
			this.server.once("error", reject)
			this.server.listen(port, host, () => {
				// Set once the listener is actually up: these say how this server judges
				// requests, so they must never describe a bind that did not happen.
				this.boundLoopback = isLoopbackHost(host)
				this.listenProvenance = "tcp"
				const address = this.server.address()
				const boundPort = typeof address === "object" && address !== null ? address.port : port
				this.logger.info(
					{ bind: `${host}:${boundPort}` },
					`Simplex UI available at http://${host}:${boundPort}/`,
				)
				resolve(boundPort)
			})
		})
	}

	stop(): void {
		if (this.activityListener && this.operator) {
			this.operator.activity.off("event", this.activityListener)
			this.activityListener = undefined
		}
		for (const client of this.sseClients) client.end()
		this.sseClients.clear()
		for (const [client, unsubscribe] of this.logClients) {
			unsubscribe()
			client.end()
		}
		this.logClients.clear()
		this.server.close()
		this.unlinkSocket()
	}

	/** Marks graceful shutdown without releasing the socket-based process lock. */
	beginStopping(): void {
		this.stopping = true
	}

	isStopping(): boolean {
		return this.stopping
	}

	/**
	 * Removes the socket file on the way out, so the next run has nothing to
	 * recover. `server.close()` unlinks too, but only once it has drained every
	 * connection; doing it here frees the path the moment we stop serving and
	 * covers a close that never completes. The key written for the socket goes
	 * with it.
	 */
	private unlinkSocket(): void {
		this.removeSocketKey()
		const path = this.socketPath
		if (!path) return
		this.socketPath = undefined
		if (isWindowsPipe(path)) return
		try {
			unlinkSync(path)
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
				this.logger.debug({ err, path }, "Could not remove the UI socket")
			}
		}
	}

	/**
	 * Writes this run's secret to `ui-socket.key` in the data directory, and
	 * returns what the file held before.
	 *
	 * A socket path is an address: whatever binds it first answers on it. An
	 * application that attaches to the path (the desktop app) reads the secret
	 * from the data directory and asks `/health` for a proof of it, which only the
	 * process that wrote the file can give. The file is owner-only and renamed
	 * into place, so a reader never sees part of one, and a start that cannot
	 * write it fails rather than serve a socket nobody can check.
	 */
	private writeSocketKey(): string | undefined {
		if (!this.dataDir) return undefined
		const secret = randomBytes(32)
		const path = join(this.dataDir, UI_SOCKET_KEY_FILENAME)
		let earlier: string | undefined
		try {
			mkdirSync(this.dataDir, { recursive: true })
			earlier = readFileSync(path, "utf8")
		} catch {
			// No earlier file, or none that can be read: there is nothing to put back.
		}
		try {
			writeConfigFileAtomic(path, `${secret.toString("hex")}\n`)
		} catch (err) {
			throw new Error(`Could not write the UI socket key to ${path}: ${err instanceof Error ? err.message : err}`)
		}
		this.socketKey = { secret, path }
		return earlier
	}

	/**
	 * Takes the key file down with the socket it spoke for, or puts back what it
	 * held before when the socket never came up. Best effort, and only while the
	 * file still holds this run's secret: a run started after this one stopped
	 * listening has written its own there, and that one stays.
	 */
	private removeSocketKey(earlier?: string): void {
		const key = this.socketKey
		if (!key) return
		this.socketKey = undefined
		try {
			if (readFileSync(key.path, "utf8").trim() !== key.secret.toString("hex")) return
			if (earlier === undefined) unlinkSync(key.path)
			else writeConfigFileAtomic(key.path, earlier)
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
				this.logger.debug({ err, path: key.path }, "Could not remove the UI socket key")
			}
		}
	}

	/**
	 * `{ proof }` for a `GET /health?nonce=` asked on the socket, and nothing for
	 * any other request, so every other answer is unchanged.
	 *
	 * The proof is an HMAC-SHA256 of the caller's nonce under the secret in the
	 * data directory. It shows the answer comes from the process that wrote that
	 * file without putting the secret on a socket some other process may be
	 * answering. Only on the socket: a port and a paired device have no key file
	 * to check it against.
	 */
	private socketProof(req: IncomingMessage, provenance: Provenance | undefined): { proof?: string } {
		if (provenance !== "unix" || !this.socketKey || req.method !== "GET") return {}
		const nonce = new URL(req.url ?? "/", "http://localhost").searchParams.get("nonce")
		if (nonce === null || !UI_SOCKET_NONCE.test(nonce)) return {}
		const proof = createHmac("sha256", this.socketKey.secret)
			.update(`${UI_SOCKET_PROOF_CONTEXT}${nonce}`, "utf8")
			.digest("hex")
		return { proof }
	}

	/** Flips a live init-mode server into operator mode; the listener keeps running. */
	enterOperatorMode(ctx: OperatorContext): void {
		this.operator = ctx
		this.mode = "operator"
		this.startState = "running"
		this.startError = undefined
		this.subscribeActivity()
		this.logger.info("Setup complete — UI now in operator mode")
	}

	/** Re-broadcasts activity rows to every open SSE connection. */
	private subscribeActivity(): void {
		if (this.activityListener || !this.operator) return
		this.activityListener = (event: ActivityEvent) => {
			const frame = `data: ${JSON.stringify(event)}\n\n`
			for (const client of this.sseClients) {
				client.write(frame)
			}
		}
		this.operator.activity.on("event", this.activityListener)
	}

	/** Reported by /api/setup/start-status while save-and-start boots the filler. */
	setStartState(state: StartState, error?: string): void {
		this.startState = state
		this.startError = error
	}

	getMode(): UiMode {
		return this.mode
	}

	getStartState(): StartState {
		return this.startState
	}

	private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
		const path = (req.url ?? "/").split("?")[0]
		const method = req.method ?? "GET"

		// Framing defense: the API is unauthenticated by design — the bind is the
		// boundary — so a page that frames this UI never needs to read or script
		// it. It only needs the operator to tap through an invisible overlay: the
		// click lands in the real UI, same-origin, with its own X-Simplex-UI header.
		// That reaches pause and vault sweep/redeem, which are one
		// click each. `frame-ancestors` is the directive browsers honour today;
		// X-Frame-Options is the fallback for older WebViews that ignore CSP.
		// Set here, before anything can return, so 403s carry it too — and via
		// setHeader so every writeHead downstream merges rather than drops it.
		res.setHeader("Content-Security-Policy", "frame-ancestors 'none'")
		res.setHeader("X-Frame-Options", "DENY")

		const provenance = provenanceOf(req.socket)

		// A paired device acts with the operator's privileges from somewhere else, so
		// each change it asks for is logged against it: which device, which route and
		// how it was answered. Never the body or a header, which carry keys and
		// recipients. Registered ahead of the guards so a refused request is logged
		// too, and on `close`, which fires once whether the answer went out or the
		// channel dropped first (there is no status then). Written whatever the log
		// level is: the level is one of the things a device can change.
		if (provenance === "tunnel" && method !== "GET" && method !== "HEAD") {
			const device = deviceOf(req.socket)
			res.once("close", () => {
				this.audit.info(
					{ device, method, path, status: res.headersSent ? res.statusCode : undefined },
					"Change requested from a paired device",
				)
			})
		}

		// DNS-rebinding defense: an attacker page resolving its own domain to
		// this address becomes same-origin and could drive every endpoint,
		// including /api/send. A rebound origin always carries its DNS name in
		// Host, so only IP-literal/localhost Hosts are served.
		//
		// Skipped, not relaxed, for a connection that arrived on a Unix socket:
		// there is no name to rebind onto one and no browser that can open one, so
		// the check defends nothing there — while an HTTP client over a socket puts
		// whatever it likes in Host (node:http sends "localhost", others send the
		// URL's authority), which would make an arbitrary base URL a 403.
		if (provenance !== "unix" && !hostHeaderAllowed(req.headers.host, this.boundLoopback)) {
			return sendJson(res, 403, { error: "Host header is not allowed" })
		}

		// Cross-site defense: a page on another site cannot read this API's answers,
		// since no CORS headers are ever emitted, but a GET it makes the browser send
		// still runs here, and some start work: a balance refresh, a trigger check.
		// A browser says where a request comes from in Sec-Fetch-Site, so on the API
		// anything other than this UI's own pages (`same-origin`) or the address bar
		// (`none`) is refused. A client that sends no such header (an app, curl, the
		// desktop shell) is unaffected.
		//
		// Only the API: static paths and /health stay open, or a link to the
		// dashboard from another site would be refused. And not on a Unix socket,
		// which no browser can open.
		const fetchSite = req.headers["sec-fetch-site"]
		if (
			provenance !== "unix" &&
			path.startsWith("/api/") &&
			fetchSite !== undefined &&
			fetchSite !== "same-origin" &&
			fetchSite !== "none"
		) {
			return sendJson(res, 403, { error: "Cross-site requests are not allowed" })
		}

		// CSRF hygiene: a cross-origin page can't set this header without a
		// preflight, and no CORS headers are ever emitted.
		if (method !== "GET" && method !== "HEAD" && req.headers["x-simplex-ui"] !== "1") {
			return sendJson(res, 403, { error: "Missing X-Simplex-UI header" })
		}

		// A device on the tunnel reaches this server with exactly the operator's
		// privileges, so remote access cannot be managed from there: pairing a
		// second key would otherwise survive revoking the first, and repointing
		// the relay would move the tunnel to one the holder runs.
		if (path.startsWith("/api/tunnel") && method !== "GET" && method !== "HEAD" && isTunnelled(req.socket)) {
			return sendJson(res, 403, {
				error: "Remote access can only be changed from the machine running Simplex",
			})
		}

		if (path === "/health") {
			const status = this.stopping ? "stopping" : this.startState === "starting" ? "starting" : "ok"
			return sendJson(res, 200, {
				status,
				mode: this.mode,
				pid: process.pid,
				...(this.configEncrypted ? { configEncrypted: true } : {}),
				// The web UI reads this before it sends any error report.
				...(errorReportingDisabled(process.env[ERROR_REPORTING_ENV]) ? { errorReporting: false } : {}),
				...this.socketProof(req, provenance),
			})
		}

		if (path === "/api/status") {
			return this.handleStatus(res)
		}

		if (path === "/api/setup/start-status") {
			return sendJson(res, 200, { state: this.startState, error: this.startError })
		}

		if (path.startsWith("/api/setup/")) {
			// Stateless probes, also needed by the operator forms (custom-token
			// verify, chain editor) — the only setup routes usable after boot.
			if (OPERATOR_PROBES.includes(path) && this.mode === "operator") {
				if (method !== "POST") return sendJson(res, 405, { error: "Method not allowed" })
				try {
					const body = JSON.parse(await readBody(req)) as Record<string, unknown>
					if (path === "/api/setup/validate-rpc")
						return sendJson(res, 200, await validateRpc(body, this.deps))
					if (path === "/api/setup/validate-alchemy-key") {
						return sendJson(res, 200, await validateAlchemyKey(body, this.deps))
					}
					// The operator form sends a chain key, not an RPC URL — the
					// running config's endpoint for that chain backs the probe.
					if (!body.rpcUrl && typeof body.chain === "string") {
						body.rpcUrl = this.operator!.rpcUrlFor?.(body.chain)
					}
					return sendJson(res, 200, await validateToken(body))
				} catch (err) {
					return sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) })
				}
			}
			if (this.mode !== "init" || !this.setup) {
				return sendJson(res, 410, { error: "Setup already completed" })
			}
			return handleSetupRequest(this, this.setup, req, res, path, method)
		}

		if (path === "/api/limit-orders") {
			if (this.mode !== "operator") return sendJson(res, 409, { error: "Filler is not running" })
			if (method === "GET") {
				const params = new URL(req.url ?? "/", "http://localhost").searchParams
				return this.handleLimitOrders(res, () =>
					this.operator!.limitOrders.list({
						status: (params.get("status") as LimitOrderFilter["status"]) ?? undefined,
						fillChain: params.get("chain") ?? undefined,
						book: params.get("book") ?? undefined,
					}).then((orders) => ({ orders })),
				)
			}
			if (method === "POST") return this.handleLimitOrderCreate(req, res)
			return sendJson(res, 405, { error: "Method not allowed" })
		}

		// Ahead of the by-id route below, which would otherwise read "books" as an order id.
		if (path === "/api/orderbook/books") {
			if (this.mode !== "operator") return sendJson(res, 409, { error: "Filler is not running" })
			if (method !== "GET") return sendJson(res, 405, { error: "Method not allowed" })
			return this.handleLimitOrders(res, () => this.operator!.limitOrders.books())
		}

		if (path === "/api/analytics/profitability") {
			if (this.mode !== "operator") return sendJson(res, 409, { error: "Filler is not running" })
			if (method !== "GET") return sendJson(res, 405, { error: "Method not allowed" })
			const params = new URL(req.url ?? "/", "http://localhost").searchParams
			const period = params.get("period") ?? "7d"
			if (!isProfitPeriod(period)) return sendJson(res, 400, { error: "period must be 7d, 30d, 12w, 12m or all" })
			// What `getTimezoneOffset` gives on the viewer's clock, so a day is theirs. No zone is
			// further than fourteen hours from UTC.
			const tz = Number(params.get("tz") ?? 0)
			if (!Number.isInteger(tz) || Math.abs(tz) > 14 * 60) {
				return sendJson(res, 400, { error: "tz must be a whole number of minutes" })
			}
			return this.handleLimitOrders(res, () => this.operator!.limitOrders.profitability(period, tz))
		}

		if (path === "/api/orderbook/snapshot") {
			if (this.mode !== "operator") return sendJson(res, 409, { error: "Filler is not running" })
			if (method !== "GET") return sendJson(res, 405, { error: "Method not allowed" })
			const params = new URL(req.url ?? "/", "http://localhost").searchParams
			const book = params.get("book")?.trim()
			if (!book) return sendJson(res, 400, { error: "A book is required" })
			return this.handleLimitOrders(res, () =>
				this.operator!.limitOrders.orderbookSnapshot(book, {
					sourceChain: params.get("sourceChain") || undefined,
					fillChain: params.get("fillChain") || undefined,
				}),
			)
		}

		if (path === "/api/orderbook/level-orders") {
			if (this.mode !== "operator") return sendJson(res, 409, { error: "Filler is not running" })
			if (method !== "GET") return sendJson(res, 405, { error: "Method not allowed" })
			const params = new URL(req.url ?? "/", "http://localhost").searchParams
			const book = params.get("book")?.trim()
			const side = params.get("side")
			const fillChain = params.get("fillChain")?.trim()
			const priceBucket = params.get("priceBucket")?.trim()
			if (!book) return sendJson(res, 400, { error: "A book is required" })
			if (side !== "BID" && side !== "ASK") return sendJson(res, 400, { error: "side must be BID or ASK" })
			if (!fillChain) return sendJson(res, 400, { error: "A fill chain is required" })
			if (!priceBucket || !/^\d+$/.test(priceBucket))
				return sendJson(res, 400, { error: "priceBucket must be an integer" })
			return this.handleLimitOrders(res, () =>
				this.operator!.limitOrders.orderbookLevelOrders(book, {
					side,
					fillChain,
					priceBucket,
					sourceChain: params.get("sourceChain") || undefined,
				}),
			)
		}

		const limitOrderMatch = path.match(/^\/api\/limit-orders\/([\w-]+)$/)
		if (limitOrderMatch) {
			if (this.mode !== "operator") return sendJson(res, 409, { error: "Filler is not running" })
			const id = limitOrderMatch[1]
			if (method === "GET") {
				// The order and the bids that drew on it: a `remaining` that shrank is
				// only explicable alongside the fills that took the difference.
				return this.handleLimitOrders(res, () => this.operator!.limitOrders.withFills(id))
			}
			if (method === "DELETE") {
				return this.handleLimitOrders(res, () => this.operator!.limitOrders.cancel(id))
			}
			return sendJson(res, 405, { error: "Method not allowed" })
		}

		if (path === "/api/pause" || path === "/api/resume") {
			if (this.mode !== "operator") return sendJson(res, 409, { error: "Filler is not running" })
			if (method !== "POST") return sendJson(res, 405, { error: "Method not allowed" })
			const pause = path === "/api/pause"
			if (pause) this.operator!.filler.pause()
			else this.operator!.filler.resume()
			await this.operator!.setPaused(pause)
			return sendJson(res, 200, { paused: this.operator!.filler.isPaused() })
		}

		if (path === "/api/balances") {
			if (this.mode !== "operator") return sendJson(res, 409, { error: "Filler is not running" })
			if (method !== "GET") return sendJson(res, 405, { error: "Method not allowed" })
			// `?refresh=1` re-reads every chain first, for a page waiting on a deposit to land.
			const refresh = new URL(req.url ?? "/", "http://localhost").searchParams.get("refresh") === "1"
			const balances = this.operator!.balances
			if (refresh && balances.refresh) return sendJson(res, 200, await balances.refresh())
			return sendJson(res, 200, balances.getSnapshot())
		}

		if (path === "/api/activity/orders") {
			if (this.mode !== "operator") return sendJson(res, 409, { error: "Filler is not running" })
			if (method !== "GET") return sendJson(res, 405, { error: "Method not allowed" })
			const params = new URL(req.url ?? "/", "http://localhost").searchParams
			const limit = Number(params.get("limit") ?? 100)
			const before = params.get("before") ? Number(params.get("before")) : undefined
			return sendJson(res, 200, { events: await this.operator!.activity.recent(limit, before) })
		}

		if (path === "/api/activity/history") {
			if (this.mode !== "operator") return sendJson(res, 409, { error: "Filler is not running" })
			if (method !== "GET") return sendJson(res, 405, { error: "Method not allowed" })
			const params = new URL(req.url ?? "/", "http://localhost").searchParams
			const page = Math.max(1, Number(params.get("page") ?? 1) || 1)
			const pageSize = Math.min(Math.max(Number(params.get("pageSize") ?? 20) || 20, 1), 100)
			const activity = this.operator!.activity
			const [history, newest, settled] = await Promise.all([
				activity.orderHistory(page, pageSize),
				activity.recent(100),
				this.operator!.limitOrders.fillHistory(),
			])
			const commitments = history.orders.map((order) => order.orderId)
			const bids = this.operator!.bids ? await this.operator!.bids.byCommitments(commitments) : []
			const bidsByOrder = new Map<string, typeof bids>()
			for (const bid of bids) {
				const list = bidsByOrder.get(bid.commitment) ?? []
				list.push(bid)
				bidsByOrder.set(bid.commitment, list)
			}
			const dto: OrderHistoryDto = {
				page: history.page,
				pageSize: history.pageSize,
				total: history.total,
				network: runningNetwork(this.operator!.chains),
				orders: history.orders.map((order) => ({
					...order,
					bids: bidsByOrder.get(order.orderId) ?? [],
					filled: filledTotal(order.events, settled),
				})),
				other: newest.filter((event) => event.orderId === null),
			}
			return sendJson(res, 200, dto)
		}

		if (path === "/api/wallet/history") {
			if (this.mode !== "operator") return sendJson(res, 409, { error: "Filler is not running" })
			if (method !== "GET") return sendJson(res, 405, { error: "Method not allowed" })
			const params = new URL(req.url ?? "/", "http://localhost").searchParams
			const limit = Math.min(Math.max(Number(params.get("limit") ?? 100), 1), 500)
			const activity = this.operator!.activity
			const [walletTxs, fillTxs, settled] = await Promise.all([
				activity.walletTxs(limit),
				activity.fills(limit),
				this.operator!.limitOrders.fillHistory(),
			])
			const fillLegs = fillLedger(fillTxs, settled)
			const chainRegistry = new ChainConfigService({})
			const vaultLabel = (chainId: number | null, address: string | null): string | null => {
				if (chainId === null || !address) return null
				const known = chainRegistry.getKnownVaults(formatChainKey(chainId))
				return known.find((vault) => vault.address.toLowerCase() === address.toLowerCase())?.label ?? null
			}
			// Share tokens are named after their underlying (stataUSDC, ycNGN): the logo
			// comes from the underlying's symbol, and the vault badge says it is a share.
			const legOf = (
				symbol: string | null | undefined,
				amount: string | null | undefined,
				vault: boolean,
			): LedgerLeg | null =>
				symbol && amount
					? { symbol, amount, decimals: null, icon: vault ? underlyingOf(symbol) : symbol, vault }
					: null
			const txs: WalletTxDto[] = [
				...walletTxs.map(({ tokenIn, amountIn, ...tx }) => {
					const vaultTx = tx.kind === "sweep" || tx.kind === "redeem"
					return {
						...tx,
						id: `wallet-${tx.id}`,
						orderId: null,
						label: vaultTx ? vaultLabel(tx.chainId, tx.to) : null,
						in: legOf(tokenIn, amountIn, tx.kind === "sweep"),
						out: legOf(tx.token, tx.amount, tx.kind === "redeem"),
					}
				}),
				// What each fill moved, not the size of its order: a fill that settled part of
				// an order moved less than the order names.
				...fillTxs.flatMap((event) =>
					(fillLegs.get(event.id) ?? [orderLegs(event)]).map((legs, position) => ({
						id: position === 0 ? `fill-${event.id}` : `fill-${event.id}-${position}`,
						ts: event.ts,
						kind: "fill" as const,
						chainId: event.chainId,
						token: null,
						amount: null,
						to: null,
						txHash: event.txHash as string,
						orderId: event.orderId,
						sponsored: null,
						label: null,
						...legs,
					})),
				),
			]
				.sort((a, b) => b.ts - a.ts)
				.slice(0, limit)
			return sendJson(res, 200, { txs })
		}

		if (path === "/api/activity/bids") {
			if (this.mode !== "operator") return sendJson(res, 409, { error: "Filler is not running" })
			if (method !== "GET") return sendJson(res, 405, { error: "Method not allowed" })
			const bids = this.operator!.bids
			if (!bids) return sendJson(res, 200, { bids: [], stats: null })
			const params = new URL(req.url ?? "/", "http://localhost").searchParams
			const [recentBids, stats] = await Promise.all([
				bids.recent(Number(params.get("limit") ?? 100)),
				bids.stats(),
			])
			return sendJson(res, 200, { bids: recentBids, stats })
		}

		if (path === "/api/events") {
			if (this.mode !== "operator") return sendJson(res, 409, { error: "Filler is not running" })
			if (method !== "GET") return sendJson(res, 405, { error: "Method not allowed" })
			openSseStream(req, res, this.sseClients)
			return
		}

		if (path === "/api/config") {
			if (this.mode !== "operator") return sendJson(res, 409, { error: "Filler is not running" })
			if (method !== "GET") return sendJson(res, 405, { error: "Method not allowed" })
			const op = this.operator!
			const configDto: ConfigDto = {
				configPath: op.configPath,
				toml: maskToml(op.config),
				logLevel: op.config.simplex.logging ?? "info",
				vaultConfigured: Boolean(op.vault),
				vaults: op.config.vault?.vaults ?? [],
				sendTokens: this.sendTokenOptions(op),
				knownVaults: this.knownVaultCatalog(op),
				tunnel: op.tunnel
					? { enabled: op.tunnel.status().enabled, devices: op.tunnel.status().devices.length }
					: undefined,
				allowlist: allowlistInForce(op.config.allowlist),
			}
			return sendJson(res, 200, configDto)
		}

		if (path === "/api/allowlist") {
			if (this.mode !== "operator") return sendJson(res, 409, { error: "Filler is not running" })
			if (method !== "DELETE") return sendJson(res, 405, { error: "Method not allowed" })
			return this.handleAllowlistClear(req, res)
		}

		if (path === "/api/chains/enable-fills") {
			if (this.mode !== "operator") return sendJson(res, 409, { error: "Filler is not running" })
			if (method !== "POST") return sendJson(res, 405, { error: "Method not allowed" })
			return this.handleEnableFills(req, res)
		}

		if (path === "/api/chains") {
			if (this.mode !== "operator") return sendJson(res, 409, { error: "Filler is not running" })
			if (method === "GET") return this.handleChainsGet(res)
			if (method === "PUT") return this.handleChainsUpdate(req, res)
			return sendJson(res, 405, { error: "Method not allowed" })
		}

		if (path === "/api/log-level") {
			if (this.mode !== "operator") return sendJson(res, 409, { error: "Filler is not running" })
			if (method !== "PUT") return sendJson(res, 405, { error: "Method not allowed" })
			return this.handleLogLevel(req, res)
		}

		if (path === "/api/logs") {
			if (this.mode !== "operator") return sendJson(res, 409, { error: "Filler is not running" })
			if (method !== "GET") return sendJson(res, 405, { error: "Method not allowed" })
			const logs = this.operator!.logs
			if (!logs) return sendJson(res, 409, { error: LOGS_UNAVAILABLE })
			const stats = logs.stats()
			const dto: LogsDto = {
				level: this.operator!.config.simplex.logging ?? "info",
				capacity: stats.capacity,
				captured: stats.captured,
				persisted: stats.persisted,
				path: stats.path,
				records: await logs.recent(logQueryFrom(req.url)),
			}
			return sendJson(res, 200, dto)
		}

		if (path === "/api/logs/stream") {
			if (this.mode !== "operator") return sendJson(res, 409, { error: "Filler is not running" })
			if (method !== "GET") return sendJson(res, 405, { error: "Method not allowed" })
			if (!this.operator!.logs) return sendJson(res, 409, { error: LOGS_UNAVAILABLE })
			return await this.streamLogs(req, res)
		}

		if (path === "/api/bridge-top-up" || path.startsWith("/api/bridge-top-up/")) {
			if (this.mode !== "operator") return sendJson(res, 409, { error: "Filler is not running" })
			return this.handleBridgeTopUp(req, res, path, method)
		}

		if (path === "/api/send" && method === "POST") {
			if (this.mode !== "operator") return sendJson(res, 409, { error: "Filler is not running" })
			return this.handleSend(req, res)
		}

		if (path === "/api/vault" && method === "PUT") {
			if (this.mode !== "operator") return sendJson(res, 409, { error: "Filler is not running" })
			return this.handleVaultUpdate(req, res)
		}

		if (path === "/api/rebalancing" && method === "PUT") {
			if (this.mode !== "operator") return sendJson(res, 409, { error: "Filler is not running" })
			return this.handleRebalancingUpdate(req, res)
		}

		if (path === "/api/vault/sweep" || path === "/api/vault/redeem") {
			if (this.mode !== "operator") return sendJson(res, 409, { error: "Filler is not running" })
			if (method !== "POST") return sendJson(res, 405, { error: "Method not allowed" })
			const vault = this.operator!.vault
			if (!vault) return sendJson(res, 409, { error: "No vault configured" })
			try {
				if (path === "/api/vault/sweep") return sendJson(res, 200, vaultSweepDto(await vault.sweepNow()))
				await vault.redeemAll()
				return sendJson(res, 200, { ok: true })
			} catch (err) {
				return sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) })
			}
		}

		if (path === "/api/rebalancing") {
			if (this.mode !== "operator") return sendJson(res, 409, { error: "Filler is not running" })
			if (method !== "GET") return sendJson(res, 405, { error: "Method not allowed" })
			const op = this.operator!
			if (!op.rebalancing || !op.config.rebalancing) {
				return sendJson(res, 200, { configured: false })
			}
			try {
				return sendJson(res, 200, {
					configured: true,
					triggerPercentage: op.config.rebalancing.triggerPercentage,
					baseBalances: op.config.rebalancing.baseBalances,
					triggers: await op.rebalancing.checkTriggers(),
				})
			} catch (err) {
				return sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) })
			}
		}

		if (path === "/api/tunnel") {
			if (this.mode !== "operator") return sendJson(res, 409, { error: "Filler is not running" })
			const tunnel = this.operator!.tunnel
			if (!tunnel) return sendJson(res, 404, { error: "Remote access is not available in this filler" })
			if (method === "GET") return sendJson(res, 200, { ...tunnel.status(), readOnly: isTunnelled(req.socket) })
			if (method === "PUT") return this.handleTunnelUpdate(req, res, tunnel)
			return sendJson(res, 405, { error: "Method not allowed" })
		}

		if (path === "/api/tunnel/pairing") {
			if (this.mode !== "operator") return sendJson(res, 409, { error: "Filler is not running" })
			const tunnel = this.operator!.tunnel
			if (!tunnel) return sendJson(res, 404, { error: "Remote access is not available in this filler" })
			if (method === "DELETE") {
				// Another dashboard may have replaced the caller's code with one it is showing, so
				// the request says which code it means, and any other is left standing.
				const named = new URL(req.url ?? "/", "http://localhost").searchParams.get("expiresAt") ?? ""
				const expiresAt = Number(named)
				// Digits and nothing else, since `Number` reads an empty value as 0.
				if (!/^\d+$/.test(named) || !Number.isSafeInteger(expiresAt)) {
					return sendJson(res, 400, { error: "expiresAt must name the pairing code to withdraw" })
				}
				return sendJson(res, 200, { cancelled: tunnel.cancelPairing(expiresAt) })
			}
			if (method !== "POST") return sendJson(res, 405, { error: "Method not allowed" })
			// A code names the port the relay leased, so there is none to give before
			// the tunnel is up. That is the tunnel's state, not a mistake in the request.
			if (tunnel.status().state !== "connected") {
				return sendJson(res, 409, {
					error: "Remote access is not connected yet. Turn it on and wait for it to connect.",
				})
			}
			try {
				return sendJson(res, 201, tunnel.offerPairing())
			} catch (err) {
				return sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) })
			}
		}

		if (path === "/api/tunnel/devices" || path === "/api/tunnel/devices/revoke") {
			if (this.mode !== "operator") return sendJson(res, 409, { error: "Filler is not running" })
			if (method !== "POST") return sendJson(res, 405, { error: "Method not allowed" })
			const tunnel = this.operator!.tunnel
			if (!tunnel) return sendJson(res, 404, { error: "Remote access is not available in this filler" })
			let body: { label?: unknown; fingerprint?: unknown; publicKey?: unknown }
			try {
				body = JSON.parse(await readBody(req))
			} catch {
				return sendJson(res, 400, { error: "Invalid JSON body" })
			}
			if (path === "/api/tunnel/devices") {
				if (typeof body.label !== "string" || !body.label.trim())
					return sendJson(res, 400, { error: "label is required" })
				// The device's own public key, always: Simplex does not make a device's
				// key pair, so a private key is never generated, shown or sent from here.
				if (typeof body.publicKey !== "string" || !body.publicKey.trim()) {
					return sendJson(res, 400, { error: "publicKey is required" })
				}
				try {
					return sendJson(res, 201, tunnel.addDevice(body.label, body.publicKey))
				} catch (err) {
					return sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) })
				}
			}
			if (typeof body.fingerprint !== "string" || !body.fingerprint)
				return sendJson(res, 400, { error: "fingerprint is required" })
			const removed = tunnel.removeDevice(body.fingerprint)
			return sendJson(
				res,
				removed ? 200 : 404,
				removed ? { removed: true } : { error: "No device with that fingerprint" },
			)
		}

		if (path === "/api/stop") {
			if (method !== "POST") return sendJson(res, 405, { error: "Method not allowed" })
			if (this.stopping) return sendJson(res, 202, { stopping: true })
			if (this.mode === "init") {
				if (this.startState === "starting")
					return sendJson(res, 409, { error: "Filler startup is already in progress" })
				if (!this.setup?.stop) return sendJson(res, 409, { error: "Filler is not running" })
				this.beginStopping()
				this.logger.warn("Graceful stop requested from the setup UI")
				sendJson(res, 202, { stopping: true })
				setTimeout(() => void this.setup?.stop?.(), 100)
				return
			}
			if (!this.operator) return sendJson(res, 409, { error: "Filler is not running" })
			this.beginStopping()
			this.logger.warn({ device: deviceOf(req.socket) }, "Graceful stop requested from the UI")
			sendJson(res, 202, { stopping: true })
			// Let the response flush before draining the filler and exiting.
			setTimeout(() => void this.operator!.stop(), 100)
			return
		}

		if (path.startsWith("/api/")) {
			return sendJson(res, 404, { error: "Not found" })
		}

		if (method !== "GET" && method !== "HEAD") {
			return sendJson(res, 405, { error: "Method not allowed" })
		}
		if (this.uiDistDir && serveStatic(res, this.uiDistDir, path)) return
		if (path === "/" || path === "/index.html") {
			res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
			res.end(UI_NOT_BUILT_HTML)
			return
		}
		res.writeHead(404, { "Content-Type": "text/plain" })
		res.end("Not found")
	}

	private handleStatus(res: ServerResponse): void {
		if (this.mode === "init" || !this.operator) {
			const status: StatusInit = {
				mode: "init",
				version: this.version,
				starting: this.startState === "starting",
				startError: this.startError,
			}
			return sendJson(res, 200, status)
		}
		const op = this.operator
		const status: StatusOperator = {
			mode: "operator",
			version: op.version,
			uptimeSec: Math.floor((Date.now() - op.startedAt) / 1000),
			paused: op.filler.isPaused(),
			work: op.filler.getWorkSnapshot(),
			watchOnly: op.filler.getWatchOnly(),
			chains: op.chains,
			configPath: op.configPath,
			addresses: op.addresses,
			chainLabels: Object.fromEntries(op.chains.map((id) => [id, chainLabel(id)])),
		}
		return sendJson(res, 200, status)
	}

	/**
	 * Runs one limit-order operation and maps its failures onto status codes: an
	 * operator mistake is a 400, an orderbook that could not be reached is a 502,
	 * and an operation resolving null is a 404. A create that stored its order and then failed to
	 * post it is a 202 with that order, which reconciliation posts later.
	 */
	private async handleLimitOrders(res: ServerResponse, run: () => Promise<unknown>): Promise<void> {
		try {
			const payload = await run()
			if (payload === null || payload === undefined) return sendJson(res, 404, { error: "Not found" })
			return sendJson(res, 200, payload)
		} catch (err) {
			const order = orderStoredBefore(err)
			if (order) {
				this.logger.warn({ id: order.id, err }, "Limit order stored, but it could not be posted yet")
				const message = err instanceof Error ? err.message : String(err)
				const result = { kind: "failed", code: "REQUEST_FAILED", message, retryable: true } as const
				return sendJson(res, 202, { order, result } satisfies PostedLimitOrder)
			}
			if (err instanceof LimitOrderValidationError) return sendJson(res, 400, { error: err.message })
			if (err instanceof OrderbookRequestError) return sendJson(res, 502, { error: err.message })
			throw err
		}
	}

	private async handleLimitOrderCreate(req: IncomingMessage, res: ServerResponse): Promise<void> {
		let body: CreateLimitOrderRequest
		try {
			body = JSON.parse(await readBody(req))
		} catch {
			return sendJson(res, 400, { error: "Invalid JSON body" })
		}
		const requestId = (body as { requestId?: unknown } | null)?.requestId
		if (requestId === undefined) {
			return this.handleLimitOrders(res, () => this.operator!.limitOrders.create(body))
		}
		if (typeof requestId !== "string" || !CREATE_REQUEST_ID.test(requestId)) {
			return sendJson(res, 400, {
				error: "requestId must be 8 to 64 characters, each a letter, a digit, '_' or '-'",
			})
		}
		// The id names the request and is no part of the order.
		const { requestId: _named, ...order } = body as CreateLimitOrderRequest & { requestId: string }
		return this.handleLimitOrders(res, () => this.createOnce(requestId, order))
	}

	/**
	 * Runs one create under its `requestId`, or answers with what the earlier
	 * create under that id came to.
	 *
	 * A create is not safe to send twice: each one stores an order, and both rest
	 * on the same balance. A client that cannot tell whether its request arrived
	 * names it and sends it again, and the repeat gets the first one's answer and
	 * stores nothing. A repeat that arrives while the first is being handled waits
	 * for it.
	 *
	 * A create is remembered when it stored an order, whatever became of the
	 * posting, and for ten minutes from its answer. One that stored nothing is
	 * forgotten, so a request that was refused can be corrected and sent again
	 * under the same id. The id with other order fields is another order: it runs,
	 * and is remembered beside the first.
	 */
	private createOnce(requestId: string, order: CreateLimitOrderRequest): Promise<PostedLimitOrder> {
		// A digest of the fields, so that what is kept does not grow with the body.
		const key = `${requestId}:${createHash("sha256").update(canonicalJson(order)).digest("hex")}`
		const earlier = this.creates.get(key)
		if (earlier && (earlier.answeredAt === undefined || Date.now() - earlier.answeredAt < CREATE_MEMORY_MS)) {
			this.logger.info({ requestId }, "Limit order create sent again; answering with the first one's result")
			return earlier.outcome
		}

		// Only what has lapsed is dropped, however many there are: forgetting one sooner would let its
		// repeat store a second order. Each stands for an order in the store, which holds far more.
		for (const [held, { answeredAt }] of this.creates) {
			if (answeredAt !== undefined && Date.now() - answeredAt >= CREATE_MEMORY_MS) this.creates.delete(held)
		}
		const outcome = this.operator!.limitOrders.create(order)
		const remembered: RememberedCreate = { outcome }
		this.creates.set(key, remembered)
		const answered = (stored: boolean) => {
			remembered.answeredAt = Date.now()
			if (!stored && this.creates.get(key) === remembered) this.creates.delete(key)
		}
		outcome.then(
			() => answered(true),
			// A create that failed has still stored its order when the failure came after the row was written.
			(err) => answered(orderStoredBefore(err) !== undefined),
		)
		return outcome
	}

	/**
	 * Regenerates the config file from the (mutated) running config. Chain rows
	 * carry no chain id, so each is re-labelled from the known mapping — without
	 * it a rewritten file loses track of which `[[chains]]` entry is which.
	 */
	private persistConfig(): boolean {
		const op = this.operator!
		// An embedded filler started from a config object has nowhere to write
		// back to. Edits still apply live; they just do not outlive the process,
		// which every caller already surfaces as `persisted: false`.
		if (!op.configPath) return false
		try {
			const chainComments = this.configChainIds().map((id) => chainLabel(id))
			;(op.writeConfigFile ?? writeConfigFileAtomic)(op.configPath, emitFillerToml(op.config, { chainComments }))
			return true
		} catch (err) {
			this.logger.warn({ err, configPath: op.configPath }, "Change applied in memory but could not be persisted")
			return false
		}
	}

	/** Chain ids positionally aligned with `config.chains`; see `configuredChainIds`. */
	private configChainIds(): number[] {
		const op = this.operator!
		const ids = this.configuredChainIds ?? op.chains
		// Positional: a shorter mapping (config edited outside the UI) leaves the
		// trailing rows unidentified rather than mislabelling every row.
		return op.config.chains.map((_, index) => ids[index] ?? 0)
	}

	/** GET /api/chains — the editable chain set plus the catalog of chains that can be added. */
	private handleChainsGet(res: ServerResponse): void {
		const op = this.operator!
		const ids = this.configChainIds()
		const running = new Set(op.chains)
		const watchOnly = op.config.simplex.watchOnly
		const globalWatchOnly = typeof watchOnly === "boolean"
		// RPC URLs are returned unmasked: the editor round-trips them, and masked
		// values would be written straight back into the config. Same trust
		// boundary as the wizard, which collects private keys over this listener.
		const chains: ChainRowDto[] = op.config.chains.map((chain, index) => {
			const chainId = ids[index]
			return {
				chainId,
				stateMachineId: formatChainKey(chainId),
				label: chainLabel(chainId),
				rpcUrls: chain.rpcUrls,
				bundlerUrl: hyperbridgeBundlerUrl(chainId) ?? "",
				watchOnly: globalWatchOnly
					? (watchOnly as boolean)
					: Boolean((watchOnly as Record<string, boolean> | undefined)?.[String(chainId)]),
				running: running.has(chainId),
			}
		})
		// One network per filler (the Hyperbridge endpoint and the deployments
		// differ), so the catalog is scoped the way the wizard scopes it.
		const network: InitNetwork = chains.some(
			(row) => INIT_CHAINS.find((meta) => meta.chainId === row.chainId)?.network === "testnet",
		)
			? "testnet"
			: "mainnet"
		const dto: ChainsDto = { chains, catalog: chainsForNetwork(network), network, globalWatchOnly }
		return sendJson(res, 200, dto)
	}

	/**
	 * POST /api/chains/enable-fills — delegates the wallet on a running chain now, so it
	 * fills without a restart. Answers with the refreshed balances, whose `fills` show it.
	 */
	private async handleEnableFills(req: IncomingMessage, res: ServerResponse): Promise<void> {
		const op = this.operator!
		if (!op.enableFills) return sendJson(res, 409, { error: "This filler cannot enable fills while running" })
		let chainId: number
		try {
			chainId = Number((JSON.parse(await readBody(req)) as { chainId?: unknown }).chainId)
		} catch {
			return sendJson(res, 400, { error: "Invalid JSON body" })
		}
		if (!Number.isInteger(chainId) || chainId <= 0) return sendJson(res, 400, { error: "Provide a chainId" })
		try {
			await op.enableFills(chainId)
		} catch (err) {
			return sendJson(res, 409, { error: err instanceof Error ? err.message : String(err) })
		}
		this.logger.info({ chainId, device: deviceOf(req.socket) }, "Fills enabled by operator")
		return sendJson(res, 200, op.balances.refresh ? await op.balances.refresh() : op.balances.getSnapshot())
	}

	/**
	 * PUT /api/chains — replaces the chain set (selection, quorum RPC endpoints,
	 * bundler, watch-only). Chain topology is wired at boot — clients, event
	 * monitors, delegation and balance tracking all key off it — so the new set
	 * is validated and persisted, then takes effect on the next start.
	 *
	 * Every candidate is checked the way boot would check it: reachable RPCs
	 * reporting the claimed chain, confirmation coverage, pair symbols still
	 * resolving somewhere, and no funding venue left stranded on a dropped chain.
	 */
	private async handleChainsUpdate(req: IncomingMessage, res: ServerResponse): Promise<void> {
		const op = this.operator!
		let body: { chains?: Array<Record<string, unknown>> }
		try {
			body = JSON.parse(await readBody(req))
		} catch {
			return sendJson(res, 400, { error: "Invalid JSON body" })
		}
		if (!Array.isArray(body.chains) || body.chains.length === 0) {
			return sendJson(res, 400, {
				error: "Provide chains as a non-empty array — the filler needs at least one chain",
			})
		}

		const rows: Array<{ chainId: number; rpcUrls: string[]; watchOnly: boolean }> = []
		try {
			for (const row of body.chains) {
				const chainId = Number(row.chainId)
				if (!Number.isInteger(chainId) || chainId <= 0) {
					throw new Error(`Invalid chainId: ${String(row.chainId)}`)
				}
				if (rows.some((r) => r.chainId === chainId)) {
					throw new Error(`Chain ${chainId} is listed twice`)
				}
				const rpcUrls = (Array.isArray(row.rpcUrls) ? row.rpcUrls : [])
					.map((url) => String(url).trim())
					.filter(Boolean)
				// Same non-empty/distinct-host rule boot applies to every chain.
				validateRpcUrls(rpcUrls)
				const watchOnly = row.watchOnly === true
				// Every fill is a UserOperation submitted through Hyperbridge's bundler.
				if (!watchOnly && op.config.simplex.watchOnly !== true && !hyperbridgeBundlerUrl(chainId)) {
					throw new Error(`Hyperbridge runs no bundler for ${chainLabel(chainId)}, so it can only be watched`)
				}
				rows.push({ chainId, rpcUrls, watchOnly })
			}
		} catch (err) {
			return sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) })
		}

		const chainIds = rows.map((r) => r.chainId)
		const previous = new Map(this.configChainIds().map((id, index) => [id, op.config.chains[index]]))
		const removed = [...previous.keys()].filter((id) => id > 0 && !chainIds.includes(id))

		// Testnet chain ids have no built-in confirmation curve; write the same
		// low-value default the wizard does rather than rejecting the addition.
		const confirmationPolicies = { ...(op.config.confirmationPolicies ?? {}) }
		for (const row of rows) {
			if (INIT_CHAINS.find((meta) => meta.chainId === row.chainId)?.network === "testnet") {
				confirmationPolicies[String(row.chainId)] ??= { points: TESTNET_CONFIRMATION_POINTS }
			}
		}

		try {
			assertConfirmationCoverage(confirmationPolicies, chainIds)
			// Funding venues hydrate per chain at boot: one left on a dropped
			// chain would fall back to a default RPC or fail the next start.
			for (const chainId of removed) {
				const chainKey = formatChainKey(chainId)
				if (op.config.vault?.vaults?.some((vault) => vault.chain === chainKey)) {
					throw new Error(
						`${chainLabel(chainId)} still holds a vault entry — remove it from the vault treasury before dropping the chain`,
					)
				}
			}
			// Probe only what the operator newly asserts: an unreachable endpoint
			// or one answering for another chain would brick the next boot.
			await this.probeChainRows(rows, previous)
		} catch (err) {
			return sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) })
		}

		op.config.chains = rows.map(({ rpcUrls }) => ({ rpcUrls }))
		if (Object.keys(confirmationPolicies).length > 0) op.config.confirmationPolicies = confirmationPolicies
		// A global boolean watchOnly is left as-is: expanding it per chain would
		// stop validateConfig treating the config as all-watch-only, which is
		// what lets a signer-less observer boot at all.
		if (typeof op.config.simplex.watchOnly !== "boolean") {
			const perChain = Object.fromEntries(rows.filter((r) => r.watchOnly).map((r) => [String(r.chainId), true]))
			op.config.simplex.watchOnly = Object.keys(perChain).length > 0 ? perChain : undefined
		}
		this.configuredChainIds = chainIds
		const persisted = this.persistConfig()
		this.logger.warn({ chains: chainIds, removed, device: deviceOf(req.socket) }, "Chain set updated by operator")
		return sendJson(res, 200, { applied: false, restartNeeded: true, persisted, chains: chainIds, removed })
	}

	/** Verifies every RPC URL that is new to its chain actually answers for that chain. */
	private async probeChainRows(
		rows: Array<{ chainId: number; rpcUrls: string[] }>,
		previous: Map<number, { rpcUrls: string[] } | undefined>,
	): Promise<void> {
		const probes: Array<{ chainId: number; url: string }> = []
		for (const row of rows) {
			const known = new Set(previous.get(row.chainId)?.rpcUrls ?? [])
			for (const url of row.rpcUrls) {
				if (!known.has(url)) probes.push({ chainId: row.chainId, url })
			}
		}
		await Promise.all(
			probes.map(async ({ chainId, url }) => {
				let reported: number
				try {
					reported = await withTimeout(this.deps.fetchChainId(url), PROBE_TIMEOUT_MS, "RPC check")
				} catch (err) {
					throw new Error(`RPC ${url} is unreachable: ${err instanceof Error ? err.message : err}`)
				}
				if (reported !== chainId) {
					throw new Error(
						`RPC ${url} reports chain ${reported}, expected ${chainId} (${chainLabel(chainId)})`,
					)
				}
			}),
		)
	}

	/**
	 * Enables/disables the tunnel or points it at another relay. The config
	 * block is rewritten so the choice survives a restart; the tunnel applies
	 * it live either way.
	 */
	private async handleTunnelUpdate(req: IncomingMessage, res: ServerResponse, tunnel: TunnelControls): Promise<void> {
		let body: { enabled?: unknown; relay?: unknown }
		try {
			body = JSON.parse(await readBody(req))
		} catch {
			return sendJson(res, 400, { error: "Invalid JSON body" })
		}
		if (body.enabled !== undefined && typeof body.enabled !== "boolean") {
			return sendJson(res, 400, { error: "enabled must be a boolean" })
		}
		if (body.relay !== undefined && typeof body.relay !== "string") {
			return sendJson(res, 400, { error: "relay must be a string" })
		}
		if (typeof body.relay === "string") {
			try {
				parseRelayAddress(body.relay)
			} catch (err) {
				return sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) })
			}
		}
		const update = {
			enabled: body.enabled as boolean | undefined,
			relay: typeof body.relay === "string" ? body.relay.trim() : undefined,
		}
		const op = this.operator!
		const block = { ...(op.config.simplex.tunnel ?? {}) }
		if (update.enabled !== undefined) block.enabled = update.enabled
		if (update.relay !== undefined) {
			// The pin belongs to the relay it was set for; keeping it across a relay
			// change locks remote access out entirely.
			if (block.relayHostKey && relayKey(update.relay) !== relayKey(block.relay ?? DEFAULT_TUNNEL_RELAY)) {
				block.relayHostKey = undefined
			}
			block.relay = update.relay
		}
		op.config.simplex.tunnel = block
		const persisted = this.persistConfig()
		try {
			await tunnel.configure(update)
		} catch (err) {
			return sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) })
		}
		this.logger.warn({ ...update }, "Remote access settings changed from the UI")
		return sendJson(res, 200, { ...tunnel.status(), persisted })
	}

	/**
	 * DELETE /api/allowlist. The dashboard does not edit the allowlist, but it can take
	 * one away: Simplex Desktop encrypts its config, so there an allowlist cannot be
	 * removed by editing the file.
	 */
	private handleAllowlistClear(req: IncomingMessage, res: ServerResponse): void {
		const op = this.operator!
		const inForce = allowlistInForce(op.config.allowlist)
		if (!inForce) return sendJson(res, 200, { cleared: false })
		// Written whatever the log level is: from here on the solver fills for everyone.
		this.audit.warn(
			{
				users: inForce.users.length,
				sources: Object.keys(inForce.bySource).length,
				device: deviceOf(req.socket),
			},
			"Order allowlist cleared from the UI",
		)
		op.clearAllowlist()
		op.config.allowlist = undefined
		const persisted = this.persistConfig()
		return sendJson(res, 200, { cleared: true, persisted })
	}

	private async handleLogLevel(req: IncomingMessage, res: ServerResponse): Promise<void> {
		let body: { level?: string }
		try {
			body = JSON.parse(await readBody(req))
		} catch {
			return sendJson(res, 400, { error: "Invalid JSON body" })
		}
		const level = body.level
		if (!level || !(LOG_LEVELS as readonly string[]).includes(level)) {
			return sendJson(res, 400, { error: `level must be one of ${LOG_LEVELS.join(", ")}` })
		}
		// Said before the level moves, and whatever it is or is about to be: under
		// either this could be one of the lines left out, and it is the one that
		// says why the log goes quiet from here on.
		this.audit.warn({ level, device: deviceOf(req.socket) }, "Log level changed from the UI")
		this.operator!.setLogLevel(level as LogLevel)
		this.operator!.config.simplex.logging = level
		const persisted = this.persistConfig()
		return sendJson(res, 200, { level, persisted })
	}

	/**
	 * Server-sent tail of the log buffer. The client passes the seq of the last
	 * record it holds as `after`, so whatever was logged between its `GET
	 * /api/logs` and this connection is replayed before the live feed starts —
	 * a plain "live only" stream drops exactly the records an operator was
	 * watching for.
	 */
	private async streamLogs(req: IncomingMessage, res: ServerResponse): Promise<void> {
		const logs = this.operator!.logs!
		const query = logQueryFrom(req.url)
		res.writeHead(200, {
			"Content-Type": "text/event-stream",
			"Cache-Control": "no-store",
			Connection: "keep-alive",
		})
		res.write(":ok\n\n")

		// Everything leaves through one queue drained by `pump`, so a slow socket
		// applies backpressure instead of being written past. Writing the replay
		// straight out in a loop cannot work: it never yields, so the socket never
		// drains during it, and any byte-based guard fires on a reader who was
		// never given the chance.
		const queue: LogRecordDto[] = []
		let closed = false
		let pumping = false
		let dropped = false
		let lastQueued = 0

		const pump = async (): Promise<void> => {
			if (pumping) return
			pumping = true
			try {
				while (queue.length > 0 && !closed) {
					const record = queue.shift()!
					if (dropped) {
						// Say there is a hole rather than let the client splice two
						// non-adjacent stretches together and believe the feed is whole.
						dropped = false
						res.write("event: gap\ndata: {}\n\n")
					}
					if (!res.write(`data: ${JSON.stringify(record)}\n\n`)) await drained(res)
				}
			} catch {
				// A dead socket is the client's problem; `close` tears the rest down.
			} finally {
				pumping = false
			}
		}

		const enqueue = (record: LogRecordDto) => {
			if (closed || record.seq <= lastQueued) return
			lastQueued = record.seq
			queue.push(record)
			// A reader that has stopped reading (a phone that walked out of signal
			// mid-tunnel) would otherwise buffer the whole firehose in this process.
			if (queue.length > MAX_LOG_STREAM_QUEUE) {
				queue.shift()
				dropped = true
			}
			void pump()
		}

		// Subscribed before the replay is awaited: reading history can hit the
		// launch file, and anything logged while that I/O is in flight has to be
		// held rather than missed. It is queued after the replay so the feed stays
		// in seq order.
		const pending: LogRecordDto[] = []
		let replaying = true
		const live: LogQuery = { level: query.level, q: query.q }
		const unsubscribe = logs.subscribe((record) => {
			if (!matchesLogQuery(record, live)) return
			if (replaying) pending.push(record)
			else enqueue(record)
		})
		this.logClients.set(res, unsubscribe)
		req.on("close", () => {
			closed = true
			queue.length = 0
			unsubscribe()
			this.logClients.delete(res)
		})

		try {
			for (const record of await logs.recent(query)) enqueue(record)
		} catch {
			// History unreadable: the live tail below still works.
		}
		replaying = false
		for (const record of pending) enqueue(record)
		pending.length = 0
	}

	/**
	 * Token choices for the dashboard Send card, per state machine id: native
	 * plus the chain's stablecoins/exotics from the SDK registry. Vault shares
	 * are not listed — sends of the underlying draw on the vault when the
	 * wallet balance falls short.
	 */
	private sendTokenOptions(op: OperatorContext): Record<string, SendTokenOption[]> {
		// The same symbol registry the trading engine resolves tokens with:
		// built-ins from the SDK chain registry plus the config's [assets] table.
		const registry = new AssetRegistry(new ChainConfigService({}), op.config.assets)
		const symbols = [
			...registrySymbols(),
			...Object.keys(op.config.assets ?? {}).filter((s) => !registrySymbols().includes(s.trim().toUpperCase())),
		]
		const options: Record<string, SendTokenOption[]> = {}
		for (const chainId of op.chains) {
			const stateMachineId = formatChainKey(chainId)
			const tokens: SendTokenOption[] = [{ symbol: nativeTokenSymbol(chainId), address: "native" }]
			for (const symbol of symbols) {
				const address = registry.getAddress(symbol, stateMachineId)
				if (address) tokens.push({ symbol, address })
			}
			options[stateMachineId] = tokens
		}
		return options
	}

	/**
	 * Registry vault catalog for every chain on the running network (mainnet or
	 * testnet), same source as the setup wizard's. Chains the filler is not
	 * running are included so the treasury editor can show what becomes
	 * available once a chain is enabled; the UI keeps those rows unselectable.
	 */
	private knownVaultCatalog(op: OperatorContext): ConfigDto["knownVaults"] {
		const chainRegistry = new ChainConfigService({})
		const catalog: ConfigDto["knownVaults"] = {}
		const network = runningNetwork(op.chains)
		const running = new Set(op.chains.map((chainId) => formatChainKey(chainId)))
		const stateMachineIds = new Set([...running, ...chainsForNetwork(network).map((meta) => meta.stateMachineId)])
		for (const stateMachineId of stateMachineIds) {
			const vaults = chainRegistry.getKnownVaults(stateMachineId)
			if (vaults.length > 0 || running.has(stateMachineId)) catalog[stateMachineId] = vaults
		}
		return catalog
	}

	private async handleBridgeTopUp(req: IncomingMessage, res: ServerResponse, path: string, method: string): Promise<void> {
		const topUp = this.operator!.bridgeTopUp
		if (!topUp) return sendJson(res, 501, { error: "BRIDGE top-up needs a Hyperbridge account key" })
		const parse = (input: { chain?: string | null; token?: string | null; amount?: string | null }) => {
			if (!input.chain || !input.token || !input.amount) return "chain, token and amount are required"
			if (input.token !== "USDC" && input.token !== "USDT") return "token must be USDC or USDT"
			if (!(Number(input.amount) > 0)) return `Invalid amount: ${input.amount}`
			return { chain: input.chain, token: input.token as TopUpPayToken, amount: input.amount }
		}
		try {
			if (path === "/api/bridge-top-up/sources") {
				if (method !== "GET") return sendJson(res, 405, { error: "Method not allowed" })
				return sendJson(res, 200, { sources: await topUp.sources() })
			}
			if (path === "/api/bridge-top-up/quote") {
				if (method !== "GET") return sendJson(res, 405, { error: "Method not allowed" })
				const query = new URL(req.url ?? "/", "http://localhost").searchParams
				const params = parse({ chain: query.get("chain"), token: query.get("token"), amount: query.get("amount") })
				if (typeof params === "string") return sendJson(res, 400, { error: params })
				return sendJson(res, 200, await topUp.quote(params))
			}
			if (path === "/api/bridge-top-up") {
				if (method === "GET") {
					// A dashboard showing a pending top-up asks for it to be brought up to date first.
					if (new URL(req.url ?? "/", "http://localhost").searchParams.get("sync") === "1") await topUp.sync()
					return sendJson(res, 200, { current: (await topUp.current()) ?? null })
				}
				if (method !== "POST") return sendJson(res, 405, { error: "Method not allowed" })
				let body: { chain?: string; token?: string; amount?: string }
				try {
					body = JSON.parse(await readBody(req))
				} catch {
					return sendJson(res, 400, { error: "Invalid JSON body" })
				}
				const params = parse(body)
				if (typeof params === "string") return sendJson(res, 400, { error: params })
				const state = await topUp.start(params)
				this.logger.warn(
					{ ...params, id: state.id, device: deviceOf(req.socket) },
					"BRIDGE top-up started from the UI",
				)
				return sendJson(res, 200, state)
			}
			if (path === "/api/bridge-top-up/reclaim") {
				if (method !== "POST") return sendJson(res, 405, { error: "Method not allowed" })
				const state = await topUp.reclaim()
				this.logger.warn(
					{ id: state.id, device: deviceOf(req.socket) },
					"BRIDGE top-up reclaim started from the UI",
				)
				return sendJson(res, 200, state)
			}
			return sendJson(res, 404, { error: "Not found" })
		} catch (err) {
			return sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) })
		}
	}

	private async handleSend(req: IncomingMessage, res: ServerResponse): Promise<void> {
		const op = this.operator!
		if (!op.send) return sendJson(res, 501, { error: "Sending is not available on this filler" })
		let body: { chain?: string; token?: string; amount?: string; to?: string }
		try {
			body = JSON.parse(await readBody(req))
		} catch {
			return sendJson(res, 400, { error: "Invalid JSON body" })
		}
		if (!body.chain || !body.token || !body.amount || !body.to) {
			return sendJson(res, 400, { error: "chain, token, amount and to are required" })
		}
		if (!/^0x[0-9a-fA-F]{40}$/.test(body.to)) {
			return sendJson(res, 400, { error: `Invalid recipient address: ${body.to}` })
		}
		if (!(Number(body.amount) > 0)) {
			return sendJson(res, 400, { error: `Invalid amount: ${body.amount}` })
		}
		// Narrowed here, once, because the closure below loses the narrowing of `body`.
		const { chain, token, amount, to } = { chain: body.chain, token: body.token, amount: body.amount, to: body.to }
		// Written last on each line below, so a `device` in the body cannot stand in for it.
		const device = deviceOf(req.socket)
		const recordSend = async (txHash: string, sponsored: boolean) => {
			const symbol =
				(this.sendTokenOptions(op)[chain] ?? []).find(
					(option) => option.address.toLowerCase() === token.toLowerCase(),
				)?.symbol ?? token
			try {
				await op.activity.recordWalletTx({
					kind: "send",
					chainId: parseChainKey(chain),
					token: symbol,
					amount,
					to,
					txHash,
					sponsored,
				})
			} catch (err) {
				this.logger.warn({ err }, "Failed to record send in wallet history")
			}
		}
		try {
			const result = await op.send({
				chain: body.chain,
				token: body.token,
				amount: body.amount,
				to: body.to as `0x${string}`,
			})
			this.logger.warn({ ...body, ...result, device }, "Operator send submitted from the UI")
			await recordSend(result.txHash, result.sponsored)
			return sendJson(res, 200, result)
		} catch (err) {
			if (err instanceof PendingOpOnNonceError) {
				// Nothing new was sent: the bundler holds an earlier op from this wallet on the
				// nonce and refused this one. That op may still land, so this is pending rather
				// than a failure, and the message tells the operator to wait instead of retrying.
				this.logger.warn(
					{ ...body, device },
					"Operator send refused: an earlier sponsored op is still pending",
				)
				return sendJson(res, 202, {
					pending: true,
					sponsored: true,
					message: "An earlier sponsored operation from this wallet is still pending; wait for it to land before sending again.",
				})
			}
			if (err instanceof SubmittedUnconfirmedError) {
				// The send was broadcast but not confirmed within its wait. Reporting this as a
				// plain failure invites the operator to click again, which would submit a second
				// send. Report it as pending with the hash to check instead.
				const submission = err.submission
				const sponsored = submission.kind === "userOp"
				const hash = sponsored ? submission.userOpHash : submission.txHash
				this.logger.warn({ ...body, sponsored, hash, device }, "Operator send submitted but not confirmed")
				// A native tx has a hash from the moment the node accepted it, so it is recorded
				// like a confirmed send. A sponsored UserOp has none until it lands (WalletTx.txHash
				// is required), so it gets no row.
				if (submission.kind === "tx") await recordSend(submission.txHash, false)
				return sendJson(res, 202, {
					pending: true,
					sponsored,
					...(sponsored ? { userOpHash: hash } : { txHash: hash }),
					// A sponsored UserOp has no tx hash, so there is nothing to look up on the
					// explorer and, as the comment above says, no wallet-history row to check. The
					// evidence that exists is the UserOp hash, which the bundler can be asked about,
					// and the balances once the op lands. A balance cannot show an op still in the
					// pool, so the operator waits before looking. A native tx does have a hash, and
					// its message says to check it before resending.
					message: sponsored
						? err.maybeSubmitted
							? `The bundler did not answer, so the send may have been submitted as UserOp ${hash}. It may still land. Wait a few minutes, then look that UserOp up on the bundler or check the wallet's and the recipient's balance before resending it.`
							: `The send was submitted to the bundler as UserOp ${hash} but is not confirmed yet. It may still land; wait a few minutes, then look that UserOp up on the bundler or check the wallet's and the recipient's balance before resending it.`
						: "The send was submitted but is not confirmed yet. Do not resend it until it has been checked on the explorer.",
				})
			}
			return sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) })
		}
	}

	private async handleVaultUpdate(req: IncomingMessage, res: ServerResponse): Promise<void> {
		let body: { vaults?: VaultToml[]; sweepIntervalMs?: number }
		try {
			body = JSON.parse(await readBody(req))
		} catch {
			return sendJson(res, 400, { error: "Invalid JSON body" })
		}
		if (!Array.isArray(body.vaults)) {
			return sendJson(res, 400, { error: "Provide vaults as an array (empty to disable sourcing/sweeping)" })
		}
		try {
			VaultFundingPlanner.validateConfig(body.vaults)
		} catch (err) {
			return sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) })
		}

		const op = this.operator!
		// A venue only exists when the boot config had one; enabling from nothing
		// needs strategy re-wiring, which is a restart. Hydration-level errors
		// (same-asset duplicates, unconfigured chain, non-vault address) must
		// still reject here — persisting them would brick the next boot.
		if (!op.vault) {
			try {
				await op.vaultPreflight?.(body.vaults)
			} catch (err) {
				return sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) })
			}
			op.config.vault = {
				vaults: body.vaults,
				...(body.sweepIntervalMs ? { sweepIntervalMs: body.sweepIntervalMs } : {}),
			}
			const persisted = this.persistConfig()
			this.logger.warn(
				{ vaultCount: body.vaults.length, device: deviceOf(req.socket) },
				"Vault treasury saved from the UI for the next start",
			)
			return sendJson(res, 200, { applied: false, restartNeeded: true, persisted })
		}

		try {
			// Bad vault addresses reject here (hydration reads asset() on-chain),
			// leaving the previous set live.
			await op.vault.reconfigure(body.vaults, body.sweepIntervalMs)
		} catch (err) {
			return sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) })
		}
		op.config.vault =
			body.vaults.length > 0
				? { vaults: body.vaults, ...(body.sweepIntervalMs ? { sweepIntervalMs: body.sweepIntervalMs } : {}) }
				: undefined
		const persisted = this.persistConfig()
		this.logger.warn(
			{ vaultCount: body.vaults.length, device: deviceOf(req.socket) },
			"Vault treasury updated from the UI",
		)
		return sendJson(res, 200, { applied: true, restartNeeded: false, persisted })
	}

	private async handleRebalancingUpdate(req: IncomingMessage, res: ServerResponse): Promise<void> {
		let body: {
			triggerPercentage?: number
			baseBalances?: { USDC?: Record<string, string>; USDT?: Record<string, string> }
		}
		try {
			body = JSON.parse(await readBody(req))
		} catch {
			return sendJson(res, 400, { error: "Invalid JSON body" })
		}
		const trigger = Number(body.triggerPercentage)
		const baseBalances = body.baseBalances ?? {}
		const rebalancing = { triggerPercentage: trigger, baseBalances }
		try {
			validateRebalancingConfig(rebalancing)
		} catch (error) {
			return sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) })
		}
		const entries = [...Object.entries(baseBalances.USDC ?? {}), ...Object.entries(baseBalances.USDT ?? {})]
		if (entries.length === 0) {
			return sendJson(res, 400, { error: "Provide at least one base balance" })
		}
		// Balances are read by numeric chain id; any other key would be stored and never consulted.
		for (const [chainId, amount] of entries) {
			if (!/^\d+$/.test(chainId)) {
				return sendJson(res, 400, { error: `Invalid base balance for chain ${chainId}: ${amount}` })
			}
		}

		const op = this.operator!
		op.applyRebalancing(rebalancing)
		op.config.rebalancing = rebalancing
		const persisted = this.persistConfig()
		// The trigger loop only runs when rebalancing was configured at boot.
		const applied = Boolean(op.rebalancing)
		this.logger.warn(
			{ trigger, chains: entries.length, device: deviceOf(req.socket) },
			"Rebalancing settings updated from the UI",
		)
		return sendJson(res, 200, { applied, restartNeeded: !applied, persisted })
	}
}

/**
 * The allowlist the filler is holding orders to, or undefined when it holds them to
 * none. Read the way `FillerConfigService` reads it: a list that is set is in force
 * even when it is empty, and then it leaves no user to fill for.
 */
function allowlistInForce(allowlist: AllowlistConfig | undefined): ConfigDto["allowlist"] {
	if (!allowlist?.users && !allowlist?.bySource) return undefined
	return { users: allowlist.users ?? [], bySource: allowlist.bySource ?? {} }
}

/** Catalog label for a chain id, falling back to the bare id for unlisted chains. */
function chainLabel(chainId: number): string {
	return INIT_CHAINS.find((meta) => meta.chainId === chainId)?.label ?? `chain ${chainId}`
}

/** Wire shape of a sweep pass: base units formatted once here so the dashboard never sees bigints. */
/** One network per filler: testnet if any running chain is a testnet, else mainnet. */
function runningNetwork(chains: number[]): InitNetwork {
	return chains.some((chainId) => chainByChainId(chainId)?.network === "testnet") ? "testnet" : "mainnet"
}

/** The token a vault share token wraps, by naming convention: stataUSDC → USDC, ycNGN → cNGN, aUSDT → USDT. */
function underlyingOf(shareSymbol: string): string {
	for (const known of ["USDC", "USDT", "CNGN", "DAI", "EURC", "ZARP"]) {
		if (shareSymbol.toUpperCase().includes(known)) return known
	}
	return shareSymbol
}

function vaultSweepDto(result: VaultSweepResult): VaultSweepDto {
	return {
		ok: true,
		submitted: result.submitted.map((tx) => ({
			chain: tx.chain,
			txHash: tx.txHash,
			sponsored: tx.sponsored,
			deposits: tx.deposits.map((d) => ({
				vault: d.vault,
				symbol: d.symbol,
				amount: formatUnits(d.amount, d.decimals),
			})),
		})),
		skipped: result.skipped.map((skip) => ({
			chain: skip.chain,
			vault: skip.vault,
			symbol: skip.symbol,
			reason: skip.reason,
			...(skip.walletBalance !== undefined
				? { walletBalance: formatUnits(skip.walletBalance, skip.decimals) }
				: {}),
			...(skip.threshold !== undefined ? { threshold: formatUnits(skip.threshold, skip.decimals) } : {}),
		})),
	}
}
