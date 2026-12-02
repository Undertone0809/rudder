use super::*;
use sqlx::postgres::PgPoolOptions;

async fn scalar<T>(pool: &PgPool, sql: &str) -> T
where
    T: for<'r> sqlx::Decode<'r, Postgres> + sqlx::Type<Postgres> + Send + Unpin,
{
    sqlx::query_scalar(sql).fetch_one(pool).await.unwrap()
}

async fn prepared_statements(pool: &PgPool) -> Vec<String> {
    sqlx::query_scalar("SELECT name FROM pg_prepared_statements ORDER BY name")
        .persistent(false)
        .fetch_all(pool)
        .await
        .unwrap()
}

#[tokio::test]
#[ignore = "requires an empty disposable RUDDER_IDENTITY_RECOVERY_TEST_DATABASE_URL"]
async fn recovery_interoperates_with_leases_and_commits_epochs_credentials_and_audit_together() {
    let url = std::env::var("RUDDER_IDENTITY_RECOVERY_TEST_DATABASE_URL").unwrap();
    let db = crate::connect_identity_db(&url).unwrap(); // actual single-connection verifier pool
    assert!(scalar::<bool>(&db, "SELECT to_regnamespace('rudder_identity') IS NULL").await);
    let mut setup = db.begin().await.unwrap();
    for migration in [
        include_str!("../../packages/identity-db/src/migrations/0000_identity_base.sql"),
        include_str!("../../packages/identity-db/src/migrations/0001_bind_refresh_client.sql"),
        include_str!("../../packages/identity-db/src/migrations/0002_supabase_auth_binding.sql"),
        include_str!(
            "../../packages/identity-db/src/migrations/0003_credential_revocation_intent.sql"
        ),
    ] {
        sqlx::raw_sql(migration).execute(&mut *setup).await.unwrap();
    }
    setup.commit().await.unwrap();
    sqlx::raw_sql(r#"
      INSERT INTO rudder_identity."user"(id,name,email) SELECT u,u,u || '@example.test' FROM
        unnest(ARRAY['all','none','recent','stale','exhausted','delayed','locked','leased','unrelated','retry']) u;
      INSERT INTO rudder_identity.identity_device(id,user_id,installation_id,display_name,revoked_at)
        VALUES ('d1','all','i','label',NULL),('d2','all','j','label',NULL),
               ('old','all','k','label','2020-01-01'),('foreign','unrelated','i','label',NULL);
      INSERT INTO rudder_identity.device_access_credential(id,device_id,secret_hash,expires_at)
        SELECT id,id,'synthetic-' || id,now() + interval '1 day' FROM rudder_identity.identity_device;
      INSERT INTO rudder_identity.device_refresh_credential(id,device_id,secret_hash,client_id,expires_at)
        SELECT id,id,'synthetic-' || id,'desktop',now() + interval '1 day' FROM rudder_identity.identity_device;
      INSERT INTO rudder_identity.credential_revocation_intent
        (id,user_id,root_identity_user_id,operation,device_scope,state,provider_completed_at,updated_at,
         attempt_count,claimed_at,claim_owner,next_attempt_at)
      SELECT id,id,gen_random_uuid(),'global-sign-out', CASE WHEN id='none' THEN 'none' ELSE 'all' END,
        CASE WHEN id IN ('recent','stale') THEN 'pending-provider' ELSE 'pending-rudder' END,
        CASE WHEN id IN ('recent','stale') THEN NULL ELSE now() END,
        CASE WHEN id='stale' THEN now()-interval '16 minutes' ELSE now() END,
        CASE WHEN id='exhausted' THEN 8 ELSE 1 END,
        CASE WHEN id='leased' THEN now() WHEN id='all' THEN now()-interval '31 seconds' END,
        CASE WHEN id IN ('leased','all') THEN 'node-worker' END,
        CASE WHEN id='delayed' THEN now()+interval '1 hour'
             WHEN id='locked' THEN now()-interval '10 minutes'
             WHEN id='all' THEN now()-interval '2 minutes' ELSE now() END
      FROM unnest(ARRAY['all','none','recent','stale','exhausted','delayed','locked','leased']) id;
    "#).execute(&db).await.unwrap();

    // A Node worker holding the oldest row lock must not stall the request.
    let peer = PgPoolOptions::new()
        .max_connections(1)
        .connect(&url)
        .await
        .unwrap();
    let mut lock = peer.begin().await.unwrap();
    sqlx::query(
        "SELECT id FROM rudder_identity.credential_revocation_intent WHERE id='locked' FOR UPDATE",
    )
    .execute(&mut *lock)
    .await
    .unwrap();
    let run = |limit| recover_credential_revocation_intents(&db, "rust-worker", limit);
    let prepared = prepared_statements(&db).await;
    assert_eq!(
        run(1).await.unwrap(),
        RecoveryReport {
            completed: 1,
            failed: 0,
            escalated: 2
        }
    );
    assert_eq!(prepared_statements(&db).await, prepared);
    let completed: Vec<String> = scalar(
        &db,
        "SELECT array_agg(id ORDER BY id) FROM rudder_identity.credential_revocation_intent
         WHERE state='completed'",
    )
    .await;
    assert_eq!(completed, ["all"]);
    let epoch: i32 = scalar(
        &db,
        r#"SELECT auth_epoch FROM rudder_identity."user" WHERE id='all'"#,
    )
    .await;
    assert_eq!(epoch, 1);
    let devices: Vec<String> = scalar(
        &db,
        "SELECT array_agg(id ORDER BY id) FROM rudder_identity.identity_device
         WHERE auth_epoch=1 AND revoked_at IS NOT NULL",
    )
    .await;
    assert_eq!(devices, ["d1", "d2"]);
    for table in ["device_access_credential", "device_refresh_credential"] {
        let revoked: Vec<String> = scalar(&db, &format!(
            "SELECT array_agg(id ORDER BY id) FROM rudder_identity.{table} WHERE revoked_at IS NOT NULL"
        )).await;
        assert_eq!(revoked, ["d1", "d2"]);
    }
    let revocation: serde_json::Value = scalar(&db,
        "SELECT metadata FROM rudder_identity.security_event WHERE event_type='device.sessions.revoked'").await;
    assert_eq!(revocation, json!({"reason":"account-revoked","count":2}));
    let repairs: serde_json::Value = scalar(
        &db,
        "SELECT jsonb_agg(metadata ORDER BY user_id) FROM rudder_identity.security_event
         WHERE event_type='credential.revocation.manual_repair_required'",
    )
    .await;
    assert_eq!(
        repairs,
        json!([
            {"intentId":"exhausted","stage":"rudder","reason":"retry_budget_exhausted","operation":"global-sign-out"},
            {"intentId":"stale","stage":"provider","reason":"provider_outcome_unknown_after_timeout","operation":"global-sign-out"}
        ])
    );
    assert_eq!(run(1).await.unwrap().completed, 1); // only scope=none is eligible
    assert_eq!(
        scalar::<i32>(
            &db,
            r#"SELECT auth_epoch FROM rudder_identity."user" WHERE id='none'"#
        )
        .await,
        0
    );
    assert_eq!(run(8).await.unwrap(), RecoveryReport::default());
    lock.rollback().await.unwrap();
    let (left, right) = tokio::join!(
        run(1),
        recover_credential_revocation_intents(&peer, "peer-worker", 1)
    );
    assert_eq!(left.unwrap().completed + right.unwrap().completed, 1);
    let completions: i64 = scalar(
        &db,
        "SELECT count(*) FROM rudder_identity.security_event
         WHERE user_id='locked' AND event_type='credential.revocation.completed'",
    )
    .await;
    assert_eq!(completions, 1);
    assert_eq!(
        scalar::<String>(
            &db,
            "SELECT claim_owner FROM rudder_identity.credential_revocation_intent WHERE id='leased'"
        )
        .await,
        "node-worker"
    );

    // Fail completion after epoch, credential, and audit writes. Roll everything
    // back, release the lease and schedule the same retry the Node worker reads.
    sqlx::raw_sql(r#"
      INSERT INTO rudder_identity.identity_device(id,user_id,installation_id,display_name) VALUES ('retry-d','retry','test','fixture');
      INSERT INTO rudder_identity.credential_revocation_intent(id,user_id,root_identity_user_id,operation,device_scope,state,provider_completed_at,attempt_count)
      VALUES ('retry','retry',gen_random_uuid(),'password-reset','all','pending-rudder',now(),6);
      ALTER TABLE rudder_identity.security_event ADD CONSTRAINT fixture_completion_failure
        CHECK (user_id <> 'retry' OR event_type <> 'credential.revocation.completed');
    "#).execute(&db).await.unwrap();
    let prepared = prepared_statements(&db).await;
    assert_eq!(
        run(1).await.unwrap(),
        RecoveryReport {
            completed: 0,
            failed: 1,
            escalated: 0
        }
    );
    assert_eq!(prepared_statements(&db).await, prepared);
    assert_eq!(
        scalar::<i32>(
            &db,
            r#"SELECT auth_epoch FROM rudder_identity."user" WHERE id='retry'"#
        )
        .await,
        0
    );
    assert!(scalar::<bool>(&db,"SELECT revoked_at IS NULL AND auth_epoch=0 FROM rudder_identity.identity_device WHERE id='retry-d'").await);
    let retry_scheduled: bool = scalar(
        &db,
        "SELECT state='pending-rudder' AND claim_owner IS NULL AND claimed_at IS NULL
          AND attempt_count=7 AND last_error IS NOT NULL
          AND next_attempt_at BETWEEN now()+interval '55 seconds' AND now()+interval '61 seconds'
         FROM rudder_identity.credential_revocation_intent WHERE id='retry'",
    )
    .await;
    assert!(retry_scheduled);
    let events: serde_json::Value = scalar(&db,
        "SELECT jsonb_agg(jsonb_build_array(event_type, metadata)) FROM rudder_identity.security_event
         WHERE user_id='retry'").await;
    assert_eq!(
        events,
        json!([["credential.revocation.retry_required",
        {"intentId":"retry","operation":"password-reset","stage":"rudder"}]])
    );
    assert_eq!(run(1).await.unwrap(), RecoveryReport::default());
    sqlx::raw_sql(
        "ALTER TABLE rudder_identity.security_event DROP CONSTRAINT fixture_completion_failure;
         UPDATE rudder_identity.credential_revocation_intent SET next_attempt_at=now() WHERE id='retry'"
    ).execute(&db).await.unwrap();
    assert_eq!(run(1).await.unwrap().completed, 1);
    let revocation: serde_json::Value = scalar(
        &db,
        "SELECT metadata FROM rudder_identity.security_event
         WHERE user_id='retry' AND event_type='device.sessions.revoked'",
    )
    .await;
    assert_eq!(revocation, json!({"reason":"password-reset","count":1}));
    let completed: bool = scalar(
        &db,
        "SELECT claim_owner IS NULL AND last_error IS NULL AND rudder_completed_at IS NOT NULL
         FROM rudder_identity.credential_revocation_intent WHERE id='retry'",
    )
    .await;
    assert!(completed);
}
