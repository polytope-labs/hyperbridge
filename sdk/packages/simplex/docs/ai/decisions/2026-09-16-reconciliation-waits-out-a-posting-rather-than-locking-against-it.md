# 2026-09-16 — Reconciliation waits out a posting rather than locking against it

Decided: a limit order whose row was written less than two minutes ago is skipped by reconciliation
instead of being posted again, whatever put it in that state.

Three paths leave a live row with no entry on the book for as long as a round trip takes:

- `create` inserts the row `open` with no commitment, then posts;
- `settleFill` moves it to `resizing`, cancels the old entry and posts a new one;
- `reconcile` posts a row again when its entry has gone, and the row stays `open` throughout.

Reconciliation running in any of those windows sees exactly what it sees after a crash: a row that
should have an entry, and an orderbook that does not list one. Posting from both would put two live
entries behind one liability, which is the thing section 6 went out of its way to avoid. The rule was
first written for resizes alone, which left the other two unguarded.

The grace period reads the one piece of evidence that is already there. `updatedAt` is written on the
insert and on every status write, so a row touched moments ago has a posting in flight and one that
has sat for minutes was stranded by something that is not coming back. `repost` marks the row
`resizing` as it starts, which both refreshes that stamp and says what the row is doing. The cost of guessing wrong
is one reconcile cycle of an order not being advertised, against advertising the same output twice.

Rejected: a mutex on the service. It would be correct in process and worth nothing across a restart,
which is the case reconciliation exists for, and it would have to be held across network calls.

Rejected: a `reposting` flag on the row. That is the same information `updatedAt` already carries,
with a second write in front of every repost and a new way for a crash to leave a row lying about
what it is doing.

## 2026-12-30: a posting under way in this process is known for certain

The grace period cannot tell a posting that is slow from one that died. A remote signer has no
deadline, and a resize that stalled in signing for more than two minutes was taken over while it
was still running, so both posted.

`LimitOrderService` now registers each posting under way by order id (`posting`), and
reconciliation leaves a registered order alone however long its posting takes. This is not the
mutex rejected above. Reconciliation never waits on it, and it lives in memory only, so the grace
period still decides for a row a dead process left behind. Only a fill's resize waits for the
posting under way, so that it replaces that posting and does not post beside it.


## The same lesson, applied to expiry

`repost` is where a posting is made, so that is where the reasons not to make one belong. The grace
period was first written into reconciliation alone and had to be widened to every path; the operator's
own expiry was first written as a sweep of its own, and reconciliation and a late-settling fill could
both put an expired order back before the sweep ran. Renewal was safe only because the lifecycle
happens to sweep immediately before it.

Both checks now sit in `repost`. They are not the same kind of rule, though. The grace period is about
timing and belongs to the caller that can see the clock, so it stays in reconciliation; expiry is a
property of the order and is true on whichever clock arrives, so it belongs to the posting. An expired
order reaching `repost` is retired rather than posted, which is what the sweep would have done.
