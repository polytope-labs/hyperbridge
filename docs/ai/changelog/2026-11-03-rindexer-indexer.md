# 2026-11-03 — omniplex: rindexer handlers for every SubQuery handler

Omniplex (`omniplex/`) is a Rust indexer built on rindexer v0.43.4. It replaces the SubQuery
handlers in `sdk/packages/indexer` (polytope-labs/hyperbridge#1439). It writes the same Postgres
`app` tables, and GraphQL stays on omnihedron, so the SDK and simplex queries are unchanged.
Substrate chains are read through `modules/utils/substrate-eth-rpc`.

## Running it

```
omniplex --config omniplex/config/mainnet.toml --chains bsc-mainnet
```

Omniplex is a member of the root Cargo workspace, so build it from the repo root with
`cargo build -p omniplex`. The workspace uses alloy 2.0, which rindexer requires.
The workspace builds with Rust 1.99.1. The relayer's fee database uses prisma-client-rust, which
comes from our fork, polytope-labs/prisma-client-rust: the archived upstream doesn't compile on
Rust 1.98 and later.

- Run one process per chain, all pointed at one database. rindexer finishes every chain's
  history before any chain goes live, so in one process, a slow or stuck chain would hold back
  the rest. `--chains` (or `INDEXER_CHAINS`) takes a comma-separated list, and indexes every
  chain in the config when unset. The solver watchlist poller runs in the process that indexes
  Hyperbridge.
- `--end-blocks` (or `INDEXER_END_BLOCKS`) takes `chain=block` pairs and stops each named chain
  at its block instead of going live. It exists for the parity run in `omniplex/README.md`.
- `scripts/docker/omniplex.Dockerfile` is the image, published as `polytopelabs/omniplex` on an
  `omniplex-v<version>` tag. Building omniplex needs Node 22 and npm, which rindexer's build
  script uses to package its GraphQL server. `omniplex/docker-compose.yml` runs Postgres, a process per chain
  and omnihedron, with a `testnet` and a `mainnet` profile.
- `DATABASE_URL` is the Postgres database. `DATABASE_POOL_SIZE` defaults to twice the number of
  chains the process indexes plus 4, and at least 10. At startup, processes take turns to apply
  the migrations and create rindexer's tables, so they can all start at once on a fresh
  database. Applying any migration sends omnihedron's `schema_updated` notification on commit,
  since omnihedron reads the schema, nullability included, only at startup and on that
  notification. `indexer.*` holds the cursors, and `app.*` holds the served tables.
- Each chain's RPC URL comes from an env var named after the chain: `bsc-mainnet` reads
  `BSC_MAINNET`. For a Substrate chain, that is its substrate-eth-rpc URL. A process reads only
  the variables of the chains it indexes, and an error names the chain.
- A Substrate chain also needs `<CHAIN>_SUBSTRATE`, the node's own RPC. For the facade inside
  the Hyperbridge node, it is the same URL. A standalone facade serves only `eth_*`, so there is
  no default. The start fails when its URLs don't serve `system_chain`, as a standalone facade
  doesn't. A node that is only down doesn't stop the start.
- Each of these variables can list several comma-separated URLs, as SubQuery's did. A request
  goes to the RPC that answered last. A result is final. So is an `eth_call`'s error, such as a
  revert: the call ran and failed. Anything else moves the request on to the next RPC: no
  answer, an HTTP error, an answer that the RPC can't serve the request (a rate limit, or a
  block it doesn't have yet), or a refusal of another method (one it lacks, or one its plan
  leaves out). There is no failing back: the RPC that answers stays first until it fails. An
  RPC that only refuses a request, without an HTTP error, stays first for the requests it does
  serve.
- When no RPC serves a request, a refusal is its answer only if every RPC refused. An RPC that
  failed, was rate-limited or lacks the block may still serve it, so the request is retried.
  So a URL that is dead for good, or that can never serve the request, stalls the chain at the
  first such request the other RPCs refuse.
- At startup, rindexer's client for each `<CHAIN>` URL checks the node's chain id. A URL for
  another chain stops the start. With several URLs, a node that fails the check or doesn't
  answer within 30 s is left out of rindexer's own calls until the next start, though handler
  reads still use it; the start fails only if none answers. With one URL, the start waits.
- `HYPERFX_ORDERBOOK_URL` prices tokens, serves the solver watchlist, and serves the bids on an
  order while its fill is indexed (`2026-11-30-omniplex-orderbook-bids.md`).
- Every RPC must serve historic state at the event's block. On Ethereum and Arbitrum, that means
  an archive endpoint. It must also serve every receipt and transaction of the blocks it
  indexes: a null answer is retried until the RPC has caught up.
- Index Substrate chains from our own archive node. The public Nexus and Gargantua endpoints
  rate-limit hard: through them, the facade indexes about 100 blocks a minute.
- `config/{mainnet,testnet}.toml` lists the chains. Soneium, Bifrost, Cere, Argon, Hydration and
  zkVerify are left out. Each chain sets its reorg-safe distance: Ethereum 3, Arbitrum and Base
  0, BSC and Polygon 4, Polkadot Hub 24, and Substrate chains 0, since the facade serves only
  finalized blocks.

## Starting from SubQuery's data

`omniplex --config <config> import-subquery` turns a copy of SubQuery's database, at
`DATABASE_URL`, into omniplex's. Each chain then continues after the last block SubQuery
indexed. A Substrate chain needs `<CHAIN>_SUBSTRATE` too, to find its name, unless it is in
`--new-chains`. `omniplex/README.md` has the cutover steps, including the parity check against
SubQuery.

The import runs in one transaction, so a failure leaves the copy as it was.

- Each table keeps each row's current version. `solver_inventories` keeps every version.
- SubQuery's own `_global` and `_metadata_0x…` tables are dropped.
- Each chain starts at the `lastProcessedHeight` in SubQuery's metadata, which names a chain by
  its EVM chain id or its node's `system_chain`. The chain's cursor skips that block's logs.
- The import reads the heights and the rows in one snapshot, so they agree.
- The import refuses a database other clients are connected to, so it refuses SubQuery's live
  database while SubQuery runs. It also refuses a copy taken mid-rewind, a table or column only
  one side has, and a chain SubQuery has no height for. And it refuses when an object outside
  SubQuery's schema, such as a view, depends on it, since dropping the schema would drop that
  too.
- Six tables only SubQuery has are dropped instead, and their rows discarded, with a log of
  each one's count: `dust_collecteds`, `dust_swepts`, `liquidity_provider_balances`,
  `phantom_orders`, `phantom_order_price_snapshots` and `phantom_order_lp_balances`. SubQuery's
  schema no longer has their entities, but its mainnet database still holds all six and its
  testnet one all but `liquidity_provider_balances`. Dust indexed before the `protocol_dust_*`
  tables replaced the first two (polytope-labs/hyperbridge#972) exists only there. The README's
  cutover steps keep a dump of them.
- A cross-chain order SubQuery left `FILLED` after its release or refund moves on to that
  settlement, its latest when it has both, so imported orders match what omniplex writes (see
  "Parity with SubQuery"). The import logs how many.
- A chain SubQuery never indexed, such as the Polkadex testnet, goes in `--new-chains`. It starts
  at its start block.

## How it indexes

- **One stream per chain.** Each chain is one rindexer stream over every address its handlers
  watch. `AllTopicsProvider` widens that stream's `eth_getLogs` to every subscribed topic, so
  handlers see a chain's logs in (block, log index) order, as SubQuery delivered them.
  rindexer's per-event streams would not keep that order.
- **Batches.** Each block of a batch commits in one transaction together with the chain's
  cursor, as SubQuery flushed each block. So rows that several chains' processes write, such
  as a relayer's, stay locked for one block's work. A delivery's handler makes its RPC and
  price reads before it writes the relayer's rows, and stores a refreshed token price with
  its other writes. A transient error, an RPC's or the database's, fails the batch, and
  rindexer retries it; the replay skips the blocks that already committed. Any other error
  would fail the same way on every retry. So the block is rolled back and run again without
  the work that failed, and a warning names it. That work is the handler, or the block hook,
  or only the handler's non-critical work when that is what failed: the work SubQuery ran in
  a `try`/`catch`. Lasting errors include database data exceptions (SQLSTATE class 22), such
  as a number out of range, integrity constraint violations (23), and program limits (54),
  such as a value too long for an index. So are a statement the database client can't fit to
  its parameters or rows, and a method none of the chain's RPCs has (JSON-RPC `-32601`).
  Handlers run without savepoints, so a block costs no extra round trips and holds no
  subtransactions.
- **RPC errors.** Handler reads time out after 30 s, and rate limits are retried in place.
  `eth_getLogs` goes through rindexer's own client. rindexer's live loop stops for good after
  an error on a range as short as a live window, so `AllTopicsProvider` retries those errors
  itself. A short range an RPC says spans too many blocks is fetched in halves instead.
- **Tip block.** A window that ends at the highest block seen is checked against that block. It
  is the head rindexer has just read, or else the block read by its number, from the next RPC
  when a node doesn't have it yet. When no RPC has the block, a range as short as a live window
  waits for it, and a longer one fails and is retried. If the range's answer has no log there
  but the block's logs bloom says it can, the block's logs are asked by its hash. A node without
  the block fails that request instead of answering empty (EIP-234). An empty answer settles it.
  If the block has logs the range's answer lacks, a node behind it answered the range, which is
  asked twice more. After that, the block's logs come from the hash's answer, unless another
  block has the tip's height by then. An RPC that takes no hash filter, or fails the request,
  gets the range asked twice more, and its answer then stands. substrate-eth-rpc takes no hash
  filter, and refuses a range past its head instead. A node two or more blocks behind can still
  leave out logs below the tip. On the chains indexed at the tip, which have no reorg-safe
  distance, nothing covers that.
- **Block hooks.** SubQuery's block handlers are `BlockHook`s. They run after each batch at the
  last block it applied. On a chain with no logs, they run every 15 s at the block rindexer has
  synced.
- **Metadata.** Each chain has its own `app._metadata_0x…` table, which omnihedron serves as one
  `_metadatas` node, as SubQuery's multichain tables were. The explorer finds a chain by `chain`
  and reads `lastProcessedHeight`. The SDK's CI waits until every chain is close to its
  `targetHeight`. It holds SubQuery's seven keys: see
  [2026-12-01-omniplex-monitoring](2026-12-01-omniplex-monitoring.md) for `specName`,
  `genesisHash`, `indexerHealthy` and `lastProcessedTimestamp`.
  - `chain` is the EVM chain id, or the Substrate node's `system_chain`, such as
    "Hyperbridge (Nexus)". The table is named after it, so a chain has one node.
  - A Substrate chain's table appears once its node answers `system_chain`. Until then, the
    chain indexes as usual, but has no metadata.
  - Every 15 s, `lastProcessedHeight` is set to the block rindexer has synced, so it moves on
    chains with no logs too.
  - `targetHeight` is the head less the reorg-safe distance, and never below
    `lastProcessedHeight`.
- **Pending statuses.** A status whose parent another chain hasn't indexed yet waits in
  `pending_status_metadata`. Each process's flusher moves it once the parent exists.
- **Schema.** `migrations/0001_app_schema.sql` is the DDL SubQuery generates for `schema.graphql`,
  with relations declared as `@foreignKey` table comments. Production SubQuery keeps history, so
  it never had real foreign keys; with them, an event that arrived before its parent would stall
  its chain. `_block_range` is kept only on `solver_inventories`, which simplex reads back in
  time. omnihedron serves the same GraphQL schema as SubQuery's database, except that the
  internal `_global` table is gone and only `solverInventories` takes `blockHeight`.
- **Parity.** USD math emulates decimal.js: 20 significant digits, rounded half up.

## Parity with SubQuery

Handlers reproduce SubQuery's output, so the two indexers' tables can be compared. Bugs that
lose data are fixed instead. The deliberate differences:

- Reads SubQuery made at the chain head are made at the event's block: state commitments,
  request fees, treasury balance, fee decimals, bandwidth allowance and token supply.
  `ismp_queryRequests` has no block parameter and still reads the head. So
  `treasuries.total_balance` and `bridge_token_supplies.circulating_supply` differ from
  SubQuery's by the few blocks SubQuery trailed the head.
- RPC and database errors SubQuery swallowed now fail the batch and are retried. Reverts, other
  failed executions and malformed data are still logged and skipped. A token's `symbol()` and
  `decimals()` run code anyone can deploy, so any error answer from them is final, unless the
  node couldn't serve the call. Those calls get 500k gas, so a timeout is the node's. Two
  reads stay best-effort and only log a failure:
  - HyperFX orderbook prices;
  - the bridge token supply, which the next 3600-block run reads again.
- The `debug_traceTransaction` fallback for an order's calldata is retried when an RPC
  couldn't serve it. Many RPCs don't serve traces at all. So once every RPC has refused, such
  as with a method it lacks or a plan without it, the refusal is final and logged.
- A share transfer's yield vault read fails the batch on any error, since its row can't be
  written without it. A configured vault reverts only on a node whose state trails its
  header. The daily snapshot retries a read the RPC couldn't serve. Any other failed snapshot
  read is logged, and a later block reads it again until the day's snapshot completes.
- The periodic pending flush only picks rows whose parent exists, so a row whose parent never
  arrives no longer blocks the rest.
- Chain metadata leaves out SubQuery's other keys, such as `startHeight` and
  `historicalStateEnabled`. `lastProcessedTimestamp` is a JSON string, not SubQuery's number,
  so omnihedron, which serves it as a GraphQL `String`, doesn't answer null.
- A token that doesn't answer `symbol()` and `decimals()` is worth $0 in order and fill values.
  SubQuery failed the block, and under rindexer's retries that would stop the chain.
- Dust isn't valued. The dust rows keep each token's symbol and raw amount, and the per-chain
  dust USD totals stay empty. SubQuery priced dust with Uniswap quotes, which run in pools
  anyone can create. hyperfx-app, the one reader of dust, prices the raw amounts itself.
- Some event data SubQuery failed the block on is stored instead, since a retry would fail the
  same way:
  - Strings lose any NUL, which Postgres text can't hold, and token symbols are cut to 256
    bytes, so their indexes can hold them.
  - A Hyperbridge `PostRequestHandled` whose relayer doesn't decode keeps its status, without
    relayer stats. So does a `PostRequestHandled` or `GetRequestHandled` whose relayer is more
    than 256 bytes. A relayer picks those bytes, and a name that long can't fit an index.
  - Delivery calldata unwraps `batchCall`s 8 deep.
- An order destination that starts with `0x` but isn't hex is hashed as text, the bytes the
  gateway hashed. viem hashed its own hex encoding of the order instead, so SubQuery's
  commitment and row id for such an order matched no order on chain.
- A Hyperbridge request that has since timed out is read from the ISMP events of the block it
  was dispatched in. `ismp_queryRequests` reads the head, where that request is gone.
- A Hyperbridge delivery or timeout whose request no chain has indexed yet waits in
  `pending_status_metadata`, and the delivery counts toward the relayer's stats. SubQuery
  dropped both. A waiting `HYPERBRIDGE_DELIVERED` becomes `DESTINATION` if the request turns
  out to be for Hyperbridge.
- EVM state commitment timestamps come from the host's `stateMachineCommitment` view at the
  event's block, in seconds. SubQuery read a storage slot from an older host layout, so every
  EVM-side row it wrote holds 0. The SDK's timeout flow for a request that never reached
  Hyperbridge waits for one of these rows, so against SubQuery it never finishes.
- `AccumulateFees` keeps relayers named by an EVM address, in lowercase hex as `Withdraw` names
  them. SubQuery dropped their fees.
- When one extrinsic rewards a relayer several times, the last reward keeps SubQuery's
  `relayer_reward_transactions` id, and the earlier ones move to `<id>-1`, `<id>-2` and so on.
  SubQuery overwrote them, so its row holds the last reward.
- A fill indexed before its order, because the destination ran ahead, adds to the order's
  `filled` and pays its points when the order arrives. SubQuery's `--historical=timestamp`
  reads hid fills from blocks later than the placement's, which is nearly every fill, so its
  backfill never ran. The points use the destination chain's valuation, kept in
  `indexer.deferred_fill_points` until the order arrives. A fill SubQuery indexed before the
  import, for an order that arrives after it, gets its `filled` but no points, as in SubQuery:
  SubQuery kept no valuation for it.
- A chain still in its history doesn't consume a solver watchlist version until its blocks
  reach the time of the poll that wrote it, as SubQuery's time-bounded reads did.
- A cross-chain order's `status` only moves forward: `PLACED`, then `FILLED`, then `REDEEMED`
  or `REFUNDED`. A full fill indexed after the source chain's release or refund still writes
  its `i_order_v3_status_metadata` row, the user's fill stats and the referrer's points, but
  leaves the order settled. SubQuery set the order back to `FILLED` whenever the destination
  chain trailed the source. A same-chain order takes its statuses in log order, as in
  SubQuery. Its fill releases the escrow before it emits `OrderFilled`, in one transaction, so
  it ends `FILLED` with a `REDEEMED` status row.
- `filler_bids` also holds the bids the HyperFX orderbook serves on an order, read when its fill
  is indexed live, with no block number. SubQuery stored only Hyperbridge's `BidPlaced` bids.

Bugs kept for parity, to decide on separately:

- A batched delivery counts the whole transaction's gas once per event. Every transfer out of a
  host counts as relayer fees.
- Bandwidth eviction looks at the first 100 rows only. Active counts include expired
  subscriptions.
- The intent gateway: a zero referrer counts as a referrer, and early fills leave the order
  `PLACED`.
- Comments in the handlers mark where a bug is kept for parity.

## Not included yet

- **Parity check.** It is done by hand at cutover, as `omniplex/README.md` describes.
- **Retiring SubQuery:** removing its services from compose and CI.
