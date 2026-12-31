# Remote access: from `enabled = true` to a phone loading the dashboard

Read from the source and exercised by `src/tests/tunnel.test.ts` and
`src/tests/tunnel-limits.test.ts`.

1. `bin/simplex.ts` `createTunnel` builds `TunnelService` after the filler boots (data dir, the
   `[simplex.tunnel]` block, a lazy `uiTarget` that resolves the UI's bound port, and `deliver`,
   which hands a tunnelled connection to `UiServer.accept()`). `startTunnel` calls `start()` once
   the UI has bound; it is a no-op unless `enabled`. `enabled` is the config's value, which
   `validateConfig` requires to be `true` or `false`, or `enabledByDefault` when the config leaves
   it out: the desktop app sets that with `--remote-access-default-on`. The setup wizard path never
   reaches this until save-and-start, so init mode is never tunneled.
2. `TunnelService.connect` parses the relay address (default port 443) and opens an `ssh2` client
   with the operator key from `tunnel/operator_key` (created on first use) and keepalives every
   15s. It offers the relay three key exchanges (`curve25519-sha256`,
   `curve25519-sha256@libssh.org`, `ecdh-sha2-nistp256`) and no compression (`RELAY_ALGORITHMS`).
   Its `hostVerifier` compares the relay key's SHA256 fingerprint with `relayHostKey`, else the
   built-in pin for the hosted relay, else the `tunnel/known_relay` pin. A relay with no pin is
   pinned in `tunnel/known_relay` once the handshake succeeds (`pinOnReady`).
3. On `ready` it calls `forwardIn("0.0.0.0", 0)`; the relay answers with the leased port, which
   becomes `status().port`. The bind address is always `0.0.0.0` because `ssh2` matches incoming
   `forwarded-tcpip` channels on the exact `bindAddr:port` it asked for, and the relay echoes it.
4. Each `tcp connection` event is a device. The handler rejects it unless it arrives on the current
   relay connection while remote access is on, with an originator that is an IP address without a
   zone. Otherwise `accept()` yields a duplex channel for `EmbeddedSshServer.inject`, which
   destroys it unread when, asked in this order:
   - `TunnelService.reachable()` is false: no device is paired, no pairing code is out, and no
     device was revoked in the last ten minutes. A stream dropped for this takes no turn from the
     pace;
   - streams arrive faster than the pace: a burst of 120 then 10 a second in all, a burst of 60
     then 1 a second from one source (an IPv4 address, or the first 64 bits of an IPv6 address).

   When 24 connections, or 3 from that source, are open, logged in or not, one that has not logged in
   is closed for the new one (`makeRoom`). Both are below what the relay allows, 32 and 4 by default,
   because a connection past the relay's limits is refused there and never becomes an event here. A
   source a device logged in from in the last 24 hours skips the pace for all sources together, and
   none of its connections is closed for a stranger's.

   A stream that is read is wrapped in a `TunnelStream` and handed to `Server.injectSocket`. The
   wrapper carries `remoteAddress`/`remotePort` from the relay's originator fields, and this side
   can close it without waiting for the far side. No local port is ever opened.
5. `EmbeddedSshServer` offers the same three key exchanges and no compression. A connection has 5s
   to send its identification line and 30s to log in, and a second key exchange before login ends
   it. `authentication` in `onConnection`:
   - accepts only `publickey`, with a key a device may use (`deviceKeyRefusal`: ed25519, or ECDSA
     over nistp256, nistp384 or nistp521; never RSA or DSA);
   - looks the fingerprint up in `authorized_keys` on every attempt (so revocation is immediate)
     and verifies the signature;
   - ends the connection after three failures. A source with ten failures in ten minutes is still
     read: each of its connections gets one attempt and 10s, and a login that succeeds clears the
     count;
   - considers a key that is not in `authorized_keys` only when its user name is `pair:<token>` or
     `pair:<token>:<name>` and `PairingCodes.accepts` the token. Once its signature verifies,
     `TunnelKeyStore.addDevice` authorizes the key, then `redeem` spends the code. The name is the one
     the device gave (`pairingLoginOf`: percent-decoded, one line, at most 64 characters, `unnamed
     device` when there is none; numbered when a paired device already has it), and the same
     login continues. A key that is already paired and presents the code withdraws it.

   After `ready`, `session`, `openssh.streamlocal` and global requests are rejected. A `tcpip`
   request is accepted only from a key that is still authorized, and only when its destination is
   the UI port on the UI host (or any loopback name when the UI is on loopback). The channel is
   stamped `tunnel` and with its device (`markProvenance`, `markDevice` in
   `src/services/server/http-util.ts`) and handed to `UiServer.accept()` inside the process.
6. A browser on the device sends `Host: localhost:8686`, which passes the UI server's Host check.
   The request then meets the rules in step 6 of
   `ui-server-choosing-a-listen-mode-and-how-a-request-reaches-a.md`: as a `tunnel` connection it
   cannot change remote access, and each change it asks for is logged against its device.
7. On `close` the client is dropped and `scheduleReconnect` retries with exponential backoff (1s
   doubling, capped at 60s), state `reconnecting`, until `stop()` or `configure({enabled:false})`.
   Those two, and a change of relay, go through `disconnect()`: it destroys the relay connection
   without waiting for the relay to close it, and `EmbeddedSshServer.disconnectAll()` closes every
   device session that arrived on it.
8. `UiServer` serves the routes under `/api/tunnel`; a tunnelled connection can read them and
   change nothing.
   - `GET /api/tunnel` returns `status()`, with `readOnly: true` through the tunnel. It carries a
     `connection` block (host, port, username, host-key fingerprint, local forward) built by
     `TunnelService.connection()`, which the dashboard renders under its "SSH client" tab.
   - `PUT /api/tunnel` validates, rewrites `config.simplex.tunnel`, persists the file, then
     `configure()`s the live service.
   - `POST /api/tunnel/devices` takes a `label` and the device's own `publicKey`, which it
     normalises and authorizes (`normalizePublicKey` → `TunnelKeyStore.addDevice`). A device's key
     pair is never made here, so no route returns a private key.
   - `POST /api/tunnel/devices/revoke` deletes the line, closes that device's sessions and starts
     the ten minutes of step 4, so its next login is refused and not dropped unread.
   - `POST /api/tunnel/pairing` calls `TunnelService.offerPairing`, which issues a one-time code
     (`PairingCodes`: in memory, five minutes, one outstanding) and returns the QR text from
     `encodePairingCode`. `DELETE` withdraws the one its `expiresAt` names, as do the tunnel dropping and a paired device
     presenting it. `status().pairing` carries its expiry, never the token.

   `RemoteAccess.tsx` polls the status every 3s while the sheet is open, and every second while the
   tunnel is connecting or a pairing code is out. Its "Pair device" tab asks for a code when it
   opens, renders it as a QR code with `qrcode`, and withdraws it when the tab goes or the page is
   hidden or closed.
