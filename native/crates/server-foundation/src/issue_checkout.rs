//! Signed internal transport for Issue checkout mutations.

use crate::AppState;
use crate::signed_command::{ActorScope, SignedCommand, error as issue_error};
use actix_web::{HttpRequest, HttpResponse, http::StatusCode};
use rudder_d1_persistence::issue_checkout::{IssueCheckoutError, IssueCheckoutRequest, execute};
use serde_json::json;

pub const ISSUE_CHECKOUT_ACTION: &str = "issue.checkout";

const COMMAND: SignedCommand<IssueCheckoutRequest> = SignedCommand {
    action: ISSUE_CHECKOUT_ACTION,
    scope: ActorScope::BoardOrAgent,
    unavailable: "Rust Issue checkout is unavailable",
    invalid: (
        StatusCode::UNPROCESSABLE_ENTITY,
        "Invalid issue checkout request",
    ),
    validate: |input, org| input.org_id == org,
};

impl AppState {
    pub(super) async fn issue_checkout(
        &self,
        request: &HttpRequest,
        org: &str,
        body: &[u8],
    ) -> HttpResponse {
        let (pool, actor, input) = try_response!(COMMAND.prepare(self, request, org, body));
        match execute(pool, &actor, &input).await {
            Ok((status, body)) => HttpResponse::build(
                StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
            )
            .content_type("application/json; charset=utf-8")
            .body(body),
            Err(IssueCheckoutError::Http(status, message, details)) => {
                let mut value = json!({"error": message});
                if let Some(details) = details {
                    value["details"] = details;
                }
                HttpResponse::build(
                    StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
                )
                .content_type("application/json; charset=utf-8")
                .json(value)
            }
            Err(IssueCheckoutError::Database(error)) => {
                tracing::warn!(error = %error, "native Issue checkout failed");
                issue_error(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error")
            }
            Err(IssueCheckoutError::Json(error)) => {
                tracing::warn!(error = %error, "native Issue checkout response failed");
                issue_error(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error")
            }
        }
    }
}
