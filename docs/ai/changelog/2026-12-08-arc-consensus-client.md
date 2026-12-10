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
- The parent must be the block the client last finalized. Otherwise the update skips ahead, and
  validators holding more than 1/3 of the client's stored set must have signed the same
  certificate. This check runs before the proof is read.
- Signatures from addresses outside the set being checked carry no weight.
- The proven signing set becomes the stored set.
- A fraud proof is two different blocks at one height that each pass the same check.

`ConsensusState` stores the finalized block's timestamp as `finalized_timestamp`. An update is
rejected once that block is older than the client's unbonding period, whatever the time since the
last update. The stored validator set is rebuilt and compared on every use, so a hand-built state
with a wrong total or wrong addresses is refused.

## Relayer config

| Field | Default | Meaning |
| --- | --- | --- |
| `rpc_url` | first of the chain's `rpc_urls` | Execution JSON-RPC for headers, storage and proofs |
| `certificate_rpc_url` | `rpc_url` | Endpoint serving `arc_getCertificate` |
| `consensus_update_frequency` | 300 | Seconds between polls |
| `unbonding_period_secs` | 295200 (82 hours) | How old the client's finalized block may get |

The host refuses to start when `rpc_url` reports a different chain id than the chain it relays for.

Each poll submits the newest finalized block, retrying the capture up to twice, a second apart,
when the stored set doesn't vouch for the certificate it got. If it still doesn't, the relayer finds the
newest block the stored set does vouch for and submits that block and its child in one extrinsic.

## Constraints

- The RPC must serve `arc_getCertificate` and `eth_getProof`. A node with reth's default zero proof
  window only proves at `latest`; against one, the relayer captures the proof at `latest` and
  finalizes that block's child. Moving the client through a validator set change that the stored
  set can't vouch for needs proofs at past blocks.
- Precommit sign-bytes carry no chain id, so validator keys must stay disjoint between Arc
  networks.
- A block hash is `keccak256` of the standard Ethereum header encoding, and the validator set is
  read from fixed storage slots of the ValidatorRegistry proxy. A hardfork that changes the header
  layout, such as arc-node's `ArcHeader::V1`, or a registry upgrade that moves those slots, has to
  be mirrored in `arc-verifier` before it takes effect.
- An update may prove at most 4096 active validators.
- The live tests read `ARC_RPC_URL`, `ARC_CERT_RPC_URL` and `ARC_HISTORICAL_RPC_URL`. Without the
  first two they use the public testnet endpoint; without the third the exact-height mainnet test
  skips itself.

## ethereum-triedb

`ethereum-triedb` can now build tries, which the Arc tests use to construct registry state. Leaf
and extension nodes are written with hex-prefixed keys, and `new_memory_db` returns a database
that knows Ethereum's empty node.

Two changes reach every EVM state proof read through this crate:

- A child node embedded in its parent, which happens when it encodes to fewer than 32 bytes, is
  followed. It used to fail as an invalid hash.
- Reading an empty trie, such as the storage of an account that has none, finds nothing. It used to
  fail with `InvalidStateRoot`.
