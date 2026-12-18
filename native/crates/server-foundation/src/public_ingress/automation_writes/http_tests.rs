use super::*;
use crate::{
    ACTOR_ENVELOPE_AUDIENCE, ACTOR_ENVELOPE_HEADER, ACTOR_ENVELOPE_REQUEST_ID_HEADER,
    ActorEnvelope, ActorIdentity, ServerRuntime, unix_time_seconds,
};
use actix_web::{App, HttpServer};
use sqlx::PgPool;
use std::{
    env,
    net::TcpListener,
    sync::atomic::{AtomicUsize, Ordering},
};

const ENVELOPE_KEY: &[u8] = b"automation-write-test-envelope-key";

async fn signed_post(
    client: &awc::Client,
    base: &str,
    (path, scope, action): (&str, &str, &str),
    (actor_kind, actor_id, session_id): (&str, &str, &str),
    body: Value,
) -> (StatusCode, Value) {
    let bytes = serde_json::to_vec(&body).unwrap();
    let request_id = Uuid::new_v4().to_string();
    let now = unix_time_seconds();
    let envelope = ActorEnvelope::new(
        ActorIdentity::new(actor_kind, actor_id).unwrap(),
        scope,
        session_id,
        1,
        ACTOR_ENVELOPE_AUDIENCE,
        "POST",
        path,
        action,
        &bytes,
        &request_id,
        Uuid::new_v4().to_string(),
        now,
        now + 60,
    )
    .unwrap()
    .sign_with_key(&SigningKey::new(ENVELOPE_KEY).unwrap())
    .unwrap();
    let mut response = client
        .post(format!("{base}{path}"))
        .insert_header((header::CONTENT_TYPE, "application/json"))
        .insert_header((
            ACTOR_ENVELOPE_HEADER,
            serde_json::to_string(&envelope).unwrap(),
        ))
        .insert_header((ACTOR_ENVELOPE_REQUEST_ID_HEADER, request_id))
        .send_body(bytes)
        .await
        .unwrap();
    (response.status(), response.json().await.unwrap())
}

async fn call(
    client: &awc::Client,
    base: &str,
    method: Method,
    path: &str,
    token: Option<&str>,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let mut request = client.request(method, format!("{base}{path}"));
    if let Some(token) = token {
        request = request.insert_header((header::AUTHORIZATION, format!("Bearer {token}")));
    }
    let mut response = if let Some(body) = body {
        request.send_json(&body).await.unwrap()
    } else {
        request.send().await.unwrap()
    };
    let status = response.status();
    let value = if status == StatusCode::NO_CONTENT {
        Value::Null
    } else {
        response.json().await.unwrap()
    };
    (status, value)
}
async fn snapshot(pool: &PgPool, org: &str) -> String {
    // A rollback must preserve existing receipts and create none. The running
    // outbox worker can still advance delivery metadata on those receipts.
    sqlx::query_scalar(
        "SELECT jsonb_build_array(
            (SELECT jsonb_agg(to_jsonb(t) ORDER BY t.id) FROM automations t WHERE org_id=$1::uuid),
            (SELECT jsonb_agg(to_jsonb(t) ORDER BY t.id) FROM automation_triggers t WHERE org_id=$1::uuid),
            (SELECT jsonb_agg(to_jsonb(t) ORDER BY t.id) FROM organization_secrets t WHERE org_id=$1::uuid),
            (SELECT jsonb_agg(to_jsonb(v) ORDER BY v.id) FROM organization_secret_versions v JOIN organization_secrets t ON t.id=v.secret_id WHERE t.org_id=$1::uuid),
            (SELECT jsonb_agg(to_jsonb(t) ORDER BY t.id) FROM activity_log t WHERE org_id=$1::uuid),
            (SELECT jsonb_agg(to_jsonb(t) - ARRAY['state', 'attempts', 'next_attempt_at',
               'published_at', 'last_error'] ORDER BY t.id)
             FROM organization_mutation_outbox t WHERE org_id=$1::uuid)
        )::text",
    )
    .bind(org)
    .fetch_one(pool)
    .await
    .unwrap()
}

#[actix_web::test]
#[ignore = "requires migrated disposable RUDDER_NATIVE_AUTH_TEST_DATABASE_URL and isolated secrets key file"]
async fn native_automation_management_preserves_full_journey_permissions_secret_schedule_atomicity_and_no_fallback()
 {
    let url = env::var("RUDDER_NATIVE_AUTH_TEST_DATABASE_URL").unwrap();
    assert!(
        url::Url::parse(&url)
            .unwrap()
            .path()
            .to_ascii_lowercase()
            .contains("test")
    );
    assert!(
        env::var_os("RUDDER_SECRETS_MASTER_KEY_FILE").is_some(),
        "use an isolated synthetic master-key file"
    );
    let pool = PgPool::connect(&url).await.unwrap();
    let suffix = Uuid::new_v4().simple().to_string();
    let org = Uuid::new_v4().to_string();
    let foreign = Uuid::new_v4().to_string();
    for (id, label) in [(&org, "own"), (&foreign, "foreign")] {
        sqlx::query(
            "INSERT INTO organizations(id,name,url_key,issue_prefix) VALUES($1::uuid,$2,$3,$4)",
        )
        .bind(id)
        .bind(format!("Automation writes {label}"))
        .bind(format!("automation-write-{suffix}-{label}"))
        .bind(format!("AW{}{}", &suffix[..6], label))
        .execute(&pool)
        .await
        .unwrap();
    }
    let user = format!("automation-write-user-{suffix}");
    let foreign_user = format!("automation-write-foreign-{suffix}");
    let token = format!("automation-write-key-{suffix}");
    let foreign_token = format!("automation-write-foreign-key-{suffix}");
    for (user, org, token) in [
        (&user, &org, &token),
        (&foreign_user, &foreign, &foreign_token),
    ] {
        sqlx::query("INSERT INTO \"user\"(id,name,email,created_at,updated_at) VALUES($1,'Automation fixture',$2,now(),now())").bind(user).bind(format!("{user}@invalid.test")).execute(&pool).await.unwrap();
        sqlx::query("INSERT INTO organization_memberships(org_id,principal_type,principal_id,status) VALUES($1::uuid,'user',$2,'active')").bind(org).bind(user).execute(&pool).await.unwrap();
        sqlx::query(
            "INSERT INTO board_api_keys(user_id,name,key_hash) VALUES($1,'Automation fixture',$2)",
        )
        .bind(user)
        .bind(crate::native_bearer_auth::hash_token(token))
        .execute(&pool)
        .await
        .unwrap();
    }
    let agent: String = sqlx::query_scalar("INSERT INTO agents(org_id,name,role,status) VALUES($1::uuid,'Automation fixture agent','general','idle') RETURNING id::text").bind(&org).fetch_one(&pool).await.unwrap();
    let agent_token = format!("automation-write-agent-{suffix}");
    sqlx::query("INSERT INTO agent_api_keys(org_id,agent_id,name,key_hash) VALUES($1::uuid,$2::uuid,'Automation fixture',$3)").bind(&org).bind(&agent).bind(crate::native_bearer_auth::hash_token(&agent_token)).execute(&pool).await.unwrap();
    let count = Arc::new(AtomicUsize::new(0));
    let node_listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let upstream = format!("http://{}", node_listener.local_addr().unwrap());
    let node = HttpServer::new({
        let count = count.clone();
        move || {
            let count = count.clone();
            App::new().default_service(web::to(move || {
                count.fetch_add(1, Ordering::SeqCst);
                async {
                    HttpResponse::InternalServerError()
                        .json(json!({"error":"Node fallback must not execute"}))
                }
            }))
        }
    })
    .workers(1)
    .listen(node_listener)
    .unwrap()
    .run();
    let node_control = node.handle();
    let node_task = actix_web::rt::spawn(node);
    let private_runtime = ServerRuntime::bind(ServerConfig {
        database_url: Some(url),
        actor_envelope_key: Some(SigningKey::new(ENVELOPE_KEY).unwrap()),
        workers: 1,
        ..ServerConfig::default()
    })
    .unwrap();
    let private_base = format!("http://{}", private_runtime.bound_addr());
    let private_control = private_runtime.control();
    let foundation = private_control.state.clone();
    let mut config = PublicIngressConfig::new(
        "127.0.0.1:0".parse().unwrap(),
        &upstream,
        "automation-write-test-forwarding-key",
    )
    .unwrap();
    config.identity_auth = Some(
        crate::public_ingress_config::NativeIdentityAuthConfig::new(
            "automation-write-test-identity-assertion-key-0001",
            "automation-write-test-agent-jwt-secret-0001",
            "rudder-test",
            "rudder-api",
            false,
        )
        .unwrap(),
    );
    let runtime = PublicIngressRuntime::bind(config, foundation.clone()).unwrap();
    let base = format!("http://{}", runtime.bound_addr());
    let control = runtime.control();
    let task = actix_web::rt::spawn(runtime.run());
    let private_task = actix_web::rt::spawn(private_runtime.run());
    let client = awc::Client::default();

    let collection = format!("/api/orgs/{org}/automations");
    let body = json!({"title":"  Synthetic recurring work  ","instructions":"Canonical instructions","description":"Legacy instructions","assigneeAgentId":agent,"assigneeAgentRuntimeOverrides":{"agentRuntimeConfig":{"model":"synthetic-model"}},"notifyOnIssueCreated":true,"ignored":true});
    let before = snapshot(&pool, &org).await;
    assert_eq!(
        call(
            &client,
            &base,
            Method::POST,
            &collection,
            None,
            Some(body.clone())
        )
        .await
        .0,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        call(
            &client,
            &base,
            Method::POST,
            &collection,
            Some(&foreign_token),
            Some(body.clone())
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        call(
            &client,
            &base,
            Method::POST,
            &collection,
            Some(&token),
            Some(body.clone())
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(snapshot(&pool, &org).await, before);
    sqlx::query("INSERT INTO principal_permission_grants(org_id,principal_type,principal_id,permission_key) VALUES($1::uuid,'user',$2,'tasks:assign')").bind(&org).bind(&user).execute(&pool).await.unwrap();
    let (status, created) = call(
        &client,
        &base,
        Method::POST,
        &collection.to_uppercase(),
        Some(&token),
        Some(body.clone()),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{created}");
    assert_eq!(created["title"], "Synthetic recurring work");
    assert_eq!(created["description"], "Canonical instructions");
    assert_eq!(created["outputMode"], "track_issue");
    assert_eq!(created["notifyOnIssueCreatedUserId"], user);
    assert!(created.get("ignored").is_none());
    assert!(created["createdAt"].as_str().unwrap().ends_with('Z'));
    let id = created["id"].as_str().unwrap();
    let path = format!("/api/automations/{id}");
    let triggers = format!("{path}/triggers");
    let encoded_id = format!("%{:02X}{}", id.as_bytes()[0], &id[1..]);
    assert_eq!(
        call(
            &client,
            &base,
            Method::PATCH,
            &format!("/API/AUTOMATIONS/{encoded_id}/"),
            Some(&token),
            Some(json!({"title":"Synthetic recurring work"}))
        )
        .await
        .0,
        StatusCode::OK
    );

    let other_agent:String=sqlx::query_scalar("INSERT INTO agents(org_id,name,role,status) VALUES($1::uuid,'Other automation fixture','general','idle') RETURNING id::text").bind(&org).fetch_one(&pool).await.unwrap();
    let foreign_agent:String=sqlx::query_scalar("INSERT INTO agents(org_id,name,role,status) VALUES($1::uuid,'Foreign automation fixture','general','idle') RETURNING id::text").bind(&foreign).fetch_one(&pool).await.unwrap();
    assert_eq!(
        call(
            &client,
            &base,
            Method::PATCH,
            &path,
            Some(&agent_token),
            Some(json!({"assigneeAgentId":other_agent}))
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        call(
            &client,
            &base,
            Method::PATCH,
            &path,
            Some(&token),
            Some(json!({"assigneeAgentId":foreign_agent}))
        )
        .await
        .0,
        StatusCode::UNPROCESSABLE_ENTITY
    );
    assert_eq!(
        call(
            &client,
            &base,
            Method::PATCH,
            &path,
            Some(&foreign_token),
            Some(json!({"title":"foreign"}))
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    let audits: i64 = sqlx::query_scalar("SELECT count(*) FROM activity_log WHERE org_id=$1::uuid")
        .bind(&org)
        .fetch_one(&pool)
        .await
        .unwrap();
    let updated=call(&client,&base,Method::PATCH,&path,Some(&token),Some(json!({"assigneeAgentId":other_agent,"outputMode":"chat_output","notifyOnIssueCreated":true,"description":null}))).await;
    assert_eq!(updated.0, StatusCode::OK);
    assert_eq!(updated.1["assigneeAgentRuntimeOverrides"], Value::Null);
    assert_eq!(updated.1["notifyOnIssueCreated"], false);
    assert_eq!(updated.1["description"], Value::Null);
    let after_audits: i64 =
        sqlx::query_scalar("SELECT count(*) FROM activity_log WHERE org_id=$1::uuid")
            .bind(&org)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(after_audits, audits + 1, "definition PATCH emits activity");
    let update_receipts: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM activity_log a JOIN organization_mutation_outbox o ON o.activity_id=a.id AND o.org_id=a.org_id WHERE a.org_id=$1::uuid AND a.action='automation.updated' AND a.entity_type='automation' AND a.entity_id=$2 AND a.actor_type='user' AND a.actor_id=$3 AND a.details=jsonb_build_object('title',$4::text,'assigneeAgentId',$5::text) AND o.event_type='activity.logged' AND o.payload->>'action'=a.action AND o.payload->>'entityType'=a.entity_type AND o.payload->>'entityId'=a.entity_id AND o.payload->>'actorType'=a.actor_type AND o.payload->>'actorId'=a.actor_id AND o.payload->'details'=a.details",
    )
    .bind(&org)
    .bind(id)
    .bind(&user)
    .bind(updated.1["title"].as_str().unwrap())
    .bind(&other_agent)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(
        update_receipts, 1,
        "definition PATCH emits its bound outbox"
    );
    let token_hash = crate::native_bearer_auth::hash_token(&token);
    let key_id: String =
        sqlx::query_scalar("SELECT id::text FROM board_api_keys WHERE key_hash=$1")
            .bind(&token_hash)
            .fetch_one(&pool)
            .await
            .unwrap();
    let command = json!({
        "automationId": format!("{{{}}}", id.replace('-', "").to_uppercase()),
        "credential": {"kind": "bearerKey", "tokenHash": token_hash},
        "patch": {"assigneeAgentId": agent, "title": "  Private definition update  "}
    });
    assert_eq!(
        call(
            &client,
            &private_base,
            Method::POST,
            PRIVATE_UPDATE_PATH,
            None,
            Some(command.clone()),
        )
        .await
        .0,
        StatusCode::UNAUTHORIZED
    );
    let (status, updated) = signed_post(
        &client,
        &private_base,
        (PRIVATE_UPDATE_PATH, UPDATE_SCOPE, UPDATE_ACTION),
        ("user", &user, &format!("board-key:{key_id}")),
        command,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{updated}");
    assert_eq!(updated["id"], id);
    assert_eq!(updated["assigneeAgentId"], agent);
    assert_eq!(updated["title"], "Private definition update");
    let agent_created = call(
        &client,
        &base,
        Method::POST,
        &collection,
        Some(&agent_token),
        Some(json!({"title":"Agent owned","assigneeAgentId":agent})),
    )
    .await;
    assert_eq!(agent_created.0, StatusCode::CREATED);
    assert_eq!(agent_created.1["createdByAgentId"], agent);
    assert_eq!(agent_created.1["createdByUserId"], Value::Null);
    assert_eq!(call(&client,&base,Method::POST,&triggers,Some(&token),Some(json!({"kind":"schedule","cronExpression":"* * * * *","timezone":"Invalid/Synthetic"}))).await.0,StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(
        call(
            &client,
            &base,
            Method::POST,
            &triggers,
            Some(&token),
            Some(json!({"kind":"schedule","cronExpression":"60 * * * *","timezone":"UTC"}))
        )
        .await
        .0,
        StatusCode::UNPROCESSABLE_ENTITY
    );
    let schedule = call(
        &client,
        &base,
        Method::POST,
        &triggers,
        Some(&token),
        Some(json!({"kind":"schedule","cronExpression":"* * * * *","timezone":"asia/shanghai"})),
    )
    .await;
    assert_eq!(schedule.0, StatusCode::CREATED, "{}", schedule.1);
    assert_eq!(schedule.1["secretMaterial"], Value::Null);
    assert_eq!(schedule.1["trigger"]["timezone"], "asia/shanghai");
    let schedule_id = schedule.1["trigger"]["id"].as_str().unwrap();
    let schedule_path = format!("/api/automation-triggers/{schedule_id}");
    sqlx::query(
        "UPDATE automation_triggers SET next_run_at='2000-01-01T00:00:00Z' WHERE id=$1::uuid",
    )
    .bind(schedule_id)
    .execute(&pool)
    .await
    .unwrap();
    let schedule_update = call(
        &client,
        &base,
        Method::PATCH,
        &schedule_path,
        Some(&token),
        Some(json!({"label":"Label-only update","enabled":false})),
    )
    .await;
    assert_eq!(schedule_update.0, StatusCode::OK);
    assert_ne!(schedule_update.1["nextRunAt"], "2000-01-01T00:00:00.000Z");
    assert_eq!(schedule_update.1["enabled"], false);
    assert_eq!(
        call(
            &client,
            &base,
            Method::PATCH,
            &schedule_path,
            Some(&token),
            Some(json!({"timezone":null}))
        )
        .await
        .0,
        StatusCode::UNPROCESSABLE_ENTITY
    );
    let hook = call(
        &client,
        &base,
        Method::POST,
        &triggers,
        Some(&agent_token),
        Some(json!({"kind":"webhook","signingMode":"hmac_sha256","replayWindowSec":600})),
    )
    .await;
    assert_eq!(hook.0, StatusCode::CREATED, "{}", hook.1);
    let hook_id = hook.1["trigger"]["id"].as_str().unwrap();
    let secret_id = hook.1["trigger"]["secretId"].as_str().unwrap();
    let hook_path = format!("/api/automation-triggers/{hook_id}");
    let rotate = format!("{hook_path}/rotate-secret");
    let secret = hook.1["secretMaterial"]["webhookSecret"].as_str().unwrap();
    assert_eq!(secret.len(), 48);
    let api = std::env::var("RUDDER_NATIVE_HOST_API_URL")
        .or_else(|_| std::env::var("RUDDER_API_URL"))
        .unwrap_or_else(|_| "undefined".to_owned());
    assert_eq!(
        hook.1["secretMaterial"]["webhookUrl"],
        format!(
            "{api}/api/automation-triggers/public/{}/fire",
            hook.1["trigger"]["publicId"].as_str().unwrap()
        )
    );
    let stored:(String,String,String)=sqlx::query_as("SELECT s.created_by_agent_id::text,v.material::text,v.value_sha256 FROM organization_secrets s JOIN organization_secret_versions v ON v.secret_id=s.id WHERE s.id=$1::uuid").bind(secret_id).fetch_one(&pool).await.unwrap();
    assert_eq!(stored.0, agent);
    assert!(!stored.1.contains(secret));
    assert!(stored.1.contains("local_encrypted_v1"));
    use sha2::{Digest, Sha256};
    assert_eq!(stored.2, format!("{:x}", Sha256::digest(secret.as_bytes())));
    let rotated = call(
        &client,
        &base,
        Method::POST,
        &rotate,
        Some(&agent_token),
        Some(json!({})),
    )
    .await;
    assert_eq!(rotated.0, StatusCode::OK);
    assert_eq!(
        rotated.1["trigger"]["publicId"],
        hook.1["trigger"]["publicId"]
    );
    assert_ne!(rotated.1["secretMaterial"]["webhookSecret"], secret);
    let version: i32 =
        sqlx::query_scalar("SELECT latest_version FROM organization_secrets WHERE id=$1::uuid")
            .bind(secret_id)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(version, 2);
    let secret_events: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM activity_log WHERE org_id=$1::uuid AND action LIKE 'secret.%'",
    )
    .bind(&org)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(
        secret_events, 0,
        "Automation secret creation has only trigger audit"
    );

    let organization_chat = async |org: &str| {
        sqlx::query_scalar::<_, String>(
            "INSERT INTO chat_conversations(org_id,title) VALUES($1::uuid,'Trigger creation fixture') RETURNING id::text",
        )
        .bind(org)
        .fetch_one(&pool)
        .await
        .unwrap()
    };
    let conversation = organization_chat(&org).await;
    let foreign_conversation = organization_chat(&foreign).await;
    let run_id = sqlx::query_scalar::<_, String>(
        "INSERT INTO heartbeat_runs(org_id,agent_id,status,chat_conversation_id) VALUES($1::uuid,$2::uuid,'succeeded',$3::uuid) RETURNING id::text",
    )
    .bind(&org)
    .bind(&agent)
    .bind(&conversation)
    .fetch_one(&pool)
    .await
    .unwrap();
    let host_route = (
        PRIVATE_TRIGGER_CREATE_HOST_PATH,
        TRIGGER_CREATE_HOST_SCOPE,
        TRIGGER_CREATE_HOST_ACTION,
    );
    let request_route = (
        PRIVATE_TRIGGER_CREATE_PATH,
        TRIGGER_CREATE_SCOPE,
        TRIGGER_CREATE_ACTION,
    );
    let host_actor = ("anonymous", "anonymous", "none:unknown");
    let host_create =
        async |body| signed_post(&client, &private_base, host_route, host_actor, body).await;
    let chat_cmd = json!({
        "organizationId":org, "automationId":id, "apiUrl":"http://fixture.invalid",
        "origin":{"kind":"chat","agentId":agent,"userId":user,"runId":run_id,"conversationId":conversation},
        "trigger":{"kind":"schedule","cronExpression":"* * * * *","timezone":"UTC"}
    });
    let before = snapshot(&pool, &org).await;
    assert_eq!(
        call(
            &client,
            &private_base,
            Method::POST,
            PRIVATE_TRIGGER_CREATE_HOST_PATH,
            None,
            Some(chat_cmd.clone())
        )
        .await
        .0,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        signed_post(
            &client,
            &private_base,
            host_route,
            ("agent", &agent, "agent-test"),
            chat_cmd.clone()
        )
        .await
        .0,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        signed_post(&client, &private_base, request_route, host_actor, json!({}))
            .await
            .0,
        StatusCode::UNAUTHORIZED
    );
    for (path, value, expected) in [
        ("/organizationId", json!(foreign), StatusCode::NOT_FOUND),
        (
            "/origin/conversationId",
            json!(foreign_conversation),
            StatusCode::NOT_FOUND,
        ),
        ("/origin/agentId", json!(other_agent), StatusCode::FORBIDDEN),
        (
            "/trigger",
            json!({"kind":"webhook"}),
            StatusCode::UNPROCESSABLE_ENTITY,
        ),
    ] {
        let mut command = chat_cmd.clone();
        *command.pointer_mut(path).unwrap() = value;
        assert_eq!(host_create(command).await.0, expected, "{path}");
    }
    assert_eq!(snapshot(&pool, &org).await, before);
    let (status, chat_trigger) = host_create(chat_cmd.clone()).await;
    assert_eq!(status, StatusCode::CREATED, "{chat_trigger}");
    assert_eq!(chat_trigger["trigger"]["createdByAgentId"], agent);
    assert_eq!(chat_trigger["trigger"]["createdByUserId"], user);
    assert_eq!(chat_trigger["trigger"]["updatedByUserId"], user);
    assert!(chat_trigger["trigger"]["nextRunAt"].is_string());
    let chat_activity = sqlx::query_scalar::<_, String>(
        "SELECT jsonb_build_object('actorId',a.actor_id,'agentId',a.agent_id,'runId',a.run_id,'details',a.details)::text FROM activity_log a JOIN organization_mutation_outbox o ON o.activity_id=a.id AND o.org_id=a.org_id WHERE a.org_id=$1::uuid AND a.action='automation.trigger_created' AND a.entity_id=$2 AND o.payload->>'runId'=a.run_id::text",
    )
    .bind(&org)
    .bind(chat_trigger["trigger"]["id"].as_str().unwrap())
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(&chat_activity).unwrap(),
        json!({
            "actorId":agent, "agentId":agent, "runId":run_id,
            "details":{"automationId":id,"kind":"schedule","source":"chat_automation_create","chatConversationId":conversation}
        })
    );

    let portable_label = "x".repeat(121);
    let import_cmd = json!({
        "organizationId":org, "automationId":id, "apiUrl":"http://fixture.invalid",
        "origin":{"kind":"import","userId":null},
        "trigger":{"kind":"webhook","label":portable_label,"signingMode":"hmac_sha256","replayWindowSec":12}
    });
    let (status, imported) = host_create(import_cmd.clone()).await;
    assert_eq!(status, StatusCode::CREATED, "{imported}");
    assert_eq!(imported["trigger"]["createdByAgentId"], Value::Null);
    assert_eq!(imported["trigger"]["createdByUserId"], Value::Null);
    assert_eq!(imported["trigger"]["label"], portable_label);
    assert_eq!(imported["trigger"]["replayWindowSec"], 12);
    let (secret_user, material, audit_count): (Option<String>, String, i64) = sqlx::query_as(
        "SELECT s.created_by_user_id,v.material::text,(SELECT count(*) FROM activity_log WHERE org_id=s.org_id AND action='automation.trigger_created' AND entity_id=$2) FROM organization_secrets s JOIN organization_secret_versions v ON v.secret_id=s.id WHERE s.id=$1::uuid",
    )
    .bind(imported["trigger"]["secretId"].as_str().unwrap())
    .bind(imported["trigger"]["id"].as_str().unwrap())
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(secret_user, None);
    assert!(material.contains("local_encrypted_v1"));
    assert_eq!(audit_count, 0);

    let private_create_route = (PRIVATE_CREATE_PATH, CREATE_SCOPE, CREATE_ACTION);
    let host_definition_route = (
        PRIVATE_CREATE_HOST_PATH,
        CREATE_HOST_SCOPE,
        CREATE_HOST_ACTION,
    );
    let host_definition_create = async |body| {
        signed_post(
            &client,
            &private_base,
            host_definition_route,
            host_actor,
            body,
        )
        .await
    };
    let mut large_inline_definition = body.clone();
    let large_description = "i".repeat(1024 * 1024 + 1);
    large_inline_definition["instructions"] = json!(large_description);
    let definition_request = json!({
        "organizationId": org,
        "credential": {"kind": "bearerKey", "tokenHash": token_hash},
        "definition": large_inline_definition,
    });
    let (status, off_definition) = signed_post(
        &client,
        &private_base,
        private_create_route,
        ("user", &user, &format!("board-key:{key_id}")),
        definition_request,
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    assert!(off_definition["description"].as_str() == Some(&large_description));
    assert_eq!(off_definition["notifyOnIssueCreatedUserId"], user);

    let host_chat_definition = json!({
        "organizationId": org,
        "origin": chat_cmd["origin"],
        "definition": {"title": "Chat creates its own schedule", "assigneeAgentId": agent, "outputMode": "chat_output"},
        "triggers": [chat_cmd["trigger"]],
    });
    let before = snapshot(&pool, &org).await;
    let mut wrong_conversation = host_chat_definition.clone();
    wrong_conversation["origin"]["conversationId"] = json!(foreign_conversation);
    assert_eq!(
        host_definition_create(wrong_conversation).await.0,
        StatusCode::NOT_FOUND
    );
    let mut zero_triggers = host_chat_definition.clone();
    zero_triggers["triggers"] = json!([]);
    assert_eq!(
        host_definition_create(zero_triggers).await.0,
        StatusCode::UNPROCESSABLE_ENTITY
    );
    assert_eq!(snapshot(&pool, &org).await, before);
    let (status, created_from_chat) = host_definition_create(host_chat_definition.clone()).await;
    assert_eq!(status, StatusCode::CREATED, "{created_from_chat}");
    let chat_automation = &created_from_chat["automation"];
    assert_eq!(chat_automation["createdByUserId"], user);
    assert_eq!(chat_automation["createdByAgentId"], agent);
    assert_eq!(chat_automation["chatConversationId"], Value::Null);
    let chat_schedule = &created_from_chat["triggers"][0];
    assert_eq!(chat_schedule["createdByUserId"], user);
    let chat_audits: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM activity_log a JOIN organization_mutation_outbox o ON o.activity_id=a.id WHERE a.org_id=$1::uuid AND a.run_id=$2::uuid AND a.details->>'chatConversationId'=$3 AND ((a.action='automation.created' AND a.entity_id=$4) OR (a.action='automation.trigger_created' AND a.entity_id=$5))",
    ).bind(&org).bind(&run_id).bind(&conversation).bind(chat_automation["id"].as_str().unwrap())
        .bind(chat_schedule["id"].as_str().unwrap()).fetch_one(&pool).await.unwrap();
    assert_eq!(chat_audits, 2);

    let long_title = format!("  {}  ", "x".repeat(201));
    let mut host_import_definition = json!({
        "organizationId": org,
        "origin": {"kind": "import", "userId": null},
        "definition": {"title": long_title, "assigneeAgentId": agent},
        "triggers": [import_cmd["trigger"], {"kind":"api"}],
    });
    let before = snapshot(&pool, &org).await;
    host_import_definition["triggers"][1] = json!({"kind":"schedule","cronExpression":"invalid"});
    assert_eq!(
        host_definition_create(host_import_definition.clone())
            .await
            .0,
        StatusCode::UNPROCESSABLE_ENTITY
    );
    assert_eq!(snapshot(&pool, &org).await, before);
    host_import_definition["triggers"][1] = json!({"kind":"api"});
    let command_directory = tempfile::Builder::new()
        .prefix("rudder-automation-create-")
        .tempdir()
        .unwrap();
    let command_file = command_directory.path().join("command.json");
    std::fs::write(
        &command_file,
        serde_json::to_vec(&host_import_definition).unwrap(),
    )
    .unwrap();
    assert_eq!(
        host_definition_create(json!({"commandFile": command_file, "sha256": "00".repeat(32)}))
            .await
            .0,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(snapshot(&pool, &org).await, before);
    let (status, created_from_import) = host_definition_create(host_import_definition).await;
    assert_eq!(status, StatusCode::CREATED, "{created_from_import}");
    assert_eq!(created_from_import["automation"]["title"], long_title);
    assert_eq!(
        created_from_import["automation"]["createdByUserId"],
        Value::Null
    );
    assert_eq!(created_from_import["triggers"][0]["label"], portable_label);
    assert_eq!(created_from_import["triggers"][0]["replayWindowSec"], 12);
    assert!(
        created_from_import["triggers"][0]
            .get("secretMaterial")
            .is_none()
    );
    assert_eq!(created_from_import["triggers"][1]["kind"], "api");

    let failure = format!("automation_write_fail_{}", &suffix[..12]);
    for target in ["activity_log", "organization_mutation_outbox"] {
        sqlx::raw_sql(&format!("CREATE FUNCTION {failure}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.org_id='{org}'::uuid THEN RAISE EXCEPTION 'synthetic automation receipt failure'; END IF; RETURN NEW; END $$; CREATE TRIGGER {failure} BEFORE INSERT ON {target} FOR EACH ROW EXECUTE FUNCTION {failure}();")).execute(&pool).await.unwrap();
        let before = snapshot(&pool, &org).await;
        assert_eq!(
            host_create(chat_cmd.clone()).await.0,
            StatusCode::INTERNAL_SERVER_ERROR
        );
        assert_eq!(
            host_definition_create(host_chat_definition.clone()).await.0,
            StatusCode::INTERNAL_SERVER_ERROR
        );
        assert_eq!(snapshot(&pool, &org).await, before);
        for (method, path, payload) in [
            (Method::POST, collection.as_str(), Some(body.clone())),
            (
                Method::PATCH,
                path.as_str(),
                Some(json!({"title":"rollback definition"})),
            ),
            (
                Method::POST,
                triggers.as_str(),
                Some(json!({"kind":"webhook"})),
            ),
            (Method::POST, rotate.as_str(), Some(json!({}))),
            (
                Method::PATCH,
                hook_path.as_str(),
                Some(json!({"label":"rollback"})),
            ),
            (Method::DELETE, hook_path.as_str(), None),
            (Method::DELETE, path.as_str(), None),
        ] {
            assert_eq!(
                call(&client, &base, method, path, Some(&token), payload)
                    .await
                    .0,
                StatusCode::INTERNAL_SERVER_ERROR
            );
            assert_eq!(snapshot(&pool, &org).await, before);
        }
        sqlx::raw_sql(&format!(
            "DROP TRIGGER {failure} ON {target}; DROP FUNCTION {failure}();"
        ))
        .execute(&pool)
        .await
        .unwrap();
    }
    sqlx::raw_sql(&format!("CREATE FUNCTION {failure}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.org_id='{org}'::uuid THEN RAISE EXCEPTION 'synthetic trigger insertion failure'; END IF; RETURN NEW; END $$; CREATE TRIGGER {failure} BEFORE INSERT ON automation_triggers FOR EACH ROW EXECUTE FUNCTION {failure}();")).execute(&pool).await.unwrap();
    let before = snapshot(&pool, &org).await;
    assert_eq!(
        host_create(import_cmd).await.0,
        StatusCode::INTERNAL_SERVER_ERROR
    );
    assert_eq!(snapshot(&pool, &org).await, before);
    sqlx::raw_sql(&format!(
        "DROP TRIGGER {failure} ON automation_triggers; DROP FUNCTION {failure}();"
    ))
    .execute(&pool)
    .await
    .unwrap();
    assert_eq!(
        call(
            &client,
            &base,
            Method::DELETE,
            &hook_path,
            Some(&token),
            None
        )
        .await
        .0,
        StatusCode::NO_CONTENT
    );
    let retained: bool =
        sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM organization_secrets WHERE id=$1::uuid)")
            .bind(secret_id)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert!(
        retained,
        "trigger deletion preserves the existing orphan-secret contract"
    );
    let second_hook = call(
        &client,
        &base,
        Method::POST,
        &triggers,
        Some(&token),
        Some(json!({"kind":"webhook"})),
    )
    .await;
    let second_secret = second_hook.1["trigger"]["secretId"].as_str().unwrap();
    // A malformed historical trigger relation must never rotate/delete a
    // secret in another organization.
    let foreign_secret:String=sqlx::query_scalar("INSERT INTO organization_secrets(org_id,name,provider,purpose,latest_version) VALUES($1::uuid,$2,'local_encrypted','user_managed',1) RETURNING id::text").bind(&foreign).bind(format!("automation-foreign-{suffix}")).fetch_one(&pool).await.unwrap();
    let corrupt_trigger:String=sqlx::query_scalar("INSERT INTO automation_triggers(org_id,automation_id,kind,public_id,secret_id) VALUES($1::uuid,$2::uuid,'webhook',$3,$4::uuid) RETURNING id::text").bind(&org).bind(id).bind(format!("synthetic-cross-org-{suffix}")).bind(&foreign_secret).fetch_one(&pool).await.unwrap();
    let foreign_before = snapshot(&pool, &foreign).await;
    assert_eq!(
        call(
            &client,
            &base,
            Method::POST,
            &format!("/api/automation-triggers/{corrupt_trigger}/rotate-secret"),
            Some(&token),
            Some(json!({}))
        )
        .await
        .0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(snapshot(&pool, &foreign).await, foreign_before);

    let mismatched_trigger: String = sqlx::query_scalar(
        "INSERT INTO automation_triggers(org_id,automation_id,kind,public_id,secret_id) VALUES($1::uuid,$2::uuid,'webhook',$3,$4::uuid) RETURNING id::text",
    )
    .bind(&foreign)
    .bind(id)
    .bind(format!("synthetic-mismatched-trigger-{suffix}"))
    .bind(second_secret)
    .fetch_one(&pool)
    .await
    .unwrap();
    let own_before = snapshot(&pool, &org).await;
    let mismatched_before = snapshot(&pool, &foreign).await;
    let (status, denial) = call(
        &client,
        &base,
        Method::POST,
        &format!("/api/automation-triggers/{mismatched_trigger}/rotate-secret"),
        Some(&token),
        Some(json!({})),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(denial, json!({"error":"Automation trigger not found"}));
    assert_eq!(snapshot(&pool, &org).await, own_before);
    assert_eq!(snapshot(&pool, &foreign).await, mismatched_before);
    sqlx::query("DELETE FROM automation_triggers WHERE id=$1::uuid")
        .bind(mismatched_trigger)
        .execute(&pool)
        .await
        .unwrap();

    let api_trigger = call(
        &client,
        &base,
        Method::POST,
        &triggers,
        Some(&token),
        Some(json!({"kind":"api"})),
    )
    .await;
    assert_eq!(api_trigger.0, StatusCode::CREATED);
    assert_eq!(api_trigger.1["secretMaterial"], Value::Null);
    assert_eq!(
        call(&client, &base, Method::DELETE, &path, Some(&token), None)
            .await
            .0,
        StatusCode::NO_CONTENT
    );
    let removed: bool = sqlx::query_scalar(
        "SELECT NOT EXISTS(SELECT 1 FROM organization_secrets WHERE id=$1::uuid)",
    )
    .bind(second_secret)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert!(removed);
    assert_eq!(snapshot(&pool, &foreign).await, foreign_before);
    let dispatched:(i64,i64,i64)=sqlx::query_as("SELECT (SELECT count(*) FROM automation_runs WHERE org_id=$1::uuid),(SELECT count(*) FROM heartbeat_runs WHERE org_id=$1::uuid),(SELECT count(*) FROM agent_wakeup_requests WHERE org_id=$1::uuid)").bind(&org).fetch_one(&pool).await.unwrap();
    assert_eq!(
        dispatched,
        (0, 1, 0),
        "management creates no execution intent beyond the pre-seeded Chat run"
    );

    assert_eq!(
        call(
            &client,
            &base,
            Method::PATCH,
            &path,
            Some(&token),
            Some(json!({}))
        )
        .await
        .0,
        StatusCode::NOT_FOUND
    );
    let activity_count: i64 =
        sqlx::query_scalar("SELECT count(*) FROM activity_log WHERE org_id=$1::uuid")
            .bind(&org)
            .fetch_one(&pool)
            .await
            .unwrap();
    let outbox_count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM organization_mutation_outbox WHERE org_id=$1::uuid",
    )
    .bind(&org)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(activity_count, outbox_count);
    let before = snapshot(&pool, &org).await;
    if let DatabaseState::Configured(native_pool) = &foundation.database {
        native_pool.close().await;
    }
    for (method, path, payload) in [
        (Method::POST, collection.as_str(), Some(body)),
        (Method::PATCH, path.as_str(), Some(json!({}))),
        (Method::DELETE, path.as_str(), None),
        (Method::POST, triggers.as_str(), Some(json!({"kind":"api"}))),
        (Method::PATCH, schedule_path.as_str(), Some(json!({}))),
        (Method::DELETE, schedule_path.as_str(), None),
        (Method::POST, rotate.as_str(), Some(json!({}))),
    ] {
        let (status, body) =
            call(&client, &base, method.clone(), path, Some(&token), payload).await;
        assert_eq!(
            status,
            StatusCode::SERVICE_UNAVAILABLE,
            "{method} {path}: {body}"
        );
    }
    assert_eq!(snapshot(&pool, &org).await, before);
    assert_eq!(count.load(Ordering::SeqCst), 0);
    control.stop(true).await;
    task.await.unwrap().unwrap();
    private_control.shutdown().await;
    private_task.await.unwrap().unwrap();
    node_control.stop(true).await;
    node_task.await.unwrap().unwrap();
    pool.close().await;
}
