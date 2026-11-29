---
title: Faster CI feedback and release qualification
date: 2026-11-29
kind: implementation
status: in_progress
area: deployment
entities:
  - release_automation
  - desktop_release
  - version_handoff
related_plans:
  - 2026-07-22-release-pipeline-latency.md
  - 2026-08-13-unified-release-ci.md
supersedes: []
related_code:
  - .github/workflows/ci.yml
  - .github/workflows/release.yml
  - scripts/ci-impact-plan.mjs
  - scripts/run-vitest-projects.mjs
  - scripts/smoke-public-install.mjs
commit_refs: []
updated_at: 2026-11-29
---

# Faster CI feedback and release qualification

## Baseline

The docs analytics change in [PR #409](https://github.com/Undertone0809/rudder/pull/409)
ran 18 jobs on both its PR and an identical merged source tree. The
[PR run](https://github.com/Undertone0809/rudder/actions/runs/46151376038)
took 63 minutes, the [main run](https://github.com/Undertone0809/rudder/actions/runs/46152074816)
took 83 minutes, and the docs job took about two minutes. The PR planner
classified two scripts as unknown. Main pushes always select the full profile.

The [v0.7.24 release](https://github.com/Undertone0809/rudder/actions/runs/44926765501)
took about an hour after 56 minutes of main qualification. The initial public
install run saw a 404 downloading a tarball whose package version was already
visible. The failed install jobs passed on rerun.

## First change

Route the exact docs tooling exercised by the docs job to docs qualification.
Run the analytics regression suite in that job. Collect both paths of a move
so moving a runtime file into documentation keeps the runtime impact visible.
Replay #409 and mixed docs plus native, database, and unknown paths through the
planner. Main, merge queue, exact-source qualification, and release admission
continue to use their existing profiles in this change.

## Subsequent changes

1. Profile bounded UI, server, and CLI PRs. Add focused functional checks where
   the affected route only typechecks. Partition the full Linux server suite
   across runners using historical durations and retain its per-file profile
   and database isolation.
2. Introduce fast main integration and select an immutable main SHA for full
   candidate qualification. Select a canary on demand or at most daily when
   product changes are pending. Track the cumulative product diff from the
   last successful candidate so a later docs-only push cannot hide an earlier
   product change. Keep the exact-source, native artifact, migration, and
   final package gates for releases.
3. Make npm readiness check the actual release tarballs. Retry transient
   registry availability failures within a bounded window and keep the real
   clean install on all current platforms. Reuse the validated candidate
   for promotion and retries. Reduce repeated builds and artifact transfers,
   then narrow serialization to operations that share publication state.
   Verify versions and tags under that lock.

Track median and 90th-percentile elapsed times for PR update to result,
selected main SHA to verified candidate, and candidate promotion to passing
public install. Initial PR targets are five minutes for docs and fifteen
minutes for bounded feature changes. Record queue time and job time for each
sample. A local planner replay establishes routing, while hosted run timings
are required to evaluate those targets.
