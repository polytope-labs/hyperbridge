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

/** A margin on input the opposite orders have room for all of, whatever it drew on each. */
const backed = (amount: bigint) => expect.objectContaining({ amount, backed: true })
/** A margin on more input than they have room for. */
const unbacked = (amount: bigint) => expect.objectContaining({ amount, backed: false })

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
		expect(await against(["1500", "1"])).toEqual(unbacked(5_000n * ONE))
		expect(await against(["1440", "10"])).toEqual(unbacked(-1_000n * ONE))
		// 10 USDC at 1451 earns 10 cNGN and 40 at 1500 earns 2,000. The other 50 earn 50 at 1451.
		expect(await against(["1500", "40"], ["1451", "10"])).toEqual(unbacked(2_060n * ONE))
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
		expect(bookMargin({ order: open[0], open, input: 150_000n * ONE, paid: 100n * ONE })).toEqual(
			unbacked((202n * ONE) / 10n),
		)
	})

	it("says what it counted on each opposite order to take", async () => {
		const open = await resting(
			{},
			{ id: "far", side: "ASK", price: "1500", size: "1000" },
			{ id: "near", side: "ASK", price: "1451", size: "10" },
		)
		const fill = { order: open[0], open, paid: 145_000n * ONE }
		expect(bookMargin({ ...fill, input: 100n * ONE })?.draws).toEqual([
			["near", 10n * ONE],
			["far", 90n * ONE],
		])
		// An order it never reached is not drawn on.
		expect(bookMargin({ ...fill, input: 4n * ONE })?.draws).toEqual([["near", 4n * ONE]])

		const sameAsset = await resting({ quote: "USDC", price: "0.999" })
		expect(bookMargin({ order: sameAsset[0], open: sameAsset, input: 1000n * ONE, paid: 999n * ONE })?.draws).toEqual([])
	})

	it("takes what earlier fills were counted as selling into an order off its depth", async () => {
		const open = await resting({}, { id: "ask", side: "ASK", price: "1500", size: "100" })
		/** 60 USDC bought for 87,000 cNGN: 3,000 cNGN at 1500. */
		const fill = { order: open[0], open, input: 60n * ONE, paid: 87_000n * ONE }

		const first = bookMargin(fill)
		expect(first).toEqual(backed(3_000n * ONE))
		// The 40 USDC of room the first left is not room for a second 60.
		const second = bookMargin({ ...fill, drawn: new Map(first?.draws) })
		expect(second).toEqual(unbacked(3_000n * ONE))
		expect(second?.draws).toEqual([["ask", 40n * ONE]])

		// More counted than the order has left is no room, not room below zero.
		const none = bookMargin({ ...fill, drawn: new Map([["ask", 500n * ONE]]) })
		expect(none).toEqual(unbacked(3_000n * ONE))
		expect(none?.draws).toEqual([])
	})

	it("still prices input beyond the depth at the nearest order once earlier fills have used it up", async () => {
		const open = await resting(
			{},
			{ id: "far", side: "ASK", price: "1500", size: "90" },
			{ id: "near", side: "ASK", price: "1451", size: "10" },
		)
		/** 100 USDC bought for 145,000 cNGN. */
		const fill = { order: open[0], open, input: 100n * ONE, paid: 145_000n * ONE }
		expect(bookMargin(fill)).toEqual(backed(4_510n * ONE))

		// With 50 of the far ask's 90 and all of the near one's 10 spoken for, 40 USDC earn 2,000 cNGN
		// at 1500 and the other 60 earn 60 at 1451: the near ask is still the least the book gives.
		const later = bookMargin({
			...fill,
			drawn: new Map([
				["near", 10n * ONE],
				["far", 50n * ONE],
			]),
		})
		expect(later).toEqual(unbacked(2_060n * ONE))
		expect(later?.draws).toEqual([["far", 40n * ONE]])
	})

	it("is not raised by earlier fills using up the depth at a thinner price", async () => {
		const open = await resting(
			{},
			{ id: "far", side: "ASK", price: "1500", size: "1000" },
			{ id: "near", side: "ASK", price: "1451", size: "10" },
		)
		// Beside a fill that took the near ask's 10 USDC, all 100 sell at 1500 for 5,000 cNGN. Should
		// that fill not land, 10 of them sell at 1451, and the margin is the 4,510 it is without it.
		const later = bookMargin({
			order: open[0],
			open,
			input: 100n * ONE,
			paid: 145_000n * ONE,
			drawn: new Map([["near", 10n * ONE]]),
		})
		expect(later).toEqual(backed(4_510n * ONE))
		expect(later?.draws).toEqual([["far", 100n * ONE]])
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
