# Simplex Desktop

Private Electron shell for the existing `@hyperbridge/simplex` UI and solver. It does not build a
second renderer: Chromium loads `simplex://local/`, whose protocol handler streams requests to the
solver's Unix socket or Windows named pipe.

The released product name is **Simplex** and its permanent application/bundle identifier is
`network.hyperbridge.simplex`. The desktop package deliberately tracks the exact
`@hyperbridge/simplex` version; `pnpm check:versions` and the build fail if they diverge.

## Run from this package

These commands are intentionally package-local. Open a terminal in the directory containing this
README and `package.json`; its parent directory name is not part of the usage contract. pnpm
discovers the workspace above it and resolves the other packages by name.

Use Node 24 to install and build the workspace:

```sh
pnpm install
pnpm --filter @hyperbridge/sdk build
pnpm --filter @hyperbridge/simplex build
pnpm stage:node
pnpm dev
```

The two filtered builds prepare this package's workspace dependencies. The remaining commands are
the desktop package's own scripts. After the first build, normal development launches only need:

```sh
pnpm dev
```

Run `pnpm stage:node` again only when the pinned runtime or the host target changes.

## First run and configuration

On configured, signed macOS builds, first launch offers **Create passkey** through Apple’s native
credential sheet inside the Simplex flow. Windows opens a temporary system-browser page for
Windows Hello. Save the recovery code and confirm it before completing the setup wizard.
**Use a password instead** remains available; Linux uses passwords (at least 12 characters).
The wizard writes an encrypted `filler-config.toml` under Electron's `app.getPath("userData")`.
Every fresh Electron launch locks the dashboard until authentication succeeds. Closing and reopening
the existing window does not log out.

Existing password profiles can select **Create a passkey for future logins** while signing in.
The password remains available as a fallback, and enrollment preserves the config key and recovery code.
If that passkey is declined or fails, the password unlock still completes with a warning.
Passkey profiles offer **Unlock with passkey** on subsequent launches.

**Recover access** (or **Forgot password?** on the password screen) accepts the saved recovery code.
Replace the passkey or choose a new password,
then save and acknowledge the replacement recovery code. Changes take effect on acknowledgement;
recovery preserves the config and does not restart an already protected solver. Authorization expires
after ten minutes. Cancelling before confirmation preserves existing credentials. A password reset
removes the current passkey; replacing a passkey preserves an existing password fallback.
Without a working sign-in or recovery method, the app does not delete or reset the profile: remove the
user-data directory by hand to start again.
Old metadata backups and their corresponding password/recovery code may still decrypt the config;
a restored older backup also still accepts the passkey it recorded, so replacement does not revoke it.

Passkeys require secure OS storage. Mac native passkeys also require Apple signing, a provisioning
profile, and the configured associated domain; Windows requires browser platform WebAuthn support.
Storage availability checks return unavailable after five seconds, so a stalled OS check does not
indefinitely hide password login. Password-protected configuration remains encrypted; OS-backed
passkeys and background resume require a completed availability check. The locked login screen
refreshes unavailable storage every two seconds, pausing during authentication, so a slow successful
check can restore passkey access without restarting the app.
If the device prompt is unavailable or cancelled, retry or choose another sign-in method. A request expires
after two minutes and can also be cancelled from Simplex. Linux passkey integration is not
implemented.

Desktop reads and writes only its profile's config, never a working-directory config or
`$SIMPLEX_HOME/config.toml`. To migrate either legacy external location, stop the old solver and
place the config at `<userData>/filler-config.toml` before first credential setup. External copies and
old backups remain plaintext and must be secured separately. The CLI keeps its existing discovery.

Existing plaintext profile configs are encrypted in place after credential setup. If the previous
unencrypted solver is still running, the screen requires consent to stop it gracefully and restart
with encryption. Migration waits for shutdown and includes its final config writes. No plaintext
backup or temporary file is created. Config and security metadata writes are atomic and mode `0600`
on Unix. Back up **both** `filler-config.toml` and `desktop-vault.json` and retain the password or
recovery code. Refresh the metadata backup after recovery. Replaced credentials cannot unlock the
current profile, but may still unlock older backups containing their old key wrappers.

For a disposable profile, pass an explicit Chromium user-data directory:

```sh
pnpm dev -- --user-data-dir=/absolute/path/to/a/disposable-profile
```

This flag is optional. Omit it to use the normal desktop profile and onboarding flow.

## Process lifecycle

On launch, Electron uses the OS-protected restart key to attach to or start the protected solver
while the dashboard remains locked. If secure OS storage is unavailable, it waits for authentication.
The solver address is derived from Electron's user-data directory. If no recognized Simplex process
answers `/health`, it launches the existing Simplex binary with the staged runtime.
It refuses to replace a live, unrecognized listener.

Closing the window hides it to the system tray and intentionally leaves the solver running so UI
lifecycle cannot interrupt in-flight fills. A later desktop launch attaches to that same solver
instead of spawning another, and a second concurrent launch focuses the first window.

The tray and application menus deliberately provide two separate exit commands:

- **Quit Simplex (solver keeps filling)** closes only Electron;
- **Stop solver and quit** requests a graceful solver stop before closing Electron.

The app polls the private socket every three seconds. Its tray icon, native menu, tooltip, and window
title distinguish setup, running, paused, stopping, stopped, and unreachable states. It requires two
consecutive failed probes before declaring a running solver unreachable. Interrupted responses fail
within a bounded deadline so later polls continue. Unexpected disappearance raises an operating-system
notification, including Windows named-pipe removal. Accepted desktop dashboard and native-menu stop
requests, and an observed stopping state, suppress that notification. Restart is operator-controlled and remains
disabled while graceful shutdown drains in-flight work, so the shell cannot start a second filler on
the same signer.

If the dashboard renderer crashes, Electron reloads it once without restarting the solver. Another
renderer crash in that window offers **Reload dashboard** or **Later**. **Show Simplex** also retries
a crashed dashboard. Recovery is disabled while quitting or installing an update.

While the solver is actively filling and Electron remains open, its `powerSaveBlocker` prevents app
suspension. The native menu says whether sleep prevention is on. Pausing or stopping the solver
releases it. This protects an active session from ordinary system sleep, but it cannot survive logout
or guarantee 24/7 laptop uptime. Explicitly quitting Electron releases this protection even though
app-only quit leaves the detached solver running.

## Tray and operating-system integration

The installed application icon is the FX mark on a dark rounded tile, the mark the PWA's
`mobile-logo.svg` carries. The checked-in platform set is `resources/icon.icns` for macOS,
`resources/icon.ico` for Windows, and the standard Linux PNG sizes under `resources/icons/`;
`resources/tray/app.png` is the 512px picture for the macOS Dock and for development windows. The
macOS pictures keep the margin macOS icons have around the tile; the others fill the canvas, and
sizes of 32px and under draw the mark larger.
The stateful tray glyphs add a status marker to that icon: Windows and Linux get the tile with a
coloured badge in its corner, and the macOS `Template` images are the mark with the state's shape
under it.
They appear in the macOS menu bar, the Windows notification area, and Linux's
StatusNotifierItem/Gtk status-icon implementation. GNOME normally requires an AppIndicator
extension. Because Linux click activation is inconsistent, every command—including Show, Pause,
Stop, Restart, and both quit choices—is available from the context menu.

**Launch Simplex at login** is opt-in and available only in an installed build. It registers the app,
which starts or attaches to a protected solver in the background when its OS-protected restart key
is available. The dashboard still asks for the passkey or password. On a system without secure OS
key storage, filling waits for an interactive unlock after a reboot or update. macOS and Windows use
Electron's login-item API; Linux uses the equivalent per-user XDG autostart entry. Development runs
do not register the Electron development binary.

Native menus also provide About, Open Data Directory, Open Current Log, the update check and install, and a
stable/beta channel selector while preserving the platform Edit and Window roles and their keyboard
shortcuts. Update controls are available only in an installed build; development launches never
contact the release feed.

Solver activity remains in NDJSON launch logs under `<userData>/logs`; five launches are retained,
and **Open Current Log** opens the newest one. Scrubbed desktop errors and solver fatal errors are
written separately under `<userData>/diagnostics`, accessible through **Open Data Directory**.
Each source retains five files of up to 1 MiB. Local diagnostics work without a Sentry DSN and with
`SIMPLEX_ERROR_REPORTING=off`. Builds with a DSN may also send scrubbed error events as described in
[Sentry error reporting](../../../docs/ai/changelog/2026-10-14-simplex-sentry-error-reporting.md).
No native memory dumps are collected.

**Reset Configuration…**, in the tray and application menus, returns Simplex to its first launch.
It asks for confirmation, stops the solver and waits for it to exit, turns off launch at login, and
relaunches. The relaunched app deletes every file in the user-data directory but its
`simplex-profile` file before it opens it:
`filler-config.toml` with the solver wallet's key, `desktop-vault.json`, the databases, paired
devices, logs and the update channel. The reset needs an unlocked session, like **Stop solver**, and
is unavailable while an update is stopping the solver or installing. Afterwards the funds in the
solver wallet can be reached only with a backup of its key.

The databases hold the bid records. A bid's deposit on Hyperbridge is reclaimed by retracting the
bid, and the solver retracts from those records. The confirmation says how many bids still hold a
deposit, or that it could not check because the solver is not running. After you confirm, Simplex
pauses the solver and counts again, and asks once more if the count rose or can no longer be read. Reset once that count is
zero and no BRIDGE top-up is in progress, unless those deposits are to be given up.

The reset removes only the user-data directory, and the confirmation names it. It runs only in a
directory Simplex set up for itself: the app's default one, or one that was empty when
`--user-data-dir` first pointed at it. Simplex marks such a directory with an empty
`simplex-profile` file. It refuses the home directory and any directory above it. Three things
outside that directory stay: a passkey created for the old profile, which can be removed in the system's
password manager; the update download cache; and the key the operating system's keychain holds for
Simplex's encrypted storage.

Desktop removal leaves Electron's user-data directory in place. Apart from **Reset Configuration**,
neither this shell nor its installer contract deletes operator databases, logs, or configuration.
Operators may remove that directory manually only after confirming no reclaimable deposits or records
are needed. The Windows NSIS uninstaller explicitly disables app-data deletion; macOS and Linux
removal likewise leave the per-user data directory untouched.

For genuinely continuous uptime, run `polytopelabs/simplex` on a VPS and use the authenticated tunnel
for remote viewing. Desktop login startup does not make a laptop a server.

## Security model

Desktop Simplex serves the dashboard only on its Unix socket or Windows named pipe. The Electron
launch command never supplies `--ui`, so no configuration change can make the desktop solver open a
TCP listener. The remote access tunnel opens none either: its connections are outbound and their
authenticated channels are injected directly into the socket-backed UI server. Under the desktop app
the tunnel is on from the first start, and is off only when the saved config has `enabled = false`
under `[simplex.tunnel]`. The switch in its panel turns it off and back on.

The renderer is sandboxed, has context isolation and web security enabled, and has no Node
integration, preload bridge, IPC API, or webview support. Production builds disable DevTools. A
desktop-only Content Security Policy limits scripts and API connections to `simplex://local`; all
browser permissions are denied except sanitized clipboard writes from that exact origin. Navigation
cannot leave that origin. Links opened with `target=_blank` are denied an Electron child window and
only the UI's exact HTTPS explorer/HyperFX hosts may be handed to the operating system browser.

On Unix, the UI socket and newly generated config are mode `0600`. Windows named pipes do not offer
an equivalent portable owner-only guarantee through Node's current APIs; administrators and some
same-machine contexts may still be able to inspect or connect to the pipe. On every platform,
software already running as the same OS user remains inside the trust boundary.

The shell does not take the address as proof of who answers on it. The solver writes a random secret
to `ui-socket.key` in the user-data directory before it listens, and the shell attaches only to an
endpoint whose `/health` answer proves it holds that secret, for a nonce the shell picks anew each
time. A solver from an older version sends no proof and is accepted only on a socket file the
current user owns. A Windows named pipe has no owner to check, so there it is refused, and the error
says to end the old solver process. An endpoint that fails these checks is reported as occupied: the
shell does not attach to it and starts nothing over it, and the status poll shows a running solver
that stops passing them as unreachable. Unless the latest probe passed the checks, the shell forwards
none of the window's `/health` and `/api/*` requests, and they fail as they do when no solver is
running; an endpoint that stalls or drops the probe has not passed. The checks run when the shell
attaches, at each status poll, and again just before each request that is not a `GET` or `HEAD`. The
request then goes over a connection of its own, so an endpoint replaced in between is not caught.

Desktop encrypts `filler-config.toml` with AES-256-GCM using a random 256-bit key.
Password profiles retain version 2 `desktop-vault.json` records with a scrypt password wrapper.
Windows passkey enrollment writes version 3 metadata: the credential ID, COSE public key (base64url), signature
counter, optional transports, and an OS-protected key wrapper. An existing password wrapper is
retained during enrollment; new passkey profiles have no password wrapper. Both versions retain the
recovery wrapper and optional `deviceKey` for background solver restarts. Native Mac enrollment
writes version 4, adding a stable profile ID and explicit passkey mechanism/RP ID.

On Windows, WebAuthn uses RP ID `localhost` and a temporary HTTP listener bound only to `127.0.0.1` on a random
port. The browser receives a per-request capability in the URL fragment, removes it from the address
bar, and sends it only in authorized same-origin requests. The host verifies the exact origin,
challenge, RP ID, signature and required user verification. Challenges are consumed on verification;
the listener closes on success, failure, cancellation or timeout. This listener exposes only passkey
ceremonies, never the dashboard, solver API, config or encryption key. No external authentication
service is required. Platform prompts are provided by the system browser.

Mac uses AuthenticationServices inside the app with RP ID `passkeys.hyperfx.finance`.
The host verifies the native challenge, origin, signature, RP ID, and user verification
before releasing the configuration key. Apple signing and an HTTPS association file authorize
the app/domain relationship; old `localhost` credentials require password or recovery migration.

Native Mac enrollment requires two prompts: create the credential, then verify it.
After enrollment, use this Simplex version or newer. Older versions cannot read the native
profile, even with its password or recovery code; reinstall a compatible version to recover.
Automatic updates do not downgrade the app.

The passkey authenticates app access; Electron's `safeStorage` protects the config-key wrapper at
rest. It is an app-level gate, not passkey-derived encryption. A synced passkey alone cannot restore
a profile on another machine or OS account: use the recovery code and back up both config and
metadata. A separate `deviceKey` resumes the solver without opening the dashboard. Linux
`basic_text` and `unknown` stores are refused. Passwords and unwrapped keys are not saved in renderer storage,
logs, argv, environment variables, or temporary files. Electron hands the key to the solver over a
one-shot stdin pipe. Setup and runtime edits use the same encrypted writer.

The OS-protected restart copy has the trust level of the logged-in OS user: software running as
that user may be able to use or request it. The UI/API and solver-changing menus stay locked until
authentication. A solver left running by app-only quit retains its in-memory key and keeps filling;
reopening Electron requires login again.
Closing/reopening its existing window is not a logout. This protects the config at rest, not process
memory, database contents, an already-authorized remote tunnel, or a compromised OS user. Full-disk
encryption remains advisable for swap and old snapshots. The CLI/PWA still uses plaintext configs;
it refuses to open an encrypted desktop config without desktop unlock. No crash-report uploader is configured.

The CLI's normal `127.0.0.1` web UI is a machine-local, unauthenticated interface—not a per-user
boundary. On a shared machine, another local OS user may be able to reach it and invoke operator
actions. Prefer `--ui-socket` with owner-only filesystem permissions, or the authenticated tunnel,
which the CLI leaves off until it is enabled, whenever other users are not trusted. Never bind the
CLI UI to a non-loopback interface without a separate trusted network boundary.

## Runtime resources

The staging script follows Node's binary-verification procedure: it verifies the signed
`SHASUMS256.txt.asc` with the pinned release key, verifies the selected Node 24.22.1 archive checksum,
and installs only `node` or `node.exe`. `darwin-universal` verifies both macOS slices independently
before merging them with `lipo`.

The desktop process requires the runtime resources plus the status variants derived from the
PWA logo, and fails before creating a window if any is missing:

- `resources/node/<platform>-<arch>/node` in development, or `node.exe` on Windows;
- `@hyperbridge/simplex/dist/bin/simplex.js`;
- `@hyperbridge/simplex/dist/ui/index.html`.
- `dist/solver-diagnostics.js` in development, or `desktop/solver-diagnostics.mjs` in packaged resources.
- `resources/tray/<state>.png` in development, with 18px macOS `Template` and 36px `Template@2x`
  variants; packaged builds place them under `desktop/tray` in Electron resources.

Every installed build also carries `THIRD-PARTY-NOTICES.md`, Electron's MIT license, and Chromium's
complete bundled license page under `resources/licenses` (`Contents/Resources/licenses` inside the
macOS app). Runtime npm dependencies retain their own license files under `resources/node_modules`.

It never searches `PATH` for the solver runtime. The release build keeps the Electron main process in
`app.asar` and places the solver's `package.json` and `dist` tree under `resources/simplex`, its
production dependency closure under `resources/node_modules`, and the independently verified Node
executable under `resources/runtime`. The runtime dependency workspace is locked separately and
contains the six packages intentionally left external by the Simplex bundle: `ssh2`, `pino`,
`pino-pretty`, `thread-stream`, `@solana/web3.js`, and `@solana/spl-token`.

## Build installers locally

Install the release-only tools from this package directory. They use a separate lockfile so
`electron-builder` and its platform packagers do not alter the SDK dependency graph:

```sh
pnpm --dir tooling install --frozen-lockfile
```

Then build the SDK, solver, and desktop main process, stage the verified host runtime, and package the
current platform:

```sh
pnpm --filter @hyperbridge/sdk build
pnpm --filter @hyperbridge/simplex build
pnpm build
pnpm stage:node
pnpm package -- --mac --arm64 --publish never
```

Replace the final target arguments with `--mac --x64`, `--win --x64`, `--linux --x64`, or
`--linux --arm64` on a matching native host. The output is written to `release/`. Smoke-test its
unpacked application, each generated artifact payload, and enforce the installed-size budget with:

```sh
pnpm package:smoke -- --root release
pnpm package:smoke:artifacts -- --root release
node scripts/package-size.mjs --root release --budget-mib 520
```

The first complete macOS arm64 package measures about 495 MiB; Electron's framework alone accounts
for about 287 MiB. Windows x64 measures about 550 MiB. CI therefore enforces target-specific
installed-size budgets: 520 MiB for macOS and Linux, and 580 MiB for Windows. Each budget leaves
roughly five percent growth headroom while still catching accidental duplication.

The packaging matrix does not run on pull requests. Pull requests that change
`sdk/packages/simplex-desktop` run only the `@hyperbridge/simplex-desktop` test workflow. Pushing the
exact package-version tag, for example `simplex-desktop-v0.16.2`, runs the packaging matrix for macOS
arm64 and x64 DMG plus updater ZIP, Windows x64 NSIS, and Linux x64 and arm64 AppImage plus deb. A
manual run of `publish-simplex-desktop.yml` runs the same matrix and is unsigned by default. A signed manual run or tag build instead fails
before packaging unless its native signing environment is complete; an unsigned release artifact can
never be used as a fallback.

The workflow smoke-tests each unpacked application and each artifact through its private socket. It
mounts the macOS DMG, extracts the updater ZIP, silently installs NSIS and deb packages, and launches
the AppImage executable (using its self-extract runtime only when hosted-runner FUSE is unavailable);
local Linux runs extract the deb instead of modifying the host. It verifies the packaged setup UI and
also launches the packaged Node/solver pair with captured stderr so startup warnings fail the build.
It drives packaged onboarding through config creation and a fail-closed offline boot, recomputes every
updater SHA-512, and validates the exact asset set. The macOS jobs additionally require the app,
Electron helpers, bundled Node, and DMG to have the expected Developer ID team, the app, helpers, and
Node to have exactly the two JIT entitlements, the app and DMG to pass Gatekeeper assessment, and the app to have a stapled
notarization ticket. The signed DMG is separately submitted to `notarytool` as the outer distribution
container and must also carry a valid stapled ticket. When Windows signing is configured, the Windows
job requires valid, timestamped Authenticode signatures from the configured publisher on every packaged
executable, including `Simplex.exe`, the bundled `node.exe`, and the NSIS installer.

Only after every native job passes does CI publish the GitHub release. A failed upload remains a draft,
and CI refuses to mutate an already-public release. Desktop tags are separate from `simplex-v*`, so
they do not publish npm or Docker artifacts. Linux packages are public for manual installation, but
Linux automatic updates remain disabled until channel metadata has an independent signature.

### Release signing configuration

macOS releases use a Developer ID Application certificate, hardened runtime, and Apple's `notarytool`.
The app and bundled Node runtime receive only
`com.apple.security.cs.allow-jit` and
`com.apple.security.cs.allow-unsigned-executable-memory`; automatic entitlement expansion is disabled.
CI imports the `.p12` into a temporary keychain and passes it to electron-builder through
`CSC_KEYCHAIN`. The builder signs with the identity for `APPLE_TEAM_ID` and refuses a `CSC_LINK`
certificate: electron-builder's own import fails to unlock its keychain on macOS 26 runners.
Store these as secrets in a GitHub Actions environment named `simplex-desktop-release`:

- `SIMPLEX_MACOS_CERTIFICATE_P12`: base64-encoded Developer ID Application `.p12`;
- `SIMPLEX_MACOS_CERTIFICATE_PASSWORD`: export password for that `.p12`;
- `SIMPLEX_APPLE_API_KEY_P8_BASE64`: base64-encoded App Store Connect API `.p8` key;
- `SIMPLEX_APPLE_API_KEY_ID`, `SIMPLEX_APPLE_API_ISSUER`, and `SIMPLEX_APPLE_TEAM_ID`.

Windows releases are signed with Azure Trusted Signing once `SIMPLEX_AZURE_SIGNING_ENDPOINT` is set.
Until then the Windows build ships unsigned. SmartScreen warns on install, and the installed app keeps
automatic updates off because it names no trusted publisher. Store the Trusted Signing workload
identity as secrets in the same `simplex-desktop-release` environment:

- `SIMPLEX_AZURE_TENANT_ID`;
- `SIMPLEX_AZURE_CLIENT_ID`;
- `SIMPLEX_AZURE_CLIENT_SECRET`.

Store the non-secret Trusted Signing resource identity as variables in that environment:

- `SIMPLEX_WINDOWS_PUBLISHER_NAME`, exactly matching the certificate's simple subject name;
- `SIMPLEX_AZURE_SIGNING_ENDPOINT`, an HTTPS `*.codesigning.azure.net` endpoint;
- `SIMPLEX_AZURE_SIGNING_ACCOUNT_NAME`;
- `SIMPLEX_AZURE_CERTIFICATE_PROFILE_NAME`.

Configure the `simplex-desktop-release` environment to allow only the `main` branch and tags matching
`simplex-desktop-v*`, and require release-maintainer approval. Unsigned builds use a separate,
secretless `simplex-desktop-ci` environment. The workflow has no `pull_request` trigger, so fork
pull requests never reach signing secrets. A manual
dispatch is unsigned by default; a maintainer can explicitly enable `sign_artifacts` on `main` to
exercise the complete credentialed pipeline and download its private workflow artifacts without
publishing a release. Credentialed dispatches from other refs fail before any secret-bearing step. A
pushed `simplex-desktop-v*` tag always enables signing and is the only event that publishes; CI also
requires the tagged commit to belong to `origin/main`. Protect this tag namespace with a repository
ruleset so only release maintainers can create or delete matching tags. Keep the signing values out of
repository-level secrets: environment branch/tag rules cannot protect repository secrets.
To rotate credentials, provision the replacement at Apple or Microsoft first, update the corresponding
environment secrets (and variables if the Azure resource identity changed), run a signed manual dispatch,
and revoke the old certificate, API key, or service-principal secret only after both native signature
jobs and clean-machine installation checks pass. Never reuse or move an existing release tag.

Apple Developer Program enrollment, creation of the Developer ID certificate and App Store Connect
key, and creation of the Azure Trusted Signing account/profile are operational prerequisites. Download
the artifacts from a signed manual dispatch, install the DMG on a clean macOS account and the NSIS
installer on a clean Windows VM, complete onboarding with live credentials, and perform a real fill
before creating the public tag. The macOS CI job already runs `spctl`; the Windows VM check is still
required to observe SmartScreen reputation, which cannot be established by inspecting an
Authenticode signature alone.

Once the secrets and variables exist on the repository, start the private validation run from the
merged revision with:

```sh
gh workflow run publish-simplex-desktop.yml --ref main -f sign_artifacts=true
```

Download the `simplex-desktop-darwin-*` and `simplex-desktop-win32-x64` artifacts from that run for
the clean-machine checks. On the Mac, verify the installed copy with
`spctl --assess --type execute --verbose=4 /Applications/Simplex.app`. On Windows, retain a screenshot
of the SmartScreen result and use `Get-AuthenticodeSignature` on every installed `.exe`, including
the installer, `Simplex.exe`, and `resources\runtime\node.exe`; each must report `Valid`, the
configured publisher, and a timestamp.

## Updates and rollback

Trusted installed builds check the `simplex-desktop-v*` releases in `polytope-labs/hyperbridge` at
launch and every six hours. On macOS the installed application must pass the operating system's code
signature verification. On Windows the packaged updater configuration must contain a non-empty
Authenticode publisher identity. Linux automatic updates remain disabled until release metadata has
an independent signature. Unsigned packages therefore cannot download or install updates. Stable is
the default channel and beta is opt-in from the native menu when updates are enabled.

The provider accepts only plain artifact filenames and resolves them under the selected HTTPS GitHub
release directory. Absolute URLs, foreign hosts, path traversal, query strings, and fragments are
rejected. SHA-512 still protects download integrity, but is not treated as publisher authentication
because the checksum and artifact list come from the same release metadata.

A downloaded update is never installed by itself. When the download finishes, the dashboard shows
an **Update to \<version\>** button at the bottom of its sidebar, and the update item in the tray and
application menus becomes **Install Update \<version\>**. Nothing more happens until the operator
uses one of them. The app does not check the feed again while a downloaded update waits. A newer
release is found after the waiting one is installed, or the next time the app starts.

The install asks the solver to stop gracefully, so it finishes its in-flight fills as it does for
**Stop solver**. The app then waits for both the private socket and the operating-system process to
disappear before it invokes the installer. That wait has no deadline, because a stop cannot be taken
back, and the solver is never killed. The dashboard shows an updating screen in place of its pages
while the install runs, and it says to quit and reopen Simplex if the install never finishes. While
the install runs, nothing can start a solver: both restart menu items are disabled, and so are the
reset and the channel selector.

The install does not start, and the update stays downloaded, when the solver is stopped, starting,
stopping or unreachable, when it does not report its PID, when a reset is in progress, or when the
stop request fails and the solver is not stopping. The dashboard or a dialog says why. A stopped solver must be restarted first,
and the menu item is disabled until then. On macOS and Linux, a previous-version solver that does
not yet report its PID can still be attached and restarted gracefully with **Restart with bundled
solver**, using release of the private socket as the exit proof.

If the installer fails after the solver was stopped, the app clears the install record and restarts
that solver using its retained protected key. The reason shows in the dashboard or a dialog, or as a
notification when the failure comes after the installer was started, as it does on macOS. The
download is offered again after the next check, which **Update Error — Retry** in the menu runs at
once. On successful relaunch, the OS-protected copy resumes the solver and the install is checked
even while the dashboard remains locked.

The app can only recover while it is still open. On Windows it quits as soon as it has tried to
start the installer, so it cannot recover from an installer that fails. An installer that cannot be
started, a declined elevation prompt or a failed installer leaves Simplex closed, usually with the
solver stopped, until Simplex is opened again. That launch starts the solver as usual. If the
install record is still there, it reports that the update was not installed. It then offers the
update again after its update check.

Before installing, the app records the old and target versions in `desktop-updates.json` under
Electron user data. The relaunched app clears that record, and reports it once if the check fails. The check passes only after a healthy setup or operator
solver reports the same version as the desktop app. A background solver boot failure is reported
and leaves the app at the unlock screen. A version mismatch remains visible in the native menu
and blocks both onboarding and the dashboard from driving the mismatched solver. Changing update
channels discards an update downloaded on the previous channel and ignores one still downloading.

Update artifacts use electron-updater's SHA-512 metadata checks after the platform trust gate passes.
macOS updates require a valid application signature and Windows NSIS updates require a configured
Authenticode publisher. The builder configuration fixes the GitHub owner and repository, while
`SimplexReleaseProvider` fixes the `simplex-desktop-v` tag prefix and the exact release download path.

Rollback is manual once signed releases are public. Stop the solver gracefully, download the previous
signed installer from GitHub Releases, and install it over the current build. Previous releases and
their update metadata must remain downloadable. Switching from beta to stable does not downgrade to
a numerically older stable version automatically.

## Verification

Run the fast checks from this directory:

```sh
pnpm typecheck
pnpm lint
pnpm test
```

After building Simplex and staging the host runtime as shown above, run the real Electron suite:

```sh
pnpm test:e2e
```

The E2E suite closes and hard-kills Electron to prove the detached solver survives and is reused,
launches a second copy to prove it focuses the first without spawning, verifies native lifecycle
state and sleep prevention, exercises pause/resume and crash/restart, checks that the solver has no
TCP listener and writes a disk log, restarts a real `UiServer` behind the custom protocol, checks CSP
and external-navigation enforcement, verifies one SSE client remains after twenty reloads, and
verifies first-run config placement, secret-storage hygiene, and Unix mode `0600`. It uses unreachable
loopback endpoints for the first-run write and does not start a real filler.

### Passkey browser E2E

`pnpm test:e2e` includes a passkey flow when `SIMPLEX_PASSKEY_BROWSER` is set to a Chromium browser
executable on Windows. It uses a virtual platform authenticator and disposable profile,
while exercising production WebAuthn verification and the desktop UI. For example in PowerShell:

```powershell
$env:SIMPLEX_PASSKEY_BROWSER="C:\Program Files\Google\Chrome\Application\chrome.exe"
pnpm test:e2e
```

The browser harness covers the remaining browser mechanism and does not certify Mac AuthenticationServices.
Real native Mac and Windows Hello prompts still need manual signed-build acceptance.

For Mac signing/domain setup and legacy-profile migration, see
[macOS native passkeys](../../../docs/ai/changelog/2026-10-12-simplex-macos-native-passkeys.md).
