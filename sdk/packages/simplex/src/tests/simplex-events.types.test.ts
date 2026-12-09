import { describe, expectTypeOf, it } from "vitest"
import type { Simplex } from "@/simplex"

/**
 * Compile-time only: `tsc` checks these, and the `@ts-expect-error` lines fail the type-check if
 * the line below them ever compiles. The function is never called.
 */
function subscribe(simplex: Simplex) {
	simplex.on("escrow:redeemed", (payload) => {
		expectTypeOf(payload.commitment).toEqualTypeOf<`0x${string}`>()
		expectTypeOf(payload.tokens[0].amount).toEqualTypeOf<bigint>()
	})
	simplex.once("limit-order:resized", ({ order, delivered }) => {
		expectTypeOf(order.id).toEqualTypeOf<string>()
		expectTypeOf(delivered).toEqualTypeOf<string>()
	})
	// @ts-expect-error a misspelled event name
	simplex.on("escrow:redeem", () => {})
	// @ts-expect-error a field the payload does not have
	simplex.on("order:skipped", ({ orderId, profitUsd }) => [orderId, profitUsd])
	// @ts-expect-error a payload that does not match the event
	simplex.emit("limit-order:filled", { orderId: "1" })
}

describe("Simplex events", () => {
	it("are typed by name (checked by tsc)", () => {
		expectTypeOf(subscribe).toBeFunction()
	})
})
