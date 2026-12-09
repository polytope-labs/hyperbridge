# 2026-12-09 — Noisy logs move to trace, and an event for redeemed escrows

At the default `info` level, Simplex logged every failure it recovers from on its own, and every
internal step of an order it bid on. On free RPCs that was most of the log. These now log at `trace`.

## Endpoint and quorum failures

- `QuorumPublicClient.noteFailure`: an endpoint benched for a rate limit, a lagging head or a
  malformed response.
- `resolveChainConfigs`: an endpoint that could not report its chain id at startup.
- `ChainScanner`: `retryPromise` attempts (its `retryLogger` used to lift them to warn),
  `Error in block scanner`, the stall watchdog and its recovery line, and the scan-range narrowing.
- `EventMonitor`: `Order scanner reported a scan failure`, which repeated the scanner's own line.

A quorum that cannot be reached still throws a `QuorumError` naming every endpoint, and the
scanner never advances its cursor past a range it could not read.

## Orderbook upkeep

`retriedFailureLevel(err)` in `orderbook/client.ts` picks the level for a failed orderbook request
that the next tick retries. It returns `trace` for an `OrderbookRequestError` that got no answer
(unreachable, timed out, or a body that was not the orderbook's), and `warn` for an
`OrderbookGraphqlError`, where the orderbook answered and refused. It is used for the lifecycle
passes (`Orderbook <pass> failed; trying again next tick`), the limits refresh and the heartbeat key
authorisation and renewal. `Heartbeat brought suspended postings back` stays at `warn`. It is the
line that says postings were suspended.

## Periodic reads

These are best-effort reads that keep the last value or try again: the BRIDGE balance read in
`HyperbridgeBidVenue`, the vault, orderbook-books and Hyperbridge reads in `BalanceProvider`,
Binance status polling, the bundler gas-estimate retry, `Previous rebalance still running`, and
the limit order tally fallback to the latest block.

## Per-order steps

The scanner's `Found OrderPlaced/OrderFilled events in block scan` and its `New order detected`,
which repeated the filler's own line. Also `Caching gas estimate`, `Estimate`,
`FX swap profitability evaluation`, `Order evaluation complete`, `Executing order`,
`Using paymaster for bid UserOp`, `Prepared bid UserOp` and `Order execution completed`. At `info`
an order now shows `New order detected`, then its skip reason or `Bid posted to the orderbook` /
`Bid submitted successfully`, then the fill.

Startup lines are unchanged.

## Trade-off

A chain whose endpoints all stay down, or an orderbook that stays unreachable, no longer shows at
`info` or `warn`. For the orderbook, a resulting suspension still shows when it ends.
## `escrow:redeemed`

The scanner now also reads `EscrowReleased`, which the gateway emits on a cross-chain order's source
chain when Hyperbridge delivers the `RedeemEscrow` message a fill dispatched. It is emitted once per
withdrawal, so a partially redeemed order can release more than once. It reaches subscribers through
the optional `OrderScannerHandlers.onEscrowReleased`, as a `ScannedEscrowRelease` (exported). A custom
scanner or subscriber written before it still compiles.

`EventMonitor` forwards a release only when `solver` is this filler's address, and only once per
log: the key is the chain, the transaction hash and the log index, not the commitment. `Simplex`
emits it as `escrow:redeemed` with `{ commitment, chainId, tokens, txHash }`, where `chainId` is the
source chain and `tokens` are what was released.
