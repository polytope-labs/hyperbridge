# Outbound reward claims no longer pile up, and untranslated events are read again

Issue #1474.

## Claim tasks

Both `outbound_claim` and `outbound_request_claim` read Hyperbridge's committed height once per
destination per tick through `committed_heights`, straight from
`Ismp::LatestStateMachineHeight` at the best block. A destination with no committed height reads
as zero, so `advance_lagging_destinations` posts its first height. That is what unblocks Polkadot
Hub. The heights of advanced destinations are read again in the same tick, so their claims go out
right away. A row is only tried once that height has reached its delivery height, and waiting never
counts as a failure. The `claim-rewards` command follows the same steps.

Claims are submitted with at most `max_concurrent_queries()` in flight. A failed claim stores
`attempts`, `failing_since` and `next_attempt_at` on its row, and the error goes in `note`. Rows
back off and expire on the same rules as parked messages (`retry_is_due`, `next_retry_state`),
with the backoff measured from the start of the tick. Expired rows are kept with their last error
in `note` and are no longer tried by the tasks. Rows whose destination is not configured are kept
too and wait until it is configured again.

Before submitting a rotation claim, the task reads `EvmHost._epochs[set_id]` at the proof height.
If the slot names another relayer, the row is deleted, because the pallet would reject it with
`OutboundSignerMismatch`. The Tron, Pharos, tendermint EVM and substrate EVM providers forward
`query_storage` to their inner EVM client so the check runs on them as well.

`RetryState` now lives in `tesseract-primitives` so pending claims can carry it.
`transaction_fees` re-exports it.

## Outbound delivery

Each destination keeps its own outbound cursor, saved under the checkpoint dest
`outbound-<state machine>`, while `outbound` holds the newest proof height read. Hyperbridge
events for the newest range are read once per proof. A destination whose cursor is behind reads
its earlier range inside its own task, so it never holds up the others. When that read or
`translate_events_to_messages` fails, only that destination's cursor stays put and its range is
read again with the next proof. Failures to submit still move the cursor.

A cursor never falls more than `MAX_CURSOR_LAG` (1,000) Hyperbridge blocks behind the newest
proof. Past that, the cursor jumps to the newest height and the unread range is given up. This
also covers a destination that comes back into the config after a long time out of it.

## Connections

The substrate http client caps itself at 100 concurrent requests per client. Requests over the cap
wait for a free slot instead of opening another connection. Since a relayer builds many clients,
the relayer docs also pass `--ulimit nofile=65536:65536` to the container.

## Schema

Migration `20261127120000_outbound_claim_retry_backoff` adds `attempts`, `failing_since` and
`next_attempt_at` to `OutboundRotationClaims` and `OutboundRequestClaims`.
