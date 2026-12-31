import { EventEmitter } from "node:events"
import type { VaultSweepResult } from "@/funding/vault/VaultFundingPlanner"
import type { HexString, Order, TokenInfo } from "@hyperbridge/sdk"
import { bootFiller, type FillerRuntime } from "@/core/boot"
import { formatChainKey } from "@/config/interpolated-curve"
import { assertOneNetworkForDefaultOrderbook } from "@/config/defaults"
import type { AssetDefinition } from "@/config/asset-registry"
import { assertConfirmationCoverage, validateRebalancingConfig, type VaultToml } from "@/config/filler-toml"
import type { ChainConfirmationPolicy, FillerTomlConfig, RebalancingConfig } from "@/config/filler-toml"
import { resolveChainConfigs, validateRpcUrls, type AllowlistConfig } from "@/services/FillerConfigService"
import { assertBundlersServeEntryPoint } from "@/services/bundler-preflight"
import { fundingShortfall } from "@/services/chain-funding"
import { readChainFunding } from "@/services/read-chain-funding"
import { chainByChainId, nativeTokenSymbol } from "@/cli/init/chains"
import { LoggerContext, type Logger, type LogLevel, type LogSink } from "@/services/Logger"
import type {
	ActivityEvent,
	BidStats,
	LimitOrderFill,
	LimitOrderFillRecord,
	SimplexDataStore,
	StoredBid,
	WalletTx,
} from "@/data/types"
import { patchRuntimeState } from "@/data/state"
import { MemoryDataStore } from "@/data/memory"
import { EscrowRedemptionPoller } from "@/data/escrow-redemptions"
import { OrderScanner as OrderScannerImpl } from "@/scanner/order-scanner"
import type { OrderScanner } from "@/scanner/types"
import type { LimitOrder, LimitOrderFilter } from "@/data/types"
import { IndexerInventory } from "@/data/indexer-inventory"
import { inventoryOf, parseUtc } from "@/data/inventory"
import {
	type InventoryOutflow,
	type InventoryRecord,
	inventoryInstants,
	type Profitability,
	type ProfitPeriod,
	summarizeProfit,
} from "@/orderbook/profitability"
import type {
	CancelledLimitOrder,
	CreateLimitOrderRequest,
	LimitOrderService,
	PostedLimitOrder,
} from "@/orderbook/limit-orders"
import type {
	Book,
	ChainInfo,
	TokenMinSize,
	OrderbookFilters,
	OrderbookLevelOrder,
	OrderbookLevelQuery,
	OrderbookSnapshot,
} from "@/orderbook/types"
import type { BalanceSnapshot } from "@/services/BalanceProvider"
import type { Signer } from "@/services/wallet"

/** Configuration for a filler. The same shape the TOML file parses into. */
export type SimplexConfig = FillerTomlConfig

export interface SimplexOptions {
	config: SimplexConfig
	/**
	 * How this solver signs — bids, UserOperations, EIP-7702 delegation and every
	 * transaction it sends. Required unless every chain is watch-only.
	 *
	 * {@link Signer} is an interface, not a menu: `privateKeySigner`,
	 * `secretPhraseSigner`, `turnkeySigner` and `mpcVaultSigner` are the
	 * implementations that ship here,
	 * `viemSigner` adapts any viem account (a `toAccount` wrapper around an HSM or
	 * a remote signing service included), and anything else that satisfies the
	 * interface works the same way.
	 *
	 * ```ts
	 * const simplex = await Simplex.start({ config, signer: privateKeySigner(key) })
	 * ```
	 */
	signer?: Signer
	/**
	 * Persistence backend. Defaults to an in-process store that is lost on exit —
	 * fine for tests and watch-only observers, but a filler that submits bids
	 * should pass a durable one (`SqliteDataStore` from
	 * `@hyperbridge/simplex/sqlite`, or your own). A lost bid record is a
	 * Hyperbridge deposit nobody retracts.
	 */
	data?: SimplexDataStore
	/**
	 * Where this config was loaded from, if anywhere. Informational — it is
	 * surfaced in logs and to the bundled dashboard, which does write the file.
	 * The library itself never writes it: persisting a runtime edit is what
	 * `onConfigChange` is for, and without that handler edits apply live but do
	 * not survive a restart.
	 */
	configPath?: string
	/** Forces watch-only on every chain, whatever the config says. */
	watchOnly?: boolean
	/**
	 * Where to send log records, one NDJSON line per record. Anything
	 * Writable-shaped works: `process.stdout`, a file stream, a socket, a
	 * `pino-pretty` transform, or an object that forwards into your own logger.
	 *
	 * Omit it and the filler logs nothing. A library writing to its host's stdout
	 * uninvited is the host's problem to clean up, so silence is the default.
	 */
	logger?: LogSink
	/**
	 * Gateway events for this filler.
	 *
	 * Build one with `OrderScanner.create({ chains })` and pass the same instance to
	 * every filler that should share it — that is how N fillers cost one chain's
	 * worth of RPC instead of N. The scanner is yours: closing it is your call, and
	 * `stop()` leaves it running.
	 *
	 * Omit it and the filler builds a private scanner from `config.chains` and
	 * closes it on `stop()`. Nothing is ever shared implicitly.
	 */
	orderScanner?: OrderScanner
	/**
	 * Called after any mutation that changes the effective config, so a host can
	 * persist it however it likes.
	 */
	onConfigChange?(config: SimplexConfig): void | Promise<void>
}

/**
 * Events a running filler emits. Every order event names the order by its `commitment`, the hash the
 * gateway and the indexer know it by, and every transaction hash is `txHash`.
 */
export interface SimplexEvents {
	/**
	 * An order was placed on a chain this filler runs. `blockHash` is the block the scanner read the
	 * placement from; a cross-chain order is only filled while a quorum still places its transaction there.
	 */
	"order:detected": { commitment: HexString; order: Order; txHash: string; blockHash: string }
	/** The filler passed on an order, and why. */
	"order:skipped": { commitment: HexString; reason: string }
	/**
	 * We bid on an order. `success` means Hyperbridge or the orderbook holds the bid, which is an offer the
	 * swapper's side may or may not take; `order:filled` says when one is. On failure `error` says why,
	 * including a signer that refused to sign. `volumeUsd` and `profitUsd` are what the order's placed bids are
	 * worth. An order priced by several limit orders gets one bid each, and only its first placed bid carries
	 * them, so summing `order:bid` events counts each order once.
	 */
	"order:bid": { commitment: HexString; success: boolean; error?: string; volumeUsd?: number; profitUsd?: number }
	/** How long one phase of handling an order took. */
	"order:timing": {
		commitment: HexString
		phase: "evaluation" | "confirmation" | "queue_wait" | "execution"
		durationSec: number
	}
	/**
	 * One of our bids executed: the destination chain's gateway recorded a fill credited to this solver.
	 * `outputs` is what we paid on `chainId`, and `inputs` is the order's escrow the fill claims. `complete`
	 * is false for a partial fill. The escrow itself is reported by `order:redeemed`.
	 */
	"order:filled": {
		commitment: HexString
		chainId: number
		txHash?: HexString
		outputs: TokenInfo[]
		inputs: TokenInfo[]
		complete: boolean
	}
	/**
	 * Another solver completed an order we had a live bid on, so our bids on it can no longer execute and
	 * are being retracted. `filler` is the solver that won. A rival's partial fill leaves the order open,
	 * so it is not a loss.
	 */
	"order:lost": { commitment: HexString; chainId: number; filler: string; txHash?: HexString }
	/**
	 * A fill of ours was paid: the order's escrow was released to this solver on its source chain, and
	 * `inputs` are what was released. For a same-chain fill that is the fill's own transaction. For a
	 * cross-chain fill it is when Hyperbridge delivered the fill's `RedeemEscrow` message, minutes or hours
	 * later. A partial fill releases its share, so an order can be redeemed more than once. Read from the
	 * Hyperbridge indexer every 30 seconds, starting when the first listener is added, from a cursor kept
	 * in the data store. With a persistent store, a release that landed while the solver was down is
	 * reported when it is back; with the default in-memory store, each start begins at that moment. A
	 * release no listener received is read again. Delivery is at-least-once, and one transaction can
	 * release several escrows: de-duplicate on `releaseId`.
	 */
	"order:redeemed": {
		commitment: HexString
		chainId: number
		txHash: HexString
		inputs: TokenInfo[]
		/** The indexer's id for this release, unique across releases. */
		releaseId: string
	}
	rebalance: { success: boolean; transferCount?: number; executedCount?: number; error?: string }
	activity: ActivityEvent
	"limit-order:posted": { order: LimitOrder }
	"limit-order:rejected": { order: LimitOrder; code: string; message: string }
	"limit-order:cancelled": { order: LimitOrder }
	/**
	 * The order was worked down and went back on the book at its new size. A fill does
	 * this, and so does a correction to the solver account's on-chain tally, for which
	 * no fill is recorded. `delivered` is what the order went down by either way.
	 */
	"limit-order:resized": { order: LimitOrder; delivered: string }
	/**
	 * The order went under the orderbook's dust floor, so it is done. A fill takes it
	 * there, and so does a correction to the solver account's on-chain tally, for which
	 * no fill is recorded.
	 */
	"limit-order:filled": { order: LimitOrder }
}

/** One public event and its payload, as a pair the compiler keeps together. */
type PublicEvent = { [E in keyof SimplexEvents]: [E, SimplexEvents[E]] }[keyof SimplexEvents]

// biome-ignore lint/suspicious/noExplicitAny: the filler's internal monitor events carry untyped payloads
type MonitorPayload = any

/**
 * Each internal monitor event and the public event it becomes. The internal names and payloads are
 * the activity feed's too, so they stay as they are; only what a host sees is shaped here.
 */
export const PUBLIC_EVENTS: Record<string, (payload: MonitorPayload) => PublicEvent> = {
	newOrder: (p) => [
		"order:detected",
		{ commitment: p.order.id, order: p.order, txHash: p.transactionHash, blockHash: p.blockHash },
	],
	orderSkipped: (p) => ["order:skipped", { commitment: p.orderId, reason: p.reason }],
	orderTiming: (p) => ["order:timing", { commitment: p.orderId, phase: p.phase, durationSec: p.durationSec }],
	orderExecuted: (p) => [
		"order:bid",
		{ commitment: p.orderId, success: p.success, error: p.error, volumeUsd: p.volumeUsd, profitUsd: p.profitUsd },
	],
	orderFilledOnChain: (p) => [
		"order:filled",
		{
			commitment: p.commitment,
			chainId: p.chainId,
			txHash: p.transactionHash,
			outputs: p.outputs,
			inputs: p.inputs,
			complete: p.complete,
		},
	],
	orderLost: (p) => [
		"order:lost",
		{ commitment: p.commitment, chainId: p.chainId, filler: p.filler, txHash: p.txHash },
	],
	rebalanceExecuted: (p) => ["rebalance", p],
}

// ===========================================================================
// Views
// ===========================================================================

export interface ChainView {
	chainId: number
	stateMachineId: string
	rpcUrls: string[]
	/** Hyperbridge's bundler the chain fills through, empty where it runs none. */
	bundlerUrl: string
	watchOnly: boolean
}

export interface ChainInput {
	rpcUrls: string[]
	watchOnly?: boolean
	/**
	 * Required for chains with no built-in confirmation curve (testnets and
	 * anything outside Ethereum, BSC, Polygon, Base, Arbitrum and Unichain).
	 * Without one, cross-chain orders sourced there would throw per order.
	 */
	confirmationPolicy?: ChainConfirmationPolicy
}

export interface SimplexStatus {
	paused: boolean
	/** The solver's EVM account — the same value as `simplex.address`. */
	address: HexString
	startedAt: number
	uptimeSec: number
	chains: number[]
	watchOnly: Record<number, boolean>
}

// ===========================================================================
// Controllers
// ===========================================================================

/**
 * The operator's limit orders: what simplex offers to pay, and what the
 * orderbook advertises on its behalf.
 *
 * They are posted to the configured `[orderbook] url`, or without one to the
 * HyperFX orderbook for the network the chains are on.
 */
export class LimitOrderController {
	private indexed?: IndexerInventory

	constructor(
		private runtime: FillerRuntime,
		private emit: LimitOrderEmitter,
	) {}

	private get service(): LimitOrderService {
		const service = this.runtime.limitOrders
		if (!service) {
			throw new Error("Limit orders are unavailable: this filler has no limit order service")
		}
		return service
	}

	list(filter?: LimitOrderFilter): Promise<LimitOrder[]> {
		return this.service.list(filter)
	}

	get(id: string): Promise<LimitOrder | null> {
		return this.service.get(id)
	}

	/**
	 * One limit order with its fills and the bids it priced, newest first.
	 *
	 * What makes `remaining` explicable: a size that shrank is the sum of the fills
	 * behind it, and the operator can see which ones. Fills are recorded when they
	 * settle, so they outlive the resize and repost each one causes.
	 */
	async withFills(id: string): Promise<{ order: LimitOrder; fills: LimitOrderFill[]; bids: StoredBid[] } | null> {
		const order = await this.service.get(id)
		if (!order) return null
		const [fills, bids] = await Promise.all([
			this.runtime.data.limitOrders.fills(id),
			this.runtime.data.bids.byLimitOrder(id),
		])
		return { order, fills, bids }
	}

	/** Every fill of every limit order, oldest first, each with its order's terms and the swap it settled. */
	fillHistory(): Promise<LimitOrderFillRecord[]> {
		return this.runtime.data.limitOrders.fillHistory()
	}

	/**
	 * What the operator's buys and sells earned over `period`, bucketed on a clock
	 * `tzOffsetMinutes` behind UTC.
	 *
	 * Profit is the change the period's fills made to what the solver holds, and
	 * it is compared with the inventory the period began with. That inventory
	 * comes from the stored snapshots and, when the balances have been read in
	 * full, from what is held now, each carried to the period's start by what
	 * moved between. The indexer says what moved, deposits and withdrawals
	 * included, wherever it has followed the solver; elsewhere the fills and
	 * sends on record stand in. It answers whether or not an orderbook is
	 * configured, and whether or not the indexer does.
	 */
	async profitability(period: ProfitPeriod, tzOffsetMinutes = 0): Promise<Profitability> {
		const now = Date.now()
		const { data, balanceProvider } = this.runtime
		// Every snapshot is read: there is one a day, and which of them a period needs depends
		// on where its buckets start.
		const [fills, snapshots, ledger] = await Promise.all([
			data.limitOrders.fillHistory(),
			data.inventory.since(new Date(0)),
			data.activity.walletTxs(500),
		])

		const inventory: InventoryRecord[] = snapshots.map((snapshot) => ({
			at: parseUtc(snapshot.takenAt),
			balances: snapshot.balances,
		}))
		const held = inventoryOf(balanceProvider.getSnapshot())
		if (held) inventory.push({ at: now, balances: held, live: true })

		// A sweep or a redeem moves tokens between the wallet and a vault, both of which are
		// inventory. Only a send takes them out of it.
		const outflows: InventoryOutflow[] = []
		for (const tx of ledger) {
			const amount = Number(tx.amount)
			if (tx.kind === "send" && tx.token && Number.isFinite(amount) && amount > 0) {
				outflows.push({ at: tx.ts, symbol: tx.token, amount })
			}
		}

		const instants = inventoryInstants(fills, { period, now, tzOffsetMinutes, inventory })
		const readings = await this.indexerInventory().at(instants, now)
		return summarizeProfit(fills, { period, now, tzOffsetMinutes, inventory, outflows, readings })
	}

	/** One reader for the life of the filler, so the readings it has already fetched are kept. */
	private indexerInventory(): IndexerInventory {
		this.indexed ??= new IndexerInventory({
			indexerUrl: this.runtime.indexerUrl,
			solver: this.runtime.fillerAddress,
			describeToken: this.runtime.describeToken,
			logger: this.runtime.loggers.get("inventory"),
		})
		return this.indexed
	}

	/** The books the orderbook lists, the smallest payout each token may carry, and its tokens per chain. */
	books(): Promise<{ books: Book[]; minOrderSizes: TokenMinSize[]; chains: ChainInfo[] }> {
		return this.service.books()
	}

	/** Public bids and asks across solvers, optionally restricted to a route. */
	orderbookSnapshot(book: string, filters: OrderbookFilters = {}): Promise<OrderbookSnapshot | null> {
		return this.service.orderbookSnapshot(book, filters)
	}

	/** Every solver's order behind one public price level. */
	orderbookLevelOrders(book: string, level: OrderbookLevelQuery): Promise<OrderbookLevelOrder[] | null> {
		return this.service.orderbookLevelOrders(book, level)
	}

	/** Creates the order, posts it, and reports what the orderbook made of it. */
	async create(request: CreateLimitOrderRequest): Promise<PostedLimitOrder> {
		const posted = await this.service.create(request)
		if (posted.result.kind === "rejected" || posted.result.kind === "failed") {
			this.emit("limit-order:rejected", {
				order: posted.order,
				code: posted.result.code,
				message: posted.result.message,
			})
		} else {
			this.emit("limit-order:posted", { order: posted.order })
		}
		return posted
	}

	async cancel(id: string): Promise<CancelledLimitOrder> {
		const cancelled = await this.service.cancel(id)
		// The cancel withdraws the price from the book, but bids it already priced would
		// still pay out at it. Retracting them never fails the cancel: errors are logged,
		// and the stale-bid sweep is the backstop.
		await this.runtime.intentFiller.retractBidsForLimitOrder(id)
		this.emit("limit-order:cancelled", { order: cancelled.order })
		return cancelled
	}
}

/** How the controller publishes an outcome on the `Simplex` it belongs to. */
type LimitOrderEmitter = <
	E extends
		| "limit-order:posted"
		| "limit-order:rejected"
		| "limit-order:cancelled"
		| "limit-order:resized"
		| "limit-order:filled",
>(
	event: E,
	payload: SimplexEvents[E],
) => void

/** The chain set of the running filler. */
export class ChainController {
	/**
	 * Serialises mutations.
	 *
	 * Every method here awaits an RPC probe partway through, and `resolvedChains`
	 * is index-aligned with `config.chains`. Two overlapping calls would splice
	 * against indexes the other had already shifted, silently pairing a chain with
	 * another's endpoints.
	 */
	private queue = Promise.resolve()

	constructor(
		private runtime: FillerRuntime,
		private persist: () => void | Promise<void>,
		/** The scanner this solver reads from, whoever built it. */
		private scanner: OrderScanner,
		/** Whether this solver built it, and may therefore edit it. */
		private ownsScanner: boolean,
	) {}

	private serialise<T>(work: () => Promise<T>): Promise<T> {
		const result = this.queue.then(work, work)
		// Keep the chain alive past a rejection so one failed edit does not wedge
		// every later one.
		this.queue = result.then(
			() => undefined,
			() => undefined,
		)
		return result
	}

	list(): ChainView[] {
		return this.runtime.resolvedChains.map((chain) => ({
			chainId: chain.chainId,
			stateMachineId: formatChainKey(chain.chainId),
			rpcUrls: [...chain.rpcUrls],
			bundlerUrl: chain.bundlerUrl ?? "",
			watchOnly: this.runtime.intentFiller.getWatchOnly()[chain.chainId] === true,
		}))
	}

	/**
	 * Adds a chain to the running filler — no restart.
	 *
	 * The endpoints are probed and the chain id read back from them before
	 * anything is mutated, so a wrong or unreachable RPC is rejected rather than
	 * half-applied. Confirmation coverage is asserted for the same reason: a
	 * chain scanning without a curve drops every cross-chain order sourced on it.
	 */
	async add(chain: ChainInput): Promise<ChainView> {
		return this.serialise(async () => {
			validateRpcUrls(chain.rpcUrls)

			const [resolved] = await resolveChainConfigs([{ rpcUrls: chain.rpcUrls }])
			const { chainId } = resolved
			const { configService, config, intentFiller } = this.runtime

			if (configService.getConfiguredChainIds().includes(chainId)) {
				throw new Error(`Chain ${chainId} is already configured`)
			}
			// Boot refuses the same mix, so a chain added here would otherwise post to the wrong
			// orderbook now and stop the solver from starting next time.
			assertOneNetworkForDefaultOrderbook(
				[...configService.getConfiguredChainIds(), chainId],
				config.orderbook?.url,
			)

			const confirmationPolicies = { ...(config.confirmationPolicies ?? {}) }
			if (chain.confirmationPolicy) confirmationPolicies[String(chainId)] = chain.confirmationPolicy
			// Throws when the chain has neither a built-in default nor a supplied curve,
			// and hands back the resolved set so the curve can be installed live below.
			const resolvedPolicy = assertConfirmationCoverage(confirmationPolicies, [
				...configService.getConfiguredChainIds(),
				chainId,
			])

			// Decided before anything is mutated. The scanner has to carry the chain
			// before the monitor can match it; one this solver built it may extend, but
			// the caller's is theirs. This check used to sit *below* the two mutations
			// that follow, so refusing a supplied scanner still left the chain in the
			// config service — invisible to `list()`, "already configured" on retry,
			// and written into the persisted config by the next watch-only sync.
			const inScanner = this.scanner.chains().includes(chainId)
			if (!inScanner && !this.ownsScanner) {
				throw new Error(
					`Chain ${chainId} is not in the order scanner. This solver was started with a scanner you ` +
						`own — add the chain to it with scanner.addChain(...) before adding it here.`,
				)
			}

			// A solver started without a signer holds only a throwaway key: it can
			// observe a new chain, never fill on one.
			if (this.runtime.signerless && chain.watchOnly === false) {
				throw new Error(
					`Chain ${chainId} cannot be added as filling: this solver was started without a signer. ` +
						"Restart with `signer` to fill.",
				)
			}

			// A watch-only run must not start filling on a chain added later either: the
			// override (or a global TOML `watchOnly = true`) is what the operator asked
			// for, and letting an explicit `watchOnly: false` through would put a chain to
			// work mid-observe.
			if (this.runtime.globalWatchOnly && chain.watchOnly === false) {
				throw new Error(
					`Chain ${chainId} cannot be added as filling: this solver runs watch-only ` +
						"(--watch-only or simplex.watchOnly = true). Restart without it to fill.",
				)
			}

			// A filler the operator put in watch-only must not start filling on a chain
			// added later, and a signerless observer never fills at all.
			// `chain.watchOnly` still wins when given explicitly (checked above).
			const watchOnly = chain.watchOnly ?? (this.runtime.signerless || this.runtime.globalWatchOnly)
			await assertBundlersServeEntryPoint([resolved], configService, { watchOnly: { [chainId]: watchOnly } })

			configService.addChain(resolved)
			if (watchOnly) intentFiller.setWatchOnly(chainId, true)

			try {
				if (!inScanner) {
					await this.scanner.addChain({ rpcUrls: chain.rpcUrls, chainId })
				}
				// Drop anything cached from a previous life of this chain id, or the
				// clients keep pointing at whatever endpoints it had before.
				this.runtime.chainClientManager.invalidate(formatChainKey(chainId))
				await intentFiller.addChain(configService.getChainConfig(formatChainKey(chainId)))
			} catch (error) {
				// Roll back so a failed add cannot leave a chain that reads as
				// configured but is not being scanned. The scanner add is inside the try
				// for the same reason: bad endpoints on an owned scanner used to throw
				// past this block, leaving exactly the state it exists to prevent.
				configService.removeChain(chainId)
				if (watchOnly) intentFiller.clearWatchOnly(chainId)
				if (this.ownsScanner) await this.scanner.removeChain(chainId).catch(() => {})
				throw error
			}

			// Without this the engine has no curve for the chain and every cross-chain
			// order sourced on it throws per order and is swallowed as a generic error.
			const curve = confirmationPolicies[String(chainId)]
			if (curve) this.runtime.confirmationPolicy.add(chainId, curve)
			else if (!this.runtime.confirmationPolicy.has(chainId)) {
				// assertConfirmationCoverage passed, so a built-in default covers this
				// chain; copy it across from the set it just resolved.
				this.runtime.confirmationPolicy.adopt(chainId, resolvedPolicy)
			}

			this.runtime.resolvedChains.push(resolved)
			config.chains = [...config.chains, { rpcUrls: chain.rpcUrls }]
			if (Object.keys(confirmationPolicies).length > 0) config.confirmationPolicies = confirmationPolicies
			// Persist only what the operator asked for. `watchOnly` above also folds in the
			// global override, which is transient: writing that would mark the chain
			// watch-only for a later override-free run. Signerless stays, because such a boot
			// needs every chain watch-only.
			this.syncWatchOnlyToConfig({ chainId, watchOnly: chain.watchOnly ?? this.runtime.signerless })

			await this.persist()
			return this.list().find((row) => row.chainId === chainId)!
		})
	}

	/**
	 * Removes a chain. In-flight fills on it are drained first.
	 *
	 * Refuses while a vault still names the chain — vaults hydrate per chain at
	 * boot, and one left behind would fail the next start.
	 */
	async remove(chainId: number): Promise<void> {
		return this.serialise(async () => {
			const { config, configService, intentFiller } = this.runtime
			const chainKey = formatChainKey(chainId)

			if (config.vault?.vaults?.some((vault) => vault.chain === chainKey)) {
				throw new Error(`${chainKey} still holds a vault entry — remove it from the vault treasury first`)
			}

			const index = this.runtime.resolvedChains.findIndex((chain) => chain.chainId === chainId)
			if (index < 0) throw new Error(`Chain ${chainId} is not configured`)

			await intentFiller.removeChain(chainId)
			if (this.ownsScanner) await this.scanner.removeChain(chainId)
			configService.removeChain(chainId)
			this.runtime.confirmationPolicy.remove(chainId)
			this.runtime.chainClientManager.invalidate(chainKey)
			this.runtime.resolvedChains.splice(index, 1)
			config.chains = config.chains.filter((_, i) => i !== index)
			this.syncWatchOnlyToConfig({ chainId, watchOnly: false })

			await this.persist()
		})
	}

	/**
	 * Repoints a chain at new RPC endpoints without a restart.
	 *
	 * The new endpoints are probed first, then the cached viem clients are
	 * dropped and the scanner rebuilt from its existing cursor — so the swap
	 * leaves no gap in the scanned block range.
	 */
	async setRpcUrls(chainId: number, rpcUrls: string[]): Promise<void> {
		return this.serialise(async () => {
			validateRpcUrls(rpcUrls)
			const index = this.runtime.resolvedChains.findIndex((chain) => chain.chainId === chainId)
			if (index < 0) throw new Error(`Chain ${chainId} is not configured`)

			// Probe before mutating: an endpoint answering for another chain would
			// otherwise silently feed this scanner the wrong chain's logs.
			const [probed] = await resolveChainConfigs([{ rpcUrls }])
			if (probed.chainId !== chainId) {
				throw new Error(`Those endpoints answer for chain ${probed.chainId}, not ${chainId}`)
			}

			if (!this.ownsScanner) {
				throw new Error(
					`Endpoints for chain ${chainId} belong to the order scanner you supplied — change them there, ` +
						`so the other solvers reading it are not repointed underneath them.`,
				)
			}

			const chainKey = formatChainKey(chainId)
			this.runtime.configService.setRpcUrls(chainId, rpcUrls)
			this.runtime.chainClientManager.invalidate(chainKey)
			// Swap the scan loop's endpoints in place, then rebuild the monitor's view
			// of it. Not remove-then-add: that would drop the cursor and restart from
			// the head, skipping every block since the last scan.
			await this.scanner.setRpcUrls(chainId, rpcUrls)
			await this.runtime.intentFiller.monitor.rebuildChain(chainId)

			this.runtime.resolvedChains[index].rpcUrls = rpcUrls
			this.runtime.config.chains[index].rpcUrls = rpcUrls
			await this.persist()
		})
	}

	/** Monitor without filling. Takes effect on the next order. */
	async setWatchOnly(chainId: number, watchOnly: boolean): Promise<void> {
		return this.serialise(async () => {
			// Boot admits a signerless start only because every chain is watch-only;
			// letting this call undo that would put a throwaway key to work filling.
			if (!watchOnly && this.runtime.signerless) {
				throw new Error(
					"Watch-only cannot be disabled: this solver was started without a signer. Restart with `signer` to fill.",
				)
			}
			// A global watch-only (`--watch-only` or a TOML `simplex.watchOnly = true`) is the
			// operator's decision for the whole run; clearing one chain's flag here would let
			// it fill mid-observe.
			if (!watchOnly && this.runtime.globalWatchOnly) {
				throw new Error(
					"Watch-only cannot be disabled: this solver runs watch-only (--watch-only or " +
						"simplex.watchOnly = true). Restart without it to fill.",
				)
			}
			if (!watchOnly) {
				const chain = this.runtime.resolvedChains.find((resolved) => resolved.chainId === chainId)
				if (chain) await assertBundlersServeEntryPoint([chain], this.runtime.configService)
			}
			// A chain that was watch-only at boot was never delegated or marked, so
			// opening it must find out now. Marked before the flag flips, so no order
			// slips through in between.
			if (!watchOnly) await this.runtime.intentFiller.guardDelegation(chainId)
			this.runtime.intentFiller.setWatchOnly(chainId, watchOnly)
			this.syncWatchOnlyToConfig({ chainId, watchOnly })
			await this.persist()
		})
	}

	/**
	 * Enables fills on a running chain now: delegates the wallet to the SolverAccount there,
	 * so it fills without a restart, and clears any watch-only flag. Rejects while the wallet
	 * lacks the gateway fee token or the native the paymaster's one-time setup needs.
	 */
	async enableFills(chainId: number): Promise<void> {
		return this.serialise(async () => {
			if (this.runtime.signerless) {
				throw new Error(
					"Fills cannot be enabled: this solver was started without a signer. Restart with `signer` to fill.",
				)
			}
			// A watch-only run (`--watch-only` or a TOML `simplex.watchOnly = true`) delegates
			// nothing: enabling fills here would clear the chain's in-memory flag and bid from
			// an undelegated account.
			if (this.runtime.globalWatchOnly) {
				throw new Error(
					"Fills cannot be enabled: this solver runs watch-only (--watch-only or " +
						"simplex.watchOnly = true). Restart without it to fill.",
				)
			}
			const chain = this.runtime.resolvedChains.find((resolved) => resolved.chainId === chainId)
			const label = chainByChainId(chainId)?.label ?? `Chain ${chainId}`
			if (!chain) throw new Error(`${label} is not running yet; restart the filler to add it`)

			const key = formatChainKey(chainId)
			const funding = await readChainFunding(
				this.runtime.chainClientManager.getPublicClient(key),
				this.runtime.configService,
				this.runtime.fillerAddress,
				key,
			)
			const shortfall = fundingShortfall(funding, nativeTokenSymbol(chainId))
			if (shortfall) throw new Error(`The filler wallet needs ${shortfall} on ${label} before it can fill there`)

			await assertBundlersServeEntryPoint([chain], this.runtime.configService)
			await this.runtime.intentFiller.enableFills(chainId)
			if (this.runtime.intentFiller.getWatchOnly()[chainId]) {
				this.runtime.intentFiller.setWatchOnly(chainId, false)
				this.syncWatchOnlyToConfig({ chainId, watchOnly: false })
				await this.persist()
			}
		})
	}

	/**
	 * Writes watch-only edits back into the config. A global boolean is left alone —
	 * expanding it per chain changes how the config validates.
	 *
	 * `changed` is the chain just added, removed or toggled, and its new value. It only
	 * matters under the `--watch-only` override: there the in-memory snapshot marks every
	 * chain, and writing it back would make one run permanent for every later run.
	 * Instead only the edited chain is applied — its key deleted when it stops being
	 * watch-only, kept as an explicit flag otherwise — so the override itself never lands
	 * in the file and a later override-free run sees what it would have anyway.
	 */
	private syncWatchOnlyToConfig(changed?: { chainId: number; watchOnly: boolean }): void {
		// Only a standing global `true` stays global; an explicit `false` expands, so a
		// per-chain edit is actually written back instead of silently dropped.
		if (this.runtime.config.simplex.watchOnly === true) return

		if (this.runtime.globalWatchOnly) {
			if (!changed) return
			const existing = this.runtime.config.simplex.watchOnly
			const perChain: Record<string, boolean> =
				typeof existing === "object" && existing !== null ? { ...existing } : {}
			// Both spellings boot accepts, so a change does not leave a duplicate key behind.
			delete perChain[String(changed.chainId)]
			delete perChain[formatChainKey(changed.chainId)]
			if (changed.watchOnly) perChain[String(changed.chainId)] = true
			this.runtime.config.simplex.watchOnly = Object.keys(perChain).length > 0 ? perChain : undefined
			return
		}

		const perChain = Object.entries(this.runtime.intentFiller.getWatchOnly())
			.filter(([, value]) => value === true)
			.map(([chainId]) => [chainId, true] as const)
		this.runtime.config.simplex.watchOnly = perChain.length > 0 ? Object.fromEntries(perChain) : undefined
	}
}

/** ERC-4626 treasury vaults the filler sources fills from and sweeps into. */
export class VaultController {
	constructor(
		private runtime: FillerRuntime,
		private persist: () => void | Promise<void>,
	) {}

	list(): VaultToml[] {
		return [...(this.runtime.config.vault?.vaults ?? [])]
	}

	/** Hydration-level validation without touching the live venue. */
	preflight(vaults: VaultToml[]): Promise<void> {
		return this.runtime.vaultPreflight(vaults)
	}

	/** Replaces the vault set and re-hydrates the shared venue. */
	async set(vaults: VaultToml[], options?: { sweepIntervalMs?: number }): Promise<void> {
		const venue = this.runtime.vaultVenue
		if (!venue) throw new Error("This filler was started without a vault treasury")

		const vaultsByChain: Record<string, VaultToml[]> = {}
		for (const row of vaults) {
			;(vaultsByChain[row.chain] ??= []).push(row)
		}
		await venue.reconfigure({
			vaultsByChain: Object.fromEntries(
				Object.entries(vaultsByChain).map(([chain, rows]) => [
					chain,
					rows.map((row) => ({
						vault: row.vault,
						threshold: row.threshold,
						minBalance: row.minBalance,
						redeemOnShutdown: row.redeemOnShutdown,
					})),
				]),
			),
			sweepIntervalMs: options?.sweepIntervalMs ?? this.runtime.config.vault?.sweepIntervalMs,
		})

		this.runtime.config.vault = {
			...this.runtime.config.vault,
			vaults,
			sweepIntervalMs: options?.sweepIntervalMs ?? this.runtime.config.vault?.sweepIntervalMs,
		}
		await this.persist()
	}

	/**
	 * Deposits wallet balance above each vault's threshold, down to its floor. The result says what
	 * was submitted and, for every vault left alone, why — `deposits-closed` means the wallet is
	 * over its trigger but the vault reports `maxDeposit(solver) == 0`.
	 */
	sweepNow(): Promise<VaultSweepResult> {
		const venue = this.runtime.vaultVenue
		if (!venue) throw new Error("This filler was started without a vault treasury")
		return venue.sweepExcessToVault()
	}

	/** Unwinds every position back to its underlying asset. */
	redeemAll(): Promise<void> {
		const venue = this.runtime.vaultVenue
		if (!venue) throw new Error("This filler was started without a vault treasury")
		return venue.redeemAll()
	}
}

/** Symbol-to-address resolution for the configured chains. */
export class AssetController {
	constructor(
		private runtime: FillerRuntime,
		private persist: () => void | Promise<void>,
	) {}

	/**
	 * Registers custom tokens. Existing symbols cannot be redefined — repointing
	 * a symbol under a running market would silently redirect its fills.
	 */
	async add(defs: Record<string, AssetDefinition>): Promise<void> {
		this.runtime.assetRegistry.addAssets(defs)
		this.runtime.config.assets = { ...(this.runtime.config.assets ?? {}), ...defs }
		await this.persist()
	}

	/** Contract address of a symbol on a chain, or null when not deployed there. */
	resolve(symbol: string, chain: string): HexString | null {
		return this.runtime.assetRegistry.getAddress(symbol, chain)
	}
}

/** Filler wallet: balances, outbound transfers, history. */
export class WalletController {
	constructor(private runtime: FillerRuntime) {}

	get address(): HexString {
		return this.runtime.fillerAddress
	}

	/** Last refreshed snapshot; `updatedAt` is null until the first refresh lands. */
	balances(): BalanceSnapshot {
		return this.runtime.balanceProvider.getSnapshot()
	}

	/** Outbound transfer. Vault shares are redeemed to the recipient. */
	send(params: { chain: string; token: string; amount: string; to: HexString }): Promise<{
		txHash: string
		sponsored: boolean
		redeemed: boolean
	}> {
		return this.runtime.tokenSender.send(params)
	}

	/** Operator sends, vault sweeps and redeems, newest first. */
	history(limit?: number): Promise<WalletTx[]> {
		return this.runtime.data.activity.walletTxs(limit)
	}
}

/** Cross-chain inventory rebalancing. */
export class RebalanceController {
	constructor(
		private runtime: FillerRuntime,
		private persist: () => void | Promise<void>,
	) {}

	/** Replaces the rebalancing settings; trigger checks read them live. */
	async set(rebalancing: RebalancingConfig | undefined): Promise<void> {
		if (rebalancing) validateRebalancingConfig(rebalancing)
		this.runtime.configService.setRebalancing(rebalancing)
		this.runtime.config.rebalancing = rebalancing
		await this.persist()
	}

	/** Runs a trigger check now instead of waiting for the timer. */
	trigger(): Promise<unknown> {
		const service = this.runtime.rebalancingService
		if (!service) throw new Error("This filler was started without rebalancing configured")
		return service.checkRebalanceTriggers()
	}
}

// ===========================================================================
// Simplex
// ===========================================================================

/**
 * A running Hyperbridge intent filler.
 *
 * Start one with {@link Simplex.start}, which boots every service, delegates the
 * filler account where solver selection is active, and begins scanning the
 * configured chains. The instance is the whole control surface: limit orders,
 * chains, vaults, assets, wallet and rebalancing are reachable as controllers,
 * and everything the filler does is observable through {@link SimplexEvents}.
 *
 * Mutations apply to the live filler and bind on the next order — nothing here
 * needs a restart. They are also written back into the config object this was
 * started with, so `config()` always reflects what is actually running; pass
 * `onConfigChange` to persist that yourself.
 *
 * More than one instance can run in one process. They share no state.
 */
export class Simplex extends EventEmitter {
	readonly chains: ChainController
	readonly vaults: VaultController
	readonly assets: AssetController
	readonly wallet: WalletController
	readonly rebalancing: RebalanceController
	readonly limitOrders: LimitOrderController

	private logger: Logger
	private stopped = false
	private escrowRedemptions?: EscrowRedemptionPoller
	/** Set once `stop` begins, so a listener added while it runs cannot start a poller nobody stops. */
	private escrowRedemptionsClosed = false

	private constructor(
		private runtime: FillerRuntime,
		private options: SimplexOptions,
		/** The scanner this filler built for itself, and must therefore close. */
		private ownedScanners: { orders?: OrderScanner } = {},
	) {
		super()
		this.logger = runtime.loggers.get("simplex")
		const persist = () => this.persistConfig()
		this.chains = new ChainController(runtime, persist, runtime.orderScanner, ownedScanners.orders !== undefined)
		this.vaults = new VaultController(runtime, persist)
		this.assets = new AssetController(runtime, persist)
		this.wallet = new WalletController(runtime)
		this.rebalancing = new RebalanceController(runtime, persist)
		this.limitOrders = new LimitOrderController(runtime, (event, payload) => this.emit(event, payload))
		this.forwardEvents()
		// However the listener is added: `on`, `once`, `addListener`, `prepend*`, or rxjs `fromEvent`.
		super.on("newListener", (event: string | symbol) => {
			if (event === "order:redeemed") this.startEscrowRedemptions()
		})
	}

	/**
	 * Starts reading escrow releases for `order:redeemed`. Nothing else reads them, so they are read only
	 * once a host listens, and a release is counted as read only when a listener was there to receive it.
	 * A solver without a signer runs on a throwaway key that nothing is released to.
	 */
	private startEscrowRedemptions(): void {
		if (this.escrowRedemptions || this.escrowRedemptionsClosed || this.runtime.signerless) return
		this.escrowRedemptions = new EscrowRedemptionPoller({
			indexerUrl: this.runtime.indexerUrl,
			solver: this.runtime.fillerAddress,
			chains: () => this.runtime.resolvedChains.map((chain) => chain.chainId),
			state: this.runtime.data.state,
			logger: this.runtime.loggers.get("escrow-redemptions"),
			deliver: (release) => {
				if (this.listenerCount("order:redeemed") === 0) return false
				const { commitment, chainId, txHash, tokens, releaseId } = release
				try {
					this.emit("order:redeemed", { commitment, chainId, txHash, inputs: tokens, releaseId })
				} catch (err) {
					// A listener heard it and threw. Reading the release again would throw again.
					this.logger.error({ err, event: "order:redeemed" }, "Event listener threw; continuing")
				}
				return true
			},
		})
		this.escrowRedemptions.start()
	}

	/**
	 * Boots a filler and starts it.
	 *
	 * Rejects if the config is invalid, a chain's RPCs are unreachable, or
	 * EIP-7702 delegation fails on every chain — a partially-started filler is
	 * never returned. On success the filler is already scanning.
	 */
	static async start(options: SimplexOptions): Promise<Simplex> {
		// `SimplexConfig` has no signer field — a `[simplex.signer]` block only
		// reaches here on an object parsed from the binary's TOML file, where it is
		// the CLI's business. Resolving it would make the config a second, silent
		// way to choose a key; ignoring it would start a solver on an address the
		// caller did not expect. Say so instead.
		const tomlSigner = (options.config.simplex as { signer?: unknown } | undefined)?.signer
		if (tomlSigner && !options.signer) {
			throw new Error(
				"config.simplex.signer describes a signer but none was passed. Simplex.start takes a Signer " +
					"instance: `signer: await createSigner(config.simplex.signer)`, or build one directly with " +
					"privateKeySigner/secretPhraseSigner/turnkeySigner/mpcVaultSigner/viemSigner.",
			)
		}
		// This filler's own logging destination — not a process-wide one, so two
		// fillers in a process keep their records apart.
		const loggers = new LoggerContext({
			level: options.config.simplex.logging as LogLevel | undefined,
			sink: options.logger,
		})
		// Build a private scanner when none was supplied, and remember that we own
		// it: a caller's scanner outlives this filler and is theirs to close.
		const ownsOrderScanner = !options.orderScanner

		let orderScanner: OrderScanner | undefined
		try {
			// Probed once and handed to the scanner and to boot, which would each probe
			// every endpoint otherwise. Boot tolerates an endpoint that cannot answer.
			const resolvedChains = await resolveChainConfigs(options.config.chains ?? [], {
				loggers,
				tolerateUnreachable: true,
			})
			orderScanner =
				options.orderScanner ??
				(await OrderScannerImpl.create({
					chains: resolvedChains.map(({ chainId, rpcUrls }) => ({ chainId, rpcUrls })),
					loggers,
					// Honour `blockScanIntervalSeconds` on a scanner we build. One the
					// caller supplied carries whatever interval they chose for it.
					scanIntervalSecs: options.config.simplex.blockScanIntervalSeconds,
				}))

			const runtime = await bootFiller(options.config, {
				loggers,
				signer: options.signer,
				scanners: { orders: orderScanner },
				resolvedChains,
				configPath: options.configPath,
				data: options.data ?? new MemoryDataStore(),
				// A store we defaulted is ours to close; one the caller passed is theirs,
				// and may be shared with other solvers.
				ownsData: !options.data,
				watchOnlyOverride: options.watchOnly,
			})
			return new Simplex(runtime, options, {
				orders: ownsOrderScanner ? orderScanner : undefined,
			})
		} catch (error) {
			// A scanner we built has live timers and sockets, and the caller never
			// receives a handle to close them — so a failed start would otherwise keep
			// the host process alive forever. One a caller supplied is theirs; leave it.
			if (ownsOrderScanner) await orderScanner?.close().catch(() => {})
			throw error
		}
	}

	/** Re-emits the filler's internal events under their public names. */
	private forwardEvents(): void {
		for (const [internal, publish] of Object.entries(PUBLIC_EVENTS)) {
			this.runtime.intentFiller.monitor.on(internal, (payload: MonitorPayload) => {
				// Isolated: emit is synchronous, and these events are relayed from inside
				// the fill path. A host listener that throws would otherwise unwind into
				// it and abort a fill mid-flight.
				const [event, shaped] = publish(payload)
				try {
					// A PublicEvent pairs each name with its own payload; the cast only restates that.
					this.emit(event, shaped as never)
				} catch (err) {
					this.logger.error({ err, event }, "Event listener threw; continuing")
				}
			})
		}
		this.runtime.activity.on("event", (row: ActivityEvent) => {
			try {
				this.emit("activity", row)
			} catch (err) {
				this.logger.error({ err, event: "activity" }, "Event listener threw; continuing")
			}
		})
		// A resize or a close is the one change to a limit order the operator did not
		// ask for, so it is the one they most need told about. The service isolates a
		// listener that throws, the same way the fill path does above.
		this.runtime.limitOrders?.listen((event) => {
			if (event.kind === "resized") {
				this.emit("limit-order:resized", { order: event.order, delivered: event.delivered.toString() })
			} else if (event.kind === "filled") {
				this.emit("limit-order:filled", { order: event.order })
				// A fill settled on the filler also retracts, but a close that came from the
				// tally reconciliation did not pass through settlement. The pass is
				// idempotent: its snapshot skips rows that are already retracted.
				void this.runtime.intentFiller.retractBidsForLimitOrder(event.order.id)
			} else if (event.kind === "expired" || event.kind === "rejected") {
				// The order is off the book, but bids it priced still pay out at its price
				// until they are retracted. Never rejects; the sweep is the backstop.
				void this.runtime.intentFiller.retractBidsForLimitOrder(event.order.id)
			}
		})
	}

	// ─── Lifecycle ──────────────────────────────────────────────────────────

	/**
	 * Stops analysing and filling new orders. Monitoring continues and in-flight
	 * fills complete; orders arriving while paused are dropped, not queued.
	 * The pause is persisted, so it survives a restart.
	 */
	async pause(): Promise<void> {
		this.runtime.intentFiller.pause()
		await patchRuntimeState(this.runtime.data.state, { paused: true })
	}

	async resume(): Promise<void> {
		this.runtime.intentFiller.resume()
		await patchRuntimeState(this.runtime.data.state, { paused: false })
	}

	isPaused(): boolean {
		return this.runtime.intentFiller.isPaused()
	}

	/**
	 * Drains the filler, unwinds vault positions marked `redeemOnShutdown`, and
	 * closes the data store. Idempotent, and never calls `process.exit`.
	 */
	async stop(): Promise<void> {
		if (this.stopped) return
		// Every step runs even if an earlier one rejects, and `stopped` latches only
		// once they all have: latching first would make a single failure permanent,
		// since the retry would return early and leave the rest running.
		const failures: unknown[] = []
		const attempt = async (step: () => Promise<unknown> | undefined) => {
			try {
				await step()
			} catch (error) {
				failures.push(error)
			}
		}

		this.escrowRedemptionsClosed = true
		this.escrowRedemptions?.stop()
		await attempt(() => this.runtime.shutdown("Simplex.stop"))
		// Only scanners this filler built. One handed in by the caller keeps running
		// for whoever else is reading it.
		await attempt(() => this.ownedScanners.orders?.close())
		this.removeAllListeners()
		this.stopped = true

		if (failures.length > 0) {
			this.logger.error({ failures: failures.map(String) }, "Errors while stopping")
			throw failures[0]
		}
	}

	// ─── Introspection ──────────────────────────────────────────────────────

	get address(): HexString {
		return this.runtime.fillerAddress
	}

	get startedAt(): number {
		return this.runtime.startedAt
	}

	/** The live config, including every runtime edit applied so far. */
	config(): Readonly<SimplexConfig> {
		return this.runtime.config
	}

	status(): SimplexStatus {
		return {
			paused: this.isPaused(),
			address: this.runtime.fillerAddress,
			startedAt: this.runtime.startedAt,
			uptimeSec: (Date.now() - this.runtime.startedAt) / 1000,
			chains: this.runtime.resolvedChains.map((chain) => chain.chainId),
			watchOnly: this.runtime.intentFiller.getWatchOnly(),
		}
	}

	/** Order-activity history, newest first; pass `beforeId` to page backwards. */
	activity(limit?: number, beforeId?: number): Promise<ActivityEvent[]> {
		return this.runtime.data.activity.recent(limit, beforeId)
	}

	/** Bids submitted to Hyperbridge, newest first. */
	bids(limit?: number): Promise<StoredBid[]> {
		return this.runtime.data.bids.recent(limit)
	}

	/**
	 * Bid counts by state. `pendingRetraction` is the one to watch: those are
	 * deposits still locked in the solver-selection pallet.
	 */
	bidStats(): Promise<BidStats> {
		return this.runtime.data.bids.stats()
	}

	/** Restricts which order `user` addresses are processed. Omit to accept all. */
	async setAllowlist(allowlist: AllowlistConfig | undefined): Promise<void> {
		this.runtime.configService.setAllowlist(allowlist)
		this.runtime.config.allowlist = allowlist
		await this.persistConfig()
	}

	setLogLevel(level: LogLevel): void {
		this.runtime.loggers.setLevel(level)
		this.runtime.config.simplex.logging = level
	}

	/**
	 * Adds another destination for this filler's log records and returns a
	 * function that removes it. Scoped to this filler — other instances are
	 * unaffected.
	 */
	addLogSink(sink: LogSink): () => void {
		return this.runtime.loggers.addSink(sink)
	}

	// ─── Typed events ───────────────────────────────────────────────────────
	// Only the names in SimplexEvents are accepted, so a misspelled event is a compile error, and
	// each listener's payload is typed from the name.

	on<E extends keyof SimplexEvents>(event: E, listener: (payload: SimplexEvents[E]) => void): this {
		return super.on(event, listener)
	}

	once<E extends keyof SimplexEvents>(event: E, listener: (payload: SimplexEvents[E]) => void): this {
		return super.once(event, listener)
	}

	off<E extends keyof SimplexEvents>(event: E, listener: (payload: SimplexEvents[E]) => void): this {
		return super.off(event, listener)
	}

	emit<E extends keyof SimplexEvents>(event: E, payload: SimplexEvents[E]): boolean
	// EventEmitter emits `newListener` and `removeListener` through here with two arguments.
	emit(event: string | symbol, ...args: unknown[]): boolean {
		return super.emit(event, ...args)
	}

	// ─── Internals ──────────────────────────────────────────────────────────

	private async persistConfig(): Promise<void> {
		if (!this.options.onConfigChange) return
		try {
			await this.options.onConfigChange(this.runtime.config)
		} catch (err) {
			// The change is already live; failing to persist it must not undo it.
			this.logger.warn({ err }, "Change applied but onConfigChange failed")
		}
	}

	/** Escape hatch for the CLI, which needs the raw runtime to serve its UI. */
	get internals(): FillerRuntime {
		return this.runtime
	}
}
