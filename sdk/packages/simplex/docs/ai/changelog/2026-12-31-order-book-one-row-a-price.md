# 2026-12-31 — Order book: one row a price

The dashboard's order book ladder drew a row for every level the orderbook sends, so a price
could appear twice: a price has a level for each chain it can be filled on, and two prices can
differ by less than the decimals shown (1,482.00 and 1,482.0000000000793).

Levels on one side that print the same price are now one row (`ladderRows` in
`ui/src/operator/orderbook/orderbookModel.ts`): sizes and order counts added, depth to the end of
the last level, the id and price of the best one. The book-wide figures (mid, spread, best
prices, order totals) are unchanged.

A row keeps the levels it stands for (`DepthLevel.levels`). Its dialog reads the orders of each
(`GET /api/orderbook/level-orders` once a level), lists them together, names every fill chain,
and counts a merged row's solvers from the orders, since one solver can be at several levels.
