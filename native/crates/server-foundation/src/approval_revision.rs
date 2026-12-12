//! Approval revision uses the same signed write authority in both ingress modes.
use crate::{
    ActorEnvelopeVerificationError, AppState, DatabaseState,
    member_directory_auth::SignedBoardCredential,
};
use actix_web::{HttpRequest, HttpResponse, http::StatusCode, web};
use rudder_d1_persistence::{
    activity_write::decode_activity_text,
    approval_revision::{ApprovalRevisionError, request_revision as revise},
};
use serde::Deserialize;
use serde_json::{json, value::RawValue};

pub(super) const PATH: &str = "/internal/approval-request-revision";
pub(super) const PRIVATE_BODY_LIMIT: usize = 20 * 1024 * 1024;
const SCOPE: &str = "approval-request-revision";
const ACTION: &str = "approval.request_revision";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Command {
    approval_id: String,
    credential: SignedBoardCredential,
    decided_by_user_id: Box<RawValue>,
    decision_note: Option<Box<RawValue>>,
}

pub(super) async fn request_revision(
    state: web::Data<AppState>,
    request: HttpRequest,
    body: web::Bytes,
) -> HttpResponse {
    let envelope = match state.verify_actor_envelope(&request, SCOPE, ACTION, None, &body) {
        Ok(envelope) if envelope.actor().kind == "user" => envelope,
        Ok(_) => return error(StatusCode::FORBIDDEN, "Board access required"),
        Err(ActorEnvelopeVerificationError::Invalid) => {
            return error(StatusCode::UNAUTHORIZED, "Unauthorized");
        }
        Err(ActorEnvelopeVerificationError::Unconfigured) => return unavailable(),
    };
    let Ok(command) = serde_json::from_slice::<Command>(&body) else {
        return error(StatusCode::BAD_REQUEST, "Invalid Approval revision request");
    };
    let Some(authorization) = command.credential.authorize(&envelope) else {
        return error(StatusCode::UNAUTHORIZED, "Unauthorized");
    };
    // Match the old JS client's PostgreSQL text conversion for UTF-16 strings.
    let Some(decider) = decode_activity_text(&command.decided_by_user_id) else {
        return error(StatusCode::BAD_REQUEST, "Invalid Approval revision request");
    };
    let note = match command.decision_note.as_deref() {
        Some(value) => match decode_activity_text(value) {
            Some(note) => Some(note),
            None => return error(StatusCode::BAD_REQUEST, "Invalid Approval revision request"),
        },
        None => None,
    };
    let DatabaseState::Configured(pool) = &state.database else {
        return unavailable();
    };
    match revise(
        pool,
        &command.approval_id,
        &envelope.actor().id,
        &decider,
        note.as_deref(),
        &authorization,
    )
    .await
    {
        Ok(body) => HttpResponse::Ok()
            .content_type("application/json; charset=utf-8")
            .body(body),
        Err(ApprovalRevisionError::Http(status, message)) => error(
            StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
            message,
        ),
        Err(_) => {
            tracing::warn!("Native Approval revision failed");
            error(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error")
        }
    }
}

fn error(status: StatusCode, message: &str) -> HttpResponse {
    HttpResponse::build(status).json(json!({"error":message}))
}

fn unavailable() -> HttpResponse {
    error(
        StatusCode::SERVICE_UNAVAILABLE,
        "Rust Approval revision is unavailable",
    )
}
