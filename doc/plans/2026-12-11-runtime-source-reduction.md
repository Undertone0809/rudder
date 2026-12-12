---
title: Reduce Rudder runtime source without changing supported behavior
date: 2026-12-11
kind: implementation
status: in_progress
area: developer_workflow
entities:
  - backend_authority
  - runtime_lifecycle
related_plans:
  - 2026-10-16-rudder-rust-backend-retirement.md
related_code:
  - native/crates/native-process-transport/src/strict_json.rs
  - server/src/services/workspace-backup-v2.ts
  - ui/src/components/MarkdownEditor.parts.tsx
commit_refs: []
updated_at: 2026-12-12
---

# Outcome

Reduce checked-in, first-party runtime implementation by 40% while preserving
current behavior. Use protected main at
`7c795787e23025976e7bfef319a1736f5dc1babe` as the comparison snapshot. It
contains 698,641 nonblank runtime-source lines. The target is at most 419,184
lines, a net reduction of at least 279,457.

| Source group | Baseline nonblank lines |
| --- | ---: |
| Native | 226,937 |
| UI | 202,025 |
| Server and bundled skills | 149,900 |
| Workspace packages | 59,109 |
| Desktop | 29,810 |
| CLI | 25,840 |
| Identity | 5,020 |

Count source files rather than repository bytes. Exclude standalone tests,
fixtures, examples, schema migration history, checked-in codegen and build
tooling. Mixed Rust modules include inline test lines in the denominator. No
credit for deleting verification, stripping comments, packing statements,
converting source to generated output, or moving implementation out of the
counted paths. Check for these changes in every diff.

Run from the repository root to compare any two committed trees. Omit the
second argument to measure the tracked working tree.

```sh
python3 - 7c795787e <<'PY'
import collections, re, subprocess, sys

roots = 'cli desktop identity native packages server ui'.split()
runtime = re.compile(r'^(cli/src/|desktop/src/|identity/src/|native/(?:bins|crates)/|packages/[^/]+/(?:src/|[^/]+/src/)|server/(?:src/|resources/bundled-skills/)|ui/(?:src/|public/))')
source = re.compile(r'\.(?:[cm]?[jt]sx?|rs|css|scss|py|sh|swift|c|h|cpp|html)$')
exclude = re.compile(r'/(?:__tests__|__fixtures__|tests?|fixtures|examples|e2e|migrations|contract-shards)/|\.(?:spec|test|generated)\.|_tests?\.rs$')
for ref in ([sys.argv[1]], sys.argv[2:3]):
    rows = subprocess.check_output(['git', 'grep', '-I', '-c', '-z', '-e', '[^[:space:]]', *ref, '--', *roots])
    totals = collections.Counter()
    for row in rows.splitlines():
        name, count = row.decode().split('\0')
        if ref:
            name = name.split(':', 1)[1]
        if runtime.search(name) and source.search(name) and not exclude.search(name):
            totals[name.split('/', 1)[0]] += int(count)
    print(ref[0] if ref else 'working tree', dict(sorted(totals.items())), sum(totals.values()))
PY
```

# Integration accounting

The batch measurements below isolate the changes made by this work. While
the fourth batch was under review, independent PR #480 added 12 runtime
lines to main, bringing the integration base to 689,717 at `51f0b1072`.
That change affects the absolute size of the merged tree. It contributes
no deletions to these batches. Remeasure the actual main tip against the
original baseline for the remaining target after each merge.

# Reduction order

1. Delete unreferenced duplicate modules after checking static, dynamic,
   test, build, and packaging consumers. Consolidate identical implementations
   that are reached at runtime, preserving each public entry and error mapping.
2. Unify larger subsystems only after recording their divergent behavior in
   executable tests. Candidates include rich-reference normalization, run
   transcript projection, and shared setup in provider adapters. Rank them by
   independently measured net deletion, not by how large their source files are.
3. Retire duplicate Node/Rust implementations when all supported entries use a
   single owner and the exact replacement is verified. Source startup,
   explicit Node ingress, Desktop, installed CLI and Docker are distinct
   entries. Existing fallback, DB history, off modes, public APIs and CLI/MCP
   compatibility cannot disappear as a side effect of counting lines.

The Rust migration is necessary to realize some of the larger reductions but
cannot reach 40% by itself. The full baseline outside Rust and UI is only
269,679 lines, including a substantial amount of active functionality.
Exact-clone cleanup is a first batch, not a forecast for the whole goal.

# Parity gates

- Per batch, list live entry points and the most likely parity breaks. Keep
  the same tests at the public boundary. Exercise organization isolation,
  unauthorized use, errors and recovery wherever those are relevant.
- On a default-owner change, prove direct execution and a native dependency
  failure without changing the existing failure/fallback contract. Preserve
  database upgrade, backup/restore, restart and cleanup behavior.
- Verify affected dev and packaged entry points where required. Record
  candidate identity, checks, net reduction and outstanding limits. Use
  section 9.1 of AGENTS.md to decide stage and final review depth.
- Stop a slice at a missing parity gate rather than weakening the checks.
  The overall goal is not complete until the measured target and supported
  behavior are both verified.

# First batch stage review

- Rust protocol decoding: independent reviewer `/root/native_review`
  returned stage accept on the native diff with SHA-256
  `079d73e94e3ba564b53279053d5145bb1e646ef7d8eb2f93ec306fa1bedb1c16`.
  Four equivalent visitors become one, with frame/resource limits, parser
  errors, provider validation and transport cleanup kept at their callers.
- UI reachability: independent reviewer `/root/scope_review` returned stage
  accept on the five removed orphan modules and the Markdown helper trim.
  The active Agent Detail, Issue Detail, sidebar and editor modules are
  byte-identical to the base, including rendered code paths.
- Workspace backup compatibility: independent reviewer `/root/scope_review`
  returned stage accept on base source SHA-256
  `342d12134309b3e7bd54651a9e1c619cb8dbf90abbc8f4f6473cd287cb6b5d46`
  and candidate source SHA-256
  `7a558a2163f57cf34188e6254f35c4040cb44ea83ad05c829072cacd63a035a2`.
  Only test-only buffered paths were removed. The retained Node file-backed
  compatibility path, Rust archive operator, publication/fallback policy,
  archive integrity, and organization fences are unchanged. Tests exercise
  the retained writer and reader and retain prior public scenarios.

These are stage reviews, not black-box acceptance or release approval.

The first batch measures 694,409 nonblank runtime-source lines, down 4,232
from the baseline (0.606%). UI accounts for 3,920, native for 179, and
workspace backup for 133. The 40% target still needs another 275,225 net
lines at this checkpoint.

# Second batch stage review

The Markdown renderer and Run transcript changes share data normalization
across the browser and Node callers. Review `/root/skill_packaging` accepted
the following source identities relative to `65d5281196`.

| Reviewed source | Base SHA-256 | Candidate SHA-256 |
| --- | --- | --- |
| `server/src/services/chat-inline-annotation-rendering.ts` | `7dce585c7a78b8ea9a3e7db2296adb9fa057f4e0c71209a509d0d314981139c8` | `6c59730504848a60e9d114c61135cb31bd394c2c7f6f1e0e3c2cefdbaacf6f3d` |
| `packages/run-intelligence-core/src/loaders/rudder.ts` | `533ea3e6d4fe008434d0296061a4ffac2cd4ff87f5fea36a36b36fbaf520cff6` | `058f0bc177623a4f97449cb9c2abd448705df3c329cec48abcf7e3d5baa09f63` |

The reviewer matched full renderer outputs on 40 paired cases and verified
that the CLI retains its lazy timestamp fallback. The removal of the unused
CLI benchmark implementation and retired Identity auth modules was also
accepted at this stage. Public CLI help and the existing source-checkout
diagnostic passed through the actual CLI process.

Review `/root/native_consolidation` accepted the shared Rust JSON arena.
The reviewed SHA-256 is
`c5b8c17bc7943c22edbf70970aa0bec5f01af62bb37cd803425d8763305297d2`
over the relative path, a NUL, file bytes, and a NUL for each of these files
in order.

1. `native/crates/d1-persistence/src/legacy_read_json.rs`
2. `native/crates/d1-persistence/src/legacy_read_json/arena.rs`
3. `native/crates/d1-persistence/src/request_reads/redaction.rs`
4. `native/crates/server-foundation/src/run_reads/redaction.rs`

Independent source comparison matched 74,613 outputs or errors including
deep JSON, mixed escape bytes, paired and unpaired UTF-16, duplicate keys,
prototype opacity, and username masking. Request, Approval, Activity, and
Run boundaries retain their original caller-specific projection rules.

The second batch reduces tracked nonblank runtime source by 4,281 lines,
from 694,409 to 690,128. Cumulative reduction from the original baseline is
8,513 lines (1.218%). Another 270,944 net lines would meet the same 40% target.

# Third batch stage review

The Rust ingress read families share their bounded request body collector and
public identity setup. The permit lives through response construction. The
existing caller-specific request ordering, response payloads, authorization
and query transactions remain at their entry points. Stage reviewer
`/root/native_consolidation` accepted the following SHA-256 over sorted paths,
each followed by a NUL, its contents and a NUL.

```text
0444303d30b74271e460dd02d97367753688c54200b7fe37a979d28547f7f1ae
```

The reviewed ingress tests passed 160 ordinary cases and seven public HTTP
cases against migrated PostgreSQL. The acceptance packet includes direct
Approval, body boundary and error precedence, access denial, admission queue
recovery, and database outage and recovery.

Organization Portability and Skill file loading share the richer existing
parser with explicit input modes. Package Markdown retains its newline
handling and the Skill reader retains its block scalars and body trimming.
Stage reviewer `/root/skill_packaging` accepted the following source hashes
and matched 165 directed parser results to the original callers. The final
candidate passed 73 existing focused server cases.

| Reviewed source | Base SHA-256 | Candidate SHA-256 |
| --- | --- | --- |
| `organization-portability.package.ts` | `775e10da88736024da3e40b919b7293f0bbad279f44db056f75f5c1a2052d919` | `c70df2683a087b30187bacce0d5ebb38f19e2ecd0ebb7f3f7df91808f1312b9e` |
| `organization-skills.sources.ts` | `019c246302eb575b70150b39a07818a74da1c0d99a07e30d38ee21d235fe85cf` | `2afd1e8c2942f6fbe2b563f9cebb2d7ad5e46e5191f38254fa7ae5c5d8e487cc` |

The Library file browser and integrated sidebar share their Create, Rename,
and Delete dialogs. Their existing parent state, permissions, and mutations
drive the same controls. Create and Rename require a valid name. Delete
identifies the selected entry and preserves the workspace warning. Each
dialog preserves the primary action, Cancel, close, pending, and reopen
behavior for that operation. Stage review `/root/source_reachability` approved
the three UI files at SHA-256
`fd13027978305d51b046cecf900fd9b6f288a5b7723b36c654dd230cd92ed1ba`,
and verified that compiled Tailwind CSS was byte-identical. Acceptance
covers the desktop sidebar and constrained inline browser, the name
validation and mutation retry, and orphaned workspace confirmation.

The third batch reduces 690,128 to 689,705 nonblank runtime-source lines.
The 423-line net reduction includes 224 native, 123 server, and 76 UI lines.
The combined reduction is 8,936 lines (1.279%). Another 270,521 net lines
would meet the original 40% target.

# Fourth batch stage review

The registered Steer endpoint already uses the dedicated service for both
continuation and active generation handling. Three old methods on the general
Chat service had no production callers. The PostgreSQL tests now call the
same service as the endpoint and verify durable message identity on retries
and competing actions. The route suite passed 194 tests and the Messenger
suite passed 188 against a disposable PostgreSQL 17 instance.

Five local providers share the existing command directory and environment
setup. Pi still advertises the original workspace when an agent home yields
to a configured directory. Codex preserves its managed home. Claude and Codex
retain the worktree and runtime service fields. A differential check matched
30,000 sets of working directories, ordered environment entries and repository
fields to the previous adapters. Acceptance observes each adapter launching
a local CLI fixture in isolation.

The native Chat configuration readers share workspace selection, instruction
lookup, and the common locked Chat and Agent load. Provider-specific eligibility,
profile validation, messages and execution settings remain part of the contract.
The acceptance packet covers the real PostgreSQL and HTTP paths for a rejected
permission check, a first message and replay, and a Claude Goal launch because
the Goal path uses the same configuration code.

Reviewer `/root/fourth_review` accepted the two implementation slices relative
to `bfe03a9dc`. The SHA-256 values below cover the binary Git diff for each
listed scope, with Git's default seven or more unique object digits in this
checkout. The authority inventory also records individual Node file hashes.

| Scope | SHA-256 |
| --- | --- |
| `packages server` | `091e770aab7880d8bbecf43ddfb7ecad3abf02f4399d140d4542e385e2843576` |
| `native` | `94056697291519b5183b5e71ffd9f363164863e6d02fac568e555e37763fb05a` |

This batch reduces 689,705 to 688,403 nonblank runtime lines. It removes 434
from Server, 406 from workspace packages and 462 from Native. The cumulative
reduction is 10,238 lines (1.465%). Another 269,219 net lines would meet the
original 40% target. The stage verdicts cover these changes only.

# Fifth batch stage review

The Calendar, Cost and Finance public routes already use Rust for local
Calendar source and event operations and the twelve Cost and Finance reads.
The old Node implementations had only test callers. Google integration,
cost recording, monthly rollups, budget checks and finance event creation
remain in their existing services. No route, provider, schema or fallback
policy changed.

Tests compare the HTTP results with persisted rows and explicit wire values.
The acceptance packet covers scoped Calendar writes and redaction, rejected
writes and native unavailability, UTC cost windows and historical entries,
finance filters and attribution, both ingress modes, and direct native
Calendar requests against disposable PostgreSQL. The test binary resolver
selects an explicit override or the configured Cargo output before considering
a staged executable. All 117 distinct targeted tests passed in a Los Angeles
time zone with a custom Cargo target and no explicit Foundation binary.

Reviewer `/root/fifth_review` accepted the eight-file server diff against
`8b981961f` with SHA-256
`efabb8c54a2f9442f0a8a3a37b0a606ba22c223c0ca43e2feb4ffab660fb1907`.
The three production files account for 1,298 net nonblank lines removed.
The net across all eight files including test changes is 1,135 lines.
The runtime count falls from 688,403 to 687,105, a cumulative reduction of
11,536 lines (1.651%). Another 267,921 net lines would meet the target.

# Sixth batch stage review

Twenty organization operations now bind to the same bridge startup check.
Eighteen of them use a common signed JSON request with a timeout and a
buffered response. Runtime Binding retains its bounded decoder and Overview
retains the single timestamp for month selection and signature issuance.
The remaining writes and streaming paths keep their existing deadlines and
idempotency rules.

Rust shares authentication, input validation and pool selection for eleven
private read endpoints. Actor and timestamp checks still precede pool use
on the endpoints that require them. Nine public handlers also reuse bounded
body collection, including both existing oversize response messages.

Reviewer `/root/six_review` accepted the implementation and acceptance
packet against `9223b185f`. The server diff SHA-256 is
`9c223007db3c17d04ecc7fd3fbd96197dd931190c60320606c8e5093c9a6357c`.
The native diff SHA-256 is
`c4221765ec5931d8513acd16619eb4430d9276fc4ff9f65fd468216bd1c09823`.

Two added tests passed on both implementations. They check exact signed
request bodies and actions, distinct request IDs, signing failures, and
response stream failures. A separate comparison of eleven adapters matched
2,640 combinations of request bytes, headers, response bytes and failures,
including 990 requests that reached the simulated transport. The acceptance
packet also requires real PostgreSQL, both supported ingress paths, invalid
credentials and payloads, replay handling and an unavailable backend.

The runtime count falls from 687,105 to 686,436 lines. The 669-line net
reduction comprises 472 server and 197 native lines, including the cost
of the new Rust regression cases in the measured tree. The cumulative
reduction is 12,205 lines (1.747%). Another 267,252 net lines would meet
the original target.

# Seventh batch stage review

The existing Node and native ingress paths already forward all ten public
Goal GETs to Rust. Nine local read methods had no production callers. The
other 24 methods remain unchanged, including those used for activation,
reference resolution, linked resources, lifecycle transitions and mutation
fences. Named exports are unchanged.

The migrated tests read mutation fixtures through authenticated HTTP and
assert exact wire values against persisted records. The acceptance packet
covers both ingress modes, visibility of private failed runs, tied history
pages, evidence hydration, malformed cursors, terminal summaries, concurrent
changes, revoked access and rollback on audit failure. The five focused
suites passed 112 tests. Two native writes are skipped under explicit Node
ingress and run under native ingress.

Reviewer `/root/seventh_review` accepted the six-file server diff against
`5ed6315b3` with SHA-256
`62c418acab53131b0eed20a93258a3339a30fd77f94fc37145d9ea5ab675ea92`.
The runtime count falls from 686,436 to 685,765 lines. The batch removes
671 net nonblank runtime lines, or 481 including the test changes. The
cumulative reduction is 12,876 runtime lines (1.843%). Another 266,581
net lines would meet the original target.

# Eighth batch stage review

A common Commander action resolves client context and awaits the handler
inside the existing error boundary. The 101 matching commands retain their
option declarations, positional arguments, request construction and output
formatting. Of those commands, 34 require an organization and five use the
common organization flag. Commands with validation before context lookup
keep their original order. The explicit native CLI and MCP remain unchanged.

Reviewer `/root/eight_review` matched all 101 declarations and handler bodies
against `7b80e424a`, including the string, template and regular expression
literals. The CLI diff SHA-256 is
`003424eb2cc6ec3c7382e17bd9ba4750605d83fc9f6caf47f5fc1fe5274ae993`.
Acceptance compares the built CLI against its predecessor in isolated homes.
It covers help, profiles, organization selection, optional and variadic
arguments, request headers and bodies, stdout, stderr, exit codes and
recovery after failed commands.

The runtime count falls from 685,765 to 685,231 nonblank lines. The 534-line
reduction brings the total to 13,410 (1.919%). Another 266,047 net lines
would meet the original target.
