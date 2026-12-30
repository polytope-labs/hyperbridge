import { describe, expect, it, vi } from "vitest"
import type { HexString } from "@hyperbridge/sdk"
import { OrderbookRequestError } from "@/orderbook/client"
import {
	initialOrderNonce,
	LimitOrderValidationError,
	orderStoredBefore,
	type CreateLimitOrderRequest,
} from "@/orderbook/limit-orders"
import type { CancelOrderResult } from "@/orderbook/types"
import type { DelegationService } from "@/services/DelegationService"
import {
	CREATE_REQUEST as REQUEST,
	LIMITS,
	fakeClient,
	limitOrderService as makeService,
	ORDERBOOK_FIXTURES,
	drawDown,
	postedOrder,
	settleFill,
} from "../helpers/limit-orders"

const { ONE, CHAIN } = ORDERBOOK_FIXTURES

describe("LimitOrderService.create", () => {
	it("stores the order and records the orderbook's posting", async () => {
		const { service, store } = makeService(fakeClient([]))
		const { order, result } = await service.create(REQUEST)

		expect(result.kind).toBe("accepted")
		expect(order.status).toBe("open")
		expect(order.commitment).toBe("0xabc")
		// The rate follows from the two amounts: 1,500,000 cNGN for 1,000 USDC.
		// The orderbook shades a posting by the protocol fee, so both are kept.
		expect(order.side).toBe("BID")
		expect(order.price).toBe((1500n * ONE).toString())
		expect(order.bookPrice).toBe((1490n * ONE).toString())
		expect(order.remaining).toBe(order.size)
		expect(await store.get(order.id)).toEqual(order)
	})

	it("finds the book however the symbols are cased, and keeps the book's spelling", async () => {
		// The asset registry upper-cases symbols (CNGN) where the orderbook lists cNGN, so the
		// operator UI asked for a book the lookup could not see.
		const { service } = makeService(fakeClient([]))
		const { order, result } = await service.create({ ...REQUEST, tokenIn: "usdc", tokenOut: "cngn" })

		expect(result.kind).toBe("accepted")
		expect(order.book).toBe("USDC/CNGN")
		expect([order.base, order.quote, order.side]).toEqual(["USDC", "CNGN", "BID"])
		expect(order.price).toBe((1500n * ONE).toString())
	})

	it("keeps a rejected order with the reason on it rather than dropping the request", async () => {
		const client = fakeClient([{ kind: "rejected", code: "UNSUPPORTED_PAIR", message: "no such market" }])
		const { service, store } = makeService(client)
		const { order, result } = await service.create(REQUEST)

		expect(result.kind).toBe("rejected")
		expect(order.status).toBe("rejected")
		expect(order.lastError).toBe("UNSUPPORTED_PAIR: no such market")
		expect(await store.get(order.id)).not.toBeNull()
	})

	it("bumps the nonce and reposts once when the orderbook has seen the op before", async () => {
		const client = fakeClient([{ kind: "rejected", code: "REPLAYED", message: "seen" }])
		const { service } = makeService(client)
		const { order, result } = await service.create(REQUEST)

		expect(result.kind).toBe("accepted")
		expect(client.submitted).toEqual(["0x00", "0x01"])
		expect(order.orderNonce).toBe("1")
		expect(order.status).toBe("open")
	})

	it("starts orders on the same terms at different nonces, so their posted ops differ", async () => {
		// The op is built from the terms and the nonce alone. Every order used to start at 0, and a
		// third order on the terms of two earlier ones found 0 and 1 both REPLAYED and was refused.
		const client = fakeClient([])
		const { service } = makeService(client, undefined, {}, initialOrderNonce)
		const first = await service.create(REQUEST)
		const second = await service.create(REQUEST)

		expect(first.order.orderNonce).not.toBe(second.order.orderNonce)
		expect(new Set(client.submitted).size).toBe(2)
	})

	it("does not retry a rejection a new nonce cannot fix", async () => {
		const client = fakeClient([{ kind: "rejected", code: "BAD_SIGNATURE", message: "bad" }])
		const { service } = makeService(client)
		await service.create(REQUEST)
		expect(client.submitted).toHaveLength(1)
	})

	it("leaves an order the orderbook could not decide open, to be posted again", async () => {
		// A refusal retires the order; a failure must not. One timeout on the way in
		// would otherwise kill an order the operator still wants, with nothing left
		// looking at the row.
		const client = fakeClient([])
		client.submitOrder = async () => {
			throw new OrderbookRequestError("connect ECONNREFUSED")
		}
		const { service, store } = makeService(client)
		const { order, result } = await service.create(REQUEST)

		expect(result).toMatchObject({ kind: "failed", retryable: true })
		expect(order.status).toBe("open")
		expect(order.commitment).toBeNull()
		expect(order.lastError).toMatch(/REQUEST_FAILED/)
		expect((await store.get(order.id))?.status).toBe("open")
	})

	it("retires an order the orderbook actually refused", async () => {
		const client = fakeClient([{ kind: "rejected", code: "BAD_SIGNATURE", message: "bad" }])
		const { service } = makeService(client)
		const { order } = await service.create(REQUEST)
		expect(order.status).toBe("rejected")
	})

	it("leaves an order open while screening has the solver suspended, to be posted again", async () => {
		// A suspension lasts until a screen passes, and the orderbook keeps the solver's orders
		// meanwhile: retiring the order here would lose it for good over a passing state.
		const client = fakeClient([{ kind: "rejected", code: "SOLVER_SUSPENDED", message: "suspended" }])
		const { service, store } = makeService(client)
		const { order, result } = await service.create(REQUEST)

		expect(result).toMatchObject({ kind: "rejected", code: "SOLVER_SUSPENDED" })
		expect(client.submitted).toHaveLength(1)
		expect(order.status).toBe("open")
		expect(order.commitment).toBeNull()
		expect(order.lastError).toBe("SOLVER_SUSPENDED: suspended")
		expect((await store.get(order.id))?.status).toBe("open")
	})

	it("retires an order once screening has banned the solver", async () => {
		const client = fakeClient([{ kind: "rejected", code: "SOLVER_FLAGGED", message: "banned" }])
		const { service } = makeService(client)
		const { order } = await service.create(REQUEST)
		expect(order.status).toBe("rejected")
		expect(order.lastError).toBe("SOLVER_FLAGGED: banned")
	})
})

describe("an op the orderbook has already taken", () => {
	it("treats a live entry at the same commitment as the posting it was", async () => {
		// `ORDER_EXISTS` is a live entry sitting at that commitment, unlike
		// `REPLAYED`. Posting again on a new nonce would leave two entries behind one
		// liability and record only the second.
		const client = fakeClient([{ kind: "rejected", code: "ORDER_EXISTS", message: "already here" }])
		client.entries = [postedOrder({ commitment: "0xabc" })]
		const { service } = makeService(client)

		const { order, result } = await service.create(REQUEST)
		expect(result.kind).toBe("unchanged")
		expect(order.status).toBe("open")
		expect(order.commitment).toBe("0xabc")
		// One submission, not two.
		expect(client.submitted).toEqual(["0x00"])
	})

	it("bumps the nonce when the orderbook holds no such entry", async () => {
		const client = fakeClient([{ kind: "rejected", code: "REPLAYED", message: "seen" }])
		const { service } = makeService(client)

		const { order } = await service.create(REQUEST)
		expect(client.submitted).toEqual(["0x00", "0x01"])
		expect(order.orderNonce).toBe("1")
	})
})

describe("LimitOrderService.create validation", () => {
	const rejects = async (patch: Partial<CreateLimitOrderRequest>, match: RegExp) => {
		const { service } = makeService(fakeClient([]))
		await expect(service.create({ ...REQUEST, ...patch })).rejects.toThrow(match)
	}

	it("refuses a missing or empty accepted-sources list, which the orderbook would reject", async () => {
		await rejects({ acceptedSources: [] }, /at least one source chain/)
		await rejects({ acceptedSources: undefined as unknown as string[] }, /at least one source chain/)
	})

	it("refuses a repeated source chain", async () => {
		await rejects({ acceptedSources: ["EVM-1", "EVM-1"] }, /must not repeat/)
	})

	it("refuses an amountOut under the paid token's dust floor", async () => {
		await rejects({ amountOut: "999" }, /dust floor for CNGN/)
	})

	it("refuses a ttl under the orderbook's minimum", async () => {
		await rejects({ ttlSecs: 60 }, /at least the orderbook's minimum of 900/)
	})

	it("refuses a pair no book trades, naming the ones on offer", async () => {
		await rejects({ tokenOut: "EURC" }, /No book trades USDC against EURC.*USDC\/CNGN/)
	})

	it("refuses a same-asset order that pays out more than it takes in", async () => {
		await rejects(
			{ tokenOut: "USDC", amountOut: "1001", amountIn: "1000" },
			/must pay out no more than it takes in/,
		)
	})

	it("refuses a chain this filler does not run", async () => {
		await rejects({ fillChain: "EVM-1" }, /not a chain this filler is configured for/)
	})

	it("refuses a source chain the orderbook does not serve", async () => {
		// Half of what UNSUPPORTED_SOURCE_CHAIN tests, and the half an operator gets
		// wrong by typo, so it is worth catching before a row is stored.
		await rejects({ acceptedSources: ["EVM-1", "EVM-42161"] }, /does not serve EVM-42161/)
	})

	it("refuses a source chain the orderbook registers no input token on", async () => {
		// The other half: Ethereum is served but listed with USDC only, so a swapper there has no
		// cNGN to pay an order taking cNGN in. Arbitrum is the live case.
		const client = fakeClient([])
		client.limits = async () => ({
			...LIMITS,
			chains: [...LIMITS.chains, { id: "EVM-1", name: "Ethereum", tokens: [{ symbol: "USDC", decimals: 6 }] }],
		})
		const { service } = makeService(client)
		const selling = { ...REQUEST, tokenIn: "CNGN", amountIn: "1500000", tokenOut: "USDC", amountOut: "1000" }

		await expect(service.create(selling)).rejects.toThrow(/has no CNGN on EVM-1/)
		expect(client.submitted).toHaveLength(0)
		// The same chain still serves an order taking USDC in.
		await expect(service.create(REQUEST)).resolves.toBeDefined()
	})

	it("refuses an amount that is not a positive decimal in whole tokens", async () => {
		await rejects({ amountIn: "0" }, /amountIn must be greater than zero/)
		await rejects({ amountOut: "1.5e3" }, /amountOut must be an amount in whole tokens/)
		await rejects({ amountOut: "0.0000000000000000001" }, /more than 18 decimal places/)
	})
})

describe("what a create that fails leaves behind", () => {
	/** Lets a test take the fill chain's EntryPoint away, or break the op builder. */
	function internalsOf(service: unknown) {
		return service as {
			configService: { getEntryPointAddress: () => HexString | undefined }
			contractService: { prepareLimitOrderUserOp: () => Promise<never> }
		}
	}

	it("refuses a fill chain with no EntryPoint before anything is stored or delegated", async () => {
		// The posting is signed for the EntryPoint, so this is found out when the order is
		// posted at the latest. Refused there, the operator is told no and the order exists.
		const client = fakeClient([])
		const setupDelegation = vi.fn(async () => true)
		const { service, store } = makeService(client, undefined, {}, undefined, undefined, {
			isDelegated: async () => true,
			setupDelegation,
		} as unknown as DelegationService)
		internalsOf(service).configService.getEntryPointAddress = () => undefined

		const refusal = await service.create(REQUEST).catch((err: unknown) => err)

		expect(refusal).toBeInstanceOf(LimitOrderValidationError)
		expect((refusal as Error).message).toBe(`No EntryPoint is configured for ${CHAIN}`)
		expect(await store.list()).toEqual([])
		expect(client.submitted).toEqual([])
		expect(setupDelegation).not.toHaveBeenCalled()
		expect(orderStoredBefore(refusal)).toBeUndefined()
	})

	it("still stores a same-asset order there, which is never posted and signs for none", async () => {
		const { service } = makeService(fakeClient([]))
		internalsOf(service).configService.getEntryPointAddress = () => undefined

		const { order, result } = await service.create({ ...REQUEST, tokenOut: "USDC", amountOut: "999" })

		expect(result).toEqual({ kind: "unposted" })
		expect(order.status).toBe("open")
	})

	it("refuses amounts whose rate rounds to zero before anything is stored", async () => {
		// 1,000 cNGN for 10^22 USDC is a tenth of the smallest rate there is. The op
		// builder refuses a zero rate, which is after the row would have been written.
		const client = fakeClient([])
		const { service, store } = makeService(client)

		const refusal = await service
			.create({ ...REQUEST, amountIn: `1${"0".repeat(22)}`, amountOut: "1000" })
			.catch((err: unknown) => err)

		expect(refusal).toBeInstanceOf(LimitOrderValidationError)
		expect((refusal as Error).message).toMatch(/rate they imply rounds to zero/)
		expect(await store.list()).toEqual([])
		expect(client.submitted).toEqual([])

		// A same-asset order is never signed, but no fill can be priced at a zero rate either.
		const unpriceable = await service
			.create({ ...REQUEST, tokenOut: "USDC", amountIn: `1${"0".repeat(22)}`, amountOut: "1000" })
			.catch((err: unknown) => err)

		expect(unpriceable).toBeInstanceOf(LimitOrderValidationError)
		expect((unpriceable as Error).message).toMatch(/rate they imply rounds to zero/)
		expect(await store.list()).toEqual([])
	})

	it("marks a failure that comes after the row is written with the order it left", async () => {
		// Nothing refuses a request once its row exists, but the posting can still fail:
		// a signer that does not answer. The order stays to be posted again, and whoever
		// would send the request again can read that off the error.
		const client = fakeClient([])
		const { service, store } = makeService(client)
		const unanswered = new Error("the signer did not answer")
		internalsOf(service).contractService.prepareLimitOrderUserOp = async () => {
			throw unanswered
		}

		const failure = await service.create(REQUEST).catch((err: unknown) => err)

		expect(failure).toBe(unanswered)
		const left = await store.list()
		expect(left).toHaveLength(1)
		expect(left[0]).toMatchObject({ status: "open", commitment: null })
		expect(orderStoredBefore(failure)).toEqual(left[0])
		// An error from anywhere else says nothing of the kind.
		expect(orderStoredBefore(new Error("the signer did not answer"))).toBeUndefined()
		expect(orderStoredBefore("the signer did not answer")).toBeUndefined()
	})
})

describe("what the operator states", () => {
	it("is whole tokens, scaled to the orderbook's own unit on the way in", async () => {
		// Nobody creating an order should have to know the asset's decimals, let
		// alone that the orderbook normalises everything to 1e18.
		const { service, store } = makeService(fakeClient([{ kind: "accepted", order: postedOrder(), surfaced: true }]))

		const { order } = await service.create({ ...REQUEST, amountIn: "1000.5", amountOut: "1500750" })

		const stored = (await store.get(order.id))!
		expect(stored.size).toBe((1_500_750n * ONE).toString())
		// 1,500,750 cNGN for 1,000.5 USDC is 1,500 cNGN per USDC.
		expect(stored.price).toBe((1500n * ONE).toString())
	})
})

describe("the pairs on offer", () => {
	it("reports the orderbook's books, dust floors and tokens per chain, which is all a create may name", async () => {
		const { service } = makeService(fakeClient([]))

		expect(await service.books()).toEqual({
			books: [{ id: "USDC/CNGN", base: "USDC", quote: "CNGN" }],
			minOrderSizes: [{ symbol: "CNGN", size: (1000n * ONE).toString() }],
			chains: LIMITS.chains,
		})
	})
})

describe("what the wallet can actually pay", () => {
	it("refuses an order the balance cannot cover", async () => {
		// The orderbook backs an entry with the solver's real balance and cuts down
		// what it is not holding, so an order written against money that is not there
		// is refused or silently shrunk rather than filled.
		const { service } = makeService(fakeClient([]), undefined, { [ORDERBOOK_FIXTURES.CNGN]: 1_000_000n })

		await expect(service.create({ ...REQUEST, amountOut: "1500000" })).rejects.toThrow(
			/holds 1000000 CNGN on EVM-8453, which cannot pay out 1500000/,
		)
	})

	/**
	 * A fill pays out of the wallet and withdraws any shortfall from the configured vaults in the
	 * same batch, so vault holdings back an order as much as the wallet does. Counting the wallet
	 * alone refused orders the filler would have filled, which is every order once an operator
	 * sweeps inventory into a vault.
	 */
	describe("with inventory in a vault", () => {
		/** A vault position of `positionAssets` cNGN on the fill chain, in whole tokens. */
		const vaultHolding = (whole: bigint, overrides: Record<string, unknown> = {}) => ({
			getBalanceSnapshot: async () => [
				{
					chain: CHAIN,
					vault: "0x9999999999999999999999999999999999999999" as HexString,
					asset: ORDERBOOK_FIXTURES.CNGN,
					symbol: "CNGN",
					decimals: 18,
					positionAssets: whole * 10n ** 18n,
					availableAssets: whole * 10n ** 18n,
					walletReserve: 0n,
					acceptsDeposits: true,
					...overrides,
				},
			],
		})

		it("backs an order the wallet alone could not pay", async () => {
			const { service } = makeService(
				fakeClient([{ kind: "accepted", order: postedOrder(), surfaced: true }]),
				undefined,
				{ [ORDERBOOK_FIXTURES.CNGN]: 1_000_000n },
				undefined,
				vaultHolding(600_000n),
			)

			const { order } = await service.create({ ...REQUEST, amountOut: "1500000" })

			expect(order.size).toBe((1_500_000n * ONE).toString())
		})

		it("still refuses what the wallet and the vaults together cannot pay, and says what is where", async () => {
			const { service } = makeService(fakeClient([]), undefined, { [ORDERBOOK_FIXTURES.CNGN]: 1_000_000n }, undefined, vaultHolding(200_000n))

			await expect(service.create({ ...REQUEST, amountOut: "1500000" })).rejects.toThrow(
				/holds 1000000 in the wallet and 200000 in vaults CNGN on EVM-8453, which cannot pay out 1500000/,
			)
		})

		it("counts only vaults holding the payout token on the fill chain", async () => {
			const otherToken = makeService(fakeClient([]), undefined, { [ORDERBOOK_FIXTURES.CNGN]: 1_000_000n }, undefined, {
				getBalanceSnapshot: async () => [
					{
						chain: CHAIN,
						vault: "0x9999999999999999999999999999999999999999" as HexString,
						asset: ORDERBOOK_FIXTURES.USDC,
						symbol: "USDC",
						decimals: 6,
						positionAssets: 600_000n * 10n ** 6n,
						availableAssets: 600_000n * 10n ** 6n,
						walletReserve: 0n,
						acceptsDeposits: true,
					},
				],
			})

			await expect(otherToken.service.create({ ...REQUEST, amountOut: "1500000" })).rejects.toThrow(
				/cannot pay out 1500000/,
			)
		})

		it("falls back to the wallet when the vault snapshot cannot be read", async () => {
			const { service } = makeService(fakeClient([]), undefined, { [ORDERBOOK_FIXTURES.CNGN]: 1_000_000n }, undefined, {
				getBalanceSnapshot: async () => {
					throw new Error("rpc down")
				},
			})

			await expect(service.create({ ...REQUEST, amountOut: "1500000" })).rejects.toThrow(
				/holds 1000000 CNGN on EVM-8453, which cannot pay out 1500000/,
			)
		})
	})

	/**
	 * A cross-chain fill pays its dispatch fee in the fill chain's fee token, out of the same
	 * wallet. An order that promised all of it was matched for swaps the filler then skipped.
	 */
	describe("paying out the fee token", () => {
		const PAYS_USDC = { ...REQUEST, tokenIn: "CNGN", amountIn: "1500000", tokenOut: "USDC", amountOut: "1000" }

		it("leaves 10 of it out of the book", async () => {
			const { service } = makeService(fakeClient([]), undefined, { [ORDERBOOK_FIXTURES.USDC]: 1_005n })

			await expect(service.create(PAYS_USDC)).rejects.toThrow(
				/USDC pays the fill fees on EVM-8453, so 10 of it stays out of the book: the wallet holds 1005, which can pay out at most 995/,
			)
		})

		it("takes an order that leaves the 10 over", async () => {
			const { service } = makeService(
				fakeClient([{ kind: "accepted", order: postedOrder(), surfaced: true }]),
				undefined,
				{ [ORDERBOOK_FIXTURES.USDC]: 1_010n },
			)

			const { order } = await service.create(PAYS_USDC)

			expect(order.size).toBe((1_000n * ONE).toString())
		})

		it("holds nothing back of a token that is not the fee token", async () => {
			const { service } = makeService(
				fakeClient([{ kind: "accepted", order: postedOrder(), surfaced: true }]),
				undefined,
				{ [ORDERBOOK_FIXTURES.CNGN]: 1_500_000n },
			)

			const { order } = await service.create({ ...REQUEST, amountOut: "1500000" })

			expect(order.size).toBe((1_500_000n * ONE).toString())
		})
	})

	it("lets several orders rest on the same balance", async () => {
		// One balance backs every order resting on it, which is what quoting both
		// sides of a book is. The orderbook says the same: it advertises each entry
		// at `min(quoted, balance)` rather than dividing the balance between them,
		// and whichever fills first draws the inventory down.
		const client = fakeClient([
			{ kind: "accepted", order: postedOrder({ commitment: "0xa1" }), surfaced: true },
			{ kind: "accepted", order: postedOrder({ commitment: "0xa2" }), surfaced: true },
		])
		const { service } = makeService(client, undefined, { [ORDERBOOK_FIXTURES.CNGN]: 2_000_000n })

		await service.create({ ...REQUEST, amountOut: "1500000" })

		await expect(service.create({ ...REQUEST, amountOut: "1500000" })).resolves.toBeDefined()
	})
})

describe("token decimals", () => {
	it("takes them from the orderbook's own registry rather than the chain", async () => {
		// The server prices against this registry, and every post and repost needs
		// both sides, so the limits already cached here save two chain reads each
		// time and agree with what the orderbook expects by construction.
		const client = fakeClient([])
		const { service } = makeService(client)
		await service.create(REQUEST)

		// 1,500,000 cNGN at the fixture's 18 decimals, where the chain stub would
		// have said 18 for cNGN too but 6 for USDC on the input side.
		expect(client.submitted).toEqual(["0x00"])
	})

	it("falls back to the token when the orderbook lists neither the chain nor the symbol", async () => {
		const client = fakeClient([])
		client.limits = async () => ({ ...LIMITS, chains: [] })
		const { service, store } = makeService(client)
		const { order } = await service.create(REQUEST)

		expect(order.status).toBe("open")
		expect((await store.get(order.id))?.commitment).toBe("0xabc")
	})
})

describe("a same-asset limit order", () => {
	/** Take in 1,000 USDC and pay out 999: the ask-only, below-par case curves used to hold. */
	const SAME: CreateLimitOrderRequest = {
		...REQUEST,
		tokenOut: "USDC",
		amountIn: "1000",
		amountOut: "999",
	}

	it("is stored and priced here, and never sent to a book that does not exist", async () => {
		const client = fakeClient([])
		const { service, store } = makeService(client)
		const { order, result } = await service.create(SAME)

		expect(result.kind).toBe("unposted")
		expect(order.status).toBe("open")
		expect(order.base).toBe("USDC")
		expect(order.quote).toBe("USDC")
		expect(order.commitment).toBeNull()
		expect(order.price).toBe(((999n * ONE) / 1000n).toString())
		expect(client.submitted).toEqual([])
		// Stated in whole tokens, stored at the orderbook's 1e18.
		expect((await store.get(order.id))?.remaining).toBe((999n * ONE).toString())
	})

	it("is worked down by a fill without anything being reposted", async () => {
		const client = fakeClient([])
		const { service } = makeService(client)
		const created = await service.create(SAME)

		const settled = await settleFill(service, created.order.id, 500n * ONE)
		expect(settled?.status).toBe("open")
		expect(settled?.remaining).toBe((499n * ONE).toString())
		expect(client.submitted).toEqual([])
	})

	it("is left alone by reconciliation, which has no entry to compare it with", async () => {
		const client = fakeClient([])
		const { service } = makeService(client)
		await service.create(SAME)

		expect(await service.reconcile()).toEqual({ cancelled: 0, reposted: 0, underFunded: 0 })
		expect(client.submitted).toEqual([])
	})

	it("is refused when the solver is not delegated, because it still prices bids", async () => {
		// It is never posted, but it still prices swaps here and a bid from an undelegated
		// EOA cannot execute — so it needs the same delegation check a posted order gets.
		const { service } = makeService(fakeClient([]), undefined, {}, undefined, undefined, {
			setupDelegation: async () => false,
		} as unknown as DelegationService)

		await expect(service.create(SAME)).rejects.toThrow(/not 7702-delegated on EVM-8453/)
	})

	it("is stored once the solver is delegated", async () => {
		const client = fakeClient([])
		const { service } = makeService(client, undefined, {}, undefined, undefined, {
			setupDelegation: async () => true,
		} as unknown as DelegationService)

		const { result } = await service.create(SAME)

		expect(result.kind).toBe("unposted")
		expect(client.submitted).toEqual([])
	})
})

describe("LimitOrderService.create under watch-only", () => {
	const watchOnly = () => true
	/** A same-asset order, which needs the delegation check only because it prices bids. */
	const SAME: CreateLimitOrderRequest = { ...REQUEST, tokenOut: "USDC", amountIn: "1000", amountOut: "999" }

	it("never delegates, and stores a same-asset order once the solver is already delegated", async () => {
		const client = fakeClient([])
		const setupDelegation = vi.fn(async () => true)
		const { service } = makeService(
			client,
			undefined,
			{},
			undefined,
			undefined,
			{ isDelegated: async () => true, setupDelegation } as unknown as DelegationService,
			watchOnly,
		)

		const { result } = await service.create(SAME)

		expect(result.kind).toBe("unposted")
		expect(setupDelegation).not.toHaveBeenCalled()
	})

	it("refuses with the watch-only wording, and never delegates, when the solver is not delegated", async () => {
		const setupDelegation = vi.fn(async () => true)
		const { service, store } = makeService(
			fakeClient([]),
			undefined,
			{},
			undefined,
			undefined,
			{ isDelegated: async () => false, setupDelegation } as unknown as DelegationService,
			watchOnly,
		)

		await expect(service.create(SAME)).rejects.toThrow(/EVM-8453 is watch-only and the solver is not 7702-delegated/)
		await expect(service.create(REQUEST)).rejects.toThrow(/watch-only/)

		expect(setupDelegation).not.toHaveBeenCalled()
		expect(await store.list()).toEqual([])
	})

	it("still delegates on a chain that is not watch-only", async () => {
		const setupDelegation = vi.fn(async () => true)
		const { service } = makeService(
			fakeClient([]),
			undefined,
			{},
			undefined,
			undefined,
			{ isDelegated: async () => false, setupDelegation } as unknown as DelegationService,
			(chain) => chain !== "EVM-8453",
		)

		await service.create(SAME)

		expect(setupDelegation).toHaveBeenCalledOnce()
	})
})

describe("LimitOrderService.resize after a fill", () => {
	/** Take in 1,000 USDC, pay out 1,500,000 cNGN, then see 500,000 cNGN go out. */
	const fill = async (delivered: bigint, cancels: CancelOrderResult[] = []) => {
		const client = fakeClient([], cancels)
		const { service, store } = makeService(client)
		const created = await service.create(REQUEST)
		const settled = await settleFill(service, created.order.id, delivered)
		return { client, store, settled: settled!, id: created.order.id }
	}

	it("reports a resize and a close, which nobody asked for", async () => {
		// Every other change to a limit order is something the operator initiated and
		// gets told about by the controller that took the request. These two happen
		// inside a fill, so without this the size just goes stale on their screen.
		const client = fakeClient([])
		const { service } = makeService(client)
		const events: string[] = []
		service.listen((event) => events.push(`${event.kind}:${event.order.remaining}`))
		const created = await service.create(REQUEST)

		await settleFill(service, created.order.id, 500_000n * ONE)
		expect(events).toEqual([`resized:${(1_000_000n * ONE).toString()}`])

		await settleFill(service, created.order.id, 999_999n * ONE)
		expect(events[1]).toMatch(/^filled:/)
	})

	it("works the order down by what went out and reposts the rest", async () => {
		const { client, settled } = await fill(500_000n * ONE)

		expect(settled.remaining).toBe((1_000_000n * ONE).toString())
		expect(settled.status).toBe("open")
		// A fresh op on a fresh nonce: the orderbook remembers every hash it took.
		expect(client.submitted).toEqual(["0x00", "0x01"])
		expect(settled.orderNonce).toBe("1")
	})

	it("closes the order when what is left falls under the dust floor", async () => {
		// 1,499,500 of 1,500,000 delivered leaves 500, under the 1,000 floor.
		const { client, settled } = await fill(1_499_500n * ONE)

		expect(settled.status).toBe("filled")
		expect(settled.commitment).toBeNull()
		// Cancelled, not reposted.
		expect(client.submitted).toEqual(["0x00"])
	})

	it("cancels the old entry before posting the new one", async () => {
		// Two live entries for one liability would advertise the same output twice.
		const order: string[] = []
		const client = fakeClient([])
		const submit = client.submitOrder
		client.submitOrder = async (userOp) => {
			order.push("submit")
			return submit(userOp)
		}
		client.cancelOrder = async () => {
			order.push("cancel")
			return { kind: "cancelled", commitment: "0xabc" as HexString }
		}
		const { service } = makeService(client)
		const created = await service.create(REQUEST)
		await settleFill(service, created.order.id, 500_000n * ONE)

		expect(order).toEqual(["submit", "cancel", "submit"])
	})

	it("reposts even when the orderbook no longer knows the old entry", async () => {
		const { settled } = await fill(500_000n * ONE, [
			{ kind: "rejected", code: "UNKNOWN_ORDER", message: "gone" },
		])
		expect(settled.status).toBe("open")
		expect(settled.commitment).toBe("0xabc")
	})

	it("does nothing for an order it does not know", async () => {
		const { service } = makeService(fakeClient([]))
		expect(await settleFill(service, "missing", ONE)).toBeNull()
	})

	it("floors the draw-down at zero when a fill delivered more than was left", async () => {
		const { settled } = await fill(9_000_000n * ONE)
		expect(settled.remaining).toBe("0")
		expect(settled.status).toBe("filled")
	})

	it.each(["cancelled", "rejected", "filled"] as const)(
		"leaves a %s order closed when a fill settles on it afterwards",
		async (status) => {
			const client = fakeClient([])
			const { service, store } = makeService(client)
			const events: string[] = []
			service.listen((event) => events.push(event.kind))
			const created = await service.create(REQUEST)
			await store.setStatus(created.order.id, status)

			expect(await settleFill(service, created.order.id, 500_000n * ONE)).toBeNull()
			expect(await settleFill(service, created.order.id, 999_999n * ONE)).toBeNull()
			expect((await store.get(created.order.id))?.status).toBe(status)
			expect(client.submitted).toEqual(["0x00"])
			expect(events).toEqual([])
		},
	)
})

describe("LimitOrderService.reconcileTallies", () => {
	/** Take in 1,500,000 cNGN, pay out 1,000 USDC: an order paying a 6-decimal token with no dust floor. */
	const PAYS_USDC: CreateLimitOrderRequest = {
		...REQUEST,
		tokenIn: "CNGN",
		amountIn: "1500000",
		tokenOut: "USDC",
		amountOut: "1000",
	}
	const USDC_UNIT = 10n ** 6n

	/**
	 * A service whose solver account answers `tally` for every order, in the paid
	 * token's own units. The store starts with nothing on it.
	 */
	const withTally = (tally: bigint | null, client = fakeClient([])) => {
		const { service, store } = makeService(client)
		const spent = vi.fn(async (): Promise<bigint | null> => tally)
		// The contract service and the logger are private.
		const internals = service as any
		internals.contractService.limitOrderSpent = spent
		const warn = vi.spyOn(internals.logger, "warn")
		const error = vi.spyOn(internals.logger, "error")
		return { client, service, store, spent, warn, error }
	}

	/** An order for 1,000 USDC that the store believes has 500 left. */
	const halfDrawn = async (ctx: ReturnType<typeof withTally>) => {
		const { order } = await ctx.service.create(PAYS_USDC)
		await drawDown(ctx.store, order.id, 500n * ONE)
		return order.id
	}

	it("lowers an order that has more left than its tally allows, and reposts it at that size", async () => {
		// The account has paid out 700 of the 1,000, so it will pay 300 more and no
		// fill of the 500 the store still advertises could land.
		const ctx = withTally(700n * USDC_UNIT)
		const id = await halfDrawn(ctx)
		const events: string[] = []
		ctx.service.listen((event) => events.push(`${event.kind}:${event.order.remaining}`))

		expect(await ctx.service.reconcileTallies()).toBe(1)

		const order = (await ctx.store.get(id))!
		expect(order.remaining).toBe((300n * ONE).toString())
		expect(order.status).toBe("open")
		expect(ctx.client.submitted).toEqual(["0x00", "0x01"])
		expect(order.orderNonce).toBe("1")
		expect(events).toEqual([`resized:${(300n * ONE).toString()}`])
		expect(ctx.warn).toHaveBeenCalledTimes(1)
		expect(ctx.warn).toHaveBeenCalledWith(
			{
				id,
				before: (500n * ONE).toString(),
				after: (300n * ONE).toString(),
				spent: (700n * USDC_UNIT).toString(),
				cap: (1000n * USDC_UNIT).toString(),
			},
			expect.any(String),
		)
	})

	it("closes an order whose tally leaves less than the dust floor", async () => {
		// 1,499,500 of 1,500,000 cNGN paid leaves 500, under the 1,000 floor.
		const cancelled: string[] = []
		const client = fakeClient([])
		const inner = client.cancelOrder
		client.cancelOrder = async (params) => {
			cancelled.push(params.commitment)
			return inner(params)
		}
		const ctx = withTally(1_499_500n * ONE, client)
		const { order: created } = await ctx.service.create(REQUEST)
		const events: string[] = []
		ctx.service.listen((event) => events.push(event.kind))

		expect(await ctx.service.reconcileTallies()).toBe(1)

		const order = (await ctx.store.get(created.id))!
		expect(order.status).toBe("filled")
		expect(order.remaining).toBe((500n * ONE).toString())
		expect(order.commitment).toBeNull()
		// Withdrawn, not reposted.
		expect(cancelled).toEqual(["0xabc"])
		expect(ctx.client.submitted).toEqual(["0x00"])
		expect(events).toEqual(["filled"])
	})

	it("leaves an order alone when its tally is behind the store", async () => {
		// Fills from before the account kept a tally were never counted, so the chain
		// has room for 900 where the store has 500 left. Nothing is ever raised.
		const ctx = withTally(100n * USDC_UNIT)
		const id = await halfDrawn(ctx)

		expect(await ctx.service.reconcileTallies()).toBe(0)

		expect((await ctx.store.get(id))?.remaining).toBe((500n * ONE).toString())
		expect(ctx.client.submitted).toEqual(["0x00"])
		expect(ctx.warn).not.toHaveBeenCalled()
	})

	it("leaves an order alone when its tally cannot be read", async () => {
		const ctx = withTally(null)
		const id = await halfDrawn(ctx)

		expect(await ctx.service.reconcileTallies()).toBe(0)

		expect(ctx.spent).toHaveBeenCalledTimes(1)
		expect((await ctx.store.get(id))?.remaining).toBe((500n * ONE).toString())
		expect(ctx.client.submitted).toEqual(["0x00"])
		expect(ctx.warn).not.toHaveBeenCalled()
	})

	it("carries on to the next order when one throws", async () => {
		const ctx = withTally(700n * USDC_UNIT)
		const ids = [await halfDrawn(ctx), await halfDrawn(ctx)]
		// Whichever order the pass reaches first fails its store write.
		const clamp = ctx.store.clampRemaining.bind(ctx.store)
		let calls = 0
		ctx.store.clampRemaining = async (id, room, only) => {
			if (++calls === 1) throw new Error("database is locked")
			return clamp(id, room, only)
		}

		expect(await ctx.service.reconcileTallies()).toBe(1)

		const left = await Promise.all(ids.map(async (id) => (await ctx.store.get(id))!.remaining))
		expect(left.sort()).toEqual([(300n * ONE).toString(), (500n * ONE).toString()])
		expect(calls).toBe(2)
		expect(ctx.error).toHaveBeenCalledTimes(1)
	})

	it("skips an order that is being resized", async () => {
		const ctx = withTally(700n * USDC_UNIT)
		const id = await halfDrawn(ctx)
		await ctx.store.setStatus(id, "resizing")

		expect(await ctx.service.reconcileTallies()).toBe(0)

		const order = (await ctx.store.get(id))!
		expect(order.remaining).toBe((500n * ONE).toString())
		expect(order.status).toBe("resizing")
		expect(ctx.spent).not.toHaveBeenCalled()
		expect(ctx.client.submitted).toEqual(["0x00"])
	})

	it("leaves alone a size finer than the token, which sits above the room by less than the token can pay", async () => {
		// 1000.1234567 USDC is a cap of 1000.123456 in the token's six decimals, so an
		// order nobody has filled has 0.0000007 more left than the account will pay.
		const ctx = withTally(0n)
		const { order: created } = await ctx.service.create({ ...PAYS_USDC, amountOut: "1000.1234567" })
		const events: string[] = []
		ctx.service.listen((event) => events.push(event.kind))

		expect(await ctx.service.reconcileTallies()).toBe(0)

		expect((await ctx.store.get(created.id))?.remaining).toBe(((10_001_234_567n * ONE) / 10n ** 7n).toString())
		expect(ctx.client.submitted).toEqual(["0x00"])
		expect(ctx.warn).not.toHaveBeenCalled()
		expect(events).toEqual([])
	})

	it("lowers an order that is one unit of the token above its room", async () => {
		const ctx = withTally(1n)
		const { order: created } = await ctx.service.create(PAYS_USDC)

		expect(await ctx.service.reconcileTallies()).toBe(1)

		expect((await ctx.store.get(created.id))?.remaining).toBe((1000n * ONE - ONE / USDC_UNIT).toString())
		expect(ctx.client.submitted).toEqual(["0x00", "0x01"])
		expect(ctx.warn).toHaveBeenCalledTimes(1)
	})

	it("lowers an order paying an 18-decimal token that is one wei above its room", async () => {
		// cNGN is as fine as the store's own unit, so there is no drift too small to pay out.
		const ctx = withTally(1n)
		const { order: created } = await ctx.service.create(REQUEST)

		expect(await ctx.service.reconcileTallies()).toBe(1)

		expect((await ctx.store.get(created.id))?.remaining).toBe((1_500_000n * ONE - 1n).toString())
		expect(ctx.client.submitted).toEqual(["0x00", "0x01"])
		expect(ctx.warn).toHaveBeenCalledTimes(1)
	})

	it("reposts an order with no dust floor at nothing when its tally has reached the cap, once", async () => {
		// USDC has no dust floor here, so nothing closes the order: it goes back on the
		// book at size zero and stays open, and the matcher passes over it from then on.
		const ctx = withTally(1000n * USDC_UNIT)
		const id = await halfDrawn(ctx)
		const events: string[] = []
		ctx.service.listen((event) => events.push(`${event.kind}:${event.order.remaining}`))

		expect(await ctx.service.reconcileTallies()).toBe(1)

		const order = (await ctx.store.get(id))!
		expect(order.remaining).toBe("0")
		expect(order.status).toBe("open")
		expect(ctx.client.submitted).toEqual(["0x00", "0x01"])
		expect(events).toEqual(["resized:0"])

		expect(await ctx.service.reconcileTallies()).toBe(0)

		expect(await ctx.store.get(id)).toEqual(order)
		expect(ctx.client.submitted).toEqual(["0x00", "0x01"])
		expect(events).toEqual(["resized:0"])
		expect(ctx.warn).toHaveBeenCalledTimes(1)
	})

	describe("syncToChain", () => {
		it("lowers one order to its tally and reposts it, leaving the others for the pass", async () => {
			const ctx = withTally(700n * USDC_UNIT)
			const [id, other] = [await halfDrawn(ctx), await halfDrawn(ctx)]
			const info = vi.spyOn((ctx.service as any).logger, "info")

			expect(await ctx.service.syncToChain(id)).toBe(true)

			expect((await ctx.store.get(id))?.remaining).toBe((300n * ONE).toString())
			expect((await ctx.store.get(other))?.remaining).toBe((500n * ONE).toString())
			expect(ctx.client.submitted).toEqual(["0x00", "0x00", "0x01"])
			// The ordinary path after a fill, so not a warning.
			expect(ctx.warn).not.toHaveBeenCalled()
			expect(info).toHaveBeenCalledWith(expect.objectContaining({ id, after: (300n * ONE).toString() }), expect.any(String))
		})

		it("answers false when the tally leaves the order where it is", async () => {
			const ctx = withTally(500n * USDC_UNIT)
			const id = await halfDrawn(ctx)

			expect(await ctx.service.syncToChain(id)).toBe(false)
			expect((await ctx.store.get(id))?.remaining).toBe((500n * ONE).toString())
		})

		it("answers false for an order that is not open, without reading the chain", async () => {
			const ctx = withTally(700n * USDC_UNIT)
			const id = await halfDrawn(ctx)
			await ctx.store.setStatus(id, "resizing")

			expect(await ctx.service.syncToChain(id)).toBe(false)
			expect(await ctx.service.syncToChain("missing")).toBe(false)
			expect(ctx.spent).not.toHaveBeenCalled()
		})

		it("throws when the tally cannot be read, for its caller to decide", async () => {
			const ctx = withTally(0n)
			const id = await halfDrawn(ctx)
			ctx.spent.mockRejectedValueOnce(new Error("rpc down"))

			await expect(ctx.service.syncToChain(id)).rejects.toThrow("rpc down")
			expect((await ctx.store.get(id))?.remaining).toBe((500n * ONE).toString())
		})
	})
})

describe("reposting when the old entry will not come down", () => {
	it("leaves the posting alone rather than adding a second entry", async () => {
		// Cancel then post is the right order, but only if the cancel worked. A
		// refusal leaves the old entry live, and posting over it is how two entries
		// end up behind one liability.
		const client = fakeClient([], [{ kind: "rejected", code: "SOLVER_MISMATCH", message: "wrong key" }])
		const { service, store } = makeService(client)
		const created = await service.create(REQUEST)

		const reposted = await service.repost(created.order)
		expect(reposted?.commitment).toBe(created.order.commitment)
		expect(reposted?.lastError).toMatch(/SOLVER_MISMATCH/)
		expect(client.submitted).toEqual(["0x00"])
		expect((await store.get(created.order.id))?.status).toBe("open")
	})

	it("goes ahead when the orderbook says the entry is already gone", async () => {
		const client = fakeClient([], [{ kind: "rejected", code: "UNKNOWN_ORDER", message: "gone" }])
		const { service } = makeService(client)
		const created = await service.create(REQUEST)

		await service.repost(created.order)
		expect(client.submitted).toEqual(["0x00", "0x01"])
	})

	it("holds off when the cancel never got an answer", async () => {
		const client = fakeClient([])
		client.cancelOrder = async () => ({ kind: "failed", message: "connect ECONNREFUSED" })
		const { service } = makeService(client)
		const created = await service.create(REQUEST)

		const reposted = await service.repost(created.order)
		expect(reposted?.lastError).toMatch(/ECONNREFUSED/)
		expect(client.submitted).toEqual(["0x00"])
	})

	it("leaves an order to a posting of it that is already under way", async () => {
		const client = fakeClient([
			{ kind: "accepted", order: postedOrder({ commitment: "0xa1" }), surfaced: true },
			{ kind: "accepted", order: postedOrder({ commitment: "0xa2" }), surfaced: true },
		])
		const { service, store } = makeService(client)
		const { order } = await service.create(REQUEST)

		// A fill's resize has the old entry down and is waiting on the orderbook to take the new one.
		const submit = client.submitOrder
		let asked = false
		let answer = () => {}
		client.submitOrder = (userOp) =>
			new Promise((resolve) => {
				client.submitOrder = submit
				asked = true
				answer = () => resolve(submit(userOp))
			})
		const resizing = settleFill(service, order.id, 500_000n * ONE)
		await vi.waitFor(() => expect(asked).toBe(true))

		// A second repost alongside it would put up an entry of its own.
		expect(await service.repost(order)).toMatchObject({ status: "resizing", commitment: "0xa1" })
		answer()
		await resizing
		expect(client.submitted).toEqual(["0x00", "0x01"])
		expect(await store.get(order.id)).toMatchObject({ status: "open", commitment: "0xa2" })
	})

	it.each(["filled", "cancelled", "expired", "rejected"] as const)(
		"leaves a row that went %s while the old entry was coming down",
		async (status) => {
			const client = fakeClient([])
			const { service, store } = makeService(client)
			const created = await service.create(REQUEST)
			client.cancelOrder = async () => {
				await store.setStatus(created.order.id, status)
				return { kind: "rejected", code: "UNKNOWN_ORDER", message: "gone" }
			}

			expect(await service.repost(created.order)).toBeNull()
			expect(client.submitted).toEqual(["0x00"])
			expect((await store.get(created.order.id))?.status).toBe(status)
		},
	)

	it("leaves a row that was cancelled while a refused withdrawal was out", async () => {
		const client = fakeClient([])
		const { service, store } = makeService(client)
		const created = await service.create(REQUEST)
		client.cancelOrder = async () => {
			await store.setStatus(created.order.id, "cancelled")
			return { kind: "failed", message: "connect ECONNREFUSED" }
		}

		expect(await service.repost(created.order)).toBeNull()
		expect((await store.get(created.order.id))?.status).toBe("cancelled")
	})

	describe("after a fill lowered what is left", () => {
		const filledDown = async () => {
			const posting = (commitment: HexString, whole: bigint) =>
				postedOrder({ commitment, quotedAmount: (whole * ONE).toString() })
			const first = posting("0xa1", 1_500_000n)
			const second = posting("0xa2", 1_000_000n)
			const client = fakeClient(
				[
					{ kind: "accepted", order: first, surfaced: true },
					{ kind: "accepted", order: second, surfaced: true },
				],
				[{ kind: "failed", message: "connect ECONNREFUSED" }],
			)
			const { service, store } = makeService(client)
			const paid: bigint[] = []
			const contracts = (service as any).contractService
			const prepare = contracts.prepareLimitOrderUserOp
			contracts.prepareLimitOrderUserOp = async (params: { orderNonce: bigint; outputAmount: bigint }) => {
				paid.push(params.outputAmount)
				return prepare(params)
			}
			const { order } = await service.create(REQUEST)
			client.entries = [first]
			await settleFill(service, order.id, 500_000n * ONE)
			return { client, service, store, id: order.id, paid, second }
		}

		it("is put right by the next reconciliation, at the new size, once", async () => {
			const { client, service, store, id, paid, second } = await filledDown()
			// The withdrawal failed, so the old entry is still up at the size before the fill.
			expect(await store.get(id)).toMatchObject({
				status: "open",
				commitment: "0xa1",
				remaining: (1_000_000n * ONE).toString(),
			})
			expect(client.submitted).toEqual(["0x00"])

			expect(await service.reconcile()).toEqual({ cancelled: 0, reposted: 1, underFunded: 0 })
			expect(paid).toEqual([1_500_000n * ONE, 1_000_000n * ONE])
			expect(await store.get(id)).toMatchObject({ status: "open", commitment: "0xa2", lastError: null })

			client.entries = [second]
			expect(await service.reconcile()).toEqual({ cancelled: 0, reposted: 0, underFunded: 0 })
			expect(client.submitted).toHaveLength(2)
		})

		it("is not counted as reposted while the old entry still will not come down", async () => {
			const { client, service, store, id } = await filledDown()
			client.cancelOrder = async () => ({ kind: "failed", message: "connect ECONNREFUSED" })

			expect(await service.reconcile()).toMatchObject({ reposted: 0 })
			expect(client.submitted).toEqual(["0x00"])
			expect(await store.get(id)).toMatchObject({ status: "open", commitment: "0xa1" })
		})

		it("is left to a repost in flight, and taken over once that one must have died", async () => {
			const { client, service, store, id } = await filledDown()
			await store.setStatus(id, "resizing")

			expect(await service.reconcile()).toMatchObject({ reposted: 0 })
			expect(client.submitted).toEqual(["0x00"])

			const later = new Date(Date.now() + 10 * 60 * 1000)
			expect(await service.reconcile(later)).toMatchObject({ reposted: 1 })
			expect(await store.get(id)).toMatchObject({ status: "open", commitment: "0xa2" })
		})

		it("is taken over from a dead repost while the orderbook reports the entry under-funded", async () => {
			vi.useFakeTimers({ toFake: ["Date"] })
			try {
				const { client, service, store, id } = await filledDown()
				await store.setStatus(id, "resizing")
				client.entries = [{ ...client.entries[0], resized: true, advertisedSize: "1" }]

				// Passes a minute apart, each on the clock the row is stamped with.
				for (let pass = 0; pass < 2; pass++) {
					expect(await service.reconcile()).toEqual({ cancelled: 0, reposted: 0, underFunded: 0 })
					vi.setSystemTime(Date.now() + 61_000)
				}
				expect(client.submitted).toEqual(["0x00"])

				expect(await service.reconcile()).toMatchObject({ reposted: 1 })
				expect(await store.get(id)).toMatchObject({ status: "open", commitment: "0xa2" })
			} finally {
				vi.useRealTimers()
			}
		})

		it("is left to a resize still signing its withdrawal, however long that takes", async () => {
			// A remote signer has no deadline, so a resize can hold the row long past the grace
			// period and still go on to post. Taken over meanwhile, the order would end up with
			// two entries and a row that records one of them.
			const first = postedOrder({ commitment: "0xa1", quotedAmount: (1_500_000n * ONE).toString() })
			const second = postedOrder({ commitment: "0xa2", quotedAmount: (1_000_000n * ONE).toString() })
			const client = fakeClient([
				{ kind: "accepted", order: first, surfaced: true },
				{ kind: "accepted", order: second, surfaced: true },
			])
			const { service, store } = makeService(client)
			const { order } = await service.create(REQUEST)
			client.entries = [first]

			// The next signature, which is the one on the resize's withdrawal, waits to be released.
			const signer = (service as any).signer
			const signTypedData = signer.signTypedData
			let signing = false
			let sign = () => {}
			signer.signTypedData = (payload: unknown) =>
				new Promise((resolve) => {
					signer.signTypedData = signTypedData
					signing = true
					sign = () => resolve(signTypedData(payload))
				})
			const resizing = settleFill(service, order.id, 500_000n * ONE)
			await vi.waitFor(() => expect(signing).toBe(true))

			const later = new Date(Date.now() + 10 * 60 * 1000)
			expect(await service.reconcile(later)).toEqual({ cancelled: 0, reposted: 0, underFunded: 0 })
			expect(client.submitted).toEqual(["0x00"])

			sign()
			await resizing
			expect(client.submitted).toEqual(["0x00", "0x01"])
			expect(await store.get(order.id)).toMatchObject({ status: "open", commitment: "0xa2", orderNonce: "1" })
		})

		it("is left up while the chain has no EntryPoint to sign a new one for", async () => {
			const { client, service, store, id } = await filledDown()
			const cancel = vi.spyOn(client, "cancelOrder")
			;(service as any).configService.getEntryPointAddress = () => undefined

			expect(await service.reconcile()).toMatchObject({ reposted: 0 })
			expect(cancel).not.toHaveBeenCalled()
			expect(await store.get(id)).toMatchObject({ status: "open", commitment: "0xa1" })
		})
	})
})

describe("a posting that lands after the order moved on", () => {
	// A posting is a slow round trip. An operator's cancel, or the expiry sweep,
	// can land while one is in flight, and writing the answer back as `open` would
	// undo it and leave the order matching swaps again.
	const raced = async (status: "cancelled" | "expired") => {
		const client = fakeClient([], [])
		const cancelled: string[] = []
		const inner = client.cancelOrder
		client.cancelOrder = async (params) => {
			cancelled.push(params.commitment)
			return inner(params)
		}
		const { service, store } = makeService(client)
		const created = await service.create(REQUEST)
		await store.setStatus(created.order.id, status)

		// biome-ignore lint/suspicious/noExplicitAny: the posting path is private
		const posted = await (service as any).post({ ...created.order, commitment: null, orderNonce: "1" })
		return { order: posted.order as typeof created.order, store, cancelled, id: created.order.id }
	}

	it("is withdrawn rather than written over a cancel", async () => {
		const { order, store, cancelled, id } = await raced("cancelled")

		expect(order.status).toBe("cancelled")
		expect((await store.get(id))?.status).toBe("cancelled")
		expect(cancelled).toEqual(["0xabc"])
	})

	it("is withdrawn rather than written over an expiry", async () => {
		const { order, cancelled } = await raced("expired")

		expect(order.status).toBe("expired")
		expect(cancelled).toEqual(["0xabc"])
	})

	it("leaves a refusal off a row that already moved on", async () => {
		const client = fakeClient([{ kind: "rejected", code: "BAD_SIGNATURE", message: "bad" }])
		const { service, store } = makeService(client)
		const created = await service.create(REQUEST)
		await store.setStatus(created.order.id, "cancelled")

		// biome-ignore lint/suspicious/noExplicitAny: the posting path is private
		await (service as any).post({ ...created.order, commitment: null, orderNonce: "1" })
		const order = await store.get(created.order.id)
		expect(order?.status).toBe("cancelled")
		expect(order?.lastError).toBeNull()
	})
})

describe("LimitOrderService.cancel", () => {
	it("cancels locally first, then clears the orderbook entry", async () => {
		const { service, store } = makeService(fakeClient([]))
		const created = await service.create(REQUEST)

		const { order, result } = await service.cancel(created.order.id)
		expect(result.kind).toBe("cancelled")
		expect(order.status).toBe("cancelled")
		expect(order.commitment).toBeNull()
		expect((await store.get(order.id))?.status).toBe("cancelled")
	})

	it("treats an entry the orderbook no longer knows as already cancelled", async () => {
		const client = fakeClient([], [{ kind: "rejected", code: "UNKNOWN_ORDER", message: "gone" }])
		const { service } = makeService(client)
		const created = await service.create(REQUEST)

		const { order } = await service.cancel(created.order.id)
		expect(order.status).toBe("cancelled")
		expect(order.commitment).toBeNull()
		expect(order.lastError).toBeNull()
	})

	it("re-signs once on a timestamp the server would not take", async () => {
		const client = fakeClient([], [{ kind: "rejected", code: "SIGNATURE_REUSED", message: "same second" }])
		let cancels = 0
		const inner = client.cancelOrder
		client.cancelOrder = async (params) => {
			cancels += 1
			return inner(params)
		}
		const { service } = makeService(client)
		const created = await service.create(REQUEST)

		const { result } = await service.cancel(created.order.id)
		expect(cancels).toBe(2)
		expect(result.kind).toBe("cancelled")
	})

	it("stays cancelled locally even when the orderbook refuses, with the refusal on the row", async () => {
		const client = fakeClient([], [{ kind: "rejected", code: "SOLVER_MISMATCH", message: "wrong key" }])
		const { service } = makeService(client)
		const created = await service.create(REQUEST)

		const { order } = await service.cancel(created.order.id)
		expect(order.status).toBe("cancelled")
		expect(order.lastError).toBe("SOLVER_MISMATCH: wrong key")
	})

	it("refuses an id it does not know", async () => {
		const { service } = makeService(fakeClient([]))
		await expect(service.cancel("nope")).rejects.toThrow(LimitOrderValidationError)
	})
})
