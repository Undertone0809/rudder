//! One Issue producer for all delivery sources. Only a persisted Chat
//! definition can select the separate Chat owner. Errors never select it.
use super::*;
use crate::{
    activity::write_activity,
    goal_writes::lock_organization,
    issue_core_writes::{IssueCoreWriteError, create_automation_issue},
};
use sqlx::Acquire;

pub enum DispatchResult {
    Accepted(Value),
    Chat,
}

// Only this module can construct the provenance passed to the Issue writer.
pub(crate) struct AutomationIssue<'a> {
    org: &'a str,
    definition: &'a Value,
    run_id: String,
}
impl AutomationIssue<'_> {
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

/// The initial read tells us which organization to lock. Recheck the locked
/// row before admitting any work; an output-mode change requires a retry.
pub(super) async fn locked_definition(tx: &mut Tx<'_>, id: &str) -> Result<Value> {
    let org =
        sqlx::query_scalar::<_, String>("SELECT org_id::text FROM automations WHERE id=$1::uuid")
            .bind(id)
            .fetch_optional(&mut **tx)
            .await?
            .ok_or_else(|| http(404, "Automation not found"))?;
    match lock_organization(tx, &org).await {
        Ok(()) => (),
        Err(crate::StoreError::Database(error)) => return Err(error.into()),
        Err(crate::StoreError::NotFound) => return Err(http(404, "Automation not found")),
        Err(_) => return Err(http(503, "Automation is unavailable")),
    }
    let row = projection::automation(tx, id, true)
        .await?
        .filter(|a| a["orgId"] == org)
        .ok_or_else(|| http(404, "Automation not found"))?;
    Ok(row)
}

pub async fn run_manual(
    pool: &PgPool,
    authorizer: &dyn NativeAgentAuthorizer,
    actor: Actor<'_>,
    automation_id: &str,
    input: Value,
) -> Result<DispatchResult> {
    if !matches!(actor.kind, "user" | "agent") || actor.id.is_empty() {
        return Err(http(401, "Unauthorized"));
    }
    let input = validation::normalize_run_input(input)?;
    let id = uuid(automation_id)?;
    let mut tx = pool.begin().await?;
    let automation = locked_definition(&mut tx, &id).await?;
    let org = text(&automation, "orgId").expect("stored automation organization");
    authorize_actor(
        &mut tx,
        authorizer,
        org,
        &actor,
        text(&automation, "assigneeAgentId"),
    )
    .await?;
    board_can_assign(&mut tx, org, &actor).await?;
    if automation["status"] != "active" {
        return Err(http(409, "Automation is not active"));
    }

    let trigger = if let Some(trigger_id) = text(&input, "triggerId") {
        let trigger = projection::trigger(&mut tx, trigger_id, true)
            .await?
            .ok_or_else(|| http(404, "Automation trigger not found"))?;
        if trigger["orgId"] != org || trigger["automationId"] != id {
            return Err(http(403, "Trigger does not belong to automation"));
        }
        if trigger["enabled"] != true {
            return Err(http(409, "Automation trigger is not active"));
        }
        Some(trigger)
    } else {
        None
    };
    if automation["outputMode"] == "chat_output" {
        return Ok(DispatchResult::Chat);
    }
    let delivery = Delivery {
        actor: Some(&actor),
        source: text(&input, "source").expect("validated source"),
        trigger: trigger.as_ref().and_then(|v| text(v, "id")),
        key: text(&input, "idempotencyKey"),
        payload: input.get("payload"),
    };
    accept(tx, &automation, delivery).await
}

pub(super) struct Delivery<'a> {
    pub actor: Option<&'a Actor<'a>>,
    pub source: &'a str,
    pub trigger: Option<&'a str>,
    pub key: Option<&'a str>,
    pub payload: Option<&'a Value>,
}

pub(super) async fn accept(
    mut tx: Tx<'_>,
    a: &Value,
    delivery: Delivery<'_>,
) -> Result<DispatchResult> {
    let run = dispatch(&mut tx, a, delivery).await?;
    let value = projection::project_run(&mut tx, text(a, "orgId").unwrap(), &run).await?;
    tx.commit().await?;
    Ok(DispatchResult::Accepted(value))
}

pub(super) async fn dispatch(tx: &mut Tx<'_>, a: &Value, delivery: Delivery<'_>) -> Result<String> {
    if a["outputMode"] != "track_issue" {
        return Err(http(409, "Unsupported automation output mode"));
    }
    let org = text(a, "orgId").expect("stored organization");
    let id = text(a, "id").expect("stored automation");
    let Delivery {
        actor,
        source,
        trigger,
        key,
        payload,
    } = delivery;
    // The same definition lock serializes concurrent deliveries. Authorization
    // (including the current trigger secret) must precede every replay.
    if let Some(key) = key.filter(|v| !v.is_empty())
        && let Some(existing) = sqlx::query_scalar::<_, String>(
            "SELECT id::text FROM automation_runs WHERE org_id=$1::uuid AND automation_id=$2::uuid
             AND source=$3 AND trigger_id IS NOT DISTINCT FROM $4::uuid AND idempotency_key=$5
             ORDER BY created_at DESC LIMIT 1",
        )
        .bind(org)
        .bind(id)
        .bind(source)
        .bind(trigger)
        .bind(key)
        .fetch_optional(&mut **tx)
        .await?
    {
        return Ok(existing);
    }
    let producer = AutomationIssue {
        org,
        definition: a,
        run_id: Uuid::new_v4().to_string(),
    };
    let run = producer.run_id();
    sqlx::query("INSERT INTO automation_runs(id,org_id,automation_id,trigger_id,source,status,idempotency_key,trigger_payload)
                 VALUES ($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5,'received',$6,$7::jsonb)")
        .bind(run).bind(org).bind(id).bind(trigger).bind(source).bind(key)
        .bind(payload.filter(|v| !v.is_null())).execute(&mut **tx).await?;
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
        match create_automation_issue(&mut nested, &producer).await {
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
    if let Some(trigger) = trigger {
        sqlx::query("UPDATE automation_triggers SET last_fired_at=statement_timestamp(),last_result=$3,updated_at=statement_timestamp() WHERE org_id=$1::uuid AND id=$2::uuid")
        .bind(org).bind(trigger).bind(result).execute(&mut **tx).await?;
    }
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

    let mut details = json!({"automationId":id,"source":source,"status":status});
    if let Some(actor) = actor {
        audit(
            tx,
            org,
            actor,
            "automation.run_triggered",
            "automation_run",
            run,
            details,
        )
        .await?;
    } else {
        details["triggerId"] = json!(trigger);
        details["outputMode"] = a["outputMode"].clone();
        write_activity(
            tx,
            org,
            &ActivityActor {
                actor_type: "system",
                actor_id: if source == "schedule" {
                    "automation-scheduler"
                } else {
                    "automation-webhook"
                }
                .into(),
                run_id: None,
            },
            "automation.run_triggered",
            "automation_run",
            run,
            Some(&details),
        )
        .await?;
    }
    Ok(producer.run_id)
}
