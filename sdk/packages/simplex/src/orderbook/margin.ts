import { normalizeSymbol } from "@/config/asset-registry"
import type { LimitOrder } from "@/data/types"
import { offerFor } from "./amounts"

/**
 * What a fill at `order`'s rate earns going by the operator's own book, at 1e18 of the token
 * the order pays: what the input it takes in would sell back for, less what it pays. Negative
 * when the book itself says the fill loses.
 *
 * A same-asset order takes in what it pays out, so the difference is the margin. Any other
 * order sells its input into the live orders on the opposite side of its book that fill on the
 * same chain, nearest price first, each for no more than it has left. Input they have no room
 * for is counted as earning nothing, so an order with little left cannot vouch for a fill many
 * times its size. Null when nothing with any size left quotes the opposite side on that chain:
 * the margin is then only in the operator's head.
 */
export function bookMargin(params: {
	order: LimitOrder
	/** The operator's limit orders that still stand: the open ones, and those being posted again. */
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

	const opposite = open
		.filter(
			(other) =>
				normalizeSymbol(other.base) === base &&
				normalizeSymbol(other.quote) === quote &&
				// Prices differ by chain, so only an order filling on the same one says what the input is worth.
				other.fillChain === order.fillChain &&
				other.side !== order.side &&
				BigInt(other.price) > 0n &&
				BigInt(other.remaining) > 0n &&
				(other.expiresAt === null || new Date(other.expiresAt) > now),
		)
		.map((other) => ({ price: BigInt(other.price), remaining: BigInt(other.remaining) }))
		// The nearest price gives the least back: the lowest ask for a bid, the highest bid for an ask.
		.sort((a, b) => {
			const [near, far] = order.side === "BID" ? [a, b] : [b, a]
			return near.price < far.price ? -1 : near.price > far.price ? 1 : 0
		})
	if (opposite.length === 0) return null

	// Input priced in the output token at an opposite order's rate, by the conversion `order` itself uses.
	const valueAt = (inputAmount: bigint, price: bigint) =>
		offerFor({ side: order.side, inputAmount, price, outputDecimals: 18 })

	let left = input
	let back = 0n
	for (const { price, remaining } of opposite) {
		if (left <= 0n) break
		// What an opposite order pays out is the token this fill takes in, so `remaining` is input it absorbs.
		const taken = left < remaining ? left : remaining
		back += valueAt(taken, price)
		left -= taken
	}
	if (left > 0n) {
		// At what the fill pays for it, or at the nearest price when that is a loss.
		const atCost = (paid * left) / input
		const atNearest = valueAt(left, opposite[0].price)
		back += atCost < atNearest ? atCost : atNearest
	}
	return back - paid
}
