//! Label mutations through public ingress and the signed legacy transport.
use super::*;
use crate::native_session_auth::NativeIngressIdentity;
use futures_util::StreamExt;
use rudder_d1_persistence::label_writes::{self as domain, Operation};
use serde_json::{Value, json};

pub(crate) const PRIVATE_PATH: &str = "/internal/label-writes";
const PRIVATE_SCOPE: &str = "label-writes";
const PRIVATE_ACTION: &str = "label.write";
// Express allows 10 MiB of public JSON, which may expand on serialization.
pub(crate) const PRIVATE_BODY_LIMIT: usize = 80 * 1024 * 1024;
const UNAVAILABLE: &str = "Rust labels are unavailable";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PrivateWrite {
    operation: Operation,
    reference: String,
    #[serde(default, deserialize_with = "present_body")]
    body: Option<Value>,
    credential: Credential,
    run_id: Option<String>,
}

fn present_body<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<Value>, D::Error> {
    Value::deserialize(deserializer).map(Some)
}

#[derive(Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Credential {
    BearerKey {
        token_hash: String,
    },
    Session,
    LocalImplicit,
    AgentJwt {
        org_id: String,
        adapter_type: String,
        expires_at: f64,
    },
}

pub(crate) async fn private_write(
    state: web::Data<AppState>,
    request: HttpRequest,
    body: web::Bytes,
) -> HttpResponse {
    let envelope =
        match state.verify_actor_envelope(&request, PRIVATE_SCOPE, PRIVATE_ACTION, None, &body) {
            Ok(envelope) => envelope,
            Err(ActorEnvelopeVerificationError::Invalid) => return response(401, "Unauthorized"),
            Err(ActorEnvelopeVerificationError::Unconfigured) => return response(503, UNAVAILABLE),
        };
    let Ok(input) = serde_json::from_slice::<PrivateWrite>(&body) else {
        return response(400, "Invalid Label write request");
    };
    if let Err(error) = domain::validate_public(input.body.as_ref(), input.operation) {
        return domain_error(error);
    }

    let actor = envelope.actor();
    let session_id = envelope.session_id();
    let jwt_identity;
    let authorizer = match &input.credential {
        Credential::BearerKey { token_hash }
            if token_hash.len() == 64
                && token_hash.bytes().all(|byte| byte.is_ascii_hexdigit()) =>
        {
            MemberDirectoryNativeAuth::Bearer {
                actor,
                session_id,
                token_hash,
            }
        }
        Credential::Session if actor.kind == "user" => MemberDirectoryNativeAuth::SignedSession {
            user_id: &actor.id,
            session_id,
        },
        Credential::LocalImplicit
            if actor.kind == "user"
                && actor.id == "local-board"
                && session_id == "local-implicit" =>
        {
            MemberDirectoryNativeAuth::LocalImplicit
        }
        Credential::AgentJwt {
            org_id,
            adapter_type,
            expires_at,
        } if actor.kind == "agent" && session_id == format!("agent-jwt:{}", actor.id) => {
            let Some(run_id) = input.run_id.as_ref() else {
                return response(401, "Unauthorized");
            };
            jwt_identity = NativeAgentJwtIdentity {
                agent_id: actor.id.clone(),
                org_id: org_id.clone(),
                adapter_type: adapter_type.clone(),
                run_id: run_id.clone(),
                expires_at: *expires_at,
                token_id: None,
            };
            MemberDirectoryNativeAuth::AgentJwt {
                identity: &jwt_identity,
            }
        }
        _ => return response(401, "Unauthorized"),
    };

    execute(
        &state,
        input.operation,
        &input.reference,
        input.body.as_ref(),
        actor,
        input.run_id,
        &authorizer,
    )
    .await
}

struct Endpoint {
    operation: Operation,
    reference: String,
}
fn endpoint(path: &str, method: &Method) -> Option<Endpoint> {
    let path = path.strip_prefix('/')?;
    let parts: Vec<_> = path.strip_suffix('/').unwrap_or(path).split('/').collect();
    if parts.iter().any(|s| s.is_empty()) || !parts.first()?.eq_ignore_ascii_case("api") {
        return None;
    }
    match parts.as_slice() {
        [_, orgs, id, labels]
            if orgs.eq_ignore_ascii_case("orgs")
                && labels.eq_ignore_ascii_case("labels")
                && *method == Method::POST =>
        {
            Some(Endpoint {
                operation: Operation::Create,
                reference: (*id).into(),
            })
        }
        [_, labels, id] if labels.eq_ignore_ascii_case("labels") => match *method {
            Method::PATCH => Some(Endpoint {
                operation: Operation::Update,
                reference: (*id).into(),
            }),
            Method::DELETE => Some(Endpoint {
                operation: Operation::Delete,
                reference: (*id).into(),
            }),
            _ => None,
        },
        _ => None,
    }
}
pub(super) fn is_reserved_path(path: &str, method: &Method) -> bool {
    endpoint(path, method).is_some()
}
pub(super) async fn handle(
    state: web::Data<IngressState>,
    request: HttpRequest,
    mut payload: web::Payload,
) -> HttpResponse {
    let Some(endpoint) = endpoint(request.uri().path(), request.method()) else {
        return response(404, "Label route not found");
    };
    let mut bytes = Vec::new();
    while let Some(chunk) = payload.next().await {
        let Ok(chunk) = chunk else {
            return response(400, "Invalid request body");
        };
        if bytes.len().saturating_add(chunk.len())
            > state
                .foundation
                .config
                .max_request_bytes
                .min(10 * 1024 * 1024)
        {
            return response(413, "Request body too large");
        }
        bytes.extend_from_slice(&chunk);
    }
    if let Some(response) = malformed_public_json_response(&request, &bytes) {
        return response;
    }
    if let Some(response) = private_host_rejection(&state, &request) {
        return response;
    }
    let input = if !bytes.is_empty()
        && request
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|v| {
                v.split(';')
                    .next()
                    .unwrap_or_default()
                    .trim()
                    .eq_ignore_ascii_case("application/json")
            }) {
        match serde_json::from_slice::<Value>(&bytes) {
            Ok(value) => Some(value),
            Err(_) => return response(400, "Invalid request body"),
        }
    } else {
        None
    };
    // Legacy Zod validation runs before the label lookup and org decision.
    if let Err(error) = domain::validate_public(input.as_ref(), endpoint.operation) {
        return domain_error(error);
    }
    if state.config.forwarding_policy.identity(&request).is_err() {
        return state
            .foundation
            .json_error(StatusCode::BAD_REQUEST, "invalid_forwarding_identity");
    }
    if state.config.identity_auth.is_none() {
        return response(503, UNAVAILABLE);
    }
    let identity = match resolve_public_http_identity(&state, &request).await {
        Ok(identity) => identity,
        Err((status, code)) => return state.foundation.json_error(status, code),
    };
    if let Some(response) = agent_run_context_mismatch_response(&request, &identity) {
        return response;
    }
    let Some((actor, session_id)) = agent_core::actor_and_session(&identity) else {
        return response(401, "Unauthorized");
    };
    if matches!(&identity, NativeIngressIdentity::Session(_))
        && !crate::local_account_ingress::has_trusted_board_origin(&request)
    {
        return response(403, crate::local_account_ingress::BOARD_ORIGIN_ERROR);
    }
    let Some(authorizer) = agent_core::native_authorizer(&identity, &actor, &session_id, &state)
    else {
        return response(401, "Unauthorized");
    };
    let reference = match percent_encoding::percent_decode_str(&endpoint.reference).decode_utf8() {
        Ok(value) => value.into_owned(),
        Err(_) => return response(400, "Invalid path parameter"),
    };
    let _permit = match state.foundation.admission.acquire().await {
        Ok(permit) => permit,
        Err(_) => {
            return state
                .foundation
                .json_error(StatusCode::SERVICE_UNAVAILABLE, "request_queue_full");
        }
    };
    let run_id = match &identity {
        NativeIngressIdentity::AgentJwt(identity) => Some(identity.run_id.clone()),
        NativeIngressIdentity::AgentKey { .. } => agent_run_id_header(&request),
        _ => None,
    };
    execute(
        &state.foundation,
        endpoint.operation,
        &reference,
        input.as_ref(),
        &actor,
        run_id,
        &authorizer,
    )
    .await
}

async fn execute(
    state: &AppState,
    operation: Operation,
    reference: &str,
    body: Option<&Value>,
    actor: &ActorIdentity,
    run_id: Option<String>,
    authorizer: &MemberDirectoryNativeAuth<'_>,
) -> HttpResponse {
    let DatabaseState::Configured(pool) = &state.database else {
        return response(503, UNAVAILABLE);
    };
    let org = if operation == Operation::Create {
        reference.to_owned()
    } else {
        match domain::organization_for_label(pool, reference).await {
            Ok(Some(org)) => org,
            Ok(None) => return response(404, "Label not found"),
            Err(error) => return domain_error(error),
        }
    };
    let audit = domain::Audit {
        actor_type: if actor.kind == "agent" {
            "agent"
        } else {
            "user"
        },
        actor_id: actor.id.clone(),
        run_id,
    };
    let write = domain::Write {
        org_id: &org,
        label_id: (operation != Operation::Create).then_some(reference),
        operation,
        body,
        audit: &audit,
        authorizer,
    };
    match domain::execute(pool, write).await {
        Ok((status, value)) => HttpResponse::build(
            StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
        )
        .json(value),
        Err(error) => domain_error(error),
    }
}
fn response(status: u16, message: &str) -> HttpResponse {
    HttpResponse::build(StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR))
        .json(json!({"error":message}))
}
fn domain_error(error: domain::Error) -> HttpResponse {
    match error {
        domain::Error::Http(status, message) => response(status, &message),
        domain::Error::Validation(issues) => {
            HttpResponse::BadRequest().json(json!({"error":"Validation error","details":issues}))
        }
        domain::Error::Database(_) | domain::Error::Json(_) => {
            response(500, "Internal server error")
        }
    }
}

#[cfg(test)]
mod http_tests;

#[cfg(test)]
mod tests {
    use super::*;

    #[actix_web::test]
    async fn private_writes_authenticate_the_command_before_validation_or_execution() {
        let key = SigningKey::new(b"synthetic-label-write-test-signing-key").unwrap();
        let state = web::Data::new(
            AppState::new(ServerConfig {
                actor_envelope_key: Some(key.clone()),
                ..ServerConfig::default()
            })
            .unwrap(),
        );
        let signed = |body: &[u8], nonce: &str| {
            let now = unix_time_seconds();
            let envelope = ActorEnvelope::new(
                ActorIdentity::new("user", "local-board").unwrap(),
                PRIVATE_SCOPE,
                "local-implicit",
                1,
                ACTOR_ENVELOPE_AUDIENCE,
                "POST",
                PRIVATE_PATH,
                PRIVATE_ACTION,
                body,
                "label-test-request",
                nonce,
                now,
                now + 60,
            )
            .unwrap()
            .sign_with_key(&key)
            .unwrap();
            actix_web::test::TestRequest::post()
                .uri(PRIVATE_PATH)
                .insert_header((
                    ACTOR_ENVELOPE_HEADER,
                    serde_json::to_string(&envelope).unwrap(),
                ))
                .insert_header((ACTOR_ENVELOPE_REQUEST_ID_HEADER, "label-test-request"))
                .to_http_request()
        };
        let invalid = web::Bytes::from_static(
            br#"{"operation":"create","reference":"o","body":null,"credential":{"kind":"localImplicit"}}"#,
        );
        let valid = web::Bytes::from_static(
            br##"{"operation":"create","reference":"o","body":{"name":"Roadmap","color":"#ABCDEF"},"credential":{"kind":"localImplicit"}}"##,
        );
        assert_eq!(
            private_write(state.clone(), signed(&valid, "tampered"), invalid.clone())
                .await
                .status(),
            StatusCode::UNAUTHORIZED
        );
        let result =
            private_write(state.clone(), signed(&invalid, "invalid"), invalid.clone()).await;
        assert_eq!(result.status(), StatusCode::BAD_REQUEST);
        let body = actix_web::body::to_bytes(result.into_body()).await.unwrap();
        let body: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(body["error"], "Validation error");
        assert_eq!(body["details"][0]["received"], "null");
        for status in [StatusCode::SERVICE_UNAVAILABLE, StatusCode::UNAUTHORIZED] {
            assert_eq!(
                private_write(state.clone(), signed(&valid, "replayed"), valid.clone())
                    .await
                    .status(),
                status
            );
        }
    }

    #[test]
    fn reserves_three_writes_and_keeps_other_issue_and_read_routes_separate() {
        for (path, method) in [
            ("/api/orgs/o/labels", Method::POST),
            ("/API/LABELS/l/", Method::PATCH),
            ("/api/labels/l", Method::DELETE),
        ] {
            assert!(is_reserved_path(path, &method));
        }
        for (path, method) in [
            ("/api/orgs/o/labels", Method::GET),
            ("/api/labels/l", Method::GET),
            ("/api/issues/i/labels", Method::POST),
            ("/api/labels/l/extra", Method::DELETE),
        ] {
            assert!(!is_reserved_path(path, &method));
        }
        assert!(
            is_reserved_path("/api/labels/%ff", &Method::PATCH),
            "invalid native inputs never escape to a Node handler"
        );
    }
}
