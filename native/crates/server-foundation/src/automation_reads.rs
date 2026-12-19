//! Existing signed-envelope transport for the admitted Automation GET reads.
use crate::{
    AppState,
    signed_read::{SignedRead, internal_error, json_body},
};
use actix_web::{HttpRequest, HttpResponse, web};
use rudder_d1_persistence::{
    StoreError,
    automation_reads::{AutomationReadError, AutomationReadInput, read_automations},
};
pub const AUTOMATION_READ_ACTION: &str = "automation.read";
const READ: SignedRead<AutomationReadInput> = SignedRead {
    action: AUTOMATION_READ_ACTION,
    label: "Automation",
    invalid_code: "automation_read_invalid",
    validate: AutomationReadInput::validate,
};

pub(super) async fn automation_reads(
    state: web::Data<AppState>,
    request: HttpRequest,
    body: web::Bytes,
    org: web::Path<String>,
) -> HttpResponse {
    let (pool, actor, input) = match READ.prepare(&state, &request, org.as_str(), &body) {
        Ok(value) => value,
        Err(response) => return response,
    };
    match read_automations(
        pool,
        org.as_str(),
        crate::run_visibility::owner(&actor),
        &input,
    )
    .await
    {
        Ok(body) => json_body(body),
        Err(AutomationReadError::Store(StoreError::NotFound)) => {
            HttpResponse::NotFound().json(serde_json::json!({"error":"Automation not found"}))
        }
        Err(AutomationReadError::Store(StoreError::InvalidInput)) => READ.invalid(),
        Err(_) => internal_error(),
    }
}
