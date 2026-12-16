# A substrate submission reports the deliveries that landed

Issue #1499.

`SubstrateClient::submit` sends consensus messages in one extrinsic and every other message in its
own. It used to join them with `collect::<Result<Vec<_>, _>>()?`, so one rejected extrinsic, for
example a request a competing relayer delivered first, threw away the receipts of the extrinsics
that landed and failed the whole call. It then read the chain head to record the receipts at, so a
failure of that read failed a submission that had already landed.

`join_submissions` now pairs each extrinsic's outcome with the messages it carried. The receipts of
every extrinsic that landed are returned, the messages of one that failed come back in
`TxResult::unsuccessful` and its error is logged, and only a submission where nothing landed
returns an error. A failed consensus extrinsic reports no messages, since there is nothing in it
to retry. Batches of a single extrinsic, which is what the consensus tasks and the substrate fee
withdrawal send, fail exactly as before.

`send_unsigned_extrinsic` now also returns the number of the block the extrinsic landed in, and
the receipts are recorded at the highest of those blocks, where every one of them exists. The head
is only read when no landed extrinsic reported a block. The withdrawal flow in `calls.rs` takes the
number from it too instead of reading the header of the returned block hash.
