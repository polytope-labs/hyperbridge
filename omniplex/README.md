# Omniplex

Omniplex is Hyperbridge's indexer, built on [rindexer](https://github.com/joshstevens19/rindexer).
It writes the Postgres `app` tables that omnihedron serves. So it replaces the SubQuery indexer in
`sdk/packages/indexer` without changing the GraphQL API.

```
cargo build -p omniplex
omniplex --config omniplex/config/mainnet.toml --chains bsc-mainnet
```

The [feature note](../docs/ai/changelog/2026-11-03-rindexer-indexer.md) covers how omniplex runs,
its environment variables, and every deliberate difference from SubQuery's output.

## Running with Docker

`scripts/docker/omniplex.Dockerfile` packages a release build with the chain configs. Pushing a
tag `omniplex-v<version>` matching `omniplex/Cargo.toml` publishes it as `polytopelabs/omniplex`.

`docker-compose.yml` runs Postgres, one omniplex process per chain and omnihedron on
`127.0.0.1:3000`. Put the chains' RPC variables in `omniplex/.env.omniplex` and pick the network
with its profile:

```
docker compose -f omniplex/docker-compose.yml --profile testnet up -d
```

## Monitoring

Each process serves Prometheus `/metrics` and `/health` on `INDEXER_METRICS_LISTEN`
(`127.0.0.1:8080` by default, `off` to disable). The image sets `0.0.0.0:8080` and exposes 8080,
so in Docker each container serves its own. Processes that share a host need an address each.
`/health` fails only when a chain stops advancing for `INDEXER_STALL_AFTER` seconds (900) while
its tip moves past it, or when no RPC answers for the tip that long, so a quiet chain stays
healthy. Until indexing starts, it reports the chain as `starting` and healthy.

How far a chain is indexed: `omniplex_last_synced_block`, the `_metadatas` node's
`lastProcessedHeight`, or `last_synced_block` in the chain's
`rindexer_internal.omniplex_chain__<chain>_all_events`. `indexer.cursors` follows the same block
within 15 s.

Each chain's head is read at most once per head-poll interval: `head_poll_interval_ms` in the
chain's config, or else min(6 × the chain's block time, 2 s), measured from its block timestamps
at start and every 10 minutes. Indexing trails the head by up to one interval on top of
`reorg_safe_distance`.

`INDEXER_LOG_FORMAT=json` writes one JSON object a line. Text lines are coloured only on a
terminal without `NO_COLOR`. `RINDEXER_LOG`, else `RUST_LOG`, sets the levels.

## Block explorer

An explorer config (`config/explorer-testnet.toml` or `config/explorer-mainnet.toml`) indexes
Gargantua or Nexus from genesis for the Statescan site: every block, extrinsic, event and
balance transfer into the `explorer` schema, and the balances of each account they touch. It
reads substrate-eth-rpc's `explorer` logs, so its RPC must be our own archive node with the
facade built in, started with `--eth-rpc-explorer`. A full history scan through a public RPC
overloads it.

`omniplex explorer-api` serves those tables on port 7011, as the REST routes and GraphQL queries
the site calls. Build the site with both its API and its GraphQL endpoint pointed there. The
compose file runs both under the `explorer-testnet` and `explorer-mainnet` profiles.

## Governance

The `nexus-governance` entry of `config/mainnet.toml` (`handlers = "governance"`) indexes Nexus
governance for the governance forum, from block 5986840, the runtime upgrade that added
OpenGov: referenda with their tally history, votes and delegations, technical committee
motions, whitelisted calls, preimages and treasury spends, into the `governance` schema. Each
chain entry runs only its own handlers, so this entry runs none of the indexer's and
`hyperbridge-nexus` runs no governance handlers. It has its own cursor and runs as its own
process (`INDEXER_CHAINS=nexus-governance`), so it backfills history while the other chains keep
indexing, then follows the head. A run without `--chains` leaves it out unless `--end-blocks`
names it. A process running only governance entries starts no flusher or solver watchlist.

It reads substrate-eth-rpc's `governance` logs and reads storage at each event's block through
the facade's JSON calls, so its RPC must be an archive node. `NEXUS_GOVERNANCE` and
`NEXUS_GOVERNANCE_SUBSTRATE` must both point at our own archive node running a hyperbridge
build whose substrate-eth-rpc serves the `governance` logs and the JSON reads
(`getStorageJson`, `getConstantJson`, `decodeCallJson`, `getExtrinsicCallJson`). A node without
them fails every read, and a public RPC is overloaded by a history scan.

Both Nexus entries go by the chain's name `Nexus`, so the governance entry records how far it is
indexed in `governance._metadata` rather than the `app._metadata_0x…` table omnihedron serves.
The governance API reads its height from there. `import-subquery` gives the governance entry no
cursor, so it starts at its start block.

`governance-api` (in `governance/api`) serves those tables to the forum frontend, together with
the forum's off-chain content in its own `forum` schema. The compose file runs it under the
`governance-api` profile, on the `mainnet` profile's database.

## Cutting over from SubQuery

Omniplex takes over SubQuery's data instead of indexing from scratch. SubQuery keeps serving the
API until omniplex is shown to produce the same data.

1. Copy SubQuery's database twice, a few hours apart, with `pg_dump` and `pg_restore`. Call them
   copy A and copy B. Nothing else may connect to either copy.
2. Import both copies:

   ```
   DATABASE_URL=<copy> omniplex --config omniplex/config/mainnet.toml import-subquery
   ```

   A Substrate chain needs `<CHAIN>_SUBSTRATE` set. On testnet, add
   `--new-chains polkadex-testnet`, because SubQuery's testnet indexer doesn't index that chain.
   A chain in `--new-chains` needs no variables.
3. Check parity between A and B, as described below.
4. Start one omniplex process per chain on A, with no stop heights. Each chain continues from
   where its parity run stopped.
5. Point omnihedron at A, then stop SubQuery.
6. Before SubQuery's database is retired, keep a dump of the tables the import drops, whose
   history exists nowhere else:

   ```
   pg_dump -Fc -t 'app.dust_*' -t 'app.liquidity_provider_balances' -t 'app.phantom_order*' \
     <subquery database> > subquery-retired-tables.dump
   ```

The imported tables belong to the role that ran the import. Grant omnihedron's role access if it
is another.

## Checking parity

This is done by hand at cutover; nothing automates it yet.

Don't diff omniplex's live database against SubQuery's live one. The two indexers are never at
the same block on every chain at the same moment, so the diff fills with rows one side hasn't
reached yet. SubQuery also keeps every version of a row, while omniplex keeps only the current
one. Instead, compare both at the same heights:

1. Read B's heights: `SELECT network, block_number FROM indexer.cursors` on B. They are the
   blocks SubQuery had reached on each chain when copy B was taken.
2. Run omniplex on A, stopping each chain at its height in B with `--end-blocks`
   (`INDEXER_END_BLOCKS`), for example `--chains bsc-mainnet --end-blocks bsc-mainnet=70000000`.
   With an end block, rindexer indexes up to that block and doesn't go live, and the process
   runs the block hooks and records progress up to it before exiting. Under compose, set
   `OMNIPLEX_RESTART=no` so the process isn't restarted once it is done. Replaying hours of
   blocks reads chain state at those blocks, so Ethereum and Arbitrum need archive RPCs.
3. Wait until rindexer's progress for every chain reaches its height in B. That is
   `last_synced_block` in the chain's `rindexer_internal.omniplex_chain__…` table. Then diff A
   and B table by table, matching rows by `id`.
4. Expect only these differences:
   - The deliberate differences in the feature note's "Parity with SubQuery" section, in rows
     written after copy A.
   - Values that several chains' processes overwrite. Their final value depends on which
     process wrote last.
   - Tables written by periodic jobs, such as token supply and vault snapshots. Omniplex runs
     these jobs after each batch of blocks, while SubQuery ran them on every block.

   Anything else is a bug. Fix it, and repeat with fresh copies, before SubQuery stops.
5. SubQuery indexes Ethereum, Arbitrum and Base before their blocks are final. So copy A can end
   on a block that a reorg later replaced. The diff then shows rows from the replaced block;
   take fresh copies.
