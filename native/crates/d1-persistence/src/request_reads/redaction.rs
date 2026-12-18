//! Request payload compatibility at the public JSON boundary.
use crate::legacy_read_json::{
    arena::{decode_jsonb_string, object_fields_with_error, redact_record},
    normalize_legacy_read_json,
};
use serde::de::Error as _;

pub use crate::legacy_read_json::arena::decode_postgres_text;

fn encode(raw: &str, sanitize_payload: bool) -> Result<String, serde_json::Error> {
    // Decide JS truthiness before JSON.stringify changes Infinity to null.
    let decoded = decode_jsonb_string(raw);
    let raw = decoded.as_deref().unwrap_or(raw);
    let trimmed = raw.trim();
    if sanitize_payload
        && (matches!(trimmed, "null" | "false" | "\"\"")
            || trimmed.parse::<f64>().is_ok_and(|n| n == 0.0))
    {
        return Ok("{}".into());
    }
    redact_record(raw, sanitize_payload)
}

/// Redact a public write's already validated record using the same rules as
/// the legacy Node sanitizeRecord. Incoming JSON has no database column decode.
pub(crate) fn sanitize_record(raw: &str) -> Result<String, serde_json::Error> {
    if !raw.trim_start().starts_with('{') {
        return Err(serde_json::Error::custom("expected an object"));
    }
    redact_record(raw, true)
}

/// The row projection is shallow; opaque column values remain raw until their
/// own Drizzle/redaction boundary. No result is parsed again by Node.
pub(crate) fn row(raw: &str, approval: bool) -> Result<String, serde_json::Error> {
    let fields = object_fields_with_error(raw, "request row must be an object")?;
    let mut output = String::from("{");
    let mut has_payload = false;
    for (index, (name, value)) in fields.into_iter().enumerate() {
        if index > 0 {
            output.push(',');
        }
        name.write_request_key(&mut output);
        output.push(':');
        let payload = name.eq_str("payload");
        has_payload |= payload;
        if payload || name.eq_str("metadata") {
            output.push_str(&encode(value, approval && payload)?);
        } else {
            output.push_str(&normalize_legacy_read_json(value)?);
        }
    }
    if approval && !has_payload {
        output.push_str(",\"payload\":{}");
    }
    output.push('}');
    Ok(output)
}

#[cfg(test)]
mod tests {
    use super::row;

    #[test]
    fn preserves_request_projection_bytes_and_sanitizes_only_approval_payloads() {
        let payload = r#"{"__proto__":{},"n":0,"note":"a\n\ud800","n":9007199254740993,"binding":{"type":"secret_ref","secretId":"keep","__proto__":{}},"password":"hidden"}"#;
        let input = format!(
            r#"{{"key\n":9007199254740993,"payload":{},"metadata":"\"0\""}}"#,
            serde_json::to_string(payload).unwrap()
        );
        assert_eq!(
            row(&input, true).unwrap(),
            r#"{"key\u000a":9007199254740992,"payload":{"n":9007199254740992,"note":"a\u000a\ud800","binding":{"type":"secret_ref","secretId":"keep","__proto__":{}},"password":"***REDACTED***"},"metadata":"0"}"#
        );
        assert_eq!(
            row(&input, false).unwrap(),
            r#"{"key\u000a":9007199254740992,"payload":{"__proto__":{},"n":9007199254740992,"note":"a\u000a\ud800","binding":{"type":"secret_ref","secretId":"keep","__proto__":{}},"password":"hidden"},"metadata":"0"}"#
        );
        assert_eq!(
            row(r#"{"payload":"1e-400"}"#, true).unwrap(),
            r#"{"payload":{}}"#
        );
        assert_eq!(
            row(r#"{"payload":"1e400"}"#, true).unwrap(),
            r#"{"payload":null}"#
        );
    }
}
