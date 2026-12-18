//! Last public read paths whose query/artifact authority already lives in Rust.
//! Public identity and scope are native; existing readers retain projection and
//! streaming ownership. Writes and mixed legacy Chat reads are outside this cut.
mod board;
mod live;
mod paths;
use super::*;
use crate::member_directory_auth::MemberDirectoryNativeAccess;
use paths::Endpoint;
use serde_json::{Value, json};

pub(super) fn is_reserved_path(path: &str, method: &Method) -> bool {
    paths::endpoint(path, method).is_some()
}

pub(super) async fn dispatch(
    state: web::Data<IngressState>,
    request: HttpRequest,
    mut payload: web::Payload,
) -> HttpResponse {
    let Some(endpoint) = paths::endpoint(request.uri().path(), request.method()) else {
        return error(StatusCode::NOT_FOUND, "Not found");
    };
    let body = match read_request::load_body(&state, &mut payload).await {
        Ok(body) => body,
        Err(response) => return response,
    };
    if let Some(response) = read_request::body_or_host_rejection(&state, &request, &body) {
        return response;
    }
    let read_identity = match read_request::resolve_identity(&state, &request).await {
        Ok(identity) => identity,
        Err(response) => return response,
    };
    let auth = match read_identity.authorizer() {
        Ok(auth) => auth,
        Err(response) => return response,
    };
    let (pool, identity) = (read_identity.pool, &read_identity.identity);
    let (org, issue) = match &endpoint {
        Endpoint::LiveIssue(reference) => match decode(reference) {
            Ok(reference) => match run_reads::resolve_issue_reference(pool, &reference).await {
                Ok(Some((id, org))) => (org, Some(id)),
                Ok(None) => return error(StatusCode::NOT_FOUND, "Issue not found"),
                Err(_) => return internal_error(),
            },
            Err(response) => return response,
        },
        Endpoint::LiveOrg(org) | Endpoint::Board(org, _) => match decode(org) {
            Ok(org) => (org, None),
            Err(response) => return response,
        },
    };
    let mut tx = match pool.begin().await {
        Ok(tx) => tx,
        Err(_) => return internal_error(),
    };
    if sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
        .execute(&mut *tx)
        .await
        .is_err()
    {
        return internal_error();
    }
    match auth.revalidate(&mut tx, &org).await {
        Ok(MemberDirectoryNativeAccess::Authorized) => (),
        Ok(MemberDirectoryNativeAccess::Unauthorized) => {
            return error(StatusCode::UNAUTHORIZED, "Unauthorized");
        }
        Ok(MemberDirectoryNativeAccess::Forbidden) => {
            return project_reads::forbidden_response(identity);
        }
        Err(_) => return internal_error(),
    }
    if tx.commit().await.is_err() {
        return internal_error();
    }
    let owner = match crate::run_reads::native_run_owner(identity) {
        Ok(owner) => owner,
        Err(response) => return response,
    };
    match endpoint {
        Endpoint::LiveOrg(_) | Endpoint::LiveIssue(_) => {
            live::read(pool, &org, issue, owner, &request).await
        }
        Endpoint::Board(_, read) => {
            let Some(user) = owner else {
                return error(StatusCode::FORBIDDEN, "Board access required");
            };
            board::read(&state, &org, user, read, &request).await
        }
    }
}
#[allow(clippy::result_large_err)]
fn decode(raw: &str) -> Result<String, HttpResponse> {
    percent_encoding::percent_decode_str(raw)
        .decode_utf8()
        .map(|s| s.into_owned())
        .map_err(|_| error(StatusCode::BAD_REQUEST, "Invalid request path"))
}
fn query(request: &HttpRequest) -> std::collections::HashMap<String, Value> {
    let mut query = std::collections::HashMap::new();
    for (key, value) in url::form_urlencoded::parse(request.query_string().as_bytes()) {
        query
            .entry(key.into_owned())
            .and_modify(|old| match old {
                Value::Array(values) => values.push(json!(value)),
                old => *old = json!([old.clone(), value]),
            })
            .or_insert_with(|| json!(value));
    }
    query
}
fn error(status: StatusCode, message: &str) -> HttpResponse {
    HttpResponse::build(status).json(json!({"error":message}))
}
fn internal_error() -> HttpResponse {
    error(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error")
}
