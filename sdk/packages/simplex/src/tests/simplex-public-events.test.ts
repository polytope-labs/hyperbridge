import { EventEmitter } from "node:events"
import { describe, expect, it, vi } from "vitest"
import type { HexString, Order } from "@hyperbridge/sdk"
import type { FillerRuntime } from "@/core/boot"
import { LoggerContext } from "@/services/Logger"
import { PUBLIC_EVENTS, Simplex } from "@/simplex"
import { stubOrderScanner } from "./helpers/stub-scanner"

/**
 * The filler's internal events are untyped, so these pin each public payload against an internal one
 * shaped exactly as the filler, the event monitor and the escrow poller emit it.
 */
const COMMITMENT = `0x${"0c".repeat(32)}` as HexString
const TX = `0x${"0a".repeat(32)}` as HexString
const legs = [{ token: `0x${"55".repeat(32)}` as HexString, amount: 5n }]
const publish = (internal: string, payload: unknown) => PUBLIC_EVENTS[internal](payload)

describe("public order events", () => {
	it("name every order by its commitment and every hash txHash", () => {
		const order = { id: COMMITMENT } as Order
		expect(publish("newOrder", { order, transactionHash: TX, blockHash: "0xb", graffiti: "0x" })).toEqual([
			"order:detected",
			{ commitment: COMMITMENT, order, txHash: TX, blockHash: "0xb" },
		])
		expect(publish("orderSkipped", { orderId: COMMITMENT, reason: "watch-only" })).toEqual([
			"order:skipped",
			{ commitment: COMMITMENT, reason: "watch-only" },
		])
		expect(publish("orderTiming", { orderId: COMMITMENT, phase: "execution", durationSec: 2 })).toEqual([
			"order:timing",
			{ commitment: COMMITMENT, phase: "execution", durationSec: 2 },
		])
	})

	it("drop what a host cannot use from a bid", () => {
		const bid = { orderId: COMMITMENT, success: true, txHash: TX, strategy: "fx", commitment: COMMITMENT }
		expect(publish("orderExecuted", { ...bid, volumeUsd: 1.75, profitUsd: 0.01 })).toEqual([
			"order:bid",
			{ commitment: COMMITMENT, success: true, error: undefined, volumeUsd: 1.75, profitUsd: 0.01 },
		])
	})

	it("carry a fill's amounts and whether it completed the order", () => {
		const fill = {
			commitment: COMMITMENT,
			filler: "0xF",
			chainId: 56,
			outputs: legs,
			inputs: legs,
			transactionHash: TX,
			logIndex: 3,
			blockNumber: 100n,
			complete: false,
		}
		expect(publish("orderFilledOnChain", fill)).toEqual([
			"order:filled",
			{ commitment: COMMITMENT, chainId: 56, txHash: TX, outputs: legs, inputs: legs, complete: false },
		])
	})

	it("report a redeemed escrow as the inputs released", () => {
		expect(publish("escrowReleased", { commitment: COMMITMENT, chainId: 1, tokens: legs, txHash: TX })).toEqual([
			"order:redeemed",
			{ commitment: COMMITMENT, chainId: 1, txHash: TX, inputs: legs },
		])
	})

	it("report a lost order with the solver that won it", () => {
		const lost = { commitment: COMMITMENT, chainId: 56, filler: "0xRival", txHash: TX }
		expect(publish("orderLost", lost)).toEqual(["order:lost", lost])
	})
})

describe("escrow redemption reads", () => {
	it("start with the first order:redeemed listener, so the catch-up poll has someone to tell", () => {
		const escrowRedemptions = { start: vi.fn() }
		const runtime = {
			loggers: new LoggerContext({}),
			intentFiller: { monitor: new EventEmitter() },
			activity: new EventEmitter(),
			orderScanner: stubOrderScanner(),
			escrowRedemptions,
		} as unknown as FillerRuntime
		const simplex = new (Simplex as any)(runtime, {}) as Simplex

		simplex.on("order:bid", () => {})
		expect(escrowRedemptions.start).not.toHaveBeenCalled()
		// addListener is how rxjs fromEvent subscribes to a Node emitter; it bypasses the typed `on`.
		simplex.addListener("order:redeemed", () => {})
		expect(escrowRedemptions.start).toHaveBeenCalledOnce()
	})
})
