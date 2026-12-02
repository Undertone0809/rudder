//! Public Activity creation appends one client-attributed audit row. Domain
//! mutation activity has separate outbox, idempotency and effect contracts.
use crate::{
    activity_reads::{activity_row_json, utc_stamp},
    agent_core::{NativeAgentAccess, NativeAgentAuthorizer},
    request_reads::redaction::sanitize_record,
};
use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;
use sqlx::PgPool;
use thiserror::Error;
use uuid::Uuid;

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActivityCreateInput {
    #[serde(default = "system_actor")]
    pub actor_type: String,
    pub actor_id: String,
    pub action: String,
    pub entity_type: String,
    pub entity_id: String,
    pub agent_id: Option<String>,
    pub details: Option<Box<RawValue>>,
}

fn system_actor() -> String {
    "system".to_owned()
}

#[derive(Debug, Error)]
pub enum ActivityCreateError {
    #[error("{1}")]
    Http(u16, String),
    #[error("activity database error: {0}")]
    Database(#[from] sqlx::Error),
}

fn invalid_input() -> ActivityCreateError {
    ActivityCreateError::Http(400, "Validation error".into())
}

/// The trusted caller supplies the authenticated Board credential separately
/// from the event's actor fields. Revalidate it on the insertion transaction.
pub async fn create_activity(
    pool: &PgPool,
    org_id: &str,
    input: &ActivityCreateInput,
    board_authorizer: &dyn NativeAgentAuthorizer,
) -> Result<String, ActivityCreateError> {
    if !matches!(input.actor_type.as_str(), "agent" | "user" | "system")
        || input.actor_id.is_empty()
        || input.action.is_empty()
        || input.entity_type.is_empty()
        || input.entity_id.is_empty()
        || input
            .agent_id
            .as_deref()
            .is_some_and(|id| Uuid::parse_str(id).is_err() || id.len() != 36)
    {
        return Err(invalid_input());
    }
    let details = input
        .details
        .as_deref()
        .map(|raw| sanitize_record(raw.get()))
        .transpose()
        .map_err(|_| invalid_input())?;

    let mut tx = pool.begin().await?;
    match board_authorizer.revalidate(&mut tx, org_id).await? {
        NativeAgentAccess::Authorized => {}
        NativeAgentAccess::Unauthorized => {
            return Err(ActivityCreateError::Http(401, "Unauthorized".into()));
        }
        NativeAgentAccess::Forbidden => {
            return Err(ActivityCreateError::Http(
                403,
                "User does not have access to this organization".into(),
            ));
        }
    }

    // A supplied agent is an optional relational reference. Lock its current
    // organization through commit. Missing/inaccessible references have the
    // same public failure as a missing legacy foreign key.
    if let Some(agent) = &input.agent_id {
        sqlx::query("SELECT 1 FROM agents WHERE id=$1::uuid AND org_id=$2::uuid FOR SHARE")
            .bind(agent)
            .bind(org_id)
            .fetch_one(&mut *tx)
            .await?;
    }
    let query = format!(
        "WITH inserted AS (
            INSERT INTO activity_log (org_id,actor_type,actor_id,action,entity_type,entity_id,agent_id,details)
            VALUES ($1::uuid,$2,$3,$4,$5,$6,$7::uuid,$8::jsonb)
            RETURNING *
         )
         SELECT ({} || jsonb_build_object('details',a.details))::text
         FROM inserted a CROSS JOIN LATERAL (SELECT {} AS stamp) ts",
        activity_row_json("stamp"), utc_stamp("a.created_at")
    );
    let response = sqlx::query_scalar(&query)
        .bind(org_id)
        .bind(&input.actor_type)
        .bind(&input.actor_id)
        .bind(&input.action)
        .bind(&input.entity_type)
        .bind(&input.entity_id)
        .bind(&input.agent_id)
        .bind(details)
        .fetch_one(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(response)
}
