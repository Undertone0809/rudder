//! Append the existing inactivity advisory without advancing the Run lifecycle.

use chrono::{DateTime, SecondsFormat, Utc};
use serde::Serialize;
use serde_json::Value;
use sqlx::{PgPool, Row};
use uuid::Uuid;

const INACTIVITY_MS: i64 = 86_400_000;
const WARNING_KEY: &str = "run-inactivity-warning:24h:v1";
const MESSAGE: &str = "Run has had no recorded activity for 24h 0m; it remains running";
const PAGE_SIZE: i64 = 100;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WarningPage {
    pub events: Vec<WarningEvent>,
    pub next_after_run_id: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WarningEvent {
    pub org_id: String,
    pub run_id: String,
    pub agent_id: String,
    pub seq: i32,
    pub event_type: &'static str,
    pub stream: &'static str,
    pub level: &'static str,
    pub color: Option<String>,
    pub message: &'static str,
    pub payload: Value,
}

pub async fn warn_inactive_runs(
    pool: &PgPool,
    after_run_id: Option<Uuid>,
    recovery_cutoff_ms: Option<i64>,
    now: DateTime<Utc>,
) -> Result<WarningPage, sqlx::Error> {
    let threshold_ms = now.timestamp_millis() - INACTIVITY_MS;
    let ids = sqlx::query_scalar::<_, String>(
        "SELECT r.id::text FROM heartbeat_runs r
         WHERE r.status = 'running'
           AND ($1::uuid IS NULL OR r.id > $1::uuid)
           AND ($2::bigint IS NULL OR r.created_at < to_timestamp($2::double precision / 1000))
           AND greatest(r.updated_at, r.process_started_at, r.started_at, r.created_at)
               <= to_timestamp($3::double precision / 1000)
           AND NOT EXISTS (
               SELECT 1 FROM heartbeat_run_events e
               WHERE e.run_id = r.id AND (e.idempotency_key = $4
                   OR e.created_at > to_timestamp($3::double precision / 1000))
           )
         ORDER BY r.id LIMIT $5",
    )
    .bind(after_run_id.map(|id| id.to_string()))
    .bind(recovery_cutoff_ms)
    .bind(threshold_ms)
    .bind(WARNING_KEY)
    .bind(PAGE_SIZE)
    .fetch_all(pool)
    .await?;

    let next_after_run_id = if ids.len() as i64 == PAGE_SIZE {
        ids.last().cloned()
    } else {
        None
    };
    if ids.is_empty() {
        return Ok(WarningPage {
            events: Vec::new(),
            next_after_run_id,
        });
    }

    let mut tx = pool.begin().await?;
    // The advisory lock shares sequence ownership with Node appenders. The
    // row lock shares ownership with Rust terminal writers. Skip either when
    // busy so a writer taking the locks in another order can make progress.
    let locked_ids = sqlx::query_scalar::<_, String>(
        "SELECT r.id::text FROM unnest($1::text[]) AS candidate(id)
         JOIN heartbeat_runs r ON r.id = candidate.id::uuid
         WHERE r.status = 'running' AND pg_try_advisory_xact_lock(hashtext(candidate.id))
         ORDER BY r.id FOR NO KEY UPDATE OF r SKIP LOCKED",
    )
    .bind(&ids)
    .fetch_all(&mut *tx)
    .await?;
    sqlx::query(
        "SELECT set_config('rudder.native_chat_write','native_chat:run_inactivity_warning',true)",
    )
    .execute(&mut *tx)
    .await?;

    // Read the event sequence and activity in a fresh snapshot after taking
    // both locks. A stale candidate must never receive a warning.
    let rows = sqlx::query(
        "WITH active AS (
             SELECT r.org_id, r.id, r.agent_id, coalesce(events.last_seq, 0) AS last_seq,
                 greatest(r.updated_at, r.process_started_at, r.started_at,
                          r.created_at, events.last_event_at) AS last_activity_at
             FROM unnest($1::text[]) AS locked(id)
             JOIN heartbeat_runs r ON r.id = locked.id::uuid
             LEFT JOIN LATERAL (
                 SELECT max(e.seq) AS last_seq, max(e.created_at) AS last_event_at
                 FROM heartbeat_run_events e WHERE e.run_id = r.id
             ) events ON true
             WHERE r.status = 'running'
               AND ($2::bigint IS NULL OR r.created_at < to_timestamp($2::double precision / 1000))
         )
         INSERT INTO heartbeat_run_events
             (org_id, run_id, agent_id, seq, event_type, stream, level, message, payload, idempotency_key)
         SELECT org_id, id, agent_id, last_seq + 1, 'lifecycle', 'system', 'warn', $5,
             jsonb_build_object(
                 'kind', 'inactivity_warning',
                 'minInactivityMs', $4::bigint - $3::bigint,
                 'inactiveMs', $4::bigint - floor(extract(epoch from last_activity_at) * 1000)::bigint,
                 'lastActivityAt', to_char(last_activity_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'),
                 'warnedAt', $7::text
             ), $6
         FROM active WHERE last_activity_at <= to_timestamp($3::double precision / 1000)
         ON CONFLICT (run_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
         RETURNING org_id::text, run_id::text, agent_id::text, seq, payload",
    )
    .bind(&locked_ids)
    .bind(recovery_cutoff_ms)
    .bind(threshold_ms)
    .bind(now.timestamp_millis())
    .bind(MESSAGE)
    .bind(WARNING_KEY)
    .bind(now.to_rfc3339_opts(SecondsFormat::Millis, true))
    .fetch_all(&mut *tx)
    .await?;
    let events = rows
        .into_iter()
        .map(|row| {
            Ok(WarningEvent {
                org_id: row.try_get("org_id")?,
                run_id: row.try_get("run_id")?,
                agent_id: row.try_get("agent_id")?,
                seq: row.try_get("seq")?,
                event_type: "lifecycle",
                stream: "system",
                level: "warn",
                color: None,
                message: MESSAGE,
                payload: row.try_get("payload")?,
            })
        })
        .collect::<Result<Vec<_>, sqlx::Error>>()?;
    tx.commit().await?;
    Ok(WarningPage {
        events,
        next_after_run_id,
    })
}
