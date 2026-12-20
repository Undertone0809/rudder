use std::collections::{HashMap, HashSet};

use rudder_auth_core::VerifiedActor;
use serde_json::Value;
use sqlx::{PgPool, Postgres, Row, Transaction};

use crate::runtime_bindings;

use super::projection::span_and_segment;
use super::validation::{Result, canonical_uuid, http};

const MAX_TRANSCRIPT_LIMIT: i32 = 100;
const MAX_MESSAGE_LIMIT: i32 = 200;

fn transcript_from_payload(payload: &Value) -> Vec<Value> {
    payload
        .get("__chatTranscript")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
}

fn transcript_summary(entries: &[Value]) -> Value {
    if entries.is_empty() {
        return Value::Null;
    }
    let mut started_at: Option<String> = None;
    let mut ended_at: Option<String> = None;
    for entry in entries {
        let Some(ts) = entry.get("ts").and_then(Value::as_str) else {
            continue;
        };
        if started_at.as_deref().is_none_or(|value| ts < value) {
            started_at = Some(ts.to_owned());
        }
        if ended_at.as_deref().is_none_or(|value| ts > value) {
            ended_at = Some(ts.to_owned());
        }
    }
    serde_json::json!({
        "entryCount": entries.len(),
        "startedAt": started_at,
        "endedAt": ended_at,
    })
}

pub(super) async fn read(
    pool: &PgPool,
    actor: &VerifiedActor,
    organization_id: &str,
    raw_span_id: &str,
) -> Result<Value> {
    let span_id = canonical_uuid(raw_span_id, "span id")?;
    let mut tx = pool.begin().await?;
    let row = sqlx::query(
        "SELECT s.id::text AS span_id, s.binding_id::text AS binding_id,
                s.segment_id::text AS segment_id, b.agent_id::text AS agent_id,
                b.conversation_id::text AS conversation_id, b.target_type, b.target_id,
                b.principal_scope_ref
         FROM run_runtime_spans s
         JOIN runtime_bindings b ON b.org_id=s.org_id AND b.id=s.binding_id
         WHERE s.org_id=$1::uuid AND s.id=$2::uuid",
    )
    .bind(organization_id)
    .bind(&span_id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(|| http(404, "Run span not found"))?;

    let binding_id: String = row.try_get("binding_id")?;
    let segment_id: String = row.try_get("segment_id")?;
    let agent_id: String = row.try_get("agent_id")?;
    let target_type: Option<String> = row.try_get("target_type")?;
    let target_id: String = row.try_get("target_id")?;
    let conversation_id: Option<String> = row.try_get("conversation_id")?;
    let binding_scope: String = row.try_get("principal_scope_ref")?;
    if target_type.as_deref() != Some("chat_conversation")
        || conversation_id.as_deref() != Some(target_id.as_str())
    {
        return Err(http(404, "Run span not found"));
    }

    let principal_scope_ref = runtime_bindings::authorize_chat_target_read_tx(
        &mut tx,
        actor,
        organization_id,
        &target_id,
        &agent_id,
    )
    .await?;
    if binding_scope != principal_scope_ref {
        return Err(http(404, "Run span not found"));
    }
    let result =
        span_and_segment(&mut tx, organization_id, &span_id, &binding_id, &segment_id).await?;
    tx.commit().await?;
    Ok(result)
}

/// Read the bounded native event projection for one authorized Run span.
/// Cursors are generation sequence numbers and are scoped by the span's
/// immutable Run/Attempt identity; no provider call or legacy transcript read
/// is performed here.
pub(super) async fn read_transcript(
    pool: &PgPool,
    actor: &VerifiedActor,
    organization_id: &str,
    request: &super::Request,
) -> Result<Value> {
    let super::Request::ReadTranscript {
        span_id: raw_span_id,
        after_seq,
        limit,
    } = request
    else {
        return Err(http(400, "Expected a Run transcript read request"));
    };
    if *after_seq < 0 {
        return Err(http(400, "Invalid transcript cursor"));
    }
    let limit = (*limit).clamp(1, MAX_TRANSCRIPT_LIMIT);
    let span_id = canonical_uuid(raw_span_id, "span id")?;
    let mut tx = pool.begin().await?;
    let row = sqlx::query(
        "SELECT s.binding_id::text AS binding_id, s.segment_id::text AS segment_id,
                s.state, s.completeness, s.source_revision,
                r.chat_generation_id::text AS generation_id,
                b.agent_id::text AS agent_id, b.conversation_id::text AS conversation_id,
                b.target_type, b.target_id, b.principal_scope_ref
         FROM run_runtime_spans s
         JOIN runtime_bindings b ON b.org_id=s.org_id AND b.id=s.binding_id
         JOIN heartbeat_runs r ON r.org_id=s.org_id AND r.id=s.run_id
         WHERE s.org_id=$1::uuid AND s.id=$2::uuid",
    )
    .bind(organization_id)
    .bind(&span_id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(|| http(404, "Run span not found"))?;
    let binding_id: String = row.try_get("binding_id")?;
    let segment_id: String = row.try_get("segment_id")?;
    let generation_id: Option<String> = row.try_get("generation_id")?;
    let agent_id: String = row.try_get("agent_id")?;
    let target_type: Option<String> = row.try_get("target_type")?;
    let target_id: String = row.try_get("target_id")?;
    let conversation_id: Option<String> = row.try_get("conversation_id")?;
    let binding_scope: String = row.try_get("principal_scope_ref")?;
    if target_type.as_deref() != Some("chat_conversation")
        || conversation_id.as_deref() != Some(target_id.as_str())
        || generation_id.is_none()
    {
        return Err(http(404, "Run span not found"));
    }
    let principal_scope_ref = runtime_bindings::authorize_chat_target_read_tx(
        &mut tx,
        actor,
        organization_id,
        &target_id,
        &agent_id,
    )
    .await?;
    if binding_scope != principal_scope_ref {
        return Err(http(404, "Run span not found"));
    }
    let generation_id = generation_id.expect("checked above");
    let events = sqlx::query(
        "SELECT generation_seq, event_kind, payload, recorded_at::text AS recorded_at
         FROM chat_generation_events e
         JOIN chat_generations g ON g.org_id=e.org_id AND g.id=e.generation_id
         WHERE e.org_id=$1::uuid AND e.generation_id=$2::uuid
           AND e.generation_seq>$3 AND e.event_kind IN ('assistant_delta','runtime_output')
           AND (g.accepted_through_seq IS NULL OR e.generation_seq <= g.accepted_through_seq)
        ORDER BY e.generation_seq ASC LIMIT $4",
    )
    .bind(organization_id)
    .bind(&generation_id)
    .bind(*after_seq)
    .bind(limit + 1)
    .fetch_all(&mut *tx)
    .await?;
    let has_more = events.len() > limit as usize;
    let visible = events.into_iter().take(limit as usize);
    let mut items = Vec::new();
    let mut revision = *after_seq;
    for event in visible {
        let seq: i32 = event.try_get("generation_seq")?;
        revision = seq;
        let kind: String = event.try_get("event_kind")?;
        let payload: Value = event.try_get("payload")?;
        let recorded_at: String = event.try_get("recorded_at")?;
        items.push(serde_json::json!({
            "seq": seq,
            "kind": kind,
            "payload": payload,
            "recordedAt": recorded_at,
        }));
    }
    let span =
        span_and_segment(&mut tx, organization_id, &span_id, &binding_id, &segment_id).await?;
    tx.commit().await?;
    Ok(serde_json::json!({
        "spanId": span_id,
        "source": "native_event_ledger",
        "revision": revision,
        "availability": if row.try_get::<String, _>("state")? == "sealed" { "complete" } else { "partial" },
        "completeness": row.try_get::<Option<String>, _>("completeness")?,
        "nextCursor": has_more.then(|| revision.to_string()),
        "items": items,
        "span": span,
    }))
}

fn legacy_page(message_id: &str, entries: &[Value], after: i32, limit: i32) -> Value {
    let offset = (after as usize).min(entries.len());
    let end = (offset + limit as usize).min(entries.len());
    serde_json::json!({
        "messageId": message_id, "messageRef": message_id,
        "transcript": &entries[offset..end],
        "reader": {
            "source": "legacy_compatibility", "revision": after.max(end as i32), "availability": "complete",
            "nextCursor": (end < entries.len()).then(|| end.to_string()),
        },
    })
}

/// Resolve a user-visible assistant message to its exact Native Run span and
/// return the same bounded ledger projection used by the internal span reader.
/// The message lookup is only an index into the native Run; authorization and
/// event ownership are still checked from the binding and target rows below.
pub(super) async fn read_message_transcript(
    pool: &PgPool,
    actor: &VerifiedActor,
    organization_id: &str,
    request: &super::Request,
) -> Result<Value> {
    let super::Request::ReadMessageTranscript {
        conversation_id: raw_conversation_id,
        message_id: raw_message_id,
        after_seq,
        limit,
    } = request
    else {
        return Err(http(400, "Expected a message transcript read request"));
    };
    if *after_seq < 0 {
        return Err(http(400, "Invalid transcript cursor"));
    }
    let limit = (*limit).clamp(1, MAX_TRANSCRIPT_LIMIT);
    let conversation_id = canonical_uuid(raw_conversation_id, "conversation id")?;
    let message_id = canonical_uuid(raw_message_id, "message id")?;
    let mut tx = pool.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
        .execute(&mut *tx)
        .await?;
    sqlx::query("SET LOCAL statement_timeout = '5s'")
        .execute(&mut *tx)
        .await?;
    let native_row = sqlx::query(
        "SELECT m.id::text AS message_id, m.conversation_id::text AS conversation_id,
                m.run_id::text AS run_id,
                r.chat_generation_id::text AS generation_id,
                s.id::text AS span_id, s.binding_id::text AS binding_id,
                s.segment_id::text AS segment_id, s.state, s.completeness,
                b.agent_id::text AS agent_id, b.target_type, b.target_id,
                b.principal_scope_ref
         FROM chat_messages m
         JOIN heartbeat_runs r ON r.org_id=m.org_id AND r.id=m.run_id
           AND r.execution_authority='native_rust'
         JOIN run_runtime_spans s ON s.org_id=r.org_id AND s.run_id=r.id
           AND s.relation='primary'
         JOIN runtime_bindings b ON b.org_id=s.org_id AND b.id=s.binding_id
         WHERE m.org_id=$1::uuid AND m.conversation_id=$2::uuid
           AND m.id=$3::uuid AND m.role='assistant'",
    )
    .bind(organization_id)
    .bind(&conversation_id)
    .bind(&message_id)
    .fetch_optional(&mut *tx)
    .await?;
    let Some(row) = native_row else {
        let message = sqlx::query(
            "SELECT m.id::text AS message_id, m.structured_payload,
                    COALESCE(c.preferred_agent_id, c.routed_agent_id)::text AS agent_id,
                    c.conversation_kind
             FROM chat_messages m
             JOIN chat_conversations c ON c.org_id=m.org_id AND c.id=m.conversation_id
             WHERE m.org_id=$1::uuid AND m.conversation_id=$2::uuid
               AND m.id=$3::uuid AND m.role='assistant'",
        )
        .bind(organization_id)
        .bind(&conversation_id)
        .bind(&message_id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or_else(|| http(404, "Chat message not found"))?;
        let conversation_kind: String = message.try_get("conversation_kind")?;
        let agent_id: Option<String> = message.try_get("agent_id")?;
        if let Some(agent_id) = agent_id.as_deref() {
            runtime_bindings::authorize_chat_target_read_tx(
                &mut tx,
                actor,
                organization_id,
                &conversation_id,
                agent_id,
            )
            .await?;
        } else if conversation_kind == "side_chat" {
            runtime_bindings::authorize_chat_target_read_without_agent_tx(
                &mut tx,
                actor,
                organization_id,
                &conversation_id,
            )
            .await?;
        } else {
            return Err(http(409, "Native Chat conversation has no selected Agent"));
        }
        if conversation_kind != "side_chat" {
            let ids = std::slice::from_ref(&message_id);
            let legacy =
                legacy_chat_owner(&mut tx, actor, organization_id, &conversation_id).await?;
            if conversation_kind != "chat"
                || !readable_outputs(&mut tx, legacy, organization_id, &conversation_id, ids)
                    .await?
            {
                return Err(http(404, "Native transcript message not found"));
            }
            if legacy
                && let Some(ledger) = legacy_ledger(&mut tx, organization_id, &conversation_id, ids)
                    .await?
                    .remove(&message_id)
                && !ledger.transcript.is_empty()
            {
                tx.commit().await?;
                return Ok(legacy_page(
                    &message_id,
                    &ledger.transcript,
                    *after_seq,
                    limit,
                ));
            }
        }
        let detached = sqlx::query(
            "SELECT entry_seq + 1 AS entry_seq, payload
             FROM chat_message_transcript_entries
             WHERE org_id=$1::uuid AND message_id=$2::uuid AND entry_seq>=$3
             ORDER BY entry_seq ASC LIMIT $4",
        )
        .bind(organization_id)
        .bind(&message_id)
        .bind(*after_seq)
        .bind(limit + 1)
        .fetch_all(&mut *tx)
        .await?;
        let has_more = detached.len() > limit as usize;
        let visible = detached.into_iter().take(limit as usize);
        let mut transcript: Vec<Value> = Vec::new();
        let mut revision = *after_seq;
        for entry in visible {
            revision = entry.try_get("entry_seq")?;
            transcript.push(entry.try_get("payload")?);
        }
        // Exhausting a detached page must not restart a stale embedded copy.
        if transcript.is_empty()
            && let Some(payload) = message.try_get::<Option<Value>, _>("structured_payload")?
            && let Some(entries) = payload.get("__chatTranscript").and_then(Value::as_array)
            && (*after_seq == 0
                || !sqlx::query_scalar::<_, bool>(
                    "SELECT EXISTS(SELECT FROM chat_message_transcript_entries
                 WHERE org_id=$1::uuid AND message_id=$2::uuid)",
                )
                .bind(organization_id)
                .bind(&message_id)
                .fetch_one(&mut *tx)
                .await?)
        {
            tx.commit().await?;
            return Ok(legacy_page(&message_id, entries, *after_seq, limit));
        }
        tx.commit().await?;
        return Ok(serde_json::json!({
            "messageId": message_id.clone(),
            "messageRef": message_id,
            "transcript": transcript,
            "reader": {
                "source": "legacy_compatibility",
                "revision": revision,
                "availability": "complete",
                "nextCursor": has_more.then_some(revision.to_string()),
            },
        }));
    };
    let message_id: String = row.try_get("message_id")?;
    let conversation_id: String = row.try_get("conversation_id")?;
    let run_id: String = row.try_get("run_id")?;
    let generation_id: String = row.try_get("generation_id")?;
    let span_id: String = row.try_get("span_id")?;
    let binding_id: String = row.try_get("binding_id")?;
    let segment_id: String = row.try_get("segment_id")?;
    let agent_id: String = row.try_get("agent_id")?;
    let target_type: Option<String> = row.try_get("target_type")?;
    let target_id: String = row.try_get("target_id")?;
    let binding_scope: String = row.try_get("principal_scope_ref")?;
    if target_type.as_deref() != Some("chat_conversation") || target_id != conversation_id {
        return Err(http(404, "Native transcript message not found"));
    }
    let principal_scope_ref = runtime_bindings::authorize_chat_target_read_tx(
        &mut tx,
        actor,
        organization_id,
        &conversation_id,
        &agent_id,
    )
    .await?;
    if binding_scope != principal_scope_ref {
        return Err(http(404, "Native transcript message not found"));
    }
    let events = sqlx::query(
        "SELECT e.generation_seq, e.attempt_epoch, e.event_kind, e.assistant_message_id::text,
                e.run_id::text, e.payload, e.recorded_at::text AS recorded_at
         FROM chat_generation_events e
         JOIN chat_generations g ON g.org_id=e.org_id AND g.id=e.generation_id
         WHERE e.org_id=$1::uuid AND e.generation_id=$2::uuid
           AND e.generation_seq>$3
           AND e.event_kind IN ('assistant_delta','runtime_output','transcript')
           AND (g.accepted_through_seq IS NULL OR e.generation_seq <= g.accepted_through_seq)
           ORDER BY e.generation_seq ASC LIMIT $4",
    )
    .bind(organization_id)
    .bind(&generation_id)
    .bind(*after_seq)
    .bind(limit + 1)
    .fetch_all(&mut *tx)
    .await?;
    let has_more = events.len() > limit as usize;
    let visible = events.into_iter().take(limit as usize);
    let mut transcript = Vec::new();
    let mut revision = *after_seq;
    for event in visible {
        let seq: i32 = event.try_get("generation_seq")?;
        revision = seq;
        let kind: String = event.try_get("event_kind")?;
        let payload: Value = event.try_get("payload")?;
        let recorded_at: String = event.try_get("recorded_at")?;
        if kind == "transcript" {
            let mut entry = if payload.get("nativeSource").is_some() {
                let attempt_epoch: i32 = event.try_get("attempt_epoch")?;
                let event_run_id: Option<String> = event.try_get("run_id")?;
                let assistant_message_id: Option<String> = event.try_get("assistant_message_id")?;
                if event_run_id.as_deref() != Some(run_id.as_str())
                    || assistant_message_id.as_deref() != Some(message_id.as_str())
                {
                    return Err(http(409, "Native Hermes transcript association changed"));
                }
                let projection = super::super::native_chat::execution::hermes_progress::validate_public_projection(
                    &payload,
                    organization_id,
                    &generation_id,
                    &run_id,
                    attempt_epoch,
                    &message_id,
                )
                .ok_or_else(|| http(409, "Native Hermes transcript provenance is invalid"))?;
                projection.entry
            } else {
                let Some(entry) = payload.get("entry").cloned() else {
                    continue;
                };
                entry
            };
            if let Value::Object(object) = &mut entry {
                object.insert(
                    "generationId".to_owned(),
                    Value::String(generation_id.clone()),
                );
                object.insert("generationSeqStart".to_owned(), Value::from(seq));
                object.insert("generationSeqEnd".to_owned(), Value::from(seq));
            }
            transcript.push(entry);
            continue;
        }
        let text = match kind.as_str() {
            "assistant_delta" => payload.get("delta").and_then(Value::as_str),
            "runtime_output" => payload.get("body").and_then(Value::as_str),
            _ => None,
        };
        let Some(text) = text else { continue };
        transcript.push(serde_json::json!({
            "kind": "assistant",
            "ts": recorded_at,
            "text": text,
            "delta": kind == "assistant_delta",
            "phase": if kind == "runtime_output" { "final_answer" } else { "commentary" },
            "generationId": generation_id.clone(),
            "generationSeqStart": seq,
            "generationSeqEnd": seq,
        }));
    }
    let span =
        span_and_segment(&mut tx, organization_id, &span_id, &binding_id, &segment_id).await?;
    let availability = if row.try_get::<String, _>("state")? == "sealed" {
        "complete"
    } else {
        "partial"
    };
    let completeness: Option<String> = row.try_get("completeness")?;
    tx.commit().await?;
    Ok(serde_json::json!({
        "messageId": message_id.clone(),
        "messageRef": message_id,
        "transcript": transcript,
        "reader": {
            "source": "native_event_ledger",
            "spanId": span_id,
            "revision": revision,
            "availability": availability,
            "completeness": completeness,
            "nextCursor": has_more.then(|| revision.to_string()),
        },
        "span": span,
    }))
}

/// Match the run's exact output, then verify either its source turn or the
/// result event stored by older issue-backed runs.
// Classify before pagination. A page consisting only of user messages must
// observe the same ownership check as the page containing the old reply.
async fn legacy_chat_owner(
    tx: &mut Transaction<'_, Postgres>,
    actor: &VerifiedActor,
    organization_id: &str,
    conversation_id: &str,
) -> Result<bool> {
    let owner = sqlx::query_scalar::<_, Option<String>>(
        "SELECT c.created_by_user_id FROM chat_conversations c
         WHERE c.org_id=$1::uuid AND c.id=$2::uuid AND c.conversation_kind='chat'
           AND NOT EXISTS (SELECT FROM automation_runs a WHERE a.org_id=c.org_id
                           AND a.linked_chat_conversation_id=c.id)
           AND NOT EXISTS (SELECT FROM chat_generations g WHERE g.org_id=c.org_id
                           AND g.conversation_id=c.id AND g.execution_authority='native_rust')
           AND NOT EXISTS (SELECT FROM heartbeat_runs h WHERE h.org_id=c.org_id
                           AND h.chat_conversation_id=c.id AND h.execution_authority='native_rust')
           AND NOT EXISTS (SELECT FROM runtime_bindings b WHERE b.org_id=c.org_id
                           AND (b.conversation_id=c.id OR
                                (b.target_type='chat_conversation' AND b.target_id=$2)))",
    )
    .bind(organization_id)
    .bind(conversation_id)
    .fetch_optional(&mut **tx)
    .await?;
    match owner {
        None => Ok(false),
        Some(Some(owner)) if actor.actor().kind == "user" && actor.actor().id == owner => Ok(true),
        _ => Err(http(404, "Chat conversation not found")),
    }
}

// A missing native span never grants access to a compatibility transcript.
async fn readable_outputs(
    tx: &mut Transaction<'_, Postgres>,
    legacy: bool,
    organization_id: &str,
    conversation_id: &str,
    message_ids: &[String],
) -> Result<bool> {
    if message_ids.is_empty() {
        return Ok(true);
    }
    let count = sqlx::query_scalar::<_, i64>(
        "SELECT COUNT(*) FROM (
         SELECT output.id
         FROM automation_runs run
         JOIN chat_messages output
           ON output.org_id=run.org_id AND output.conversation_id=run.linked_chat_conversation_id
           AND output.id=COALESCE(run.terminal_chat_message_id, run.last_chat_message_id)
           AND output.role='assistant'
         LEFT JOIN chat_messages source
           ON source.org_id=run.org_id AND source.conversation_id=run.linked_chat_conversation_id
           AND source.id=run.started_chat_message_id AND source.role='user'
         WHERE run.org_id=$1::uuid AND run.linked_chat_conversation_id=$2::uuid
           AND output.id=ANY($3::text[]::uuid[])
           AND (
             (output.chat_turn_id=source.chat_turn_id AND output.turn_variant=source.turn_variant)
             OR (
               output.id=run.terminal_chat_message_id
               AND output.structured_payload->>'eventType'='automation_run_result'
               AND output.structured_payload->>'automationId'=run.automation_id::text
               AND output.structured_payload->>'runId'=run.id::text
               AND (run.linked_issue_id IS NULL
                    OR output.structured_payload->>'issueId'=run.linked_issue_id::text)
             )
           )
         UNION
         SELECT m.id
         FROM chat_messages m
         LEFT JOIN heartbeat_runs r ON r.org_id=m.org_id AND r.id=m.run_id
         WHERE m.org_id=$1::uuid AND m.conversation_id=$2::uuid AND m.id=ANY($3::text[]::uuid[])
           AND $4 AND m.role='assistant'
           AND ((r.execution_authority='legacy_ts' AND r.invocation_source='chat'
                 AND r.chat_conversation_id=m.conversation_id AND r.chat_generation_id IS NULL)
             OR (m.run_id IS NULL AND (
                  EXISTS (SELECT FROM chat_message_transcript_entries d
                          WHERE d.org_id=m.org_id AND d.message_id=m.id)
                  OR jsonb_typeof(m.structured_payload->'__chatTranscript')='array'
                  OR (m.status='failed' AND EXISTS (
                      SELECT FROM chat_messages u WHERE u.org_id=m.org_id AND u.conversation_id=m.conversation_id
                        AND u.role='user' AND u.chat_turn_id=m.chat_turn_id AND u.turn_variant=m.turn_variant))
                  OR EXISTS (SELECT FROM chat_generation_events e
                             JOIN chat_generations g ON g.id=e.generation_id AND g.org_id=e.org_id
                             WHERE e.org_id=m.org_id AND g.conversation_id=m.conversation_id
                               AND e.assistant_message_id=m.id AND g.execution_authority='legacy_ts')
             )))
        ) visible",
    )
    .bind(organization_id)
    .bind(conversation_id)
    .bind(message_ids)
    .bind(legacy)
    .fetch_one(&mut **tx)
    .await?;
    Ok(count == message_ids.len() as i64)
}

struct LegacyGeneration {
    id: String,
    terminal_reason: Value,
    transcript: Vec<Value>,
}

// Reuse Messenger's exact message and accepted-through boundary. Historical
// TypeScript runs deliberately have no heartbeat_runs.chat_generation_id.
async fn legacy_ledger(
    tx: &mut Transaction<'_, Postgres>,
    organization_id: &str,
    conversation_id: &str,
    message_ids: &[String],
) -> Result<HashMap<String, LegacyGeneration>> {
    let mut ledger = HashMap::new();
    if message_ids.is_empty() {
        return Ok(ledger);
    }
    let projections = sqlx::query_scalar::<_, String>(concat!(
        include_str!("../messenger_reads/chat/generations.sql"),
        " AND m.id=ANY($3::text[]::uuid[]) AND g.execution_authority='legacy_ts'"
    ))
    .bind(organization_id)
    .bind(conversation_id)
    .bind(message_ids)
    .fetch_all(&mut **tx)
    .await?;
    for raw in projections {
        let mut row: Value =
            serde_json::from_str(&raw).map_err(|_| http(500, "Invalid stored Chat generation"))?;
        ledger.insert(
            row["messageId"].as_str().unwrap_or_default().to_owned(),
            LegacyGeneration {
                id: row["generationId"].as_str().unwrap_or_default().to_owned(),
                terminal_reason: row["terminalReason"].take(),
                transcript: match row["transcript"].take() {
                    Value::Array(entries) => entries,
                    _ => Vec::new(),
                },
            },
        );
    }
    Ok(ledger)
}

/// Read the bounded user-visible message projection for a Native Chat
/// conversation. This is deliberately separate from the legacy TypeScript
/// transcript hydrator. Structured payloads, approvals, and attachments are
/// projected from the same authorized snapshot as the message rows, while
/// provider locators remain outside the Reader contract. Detailed transcript
/// ranges remain available through `read_message_transcript`.
pub(super) async fn read_conversation_messages(
    pool: &PgPool,
    actor: &VerifiedActor,
    organization_id: &str,
    request: &super::Request,
) -> Result<Value> {
    let super::Request::ReadConversationMessages {
        conversation_id: raw_conversation_id,
        limit,
        cursor,
        include_transcript,
    } = request
    else {
        return Err(http(400, "Expected a conversation message read request"));
    };
    let cursor = cursor
        .as_deref()
        .map(|raw| canonical_uuid(raw, "message cursor"))
        .transpose()?;
    let conversation_id = canonical_uuid(raw_conversation_id, "conversation id")?;
    let limit = (*limit).clamp(1, MAX_MESSAGE_LIMIT);
    let mut tx = pool.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
        .execute(&mut *tx)
        .await?;
    sqlx::query("SET LOCAL statement_timeout = '5s'")
        .execute(&mut *tx)
        .await?;

    let target = sqlx::query(
        "SELECT COALESCE(preferred_agent_id, routed_agent_id)::text AS agent_id,
                conversation_kind
         FROM chat_conversations
         WHERE org_id=$1::uuid AND id=$2::uuid
           AND conversation_kind IN ('chat', 'side_chat')",
    )
    .bind(organization_id)
    .bind(&conversation_id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(|| http(404, "Chat conversation not found"))?;
    let agent_id: Option<String> = target.try_get("agent_id")?;
    let conversation_kind: String = target.try_get("conversation_kind")?;
    if let Some(agent_id) = agent_id.as_deref() {
        runtime_bindings::authorize_chat_target_read_tx(
            &mut tx,
            actor,
            organization_id,
            &conversation_id,
            agent_id,
        )
        .await?;
    } else if conversation_kind == "side_chat" {
        runtime_bindings::authorize_chat_target_read_without_agent_tx(
            &mut tx,
            actor,
            organization_id,
            &conversation_id,
        )
        .await?;
    } else {
        return Err(http(409, "Native Chat conversation has no selected Agent"));
    }

    let is_legacy = conversation_kind == "chat"
        && legacy_chat_owner(&mut tx, actor, organization_id, &conversation_id).await?;
    let rows = sqlx::query(
        "SELECT m.id::text AS id, m.org_id::text AS org_id,
                m.conversation_id::text AS conversation_id, m.role, m.kind,
                m.status, m.body, m.structured_payload,
                m.approval_id::text AS approval_id,
                m.run_id::text AS run_id, m.replying_agent_id::text AS replying_agent_id,
                m.chat_turn_id::text AS chat_turn_id, m.turn_variant,
                m.superseded_at::text AS superseded_at,
                m.created_at::text AS created_at, m.updated_at::text AS updated_at,
                g.id::text AS generation_id, g.terminal_reason,
                g.execution_authority, g.status AS generation_status
         FROM chat_messages m
         LEFT JOIN heartbeat_runs r ON r.org_id=m.org_id AND r.id=m.run_id
         LEFT JOIN chat_generations g ON g.org_id=r.org_id AND g.id=r.chat_generation_id
         WHERE m.org_id=$1::uuid AND m.conversation_id=$2::uuid
           AND ($3::uuid IS NULL OR (m.created_at, m.id) > (
             SELECT c.created_at, c.id FROM chat_messages c
             WHERE c.org_id=$1::uuid AND c.conversation_id=$2::uuid AND c.id=$3::uuid
           ))
         ORDER BY m.created_at ASC, m.id ASC
         LIMIT $4",
    )
    .bind(organization_id)
    .bind(&conversation_id)
    .bind(cursor)
    .bind(limit + 1)
    .fetch_all(&mut *tx)
    .await?;
    let mut detached_assistant_ids = Vec::new();
    if conversation_kind == "chat" {
        for row in rows.iter().take(limit as usize) {
            if row.try_get::<String, _>("role")? == "assistant"
                && row
                    .try_get::<Option<String>, _>("execution_authority")?
                    .as_deref()
                    != Some("native_rust")
            {
                detached_assistant_ids.push(row.try_get("id")?);
            }
        }
        if !readable_outputs(
            &mut tx,
            is_legacy,
            organization_id,
            &conversation_id,
            &detached_assistant_ids,
        )
        .await?
        {
            return Err(http(
                409,
                "Native Chat Reader found a legacy assistant projection",
            ));
        }
    }
    let has_more = rows.len() > limit as usize;
    let next_cursor = rows
        .get(limit.saturating_sub(1) as usize)
        .and_then(|row| row.try_get::<String, _>("id").ok());
    let generation_ids = rows
        .iter()
        .filter_map(|row| {
            row.try_get::<Option<String>, _>("generation_id")
                .ok()
                .flatten()
        })
        .collect::<Vec<_>>();
    let mut legacy = if is_legacy {
        legacy_ledger(
            &mut tx,
            organization_id,
            &conversation_id,
            &detached_assistant_ids,
        )
        .await?
    } else {
        HashMap::new()
    };
    let message_ids = rows
        .iter()
        .filter_map(|row| row.try_get::<String, _>("id").ok())
        .collect::<Vec<_>>();
    let approval_ids = rows
        .iter()
        .filter_map(|row| {
            row.try_get::<Option<String>, _>("approval_id")
                .ok()
                .flatten()
        })
        .collect::<Vec<_>>();
    let mut approval_by_id: HashMap<String, Value> = HashMap::new();
    if !approval_ids.is_empty() {
        let approval_rows = sqlx::query(
            "SELECT a.id::text AS id,
                    jsonb_build_object(
                      'id', a.id::text,
                      'orgId', a.org_id::text,
                      'type', a.type,
                      'requestedByAgentId', a.requested_by_agent_id::text,
                      'requestedByUserId', a.requested_by_user_id,
                      'status', a.status,
                      'payload', a.payload,
                      'decisionNote', a.decision_note,
                      'decidedByUserId', a.decided_by_user_id,
                      'decidedAt', a.decided_at,
                      'createdAt', a.created_at,
                      'updatedAt', a.updated_at
                    ) AS value
             FROM approvals a
             WHERE a.org_id=$1::uuid AND a.id=ANY($2::text[]::uuid[])",
        )
        .bind(organization_id)
        .bind(&approval_ids)
        .fetch_all(&mut *tx)
        .await?;
        for row in approval_rows {
            approval_by_id.insert(row.try_get("id")?, row.try_get("value")?);
        }
    }
    let mut attachments_by_message_id: HashMap<String, Vec<Value>> = HashMap::new();
    if !message_ids.is_empty() {
        let attachment_rows = sqlx::query(
            "SELECT ca.message_id::text AS message_id,
                    CASE
                      WHEN a.content_type='text/html' AND a.created_by_agent_id IS NOT NULL THEN
                        jsonb_build_object(
                          'id', ca.id::text,
                          'orgId', ca.org_id::text,
                          'conversationId', ca.conversation_id::text,
                          'messageId', ca.message_id::text,
                          'assetId', ca.asset_id::text,
                          'contentType', a.content_type,
                          'byteSize', a.byte_size,
                          'sha256', a.sha256,
                          'originalFilename', a.original_filename,
                          'createdByAgentId', a.created_by_agent_id::text,
                          'createdByUserId', a.created_by_user_id,
                          'createdAt', ca.created_at,
                          'updatedAt', ca.updated_at,
                          'contentPath', '/api/assets/' || a.id::text || '/content'
                        )
                      ELSE
                        jsonb_build_object(
                          'id', ca.id::text,
                          'orgId', ca.org_id::text,
                          'conversationId', ca.conversation_id::text,
                          'messageId', ca.message_id::text,
                          'assetId', ca.asset_id::text,
                          'provider', a.provider,
                          'objectKey', a.object_key,
                          'contentType', a.content_type,
                          'byteSize', a.byte_size,
                          'sha256', a.sha256,
                          'originalFilename', a.original_filename,
                          'createdByAgentId', a.created_by_agent_id::text,
                          'createdByUserId', a.created_by_user_id,
                          'createdAt', ca.created_at,
                          'updatedAt', ca.updated_at,
                          'contentPath', '/api/assets/' || a.id::text || '/content'
                        )
                    END AS value
             FROM chat_attachments ca
             INNER JOIN assets a
               ON a.org_id=ca.org_id AND a.id=ca.asset_id
             WHERE ca.org_id=$1::uuid AND ca.message_id=ANY($2::text[]::uuid[])
             ORDER BY ca.created_at ASC, ca.id ASC",
        )
        .bind(organization_id)
        .bind(&message_ids)
        .fetch_all(&mut *tx)
        .await?;
        for row in attachment_rows {
            attachments_by_message_id
                .entry(row.try_get("message_id")?)
                .or_default()
                .push(row.try_get("value")?);
        }
    }
    let mut detached_by_message_id: HashMap<String, Vec<Value>> = HashMap::new();
    let mut detached_summary_by_message_id: HashMap<String, Value> = HashMap::new();
    if !message_ids.is_empty() && *include_transcript {
        let detached_rows = sqlx::query(
            "SELECT message_id::text AS message_id, entry_seq, payload
             FROM chat_message_transcript_entries
             WHERE org_id=$1::uuid AND message_id=ANY($2::text[]::uuid[])
             ORDER BY message_id, entry_seq ASC",
        )
        .bind(organization_id)
        .bind(&message_ids)
        .fetch_all(&mut *tx)
        .await?;
        for row in detached_rows {
            detached_by_message_id
                .entry(row.try_get("message_id")?)
                .or_default()
                .push(row.try_get("payload")?);
        }
    } else if !message_ids.is_empty() {
        let summaries = sqlx::query(
            "SELECT message_id::text AS message_id, COUNT(*) AS entry_count,
                    MIN((payload->>'ts') COLLATE \"C\") FILTER (
                        WHERE jsonb_typeof(payload->'ts')='string'
                    ) AS started_at,
                    MAX((payload->>'ts') COLLATE \"C\") FILTER (
                        WHERE jsonb_typeof(payload->'ts')='string'
                    ) AS ended_at
             FROM chat_message_transcript_entries
             WHERE org_id=$1::uuid AND message_id=ANY($2::text[]::uuid[])
             GROUP BY message_id",
        )
        .bind(organization_id)
        .bind(&message_ids)
        .fetch_all(&mut *tx)
        .await?;
        for row in summaries {
            detached_summary_by_message_id.insert(
                row.try_get("message_id")?,
                serde_json::json!({
                    "entryCount": row.try_get::<i64, _>("entry_count")?,
                    "startedAt": row.try_get::<Option<String>, _>("started_at")?,
                    "endedAt": row.try_get::<Option<String>, _>("ended_at")?,
                }),
            );
        }
    }
    let mut transcript_by_generation: HashMap<String, Vec<Value>> = HashMap::new();
    let mut fallback_by_generation: HashMap<String, Vec<Value>> = HashMap::new();
    let mut transcript_summary_by_generation: HashMap<String, Value> = HashMap::new();
    let mut codex_transcript_candidates = HashSet::new();
    if !generation_ids.is_empty() {
        let summaries = sqlx::query(
            "SELECT g.id::text AS generation_id, count(e.generation_seq)::bigint AS entry_count,
                    min(e.recorded_at)::text AS started_at, max(e.recorded_at)::text AS ended_at,
                    EXISTS (
                      SELECT 1
                      FROM heartbeat_runs r
                      JOIN heartbeat_run_attempts a
                        ON a.org_id=r.org_id AND a.run_id=r.id
                      JOIN run_runtime_spans s
                        ON s.org_id=r.org_id AND s.run_id=r.id
                       AND s.attempt_id=a.id AND s.relation='primary'
                      JOIN runtime_bindings b
                        ON b.org_id=s.org_id AND b.id=s.binding_id
                      JOIN native_segments n
                        ON n.org_id=s.org_id AND n.binding_id=s.binding_id AND n.id=s.segment_id
                      WHERE r.org_id=g.org_id AND r.chat_generation_id=g.id
                        AND r.execution_authority='native_rust' AND r.status='succeeded'
                        AND r.chat_conversation_id=g.conversation_id
                        AND r.scene='chat' AND r.target_type='chat_conversation'
                        AND r.target_id=g.conversation_id::text
                        AND g.execution_authority='native_rust' AND g.status='completed'
                        AND g.terminal_reason IS DISTINCT FROM 'operator_stop'
                        AND g.stop_requested_at IS NULL AND g.accepted_through_seq IS NULL
                        AND g.runtime_terminal_at IS NOT NULL AND g.completed_at IS NOT NULL
                        AND g.provider_thread_id=a.provider_thread_id
                        AND g.provider_turn_id=a.provider_turn_id
                        AND a.runtime_type='codex_local' AND a.status='succeeded'
                        AND a.protocol_phase='execution_terminal_committed'
                        AND a.attempt_epoch=s.attempt_epoch
                        AND a.generation_attempt_epoch=g.attempt_epoch
                        AND a.connection_epoch IS NOT NULL
                        AND a.provider_thread_id IS NOT NULL AND a.provider_turn_id IS NOT NULL
                        AND a.checkpoint_json->>'phase'='execution_terminal_committed'
                        AND a.checkpoint_json->>'threadId'=a.provider_thread_id
                        AND a.checkpoint_json->>'turnId'=a.provider_turn_id
                        AND s.state='sealed' AND s.completeness='terminal_only'
                        AND s.native_execution_ref=a.provider_turn_id
                        AND s.selector_json->>'kind'='codex_turn'
                        AND s.selector_json->>'threadId'=a.provider_thread_id
                        AND s.selector_json->>'turnId'=a.provider_turn_id
                        AND b.runtime_type='codex_local' AND b.agent_id=r.agent_id
                        AND b.target_type='chat_conversation'
                        AND b.target_id=g.conversation_id::text
                        AND b.host_id IS NOT NULL AND b.profile_id IS NOT NULL
                        AND b.principal_scope_ref IS NOT NULL
                        AND n.runtime_type='codex_local'
                        AND n.state IN ('open','sealed')
                        AND n.native_session_id=a.provider_thread_id
                        AND NOT EXISTS (
                          SELECT 1 FROM chat_generation_events e2
                          WHERE e2.org_id=g.org_id AND e2.generation_id=g.id
                            AND e2.event_kind IN ('assistant_delta','runtime_output','transcript')
                            AND (g.accepted_through_seq IS NULL OR e2.generation_seq <= g.accepted_through_seq)
                        )
                        AND (SELECT count(*) FROM run_runtime_spans s2
                             WHERE s2.org_id=r.org_id AND s2.run_id=r.id
                               AND s2.relation='primary')=1
                        AND (SELECT count(*) FROM heartbeat_run_attempts a2
                             WHERE a2.org_id=r.org_id AND a2.run_id=r.id)=1
                    ) AS codex_source_candidate
             FROM chat_generations g
             LEFT JOIN chat_generation_events e
               ON e.org_id=g.org_id AND e.generation_id=g.id AND e.event_kind='transcript'
              AND (g.accepted_through_seq IS NULL OR e.generation_seq <= g.accepted_through_seq)
             WHERE g.org_id=$1::uuid AND g.id=ANY($2::text[]::uuid[])
             GROUP BY g.id",
        )
        .bind(organization_id)
        .bind(&generation_ids)
        .fetch_all(&mut *tx)
        .await?;
        for summary in summaries {
            let generation_id: String = summary.try_get("generation_id")?;
            let entry_count: i64 = summary.try_get("entry_count")?;
            if entry_count == 0 && summary.try_get::<bool, _>("codex_source_candidate")? {
                codex_transcript_candidates.insert(generation_id.clone());
            }
            transcript_summary_by_generation.insert(
                generation_id,
                if entry_count > 0 {
                    serde_json::json!({
                        "entryCount": entry_count,
                        "startedAt": summary.try_get::<Option<String>, _>("started_at")?,
                        "endedAt": summary.try_get::<Option<String>, _>("ended_at")?,
                    })
                } else {
                    Value::Null
                },
            );
        }
    }
    if *include_transcript && !generation_ids.is_empty() {
        let events = sqlx::query(
            "SELECT e.generation_id::text AS generation_id, e.generation_seq, e.attempt_epoch,
                    e.event_kind, e.assistant_message_id::text, e.run_id::text, e.payload,
                    e.recorded_at::text AS recorded_at
             FROM chat_generation_events e
             JOIN chat_generations g ON g.org_id=e.org_id AND g.id=e.generation_id
             WHERE e.org_id=$1::uuid AND e.generation_id=ANY($2::text[]::uuid[])
               AND (g.accepted_through_seq IS NULL OR e.generation_seq <= g.accepted_through_seq)
               AND e.event_kind IN ('assistant_delta','runtime_output','transcript')
             ORDER BY e.generation_id, e.generation_seq ASC",
        )
        .bind(organization_id)
        .bind(&generation_ids)
        .fetch_all(&mut *tx)
        .await?;
        for event in events {
            let generation_id: String = event.try_get("generation_id")?;
            let kind: String = event.try_get("event_kind")?;
            let payload: Value = event.try_get("payload")?;
            let seq: i32 = event.try_get("generation_seq")?;
            let recorded_at: String = event.try_get("recorded_at")?;
            if kind == "transcript" {
                let mut entry = if payload.get("nativeSource").is_some() {
                    let attempt_epoch: i32 = event.try_get("attempt_epoch")?;
                    let run_id: Option<String> = event.try_get("run_id")?;
                    let assistant_message_id: Option<String> =
                        event.try_get("assistant_message_id")?;
                    let (Some(run_id), Some(assistant_message_id)) = (run_id, assistant_message_id)
                    else {
                        return Err(http(409, "Native Hermes transcript association is missing"));
                    };
                    let projection = super::super::native_chat::execution::hermes_progress::validate_public_projection(
                        &payload,
                        organization_id,
                        &generation_id,
                        &run_id,
                        attempt_epoch,
                        &assistant_message_id,
                    )
                    .ok_or_else(|| http(409, "Native Hermes transcript provenance is invalid"))?;
                    projection.entry
                } else {
                    let Some(entry) = payload.get("entry").cloned() else {
                        continue;
                    };
                    entry
                };
                if let Value::Object(object) = &mut entry {
                    object.insert(
                        "generationId".to_owned(),
                        Value::String(generation_id.clone()),
                    );
                    object.insert("generationSeqStart".to_owned(), Value::from(seq));
                    object.insert("generationSeqEnd".to_owned(), Value::from(seq));
                }
                transcript_by_generation
                    .entry(generation_id)
                    .or_default()
                    .push(entry);
            } else {
                let Some(text) = (match kind.as_str() {
                    "assistant_delta" => payload.get("delta").and_then(Value::as_str),
                    "runtime_output" => payload.get("body").and_then(Value::as_str),
                    _ => None,
                }) else {
                    continue;
                };
                fallback_by_generation
                    .entry(generation_id.clone())
                    .or_default()
                    .push(serde_json::json!({
                        "kind": "assistant",
                        "ts": recorded_at,
                        "text": text,
                        "delta": kind == "assistant_delta",
                        "phase": if kind == "runtime_output" { "final_answer" } else { "commentary" },
                        "generationId": generation_id,
                        "generationSeqStart": seq,
                        "generationSeqEnd": seq,
                    }));
            }
        }
        for (generation_id, fallback) in fallback_by_generation {
            transcript_by_generation
                .entry(generation_id)
                .or_insert(fallback);
        }
    }
    let mut messages = Vec::new();
    for row in rows.into_iter().take(limit as usize) {
        let role: String = row.try_get("role")?;
        let run_id: Option<String> = row.try_get("run_id")?;
        let body: String = row.try_get("body")?;
        if body.len() > 262_144 {
            return Err(http(422, "Native Chat message exceeds the read bound"));
        }
        let id: String = row.try_get("id")?;
        let historical = legacy.remove(&id);
        let generation_id = row
            .try_get::<Option<String>, _>("generation_id")?
            .or_else(|| historical.as_ref().map(|g| g.id.clone()));
        let terminal_reason = historical
            .as_ref()
            .map(|g| g.terminal_reason.clone())
            .unwrap_or(serde_json::json!(
                row.try_get::<Option<String>, _>("terminal_reason")?
            ));
        let ledger_transcript = generation_id
            .as_ref()
            .and_then(|id| transcript_by_generation.get(id))
            .cloned()
            .or_else(|| historical.map(|g| g.transcript))
            .unwrap_or_default();
        let detached_summary = detached_summary_by_message_id.remove(&id);
        let selected_transcript = if !ledger_transcript.is_empty() {
            ledger_transcript
        } else if let Some(entries) = detached_by_message_id.remove(&id) {
            entries
        } else if detached_summary.is_some() {
            Vec::new()
        } else {
            row.try_get::<Option<Value>, _>("structured_payload")?
                .as_ref()
                .map(transcript_from_payload)
                .unwrap_or_default()
        };
        let mut transcript_summary = generation_id
            .as_ref()
            .and_then(|id| transcript_summary_by_generation.get(id))
            .cloned()
            .filter(|summary| !summary.is_null())
            .unwrap_or_else(|| {
                if selected_transcript.is_empty() {
                    detached_summary.unwrap_or(Value::Null)
                } else {
                    transcript_summary(&selected_transcript)
                }
            });
        if transcript_summary.is_null()
            && selected_transcript.is_empty()
            && generation_id
                .as_ref()
                .is_some_and(|id| codex_transcript_candidates.contains(id))
        {
            // This only makes the existing transcript affordance reachable.
            // The subsequent exact-message GET performs full preflight and
            // postflight authorization and may still report incomplete.
            transcript_summary = serde_json::json!({
                "entryCount": 0,
                "startedAt": null,
                "endedAt": null,
                "providerSource": "codex",
            });
        }
        let transcript = if *include_transcript {
            selected_transcript
        } else {
            Vec::new()
        };
        let structured_payload = row
            .try_get::<Option<Value>, _>("structured_payload")?
            .and_then(|payload| match payload {
                Value::Null => None,
                Value::Object(mut object) => {
                    object.remove("__chatTranscript");
                    (!object.is_empty()).then_some(Value::Object(object))
                }
                value => Some(value),
            })
            .unwrap_or(Value::Null);
        let approval_id = row.try_get::<Option<String>, _>("approval_id")?;
        let approval = approval_id
            .as_ref()
            .and_then(|id| approval_by_id.get(id))
            .cloned()
            .unwrap_or(Value::Null);
        let attachments = attachments_by_message_id
            .get(&id)
            .cloned()
            .unwrap_or_default();
        messages.push(serde_json::json!({
            "id": id,
            "orgId": row.try_get::<String, _>("org_id")?,
            "conversationId": row.try_get::<String, _>("conversation_id")?,
            "role": role,
            "kind": row.try_get::<String, _>("kind")?,
            "status": row.try_get::<String, _>("status")?,
            "body": body,
            "structuredPayload": structured_payload,
            "approvalId": approval_id,
            "approval": approval,
            "attachments": attachments,
            "runId": run_id,
            "generationId": generation_id,
            "generationTerminalReason": terminal_reason,
            "replyingAgentId": row.try_get::<Option<String>, _>("replying_agent_id")?,
            "chatTurnId": row.try_get::<Option<String>, _>("chat_turn_id")?,
            "turnVariant": row.try_get::<i32, _>("turn_variant")?,
            "supersededAt": row.try_get::<Option<String>, _>("superseded_at")?,
            "createdAt": row.try_get::<String, _>("created_at")?,
            "updatedAt": row.try_get::<String, _>("updated_at")?,
            "transcriptSummary": transcript_summary,
            "transcript": transcript,
        }));
    }
    tx.commit().await?;
    Ok(serde_json::json!({
        "messages": messages,
        "source": "native_chat_reader",
        "availability": "complete",
        "nextCursor": has_more.then_some(next_cursor).flatten(),
    }))
}
