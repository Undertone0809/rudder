use rudder_auth_core::VerifiedActor;
use serde_json::{Value, json};
use sqlx::{PgPool, Row};

use super::context::lock_current_context;
use super::lifecycle::write_span_activity;
use super::validation::{Result, canonical_uuid, http, owner_token};

pub(super) async fn open(
    pool: &PgPool,
    actor: &VerifiedActor,
    organization_id: &str,
    request: &super::Request,
) -> Result<Value> {
    let super::Request::Open {
        run_id,
        attempt_id,
        attempt_epoch,
        owner_token: raw_owner_token,
        binding_id,
        segment_id,
    } = request
    else {
        return Err(http(400, "Expected an open Run span request"));
    };
    let run_id = canonical_uuid(run_id, "run id")?;
    let attempt_id = canonical_uuid(attempt_id, "attempt id")?;
    let binding_id = canonical_uuid(binding_id, "binding id")?;
    let segment_id = canonical_uuid(segment_id, "segment id")?;
    let owner_token = owner_token(raw_owner_token)?;

    let mut tx = pool.begin().await?;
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

    let existing = pg_query!(
        "SELECT id::text AS id, attempt_id::text AS attempt_id, attempt_ref,
                attempt_epoch, owner_token, binding_id::text AS binding_id,
                segment_id::text AS segment_id, ordinal, relation, state,
                (closed_at IS NULL) AS is_open
         FROM run_runtime_spans
         WHERE org_id=$1::uuid AND run_id=$2::uuid AND ordinal=$3
         FOR UPDATE",
        [organization_id, &context.run_id, context.attempt_index],
    )
    .fetch_optional(&mut *tx)
    .await?;

    if let Some(existing) = existing {
        let span_id: String = existing.try_get("id")?;
        let matches = pg_text!(existing, "attempt_id", nullable)?.as_deref()
            == Some(context.attempt_id.as_str())
            && pg_text!(existing, "attempt_ref")? == context.attempt_id
            && existing.try_get::<i32, _>("attempt_epoch")? == context.attempt_epoch
            && pg_text!(existing, "owner_token")? == context.owner_token
            && pg_text!(existing, "binding_id")? == context.binding_id
            && pg_text!(existing, "segment_id")? == context.segment_id
            && existing.try_get::<i32, _>("ordinal")? == context.attempt_index
            && pg_text!(existing, "relation")? == "primary"
            && pg_text!(existing, "state")? == "open"
            && existing.try_get::<bool, _>("is_open")?;
        if !matches {
            return Err(http(409, "Run span conflicts with the current attempt"));
        }
        return context.commit_live(tx, organization_id, &span_id).await;
    }

    let span_id: String = pg_scalar!(
        "INSERT INTO run_runtime_spans
           (org_id, run_id, binding_id, segment_id, attempt_id, attempt_ref,
            attempt_epoch, owner_token, ordinal, relation, state)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, $6,
                 $7, $8, $9, 'primary', 'open')
         RETURNING id::text",
        [organization_id, &context.run_id],
        [&context.binding_id, &context.segment_id],
        [&context.attempt_id, &context.attempt_id],
        [context.attempt_epoch, &context.owner_token],
        [context.attempt_index],
    )
    .fetch_one(&mut *tx)
    .await?;

    let details = json!({
        "spanId": span_id,
        "bindingId": context.binding_id,
        "segmentId": context.segment_id,
        "attemptEpoch": context.attempt_epoch,
        "ordinal": context.attempt_index
    });
    write_span_activity(
        &mut tx,
        actor,
        organization_id,
        &context.run_id,
        "runtime.span.opened",
        &span_id,
        details,
    )
    .await?;
    context.commit_live(tx, organization_id, &span_id).await
}
