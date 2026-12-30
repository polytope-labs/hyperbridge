# Updater metadata is signed with a release key

Simplex Desktop releases can sign their updater metadata with an Ed25519 release key that Polytope
holds. An installer built with the key's public half accepts an update only when the channel file
carries that signature. This gives unsigned Windows builds automatic updates: before, they kept
updates off because nothing authenticated the publisher of a download.

## Behaviour

- The release job writes `<channel file>.sig` beside every channel file (`latest.yml`,
  `latest-mac.yml`, `latest-linux.yml`, `latest-linux-arm64.yml`, or their `beta` forms) and
  publishes both. The release fails if a signature is missing or does not verify.
- The signed bytes are `simplex-desktop-update-metadata-v1`, the release tag and the channel file
  name, one per line, followed by the channel file. A signature therefore cannot be moved to
  another release or another channel.
- The channel file lists the SHA-512 of every installer, and `electron-updater` checks each
  download against it, so the signature also authenticates the installer.
- A build with an embedded key fetches the `.sig` with the channel file on every check. Without a
  valid signature the check fails with `<file> of <tag> is not signed by the Simplex release key`,
  nothing is downloaded, and the updater's state is `error`.
- This applies on every platform. A signed macOS or Windows build with the key requires the
  metadata signature as well as its code-signing check.
- Windows updates are enabled when the installed build names an Authenticode publisher or embeds a
  valid release key. With neither, they stay off, as before.
- Linux automatic updates stay off.

An unsigned Windows install from before this change has no key, so it still does not update. It
needs one manual install of a release built with the key.

Someone who can write to the GitHub release but does not hold the signing key can no longer make
installed apps accept a build. The key does not protect a machine whose installed app has already
been modified, and it does not remove the SmartScreen warning on an unsigned installer.

## Configuration

Both values belong to the `simplex-desktop-release` environment:

- `SIMPLEX_UPDATE_PUBLIC_KEY`, a variable: the public key as base64 DER SubjectPublicKeyInfo. The
  build writes it to `simplexUpdatePublicKey` in the packaged `package.json`.
- `SIMPLEX_UPDATE_SIGNING_KEY`, a secret: the private key as base64 DER PKCS#8. Only the release job
  reads it, and it refuses to sign unless the key is the pair of the public key.

With the variable unset, nothing is signed and no build requires a signature.

`node scripts/update-metadata-signature.mjs generate <file>` prints a new public key and writes the
signing key to `<file>`. The same script signs with `sign <directory> <tag>` and checks with
`verify <directory> <tag>`.

Installed apps trust only the key they were built with. Replacing the key therefore stops every
existing install from updating until it is reinstalled by hand, so keep the signing key backed up.
