# 2026-12-09 — Noisy logs move to trace, and an event for redeemed escrows

At the default `info` level, Simplex logged every failure it recovers from on its own, and every
internal step of an order it bid on. On free RPCs that was most of the log. These now log at `trace`.

## Endpoint and quorum failures

- `QuorumPublicClient.noteFailure`: an endpoint benched for a rate limit, a lagging head or a
  malformed response.
- `ChainScanner`: `retryPromise` attempts, a single `Error in block scanner`, and the scan-range
  narrowing.
- `EventMonitor`: `Order scanner reported a scan failure`, which repeated the scanner's own line.

What still shows at `warn` is a chain that is not being scanned:

- A run of failed passes. The third failed pass in a row logs `Block scanning keeps failing; this
  chain is not being scanned until it recovers` (`FAILING_PASSES_TO_WARN`), and the first good pass
  after it logs `Block scanning recovered`. The failures in between, and a pass that fails once and
  heals, stay at `trace`. This covers an expired RPC key or endpoints that never reach quorum.
- The stall watchdog and its recovery line, for a pass stuck past its budget.
- `resolveChainConfigs`' line for an endpoint that could not report its chain id at startup, once
  per endpoint, which is how a mistyped URL shows.
A quorum that cannot be reached still throws a `QuorumError` naming every endpoint, and the
scanner never advances its cursor past a range it could not read.

## Orderbook upkeep

`retriedFailureLevel(err)` in `orderbook/client.ts` picks the level for a failed orderbook request
that the next tick retries. It returns `trace` for an `OrderbookUnreachableError`, where no answer came
back: the request failed or timed out, or a gateway answered HTTP 502, 503 or 504. Everything else is
`warn`, since sending the same request again will not fix it: a GraphQL error, any other HTTP status
such as a 403 or 404 from a wrong url, a body that is not JSON, or a result simplex does not know.
`OrderbookUnreachableError` is an `OrderbookRequestError`, so callers that retry those still do. It is used for the lifecycle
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

An orderbook that stays unreachable no longer shows at `info` or `warn`. A resulting suspension still
shows when it ends.

## `order:redeemed`

`EscrowRedemptionPoller` (`data/escrow-redemptions.ts`) reads the Hyperbridge indexer's
`iOrderV3EscrowReleases` for this solver every 30 seconds (`ESCROW_REDEMPTION_POLL_MS`). `Simplex`
emits each release as `order:redeemed` with `{ commitment, chainId, txHash, inputs, releaseId }`.
`chainId` is the source chain, where the escrow was held. `releaseId` is the indexer's id for the
release; one transaction can release several escrows, so hosts de-duplicate on it.

- **Owned by `Simplex`.** Nothing else reads releases, so `Simplex` builds the poller from a
  `newListener` handler when the first `order:redeemed` listener is added, by any method (`on`, `once`,
  `addListener`, `prepend*Listener`, rxjs `fromEvent`). `stop()` stops it before shutting the filler
  down, and none is built once `stop()` has begun or for a solver without a signer, whose throwaway key
  nothing is released to.
- **Delivered or read again.** The poller hands each release to `deliver`, which emits it and answers
  whether `order:redeemed` had a listener. A cursor moves only past releases someone received, so a
  release read after the last listener was removed is read again on the next poll.
- **A cursor per solver and chain.** The indexer runs one process per chain, and a release's `timestamp`
  is its source block's time, so one chain's releases can be indexed after a later release on another
  chain. `RuntimeState.escrowRedemptionCursors` keeps, under `solver:chainId` (lower-case address), so
  solvers sharing a store keep their own, `{ timestamp, ids }`: the second of the newest release
  reported, and the release ids reported in that second. Several blocks can share a second and are
  indexed one at a time, with ids in no useful order, so each read asks for releases at or after that
  second whose id is not in `ids`, 50 at a time, ordered by `(timestamp, id)`. Each poll reads every
  chain in `resolvedChains`, including one added at runtime. A chain's first poll starts at the current
  time.
- **Restarts.** The cursors are saved after each page, so with a persistent store a release that landed
  while the solver was down is reported when it is back. With the default `MemoryDataStore`, every start
  begins at the current time. A stop between delivering a release and saving its page can deliver it
  again, so delivery is at-least-once.
- **What is reported.** Same-chain fills too: their escrow is released in the fill's own transaction,
  which the indexer records as a release like any other. A partial fill releases its share, so an order
  can be reported more than once. An indexer failure is logged at `trace`, and the next poll reads from
  the same cursor.

## Optional `[orderbook]`

The `[orderbook]` section and its `url` are optional. Boot works out the network from the resolved
chains, the same way it picks the indexer URL, and uses `DEFAULT_ORDERBOOK_URLS[network]` when
`url` is left out. `chainNetwork` in `config/defaults.ts` classes a chain by the SDK's
`TESTNET_CHAINS`, as the SDK's own `orderbookUrlFor` does: a chain it does not list is mainnet. Because
the default decides where limit orders and bids go, `assertOneNetworkForDefaultOrderbook` refuses chains
on both networks when there is no `url`, at boot and in `ChainController.add`, so a chain added from the
dashboard cannot post to the wrong orderbook or stop the next start. `OrderbookConfig.url` is optional in the type. `validateConfig`
refuses a `url` that is not a string or is empty, and checks the other fields when the section is given.
`emitFillerToml` writes `[orderbook]` only when the config has one, so saving a config from the UI does
not pin the url boot chose. When the setup wizard updates a config, it treats a section with no `url`
like a built-in default, so the selected network's URL is written.

## Typed events

`Simplex.on`, `once` and `off` take only the names in `SimplexEvents`, and `emit` takes only a
matching payload. `emit`'s implementation forwards every argument, so the `newListener` and
`removeListener` events EventEmitter emits through it keep theirs. The catch-all `(event: string, listener: (...args: never[]) => void)` overloads are
gone, so a misspelled event name is a compile error, and each listener's payload is typed from the
name. `tests/simplex-events.types.test.ts` holds `@ts-expect-error` checks that `tsc` enforces.

## Event names and payloads

The order events are named for what happened to the order, and every one names it by `commitment`.
`orderId` was the same value (`order.id = orderCommitment(order)` in `scanner/reconstruct.ts`) under a
second name. Transaction hashes are `txHash` throughout.

| Event | Replaces | Payload |
|---|---|---|
| `order:detected` | same name | `{ commitment, order, txHash, blockHash }` (`transactionHash` became `txHash`) |
| `order:skipped` | same name | `{ commitment, reason }` |
| `order:timing` | same name | `{ commitment, phase, durationSec }` |
| `order:bid` | `order:executed` | `{ commitment, success, error?, volumeUsd?, profitUsd? }` |
| `order:filled` | `order:filled-onchain` | `{ commitment, chainId, txHash?, outputs, inputs, complete }` |
| `order:lost` | `order:fill-observed`, narrower: see below | `{ commitment, chainId, filler, txHash? }` |
| `order:redeemed` | new | `{ commitment, chainId, txHash, inputs, releaseId }` |

- The old bid-time `order:filled` is gone. Its `volumeUsd` and `profitUsd` ride on `order:bid`. They are
  the order's, so an order priced by several limit orders, which gets one bid each, carries them on its
  first placed bid only, and summing `order:bid` counts each order once.
- `order:bid` dropped `strategy`, which was always the one engine, and the Hyperbridge extrinsic hash.
- `order:filled` dropped `filler`, which was always this solver. It gained the amounts and `complete`:
  false for a `PartialFill`, true for an `OrderFilled`.
- `order:lost` is not a rename of `order:fill-observed`, which fired for every fill on every chain. It is
  emitted from `IntentFiller.handleRivalCompletion`, only when a rival's complete fill lands on an order
  we still have a live bid on, held by Hyperbridge or by the orderbook alone. A rival's partial fill, and
  an order we never bid on, do not emit it. A
  listener that used `order:fill-observed` for this solver's own fills should use `order:filled`.
- `PUBLIC_EVENTS` in `simplex.ts` maps each internal monitor event to its public name and payload. The
  internal events and their payloads are unchanged, because the activity feed reads them.
  `tests/simplex-public-events.test.ts` pins each mapping.
