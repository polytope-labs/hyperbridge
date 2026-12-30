# Updater metadata is signed with a release key

Simplex Desktop releases sign their updater metadata with an Ed25519 release key that Polytope
holds. Every build carries the public half and accepts an update only when the channel file carries
that signature. This gives unsigned Windows builds automatic updates: before, they kept updates off
because nothing authenticated the publisher of a download.

## Behaviour

- The release job writes `<channel file>.sig` beside every channel file (`latest.yml`,
  `latest-mac.yml`, `latest-linux.yml`, `latest-linux-arm64.yml`, or their `beta` forms) and
  publishes both. The release fails if the signing key is missing, is not the pair of the public
  key, or a signature does not verify.
- The signed bytes are `simplex-desktop-update-metadata-v1`, the release tag and the channel file
  name, one per line, followed by the channel file. A signature therefore cannot be moved to
  another release or another channel.
- The channel file lists the SHA-512 of every installer, and `electron-updater` checks each
  download against it, so the signature also authenticates the installer.
- The app fetches the `.sig` with the channel file on every check. Without a valid signature the
  check fails with `<file> of <tag> is not signed by the Simplex release key`, nothing is
  downloaded, and the updater's state is `error`.
- This applies on every platform, on top of the code-signing check of a signed macOS or Windows
  build.
- Every packaged Windows build now has automatic updates, with or without an Authenticode
  publisher. That includes unsigned validation builds, which accept only signed releases like any
  other build.
- Linux automatic updates stay off.

A Windows install from before this change does not have the key and still has updates off. It needs
one manual install of a release that has it.

## What the signature covers

Someone who can write to the GitHub release but does not hold the signing key cannot make installed
apps accept a build that Polytope did not sign.

The signature does not say which release is the newest. The app still takes that from GitHub's
release list, so someone who can edit releases can hide the newest one, and installs are then
offered an older signed release or told they are up to date. They cannot move an install to an
older version than it has.

The key does not protect a machine whose installed app has already been modified, and it does not
remove the SmartScreen warning on an unsigned installer.

## The key

- The public key is `publicKey` in `src/update-metadata-key.json`, as base64 DER
  SubjectPublicKeyInfo. The app bundles it and the release job checks the signing key against it.
- The private key is the `SIMPLEX_UPDATE_SIGNING_KEY` secret of the `simplex-desktop-release`
  environment, as base64 DER PKCS#8. Only the release job reads it.

`node scripts/update-metadata-signature.mjs generate <file>` prints a new public key and writes the
signing key to `<file>`. The same script signs with `sign <directory> <tag>` and checks with
`verify <directory> <tag>`.

Installed apps trust only the key they were built with. Changing the key therefore stops every
existing install from updating until it is reinstalled by hand, so keep the signing key backed up.
