//! Private host transport for settling a direct Automation Chat run.

use crate::{ActorEnvelopeVerificationError, AppState, DatabaseState};
use actix_web::{HttpRequest, HttpResponse, web};
use rudder_d1_persistence::{
    StoreError,
    automation_chat_terminal::{TerminalEffect, settle},
};
use serde::{Deserialize, Deserializer};
use serde_json::json;
use uuid::Uuid;

pub(super) const PRIVATE_PATH: &str = "/internal/automation-chat-terminal";
pub(super) const PRIVATE_BODY_LIMIT: usize = 1024;
pub(super) const SCOPE: &str = "automation-chat-terminal";
pub(super) const ACTION: &str = "automation.chat_terminal.settle";
const HOST_SESSION: &str = "automation-chat-terminal";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Command {
    #[serde(deserialize_with = "deserialize_uuid")]
    org_id: Uuid,
    #[serde(deserialize_with = "deserialize_uuid")]
    run_id: Uuid,
    #[serde(deserialize_with = "deserialize_uuid")]
    source_chat_message_id: Uuid,
    #[serde(deserialize_with = "deserialize_uuid")]
    terminal_chat_message_id: Uuid,
}

fn deserialize_uuid<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Uuid, D::Error> {
    let value = String::deserialize(deserializer)?;
    Uuid::parse_str(&value).map_err(serde::de::Error::custom)
}

pub(super) fn is_private_path(path: &str) -> bool {
    percent_encoding::percent_decode_str(path)
        .decode_utf8_lossy()
        .trim_end_matches('/')
        .eq_ignore_ascii_case(PRIVATE_PATH)
}

pub(super) async fn settle_run(
    state: web::Data<AppState>,
    request: HttpRequest,
    body: web::Bytes,
) -> HttpResponse {
    match state.verify_actor_envelope(&request, SCOPE, ACTION, None, &body) {
        Ok(actor) if actor.actor().kind == "anonymous" && actor.session_id() == HOST_SESSION => {}
        Err(ActorEnvelopeVerificationError::Unconfigured) => return unavailable(),
        _ => return HttpResponse::Unauthorized().json(json!({"error":"Unauthorized"})),
    }
    let Ok(command) = serde_json::from_slice::<Command>(&body) else {
        return HttpResponse::BadRequest()
            .json(json!({"error":"Invalid Automation chat terminal command"}));
    };
    let DatabaseState::Configured(pool) = &state.database else {
        return unavailable();
    };
    match settle(
        pool,
        TerminalEffect {
            org_id: command.org_id,
            run_id: command.run_id,
            source_chat_message_id: command.source_chat_message_id,
            terminal_chat_message_id: command.terminal_chat_message_id,
        },
    )
    .await
    {
        Ok(outcome) => HttpResponse::Ok().json(json!({"outcome":outcome})),
        Err(StoreError::NotFound) => {
            HttpResponse::NotFound().json(json!({"error":"Automation chat run not found"}))
        }
        Err(StoreError::AutomationChatTerminalConflict(_)) => HttpResponse::Conflict()
            .json(json!({"error":"Automation chat terminal result conflicts with stored state"})),
        Err(error) => {
            tracing::warn!(error = %error, "Automation chat terminal settlement failed");
            HttpResponse::InternalServerError().json(json!({"error":"Internal server error"}))
        }
    }
}

fn unavailable() -> HttpResponse {
    HttpResponse::ServiceUnavailable()
        .json(json!({"error":"Rust Automation chat terminal authority is unavailable"}))
}

#[cfg(test)]
mod tests;
