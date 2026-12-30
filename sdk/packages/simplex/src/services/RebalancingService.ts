import { formatUnits } from "viem"
import { parseStateMachineId } from "@hyperbridge/sdk"
import { Decimal } from "decimal.js"
import type { ChainClientManager } from "./ChainClientManager"
import type { FillerConfigService } from "./FillerConfigService"
import { type Logger , moduleLogger} from "./Logger"
import { ERC20_ABI } from "@/config/abis/ERC20"
import type { VaultHoldings } from "@/orderbook/limit-orders"
import { paymasterReserveForToken } from "@/services/paymaster"
import {
	BinanceRebalancer,
	CctpRebalancer,
	Usdt0Rebalancer,
	type BinanceCexConfig,
	type CexRebalanceEstimate,
	type CexRebalanceResult,
	type RouteDecision,
	type RebalanceOptions,
	type UnifiedRebalanceOptions,
	type Usdt0EstimateResult,
	type Usdt0TransferResult,
} from "./rebalancers"

/**
 * Represents a planned transfer from one chain to another for portfolio-level rebalancing.
 */
export interface PlannedTransfer {
	sourceChain: string
	destChain: string
	coin: "USDC" | "USDT"
	amount: string // Human-readable amount (e.g., "5000.00")
}

/** What the solver holds of one stablecoin on one chain, in USD at $1 per token. */
interface AssetBalance {
	/** The wallet and the configured vaults together: what base balances are compared with. */
	total: number
	/**
	 * What a transfer may send: the wallet above the vault's `minBalance` and the paymaster's
	 * gas reserve, in whole cents.
	 */
	sendable: number
}

/**
 * Result of checking portfolio rebalancing triggers.
 */
export interface TriggerCheckResult {
	triggered: boolean
	triggeredChains: Array<{
		chain: string
		asset: "USDC" | "USDT"
		deficit: number
	}>
}

/**
 * Result of a portfolio rebalancing operation.
 */
export interface RebalancingResult {
	success: boolean
	transfers: PlannedTransfer[]
	executedTransfers: Array<{
		transfer: PlannedTransfer
		result: unknown
	}>
	errors?: string[]
}

// Chain IDs where CCTP is supported (Circle native mint/burn)
const CCTP_CHAINS = new Set([1, 42161, 8453, 137, 130])

// Chain IDs where USDT0 (LayerZero OFT) is supported
const USDT0_CHAINS = new Set([1, 42161, 8453, 137])

// Chain IDs where Binance CEX route is available
const BINANCE_CHAINS = new Set([1, 56, 137, 42161, 8453])

function selectRoute(coin: "USDC" | "USDT", sourceChainId: number, destChainId: number): RouteDecision {
	// USDC: prefer CCTP if both chains support it
	if (coin === "USDC") {
		if (CCTP_CHAINS.has(sourceChainId) && CCTP_CHAINS.has(destChainId)) {
			return { method: "cctp", reason: "Both chains support CCTP for USDC" }
		}
	}

	// USDT: prefer USDT0/OFT if both chains support it
	if (coin === "USDT") {
		if (USDT0_CHAINS.has(sourceChainId) && USDT0_CHAINS.has(destChainId)) {
			return { method: "usdt0", reason: "Both chains support USDT0 OFT" }
		}
	}

	// Fallback to CEX
	if (BINANCE_CHAINS.has(sourceChainId) && BINANCE_CHAINS.has(destChainId)) {
		return {
			method: "cex",
			reason: `${coin} not natively bridgeable between chainId ${sourceChainId} → ${destChainId}, using Binance`,
		}
	}

	throw new Error(`No rebalancing route available for ${coin} from chainId ${sourceChainId} to ${destChainId}`)
}

/**
 * The smallest leg that is planned, in cents. Each leg pays gas on its source chain, and over CCTP on
 * the destination too, so one that carries a few cents can cost more than it moves.
 */
const MIN_LEG_CENTS = 100

/** `amount` in whole cents, rounded down. */
function wholeCents(amount: number): number {
	return new Decimal(amount).times(100).floor().toNumber()
}

/**
 * The chains a planned transfer sends transactions on from the filler's EOA. Every route sends
 * from the source. CCTP also mints on the destination: BridgeKit's `receiveMessage` goes out
 * through the same adapter. USDT0 is delivered by LayerZero and a CEX leg is withdrawn by
 * Binance, so neither sends anything from us on the destination. A leg with no route sends at
 * most from its source before it fails.
 */
function sendingChains(transfer: PlannedTransfer): string[] {
	try {
		const route = selectRoute(
			transfer.coin,
			parseStateMachineId(transfer.sourceChain).stateId.Evm!,
			parseStateMachineId(transfer.destChain).stateId.Evm!,
		)
		if (route.method === "cctp") return [transfer.sourceChain, transfer.destChain]
	} catch {
		// No route: `rebalance` reports it as this leg's error.
	}
	return [transfer.sourceChain]
}

/**
 * RebalancingService - Facade over CCTP, USDT0, and Binance CEX rebalancers.
 * Provides both low-level methods (sendCctp, sendUsdt0, sendViaCex) and a high-level router (rebalance).
 */
export class RebalancingService {
	private readonly chainClientManager: ChainClientManager
	private readonly configService: FillerConfigService
	private readonly walletAddress: string

	private readonly cctpRebalancer: CctpRebalancer
	private readonly usdt0Rebalancer: Usdt0Rebalancer
	private readonly binanceRebalancer?: BinanceRebalancer

	private readonly logger: Logger

	/** The trigger check in progress and the one waiting behind it; see {@link checkRebalanceTriggers}. */
	private checking?: Promise<TriggerCheckResult>
	private queuedCheck?: Promise<TriggerCheckResult>

	constructor(
		chainClientManager: ChainClientManager,
		configService: FillerConfigService,
		binanceConfig?: BinanceCexConfig,
		/** The configured ERC-4626 vaults, when the operator runs any. */
		private readonly vaultBalances?: VaultHoldings,
	) {
		this.logger = moduleLogger(configService.loggers, "RebalancingService")
		this.chainClientManager = chainClientManager
		this.configService = configService

		this.walletAddress = this.chainClientManager.getSigner().address

		this.cctpRebalancer = new CctpRebalancer(chainClientManager, configService)
		this.usdt0Rebalancer = new Usdt0Rebalancer(chainClientManager, configService)
		this.binanceRebalancer = binanceConfig
			? new BinanceRebalancer(chainClientManager, configService, binanceConfig)
			: undefined
	}

	// ------------------------------------------------------------------------
	// CCTP wrappers (backwards compatible)
	// ------------------------------------------------------------------------

	async sendCctp(options: RebalanceOptions) {
		return this.cctpRebalancer.sendCctp(options)
	}

	async estimateCctp(options: RebalanceOptions) {
		return this.cctpRebalancer.estimateCctp(options)
	}

	async retrySendCctp(failedResult: Awaited<ReturnType<CctpRebalancer["sendCctp"]>>) {
		return this.cctpRebalancer.retrySendCctp(failedResult)
	}

	// ------------------------------------------------------------------------
	// USDT0 wrappers (backwards compatible)
	// ------------------------------------------------------------------------

	async sendUsdt0(options: RebalanceOptions): Promise<Usdt0TransferResult> {
		return this.usdt0Rebalancer.sendUsdt0(options)
	}

	async estimateUsdt0(options: RebalanceOptions): Promise<Usdt0EstimateResult> {
		return this.usdt0Rebalancer.estimateUsdt0(options)
	}

	// ------------------------------------------------------------------------
	// CEX wrappers
	// ------------------------------------------------------------------------

	async sendViaCex(options: UnifiedRebalanceOptions): Promise<CexRebalanceResult> {
		if (!this.binanceRebalancer) {
			throw new Error("Binance CEX rebalancer not configured")
		}
		return this.binanceRebalancer.sendViaCex(options)
	}

	async estimateCexRebalance(options: UnifiedRebalanceOptions): Promise<CexRebalanceEstimate> {
		if (!this.binanceRebalancer) {
			throw new Error("Binance CEX rebalancer not configured")
		}
		return this.binanceRebalancer.estimateCexRebalance(options)
	}

	// ------------------------------------------------------------------------
	// High-level router
	// ------------------------------------------------------------------------

	/**
	 * Execute a single cross-chain transfer, selecting the best route (CCTP / USDT0 / CEX).
	 * Requires coin to be specified for routing decisions.
	 */
	async rebalance(
		options: UnifiedRebalanceOptions,
	): Promise<Awaited<ReturnType<CctpRebalancer["sendCctp"]>> | Usdt0TransferResult | CexRebalanceResult> {
		const { amount, coin, source, destination, recipientAddress } = options

		const sourceChainId = parseStateMachineId(source).stateId.Evm!
		const destChainId = parseStateMachineId(destination).stateId.Evm!

		const route = selectRoute(coin, sourceChainId, destChainId)
		this.logger.info({ ...route, coin, source, destination, amount }, "Route selected")

		switch (route.method) {
			case "cctp":
				return this.sendCctp({ amount, source, destination, recipientAddress })

			case "usdt0":
				return this.sendUsdt0({ amount, source, destination, recipientAddress })

			case "cex":
				return this.sendViaCex(options)
		}
	}

	// ------------------------------------------------------------------------
	// Portfolio-level rebalancing (multi-chain)
	// ------------------------------------------------------------------------

	/**
	 * Check if any chains/assets have triggered portfolio rebalancing thresholds.
	 *
	 * One check runs at a time, however many callers ask. A caller that arrives while
	 * one is running waits for a single check queued behind it, shared with everyone
	 * else who arrived meanwhile. It is not handed the running check: a rebalancing
	 * pass plans its transfers from this answer, so the balances behind it have to be
	 * read after the pass asked.
	 */
	checkRebalanceTriggers(): Promise<TriggerCheckResult> {
		if (!this.checking) return this.beginTriggerCheck()
		// The queued check follows the running one whether that one succeeds or fails.
		this.queuedCheck ??= this.checking.then(
			() => this.beginTriggerCheck(),
			() => this.beginTriggerCheck(),
		)
		return this.queuedCheck
	}

	private beginTriggerCheck(): Promise<TriggerCheckResult> {
		this.queuedCheck = undefined
		const check = this.readRebalanceTriggers()
		this.checking = check
		const settled = () => {
			// A check queued behind this one takes the slot over when it starts.
			if (!this.queuedCheck) this.checking = undefined
		}
		check.then(settled, settled)
		return check
	}

	private async readRebalanceTriggers(): Promise<TriggerCheckResult> {
		const rebalancingConfig = this.configService.getRebalancingConfig()
		if (!rebalancingConfig) {
			this.logger.debug("Rebalancing config not found, skipping trigger check")
			return { triggered: false, triggeredChains: [] }
		}

		const triggerPercentage = rebalancingConfig.triggerPercentage
		const chainIds = this.configService.getConfiguredChainIds()
		const triggeredChains: TriggerCheckResult["triggeredChains"] = []

		for (const chainId of chainIds) {
			const chain = `EVM-${chainId}`

			for (const asset of ["USDC", "USDT"] as const) {
				const baseBalance = this.configService.getBaseBalance(chainId, asset)
				if (baseBalance === undefined) {
					continue // Skip if base balance not configured
				}

				const balance = await this.getCurrentBalance(chain, asset)
				if (balance === undefined) {
					this.logger.warn({ chain, asset }, "Could not fetch current balance")
					continue
				}
				const currentBalance = balance.total

				const threshold = baseBalance * (1 - triggerPercentage)
				if (currentBalance <= threshold) {
					const deficit = baseBalance - currentBalance
					triggeredChains.push({
						chain,
						asset,
						deficit,
					})
					this.logger.info(
						{ chain, asset, currentBalance, baseBalance, threshold, deficit },
						"Portfolio rebalancing trigger detected",
					)
				}
			}
		}

		return {
			triggered: triggeredChains.length > 0,
			triggeredChains,
		}
	}

	/**
	 * Plan portfolio-level rebalancing transfers for triggered chains using greedy matching.
	 */
	async planPortfolioRebalancing(triggeredChains: TriggerCheckResult["triggeredChains"]): Promise<PlannedTransfer[]> {
		const transfers: PlannedTransfer[] = []
		const chainIds = this.configService.getConfiguredChainIds()

		// Group by asset
		const deficitsByAsset = new Map<"USDC" | "USDT", Array<{ chain: string; deficit: number }>>()
		for (const triggered of triggeredChains) {
			if (!deficitsByAsset.has(triggered.asset)) {
				deficitsByAsset.set(triggered.asset, [])
			}
			deficitsByAsset.get(triggered.asset)!.push({
				chain: triggered.chain,
				deficit: triggered.deficit,
			})
		}

		// Plan transfers for each asset separately
		for (const [asset, deficits] of deficitsByAsset.entries()) {
			const assetTransfers = await this.planTransfersForAsset(asset, deficits, chainIds)
			transfers.push(...assetTransfers)
		}

		return transfers
	}

	/**
	 * Plan transfers for a specific asset using greedy surplus–deficit matching.
	 */
	private async planTransfersForAsset(
		asset: "USDC" | "USDT",
		deficits: Array<{ chain: string; deficit: number }>,
		allChainIds: number[],
	): Promise<PlannedTransfer[]> {
		const transfers: PlannedTransfer[] = []

		// Compute surpluses for this asset
		const surpluses: Array<{ chain: string; surplus: number }> = []
		for (const chainId of allChainIds) {
			const chain = `EVM-${chainId}`
			const baseBalance = this.configService.getBaseBalance(chainId, asset)
			if (baseBalance === undefined) {
				continue
			}

			const balance = await this.getCurrentBalance(chain, asset)
			if (balance === undefined) {
				continue
			}

			// A transfer is paid from the wallet alone, so what a vault holds counts towards
			// the base but is never planned as something to send.
			const surplus = Math.min(balance.total - baseBalance, balance.sendable)
			if (surplus > 0) {
				surpluses.push({ chain, surplus })
			}
		}

		// Check if total surplus is sufficient
		const totalDeficit = deficits.reduce((sum, d) => sum + d.deficit, 0)
		const totalSurplus = surpluses.reduce((sum, s) => sum + s.surplus, 0)

		if (totalSurplus < totalDeficit) {
			throw new Error(
				`Insufficient wallet surplus to bring ${asset} balances back to base. ` +
					`Total deficit: ${totalDeficit}, Total surplus: ${totalSurplus}`,
			)
		}

		// Greedy matching: sort deficits and surpluses in descending order
		const sortedDeficits = [...deficits].sort((a, b) => b.deficit - a.deficit)
		// Transfers are sent in whole cents, so both sides are matched in them, rounded down: legs
		// then never add up to more than a wallet can send.
		const workingSurpluses = surpluses
			.map((s) => ({ chain: s.chain, cents: wholeCents(s.surplus) }))
			.sort((a, b) => b.cents - a.cents)

		// Match deficits with surpluses
		for (const deficitInfo of sortedDeficits) {
			let remainingCents = wholeCents(deficitInfo.deficit)

			for (const surplusInfo of workingSurpluses) {
				if (remainingCents < MIN_LEG_CENTS) {
					break
				}

				if (surplusInfo.cents < MIN_LEG_CENTS) {
					continue
				}

				// Skip if source and dest are the same chain
				if (surplusInfo.chain === deficitInfo.chain) {
					continue
				}

				const cents = Math.min(remainingCents, surplusInfo.cents)
				transfers.push({
					sourceChain: surplusInfo.chain,
					destChain: deficitInfo.chain,
					coin: asset,
					amount: (cents / 100).toFixed(2),
				})

				remainingCents -= cents
				surplusInfo.cents -= cents
			}

			// The surpluses cover the deficits, so what is still short is what rounding and legs too
			// small to plan leave behind: less than one such leg for each surplus.
			if (remainingCents > workingSurpluses.length * MIN_LEG_CENTS) {
				throw new Error(
					`Could not fully satisfy deficit for ${asset} on ${deficitInfo.chain}. ` +
						`Remaining deficit: ${remainingCents / 100}`,
				)
			}
		}

		return transfers
	}

	/**
	 * Execute planned portfolio-level transfers via this service.
	 */
	async executePortfolioRebalancing(transfers: PlannedTransfer[]): Promise<RebalancingResult> {
		const executedTransfers: RebalancingResult["executedTransfers"] = []
		const errors: string[] = []

		this.logger.info({ transferCount: transfers.length }, "Executing portfolio rebalancing transfers")

		const execute = async (transfer: PlannedTransfer) => {
			try {
				this.logger.info(
					{
						sourceChain: transfer.sourceChain,
						destChain: transfer.destChain,
						coin: transfer.coin,
						amount: transfer.amount,
					},
					"Executing portfolio transfer",
				)

				const result = await this.rebalance({
					amount: transfer.amount,
					coin: transfer.coin,
					source: transfer.sourceChain,
					destination: transfer.destChain,
				})

				return { transfer, result }
			} catch (error) {
				const errorMsg = `Portfolio transfer failed: ${transfer.sourceChain} -> ${transfer.destChain} (${transfer.coin} ${transfer.amount}): ${
					error instanceof Error ? error.message : String(error)
				}`
				this.logger.error({ error, transfer }, errorMsg)
				errors.push(errorMsg)
				return null
			}
		}

		// Every leg is sent from the one filler EOA with no nonce manager, so two legs sending on
		// the same chain at once would race for its nonce. Each chain is a lane, and a leg waits
		// for the previous leg on every lane it sends on (see `sendingChains`); legs that share
		// no chain still run in parallel. Results keep plan order.
		const results: Array<Awaited<ReturnType<typeof execute>>> = new Array(transfers.length).fill(null)
		const lanes = new Map<string, Promise<void>>()
		transfers.forEach((transfer, index) => {
			const chains = sendingChains(transfer)
			const previous = chains.map((chain) => lanes.get(chain) ?? Promise.resolve())
			const run = Promise.all(previous).then(async () => {
				results[index] = await execute(transfer)
			})
			for (const chain of chains) lanes.set(chain, run)
		})
		await Promise.all(lanes.values())
		for (const result of results) {
			if (result !== null) {
				executedTransfers.push(result)
			}
		}

		return {
			success: errors.length === 0,
			transfers,
			executedTransfers,
			errors: errors.length > 0 ? errors : undefined,
		}
	}

	/**
	 * High-level portfolio rebalance:
	 * 1) Check triggers
	 * 2) Plan transfers
	 * 3) Execute transfers
	 */
	async rebalancePortfolio(): Promise<RebalancingResult> {
		const triggerCheck = await this.checkRebalanceTriggers()

		if (!triggerCheck.triggered) {
			this.logger.debug("No portfolio rebalancing triggers detected")
			return {
				success: true,
				transfers: [],
				executedTransfers: [],
			}
		}

		this.logger.info(
			{ triggeredChains: triggerCheck.triggeredChains },
			"Portfolio rebalancing triggers detected, planning transfers",
		)

		const plannedTransfers = await this.planPortfolioRebalancing(triggerCheck.triggeredChains)
		this.logger.info({ transferCount: plannedTransfers.length }, "Portfolio transfer plan created")

		if (plannedTransfers.length === 0) {
			return {
				success: true,
				transfers: [],
				executedTransfers: [],
			}
		}

		return await this.executePortfolioRebalancing(plannedTransfers)
	}

	/**
	 * Get current balance for a token on a chain, in the wallet and the configured vaults.
	 * Returns balances in normalized USD value (treating token as $1).
	 *
	 * Undefined when either cannot be read: the wallet alone would show a chain whose float is
	 * swept into a vault as short, and pay bridge fees to top it up.
	 */
	private async getCurrentBalance(chain: string, asset: "USDC" | "USDT"): Promise<AssetBalance | undefined> {
		try {
			const publicClient = this.chainClientManager.getPublicClient(chain)
			const tokenAddress =
				asset === "USDC" ? this.configService.getUsdcAsset(chain) : this.configService.getUsdtAsset(chain)

			if (!tokenAddress || tokenAddress === "0x") {
				this.logger.warn({ chain, asset }, "Token address not configured")
				return undefined
			}

			// Get decimals
			const decimals = await publicClient.readContract({
				address: tokenAddress as `0x${string}`,
				abi: ERC20_ABI,
				functionName: "decimals",
			})

			// Get balance
			const balanceWei = await publicClient.readContract({
				address: tokenAddress as `0x${string}`,
				abi: ERC20_ABI,
				functionName: "balanceOf",
				args: [this.walletAddress as `0x${string}`],
			})

			// Read after the wallet: a sweep landing between the two is then counted twice for one
			// pass, which skips a transfer, rather than missed, which would send one.
			const positions = (await this.vaultBalances?.getBalanceSnapshot(chain)) ?? []
			let vaultWei = 0n
			let vaultReserveWei = 0n
			for (const position of positions) {
				if (position.chain !== chain || position.asset.toLowerCase() !== tokenAddress.toLowerCase()) continue
				vaultWei += position.positionAssets
				vaultReserveWei += position.walletReserve
			}

			// The paymaster charges gas in the fee token from the wallet. Keep its worst-case pull
			// even with no vault configured. It and the vault's own floor are alternative floors on
			// the same wallet, not additive, so the larger binds.
			const paymasterReserveWei = paymasterReserveForToken(chain, tokenAddress.toLowerCase(), this.configService)
			const reserveWei = paymasterReserveWei > vaultReserveWei ? paymasterReserveWei : vaultReserveWei

			// Convert to normalized USD value
			const toUsd = (amount: bigint) => new Decimal(formatUnits(amount, Number(decimals)))
			const sendableWei = balanceWei > reserveWei ? balanceWei - reserveWei : 0n
			return {
				total: toUsd(balanceWei + vaultWei).toNumber(),
				// Transfers are planned to the cent, and must not round up past the wallet.
				sendable: toUsd(sendableWei).toDecimalPlaces(2, Decimal.ROUND_DOWN).toNumber(),
			}
		} catch (error) {
			this.logger.error({ error, chain, asset }, "Failed to get current balance")
			return undefined
		}
	}

	async estimate(
		options: UnifiedRebalanceOptions,
	): Promise<
		| { method: "cctp"; estimate: Awaited<ReturnType<CctpRebalancer["estimateCctp"]>> }
		| { method: "usdt0"; estimate: Usdt0EstimateResult }
		| { method: "cex"; estimate: CexRebalanceEstimate }
	> {
		const { coin, source, destination, amount, recipientAddress } = options

		const sourceChainId = parseStateMachineId(source).stateId.Evm!
		const destChainId = parseStateMachineId(destination).stateId.Evm!

		const route = selectRoute(coin, sourceChainId, destChainId)

		switch (route.method) {
			case "cctp":
				return {
					method: "cctp",
					estimate: await this.estimateCctp({ amount, source, destination, recipientAddress }),
				}

			case "usdt0":
				return {
					method: "usdt0",
					estimate: await this.estimateUsdt0({ amount, source, destination, recipientAddress }),
				}

			case "cex":
				return {
					method: "cex",
					estimate: await this.estimateCexRebalance(options),
				}
		}
	}
}
