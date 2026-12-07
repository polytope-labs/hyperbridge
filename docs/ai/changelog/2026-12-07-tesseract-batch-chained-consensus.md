# Tesseract: chained consensus updates go to Hyperbridge in one extrinsic

The substrate provider's `submit` now sends all consensus messages of a call as one
`Ismp.handle_unsigned` extrinsic, in their original order. Every other message still gets its own
extrinsic, and the zstd compression for Hyperbridge is unchanged. Consensus messages are never
compressed.

## Why

While catching up, the BSC relayer builds up to 8 chained updates, such as a validator-set sync
followed by its enactment. Each update is only valid after the previous one is applied. The
provider used to send each one as a separate extrinsic, and the pool validated updates 2 to 8
against state that did not yet include update 1. It rejected them with Invalid Transaction 1010,
so only the first update landed.

The pallet executes the messages of one call in order, and pool validation runs the same
execution. A chained batch therefore validates as a whole inside one `handle_unsigned`.

## Fallback

If a batch of more than one update fails to submit, the BSC host resubmits only the first update.
The stream builds the next batch only after the on-chain consensus state changes, so a rejected
batch would otherwise stall the task.

## Constraints

- The batch is applied atomically. One bad update rejects all of them.
- The declared `handle_unsigned` weight is a constant, `Weight::from_parts(300_000_000, 0)`,
  whatever the message count.
- Each BSC update is a few KB, so a batch of eight is tens of KB.
