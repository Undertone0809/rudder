mod support;

use rudder_d1_persistence::{
    Outcome, StoreError,
    automation_chat_terminal::{TerminalEffect, settle},
};
use serde_json::{Value, json};
use sqlx::PgPool;
use support::{CEO, Database, ORG, OTHER};
use uuid::Uuid;

struct ChatRun {
    automation: Uuid,
    run: Uuid,
    chat: Uuid,
    source: Uuid,
    turn: Uuid,
}

impl ChatRun {
    async fn create(pool: &PgPool) -> Self {
        let fixture = Self {
            automation: Uuid::new_v4(),
            run: Uuid::new_v4(),
            chat: Uuid::new_v4(),
            source: Uuid::new_v4(),
            turn: Uuid::new_v4(),
        };
        sqlx::query(
            "INSERT INTO automations (id, org_id, title, assignee_agent_id, output_mode)
             VALUES ($1::uuid, $2::uuid, 'Daily report', $3::uuid, 'chat_output')",
        )
        .bind(fixture.automation.to_string())
        .bind(ORG)
        .bind(CEO)
        .execute(pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO chat_conversations (id, org_id, title)
             VALUES ($1::uuid, $2::uuid, 'Daily report')",
        )
        .bind(fixture.chat.to_string())
        .bind(ORG)
        .execute(pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO chat_messages (id, org_id, conversation_id, role, body, chat_turn_id, structured_payload)
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'user', 'Generate today’s report', $4::uuid, $5)",
        )
        .bind(fixture.source.to_string())
        .bind(ORG)
        .bind(fixture.chat.to_string())
        .bind(fixture.turn.to_string())
        .bind(json!({
            "eventType": "automation_run_input",
            "automationChatRun": {
                "automationId": fixture.automation.to_string(),
                "automationTitle": "Daily report",
                "runId": fixture.run.to_string(),
                "links": { "chat": "/messenger/chat/" },
                "status": "running",
                "source": "manual",
                "triggerId": null
            },
            "guidance": { "intent": "execute_existing_automation", "mayCreateAutomation": false }
        }))
        .execute(pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO automation_runs (id, org_id, automation_id, status, source,
                                          linked_chat_conversation_id, started_chat_message_id, last_chat_message_id,
                                          updated_at)
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'running', 'manual', $4::uuid, $5::uuid, $5::uuid, '2026-01-01T00:00:00Z')",
        )
        .bind(fixture.run.to_string())
        .bind(ORG)
        .bind(fixture.automation.to_string())
        .bind(fixture.chat.to_string())
        .bind(fixture.source.to_string())
        .execute(pool)
        .await
        .unwrap();
        fixture
    }

    fn metadata(&self, status: &str) -> Value {
        json!({
            "automationId": self.automation.to_string(),
            "automationTitle": "Daily report",
            "runId": self.run.to_string(),
            "status": status,
            "links": {
                "automation": format!("/automations/{}", self.automation),
                "chat": format!("/messenger/chat/{}", self.chat)
            }
        })
    }

    async fn result(
        &self,
        pool: &PgPool,
        status: &str,
        kind: &str,
        payload: Option<Value>,
    ) -> Uuid {
        let id = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO chat_messages (id, org_id, conversation_id, role, kind, status, body, chat_turn_id, structured_payload)
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'assistant', $4, $5, 'A persisted report', $6::uuid, $7)",
        )
        .bind(id.to_string())
        .bind(ORG)
        .bind(self.chat.to_string())
        .bind(kind)
        .bind(status)
        .bind(self.turn.to_string())
        .bind(payload)
        .execute(pool)
        .await
        .unwrap();
        id
    }

    fn effect(&self, terminal: Uuid) -> TerminalEffect {
        TerminalEffect {
            org_id: Uuid::parse_str(ORG).unwrap(),
            run_id: self.run,
            source_chat_message_id: self.source,
            terminal_chat_message_id: terminal,
        }
    }

    async fn row(&self, pool: &PgPool) -> Value {
        sqlx::query_scalar("SELECT to_jsonb(r) FROM automation_runs r WHERE id=$1::uuid")
            .bind(self.run.to_string())
            .fetch_one(pool)
            .await
            .unwrap()
    }
}

#[tokio::test]
async fn settles_actual_result_shapes_and_replays_without_rewriting_rows() {
    let db = Database::start().await;
    let pool = &db.pool;
    for (status, kind, expected_status, reason) in [
        ("completed", "ask_user", "completed", None),
        ("stopped", "message", "failed", None),
        (
            "failed",
            "message",
            "failed",
            Some("Attachment tool failed"),
        ),
    ] {
        let fixture = ChatRun::create(pool).await;
        let mut metadata = fixture.metadata(status);
        let payload = if let Some(reason) = reason {
            metadata["eventType"] = json!("automation_chat_run_result");
            metadata["failureReason"] = json!(reason);
            metadata
        } else {
            json!({"automationChatRun": metadata})
        };
        let terminal = fixture.result(pool, status, kind, Some(payload)).await;
        if status == "stopped" {
            // A legacy dispatch may already have created the source turn, and
            // an in-flight direct run keeps its result when its definition is edited.
            sqlx::query("UPDATE chat_messages SET structured_payload=NULL WHERE id=$1::uuid")
                .bind(fixture.source.to_string())
                .execute(pool)
                .await
                .unwrap();
            sqlx::query("UPDATE automations SET output_mode='track_issue' WHERE id=$1::uuid")
                .bind(fixture.automation.to_string())
                .execute(pool)
                .await
                .unwrap();
        }
        let before = fixture.row(pool).await;
        assert_eq!(
            settle(pool, fixture.effect(terminal)).await.unwrap(),
            Outcome::Applied
        );
        let committed = fixture.row(pool).await;
        assert_eq!(
            committed["started_chat_message_id"],
            before["started_chat_message_id"]
        );
        assert_eq!(committed["status"], expected_status);
        assert_eq!(committed["terminal_chat_message_id"], terminal.to_string());
        assert_eq!(committed["last_chat_message_id"], terminal.to_string());
        assert_eq!(committed["failure_reason"], json!(reason));
        assert!(committed["completed_at"].is_string());
        assert_ne!(committed["updated_at"], before["updated_at"]);
        assert_eq!(
            settle(pool, fixture.effect(terminal)).await.unwrap(),
            Outcome::Noop
        );
        assert_eq!(fixture.row(pool).await, committed);
    }
}

#[tokio::test]
async fn rejects_nonterminal_wrong_turn_wrong_org_and_nonwinning_effects() {
    let db = Database::start().await;
    let pool = &db.pool;
    let fixture = ChatRun::create(pool).await;
    let before = fixture.row(pool).await;
    let terminal_payload = json!({"automationChatRun": fixture.metadata("completed")});
    let live = fixture.result(pool, "streaming", "message", None).await;
    assert!(matches!(
        settle(pool, fixture.effect(live)).await,
        Err(StoreError::AutomationChatTerminalConflict(
            "assistant_result_not_terminal"
        ))
    ));

    let mut wrong_metadata = terminal_payload.clone();
    wrong_metadata["automationChatRun"]["runId"] = json!(Uuid::new_v4().to_string());
    let wrong_run = fixture
        .result(pool, "completed", "message", Some(wrong_metadata))
        .await;
    assert!(matches!(
        settle(pool, fixture.effect(wrong_run)).await,
        Err(StoreError::AutomationChatTerminalConflict(
            "result_metadata_mismatch"
        ))
    ));

    let wrong_variant = fixture
        .result(pool, "completed", "message", Some(terminal_payload.clone()))
        .await;
    sqlx::query("UPDATE chat_messages SET turn_variant=1 WHERE id=$1::uuid")
        .bind(wrong_variant.to_string())
        .execute(pool)
        .await
        .unwrap();
    assert!(matches!(
        settle(pool, fixture.effect(wrong_variant)).await,
        Err(StoreError::AutomationChatTerminalConflict(
            "result_does_not_match_source_turn"
        ))
    ));

    let terminal = fixture
        .result(pool, "completed", "message", Some(terminal_payload.clone()))
        .await;
    let alternate = fixture
        .result(pool, "completed", "message", Some(terminal_payload))
        .await;
    let mut cross_org = fixture.effect(terminal);
    cross_org.org_id = Uuid::parse_str(OTHER).unwrap();
    assert!(matches!(
        settle(pool, cross_org).await,
        Err(StoreError::NotFound)
    ));
    assert_eq!(fixture.row(pool).await, before);

    let (one, two) = tokio::join!(
        settle(pool, fixture.effect(terminal)),
        settle(pool, fixture.effect(terminal))
    );
    assert!(matches!(
        (one, two),
        (Ok(Outcome::Applied), Ok(Outcome::Noop)) | (Ok(Outcome::Noop), Ok(Outcome::Applied))
    ));
    let committed = fixture.row(pool).await;
    assert!(matches!(
        settle(pool, fixture.effect(alternate)).await,
        Err(StoreError::AutomationChatTerminalConflict(
            "run_already_settled"
        ))
    ));
    assert_eq!(fixture.row(pool).await, committed);
}

#[tokio::test]
async fn fences_receipt_after_source_replacement_and_chat_deletion() {
    let db = Database::start().await;
    let pool = &db.pool;
    let fixture = ChatRun::create(pool).await;
    let terminal = fixture
        .result(
            pool,
            "completed",
            "message",
            Some(json!({"automationChatRun": fixture.metadata("completed")})),
        )
        .await;
    let mut relink = pool.begin().await.unwrap();
    sqlx::query("UPDATE automation_runs SET started_chat_message_id=NULL WHERE id=$1::uuid")
        .bind(fixture.run.to_string())
        .execute(&mut *relink)
        .await
        .unwrap();
    let (receipt, commit) = tokio::join!(settle(pool, fixture.effect(terminal)), relink.commit());
    commit.unwrap();
    assert!(matches!(
        receipt,
        Err(StoreError::AutomationChatTerminalConflict(
            "run_binding_changed"
        ))
    ));

    let mut delete = pool.begin().await.unwrap();
    sqlx::query("DELETE FROM chat_conversations WHERE id=$1::uuid")
        .bind(fixture.chat.to_string())
        .execute(&mut *delete)
        .await
        .unwrap();
    let (receipt, commit) = tokio::join!(settle(pool, fixture.effect(terminal)), delete.commit());
    commit.unwrap();
    assert!(matches!(
        receipt,
        Err(StoreError::AutomationChatTerminalConflict(
            "linked_chat_not_found" | "run_has_no_linked_chat"
        ))
    ));
    let row = fixture.row(pool).await;
    assert_eq!(row["status"], "running");
    assert!(row["terminal_chat_message_id"].is_null());
    assert!(row["completed_at"].is_null());
}
