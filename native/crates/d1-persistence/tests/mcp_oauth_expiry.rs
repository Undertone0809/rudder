#![allow(dead_code)]
mod support;

use rudder_d1_persistence::mcp_oauth_expiry::expire_sessions;
use sqlx::PgPool;
use support::{Database, ORG, OTHER};

const WITH_LIVE_SIBLING: &str = "54000000-0000-4000-8000-000000000001";
const LAST_PENDING: &str = "54000000-0000-4000-8000-000000000002";
const ACTIVE: &str = "54000000-0000-4000-8000-000000000003";
const FOREIGN: &str = "54000000-0000-4000-8000-000000000004";

async fn seed(pool: &PgPool) {
    sqlx::raw_sql(&format!(
        "
        INSERT INTO mcp_connections (id, org_id, name, display_name, provider, transport, status, lifecycle_revision)
        VALUES
          ('{WITH_LIVE_SIBLING}', '{ORG}', 'sibling', 'Sibling', 'linear', 'http', 'authorizing', 6),
          ('{LAST_PENDING}', '{ORG}', 'last', 'Last', 'notion', 'http', 'authorizing', 6),
          ('{ACTIVE}', '{ORG}', 'active', 'Active', 'supabase', 'http', 'active', 6),
          ('{FOREIGN}', '{OTHER}', 'foreign', 'Foreign', 'linear', 'http', 'authorizing', 6);

        INSERT INTO organization_secrets (org_id, name, purpose)
        SELECT CASE WHEN name IN ('foreign-first', 'foreign-second', 'foreign-pointer')
                    THEN '{OTHER}'::uuid ELSE '{ORG}'::uuid END, name, 'managed_mcp_oauth'
        FROM unnest(ARRAY['sibling-stale', 'sibling-next', 'sibling-live', 'last', 'active',
                          'foreign-first', 'foreign-second', 'foreign-pointer',
                          'completed', 'consumed']) AS fixture(name);

        INSERT INTO organization_secret_versions (secret_id, version, material, value_sha256)
        SELECT id, 1, '{{}}', 'synthetic' FROM organization_secrets
        WHERE name IN ('sibling-stale', 'sibling-next', 'sibling-live', 'last', 'active',
                       'foreign-first', 'foreign-second', 'foreign-pointer', 'completed', 'consumed');

        INSERT INTO mcp_oauth_sessions
             (org_id, connection_id, state_hash, credential_secret_id, redirect_uri,
              status, created_at, expires_at, consumed_at)
        SELECT c.org_id, c.id, f.label, s.id, 'https://example.invalid/oauth/callback',
               CASE WHEN f.label = 'completed' THEN 'completed' ELSE 'authorizing' END,
               now() + f.ttl::interval - interval '5 minutes',
               now() + f.ttl::interval,
               CASE WHEN f.label IN ('completed', 'consumed') THEN now() END
        FROM (VALUES
            ('sibling-stale', '{WITH_LIVE_SIBLING}', '-1 minute'),
            ('sibling-next', '{WITH_LIVE_SIBLING}', '-30 seconds'),
            ('sibling-live', '{WITH_LIVE_SIBLING}', '+5 minutes'),
            ('foreign-pointer', '{WITH_LIVE_SIBLING}', '-15 seconds'),
            ('last', '{LAST_PENDING}', '-1 minute'),
            ('active', '{ACTIVE}', '-1 minute'),
            ('foreign-first', '{FOREIGN}', '-4 minutes'),
            ('foreign-second', '{FOREIGN}', '-3 minutes'),
            ('completed', '{FOREIGN}', '-2 minutes'),
            ('consumed', '{WITH_LIVE_SIBLING}', '-1 minute')
        ) AS f(label, connection_id, ttl)
        JOIN mcp_connections c ON c.id = f.connection_id::uuid
        JOIN organization_secrets s ON s.name = f.label;
        ",
    ))
    .execute(pool)
    .await
    .unwrap();
}

async fn remaining_credentials(pool: &PgPool) -> Vec<String> {
    sqlx::query_scalar(
        "SELECT s.name FROM organization_secrets s
         JOIN organization_secret_versions v ON v.secret_id = s.id
         WHERE s.purpose = 'managed_mcp_oauth' ORDER BY s.name",
    )
    .fetch_all(pool)
    .await
    .unwrap()
}

async fn connection_states(pool: &PgPool) -> Vec<(String, String, i32)> {
    sqlx::query_as("SELECT name, status, lifecycle_revision FROM mcp_connections ORDER BY name")
        .fetch_all(pool)
        .await
        .unwrap()
}

async fn expiry_audit(pool: &PgPool) -> Vec<(String, String, String, String, i32)> {
    sqlx::query_as(
        "SELECT org_id::text, entity_id, actor_type, actor_id, (details->>'count')::int
         FROM activity_log
         WHERE action = 'mcp_oauth.sessions_expired' AND entity_type = 'mcp_connection'
         ORDER BY org_id, entity_id, id",
    )
    .fetch_all(pool)
    .await
    .unwrap()
}

#[tokio::test]
async fn expiry_is_scoped_atomic_and_safe_to_repeat_with_other_workers() {
    let db = Database::start().await;
    let pool = &db.pool;
    seed(pool).await;
    let before_credentials = remaining_credentials(pool).await;
    let before_connections = connection_states(pool).await;
    let outbox_count = || {
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM organization_mutation_outbox")
            .fetch_one(pool)
    };
    let before_outbox = outbox_count().await.unwrap();

    sqlx::query(
        "ALTER TABLE activity_log ADD CONSTRAINT expiry_audit_fixture
         CHECK (action <> 'mcp_oauth.sessions_expired')",
    )
    .execute(pool)
    .await
    .unwrap();
    let result = expire_sessions(pool, Some(ORG), 100).await.unwrap_err();
    assert_eq!(
        result
            .as_database_error()
            .and_then(|error| error.constraint()),
        Some("expiry_audit_fixture")
    );
    assert_eq!(remaining_credentials(pool).await, before_credentials);
    assert_eq!(connection_states(pool).await, before_connections);
    let uncommitted_expiry: i64 =
        sqlx::query_scalar("SELECT count(*) FROM mcp_oauth_sessions WHERE status = 'expired'")
            .fetch_one(pool)
            .await
            .unwrap();
    assert_eq!(uncommitted_expiry, 0);
    assert!(expiry_audit(pool).await.is_empty());
    sqlx::query("ALTER TABLE activity_log DROP CONSTRAINT expiry_audit_fixture")
        .execute(pool)
        .await
        .unwrap();

    assert_eq!(expire_sessions(pool, Some(ORG), 100).await.unwrap(), 5);
    assert_eq!(
        remaining_credentials(pool).await,
        [
            "completed",
            "consumed",
            "foreign-first",
            "foreign-pointer",
            "foreign-second",
            "sibling-live",
        ]
    );
    assert_eq!(
        connection_states(pool).await,
        [
            ("active".into(), "active".into(), 6),
            ("foreign".into(), "authorizing".into(), 6),
            ("last".into(), "error".into(), 7),
            ("sibling".into(), "authorizing".into(), 6),
        ]
    );
    let correctness: (i64, bool) = sqlx::query_as(
        "SELECT count(*), bool_and(credential_secret_id IS NULL
                            AND status_metadata = '{\"reason\":\"ttl_expired\"}'
                            AND consumed_at >= expires_at
                            AND consumed_at = date_trunc('milliseconds', consumed_at))
         FROM mcp_oauth_sessions WHERE status = 'expired'",
    )
    .fetch_one(pool)
    .await
    .unwrap();
    assert_eq!(correctness, (5, true));
    assert_eq!(expire_sessions(pool, Some(ORG), 100).await.unwrap(), 0);

    assert_eq!(expire_sessions(pool, None, 1).await.unwrap(), 1);
    let remaining_foreign: Vec<String> = sqlx::query_scalar(
        "SELECT state_hash FROM mcp_oauth_sessions
         WHERE org_id = $1::uuid AND status = 'authorizing' AND consumed_at IS NULL",
    )
    .bind(OTHER)
    .fetch_all(pool)
    .await
    .unwrap();
    assert_eq!(remaining_foreign, ["foreign-second"]);
    let (global, scoped) = tokio::join!(
        expire_sessions(pool, None, 100),
        expire_sessions(pool, Some(OTHER), 100)
    );
    assert_eq!(global.unwrap() + scoped.unwrap(), 1);
    assert_eq!(expire_sessions(pool, None, 100).await.unwrap(), 0);

    assert_eq!(
        expiry_audit(pool).await,
        [
            (
                ORG.into(),
                WITH_LIVE_SIBLING.into(),
                "system".into(),
                "system".into(),
                3
            ),
            (
                ORG.into(),
                LAST_PENDING.into(),
                "system".into(),
                "system".into(),
                1
            ),
            (
                ORG.into(),
                ACTIVE.into(),
                "system".into(),
                "system".into(),
                1
            ),
            (
                OTHER.into(),
                FOREIGN.into(),
                "system".into(),
                "system".into(),
                1
            ),
            (
                OTHER.into(),
                FOREIGN.into(),
                "system".into(),
                "system".into(),
                1
            ),
        ]
    );
    assert_eq!(outbox_count().await.unwrap(), before_outbox);
}
