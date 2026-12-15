import { afterEach, describe, expect, it, vi } from "vitest"
import { MemoryDataStore } from "@/data/memory"
import { EscrowRedemptionPoller } from "@/data/escrow-redemptions"

const SOLVER = "0x21426D68a9E5Df153FE75cE0fEd20173EBcb80eF"
const NOW = "1796800000"
const logger = { trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() }

function release(id: string, timestamp: string, chain = "56") {
	return {
		id,
		chain,
		timestamp,
		transactionHash: `0x${id.padStart(64, "0")}`,
		order: { commitment: `0x${id.padStart(64, "c")}` },
		tokens: { nodes: [{ token: `0x${"55".repeat(32)}`, amount: "829585000000000000000" }] },
	}
}

type Release = ReturnType<typeof release>
type Read = { chain: string; timestamp: string; ids: string[] }

/**
 * Stands in for the indexer: holds every release, and answers each request as the real filter does,
 * the solver's releases on that chain at or after `timestamp` whose id is not in `ids`, in
 * `(timestamp, id)` order, a page at a time.
 */
function indexer(...releases: Release[]) {
	const reads: Read[] = []
	vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
		const { chain, timestamp, ids, first } = JSON.parse(String(init?.body)).variables
		reads.push({ chain, timestamp, ids })
		const nodes = releases
			.filter((r) => r.chain === chain)
			.filter((r) => BigInt(r.timestamp) >= BigInt(timestamp) && !ids.includes(r.id))
			.sort((a, b) => Number(BigInt(a.timestamp) - BigInt(b.timestamp)) || (a.id < b.id ? -1 : 1))
			.slice(0, first)
		return new Response(JSON.stringify({ data: { iOrderV3EscrowReleases: { nodes } } }))
	})
	return { reads, add: (...more: Release[]) => releases.push(...more) }
}

function poller(store = new MemoryDataStore(), chains = [56], listening = () => true) {
	const redeemed: { commitment: string; chainId: number; releaseId: string }[] = []
	const instance = new EscrowRedemptionPoller({
		indexerUrl: "https://indexer.test/",
		solver: SOLVER,
		chains: () => chains,
		state: store.state,
		logger,
		deliver: (redemption) => listening() && redeemed.push(redemption) > 0,
		now: () => Number(NOW) * 1000,
	})
	return { instance, redeemed, store }
}

const commitment = (id: string) => `0x${id.padStart(64, "c")}`
const KEY = `${SOLVER.toLowerCase()}:56`

describe("EscrowRedemptionPoller", () => {
	afterEach(() => vi.restoreAllMocks())

	it("starts each chain at the current time on a first start, and keeps that cursor", async () => {
		const { reads } = indexer(release("1", "1796799999"))
		const { instance, redeemed, store } = poller()
		await instance.poll()
		expect(reads).toEqual([{ chain: "56", timestamp: NOW, ids: [] }])
		expect(redeemed).toEqual([])
		expect((await store.state.get()).escrowRedemptionCursors).toEqual({ [KEY]: { timestamp: NOW, ids: [] } })
	})

	it("reports every release with its tokens, and moves the cursor to the newest second", async () => {
		indexer(release("1", "1796800005"), release("2", "1796800009"))
		const { instance, redeemed, store } = poller()
		await instance.poll()
		const tokens = [{ token: `0x${"55".repeat(32)}`, amount: 829585000000000000000n }]
		expect(redeemed).toEqual([
			{ commitment: commitment("1"), chainId: 56, tokens, txHash: `0x${"1".padStart(64, "0")}`, releaseId: "1" },
			{ commitment: commitment("2"), chainId: 56, tokens, txHash: `0x${"2".padStart(64, "0")}`, releaseId: "2" },
		])
		expect((await store.state.get()).escrowRedemptionCursors).toEqual({
			[KEY]: { timestamp: "1796800009", ids: ["2"] },
		})
	})

	it("reports a release indexed later in the same second, whatever its id, and each one once", async () => {
		const source = indexer(release("3", "1796800005"))
		const { instance, redeemed, store } = poller()
		await instance.poll()
		// The next block in the same second, whose release id sorts below the one already reported.
		source.add(release("1", "1796800005"))
		await instance.poll()
		await instance.poll()
		expect(redeemed.map((r) => r.commitment)).toEqual([commitment("3"), commitment("1")])
		expect((await store.state.get()).escrowRedemptionCursors).toEqual({
			[KEY]: { timestamp: "1796800005", ids: ["3", "1"] },
		})
	})

	it("pages through more than a full page of releases in one second", async () => {
		const ids = Array.from({ length: 120 }, (_, i) => `r${String(i).padStart(3, "0")}`)
		indexer(...ids.map((id) => release(id, "1796800005")))
		const { instance, redeemed } = poller()
		await instance.poll()
		expect(redeemed.map((r) => r.commitment)).toEqual(ids.map(commitment))
	})

	it("keeps a cursor per chain, so a chain indexed late still reports an earlier release", async () => {
		const source = indexer(release("1", "1796800010", "56"))
		const { instance, redeemed } = poller(new MemoryDataStore(), [56, 1])
		await instance.poll()
		// Ethereum's release is older than BSC's, but is indexed only now.
		source.add(release("2", "1796800004", "1"))
		await instance.poll()
		expect(redeemed.map((r) => [r.commitment, r.chainId])).toEqual([
			[commitment("1"), 56],
			[commitment("2"), 1],
		])
	})

	it("resumes from the saved cursors after a restart, so a release while it was down is reported", async () => {
		const store = new MemoryDataStore()
		await store.state.set({ escrowRedemptionCursors: { [KEY]: { timestamp: "1796700000", ids: [] } } })
		const { reads } = indexer(release("4", "1796750000"))
		const { instance, redeemed } = poller(store)
		await instance.poll()
		expect(reads[0]).toEqual({ chain: "56", timestamp: "1796700000", ids: [] })
		expect(redeemed).toHaveLength(1)
	})

	it("keeps the cursor when the indexer fails, and logs at trace", async () => {
		vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("", { status: 502 }))
		const { instance, redeemed, store } = poller()
		await instance.poll()
		expect(redeemed).toHaveLength(0)
		expect((await store.state.get()).escrowRedemptionCursors).toEqual({ [KEY]: { timestamp: NOW, ids: [] } })
		expect(logger.trace).toHaveBeenCalledWith(expect.anything(), expect.stringContaining("trying again next poll"))
	})

	it("leaves the cursor before a release nobody received, and delivers it once someone listens", async () => {
		indexer(release("1", "1796800005"), release("2", "1796800009"))
		let listening = false
		const { instance, redeemed, store } = poller(new MemoryDataStore(), [56], () => listening)
		await instance.poll()
		expect(redeemed).toEqual([])
		expect((await store.state.get()).escrowRedemptionCursors).toEqual({ [KEY]: { timestamp: NOW, ids: [] } })
		listening = true
		await instance.poll()
		expect(redeemed.map((r) => r.releaseId)).toEqual(["1", "2"])
	})

	it("keeps each solver's cursors apart in a shared store", async () => {
		const store = new MemoryDataStore()
		await store.state.set({ escrowRedemptionCursors: { [`0xother:56`]: { timestamp: "1796900000", ids: [] } } })
		const { reads } = indexer()
		const { instance } = poller(store)
		await instance.poll()
		expect(reads[0].timestamp).toBe(NOW)
		expect((await store.state.get()).escrowRedemptionCursors).toEqual({
			"0xother:56": { timestamp: "1796900000", ids: [] },
			[KEY]: { timestamp: NOW, ids: [] },
		})
	})

	it("does not start again once stopped, so a late listener cannot leave a timer running", () => {
		vi.useFakeTimers()
		try {
			indexer()
			const { instance } = poller()
			instance.stop()
			instance.start()
			expect(vi.getTimerCount()).toBe(0)
		} finally {
			vi.useRealTimers()
		}
	})
})
