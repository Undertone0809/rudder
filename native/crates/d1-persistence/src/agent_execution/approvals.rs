//! Durable runtime approval requests. A provider receives permission only after
//! the real approval row resolves, while the exact Run/Attempt still owns work.
use super::{AgentExecutionError, AgentRunObserver, http, mark_native_write};
use serde_json::{Value, json};
use sqlx::{PgPool, Row};

pub struct RuntimeApproval {
    pub id: String,
    pub status: String,
}

/// Only the request event written by the execution owner binds an approval to
/// an attempt. A normal approval can contain the same caller-supplied fields.
pub(crate) async fn runtime_approval_for_request(
    connection: &mut sqlx::PgConnection,
    org: &str,
    agent: &str,
    run: &str,
    attempt: &str,
    key: &str,
) -> Result<Option<RuntimeApproval>, sqlx::Error> {
    let record: Option<(String, String)> = sqlx::query_as(
        "SELECT p.id::text, p.status FROM heartbeat_run_events e
         JOIN heartbeat_runs r ON r.org_id=e.org_id AND r.id=e.run_id AND r.agent_id=e.agent_id
         JOIN approvals p ON p.org_id=e.org_id AND p.requested_by_agent_id=e.agent_id
             AND p.id::text=e.payload->>'approvalId'
         WHERE e.org_id=$1::uuid AND e.run_id=$2::uuid AND e.agent_id=$3::uuid
           AND e.event_type='approval.requested' AND e.idempotency_key=$4
           AND r.execution_authority='native_rust' AND p.type='agent_runtime'
           AND p.payload->>'runId'=r.id::text AND p.payload->>'nativeAttemptId'=$5
           AND p.payload->>'nativeApprovalRequestKey'=$6",
    )
    .bind(org)
    .bind(run)
    .bind(agent)
    .bind(format!("approval-requested:{key}"))
    .bind(attempt)
    .bind(key)
    .fetch_optional(connection)
    .await?;
    Ok(record.map(|(id, status)| RuntimeApproval { id, status }))
}

pub async fn create_runtime_approval(
    pool: &PgPool,
    claim: &AgentRunObserver,
    runtime_type: &str,
    request_key: &str,
    payload: &Value,
) -> Result<RuntimeApproval, AgentExecutionError> {
    if !payload.is_object() || request_key.trim().is_empty() {
        return Err(http(422, "Invalid runtime approval request"));
    }
    let mut tx = pool.begin().await?;
    sqlx::query("SELECT pg_advisory_xact_lock(hashtext($1))")
        .bind(&claim.run_id)
        .execute(&mut *tx)
        .await?;
    let active:bool=sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM heartbeat_runs r JOIN heartbeat_run_attempts a ON a.org_id=r.org_id AND a.run_id=r.id AND a.id=$4::uuid AND a.owner_token=$3 AND a.attempt_epoch=$5 AND a.runtime_type=$6 AND a.status='started' WHERE r.org_id=$1::uuid AND r.id=$2::uuid AND r.execution_authority='native_rust' AND r.scene='heartbeat' AND r.status='running' AND r.execution_owner_token=$3 AND r.error_code IS DISTINCT FROM 'cancel_requested' AND r.execution_lease_expires_at>statement_timestamp())")
        .bind(&claim.organization_id).bind(&claim.run_id).bind(&claim.owner_token).bind(&claim.attempt_id).bind(claim.attempt_epoch).bind(runtime_type).fetch_one(&mut *tx).await?;
    if !active {
        return Err(http(409, "Runtime approval owner is no longer active"));
    }
    if let Some(existing) = runtime_approval_for_request(
        &mut tx,
        &claim.organization_id,
        &claim.agent_id,
        &claim.run_id,
        &claim.attempt_id,
        request_key,
    )
    .await?
    {
        return Ok(existing);
    }
    let mut payload = payload.clone();
    payload["runId"] = json!(claim.run_id);
    payload["agentId"] = json!(claim.agent_id);
    payload["agentRuntimeType"] = json!(runtime_type);
    payload["nativeAttemptId"] = json!(claim.attempt_id);
    payload["nativeApprovalRequestKey"] = json!(request_key);
    let id:String=sqlx::query_scalar("INSERT INTO approvals(org_id,type,requested_by_agent_id,requested_by_user_id,status,payload,decision_note,decided_by_user_id,decided_at) VALUES($1::uuid,'agent_runtime',$2::uuid,NULL,'pending',$3::jsonb,NULL,NULL,NULL) RETURNING id::text")
        .bind(&claim.organization_id).bind(&claim.agent_id).bind(payload).fetch_one(&mut *tx).await?;
    mark_native_write(&mut tx).await?;
    sqlx::query("INSERT INTO heartbeat_run_events(org_id,run_id,agent_id,seq,event_type,stream,level,message,payload,idempotency_key) SELECT $1::uuid,$2::uuid,$3::uuid,COALESCE((SELECT max(seq) FROM heartbeat_run_events WHERE run_id=$2::uuid),0)+1,'approval.requested','system','info','agent runtime approval requested',$4::jsonb,$5")
        .bind(&claim.organization_id).bind(&claim.run_id).bind(&claim.agent_id).bind(json!({"approvalId":id,"type":"agent_runtime"})).bind(format!("approval-requested:{request_key}")).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(RuntimeApproval {
        id,
        status: "pending".into(),
    })
}

pub async fn read_runtime_approval(
    pool: &PgPool,
    claim: &AgentRunObserver,
    approval_id: &str,
) -> Result<RuntimeApproval, AgentExecutionError> {
    let row=sqlx::query(
        "SELECT p.id::text AS id,p.status FROM approvals p
         JOIN heartbeat_runs r ON r.org_id=p.org_id AND r.id=$2::uuid
         JOIN heartbeat_run_attempts a ON a.org_id=r.org_id AND a.run_id=r.id AND a.id=$4::uuid
           AND a.owner_token=$3 AND a.attempt_epoch=$5 AND a.status='started'
         JOIN heartbeat_run_events e ON e.org_id=r.org_id AND e.run_id=r.id AND e.agent_id=r.agent_id
           AND e.event_type='approval.requested' AND e.payload->>'approvalId'=p.id::text
           AND e.idempotency_key='approval-requested:' || (p.payload->>'nativeApprovalRequestKey')
         WHERE p.org_id=$1::uuid AND p.id=$6::uuid AND p.requested_by_agent_id=r.agent_id
           AND p.type='agent_runtime' AND p.payload->>'runId'=r.id::text AND p.payload->>'nativeAttemptId'=a.id::text
           AND r.execution_authority='native_rust' AND r.scene='heartbeat' AND r.status='running'
           AND r.execution_owner_token=$3 AND r.error_code IS DISTINCT FROM 'cancel_requested'
           AND r.execution_lease_expires_at>statement_timestamp()")
        .bind(&claim.organization_id).bind(&claim.run_id).bind(&claim.owner_token).bind(&claim.attempt_id)
        .bind(claim.attempt_epoch).bind(approval_id).fetch_optional(pool).await?
        .ok_or_else(||http(409,"Runtime approval owner is no longer active"))?;
    Ok(RuntimeApproval {
        id: row.try_get("id")?,
        status: row.try_get("status")?,
    })
}
