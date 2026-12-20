use super::*;
use crate::member_directory_auth::MemberDirectoryNativeAuth;
use crate::signed_read::internal_error;
use futures_util::StreamExt;
use serde_json::{Value, json};
use sqlx::{PgPool, Postgres, Transaction};

const MAX_BODY_BYTES: usize = 10 * 1024 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum BodyReadError {
    Invalid,
    TooLarge,
}

impl BodyReadError {
    fn status(self) -> StatusCode {
        match self {
            Self::Invalid => StatusCode::BAD_REQUEST,
            Self::TooLarge => StatusCode::PAYLOAD_TOO_LARGE,
        }
    }

    fn message(self, too_large: &str) -> &str {
        match self {
            Self::Invalid => "Invalid request body",
            Self::TooLarge => too_large,
        }
    }
}

pub(crate) async fn collect_body(
    payload: &mut web::Payload,
    limit: usize,
) -> Result<Vec<u8>, BodyReadError> {
    let mut body = Vec::new();
    while let Some(chunk) = payload.next().await {
        let chunk = chunk.map_err(|_| BodyReadError::Invalid)?;
        if body.len().saturating_add(chunk.len()) > limit {
            return Err(BodyReadError::TooLarge);
        }
        body.extend_from_slice(&chunk);
    }
    Ok(body)
}

fn limit(state: &IngressState) -> usize {
    state
        .foundation
        .config
        .max_request_bytes
        .min(MAX_BODY_BYTES)
}

#[expect(
    clippy::result_large_err,
    reason = "Pass the Actix response straight to the handler"
)]
pub(super) async fn load_body(
    state: &IngressState,
    payload: &mut web::Payload,
) -> Result<Vec<u8>, HttpResponse> {
    load_api_body(payload, limit(state), "Request body is too large").await
}

// Preserve the shorter 413 message used by these legacy write endpoints.
#[expect(
    clippy::result_large_err,
    reason = "Pass the Actix response straight to the handler"
)]
pub(super) async fn load_write_body(
    state: &IngressState,
    payload: &mut web::Payload,
) -> Result<Vec<u8>, HttpResponse> {
    load_api_body(payload, limit(state), "Request body too large").await
}

#[expect(
    clippy::result_large_err,
    reason = "Pass the Actix response straight to the handler"
)]
pub(super) async fn load_api_body(
    payload: &mut web::Payload,
    max_bytes: usize,
    too_large: &str,
) -> Result<Vec<u8>, HttpResponse> {
    collect_body(payload, max_bytes).await.map_err(|error| {
        HttpResponse::build(error.status()).json(json!({"error":error.message(too_large)}))
    })
}

#[expect(
    clippy::result_large_err,
    reason = "Pass the Actix response straight to the handler"
)]
pub(super) async fn load_organization_body(
    state: &IngressState,
    request: &HttpRequest,
    payload: &mut web::Payload,
) -> Result<Vec<u8>, HttpResponse> {
    collect_body(payload, limit(state)).await.map_err(|error| {
        json_response(
            request,
            error.status(),
            json!({"error":error.message("Request body is too large")}),
        )
    })
}

#[expect(
    clippy::result_large_err,
    reason = "Pass the Actix response straight to the handler"
)]
pub(super) async fn load_foundation_body(
    state: &IngressState,
    payload: &mut web::Payload,
    invalid: &'static str,
) -> Result<Vec<u8>, HttpResponse> {
    collect_body(payload, state.foundation.config.max_request_bytes)
        .await
        .map_err(|error| {
            let reason = match error {
                BodyReadError::Invalid => invalid,
                BodyReadError::TooLarge => "request_body_too_large",
            };
            state.foundation.json_error(error.status(), reason)
        })
}

#[expect(
    clippy::result_large_err,
    reason = "Pass the Actix response straight to the handler"
)]
pub(super) async fn load_auth_body(payload: &mut web::Payload) -> Result<Vec<u8>, HttpResponse> {
    collect_body(payload, MAX_BODY_BYTES)
        .await
        .map_err(|error| {
            let (message, code) = match error {
                BodyReadError::Invalid => ("Invalid JSON in request body", "BAD_REQUEST"),
                BodyReadError::TooLarge => ("Payload too large", "PAYLOAD_TOO_LARGE"),
            };
            HttpResponse::build(error.status()).json(json!({ "message": message, "code": code }))
        })
}

pub(super) fn body_or_host_rejection(
    state: &IngressState,
    request: &HttpRequest,
    body: &[u8],
) -> Option<HttpResponse> {
    malformed_public_json_response(request, body).or_else(|| private_host_rejection(state, request))
}

#[allow(clippy::result_large_err)]
pub(super) async fn authorize_in_snapshot(
    auth: &dyn rudder_d1_persistence::agent_core::NativeAgentAuthorizer,
    tx: &mut PgConnection,
    org: &str,
    identity: &NativeIngressIdentity,
) -> Result<(), HttpResponse> {
    match auth.revalidate(tx, org).await {
        Ok(MemberDirectoryNativeAccess::Authorized) => Ok(()),
        Ok(MemberDirectoryNativeAccess::Unauthorized) => Err(unauthorized()),
        Ok(MemberDirectoryNativeAccess::Forbidden) => {
            Err(project_reads::forbidden_response(identity))
        }
        Err(_) => Err(internal_error()),
    }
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
        read_snapshot(self.pool).await.map_err(|_| internal_error())
    }

    #[allow(clippy::result_large_err)]
    pub(super) async fn authorize(
        &self,
        auth: MemberDirectoryNativeAuth<'_>,
        mut tx: Transaction<'_, Postgres>,
        org: &str,
    ) -> Result<(), HttpResponse> {
        authorize_in_snapshot(&auth, &mut tx, org, &self.identity).await?;
        tx.commit().await.map_err(|_| internal_error())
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
    let (permit, pool, identity) = admitted_read_identity(state, request, |status, code| {
        state.foundation.json_error(status, code)
    })
    .await?;
    let (actor, session_id) = identity.actor_and_session().ok_or_else(unauthorized)?;
    Ok(ReadIdentity {
        pool,
        identity,
        actor,
        session_id,
        state,
        _permit: permit,
    })
}

// Preserve the shared admission/identity order, with each surface selecting
// the existing HTTP error body and headers (including organization HEAD).
#[allow(clippy::result_large_err)]
pub(super) async fn admitted_read_identity<'a>(
    state: &'a IngressState,
    request: &HttpRequest,
    error: impl Fn(StatusCode, &'static str) -> HttpResponse,
) -> Result<(RequestPermit, &'a PgPool, NativeIngressIdentity), HttpResponse> {
    state
        .config
        .forwarding_policy
        .identity(request)
        .map_err(|_| error(StatusCode::BAD_REQUEST, "invalid_forwarding_identity"))?;
    let permit =
        state
            .foundation
            .admission
            .acquire()
            .await
            .map_err(|AdmissionError::QueueFull| {
                error(StatusCode::SERVICE_UNAVAILABLE, "request_queue_full")
            })?;
    if state.config.identity_auth.is_none() {
        return Err(error(
            StatusCode::SERVICE_UNAVAILABLE,
            "native_identity_unavailable",
        ));
    }
    let DatabaseState::Configured(pool) = &state.foundation.database else {
        return Err(error(StatusCode::SERVICE_UNAVAILABLE, "database_disabled"));
    };
    let identity = resolve_public_http_identity(state, request)
        .await
        .map_err(|(status, code)| error(status, code))?;
    if let Some(response) = agent_run_context_mismatch_response(request, &identity) {
        return Err(response);
    }
    Ok((permit, pool, identity))
}

// Express retains duplicate raw query values in arrival order.
pub(super) type QueryValues = std::collections::HashMap<String, Vec<String>>;

pub(super) fn query_values(raw: &str) -> QueryValues {
    let mut result = QueryValues::new();
    for (key, value) in url::form_urlencoded::parse(raw.as_bytes()) {
        result
            .entry(key.into_owned())
            .or_default()
            .push(value.into_owned());
    }
    result
}

#[allow(clippy::result_large_err)]
pub(super) fn decode_path_parameter(raw: &str, message: &str) -> Result<String, HttpResponse> {
    percent_encoding::percent_decode_str(raw)
        .decode_utf8()
        .map(|value| value.into_owned())
        .map_err(|_| super::api_error(StatusCode::BAD_REQUEST, message))
}

// Express's simple query parser preserves each repeated value in order.
// Coerce each scalar before combining duplicates, including mixed-type arrays.
pub(super) fn query_object(query: &str, decode: impl Fn(&str, String) -> Value) -> Value {
    let mut object = serde_json::Map::new();
    for (key, value) in url::form_urlencoded::parse(query.as_bytes()) {
        let value = decode(&key, value.into_owned());
        match object.entry(key.into_owned()) {
            serde_json::map::Entry::Vacant(entry) => {
                entry.insert(value);
            }
            serde_json::map::Entry::Occupied(mut entry) => {
                let current = entry.get_mut();
                if let Value::Array(values) = current {
                    values.push(value);
                } else {
                    *current = Value::Array(vec![current.take(), value]);
                }
            }
        }
    }
    Value::Object(object)
}

pub(super) fn query(request: &HttpRequest) -> std::collections::HashMap<String, Value> {
    query_values(request.query_string())
        .into_iter()
        .map(|(key, values)| {
            let value = if values.len() == 1 {
                json!(values[0])
            } else {
                json!(values)
            };
            (key, value)
        })
        .collect()
}

use super::unauthorized;
