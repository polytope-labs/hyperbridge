import type { FillResult, FillerStrategy } from "@/strategies/base"
import { type BidPlacer, orderbookHoldsBid } from "@/core/bid-venues"
import {
	type Order,
	type HexString,
	bytes32ToBytes20,
	type ERC7821Call,
	type TokenInfo,
	ADDRESS_ZERO,
	assertGatewayRelease,
} from "@hyperbridge/sdk"
import type { ChainClientManager, ContractInteractionService } from "@/services"
import type { FillerConfigService } from "@/services/FillerConfigService"
import type { BidPlan } from "@/services/CacheService"
import { formatUnits } from "viem"
import { type Logger , moduleLogger} from "@/services/Logger"
import type { ConfirmationPolicy } from "@/config/interpolated-curve"
import { type AssetRegistry, normalizeSymbol, } from "@/config/asset-registry"
import { Decimal } from "decimal.js"
import { ERC20_ABI } from "@/config/abis/ERC20"
import type { FundingVenue } from "@/funding/types"
import type { Signer } from "@/services/wallet"
import { paymasterReserveForToken } from "@/services/paymaster"
import type { LimitOrderStore } from "@/data/types"
import { budgetFor, budgetRoom, inputFor, settleLeg, toRaw, toScaled, toScaledUp } from "@/orderbook/amounts"
import { bookMargin } from "@/orderbook/margin"
import {
	type IncomingOrder,
	limitOrderLegs,
	matchLimitOrders,
	type LimitOrderMatch,
	whyUnmatched,
} from "@/orderbook/matching"
import { limitOrderUsdEdges, usdFactorsFrom, usdValueOf } from "@/orderbook/usd"

/**
 * Decimal rescale that truncates when precision is lost. The SDK's
 * `adjustDecimals` rounds UP — correct for fees, where under-charging is the
 * failure mode — but profit accounting must round against itself: a credit
 * rounded up can turn an exactly break-even fill into "+1 unit profitable".
 * Callers pass non-negative credits (spreads are gated per leg before any
 * negative value could matter), where truncation equals flooring.
 */
function adjustDecimalsFloor(amount: bigint, fromDecimals: number, toDecimals: number): bigint {
	if (fromDecimals === toDecimals) return amount
	if (fromDecimals < toDecimals) return amount * BigInt(10 ** (toDecimals - fromDecimals))
	return amount / BigInt(10 ** (fromDecimals - toDecimals))
}

/**
 * Strategy for swaps priced by the operator's limit orders. Supports both
 * same-chain and cross-chain orders.
 *
 * Every leg is matched against the open limit orders (`matchLimitOrders`): an
 * order serves a leg when it fills on the destination chain, takes the leg's
 * input, pays out its output, accepts its source chain and, at its own rate,
 * pays at least what the swapper asked for. Each matching order gets its own
 * bid, best offer first, sized `min(offer, remaining)`; there is no fallback
 * price, so a leg nothing matches is not bid on. No external price feed is
 * consulted. Confirmation sizing is the only place a dollar value is needed,
 * and it is derived from the limit orders' own rates (see `usdFactorsFrom`).
 *
 * Payouts are bounded by the filler's real balances plus funding-venue
 * withdrawals. Because the IntentGateway releases inputs proportionally to the
 * fraction of outputs provided, partial fills need no extra on-chain logic.
 */
export class FXFiller implements FillerStrategy {
	name = "FXFiller"
	private clientManager: ChainClientManager
	private contractService: ContractInteractionService
	private configService: FillerConfigService
	/** Symbol → per-chain address resolution (built-ins + curated + user `[assets]`). */
	private registry: AssetRegistry
	private signer: Signer
	private logger: Logger
	/** Source chains whose gateway reported the release a cross-chain partial fill needs. */
	private readonly sourceReleaseChecked = new Set<string>()
	confirmationPolicy?: { getConfirmationBlocks: (chainId: number, amountUsd: number) => number }
	private fundingVenues: FundingVenue[]
	/** The operator's resting orders: the only thing that prices a fill. */
	private limitOrders?: LimitOrderStore

	/**
	 * @param signer          Filler's signing account for UserOp signatures.
	 * @param configService   Network/config provider for addresses and decimals.
	 * @param clientManager   Used to get viem PublicClients for chains.
	 * @param contractService Shared contract interaction service.
	 * @param registry        Asset symbol registry resolving symbols per chain.
	 * @param options.confirmationPolicy Optional per-chain confirmation policy for cross-chain orders.
	 * @param options.fundingVenues  Optional funding venues for on-chain liquidity sourcing.
	 */
	constructor(
		signer: Signer,
		configService: FillerConfigService,
		clientManager: ChainClientManager,
		contractService: ContractInteractionService,
		registry: AssetRegistry,
		options?: {
			confirmationPolicy?: ConfirmationPolicy
			fundingVenues?: FundingVenue[]
			/** Where prices come from. Without it the engine matches nothing and fills nothing. */
			limitOrders?: LimitOrderStore
		},
	) {
		this.logger = moduleLogger(configService.loggers, "fx-simplex")
		const { confirmationPolicy, fundingVenues = [], limitOrders } = options ?? {}
		this.limitOrders = limitOrders

		this.configService = configService
		this.clientManager = clientManager
		this.contractService = contractService
		this.registry = registry
		this.fundingVenues = fundingVenues

		this.signer = signer
		if (confirmationPolicy) {
			this.confirmationPolicy = {
				getConfirmationBlocks: (chainId: number, amountUsd: number) =>
					confirmationPolicy.getConfirmationBlocks(chainId, new Decimal(amountUsd)),
			}
		}
	}

	// =========================================================================
	// Lifecycle
	// =========================================================================

	/**
	 * Call once at startup after construction.
	 * Hydrates all funding venue state before any fill sources from it.
	 */
	async initialise(): Promise<void> {
		const solver = this.signer.address as HexString
		await Promise.all(this.fundingVenues.map((v) => v.initialise(solver)))
	}

	async canFill(order: Order): Promise<boolean> {
		try {
			if (order.inputs.length !== order.output.assets.length) {
				this.logger.info(
					{ orderId: order.id, inputs: order.inputs.length, outputs: order.output.assets.length },
					"Order input/output length mismatch or empty",
				)
				return false
			}

			if ((await this.matchOrder(order)).length === 0) {
				this.logger.info(
					{
						orderId: order.id,
						sourceChain: order.source,
						destChain: order.destination,
						reason: await this.explainUnmatched(order),
					},
					"No limit order matches this order",
				)
				return false
			}

			return true
		} catch (error) {
			this.logger.error({ err: error }, "Error in canFill")
			return false
		}
	}

	/**
	 * Evaluates whether an order is profitable to fill against the operator's
	 * limit orders and the filler's current token balances.
	 *
	 * High-level flow:
	 * - Match each (input, output) leg against the open limit orders.
	 * - Build one bid per matching order, best offer first, each paying the
	 *   order's whole offer for the input at its own rate, capped by what the
	 *   order has left. The gateway credits the swapper the ask and splits
	 *   anything above it between the swapper and the protocol.
	 * - Treat a payout below the ask as a partial fill, which only orders
	 *   without output calldata and without an earlier partial fill allow.
	 * - Settle each bid as the gateway will (`settleLeg`), against what earlier
	 *   fills have already credited its leg: a bid that covers the ask of a
	 *   partly filled leg releases only the escrow that is left.
	 * - Cap each payout by the filler's balance plus funding-venue withdrawals,
	 *   then gate it on fees (full fills of orders below `minOrderSizeUsd`), the
	 *   same-asset spread and, where fees leave cost uncovered, the margin the
	 *   operator's own book shows (`bookMargin`). A partial fill worth less than
	 *   `minPartialFillUsd` is skipped, before any balance or venue planning when
	 *   the leg is already known to be a partial.
	 * - Cache the resulting bids for later use in `executeOrder`.
	 */
	async calculateProfitability(order: Order): Promise<number> {
		// Cleared up front: the caller exempts partial fills from its profit floor,
		// so a stale `true` from an earlier evaluation would let a refusal through.
		if (order.id) this.contractService.cacheService.clearPartialFill(order.id)
		if (order.id) this.contractService.cacheService.clearFeeCheckWaived(order.id)
		try {
			const sourceChain = order.source
			const destChain = order.destination
			const { decimals: feeTokenDecimals } = await this.contractService.getFeeTokenWithDecimals(sourceChain)

			const destClient = this.clientManager.getPublicClient(destChain)
			const walletAddress = this.signer.address as HexString
			const balanceCache = new Map<string, bigint>()
			// What this evaluation has planned to withdraw from each funding venue, keyed by
			// venue, chain and token (the venue keys its liquidity by chain and asset). Like
			// `balanceCache` it lives for this evaluation only, and only stops two of its
			// candidates or legs planning the same vault liquidity twice. It is not a hold:
			// the next evaluation starts at zero and reads `maxWithdraw` from the chain
			// again, and a conflict between evaluations is left to the chain, where the
			// second `withdraw` reverts its fill batch and only gas is spent.
			const venuePlanned = new Map<string, bigint>()

			// Every leg is priced on its own: each is an input escrowed against an output,
			// and the gateway fills and credits them separately (`_partialFills` per leg).
			// A bid quotes the one leg its limit order serves and zero on every other,
			// which the gateway reads as skipping them. So a solver whose orders serve
			// some legs of an order bids on those, and others can fill the rest.
			const multiLeg = order.inputs.length > 1
			const plans: BidPlan[] = []
			// What this evaluation has already planned against each limit order, at 1e18.
			// Legs taking the same input can match the same limit order; each bid holds its
			// payout when it goes out, so a later leg sized from the order's whole
			// availability would find no room and be dropped. Sized from what is left, it
			// bids a smaller partial instead.
			const plannedOn = new Map<string, bigint>()
			// Each limit order's tally on the fill chain, read once per evaluation. Null
			// when it could not be read.
			const spentOn = new Map<string, bigint | null>()
			// What earlier fills, anyone's, have credited each leg on the fill chain. Read once
			// per evaluation, by the first bid that gets as far as needing it. Null when it
			// could not be read.
			let creditsRead: Promise<bigint[] | null> | undefined
			const legCredits = () => (creditsRead ??= this.legCredits(order, destChain))
			// The input this evaluation's bids were already counted as selling into each limit
			// order on the opposite side of their book, at 1e18, when gate 3 measured their
			// margin. The partials of a ladder can all land, and so can bids on two legs that
			// take the same input, so depth that vouched for one cannot vouch for the next.
			// Like `venuePlanned` it lives for this evaluation only, and is not a hold.
			const depthDrawn = new Map<string, bigint>()
			// Shared with the partial-fill floor below: both price the order, and
			// `getOrderUsdValue` walks every open limit order. Cached once per evaluation.
			let orderUsd: Promise<{ inputUsd: Decimal } | null> | undefined
			const orderUsdValue = () => (orderUsd ??= this.getOrderUsdValue(order))
			// `order.fees` are held to the execution cost only on an order below the
			// operator's minimum size. At or above it, the margin in the limit order
			// that prices the fill pays for the gas. An order nothing can put a dollar
			// figure on is treated as below it. Priced only when a bid's fees fall short.
			//
			// The size is what the order still has open. Earlier fills took their share of
			// the escrow with them, and the margin on it, while the gas of filling the rest
			// stays what it was: a $1,000 order with $10 left is a $10 order to whoever
			// completes it. Only a single-leg order is ever filled without a partial, so
			// the order's value scales to the escrow its one leg has left.
			const feeCheckWaived = async (openInput: bigint, wholeInput: bigint): Promise<boolean> => {
				const usd = await orderUsdValue()
				if (usd === null) return false
				const openUsd =
					openInput === wholeInput
						? usd.inputUsd
						: usd.inputUsd.mul(openInput.toString()).div(wholeInput.toString())
				return openUsd.gte(this.configService.getMinOrderSizeUsd())
			}
			// Whether any bid planned here got through on that waiver.
			let feesWaived = false
			for (let leg = 0; leg < order.inputs.length; leg++) {
				const input = order.inputs[leg]
				const output = order.output.assets[leg]

				// A zero requested output is degenerate on the fill path: the gateway
				// releases no escrow for it (remaining == 0), yet it would still be sized
				// and could feed the profit gate. Never bid on such a leg.
				if (!input || !output || output.amount === 0n) {
					this.logger.info({ orderId: order.id, leg }, "Skipping a leg: no priceable input/output pair")
					continue
				}

				const matches = await this.matchLeg(order, leg)
				if (matches.length === 0) {
					this.logger.info({ orderId: order.id, leg }, "Skipping a leg: no limit order matches it")
					continue
				}
				// Every bid below needs the legs' credits before it is settled. Started here, the
				// read is on its way while the balances and the venues are read, so it adds no
				// round trip of its own to the time a bid takes.
				void legCredits()

				const outputToken = bytes32ToBytes20(output.token) as HexString
				const outputDecimals = await this.contractService.getTokenDecimals(outputToken, destChain)
				const inputDecimals = await this.contractService.getTokenDecimals(
					bytes32ToBytes20(input.token) as HexString,
					sourceChain,
				)

				// One bid per limit order. Each is its own fill: the full input is priced
				// against that order alone, and the gateway clamps whatever is left
				// outstanding when the bid lands. Nothing is summed here — a combined bid
				// would pay one input to several orders at once.
				for (const candidate of matches) {
					let partialFill = false
					const fundingCalls: ERC7821Call[] = []
					// What this limit order alone will pay, in the output token's own units:
					// `min(offer, remaining)`, less whatever an earlier leg of this order
					// already planned against it, so one bid never offers more than the order
					// has left even when the wallet holds more. Other bids' holds do not count.
					//
					// The account refuses a fill that takes its tally past the order's cap, so
					// what is left is also bounded by the room the chain still allows: a store
					// that has drifted above it would only send bids that revert. Without the
					// tally the store's own figure stands.
					const budget = budgetFor(candidate.order, outputToken, outputDecimals)
					if (!spentOn.has(candidate.order.id)) {
						spentOn.set(
							candidate.order.id,
							await this.contractService.limitOrderSpent(destChain, budget.budgetId),
						)
					}
					const spent = spentOn.get(candidate.order.id) ?? null
					const room = spent === null ? candidate.available : budgetRoom(budget, spent, outputDecimals)
					if (room === 0n) {
						this.logger.info(
							{
								orderId: order.id,
								leg,
								limitOrder: candidate.order.id,
								spent: spent?.toString(),
								cap: budget.cap.toString(),
							},
							"Skipping a bid: the limit order has nothing left on chain",
						)
						continue
					}
					const available = room < candidate.available ? room : candidate.available
					const left = available - (plannedOn.get(candidate.order.id) ?? 0n)
					if (left <= 0n) {
						this.logger.info(
							{ orderId: order.id, leg, limitOrder: candidate.order.id },
							"Skipping a bid: an earlier leg of this order already planned everything the limit order has left",
						)
						continue
					}
					const offered = toRaw(candidate.offer < left ? candidate.offer : left, outputDecimals)
					if (offered === 0n) continue

					// The bid is the limit order's own rate: its whole offer for the input,
					// capped by what it has left. The gateway credits the swapper the ask and
					// pays the swapper and the protocol whatever is above it, so a better price
					// reaches the swapper, and bids from several operators rank by price rather
					// than all tying at the ask.
					const targetOutput = offered

					// Whether this order may be filled below what the user asked for. Both
					// chains allow it: `ExtrinsicIntents._fillCrossChain` keeps cumulative
					// progress in `_partialFills[commitment][outputToken]`, clears
					// `_filled[commitment]` on an under-fill so another solver can take the
					// rest, and releases escrow proportionally through `RedeemEscrowPartial`.
					//
					//  - An order carrying output calldata reverts (`PartialFillNotAllowed`):
					//    the attached call runs only on a full fill, so the gateway will not
					//    release escrow without it. That holds on both paths.
					//  - An order already partially filled is left to bids that cover its ask.
					//    An under-fill is sized, and its floor judged, against the whole leg,
					//    and whether it would be the fill that completes the order, and so
					//    collects its fees, is not worked out. Refuse rather than mis-price it.
					const partialEligibleCheap = (order.output.call ?? "0x").length <= 2
					// Any leg with a credit rules an under-fill out, and so does a read that
					// failed: an order that cannot be priced confidently is left alone.
					const hasNoPriorPartial = async (): Promise<boolean> => {
						if (!partialEligibleCheap) return false
						return (await legCredits())?.every((credit) => credit === 0n) ?? false
					}
					// A cross-chain partial also releases escrow on the source chain, so its
					// gateway must confirm it can (`sourceReleasesPartially`; read once per chain).
					const partialEligible = async (): Promise<boolean> =>
						(await hasNoPriorPartial()) &&
						(sourceChain === destChain || (await this.sourceReleasesPartially(order, sourceChain)))

					let deadlineTimestamp: bigint | undefined
					try {
						const latestBlock = await destClient.getBlock()
						const blockTimeSec = await this.contractService.blockTimeSeconds(destChain)
						const remainingBlocks = order.deadline > latestBlock.number ? Number(order.deadline - latestBlock.number) : 0
						deadlineTimestamp = BigInt(Math.floor(Number(latestBlock.timestamp) + remainingBlocks * blockTimeSec))
					} catch (err) {
						this.logger.warn({ err, destChain }, "Failed to estimate deadline timestamp, using fallback")
					}

					// A shortfall is the limit order running out before it covers the ask. It
					// is a partial fill, which same-chain and cross-chain orders both allow
					// unless `partialEligible` rules the order out.
					if (targetOutput < output.amount && !(await partialEligible())) {
						this.logger.info(
							{
								orderId: order.id,
								limitOrder: candidate.order.id,
								available: formatUnits(available, 18),
								userRequested: output.amount.toString(),
								payout: targetOutput.toString(),
								crossChain: sourceChain !== destChain,
							},
							"Skipping order: the matched limit order cannot cover it and this order cannot be partially filled",
						)
						continue
					}
					if (targetOutput < output.amount) partialFill = true

					const openOrders = await this.limitOrders!.open()
					const usdFactors = usdFactorsFrom(limitOrderUsdEdges(openOrders))
					const outputSymbol = this.registry.symbolFor(outputToken, destChain)

					// What a bid releasing `released` of this leg's input is worth when no
					// limit order prices the output token: the input is priced instead. On a
					// single-leg order that is the order's own dollar value scaled to the
					// amount (`getOrderUsdValue` totals every leg, so it only scales to one
					// leg on a single-leg order); on a multi-leg order it is the leg's own
					// input at the limit orders' rates. Null when nothing prices it.
					const valueByInput = async (released: bigint): Promise<Decimal | null> => {
						if (order.inputs.length === 1) {
							const usd = await orderUsdValue()
							if (!usd || input.amount <= 0n) return null
							return usd.inputUsd
								.mul(new Decimal(formatUnits(released, inputDecimals)))
								.div(new Decimal(formatUnits(input.amount, inputDecimals)))
						}
						const inputSymbol = this.registry.symbolFor(bytes32ToBytes20(input.token) as HexString, sourceChain)
						return inputSymbol
							? usdValueOf(usdFactors, inputSymbol, new Decimal(formatUnits(released, inputDecimals)))
							: null
					}

					// THE PARTIAL-FILL FLOOR, cheap pass. A partial collects none of the
					// order's fees and is exempt from the caller's profit floor — its gas is
					// paid by the margin in the limit order that prices it. Without a floor of
					// its own, a near-exhausted limit order, or a wallet just above its gas
					// reserve, bids dust on every matching order and pays fill gas plus the
					// relayer fee for it. When the leg is already known to be a partial and
					// even the most this bid could pay (`targetOutput`, or the whole input it
					// could release when no limit order prices the output) is below the floor,
					// skip before any balance or venue planning: a dust bid must hold no
					// wallet room and cost no vault read. A known partial that nothing prices
					// at all is skipped here too, since the check after sizing would refuse it
					// the same way. A leg not safely partial here is left to that check, which
					// also judges a payout the wallet cuts below the ask.
					const minPartialFillUsd = this.configService.getMinPartialFillUsd()
					const maxPayoutUsd =
						outputSymbol && minPartialFillUsd > 0
							? usdValueOf(usdFactors, outputSymbol, new Decimal(formatUnits(targetOutput, outputDecimals)))
							: null
					// The prior-partial probe is a contract read, so it runs only once the
					// payout is already known to be below the floor, or not priced at all. It
					// is the only read this pass makes: the source gateway is checked by
					// `partialEligible`, before a partial is bid on, not here.
					if (
						minPartialFillUsd > 0 &&
						(partialFill || multiLeg) &&
						(maxPayoutUsd === null || maxPayoutUsd.lt(minPartialFillUsd)) &&
						(await hasNoPriorPartial())
					) {
						const maxBidUsd = maxPayoutUsd ?? (await valueByInput(input.amount))
						if (maxBidUsd === null) {
							this.logger.info(
								{
									orderId: order.id,
									leg,
									limitOrder: candidate.order.id,
									token: output.token,
									payout: formatUnits(targetOutput, outputDecimals),
								},
								"Skipping a partial fill: nothing prices its payout or the input it releases",
							)
							continue
						}
						if (maxBidUsd.lt(minPartialFillUsd)) {
							this.logger.info(
								{
									orderId: order.id,
									leg,
									limitOrder: candidate.order.id,
									token: output.token,
									...(outputSymbol ? { symbol: outputSymbol } : {}),
									payout: formatUnits(targetOutput, outputDecimals),
									valueUsd: maxBidUsd.toString(),
									minPartialFillUsd,
								},
								`Skipping a partial fill: worth $${maxBidUsd.toFixed(2)}, below minPartialFillUsd $${minPartialFillUsd}`,
							)
							continue
						}
					}

					// Spend the free wallet balance first, down to the reserve — the paymaster's
					// gas pull during validatePaymasterUserOp plus the vault's configured
					// minBalance — then source any remaining shortfall from the funding venues.
					const tokenAddress = outputToken.toLowerCase()
					const balance = await this.getAndCacheBalance(tokenAddress, walletAddress, destClient, balanceCache)

					let reserve = paymasterReserveForToken(destChain, tokenAddress, this.configService)
					for (const venue of this.fundingVenues) {
						reserve += venue.walletReserveForToken(destChain, tokenAddress)
					}
					const usableWallet = balance > reserve ? balance - reserve : 0n

					const walletContribution = targetOutput < usableWallet ? targetOutput : usableWallet

					let credited = 0n
					let needed = targetOutput - walletContribution
					// What this candidate would draw from each venue, added to `venuePlanned`
					// only once it becomes a plan.
					const venueDraws: [string, bigint][] = []
					for (const venue of this.fundingVenues) {
						if (needed <= 0n) break
						const key = `${venue.name}:${destChain}:${tokenAddress}`
						const planned = await venue.planWithdrawalForToken(
							destChain,
							walletAddress,
							tokenAddress,
							needed,
							deadlineTimestamp,
							venuePlanned.get(key) ?? 0n,
						)
						if (planned.calls.length > 0) {
							fundingCalls.push(...planned.calls)
							credited += planned.credited
							needed -= planned.credited
							venueDraws.push([key, planned.credited])
						}
					}

					const effectiveBalance = walletContribution + credited
					// Brought down to a whole 1e18 unit, the unit the bid's payout is recorded in:
					// a token finer than that could otherwise sign an output its payout cannot
					// express. No other token is changed by it.
					const finalOutputAmount = toRaw(
						toScaled(effectiveBalance > targetOutput ? targetOutput : effectiveBalance, outputDecimals),
						outputDecimals,
					)

					if (finalOutputAmount === 0n) {
						this.logger.info(
							{
								orderId: order.id,
								limitOrder: candidate.order.id,
								token: output.token,
								inputAmount: input.amount.toString(),
								fillerBalance: balance.toString(),
							},
							"Skipping order: no available balance for the output token",
						)
						continue
					}

					// Any shortfall makes this an under-fill, whatever caused it — the limit
					// order running out, or not holding enough of the output token. The
					// gateway does not care which: an under-fill on a cross-chain order or
					// one carrying output calldata reverts, so both clear the same check.
					if (finalOutputAmount < output.amount) {
						if (!(await partialEligible())) {
							this.logger.info(
								{
									orderId: order.id,
									limitOrder: candidate.order.id,
									token: output.token,
									available: finalOutputAmount.toString(),
									userRequested: output.amount.toString(),
									crossChain: sourceChain !== destChain,
									hasCalldata: (order.output.call ?? "0x").length > 2,
								},
								"Skipping order: cannot fill it in full and it cannot be partially filled",
							)
							continue
						}
						partialFill = true
					}

					// A bid on one leg of a multi-leg order leaves the other legs open, so it
					// is a partial fill whatever it pays on its own leg, and needs an order
					// that may be filled in parts.
					if (multiLeg && !partialFill) {
						if (!(await partialEligible())) {
							this.logger.info(
								{ orderId: order.id, leg, limitOrder: candidate.order.id },
								"Skipping a bid: a bid on one leg of a multi-leg order is a partial fill, which this order does not allow",
							)
							continue
						}
						partialFill = true
					}

					// The take signed beside the output. `fillOrder` settles the output against
					// it as this bid's rate, credits the swapper `take * ask / escrow`, and
					// charges the solver the escrow it releases at that rate.
					//
					//  - A payout that covers the ask takes the whole input, so the order can be
					//    filled in one go. At the full offer that is exactly the limit order's
					//    rate; a payout cut short by what is left sits between it and the ask.
					//  - A payout below the ask is a partial fill at the limit order's rate: the
					//    input that payout buys at its price. It is capped at the most the
					//    gateway accepts for it (`RateBelowOrder` refuses a take whose credit
					//    at the order's rate exceeds the output), which only binds when the
					//    limit order's price is the ask itself.
					//
					// Sized before the wallet pool is drawn down: a bid the floor below refuses
					// must leave the pool for later candidates.
					const releasedInput =
						finalOutputAmount >= output.amount
							? input.amount
							: minBigInt(
									toRaw(
										inputFor({
											side: candidate.order.side,
											outputAmount: toScaled(finalOutputAmount, outputDecimals),
											price: BigInt(candidate.order.price),
											inputDecimals,
										}),
										inputDecimals,
									),
									(finalOutputAmount * input.amount) / output.amount,
									input.amount,
								)
					if (releasedInput === 0n) {
						this.logger.info(
							{
								orderId: order.id,
								limitOrder: candidate.order.id,
								payout: finalOutputAmount.toString(),
								userRequested: output.amount.toString(),
							},
							"Skipping a bid: its payout is too small to release any escrow",
						)
						continue
					}

					// What earlier fills have already credited this leg. An under-fill has been
					// ruled out on such an order by now, but a bid that covers the ask has not:
					// the gateway caps it at what the leg still needs and releases only the escrow
					// that is left, while its gas stays what a whole fill costs. The gates below
					// are measured on that settlement, not on what the bid signs.
					const previousCredit = (await legCredits())?.[leg]
					if (previousCredit === undefined) {
						this.logger.info(
							{ orderId: order.id, leg, limitOrder: candidate.order.id },
							"Skipping a bid: what the leg has already been filled with could not be read",
						)
						continue
					}

					// What the gateway makes of that quote on the leg as it stands. A refusal
					// here is a revert on chain.
					const settlement = settleLeg({
						escrowInput: input.amount,
						requiredOutput: output.amount,
						previousCredit,
						quotedInput: releasedInput,
						offeredOutput: finalOutputAmount,
					})
					if (!settlement) {
						this.logger.info(
							{
								orderId: order.id,
								limitOrder: candidate.order.id,
								payout: finalOutputAmount.toString(),
								take: releasedInput.toString(),
								alreadyCredited: previousCredit.toString(),
							},
							"Skipping a bid: the gateway would refuse its rate or release no escrow for it",
						)
						continue
					}

					// THE PARTIAL-FILL FLOOR, final pass. The cheap pass judged the most this
					// bid could pay; here the payout has been sized to the wallet and the
					// venues, so a leg the wallet cut below the ask is judged too. `partialFill`
					// is final by now. Checked before the gas estimate, so a skipped bid costs
					// no gas estimate. A value of 0 disables it.
					if (partialFill) {
						if (minPartialFillUsd > 0) {
							// The bid is worth its payout. Only when no limit order prices the
							// output token is the input it releases priced — and only then is
							// the order's own dollar value read. `getOrderUsdValue` totals every
							// leg, so its figure scales to one leg only on a single-leg order;
							// on a multi-leg order the leg's own input is priced from the same
							// edges. Nothing priceable at all is skipped, the same way an
							// unpriceable order sits below `minOrderSizeUsd`.
							let bidUsd = outputSymbol
								? usdValueOf(
										usdFactors,
										outputSymbol,
										new Decimal(formatUnits(finalOutputAmount, outputDecimals)),
									)
								: null
							bidUsd ??= await valueByInput(releasedInput)
							if (bidUsd === null) {
								this.logger.info(
									{
										orderId: order.id,
										leg,
										limitOrder: candidate.order.id,
										token: output.token,
										payout: formatUnits(finalOutputAmount, outputDecimals),
									},
									"Skipping a partial fill: nothing prices its payout or the input it releases",
								)
								continue
							}
							if (bidUsd.lt(minPartialFillUsd)) {
								this.logger.info(
									{
										orderId: order.id,
										leg,
										limitOrder: candidate.order.id,
										token: output.token,
										...(outputSymbol ? { symbol: outputSymbol } : {}),
										payout: formatUnits(finalOutputAmount, outputDecimals),
										valueUsd: bidUsd.toString(),
										minPartialFillUsd,
									},
									`Skipping a partial fill: worth $${bidUsd.toFixed(2)}, below minPartialFillUsd $${minPartialFillUsd}`,
								)
								continue
							}
						}
					}

					// What this fill leaves of the wallet pool. Like the vault draw, it is only
					// taken from the pool once the candidate becomes a plan.
					const walletRemaining = balance - walletContribution

					// One entry per leg, zero on every leg but this one: the gateway skips those.
					const fillerOutputs: TokenInfo[] = order.output.assets.map((asset, i) => ({
						token: asset.token,
						amount: i === leg ? finalOutputAmount : 0n,
					}))
					const fillerInputs: TokenInfo[] = order.inputs.map((asset, i) => ({
						token: asset.token,
						amount: i === leg ? releasedInput : 0n,
					}))

					// A same-asset market realizes its spread in kind: escrow released minus
					// output paid, in the asset's own units. Positive iff the filler nets the
					// asset — a sign check valid for any asset, since it never crosses units.
					const sameAsset =
						outputSymbol !== null &&
						normalizeSymbol(outputSymbol) === normalizeSymbol(candidate.order.base) &&
						normalizeSymbol(outputSymbol) === normalizeSymbol(candidate.order.quote)
					// Measured on what the gateway will settle rather than on what the bid signs:
					// a partial's escrow release is rounded down and its charge up, which can take
					// the whole of a spread a few units wide.
					let realizedSpreadProfit = 0n
					let sameAssetProfitable = true
					if (sameAsset) {
						const convertedInput = adjustDecimalsFloor(settlement.released, inputDecimals, outputDecimals)
						const spread = convertedInput - settlement.paid
						if (spread <= 0n) sameAssetProfitable = false
						realizedSpreadProfit = adjustDecimalsFloor(spread, outputDecimals, feeTokenDecimals)
					}

					const { totalCostInSourceFeeToken, relayerFeeInSourceFeeToken, dispatchFee } =
						await this.contractService.estimateGasFillPost(order)

					// `fillOrder` dispatches the escrow-release message back to the source
					// chain, and HyperApp.dispatchWithFeeToken pulls `dispatchFee` from this
					// same wallet in the destination host's fee token — which on most chains
					// is the USDC the fill is already paying out. The sizing above committed
					// the balance to outputs without knowing this figure (it is only priced
					// here, after the funding calls it depends on exist), so the affordability
					// check has to happen now. Shrinking the fill to make room would mean
					// replanning the funding calls it was sized with, so it is not attempted:
					// either the residue covers the dispatch or this bid is skipped.
					if (sourceChain !== destChain && dispatchFee > 0n) {
						const feeToken = await this.contractService.getFeeTokenWithDecimals(destChain)
						const feeTokenLower = feeToken.address.toLowerCase()
						// The output token's balance counts net of what the fill draws from it; a
						// fee token the fill does not pay out is read from the pool.
						const residual =
							feeTokenLower === tokenAddress
								? walletRemaining
								: await this.getAndCacheBalance(feeTokenLower, walletAddress, destClient, balanceCache)
						const required = dispatchFee + paymasterReserveForToken(destChain, feeTokenLower, this.configService)
						if (residual < required) {
							this.logger.info(
								{
									orderId: order.id,
									feeToken: feeTokenLower,
									residual: formatUnits(residual, feeToken.decimals),
									dispatchFee: formatUnits(dispatchFee, feeToken.decimals),
									required: formatUnits(required, feeToken.decimals),
								},
								"Skipping order: fill leaves too little of the fee token to dispatch the escrow release",
							)
							continue
						}
					}

					// GATE 1 — execution cost (independent). order.fees exist solely to pay
					// for execution: the fill gas plus, for cross-chain orders, the relayer
					// fee for delivering the escrow-release message back to the source chain
					// (RELAYER_MESSAGE_GAS priced on the source chain; 0 for same-chain). The
					// swap spread is NOT credited here — fees must cover cost on their own.
					const executionCost = totalCostInSourceFeeToken + relayerFeeInSourceFeeToken
					const feesFallShort = !partialFill && order.fees < executionCost

					// GATE 1 — full fills only. A partial collects NO `order.fees`: the gateway
					// releases those to whoever completes the order (`_withdraw(..., finalize)`
					// with `finalize = isFullyFilled`), so there is no fee revenue to test. It is
					// held to its margin by gate 3 instead.
					//
					// Orders below `minOrderSizeUsd` only. A larger order may be filled with fees
					// that fall short, if gate 3 finds nothing against it, and the caller exempts
					// it from the profit floor. An order is as large as the escrow this fill
					// releases, which is all of it unless earlier fills have taken part.
					if (feesFallShort) {
						if (!(await feeCheckWaived(settlement.released, input.amount))) {
							this.logger.info(
								{
									orderId: order.id,
									orderFees: formatUnits(order.fees, feeTokenDecimals),
									fillGas: formatUnits(totalCostInSourceFeeToken, feeTokenDecimals),
									relayerFee: formatUnits(relayerFeeInSourceFeeToken, feeTokenDecimals),
									executionCost: formatUnits(executionCost, feeTokenDecimals),
									minOrderSizeUsd: this.configService.getMinOrderSizeUsd(),
								},
								"Skipping order: attached fees do not cover execution cost (fill gas + relayer fee)",
							)
							continue
						}
					}

					// GATE 2 — same-asset spread (independent). A same-asset fill must net the
					// filler the asset. Cross-asset fills are not gated: they fill at the rate
					// the operator's own limit order signed for, which is the price they
					// declared acceptable.
					if (sameAsset && !sameAssetProfitable) {
						this.logger.info(
							{ orderId: order.id, realizedSpreadProfit: formatUnits(realizedSpreadProfit, feeTokenDecimals) },
							"Skipping order: a same-asset fill does not net a positive spread",
						)
						continue
					}

					const feeProfit = order.fees - executionCost

					// GATE 3 — margin, for a bid whose cost no fees cover: a partial, or a full
					// fill let past gate 1. The caller exempts both from the profit floor because
					// the margin in the limit order pays for them, so when the operator's own book
					// can say what that margin is, it has to. The book cannot when nothing quotes
					// the opposite side, or when the margin is above nothing and the payout token
					// has no dollar value to say by how much; the limit order's rate is then
					// taken as the operator's word that it pays. The same goes for a fill larger
					// than the opposite orders have left, unless their nearest price is itself too
					// thin to pay for it. What they have left is less what this evaluation's
					// earlier bids were already counted as selling them.
					let marginNetUsd: Decimal | null = null
					// What this bid is counted as selling into each opposite order, added to
					// `depthDrawn` only once it becomes a plan.
					let depthDraws: [string, bigint][] = []
					if (partialFill || feesFallShort) {
						// A `resizing` order is between two postings and still the operator's quote. Without
						// it the nearest price can be missing, or the one that gives the payout token a dollar
						// value, and the margin reads as unknown or generous.
						// Both reads start together, so an order changing status is in one of them.
						const live = (
							await Promise.all([
								this.limitOrders!.open(),
								this.limitOrders!.list({ status: "resizing" }),
							])
						).flat()
						const margin = bookMargin({
							order: candidate.order,
							open: live,
							input: toScaled(settlement.released, inputDecimals),
							paid: toScaledUp(settlement.paid, outputDecimals),
							drawn: depthDrawn,
						})
						const marginUsd =
							margin === null
								? null
								: usdValueOf(
										usdFactorsFrom(limitOrderUsdEdges(live)),
										limitOrderLegs(candidate.order).output,
										new Decimal(formatUnits(margin.amount, 18)),
									)
						const uncovered = partialFill ? executionCost : executionCost - order.fees
						const netUsd = marginUsd?.minus(formatUnits(uncovered, feeTokenDecimals)) ?? null
						// A margin of nothing or less pays for no cost, and it takes no dollar value
						// to see that: a payout token nothing prices must not hide it.
						if ((margin !== null && margin.amount <= 0n) || netUsd?.lte(0)) {
							this.logger.info(
								{
									orderId: order.id,
									leg,
									limitOrder: candidate.order.id,
									partialFill,
									margin: margin ? formatUnits(margin.amount, 18) : undefined,
									marginUsd: marginUsd?.toString(),
									uncoveredCost: formatUnits(uncovered, feeTokenDecimals),
								},
								"Skipping a bid: the limit order's margin does not cover the execution cost its fees leave",
							)
							continue
						}
						// A margin the opposite orders are too small to back can refuse a bid, not score it.
						if (margin?.backed) marginNetUsd = netUsd
						depthDraws = margin?.draws ?? []
					}

					// Every gate passed → the order is not known to lose. This number is only the
					// ranking / >0 execute signal, never a funds gate (the gates above already
					// decided). A bid gate 3 could measure scores its margin net of cost.
					//
					// Full fill: fee surplus (USD) plus the realized same-asset spread — for a
					// non-USD same-asset market the spread term is in that asset's units, so
					// the magnitude is a rough signal rather than a true dollar figure; its
					// sign is always correct.
					//
					// Partial fill gate 3 could not measure: zero, since nothing is known about
					// it. The caller exempts partials from the profit floor for that reason. The
					// operator's margin has to cover the gas and, on a cross-chain partial, the
					// relayer fee carrying `RedeemEscrowPartial` back to the source.
					const totalProfit =
						marginNetUsd?.toNumber() ??
						(partialFill
							? 0
							: Number.parseFloat(formatUnits(feeProfit + realizedSpreadProfit, feeTokenDecimals)))

					this.logger.trace(
						{
							orderId: order.id,
							sourceChain,
							destChain,
							crossChain: sourceChain !== destChain,
							leg,
							limitOrder: candidate.order.id,
							book: candidate.order.book,
							side: candidate.order.side,
							price: candidate.order.price,
							offer: candidate.offer.toString(),
							limitOrders: matches.length,
							available: candidate.available.toString(),
							payout: finalOutputAmount.toString(),
							orderFees: formatUnits(order.fees, feeTokenDecimals),
							fillGas: formatUnits(totalCostInSourceFeeToken, feeTokenDecimals),
							relayerFee: formatUnits(relayerFeeInSourceFeeToken, feeTokenDecimals),
							executionCost: formatUnits(executionCost, feeTokenDecimals),
							feeProfit: formatUnits(feeProfit, feeTokenDecimals),
							realizedSpreadProfit: formatUnits(realizedSpreadProfit, feeTokenDecimals),
							marginNetUsd: marginNetUsd?.toString(),
							totalProfit,
							profitable: totalProfit > 0,
							feeCheckWaived: feesFallShort,
						},
						"FX swap profitability evaluation",
					)

					plannedOn.set(
						candidate.order.id,
						(plannedOn.get(candidate.order.id) ?? 0n) + toScaled(finalOutputAmount, outputDecimals),
					)
					// Counted here, beside `plannedOn`, once every skip has passed: a candidate
					// refused by the partial floor, the dispatch-fee check, any gate or a zero
					// release leaves its wallet share and its vault draw to later candidates.
					balanceCache.set(tokenAddress, walletRemaining)
					for (const [key, amount] of venueDraws) venuePlanned.set(key, (venuePlanned.get(key) ?? 0n) + amount)
					for (const [id, amount] of depthDraws) depthDrawn.set(id, (depthDrawn.get(id) ?? 0n) + amount)
					if (feesFallShort) feesWaived = true
					plans.push({
						limitOrderId: candidate.order.id,
						leg,
						payout: toScaled(finalOutputAmount, outputDecimals),
						fillerOutputs,
						fillerInputs,
						inputDecimals,
						fundingCalls: [...fundingCalls],
						partialFill,
						profit: totalProfit,
						budget,
					})

					// An order carrying output calldata takes exactly one bid. The attached
					// call runs only on a full fill, so the gateway answers anything less with
					// `PartialFillNotAllowed`: a second bid could never add to the first, and
					// would only burn gas reverting once the first one landed.
					if (!partialEligibleCheap) break
				}
			}

			if (plans.length === 0) return 0
			if (order.id) {
				this.contractService.cacheService.setBidPlans(order.id, plans)
				// The first bid is what the single-bid path still reads when it asks what
				// this order is being filled with.
				this.contractService.cacheService.setFillerOutputs(
					order.id,
					plans[0].fillerOutputs,
					plans[0].fillerInputs,
					plans[0].budget,
				)
				this.contractService.cacheService.setPartialFill(order.id, plans[0].partialFill)
				this.contractService.cacheService.setFeeCheckWaived(order.id, feesWaived)
				this.contractService.cacheService.setMatchedLimitOrder(order.id, [
					{ limitOrderId: plans[0].limitOrderId, payout: plans[0].payout },
				])
				if (plans[0].fundingCalls.length > 0) {
					this.contractService.cacheService.setFundingPrepends(order.id, plans[0].fundingCalls)
				} else {
					this.contractService.cacheService.clearFundingPrepends(order.id)
				}
			}

			// What the strategy is worth on this order is what all of its bids earn.
			return plans.reduce((total, plan) => total + plan.profit, 0)
		} catch (error) {
			this.logger.error({ err: error }, "Error calculating profitability")
			return 0
		}
	}

	/**
	 * Executes an order by placing a bid through the filler's venues.
	 *
	 * Assumes that `calculateProfitability` has already been called for the
	 * given order so that filler outputs are cached in `contractService`.
	 * This method only orchestrates the bid construction and submission; the
	 * actual token movements are handled on-chain by the IntentGateway.
	 */
	async executeOrder(order: Order, bids?: BidPlacer): Promise<FillResult> {
		const startTime = Date.now()

		try {
			if (!bids) {
				return {
					success: false,
					error: "FXFiller requires the UserOp path (the filler's bid venues must be provided)",
				}
			}

			return await this.submitBid(order, startTime, bids)
		} catch (error) {
			this.logger.error({ err: error }, "Error executing FX swap order")
			return {
				success: false,
				error: error instanceof Error ? error.message : "Unknown error",
			}
		}
	}

	// =========================================================================
	// Private — Execution
	// =========================================================================

	/**
	 * Prepares the bid UserOp for the given order and places it through the filler's venues.
	 *
	 * Uses the filler outputs previously cached by `calculateProfitability`.
	 * Approval bundling and UserOp construction are handled by
	 * `ContractInteractionService.prepareBidUserOp`. The result's `success`, `txHash`,
	 * `pending` and `error` are Hyperbridge's answer; `orderbook` is the orderbook's.
	 */
	private async submitBid(order: Order, startTime: number, bids: BidPlacer): Promise<FillResult> {
		const entryPointAddress = this.configService.getEntryPointAddress(order.destination)
		if (!entryPointAddress) {
			return {
				success: false,
				error: `EntryPoint not configured for chain ${order.destination}`,
			}
		}

		const solverAccountAddress = this.signer.address as HexString

		// Prepare the signed UserOp for bid submission (bundles approvals + fillOrder internally)
		const { commitment, userOp, bid } = await this.contractService.prepareBidUserOp(
			order,
			entryPointAddress,
			solverAccountAddress,
		)

		const placed = await bids.place(commitment, userOp, bid)
		const onHyperbridge = placed.hyperbridge
		const onOrderbook = placed.orderbook

		const processingTimeMs = Date.now() - startTime
		const venue = onOrderbook ? { orderbook: onOrderbook } : {}
		if (onHyperbridge?.success) {
			this.logger.info({ commitment, orderbook: onOrderbook?.kind }, "Bid submitted successfully")
			return {
				success: true,
				txHash: onHyperbridge.extrinsicHash,
				strategyUsed: this.name,
				processingTimeMs,
				commitment,
				bid,
				...venue,
			}
		}

		if (onHyperbridge && orderbookHoldsBid(onOrderbook)) {
			// Live on the orderbook, so a swapper can still execute it; Hyperbridge's refusal is worth knowing, not an outage.
			this.logger.warn(
				{ commitment, error: onHyperbridge.error, pending: onHyperbridge.pending },
				"Hyperbridge did not take the bid; the orderbook holds it",
			)
		} else if (onHyperbridge) {
			this.logger.error(
				{ commitment, error: onHyperbridge.error, pending: onHyperbridge.pending, orderbook: onOrderbook?.kind },
				"Bid submission failed",
			)
		} else if (orderbookHoldsBid(onOrderbook)) {
			this.logger.info({ commitment }, "Bid posted to the orderbook")
		} else {
			this.logger.error({ commitment, orderbook: onOrderbook }, "Bid reached no venue")
		}
		// `pending` and the hash ride along: a pooled extrinsic that later lands
		// reserves a deposit, so the sweep must be able to find and trace it.
		return {
			success: false,
			pending: onHyperbridge?.pending === true,
			txHash: onHyperbridge?.extrinsicHash,
			error: onHyperbridge?.error,
			strategyUsed: this.name,
			processingTimeMs,
			commitment,
			bid,
			...venue,
		}
	}

	// =========================================================================
	// Private — Helpers
	// =========================================================================

	/**
	 * What every solver's fills have credited each leg of this order so far, in the output
	 * token's own units: the gateway's `_partialFills` on the chain the order is filled on.
	 *
	 * Null when the read fails. The caller fails closed on it: a leg already credited releases
	 * less escrow than it was given, so an order whose progress is unknown cannot be priced
	 * and is left alone rather than bid on with stale escrow assumptions.
	 */
	private async legCredits(order: Order, chain: string): Promise<bigint[] | null> {
		try {
			return await this.contractService.partialFillsFor(order, chain)
		} catch (err) {
			this.logger.warn(
				{ orderId: order.id, chain, err },
				"Could not read what the order has already been filled with; not bidding on it",
			)
			return null
		}
	}

	/**
	 * Whether the source chain's gateway runs the release this SDK requires. Only the destination
	 * gateway's release is asserted when a fill is estimated, but a cross-chain under-fill is
	 * settled on the source by `RedeemEscrowPartial`, which an older source gateway does not
	 * handle: the fill would be paid out and its escrow never released. Only a supported release
	 * is cached, so an upgraded gateway is picked up without a restart. A failed read, or a chain
	 * with no gateway configured, counts as unsupported for this evaluation.
	 */
	private async sourceReleasesPartially(order: Order, chain: string): Promise<boolean> {
		if (this.sourceReleaseChecked.has(chain)) return true
		try {
			const gateway = this.configService.getIntentGatewayAddress(chain)
			await assertGatewayRelease(this.clientManager.getPublicClient(chain), gateway, chain)
		} catch (err) {
			this.logger.info(
				{ orderId: order.id, sourceChain: chain, err },
				"Skipping a cross-chain partial fill: the source gateway's release could not be confirmed",
			)
			return false
		}
		this.sourceReleaseChecked.add(chain)
		return true
	}

	/**
	 * Reads and caches the filler's balance for a token on the destination chain.
	 *
	 * Normalizes the token address, checks an in-memory cache, and only hits
	 * the chain (native `getBalance` or ERC20 `balanceOf`) on a cache miss.
	 * This allows multiple legs within a single profitability evaluation to
	 * share the same balance pool.
	 */
	private async getAndCacheBalance(
		tokenAddressLower: string,
		walletAddress: HexString,
		// biome-ignore lint/suspicious/noExplicitAny: viem public client type varies per chain
		destClient: any,
		balanceCache: Map<string, bigint>,
	): Promise<bigint> {
		const key = tokenAddressLower.toLowerCase()
		const cached = balanceCache.get(key)
		if (cached !== undefined) {
			return cached
		}

		let balance: bigint
		if (key === ADDRESS_ZERO.toLowerCase()) {
			balance = await destClient.getBalance({ address: walletAddress })
		} else {
			balance = await destClient.readContract({
				abi: ERC20_ABI,
				address: key as HexString,
				functionName: "balanceOf",
				args: [walletAddress],
			})
		}

		balanceCache.set(key, balance)
		return balance
	}

	/**
	 * Resolves every (input, output) leg of an order to a configured pair in one
	 * pass. Returns null if any leg matches no pair (or a disabled direction).
	 *
	 * The address-level classification is cached per order id in the shared
	 * cache (as `CachedPairClassification`, one entry per leg) so repeated
	 * evaluations skip re-derivation; pair resolution itself is re-run per
	 * strategy since pair sets differ between engine instances.
	 */
	/** Whether any leg of the order matches a limit order: what `canFill` asks. */
	private async matchOrder(order: Order): Promise<LimitOrderMatch[]> {
		const matches: LimitOrderMatch[] = []
		for (let leg = 0; leg < order.inputs.length; leg++) {
			matches.push(...(await this.matchLeg(order, leg)))
		}
		return matches
	}

	/**
	 * The limit orders one leg of an order is priced against, best offer first, or
	 * none when nothing serves it.
	 *
	 * Amounts cross into the matcher at 1e18, the unit limit orders are kept in,
	 * and the payout comes back in the same unit for the caller to bring down to
	 * the output token's own decimals.
	 */
	private async matchLeg(order: Order, leg: number): Promise<LimitOrderMatch[]> {
		if (!this.limitOrders) return []
		const incoming = await this.incomingFor(order, leg)
		if (!incoming) return []
		return matchLimitOrders(await this.limitOrders.open(), incoming, (symbol, chain) =>
			this.registry.getAddress(symbol, chain),
		)
	}

	/** Why no limit order serves the order, leg by leg, for the line that says it was passed over. */
	private async explainUnmatched(order: Order): Promise<string> {
		if (!this.limitOrders) return "limit orders are not loaded"
		const open = await this.limitOrders.open()
		const reasons: string[] = []
		for (let leg = 0; leg < order.inputs.length; leg++) {
			const incoming = await this.incomingFor(order, leg)
			const reason = incoming
				? whyUnmatched(open, incoming, (symbol, chain) => this.registry.getAddress(symbol, chain))
				: `its input token is not in the asset registry on ${order.source}`
			reasons.push(order.inputs.length > 1 ? `leg ${leg}: ${reason}` : reason)
		}
		return reasons.join("; ")
	}

	/**
	 * One leg as the matcher sees it, or null when its input token is not one the asset
	 * registry knows on the source chain.
	 *
	 * Amounts cross into the matcher at 1e18, the unit limit orders are kept in.
	 */
	private async incomingFor(order: Order, leg: number): Promise<IncomingOrder | null> {
		const input = order.inputs[leg]
		const output = order.output.assets[leg]
		if (!input || !output) return null
		const inputToken = bytes32ToBytes20(input.token) as HexString
		const outputToken = bytes32ToBytes20(output.token) as HexString

		const inputSymbol = this.registry.symbolFor(inputToken, order.source)
		if (!inputSymbol) return null

		const [inputDecimals, outputDecimals] = await Promise.all([
			this.contractService.getTokenDecimals(inputToken, order.source),
			this.contractService.getTokenDecimals(outputToken, order.destination),
		])
		return {
			source: order.source,
			destination: order.destination,
			inputSymbol,
			outputToken,
			inputNet: toScaled(input.amount, inputDecimals),
			requestedOutput: toScaled(output.amount, outputDecimals),
			outputDecimals,
		}
	}

	/**
	 * The order's input in **USD**, or null when no limit order connects its input
	 * token to a dollar.
	 *
	 * The core filler feeds this to the per-chain confirmation curves, whose
	 * amount axis is dollars. Null is the honest answer when the route is missing:
	 * the caller waits on this figure, and inventing one would under-wait a large
	 * order against a source chain that has not finalised.
	 */
	async getOrderUsdValue(order: Order): Promise<{ inputUsd: Decimal } | null> {
		if (!this.limitOrders || order.inputs.length === 0) return null

		// Every leg's input counts: a multi-leg order escrows them all on the source chain.
		// One leg nothing prices makes the whole figure unknown rather than understated.
		const factors = usdFactorsFrom(limitOrderUsdEdges(await this.limitOrders.open()))
		let inputUsd = new Decimal(0)
		for (const input of order.inputs) {
			const inputToken = bytes32ToBytes20(input.token) as HexString
			const symbol = this.registry.symbolFor(inputToken, order.source)
			if (!symbol) return null
			const decimals = await this.contractService.getTokenDecimals(inputToken, order.source)
			const legUsd = usdValueOf(factors, symbol, new Decimal(formatUnits(input.amount, decimals)))
			if (!legUsd) return null
			inputUsd = inputUsd.plus(legUsd)
		}
		return inputUsd.gt(0) ? { inputUsd } : null
	}
}

function minBigInt(first: bigint, ...rest: bigint[]): bigint {
	return rest.reduce((min, value) => (value < min ? value : min), first)
}
