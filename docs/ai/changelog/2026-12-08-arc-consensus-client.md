# Arc consensus client

Adds a light client for Arc, Circle's EVM L1 (mainnet chain id 5042, testnet 5042002):

- `arc-primitives`, `arc-verifier` and `arc-prover` under `modules/consensus/arc`.
- `ismp-arc`, the ISMP consensus client (id `ARCC`), registered in the gargantua runtime. State
  proofs go through the generic `EvmStateMachine`.
- `tesseract-arc`, the consensus relayer host, selected with `type = "arc"`.

## How an update is verified

A `VerifierStateUpdate` carries a header, its parent header, the commit certificate for the header
and an EIP-1186 proof of the ValidatorRegistry's active set against the parent's state root.

- Arc's validators for a block are the registry's active set in the state its parent committed.
  The certificate must carry valid ed25519 precommit signatures from more than 2/3 of that set's
  voting power.
- The parent must be the block the client last finalized. Otherwise the update skips ahead, and the
  client's stored validator set must have signed the same certificate with more than 2/3 of its own
  voting power. This check runs before the proof is read.
- Signatures from addresses outside the set being checked carry no weight.
- The proven signing set becomes the stored set.
- A fraud proof is two different blocks at one height that each pass the same check.

## Relayer config

| Field | Default | Meaning |
| --- | --- | --- |
| `rpc_url` | required | Execution JSON-RPC for headers, storage and proofs |
| `certificate_rpc_url` | `rpc_url` | Endpoint serving `arc_getCertificate` |
| `consensus_update_frequency` | 300 | Seconds between polls |
| `unbonding_period_secs` | 295200 (82 hours) | How long the client may go without an update |

The relayer submits the newest finalized block while the stored set still vouches for it. When it
no longer does, the relayer finds the newest block it does vouch for, moves the client there, and
then to that block's child.

## Constraints

- The RPC must serve `arc_getCertificate` and `eth_getProof`. A node with reth's default zero proof
  window only proves at `latest`; against one, the relayer captures the proof at `latest` and
  finalizes that block's child. Moving the client through a validator set change that the stored
  set can't vouch for needs proofs at past blocks.
- Precommit sign-bytes carry no chain id, so validator keys must stay disjoint between Arc
  networks.
- A block hash is `keccak256` of the standard Ethereum header encoding. A hardfork that changes the
  header layout, such as arc-node's `ArcHeader::V1`, has to be mirrored in `arc-verifier` before it
  activates.
- An update may prove at most 4096 active validators.
- The live tests read `ARC_RPC_URL`, `ARC_CERT_RPC_URL` and `ARC_HISTORICAL_RPC_URL`. Without the
  first two they use the public testnet endpoint; without the third the exact-height mainnet test
  skips itself.
