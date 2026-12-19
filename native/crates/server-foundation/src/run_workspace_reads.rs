//! Signed run workspace reads use the existing actor envelope, independently of
//! mutation pilots. Successful responses are public JSON, never receipts.
use crate::{
    AppState,
    signed_read::{SignedRead, internal_error, json_body},
};
use actix_web::{HttpRequest, HttpResponse, web};
use rudder_d1_persistence::{
    StoreError,
    run_workspace_reads::{RunWorkspaceReadInput, read_run_workspaces},
};

pub const RUN_WORKSPACE_READ_ACTION: &str = "run-workspace.read";

const READ: SignedRead<RunWorkspaceReadInput> = SignedRead {
    action: RUN_WORKSPACE_READ_ACTION,
    label: "run workspace",
    invalid_code: "run_workspace_read_invalid",
    validate: RunWorkspaceReadInput::validate,
};

pub(super) async fn run_workspace_reads(
    state: web::Data<AppState>,
    request: HttpRequest,
    body: web::Bytes,
    org_id: web::Path<String>,
) -> HttpResponse {
    state
        .run_workspace_read(&request, org_id.as_str(), body.as_ref())
        .await
}

impl AppState {
    async fn run_workspace_read(
        &self,
        request: &HttpRequest,
        org_id: &str,
        body: &[u8],
    ) -> HttpResponse {
        let (pool, _, input) = match READ.prepare(self, request, org_id, body) {
            Ok(value) => value,
            Err(response) => return response,
        };
        match read_run_workspaces(pool, org_id, &input).await {
            Ok(response) => json_body(response),
            Err(StoreError::NotFound) => HttpResponse::NotFound()
                .json(serde_json::json!({"error":"Run workspace not found"})),
            Err(StoreError::InvalidInput) => READ.invalid(),
            Err(_) => internal_error(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        ACTOR_ENVELOPE_AUDIENCE, ACTOR_ENVELOPE_HEADER, ACTOR_ENVELOPE_REQUEST_ID_HEADER,
        ActorEnvelope, ActorIdentity, ServerConfig, SigningKey, unix_time_seconds,
    };
    use actix_web::{http::StatusCode, test::TestRequest};
    const ORG: &str = "10000000-0000-4000-8000-000000000001";
    const PATH: &str = "/internal/orgs/10000000-0000-4000-8000-000000000001/run-workspace-reads";
    const KEY: &[u8] = b"synthetic-activity-read-test-key";
    fn state() -> AppState {
        AppState::new(ServerConfig {
            actor_envelope_key: Some(SigningKey::new(KEY).unwrap()),
            ..ServerConfig::default()
        })
        .unwrap()
    }
    fn signed(body: &[u8], field: &str) -> HttpRequest {
        let now = unix_time_seconds();
        let mut envelope = ActorEnvelope::new(
            ActorIdentity::new("user", "synthetic").unwrap(),
            ORG,
            "session",
            1,
            ACTOR_ENVELOPE_AUDIENCE,
            "POST",
            PATH,
            RUN_WORKSPACE_READ_ACTION,
            body,
            "request",
            format!("nonce-{field}"),
            now,
            now + 60,
        )
        .unwrap();
        match field {
            "org" => envelope.organization_id = "10000000-0000-4000-8000-000000000002".into(),
            "action" => envelope.action = "cost.read".into(),
            "method" => envelope.method = "GET".into(),
            "path" => envelope.path = format!("{PATH}?extra=true"),
            "request" => envelope.request_id = "other".into(),
            _ => (),
        }
        TestRequest::post()
            .uri(PATH)
            .insert_header((
                ACTOR_ENVELOPE_HEADER,
                serde_json::to_string(&envelope.sign(KEY).unwrap()).unwrap(),
            ))
            .insert_header((ACTOR_ENVELOPE_REQUEST_ID_HEADER, "request"))
            .to_http_request()
    }
    #[actix_web::test]
    async fn envelope_binds_scope_operation_filters_body_and_nonce() {
        for field in [
            "org",
            "action",
            "method",
            "path",
            "request",
            "operation",
            "workspaceId",
            "cursor",
            "projectId",
            "legacyDateTimezone",
        ] {
            let state = state();
            let original = br#"{"operation":"list"}"#;
            let request = signed(original, field);
            let body = if [
                "operation",
                "workspaceId",
                "cursor",
                "projectId",
                "legacyDateTimezone",
            ]
            .contains(&field)
            {
                serde_json::to_vec(&serde_json::json!({"operation":"list",(field):"tampered"}))
                    .unwrap()
            } else {
                original.to_vec()
            };
            assert_eq!(
                state
                    .run_workspace_read(&request, ORG, &body)
                    .await
                    .status(),
                StatusCode::UNAUTHORIZED,
                "{field}"
            );
        }
        let state = state();
        let body = br#"{"operation":"list"}"#;
        let request = signed(body, "valid");
        assert_eq!(
            state.run_workspace_read(&request, ORG, body).await.status(),
            StatusCode::SERVICE_UNAVAILABLE
        );
        assert_eq!(
            state.run_workspace_read(&request, ORG, body).await.status(),
            StatusCode::UNAUTHORIZED
        );
    }
    #[actix_web::test]
    async fn malformed_signed_input_fails_before_database_and_mutation_flags() {
        for body in [
            r#"{}"#,
            r#"{"operation":"unknown"}"#,
            r#"{"operation":"list","owner":"rust"}"#,
            r#"{"operation":"detail"}"#,
            r#"{"operation":"list","statuses":"active"}"#,
            r#"{"operation":"list","workspaceId":"10000000-0000-4000-8000-000000000001"}"#,
        ] {
            assert_eq!(
                state()
                    .run_workspace_read(&signed(body.as_bytes(), "invalid"), ORG, body.as_bytes())
                    .await
                    .status(),
                StatusCode::UNPROCESSABLE_ENTITY
            );
        }
        let state = state();
        let payload = actix_web::body::to_bytes(state.capabilities().into_body())
            .await
            .unwrap();
        let value: serde_json::Value = serde_json::from_slice(&payload).unwrap();
        assert!(
            value["readOnlyAuthorities"]
                .as_array()
                .unwrap()
                .contains(&serde_json::json!("run_workspace_read"))
        );
        assert_eq!(
            state
                .run_workspace_read(&TestRequest::post().uri(PATH).to_http_request(), ORG, b"{}")
                .await
                .status(),
            StatusCode::UNAUTHORIZED
        );
    }
}
