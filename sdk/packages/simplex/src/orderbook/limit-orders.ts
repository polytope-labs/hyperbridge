import { randomBytes, randomUUID } from "node:crypto"
import { ENTRY_POINT_V08, getChainId, MAX_DECLARED_ENTRIES, type HexString } from "@hyperbridge/sdk"
import { type AssetRegistry, normalizeSymbol } from "@/config/asset-registry"
import { LIMIT_ORDER_FEE_RESERVE_TOKENS } from "@/config/defaults"
import type { LimitOrder, LimitOrderFilter, LimitOrderInsert, LimitOrderStatus, LimitOrderStore } from "@/data/types"
import type { ContractInteractionService } from "@/services/ContractInteractionService"
import type { DelegationService } from "@/services/DelegationService"
import type { FillerConfigService } from "@/services/FillerConfigService"
import { defaultLoggerContext, type Logger, type LoggerContext } from "@/services/Logger"
import type { VaultBalancePosition } from "@/funding/types"
import type { Signer, TypedDataPayload } from "@/services/wallet"
import {
	budgetFor,
	budgetRoom,
	fromHuman,
	ORDERBOOK_SCALE,
	rateFrom,
	signedAmounts,
	toHuman,
	toScaled,
} from "./amounts"
import { OrderbookClient, OrderbookRequestError, retriedFailureLevel } from "./client"
import { limitOrderLegs } from "./matching"
import {
	HEARTBEAT_SIGNER_RENEWAL_TICKS,
	type Book,
	type CancelOrderResult,
	type ChainInfo,
	type HeartbeatResult,
	type MessageRejectionCode,
	type OrderbookLimits,
	type OrderbookFilters,
	type OrderbookLevelQuery,
	type PostedOrder,
	type SubmitOrderResult,
	type TokenMinSize,
} from "./types"

/** How long a read of `serverInfo` and `books` is reused before being refreshed. */
const LIMITS_TTL_MS = 5 * 60 * 1000

/**
 * The statuses a posting may be written onto: the row still expects one. A
 * posting is a slow round trip, and an operator's cancel or the expiry sweep
 * can land while one is in flight.
 */
const POSTABLE = ["open", "resizing"] as const
/**
 * Which rows a tally clamp may lower. The tally path (a fill's sync and the periodic
 * pass) acts on an `open` row and then reposts it, so a row a repost already holds is
 * left to that repost; the repost itself lowers the row it holds.
 */
const TALLY_PATH = ["open"] as const
const HELD_BY_REPOST = ["resizing"] as const

/**
 * How long a row must have sat untouched before reconciliation treats a missing
 * entry as stranded by a crash rather than as a posting still in flight.
 *
 * Three paths leave a live row with no entry to find for as long as a round trip
 * takes: a create between the insert and the post, a resize, and a renewal
 * between the cancel and the post. All three write `updatedAt` as they start, so
 * one rule covers them.
 *
 * It is the only evidence there is of a posting a process made and then died on.
 * One this process still has under way is known for certain, and is left alone
 * however long it takes.
 */
const POST_GRACE_MS = 2 * 60 * 1000

/** EIP-712 types for the signed messages the orderbook accepts. */
const EIP712_DOMAIN = [
	{ name: "name", type: "string" },
	{ name: "version", type: "string" },
] as const

const CANCEL_ORDER_TYPES = {
	EIP712Domain: EIP712_DOMAIN,
	CancelOrder: [
		{ name: "solver", type: "address" },
		{ name: "commitment", type: "bytes32" },
		{ name: "timestamp", type: "uint64" },
	],
} as const

const HEARTBEAT_TYPES = {
	EIP712Domain: EIP712_DOMAIN,
	Heartbeat: [
		{ name: "solver", type: "address" },
		{ name: "timestamp", type: "uint64" },
	],
} as const

const AUTHORIZE_HEARTBEAT_SIGNER_TYPES = {
	EIP712Domain: EIP712_DOMAIN,
	AuthorizeHeartbeatSigner: [
		{ name: "solver", type: "address" },
		{ name: "signer", type: "address" },
		{ name: "timestamp", type: "uint64" },
	],
} as const

/**
 * An operator error: the request itself is wrong, and retrying it unchanged will
 * fail the same way. The HTTP layer turns these into a 400.
 */
export class LimitOrderValidationError extends Error {}

/** Errors a create threw once its row was written, with the row each one left. */
const STORED_BEFORE_FAILING = new WeakMap<object, LimitOrder>()

/**
 * The order {@link LimitOrderService.create} had already stored when it threw
 * `err`, if it had stored one.
 *
 * A create is refused before its row is written, so most failures leave nothing.
 * Posting comes after, and a signer or an RPC that does not answer fails there:
 * the row stays, to be posted again, and the error is marked with it. A caller
 * that would send the request again reads this to know the order already exists.
 */
export function orderStoredBefore(err: unknown): LimitOrder | undefined {
	return typeof err === "object" && err !== null ? STORED_BEFORE_FAILING.get(err) : undefined
}

/**
 * One limit order as the operator states it: what simplex takes in, and what it
 * pays out for that.
 *
 * "10000 USDC for 15500000 CNGN" is `tokenIn: "USDC", amountIn: "10000",
 * tokenOut: "CNGN", amountOut: "15500000"`, in whole tokens. The rate and the side of the book
 * follow from those, so the order is directional by construction: it prices
 * USDC to CNGN swaps and never the reverse.
 */
export interface CreateLimitOrderRequest {
	fillChain: string
	/** The symbol simplex takes in. */
	tokenIn: string
	/** Whole tokens taken in, as a decimal string: "1000", "1500.25". */
	amountIn: string
	/** The symbol simplex pays out. */
	tokenOut: string
	/** Whole tokens paid out, as a decimal string. */
	amountOut: string
	acceptedSources: string[]
	/**
	 * How long the order lives, in seconds. Optional: without it the order lives
	 * `[orderbook] defaultTtlSecs`, or 365 days when that is unset too. It is the
	 * TTL of the posting and the life of the order itself: one clock, derived into
	 * `expiresAt` on the row, and nothing renews it. When it runs out the posting
	 * lapses and the order is done.
	 */
	ttlSecs?: number
}

/**
 * What the service reports about an order nobody asked it about: a fill worked it
 * down, took it under the dust floor, it outlived its `expiresAt` and was
 * retired, or the orderbook refused its posting. Operator-initiated changes are
 * reported by the controller that took the request.
 */
export type LimitOrderEvent =
	| { kind: "resized"; order: LimitOrder; delivered: bigint }
	| { kind: "filled"; order: LimitOrder }
	| { kind: "expired"; order: LimitOrder }
	| { kind: "rejected"; order: LimitOrder }

/**
 * What came of an order being created: the orderbook's answer, or `unposted` for
 * a same-asset quote, which has no book to sit on and is never sent anywhere.
 */
export type PostingOutcome = SubmitOrderResult | { kind: "unposted" }

/** The stored limit order, and what became of its posting. */
export interface PostedLimitOrder {
	order: LimitOrder
	result: PostingOutcome
}

export interface CancelledLimitOrder {
	order: LimitOrder
	result: CancelOrderResult
}

/** What one reconciliation pass put right. */
export interface ReconcileReport {
	/** Orderbook entries no limit order here owns, now withdrawn. */
	cancelled: number
	/**
	 * Limit orders posted again: their entry had gone, was signed for an EntryPoint
	 * the fill chain no longer uses, or quoted more than the order has left.
	 */
	reposted: number
	/** Postings the orderbook is not backing in full, left alone and surfaced. */
	underFunded: number
}

/**
 * Creates the operator's limit orders and keeps the orderbook's copy of them.
 *
 * A limit order is stored before it is posted, so a posting that fails leaves a
 * row the operator can see and act on rather than a request that vanished. The
 * orderbook's answer is then written back onto that row: an accepted order
 * carries its commitment, a rejected one carries the reason.
 */
/**
 * The configured ERC-4626 vaults' holdings, as `VaultFundingPlanner` reports them. A fill sources
 * a payout shortfall from these, so they back a limit order as much as the wallet does.
 */
export interface VaultHoldings {
	getBalanceSnapshot(chain?: string): Promise<VaultBalancePosition[]>
}

export class LimitOrderService {
	private logger: Logger
	private cachedLimits?: { limits: OrderbookLimits; readAt: number }
	/** The orderbook's heartbeat key TTL, null when it predates heartbeat keys, reused like the limits. */
	private cachedHeartbeatSignerTtl?: { secs: number | null; readAt: number }
	private onEvent?: (event: LimitOrderEvent) => void
	/**
	 * Postings under way in this process, by order id: a create's first, a fill's resize, a
	 * repost. Two at once would each put an entry up and the row would keep one of them, so a
	 * fill's resize waits for the one under way and reconciliation leaves the order to it. A
	 * posting can take minutes, since a remote signer has no deadline, and its row's `updatedAt`
	 * goes as stale meanwhile as one a dead process left behind.
	 */
	private readonly posting = new Map<string, Promise<void>>()
	/**
	 * The commitments each posting under way has sent to the orderbook, kept until its answer is
	 * on the row. The orderbook lists an entry before that, and reconciliation would otherwise
	 * withdraw it as one no order here owns.
	 */
	private readonly unanswered = new Set<Set<string>>()
	/** When the orderbook stops taking heartbeats from {@link heartbeatSigner}, in ms. Unset while the main key heartbeats. */
	private heartbeatSignerUntil?: number
	/** An authorisation in flight, shared so the heartbeat and reconciliation clocks never pay for two. */
	private authorizing?: Promise<number | undefined>

	constructor(
		private readonly store: LimitOrderStore,
		private readonly client: OrderbookClient,
		private readonly contractService: ContractInteractionService,
		private readonly configService: FillerConfigService,
		private readonly assetRegistry: AssetRegistry,
		private readonly signer: Signer,
		private readonly defaultTtlSecs: number,
		private readonly delegationService?: DelegationService,
		loggers: LoggerContext = defaultLoggerContext(),
		/** Where a new order's nonce starts; tests pin it, production draws it at random. */
		private readonly startingNonce: () => bigint = initialOrderNonce,
		/** The configured ERC-4626 vaults, when the operator runs any. */
		private readonly vaultBalances?: VaultHoldings,
		/**
		 * Whether the filler only watches a chain (`--watch-only`, or `watchOnly` in the config,
		 * globally or for that chain). Live: the operator can flip it while running.
		 */
		private readonly isWatchOnly?: (chain: string) => boolean,
		/**
		 * A key held in memory that signs heartbeats once the main key has authorised it, so a
		 * remote signer is not billed for one every tick. Without it the main key signs them all.
		 */
		private readonly heartbeatSigner?: Signer,
	) {
		this.logger = loggers.get("limit-orders")
	}

	/**
	 * Attaches the listener fill-driven changes are reported to. `Simplex` does
	 * this after boot, the same way the filler is handed the service itself.
	 */
	listen(onEvent: (event: LimitOrderEvent) => void): void {
		this.onEvent = onEvent
	}

	list(filter?: LimitOrderFilter): Promise<LimitOrder[]> {
		return this.store.list(filter)
	}

	get(id: string): Promise<LimitOrder | null> {
		return this.store.get(id)
	}

	/**
	 * Validates, stores and posts one limit order.
	 *
	 * Everything the orderbook would refuse for is checked first, so a rejection
	 * that does come back is either a race with the server's own limits or a bug
	 * in what we encode. Every check that can refuse the request runs before the
	 * row is written, so a refusal always means nothing was stored. That includes
	 * the one that can cost a transaction, 7702 delegation: the orderbook deletes
	 * an undelegated solver's orders outright, so posting without it achieves
	 * nothing.
	 */
	async create(given: CreateLimitOrderRequest): Promise<PostedLimitOrder> {
		const limits = await this.limits()
		// No book trades a symbol against itself, so a same-asset quote is ours
		// alone: it prices swaps here and is never advertised.
		const sameAsset = normalizeSymbol(given.tokenIn) === normalizeSymbol(given.tokenOut)
		const book = sameAsset
			? { id: given.tokenIn, base: given.tokenIn, quote: given.tokenIn }
			: this.resolveBook(limits, given.tokenIn, given.tokenOut)
		// Symbols are matched however they were cased (the asset registry spells cNGN
		// "CNGN") and carried on as the book spells them, which is how the rate, the
		// dust floor and the published decimals below look them up.
		const request = sameAsset
			? given
			: { ...given, tokenIn: spelledAs(book, given.tokenIn), tokenOut: spelledAs(book, given.tokenOut) }
		const ttlSecs = request.ttlSecs ?? this.defaultTtlSecs
		const { amountIn, amountOut } = this.validate(request, book, limits, ttlSecs)

		const { side, price } = rateFrom({
			base: book.base,
			quote: book.quote,
			tokenIn: request.tokenIn,
			amountIn,
			amountOut,
		})

		// Amounts far enough apart imply a rate that rounds to zero. Nothing can be
		// signed or priced at one, and the op builder would say so only once the row
		// exists.
		if (price <= 0n) {
			throw new LimitOrderValidationError(
				"amountIn is too large against amountOut: the rate they imply rounds to zero",
			)
		}

		// A same-asset fill hands back the same token it took in, so anything above
		// par pays out more than it receives. That is the rule the curves expressed
		// as ask-only and priced below par.
		if (sameAsset && price > ORDERBOOK_SCALE) {
			throw new LimitOrderValidationError(
				`A ${request.tokenIn} for ${request.tokenIn} order must pay out no more than it takes in`,
			)
		}

		// The posting is signed for the fill chain's EntryPoint, so a chain without
		// one is refused here and not when the row is posted. A same-asset order is
		// never posted and needs none.
		if (!sameAsset) this.entryPointFor(request.fillChain)

		await this.assertWalletCanPay(request.tokenOut, request.fillChain, amountOut)

		// A same-asset order is never posted, but it still prices bids, and a bid from an
		// undelegated EOA cannot execute — so it needs the delegation check too.
		if (this.delegationService) {
			if (this.isWatchOnly?.(request.fillChain)) {
				// A watch-only filler never sends a transaction or a sponsored op on that chain,
				// so creating an order must not be what delegates it: it can only find out.
				if (!(await this.delegationService.isDelegated(request.fillChain))) {
					throw new LimitOrderValidationError(
						`${request.fillChain} is watch-only and the solver is not 7702-delegated there. A watch-only filler does not delegate, and the orderbook deletes an undelegated solver's orders`,
					)
				}
			} else if (!(await this.delegationService.setupDelegation(request.fillChain))) {
				throw new LimitOrderValidationError(
					`The solver is not 7702-delegated on ${request.fillChain}; it cannot fill there, and the orderbook deletes an undelegated solver's orders`,
				)
			}
		}

		const insert: LimitOrderInsert = {
			id: randomUUID(),
			book: book.id,
			base: book.base,
			quote: book.quote,
			side,
			fillChain: request.fillChain,
			price: price.toString(),
			size: amountOut.toString(),
			acceptedSources: request.acceptedSources,
			ttlSecs,
			expiresAt: new Date(Date.now() + ttlSecs * 1000).toISOString(),
			orderNonce: this.startingNonce().toString(),
		}
		const stored = await this.store.create(insert)
		if (sameAsset) {
			this.logger.info({ id: stored.id, symbol: book.base }, "Same-asset limit order stored; nothing to post")
			return { order: stored, result: { kind: "unposted" } }
		}
		try {
			return await this.hold(stored.id, () => this.post(stored))
		} catch (err) {
			// Nothing refuses the request from here on, so this is the posting itself
			// failing. The row stays, and the error says so: see `orderStoredBefore`.
			if (typeof err === "object" && err !== null) STORED_BEFORE_FAILING.set(err, stored)
			throw err
		}
	}

	/**
	 * Withdraws a limit order.
	 *
	 * Local first: once the status is no longer `open` nothing new can draw on the
	 * order, which matters more than the orderbook entry going away promptly. A
	 * cancel the orderbook refuses still leaves the order cancelled here, with the
	 * refusal on the row for the operator to see.
	 */
	async cancel(id: string): Promise<CancelledLimitOrder> {
		const existing = await this.store.get(id)
		if (!existing) throw new LimitOrderValidationError(`No limit order with id '${id}'`)

		const order = (await this.store.setStatus(id, "cancelled"))!
		if (!existing.commitment) {
			return { order, result: { kind: "cancelled", commitment: "0x" as HexString } }
		}

		const result = await this.withdraw(existing.commitment as HexString)
		if (result.kind === "cancelled" || (result.kind === "rejected" && result.code === "UNKNOWN_ORDER")) {
			// UNKNOWN_ORDER means the entry is already gone, whether it expired, was
			// swept, or the orderbook deleted it over balance or delegation.
			return {
				order: (await this.store.setPosting(id, {
					commitment: null,
					bookExpiresAt: null,
					bookPrice: null,
					orderNonce: order.orderNonce,
					entryPoint: null,
					status: "cancelled",
					lastError: null,
				}))!,
				result,
			}
		}

		// The commitment stays on the row. A refusal leaves the entry live, and a
		// request that never got an answer may have left it live: either way
		// something still owns it, and clearing it here is how an entry is orphaned.
		const message = result.kind === "rejected" ? `${result.code}: ${result.message}` : result.message
		this.logger.error({ id, err: message }, "Could not clear the limit order's entry on the orderbook")
		return { order: (await this.store.setStatus(id, "cancelled", message))!, result }
	}

	/**
	 * Signs and sends one `cancelOrder`, retrying once on a timestamp the server
	 * would not take. Both retryable codes are about the timestamp alone, so a
	 * later one is the whole fix: `SIGNATURE_EXPIRED` means our clock has drifted
	 * past the skew the server allows, `SIGNATURE_REUSED` that a previous cancel
	 * already used this second.
	 */
	private async withdraw(commitment: HexString): Promise<CancelOrderResult> {
		const first = await this.signAndCancel(commitment, nowSecs())
		if (first.kind !== "rejected") return first
		if (first.code !== "SIGNATURE_EXPIRED" && first.code !== "SIGNATURE_REUSED") return first

		if (first.code === "SIGNATURE_EXPIRED") {
			this.logger.warn({ commitment }, "Orderbook rejected the cancel timestamp as expired; check this host's clock")
		}
		return this.signAndCancel(commitment, nowSecs() + 1)
	}

	private async signAndCancel(commitment: HexString, timestamp: number): Promise<CancelOrderResult> {
		const solver = this.signer.address
		// `solver` is part of what is signed, not merely an argument alongside it:
		// it is what stops two solvers ever signing the same digest.
		const signature = await this.signMessage(this.signer, {
			types: CANCEL_ORDER_TYPES,
			primaryType: "CancelOrder",
			message: { solver, commitment, timestamp },
		})
		try {
			return await this.client.cancelOrder({ solver, commitment, timestamp, signature })
		} catch (err) {
			// Never `UNKNOWN_ORDER`: that is the orderbook's considered answer that the
			// entry is gone, and this is the request not getting one at all.
			if (err instanceof OrderbookRequestError) return { kind: "failed", message: err.message }
			throw err
		}
	}

	/** Public market levels read through the configured orderbook client. */
	orderbookSnapshot(book: string, filters: OrderbookFilters = {}) {
		return this.client.snapshot(book, filters)
	}

	/** Every solver's order behind one public price level. */
	orderbookLevelOrders(book: string, level: OrderbookLevelQuery) {
		return this.client.levelOrders(book, level)
	}

	/**
	 * The pairs an order can be written against, the smallest payout each token may carry, and
	 * the tokens the orderbook registers on each chain.
	 *
	 * The orderbook lists the books; `resolveBook` refuses a request naming anything else, so the
	 * operator is offered exactly these and no combination of symbols they could not post. The
	 * chains do the same for the source chains an order can accept.
	 */
	async books(): Promise<{ books: Book[]; minOrderSizes: TokenMinSize[]; chains: ChainInfo[] }> {
		const limits = await this.limits()
		return { books: limits.books, minOrderSizes: limits.serverInfo.minOrderSizes, chains: limits.chains ?? [] }
	}

	/** The EIP-712 domain every message signed to the orderbook is signed under, from the cached limits. */
	async signingDomain(): Promise<{ name: string; version: string }> {
		const { eip712DomainName, eip712DomainVersion } = (await this.limits()).serverInfo
		return { name: eip712DomainName, version: eip712DomainVersion }
	}

	/**
	 * Reads `serverInfo` and `books`, reusing the last read for {@link LIMITS_TTL_MS}.
	 *
	 * The limits change rarely and every create needs them, so re-reading per
	 * request would put a round trip in front of an operator action for nothing.
	 */
	private async limits(): Promise<OrderbookLimits> {
		const cached = this.cachedLimits
		if (cached && Date.now() - cached.readAt < LIMITS_TTL_MS) return cached.limits
		try {
			const limits = await this.client.limits()
			this.cachedLimits = { limits, readAt: Date.now() }
			return limits
		} catch (err) {
			// A stale read still describes the server's limits better than nothing,
			// and the posting itself is about to find out whether it is still right.
			if (cached) {
				this.logger[retriedFailureLevel(err)](
					{ err },
					"Could not refresh the orderbook's limits; using the last read",
				)
				return cached.limits
			}
			throw err
		}
	}

	/** The book that trades this pair of symbols, whichever way round and however cased they were given. */
	private resolveBook(limits: OrderbookLimits, tokenIn: string, tokenOut: string): Book {
		const tin = normalizeSymbol(tokenIn)
		const tout = normalizeSymbol(tokenOut)
		const book = limits.books.find((candidate) => {
			const base = normalizeSymbol(candidate.base)
			const quote = normalizeSymbol(candidate.quote)
			return (base === tin && quote === tout) || (quote === tin && base === tout)
		})
		if (!book) {
			const known = limits.books.map((candidate) => candidate.id).join(", ")
			throw new LimitOrderValidationError(
				`No book trades ${tokenIn} against ${tokenOut}. The orderbook offers: ${known || "none"}`,
			)
		}
		return book
	}

	private validate(
		request: CreateLimitOrderRequest,
		book: Book,
		limits: OrderbookLimits,
		ttlSecs: number,
	): { amountIn: bigint; amountOut: bigint } {
		if (!this.configService.getConfiguredChainIds().includes(getChainId(request.fillChain) ?? -1)) {
			throw new LimitOrderValidationError(`'${request.fillChain}' is not a chain this filler is configured for`)
		}

		// Whole tokens in, 1e18 out. An operator states what they are trading, not
		// what the orderbook's scale or the asset's decimals happen to be.
		const scaled: Record<"amountIn" | "amountOut", bigint> = { amountIn: 0n, amountOut: 0n }
		for (const name of ["amountIn", "amountOut"] as const) {
			try {
				scaled[name] = fromHuman(request[name] ?? "")
			} catch (err) {
				throw new LimitOrderValidationError(
					`${name} must be an amount in whole tokens, like "1000" or "1500.25"; ${(err as Error).message}`,
				)
			}
			if (scaled[name] <= 0n) throw new LimitOrderValidationError(`${name} must be greater than zero`)
		}

		const sources = request.acceptedSources ?? []
		if (sources.length === 0) {
			throw new LimitOrderValidationError(
				"acceptedSources must name at least one source chain; the orderbook rejects an order that declares none",
			)
		}
		if (new Set(sources).size !== sources.length) {
			throw new LimitOrderValidationError("acceptedSources must not repeat a chain")
		}
		if (sources.length > MAX_DECLARED_ENTRIES) {
			throw new LimitOrderValidationError(`acceptedSources cannot name more than ${MAX_DECLARED_ENTRIES} chains`)
		}
		for (const source of sources) {
			const bytes = new TextEncoder().encode(source).length
			if (bytes === 0 || bytes > 255) {
				throw new LimitOrderValidationError(`'${source}' is not a state machine id of 1 to 255 UTF-8 bytes`)
			}
		}

		// The orderbook lists the chains it serves, so a typo in a source chain is
		// worth catching here rather than as an `UNSUPPORTED_SOURCE_CHAIN` against a
		// row already stored.
		const served = limits.serverInfo.chains ?? []
		if (served.length > 0) {
			const unknown = [request.fillChain, ...sources].filter((chain) => !served.includes(chain))
			if (unknown.length > 0) {
				throw new LimitOrderValidationError(
					`The orderbook does not serve ${unknown.join(", ")}. It serves: ${served.join(", ")}`,
				)
			}
		}

		// The other half of `UNSUPPORTED_SOURCE_CHAIN`: a swapper on a source chain pays the
		// order's input there, so the orderbook must register it on that chain. Only chains its
		// registry lists are judged. A same-asset order is never posted, so the rule is not its.
		if (book.base !== book.quote) {
			const input = normalizeSymbol(request.tokenIn)
			const lacking = sources.filter((source) => {
				const listed = limits.chains?.find((chain) => chain.id === source)
				return listed && !listed.tokens.some((token) => normalizeSymbol(token.symbol) === input)
			})
			if (lacking.length > 0) {
				throw new LimitOrderValidationError(
					`The orderbook has no ${request.tokenIn} on ${lacking.join(", ")}, so swaps from there cannot pay this order`,
				)
			}
		}

		if (ttlSecs < limits.serverInfo.minOrderTtlSecs) {
			throw new LimitOrderValidationError(
				`ttlSecs must be at least the orderbook's minimum of ${limits.serverInfo.minOrderTtlSecs}; got ${ttlSecs}`,
			)
		}

		// The dust floor applies to what the operator pays out, which is the side
		// the orderbook advertises depth on.
		const floor = limits.serverInfo.minOrderSizes.find((entry) => entry.symbol === request.tokenOut)
		if (floor && scaled.amountOut < BigInt(floor.size)) {
			throw new LimitOrderValidationError(
				`amountOut is below the orderbook's dust floor for ${request.tokenOut} (${toHuman(BigInt(floor.size))})`,
			)
		}

		// Resolved here rather than at post time so an unknown symbol reads as an
		// error on the request instead of a rejection against a row already stored.
		for (const symbol of [book.base, book.quote]) {
			if (!this.assetRegistry.getAddress(symbol, request.fillChain)) {
				throw new LimitOrderValidationError(`'${symbol}' does not resolve to a token address on ${request.fillChain}`)
			}
		}

		return { amountIn: scaled.amountIn, amountOut: scaled.amountOut }
	}

	/**
	 * Refuses an order the wallet cannot pay out.
	 *
	 * The orderbook backs an entry with the solver's actual balance and cuts down
	 * what it is not holding, so an order written against money that is not there
	 * is refused or silently shrunk rather than filled. Checked here, against the
	 * balance on the fill chain, so the operator hears it while they are creating
	 * the order.
	 *
	 * A fill pays out of the wallet and then withdraws any shortfall from the
	 * configured ERC-4626 vaults in the same batch, so what those vaults hold of
	 * the payout token backs the order too and is counted here. Without it an
	 * operator who sweeps inventory into a vault is refused orders their filler
	 * would have filled.
	 *
	 * Each order is checked against the whole balance, not against what is left of
	 * it after the others. One balance backs every order resting on it — that is
	 * what quoting both sides of a book is — and the orderbook says as much: it
	 * advertises each entry at `min(quoted, balance)` rather than dividing the
	 * balance between them. Whichever order fills first draws the inventory down,
	 * and the rest are cut to what is left. Netting them here would refuse the
	 * second side of every book. Vault positions are counted the same way: the
	 * whole position.
	 *
	 * An order that pays out the fill chain's fee token must also leave
	 * {@link LIMIT_ORDER_FEE_RESERVE_TOKENS} of it unpromised. A cross-chain fill
	 * pays the escrow-release dispatch fee in that token from the same wallet, and
	 * the orderbook advertises the whole balance when the quote reaches it, so an
	 * order sized to everything held is matched for swaps whose fill is then
	 * skipped for want of the fee.
	 */
	private async assertWalletCanPay(symbol: string, chain: string, payout: bigint): Promise<void> {
		const token = this.assetRegistry.getAddress(symbol, chain)
		if (!token) return

		const decimals = await this.decimalsFor(symbol, token, chain)
		const wallet = toScaled(
			await this.contractService.getTokenBalance(chain, token, this.signer.address as HexString),
			decimals,
		)
		const vaults = await this.vaultHoldings(token, chain)
		const held = vaults > 0n ? `${toHuman(wallet)} in the wallet and ${toHuman(vaults)} in vaults` : toHuman(wallet)

		if (wallet + vaults < payout) {
			throw new LimitOrderValidationError(
				`The wallet holds ${held} ${symbol} on ${chain}, which cannot pay out ${toHuman(payout)}`,
			)
		}

		const feeReserve = (await this.isFeeToken(token, chain)) ? LIMIT_ORDER_FEE_RESERVE_TOKENS * ORDERBOOK_SCALE : 0n
		if (wallet + vaults < payout + feeReserve) {
			const most = wallet + vaults > feeReserve ? wallet + vaults - feeReserve : 0n
			throw new LimitOrderValidationError(
				`${symbol} pays the fill fees on ${chain}, so ${toHuman(feeReserve)} of it stays out of the book: the wallet holds ${held}, which can pay out at most ${toHuman(most)}`,
			)
		}
	}

	/**
	 * Whether `token` is the fee token of `chain`'s host. A fee token that cannot be read
	 * holds nothing back: the fill still refuses a payout that leaves too little for the
	 * dispatch fee, so the cost is a skipped fill, not a lost one.
	 */
	private async isFeeToken(token: HexString, chain: string): Promise<boolean> {
		try {
			const feeToken = await this.contractService.getFeeTokenWithDecimals(chain)
			return sameAddress(feeToken.address, token)
		} catch (err) {
			this.logger.warn({ chain, token, err }, "Could not read the fee token; holding none of the payout back for fees")
			return false
		}
	}

	/**
	 * What the configured vaults hold of `token` on `chain`, in scaled units.
	 *
	 * Zero when no vault is configured. A snapshot that cannot be read is also
	 * zero: the wallet alone then has to cover the order, which refuses one the
	 * filler might have managed rather than accepting one it could not.
	 */
	private async vaultHoldings(token: HexString, chain: string): Promise<bigint> {
		if (!this.vaultBalances) return 0n
		let positions: VaultBalancePosition[]
		try {
			positions = await this.vaultBalances.getBalanceSnapshot(chain)
		} catch (err) {
			this.logger.warn({ chain, token, err }, "Could not read vault balances; backing the order on the wallet alone")
			return 0n
		}
		const wanted = token.toLowerCase()
		let total = 0n
		for (const position of positions) {
			if (position.chain !== chain || position.asset.toLowerCase() !== wanted) continue
			total += toScaled(position.positionAssets, position.decimals)
		}
		return total
	}

	/**
	 * Puts an order that has already been worked down back on the book, or closes
	 * it when what is left is under the orderbook's dust floor for what it pays.
	 *
	 * The order is moved to `resizing` before the orderbook is touched, so a crash
	 * mid-way leaves a row that says what it was doing rather than one that silently
	 * advertises output it has already paid. The old entry is cancelled before the
	 * new one is posted: two live entries for one liability would advertise the same
	 * output twice, and the gap between the two calls is at most one request.
	 */
	async resize(remaining: LimitOrder, delivered: bigint): Promise<LimitOrder | null> {
		const id = remaining.id
		const floor = await this.dustFloor(remaining)
		// A posting under way was sized from a read taken before this fill, and run
		// alongside it each would post its own entry, so this waits and replaces its
		// posting instead. Nothing is awaited between the last check and taking the
		// order below, so none can start once this is under way.
		for (let posting = this.posting.get(id); posting; posting = this.posting.get(id)) await posting
		return this.hold(id, async () => {
			// A row that has already closed stays closed, whatever fill lands on it later.
			const order = await this.store.setStatus(id, "resizing", null, POSTABLE)
			if (!order) return null

			if (BigInt(order.remaining) < floor) return this.closeFilled(order, floor)

			const resized = await this.postAgain(order)
			if (resized) this.report({ kind: "resized", order: resized, delivered })
			return resized
		})
	}

	/**
	 * Runs `work` as the order's one posting under way. Whoever calls this has just found
	 * none, or has only now written the row, and `work` starts in the same tick, so nothing
	 * else can take the order in between.
	 */
	private async hold<T>(id: string, work: () => Promise<T>): Promise<T> {
		const working = work()
		// Whoever waits on this only needs to know it has finished, not how it went.
		const finished = working.then(
			() => {},
			() => {},
		)
		this.posting.set(id, finished)
		try {
			return await working
		} finally {
			if (this.posting.get(id) === finished) this.posting.delete(id)
		}
	}

	/** Takes an order that has been worked down past the dust floor off the book and closes the row. */
	private async closeFilled(order: LimitOrder, floor: bigint): Promise<LimitOrder | null> {
		this.logger.info(
			{ id: order.id, remaining: order.remaining, floor: floor.toString() },
			"Limit order worked down past the dust floor; closing it",
		)
		if (order.commitment) await this.withdraw(order.commitment as HexString)
		const closed = await this.store.setPosting(
			order.id,
			{
				commitment: null,
				bookExpiresAt: null,
				bookPrice: null,
				orderNonce: order.orderNonce,
				entryPoint: null,
				status: "filled",
				lastError: null,
			},
			POSTABLE,
		)
		if (closed) this.report({ kind: "filled", order: closed })
		return closed
	}

	/**
	 * Cancels the current posting and puts the order back at its present size.
	 *
	 * Also how a posting is renewed before it expires and how reconciliation
	 * restores an entry the orderbook dropped, since all three want the same
	 * thing: whatever the order has left, live on the book again.
	 *
	 * An order with a posting already under way is left to it, and answered as the
	 * store holds it.
	 */
	async repost(order: LimitOrder | null): Promise<LimitOrder | null> {
		if (!order) return null
		if (this.posting.has(order.id)) return this.store.get(order.id)
		return this.hold(order.id, () => this.postAgain(order))
	}

	/** What {@link repost} does, for a caller that is already the order's posting under way. */
	private async postAgain(order: LimitOrder): Promise<LimitOrder | null> {
		// A same-asset order was never on the book, so there is nothing to put back.
		if (isLocal(order)) return this.store.setStatus(order.id, "open", null, POSTABLE)

		// Expiry belongs here rather than in each caller. The matcher refuses an
		// expired order, so posting one advertises depth that is quoted to swappers,
		// counted as liquidity, and then refused on every fill that comes back, which
		// is worse than no order at all. Unlike the grace period there is no timing to
		// it: an order that has expired has expired on whichever clock arrives.
		if (hasExpired(order.expiresAt, new Date())) return this.retire(order)

		if (order.commitment) {
			const withdrawn = await this.withdraw(order.commitment as HexString)
			// Only a cancel the orderbook confirmed, or its word that the entry is
			// already gone, means there is nothing left up. Anything else leaves the
			// entry live, and posting over it is how two entries end up behind one
			// liability. The row keeps its commitment and the next cycle tries again.
			const gone = withdrawn.kind === "cancelled" || (withdrawn.kind === "rejected" && withdrawn.code === "UNKNOWN_ORDER")
			if (!gone) {
				const message = withdrawn.kind === "rejected" ? `${withdrawn.code}: ${withdrawn.message}` : withdrawn.message
				this.logger.error(
					{ id: order.id, commitment: order.commitment, err: message },
					"Could not clear the old entry; leaving the posting alone rather than adding a second",
				)
				return this.store.setStatus(order.id, "open", message, POSTABLE)
			}
		}

		// Marked for the duration. A repost is a cancel and a post, and between them
		// the row is live with no entry on the book, which is exactly what
		// reconciliation would otherwise read as one to put back. The status is what
		// `POSTABLE` lets the posting write over, and the write refreshes
		// `updatedAt`, which is what reconciliation actually leaves alone. Guarded,
		// because a fill can have closed the row while the old entry was coming down.
		if (!(await this.store.setStatus(order.id, "resizing", null, POSTABLE))) {
			this.logger.info({ id: order.id }, "Limit order closed while it was being reposted; leaving it closed")
			return null
		}

		// A fill that lands while the row is `resizing` is not applied: `syncToChain` only
		// acts on an `open` order, and this repost holds the row from a read taken before
		// the fill. Posting that read would advertise output the account has already paid
		// until the next tally pass, so the size is brought down to the chain's tally first.
		const sized = await this.lowerBeforePosting(order)
		if (!sized) return null

		// A fresh nonce, because the orderbook remembers every op hash it has taken
		// and a signed op cannot be posted twice.
		const nonce = (BigInt(sized.orderNonce) + 1n).toString()
		return (await this.post({ ...sized, commitment: null, orderNonce: nonce })).order
	}

	/**
	 * The order at the size the chain's tally allows, ready to post: lowered in the store
	 * when the tally leaves it less than it holds, and closed when what is left is under
	 * the dust floor (answering null). A tally that cannot be read leaves the size alone,
	 * and the periodic tally pass follows up.
	 */
	private async lowerBeforePosting(order: LimitOrder): Promise<LimitOrder | null> {
		let lowered: LimitOrder | null
		try {
			lowered = await this.clampToTally(order, HELD_BY_REPOST, "info")
		} catch (err) {
			this.logger.warn({ id: order.id, err }, "Could not read the limit order's tally before posting it; posting its present size")
			return order
		}
		if (!lowered) return order

		const floor = await this.dustFloor(lowered)
		if (BigInt(lowered.remaining) >= floor) return { ...order, remaining: lowered.remaining }
		// The old entry is already down, so there is nothing left to withdraw.
		await this.closeFilled({ ...lowered, commitment: null }, floor)
		return null
	}

	/** A listener that throws is the listener's problem, not the fill's. */
	private report(event: LimitOrderEvent): void {
		try {
			this.onEvent?.(event)
		} catch (err) {
			this.logger.warn({ id: event.order.id, err }, "A limit order listener threw")
		}
	}

	/**
	 * Keeps the solver's postings surfaced.
	 *
	 * The orderbook suspends a solver it has not heard from for a while, and knows
	 * nothing at all about one that has never had an order accepted, so a heartbeat
	 * before the first posting can only come back `UNKNOWN_SOLVER`. Answers null
	 * when there is nothing posted to keep alive.
	 */
	async heartbeat(): Promise<HeartbeatResult | null> {
		if (!(await this.hasPostings())) return null
		this.renewLapsingHeartbeatSigner()

		const first = await this.signAndHeartbeat(nowSecs())
		if (first.kind === "accepted") {
			if (first.reactivatedOrders > 0) {
				this.logger.warn({ reactivated: first.reactivatedOrders }, "Heartbeat brought suspended postings back")
			}
			return first
		}
		// A heartbeat sent on the back of a posting can land in the same second as
		// the scheduled one, and the timestamp is the whole of the objection.
		if (!TIMESTAMP_OBJECTIONS.includes(first.code)) return first
		return this.signAndHeartbeat(nowSecs() + 1)
	}

	/** How often to heartbeat: half the server's interval, so one lost request is not a suspension. */
	async heartbeatIntervalMs(): Promise<number> {
		const { heartbeatIntervalSecs } = (await this.limits()).serverInfo
		return Math.max(1, Math.floor(heartbeatIntervalSecs / 2)) * 1000
	}

	/**
	 * Authorises the heartbeat key when there are postings to keep alive and no
	 * authorisation holds. Reconciliation calls this, which is how delegation is picked
	 * back up after a refusal such as `SOLVER_NOT_VALIDATED`. An orderbook that does not
	 * publish `heartbeatSignerTtlSecs` predates delegation, so the main key signs nothing for it.
	 */
	async authorizeHeartbeatSigner(): Promise<void> {
		if (!this.heartbeatSigner || !(await this.hasPostings())) return
		// Held is checked after the read, since the heartbeat clock may have authorised the key meanwhile.
		if ((await this.heartbeatSignerTtlSecs()) === null || this.delegatedHeartbeatSigner()) return
		this.heartbeatSignerUntil = await this.renewHeartbeatSigner(this.heartbeatSigner)
	}

	/**
	 * Brings the orderbook's copy of the operator's orders back in line with ours.
	 *
	 * They drift apart when a request never got an answer or the process died
	 * between two of them: an entry the orderbook still lists that nothing here
	 * owns, an order here whose entry has gone, or an entry the orderbook has cut
	 * down because the solver cannot cover what it quoted. A posted op is also
	 * signed over one EntryPoint, so when the fill chain moves to another, every
	 * entry signed before the move is withdrawn and posted again. So is an entry
	 * quoting more than its order has left.
	 */
	async reconcile(now: Date = new Date()): Promise<ReconcileReport> {
		const [entries, live] = await Promise.all([this.postedOrders(), this.live()])
		const owners = new Map(
			live.filter((order) => order.commitment).map((order) => [order.commitment!.toLowerCase(), order]),
		)
		const report: ReconcileReport = { cancelled: 0, reposted: 0, underFunded: 0 }
		const found = new Map<string, PostedOrder>()
		/** Whether an entry no row records is still up, because it would not come down. */
		let lingering = false

		for (const entry of entries) {
			const owner = owners.get(entry.commitment.toLowerCase())
			if (!owner) {
				// The rows were read as the walk began, so an entry posted during it is not theirs yet.
				if (await this.isOurs(entry.commitment)) continue
				this.logger.warn({ commitment: entry.commitment }, "Orderbook entry no limit order here owns; cancelling it")
				const withdrawn = await this.withdraw(entry.commitment)
				report.cancelled++
				const gone = withdrawn.kind === "cancelled" || (withdrawn.kind === "rejected" && withdrawn.code === "UNKNOWN_ORDER")
				// One a closed row kept is that row's old entry. Any other can be a posting
				// whose answer never reached its row.
				if (!gone && !(await this.isRecorded(entry.commitment))) lingering = true
				continue
			}
			found.set(entry.commitment.toLowerCase(), entry)
			// A `resizing` row is not marked: the write would refresh `updatedAt`, and a repost that
			// died holding the row would never look old enough for `replaceStale` to take over.
			if (underFunds(entry) && owner.status !== "resizing") {
				const reason = underFunded(entry)
				this.logger.warn({ id: owner.id, commitment: entry.commitment }, reason)
				// Guarded on the status this pass listed the order with: the snapshot was
				// taken before paging the orderbook and withdrawing orphans, and a cancel
				// or an expiry that landed in that window owns the row now. Writing the
				// snapshot's status back would undo it and put the entry up again.
				const marked = await this.store.setStatus(owner.id, owner.status, reason, [owner.status])
				if (marked) report.underFunded++
			}
		}

		for (const order of live) {
			if (isLocal(order)) continue
			const entry = order.commitment ? found.get(order.commitment.toLowerCase()) : undefined
			if (entry) {
				try {
					if (await this.replaceStale(order, entry, now)) report.reposted++
				} catch (err) {
					this.logger.error({ id: order.id, err }, "Could not replace the limit order's stale posting")
				}
				continue
			}
			// A row touched moments ago has a posting in flight: a create posts after
			// its insert, and a repost posts after its cancel, both leaving the row
			// live with nothing on the book to find. Posting now would put a second
			// entry behind one liability, which is worse than waiting a cycle.
			if (sinceMs(order.updatedAt, now) < POST_GRACE_MS) continue

			try {
				// Read again: a repost during the walk leaves the entry that was listed gone and another up.
				const current = await this.store.get(order.id)
				if (!current || current.commitment !== order.commitment) continue
				if (sinceMs(current.updatedAt, now) < POST_GRACE_MS) continue
				// A posting still under way here will put the entry up itself, however long
				// ago it last wrote the row. Only one a dead process left is posted again.
				if (this.posting.has(order.id)) continue
				// The entry that would not come down can be this order's own, when its last
				// posting never had an answer written, and posting again would put a second
				// one behind it.
				if (lingering && (!current.commitment || current.status === "resizing")) continue

				this.logger.warn({ id: order.id }, "Limit order has no entry on the orderbook; posting it again")
				// Without the cancel `repost` leads with: the entry is already gone.
				const posted = await this.repost({ ...current, commitment: null })
				// Counted on a posting that landed, not on the attempt: `repost` also
				// retires an order that has expired and reports a refusal on the row.
				if (posted?.commitment) report.reposted++
			} catch (err) {
				this.logger.error({ id: order.id, err }, "Could not post the limit order again")
			}
		}

		return report
	}

	/**
	 * Withdraws a posting that no longer describes the order and posts it again.
	 * Answers whether a new posting landed. Two things make one stale: it was signed
	 * for an EntryPoint its fill chain no longer uses, or it quotes more than the
	 * order has left. The second is what a fill leaves behind when the old entry
	 * would not come down: the account refuses any fill past the order's budget, so
	 * the entry advertises output that can only revert.
	 *
	 * The row is read again and claimed first: a fill can have worked
	 * it down or started its own repost since reconciliation listed it, and that
	 * write is the one to follow. A fill that lands once the claim is taken cannot
	 * sync the row, which is `resizing`; the repost lowers the order to the chain's
	 * tally before it posts, and `resize` waits for this to finish. The EntryPoint
	 * is only written with a posting that landed, so a pass cut short anywhere leaves a row the next pass still
	 * reads as stale, or as having no entry, and finishes the job.
	 *
	 * A chain with no EntryPoint configured has nothing to sign a replacement for, so
	 * its posting is left up rather than withdrawn.
	 */
	private async replaceStale(listed: LimitOrder, entry: PostedOrder, now: Date): Promise<boolean> {
		const entryPoint = this.configService.getEntryPointAddress(listed.fillChain)
		const isStale = (order: LimitOrder) =>
			(!!entryPoint && !sameAddress(signedFor(order), entryPoint)) || quotesTooMuch(entry, order)
		if (!isStale(listed)) return false
		if (!entryPoint) {
			this.logger.warn(
				{ id: listed.id, fillChain: listed.fillChain },
				"No EntryPoint is configured to sign the limit order's stale posting again; leaving it up",
			)
			return false
		}

		const order = await this.store.get(listed.id)
		if (!order || order.commitment !== listed.commitment || !isStale(order)) return false
		// A `resizing` row belongs to the repost that claimed it. One still under way in
		// this process is left to finish, however long it takes. One a dead process left
		// can only be told by the row having sat untouched since.
		const claimable =
			order.status === "open" || (order.status === "resizing" && sinceMs(order.updatedAt, now) >= POST_GRACE_MS)
		if (!claimable || this.posting.has(order.id)) return false

		// Taken in the same tick the claim is written in, so a resize either claimed
		// the row first or finds this one to wait for.
		return this.hold(order.id, () => this.signAgain(order, entry, entryPoint))
	}

	private async signAgain(order: LimitOrder, entry: PostedOrder, entryPoint: HexString): Promise<boolean> {
		// A `resizing` row is claimed as `resizing`, which a repost still holding it would
		// satisfy too: the caller has made sure no posting of the order is under way here.
		const claimed = await this.store.setStatus(order.id, "resizing", null, [order.status])
		if (!claimed) return false

		this.logger.warn(
			{
				id: order.id,
				commitment: order.commitment,
				signedFor: signedFor(order),
				entryPoint,
				quoted: entry.quotedAmount,
				remaining: order.remaining,
			},
			"Limit order's posting is for an old EntryPoint or more than the order has left; signing it again",
		)
		const posted = await this.postAgain(claimed)
		// An entry that would not come down leaves the row on its old posting, and its old nonce.
		return !!posted?.commitment && posted.orderNonce !== order.orderNonce
	}

	/**
	 * Lowers every open order's `remaining` to what the solver's account will still
	 * pay for it, and puts the order back on the book at that size.
	 *
	 * The account tallies each order's payouts on the fill chain and refuses a fill
	 * that would take the tally past the order's size. Settlement brings an order
	 * down to its tally after each fill; this pass catches what that missed: a sync
	 * that failed, a chain read that did not yet show the fill, a store restored
	 * from an older copy. A tally behind the store changes nothing: `remaining` is
	 * never raised.
	 *
	 * Answers how many orders were lowered.
	 */
	async reconcileTallies(): Promise<number> {
		let lowered = 0
		for (const order of await this.store.list({ status: "open" })) {
			try {
				// Settlement lowers an order after each fill, so one lowered here is one it missed.
				if (await this.lowerToTally(order, "warn")) lowered++
			} catch (err) {
				this.logger.error({ id: order.id, err }, "Could not bring the limit order in line with its on-chain tally")
			}
		}
		return lowered
	}

	/**
	 * Brings one order's `remaining` down to its on-chain tally and puts it back on
	 * the book at that size, or closes it under the dust floor: what
	 * {@link reconcileTallies} does for every open order.
	 *
	 * The tally is read at `blockNumber` when given: a fill passes the block it landed
	 * in, so an endpoint lagging behind it cannot answer with the tally from before the
	 * fill. The periodic pass reads the latest block.
	 *
	 * The read falls back to the latest block when the pinned one fails.
	 *
	 * Answers whether the order was lowered. False when it is not `open` (also when a
	 * repost takes it between the check and the write), or when the tally leaves it where it is, including a chain that has not yet counted a
	 * fill and a tally that cannot be read (logged by the read). Throws when the chain
	 * cannot be read for the token's decimals, or the store or orderbook fail;
	 * settlement catches that and the periodic pass follows up.
	 */
	async syncToChain(id: string, blockNumber?: bigint): Promise<boolean> {
		const order = await this.store.get(id)
		if (!order || order.status !== "open") return false
		return this.lowerToTally(order, "info", blockNumber)
	}

	private async lowerToTally(order: LimitOrder, level: "info" | "warn", blockNumber?: bigint): Promise<boolean> {
		const clamped = await this.clampToTally(order, TALLY_PATH, level, blockNumber)
		if (!clamped) return false
		await this.resize(clamped, BigInt(order.remaining) - BigInt(clamped.remaining))
		return true
	}

	/**
	 * The order as the store now holds it when its tally lowered it, null when it was left alone.
	 *
	 * `only` is the statuses the row may hold for the clamp to apply, so a row that moved to
	 * another between the caller's read and this write is not touched.
	 */
	private async clampToTally(
		order: LimitOrder,
		only: readonly LimitOrderStatus[],
		level: "info" | "warn",
		blockNumber?: bigint,
	): Promise<LimitOrder | null> {
		const token = this.assetRegistry.getAddress(limitOrderLegs(order).output, order.fillChain)
		if (!token) return null

		// The token's own decimals rather than the orderbook's registry: the tally is
		// kept in the token's units, and the cap each bid carries comes from this read.
		const decimals = await this.contractService.getTokenDecimals(token, order.fillChain)
		const budget = budgetFor(order, token, decimals)
		let spent = await this.contractService.limitOrderSpent(order.fillChain, budget.budgetId, blockNumber)
		if (spent === null && blockNumber !== undefined) {
			// A node that pruned the fill's block, or has not reached it, cannot answer a pinned
			// read. The clamp only ever lowers, so one read at the latest block is safe: the
			// tally never shrinks, and an endpoint still behind the fill leaves the row where it
			// is for the periodic pass.
			this.logger.trace(
				{ id: order.id, blockNumber: blockNumber.toString() },
				"Could not read the limit order's tally at the fill's block; reading the latest block",
			)
			spent = await this.contractService.limitOrderSpent(order.fillChain, budget.budgetId)
		}
		if (spent === null) return null

		// A size finer than the token truncates into the cap, which leaves `remaining`
		// above the room by less than one unit of the token. No bid could pay that
		// out, so it is not worth a repost.
		const room = budgetRoom(budget, spent, decimals)
		const over = BigInt(order.remaining) - room
		if (over < toScaled(1n, decimals)) return null

		const clamped = await this.store.clampRemaining(order.id, room.toString(), only)
		if (!clamped) return null

		this.logger[level](
			{
				id: order.id,
				before: order.remaining,
				after: clamped.remaining,
				spent: spent.toString(),
				cap: budget.cap.toString(),
			},
			"Lowered the limit order to what its on-chain tally has left",
		)
		return clamped
	}

	/**
	 * Withdraws every order that has outlived the operator's own `expiresAt`.
	 *
	 * The matcher refuses an expired order, so leaving it alone would advertise
	 * depth that no swapper could ever draw on: renewal would keep its posting
	 * alive and reconciliation would put it back if it lapsed. The orderbook's own
	 * entry expiry does not cover this, since a posting is renewed long before it
	 * reaches its TTL.
	 */
	async expireStale(now: Date = new Date()): Promise<number> {
		const stale = (await this.live()).filter((order) => hasExpired(order.expiresAt, now))
		for (const order of stale) {
			try {
				await this.retire(order)
			} catch (err) {
				this.logger.error({ id: order.id, err }, "Could not withdraw the expired limit order")
			}
		}
		return stale.length
	}

	/**
	 * Takes an expired order off the book and closes the row, and reports it so the bids
	 * it priced, which would otherwise still pay out at its price, are retracted.
	 *
	 * Guarded like every other posting write: an order the operator cancelled, or a fill
	 * closed, while the entry was coming down keeps that status and is not reported here.
	 */
	private async retire(order: LimitOrder): Promise<LimitOrder | null> {
		this.logger.info({ id: order.id, expiresAt: order.expiresAt }, "Limit order has expired; withdrawing it")
		if (order.commitment) await this.withdraw(order.commitment as HexString)
		const expired = await this.store.setPosting(
			order.id,
			{
				commitment: null,
				bookExpiresAt: null,
				bookPrice: null,
				orderNonce: order.orderNonce,
				entryPoint: null,
				status: "expired",
				lastError: null,
			},
			POSTABLE,
		)
		if (expired) this.report({ kind: "expired", order: expired })
		return expired
	}

	/** Every order that has a posting on the book, or should have one. */
	private async live(): Promise<LimitOrder[]> {
		const [open, resizing] = await Promise.all([
			this.store.list({ status: "open" }),
			this.store.list({ status: "resizing" }),
		])
		return [...open, ...resizing]
	}

	/**
	 * Whether `commitment`, which no live row held as the walk began, is ours after all: a
	 * posting under way sent it and has yet to write the answer to its row, or a live row holds
	 * it by now. Anything else is nobody's, whatever else is being posted, and that includes an
	 * entry a closed row kept because its withdrawal got no answer.
	 */
	private async isOurs(commitment: HexString): Promise<boolean> {
		const wanted = commitment.toLowerCase()
		// Asked before the rows are read: a posting writes its row before it stops being
		// unanswered, so an entry that is neither by then was never a posting on its way.
		for (const sent of this.unanswered) if (sent.has(wanted)) return true
		return (await this.live()).some((order) => order.commitment?.toLowerCase() === wanted)
	}

	/** Whether any row, live or closed, records `commitment` as its posting. */
	private async isRecorded(commitment: HexString): Promise<boolean> {
		const wanted = commitment.toLowerCase()
		return (await this.store.list()).some((order) => order.commitment?.toLowerCase() === wanted)
	}

	/** Every entry the orderbook holds for this solver, walked to the last page. */
	private async postedOrders(): Promise<PostedOrder[]> {
		const entries: PostedOrder[] = []
		let cursor: string | undefined
		do {
			const page = await this.client.myOrders(this.signer.address, cursor)
			entries.push(...page.orders)
			cursor = page.cursor
		} while (cursor)
		return entries
	}

	private async hasPostings(): Promise<boolean> {
		return (await this.live()).some((order) => order.commitment)
	}

	/** The heartbeat key while its authorisation holds, or undefined when the main key has to sign. */
	private delegatedHeartbeatSigner(): Signer | undefined {
		return (this.heartbeatSignerUntil ?? 0) > Date.now() ? this.heartbeatSigner : undefined
	}

	/**
	 * Signs with the heartbeat key while it is authorised. When the orderbook refuses it, the
	 * main key signs this heartbeat and every one until the key is authorised again. A missed
	 * heartbeat is a suspension, so no failure here may cost one.
	 */
	private async signAndHeartbeat(timestamp: number): Promise<HeartbeatResult> {
		const held = this.heartbeatSignerUntil
		const delegated = this.delegatedHeartbeatSigner()
		if (!delegated) return this.sendHeartbeat(this.signer, timestamp)

		const result = await this.sendHeartbeat(delegated, timestamp)
		if (result.kind === "accepted" || TIMESTAMP_OBJECTIONS.includes(result.code)) return result

		this.logger.warn({ code: result.code }, "Orderbook refused the heartbeat key; the main key signs meanwhile")
		// An authorisation that landed while this heartbeat was out is newer than the refusal.
		if (this.heartbeatSignerUntil === held) this.heartbeatSignerUntil = undefined
		// Only a lapse is put right by authorising again straight away. A key another process
		// replaced waits for reconciliation, so two of them never take turns paying every tick.
		if (result.code === "HEARTBEAT_SIGNER_EXPIRED") {
			this.renewHeartbeatSigner(delegated)
				.then((until) => {
					this.heartbeatSignerUntil = until
				})
				.catch((err) => this.logger[retriedFailureLevel(err)]({ err }, "Could not authorise the heartbeat key"))
		}
		return this.sendHeartbeat(this.signer, timestamp)
	}

	private async sendHeartbeat(signer: Signer, timestamp: number): Promise<HeartbeatResult> {
		// The heartbeat is always the solver's, whichever key signs it.
		const solver = this.signer.address
		const signature = await this.signMessage(signer, {
			types: HEARTBEAT_TYPES,
			primaryType: "Heartbeat",
			message: { solver, timestamp },
		})
		return this.client.heartbeat({ solver, timestamp, signature })
	}

	/**
	 * Re-authorises the heartbeat key in the background once it is within a few ticks of lapsing,
	 * so a slow main signer never holds a heartbeat up. Only a key still held is renewed; one that
	 * has lapsed is left to reconciliation, so an orderbook that keeps failing costs a few tries
	 * rather than a signature every tick.
	 */
	private renewLapsingHeartbeatSigner(): void {
		const delegated = this.delegatedHeartbeatSigner()
		if (!delegated) return
		this.renewalMarginMs()
			.then(async (marginMs) => {
				if ((this.heartbeatSignerUntil ?? 0) - Date.now() > marginMs) return
				this.heartbeatSignerUntil = await this.renewHeartbeatSigner(delegated)
			})
			.catch((err) => this.logger[retriedFailureLevel(err)]({ err }, "Could not renew the heartbeat key"))
	}

	/**
	 * How long before the heartbeat key lapses to start renewing it. Never more than half its
	 * TTL, or a short one would put every tick inside the margin.
	 */
	private async renewalMarginMs(): Promise<number> {
		const ticksMs = HEARTBEAT_SIGNER_RENEWAL_TICKS * (await this.heartbeatIntervalMs())
		const ttlSecs = await this.heartbeatSignerTtlSecs()
		return ttlSecs === null ? ticksMs : Math.min(ticksMs, ttlSecs * 500)
	}

	private async heartbeatSignerTtlSecs(): Promise<number | null> {
		const cached = this.cachedHeartbeatSignerTtl
		if (cached && Date.now() - cached.readAt < LIMITS_TTL_MS) return cached.secs
		const secs = await this.client.heartbeatSignerTtlSecs()
		this.cachedHeartbeatSignerTtl = { secs, readAt: Date.now() }
		return secs
	}

	/**
	 * Has the main key authorise `heartbeatSigner`, answering when the authorisation lapses or
	 * undefined when the orderbook refused it. A request that got no answer throws, and so does a
	 * refusal of this message's timestamp alone, leaving any authorisation still held to run out
	 * on its own while the next tick or reconciliation tries again.
	 */
	private renewHeartbeatSigner(heartbeatSigner: Signer): Promise<number | undefined> {
		this.authorizing ??= this.signAndAuthorize(heartbeatSigner).finally(() => {
			this.authorizing = undefined
		})
		return this.authorizing
	}

	private async signAndAuthorize(heartbeatSigner: Signer): Promise<number | undefined> {
		const solver = this.signer.address
		const signer = heartbeatSigner.address
		const timestamp = nowSecs()
		const signature = await this.signMessage(this.signer, {
			types: AUTHORIZE_HEARTBEAT_SIGNER_TYPES,
			primaryType: "AuthorizeHeartbeatSigner",
			message: { solver, signer, timestamp },
		})
		const result = await this.client.authorizeHeartbeatSigner({ solver, signer, timestamp, signature })
		if (result.kind === "rejected" && TIMESTAMP_OBJECTIONS.includes(result.code)) {
			throw new Error(`Orderbook refused the authorisation's timestamp: ${result.code}`)
		}
		if (result.kind === "rejected") {
			this.logger.info(
				{ code: result.code, message: result.message },
				"Orderbook refused the heartbeat key; the main key signs heartbeats meanwhile",
			)
			return undefined
		}
		// One main key signature each, logged so an operator can match them against a signing bill.
		this.logger.info({ signer, authorizedUntil: result.authorizedUntil }, "Main key authorised the heartbeat key")
		// A lapse already inside the renewal margin, or one this clock cannot place, would have
		// the main key renew it on every tick.
		const until = Date.parse(result.authorizedUntil ?? "")
		if (!(until - Date.now() > (await this.renewalMarginMs()))) {
			this.logger.warn(
				{ authorizedUntil: result.authorizedUntil },
				"Heartbeat key authorisation is too short to keep; the main key signs heartbeats meanwhile",
			)
			return undefined
		}
		return until
	}

	/** Signs one of the orderbook's EIP-712 messages under the domain it publishes. */
	private async signMessage(signer: Signer, payload: Omit<TypedDataPayload, "domain">): Promise<HexString> {
		const { eip712DomainName, eip712DomainVersion } = (await this.limits()).serverInfo
		return signer.signTypedData({ domain: { name: eip712DomainName, version: eip712DomainVersion }, ...payload })
	}

	/**
	 * A token's decimals on the fill chain.
	 *
	 * The orderbook publishes its own registry, and every post and repost needs
	 * both sides, so taking them from the limits already cached here saves two
	 * chain reads each time. It is the same registry the server prices against,
	 * which is what makes it the right source rather than merely a cheap one. A
	 * chain or symbol it does not list falls back to the token itself.
	 */
	private async decimalsFor(symbol: string, token: HexString, chain: string): Promise<number> {
		const published = (await this.limits()).chains
			?.find((entry) => entry.id === chain)
			?.tokens.find((entry) => entry.symbol === symbol)
		return published ? published.decimals : this.contractService.getTokenDecimals(token, chain)
	}

	/** The orderbook's dust floor for what this order pays out, or zero when it names none. */
	private async dustFloor(order: LimitOrder): Promise<bigint> {
		const paid = order.side === "BID" ? order.quote : order.base
		const { serverInfo } = await this.limits()
		const floor = serverInfo.minOrderSizes.find((entry) => entry.symbol === paid)
		return floor ? BigInt(floor.size) : 0n
	}

	/** Builds and submits the posting, then writes the orderbook's answer onto the row. */
	private async post(order: LimitOrder): Promise<PostedLimitOrder> {
		// What this posting sends stays marked until its answer is on the row, or it has
		// taken its own entry down again: see `unanswered`.
		const sent = new Set<string>()
		this.unanswered.add(sent)
		try {
			return await this.record(order, await this.submit(order, sent))
		} finally {
			this.unanswered.delete(sent)
		}
	}

	/** Writes the orderbook's answer to a posting onto the row. */
	private async record(
		order: LimitOrder,
		{ result, orderNonce, entryPoint }: { result: SubmitOrderResult; orderNonce: bigint; entryPoint: HexString },
	): Promise<PostedLimitOrder> {
		if (result.kind === "accepted" || result.kind === "unchanged") {
			const posted = result.order
			this.logger.info(
				{ id: order.id, commitment: posted.commitment, price: posted.price, entryPoint },
				"Limit order posted to the orderbook",
			)
			const stored = await this.store.setPosting(
				order.id,
				{
					commitment: posted.commitment,
					bookExpiresAt: posted.expiresAt,
					bookPrice: posted.price,
					orderNonce: orderNonce.toString(),
					// An entry the orderbook already held was signed by an earlier attempt,
					// for whichever EntryPoint was current then. Recorded as unknown, which
					// reconciliation reads as v0.8 and signs again once the chain is past it.
					entryPoint: result.kind === "accepted" ? entryPoint : null,
					status: "open",
					lastError: null,
				},
				POSTABLE,
			)
			if (!stored) {
				// The operator cancelled it, or the sweep expired it, while this posting
				// was in flight. Writing it back as open would undo that, so the entry
				// the orderbook has just taken comes down instead.
				this.logger.warn(
					{ id: order.id, commitment: posted.commitment },
					"Limit order moved on while it was being posted; withdrawing the entry",
				)
				await this.withdraw(posted.commitment)
				return { order: (await this.store.get(order.id))!, result }
			}
			// A solver the orderbook has just met is suspended until it hears from it,
			// which is what `surfaced: false` is saying. The posting is also what makes
			// the heartbeat answerable, so it goes out now rather than on the next tick.
			if (result.kind === "accepted" && !result.surfaced) {
				await this.heartbeat().catch((err) =>
					this.logger.warn({ id: order.id, err }, "Could not heartbeat the posting into view"),
				)
			}
			return { order: stored!, result }
		}

		const message = `${result.code}: ${result.message}`

		// A failure is not a refusal. The orderbook could not decide the op, whether
		// its database was away or the request never landed, so the order stays open
		// with the reason on it and something posts it again later. Marking it
		// `rejected` would retire an order the operator still wants over one timeout.
		// Nor is a suspension: screening refuses a suspended solver's submissions
		// (`SOLVER_SUSPENDED`) only until a screen passes, and the orderbook keeps its
		// orders meanwhile. A ban (`SOLVER_FLAGGED`) is final, and is a refusal.
		const postLater =
			(result.kind === "failed" && result.retryable) ||
			(result.kind === "rejected" && result.code === "SOLVER_SUSPENDED")
		if (postLater) {
			this.logger.warn({ id: order.id, err: message }, "Could not post the limit order; leaving it to be posted again")
			// Guarded like the other writes here: a cancel or an expiry that landed while the
			// post was in flight owns the row, and says nothing is left to post again.
			const left = await this.store.setPosting(
				order.id,
				{
					commitment: null,
					bookExpiresAt: null,
					bookPrice: null,
					orderNonce: orderNonce.toString(),
					entryPoint: null,
					status: "open",
					lastError: message,
				},
				POSTABLE,
			)
			return { order: left ?? (await this.store.get(order.id))!, result }
		}

		this.logger.error({ id: order.id, err: message }, "Orderbook refused the limit order")
		// Guarded for the same reason: a refusal that arrives after the operator
		// cancelled says nothing about the row they left behind.
		const rejected = await this.store.setStatus(order.id, "rejected", message, POSTABLE)
		if (rejected) this.report({ kind: "rejected", order: rejected })
		return { order: rejected ?? (await this.store.get(order.id))!, result }
	}

	/**
	 * Submits the posting, answering a nonce the orderbook has already seen with a
	 * fresh one.
	 *
	 * The two refusals that say so are not the same thing. `REPLAYED` is an op hash
	 * it remembers for an order that is gone, and the nonce is the only way past.
	 * `ORDER_EXISTS` is a live entry sitting at that commitment: if it is ours, the
	 * posting has already happened and is taken as accepted, because posting again
	 * on a new nonce would put a second entry behind the same liability and record
	 * only the second one.
	 */
	private async submit(
		order: LimitOrder,
		sent: Set<string>,
	): Promise<{ result: SubmitOrderResult; orderNonce: bigint; entryPoint: HexString }> {
		const entryPoint = this.entryPointFor(order.fillChain)
		const orderNonce = BigInt(order.orderNonce)
		const attempt = await this.buildAndSubmit(order, orderNonce, entryPoint, sent)
		const first = attempt.result
		if (first.kind !== "rejected" || (first.code !== "REPLAYED" && first.code !== "ORDER_EXISTS")) {
			return { result: first, orderNonce, entryPoint }
		}

		if (first.code === "ORDER_EXISTS" && attempt.commitment) {
			const live = await this.entryAt(order, attempt.commitment)
			if (live) {
				this.logger.info({ id: order.id, commitment: live.commitment }, "This posting is already on the orderbook")
				return { result: { kind: "unchanged", order: live }, orderNonce, entryPoint }
			}
		}

		this.logger.warn({ id: order.id, code: first.code }, "Orderbook has seen this op before; reposting on a new nonce")
		const retried = orderNonce + 1n
		const { result } = await this.buildAndSubmit(order, retried, entryPoint, sent)
		return { result, orderNonce: retried, entryPoint }
	}

	/** The EntryPoint a posting on `chain` is signed for now. */
	private entryPointFor(chain: string): HexString {
		const entryPoint = this.configService.getEntryPointAddress(chain)
		if (!entryPoint) throw new LimitOrderValidationError(`No EntryPoint is configured for ${chain}`)
		return entryPoint
	}

	/**
	 * The entry the orderbook holds at `commitment`, if it holds one. A lookup that
	 * fails answers null, which sends the caller down the nonce-bump path it would
	 * have taken anyway.
	 */
	private async entryAt(order: LimitOrder, commitment: HexString): Promise<PostedOrder | null> {
		try {
			return await this.client.orderAt(this.signer.address, commitment)
		} catch (err) {
			this.logger.warn({ id: order.id, err }, "Could not read the entry the orderbook says exists")
			return null
		}
	}

	/**
	 * The orderbook's answer, and the commitment the op we sent hashes to. The commitment is
	 * added to `sent` before the op goes out, since the entry can be listed from then on.
	 */
	private async buildAndSubmit(
		order: LimitOrder,
		orderNonce: bigint,
		entryPoint: HexString,
		sent: Set<string>,
	): Promise<{ result: SubmitOrderResult; commitment?: HexString }> {
		const { commitment, userOp } = await this.buildUserOp(order, orderNonce, entryPoint)
		sent.add(commitment.toLowerCase())
		try {
			return { result: await this.client.submitOrder(userOp), commitment }
		} catch (err) {
			if (err instanceof OrderbookRequestError) {
				return { result: { kind: "failed", code: "REQUEST_FAILED", message: err.message, retryable: true }, commitment }
			}
			throw err
		}
	}

	private async buildUserOp(
		order: LimitOrder,
		orderNonce: bigint,
		entryPointAddress: HexString,
	): Promise<{ commitment: HexString; userOp: HexString }> {
		const baseToken = this.assetRegistry.getAddress(order.base, order.fillChain)!
		const quoteToken = this.assetRegistry.getAddress(order.quote, order.fillChain)!
		const [baseDecimals, quoteDecimals] = await Promise.all([
			this.decimalsFor(order.base, baseToken, order.fillChain),
			this.decimalsFor(order.quote, quoteToken, order.fillChain),
		])

		// A bid receives the base and pays the quote; an ask is the other way round.
		const [inputToken, outputToken] = order.side === "BID" ? [baseToken, quoteToken] : [quoteToken, baseToken]
		const { inputAmount, outputAmount } = signedAmounts({
			side: order.side,
			size: BigInt(order.remaining),
			price: BigInt(order.price),
			baseDecimals,
			quoteDecimals,
		})

		return this.contractService.prepareLimitOrderUserOp({
			fillChain: order.fillChain,
			entryPointAddress,
			inputToken,
			outputToken,
			inputAmount,
			outputAmount,
			orderNonce,
			ttlSecs: order.ttlSecs,
			acceptedSourceChains: order.acceptedSources,
		})
	}
}

/**
 * Where a new order's nonce starts.
 *
 * The posted op is built from the order's tokens, amounts, TTL and this nonce, and nothing else, so
 * two orders on the same terms sign byte-identical ops. The orderbook refuses any op it has seen
 * as REPLAYED and the poster bumps the nonce once, so an order re-created on the terms of two
 * earlier ones, which had used 0 and 1, was refused for good. A random 64-bit start keeps each
 * order's nonces its own; a resize still steps on from it by one.
 */
export function initialOrderNonce(): bigint {
	return BigInt(`0x${randomBytes(8).toString("hex")}`)
}

/** `symbol` as `book` spells it: its base or its quote, whichever it names. */
function spelledAs(book: { base: string; quote: string }, symbol: string): string {
	return normalizeSymbol(symbol) === normalizeSymbol(book.base) ? book.base : book.quote
}

function nowSecs(): number {
	return Math.floor(Date.now() / 1000)
}

/** The refusals that object only to a message's timestamp, which the next second puts right. */
const TIMESTAMP_OBJECTIONS: readonly MessageRejectionCode[] = ["SIGNATURE_REUSED", "SIGNATURE_EXPIRED"]

/** Whether this order is ours alone: a same-asset quote has no book to sit on. */
function isLocal(order: LimitOrder): boolean {
	return order.base === order.quote
}

/** Whether the operator's own expiry has passed. An unreadable one never has. */
function hasExpired(expiresAt: string | null, now: Date): boolean {
	if (!expiresAt) return false
	const at = Date.parse(expiresAt)
	return !Number.isNaN(at) && at <= now.getTime()
}


/** The EntryPoint an order's posting was signed for. One stored without it was signed for v0.8. */
function signedFor(order: LimitOrder): string {
	return order.entryPoint ?? ENTRY_POINT_V08
}

/**
 * Whether an entry quotes more than its order has left. A posting's output is `remaining`
 * cut to the token's own units, so one in step never quotes more than that.
 */
function quotesTooMuch(entry: PostedOrder, order: LimitOrder): boolean {
	return BigInt(entry.quotedAmount) > BigInt(order.remaining)
}

function sameAddress(a: string, b: string): boolean {
	return a.toLowerCase() === b.toLowerCase()
}

/** How long ago a row was written. Its stamps are UTC but not marked as such. */
function sinceMs(updatedAt: string, now: Date): number {
	const written = Date.parse(`${updatedAt.replace(" ", "T")}Z`)
	return Number.isNaN(written) ? Number.POSITIVE_INFINITY : now.getTime() - written
}

/**
 * Whether the orderbook is telling us the solver cannot cover this posting.
 *
 * `backed` is false before any balance has been read as well as when one falls
 * short, and a posting surfaces at its full quoted size until a cycle reaches
 * it. Only a `backed: false` a cycle actually decided is worth an operator's
 * attention; the rest is a posting that has simply not been looked at yet.
 */
function underFunds(entry: PostedOrder): boolean {
	return entry.resized === true || (entry.backed === false && !!entry.validatedAt)
}

/** What the operator has to act on: the posting is live but not covered in full. */
function underFunded(entry: PostedOrder): string {
	return entry.resized
		? `UNDER_FUNDED: the orderbook is advertising ${entry.advertisedSize} of the ${entry.quotedAmount} quoted`
		: "UNDER_FUNDED: the solver's balance does not cover this posting"
}
