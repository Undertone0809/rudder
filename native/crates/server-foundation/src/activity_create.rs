//! One Activity write contract shared by the public listener and signed adapter.
use crate::{
    ActorEnvelopeVerificationError, AppState, DatabaseState,
    member_directory_auth::MemberDirectoryNativeAuth,
};
use actix_web::{HttpRequest, HttpResponse, http::StatusCode, web};
use rudder_d1_persistence::{
    activity_write::{
        ActivityCreateError, ActivityCreateInput, activity_create_fields, create_activity,
        decode_activity_text,
    },
    agent_core::NativeAgentAuthorizer,
};
use serde::Deserialize;
use serde_json::{Value, json, value::RawValue};
use uuid::Uuid;

const ACTION: &str = "activity.create";
pub(crate) const PRIVATE_BODY_LIMIT: usize = 80 * 1024 * 1024;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PrivateActivityCreate {
    credential: BoardCredential,
    event: Option<Box<RawValue>>,
}

#[derive(Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum BoardCredential {
    BearerKey { token_hash: String },
    Session,
    LocalImplicit,
}

pub(super) async fn private_create(
    state: web::Data<AppState>,
    request: HttpRequest,
    body: web::Bytes,
    org: web::Path<String>,
) -> HttpResponse {
    let envelope = match state.verify_actor_envelope(&request, &org, ACTION, None, &body) {
        Ok(envelope) if envelope.actor().kind == "user" => envelope,
        Ok(_) => return error(StatusCode::FORBIDDEN, "Board access required"),
        Err(ActorEnvelopeVerificationError::Unconfigured) => return unavailable(),
        Err(ActorEnvelopeVerificationError::Invalid) => {
            return error(StatusCode::UNAUTHORIZED, "Unauthorized");
        }
    };
    let Ok(command) = serde_json::from_slice::<PrivateActivityCreate>(&body) else {
        return error(StatusCode::BAD_REQUEST, "Invalid Activity request");
    };
    let actor = envelope.actor();
    let session_id = envelope.session_id();
    let authorization = match &command.credential {
        BoardCredential::BearerKey { token_hash }
            if session_id.starts_with("board-key:")
                && token_hash.len() == 64
                && token_hash.bytes().all(|byte| byte.is_ascii_hexdigit()) =>
        {
            MemberDirectoryNativeAuth::Bearer {
                actor,
                session_id,
                token_hash,
            }
        }
        BoardCredential::Session => MemberDirectoryNativeAuth::SignedSession {
            user_id: &actor.id,
            session_id,
        },
        BoardCredential::LocalImplicit
            if actor.id == "local-board" && session_id == "local-implicit" =>
        {
            MemberDirectoryNativeAuth::LocalImplicit
        }
        _ => return error(StatusCode::UNAUTHORIZED, "Unauthorized"),
    };
    let input = match validate(command.event.as_deref()) {
        Ok(input) => input,
        Err(issues) => return invalid(issues),
    };
    create_response(state.get_ref(), &org, &input, &authorization).await
}

pub(super) async fn create_response(
    state: &AppState,
    org_id: &str,
    input: &ActivityCreateInput,
    authorization: &dyn NativeAgentAuthorizer,
) -> HttpResponse {
    let DatabaseState::Configured(pool) = &state.database else {
        return unavailable();
    };
    match create_activity(pool, org_id, input, authorization).await {
        Ok(body) => HttpResponse::Created()
            .content_type("application/json; charset=utf-8")
            .body(body),
        Err(ActivityCreateError::Http(status, message)) => error(
            StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
            &message,
        ),
        Err(ActivityCreateError::Database(_)) => {
            tracing::warn!("Native Activity write failed");
            error(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error")
        }
    }
}

pub(super) fn validate(event: Option<&RawValue>) -> Result<ActivityCreateInput, Vec<Value>> {
    let Some(event) = event.filter(|value| kind(Some(value)) == "object") else {
        return Err(vec![type_issue(event, "object", json!([]))]);
    };
    let mut fields =
        activity_create_fields(event).map_err(|_| vec![type_issue(None, "object", json!([]))])?;
    let mut issues = Vec::new();
    let actor_type = match fields.remove("actorType") {
        None => "system".to_owned(),
        Some(raw) => match string(Some(&raw)) {
            Some(value) if matches!(value.as_str(), "agent" | "user" | "system") => value,
            Some(value) => {
                issues.push(json!({
                    "received": value, "code": "invalid_enum_value", "options": ["agent", "user", "system"], "path": ["actorType"],
                    "message": format!("Invalid enum value. Expected 'agent' | 'user' | 'system', received '{value}'"),
                }));
                value
            }
            None => {
                issues.push(type_issue(
                    Some(&raw),
                    "'agent' | 'user' | 'system'",
                    json!(["actorType"]),
                ));
                String::new()
            }
        },
    };
    let mut text = |key| match fields.get(key) {
        Some(raw) if let Some(value) = string(Some(raw)) => {
            if value.is_empty() {
                issues.push(json!({
                    "code": "too_small", "minimum": 1, "type": "string", "inclusive": true,
                    "exact": false, "message": "String must contain at least 1 character(s)", "path": [key],
                }));
            }
            value
        }
        raw => {
            issues.push(type_issue(raw.map(Box::as_ref), "string", json!([key])));
            String::new()
        }
    };
    let (actor_id, action, entity_type, entity_id) = (
        text("actorId"),
        text("action"),
        text("entityType"),
        text("entityId"),
    );
    let raw_agent = fields.get("agentId").map(Box::as_ref);
    let agent_id = string(raw_agent);
    if let Some(id) = &agent_id {
        if id.len() != 36 || Uuid::parse_str(id).is_err() {
            issues.push(json!({
                "validation": "uuid", "code": "invalid_string", "message": "Invalid uuid", "path": ["agentId"],
            }));
        }
    } else if !matches!(kind(raw_agent), "undefined" | "null") {
        issues.push(type_issue(raw_agent, "string", json!(["agentId"])));
    }
    let details = fields
        .remove("details")
        .filter(|raw| kind(Some(raw)) != "null");
    if let Some(raw) = &details
        && kind(Some(raw)) != "object"
    {
        issues.push(type_issue(Some(raw), "object", json!(["details"])));
    }
    if !issues.is_empty() {
        return Err(issues);
    }
    Ok(ActivityCreateInput {
        actor_type,
        actor_id,
        action,
        entity_type,
        entity_id,
        agent_id,
        details,
    })
}

fn string(raw: Option<&RawValue>) -> Option<String> {
    raw.and_then(decode_activity_text)
}

fn kind(raw: Option<&RawValue>) -> &'static str {
    match raw.and_then(|raw| raw.get().as_bytes().first()) {
        None => "undefined",
        Some(b'n') => "null",
        Some(b't' | b'f') => "boolean",
        Some(b'"') => "string",
        Some(b'[') => "array",
        Some(b'{') => "object",
        Some(_) => "number",
    }
}

fn type_issue(raw: Option<&RawValue>, expected: &str, path: Value) -> Value {
    let received = kind(raw);
    json!({
        "code": "invalid_type", "expected": expected, "received": received, "path": path,
        "message": if received == "undefined" { "Required".to_owned() } else { format!("Expected {expected}, received {received}") },
    })
}

pub(super) fn invalid(issues: Vec<Value>) -> HttpResponse {
    HttpResponse::BadRequest().json(json!({"error": "Validation error", "details": issues}))
}

pub(super) fn error(status: StatusCode, message: &str) -> HttpResponse {
    HttpResponse::build(status).json(json!({"error": message}))
}

pub(super) fn unavailable() -> HttpResponse {
    error(
        StatusCode::SERVICE_UNAVAILABLE,
        "Rust Activity writes are unavailable",
    )
}
