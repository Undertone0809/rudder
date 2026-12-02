//! Opportunistic recovery shared with the Node identity worker's durable queue.
use chrono::{DateTime, Utc};
use serde_json::json;
use sqlx::{PgPool, Postgres, Transaction};

#[derive(Debug, Default, PartialEq, Eq)]
pub struct RecoveryReport {
    pub completed: u64,
    pub failed: u64,
    pub escalated: u64,
}

pub async fn recover_credential_revocation_intents(
    pool: &PgPool,
    claim_owner: &str,
    max_claims: usize,
) -> Result<RecoveryReport, sqlx::Error> {
    let now = Utc::now();
    // SQLx describes and executes unnamed statements in separate protocol rounds.
    // A transaction keeps both rounds on one backend with transaction-mode PgBouncer.
    let mut tx = pool.begin().await?;
    let escalated = sqlx::query(
        r#"WITH moved AS (
            UPDATE rudder_identity.credential_revocation_intent
            SET state = 'manual-repair', manual_repair_at = $1, updated_at = $1,
                claim_owner = NULL, claimed_at = NULL,
                last_error = CASE state WHEN 'pending-provider' THEN 'provider_outcome_requires_manual_verification'
                             ELSE 'rudder_revocation_retry_budget_exhausted' END
            WHERE (state = 'pending-provider' AND updated_at < $1::timestamptz - interval '15 minutes')
               OR (state = 'pending-rudder' AND attempt_count >= 8)
            RETURNING id, user_id, operation, provider_completed_at IS NULL AS provider
        )
        INSERT INTO rudder_identity.security_event (id, user_id, event_type, metadata)
        SELECT gen_random_uuid()::text, user_id, 'credential.revocation.manual_repair_required',
               jsonb_build_object('intentId', id, 'operation', operation,
                   'stage', CASE WHEN provider THEN 'provider' ELSE 'rudder' END,
                   'reason', CASE WHEN provider THEN 'provider_outcome_unknown_after_timeout'
                                  ELSE 'retry_budget_exhausted' END)
        FROM moved"#,
    )
    .persistent(false)
    .bind(now)
    .execute(&mut *tx)
    .await?
    .rows_affected();
    tx.commit().await?;

    let mut report = RecoveryReport {
        escalated,
        ..Default::default()
    };
    for _ in 0..max_claims {
        let mut tx = pool.begin().await?;
        let id: Option<String> = sqlx::query_scalar(
            r#"UPDATE rudder_identity.credential_revocation_intent AS intent
               SET claim_owner = $2, claimed_at = $1, updated_at = $1
               WHERE id = (
                   SELECT id FROM rudder_identity.credential_revocation_intent
                   WHERE state = 'pending-rudder' AND next_attempt_at <= $1 AND attempt_count < 8
                     AND (claimed_at IS NULL OR claimed_at < $1::timestamptz - interval '30 seconds')
                   ORDER BY next_attempt_at, created_at LIMIT 1 FOR UPDATE SKIP LOCKED
               ) RETURNING intent.id"#,
        )
        .persistent(false)
    .bind(now)
        .bind(claim_owner)
        .fetch_optional(&mut *tx)
        .await?;
        tx.commit().await?;
        let Some(id) = id else { break };
        match complete(pool, &id, claim_owner).await {
            Ok(()) => report.completed += 1,
            Err(error) => {
                record_failure(pool, &id, claim_owner, now, &error).await?;
                report.failed += 1;
            }
        }
    }
    Ok(report)
}

async fn complete(pool: &PgPool, id: &str, owner: &str) -> Result<(), sqlx::Error> {
    let mut tx = pool.begin().await?;
    // A Node worker can claim an expired lease between claim and completion.
    // Fence the device mutations as well as the final completion event.
    let (user_id, operation, scope): (String, String, String) = sqlx::query_as(
        "SELECT user_id, operation, device_scope FROM rudder_identity.credential_revocation_intent
         WHERE id = $1 AND state = 'pending-rudder' AND claim_owner = $2 FOR UPDATE",
    )
    .persistent(false)
    .bind(id)
    .bind(owner)
    .fetch_one(&mut *tx)
    .await?;
    if scope == "all" {
        let reason = if operation == "global-sign-out" {
            "account-revoked"
        } else {
            &operation
        };
        revoke_devices(&mut tx, &user_id, reason).await?;
    }
    sqlx::query(
        "UPDATE rudder_identity.credential_revocation_intent
         SET state = 'completed', rudder_completed_at = now(), updated_at = now(),
             claim_owner = NULL, claimed_at = NULL, last_error = NULL
         WHERE id = $1",
    )
    .persistent(false)
    .bind(id)
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "INSERT INTO rudder_identity.security_event (id, user_id, event_type, metadata)
         VALUES (gen_random_uuid()::text, $1, 'credential.revocation.completed', $2)",
    )
    .persistent(false)
    .bind(user_id)
    .bind(json!({ "intentId": id, "operation": operation }))
    .execute(&mut *tx)
    .await?;
    tx.commit().await
}

async fn revoke_devices(
    tx: &mut Transaction<'_, Postgres>,
    user_id: &str,
    reason: &str,
) -> Result<(), sqlx::Error> {
    // Match the Node revoker: advance the account epoch even with zero active devices.
    sqlx::query(r#"UPDATE rudder_identity."user" SET auth_epoch = auth_epoch + 1 WHERE id = $1"#)
        .persistent(false)
        .bind(user_id)
        .execute(&mut **tx)
        .await?;
    sqlx::query(
        r#"WITH revoked AS (
            UPDATE rudder_identity.identity_device SET revoked_at = now(), auth_epoch = auth_epoch + 1
            WHERE user_id = $1 AND revoked_at IS NULL RETURNING id
        ), access_keys AS (
            UPDATE rudder_identity.device_access_credential SET revoked_at = now()
            WHERE revoked_at IS NULL AND device_id IN (SELECT id FROM revoked)
        ), refresh_keys AS (
            UPDATE rudder_identity.device_refresh_credential SET revoked_at = now()
            WHERE revoked_at IS NULL AND device_id IN (SELECT id FROM revoked)
        )
        INSERT INTO rudder_identity.security_event (id, user_id, event_type, metadata)
        SELECT gen_random_uuid()::text, $1, 'device.sessions.revoked',
               jsonb_build_object('reason', $2::text, 'count', count(*)) FROM revoked"#,
    )
    .persistent(false)
    .bind(user_id).bind(reason).execute(&mut **tx).await?;
    Ok(())
}

async fn record_failure(
    pool: &PgPool,
    id: &str,
    owner: &str,
    now: DateTime<Utc>,
    error: &sqlx::Error,
) -> Result<(), sqlx::Error> {
    let mut tx = pool.begin().await?;
    let message = error.to_string().chars().take(1000).collect::<String>();
    sqlx::query(
        r#"WITH failed AS (
            UPDATE rudder_identity.credential_revocation_intent
            SET attempt_count = attempt_count + 1, last_error = $3, claim_owner = NULL, claimed_at = NULL,
                next_attempt_at = $4::timestamptz + interval '1 second' * least(60, power(2, least(attempt_count, 6))),
                updated_at = now()
            WHERE id = $1 AND state = 'pending-rudder' AND claim_owner = $2
            RETURNING user_id, operation
        )
        INSERT INTO rudder_identity.security_event (id, user_id, event_type, metadata)
        SELECT gen_random_uuid()::text, user_id, 'credential.revocation.retry_required',
               jsonb_build_object('intentId', $1::text, 'operation', operation, 'stage', 'rudder')
        FROM failed"#,
    )
    .persistent(false)
    .bind(id).bind(owner).bind(message).bind(now).execute(&mut *tx).await?;
    tx.commit().await
}

#[cfg(test)]
#[path = "credential_revocation_tests.rs"]
mod tests;
