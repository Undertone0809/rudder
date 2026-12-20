//! Private commands that preserve the legacy HTTP JSON error body and charset.
//! Unlike signed projections, these endpoints do not expose foundation codes.
use crate::{ActorEnvelopeVerificationError, AppState, DatabaseState, VerifiedActor};
use actix_web::{HttpRequest, HttpResponse, http::StatusCode};
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

pub(super) enum ActorScope {
    Board,
    BoardOrAgent,
    AnySignedActor,
}

pub(super) struct SignedCommand<T> {
    pub action: &'static str,
    pub scope: ActorScope,
    pub unavailable: &'static str,
    pub invalid: (StatusCode, &'static str),
    pub validate: fn(&T, &str) -> bool,
}

impl<T: DeserializeOwned> SignedCommand<T> {
    // Verify the actual bytes and actor kind before decoding the command.
    // A malformed command must still fail before the disabled-database check.
    #[allow(clippy::result_large_err)]
    pub fn prepare<'a>(
        &self,
        state: &'a AppState,
        request: &HttpRequest,
        org: &str,
        body: &[u8],
    ) -> Result<(&'a sqlx::PgPool, VerifiedActor, T), HttpResponse> {
        let actor = state
            .verify_actor_envelope(request, org, self.action, None, body)
            .map_err(|reason| match reason {
                ActorEnvelopeVerificationError::Unconfigured => self.unavailable(),
                ActorEnvelopeVerificationError::Invalid => {
                    error(StatusCode::UNAUTHORIZED, "Unauthorized")
                }
            })?;
        let kind = actor.actor().kind.as_str();
        match self.scope {
            ActorScope::Board if kind != "user" => {
                return Err(error(StatusCode::FORBIDDEN, "Board access required"));
            }
            ActorScope::BoardOrAgent if !matches!(kind, "user" | "agent") => {
                return Err(error(
                    StatusCode::FORBIDDEN,
                    "Agent or Board authentication required",
                ));
            }
            _ => {}
        }
        let input = serde_json::from_slice(body)
            .ok()
            .filter(|input| (self.validate)(input, org))
            .ok_or_else(|| error(self.invalid.0, self.invalid.1))?;
        let DatabaseState::Configured(pool) = &state.database else {
            return Err(self.unavailable());
        };
        Ok((pool, actor, input))
    }

    pub fn unavailable(&self) -> HttpResponse {
        error(StatusCode::SERVICE_UNAVAILABLE, self.unavailable)
    }
}

pub(super) fn response(status: u16, body: Value) -> HttpResponse {
    let status = StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    HttpResponse::build(status)
        .content_type("application/json; charset=utf-8")
        .json(body)
}

pub(super) fn error(status: StatusCode, message: &str) -> HttpResponse {
    response(status.as_u16(), json!({"error":message}))
}
