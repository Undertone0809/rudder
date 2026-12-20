//! Board authority for one disposable organization.
use super::ORG;
use rudder_auth_core::{
    ActorEnvelope, ActorIdentity, NonceReplayGuard, RequestContext, VerifiedActor,
};
use rudder_d1_persistence::{
    agent_core::AgentCoreRequest,
    approval_writes::{ApprovalWriteContext, ApprovalWriteOperation, apply_approval_write},
};
use serde_json::json;
use sqlx::PgPool;
pub(crate) const USER: &str = "native-chat-executor-owner";
const SECRET: &[u8] = b"native-chat-executor-test-key";
use rudder_d1_persistence::agent_core::{NativeAgentAccess, NativeAgentAuthorizer};
use sqlx::PgConnection;
use std::{future::Future, pin::Pin};

pub struct Board;
impl NativeAgentAuthorizer for Board {
    fn revalidate<'a>(
        &'a self,
        _connection: &'a mut PgConnection,
        org: &'a str,
    ) -> Pin<Box<dyn Future<Output = Result<NativeAgentAccess, sqlx::Error>> + Send + 'a>> {
        Box::pin(async move {
            Ok(if org == ORG {
                NativeAgentAccess::Authorized
            } else {
                NativeAgentAccess::Forbidden
            })
        })
    }
}

pub(crate) fn verified_actor() -> VerifiedActor {
    let actor = ActorIdentity::new("user", USER).expect("valid test user");
    let path = format!("/internal/orgs/{ORG}/native-chat-executor-test");
    let body = b"{}";
    let request_id = "native-chat-executor-owner-request";
    let envelope = ActorEnvelope::new(
        actor.clone(),
        ORG,
        "session-native-chat-executor-test",
        1,
        "rudder-server-foundation",
        "POST",
        &path,
        "runtime.native_chat.executor_test",
        body,
        request_id,
        "executor-owner-nonce",
        1_000,
        1_100,
    )
    .expect("unsigned signed-actor fixture")
    .sign(SECRET)
    .expect("sign actor fixture");
    let request = RequestContext::new(
        &actor,
        ORG,
        "session-native-chat-executor-test",
        1,
        "rudder-server-foundation",
        "POST",
        &path,
        "runtime.native_chat.executor_test",
        body,
        request_id,
        1_050,
    );
    envelope
        .verify_to_actor(SECRET, &request, &mut NonceReplayGuard::new())
        .expect("verified test actor")
}

async fn write(
    pool: &PgPool,
    operation: ApprovalWriteOperation,
    id: Option<&str>,
    input: serde_json::Value,
) -> Result<serde_json::Value, rudder_d1_persistence::approval_writes::ApprovalWriteError> {
    let actor = verified_actor();
    let host = AgentCoreRequest::parse(br#"{"operation":"approve"}"#).unwrap();
    apply_approval_write(
        pool,
        ApprovalWriteContext {
            organization_id: ORG,
            actor: &actor,
            run_id: None,
            agent_host: &host,
            authorizer: &Board,
            asset_storage: None,
        },
        operation,
        id,
        &input,
    )
    .await
}

async fn wakes(pool: &PgPool, id: &str) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM agent_wakeup_requests
         WHERE org_id=$1::uuid AND reason='approval_approved' AND payload->>'approvalId'=$2",
    )
    .bind(ORG)
    .bind(id)
    .fetch_one(pool)
    .await
    .unwrap()
}

pub(crate) async fn decide_tool(pool: &PgPool, id: &str, status: &str) {
    use ApprovalWriteOperation::*;
    use rudder_d1_persistence::approval_writes::ApprovalWriteError;
    let operation = match status {
        "approved" => Approve,
        "rejected" => Reject,
        _ => panic!("invalid decision"),
    };
    if operation == Approve {
        write(
            pool,
            RequestRevision,
            Some(id),
            json!({"decisionNote":"Please review"}),
        )
        .await
        .unwrap();
        assert!(matches!(
            write(
                pool,
                Resubmit,
                Some(id),
                json!({"payload":{"tool":"not the original request"}})
            )
            .await,
            Err(ApprovalWriteError::Http(422, _, _))
        ));
        write(pool, Resubmit, Some(id), json!({})).await.unwrap();
    }
    let resolved = write(pool, operation, Some(id), json!({})).await.unwrap();
    assert_eq!(resolved["status"], status);
    assert_eq!(
        wakes(pool, id).await,
        0,
        "only the waiting runtime consumes this tool decision"
    );
}

pub(crate) async fn ordinary_approval(
    pool: &PgPool,
    owner: &rudder_d1_persistence::agent_execution::AgentRunObserver,
    key: &str,
) -> String {
    use ApprovalWriteOperation::*;
    let row=write(pool,Create,None,json!({
        "type":"agent_runtime","requestedByAgentId":owner.agent_id(),
        "payload":{"runId":owner.run_id(),"nativeAttemptId":owner.attempt_id(),"nativeApprovalRequestKey":key}
    })).await.unwrap();
    let id = row["id"].as_str().unwrap();
    write(pool, Approve, Some(id), json!({})).await.unwrap();
    assert_eq!(
        wakes(pool, id).await,
        1,
        "ordinary requester still receives its wakeup"
    );
    id.to_owned()
}
