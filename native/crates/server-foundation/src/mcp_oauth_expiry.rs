use crate::{ActorEnvelopeVerificationError, AppState, DatabaseState};
use actix_web::{HttpRequest, HttpResponse, web};
use rudder_d1_persistence::mcp_oauth_expiry::expire_sessions;
use sqlx::PgPool;
use std::time::Duration;
use tokio::time::MissedTickBehavior;

pub(super) const ACTION: &str = "mcp_oauth.expire_sessions";
pub(super) const AUTHORITY: &str = "mcp_oauth_session_expiry";
const BATCH_SIZE: i64 = 100;

pub(super) async fn sweep_forever(pool: &PgPool) -> ! {
    let mut ticks = tokio::time::interval(Duration::from_secs(60));
    ticks.set_missed_tick_behavior(MissedTickBehavior::Skip);
    loop {
        ticks.tick().await;
        if let Err(error) = expire_sessions(pool, None, BATCH_SIZE).await {
            tracing::warn!(
                event = "mcp_oauth_expiry_failed",
                db_code = error
                    .as_database_error()
                    .and_then(|error| error.code())
                    .as_deref(),
                "managed MCP OAuth session cleanup failed"
            );
        }
    }
}

pub(super) async fn expire_for_organization(
    state: web::Data<AppState>,
    request: HttpRequest,
    org_id: web::Path<String>,
    body: web::Bytes,
) -> HttpResponse {
    match state.verify_actor_envelope(&request, &org_id, ACTION, None, &body) {
        Ok(actor) if actor.actor().kind == "user" => {}
        Ok(_) => return HttpResponse::Forbidden().finish(),
        Err(ActorEnvelopeVerificationError::Invalid) => {
            return HttpResponse::Unauthorized().finish();
        }
        Err(ActorEnvelopeVerificationError::Unconfigured) => {
            return HttpResponse::ServiceUnavailable().finish();
        }
    }
    if !body.is_empty() || uuid::Uuid::parse_str(&org_id).is_err() {
        return HttpResponse::UnprocessableEntity().finish();
    }
    let DatabaseState::Configured(pool) = &state.database else {
        return HttpResponse::ServiceUnavailable().finish();
    };
    match expire_sessions(pool, Some(&org_id), BATCH_SIZE).await {
        Ok(_) => HttpResponse::NoContent().finish(),
        Err(error) => {
            tracing::warn!(%error, "managed MCP OAuth session cleanup failed");
            HttpResponse::ServiceUnavailable().finish()
        }
    }
}
