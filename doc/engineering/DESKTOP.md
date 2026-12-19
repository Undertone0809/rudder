# Rudder Desktop

Rudder Desktop is the Electron-packaged local-first distribution of Rudder V1. It runs the existing board UI and local API inside a desktop shell, but it no longer owns a separate Rudder data directory.

Desktop, browser, and CLI surfaces now attach to the same local Rudder instance for the selected profile.
On first launch, packaged Desktop also attempts to export a `rudder` shell command by
installing a small wrapper script into a writable bin directory and routing CLI calls
back through the installed Desktop executable. Development Desktop runs do not install
or manage the `rudder` command.

## Scope

Current desktop scope is intentionally narrow:

- bundled local instance only
- packaged Canary and Stable require a Rudder Account before Local Board entry
- development skips sign-in by default. With the bypass disabled, it uses
  hosted Auth when configured and the local Auth Fixture otherwise
- packaged app uses a resident shell lifecycle
- update detection, Rudder-managed portable replacement, and layered shell
  updates are available; binary-delta patch updates are not implemented yet
- no launch-at-login
- no remote-instance connection mode

When an existing Account session refreshes successfully, Desktop can continue
online even if renewal of its Offline Grant fails. The previous grant remains
subject to its original expiry and device checks; offline access requires a valid
grant. A rejected Account session still requires sign-in.

## Commands

From the repo root:

```sh
pnpm dev
pnpm dev:watch
pnpm desktop:verify
pnpm prod
pnpm desktop:build
pnpm desktop:dist
pnpm --filter @rudderhq/desktop smoke
node desktop/scripts/smoke.mjs --mode=packaged
npx @rudderhq/cli@latest start
pnpm native:build
```

Recommended defaults:

- `pnpm dev` starts the non-watch local `dev` runtime first, then opens the development Desktop shell against that same shared instance
- `pnpm dev:watch` starts the watched local `dev` runtime first, then opens the development Desktop shell against that same shared instance
- Development Desktop opens the Local Workspace without an Account Gate by default. Use `RUDDER_DESKTOP_AUTH_BYPASS=0 pnpm dev` to exercise sign-in. Check the selected identity provider first.
- `pnpm desktop:verify` is the default contributor validation flow for Desktop work: development smoke, packaging, Computer Use payload verification and packaged Desktop and App Builder smoke
- `pnpm prod` builds the packaged portable Desktop artifact for the current platform, verifies the packaged app boots successfully, and then opens the local app artifact
- `npx @rudderhq/cli@latest start` is the public first-run form; after the
  persistent CLI exists, `rudder start` is the equivalent direct form. Both
  check for newer CLI releases and install/launch the matching portable Desktop
  asset from the GitHub Release when needed. On Windows with Smart App Control
  enforcement, auto mode uses the browser-app compatibility path described
  below while releases remain unsigned.
- `npx @rudderhq/cli@latest start --server-only` is the public server-only
  install form. It prepares the matching persistent CLI and server runtime cache
  without resolving, downloading, installing, or launching Desktop assets.

Low-frequency escape hatches:

- `RUDDER_DESKTOP_RESIDENT_SHELL=1 pnpm dev:watch` keeps the shared `dev` profile but forces resident tray/menu lifecycle for local debugging
- `pnpm --filter @rudderhq/desktop dev` runs only the development Desktop shell
- `pnpm rudder run` is the persistent local `prod_local` runtime entrypoint that packaged Desktop attaches to
- `pnpm desktop:dist` builds portable release artifacts without opening them

Smoke scenarios:

- `pnpm --filter @rudderhq/desktop smoke` runs the development Desktop scenarios, authenticated update-session fetch smoke, and App Builder smoke.
- `node desktop/scripts/smoke.mjs --mode=packaged` runs startup-recovery, renderer-recovery, clean packaged, and upgrade smoke paths. The upgrade path downgrades the temporary `prod_local` schema before relaunching.

Packaged upgrade verification is a release gate, not only a local smoke check.
The gate runs the historical schema compatibility matrix and recovery-point
drill first, then runs the packaged startup/upgrade smoke on Linux, macOS, and
Windows. The release workflow must complete this gate before publishing npm,
creating a stable/canary tag, or creating a GitHub Release. Desktop asset
generation after that point is artifact production and cannot be the first
database-safety signal.
- Pass `--scenario=startup-recovery`, `--scenario=renderer-recovery`, `--scenario=clean`, `--scenario=upgrade`, or `--scenario=all` to target a specific smoke path manually.

## Rust process-host pilot

Desktop builds stage the current platform's precompiled `rudder-process-host`
under `Resources/native/<target>/`. The Local App runtime keeps the Node
watchdog as the default and enables the Rust host only for an explicit pilot
run on macOS arm64. Windows/Linux and macOS x64 target mappings are build-only
until their handle/process-group implementations earn a separate runtime
acceptance:

```sh
pnpm native:build
RUDDER_NATIVE_PROCESS_HOST=1 \
RUDDER_NATIVE_PROCESS_HOST_PATH="$PWD/native/target/release/rudder-process-host" \
pnpm --filter @rudderhq/desktop smoke
```

The Rust host is a contributor/build artifact in this pilot. It does not add a
Cargo requirement to an installed end-user app, and it does not change signing,
notarization, Windows signing, or Linux AppImage scope.

## Local profiles

Desktop follows the same local profiles as the rest of Rudder:

- unpackaged development Desktop defaults to `dev`
- packaged Desktop defaults to `prod_local`
- `RUDDER_LOCAL_ENV` overrides either default

That means:

- `pnpm dev` and `pnpm dev:watch` share `~/.rudder/instances/dev/`
- `pnpm rudder run`, default local CLI usage, and packaged Desktop share `~/.rudder/instances/default/`

## Rudder Account boundary

Desktop keeps provider OAuth and native credential entry on deliberately
different interaction paths:

- Google and GitHub open the system default browser. The Electron main process
  owns the ephemeral loopback callback and exchanges the resulting short-lived
  Rudder authorization code with PKCE.
- Google and GitHub controls are shown only when the corresponding Identity
  provider is configured. Email OTP is the email sign-in and new-account path.
- Email OTP, email/password sign-in, forgot password, and password reset stay
  inside the Desktop boot window. Renderer input crosses only narrow,
  exact-key-validated IPC messages to the main process.
- Rudder Identity verifies native email/password input server-side and returns
  only a single-use Rudder authorization code bound to the Desktop client,
  loopback redirect, installation audience, and S256 challenge. Supabase web
  cookies, access tokens, and refresh tokens never cross into Desktop.
- Desktop stores only Rudder device credentials through the credential vault.
  It does not persist provider tokens or Supabase web-session material.

Tests for this boundary must instrument the external-browser handoff and prove
that Google/GitHub invoke it while OTP, password, forgot-password, and password
reset flows do not. Packaged release verification must also prove the
fixture and auth bypass remain unavailable.

## Lifecycle behavior

Desktop now has intentionally different lifecycle behavior in development vs packaged builds.

### Development shell

`pnpm dev` and `pnpm dev:watch` are the two supported development entrypoints.

Development Desktop stays optimized for iteration:

- close window => quit app
- no resident tray/menu shell by default
- no hidden long-lived background process
- no automatic `rudder` shell wrapper installation; use `pnpm rudder ...` for CLI work in development

Simulation path for production resident behavior:

- `RUDDER_DESKTOP_RESIDENT_SHELL=1 pnpm dev:watch`
- this keeps the `dev` profile and development shell wiring, but exercises the same resident tray/menu control path used by packaged Desktop

This keeps the desktop dev loop predictable while sharing the same `dev` data as browser and CLI.

### Packaged shell

Packaged Desktop is the primary local shell for `prod_local`.

- close window => hide to background when resident controls are available
- explicit Quit => fully exit the shell and stop the runtime it owns
- browser and CLI can still attach to the same local instance, but they do not define packaged Desktop lifecycle
- packaged Desktop first launch is the only automatic CLI export path for the `rudder` command
- packaged Desktop refreshes `PATH` from the user's login shell and, for zsh/bash, the interactive login shell before starting the local runtime so CLI adapters like `codex` still resolve when the app is launched from Finder/menu shells and the CLI is installed through shell-managed toolchains such as nvm

Platform behavior:

- macOS: resident control lives in the menu bar; when hidden, the Dock icon is removed until the window is shown again
- Windows: resident control lives in the notification area
- Linux: resident control uses tray/AppIndicator support when the current desktop environment is likely to support it; otherwise Desktop safely falls back to windowed quit-on-close behavior

## Desktop glass

Rudder Desktop uses a transparent, tinted shell by default on macOS and Windows
so both platforms keep the same paper-glass workspace character. macOS
additionally uses native vibrancy.
Windows 11 22H2 and later use native Acrylic on a non-layered frameless host,
with a transparent renderer and theme tint. Earlier Windows versions fall back
to a solid theme background; OS transparency and energy settings can also
disable the native material. Explicit `transparent` mode remains available.
Windows caption controls share a 38px full-width drag band above the workspace
and settings dialog, so they never cover content headers. The primary rail and
caption band share the outer shell tint without a separate rail overlay.
Native Acrylic owns
restored-window corners; explicit transparent mode retains custom clipping.
Linux keeps the opaque
default because compositor support varies, but can opt into a transparent mode.


Use `RUDDER_DESKTOP_WINDOW_EFFECT_MODE=opaque` as the escape hatch when a
platform, GPU driver, virtual machine, remote-desktop session, or compositor
renders transparent windows poorly. Supported values are `opaque`,
`transparent`, and `transparent_vibrant`. The legacy
`RUDDER_DESKTOP_MAC_WINDOW_MODE` variable remains accepted for compatibility.

## Window chrome contract

On macOS, Rudder Desktop keeps the native traffic-light window controls while hiding the default window title text.
The app uses Electron's `titleBarStyle: "hiddenInset"` so the top chrome remains a real macOS window region instead of a fake in-app replacement.
The ready application window is frameless on Windows so the transparent shell reaches the outer edge; Rudder renders accessible minimize, maximize/restore, and close controls at the top-right while retaining a framed startup/recovery window for safe fallback handling.

This means the top row of the app is treated as shared chrome:

- native close, minimize, and zoom buttons remain visible at the top-left
- the default title text is hidden
- Rudder content may extend into that top area, but must reserve leading space for the native buttons
- non-interactive top-bar background may act as a drag region
- interactive controls in that row must opt out of dragging so clicks, text input, and menus still work

Do not treat `hiddenInset` as "remove the title bar". It means "hide the default title presentation, keep the native macOS controls, and reuse the space intentionally".

## Data and shell paths

Rudder business data lives under the shared Rudder home:

- home: `~/.rudder`
- config: `~/.rudder/instances/<instance>/config.json`
- env file: `~/.rudder/instances/<instance>/.env`
- embedded Postgres: `~/.rudder/instances/<instance>/db`
- Official PostgreSQL log (all platforms): `~/.rudder/instances/<instance>/db.postgres.log`
  (a per-cluster sibling outside the data directory, so crash-recovery fsync
  does not contend with the open log file; old `db/postgres.log` is retained)
- storage: `~/.rudder/instances/<instance>/data/storage`

Organization workspaces are user work files and default to the user's Documents
folder when `RUDDER_HOME` is not explicitly set:

- macOS, Windows, and Linux default:
  `~/Documents/Rudder/<org-folder>`
- local folder map:
  `~/Documents/Rudder/.rudder-organizations.json` records the
  `<org-folder>` to organization-id mapping for this machine
- explicit override:
  `RUDDER_ORGANIZATION_WORKSPACE_HOME=/path/to/rudder-workspaces`
- compatibility mode:
  setting `RUDDER_HOME` keeps organization workspaces under
  `$RUDDER_HOME/instances/<instance>/organizations/<org-storage-key>/workspaces`
  unless `RUDDER_ORGANIZATION_WORKSPACE_HOME` is also set

On startup or first workspace access, Rudder attempts to migrate the legacy
workspace subtree from the instance root into the configured organization
workspace home. This migration is silent when it succeeds. If the operating
system blocks access to the Documents target, Rudder reports the source path,
target path, and permission-oriented recovery guidance. On Windows, that
guidance includes choosing a writable workspace home or running Rudder as
administrator when local folder policy requires elevated access.

On Windows, managed App Builder installs keep pnpm's virtual store and shared
content store in a short cache root, preferring `%LOCALAPPDATA%\\Rudder\\ab` and
falling back to `%TEMP%\\Rudder\\ab`, instead of nesting native package
executables under the organization workspace. Rudder budgets that root against
the dependency-directory limit of its pinned pnpm runtime and versions the
cache layout; an existing App is migrated once with pnpm's supported forced
relink when it still points at an older layout. This preserves ordinary source
and `node_modules` discovery while avoiding legacy Windows process path limits.
`RUDDER_APP_BUILDER_CACHE_DIR` may select another short writable directory on a
Windows drive-letter path when enterprise profile paths exceed that budget.
Relative and UNC paths are rejected; a mapped drive has drive-letter semantics
and is therefore accepted.

Electron `userData` stores desktop-shell preferences such as window state and
the local Rudder Browser profile. Browser data uses a dedicated persistent
partition named from a SHA-256 hash of the canonical absolute instance root.
It is shared across organizations attached to that local instance, isolated
from both the main Rudder renderer session and Browser profiles for other
instance roots, and does not expose the instance path in the partition name.
The Browser partition is separate from shell preferences even though both live
under Electron `userData`. Neither is the source of truth for Rudder config,
database, server-backed Browser settings, or organization storage. Desktop also
stores per-version release-note acknowledgement state there so a completed
update can show the current version's changelog once after restart.

### Browser data import

The first Browser data importer is a macOS Desktop capability for cookies from
Google Chrome, Microsoft Edge, and Brave profiles. Discovery reads only each
browser's `Local State` profile index. The renderer receives opaque source ids,
profile labels, and supported data types; it never receives source paths,
Keychain values, Cookie database rows, or decrypted cookie values.

Import requires the source browser to be closed. Desktop verifies that the
source Cookie database is not open, copies `Cookies` and any matching WAL/SHM
files into a mode-`0700` temporary directory owned by the opaque Browser
instance id and a live process marker, and rejects source changes during the
copy. Normal completion, failure, cancellation, and graceful quit terminate the
worker before removing the snapshot. After a crash, startup reaps only marked
directories owned by the same canonical instance and current OS user whose
owner process is no longer alive; it preserves live and foreign-instance
imports. If the database is open, the dialog tells the operator to close the
selected browser and retry while keeping source paths and raw worker errors out
of the renderer. SQLite parsing and macOS Chromium `v10` decryption run in a
worker thread. Linux `v11`, partitioned cookies that Electron cannot represent,
malformed rows, and expired cookies are reported as skipped instead of being
silently weakened. Existing Rudder Browser cookies win on identity collisions,
and successful imports are flushed to the instance-scoped Browser partition.

Saved-password import is not part of this implementation. Automated tests must
use synthetic profiles and must not inspect a contributor's real browser data or
Keychain.

### Browser Broker and lifecycle

Agent Browser tools do not connect directly to Electron. After the local API is
healthy, Desktop starts a loopback-only Broker with a random in-memory bearer
credential and registers that endpoint with the local server. The server keeps
the registration only in memory, derives organization, agent, and run identity
from the authenticated runtime request, checks the live Browser setting and
active run, records a durable action intent, and then forwards one bounded
high-level Browser command. Response deadlines include body consumption and
Broker responses have a byte limit.
Desktop rejects redirects on all Broker registration, unregister, settings, and
run-liveness requests, and the server rejects redirects when forwarding commands
to Desktop, so credentials and Browser command bodies stay on their literal
loopback endpoints.

The Browser capability is available only in `local_trusted` deployments.
Organization skill inventory additionally requires the live Browser setting;
run materialization requires `claude_local`, `codex_local`, `opencode_local`, or
`pi_local`. Runtime fallback recomputes the skill, capability flag, and tools as
one unit so an unsupported runtime cannot retain a partial Browser promise.

Desktop owns Agent Browser windows and their leases. Commands for one run are
serialized per tab, each run may own at most eight tabs, the process may own at
most 32 Agent tabs, and an absolute command deadline closes a timed-out tab. The
operator Side Panel separately permits eight Browser tabs per context. At that
limit, ordinary Rudder links reuse an existing tab; popup and explicit new-tab
requests are discarded. Popup admission is also limited to eight requests per
rolling ten-second window. A periodic sweep synchronizes the instance Browser
setting and closes tabs for runs that are no longer active.
Disabling Browser or clearing its data closes admission, operator tabs, and
Agent tabs immediately, even when an already-admitted import is still running.
Clear then waits for that import and uses Electron's exhaustive `clearData()`
session removal before flushing the profile. Runtime restart, Desktop
disconnect, and app quit stop command admission, close Agent tabs, unregister
the current credential, and stop the loopback Broker. App quit also aborts any
active import worker and waits for its temporary snapshot cleanup before
stopping the local runtime. Broker credentials, leases, and tabs never persist
across Desktop restarts.

V1 keeps one active in-memory Broker registration. Another same-instance
`local_trusted` instance-admin Desktop/client may replace it; token-matched
unregister prevents stale shutdown from removing the replacement, but a Broker
generation/owner handshake is deferred.

Published CLI and Desktop starts install the server runtime into a versioned
cache under `~/.rudder/runtimes/<version>`. Rudder automatically prunes old
runtime cache entries after runtime preparation while protecting the requested
version, the latest stable/canary entries, and versions referenced by live
local-runtime descriptors. This cache is reconstructable from npm and is
separate from instance data.

## Runtime coordination

Desktop does not blindly start a second local server for the same instance.

Instead it:

1. checks the shared runtime descriptor under `~/.rudder/instances/<instance>/runtime/server.json`
2. validates the existing runtime via `/api/health`
3. attaches when the runtime is healthy and compatible
4. starts a new runtime only when needed

Healthy startup intentionally shows only the Rudder mark and non-progress motion.
It does not expose profile, instance, runtime stage, version, paths, or actions.
The Desktop settings page remains the normal place to inspect the active profile,
instance, runtime mode (`attached` or `owned`), server version, and shared
instance data path.

In packaged mode, resident-shell actions can restart the local runtime without changing the shared instance path.
Settings > About exposes the same restart action when this shell owns the runtime.
It is unavailable while an update is in progress; browser and attached-runtime
surfaces do not expose it. Active work may be interrupted by a restart.

## Failure recovery

Desktop has three operator-facing recovery layers across startup and UI runtime:

- If managed local startup rejects after the boot window exists, the quiet boot
  surface expands in place. The operator can retry, open an editable support
  draft addressed to `zeeland4work@gmail.com`, open the fixed public GitHub bug
  form at
  `https://github.com/Undertone0809/rudder/issues/new?template=bug_report.yml`,
  or disclose technical details. Both external actions are fixed main-process
  intents and have copy fallbacks when the OS handoff fails.

  The support draft includes a bounded, main-process-owned diagnostic summary
  and editable prompts for summary, reproduction, actual and expected behavior,
  onset and preceding changes, retry result, impact/workaround, evidence, and
  environment context. The GitHub path identifies the destination as public and
  tells the operator to paste `Copy diagnostic` into the form's Environment
  details when useful. The copied support diagnostic omits the instance folder,
  even though that path remains available in the local collapsed details for
  recovery. Rudder does not attach files, send mail, submit issues, or upload
  evidence automatically. The UI warns against sharing secrets,
  private paths, prompts, command output, `.env`, `config.json`, databases,
  credentials, or private workspace files. Raw details and the instance path
  stay collapsed until requested.

- If the React UI throws during render, the board shows a recovery surface instead
  of unmounting to a blank window. The operator can reload the UI, copy a
  diagnostic, or restart Rudder from Desktop.
- If Electron detects that the renderer process exited, failed to load the main
  frame, or stopped responding, Desktop shows or prompts for recovery instead of
  leaving a dark empty window. Reloading the UI keeps the local runtime running;
  restarting Rudder restarts the owned or attached local startup flow.

## Smoke and isolated runs

For smoke tests or isolated manual runs, override both the shared Rudder home and the Electron shell data root:

```sh
RUDDER_HOME=/tmp/rudder-home \
RUDDER_DESKTOP_USER_DATA_DIR=/tmp/rudder-electron \
RUDDER_LOCAL_ENV=prod_local \
pnpm --filter @rudderhq/desktop smoke
```

`RUDDER_HOME` controls shared Rudder state. `RUDDER_DESKTOP_USER_DATA_DIR`
controls Electron-local state: shell preferences and the instance-keyed Rudder
Browser partition. Browser data remains a distinct partition and is not stored
inside the shell preference files.
Use `RUDDER_ORGANIZATION_WORKSPACE_HOME` when a smoke or manual run needs an
isolated organization workspace root outside the user's Documents folder.

## Validation rules

Use this validation split when changing Desktop behavior:

- Development-shell changes:
  - `pnpm --filter @rudderhq/desktop smoke`
- Packaged boot, local prod startup, portable artifacts, icons, startup migrations, or shared-instance path changes:
  - `pnpm desktop:verify`

Do not rely on `pnpm prod` alone during development.
`pnpm prod` is a convenience wrapper that opens the local packaged app after validation.
The contributor workflow should validate first, then open artifacts only after the packaged smoke path passes.

## Reset

For startup failures, expand the technical details to identify the active
instance. Check the owner, profile, logs and recovery points using the
[Desktop recovery skill](../../.agents/skills/maintainer/rudder-desktop-dev-recovery-maintainer/SKILL.md).
Preserve the existing database, workspace files and browser profile. Reproduce
on a separate disposable instance when a clean start is needed.

Only for an explicitly authorized reset of disposable development data, stop
its runtime, back up anything needed and run `pnpm dev:reset`. Check the
printed root before confirming. The script targets the entire `dev` instance
under the resolved home, even when this checkout normally starts a different
worktree instance. Cancel on any mismatch. Never use it for packaged data.

## Packaging

Desktop packaging uses Electron + electron-builder and currently produces:

- macOS: portable `.zip` containing `Rudder.app`
- Windows: portable `.zip` containing the unpacked Electron app
- Linux: `.AppImage`

The GitHub Actions desktop workflow builds artifacts on all three operating systems. Stable tags under `v*` and canary tags under `canary/v*` publish Desktop artifacts to the matching GitHub Release:

- `Rudder-X.Y.Z-macos-x64-portable.zip`
- `Rudder-X.Y.Z-macos-x64-shell.zip`
- `Rudder-X.Y.Z-macos-arm64-portable.zip`
- `Rudder-X.Y.Z-macos-arm64-shell.zip`
- `Rudder-X.Y.Z-windows-x64-portable.zip`
- `Rudder-X.Y.Z-windows-x64-shell.zip`
- `Rudder-X.Y.Z-linux-x64.AppImage`
- `SHASUMS256.txt`

Before packaging, the workflow rewrites package manifests to the release tag
version. That means canary builds report `0.1.0-canary.N` from the app shell,
the bundled local server, and the packaged `rudder --version` path instead of
falling back to the committed stable base version.

Desktop artifacts are not published to npm. The CLI `start` command resolves
the appropriate GitHub Release asset for the current platform, verifies
`SHASUMS256.txt`, installs the app into a per-user location, and launches it.
The CLI `start --server-only` path deliberately skips this Desktop asset flow
and only prepares the npm-backed CLI/server runtime side.

### Windows Smart App Control compatibility

Smart App Control has no per-application allow rule. When its enforcement state
is `on`, an unsigned Desktop binary can be blocked again after any release
changes its hash. Public `start` therefore reads
`HKLM\SYSTEM\CurrentControlSet\Control\CI\Policy` and automatically selects a
non-native compatibility path on that machine while the Windows release remains
unsigned. It does not write the registry or weaken the policy.

The compatibility path installs the same versioned CLI and server runtime,
keeps the selected local profile and data directory as the persistent local
instance (default `~/.rudder/instances/default/`), creates a per-user
`Rudder.lnk`, runs the local server under the Node executable that
already ran `npx`, and opens `http://127.0.0.1:3200` in the installed Microsoft
Edge `--app` window. A same-version second launch attaches to the existing
runtime; if a native Desktop still owns that runtime, the hidden browser-app
monitor takes ownership after the native runtime exits. When the native
runtime is healthy but its version differs, browser-app refuses the takeover
without sending `SIGTERM`; close the native Desktop and retry after it exits.
Existing native app files and all instance data are preserved.

This is an availability fallback rather than an Electron emulation layer.
It is an un-packaged, loopback-only `local_trusted` client and therefore does
not present the packaged Canary/Stable Desktop Account Gate. It must not be
represented as a packaged Desktop session or used with non-loopback exposure.
Core browser-accessible Rudder workflows remain available; Electron-only native
bridges, including the embedded Rudder Browser and Desktop App Builder runtime,
are withheld. Use `--desktop-mode native` for explicit native Desktop testing,
or `--desktop-mode browser` to force the compatibility path without relying on
policy detection.
On macOS and Windows, `start` prefers the layered `shell` asset when the release
publishes one. Shell assets keep the Electron shell and packaged desktop CLI,
but load the server from the already prepared `~/.rudder/runtimes/<version>`
cache instead of carrying the full packaged server on every Desktop update. The
shell asset is eligible when the exact versioned runtime cache and Rudder-managed
shared PostgreSQL 18.4 payload have been prepared. An operator-owned external
`RUDDER_POSTGRES_BIN_DIR` does not make a shell asset eligible because Finder,
the Windows Start Menu, and other later launches may not inherit that environment
override.
If the shell asset is missing, unchecked, or cannot be downloaded, `start` falls
back to the full portable asset.
Launching a shell asset directly without the matching runtime cache is not a
supported install path; rerun `rudder start` so the CLI can prepare the runtime
cache first, or install the full portable asset.

Desktop shell assets do not bundle a PostgreSQL runtime. Full portable assets
keep a bootstrap PostgreSQL payload for offline first install and recovery, while
normal versioned runtimes reuse the shared managed payload instead of copying
that bootstrap into each runtime directory. Local database startup uses an
explicit operator-provided `RUDDER_POSTGRES_BIN_DIR` first, then the verified payload at
`~/.rudder/runtime-payloads/postgres-18.4/<platform>-<arch>/`, and finally the
server runtime's npm-backed embedded PostgreSQL dependency as a compatibility
fallback. Each `~/.rudder/runtimes/<version>/postgres-18.4` path is a symlink or
Windows junction to that shared payload, preserving older CLI and App rollback
paths without storing another runtime-cache copy. For targeted staging,
setting `RUDDER_DESKTOP_BUNDLE_POSTGRES_RUNTIME=1` prepares the full portable
bootstrap payload under `desktop/.packaged/postgres-18.4/`; that explicit mode
fails when `initdb`, `pg_ctl`, or `postgres` are missing, or when
any of those binaries is not PostgreSQL 18.4. Packaging and runtime selection
also require the complete PostgreSQL `share` resources, including timezone
data, so a partial cache cannot pass staging and then fail during database boot.
Linux release packaging builds PostgreSQL from the official pinned source
archive without `--with-system-tzdata`, so its portable payload keeps both
relocatable initdb templates and the PostgreSQL-owned timezone database instead
of depending on files installed on the CI host.
`desktop/scripts/stage-server.mjs` prepares a disposable packaging workspace with
its own server-rooted lockfile. It preserves the repository's registry package
snapshots, integrity hashes, overrides, and patches, and only relocates workspace
importers and their relative links. The Desktop dependency pins the pnpm CLI used
for a normal hoisted, production, frozen-lockfile, offline install. Run the
repository's frozen workspace install first to populate the shared store.
The legacy hoisted `pnpm deploy` path is deliberately avoided because it disables
lockfile reads and can resolve untested dependency versions while packaging.
Staging never rewrites source manifests or repairs the development install.
The server npm postinstall and Desktop staging both apply the pinned
`embedded-postgres` initdb diagnostics repair to the dependency resolved by the
server and by `@rudderhq/db`, including separate nested copies. The repair accepts
only the exact original or patched wrapper bytes, rejects unknown content and
paths outside the installation, and replaces files without modifying shared
pnpm hardlinks. Workspace installs continue to use the root pnpm patch; published
server packages carry the repair themselves because ordinary npm installs do
not apply that workspace configuration. Packaged server verification also checks
the repaired bytes before accepting the artifact.
The staged production server is then reduced to its reachable runtime dependency
graph. Optional peer build/test tools, declarations, source maps, package test
fixtures, and built Rudder workspace sources are excluded. The title generator
ships only its used `o200k_base` tokenizer encoding. When the full portable
bootstrap PostgreSQL payload is present, the matching npm platform binary is
also omitted; non-portable staging retains that package as the startup fallback.
Shell artifacts remove the server runtime entirely and rely on the prepared
versioned runtime cache. macOS portable and shell ZIPs disable resource forks, extended
attributes, quarantine metadata, and ACL metadata so archives do not accumulate
`__MACOSX` or AppleDouble entries.
The macOS archives use zlib level 1 to keep portable and shell creation within
the release job's 25-minute budget. Archive creation logs its start and elapsed
time. Release Desktop jobs restore the qualification Cargo dependency cache for
the explicit target; the four versioned native helpers still rebuild after the
release version is applied, and the foundation executable still comes from the
exact-source qualification artifact.
Downloaded Desktop assets are cached under `~/.rudder/desktop-assets/` by
SHA-256 checksum so repeated installs or retries can reuse an already verified
portable asset instead of downloading the full release again.
After a successful start or update, Rudder prunes old Desktop asset cache
entries while protecting the just-resolved asset and one recent previous asset.
The asset cache is reconstructable from GitHub Releases and is separate from
installed app files and instance data.
PostgreSQL payload cleanup is separately gated on a successful shared-payload
cold start and `/api/health`. Live runtime descriptors protect payloads they
still reference. A cross-process lifecycle lock serializes packaged runtime
resolution and descriptor publication with cleanup, while each runtime's
install lock protects metadata, compatibility-link, and fallback-package
changes. Incomplete runtime directories are removed only after a grace period
and only when no install lock or live descriptor protects them. Payload
retention keeps PostgreSQL 18.4, one recent previous PostgreSQL version for 14
days, and every version referenced by a live runtime.
The current Desktop channel is an unsigned portable alpha. Windows Smart App
Control enforcement uses the browser-app compatibility path instead of asking
the operator to disable the policy. Signed/notarized installer distribution can
be restored after Apple and Windows code signing are available.

Packaged Desktop checks for updates on startup against GitHub Releases. The
local Desktop update channel defaults to stable, so update checks compare
against the latest stable release unless the operator enables canary updates in
Settings > General. With canary enabled, startup, menu, and About-page checks
compare against the latest canary release. Beta prereleases are ignored; if a
newer matching release exists, the app prompts the user to update.
Checks bypass the HTTP cache. If the GitHub REST API is unavailable or
rate-limited, Desktop reads the releases page and each candidate's expanded
asset inventory. Both the platform package and `SHASUMS256.txt` must be present
before a release is offered. A failed newer asset lookup cannot establish that
the installed version is current; retrying the check can recover without
changing the update channel.
Manual checks replace the previous comparison and check-result notification,
so retrying cannot leave an obsolete Download action or failure toast visible.
When the operator chooses Update, Desktop starts the bundled CLI
`start --no-cli` replacement flow for the discovered version. That flow prepares
the matching server runtime cache, downloads the preferred shell asset when
available or the full portable fallback otherwise, verifies `SHASUMS256.txt`,
requests the running Desktop shell to quit, replaces the per-user app, refreshes
launchers, and reopens Rudder. Running Agent Runs across every organization in
the local instance delay replacement; queued or terminal close-out records do
not require a destructive Stop Runs decision.

Desktop update children prepare the exact target runtime on a best-effort
90-second budget. The budget covers npm installation and platform repair,
runtime lock waits, and PostgreSQL payload download and validation. A timeout or
preparation failure remains an active update state and continues with the full
portable asset. Ordinary `rudder start` runtime preparation remains strict and
still reports these failures instead of silently falling back.

Silent automatic updates attempt the shell asset only when the authenticated
release policy authorizes both the shell and the full fallback for the exact
version and architecture. The prepared asset kind is persisted with the staged
candidate and remains bound to its asset name, checksum, and release digest at
apply time. Legacy staged candidates without an asset kind are treated as full.

The main process performs the initial and final running-work checks through
Electron's session-backed `defaultSession.fetch`, including credentials. The
Node global `fetch` has no cookie jar, so using it for `/api/orgs` or live-run
inspection makes an authenticated Desktop appear anonymous and strands the
update with a `401 Unauthorized`. `createDesktopQuitFlow` requires the
session-backed fetch at every call site, and the Electron smoke test must prove
that an anonymous request is rejected while the session-backed request reaches
both protected paths.

During an in-app update, Desktop shows a compact bottom-right update status card
with structured progress from the bundled CLI. Byte-backed downloads may show a
determinate percentage; release resolution, checksum verification, active-run
waiting, replacement preparation, and relaunch are shown as phase status rather
than fake percentages. Accepting Update is sufficient intent to finish the
replacement: after the release asset is downloaded and verified, Desktop
refreshes instance-wide running blockers and applies automatically when none
remain. While waiting, the card names the blocking organization and agent and
keeps force-stop as an explicit secondary action. If the CLI's final update-quit
check discovers a run that started after Electron's ready-time query, Desktop
refreshes that run's identity, keeps retrying failed inspections, and allows the
same force-stop escalation without restarting the update. Settings > About can
show the same update session as a denser phase-by-phase diagnostic panel for
debugging or validation.

Desktop-selected `RUDDER_POSTGRES_BIN_DIR` values are internal runtime wiring,
not operator configuration. Paths inside either the app resources or Rudder's
versioned runtime cache are treated as managed, including values inherited from
older shells that predate the managed marker. The updater preserves a complete
managed payload so it can stage the target runtime cache, clears an incomplete
managed value, and the restarted shell selects the matching target payload.
Explicit operator-provided PostgreSQL paths outside Desktop-managed resources
remain unchanged.

The target `@rudderhq/server` package also carries a narrowly scoped
post-install compatibility bridge for already-published Desktop updaters. Before
an older bundled CLI validates the target runtime, the bridge adds the legacy
`share/timezone` alias when a Rudder-managed PostgreSQL payload uses the official
`share/postgresql/timezone` layout. It scans only payloads inside the effective
Rudder home, is idempotent, and never changes an operator-provided external
PostgreSQL directory. This target-owned bridge is required because a fix inside
the new Desktop binary cannot help an older updater that fails before replacing
the app.

Release validation for an update/runtime compatibility change must cover every
published updater contract generation that can reach the target release. At a
minimum, keep fixtures for the previous stable validators and any prerelease
validator that introduced a stricter payload contract, then run a real
installed-old-version to candidate update drill on the available platform.
Fresh-install smoke proves the target installer only; it is not a substitute
for the old updater executing the migration.

This is a layered asset replacement path, not a binary-delta patcher. Fresh
installs still download the server runtime and a Desktop app, but routine
macOS/Windows Desktop updates avoid redownloading the server runtime when the
release provides a shell asset and the matching runtime cache has already been
prepared.
