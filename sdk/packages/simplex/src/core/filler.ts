import { keccakAsU8a } from "@polkadot/util-crypto"
import { EventMonitor } from "./event-monitor"
import type { FillerStrategy, FillResult } from "@/strategies/base"
import {
	type Order,
	type FillerConfig,
	type ChainConfig,
	getChainId,
	retryPromise,
	type HexString,
	IntentsCoprocessor,
	type TokenInfo,
	bytes32ToBytes20,
	readLegEscrow,
} from "@hyperbridge/sdk"
import { parseChainKey } from "@/config/interpolated-curve"
import pQueue from "p-queue"
import {
	BID_DISCOVERY_PAD_SECONDS,
	BID_PERMIT_SKEW_SECONDS,
	type ChainClientManager,
	type ContractInteractionService,
	DelegationService,
	type RebalancingService,
} from "@/services"
import { sqliteDatetime } from "@/data/memory"
import type { BidPricing, BidStore, LimitOrderStore, StoredBid } from "@/data/types"
import type { AssetRegistry } from "@/config/asset-registry"
import type { LimitOrderService } from "@/orderbook/limit-orders"
import { describeError, type OrderbookClient } from "@/orderbook/client"
import { requiresScreening, type OrderScreening, type ScreenOptions } from "@/orderbook/screening"
import { toRaw, toScaled, toScaledUp } from "@/orderbook/amounts"
import { BidVenues, BridgeBalanceGate, orderbookHoldsBid } from "./bid-venues"
import type { OrderScanner } from "@/scanner/types"
import type { FillerConfigService } from "@/services/FillerConfigService"
import type { QuorumPublicClient, TransactionInclusion } from "@/services/QuorumPublicClient"
import type { SolverWork } from "@/services/server/dto"
import { type Logger , moduleLogger} from "@/services/Logger"
import type { Signer } from "@/services/wallet"
import { hasPaymaster } from "@/services/paymaster"
import { Decimal } from "decimal.js"

/** How long to wait for a Hyperbridge connection before giving up on it. */
const HYPERBRIDGE_CONNECT_TIMEOUT_MS = 30_000

/**
 * The least time between two on-chain delegation reads for one marked chain. Every
 * order to a marked chain would otherwise cost a `getCode` call.
 */
const DELEGATION_RECHECK_MS = 60_000

/**
 * A stored bid that records which limit order priced it. A row written before bids carried
 * `pricedBy`, or by a custom `BidStore` that leaves it out, holds `null` or `undefined`.
 */
type PricedBid = StoredBid & { pricedBy: BidPricing }

/**
 * How long `stop()` waits for queued retractions before it disconnects anyway. A retraction
 * stuck on an unresponsive node must not hang shutdown; whatever it left is a live bid row
 * the next run's sweep retracts.
 */
const RETRACTION_DRAIN_TIMEOUT_MS = 30_000

/**
 * How many completed orders the filler remembers. An entry only matters while a bid loop on
 * that order is still placing bids, which is seconds to minutes, so the oldest is dropped
 * once the cap is reached rather than kept for the life of the process.
 *
 * Every complete fill on a configured chain enters it, a rival's included, not only orders
 * we bid on. A busy chain can add that many in the time a bid loop runs, and an eviction
 * lets the loop's remaining bids go out and revert `Filled()`. An entry is one string, so
 * the cap is set well above that rate: the memory cost is small.
 */
const MAX_COMPLETED_ORDERS = 20_000

/** A bid whose deposit may still be locked on Hyperbridge: placed or pooled, and not retracted. */
function isLiveBid(row: StoredBid): boolean {
	return !row.retracted && (row.success || row.pending)
}

/**
 * A bid the orderbook holds that Hyperbridge never did. Nothing retracts it: it stands until
 * its op's `validUntil`, so for attribution it is bounded by the same window a retracted bid is.
 */
function isOrderbookOnly(row: StoredBid): boolean {
	return row.onOrderbook && !row.success && !row.pending
}

/** Smallest payout first, for picking the tightest one that covers a delivery. */
function byPayout(a: BidPricing, b: BidPricing): number {
	return BigInt(a.payout) < BigInt(b.payout) ? -1 : BigInt(a.payout) > BigInt(b.payout) ? 1 : 0
}

/**
 * The pricing of the bid a fill executed.
 *
 * Which one executed is not in the event, which names the commitment the bids share
 * rather than the op that landed. The escrow it released narrows it: a bid releases
 * its own signed take, or less when the gateway clamps it to what the order has left,
 * so only a bid whose take covers the release can have been it. Several can: a bid
 * whose payout covers the ask takes the whole input, so one solver's bids at several
 * levels of its book all sign the same take. Among them it is the best rate, which is
 * the one the executor takes first.
 *
 * That evidence is read before anything else, live bids first and then the retracted
 * ones: a retracted bid whose take covers the release is the bid that executed when no
 * live bid's does, and a live bid the escrow rules out must not take the fill from it.
 * Only when no bid's take covers the release, or the fill released nothing the bids can
 * be compared with, do the payout fallbacks apply, among the live bids if there are
 * any: the payout that matches the delivery, then the closest one at or above it, then
 * the order the bids went out in.
 */
function executedPricing(
	live: BidPricing[],
	retracted: BidPricing[],
	/** What the fill delivered of the token the bid's own limit order pays, at 1e18. */
	deliveredTo: (bid: BidPricing) => bigint,
	released: bigint,
): BidPricing {
	const covering = (bids: BidPricing[]) =>
		released > 0n
			? bids.filter((bid) => bid.take !== undefined && BigInt(bid.take) >= released).sort(byBestRate)[0]
			: undefined
	const pool = live.length > 0 ? live : retracted
	return (
		covering(live) ??
		covering(retracted) ??
		pool.find((bid) => BigInt(bid.payout) === deliveredTo(bid)) ??
		pool.filter((bid) => BigInt(bid.payout) >= deliveredTo(bid)).sort(byPayout)[0] ??
		pool[0]
	)
}

/** Best signed rate (`payout / take`) first: the order the executor takes bids in. */
function byBestRate(a: BidPricing, b: BidPricing): number {
	const left = BigInt(a.payout) * BigInt(b.take!)
	const right = BigInt(b.payout) * BigInt(a.take!)
	return left === right ? 0 : left > right ? -1 : 1
}

/** What a fill delivered of the token a limit order pays. */
interface Delivery {
	/** At 1e18, the unit limit orders are kept in. */
	scaled: bigint
	/** In the token's own units, as the gateway counted it. */
	raw: bigint
	decimals: number
}

/**
 * What the gateway charged the bid `pricing` describes, at 1e18: the escrow it released, at the
 * rate the bid signed (`payout / take`), rounded up and never below what it credited the swapper.
 *
 * The fill event reports the credited output, which excludes the surplus a bid above the ask
 * pays the swapper and the protocol, so recording that would understate what the fill cost the
 * order. A bid without a take predates bids carrying their own rate, and was signed at the ask,
 * so its charge is the delivery.
 *
 * The charge is worked out in the token's own units, where the gateway rounds it, and only then
 * brought to 1e18, so it matches what the order's on-chain budget counted.
 */
function chargedFor(pricing: BidPricing, delivered: Delivery, released: bigint): bigint {
	const take = pricing.take === undefined ? 0n : BigInt(pricing.take)
	if (take === 0n || released === 0n) return toScaledUp(delivered.raw, delivered.decimals)
	const offered = toRaw(BigInt(pricing.payout), delivered.decimals)
	const atRate = (offered * released + take - 1n) / take
	return toScaledUp(atRate > delivered.raw ? atRate : delivered.raw, delivered.decimals)
}

export class IntentFiller {
	public monitor: EventMonitor
	private strategies: FillerStrategy[]
	private chainQueues: Map<number, pQueue>
	private globalQueue: pQueue
	private chainClientManager: ChainClientManager
	private contractService: ContractInteractionService
	private delegationService?: DelegationService
	private rebalancingService?: RebalancingService
	private bidStorage?: BidStore
	private limitOrders?: LimitOrderStore
	private assetRegistry?: AssetRegistry
	/**
	 * Set after construction: the service owns the orderbook connection and is
	 * built from this same store, so it cannot exist before the filler does.
	 */
	private limitOrderService?: LimitOrderService
	/**
	 * Set after construction, like the service: the orderbook every bid is posted to, beside
	 * Hyperbridge. Absent only in tests that bid on Hyperbridge alone.
	 */
	private orderbookClient?: OrderbookClient
	/**
	 * Set after construction, like the client: screens every mainnet order before it is bid on.
	 * Without one, no mainnet order is bid on at all.
	 */
	private screener?: OrderScreening
	/**
	 * Whether the Hyperbridge account can pay for a bid, read once the connection is up. A bid
	 * the account cannot pay for goes to the orderbook alone.
	 */
	private bridgeBalance?: BridgeBalanceGate
	private retractionQueue: pQueue
	/**
	 * Fills are settled one at a time, in the order they were scanned. Several fills of
	 * one order can land in one scan, and each settlement names its bid from the fills
	 * the previous ones recorded: run side by side, two of them would name the same bid.
	 */
	private settlementQueue: pQueue
	private paused = false
	private stopping = false
	private pendingRetractions = new Set<string>()
	/**
	 * Orders seen completed on chain, by us or a rival, lower-cased. The bid loop reads it
	 * before each placement, because a bid placed on a completed order can only revert with
	 * `Filled()` and still pays the placement fee and locks a deposit. Capped at
	 * {@link MAX_COMPLETED_ORDERS}, oldest first.
	 */
	private completedOrders = new Set<string>()
	private rebalancingInterval?: NodeJS.Timeout
	private initialRebalanceTimer?: NodeJS.Timeout
	private activeRebalances = new Set<Promise<void>>()
	/**
	 * Chains whose EIP-7702 delegation to the SolverAccount failed at boot.
	 *
	 * The bundler's estimate injects the SolverAccount code by state override, so an
	 * undelegated EOA's bid passes estimation and pays the Hyperbridge bid fees and
	 * deposit for a fill that can never execute. Orders for these chains are skipped
	 * at intake, and a later successful delegation (`enableFills`) clears the entry.
	 *
	 * A mark is a belief about the chain, not proof: a delegation transaction that
	 * mines after its receipt timeout, or a `getCode` that failed, leaves the wallet
	 * delegated on chain while the chain stays marked. The dashboard cannot clear it
	 * (its switch reads the chain and shows "Fills enabled"), so intake re-reads the
	 * chain at most once per `DELEGATION_RECHECK_MS` and drops a stale mark.
	 */
	private undelegatedChains = new Set<number>()
	/** When each marked chain was last compared with the chain, by `Date.now()`. */
	private delegationCheckedAt = new Map<number, number>()
	/** The re-check running now for a chain, so concurrent orders await its answer. */
	private delegationRechecks = new Map<number, Promise<boolean>>()
	private retractionSweepInterval?: NodeJS.Timeout
	private hyperbridge: Promise<IntentsCoprocessor> | undefined = undefined
	private hyperbridgeEndpoint?: { wsUrl: string; substrateKey: string }
	/** The ApiPromise behind `hyperbridge` — ours, so stop() can disconnect it. */
	// biome-ignore lint/suspicious/noExplicitAny: polkadot api type kept out of the public surface
	private hyperbridgeApi: any

	/**
	 * The filler's Hyperbridge connection, so other services can share it rather than opening a
	 * second socket to the same node.
	 */
	get hyperbridgeConnection(): Promise<IntentsCoprocessor> | undefined {
		return this.hyperbridge
	}
	private config: FillerConfig
	private configService: FillerConfigService
	private signer: Signer
	private fillerAddress: HexString
	private logger: Logger

	constructor(
		chainConfigs: ChainConfig[],
		strategies: FillerStrategy[],
		config: FillerConfig,
		configService: FillerConfigService,
		chainClientManager: ChainClientManager,
		contractService: ContractInteractionService,
		signer: Signer,
		scanners: { orders: OrderScanner },
		rebalancingService?: RebalancingService,
		bidStorage?: BidStore,
		limitOrders?: LimitOrderStore,
		assetRegistry?: AssetRegistry,
	) {
		this.logger = moduleLogger(configService.loggers, "intent-filler")
		this.configService = configService
		this.signer = signer
		this.fillerAddress = this.signer.address
		this.chainClientManager = chainClientManager
		this.contractService = contractService
		this.rebalancingService = rebalancingService
		this.bidStorage = bidStorage
		this.limitOrders = limitOrders
		this.assetRegistry = assetRegistry
		this.monitor = new EventMonitor(chainConfigs, configService, this.fillerAddress, scanners.orders)
		this.strategies = strategies
		this.config = config

		this.chainQueues = new Map()
		chainConfigs.forEach((chainConfig) => {
			// 1 order per chain at a time due to EVM constraints
			this.chainQueues.set(chainConfig.chainId, new pQueue({ concurrency: 1 }))
		})

		this.globalQueue = new pQueue({
			concurrency: config.maxConcurrentOrders || 5,
		})

		this.retractionQueue = new pQueue({ concurrency: 1 })
		this.settlementQueue = new pQueue({ concurrency: 1 })

		const hyperbridgeWsUrl = configService.getHyperbridgeWsUrl()
		const substrateKey = configService.getSubstratePrivateKey()

		if (hyperbridgeWsUrl && substrateKey) {
			// Deferred to initialize(): connecting here would make a boot-time
			// failure a permanently rejected promise the fill path trips over
			// forever — a solver that scans and evaluates but can never bid, while
			// status() reports healthy. initialize() awaits the connect, so an
			// unreachable node rejects Simplex.start() loudly instead.
			this.hyperbridgeEndpoint = { wsUrl: hyperbridgeWsUrl, substrateKey }
		}

		// Set up event handlers
		this.monitor.on("newOrder", ({ order, transactionHash, blockHash }) => {
			this.handleNewOrder(order, transactionHash, blockHash)
		})

		this.monitor.on("orderFilledOnChain", ({ commitment, filler, chainId, outputs, inputs, complete, transactionHash, logIndex, blockNumber }) => {
			// Recorded here, ahead of the queue: settlement waits behind reconcile passes and
			// orderbook requests, and a bid loop on this order that has not seen the fill places
			// bids that can only revert `Filled()`. Only a complete fill closes the order.
			if (complete) this.markCompleted(commitment)
			// When the fill was seen: the stand-in for when it landed, for the window a retracted
			// bid can still have executed in, if the fill's block time cannot be read.
			const seenAtMs = Date.now()
			this.settlementQueue
				.add(() =>
					this.handleOrderFilledOnChain(
						commitment as HexString,
						filler,
						chainId,
						outputs,
						inputs,
						complete,
						transactionHash,
						logIndex,
						blockNumber,
						seenAtMs,
					),
				)
				.catch((err) => {
					// The retraction sweep still picks this bid up on its next cycle.
					this.logger.error({ commitment, err }, "Failed to handle on-chain fill")
				})
		})

		this.monitor.on("orderFillObserved", ({ commitment, filler, chainId, txHash, ours, complete }) => {
			if (ours || !complete) return
			// Ahead of the queue for the same reason as our own complete fill above.
			this.markCompleted(commitment)
			this.settlementQueue
				.add(() => this.handleRivalCompletion(commitment as HexString, filler, chainId, txHash))
				.catch((err) => {
					// The retraction sweep still picks this bid up once it goes stale.
					this.logger.error({ commitment, err }, "Failed to handle a rival's completed fill")
				})
		})
	}

	/**
	 * Initializes the filler, including setting up EIP-7702 delegation and
	 * depositing the target amount to the EntryPoint on chains where solver
	 * selection is active. This should be called before start().
	 */
	/** Hands the filler the service that keeps the orderbook in step with a fill. */
	public setLimitOrderService(service: LimitOrderService): void {
		this.limitOrderService = service
	}

	/**
	 * Hands the filler the orderbook its bids are posted to. Every bid goes there; it goes to
	 * Hyperbridge as well when the account holds BRIDGE for the deposit.
	 */
	public setOrderbook(client: OrderbookClient): void {
		this.orderbookClient = client
	}

	/**
	 * Hands the filler what screens a mainnet order's user and beneficiary before it is bid on.
	 * A flagged order, and one that could not be screened, is dropped.
	 */
	public setScreener(screener: OrderScreening): void {
		this.screener = screener
	}

	/**
	 * Brings the limit orders' `remaining` in line with their on-chain tallies.
	 *
	 * On the settlement queue, so the pass and a fill never resize the same order at
	 * once. Resolves when the pass has run.
	 */
	public async reconcileLimitOrderTallies(): Promise<void> {
		await this.settlementQueue.add(async () => {
			await this.limitOrderService?.reconcileTallies()
		})
	}

	/** Whether the given chain id is configured for watch-only (monitor, never fill). */
	private isChainWatchOnly(chainId: number): boolean {
		const watchOnly = this.config.watchOnly
		return typeof watchOnly === "object" && watchOnly !== null && watchOnly[chainId] === true
	}

	/**
	 * Opens the bidding connection to Hyperbridge, owned by this filler.
	 *
	 * Built like HyperbridgeScanner.start: our WsProvider, raced against a
	 * timeout because ApiPromise.create retries a dead endpoint forever, and the
	 * provider is disconnected when the race is lost so nothing keeps dialling
	 * with no owner. Awaited from initialize(), so an unreachable node fails the
	 * boot instead of producing a solver that can never bid.
	 */
	private async connectHyperbridge(): Promise<void> {
		if (!this.hyperbridgeEndpoint) return
		const { wsUrl, substrateKey } = this.hyperbridgeEndpoint

		const { ApiPromise, WsProvider } = await import("@polkadot/api")
		const provider = new WsProvider(wsUrl)
		const api = await Promise.race([
			ApiPromise.create({
				provider,
				typesBundle: { spec: { nexus: { hasher: keccakAsU8a }, gargantua: { hasher: keccakAsU8a } } },
			}),
			new Promise<never>((_, reject) =>
				setTimeout(
					() => reject(new Error(`Timed out connecting to Hyperbridge at ${wsUrl}`)),
					HYPERBRIDGE_CONNECT_TIMEOUT_MS,
				).unref(),
			),
		]).catch(async (error) => {
			await provider.disconnect().catch(() => {})
			throw error
		})

		this.hyperbridgeApi = api
		// Signing stays here: `fromApi` marks the connection as ours, so only this
		// filler's stop() closes it.
		this.hyperbridge = Promise.resolve(IntentsCoprocessor.fromApi(api, substrateKey))
	}

	public async initialize(): Promise<void> {
		// The Hyperbridge connection and the chains' own setup do not depend on each
		// other, so they run together. Both are waited for, so a failure in one never
		// leaves the other running with nobody to stop it.
		const [hyperbridge, chains] = await Promise.allSettled([
			this.connectHyperbridge().then(async () => {
				if (this.hyperbridge) {
					this.bridgeBalance = new BridgeBalanceGate(await this.hyperbridge, this.logger)
				}
			}),
			this.solverSelectionChains(this.configService.getConfiguredChainIds()).then((active) =>
				// Boot tolerates partial failure: as long as one chain delegated, the
				// filler is useful. Only a total failure is fatal.
				this.setupSolverSelection(active, { requireAll: false }),
			),
		])
		if (hyperbridge.status === "rejected") throw hyperbridge.reason
		if (chains.status === "rejected") throw chains.reason
	}

	/** Chains that both fill and have solver selection active, as state machine ids. */
	private async solverSelectionChains(chainIds: number[]): Promise<string[]> {
		// Watch-only chains never fill, so they never need EIP-7702 delegation
		// or an EntryPoint deposit. Skipping them lets a signerless watch-only
		// filler (which runs on a throwaway key) start without attempting a
		// delegation that would fail on the unfunded account.
		const chains = chainIds.filter((chainId) => !this.isChainWatchOnly(chainId)).map((chainId) => `EVM-${chainId}`)
		// Read side by side, so a slow chain does not hold the others up.
		const flags = await Promise.all(chains.map((chain) => this.contractService.isSolverSelectionActive(chain)))
		const active = chains.filter((_, index) => flags[index])
		for (const chain of active) this.logger.info({ chain }, "Solver selection is active on chain")
		return active
	}

	private delegation(): DelegationService {
		return (this.delegationService ??= new DelegationService(this.chainClientManager, this.configService, this.signer))
	}

	/**
	 * Whether a marked chain is in fact delegated, and clears the mark when it is.
	 *
	 * Read at most once per `DELEGATION_RECHECK_MS` per chain. Orders arriving while a
	 * read is in flight await its answer rather than being skipped on the old mark: the
	 * read can be the one that clears it. A read that fails counts as not delegated,
	 * the same as at boot.
	 */
	private recheckDelegation(chainId: number): Promise<boolean> {
		const inFlight = this.delegationRechecks.get(chainId)
		if (inFlight) return inFlight

		const now = Date.now()
		const checkedAt = this.delegationCheckedAt.get(chainId)
		if (checkedAt !== undefined && now - checkedAt < DELEGATION_RECHECK_MS) return Promise.resolve(false)
		// Taken before the read, so the limit counts from when it started.
		this.delegationCheckedAt.set(chainId, now)

		const recheck = this.delegation()
			.isDelegated(`EVM-${chainId}`)
			.catch(() => false)
			.then((delegated) => {
				if (!delegated) return false
				this.logger.info(
					{ chainId },
					"Chain is delegated to the SolverAccount on chain, clearing the undelegated mark",
				)
				this.undelegatedChains.delete(chainId)
				this.delegationCheckedAt.delete(chainId)
				return true
			})
			.finally(() => this.delegationRechecks.delete(chainId))
		this.delegationRechecks.set(chainId, recheck)
		return recheck
	}

	/**
	 * Marks a chain undelegated when the wallet is not delegated there. For a chain
	 * that was watch-only at boot: boot skips those, so delegation was never tried or
	 * recorded, and turning watch-only off must not open a chain nothing can fill on.
	 * A chain without solver selection needs no delegation and is left alone. The mark
	 * clears through intake's re-check or `enableFills`.
	 */
	public async guardDelegation(chainId: number): Promise<void> {
		const chain = `EVM-${chainId}`
		// A chain that was watch-only at boot has no cached answer, so this is a live
		// read, and the read also fills the shared cache that intake needs to evaluate
		// the chain's orders. When it fails the error escapes: assuming "active" would
		// leave the cache empty and every later order dropped, so `setWatchOnly(false)`
		// fails instead, the chain stays watch-only and the operator can retry.
		const active = await this.contractService.isSolverSelectionActive(chain).catch((err) => {
			throw new Error(
				`Could not read solver selection on ${chain}, so it stays watch-only: ${err instanceof Error ? err.message : String(err)}`,
			)
		})
		if (!active) return
		if (await this.delegation().isDelegated(chain).catch(() => false)) return
		this.logger.warn({ chainId }, "Chain is not delegated to the SolverAccount, orders to it are skipped until it is")
		this.undelegatedChains.add(chainId)
		// Just compared with the chain, so intake need not repeat the read at once.
		this.delegationCheckedAt.set(chainId, Date.now())
	}

	/**
	 * Delegates the filler EOA via EIP-7702 and tops up EntryPoint deposits.
	 *
	 * `requireAll` distinguishes the two callers. At boot a partial failure is
	 * survivable and only a total one shuts the filler down. When a single chain
	 * is being added at runtime, any failure must reject the call so the caller
	 * can roll the chain back — a chain left scanning but unable to bid would
	 * look configured while silently declining every order on it.
	 */
	private async setupSolverSelection(chains: string[], { requireAll }: { requireAll: boolean }): Promise<void> {
		// Not gated on a Hyperbridge connection: a solver bidding on the orderbook alone still
		// fills from its SolverAccount, which has to be delegated and funded at the EntryPoint.
		if (chains.length === 0) return

		const delegationService = this.delegation()
		this.logger.info({ chains }, "Setting up EIP-7702 delegation on chains with solver selection")

		const result = await delegationService.setupDelegationOnChains(chains)
		// Recorded before the failure branches below, so a chain that failed under
		// `requireAll` is still marked — the caller rolls the chain back and rethrows,
		// but the delegation state is what the skip on intake reads. The keys are the
		// ids intake parses, so `parseChainKey` is used rather than the chain registry.
		for (const [chain, ok] of Object.entries(result.results)) {
			const chainId = parseChainKey(chain)
			if (chainId === null) continue
			if (ok) this.undelegatedChains.delete(chainId)
			else this.undelegatedChains.add(chainId)
		}
		if (!result.success) {
			const failedChains = Object.entries(result.results)
				.filter(([, ok]) => !ok)
				.map(([chain]) => chain)
			if (requireAll) {
				throw new Error(`EIP-7702 delegation failed on ${failedChains.join(", ")}`)
			}
			if (failedChains.length === chains.length) {
				this.logger.error({ results: result.results }, "EIP-7702 delegation failed on all chains; shutting down")
				throw new Error(
					`EIP-7702 delegation failed on all chains: ${failedChains.join(", ")}. Shutting down for restart.`,
				)
			}
			this.logger.warn(
				{ failedChains, results: result.results },
				"Some chains failed EIP-7702 delegation setup; continuing on remaining chains",
			)
		}

		// Ensure EntryPoint deposit covers target gas units on chains
		// that do NOT have the Simplex paymaster configured.
		// Chains with a paymaster pay gas in stablecoins instead.
		// Paymaster authorization is handled per-order inside buildPaymasterAndData.
		const targetGasUnits = this.configService.getTargetGasUnits()
		// Side by side: each chain has its own deposit and its own nonce.
		await Promise.all(
			chains.map(async (chain) => {
				if (hasPaymaster(chain, this.configService)) {
					this.logger.info({ chain }, "Skipping EntryPoint deposit — paymaster available")
					return
				}
				try {
					await this.contractService.topUpEntryPointDeposit(chain, targetGasUnits)
				} catch (err) {
					// Non-fatal on both paths: the deposit is topped up again after
					// every fill, so a transient RPC failure here self-heals.
					this.logger.error({ chain, err }, "Failed to deposit to EntryPoint at startup")
				}
			}),
		)
	}

	/**
	 * Brings a chain into the running filler: gives it an execution queue,
	 * delegates on it if solver selection is active, then starts its scanner.
	 *
	 * Ordering matters. The queue exists before the scanner starts, because an
	 * order arriving on a chain with no queue would throw at execution time; and
	 * the scanner starts last, so a chain that fails delegation never sees an
	 * order at all. Any failure rolls the queue back and rethrows.
	 */
	public async addChain(chainConfig: ChainConfig): Promise<void> {
		const { chainId } = chainConfig
		if (this.chainQueues.has(chainId)) {
			throw new Error(`Chain ${chainId} is already running`)
		}
		// 1 order per chain at a time due to EVM constraints
		this.chainQueues.set(chainId, new pQueue({ concurrency: 1 }))
		try {
			await this.setupSolverSelection(await this.solverSelectionChains([chainId]), { requireAll: true })
			await this.monitor.addChain(chainId)
		} catch (error) {
			// Undo the queue and any undelegated mark the failed setup left behind:
			// the chain is rolled back, and a later re-add that does not re-run
			// delegation (solver selection inactive, or watch-only) must not keep
			// skipping its orders.
			this.chainQueues.delete(chainId)
			this.undelegatedChains.delete(chainId)
			throw error
		}
		this.logger.info({ chainId }, "Chain added to the running filler")
	}

	/**
	 * Delegates the wallet on a chain that is already running, so it can fill without a
	 * restart. Rejects when the delegation fails.
	 */
	public async enableFills(chainId: number): Promise<void> {
		const chain = `EVM-${chainId}`
		if (!(await this.contractService.isSolverSelectionActive(chain))) {
			// No delegation to do, so nothing must keep the chain skipped: a stale
			// undelegated mark from an earlier failure is cleared.
			this.undelegatedChains.delete(chainId)
			return
		}
		await this.setupSolverSelection([chain], { requireAll: true })
	}

	/**
	 * Removes a chain. Stops the scanner first so nothing new is queued, then
	 * drains what is already in flight — dropping the queue under a running fill
	 * would strand it mid-execution.
	 */
	public async removeChain(chainId: number): Promise<void> {
		await this.monitor.removeChain(chainId)
		const queue = this.chainQueues.get(chainId)
		if (queue) {
			await queue.onIdle()
			this.chainQueues.delete(chainId)
		}
		if (this.config.watchOnly) delete this.config.watchOnly[chainId]
		this.undelegatedChains.delete(chainId)
		this.delegationCheckedAt.delete(chainId)
		this.logger.info({ chainId }, "Chain removed from the running filler")
	}

	/**
	 * Immediately enqueues retraction for all bids due for it: stale bids (older than maxAgeMs)
	 * and dead bids (order already filled) of any age.
	 * Returns the number of bids queued for retraction.
	 */
	public async retractStaleBids(maxAgeMs = 60 * 60 * 1000): Promise<number> {
		return this.sweepExpiredBids(maxAgeMs)
	}

	public start(): void {
		this.monitor.startListening()

		// Start periodic rebalancing if service is configured
		if (this.rebalancingService) {
			this.startRebalancing()
		}

		if (this.bidStorage && this.hyperbridge) {
			this.startRetractionSweep()
		}
	}

	/**
	 * Stops analysing and filling new orders while keeping the event monitor
	 * alive; in-flight fills complete. Orders arriving while paused are dropped,
	 * not queued — resuming does not replay them.
	 */
	public pause(): void {
		if (this.paused) return
		this.paused = true
		this.globalQueue.pause()
		this.logger.warn("Filler paused — monitoring continues, new orders are not analysed or filled")
	}

	public resume(): void {
		if (!this.paused) return
		this.paused = false
		this.globalQueue.start()
		this.logger.info("Filler resumed")
	}

	public isPaused(): boolean {
		return this.paused
	}

	/** Work that must finish before the desktop may stop the process for an update. */
	public getWorkSnapshot(): SolverWork {
		let queuedFills = 0
		let activeFills = 0
		for (const queue of this.chainQueues.values()) {
			queuedFills += queue.size
			activeFills += queue.pending
		}
		return {
			queuedEvaluations: this.globalQueue.size,
			evaluating: this.globalQueue.pending,
			queuedFills,
			activeFills,
			retractions: this.retractionQueue.size + this.retractionQueue.pending,
			rebalancing: this.activeRebalances.size,
		}
	}

	/** Takes effect immediately: evaluateOrder reads the map on every order. */
	public setWatchOnly(chainId: number, value: boolean): void {
		if (this.config.watchOnly === undefined) {
			this.config.watchOnly = {}
		}
		this.config.watchOnly[chainId] = value
	}

	/**
	 * Forgets a chain's watch-only flag entirely, rather than setting it false.
	 *
	 * Used when an add is rolled back: leaving `{ [chainId]: false }` behind would
	 * report a watch-only state for a chain that is no longer configured, and the
	 * config sync would persist it.
	 */
	public clearWatchOnly(chainId: number): void {
		if (this.config.watchOnly) delete this.config.watchOnly[chainId]
	}

	public getWatchOnly(): Record<number, boolean> {
		return this.config.watchOnly ?? {}
	}

	/**
	 * Start periodic rebalancing checks.
	 * Checks every 5 minutes for triggers and executes rebalancing if needed.
	 */
	private startRebalancing(): void {
		// Run initial check after 30 seconds (to let the filler start up). Tracked so
		// it cannot fire after stop() has resolved.
		this.initialRebalanceTimer = setTimeout(() => {
			this.initialRebalanceTimer = undefined
			void this.runTrackedRebalance()
		}, 30_000)

		// Then check every 5 minutes
		this.rebalancingInterval = setInterval(
			() => {
				void this.runTrackedRebalance()
			},
			5 * 60 * 1000,
		) // 5 minutes

		this.logger.info("Periodic rebalancing checks started (every 5 minutes)")
	}

	private runTrackedRebalance(): Promise<void> {
		if (this.stopping) return Promise.resolve()
		// One plan at a time. A CEX leg can take half an hour and a USDT0 leg fifteen
		// minutes, so the 5-minute tick fires while the last pass is still running.
		// Two passes plan the same deficit twice, moving the money twice.
		if (this.activeRebalances.size > 0) {
			this.logger.trace("Previous rebalance still running; skipping this tick")
			return Promise.resolve()
		}
		const task = this.checkAndRebalance().catch((error) => {
			this.logger.error({ error }, "Error in periodic rebalancing check")
		})
		this.activeRebalances.add(task)
		void task.then(() => this.activeRebalances.delete(task))
		return task
	}

	/**
	 * Check for rebalancing triggers and execute if needed.
	 */
	private async checkAndRebalance(): Promise<void> {
		if (!this.rebalancingService) {
			return
		}

		try {
			const result = await this.rebalancingService.rebalancePortfolio()
			if (result.success && result.transfers.length > 0) {
				this.logger.info(
					{
						transferCount: result.transfers.length,
						executedCount: result.executedTransfers.length,
					},
					"Portfolio rebalancing completed",
				)
				this.monitor.emit("rebalanceExecuted", {
					transferCount: result.transfers.length,
					executedCount: result.executedTransfers.length,
					success: result.success,
				})
			} else if (result.transfers.length === 0) {
				this.logger.debug("No rebalancing needed")
			}
		} catch (error) {
			this.logger.error({ error }, "Portfolio rebalancing failed")
			this.monitor.emit("rebalanceExecuted", {
				success: false,
				error: error instanceof Error ? error.message : String(error),
			})
		}
	}

	private startRetractionSweep(): void {
		const BID_TTL_MS = 60 * 60 * 1000 // 1 hour
		const SWEEP_INTERVAL_MS = 5 * 60 * 1000 // 5 minutes

		this.retractionSweepInterval = setInterval(() => {
			this.sweepExpiredBids(BID_TTL_MS).catch((error) => {
				this.logger.error({ error }, "Error in retraction sweep")
			})
		}, SWEEP_INTERVAL_MS)

		this.logger.info("Periodic retraction sweep started (every 5 minutes; 1h TTL, dead bids swept next cycle)")
	}

	/** Enqueues retraction for every due bid, one pass per commitment; returns how many bids were due. */
	private async sweepExpiredBids(maxAgeMs: number): Promise<number> {
		if (!this.bidStorage || !this.hyperbridge) {
			return 0
		}

		const expired = await this.bidStorage.expiredUnretracted(maxAgeMs)
		if (expired.length === 0) {
			return 0
		}

		this.logger.info({ count: expired.length }, "Sweeping expired unretracted bids")

		// Scoped to the due rows: a fresh bid on the same order, or another limit order's bid
		// a limit-order retraction left alone, is not swept with them.
		const due = new Map<string, number[]>()
		for (const bid of expired) due.set(bid.commitment, [...(due.get(bid.commitment) ?? []), bid.id])
		for (const [commitment, ids] of due) {
			this.enqueueRetraction(commitment as HexString, { rows: ids })
		}
		return expired.length
	}

	public async stop(): Promise<void> {
		this.stopping = true
		this.monitor.stopListening()

		// Stop rebalancing interval
		if (this.initialRebalanceTimer) {
			clearTimeout(this.initialRebalanceTimer)
			this.initialRebalanceTimer = undefined
		}
		if (this.rebalancingInterval) {
			clearInterval(this.rebalancingInterval)
			this.rebalancingInterval = undefined
			this.logger.info("Periodic rebalancing checks stopped")
		}

		if (this.retractionSweepInterval) {
			clearInterval(this.retractionSweepInterval)
			this.retractionSweepInterval = undefined
			this.logger.info("Periodic retraction sweep stopped")
		}

		// A paused queue never resolves onIdle; drop anything still pending
		// (matching pause semantics) and unblock the drain below.
		if (this.paused) {
			this.globalQueue.clear()
			this.globalQueue.start()
			this.paused = false
		}

		// Drain before disconnecting: bids still going out, settlements and retractions
		// all go through the Hyperbridge connection, and a retraction that finds it gone
		// leaves its deposit locked until the next run's sweep. Evaluations feed the
		// chain queues and settlements feed the retraction queue, so each stage is
		// drained before the one it feeds.
		await this.globalQueue.onIdle()
		const promises: Promise<void>[] = []
		this.chainQueues.forEach((queue) => {
			promises.push(queue.onIdle())
		})
		promises.push(this.settlementQueue.onIdle())
		promises.push(...this.activeRebalances)
		await Promise.all(promises)

		let drainTimer: NodeJS.Timeout | undefined
		const drained = await Promise.race([
			this.retractionQueue.onIdle().then(() => true),
			new Promise<false>((resolve) => {
				drainTimer = setTimeout(() => resolve(false), RETRACTION_DRAIN_TIMEOUT_MS)
			}),
		])
		clearTimeout(drainTimer)
		if (!drained) {
			this.logger.warn(
				{ queued: this.retractionQueue.size, inFlight: this.retractionQueue.pending },
				"Retractions did not finish in time; stopping anyway, the next run's sweep retracts what is left",
			)
			// Queued passes would only run against a closed connection.
			this.retractionQueue.clear()
		}

		// The bidding connection is ours (fromApi does not own it), so nothing
		// else will close this socket.
		await this.hyperbridgeApi?.disconnect().catch(() => {})
		this.hyperbridgeApi = undefined
		this.hyperbridge = undefined

		this.logger.info("All orders processed, filler stopped")
	}

	// Operations

	/**
	 * Whether the source gateway still holds escrow for every leg of the order:
	 * `"held"`, `"missing"` for a read that came back empty, or `"unverifiable"` when
	 * the read itself failed. The two failures are kept apart because they mean
	 * different things to an operator: a confirmed zero is a phantom or reorged
	 * commitment, while an unreadable escrow is an RPC fault that says nothing about
	 * the order.
	 *
	 * With `quorum`, every leg is read in one `readWithQuorum` call so each
	 * endpoint's vote is the whole escrow vector — an endpoint that disagrees on any
	 * leg fails to join the agreeing group. That is the read used right before
	 * bidding, where one endpoint alone should not vouch for a commitment a source
	 * reorg may have rewritten; a quorum of the endpoints that answer must. Without
	 * it, the legs are read on the single source client, as the pre-bid check has
	 * always done.
	 */
	private async verifyOrderOnSource(
		order: Order,
		quorum?: QuorumPublicClient,
	): Promise<"held" | "missing" | "unverifiable"> {
		if (order.inputs.length === 0) {
			this.logger.warn({ orderId: order.id }, "Order has no inputs, rejecting")
			return "missing"
		}

		const sourceClient = this.chainClientManager.getPublicClient(order.source)
		const intentGatewayAddress = this.configService.getIntentGatewayAddress(order.source)
		const commitment = order.id as HexString

		try {
			const escrows = quorum
				? await retryPromise(
						// The quorum's per-endpoint clients are stable for the cached
						// QuorumPublicClient, so readLegEscrow's per-client keying cache
						// keeps working across calls.
						() =>
							quorum.readWithQuorum(`_orders(${commitment})`, (client) =>
								Promise.all(
									order.inputs.map((input: TokenInfo, index: number) =>
										readLegEscrow(
											client,
											intentGatewayAddress as HexString,
											commitment,
											index,
											input.token as HexString,
										),
									),
								),
							),
						{
							maxRetries: 3,
							backoffMs: 250,
							logMessage: "Failed to read _orders on source chain under quorum",
						},
					)
				: await Promise.all(
						// Escrow is held per leg, keyed by the input's index; a gateway not yet upgraded to per-leg
						// escrow is read by token.
						order.inputs.map((input: TokenInfo, index: number) =>
							retryPromise(
								() =>
									readLegEscrow(
										sourceClient,
										intentGatewayAddress as HexString,
										commitment,
										index,
										input.token as HexString,
									),
								{
									maxRetries: 3,
									backoffMs: 250,
									logMessage: "Failed to read _orders on source chain",
								},
							),
						),
					)

			for (let i = 0; i < escrows.length; i++) {
				if (escrows[i] === 0n) {
					this.logger.warn(
						{
							orderId: order.id,
							source: order.source,
							inputIndex: i,
							token: order.inputs[i].token,
						},
						quorum
							? "Source escrow missing for input after the confirmation wait, skipping order"
							: "Phantom commitment: source escrow missing for input, skipping order",
					)
					return "missing"
				}
			}

			return "held"
		} catch (err) {
			this.logger.error(
				{ orderId: order.id, source: order.source, err },
				quorum ? "Failed to verify source escrow under quorum, skipping order" : "Failed to verify source escrow, skipping order",
			)
			return "unverifiable"
		}
	}

	private handleNewOrder(order: Order, transactionHash: string, blockHash?: string): void {
		if (this.paused) {
			this.logger.debug({ orderId: order.id }, "Filler is paused — dropping new order")
			return
		}
		// Use the global queue for the initial analysis
		// This can happen in parallel for PublicClient orders
		this.globalQueue.add(async () => {
			this.logger.info({ orderId: order.id }, "New order detected")
			// Ends a screening still retrying once this order is done with, however it ends.
			const screeningAbort = new AbortController()
			try {
				// Orders destined to chains this filler cannot fill on are expected
				// mainnet traffic, not faults — other fillers cover other lanes. They
				// used to fall through to the cache check below and be dropped with a
				// misleading "Shared cache is not initialized" ERROR, since the cache
				// is only ever populated for configured, non-watch-only chains.
				const destinationChainId = parseChainKey(order.destination)
				if (
					destinationChainId === null ||
					!this.configService.getConfiguredChainIds().includes(destinationChainId)
				) {
					this.logger.debug(
						{ orderId: order.id, destination: order.destination },
						"Order destination is not a configured chain, skipping",
					)
					return
				}
				if (this.isChainWatchOnly(destinationChainId)) {
					this.logger.info(
						{ orderId: order.id, destination: order.destination },
						"Order destination is watch-only, skipping",
					)
					// Same skip `evaluateOrder` records for its own watch-only check; this
					// intake check runs first, so without it the feed showed watch-only
					// orders as merely "detected" with no reason.
					this.monitor.emit("orderSkipped", { orderId: order.id, reason: "watch-only" })
					return
				}
				// An undelegated EOA's bid passes the bundler's estimate (the SolverAccount
				// code is injected by state override) and pays the Hyperbridge bid fees and
				// deposit for a fill that can never execute, so the chain is not bid on
				// until delegation succeeds. Not watch-only: that flag is persisted to the
				// config by the watch-only sync. The mark can be stale (a delegation that
				// mined late), so a marked chain is re-read before the order is turned away.
				if (this.undelegatedChains.has(destinationChainId) && !(await this.recheckDelegation(destinationChainId))) {
					this.logger.info(
						{ orderId: order.id, destination: order.destination },
						"Order destination is not delegated to the SolverAccount, skipping",
					)
					this.monitor.emit("orderSkipped", { orderId: order.id, reason: "undelegated" })
					return
				}

				// Early check: if solver selection is active, ensure hyperbridge is configured.
				// With the destination confirmed configured and filling above, a missing
				// entry now really is an initialization bug.
				const solverSelectionActive = this.contractService.getCache().getSolverSelection(order.destination)
				if (solverSelectionActive == null) {
					this.logger.error({ orderId: order.id }, "Shared cache is not initialized")
					this.monitor.emit("orderSkipped", {
						orderId: order.id,
						reason: "Solver selection not read for the destination chain",
					})
					return
				}
				if (solverSelectionActive && !this.hyperbridge && !this.orderbookClient) {
					this.logger.error(
						{ orderId: order.id },
						"Solver selection is active but neither Hyperbridge nor an orderbook is configured. Skipping order.",
					)
					return
				}

				if (!this.configService.isUserAllowed(order.user, order.source)) {
					this.logger.debug(
						{ orderId: order.id, user: order.user, source: order.source },
						"Order user not in allowlist, skipping",
					)
					return
				}

				// Guard against phantom commitments: a decode bug or malformed event
				// would yield a commitment that has no matching escrow on source.
				// Reject those before bidding/filling.
				if ((await this.verifyOrderOnSource(order)) !== "held") {
					return
				}

				// Confirmations are counted with BFT-quorum semantics across the
				// operator's configured endpoints, so with independent providers a
				// single compromised or reorged provider cannot vouch for inclusion
				// depth on cross-chain orders.
				const sourceQuorumClient = this.chainClientManager.getQuorumClient(order.source)
				// Base layer: stable-only USD value from ContractInteractionService
				const baseInputUsd = await this.contractService.getInputUsdValue(order)

				const canFillCache = new Map<FillerStrategy, boolean>()
				for (const strategy of this.strategies) {
					try {
						canFillCache.set(strategy, await strategy.canFill(order))
					} catch (err) {
						this.logger.error({ orderId: order.id, strategy: strategy.name, err }, "Error checking canFill")
						canFillCache.set(strategy, false)
					}
				}

				let inputUsdValue = baseInputUsd
				// Whether anything could put a dollar figure on this order at all. The
				// stable-only base reads zero for an exotic input, and a zero would size
				// the confirmation wait at the shallowest point of the curve.
				let valued = baseInputUsd.gt(0)
				for (const [strategy, canFill] of canFillCache) {
					if (!canFill || typeof strategy.getOrderUsdValue !== "function") continue
					try {
						const stratValue = await strategy.getOrderUsdValue(order)

						if (stratValue != null) {
							inputUsdValue = Decimal.max(baseInputUsd, stratValue.inputUsd)
							valued = true
							break
						}
					} catch (err) {
						this.logger.error(
							{ orderId: order.id, strategy: strategy.name, err },
							"Error getting strategy-specific inputUsdValue",
						)
					}
				}

				const isCrossChain = order.source !== order.destination
				let requiredConfirmations = 0
				if (isCrossChain) {
					const fillableStrategies = [...canFillCache].filter(([, canFill]) => canFill)
					if (fillableStrategies.length === 0) {
						this.logger.debug(
							{ orderId: order.id, source: order.source, destination: order.destination },
							"Skipping cross-chain order: no strategy can fill it",
						)
						return
					}
					if (!fillableStrategies.some(([strategy]) => strategy.confirmationPolicy)) {
						this.logger.warn(
							{ orderId: order.id, source: order.source, destination: order.destination },
							"Skipping cross-chain order: no fillable strategy has a confirmation policy configured",
						)
						return
					}
					// An order nothing could value waits as long as the deepest order on
					// the curve. The curve clamps at its last point, so this is its top.
					// Treating unknown as zero would be the shallowest wait on the order
					// there is least reason to trust.
					if (!valued) {
						this.logger.warn(
							{ orderId: order.id, source: order.source },
							"No dollar value for this order; waiting the deepest confirmation the policy allows",
						)
					}
					const depthUsd = valued ? inputUsdValue.toNumber() : Number.MAX_SAFE_INTEGER
					for (const [strategy, canFill] of canFillCache) {
						if (!canFill || !strategy.confirmationPolicy) continue
						requiredConfirmations = Math.max(
							requiredConfirmations,
							strategy.confirmationPolicy.getConfirmationBlocks(getChainId(order.source)!, depthUsd),
						)
					}
				}

				// Fail closed without the block the placement was scanned from: the
				// depth below is counted against that block, and a placement re-mined
				// elsewhere keeps its transaction hash under a new nonce — and so a new
				// commitment — so a fill could otherwise be bid on a dead order. The
				// built-in ChainScanner always reports it from the mined log.
				if (requiredConfirmations > 0 && !blockHash) {
					this.logger.warn(
						{ orderId: order.id, source: order.source, transactionHash },
						"Skipping cross-chain order: the scanner did not report the block its placement was mined in",
					)
					this.monitor.emit("orderSkipped", { orderId: order.id, reason: "Placement block unknown" })
					return
				}

				// The bids are signed from what the evaluation caches, after the confirmations it runs
				// beside, so that lives as long as the confirmations take on the source chain on top of
				// the cache's own lifetime. Entries keep the expiry they were written with, so the wait
				// is released once the evaluation is over.
				const confirmationWaitMs =
					requiredConfirmations > 0 ? await this.confirmationWaitMs(order.source, requiredConfirmations) : 0
				const releaseWait =
					order.id && requiredConfirmations > 0
						? this.contractService.cacheService.extendForConfirmations(order.id, confirmationWaitMs)
						: undefined

				// Run confirmation waiting and evaluation in parallel.
				// The AbortController lets evaluateOrder cancel the confirmation
				// loop early when the order turns out to be unprofitable.
				const abortController = new AbortController()
				const confirmStartMs = Date.now()

				// Screened once the evaluation would bid, so an order nobody here bids on is never
				// sent to be screened, and beside what is left of the confirmation wait. It keeps
				// asking through a passing outage for at least as long as that wait. A drop ends the
				// wait early, as an unprofitable evaluation does.
				let screening: Promise<string | null> | undefined
				const screened = () =>
					(screening ??= this.screeningDrop(order, {
						budgetMs: confirmationWaitMs,
						signal: screeningAbort.signal,
					}))

				// Single-provider setups keep the tight 300ms poll; quorum setups
				// fan every poll out to all providers, so poll less aggressively
				// to stay within their rate limits.
				const confirmationPollMs = sourceQuorumClient.size > 1 ? 1000 : 300
				const waitForConfirmations = async (): Promise<"confirmed" | "aborted" | "reorged"> => {
					// Nothing to wait for: same-chain orders (and zero-valued curve
					// points) require no confirmations, and the quorum read they'd
					// otherwise run gains nothing — it would only gate the fill on
					// third-party RPC availability, where a transient QuorumError
					// rejects the surrounding Promise.all and drops the order.
					if (requiredConfirmations <= 0) return "confirmed"

					// handleNewOrder dropped every cross-chain order without a placement
					// block, and the same-chain orders returned just above, so a read
					// past here always has a block to compare against.
					const placementBlock = blockHash as string

					// The count is only meaningful while the quorum still places the
					// transaction in the block the placement was scanned from: a reorg
					// that re-mines it elsewhere keeps the transaction hash but gives it
					// a new nonce, and so a new commitment. A mismatch is reported once,
					// here, for both the initial read and every poll.
					const movedBlock = (inclusion: TransactionInclusion): boolean => {
						if (inclusion.blockHash.toLowerCase() === placementBlock.toLowerCase()) return false
						this.logger.warn(
							{
								orderId: order.id,
								transactionHash,
								scannedBlockHash: placementBlock,
								quorumBlockHash: inclusion.blockHash,
								quorumBlockNumber: inclusion.blockNumber.toString(),
							},
							"Order placement moved to another block during the confirmation wait; its commitment may have changed, skipping order",
						)
						return true
					}

					let inclusion = await retryPromise(
						() =>
							sourceQuorumClient.getTransactionInclusion({
								hash: transactionHash as HexString,
							}),
						{
							maxRetries: 3,
							backoffMs: 250,
							logMessage: "Failed to get initial transaction confirmations",
						},
					)
					if (movedBlock(inclusion)) return "reorged"

					let currentConfirmations = inclusion.confirmations
					this.logger.info(
						{ orderId: order.id, requiredConfirmations, currentConfirmations },
						"Order confirmation requirements",
					)

					while (currentConfirmations < requiredConfirmations) {
						if (abortController.signal.aborted) return "aborted"
						await new Promise((resolve) => setTimeout(resolve, confirmationPollMs))
						if (abortController.signal.aborted) return "aborted"
						inclusion = await retryPromise(
							() =>
								sourceQuorumClient.getTransactionInclusion({
									hash: transactionHash as HexString,
								}),
							{
								maxRetries: 3,
								backoffMs: 250,
								logMessage: "Failed to get transaction confirmations",
							},
						)
						if (movedBlock(inclusion)) return "reorged"
						currentConfirmations = inclusion.confirmations
						this.logger.debug({ orderId: order.id, currentConfirmations }, "Order confirmation progress")
					}

					this.logger.info({ orderId: order.id, currentConfirmations }, "Order confirmed on source chain")
					return "confirmed"
				}

				// Run confirmation and evaluation in parallel
				const [confirmation, evaluationResult] = await Promise.all([
					waitForConfirmations(),
					this.evaluateOrder(order, canFillCache).then((result) => {
						if (!result) abortController.abort()
						else
							void screened().then((drop) => {
								if (drop) abortController.abort()
							})
						return result
					}),
				]).finally(() => releaseWait?.())
				const confirmDurationSec = (Date.now() - confirmStartMs) / 1000
				this.monitor.emit("orderTiming", {
					orderId: order.id,
					phase: "confirmation",
					durationSec: confirmDurationSec,
				})

				// Evaluation already reported why it passed on the order.
				if (!evaluationResult) return
				// A placement that moved is dead whatever screening says, so it is not waited on.
				if (confirmation === "reorged") {
					this.monitor.emit("orderSkipped", { orderId: order.id, reason: "Source placement reorged" })
					return
				}
				// Before the rest of the confirmation result: a drop here is what cut the wait short.
				const screeningDrop = await screened()
				if (screeningDrop) {
					this.monitor.emit("orderSkipped", { orderId: order.id, reason: screeningDrop })
					return
				}
				if (confirmation !== "confirmed") return
				// The pre-wait read was one endpoint at the scan head. A reorg during the
				// wait can re-mine the placement under a new nonce and commitment — the
				// same transaction hash, a different commitment — so the source escrow is
				// re-read on a quorum right before bidding: the bid is only safe while a
				// quorum still agrees the commitment holds escrow.
				if (requiredConfirmations > 0) {
					const escrow = await this.verifyOrderOnSource(order, sourceQuorumClient)
					if (escrow !== "held") {
						this.monitor.emit("orderSkipped", {
							orderId: order.id,
							reason:
								escrow === "missing"
									? "Source escrow missing after confirmations"
									: "Source escrow unverifiable after confirmations",
						})
						return
					}
				}

				// Execute immediately
				this.executeOrder(
					order,
					evaluationResult.strategy,
					solverSelectionActive,
					inputUsdValue,
					evaluationResult.profitability,
					() => this.evaluateOrder(order, canFillCache),
				)
			} catch (error) {
				this.logger.error({ orderId: order.id, err: error }, "Error processing order")
			} finally {
				screeningAbort.abort()
			}
		})
	}

	/**
	 * Why a mainnet order must be dropped after screening, or null when it may be bid on. A testnet
	 * order is never screened. A mainnet order is dropped when Elliptic flags its user or
	 * beneficiary, and when it could not be screened at all, including for want of a screener:
	 * no mainnet order is bid on unscreened. Never rejects.
	 */
	private async screeningDrop(order: Order, options: ScreenOptions): Promise<string | null> {
		if (!requiresScreening(order)) return null
		if (!this.screener) {
			this.logger.error({ orderId: order.id }, "No order screener is configured; dropping the mainnet order")
			return "Screening unavailable: no screener"
		}
		const decision = await this.screener.screen(order, options).catch((err: unknown) => ({
			kind: "unavailable" as const,
			code: "SCREENER_ERROR",
			message: describeError(err),
		}))
		switch (decision.kind) {
			case "clear":
				this.logger.debug({ orderId: order.id }, "Order passed screening")
				return null
			case "flagged":
				this.logger.warn(
					{ orderId: order.id, user: order.user, beneficiary: order.output.beneficiary },
					"Screening flagged the order's user or beneficiary; dropping it",
				)
				return "Screening flagged the order"
			case "unavailable":
				this.logger.warn(
					{ orderId: order.id, code: decision.code, message: decision.message },
					"Could not screen the order; dropping it",
				)
				return `Screening unavailable: ${decision.code}`
		}
	}

	private async evaluateOrder(
		order: Order,
		canFillCache: Map<FillerStrategy, boolean>,
	): Promise<{ strategy: FillerStrategy; profitability: number } | null> {
		// Check if watch-only mode is enabled for the destination chain
		const destChainId = getChainId(order.destination)
		const isWatchOnly = destChainId !== undefined && this.isChainWatchOnly(destChainId)

		if (isWatchOnly) {
			this.logger.info(
				{
					orderId: order.id,
					sourceChain: order.source,
					destChain: order.destination,
					destChainId,
					user: order.user,
					inputs: order.inputs,
					outputs: order.output.assets,
					watchOnly: true,
				},
				"Order detected in watch-only mode (execution skipped)",
			)
			// Emitted as a skip, not a bespoke "detected" event: every other
			// not-filled path reports `orderSkipped`, and nothing consumed the old
			// event — so watch-only orders were absent from the activity feed and
			// the skip metric entirely.
			this.monitor.emit("orderSkipped", { orderId: order.id, reason: "watch-only" })
			return null
		}

		const destinationHead = await this.destinationHead(order)
		// A fill lands in a block after this head, and `fillOrder` reverts `Expired` once the
		// chain is past the deadline, so a deadline at the head is already out of reach.
		if (destinationHead !== null && order.deadline <= destinationHead) {
			this.logger.info(
				{
					orderId: order.id,
					destChain: order.destination,
					deadline: order.deadline.toString(),
					head: destinationHead.toString(),
				},
				"Skipping order: its deadline has passed on the destination chain",
			)
			this.monitor.emit("orderSkipped", {
				orderId: order.id,
				reason: "Order deadline has passed on the destination chain",
			})
			return null
		}

		const evalStartMs = Date.now()
		const eligibleStrategies = await Promise.all(
			this.strategies.map(async (strategy) => {
				if (!canFillCache.get(strategy)) return null

				const profitability = await strategy.calculateProfitability(order)
				return { strategy, profitability }
			}),
		)

		// A partial fill is exempt from the profit floor. It collects no `order.fees`
		// and hands over less than the order asked for, so what it earns is the margin
		// the operator built into the limit order. The strategy has already refused one
		// whose margin the operator's book shows to be too thin; one the book cannot
		// measure scores zero, and stands on the operator's rate.
		const fillsPartially = this.fillsPartially(order)
		// So is an order at or above `minOrderSizeUsd` whose fees fall short of its gas:
		// the strategy let it through without the fee check, and it scores the shortfall
		// when the book cannot measure its margin.
		const feeCheckWaived = this.feeCheckWaived(order)
		const validStrategies = eligibleStrategies
			.filter(
				(s): s is NonNullable<typeof s> =>
					s !== null && (s.profitability > 0 || fillsPartially || feeCheckWaived),
			)
			.sort((a, b) => b.profitability - a.profitability)

		const evalDurationSec = (Date.now() - evalStartMs) / 1000
		this.monitor.emit("orderTiming", { orderId: order.id, phase: "evaluation", durationSec: evalDurationSec })

		if (validStrategies.length === 0) {
			// Nothing able to fill it is not a price that loses money. Each strategy logs its
			// own reason just before this line.
			const priced = eligibleStrategies.some((s) => s !== null)
			this.logger.warn(
				{ orderId: order.id },
				priced ? "No profitable strategy found for order" : "No strategy can fill this order",
			)
			this.monitor.emit("orderSkipped", {
				orderId: order.id,
				reason: priced ? "No profitable strategy" : "No strategy can fill this order",
			})
			return null
		}

		this.logger.trace(
			{
				orderId: order.id,
				strategy: validStrategies[0].strategy.name,
				profitability: validStrategies[0].profitability.toString(),
			},
			"Order evaluation complete - profitable strategy found",
		)

		return validStrategies[0]
	}

	/**
	 * How long `confirmations` take on `chain`, at the block time measured when simplex started.
	 * Zero when there is no block time to be had: the order then keeps the cache's own lifetime,
	 * and an evaluation that expires before its bids is redone.
	 */
	private async confirmationWaitMs(chain: string, confirmations: number): Promise<number> {
		try {
			return Math.ceil(confirmations * (await this.contractService.blockTimeSeconds(chain)) * 1000)
		} catch (err) {
			this.logger.warn({ chain, err }, "Could not read the block time to size the order's cache lifetime")
			return 0
		}
	}

	/**
	 * The destination chain's latest block number, the clock `order.deadline` is read on.
	 *
	 * Null when the read fails. That is not an answer about the order, so evaluation goes
	 * on: the gas estimate simulates the same deadline check and refuses an expired order.
	 */
	private async destinationHead(order: Order): Promise<bigint | null> {
		try {
			return await this.chainClientManager.getPublicClient(order.destination).getBlockNumber()
		} catch (err) {
			this.logger.warn(
				{ orderId: order.id, destChain: order.destination, err },
				"Could not read the destination head to check the order's deadline",
			)
			return null
		}
	}

	/**
	 * Whether the strategy's evaluation concluded in a deliberate partial fill.
	 *
	 * Read from a flag the strategy sets only once it has an answer, never inferred
	 * from the outputs it cached along the way: those are written before the profit
	 * gates run, so an order the strategy went on to REFUSE still has a plan sitting
	 * in the cache. Inferring from it exempted those refusals from the floor below
	 * and filled them.
	 */
	private fillsPartially(order: Order): boolean {
		if (!order.id) return false
		return this.contractService.cacheService.isPartialFill(order.id)
	}

	/**
	 * Whether the strategy's evaluation let a bid through without the fee check, because
	 * the order is at or above the operator's minimum size. Read from a flag the strategy
	 * sets only once it has an answer, as {@link fillsPartially} is.
	 */
	private feeCheckWaived(order: Order): boolean {
		if (!order.id) return false
		return this.contractService.cacheService.isFeeCheckWaived(order.id)
	}

	private executeOrder(
		order: Order,
		bestStrategy: FillerStrategy,
		solverSelectionActive: boolean,
		inputUsdValue: Decimal,
		profitUsd: number,
		reevaluate?: () => Promise<{ strategy: FillerStrategy; profitability: number } | null>,
	): void {
		// Get the chain-specific queue
		const chainQueue = this.chainQueues.get(getChainId(order.destination)!)
		if (!chainQueue) {
			this.logger.error({ chain: order.destination }, "No queue configured for chain")
			return
		}

		// Execute with the most profitable strategy using the chain-specific queue
		// This ensures transactions for the same chain are processed sequentially
		const queuedAtMs = Date.now()
		// Set once the task starts, and given back once it is over, however it ends.
		let unpin: (() => void) | undefined
		chainQueue.add(async () => {
			const queueDurationSec = (Date.now() - queuedAtMs) / 1000
			this.monitor.emit("orderTiming", { orderId: order.id, phase: "queue_wait", durationSec: queueDurationSec })

			const cache = this.contractService.cacheService
			// The evaluation these bids were priced by stays alive until the last of them is
			// sent: a slow submission would otherwise expire the gas estimate the rest sign.
			unpin = order.id ? cache.pinOrder(order.id) : undefined
			// The pin keeps only what is still live, and confirmations slower than the block time
			// predicted, or this queue, can outlast the evaluation. Its gas estimate, the first thing
			// it caches and what every bid signs, is then gone along with everything cached after it,
			// so the order is evaluated again before any bid goes out: every bid on it is still
			// priced by one evaluation, and a fresh one.
			if (order.id && reevaluate && !cache.getGasEstimate(order.id)) {
				this.logger.info({ orderId: order.id }, "Order evaluation expired before bidding, evaluating it again")
				const evaluation = await reevaluate()
				// The evaluation reported why it passed on the order.
				if (!evaluation) return
				bestStrategy = evaluation.strategy
				profitUsd = evaluation.profitability
			}

			this.logger.trace(
				{ orderId: order.id, strategy: bestStrategy.name, chain: order.destination },
				"Executing order",
			)

			// One bid per limit order that priced this fill. Each is its own fill at the
			// gateway, which clamps it against whatever is still outstanding, so the
			// bids are sent in turn rather than added up. A plan-less order (nothing
			// limit-order priced it) still sends the one bid it always did. Nothing is
			// held against the limit order: its on-chain budget refuses a fill past its
			// cap, in the same calldata as the fill.
			const plans = this.limitOrders && order.id ? cache.getBidPlans(order.id) : []
			let lastResult: FillResult | undefined
			// The order's volume and profit are for the order, not for one plan's bid, so the first
			// placed bid carries them and the rest do not.
			let valued = false
			// Each bid's nonce key binds its own calldata, so every bid is the first
			// sequence of a key no other bid shares and executes on its own: none waits
			// on another, and one that is never selected strands nothing. The plans come
			// best offer first, which is the order they go out in.
			for (const plan of plans.length > 0 ? plans : [undefined]) {
				// The order can complete, by our earlier bid or a rival's, while this loop is
				// still placing bids. Every bid after that can only revert with `Filled()`, yet
				// each would pay the placement fee and lock a deposit.
				if (order.id && this.hasCompleted(order.id)) {
					this.logger.info({ orderId: order.id }, "Order completed while bidding; placing no more bids on it")
					break
				}
				let pricedBy: BidPricing | undefined
				if (plan) {
					// The plan was cached when the order was evaluated, and the limit order that
					// priced it can have been cancelled, expired or closed since. A bid placed now
					// goes out at a price the order has withdrawn, after the retraction of its
					// bids took its snapshot, and nothing would retract it until the stale-bid sweep.
					const stands = await this.limitOrderStands(plan.limitOrderId)
					if (stands !== true) {
						this.logger.info(
							{ orderId: order.id, limitOrder: plan.limitOrderId, unreadable: stands === undefined },
							"Skipping a bid: the limit order that priced it no longer stands behind it",
						)
						continue
					}
					// What this bid signs. `executeOrder` reads these back out, so they are
					// set per bid rather than once per order.
					if (order.id) {
						cache.setFillerOutputs(order.id, plan.fillerOutputs, plan.fillerInputs, plan.budget)
						cache.setPartialFill(order.id, plan.partialFill)
						if (plan.fundingCalls.length > 0) cache.setFundingPrepends(order.id, plan.fundingCalls)
						else cache.clearFundingPrepends(order.id)
					}
					const take = plan.fillerInputs[plan.leg]?.amount
					pricedBy = {
						limitOrderId: plan.limitOrderId,
						payout: plan.payout.toString(),
						...(take !== undefined ? { take: take.toString() } : {}),
						...(plan.inputDecimals !== undefined ? { takeDecimals: plan.inputDecimals } : {}),
					}
				}

				try {
					const execStartMs = Date.now()
					const venues = solverSelectionActive ? await this.bidVenues() : undefined
					const result = await bestStrategy.executeOrder(order, venues)
					const execDurationSec = (Date.now() - execStartMs) / 1000
					// Live somewhere: Hyperbridge took it or has it pooled, or the orderbook holds it.
					const placed = result.success || result.pending === true || orderbookHoldsBid(result.orderbook)
					this.monitor.emit("orderTiming", {
						orderId: order.id,
						phase: "execution",
						durationSec: execDurationSec,
					})
					this.logger.trace({ orderId: order.id, result }, "Order execution completed")

					// Persist the bid FIRST, before any telemetry. By this point the bid is
					// already on Hyperbridge holding a deposit, and the only way to reclaim
					// it is to retract it — which the sweep can only do for bids it can find
					// here. Anything between the submission and this write is something that
					// can strand money: a consumer's event listener throwing, an
					// operator-supplied store rejecting on a connection blip, a disk error.
					if (result.commitment) {
						const commitment = result.commitment as HexString
						await this.bidStorage?.store({
							commitment,
							bid: result.bid,
							extrinsicHash: (result.txHash as HexString) || undefined,
							success: result.success,
							pending: result.pending === true,
							error: result.error,
							onOrderbook: orderbookHoldsBid(result.orderbook),
							pricedBy,
						})

						if (this.pendingRetractions.delete(commitment)) {
							this.logger.info({ commitment }, "OrderFilled arrived before bid was stored, retracting now")
							this.enqueueRetraction(commitment)
							await this.bidStorage?.markDead(commitment)
						} else if (
							this.bidStorage &&
							(result.success || result.pending === true) &&
							this.hasCompleted(commitment)
						) {
							// The order completed while this bid was going out. The fill's own
							// retraction may already have taken its snapshot of the rows, and then
							// nothing else retracts this one before the stale-bid TTL. Only this bid:
							// a pass that still covers it finds it retracted and skips it.
							this.logger.info(
								{ commitment, bid: result.bid },
								"Order completed while this bid went out, retracting it now",
							)
							this.enqueueRetraction(commitment, result.bid ? { bids: [result.bid] } : undefined)
							await this.bidStorage.markDead(commitment)
						} else if (
							plan &&
							result.bid &&
							(result.success || result.pending === true) &&
							(await this.limitOrderStands(plan.limitOrderId)) === false
						) {
							// The limit order closed while this bid went out. Its retraction took
							// its snapshot of the order's rows before this one was stored, so
							// nothing else retracts this bid before the stale-bid sweep. Only this
							// bid: the order's other bids are already covered by that pass. A pass
							// that cannot close it flags the row dead itself.
							this.logger.info(
								{ commitment, bid: result.bid, limitOrder: plan.limitOrderId },
								"The limit order closed while this bid went out, retracting it now",
							)
							this.enqueueRetraction(commitment, { bids: [result.bid] })
						}
					}

					if (result.success || (placed && !result.pending)) {
						this.monitor.emit("orderFilled", {
							orderId: order.id,
							hash: result.txHash,
							volumeUsd: inputUsdValue.toNumber(),
							profitUsd,
							chainId: getChainId(order.source),
							// Under solver selection "success" means the bid was accepted by
							// Hyperbridge or the orderbook, not that the order is filled; the
							// commitment says which.
							commitment: result.commitment,
						})
					}
					this.monitor.emit("orderExecuted", {
						orderId: order.id,
						// An accepted bid, on either venue. A bid Hyperbridge refused that the
						// orderbook holds is a bid a swapper can execute, not a failure.
						success: placed,
						txHash: result.txHash,
						strategy: bestStrategy.name,
						commitment: result.commitment,
						error: placed ? undefined : result.error,
						// What the order's placed bids are worth if a swapper takes them.
						...(placed && !valued ? { volumeUsd: inputUsdValue.toNumber(), profitUsd } : {}),
					})
					if (placed) valued = true

					lastResult = result
					continue
				} catch (error) {
					// One bid failing is not the order failing. A bid that lands after the
					// order is full reverts with `Filled()`, which is an ordinary outcome
					// here, and the next bid still deserves its turn.
					this.logger.error({ orderId: order.id, err: error }, "Bid failed")
					continue
				}
			}

			if (!lastResult) return
			return lastResult
			// The queued promise is nobody's return value, so the rethrow above would be an
			// unhandled rejection — which this process has no handler for and Node turns
			// into an exit, stopping the retraction sweep for every other outstanding bid.
		})
			.catch((err) => this.logger.error({ orderId: order.id, err }, "Order execution task failed"))
			.finally(() => unpin?.())
	}

	/**
	 * The venues a bid goes to. The orderbook always; Hyperbridge when there is a connection and
	 * the account holds BRIDGE for the deposit, which the gate decides per bid.
	 */
	private async bidVenues(): Promise<BidVenues> {
		return new BidVenues(
			{
				hyperbridge: this.hyperbridge ? await this.hyperbridge : undefined,
				orderbook: this.orderbookClient,
				bridgeBalance: this.bridgeBalance,
			},
			this.logger,
		)
	}

	private async handleOrderFilledOnChain(
		commitment: HexString,
		filler: string,
		chainId: number,
		outputs: TokenInfo[] = [],
		inputs: TokenInfo[] = [],
		complete = true,
		transactionHash?: string,
		logIndex?: number,
		blockNumber?: bigint,
		seenAtMs?: number,
	): Promise<void> {
		const ours = filler.toLowerCase() === this.fillerAddress.toLowerCase()
		// Top up EntryPoint deposit if we were the filler, but only on chains
		// without any paymaster (paymaster chains pay gas in ERC-20 tokens).
		if (ours) {
			await this.settleFilledLimitOrder(
				commitment,
				chainId,
				outputs,
				inputs,
				transactionHash,
				logIndex,
				blockNumber,
				seenAtMs,
			)
			const chain = `EVM-${chainId}`
			if (!hasPaymaster(chain, this.configService)) {
				const targetGasUnits = this.configService.getTargetGasUnits()
				this.contractService.topUpEntryPointDeposit(chain, targetGasUnits, 1_000_000n).catch((err) => {
					this.logger.error({ commitment, chain, err }, "Post-fill EntryPoint deposit top-up failed")
				})
			}
		}

		if (!this.bidStorage || !this.hyperbridge) {
			return
		}

		// Our own partial fill leaves the order open, and our other bids on it, at
		// other levels of our book, may fill the rest. They are retracted when the
		// order completes, whoever completes it, or by the stale-bid sweep.
		if (ours && !complete) return

		// Flag the deferral before reading, not after. The bid write on the fill path
		// is now awaited, so it can land in the gap between these two statements; with
		// the old read-then-add order that bid would sit in pendingRetractions with
		// nobody left to claim it, and wait out the full stale-bid TTL. Adding first
		// means whichever side observes the other's write does the retraction, and
		// `delete` returning a boolean keeps exactly one of them doing it.
		this.pendingRetractions.add(commitment)

		const rows = await this.bidStorage.byCommitments([commitment])
		if (rows.length === 0) {
			this.logger.debug(
				{ commitment, filler, chainId },
				"OrderFilled received before bid stored, deferring retraction",
			)
			return
		}
		if (!this.pendingRetractions.delete(commitment)) {
			// The fill path claimed it while we were reading.
			return
		}

		// Any live row, not the newest: one bid on the order can have been retracted on
		// its own while the others stand.
		if (!rows.some(isLiveBid)) {
			this.logger.debug({ commitment }, "Bid already retracted, skipping")
			return
		}

		// Retract first, flag second. markDead only buys a faster *retry* — the sweep
		// re-attempts dead bids without waiting out the TTL — so letting a failed
		// flag-write suppress the retraction itself inverts the intent.
		this.enqueueRetraction(commitment)
		await this.bidStorage.markDead(commitment)
	}

	/**
	 * A rival completed an order we bid on. `_filled[commitment]` is now set, so
	 * every bid of ours on it can only revert with `Filled()`: retract them, which
	 * returns their Hyperbridge deposits now rather than when the stale-bid sweep
	 * reaches them.
	 *
	 * Only a complete fill closes the order. After a rival's partial fill our bid
	 * may still fill the rest, so it is left standing.
	 *
	 * Orders we never bid on are the common case and end here without touching
	 * the deferral set, which would otherwise keep one entry per rival fill.
	 */
	private async handleRivalCompletion(
		commitment: HexString,
		filler: string,
		chainId: number,
		txHash?: string,
	): Promise<void> {
		if (!this.bidStorage) return
		const rows = await this.bidStorage.byCommitments([commitment])
		// A bid only the orderbook holds is lost too, though it has nothing to retract.
		if (!rows.some((row) => isLiveBid(row) || isOrderbookOnly(row))) return
		this.monitor.emit("orderLost", { commitment, chainId, filler, txHash })
		if (!rows.some(isLiveBid)) return
		this.logger.info({ commitment, filler, chainId }, "A rival completed an order we bid on, retracting our bids")
		await this.handleOrderFilledOnChain(commitment, filler, chainId)
	}

	/**
	 * Settles a fill of ours against the limit orders that priced our bids on its order.
	 *
	 * The fill is attributed to one of those bids and recorded against that bid's
	 * limit order, for its history and profit. Then every limit order that priced one
	 * of our bids on the order is brought down to its on-chain tally, which is what
	 * counted the fill: `remaining` follows the chain, not arithmetic here. A partial
	 * fill and a completing one take the same path.
	 *
	 * Nothing here throws for a sync that failed or a chain that does not show the fill
	 * yet; the periodic tally reconciliation lowers the order instead.
	 */
	private async settleFilledLimitOrder(
		commitment: HexString,
		chainId: number,
		outputs: TokenInfo[],
		inputs: TokenInfo[] = [],
		transactionHash?: string,
		logIndex?: number,
		blockNumber?: bigint,
		seenAtMs?: number,
	): Promise<void> {
		if (!this.bidStorage || !this.limitOrders) return
		const rows = (await this.bidStorage.byCommitments([commitment])).filter((row): row is PricedBid => row.pricedBy != null)
		if (rows.length === 0) return

		try {
			await this.recordExecutedFill(
				commitment,
				chainId,
				rows,
				outputs,
				inputs,
				transactionHash,
				logIndex,
				blockNumber,
				seenAtMs,
			)
		} finally {
			for (const limitOrderId of new Set(rows.map((row) => row.pricedBy.limitOrderId))) {
				await this.syncLimitOrder(commitment, limitOrderId, blockNumber)
				await this.retractBidsOfClosedLimitOrder(limitOrderId)
			}
		}
	}

	/**
	 * Records the fill against the limit order of the bid it executed.
	 *
	 * A bid that failed outright cannot have executed, and a bid executes at most once,
	 * so one already recorded against this order is passed over. A retracted bid is not:
	 * retraction takes it out of discovery but does not stop a placer that already fetched
	 * it, which can execute it until its `validUntil`. A retracted bid placed longer before
	 * the fill than its validity window cannot have executed and is passed over; the window is
	 * counted back from when the fill happened, not from when it is settled, which can be long
	 * after behind the settlement queue (see `fillTimeMs`). The
	 * same fill delivered twice, which a scanner replaying from a cursor can do, is recorded
	 * once: a fill is named by its transaction hash and log index, since one transaction can
	 * carry several of our fills.
	 *
	 * Deduplication is weaker where those are missing. A fill with no transaction hash
	 * cannot be named, and a bid row with no `bid` identifier cannot be told from the
	 * others on its swap, so a replay of either may be recorded again. Only rows from
	 * before bids carried an identifier and logs that carried no hash are affected.
	 *
	 * A multi-leg swap can be priced by limit orders that pay different tokens, so
	 * the delivery is read per limit order and only bids whose order pays a token the
	 * fill delivered are candidates. The fill is attributed by the escrow it released
	 * (see `executedPricing`): a retracted bid at a better rate must not take the fill from a
	 * live bid whose take covers that escrow, so retracted bids are attributed only when no
	 * live bid could have been it. A live bid the escrow rules out does not hide a retracted
	 * one that covers it.
	 */
	private async recordExecutedFill(
		commitment: HexString,
		chainId: number,
		rows: PricedBid[],
		outputs: TokenInfo[],
		inputs: TokenInfo[],
		transactionHash?: string,
		logIndex?: number,
		blockNumber?: bigint,
		seenAtMs: number = Date.now(),
	): Promise<void> {
		const recorded = (
			await Promise.all(
				[...new Set(rows.map((row) => row.pricedBy.limitOrderId))].map((id) => this.limitOrders!.fills(id, 500)),
			)
		)
			.flat()
			.filter((fill) => fill.commitment === commitment)
		if (
			transactionHash &&
			recorded.some(
				(fill) =>
					fill.transactionHash === transactionHash &&
					(logIndex === undefined || fill.logIndex === null || fill.logIndex === logIndex),
			)
		) {
			return
		}
		const filledBids = new Set(recorded.map((fill) => fill.bid).filter((bid) => bid !== null))

		const unfilled = rows.filter(
			(row) => (row.success || row.pending || row.onOrderbook) && !(row.bid && filledBids.has(row.bid)),
		)
		// Counted back from when the fill happened. Settlement waits behind the queue, so
		// counting from now would stretch the window by however long it waited and
		// attribute the fill to a bid that could no longer have executed. The time only
		// matters to a retracted bid or one the orderbook alone held, which nothing
		// retracts, so the block is not read otherwise.
		const windowed = (row: StoredBid) => row.retracted || isOrderbookOnly(row)
		const filledAtMs = unfilled.some(windowed) ? await this.fillTimeMs(chainId, blockNumber, seenAtMs) : seenAtMs
		const executableSince = sqliteDatetime(new Date(filledAtMs - this.retractedBidWindowMs()))
		const candidates = unfilled.filter((row) => !windowed(row) || row.createdAt >= executableSince)
		if (candidates.length === 0) return

		const released = inputs.reduce((sum, input) => sum + input.amount, 0n)
		const deliveries = new Map<string, Delivery>()
		for (const id of new Set(candidates.map((row) => row.pricedBy.limitOrderId))) {
			const delivery = await this.deliveredAgainst(id, chainId, outputs)
			if (delivery !== null) deliveries.set(id, delivery)
		}
		const paying = candidates.filter((row) => deliveries.has(row.pricedBy.limitOrderId))
		if (paying.length === 0) {
			this.logger.warn(
				{ commitment, limitOrders: candidates.map((row) => row.pricedBy.limitOrderId) },
				"Fill carried no output these limit orders pay; not recording it",
			)
			return
		}

		const settled = executedPricing(
			paying.filter((row) => !row.retracted).map((row) => row.pricedBy),
			paying.filter((row) => row.retracted).map((row) => row.pricedBy),
			(bid) => deliveries.get(bid.limitOrderId)!.scaled,
			released,
		)
		const delivered = deliveries.get(settled.limitOrderId)!
		const row = paying.find((candidate) => candidate.pricedBy === settled)!
		const charged = chargedFor(settled, delivered, released)
		const amount = charged < BigInt(settled.payout) ? charged : BigInt(settled.payout)
		if (amount <= 0n) return
		// What the fill took in, for the profit worked out from it later. The event counts the
		// escrow in the input token's own units, and only the bid knows that token's decimals.
		const takenIn =
			released > 0n && settled.takeDecimals !== undefined ? toScaled(released, settled.takeDecimals) : null

		await this.limitOrders!.recordFill({
			limitOrderId: settled.limitOrderId,
			commitment,
			bid: row.bid,
			amount: amount.toString(),
			amountIn: takenIn?.toString() ?? null,
			transactionHash: transactionHash ?? null,
			logIndex: logIndex ?? null,
		})
		this.logger.info(
			{ commitment, limitOrder: settled.limitOrderId, bid: row.bid, amount: amount.toString() },
			"Recorded the fill against the limit order that priced it",
		)
	}

	/**
	 * Retracts the bids of a limit order the fill left closed (filled, cancelled or expired),
	 * which can no longer pay out at its price. While the order is live its other bids are
	 * left to the chain: `debitOrder` refuses a fill past its budget, and the gas of such a
	 * revert is the accepted cost of not holding anything locally. Never throws.
	 */
	private async retractBidsOfClosedLimitOrder(limitOrderId: string): Promise<void> {
		try {
			const order = await this.limitOrders?.get(limitOrderId)
			if (order && (order.status === "open" || order.status === "resizing")) return
		} catch (err) {
			this.logger.warn({ limitOrder: limitOrderId, err }, "Could not read the limit order after a fill; leaving its bids")
			return
		}
		await this.retractBidsForLimitOrder(limitOrderId)
	}

	/**
	 * How long after it is stored a retracted bid may still execute, in milliseconds:
	 * `bidValiditySeconds` plus `BID_DISCOVERY_PAD_SECONDS`, the window the bid is signed for,
	 * counted from the row (written after the head that window was counted from was read),
	 * plus `BID_PERMIT_SKEW_SECONDS`.
	 *
	 * The skew is the same execution tail the bid's Permit2 deadline allows: a bid can execute
	 * until its permit deadline, which is this window plus that skew. `validUntil` is block-based
	 * and the window is converted to blocks at the fastest block time seen, so a slower chain
	 * keeps a bid executable longer in wall-clock time, and the fill is seen only after its block
	 * is scanned.
	 */
	private retractedBidWindowMs(): number {
		const seconds = this.configService.getBidValiditySeconds() + BID_DISCOVERY_PAD_SECONDS + BID_PERMIT_SKEW_SECONDS
		return seconds * 1000
	}

	/**
	 * When a fill happened, in milliseconds: the timestamp of the block it landed in.
	 *
	 * The event's arrival time is only a stand-in. After downtime or a scanner catch-up a
	 * fill arrives long after it landed, and measuring a retracted bid's window from the
	 * arrival would put every such bid outside it. The arrival time is used when the block
	 * is unknown (`undefined`, or the `0n` a scanner substitutes) or cannot be read.
	 */
	private async fillTimeMs(chainId: number, blockNumber: bigint | undefined, seenAtMs: number): Promise<number> {
		if (blockNumber === undefined || blockNumber <= 0n) return seenAtMs
		try {
			const block = await this.chainClientManager.getPublicClient(`EVM-${chainId}`).getBlock({ blockNumber })
			return Number(block.timestamp) * 1000
		} catch (err) {
			this.logger.warn(
				{ chainId, blockNumber, err },
				"Could not read the fill's block time; measuring the retracted bids' window from when the fill arrived",
			)
			return seenAtMs
		}
	}

	/**
	 * Brings one limit order down to its on-chain tally after a fill, logging rather than throwing.
	 * The tally is read at the fill's block, so a lagging endpoint cannot return the tally from before it.
	 */
	private async syncLimitOrder(commitment: HexString, limitOrderId: string, blockNumber?: bigint): Promise<void> {
		if (!this.limitOrderService) return
		try {
			if (!(await this.limitOrderService.syncToChain(limitOrderId, blockNumber))) {
				this.logger.debug(
					{ commitment, limitOrder: limitOrderId },
					"Limit order already matches its on-chain tally, or the chain does not show the fill yet; the tally reconciliation follows up",
				)
			}
		} catch (err) {
			this.logger.warn(
				{ commitment, limitOrder: limitOrderId, err },
				"Could not sync the limit order to its on-chain tally after a fill; the tally reconciliation follows up",
			)
		}
	}

	/**
	 * What this fill delivered of the token the limit order pays, or null when the
	 * fill names none of it.
	 */
	private async deliveredAgainst(
		limitOrderId: string,
		chainId: number,
		outputs: TokenInfo[],
	): Promise<Delivery | null> {
		const order = await this.limitOrders?.get(limitOrderId)
		if (!order || outputs.length === 0) return null

		const paid = order.side === "BID" ? order.quote : order.base
		const chain = `EVM-${chainId}`
		const address = this.assetRegistry?.getAddress(paid, chain)
		if (!address) return null

		let total = 0n
		for (const output of outputs) {
			if (bytes32ToBytes20(output.token).toLowerCase() !== address.toLowerCase()) continue
			total += output.amount
		}
		if (total === 0n) return null

		const decimals = await this.contractService.getTokenDecimals(address, chain)
		return { scaled: toScaled(total, decimals), raw: total, decimals }
	}

	/**
	 * Whether a limit order can still stand behind a bid at its price: `open`, or `resizing`
	 * while a repost holds it. False once it is filled, cancelled, expired or rejected, or is
	 * gone. Undefined when the store cannot be read, which a caller placing a bid treats as
	 * unconfirmed and one retracting treats as nothing to do.
	 */
	private async limitOrderStands(limitOrderId: string): Promise<boolean | undefined> {
		try {
			const order = await this.limitOrders?.get(limitOrderId)
			return !!order && (order.status === "open" || order.status === "resizing")
		} catch (err) {
			this.logger.warn({ limitOrder: limitOrderId, err }, "Could not read the limit order that priced a bid")
			return undefined
		}
	}

	private markCompleted(commitment: string): void {
		const key = commitment.toLowerCase()
		if (this.completedOrders.has(key)) return
		if (this.completedOrders.size >= MAX_COMPLETED_ORDERS) {
			// A Set iterates in insertion order, so the first entry is the oldest.
			this.completedOrders.delete(this.completedOrders.values().next().value as string)
		}
		this.completedOrders.add(key)
	}

	private hasCompleted(commitment: string): boolean {
		return this.completedOrders.has(commitment.toLowerCase())
	}

	/**
	 * Retracts the live bids a limit order priced, on every commitment they sit on.
	 *
	 * Called once the order can no longer stand behind them: the operator cancelled it, it
	 * expired, or a fill left it filled or closed. Each such bid would still pay out at a
	 * price the order no longer offers. Only the rows this order priced are retracted, so
	 * another limit order's bid on the same swap order keeps standing, and a bid a pass
	 * cannot close is flagged `dead` by row only.
	 *
	 * Retraction does not make the bids unexecutable: a placer that already fetched one can
	 * execute it until its `validUntil`. A bid that does is settled by provenance like any
	 * other fill, and the order's budget stays on chain. This only returns the deposit and
	 * takes the bid out of discovery.
	 *
	 * Never throws: it runs after a settlement, a cancel or an expiry that has already
	 * happened, and a bid it misses is still retracted by the stale-bid sweep.
	 */
	public async retractBidsForLimitOrder(limitOrderId: string): Promise<void> {
		if (!this.bidStorage || !this.hyperbridge) return
		try {
			// The store caps a read at 500 rows, newest first: a limit order with more bid rows
			// than that leaves its oldest live bids to the stale-bid sweep.
			const rows = (await this.bidStorage.byLimitOrder(limitOrderId, 500)).filter(isLiveBid)
			if (rows.length === 0) return

			const byCommitment = new Map<string, number[]>()
			for (const row of rows) {
				byCommitment.set(row.commitment, [...(byCommitment.get(row.commitment) ?? []), row.id])
			}
			this.logger.info(
				{ limitOrder: limitOrderId, bids: rows.length },
				"Retracting the bids this limit order priced, as it can no longer stand behind them",
			)
			for (const [commitment, ids] of byCommitment) {
				this.enqueueRetraction(commitment as HexString, { rows: ids })
			}
		} catch (err) {
			this.logger.error({ limitOrder: limitOrderId, err }, "Could not retract the limit order's bids")
		}
	}

	/**
	 * Queues a retraction of this filler's live bids on a commitment: all of them, or only
	 * those named by bid identifier (`bids`) or by row (`rows`).
	 *
	 * A retraction takes the bid out of Hyperbridge's discovery and returns its deposit. It
	 * does not stop a placer that already fetched the bid, which can still execute it until
	 * its `validUntil` (`bidValiditySeconds` plus the pad), so it narrows the exposure and
	 * `bidValiditySeconds` remains the hard bound on it.
	 */
	private enqueueRetraction(
		commitment: HexString,
		scope: { bids?: readonly string[]; rows?: readonly number[] } = {},
	): void {
		this.retractionQueue.add(async () => {
			try {
				// The pass closes exactly the rows it reads here. A bid stored while the
				// retraction below is in flight was never sent one: marking it retracted would
				// leave its deposit locked with nothing left to sweep it. That row is left to
				// the sweep or to a later retraction. A legacy row with no bid identifier
				// cannot be retracted on chain, so it closes with the rest of the snapshot.
				const bids = scope.bids ? new Set(scope.bids) : undefined
				const ids = scope.rows ? new Set(scope.rows) : undefined
				const rows = (await this.bidStorage!.byCommitments([commitment])).filter(
					(row) =>
						isLiveBid(row) &&
						(!bids || (row.bid !== null && bids.has(row.bid))) &&
						(!ids || ids.has(row.id)),
				)
				// OrderFilled, the sweep and a limit order's retraction can all queue the same
				// bids; a snapshot with nothing left in it skips the duplicate instead of paying
				// for a BidNotFound.
				if (rows.length === 0) return
				// stop() disconnects once the drain is over or timed out; whatever is left is a
				// live row for the next run's sweep.
				if (!this.hyperbridge) return

				this.logger.info({ commitment, bids: rows.map((row) => row.bid) }, "Retracting bid")

				const coprocessor = await this.hyperbridge
				const { closed, open } = await this.retractStoredBids(coprocessor, commitment, rows)

				for (const { rows: done, hash } of closed) {
					await this.bidStorage!.markRetracted(
						commitment,
						hash,
						done.map((row) => row.id),
					)
				}
				// Flagged by row, so the sweep retries them next cycle rather than after the
				// TTL, and only them: flagging the commitment would sweep other limit orders'
				// bids on the same order with them.
				if (open.length > 0) {
					await this.bidStorage!.markDead(
						commitment,
						open.map((row) => row.id),
					)
				}
			} catch (error) {
				this.logger.error({ commitment, err: error }, "Error retracting bid")
			}
		})
	}

	/**
	 * Retracts the given bid rows on a commitment, by the identifiers recorded when each was
	 * placed, and answers which rows each outcome closed.
	 *
	 * The identifiers come from the bid rows rather than from Hyperbridge's storage: a bid whose
	 * `place_bid` is still in the pool is not in storage yet, and reading storage would find
	 * nothing and abandon its deposit once it lands. Its retraction goes out after it from the same
	 * account, so it lands after it and reclaims it.
	 *
	 * A retraction that succeeded closes its rows with its hash. `BidNotFound` is terminal, not
	 * retryable: bids only leave the pallet by retraction, so "no bid" means there is nothing
	 * left to reclaim, and its rows close without one. A legacy row with no identifier closes the
	 * same way. A failure leaves its rows open for a retry, and so does a retraction still in
	 * Hyperbridge's pool: resubmitting can only bounce off it (1014), and if it lands the next
	 * attempt's `BidNotFound` closes the row. A pooled one also stops the pass, since the
	 * account's next extrinsic queues behind it; the bids after it stay open too.
	 */
	private async retractStoredBids(
		coprocessor: IntentsCoprocessor,
		commitment: HexString,
		rows: readonly StoredBid[],
	): Promise<{ closed: { rows: StoredBid[]; hash: string | null }[]; open: StoredBid[] }> {
		const closed: { rows: StoredBid[]; hash: string | null }[] = []
		const open: StoredBid[] = []
		const byBid = new Map<string, StoredBid[]>()
		const legacy: StoredBid[] = []
		for (const row of rows) {
			if (!row.bid) {
				legacy.push(row)
				continue
			}
			byBid.set(row.bid, [...(byBid.get(row.bid) ?? []), row])
		}
		if (legacy.length > 0) closed.push({ rows: legacy, hash: null })

		let pooled = false
		for (const [bid, bidRows] of byBid) {
			if (pooled) {
				open.push(...bidRows)
				continue
			}
			const result = await coprocessor.retractBid(commitment, bid as HexString)
			if (result.success) {
				closed.push({ rows: bidRows, hash: (result.extrinsicHash as string | undefined) ?? null })
				this.logger.info({ commitment, bid, retractHash: result.extrinsicHash }, "Bid retracted successfully")
			} else if (result.error?.includes("BidNotFound")) {
				closed.push({ rows: bidRows, hash: null })
				this.logger.debug({ commitment, bid }, "No bid on chain, marked as retracted")
			} else if (result.pending) {
				pooled = true
				open.push(...bidRows)
				this.logger.debug({ commitment, bid, error: result.error }, "Retraction already in flight, deferring to sweep")
			} else {
				open.push(...bidRows)
				this.logger.error({ commitment, bid, error: result.error }, "Failed to retract bid")
			}
		}
		return { closed, open }
	}
}
