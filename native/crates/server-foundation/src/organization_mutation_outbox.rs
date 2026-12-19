use crate::live_events::{LiveEventError, LiveEventPublisher};
use serde_json::Value;
use sqlx::PgPool;
use std::time::Duration;
use tokio::{
    sync::oneshot,
    task::JoinHandle,
    time::{MissedTickBehavior, interval},
};

const POLL_INTERVAL: Duration = Duration::from_secs(1);
const BATCH_SIZE: i64 = 50;
const MAX_ERROR_LENGTH: usize = 2_000;

pub(crate) struct OutboxWorker {
    // Dropping the sender also stops the worker when the runtime is dropped.
    stop: Option<oneshot::Sender<()>>,
    task: Option<JoinHandle<()>>,
}

impl OutboxWorker {
    pub(crate) fn start(pool: PgPool, publisher: LiveEventPublisher) -> Self {
        let (stop, mut stopped) = oneshot::channel();
        let mut publisher_shutdown = publisher.shutdown_receiver();
        let task = tokio::spawn(async move {
            let mut ticks = interval(POLL_INTERVAL);
            ticks.set_missed_tick_behavior(MissedTickBehavior::Skip);
            loop {
                let next_batch = async {
                    ticks.tick().await;
                    drain_batch(&pool, &publisher).await
                };
                // A cancelled batch leaves unsettled rows recoverable after the lease.
                tokio::select! {
                    biased;
                    _ = &mut stopped => break,
                    _ = publisher_shutdown.wait_for(|closed| *closed) => break,
                    result = next_batch => {
                        if let Err(error) = result {
                            tracing::warn!(%error, "organization mutation outbox drain failed");
                        }
                    }
                }
            }
        });
        Self {
            stop: Some(stop),
            task: Some(task),
        }
    }

    pub(crate) async fn shutdown(&mut self) {
        drop(self.stop.take());
        if let Some(task) = self.task.take()
            && let Err(error) = task.await
        {
            tracing::warn!(%error, "organization mutation outbox worker stopped unexpectedly");
        }
    }
}

type ClaimedRow = (String, String, String, Value, i32);

async fn claim_batch(pool: &PgPool) -> Result<Vec<ClaimedRow>, sqlx::Error> {
    sqlx::query_as(
        "WITH claim AS (
            SELECT id
            FROM organization_mutation_outbox
            WHERE state = 'pending' AND next_attempt_at <= now()
            ORDER BY next_attempt_at ASC, created_at ASC, id ASC
            FOR UPDATE SKIP LOCKED
            LIMIT $1
        )
        UPDATE organization_mutation_outbox AS outbox
        SET attempts = outbox.attempts + 1,
            next_attempt_at = now() + interval '1 second'
        FROM claim
        WHERE outbox.id = claim.id
        RETURNING outbox.id::text, outbox.org_id::text, outbox.event_type,
            outbox.payload, outbox.attempts",
    )
    .bind(BATCH_SIZE)
    .fetch_all(pool)
    .await
}

async fn mark_published(pool: &PgPool, id: &str, attempt: i32) -> Result<(), sqlx::Error> {
    sqlx::query(
        "UPDATE organization_mutation_outbox
        SET state = 'published', published_at = now(), last_error = NULL
        WHERE id = $1::uuid AND state = 'pending' AND attempts = $2",
    )
    .bind(id)
    .bind(attempt)
    .execute(pool)
    .await?;
    Ok(())
}

async fn mark_failed(
    pool: &PgPool,
    id: &str,
    attempt: i32,
    error: &str,
) -> Result<(), sqlx::Error> {
    let truncated = String::from_utf16_lossy(
        &error
            .encode_utf16()
            .take(MAX_ERROR_LENGTH)
            .collect::<Vec<_>>(),
    );
    sqlx::query(
        "UPDATE organization_mutation_outbox
        SET last_error = $3,
            next_attempt_at = now() + make_interval(
                secs => LEAST(60::double precision, GREATEST(1::double precision,
                    power(2::double precision, LEAST(attempts, 6)::double precision)))
            )
        WHERE id = $1::uuid AND state = 'pending' AND attempts = $2",
    )
    .bind(id)
    .bind(attempt)
    .bind(truncated)
    .execute(pool)
    .await?;
    Ok(())
}

async fn drain_batch(pool: &PgPool, publisher: &LiveEventPublisher) -> Result<(), sqlx::Error> {
    for (id, org_id, event_type, payload, attempt) in claim_batch(pool).await? {
        let dedupe_key = format!("organization-mutation-outbox:{id}");
        let delivery = match publisher.publish(&org_id, &event_type, payload, Some(&dedupe_key)) {
            Ok(_) => mark_published(pool, &id, attempt)
                .await
                .map_err(|error| error.to_string()),
            Err(LiveEventError::InvalidType) => Err(format!(
                "Unsupported organization mutation outbox event type: {event_type}"
            )),
            Err(error) => Err(error.to_string()),
        };
        if let Err(error) = delivery {
            mark_failed(pool, &id, attempt, &error).await?;
            tracing::warn!(
                %error,
                outbox_id = %id,
                %org_id,
                "organization mutation outbox delivery failed"
            );
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::postgres_test_support::{Database, ORG, OTHER};
    use serde_json::json;

    async fn insert_event(pool: &PgPool, org: &str, event_type: &str, attempts: i32) -> String {
        sqlx::query_scalar(
            "WITH activity AS (
                INSERT INTO activity_log (org_id, actor_type, actor_id, action, entity_type, entity_id)
                VALUES ($1::uuid, 'system', 'outbox-fixture', 'issue.updated', 'issue', 'fixture')
                RETURNING id
            )
            INSERT INTO organization_mutation_outbox (org_id, activity_id, event_type, payload, attempts)
            SELECT $1::uuid, id, $2, '{\"action\":\"issue.updated\"}'::jsonb, $3 FROM activity
            RETURNING id::text",
        )
        .bind(org)
        .bind(event_type)
        .bind(attempts)
        .fetch_one(pool)
        .await
        .unwrap()
    }

    async fn receipt(pool: &PgPool, id: &str) -> (String, i32, bool, Option<String>) {
        sqlx::query_as(
            "SELECT state, attempts, published_at IS NOT NULL, last_error
            FROM organization_mutation_outbox WHERE id=$1::uuid",
        )
        .bind(id)
        .fetch_one(pool)
        .await
        .unwrap()
    }

    #[tokio::test]
    #[ignore = "requires disposable PostgreSQL binaries"]
    async fn outbox_drain_publishes_once_and_fences_expired_attempts() {
        let database = Database::start().await;
        let pool = &database.pool;
        let published = insert_event(pool, ORG, "activity.logged", 0).await;
        let invalid = insert_event(pool, ORG, "unknown.event", 5).await;
        let locked = insert_event(pool, OTHER, "activity.logged", 0).await;
        let publisher = LiveEventPublisher::new();

        let mut lock = pool.begin().await.unwrap();
        sqlx::query("SELECT id FROM organization_mutation_outbox WHERE id=$1::uuid FOR UPDATE")
            .bind(&locked)
            .execute(&mut *lock)
            .await
            .unwrap();

        drain_batch(pool, &publisher).await.unwrap();
        assert_eq!(
            receipt(pool, &published).await,
            ("published".into(), 1, true, None)
        );
        assert_eq!(
            receipt(pool, &locked).await,
            ("pending".into(), 0, false, None)
        );
        assert_eq!(
            receipt(pool, &invalid).await,
            (
                "pending".into(),
                6,
                false,
                Some("Unsupported organization mutation outbox event type: unknown.event".into())
            )
        );
        let backed_off: bool = sqlx::query_scalar(
            "SELECT next_attempt_at > now() + interval '55 seconds'
            FROM organization_mutation_outbox WHERE id=$1::uuid",
        )
        .bind(&invalid)
        .fetch_one(pool)
        .await
        .unwrap();
        assert!(backed_off);

        drain_batch(pool, &publisher).await.unwrap();
        assert_eq!(
            publisher
                .publish(ORG, "activity.logged", json!({}), None)
                .unwrap()
                .id,
            2,
            "only the first outbox delivery enters the process-local publisher"
        );
        lock.commit().await.unwrap();

        let first_claim = claim_batch(pool).await.unwrap();
        assert_eq!(first_claim.len(), 1);
        assert_eq!(first_claim[0].0, locked);
        assert_eq!(first_claim[0].1, OTHER);
        assert_eq!(first_claim[0].4, 1);
        sqlx::query(
            "UPDATE organization_mutation_outbox SET next_attempt_at=now() WHERE id=$1::uuid",
        )
        .bind(&locked)
        .execute(pool)
        .await
        .unwrap();
        let refreshed_claim = claim_batch(pool).await.unwrap();
        assert_eq!(refreshed_claim.len(), 1);
        assert_eq!(refreshed_claim[0].4, 2);
        mark_published(pool, &locked, 1).await.unwrap();
        mark_failed(pool, &locked, 1, "stale attempt")
            .await
            .unwrap();
        assert_eq!(
            receipt(pool, &locked).await,
            ("pending".into(), 2, false, None)
        );
        mark_published(pool, &locked, 2).await.unwrap();
        assert_eq!(
            receipt(pool, &locked).await,
            ("published".into(), 2, true, None)
        );
    }
}
