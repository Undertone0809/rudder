#![allow(dead_code)]
mod support;

use chrono::{DateTime, Duration, Utc};
use rudder_d1_persistence::run_inactivity_warnings::warn_inactive_runs;
use serde_json::Value;
use sqlx::PgPool;
use support::{Database, ORG, OTHER};
use uuid::Uuid;

const KEY: &str = "run-inactivity-warning:24h:v1";

async fn seed_run(pool: &PgPool, org: &str, at: DateTime<Utc>, native: bool) -> (String, String) {
    let mut tx = pool.begin().await.unwrap();
    sqlx::query(
        "SELECT set_config('rudder.native_chat_write','native_chat:warning_test_fixture',true)",
    )
    .execute(&mut *tx)
    .await
    .unwrap();
    let authority = if native { "native_rust" } else { "legacy_ts" };
    let agent: String = sqlx::query_scalar(
        "INSERT INTO agents(org_id,name,role,status) VALUES ($1::uuid,'Fixture','general','running') RETURNING id::text",
    ).bind(org).fetch_one(&mut *tx).await.unwrap();
    let wake: String = sqlx::query_scalar(
        "INSERT INTO agent_wakeup_requests(org_id,agent_id,source,status,execution_authority)
         VALUES ($1::uuid,$2::uuid,'on_demand','claimed',$3) RETURNING id::text",
    )
    .bind(org)
    .bind(&agent)
    .bind(authority)
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    let run: String = sqlx::query_scalar(
        "INSERT INTO heartbeat_runs(org_id,agent_id,wakeup_request_id,status,invocation_source,
                     scene,target_type,target_id,idempotency_key,session_intent_json,
                     execution_authority,created_at,started_at,updated_at)
         VALUES ($1::uuid,$2::uuid,$3::uuid,'running','on_demand','heartbeat','wakeup_request',$3::uuid::text,
                 'warning-fixture:' || $3::uuid::text,
                 '{\"kind\":\"fresh\",\"reuseScope\":\"none\",\"sourceRunId\":null,\"sessionId\":null,\"sessionParams\":null}',
                 $4,$5::text::timestamptz,$5::text::timestamptz,$5::text::timestamptz) RETURNING id::text",
    ).bind(org).bind(agent).bind(&wake).bind(authority).bind(at.to_rfc3339()).fetch_one(&mut *tx).await.unwrap();
    tx.commit().await.unwrap();
    (run, wake)
}

#[tokio::test]
async fn warns_at_the_threshold_for_both_owners_without_changing_the_run_or_wakeup() {
    let db = Database::start().await;
    let now = "2026-12-07T00:00:00.123Z".parse::<DateTime<Utc>>().unwrap();
    let old = now - Duration::hours(24);
    let (legacy, wake) = seed_run(&db.pool, ORG, old, false).await;
    let (native, _) = seed_run(&db.pool, OTHER, old, true).await;
    let (fresh, _) = seed_run(&db.pool, ORG, old, false).await;
    sqlx::query(
        "INSERT INTO heartbeat_run_events (org_id, run_id, agent_id, seq, event_type, created_at)
         SELECT org_id,id,agent_id,7,'stdout',$2::text::timestamptz FROM heartbeat_runs WHERE id=$1::uuid",
    ).bind(&fresh).bind((old + Duration::milliseconds(1)).to_rfc3339()).execute(&db.pool).await.unwrap();
    sqlx::query(
        "INSERT INTO heartbeat_run_events (org_id, run_id, agent_id, seq, event_type, created_at)
         SELECT org_id,id,agent_id,7,'stdout',$2::text::timestamptz FROM heartbeat_runs WHERE id=$1::uuid",
    ).bind(&legacy).bind(old.to_rfc3339()).execute(&db.pool).await.unwrap();

    let cutoff = warn_inactive_runs(&db.pool, None, Some(old.timestamp_millis()), now)
        .await
        .unwrap();
    assert!(
        cutoff.events.is_empty(),
        "startup excludes runs created at its cutoff"
    );
    let (first, second) = tokio::join!(
        warn_inactive_runs(&db.pool, None, None, now),
        warn_inactive_runs(&db.pool, None, None, now),
    );
    let actual = first
        .unwrap()
        .events
        .into_iter()
        .chain(second.unwrap().events)
        .collect::<Vec<_>>();
    assert_eq!(actual.len(), 2);
    for (id, org, seq) in [(&legacy, ORG, 8), (&native, OTHER, 1)] {
        let event = actual.iter().find(|event| &event.run_id == id).unwrap();
        assert_eq!(event.org_id, org);
        assert_eq!(event.seq, seq);
        assert_eq!(event.event_type, "lifecycle");
        assert_eq!(event.level, "warn");
        assert_eq!(
            event.message,
            "Run has had no recorded activity for 24h 0m; it remains running"
        );
        assert_eq!(
            event.payload,
            serde_json::json!({
                "kind":"inactivity_warning", "minInactivityMs":86_400_000, "inactiveMs":86_400_000,
                "lastActivityAt":"2026-12-06T00:00:00.123Z", "warnedAt":"2026-12-07T00:00:00.123Z"
            })
        );
    }

    let ledger: Vec<(String, Value)> = sqlx::query_as(
        "SELECT run_id::text, payload FROM heartbeat_run_events WHERE idempotency_key=$1",
    )
    .bind(KEY)
    .fetch_all(&db.pool)
    .await
    .unwrap();
    assert_eq!(ledger.len(), 2);
    let (run_status, wake_status, agent_status): (String, String, String) = sqlx::query_as(
        "SELECT r.status, w.status, a.status FROM heartbeat_runs r
         JOIN agent_wakeup_requests w ON w.id=r.wakeup_request_id JOIN agents a ON a.id=r.agent_id
         WHERE r.id=$1::uuid AND w.id=$2::uuid AND r.finished_at IS NULL AND w.finished_at IS NULL",
    )
    .bind(&legacy)
    .bind(wake)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(
        (
            run_status.as_str(),
            wake_status.as_str(),
            agent_status.as_str()
        ),
        ("running", "claimed", "running")
    );
    assert!(
        warn_inactive_runs(&db.pool, None, None, now)
            .await
            .unwrap()
            .events
            .is_empty()
    );
}

#[tokio::test]
async fn pages_warnings_and_skips_busy_runs_until_the_next_sweep() {
    let db = Database::start().await;
    let now = "2026-12-07T00:00:00Z".parse::<DateTime<Utc>>().unwrap();
    let old = now - Duration::hours(48);
    let (busy, _) = seed_run(&db.pool, ORG, old, false).await;
    let (legacy, _) = seed_run(&db.pool, ORG, old, false).await;
    let (appending, _) = seed_run(&db.pool, ORG, old, false).await;
    let (finishing, _) = seed_run(&db.pool, OTHER, old, true).await;
    sqlx::query(
        "INSERT INTO heartbeat_runs(org_id,agent_id,status,invocation_source,created_at,started_at,updated_at)
         SELECT r.org_id,r.agent_id,'running','on_demand',r.created_at,r.started_at,r.updated_at
         FROM heartbeat_runs r, generate_series(1,100) WHERE r.id=$1::uuid",
    ).bind(&legacy).execute(&db.pool).await.unwrap();
    let mut actor = db.pool.begin().await.unwrap();
    sqlx::query("SELECT 1 FROM heartbeat_runs WHERE id=$1::uuid FOR UPDATE")
        .bind(&busy)
        .execute(&mut *actor)
        .await
        .unwrap();
    let mut appender = db.pool.begin().await.unwrap();
    sqlx::query("SELECT pg_advisory_xact_lock(hashtext($1))")
        .bind(&appending)
        .execute(&mut *appender)
        .await
        .unwrap();
    let mut terminal = db.pool.begin().await.unwrap();
    sqlx::query("SELECT 1 FROM heartbeat_runs WHERE id=$1::uuid FOR NO KEY UPDATE")
        .bind(&finishing)
        .execute(&mut *terminal)
        .await
        .unwrap();

    let first = warn_inactive_runs(&db.pool, None, None, now).await.unwrap();
    let after = Uuid::parse_str(first.next_after_run_id.as_deref().unwrap()).unwrap();
    let rest = warn_inactive_runs(&db.pool, Some(after), None, now)
        .await
        .unwrap();
    assert!(rest.next_after_run_id.is_none());
    let all = first
        .events
        .into_iter()
        .chain(rest.events)
        .collect::<Vec<_>>();
    assert_eq!(all.len(), 101);
    assert!(all.iter().all(|event| {
        event.run_id != busy && event.run_id != appending && event.run_id != finishing
    }));
    sqlx::query(
        "INSERT INTO heartbeat_run_events (org_id, run_id, agent_id, seq, event_type, created_at)
         SELECT org_id,id,agent_id,1,'stdout',$2::text::timestamptz FROM heartbeat_runs WHERE id=$1::uuid",
    ).bind(&appending).bind(now.to_rfc3339()).execute(&mut *appender).await.unwrap();
    appender.commit().await.unwrap();
    sqlx::query(
        "SELECT set_config('rudder.native_chat_write','native_chat:warning_test_fixture',true)",
    )
    .execute(&mut *terminal)
    .await
    .unwrap();
    sqlx::query("UPDATE heartbeat_runs SET status='succeeded' WHERE id=$1::uuid")
        .bind(&finishing)
        .execute(&mut *terminal)
        .await
        .unwrap();
    terminal.commit().await.unwrap();
    actor.rollback().await.unwrap();
    let retry = warn_inactive_runs(&db.pool, None, None, now).await.unwrap();
    assert_eq!(retry.events.len(), 1);
    assert_eq!(retry.events[0].run_id, busy);
}
