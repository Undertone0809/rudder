//! Schemas for the independently migrated Agent endpoints. Absent root, null,
//! empty strings and unknown fields retain the exact public Zod distinction.
use super::{
    AgentCoreError, AgentCreateInstructionsBundle, AgentCreateIntelligenceDefaults,
    AgentCreateNodeOwned, AgentCreatePermissions, AgentCreateRequest,
    common::{Result, Tx, http, js_trim, uuid_like},
};
use crate::invalid_type as wrong;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde_json::{Map, Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    env,
};

pub(super) const MAX_INSTRUCTION_FILES: usize = 128;
pub(super) const MAX_INSTRUCTION_PATH_BYTES: usize = 512;
pub(super) const MAX_INSTRUCTION_FILE_BYTES: usize = 256 * 1024;
pub(super) const MAX_INSTRUCTION_BUNDLE_BYTES: usize = 2 * 1024 * 1024;
const MAX_INTELLIGENCE_LAST_ERROR_BYTES: usize = 2048;

const ROLES: &[&str] = &[
    "ceo",
    "cto",
    "cmo",
    "cfo",
    "engineer",
    "designer",
    "pm",
    "qa",
    "devops",
    "researcher",
    "general",
];
const PUBLIC_RUNTIME_TYPES: &[&str] = &[
    "process",
    "http",
    "claude_local",
    "codex_local",
    "opencode_local",
    "pi_local",
    "cursor",
    "openclaw_gateway",
    "hermes_gateway",
    "hermes_local",
];
const STATUSES: &[&str] = &[
    "active",
    "paused",
    "idle",
    "running",
    "error",
    "pending_approval",
    "terminated",
];
const CREATE_FIELDS: &[&str] = &[
    "name",
    "role",
    "title",
    "capabilities",
    "agentRuntimeType",
    "agentRuntimeConfig",
    "runtimeConfig",
    "budgetMonthlyCents",
    "permissions",
    "metadata",
    "desiredSkills",
];

fn enum_issue(key: &str, options: &[&str]) -> Value {
    json!({
        "code":"invalid_enum_value", "options":options, "path":[key], "message":"Invalid enum value"
    })
}

pub(super) fn validate(operation: &str, value: Option<&Value>) -> Result<Value> {
    if operation == "create" {
        let value =
            value.ok_or_else(|| validation_error(vec![wrong("object", None, json!([]))]))?;
        let request = parse_create(value)?;
        return serde_json::to_value(request).map_err(|_| http(500, "Internal server error"));
    }
    if operation == "update" {
        return validate_update(value);
    }
    if matches!(
        operation,
        "instructions-path-get"
            | "instructions-bundle-get"
            | "instructions-file-get"
            | "instructions-file-delete"
    ) {
        return Ok(Value::Null);
    }
    if operation == "instructions-path-patch" {
        let Some(Value::Object(object)) = value else {
            return Err(http(422, "Invalid instructions path"));
        };
        let mut output = serde_json::Map::new();
        match object.get("path") {
            Some(Value::Null) | Some(Value::String(_)) => {
                output.insert("path".into(), object["path"].clone())
            }
            _ => {
                return Err(http(422, "Invalid instructions path"));
            }
        };
        if let Some(key) = object.get("agentRuntimeConfigKey") {
            if !key.is_string() || key.as_str().is_some_and(|s| s.trim().is_empty()) {
                return Err(http(422, "Invalid agentRuntimeConfigKey"));
            }
            output.insert("agentRuntimeConfigKey".into(), key.clone());
        }
        return Ok(Value::Object(output));
    }
    if operation == "instructions-bundle-patch" {
        let Some(Value::Object(object)) = value else {
            return Err(http(422, "Invalid instructions bundle"));
        };
        let mut output = serde_json::Map::new();
        if let Some(mode) = object.get("mode") {
            if !matches!(mode.as_str(), Some("managed" | "external")) {
                return Err(http(422, "Invalid instructions bundle mode"));
            }
            output.insert("mode".into(), mode.clone());
        }
        if let Some(root) = object.get("rootPath") {
            if !(root.is_null() || root.is_string()) {
                return Err(http(422, "Invalid instructions bundle rootPath"));
            }
            output.insert("rootPath".into(), root.clone());
        }
        if let Some(entry) = object.get("entryFile") {
            if !entry.is_string() || entry.as_str().is_some_and(|s| s.trim().is_empty()) {
                return Err(http(422, "Invalid instructions bundle entryFile"));
            }
            output.insert("entryFile".into(), entry.clone());
        }
        if let Some(clear) = object.get("clearLegacyPromptTemplate") {
            if !clear.is_boolean() {
                return Err(http(422, "Invalid clearLegacyPromptTemplate"));
            }
            output.insert("clearLegacyPromptTemplate".into(), clear.clone());
        }
        return Ok(Value::Object(output));
    }
    if operation == "instructions-file-put" {
        let Some(Value::Object(object)) = value else {
            return Err(http(422, "Invalid instructions file"));
        };
        let path = object
            .get("path")
            .and_then(Value::as_str)
            .filter(|v| !v.trim().is_empty())
            .ok_or_else(|| http(422, "Invalid instructions file path"))?;
        let content = object
            .get("content")
            .and_then(Value::as_str)
            .ok_or_else(|| http(422, "Invalid instructions file content"))?;
        if !instruction_relative_path(path) || content.len() > MAX_INSTRUCTION_FILE_BYTES {
            return Err(http(422, "Invalid instructions file"));
        }
        let mut output = json!({"path": path, "content": content});
        if let Some(clear) = object.get("clearLegacyPromptTemplate") {
            if !clear.is_boolean() {
                return Err(http(422, "Invalid clearLegacyPromptTemplate"));
            }
            output["clearLegacyPromptTemplate"] = clear.clone();
        }
        return Ok(output);
    }
    if !matches!(operation, "key-create" | "reset-session" | "permissions") {
        return Ok(Value::Null);
    }
    let Some(Value::Object(object)) = value else {
        return Err(validation_error(vec![wrong("object", value, json!([]))]));
    };
    if operation == "permissions" {
        let mut issues = Vec::new();
        let mut output = json!({});
        for key in ["canCreateAgents", "canManageSkills", "canAssignTasks"] {
            match object.get(key) {
                Some(Value::Bool(value)) => output[key] = json!(value),
                None if key == "canManageSkills" => (),
                value => issues.push(wrong("boolean", value, json!([key]))),
            }
        }
        return if issues.is_empty() {
            Ok(output)
        } else {
            Err(validation_error(issues))
        };
    }
    let (key, default, nullable) = if operation == "key-create" {
        ("name", Some(json!("default")), false)
    } else {
        ("taskKey", None, true)
    };
    let mut output = json!({});
    match object.get(key) {
        None => {
            if let Some(default) = default {
                output[key] = default
            }
        }
        Some(Value::Null) if nullable => output[key] = Value::Null,
        Some(Value::String(s)) => {
            if s.is_empty() {
                return Err(validation_error(vec![
                    json!({"code":"too_small","minimum":1,"type":"string","inclusive":true,"exact":false,"path":[key],"message":"String must contain at least 1 character(s)"}),
                ]));
            }
            output[key] = json!(s);
        }
        value => return Err(validation_error(vec![wrong("string", value, json!([key]))])),
    }
    Ok(output)
}

/// Validate the public PATCH /api/agents/:id schema. This intentionally strips
/// unknown top-level keys like the shared Zod object, and keeps `replaceAgentRuntimeConfig`
/// as a route control rather than a persisted Agent field.
fn validate_update(value: Option<&Value>) -> Result<Value> {
    let Some(Value::Object(object)) = value else {
        return Err(validation_error(vec![wrong("object", value, json!([]))]));
    };

    let mut output = serde_json::Map::new();
    let mut issues = Vec::new();

    if let Some(value) = object.get("name") {
        match value {
            Value::String(name) => {
                let name = js_trim(name);
                if !name.is_empty() {
                    output.insert("name".into(), json!(name));
                }
            }
            value => issues.push(wrong("string", Some(value), json!(["name"]))),
        }
    }
    if let Some(value) = object.get("role") {
        if value.as_str().is_some_and(|value| ROLES.contains(&value)) {
            output.insert("role".into(), value.clone());
        } else {
            issues.push(enum_issue("role", ROLES));
        }
    }
    for key in ["title", "capabilities"] {
        if let Some(value) = object.get(key) {
            if value.is_null() || value.is_string() {
                output.insert(key.into(), value.clone());
            } else {
                issues.push(wrong("string", Some(value), json!([key])));
            }
        }
    }
    if let Some(value) = object.get("icon") {
        let normalized = match value {
            Value::Null => Some(Value::Null),
            Value::String(icon) if js_trim(icon).is_empty() => Some(Value::Null),
            Value::String(icon) if super::writes::supported_avatar_icon(js_trim(icon)) => {
                Some(json!(js_trim(icon)))
            }
            _ => None,
        };
        if let Some(icon) = normalized {
            output.insert("icon".into(), icon);
        } else {
            issues.push(json!({"code":"custom","path":["icon"],"message":"Invalid input"}));
        }
    }
    if let Some(value) = object.get("desiredSkills") {
        match value.as_array() {
            Some(skills) => {
                for (index, skill) in skills.iter().enumerate() {
                    match skill.as_str() {
                        Some(value) if !value.is_empty() => (),
                        Some(_) => issues.push(json!({
                            "code":"too_small","minimum":1,"type":"string","inclusive":true,
                            "exact":false,"path":["desiredSkills",index],
                            "message":"String must contain at least 1 character(s)"
                        })),
                        None => issues.push(wrong(
                            "string",
                            Some(skill),
                            json!(["desiredSkills", index]),
                        )),
                    }
                }
                output.insert("desiredSkills".into(), value.clone());
            }
            None => issues.push(wrong("array", Some(value), json!(["desiredSkills"]))),
        }
    }
    if let Some(value) = object.get("agentRuntimeType") {
        if value
            .as_str()
            .is_some_and(|value| PUBLIC_RUNTIME_TYPES.contains(&value))
        {
            output.insert("agentRuntimeType".into(), value.clone());
        } else {
            issues.push(enum_issue("agentRuntimeType", PUBLIC_RUNTIME_TYPES));
        }
    }
    if let Some(value) = object.get("agentRuntimeConfig") {
        if let Some(config) = value.as_object() {
            validate_public_adapter_config_schema(config, &mut issues);
            output.insert("agentRuntimeConfig".into(), value.clone());
        } else {
            issues.push(wrong("record", Some(value), json!(["agentRuntimeConfig"])));
        }
    }
    if let Some(value) = object.get("runtimeConfig") {
        if value.is_object() {
            output.insert("runtimeConfig".into(), value.clone());
        } else {
            issues.push(wrong("record", Some(value), json!(["runtimeConfig"])));
        }
    }
    if let Some(value) = object.get("budgetMonthlyCents") {
        if valid_nonnegative_integer(value) {
            output.insert("budgetMonthlyCents".into(), value.clone());
        } else {
            issues.push(number_issue(value, "budgetMonthlyCents"));
        }
    }
    if let Some(value) = object.get("permissions") {
        issues.push(wrong("never", Some(value), json!(["permissions"])));
    }
    if let Some(value) = object.get("metadata") {
        if value.is_null() || value.is_object() {
            output.insert("metadata".into(), value.clone());
        } else {
            issues.push(wrong("record", Some(value), json!(["metadata"])));
        }
    }
    if let Some(value) = object.get("replaceAgentRuntimeConfig") {
        if value.is_boolean() {
            output.insert("replaceAgentRuntimeConfig".into(), value.clone());
        } else {
            issues.push(wrong(
                "boolean",
                Some(value),
                json!(["replaceAgentRuntimeConfig"]),
            ));
        }
    }
    if let Some(value) = object.get("status") {
        if value
            .as_str()
            .is_some_and(|value| STATUSES.contains(&value))
        {
            output.insert("status".into(), value.clone());
        } else {
            issues.push(enum_issue("status", STATUSES));
        }
    }
    if let Some(value) = object.get("spentMonthlyCents") {
        if valid_nonnegative_integer(value) {
            output.insert("spentMonthlyCents".into(), value.clone());
        } else {
            issues.push(number_issue(value, "spentMonthlyCents"));
        }
    }

    if issues.is_empty() {
        Ok(Value::Object(output))
    } else {
        Err(validation_error(issues))
    }
}

fn valid_nonnegative_integer(value: &Value) -> bool {
    value
        .as_f64()
        .is_some_and(|number| number.is_finite() && number.fract() == 0.0 && number >= 0.0)
}

fn number_issue(value: &Value, key: &str) -> Value {
    if value.as_f64().is_none() {
        wrong("number", Some(value), json!([key]))
    } else if value.as_f64().is_some_and(|number| number.fract() != 0.0) {
        wrong("integer", Some(value), json!([key]))
    } else {
        json!({
            "code":"too_small","minimum":0,"type":"number","inclusive":true,
            "exact":false,"path":[key],
            "message":"Number must be greater than or equal to 0"
        })
    }
}

fn valid_public_env(value: &Value) -> bool {
    value.as_object().is_some_and(|values| {
        values.values().all(|binding| match binding {
            Value::String(_) => true,
            Value::Object(binding) => match binding.get("type").and_then(Value::as_str) {
                Some("plain") => binding.get("value").is_some_and(Value::is_string),
                Some("secret_ref") => {
                    binding
                        .get("secretId")
                        .and_then(Value::as_str)
                        .is_some_and(|id| id == js_trim(id) && uuid_like(id))
                        && binding.get("version").is_none_or(|version| {
                            version.as_str() == Some("latest")
                                || version.as_f64().is_some_and(|number| {
                                    number.is_finite() && number.fract() == 0.0 && number > 0.0
                                })
                        })
                }
                _ => false,
            },
            _ => false,
        })
    })
}

fn validate_public_adapter_config_schema(
    config: &serde_json::Map<String, Value>,
    issues: &mut Vec<Value>,
) {
    if config.get("env").is_some_and(|env| !valid_public_env(env)) {
        issues.push(json!({
            "code":"custom","path":["agentRuntimeConfig","env"],
            "message":"agentRuntimeConfig.env must be a map of valid env bindings"
        }));
    }
    let Some(fallbacks) = config.get("modelFallbacks") else {
        return;
    };
    let Some(fallbacks) = fallbacks.as_array() else {
        issues.push(json!({"code":"custom","path":["agentRuntimeConfig","modelFallbacks"],"message":"modelFallbacks must be an array"}));
        return;
    };
    for (index, fallback) in fallbacks.iter().enumerate() {
        let path = json!(["agentRuntimeConfig", "modelFallbacks", index]);
        if let Some(model) = fallback.as_str() {
            if model.trim().is_empty() {
                issues.push(json!({"code":"custom","path":path,"message":"modelFallbacks string entries must be non-empty"}));
            }
            continue;
        }
        let Some(record) = fallback.as_object() else {
            issues.push(json!({"code":"custom","path":path,"message":"modelFallbacks entries must be strings or runtime/model objects"}));
            continue;
        };
        if record
            .get("agentRuntimeType")
            .and_then(Value::as_str)
            .is_none_or(|runtime| runtime.trim().is_empty())
        {
            issues.push(json!({"code":"custom","path":["agentRuntimeConfig","modelFallbacks",index,"agentRuntimeType"],"message":"modelFallbacks entries must include agentRuntimeType"}));
        } else if record
            .get("agentRuntimeType")
            .and_then(Value::as_str)
            .is_some_and(|runtime| !PUBLIC_RUNTIME_TYPES.contains(&runtime))
        {
            issues.push(json!({"code":"custom","path":["agentRuntimeConfig","modelFallbacks",index,"agentRuntimeType"],"message":"modelFallbacks entries must include a valid agentRuntimeType"}));
        }
        if record
            .get("model")
            .and_then(Value::as_str)
            .is_none_or(|model| model.trim().is_empty())
        {
            issues.push(json!({"code":"custom","path":["agentRuntimeConfig","modelFallbacks",index,"model"],"message":"modelFallbacks entries must include model"}));
        }
        if let Some(nested) = record.get("config") {
            if let Some(nested) = nested.as_object() {
                if nested.get("env").is_some_and(|env| !valid_public_env(env)) {
                    issues.push(json!({"code":"custom","path":["agentRuntimeConfig","modelFallbacks",index,"config","env"],"message":"modelFallbacks entry config.env must be a map of valid env bindings"}));
                }
            } else {
                issues.push(json!({"code":"custom","path":["agentRuntimeConfig","modelFallbacks",index,"config"],"message":"modelFallbacks entry config must be an object"}));
            }
        }
    }
}

fn validate_create_model_format(agent_runtime_type: &str, config: &Value) -> Result<()> {
    let adapter = match agent_runtime_type {
        "opencode_local" => "OpenCode",
        "pi_local" => "Pi",
        _ => return Ok(()),
    };

    let model = config
        .get("model")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or_default();
    let mut parts = model.splitn(2, '/');
    let provider = parts.next().unwrap_or_default().trim();
    let model_id = parts.next().unwrap_or_default().trim();
    if provider.is_empty() || model_id.is_empty() {
        return Err(http(
            422,
            format!(
                "Invalid {agent_runtime_type} agentRuntimeConfig: {adapter} requires `agentRuntimeConfig.model` in provider/model format."
            ),
        ));
    }
    Ok(())
}

/// Validate the public Agent-create contract and translate it to the private
/// create command. Unknown request fields follow Zod's strip behavior; the
/// private `nodeOwned` preparation object is never accepted from a client.
pub(super) fn normalize_public_agent_create(input: Option<Value>) -> Result<Value> {
    let Some(Value::Object(source)) = input.as_ref() else {
        return Err(validation_error(vec![wrong(
            "object",
            input.as_ref(),
            json!([]),
        )]));
    };
    if let Some(seed) = source.get("seedOrganizationIntelligenceDefaults")
        && !seed.is_boolean()
    {
        return Err(validation_error(vec![wrong(
            "boolean",
            Some(seed),
            json!(["seedOrganizationIntelligenceDefaults"]),
        )]));
    }

    let mut public = serde_json::Map::new();
    for &key in CREATE_FIELDS {
        if let Some(value) = source.get(key) {
            public.insert(key.to_owned(), value.clone());
        }
    }
    if let Some(Value::Object(permissions)) = public.get_mut("permissions") {
        permissions.retain(|key, _| matches!(key.as_str(), "canCreateAgents" | "canManageSkills"));
    }
    let seed_intelligence_defaults = source
        .get("seedOrganizationIntelligenceDefaults")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    let icon = match source.get("icon") {
        None | Some(Value::Null) => None,
        Some(Value::String(value)) => {
            let value = js_trim(value);
            if value.is_empty() {
                None
            } else if is_public_icon_name(value) || super::writes::supported_avatar_icon(value) {
                Some(value.to_owned())
            } else {
                return Err(validation_error(vec![json!({
                    "code":"custom",
                    "path":["icon"],
                    "message":"Invalid input"
                })]));
            }
        }
        value => {
            return Err(validation_error(vec![wrong(
                "string",
                value,
                json!(["icon"]),
            )]));
        }
    };

    let mut config = config_or_default(&public, "agentRuntimeConfig")?;
    let runtime_type = public
        .get("agentRuntimeType")
        .and_then(Value::as_str)
        .unwrap_or("process");
    // Public API runtime types are the shared contract. Older Rust-private
    // records may still contain gemini_local, but it is not a public create
    // option in this version of @rudderhq/shared.
    if !PUBLIC_RUNTIME_TYPES.contains(&runtime_type) {
        return Err(validation_error(vec![enum_issue(
            "agentRuntimeType",
            PUBLIC_RUNTIME_TYPES,
        )]));
    }

    let managed_instructions = matches!(runtime_type, "claude_local" | "codex_local" | "cursor");
    let prompt_template = config
        .as_object_mut()
        .and_then(|object| object.remove("promptTemplate"));
    if prompt_template.is_some() && !managed_instructions {
        return Err(http(
            503,
            "Rust Agent create cannot prepare explicit instructions for this adapter",
        ));
    }
    if contains_explicit_instruction_config(&config) {
        return Err(http(
            503,
            "Rust Agent create cannot atomically prepare explicit instructions paths",
        ));
    }
    let runtime_probe_config = seed_intelligence_defaults.then(|| config.clone());
    strip_node_owned_runtime_keys(&mut config);
    public.insert("agentRuntimeConfig".to_owned(), config.clone());

    let mut node_owned = serde_json::Map::new();
    node_owned.insert("normalizedAgentRuntimeConfig".to_owned(), config);
    if let Some(icon) = icon {
        // The legacy helper accepts only uploaded, DiceBear, and Oreo values;
        // built-in icon names are valid schema input but resolve to a default.
        if super::writes::supported_avatar_icon(&icon) {
            node_owned.insert("avatarIcon".to_owned(), json!(icon));
        }
    }
    if managed_instructions {
        let prompt = prompt_template
            .as_ref()
            .and_then(Value::as_str)
            .unwrap_or_default();
        let bundle_role = public.get("role").map(role_for_bundle).unwrap_or("default");
        let files = super::instructions::default_create_bundle_files(bundle_role);
        let mut files = files;
        if !js_trim(prompt).is_empty() {
            files.insert("SOUL.md".to_owned(), prompt.to_owned());
        }
        node_owned.insert(
            "instructionsBundle".to_owned(),
            json!({"entryFile":"SOUL.md","files":files,"clearLegacyPromptTemplate":true}),
        );
    }
    if seed_intelligence_defaults {
        node_owned.insert("seedIntelligenceDefaults".to_owned(), Value::Bool(true));
        if let Some(runtime_probe_config) = runtime_probe_config {
            node_owned.insert("runtimeProbeConfig".to_owned(), runtime_probe_config);
        }
    }
    public.insert("nodeOwned".to_owned(), Value::Object(node_owned));
    let normalized = validate("create", Some(&Value::Object(public)))?;
    Ok(normalized)
}

fn role_for_bundle(value: &Value) -> &str {
    match value.as_str() {
        Some("ceo") => "ceo",
        _ => "default",
    }
}

fn is_public_icon_name(value: &str) -> bool {
    matches!(
        value,
        "bot"
            | "cpu"
            | "brain"
            | "zap"
            | "rocket"
            | "code"
            | "terminal"
            | "shield"
            | "eye"
            | "search"
            | "wrench"
            | "hammer"
            | "lightbulb"
            | "sparkles"
            | "star"
            | "heart"
            | "flame"
            | "bug"
            | "cog"
            | "database"
            | "globe"
            | "lock"
            | "mail"
            | "message-square"
            | "file-code"
            | "git-branch"
            | "package"
            | "puzzle"
            | "target"
            | "wand"
            | "atom"
            | "circuit-board"
            | "radar"
            | "swords"
            | "telescope"
            | "microscope"
            | "crown"
            | "gem"
            | "hexagon"
            | "pentagon"
            | "fingerprint"
    )
}

fn contains_explicit_instruction_config(value: &Value) -> bool {
    match value {
        Value::Array(values) => values.iter().any(contains_explicit_instruction_config),
        Value::Object(values) => values.iter().any(|(key, child)| {
            matches!(
                key.as_str(),
                "promptTemplate"
                    | "bootstrapPromptTemplate"
                    | "instructionsRootPath"
                    | "instructionsFilePath"
                    | "agentsMdPath"
                    | "instructionsEntryFile"
                    | "instructionsBundleMode"
            ) || contains_explicit_instruction_config(child)
        }),
        _ => false,
    }
}

fn strip_node_owned_runtime_keys(value: &mut Value) {
    match value {
        Value::Array(values) => values.iter_mut().for_each(strip_node_owned_runtime_keys),
        Value::Object(values) => {
            for key in [
                "promptTemplate",
                "bootstrapPromptTemplate",
                "instructionsFilePath",
                "instructionsRootPath",
                "instructionsEntryFile",
                "instructionsBundleMode",
                "agentsMdPath",
                "rudderBrowserEnabled",
                "rudderBrowserCapability",
                "rudderSkillSync",
                "paperclipSkillSync",
                "rudderRuntimeSkills",
                "paperclipRuntimeSkills",
                "workspaceStrategy",
                "workspaceRuntime",
                "cwd",
            ] {
                values.remove(key);
            }
            if let Some(fallbacks) = values.get_mut("modelFallbacks")
                && let Value::Array(fallbacks) = fallbacks
            {
                for fallback in fallbacks {
                    if let Some(config) = fallback.get_mut("config") {
                        strip_node_owned_runtime_keys(config);
                    }
                }
            }
        }
        _ => {}
    }
}

fn validation_error(issues: Vec<Value>) -> AgentCoreError {
    AgentCoreError::Http(400, "Validation error".into(), Some(json!(issues)))
}

fn intelligence_constraint(message: &str) -> AgentCoreError {
    http(
        422,
        format!("Invalid nodeOwned.intelligenceDefaults: {message}"),
    )
}

fn unsupported_field(field: &str) -> AgentCoreError {
    http(
        422,
        format!("Agent create field '{field}' is not owned by the Rust authority"),
    )
}

fn secret_like_key(key: &str) -> bool {
    let normalized = key.to_ascii_lowercase().replace(['-', '_'], "");
    [
        "apikey",
        "accesstoken",
        "authorization",
        "bearer",
        "secret",
        "passwd",
        "password",
        "credential",
        "jwt",
        "privatekey",
        "cookie",
        "connectionstring",
    ]
    .iter()
    .any(|needle| normalized.contains(needle))
}

fn node_owned_runtime_key(key: &str) -> bool {
    matches!(
        key,
        "rudderSkillSync"
            | "paperclipSkillSync"
            | "rudderRuntimeSkills"
            | "paperclipRuntimeSkills"
            | "instructionsFilePath"
            | "agentsMdPath"
            | "instructionsBundleMode"
            | "instructionsRootPath"
            | "instructionsEntryFile"
            | "promptTemplate"
            | "bootstrapPromptTemplate"
    )
}

fn env_key(key: &str) -> bool {
    let mut chars = key.chars();
    matches!(chars.next(), Some(c) if c == '_' || c.is_ascii_alphabetic())
        && chars.all(|c| c == '_' || c.is_ascii_alphanumeric())
}

fn instruction_relative_path(value: &str) -> bool {
    let value = value.replace('\\', "/");
    value.len() <= MAX_INSTRUCTION_PATH_BYTES
        && !value.is_empty()
        && !value.starts_with('/')
        && value.split('/').all(|part| {
            !part.is_empty()
                && part != "."
                && part != ".."
                && !part.contains(':')
                && !part.chars().any(char::is_control)
        })
}

fn normalized_env_binding(value: &Value, path: &str) -> Result<Value> {
    match value {
        Value::String(value) => Ok(json!({"type":"plain","value":value})),
        Value::Object(object) => {
            let kind = object.get("type").and_then(Value::as_str);
            match kind {
                Some("plain") => {
                    if object
                        .keys()
                        .any(|key| !matches!(key.as_str(), "type" | "value"))
                        || !object.get("value").is_some_and(Value::is_string)
                    {
                        return Err(unsupported_field(path));
                    }
                    Ok(json!({"type":"plain","value":object["value"]}))
                }
                Some("secret_ref") => {
                    if object
                        .keys()
                        .any(|key| !matches!(key.as_str(), "type" | "secretId" | "version"))
                        || !object
                            .get("secretId")
                            .is_some_and(|value| value.as_str().is_some_and(uuid_like))
                    {
                        return Err(unsupported_field(path));
                    }
                    let version = match object.get("version") {
                        None => json!("latest"),
                        Some(Value::String(value)) if value == "latest" => json!("latest"),
                        Some(Value::Number(value))
                            if value.as_u64().is_some_and(|value| value > 0) =>
                        {
                            Value::Number(value.clone())
                        }
                        _ => return Err(unsupported_field(path)),
                    };
                    Ok(json!({"type":"secret_ref","secretId":object["secretId"],"version":version}))
                }
                _ => Err(unsupported_field(path)),
            }
        }
        _ => Err(unsupported_field(path)),
    }
}

fn validate_env(value: &Value, path: &str) -> Result<Value> {
    let Some(object) = value.as_object() else {
        return Err(unsupported_field(path));
    };
    let mut output = serde_json::Map::new();
    for (key, value) in object {
        if !env_key(key) {
            return Err(unsupported_field(&format!("{path}.{key}")));
        }
        output.insert(
            key.clone(),
            normalized_env_binding(value, &format!("{path}.{key}"))?,
        );
    }
    Ok(Value::Object(output))
}

fn valid_runtime_type(value: &str) -> bool {
    value == "gemini_local" || PUBLIC_RUNTIME_TYPES.contains(&value)
}

fn validate_model_fallbacks(value: &Value, path: &str) -> Result<()> {
    let Some(fallbacks) = value.as_array() else {
        return Err(unsupported_field(path));
    };
    for (index, fallback) in fallbacks.iter().enumerate() {
        let item_path = format!("{path}[{index}]");
        if let Some(model) = fallback.as_str() {
            if model.trim().is_empty() {
                return Err(unsupported_field(&item_path));
            }
            continue;
        }
        let Some(record) = fallback.as_object() else {
            return Err(unsupported_field(&item_path));
        };
        let runtime = record
            .get("agentRuntimeType")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .filter(|value| valid_runtime_type(value))
            .ok_or_else(|| unsupported_field(&format!("{item_path}.agentRuntimeType")))?;
        let _ = runtime;
        if record
            .get("model")
            .and_then(Value::as_str)
            .is_none_or(|value| value.trim().is_empty())
        {
            return Err(unsupported_field(&format!("{item_path}.model")));
        }
        if let Some(config) = record.get("config") {
            if !config.is_object() {
                return Err(unsupported_field(&format!("{item_path}.config")));
            }
            reject_secret_like(config, &format!("{item_path}.config"))?;
            if let Some(env) = config.get("env") {
                validate_env(env, &format!("{item_path}.config.env"))?;
            }
        }
    }
    Ok(())
}

fn reject_secret_like(value: &Value, path: &str) -> Result<()> {
    check_runtime_keys(value, path, false)
}

fn check_runtime_keys(value: &Value, path: &str, allow_device_key: bool) -> Result<()> {
    if let Some(array) = value.as_array() {
        for (index, child) in array.iter().enumerate() {
            reject_secret_like(child, &format!("{path}[{index}]"))?;
        }
        return Ok(());
    }
    let Some(object) = value.as_object() else {
        return Ok(());
    };
    for (key, child) in object {
        let child_path = if path.is_empty() {
            key.to_owned()
        } else {
            format!("{path}.{key}")
        };
        let device_key = allow_device_key && key == "devicePrivateKeyPem";
        if (secret_like_key(key) && !device_key) || node_owned_runtime_key(key) {
            return Err(unsupported_field(&child_path));
        }
        match key.as_str() {
            "env" => {
                validate_env(child, &child_path)?;
            }
            "modelFallbacks" => validate_model_fallbacks(child, &child_path)?,
            _ => reject_secret_like(child, &child_path)?,
        }
    }
    Ok(())
}

/// Apply the runtime defaults used by the public create route. The old private
/// bridge retains its compatibility bypass default; the public Rust path omits
/// that legacy Node default in the same way as the existing Rust cutover.
pub(super) fn apply_create_defaults(
    runtime_type: &str,
    config: &mut Value,
    public_agent_create: bool,
) -> Result<()> {
    apply_runtime_defaults(runtime_type, config, public_agent_create, true)
}

pub(super) fn apply_update_defaults(runtime_type: &str, config: &mut Value) -> Result<()> {
    apply_runtime_defaults(runtime_type, config, true, false)
}

fn apply_runtime_defaults(
    runtime_type: &str,
    config: &mut Value,
    public_agent_create: bool,
    creating: bool,
) -> Result<()> {
    const NEW_CODEX_MODEL: &str = "gpt-6.2-sol";
    let Some(object) = config.as_object_mut() else {
        return Err(unsupported_field("agentRuntimeConfig"));
    };
    // The compatibility bridge keeps the operator profile default. Public
    // create and update default to true unless either key is explicitly set.
    if runtime_type == "codex_local"
        && ![
            "dangerouslyBypassApprovalsAndSandbox",
            "dangerouslyBypassSandbox",
        ]
        .iter()
        .any(|key| object.get(*key).is_some_and(Value::is_boolean))
    {
        let bypass = public_agent_create
            || object.get("profileId").and_then(Value::as_str) != Some("operator-default");
        object.insert(
            "dangerouslyBypassApprovalsAndSandbox".to_owned(),
            json!(bypass),
        );
    }
    if !public_agent_create {
        return Ok(());
    }
    match runtime_type {
        "codex_local" => {
            if object
                .get("model")
                .and_then(Value::as_str)
                .is_none_or(|value| value.trim().is_empty())
            {
                let model = if creating {
                    NEW_CODEX_MODEL
                } else {
                    "gpt-5.6-luna"
                };
                object.insert("model".to_owned(), json!(model));
            }
            let has_reasoning_effort =
                ["modelReasoningEffort", "reasoningEffort"]
                    .iter()
                    .any(|key| {
                        object
                            .get(*key)
                            .and_then(Value::as_str)
                            .is_some_and(|value| !value.trim().is_empty())
                    });
            if !has_reasoning_effort {
                let effort = if creating
                    && object.get("model").and_then(Value::as_str).map(str::trim)
                        == Some(NEW_CODEX_MODEL)
                {
                    "high"
                } else {
                    "medium"
                };
                object.insert("modelReasoningEffort".to_owned(), json!(effort));
            }
            if !object.get("search").is_some_and(Value::is_boolean) {
                object.insert("search".to_owned(), json!(true));
            }
        }
        "cursor" => {
            if object
                .get("model")
                .and_then(Value::as_str)
                .is_none_or(|value| value.trim().is_empty())
            {
                object.insert("model".to_owned(), json!("auto"));
            }
        }
        "openclaw_gateway" => {
            let disable_device_auth =
                parse_boolean_like(object.get("disableDeviceAuth")) == Some(true);
            let has_device_key = object
                .get("devicePrivateKeyPem")
                .and_then(Value::as_str)
                .is_some_and(|value| !value.trim().is_empty());
            if !disable_device_auth && !has_device_key {
                object.insert(
                    "devicePrivateKeyPem".to_owned(),
                    json!(generate_ed25519_private_key_pem()?),
                );
            }
        }
        _ => {}
    }
    Ok(())
}

fn parse_boolean_like(value: Option<&Value>) -> Option<bool> {
    match value? {
        Value::Bool(value) => Some(*value),
        Value::Number(value) if value.as_f64() == Some(1.0) => Some(true),
        Value::Number(value) if value.as_f64() == Some(0.0) => Some(false),
        Value::String(value) => match value.trim().to_ascii_lowercase().as_str() {
            "true" | "1" | "yes" | "on" => Some(true),
            "false" | "0" | "no" | "off" => Some(false),
            _ => None,
        },
        _ => None,
    }
}

fn generate_ed25519_private_key_pem() -> Result<String> {
    let pkcs8 = ring::signature::Ed25519KeyPair::generate_pkcs8(&ring::rand::SystemRandom::new())
        .map_err(|_| http(503, "Secure randomness is unavailable"))?;
    let encoded = STANDARD.encode(pkcs8.as_ref());
    let wrapped = encoded
        .as_bytes()
        .chunks(64)
        .map(|line| std::str::from_utf8(line).expect("base64 is ASCII"))
        .collect::<Vec<_>>()
        .join("\n");
    Ok(format!(
        "-----BEGIN PRIVATE KEY-----\n{wrapped}\n-----END PRIVATE KEY-----\n"
    ))
}

fn type_error(expected: &str, value: Option<&Value>, path: &[&str]) -> AgentCoreError {
    validation_error(vec![wrong(expected, value, json!(path))])
}

fn config_or_default(object: &Map<String, Value>, key: &str) -> Result<Value> {
    match object.get(key) {
        None => Ok(json!({})),
        Some(value) if value.is_object() => Ok(value.clone()),
        value => Err(type_error("object", value, &[key])),
    }
}

fn boolean_or(value: Option<&Value>, default: bool, path: &[&str]) -> Result<bool> {
    match value {
        None => Ok(default),
        Some(Value::Bool(value)) => Ok(*value),
        value => Err(type_error("boolean", value, path)),
    }
}

fn create_budget(value: Option<&Value>) -> Result<i64> {
    let Some(Value::Number(number)) = value else {
        return if value.is_none() {
            Ok(0)
        } else {
            Err(type_error("number", value, &["budgetMonthlyCents"]))
        };
    };
    let number = number
        .as_f64()
        .filter(|n| n.is_finite() && n.fract() == 0.0)
        .ok_or_else(|| type_error("integer", value, &["budgetMonthlyCents"]))?;
    if number < 0.0 {
        return Err(validation_error(vec![json!({
            "code":"too_small", "minimum":0, "type":"number", "inclusive":true,
            "exact":false, "path":["budgetMonthlyCents"],
            "message":"Number must be greater than or equal to 0"
        })]));
    }
    if number > i32::MAX as f64 {
        return Err(validation_error(vec![json!({
            "code":"too_big", "maximum": i32::MAX, "type":"number", "inclusive":true,
            "exact":false, "path":["budgetMonthlyCents"],
            "message":"Number must be less than or equal to 2147483647"
        })]));
    }
    Ok(number as i64)
}

fn create_permissions(value: Option<&Value>) -> Result<AgentCreatePermissions> {
    let key = |name: &str| {
        boolean_or(
            value.and_then(|v| v.get(name)),
            true,
            &["permissions", name],
        )
    };
    if let Some(value) = value {
        let values = value
            .as_object()
            .ok_or_else(|| type_error("object", Some(value), &["permissions"]))?;
        if let Some(key) = values
            .keys()
            .find(|key| !matches!(key.as_str(), "canCreateAgents" | "canManageSkills"))
        {
            return Err(unsupported_field(key));
        }
    }
    Ok(AgentCreatePermissions {
        can_create_agents: key("canCreateAgents")?,
        can_manage_skills: key("canManageSkills")?,
    })
}

pub(super) fn parse_create(value: &Value) -> Result<AgentCreateRequest> {
    let object = value
        .as_object()
        .ok_or_else(|| type_error("object", Some(value), &[]))?;
    for key in object.keys() {
        if key != "nodeOwned" && !CREATE_FIELDS.contains(&key.as_str()) {
            return Err(unsupported_field(key));
        }
    }
    let name = match object.get("name") {
        None => None,
        Some(Value::String(value)) => Some(value.trim())
            .filter(|s| !s.is_empty())
            .map(str::to_owned),
        value => return Err(type_error("string", value, &["name"])),
    };
    let role = string_or_default(object.get("role"), "general", "role")?;
    if !ROLES.contains(&role.as_str()) {
        return Err(validation_error(vec![enum_issue("role", ROLES)]));
    }
    let title = optional_nullable_string(object.get("title"), &["title"])?;
    let capabilities = optional_nullable_string(object.get("capabilities"), &["capabilities"])?;
    let agent_runtime_type = string_or_default(
        object.get("agentRuntimeType"),
        "process",
        "agentRuntimeType",
    )?;
    if !valid_runtime_type(&agent_runtime_type) {
        return Err(validation_error(vec![json!({
            "code":"invalid_enum_value", "path":["agentRuntimeType"],
            "message":"Invalid enum value"
        })]));
    }
    let agent_runtime_config = config_or_default(object, "agentRuntimeConfig")?;
    validate_create_model_format(&agent_runtime_type, &agent_runtime_config)?;
    check_runtime_keys(
        &agent_runtime_config,
        "agentRuntimeConfig",
        agent_runtime_type == "openclaw_gateway",
    )?;
    let runtime_config = config_or_default(object, "runtimeConfig")?;
    reject_secret_like(&runtime_config, "runtimeConfig")?;
    let budget_monthly_cents = create_budget(object.get("budgetMonthlyCents"))?;
    let permissions = create_permissions(object.get("permissions"))?;
    let metadata = match object.get("metadata") {
        None | Some(Value::Null) => None,
        Some(value) if value.is_object() => Some(value.clone()),
        value => return Err(type_error("object", value, &["metadata"])),
    };
    let desired_skills = match object.get("desiredSkills") {
        None => Vec::new(),
        Some(Value::Array(values)) => values
            .iter()
            .enumerate()
            .map(|(index, value)| match value {
                Value::String(value) if value.is_empty() => Err(validation_error(vec![json!({
                    "code":"too_small", "minimum":1, "type":"string", "inclusive":true,
                    "exact":false, "path":["desiredSkills", index],
                    "message":"String must contain at least 1 character(s)"
                })])),
                Value::String(value) => Ok(value.clone()),
                other => Err(validation_error(vec![wrong(
                    "string",
                    Some(other),
                    json!(["desiredSkills", index]),
                )])),
            })
            .collect::<Result<Vec<_>>>()?
            .into_iter()
            .map(|value| js_trim(&value).to_owned())
            .filter(|value| !value.is_empty())
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect(),
        value => return Err(type_error("array", value, &["desiredSkills"])),
    };
    let node_owned = object.get("nodeOwned").map(parse_node_owned).transpose()?;
    Ok(AgentCreateRequest {
        name,
        role,
        title,
        capabilities,
        agent_runtime_type,
        agent_runtime_config,
        runtime_config,
        budget_monthly_cents,
        permissions,
        metadata,
        desired_skills,
        node_owned,
    })
}

fn parse_node_owned(value: &Value) -> Result<AgentCreateNodeOwned> {
    let node = value
        .as_object()
        .ok_or_else(|| type_error("object", Some(value), &["nodeOwned"]))?;
    let config = node.get("normalizedAgentRuntimeConfig");
    let config = config.filter(|value| value.is_object()).ok_or_else(|| {
        type_error(
            "object",
            config,
            &["nodeOwned", "normalizedAgentRuntimeConfig"],
        )
    })?;
    reject_secret_like(config, "nodeOwned.normalizedAgentRuntimeConfig")?;
    let runtime_probe_config = match node.get("runtimeProbeConfig") {
        None => None,
        Some(value) if value.is_object() => Some(value.clone()),
        value => {
            return Err(type_error(
                "object",
                value,
                &["nodeOwned", "runtimeProbeConfig"],
            ));
        }
    };
    if node.keys().any(|key| {
        !matches!(
            key.as_str(),
            "normalizedAgentRuntimeConfig"
                | "runtimeProbeConfig"
                | "instructionsBundle"
                | "avatarIcon"
                | "intelligenceDefaults"
                | "seedIntelligenceDefaults"
        )
    }) {
        return Err(unsupported_field("nodeOwned"));
    }
    let instructions_bundle = node
        .get("instructionsBundle")
        .filter(|v| !v.is_null())
        .map(parse_instructions_bundle)
        .transpose()?;
    let avatar_icon =
        optional_nullable_string(node.get("avatarIcon"), &["nodeOwned", "avatarIcon"])?
            .map(|icon| icon.trim().to_owned());
    let seed_intelligence_defaults = boolean_or(
        node.get("seedIntelligenceDefaults"),
        false,
        &["nodeOwned", "seedIntelligenceDefaults"],
    )?;
    let intelligence_defaults = node
        .get("intelligenceDefaults")
        .filter(|v| !v.is_null())
        .map(parse_intelligence_defaults)
        .transpose()?;
    Ok(AgentCreateNodeOwned {
        normalized_agent_runtime_config: config.clone(),
        runtime_probe_config,
        instructions_bundle,
        avatar_icon,
        intelligence_defaults,
        seed_intelligence_defaults,
    })
}

fn parse_instructions_bundle(value: &Value) -> Result<AgentCreateInstructionsBundle> {
    const FILES: &str = "nodeOwned.instructionsBundle.files";
    let bundle = value
        .as_object()
        .ok_or_else(|| type_error("object", Some(value), &["nodeOwned", "instructionsBundle"]))?;
    if bundle.keys().any(|key| {
        !matches!(
            key.as_str(),
            "entryFile" | "files" | "clearLegacyPromptTemplate"
        )
    }) {
        return Err(unsupported_field("nodeOwned.instructionsBundle"));
    }
    let entry = bundle.get("entryFile");
    let entry = entry
        .and_then(Value::as_str)
        .ok_or_else(|| {
            type_error(
                "string",
                entry,
                &["nodeOwned", "instructionsBundle", "entryFile"],
            )
        })?
        .trim();
    if !instruction_relative_path(entry) {
        return Err(unsupported_field("nodeOwned.instructionsBundle.entryFile"));
    }
    let entry_file = entry.replace('\\', "/");
    let files = bundle.get("files");
    let files = files.and_then(Value::as_object).ok_or_else(|| {
        type_error(
            "object",
            files,
            &["nodeOwned", "instructionsBundle", "files"],
        )
    })?;
    if files.len() > MAX_INSTRUCTION_FILES {
        return Err(unsupported_field(FILES));
    }
    let mut output = BTreeMap::new();
    let mut casefolded = BTreeSet::from([entry_file.to_lowercase()]);
    let mut total = entry_file.len();
    for (path, value) in files {
        let invalid_path = || unsupported_field(&format!("{FILES}.{path}"));
        if !instruction_relative_path(path) {
            return Err(invalid_path());
        }
        let normalized = path.replace('\\', "/");
        if !casefolded.insert(normalized.to_lowercase()) && normalized != entry_file {
            return Err(invalid_path());
        }
        let body = value.as_str().ok_or_else(|| {
            type_error(
                "string",
                Some(value),
                &["nodeOwned", "instructionsBundle", "files", path],
            )
        })?;
        if body.len() > MAX_INSTRUCTION_FILE_BYTES {
            return Err(invalid_path());
        }
        total = total
            .saturating_add(normalized.len())
            .saturating_add(body.len());
        if total > MAX_INSTRUCTION_BUNDLE_BYTES {
            return Err(unsupported_field(FILES));
        }
        if output.insert(normalized, body.to_owned()).is_some() {
            return Err(invalid_path());
        }
    }
    let clear_legacy_prompt_template = boolean_or(
        bundle.get("clearLegacyPromptTemplate"),
        false,
        &[
            "nodeOwned",
            "instructionsBundle",
            "clearLegacyPromptTemplate",
        ],
    )?;
    Ok(AgentCreateInstructionsBundle {
        entry_file,
        files: output,
        clear_legacy_prompt_template,
    })
}

fn parse_intelligence_defaults(value: &Value) -> Result<AgentCreateIntelligenceDefaults> {
    let defaults = value.as_object().ok_or_else(|| {
        type_error(
            "object",
            Some(value),
            &["nodeOwned", "intelligenceDefaults"],
        )
    })?;
    if defaults.keys().any(|key| {
        !matches!(
            key.as_str(),
            "seed" | "status" | "lastError" | "lastVerifiedAt"
        )
    }) {
        return Err(unsupported_field("nodeOwned.intelligenceDefaults"));
    }
    let seed = boolean_or(
        defaults.get("seed"),
        true,
        &["nodeOwned", "intelligenceDefaults", "seed"],
    )?;
    let status = match defaults.get("status") {
        None => "disabled".to_owned(),
        Some(Value::String(value))
            if matches!(value.as_str(), "disabled" | "configured" | "invalid") =>
        {
            value.clone()
        }
        _ => {
            return Err(validation_error(vec![json!({
                "code":"invalid_enum_value",
                "options":["disabled","configured","invalid"],
                "path":["nodeOwned","intelligenceDefaults","status"],
                "message":"Invalid enum value"
            })]));
        }
    };
    let text = |key: &str| {
        optional_nullable_string(
            defaults.get(key),
            &["nodeOwned", "intelligenceDefaults", key],
        )
    };
    let last_error = text("lastError")?;
    if last_error
        .as_ref()
        .is_some_and(|value| value.len() > MAX_INTELLIGENCE_LAST_ERROR_BYTES)
    {
        return Err(intelligence_constraint(
            "lastError must be at most 2048 bytes",
        ));
    }
    let last_verified_at = text("lastVerifiedAt")?;
    if last_verified_at.as_ref().is_some_and(|value| {
        time::OffsetDateTime::parse(value, &time::format_description::well_known::Rfc3339).is_err()
    }) {
        return Err(intelligence_constraint(
            "lastVerifiedAt must be an RFC3339 timestamp",
        ));
    }
    match status.as_str() {
        "disabled" if last_error.is_some() || last_verified_at.is_some() => {
            return Err(intelligence_constraint(
                "disabled status cannot include lastError or lastVerifiedAt",
            ));
        }
        "configured" => {
            if last_error.is_some() {
                return Err(intelligence_constraint(
                    "configured status cannot include lastError",
                ));
            }
            if last_verified_at.is_none() {
                return Err(intelligence_constraint(
                    "configured status requires lastVerifiedAt",
                ));
            }
        }
        "invalid" => {
            if last_error
                .as_deref()
                .is_none_or(|value| value.trim().is_empty())
            {
                return Err(intelligence_constraint(
                    "invalid status requires a non-empty lastError",
                ));
            }
            if last_verified_at.is_some() {
                return Err(intelligence_constraint(
                    "invalid status cannot include lastVerifiedAt",
                ));
            }
        }
        _ => {}
    }

    Ok(AgentCreateIntelligenceDefaults {
        seed,
        status,
        last_error,
        last_verified_at,
    })
}

fn string_or_default(value: Option<&Value>, default: &str, key: &str) -> Result<String> {
    match value {
        None => Ok(default.to_owned()),
        Some(Value::String(value)) if !value.is_empty() => Ok(value.clone()),
        value => Err(validation_error(vec![wrong("string", value, json!([key]))])),
    }
}

fn optional_nullable_string(value: Option<&Value>, path: &[&str]) -> Result<Option<String>> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) => Ok(Some(value.clone())),
        value => Err(type_error("string", value, path)),
    }
}

fn sensitive_env_key(key: &str) -> bool {
    let normalized = key.to_ascii_lowercase().replace(['-', '_'], "");
    [
        "apikey",
        "accesstoken",
        "auth",
        "authorization",
        "bearer",
        "secret",
        "passwd",
        "password",
        "credential",
        "jwt",
        "privatekey",
        "cookie",
        "connectionstring",
    ]
    .iter()
    .any(|needle| normalized.contains(needle))
}

fn strict_secrets_enabled() -> bool {
    env::var("RUDDER_SECRETS_STRICT_MODE")
        .ok()
        .is_some_and(|value| value.trim().eq_ignore_ascii_case("true"))
}

fn validate_plain_env(key: &str, value: &str, strict: bool) -> Result<()> {
    if strict && sensitive_env_key(key) && !value.trim().is_empty() {
        return Err(http(
            422,
            format!("Strict secret mode requires secret references for sensitive key: {key}"),
        ));
    }
    if value == "***REDACTED***" {
        return Err(http(
            422,
            format!("Refusing to persist redacted placeholder for key: {key}"),
        ));
    }
    Ok(())
}

async fn normalize_env(tx: &mut Tx<'_>, org: &str, value: &Value) -> Result<Value> {
    let validated = validate_env(value, "agentRuntimeConfig.env")?;
    let Some(object) = validated.as_object() else {
        return Err(unsupported_field("agentRuntimeConfig.env"));
    };
    let strict = strict_secrets_enabled();
    for (key, binding) in object {
        match binding.get("type").and_then(Value::as_str) {
            Some("plain") => {
                let value = binding["value"].as_str().unwrap_or_default();
                validate_plain_env(key, value, strict)?;
            }
            Some("secret_ref") => {
                let secret_id = binding["secretId"].as_str().unwrap_or_default();
                let exists = sqlx::query_scalar::<_, bool>(
                    "SELECT EXISTS(SELECT 1 FROM organization_secrets WHERE id=$1::uuid AND org_id=$2::uuid AND purpose='user_managed')",
                )
                .bind(secret_id)
                .bind(org)
                .fetch_one(&mut **tx)
                .await?;
                if !exists {
                    return Err(http(
                        422,
                        format!("Secret must belong to same organization: {secret_id}"),
                    ));
                }
            }
            _ => return Err(unsupported_field(&format!("agentRuntimeConfig.env.{key}"))),
        }
    }
    Ok(validated)
}

#[derive(Clone, Copy)]
enum ConfigWrite {
    Create,
    Update,
}

/// Apply the Node secrets service's persistence normalization while the Agent
/// create transaction is open. This deliberately resolves only references and
/// never decrypts or persists provider material.
pub(super) async fn normalize_runtime_config(
    tx: &mut Tx<'_>,
    org: &str,
    config: &Value,
) -> Result<Value> {
    normalize_config(tx, org, config, ConfigWrite::Create).await
}

/// Match the Node PATCH secret-normalization path. Unlike the create command,
/// PATCH accepts arbitrary runtime config keys and validates only the shared
/// public env/model-fallback schema before normalizing env bindings.
pub(super) async fn normalize_update_runtime_config(
    tx: &mut Tx<'_>,
    org: &str,
    config: &Value,
) -> Result<Value> {
    normalize_config(tx, org, config, ConfigWrite::Update).await
}

async fn normalize_config(
    tx: &mut Tx<'_>,
    org: &str,
    config: &Value,
    mode: ConfigWrite,
) -> Result<Value> {
    let mut normalized = config
        .as_object()
        .ok_or_else(|| match mode {
            ConfigWrite::Create => unsupported_field("agentRuntimeConfig"),
            ConfigWrite::Update => http(422, "agentRuntimeConfig must be an object"),
        })?
        .clone();
    if let Some(env) = normalized.get_mut("env") {
        *env = match mode {
            ConfigWrite::Create => normalize_env(tx, org, env).await?,
            ConfigWrite::Update => normalize_update_env(tx, org, env).await?,
        };
    }
    if let Some(fallbacks) = normalized.get_mut("modelFallbacks") {
        if matches!(mode, ConfigWrite::Create) {
            validate_model_fallbacks(fallbacks, "agentRuntimeConfig.modelFallbacks")?;
        }
        if let Some(fallbacks) = fallbacks.as_array_mut() {
            // String model names are a valid Node fallback shorthand.
            for fallback in fallbacks {
                if let Some(config) = fallback.get_mut("config") {
                    *config = Box::pin(normalize_config(tx, org, config, mode)).await?;
                }
            }
        }
    }
    Ok(Value::Object(normalized))
}

async fn normalize_update_env(tx: &mut Tx<'_>, org: &str, value: &Value) -> Result<Value> {
    let Some(bindings) = value.as_object() else {
        return Err(http(422, "agentRuntimeConfig.env must be an object"));
    };
    let strict = strict_secrets_enabled();
    let mut normalized = Map::new();
    for (key, binding) in bindings {
        if !env_key(key) {
            return Err(http(
                422,
                format!("Invalid environment variable name: {key}"),
            ));
        }
        let invalid = || http(422, format!("Invalid environment binding for key: {key}"));
        let plain = match binding {
            Value::String(value) => Some(value.as_str()),
            Value::Object(object)
                if object.get("type").and_then(Value::as_str) == Some("plain") =>
            {
                Some(
                    object
                        .get("value")
                        .and_then(Value::as_str)
                        .ok_or_else(invalid)?,
                )
            }
            _ => None,
        };
        if let Some(value) = plain {
            validate_plain_env(key, value, strict)?;
            normalized.insert(key.clone(), json!({"type":"plain","value":value}));
            continue;
        }
        if binding.get("type").and_then(Value::as_str) != Some("secret_ref") {
            return Err(invalid());
        }
        let secret_id = binding
            .get("secretId")
            .and_then(Value::as_str)
            .filter(|value| uuid_like(value))
            .ok_or_else(invalid)?;
        let version = match binding.get("version") {
            None => json!("latest"),
            Some(value)
                if value.as_str() == Some("latest")
                    || value
                        .as_f64()
                        .is_some_and(|n| n.is_finite() && n.fract() == 0.0 && n > 0.0) =>
            {
                value.clone()
            }
            _ => return Err(invalid()),
        };
        let secret = sqlx::query_as::<_, (String, String)>(
            "SELECT org_id::text,purpose FROM organization_secrets WHERE id=$1::uuid",
        )
        .bind(secret_id)
        .fetch_optional(&mut **tx)
        .await?;
        let Some((secret_org, _purpose)) = secret.filter(|(_, purpose)| purpose == "user_managed")
        else {
            return Err(http(404, "Secret not found"));
        };
        if secret_org != org {
            return Err(http(422, "Secret must belong to same organization"));
        }
        normalized.insert(
            key.clone(),
            json!({"type":"secret_ref","secretId":secret_id,"version":version}),
        );
    }
    Ok(Value::Object(normalized))
}

/// This is also a response boundary: malformed persisted settings produce the
/// same Zod error response as summarizeAgentIntegration, with unknown keys stripped.
pub(super) fn integration_settings(value: &Value) -> Result<Value> {
    let mut issues = Vec::new();
    if value.is_null() {
        return Ok(json!({}));
    }
    let Some(object) = value.as_object() else {
        return Err(validation_error(vec![wrong(
            "object",
            Some(value),
            json!([]),
        )]));
    };
    let Some(feishu) = object.get("feishu") else {
        return Ok(json!({}));
    };
    let Some(feishu) = feishu.as_object() else {
        return Err(validation_error(vec![wrong(
            "object",
            Some(feishu),
            json!(["feishu"]),
        )]));
    };
    let mut output = json!({});
    for key in [
        "dailySessionRolloverEnabled",
        "dailySessionRolloverHours",
        "dailySessionRolloverNotifyFeishu",
    ] {
        let value = feishu.get(key);
        let path = json!(["feishu", key]);
        if key != "dailySessionRolloverHours" {
            match value {
                None => output[key] = json!(true),
                Some(Value::Bool(v)) => output[key] = json!(v),
                value => issues.push(wrong("boolean", value, path)),
            }
        } else {
            match value {
                None => output[key] = json!(24),
                Some(Value::Number(n)) => {
                    let n = n.as_f64().unwrap_or(f64::NAN);
                    if n.fract() != 0.0 {
                        issues.push(json!({"code":"invalid_type","expected":"integer","received":"float","message":"Expected integer, received float","path":path}));
                    }
                    if n < 1.0 {
                        issues.push(json!({"code":"too_small","minimum":1,"type":"number","inclusive":true,"exact":false,"message":"Number must be greater than or equal to 1","path":path}));
                    }
                    if n > 168.0 {
                        issues.push(json!({"code":"too_big","maximum":168,"type":"number","inclusive":true,"exact":false,"message":"Number must be less than or equal to 168","path":path}));
                    }
                    output[key] = value.cloned().unwrap_or(Value::Null);
                }
                value => issues.push(wrong("number", value, path)),
            }
        }
    }
    if issues.is_empty() {
        Ok(json!({"feishu":output}))
    } else {
        Err(validation_error(issues))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn codex_create_defaults_inherit_operator_policy_and_preserve_explicit_flags() {
        for (mut config, expected) in [
            (json!({"profileId":"operator-default"}), Some(false)),
            (json!({"profileId":"default"}), Some(true)),
            (json!({}), Some(true)),
            (
                json!({"profileId":"operator-default","dangerouslyBypassApprovalsAndSandbox":true}),
                Some(true),
            ),
            (
                json!({"profileId":"default","dangerouslyBypassApprovalsAndSandbox":false}),
                Some(false),
            ),
            (
                json!({"profileId":"operator-default","dangerouslyBypassSandbox":false}),
                None,
            ),
        ] {
            apply_create_defaults("codex_local", &mut config, false).unwrap();
            assert_eq!(
                config["dangerouslyBypassApprovalsAndSandbox"].as_bool(),
                expected
            );
        }
        let mut other_runtime = json!({"profileId":"operator-default"});
        apply_create_defaults("hermes_local", &mut other_runtime, false).unwrap();
        assert_eq!(other_runtime, json!({"profileId":"operator-default"}));
    }

    #[test]
    fn public_codex_create_matches_node_bypass_defaults_and_preserves_explicit_flags() {
        for (mut config, expected) in [
            (json!({"profileId":"operator-default"}), Some(true)),
            (json!({"profileId":"default"}), Some(true)),
            (json!({}), Some(true)),
            (
                json!({"profileId":"operator-default","dangerouslyBypassApprovalsAndSandbox":false}),
                Some(false),
            ),
            (
                json!({"profileId":"default","dangerouslyBypassApprovalsAndSandbox":true}),
                Some(true),
            ),
            (
                json!({"profileId":"operator-default","dangerouslyBypassSandbox":false}),
                None,
            ),
        ] {
            apply_create_defaults("codex_local", &mut config, true).unwrap();
            assert_eq!(
                config["dangerouslyBypassApprovalsAndSandbox"].as_bool(),
                expected
            );
        }

        let mut config = json!({"profileId":"operator-default"});
        apply_create_defaults("codex_local", &mut config, true).unwrap();
        assert_eq!(config["model"], "gpt-6.2-sol");
        assert_eq!(config["modelReasoningEffort"], "high");
        assert_eq!(config["search"], true);

        let mut cursor = json!({});
        apply_create_defaults("cursor", &mut cursor, true).unwrap();
        assert_eq!(cursor["model"], "auto");
    }

    #[test]
    fn public_agent_create_normalizes_public_schema_and_strips_unknown_fields() {
        let normalized = normalize_public_agent_create(Some(json!({
            "name":"  Native Agent  ",
            "role":"engineer",
            "permissions":{"canCreateAgents":false,"unknown":true},
            "agentRuntimeConfig":{"command":"custom-agent"},
            "nodeOwned":{"avatarIcon":"forged"},
            "unknown":"stripped"
        })))
        .unwrap();
        let request = AgentCreateRequest::parse(&normalized).unwrap();
        assert_eq!(request.name.as_deref(), Some("Native Agent"));
        assert_eq!(request.role, "engineer");
        assert!(!request.permissions.can_create_agents);
        assert!(request.permissions.can_manage_skills);
        assert_eq!(
            request
                .node_owned
                .as_ref()
                .and_then(|node| node.avatar_icon.as_deref()),
            None
        );
        assert_eq!(request.agent_runtime_config["command"], "custom-agent");
    }

    #[test]
    fn public_agent_create_translates_only_the_intelligence_seed_choice() {
        let normalized = normalize_public_agent_create(Some(json!({
            "name":"First Agent",
            "seedOrganizationIntelligenceDefaults":true,
            "agentRuntimeConfig":{"cwd":"/tmp/probe-cwd","command":"custom-codex","model":"openai/gpt-test"}
        })))
        .unwrap();
        let request = AgentCreateRequest::parse(&normalized).unwrap();
        let node = request.node_owned.unwrap();
        assert!(node.seed_intelligence_defaults);
        assert!(node.intelligence_defaults.is_none());
        assert_eq!(
            node.runtime_probe_config.as_ref().unwrap()["cwd"],
            "/tmp/probe-cwd"
        );
        assert_eq!(
            node.runtime_probe_config.as_ref().unwrap()["command"],
            "custom-codex"
        );
        assert!(node.normalized_agent_runtime_config.get("cwd").is_none());

        let normalized = normalize_public_agent_create(Some(json!({
            "seedOrganizationIntelligenceDefaults":false,
            "agentRuntimeConfig":{"cwd":"/tmp/not-probed"}
        })))
        .unwrap();
        let request = AgentCreateRequest::parse(&normalized).unwrap();
        let node = request.node_owned.unwrap();
        assert!(!node.seed_intelligence_defaults);
        assert!(node.runtime_probe_config.is_none());
    }

    #[test]
    fn matches_detail_permission_and_integration_zod() {
        let corpus: Value = serde_json::from_str(include_str!(
            "../../tests/fixtures/agent-detail-zod-boundary.json"
        ))
        .unwrap();
        for group in ["permissions", "integrations"] {
            for case in corpus[group].as_array().unwrap() {
                let result = if group == "permissions" {
                    validate("permissions", case.get("input"))
                } else {
                    integration_settings(&case["input"])
                };
                let actual = match result {
                    Ok(value) => json!({"status":200,"value":value}),
                    Err(AgentCoreError::Http(status, error, details)) => {
                        json!({"status":status,"error":error,"details":details})
                    }
                    Err(error) => panic!("{error}"),
                };
                assert_eq!(actual, case["expected"], "{group} case {}", case["index"]);
            }
        }
    }
    #[test]
    fn matches_fresh_shared_zod_corpus() {
        let corpus: Value = serde_json::from_str(include_str!(
            "../../tests/fixtures/agent-core-zod-boundary.json"
        ))
        .unwrap();
        for case in corpus["cases"].as_array().unwrap() {
            let result = validate(case["operation"].as_str().unwrap(), case.get("input"));
            let actual = match result {
                Ok(value) => json!({"status":200,"value":value}),
                Err(AgentCoreError::Http(status, error, details)) => {
                    json!({"status":status,"error":error,"details":details})
                }
                Err(error) => panic!("Unexpected error: {error}"),
            };
            assert_eq!(
                actual, case["expected"],
                "{} case {}",
                case["operation"], case["index"]
            );
        }
    }

    #[test]
    fn create_defaults_are_typed_and_unsupported_side_effects_are_rejected() {
        let request = parse_create(&json!({"name":" Builder "})).expect("create defaults");
        assert_eq!(request.name.as_deref(), Some("Builder"));
        assert_eq!(request.role, "general");
        assert_eq!(request.agent_runtime_type, "process");
        assert_eq!(request.budget_monthly_cents, 0);
        assert!(request.permissions.can_create_agents);
        assert!(request.permissions.can_manage_skills);

        let decimal_integer: Value =
            serde_json::from_str(r#"{"budgetMonthlyCents":1.0}"#).expect("decimal integer JSON");
        assert_eq!(
            parse_create(&decimal_integer)
                .expect("decimal integer accepted")
                .budget_monthly_cents,
            1
        );
        let exponent_integer: Value =
            serde_json::from_str(r#"{"budgetMonthlyCents":1e3}"#).expect("exponent integer JSON");
        assert_eq!(
            parse_create(&exponent_integer)
                .expect("exponent integer accepted")
                .budget_monthly_cents,
            1_000
        );
        let fractional = parse_create(&json!({"budgetMonthlyCents": 1.5}))
            .expect_err("fractional budget rejected");
        assert!(matches!(fractional, AgentCoreError::Http(400, _, _)));

        for key in ["icon", "seedOrganizationIntelligenceDefaults"] {
            let mut input = serde_json::Map::new();
            input.insert(key.to_owned(), json!("unsupported"));
            let error = parse_create(&Value::Object(input)).expect_err("unsupported field");
            assert!(
                matches!(error, AgentCoreError::Http(422, _, _)),
                "{key}: {error:?}"
            );
        }
        let desired_skills_type_error =
            parse_create(&json!({"desiredSkills": "unsupported"})).expect_err("array field");
        assert!(matches!(
            desired_skills_type_error,
            AgentCoreError::Http(400, _, _)
        ));
        let error = parse_create(&json!({
            "agentRuntimeConfig": {"apiKey": "secret"}
        }))
        .expect_err("secret runtime config");
        assert!(matches!(error, AgentCoreError::Http(422, _, _)));
        let error = parse_create(&json!({
            "runtimeConfig": {"fallbacks": [{"privateKey": "secret"}]}
        }))
        .expect_err("nested secret runtime config");
        assert!(matches!(error, AgentCoreError::Http(422, _, _)));
        parse_create(&json!({
            "agentRuntimeType": "gemini_local",
        }))
        .expect("gemini runtime type remains accepted");
        parse_create(&json!({
            "agentRuntimeConfig": {
                "modelFallbacks": [
                    "gpt-4o-mini",
                    {"agentRuntimeType":"gemini_local","model":"gemini-2.5-pro","config":{"env":{"MODE":"backup"}}}
                ]
            }
        }))
        .expect("valid model fallback shorthand and runtime object");
        for malformed in [
            json!({"agentRuntimeConfig":{"modelFallbacks":[{"foo":1}]}}),
            json!({"agentRuntimeConfig":{"modelFallbacks":[{"agentRuntimeType":"bogus","model":"x"}]}}),
            json!({"agentRuntimeConfig":{"modelFallbacks":[{"agentRuntimeType":" codex_local ","model":"x"}]}}),
            json!({"agentRuntimeConfig":{"modelFallbacks":[{"agentRuntimeType":"codex_local"}]}}),
            json!({"agentRuntimeConfig":{"modelFallbacks":[""]}}),
            json!({"agentRuntimeConfig":{"modelFallbacks":[{"agentRuntimeType":"codex_local","model":"x","config":{"env":[]}}]}}),
            json!({"agentRuntimeConfig":{"modelFallbacks":[{"agentRuntimeType":"codex_local","model":"x","config":{"apiKey":"raw"}}]}}),
            json!({"agentRuntimeConfig":{"modelFallbacks":[{"agentRuntimeType":"codex_local","model":"x","config":{"privateKey":"raw"}}]}}),
        ] {
            assert!(matches!(
                parse_create(&malformed),
                Err(AgentCoreError::Http(422, _, _))
            ));
        }
        for key in [
            "rudderSkillSync",
            "paperclipSkillSync",
            "rudderRuntimeSkills",
            "paperclipRuntimeSkills",
            "instructionsFilePath",
            "agentsMdPath",
            "instructionsBundleMode",
            "instructionsRootPath",
            "instructionsEntryFile",
            "promptTemplate",
            "bootstrapPromptTemplate",
        ] {
            let mut runtime_config = serde_json::Map::new();
            runtime_config.insert(key.to_owned(), json!({"desiredSkills": []}));
            let input = json!({
                "runtimeConfig": {
                    "nested": [Value::Object(runtime_config)]
                }
            });
            let error = parse_create(&input).expect_err("Node-owned runtime config");
            assert!(
                matches!(error, AgentCoreError::Http(422, _, _)),
                "{key}: {error:?}"
            );
        }
    }

    #[test]
    fn create_requires_valid_opencode_and_pi_primary_model_syntax() {
        for (runtime, adapter) in [("opencode_local", "OpenCode"), ("pi_local", "Pi")] {
            for model in ["", "provider", "/model", "provider/"] {
                let error = parse_create(&json!({
                    "agentRuntimeType": runtime,
                    "agentRuntimeConfig": {"model": model}
                }))
                .expect_err("malformed provider/model syntax");
                assert!(
                    matches!(error, AgentCoreError::Http(422, ref message, None)
                        if message == &format!("Invalid {runtime} agentRuntimeConfig: {adapter} requires `agentRuntimeConfig.model` in provider/model format.")),
                    "{runtime} with {model:?}: {error:?}"
                );
            }

            for model in ["provider/model", " provider / model /variant "] {
                parse_create(&json!({
                    "agentRuntimeType": runtime,
                    "agentRuntimeConfig": {"model": model}
                }))
                .expect("valid provider/model syntax");
            }
        }

        parse_create(&json!({
            "agentRuntimeType": "codex_local",
            "agentRuntimeConfig": {"model": "model-without-provider-slash"}
        }))
        .expect("other providers keep their existing model contract");
    }

    #[test]
    fn create_accepts_only_typed_node_owned_preparation() {
        let request = parse_create(&json!({
            "agentRuntimeConfig": {
                "env": {
                    "MODEL": "fast",
                    "RUDDER_TOKEN": {"type":"secret_ref", "secretId":"10000000-0000-4000-8000-000000000099"}
                }
            },
            "nodeOwned": {
                "normalizedAgentRuntimeConfig": {
                    "env": {"MODEL": {"type":"plain", "value":"fast"}}
                },
                "instructionsBundle": {
                    "entryFile": "SOUL.md",
                    "files": {"SOUL.md": "# Prepared"},
                    "clearLegacyPromptTemplate": true
                }
            }
        }))
        .expect("typed preparation");
        assert!(request.node_owned.is_some());
        assert_eq!(request.agent_runtime_config["env"]["MODEL"], "fast");
        let bundle = request
            .node_owned
            .as_ref()
            .and_then(|value| value.instructions_bundle.as_ref())
            .expect("instruction bundle");
        assert_eq!(bundle.entry_file, "SOUL.md");
        assert_eq!(bundle.files["SOUL.md"], "# Prepared");

        for input in [
            json!({"nodeOwned":{"normalizedAgentRuntimeConfig":{"apiKey":"raw"}}}),
            json!({"nodeOwned":{"normalizedAgentRuntimeConfig":{},"instructionsBundle":{"entryFile":"../SOUL.md","files":{}}}}),
            json!({"nodeOwned":{"normalizedAgentRuntimeConfig":{},"instructionsBundle":{"entryFile":"SOUL.md","files":{},"unexpected":"value"}}}),
            json!({"nodeOwned":{"normalizedAgentRuntimeConfig":{},"instructionsBundle":{"entryFile":"SOUL.md","files":{"a\\b":"one","a/b":"two"}}}}),
        ] {
            assert!(matches!(
                parse_create(&input),
                Err(AgentCoreError::Http(422, _, _))
            ));
        }

        let prepared = parse_create(&json!({
            "nodeOwned": {
                "normalizedAgentRuntimeConfig": {},
                "avatarIcon": "asset:40000000-0000-4000-8000-000000000001?bg=mist",
                "intelligenceDefaults": {
                    "status": "configured",
                    "lastError": null,
                    "lastVerifiedAt": "2026-10-18T01:02:03Z"
                }
            }
        }))
        .expect("typed identity preparation");
        let node = prepared.node_owned.expect("node-owned preparation");
        assert_eq!(
            node.avatar_icon.as_deref(),
            Some("asset:40000000-0000-4000-8000-000000000001?bg=mist")
        );
        assert_eq!(
            node.intelligence_defaults
                .as_ref()
                .map(|defaults| defaults.status.as_str()),
            Some("configured")
        );
        for input in [
            json!({"nodeOwned":{"normalizedAgentRuntimeConfig":{},"avatarIcon":42}}),
            json!({"nodeOwned":{"normalizedAgentRuntimeConfig":{},"intelligenceDefaults":{"status":"enabled"}}}),
        ] {
            assert!(matches!(
                parse_create(&input),
                Err(AgentCoreError::Http(400, _, _))
            ));
        }
    }

    #[test]
    fn intelligence_defaults_enforce_status_error_and_timestamp_invariants() {
        let valid = parse_create(&json!({
            "nodeOwned": {
                "normalizedAgentRuntimeConfig": {},
                "intelligenceDefaults": {
                    "status": "configured",
                    "lastVerifiedAt": "2026-10-18T01:02:03Z"
                }
            }
        }))
        .expect("configured timestamp");
        assert_eq!(
            valid
                .node_owned
                .as_ref()
                .and_then(|node| node.intelligence_defaults.as_ref())
                .and_then(|defaults| defaults.last_verified_at.as_deref()),
            Some("2026-10-18T01:02:03Z")
        );

        for input in [
            json!({"nodeOwned":{"normalizedAgentRuntimeConfig":{},"intelligenceDefaults":{"status":"configured","lastError":"probe failed"}}}),
            json!({"nodeOwned":{"normalizedAgentRuntimeConfig":{},"intelligenceDefaults":{"status":"invalid"}}}),
            json!({"nodeOwned":{"normalizedAgentRuntimeConfig":{},"intelligenceDefaults":{"status":"invalid","lastError":"probe failed","lastVerifiedAt":"2026-10-18T01:02:03Z"}}}),
            json!({"nodeOwned":{"normalizedAgentRuntimeConfig":{},"intelligenceDefaults":{"status":"disabled","lastVerifiedAt":"2026-10-18T01:02:03Z"}}}),
            json!({"nodeOwned":{"normalizedAgentRuntimeConfig":{},"intelligenceDefaults":{"status":"configured","lastVerifiedAt":"not-a-timestamp"}}}),
        ] {
            assert!(matches!(
                parse_create(&input),
                Err(AgentCoreError::Http(422, _, _))
            ));
        }
        let oversized = "x".repeat(MAX_INTELLIGENCE_LAST_ERROR_BYTES + 1);
        assert!(matches!(
            parse_create(
                &json!({"nodeOwned":{"normalizedAgentRuntimeConfig":{},"intelligenceDefaults":{"status":"invalid","lastError":oversized}}})
            ),
            Err(AgentCoreError::Http(422, _, _))
        ));
    }
}
