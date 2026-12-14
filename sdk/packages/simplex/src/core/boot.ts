import { join } from "node:path"
import { formatUnits, toHex } from "viem"
import { generatePrivateKey } from "viem/accounts"
import { IntentFiller } from "@/core/filler"
import { FXFiller } from "@/strategies/fx"
import type { VaultConfig, FundingVenue } from "@/funding/types"
import { VaultFundingPlanner } from "@/funding/vault/VaultFundingPlanner"
import { VaultLiquidityState } from "@/funding/vault/VaultLiquidityState"
import { TokenSender } from "@/services/TokenSender"
import { revokeStaleGatewayAllowances } from "@/services/gateway-allowance"
import { BridgeTopUp } from "@/services/BridgeTopUp"
import { deriveSubstrateKeyPair } from "@/services/substrate-key"
import { formatChainKey, parseChainKey } from "@/config/interpolated-curve"
import { AssetRegistry, normalizeSymbol } from "@/config/asset-registry"
import type { ChainConfig, FillerConfig, HexString } from "@hyperbridge/sdk"
import {
	FillerConfigService,
	type ResolvedChainConfig,
	type FillerConfig as FillerServiceConfig,
	resolveChainConfigs,
} from "@/services/FillerConfigService"
import { assertConfirmationCoverage, validateConfig, type FillerTomlConfig, type VaultToml } from "@/config/filler-toml"
import type { ConfirmationPolicy } from "@/config/interpolated-curve"
import {
	DEFAULT_MAX_CONCURRENT_ORDERS,
	DEFAULT_ORDERBOOK_TIMEOUT_MS,
	DEFAULT_ORDERBOOK_URLS,
	DEFAULT_RECONCILE_INTERVAL_SECS,
	} from "@/config/defaults"
import { ChainClientManager } from "@/services/ChainClientManager"
import { assertBundlersServeEntryPoint } from "@/services/bundler-preflight"
import { ContractInteractionService } from "@/services/ContractInteractionService"
import { DelegationService } from "@/services/DelegationService"
import { OrderbookClient } from "@/orderbook/client"
import { LimitOrderLifecycle } from "@/orderbook/lifecycle"
import { LimitOrderService, initialOrderNonce } from "@/orderbook/limit-orders"
import { assertOrderEncoding, OrderScreener, reportScreeningStatus } from "@/orderbook/screening"
import { DEFAULT_LIMIT_ORDER_TTL_SECONDS } from "@/orderbook/types"
import { UserOpSender } from "@/services/UserOpSender"
import { RebalancingService } from "@/services/RebalancingService"
import { moduleLogger, type LogLevel, type LoggerContext } from "@/services/Logger"
import { CacheService } from "@/services/CacheService"
import { BalanceProvider } from "@/services/BalanceProvider"
import { ActivityRecorder, type TokenDescriber } from "@/data/recorder"
import { backfillOrderSummaries, DEFAULT_INDEXER_URLS } from "@/data/backfill"
import { backfillVaultLedger } from "@/data/ledger-backfill"
import { EscrowRedemptionPoller } from "@/data/escrow-redemptions"
import { InventoryRecorder } from "@/data/inventory"
import { chainByChainId } from "@/cli/init/chains"
import type { SimplexDataStore } from "@/data/types"
import type { OrderScanner } from "@/scanner/types"
import type { BinanceCexConfig } from "@/services/rebalancers/index"
import { privateKeySigner, type Signer } from "@/services/wallet"

export interface BootOptions {
	/** Where the config was loaded from, when it came from a file. Purely informational. */
	configPath?: string
	/** Persistence backend. Required — `Simplex.start` defaults it to a MemoryDataStore. */
	data: SimplexDataStore
	/**
	 * Whether shutdown may close `data`. False for a caller-supplied store: two
	 * solvers can share one, and the first to stop must not pull it out from
	 * under the second — the same ownership rule the scanners follow.
	 */
	ownsData?: boolean
	/**
	 * This filler's logging destination. Every service resolves its logger from
	 * here, so two fillers in one process never write into each other's sinks.
	 */
	loggers: LoggerContext
	/**
	 * Event scanners this filler reads from. `Simplex.start` supplies the one the
	 * caller passed, or builds a private one from this config.
	 */
	scanners: { orders: OrderScanner }
	/**
	 * The config's chains with their ids already probed. `Simplex.start` passes
	 * them so the endpoints are probed once; without them boot probes itself.
	 */
	resolvedChains?: ResolvedChainConfig[]
	/** --watch-only CLI flag: forces watch-only on every chain. */
	watchOnlyOverride?: boolean
	/**
	 * How this solver signs. Required unless every chain is watch-only, where a
	 * throwaway key stands in for an account that never signs anything.
	 */
	signer?: Signer
}

/** Everything a running filler exposes to the UI server and the CLI. */
export interface FillerRuntime {
	intentFiller: IntentFiller
	balanceProvider: BalanceProvider
	vaultVenue?: VaultFundingPlanner
	/** Live order-activity bridge; emits `event` per stored row. */
	activity: ActivityRecorder
	/** The persistence backend this filler was started with. */
	data: SimplexDataStore
	configService: FillerConfigService
	/** Owns the per-chain viem clients; chain edits invalidate through it. */
	chainClientManager: ChainClientManager
	/** The order scanner this filler reads from, whether it built it or was handed one. */
	orderScanner: OrderScanner
	/**
	 * True when the operator asked for watch-only across the board, rather than
	 * per chain. Boot expands it over the chains it knows; keeping the intent is
	 * what lets a chain added later inherit it instead of quietly filling.
	 */
	globalWatchOnly: boolean
	/**
	 * True when this filler was started without a signer — a watch-only observer
	 * running on a throwaway key. The chain controller refuses to take a chain
	 * out of watch-only while this is set: the generated key holds no funds and
	 * dies with the process, so "filling" from it can only burn bids.
	 */
	signerless: boolean
	/** The live confirmation policy the engine prices with; runtime chain adds install into it. */
	confirmationPolicy: ConfirmationPolicy
	/** This filler's logging destination. */
	loggers: LoggerContext
	/** Symbol-to-address resolution for the configured chains (send options, balance labels). */
	assetRegistry: AssetRegistry
	/** Creates and posts the operator's limit orders. */
	limitOrders?: LimitOrderService
	rebalancingService?: RebalancingService
	resolvedChains: ResolvedChainConfig[]
	fillerAddress: HexString
	/** The indexer this filler reads history from: order details, and what it held at past moments. */
	indexerUrl: string
	/**
	 * Reports escrow releases to the monitor's `escrowReleased`. Not started by boot: its first poll
	 * reports what was released while the solver was down, so it starts once listeners are attached.
	 */
	escrowRedemptions?: EscrowRedemptionPoller
	/** A token's registry symbol and on-chain decimals, where either can be had. */
	describeToken: TokenDescriber
	watchOnly?: Record<number, boolean>
	config: FillerTomlConfig
	/** Where the config came from, when it came from a file. */
	configPath?: string
	/**
	 * Hydrates throwaway state for a prospective vault set (read-only on-chain
	 * calls) so hydration-time errors — unconfigured chain, same-asset
	 * duplicates, non-vault address — surface before the set is persisted.
	 */
	vaultPreflight(vaults: VaultToml[]): Promise<void>
	/** Operator-initiated outbound transfers (dashboard Send). */
	tokenSender: TokenSender
	/** Buys BRIDGE on BSC for the filler's Hyperbridge account. Absent without a substrate key. */
	bridgeTopUp?: BridgeTopUp
	startedAt: number
	/** Stops everything bootFiller started. Idempotent; does NOT process.exit. */
	shutdown(signal: string): Promise<void>
}

/**
 * True when every resolved chain is marked watch-only, so nothing ever needs
 * signing. Exported for its tests: this is the exemption that admits a
 * signerless boot, and a bug here puts a throwaway key to work filling.
 */
export function allChainsWatchOnly(watchOnly: Record<number, boolean> | undefined, chains: ResolvedChainConfig[]): boolean {
	if (!watchOnly) return false
	return chains.every((chain) => watchOnly[chain.chainId] === true)
}

/**
 * Boots the filler from a validated config: resolves chains, wires services and
 * the pair-trading engine, starts the IntentFiller and background timers. Used
 * by `simplex run` and by the setup wizard's save-and-start transition.
 */
export async function bootFiller(config: FillerTomlConfig, options: BootOptions): Promise<FillerRuntime> {
	validateConfig(config, options.watchOnlyOverride === true)
	// Before anything starts: screening sends each order as abi.encode(order), and an encoding that
	// has drifted would degrade every mainnet order's screening rather than fail once here.
	assertOrderEncoding()

	const logger = moduleLogger(options.loggers, "cli")
	logger.info({ configPath: options.configPath }, "Loading configuration")
	logger.info("Starting Filler...")

	logger.info("Initializing services...")

	// Everything constructed past this point needs tearing down if a later step
	// throws. `initialize()` legitimately rejects (delegation on an unfunded EOA),
	// and without this the Hyperbridge socket, scanners and timers outlive the
	// failure with nothing holding a reference to stop them.
	const started: Array<() => Promise<void> | void> = []
	const unwind = async () => {
		for (const stop of started.reverse()) {
			try {
				await stop()
			} catch (err) {
				logger.warn({ err }, "Cleanup step failed while unwinding a failed boot")
			}
		}
	}

	// An old config may still carry [[pairs]]. It is ignored, and dropped the next
	// time the dashboard rewrites the file.
	if ("pairs" in config) {
		logger.warn("[[pairs]] is no longer read and can be deleted from the config")
	}
	// Likewise [simplex.overfillProtection], which `simplex init` wrote uncommented. Not
	// rejected: refusing it would crash-loop a deployment that has carried it for months,
	// and nothing it configured exists any more. `!== undefined` so a library caller
	// passing `{ overfillProtection: undefined }` is not warned.
	if (config.simplex.overfillProtection !== undefined) {
		logger.warn(
			"[simplex.overfillProtection] is ignored: overfill protection was removed, so Simplex no longer clamps bids or halts on overfill. The section can be deleted from the config",
		)
	}

	let resolvedChains = options.resolvedChains
	if (!resolvedChains) {
		logger.info("Resolving chain IDs from RPC endpoints...")
		// Boot tolerates an endpoint that cannot answer; runtime endpoint edits do not.
		resolvedChains = await resolveChainConfigs(config.chains, {
			loggers: options.loggers,
			tolerateUnreachable: true,
		})
	}
	logger.info({ chains: resolvedChains.map((c) => c.chainId) }, "Chain IDs resolved")

	// The default decides where limit orders and bids go, so a config whose chains span both networks
	// has to say which orderbook it means. A chain simplex does not list counts as neither.
	const chainNetworks = new Set(resolvedChains.map((chain) => chainByChainId(chain.chainId)?.network).filter(Boolean))
	if (!config.orderbook?.url && chainNetworks.size > 1) {
		throw new Error(
			"The configured chains are on both mainnet and testnet; set [orderbook] url to the orderbook to post to",
		)
	}

	const fillerConfigForService: FillerServiceConfig = {
		maxConcurrentOrders: config.simplex.maxConcurrentOrders ?? DEFAULT_MAX_CONCURRENT_ORDERS,
		logging: config.simplex.logging as LogLevel | undefined,
		substratePrivateKey: config.simplex.substratePrivateKey,
		hyperbridgeWsUrl: config.simplex.hyperbridgeWsUrl,
		entryPointAddress: config.simplex.entryPointAddress,
		rebalancing: config.rebalancing,
		targetGasUnits: config.simplex.targetGasUnits,
		bidValiditySeconds: config.simplex.bidValiditySeconds,
		minOrderSizeUsd: config.simplex.minOrderSizeUsd,
		minPartialFillUsd: config.simplex.minPartialFillUsd,
		blockScanIntervalSeconds: config.simplex.blockScanIntervalSeconds,
		gasFeeBump: config.simplex.gasFeeBump,
		allowlist: config.allowlist,
	}

	const configService = new FillerConfigService(resolvedChains, fillerConfigForService, options.loggers)

	const chainConfigs: ChainConfig[] = resolvedChains.map((chain) => {
		const chainName = `EVM-${chain.chainId}`
		return configService.getChainConfig(chainName)
	})

	// Create filler configuration
	// Handle watchOnly: can be boolean (global) or Record<string, boolean> (per-chain)
	let watchOnlyConfig: Record<number, boolean> | undefined
	const globalWatchOnly = options.watchOnlyOverride === true || config.simplex.watchOnly === true
	if (options.watchOnlyOverride) {
		// CLI flag overrides config - apply to all chains
		watchOnlyConfig = {}
		resolvedChains.forEach((chain) => {
			watchOnlyConfig![chain.chainId] = true
		})
	} else if (config.simplex.watchOnly !== undefined) {
		if (typeof config.simplex.watchOnly === "boolean") {
			// Global watch-only mode
			watchOnlyConfig = {}
			resolvedChains.forEach((chain) => {
				watchOnlyConfig![chain.chainId] = config.simplex.watchOnly as boolean
			})
		} else {
			// Per-chain configuration
			watchOnlyConfig = {}
			Object.entries(config.simplex.watchOnly).forEach(([chainIdStr, value]) => {
				const chainId = parseChainKey(chainIdStr)
				if (chainId === null) {
					// Never discard silently: a dropped key here means the
					// filler commits capital on a chain meant to be observed.
					throw new Error(
						`simplex.watchOnly key '${chainIdStr}' is not a chain id — use "EVM-<id>" or "<id>"`,
					)
				}
				watchOnlyConfig![chainId] = value === true
			})
		}
	}

	const fillerConfig: FillerConfig = {
		maxConcurrentOrders: config.simplex.maxConcurrentOrders ?? DEFAULT_MAX_CONCURRENT_ORDERS,
		watchOnly: watchOnlyConfig,
	} as FillerConfig

	// Create shared services to avoid duplicate RPC calls and reuse connections
	const sharedCacheService = new CacheService(options.loggers)
	// Watch-only chains sign nothing, so ChainClientManager stands a throwaway key
	// in for the missing signer. Anywhere else, a missing signer means a solver
	// that would bid with an address nobody funded — refuse to start instead.
	if (!options.signer && !globalWatchOnly && !allChainsWatchOnly(watchOnlyConfig, resolvedChains)) {
		throw new Error(
			"A signer is required unless every chain is watch-only: pass `signer` to Simplex.start " +
				"(privateKeySigner, secretPhraseSigner, turnkeySigner, mpcVaultSigner, viemSigner, or your own Signer " +
				"implementation). " +
				"Running the binary? Configure it under [simplex.signer].",
		)
	}
	logger.info("Checking each bundler serves its chain's EntryPoint...")
	await assertBundlersServeEntryPoint(resolvedChains, configService, { watchOnly: watchOnlyConfig })
	const chainClientManager = new ChainClientManager(configService, options.signer)
	const runtimeSigner: Signer = chainClientManager.getSigner()
	if (options.signer) {
		const strategy = options.signer.mode ?? "custom"
		options.loggers
			.get("signer")
			.info({ signingStrategy: strategy, address: runtimeSigner.address }, `EVM signing strategy: ${strategy}`)
	} else {
		// The throwaway key. Say so, so nobody funds the address in the logs.
		options.loggers
			.get("signer")
			.info({ address: runtimeSigner.address }, "Watch-only: no signer, using a throwaway key")
	}

	const contractService = new ContractInteractionService(
		chainClientManager,
		configService,
		runtimeSigner,
		sharedCacheService,
	)

	// Bid records are how submitted deposits are found again for retraction, so
	// the store is wired in before anything can bid.
	const bidStore = options.data.bids

	// Sponsors self-initiated UserOps (delegation, vault sweep/redeem) via the
	// Simplex paymaster so gas is paid in stablecoins instead of native token.
	const userOpSender = new UserOpSender(chainClientManager, configService, runtimeSigner)

	// Build the shared vault venue (withdraw sourcing + threshold sweeping).
	// A single instance is shared with the sweep timer.
	let vaultVenue: VaultFundingPlanner | undefined
	if (config.vault?.vaults?.length) {
		const vaultsByChain: Record<string, VaultConfig[]> = {}
		for (const row of config.vault.vaults) {
			if (!vaultsByChain[row.chain]) vaultsByChain[row.chain] = []
			vaultsByChain[row.chain].push({
				vault: row.vault,
				threshold: row.threshold,
				minBalance: row.minBalance,
				redeemOnShutdown: row.redeemOnShutdown,
			})
		}
		vaultVenue = new VaultFundingPlanner(
			chainClientManager,
			{
				vaultsByChain,
				sweepIntervalMs: config.vault.sweepIntervalMs,
			},
			userOpSender,
			// Used read-only here: the native-sweep fallback refuses to send an `executeBatch`
			// to a wallet that is not 7702-delegated (it would be a no-op that still costs gas).
			new DelegationService(chainClientManager, configService, runtimeSigner),
		)
	}

	// Build the trading engine, which prices from the operator's limit orders.
	logger.info("Initializing trading engine...")

	// Asset symbol registry: built-ins (USDC/USDT/DAI/CNGN) resolved from the
	// SDK chain registry, extended/overridden by the user's [assets] table.
	const assetRegistry = new AssetRegistry(configService, config.assets)

	// Orders can be sourced on any configured chain (watch-only ones
	// included), so each needs a confirmation curve — fail at boot,
	// not with silently dropped orders at fill time. Same construction the
	// wizard write gates run against the selected chain ids. Held so
	// ChainController can install a curve for a chain added at runtime.
	const confirmationPolicy = assertConfirmationCoverage(
		config.confirmationPolicies,
		resolvedChains.map((c) => c.chainId),
	)

	// The idle-yield treasury is the only place a fill sources from beyond
	// the wallet itself.
	const fundingVenues: FundingVenue[] = vaultVenue ? [vaultVenue] : []

	const engine = new FXFiller(
		runtimeSigner,
		configService,
		chainClientManager,
		contractService,
		assetRegistry,
		{ confirmationPolicy, fundingVenues, limitOrders: options.data.limitOrders },
	)
	logger.info("Hydrating funding venue state...")
	await engine.initialise()
	const strategies: FXFiller[] = [engine]

	// Initialize rebalancing service only if fully configured
	let rebalancingService: RebalancingService | undefined
	const rebalancingConfig = configService.getRebalancingConfig()
	if (rebalancingConfig?.triggerPercentage !== undefined && rebalancingConfig?.baseBalances) {
		let binanceConfig: BinanceCexConfig | undefined
		if (config.binance) {
			binanceConfig = {
				apiKey: config.binance.apiKey,
				apiSecret: config.binance.apiSecret,
				basePath: config.binance.basePath,
				timeout: config.binance.timeout,
				pollIntervalMs: config.binance.pollIntervalMs,
			}
			logger.info("Binance CEX rebalancing configured")
		}

		rebalancingService = new RebalancingService(chainClientManager, configService, binanceConfig)
		logger.info("Rebalancing service initialized")
	}

	// Initialize and start the intent filler
	logger.info("Starting intent filler...")
	const intentFiller = new IntentFiller(
		chainConfigs,
		strategies,
		fillerConfig,
		configService,
		chainClientManager,
		contractService,
		runtimeSigner,
		options.scanners,
		rebalancingService,
		bidStore,
		options.data.limitOrders,
		assetRegistry,
	)

	started.push(() => intentFiller.stop())

	// Limit orders are inventory the operator opens while the filler runs, so the
	// service exists whether or not any order has been created yet.
	// The [orderbook] section is optional: without a url, the filler uses the HyperFX
	// orderbook for the network its chains are on.
	const network = resolvedChains.some((chain) => chainByChainId(chain.chainId)?.network === "testnet")
		? "testnet"
		: "mainnet"
	const orderbook = config.orderbook ?? {}
	const orderbookClient = new OrderbookClient(
		orderbook.url ?? DEFAULT_ORDERBOOK_URLS[network],
		orderbook.requestTimeoutMs ?? DEFAULT_ORDERBOOK_TIMEOUT_MS,
		options.loggers,
	)
	// Every bid is posted to the orderbook too, and to it alone when the account holds no
	// BRIDGE for the Hyperbridge deposit.
	intentFiller.setOrderbook(orderbookClient)
	const limitOrderService = new LimitOrderService(
		options.data.limitOrders,
		orderbookClient,
		contractService,
		configService,
		assetRegistry,
		runtimeSigner,
		orderbook.defaultTtlSecs ?? DEFAULT_LIMIT_ORDER_TTL_SECONDS,
		new DelegationService(chainClientManager, configService, runtimeSigner),
		options.loggers,
		initialOrderNonce,
		// A fill withdraws a payout shortfall from the vaults, so what they hold backs an order too.
		vaultVenue,
		// Read live from the filler: the operator can switch a chain's watch-only mode at runtime.
		(chain) => intentFiller.getWatchOnly()[configService.getChainId(chain)] === true,
		// A fresh key every start, never written anywhere: authorising it replaces the last one on the orderbook.
		orderbook.delegateHeartbeats === false ? undefined : privateKeySigner(generatePrivateKey()),
	)
	// A fill has to work its limit order down and put the rest back on the book,
	// which the filler cannot do until the service that owns the connection exists.
	intentFiller.setLimitOrderService(limitOrderService)
	// Every mainnet order is screened through the orderbook before it is bid on, and dropped
	// when flagged or when no verdict can be had. Testnet orders are not screened.
	intentFiller.setScreener(
		new OrderScreener(orderbookClient, runtimeSigner, () => limitOrderService.signingDomain(), options.loggers),
	)
	// Fire-and-forget, like the backfills: a slow orderbook must not hold up the boot.
	void reportScreeningStatus(
		orderbookClient,
		resolvedChains.map((chain) => formatChainKey(chain.chainId)),
		moduleLogger(options.loggers, "screening"),
	)
	const lifecycle = new LimitOrderLifecycle(
		limitOrderService,
		{
			reconcileIntervalSecs: orderbook.reconcileIntervalSecs ?? DEFAULT_RECONCILE_INTERVAL_SECS,
			reconcileTallies: () => intentFiller.reconcileLimitOrderTallies(),
		},
		options.loggers,
	)
	started.push(() => lifecycle.stop())
	// The orderbook's lifecycle and the filler's initialization (EIP-7702 delegation
	// where solver selection is configured) do not depend on each other, so they run
	// together. Both are waited for before a failure unwinds, so the lifecycle never
	// installs its timers after it was stopped.
	const settled = await Promise.allSettled([intentFiller.initialize(), lifecycle.start()])
	const failure = settled.find((result): result is PromiseRejectedResult => result.status === "rejected")
	if (failure) {
		await unwind()
		throw failure.reason
	}

	// Order-activity feed for the operator UI. Legs are described with the
	// registry's symbol (built-in or user-defined) and on-chain decimals so the
	// feed can show token amounts; either lookup may fail and the row still lands.
	const describeToken: TokenDescriber = async (chain, token) => {
		const symbol = assetRegistry.symbolFor(token, chain)
		let decimals: number | null = null
		try {
			decimals = await contractService.getTokenDecimals(token, chain)
		} catch {
			decimals = null
		}
		return { symbol, decimals }
	}
	const activity = new ActivityRecorder(options.data.activity, options.loggers, { describeToken })
	activity.attach(intentFiller.monitor)
	// Rows from before order details were captured get them from the indexer.
	// Fire-and-forget: the feed is observability, and a slow or absent indexer
	// must not hold up the boot. Updated rows are re-emitted so open dashboards
	// refresh in place.
	const indexerUrl = config.simplex.indexerUrl ?? DEFAULT_INDEXER_URLS[network]
	void backfillOrderSummaries({
		store: options.data.activity,
		indexerUrl,
		fillerAddress: runtimeSigner.address,
		describeToken,
		onUpdated: (rows) => {
			for (const row of rows) activity.emit("event", row)
		},
		logger: moduleLogger(options.loggers, "activity"),
	})
	if (vaultVenue) {
		vaultVenue.onTx = ({ chain, kind, txHash, sponsored, movements }) => {
			// One ledger row per vault the transaction touched, so the amount and
			// vault show; a transaction that moved nothing identifiable still gets a row.
			// A sweep gives the underlying and gets shares; a redeem gives shares and gets the underlying.
			const rows =
				movements.length > 0
					? movements.map((move) => {
							const underlying = { token: move.symbol, amount: formatUnits(move.amount, move.decimals) }
							const shares =
								move.shares === undefined
									? { token: null, amount: null }
									: { token: move.shareSymbol, amount: formatUnits(move.shares, move.shareDecimals) }
							const out = kind === "sweep" ? underlying : shares
							const back = kind === "sweep" ? shares : underlying
							return { token: out.token, amount: out.amount, to: move.vault as string, tokenIn: back.token, amountIn: back.amount }
						})
					: [{ token: null, amount: null, to: null, tokenIn: null, amountIn: null }]
			for (const row of rows) {
				options.data.activity
					.recordWalletTx({ kind, chainId: parseChainKey(chain), ...row, txHash, sponsored })
					.catch((err) => logger.warn({ err }, "Failed to record vault tx in wallet history"))
			}
		}
	}

	// The balances worth reading are the tokens a limit order can pay out: both sides of
	// every book the orderbook lists, on each configured chain the registry resolves them on.
	const bookTokens = async (): Promise<Record<string, string[]>> => {
		const { books } = await limitOrderService.books()
		const symbols = new Set(books.flatMap((book) => [normalizeSymbol(book.base), normalizeSymbol(book.quote)]))
		const tokens: Record<string, string[]> = {}
		for (const chainId of configService.getConfiguredChainIds()) {
			const chainName = `EVM-${chainId}`
			tokens[chainName] = [...symbols].flatMap((symbol) => assetRegistry.getAddress(symbol, chainName) ?? [])
		}
		return tokens
	}
	const balanceProvider = new BalanceProvider({
		chainClientManager,
		configService,
		fillerAddress: runtimeSigner.address,
		tokens: bookTokens,
		vaultBalances: vaultVenue,
		feeToken: async (chain) => (await contractService.getFeeTokenWithDecimals(chain)).address,
		hyperbridge: intentFiller.hyperbridgeConnection,
		substratePrivateKey: config.simplex.substratePrivateKey,
	})

	// Read operator state BEFORE anything starts: this is a call into a
	// caller-supplied store, and a rejection after start() would leave a filler
	// committing capital with no shutdown handle while boot reports failure.
	let restoredState: Awaited<ReturnType<typeof options.data.state.get>>
	try {
		restoredState = await options.data.state.get()
	} catch (error) {
		await unwind()
		throw error
	}

	// Start the filler
	intentFiller.start()

	// Ledger rows from before sweeps carried amounts: read them back from their
	// receipts once the vault states have hydrated (strategy start does that), so
	// wait a little rather than racing it. Fire-and-forget, like the order backfill.
	if (vaultVenue) {
		const venue = vaultVenue
		setTimeout(() => {
			void backfillVaultLedger({
				store: options.data.activity,
				describe: (chainId, txHash) => venue.describeTransaction(formatChainKey(chainId), txHash as HexString),
				logger: moduleLogger(options.loggers, "activity"),
			})
		}, 15_000).unref()
	}

	// An operator-initiated pause survives restarts
	if (restoredState.paused) {
		intentFiller.pause()
	}



	// Start the vault threshold-sweep timer (lifecycle owned here, not by the filler)
	started.push(() => vaultVenue?.stopSweeping())
	vaultVenue?.startSweeping()

	started.push(() => balanceProvider.stop())
	// Not awaited: the first read covers every chain and takes as long as the slowest
	// one. Until it lands the snapshot says "loading", which its readers handle.
	void balanceProvider.start().catch((err) => logger.warn({ err }, "Could not start reading balances"))

	// What the solver holds, about once a day: the inventory profit is measured against. A
	// signerless observer runs on a throwaway key that holds nothing worth recording.
	let escrowRedemptions: EscrowRedemptionPoller | undefined
	if (options.signer) {
		const inventoryRecorder = new InventoryRecorder(
			options.data.inventory,
			balanceProvider,
			moduleLogger(options.loggers, "inventory"),
		)
		started.push(() => inventoryRecorder.stop())
		inventoryRecorder.start()

		// A cross-chain fill settles when its escrow is released on the source chain, often hours later.
		escrowRedemptions = new EscrowRedemptionPoller({
			indexerUrl,
			solver: runtimeSigner.address,
			chains: () => resolvedChains.map((chain) => chain.chainId),
			state: options.data.state,
			logger: moduleLogger(options.loggers, "escrow-redemptions"),
			onRedeemed: (redemption) => intentFiller.monitor.emit("escrowReleased", redemption),
		})
		const poller = escrowRedemptions
		started.push(() => poller.stop())
	}

	const watchOnlyChains = watchOnlyConfig
		? Object.entries(watchOnlyConfig)
				.filter(([, value]) => value === true)
				.map(([chainId]) => Number.parseInt(chainId, 10))
		: []

	logger.info(
		{
			chains: resolvedChains.map((c) => c.chainId),
			maxConcurrentOrders: config.simplex.maxConcurrentOrders ?? DEFAULT_MAX_CONCURRENT_ORDERS,
			watchOnlyChains: watchOnlyChains.length > 0 ? watchOnlyChains : undefined,
		},
		watchOnlyChains.length > 0
			? `Intent filler is running (watch-only on chains: ${watchOnlyChains.join(", ")})`
			: "Intent filler is running",
	)

	let stopping = false
	const shutdown = async (signal: string): Promise<void> => {
		if (stopping) return
		stopping = true
		logger.warn(`Shutting down intent filler (${signal})...`)
		balanceProvider.stop()
		// Its timer would otherwise keep the process alive after the stop.
		escrowRedemptions?.stop()
		vaultVenue?.stopSweeping()
		// Before the filler: an expiry tick queues retractions, and one landing after the
		// filler's drain would find Hyperbridge disconnected.
		lifecycle.stop()
		await intentFiller.stop()
		// Exit all vault positions back to the underlying asset (best-effort).
		await vaultVenue?.redeemAll()
		activity.detach()
		if (options.ownsData) await options.data.close?.()
	}

	// One delegation view shared by the operator's sends and the BRIDGE top-up. TokenSender reads
	// it to refuse a native batch on an undelegated wallet, which would succeed and do nothing.
	const delegationService = new DelegationService(chainClientManager, configService, runtimeSigner)
	const tokenSender = new TokenSender(
		chainClientManager,
		runtimeSigner.address as HexString,
		() => config.vault?.vaults ?? [],
		userOpSender,
		configService,
		(chain) => delegationService.isDelegated(chain),
	)
	// Fills before the exact-approval release left the gateway approved for the destination fee
	// token. A fill clears that only for the token and chain it touches, so clear what is still
	// standing now, once delegation is set up. A signerless observer holds nothing to revoke.
	// Fire-and-forget: it is housekeeping that retries on the next boot, and it never rejects.
	if (options.signer) {
		void revokeStaleGatewayAllowances({
			clientManager: chainClientManager,
			configService,
			contractService,
			tokenSender,
			solver: runtimeSigner.address as HexString,
			watchOnly: watchOnlyConfig,
			logger: moduleLogger(options.loggers, "gateway-allowance"),
		})
	}
	// BRIDGE trades only on mainnet BSC, so a testnet filler has nothing to top up with.
	const bridgeTopUp =
		config.simplex.substratePrivateKey && network === "mainnet"
			? new BridgeTopUp({
					clientManager: chainClientManager,
					delegation: delegationService,
					configService,
					tokenSender,
					state: options.data.state,
					storagePath: join(options.data.dataDir ?? process.cwd(), ".hyperbridge-cache"),
					indexerUrl,
					solver: runtimeSigner.address as HexString,
					substratePublicKey: toHex((await deriveSubstrateKeyPair(config.simplex.substratePrivateKey)).publicKey),
					hyperbridge: intentFiller.hyperbridgeConnection,
					// Lets the dashboard show the new BRIDGE balance as soon as a top-up is delivered.
					refreshBridgeBalance: () => balanceProvider.refreshHyperbridgeBalance(),
					// Sizes its evidence margins at the block times measured when simplex started.
					blockTimeSeconds: (chain) => contractService.blockTimeSeconds(chain),
					loggers: options.loggers,
				})
			: undefined
	// Picks up a top-up a previous run left open: resumes its order or its reclaim.
	void bridgeTopUp?.restore()

	return {
		intentFiller,
		limitOrders: limitOrderService,
		balanceProvider,
		vaultVenue,
		activity,
		data: options.data,
		configService,
		chainClientManager,
		orderScanner: options.scanners.orders,
		globalWatchOnly,
		signerless: !options.signer,
		confirmationPolicy,
		loggers: options.loggers,
		assetRegistry,
		rebalancingService,
		resolvedChains,
		fillerAddress: runtimeSigner.address as HexString,
		indexerUrl,
		escrowRedemptions,
		describeToken,
		watchOnly: watchOnlyConfig,
		config,
		configPath: options.configPath,
		startedAt: Date.now(),
		tokenSender,
		bridgeTopUp,
		vaultPreflight: async (vaults) => {
			const byChain: Record<string, VaultConfig[]> = {}
			for (const row of vaults) {
				if (!byChain[row.chain]) byChain[row.chain] = []
				byChain[row.chain].push({
					vault: row.vault,
					threshold: row.threshold,
					minBalance: row.minBalance,
					redeemOnShutdown: row.redeemOnShutdown,
				})
			}
			for (const [chain, chainVaults] of Object.entries(byChain)) {
				await new VaultLiquidityState(
					chain,
					chainVaults,
					runtimeSigner.address as HexString,
					chainClientManager,
				).hydrate()
			}
		},
		shutdown,
	}
}
