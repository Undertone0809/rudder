//! Public listener -> Automation receipt -> existing generic queue -> owned
//! process cleanup -> native Issue/Automation readback, with no Node fallback.
use serde_json::Value;

use super::*;
use crate::postgres_test_support as support;
use crate::{agent_run_context::AgentRunContextHost, native_bearer_auth::hash_token};
use actix_web::{App, HttpServer};
use hmac::{Hmac, Mac};
use rudder_d1_persistence::agent_core::OrganizationWorkspaceHost;
use sha2::Sha256;
use std::{
    collections::BTreeMap,
    path::PathBuf,
    sync::atomic::{AtomicUsize, Ordering},
    time::Duration,
};

async fn call(
    client: &awc::Client,
    base: &str,
    token: &str,
    method: Method,
    path: &str,
    input: Value,
) -> (StatusCode, Value) {
    let request = client
        .request(method.clone(), format!("{base}{path}"))
        .insert_header(("authorization", format!("Bearer {token}")));
    let mut response = if matches!(method, Method::GET | Method::HEAD) {
        request.send().await
    } else {
        request.send_json(&input).await
    }
    .unwrap();
    let status = response.status();
    let bytes = response.body().await.unwrap();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}
async fn settled_native_run(pool: &sqlx::PgPool, issue: &str) -> String {
    let result = tokio::time::timeout(Duration::from_secs(20), async {
        loop {
            let run = sqlx::query_as::<_, (String, String, Option<String>, bool, bool)>(
                "SELECT id::text, status, error, process_exited_at IS NOT NULL, terminal_effects_pending
                 FROM heartbeat_runs WHERE context_snapshot->>'issueId'=$1
                 AND context_snapshot->>'source'='automation.dispatch'
                 AND context_snapshot->>'wakeReason'='issue_assigned'
                 ORDER BY created_at DESC LIMIT 1",
            )
            .bind(issue)
            .fetch_optional(pool)
            .await
            .unwrap();
            if let Some((run, status, error, exited, effects_pending)) = run {
                match status.as_str() {
                    "succeeded" if exited && !effects_pending => return run,
                    "queued" | "running" | "succeeded" => {}
                    _ => panic!("execution {run} for issue {issue} settled as {status}: {error:?}"),
                }
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await;
    result
        .unwrap_or_else(|_| panic!("execution for issue {issue} did not settle with owned cleanup"))
}

fn signature(secret: &str, stamp: i64, body: &str) -> String {
    let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).unwrap();
    mac.update(format!("{stamp}.{body}").as_bytes());
    mac.finalize()
        .into_bytes()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

async fn chat_terminal(
    client: &awc::Client,
    base: &str,
    token: &str,
    automation: &str,
    id: &Value,
) -> Value {
    tokio::time::timeout(Duration::from_secs(30), async {
        loop {
            let (status, runs) = call(
                client,
                base,
                token,
                Method::GET,
                &format!("/api/automations/{automation}/runs"),
                Value::Null,
            )
            .await;
            assert_eq!(status, StatusCode::OK, "{runs}");
            let current = runs
                .as_array()
                .unwrap()
                .iter()
                .find(|run| &run["id"] == id)
                .unwrap();
            if matches!(current["status"].as_str(), Some("completed" | "failed")) {
                return current.clone();
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("public Automation worker settles native Chat output")
}

#[actix_web::test]
#[ignore = "requires disposable PostgreSQL with current journal, isolated logs/secrets and prebuilt RUDDER_TEST_PROCESS_HOST"]
async fn manual_webhook_and_schedule_execution_use_native_admission_receipts_and_owned_worker() {
    crate::init_tracing();
    assert!(std::env::var_os("RUN_LOG_BASE_PATH").is_some());
    assert!(std::env::var_os("RUDDER_SECRETS_MASTER_KEY_FILE").is_some());
    let db = support::Database::start().await;
    let root = tempfile::tempdir().unwrap();
    let path = root.path().canonicalize().unwrap();
    let cwd = path.join("cwd");
    let operator = path.join("operator");
    let runtime_root = path.join("runtime");
    let workspace = path.join("workspaces");
    let previous = path.join("previous");
    let profiles = path.join("profiles");
    let chat_home = path.join("chat-home");
    for directory in [
        &cwd,
        &operator,
        &runtime_root,
        &workspace,
        &previous,
        &profiles,
        &chat_home,
    ] {
        std::fs::create_dir_all(directory).unwrap();
    }
    let user = "automation-execution-public-fixture";
    let token = "pcp_board_synthetic_automation_execution_fixture";
    sqlx::query("INSERT INTO \"user\"(id,name,email,created_at,updated_at) VALUES($1,'Automation execution fixture','automation-execution@example.test',now(),now())").bind(user).execute(&db.pool).await.unwrap();
    sqlx::query("INSERT INTO organization_memberships(org_id,principal_type,principal_id,membership_role,status) VALUES($1::uuid,'user',$2,'member','active')").bind(support::ORG).bind(user).execute(&db.pool).await.unwrap();
    sqlx::query("INSERT INTO principal_permission_grants(org_id,principal_type,principal_id,permission_key) VALUES($1::uuid,'user',$2,'tasks:assign')").bind(support::ORG).bind(user).execute(&db.pool).await.unwrap();
    sqlx::query(
        "INSERT INTO board_api_keys(user_id,name,key_hash) VALUES($1,'Automation fixture',$2)",
    )
    .bind(user)
    .bind(hash_token(token))
    .execute(&db.pool)
    .await
    .unwrap();
    let agent = Uuid::new_v4().to_string();
    sqlx::query("INSERT INTO agents(id,org_id,name,role,status,agent_runtime_type,agent_runtime_config) VALUES($1::uuid,$2::uuid,'Automation public execution','general','idle','process',$3::jsonb)")
        .bind(&agent).bind(support::ORG).bind(json!({"command":"/bin/sh","args":["-c","cat >/dev/null; printf 'RUDDER_RESULT_BEGIN\\nsynthetic automation result\\nRUDDER_RESULT_END\\n'"],"cwd":cwd})).execute(&db.pool).await.unwrap();
    let hits = Arc::new(AtomicUsize::new(0));
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let upstream = format!("http://{}", listener.local_addr().unwrap());
    let node = HttpServer::new({
        let hits = hits.clone();
        move || {
            let hits = hits.clone();
            App::new().default_service(web::to(move || {
                let hits = hits.clone();
                async move {
                    hits.fetch_add(1, Ordering::SeqCst);
                    HttpResponse::Ok().json(json!({"unexpectedNode":true}))
                }
            }))
        }
    })
    .workers(1)
    .listen(listener)
    .unwrap()
    .run();
    let node_control = node.handle();
    let node_task = actix_web::rt::spawn(node);
    let app = AppState::new(ServerConfig {
        database_url: Some(format!(
            "postgresql://postgres@127.0.0.1:{}/postgres",
            db.pool.connect_options().get_port(),
        )),
        actor_envelope_key: Some(
            rudder_auth_core::SigningKey::new(b"synthetic-automation-execution-envelope-key")
                .unwrap(),
        ),
        workers: 1,
        ..ServerConfig::default()
    })
    .unwrap();
    assert!(
        app.native_chat_worker.is_some(),
        "configured database starts the native Chat supervisor"
    );
    let app = Arc::new(app);
    let instructions = workspace
        .join(
            support::ORG
                .replace('-', "")
                .chars()
                .take(12)
                .collect::<String>(),
        )
        .join("workspaces/agents/automation-public-execution/instructions");
    std::fs::create_dir_all(&instructions).unwrap();
    std::fs::write(
        instructions.join("SOUL.md"),
        "Complete the isolated automation fixture\n",
    )
    .unwrap();
    let chat_context =
        rudder_d1_persistence::native_chat::config::LocalHostContext::from_rust_host(
            "public-automation-chat-fixture".into(),
            path.to_path_buf(),
            workspace,
            previous,
            false,
            profiles,
            operator.clone(),
            PathBuf::from("/bin/sh"),
        )
        .unwrap()
        .with_executable_search_path("/usr/bin:/bin".into())
        .unwrap();
    let chat_runtime = crate::NativeChatPublicRuntime::new(
        chat_context,
        rudder_native_chat_executor::HostPaths {
            process_host: std::env::var_os("RUDDER_TEST_PROCESS_HOST")
                .map(PathBuf::from)
                .unwrap(),
            runtime_root: runtime_root.clone(),
            isolated_home: chat_home,
        },
        Duration::from_secs(30),
    )
    .unwrap();
    let host = Arc::new(AgentRunContextHost {
        workspace: OrganizationWorkspaceHost {
            instance_root: path.display().to_string(),
            workspace_home: path.join("workspaces").display().to_string(),
            previous_documents_root: path.join("previous").display().to_string(),
            friendly_workspace_home: false,
            hostname: "fixture".into(),
        },
        operator_home: operator,
        process_cwd: cwd.clone(),
        executable_search_path: "/usr/bin:/bin".into(),
        environment: BTreeMap::from([
            ("PATH".into(), "/usr/bin:/bin".into()),
            ("HEARTBEAT_SCHEDULER_INTERVAL_MS".into(), "10000".into()),
        ]),
        runtime_root,
        rudder_cli: PathBuf::from("/usr/bin/false"),
        process_host: std::env::var_os("RUDDER_TEST_PROCESS_HOST")
            .map(PathBuf::from)
            .expect("prebuilt process host"),
        api_url: "http://127.0.0.1:1".into(),
        deployment_mode: "local_trusted".into(),
        bundled_skills_root: None,
        desktop_brokers: app.desktop_brokers.clone(),
    });
    let mut config = PublicIngressConfig::new(
        "127.0.0.1:0".parse().unwrap(),
        &upstream,
        "synthetic-automation-forwarding-key",
    )
    .unwrap();
    config.identity_auth = Some(
        crate::public_ingress_config::NativeIdentityAuthConfig::new(
            "synthetic-automation-identity-key",
            "synthetic-automation-agent-jwt-key",
            "rudder-test",
            "rudder-api",
            false,
        )
        .unwrap(),
    );
    config.scheduler = Some(crate::public_ingress_config::NativeSchedulerConfig {
        enabled: true,
        interval_ms: 10_000,
    });
    config.agent_run_host = Some(host);
    config = config
        .with_browser_auth(
            crate::browser_auth::BrowserAuthConfig::required(
                b"synthetic-automation-browser-session-key",
                false,
                crate::browser_auth::SessionPolicy::BetterAuth,
            )
            .unwrap(),
        )
        .unwrap()
        .with_native_chat_mutation_policy(
            crate::browser_auth::BrowserMutationPolicy::new(&[]).unwrap(),
        )
        .with_native_chat_runtime(chat_runtime);
    let mut without_host = config.clone();
    without_host.agent_run_host = None;
    assert!(PublicIngressRuntime::bind(without_host.clone(), app.clone()).is_err());
    without_host.scheduler = None;
    let proxy_only = PublicIngressRuntime::bind(without_host, app.clone()).unwrap();
    let proxy_base = format!("http://{}", proxy_only.bound_addr());
    let proxy_control = proxy_only.control();
    let proxy_task = actix_web::rt::spawn(proxy_only.run());
    let (proxy_status, proxy_result) = call(
        &awc::Client::default(),
        &proxy_base,
        token,
        Method::POST,
        "/api/automation-triggers/public/legacy-fixture/fire",
        json!({}),
    )
    .await;
    assert_eq!(proxy_status, StatusCode::OK);
    assert_eq!(proxy_result["unexpectedNode"], true);
    assert_eq!(hits.swap(0, Ordering::SeqCst), 1);
    proxy_control.stop(true).await;
    proxy_task.await.unwrap().unwrap();
    let runtime = PublicIngressRuntime::bind(config, app.clone()).unwrap();
    let base = format!("http://{}", runtime.bound_addr());
    let control = runtime.control();
    let task = actix_web::rt::spawn(runtime.run());
    let client = awc::Client::default();
    let (status,definition)=call(&client,&base,token,Method::POST,&format!("/api/orgs/{}/automations",support::ORG),json!({"title":"Synthetic end-to-end automation","description":"Complete isolated fixture work","assigneeAgentId":agent,"outputMode":"track_issue"})).await;
    assert_eq!(status, StatusCode::CREATED, "{definition}");
    let automation = definition["id"].as_str().unwrap();
    let foreign_user = "automation-execution-foreign-fixture";
    let foreign_token = "pcp_board_synthetic_automation_foreign_fixture";
    sqlx::query("INSERT INTO \"user\"(id,name,email,created_at,updated_at) VALUES($1,'Foreign Automation fixture','automation-foreign@example.test',now(),now())")
        .bind(foreign_user).execute(&db.pool).await.unwrap();
    sqlx::query("INSERT INTO organization_memberships(org_id,principal_type,principal_id,membership_role,status) VALUES($1::uuid,'user',$2,'member','active')")
        .bind(support::OTHER).bind(foreign_user).execute(&db.pool).await.unwrap();
    sqlx::query(
        "INSERT INTO board_api_keys(user_id,name,key_hash) VALUES($1,'Foreign fixture',$2)",
    )
    .bind(foreign_user)
    .bind(hash_token(foreign_token))
    .execute(&db.pool)
    .await
    .unwrap();
    let other_agent = Uuid::new_v4().to_string();
    let other_agent_token = "pcp_synthetic_automation_non_assignee_fixture";
    sqlx::query("INSERT INTO agents(id,org_id,name,role,status,agent_runtime_type,agent_runtime_config) VALUES($1::uuid,$2::uuid,'Non-assignee fixture','general','idle','process','{}'::jsonb)")
        .bind(&other_agent).bind(support::ORG).execute(&db.pool).await.unwrap();
    sqlx::query("INSERT INTO agent_api_keys(org_id,agent_id,name,key_hash) VALUES($1::uuid,$2::uuid,'Non-assignee fixture',$3)")
        .bind(support::ORG).bind(&other_agent).bind(hash_token(other_agent_token)).execute(&db.pool).await.unwrap();
    let domain_counts = "SELECT
        (SELECT count(*) FROM automation_runs WHERE org_id=$1::uuid),
        (SELECT count(*) FROM issues WHERE org_id=$1::uuid),
        (SELECT count(*) FROM agent_wakeup_requests WHERE org_id=$1::uuid),
        (SELECT count(*) FROM heartbeat_runs WHERE org_id=$1::uuid)";
    let before_denials: (i64, i64, i64, i64) = sqlx::query_as(domain_counts)
        .bind(support::ORG)
        .fetch_one(&db.pool)
        .await
        .unwrap();
    for denied_token in [foreign_token, other_agent_token] {
        let (status, denied) = call(
            &client,
            &base,
            denied_token,
            Method::POST,
            &format!("/api/automations/{automation}/run"),
            json!({"source":"api","idempotencyKey":"denied-public-run"}),
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{denied}");
        let after_denial: (i64, i64, i64, i64) = sqlx::query_as(domain_counts)
            .bind(support::ORG)
            .fetch_one(&db.pool)
            .await
            .unwrap();
        assert_eq!(
            after_denial, before_denials,
            "denied public run creates no work"
        );
        assert_eq!(hits.load(Ordering::SeqCst), 0);
    }
    let (status, run) = call(
        &client,
        &base,
        token,
        Method::POST,
        &format!("/api/automations/{automation}/run"),
        json!({"source":"api","idempotencyKey":"fixture-manual"}),
    )
    .await;
    assert_eq!(status, StatusCode::ACCEPTED, "{run}");
    assert_eq!(run["status"], "issue_created");
    let (status, replay) = call(
        &client,
        &base,
        token,
        Method::POST,
        &format!("/api/automations/{automation}/run"),
        json!({"source":"api","idempotencyKey":"fixture-manual"}),
    )
    .await;
    assert_eq!(status, StatusCode::ACCEPTED);
    assert_eq!(replay["id"], run["id"]);
    // Public Issue fields cannot mint the private Automation provenance.
    let (status, forged) = call(&client, &base, token, Method::POST,
        &format!("/api/orgs/{}/issues", support::ORG),
        json!({"title":"Untrusted Automation origin","status":"backlog","originKind":"automation_execution","originId":automation,"originRunId":run["id"]})).await;
    assert_eq!(status, StatusCode::CREATED, "{forged}");
    assert_eq!(forged["originKind"], "manual");
    assert!(forged["originId"].is_null());
    assert!(forged["originRunId"].is_null());
    let issue = run["linkedIssueId"].as_str().unwrap();
    let native_run = settled_native_run(&db.pool, issue).await;
    let (status, readback) = call(
        &client,
        &base,
        token,
        Method::GET,
        &format!("/api/agent-runs/{native_run}"),
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{readback}");
    assert_eq!(readback["status"], "succeeded");
    let (status, updated) = call(
        &client,
        &base,
        token,
        Method::PATCH,
        &format!("/api/issues/{issue}"),
        json!({"status":"done"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{updated}");
    let (status, runs) = call(
        &client,
        &base,
        token,
        Method::GET,
        &format!("/api/automations/{automation}/runs"),
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(
        runs.as_array()
            .unwrap()
            .iter()
            .any(|r| r["id"] == run["id"] && r["status"] == "completed")
    );
    let (status, created) = call(
        &client,
        &base,
        token,
        Method::POST,
        &format!("/api/automations/{automation}/triggers"),
        json!({"kind":"webhook","signingMode":"hmac_sha256","replayWindowSec":300}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{created}");
    let public = created["trigger"]["publicId"].as_str().unwrap();
    let secret = created["secretMaterial"]["webhookSecret"].as_str().unwrap();
    let body = "{\"fixture\": true}";
    let now = time::OffsetDateTime::now_utc().unix_timestamp();
    let signature_for = |stamp: i64| signature(secret, stamp, body);
    let fire = format!("{base}/api/automation-triggers/public/{public}/fire");
    let deliver = |stamp: i64, signature: String| {
        client
            .post(&fire)
            .insert_header(("content-type", "application/json"))
            .insert_header(("x-rudder-timestamp", stamp.to_string()))
            .insert_header(("x-rudder-signature", signature))
            .insert_header(("idempotency-key", "fixture-webhook"))
            .send_body(body)
    };
    let webhook_counts = format!(
        "{domain_counts}, (SELECT count(*) FROM heartbeat_run_attempts WHERE org_id=$1::uuid)"
    );
    let assert_rejected_deliveries = async || {
        let counts_before_signing_checks: (i64, i64, i64, i64, i64) =
            sqlx::query_as(&webhook_counts)
                .bind(support::ORG)
                .fetch_one(&db.pool)
                .await
                .unwrap();
        let expired = now - 600;
        for (stamp, signature) in [(now, "0".repeat(64)), (expired, signature_for(expired))] {
            let mut rejected = deliver(stamp, signature).await.unwrap();
            assert_eq!(rejected.status(), StatusCode::UNAUTHORIZED);
            let _ = rejected.body().await.unwrap();
            let counts: (i64, i64, i64, i64, i64) = sqlx::query_as(&webhook_counts)
                .bind(support::ORG)
                .fetch_one(&db.pool)
                .await
                .unwrap();
            assert_eq!(counts, counts_before_signing_checks);
            assert_eq!(hits.load(Ordering::SeqCst), 0);
        }
    };
    assert_rejected_deliveries().await;
    let signed = signature_for(now);
    let mut first = deliver(now, signed.clone()).await.unwrap();
    let mut replay = deliver(now, signed).await.unwrap();
    assert_eq!(first.status(), StatusCode::ACCEPTED);
    assert_eq!(replay.status(), StatusCode::ACCEPTED);
    let fired: Value = first.json().await.unwrap();
    let replayed: Value = replay.json().await.unwrap();
    assert_eq!(fired["source"], "webhook");
    assert_eq!(replayed["id"], fired["id"]);
    assert_eq!(replayed["linkedIssueId"], fired["linkedIssueId"]);
    let issue = fired["linkedIssueId"].as_str().unwrap();
    let native_run = settled_native_run(&db.pool, issue).await;
    let linkage: (i64, i64, i64, i64, bool) = sqlx::query_as(
        "SELECT
          (SELECT count(*) FROM automation_runs WHERE org_id=$1::uuid AND automation_id=$2::uuid
            AND trigger_id=$3::uuid AND source='webhook' AND idempotency_key='fixture-webhook'),
          (SELECT count(*) FROM issues WHERE org_id=$1::uuid AND origin_kind='automation_execution'
            AND origin_id=$2 AND origin_run_id=$4),
          (SELECT count(*) FROM agent_wakeup_requests w JOIN heartbeat_runs h
            ON h.org_id=w.org_id AND h.wakeup_request_id=w.id
            WHERE w.org_id=$1::uuid AND w.reason='issue_assigned'
            AND h.context_snapshot->>'issueId'=$5 AND h.context_snapshot->>'source'='automation.dispatch'),
          (SELECT count(*) FROM heartbeat_run_attempts WHERE org_id=$1::uuid AND run_id=$6::uuid),
          EXISTS (SELECT 1 FROM heartbeat_runs WHERE org_id=$1::uuid AND id=$6::uuid
            AND status='succeeded' AND process_pid > 0 AND process_started_at IS NOT NULL
            AND process_exited_at IS NOT NULL)",
    )
    .bind(support::ORG)
    .bind(automation)
    .bind(created["trigger"]["id"].as_str().unwrap())
    .bind(fired["id"].as_str().unwrap())
    .bind(issue)
    .bind(&native_run)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(
        linkage,
        (1, 1, 1, 1, true),
        "one receipt, Issue, assignment wake, and owned child attempt"
    );
    // A durable idempotency hit must still authenticate every delivery.
    assert_rejected_deliveries().await;
    assert_eq!(hits.load(Ordering::SeqCst), 0);
    let (status, _) = call(
        &client,
        &base,
        token,
        Method::PATCH,
        &format!("/api/issues/{issue}"),
        json!({"status":"done"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, scheduled) = call(
        &client,
        &base,
        token,
        Method::POST,
        &format!("/api/automations/{automation}/triggers"),
        json!({"kind":"schedule","cronExpression":"* * * * *","timezone":"UTC"}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    sqlx::query("UPDATE automation_triggers SET next_run_at=statement_timestamp()-interval '1 minute' WHERE id=$1::uuid").bind(scheduled["trigger"]["id"].as_str()).execute(&db.pool).await.unwrap();
    let scheduled_issue=tokio::time::timeout(Duration::from_secs(25),async{loop{let issue=sqlx::query_scalar::<_,String>("SELECT linked_issue_id::text FROM automation_runs WHERE automation_id=$1::uuid AND source='schedule' AND linked_issue_id IS NOT NULL ORDER BY created_at DESC LIMIT 1").bind(automation).fetch_optional(&db.pool).await.unwrap();if let Some(issue)=issue{break issue;}tokio::time::sleep(Duration::from_millis(80)).await;}}).await.expect("native configured cadence fires schedule");
    settled_native_run(&db.pool, &scheduled_issue).await;
    // Exercise the public Chat-output producer through the actual background
    // Automation worker and Native Chat supervisor, not a direct domain call.
    sqlx::query("UPDATE automation_triggers SET enabled=false WHERE id=$1::uuid")
        .bind(scheduled["trigger"]["id"].as_str())
        .execute(&db.pool)
        .await
        .unwrap();
    let (status, chat_definition) = call(&client, &base, token, Method::POST,
        &format!("/api/orgs/{}/automations", support::ORG),
        json!({"title":"Public native Chat automation","description":"Complete isolated Chat output","assigneeAgentId":agent,"outputMode":"chat_output"})).await;
    assert_eq!(status, StatusCode::CREATED, "{chat_definition}");
    let chat_automation = chat_definition["id"].as_str().unwrap();
    let (status, chat_trigger) = call(
        &client,
        &base,
        token,
        Method::POST,
        &format!("/api/automations/{chat_automation}/triggers"),
        json!({"kind":"webhook","signingMode":"hmac_sha256"}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let stamp = time::OffsetDateTime::now_utc().unix_timestamp();
    let array_body = r#"["array-trigger-payload",{"number":2}]"#;
    let chat_public = chat_trigger["trigger"]["publicId"].as_str().unwrap();
    let chat_secret = chat_trigger["secretMaterial"]["webhookSecret"]
        .as_str()
        .unwrap();
    let mut response = client
        .post(format!(
            "{base}/api/automation-triggers/public/{chat_public}/fire"
        ))
        .insert_header(("content-type", "application/json"))
        .insert_header(("x-rudder-timestamp", stamp.to_string()))
        .insert_header((
            "x-rudder-signature",
            signature(chat_secret, stamp, array_body),
        ))
        .insert_header(("idempotency-key", "fixture-chat-output"))
        .send_body(array_body)
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::ACCEPTED);
    let chat_run: Value = response.json().await.unwrap();
    assert_eq!(chat_run["status"], "running");
    assert!(chat_run["linkedIssueId"].is_null());
    assert_eq!(
        chat_run["triggerPayload"],
        json!(["array-trigger-payload", {"number":2}])
    );
    let sent: String = sqlx::query_scalar("SELECT body FROM chat_messages WHERE id=$1::uuid")
        .bind(chat_run["startedChatMessageId"].as_str())
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert!(
        sent.contains(&format!("Trigger payload: {array_body}")),
        "{sent}"
    );
    let completed = chat_terminal(&client, &base, token, chat_automation, &chat_run["id"]).await;
    assert_eq!(completed["status"], "completed", "{completed}");
    assert!(
        completed["terminalChatMessageId"].is_string(),
        "{completed}"
    );
    let terminal: (String, String) = sqlx::query_as("SELECT m.body,m.structured_payload->'automationChatRun'->>'status' FROM automation_runs ar JOIN chat_messages m ON m.org_id=ar.org_id AND m.id=ar.terminal_chat_message_id WHERE ar.id=$1::uuid")
        .bind(chat_run["id"].as_str()).fetch_one(&db.pool).await.unwrap();
    assert_eq!(
        terminal,
        ("synthetic automation result".into(), "completed".into())
    );
    let cleanup: (String, bool, bool, bool) = sqlx::query_as("SELECT h.status,h.process_exited_at IS NOT NULL,h.native_admission_hold,g.native_admission_hold FROM automation_runs ar JOIN chat_generations g ON g.org_id=ar.org_id AND g.source_message_id=ar.started_chat_message_id JOIN heartbeat_runs h ON h.org_id=g.org_id AND h.chat_generation_id=g.id WHERE ar.id=$1::uuid")
        .bind(chat_run["id"].as_str()).fetch_one(&db.pool).await.unwrap();
    assert_eq!(cleanup, ("succeeded".into(), true, false, false));

    let malformed_adapter = r#"prompt=$(cat)
marker=$(printf '%s' "$prompt" | grep -Eo '__RUDDER_RESULT_[0-9a-f-]{36}__' | head -n 1)
test -n "$marker" || exit 2
printf 'Visible progress from the adapter\n%s{unfinished\n' "$marker""#;
    sqlx::query("UPDATE agents SET agent_runtime_config=$2::jsonb WHERE id=$1::uuid")
        .bind(&agent)
        .bind(json!({"command":"/bin/sh","args":["-c",malformed_adapter],"cwd":cwd}))
        .execute(&db.pool)
        .await
        .unwrap();
    let (status, malformed) = call(
        &client,
        &base,
        token,
        Method::POST,
        &format!("/api/automations/{chat_automation}/run"),
        json!({"idempotencyKey":"fixture-malformed"}),
    )
    .await;
    assert_eq!(status, StatusCode::ACCEPTED, "{malformed}");
    let malformed = chat_terminal(&client, &base, token, chat_automation, &malformed["id"]).await;
    assert_eq!(malformed["status"], "failed", "{malformed}");
    let shown: String = sqlx::query_scalar("SELECT body FROM chat_messages WHERE id=$1::uuid")
        .bind(malformed["terminalChatMessageId"].as_str())
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(shown, "Visible progress from the adapter");
    let issues: i64 =
        sqlx::query_scalar("SELECT count(*) FROM issues WHERE org_id=$1::uuid AND origin_id=$2")
            .bind(support::ORG)
            .bind(chat_automation)
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_eq!(issues, 0);
    assert_eq!(hits.load(Ordering::SeqCst), 0);
    control.stop(true).await;
    task.await.unwrap().unwrap();
    node_control.stop(true).await;
    node_task.await.unwrap().unwrap();
}
