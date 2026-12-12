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
updated_at: 2026-12-11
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
