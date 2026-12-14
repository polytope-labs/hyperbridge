import type { HexString, TokenInfo } from "@hyperbridge/sdk"
import type { Logger } from "@/services/Logger"
import { patchRuntimeState } from "./state"
import type { EscrowRedemptionCursor, StateStore } from "./types"

/** How often the indexer is asked for new releases. */
export const ESCROW_REDEMPTION_POLL_MS = 30_000

/** Releases read per request. A poll keeps reading until a page comes back short. */
const PAGE_SIZE = 50

const RELEASES_QUERY = `query EscrowReleases($solver: String!, $chain: String!, $timestamp: BigFloat!, $ids: [String!]!, $first: Int!) {
	iOrderV3EscrowReleases(
		first: $first
		orderBy: [TIMESTAMP_ASC, ID_ASC]
		filter: {
			solver: { equalToInsensitive: $solver }
			chain: { equalTo: $chain }
			timestamp: { greaterThanOrEqualTo: $timestamp }
			id: { notIn: $ids }
		}
	) {
		nodes {
			id
			chain
			timestamp
			transactionHash
			order { commitment }
			tokens(orderBy: INDEX_ASC) { nodes { token amount } }
		}
	}
}`

interface IndexedRelease {
	id: string
	chain: string
	timestamp: string
	transactionHash: string
	order: { commitment: string } | null
	tokens: { nodes: { token: string; amount: string }[] }
}

/** An escrow released to this solver on the order's source chain. */
export interface EscrowRedemption {
	commitment: HexString
	/** The source chain, where the escrow was held. For a same-chain order, the chain it was filled on. */
	chainId: number
	tokens: TokenInfo[]
	txHash: HexString
}

/**
 * Reports the escrows released to this solver for its fills, read from the Hyperbridge indexer.
 *
 * A same-chain fill releases the escrow in the fill's own transaction. A cross-chain fill is settled
 * when Hyperbridge delivers its `RedeemEscrow` message and the source chain's gateway releases the
 * escrow, minutes or more than a day after the fill. A partial fill releases its share of the escrow,
 * so an order can be reported more than once.
 *
 * The indexer runs one process per chain, so each chain's releases are indexed at their own pace and
 * carry their source block's time. The poller therefore keeps one cursor per chain: the second of the
 * newest release it reported, and the ids it reported in that second. Several blocks can share a
 * second and are indexed one at a time, and ids within a second are in no useful order, so each read
 * takes that second again and leaves out only the ids already reported. A chain's releases are indexed
 * in block order, so nothing appears in an earlier second.
 *
 * The cursors are kept in the runtime state, so a release that landed while the solver was down is
 * reported once it is back. A cursor is saved after each page, so a stop between reporting a release
 * and saving can report it again: delivery is at-least-once.
 *
 * Call `start` once listeners are attached: the first poll reports what was released while the solver
 * was down. A stopped poller does not start again.
 */
export class EscrowRedemptionPoller {
	private timer?: NodeJS.Timeout
	private polling = false
	private stopped = false

	constructor(
		private readonly options: {
			indexerUrl: string
			solver: string
			/** The chains this solver fills on, read at every poll, so a chain added at runtime is covered. */
			chains: () => number[]
			state: StateStore
			logger: Logger
			onRedeemed: (redemption: EscrowRedemption) => void
			intervalMs?: number
			now?: () => number
		},
	) {}

	start(): void {
		if (this.timer || this.stopped) return
		void this.poll()
		this.timer = setInterval(() => void this.poll(), this.options.intervalMs ?? ESCROW_REDEMPTION_POLL_MS)
	}

	stop(): void {
		this.stopped = true
		clearInterval(this.timer)
	}

	/** Reads every chain's releases since its cursor and reports each one. Never rejects. */
	async poll(): Promise<void> {
		if (this.polling) return
		this.polling = true
		try {
			for (const chainId of new Set(this.options.chains())) await this.pollChain(String(chainId))
		} finally {
			this.polling = false
		}
	}

	private async pollChain(chain: string): Promise<void> {
		const { state, logger } = this.options
		try {
			let cursor = (await state.get()).escrowRedemptionCursors?.[chain]
			if (!cursor) {
				// A chain seen for the first time begins now: earlier releases belong to fills nobody is waiting on.
				cursor = { timestamp: String(Math.floor((this.options.now ?? Date.now)() / 1000)), ids: [] }
				await this.save(chain, cursor)
			}
			for (;;) {
				const page = await this.read(chain, cursor)
				for (const release of page) {
					cursor =
						release.timestamp === cursor.timestamp
							? { timestamp: cursor.timestamp, ids: [...cursor.ids, release.id] }
							: { timestamp: release.timestamp, ids: [release.id] }
					const order = release.order
					if (!order) continue
					logger.info(
						{ commitment: order.commitment, chain: release.chain },
						"Escrow released to this solver",
					)
					this.options.onRedeemed({
						commitment: order.commitment as HexString,
						chainId: Number(release.chain),
						tokens: release.tokens.nodes.map(({ token, amount }) => ({
							token: token as HexString,
							amount: BigInt(amount),
						})),
						txHash: release.transactionHash as HexString,
					})
				}
				if (page.length > 0) await this.save(chain, cursor)
				if (page.length < PAGE_SIZE) break
			}
		} catch (err) {
			// The next poll reads from the same cursor, so nothing is lost.
			logger.trace({ err, chain }, "Could not read escrow releases from the indexer; trying again next poll")
		}
	}

	private async save(chain: string, cursor: EscrowRedemptionCursor): Promise<void> {
		const cursors = (await this.options.state.get()).escrowRedemptionCursors ?? {}
		await patchRuntimeState(this.options.state, { escrowRedemptionCursors: { ...cursors, [chain]: cursor } })
	}

	private async read(chain: string, after: EscrowRedemptionCursor): Promise<IndexedRelease[]> {
		const response = await fetch(this.options.indexerUrl, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				query: RELEASES_QUERY,
				variables: {
					solver: this.options.solver,
					chain,
					timestamp: after.timestamp,
					ids: after.ids,
					first: PAGE_SIZE,
				},
			}),
			signal: AbortSignal.timeout(15_000),
		})
		if (!response.ok) throw new Error(`Indexer responded ${response.status}`)
		const body = (await response.json()) as {
			data?: { iOrderV3EscrowReleases?: { nodes: IndexedRelease[] } }
			errors?: { message: string }[]
		}
		if (body.errors?.length) throw new Error(body.errors.map((error) => error.message).join("; "))
		return body.data?.iOrderV3EscrowReleases?.nodes ?? []
	}
}
