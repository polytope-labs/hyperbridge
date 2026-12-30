# Ethereum mainnet forks to Gloas at epoch 505600

`sync_committee_primitives::constants::mainnet::Mainnet::GLOAS_FORK_EPOCH` is 505600, which is
2027-01-26 14:40:23 UTC, as both `eth-clients/mainnet` (`metadata/config.yaml`) and
`ethereum/consensus-specs` (`configs/mainnet.yaml`) schedule it. `GLOAS_FORK_VERSION` was already
`0x07000000`.

From that epoch the verifier and prover switch to the Gloas generalized indices and the
`ExecutionProof::Gloas` execution header proof, the same runtime switch Sepolia crossed at epoch
353024. The verifier rejects an update whose proof variant doesn't match the signed slot's fork,
so both the Nexus runtime (verifier) and the tesseract relayer (prover) need this epoch before the
fork. The gnosis module's networks still have no Gloas epoch.
