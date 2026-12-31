# Updater metadata is signed with a release key

Simplex Desktop releases sign their updater metadata with an Ed25519 release key that Polytope
holds. Every build carries the trusted public keys and accepts an update only when the channel file
carries a signature from one of them. This gives unsigned Windows builds automatic updates: before,
they kept updates off because nothing authenticated the publisher of a download.

## Behaviour

- The release workflow writes `<channel file>.sig` beside every channel file (`latest.yml`,
  `latest-mac.yml`, `latest-linux.yml`, `latest-linux-arm64.yml`, or their `beta` forms) and
  publishes both. The release fails if the signing key is missing, is not the pair of a trusted
  public key, or a signature does not verify.
- The signed bytes are `simplex-desktop-update-metadata-v1`, the release tag and the channel file
  name, one per line, followed by the channel file. A signature therefore cannot be moved to
  another release or another channel.
- The channel file lists the SHA-512 of every installer, and `electron-updater` checks each
  download against it, so the signature also authenticates the installer.
- The app takes the newest release of its channel from GitHub's release list. When that release is
  not newer than the running app, the check reports no update and reads nothing else from it, so a
  release published before the release key raises no error.
- Otherwise the app fetches the channel file and its `.sig`. Without a valid signature the check
  fails with `<file> of <tag> is not signed by the Simplex release key`, nothing is downloaded, and
  the updater's state is `error`. The same happens when the channel file describes another version
  than its tag. A release without the channel file fails with `<tag> has no <file>`.
- On Windows the downloaded installer waits in a folder the user can write to until the operator
  installs it. The app reads the file again and compares it with the signed SHA-512 twice: when the
  operator asks for the install, before the solver is stopped, and just before it runs the file. A
  file that no longer matches, or that is missing or unreadable, is deleted and not run, the
  updater's state is `error`, and the next check downloads the update again. If the solver was
  already stopped, it is started again.
- Web installer packages are turned off (`disableWebInstaller`): a release ships one full
  installer.
- This applies on every platform, on top of the code-signing check of a signed macOS or Windows
  build.
- Every packaged Windows build now has automatic updates, with or without an Authenticode
  publisher. That includes unsigned validation builds, which accept only signed releases like any
  other build.
- Linux automatic updates stay off.

A Windows install from before this change does not have the keys and still has updates off. It
needs one manual install of a release that has them.

## What the signature covers

Someone who can write to the GitHub release but does not hold a signing key cannot make installed
apps accept a build that Polytope did not sign.

The signature does not say which release is the newest. The app still takes that from GitHub's
release list, so someone who can edit releases can:

- hide the newest release, so that installs are offered an older signed release or told they are up
  to date. They cannot move an install to an older version than it has;
- stop update checks. The app picks the highest release tag of its channel and does not fall back
  to another, so a public release with a higher tag and no signed metadata makes every check fail
  until that release is deleted.

The check before install narrows the time in which a program running as the same Windows user can
replace the downloaded installer, and does not close it:

- for an install for the current user, the moment between the last read and the installer starting
  remains;
- an install for all users is not covered. The installer starts without administrator rights and
  starts itself again from the same path once Windows grants them, so the file can be replaced
  while the installer is open, and the admin prompt of an unsigned installer names no publisher.
  This follows from the installer templates of electron-builder 26.15.3 and has not been observed
  on a Windows machine.

The keys do not protect a machine whose installed app has already been modified, and they do not
remove the SmartScreen warning on an unsigned installer.

## The keys

- The trusted public keys are the `publicKeys` list in `src/update-metadata-key.json`, each as
  base64 DER SubjectPublicKeyInfo. The app bundles the list and accepts a signature from any key on
  it.
- The list must hold a spare beside the key that signs releases: `sign` and `check-key` fail
  without one. The list holds one key today, so no release can be signed until a spare is added.
- The private key that signs releases is the `SIMPLEX_UPDATE_SIGNING_KEY` secret of the
  `simplex-desktop-release` environment, as base64 DER PKCS#8. It must be the pair of a key on the
  list.
- Only the `sign-metadata` job of the release workflow reads the secret on a release. It runs after
  the `assemble` job, which has no secrets, has assembled and checked the release assets. It
  receives only the channel files, installs no dependencies, and pins its actions to commits. The
  publishing job then checks the signatures against the channel files it publishes.
- `sign-metadata` does not see the installers, so nothing after `assemble` would notice an
  installer and its SHA-512 being replaced together there. `assemble` therefore pins its actions to
  commits and its dependencies by the frozen lockfile. The native build jobs before it are trusted
  as they are.
- A credentialed manual dispatch runs `check-update-signing-key`, which fails when the secret is not
  the pair of a trusted key. It signs no release.

`node scripts/update-metadata-signature.mjs generate <file>` prints a new public key and writes the
signing key to `<file>`. The same script signs with `sign <directory> <tag>`, checks signatures with
`verify <directory> <tag>`, and checks the signing key with `check-key`.

### Replacing a key

An installed app trusts the keys it was built with and no others, so a release reaches it only when
that release is signed with one of those keys.

A spare key on the list, with its private half kept offline, is what makes a lost or stolen signing
key replaceable. It helps only the installs that were built with it, so it belongs in the first
release that ships:

1. Put the spare's private half in the secret.
2. On the list, replace the lost or stolen key with a newly generated spare.
3. Release. Every install accepts that release, because the old spare signed it, and stops trusting
   the removed key once it has installed it.

An install keeps trusting a stolen key until it has installed such a release.

The app looks only at the newest release of its channel. An install that never installed a release
signed with the old spare therefore loses its updates at the following replacement: the newest
release is then signed with a key it does not know, and it has to be reinstalled by hand. The same
holds for every install when the only key on a list is lost.
