use actix_web::{HttpRequest, HttpResponse, web};
use rudder_d1_persistence::managed_mcp_tools::{ListError, list_tools};
use serde::Deserialize;

use crate::{ActorEnvelopeVerificationError, AppState, DatabaseState};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ListRequest {
    binding_id: String,
    run_id: String,
    local_trusted: bool,
}

pub(super) async fn list(
    state: web::Data<AppState>,
    request: HttpRequest,
    body: web::Bytes,
    organization: web::Path<String>,
) -> HttpResponse {
    let verified = match state.verify_actor_envelope(
        &request,
        organization.as_str(),
        "managed_mcp.tools.list",
        None,
        &body,
    ) {
        Ok(actor) => actor,
        Err(ActorEnvelopeVerificationError::Unconfigured) => {
            return HttpResponse::ServiceUnavailable().finish();
        }
        Err(ActorEnvelopeVerificationError::Invalid) => {
            return HttpResponse::Unauthorized().finish();
        }
    };
    let actor = verified.actor();
    if actor.kind != "agent" || verified.session_id() != format!("agent-jwt:{}", actor.id) {
        return HttpResponse::Unauthorized().finish();
    }
    let Ok(input) = serde_json::from_slice::<ListRequest>(&body) else {
        return HttpResponse::BadRequest().finish();
    };
    let DatabaseState::Configured(pool) = &state.database else {
        return HttpResponse::ServiceUnavailable().finish();
    };
    match list_tools(
        pool,
        &organization,
        &actor.id,
        &input.run_id,
        &input.binding_id,
        input.local_trusted,
    )
    .await
    {
        Ok(tools) => HttpResponse::Ok().json(tools),
        Err(ListError::Denied) => HttpResponse::Forbidden().finish(),
        Err(ListError::Database(_)) => HttpResponse::InternalServerError().finish(),
    }
}
