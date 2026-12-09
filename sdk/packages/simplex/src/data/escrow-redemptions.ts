import type { HexString, TokenInfo } from "@hyperbridge/sdk"
import type { Logger } from "@/services/Logger"
import { patchRuntimeState } from "./state"
import type { StateStore } from "./types"

/** How often the indexer is asked for new releases. */
export const ESCROW_REDEMPTION_POLL_MS = 30_000

/** Releases read per request. A poll keeps reading until a page comes back short. */
const PAGE_SIZE = 50

const RELEASES_QUERY = `query EscrowReleases($solver: String!, $after: BigFloat!, $first: Int!) {
	iOrderV3EscrowReleases(
		first: $first
		orderBy: [TIMESTAMP_ASC, ID_ASC]
		filter: { solver: { equalToInsensitive: $solver }, timestamp: { greaterThanOrEqualTo: $after } }
	) {
		nodes {
			id
			chain
			timestamp
			transactionHash
			order { commitment sourceChain destChain }
			tokens(orderBy: INDEX_ASC) { nodes { token amount } }
		}
	}
}`

interface IndexedRelease {
	id: string
	chain: string
	timestamp: string
	transactionHash: string
	order: { commitment: string; sourceChain: string; destChain: string } | null
	tokens: { nodes: { token: string; amount: string }[] }
}

/** An escrow released to this solver on a cross-chain order's source chain. */
export interface EscrowRedemption {
	commitment: HexString
	/** The source chain, where the escrow was held. */
	chainId: number
	tokens: TokenInfo[]
	txHash: HexString
}

/**
 * Reports the escrows released to this solver for its cross-chain fills, read from the Hyperbridge indexer.
 *
 * A cross-chain fill is settled when Hyperbridge delivers its `RedeemEscrow` message and the source
 * chain's gateway releases the escrow, minutes or more than a day after the fill. The indexer keeps
 * every release, so the poller reads forward from a timestamp cursor kept in the runtime state, and a
 * release that landed while the solver was down is reported once it is back. The read is inclusive of
 * the cursor's own second, so after a restart a release in that second can be reported again: delivery
 * is at-least-once.
 *
 * A same-chain order releases its escrow inside the fill itself, so its release is not reported.
 */
export class EscrowRedemptionPoller {
	private timer?: NodeJS.Timeout
	private polling = false
	private cursor?: string
	/** Releases already reported in the cursor's second, which the inclusive read returns again. */
	private reportedAtCursor = new Set<string>()

	constructor(
		private readonly options: {
			indexerUrl: string
			solver: string
			state: StateStore
			logger: Logger
			onRedeemed: (redemption: EscrowRedemption) => void
			intervalMs?: number
			now?: () => number
		},
	) {}

	start(): void {
		void this.poll()
		this.timer = setInterval(() => void this.poll(), this.options.intervalMs ?? ESCROW_REDEMPTION_POLL_MS)
	}

	stop(): void {
		clearInterval(this.timer)
	}

	/** Reads every release since the cursor and reports the cross-chain ones. Never rejects. */
	async poll(): Promise<void> {
		if (this.polling) return
		this.polling = true
		const { state, logger } = this.options
		try {
			if (this.cursor === undefined) {
				// A first start begins now: the releases before it belong to fills nobody is waiting on.
				const saved = (await state.get()).escrowRedemptionCursor
				this.cursor = saved ?? String(Math.floor((this.options.now ?? Date.now)() / 1000))
				if (saved === undefined) await patchRuntimeState(state, { escrowRedemptionCursor: this.cursor })
			}
			for (;;) {
				const page = await this.read(this.cursor)
				let reported = 0
				for (const release of page) {
					if (release.timestamp !== this.cursor) {
						this.cursor = release.timestamp
						this.reportedAtCursor.clear()
					}
					if (this.reportedAtCursor.has(release.id)) continue
					this.reportedAtCursor.add(release.id)
					reported++
					const order = release.order
					if (!order || order.sourceChain === order.destChain) continue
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
				await patchRuntimeState(state, { escrowRedemptionCursor: this.cursor })
				// A full page of releases all seen before would otherwise be read forever.
				if (page.length < PAGE_SIZE || reported === 0) break
			}
		} catch (err) {
			// The next poll reads from the same cursor, so nothing is lost.
			logger.trace({ err }, "Could not read escrow releases from the indexer; trying again next poll")
		} finally {
			this.polling = false
		}
	}

	private async read(after: string): Promise<IndexedRelease[]> {
		const response = await fetch(this.options.indexerUrl, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				query: RELEASES_QUERY,
				variables: { solver: this.options.solver, after, first: PAGE_SIZE },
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
