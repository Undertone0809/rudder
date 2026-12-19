---
title: Internal Documentation Index
status: active
---

# Internal documentation

Start with the question you need to answer. [Product direction](product/PRODUCT.md)
explains why Rudder exists. Check implementation and tests for current behavior,
and use the matching release tag for questions about an installed version.

## Contributor guides

| Task | Start here |
| --- | --- |
| Set up or isolate a checkout | [Developing](engineering/DEVELOPING.md#start-dev) · [Docker](engineering/DOCKER.md) · [Untrusted PRs](engineering/UNTRUSTED-PR-REVIEW.md) |
| Maintain or review code | [Contribution rules](../AGENTS.md) · [Incident lessons](engineering/MAINTENANCE-LESSONS.md) · [Executable guardrails](engineering/DEVELOPING.md#code-comments-and-executable-guardrails) |
| Change backend behavior | [Rust ownership and verification](engineering/BACKEND_ARCHITECTURE.md) · [Database](engineering/DATABASE.md) · [Run privacy](engineering/RUN-PRIVACY.md) |
| Configure access | [Deployment modes](engineering/DEPLOYMENT-MODES.md) · [Local account exchange](engineering/LOCAL_ACCOUNT_AUTH.md) |
| Work on a client | [CLI](engineering/CLI.md) · [Desktop](engineering/DESKTOP.md) · [UI design](engineering/DESIGN.md) |
| Extend Rudder | [Plugin authoring](engineering/PLUGIN_AUTHORING_GUIDE.md) · [Import and activation](engineering/PLUGIN_RUNTIME_CONTRACT.md) · [OpenClaw](engineering/OPENCLAW_ONBOARDING.md) |
| Write for users | [English and Chinese authoring](engineering/PUBLIC_DOCS_AUTHORING.md) · [Site checks](../docs/README.md) |
| Ship a version | [Release workflow](engineering/RELEASING.md) · [Package layout](engineering/PUBLISHING.md) · [Automation setup](engineering/RELEASE-AUTOMATION-SETUP.md) |

## Skills

Choose one maintainer skill for the immediate job. Read its references as
needed. These procedures are for repository work.

| Task | Maintainer skill |
| --- | --- |
| Explain an existing run or failure | [Debug a transcript](../.agents/skills/maintainer/debug-run-transcript-maintainer/SKILL.md) |
| Prove tool use in a new live run | [Verify a real runtime](../.agents/skills/maintainer/rudder-real-runtime-verifier-maintainer/SKILL.md) |
| Create representative fixtures or screenshots | [Mock data](../.agents/skills/maintainer/mock-data-maintainer/SKILL.md) |
| Diagnose a regression at scale | [Performance](../.agents/skills/maintainer/rudder-performance-maintainer/SKILL.md) |
| Recover a specific instance | [Desktop recovery](../.agents/skills/maintainer/rudder-desktop-dev-recovery-maintainer/SKILL.md) |
| Stop a checkout's dev process | [Stop dev](../.agents/skills/maintainer/stop-rudder-dev-maintainer/SKILL.md) |
| Audit worktrees and generated files | [Workspace hygiene](../.agents/skills/maintainer/rudder-workspace-hygiene-maintainer/SKILL.md) |
| Evaluate a proposal, diff or evidence | [Independent review](../.agents/skills/maintainer/agent-work-reviewer-maintainer/SKILL.md) |
| Test the frozen candidate as a user | [Black-box acceptance](../.agents/skills/maintainer/product-acceptance-verifier-maintainer/SKILL.md) |
| Track complex integration across changing candidates | [Delivery lifecycle](../.agents/skills/maintainer/delivery-lifecycle-maintainer/SKILL.md) |
| Assess, publish or recover a release | [Release](../.agents/skills/maintainer/release-maintainer/SKILL.md) |

For product Agents, inspect the [bundled selection rules](../packages/shared/src/organization-skill-reference.ts)
before assuming a folder is available. The [bundled packages](../server/resources/bundled-skills/)
cover Rudder guidance, skill creation, PARA memory, visualization, Browser and
App Builder. Browser and App Builder depend on feature settings.
`conversation-to-skill` remains a compatibility package outside the active list.
[Community packages](../server/resources/community-skills/) follow the
[organization catalog](../server/src/services/knowledge-portability/organization-skills.catalog.ts).
Check the Agent's selections and run evidence to distinguish installation,
enablement and actual use.

## Decision history

Use [dated proposals](plans/) for design decisions and follow the
[plan format](engineering/DEVELOPING.md#plan-docs) when one is needed.
The [retired product registry](product/README.md) still supplies historical
identifiers to the public docs checker. Leave those records intact.
The [archive](archive/) contains old specifications, surveys and proposals.
Verify historical claims against current code before reusing them.
