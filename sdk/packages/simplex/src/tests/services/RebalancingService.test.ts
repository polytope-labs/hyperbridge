import { describe, expect, it, vi } from "vitest"
import { RebalancingService, type PlannedTransfer } from "@/services/RebalancingService"

function deferred<T>() {
	let resolve!: (value: T) => void
	let reject!: (error: unknown) => void
	const promise = new Promise<T>((res, rej) => {
		resolve = res
		reject = rej
	})
	return { promise, resolve, reject }
}

const flush = () => new Promise((resolve) => setImmediate(resolve))

/**
 * The service without its constructor, which builds live rebalancers from a signer and
 * config. Only `rebalance` (stubbed) and the logger are reached by the code under test.
 */
function makeService(rebalance: ReturnType<typeof vi.fn>): RebalancingService {
	const service = Object.create(RebalancingService.prototype) as RebalancingService
	const logger = { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
	Object.assign(service, { logger, rebalance })
	return service
}

const leg = (sourceChain: string, destChain: string, amount: string, coin: "USDC" | "USDT" = "USDC"): PlannedTransfer => ({
	sourceChain,
	destChain,
	coin,
	amount,
})

/** A `rebalance` stub whose calls stay pending until the case resolves them, by amount. */
function pendingRebalance() {
	const pending = new Map<string, ReturnType<typeof deferred<unknown>>>()
	const rebalance = vi.fn(({ amount }: { amount: string }) => {
		const d = deferred<unknown>()
		pending.set(amount, d)
		return d.promise
	})
	const started = () => rebalance.mock.calls.map(([o]) => o.amount)
	return { pending, rebalance, started }
}

describe("executePortfolioRebalancing", () => {
	it("runs legs from one source chain one after another and other sources in parallel", async () => {
		const { pending, rebalance, started } = pendingRebalance()
		const service = makeService(rebalance)
		// Two CCTP legs out of Base, and a Binance leg out of BSC that sends only from BSC.
		const transfers = [
			leg("EVM-8453", "EVM-1", "1"),
			leg("EVM-8453", "EVM-42161", "2"),
			leg("EVM-56", "EVM-137", "3"),
		]

		const run = service.executePortfolioRebalancing(transfers)
		await flush()
		// The second Base leg waits for the first; the BSC leg does not.
		expect(started()).toEqual(["1", "3"])

		pending.get("3")!.resolve({ id: 3 })
		await flush()
		expect(rebalance).toHaveBeenCalledTimes(2)

		pending.get("1")!.resolve({ id: 1 })
		await flush()
		expect(started()).toEqual(["1", "3", "2"])

		pending.get("2")!.resolve({ id: 2 })
		const result = await run
		expect(result.success).toBe(true)
		expect(result.executedTransfers.map((t) => t.transfer)).toEqual(transfers)
		expect(result.executedTransfers.map((t) => t.result)).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }])
	})

	it("runs CCTP legs into one destination one after another, since each mints there from our EOA", async () => {
		const { pending, rebalance, started } = pendingRebalance()
		const service = makeService(rebalance)
		const transfers = [
			leg("EVM-8453", "EVM-1", "1"),
			leg("EVM-42161", "EVM-1", "2"),
			// USDT0 is delivered by LayerZero: it sends nothing from us on Ethereum.
			leg("EVM-137", "EVM-1", "3", "USDT"),
		]

		const run = service.executePortfolioRebalancing(transfers)
		await flush()
		expect(started()).toEqual(["1", "3"])

		pending.get("1")!.resolve({ id: 1 })
		await flush()
		expect(started()).toEqual(["1", "3", "2"])

		pending.get("2")!.resolve({ id: 2 })
		pending.get("3")!.resolve({ id: 3 })
		expect((await run).success).toBe(true)
	})

	it("runs opposite CCTP legs between two chains one after another", async () => {
		const { pending, rebalance, started } = pendingRebalance()
		const service = makeService(rebalance)

		const run = service.executePortfolioRebalancing([leg("EVM-8453", "EVM-1", "1"), leg("EVM-1", "EVM-8453", "2")])
		await flush()
		expect(started()).toEqual(["1"])

		pending.get("1")!.resolve({ id: 1 })
		await flush()
		expect(started()).toEqual(["1", "2"])
		pending.get("2")!.resolve({ id: 2 })
		expect((await run).success).toBe(true)
	})

	it("still runs a later same-source leg after an earlier one fails, and reports the failure", async () => {
		const rebalance = vi.fn(async ({ amount }: { amount: string }) => {
			if (amount === "1") throw new Error("bridge down")
			return { ok: amount }
		})
		const service = makeService(rebalance)
		const transfers = [leg("EVM-8453", "EVM-1", "1"), leg("EVM-8453", "EVM-42161", "2")]

		const result = await service.executePortfolioRebalancing(transfers)
		expect(rebalance).toHaveBeenCalledTimes(2)
		expect(result.success).toBe(false)
		expect(result.errors).toHaveLength(1)
		expect(result.errors![0]).toMatch(/EVM-8453 -> EVM-1 .*bridge down/)
		expect(result.executedTransfers).toEqual([{ transfer: transfers[1], result: { ok: "2" } }])
	})
})

const USDC = "0x1111111111111111111111111111111111111111"
const VAULT = "0x9999999999999999999999999999999999999999"
const PAYMASTER = "0x8888888888888888888888888888888888888888"
const usdc = (whole: number) => BigInt(Math.round(whole * 1e6))

/** The service over USDC balances per chain id, with a 50% trigger. */
function balancedService(
	wallet: Record<number, number>,
	vaults: Record<number, { position: number; reserve?: number }> | Error = {},
	base = 10_000,
	paymaster = false,
) {
	const chainIds = Object.keys(wallet).map(Number)
	const service = makeService(vi.fn())
	Object.assign(service, {
		walletAddress: "0x3333333333333333333333333333333333333333",
		configService: {
			getRebalancingConfig: () => ({ triggerPercentage: 0.5 }),
			getConfiguredChainIds: () => chainIds,
			getBaseBalance: (_chainId: number, asset: string) => (asset === "USDC" ? base : undefined),
			getUsdcAsset: () => USDC,
			getUsdcDecimals: () => 6,
			getUsdtAsset: () => "0x",
			getUsdtDecimals: () => 6,
			getSimplexPaymasterAddress: () => (paymaster ? PAYMASTER : undefined),
		},
		chainClientManager: {
			getPublicClient: (chain: string) => ({
				readContract: async ({ functionName }: { functionName: string }) =>
					functionName === "decimals" ? 6 : usdc(wallet[Number(chain.slice(4))]),
			}),
		},
		vaultBalances: {
			getBalanceSnapshot: async (chain: string) => {
				if (vaults instanceof Error) throw vaults
				const held = vaults[Number(chain.slice(4))]
				if (!held) return []
				const position = {
					chain,
					vault: VAULT,
					asset: USDC,
					symbol: "USDC",
					decimals: 6,
					positionAssets: usdc(held.position),
					availableAssets: usdc(held.position),
					walletReserve: usdc(held.reserve ?? 0),
					acceptsDeposits: true,
				}
				// Another token's vault on the same chain, which must not count.
				return [position, { ...position, asset: VAULT, positionAssets: usdc(1_000_000) }]
			},
		},
	})
	return service
}

describe("balances held in vaults", () => {
	it("does not read a chain whose float was swept into a vault as short", async () => {
		const service = balancedService({ 1: 3_000 }, { 1: { position: 7_000, reserve: 3_000 } })
		expect(await service.checkRebalanceTriggers()).toEqual({ triggered: false, triggeredChains: [] })
	})

	it("still triggers when the wallet and the vault together are short, by what both lack", async () => {
		const service = balancedService({ 1: 1_000 }, { 1: { position: 2_000 } })
		expect(await service.checkRebalanceTriggers()).toEqual({
			triggered: true,
			triggeredChains: [{ chain: "EVM-1", asset: "USDC", deficit: 7_000 }],
		})
	})

	it("triggers nothing on a chain whose vaults cannot be read", async () => {
		const service = balancedService({ 1: 0 }, new Error("rpc down"))
		expect((await service.checkRebalanceTriggers()).triggered).toBe(false)
	})

	it("sends only what the wallet holds above the vault's minBalance", async () => {
		// Base holds 14,000 over its base, but only 5,000.009 of it can leave the wallet.
		const service = balancedService({ 1: 4_000, 8453: 8_000.009 }, { 8453: { position: 16_000, reserve: 3_000 } })
		const short = (deficit: number) => [{ chain: "EVM-1", asset: "USDC" as const, deficit }]

		await expect(service.planPortfolioRebalancing(short(6_000))).rejects.toThrow(/Insufficient wallet surplus/)
		expect(await service.planPortfolioRebalancing(short(5_000))).toEqual([leg("EVM-8453", "EVM-1", "5000.00")])
	})

	it("keeps the paymaster gas reserve even with no vault configured", async () => {
		// Base holds 19 over its $1 base, but $5 of the wallet stays for the paymaster's gas pull.
		const service = balancedService({ 1: 0, 8453: 20 }, {}, 1, true)
		const short = (deficit: number) => [{ chain: "EVM-1", asset: "USDC" as const, deficit }]

		await expect(service.planPortfolioRebalancing(short(19))).rejects.toThrow(/Insufficient wallet surplus/)
		expect(await service.planPortfolioRebalancing(short(15))).toEqual([leg("EVM-8453", "EVM-1", "15.00")])
	})
})

describe("planned amounts", () => {
	it("rounds each leg down to the cent, so what a wallet sends never adds up to more than it can", async () => {
		// Each source can send 10.00: Optimism by what it holds over its base, Base by what its wallet has.
		const service = balancedService({ 1: 0, 10: 110, 8453: 10, 42161: 0 }, { 8453: { position: 200 } }, 100)
		const transfers = await service.planPortfolioRebalancing([
			{ chain: "EVM-1", asset: "USDC", deficit: 7.125 },
			{ chain: "EVM-42161", asset: "USDC", deficit: 5 },
		])
		expect(transfers).toEqual([
			leg("EVM-10", "EVM-1", "7.12"),
			leg("EVM-10", "EVM-42161", "2.88"),
			leg("EVM-8453", "EVM-42161", "2.12"),
		])
	})

	it("plans no leg for less than a cent, and does not fail over the cents rounding drops", async () => {
		const service = balancedService({ 1: 0, 10: 101.005, 8453: 101.005 }, {}, 100)
		const short = (deficit: number) => [{ chain: "EVM-1", asset: "USDC" as const, deficit }]
		expect(await service.planPortfolioRebalancing(short(0.004))).toEqual([])
		expect(await service.planPortfolioRebalancing(short(1.004))).toEqual([leg("EVM-10", "EVM-1", "1.00")])
		expect(await service.planPortfolioRebalancing(short(2.005))).toEqual([
			leg("EVM-10", "EVM-1", "1.00"),
			leg("EVM-8453", "EVM-1", "1.00"),
		])
	})

	it("plans no leg for less than a dollar, and does not fail over what that leaves short", async () => {
		const short = (chain: string, deficit: number) => ({ chain, asset: "USDC" as const, deficit })
		const service = balancedService({ 1: 0, 10: 110, 8453: 105, 42161: 0 }, {}, 100)
		// A second leg would carry a cent.
		expect(await service.planPortfolioRebalancing([short("EVM-1", 10.01)])).toEqual([
			leg("EVM-10", "EVM-1", "10.00"),
		])
		// The first deficit leaves Optimism 0.50 to send, so Base covers the second on its own.
		expect(await service.planPortfolioRebalancing([short("EVM-1", 9.5), short("EVM-42161", 3)])).toEqual([
			leg("EVM-10", "EVM-1", "9.50"),
			leg("EVM-8453", "EVM-42161", "3.00"),
		])

		// Enough between them, and neither has a dollar to send.
		const change = balancedService({ 1: 0, 10: 100.6, 8453: 100.6 }, {}, 100)
		expect(await change.planPortfolioRebalancing([short("EVM-1", 1.1)])).toEqual([])
	})
})

describe("recipientAddress", () => {
	const recipientAddress = "0x4444444444444444444444444444444444444444" as const

	it.each([
		["USDC", "Cctp", "cctp"],
		["USDT", "Usdt0", "usdt0"],
	] as const)("reaches the %s route when sending and when estimating", async (coin, name, method) => {
		const service = Object.create(RebalancingService.prototype) as RebalancingService
		const send = vi.fn(async () => ({}))
		const estimate = vi.fn(async () => ({}))
		Object.assign(service, {
			logger: { info: vi.fn() },
			[`send${name}`]: send,
			[`estimate${name}`]: estimate,
		})
		const route = { amount: "10", source: "EVM-8453", destination: "EVM-1", recipientAddress }

		await service.rebalance({ ...route, coin })
		expect(send).toHaveBeenCalledWith(route)
		expect((await service.estimate({ ...route, coin })).method).toBe(method)
		expect(estimate).toHaveBeenCalledWith(route)
	})
})
