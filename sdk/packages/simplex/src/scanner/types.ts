import type { HexString, Order, TokenInfo } from "@hyperbridge/sdk"
import type { LoggerContext } from "@/services/Logger"

/**
 * Shared event scanners.
 *
 * Scanning a chain is identical work for every filler: the `getLogs` filter is
 * `{ address: gateway, events: [OrderPlaced, OrderFilled, PartialFill, EscrowReleased] }` with
 * no filler-specific term, and rebuilding an `Order` from a log is a pure
 * function needing no further RPC. So N fillers on a chain issue N copies of the
 * same request stream unless they share one.
 *
 * Sharing is something you do on purpose: build a scanner, hand it to the fillers
 * that should share it, and close it when you are done. A filler started without
 * one builds its own private scanner and closes it on `stop()`, so nothing is
 * ever shared behind your back.
 */

/** A chain to scan. The same shape as a `chains` entry in the filler config. */
export interface ScannerChainConfig {
	/** One or more endpoints. Several enables quorum log scanning. */
	rpcUrls: string[]
	/** Carried so a config's `chains` array can be passed through unchanged; unused for scanning. */
	bundlerUrl?: string
	/**
	 * Chain id, when you already know it. Omit and it is read back from the
	 * endpoints at `create` time, which also proves they answer for one chain.
	 */
	chainId?: number
	/** IntentGateway address. Omit to take it from the SDK chain registry. */
	gateway?: HexString
}

/** An order observed on chain, with the log coordinates a cursor needs. */
export interface ScannedOrder {
	order: Order
	transactionHash: string
	/** Attribution tag the placer supplied; absent on pre-#1092 logs and on feeds that lack it. */
	graffiti?: HexString
	blockNumber: bigint
	blockHash: string
	logIndex: number
	/** State machine id of the chain it was observed on. */
	chain: string
	chainId: number
}

/** A fill observed on chain. */
export interface ScannedFill {
	commitment: HexString
	/**
	 * The address credited with the fill. `filler` is `indexed: false` on both
	 * `OrderFilled` and `PartialFill`, so it can never be narrowed to a topic
	 * filter — every subscriber receives every fill and matches its own address.
	 */
	filler: string
	chainId: number
	blockNumber: bigint
	blockHash: string
	logIndex: number
	/** Hash of the transaction that filled the order, when the log carried it. */
	transactionHash?: string
	/**
	 * What the filler handed over, as the log reported it. This is the amount a
	 * limit order is drawn down by, so a fill that carries none leaves the order
	 * untouched rather than guessed at.
	 */
	outputs: TokenInfo[]
	/** What the filler received: the escrow the gateway released for those outputs. */
	inputs: TokenInfo[]
	/**
	 * Whether this fill completed the order: `true` for `OrderFilled`, which the
	 * gateway emits only once every leg is filled, `false` for `PartialFill`. A
	 * scanner that cannot tell leaves it unset, and the fill is not treated as
	 * closing the order.
	 */
	complete?: boolean
}

/**
 * An escrow the gateway released to a solver. It is emitted on a cross-chain order's source chain
 * when Hyperbridge delivers the `RedeemEscrow` message a fill dispatched, once per withdrawal, so a
 * partially redeemed order can release more than once.
 */
export interface ScannedEscrowRelease {
	commitment: HexString
	/** The solver paid. Not indexed, so every subscriber receives every release and matches its own address. */
	solver: string
	/** What was released to the solver. */
	tokens: TokenInfo[]
	chainId: number
	blockNumber: bigint
	blockHash: string
	logIndex: number
	transactionHash?: string
}

/** What {@link OrderScanner.create} needs to start scanning. */
export interface OrderScannerOptions {
	/** Chains to scan. The same shape as the filler config's `chains` array. */
	chains: ScannerChainConfig[]
	/**
	 * Seconds between scans of each chain. Defaults to 3, the same default
	 * `blockScanIntervalSeconds` carries. Minimum 0.1.
	 */
	scanIntervalSecs?: number
	/** Where this scanner logs. Defaults to the process-wide fallback context. */
	loggers?: LoggerContext
}

export interface OrderScannerHandlers {
	onOrder(event: ScannedOrder): void
	onFill(event: ScannedFill): void
	/** Optional, so a subscriber or a custom scanner written before it still compiles. */
	onEscrowReleased?(event: ScannedEscrowRelease): void
	/**
	 * A scan failed. Informational — the scanner retries on its own schedule and
	 * never advances its cursor past a range it could not read.
	 */
	onError?(error: unknown, chainId: number): void
}

export interface Subscription {
	/** Detaches this subscriber. Does not stop the scanner. */
	close(): void
	/**
	 * Events dropped because this subscriber could not keep up. Non-zero means
	 * orders were missed: a scanner never blocks on a slow subscriber, because one
	 * would otherwise stall every other filler reading from it.
	 */
	readonly dropped: number
}

/**
 * A live feed of gateway events for a fixed set of chains.
 *
 * Delivery is at-least-once and per-chain FIFO. Subscribers de-duplicate on
 * `order.id` — `EventMonitor` does, and a custom subscriber must too.
 */
export interface OrderScanner {
	/** Receives events for every chain in the scanner; subscribers match on `chainId`. */
	subscribe(handlers: OrderScannerHandlers): Subscription
	/** Chain ids currently scanned. */
	chains(): number[]
	/** Begins scanning another chain. */
	addChain(chain: ScannerChainConfig): Promise<number>
	/** Points a chain at different endpoints, keeping its cursor so no block is skipped. */
	setRpcUrls(chainId: number, rpcUrls: string[]): Promise<void>
	/** Stops scanning a chain. Subscribers simply stop seeing it. */
	removeChain(chainId: number): Promise<void>
	/** Stops every scan loop. The scanner cannot be reused afterwards. */
	close(): Promise<void>
}
