# Bandwidth tiers available per credit chain

`pallet-bandwidth` now checks a purchase's tier against the tiers its credit chain may buy.

- Storage `AvailableTiers: StateMachine -> BoundedVec<TierIndex, 4>`, set by the admin call
  `set_available_tiers(chain, tiers)` (call index 6, `AdminOrigin`). `tiers: None` removes the
  entry, and a list naming a tier twice fails with `DuplicateTier`. Emits
  `AvailableTiersSet { chain, tiers }`.
- A chain with no entry may buy every tier if it is `StateMachine::Evm`, and no tier otherwise.
  An empty list allows no tier.
- `on_accept` checks the credit chain (`msg.chain`, not the paying chain) after the tier is
  decoded and found configured. A purchase of a tier the chain may not buy returns `Ok`, credits
  nothing and emits `PurchaseIgnored { app_chain, app, paid_from, tier, months, commitment }`,
  where `commitment` is the purchase request's, matching `BandwidthPurchased` on the paying
  chain. The payment stays with the `BandwidthManager`. Unknown or unconfigured tiers still fail
  as before.
- `pallet-bandwidth-runtime-api` adds `BandwidthRuntimeApi::available_tiers(chain)`, the tiers
  a purchase crediting `chain` would be credited for, so a frontend can check before
  `purchase()` takes payment. Both runtimes implement it; Gargantua built with `no-bandwidth`
  returns none.
- substrate-eth-rpc maps `PurchaseIgnored` as
  `PurchaseIgnored(string,bytes,string,uint8,uint32,bytes32)` with `commitment` indexed, and
  omniplex stores each one in `app.bandwidth_ignored_purchases` (migration `0007`), keyed by the
  commitment.

Existing subscriptions are untouched. After the upgrade, each non-EVM chain whose apps buy
bandwidth needs an entry, for example `Substrate(PDEX) -> [TierFour]`.
