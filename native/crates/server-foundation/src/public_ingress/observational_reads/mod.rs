//! Public observational GET/HEAD cutover. Existing D1 readers own SQL and
//! projection; these modules own native identity, scope, references and input.
mod activity;
mod calendar;
mod overview;
mod workspace;

use super::*;
use crate::native_session_auth::NativeIngressIdentity;
use actix_web::http::Method;
use serde_json::{Value, json};
use sqlx::Row;

enum Endpoint {
    Activity(String),
    IssueActivity(String),
    Ledger(String, String),
    IssueRuns(String),
    RunIssues(String, bool),
    Overview(String, bool),
    WorkspaceList(String),
    Workspace(String),
}

fn endpoint(path: &str, method: &Method) -> Option<Endpoint> {
    if !matches!(*method, Method::GET | Method::HEAD) {
        return None;
    }
    let path = ApiPath::parse(path)?;
    Some(match path.segments().as_slice() {
        ["orgs", _, "activity"] => Endpoint::Activity(path.raw(1)?.into()),
        ["issues", _, "activity"] => Endpoint::IssueActivity(path.raw(1)?.into()),
        ["issues", _, "runs"] => Endpoint::IssueRuns(path.raw(1)?.into()),
        [surface @ ("heartbeat-runs" | "agent-runs"), _, "issues"] => {
            Endpoint::RunIssues(path.raw(1)?.into(), *surface == "heartbeat-runs")
        }
        ["orgs", _, "users", _, "activity-ledger"] => {
            Endpoint::Ledger(path.raw(1)?.into(), path.raw(3)?.into())
        }
        ["orgs", _, "dashboard"] => Endpoint::Overview(path.raw(1)?.into(), false),
        ["orgs", _, "budgets", "overview"] => Endpoint::Overview(path.raw(1)?.into(), true),
        ["orgs", _, "run-workspaces" | "execution-workspaces"] => {
            Endpoint::WorkspaceList(path.raw(1)?.into())
        }
        ["run-workspaces" | "execution-workspaces", _] => Endpoint::Workspace(path.raw(1)?.into()),
        _ => return None,
    })
}

pub(super) fn is_reserved_path(path: &str, method: &Method) -> bool {
    endpoint(path, method).is_some()
}

pub(super) async fn dispatch_alias(
    state: web::Data<IngressState>,
    request: HttpRequest,
    mut payload: web::Payload,
) -> HttpResponse {
    let Some(endpoint) = endpoint(request.uri().path(), request.method()) else {
        return error(StatusCode::NOT_FOUND, "Not found");
    };
    let read_identity =
        try_response!(read_request::resolve_identity(&state, &request, &mut payload).await);
    let auth = try_response!(read_identity.authorizer());
    let pool = read_identity.pool;
    let identity = &read_identity.identity;
    // Authentication precedes all target lookups, including missing or malformed IDs.
    let (org, target) =
        try_response!(resolve_target(pool, &state, identity, &auth, &endpoint).await);
    let tx = try_response!(read_identity.snapshot().await);
    try_response!(read_identity.authorize(auth, tx, &org).await);
    let query = query_values(request.query_string());
    match endpoint {
        Endpoint::Activity(_)
        | Endpoint::IssueActivity(_)
        | Endpoint::Ledger(_, _)
        | Endpoint::IssueRuns(_)
        | Endpoint::RunIssues(_, _) => {
            activity::read(pool, &org, target.as_deref(), identity, &query, endpoint).await
        }
        Endpoint::Overview(_, budget) => overview::read(pool, &org, budget).await,
        Endpoint::WorkspaceList(_) | Endpoint::Workspace(_) => {
            workspace::read(pool, &org, target.as_deref(), &query).await
        }
    }
}

#[allow(clippy::result_large_err)]
fn decode(raw: &str) -> Result<String, HttpResponse> {
    crate::public_ingress::read_request::decode_path_parameter(raw, "Invalid request path")
}

#[allow(clippy::result_large_err)]
async fn resolve_target(
    pool: &sqlx::PgPool,
    state: &IngressState,
    identity: &NativeIngressIdentity,
    auth: &crate::member_directory_auth::MemberDirectoryNativeAuth<'_>,
    endpoint: &Endpoint,
) -> Result<(String, Option<String>), HttpResponse> {
    match endpoint {
        Endpoint::Activity(org)
        | Endpoint::Ledger(org, _)
        | Endpoint::Overview(org, _)
        | Endpoint::WorkspaceList(org) => Ok((decode(org)?, None)),
        Endpoint::IssueActivity(id) | Endpoint::IssueRuns(id) => {
            run_reads::resolve_issue_reference(pool, &decode(id)?)
                .await
                .map_err(|_| internal_error())?
                .map(|(id, org)| (org, Some(id)))
                .ok_or_else(|| error(StatusCode::NOT_FOUND, "Issue not found"))
        }
        Endpoint::RunIssues(id, heartbeat) => run_reads::resolve_run_reference(
            pool,
            state,
            identity,
            auth,
            &decode(id)?,
            if *heartbeat {
                "Heartbeat run not found"
            } else {
                "Agent run not found"
            },
        )
        .await
        .map(|(id, org)| (org, Some(id))),
        Endpoint::Workspace(id) => {
            let row = sqlx::query("SELECT id::text id,org_id::text org_id FROM execution_workspaces WHERE id=$1::uuid")
                .bind(decode(id)?)
                .fetch_optional(pool)
                .await
                .map_err(|_| internal_error())?
                .ok_or_else(|| error(StatusCode::NOT_FOUND, "Run workspace not found"))?;
            Ok((
                row.try_get("org_id").map_err(|_| internal_error())?,
                Some(row.try_get("id").map_err(|_| internal_error())?),
            ))
        }
    }
}

use super::read_request::{QueryValues as Query, query_values};
fn string(query: &Query, key: &str) -> Option<String> {
    match query.get(key)?.as_slice() {
        [value] if !value.trim().is_empty() => Some(value.clone()),
        _ => None,
    }
}
fn value(query: &Query, key: &str) -> Option<Value> {
    query
        .get(key)
        .map(|v| if v.len() == 1 { json!(v[0]) } else { json!(v) })
}
#[allow(clippy::result_large_err)]
fn positive_limit(query: &Query) -> Result<Option<f64>, HttpResponse> {
    let Some(values) = query.get("limit") else {
        return Ok(None);
    };
    let invalid = || error(StatusCode::BAD_REQUEST, "invalid 'limit' value");
    let [raw] = values.as_slice() else {
        return Err(invalid());
    };
    if raw.trim().is_empty() {
        return Err(invalid());
    }
    let parsed = run_reads::js_number(raw).ok_or_else(invalid)?;
    if !parsed.is_finite() || parsed.fract() != 0.0 || parsed < 1.0 {
        return Err(invalid());
    }
    Ok(Some(parsed))
}
use crate::public_ingress::api_error as error;
use crate::signed_read::internal_error;
use crate::signed_read::json_body as success;

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reserves_all_twelve_read_shapes_and_both_methods() {
        for path in [
            "/api/orgs/o/activity",
            "/api/issues/i/activity",
            "/api/issues/i/runs",
            "/api/heartbeat-runs/r/issues",
            "/api/agent-runs/r/issues",
            "/api/orgs/o/users/me/activity-ledger",
            "/api/orgs/o/dashboard",
            "/api/orgs/o/budgets/overview",
            "/api/orgs/o/run-workspaces",
            "/api/orgs/o/execution-workspaces",
            "/api/run-workspaces/w",
            "/api/execution-workspaces/w",
        ] {
            for method in [Method::GET, Method::HEAD] {
                assert!(is_reserved_path(path, &method), "{path}");
                assert!(is_reserved_path(
                    &format!("{}/", path.to_uppercase()),
                    &method
                ));
            }
            assert!(!is_reserved_path(path, &Method::POST));
        }
        for path in [
            "/api/orgs/o/dashboard/skills/analytics",
            "/api/agent-runs/r/events",
            "/api//activity",
        ] {
            assert!(!is_reserved_path(path, &Method::GET));
        }
    }
}
