# 2026-09-07 — Device keys live in a plain `authorized_keys`

One OpenSSH line per device with the label URL-encoded in the comment (`simplex-device:<label>:<ms>`),
so an operator can read or edit the file with tools they already know, and a hand-added line still
works (its comment becomes the label) when its key is of a kind a device may use
(`deviceKeyRefusal`). A line with any other key is listed and cannot log in. Simplex never makes or
holds a device's private half: the device makes its own key, and only the public half is paired.
