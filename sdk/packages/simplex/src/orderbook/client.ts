import type { HexString } from "@hyperbridge/sdk"
import { defaultLoggerContext, type Logger, type LoggerContext } from "@/services/Logger"
import type {
	AuthorizeHeartbeatSignerResult,
	CancelOrderResult,
	FailureCode,
	HeartbeatResult,
	MessageRejectionCode,
	OrderbookLimits,
	OrderbookSnapshot,
	OrderbookFilters,
	OrderbookLevelOrder,
	OrderbookLevelQuery,
	PostedBid,
	PostedOrder,
	PostedOrderPage,
	RejectionCode,
	ScreeningFailureCode,
	ScreenOrderResult,
	SolverStatus,
	SubmitBidResult,
	SubmitOrderResult,
} from "./types"

const LIMITS_QUERY = `
	query Limits {
		serverInfo {
			minOrderTtlSecs
			heartbeatIntervalSecs
			signatureSkewSecs
			maxBatchSize
			minOrderSizes { symbol size }
			chains
			eip712DomainName
			eip712DomainVersion
		}
		books { id base quote }
		chains { id name tokens { symbol decimals } }
	}
`

const LEVEL_FIELDS = "fillChain priceBucket price worstPrice baseSize quoteSize orderCount solverCount"

const SNAPSHOT_QUERY = `
	query OrderbookSnapshot($id: ID!, $sourceChain: String, $fillChain: String) {
		book(id: $id) {
			id base quote
			bids: levels(side: BID, sourceChain: $sourceChain, fillChain: $fillChain) { ${LEVEL_FIELDS} }
			asks: levels(side: ASK, sourceChain: $sourceChain, fillChain: $fillChain) { ${LEVEL_FIELDS} }
			bidLiquidity: availableLiquidity(side: BID, sourceChain: $sourceChain, fillChain: $fillChain)
			askLiquidity: availableLiquidity(side: ASK, sourceChain: $sourceChain, fillChain: $fillChain)
		}
		serverInfo { priceGranularities { book granularity } }
	}
`

const LEVEL_ORDERS_QUERY = `
	query OrderbookLevelOrders($id: ID!, $side: Side!, $fillChain: String, $sourceChain: String, $after: String) {
		book(id: $id) {
			orders(side: $side, fillChain: $fillChain, sourceChain: $sourceChain, first: 50, after: $after) {
				edges {
					node {
						solver { address }
						commitment fillChain price priceBucket advertisedSize quotedAmount resized expiresAt acceptedSources
					}
				}
				pageInfo { hasNextPage endCursor }
			}
		}
	}
`

/** A level holds a handful of orders; this bounds the walk if a side ever grows very deep. */
const LEVEL_ORDER_PAGES = 20

const POSTED_ORDER_FIELDS = "commitment side status price quotedAmount advertisedSize expiresAt acceptedSources"

const SUBMIT_ORDER_MUTATION = `
	mutation SubmitOrder($userOp: Bytes!) {
		submitOrder(userOp: $userOp) {
			__typename
			... on OrderAccepted { surfaced order { ${POSTED_ORDER_FIELDS} } }
			... on OrderUnchanged { order { ${POSTED_ORDER_FIELDS} } }
			... on OrderRejected { code message }
			... on OrderSubmissionFailed { failureCode: code message retryable }
		}
	}
`

const POSTED_BID_FIELDS = "commitment leg side fillChain sourceChain price amountIn amountOut expiresAt"

const SUBMIT_BID_MUTATION = `
	mutation SubmitBid($userOp: Bytes!) {
		submitBid(userOp: $userOp) {
			__typename
			... on BidAccepted { bid { ${POSTED_BID_FIELDS} } }
			... on BidUnchanged { bid { ${POSTED_BID_FIELDS} } }
			... on BidRejected { code message }
			... on BidSubmissionFailed { failureCode: code message retryable }
		}
	}
`

const ORDER_QUERY = `
	query OrderAt($solver: Address!, $commitment: Bytes!) {
		order(solver: $solver, commitment: $commitment) { ${POSTED_ORDER_FIELDS} }
	}
`

const HEARTBEAT_MUTATION = `
	mutation Heartbeat($solver: Address!, $timestamp: Int!, $signature: Bytes!) {
		heartbeat(solver: $solver, timestamp: $timestamp, signature: $signature) {
			__typename
			... on HeartbeatAccepted { reactivatedOrders heartbeatDueBy solver { status } }
			... on MessageRejected { code message }
		}
	}
`

const AUTHORIZE_HEARTBEAT_SIGNER_MUTATION = `
	mutation AuthorizeHeartbeatSigner($solver: Address!, $signer: Address!, $timestamp: Int!, $signature: Bytes!) {
		authorizeHeartbeatSigner(solver: $solver, signer: $signer, timestamp: $timestamp, signature: $signature) {
			__typename
			... on HeartbeatSignerAuthorized { signer authorizedUntil }
			... on MessageRejected { code message }
		}
	}
`

/**
 * Asked on its own rather than with the rest of `serverInfo`: an orderbook that predates
 * delegated heartbeats refuses the whole document over this one field.
 */
const HEARTBEAT_SIGNER_TTL_QUERY = `
	query HeartbeatSignerTtl {
		serverInfo { heartbeatSignerTtlSecs }
	}
`

const MY_ORDERS_QUERY = `
	query MyOrders($solver: Address!, $after: String) {
		solver(address: $solver) {
			status
			orders(first: 50, after: $after) {
				edges { node { ${POSTED_ORDER_FIELDS} resized backed validatedAt } }
				pageInfo { hasNextPage endCursor }
			}
		}
	}
`

const CANCEL_ORDER_MUTATION = `
	mutation CancelOrder($solver: Address!, $commitment: Bytes!, $timestamp: Int!, $signature: Bytes!) {
		cancelOrder(solver: $solver, commitment: $commitment, timestamp: $timestamp, signature: $signature) {
			__typename
			... on OrderCancelled { commitment }
			... on MessageRejected { code message }
		}
	}
`

const SCREEN_ORDER_MUTATION = `
	mutation ScreenOrder($solver: Address!, $commitment: Bytes!, $timestamp: Int!, $signature: Bytes!, $order: Bytes) {
		screenOrder(solver: $solver, commitment: $commitment, timestamp: $timestamp, signature: $signature, order: $order) {
			__typename
			... on OrderScreened { commitment verdict }
			... on MessageRejected { code message }
			... on ScreeningFailed { failureCode: code message retryable }
		}
	}
`

/** Its own document, not part of `limits`: an orderbook that predates screening refuses the field. */
const SCREENING_STATUS_QUERY = `
	query ScreeningStatus {
		serverInfo { screeningEnabled }
	}
`

/**
 * How long a `screenOrder` request may take. The orderbook gives one screening up to 25 seconds
 * (indexer, chain and screening provider) and cuts `/graphql` off at 30 with a 503, so waiting a
 * little past that receives its answer, or its 503, instead of abandoning work it is still doing.
 */
export const SCREEN_ORDER_TIMEOUT_MS = 35_000

/**
 * Every document this client sends.
 *
 * Exported so they can be held against the orderbook's published schema. A
 * misspelled field or a selection set the server would refuse is otherwise
 * invisible until a live request, since nothing here parses them.
 */
export const ORDERBOOK_DOCUMENTS = {
	limits: LIMITS_QUERY,
	snapshot: SNAPSHOT_QUERY,
	levelOrders: LEVEL_ORDERS_QUERY,
	submitOrder: SUBMIT_ORDER_MUTATION,
	submitBid: SUBMIT_BID_MUTATION,
	heartbeat: HEARTBEAT_MUTATION,
	authorizeHeartbeatSigner: AUTHORIZE_HEARTBEAT_SIGNER_MUTATION,
	heartbeatSignerTtl: HEARTBEAT_SIGNER_TTL_QUERY,
	myOrders: MY_ORDERS_QUERY,
	cancelOrder: CANCEL_ORDER_MUTATION,
	screenOrder: SCREEN_ORDER_MUTATION,
	screeningStatus: SCREENING_STATUS_QUERY,
} as const

/**
 * A GraphQL error the orderbook returned, or a transport failure reaching it.
 *
 * Distinct from a rejection: a rejection is the orderbook's considered answer
 * about an order, while this is the request never getting one. Callers back off
 * and retry these; they act on rejections.
 */
export class OrderbookRequestError extends Error {}

/**
 * The orderbook answered with GraphQL errors: it read the request and refused it as written, such
 * as a field or mutation it does not serve. Sending the same request again is refused the same
 * way. A subclass, so a caller that retries every {@link OrderbookRequestError} still does.
 */
export class OrderbookGraphqlError extends OrderbookRequestError {}

/**
 * No answer came from the orderbook: the request failed or timed out, or a gateway in front of it
 * said it is down or slow (HTTP 502, 503 or 504). Any other status, or a body that is not the
 * orderbook's, is an answer, and is not this.
 */
export class OrderbookUnreachableError extends OrderbookRequestError {}

/** Statuses a gateway answers with when the orderbook behind it is down or slow. */
const UNREACHABLE_STATUSES = new Set([502, 503, 504])

/**
 * The level for a failed orderbook request that the next tick retries: trace when no answer came
 * back, since an unreachable or slow orderbook recovers on its own, and warn for anything else,
 * such as a GraphQL error, an HTTP 403 or 404, or a result simplex does not know, which sending the
 * same request again will not fix.
 */
export function retriedFailureLevel(err: unknown): "trace" | "warn" {
	return err instanceof OrderbookUnreachableError ? "trace" : "warn"
}

/** An error's message, or the value itself as a string. */
export function describeError(err: unknown): string {
	return err instanceof Error ? err.message : String(err)
}

/**
 * The GraphQL endpoint for a configured orderbook URL.
 *
 * A deployment serves GraphQL under its base URL (`https://host/mainnet/graphql`), and an
 * operator who configures the base alone gets no useful failure: the host redirects to the
 * landing page, which refuses POST, and every request fails with `HTTP 405 Method Not Allowed`
 * — on the heartbeat interval, on reconciliation, and on every limit order. The suffix is added
 * here rather than demanded of the config.
 *
 * A URL that already ends in `/graphql`, and a query string or a custom path the operator meant,
 * are left alone.
 */
export function graphqlEndpoint(url: string): string {
	const trimmed = url.trim()
	if (trimmed.includes("?")) return trimmed
	const withoutTrailingSlash = trimmed.replace(/\/+$/, "")
	return withoutTrailingSlash.endsWith("/graphql") ? withoutTrailingSlash : `${withoutTrailingSlash}/graphql`
}

/**
 * Talks to one HyperFX orderbook over GraphQL.
 *
 * Stateless apart from the endpoint and timeout. Every method either returns the
 * orderbook's own answer, including its refusals, or throws
 * {@link OrderbookRequestError} because it could not get one.
 */
export class OrderbookClient {
	private logger: Logger
	/** The configured endpoint, with `/graphql` if it was left off. */
	private readonly url: string

	constructor(
		url: string,
		private readonly requestTimeoutMs: number,
		loggers: LoggerContext = defaultLoggerContext(),
	) {
		this.url = graphqlEndpoint(url)
		this.logger = loggers.get("orderbook")
	}

	/** The limits to validate against before posting, plus the books on offer. */
	async limits(): Promise<OrderbookLimits> {
		return this.request<OrderbookLimits>(LIMITS_QUERY, {})
	}

	/** The public book across all solvers, restricted to the selected route. */
	async snapshot(id: string, filters: OrderbookFilters = {}): Promise<OrderbookSnapshot | null> {
		const { book, serverInfo } = await this.request<{
			book: Omit<OrderbookSnapshot, "granularity"> | null
			serverInfo: { priceGranularities: Array<{ book: string; granularity: string }> }
		}>(SNAPSHOT_QUERY, {
			id,
			sourceChain: filters.sourceChain || null,
			fillChain: filters.fillChain || null,
		})
		if (!book) return null
		const granularity = serverInfo.priceGranularities.find((entry) => entry.book === book.id)?.granularity ?? null
		return { ...book, granularity }
	}

	/**
	 * The orders behind one price level. The orderbook filters orders by side and route but not by
	 * price bucket, so this walks the side's orders on the level's fill chain and keeps the bucket.
	 * Null when the book does not exist.
	 */
	async levelOrders(id: string, level: OrderbookLevelQuery): Promise<OrderbookLevelOrder[] | null> {
		const found: OrderbookLevelOrder[] = []
		let after: string | null = null
		for (let page = 0; page < LEVEL_ORDER_PAGES; page++) {
			const { book }: { book: { orders: RawLevelOrderPage } | null } = await this.request(LEVEL_ORDERS_QUERY, {
				id,
				side: level.side,
				fillChain: level.fillChain,
				sourceChain: level.sourceChain || null,
				after,
			})
			if (!book) return null
			for (const { node } of book.orders.edges) {
				if (node.priceBucket !== level.priceBucket) continue
				const { solver, priceBucket: _bucket, ...order } = node
				found.push({ ...order, solver: solver.address })
			}
			if (!book.orders.pageInfo.hasNextPage || !book.orders.pageInfo.endCursor) break
			after = book.orders.pageInfo.endCursor
		}
		return found
	}

	async submitOrder(userOp: HexString): Promise<SubmitOrderResult> {
		const { submitOrder } = await this.request<{ submitOrder: RawSubmitOrder }>(SUBMIT_ORDER_MUTATION, { userOp })
		switch (submitOrder.__typename) {
			case "OrderAccepted":
				return { kind: "accepted", order: submitOrder.order!, surfaced: submitOrder.surfaced ?? false }
			case "OrderUnchanged":
				return { kind: "unchanged", order: submitOrder.order! }
			case "OrderRejected":
				return { kind: "rejected", code: submitOrder.code as RejectionCode, message: submitOrder.message! }
			case "OrderSubmissionFailed":
				return {
					kind: "failed",
					code: submitOrder.failureCode!,
					message: submitOrder.message!,
					retryable: submitOrder.retryable ?? false,
				}
			default:
				throw new OrderbookRequestError(`Unknown submitOrder result ${submitOrder.__typename}`)
		}
	}

	/**
	 * Posts a bid on a swapper's order: the signed fill UserOp, SCALE-encoded, exactly as it goes
	 * to Hyperbridge. The orderbook verifies it as it does a limit order, except that it need not
	 * be phantom and carries no TTL, and accepts it only from a solver holding an active limit
	 * order on the leg's book filling on the order's destination (`NO_LIMIT_ORDER`). It serves
	 * the bid under the order's commitment for `serverInfo.bidTtlSecs`; there is no withdrawing
	 * it before then.
	 */
	async submitBid(userOp: HexString): Promise<SubmitBidResult> {
		const { submitBid } = await this.request<{ submitBid: RawSubmitBid }>(SUBMIT_BID_MUTATION, { userOp })
		switch (submitBid.__typename) {
			case "BidAccepted":
				return { kind: "accepted", bid: submitBid.bid! }
			case "BidUnchanged":
				return { kind: "unchanged", bid: submitBid.bid! }
			case "BidRejected":
				return { kind: "rejected", code: submitBid.code as RejectionCode, message: submitBid.message! }
			case "BidSubmissionFailed":
				return {
					kind: "failed",
					code: submitBid.failureCode!,
					message: submitBid.message!,
					retryable: submitBid.retryable ?? false,
				}
			default:
				throw new OrderbookRequestError(`Unknown submitBid result ${submitBid.__typename}`)
		}
	}

	/**
	 * The entry this solver holds at `commitment`, or null when it holds none.
	 *
	 * What tells `ORDER_EXISTS` from `REPLAYED`: the first means a live entry is
	 * already sitting there, and posting again on a new nonce would put a second
	 * one behind the same liability.
	 */
	async orderAt(solver: HexString, commitment: HexString): Promise<PostedOrder | null> {
		const { order } = await this.request<{ order: PostedOrder | null }>(ORDER_QUERY, { solver, commitment })
		return order
	}

	async cancelOrder(params: {
		solver: HexString
		commitment: HexString
		timestamp: number
		signature: HexString
	}): Promise<CancelOrderResult> {
		const { cancelOrder } = await this.request<{ cancelOrder: RawCancelOrder }>(CANCEL_ORDER_MUTATION, params)
		if (cancelOrder.__typename === "OrderCancelled") {
			return { kind: "cancelled", commitment: cancelOrder.commitment! }
		}
		if (cancelOrder.__typename === "MessageRejected") {
			return { kind: "rejected", code: cancelOrder.code as MessageRejectionCode, message: cancelOrder.message! }
		}
		throw new OrderbookRequestError(`Unknown cancelOrder result ${cancelOrder.__typename}`)
	}

	/**
	 * Asks the orderbook to screen the parties to a swapper's order, its user and beneficiary,
	 * against Elliptic. Signed as EIP-712 `ScreenOrder(solver, commitment, timestamp)`, from a
	 * solver holding an active order on the book (`NO_ACTIVE_ORDER`). `order` is
	 * `abi.encode(order)`, which the orderbook reads when its indexer has no record of the order,
	 * and in preference to that record when it has one. The signature is spent once checked, so
	 * any retry is signed again. Waits {@link SCREEN_ORDER_TIMEOUT_MS}, or the configured request
	 * timeout when that is longer.
	 */
	async screenOrder(params: {
		solver: HexString
		commitment: HexString
		timestamp: number
		signature: HexString
		order?: HexString
	}): Promise<ScreenOrderResult> {
		const { screenOrder } = await this.request<{ screenOrder: RawScreenOrder }>(
			SCREEN_ORDER_MUTATION,
			{ ...params, order: params.order ?? null },
			Math.max(this.requestTimeoutMs, SCREEN_ORDER_TIMEOUT_MS),
		)
		switch (screenOrder.__typename) {
			case "OrderScreened":
				if (screenOrder.verdict !== "FLAGGED" && screenOrder.verdict !== "UNFLAGGED") {
					throw new OrderbookRequestError(`Unknown screening verdict ${screenOrder.verdict}`)
				}
				return {
					kind: "screened",
					commitment: screenOrder.commitment!,
					flagged: screenOrder.verdict === "FLAGGED",
				}
			case "MessageRejected":
				return {
					kind: "rejected",
					code: screenOrder.code as MessageRejectionCode,
					message: screenOrder.message!,
				}
			case "ScreeningFailed":
				return {
					kind: "failed",
					code: screenOrder.failureCode!,
					message: screenOrder.message!,
					retryable: screenOrder.retryable ?? false,
				}
			default:
				throw new OrderbookRequestError(`Unknown screenOrder result ${screenOrder.__typename}`)
		}
	}

	/**
	 * Whether the orderbook screens orders: `serverInfo.screeningEnabled`. An orderbook that
	 * predates screening refuses the field, which throws {@link OrderbookGraphqlError}.
	 */
	async screeningEnabled(): Promise<boolean> {
		const { serverInfo } = await this.request<{ serverInfo: { screeningEnabled: boolean } }>(
			SCREENING_STATUS_QUERY,
			{},
		)
		return serverInfo.screeningEnabled
	}

	async heartbeat(params: { solver: HexString; timestamp: number; signature: HexString }): Promise<HeartbeatResult> {
		const { heartbeat } = await this.request<{ heartbeat: RawHeartbeat }>(HEARTBEAT_MUTATION, params)
		if (heartbeat.__typename === "HeartbeatAccepted") {
			return {
				kind: "accepted",
				status: heartbeat.solver?.status ?? "ACTIVE",
				reactivatedOrders: heartbeat.reactivatedOrders ?? 0,
				heartbeatDueBy: heartbeat.heartbeatDueBy ?? "",
			}
		}
		if (heartbeat.__typename === "MessageRejected") {
			return { kind: "rejected", code: heartbeat.code as MessageRejectionCode, message: heartbeat.message! }
		}
		throw new OrderbookRequestError(`Unknown heartbeat result ${heartbeat.__typename}`)
	}

	/**
	 * Lets `signer` heartbeat for `solver` until the returned `authorizedUntil`. Signed by the
	 * solver's main key over EIP-712 AuthorizeHeartbeatSigner(solver, signer, timestamp), and it
	 * replaces whichever heartbeat key the solver authorised before.
	 */
	async authorizeHeartbeatSigner(params: {
		solver: HexString
		signer: HexString
		timestamp: number
		signature: HexString
	}): Promise<AuthorizeHeartbeatSignerResult> {
		const { authorizeHeartbeatSigner: result } = await this.request<{ authorizeHeartbeatSigner: RawAuthorization }>(
			AUTHORIZE_HEARTBEAT_SIGNER_MUTATION,
			params,
		)
		if (result.__typename === "HeartbeatSignerAuthorized") {
			return { kind: "authorized", signer: result.signer!, authorizedUntil: result.authorizedUntil ?? null }
		}
		if (result.__typename === "MessageRejected") {
			return { kind: "rejected", code: result.code as MessageRejectionCode, message: result.message! }
		}
		throw new OrderbookRequestError(`Unknown authorizeHeartbeatSigner result ${result.__typename}`)
	}

	/**
	 * How long an authorised heartbeat key lasts, or null on an orderbook that predates them. That
	 * one refuses the field, which is an answer rather than a failure, so it is not logged as one.
	 * A request that gets no answer still throws.
	 */
	async heartbeatSignerTtlSecs(): Promise<number | null> {
		const body = await this.send<{ serverInfo: { heartbeatSignerTtlSecs: number } }>(HEARTBEAT_SIGNER_TTL_QUERY, {})
		return body.errors?.length ? null : (body.data?.serverInfo.heartbeatSignerTtlSecs ?? null)
	}

	/**
	 * One page of the solver's own orders as the orderbook holds them.
	 *
	 * A solver the orderbook has never accepted an order from is not an error:
	 * it answers with no solver at all, which reads here as an empty page.
	 */
	async myOrders(solver: HexString, after?: string): Promise<PostedOrderPage> {
		const { solver: row } = await this.request<{ solver: RawSolverOrders | null }>(MY_ORDERS_QUERY, {
			solver,
			after: after ?? null,
		})
		if (!row) return { orders: [], status: "SUSPENDED" }
		return {
			orders: row.orders.edges.map((edge) => edge.node),
			cursor: row.orders.pageInfo.hasNextPage ? (row.orders.pageInfo.endCursor ?? undefined) : undefined,
			status: row.status,
		}
	}

	private async request<T>(
		query: string,
		variables: Record<string, unknown>,
		timeoutMs: number = this.requestTimeoutMs,
	): Promise<T> {
		const body = await this.send<T>(query, variables, timeoutMs)
		if (body.errors?.length) {
			const message = body.errors.map((error) => error.message).join("; ")
			this.logger.warn({ url: this.url, message }, "Orderbook request failed")
			throw new OrderbookGraphqlError(message)
		}
		if (!body.data) throw new OrderbookRequestError("Orderbook returned no data")
		return body.data
	}

	/** Posts one GraphQL document and answers the body, errors and all. */
	private async send<T>(
		query: string,
		variables: Record<string, unknown>,
		timeoutMs: number = this.requestTimeoutMs,
	): Promise<{ data?: T; errors?: { message: string }[] }> {
		const controller = new AbortController()
		const timer = setTimeout(() => controller.abort(), timeoutMs)
		let response: Response
		try {
			response = await fetch(this.url, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ query, variables }),
				signal: controller.signal,
			})
		} catch (err) {
			throw new OrderbookUnreachableError(`Could not reach the orderbook at ${this.url}: ${describeError(err)}`)
		} finally {
			clearTimeout(timer)
		}

		if (!response.ok) {
			const Failure = UNREACHABLE_STATUSES.has(response.status)
				? OrderbookUnreachableError
				: OrderbookRequestError
			throw new Failure(`Orderbook at ${this.url} returned HTTP ${response.status} ${response.statusText}`)
		}

		return (await response.json().catch((err) => {
			throw new OrderbookRequestError(`Orderbook returned a body that is not JSON: ${describeError(err)}`)
		})) as { data?: T; errors?: { message: string }[] }
	}
}

interface RawSubmitOrder {
	__typename: string
	order?: PostedOrder
	surfaced?: boolean
	code?: string
	/**
	 * `OrderSubmissionFailed.code` under an alias. It is a `FailureCode` where
	 * `OrderRejected.code` is a `RejectionCode`, and one selection set cannot ask
	 * for two enums under one name.
	 */
	failureCode?: FailureCode
	message?: string
	retryable?: boolean
}

interface RawSubmitBid {
	__typename: string
	bid?: PostedBid
	code?: string
	/** `BidSubmissionFailed.code` under an alias, for the same reason as {@link RawSubmitOrder.failureCode}. */
	failureCode?: FailureCode
	message?: string
	retryable?: boolean
}

interface RawHeartbeat {
	__typename: string
	reactivatedOrders?: number
	heartbeatDueBy?: string
	solver?: { status: SolverStatus }
	code?: string
	message?: string
}

interface RawAuthorization {
	__typename: string
	signer?: string
	authorizedUntil?: string | null
	code?: string
	message?: string
}

interface RawSolverOrders {
	status: SolverStatus
	orders: { edges: { node: PostedOrder }[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } }
}

interface RawCancelOrder {
	__typename: string
	commitment?: HexString
	code?: string
	message?: string
}

interface RawScreenOrder {
	__typename: string
	commitment?: HexString
	verdict?: string
	code?: string
	/**
	 * `ScreeningFailed.code` under an alias. It is a `ScreeningFailureCode` where
	 * `MessageRejected.code` is a `MessageRejectionCode`, as in {@link RawSubmitOrder.failureCode}.
	 */
	failureCode?: ScreeningFailureCode
	message?: string
	retryable?: boolean
}

interface RawLevelOrderPage {
	edges: { node: Omit<OrderbookLevelOrder, "solver"> & { solver: { address: string }; priceBucket: string } }[]
	pageInfo: { hasNextPage: boolean; endCursor: string | null }
}
