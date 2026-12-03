//! The signed bridge and public ingress share one Browser MCP liveness decision.
use crate::{
    ActorEnvelopeVerificationError, AppState, DatabaseState,
    native_agent_jwt::NativeAgentJwtIdentity,
    native_bearer_auth::{NativeBearerAccess, revalidate_native_agent_jwt_in_snapshot},
};
use actix_web::{HttpRequest, HttpResponse, http::StatusCode, web};
use rudder_d1_persistence::agent_core::{browser_enabled, supports_browser};
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::PgConnection;

pub(super) const SCOPE: &str = "browser-liveness";
pub(super) const ACTION: &str = "browser.liveness";
pub(super) const PRIVATE_PATH: &str = "/internal/browser/liveness";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Probe {
    deployment_mode: String,
    credential: Credential,
}

#[derive(Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Credential {
    AgentJwt {
        org_id: String,
        run_id: Option<String>,
        adapter_type: Option<String>,
        expires_at: f64,
    },
    AgentKey,
    Other,
}

pub(super) enum Actor {
    Jwt(NativeAgentJwtIdentity),
    AgentKey,
    Other,
}

fn message(status: StatusCode, error: &str) -> HttpResponse {
    HttpResponse::build(status).json(json!({"error":error}))
}

fn problem(status: StatusCode, code: &str, error: &str) -> HttpResponse {
    HttpResponse::build(status).json(json!({"error":error,"code":code}))
}

fn agent_required() -> HttpResponse {
    message(StatusCode::FORBIDDEN, "Agent access required")
}

pub(super) async fn private_probe(
    state: web::Data<AppState>,
    req: HttpRequest,
    body: web::Bytes,
) -> HttpResponse {
    let envelope = match state.verify_actor_envelope(&req, SCOPE, ACTION, None, &body) {
        Ok(value) => value,
        Err(ActorEnvelopeVerificationError::Invalid) => {
            return message(StatusCode::UNAUTHORIZED, "Unauthorized");
        }
        Err(ActorEnvelopeVerificationError::Unconfigured) => {
            return message(
                StatusCode::SERVICE_UNAVAILABLE,
                "Rust Browser liveness is unavailable",
            );
        }
    };
    let Ok(probe) = serde_json::from_slice::<Probe>(&body) else {
        return message(StatusCode::BAD_REQUEST, "Invalid Browser liveness request");
    };
    let actor = envelope.actor();
    let identity = match probe.credential {
        Credential::AgentJwt {
            org_id,
            run_id,
            adapter_type,
            expires_at,
        } if actor.kind == "agent"
            && envelope.session_id() == format!("agent-jwt:{}", actor.id) =>
        {
            Actor::Jwt(NativeAgentJwtIdentity {
                agent_id: actor.id.clone(),
                org_id,
                run_id: run_id.unwrap_or_default(),
                adapter_type: adapter_type.unwrap_or_default(),
                expires_at,
                token_id: None,
            })
        }
        Credential::AgentKey if actor.kind == "agent" => Actor::AgentKey,
        Credential::Other => Actor::Other,
        _ => return message(StatusCode::UNAUTHORIZED, "Unauthorized"),
    };
    decide(&state, &probe.deployment_mode, identity).await
}

pub(super) async fn decide(state: &AppState, mode: &str, actor: Actor) -> HttpResponse {
    if mode != "local_trusted" {
        return problem(
            StatusCode::FORBIDDEN,
            "browser_runtime_unsupported",
            "Rudder Browser is available only in local_trusted mode.",
        );
    }
    let jwt = match actor {
        Actor::Jwt(jwt) => jwt,
        Actor::AgentKey => {
            return problem(
                StatusCode::FORBIDDEN,
                "browser_run_credential_required",
                "Rudder Browser tools require a run-scoped runtime credential.",
            );
        }
        Actor::Other => return agent_required(),
    };
    if jwt.run_id.is_empty() {
        return problem(
            StatusCode::BAD_REQUEST,
            "browser_run_required",
            "Rudder Browser tools require a runtime-owned run ID.",
        );
    }
    let DatabaseState::Configured(pool) = &state.database else {
        return message(
            StatusCode::SERVICE_UNAVAILABLE,
            "Rust Browser liveness is unavailable",
        );
    };
    probe_run(pool, &jwt)
        .await
        .unwrap_or_else(|_| message(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error"))
}

async fn probe_run(
    pool: &sqlx::PgPool,
    jwt: &NativeAgentJwtIdentity,
) -> Result<HttpResponse, sqlx::Error> {
    let mut conn = pool.acquire().await?;
    if revalidate_native_agent_jwt_in_snapshot(&mut conn, jwt, Some(&jwt.org_id)).await?
        != NativeBearerAccess::Authorized
    {
        return Ok(agent_required());
    }
    if !settings_enabled(&mut conn).await? {
        return Ok(problem(
            StatusCode::CONFLICT,
            "browser_disabled",
            "Rudder Browser is disabled in Settings.",
        ));
    }
    if !supports_browser(&jwt.adapter_type) {
        return Ok(problem(
            StatusCode::FORBIDDEN,
            "browser_runtime_unsupported",
            "The current Agent runtime does not support Rudder Browser tools.",
        ));
    }

    // A slow first settings initialization may outlive the signed actor. Read
    // the final owner, agent eligibility and Run status in one database snapshot.
    let run = sqlx::query_scalar::<_, Option<String>>(
        "SELECT r.status FROM agents a LEFT JOIN heartbeat_runs r
           ON r.id=$1::uuid AND r.org_id=a.org_id AND r.agent_id=a.id
         WHERE a.id=$2::uuid AND a.org_id=$3::uuid AND a.status NOT IN ('terminated','pending_approval')"
    )
    .bind(&jwt.run_id).bind(&jwt.agent_id).bind(&jwt.org_id)
    .fetch_optional(&mut *conn).await?;
    if jwt.expires_at < crate::unix_time_seconds() as f64 {
        return Ok(agent_required());
    }
    Ok(match run {
        None => agent_required(),
        Some(None) => problem(
            StatusCode::FORBIDDEN,
            "browser_run_forbidden",
            "The current run does not own this Browser session.",
        ),
        Some(Some(status)) if status == "running" => HttpResponse::NoContent().finish(),
        Some(Some(_)) => problem(
            StatusCode::CONFLICT,
            "browser_run_inactive",
            "The current run is no longer active.",
        ),
    })
}

async fn settings_enabled(conn: &mut PgConnection) -> Result<bool, sqlx::Error> {
    let row = sqlx::query_scalar::<_, String>(
        "SELECT browser::text FROM instance_settings WHERE singleton_key='default'",
    )
    .fetch_optional(&mut *conn)
    .await?;
    let raw = match row {
        Some(raw) => raw,
        None => sqlx::query_scalar("INSERT INTO instance_settings(singleton_key,browser,general,notifications,created_at,updated_at)
            SELECT 'default','{}','{}','{}',stamp,stamp FROM (SELECT date_trunc('milliseconds',clock_timestamp()) AS stamp) t
            ON CONFLICT(singleton_key) DO UPDATE SET updated_at=EXCLUDED.updated_at RETURNING browser::text")
            .fetch_one(&mut *conn).await?,
    };
    // postgres-js decodes JSONB once. Drizzle parses a string-valued JSONB
    // column one more time before the strict Browser settings schema runs.
    let value = match serde_json::from_str(&raw) {
        Ok(Value::String(text)) => serde_json::from_str(&text).unwrap_or(Value::Null),
        Ok(value) => value,
        Err(_) => Value::Null,
    };
    Ok(browser_enabled(&value))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        ACTOR_ENVELOPE_AUDIENCE, ACTOR_ENVELOPE_HEADER, ACTOR_ENVELOPE_REQUEST_ID_HEADER,
        ActorEnvelope, ActorIdentity, ServerConfig,
    };
    use actix_web::test::TestRequest;
    use rudder_auth_core::SigningKey;

    #[actix_web::test]
    async fn anonymous_probe_is_bound_to_the_exact_signed_request() {
        let secret = b"browser-liveness-fixture-signing-key";
        let state = web::Data::new(
            AppState::new(ServerConfig {
                actor_envelope_key: Some(SigningKey::new(secret).unwrap()),
                ..Default::default()
            })
            .unwrap(),
        );
        let body = web::Bytes::from_static(
            br#"{"deploymentMode":"local_trusted","credential":{"kind":"other"}}"#,
        );
        let now = crate::unix_time_seconds();
        let signed = ActorEnvelope::new(
            ActorIdentity::new("anonymous", "anonymous").unwrap(),
            SCOPE,
            "anonymous",
            1,
            ACTOR_ENVELOPE_AUDIENCE,
            "POST",
            PRIVATE_PATH,
            ACTION,
            &body,
            "test-browser-request",
            "test-browser-nonce",
            now - 1,
            now + 60,
        )
        .unwrap()
        .sign(secret)
        .unwrap();
        let request = || {
            TestRequest::post()
                .uri(PRIVATE_PATH)
                .insert_header((
                    ACTOR_ENVELOPE_HEADER,
                    serde_json::to_string(&signed).unwrap(),
                ))
                .insert_header((ACTOR_ENVELOPE_REQUEST_ID_HEADER, "test-browser-request"))
                .to_http_request()
        };
        let bad_body = web::Bytes::from_static(b"{}");
        assert_eq!(
            private_probe(state.clone(), request(), bad_body)
                .await
                .status(),
            StatusCode::UNAUTHORIZED
        );
        let first = private_probe(state.clone(), request(), body.clone()).await;
        assert_eq!(first.status(), StatusCode::FORBIDDEN);
        let response = actix_web::body::to_bytes(first.into_body()).await.unwrap();
        assert_eq!(
            serde_json::from_slice::<Value>(&response).unwrap(),
            json!({"error":"Agent access required"})
        );
        assert_eq!(
            private_probe(state, request(), body).await.status(),
            StatusCode::UNAUTHORIZED
        );
    }

    #[tokio::test]
    #[ignore = "requires a migrated disposable PostgreSQL database"]
    async fn instance_browser_settings_preserve_old_rows_and_lazy_creation() {
        let url = std::env::var("RUDDER_NATIVE_AUTH_TEST_DATABASE_URL").unwrap();
        assert!(url::Url::parse(&url).unwrap().path().contains("test"));
        let pool = sqlx::postgres::PgPoolOptions::new()
            .max_connections(1)
            .connect(&url)
            .await
            .unwrap();
        let mut conn = pool.acquire().await.unwrap();
        sqlx::query(
            "CREATE TEMP TABLE instance_settings (LIKE public.instance_settings INCLUDING ALL)",
        )
        .execute(&mut *conn)
        .await
        .unwrap();
        assert!(settings_enabled(&mut conn).await.unwrap());
        async fn stored(conn: &mut PgConnection) -> Result<String, sqlx::Error> {
            sqlx::query_scalar::<_, String>(
                "SELECT to_jsonb(s)::text FROM instance_settings s WHERE singleton_key='default'",
            )
            .fetch_one(conn)
            .await
        }
        let initial: Value = serde_json::from_str(&stored(&mut conn).await.unwrap()).unwrap();
        assert_eq!(initial["browser"], json!({}));
        assert_eq!(initial["general"], json!({}));
        assert_eq!(initial["notifications"], json!({}));
        assert_eq!(initial["created_at"], initial["updated_at"]);
        for (value, expected) in [
            (json!({"enabled":false}), false),
            (json!(r#"{"enabled":false}"#), false),
            (json!(r#"{"enabled":false,"extra":true}"#), true),
            (json!({"enabled":false,"openLinksIn":"invalid"}), true),
            (json!(false), true),
            (Value::Null, true),
        ] {
            sqlx::query("UPDATE instance_settings SET browser=$1::jsonb")
                .bind(value.to_string())
                .execute(&mut *conn)
                .await
                .unwrap();
            let before = stored(&mut conn).await.unwrap();
            assert_eq!(settings_enabled(&mut conn).await.unwrap(), expected);
            assert_eq!(stored(&mut conn).await.unwrap(), before);
        }
    }
}
