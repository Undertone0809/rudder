use std::time::SystemTime;

use actix_web::{HttpRequest, HttpResponse, http::StatusCode, web};
use rudder_d1_persistence::run_inactivity_warnings::warn_inactive_runs;
use serde::Deserialize;
use uuid::Uuid;

use crate::{ActorEnvelopeVerificationError, AppState, DatabaseState, bounded_json};

pub(super) const PATH: &str = "/internal/run-inactivity-warnings";
pub(super) const SCOPE: &str = "run-inactivity-warnings";
pub(super) const ACTION: &str = "run.inactivity.warn";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WarningSweep {
    after_run_id: Option<String>,
    recovery_cutoff_ms: Option<i64>,
}

pub(super) async fn sweep(
    state: web::Data<AppState>,
    request: HttpRequest,
    body: web::Bytes,
) -> HttpResponse {
    match state.verify_actor_envelope(&request, SCOPE, ACTION, None, &body) {
        Ok(actor) if actor.actor().kind == "anonymous" && actor.session_id() == SCOPE => {}
        Err(ActorEnvelopeVerificationError::Unconfigured) => {
            return state.json_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "actor_envelope_unconfigured",
            );
        }
        _ => return state.json_error(StatusCode::UNAUTHORIZED, "actor_envelope_invalid"),
    }
    let Ok(sweep) = serde_json::from_slice::<WarningSweep>(&body) else {
        return state.json_error(StatusCode::BAD_REQUEST, "invalid_run_inactivity_sweep");
    };
    let Ok(after_run_id) = sweep
        .after_run_id
        .as_deref()
        .map(Uuid::parse_str)
        .transpose()
    else {
        return state.json_error(StatusCode::BAD_REQUEST, "invalid_run_inactivity_sweep");
    };
    let DatabaseState::Configured(pool) = &state.database else {
        return state.json_error(StatusCode::SERVICE_UNAVAILABLE, "database_unavailable");
    };
    let now = SystemTime::now();
    match warn_inactive_runs(pool, after_run_id, sweep.recovery_cutoff_ms, now.into()).await {
        Ok(page) => bounded_json(StatusCode::OK, &page, state.config.max_response_bytes),
        Err(error) => {
            tracing::warn!(%error, "Run inactivity sweep failed");
            state.json_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "run_inactivity_sweep_failed",
            )
        }
    }
}
