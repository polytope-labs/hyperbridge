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

/** A margin on input the opposite orders have room for all of. */
const backed = (amount: bigint) => ({ amount, backed: true })

describe("bookMargin", () => {
	it("prices a bid's input at the nearest ask", async () => {
		const [order, ...others] = await resting({}, { side: "ASK", price: "1470" }, { side: "ASK", price: "1460" })
		// 100 USDC bought for 145,000 cNGN sells back for 146,000.
		expect(bookMargin({ order, open: [order, ...others], input: 100n * ONE, paid: 145_000n * ONE })).toEqual(
			backed(1_000n * ONE),
		)
	})

	it("prices an ask's input at the nearest bid", async () => {
		const [order, ...others] = await resting({ side: "ASK", price: "1500" }, { price: "1200" }, { price: "1250" })
		// 150,000 cNGN taken for 100 USDC buys back 120.
		expect(bookMargin({ order, open: [order, ...others], input: 150_000n * ONE, paid: 100n * ONE })).toEqual(
			backed(20n * ONE),
		)
	})

	it("walks a bid's input out through the asks, each for what it has left", async () => {
		const open = await resting(
			{},
			{ side: "ASK", price: "1470", size: "1000" },
			{ side: "ASK", price: "1460", size: "40" },
		)
		// 40 USDC at 1460 earns 400 cNGN, and 60 at 1470 earns 1,200.
		expect(bookMargin({ order: open[0], open, input: 100n * ONE, paid: 145_000n * ONE })).toEqual(
			backed(1_600n * ONE),
		)
	})

	it("walks an ask's input out through the bids, each for what it has left", async () => {
		const open = await resting(
			{ side: "ASK", price: "1500" },
			{ price: "1000", size: "100000" },
			{ price: "1250", size: "50000" },
		)
		// 50,000 cNGN buys back 40 USDC at 1250, and 100,000 buys back 100 at 1000.
		expect(bookMargin({ order: open[0], open, input: 150_000n * ONE, paid: 100n * ONE })).toEqual(backed(40n * ONE))
	})

	it("does not let a far-away dust order hide a thin margin", async () => {
		const dust = { side: "ASK" as const, price: "10000", size: "0.01" }
		const near = await resting({}, dust, { side: "ASK", price: "1451", size: "1000" })
		expect(bookMargin({ order: near[0], open: near, input: 100n * ONE, paid: 145_000n * ONE })).toEqual(
			backed(100n * ONE),
		)

		// Nor does it back a fill it cannot take, when it is all there is.
		const alone = await resting({}, dust)
		expect(bookMargin({ order: alone[0], open: alone, input: 100n * ONE, paid: 145_000n * ONE })?.backed).toBe(
			false,
		)

		const bids = await resting({ side: "ASK", price: "1500" }, { price: "1", size: "1" })
		expect(bookMargin({ order: bids[0], open: bids, input: 150_000n * ONE, paid: 100n * ONE })?.backed).toBe(false)
	})

	it("prices a bid's input beyond the asks' depth at the nearest of them, without backing", async () => {
		/** 100 USDC bought for 145,000 cNGN, against asks with that much left. */
		const against = async (...asks: [price: string, size: string][]) => {
			const open = await resting({}, ...asks.map(([price, size]) => ({ side: "ASK" as const, price, size })))
			return bookMargin({ order: open[0], open, input: 100n * ONE, paid: 145_000n * ONE })
		}
		// Little left takes nothing away from a good price, or from a losing one.
		expect(await against(["1500", "1"])).toEqual({ amount: 5_000n * ONE, backed: false })
		expect(await against(["1440", "10"])).toEqual({ amount: -1_000n * ONE, backed: false })
		// 10 USDC at 1451 earns 10 cNGN and 40 at 1500 earns 2,000. The other 50 earn 50 at 1451.
		expect(await against(["1500", "40"], ["1451", "10"])).toEqual({ amount: 2_060n * ONE, backed: false })
		// Room for exactly the input is room enough.
		expect(await against(["1500", "90"], ["1451", "10"])).toEqual(backed(4_510n * ONE))
	})

	it("prices an ask's input beyond the bids' depth at the nearest of them, without backing", async () => {
		const open = await resting(
			{ side: "ASK", price: "1500" },
			{ price: "1250", size: "1" },
			{ price: "1000", size: "1000" },
		)
		// 1,000 cNGN buys back 1 USDC at 1000, and the other 149,000 buy back 119.2 at 1250.
		expect(bookMargin({ order: open[0], open, input: 150_000n * ONE, paid: 100n * ONE })).toEqual({
			amount: (202n * ONE) / 10n,
			backed: false,
		})
	})

	it("ignores an opposite order with nothing left", async () => {
		const open = await resting({}, { side: "ASK", price: "1440" }, { side: "ASK", price: "1460" })
		open[1] = { ...open[1], remaining: "0" }
		expect(bookMargin({ order: open[0], open, input: ONE, paid: 1450n * ONE })).toEqual(backed(10n * ONE))

		open[2] = { ...open[2], remaining: "0" }
		expect(bookMargin({ order: open[0], open, input: ONE, paid: 1450n * ONE })).toBeNull()
	})

	it("is negative for a book that is crossed", async () => {
		const open = await resting({}, { side: "ASK", price: "1440" })
		expect(bookMargin({ order: open[0], open, input: ONE, paid: 1450n * ONE })).toEqual(backed(-10n * ONE))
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
		expect(bookMargin({ order: both[0], open: both, input: ONE, paid: 1450n * ONE })).toEqual(backed(-10n * ONE))
	})

	it("is what a same-asset order keeps, whatever else is open", async () => {
		const open = await resting({ quote: "USDC", price: "0.999" })
		expect(bookMargin({ order: open[0], open, input: 1000n * ONE, paid: 999n * ONE })).toEqual(backed(ONE))
	})
})
