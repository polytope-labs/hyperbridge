# Prometheus metrics in the tesseract relayer

Issue #1490.

`tesseract --prometheus-port <port>` serves Prometheus metrics at `/metrics`, on localhost unless
`--prometheus-external` is also set. Without `--prometheus-port` nothing is served or recorded.

The relayer's `TaskManager` is built with the registry, so the `substrate_tasks_*` metrics show
every task that started, ended or panicked. An essential task ending is what stops the relayer.

| Metric | Labels | Meaning |
| --- | --- | --- |
| `tesseract_messages_delivered_total` | `source`, `dest` | Messages whose delivery transaction landed |
| `tesseract_messages_cancelled_total` | `source`, `dest` | Messages whose delivery was cancelled or never landed |
| `tesseract_submission_failures_total` | `source`, `dest` | Submissions that returned an error |
| `tesseract_proof_accepted_height` | | Height of the latest `ProofAccepted` the outbound task relayed |
| `tesseract_consensus_height` | `chain`, `direction` | Latest counterparty height a consensus client accepted |
| `tesseract_consensus_update_age_seconds` | `chain`, `direction` | Seconds since that client last accepted an update |

Deliveries are counted on the inbound, outbound and retry paths. `direction` is `inbound` for
hyperbridge's view of the chain and `outbound` for the chain's view of hyperbridge. The consensus
metrics are refreshed every minute with the same query the liveness monitor
(`relayer.maximum_update_intervals`) uses, so a stalled client shows up as a growing age whether
or not the monitor is configured.
