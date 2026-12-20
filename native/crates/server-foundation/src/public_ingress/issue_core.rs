//! Public Issue row lifecycle, metadata reads, and transactional checkout.

use super::project_reads::agent_organization_id as actor_org_id;
use super::*;
use crate::native_session_auth::NativeIngressIdentity;
use actix_web::http::Method;
use rudder_d1_persistence::{
    StoreError,
    issue_checkout::{IssueCheckoutError, IssueCheckoutRequest, execute_with_native_auth},
    issue_core_reads::{IssueCoreReadError, read_issue_core_with_native_auth},
    issue_core_writes::{
        IssueAssetStorage, IssueCoreWriteActor, IssueCoreWriteError, IssueCoreWriteOperation,
        IssueCoreWriteRequest, apply_issue_core_write,
    },
    issue_metadata_reads::{
        IssueMetadataReadError, IssueMetadataReadInput, IssueMetadataReadOperation,
        read_issue_metadata_with_native_auth,
    },
};
use serde::Deserialize;
use serde_json::{Value, json};
use uuid::Uuid;

pub(super) mod attachments;
mod comments;
mod work_products;
use comments::CommentAction;
use work_products::Operation as ProductOperation;

#[derive(Clone, Debug, Eq, PartialEq)]
enum Endpoint {
    Read(IssueTarget),
    Write(IssueTarget, IssueCoreWriteOperation),
    IssueMetadata {
        issue_id: String,
        operation: IssueMetadataReadOperation,
    },
    WorkProduct {
        path_id: String,
        operation: ProductOperation,
    },
    Follows {
        organization_id: String,
    },
    Checkout {
        issue_id: String,
    },
    Comment {
        issue_id: String,
        action: CommentAction,
    },
    AttachmentUpload {
        organization_id: String,
        issue_id: String,
    },
    AttachmentWorkspaceImport {
        organization_id: String,
        issue_id: String,
    },
    AttachmentContent {
        attachment_id: String,
    },
    AttachmentDelete {
        attachment_id: String,
    },
}

#[derive(Clone, Debug, Eq, PartialEq)]
enum IssueTarget {
    Organization(String),
    Reference(String),
}

enum IssuePathLookup {
    Found { issue_id: String, org_id: String },
    Missing,
    Ambiguous,
    Invalid,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CheckoutBody {
    agent_id: Option<String>,
    expected_statuses: Option<Vec<String>>,
}

pub(super) fn is_reserved_path(path: &str, method: &Method) -> bool {
    endpoint_for_path(path, method).is_some()
}

pub(super) fn is_reserved_namespace(path: &str, _method: &Method) -> bool {
    // Reserve all methods, including malformed UTF-8 captures, before proxy fallback.
    ApiPath::parse(path).is_some_and(|path| {
        matches!(
            path.segments().as_slice(),
            ["orgs", _, "issues"]
                | ["orgs", _, "issues", "reorder" | "follows"]
                | ["issues", _]
                | [
                    "issues",
                    _,
                    "attachments" | "work-products" | "checkout" | "comments"
                ]
                | ["issues", _, "comments", _]
                | ["work-products", _]
                | ["orgs", _, "issues", _, "attachments"]
                | ["orgs", _, "issues", _, "attachments", "workspace-file"]
                | ["attachments", _]
                | ["attachments", _, "content"]
        )
    })
}

fn endpoint_for_path(path: &str, method: &Method) -> Option<Endpoint> {
    let path = ApiPath::parse(path)?;
    Some(match (path.segments().as_slice(), method.as_str()) {
        (["orgs", _, "issues"], "GET" | "HEAD") => {
            Endpoint::Read(IssueTarget::Organization(path.decode(1)?))
        }
        (["orgs", _, "issues"], "POST") => Endpoint::Write(
            IssueTarget::Organization(path.decode(1)?),
            IssueCoreWriteOperation::Create,
        ),
        (["orgs", _, "issues", "reorder"], "POST") => Endpoint::Write(
            IssueTarget::Organization(path.decode(1)?),
            IssueCoreWriteOperation::Reorder,
        ),
        (["issues", _], "GET" | "HEAD") => Endpoint::Read(IssueTarget::Reference(path.decode(1)?)),
        (["issues", _], "PATCH") => Endpoint::Write(
            IssueTarget::Reference(path.decode(1)?),
            IssueCoreWriteOperation::Update,
        ),
        (["issues", _], "DELETE") => Endpoint::Write(
            IssueTarget::Reference(path.decode(1)?),
            IssueCoreWriteOperation::Delete,
        ),
        (["issues", _, "attachments"], "GET" | "HEAD") => Endpoint::IssueMetadata {
            issue_id: path.decode(1)?,
            operation: IssueMetadataReadOperation::Attachments,
        },
        (["orgs", _, "issues", _, "attachments"], "POST") => Endpoint::AttachmentUpload {
            organization_id: path.decode(1)?,
            issue_id: path.decode(3)?,
        },
        (["orgs", _, "issues", _, "attachments", "workspace-file"], "POST") => {
            Endpoint::AttachmentWorkspaceImport {
                organization_id: path.decode(1)?,
                issue_id: path.decode(3)?,
            }
        }
        (["attachments", _, "content"], "GET" | "HEAD") => Endpoint::AttachmentContent {
            attachment_id: path.decode(1)?,
        },
        (["attachments", _], "DELETE") => Endpoint::AttachmentDelete {
            attachment_id: path.decode(1)?,
        },
        (["issues", _, "work-products"], "GET" | "HEAD") => Endpoint::IssueMetadata {
            issue_id: path.decode(1)?,
            operation: IssueMetadataReadOperation::WorkProducts,
        },
        (["issues", _, "work-products"], "POST") => Endpoint::WorkProduct {
            path_id: path.decode(1)?,
            operation: ProductOperation::Create,
        },
        (["work-products", _], "PATCH") => Endpoint::WorkProduct {
            path_id: path.decode(1)?,
            operation: ProductOperation::Update,
        },
        (["work-products", _], "DELETE") => Endpoint::WorkProduct {
            path_id: path.decode(1)?,
            operation: ProductOperation::Delete,
        },
        (["orgs", _, "issues", "follows"], "GET" | "HEAD") => Endpoint::Follows {
            organization_id: path.decode(1)?,
        },
        (["issues", _, "checkout"], "POST") => Endpoint::Checkout {
            issue_id: path.decode(1)?,
        },
        (["issues", _, "comments"], "GET" | "HEAD") => Endpoint::Comment {
            issue_id: path.decode(1)?,
            action: CommentAction::List,
        },
        (["issues", _, "comments"], "POST") => Endpoint::Comment {
            issue_id: path.decode(1)?,
            action: CommentAction::Create,
        },
        (["issues", _, "comments", _], "GET" | "HEAD") => Endpoint::Comment {
            issue_id: path.decode(1)?,
            action: CommentAction::Get(path.decode(3)?),
        },
        (["issues", _, "comments", _], "PATCH") => Endpoint::Comment {
            issue_id: path.decode(1)?,
            action: CommentAction::Update(path.decode(3)?),
        },
        (["issues", _, "comments", _], "DELETE") => Endpoint::Comment {
            issue_id: path.decode(1)?,
            action: CommentAction::Delete(path.decode(3)?),
        },
        _ => return None,
    })
}

pub(super) async fn dispatch_alias(
    state: web::Data<IngressState>,
    _proxy: web::Data<PublicIngressProxy>,
    request: HttpRequest,
    mut payload: web::Payload,
) -> HttpResponse {
    let Some(endpoint) = endpoint_for_path(request.uri().path(), request.method()) else {
        return HttpResponse::NotFound().json(json!({"error":"Not found"}));
    };
    if let Endpoint::AttachmentUpload {
        organization_id,
        issue_id,
    } = &endpoint
    {
        if let Some(response) = private_host_rejection(&state, &request) {
            return response;
        }
        return attachments::upload(state, request, payload, organization_id, issue_id).await;
    }
    let body = match read_request::load_body(&state, &mut payload).await {
        Ok(body) => web::Bytes::from(body),
        Err(response) => return response,
    };
    if let Some(response) = read_request::body_or_host_rejection(&state, &request, &body) {
        return response;
    }

    match endpoint {
        Endpoint::Read(target) => read_issue(state, request, target).await,
        Endpoint::Write(target, operation) => {
            write_issue(state, request, &body, target, operation).await
        }
        Endpoint::IssueMetadata {
            issue_id,
            operation,
        } => read_metadata(state, request, &issue_id, operation).await,
        Endpoint::WorkProduct { path_id, operation } => {
            work_products::write(state, request, &body, operation, &path_id).await
        }
        Endpoint::Follows { organization_id } => {
            read_follows(state, request, &organization_id).await
        }
        Endpoint::Checkout { issue_id } => checkout(state, request, &body, &issue_id).await,
        Endpoint::Comment { issue_id, action } => {
            comments::execute(state, request, &body, &issue_id, action).await
        }
        Endpoint::AttachmentUpload { .. } => {
            unreachable!("attachment upload dispatched before body parsing")
        }
        Endpoint::AttachmentWorkspaceImport {
            organization_id,
            issue_id,
        } => {
            attachments::import_workspace_file(state, request, &body, &organization_id, &issue_id)
                .await
        }
        Endpoint::AttachmentContent { attachment_id } => {
            attachments::content(state, request, &attachment_id).await
        }
        Endpoint::AttachmentDelete { attachment_id } => {
            attachments::delete(state, request, &attachment_id).await
        }
    }
}

impl RequestActor {
    #[allow(clippy::result_large_err)]
    pub(super) async fn resolve_issue(
        &self,
        pool: &sqlx::PgPool,
        reference: &str,
        log_failure: impl FnOnce(sqlx::Error),
    ) -> Result<(String, String), HttpResponse> {
        let lookup = resolve_issue_path_reference(
            pool,
            reference,
            actor_org_id(&self.identity),
            self.user_id(),
            matches!(&self.identity, NativeIngressIdentity::LocalImplicit),
        )
        .await
        .map_err(|error| {
            log_failure(error);
            internal_error()
        })?;
        match lookup {
            IssuePathLookup::Found { issue_id, org_id } => Ok((issue_id, org_id)),
            IssuePathLookup::Missing => Err(not_found("Issue not found")),
            IssuePathLookup::Ambiguous => Err(HttpResponse::Conflict().json(json!({
                "error":"Issue ID short reference is ambiguous in this organization. Use a longer typed ref."
            }))),
            IssuePathLookup::Invalid => Err(HttpResponse::UnprocessableEntity().json(json!({
                "error":"Issue ID must be a UUID, issue identifier, or typed iss_<prefix> reference"
            }))),
        }
    }
}

async fn read_issue(
    state: web::Data<IngressState>,
    request: HttpRequest,
    mut target: IssueTarget,
) -> HttpResponse {
    // Collection reads reject malformed organization IDs before authentication.
    if let IssueTarget::Organization(id) = &mut target {
        let Some(canonical) = canonical_org_id(id) else {
            return not_found("Organization not found");
        };
        *id = canonical;
    }
    let (access, _) = try_response!(public_issue_actor(&state, &request).await);
    let authorizer = try_response!(access.authorizer(&state));
    let pool = try_response!(configured_pool(&state));
    let (org_id, issue_id, filters, workspace_root) = match target {
        IssueTarget::Organization(org_id) => (
            org_id,
            None,
            query_value(request.query_string()),
            "/unused".to_owned(),
        ),
        IssueTarget::Reference(issue_ref) => {
            let (issue_id, org_id) = try_response!(access.resolve_issue(pool, &issue_ref, |error| {
                tracing::warn!(error = %error, issue_ref, "Issue detail identity lookup failed");
            }).await);
            let workspace_root = match agent_core::organization_workspace_root(&org_id) {
                Ok(path) => path,
                Err(()) => return internal_error(),
            };
            (org_id, Some(issue_id), json!({}), workspace_root)
        }
    };
    match read_issue_core_with_native_auth(
        pool,
        &org_id,
        issue_id.as_deref(),
        &filters,
        access.user_id(),
        &workspace_root,
        &authorizer,
    )
    .await
    {
        Ok(body) => HttpResponse::Ok().json(body),
        Err(error) => issue_core_read_error(error),
    }
}

async fn write_issue(
    state: web::Data<IngressState>,
    request: HttpRequest,
    body: &web::Bytes,
    target: IssueTarget,
    operation: IssueCoreWriteOperation,
) -> HttpResponse {
    let (access, run_id) = try_response!(public_issue_actor(&state, &request).await);
    let actor = &access.actor;
    if operation == IssueCoreWriteOperation::Reorder && actor.kind != "user" {
        return HttpResponse::Forbidden().json(json!({"error":"Board authentication required"}));
    }
    let authorizer = try_response!(access.authorizer(&state));
    let pool = try_response!(configured_pool(&state));
    let (org_id, resolved_issue_id) = match target {
        IssueTarget::Organization(org_id) => {
            let Some(org_id) = canonical_org_id(&org_id) else {
                return not_found("Organization not found");
            };
            (org_id, None)
        }
        IssueTarget::Reference(issue_ref) => {
            let (issue_id, org_id) = try_response!(access.resolve_issue(pool, &issue_ref, |error| {
                tracing::warn!(error = %error, issue_ref, "Issue mutation identity lookup failed");
            }).await);
            (org_id, Some(issue_id))
        }
    };
    let input = if operation == IssueCoreWriteOperation::Delete && body.is_empty() {
        json!({})
    } else if let Some(input) = parse_json_object(body) {
        input
    } else {
        return HttpResponse::UnprocessableEntity().json(json!({"error":"Invalid Issue request"}));
    };
    let write_actor = IssueCoreWriteActor {
        kind: &actor.kind,
        id: &actor.id,
        agent_id: access.agent_id(),
        run_id: run_id.as_deref(),
        authorizer: &authorizer,
    };
    let write_request = IssueCoreWriteRequest {
        org_id: &org_id,
        operation,
        issue_id: resolved_issue_id.as_deref(),
        input: &input,
        comment_activity_details: None,
        comment_reopen_wakeup: None,
    };
    let asset_storage: Option<&dyn IssueAssetStorage> = state
        .config
        .issue_asset_storage
        .as_deref()
        .map(|storage| storage as &dyn IssueAssetStorage);
    match apply_issue_core_write(pool, &write_actor, &write_request, asset_storage).await {
        Ok((status, value, _comment_wakeup_error)) => HttpResponse::build(
            StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
        )
        .json(value),
        Err(error) => issue_core_write_error(error),
    }
}

#[allow(clippy::result_large_err)]
pub(super) async fn public_issue_actor(
    state: &IngressState,
    request: &HttpRequest,
) -> Result<(RequestActor, Option<String>), HttpResponse> {
    state.check_forwarding(request)?;
    let identity = state.checked_identity(request).await?;
    let actor = RequestActor::authenticated(identity)?;
    let run_id = checkout_run_id(request, &actor.identity);
    Ok((actor, run_id))
}

fn query_value(query: &str) -> Value {
    read_request::query_object(query, |key, value| match key {
        "limit" | "offset" => value
            .parse::<u64>()
            .ok()
            .map_or(Value::String(value), |value| json!(value)),
        "includeAutomationExecutions" => Value::Bool(matches!(value.as_str(), "true" | "1")),
        _ => Value::String(value),
    })
}

fn canonical_org_id(org_id: &str) -> Option<String> {
    Uuid::parse_str(org_id).ok().map(|id| id.to_string())
}

fn issue_core_read_error(error: IssueCoreReadError) -> HttpResponse {
    match error {
        IssueCoreReadError::Store(StoreError::NotFound) => not_found("Issue not found"),
        IssueCoreReadError::Store(StoreError::PublicIdentityUnauthorized) => {
            HttpResponse::Unauthorized().json(json!({"error":"Unauthorized"}))
        }
        IssueCoreReadError::Store(StoreError::PublicIdentityForbidden) => {
            HttpResponse::Forbidden().json(json!({"error":"Forbidden"}))
        }
        IssueCoreReadError::Store(StoreError::InvalidInput)
        | IssueCoreReadError::InvalidReference => {
            HttpResponse::UnprocessableEntity().json(json!({"error":"Invalid Issue request"}))
        }
        IssueCoreReadError::Http(status, message) => HttpResponse::build(
            StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
        )
        .json(json!({"error":message})),
        error => {
            tracing::warn!(error = %error, "public Issue read failed");
            internal_error()
        }
    }
}

fn issue_core_write_error(error: IssueCoreWriteError) -> HttpResponse {
    match error {
        IssueCoreWriteError::Http(status, message) => HttpResponse::build(
            StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
        )
        .json(json!({"error":message})),
        IssueCoreWriteError::Store(StoreError::NotFound) => not_found("Issue not found"),
        IssueCoreWriteError::Store(StoreError::PublicIdentityUnauthorized) => {
            HttpResponse::Unauthorized().json(json!({"error":"Unauthorized"}))
        }
        IssueCoreWriteError::Store(StoreError::PublicIdentityForbidden) => {
            HttpResponse::Forbidden().json(json!({"error":"Forbidden"}))
        }
        IssueCoreWriteError::Store(StoreError::InvalidInput) => {
            HttpResponse::UnprocessableEntity().json(json!({"error":"Invalid Issue request"}))
        }
        error => {
            tracing::warn!(error = %error, "public Issue write failed");
            internal_error()
        }
    }
}

async fn read_metadata(
    state: web::Data<IngressState>,
    request: HttpRequest,
    issue_id: &str,
    operation: IssueMetadataReadOperation,
) -> HttpResponse {
    let (access, _) = try_response!(public_issue_actor(&state, &request).await);
    let pool = try_response!(configured_pool(&state));
    let (issue_id, org_id) =
        try_response!(access.resolve_issue(pool, issue_id, |error| {
        tracing::warn!(error = %error, issue_id, "Issue metadata identity lookup failed");
    }).await);
    read_metadata_for_identity(
        state,
        request,
        &org_id,
        IssueMetadataReadInput {
            operation,
            issue_id: Some(issue_id),
            board_user_context: None,
            legacy_date_timezone: None,
        },
    )
    .await
}

async fn read_follows(
    state: web::Data<IngressState>,
    request: HttpRequest,
    org_id: &str,
) -> HttpResponse {
    if Uuid::parse_str(org_id).is_err() {
        return not_found("Issue not found");
    }
    read_metadata_for_identity(
        state,
        request,
        org_id,
        IssueMetadataReadInput {
            operation: IssueMetadataReadOperation::Follows,
            issue_id: None,
            board_user_context: Some(true),
            legacy_date_timezone: None,
        },
    )
    .await
}

async fn read_metadata_for_identity(
    state: web::Data<IngressState>,
    request: HttpRequest,
    org_id: &str,
    input: IssueMetadataReadInput,
) -> HttpResponse {
    try_response!(state.check_forwarding(&request));
    let identity = try_response!(state.checked_identity(&request).await);
    if actor_org_id(&identity).is_some_and(|actor_org| actor_org != org_id) {
        return HttpResponse::Forbidden().json(json!({
            "error":"Agent key cannot access another organization"
        }));
    }
    if matches!(identity, NativeIngressIdentity::None) {
        return HttpResponse::Unauthorized().json(json!({"error":"Unauthorized"}));
    }
    if matches!(input.operation, IssueMetadataReadOperation::Follows)
        && !matches!(
            identity,
            NativeIngressIdentity::Session(_)
                | NativeIngressIdentity::BoardKey { .. }
                | NativeIngressIdentity::LocalImplicit
        )
    {
        return HttpResponse::Forbidden().json(json!({"error":"Board authentication required"}));
    }
    let access = try_response!(RequestActor::authenticated(identity));
    let actor = &access.actor;
    let authorizer = try_response!(access.authorizer(&state));
    let user_id = if input.operation == IssueMetadataReadOperation::Follows {
        if actor.kind != "user" {
            return HttpResponse::Forbidden()
                .json(json!({"error":"Board authentication required"}));
        }
        Some(actor.id.as_str())
    } else {
        None
    };
    let pool = try_response!(configured_pool(&state));
    match read_issue_metadata_with_native_auth(pool, org_id, &input, user_id, &authorizer).await {
        Ok(body) => HttpResponse::Ok()
            .content_type("application/json; charset=utf-8")
            .body(body),
        Err(IssueMetadataReadError::Store(StoreError::NotFound)) => not_found("Issue not found"),
        Err(IssueMetadataReadError::Store(StoreError::PublicIdentityUnauthorized)) => {
            HttpResponse::Unauthorized().json(json!({"error":"Unauthorized"}))
        }
        Err(IssueMetadataReadError::Store(StoreError::PublicIdentityForbidden)) => {
            HttpResponse::Forbidden()
                .json(json!({"error":"User does not have access to this organization"}))
        }
        Err(IssueMetadataReadError::Store(StoreError::InvalidInput)) => {
            HttpResponse::UnprocessableEntity()
                .json(json!({"error":"Invalid Issue metadata request"}))
        }
        Err(error) => {
            tracing::warn!(error = %error, org_id, "Issue metadata read failed");
            internal_error()
        }
    }
}

async fn checkout(
    state: web::Data<IngressState>,
    request: HttpRequest,
    body: &web::Bytes,
    issue_id: &str,
) -> HttpResponse {
    let Some(CheckoutBody {
        agent_id: Some(agent_id),
        expected_statuses: Some(expected_statuses),
        ..
    }) = parse_json_object(body).and_then(|value| serde_json::from_value(value).ok())
    else {
        return HttpResponse::UnprocessableEntity()
            .json(json!({"error":"Invalid issue checkout request"}));
    };

    try_response!(state.check_forwarding(&request));
    let identity = try_response!(state.checked_identity(&request).await);
    if identity_agent_id(&identity).is_some()
        && matches!(&identity, NativeIngressIdentity::AgentJwt(_))
        && agent_run_id_header(&request).is_none()
    {
        return HttpResponse::Unauthorized().json(json!({"error":"Agent run id required"}));
    }
    let access = try_response!(RequestActor::authenticated(identity));
    let actor = &access.actor;
    let authorizer = try_response!(access.authorizer(&state));
    let pool = try_response!(configured_pool(&state));
    let (resolved_issue_id, org_id) =
        try_response!(access.resolve_issue(pool, issue_id, |error| {
        tracing::warn!(error = %error, issue_id, "Issue checkout identity lookup failed");
    }).await);
    let input = IssueCheckoutRequest {
        org_id,
        issue_id: resolved_issue_id,
        agent_id,
        expected_statuses,
        actor_run_id: checkout_run_id(&request, &access.identity),
    };
    match execute_with_native_auth(pool, &actor.kind, &actor.id, &authorizer, &input).await {
        Ok((status, body)) => HttpResponse::build(
            StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
        )
        .content_type("application/json; charset=utf-8")
        .body(body),
        Err(IssueCheckoutError::Http(status, message, details)) => {
            let mut value = json!({"error":message});
            if let Some(details) = details {
                value["details"] = details;
            }
            HttpResponse::build(
                StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
            )
            .json(value)
        }
        Err(error) => {
            tracing::warn!(error = %error, issue_id, "public Issue checkout failed");
            internal_error()
        }
    }
}

fn parse_json_object(body: &[u8]) -> Option<Value> {
    match serde_json::from_slice::<Value>(body).ok()? {
        Value::Object(value) => Some(Value::Object(value)),
        _ => None,
    }
}

async fn resolve_issue_path_reference(
    pool: &sqlx::PgPool,
    raw: &str,
    scoped_org: Option<&str>,
    board_user_id: Option<&str>,
    allow_all_orgs: bool,
) -> Result<IssuePathLookup, sqlx::Error> {
    let raw = raw.trim();
    if let Ok(id) = Uuid::parse_str(raw) {
        let row = sqlx::query_as::<_, (String, String)>(
            "SELECT id::text,org_id::text FROM issues WHERE id=$1::uuid",
        )
        .bind(id.to_string())
        .fetch_optional(pool)
        .await?;
        return Ok(row.map_or(IssuePathLookup::Missing, |(issue_id, org_id)| {
            IssuePathLookup::Found { issue_id, org_id }
        }));
    }

    if let Some((prefix, number)) = parse_issue_identifier(raw) {
        let exact = sqlx::query_as::<_, (String, String)>(
            "SELECT id::text,org_id::text FROM issues WHERE upper(identifier)=upper($1)",
        )
        .bind(raw)
        .fetch_optional(pool)
        .await?;
        let row = if let Some(row) = exact {
            Some(row)
        } else {
            sqlx::query_as::<_, (String, String)>(
                "SELECT i.id::text,i.org_id::text FROM organization_issue_prefix_aliases a JOIN issues i ON i.org_id=a.org_id AND i.issue_number=$2 WHERE upper(a.prefix)=upper($1)",
            )
            .bind(prefix)
            .bind(number)
            .fetch_optional(pool)
            .await?
        };
        return Ok(row.map_or(IssuePathLookup::Missing, |(issue_id, org_id)| {
            IssuePathLookup::Found { issue_id, org_id }
        }));
    }

    if has_short_reference_prefix(raw) {
        let Some((kind, prefix)) = parse_typed_issue_reference(raw) else {
            return Ok(IssuePathLookup::Invalid);
        };
        if kind != "iss" {
            return Ok(IssuePathLookup::Invalid);
        }
        let rows = sqlx::query_as::<_, (String, String)>(
            "SELECT i.id::text,i.org_id::text FROM issues i WHERE replace(lower(i.id::text),'-','') LIKE $1 || '%' AND (($2::uuid IS NOT NULL AND i.org_id=$2::uuid) OR ($2::uuid IS NULL AND ($3::boolean OR EXISTS (SELECT 1 FROM organization_memberships m WHERE m.org_id=i.org_id AND m.principal_type='user' AND m.principal_id=$4 AND m.status='active') OR EXISTS (SELECT 1 FROM instance_user_roles r WHERE r.user_id=$4 AND r.role='instance_admin')))) ORDER BY i.id LIMIT 2",
        )
        .bind(prefix)
        .bind(scoped_org)
        .bind(allow_all_orgs)
        .bind(board_user_id.unwrap_or_default())
        .fetch_all(pool)
        .await?;
        return Ok(match rows.as_slice() {
            [(issue_id, org_id)] => IssuePathLookup::Found {
                issue_id: issue_id.clone(),
                org_id: org_id.clone(),
            },
            [] => IssuePathLookup::Missing,
            _ => IssuePathLookup::Ambiguous,
        });
    }

    Ok(IssuePathLookup::Missing)
}

fn parse_issue_identifier(raw: &str) -> Option<(&str, i32)> {
    let (prefix, number) = issue_identifier(raw)?;
    Some((prefix, number.parse().ok()?))
}

fn parse_typed_issue_reference(raw: &str) -> Option<(&str, &str)> {
    if !has_short_reference_prefix(raw) {
        return None;
    }
    let id = &raw[4..];
    ((8..=32).contains(&id.len()) && id.bytes().all(|byte| byte.is_ascii_hexdigit()))
        .then_some((&raw[..3], id))
}

fn checkout_run_id(request: &HttpRequest, identity: &NativeIngressIdentity) -> Option<String> {
    match identity {
        NativeIngressIdentity::AgentJwt(identity) => Some(identity.run_id.clone()),
        NativeIngressIdentity::AgentKey { .. } => agent_run_id_header(request),
        _ => None,
    }
}

#[allow(clippy::result_large_err)]
fn configured_pool(state: &IngressState) -> Result<&sqlx::PgPool, HttpResponse> {
    match &state.foundation.database {
        DatabaseState::Configured(pool) => Ok(pool),
        DatabaseState::Disabled => Err(unavailable()),
    }
}

fn not_found(message: &str) -> HttpResponse {
    HttpResponse::NotFound().json(json!({"error":message}))
}

fn unavailable() -> HttpResponse {
    HttpResponse::ServiceUnavailable().json(json!({"error":"Rust Issue API is unavailable"}))
}

fn internal_error() -> HttpResponse {
    HttpResponse::InternalServerError().json(json!({"error":"Internal server error"}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn metadata_and_checkout_paths_are_reserved_without_matching_sidecars() {
        for (path, method) in [
            ("/api/issues/abc/attachments", Method::GET),
            ("/api/issues/abc/work-products", Method::GET),
            ("/api/orgs/org-1/issues/follows", Method::GET),
            ("/api/issues/abc/checkout", Method::POST),
        ] {
            assert!(is_reserved_path(path, &method), "{method} {path}");
        }
        assert!(is_reserved_namespace(
            "/api/issues/abc/comments",
            &Method::GET
        ));
        assert!(!is_reserved_namespace(
            "/api/issues/abc/documents/key",
            &Method::GET
        ));
        assert!(is_reserved_namespace(
            "/api/issues/abc/work-products",
            &Method::GET
        ));
        assert!(is_reserved_namespace(
            "/api/issues/abc/work-products/",
            &Method::HEAD
        ));
        assert!(is_reserved_path(
            "/api/issues/abc/work-products",
            &Method::POST
        ));
        assert!(is_reserved_namespace(
            "/api/issues/abc/work-products",
            &Method::POST
        ));
        assert!(is_reserved_path("/api/work-products/wp-1", &Method::PATCH));
        assert!(is_reserved_path("/api/work-products/wp-1", &Method::DELETE));
        assert!(is_reserved_namespace(
            "/api/work-products/wp-1",
            &Method::PATCH
        ));
        assert!(is_reserved_namespace(
            "/api/issues/abc/work-products",
            &Method::DELETE
        ));
    }

    #[test]
    fn issue_core_row_lifecycle_paths_are_reserved_for_the_native_authority() {
        for (path, method) in [
            ("/api/orgs/org-1/issues", Method::GET),
            ("/api/orgs/org-1/issues", Method::POST),
            ("/api/orgs/org-1/issues/reorder", Method::POST),
            ("/api/issues/issue-1", Method::GET),
            ("/api/issues/issue-1", Method::PATCH),
            ("/api/issues/issue-1", Method::DELETE),
        ] {
            assert!(is_reserved_path(path, &method), "{method} {path}");
        }
        assert!(is_reserved_namespace(
            "/api/orgs/org-1/issues",
            &Method::GET
        ));
        assert!(is_reserved_namespace("/api/issues/issue-1", &Method::GET));
        assert!(is_reserved_path(
            "/api/issues/issue-1/comments",
            &Method::GET
        ));
        assert!(!is_reserved_path(
            "/api/orgs/org-1/issues/follows",
            &Method::POST
        ));
    }

    #[test]
    fn issue_attachment_write_and_content_paths_are_reserved_for_native_ingress() {
        let org_upload = "/api/orgs/org-1/issues/issue-1/attachments";
        let workspace_file = "/api/orgs/org-1/issues/issue-1/attachments/workspace-file";
        let content = "/api/attachments/attachment-1/content";
        let remove = "/api/attachments/attachment-1";
        for (path, method) in [
            (org_upload, Method::POST),
            (workspace_file, Method::POST),
            (content, Method::GET),
            (content, Method::HEAD),
            (remove, Method::DELETE),
        ] {
            assert!(is_reserved_path(path, &method), "{method} {path}");
            assert!(is_reserved_namespace(path, &method), "{method} {path}");
        }
        for (path, method) in [
            (org_upload, Method::GET),
            (workspace_file, Method::DELETE),
            (content, Method::POST),
            (remove, Method::GET),
        ] {
            assert!(!is_reserved_path(path, &method), "{method} {path}");
            assert!(is_reserved_namespace(path, &method), "{method} {path}");
        }
        assert!(is_reserved_path(
            "/api/issues/issue-1/attachments",
            &Method::GET
        ));
    }

    #[test]
    fn issue_path_references_match_legacy_identifier_and_typed_reference_shapes() {
        assert_eq!(
            parse_issue_identifier("oldPrefix-42"),
            Some(("oldPrefix", 42))
        );
        assert_eq!(parse_issue_identifier("not-an-issue"), None);
        assert!(has_short_reference_prefix("iss_abcdef01"));
        assert_eq!(
            parse_typed_issue_reference("iss_abcdef01"),
            Some(("iss", "abcdef01"))
        );
        assert_eq!(
            parse_typed_issue_reference("agt_abcdef01"),
            Some(("agt", "abcdef01"))
        );
        assert!(has_short_reference_prefix("iss_bad"));
        assert_eq!(parse_typed_issue_reference("iss_bad"), None);
        assert!(!has_short_reference_prefix("🔥_abcdef01"));
    }
}
