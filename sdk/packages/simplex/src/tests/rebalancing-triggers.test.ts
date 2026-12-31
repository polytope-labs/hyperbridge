import { describe, expect, it, vi } from "vitest"
import { RebalancingService } from "@/services/RebalancingService"

const flush = () => new Promise((resolve) => setImmediate(resolve))

/**
 * The service without its constructor, which builds live rebalancers from a signer and
 * config. A trigger check reaches only the config, the chain client and the logger: one
 * chain with a USDC base balance of 1000 that triggers at half of it.
 */
function makeService(balanceOf: () => Promise<bigint>): RebalancingService {
	const service = Object.create(RebalancingService.prototype) as RebalancingService
	const readContract = ({ functionName }: { functionName: string }) =>
		functionName === "decimals" ? Promise.resolve(6) : balanceOf()
	Object.assign(service, {
		logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
		walletAddress: "0x1111111111111111111111111111111111111111",
		configService: {
			getRebalancingConfig: () => ({ triggerPercentage: 0.5, baseBalances: { USDC: { "8453": "1000" } } }),
			getConfiguredChainIds: () => [8453],
			getBaseBalance: (_chainId: number, asset: string) => (asset === "USDC" ? 1000 : undefined),
			getUsdcAsset: () => "0xaaaa000000000000000000000000000000000001",
			// No paymaster, so no gas reserve is held back.
			getSimplexPaymasterAddress: () => undefined,
		},
		chainClientManager: { getPublicClient: () => ({ readContract }) },
	})
	return service
}

describe("checkRebalanceTriggers", () => {
	it("runs one check at a time and queues a single fresh check for everyone who asks meanwhile", async () => {
		// The balance read is answered by hand, so a check stays in flight for as long as the case needs.
		const answers: Array<(units: bigint) => void> = []
		const service = makeService(() => new Promise<bigint>((resolve) => answers.push(resolve)))

		const first = service.checkRebalanceTriggers()
		await vi.waitFor(() => expect(answers).toHaveLength(1))
		// Two callers arrive while that check is running. They share one check, and it has not started.
		const later = [service.checkRebalanceTriggers(), service.checkRebalanceTriggers()]
		expect(later[1]).toBe(later[0])
		await flush()
		expect(answers).toHaveLength(1)

		// 900 of the 1000 base is still above the trigger.
		answers[0](900_000_000n)
		expect(await first).toEqual({ triggered: false, triggeredChains: [] })

		// The queued check reads the balance again, and it has fallen to 400 since.
		await vi.waitFor(() => expect(answers).toHaveLength(2))
		answers[1](400_000_000n)
		const triggered = { triggered: true, triggeredChains: [{ chain: "EVM-8453", asset: "USDC", deficit: 600 }] }
		expect(await Promise.all(later)).toEqual([triggered, triggered])

		// Nothing stays queued: the next caller starts a check of its own.
		const next = service.checkRebalanceTriggers()
		await vi.waitFor(() => expect(answers).toHaveLength(3))
		answers[2](1_000_000_000n)
		expect(await next).toEqual({ triggered: false, triggeredChains: [] })
	})
})
