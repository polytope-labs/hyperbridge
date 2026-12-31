import { describe, expect, it } from "vitest"
import type { OrderbookLevel, OrderbookSnapshot } from "../../types"
import { depthLevels, formatFixed, formatSize, ladderRows, priceDecimals, topOfBook } from "./orderbookModel"

function level(price: string, baseSize = "1000000000000000000", fillChain = "EVM-8453"): OrderbookLevel {
	return {
		price,
		priceBucket: price,
		worstPrice: price,
		baseSize,
		quoteSize: baseSize,
		fillChain,
		orderCount: 2,
		solverCount: 1,
	}
}
function book(bids: OrderbookLevel[], asks: OrderbookLevel[]): OrderbookSnapshot {
	return {
		id: "USDC/cNGN",
		base: "USDC",
		quote: "cNGN",
		bids,
		asks,
		bidLiquidity: "1",
		askLiquidity: "1",
		granularity: null,
	}
}

describe("order book depth", () => {
	it("orders prices differing below Number precision, with the best price first on each side", () => {
		const levels = [level("1500000000000000000000"), level("1500000000000000000001")]
		expect(depthLevels(levels, "BID").map((row) => row.price)).toEqual([levels[1].price, levels[0].price])
		expect(depthLevels(levels, "ASK").map((row) => row.price)).toEqual([levels[0].price, levels[1].price])
		expect(levels[0].price).toBe("1500000000000000000000")
	})
	it("accumulates all quoted base depth exactly, including chain-specific levels at the same price", () => {
		const levels = depthLevels(
			[level("2", "1000000000000000001"), level("2", "2000000000000000002", "EVM-1")],
			"BID",
		)
		expect(levels.map((row) => row.cumulativeBase)).toEqual(["1000000000000000001", "3000000000000000003"])
		expect(levels[0].depthRatio).toBe(33.33)
		expect(levels[1].depthRatio).toBe(100)
		expect(new Set(levels.map((row) => row.id)).size).toBe(2)
	})
	it("draws levels that print the same price as one row, at what they hold between them", () => {
		const e18 = 10n ** 18n
		const at = (price: string, bucket: string, base: bigint, fillChain: string, orderCount: number) => ({
			...level(price, (base * e18).toString(), fillChain),
			priceBucket: bucket,
			orderCount,
		})
		const asks = [
			// A hair above 1,482, which the orderbook files a bucket up.
			at("1482000000079304175661", "1482010000000000000000", 30n, "EVM-56", 1),
			at("1482000000000000000000", "1482000000000000000000", 70n, "EVM-56", 1),
			// A cent away is a price of its own.
			at("1482010000000000000000", "1482010000000000000000", 100n, "EVM-8453", 2),
		]
		// One price, with a level for each chain it can be filled on.
		const bids = [
			at("1480000000000000000000", "1480000000000000000000", 10n, "EVM-8453", 1),
			at("1480000000000000000000", "1480000000000000000000", 30n, "EVM-56", 3),
			at("1470000000000000000000", "1470000000000000000000", 60n, "EVM-8453", 1),
		]
		const top = topOfBook({ ...book(bids, asks), granularity: (e18 / 100n).toString() })
		const shown = (rows: typeof top.asks) =>
			rows.map((row) => [
				formatFixed(row.price, top.priceDecimals),
				formatSize(row.baseSize),
				formatSize(row.cumulativeBase),
				row.depthRatio,
				row.orderCount,
			])
		expect(shown(top.asks)).toEqual([
			["1,482.00", "100.00", "100.00", 50, 2],
			["1,482.01", "100.00", "200.00", 100, 2],
		])
		expect(shown(top.bids)).toEqual([
			["1,480.00", "40.00", "40.00", 40, 4],
			["1,470.00", "60.00", "100.00", 100, 1],
		])
		// A row goes by its best level and keeps every level it stands for, so their orders can be read.
		expect(top.asks[0].id).toBe("ASK-EVM-56-1482000000000000000000")
		expect(top.asks[0].levels.map((part) => part.priceBucket)).toEqual([
			"1482000000000000000000",
			"1482010000000000000000",
		])
		expect(top.asks[0].worstPrice).toBe("1482000000079304175661")
		expect(top.bids[0].levels.map((part) => part.fillChain)).toEqual(["EVM-8453", "EVM-56"])
		expect(top.bids[1].levels).toHaveLength(1)
		// Every order is still counted, and the best prices are the levels' own.
		expect(top.askOrderCount + top.bidOrderCount).toBe(9)
		expect(top.bestAsk).toBe("1482000000000000000000")
		// At more decimals the two sell prices are told apart again.
		expect(ladderRows(depthLevels(asks, "ASK"), 12)).toHaveLength(3)
	})
	it("handles zero depth without invalid bar widths", () => {
		expect(depthLevels([level("1", "0")], "ASK")[0].depthRatio).toBe(0)
	})
	it("derives mid and spread from the returned levels", () => {
		expect(topOfBook(book([level("1480"), level("1490")], [level("1520"), level("1510")]))).toMatchObject({
			mid: "1500",
			spread: "20",
			crossed: false,
		})
	})
	it("keeps a crossed mid, with no negative spread", () => {
		expect(topOfBook(book([level("1510")], [level("1490")]))).toMatchObject({
			mid: "1500",
			spread: null,
			crossed: true,
		})
	})
	it("leaves mid and spread absent when either side is empty", () => {
		for (const snapshot of [book([], []), book([level("1")], []), book([], [level("2")])]) {
			expect(topOfBook(snapshot)).toMatchObject({ mid: null, spread: null, crossed: false })
		}
	})
	it("derives spread in basis points of mid", () => {
		const e18 = 10n ** 18n
		const top = topOfBook(book([level((1360n * e18).toString())], [level((1363n * e18).toString())]))
		expect(top.spreadBps).toBeCloseTo(22.03, 2)
		expect(top.bidOrderCount + top.askOrderCount).toBe(4)
	})
})

describe("order book formatting", () => {
	it("shows enough price digits to tell buckets apart, never fewer than two", () => {
		expect(priceDecimals(null)).toBe(2)
		expect(priceDecimals("1000000000000000000")).toBe(2)
		expect(priceDecimals("10000000000000000")).toBe(2)
		expect(priceDecimals("1000000000000000")).toBe(3)
		expect(priceDecimals("1")).toBe(6)
	})
	it("rounds fixed-point prices to exact, grouped decimals", () => {
		expect(formatFixed("1361500000000000000000", 2)).toBe("1,361.50")
		expect(formatFixed("1999999000000000000", 2)).toBe("2.00")
		expect(formatFixed(null, 2)).toBe("—")
	})
	it("keeps two size decimals below a million and goes compact above", () => {
		expect(formatSize("199750050000000000000000")).toBe("199,750.05")
		expect(formatSize("297990000000000000000000000")).toBe("297.9M")
	})
})
