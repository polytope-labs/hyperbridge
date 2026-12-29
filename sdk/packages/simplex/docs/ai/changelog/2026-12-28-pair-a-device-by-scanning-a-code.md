# 2026-12-28 — Pair a device by scanning a code

Remote access pairs a device in one of two ways, and in both the device makes its own key:

- **Pair device**, for an app that carries its own SSH client. The dashboard shows a QR code, the app
  scans it, and the app's own key is paired under the name the device gives for itself. Nothing is
  typed or copied.
- **SSH client**, for a separate SSH client. The operator pastes the client's public key with a name.

Simplex no longer generates a device's key pair. No route makes, returns or shows a device's private
key.

## Routes

All three are refused with `403` from a tunnelled connection, by the existing `/api/tunnel*` guard, so
a paired device cannot pair another.

- `POST /api/tunnel/pairing` takes no body and answers `201` with `TunnelPairingCodeDto`:
  `{ expiresAt, code }`. It answers `409` unless the tunnel is `connected`, because the code names the
  port the relay leased.
- `DELETE /api/tunnel/pairing` withdraws the outstanding code and answers `{ cancelled: true }`.
- `GET /api/tunnel` carries `pairing: { expiresAt }` while a code is outstanding. No `GET` returns the
  code or its token.
- `POST /api/tunnel/devices` requires `label` and `publicKey` and answers `400` without either.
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
- It is withdrawn when the tunnel disconnects or is turned off, and does not survive a restart.
- The token is never logged.

## Redeeming it

The device connects to `host:port`, checks the host key against `hostFingerprint`, and logs in by
public key with the user name `pair:<token>:<name>`, where `<name>` is what the device calls itself,
percent-encoded. In `EmbeddedSshServer`:

- A key that is not in `authorized_keys` is considered only when its user name carries the
  outstanding token (`pairing.accepts`). Anything else is a failed login and counts toward the
  per-connection and per-source limits, so a wrong guess does not spend the code.
- Once the signature verifies, `pairing.redeem` spends the code and `TunnelKeyStore.addDevice`
  authorizes the key under the device's name. The same login then continues as a paired device.
- A public-key signature covers the user name, so the token, the name and the key are proved
  together. Only the holder of the private key can spend a code on it.
- A key that is already paired logs in as usual, whatever its user name, and spends nothing.

`pairingLoginOf` reads the name: control characters become spaces, at most 64 characters are kept,
and a login that sends `pair:<token>` alone, or a name that cannot be decoded, is listed as
`unnamed device`. The name never decides whether a device pairs.

## Dashboard

"Pair a device" in `RemoteAccess.tsx` has two tabs.

- **Pair device** is the default. Once the tunnel is connected it asks for a code and shows the QR,
  a countdown and "Copy code" with nothing to fill in. A device that pairs appears in "Paired
  devices". A code that was used or has lapsed is replaced only by "Show a new code", and leaving
  the tab or the sheet withdraws the code.
- **SSH client** holds the device name and public key fields, the `ssh` command, and the connection
  details (host, port, username, host key fingerprint, local port forward).

## Desktop app

The desktop app starts the solver with `--remote-access-default-on`, a hidden `run` flag, so a phone
can be paired without a setting to turn on first.

- `TunnelServiceOptions.enabledByDefault` is what `[simplex.tunnel] enabled` means when the config
  leaves it out. An `enabled = false` already in the config keeps the tunnel off.
- `GET /api/tunnel` then carries `enabledByDefault: true`.
- With that field set and the tunnel on, `RemoteAccess.tsx` shows no switch, and its first card
  appears only for a tunnel problem. A tunnel the config turned off keeps its switch, which is the
  way to turn it back on.
- Under the CLI nothing changes: the tunnel is off unless `enabled = true`, and the switch shows.

## Constraints

- A paired key opens the whole dashboard, however it was paired.
- Whoever scans the code first is paired. The tab says so beside the code.
- A code is live for as long as the "Pair device" tab is open and connected, up to five minutes.
