//! The existing public Zod shapes, including strip/partial/default/transform
//! behavior. SQL commands repeat this validation at the authority boundary.
use super::*;
use serde_json::Map;

fn type_issue(errors: &mut Vec<Value>, path: Vec<Value>, expected: &str, v: Option<&Value>) {
    errors.push(crate::invalid_type(expected, v, Value::Array(path)));
}
// Required fields fail when absent. Optional fields may be absent but
// cannot be null. Nullable fields accept both and retain explicit nulls.
#[derive(Clone, Copy, PartialEq)]
enum Presence {
    Required,
    Optional,
    Nullable,
}

enum Text {
    Raw,
    ImportedTitle,
    Title,
    Label,
    Schedule,
}

struct Fields<'a> {
    body: &'a Map<String, Value>,
    out: Map<String, Value>,
    errors: Vec<Value>,
}

impl Fields<'_> {
    fn string(&mut self, key: &str, presence: Presence, rule: Text) {
        let value = self.body.get(key);
        if value.is_none() && presence != Presence::Required {
            return;
        }
        if presence == Presence::Nullable && value == Some(&Value::Null) {
            self.out.insert(key.into(), Value::Null);
            return;
        }
        let Some(raw) = value.and_then(Value::as_str) else {
            type_issue(&mut self.errors, vec![json!(key)], "string", value);
            return;
        };
        let (trim, min, max) = match rule {
            Text::Raw => (false, None, None),
            Text::ImportedTitle => (false, Some(1), None),
            Text::Title => (true, Some(1), Some(200)),
            Text::Label => (true, None, Some(120)),
            Text::Schedule => (true, Some(1), None),
        };
        let Self { out, errors, .. } = self;
        let value = if trim { schedule::trim(raw) } else { raw };
        let length = value.encode_utf16().count();
        if let Some(min) = min.filter(|min| length < *min) {
            errors.push(json!({"code":"too_small","minimum":min,"type":"string","inclusive":true,"exact":false,"message":format!("String must contain at least {min} character(s)"),"path":[key]}));
        }
        if let Some(max) = max.filter(|max| length > *max) {
            errors.push(json!({"code":"too_big","maximum":max,"type":"string","inclusive":true,"exact":false,"message":format!("String must contain at most {max} character(s)"),"path":[key]}));
        }
        out.insert(key.into(), json!(value));
    }
    fn reference(&mut self, key: &str, presence: Presence) {
        self.string(key, presence, Text::Raw);
        let Self { out, errors, .. } = self;
        if let Some(Value::String(v)) = out.get(key)
            && (v.len() != 36 || Uuid::parse_str(v).is_err())
        {
            errors.push(json!({"validation":"uuid","code":"invalid_string","message":"Invalid uuid","path":[key]}));
        }
    }
    fn boolean(&mut self, key: &str, default: Option<bool>) {
        let Self { body, out, errors } = self;
        match body.get(key) {
            Some(Value::Bool(v)) => {
                out.insert(key.into(), json!(v));
            }
            None => {
                if let Some(v) = default {
                    out.insert(key.into(), json!(v));
                }
            }
            v => type_issue(errors, vec![json!(key)], "boolean", v),
        }
    }
    fn enumeration(
        &mut self,
        key: &str,
        options: &[&str],
        default: Option<&str>,
        presence: Presence,
    ) {
        let Self { body, out, errors } = self;
        let value = body.get(key);
        if value.is_none() {
            if let Some(default) = default {
                out.insert(key.into(), json!(default));
            }
            return;
        }
        if presence == Presence::Nullable && value == Some(&Value::Null) {
            out.insert(key.into(), Value::Null);
            return;
        }
        let expected = || {
            options
                .iter()
                .map(|v| format!("'{v}'"))
                .collect::<Vec<_>>()
                .join(" | ")
        };
        match value.and_then(Value::as_str) {
            Some(v) if options.contains(&v) => {
                out.insert(key.into(), json!(v));
            }
            Some(v) => errors.push(json!({
                "received":v, "code":"invalid_enum_value", "options":options, "path":[key],
                "message":format!("Invalid enum value. Expected {}, received '{v}'",expected())
            })),
            _ => type_issue(errors, vec![json!(key)], &expected(), value),
        }
    }

    fn replay(&mut self, create: bool) {
        let Self { body, out, errors } = self;
        let value = body.get("replayWindowSec");
        match value {
            None => {
                if create {
                    out.insert("replayWindowSec".into(), json!(300));
                }
            }
            Some(Value::Null) if !create => {
                out.insert("replayWindowSec".into(), Value::Null);
            }
            Some(Value::Number(v)) => {
                let n = v.as_f64().unwrap_or(f64::NAN);
                if n.fract() != 0.0 {
                    errors.push(json!({"code":"invalid_type","expected":"integer","received":"float","message":"Expected integer, received float","path":["replayWindowSec"]}));
                }
                for (bound, small) in [(30.0, true), (86400.0, false)] {
                    if (small && n < bound) || (!small && n > bound) {
                        errors.push(json!({"code":if small{"too_small"}else{"too_big"},(if small{"minimum"}else{"maximum"}):bound as i64,"type":"number","inclusive":true,"exact":false,"message":format!("Number must be {} {}",if small{"greater than or equal to"}else{"less than or equal to"},bound as i64),"path":["replayWindowSec"]}));
                    }
                }
                out.insert("replayWindowSec".into(), json!(v));
            }
            v => type_issue(errors, vec![json!("replayWindowSec")], "number", v),
        }
    }
    fn overrides(&mut self) {
        let Self { body, out, errors } = self;
        let Some(value) = body.get("assigneeAgentRuntimeOverrides") else {
            return;
        };
        if value.is_null() {
            out.insert("assigneeAgentRuntimeOverrides".into(), Value::Null);
            return;
        }
        let Some(object) = value.as_object() else {
            type_issue(
                errors,
                vec![json!("assigneeAgentRuntimeOverrides")],
                "object",
                Some(value),
            );
            return;
        };
        for (key, expected) in [
            ("agentRuntimeConfig", "object"),
            ("useProjectWorkspace", "boolean"),
        ] {
            if let Some(value) = object.get(key)
                && ((expected == "object" && !value.is_object())
                    || (expected == "boolean" && !value.is_boolean()))
            {
                type_issue(
                    errors,
                    vec![json!("assigneeAgentRuntimeOverrides"), json!(key)],
                    expected,
                    Some(value),
                );
            }
        }
        let unknown = object
            .keys()
            .filter(|k| !matches!(k.as_str(), "agentRuntimeConfig" | "useProjectWorkspace"))
            .collect::<Vec<_>>();
        if !unknown.is_empty() {
            errors.push(json!({"code":"unrecognized_keys","keys":unknown,"path":["assigneeAgentRuntimeOverrides"],"message":format!("Unrecognized key(s) in object: {}",unknown.iter().map(|key|format!("'{key}'")).collect::<Vec<_>>().join(", "))}));
        }
        out.insert("assigneeAgentRuntimeOverrides".into(), value.clone());
    }
}

pub fn normalize_input(operation: Operation, input: Value) -> Result<Value> {
    normalize(operation, input, false)
}

pub(super) fn normalize_import_definition(input: Value) -> Result<Value> {
    normalize(Operation::Create, input, true)
}

fn normalize(operation: Operation, input: Value, preserve_title: bool) -> Result<Value> {
    if matches!(operation, Operation::Delete | Operation::TriggerDelete) {
        return Ok(json!({}));
    }
    let Some(body) = input.as_object() else {
        let mut errors = Vec::new();
        type_issue(&mut errors, vec![], "object", Some(&input));
        return Err(Error::Validation(json!(errors)));
    };
    use Presence::{Nullable, Optional, Required};
    let mut fields = Fields {
        body,
        out: Map::new(),
        errors: Vec::new(),
    };
    match operation {
        Operation::Create | Operation::Update => {
            let create = operation == Operation::Create;
            let presence = if create { Required } else { Optional };
            for key in ["projectId", "goalId", "parentIssueId"] {
                fields.reference(key, Nullable);
            }
            if create && !body.contains_key("projectId") {
                fields.out.insert("projectId".into(), Value::Null);
            }
            let title = if preserve_title {
                Text::ImportedTitle
            } else {
                Text::Title
            };
            fields.string("title", presence, title);
            for key in ["instructions", "description"] {
                fields.string(key, Nullable, Text::Raw);
            }
            fields.reference("assigneeAgentId", presence);
            fields.overrides();
            for (key, options, default) in [
                (
                    "priority",
                    &["critical", "high", "medium", "low"][..],
                    "medium",
                ),
                ("status", &["active", "paused"][..], "active"),
                (
                    "concurrencyPolicy",
                    &["coalesce_if_active", "always_enqueue", "skip_if_active"][..],
                    "coalesce_if_active",
                ),
                (
                    "catchUpPolicy",
                    &["skip_missed", "enqueue_missed_with_cap"][..],
                    "skip_missed",
                ),
                (
                    "outputMode",
                    &["track_issue", "chat_output"][..],
                    "track_issue",
                ),
            ] {
                fields.enumeration(key, options, create.then_some(default), Optional);
            }
            fields.reference("chatConversationId", Nullable);
            if create && !body.contains_key("chatConversationId") {
                fields.out.insert("chatConversationId".into(), Value::Null);
            }
            fields.boolean("notifyOnIssueCreated", create.then_some(false));
            let Fields { out, errors, .. } = &mut fields;
            if !errors.iter().any(|e| {
                matches!(
                    e["code"].as_str(),
                    Some("invalid_type" | "invalid_enum_value")
                )
            }) && out.get("chatConversationId").is_some_and(|v| !v.is_null())
            {
                errors.push(json!({"code":"custom","path":["chatConversationId"],"message":"Chat output creates an automation-owned conversation; existing chats cannot be selected"}));
            }
            if let Some(instructions) = out.remove("instructions") {
                out.insert("description".into(), instructions);
            }
            if out.get("outputMode") == Some(&json!("chat_output"))
                && out.get("notifyOnIssueCreated") == Some(&json!(true))
            {
                out.insert("notifyOnIssueCreated".into(), json!(false));
            }
        }
        Operation::TriggerCreate | Operation::TriggerUpdate => {
            let create = operation == Operation::TriggerCreate;
            let kind = if create {
                let options = ["schedule", "webhook", "api"];
                let Some(kind) = body
                    .get("kind")
                    .and_then(Value::as_str)
                    .filter(|s| options.contains(s))
                else {
                    return Err(Error::Validation(json!([{
                        "code":"invalid_union_discriminator","options":options,"path":["kind"],
                        "message":"Invalid discriminator value. Expected 'schedule' | 'webhook' | 'api'"
                    }])));
                };
                fields.out.insert("kind".into(), json!(kind));
                Some(kind)
            } else {
                None
            };
            fields.string("label", Nullable, Text::Label);
            fields.boolean("enabled", create.then_some(true));
            if kind == Some("schedule") {
                fields.string("cronExpression", Required, Text::Schedule);
                fields.string("timezone", Optional, Text::Schedule);
                if !body.contains_key("timezone") {
                    fields.out.insert("timezone".into(), json!("UTC"));
                }
            } else if !create {
                for key in ["cronExpression", "timezone"] {
                    fields.string(key, Nullable, Text::Schedule);
                }
            }
            if !create || kind == Some("webhook") {
                fields.enumeration(
                    "signingMode",
                    &["bearer", "hmac_sha256"],
                    create.then_some("bearer"),
                    if create { Optional } else { Nullable },
                );
                fields.replay(create);
            }
        }
        Operation::RotateSecret => (),
        Operation::Delete | Operation::TriggerDelete => unreachable!(),
    }
    let Fields { out, errors, .. } = fields;
    if errors.is_empty() {
        Ok(Value::Object(out))
    } else {
        Err(Error::Validation(json!(errors)))
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn defaults_partial_aliases_and_stripping_match_public_schema() {
        let a = Uuid::new_v4().to_string();
        let v=normalize_input(Operation::Create,json!({"title":"  example  ","assigneeAgentId":a,"instructions":"canonical","description":"legacy","ignored":true})).unwrap();
        assert_eq!(v["title"], "example");
        assert_eq!(v["description"], "canonical");
        assert_eq!(v["outputMode"], "track_issue");
        assert!(v.get("ignored").is_none());
        assert_eq!(
            normalize_input(Operation::Update, json!({})).unwrap(),
            json!({})
        );
        assert_eq!(
            normalize_input(Operation::RotateSecret, json!({"ignored":true})).unwrap(),
            json!({})
        );
    }
    #[test]
    fn validates_utf16_and_strict_runtime_overrides() {
        assert!(normalize_input(Operation::Update, json!({"title":"😀".repeat(101)})).is_err());
        assert!(
            normalize_input(
                Operation::Update,
                json!({"assigneeAgentRuntimeOverrides":{"unknown":true}})
            )
            .is_err()
        );
        assert!(normalize_input(Operation::TriggerUpdate, json!({"replayWindowSec":29})).is_err());
    }
}
