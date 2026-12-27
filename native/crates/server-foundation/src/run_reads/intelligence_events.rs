use super::{
    json_error, list_json, projection, redact_event, redaction, response, visible_run_exists,
};
use actix_web::{HttpResponse, http::StatusCode};
use base64::{
    Engine,
    engine::general_purpose::{STANDARD, STANDARD_NO_PAD, URL_SAFE, URL_SAFE_NO_PAD},
};
use rudder_d1_persistence::legacy_read_json::arena::{stringify_event_preview, write_quoted_utf16};
use rudder_d1_persistence::legacy_read_json::stringify_legacy_read_json;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::{PgPool, Row};

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct PageRequest {
    cursor: Option<String>,
    after_seq: f64,
    limit: u16,
    include_payload: bool,
    max_payload_chars: u16,
}

#[derive(Clone, Copy, Debug, Serialize)]
struct Cursor {
    seq: i64,
    id: i64,
}

pub(super) async fn read(
    pool: &PgPool,
    org: &str,
    run_id: &str,
    owner: Option<&str>,
    page: PageRequest,
    mut redaction: redaction::Redaction,
) -> Result<HttpResponse, sqlx::Error> {
    if !visible_run_exists(pool, org, run_id, owner).await? {
        return Ok(json_error(StatusCode::NOT_FOUND, "Agent run not found"));
    }
    let after_seq = page.after_seq.max(0.0).floor();
    let cursor = match page.cursor.as_deref() {
        Some(raw) => match decode_cursor(raw) {
            Some(cursor) => Some(cursor),
            None => {
                return Ok(json_error(
                    StatusCode::BAD_REQUEST,
                    "Invalid run event cursor.",
                ));
            }
        },
        None => None,
    };
    let lower_bound = cursor.or_else(|| {
        (after_seq > 0.0).then_some(Cursor {
            seq: after_seq as i64,
            id: i64::MAX,
        })
    });
    let limit = usize::from(page.limit.clamp(1, 200));
    let max_payload_chars = usize::from(page.max_payload_chars.clamp(100, 4_000));
    let statement = format!(
        "SELECT e.seq, e.id, ({})::text AS body
         FROM heartbeat_run_events e
         INNER JOIN heartbeat_runs r ON r.id=e.run_id AND r.org_id=e.org_id
         WHERE r.org_id=$1::uuid AND r.id=$2::uuid
           AND e.event_type <> 'issue.execution_released'
           AND ($3::bigint IS NULL OR (e.seq, e.id) > ($3::bigint, $4::bigint))
         ORDER BY e.seq, e.id
         LIMIT $5",
        projection::event_projection()
    );
    let statement = crate::run_visibility::scoped_query(&statement, 6);
    let rows = sqlx::query(&statement)
        .bind(org)
        .bind(run_id)
        .bind(lower_bound.map(|cursor| cursor.seq))
        .bind(lower_bound.map(|cursor| cursor.id))
        .bind((limit + 1) as i64)
        .bind(owner)
        .fetch_all(pool)
        .await?;
    let has_more = rows.len() > limit;
    let next = if has_more {
        let row = &rows[limit - 1];
        Some(Cursor {
            seq: i64::from(row.try_get::<i32, _>("seq")?),
            id: row.try_get("id")?,
        })
    } else {
        None
    };
    redaction.enabled = super::log_redaction_enabled(pool).await?;
    let items = rows
        .iter()
        .take(limit)
        .map(|row| {
            let raw = redact_event(row.try_get("body")?, &redaction)?;
            event_item(raw, page.include_payload, max_payload_chars).map_err(super::encode_error)
        })
        .collect::<Result<Vec<_>, _>>()?;
    let metadata = json!({
        "cursor":page.cursor,
        "afterSeq":cursor.is_none().then_some(after_seq),
        "limit":limit,
        "hasMore":has_more,
        "nextCursor":next.map(encode_cursor),
        "nextAfterSeq":next.map(|next| next.seq),
    });
    let metadata =
        stringify_legacy_read_json(&metadata.to_string()).map_err(super::encode_error)?;
    Ok(response(format!(
        r#"{{"items":{},"page":{metadata}}}"#,
        list_json(items)
    )))
}

fn decode_cursor(raw: &str) -> Option<Cursor> {
    let raw = raw.trim();
    let data = [&URL_SAFE_NO_PAD, &URL_SAFE, &STANDARD_NO_PAD, &STANDARD]
        .into_iter()
        .find_map(|encoding| encoding.decode(raw).ok())?;
    let value: Value = serde_json::from_slice(&data).ok()?;
    let index = |key| {
        let number = value.get(key)?.as_f64()?;
        ((0.0..=9_007_199_254_740_991.0).contains(&number) && number.fract() == 0.0)
            .then_some(number as i64)
    };
    Some(Cursor {
        seq: index("seq")?,
        id: index("id")?,
    })
}

fn encode_cursor(cursor: Cursor) -> String {
    URL_SAFE_NO_PAD.encode(serde_json::to_string(&cursor).expect("cursor contains integers"))
}

fn event_item(
    mut raw: String,
    include_payload: bool,
    limit: usize,
) -> Result<String, serde_json::Error> {
    let fields = redaction::object_fields(&raw)?;
    let (_, payload) = fields
        .iter()
        .find(|(key, _)| key.eq_str("payload"))
        .expect("event projection always includes payload");
    let mut preview = String::from(r#"{"payloadPreview":"#);
    if *payload == "null" {
        preview.push_str("null}");
    } else {
        let text = stringify_event_preview(payload)?;
        let original_length = text.encode_utf16().count();
        let clipped = original_length > limit;
        preview.push_str(r#"{"text":"#);
        if clipped {
            let units = text
                .encode_utf16()
                .take(limit - 1)
                .chain("…".encode_utf16());
            write_quoted_utf16(&mut preview, units);
        } else {
            preview.push_str(&serde_json::to_string(&text)?);
        }
        use std::fmt::Write as _;
        write!(
            preview,
            r#","clipped":{clipped},"originalLength":{original_length}}}}}"#
        )
        .expect("write to String");
    }
    if !include_payload {
        let start = payload.as_ptr() as usize - raw.as_ptr() as usize;
        raw.replace_range(start..start + payload.len(), "null");
    }
    projection::append_raw_fields(&mut raw, &preview);
    Ok(raw)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn event_cursors_keep_node_wire_format() {
        assert_eq!(
            encode_cursor(Cursor { seq: 3, id: 123 }),
            "eyJzZXEiOjMsImlkIjoxMjN9"
        );
        let rounded_safe_number = URL_SAFE_NO_PAD.encode(r#"{"seq":3.0,"id":123}"#);
        let cursor = decode_cursor(&rounded_safe_number).unwrap();
        assert_eq!((cursor.seq, cursor.id), (3, 123));
        for raw in [
            r#"{"seq":2,"id":9007199254740992}"#,
            r#"{"seq":-1,"id":2}"#,
            r#"{"seq":1}"#,
            r#"{"seq":"1","id":2}"#,
        ] {
            assert!(
                decode_cursor(&URL_SAFE_NO_PAD.encode(raw)).is_none(),
                "{raw}"
            );
        }
    }

    #[test]
    fn clipped_preview_preserves_a_split_utf16_pair() {
        let output = event_item(r#"{"payload":"a😀b"}"#.into(), false, 4).unwrap();
        assert_eq!(
            output,
            r#"{"payload":null,"payloadPreview":{"text":"\"a\ud83d…","clipped":true,"originalLength":6}}"#
        );
    }

    #[test]
    fn preview_enumerates_array_indices_recursively() {
        let payload = r#"{"a":[{"z":1,"23":2,"2":3,"01":4,"4294967295":5}],"1234567890":"first"}"#;
        let serialized = stringify_event_preview(payload).unwrap();
        assert_eq!(
            serialized,
            r#"{"1234567890":"first","a":[{"2":3,"23":2,"z":1,"01":4,"4294967295":5}]}"#
        );
    }
}
