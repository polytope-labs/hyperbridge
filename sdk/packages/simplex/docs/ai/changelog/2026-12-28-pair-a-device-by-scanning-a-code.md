# 2026-12-28 — Pair a device by scanning a code

Remote access gains a third way to pair, for an app that carries its own SSH client. The dashboard
shows a QR code, the app scans it, and the app's own key is paired. No key is typed, copied or shown,
and the private half never leaves the device. Pasting a public key stays the default.

## Routes

Both are refused with `403` from a tunnelled connection, by the existing `/api/tunnel*` guard, so a
paired device cannot pair another.

- `POST /api/tunnel/pairing` with `{ label }` answers `201` with `TunnelPairingCodeDto`:
  `{ label, expiresAt, code }`. It answers `409` unless the tunnel is `connected`, because the code
  names the port the relay leased.
- `DELETE /api/tunnel/pairing` withdraws the outstanding code and answers `{ cancelled: true }`.
- `GET /api/tunnel` carries `pairing: { label, expiresAt }` while a code is outstanding. No `GET`
  returns the code or its token.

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
public key with the user name `pair:<token>`. In `EmbeddedSshServer`:

- A key that is not in `authorized_keys` is considered only when its user name carries the
  outstanding token (`pairing.accepts`). Anything else is a failed login and counts toward the
  per-connection and per-source limits, so a wrong guess does not spend the code.
- Once the signature verifies, `pairing.redeem` spends the code and `TunnelKeyStore.addDevice`
  authorizes the key under the code's label. The same login then continues as a paired device.
- A public-key signature covers the user name, so the token and the key are proved together. Only
  the holder of the private key can spend a code on it.
- A key that is already paired logs in as usual, whatever its user name, and spends nothing.

## Dashboard

"Pair a device" in `RemoteAccess.tsx` has a "Scan a code" option beside "Paste a public key" and
"Generate a key pair". It is available once the tunnel is connected. The card shows the QR code, a
countdown and "Copy code", turns to "Paired" when a device with the code's label appears, and to
"No longer valid" when the code expires or is replaced. Cancel withdraws the code.

## Constraints

- A scanned key opens the whole dashboard, as any paired key does.
- Whoever scans the code first is paired. The card says to show it only to the device being paired.
