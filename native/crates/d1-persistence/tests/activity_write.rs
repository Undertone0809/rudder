#![allow(dead_code)]
mod support;

use rudder_d1_persistence::{
    activity_write::{
        ActivityCreateError, ActivityCreateInput, activity_create_fields, create_activity,
        decode_activity_text,
    },
    agent_core::{NativeAgentAccess, NativeAgentAuthorizer},
};
use serde_json::{Value, json};
use sqlx::{PgConnection, PgPool};
use std::{future::Future, pin::Pin};
use support::{Database, ORG, OTHER};

struct Board;
impl NativeAgentAuthorizer for Board {
    fn revalidate<'a>(
        &'a self,
        connection: &'a mut PgConnection,
        org: &'a str,
    ) -> Pin<Box<dyn Future<Output = Result<NativeAgentAccess, sqlx::Error>> + Send + 'a>> {
        Box::pin(async move {
            let isolation: String = sqlx::query_scalar("SHOW transaction_isolation")
                .fetch_one(&mut *connection)
                .await?;
            assert_eq!(isolation, "repeatable read");
            let current = sqlx::query_scalar::<_, String>(
                "SELECT status FROM organization_memberships WHERE org_id=$1::uuid AND principal_type='user' AND principal_id='activity-fixture-board' FOR SHARE",
            )
            .bind(org).fetch_optional(connection).await?;
            Ok(if current.as_deref() == Some("active") {
                NativeAgentAccess::Authorized
            } else {
                NativeAgentAccess::Forbidden
            })
        })
    }
}

async fn counts(pool: &PgPool) -> (i64, i64) {
    sqlx::query_as("SELECT (SELECT count(*) FROM activity_log), (SELECT count(*) FROM organization_mutation_outbox)")
        .fetch_one(pool).await.unwrap()
}

fn input(raw: &str) -> ActivityCreateInput {
    serde_json::from_str(raw).unwrap()
}

#[test]
fn text_parameters_preserve_pairs_and_replace_only_unpaired_surrogates() {
    for (raw, expected) in [
        (r#""\ud83d\ude80雪""#, Some("🚀雪")),
        (r#""a\ud800\ud800b\udc00c""#, Some("a��b�c")),
        (r#""\\ud800""#, Some(r"\ud800")),
        (r#""""#, Some("")),
        ("null", None),
        ("123", None),
    ] {
        assert_eq!(
            decode_activity_text(serde_json::from_str(raw).unwrap()).as_deref(),
            expected
        );
    }
}

#[test]
fn fields_ignore_unknown_utf16_keys_and_keep_last_decoded_duplicate() {
    let raw = r#"{"\ud800":{"\udfff":"\ud801"},"actorId":"first","actor\u0049d":"last","details":{"v":"\ud820"}}"#;
    let fields = activity_create_fields(serde_json::from_str(raw).unwrap()).unwrap();
    assert_eq!(fields.len(), 2);
    assert_eq!(fields["actorId"].get(), r#""last""#);
    assert_eq!(fields["details"].get(), r#"{"v":"\ud820"}"#);
}

#[tokio::test]
async fn public_create_persists_exactly_one_redacted_row_and_no_outbox() {
    let db = Database::start().await;
    let agent = "81000000-0000-4000-8000-000000000001";
    let foreign_agent = "81000000-0000-4000-8000-000000000002";
    sqlx::query("INSERT INTO organization_memberships(org_id, principal_type, principal_id, status, membership_role) VALUES($1::uuid,'user','activity-fixture-board','active','member')")
        .bind(ORG).execute(&db.pool).await.unwrap();
    for (id, org) in [(agent, ORG), (foreign_agent, OTHER)] {
        sqlx::query("INSERT INTO agents(id,org_id,name,role) VALUES ($1::uuid,$2::uuid,'Fixture','general')")
            .bind(id).bind(org).execute(&db.pool).await.unwrap();
    }

    let (before, outbox) = counts(&db.pool).await;
    let mut event = input(
        r#"{
        "actorType":"agent","actorId":" caller chosen ","entityType":"project","entityId":"opaque key","action":"audit.note",
        "orgId":"ignored","runId":"ignored","idempotencyKey":"ignored",
        "details":{
            "direct":"a.b.c","arr":["a.b.c",{"jwt":"private"}],"outer":{"accessToken":"private"},
            "cookie":{"type":"plain","value":"private","extra":true},
            "auth":{"type":"secret_ref","secretId":"placeholder","version":1},
            "wrapped":{"type":"plain","value":"a.b.c","extra":true},
            "safe":"fixture 雪","rounded":9007199254740993,"duplicate":1,"duplicate":2
        }
    }"#,
    );
    event.agent_id = Some(agent.into());
    let text = create_activity(&db.pool, ORG, &event, &Board)
        .await
        .unwrap();
    let result: Value = serde_json::from_str(&text).unwrap();
    let id = result["id"].as_str().unwrap();
    let (raw_details, stored_stamp, recent): (String, String, bool) = sqlx::query_as(
        r#"SELECT details::text, to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        created_at BETWEEN now()-interval '1 minute' AND now() FROM activity_log
        WHERE id=$1::uuid AND org_id=$2::uuid AND actor_type='agent' AND actor_id=' caller chosen '
        AND action='audit.note' AND entity_type='project' AND entity_id='opaque key' AND agent_id=$3::uuid
        AND run_id IS NULL AND idempotency_key IS NULL"#)
        .bind(id).bind(ORG).bind(agent).fetch_one(&db.pool).await.unwrap();
    let sanitized = json!({
        "direct":"***REDACTED***","arr":["a.b.c",{"jwt":"***REDACTED***"}],"outer":{"accessToken":"***REDACTED***"},
        "cookie":{"type":"plain","value":"***REDACTED***"},
        "auth":{"type":"secret_ref","secretId":"placeholder","version":1},
        "wrapped":{"type":"plain","value":"a.b.c"},"safe":"fixture 雪","rounded":9007199254740992i64,"duplicate":2
    });
    assert!(recent);
    assert_eq!(
        serde_json::from_str::<Value>(&raw_details).unwrap(),
        sanitized
    );
    assert_eq!(
        result,
        json!({"id":id,"orgId":ORG,"actorType":"agent","actorId":" caller chosen ","action":"audit.note",
        "entityType":"project","entityId":"opaque key","agentId":agent,"runId":null,"idempotencyKey":null,"details":sanitized,"createdAt":stored_stamp})
    );
    assert_eq!(counts(&db.pool).await, (before + 1, outbox));

    let simple =
        input(r#"{"actorId":"fixture","action":"same","entityType":"system","entityId":"x"}"#);
    let (first, second) = tokio::join!(
        create_activity(&db.pool, ORG, &simple, &Board),
        create_activity(&db.pool, ORG, &simple, &Board)
    );
    let values: Vec<Value> = [first, second]
        .into_iter()
        .map(|v| serde_json::from_str(&v.unwrap()).unwrap())
        .collect();
    assert_ne!(values[0]["id"], values[1]["id"]);
    for row in &values {
        assert_eq!(row["actorType"], "system");
        assert!(row["details"].is_null() && row["agentId"].is_null());
    }
    assert_eq!(counts(&db.pool).await, (before + 3, outbox));

    let mut opaque = input(
        r#"{"actorType":"user","actorId":"different Board","action":"nested","entityType":"custom","entityId":"arbitrary"}"#,
    );
    let details = format!(
        r#"{{"deep":{}{{"token":"public","access_token":"private"}}{},"__proto__":true,"kept":{{"name":"雪"}}}}"#,
        "[".repeat(240),
        "]".repeat(240)
    );
    opaque.details = Some(serde_json::value::RawValue::from_string(details).unwrap());
    let body = create_activity(&db.pool, ORG, &opaque, &Board)
        .await
        .unwrap();
    assert!(body.contains("***REDACTED***"));
    assert!(!body.contains("private"));
    assert!(!body.contains("__proto__"));
    let persisted: String = sqlx::query_scalar("SELECT details::text FROM activity_log WHERE org_id=$1::uuid AND actor_id='different Board' AND action='nested'")
        .bind(ORG).fetch_one(&db.pool).await.unwrap();
    assert!(persisted.contains("***REDACTED***") && persisted.contains("public"));
    assert!(!persisted.contains("private") && !persisted.contains("__proto__"));
    let committed = counts(&db.pool).await;
    assert_eq!(committed, (before + 4, outbox));

    for agent in [foreign_agent, "81000000-0000-4000-8000-000000000099"] {
        event.agent_id = Some(agent.into());
        assert!(matches!(
            create_activity(&db.pool, ORG, &event, &Board).await,
            Err(ActivityCreateError::Database(_))
        ));
    }
    assert!(matches!(
        create_activity(&db.pool, OTHER, &simple, &Board).await,
        Err(ActivityCreateError::Http(403, _))
    ));
    let invalid =
        input(r#"{"actorId":"fixture","action":"","entityType":"system","entityId":"x"}"#);
    assert!(matches!(
        create_activity(&db.pool, ORG, &invalid, &Board).await,
        Err(ActivityCreateError::Http(400, _))
    ));

    sqlx::raw_sql("CREATE FUNCTION reject_test_activity_commit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture deferred failure'; END $$;
      CREATE CONSTRAINT TRIGGER fail_activity_commit AFTER INSERT ON activity_log DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW WHEN (NEW.action='same') EXECUTE FUNCTION reject_test_activity_commit();")
      .execute(&db.pool).await.unwrap();
    assert!(matches!(
        create_activity(&db.pool, ORG, &simple, &Board).await,
        Err(ActivityCreateError::Database(_))
    ));
    assert_eq!(counts(&db.pool).await, committed);
    sqlx::query("UPDATE organization_memberships SET status='inactive' WHERE org_id=$1::uuid AND principal_id='activity-fixture-board'")
      .bind(ORG).execute(&db.pool).await.unwrap();
    assert!(matches!(
        create_activity(&db.pool, ORG, &simple, &Board).await,
        Err(ActivityCreateError::Http(403, _))
    ));
    assert_eq!(counts(&db.pool).await, committed);
}
