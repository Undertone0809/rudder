# Rudder Documentation And Source Map

Use this map to choose a narrow evidence route. It describes stable domains and
directories. For local setup and contribution guidance, start with `README.md`
and `CONTRIBUTING.md`.

## Section Map

- [Official public documentation](#official-public-documentation)
- [Implementation and tests](#implementation-and-tests)
- [Official remote source and version history](#official-remote-source-and-version-history)
- [Bundled offline references](#bundled-offline-references)
- [Targeted search patterns](#targeted-search-patterns)

## Official Public Documentation

- Index: `https://docs.rudderhq.dev/llms.txt`
- Site: `https://docs.rudderhq.dev/`
- Local public-docs checkout: `docs/`

Start with the index, choose the page matching the user's job, and open one or
two pages. Prefer the user's language when equivalent official pages exist.
Public docs own published user guidance; a local `docs/` checkout is useful
when the live site is unavailable or the task is editing the public site.

Use these routes for governance and operational evidence questions:

| User topic | English | 简体中文 |
| --- | --- | --- |
| Approvals, budgets, cost, and activity | `https://docs.rudderhq.dev/reference/approvals-budgets-activity` | `https://docs.rudderhq.dev/zh/reference/approvals-budgets-activity` |
| Run evidence and Run detail | `https://docs.rudderhq.dev/concepts/agents` | `https://docs.rudderhq.dev/zh/concepts/agents` |
| Dashboard summary | `https://docs.rudderhq.dev/concepts/overview` | `https://docs.rudderhq.dev/zh/concepts/overview` |
| Calendar source and history | `https://docs.rudderhq.dev/concepts/calendar` | `https://docs.rudderhq.dev/zh/concepts/calendar` |
| Human attention, Inbox, and Messenger | `https://docs.rudderhq.dev/concepts/chat-messenger` | `https://docs.rudderhq.dev/zh/concepts/chat-messenger` |

The approvals reference includes stable `#approvals`, `#budgets-and-cost`, and
`#activity` anchors for narrow retrieval. Legacy public URLs are compatibility
entries only. Cite the canonical routes in new answers.

Other lookup pages are similarly narrow:

| User topic | English | 简体中文 |
| --- | --- | --- |
| Issue states | `https://docs.rudderhq.dev/reference/issue-statuses` | `https://docs.rudderhq.dev/zh/reference/issue-statuses` |
| Runtime choices and readiness | `https://docs.rudderhq.dev/reference/runtime-types` | `https://docs.rudderhq.dev/zh/reference/runtime-types` |
| Workspace and file placement | `https://docs.rudderhq.dev/reference/workspace-boundaries` | `https://docs.rudderhq.dev/zh/reference/workspace-boundaries` |
| Automation result destinations | `https://docs.rudderhq.dev/reference/automation-output-routing` | `https://docs.rudderhq.dev/zh/reference/automation-output-routing` |
| Deployment trust, credentials, Browser, and platform behavior | `https://docs.rudderhq.dev/reference/permissions-and-platforms` | `https://docs.rudderhq.dev/zh/reference/permissions-and-platforms` |
| Windows Desktop release signing policy | `https://docs.rudderhq.dev/reference/code-signing-policy` | `https://docs.rudderhq.dev/zh/reference/code-signing-policy` |
| Local data and optional service privacy | `https://docs.rudderhq.dev/reference/privacy` | `https://docs.rudderhq.dev/zh/reference/privacy` |

## Implementation And Tests

Use source and tests for exact implementation evidence:

| Area | Owning source | Tests |
| --- | --- | --- |
| Rust backend and persistence | `native/crates/` | crate tests and real-entry integration tests |
| Node transport and legacy services | `server/src/routes/`, `server/src/services/` | `server/src/__tests__/` |
| Shared API types, validators, and constants | `packages/shared/src/` | colocated `*.test.ts` plus server/UI consumers |
| Database schema and migrations | `packages/db/src/schema/`, `packages/db/src/migrations/` | package tests and server integration tests |
| CLI commands and capability registry | `cli/src/` | `cli/src/__tests__/` |
| Runtime adapters and prompt construction | `packages/agent-runtimes/`, `packages/agent-runtime-utils/` | package adapter tests plus server integration tests |
| Board UI and clients | `ui/src/` | colocated UI tests and `tests/e2e/` |
| Desktop shell and packaging | `desktop/`, `scripts/prod-desktop.mjs` | Desktop smoke scripts and packaged verification |
| Bundled skills | `server/resources/bundled-skills/` | bundled-skill, runtime adapter, public route, and E2E tests |

The owning module establishes what code does; tests establish protected and
edge-case behavior. Cite both when the claim depends on a guarded branch,
permission boundary, failure status, persistence rule, or adapter-specific
path.

## Official Remote Source And Version History

- Repository: `https://github.com/Undertone0809/rudder`
- Releases: `https://github.com/Undertone0809/rudder/releases`
- Tags: `https://github.com/Undertone0809/rudder/tags`

This is the only default remote source repository. For installed behavior,
first identify the installed Rudder version and use a matching official tag or
release when one exists. The default branch represents latest development and
must not be presented as the behavior of an older installed build. Link the
exact file, test, commit, tag, or release used.

## Bundled Offline References

Within this package:

- `cli-reference.md` preserves the typed capability and CLI fallback catalog;
- `api-reference.md` preserves internal/debug compatibility endpoints;
- `operating-practices.md` preserves conditional operating semantics; and
- `organization-skills.md` preserves organization skill workflows.

Use only the relevant section. These references are version-adjacent fallback
evidence, not a substitute for live installed help when the two disagree.

## Targeted Search Patterns

Prefer `rg -n` in the smallest owning directory. Useful query shapes include:

- public page and its sources: `rg -n "page-slug|domain term" scripts/docs-content-map.yml`
- route or status: `rg -n "route-fragment|409|422" native/crates server/src packages/shared/src`
- CLI command or capability: `rg -n "capability.id|command-name" native/crates cli/src server/src`
- environment or configuration key: `rg -n "RUDDER_[A-Z_]+|configKey" native/crates server packages cli desktop`
- schema field or table: `rg -n "fieldName|table_name" native/crates packages/db/src server/src`
- UI label or test id: `rg -n "visible copy|data-testid" ui/src tests/e2e`
- a bundled-skill fact: `rg -n "phrase|command" server/resources/bundled-skills`
- related regression coverage: `rg -n "identifier|error text|behavior phrase" --glob '*test*' --glob '*.spec.ts'`

Search exact identifiers first, then widen to a stable concept. Avoid broad
repository scans when an owning domain, route, command, or component is already
known.
