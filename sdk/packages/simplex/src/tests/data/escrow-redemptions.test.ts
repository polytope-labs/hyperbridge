import { afterEach, describe, expect, it, vi } from "vitest"
import { MemoryDataStore } from "@/data/memory"
import { EscrowRedemptionPoller } from "@/data/escrow-redemptions"

const SOLVER = "0x21426D68a9E5Df153FE75cE0fEd20173EBcb80eF"
const logger = { trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() }

function release(id: string, timestamp: string) {
	return {
		id,
		chain: "56",
		timestamp,
		transactionHash: `0x${id.padStart(64, "0")}`,
		order: { commitment: `0x${id.padStart(64, "c")}` },
		tokens: { nodes: [{ token: `0x${"55".repeat(32)}`, amount: "829585000000000000000" }] },
	}
}

/** Answers each indexer request with the next page, and records the cursor each one read from. */
function indexer(...pages: ReturnType<typeof release>[][]) {
	const reads: string[] = []
	vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
		reads.push(JSON.parse(String(init?.body)).variables.after)
		return new Response(JSON.stringify({ data: { iOrderV3EscrowReleases: { nodes: pages.shift() ?? [] } } }))
	})
	return reads
}

function poller(store = new MemoryDataStore()) {
	const redeemed: unknown[] = []
	const instance = new EscrowRedemptionPoller({
		indexerUrl: "https://indexer.test/",
		solver: SOLVER,
		state: store.state,
		logger,
		onRedeemed: (redemption) => redeemed.push(redemption),
		now: () => 1_796_800_000_000,
	})
	return { instance, redeemed, store }
}

describe("EscrowRedemptionPoller", () => {
	afterEach(() => vi.restoreAllMocks())

	it("starts at the current time on a first start, and keeps that cursor", async () => {
		const reads = indexer([])
		const { instance, store } = poller()
		await instance.poll()
		expect(reads).toEqual(["1796800000"])
		expect((await store.state.get()).escrowRedemptionCursor).toBe("1796800000")
	})

	it("reports every release with its tokens, same-chain or cross-chain, and moves the cursor", async () => {
		indexer([release("1", "1796800005"), release("2", "1796800009")])
		const { instance, redeemed, store } = poller()
		await instance.poll()
		const tokens = [{ token: `0x${"55".repeat(32)}`, amount: 829585000000000000000n }]
		expect(redeemed).toEqual([
			{ commitment: `0x${"1".padStart(64, "c")}`, chainId: 56, tokens, txHash: `0x${"1".padStart(64, "0")}` },
			{ commitment: `0x${"2".padStart(64, "c")}`, chainId: 56, tokens, txHash: `0x${"2".padStart(64, "0")}` },
		])
		expect((await store.state.get()).escrowRedemptionCursor).toBe("1796800009")
	})

	it("does not report a release twice when the inclusive read returns it again", async () => {
		const reads = indexer([release("1", "1796800005")], [release("1", "1796800005"), release("3", "1796800005")])
		const { instance, redeemed } = poller()
		await instance.poll()
		await instance.poll()
		expect(reads).toEqual(["1796800000", "1796800005"])
		expect(redeemed).toHaveLength(2)
	})

	it("resumes from the saved cursor after a restart, so a release while it was down is reported", async () => {
		const store = new MemoryDataStore()
		await store.state.set({ escrowRedemptionCursor: "1796700000" })
		const reads = indexer([release("4", "1796750000")])
		const { instance, redeemed } = poller(store)
		await instance.poll()
		expect(reads).toEqual(["1796700000"])
		expect(redeemed).toHaveLength(1)
	})

	it("keeps the cursor when the indexer fails, and logs at trace", async () => {
		vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("", { status: 502 }))
		const { instance, redeemed, store } = poller()
		await instance.poll()
		expect(redeemed).toHaveLength(0)
		expect((await store.state.get()).escrowRedemptionCursor).toBe("1796800000")
		expect(logger.trace).toHaveBeenCalledWith(expect.anything(), expect.stringContaining("trying again next poll"))
	})
})
