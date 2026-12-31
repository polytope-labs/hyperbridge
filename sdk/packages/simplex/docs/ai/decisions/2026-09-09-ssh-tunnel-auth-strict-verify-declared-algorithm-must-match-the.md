# 2026-09-09 — SSH tunnel auth: strict verify + declared-algorithm must match the key

Decided: in the embedded SSH server, reject a login unless `key.verify(...) === true` (strict) AND the
parsed key type equals the client-declared signature algorithm (`ctx.key.algo`). This fixes an auth bypass
(see ChangeLog 2026-09-09).

Why the strict `!== true` and not just fixing the confusion vector: ssh2 documents `verify()` as returning
`false` OR an `Error` on failure, and its own examples use `!== true`. Treating only the confusion case
would leave any other Error-returning failure (future ssh2 versions, other digest edge cases) as a bypass.
The strict check is the load-bearing fix; it alone closes the demonstrated exploit.

Why also the key-type/algorithm match, given the strict check already covers it: defence in depth and a
clear rejection reason, and it stops the confused request before `verify()` is even attempted. It is safe
for every key a device may use: an honest ed25519 or ECDSA client's `ctx.key.algo` equals its parsed
`key.type`. ssh2 normalises rsa-sha2-256 and rsa-sha2-512 to `ssh-rsa`, which is the name the confused
request carries.

Rejected: pinning device keys to ed25519 only. It would also close the specific exploit, but it would
lock out a device paired with an ECDSA key, which is the kind a phone's secure hardware makes — a
functional regression for a weaker reason than the two checks above. Device keys are ed25519 or ECDSA
(`deviceKeyRefusal`, applied when a key is pasted and at every login). RSA and DSA keys are refused
whatever their length, so there is no key length or signature digest left to police.
