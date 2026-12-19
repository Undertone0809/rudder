//! Signed read transport for organization catalog; no mutation ownership or fallback.
use crate::{
    AppState,
    signed_read::{SignedRead, json_body},
};
use actix_web::{HttpRequest, HttpResponse, http::StatusCode, web};
use rudder_d1_persistence::{
    StoreError,
    organization_catalog_reads::{
        OrganizationCatalogReadError, OrganizationCatalogReadInput,
        OrganizationCatalogReadOperation, read_organization_catalog,
    },
};

pub const ORGANIZATION_CATALOG_READ_ACTION: &str = "organization_catalog.read";
const READ: SignedRead<OrganizationCatalogReadInput> = SignedRead {
    action: ORGANIZATION_CATALOG_READ_ACTION,
    label: "Organization catalog",
    invalid_code: "organization_catalog_read_invalid",
    validate: OrganizationCatalogReadInput::validate,
};

pub(super) async fn organization_catalog_reads(
    state: web::Data<AppState>,
    request: HttpRequest,
    body: web::Bytes,
    org_id: web::Path<String>,
) -> HttpResponse {
    state
        .organization_catalog_read(&request, org_id.as_str(), body.as_ref())
        .await
}
impl AppState {
    async fn organization_catalog_read(
        &self,
        request: &HttpRequest,
        org_id: &str,
        body: &[u8],
    ) -> HttpResponse {
        let (actor, input) = match READ.authenticated_input(self, request, org_id, body) {
            Ok(value) => value,
            Err(response) => return response,
        };
        if input.operation == OrganizationCatalogReadOperation::IntelligenceProfiles
            && actor.actor().kind != "user"
        {
            return HttpResponse::Forbidden()
                .json(serde_json::json!({"error":"Board access required"}));
        }
        let pool = match READ.pool(self) {
            Ok(pool) => pool,
            Err(response) => return response,
        };
        match read_organization_catalog(pool, org_id, &input).await {
            Ok(response) => json_body(response),
            Err(OrganizationCatalogReadError::Store(StoreError::InvalidInput)) => READ.invalid(),
            Err(_) => READ.error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "organization_catalog_read_failed",
            ),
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
    use actix_web::test::TestRequest;
    const ORG: &str = "10000000-0000-4000-8000-000000000001";
    const PATH: &str =
        "/internal/orgs/10000000-0000-4000-8000-000000000001/organization-catalog-reads";
    const KEY: &[u8] = b"synthetic-metadata-catalog-key";
    fn new_state() -> AppState {
        AppState::new(ServerConfig {
            actor_envelope_key: Some(SigningKey::new(KEY).unwrap()),
            ..ServerConfig::default()
        })
        .unwrap()
    }
    fn request(kind: &str, body: &[u8]) -> HttpRequest {
        let now = unix_time_seconds();
        let envelope = ActorEnvelope::new(
            ActorIdentity::new(kind, "local-board").unwrap(),
            ORG,
            "session",
            1,
            ACTOR_ENVELOPE_AUDIENCE,
            "POST",
            PATH,
            ORGANIZATION_CATALOG_READ_ACTION,
            body,
            "request",
            "nonce",
            now,
            now + 60,
        )
        .unwrap()
        .sign(KEY)
        .unwrap();
        TestRequest::post()
            .uri(PATH)
            .insert_header((
                ACTOR_ENVELOPE_HEADER,
                serde_json::to_string(&envelope).unwrap(),
            ))
            .insert_header((ACTOR_ENVELOPE_REQUEST_ID_HEADER, "request"))
            .to_http_request()
    }
    #[actix_web::test]
    async fn signed_actor_context_precedes_database_availability() {
        for (kind, body, status) in [
            (
                "agent",
                br#"{"operation":"intelligence-profiles"}"#.as_slice(),
                403,
            ),
            (
                "user",
                br#"{"operation":"intelligence-profiles"}"#.as_slice(),
                503,
            ),
            ("agent", br#"{"operation":"resources"}"#.as_slice(), 503),
            (
                "user",
                br#"{"operation":"resources","boardUserContext":false}"#.as_slice(),
                422,
            ),
        ] {
            let state = new_state();
            let request = request(kind, body);
            assert_eq!(
                state
                    .organization_catalog_read(&request, ORG, body)
                    .await
                    .status()
                    .as_u16(),
                status
            );
        }
    }
    #[actix_web::test]
    async fn read_transport_rejects_tampering_and_replay() {
        let body = br#"{"operation":"resources"}"#;
        let state = new_state();
        let request = request("user", body);
        assert_eq!(
            state
                .organization_catalog_read(&request, ORG, body)
                .await
                .status(),
            StatusCode::SERVICE_UNAVAILABLE
        );
        assert_eq!(
            state
                .organization_catalog_read(&request, ORG, body)
                .await
                .status(),
            StatusCode::UNAUTHORIZED
        );
        let fresh = new_state();
        let altered = request;
        assert_eq!(
            fresh
                .organization_catalog_read(&altered, ORG, b"{}")
                .await
                .status(),
            StatusCode::UNAUTHORIZED
        );
    }
}
