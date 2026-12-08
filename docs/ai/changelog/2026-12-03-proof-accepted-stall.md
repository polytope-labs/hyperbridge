# Outbound relaying survives runtime upgrades and replays accepted proofs on restart

Issue #1488.

## Runtime upgrades

Every `SubstrateClient` runs subxt's runtime updater in the background, so the client's metadata
and runtime version follow runtime upgrades. The task starts once the client is built, stops when
the last clone of the client is dropped, and backs off up to 10 minutes after an error. subxt
already resubscribes when the socket drops.

`proof_accepted_in_range` picks the metadata for each block by the runtime that built it. When
the first and last blocks of the window were both built by the runtime of the cached metadata, the
cached metadata is used for the whole window. Otherwise each block's runtime version and metadata
are read at its parent (`built_by`), because a node answers runtime queries from a block's post
state, which for the block enacting an upgrade is already the next runtime.

## Polling

The `ProofAccepted` watcher reads at most 100 blocks per `state_queryStorage` call
(`PROOF_POLL_CHUNK`) and moves its cursor past each chunk once that chunk's proofs are sent, so a
long replay never needs one oversized response. It waits for room in the channel instead of
dropping proofs. If a poll fails 30 times in a row (`MAX_PROOF_POLL_FAILURES`), including failures
to read the finalized head, the stream ends. The outbound task is essential, so the relayer stops
and its supervisor restarts it.

## Restarts

`proof_accepted_notification` takes a `from` height. The outbound task passes its `outbound`
checkpoint, bounded to `MAX_CURSOR_LAG` blocks behind the finalized head, so proofs accepted while
the relayer was down are replayed at startup. Because the checkpoint resumes at the lower of the
saved height and `initial_height`, setting `initial_height` forces that rescan. The fee
withdrawal flow passes `None` and still starts at the finalized head.

Messaging proofs at or below the checkpoint are skipped (`needs_relaying`). Rotations are always
relayed: the pallet accepts rotations that don't advance the parachain height while it is
stalled, and a rotation accepted just after a first start attests a height below the head the
checkpoint starts at. A rotation below the checkpoint is sent on its own, without messages and
without moving the checkpoint or cursors back. A rotation the destination's light client already
has is not sent again on its own (`rotation_landed`), so a replay doesn't cost an empty
transaction per destination.
