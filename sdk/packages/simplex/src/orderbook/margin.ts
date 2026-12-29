import { normalizeSymbol } from "@/config/asset-registry"
import type { LimitOrder } from "@/data/types"
import { offerFor } from "./amounts"

/**
 * The most a fill at `order`'s rate can earn going by the operator's own book, at 1e18 of the
 * token the order pays: what the input it takes in would sell back for, less what it pays.
 * Negative when the book itself says the fill loses.
 *
 * A same-asset order takes in what it pays out, so the difference is the margin. Any other
 * order is measured against the open orders on the opposite side of its book that fill on the
 * same chain, at the one that gives the most back, so a figure too low to pay for a fill is too
 * low at every price the operator quotes there. Null when nothing quotes the opposite side on
 * that chain: the margin is then only in the operator's head.
 */
export function bookMargin(params: {
	order: LimitOrder
	/** The operator's open limit orders. */
	open: readonly LimitOrder[]
	/** What the fill takes in and pays out, at 1e18. */
	input: bigint
	paid: bigint
	now?: Date
}): bigint | null {
	const { order, open, input, paid, now = new Date() } = params
	const base = normalizeSymbol(order.base)
	const quote = normalizeSymbol(order.quote)
	if (base === quote) return input - paid

	let best: bigint | null = null
	for (const other of open) {
		if (normalizeSymbol(other.base) !== base || normalizeSymbol(other.quote) !== quote) continue
		// Prices differ by chain, so only an order filling on the same one says what the input is worth.
		if (other.fillChain !== order.fillChain) continue
		if (other.side === order.side || BigInt(other.price) <= 0n) continue
		if (other.expiresAt !== null && new Date(other.expiresAt) <= now) continue
		// The input priced in the output token at the opposite order's rate, by the conversion
		// `order` itself uses.
		const back = offerFor({
			side: order.side,
			inputAmount: input,
			price: BigInt(other.price),
			outputDecimals: 18,
		})
		if (best === null || back > best) best = back
	}
	return best === null ? null : best - paid
}
