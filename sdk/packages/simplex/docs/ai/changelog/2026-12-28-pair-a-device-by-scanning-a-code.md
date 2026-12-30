# 2026-12-28 — Pair a device by scanning a code

Remote access pairs a device in one of two ways, and in both the device makes its own key:

- **Pair device**, for an app that carries its own SSH client. The dashboard shows a QR code, the app
  scans it, and the app's own key is paired under the name the device gives for itself. Nothing is
  typed or copied.
- **SSH client**, for a separate SSH client. The operator pastes the client's public key with a name.

Simplex never makes a device's key pair. No route makes, returns or shows a device's private key.

## Routes

The `POST` and `DELETE` routes are refused with `403` from a tunnelled connection, by the
`/api/tunnel*` guard, so a paired device cannot pair another.

- `POST /api/tunnel/pairing` takes no body and answers `201` with `TunnelPairingCodeDto`:
  `{ expiresAt, expiresInMs, code }`. It answers `409` unless the tunnel is `connected`, because the code names the
  port the relay leased.
- `DELETE /api/tunnel/pairing?expiresAt=<ms>` withdraws the code that lapses then and answers
  `{ cancelled: true }`. It answers `{ cancelled: false }` when another code, or none, is outstanding,
  and `400` without a valid `expiresAt`.
- `GET /api/tunnel` carries `pairing: { expiresAt }` while a code is outstanding. No `GET` returns the
  code or its token. `pairingError` says why the last device to present the code was not paired, when
  its key could not be saved.
- `POST /api/tunnel/devices` requires `label` and `publicKey`. It answers `400` without either, and
  for a key of a kind a device may not use (`ACCEPTED_DEVICE_KEYS` in `services/tunnel/keys.ts`).
  `TunnelNewDeviceDto` is `{ device, publicKey, connection }`; it has no `privateKey`.

## The code

`code` is the QR text, built by `encodePairingCode` in `services/tunnel/pairing.ts`:

```json
{ "simplexPairing": 1, "host": "…", "port": 41022, "hostFingerprint": "SHA256:…", "apiHost": "127.0.0.1", "apiPort": 8686, "token": "…" }
```

`host`, `port` and `hostFingerprint` are the same values as `connection` in the tunnel status.
`apiHost` and `apiPort` are the UI target, the only destination a device may forward to. `token` is
32 random bytes, base64url.

`PairingCodes` keeps one code at a time, in memory, as the SHA-256 digest of its token:

- It lasts five minutes (`PAIRING_CODE_TTL_MS`) and pairs one device.
- Issuing a code replaces the one before it.
- It is withdrawn by `DELETE /api/tunnel/pairing`, when the tunnel disconnects or is turned off, and
  when a device that is already paired presents it. It does not survive a restart.
- The token is never logged.

## Redeeming it

The device connects to `host:port`, checks the host key against `hostFingerprint`, and logs in by
public key with the user name `pair:<token>:<name>`, where `<name>` is what the device calls itself,
percent-encoded. In `EmbeddedSshServer`:

- A key that is not in `authorized_keys` is considered only when its user name carries the
  outstanding token (`pairing.accepts`). Anything else is a failed login and counts toward the
  per-connection and per-source limits, so a wrong guess does not spend the code.
- Three failed logins end a connection. A source with ten in ten minutes is still read: each of its
  connections gets one attempt, and ten seconds to log in instead of thirty. A login that succeeds
  clears the source's count.
- A source is an IPv4 address, or the first 64 bits of an IPv6 address; an IPv4 address written as
  `::ffff:a.b.c.d` counts as that IPv4 address.
- Once the signature verifies, `TunnelKeyStore.addDevice` authorizes the key under the device's name,
  and then the code is spent. The same login continues as a paired device. When the key cannot be
  stored the login is refused, the code stays valid, and no failed login is counted.
- A public-key signature covers the user name, so the token, the name and the key are proved
  together. Only the holder of the private key can spend a code on it.
- A key that is already paired logs in as usual, whatever its user name. If it presents the
  outstanding code, the code is withdrawn once its signature is checked (`pairing.withdraw`), and
  nothing is paired or renamed.

`pairingLoginOf` reads the name: invisible and text-direction characters (`\p{Cf}`) are removed, each run
of whitespace and control characters becomes one space, at most 64 characters are kept,
and a login that sends `pair:<token>` alone, or a name that cannot be decoded, is listed as
`unnamed device`. The zero width joiner (U+200D) is kept inside a name, because emoji made of several
and the letters of some scripts are drawn with it. When a paired device already has that name, or one
that reads the same without its invisible characters and extra spaces, the new one is listed with the next
free number (`My phone 2`), cut to fit 64 characters (`TunnelService.unusedLabel`). A key pasted
under "SSH client" keeps the label the operator typed. The name never decides whether a device pairs.

## Dashboard

"Pair a device" in `RemoteAccess.tsx` has two tabs.

- **Pair device** is the default. Once the tunnel is connected it asks for a code and shows the QR
  and a countdown, with nothing to fill in. "Copy code" is drawn in development builds only. A
  device that pairs appears in "Paired devices". A code that was used or has lapsed is replaced
  only by "Show a new code", and leaving the tab or the sheet, hiding the page or closing it
  withdraws the code; a code taken off the screen by hiding is replaced when the page is seen again.
  The solver cancels a code with the relay connection it was issued on, so the tab asks for one
  again each time the relay connects, going by `connectedAt`.
- The QR is drawn only for the code on show. It is cleared when that code is replaced, used or
  lapses, so the picture is never of another code.
- A code the tab asks for by itself is a background request (`useAction`'s `background` argument):
  it leaves the last action's message or error on show, and waits for a "pair" request that is
  already out instead of being dropped behind it.
- **SSH client** holds the device name and public key fields, the `ssh` command, and the connection
  details (host, port, username, host key fingerprint, local port forward).

## Desktop app

The desktop app starts the solver with `--remote-access-default-on`, a hidden `run` flag, so a device
can be paired without a setting to turn on first.

- `TunnelServiceOptions.enabledByDefault` is what `[simplex.tunnel] enabled` means when the config
  leaves it out. An `enabled = false` already in the config keeps the tunnel off. A `tunnel = false`
  written under `[simplex]` is not that setting: `validateConfig` refuses it and the solver does not
  start, because read as an empty table it would leave the tunnel on here.
- `GET /api/tunnel` then carries `enabledByDefault: true`.
- `RemoteAccess.tsx` shows the same switch as under the CLI, so the tunnel can be turned off there.
- Under the CLI the tunnel is off unless `enabled = true`.

## Constraints

- A paired key opens the whole dashboard, however it was paired. That includes the log level. What
  a device asks for is logged whatever the level is: see
  `2026-12-29-tunnel-limits-paired-device-requests-and-the-ui-socket-proof.md`.
- Whoever scans the code first is paired. The tab says so beside the code.
- A code is live while the "Pair device" tab is open, connected and on a page the operator can see,
  up to five minutes.
