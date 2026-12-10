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
    if state.config.forwarding_policy.identity(&request).is_err() {
        return state
            .foundation
            .json_error(StatusCode::BAD_REQUEST, "invalid_forwarding_identity");
    }
    let identity = {
        let Ok(_permit) = state.foundation.admission.acquire().await else {
            return state
                .foundation
                .json_error(StatusCode::SERVICE_UNAVAILABLE, "request_queue_full");
        };
        match resolve_public_http_identity(&state, &request).await {
            Ok(id) => id,
            Err((status, code)) => return state.foundation.json_error(status, code),
        }
    };
    if let Some(response) = agent_run_context_mismatch_response(&request, &identity) {
        return response;
    }
    match tokio::time::timeout(
        Duration::from_secs(120),
        activity_create::parsed_body(&request, payload),
    )
    .await
    {
        Ok(Ok(_)) => {}
        Ok(Err(())) => {
            return crate::activity_create::error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Internal server error",
            );
        }
        Err(_) => {
            return state
                .foundation
                .json_error(StatusCode::GATEWAY_TIMEOUT, "upstream_timeout");
        }
    }
    if let Some(response) = agent_core::agent_cli_context_mismatch_response(&request, &identity) {
        return response;
    }
    if matches!(identity, NativeIngressIdentity::None) {
        return crate::local_account_ingress::session_required();
    }
    if matches!(&identity, NativeIngressIdentity::Session(_))
        && !crate::local_account_ingress::has_trusted_board_origin(&request)
    {
        return crate::activity_create::error(
            StatusCode::FORBIDDEN,
            crate::local_account_ingress::BOARD_ORIGIN_ERROR,
        );
    }
    let actor = match identity {
        NativeIngressIdentity::AgentJwt(jwt) => Actor::Jwt(jwt),
        NativeIngressIdentity::AgentKey { .. } => Actor::AgentKey,
        _ => Actor::Other,
    };
    let Ok(_permit) = state.foundation.admission.acquire().await else {
        return state
            .foundation
            .json_error(StatusCode::SERVICE_UNAVAILABLE, "request_queue_full");
    };
    decide(&state.foundation, &state.config.deployment_mode, actor).await
}
