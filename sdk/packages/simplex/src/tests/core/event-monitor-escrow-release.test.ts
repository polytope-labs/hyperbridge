import { describe, expect, it } from "vitest"
import type { HexString } from "@hyperbridge/sdk"
import { EventMonitor } from "@/core/event-monitor"
import type { ScannedEscrowRelease } from "@/scanner/types"
import { stubOrderScanner } from "../helpers/stub-scanner"

/**
 * A cross-chain fill is settled when the source gateway releases its escrow to the solver.
 * The monitor forwards releases to this solver only, once per log.
 */

const OURS = "0xAAAA00000000000000000000000000000000AAAA" as HexString
const RIVAL = "0xBBBB00000000000000000000000000000000BBBB" as HexString
const COMMITMENT = `0x${"01".repeat(32)}` as HexString

function release(overrides: Partial<ScannedEscrowRelease> = {}): ScannedEscrowRelease {
	return {
		commitment: COMMITMENT,
		solver: OURS.toLowerCase(),
		tokens: [{ token: `0x${"00".repeat(12)}${"cc".repeat(20)}` as HexString, amount: 2_596_860_920n }],
		chainId: 1,
		blockNumber: 100n,
		blockHash: "0xb",
		logIndex: 3,
		transactionHash: "0xt",
		...overrides,
	}
}

async function listen() {
	const scanner = stubOrderScanner([1])
	const monitor = new EventMonitor([{ chainId: 1 } as never], { loggers: undefined } as never, OURS, scanner)
	const seen: unknown[] = []
	monitor.on("escrowReleased", (event) => seen.push(event))
	await monitor.startListening()
	return { scanner, seen }
}

describe("escrow releases", () => {
	it("forwards a release to this solver, whatever the address casing", async () => {
		const { scanner, seen } = await listen()
		scanner.emit.onEscrowReleased?.(release())
		expect(seen).toEqual([{ commitment: COMMITMENT, chainId: 1, tokens: release().tokens, txHash: "0xt" }])
	})

	it("ignores a release to another solver and one on a chain this filler does not run", async () => {
		const { scanner, seen } = await listen()
		scanner.emit.onEscrowReleased?.(release({ solver: RIVAL }))
		scanner.emit.onEscrowReleased?.(release({ chainId: 8453 }))
		expect(seen).toHaveLength(0)
	})

	it("forwards a replayed log once, and a second withdrawal on the same order again", async () => {
		const { scanner, seen } = await listen()
		scanner.emit.onEscrowReleased?.(release())
		scanner.emit.onEscrowReleased?.(release())
		scanner.emit.onEscrowReleased?.(release({ transactionHash: "0xt2", logIndex: 0 }))
		expect(seen).toHaveLength(2)
	})
})
