# Rollback

Rollback changes npm `latest` to an already published consistent version. It
does not unpublish packages, rewrite stable tags, or erase canary history.

## Procedure

1. Read the public package map from the target stable Git tag. Verify the
   target version exists for every package in that map before the first
   dist-tag change. A rollback to a release preceding native CLI packages
   leaves the newer platform packages outside its package map.
2. Verify the target GitHub Release and Desktop assets are complete enough for
   the user-facing install path.
3. Dry-run:

```bash
./scripts/rollback-latest.sh X.Y.Z --dry-run
```

   The manual `npm-dist-tag.yml` workflow accepts the same version and a
   destination dist-tag. Its dry-run uses the same tagged package map and
   registry preflight. Stable releases resolve `vX.Y.Z`, and canaries
   resolve `canary/vX.Y.Z-canary.N`.

4. Under explicit rollback authority, execute:

```bash
./scripts/rollback-latest.sh X.Y.Z
```

5. Verify `latest` across the complete package map, direct GitHub Release
   assets, and an isolated user-facing install.
6. Report the previous version, rollback target, unchanged tags/Releases, and
   the required fix-forward version.

If local npm authentication is unavailable, use the repository dist-tag
workflow rather than pretending the local shell can repair state.

## Boundaries

- Do not roll back by npm unpublish.
- Do not retarget a stable tag.
- Do not move only `@rudderhq/cli` while leaving dependent packages inconsistent.
- Do not call rollback successful until the public install path resolves the
  intended version.
