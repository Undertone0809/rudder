//! Rust-owned public Project GET routes. Authentication and alias resolution
//! are organization-scoped; the D1 projection remains the response authority.

use super::*;
use crate::signed_read::internal_error;
use actix_web::{HttpRequest, HttpResponse, http::Method, web};
use rudder_d1_persistence::project_reads::{
    ProjectReferenceResolution, is_project_uuid_like, project_organization_id_in_snapshot,
    read_projects_in_snapshot, resolve_project_reference_in_snapshot,
};
use serde_json::json;

#[derive(Clone, Debug, Eq, PartialEq)]
enum Endpoint {
    Collection(String),
    Detail(String),
    Resources(String),
}

pub(super) fn is_reserved_path(path: &str, method: &Method) -> bool {
    matches!(*method, Method::GET | Method::HEAD) && endpoint_path_shape(path)
}

pub(super) async fn collection(
    state: web::Data<IngressState>,
    request: HttpRequest,
    body: web::Bytes,
    org_id: web::Path<String>,
) -> HttpResponse {
    execute(
        state,
        request,
        body,
        Endpoint::Collection(org_id.into_inner()),
    )
    .await
}

pub(super) async fn detail(
    state: web::Data<IngressState>,
    request: HttpRequest,
    body: web::Bytes,
    project_ref: web::Path<String>,
) -> HttpResponse {
    execute(
        state,
        request,
        body,
        Endpoint::Detail(project_ref.into_inner()),
    )
    .await
}

/// Express-compatible casing and optional trailing slash are handled before
/// the public proxy. Project list, detail, and resource reads are reserved
/// here; Project writes are handled by `project_writes`.
pub(super) async fn dispatch_alias(
    state: web::Data<IngressState>,
    request: HttpRequest,
    mut payload: web::Payload,
) -> HttpResponse {
    let Some(endpoint) = endpoint_for_path(request.uri().path()) else {
        return HttpResponse::BadRequest().json(json!({"error":"Invalid Project reference"}));
    };
    let body = try_response!(
        super::read_request::load_api_body(
            &mut payload,
            state.foundation.config.max_request_bytes,
            "Request body is too large"
        )
        .await
    );
    execute(state, request, web::Bytes::from(body), endpoint).await
}

fn endpoint_for_path(path: &str) -> Option<Endpoint> {
    match_endpoint(path, |path, index| path.decode(index))
}

fn match_endpoint(
    path: &str,
    capture: impl Fn(&ApiPath<'_>, usize) -> Option<String>,
) -> Option<Endpoint> {
    let path = ApiPath::parse(path)?;
    Some(match path.segments().as_slice() {
        ["projects", _, "resources"] => Endpoint::Resources(capture(&path, 1)?),
        ["orgs", _, "projects"] => Endpoint::Collection(capture(&path, 1)?),
        ["projects", _] => Endpoint::Detail(capture(&path, 1)?),
        _ => return None,
    })
}

// Reserve the raw route even when the captured id fails UTF-8 decoding.
fn endpoint_path_shape(path: &str) -> bool {
    match_endpoint(path, |path, index| path.raw(index).map(str::to_owned)).is_some()
}

fn route_not_found() -> HttpResponse {
    HttpResponse::NotFound().json(json!({"error":"Project not found"}))
}

async fn execute(
    state: web::Data<IngressState>,
    request: HttpRequest,
    body: web::Bytes,
    endpoint: Endpoint,
) -> HttpResponse {
    if let Some(response) = super::read_request::body_or_host_rejection(&state, &request, &body) {
        return response;
    }
    if !matches!(*request.method(), Method::GET | Method::HEAD) {
        return route_not_found();
    }
    try_response!(state.check_forwarding(&request));
    let _permit = try_response!(state.foundation.admit().await);
    try_response!(state.require_identity_auth());

    // Node does the global UUID detail existence lookup before company access.
    // Preserve that observable 404 ordering; aliases remain scoped and never
    // use this global lookup.
    let detail_uuid = match &endpoint {
        Endpoint::Detail(reference) | Endpoint::Resources(reference)
            if is_project_uuid_like(reference) =>
        {
            Some(trim_ecmascript_whitespace(reference).to_owned())
        }
        _ => None,
    };
    let pool = try_response!(state.foundation.database_pool());
    let identity = try_response!(state.checked_identity(&request).await);

    let detail_query_org = match &endpoint {
        Endpoint::Detail(reference) | Endpoint::Resources(reference) if detail_uuid.is_none() => {
            query_organization_id(request.query_string())
        }
        _ => None,
    };
    if matches!(&identity, NativeIngressIdentity::None) {
        let unscoped_alias = matches!(&endpoint, Endpoint::Detail(_) | Endpoint::Resources(_))
            && detail_uuid.is_none()
            && detail_query_org.is_none()
            && agent_organization_id(&identity).is_none();
        return if unscoped_alias {
            route_not_found()
        } else {
            HttpResponse::Unauthorized().json(json!({"error":"Unauthorized"}))
        };
    }

    let mut tx = try_response!(read_snapshot(pool).await.map_err(|_| internal_error()));
    // The Node route ran after the global authentication middleware. Keep the
    // UUID existence-before-organization-check behavior, but never perform the
    // lookup for a request whose public identity has not been authenticated.
    let global_detail_org = if let Some(project_id) = detail_uuid.as_deref() {
        match project_organization_id_in_snapshot(&mut tx, project_id).await {
            Ok(Some(org_id)) => Some(org_id),
            Ok(None) => return route_not_found(),
            Err(_) => return internal_error(),
        }
    } else {
        None
    };

    let (org_id, alias) = match &endpoint {
        Endpoint::Collection(org_id) => (org_id.clone(), None),
        Endpoint::Detail(_reference) | Endpoint::Resources(_reference) if detail_uuid.is_some() => {
            (
                global_detail_org.expect("UUID detail organization was read"),
                None,
            )
        }
        Endpoint::Detail(reference) | Endpoint::Resources(reference) => {
            if let Some(org_id) = detail_query_org {
                (
                    org_id,
                    Some(trim_ecmascript_whitespace(reference).to_owned()),
                )
            } else if let Some(org_id) = agent_organization_id(&identity) {
                (
                    org_id.to_owned(),
                    Some(trim_ecmascript_whitespace(reference).to_owned()),
                )
            } else {
                // The legacy router only resolves a non-UUID Project alias for
                // Agents unless a board supplies orgId explicitly.
                return route_not_found();
            }
        }
    };
    let access = try_response!(RequestActor::authenticated(identity));
    let native_auth = try_response!(access.authorizer(&state));
    try_response!(
        read_request::authorize_in_snapshot(&native_auth, &mut tx, &org_id, &access.identity,)
            .await
    );
    if !valid_project_organization_id(&org_id) {
        return HttpResponse::UnprocessableEntity().json(json!({
            "error":"Invalid Project read request",
            "code":"project_read_invalid"
        }));
    }
    let workspace_root = match agent_core::organization_workspace_root(&org_id.to_ascii_lowercase())
    {
        Ok(path) => path,
        Err(()) => return unavailable_error(),
    };

    let project_id = if let Some(reference) = alias.as_deref() {
        match resolve_project_reference_in_snapshot(&mut tx, &org_id, reference).await {
            Ok(ProjectReferenceResolution::Found(project_id)) => Some(project_id),
            Ok(ProjectReferenceResolution::NotFound) => return route_not_found(),
            Ok(ProjectReferenceResolution::Ambiguous) => {
                return HttpResponse::Conflict().json(json!({
                    "error":"Project shortname is ambiguous in this organization. Use the project ID."
                }));
            }
            Err(_) => return internal_error(),
        }
    } else {
        detail_uuid.clone()
    };
    let response = match read_projects_in_snapshot(
        &mut tx,
        &org_id,
        project_id.as_deref(),
        matches!(&endpoint, Endpoint::Resources(_)),
        &workspace_root,
    )
    .await
    {
        Ok(response) => response,
        Err(rudder_d1_persistence::StoreError::NotFound) => return route_not_found(),
        Err(_) => return internal_error(),
    };
    if tx.commit().await.is_err() {
        return internal_error();
    }
    HttpResponse::Ok().json(response)
}

fn query_organization_id(query: &str) -> Option<String> {
    let mut values = url::form_urlencoded::parse(query.as_bytes())
        .filter(|(key, _)| key == "orgId")
        .map(|(_, value)| value.into_owned());
    let value = values.next()?;
    if values.next().is_some() {
        return None;
    }
    let value = trim_ecmascript_whitespace(&value);
    (!value.is_empty()).then(|| value.to_owned())
}

pub(super) fn agent_organization_id(identity: &NativeIngressIdentity) -> Option<&str> {
    match identity {
        NativeIngressIdentity::AgentKey { org_id, .. } => Some(org_id),
        NativeIngressIdentity::AgentJwt(identity) => Some(&identity.org_id),
        _ => None,
    }
}

pub(super) fn forbidden_response(identity: &NativeIngressIdentity) -> HttpResponse {
    let message = if matches!(
        identity,
        NativeIngressIdentity::AgentKey { .. } | NativeIngressIdentity::AgentJwt(_)
    ) {
        "Agent key cannot access another organization"
    } else {
        "User does not have access to this organization"
    };
    HttpResponse::Forbidden().json(json!({"error":message}))
}

fn valid_project_organization_id(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() == 36
        && [8, 13, 18, 23].iter().all(|index| bytes[*index] == b'-')
        && bytes
            .iter()
            .enumerate()
            .all(|(index, byte)| [8, 13, 18, 23].contains(&index) || byte.is_ascii_hexdigit())
}

fn unavailable_error() -> HttpResponse {
    HttpResponse::ServiceUnavailable().json(json!({
        "error":"Rust Project reads are unavailable",
        "code":"rust_foundation_project_read_request_failed"
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn public_project_list_detail_and_resources_get_shapes_are_reserved() {
        for (path, expected) in [
            ("/api/orgs/org-1/projects", true),
            ("/API/ORGS/org-1/PROJECTS/", true),
            ("/api/projects/prj_12345678", true),
            ("/api/projects/prj_12345678/", true),
            ("/api/projects/prj_12345678/resources", true),
            ("/api/orgs/org-1/projects/p-1", false),
            ("/api/projects", false),
        ] {
            assert_eq!(endpoint_for_path(path).is_some(), expected, "{path}");
        }
        assert!(endpoint_path_shape("/api/projects/%FF"));
        assert!(is_reserved_path("/api/projects/%FF", &Method::GET));
        assert!(endpoint_for_path("/api/projects/%FF").is_none());
        assert!(!is_reserved_path(
            "/api/projects/prj_12345678",
            &Method::PATCH
        ));
        assert!(is_reserved_path(
            "/api/projects/prj_12345678",
            &Method::HEAD
        ));
        assert!(is_reserved_path(
            "/api/projects/prj_12345678/resources",
            &Method::GET
        ));
    }

    #[test]
    fn query_org_matches_single_express_string_and_ignores_duplicates() {
        assert_eq!(query_organization_id("orgId=one"), Some("one".to_owned()));
        assert_eq!(
            query_organization_id("orgId=%20one%20"),
            Some("one".to_owned())
        );
        assert_eq!(query_organization_id("orgId=one&orgId=two"), None);
        assert_eq!(query_organization_id("orgid=one"), None);
        assert_eq!(query_organization_id("orgId=%20"), None);
    }
}
