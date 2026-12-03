//! One Board decision that requests changes without applying approval effects.
use crate::{
    activity::{ActivityActor, write_activity},
    agent_core::{NativeAgentAccess, NativeAgentAuthorizer},
    approval_reads::projection,
    request_reads::redaction::row,
};
use serde_json::json;
use sqlx::PgPool;
use thiserror::Error;

#[derive(Debug, Error)]
pub enum ApprovalRevisionError {
    #[error("{1}")]
    Http(u16, &'static str),
    #[error(transparent)]
    Database(#[from] sqlx::Error),
    #[error(transparent)]
    Json(#[from] serde_json::Error),
}

pub async fn request_revision(
    pool: &PgPool,
    approval_id: &str,
    actor_id: &str,
    decided_by_user_id: &str,
    decision_note: Option<&str>,
    authorizer: &dyn NativeAgentAuthorizer,
) -> Result<String, ApprovalRevisionError> {
    let attempt = || {
        revise(
            pool,
            approval_id,
            actor_id,
            decided_by_user_id,
            decision_note,
            authorizer,
        )
    };
    let result = attempt().await;
    // A PostgreSQL serialization failure proves rollback. Recheck the now
    // visible state once, so simultaneous requests cannot add two audits.
    if let Err(ApprovalRevisionError::Database(error)) = &result
        && error
            .as_database_error()
            .is_some_and(|db| db.code().as_deref() == Some("40001"))
    {
        return attempt().await;
    }
    result
}

async fn revise(
    pool: &PgPool,
    approval_id: &str,
    actor_id: &str,
    decided_by_user_id: &str,
    decision_note: Option<&str>,
    authorizer: &dyn NativeAgentAuthorizer,
) -> Result<String, ApprovalRevisionError> {
    use ApprovalRevisionError::Http;
    let mut tx = pool.begin().await?;
    // The credential and organization checks must read the same snapshot.
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ")
        .execute(&mut *tx)
        .await?;
    let (id, org, kind, status) = sqlx::query_as::<_, (String, String, String, String)>(
        "SELECT id::text, org_id::text, type, status FROM approvals WHERE id=$1::uuid",
    )
    .bind(approval_id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or(Http(404, "Approval not found"))?;

    match authorizer.revalidate(&mut tx, &org).await? {
        NativeAgentAccess::Authorized => {}
        NativeAgentAccess::Unauthorized => return Err(Http(401, "Unauthorized")),
        NativeAgentAccess::Forbidden => {
            return Err(Http(403, "User does not have access to this organization"));
        }
    }
    if kind == "goal_change" {
        return Err(Http(
            422,
            "Reject this Goal update with feedback so the Owner can submit a new proposal",
        ));
    }
    if status != "pending" {
        return Err(Http(422, "Only pending approvals can request revision"));
    }

    let raw: String = sqlx::query_scalar(&format!(
        "UPDATE approvals t SET status='revision_requested', decision_note=$3, decided_by_user_id=$4,
         decided_at=statement_timestamp(), updated_at=statement_timestamp()
         WHERE t.id=$1::uuid AND t.org_id=$2::uuid AND t.status='pending' RETURNING {}::text",
        projection("approvals"),
    ))
    .bind(&id)
    .bind(&org)
    .bind(decision_note)
    .bind(decided_by_user_id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or(Http(422, "Only pending approvals can request revision"))?;
    write_activity(
        &mut tx,
        &org,
        &ActivityActor {
            actor_type: "user",
            actor_id: actor_id.to_owned(),
            run_id: None,
        },
        "approval.revision_requested",
        "approval",
        &id,
        Some(&json!({"type":kind})),
    )
    .await?;
    let response = row(&raw, true)?;
    tx.commit().await?;
    Ok(response)
}
