//! Requests GET authority: legacy table selection, combined projection and
//! payload redaction. Mutation handlers keep their existing owners.
pub(crate) mod redaction;
use crate::row_projection::{APPROVAL_COLUMNS, array, columns, json_object};
use crate::{
    StoreError,
    activity_reads::{utc_date_text, utc_stamp},
};
use serde::Deserialize;
use sqlx::{PgPool, Row};

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum RequestReadOperation {
    List,
    Detail,
    BlockAuditAttempts,
}
#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct RequestReadInput {
    pub operation: RequestReadOperation,
    pub request_id: Option<String>,
    pub status: Option<String>,
    pub kind: Option<String>,
}
impl RequestReadInput {
    pub fn validate(&self) -> Result<(), StoreError> {
        if self.operation == RequestReadOperation::List {
            if self.request_id.is_some()
                || self
                    .status
                    .as_deref()
                    .is_some_and(|v| !matches!(v, "open" | "resolved" | "cancelled" | "superseded"))
                || self
                    .kind
                    .as_deref()
                    .is_some_and(|v| !matches!(v, "assistance" | "approval"))
            {
                return Err(StoreError::InvalidInput);
            }
        } else if self.request_id.is_none() || self.status.is_some() || self.kind.is_some() {
            return Err(StoreError::InvalidInput);
        }
        Ok(())
    }
}
#[derive(Debug, thiserror::Error)]
pub enum RequestReadError {
    #[error("Only Assistance Requests have Block Audit attempts")]
    NotAssistance,
    #[error(transparent)]
    Store(#[from] StoreError),
    #[error(transparent)]
    Sql(#[from] sqlx::Error),
    #[error(transparent)]
    Json(#[from] serde_json::Error),
}
pub(crate) fn timestamp(column: &str) -> String {
    utc_date_text(&utc_stamp(column))
}

pub(crate) fn projection(table: &str) -> String {
    let fields: &[&str] = match table {
        "requests" => &[
            "id",
            "org_id",
            "kind",
            "subtype",
            "status",
            "issue_id",
            "requested_by_agent_id",
            "requested_by_user_id",
            "origin_run_id",
            "assignee_agent_id",
            "blocker_fingerprint",
            "superseded_by_request_id",
            "title",
            "prompt",
            "resolution",
            "response",
            "resolved_by_user_id",
            "metadata",
            "resolved_at",
            "created_at",
            "updated_at",
        ],
        "approvals" => APPROVAL_COLUMNS,
        _ => &[
            "id",
            "org_id",
            "issue_id",
            "request_id",
            "run_id",
            "root_run_id",
            "previous_run_id",
            "agent_id",
            "continuation_kind",
            "eligible",
            "failure_class",
            "blocker_fingerprint",
            "attempt_number",
            "required_attempts",
            "status_before",
            "status_after",
            "reset_reason",
            "blocker_reason",
            "requested_action",
            "created_at",
        ],
    };
    let mut parts = columns("t", fields);
    if table == "approvals" {
        parts.push(format!(
            "'kind','approval','subtype',t.type,'requestStatus',{}",
            approval_status()
        ));
    }
    format!("{}::text", json_object(&parts))
}
fn approval_status() -> &'static str {
    "CASE WHEN t.status='cancelled' THEN 'cancelled' WHEN t.status IN ('approved','rejected') THEN 'resolved' ELSE 'open' END"
}

// Explicit total order: use canonical UTC milliseconds, floor to a whole
// second, then UUID and table. Invalid dates follow all finite rows.
fn list_time(column: &str) -> String {
    let stamp = utc_stamp(column);
    format!(
        "(SELECT CASE WHEN stamp IS NULL THEN NULL ELSE floor(extract(epoch FROM stamp)) END FROM (SELECT {stamp} AS stamp) utc_date)"
    )
}

async fn list_requests(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    org: &str,
    input: &RequestReadInput,
) -> Result<String, RequestReadError> {
    let query = format!(
        "SELECT value,kind FROM (SELECT {} value,t.kind,{} sort_time,t.id,0 source FROM requests t WHERE t.org_id=$1::uuid AND ($2::text IS NULL OR t.status=$2) AND ($3::text IS NULL OR $3='assistance') UNION ALL SELECT {} value,'approval' kind,{} sort_time,t.id,1 source FROM approvals t WHERE t.org_id=$1::uuid AND ($2::text IS NULL OR ({})=$2) AND ($3::text IS NULL OR $3='approval')) combined ORDER BY sort_time DESC NULLS LAST,id DESC,source ASC",
        projection("requests"),
        list_time("t.updated_at"),
        projection("approvals"),
        list_time("t.updated_at"),
        approval_status()
    );
    let rows = sqlx::query(&query)
        .bind(org)
        .bind(input.status.as_deref())
        .bind(input.kind.as_deref())
        .fetch_all(&mut **tx)
        .await?;
    let mut output = Vec::with_capacity(rows.len());
    for row in rows {
        output.push(redaction::row(
            &row.try_get::<String, _>("value")?,
            row.try_get::<String, _>("kind")? == "approval",
        )?);
    }
    Ok(array(output))
}

pub async fn read_requests(
    pool: &PgPool,
    org: &str,
    input: &RequestReadInput,
) -> Result<String, RequestReadError> {
    input.validate()?;
    // A transaction keeps the global winner and its scoped projection coherent.
    // Repeatable-read prevents an intervening same-ID assistance insertion from
    // changing which row was authorized inside this native read.
    let mut tx = crate::transaction::read_snapshot(pool).await?;
    if input.operation == RequestReadOperation::List {
        let output = list_requests(&mut tx, org, input).await?;
        tx.commit().await?;
        return Ok(output);
    }
    let output = {
        let id = input
            .request_id
            .as_deref()
            .ok_or(StoreError::InvalidInput)?;
        // Resolve before filtering by org: an unauthorized requests row must
        // mask an approval with the same ID, including a post-Node lookup race.
        let winner = sqlx::query("SELECT org_id::text,kind,source FROM (SELECT org_id,kind,0 source FROM requests WHERE id=$1::uuid UNION ALL SELECT org_id,'approval',1 FROM approvals WHERE id=$1::uuid) candidate ORDER BY source LIMIT 1")
            .bind(id).fetch_optional(&mut *tx).await?.ok_or(StoreError::NotFound)?;
        let winner_org: String = winner.try_get("org_id")?;
        if winner_org != org {
            return Err(StoreError::NotFound.into());
        }
        let kind: String = winner.try_get("kind")?;
        if input.operation == RequestReadOperation::BlockAuditAttempts {
            if kind != "assistance" {
                return Err(RequestReadError::NotAssistance);
            }
            let query = format!(
                "SELECT {} value FROM issue_block_audit_attempts t WHERE t.org_id=$1::uuid AND t.request_id=$2::uuid ORDER BY t.attempt_number ASC",
                projection("attempts")
            );
            let rows = sqlx::query_scalar::<_, String>(&query)
                .bind(org)
                .bind(id)
                .fetch_all(&mut *tx)
                .await?;
            array(
                rows.iter()
                    .map(|raw| redaction::row(raw, false))
                    .collect::<Result<_, _>>()?,
            )
        } else {
            let table = if winner.try_get::<i32, _>("source")? == 0 {
                "requests"
            } else {
                "approvals"
            };
            let query = format!(
                "SELECT {} FROM {table} t WHERE t.org_id=$1::uuid AND t.id=$2::uuid",
                projection(table)
            );
            let raw = sqlx::query_scalar::<_, String>(&query)
                .bind(org)
                .bind(id)
                .fetch_optional(&mut *tx)
                .await?
                .ok_or(StoreError::NotFound)?;
            redaction::row(&raw, kind == "approval")?
        }
    };
    tx.commit().await?;
    Ok(output)
}
