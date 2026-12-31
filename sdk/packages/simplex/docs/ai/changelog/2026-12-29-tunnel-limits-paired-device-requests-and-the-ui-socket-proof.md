# 2026-12-29 — Tunnel limits, paired-device requests and the UI socket proof

Pairing is in `2026-12-28-pair-a-device-by-scanning-a-code.md`. This note covers the rest of remote
access, the dashboard API and the UI socket.

## Limits on tunnel connections

`EmbeddedSshServer.inject` decides whether a stream the relay hands over is read. A stream it turns
away is destroyed unread: no key exchange is done for it.

| Limit | Value | `EmbeddedSshServerOptions` |
| --- | --- | --- |
| Streams read, all sources | a burst of 120, then 10 a second | `streamBurst`, `streamsPerSecond` |
| Streams read, one source | a burst of 60, then 1 a second | `streamBurstPerSource`, `streamsPerSecondPerSource` |
| Open at once, logged in or not | 24 in all, 3 from one source | `maxStreams`, `maxStreamsPerSource` |
| Time to send the SSH identification line | 5 seconds | `identTimeoutMs` |
| Time to log in | 30 seconds | `authTimeoutMs` |
| Failed logins on one connection | 3 | `maxAuthFailures` |
| Failed logins from one source | 10 in ten minutes | `maxFailuresPerSource`, `sourceWindowMs` |

- A source is an IPv4 address, or the first 64 bits of an IPv6 address (`sourceOf`).
- A connection past an "open at once" cap is read, and one that has not logged in is closed for it. At
  the per-source cap that is the source's own oldest. At the cap for all sources it is the oldest from
  whichever source has the most waiting. A session is never closed for another connection: with
  nothing else to close, the new one is taken past the cap, and gives way to the next. Counted in one
  warn line a minute at most,
  `Too many tunnel connections are open; dropping ones that have not logged in for newer ones`.
- **The relay's caps come first, so these have to stay below them.** simplex-tunnel holds 32
  connections on one operator's port and 4 from one source (`--max-connections-per-port`,
  `--max-connections-per-source`), logged in or not. It refuses the newest past either, and Simplex
  never hears of it, so with caps as high as the relay's, strangers who fill the port keep every
  device out. Strangers who reconnect from many sources as fast as they are closed can still take the
  places left free; only the relay can limit that.
- The last 32 sources that logged in are remembered for 24 hours, in memory (`maxTrustedSources`,
  `trustedSourceMs`). The pace for all sources together does not apply to them, and none of their
  connections is closed for a stranger's. The per-source limits still apply.
- **The relay has to report each device's own address.** simplex-tunnel puts the peer it accepted in
  `forwarded-tcpip`, or behind a proxy the source in the PROXY header, when `proxy_protocol_from`
  trusts that proxy. A relay that reports a proxy's address makes every device one source.
- A source at its failed-login limit is still read: each of its connections gets one attempt and
  10 seconds (`strictAuthTimeoutMs`). A login that succeeds clears its count.
- A second key exchange before login ends the connection.
- With no device paired, no pairing code out and no device revoked in the last ten minutes, every
  stream is dropped unread (`TunnelService.reachable`). For those ten minutes
  (`REVOKED_DEVICE_ANSWER_MS`) a revoked device's login is read and refused. `reachable` is asked
  before the pace, so a stream dropped this way takes no turn from either pace and its source is not
  remembered: both bursts are whole when the first device scans a code. Each is written at debug,
  `Dropped a tunnel stream unread`.
- Streams dropped for the pace are counted in one warn line a minute at most,
  `Dropping tunnel streams unread`. Refused logins are written at warn at most 20 times a minute
  from all sources together; the rest go to debug and are counted as `heldBack` on
  `Too many refused tunnel logins to say each at warn; the rest are at debug`.

## Device keys and the tunnel switch

- A device key is `ssh-ed25519`, `ecdsa-sha2-nistp256`, `ecdsa-sha2-nistp384` or
  `ecdsa-sha2-nistp521` (`deviceKeyRefusal` in `services/tunnel/keys.ts`). RSA and DSA keys are
  refused whatever their length. The rule holds for a pasted key and at every login, so a line in
  `authorized_keys` with another kind of key, such as an RSA key that was paired before, is listed
  and cannot log in. `TunnelDeviceDto.canConnect` is `false` for it, and the dashboard says to revoke
  it. Each time such a device retries, it counts as a failed login from its source.
- `TunnelKeyStore.devices` keeps the parsed list and reads `authorized_keys` again when the file's
  inode, size or modification time changes, so a hand edit applies to the next login.
- `[simplex.tunnel] enabled` is `true` or `false`. `validateConfig` refuses anything else, such as
  a quoted `"true"`: `simplex.tunnel.enabled must be true or false; got the string "true"`.
- `simplex.tunnel` is a table. `validateConfig` refuses anything else there, such as `tunnel = false`
  under `[simplex]`, which would be read as a table with nothing set:
  `simplex.tunnel must be a table, written as [simplex.tunnel] with enabled = true or false under it; got boolean`.
- A relay host key seen on first contact is pinned in `tunnel/known_relay` only by the handshake that
  showed it, once that handshake is up (`pinOnReady`). `TunnelService.connect` forgets a key seen by
  a handshake that failed, so it is never pinned under the relay that connects next.
  `relayFingerprint` in the status is the key the current connection's relay showed, and with no
  connection the pin held for the configured relay.

## Requests from a paired device

- A tunnelled connection carries its device, `{ fingerprint, label }`, beside its provenance
  (`markDevice`, `deviceOf` in `services/server/http-util.ts`).
- Each request from one that is not a `GET` or `HEAD` is logged at info as it ends, refused or not,
  whatever the log level is:
  `Change requested from a paired device` with `device`, `method`, `path` and `status`. Bodies and
  headers are not logged.
- `PUT /api/log-level` writes `Log level changed from the UI` at warn, with `level` and the `device`
  when one asked, before the new level is applied and whatever the level is.
- Both lines are written with `getAuditLogger("ui")` (`LoggerContext.audit` in `services/Logger.ts`),
  which writes to the same sinks as every other line, the console and the Logs page, and is not
  filtered by the level. A paired device can still change the level. The other lines that name a
  device follow it.

## Dashboard API

- **Cross-site rule.** A request to a path under `/api/` whose `Sec-Fetch-Site` header is neither
  `same-origin` nor `none` is answered `403` `Cross-site requests are not allowed`. Requests
  without the header, static paths, `/health` and socket connections are not checked.
- **`requestId` on `POST /api/limit-orders`.** Optional: 8 to 64 characters, each a letter, a digit,
  `_` or `-`. A repeat with the same id and the same order fields gets the first answer and stores
  nothing, while the first is being handled and for ten minutes after it is answered. Every check
  that can refuse a create runs before the order is stored, and a create that stored nothing is not
  remembered, so a corrected request can reuse the id. They are held in memory only, with no cap on
  their number: dropping one early would let its repeat store a second order. Lapsed ones are swept
  on the next create that carries an id.
- **A create stored but not posted** answers `202` with `{ order, result }`, where `result` is
  `failed` with the error. Reconciliation posts the order.
- **One read at a time.** `GET /api/balances?refresh=1` (`BalanceProvider.refresh`) and the trigger
  check behind `GET /api/rebalancing` (`RebalancingService.checkRebalanceTriggers`) each run one at
  a time. Callers that arrive during a run share a single run queued behind it.

## UI socket proof

A socket path or pipe name says where a solver listens, not which process answers there.

- A solver started with `--ui-socket` writes 32 random bytes, as 64 hex characters, to
  `ui-socket.key` in its data directory (`--data-dir`, or `.simplex-data`) before it binds: mode
  `0600`, renamed into place. A start that cannot write the file fails. The file is removed with
  the socket on stop.
- `GET /health?nonce=<nonce>` on the socket, with a nonce of 16 to 128 characters from
  `A-Z a-z 0-9 _ -`, adds `proof`: the hex HMAC-SHA256 of `simplex-ui-socket-proof:` followed by the
  nonce, keyed with those bytes. A TCP or tunnelled request gets no `proof`.
- The desktop shell sends a fresh nonce with every probe and attaches only to an endpoint whose
  proof matches the file. An answer with no `proof` is accepted only on a socket file the current
  user owns, and never on a Windows pipe. Any other endpoint that answers counts as occupied, and the
  shell starts no solver over it.
- The window's `/health` and `/api/*` requests are sent only while the latest probe stands as proof
  of the endpoint. One that stalls, fails or has not run yet proves nothing. Probes overlap, and the
  latest is the one sent last: a probe that ends after a later one has given its verdict changes
  nothing.
- The shell probes every 3 seconds and waits 2.5 for the answer (`POLL_PROOF_TIMEOUT_MS`), because a
  solver busy filling can take over a second to give one. A `GET` or `HEAD` that finds the endpoint
  unproven waits for a new probe, which is given 5 seconds and is shared by the reads that arrive
  while it is out. The read is rejected only if that probe fails. A read that finds the endpoint
  proven is sent on the last probe's proof.
- A request that is not a `GET` or `HEAD` is sent only after a new probe of its own
  (`SolverSupervisor.proveNow`). When that probe gets no answer in 5 seconds the request is not sent,
  and is answered `503` with `The solver is busy and did not answer in time. Nothing was changed. Try
  again.`
- The probe and the request are separate connections, so a listener that takes the address between
  the two is not caught. Node cannot set a security descriptor on a named pipe, so on Windows the
  pipe keeps the system's default access rules.
