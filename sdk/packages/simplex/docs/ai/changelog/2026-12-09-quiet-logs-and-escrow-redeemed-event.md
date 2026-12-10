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
## `order:redeemed`

`EscrowRedemptionPoller` (`data/escrow-redemptions.ts`) reads the Hyperbridge indexer's
`iOrderV3EscrowReleases` for this solver every 30 seconds (`ESCROW_REDEMPTION_POLL_MS`). It asks for
releases at or after a timestamp cursor, oldest first, in pages of 50, and reports each one through the monitor's `escrowReleased` event, which `Simplex` emits as `order:redeemed` with
`{ commitment, chainId, tokens, txHash }`. `chainId` is the source chain, where the escrow was held.

- The cursor is `RuntimeState.escrowRedemptionCursor`, in seconds, written after each page. A first
  start begins at the current time. Later starts resume from the cursor, so a release that landed while
  the solver was down is reported when it is back. Redemption can come more than a day after the fill.
- The read includes the cursor's own second, and the releases already reported in that second are kept
  in memory. After a restart one of them can be reported again, so delivery is at-least-once.
- Same-chain fills are reported too: their escrow is released in the fill's own transaction, which the
  indexer records as a release like any other. A partial fill releases its share, so an order can be
  reported more than once. An indexer failure is logged at `trace`, and the next poll reads from the
  same cursor.
- The poller runs only with a signer. A watch-only solver runs on a throwaway key that nothing is
  released to.

## Optional `[orderbook]`

The `[orderbook]` section and its `url` are optional. Boot works out the network from the resolved
chains, the same way it picks the indexer URL, and uses `DEFAULT_ORDERBOOK_URLS[network]` when
`url` is left out. `OrderbookConfig.url` is optional in the type. `validateConfig` now refuses only an
empty `url`, and checks the other fields when the section is given. When the setup wizard updates a
config, it treats a section with no `url` like a built-in default, so the selected network's URL is
written.

## Typed events

`Simplex.on`, `once` and `off` take only the names in `SimplexEvents`, and `emit` takes only a
matching payload. The catch-all `(event: string, listener: (...args: never[]) => void)` overloads are
gone, so a misspelled event name is a compile error, and each listener's payload is typed from the
name. `tests/simplex-events.types.test.ts` holds `@ts-expect-error` checks that `tsc` enforces.

## Event names and payloads

The order events are named for what happened to the order, and every one names it by `commitment`.
`orderId` was the same value (`order.id = orderCommitment(order)` in `scanner/reconstruct.ts`) under a
second name. Transaction hashes are `txHash` throughout.

| Event | Was | Payload |
|---|---|---|
| `order:detected` | same name | `{ commitment, order, txHash, blockHash }` (`transactionHash` became `txHash`) |
| `order:skipped` | same name | `{ commitment, reason }` |
| `order:timing` | same name | `{ commitment, phase, durationSec }` |
| `order:bid` | `order:executed` | `{ commitment, success, error?, volumeUsd?, profitUsd? }` |
| `order:filled` | `order:filled-onchain` | `{ commitment, chainId, txHash?, outputs, inputs, complete }` |
| `order:lost` | `order:fill-observed` | `{ commitment, chainId, filler, txHash? }` |
| `order:redeemed` | `escrow:redeemed` | `{ commitment, chainId, txHash, inputs }` |

- The old bid-time `order:filled` is gone. Its `volumeUsd` and `profitUsd` ride on `order:bid`.
- `order:bid` dropped `strategy`, which was always the one engine, and the Hyperbridge extrinsic hash.
- `order:filled` dropped `filler`, which was always this solver. It gained the amounts and `complete`:
  false for a `PartialFill`, true for an `OrderFilled`.
- `order:lost` is emitted from `IntentFiller.handleRivalCompletion`. That runs when a rival's complete
  fill lands on an order we still have a live bid on. A rival's partial fill, and an order we never bid
  on, do not emit it.
- `PUBLIC_EVENTS` in `simplex.ts` maps each internal monitor event to its public name and payload, and
  replaces `EVENT_MAP` and `normalizePayload`. The internal events and their payloads are unchanged,
  because the activity feed reads them. `tests/simplex-public-events.test.ts` pins each mapping.
