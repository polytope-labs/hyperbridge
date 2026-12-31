import type { HexString } from "@hyperbridge/sdk"
import { keccak256, stringToBytes } from "viem"
import type { LimitOrder, LimitOrderSide } from "@/data/types"

/**
 * The unit every amount and price crosses the orderbook boundary in.
 *
 * The orderbook normalises every token to 18 decimals so one book can hold
 * assets that disagree about decimals on chain. Raw amounts only appear inside
 * the signed UserOp, which the destination chain's tokens have to accept.
 */
export const ORDERBOOK_SCALE = 10n ** 18n

/**
 * A normalised amount in the token's own units on `fillChain`. Truncates.
 *
 * A token with more than 18 decimals is finer than the orderbook's own unit, so
 * the conversion goes the other way. Rare, but `10n ** -1n` is a `RangeError`
 * rather than a wrong number, which would take the pricing path down.
 */
export function toRaw(amount: bigint, decimals: number): bigint {
	const shift = 18 - decimals
	return shift >= 0 ? amount / 10n ** BigInt(shift) : amount * 10n ** BigInt(-shift)
}

/** What a limit order may pay out over its whole life, as the fill chain enforces it. */
export interface LimitOrderBudget {
	budgetId: HexString
	/** The order's whole size in the output token's own units. */
	cap: bigint
	/** The token the order pays on its fill chain. */
	token: HexString
}

/** The key a limit order's payouts are tallied under on chain: `keccak256` of its id as stored. */
export function budgetIdFor(limitOrderId: string): HexString {
	return keccak256(stringToBytes(limitOrderId))
}

/**
 * The budget a bid priced by `order` carries.
 *
 * The cap is `size`, not `remaining`: the tally it is checked against counts every
 * payout since the order was created, so it has to be measured against the whole.
 */
export function budgetFor(
	order: Pick<LimitOrder, "id" | "size">,
	token: HexString,
	decimals: number,
): LimitOrderBudget {
	return { budgetId: budgetIdFor(order.id), cap: toRaw(BigInt(order.size), decimals), token }
}

/**
 * What a limit order may still pay out going by the chain's tally, at 1e18.
 *
 * Truncated, so for a token finer than 1e18 the room is never overstated, and zero
 * once the tally has reached the cap.
 */
export function budgetRoom(budget: LimitOrderBudget, spent: bigint, decimals: number): bigint {
	return spent >= budget.cap ? 0n : toScaled(budget.cap - spent, decimals)
}

/**
 * A human amount ("1000", "1500.25") at 1e18, the unit limit orders are kept in.
 *
 * What an operator states is whole tokens: nobody creating an order should have
 * to know what an asset's decimals are, let alone the orderbook's own scale. The
 * string is parsed exactly, so no float ever touches the figure.
 */
export function fromHuman(amount: string): bigint {
	const text = amount.trim()
	if (!/^[0-9]+(\.[0-9]+)?$/.test(text)) {
		throw new RangeError(`'${amount}' is not a positive decimal amount`)
	}
	const [whole, fraction = ""] = text.split(".")
	if (fraction.length > 18) {
		throw new RangeError(`'${amount}' has more than 18 decimal places`)
	}
	return BigInt(whole) * ORDERBOOK_SCALE + BigInt(fraction.padEnd(18, "0") || "0")
}

/** A 1e18 amount as whole tokens, for reading back to an operator. Truncates trailing zeros. */
export function toHuman(amount: bigint): string {
	const whole = amount / ORDERBOOK_SCALE
	const fraction = (amount % ORDERBOOK_SCALE).toString().padStart(18, "0").replace(/0+$/, "")
	return fraction ? `${whole}.${fraction}` : whole.toString()
}

/** A raw on-chain amount back at 1e18, the unit limit orders are kept in. Truncates. */
export function toScaled(amount: bigint, decimals: number): bigint {
	const shift = 18 - decimals
	return shift >= 0 ? amount * 10n ** BigInt(shift) : amount / 10n ** BigInt(-shift)
}

/**
 * {@link toScaled}, rounded up. Exact for a token of 18 decimals or fewer; a finer one
 * comes out at the next whole 1e18 unit rather than the one below.
 */
export function toScaledUp(amount: bigint, decimals: number): bigint {
	const shift = 18 - decimals
	return shift >= 0 ? amount * 10n ** BigInt(shift) : divCeil(amount, 10n ** BigInt(-shift))
}

function divCeil(numerator: bigint, denominator: bigint): bigint {
	return (numerator + denominator - 1n) / denominator
}

/**
 * The rate an operator's two amounts imply, as quote per 1 base at 1e18, and the
 * side of the book they trade.
 *
 * The operator states what they will take in and what they will pay out, so the
 * direction is the order rather than something chosen separately: taking the
 * base in and paying the quote out is a bid, the other way round an ask. A limit
 * order written this way can only ever price swaps going the same way.
 *
 * The rate is rounded in simplex's favour, the same direction
 * {@link signedAmounts} rounds, so rebuilding the op from it on a repost never
 * quotes better than the operator asked for.
 */
export function rateFrom(params: {
	base: string
	quote: string
	/** The symbol simplex takes in. */
	tokenIn: string
	/** What simplex takes in, at 1e18. */
	amountIn: bigint
	/** What simplex pays out, at 1e18. */
	amountOut: bigint
}): { side: LimitOrderSide; price: bigint } {
	const { base, quote, tokenIn, amountIn, amountOut } = params
	if (amountIn <= 0n || amountOut <= 0n) throw new Error("A limit order's amounts must both be greater than zero")

	if (tokenIn === base) {
		// Base in, quote out. A lower rate pays away less quote per base.
		return { side: "BID", price: (amountOut * ORDERBOOK_SCALE) / amountIn }
	}
	if (tokenIn === quote) {
		// Quote in, base out. A higher rate takes in more quote per base.
		return { side: "ASK", price: divCeil(amountIn * ORDERBOOK_SCALE, amountOut) }
	}
	throw new Error(`'${tokenIn}' is neither side of the ${base}/${quote} book`)
}

/**
 * The raw input and output a limit order signs for.
 *
 * `size` is the output simplex offers to pay and `price` is quote per 1 base,
 * both at 1e18. The input is rounded up so the rate the op actually carries is
 * never better for the taker than the operator's price: a bid ends up asking
 * for slightly more base, an ask for slightly more quote.
 */
export function signedAmounts(params: {
	side: LimitOrderSide
	size: bigint
	price: bigint
	baseDecimals: number
	quoteDecimals: number
}): { inputAmount: bigint; outputAmount: bigint } {
	const { side, size, price, baseDecimals, quoteDecimals } = params
	if (price <= 0n) throw new Error("A limit order's price must be greater than zero")

	const base = 10n ** BigInt(baseDecimals)
	const quote = 10n ** BigInt(quoteDecimals)

	if (side === "BID") {
		const outputAmount = toRaw(size, quoteDecimals)
		return { outputAmount, inputAmount: divCeil(outputAmount * base * ORDERBOOK_SCALE, price * quote) }
	}

	const outputAmount = toRaw(size, baseDecimals)
	return { outputAmount, inputAmount: divCeil(outputAmount * price * quote, base * ORDERBOOK_SCALE) }
}


/**
 * What a limit order pays for `inputAmount` at its own signed rate, at 1e18 but
 * quantised to the output token's raw unit on the fill chain.
 *
 * A bid receives the base and pays the quote, so its offer scales up with the
 * price; an ask is the other way round. Flooring keeps the payout at or inside
 * the rate simplex signed for, which is the same direction {@link signedAmounts}
 * rounds, and stops an offer being promised that the raw token cannot express.
 */
export function offerFor(params: {
	side: LimitOrderSide
	inputAmount: bigint
	price: bigint
	outputDecimals: number
}): bigint {
	const { side, inputAmount, price, outputDecimals } = params
	if (price <= 0n) throw new Error("A limit order's price must be greater than zero")

	const scaled = side === "BID" ? (inputAmount * price) / ORDERBOOK_SCALE : (inputAmount * ORDERBOOK_SCALE) / price
	// A token finer than 1e18 can express every scaled amount, so there is nothing
	// to quantise away.
	const unit = outputDecimals >= 18 ? 1n : 10n ** BigInt(18 - outputDecimals)
	return (scaled / unit) * unit
}

/**
 * The input a limit order takes to pay `outputAmount` at its own signed rate: the inverse of
 * {@link offerFor}, at 1e18 but quantised to the input token's raw unit.
 *
 * Rounded up. The gateway settles a fill at `output / take`, and the take has to earn at least
 * the output at that rate: a take rounded down would pay out slightly above the operator's price
 * on every fill.
 */
export function inputFor(params: {
	side: LimitOrderSide
	outputAmount: bigint
	price: bigint
	inputDecimals: number
}): bigint {
	const { side, outputAmount, price, inputDecimals } = params
	if (price <= 0n) throw new Error("A limit order's price must be greater than zero")

	const scaled =
		side === "BID" ? divCeil(outputAmount * ORDERBOOK_SCALE, price) : divCeil(outputAmount * price, ORDERBOOK_SCALE)
	const unit = inputDecimals >= 18 ? 1n : 10n ** BigInt(18 - inputDecimals)
	return divCeil(scaled, unit) * unit
}

/** What the gateway does with one leg of a bid, in the tokens' own units. */
export interface LegSettlement {
	/** The input escrow the fill releases to the solver. */
	released: bigint
	/** The output the solver is charged. */
	paid: bigint
}

/**
 * How the gateway settles a bid on a leg: `IntentsBase._priceLeg`, with its roundings. The
 * credit and the escrow it releases are both rounded down and the charge is rounded up, so a
 * partial fill can release less than the take it signed for the whole of what it offered.
 *
 * The credit is capped at what the leg still needs. On a leg other fills have already credited,
 * a bid for the whole of it is credited only the rest, releases only the escrow that is left
 * and is charged for that much at its own rate. Null for a bid the gateway refuses
 * (`RateBelowOrder`, `RateFillTooSmall`), as it does one on a leg with nothing left to fill.
 */
export function settleLeg(params: {
	/** The leg's whole input and the whole output it asks for. */
	escrowInput: bigint
	requiredOutput: bigint
	/** What earlier fills have credited the leg: `_partialFills` on the fill chain. Nothing when omitted. */
	previousCredit?: bigint
	/** The take and the output the bid signs. */
	quotedInput: bigint
	offeredOutput: bigint
}): LegSettlement | null {
	const { escrowInput, requiredOutput, previousCredit = 0n, quotedInput, offeredOutput } = params
	if (escrowInput <= 0n || requiredOutput <= 0n || quotedInput <= 0n || offeredOutput <= 0n) return null
	if (previousCredit < 0n || previousCredit >= requiredOutput) return null
	if (divCeil(quotedInput * requiredOutput, escrowInput) > offeredOutput) return null

	const quotedCredit = (quotedInput * requiredOutput) / escrowInput
	const stillNeeded = requiredOutput - previousCredit
	const credited = quotedCredit < stillNeeded ? quotedCredit : stillNeeded
	const released =
		cumulativeReleased(escrowInput, previousCredit + credited, requiredOutput) -
		cumulativeReleased(escrowInput, previousCredit, requiredOutput)
	if (credited === 0n || released === 0n) return null

	const atRate = divCeil(offeredOutput * released, quotedInput)
	return { released, paid: atRate > credited ? atRate : credited }
}

/**
 * The escrow released once `credited` of `requiredOutput` has been delivered:
 * `IntentsBase._cumulativeReleased`. Rounded down until the leg completes, so the releases of
 * all its fills add up to the whole escrow.
 */
function cumulativeReleased(escrowInput: bigint, credited: bigint, requiredOutput: bigint): bigint {
	return credited >= requiredOutput ? escrowInput : (escrowInput * credited) / requiredOutput
}
