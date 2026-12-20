use rudder_auth_core::VerifiedActor;
use serde_json::{Value, json};
use sqlx::{PgPool, Row};

use super::context::lock_current_context;
use super::lifecycle::write_span_activity;
use super::validation::{
    Result, canonical_uuid, http, opaque_locator, optional_locator, owner_token,
};

pub(super) async fn bind(
    pool: &PgPool,
    actor: &VerifiedActor,
    organization_id: &str,
    request: &super::Request,
) -> Result<Value> {
    let super::Request::BindLocator {
        span_id: raw_span_id,
        attempt_id: raw_attempt_id,
        attempt_epoch,
        owner_token: raw_owner_token,
        native_session_id: raw_native_session_id,
        root_session_id: raw_root_session_id,
        leaf_id: raw_leaf_id,
    } = request
    else {
        return Err(http(400, "Expected a locator binding request"));
    };
    let span_id = canonical_uuid(raw_span_id, "span id")?;
    let attempt_id = canonical_uuid(raw_attempt_id, "attempt id")?;
    let owner_token = owner_token(raw_owner_token)?;
    let native_session_id = opaque_locator(raw_native_session_id, "native session id")?;
    let root_session_id = optional_locator(raw_root_session_id.as_deref(), "root session id")?;
    let leaf_id = optional_locator(raw_leaf_id.as_deref(), "leaf id")?;

    let mut tx = pool.begin().await?;
    let hint = super::lifecycle::span_hint(&mut tx, organization_id, &span_id).await?;
    let run_id: String = hint.try_get("run_id")?;
    let binding_id: String = hint.try_get("binding_id")?;
    let segment_id: String = hint.try_get("segment_id")?;

    let context = lock_current_context(
        &mut tx,
        actor,
        &super::context::CurrentContextInput {
            organization_id,
            run_id: &run_id,
            attempt_id: &attempt_id,
            attempt_epoch: *attempt_epoch,
            owner_token: &owner_token,
            binding_id: &binding_id,
            segment_id: &segment_id,
        },
    )
    .await?;

    let span = sqlx::query(
        "SELECT run_id::text AS run_id, binding_id::text AS binding_id,
                segment_id::text AS segment_id, attempt_id::text AS attempt_id,
                attempt_epoch, owner_token, ordinal, relation, state,
                (closed_at IS NULL) AS is_open
         FROM run_runtime_spans WHERE org_id=$1::uuid AND id=$2::uuid FOR UPDATE",
    )
    .bind(organization_id)
    .bind(&span_id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(|| http(404, "Run span not found"))?;

    super::lifecycle::ensure_span_fence(
        &span,
        &context,
        &context.run_id,
        &context.attempt_id,
        context.attempt_epoch,
        &context.owner_token,
    )?;
    if span.try_get::<String, _>("state")? != "open" || !span.try_get::<bool, _>("is_open")? {
        return Err(http(409, "Run span does not match the current attempt"));
    }

    let stored_locator = (
        context.native_session_id.as_deref(),
        context.root_session_id.as_deref(),
        context.leaf_id.as_deref(),
    );
    let requested_locator = (
        Some(native_session_id.as_str()),
        root_session_id.as_deref(),
        leaf_id.as_deref(),
    );
    if stored_locator == requested_locator {
        return context.commit_live(tx, organization_id, &span_id).await;
    }
    if stored_locator != (None, None, None) {
        return Err(http(409, "Native session locator is already bound"));
    }

    let updated = sqlx::query(
        "UPDATE native_segments
         SET native_session_id=$4, root_session_id=$5, leaf_id=$6,
             state='open', updated_at=clock_timestamp()
         WHERE org_id=$1::uuid AND binding_id=$2::uuid AND id=$3::uuid
           AND native_session_id IS NULL AND root_session_id IS NULL AND leaf_id IS NULL
           AND state IN ('pending','open')",
    )
    .bind(organization_id)
    .bind(&context.binding_id)
    .bind(&context.segment_id)
    .bind(&native_session_id)
    .bind(&root_session_id)
    .bind(&leaf_id)
    .execute(&mut *tx)
    .await?;
    if updated.rows_affected() != 1 {
        return Err(http(409, "Native segment locator changed concurrently"));
    }

    let details = json!({
        "spanId": span_id,
        "bindingId": context.binding_id,
        "segmentId": context.segment_id,
        "attemptEpoch": context.attempt_epoch
    });
    write_span_activity(
        &mut tx,
        actor,
        organization_id,
        &context.run_id,
        "runtime.span.locator_bound",
        &span_id,
        details,
    )
    .await?;
    context.commit_live(tx, organization_id, &span_id).await
}
