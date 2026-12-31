# The dashboard drops the order allowlist editor and notifications

Operations now holds two tools: Chains & endpoints, and Remote access. A third, Order allowlist, is
listed only while the config sets one.

## Order allowlist

The dashboard no longer edits the allowlist. Removed from it and its server:

- the address editor,
- `PUT /api/allowlist`,
- `allowlistUsers` on `GET /api/config`,
- the `applyAllowlist` hook on `OperatorContext`.

It can still show an allowlist and take it away:

- `GET /api/config` carries `allowlist: { users, bySource }` while one is in force, and leaves the
  field out otherwise. A list that is set but empty is in force: the filler then fills for nobody.
- Operations lists **Order allowlist** only while that field is present, with the number of
  addresses, or "Fills no orders" for an empty one. Its sheet lists the addresses, those for every
  chain and those for one source chain, and has one action, **Clear allowlist**, which asks first.
- `DELETE /api/allowlist` drops the allowlist from the running filler (`clearAllowlist` on
  `OperatorContext`) and from the config, and answers `{ cleared, persisted }`. It takes effect on
  the next order. `Order allowlist cleared from the UI` is logged whatever the log level is, with
  the device when a paired one asked.

Clearing is kept because Simplex Desktop encrypts its config: there the file cannot be edited, and
an allowlist saved by an earlier version would otherwise stay in force with Reset configuration as
the only way to remove it. The orders an allowlist skips are logged at `debug` only.

The allowlist itself is unchanged: the `[allowlist]` config section, the filler's check on each
order, the `simplex init` step and `Simplex.setAllowlist` all work as before. It is set and edited
in the config file, and a change made there takes a restart.

## Notifications

Removed entirely:

- `NotificationService` and the `/api/notifications` routes (settings, `subscription`, `test`,
  `stream`, `receipt`),
- the Operations card and sheet,
- the service worker's `push` and `notificationclick` handlers (it still caches the app shell),
- the `web-push` dependency,
- the `NotificationSettings`, `OperatorNotification`, `StoredPushSubscription` and
  `NotificationRuntimeState` types, and `RuntimeState.notifications`,
- Simplex Desktop's `DesktopNotificationClient`, which read the stream.

Simplex Desktop still raises its own native notifications when the solver stops unexpectedly and
when an update fails to install.

State saved by an earlier version keeps its `notifications` entry (alert rules, browser
subscriptions and the VAPID key pair). Nothing reads it.
