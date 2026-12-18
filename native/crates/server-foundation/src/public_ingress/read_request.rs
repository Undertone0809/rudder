use super::*;
use crate::member_directory_auth::MemberDirectoryNativeAuth;
use crate::signed_read::internal_error;
use futures_util::StreamExt;
use serde_json::{Value, json};
use sqlx::{PgPool, Postgres, Transaction};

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
    // Authorization-only snapshot. The callers keep resource lookup in its
    // original order, including the projections which resolve before BEGIN.
    #[allow(clippy::result_large_err)]
    pub(super) async fn snapshot(&self) -> Result<Transaction<'static, Postgres>, HttpResponse> {
        let mut tx = self.pool.begin().await.map_err(|_| internal_error())?;
        sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
            .execute(&mut *tx)
            .await
            .map_err(|_| internal_error())?;
        Ok(tx)
    }

    #[allow(clippy::result_large_err)]
    pub(super) async fn authorize(
        &self,
        auth: MemberDirectoryNativeAuth<'_>,
        mut tx: Transaction<'_, Postgres>,
        org: &str,
    ) -> Result<(), HttpResponse> {
        match auth.revalidate(&mut tx, org).await {
            Ok(MemberDirectoryNativeAccess::Authorized) => {
                tx.commit().await.map_err(|_| internal_error())
            }
            Ok(MemberDirectoryNativeAccess::Unauthorized) => Err(unauthorized()),
            Ok(MemberDirectoryNativeAccess::Forbidden) => {
                Err(project_reads::forbidden_response(&self.identity))
            }
            Err(_) => Err(internal_error()),
        }
    }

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
    payload: &mut web::Payload,
) -> Result<ReadIdentity<'a>, HttpResponse> {
    let body = load_body(state, payload).await?;
    if let Some(response) = body_or_host_rejection(state, request, &body) {
        return Err(response);
    }
    if !matches!(*request.method(), Method::GET | Method::HEAD) {
        return Err(HttpResponse::NotFound().json(json!({"error":"Not found"})));
    }
    let foundation = &state.foundation;
    state.check_forwarding(request)?;
    let permit = foundation.admit().await?;
    if state.config.identity_auth.is_none() {
        return Err(foundation.json_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "native_identity_unavailable",
        ));
    }
    let DatabaseState::Configured(pool) = &foundation.database else {
        return Err(foundation.json_error(StatusCode::SERVICE_UNAVAILABLE, "database_disabled"));
    };
    let identity = state.checked_identity(request).await?;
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

pub(super) fn query(request: &HttpRequest) -> std::collections::HashMap<String, Value> {
    let mut query = std::collections::HashMap::new();
    for (key, value) in url::form_urlencoded::parse(request.query_string().as_bytes()) {
        query
            .entry(key.into_owned())
            .and_modify(|old| match old {
                Value::Array(values) => values.push(json!(value)),
                old => *old = json!([old.clone(), value]),
            })
            .or_insert_with(|| json!(value));
    }
    query
}

fn unauthorized() -> HttpResponse {
    HttpResponse::Unauthorized().json(json!({"error":"Unauthorized"}))
}
