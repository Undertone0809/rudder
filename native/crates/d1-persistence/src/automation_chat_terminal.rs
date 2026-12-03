//! Settle a direct Automation chat run from its already persisted assistant result.

use crate::{Outcome, StoreError, transaction};
use serde_json::Value;
use sqlx::{PgPool, Row};
use uuid::Uuid;

pub struct TerminalEffect {
    pub org_id: Uuid,
    pub run_id: Uuid,
    pub source_chat_message_id: Uuid,
    pub terminal_chat_message_id: Uuid,
}

pub async fn settle(pool: &PgPool, effect: TerminalEffect) -> Result<Outcome, StoreError> {
    use StoreError::AutomationChatTerminalConflict as Conflict;

    let org = effect.org_id.to_string();
    let run_id = effect.run_id.to_string();
    let source_id = effect.source_chat_message_id.to_string();
    let terminal_id = effect.terminal_chat_message_id.to_string();
    let mut tx = transaction::begin(pool).await?;

    // Dispatch locks the Automation before touching its runs. Lock referenced
    // rows before the run so FK actions from deletes can complete in that order.
    let (automation_id, conversation): (String, Option<String>) = sqlx::query_as(
        "SELECT a.id::text, r.linked_chat_conversation_id::text
         FROM automation_runs r JOIN automations a ON a.id=r.automation_id AND a.org_id=r.org_id
         WHERE r.org_id=$1::uuid AND r.id=$2::uuid
         FOR KEY SHARE OF a",
    )
    .bind(&org)
    .bind(&run_id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or(StoreError::NotFound)?;
    let conversation_id = conversation.ok_or(Conflict("run_has_no_linked_chat"))?;
    sqlx::query(
        "SELECT id FROM chat_conversations WHERE org_id=$1::uuid AND id=$2::uuid FOR KEY SHARE",
    )
    .bind(&org)
    .bind(&conversation_id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or(Conflict("linked_chat_not_found"))?;

    let (message_status, payload): (String, Option<Value>) = sqlx::query_as(
        "SELECT terminal.status, terminal.structured_payload
         FROM chat_messages source
         JOIN chat_messages terminal ON terminal.org_id=source.org_id
           AND terminal.conversation_id=source.conversation_id
           AND terminal.chat_turn_id=source.chat_turn_id AND terminal.turn_variant=source.turn_variant
         WHERE source.org_id=$1::uuid AND source.conversation_id=$2::uuid
           AND source.id=$3::uuid AND source.role='user'
           AND terminal.id=$4::uuid AND terminal.role='assistant'
         FOR SHARE OF source, terminal",
    )
    .bind(&org)
    .bind(&conversation_id)
    .bind(&source_id)
    .bind(&terminal_id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or(Conflict("result_does_not_match_source_turn"))?;

    let (status, metadata, failure_reason) = match (message_status.as_str(), payload.as_ref()) {
        ("completed", Some(payload)) => ("completed", &payload["automationChatRun"], None),
        ("stopped", Some(payload)) => ("failed", &payload["automationChatRun"], None),
        ("failed", Some(payload)) if payload["eventType"] == "automation_chat_run_result" => (
            "failed",
            payload,
            Some(
                payload["failureReason"]
                    .as_str()
                    .ok_or(Conflict("result_metadata_mismatch"))?,
            ),
        ),
        ("completed" | "stopped" | "failed", _) => {
            return Err(Conflict("result_metadata_mismatch"));
        }
        _ => return Err(Conflict("assistant_result_not_terminal")),
    };
    if metadata["automationId"] != automation_id.as_str()
        || metadata["runId"] != run_id.as_str()
        || metadata["status"] != message_status.as_str()
    {
        return Err(Conflict("result_metadata_mismatch"));
    }

    // Use a fresh snapshot after acquiring the referenced-row locks. A delete,
    // relink, or competing settlement could have won since the initial read.
    let run = sqlx::query(
        "SELECT status, terminal_chat_message_id::text, last_chat_message_id::text,
                completed_at IS NOT NULL AS has_completed_at, failure_reason
         FROM automation_runs
         WHERE org_id=$1::uuid AND id=$2::uuid AND automation_id=$3::uuid
           AND linked_chat_conversation_id=$4::uuid AND started_chat_message_id=$5::uuid
           AND linked_issue_id IS NULL
         FOR NO KEY UPDATE",
    )
    .bind(&org)
    .bind(&run_id)
    .bind(&automation_id)
    .bind(&conversation_id)
    .bind(&source_id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or(Conflict("run_binding_changed"))?;
    let stored_status: &str = run.try_get("status")?;
    let stored_terminal: Option<&str> = run.try_get("terminal_chat_message_id")?;
    if stored_status == status
        && stored_terminal == Some(terminal_id.as_str())
        && run.try_get::<Option<&str>, _>("last_chat_message_id")? == stored_terminal
        && run.try_get::<bool, _>("has_completed_at")?
        && (failure_reason.is_none()
            || run.try_get::<Option<&str>, _>("failure_reason")? == failure_reason)
    {
        tx.commit().await?;
        return Ok(Outcome::Noop);
    }
    if stored_status != "running" || stored_terminal.is_some() {
        return Err(Conflict("run_already_settled"));
    }

    let updated = sqlx::query(
        "UPDATE automation_runs
         SET status=$3, terminal_chat_message_id=$4::uuid, last_chat_message_id=$4::uuid,
             failure_reason=COALESCE($5, failure_reason),
             completed_at=statement_timestamp(), updated_at=statement_timestamp()
         WHERE org_id=$1::uuid AND id=$2::uuid AND status='running' AND terminal_chat_message_id IS NULL",
    )
    .bind(&org)
    .bind(&run_id)
    .bind(status)
    .bind(&terminal_id)
    .bind(failure_reason)
    .execute(&mut *tx)
    .await?;
    if updated.rows_affected() != 1 {
        return Err(Conflict("run_already_settled"));
    }
    tx.commit().await?;
    Ok(Outcome::Applied)
}
