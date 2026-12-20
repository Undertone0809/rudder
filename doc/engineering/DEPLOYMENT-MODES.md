# Deployment Modes

Status: Canonical deployment and auth mode model  
Date: 2026-02-23

## 1. Purpose

Rudder supports two runtime modes:

1. `local_trusted`
2. `authenticated`

`authenticated` supports two exposure policies:

1. `private`
2. `public`

This keeps one authenticated auth stack while still separating low-friction private-network defaults from internet-facing hardening requirements.

## 2. Canonical Model

| Runtime Mode | Exposure | Human auth | Primary use |
|---|---|---|---|
| `local_trusted` | n/a | No login required | Single-operator local machine workflow |
| `authenticated` | `private` | Login required | Private-network access (for example Tailscale/VPN/LAN) |
| `authenticated` | `public` | Login required | Internet-facing/cloud deployment |

## 3. Security Policy

## `local_trusted`

- loopback-only host binding
- no human login flow
- optimized for fastest local startup

## `authenticated + private`

- login required
- low-friction URL handling (`auto` base URL mode)
- private-host trust policy required

## `authenticated + public`

- login required
- explicit public URL required
- stricter deployment checks and failures in doctor

## Standalone public ingress

`RUDDER_RUST_PUBLIC_INGRESS_MODE=required` selects the Rust public listener and
a separate loopback Node service for the routes it still owns. Missing Rust
assets or listener readiness fails startup.

| Entry point | Public listener when the mode is unset | Runtime assets |
| --- | --- | --- |
| Compiled standalone `server/dist/index.js` | Rust | Host assets from the server build |
| `rudder run` using the installed server runtime | Rust | Executables bundled for the installed platform |
| Source-built Docker and Docker Compose | Rust | Linux executables built for the image architecture |
| Desktop | Rust, selected by the Desktop launcher | Executables bundled by the Desktop package |
| Source development entry under `server/src/` | Node | Set `required` when testing the staged Rust entry |

`rudder start --server-only` prepares the installed runtime. `rudder run`
starts it. First-time CLI startup with an older healthy instance of the same
version requires the operator to stop that instance before switching its public
listener. Version takeover continues to follow the existing runtime policy.

Set `RUDDER_RUST_PUBLIC_INGRESS_MODE=off` to start a standalone instance with
its legacy public Node listener. Docker Compose passes this setting through
to the container. The setting applies when starting a new listener and
preserves the existing Node routes while standalone callers transition. Retire a legacy handler only after the
supported `off` callers for its workflow have migrated. For Assets, verify
board and agent uploads, organization scoping, and historical content reads
through Rust before retiring the legacy handler.

The Rust listener binds the configured address. Named addresses are resolved
before selecting a port while the configured host is preserved in public URLs
and Host authorization. `local_trusted` remains loopback-only, including when
`HOST=localhost`. Authenticated public deployments still require an explicit
public URL and the configured authentication issuer. The private Node listener
binds to `127.0.0.1` on a separate, unpublished port.

With the Actix listener selected, Rust serves public `GET /api/health` and
`HEAD /api/health`. It reads bootstrap and feature state directly from
PostgreSQL. The private Node listener answers an authenticated, empty readiness
probe for `/api/health` while it still serves compatibility routes. If that
listener goes down, the public health and readiness endpoints report the
instance unavailable. Rust's `/healthz` continues to report process liveness.

With the native execution worker, Rust handles Assistance Request resolution
and cancellation, including the audit event and any eligible Issue wakeup.
Startup checks this capability before removing the compatibility handlers.
Identity-only and disabled public ingress retain the Node write handlers.

The explicit `off` mode continues to serve the existing Node health response.

The HTTP listener derives client IP and protocol from the actual socket and
ignores client-supplied forwarding assertions by default, including loopback
clients. When a reverse proxy terminates TLS, explicitly configure
`RUDDER_RUST_PUBLIC_INGRESS_TRUSTED_PROXIES` with its exact numeric IP addresses
separated by commas. DNS names, CIDRs, wildcard addresses and implicit loopback
trust are unsupported. Keep that proxy inaccessible to untrusted local callers
and configure it to append the actual client IP and overwrite protocol metadata.

A trusted proxy must send one bounded `X-Forwarded-For` chain and one
`X-Forwarded-Proto` value (`http` or `https`). Rust selects the nearest untrusted
hop from the right, then replaces forwarding fields with one canonical client IP
and protocol before HTTP, WebSocket and private member authorization forwarding.
Missing, malformed, duplicate or entirely trusted chains fail with HTTP 400.
Original Host, Origin, cookies and bearer credentials remain subject to existing
authorization. Configure the explicit public auth URL as usual. Real installed
auth, cookie, redirect and rate-limit acceptance still gates activation.

## Managed MCP Deployment Policy

Managed custom MCP servers use instance-administrator environment allowlists
for exceptions to the default network and process boundary:

- `RUDDER_MCP_HTTP_ALLOWLIST`: comma-separated exact HTTP(S) origins. Public
  HTTPS needs no entry; HTTP, loopback, private, link-local, and reserved
  targets require an exact origin entry. Every DNS answer and redirect target
  is still validated and the request is connected to a pinned address.
- `RUDDER_MCP_STDIO_COMMAND_ALLOWLIST`: JSON array of exact argv arrays accepted
  in `authenticated` mode, for example
  `[["/opt/mcp/acme","--stdio"],["/usr/local/bin/node","/opt/mcp/server.mjs"]]`.
  The executable must be absolute, and its real path plus every argument must
  match one configured entry.
- `RUDDER_MCP_STDIO_CWD_ALLOWLIST`: comma-separated exact working directories
  accepted in `authenticated` mode.
- `RUDDER_MCP_STDIO_ENV_ALLOWLIST`: comma-separated environment variable names
  that an authenticated managed MCP process may receive. The same allowlist
  also controls environment names referenced by Custom Streamable HTTP
  `headersFromEnv` and `bearerTokenEnvVar` settings; organization owners cannot
  use those settings to read arbitrary deployment environment variables.

`local_trusted` permits custom STDIO commands because it is a single-operator
host boundary. `authenticated` denies STDIO commands, working directories, and
environment names unless all requested values are allowlisted. Organization
owners cannot extend these instance-level lists through a connection payload.
Legacy SSE is not a managed MCP transport; remote MCP uses Streamable HTTP.

## 4. Onboarding UX Contract

Default onboarding remains interactive and flagless:

```sh
pnpm rudder onboard
```

Server prompt behavior:

1. ask mode, default `local_trusted`
2. option copy:
- `local_trusted`: "Easiest for local setup (no login, localhost-only)"
- `authenticated`: "Login required; use for private network or public hosting"
3. if `authenticated`, ask exposure:
- `private`: "Private network access (for example Tailscale), lower setup friction"
- `public`: "Internet-facing deployment, stricter security requirements"
4. ask explicit public URL only for `authenticated + public`

`configure --section server` follows the same interactive behavior.

## 5. Doctor UX Contract

Default doctor remains flagless:

```sh
pnpm rudder doctor
```

Doctor reads configured mode/exposure and applies mode-aware checks. Optional override flags are secondary.

## 6. Board/User Integration Contract

Board identity must be represented by a real DB user principal for user-based features to work consistently.

Required integration points:

- real user row in `authUsers` for Board identity
- `instance_user_roles` entry for Board admin authority
- `company_memberships` integration for user-level task assignment and access

This is required because user assignment paths validate active membership for `assigneeUserId`.

## 7. Local Trusted -> Authenticated Claim Flow

When running `authenticated` mode, if the only instance admin is `local-board`, Rudder emits a startup warning with a one-time high-entropy claim URL.

- URL format: `/board-claim/<token>?code=<code>`
- intended use: signed-in human claims board ownership
- claim action:
  - promotes current signed-in user to `instance_admin`
  - demotes `local-board` admin role
  - ensures active owner membership for the claiming user across existing companies

This prevents lockout when a user migrates from long-running local trusted usage to authenticated mode.

## 8. Current Code Reality (As Of 2026-02-23)

- runtime values are `local_trusted | authenticated`
- `authenticated` uses Better Auth sessions and bootstrap invite flow
- `local_trusted` ensures a real local Board user principal in `authUsers` with `instance_user_roles` admin access
- company creation ensures creator membership in `company_memberships` so user assignment/access flows remain consistent

## 9. Naming and Compatibility Policy

- canonical naming is `local_trusted` and `authenticated` with `private/public` exposure
- no long-term compatibility alias layer for discarded naming variants

## 10. Relationship to Other Docs

- implementation plan: `doc/plans/deployment-auth-mode-consolidation.md`
- Historical V1 baseline: `doc/archive/SPEC-implementation.md`
- operator workflows: `doc/engineering/DEVELOPING.md` and `doc/engineering/CLI.md`

### Automation dispatch ownership

When the heartbeat scheduler is enabled with Rust public ingress, Foundation
claims due `track_issue` triggers. It waits one configured heartbeat interval
before its first pass. The launcher verifies the interval in the startup
receipt. A mismatched Foundation fails startup before Node yields ownership.
The run, Issue, wake request, audit and next occurrence commit together.
Database or schedule errors leave that trigger due without blocking later
triggers in the same pass. A rejected Issue records a failed run and advances
the schedule.

With identity and the execution worker enabled, Foundation also dispatches
manual, API and webhook requests for `track_issue` automations. The launcher
requires this capability even when the heartbeat scheduler is disabled.
Each delivery checks authorization before idempotency lookup. A missing
explicit trigger returns 404 instead of creating an unassociated run.
A manual run leaves the next scheduled occurrence intact. The public webhook
POST uses the trigger credential, including when an account session is required
for other requests. The request limit remains 10 MiB by default. An explicit
smaller Rust request limit takes precedence. A failed Issue delivery stays
with Rust. Only a stored `chat_output` definition routes to Node, which rechecks
ownership under the definition lock.

Node handles Chat dispatch. With public ingress explicitly off, Node handles
both output modes. An identity-only listener has no execution worker and does
not take over dispatch. Disabling the heartbeat scheduler stops both timers.
