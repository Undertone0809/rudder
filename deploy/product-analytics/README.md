# Product analytics collector deployment

The Rust telemetry collector runs as a separate service with its own database.
It is intentionally separate from the Rudder app database and from Identity.
The compose file is a deployment template and local integration harness; it is
not production authorization or evidence of a deployed `telemetry.rudderhq.dev`.

## Required provisioning

Before starting the stack, provision the PostgreSQL roles in the target
private database:

- `telemetry_migrator`: runs only the checked-in telemetry migrations;
- `rudder_analytics_collector`: INSERT/SELECT/UPDATE only for ingest state;
- `rudder_analytics_rollup`: SELECT raw events and maintain rollups/retention;
- `rudder_analytics_reader`: SELECT aggregate-only report tables.

The one-shot Compose migration job runs the same Rust binary with `--migrate`.
It preserves the three existing collector migration tags (`0140` through `0142`)
and appends the collector-only capability and first-observed-event migrations.
It applies changes and updates grants in one serialized transaction. The
collector-only migration ledger lives in `rudder_analytics`.
The collector, rollup, and report connections are separate. The report route
reads installation daily rollups and thresholded aggregates only, while raw
events remain behind the maintenance role.

The migrations grant capabilities when these roles exist but do not create,
rotate, or delete roles. The collector startup checks `current_user`, schema
usage, and the expected role, and fails closed if the boundary is wrong.

The Identity deployment must be separately configured with the matching
Ed25519 private key, issuer, key id, subject secret, and consent-sync URL. Only
the public key belongs in this service. The report, revoke, consent-sync, and
optional anonymous deployment credentials must be independent random secrets.

## Local smoke

```sh
cp deploy/product-analytics/.env.example deploy/product-analytics/.env
# Replace every `replace-with-*` value before starting.
docker compose --env-file deploy/product-analytics/.env \
  -f deploy/product-analytics/docker-compose.yml up --build
curl http://127.0.0.1:4318/healthz
```

For a source checkout, `pnpm collector:dev` builds and watches the Rust sources.
The `@rudderhq/server` package supplies the native executable for supported
hosts. Its `collector:start` script invokes the host executable staged during
installation. To migrate or retrieve a report with the installed executable,
use `collector:start --migrate` or `collector:start --report` with the same
connection or report environment variables described here.

The compose stack only proves that the image, migrations, role boundary, and
liveness route can be started with a real PostgreSQL. It does not prove a
signed-in Identity assertion, an account-linked consent grant, proxy logging
policy, DNS/TLS, backups, or an external rollout.

## Proxy and operations gate

Put the collector behind a reverse proxy that strips or truncates client IP
and User-Agent before application logs, never logs request bodies, and retains
network metadata for no more than seven days. Rate-limit by installation and a
transient proxy key. Keep the collector and maintenance connections private;
only the aggregate report endpoint may be exposed to the report client.

Run the report client with an aggregate-only report secret:

```sh
PRODUCT_ANALYTICS_REPORT_URL=https://telemetry.example/api/analytics/v1/report \
PRODUCT_ANALYTICS_REPORT_SECRET="$TELEMETRY_REPORT_SECRET" \
pnpm analytics:report -- --from 2026-08-03T00:00:00Z --to 2026-08-10T00:00:00Z
```

Do not copy raw events, installation identifiers, account subjects, or
collector database dumps into Uranus or source control. An Uranus integration
must consume only the JSON returned by this aggregate endpoint and must record
window, timezone, freshness, threshold, and coverage alongside the values.

## Rollout

1. Record the previous image digest and its Compose definition. Pause outbox
   delivery and drain requests at the proxy, including consent writes. Stop the
   current collector and its maintenance loop. Take a private database backup
   and confirm the application and Identity databases are separate.
2. Run the Rust migration job against the same private database. Verify all
   four roles using `SELECT current_user`, `has_schema_privilege`, and table
   grants.
3. Start the Rust collector on a non-public preview hostname and verify
   `/healthz`, Identity consent sync, assertion acceptance, a duplicate ACK
   for an event stored before the upgrade, and revoke/old-epoch rejection.
   Resume publisher and proxy traffic after these checks.
4. Configure proxy redaction and inspect logs for one full observation window.
5. Enable anonymous telemetry only with an explicit deployment credential and
   an owner-granted local consent; leave account-linked mode off for canary.
6. Watch rejected, duplicate, late, delivery-lag, dead-letter, and privacy
   threshold metrics before widening rollout.

## Rollback to the previous image

1. Pause delivery, drain requests, and stop the Rust collector and maintenance
   loop. Keep the collector database, migration history, and outbox intact.
2. Use the recorded previous Compose definition and image digest. Run its
   one-shot `telemetry-migrate` job against the same private database as the
   original migration role. Its `node scripts/product-analytics-migrate.mjs`
   command reapplies the previous rollup grants even when its three SQL
   migrations are already recorded. Wait for the job to exit successfully.
3. Start the previous collector against that database. Verify health,
   aggregate report access, duplicate replay of an event accepted by Rust, and
   rejection of a conflicting event with the same ID before restoring traffic.
4. To return to Rust, pause and drain traffic again and stop the previous
   collector. Run Rust `--migrate` to restore its role restrictions and
   reconcile first-observed timestamps for retained events written during the
   rollback. Start Rust and verify the rollout checks before restoring traffic.

The source cutover retires the Node collector commands. A deployment running
an older image keeps that image until an authorized rollout applies the Rust
migrations and replaces the collector. Production remains `Operational Rollout
Pending` until these external checks have terminal evidence.
