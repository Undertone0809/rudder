//! Iterative redaction and projection for persisted JavaScript JSON.
use super::normalize_legacy_read_json;
use serde::de::Error as _;
use std::{collections::HashMap, fmt::Write as _, ops::Range};

const REDACTED: &str = "***REDACTED***";

type NodeId = usize;
type StringMask<'a> = &'a dyn Fn(&[u16]) -> Vec<u16>;

#[derive(Clone, Debug, Eq, Hash, PartialEq)]
pub struct JsString(Vec<u16>);

impl JsString {
    pub fn eq_str(&self, value: &str) -> bool {
        self.0.iter().copied().eq(value.encode_utf16())
    }

    pub(crate) fn write_request_key(&self, output: &mut String) {
        write_string(output, &self.0, false);
    }

    fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    fn array_index(&self) -> Option<u32> {
        let (first, rest) = self.0.split_first()?;
        if *first == u16::from(b'0') && !rest.is_empty() {
            return None;
        }
        let index = self.0.iter().try_fold(0_u32, |index, unit| {
            let digit = unit
                .checked_sub(u16::from(b'0'))
                .filter(|digit| *digit <= 9)?;
            index.checked_mul(10)?.checked_add(u32::from(digit))
        })?;
        (index != u32::MAX).then_some(index)
    }
}

impl From<&str> for JsString {
    fn from(value: &str) -> Self {
        Self(value.encode_utf16().collect())
    }
}

struct Field {
    name: JsString,
    value: NodeId,
}

enum Kind {
    Object(Vec<Field>),
    Array(Vec<NodeId>),
    String(JsString),
    Scalar,
}

struct Node {
    span: Range<usize>,
    kind: Kind,
}

struct Frame {
    node: NodeId,
    key: Option<JsString>,
}

/// Run and Request serialize the same UTF-16 content with different control
/// escapes and prototype handling. The Run pass rebuilds traversed objects
/// even when the supplied username transformation is a no-op.
enum Redaction<'a> {
    Record {
        sanitize: bool,
    },
    Projection {
        sanitize_payload: bool,
        mask: StringMask<'a>,
    },
}

pub(crate) fn redact_record(raw: &str, sanitize: bool) -> Result<String, serde_json::Error> {
    redact(raw, Redaction::Record { sanitize })
}

/// Redact an event's top-level payload before masking projected string values.
/// Keep the transformation in UTF-16 so lone surrogates survive either pass.
pub fn redact_projection(
    raw: &str,
    sanitize_payload: bool,
    mask: impl Fn(&[u16]) -> Vec<u16>,
) -> Result<String, serde_json::Error> {
    redact(
        raw,
        Redaction::Projection {
            sanitize_payload,
            mask: &mask,
        },
    )
}

fn redact(raw: &str, redaction: Redaction<'_>) -> Result<String, serde_json::Error> {
    let normalized = normalize_legacy_read_json(raw)?;
    let nodes = parse_validated(&normalized)?;
    let mut actions = vec![Action::Keep; nodes.len()];
    let mask = match redaction {
        Redaction::Record {
            sanitize: sanitize_root,
        } => {
            if sanitize_root && matches!(nodes[0].kind, Kind::Object(_)) {
                sanitize(&nodes, &mut actions, 0, false);
            }
            None
        }
        Redaction::Projection {
            sanitize_payload,
            mask,
        } => {
            if sanitize_payload && let Some(id) = field_value(&nodes, 0, "payload") {
                let value = &nodes[id];
                match &value.kind {
                    Kind::String(text) if text.is_empty() => actions[id] = Action::Null,
                    // Numeric normalization has already turned underflow and negative zero into 0.
                    Kind::Scalar
                        if matches!(&normalized[value.span.clone()], "null" | "false" | "0") =>
                    {
                        actions[id] = Action::Null;
                    }
                    Kind::Object(_) => sanitize(&nodes, &mut actions, id, true),
                    _ => (),
                }
            }
            Some(mask)
        }
    };
    Ok(render(&normalized, &nodes, &actions, mask, false))
}

/// postgres-js decodes JSONB, then Drizzle attempts JSON.parse once more when
/// the column itself is a string.
pub fn decode_jsonb_string(raw: &str) -> Option<String> {
    let decoded = serde_json::from_str::<String>(raw).ok()?;
    serde_json::from_str::<serde::de::IgnoredAny>(&decoded).ok()?;
    Some(decoded)
}

/// Inspect shallow fields while retaining raw, arbitrarily deep child values.
/// Numeric tokens are deliberately untouched here; read-response callers
/// normalize them at their final boundary.
pub fn object_fields(raw: &str) -> Result<Vec<(JsString, &str)>, serde_json::Error> {
    object_fields_with_error(raw, "expected a JSON object")
}

pub(crate) fn object_fields_with_error<'a>(
    raw: &'a str,
    error: &str,
) -> Result<Vec<(JsString, &'a str)>, serde_json::Error> {
    serde_json::from_str::<serde::de::IgnoredAny>(raw)?;
    let mut nodes = parse_validated(raw)?;
    let Kind::Object(fields) = std::mem::replace(&mut nodes[0].kind, Kind::Scalar) else {
        return Err(serde_json::Error::custom(error));
    };
    Ok(fields
        .into_iter()
        .map(|field| (field.name, &raw[nodes[field.value].span.clone()]))
        .collect())
}

/// Inspect array members without decoding nested object values.
pub fn array_values(raw: &str) -> Result<Vec<&str>, serde_json::Error> {
    serde_json::from_str::<serde::de::IgnoredAny>(raw)?;
    let nodes = parse_validated(raw)?;
    let Kind::Array(values) = &nodes[0].kind else {
        return Err(serde_json::Error::custom("expected a JSON array"));
    };
    Ok(values
        .iter()
        .map(|id| &raw[nodes[*id].span.clone()])
        .collect())
}

/// Text parameters bound by the Node PostgreSQL driver use a lossy UTF-8
/// conversion of JavaScript strings, replacing each unpaired UTF-16 surrogate.
pub fn decode_postgres_text(raw: &serde_json::value::RawValue) -> Option<String> {
    let units = decode_string_token(raw.get().trim()).ok()?;
    Some(String::from_utf16_lossy(&units.0))
}

/// Decode only a JSON string token into JavaScript UTF-16 code units. The
/// enclosing document is already validated by IgnoredAny. Keeping each \u
/// escape as its original unit preserves both pairs and lone surrogates.
fn decode_string_token(token: &str) -> Result<JsString, serde_json::Error> {
    let fail = || serde_json::Error::custom("invalid JSON string token");
    if token.len() < 2 || !token.starts_with('"') || !token.ends_with('"') {
        return Err(fail());
    }
    let mut units = Vec::new();
    let mut chars = token[1..token.len() - 1].chars();
    while let Some(character) = chars.next() {
        if character == '\\' {
            let escaped = chars.next().ok_or_else(fail)?;
            let unit = match escaped {
                '"' => 0x22,
                '\\' => 0x5c,
                '/' => 0x2f,
                'b' => 8,
                'f' => 12,
                'n' => 10,
                'r' => 13,
                't' => 9,
                'u' => {
                    let mut unit = 0;
                    for _ in 0..4 {
                        unit = unit * 16
                            + chars
                                .next()
                                .and_then(|value| value.to_digit(16))
                                .ok_or_else(fail)? as u16;
                    }
                    unit
                }
                _ => return Err(fail()),
            };
            units.push(unit);
        } else {
            if character == '"' || character <= '\u{001f}' {
                return Err(fail());
            }
            units.extend_from_slice(character.encode_utf16(&mut [0; 2]));
        }
    }
    Ok(JsString(units))
}

// Input is validated iteratively by IgnoredAny, including the normalizer's
// validation. String tokens preserve JS code units; containers remain iterative.
fn parse_validated(raw: &str) -> Result<Vec<Node>, serde_json::Error> {
    let bytes = raw.as_bytes();
    let mut nodes = Vec::<Node>::new();
    let mut stack = Vec::<Frame>::new();
    let mut index = 0;
    while index < bytes.len() {
        let start = index;
        let kind = match bytes[index] {
            b' ' | b'\r' | b'\n' | b'\t' | b',' | b':' => {
                index += 1;
                continue;
            }
            b'}' | b']' => {
                let frame = stack.pop().expect("validated closing container");
                index += 1;
                nodes[frame.node].span.end = index;
                continue;
            }
            b'{' => {
                index += 1;
                Kind::Object(Vec::new())
            }
            b'[' => {
                index += 1;
                Kind::Array(Vec::new())
            }
            b'"' => {
                index += 1;
                while bytes[index] != b'"' {
                    index += if bytes[index] == b'\\' { 2 } else { 1 };
                }
                index += 1;
                let text = decode_string_token(&raw[start..index])?;
                let mut next = index;
                while next < bytes.len() && bytes[next].is_ascii_whitespace() {
                    next += 1;
                }
                if bytes.get(next) == Some(&b':') {
                    stack.last_mut().expect("validated object key").key = Some(text);
                    continue;
                }
                Kind::String(text)
            }
            _ => {
                while index < bytes.len()
                    && !matches!(
                        bytes[index],
                        b',' | b'}' | b']' | b' ' | b'\r' | b'\n' | b'\t'
                    )
                {
                    index += 1;
                }
                Kind::Scalar
            }
        };
        let id = nodes.len();
        let container = matches!(kind, Kind::Object(_) | Kind::Array(_));
        nodes.push(Node {
            span: start..index,
            kind,
        });
        if let Some(frame) = stack.last_mut() {
            match &mut nodes[frame.node].kind {
                Kind::Object(fields) => {
                    let name = frame.key.take().expect("validated object field");
                    fields.push(Field { name, value: id });
                }
                Kind::Array(values) => values.push(id),
                _ => unreachable!("only containers have frames"),
            }
        }
        if container {
            stack.push(Frame {
                node: id,
                key: None,
            });
        }
    }
    // JSON.parse creates one own property per decoded key: the last value
    // wins while the property's first insertion position remains unchanged.
    // Resolve this before binding, sanitizer and prototype/opaque decisions;
    // discarded duplicate values must never influence those decisions.
    for node in &mut nodes {
        if let Kind::Object(fields) = &mut node.kind {
            let mut positions = HashMap::<JsString, usize>::new();
            let mut effective: Vec<Field> = Vec::with_capacity(fields.len());
            for field in std::mem::take(fields) {
                if let Some(&index) = positions.get(&field.name) {
                    effective[index].value = field.value;
                } else {
                    positions.insert(field.name.clone(), effective.len());
                    effective.push(field);
                }
            }
            *fields = effective;
        }
    }
    Ok(nodes)
}

#[derive(Clone, Copy)]
enum Action {
    Keep,
    Null,
    Rebuilt,
    RebuiltOpaque,
    Redacted,
    RedactedPlain,
    Plain(NodeId),
}

fn field_value(nodes: &[Node], id: NodeId, key: &str) -> Option<NodeId> {
    let Kind::Object(fields) = &nodes[id].kind else {
        return None;
    };
    fields
        .iter()
        .rev()
        .find(|field| field.name.eq_str(key))
        .map(|field| field.value)
}

fn string_is(nodes: &[Node], id: NodeId, key: &str, expected: &str) -> bool {
    field_value(nodes, id, key).is_some_and(
        |value| matches!(&nodes[value].kind, Kind::String(text) if text.eq_str(expected)),
    )
}

fn secret_ref(nodes: &[Node], id: NodeId) -> bool {
    string_is(nodes, id, "type", "secret_ref")
        && field_value(nodes, id, "secretId")
            .is_some_and(|value| matches!(nodes[value].kind, Kind::String(_)))
}

fn plain_value(nodes: &[Node], id: NodeId) -> Option<NodeId> {
    string_is(nodes, id, "type", "plain")
        .then(|| field_value(nodes, id, "value"))
        .flatten()
}

fn secret_key(key: &JsString) -> bool {
    let key: Vec<u16> = key
        .0
        .iter()
        .map(|&unit| {
            if (65..=90).contains(&unit) {
                unit + 32
            } else {
                unit
            }
        })
        .collect();
    [
        "apikey",
        "api-key",
        "api_key",
        "accesstoken",
        "access-token",
        "access_token",
        "auth",
        "bearer",
        "secret",
        "passwd",
        "password",
        "credential",
        "jwt",
        "privatekey",
        "private-key",
        "private_key",
        "cookie",
        "connectionstring",
    ]
    .iter()
    .any(|pattern| {
        key.windows(pattern.len())
            .any(|part| part.iter().copied().eq(pattern.bytes().map(u16::from)))
    })
}

fn jwt(value: &JsString) -> bool {
    let mut count = 0;
    for segment in value.0.split(|&unit| unit == u16::from(b'.')) {
        if segment.is_empty()
            || !segment
                .iter()
                .all(|unit| matches!(unit, 48..=57 | 65..=90 | 97..=122 | 95 | 45))
        {
            return false;
        }
        count += 1;
    }
    matches!(count, 3 | 4)
}

fn sanitize(nodes: &[Node], actions: &mut [Action], root: NodeId, mask_user: bool) {
    // The payload root goes directly through sanitizeRecord, even if its own
    // fields resemble a binding. Nested bindings instead use sanitizeValue.
    let mut pending = vec![(root, true)];
    while let Some((id, record_root)) = pending.pop() {
        match &nodes[id].kind {
            Kind::Object(fields) => {
                if !record_root {
                    if secret_ref(nodes, id) {
                        continue;
                    }
                    if let Some(value) = plain_value(nodes, id) {
                        actions[id] = Action::Plain(value);
                        pending.push((value, false));
                        continue;
                    }
                }
                // sanitizeRecord assigns to an ordinary object. A legacy
                // __proto__ object/array changes its prototype, so the later
                // current-user pass treats that rebuilt record as opaque.
                actions[id] = if mask_user
                    && fields.iter().any(|field| {
                        field.name.eq_str("__proto__")
                            && matches!(nodes[field.value].kind, Kind::Object(_) | Kind::Array(_))
                    }) {
                    Action::RebuiltOpaque
                } else {
                    Action::Rebuilt
                };
                for field in fields {
                    let value = field.value;
                    if secret_key(&field.name) {
                        if secret_ref(nodes, value) {
                            continue;
                        }
                        actions[value] = if plain_value(nodes, value).is_some() {
                            Action::RedactedPlain
                        } else {
                            Action::Redacted
                        };
                    } else if matches!(&nodes[value].kind, Kind::String(text) if jwt(text)) {
                        actions[value] = Action::Redacted;
                    } else {
                        pending.push((value, false));
                    }
                }
            }
            Kind::Array(values) => pending.extend(values.iter().map(|&value| (value, false))),
            _ => (),
        }
    }
}

fn write_string(output: &mut String, units: &[u16], short_escapes: bool) {
    output.push('"');
    for character in char::decode_utf16(units.iter().copied()) {
        match character {
            Ok('"') => output.push_str("\\\""),
            Ok('\\') => output.push_str("\\\\"),
            Ok('\n') if short_escapes => output.push_str("\\n"),
            Ok('\r') if short_escapes => output.push_str("\\r"),
            Ok('\t') if short_escapes => output.push_str("\\t"),
            Ok('\u{0008}') if short_escapes => output.push_str("\\b"),
            Ok('\u{000c}') if short_escapes => output.push_str("\\f"),
            Ok(character) if character <= '\u{001f}' => {
                write!(output, "\\u{:04x}", character as u32).expect("write to String");
            }
            Ok(character) => output.push(character),
            Err(error) => {
                write!(output, "\\u{:04x}", error.unpaired_surrogate()).expect("write to String");
            }
        }
    }
    output.push('"');
}

enum Emit<'a> {
    Node(NodeId, bool),
    Literal(&'static str),
    Key(&'a JsString),
}

/// Match JSON.stringify when clipping an already-redacted payload for display.
/// Integer keys precede other properties at every depth, including nested objects.
pub fn stringify_event_preview(raw: &str) -> Result<String, serde_json::Error> {
    let normalized = super::stringify_legacy_read_json(raw)?;
    let nodes = parse_validated(&normalized)?;
    let actions = vec![Action::Keep; nodes.len()];
    Ok(render(&normalized, &nodes, &actions, None, true))
}

pub fn write_quoted_utf16(output: &mut String, units: impl IntoIterator<Item = u16>) {
    write_string(output, &units.into_iter().collect::<Vec<_>>(), true);
}

fn render(
    raw: &str,
    nodes: &[Node],
    actions: &[Action],
    mask: Option<StringMask<'_>>,
    preview: bool,
) -> String {
    let mut output = String::with_capacity(raw.len());
    let short_escapes = preview || mask.is_some();
    let mut pending = vec![Emit::Node(0, mask.is_none())];
    while let Some(task) = pending.pop() {
        let (id, inherited_opaque) = match task {
            Emit::Literal(text) => {
                output.push_str(text);
                continue;
            }
            Emit::Key(key) => {
                write_string(&mut output, &key.0, short_escapes);
                continue;
            }
            Emit::Node(id, inherited) => (id, inherited),
        };
        let action = actions[id];
        let skip_mask = inherited_opaque || matches!(action, Action::RebuiltOpaque);
        let mask = mask.filter(|_| !skip_mask);
        let write_value = |output: &mut String, units: &[u16]| {
            if let Some(mask) = mask {
                write_string(output, &mask(units), short_escapes);
            } else {
                write_string(output, units, short_escapes);
            }
        };
        let write_literal = |output: &mut String, text: &str| {
            if mask.is_some() {
                write_value(output, &text.encode_utf16().collect::<Vec<_>>());
            } else {
                output.push('"');
                output.push_str(text);
                output.push('"');
            }
        };
        match action {
            Action::Null => output.push_str("null"),
            Action::Redacted => write_literal(&mut output, REDACTED),
            Action::RedactedPlain | Action::Plain(_) => {
                output.push_str("{\"type\":");
                write_literal(&mut output, "plain");
                output.push_str(",\"value\":");
                if let Action::Plain(value) = action {
                    pending.push(Emit::Literal("}"));
                    pending.push(Emit::Node(value, skip_mask));
                } else {
                    write_literal(&mut output, REDACTED);
                    output.push('}');
                }
            }
            Action::Keep | Action::Rebuilt | Action::RebuiltOpaque => match &nodes[id].kind {
                Kind::String(text) => write_value(&mut output, &text.0),
                Kind::Scalar => output.push_str(&raw[nodes[id].span.clone()]),
                Kind::Object(fields) => {
                    output.push('{');
                    pending.push(Emit::Literal("}"));
                    // An assignment to the legacy __proto__ setter never creates an own key.
                    let rebuilt = matches!(action, Action::Rebuilt | Action::RebuiltOpaque);
                    let mut fields: Vec<_> = fields
                        .iter()
                        .filter(|field| !field.name.eq_str("__proto__") || (skip_mask && !rebuilt))
                        .collect();
                    if preview {
                        fields.sort_by_key(|field| field.name.array_index().unwrap_or(u32::MAX));
                    }
                    for (index, field) in fields.iter().enumerate().rev() {
                        pending.push(Emit::Node(field.value, skip_mask));
                        pending.push(Emit::Literal(":"));
                        pending.push(Emit::Key(&field.name));
                        if index > 0 {
                            pending.push(Emit::Literal(","));
                        }
                    }
                }
                Kind::Array(values) => {
                    output.push('[');
                    pending.push(Emit::Literal("]"));
                    for (index, &value) in values.iter().enumerate().rev() {
                        pending.push(Emit::Node(value, skip_mask));
                        if index > 0 {
                            pending.push(Emit::Literal(","));
                        }
                    }
                }
            },
        }
    }
    output
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn string_tokens_preserve_utf16_units_and_reject_invalid_escapes() {
        for raw in [
            r#""plain UTF8 中文 ☃ 😀""#,
            r#""escaped \" \\ \/ \b \f \n \r \t""#,
            r#""\ud83d\ude00""#,
        ] {
            let expected = serde_json::from_str::<String>(raw).unwrap();
            assert_eq!(
                decode_string_token(raw).unwrap().0,
                expected.encode_utf16().collect::<Vec<_>>()
            );
        }
        assert_eq!(
            decode_string_token(r#""\ud800a\uDC00""#).unwrap().0,
            vec![0xd800, 97, 0xdc00]
        );
        assert_eq!(
            decode_string_token(r#""😀""#).unwrap(),
            decode_string_token(r#""\uD83D\uDE00""#).unwrap()
        );
        for raw in [r#""\x""#, r#""\uZZZZ""#, r#""\u123""#, "not a token"] {
            assert!(decode_string_token(raw).is_err(), "{raw}");
        }
        assert!(secret_key(
            &decode_string_token(r#""pass\u0077ord\ud800""#).unwrap()
        ));
        assert!(jwt(
            &decode_string_token(r#""\u0061.\u0062.\u0063""#).unwrap()
        ));
        assert!(!jwt(&decode_string_token(r#""a.b.c\ud800""#).unwrap()));
    }
}
