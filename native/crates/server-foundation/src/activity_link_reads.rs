//! Existing signed-envelope transport for the admitted ActivityLink GET reads.
use crate::{
    AppState,
    signed_read::{SignedRead, internal_error, json_body},
};
use actix_web::{HttpRequest, HttpResponse, web};
use rudder_d1_persistence::{
    StoreError,
    activity_link_reads::{
        ActivityLinkReadError, ActivityLinkReadInput, ActivityLinkReadOperation,
        read_activity_links,
    },
};
pub const ACTIVITY_LINK_READ_ACTION: &str = "activity_link.read";
const READ: SignedRead<ActivityLinkReadInput> = SignedRead {
    action: ACTIVITY_LINK_READ_ACTION,
    label: "ActivityLink",
    invalid_code: "activity_link_read_invalid",
    validate: ActivityLinkReadInput::validate,
};

pub(super) async fn activity_link_reads(
    state: web::Data<AppState>,
    request: HttpRequest,
    body: web::Bytes,
    org: web::Path<String>,
) -> HttpResponse {
    let (pool, actor, input) = match READ.prepare(&state, &request, org.as_str(), &body) {
        Ok(value) => value,
        Err(response) => return response,
    };
    match read_activity_links(
        pool,
        org.as_str(),
        crate::run_visibility::owner(&actor),
        &input,
    )
    .await
    {
        Ok(body) => json_body(body),
        Err(ActivityLinkReadError::Store(StoreError::NotFound)) => {
            let message = match input.operation {
                ActivityLinkReadOperation::IssueRuns => "Issue not found",
                ActivityLinkReadOperation::RunIssues
                    if input.run_alias.as_deref() == Some("heartbeat") =>
                {
                    "Heartbeat run not found"
                }
                _ => "Agent run not found",
            };
            HttpResponse::NotFound().json(serde_json::json!({"error":message}))
        }
        Err(ActivityLinkReadError::Store(StoreError::InvalidInput)) => READ.invalid(),
        Err(ActivityLinkReadError::BadRequest(message)) => {
            HttpResponse::BadRequest().json(serde_json::json!({"error":message}))
        }
        Err(_) => internal_error(),
    }
}
