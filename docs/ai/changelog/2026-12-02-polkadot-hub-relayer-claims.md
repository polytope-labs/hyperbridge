# Polkadot Hub relayer claims

Polkadot Hub (`EVM-420420419`, and Passet Hub `EVM-420420417` on testnet) keeps contract storage
in pallet-revive child tries. A storage read there gives the raw 32-byte word, not the RLP
encoding an Ethereum state trie gives.

`pallet-ismp-relayer` now decodes storage values from these chains as raw words, the same way it
already did for Pharos. It decides by the state machine client that verified the proof, not by
chain id. `Pallet::stores_raw_words(client)` is true when `client` is a `SubstrateEvmStateMachine`,
the client for pallet-revive chains, or a `PharosStateMachine`. It is used by:

- `decode_epochs_slot_address`, for outbound consensus delivery claims
- `decode_receipt_relayer`, for outbound request delivery claims
- `decode_request_fee`, for the fee read in `accumulate`

Each of them takes the client. A raw value that is not exactly 32 bytes is rejected. RLP is not
tried for a raw-word chain.

A new pallet-revive chain needs no change in the pallet. It only has to be served by
`SubstrateEvmStateMachine`.

`StateMachineClient` in `ismp` now has `Any` as a supertrait. That is what allows the downcast.
Every implementation must now be `'static`. A client returned from
`ConsensusClient::state_machine` already is, because it is returned as
`Box<dyn StateMachineClient>`.

The pallet compares against `SubstrateEvmStateMachine<T::IsmpHost, T>` and
`PharosStateMachine<T::IsmpHost, T>`, where `T::IsmpHost` is the relayer pallet's host. A runtime
must build those clients with the same two types. Nexus and Gargantua both use `Ismp` and
`Runtime`, and each has a test for it.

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
