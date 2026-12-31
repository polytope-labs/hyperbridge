# 2026-12-28 — Wallet history: a fill names its order and shows what it moved

## A fill names its order

`GET /api/wallet/history` rows carry `orderId`. On a `fill` row it is the commitment of the order
the fill settled, taken from the `filled` activity event the row is built from. On `send`, `sweep`
and `redeem` rows it is `null`.

A client can now link a fill to its order, such as the order's page on HyperFX, without reading
the activity feed for the same event.

## A fill shows what it moved

A `fill` row's `in` and `out` are what that fill moved: the escrow it released to the solver and
what the solver was charged. They used to be the order's own input and output, so a fill that
settled part of an order was shown at the whole order's size. The History page's amount columns
had the same fault and now show the same amounts.

- The amounts come from the fill's settlement against a limit order (`limit_order_fills`), matched
  to the `filled` event by commitment and transaction hash. `LimitOrderFillRecord` gains
  `commitment`, `transactionHash` and `logIndex`, and `LimitOrderController` gains `fillHistory()`.
- A fill with no settlement yet shows what its log reports. `ActivityEvent` gains `fill`
  (`FillAmounts`: the released `inputs` and credited `outputs`, one entry per leg of the order),
  kept in a new `fill_json` column. The credit is less than the charge when the bid was above the
  order's rate, which is why the settlement comes first.
- A fill with more than one entry has a row for each. The first keeps the id `fill-<n>`, the later
  ones are `fill-<n>-<position>`.
- `GET /api/activity/history` orders carry `filled`, the sum of the solver's fills of that order,
  or `null`.
- A fill recorded before either source was kept still shows its order's first leg.
