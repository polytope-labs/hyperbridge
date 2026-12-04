# Outbound relaying survives runtime upgrades and replays accepted proofs on restart

Issue #1488.

## Runtime upgrades

`SubstrateClient::new` runs subxt's runtime updater in the background, so the client's metadata
and runtime version follow runtime upgrades. The subscription is started again whenever it ends.

`proof_accepted_in_range` decodes each block's events with the cached metadata first. If that
fails, it fetches the metadata of the runtime that built the block and decodes the block again.
The metadata is read at the block's parent, because a node answers `state_getMetadata` from a
block's post state, which for the block enacting an upgrade is already the next runtime. A block
from a newer or older runtime no longer stalls the window.

If a `ProofAccepted` poll fails 30 times in a row (`MAX_PROOF_POLL_FAILURES`), the stream ends.
The outbound task is essential, so the relayer stops and its supervisor restarts it.

## Restarts

`proof_accepted_notification` takes a `from` height. The outbound task passes its `outbound`
checkpoint, bounded to `MAX_CURSOR_LAG` blocks behind the finalized head, so proofs accepted while
the relayer was down are replayed at startup. Because the checkpoint resumes at the lower of the
saved height and `initial_height`, setting `initial_height` forces that rescan. Proofs at or below
the checkpoint are skipped (`needs_relaying`), except a rotation at exactly the checkpoint height,
because the pallet accepts rotations that don't advance the parachain height while it is stalled.
A rotation the destination's light client already has is not sent again on its own, so a replay
doesn't cost an empty transaction per destination. The fee withdrawal flow passes `None` and still
starts at the finalized head.
