# 2026-12-01 — omniplex: metrics, health, full chain metadata and quieter logs

Fixes from omniplex's first testnet run, where it replaced the SubQuery indexer. The base
behaviour is in [2026-11-03-rindexer-indexer](2026-11-03-rindexer-indexer.md).

## Metrics and health

Each process serves `/metrics` and `/health` on `INDEXER_METRICS_LISTEN` (`--metrics-listen`),
`0.0.0.0:8080` by default, or `off`. The start fails when the address is taken. rindexer always
starts a health server of its own; the manifest gives it a free port, and its `rindexer_*`
metrics are served on omniplex's `/metrics`.

| Metric | Labels | Meaning |
|---|---|---|
| `omniplex_last_synced_block` | chain | Every log up to this block is indexed |
| `omniplex_chain_tip_block` | chain | The head the upkeep last read |
| `omniplex_lag_blocks` | chain | Tip less the reorg-safe distance, less the last synced block |
| `omniplex_last_synced_block_advanced_timestamp_seconds` | chain | When the synced block last moved, or the process first read it |
| `omniplex_chain_healthy` | chain | 1 while the chain passes `/health` |
| `omniplex_events_processed_total` | chain | Logs a handler took, once committed |
| `omniplex_batch_failures_total` | chain | Batches that failed and that rindexer retries |
| `omniplex_rpc_requests_total` | chain, host, method | Every attempt |
| `omniplex_rpc_errors_total` | chain, host, method | Attempts the RPC didn't serve; a revert is the call's own answer |
| `omniplex_rpc_retries_total` | chain, host, method | Failed attempts that were sent again, by the host that failed |

The RPC counters cover the handlers' reads, rindexer's calls through `AllTopicsProvider` and
the Substrate client. `host` never holds the URL's path or credentials.

The upkeep, every 15 s, feeds the progress gauges and the health check. A chain is unhealthy
when its synced block hasn't moved for `INDEXER_STALL_AFTER` seconds (`--stall-after`, 900, as
SubQuery's timeout) although its tip moved past it in that time, or when no RPC has answered
for the tip that long. A quiet chain, whose tip doesn't move, and a chain far behind but
advancing stay healthy, so a liveness probe can't restart-loop a working indexer. `/health`
answers 503 when any chain of the process is unhealthy, with each chain's progress as JSON.
The image exposes 8080 and the compose file checks `/health`.

## Chain metadata

The `app._metadata_0x…` tables hold SubQuery's seven keys:

- `specName` and `genesisHash`, read once per start: `ethereum` and the `earliest` block's hash
  on EVM chains, or the block SubQuery's Ethereum node took on Polkadot Hub (11405259 mainnet,
  4367914 testnet), whose RPC doesn't serve block 0; the runtime's spec name and block 0's hash
  on Substrate chains. A failed read is retried each upkeep and holds up nothing else.
- `indexerHealthy`: the chain's `/health` verdict.
- `lastProcessedTimestamp`: Unix milliseconds of the last change of `lastProcessedHeight`,
  stored as a JSON string, which omnihedron's `String` field serves. SubQuery stored a number,
  which omnihedron answers as null.
- `targetHeight` keeps its last value when the head can't be read.

The tables are named by omniplex's own hash of `chain`, not SubQuery's, so readers must find
them by the `_metadata_0x` prefix, as omnihedron does.

## Indexes for distinct queries

omnihedron compiles `distinct` + `orderBy` without a cursor into a `SELECT DISTINCT` of the keys
and, per key, `WHERE <filter> AND key = … ORDER BY <orderBy>, id LIMIT 1`. SubQuery's
`@compositeIndexes` sorts its columns and can't say `DESC`, so migration
`0005_latest_row_indexes` adds the indexes that lookup needs:

- `state_machine_update_events (chain, state_machine_id, height DESC, id)`: the latest update
  per state machine, which timed out on 2.2M rows.
- `vault_position_snapshots (lp, chain, vault, underlying_token, snapshot_time DESC,
  block_number DESC, id)` and `(lower(lp))`, `i_order_v3s (referrer, id)`,
  `i_order_v3_input_assets (token, id)` and `i_order_v3_output_assets (token, id)`: hyperfx-app's
  `distinct` queries.

`import-subquery` applies every migration to the schema it rebuilds, so imports get them.

## RPC variables

A run reads the RPC variables of the chains it indexes only. `import-subquery` reads a chain's
`<CHAIN>_SUBSTRATE` unless the chain is in `--new-chains` and the variable is unset; such a
chain has no name, and the import then refuses if SubQuery holds a height no configured chain
claims. A missing variable's error names its chain: `chain sepolia: SEPOLIA is not set`.

## Logs

- `--log-format` (`INDEXER_LOG_FORMAT`): `text`, rindexer's layout, or `json`, one object a line
  with `timestamp` (UTC), `level`, `target`, `message` and the event's fields. rindexer still
  prints one plain `Logger has already been set up, continuing...` line at start.
- Colour only on a terminal, and never with `NO_COLOR`.
- rindexer's per-attempt RPC errors and its live loop's "will try again" errors are written as
  warnings, and its batch retries at debug. omniplex logs a failed batch as a warning, and as
  an error once the chain's batches have failed for 5 minutes. A rindexer worker that runs out
  of retries stays an error.
- rindexer's "free public nodes do this a lot" advice is dropped.
- A URL in a line keeps its scheme and host only, so RPC keys don't reach the log store.
- The solver watchlist poller starts only in the process that indexes Hyperbridge with
  `HYPERFX_ORDERBOOK_URL` set, and says why not once.

## eth_getLogs past an RPC's head

`-32602 block range extends beyond current head block` (geth, Nitro, reth) and
substrate-eth-rpc's `toBlock … is beyond finalized head …` mean the RPC hasn't reached the
range's last block, as a load balancer's trailing backend answers. Such a range is asked again,
on any length, after 1 s doubling to 16 s, at debug for the first two tries. Handed back,
rindexer shrank it with a fallback range. A genuine span limit still halves a live window or
goes back to rindexer, and the first one logs, once, to set the chain's `max_block_range`.

## Cursors

Every 15 s the upkeep moves a chain's `indexer.cursors` row to rindexer's synced block, running
the chain's block hooks first where it has any. Before, a chain without hooks moved its cursor
only when it wrote a log.
