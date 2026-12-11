//! Legacy run-read redaction without recursively decoding or dropping deep JSON.
use rudder_d1_persistence::legacy_read_json::arena::{decode_jsonb_string, redact_projection};
use serde::Deserialize;

pub use rudder_d1_persistence::legacy_read_json::arena::{JsString, array_values, object_fields};

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Redaction {
    #[serde(skip)]
    pub enabled: bool,
    pub user_names: Vec<String>,
    pub home_dirs: Vec<String>,
    pub replacement: String,
}

/// `raw` is a complete public projection, not a database row. Event sanitizing
/// applies only to its top-level `payload` object, before masking every string
/// value. Arena indices and an explicit work stack preserve arbitrarily deep
/// PostgreSQL JSON without recursive serde_json::Value decoding or destruction.
pub fn redact_json(
    raw: &str,
    opts: &Redaction,
    event_payload: bool,
) -> Result<String, serde_json::Error> {
    let masker = Masker::new(opts);
    redact_projection(raw, event_payload, |units| masker.mask_units(units))
}

/// postgres-js already decodes JSONB, then Drizzle's PgJsonb adapter attempts
/// JSON.parse once more when the column itself is a string. Keep that column
/// boundary separate from redactEventPayload's ordinary string truthiness.
/// Only the top-level payload column is decoded, never nested value strings.
pub(super) fn decode_event_payload_column(raw: &str) -> Result<String, serde_json::Error> {
    let fields = object_fields(raw)?;
    let Some((_, value)) = fields.iter().find(|(key, _)| key.eq_str("payload")) else {
        return Ok(raw.to_owned());
    };
    if let Some(decoded) = decode_jsonb_string(value) {
        let start = value.as_ptr() as usize - raw.as_ptr() as usize;
        let mut result = String::with_capacity(raw.len() + decoded.len());
        result.push_str(&raw[..start]);
        result.push_str(&decoded);
        result.push_str(&raw[start + value.len()..]);
        Ok(result)
    } else {
        Ok(raw.to_owned())
    }
}

struct Replacement {
    needle: Vec<u16>,
    value: Vec<u16>,
    boundary: bool,
}

struct Masker {
    replacements: Vec<Replacement>,
}

pub(super) fn js_trim(value: &str) -> &str {
    value.trim_matches(|c: char| {
        matches!(c, '\u{0009}'..='\u{000d}' | '\u{0020}' | '\u{00a0}' | '\u{1680}'
            | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}'
            | '\u{205f}' | '\u{3000}' | '\u{feff}')
    })
}

fn mask_name(value: &str, fallback: &str) -> Vec<u16> {
    let value = js_trim(value);
    let Some(first) = value.encode_utf16().next() else {
        return fallback.encode_utf16().collect();
    };
    let mut result = vec![first];
    result.extend(std::iter::repeat_n(
        b'*' as u16,
        value.chars().count().saturating_sub(1).max(1),
    ));
    result
}

fn candidates(values: &[String]) -> Vec<&str> {
    let mut result = Vec::new();
    for value in values {
        let value = js_trim(value);
        if !value.is_empty() && !result.contains(&value) {
            result.push(value);
        }
    }
    // JS stable sort compares UTF-16 length, not UTF-8 bytes or scalar count.
    result.sort_by_key(|value| std::cmp::Reverse(value.encode_utf16().count()));
    result
}

fn username_boundary(unit: u16) -> bool {
    matches!(unit, 48..=57 | 65..=90 | 97..=122 | 46 | 95 | 45)
}

impl Masker {
    fn new(opts: &Redaction) -> Self {
        let mut replacements = Vec::new();
        if opts.enabled {
            let replacement = js_trim(&opts.replacement);
            let replacement = if replacement.is_empty() {
                "*"
            } else {
                replacement
            };
            for home in candidates(&opts.home_dirs) {
                let normalized = home.trim_end_matches(['/', '\\']);
                let (prefix, last) = normalized
                    .rfind(['/', '\\'])
                    .map(|index| (&normalized[..=index], &normalized[index + 1..]))
                    .unwrap_or(("", normalized));
                let mut value: Vec<u16> = prefix.encode_utf16().collect();
                value.extend(mask_name(last, replacement));
                replacements.push(Replacement {
                    needle: home.encode_utf16().collect(),
                    value,
                    boundary: false,
                });
            }
            for name in candidates(&opts.user_names) {
                replacements.push(Replacement {
                    needle: name.encode_utf16().collect(),
                    value: mask_name(name, replacement),
                    boundary: true,
                });
            }
        }
        Self { replacements }
    }

    fn mask_units(&self, value: &[u16]) -> Vec<u16> {
        let mut units = value.to_vec();
        for replacement in &self.replacements {
            let mut replaced = Vec::with_capacity(units.len());
            let mut index = 0;
            while index < units.len() {
                let end = index + replacement.needle.len();
                let matches = units.get(index..end) == Some(replacement.needle.as_slice())
                    && (!replacement.boundary
                        || ((index == 0 || !username_boundary(units[index - 1]))
                            && (end == units.len() || !username_boundary(units[end]))));
                if matches {
                    replaced.extend_from_slice(&replacement.value);
                    index = end;
                } else {
                    replaced.push(units[index]);
                    index += 1;
                }
            }
            units = replaced;
        }
        units
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    const REDACTED: &str = "***REDACTED***";

    fn options(enabled: bool) -> Redaction {
        Redaction {
            enabled,
            user_names: vec!["alice".into()],
            home_dirs: vec![
                "/Users/alice".into(),
                "/home/alice".into(),
                "C:\\Users\\alice".into(),
            ],
            replacement: "*".into(),
        }
    }

    fn redact(value: Value, event: bool) -> Value {
        serde_json::from_str(&redact_json(&value.to_string(), &options(true), event).unwrap())
            .unwrap()
    }

    #[test]
    fn preserves_legacy_own_property_shape_without_materializing_prototypes() {
        for enabled in [false, true] {
            let value:Value=serde_json::from_str(&redact_json(r#"{"__proto__":{"private":"lost"},"nested":{"__proto__":1,"constructor":"alice"},"$serde_json::private::Number":"123"}"#,&options(enabled),false).unwrap()).unwrap();
            assert!(value.get("__proto__").is_none());
            assert!(value["nested"].get("__proto__").is_none());
            assert_eq!(
                value["nested"]["constructor"],
                if enabled { "a****" } else { "alice" }
            );
            assert_eq!(value["$serde_json::private::Number"], "123");
        }
    }

    #[test]
    fn event_records_keep_legacy_prototype_and_current_user_pass_order() {
        let raw = r#"{"payload":{"__proto__":{},"safe":"alice","password":"hidden","binding":{"type":"secret_ref","secretId":"alice","__proto__":{}}}}"#;
        let value: Value =
            serde_json::from_str(&redact_json(raw, &options(true), true).unwrap()).unwrap();
        assert!(value["payload"].get("__proto__").is_none());
        assert_eq!(value["payload"]["safe"], "alice");
        assert_eq!(value["payload"]["password"], REDACTED);
        assert_eq!(value["payload"]["binding"]["secretId"], "alice");
        assert_eq!(value["payload"]["binding"]["__proto__"], json!({}));
    }

    #[test]
    fn event_payload_root_truthiness_follows_js_after_numeric_normalization() {
        for enabled in [false, true] {
            for (raw, expected) in [
                ("null", "null"),
                ("false", "null"),
                ("0", "null"),
                ("-0", "null"),
                ("1e-400", "null"),
                ("-1e-400", "null"),
                (r#""""#, "null"),
                ("true", "true"),
                ("1", "1"),
                ("-1", "-1"),
                ("5e-324", "5e-324"),
                ("1e400", "null"),
                ("-1e400", "null"),
                (r#""0""#, r#""0""#),
                (
                    r#""alice""#,
                    if enabled { r#""a****""# } else { r#""alice""# },
                ),
                ("[]", "[]"),
                ("{}", "{}"),
                (r#"[false,0,""]"#, r#"[false,0,""]"#),
                (
                    r#"{"zero":0,"false":false,"empty":""}"#,
                    r#"{"zero":0,"false":false,"empty":""}"#,
                ),
            ] {
                let input = format!("{{\"payload\":{raw},\"sibling\":false}}");
                let actual: Value =
                    serde_json::from_str(&redact_json(&input, &options(enabled), true).unwrap())
                        .unwrap();
                assert_eq!(
                    actual["payload"],
                    serde_json::from_str::<Value>(expected).unwrap(),
                    "enabled={enabled}, payload={raw}"
                );
                assert_eq!(actual["sibling"], false);
            }
        }
    }

    #[test]
    fn event_jsonb_column_strings_are_decoded_once_before_redaction() {
        for enabled in [false, true] {
            for (input, expected) in [
                (r#"{"payload":"0"}"#, "null"),
                (r#"{"payload":"false"}"#, "null"),
                (r#"{"payload":"null"}"#, "null"),
                (r#"{"payload":"1e-400"}"#, "null"),
                (r#"{"payload":"1"}"#, "1"),
                (r#"{"payload":"[]"}"#, "[]"),
                (r#"{"payload":"\"0\""}"#, r#""0""#),
                (r#"{"payload":{"nested":"0"}}"#, r#"{"nested":"0"}"#),
                (
                    r#"{"payload":"alice"}"#,
                    if enabled { r#""a****""# } else { r#""alice""# },
                ),
            ] {
                let decoded = decode_event_payload_column(input).unwrap();
                let actual: Value =
                    serde_json::from_str(&redact_json(&decoded, &options(enabled), true).unwrap())
                        .unwrap();
                assert_eq!(
                    actual["payload"],
                    serde_json::from_str::<Value>(expected).unwrap(),
                    "enabled={enabled}, {input}"
                );
            }
        }
    }

    #[test]
    fn decoded_duplicate_properties_use_last_values_before_opaque_decisions() {
        for enabled in [false, true] {
            let masked = if enabled { "a****" } else { "alice" };
            for (column, expected) in [
                (
                    r#"{"__proto__":{},"__proto__":null,"safe":"alice"}"#,
                    json!({"safe":masked}),
                ),
                (
                    r#"{"__proto__":null,"__proto__":{},"safe":"alice"}"#,
                    json!({"safe":"alice"}),
                ),
                (
                    r#"{"nested":{"__proto__":{},"__proto__":null,"safe":"alice"},"safe":"alice"}"#,
                    json!({"nested":{"safe":masked},"safe":masked}),
                ),
                (
                    r#"{"nested":{"__proto__":null,"__proto__":{},"safe":"alice"},"safe":"alice"}"#,
                    json!({"nested":{"safe":"alice"},"safe":masked}),
                ),
                (
                    r#"{"__pro\u0074o__":{},"__proto__":null,"safe":"alice"}"#,
                    json!({"safe":masked}),
                ),
            ] {
                let input = json!({"payload":column}).to_string();
                let decoded = decode_event_payload_column(&input).unwrap();
                let actual: Value =
                    serde_json::from_str(&redact_json(&decoded, &options(enabled), true).unwrap())
                        .unwrap();
                assert_eq!(
                    actual["payload"], expected,
                    "enabled={enabled}, column={column}"
                );
            }
        }
    }

    #[test]
    fn last_wins_dedup_is_iterative_and_preserves_numeric_normalization() {
        let fields = object_fields(r#"{"first":0,"second":1,"first":9007199254740993}"#).unwrap();
        assert_eq!(
            fields,
            vec![("first".into(), "9007199254740993"), ("second".into(), "1")]
        );
        let column = format!(
            r#"{{"deep":{}{{"__proto__":{{}},"__proto__":null,"safe":"discarded","safe":"alice","n":0,"n":9007199254740993}}{}}}"#,
            "[".repeat(700),
            "]".repeat(700)
        );
        let input = json!({"payload":column}).to_string();
        for enabled in [false, true] {
            let decoded = decode_event_payload_column(&input).unwrap();
            let actual = redact_json(&decoded, &options(enabled), true).unwrap();
            assert!(!actual.contains("__proto__"));
            assert!(!actual.contains("discarded"));
            assert!(actual.contains("9007199254740992"));
            assert!(actual.contains(if enabled {
                r#""safe":"a****""#
            } else {
                r#""safe":"alice""#
            }));
        }
    }

    #[test]
    fn lone_surrogates_never_bypass_decoded_secret_keys_or_username_masking() {
        let column = r#"{"pass\u0077ord\ud800":"TOP_SECRET","safe":"alice\ud800","before":"\udc00alice","pair":"\ud83d\ude00alice\ud800","nested":{"api\u004bey\ud800":"NESTED_SECRET","safe":"\ud800alice\udc00"}}"#;
        let input = json!({"payload":column}).to_string();
        for enabled in [false, true] {
            let decoded = decode_event_payload_column(&input).unwrap();
            let actual = redact_json(&decoded, &options(enabled), true).unwrap();
            let name = if enabled { "a****" } else { "alice" };
            assert_eq!(
                actual,
                format!(
                    r#"{{"payload":{{"password\ud800":"***REDACTED***","safe":"{name}\ud800","before":"\udc00{name}","pair":"😀{name}\ud800","nested":{{"apiKey\ud800":"***REDACTED***","safe":"\ud800{name}\udc00"}}}}}}"#
                )
            );
            assert!(!actual.contains("TOP_SECRET"));
            assert!(!actual.contains("NESTED_SECRET"));
        }
    }

    #[test]
    fn unpaired_key_duplicates_use_decoded_units_and_column_parse_stays_once() {
        let column = r#"{"pass\u0077ord\uD800":"DISCARDED","password\ud800":"TOP_SECRET","safe\uD800":"discarded","safe\ud800":"alice\ud800"}"#;
        let input = json!({"payload":column}).to_string();
        for enabled in [false, true] {
            let decoded = decode_event_payload_column(&input).unwrap();
            let actual = redact_json(&decoded, &options(enabled), true).unwrap();
            let name = if enabled { "a****" } else { "alice" };
            assert_eq!(
                actual,
                format!(
                    r#"{{"payload":{{"password\ud800":"***REDACTED***","safe\ud800":"{name}\ud800"}}}}"#
                )
            );
            for invalid in [r#"{"safe":"alice\x"}"#, r#"{"safe":"alice\uZZZZ"}"#] {
                let input = json!({"payload":invalid}).to_string();
                let decoded = decode_event_payload_column(&input).unwrap();
                assert_eq!(decoded, input);
                let actual: Value =
                    serde_json::from_str(&redact_json(&decoded, &options(enabled), true).unwrap())
                        .unwrap();
                assert_eq!(actual["payload"], invalid.replace("alice", name));
            }
        }
    }

    #[test]
    fn strict_options_require_camel_case_and_all_fields() {
        assert!(
            serde_json::from_str::<Redaction>(
                r#"{"userNames":[],"homeDirs":[],"replacement":"*"}"#
            )
            .is_ok()
        );
        for raw in [
            r#"{"enabled":true,"user_names":[],"homeDirs":[],"replacement":"*"}"#,
            r#"{"enabled":true,"userNames":[],"homeDirs":[],"replacement":"*","extra":0}"#,
            r#"{"enabled":true,"userNames":[],"homeDirs":[]}"#,
        ] {
            assert!(serde_json::from_str::<Redaction>(raw).is_err());
        }
    }

    #[test]
    fn masks_only_values_and_exact_ascii_username_boundaries() {
        let result = redact(
            json!({"alice": "alice/alice;alice", "nested": ["alice", {"path": "/Users/alice/project"}],
            "safe": "malice alice.app alice-test alice_name alice9", "unicode": "中alice文"}),
            false,
        );
        assert_eq!(
            result,
            json!({"alice":"a****/a****;a****", "nested":["a****",{"path":"/Users/a****/project"}],
            "safe":"malice alice.app alice-test alice_name alice9", "unicode":"中a****文"})
        );
    }

    #[test]
    fn masks_unix_windows_trailing_separators_and_longest_homes_first() {
        let mut opts = options(true);
        opts.home_dirs.extend([
            "/home/alice/work/".into(),
            " /home/alice ".into(),
            "////".into(),
        ]);
        opts.replacement = " fallback ".into();
        let raw = serde_json::to_string(&"/home/alice/work/file /home/alice/file C:\\Users\\alice\\file //// /Users/alice-extra").unwrap();
        assert_eq!(
            serde_json::from_str::<String>(&redact_json(&raw, &opts, false).unwrap()).unwrap(),
            "/home/a****/w***file /home/a****/file C:\\Users\\a****\\file fallback /Users/a****-extra"
        );
    }

    #[test]
    fn disabled_masking_still_normalizes_numbers_and_sanitizes_events() {
        let raw = r#"{"alice":"alice","payload":{"password":"alice","safe":"alice"},"n":[9007199254740993,1e400,-0,1.0790143258645723e-180],"$serde_json::private::Number":"123","$serde_json::private::RawValue":"alice"}"#;
        let result = redact_json(raw, &options(false), false).unwrap();
        assert!(result.contains("1.0790143258645723e-180"));
        let value: Value = serde_json::from_str(&result).unwrap();
        assert_eq!(value["alice"], "alice");
        assert_eq!(value["payload"]["password"], "alice");
        assert_eq!(value["n"][0], 9_007_199_254_740_992_i64);
        assert_eq!(value["n"][1], Value::Null);
        assert_eq!(value["n"][2], 0);
        assert_eq!(value["$serde_json::private::Number"], "123");
        assert_eq!(value["$serde_json::private::RawValue"], "alice");
        let sanitized: Value =
            serde_json::from_str(&redact_json(raw, &options(false), true).unwrap()).unwrap();
        assert_eq!(sanitized["payload"]["password"], REDACTED);
        assert_eq!(sanitized["payload"]["safe"], "alice");
    }

    #[test]
    fn sanitizes_only_payload_and_preserves_binding_semantics() {
        let input = json!({
            "password": "outside", "message": "aaa.bbb.ccc alice",
            "payload": {
                "apiKey": 1, "AUTH_TOKEN": null, "safe": "aaa.bbb.ccc", "four": "a.b.c.d",
                "five": "a.b.c.d.e", "sentence": "JWT aaa.bbb.ccc alice", "author": "alice",
                "secret": {"type":"secret_ref", "secretId":"alice", "password":"keep", "extra":{"apiKey":"keep"}},
                "password": {"type":"plain", "value":{"safe":"alice"}, "extra":true},
                "invalidSecret": {"type":"secret_ref", "secretId":1},
                "plain": {"type":"plain", "value":"aaa.bbb.ccc", "extra":true},
                "nestedPlain": {"type":"plain", "value":{"password":"remove", "safe":"alice"}, "extra":true},
                "array": ["aaa.bbb.ccc", {"safe":"aaa.bbb.ccc"}, {"type":"plain", "value":"alice", "extra":true}]
            }, "other": {"payload":{"password":"outside"}}
        });
        let result = redact(input, true);
        assert_eq!(result["password"], "outside");
        assert_eq!(result["message"], "aaa.bbb.ccc a****");
        assert_eq!(result["other"]["payload"]["password"], "outside");
        let payload = &result["payload"];
        for key in [
            "apiKey",
            "AUTH_TOKEN",
            "safe",
            "four",
            "invalidSecret",
            "author",
        ] {
            assert_eq!(payload[key], REDACTED, "{key}");
        }
        assert_eq!(payload["five"], "a.b.c.d.e");
        assert_eq!(payload["sentence"], "JWT aaa.bbb.ccc a****");
        assert_eq!(
            payload["secret"],
            json!({"type":"secret_ref","secretId":"a****","password":"keep","extra":{"apiKey":"keep"}})
        );
        assert_eq!(
            payload["password"],
            json!({"type":"plain","value":REDACTED})
        );
        assert_eq!(
            payload["plain"],
            json!({"type":"plain","value":"aaa.bbb.ccc"})
        );
        assert_eq!(
            payload["nestedPlain"],
            json!({"type":"plain","value":{"password":REDACTED,"safe":"a****"}})
        );
        assert_eq!(
            payload["array"],
            json!(["aaa.bbb.ccc",{"safe":REDACTED},{"type":"plain","value":"a****"}])
        );
    }

    #[test]
    fn payload_root_binding_and_non_object_payloads_follow_legacy_behavior() {
        assert_eq!(
            redact(
                json!({"payload":{"type":"secret_ref","secretId":"id","password":"x"}}),
                true
            ),
            json!({"payload":{"type":"secret_ref","secretId":REDACTED,"password":REDACTED}})
        );
        assert_eq!(
            redact(
                json!({"payload":{"type":"plain","value":"a.b.c","extra":true}}),
                true
            ),
            json!({"payload":{"type":"plain","value":REDACTED,"extra":true}})
        );
        for payload in [
            Value::Null,
            json!("alice"),
            json!([{"password":"alice"}]),
            json!(42),
        ] {
            assert_eq!(
                redact(json!({"payload":payload}), true),
                redact(json!({"payload":payload}), false)
            );
        }
    }

    #[test]
    fn escapes_strings_and_preserves_first_utf16_unit_for_astral_names() {
        let mut opts = options(true);
        opts.user_names = vec![
            " 阿明 ".into(),
            "😀ab".into(),
            " x ".into(),
            "\u{feff}alice\u{feff}".into(),
        ];
        let result = redact_json(
            r#"{"q":"\"阿明\" \\ 😀ab x alice\n\t\u0000","阿明":"safe"}"#,
            &opts,
            false,
        )
        .unwrap();
        assert_eq!(
            result,
            "{\"q\":\"\\\"阿*\\\" \\\\ \\ud83d** x* a****\\n\\t\\u0000\",\"阿明\":\"safe\"}"
        );
    }

    #[test]
    fn preserves_very_deep_values_without_recursive_decode_or_drop() {
        let depth = 4096;
        let nested = format!(
            "{}{{\"safe\":\"alice\",\"password\":\"hidden\",\"n\":9007199254740993}}{}",
            "[".repeat(depth),
            "]".repeat(depth)
        );
        let raw = format!("{{\"payload\":{{\"data\":{nested}}}}}");
        let result = redact_json(&raw, &options(true), true).unwrap();
        assert!(
            result.contains(r#"{"safe":"a****","password":"***REDACTED***","n":9007199254740992}"#)
        );
        assert_eq!(result.matches('[').count(), depth);
        assert!(serde_json::from_str::<serde::de::IgnoredAny>(&result).is_ok());
        let fields = object_fields(&format!("{{\"type\":\"result\",\"data\":{nested}}}"))
            .unwrap()
            .into_iter()
            .map(|(key, value)| (key, value.to_owned()))
            .collect::<Vec<_>>();
        assert_eq!(fields[0], ("type".into(), "\"result\"".into()));
        assert_eq!(fields[1], ("data".into(), nested));
    }

    #[test]
    fn rejects_malformed_json_without_panicking() {
        for raw in [
            "",
            "NaN",
            "01",
            "[1,]",
            "{\"x\":1} trailing",
            "{\"x\"}",
            "[\"oops]",
        ] {
            assert!(redact_json(raw, &options(true), true).is_err(), "{raw}");
            assert!(object_fields(raw).is_err(), "{raw}");
        }
        assert!(object_fields("[]").is_err());
    }
}
