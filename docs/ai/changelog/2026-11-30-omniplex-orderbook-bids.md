# 2026-11-30 — omniplex: bids from the HyperFX orderbook

Simplex posts every bid to the HyperFX orderbook. A solver without enough BRIDGE for Hyperbridge's
deposit posts there only (`sdk/packages/simplex/docs/ai/changelog/2026-10-21-bids-on-the-orderbook.md`).
`filler_bids` held only bids placed on Hyperbridge (`BidPlaced`), so hyperfx-app's swap page,
which reads `fillerBids` by commitment, missed bids posted only to the orderbook. Omniplex now
reads an order's bids from the orderbook when it indexes the order's fill.

## When bids are read

- Each `OrderFilled` and `PartialFill` sends `bids(commitment)`, with `serverInfo { bidTtlSecs }`,
  to the GraphQL endpoint under `HYPERFX_ORDERBOOK_URL`, before the fill is written.
- The orderbook serves a bid for `bidTtlSecs` after receiving it (600 s on mainnet and testnet),
  then deletes it. A fill doesn't remove its bids. A fill older than the TTL sends no request, so
  a chain still in its history sends none, and orders indexed from history get no orderbook
  bids. Later reads use the TTL the orderbook reports, and 600 s until the first answer.
- The read is best-effort, like orderbook prices. With `HYPERFX_ORDERBOOK_URL` unset nothing is
  read. A failed request or an answer with `errors` is logged, and the fill is indexed with the
  bids Hyperbridge has. An op that doesn't SCALE-decode is skipped on its own.
- Placement is too early to read, because solvers bid after they see the order. So an order that
  never fills gets no orderbook bids.

## Rows

An orderbook bid is a `filler_bids` row:

- `id`: `{commitment}-{filler}-{keccak256(bidData)}`, so reading the same bid again changes
  nothing.
- `filler`: the op's sender, which is the solver's EVM address, written EIP-55 like a fill's
  `filler`.
- `bid`: `keccak256(callData)`, the identifier simplex files the same op under on Hyperbridge.
- `bid_data`: the SCALE-encoded op in lowercase hex, as `BidPlaced` rows store it.
- `extrinsic_hash` and `block_number`: null. Migration `0005_orderbook_bids` drops
  `block_number`'s NOT NULL and updates the column comments, so `FillerBid.blockNumber` becomes
  nullable in omnihedron's schema. hyperfx-app shows no landing time for a bid with no block.

Each op gets one row. If a Hyperbridge row on the order already has the same `bid_data`
(compared without case), the orderbook's copy isn't stored. If Hyperbridge's `BidPlaced` lands
later, it deletes the orderbook's copy (`block_number IS NULL`). Hyperbridge's row is kept because
it carries the block and the extrinsic.

`import-subquery` still works: it compares column names, not whether they can be null.
