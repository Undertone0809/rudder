use crate::{
    ACTOR_ENVELOPE_AUDIENCE, ACTOR_ENVELOPE_HEADER, ACTOR_ENVELOPE_REQUEST_ID_HEADER,
    ActorEnvelope, ActorIdentity, AppState, ServerConfig, SigningKey, activity_link_reads,
    automation_reads, unix_time_seconds,
};
use actix_web::{App, http::StatusCode, test, web};
use serde_json::{Value, json};

const KEY: &[u8] = b"synthetic-private-reads-test-key";
const ORG: &str = "10000000-0000-4000-8000-000000000001";

#[actix_web::test]
async fn owner_scoped_reads_consume_the_nonce_even_when_validation_fails() {
    let state = AppState::new(ServerConfig {
        actor_envelope_key: Some(SigningKey::new(KEY).unwrap()),
        ..ServerConfig::default()
    })
    .unwrap();
    let app = test::init_service(
        App::new()
            .app_data(web::Data::new(state))
            .route(
                "/internal/orgs/{org}/automation-reads",
                web::post().to(automation_reads::automation_reads),
            )
            .route(
                "/internal/orgs/{org}/activity-link-reads",
                web::post().to(activity_link_reads::activity_link_reads),
            ),
    )
    .await;
    for (route, action, body, message, code) in [
        (
            "automation-reads",
            "automation.read",
            r#"{"operation":"detail"}"#,
            "Invalid Automation read request",
            "automation_read_invalid",
        ),
        (
            "activity-link-reads",
            "activity_link.read",
            r#"{"operation":"issue-runs"}"#,
            "Invalid ActivityLink read request",
            "activity_link_read_invalid",
        ),
    ] {
        let uri = format!("/internal/orgs/{ORG}/{route}");
        let now = unix_time_seconds();
        let envelope = ActorEnvelope::new(
            ActorIdentity::new("user", "synthetic").unwrap(),
            ORG,
            "session",
            1,
            ACTOR_ENVELOPE_AUDIENCE,
            "POST",
            &uri,
            action,
            body.as_bytes(),
            "request",
            format!("nonce-{route}"),
            now,
            now + 60,
        )
        .unwrap()
        .sign(KEY)
        .unwrap();
        let send = |payload: &'static str| {
            test::TestRequest::post()
                .uri(&uri)
                .insert_header((
                    ACTOR_ENVELOPE_HEADER,
                    serde_json::to_string(&envelope).unwrap(),
                ))
                .insert_header((ACTOR_ENVELOPE_REQUEST_ID_HEADER, "request"))
                .set_payload(payload)
                .to_request()
        };

        // Tampering fails before decode and must not consume the actual request's nonce.
        let denied = json!({"error":"Unauthorized","code":"actor_envelope_invalid"});
        for (payload, status, expected) in [
            ("{", StatusCode::UNAUTHORIZED, denied.clone()),
            (
                body,
                StatusCode::UNPROCESSABLE_ENTITY,
                json!({"error":message,"code":code}),
            ),
            (body, StatusCode::UNAUTHORIZED, denied),
        ] {
            let response = test::call_service(&app, send(payload)).await;
            assert_eq!(response.status(), status, "{route}");
            let actual: Value = test::read_body_json(response).await;
            assert_eq!(actual, expected, "{route}");
        }
    }
}
