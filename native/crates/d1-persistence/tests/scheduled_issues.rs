mod support;
use rudder_d1_persistence::{
    agent_core::{NativeAgentAccess, NativeAgentAuthorizer},
    automation_management::{
        Actor, DispatchResult, Error, PublicFireInput, fire_public, run_manual,
        tick_scheduled_issues as tick,
    },
};
use serde_json::json;
use std::{future::Future, pin::Pin};
use support::{Database, ORG, OTHER};

struct Scope(&'static str);
impl NativeAgentAuthorizer for Scope {
    fn revalidate<'a>(
        &'a self,
        _: &'a mut sqlx::PgConnection,
        org: &'a str,
    ) -> Pin<Box<dyn Future<Output = Result<NativeAgentAccess, sqlx::Error>> + Send + 'a>> {
        Box::pin(std::future::ready(Ok(if org == self.0 {
            NativeAgentAccess::Authorized
        } else {
            NativeAgentAccess::Forbidden
        })))
    }
}

fn agent_actor(id: &str) -> Actor<'_> {
    Actor {
        kind: "agent",
        id,
        run_id: None,
        local_implicit: false,
    }
}

async fn effects(db: &Database) -> (i64, i64, i64, i64) {
    sqlx::query_as(
        "SELECT (SELECT count(*) FROM automation_runs),
                (SELECT count(*) FROM issues WHERE origin_kind='automation_execution'),
                (SELECT count(*) FROM agent_wakeup_requests),
                (SELECT count(*) FROM activity_log WHERE action='automation.run_triggered')",
    )
    .fetch_one(&db.pool)
    .await
    .unwrap()
}

async fn definition(db: &Database, runtime: &str, mode: &str) -> (String, String) {
    let agent = uuid::Uuid::new_v4().to_string();
    sqlx::query("INSERT INTO agents(id,org_id,name,role,status,agent_runtime_type,agent_runtime_config) VALUES($1::uuid,$2::uuid,'Automation fixture','general','idle',$3,$4::jsonb)")
        .bind(&agent).bind(ORG).bind(runtime).bind(json!({"command":"/bin/true"})).execute(&db.pool).await.unwrap();
    let id=sqlx::query_scalar::<_,String>("INSERT INTO automations(org_id,title,description,assignee_agent_id,output_mode,status,concurrency_policy,catch_up_policy) VALUES($1::uuid,'Synthetic automation','Complete fixture work',$2::uuid,$3,'active','coalesce_if_active','skip_missed') RETURNING id::text")
        .bind(ORG).bind(&agent).bind(mode).fetch_one(&db.pool).await.unwrap();
    (id, agent)
}
#[tokio::test]
async fn schedule_claim_and_admission_commit_once_and_catch_up_uses_existing_cap() {
    let db = Database::start().await;

    let (automation, _) = definition(&db, "process", "track_issue").await;
    let _trigger:String=sqlx::query_scalar("INSERT INTO automation_triggers(org_id,automation_id,kind,enabled,cron_expression,timezone,next_run_at) VALUES($1::uuid,$2::uuid,'schedule',true,'* * * * *','UTC',statement_timestamp()-interval '1 minute') RETURNING id::text")
        .bind(ORG).bind(&automation).fetch_one(&db.pool).await.unwrap();
    let now: i64 =
        sqlx::query_scalar("SELECT (extract(epoch FROM statement_timestamp())*1000)::bigint")
            .fetch_one(&db.pool)
            .await
            .unwrap();
    let (left, right) = tokio::join!(tick(&db.pool, now), tick(&db.pool, now));
    assert_eq!(left.unwrap() + right.unwrap(), 1);
    assert_eq!(
        tick(&db.pool, now).await.unwrap(),
        0,
        "skip_missed advances beyond now after its one dispatch"
    );
    let now = now / 60_000 * 60_000;
    for overdue in [3_i64, 25, 30] {
        let (automation, _) = definition(&db, "process", "track_issue").await;
        sqlx::query("UPDATE automations SET concurrency_policy='always_enqueue',catch_up_policy='enqueue_missed_with_cap' WHERE id=$1::uuid")
            .bind(&automation).execute(&db.pool).await.unwrap();
        let due_at = now - (overdue - 1) * 60_000;
        let trigger: String = sqlx::query_scalar("INSERT INTO automation_triggers(org_id,automation_id,kind,enabled,cron_expression,timezone,next_run_at) VALUES($1::uuid,$2::uuid,'schedule',true,'* * * * *','UTC',to_timestamp($3::double precision/1000)) RETURNING id::text")
            .bind(ORG).bind(&automation).bind(due_at).fetch_one(&db.pool).await.unwrap();
        let first = overdue.min(25);
        assert_eq!(tick(&db.pool, now).await.unwrap(), first as u64);
        let cursor: i64 = sqlx::query_scalar("SELECT (extract(epoch FROM next_run_at)*1000)::bigint FROM automation_triggers WHERE id=$1::uuid")
            .bind(&trigger).fetch_one(&db.pool).await.unwrap();
        assert_eq!(cursor, due_at + first * 60_000);
        assert_eq!(cursor <= now, overdue > 25);
        assert_eq!(
            tick(&db.pool, now).await.unwrap(),
            (overdue - first) as u64,
            "the second pass consumes only the overdue occurrences beyond the cap"
        );
        let cursor: i64 = sqlx::query_scalar("SELECT (extract(epoch FROM next_run_at)*1000)::bigint FROM automation_triggers WHERE id=$1::uuid")
            .bind(&trigger).fetch_one(&db.pool).await.unwrap();
        assert_eq!(cursor, now + 60_000);
        assert_eq!(
            tick(&db.pool, now).await.unwrap(),
            0,
            "consumed occurrences must not dispatch again"
        );
        let count: i64 =
            sqlx::query_scalar("SELECT count(*) FROM automation_runs WHERE automation_id=$1::uuid")
                .bind(&automation)
                .fetch_one(&db.pool)
                .await
                .unwrap();
        assert_eq!(count, overdue);
    }
}

#[tokio::test]
async fn rollback_keeps_the_trigger_due_and_excludes_foreign_or_chat_triggers() {
    let db = Database::start().await;
    let (automation, _) = definition(&db, "process", "track_issue").await;
    let (chat, _) = definition(&db, "process", "chat_output").await;
    for (id, org) in [(&automation, ORG), (&automation, OTHER), (&chat, ORG)] {
        sqlx::query("INSERT INTO automation_triggers(org_id,automation_id,kind,enabled,cron_expression,timezone,next_run_at)
            VALUES($1::uuid,$2::uuid,'schedule',true,'* * * * *','UTC',to_timestamp(0))")
            .bind(org).bind(id).execute(&db.pool).await.unwrap();
    }
    db.sql("ALTER TABLE automation_triggers ADD CONSTRAINT fail_cursor CHECK (next_run_at=to_timestamp(0))").await;
    assert!(tick(&db.pool, 60_000).await.is_err());
    assert_eq!(effects(&db).await, (0, 0, 0, 0));
    db.sql("ALTER TABLE automation_triggers DROP CONSTRAINT fail_cursor")
        .await;
    assert_eq!(tick(&db.pool, 60_000).await.unwrap(), 1);
    assert_eq!(tick(&db.pool, 60_000).await.unwrap(), 0);
    assert_eq!(effects(&db).await, (1, 1, 1, 1));
    let linked:bool=sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM automation_runs r JOIN issues i ON i.org_id=r.org_id AND i.id=r.linked_issue_id
        WHERE i.origin_run_id=r.id::text AND i.origin_id=$1 AND r.status='issue_created' AND r.source='schedule')")
        .bind(&automation).fetch_one(&db.pool).await.unwrap();
    assert!(linked);
    let untouched: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM automation_triggers WHERE next_run_at=to_timestamp(0)",
    )
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(untouched, 2);
}

async fn due(db: &Database, id: &str) -> String {
    sqlx::query_scalar("INSERT INTO automation_triggers(org_id,automation_id,kind,enabled,cron_expression,timezone,next_run_at)
        VALUES($1::uuid,$2::uuid,'schedule',true,'* * * * *','UTC',to_timestamp(0)) RETURNING id::text")
        .bind(ORG).bind(id).fetch_one(&db.pool).await.unwrap()
}

#[tokio::test]
async fn concurrent_deliveries_reauthorize_replays_and_preserve_the_due_occurrence() {
    let db = Database::start().await;
    let (id, agent) = definition(&db, "process", "track_issue").await;
    let trigger = due(&db, &id).await;
    let actor = agent_actor(&agent);
    let submit = async |input| match run_manual(&db.pool, &Scope(ORG), actor, &id, input)
        .await
        .unwrap()
    {
        DispatchResult::Accepted(receipt) => receipt,
        DispatchResult::Chat => panic!("Issue delivery selected Chat"),
    };
    let input = json!({"triggerId":trigger,"idempotencyKey":"delivery","payload":{"batch":1}});
    let (run, replay) = tokio::join!(submit(input.clone()), submit(input.clone()));
    assert_eq!(run, replay);
    assert_eq!(run["status"], "issue_created");
    assert_eq!(run["triggerId"], trigger);
    assert_eq!(run["triggerPayload"], input["payload"]);
    for (scope, caller) in [(OTHER, actor), (ORG, agent_actor(support::CEO))] {
        assert!(matches!(
            run_manual(&db.pool, &Scope(scope), caller, &id, input.clone()).await,
            Err(Error::Http(403, _))
        ));
    }
    assert_eq!(effects(&db).await, (1, 1, 1, 1));

    // The delivery key belongs to its source. Both the API and scheduler
    // still record their own run against the live Issue without waking twice.
    let mut api = input;
    api["source"] = json!("api");
    let api = submit(api).await;
    assert_eq!(api["source"], "api");
    assert_eq!(api["coalescedIntoRunId"], run["id"]);
    // Direct API deliveries have a NULL trigger. Replaying one must find its
    // own receipt, even with the same key as a trigger-bound API request.
    let direct = json!({"source":"api","idempotencyKey":"delivery"});
    let receipt = submit(direct.clone()).await;
    assert!(receipt["triggerId"].is_null());
    assert_ne!(receipt["id"], api["id"]);
    assert_eq!(submit(direct).await, receipt);
    assert_eq!(tick(&db.pool, 0).await.unwrap(), 1);
    assert_eq!(tick(&db.pool, 0).await.unwrap(), 0);
    assert_eq!(effects(&db).await, (4, 1, 1, 4));
}

#[tokio::test]
async fn dispatch_rejects_unowned_triggers_and_leaves_chat_to_its_owner() {
    let db = Database::start().await;
    let (id, agent) = definition(&db, "process", "track_issue").await;
    let (chat, chat_agent) = definition(&db, "process", "chat_output").await;
    let chat_trigger = due(&db, &chat).await;
    // Ownership must be checked before the disabled status is disclosed.
    let foreign: String = sqlx::query_scalar(
        "INSERT INTO automation_triggers(org_id,automation_id,kind,enabled,public_id)
         VALUES ($1::uuid,$2::uuid,'webhook',false,'foreign') RETURNING id::text",
    )
    .bind(OTHER)
    .bind(&id)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    for (trigger, expected) in [
        (&chat_trigger, 403),
        (&foreign, 403),
        (&uuid::Uuid::new_v4().to_string(), 404),
    ] {
        let input = json!({"triggerId":trigger});
        assert!(matches!(
            run_manual(&db.pool, &Scope(ORG), agent_actor(&agent), &id, input).await,
            Err(Error::Http(status, _)) if status == expected
        ));
    }
    let request = PublicFireInput {
        authorization: None,
        signature: None,
        timestamp: None,
        idempotency_key: None,
        raw_body: b"{}",
        payload: None,
    };
    assert!(matches!(
        fire_public(&db.pool, "foreign", request).await,
        Err(Error::Http(404, _))
    ));
    let input = json!({"triggerId":chat_trigger});
    let caller = agent_actor(&chat_agent);
    assert!(matches!(
        run_manual(&db.pool, &Scope(ORG), caller, &chat, input).await,
        Ok(DispatchResult::Chat)
    ));
    assert_eq!(effects(&db).await, (0, 0, 0, 0));
}

#[tokio::test]
async fn live_issue_is_reused_without_a_second_wake() {
    let db = Database::start().await;
    let (automation, agent) = definition(&db, "process", "track_issue").await;
    due(&db, &automation).await;
    assert_eq!(tick(&db.pool, 0).await.unwrap(), 1);
    let (receipt,issue):(String,String)=sqlx::query_as("SELECT id::text, linked_issue_id::text FROM automation_runs WHERE automation_id=$1::uuid AND status='issue_created'").bind(&automation).fetch_one(&db.pool).await.unwrap();
    for (time, policy, expected) in [
        (60_000, "coalesce_if_active", "coalesced"),
        (120_000, "skip_if_active", "skipped"),
    ] {
        sqlx::query("UPDATE automations SET concurrency_policy=$2 WHERE id=$1::uuid")
            .bind(&automation)
            .bind(policy)
            .execute(&db.pool)
            .await
            .unwrap();
        assert_eq!(tick(&db.pool, time).await.unwrap(), 1);
        let row:(String,String,bool)=sqlx::query_as("SELECT coalesced_into_run_id::text, linked_issue_id::text, completed_at IS NOT NULL FROM automation_runs WHERE automation_id=$1::uuid AND status=$2")
            .bind(&automation).bind(expected).fetch_one(&db.pool).await.unwrap();
        assert_eq!(row, (receipt.clone(), issue.clone(), true));
    }
    let wakes: i64 =
        sqlx::query_scalar("SELECT count(*) FROM agent_wakeup_requests WHERE agent_id=$1::uuid")
            .bind(agent)
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_eq!(wakes, 1);
}

#[tokio::test]
async fn rejected_issue_is_terminal_and_leaves_no_partially_created_issue() {
    let db = Database::start().await;
    let (automation, agent) = definition(&db, "process", "track_issue").await;
    sqlx::query("UPDATE automations SET priority='unsupported' WHERE id=$1::uuid")
        .bind(&automation)
        .execute(&db.pool)
        .await
        .unwrap();
    due(&db, &automation).await;
    assert_eq!(tick(&db.pool, 0).await.unwrap(), 1);
    assert_eq!(tick(&db.pool, 0).await.unwrap(), 0);
    let rejected:bool=sqlx::query_scalar("SELECT status='failed' AND failure_reason IS NOT NULL AND linked_issue_id IS NULL AND completed_at IS NOT NULL FROM automation_runs WHERE automation_id=$1::uuid")
        .bind(&automation).fetch_one(&db.pool).await.unwrap();
    assert!(rejected);
    let effects:bool=sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM issues WHERE origin_id=$1) OR EXISTS(SELECT 1 FROM agent_wakeup_requests WHERE agent_id=$2::uuid)")
        .bind(automation).bind(agent).fetch_one(&db.pool).await.unwrap();
    assert!(!effects);
}

#[tokio::test]
async fn invalid_legacy_schedule_does_not_starve_later_work() {
    let db = Database::start().await;
    let (invalid, _) = definition(&db, "process", "track_issue").await;
    let (valid, _) = definition(&db, "process", "track_issue").await;
    due(&db, &invalid).await;
    due(&db, &valid).await;
    sqlx::query("UPDATE automation_triggers SET timezone='invalid/zone', next_run_at=to_timestamp(-60) WHERE automation_id=$1::uuid")
        .bind(&invalid).execute(&db.pool).await.unwrap();
    assert!(tick(&db.pool, 0).await.is_err());
    let ids: Vec<String> = sqlx::query_scalar(
        "SELECT automation_id::text FROM automation_runs WHERE status='issue_created'",
    )
    .fetch_all(&db.pool)
    .await
    .unwrap();
    assert_eq!(ids, [valid]);
}

#[tokio::test]
async fn untrusted_origin_text_cannot_link_a_foreign_run_or_abort_coalescing() {
    let db = Database::start().await;
    let (automation, _) = definition(&db, "process", "track_issue").await;
    due(&db, &automation).await;
    assert_eq!(tick(&db.pool, 0).await.unwrap(), 1);
    let foreign:String=sqlx::query_scalar("INSERT INTO automation_runs (org_id,automation_id,source) VALUES ($1::uuid,$2::uuid,'manual') RETURNING id::text")
        .bind(OTHER).bind(&automation).fetch_one(&db.pool).await.unwrap();
    for (time, origin) in [(60_000, foreign.as_str()), (120_000, "invalid")] {
        sqlx::query("UPDATE issues SET origin_run_id=$2 WHERE origin_id=$1")
            .bind(&automation)
            .bind(origin)
            .execute(&db.pool)
            .await
            .unwrap();
        assert_eq!(tick(&db.pool, time).await.unwrap(), 1);
    }
    let safe:i64=sqlx::query_scalar("SELECT count(*) FROM automation_runs WHERE automation_id=$1::uuid AND org_id=$2::uuid AND status='coalesced' AND coalesced_into_run_id IS NULL AND linked_issue_id IS NOT NULL")
        .bind(automation).bind(ORG).fetch_one(&db.pool).await.unwrap();
    assert_eq!(safe, 2);
}

#[tokio::test]
async fn dispatch_and_checkout_locks_leave_the_occurrence_due() {
    let db = Database::start().await;
    let (automation, agent) = definition(&db, "process", "track_issue").await;
    due(&db, &automation).await;
    let mut manual = db.pool.begin().await.unwrap();
    sqlx::query("SELECT id FROM automations WHERE id=$1::uuid FOR UPDATE")
        .bind(&automation)
        .execute(&mut *manual)
        .await
        .unwrap();
    assert_eq!(
        tokio::time::timeout(std::time::Duration::from_secs(4), tick(&db.pool, 0))
            .await
            .unwrap()
            .unwrap(),
        0
    );
    manual.rollback().await.unwrap();

    let mut checkout = db.pool.begin().await.unwrap();
    sqlx::query("SELECT id FROM agents WHERE id=$1::uuid FOR UPDATE")
        .bind(&agent)
        .execute(&mut *checkout)
        .await
        .unwrap();
    let err = tokio::time::timeout(std::time::Duration::from_secs(4), tick(&db.pool, 0))
        .await
        .unwrap()
        .unwrap_err();
    assert!(err.to_string().contains("lock timeout"), "{err}");
    checkout.rollback().await.unwrap();

    assert_eq!(tick(&db.pool, 0).await.unwrap(), 1);
    let receipts: i64 =
        sqlx::query_scalar("SELECT count(*) FROM automation_runs WHERE automation_id=$1::uuid")
            .bind(&automation)
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_eq!(receipts, 1);
}
