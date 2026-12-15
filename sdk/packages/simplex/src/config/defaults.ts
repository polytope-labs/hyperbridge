import { TESTNET_CHAINS } from "@hyperbridge/sdk"

/** Orders the engine evaluates concurrently when the config does not say. */
export const DEFAULT_MAX_CONCURRENT_ORDERS = 5

/** How long an orderbook request waits before it is treated as unreachable. */
export const DEFAULT_ORDERBOOK_TIMEOUT_MS = 10_000

/** The orderbook simplex posts to when the config does not name another, per network. */
export const DEFAULT_ORDERBOOK_URLS = {
	mainnet: "https://orderbook.hyperfx.finance/mainnet/graphql",
	testnet: "https://orderbook.hyperfx.finance/testnet/graphql",
} as const

/** The network a chain is on, as the SDK classes it. A chain the SDK does not list as a testnet is mainnet. */
export function chainNetwork(chainId: number): "mainnet" | "testnet" {
	return TESTNET_CHAINS.has(`EVM-${chainId}`) ? "testnet" : "mainnet"
}

/**
 * Refuses to pick the default orderbook for chains on both networks: the default decides where
 * limit orders and bids go, so such a config has to name its orderbook.
 */
export function assertOneNetworkForDefaultOrderbook(chainIds: number[], orderbookUrl: string | undefined): void {
	if (orderbookUrl || new Set(chainIds.map(chainNetwork)).size < 2) return
	throw new Error("The chains are on both mainnet and testnet; set [orderbook] url to the orderbook to post to")
}

/** Defaults earlier releases wrote, which no longer serve an orderbook. The wizard replaces them. */
export const RETIRED_ORDERBOOK_URLS: readonly string[] = ["https://orderbook.hyperbridge.network/graphql"]

/** How often to reconcile local limit orders against the orderbook's copy. */
export const DEFAULT_RECONCILE_INTERVAL_SECS = 300

/**
 * Whole tokens a limit order that pays out the fill chain's fee token leaves out of the book.
 * A cross-chain fill pays the escrow-release dispatch fee in that token from the same wallet, so
 * an order sized to the whole balance leaves nothing to pay it with and every fill of it is
 * skipped. Fee tokens are dollar stablecoins, so this is $10.
 */
export const LIMIT_ORDER_FEE_RESERVE_TOKENS = 10n
