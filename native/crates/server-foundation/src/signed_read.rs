//! Shared transport for private reads. Each route selects its own signed action,
//! input validator and public error vocabulary. Persistence errors stay local.
use crate::{ActorEnvelopeVerificationError, AppState, DatabaseState, VerifiedActor};
use actix_web::{HttpRequest, HttpResponse, http::StatusCode};
use rudder_d1_persistence::StoreError;
use serde::de::DeserializeOwned;
use serde_json::json;
use sqlx::PgPool;

pub(super) struct SignedRead<T> {
    pub action: &'static str,
    pub label: &'static str,
    pub invalid_code: &'static str,
    pub validate: fn(&T) -> Result<(), StoreError>,
}

impl<T: DeserializeOwned> SignedRead<T> {
    // Authenticate the exact bytes and consume the signed nonce before decoding
    // any input, even when the request will fail validation or the DB is off.
    #[allow(clippy::result_large_err)]
    pub fn authenticated_input(
        &self,
        state: &AppState,
        request: &HttpRequest,
        org: &str,
        body: &[u8],
    ) -> Result<(VerifiedActor, T), HttpResponse> {
        let actor = state
            .verify_actor_envelope(request, org, self.action, None, body)
            .map_err(|error| match error {
                ActorEnvelopeVerificationError::Unconfigured => self.error(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "actor_envelope_unconfigured",
                ),
                ActorEnvelopeVerificationError::Invalid => {
                    self.error(StatusCode::UNAUTHORIZED, "actor_envelope_invalid")
                }
            })?;
        let input = serde_json::from_slice(body).map_err(|_| self.invalid())?;
        (self.validate)(&input).map_err(|_| self.invalid())?;
        Ok((actor, input))
    }

    // Routes with additional actor or issuance checks call authenticated_input
    // and pool separately, so those checks still precede database availability.
    #[allow(clippy::result_large_err)]
    pub fn prepare<'a>(
        &self,
        state: &'a AppState,
        request: &HttpRequest,
        org: &str,
        body: &[u8],
    ) -> Result<(&'a PgPool, VerifiedActor, T), HttpResponse> {
        let (actor, input) = self.authenticated_input(state, request, org, body)?;
        Ok((self.pool(state)?, actor, input))
    }

    #[allow(clippy::result_large_err)]
    pub fn pool<'a>(&self, state: &'a AppState) -> Result<&'a PgPool, HttpResponse> {
        match &state.database {
            DatabaseState::Configured(pool) => Ok(pool),
            DatabaseState::Disabled => {
                Err(self.error(StatusCode::SERVICE_UNAVAILABLE, "database_disabled"))
            }
        }
    }

    pub fn invalid(&self) -> HttpResponse {
        self.error(StatusCode::UNPROCESSABLE_ENTITY, self.invalid_code)
    }

    pub fn error(&self, status: StatusCode, code: &str) -> HttpResponse {
        let message = match status {
            StatusCode::UNAUTHORIZED => "Unauthorized".to_owned(),
            StatusCode::UNPROCESSABLE_ENTITY => format!("Invalid {} read request", self.label),
            StatusCode::SERVICE_UNAVAILABLE => format!("Rust {} reads are unavailable", self.label),
            _ => "Internal server error".to_owned(),
        };
        HttpResponse::build(status).json(json!({"error":message,"code":code}))
    }
}

// Some legacy endpoints omit the code on internal errors.
pub(super) fn internal_error() -> HttpResponse {
    HttpResponse::InternalServerError().json(json!({"error":"Internal server error"}))
}

// A public JSON projection can exceed the generic private receipt cap. Forward
// the complete serialized body, without parsing or quoting it a second time.
pub(super) fn json_body(body: String) -> HttpResponse {
    HttpResponse::Ok()
        .content_type("application/json")
        .body(body)
}

#[cfg(test)]
mod tests;
