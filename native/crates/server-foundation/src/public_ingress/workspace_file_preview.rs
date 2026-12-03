use super::{
    IngressState, agent_core, agent_run_context_mismatch_response, private_host_rejection,
    resolve_public_http_identity,
};
use crate::{
    ActorEnvelopeVerificationError, AppState, DatabaseState,
    member_directory_auth::MemberDirectoryNativeAuth, native_agent_jwt::NativeAgentJwtIdentity,
    workspace_file_preview_content as content,
};
use actix_web::{
    HttpRequest, HttpResponse,
    http::{Method, StatusCode, header},
    web,
};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use rudder_d1_persistence::agent_core::{NativeAgentAccess, NativeAgentAuthorizer};
use serde::Deserialize;
use serde_json::json;
use std::{borrow::Cow, path::PathBuf};

const ACTION: &str = "organization.workspace.file_preview";
const PREVIEW_HEADER: &str = "x-rudder-workspace-preview";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PrivatePreview {
    path: String,
    range: Option<String>,
    credential: Credential,
    run_id: Option<String>,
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
    AgentJwt {
        org_id: String,
        adapter_type: String,
        expires_at: f64,
    },
    LocalImplicit,
}

pub(super) fn organization_path<'a>(path: &'a str, method: &Method) -> Option<&'a str> {
    if *method != Method::GET && *method != Method::HEAD {
        return None;
    }
    let path = path.strip_prefix('/')?;
    let mut parts = path.strip_suffix('/').unwrap_or(path).split('/');
    if !parts.next()?.eq_ignore_ascii_case("api") || !parts.next()?.eq_ignore_ascii_case("orgs") {
        return None;
    }
    let organization = parts.next()?;
    if organization.is_empty()
        || !parts.next()?.eq_ignore_ascii_case("workspace")
        || !parts.next()?.eq_ignore_ascii_case("file")
        || !parts.next()?.eq_ignore_ascii_case("content")
        || parts.next().is_some()
    {
        return None;
    }
    Some(organization)
}

pub(super) async fn public(
    state: web::Data<IngressState>,
    request: &HttpRequest,
    org: &str,
) -> HttpResponse {
    if let Some(response) = private_host_rejection(&state, request) {
        return response;
    }
    if state.config.forwarding_policy.identity(request).is_err() {
        return state
            .foundation
            .json_error(StatusCode::BAD_REQUEST, "invalid_forwarding_identity");
    }
    let identity = match resolve_public_http_identity(&state, request).await {
        Ok(identity) => identity,
        Err((status, reason)) => return state.foundation.json_error(status, reason),
    };
    if let Some(response) = agent_run_context_mismatch_response(request, &identity) {
        return response;
    }
    let Some((actor, session_id)) = agent_core::actor_and_session(&identity) else {
        return unauthorized();
    };
    let Some(authorization) = agent_core::native_authorizer(&identity, &actor, &session_id, &state)
    else {
        return unauthorized();
    };
    let Ok(org) = percent_encoding::percent_decode_str(org).decode_utf8() else {
        return error(StatusCode::BAD_REQUEST, "Invalid path parameter");
    };
    let path = query_path(request.query_string());
    let range = request_range(request);
    read(
        &state.foundation,
        &org,
        actor.kind == "agent",
        &authorization,
        &path,
        range.as_deref(),
        request.method() == Method::HEAD,
    )
    .await
}

pub(crate) async fn private(
    state: web::Data<AppState>,
    request: HttpRequest,
    org: web::Path<String>,
) -> HttpResponse {
    // GET and HEAD carry no HTTP body. The envelope binds the decoded command
    // bytes so that the method, requested path and range cannot be substituted.
    let Some(payload) = request
        .headers()
        .get(PREVIEW_HEADER)
        .and_then(|value| URL_SAFE_NO_PAD.decode(value.as_bytes()).ok())
    else {
        return unauthorized();
    };
    let actor_envelope = match state.verify_actor_envelope(&request, &org, ACTION, None, &payload) {
        Ok(actor) => actor,
        Err(ActorEnvelopeVerificationError::Invalid) => return unauthorized(),
        Err(ActorEnvelopeVerificationError::Unconfigured) => return unavailable(),
    };
    let Ok(command) = serde_json::from_slice::<PrivatePreview>(&payload) else {
        return error(StatusCode::BAD_REQUEST, "Invalid workspace preview request");
    };
    let actor = actor_envelope.actor();
    let session_id = actor_envelope.session_id();
    let jwt_identity;
    let authorization = match &command.credential {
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
        Credential::AgentJwt {
            org_id,
            adapter_type,
            expires_at,
        } if actor.kind == "agent" && session_id == format!("agent-jwt:{}", actor.id) => {
            let Some(run_id) = command.run_id else {
                return unauthorized();
            };
            jwt_identity = NativeAgentJwtIdentity {
                agent_id: actor.id.clone(),
                org_id: org_id.clone(),
                adapter_type: adapter_type.clone(),
                run_id,
                expires_at: *expires_at,
                token_id: None,
            };
            MemberDirectoryNativeAuth::AgentJwt {
                identity: &jwt_identity,
            }
        }
        Credential::LocalImplicit
            if actor.kind == "user"
                && actor.id == "local-board"
                && session_id == "local-implicit" =>
        {
            MemberDirectoryNativeAuth::LocalImplicit
        }
        _ => return unauthorized(),
    };
    read(
        &state,
        &org,
        actor.kind == "agent",
        &authorization,
        &command.path,
        command.range.as_deref(),
        request.method() == Method::HEAD,
    )
    .await
}

async fn read(
    state: &AppState,
    org: &str,
    agent: bool,
    authorization: &dyn NativeAgentAuthorizer,
    path: &str,
    range: Option<&str>,
    head: bool,
) -> HttpResponse {
    let _permit = match state.admission.acquire().await {
        Ok(permit) => permit,
        Err(_) => return state.json_error(StatusCode::SERVICE_UNAVAILABLE, "request_queue_full"),
    };
    let DatabaseState::Configured(pool) = &state.database else {
        return unavailable();
    };
    let mut connection = match pool.acquire().await {
        Ok(connection) => connection,
        Err(_) => return unavailable(),
    };
    match authorization.revalidate(&mut connection, org).await {
        Ok(NativeAgentAccess::Authorized) => {}
        Ok(NativeAgentAccess::Unauthorized) => return unauthorized(),
        Ok(NativeAgentAccess::Forbidden) => {
            let message = if agent {
                "Agent key cannot access another organization"
            } else {
                "User does not have access to this organization"
            };
            return error(StatusCode::FORBIDDEN, message);
        }
        Err(_) => return unavailable(),
    }
    if agent && !content::agent_path_allowed(path) {
        return error(
            StatusCode::FORBIDDEN,
            "Agent Library file access is limited to `library:projects/<project-key>/...` or `library:artifacts/YYYY-MM-DD/<conversation-title>/...`",
        );
    }
    let organization =
        sqlx::query_scalar::<_, String>("SELECT id::text FROM organizations WHERE id=$1::uuid")
            .bind(org)
            .fetch_optional(&mut *connection)
            .await;
    drop(connection);
    let organization = match organization {
        Ok(Some(organization)) => organization,
        Ok(None) => return error(StatusCode::NOT_FOUND, "Organization not found"),
        Err(_) => return error(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error"),
    };
    let root =
        match web::block(move || agent_core::ensure_organization_workspace_root(&organization))
            .await
        {
            Ok(Ok(root)) => PathBuf::from(root),
            _ => return error(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error"),
        };
    content::serve(root, path, range, head).await
}

fn query_path(query: &str) -> Cow<'_, str> {
    // Express's flat query parser counts at most 1,000 raw pairs.
    let mut paths = query
        .split('&')
        .take(1_000)
        .flat_map(|pair| url::form_urlencoded::parse(pair.as_bytes()))
        .filter_map(|(name, value)| (name == "path").then_some(value));
    match (paths.next(), paths.next()) {
        (Some(path), None) => path,
        _ => Cow::Borrowed(""),
    }
}

fn request_range(request: &HttpRequest) -> Option<Cow<'_, str>> {
    let mut ranges = request.headers().get_all(header::RANGE);
    let value = ranges.next()?;
    if ranges.next().is_some() {
        return Some(Cow::Borrowed(","));
    }
    Some(String::from_utf8_lossy(value.as_bytes()))
}

fn unauthorized() -> HttpResponse {
    error(StatusCode::UNAUTHORIZED, "Unauthorized")
}

fn unavailable() -> HttpResponse {
    error(
        StatusCode::SERVICE_UNAVAILABLE,
        "Rust workspace file preview is unavailable",
    )
}

fn error(status: StatusCode, message: &str) -> HttpResponse {
    HttpResponse::build(status).json(json!({"error": message}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_only_the_media_resource_and_single_flat_path() {
        let uri = "/API/Orgs/org-id/Workspace/File/Content/";
        assert_eq!(organization_path(uri, &Method::HEAD), Some("org-id"));
        assert_eq!(organization_path(uri, &Method::POST), None);
        assert_eq!(
            organization_path("/api/orgs/org-id/workspace/file", &Method::GET),
            None
        );
        assert_eq!(
            query_path("path=media%2Ftwo+words.pdf"),
            "media/two words.pdf"
        );
        assert_eq!(query_path("path=one&pa%74h=two"), "");
        assert_eq!(query_path("path%5B%5D=media%2Fa.pdf"), "");
    }
}
