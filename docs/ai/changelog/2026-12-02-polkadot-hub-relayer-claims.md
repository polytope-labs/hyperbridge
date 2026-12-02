# Polkadot Hub relayer claims

Polkadot Hub (`EVM-420420419`, and Passet Hub `EVM-420420417` on testnet) keeps contract storage
in pallet-revive child tries. A storage read there gives the raw 32-byte word, not the RLP
encoding an Ethereum state trie gives.

`pallet-ismp-relayer` now decodes storage values from these chains as raw words, the same way it
already did for Pharos. `stores_raw_words` lists the chains this applies to, and it is used by:

- `decode_epochs_slot_address`, for outbound consensus delivery claims
- `decode_receipt_relayer`, for outbound request delivery claims
- `decode_request_fee`, for the fee read in `accumulate`

A raw value that is not exactly 32 bytes is rejected.

## Challenge period

`ismp-parachain` commits Hub heights under `Evm(chain id)`. `add_parachain` and the genesis build
now store the challenge period under that same id (through `parachain_state_machine`), instead of
`Polkadot(1000)` or `Kusama(1000)`, so `verify_delay_passed` finds it. Other parachains keep their
`Polkadot(id)` or `Kusama(id)` ids.

## Refused claims

`validate_unsigned` used to reject every failed claim, fee accumulation or withdrawal with
`InvalidTransaction::Call`. An error from this pallet now rejects it with
`InvalidTransaction::Custom(n)`, where `n` is the error's index in the pallet's `Error` enum, the
same index the runtime metadata lists. Errors from other pallets still give `Call`.

Reaching Nexus needs a runtime upgrade.
