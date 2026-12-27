//! Organization list reads for the private Node bridge. This is an instance
//! request, so its proof has no organization identifier or claimed scope.
use crate::{
    AppState, DatabaseState,
    native_session_auth::{NativeOrganizationScope, organization_scope_for_user_in_snapshot},
    unix_time_seconds,
};
use actix_web::{HttpRequest, HttpResponse, http::StatusCode, web};
use rudder_d1_persistence::organization_reads::read_organizations;
use serde::Deserialize;
use serde_json::json;
use sqlx::PgConnection;
use time::OffsetDateTime;

const PATH: &str = "/internal/organization-list";
const MAX_PROOF_BYTES: usize = 4096;
const SIGNATURE_HEADER: &str = "x-rudder-instance-signature";
const SIGNING_DOMAIN: &[u8] = b"rudder.organization-list.v1\0POST\0/internal/organization-list\0";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ListRequest {
    actor: ListActor,
    nonce: String,
    issued_at: u64,
    expires_at: u64,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
enum ListActor {
    LocalImplicit {},
    Session { user_id: String, session_id: String },
    BoardKey { user_id: String, key_id: String },
}

impl ListActor {
    async fn organization_scope(
        &self,
        connection: &mut PgConnection,
    ) -> Result<NativeOrganizationScope, sqlx::Error> {
        let (user_id, active) = match self {
            Self::LocalImplicit {} => return Ok(NativeOrganizationScope::Unrestricted),
            Self::Session {
                user_id,
                session_id,
            } => (
                user_id,
                sqlx::query_scalar::<_, bool>(
                    r#"SELECT EXISTS (
                        SELECT 1 FROM session s JOIN "user" u ON u.id = s.user_id
                        WHERE s.id = $1 AND s.user_id = $2 AND s.expires_at > clock_timestamp()
                    )"#,
                )
                .bind(session_id)
                .bind(user_id)
                .fetch_one(&mut *connection)
                .await?,
            ),
            Self::BoardKey { user_id, key_id } => {
                let Ok(key_id) = uuid::Uuid::parse_str(key_id) else {
                    return Ok(NativeOrganizationScope::Unauthorized);
                };
                let active = sqlx::query_scalar::<_, bool>(
                    r#"SELECT EXISTS (
                        SELECT 1 FROM board_api_keys k JOIN "user" u ON u.id = k.user_id
                        WHERE k.id = $1::uuid AND k.user_id = $2 AND k.revoked_at IS NULL
                          AND (k.expires_at IS NULL OR k.expires_at > clock_timestamp())
                    )"#,
                )
                .bind(key_id.to_string())
                .bind(user_id)
                .fetch_one(&mut *connection)
                .await?;
                (user_id, active)
            }
        };
        if !active {
            return Ok(NativeOrganizationScope::Unauthorized);
        }
        organization_scope_for_user_in_snapshot(connection, user_id).await
    }
}

fn verified_actor(state: &AppState, request: &HttpRequest, body: &[u8]) -> Option<ListActor> {
    if request.method() != actix_web::http::Method::POST
        || request.uri().path_and_query()?.as_str() != PATH
    {
        return None;
    }
    let key = state.config.actor_envelope_key.as_ref()?;
    let mut signatures = request.headers().get_all(SIGNATURE_HEADER);
    let signature = signatures.next()?.to_str().ok()?;
    if signatures.next().is_some() {
        return None;
    }

    let claims: ListRequest = serde_json::from_slice(body).ok()?;
    let now = unix_time_seconds();
    let message = [SIGNING_DOMAIN, body].concat();
    key.verify_message(
        &message,
        signature,
        claims.issued_at,
        claims.expires_at,
        now,
    )
    .ok()?;
    state
        .actor_envelope_replay
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .claim(&claims.nonce, claims.expires_at, now)
        .ok()?;
    Some(claims.actor)
}

pub(super) fn resource() -> actix_web::Resource {
    web::resource(PATH)
        .app_data(web::PayloadConfig::new(MAX_PROOF_BYTES))
        .route(web::post().to(list))
}

async fn list(state: web::Data<AppState>, request: HttpRequest, body: web::Bytes) -> HttpResponse {
    let Some(actor) = verified_actor(&state, &request, &body) else {
        return HttpResponse::Unauthorized().json(json!({"error":"Unauthorized"}));
    };
    let DatabaseState::Configured(pool) = &state.database else {
        return database_unavailable();
    };
    let mut tx = match pool.begin().await {
        Ok(tx) => tx,
        Err(error) => {
            tracing::warn!(%error, "organization list database unavailable");
            return database_unavailable();
        }
    };
    let organizations = async {
        sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
            .execute(&mut *tx)
            .await?;
        let allowed = match actor.organization_scope(&mut tx).await? {
            NativeOrganizationScope::Unrestricted => None,
            NativeOrganizationScope::Restricted(ids) => Some(ids),
            NativeOrganizationScope::Unauthorized => {
                return Ok::<_, rudder_d1_persistence::organization_reads::OrganizationReadError>(
                    None,
                );
            }
        };
        let rows =
            read_organizations(&mut tx, allowed.as_deref(), OffsetDateTime::now_utc()).await?;
        tx.commit().await?;
        Ok(Some(rows))
    }
    .await;
    match organizations {
        Ok(Some(rows)) => HttpResponse::Ok().json(rows),
        Ok(None) => HttpResponse::Unauthorized().json(json!({"error":"Unauthorized"})),
        Err(error) => {
            tracing::warn!(%error, "signed organization list failed");
            HttpResponse::InternalServerError().json(json!({"error":"Internal server error"}))
        }
    }
}

fn database_unavailable() -> HttpResponse {
    HttpResponse::build(StatusCode::SERVICE_UNAVAILABLE)
        .json(json!({"error":"Database unavailable","code":"database_unavailable"}))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{ServerConfig, SigningKey};
    use actix_web::{App, test};
    use hmac::{Hmac, Mac};
    use sha2::Sha256;

    const KEY: &[u8] = b"synthetic-organization-list-key";

    fn signature(body: &str) -> String {
        let mut mac = Hmac::<Sha256>::new_from_slice(KEY).unwrap();
        mac.update(SIGNING_DOMAIN);
        mac.update(body.as_bytes());
        format!("{:x}", mac.finalize().into_bytes())
    }

    #[actix_web::test]
    async fn the_instance_proof_binds_body_target_time_and_a_single_nonce() {
        let state = AppState::new(ServerConfig {
            actor_envelope_key: Some(SigningKey::new(KEY).unwrap()),
            ..ServerConfig::default()
        })
        .unwrap();
        let app = test::init_service(
            App::new()
                .app_data(web::Data::new(state))
                .service(resource()),
        )
        .await;
        let now = unix_time_seconds();
        let body = json!({"actor":{"kind":"local_implicit"},"nonce":"valid","issued_at":now,"expires_at":now + 60}).to_string();
        let sig = signature(&body);
        let request = |path: &str, body: &str, sig: &str| {
            test::TestRequest::post()
                .uri(path)
                .insert_header((SIGNATURE_HEADER, sig))
                .set_payload(body.to_owned())
                .to_request()
        };
        let expired = json!({"actor":{"kind":"local_implicit"},"nonce":"expired","issued_at":now - 60,"expires_at":now - 1}).to_string();
        let claimed_scope = json!({"actor":{"kind":"local_implicit","organization_id":"fake"},"nonce":"injected","issued_at":now,"expires_at":now + 60}).to_string();
        let changed = body.replace("valid", "tampered");
        for (target, proof, signature) in [
            (PATH, changed.as_str(), sig.clone()),
            (PATH, expired.as_str(), signature(&expired)),
            (PATH, claimed_scope.as_str(), signature(&claimed_scope)),
            (
                "/internal/organization-list?anything=1",
                body.as_str(),
                sig.clone(),
            ),
        ] {
            let response = test::call_service(&app, request(target, proof, &signature)).await;
            assert_eq!(
                response.status(),
                StatusCode::UNAUTHORIZED,
                "{target}: {proof}"
            );
        }
        let duplicate = test::TestRequest::post()
            .uri(PATH)
            .append_header((SIGNATURE_HEADER, sig.as_str()))
            .append_header((SIGNATURE_HEADER, sig.as_str()))
            .set_payload(body.clone())
            .to_request();
        assert_eq!(
            test::call_service(&app, duplicate).await.status(),
            StatusCode::UNAUTHORIZED
        );
        let public_method = test::TestRequest::get().uri(PATH).to_request();
        assert_eq!(
            test::call_service(&app, public_method).await.status(),
            StatusCode::METHOD_NOT_ALLOWED
        );
        let valid = test::call_service(&app, request(PATH, &body, &sig)).await;
        assert_eq!(valid.status(), StatusCode::SERVICE_UNAVAILABLE);
        let replay = test::call_service(&app, request(PATH, &body, &sig)).await;
        assert_eq!(replay.status(), StatusCode::UNAUTHORIZED);
    }
}
