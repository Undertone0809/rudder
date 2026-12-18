//! Automation management writes. Run/fire and the scheduler retain their
//! existing owner; selected writes have no Node callback or fallback.
use super::*;
use crate::{
    ActorEnvelopeVerificationError, AppState, member_directory_auth::MemberDirectoryNativeAuth,
    native_agent_jwt::NativeAgentJwtIdentity, native_session_auth::NativeIngressIdentity,
};
use actix_web::http::Method;
use futures_util::StreamExt;
use rudder_d1_persistence::automation_management::{
    Actor, Command, Error, HostCreate, HostTriggerCreate, Operation, execute, execute_host_create,
    execute_host_trigger_create, normalize_input,
};
use serde::Deserialize;
use serde_json::{Value, json, value::RawValue};
use sha2::{Digest, Sha256};
use std::path::PathBuf;
use uuid::Uuid;

pub(crate) const PRIVATE_CREATE_PATH: &str = "/internal/automation-create";
pub(crate) const PRIVATE_CREATE_HOST_PATH: &str = "/internal/automation-create-from-host";
pub(crate) const PRIVATE_CREATE_BODY_LIMIT: usize = 11 * 1024 * 1024;
pub(crate) const CREATE_SCOPE: &str = "automation-create";
const CREATE_ACTION: &str = "automation.create";
pub(crate) const CREATE_HOST_SCOPE: &str = "automation-create-from-host";
pub(crate) const CREATE_HOST_ACTION: &str = "automation.create_from_host";
pub(crate) const PRIVATE_UPDATE_PATH: &str = "/internal/automation-update";
pub(crate) const PRIVATE_UPDATE_BODY_LIMIT: usize = 11 * 1024 * 1024;
const UPDATE_SCOPE: &str = "automation-update";
const UPDATE_ACTION: &str = "automation.update";
pub(crate) const PRIVATE_DELETE_PATH: &str = "/internal/automation-delete";
const DELETE_SCOPE: &str = "automation-delete";
const DELETE_ACTION: &str = "automation.delete";
pub(crate) const PRIVATE_TRIGGER_CREATE_PATH: &str = "/internal/automation-trigger-create";
const TRIGGER_CREATE_SCOPE: &str = "automation-trigger-create";
const TRIGGER_CREATE_ACTION: &str = "automation.trigger.create";
pub(crate) const PRIVATE_TRIGGER_CREATE_HOST_PATH: &str =
    "/internal/automation-trigger-create-from-host";
pub(crate) const TRIGGER_CREATE_HOST_SCOPE: &str = "automation-trigger-create-from-host";
pub(crate) const TRIGGER_CREATE_HOST_ACTION: &str = "automation.trigger.create_from_host";
pub(crate) const PRIVATE_TRIGGER_CREATE_BODY_LIMIT: usize = 11 * 1024 * 1024;
pub(crate) const PRIVATE_TRIGGER_DELETE_PATH: &str = "/internal/automation-trigger-delete";
const TRIGGER_DELETE_SCOPE: &str = "automation-trigger-delete";
const TRIGGER_DELETE_ACTION: &str = "automation.trigger.delete";
pub(crate) const PRIVATE_TRIGGER_ROTATE_SECRET_PATH: &str =
    "/internal/automation-trigger-rotate-secret";
const TRIGGER_ROTATE_SECRET_SCOPE: &str = "automation-trigger-rotate-secret";
const TRIGGER_ROTATE_SECRET_ACTION: &str = "automation.trigger.rotate_secret";
pub(crate) const PRIVATE_TRIGGER_UPDATE_PATH: &str = "/internal/automation-trigger-update";
pub(crate) const PRIVATE_TRIGGER_UPDATE_BODY_LIMIT: usize = 11 * 1024 * 1024;
const TRIGGER_UPDATE_SCOPE: &str = "automation-trigger-update";
const TRIGGER_UPDATE_ACTION: &str = "automation.trigger_update";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CreateRequest {
    organization_id: String,
    credential: AutomationWriteCredential,
    run_id: Option<String>,
    definition: Box<RawValue>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct HostCreateFile {
    command_file: PathBuf,
    sha256: String,
}

async fn read_host_create_file(file: HostCreateFile) -> Option<HostCreate> {
    let path = file.command_file;
    let directory = path.parent()?;
    if !path.is_absolute()
        || path.file_name().is_none_or(|name| name != "command.json")
        || !directory
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| name.starts_with("rudder-automation-create-"))
    {
        return None;
    }
    let directory_type = tokio::fs::symlink_metadata(directory).await;
    let file_type = tokio::fs::symlink_metadata(&path).await;
    if !directory_type.is_ok_and(|entry| entry.is_dir())
        || !file_type.is_ok_and(|entry| entry.is_file())
    {
        return None;
    }
    let body = tokio::fs::read(path).await.ok()?;
    if format!("{:x}", Sha256::digest(&body)) != file.sha256 {
        return None;
    }
    serde_json::from_slice(&body).ok()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct UpdateRequest {
    automation_id: String,
    credential: AutomationWriteCredential,
    run_id: Option<String>,
    patch: Box<RawValue>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DeleteRequest {
    automation_id: String,
    credential: AutomationWriteCredential,
    run_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TriggerCreateRequest {
    automation_id: String,
    credential: AutomationWriteCredential,
    run_id: Option<String>,
    trigger: Box<RawValue>,
    api_url: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TriggerDeleteRequest {
    trigger_id: String,
    credential: AutomationWriteCredential,
    run_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TriggerRotateSecretRequest {
    trigger_id: String,
    credential: AutomationWriteCredential,
    run_id: Option<String>,
    api_url: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TriggerUpdateRequest {
    trigger_id: String,
    credential: AutomationWriteCredential,
    run_id: Option<String>,
    patch: Box<RawValue>,
}

#[derive(Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum AutomationWriteCredential {
    BearerKey {
        token_hash: String,
    },
    Session,
    AgentJwt {
        org_id: String,
        adapter_type: String,
        expires_at: f64,
    },
    LocalImplicit,
}

enum PrivateWrite {
    Create,
    Update,
    Delete,
    TriggerCreate,
    TriggerDelete,
    TriggerRotateSecret,
    TriggerUpdate,
}

pub(crate) async fn private_create(
    state: web::Data<AppState>,
    request: HttpRequest,
    body: web::Bytes,
) -> HttpResponse {
    private_write(state, request, body, PrivateWrite::Create).await
}

pub(crate) async fn private_create_from_host(
    state: web::Data<AppState>,
    request: HttpRequest,
    body: web::Bytes,
) -> HttpResponse {
    match state.verify_actor_envelope(&request, CREATE_HOST_SCOPE, CREATE_HOST_ACTION, None, &body)
    {
        Ok(envelope) if envelope.actor().kind == "anonymous" => (),
        Ok(_) | Err(ActorEnvelopeVerificationError::Invalid) => return error(401, "Unauthorized"),
        Err(ActorEnvelopeVerificationError::Unconfigured) => return unavailable(),
    }
    let DatabaseState::Configured(pool) = &state.database else {
        return unavailable();
    };
    let command = match serde_json::from_slice::<HostCreate>(&body) {
        Ok(command) => command,
        Err(_) => match serde_json::from_slice::<HostCreateFile>(&body) {
            Ok(file) => match read_host_create_file(file).await {
                Some(command) => command,
                None => return error(400, "Invalid Automation host creation file"),
            },
            Err(_) => return error(400, "Invalid Automation host creation request"),
        },
    };
    response(execute_host_create(pool, command).await)
}

pub(crate) async fn private_update(
    state: web::Data<AppState>,
    request: HttpRequest,
    body: web::Bytes,
) -> HttpResponse {
    private_write(state, request, body, PrivateWrite::Update).await
}

pub(crate) async fn private_delete(
    state: web::Data<AppState>,
    request: HttpRequest,
    body: web::Bytes,
) -> HttpResponse {
    private_write(state, request, body, PrivateWrite::Delete).await
}

pub(crate) async fn private_trigger_create(
    state: web::Data<AppState>,
    request: HttpRequest,
    body: web::Bytes,
) -> HttpResponse {
    private_write(state, request, body, PrivateWrite::TriggerCreate).await
}

pub(crate) async fn private_trigger_create_from_host(
    state: web::Data<AppState>,
    request: HttpRequest,
    body: web::Bytes,
) -> HttpResponse {
    match state.verify_actor_envelope(
        &request,
        TRIGGER_CREATE_HOST_SCOPE,
        TRIGGER_CREATE_HOST_ACTION,
        None,
        &body,
    ) {
        Ok(envelope) if envelope.actor().kind == "anonymous" => (),
        Ok(_) | Err(ActorEnvelopeVerificationError::Invalid) => return error(401, "Unauthorized"),
        Err(ActorEnvelopeVerificationError::Unconfigured) => return unavailable(),
    }
    let Ok(command) = serde_json::from_slice::<HostTriggerCreate>(&body) else {
        return error(400, "Invalid Automation host trigger creation request");
    };
    let DatabaseState::Configured(pool) = &state.database else {
        return unavailable();
    };
    response(execute_host_trigger_create(pool, command).await)
}

pub(crate) async fn private_trigger_delete(
    state: web::Data<AppState>,
    request: HttpRequest,
    body: web::Bytes,
) -> HttpResponse {
    private_write(state, request, body, PrivateWrite::TriggerDelete).await
}

pub(crate) async fn private_trigger_rotate_secret(
    state: web::Data<AppState>,
    request: HttpRequest,
    body: web::Bytes,
) -> HttpResponse {
    private_write(state, request, body, PrivateWrite::TriggerRotateSecret).await
}

pub(crate) async fn private_trigger_update(
    state: web::Data<AppState>,
    request: HttpRequest,
    body: web::Bytes,
) -> HttpResponse {
    private_write(state, request, body, PrivateWrite::TriggerUpdate).await
}

/// The adapter sends current, signed authentication evidence only. Automation
/// authorization and assignment are both verified in the write transaction.
async fn private_write(
    state: web::Data<AppState>,
    request: HttpRequest,
    body: web::Bytes,
    write: PrivateWrite,
) -> HttpResponse {
    let (scope, action, operation) = match write {
        PrivateWrite::Create => (CREATE_SCOPE, CREATE_ACTION, Operation::Create),
        PrivateWrite::Update => (UPDATE_SCOPE, UPDATE_ACTION, Operation::Update),
        PrivateWrite::Delete => (DELETE_SCOPE, DELETE_ACTION, Operation::Delete),
        PrivateWrite::TriggerCreate => (
            TRIGGER_CREATE_SCOPE,
            TRIGGER_CREATE_ACTION,
            Operation::TriggerCreate,
        ),
        PrivateWrite::TriggerDelete => (
            TRIGGER_DELETE_SCOPE,
            TRIGGER_DELETE_ACTION,
            Operation::TriggerDelete,
        ),
        PrivateWrite::TriggerRotateSecret => (
            TRIGGER_ROTATE_SECRET_SCOPE,
            TRIGGER_ROTATE_SECRET_ACTION,
            Operation::RotateSecret,
        ),
        PrivateWrite::TriggerUpdate => (
            TRIGGER_UPDATE_SCOPE,
            TRIGGER_UPDATE_ACTION,
            Operation::TriggerUpdate,
        ),
    };
    let envelope = match state.verify_actor_envelope(&request, scope, action, None, &body) {
        Ok(envelope) => envelope,
        Err(ActorEnvelopeVerificationError::Invalid) => return error(401, "Unauthorized"),
        Err(ActorEnvelopeVerificationError::Unconfigured) => return unavailable(),
    };
    let (id, credential, run_id, input, api_url) = match write {
        PrivateWrite::Create => {
            let Ok(input) = serde_json::from_slice::<CreateRequest>(&body) else {
                return error(400, "Invalid Automation creation request");
            };
            (
                input.organization_id,
                input.credential,
                input.run_id,
                Some(input.definition),
                String::new(),
            )
        }
        PrivateWrite::Update => {
            let Ok(input) = serde_json::from_slice::<UpdateRequest>(&body) else {
                return error(400, "Invalid Automation update request");
            };
            (
                input.automation_id,
                input.credential,
                input.run_id,
                Some(input.patch),
                String::new(),
            )
        }
        PrivateWrite::Delete => {
            let Ok(input) = serde_json::from_slice::<DeleteRequest>(&body) else {
                return error(400, "Invalid Automation deletion request");
            };
            (
                input.automation_id,
                input.credential,
                input.run_id,
                None,
                String::new(),
            )
        }
        PrivateWrite::TriggerCreate => {
            let Ok(input) = serde_json::from_slice::<TriggerCreateRequest>(&body) else {
                return error(400, "Invalid Automation trigger creation request");
            };
            (
                input.automation_id,
                input.credential,
                input.run_id,
                Some(input.trigger),
                input.api_url,
            )
        }
        PrivateWrite::TriggerDelete => {
            let Ok(input) = serde_json::from_slice::<TriggerDeleteRequest>(&body) else {
                return error(400, "Invalid Automation trigger deletion request");
            };
            (
                input.trigger_id,
                input.credential,
                input.run_id,
                None,
                String::new(),
            )
        }
        PrivateWrite::TriggerRotateSecret => {
            let Ok(input) = serde_json::from_slice::<TriggerRotateSecretRequest>(&body) else {
                return error(400, "Invalid Automation trigger secret rotation request");
            };
            (
                input.trigger_id,
                input.credential,
                input.run_id,
                None,
                input.api_url,
            )
        }
        PrivateWrite::TriggerUpdate => {
            let Ok(input) = serde_json::from_slice::<TriggerUpdateRequest>(&body) else {
                return error(400, "Invalid Automation trigger update request");
            };
            (
                input.trigger_id,
                input.credential,
                input.run_id,
                Some(input.patch),
                String::new(),
            )
        }
    };
    let actor = envelope.actor();
    let session_id = envelope.session_id();
    let jwt_identity;
    let authorization = match &credential {
        AutomationWriteCredential::BearerKey { token_hash }
            if token_hash.len() == 64
                && token_hash.bytes().all(|byte| byte.is_ascii_hexdigit()) =>
        {
            MemberDirectoryNativeAuth::Bearer {
                actor,
                session_id,
                token_hash,
            }
        }
        AutomationWriteCredential::Session if actor.kind == "user" => {
            MemberDirectoryNativeAuth::SignedSession {
                user_id: &actor.id,
                session_id,
            }
        }
        AutomationWriteCredential::AgentJwt {
            org_id,
            adapter_type,
            expires_at,
        } if actor.kind == "agent" && session_id == format!("agent-jwt:{}", actor.id) => {
            let Some(run_id) = run_id.as_ref() else {
                return error(401, "Unauthorized");
            };
            jwt_identity = NativeAgentJwtIdentity {
                agent_id: actor.id.clone(),
                org_id: org_id.clone(),
                adapter_type: adapter_type.clone(),
                run_id: run_id.clone(),
                expires_at: *expires_at,
                token_id: None,
            };
            MemberDirectoryNativeAuth::AgentJwt {
                identity: &jwt_identity,
            }
        }
        AutomationWriteCredential::LocalImplicit
            if actor.kind == "user"
                && actor.id == "local-board"
                && session_id == "local-implicit" =>
        {
            MemberDirectoryNativeAuth::LocalImplicit
        }
        _ => return error(401, "Unauthorized"),
    };
    let Some(id) = legacy_automation_id(&id) else {
        return error(500, "Internal server error");
    };
    let id = id.to_string();
    let (organization_id, id) = if matches!(operation, Operation::Create) {
        (Some(id.as_str()), None)
    } else {
        (None, Some(id.as_str()))
    };
    let input = match input {
        Some(raw) => {
            let Ok(input) = rudder_d1_persistence::agent_core::parse_public_json_value(raw.get())
            else {
                return error(400, "Invalid request body");
            };
            input
        }
        None if matches!(operation, Operation::RotateSecret) => json!({}),
        None => Value::Null,
    };
    let DatabaseState::Configured(pool) = &state.database else {
        return unavailable();
    };
    let result = execute(
        pool,
        &authorization,
        Actor {
            kind: &actor.kind,
            id: &actor.id,
            run_id: run_id.as_deref(),
            local_implicit: matches!(authorization, MemberDirectoryNativeAuth::LocalImplicit),
        },
        Command {
            operation,
            organization_id,
            id,
            input: &input,
            api_url: &api_url,
        },
    )
    .await;
    if matches!(&result, Err(Error::Http(403, message)) if message == "Agent cannot access this organization")
    {
        return error(403, "Agent key cannot access another organization");
    }
    response(result)
}

// The previous Express route passed its capture directly to PostgreSQL's uuid
// comparison. PostgreSQL allows optional hyphens after every four hex digits
// and optional enclosing braces. Apply that grammar only to the off adapter.
fn legacy_automation_id(raw: &str) -> Option<Uuid> {
    let raw = match raw.strip_prefix('{') {
        Some(braced) => braced.strip_suffix('}')?,
        None => raw,
    };
    let mut rest = raw.as_bytes();
    let mut hex = [0; 32];
    let mut groups = hex.as_chunks_mut::<4>().0.iter_mut().peekable();
    while let Some(group) = groups.next() {
        let (digits, suffix) = rest.split_at_checked(group.len())?;
        group.copy_from_slice(digits);
        rest = if groups.peek().is_some() {
            suffix.strip_prefix(b"-").unwrap_or(suffix)
        } else {
            suffix
        };
    }
    if !rest.is_empty() {
        return None;
    }
    Uuid::try_parse_ascii(&hex).ok()
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct Endpoint {
    operation: Operation,
    organization_id: Option<String>,
    id: Option<String>,
}
fn endpoint_for_path(path: &str, method: &Method) -> Option<Endpoint> {
    let parts = path
        .strip_prefix('/')?
        .strip_suffix('/')
        .unwrap_or(path.strip_prefix('/')?)
        .split('/')
        .collect::<Vec<_>>();
    if parts.iter().any(|p| p.is_empty()) || !parts.first()?.eq_ignore_ascii_case("api") {
        return None;
    }
    let decode = |raw: &str| {
        percent_encoding::percent_decode_str(raw)
            .decode_utf8_lossy()
            .into_owned()
    };
    let (operation, organization_id, id) = match parts.as_slice() {
        [_, orgs, org, automations]
            if orgs.eq_ignore_ascii_case("orgs")
                && automations.eq_ignore_ascii_case("automations")
                && *method == Method::POST =>
        {
            (Operation::Create, Some(decode(org)), None)
        }
        [_, automations, id] if automations.eq_ignore_ascii_case("automations") => match *method {
            Method::PATCH => (Operation::Update, None, Some(decode(id))),
            Method::DELETE => (Operation::Delete, None, Some(decode(id))),
            _ => return None,
        },
        [_, automations, id, triggers]
            if automations.eq_ignore_ascii_case("automations")
                && triggers.eq_ignore_ascii_case("triggers")
                && *method == Method::POST =>
        {
            (Operation::TriggerCreate, None, Some(decode(id)))
        }
        [_, triggers, id] if triggers.eq_ignore_ascii_case("automation-triggers") => {
            match *method {
                Method::PATCH => (Operation::TriggerUpdate, None, Some(decode(id))),
                Method::DELETE => (Operation::TriggerDelete, None, Some(decode(id))),
                _ => return None,
            }
        }
        [_, triggers, id, rotate]
            if triggers.eq_ignore_ascii_case("automation-triggers")
                && rotate.eq_ignore_ascii_case("rotate-secret")
                && *method == Method::POST =>
        {
            (Operation::RotateSecret, None, Some(decode(id)))
        }
        _ => return None,
    };
    Some(Endpoint {
        operation,
        organization_id,
        id,
    })
}
pub(super) fn is_reserved_path(path: &str, method: &Method) -> bool {
    endpoint_for_path(path, method).is_some()
}
pub(super) async fn dispatch_alias(
    state: web::Data<IngressState>,
    request: HttpRequest,
    mut payload: web::Payload,
) -> HttpResponse {
    let Some(endpoint) = endpoint_for_path(request.uri().path(), request.method()) else {
        return error(404, "Automation route not found");
    };
    let mut body = Vec::new();
    while let Some(chunk) = payload.next().await {
        let Ok(chunk) = chunk else {
            return error(400, "Invalid request body");
        };
        if body.len().saturating_add(chunk.len())
            > state
                .foundation
                .config
                .max_request_bytes
                .min(10 * 1024 * 1024)
        {
            return error(413, "Request body too large");
        }
        body.extend_from_slice(&chunk);
    }
    if let Some(response) = malformed_public_json_response(&request, &body) {
        return response;
    }
    if let Some(response) = private_host_rejection(&state, &request) {
        return response;
    }
    let has_json = request
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| {
            v.split(';')
                .next()
                .unwrap_or_default()
                .trim()
                .eq_ignore_ascii_case("application/json")
        })
        && !body.is_empty();
    let input = if has_json {
        match std::str::from_utf8(&body)
            .ok()
            .and_then(|raw| rudder_d1_persistence::agent_core::parse_public_json_value(raw).ok())
        {
            Some(v) => v,
            None => return error(400, "Invalid request body"),
        }
    } else if matches!(
        endpoint.operation,
        Operation::Delete | Operation::TriggerDelete
    ) {
        json!({})
    } else {
        return HttpResponse::BadRequest().json(json!({"error":"Validation error","details":[{"code":"invalid_type","expected":"object","received":"undefined","path":[],"message":"Required"}]}));
    };
    if let Err(error) = normalize_input(endpoint.operation, input.clone()) {
        return failure(error);
    }
    if state.config.forwarding_policy.identity(&request).is_err() {
        return state
            .foundation
            .json_error(StatusCode::BAD_REQUEST, "invalid_forwarding_identity");
    }
    if state.config.identity_auth.is_none() {
        return error(503, "Rust Automation management is unavailable");
    }
    let identity = match resolve_public_http_identity(&state, &request).await {
        Ok(identity) => identity,
        Err((status, code)) => return state.foundation.json_error(status, code),
    };
    if let Some(response) = agent_run_context_mismatch_response(&request, &identity) {
        return response;
    }
    let Some((actor, session_id)) = agent_core::actor_and_session(&identity) else {
        return error(401, "Unauthorized");
    };
    if matches!(&identity, NativeIngressIdentity::Session(_))
        && !crate::local_account_ingress::has_trusted_board_origin(&request)
    {
        return error(403, crate::local_account_ingress::BOARD_ORIGIN_ERROR);
    }
    let Some(authorizer) = agent_core::native_authorizer(&identity, &actor, &session_id, &state)
    else {
        return error(401, "Unauthorized");
    };
    let _permit = match state.foundation.admission.acquire().await {
        Ok(p) => p,
        Err(_) => {
            return state
                .foundation
                .json_error(StatusCode::SERVICE_UNAVAILABLE, "request_queue_full");
        }
    };
    let DatabaseState::Configured(pool) = &state.foundation.database else {
        return error(503, "Rust Automation management is unavailable");
    };
    let api_url = std::env::var("RUDDER_NATIVE_HOST_API_URL")
        .or_else(|_| std::env::var("RUDDER_API_URL"))
        .unwrap_or_else(|_| "undefined".to_owned());
    let run_id = match &identity {
        NativeIngressIdentity::AgentJwt(jwt) => Some(jwt.run_id.as_str()),
        _ => request
            .headers()
            .get("x-rudder-run-id")
            .and_then(|v| v.to_str().ok()),
    };
    response(
        execute(
            pool,
            &authorizer,
            Actor {
                kind: &actor.kind,
                id: &actor.id,
                run_id,
                local_implicit: matches!(&identity, NativeIngressIdentity::LocalImplicit),
            },
            Command {
                operation: endpoint.operation,
                organization_id: endpoint.organization_id.as_deref(),
                id: endpoint.id.as_deref(),
                input: &input,
                api_url: &api_url,
            },
        )
        .await,
    )
}

fn response(result: Result<(u16, Value), Error>) -> HttpResponse {
    match result {
        Ok((204, _)) => HttpResponse::NoContent().finish(),
        Ok((status, value)) => HttpResponse::build(
            StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
        )
        .json(value),
        Err(error) => failure(error),
    }
}
fn unavailable() -> HttpResponse {
    error(503, "Rust Automation management is unavailable")
}

fn error(status: u16, message: &str) -> HttpResponse {
    HttpResponse::build(StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR))
        .json(json!({"error":message}))
}
fn failure(failure: Error) -> HttpResponse {
    match failure {
        Error::Http(status, message) => error(status, &message),
        Error::Validation(details) => {
            HttpResponse::BadRequest().json(json!({"error":"Validation error","details":details}))
        }
        Error::Secret(rudder_d1_persistence::secrets::SecretsError::Http(status, message)) => {
            error(status, &message)
        }
        Error::Database(ref e) if rudder_d1_persistence::secrets::database_unavailable(e) => {
            error(503, "Rust Automation management is unavailable")
        }
        _ => error(500, "Internal server error"),
    }
}
#[cfg(test)]
mod http_tests;
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn off_delete_matches_postgres_uuid_spellings() {
        let expected = Uuid::parse_str("a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11").unwrap();
        for raw in [
            "A0EEBC99-9C0B-4EF8-BB6D-6BB9BD380A11",
            "a0eebc999c0b4ef8bb6d6bb9bd380a11",
            "a0ee-bc99-9c0b-4ef8-bb6d-6bb9-bd38-0a11",
            "{a0eebc99-9c0b4ef8-bb6d6bb9-bd380a11}",
        ] {
            assert_eq!(legacy_automation_id(raw), Some(expected), "{raw}");
        }
        for raw in [
            "urn:uuid:a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11",
            "a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11-",
            "a0ee--bc999c0b4ef8bb6d6bb9bd380a11",
            "a0eebc9-99c0b4ef8bb6d6bb9bd380a11",
            "{a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11",
            " a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11",
            "a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a1雪",
        ] {
            assert_eq!(legacy_automation_id(raw), None, "{raw}");
        }
    }

    #[test]
    fn reserves_only_management_writes_and_decodes_express_captures() {
        assert_eq!(
            endpoint_for_path("/API/Orgs/%61/Automations/", &Method::POST)
                .unwrap()
                .organization_id
                .as_deref(),
            Some("a")
        );
        for path in [
            "/api/automations/a/run",
            "/api/automation-triggers/public/p/fire",
        ] {
            assert!(!is_reserved_path(path, &Method::POST));
        }
        assert!(!is_reserved_path("/api/automations/a", &Method::GET));
        assert!(is_reserved_path(
            "/api/AUTOMATION-TRIGGERS/%61/ROTATE-SECRET",
            &Method::POST
        ));
    }
    #[test]
    fn matches_public_zod_validation_oracle() {
        let cases: Vec<Value> =
            serde_json::from_str(include_str!("automation_writes/validation-cases.json")).unwrap();
        for case in cases {
            let operation = match case["operation"].as_str().unwrap() {
                "create" => Operation::Create,
                "update" => Operation::Update,
                "trigger-create" => Operation::TriggerCreate,
                "trigger-update" => Operation::TriggerUpdate,
                "rotate" => Operation::RotateSecret,
                _ => panic!("unexpected fixture operation"),
            };
            match normalize_input(operation, case["input"].clone()) {
                Ok(value) => assert_eq!(value, case["output"], "{case}"),
                Err(Error::Validation(issues)) => assert_eq!(issues, case["issues"], "{case}"),
                Err(error) => panic!("unexpected error {error}: {case}"),
            }
        }
    }
}
