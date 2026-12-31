# 2026-09-07 — A device makes its own key; Simplex generates none

A device key made in Simplex would have to be shown on the desktop screen for the device to import,
which would put a money key on a screen and a clipboard. So the device makes the key and only the
public half reaches Simplex: an app that carries its own SSH client pairs by scanning a code and
logging in with its key, and the operator pastes the `.pub` line of a separate SSH client. The
private half never exists anywhere but the device, and no route makes or returns one. Pasted keys
are normalised to `<type> <base64>` (comment dropped; private keys, duplicates and key kinds a
device may not use refused) so the `authorized_keys` line format stays uniform.
