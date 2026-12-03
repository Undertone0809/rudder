use crate::{
    ActorEnvelopeVerificationError, AppState, DatabaseState,
    issue_asset_storage::{AssetObjectReadError, NativeIssueAssetStorage},
    member_directory_auth::MemberDirectoryNativeAuth,
};
use actix_web::{
    HttpRequest, HttpResponse,
    body::SizedStream,
    http::{StatusCode, header},
    web,
};
use rudder_d1_persistence::{
    StoreError, agent_core::NativeAgentAuthorizer, assets, issue_attachments::IssueAttachmentError,
};
use serde::Deserialize;
use serde_json::json;
use sqlx::PgPool;
use tokio_util::io::ReaderStream;
use uuid::Uuid;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AssetContentRequest {
    asset_id: String,
    credential: CredentialProof,
    download: bool,
}

/// Evidence of authentication from the trusted adapter. The signed actor and
/// session identify the credential; access is determined inside the asset query.
#[derive(Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum CredentialProof {
    BearerKey { token_hash: String },
    Session,
    AgentJwt { org_id: String, expires_at: f64 },
    LocalImplicit,
}

pub(super) async fn private_asset_content(
    state: web::Data<AppState>,
    request: HttpRequest,
    body: web::Bytes,
) -> HttpResponse {
    let actor = match state.verify_actor_envelope(
        &request,
        "asset-content",
        "asset_content.read",
        None,
        &body,
    ) {
        Ok(actor) => actor,
        Err(ActorEnvelopeVerificationError::Unconfigured) => {
            return error(503, "Rust asset content is unavailable");
        }
        Err(ActorEnvelopeVerificationError::Invalid) => return error(401, "Unauthorized"),
    };
    let Ok(input) = serde_json::from_slice::<AssetContentRequest>(&body) else {
        return error(400, "Invalid asset content request");
    };
    let identity = actor.actor();
    let session_id = actor.session_id();
    let authorizer = match &input.credential {
        CredentialProof::BearerKey { token_hash }
            if token_hash.len() == 64
                && token_hash.bytes().all(|byte| byte.is_ascii_hexdigit()) =>
        {
            MemberDirectoryNativeAuth::Bearer {
                actor: identity,
                session_id,
                token_hash,
            }
        }
        CredentialProof::Session if identity.kind == "user" => {
            MemberDirectoryNativeAuth::SignedSession {
                user_id: &identity.id,
                session_id,
            }
        }
        CredentialProof::AgentJwt { org_id, expires_at }
            if identity.kind == "agent" && Uuid::parse_str(&identity.id).is_ok() =>
        {
            MemberDirectoryNativeAuth::SignedAgentClaims {
                agent_id: &identity.id,
                org_id,
                expires_at: *expires_at,
            }
        }
        CredentialProof::LocalImplicit
            if identity.kind == "user"
                && identity.id == "local-board"
                && session_id == "local-implicit" =>
        {
            MemberDirectoryNativeAuth::LocalImplicit
        }
        _ => return error(401, "Unauthorized"),
    };
    let DatabaseState::Configured(pool) = &state.database else {
        return error(503, "Rust asset content is unavailable");
    };
    let _permit = match state.admission.acquire().await {
        Ok(permit) => permit,
        Err(_) => return error(503, "Request queue full"),
    };
    let response = content_response(
        pool,
        state.issue_asset_storage.as_deref(),
        &input.asset_id,
        &authorizer,
        input.download,
    )
    .await;
    if identity.kind == "agent" && response.status() == StatusCode::FORBIDDEN {
        return error(403, "Agent key cannot access another organization");
    }
    response
}

pub(crate) async fn content_response(
    pool: &PgPool,
    storage: Option<&NativeIssueAssetStorage>,
    id: &str,
    authorizer: &dyn NativeAgentAuthorizer,
    download: bool,
) -> HttpResponse {
    let Ok(id) = Uuid::parse_str(id) else {
        return error(404, "Asset not found");
    };
    let asset = match assets::content(pool, &id.to_string(), authorizer).await {
        Ok(Some(asset)) => asset,
        Ok(None) => return error(404, "Asset not found"),
        Err(err) => return domain_error(err),
    };
    let Some(storage) = storage else {
        return error(503, "Rust asset storage is unavailable");
    };
    let object = match storage.open_object(&asset.org_id, &asset.object_key).await {
        Ok(object) => object,
        Err(AssetObjectReadError::NotFound) => return error(404, "Object not found"),
        Err(err) => {
            tracing::warn!(%err, "Asset read failed");
            return error(500, "Internal server error");
        }
    };
    let ct = if asset.content_type.is_empty() {
        object
            .content_type
            .as_deref()
            .unwrap_or("application/octet-stream")
    } else {
        &asset.content_type
    };
    let mime_essence = ct.split(';').next().unwrap_or_default().trim();
    let html = mime_essence.eq_ignore_ascii_case("text/html");
    let filename = asset
        .filename
        .as_deref()
        .unwrap_or("asset")
        .replace('"', "");
    let mut response = HttpResponse::Ok();
    response.insert_header((
        header::CONTENT_TYPE,
        if html { "application/octet-stream" } else { ct },
    ));
    response.insert_header((header::CACHE_CONTROL, "private, max-age=60"));
    response.insert_header(("x-content-type-options", "nosniff"));
    if mime_essence.eq_ignore_ascii_case("image/svg+xml") {
        response.insert_header((
            "content-security-policy",
            "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'",
        ));
    } else if html {
        response.insert_header(("content-security-policy", "sandbox; default-src 'none'; connect-src 'none'; form-action 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'"));
    }
    response.insert_header((
        header::CONTENT_DISPOSITION,
        format!(
            "{}; filename=\"{}\"",
            if html || download {
                "attachment"
            } else {
                "inline"
            },
            filename
        ),
    ));
    let length = u64::try_from(asset.byte_size)
        .ok()
        .filter(|length| *length > 0)
        .or(object.content_length);
    let body = ReaderStream::new(object.reader);
    match length {
        Some(length) => response.body(SizedStream::new(length, body)),
        None => response.streaming(body),
    }
}

pub(crate) fn error(status: u16, message: &str) -> HttpResponse {
    HttpResponse::build(StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR))
        .json(json!({"error":message}))
}

pub(crate) fn domain_error(err: IssueAttachmentError) -> HttpResponse {
    match err {
        IssueAttachmentError::Http(status, msg) => error(status, &msg),
        IssueAttachmentError::Store(StoreError::NotFound) => error(404, "Organization not found"),
        err => {
            tracing::warn!(%err, "Native Asset operation failed");
            error(500, "Internal server error")
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        ACTOR_ENVELOPE_AUDIENCE, ActorEnvelope, ActorIdentity, ServerConfig, SigningKey,
        unix_time_seconds,
    };
    use actix_web::test::TestRequest;

    #[actix_web::test]
    async fn private_content_requires_an_exact_one_use_credential_and_rejects_implicit_agents() {
        let key = SigningKey::new(b"asset-read-test-key").unwrap();
        let state = web::Data::new(
            AppState::new(ServerConfig {
                actor_envelope_key: Some(key.clone()),
                ..ServerConfig::default()
            })
            .unwrap(),
        );
        let path = "/internal/asset-content";
        let command = web::Bytes::from_static(br#"{"assetId":"c0000000-0000-4000-8000-000000000001","credential":{"kind":"localImplicit"},"download":false}"#);
        let signed_request = |kind: &str, nonce: &str| {
            let now = unix_time_seconds();
            let envelope = ActorEnvelope::new(
                ActorIdentity::new(kind, "local-board").unwrap(),
                "asset-content",
                "local-implicit",
                1,
                ACTOR_ENVELOPE_AUDIENCE,
                "POST",
                path,
                "asset_content.read",
                &command,
                "fixture-request",
                nonce,
                now - 1,
                now + 30,
            )
            .unwrap()
            .sign_with_key(&key)
            .unwrap();
            TestRequest::post()
                .uri(path)
                .insert_header((
                    crate::ACTOR_ENVELOPE_HEADER,
                    serde_json::to_string(&envelope).unwrap(),
                ))
                .insert_header((crate::ACTOR_ENVELOPE_REQUEST_ID_HEADER, "fixture-request"))
                .to_http_request()
        };
        let altered = web::Bytes::from_static(br#"{"assetId":"c0000000-0000-4000-8000-000000000002","credential":{"kind":"localImplicit"},"download":false}"#);
        let response =
            private_asset_content(state.clone(), signed_request("user", "altered"), altered).await;
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
        let response = private_asset_content(
            state.clone(),
            signed_request("agent", "agent-all"),
            command.clone(),
        )
        .await;
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
        let accepted = signed_request("user", "accepted");
        let response =
            private_asset_content(state.clone(), accepted.clone(), command.clone()).await;
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE); // No database configured.
        let replay = private_asset_content(state, accepted, command).await;
        assert_eq!(replay.status(), StatusCode::UNAUTHORIZED);
    }
}
