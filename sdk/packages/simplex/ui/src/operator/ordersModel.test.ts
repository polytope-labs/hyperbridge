import { describe, expect, it } from "vitest"
import type { LedgerLeg, OrderLeg } from "../types"
import { filledLeg } from "./ordersModel"

const USDT = `0x${"a1".repeat(20)}`
const order: OrderLeg = { token: USDT, amount: "208895500", symbol: "USDT", decimals: 6 }
const moved = (symbol: string, amount: string, decimals: number | null, icon = symbol): LedgerLeg => ({
	symbol,
	amount,
	decimals,
	icon,
	vault: false,
})

describe("filledLeg", () => {
	it("shows the order's leg as it is when the solver filled none of it", () => {
		expect(filledLeg(order, null)).toBe(order)
		expect(filledLeg(order, undefined)).toBe(order)
		expect(filledLeg(undefined, null)).toBeUndefined()
	})

	it("shows what the fills moved of the leg, not the leg's size", () => {
		// A settled fill is counted at 1e18, whatever the token.
		expect(filledLeg(order, moved("usdt", "65568567000000000000", 18))).toEqual({
			token: USDT,
			amount: "65568567000000000000",
			symbol: "USDT",
			decimals: 18,
		})
		// A token the order could not name is matched by its address.
		expect(filledLeg({ ...order, symbol: null }, moved(USDT.toUpperCase().replace("0X", "0x"), "7", null, ""))).toEqual({
			token: USDT,
			amount: "7",
			symbol: null,
			decimals: null,
		})
	})

	it("shows the token the fills moved when it is not the order's first leg", () => {
		expect(filledLeg(order, moved("USDC", "20000000", 6))).toEqual({
			token: "USDC",
			amount: "20000000",
			symbol: "USDC",
			decimals: 6,
		})
		expect(filledLeg(undefined, moved(USDT, "7", null, ""))).toEqual({ token: USDT, amount: "7", symbol: null, decimals: null })
	})
})
