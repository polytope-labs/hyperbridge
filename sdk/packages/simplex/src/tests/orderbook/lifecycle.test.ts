import { afterEach, describe, expect, it, vi } from "vitest"
import type { HexString } from "@hyperbridge/sdk"
import { OrderbookRequestError } from "@/orderbook/client"
import { LimitOrderLifecycle } from "@/orderbook/lifecycle"
import type { CancelOrderResult, MessageRejectionCode, SubmitOrderResult } from "@/orderbook/types"
import {
	CREATE_REQUEST as REQUEST,
	fakeClient,
	heartbeatKey,
	limitOrderService as makeService,
	ORDERBOOK_FIXTURES,
	postedOrder,
	settleFill,
} from "../helpers/limit-orders"

const { ONE, HEARTBEAT_KEY } = ORDERBOOK_FIXTURES

/** Past every grace period, for a reconciliation that should treat a row as settled. */
function later(): Date {
	return new Date(Date.now() + 10 * 60 * 1000)
}

/** An ISO stamp `secs` from now, which is how the orderbook reports an expiry. */
function inSeconds(secs: number): string {
	return new Date(Date.now() + secs * 1000).toISOString()
}

/** A client that also records the entries it was asked to cancel. */
function countingClient(...args: Parameters<typeof fakeClient>) {
	const client = fakeClient(...args)
	const cancelled: string[] = []
	const inner = client.cancelOrder
	client.cancelOrder = async (params) => {
		cancelled.push(params.commitment)
		return inner(params)
	}
	return Object.assign(client, { cancelled })
}

describe("heartbeat", () => {
	it("says nothing to an orderbook that has never taken an order from us", async () => {
		// A solver the orderbook has not met can only be answered `UNKNOWN_SOLVER`.
		const client = fakeClient([])
		const { service } = makeService(client)

		expect(await service.heartbeat()).toBeNull()
		expect(client.heartbeats).toHaveLength(0)
	})

	it("signs one once an order is posted", async () => {
		const client = fakeClient([])
		const { service } = makeService(client)
		await service.create(REQUEST)

		expect(await service.heartbeat()).toMatchObject({ kind: "accepted", status: "ACTIVE" })
		expect(client.heartbeats).toHaveLength(1)
	})

	it("goes out on the back of a posting the orderbook has not surfaced", async () => {
		// A new solver stays suspended until it is heard from, and the posting that
		// made it known is what makes the heartbeat answerable.
		const client = fakeClient([{ kind: "accepted", order: postedOrder(), surfaced: false }])
		const { service } = makeService(client)
		await service.create(REQUEST)

		expect(client.heartbeats).toHaveLength(1)
	})

	it("re-signs on a later second when the server has already seen this one", async () => {
		const client = fakeClient([])
		client.heartbeatResults = [{ kind: "rejected", code: "SIGNATURE_REUSED", message: "same second" }]
		const { service } = makeService(client)
		await service.create(REQUEST)

		expect(await service.heartbeat()).toMatchObject({ kind: "accepted" })
		expect(client.heartbeats).toHaveLength(2)
		expect(client.heartbeats[1]).toBeGreaterThan(client.heartbeats[0])
	})

	it("does not retry a refusal a later timestamp cannot fix", async () => {
		const client = fakeClient([])
		client.heartbeatResults = [{ kind: "rejected", code: "SOLVER_MISMATCH", message: "wrong key" }]
		const { service } = makeService(client)
		await service.create(REQUEST)

		expect(await service.heartbeat()).toMatchObject({ kind: "rejected", code: "SOLVER_MISMATCH" })
		expect(client.heartbeats).toHaveLength(1)
	})

	it("asks half as often as the server requires, so one lost request is not a suspension", async () => {
		const { service } = makeService(fakeClient([]))
		expect(await service.heartbeatIntervalMs()).toBe(30_000)
	})
})

describe("the heartbeat key", () => {
	afterEach(() => vi.useRealTimers())

	/** A posted order, with the heartbeat key authorised the way reconciliation does it. */
	const authorised = async (client = fakeClient([])) => {
		const { service } = makeService(client, undefined, {}, () => 0n, undefined, undefined, undefined, heartbeatKey)
		await service.create(REQUEST)
		await service.authorizeHeartbeatSigner()
		client.heartbeatSignatures.length = 0
		return { client, service }
	}

	const refusal = (code: MessageRejectionCode) => ({ kind: "rejected" as const, code, message: code })

	it("signs heartbeats once the main key has authorised it", async () => {
		const { client, service } = await authorised()

		expect(client.authorizations).toEqual([HEARTBEAT_KEY])
		await service.heartbeat()
		await service.heartbeat()
		expect(client.heartbeatSignatures).toEqual(["0xbeat", "0xbeat"])
		expect(client.authorizations).toHaveLength(1)
	})

	it("is not authorised again while its authorisation holds", async () => {
		const { client, service } = await authorised()
		await service.authorizeHeartbeatSigner()
		expect(client.authorizations).toHaveLength(1)
	})

	it("is authorised again a few ticks before it lapses", async () => {
		const { client, service } = await authorised()
		vi.useFakeTimers({ now: Date.now() + 7200_000 - 60_000 })

		await service.heartbeat()
		await vi.waitFor(() => expect(client.authorizations).toHaveLength(2))
		expect(client.heartbeatSignatures).toEqual(["0xbeat"])
	})

	it("never holds a heartbeat up behind a slow renewal", async () => {
		const { client, service } = await authorised()
		vi.useFakeTimers({ now: Date.now() + 7200_000 - 60_000 })
		client.authorizeHeartbeatSigner = () => new Promise(() => {})

		await service.heartbeat()
		expect(client.heartbeatSignatures).toEqual(["0xbeat"])
	})

	it("leaves a lapsed key to reconciliation rather than renewing it every tick", async () => {
		const { client, service } = await authorised()
		vi.useFakeTimers({ now: Date.now() + 7200_000 + 1_000 })
		let tries = 0
		client.authorizeHeartbeatSigner = async () => {
			tries += 1
			throw new OrderbookRequestError("timed out")
		}

		await service.heartbeat()
		await service.heartbeat()
		expect(client.heartbeatSignatures).toEqual(["0xsig", "0xsig"])
		expect(tries).toBe(0)
	})

	it("is not kept when the orderbook says it has already lapsed", async () => {
		const client = fakeClient([])
		client.authorizationResults = [
			{ kind: "authorized", signer: HEARTBEAT_KEY, authorizedUntil: new Date(Date.now() - 1_000).toISOString() },
		]
		const { service } = await authorised(client)

		await service.heartbeat()
		await service.heartbeat()
		expect(client.heartbeatSignatures).toEqual(["0xsig", "0xsig"])
		expect(client.authorizations).toHaveLength(1)
	})

	it("leaves the main key signing on an orderbook that predates it", async () => {
		const client = fakeClient([])
		client.heartbeatSignersSupported = false
		const { service } = await authorised(client)

		expect(client.authorizations).toEqual([])
		await service.heartbeat()
		expect(client.heartbeatSignatures).toEqual(["0xsig"])
	})

	it("leaves the main key signing until a solver is validated, and tries again on reconciliation", async () => {
		const client = fakeClient([])
		client.authorizationResults = [refusal("SOLVER_NOT_VALIDATED")]
		const { service } = await authorised(client)

		await service.heartbeat()
		expect(client.heartbeatSignatures).toEqual(["0xsig"])

		await service.authorizeHeartbeatSigner()
		await service.heartbeat()
		expect(client.authorizations).toHaveLength(2)
		expect(client.heartbeatSignatures).toEqual(["0xsig", "0xbeat"])
	})

	it("hands a lapsed key's heartbeat to the main key and authorises it again", async () => {
		const client = fakeClient([])
		const { service } = await authorised(client)
		client.heartbeatResults = [refusal("HEARTBEAT_SIGNER_EXPIRED")]

		expect(await service.heartbeat()).toMatchObject({ kind: "accepted" })
		expect(client.heartbeatSignatures).toEqual(["0xbeat", "0xsig"])
		await vi.waitFor(() => expect(client.authorizations).toHaveLength(2))

		await service.heartbeat()
		expect(client.heartbeatSignatures.at(-1)).toBe("0xbeat")
	})

	it.each(["SOLVER_MISMATCH", "BAD_SIGNATURE", "SOLVER_NOT_VALIDATED"] as const)(
		"hands the heartbeat to the main key on %s and leaves the key to reconciliation",
		async (code) => {
			const client = fakeClient([])
			const { service } = await authorised(client)
			client.heartbeatResults = [refusal(code)]

			expect(await service.heartbeat()).toMatchObject({ kind: "accepted" })
			await service.heartbeat()
			// Another process holding the solver's key would take it straight back, so nothing is paid here.
			expect(client.heartbeatSignatures).toEqual(["0xbeat", "0xsig", "0xsig"])
			expect(client.authorizations).toHaveLength(1)

			await service.authorizeHeartbeatSigner()
			await service.heartbeat()
			expect(client.heartbeatSignatures.at(-1)).toBe("0xbeat")
		},
	)

	it("keeps a held key when a renewal is refused only for its timestamp", async () => {
		const client = fakeClient([])
		const { service } = await authorised(client)
		vi.useFakeTimers({ now: Date.now() + 7200_000 - 60_000 })
		client.authorizationResults = [refusal("SIGNATURE_REUSED")]

		await service.heartbeat()
		await vi.waitFor(() => expect(client.authorizations).toHaveLength(2))
		await service.heartbeat()
		expect(client.heartbeatSignatures).toEqual(["0xbeat", "0xbeat"])
	})

	it("starts renewing no earlier than half way through a short TTL", async () => {
		const client = fakeClient([])
		// A 120 second TTL against a 30 second tick: five ticks would cover all of it.
		client.heartbeatSignerTtlSecs = async () => 120
		client.authorizationResults = [
			{
				kind: "authorized",
				signer: HEARTBEAT_KEY,
				authorizedUntil: new Date(Date.now() + 120_000).toISOString(),
			},
		]
		const { service } = await authorised(client)

		await service.heartbeat()
		await service.heartbeat()
		expect(client.heartbeatSignatures).toEqual(["0xbeat", "0xbeat"])
		expect(client.authorizations).toHaveLength(1)
	})

	it("asks an older orderbook about heartbeat keys once per limits read, not every reconciliation", async () => {
		const client = fakeClient([])
		client.heartbeatSignersSupported = false
		let reads = 0
		const inner = client.heartbeatSignerTtlSecs.bind(client)
		client.heartbeatSignerTtlSecs = () => {
			reads += 1
			return inner()
		}
		const { service } = await authorised(client)

		await service.authorizeHeartbeatSigner()
		await service.authorizeHeartbeatSigner()
		expect(reads).toBe(1)
		expect(client.authorizations).toEqual([])
	})

	it("never costs a heartbeat when the authorisation gets no answer", async () => {
		const client = fakeClient([])
		const { service } = await authorised(client)
		client.heartbeatResults = [refusal("HEARTBEAT_SIGNER_EXPIRED")]
		client.authorizeHeartbeatSigner = async () => {
			throw new OrderbookRequestError("timed out")
		}

		expect(await service.heartbeat()).toMatchObject({ kind: "accepted" })
		expect(client.heartbeatSignatures).toEqual(["0xbeat", "0xsig"])
	})
})

describe("the operator's own expiry", () => {
	/** An order expiring in an hour, and the clock wound past it. */
	const withExpiry = async (results: SubmitOrderResult[] = []) => {
		const client = countingClient(results)
		const { service, store } = makeService(client)
		const created = await service.create({ ...REQUEST, ttlSecs: 3600 })
		return { client, service, store, id: created.order.id, after: new Date(Date.now() + 2 * 3600 * 1000) }
	}

	it("withdraws an order that has outlived it", async () => {
		// The matcher already refuses an expired order, so a posting left up
		// advertises depth no swapper could ever draw on.
		const { client, service, store, id, after } = await withExpiry()

		expect(await service.expireStale(after)).toBe(1)
		const order = await store.get(id)
		expect(order?.status).toBe("expired")
		expect(order?.commitment).toBeNull()
		expect(client.cancelled).toEqual(["0xabc"])
	})

	it("reports the expiry, so the bids the order priced are retracted", async () => {
		const { service, id, after } = await withExpiry()
		const events: Array<{ kind: string; id: string; status: string }> = []
		service.listen((event) => events.push({ kind: event.kind, id: event.order.id, status: event.order.status }))

		await service.expireStale(after)

		expect(events).toEqual([{ kind: "expired", id, status: "expired" }])
	})

	it("neither overwrites nor reports an order cancelled while its entry came down", async () => {
		const { client, service, store, id, after } = await withExpiry()
		const events: string[] = []
		service.listen((event) => events.push(event.kind))
		const inner = client.cancelOrder
		client.cancelOrder = async (params) => {
			await store.setStatus(id, "cancelled")
			return inner(params)
		}

		await service.expireStale(after)

		expect((await store.get(id))?.status).toBe("cancelled")
		expect(events).toEqual([])
	})

	it("leaves an order whose expiry has not come", async () => {
		const { client, service, store, id } = await withExpiry()

		expect(await service.expireStale()).toBe(0)
		expect((await store.get(id))?.status).toBe("open")
		expect(client.cancelled).toEqual([])
	})

	it("puts nothing back once the order has expired", async () => {
		// Nothing renews a posting, so the only way a dead order could come back is
		// reconciliation, and the sweep has already closed the row against it.
		const { client, service, store, id, after } = await withExpiry([
			{ kind: "accepted", order: postedOrder({ expiresAt: inSeconds(60) }), surfaced: true },
		])

		await service.expireStale(after)
		await service.reconcile(after)
		expect((await store.get(id))?.status).toBe("expired")
		expect(client.submitted).toEqual(["0x00"])
	})

	it("does not expire an order the operator cancelled since the pass listed it", async () => {
		// Reconciliation reaches `retire` through `repost` from a snapshot, and a cancel
		// can land between the two. The expiry must not overwrite it.
		const { service, store, id } = await withExpiry()
		const listed = (await store.get(id))!
		await service.cancel(id)

		await service.repost({ ...listed, commitment: null, expiresAt: "2020-01-01T00:00:00.000Z" })
		expect((await store.get(id))?.status).toBe("cancelled")
	})

	it("is never put back by reconciliation, whichever clock got there first", async () => {
		// The sweep runs on the renewal clock and reconciliation on its own, so an
		// expired order is reachable by a repost before anything has swept it.
		const client = countingClient([])
		const { service, store } = makeService(client)
		const created = await service.create(REQUEST)
		await service.cancel(created.order.id)
		await store.create({ ...created.order, id: "gone", expiresAt: "2020-01-01T00:00:00.000Z" })

		expect(await service.reconcile(later())).toEqual({ cancelled: 0, reposted: 0, underFunded: 0 })
		expect((await store.get("gone"))?.status).toBe("expired")
		// Only the create; reconciliation posted nothing.
		expect(client.submitted).toEqual(["0x00"])
	})

	it("is put back by reconciliation while it is still live", async () => {
		const client = countingClient([])
		const { service, store } = makeService(client)
		const created = await service.create(REQUEST)

		expect(await service.reconcile(later())).toMatchObject({ reposted: 1 })
		expect((await store.get(created.order.id))?.status).toBe("open")
		expect(client.submitted).toEqual(["0x00", "0x01"])
	})

	it("is never put back by a fill that settles after it expired", async () => {
		const client = countingClient([])
		const { service, store } = makeService(client)
		const created = await service.create(REQUEST)
		await store.create({ ...created.order, id: "late", expiresAt: "2020-01-01T00:00:00.000Z" })

		const settled = await settleFill(service, "late", 500_000n * ONE)
		expect(settled?.status).toBe("expired")
		expect(settled?.commitment).toBeNull()
		expect(client.submitted).toEqual(["0x00"])
	})

	it("treats an expiry it cannot read as no expiry at all", async () => {
		// `create` refuses one it cannot parse, so this is a row from before that
		// check existed. The sweep must not guess at it either way.
		const client = countingClient([])
		const { service, store } = makeService(client)
		const created = await service.create(REQUEST)
		await store.create({ ...created.order, id: "unreadable", expiresAt: "whenever" })

		expect(await service.expireStale()).toBe(0)
		expect((await store.get("unreadable"))?.status).toBe("open")
	})
})

describe("reconciliation", () => {
	afterEach(() => vi.useRealTimers())

	const accepted = (commitment: HexString): SubmitOrderResult => ({
		kind: "accepted",
		order: postedOrder({ commitment }),
		surfaced: true,
	})

	/** Holds the next op at its signature until released, as a remote signer with no deadline can. */
	const signingHeld = (service: ReturnType<typeof makeService>["service"]) => {
		// The contract service is private.
		const contracts = (service as any).contractService
		const prepare = contracts.prepareLimitOrderUserOp
		const held = { reached: false, release: () => {} }
		contracts.prepareLimitOrderUserOp = (params: unknown) =>
			new Promise((resolve) => {
				contracts.prepareLimitOrderUserOp = prepare
				held.reached = true
				held.release = () => resolve(prepare(params))
			})
		return held
	}

	it("cancels an orderbook entry no limit order here owns", async () => {
		// Orphaned by a crash, or by a local cancel whose request never landed.
		const client = countingClient([])
		client.entries = [postedOrder({ commitment: "0xdead" as HexString })]
		const { service } = makeService(client)

		expect(await service.reconcile()).toEqual({ cancelled: 1, reposted: 0, underFunded: 0 })
		expect(client.cancelled).toHaveLength(1)
	})

	it("posts a limit order again when its entry has gone", async () => {
		const client = countingClient([])
		const { service } = makeService(client)
		await service.create(REQUEST)

		// From later on: a row touched moments ago has a posting in flight.
		expect(await service.reconcile(later())).toEqual({ cancelled: 0, reposted: 1, underFunded: 0 })
		// No cancel first: the entry the orderbook would be asked about is the one
		// it has just said it does not have.
		expect(client.cancelled).toHaveLength(0)
		expect(client.submitted).toEqual(["0x00", "0x01"])
	})

	it("leaves an order alone while its entry is where it should be", async () => {
		const client = countingClient([])
		const { service } = makeService(client)
		await service.create(REQUEST)
		client.entries = [postedOrder()]

		expect(await service.reconcile()).toEqual({ cancelled: 0, reposted: 0, underFunded: 0 })
		expect(client.submitted).toEqual(["0x00"])
	})

	it("surfaces a posting the orderbook cut down, without reposting it", async () => {
		const client = countingClient([])
		const { service, store } = makeService(client)
		const created = await service.create(REQUEST)
		client.entries = [postedOrder({ resized: true, advertisedSize: "1" })]

		expect(await service.reconcile()).toMatchObject({ reposted: 0, underFunded: 1 })
		const order = await store.get(created.order.id)
		expect(order?.status).toBe("open")
		expect(order?.lastError).toMatch(/^UNDER_FUNDED: the orderbook is advertising 1 /)
		expect(client.submitted).toEqual(["0x00"])
	})

	it("surfaces a posting a balance cycle found the solver cannot cover", async () => {
		const client = countingClient([])
		const { service, store } = makeService(client)
		const created = await service.create(REQUEST)
		client.entries = [postedOrder({ backed: false, validatedAt: "2026-09-16T10:00:00.000Z" })]

		expect(await service.reconcile()).toMatchObject({ underFunded: 1 })
		expect((await store.get(created.order.id))?.lastError).toMatch(/balance does not cover this posting/)
	})

	it("says nothing about a posting no cycle has reached yet", async () => {
		// `backed` is false before any balance has been read, and the posting
		// surfaces at its full size meanwhile, so a fresh one would otherwise be
		// reported as under-funded within seconds of going up.
		const client = countingClient([])
		const { service, store } = makeService(client)
		const created = await service.create(REQUEST)
		client.entries = [postedOrder({ backed: false, validatedAt: null })]

		expect(await service.reconcile()).toEqual({ cancelled: 0, reposted: 0, underFunded: 0 })
		expect((await store.get(created.order.id))?.lastError).toBeNull()
	})

	it("waits out a repost that is still in flight rather than posting a second entry", async () => {
		const client = countingClient([])
		const { service, store } = makeService(client)
		const created = await service.create(REQUEST)
		await store.setStatus(created.order.id, "resizing")

		expect(await service.reconcile()).toMatchObject({ reposted: 0 })
		expect(client.submitted).toEqual(["0x00"])
	})

	it("waits out a posting that has not answered yet, whatever opened the window", async () => {
		// A create posts after its insert and a renewal posts after its cancel, and
		// both leave a live row with no entry to find. Reading that as one to put
		// back is how two entries end up behind one liability.
		const client = countingClient([])
		const { service } = makeService(client)
		await service.create(REQUEST)

		expect(await service.reconcile()).toEqual({ cancelled: 0, reposted: 0, underFunded: 0 })
		expect(client.submitted).toEqual(["0x00"])
	})

	it("does not reopen an order the operator cancelled while a post that then failed was in flight", async () => {
		// A failure the orderbook could not decide leaves the order open to be posted again,
		// but only if nothing else has closed it since: the cancel owns the row.
		const client = fakeClient([])
		const { service, store } = makeService(client)
		client.submitOrder = async () => {
			const [created] = await store.list()
			await service.cancel(created.id)
			throw new OrderbookRequestError("connect ECONNREFUSED")
		}

		const { order, result } = await service.create(REQUEST)

		expect(result).toMatchObject({ kind: "failed", retryable: true })
		expect(order.status).toBe("cancelled")
		expect((await store.get(order.id))?.status).toBe("cancelled")
		expect(order.lastError).toBeNull()
		// Nothing is left to post again.
		expect(await service.reconcile(later())).toEqual({ cancelled: 0, reposted: 0, underFunded: 0 })
		expect(client.submitted).toEqual([])
	})

	it("leaves an entry posted while it paged the orderbook to the order that posted it", async () => {
		const client = countingClient([])
		const { service, store } = makeService(client)
		// The walk is under way when the order is created, and its last page lists the new entry.
		client.myOrders = async () => {
			await new Promise((resolve) => setTimeout(resolve, 0))
			await service.create(REQUEST)
			return { orders: [postedOrder()], status: "ACTIVE" }
		}

		expect(await service.reconcile()).toEqual({ cancelled: 0, reposted: 0, underFunded: 0 })
		expect(client.cancelled).toEqual([])
		expect((await store.list())[0]).toMatchObject({ status: "open", commitment: "0xabc" })
	})

	it("leaves an entry alone while the answer to the posting behind it is still on its way", async () => {
		const client = countingClient([])
		const { service, store } = makeService(client)
		let answer = () => {}
		client.submitOrder = () =>
			new Promise((resolve) => {
				answer = () => resolve({ kind: "accepted", order: postedOrder(), surfaced: true })
				client.entries = [postedOrder()]
			})
		const creating = service.create(REQUEST)
		await vi.waitFor(() => expect(client.entries).toHaveLength(1))

		expect(await service.reconcile()).toEqual({ cancelled: 0, reposted: 0, underFunded: 0 })
		answer()
		await creating
		expect(client.cancelled).toEqual([])
		expect((await store.list())[0]).toMatchObject({ status: "open", commitment: "0xabc" })
	})

	it("leaves up only the entry a posting on its way sent, and puts right the rest of the pass", async () => {
		vi.useFakeTimers({ toFake: ["Date"] })
		const client = countingClient([])
		const { service, store } = makeService(client)
		let answer = () => {}
		const answers: Array<() => Promise<SubmitOrderResult>> = [
			// Taken, and the answer lost on its way back: the row does not say what is up.
			async () => {
				client.entries = [postedOrder({ commitment: "0xa1" })]
				throw new OrderbookRequestError("socket hang up")
			},
			// Still on its way when the pass runs, and listed already. `0xabc` is what the op hashed to.
			() =>
				new Promise((resolve) => {
					client.entries.push(postedOrder())
					answer = () => resolve(accepted("0xabc"))
				}),
			async () => accepted("0xa2"),
		]
		client.submitOrder = () => answers.shift()!()
		const { order: lost } = await service.create({ ...REQUEST, ttlSecs: 3600 })
		expect(await store.get(lost.id)).toMatchObject({ status: "open", commitment: null })

		// The first order's entry is not the one the second order's posting sent, so it is
		// nobody's: it comes down, and the first order goes up once, in the same pass.
		vi.setSystemTime(later())
		const creating = service.create(REQUEST)
		await vi.waitFor(() => expect(answers).toHaveLength(1))
		expect(await service.reconcile()).toEqual({ cancelled: 1, reposted: 1, underFunded: 0 })
		expect(client.cancelled).toEqual(["0xa1"])
		expect(await store.get(lost.id)).toMatchObject({ status: "open", commitment: "0xa2" })

		answer()
		expect((await creating).order).toMatchObject({ status: "open", commitment: "0xabc" })
		expect(client.cancelled).toEqual(["0xa1"])
	})

	it("withdraws an entry a cancelled order kept in every pass, and holds no other order back for it", async () => {
		const unanswered: CancelOrderResult = { kind: "failed", message: "socket hang up" }
		const client = countingClient(
			[
				accepted("0xa1"),
				accepted("0xb1"),
				{ kind: "failed", code: "REQUEST_FAILED", message: "socket hang up", retryable: true },
				accepted("0xb2"),
			],
			// The operator's cancel, the fill's withdrawal of its old entry, then each pass's try.
			[unanswered, { kind: "cancelled", commitment: "0xb1" }, unanswered, unanswered],
		)
		const { service, store } = makeService(client)
		const { order: withdrawn } = await service.create(REQUEST)
		const { order: filled } = await service.create(REQUEST)
		// The operator's cancel gets no answer, so the row keeps the entry, and the entry is still up.
		await service.cancel(withdrawn.id)
		client.entries = [postedOrder({ commitment: "0xa1" })]
		expect(await store.get(withdrawn.id)).toMatchObject({ status: "cancelled", commitment: "0xa1" })
		// A fill's repost of the other order then fails on its way in: a live row with nothing posted.
		await settleFill(service, filled.id, 500_000n * ONE)
		expect(await store.get(filled.id)).toMatchObject({ status: "open", commitment: null })
		client.cancelled.length = 0

		// The kept entry went up before the cancel, so it is no posting still to come.
		expect(await service.reconcile()).toMatchObject({ reposted: 0 })
		expect(client.cancelled).toEqual(["0xa1"])

		// It still will not come down, and it is the cancelled order's, so the other goes up.
		expect(await service.reconcile(later())).toMatchObject({ reposted: 1 })
		expect(client.cancelled).toEqual(["0xa1", "0xa1"])
		expect(await store.get(filled.id)).toMatchObject({ status: "open", commitment: "0xb2" })
	})

	it("holds back an order whose answer was lost while an entry that may be its own will not come down", async () => {
		const client = countingClient([], [{ kind: "failed", message: "socket hang up" }])
		const { service, store } = makeService(client)
		// Taken, and the answer lost on its way back: the row does not say what is up.
		const submit = client.submitOrder
		client.submitOrder = async () => {
			client.submitOrder = submit
			client.entries = [postedOrder({ commitment: "0xa1" })]
			throw new OrderbookRequestError("socket hang up")
		}
		const { order } = await service.create(REQUEST)
		expect(order).toMatchObject({ status: "open", commitment: null })

		// Posted again now, the order would have two entries until the first came down.
		expect(await service.reconcile(later())).toMatchObject({ reposted: 0 })
		expect(client.submitted).toEqual([])

		expect(await service.reconcile(later())).toMatchObject({ reposted: 1 })
		expect(client.cancelled).toEqual(["0xa1", "0xa1"])
		expect(await store.get(order.id)).toMatchObject({ status: "open", commitment: "0xabc" })
	})

	it("does not post an order a second time while its first posting is still being signed", async () => {
		const client = countingClient([])
		const { service } = makeService(client)
		const signature = signingHeld(service)
		const creating = service.create(REQUEST)
		await vi.waitFor(() => expect(signature.reached).toBe(true))

		// Long enough for the row to read as stranded, were its posting not still under way.
		expect(await service.reconcile(later())).toEqual({ cancelled: 0, reposted: 0, underFunded: 0 })
		expect(client.submitted).toEqual([])

		signature.release()
		expect((await creating).order).toMatchObject({ status: "open", commitment: "0xabc", orderNonce: "0" })
		expect(client.submitted).toEqual(["0x00"])
	})

	it("does not post an order again while a fill's repost of it is still being signed", async () => {
		const client = countingClient([accepted("0xa1"), accepted("0xa2")])
		const { service, store } = makeService(client)
		const { order } = await service.create(REQUEST)
		// The old entry is down by then, so the orderbook lists nothing for the order.
		const signature = signingHeld(service)
		const resizing = settleFill(service, order.id, 500_000n * ONE)
		await vi.waitFor(() => expect(signature.reached).toBe(true))
		expect(client.cancelled).toEqual(["0xa1"])

		expect(await service.reconcile(later())).toEqual({ cancelled: 0, reposted: 0, underFunded: 0 })
		expect(client.submitted).toEqual(["0x00"])

		signature.release()
		await resizing
		expect(client.submitted).toEqual(["0x00", "0x01"])
		expect(await store.get(order.id)).toMatchObject({ status: "open", commitment: "0xa2", orderNonce: "1" })
	})

	it("still posts an order again in a pass that found the owner of an entry posted meanwhile", async () => {
		vi.useFakeTimers({ toFake: ["Date"] })
		const client = countingClient([
			{ kind: "accepted", order: postedOrder({ commitment: "0xa1" }), surfaced: true },
			{ kind: "accepted", order: postedOrder({ commitment: "0xb1" }), surfaced: true },
			{ kind: "accepted", order: postedOrder({ commitment: "0xa2" }), surfaced: true },
		])
		const { service, store } = makeService(client)
		const { order: dropped } = await service.create(REQUEST)
		vi.setSystemTime(later())
		// Posted and answered during the walk, which no longer lists the first order's entry.
		client.myOrders = async () => {
			await new Promise((resolve) => setTimeout(resolve, 0))
			await service.create(REQUEST)
			return { orders: [postedOrder({ commitment: "0xb1" })], status: "ACTIVE" }
		}

		expect(await service.reconcile()).toEqual({ cancelled: 0, reposted: 1, underFunded: 0 })
		expect(client.cancelled).toEqual([])
		expect((await store.get(dropped.id))?.commitment).toBe("0xa2")
	})

	it("does not post an order a second time when it was reposted while the orderbook was paged", async () => {
		const client = countingClient([])
		const { service, store } = makeService(client)
		const { order } = await service.create(REQUEST)
		client.myOrders = async () => {
			await new Promise((resolve) => setTimeout(resolve, 0))
			await store.setPosting(order.id, {
				commitment: "0xdef" as HexString,
				bookExpiresAt: null,
				bookPrice: null,
				orderNonce: "1",
				entryPoint: null,
				status: "open",
				lastError: null,
			})
			return { orders: [postedOrder({ commitment: "0xdef" as HexString })], status: "ACTIVE" }
		}

		expect(await service.reconcile(later())).toEqual({ cancelled: 0, reposted: 0, underFunded: 0 })
		expect(client.cancelled).toEqual([])
		expect(client.submitted).toEqual(["0x00"])
	})

	it("does not put back a posting the operator cancelled while it paged the orderbook", async () => {
		// The pass snapshots the row as open, then awaits the orderbook's entries. A
		// cancel that lands inside that window owns the row; writing the snapshot back
		// would undo it and re-post the entry.
		const client = countingClient([])
		const { service, store } = makeService(client)
		const { order } = await service.create(REQUEST)
		client.entries = [postedOrder({ resized: true, advertisedSize: "1" })]

		const paged = client.myOrders.bind(client)
		let cancelled = false
		client.myOrders = async () => {
			if (!cancelled) {
				cancelled = true
				// Let `live()` take its snapshot first, then cancel: the cancel must
				// land inside the paging window, on a row reconciliation listed as open.
				await new Promise((resolve) => setTimeout(resolve, 0))
				await service.cancel(order.id)
			}
			return paged()
		}

		expect(await service.reconcile()).toMatchObject({ cancelled: 0, reposted: 0, underFunded: 0 })
		expect((await store.get(order.id))?.status).toBe("cancelled")

		// A later pass finds the entry nothing here owns and withdraws it, but the
		// cancelled order is never posted again.
		const before = client.submitted.length
		await service.reconcile(later())
		expect(client.submitted).toHaveLength(before)
	})
})

/**
 * The three clocks against one order, in the sequence a live filler puts them
 * in. Each one leaves the order in the state the next one reads, and the pair
 * that can fight over a single liability is a repost and a reconciliation.
 */
describe("a posting through a fill and a reconciliation", () => {
	it("ends with one entry on the book and nothing to repair", async () => {
		const client = countingClient([
			{ kind: "accepted", order: postedOrder({ commitment: "0xa1", expiresAt: inSeconds(60) }), surfaced: true },
			{ kind: "accepted", order: postedOrder({ commitment: "0xa2", expiresAt: inSeconds(60) }), surfaced: true },
			{ kind: "accepted", order: postedOrder({ commitment: "0xa3", expiresAt: inSeconds(3600) }), surfaced: true },
		])
		const { service, store } = makeService(client)
		const { order } = await service.create(REQUEST)

		// A fill takes 500,000 of the 1,500,000 cNGN offered, and the rest goes back
		// up at its new size.
		const resized = (await settleFill(service, order.id, 500_000n * ONE))!
		expect(resized.commitment).toBe("0xa2")
		expect(resized.remaining).toBe((1_000_000n * ONE).toString())

		// Two postings, each a fresh op on a fresh nonce, and the first cancelled
		// before its replacement went up. Nothing renews the second: it stands until
		// the order's own ttl runs out.
		expect(client.submitted).toEqual(["0x00", "0x01"])
		expect(resized.orderNonce).toBe("1")
		expect(client.cancelled).toEqual(["0xa1"])

		// The orderbook now holds exactly what the row says it does.
		client.entries = [postedOrder({ commitment: "0xa2", quotedAmount: resized.remaining })]
		expect(await service.reconcile()).toEqual({ cancelled: 0, reposted: 0, underFunded: 0 })
		expect(client.submitted).toHaveLength(2)
		expect((await store.get(order.id))?.status).toBe("open")
	})

	it("has the fill wait for a reconciliation's repost of the order rather than post alongside it", async () => {
		const client = countingClient([
			{ kind: "accepted", order: postedOrder({ commitment: "0xa1" }), surfaced: true },
			{ kind: "accepted", order: postedOrder({ commitment: "0xa2" }), surfaced: true },
			{ kind: "accepted", order: postedOrder({ commitment: "0xa3" }), surfaced: true },
		])
		const { service } = makeService(client)
		const { order } = await service.create(REQUEST)

		// The entry has gone, and the repost putting it back is waiting on the orderbook's answer.
		const submit = client.submitOrder
		let asked = false
		let answer = () => {}
		client.submitOrder = (userOp) =>
			new Promise((resolve) => {
				client.submitOrder = submit
				asked = true
				answer = () => resolve(submit(userOp))
			})
		const reconciling = service.reconcile(later())
		await vi.waitFor(() => expect(asked).toBe(true))

		// A fill lands meanwhile. Reposting now would put a second entry up beside the first.
		const filling = settleFill(service, order.id, 500_000n * ONE)
		await new Promise((resolve) => setTimeout(resolve, 0))
		expect(client.cancelled).toEqual([])
		expect(client.submitted).toEqual(["0x00"])

		answer()
		expect(await reconciling).toMatchObject({ reposted: 1 })
		// The repost's entry went up alone, and the fill took it down before posting its own.
		expect(await filling).toMatchObject({
			status: "open",
			commitment: "0xa3",
			remaining: (1_000_000n * ONE).toString(),
		})
		expect(client.submitted).toEqual(["0x00", "0x01", "0x02"])
		expect(client.cancelled).toEqual(["0xa2"])
	})
})

describe("LimitOrderLifecycle", () => {
	afterEach(() => vi.useRealTimers())

	it("runs the clocks until it is stopped", async () => {
		const client = fakeClient([])
		const { service } = makeService(client)
		await service.create(REQUEST)
		// Warms the limits cache, which the heartbeat reads to sign.
		await service.heartbeatIntervalMs()
		client.heartbeats.length = 0

		vi.useFakeTimers()
		const lifecycle = new LimitOrderLifecycle(service, { reconcileIntervalSecs: 300, reconcileTallies: async () => 0 })
		await lifecycle.start()

		await vi.advanceTimersByTimeAsync(60_000)
		expect(client.heartbeats).toHaveLength(2)

		lifecycle.stop()
		await vi.advanceTimersByTimeAsync(300_000)
		expect(client.heartbeats).toHaveLength(2)
	})

	it("authorises the heartbeat key on the way up", async () => {
		const client = fakeClient([])
		const { service } = makeService(client, undefined, {}, () => 0n, undefined, undefined, undefined, heartbeatKey)
		await service.create(REQUEST)

		const lifecycle = new LimitOrderLifecycle(service, {
			reconcileIntervalSecs: 300,
			reconcileTallies: async () => 0,
		})
		await lifecycle.start()
		await vi.waitFor(() => expect(client.authorizations).toHaveLength(1))
		lifecycle.stop()
	})

	it("reconciles on the way up rather than waiting out the first interval", async () => {
		const client = fakeClient([])
		const { service } = makeService(client)
		await service.create(REQUEST)
		let walks = 0
		const inner = client.myOrders.bind(client)
		client.myOrders = async () => {
			walks += 1
			return inner()
		}

		const lifecycle = new LimitOrderLifecycle(service, { reconcileIntervalSecs: 300, reconcileTallies: async () => 0 })
		await lifecycle.start()
		lifecycle.stop()

		await vi.waitFor(() => expect(walks).toBe(1))
	})

	it("brings the tallies in line before it reconciles, on the way up and on every tick after", async () => {
		const { service } = makeService(fakeClient([]))
		const passes: string[] = []
		const reconcile = service.reconcile.bind(service)
		service.reconcile = async (now) => {
			passes.push("reconcile")
			return reconcile(now)
		}

		vi.useFakeTimers()
		const lifecycle = new LimitOrderLifecycle(service, {
			reconcileIntervalSecs: 300,
			// Slow, so a reconciliation that did not wait for it would be seen first.
			reconcileTallies: async () => {
				await new Promise((resolve) => setTimeout(resolve, 1_000))
				passes.push("tallies")
			},
		})
		await lifecycle.start()

		await vi.advanceTimersByTimeAsync(999)
		expect(passes).toEqual([])
		await vi.advanceTimersByTimeAsync(1)
		expect(passes).toEqual(["tallies", "reconcile"])

		await vi.advanceTimersByTimeAsync(300_000)
		expect(passes).toEqual(["tallies", "reconcile", "tallies", "reconcile"])

		await vi.advanceTimersByTimeAsync(300_000)
		expect(passes).toHaveLength(6)
		expect(passes.slice(4)).toEqual(["tallies", "reconcile"])
		lifecycle.stop()
	})

	it("runs each of the two passes whether or not the other one failed", async () => {
		const { service } = makeService(fakeClient([]))
		let tallies = 0
		let reconciles = 0
		service.reconcile = async () => {
			reconciles += 1
			throw new OrderbookRequestError("connect ECONNREFUSED")
		}

		vi.useFakeTimers()
		const lifecycle = new LimitOrderLifecycle(service, {
			reconcileIntervalSecs: 300,
			reconcileTallies: async () => {
				tallies += 1
				throw new Error("rpc down")
			},
		})
		await lifecycle.start()

		await vi.advanceTimersByTimeAsync(0)
		expect([tallies, reconciles]).toEqual([1, 1])

		await vi.advanceTimersByTimeAsync(300_000)
		expect([tallies, reconciles]).toEqual([2, 2])
		lifecycle.stop()
	})

	it("starts against an orderbook that is not answering", async () => {
		// The filler prices from the local limit orders either way, and the clocks
		// are what bring the postings back once it answers again.
		const client = fakeClient([])
		client.limits = async () => {
			throw new OrderbookRequestError("connect ECONNREFUSED")
		}
		const { service } = makeService(client)

		const lifecycle = new LimitOrderLifecycle(service, { reconcileIntervalSecs: 300, reconcileTallies: async () => 0 })
		await expect(lifecycle.start()).resolves.toBeUndefined()
		lifecycle.stop()
	})
})
