use super::*;
use crate::member_directory_auth::MemberDirectoryNativeAuth;
use futures_util::StreamExt;
use serde_json::json;
use sqlx::PgPool;

#[allow(clippy::result_large_err)]
pub(super) async fn load_body(
    state: &IngressState,
    payload: &mut web::Payload,
) -> Result<Vec<u8>, HttpResponse> {
    collect_body(state, payload, "Request body is too large").await
}

// Preserve the shorter 413 message used by these legacy write endpoints.
// Other operations (including Issue writes) use load_body above.
#[allow(clippy::result_large_err)]
pub(super) async fn load_write_body(
    state: &IngressState,
    payload: &mut web::Payload,
) -> Result<Vec<u8>, HttpResponse> {
    collect_body(state, payload, "Request body too large").await
}

#[allow(clippy::result_large_err)]
async fn collect_body(
    state: &IngressState,
    payload: &mut web::Payload,
    too_large: &'static str,
) -> Result<Vec<u8>, HttpResponse> {
    let max_bytes = state
        .foundation
        .config
        .max_request_bytes
        .min(10 * 1024 * 1024);
    let mut body = Vec::new();
    while let Some(chunk) = payload.next().await {
        let chunk = chunk.map_err(|_| {
            HttpResponse::BadRequest().json(json!({"error":"Invalid request body"}))
        })?;
        if body.len().saturating_add(chunk.len()) > max_bytes {
            return Err(HttpResponse::PayloadTooLarge().json(json!({"error":too_large})));
        }
        body.extend_from_slice(&chunk);
    }
    Ok(body)
}

pub(super) fn body_or_host_rejection(
    state: &IngressState,
    request: &HttpRequest,
    body: &[u8],
) -> Option<HttpResponse> {
    malformed_public_json_response(request, body).or_else(|| private_host_rejection(state, request))
}

pub(super) struct ReadIdentity<'a> {
    pub(super) pool: &'a PgPool,
    pub(super) identity: NativeIngressIdentity,
    pub(super) actor: ActorIdentity,
    session_id: String,
    state: &'a IngressState,
    // Hold admission through the caller's query and response construction.
    _permit: RequestPermit,
}

impl ReadIdentity<'_> {
    #[allow(clippy::result_large_err)]
    pub(super) fn authorizer(&self) -> Result<MemberDirectoryNativeAuth<'_>, HttpResponse> {
        agent_core::native_authorizer(&self.identity, &self.actor, &self.session_id, self.state)
            .ok_or_else(unauthorized)
    }
}

#[allow(clippy::result_large_err)]
pub(super) async fn resolve_identity<'a>(
    state: &'a IngressState,
    request: &HttpRequest,
) -> Result<ReadIdentity<'a>, HttpResponse> {
    let foundation = &state.foundation;
    if state.config.forwarding_policy.identity(request).is_err() {
        return Err(foundation.json_error(StatusCode::BAD_REQUEST, "invalid_forwarding_identity"));
    }
    let permit = foundation
        .admission
        .acquire()
        .await
        .map_err(|error| match error {
            AdmissionError::QueueFull => {
                foundation.json_error(StatusCode::SERVICE_UNAVAILABLE, "request_queue_full")
            }
        })?;
    if state.config.identity_auth.is_none() {
        return Err(foundation.json_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "native_identity_unavailable",
        ));
    }
    let DatabaseState::Configured(pool) = &foundation.database else {
        return Err(foundation.json_error(StatusCode::SERVICE_UNAVAILABLE, "database_disabled"));
    };
    let identity = resolve_public_http_identity(state, request)
        .await
        .map_err(|(status, reason)| foundation.json_error(status, reason))?;
    if let Some(response) = agent_run_context_mismatch_response(request, &identity) {
        return Err(response);
    }
    let (actor, session_id) = agent_core::actor_and_session(&identity).ok_or_else(unauthorized)?;
    Ok(ReadIdentity {
        pool,
        identity,
        actor,
        session_id,
        state,
        _permit: permit,
    })
}

fn unauthorized() -> HttpResponse {
    HttpResponse::Unauthorized().json(json!({"error":"Unauthorized"}))
}
