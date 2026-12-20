use super::*;
use crate::browser_liveness::{Actor, decide};

pub(super) async fn handle(
    state: web::Data<IngressState>,
    request: HttpRequest,
    payload: web::Payload,
) -> HttpResponse {
    if let Some(response) = private_host_rejection(&state, &request) {
        return response;
    }
    try_response!(state.check_forwarding(&request));
    let identity = try_response!(activity_create::identity_before_upload(&state, &request).await);
    try_response!(activity_create::upload_body(&state, &request, payload).await);
    if let Some(response) = agent_core::agent_cli_context_mismatch_response(&request, &identity) {
        return response;
    }
    try_response!(activity_create::require_session_and_origin(
        &request, &identity
    ));
    let actor = match identity {
        NativeIngressIdentity::AgentJwt(jwt) => Actor::Jwt(jwt),
        NativeIngressIdentity::AgentKey { .. } => Actor::AgentKey,
        _ => Actor::Other,
    };
    let _permit = try_response!(state.foundation.admit().await);
    decide(&state.foundation, &state.config.deployment_mode, actor).await
}
