//! Last public read paths whose query/artifact authority already lives in Rust.
//! Public identity and scope are native; existing readers retain projection and
//! streaming ownership. Writes and mixed legacy Chat reads are outside this cut.
mod board;
mod live;
mod paths;
use super::read_request::query;
use super::*;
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
    let read_identity =
        try_response!(read_request::resolve_identity(&state, &request, &mut payload).await);
    let auth = try_response!(read_identity.authorizer());
    let pool = read_identity.pool;
    let identity = &read_identity.identity;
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
    let tx = try_response!(read_identity.snapshot().await);
    try_response!(read_identity.authorize(auth, tx, &org).await);
    let owner = try_response!(crate::run_reads::native_run_owner(identity));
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
fn error(status: StatusCode, message: &str) -> HttpResponse {
    HttpResponse::build(status).json(json!({"error":message}))
}
fn internal_error() -> HttpResponse {
    error(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error")
}
