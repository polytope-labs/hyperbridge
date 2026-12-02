# 2026-11-30 — omniplex: bids from the HyperFX orderbook

Simplex posts every bid to the HyperFX orderbook. A solver without enough BRIDGE for Hyperbridge's
deposit posts there only (`sdk/packages/simplex/docs/ai/changelog/2026-10-21-bids-on-the-orderbook.md`).
`filler_bids` held only bids placed on Hyperbridge (`BidPlaced`), so hyperfx-app's swap page,
which reads `fillerBids` by commitment, missed bids posted only to the orderbook. Omniplex now
reads an order's bids from the orderbook when it indexes the order's fill.

## When bids are read

- `process_batch` reads them before any of the batch's block transactions open, so no row or
  order lock waits on the orderbook. It collects the orders of the batch's routed `OrderFilled`
  and `PartialFill` logs, reads each order once, and passes the bids to the fill handlers in
  `EventContext.orderbook_bids`. A block's replay reuses them.
- One GraphQL request to the endpoint under `HYPERFX_ORDERBOOK_URL` covers up to 10 orders,
  each under its own alias (`c0: bids(commitment: $c0) { leg userOp }`), with
  `serverInfo { bidTtlSecs }`. At most 4 requests are in flight at once across the whole read,
  the per-order ones below included, so a read holds at most 4 answers. The whole read has 3 s,
  and bids read before then are kept.
- The orderbook serves a bid for `bidTtlSecs` after receiving it (600 s on mainnet and testnet),
  then deletes it. A fill doesn't remove its bids. A fill older than the TTL isn't asked about,
  so a chain still in its history sends no requests, and orders indexed from history get no
  orderbook bids. The reported TTL is held to 60–3600 s, and 600 s is used until the first
  answer reports one.
- Placement is too early to read, because solvers bid after they see the order. So an order that
  never fills gets no orderbook bids.

## What an answer gives

The read is best-effort, like orderbook prices: with `HYPERFX_ORDERBOOK_URL` unset nothing is
read, and an order the read misses keeps the bids Hyperbridge has.

- The answer is parsed straight into typed values (`services::lenient`), not a JSON tree, so
  memory stays near the answer's size. An order whose value isn't a list, or an entry that isn't
  a bid with a `leg` and a `userOp` that SCALE-decodes, is skipped on its own and logged once per
  order. An answer carrying `errors` still gives its `data`; the first three messages are kept
  and logged, cut to 200 characters, and the rest are only counted.
- An answer over 8 MiB is read again one order to a request. Only an order whose own bids pass
  the cap gets none.
- An answer that doesn't parse at all is logged, and its orders get no orderbook bids.
- Reads pause for 10 s, for every chain since the orderbook client is shared, when a request
  can't reach the orderbook (a failed connection or an HTTP error status), or when the 3 s run
  out with orders still unread, even if some requests were answered. Bids read before then are
  kept, and a down or slow orderbook costs at most one 3 s wait per pause.
- An order keeps its first 64 bids, which the orderbook serves leg by leg and best first, and at
  most 8 of them from one solver on one leg, so one solver's bids can't hide the others'.

## Rows

An orderbook bid is a `filler_bids` row:

- `id`: `{commitment}-{filler}-{keccak256(bidData)}`, so reading the same bid again changes
  nothing.
- `filler`: the op's sender, which is the solver's EVM address, written EIP-55 like a fill's
  `filler`.
- `bid`: `keccak256(callData)`, the identifier simplex files the same op under on Hyperbridge.
- `bid_data`: the SCALE-encoded op in lowercase hex, as `BidPlaced` rows store it.
- `extrinsic_hash` and `block_number`: null. Migration `0006_orderbook_bids` drops
  `block_number`'s NOT NULL and updates the column comments, so `FillerBid.blockNumber` becomes
  nullable in omnihedron's schema. Applying it notifies omnihedron to reload the schema.
  hyperfx-app shows no landing time for a bid with no block.

The fill handler writes an order's bids in one statement, after `record_fill`. The write is
non-critical: if it fails for good, the block is replayed without it, and the fill is kept.

Each op gets one row. If a Hyperbridge row on the order already has the same `bid_data`
(compared without case), the orderbook's copy isn't stored. If Hyperbridge's `BidPlaced` lands
later, it deletes the orderbook's copy (`block_number IS NULL`). Hyperbridge's row is kept because
it carries the block and the extrinsic. The fill and `BidPlaced` run in different chains'
transactions. Both take the order's advisory lock first (`orders::lock_order`), so whichever
commits second sees the other's row. `record_fill` takes the lock on the fill side.
`BidPlaced` takes it after reading the Hyperbridge node.

`import-subquery` still works: it compares column names, not whether they can be null.
