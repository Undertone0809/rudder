use chrono::SecondsFormat;
use http_body_util::BodyExt;
use rudder_hosted_identity::{
    ExchangeConfig, ServerExchangeError, ServerExchangeInput, connect_identity_db,
    consume_server_exchange_code, recover_credential_revocation_intents,
};
use serde_json::{Value, json};
use sqlx::PgPool;
use std::sync::OnceLock;
use uuid::Uuid;
use vercel_runtime::{AppState, Error, Request, Response, run, service_fn};

const VERIFY_PATH: &str = "/api/server/exchange/verify";
const MAX_JSON_UNITS: usize = 32_768;

struct Runtime {
    issuer: String,
    pool: PgPool,
    recovery_worker: String,
}

fn runtime() -> Option<&'static Runtime> {
    static RUNTIME: OnceLock<Option<Runtime>> = OnceLock::new();
    RUNTIME
        .get_or_init(|| {
            let config = ExchangeConfig::from_env()?;
            Some(Runtime {
                issuer: config.issuer,
                pool: connect_identity_db(&config.database_url).ok()?,
                recovery_worker: format!("identity-verify-{}", Uuid::new_v4()),
            })
        })
        .as_ref()
}

fn response(status: u16, value: Value) -> Result<Response<Value>, Error> {
    Ok(Response::builder()
        .status(status)
        .header("cache-control", "no-store")
        .header("content-type", "application/json; charset=utf-8")
        .body(value)?)
}

async fn read_fields(request: Request) -> Option<Value> {
    let mut body = request.into_body();
    let mut text = String::new();
    let mut units = 0;
    while let Some(frame) = body.frame().await {
        let Ok(data) = frame.ok()?.into_data() else {
            continue;
        };
        let data = String::from_utf8_lossy(&data);
        // The Node handler limits the decoded JSON string by UTF-16 length.
        units += data.encode_utf16().count();
        if units > MAX_JSON_UNITS {
            return None;
        }
        text.push_str(&data);
    }
    serde_json::from_str(&text).ok()
}

fn required_string<'a>(body: &'a Value, field: &str) -> Option<&'a str> {
    body.get(field)?.as_str().filter(|value| !value.is_empty())
}

async fn handler(request: Request, state: AppState) -> Result<Response<Value>, Error> {
    if request.method() != "POST" || request.uri().path() != VERIFY_PATH {
        return response(404, json!({"error":"not_found"}));
    }
    let Some(runtime) = runtime() else {
        state
            .log_context
            .error("Identity verification configuration unavailable");
        return response(500, json!({"error":"internal_server_error"}));
    };

    // The Node hosted handler registers one recovery opportunity before it
    // dispatches this route, including on requests with invalid bodies.
    let log = state.log_context.clone();
    state.wait_until(async move {
        if recover_credential_revocation_intents(&runtime.pool, &runtime.recovery_worker, 1)
            .await
            .is_err()
        {
            log.warn("Identity credential recovery could not complete");
        }
    });

    let fields = read_fields(request).await;
    let input = fields.as_ref().and_then(|fields| {
        Some(ServerExchangeInput {
            code: required_string(fields, "code")?,
            expected_audience: required_string(fields, "expected_audience")?,
            expected_installation_id: required_string(fields, "expected_installation_id")?,
        })
    });
    let Some(input) = input else {
        return response(400, json!({"error":"invalid_grant"}));
    };
    match consume_server_exchange_code(&runtime.pool, input).await {
        Ok(exchange) => response(
            200,
            json!({
                "issuer": runtime.issuer,
                "subject": exchange.subject,
                "audience": exchange.audience,
                "installationId": exchange.installation_id,
                "jti": exchange.jti,
                "expiresAt": exchange.expires_at.to_rfc3339_opts(SecondsFormat::Millis, true),
                "email": exchange.email,
                "name": exchange.name,
            }),
        ),
        Err(error) => {
            if matches!(error, ServerExchangeError::Database(_)) {
                state
                    .log_context
                    .error("Identity server exchange storage failed");
            }
            response(400, json!({"error":"invalid_grant"}))
        }
    }
}

#[tokio::main]
async fn main() -> Result<(), Error> {
    run(service_fn(handler)).await
}
