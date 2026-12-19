# Publishing to npm

Low-level reference for how Rudder packages are prepared and published to npm.

For the maintainer workflow, use [doc/engineering/RELEASING.md](RELEASING.md). This document focuses on packaging internals.

## Current Release Entry Points

Use these scripts:

- [`scripts/release.sh`](../../scripts/release.sh) for canary and stable publish flows
- [`scripts/create-github-release.sh`](../../scripts/create-github-release.sh) after pushing a stable tag
- [`scripts/rollback-latest.sh`](../../scripts/rollback-latest.sh) to repoint `latest`
- [`scripts/build-npm.sh`](../../scripts/build-npm.sh) for the CLI packaging build
- [`scripts/collect-desktop-release-assets.mjs`](../../scripts/collect-desktop-release-assets.mjs) to normalize desktop portable asset names for GitHub Releases
- [`scripts/publish-github-release-assets-immutable.mjs`](../../scripts/publish-github-release-assets-immutable.mjs) to publish byte-identical GitHub binaries and the checksum completion marker in separate phases
- [`scripts/mirror-desktop-release-to-cos.mjs`](../../scripts/mirror-desktop-release-to-cos.mjs) to copy and verify frozen Desktop assets in Tencent COS with OIDC/STS credentials

Rudder no longer uses release branches or Changesets for publishing.

## Why the CLI needs special packaging

The CLI package, `@rudderhq/cli`, imports code from workspace packages such as:

- `@rudderhq/server`
- `@rudderhq/db`
- `@rudderhq/shared`
- adapter packages under `packages/agent-runtimes/`

Those workspace references are valid in development but not in a publishable npm package. The release flow builds a publishable CLI bundle from the committed semver metadata, and only rewrites versions temporarily for canary prereleases.

## Server Foundation Payload

The CLI release consists of `@rudderhq/cli` and six native platform packages.
The CLI pins the platform packages to its exact version through npm optional
dependencies. npm selects the matching OS and CPU on macOS, Windows, or glibc
Linux with glibc 2.35 or newer. CI loads both Linux architectures on the 2.35 baseline and checks their ELF version requirements. Each platform package exports its prebuilt binary at `./executable`.
The qualification build produces `<artifact-root>/<target>/rudder-cli[.exe]`
beside the server artifacts. Release packaging checks its machine type,
stages it in the corresponding platform package, and tests a normal npm
installation against the candidate tarballs before promotion. Set up npm
publishing authorization for each new platform package before its first release.

The npm package and the default `rudder --version` report the release version,
including any canary suffix. The prebuilt `rudder-cli --version` and its MCP
`initialize` response report the Cargo version from the qualified source.
For example, npm `0.7.25-canary.0` can ship the qualified `0.7.25` executable.
Promotion preserves those same executable bytes.

The published `@rudderhq/server` package includes its generic Rust foundation
payloads under `resources/native/<target>/`. This six-target npm set is
independent of the smaller Desktop packaging matrix:

- `aarch64-apple-darwin/rudder-server-foundation`
- `x86_64-apple-darwin/rudder-server-foundation`
- `aarch64-unknown-linux-gnu/rudder-server-foundation`
- `x86_64-unknown-linux-gnu/rudder-server-foundation`
- `aarch64-pc-windows-msvc/rudder-server-foundation.exe`
- `x86_64-pc-windows-msvc/rudder-server-foundation.exe`

For local development, the server package's `dev` and `build` lifecycle hooks
run Cargo before staging the current host executable. Cargo's incremental
freshness checks apply, and `CARGO_TARGET_DIR` is honored for shared caches.
Installing an already-built npm package does not invoke Cargo. Because npm
tarball extraction can normalize executable files to mode `0644`, the package's
postinstall restores execute bits on the current Unix host binary before
running the existing PostgreSQL compatibility hook. It does not compile or
download Rust assets; a missing foundation payload remains a startup error.

Release packaging supplies a complete, immutable artifact root with this
layout:

```text
<artifact-root>/<target>/rudder-server-foundation[.exe]
```

Stage and validate all six assets without compiling Rust:

```sh
RUDDER_SERVER_FOUNDATION_ARTIFACT_DIR=/path/to/artifacts \
  pnpm --filter @rudderhq/server run stage:native
```

The `prepack` hook requires the same artifact directory, validates every file's
executable format and target architecture, stages it under `server/resources`,
and verifies all six packaged files have executable mode on Unix before
preparing the UI assets. `resources` is explicitly included by the server
package's npm `files` whitelist, including the generated native payloads.

## `build-npm.sh`

Run:

```bash
./scripts/build-npm.sh
```

This script:

1. runs the forbidden token check unless `--skip-checks` is supplied
2. runs `pnpm -r typecheck`
3. bundles the CLI entrypoint with esbuild into `cli/dist/index.js`
4. verifies the bundled entrypoint with `node --check`
5. rewrites `cli/package.json` into a publishable npm manifest and stores the dev copy as `cli/package.dev.json`
6. copies the repo `README.md` into `cli/README.md` for npm metadata

After the release script exits, the dev manifest and temporary files are restored automatically.

## Package discovery and versioning

Public packages are discovered from:

- `packages/`
- `server/`
- `cli/`

`ui/` is ignored because it is private.

[`scripts/release-package-map.mjs`](../../scripts/release-package-map.mjs) is used to discover public packages and, when needed for canary publishes or Desktop release builds, to rewrite release payload versions. It:

- finds all public packages
- sorts them topologically by internal dependencies
- rewrites each public package version to the target canary prerelease version
- rewrites internal `workspace:*` dependency references to the exact target canary version
- updates the private Desktop package manifest so Electron `app.getVersion()` and portable asset names use the same target version

Stable releases do not rewrite versions. They publish the committed workspace semver directly.

Canary rewrites are temporary. The working tree is restored after publish or dry-run.
The lower-level `set-publish-version` command is guarded because it rewrites
source manifests into their publish shape. Use `set-version` for normal
development version alignment; only release automation should call
`set-publish-version <version> --allow-source-mutation`.

Canary releases cannot reuse a stable base after that base is public. If
`X.Y.Z` exists as an npm stable package version or remote git tag `vX.Y.Z`,
`scripts/release.sh canary --print-version` and the real canary publish path
fail with instructions to commit an explicit base bump first, for example
`0.2.2 -> 0.2.3`. This keeps Desktop update checks aligned with semver:
`X.Y.Z` remains newer than `X.Y.Z-canary.N`, so post-stable canaries must move
to the next base to be visible as updates to stable users.

`scripts/release.sh <channel> --preflight` performs these version, existing-tag,
existing-npm-version, and stable-notes checks without installing dependencies
or building the workspace. Stable preflight additionally requires matching
English and Chinese public changelog entries. GitHub release automation runs it
before expensive work, then promotes the verified changelog from the immutable
stable tag to `docs.rudderhq.dev` after a separately confirmed docs deployment.
The public entries are product communication: they require a short user-facing
summary, locale-appropriate headings, and only non-empty categories. CI,
workflow, branch, source-locking, approval, and deployment mechanics belong in
maintainer records rather than the public changelog.
After both the stable and public changelog deploy succeed,
`scripts/prepare-next-release.mjs` idempotently proposes the next patch base on
`codex/release-vX.Y.Z` with one maintenance commit and a PR.
That handoff also records the next version's migration compatibility declaration
from the published stable tag, so the next automatic Canary is release-ready.
Release explicitly dispatches Test for that exact SHA because `GITHUB_TOKEN`
PR creation does not trigger normal PR checks. Merge through protected `main`
after required checks pass, then verify the merged commit's CI.

## Version formats

Rudder uses committed semver:

- stable: `X.Y.Z`
- canary: `X.Y.Z-canary.N`

Examples:

- stable: `0.1.0`
- canary: `0.1.0-canary.2`

## Publish model

### Canary

Canaries publish under the npm dist-tag `canary`.

Example:

- `@rudderhq/cli@0.1.0-canary.2`

This keeps the default install path unchanged while allowing explicit installs with:

```bash
npx @rudderhq/cli@canary onboard
```

### Stable

Stable publishes use the npm dist-tag `latest`.

Example:

- `@rudderhq/cli@0.1.0`

Stable publishes do not create a release commit. Instead:

- package versions are read from the chosen source commit
- packages are published from the chosen source commit
- git tag `vX.Y.Z` points at that original commit
- portable desktop assets are built, verified, and attached to the matching
  GitHub Release by `.github/workflows/release.yml`
- when the manual Release input `mirror_cos` is explicitly `true`, the same
  bytes are mirrored under `releases/<slash-preserving-tag>/<asset>` in Tencent
  COS before GitHub `SHASUMS256.txt` becomes visible; the default `false` path
  publishes the GitHub checksum marker directly without contacting Tencent COS

The primary user install path is:

```bash
npx @rudderhq/cli@latest start
```

The `start` command checks npm for newer CLI releases, uses npm for the
persistent CLI, and chooses between Tencent COS and GitHub for the per-user
portable desktop app. GitHub Release `SHASUMS256.txt` is always downloaded as
the trust root. COS timeout, missing objects, interrupted streams, corrupt
content, or SHA-256 mismatch falls back to GitHub. Desktop binaries are
intentionally not published to npm.

The COS mirror is an optional release surface, enabled only by the explicit
`mirror_cos: true` workflow input; it is not an independent release authority.
Gitee, GitCode, or AtomGit Releases may be added as community
mirrors, but they are not suitable for the optional COS mirror gate: when that
gate is explicitly selected, the workflow needs object-scoped OIDC/IAM,
immutable create semantics, exact anonymous reads while listing stays denied,
bounded billing alerts, and deterministic post-upload byte verification.
General source-hosting Release endpoints may impose platform rate limits or
anti-abuse behavior that makes unattended installation unpredictable.

For server or headless installs, the same npm CLI exposes a server-only path:

```bash
npx @rudderhq/cli@latest start --server-only
```

This path uses npm for the persistent CLI and server runtime cache, but does
not resolve, download, install, or launch GitHub Release Desktop assets.

`npx @rudderhq/cli@latest <command>` and `rudder <command>` are the same command
surface once they resolve to the same CLI version. Public docs use the `npx`
form for first-run setup; installed users can run `rudder start` directly.

## Trusted publishing

The intended CI model is npm trusted publishing through GitHub OIDC.

That means:

- no long-lived `NPM_TOKEN` in repository secrets
- GitHub Actions obtains short-lived publish credentials
- trusted publisher rules are configured per workflow file
- publish jobs use `pnpm publish` so that `publishConfig` overrides (including
  `exports`) are applied correctly; pnpm remains the workspace build and install
  tool

See [doc/engineering/RELEASE-AUTOMATION-SETUP.md](RELEASE-AUTOMATION-SETUP.md) for the GitHub/npm setup steps.

## Rollback model

Rollback does not unpublish anything.

It repoints the `latest` dist-tag to a prior stable version:

```bash
./scripts/rollback-latest.sh 0.1.0
```

This is the fastest way to restore the default install path if a stable release is bad.

## Related Files

- [`scripts/build-npm.sh`](../../scripts/build-npm.sh)
- [`scripts/generate-npm-package-json.mjs`](../../scripts/generate-npm-package-json.mjs)
- [`scripts/release-package-map.mjs`](../../scripts/release-package-map.mjs)
- [`cli/esbuild.config.mjs`](../../cli/esbuild.config.mjs)
- [`doc/engineering/RELEASING.md`](RELEASING.md)
