import type { LedgerLeg, OrderLeg } from "../types"

/**
 * The leg to show for an order: the order's own leg, at what this solver's fills moved of it
 * when it filled any. That is less than the leg's size when the fills settled part of the order.
 */
export function filledLeg(leg: OrderLeg | undefined, filled: LedgerLeg | null | undefined): OrderLeg | undefined {
	if (!filled) return leg
	const named = filled.symbol.toLowerCase()
	// The same token: the order's leg names it as the rest of the table does.
	if (leg && (leg.symbol?.toLowerCase() === named || leg.token.toLowerCase() === named)) {
		return { ...leg, amount: filled.amount, decimals: filled.decimals }
	}
	// A token the solver could not name goes by its address.
	const known = filled.icon !== ""
	return { token: filled.symbol, amount: filled.amount, symbol: known ? filled.symbol : null, decimals: filled.decimals }
}
