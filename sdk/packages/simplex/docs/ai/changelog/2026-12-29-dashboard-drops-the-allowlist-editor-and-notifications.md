# The dashboard drops the order allowlist editor and notifications

Operations now holds two tools: Chains & endpoints, and Remote access.

## Order allowlist

Removed from the dashboard and its server:

- the Operations card and sheet,
- `PUT /api/allowlist`,
- `allowlistUsers` on `GET /api/config`,
- the `applyAllowlist` hook on `OperatorContext`.

The allowlist itself is unchanged: the `[allowlist]` config section, the filler's check on each
order, the `simplex init` step and `Simplex.setAllowlist` all work as before. An operator now sets it
in the config file, and a change takes a restart.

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
