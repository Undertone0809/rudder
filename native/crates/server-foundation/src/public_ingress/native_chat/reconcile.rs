//! Read-only recovery lookup for a previously accepted ordinary Chat send.
//!
//! This route never reserves worker capacity, consults the host runtime, or
//! dispatches a provider. A same-ID/different-body request is a D1 conflict;
//! a retry can only recover the exact persisted admission receipt.

use super::input::FirstSendInput;
use super::*;
use crate::browser_auth::BrowserAuthError;
use rudder_d1_persistence::native_chat::{self, Request};
use serde::Deserialize;
use serde_json::{Value, json};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReconcileInput {
    body: String,
    client_mutation_id: String,
}

fn read_input<T: serde::de::DeserializeOwned>(
    request: &HttpRequest,
    body: &[u8],
) -> HttpResponseResult<T> {
    if !request.query_string().is_empty() {
        return Err(boxed(error(StatusCode::BAD_REQUEST, "query_not_allowed")));
    }
    if body.len() > 128 * 1024 {
        return Err(boxed(error(
            StatusCode::PAYLOAD_TOO_LARGE,
            "chat_reconcile_too_large",
        )));
    }
    if !send::is_json_content_type(request) {
        return Err(boxed(error(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "json_required",
        )));
    }
    serde_json::from_slice(body)
        .map_err(|_| boxed(error(StatusCode::BAD_REQUEST, "invalid_chat_reconcile")))
}

// Hide whether a target in an inaccessible organization exists.
fn reconcile_actor(actor: &BrowserActor, org: &str) -> HttpResponseResult<BrowserPrincipal> {
    actor.native_chat_principal(org).map_err(|err| {
        boxed(match err {
            BrowserAuthError::Forbidden | BrowserAuthError::Unauthorized => {
                error(StatusCode::NOT_FOUND, "chat_not_found")
            }
            BrowserAuthError::Unavailable => unavailable(),
        })
    })
}

fn lookup_response(
    receipt: Result<Option<Value>, PersistenceError>,
    client_mutation_id: &str,
    project: impl FnOnce(Value) -> Option<Value>,
) -> HttpResponse {
    let value = match receipt {
        Ok(Some(receipt)) => match project(receipt) {
            Some(value) => value,
            None => return unavailable(),
        },
        Ok(None) => json!({"outcome": "not_found", "clientMutationId": client_mutation_id}),
        Err(error) => return result::<Value>(Err(error)),
    };
    result(Ok(value))
}

pub(super) async fn reconcile(
    state: web::Data<IngressState>,
    request: HttpRequest,
    chat: web::Path<String>,
    body: web::Bytes,
) -> HttpResponse {
    let chat = chat.into_inner();
    if let Err(response) = canonical(&request, &chat, "reconcile") {
        return *response;
    }
    let input: ReconcileInput =
        try_response!(read_input(&request, &body).map_err(|response| *response));
    let command = match input::submit_command(&chat, input.body, input.client_mutation_id) {
        Ok(command) => command,
        Err(error_) => return send::input_error(error_),
    };
    let Request::SubmitNativeChatTurn {
        client_mutation_id, ..
    } = &command;

    // Reconciliation is read-only and is available without a process worker,
    // host config, or an execution slot. The shared request gate only bounds
    // concurrent public database work; it cannot reserve or dispatch a job.
    let _request_permit = try_response!(admit(&state).await);
    let (pool, authenticated, organization_id) =
        match browser_actor(&state, &request, &chat, true).await {
            Ok(value) => value,
            Err(response) => return *response,
        };
    let actor = try_response!(
        reconcile_actor(&authenticated, &organization_id).map_err(|response| *response)
    );
    lookup_response(
        native_chat::lookup_submission(&pool, &actor, &organization_id, &command).await,
        client_mutation_id,
        |receipt| {
            send::reconciliation_projection(receipt, &organization_id, &chat, client_mutation_id)
        },
    )
}

pub(super) async fn first_send_reconcile(
    state: web::Data<IngressState>,
    request: HttpRequest,
    organization: web::Path<String>,
    body: web::Bytes,
) -> HttpResponse {
    let organization_id = organization.into_inner();
    if Uuid::parse_str(&organization_id)
        .ok()
        .is_none_or(|id| id.to_string() != organization_id)
        || request.uri().path()
            != format!("/api/orgs/{organization_id}/chats/messages/stream/reconcile")
    {
        return error(StatusCode::NOT_FOUND, "route_not_found");
    }
    let input: FirstSendInput =
        try_response!(read_input(&request, &body).map_err(|response| *response));
    let client_mutation_id = input.client_mutation_id().to_owned();
    let command = match input.into_command() {
        Ok(command) => command,
        Err(error_) => return send::input_error(error_),
    };
    let _request_permit = try_response!(admit(&state).await);
    let (pool, authenticated, organization_id) =
        match browser_actor_for_org(&state, &request, &organization_id, true).await {
            Ok(value) => value,
            Err(response) => return *response,
        };
    let actor = try_response!(
        reconcile_actor(&authenticated, &organization_id).map_err(|response| *response)
    );
    lookup_response(
        native_chat::lookup_first_send_submission(&pool, &actor, &organization_id, &command).await,
        &client_mutation_id,
        |receipt| {
            send::first_send_reconciliation_projection(
                receipt,
                &organization_id,
                &client_mutation_id,
            )
        },
    )
}
