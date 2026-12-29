import { describe, expect, it } from "vitest"
import type { LimitOrder } from "@/data/types"
import { ORDERBOOK_SCALE as ONE } from "@/orderbook/amounts"
import { bookMargin } from "@/orderbook/margin"
import { limitOrderStore, type TestLimitOrder } from "../helpers/limit-orders"

const resting = async (...orders: Partial<TestLimitOrder>[]): Promise<LimitOrder[]> =>
	(
		await limitOrderStore(
			orders.map((order) => ({
				base: "USDC",
				quote: "CNGN",
				side: "BID" as const,
				fillChain: "EVM-8453",
				price: "1450",
				size: "1000000",
				...order,
			})),
		)
	).open()

describe("bookMargin", () => {
	it("prices a bid's input at the highest ask", async () => {
		const [order, ...others] = await resting({}, { side: "ASK", price: "1460" }, { side: "ASK", price: "1470" })
		// 100 USDC bought for 145,000 cNGN sells back for 147,000.
		expect(bookMargin({ order, open: [order, ...others], input: 100n * ONE, paid: 145_000n * ONE })).toBe(2_000n * ONE)
	})

	it("prices an ask's input at the lowest bid", async () => {
		const [order, ...others] = await resting({ side: "ASK", price: "1500" }, { price: "1250" }, { price: "1400" })
		// 150,000 cNGN taken for 100 USDC buys back 120.
		expect(bookMargin({ order, open: [order, ...others], input: 150_000n * ONE, paid: 100n * ONE })).toBe(20n * ONE)
	})

	it("is negative for a book that is crossed", async () => {
		const open = await resting({}, { side: "ASK", price: "1440" })
		expect(bookMargin({ order: open[0], open, input: ONE, paid: 1450n * ONE })).toBe(-10n * ONE)
	})

	it("is null when nothing live quotes the opposite side of the same book", async () => {
		const open = await resting({}, { price: "1460" }, { side: "ASK", quote: "ZARP", price: "18" }, { side: "ASK" })
		open[3] = { ...open[3], expiresAt: "2020-01-01T00:00:00.000Z" }
		expect(bookMargin({ order: open[0], open, input: ONE, paid: 1450n * ONE })).toBeNull()
	})

	it("ignores an opposite order that fills on another chain", async () => {
		const elsewhere = { side: "ASK" as const, fillChain: "EVM-137", price: "1470" }
		const alone = await resting({}, elsewhere)
		expect(bookMargin({ order: alone[0], open: alone, input: ONE, paid: 1450n * ONE })).toBeNull()

		const both = await resting({}, elsewhere, { side: "ASK", price: "1440" })
		expect(bookMargin({ order: both[0], open: both, input: ONE, paid: 1450n * ONE })).toBe(-10n * ONE)
	})

	it("is what a same-asset order keeps, whatever else is open", async () => {
		const open = await resting({ quote: "USDC", price: "0.999" })
		expect(bookMargin({ order: open[0], open, input: 1000n * ONE, paid: 999n * ONE })).toBe(ONE)
	})
})
