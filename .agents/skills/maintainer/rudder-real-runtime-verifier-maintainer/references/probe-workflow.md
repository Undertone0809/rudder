# Probe Workflow

Use this reference for real local runtime verification setup and probe design.

## Source Of Truth

Resolve the requested instance from its runtime descriptor. Set
`RUDDER_API_URL` to the verified **origin without /api** for this script.
Check `GET /api/health` against that origin and record instance ID, owner,
deployment mode, version and auth readiness. If the target is unclear, stop
before writing. Mock results cannot establish real runtime behavior.

## Disposable Data

Prefer public APIs to create proof data:

- organization
- agent with target runtime and model
- issue assigned to the agent
- wakeup run or issue-assignment run

Keep identifiers in the mutation ledger. Do not silently delete evidence data
unless the user asks for cleanup.

## Probe Script Pattern

`scripts/real-local-rudder-tools-runtime-probe.mjs` immediately creates records,
invokes a provider and relaxes permission checks for Claude and OpenCode.
Use it only on an authorized disposable instance with isolated credentials,
workspace and data, and only when those permissions and cost are in scope.
For narrower authority, use a permitted workflow or report the missing proof.

Treat its JSON verdict as a starting point. It can inspect only an initial log
segment and accept final text as a signal. Check the complete structured tool
calls, arguments, results and fallback paths, then read back any expected
state change. Missing evidence leaves the corresponding claim unverified.

## Minimum Commands

Tool availability:

```bash
RUDDER_API_URL="${RUDDER_API_URL:?set the verified disposable origin}" node scripts/real-local-rudder-tools-runtime-probe.mjs \
  --runtime=<runtime> \
  --model=<model> \
  --timeout-ms=180000
```

Issue workflow:

```bash
RUDDER_API_URL="${RUDDER_API_URL:?set the verified disposable origin}" node scripts/real-local-rudder-tools-runtime-probe.mjs \
  --runtime=<runtime> \
  --model=<model> \
  --issue-workflow \
  --timeout-ms=240000
```

Rerun a failed runtime with one alternate known-good model only when the goal is
to separate provider/model failure from adapter failure. Keep both results.

## Proof Levels

- `availability`: one tool like `rudder_agent_me` worked.
- `workflow`: representative work loop completed with persisted effect.
- `manifest`: every exposed tool is listed with schema/metadata and identity
  boundary checked.
- `full execution`: each in-scope tool was executed with verified results. Report skipped tools and representative samples separately.

Do not call `availability` proof a full workflow pass.

