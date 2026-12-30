# 2026-12-30 — Fills, postings and transfers that could lose money

## Reconciliation replaces a posting larger than its order

When a fill lowers an order and the orderbook does not confirm withdrawing the old entry, the row
goes back to `open` on that entry, at the lower `remaining`. The old entry quotes more than the
order's on-chain budget has left, so a fill on it reverts `LimitOrderExceeded`.

`LimitOrderService.reconcile` compares each entry's `quotedAmount` with its order's `remaining`. An
entry quoting more is withdrawn and posted again at the present size, as an entry signed for an old
EntryPoint already was. A row in `resizing` is left to the repost holding it until it has been
untouched for `POST_GRACE_MS`; an under-funded entry is not marked on such a row, since the write
would restart that wait. With no EntryPoint configured for the chain, the entry is left up. An entry that still will not come down is tried again on the next pass.

The rows are read as the walk over the orderbook begins. An entry no row owned then is checked against
the store again before it is withdrawn, and left alone while a posting that may be its own is in
flight. A pass that leaves one alone for that reason posts no missing entry: the one left up can
belong to an order whose earlier answer was lost, and that order would then have two. A row whose
entry is missing is read again before it is reposted.

## Rebalancing counts vault balances

`RebalancingService` takes the vault venue and compares a chain's base balance with the wallet plus
the solver's position in the configured vault for that asset. A chain whose float was swept into a
vault no longer reads as short. When the vaults cannot be read, the chain is skipped for that pass.

Transfers are paid from the wallet, so a chain's surplus is also capped at what the wallet holds
above the vault's `minBalance` and the paymaster's stablecoin gas reserve. The reserve is built in
from the existing paymaster configuration, so a chain with no vault still keeps the wallet's
gas-token headroom. Nothing is withdrawn from a vault to fund a transfer: when the surplus is all
in vaults, planning fails with `Insufficient wallet surplus`.

Legs are planned in whole cents, rounded down, so together they never exceed what a wallet can send.
A leg under one dollar (`MIN_LEG_CENTS`) is not planned, since its gas can cost more than it moves.
What that leaves a chain short is not an error.

`rebalance()` and `estimate()` pass `recipientAddress` to the CCTP and USDT0 routes. The CEX route
ignores it, as `RebalanceOptions` documents.

## A fill its fees do not pay for is held to its margin

Partial fills, and full fills at or above `minOrderSizeUsd` whose fees fall short, are exempt from
the profit floor because the limit order's margin pays for them. `FXFiller` now measures that margin
where the operator's own book shows it (`bookMargin` in `src/orderbook/margin.ts`), and skips the bid
unless the margin is above the execution cost the fees leave uncovered:

- A same-asset fill keeps what it takes in less what it pays.
- Any other fill is valued by selling its input into the `open` and `resizing` orders on the opposite side of the
  same book that fill on the same chain, nearest price first, each for no more than its `remaining`.
  Prices can differ by chain. Input beyond their total depth is valued at the nearest price, so an
  opposite order with little left refuses a larger fill only when its own price is too thin.

A bid the check refuses leaves its wallet share to the order's other bids.

The margin's dollar value comes from the rates of the same `open` and `resizing` orders. A bid measured
this way scores its margin net of cost, unless the opposite orders have less left than it takes in. They
cannot vouch for it then (`backed` is false), and it scores as one whose margin is unknown. The check
applies when `minOrderSizeUsd` or `minPartialFillUsd` is 0 too.

**The margin is unknown when nothing with size left quotes the opposite side on that chain, or the payout token
has no dollar value.** Those bids go out as before, on the operator's rate alone.

## Same-asset spread uses the gateway's rounding

`settleLeg` in `src/orderbook/amounts.ts` mirrors `IntentsBase._priceLeg` for a leg nobody has filled:
the credit and the released escrow round down, the charge rounds up. The same-asset spread check and
the margin check read its `released` and `paid`, so a partial whose spread rounds away is skipped. So
is a quote the gateway would refuse. The two must change together.
