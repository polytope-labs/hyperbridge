import { EventEmitter } from "node:events"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { HexString, Order } from "@hyperbridge/sdk"
import type { FillerRuntime } from "@/core/boot"
import { MemoryDataStore } from "@/data/memory"
import { LoggerContext } from "@/services/Logger"
import { PUBLIC_EVENTS, Simplex } from "@/simplex"
import { stubOrderScanner } from "./helpers/stub-scanner"

/**
 * The filler's internal events are untyped, so these pin each public payload against an internal one
 * shaped exactly as the filler and the event monitor emit it.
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

	it("report a lost order with the solver that won it", () => {
		const lost = { commitment: COMMITMENT, chainId: 56, filler: "0xRival", txHash: TX }
		expect(publish("orderLost", lost)).toEqual(["order:lost", lost])
	})
})

describe("order:redeemed", () => {
	afterEach(() => vi.restoreAllMocks())

	const SOLVER = "0x21426D68a9E5Df153FE75cE0fEd20173EBcb80eF"

	/** A Simplex over a hand-built runtime, and an indexer that serves `releases` to every read. */
	function build(releases: { id: string; timestamp: string }[], signerless = false) {
		const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
			const { timestamp, ids } = JSON.parse(String(init?.body)).variables
			const nodes = releases
				.filter((r) => BigInt(r.timestamp) >= BigInt(timestamp) && !ids.includes(r.id))
				.map((r) => ({
					...r,
					chain: "56",
					transactionHash: TX,
					order: { commitment: COMMITMENT },
					tokens: { nodes: [{ token: legs[0].token, amount: "5" }] },
				}))
			return new Response(JSON.stringify({ data: { iOrderV3EscrowReleases: { nodes } } }))
		})
		const data = new MemoryDataStore()
		const runtime = {
			loggers: new LoggerContext({}),
			intentFiller: { monitor: new EventEmitter() },
			activity: new EventEmitter(),
			orderScanner: stubOrderScanner(),
			indexerUrl: "https://indexer.test/",
			fillerAddress: SOLVER,
			resolvedChains: [{ chainId: 56 }],
			data,
			signerless,
			shutdown: async () => {},
		} as unknown as FillerRuntime
		const simplex = new (Simplex as any)(runtime, {}) as Simplex
		return { simplex, fetch, data }
	}

	it("starts reading with the first listener, however it is added, and carries each release's id", async () => {
		const { simplex, fetch } = build([{ id: `${TX}.7`, timestamp: "4000000000" }])
		simplex.on("order:bid", () => {})
		expect(fetch).not.toHaveBeenCalled()

		const redeemed: unknown[] = []
		// addListener is how rxjs fromEvent subscribes to a Node emitter; it bypasses the typed `on`.
		simplex.addListener("order:redeemed", (event) => redeemed.push(event))
		await vi.waitFor(() => expect(redeemed).toHaveLength(1))
		expect(redeemed[0]).toEqual({
			commitment: COMMITMENT,
			chainId: 56,
			txHash: TX,
			inputs: legs,
			releaseId: `${TX}.7`,
		})
		await simplex.stop()
	})

	it("keeps a release nobody received unread, so a listener added later still gets it", async () => {
		const { simplex, fetch } = build([{ id: `${TX}.1`, timestamp: "4000000000" }])
		const listener = () => {}
		simplex.on("order:redeemed", listener)
		simplex.off("order:redeemed", listener)
		const poller = (simplex as any).escrowRedemptions
		await vi.waitFor(() => expect(fetch).toHaveBeenCalled())
		await vi.waitFor(() => expect(poller.polling).toBe(false))

		const redeemed: unknown[] = []
		simplex.on("order:redeemed", (event) => redeemed.push(event))
		await poller.poll()
		expect(redeemed).toEqual([expect.objectContaining({ releaseId: `${TX}.1` })])
		await simplex.stop()
	})

	it("reads nothing for a solver without a signer, or once stopped", async () => {
		const signerless = build([], true)
		signerless.simplex.on("order:redeemed", () => {})
		const stopped = build([])
		await stopped.simplex.stop()
		;(stopped.simplex as any).startEscrowRedemptions()
		expect(signerless.fetch).not.toHaveBeenCalled()
		expect((stopped.simplex as any).escrowRedemptions).toBeUndefined()
	})
})
