//! Shared column naming and fixed SQL field projections. Callers keep their
//! field allowlists, choice of number decoder, and timestamp policy.
use crate::{
    StoreError,
    activity_reads::{utc_date_text, utc_stamp},
    legacy_read_json::parse_legacy_read_json,
};
use serde_json::{Map, Value};

pub(crate) fn camel(key: &str) -> String {
    let mut parts = key.split('_');
    let mut result = parts.next().unwrap_or_default().to_owned();
    for part in parts {
        let mut chars = part.chars();
        if let Some(first) = chars.next() {
            result.extend(first.to_uppercase());
        }
        result.extend(chars);
    }
    result
}

pub(crate) fn column(key: &str) -> String {
    let mut result = String::new();
    for c in key.chars() {
        if c.is_ascii_uppercase() {
            result.push('_');
            result.push(c.to_ascii_lowercase());
        } else {
            result.push(c);
        }
    }
    result
}

pub(crate) fn camel_row(fields: Map<String, Value>) -> Value {
    Value::Object(
        fields
            .into_iter()
            .map(|(key, value)| (camel(&key), value))
            .collect(),
    )
}

// Legacy PostgreSQL JSON decoding used JavaScript numbers before Express
// serialized the response. Keep that wire behavior for read-only metadata;
// do not change mutation receipt parsing or persisted PostgreSQL values.
pub(crate) fn read_row(raw: &str) -> Result<Value, StoreError> {
    match parse_legacy_read_json(raw) {
        Ok(Value::Object(fields)) => Ok(camel_row(fields)),
        _ => Err(StoreError::InvalidReceipt),
    }
}

pub(crate) fn now() -> String {
    timestamp(time::OffsetDateTime::now_utc())
}

fn timestamp(t: time::OffsetDateTime) -> String {
    let t = t.to_offset(time::UtcOffset::UTC);
    format!(
        "{}.{:03}Z",
        t.format(
            &time::format_description::parse_borrowed::<2>(
                "[year]-[month]-[day]T[hour]:[minute]:[second]"
            )
            .expect("constant format")
        )
        .expect("timestamp"),
        t.millisecond()
    )
}

/// Normalize timestamps on the database row only. In particular, leave
/// nested runtime configuration and user metadata opaque.
pub(crate) fn command_row(row: Value) -> Option<Map<String, Value>> {
    let Value::Object(fields) = row else {
        return None;
    };
    let mut result = Map::new();
    for (key, mut value) in fields {
        let key = camel(&key);
        if key.ends_with("At")
            && let Some(raw) = value.as_str()
            && let Ok(date) =
                time::OffsetDateTime::parse(raw, &time::format_description::well_known::Rfc3339)
        {
            value = Value::String(timestamp(date));
        }
        result.insert(key, value);
    }
    Some(result)
}

pub(crate) fn array(rows: Vec<String>) -> String {
    format!("[{}]", rows.join(","))
}

pub(crate) const APPROVAL_COLUMNS: &[&str] = &[
    "id",
    "org_id",
    "type",
    "requested_by_agent_id",
    "requested_by_user_id",
    "status",
    "payload",
    "decision_note",
    "decided_by_user_id",
    "decided_at",
    "created_at",
    "updated_at",
];
pub(crate) const LABEL_COLUMNS: &[&str] =
    &["id", "org_id", "name", "color", "created_at", "updated_at"];

/// All identifiers come from fixed read-side allowlists. In these projections
/// the *_at columns are timestamps. A target_date is a calendar date.
pub(crate) fn columns(alias: &str, fields: &[&str]) -> Vec<String> {
    fields
        .iter()
        .map(|field| {
            let key = camel(field);
            let column = format!("{alias}.{field}");
            let value = if field.ends_with("_at") {
                utc_date_text(&utc_stamp(&column))
            } else {
                column
            };
            format!("'{key}',{value}")
        })
        .collect()
}

pub(crate) fn json_object(columns: &[String]) -> String {
    columns
        .chunks(40)
        .map(|chunk| format!("jsonb_build_object({})", chunk.join(",")))
        .collect::<Vec<_>>()
        .join(" || ")
}
