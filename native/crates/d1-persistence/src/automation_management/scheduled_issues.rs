//! Claim one trigger and admit all its due Issue runs in the same transaction.
use super::*;
use crate::{
    activity::write_activity,
    goal_writes::lock_organization,
    issue_core_writes::{IssueCoreWriteError, create_scheduled_issue},
};
use sqlx::Acquire;

// Only this module can construct the provenance passed to the Issue writer.
pub(crate) struct ScheduledIssue<'a> {
    org: &'a str,
    definition: &'a Value,
    run_id: String,
}
impl ScheduledIssue<'_> {
    pub(crate) fn org(&self) -> &str {
        self.org
    }
    pub(crate) fn definition(&self) -> &Value {
        self.definition
    }
    pub(crate) fn run_id(&self) -> &str {
        &self.run_id
    }
}

pub async fn tick_scheduled_issues(pool: &PgPool, now: i64) -> Result<u64> {
    let due = sqlx::query_as::<_, (String, String, String)>(
        "SELECT a.org_id::text, a.id::text, t.id::text
         FROM automation_triggers t JOIN automations a ON a.id=t.automation_id AND a.org_id=t.org_id
         WHERE t.kind='schedule' AND t.enabled AND a.status='active' AND a.output_mode='track_issue'
           AND t.next_run_at <= to_timestamp($1::double precision / 1000)
         ORDER BY t.next_run_at, t.created_at, t.id",
    )
    .bind(now)
    .fetch_all(pool)
    .await?;
    let mut dispatched = 0;
    let mut first_error = None;
    for (org, id, trigger) in due {
        // A malformed legacy schedule must not deprive later organizations
        // of their tick. The failed trigger remains due for the next pass.
        match claim(pool, now, &org, &id, &trigger).await {
            Ok(count) => dispatched += count,
            Err(err) => {
                first_error.get_or_insert(err);
            }
        }
    }
    first_error.map_or(Ok(dispatched), Err)
}

async fn claim(pool: &PgPool, now: i64, org: &str, id: &str, trigger: &str) -> Result<u64> {
    let mut tx = pool.begin().await?;
    // A checkout can hold the assignee or parent row before it waits for
    // the organization. Lock contention rolls this claim back for a later pass.
    sqlx::query("SET LOCAL lock_timeout = '500ms'")
        .execute(&mut *tx)
        .await?;
    // Take the Issue writer's organization lock first. The initial scan
    // is only a hint, so revalidate both owners and the due time under lock.
    match lock_organization(&mut tx, org).await {
        Ok(()) => {}
        Err(crate::StoreError::NotFound | crate::StoreError::NotOwned) => return Ok(0),
        Err(crate::StoreError::Database(error)) => return Err(error.into()),
        Err(error) => return Err(http(500, error.to_string())),
    }
    // Manual dispatch can hold the Automation while creating an Issue on
    // another connection. Never wait for that connection under the org lock.
    if sqlx::query(
        "SELECT id FROM automations WHERE id=$1::uuid AND org_id=$2::uuid AND status='active'
        AND output_mode='track_issue' FOR UPDATE SKIP LOCKED",
    )
    .bind(id)
    .bind(org)
    .fetch_optional(&mut *tx)
    .await?
    .is_none()
    {
        return Ok(0);
    }
    let Some(a) = projection::automation(&mut tx, id, false).await? else {
        return Ok(0);
    };
    let Some((cron, zone, due_at)) = sqlx::query_as::<_, (String, String, i64)>(
            "SELECT cron_expression, timezone, floor(extract(epoch FROM next_run_at)*1000)::bigint
             FROM automation_triggers WHERE id=$1::uuid AND automation_id=$2::uuid AND org_id=$3::uuid
             AND kind='schedule' AND enabled AND cron_expression IS NOT NULL AND timezone IS NOT NULL
             AND next_run_at<=to_timestamp($4::double precision/1000) FOR UPDATE SKIP LOCKED"
        )
        .bind(trigger)
        .bind(id)
        .bind(org)
        .bind(now)
        .fetch_optional(&mut *tx)
        .await? else { return Ok(0); };
    let catch_up = a["catchUpPolicy"] == "enqueue_missed_with_cap";
    let mut cursor = if catch_up { due_at } else { now };
    let mut count = 0;
    let next = loop {
        let next = schedule::next_tick(&cron, &zone, cursor)?;
        dispatch(&mut tx, org, &a, id, trigger).await?;
        count += 1;
        match next {
            Some(t) if t <= now && count < 25 && catch_up => cursor = t,
            _ => break next,
        }
    };
    sqlx::query("UPDATE automation_triggers SET next_run_at=$3::timestamptz WHERE org_id=$1::uuid AND id=$2::uuid")
            .bind(org).bind(trigger).bind(next.map(schedule::stamp).transpose()?).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(count)
}

async fn dispatch(tx: &mut Tx<'_>, org: &str, a: &Value, id: &str, trigger: &str) -> Result<()> {
    let producer = ScheduledIssue {
        org,
        definition: a,
        run_id: Uuid::new_v4().to_string(),
    };
    let run = producer.run_id();
    sqlx::query("INSERT INTO automation_runs(id,org_id,automation_id,trigger_id,source,status) VALUES ($1::uuid,$2::uuid,$3::uuid,$4::uuid,'schedule','received')")
        .bind(run).bind(org).bind(id).bind(trigger).execute(&mut **tx).await?;
    let active = if a["concurrencyPolicy"] == "always_enqueue" {
        None
    } else {
        sqlx::query_as::<_, (Option<String>, String)>(
            "SELECT r.id::text, i.id::text FROM issues i
             LEFT JOIN automation_runs r ON r.org_id=i.org_id AND r.automation_id=$2::uuid
               AND r.id::text=i.origin_run_id AND r.linked_issue_id=i.id
             JOIN heartbeat_runs h ON h.org_id=i.org_id AND h.status IN ('queued','running')
               AND (h.id=i.execution_run_id OR h.context_snapshot->>'issueId'=i.id::text)
             WHERE i.org_id=$1::uuid AND i.origin_kind='automation_execution' AND i.origin_id=($2::uuid)::text
               AND i.status IN ('backlog','todo','in_progress','in_review','blocked') AND i.hidden_at IS NULL
             ORDER BY (h.id=i.execution_run_id) IS TRUE DESC, i.updated_at DESC, i.created_at DESC LIMIT 1"
        ).bind(org).bind(id).fetch_optional(&mut **tx).await?
    };
    let (status, issue, existing, failure, result) = if let Some((existing, issue)) = active {
        let (status, result) = if a["concurrencyPolicy"] == "skip_if_active" {
            ("skipped", "Skipped because a live run already exists")
        } else {
            ("coalesced", "Coalesced into an existing live run")
        };
        (status, Some(issue), existing, None, result.to_owned())
    } else {
        let mut nested = tx.begin().await?;
        match create_scheduled_issue(&mut nested, &producer).await {
            Ok(created) => {
                let issue = text(&created, "id")
                    .ok_or_else(|| http(500, "Missing execution Issue ID"))?
                    .to_owned();
                nested.commit().await?;
                let result = format!("Created execution issue {issue}");
                ("issue_created", Some(issue), None, None, result)
            }
            Err(IssueCoreWriteError::Http(code, reason)) if code < 500 => {
                nested.rollback().await?;
                (
                    "failed",
                    None,
                    None,
                    Some(reason),
                    "Execution failed".to_owned(),
                )
            }
            Err(IssueCoreWriteError::Database(err)) => return Err(err.into()),
            Err(err) => return Err(http(500, err.to_string())),
        }
    };
    sqlx::query("UPDATE automation_runs SET status=$3, linked_issue_id=$4::uuid, coalesced_into_run_id=$5::uuid,
        failure_reason=$6, completed_at=CASE WHEN $3='issue_created' THEN NULL ELSE statement_timestamp() END,
        updated_at=statement_timestamp() WHERE org_id=$1::uuid AND id=$2::uuid")
        .bind(org).bind(run).bind(status).bind(&issue).bind(existing).bind(failure).execute(&mut **tx).await?;
    sqlx::query("UPDATE automations SET last_triggered_at=statement_timestamp(),last_enqueued_at=CASE WHEN $3 THEN statement_timestamp() ELSE last_enqueued_at END, updated_at=statement_timestamp() WHERE org_id=$1::uuid AND id=$2::uuid")
        .bind(org).bind(id).bind(issue.is_some()).execute(&mut **tx).await?;
    sqlx::query("UPDATE automation_triggers SET last_fired_at=statement_timestamp(),last_result=$3,updated_at=statement_timestamp() WHERE org_id=$1::uuid AND id=$2::uuid")
        .bind(org).bind(trigger).bind(result).execute(&mut **tx).await?;
    if status == "issue_created"
        && a["notifyOnIssueCreated"] == true
        && let (Some(user), Some(issue)) = (text(a, "notifyOnIssueCreatedUserId"), issue.as_deref())
    {
        write_activity(
            tx,
            org,
            &ActivityActor {
                actor_type: "system",
                actor_id: "automation-issue-notifier".into(),
                run_id: None,
            },
            "automation.issue_created_notification",
            "issue",
            issue,
            Some(&json!({
               "issueId": issue, "automationId": id, "automationTitle": a["title"],
               "userId": user, "source": "automation.issue_created_notification",
            })),
        )
        .await?;
    }
    write_activity(
        tx,
        org,
        &ActivityActor {
            actor_type: "system",
            actor_id: "automation-scheduler".into(),
            run_id: None,
        },
        "automation.run_triggered",
        "automation_run",
        run,
        Some(&json!({
            "automationId": id, "triggerId": trigger, "source": "schedule",
            "status": status, "outputMode": "track_issue",
        })),
    )
    .await?;
    Ok(())
}
