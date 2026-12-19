//! Expire abandoned managed MCP OAuth sessions without contacting the provider.

use sqlx::{PgPool, Row};
use std::collections::BTreeMap;

/// Expire one bounded batch, preserving the connection-before-session lock
/// order shared with the authorization start and callback transactions.
pub async fn expire_sessions(
    pool: &PgPool,
    organization_id: Option<&str>,
    limit: i64,
) -> Result<u64, sqlx::Error> {
    let candidates: Vec<(String, String, String)> = sqlx::query_as(
        "WITH cutoff AS MATERIALIZED (SELECT date_trunc('milliseconds', clock_timestamp()) AS at)
         SELECT s.connection_id::text, s.org_id::text, s.id::text
         FROM mcp_oauth_sessions s CROSS JOIN cutoff
         WHERE s.status = 'authorizing' AND s.consumed_at IS NULL AND s.expires_at <= cutoff.at
           AND ($1::text::uuid IS NULL OR s.org_id = $1::text::uuid)
         ORDER BY s.expires_at, s.id LIMIT $2",
    )
    .bind(organization_id)
    .bind(limit.clamp(1, 1_000))
    .fetch_all(pool)
    .await?;

    let mut groups = BTreeMap::<(_, _), Vec<_>>::new();
    for (connection_id, org_id, session_id) in candidates {
        groups
            .entry((connection_id, org_id))
            .or_default()
            .push(session_id);
    }

    let mut expired = 0;
    for ((connection_id, org_id), session_ids) in groups {
        expired += expire_connection_sessions(pool, &org_id, &connection_id, &session_ids).await?;
    }
    Ok(expired)
}

async fn expire_connection_sessions(
    pool: &PgPool,
    org_id: &str,
    connection_id: &str,
    session_ids: &[String],
) -> Result<u64, sqlx::Error> {
    let mut tx = pool.begin().await?;
    // Match the Date precision used by the OAuth start and callback writers.
    let cutoff: String =
        sqlx::query_scalar("SELECT date_trunc('milliseconds', clock_timestamp())::text")
            .fetch_one(&mut *tx)
            .await?;
    let connection_status: Option<String> = sqlx::query_scalar(
        "SELECT status FROM mcp_connections WHERE org_id = $1::uuid AND id = $2::uuid FOR UPDATE",
    )
    .bind(org_id)
    .bind(connection_id)
    .fetch_optional(&mut *tx)
    .await?;
    let Some(connection_status) = connection_status else {
        return Ok(0);
    };

    let expired = sqlx::query(
        "SELECT id::text, credential_secret_id::text FROM mcp_oauth_sessions
         WHERE org_id = $1::uuid AND connection_id = $2::uuid
           AND id = ANY($3::text[]::uuid[])
           AND status = 'authorizing' AND consumed_at IS NULL
           AND expires_at <= $4::text::timestamptz
         FOR UPDATE",
    )
    .bind(org_id)
    .bind(connection_id)
    .bind(session_ids)
    .bind(&cutoff)
    .fetch_all(&mut *tx)
    .await?;
    if expired.is_empty() {
        return Ok(0);
    }

    let mut expired_ids = Vec::with_capacity(expired.len());
    let mut secret_ids = Vec::with_capacity(expired.len());
    for row in expired {
        expired_ids.push(row.try_get::<String, _>(0)?);
        secret_ids.extend(row.try_get::<Option<String>, _>(1)?);
    }
    let changed = sqlx::query(
        "UPDATE mcp_oauth_sessions
         SET status = 'expired', consumed_at = $3::text::timestamptz, credential_secret_id = NULL,
             status_metadata = jsonb_build_object('reason', 'ttl_expired')
         WHERE org_id = $1::uuid AND id = ANY($2::text[]::uuid[])",
    )
    .bind(org_id)
    .bind(expired_ids)
    .bind(&cutoff)
    .execute(&mut *tx)
    .await?
    .rows_affected();
    sqlx::query(
        "DELETE FROM organization_secrets WHERE org_id = $1::uuid AND id = ANY($2::text[]::uuid[])",
    )
    .bind(org_id)
    .bind(secret_ids)
    .execute(&mut *tx)
    .await?;

    if connection_status == "authorizing" {
        let has_live_sibling = sqlx::query_scalar::<_, i32>(
            "SELECT 1 FROM mcp_oauth_sessions
             WHERE org_id = $1::uuid AND connection_id = $2::uuid
               AND status = 'authorizing' AND consumed_at IS NULL
               AND expires_at > $3::text::timestamptz
             LIMIT 1 FOR SHARE",
        )
        .bind(org_id)
        .bind(connection_id)
        .bind(&cutoff)
        .fetch_optional(&mut *tx)
        .await?
        .is_some();
        if !has_live_sibling {
            sqlx::query(
                "UPDATE mcp_connections
                 SET status = 'error', lifecycle_revision = lifecycle_revision + 1,
                     updated_at = $3::text::timestamptz
                 WHERE org_id = $1::uuid AND id = $2::uuid",
            )
            .bind(org_id)
            .bind(connection_id)
            .bind(&cutoff)
            .execute(&mut *tx)
            .await?;
        }
    }

    // This existing audit record is independent from the live-event outbox.
    sqlx::query(
        "INSERT INTO activity_log (org_id, actor_type, actor_id, action, entity_type, entity_id, details)
         VALUES ($1::uuid, 'system', 'system', 'mcp_oauth.sessions_expired', 'mcp_connection',
                 $2, jsonb_build_object('count', $3::bigint))",
    )
    .bind(org_id)
    .bind(connection_id)
    .bind(changed as i64)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(changed)
}
