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

## Effect

Indexed data trails the head by up to one interval, at most 2 s by default, on top of
`reorg_safe_distance`. A poll that finds a new head covers every block since the previous one in a
single `eth_getLogs`, so log requests drop as well on chains faster than the interval.

`omniplex_rpc_requests_total{method="eth_getBlockByNumber"}` no longer counts head reads that the
interval answers, because those never reach `first_answer`.
