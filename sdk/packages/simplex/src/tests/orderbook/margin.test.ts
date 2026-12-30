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
	it("prices a bid's input at the nearest ask", async () => {
		const [order, ...others] = await resting({}, { side: "ASK", price: "1470" }, { side: "ASK", price: "1460" })
		// 100 USDC bought for 145,000 cNGN sells back for 146,000.
		expect(bookMargin({ order, open: [order, ...others], input: 100n * ONE, paid: 145_000n * ONE })).toBe(1_000n * ONE)
	})

	it("prices an ask's input at the nearest bid", async () => {
		const [order, ...others] = await resting({ side: "ASK", price: "1500" }, { price: "1200" }, { price: "1250" })
		// 150,000 cNGN taken for 100 USDC buys back 120.
		expect(bookMargin({ order, open: [order, ...others], input: 150_000n * ONE, paid: 100n * ONE })).toBe(20n * ONE)
	})

	it("walks a bid's input out through the asks, each for what it has left", async () => {
		const open = await resting(
			{},
			{ side: "ASK", price: "1470", size: "1000" },
			{ side: "ASK", price: "1460", size: "40" },
		)
		// 40 USDC at 1460 earns 400 cNGN, and 60 at 1470 earns 1,200.
		expect(bookMargin({ order: open[0], open, input: 100n * ONE, paid: 145_000n * ONE })).toBe(1_600n * ONE)
	})

	it("walks an ask's input out through the bids, each for what it has left", async () => {
		const open = await resting(
			{ side: "ASK", price: "1500" },
			{ price: "1000", size: "100000" },
			{ price: "1250", size: "50000" },
		)
		// 50,000 cNGN buys back 40 USDC at 1250, and 100,000 buys back 100 at 1000.
		expect(bookMargin({ order: open[0], open, input: 150_000n * ONE, paid: 100n * ONE })).toBe(40n * ONE)
	})

	it("does not let a far-away dust order hide a thin margin", async () => {
		const dust = { side: "ASK" as const, price: "10000", size: "0.01" }
		const near = await resting({}, dust, { side: "ASK", price: "1451", size: "1000" })
		expect(bookMargin({ order: near[0], open: near, input: 100n * ONE, paid: 145_000n * ONE })).toBe(100n * ONE)

		// Alone, it earns on the 0.01 USDC it can take and nothing on the rest.
		const alone = await resting({}, dust)
		expect(bookMargin({ order: alone[0], open: alone, input: 100n * ONE, paid: 145_000n * ONE })).toBe(
			(855n * ONE) / 10n,
		)

		const bids = await resting({ side: "ASK", price: "1500" }, { price: "1", size: "1" })
		// 1 cNGN buys back 1 USDC, and the other 149,999 only what they cost.
		const margin = bookMargin({ order: bids[0], open: bids, input: 150_000n * ONE, paid: 100n * ONE })!
		expect(margin).toBeGreaterThan(0n)
		expect(margin).toBeLessThan(ONE)
	})

	it("counts input beyond the book's depth at the nearest price when that is a loss", async () => {
		const open = await resting({}, { side: "ASK", price: "1440", size: "10" })
		expect(bookMargin({ order: open[0], open, input: 100n * ONE, paid: 145_000n * ONE })).toBe(-1_000n * ONE)
	})

	it("ignores an opposite order with nothing left", async () => {
		const open = await resting({}, { side: "ASK", price: "1440" }, { side: "ASK", price: "1460" })
		open[1] = { ...open[1], remaining: "0" }
		expect(bookMargin({ order: open[0], open, input: ONE, paid: 1450n * ONE })).toBe(10n * ONE)

		open[2] = { ...open[2], remaining: "0" }
		expect(bookMargin({ order: open[0], open, input: ONE, paid: 1450n * ONE })).toBeNull()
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
