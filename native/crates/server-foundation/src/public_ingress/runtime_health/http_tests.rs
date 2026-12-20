use super::*;
use crate::native_chat_test_fixture::support::Database;
use flate2::{Compression, write::GzEncoder};
use rudder_auth_core::SigningKey;
use std::io::Write;
use std::{
    net::TcpListener,
    sync::atomic::{AtomicU16, AtomicUsize, Ordering},
};

#[actix_web::test]
#[ignore = "requires PostgreSQL binaries for disposable public HTTP fixture"]
async fn public_runtime_health_owns_payload_and_preserves_private_readiness() {
    let database = Database::start().await;
    let root = tempfile::tempdir().unwrap();
    let dev_status_path = root.path().join("status.json");
    let node_status = Arc::new(AtomicU16::new(StatusCode::NO_CONTENT.as_u16()));
    let readiness_probes = Arc::new(AtomicUsize::new(0));
    let unexpected_proxy_requests = Arc::new(AtomicUsize::new(0));
    let legacy_health_requests = Arc::new(AtomicUsize::new(0));
    let node = TcpListener::bind("127.0.0.1:0").unwrap();
    let upstream_host = node.local_addr().unwrap().to_string();
    let upstream = format!("http://{upstream_host}");
    let node_server = HttpServer::new({
        let node_status = node_status.clone();
        let readiness_probes = readiness_probes.clone();
        let unexpected_proxy_requests = unexpected_proxy_requests.clone();
        let legacy_health_requests = legacy_health_requests.clone();
        move || {
            let node_status = node_status.clone();
            let readiness_probes = readiness_probes.clone();
            let unexpected_proxy_requests = unexpected_proxy_requests.clone();
            let legacy_health_requests = legacy_health_requests.clone();
            let upstream_host = upstream_host.clone();
            App::new().default_service(web::to(move |req: HttpRequest| {
                let node_status = node_status.clone();
                let readiness_probes = readiness_probes.clone();
                let unexpected_proxy_requests = unexpected_proxy_requests.clone();
                let legacy_health_requests = legacy_health_requests.clone();
                let uses_upstream_host = req
                    .headers()
                    .get(header::HOST)
                    .and_then(|host| host.to_str().ok())
                    == Some(upstream_host.as_str());
                async move {
                    if req.path() == "/api/health"
                        && req.query_string() == "rudderPrivateReadiness=1"
                        && req.method() == Method::GET
                        && uses_upstream_host
                        && req.headers().contains_key("x-rudder-native-session-proof")
                    {
                        readiness_probes.fetch_add(1, Ordering::SeqCst);
                        return HttpResponse::build(
                            StatusCode::from_u16(node_status.load(Ordering::SeqCst)).unwrap(),
                        )
                        .finish();
                    }
                    if req.path() == "/api/health" && req.query_string().is_empty() {
                        legacy_health_requests.fetch_add(1, Ordering::SeqCst);
                        return HttpResponse::Ok().json(json!({"authority":"node"}));
                    }
                    unexpected_proxy_requests.fetch_add(1, Ordering::SeqCst);
                    HttpResponse::NotFound().finish()
                }
            }))
        }
    })
    .workers(1)
    .disable_signals()
    .listen(node)
    .unwrap()
    .run();
    let node_control = node_server.handle();
    let node_task = actix_web::rt::spawn(node_server);

    let mut app = AppState::new(ServerConfig {
        workers: 1,
        actor_envelope_key: Some(
            SigningKey::new(b"synthetic-runtime-health-envelope-key").unwrap(),
        ),
        ..ServerConfig::default()
    })
    .unwrap();
    app.database = DatabaseState::Configured(database.pool.clone());
    let mut config = PublicIngressConfig::new(
        "127.0.0.1:0".parse().unwrap(),
        &upstream,
        "synthetic-runtime-health-transport-key",
    )
    .unwrap();
    config.identity_auth = Some(
        crate::public_ingress_config::NativeIdentityAuthConfig::new(
            "synthetic-runtime-health-identity-key",
            "synthetic-runtime-health-agent-key",
            "rudder-test",
            "rudder-api",
            false,
        )
        .unwrap(),
    );
    let org = Uuid::new_v4();
    let agent = Uuid::new_v4();
    let signed_run = Uuid::new_v4().to_string();
    sqlx::query("INSERT INTO organizations (id, name, url_key) VALUES ($1::uuid,'Health fixture','health-fixture')")
        .bind(org.to_string())
        .execute(&database.pool)
        .await
        .unwrap();
    sqlx::query("INSERT INTO agents (id, org_id, name, role, status) VALUES ($1::uuid,$2::uuid,'Health Agent','general','idle')")
        .bind(agent.to_string())
        .bind(org.to_string())
        .execute(&database.pool)
        .await
        .unwrap();
    let token = crate::native_agent_jwt::sign_local_agent_jwt(
        &agent.to_string(),
        &org.to_string(),
        "process",
        &signed_run,
        &config.identity_auth.as_ref().unwrap().agent_jwt,
    )
    .unwrap();
    let bearer = format!("Bearer {token}");
    config.private_host_gate = Some(NativePrivateHostGate {
        enabled: true,
        allowed_hostnames: vec![],
        bind_host: "127.0.0.1".into(),
    });
    let legacy_config = config.clone();
    let runtime_id = Uuid::new_v4();
    config.runtime_readiness_id = Some(runtime_id);
    config.runtime_health = Some(RuntimeHealthConfig {
        version: "1.2.3".into(),
        instance_id: "runtime-health-fixture".into(),
        local_env: Some("dev".into()),
        runtime_owner_kind: Some("cli".into()),
        deployment_exposure: DeploymentExposure::Private,
        auth_ready: true,
        company_deletion_enabled: false,
        preview_host: None,
        dev_server_status_file: Some(dev_status_path.clone()),
    });
    let app = Arc::new(app);
    let runtime = PublicIngressRuntime::bind(config, app.clone()).unwrap();
    assert_eq!(
        runtime.startup_receipt()["runtimeHealth"]["authority"],
        "rust"
    );
    let base = format!("http://{}", runtime.bound_addr());
    let health_url = format!("{base}/api/health");
    let control = runtime.control();
    let task = actix_web::rt::spawn(runtime.run());
    let client = awc::Client::default();

    let mut response = client.get(&health_url).send().await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let health: Value = response.json().await.unwrap();
    assert_eq!(
        health,
        json!({
            "status": "ok",
            "version": "1.2.3",
            "instanceId": "runtime-health-fixture",
            "localEnv": "dev",
            "runtimeOwnerKind": "cli",
            "deploymentMode": "authenticated",
            "deploymentExposure": "private",
            "authReady": true,
            "bootstrapStatus": "bootstrap_pending",
            "bootstrapInviteActive": false,
            "uiLocale": "en",
            "features": {
                "companyDeletionEnabled": false,
                "experimentalPluginsEnabled": false,
                "experimentalSitesEnabled": false,
                "experimentalGoalsEnabled": false,
                "experimentalComputerUseEnabled": false,
            },
        })
    );
    let alias = format!("{health_url}//");
    let mut response = client.get(&alias).send().await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.json::<Value>().await.unwrap(), health);
    let mut response = client.request(Method::HEAD, &alias).send().await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert!(response.body().await.unwrap().is_empty());
    let row_count: i64 = sqlx::query_scalar("SELECT count(*) FROM instance_settings")
        .fetch_one(&database.pool)
        .await
        .unwrap();
    assert_eq!(row_count, 0, "public GET never initializes settings");
    assert_eq!(readiness_probes.load(Ordering::SeqCst), 3);

    sqlx::query(
        "INSERT INTO invites (invite_type,token_hash,expires_at) VALUES
        ('bootstrap_ceo','active-runtime-health-invite',statement_timestamp()+interval '5 minutes')",
    )
    .execute(&database.pool)
    .await
    .unwrap();
    sqlx::query("INSERT INTO instance_settings (singleton_key,general) VALUES ('default',$1)")
        .bind(json!({"locale":"zh-CN","experimentalSitesEnabled":true,"experimentalGoalsEnabled":true}))
        .execute(&database.pool)
        .await
        .unwrap();
    std::fs::write(
        &dev_status_path,
        br#"{"changedPathsSample":[" .env ","server/src/index.ts"],"pendingMigrations":["migration-test"],"lastChangedAt":" now "}"#,
    )
    .unwrap();
    let mut response = client.get(format!("{health_url}/")).send().await.unwrap();
    let health: Value = response.json().await.unwrap();
    assert_eq!(health["bootstrapStatus"], "bootstrap_pending");
    assert_eq!(health["bootstrapInviteActive"], true);
    assert_eq!(health["uiLocale"], "zh-CN");
    assert_eq!(health["features"]["experimentalPluginsEnabled"], true);
    assert_eq!(health["features"]["experimentalSitesEnabled"], true);
    assert_eq!(health["features"]["experimentalGoalsEnabled"], true);
    assert_eq!(health["devServer"]["restartRequired"], true);
    assert_eq!(health["devServer"]["envFileChanged"], true);
    assert_eq!(health["devServer"]["lastChangedAt"], "now");
    assert_eq!(
        health["devServer"]["reason"],
        "backend_changes_and_pending_migrations"
    );

    sqlx::query("INSERT INTO instance_user_roles (user_id,role) VALUES ('runtime-health-admin','instance_admin')")
        .execute(&database.pool)
        .await
        .unwrap();
    sqlx::query("UPDATE instance_settings SET general=$1 WHERE singleton_key='default'")
        .bind(json!({"locale":"zh-CN","unexpectedLegacyValue":true}))
        .execute(&database.pool)
        .await
        .unwrap();
    let mut response = client.get(&health_url).send().await.unwrap();
    let health: Value = response.json().await.unwrap();
    assert_eq!(health["bootstrapStatus"], "ready");
    assert_eq!(health["bootstrapInviteActive"], false);
    assert_eq!(health["uiLocale"], "en");

    let mut head = client.head(&health_url).send().await.unwrap();
    assert_eq!(head.status(), StatusCode::OK);
    assert!(head.body().await.unwrap().is_empty());
    let forged_probe = client
        .get(format!("{health_url}?rudderPrivateReadiness=1"))
        .send()
        .await
        .unwrap();
    assert_eq!(forged_probe.status(), StatusCode::OK);
    let probe_count = readiness_probes.load(Ordering::SeqCst);
    let rejected_host = client
        .get(&health_url)
        .insert_header((header::HOST, "outside.invalid"))
        .send()
        .await
        .unwrap();
    assert_eq!(rejected_host.status(), StatusCode::FORBIDDEN);
    let rejected_bearer = client
        .get(&health_url)
        .insert_header((header::AUTHORIZATION, "Bearer invalid"))
        .send()
        .await
        .unwrap();
    assert_eq!(rejected_bearer.status(), StatusCode::UNAUTHORIZED);
    assert_eq!(readiness_probes.load(Ordering::SeqCst), probe_count);

    for (method, payload, expected) in [
        (Method::GET, "{", StatusCode::INTERNAL_SERVER_ERROR),
        (Method::GET, "null", StatusCode::INTERNAL_SERVER_ERROR),
        (Method::HEAD, "{", StatusCode::INTERNAL_SERVER_ERROR),
    ] {
        let mut response = client
            .request(method.clone(), &health_url)
            .insert_header((header::CONTENT_TYPE, "application/json"))
            .send_body(payload)
            .await
            .unwrap();
        assert_eq!(response.status(), expected);
        if method == Method::HEAD {
            assert!(response.body().await.unwrap().is_empty());
        } else {
            assert_eq!(
                response.json::<Value>().await.unwrap(),
                json!({"error":"Internal server error"})
            );
        }
    }
    let denied_malformed = client
        .get(&health_url)
        .insert_header((header::HOST, "outside.invalid"))
        .insert_header((header::CONTENT_TYPE, "application/json"))
        .send_body("{")
        .await
        .unwrap();
    assert_eq!(denied_malformed.status(), StatusCode::INTERNAL_SERVER_ERROR);
    let invalid_credential = client
        .get(&health_url)
        .insert_header((header::AUTHORIZATION, "Bearer invalid"))
        .insert_header((header::CONTENT_TYPE, "application/json"))
        .send_body("{")
        .await
        .unwrap();
    assert_eq!(invalid_credential.status(), StatusCode::UNAUTHORIZED);
    for (first_run, second_run, requested_run) in [
        ("wrong-run", None, "wrong-run"),
        (signed_run.as_str(), Some(signed_run.as_str()), ""),
    ] {
        let mut request = client
            .get(&health_url)
            .insert_header((header::AUTHORIZATION, bearer.as_str()))
            .insert_header((header::CONTENT_TYPE, "application/json"))
            .append_header(("x-rudder-run-id", first_run));
        if let Some(second_run) = second_run {
            request = request.append_header(("x-rudder-run-id", second_run));
        }
        let mut response = request.send_body("{").await.unwrap();
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        assert_eq!(
            response.json::<Value>().await.unwrap(),
            json!({
                "error": "Agent run header does not match the signed runtime context",
                "code": "agent_run_context_mismatch",
                "details": { "signedRunId": signed_run, "requestedRunId": requested_run },
            })
        );
    }
    assert_eq!(readiness_probes.load(Ordering::SeqCst), probe_count);
    for payload in ["{}", "[]"] {
        let response = client
            .get(&health_url)
            .insert_header((header::AUTHORIZATION, bearer.as_str()))
            .insert_header((header::CONTENT_TYPE, "application/json"))
            .insert_header(("x-rudder-run-id", signed_run.as_str()))
            .send_body(payload)
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
    }

    let utf16 = client
        .get(&health_url)
        .insert_header((header::CONTENT_TYPE, "application/json; charset=utf-16le"))
        .send_body(vec![b'{', 0, b'}', 0])
        .await
        .unwrap();
    assert_eq!(utf16.status(), StatusCode::OK);
    let limit = 10 * 1024 * 1024;
    for (size, expected) in [
        (limit, StatusCode::OK),
        (limit + 1, StatusCode::PAYLOAD_TOO_LARGE),
    ] {
        let mut gzip = GzEncoder::new(Vec::new(), Compression::fast());
        gzip.write_all(b"{}").unwrap();
        gzip.write_all(&vec![b' '; size - 2]).unwrap();
        let compressed = gzip.finish().unwrap();
        let before = readiness_probes.load(Ordering::SeqCst);
        for method in [Method::GET, Method::HEAD] {
            let mut response = client
                .request(method.clone(), &health_url)
                .insert_header((header::CONTENT_TYPE, "application/json"))
                .insert_header((header::CONTENT_ENCODING, "gzip"))
                .send_body(compressed.clone())
                .await
                .unwrap();
            assert_eq!(response.status(), expected);
            if method == Method::HEAD {
                assert!(response.body().await.unwrap().is_empty());
            } else if size > limit {
                assert_eq!(
                    response.json::<Value>().await.unwrap(),
                    json!({"error":"Request body too large"})
                );
            }
        }
        let denied = client
            .get(&health_url)
            .insert_header((header::HOST, "outside.invalid"))
            .insert_header((header::CONTENT_TYPE, "application/json"))
            .insert_header((header::CONTENT_ENCODING, "gzip"))
            .send_body(compressed)
            .await
            .unwrap();
        assert_eq!(
            denied.status(),
            if size > limit {
                expected
            } else {
                StatusCode::FORBIDDEN
            }
        );
        assert_eq!(
            readiness_probes.load(Ordering::SeqCst) - before,
            if size > limit { 0 } else { 2 }
        );
    }

    let readiness_url = format!("{base}/readyz");
    let readiness_header = "x-rudder-managed-runtime";
    let runtime_id = runtime_id.to_string();
    for status in [StatusCode::OK, StatusCode::SERVICE_UNAVAILABLE] {
        node_status.store(status.as_u16(), Ordering::SeqCst);
        for endpoint in [&health_url, &readiness_url] {
            let response = client
                .get(endpoint)
                .insert_header((readiness_header, runtime_id.as_str()))
                .send()
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
            assert!(!response.headers().contains_key(readiness_header));
        }
    }
    node_status.store(StatusCode::NO_CONTENT.as_u16(), Ordering::SeqCst);
    for endpoint in [&health_url, &readiness_url] {
        let response = client.get(endpoint).send().await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert!(!response.headers().contains_key(readiness_header));
    }
    let managed = client
        .get(&readiness_url)
        .insert_header((readiness_header, runtime_id.as_str()))
        .send()
        .await
        .unwrap();
    assert_eq!(managed.status(), StatusCode::OK);
    assert_eq!(
        managed
            .headers()
            .get(readiness_header)
            .unwrap()
            .to_str()
            .unwrap(),
        runtime_id
    );
    let different_runtime = client
        .get(&readiness_url)
        .insert_header((readiness_header, Uuid::new_v4().to_string()))
        .send()
        .await
        .unwrap();
    assert_eq!(different_runtime.status(), StatusCode::OK);
    assert!(!different_runtime.headers().contains_key(readiness_header));
    let live = client.get(format!("{base}/healthz")).send().await.unwrap();
    assert_eq!(live.status(), StatusCode::OK);
    assert_eq!(unexpected_proxy_requests.load(Ordering::SeqCst), 0);

    assert_eq!(legacy_health_requests.load(Ordering::SeqCst), 0);
    control.stop(true).await;
    task.await.unwrap().unwrap();

    let legacy = PublicIngressRuntime::bind(legacy_config, app).unwrap();
    let legacy_url = format!("http://{}/api/health", legacy.bound_addr());
    let legacy_control = legacy.control();
    let legacy_task = actix_web::rt::spawn(legacy.run());
    let mut response = client.get(legacy_url).send().await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.json::<Value>().await.unwrap()["authority"], "node");
    assert_eq!(legacy_health_requests.load(Ordering::SeqCst), 1);
    legacy_control.stop(true).await;
    legacy_task.await.unwrap().unwrap();
    node_control.stop(true).await;
    node_task.await.unwrap().unwrap();
}
