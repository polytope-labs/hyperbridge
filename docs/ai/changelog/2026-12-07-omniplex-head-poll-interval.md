# Omniplex: head polling follows the chain's block time

omniplex reads each chain's head at most once per head-poll interval. rindexer's live loop asks
for the head every 200 ms, and before this change nearly every ask was an
`eth_getBlockByNumber("latest")` (issue #1492). That was about 60% of the requests sent to the RPC
provider.

## Interval

- `head_poll_interval_ms` on a chain in the config sets the interval. It is also written to the
  rindexer manifest as the network's `block_poll_frequency`.
- Unset, the interval is min(6 × the chain's block time, 2 s). The block time is the average over
  the 100 blocks up to the head, from their timestamps. It is measured on the first head read and
  again every 10 minutes, so it follows a chain whose block time changes. Until a measurement
  succeeds the interval is 2 s, and a failed measurement is tried again after a minute.

`AllTopicsProvider::get_latest_block` keeps the head for the interval, so the live loop and the
tip check get it without a request. The measured interval is not written to the manifest, because
rindexer's client takes its `block_poll_frequency` once, when it is built.

- The block time is measured on a task of its own (`spawn_block_time_measurement`, started in
  `lib.rs` for a measured interval), so no head read waits on it.
- A head below the highest read comes from a node behind it. It is returned without restarting the
  interval, so the next call reads the head again.
- `head_poll_interval_ms = 0` is refused at load. A measurement with no time between the two
  timestamps counts as failed.

## Windows at the tip

A live window covers every block since the last head read, about six on a chain with sub-second
blocks, and more after a wait for an RPC. On a chain with `reorg_safe_distance = 0` it ends at the
tip, where a node behind the tip can answer without the logs of the window's last blocks. Checking
only the tip block's bloom would miss logs in the blocks before it.

So the last 32 blocks (`LIVE_WINDOW_BLOCKS`) of any window that reaches the tip are checked one by
one:

- The blocks before the tip are read in one batched `eth_getBlockByNumber`. The batch is asked
  again up to twice for blocks a node behind them left out.
- Blocks still missing, or all of them when the RPC fails the batch (one that takes no batches),
  are read one by one. A block no RPC has goes unchecked, so the live loop never waits on it for
  long.
- Each block whose bloom matches the stream, but which has no logs in the answer, is asked by its
  hash. The range is then asked again, and after two retries the hashes' answers supply the logs.

Windows up to 32 blocks are treated as short, so their errors are retried in place instead of going
back to rindexer. The batch is one HTTP request per window at the tip, carrying about five calls on
Arbitrum and Base.

## Effect

Indexed data trails the head by up to one interval, at most 2 s by default, on top of
`reorg_safe_distance`. A poll that finds a new head covers every block since the previous one in a
single `eth_getLogs`, so log requests drop as well on chains faster than the interval.

`omniplex_rpc_requests_total{method="eth_getBlockByNumber"}` no longer counts head reads that the
interval answers, because those never reach `first_answer`. It counts every call of a batched block
or receipt read. rindexer's own `rindexer_rpc_requests_total` records no batched reads, so the
omniplex metric is the one to compare with the provider's bill.

rindexer fills log timestamps from the heads it reads, and with fewer heads, from the logs'
`blockTimestamp`. The public Ethereum, Arbitrum, Base, BSC and Polygon RPCs return it, so no extra
block reads are needed for timestamps.
