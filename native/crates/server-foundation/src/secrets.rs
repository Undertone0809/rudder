//! Signed, fail-closed transport for public organization Secret operations.
use crate::AppState;
use crate::signed_command::{ActorScope, SignedCommand, error as secrets_error, response};
use actix_web::{HttpRequest, HttpResponse, http::StatusCode};
use rudder_d1_persistence::secrets::{SecretsError, database_unavailable, execute_secrets};
use serde_json::Value;

pub const SECRETS_ACTION: &str = "secrets.mutate";

const COMMAND: SignedCommand<Value> = SignedCommand {
    action: SECRETS_ACTION,
    scope: ActorScope::Board,
    unavailable: "Rust Secrets is unavailable",
    invalid: (StatusCode::BAD_REQUEST, "Invalid secrets request"),
    validate: |input, _| input.is_object(),
};

impl AppState {
    pub(super) async fn secrets(
        &self,
        request: &HttpRequest,
        org_id: &str,
        body: &[u8],
    ) -> HttpResponse {
        let (pool, actor, input) = try_response!(COMMAND.prepare(self, request, org_id, body));
        match execute_secrets(pool, org_id, &actor.actor().id, &input).await {
            Ok((status, body)) => response(status, body),
            Err(SecretsError::Http(status, message)) => {
                let status =
                    StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
                secrets_error(status, &message)
            }
            Err(SecretsError::Database(error)) if database_unavailable(&error) => {
                tracing::warn!("native Secrets database unavailable");
                COMMAND.unavailable()
            }
            Err(SecretsError::Database(_error)) => {
                tracing::warn!("native Secrets database operation failed");
                secrets_error(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error")
            }
        }
    }
}
