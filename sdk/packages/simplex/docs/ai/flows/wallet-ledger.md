# Wallet ledger

`/api/wallet/history` merges `walletTxs` (sends from the dashboard; sweeps and redeems from
`VaultFundingPlanner.onTx`, one row per vault movement: `token`/`amount` = what left, `tokenIn`/
`amountIn` = what came back, `to` = vault) with `fills()` (observed on-chain fills by this filler).
The server maps each row to `in` and `out` `LedgerLeg`s — for fills from `fillLedger`
(`src/services/server/fill-ledger.ts`), described below; for vault rows
from the decimal strings, with
`vault: true` and `icon` = the underlying's symbol for share tokens — and adds `label`, the
registry's vault name for `to`, and `orderId`, the commitment of the order a fill filled (null on
every other row). `Wallet.tsx` renders an action icon per kind, Amount in (green)
and Amount out (red) with token logos (a vault badge on share tokens; sends show the recipient,
vault rows nothing more), the chain with its logo, the explorer link and the time.
Rows recorded before amounts existed are backfilled at boot: `backfillVaultLedger` reads each
receipt via `VaultFundingPlanner.describeTransaction` (ERC-4626 Deposit/Withdraw logs from
configured vaults, share metadata from the cached ERC-20 reads) and updates the row.

A fill's row shows what that fill moved, not its order's size. `fillLedger` takes the amounts
from the first of these the fill has:

1. Its settlements (`LimitOrderController.fillHistory`, the `limit_order_fills` rows with their
   order's terms): `amount` is what the gateway charged, `amountIn` the escrow it released, both
   at 1e18, in the limit order's pay and take tokens (a bid pays quote and takes base). A
   settlement is matched to the `filled` event with the same commitment and transaction hash;
   several fills of one order in one transaction pair up by log position.
2. Its log (`ActivityEvent.fill`, kept as `fill_json` from the `OrderFilled` or `PartialFill` log
   the recorder saw): escrow released, and what the order was credited with. The credit is less
   than what was charged when the bid was above the order's rate, so this stands in only for a
   fill that is not settled, or not yet. One row per leg the fill moved.
3. Its order's first leg, the whole order, for a fill recorded before either was kept.

`filledTotal` sums the same entries per order for `/api/activity/history`, so the History page
and the wallet ledger agree.
