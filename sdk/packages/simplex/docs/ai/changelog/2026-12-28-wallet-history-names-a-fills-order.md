# 2026-12-28 — Wallet history names the order a fill filled

`GET /api/wallet/history` rows carry `orderId`. On a `fill` row it is the commitment of the order
the fill settled, taken from the `filled` activity event the row is built from. On `send`, `sweep`
and `redeem` rows it is `null`.

A client can now link a fill to its order, such as the order's page on HyperFX, without reading
the activity feed for the same event. `WalletTxDto` gains the field; nothing else in the row
changes.
