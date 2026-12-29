# 2026-09-08 — The key exchange list is ours, not the client's

ssh2 offers diffie-hellman-group16/17/18-sha512 by default and negotiates by the client's
preference order, which makes the algorithm an unauthenticated peer's choice. Measured on this
machine: group14 2.2ms, group16 14.4ms, group18 107.2ms of synchronous server-side DH — on the
same event loop that prices and fills orders, and a peer can ask for another exchange without ever
attempting to log in. Rate-limiting alone is not enough: the failure counter only sees login
attempts, and the pace and the caps on connections that have not logged in bound how many
handshakes run, not what each one costs. Restricting the offer removes the lever instead of
policing it.

The rule that holds (`KEX_ALGORITHMS`, `COMPRESSION_ALGORITHMS` in `EmbeddedSshServer.ts`):

- The server offers `curve25519-sha256`, `curve25519-sha256@libssh.org` and `ecdh-sha2-nistp256`.
  A client that offers none of the three cannot connect.
- A second key exchange before login ends the connection.
- Compression is `none`, since ssh2 inflates on the same event loop.
- `TunnelService` offers the relay the same lists (`RELAY_ALGORITHMS`): there the far side chooses
  among what this side offers.
