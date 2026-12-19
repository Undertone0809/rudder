//! Public Issue Work Product writes. The linked Issue, primary projection,
//! Work Product row, and activity evidence are committed together.

use crate::{
    StoreError,
    activity::ActivityActor,
    agent_core::NativeAgentAuthorizer,
    goal_writes::lock_organization,
    issue_metadata_reads::{IssueMetadataReadError, project_work_product_for_write},
};
use serde_json::{Value, json};
use sqlx::{PgPool, Postgres, Row, Transaction};
use std::collections::BTreeMap;
use uuid::Uuid;

type Tx<'a> = Transaction<'a, Postgres>;

pub struct IssueWorkProductWriteActor<'a> {
    pub kind: &'a str,
    pub id: &'a str,
    pub org_id: Option<&'a str>,
    pub agent_id: Option<&'a str>,
    pub run_id: Option<&'a str>,
    pub authorizer: &'a dyn NativeAgentAuthorizer,
}

#[derive(Debug, thiserror::Error)]
pub enum IssueWorkProductWriteError {
    #[error("{1}")]
    Http(u16, String),
    #[error("Request validation failed")]
    Validation(Vec<Value>),
    #[error("Issue not found")]
    IssueNotFound,
    #[error("Work product not found")]
    WorkProductNotFound,
    #[error("Invalid work product reference: {0}")]
    InvalidReference(&'static str),
    #[error(transparent)]
    Store(#[from] StoreError),
    #[error(transparent)]
    Database(#[from] sqlx::Error),
    #[error(transparent)]
    Json(#[from] serde_json::Error),
    #[error(transparent)]
    Projection(#[from] IssueMetadataReadError),
}

type Result<T> = std::result::Result<T, IssueWorkProductWriteError>;

const TYPES: [&str; 7] = [
    "preview_url",
    "runtime_service",
    "pull_request",
    "branch",
    "commit",
    "artifact",
    "document",
];
const STATUSES: [&str; 9] = [
    "active",
    "ready_for_review",
    "approved",
    "changes_requested",
    "merged",
    "closed",
    "failed",
    "archived",
    "draft",
];
const REVIEW_STATES: [&str; 4] = [
    "none",
    "needs_board_review",
    "approved",
    "changes_requested",
];
const HEALTH_STATES: [&str; 3] = ["unknown", "healthy", "unhealthy"];

/// Create a Work Product for an already-resolved Issue. The Issue's current
/// project is used when `projectId` is absent or null, matching Node's route.
pub async fn create_with_native_auth(
    pool: &PgPool,
    actor: &IssueWorkProductWriteActor<'_>,
    org_id: &str,
    issue_id: &str,
    input: &Value,
) -> Result<Value> {
    validate_actor(actor)?;
    let fields = validate_payload(input, true)?;
    let org = canonical_uuid(org_id).ok_or(IssueWorkProductWriteError::IssueNotFound)?;
    let issue = canonical_uuid(issue_id).ok_or(IssueWorkProductWriteError::IssueNotFound)?;
    let mut tx = pool.begin().await?;
    let result = async {
        authorize_org(&mut tx, actor, &org).await?;
        let issue_project_id = sqlx::query_scalar::<_, Option<String>>(
            "SELECT project_id::text FROM issues WHERE id=$1::uuid AND org_id=$2::uuid FOR UPDATE",
        )
        .bind(&issue)
        .bind(&org)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(IssueWorkProductWriteError::IssueNotFound)?;
        validate_related_references(&mut tx, &org, &fields).await?;
        let project_id = fields
            .get("projectId")
            .and_then(Value::as_str)
            .or(issue_project_id.as_deref());
        let work_product_id = Uuid::new_v4().to_string();
        let product_type = field_string(&fields, "type");
        let is_primary = field_bool(&fields, "isPrimary");
        if is_primary {
            sqlx::query(
                "UPDATE issue_work_products SET is_primary=false,updated_at=now() WHERE org_id=$1::uuid AND issue_id=$2::uuid AND type=$3",
            )
            .bind(&org)
            .bind(&issue)
            .bind(product_type)
            .execute(&mut *tx)
            .await?;
        }
        sqlx::query(
            "INSERT INTO issue_work_products (id,org_id,project_id,issue_id,execution_workspace_id,runtime_service_id,type,provider,external_id,title,url,status,review_state,is_primary,health_status,summary,metadata,created_by_run_id) VALUES ($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6::uuid,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17::jsonb,$18::uuid)",
        )
        .bind(&work_product_id)
        .bind(&org)
        .bind(project_id)
        .bind(&issue)
        .bind(field_string_opt(&fields, "executionWorkspaceId"))
        .bind(field_string_opt(&fields, "runtimeServiceId"))
        .bind(product_type)
        .bind(field_string(&fields, "provider"))
        .bind(field_string_opt(&fields, "externalId"))
        .bind(field_string(&fields, "title"))
        .bind(field_string_opt(&fields, "url"))
        .bind(field_string(&fields, "status"))
        .bind(field_string(&fields, "reviewState"))
        .bind(is_primary)
        .bind(field_string(&fields, "healthStatus"))
        .bind(field_string_opt(&fields, "summary"))
        .bind(field_json_opt(&fields, "metadata"))
        .bind(field_string_opt(&fields, "createdByRunId"))
        .execute(&mut *tx)
        .await?;
        let body = project_body(&mut tx, &org, &work_product_id).await?;
        write_activity(
            &mut tx,
            actor,
            &org,
            "issue.work_product_created",
            "issue",
            &issue,
            json!({
                "workProductId": work_product_id,
                "type": product_type,
                "provider": field_string(&fields, "provider"),
            }),
        )
        .await?;
        Ok(body)
    }
    .await;
    crate::transaction::finish_checked(tx, result).await
}

/// Patch a Work Product under the existing organization mutex and native actor.
pub async fn update_with_native_auth(
    pool: &PgPool,
    actor: &IssueWorkProductWriteActor<'_>,
    work_product_id: &str,
    input: &Value,
) -> Result<Value> {
    validate_actor(actor)?;
    let fields = validate_payload(input, false)?;
    let Some(work_product_id) = canonical_uuid(work_product_id) else {
        return Err(IssueWorkProductWriteError::WorkProductNotFound);
    };
    let org = sqlx::query_scalar::<_, String>(
        "SELECT org_id::text FROM issue_work_products WHERE id=$1::uuid",
    )
    .bind(&work_product_id)
    .fetch_optional(pool)
    .await?
    .ok_or(IssueWorkProductWriteError::WorkProductNotFound)?;
    let mut tx = pool.begin().await?;
    let result = async {
        authorize_org(&mut tx, actor, &org).await?;
        let product = sqlx::query_as::<_, (String, String)>(
            "SELECT issue_id::text,type FROM issue_work_products WHERE id=$1::uuid AND org_id=$2::uuid FOR UPDATE",
        )
        .bind(&work_product_id)
        .bind(&org)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(IssueWorkProductWriteError::WorkProductNotFound)?;
        let (issue, current_type) = product;
        validate_related_references(&mut tx, &org, &fields).await?;
        if field_bool_opt(&fields, "isPrimary") == Some(true) {
            sqlx::query(
                "UPDATE issue_work_products SET is_primary=false,updated_at=now() WHERE org_id=$1::uuid AND issue_id=$2::uuid AND type=$3",
            )
            .bind(&org)
            .bind(&issue)
            .bind(&current_type)
            .execute(&mut *tx)
            .await?;
        }
        update_fields(&mut tx, &org, &work_product_id, &fields).await?;
        let body = project_body(&mut tx, &org, &work_product_id).await?;
        let changed_keys = fields.keys().cloned().collect::<Vec<_>>();
        write_activity(
            &mut tx,
            actor,
            &org,
            "issue.work_product_updated",
            "issue",
            &issue,
            json!({"workProductId":work_product_id,"changedKeys":changed_keys}),
        )
        .await?;
        Ok(body)
    }
    .await;
    crate::transaction::finish_checked(tx, result).await
}

/// Delete a Work Product and return its pre-delete public projection.
pub async fn delete_with_native_auth(
    pool: &PgPool,
    actor: &IssueWorkProductWriteActor<'_>,
    work_product_id: &str,
) -> Result<Value> {
    validate_actor(actor)?;
    let Some(work_product_id) = canonical_uuid(work_product_id) else {
        return Err(IssueWorkProductWriteError::WorkProductNotFound);
    };
    let existing = sqlx::query_as::<_, (String, String)>(
        "SELECT org_id::text,issue_id::text FROM issue_work_products WHERE id=$1::uuid",
    )
    .bind(&work_product_id)
    .fetch_optional(pool)
    .await?
    .ok_or(IssueWorkProductWriteError::WorkProductNotFound)?;
    let (org, issue) = existing;
    let mut tx = pool.begin().await?;
    let result = async {
        authorize_org(&mut tx, actor, &org).await?;
        let body = project_body(&mut tx, &org, &work_product_id).await?;
        let removed = sqlx::query(
            "DELETE FROM issue_work_products WHERE id=$1::uuid AND org_id=$2::uuid RETURNING type",
        )
        .bind(&work_product_id)
        .bind(&org)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(IssueWorkProductWriteError::WorkProductNotFound)?;
        let product_type: String = removed.try_get("type")?;
        write_activity(
            &mut tx,
            actor,
            &org,
            "issue.work_product_deleted",
            "issue",
            &issue,
            json!({"workProductId":work_product_id,"type":product_type}),
        )
        .await?;
        Ok(body)
    }
    .await;
    crate::transaction::finish_checked(tx, result).await
}

async fn authorize_org(
    tx: &mut Tx<'_>,
    actor: &IssueWorkProductWriteActor<'_>,
    org: &str,
) -> Result<()> {
    if actor.kind == "agent" && actor.org_id != Some(org) {
        return Err(StoreError::PublicIdentityForbidden.into());
    }
    lock_organization(tx, org).await?;
    actor
        .authorizer
        .revalidate(tx, org)
        .await?
        .require_public_identity()
        .map_err(Into::into)
}

async fn validate_related_references(
    tx: &mut Tx<'_>,
    org: &str,
    fields: &BTreeMap<String, Value>,
) -> Result<()> {
    for (field, table) in [
        ("projectId", "projects"),
        ("executionWorkspaceId", "execution_workspaces"),
        ("runtimeServiceId", "workspace_runtime_services"),
        ("createdByRunId", "heartbeat_runs"),
    ] {
        let Some(id) = field_string_opt(fields, field) else {
            continue;
        };
        let sql =
            format!("SELECT EXISTS(SELECT 1 FROM {table} WHERE org_id=$1::uuid AND id=$2::uuid)");
        let belongs_to_org: bool = sqlx::query_scalar(&sql)
            .bind(org)
            .bind(&id)
            .fetch_one(&mut **tx)
            .await?;
        if !belongs_to_org {
            return Err(IssueWorkProductWriteError::InvalidReference(field));
        }
    }
    Ok(())
}

async fn write_activity(
    tx: &mut Tx<'_>,
    actor: &IssueWorkProductWriteActor<'_>,
    org: &str,
    action: &str,
    entity_type: &str,
    entity_id: &str,
    details: Value,
) -> Result<()> {
    let audit = ActivityActor::user_or_agent(actor.kind, actor.id, actor.run_id);
    audit
        .event(org, action, entity_type, entity_id, Some(&details))
        .with_agent(actor.agent_id)
        .bind_run()
        .write(tx)
        .await?;
    Ok(())
}

async fn project_body(tx: &mut Tx<'_>, org: &str, id: &str) -> Result<Value> {
    let raw = project_work_product_for_write(tx, org, id)
        .await?
        .ok_or(IssueWorkProductWriteError::WorkProductNotFound)?;
    Ok(serde_json::from_str(&raw)?)
}

async fn update_fields(
    tx: &mut Tx<'_>,
    org: &str,
    id: &str,
    fields: &BTreeMap<String, Value>,
) -> Result<()> {
    sqlx::query(
        "UPDATE issue_work_products SET project_id=CASE WHEN $3 THEN $4::uuid ELSE project_id END, execution_workspace_id=CASE WHEN $5 THEN $6::uuid ELSE execution_workspace_id END, runtime_service_id=CASE WHEN $7 THEN $8::uuid ELSE runtime_service_id END, type=CASE WHEN $9 THEN $10 ELSE type END, provider=CASE WHEN $11 THEN $12 ELSE provider END, external_id=CASE WHEN $13 THEN $14 ELSE external_id END, title=CASE WHEN $15 THEN $16 ELSE title END, url=CASE WHEN $17 THEN $18 ELSE url END, status=CASE WHEN $19 THEN $20 ELSE status END, review_state=CASE WHEN $21 THEN $22 ELSE review_state END, is_primary=CASE WHEN $23 THEN $24 ELSE is_primary END, health_status=CASE WHEN $25 THEN $26 ELSE health_status END, summary=CASE WHEN $27 THEN $28 ELSE summary END, metadata=CASE WHEN $29 THEN $30::jsonb ELSE metadata END, created_by_run_id=CASE WHEN $31 THEN $32::uuid ELSE created_by_run_id END, updated_at=now() WHERE org_id=$1::uuid AND id=$2::uuid",
    )
    .bind(org)
    .bind(id)
    .bind(fields.contains_key("projectId"))
    .bind(field_string_opt(fields, "projectId"))
    .bind(fields.contains_key("executionWorkspaceId"))
    .bind(field_string_opt(fields, "executionWorkspaceId"))
    .bind(fields.contains_key("runtimeServiceId"))
    .bind(field_string_opt(fields, "runtimeServiceId"))
    .bind(fields.contains_key("type"))
    .bind(field_string_opt(fields, "type"))
    .bind(fields.contains_key("provider"))
    .bind(field_string_opt(fields, "provider"))
    .bind(fields.contains_key("externalId"))
    .bind(field_string_opt(fields, "externalId"))
    .bind(fields.contains_key("title"))
    .bind(field_string_opt(fields, "title"))
    .bind(fields.contains_key("url"))
    .bind(field_string_opt(fields, "url"))
    .bind(fields.contains_key("status"))
    .bind(field_string_opt(fields, "status"))
    .bind(fields.contains_key("reviewState"))
    .bind(field_string_opt(fields, "reviewState"))
    .bind(fields.contains_key("isPrimary"))
    .bind(field_bool_opt(fields, "isPrimary"))
    .bind(fields.contains_key("healthStatus"))
    .bind(field_string_opt(fields, "healthStatus"))
    .bind(fields.contains_key("summary"))
    .bind(field_string_opt(fields, "summary"))
    .bind(fields.contains_key("metadata"))
    .bind(field_json_opt(fields, "metadata"))
    .bind(fields.contains_key("createdByRunId"))
    .bind(field_string_opt(fields, "createdByRunId"))
    .execute(&mut **tx)
    .await?;
    Ok(())
}

fn validate_actor(actor: &IssueWorkProductWriteActor<'_>) -> Result<()> {
    if !matches!(actor.kind, "user" | "agent")
        || actor.id.trim().is_empty()
        || (actor.kind == "agent" && (actor.agent_id != Some(actor.id) || actor.org_id.is_none()))
    {
        return Err(StoreError::PublicIdentityUnauthorized.into());
    }
    Ok(())
}

fn validate_payload(input: &Value, create: bool) -> Result<BTreeMap<String, Value>> {
    let Some(input) = input.as_object() else {
        return Err(validation_error("Expected object, received non-object"));
    };
    enum Field {
        Id,
        RequiredText,
        Text,
        Url,
        Choice(&'static [&'static str]),
        Boolean,
        Metadata,
    }
    use Field::*;
    // Validation issues follow schema order, even when several fields are invalid.
    let mut errors = Vec::new();
    let mut fields = BTreeMap::new();
    for (key, field) in [
        ("projectId", Id),
        ("runWorkspaceId", Id),
        ("executionWorkspaceId", Id),
        ("runtimeServiceId", Id),
        ("type", Choice(&TYPES)),
        ("provider", RequiredText),
        ("externalId", Text),
        ("title", RequiredText),
        ("url", Url),
        ("status", Choice(&STATUSES)),
        ("reviewState", Choice(&REVIEW_STATES)),
        ("isPrimary", Boolean),
        ("healthStatus", Choice(&HEALTH_STATES)),
        ("summary", Text),
        ("metadata", Metadata),
        ("createdByRunId", Id),
    ] {
        let value = input.get(key);
        match (field, value) {
            (_, None) if !create => continue,
            (Choice(options), Some(Value::String(text))) => {
                if !options.contains(&text.as_str()) {
                    errors.push(json!({
                        "received":text,
                        "code":"invalid_enum_value",
                        "options":options,
                        "path":[key],
                        "message":"Invalid enum value"
                    }));
                }
            }
            (Choice(_), None) if key != "type" => continue,
            (Choice(options), _) => {
                let expected = format!("'{}'", options.join("' | '"));
                errors.push(invalid_type_issue(key, &expected, value));
            }
            (RequiredText, Some(Value::String(text))) => {
                if text.is_empty() {
                    errors.push(crate::empty_string_issue(json!([key])));
                }
            }
            (RequiredText, _) => errors.push(invalid_type_issue(key, "string", value)),
            (_, None) => continue,
            (Boolean, Some(value)) => {
                if !value.is_boolean() {
                    errors.push(invalid_type_issue(key, "boolean", Some(value)));
                }
            }
            (_, Some(Value::Null)) => {}
            (Metadata, Some(value)) => {
                if !value.is_object() {
                    errors.push(invalid_type_issue(key, "object", Some(value)));
                }
            }
            (Id, Some(Value::String(text))) => {
                if let Some(id) = canonical_uuid(text) {
                    fields.insert(key.to_owned(), Value::String(id));
                } else {
                    errors.push(invalid_string_issue(key, "uuid", "Invalid uuid"));
                }
                continue;
            }
            (Url, Some(Value::String(text))) => {
                if url::Url::parse(text).is_err() {
                    errors.push(invalid_string_issue(key, "url", "Invalid url"));
                }
            }
            (Text, Some(Value::String(_))) => {}
            _ => errors.push(invalid_type_issue(key, "string", value)),
        }
        if let Some(value) = value {
            fields.insert(key.to_owned(), value.clone());
        }
    }
    if !errors.is_empty() {
        return Err(IssueWorkProductWriteError::Validation(errors));
    }
    // Compare the original alias spellings before UUID canonicalization.
    if let (Some(current), Some(legacy)) = (
        input.get("runWorkspaceId"),
        input.get("executionWorkspaceId"),
    ) && current != legacy
    {
        return Err(IssueWorkProductWriteError::Http(
            422,
            "runWorkspaceId conflicts with deprecated executionWorkspaceId".to_owned(),
        ));
    }
    if let Some(value) = fields.remove("runWorkspaceId") {
        fields
            .entry("executionWorkspaceId".to_owned())
            .or_insert(value);
    }
    if create {
        fields.entry("status".to_owned()).or_insert(json!("active"));
        fields
            .entry("reviewState".to_owned())
            .or_insert(json!("none"));
        fields.entry("isPrimary".to_owned()).or_insert(json!(false));
        fields
            .entry("healthStatus".to_owned())
            .or_insert(json!("unknown"));
        fields.entry("metadata".to_owned()).or_insert(Value::Null);
    }
    Ok(fields)
}

fn validation_error(message: &str) -> IssueWorkProductWriteError {
    IssueWorkProductWriteError::Validation(vec![
        json!({"code":"invalid_type","expected":"object","received":"non-object","path":[],"message":message}),
    ])
}

fn invalid_type_issue(field: &str, expected: &str, value: Option<&Value>) -> Value {
    crate::invalid_type(expected, value, json!([field]))
}

fn invalid_string_issue(field: &str, validation: &str, message: &str) -> Value {
    json!({
        "validation":validation,
        "code":"invalid_string",
        "path":[field],
        "message":message
    })
}

fn canonical_uuid(raw: &str) -> Option<String> {
    let id = Uuid::parse_str(raw).ok()?;
    let canonical = id.hyphenated().to_string();
    (raw.eq_ignore_ascii_case(&canonical)).then_some(canonical)
}

fn field_string<'a>(fields: &'a BTreeMap<String, Value>, key: &str) -> &'a str {
    fields.get(key).and_then(Value::as_str).unwrap_or_default()
}

fn field_string_opt(fields: &BTreeMap<String, Value>, key: &str) -> Option<String> {
    fields.get(key).and_then(Value::as_str).map(str::to_owned)
}

fn field_bool(fields: &BTreeMap<String, Value>, key: &str) -> bool {
    field_bool_opt(fields, key).unwrap_or(false)
}

fn field_bool_opt(fields: &BTreeMap<String, Value>, key: &str) -> Option<bool> {
    fields.get(key).and_then(Value::as_bool)
}

fn field_json_opt(fields: &BTreeMap<String, Value>, key: &str) -> Option<String> {
    fields
        .get(key)
        .filter(|value| !value.is_null())
        .map(Value::to_string)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn validation_errors(input: &Value, create: bool) -> Vec<Value> {
        match validate_payload(input, create) {
            Err(IssueWorkProductWriteError::Validation(errors)) => errors,
            Err(error) => panic!("expected validation errors, got {error}"),
            Ok(_) => panic!("expected validation errors"),
        }
    }

    #[test]
    fn create_missing_required_fields_match_node_issue_order_and_shape() {
        assert_eq!(
            validation_errors(&json!({}), true),
            vec![
                json!({
                    "code":"invalid_type",
                    "expected":"'preview_url' | 'runtime_service' | 'pull_request' | 'branch' | 'commit' | 'artifact' | 'document'",
                    "received":"undefined",
                    "path":["type"],
                    "message":"Required"
                }),
                json!({
                    "code":"invalid_type",
                    "expected":"string",
                    "received":"undefined",
                    "path":["provider"],
                    "message":"Required"
                }),
                json!({
                    "code":"invalid_type",
                    "expected":"string",
                    "received":"undefined",
                    "path":["title"],
                    "message":"Required"
                }),
            ]
        );
    }

    #[test]
    fn non_string_related_ids_and_urls_match_node_issue_order_and_shape() {
        assert_eq!(
            validation_errors(
                &json!({
                    "type":"preview_url",
                    "provider":"custom",
                    "title":"Preview",
                    "projectId":42,
                    "url":7
                }),
                true,
            ),
            vec![
                json!({
                    "code":"invalid_type",
                    "expected":"string",
                    "received":"number",
                    "path":["projectId"],
                    "message":"Expected string, received number"
                }),
                json!({
                    "code":"invalid_type",
                    "expected":"string",
                    "received":"number",
                    "path":["url"],
                    "message":"Expected string, received number"
                }),
            ]
        );
    }
}
