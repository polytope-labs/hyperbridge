# A rejected extrinsic no longer hides a substrate submission's deliveries

Issue #1499.

`SubstrateClient::submit` sends consensus messages in one extrinsic and every other message in its
own. It used to join them with `collect::<Result<Vec<_>, _>>()?`, so one rejected extrinsic, for
example a request a competing relayer delivered first, threw away the receipts of the extrinsics
that landed and failed the whole call.

`join_submissions` now pairs each extrinsic's outcome with the messages it carried. The receipts of
every extrinsic that landed are returned, the messages of one that failed come back in
`TxResult::unsuccessful` and its error is logged, and only a submission where nothing landed
returns an error. A failed consensus extrinsic reports no messages, since there is nothing in it
to retry. Batches of a single extrinsic, which is what the consensus tasks and the substrate fee
withdrawal send, fail exactly as before.
