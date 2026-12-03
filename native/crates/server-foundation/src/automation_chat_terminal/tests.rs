use super::*;
use crate::{
    ACTOR_ENVELOPE_AUDIENCE, ACTOR_ENVELOPE_HEADER, ACTOR_ENVELOPE_REQUEST_ID_HEADER,
    ActorEnvelope, ActorIdentity, PublicIngressConfig, ServerConfig, ServerRuntime, SigningKey,
    unix_time_seconds,
};
use actix_web::{App, HttpServer, http::StatusCode};

const SECRET: &[u8] = b"synthetic-terminal-test-envelope-key";
const COMMAND: &[u8] = br#"{
    "orgId":"10000000-0000-4000-8000-000000000001",
    "runId":"10000000-0000-4000-8000-000000000002",
    "sourceChatMessageId":"10000000-0000-4000-8000-000000000003",
    "terminalChatMessageId":"10000000-0000-4000-8000-000000000004"
}"#;

fn sign(
    actor: ActorIdentity,
    scope: &str,
    session: &str,
    action: &str,
    path: &str,
    body: &[u8],
) -> ActorEnvelope {
    let now = unix_time_seconds();
    ActorEnvelope::new(
        actor,
        scope,
        session,
        1,
        ACTOR_ENVELOPE_AUDIENCE,
        "POST",
        path,
        action,
        body,
        &Uuid::new_v4().to_string(),
        &Uuid::new_v4().to_string(),
        now - 1,
        now + 30,
    )
    .unwrap()
    .sign(SECRET)
    .unwrap()
}

fn anonymous() -> ActorIdentity {
    ActorIdentity::new("anonymous", "anonymous").unwrap()
}

async fn post(
    client: &awc::Client,
    addr: std::net::SocketAddr,
    path: &str,
    body: &[u8],
    envelope: &ActorEnvelope,
) -> StatusCode {
    client
        .post(format!("http://{addr}{path}"))
        .insert_header((
            ACTOR_ENVELOPE_HEADER,
            serde_json::to_string(envelope).unwrap(),
        ))
        .insert_header((
            ACTOR_ENVELOPE_REQUEST_ID_HEADER,
            envelope.request_id.clone(),
        ))
        .send_body(body.to_vec())
        .await
        .unwrap()
        .status()
}

#[actix_web::test]
async fn terminal_receipt_requires_fresh_host_envelope_and_stays_on_private_listener() {
    let fake_node = HttpServer::new(|| {
        App::new().default_service(web::to(|| async { HttpResponse::ImATeapot().finish() }))
    })
    .bind(("127.0.0.1", 0))
    .unwrap();
    let node_addr = fake_node.addrs()[0];
    let fake_node = fake_node.disable_signals().workers(1).run();
    let node_control = fake_node.handle();
    let node_task = actix_web::rt::spawn(fake_node);
    let private = ServerRuntime::bind(ServerConfig {
        actor_envelope_key: Some(SigningKey::new(SECRET).unwrap()),
        ..ServerConfig::default()
    })
    .unwrap();
    let public = private
        .bind_public_ingress(
            PublicIngressConfig::new(
                "127.0.0.1:0".parse().unwrap(),
                &format!("http://{node_addr}"),
                "synthetic-forwarding-key-for-test",
            )
            .unwrap(),
        )
        .unwrap();
    let private_addr = private.bound_addr();
    let public_addr = public.bound_addr();
    let private_control = private.control();
    let public_control = public.control();
    let private_task = actix_web::rt::spawn(private.run());
    let public_task = actix_web::rt::spawn(public.run());
    let client = awc::Client::default();

    let unsigned = client
        .post(format!("http://{private_addr}{PRIVATE_PATH}"))
        .send_body(COMMAND)
        .await
        .unwrap();
    assert_eq!(unsigned.status(), StatusCode::UNAUTHORIZED);

    let case_variant = "/INTERNAL/AUTOMATION-CHAT-TERMINAL/";
    let encoded_variant = "/internal/%61utomation-chat-terminal";
    let envelope = sign(
        anonymous(),
        SCOPE,
        HOST_SESSION,
        ACTION,
        PRIVATE_PATH,
        COMMAND,
    );
    for path in [PRIVATE_PATH, case_variant, encoded_variant] {
        assert_eq!(
            post(&client, public_addr, path, COMMAND, &envelope).await,
            StatusCode::NOT_FOUND,
            "{path}"
        );
    }
    assert_eq!(
        post(&client, public_addr, "/unmigrated", COMMAND, &envelope).await,
        StatusCode::IM_A_TEAPOT
    );

    assert_eq!(
        post(&client, private_addr, PRIVATE_PATH, b"{}", &envelope).await,
        StatusCode::UNAUTHORIZED
    );
    let wrong_query = format!("{PRIVATE_PATH}?unexpected=1");
    for (actor, scope, session, action, path) in [
        (anonymous(), "unrelated", HOST_SESSION, ACTION, PRIVATE_PATH),
        (anonymous(), SCOPE, "ordinary-session", ACTION, PRIVATE_PATH),
        (
            anonymous(),
            SCOPE,
            HOST_SESSION,
            "automation.run",
            PRIVATE_PATH,
        ),
        (
            anonymous(),
            SCOPE,
            HOST_SESSION,
            ACTION,
            wrong_query.as_str(),
        ),
        (
            ActorIdentity::new("user", "synthetic-board").unwrap(),
            SCOPE,
            HOST_SESSION,
            ACTION,
            PRIVATE_PATH,
        ),
    ] {
        let signed = sign(actor, scope, session, action, path, COMMAND);
        assert_eq!(
            post(&client, private_addr, path, COMMAND, &signed).await,
            StatusCode::UNAUTHORIZED
        );
    }
    assert_eq!(
        post(&client, private_addr, PRIVATE_PATH, COMMAND, &envelope).await,
        StatusCode::SERVICE_UNAVAILABLE,
        "the genuine private request reaches database admission"
    );
    assert_eq!(
        post(&client, private_addr, PRIVATE_PATH, COMMAND, &envelope).await,
        StatusCode::UNAUTHORIZED,
        "a nonce is spent even when the database is unavailable"
    );

    let mut unknown: serde_json::Value = serde_json::from_slice(COMMAND).unwrap();
    unknown["failureReason"] = json!("stale producer reason");
    let mut invalid_id: serde_json::Value = serde_json::from_slice(COMMAND).unwrap();
    invalid_id["runId"] = json!("not-a-uuid");
    for invalid in [unknown, invalid_id] {
        let body = serde_json::to_vec(&invalid).unwrap();
        let signed = sign(
            anonymous(),
            SCOPE,
            HOST_SESSION,
            ACTION,
            PRIVATE_PATH,
            &body,
        );
        assert_eq!(
            post(&client, private_addr, PRIVATE_PATH, &body, &signed).await,
            StatusCode::BAD_REQUEST
        );
    }
    let oversized = vec![b'x'; PRIVATE_BODY_LIMIT + 1];
    let signed = sign(
        anonymous(),
        SCOPE,
        HOST_SESSION,
        ACTION,
        PRIVATE_PATH,
        &oversized,
    );
    assert_eq!(
        post(&client, private_addr, PRIVATE_PATH, &oversized, &signed).await,
        StatusCode::PAYLOAD_TOO_LARGE,
        "private listener tuning must not raise the terminal command cap"
    );

    public_control.stop(true).await;
    private_control.shutdown().await;
    node_control.stop(true).await;
    for task in [public_task, private_task, node_task] {
        task.await.unwrap().unwrap();
    }
}
