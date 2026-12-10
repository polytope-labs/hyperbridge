# Prometheus metrics in the tesseract relayer

Issue #1490.

`tesseract --prometheus-port <port>` serves Prometheus metrics at `/metrics`, on localhost unless
`--prometheus-external` is also set, which binds every IPv4 interface. Without `--prometheus-port`
nothing is served or recorded. The server is not an essential task, so a port that can't be bound
is logged and the relayer keeps relaying without metrics.

The relayer's `TaskManager` is built with the registry, so the `substrate_tasks_*` metrics show
every task that started and how its polls run. An essential task ending is what stops the relayer,
at once, so which one ended only shows in the logs (a panic in one is recorded as `finished`).

| Metric | Labels | Meaning |
| --- | --- | --- |
| `tesseract_messages_delivered_total` | `source`, `dest` | POST requests the destination handled in a delivery transaction that landed |
| `tesseract_messages_cancelled_total` | `source`, `dest` | POST requests in a delivery transaction that landed which the destination did not handle |
| `tesseract_submission_failures_total` | `source`, `dest` | Submissions that returned an error, including transactions cancelled after a timeout |
| `tesseract_proof_accepted_height` | | Height of the latest `ProofAccepted` the outbound task has processed, starting at its checkpoint, and 0 when no chain has outbound enabled |
| `tesseract_consensus_height` | `chain`, `direction` | Latest counterparty height a consensus client accepted |
| `tesseract_consensus_update_age_seconds` | `chain`, `direction` | Seconds since that client last accepted an update |

Submissions are counted on the inbound, outbound (rotation catch-up included) and retry paths. The
delivered and cancelled counters count POST requests per attempt, so a request the retry task
delivers after a cancelled attempt is in both. GET responses submitted to hyperbridge and fee
withdrawals are not counted at all.

`direction` is `inbound` for hyperbridge's view of the chain and `outbound` for the chain's view of
hyperbridge. The consensus metrics are refreshed every minute with the same query the liveness
monitor (`relayer.maximum_update_intervals`) uses, so a stalled client shows up as a growing age
whether or not the monitor is configured. A client that can't be read keeps growing from its last
read. An EVM chain only receives hyperbridge's consensus with outbound messages or a rotation, so
its `outbound` age also grows while it is idle, which is why the liveness monitor skips it.
