import { describe, expect, it } from "vitest"
import {
	budgetFor,
	budgetIdFor,
	budgetRoom,
	inputFor,
	offerFor,
	ORDERBOOK_SCALE,
	rateFrom,
	settleLeg,
	signedAmounts,
	toRaw,
	toScaled,
	toScaledUp,
} from "@/orderbook/amounts"

/** 1,500 quote per 1 base, the shape a USDC/cNGN book reads at. */
const PRICE = 1500n * ORDERBOOK_SCALE
const ONE = ORDERBOOK_SCALE

describe("toRaw", () => {
	it("scales an 18-decimal amount down to the token's own units", () => {
		expect(toRaw(1000n * ONE, 6)).toBe(1_000_000_000n)
		expect(toRaw(1000n * ONE, 18)).toBe(1000n * ONE)
	})

	it("truncates rather than rounding, so a raw amount is never more than was offered", () => {
		expect(toRaw(ONE - 1n, 6)).toBe(999_999n)
	})
})

describe("signedAmounts", () => {
	it("prices a bid at the operator's rate: pay the quote, receive the base", () => {
		// Pay 1,500,000 cNGN (18dp) at 1500, so the base leg is 1,000 USDC (6dp).
		const { inputAmount, outputAmount } = signedAmounts({
			side: "BID",
			size: 1_500_000n * ONE,
			price: PRICE,
			baseDecimals: 6,
			quoteDecimals: 18,
		})
		expect(outputAmount).toBe(1_500_000n * ONE)
		expect(inputAmount).toBe(1_000_000_000n)
	})

	it("prices an ask the other way round: pay the base, receive the quote", () => {
		const { inputAmount, outputAmount } = signedAmounts({
			side: "ASK",
			size: 1000n * ONE,
			price: PRICE,
			baseDecimals: 6,
			quoteDecimals: 18,
		})
		expect(outputAmount).toBe(1_000_000_000n)
		expect(inputAmount).toBe(1_500_000n * ONE)
	})

	it("rounds the input up, so the signed rate is never better for the taker than the price", () => {
		// 1 unit of an 18dp quote at 1500 needs a base input of 1/1500 of a unit,
		// which is not a whole 6dp unit — the ceiling costs the taker one more.
		const bid = signedAmounts({ side: "BID", size: 1n, price: PRICE, baseDecimals: 6, quoteDecimals: 18 })
		expect(bid.outputAmount).toBe(1n)
		expect(bid.inputAmount).toBe(1n)

		const ask = signedAmounts({ side: "ASK", size: 1n, price: PRICE, baseDecimals: 18, quoteDecimals: 6 })
		expect(ask.outputAmount).toBe(1n)
		expect(ask.inputAmount).toBe(1n)
	})

	it("holds the rate across a pair whose tokens disagree about decimals", () => {
		// 6dp base against 6dp quote: both legs land on whole raw units.
		const { inputAmount, outputAmount } = signedAmounts({
			side: "BID",
			size: 3000n * ONE,
			price: 2n * ONE,
			baseDecimals: 6,
			quoteDecimals: 6,
		})
		expect(outputAmount).toBe(3_000_000_000n)
		expect(inputAmount).toBe(1_500_000_000n)
	})

	it("refuses a price of zero rather than dividing by it", () => {
		expect(() => signedAmounts({ side: "BID", size: ONE, price: 0n, baseDecimals: 6, quoteDecimals: 18 })).toThrow(
			/greater than zero/,
		)
	})
})

describe("rateFrom", () => {
	const book = { base: "USDC", quote: "CNGN" }

	it("derives the rate and the side from the two amounts the operator gave", () => {
		// 10,000 USDC in for 139,000,000 cNGN out: base in, quote out, so a bid.
		const { side, price } = rateFrom({
			...book,
			tokenIn: "USDC",
			amountIn: 10_000n * ONE,
			amountOut: 139_000_000n * ONE,
		})
		expect(side).toBe("BID")
		expect(price).toBe(13_900n * ONE)
	})

	it("reads the other direction on the same book as an ask", () => {
		// 139,000,000 cNGN in for 10,000 USDC out: quote in, base out.
		const { side, price } = rateFrom({
			...book,
			tokenIn: "CNGN",
			amountIn: 139_000_000n * ONE,
			amountOut: 10_000n * ONE,
		})
		expect(side).toBe("ASK")
		expect(price).toBe(13_900n * ONE)
	})

	it("rounds a bid's rate down, so it never pays away more quote than was offered", () => {
		// 3 quote for 7 base does not divide; the operator offered 3, not more.
		const { price } = rateFrom({ ...book, tokenIn: "USDC", amountIn: 7n, amountOut: 3n })
		expect(price).toBe((3n * ONE) / 7n)
		expect(price * 7n <= 3n * ONE).toBe(true)
	})

	it("rounds an ask's rate up, so it never takes in less quote than was asked for", () => {
		const { price } = rateFrom({ ...book, tokenIn: "CNGN", amountIn: 3n, amountOut: 7n })
		expect(price * 7n >= 3n * ONE).toBe(true)
	})

	it("refuses a symbol that is neither side of the book", () => {
		expect(() => rateFrom({ ...book, tokenIn: "EURC", amountIn: ONE, amountOut: ONE })).toThrow(
			/neither side of the USDC\/CNGN book/,
		)
	})

	it("refuses a zero amount rather than dividing by it", () => {
		expect(() => rateFrom({ ...book, tokenIn: "USDC", amountIn: 0n, amountOut: ONE })).toThrow(/greater than zero/)
		expect(() => rateFrom({ ...book, tokenIn: "USDC", amountIn: ONE, amountOut: 0n })).toThrow(/greater than zero/)
	})
})

describe("tokens finer than the orderbook's own unit", () => {
	// Uncommon, but a negative exponent is a RangeError rather than a wrong
	// number, so it would take the pricing path down rather than misprice it.
	it("converts a 24-decimal amount both ways", () => {
		expect(toRaw(ORDERBOOK_SCALE, 24)).toBe(10n ** 24n)
		expect(toScaled(10n ** 24n, 24)).toBe(ORDERBOOK_SCALE)
	})

	it("quantises an offer to nothing coarser than the scale itself", () => {
		const offer = offerFor({ side: "BID", inputAmount: 3n * ORDERBOOK_SCALE, price: ORDERBOOK_SCALE / 3n, outputDecimals: 24 })
		expect(offer).toBe(999999999999999999n)
	})
})

describe("inputFor", () => {
	it("inverts offerFor on both sides of the book", () => {
		const price = 1600n * ORDERBOOK_SCALE
		// A bid pays the quote: 1,600 per unit of base in, so 160,000 out costs 100 in.
		expect(inputFor({ side: "BID", outputAmount: 160_000n * ORDERBOOK_SCALE, price, inputDecimals: 18 })).toBe(
			100n * ORDERBOOK_SCALE,
		)
		// An ask pays the base: 187.5 out costs 300,000 of the quote in.
		expect(inputFor({ side: "ASK", outputAmount: (1875n * ORDERBOOK_SCALE) / 10n, price, inputDecimals: 6 })).toBe(
			300_000n * ORDERBOOK_SCALE,
		)
	})

	it("rounds up to the input token's unit, so a fill never pays above the operator's price", () => {
		// 100 out at 3 per unit is 33.33…, which a 6-decimal token takes as 33.333334.
		const input = inputFor({ side: "BID", outputAmount: 100n * ORDERBOOK_SCALE, price: 3n * ORDERBOOK_SCALE, inputDecimals: 6 })
		expect(input).toBe(33_333_334n * 10n ** 12n)
		expect(offerFor({ side: "BID", inputAmount: input, price: 3n * ORDERBOOK_SCALE, outputDecimals: 18 })).toBeGreaterThanOrEqual(
			100n * ORDERBOOK_SCALE,
		)
	})
})

describe("budgetIdFor", () => {
	const ID = "3f2b8c1e-9d4a-4f6b-8a7c-5e1d2c3b4a59"

	it("is keccak256 of the id's UTF-8 bytes, exactly as stored", () => {
		expect(budgetIdFor(ID)).toBe("0x5d1ce7c7cdecc103fc507d5742bd4f6c75c11162193c26f832df9791e9170484")
	})

	it("is the same for the same id and different for any other", () => {
		expect(budgetIdFor(ID)).toBe(budgetIdFor(ID))
		expect(budgetIdFor("3f2b8c1e-9d4a-4f6b-8a7c-5e1d2c3b4a5a")).not.toBe(budgetIdFor(ID))
		// Neither the case nor the hyphens are normalised away.
		expect(budgetIdFor(ID.toUpperCase())).not.toBe(budgetIdFor(ID))
		expect(budgetIdFor(ID.replace(/-/g, ""))).not.toBe(budgetIdFor(ID))
	})
})

describe("budgetFor", () => {
	const TOKEN = "0x2222222222222222222222222222222222222222"
	const order = { id: "3f2b8c1e-9d4a-4f6b-8a7c-5e1d2c3b4a59", size: (1000n * ONE).toString() }

	it("caps the order at its size in the token's own units", () => {
		expect(budgetFor(order, TOKEN, 6)).toEqual({
			budgetId: budgetIdFor(order.id),
			cap: 1_000_000_000n,
			token: TOKEN,
		})
		expect(budgetFor(order, TOKEN, 18).cap).toBe(1000n * ONE)
	})

	it("truncates a size finer than the token, so the cap is never more than was offered", () => {
		// 1000.0000005 of a 6-decimal token.
		expect(budgetFor({ ...order, size: (1000n * ONE + 5n * 10n ** 11n).toString() }, TOKEN, 6).cap).toBe(1_000_000_000n)
	})
})

describe("budgetRoom", () => {
	const TOKEN = "0x2222222222222222222222222222222222222222"
	const order = { id: "3f2b8c1e-9d4a-4f6b-8a7c-5e1d2c3b4a59", size: (1000n * ONE).toString() }

	it("is what the cap has left over the tally, back at 1e18", () => {
		// 1,000 of a 6-decimal token with 250.5 paid out.
		expect(budgetRoom(budgetFor(order, TOKEN, 6), 250_500_000n, 6)).toBe(7495n * 10n ** 17n)
		expect(budgetRoom(budgetFor(order, TOKEN, 18), 250n * ONE + 1n, 18)).toBe(750n * ONE - 1n)
		expect(budgetRoom(budgetFor(order, TOKEN, 6), 0n, 6)).toBe(1000n * ONE)
	})

	it("is zero once the tally has reached the cap, and never negative past it", () => {
		for (const decimals of [6, 18, 24]) {
			const budget = budgetFor(order, TOKEN, decimals)
			expect(budgetRoom(budget, budget.cap, decimals)).toBe(0n)
			expect(budgetRoom(budget, budget.cap + 1n, decimals)).toBe(0n)
			expect(budgetRoom(budget, budget.cap * 2n, decimals)).toBe(0n)
		}
	})

	it("never overstates the room of a token finer than 1e18", () => {
		const budget = budgetFor(order, TOKEN, 24)
		// Tallies that leave a remainder 1e18 cannot express, on either side of a whole unit.
		for (const spent of [1n, 999_999n, 1_000_000n, 1_000_001n, budget.cap - 1n, budget.cap - 1_000_000n]) {
			const left = budget.cap - spent
			const room = budgetRoom(budget, spent, 24)

			expect(toRaw(room, 24)).toBeLessThanOrEqual(left)
			// Under by less than one 1e18 unit.
			expect(left - toRaw(room, 24)).toBeLessThan(1_000_000n)
		}
		expect(budgetRoom(budget, budget.cap - 1n, 24)).toBe(0n)
		expect(budgetRoom(budget, 1_000_000n, 24)).toBe(1000n * ONE - 1n)
	})
})

describe("toScaledUp", () => {
	it("is exact for a token no finer than 1e18", () => {
		expect(toScaledUp(1_000_001n, 6)).toBe(toScaled(1_000_001n, 6))
		expect(toScaledUp(ONE + 1n, 18)).toBe(ONE + 1n)
	})

	it("rounds a finer token up, where toScaled truncates", () => {
		expect(toScaled(101n, 20)).toBe(1n)
		expect(toScaledUp(101n, 20)).toBe(2n)
		expect(toScaledUp(100n, 20)).toBe(1n)
	})
})

describe("settleLeg", () => {
	it("releases the whole input for a bid that covers the ask, and charges its whole offer", () => {
		const leg = { escrowInput: 1000n, requiredOutput: 990n, quotedInput: 1000n, offeredOutput: 995n }
		expect(settleLeg(leg)).toEqual({ released: 1000n, paid: 995n })
	})

	it("rounds a partial's release down and its charge up", () => {
		// 501 of 1,000 at 997 is a credit of 499.497, and 499 releases 500.50: the solver signed
		// a take of 501 for 500 and gets 500 for 500.
		const leg = { escrowInput: 1000n, requiredOutput: 997n, quotedInput: 501n, offeredOutput: 500n }
		expect(settleLeg(leg)).toEqual({ released: 500n, paid: 500n })
	})

	it("answers null for a quote the gateway refuses", () => {
		// Its credit at the order's rate exceeds the offer: RateBelowOrder.
		expect(settleLeg({ escrowInput: 100n, requiredOutput: 100n, quotedInput: 51n, offeredOutput: 50n })).toBeNull()
		// Credits nothing: RateFillTooSmall.
		expect(settleLeg({ escrowInput: 1000n, requiredOutput: 10n, quotedInput: 50n, offeredOutput: 1n })).toBeNull()
		expect(settleLeg({ escrowInput: 100n, requiredOutput: 100n, quotedInput: 0n, offeredOutput: 1n })).toBeNull()
	})

	it("caps a bid at what a partly filled leg still needs, and releases only the escrow that is left", () => {
		// `RateFillMathTest.testRate_CappedQuotePaysLaterSurplus`: with 60 of 100 already credited, a bid
		// for the whole leg is credited 40, releases 400 of the 1,000 and pays its own rate on those.
		const leg = { escrowInput: 1000n, requiredOutput: 100n, quotedInput: 1000n, offeredOutput: 120n }
		expect(settleLeg({ ...leg, previousCredit: 60n })).toEqual({ released: 400n, paid: 48n })
		// Nothing credited is the leg nobody has filled.
		expect(settleLeg({ ...leg, previousCredit: 0n })).toEqual({ released: 1000n, paid: 120n })

		// `testRate_MaximumAmountsCappedCompletion`.
		const max = 2n ** 256n - 1n
		expect(
			settleLeg({ escrowInput: max, requiredOutput: max - 1n, previousCredit: max - 2n, quotedInput: max, offeredOutput: max }),
		).toEqual({ released: 2n, paid: 2n })
	})

	it("releases what earlier fills left of the escrow, whatever their releases rounded away", () => {
		// 499 of 997 credited released 500 of the 1,000 (500.50, rounded down).
		const leg = { escrowInput: 1000n, requiredOutput: 997n, previousCredit: 499n }
		// The fill that completes the leg is credited the other 498 and gets the other 500.
		expect(settleLeg({ ...leg, quotedInput: 1000n, offeredOutput: 1000n })).toEqual({ released: 500n, paid: 500n })
		// A partial takes the credit to 798, which has released 800 (800.40) in all.
		expect(settleLeg({ ...leg, quotedInput: 300n, offeredOutput: 300n })).toEqual({ released: 300n, paid: 300n })
	})

	it("answers null for a leg with nothing left to fill", () => {
		const leg = { escrowInput: 1000n, requiredOutput: 100n, quotedInput: 1000n, offeredOutput: 120n }
		expect(settleLeg({ ...leg, previousCredit: 100n })).toBeNull()
		expect(settleLeg({ ...leg, previousCredit: 101n })).toBeNull()
	})
})
