# Partial Release Recovery

Start by building a surface ledger:

```text
source SHA:
npm packages/dist-tags:
git tag:
GitHub Release:
Desktop assets/checksum:
production docs:
install smoke:
next-version handoff:
```

Repair from the first missing surface without repeating immutable successes.

## Common Cases

### Stable npm published, tag, Release or Desktop files missing

Read back the locked source, matching tag (if present), published package
versions and the original candidate manifest. For an authorized repair,
dispatch the unified Release with all four inputs.

| Input | Value |
| --- | --- |
| `source_ref` | Locked full 40-character commit SHA |
| `dry_run` | `false` |
| `resume_missing` | `true` |
| `candidate_run_id` | Numeric ID of the run that built the verified candidate |

Reuse the original immutable bytes. Verify the candidate, checksums and any
existing assets before filling gaps. Never republish npm, move an existing tag
or rebuild missing binaries. If the candidate is unavailable, expired or
mismatched, report the blocker and preserve the published state. This stable
dispatch cannot repair a canary.

### Docs promotion failed

Treat stable as partial. Repair or rerun docs for the same immutable tag. Do not
republish npm. Verify the immutable docs marker and public changelog before
advancing the next version.

### Dist-tag wrong

Verify which complete immutable version should own the tag. Use the repository
dist-tag workflow when local npm auth is unavailable. Recheck after any
in-progress Release workflow finishes because it may overwrite the repair.

### GitHub lookup returns `403`

Anonymous API rate limiting can resemble a missing Release. Check authenticated
`gh release view`, rate limits, and direct asset state before changing release
objects or npm tags.

### Canary title/flags wrong

Edit the existing Release to the clean version title and prerelease state; do
not republish or recreate npm.

### Public `npx` install fails

Resolve npm dist-tags, exact tag, Release assets, checksums, API rate limiting,
cache behavior, extraction, symlinks, quarantine, and minimal launch in that
order. Use isolated HOME/cache/prefix/output/install directories and
`--prefer-online`. A dry-run is supporting evidence only.

### Concurrent canary already published the version

Classify as a concurrency incident. Verify current npm/tag/Release state and
the locked stable source. Do not infer that the stable source is invalid or
chase a newer `main`.

## Recovery Completion

Re-read every ledger surface after repair and list anything still capable of
overwriting the recovered state, including in-progress workflows.
