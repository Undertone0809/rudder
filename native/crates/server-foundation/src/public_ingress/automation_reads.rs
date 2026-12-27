//! Public Automation list, detail, and run-history reads.
//!
//! The existing D1 projection owns Automation response data. This adapter
//! resolves target scope and revalidates public organization access in Rust so
//! selected ingress does not resolve targets or execute read projections in Node.

use super::*;
use crate::signed_read::internal_error;
use actix_web::http::Method;
use rudder_d1_persistence::{
    StoreError,
    automation_reads::{
        AutomationReadError, AutomationReadInput, AutomationReadOperation, read_automations,
    },
};
use serde_json::json;
use sqlx::Row;

#[derive(Clone, Debug, Eq, PartialEq)]
enum Endpoint {
    List { organization_id: String },
    Detail { automation_id: String },
    Runs { automation_id: String },
}

fn endpoint_for_path(path: &str, method: &Method) -> Option<Endpoint> {
    if !matches!(*method, Method::GET | Method::HEAD) {
        return None;
    }
    let path = ApiPath::parse(path)?;
    Some(match path.segments().as_slice() {
        ["orgs", _, "automations"] => Endpoint::List {
            organization_id: path.decode(1)?,
        },
        ["automations", _, "runs"] => Endpoint::Runs {
            automation_id: path.decode(1)?,
        },
        ["automations", _] => Endpoint::Detail {
            automation_id: path.decode(1)?,
        },
        _ => return None,
    })
}

pub(super) fn is_reserved_path(path: &str, method: &Method) -> bool {
    endpoint_for_path(path, method).is_some()
}

pub(super) async fn dispatch_alias(
    state: web::Data<IngressState>,
    request: HttpRequest,
    mut payload: web::Payload,
) -> HttpResponse {
    let Some(endpoint) = endpoint_for_path(request.uri().path(), request.method()) else {
        return HttpResponse::NotFound().json(json!({"error":"Automation route not found"}));
    };
    let read_identity =
        try_response!(read_request::resolve_identity(&state, &request, &mut payload).await);
    let auth = try_response!(read_identity.authorizer());
    let pool = read_identity.pool;

    // Detail and runs have no organization path segment. Resolve the
    // resource's scope before authorizing, matching the existing route's
    // missing/foreign/archived response order. The D1 read rechecks the same
    // org and returns 404 if the row moved or disappeared in between.
    let mut authorization = try_response!(read_identity.snapshot().await);
    let organization_id = match &endpoint {
        Endpoint::List { organization_id } => organization_id.clone(),
        Endpoint::Detail { automation_id } | Endpoint::Runs { automation_id } => {
            let row = match sqlx::query(
                "SELECT org_id::text AS org_id, status FROM automations WHERE id=$1::uuid",
            )
            .bind(automation_id)
            .fetch_optional(&mut *authorization)
            .await
            {
                Ok(Some(row)) => row,
                Ok(None) => return not_found(),
                Err(_) => return internal_error(),
            };
            let organization_id = match row.try_get::<String, _>("org_id") {
                Ok(organization_id) => organization_id,
                Err(_) => return internal_error(),
            };
            let status = match row.try_get::<String, _>("status") {
                Ok(status) => status,
                Err(_) => return internal_error(),
            };
            if matches!(&endpoint, Endpoint::Detail { .. }) && status == "archived" {
                return not_found();
            }
            organization_id
        }
    };

    try_response!(
        read_identity
            .authorize(auth, authorization, &organization_id)
            .await
    );

    // Board and session identities carry the verified user ID used by the
    // legacy side-chat owner filter. Agents intentionally have no user owner.
    let actor = &read_identity.actor;
    let owner = (actor.kind == "user").then_some(actor.id.as_str());
    let input = match endpoint {
        Endpoint::List { .. } => AutomationReadInput {
            operation: AutomationReadOperation::List,
            automation_id: None,
            limit: None,
        },
        Endpoint::Detail { automation_id } => AutomationReadInput {
            operation: AutomationReadOperation::Detail,
            automation_id: Some(automation_id),
            limit: None,
        },
        Endpoint::Runs { automation_id } => AutomationReadInput {
            operation: AutomationReadOperation::Runs,
            automation_id: Some(automation_id),
            limit: Some(runs_limit(&request)),
        },
    };
    match read_automations(pool, &organization_id, owner, &input).await {
        Ok(response) => crate::signed_read::json_body(response),
        Err(AutomationReadError::Store(StoreError::NotFound)) => not_found(),
        Err(AutomationReadError::Store(StoreError::InvalidInput)) => {
            HttpResponse::UnprocessableEntity()
                .json(json!({"error":"Invalid Automation read request"}))
        }
        Err(_) => internal_error(),
    }
}

fn runs_limit(request: &HttpRequest) -> f64 {
    let values = url::form_urlencoded::parse(request.query_string().as_bytes())
        .filter(|(key, _)| key == "limit")
        .map(|(_, value)| value.into_owned())
        .collect::<Vec<_>>();
    match values.as_slice() {
        [] => 50.0,
        [value] => {
            let limit = javascript_number(value);
            if limit.is_finite() { limit } else { 50.0 }
        }
        _ => 50.0,
    }
}

fn javascript_number(raw: &str) -> f64 {
    let value = raw.trim();
    if value.is_empty() {
        return 0.0;
    }
    for (prefix, radix) in [
        ("0x", 16),
        ("0X", 16),
        ("0b", 2),
        ("0B", 2),
        ("0o", 8),
        ("0O", 8),
    ] {
        if let Some(digits) = value.strip_prefix(prefix) {
            if digits.is_empty() {
                return f64::NAN;
            }
            let mut result = 0.0;
            for character in digits.chars() {
                let Some(digit) = character.to_digit(radix) else {
                    return f64::NAN;
                };
                result = result * f64::from(radix) + f64::from(digit);
            }
            return result;
        }
    }
    value.parse::<f64>().unwrap_or(f64::NAN)
}

fn not_found() -> HttpResponse {
    HttpResponse::NotFound().json(json!({"error":"Automation not found"}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reserves_only_the_three_automation_read_shapes_for_get_and_head() {
        for path in [
            "/api/orgs/org-1/automations",
            "/API/ORGS/org-1/AUTOMATIONS/",
            "/api/automations/auto-1",
            "/api/automations/auto-1/runs",
        ] {
            assert!(is_reserved_path(path, &Method::GET), "{path}");
            assert!(is_reserved_path(path, &Method::HEAD), "{path}");
        }
        for path in [
            "/api/orgs/org-1/automations/auto-1",
            "/api/automations/auto-1/triggers",
            "/api/automations/auto-1/run",
            "/api/automations/auto-1/rotate-secret",
            "/api/orgs/org-1/automations/auto-1",
        ] {
            assert!(!is_reserved_path(path, &Method::GET), "{path}");
        }
        assert!(!is_reserved_path(
            "/api/automations/auto-1/runs",
            &Method::POST
        ));
    }

    #[test]
    fn runs_limit_matches_express_number_coercion_and_fallback() {
        for (uri, expected) in [
            ("/api/automations/a/runs", 50.0),
            ("/api/automations/a/runs?limit=", 0.0),
            ("/api/automations/a/runs?limit=-2", -2.0),
            ("/api/automations/a/runs?limit=0x2", 2.0),
            ("/api/automations/a/runs?limit=1e1", 10.0),
            ("/api/automations/a/runs?limit=Infinity", 50.0),
            ("/api/automations/a/runs?limit=2&limit=3", 50.0),
        ] {
            let request = actix_web::test::TestRequest::get()
                .uri(uri)
                .to_http_request();
            assert_eq!(runs_limit(&request), expected, "{uri}");
        }
    }
}
