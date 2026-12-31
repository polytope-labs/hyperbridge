/**
 * Wire contracts between the UI server and the browser bundle. The server
 * types its response literals with these and `ui/src` imports them type-only,
 * so drift on either side is a compile error. Browser-safe: no runtime
 * dependencies beyond constants.
 */
import type { InitChainMeta, InitNetwork } from "@/cli/init/chains"
import type { VaultToml } from "@/config/filler-toml"
import type { BalanceSnapshot as RuntimeBalanceSnapshot } from "@/services/BalanceProvider"
import type { VaultSweepSkipReason } from "@/funding/vault/VaultFundingPlanner"
import type { ActivityType, OrderSummary } from "@/data/types"

export const LOG_LEVELS = ["trace", "debug", "info", "warn", "error"] as const

/**
 * Levels a record can carry, as opposed to the levels an operator can select.
 * `fatal` is emitted by `Logger.fatal` but is not a capture level, so it is
 * never offered as a choice — it just has to be displayable.
 */
export type LogRecordLevel = (typeof LOG_LEVELS)[number] | "fatal"

/** Ordering for "this level and above"; the same numbers pino writes. */
export const LOG_LEVEL_RANK: Record<LogRecordLevel, number> = {
	trace: 10,
	debug: 20,
	info: 30,
	warn: 40,
	error: 50,
	fatal: 60,
}

/** One buffered log record: a row in the Logs page, and a frame of GET /api/logs/stream. */
export interface LogRecordDto {
	/** Monotonic per process; the client resumes a stream from the last one it holds. */
	seq: number
	/** Milliseconds since epoch, as pino recorded it. */
	time: number
	level: LogRecordLevel
	/** The `[module]` tag, brackets stripped; absent for records logged without one. */
	module?: string
	msg: string
	/** Everything else on the record (error fields, ids, amounts) as JSON, for display and search. */
	detail?: string
}

/** GET /api/logs */
export interface LogsDto {
	/** The filler's current log level: nothing below this is being recorded. */
	level: string
	/** Records held in memory for the live tail. The history on disk is not bounded by this. */
	capacity: number
	/** Records captured since launch, whether or not they are still in memory. */
	captured: number
	/** True when this launch's full history is on disk and searchable. */
	persisted: boolean
	/** Where that history is being written; absent when the store is memory-only. */
	path?: string
	/** Oldest first. */
	records: LogRecordDto[]
}

export interface KnownToken {
	symbol: string
	address: string
}

export interface KnownVault {
	label: string
	address: string
	asset: string
}

/** GET /api/setup/defaults */
export interface SetupDefaults {
	/** The desktop and browser setup wizard only configures live deployments. */
	chains: Array<InitChainMeta & { network: "mainnet" }>
	hyperbridgeWs: { mainnet: string }
	usdStables: string[]
	maxConcurrentOrders: number
	configPath: string
	/** Set when the config file is saved encrypted, as the desktop app saves it. Absent for a plain file. */
	configEncrypted?: true
	/** Registry symbols resolvable per chain (state machine id), addresses included. */
	knownTokens: Record<string, KnownToken[]>
	knownVaults: Record<string, KnownVault[]>
}

/**
 * GET /api/setup/orderbook — the orderbook a new config posts to, and the books
 * it lists. The wizard checks the enabled chains carry at least one book.
 */
export interface SetupOrderbook {
	url: string
	books: Array<{ id: string; base: string; quote: string }>
}

/** GET /api/status in init mode */
export interface StatusInit {
	mode: "init"
	version: string
	starting: boolean
	startError?: string
}

/** Signer work that must finish before the desktop may replace the bundled solver. */
export interface SolverWork {
	queuedEvaluations: number
	evaluating: number
	queuedFills: number
	activeFills: number
	retractions: number
	rebalancing: number
}

/** GET /api/status in operator mode */
export interface StatusOperator {
	mode: "operator"
	version: string
	uptimeSec: number
	paused: boolean
	work: SolverWork
	watchOnly: Record<number, boolean>
	chains: number[]
	/** Absent when the filler was started from a config object rather than a file. */
	configPath?: string
	addresses?: { evm: string; substrate?: string }
	chainLabels?: Record<string, string>
}

export type Status = StatusInit | StatusOperator

/** GET /api/balances — shared with the runtime collector to prevent contract drift. */
export type BalanceSnapshot = RuntimeBalanceSnapshot

/**
 * POST /api/vault/sweep response. `submitted` is empty when the pass found nothing it could
 * deposit; `skipped` says why per vault, so the dashboard can tell a wallet below its threshold
 * from a vault that is refusing deposits. Amounts are in the underlying token's display units.
 */
export interface VaultSweepDto {
	ok: true
	submitted: {
		chain: string
		txHash: string
		sponsored: boolean
		deposits: { vault: string; symbol: string; amount: string }[]
	}[]
	skipped: {
		chain: string
		vault: string
		symbol: string
		reason: VaultSweepSkipReason
		walletBalance?: string
		threshold?: string
	}[]
}

/** GET /api/chains rows; one per `[[chains]]` entry in the running config. */
export interface ChainRowDto {
	chainId: number
	/** State machine id, e.g. "EVM-8453". */
	stateMachineId: string
	label: string
	rpcUrls: string[]
	/** Hyperbridge's bundler the chain fills through, empty where it runs none. */
	bundlerUrl: string
	watchOnly: boolean
	/** False for rows added since boot — they only start filling after a restart. */
	running: boolean
}

/** GET /api/chains */
export interface ChainsDto {
	chains: ChainRowDto[]
	/** Every chain selectable on this network — the same catalog the setup wizard offers. */
	catalog: InitChainMeta[]
	/** Network the configured chains belong to; scopes the catalog and the Alchemy prefill. */
	network: InitNetwork
	/** True when `[simplex].watchOnly` is the global boolean — per-chain toggles are then frozen. */
	globalWatchOnly: boolean
}

/** GET /api/activity/orders rows; SSE /api/events frames */
export interface ActivityEventDto {
	id: number
	ts: number
	type: ActivityType
	orderId: string | null
	chainId: number | null
	strategy: string | null
	success: boolean | null
	reason: string | null
	volumeUsd: number | null
	profitUsd: number | null
	txHash: string | null
	order: OrderSummary | null
}

export type { ActivityType, OrderLeg, OrderSummary } from "@/data/types"

/** GET /api/activity/history — one page of orders, each with its rows and Hyperbridge bids. */
export interface OrderHistoryDto {
	page: number
	pageSize: number
	total: number
	/** Network the running chains belong to; picks the Hyperbridge explorer for bid extrinsics. */
	network: InitNetwork
	orders: Array<{
		orderId: string
		/** Newest first. */
		events: ActivityEventDto[]
		/** Bids submitted for this order's commitment, newest first. */
		bids: BidDto[]
		/**
		 * What this solver's fills of the order moved in all: the escrow released to it and
		 * what it was charged, which are less than the order's size when it filled part of it.
		 * Null when it filled none of it, and when a fill kept no amounts of its own.
		 */
		filled: { in: LedgerLeg | null; out: LedgerLeg | null } | null
	}>
	/** Newest events with no order (rebalances), for the footer of the first page. */
	other: ActivityEventDto[]
}

/** GET /api/activity/bids rows */
export interface BidDto {
	id: number
	commitment: string
	extrinsicHash: string | null
	/** Hyperbridge took the bid. */
	success: boolean
	error: string | null
	/** The HyperFX orderbook took the bid, which a swapper can execute whether or not Hyperbridge did. */
	onOrderbook: boolean
	/** SQLite-style "YYYY-MM-DD HH:MM:SS" in UTC. */
	createdAt: string
	retracted: boolean
	retractedAt: string | null
	retractExtrinsicHash: string | null
}

export interface BidStatsDto {
	total: number
	successful: number
	failed: number
	retracted: number
	pendingRetraction: number
}

/** GET /api/analytics/profitability */
export type {
	BookProfit,
	ProfitBucket,
	ProfitBucketFigures,
	ProfitFigures,
	Profitability as ProfitabilityDto,
	ProfitPeriod,
	StartingInventory,
} from "@/orderbook/profitability"

export interface SendTokenOption {
	symbol: string
	address: string
}

/** GET /api/wallet/history rows: operator sends, vault sweeps/redeems and order fills. */
export interface WalletTxDto {
	/**
	 * Source-qualified ("wallet-3", "fill-17") — the two backing tables have overlapping ids.
	 * A fill with more than one entry (it moved several legs of its order, or settled against
	 * several limit orders) has a row for each, the later ones suffixed with their position
	 * ("fill-17-1").
	 */
	id: string
	ts: number
	kind: "send" | "sweep" | "redeem" | "fill"
	chainId: number | null
	token: string | null
	amount: string | null
	to: string | null
	txHash: string
	/** A fill's order, by its commitment. Null for the wallet's own sends, sweeps and redeems. */
	orderId: string | null
	sponsored: boolean | null
	/** Curated vault name when `to` is a known vault (sweep/redeem), else null. */
	label: string | null
	/**
	 * What came into the wallet (fill: the escrow that fill released; sweep: vault shares; redeem:
	 * the underlying). A fill's two legs are what that fill moved, not the size of its order.
	 */
	in: LedgerLeg | null
	/** What left the wallet (fill: what the gateway charged for that fill; sweep: the underlying; redeem: shares; send: the token). */
	out: LedgerLeg | null
}

/** One side of a ledger row. `decimals` null means `amount` is already a decimal string. */
export interface LedgerLeg {
	symbol: string
	amount: string
	decimals: number | null
	/** Symbol whose logo to show; for vault shares this is the underlying (stataUSDC → USDC). */
	icon: string
	/** True for vault share tokens, which render with a vault badge over the underlying's logo. */
	vault: boolean
}

/** GET /api/config */
export interface ConfigDto {
	/** Absent when the filler was started from a config object rather than a file. */
	configPath?: string
	toml: string
	logLevel: string
	vaultConfigured: boolean
	vaults: VaultToml[]
	sendTokens: Record<string, SendTokenOption[]>
	/**
	 * Registry vault catalog per chain (state machine id) for every chain on the
	 * running network, not only the running ones; the editor disables rows for
	 * chains that are not enabled. Running chains are always present, possibly empty.
	 */
	knownVaults: Record<string, KnownVault[]>
	/** Remote-access summary for the Operations list; absent when the filler has no tunnel. */
	tunnel?: { enabled: boolean; devices: number }
	/**
	 * The order allowlist the filler is holding orders to, for the Operations list to
	 * show and clear. Absent when none is in force, which is every order being accepted.
	 * `users` apply on every chain; `bySource` adds users per source chain (state machine id).
	 */
	allowlist?: { users: string[]; bySource: Record<string, string[]> }
}

/** Where the remote-access tunnel is in its lifecycle. */
export type TunnelState = "disabled" | "connecting" | "connected" | "reconnecting" | "disconnected" | "error"

export interface TunnelDeviceDto {
	/** `SHA256:…` of the device's public key. */
	fingerprint: string
	label: string
	/** Unix milliseconds; 0 for a line added to `authorized_keys` by hand. */
	addedAt: number
	/** Whether a session that logged in with this key is open right now. */
	connected: boolean
	/** False for a kind of key no device may log in with any more, such as RSA. Such a device can only be revoked. */
	canConnect: boolean
}

/** GET /api/tunnel */
export interface TunnelStatusDto {
	enabled: boolean
	/**
	 * True under the desktop app, where remote access is on unless the config
	 * turns it off.
	 */
	enabledByDefault?: boolean
	state: TunnelState
	/** `host:port` of the relay in use. */
	relay: string
	/** Pinned relay host key, once known. */
	relayFingerprint?: string
	/** Public port the relay leased to this simplex; what the phone connects to. */
	port?: number
	connectedAt?: number
	lastError?: string
	/** The embedded SSH server's host key, which the phone must pin. */
	hostFingerprint: string
	/** This simplex's identity toward the relay. */
	operatorFingerprint: string
	devices: TunnelDeviceDto[]
	/** Device sessions open right now. */
	activeConnections: number
	/**
	 * The connection an operator types into their SSH app. Overlaps `port` and
	 * `hostFingerprint` on purpose: this is the block the dashboard renders, so
	 * it stays one shape whether it comes from here or from pairing.
	 */
	connection: TunnelConnectionDto
	/**
	 * The pairing code waiting to be scanned, when there is one: when it lapses,
	 * never the code. It goes when the code is used, cancelled, replaced or
	 * expired, or when the tunnel drops.
	 */
	pairing?: { expiresAt: number }
	/**
	 * Why the last device to present the pairing code could not be paired, when its
	 * key could not be saved. The code still stands. Gone with the next code or device.
	 */
	pairingError?: string
	/** True when this status was read through the tunnel, where remote access cannot be changed. */
	readOnly?: boolean
}

/** Everything a phone's SSH app needs to reach this dashboard. */
export interface TunnelConnectionDto {
	host: string
	/** Absent until the relay has leased a port. */
	port?: number
	username: string
	/** The embedded SSH server's host key, which the phone pins. */
	hostFingerprint: string
	/** `-L` argument: local port to the UI bind. */
	localForward: string
}

/** POST /api/tunnel/devices: the device whose public key was just paired. */
export interface TunnelNewDeviceDto {
	device: TunnelDeviceDto
	publicKey: string
	connection: TunnelConnectionDto
}

/**
 * POST /api/tunnel/pairing. A code for a device that pairs by scanning: the
 * device makes its own key and pairs it by logging in with the code, so no
 * key is typed or shown anywhere.
 */
export interface TunnelPairingCodeDto {
	/** Unix milliseconds after which the code pairs nothing. Also what `DELETE` names the code by. */
	expiresAt: number
	/** How long the code had left when it was issued, for a countdown on a clock that is not the solver's. */
	expiresInMs: number
	/**
	 * The text to show as a QR code: where the solver is reached, its host key
	 * fingerprint, and a token that pairs one key, once. Returned here only.
	 */
	code: string
}
