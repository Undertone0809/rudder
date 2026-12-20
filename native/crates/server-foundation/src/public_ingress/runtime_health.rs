//! Runtime identity and bootstrap health for the public Rust listener.
use super::*;
use serde::Deserialize;
use serde_json::{Value, json};
use std::path::PathBuf;

pub(crate) const CONFIG_ENV: &str = "RUDDER_NATIVE_PUBLIC_RUNTIME_HEALTH";

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct RuntimeHealthConfig {
    pub(crate) version: String,
    pub(crate) instance_id: String,
    pub(crate) local_env: Option<String>,
    pub(crate) runtime_owner_kind: Option<String>,
    pub(crate) deployment_exposure: DeploymentExposure,
    pub(crate) auth_ready: bool,
    pub(crate) company_deletion_enabled: bool,
    pub(crate) preview_host: Option<String>,
    pub(crate) dev_server_status_file: Option<PathBuf>,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum DeploymentExposure {
    Private,
    Public,
}

impl DeploymentExposure {
    fn wire(self) -> &'static str {
        match self {
            Self::Private => "private",
            Self::Public => "public",
        }
    }
}

impl RuntimeHealthConfig {
    pub(crate) fn parse(raw: &str) -> Result<Self, crate::ConfigError> {
        let invalid =
            || crate::ConfigError::invalid(CONFIG_ENV, "invalid runtime health configuration");
        let config: Self = serde_json::from_str(raw).map_err(|_| invalid())?;
        if config.version.trim().is_empty()
            || config.instance_id.trim().is_empty()
            || config
                .dev_server_status_file
                .as_ref()
                .is_some_and(|path| !path.is_absolute())
        {
            return Err(invalid());
        }
        Ok(config)
    }
}

// The legacy router mounts /api/health and then handles "/" inside it.
// Both accept a trailing slash, so up to two can reach the health handler.
fn health_path(path: &str) -> &str {
    path.strip_suffix("//")
        .or_else(|| path.strip_suffix('/'))
        .unwrap_or(path)
}

pub(super) fn is_route(state: &IngressState, request: &HttpRequest) -> bool {
    let Some(config) = &state.config.runtime_health else {
        return false;
    };
    let on_preview_host = config.preview_host.as_deref().is_some_and(|host| {
        request
            .headers()
            .get(header::HOST)
            .and_then(|value| value.to_str().ok())
            .is_some_and(|value| value.trim().eq_ignore_ascii_case(host))
    });
    !on_preview_host
        && matches!(*request.method(), Method::GET | Method::HEAD)
        && health_path(request.path()).eq_ignore_ascii_case("/api/health")
}

pub(super) async fn get(
    state: web::Data<IngressState>,
    request: HttpRequest,
    payload: web::Payload,
) -> HttpResponse {
    let unavailable = || {
        state.foundation.json_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "runtime_health_unavailable",
        )
    };
    let Some(config) = &state.config.runtime_health else {
        return unavailable();
    };
    if state.config.forwarding_policy.identity(&request).is_err() {
        return state
            .foundation
            .json_error(StatusCode::BAD_REQUEST, "invalid_forwarding_identity");
    }
    let anonymous = if state.config.identity_auth.is_some() {
        let identity = match resolve_public_http_identity(&state, &request).await {
            Ok(identity) => identity,
            Err((status, code)) => return state.foundation.json_error(status, code),
        };
        if let Some(response) = agent_run_context_mismatch_response(&request, &identity) {
            return response;
        }
        matches!(identity, NativeIngressIdentity::None)
    } else {
        false
    };
    if let Err(response) = activity_create::parsed_body(&state, &request, payload).await {
        return response;
    }
    if anonymous && health_path(request.path()) != "/api/health" {
        return HttpResponse::Unauthorized().json(json!({
            "error": "Rudder Account session required",
            "code": "account_session_required",
        }));
    }
    let DatabaseState::Configured(pool) = &state.foundation.database else {
        return unavailable();
    };
    let _admission = match state.foundation.admission.acquire().await {
        Ok(permit) => permit,
        Err(_) => return unavailable(),
    };
    if let Err(reason) = probe_private_node_readiness(&state).await {
        return state
            .foundation
            .json_error(StatusCode::SERVICE_UNAVAILABLE, reason);
    }
    let deployment_mode = state.config.deployment_mode.as_str();
    let (general, bootstrap) = match read(pool, deployment_mode == "authenticated").await {
        Ok(facts) => facts,
        Err(error) => {
            tracing::warn!(%error, "public runtime health database query failed");
            return unavailable();
        }
    };
    let plugins = general["experimentalPluginsEnabled"]
        .as_bool()
        .or_else(|| general["experimentalSitesEnabled"].as_bool())
        .unwrap_or(false);
    let mut result = json!({
        "status": "ok",
        "version": config.version,
        "instanceId": config.instance_id,
        "localEnv": config.local_env,
        "runtimeOwnerKind": config.runtime_owner_kind,
        "deploymentMode": deployment_mode,
        "deploymentExposure": config.deployment_exposure.wire(),
        "authReady": config.auth_ready,
        "bootstrapStatus": if bootstrap.0 { "ready" } else { "bootstrap_pending" },
        "bootstrapInviteActive": !bootstrap.0 && bootstrap.1,
        "uiLocale": general["locale"].as_str().unwrap_or("en"),
        "features": {
            "companyDeletionEnabled": config.company_deletion_enabled,
            "experimentalPluginsEnabled": plugins,
            "experimentalSitesEnabled": plugins,
            "experimentalGoalsEnabled": general["experimentalGoalsEnabled"].as_bool().unwrap_or(false),
            "experimentalComputerUseEnabled": general["experimentalComputerUseEnabled"].as_bool().unwrap_or(false),
        },
    });
    if let Some(path) = &config.dev_server_status_file
        && let Ok(contents) = tokio::fs::read(path).await
        && let Some(dev_status) = parse_dev_status(&contents)
    {
        result["devServer"] = dev_status;
    }
    HttpResponse::Ok().json(result)
}

async fn read(
    pool: &sqlx::PgPool,
    authenticated: bool,
) -> Result<(Value, (bool, bool)), sqlx::Error> {
    // Health probes never initialize the instance singleton. Its missing value
    // projects the same defaults as the legacy writer's freshly created row.
    let general = sqlx::query_scalar::<_, String>(
        "SELECT general::text FROM instance_settings WHERE singleton_key='default'",
    )
    .fetch_optional(pool)
    .await?
    .and_then(|text| serde_json::from_str::<Value>(&text).ok())
    .filter(crate::instance_general_settings::is_valid)
    .unwrap_or(Value::Null);
    let bootstrap = if authenticated {
        sqlx::query_as::<_, (bool, bool)>(
            "SELECT EXISTS (SELECT 1 FROM instance_user_roles WHERE role='instance_admin'),
                    EXISTS (SELECT 1 FROM invites WHERE invite_type='bootstrap_ceo'
                            AND revoked_at IS NULL AND accepted_at IS NULL
                            AND expires_at > statement_timestamp())",
        )
        .fetch_one(pool)
        .await?
    } else {
        (true, false)
    };
    Ok((general, bootstrap))
}

fn parse_dev_status(bytes: &[u8]) -> Option<Value> {
    let raw = serde_json::from_slice::<Value>(bytes).ok()?;
    let status = raw.as_object()?;
    let strings = |key: &str| {
        status
            .get(key)
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(str::trim)
            .filter(|item| !item.is_empty())
    };
    let paths: Vec<_> = strings("changedPathsSample").take(5).collect();
    let pending: Vec<_> = strings("pendingMigrations").collect();
    let count = status
        .get("changedPathCount")
        .and_then(Value::as_f64)
        .filter(|count| count.is_finite())
        .map(|count| count.trunc().max(0.0))
        .unwrap_or(paths.len() as f64);
    let env_changed = status
        .get("envFileChanged")
        .and_then(Value::as_bool)
        .unwrap_or(paths.contains(&".env"));
    let reason = match (count > 0.0, !pending.is_empty()) {
        (true, true) => Some("backend_changes_and_pending_migrations"),
        (true, false) => Some("backend_changes"),
        (false, true) => Some("pending_migrations"),
        (false, false) => None,
    };
    let timestamp = |key: &str| {
        status
            .get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|item| !item.is_empty())
    };
    Some(json!({
        "enabled": true,
        "restartRequired": reason.is_some() || status.get("dirty") == Some(&Value::Bool(true)),
        "reason": reason,
        "lastChangedAt": timestamp("lastChangedAt"),
        "changedPathCount": count,
        "changedPathsSample": paths,
        "envFileChanged": env_changed,
        "pendingMigrations": pending,
        "lastRestartAt": timestamp("lastRestartAt"),
    }))
}

#[cfg(all(test, unix))]
mod http_tests;
