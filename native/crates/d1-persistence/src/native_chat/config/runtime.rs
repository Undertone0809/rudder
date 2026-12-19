use super::{Result, invalid, unsupported};
use serde_json::{Map, Value, json};
use std::path::{Path, PathBuf};

const DEFAULT_CODEX_MODEL: &str = "gpt-5.6-luna";
const DEFAULT_CODEX_EFFORT: &str = "medium";

#[derive(Clone)]
pub(super) struct RuntimeSettings {
    pub model: Option<String>,
    pub effort: Option<String>,
    pub plan_mode: bool,
    pub search_enabled: bool,
    pub bypass_approvals_and_sandbox: bool,
    /// Preserve the established Codex billing preference in the capability
    /// snapshot. Native Chat only settles provider-reported usage/cost; it
    /// must not invent an estimate when the provider does not report one.
    pub count_subscription_usage_as_cost: bool,
    pub cwd_override: Option<PathBuf>,
    pub profile_id: String,
    pub command: Option<PathBuf>,
    pub capability_revision_input: Value,
}

#[cfg(test)]
pub(super) fn parse_agent_config(
    config: Value,
    chat_model: Option<String>,
    chat_effort: Option<String>,
    chat_plan_mode: bool,
    operator_home: &Path,
) -> Result<RuntimeSettings> {
    parse_agent_config_with_profile_defaults(
        config,
        chat_model,
        chat_effort,
        chat_plan_mode,
        operator_home,
        false,
    )
}

pub(super) fn parse_agent_config_with_profile_defaults(
    config: Value,
    chat_model: Option<String>,
    chat_effort: Option<String>,
    chat_plan_mode: bool,
    operator_home: &Path,
    inherit_profile_defaults: bool,
) -> Result<RuntimeSettings> {
    let object = config
        .as_object()
        .ok_or_else(|| invalid("Agent runtime configuration must be an object"))?;

    const SUPPORTED: &[&str] = &[
        "model",
        "modelFallbacks",
        "modelReasoningEffort",
        "reasoningEffort",
        "planMode",
        "cwd",
        "command",
        "args",
        "extraArgs",
        "profileId",
        "instructionsBundleMode",
        "instructionsRootPath",
        "instructionsEntryFile",
        "instructionsFilePath",
        "promptTemplate",
        "env",
        "environment",
        "skills",
        "enabledSkills",
        "mcpServers",
        "capabilities",
        "browser",
        "computer",
        "search",
        "timeoutSec",
        "graceSec",
        "dangerouslyBypassApprovalsAndSandbox",
        "countSubscriptionUsageAsCost",
        "approvalPolicy",
        "sandboxMode",
        "workspacePolicy",
        // Heartbeat scheduling policy is persisted beside Agent runtime
        // configuration for legacy scheduler consumers. Direct Chat does not
        // apply it to a provider request, so it is intentionally excluded
        // from the resolved Codex capability fingerprint below.
        "heartbeat",
    ];
    if object.keys().any(|key| !SUPPORTED.contains(&key.as_str())) {
        return Err(unsupported(
            "an unrecognized Agent runtime setting is present",
        ));
    }

    if let Some(heartbeat) = object.get("heartbeat")
        && !matches!(heartbeat, Value::Null | Value::Object(_))
    {
        return Err(invalid("Agent heartbeat policy must be an object"));
    }

    if let Some(fallbacks) = object.get("modelFallbacks")
        && !fallbacks.as_array().is_some_and(Vec::is_empty)
    {
        return Err(unsupported(
            "configured model fallbacks are not enabled for native Codex Chat",
        ));
    }

    if let Some(timeout) = object.get("timeoutSec") {
        let seconds = timeout
            .as_f64()
            .ok_or_else(|| invalid("Agent Chat timeout must be numeric"))?;
        if seconds != 0.0 {
            return Err(unsupported(
                "custom per-Agent Codex Chat timeouts are not enabled",
            ));
        }
    }

    if let Some(grace) = object.get("graceSec") {
        let seconds = grace
            .as_f64()
            .filter(|seconds| (0.0..=3_600.0).contains(seconds))
            .ok_or_else(|| invalid("Agent process grace period is invalid"))?;
        // The direct Chat path uses Codex App Server's interrupt/cleanup
        // lifecycle. graceSec belongs to the legacy one-shot child-process
        // path, which is not used for Native Chat.
        let _legacy_process_grace_seconds = seconds;
    }

    for key in ["env", "environment"] {
        if let Some(value) = object.get(key)
            && !matches!(value, Value::Null)
            && value != &json!({})
        {
            return Err(unsupported(
                "custom environment values and Secret references are not enabled",
            ));
        }
    }
    for key in ["skills", "enabledSkills", "mcpServers", "capabilities"] {
        if let Some(value) = object.get(key)
            && !is_empty_collection(value)
        {
            return Err(unsupported(
                "configured optional skills or MCP capabilities are not enabled",
            ));
        }
    }
    for key in ["browser", "computer"] {
        if let Some(value) = object.get(key)
            && !is_disabled(value)
        {
            return Err(unsupported(
                "configured browser or computer capability is not enabled",
            ));
        }
    }
    if let Some(search) = object.get("search")
        && !matches!(search, Value::Null | Value::Bool(false))
        && !(inherit_profile_defaults && search == &Value::Bool(true))
    {
        return Err(unsupported(
            "configured search is available only with the selected native Codex profile",
        ));
    }
    if optional_string(object, "promptTemplate")?.is_some() {
        return Err(unsupported(
            "Agent prompt templates are not supported by native Chat yet",
        ));
    }
    for key in ["approvalPolicy", "sandboxMode", "workspacePolicy"] {
        if object.contains_key(key) {
            return Err(unsupported(
                "custom approval, sandbox, or workspace policy is not enabled",
            ));
        }
    }
    let bypass_approvals_and_sandbox = match object.get("dangerouslyBypassApprovalsAndSandbox") {
        None | Some(Value::Bool(false)) => false,
        Some(Value::Bool(true)) if inherit_profile_defaults => true,
        Some(Value::Bool(true)) => {
            return Err(unsupported("approval or sandbox bypass is not enabled"));
        }
        Some(_) => return Err(invalid("approval bypass setting must be boolean")),
    };
    let count_subscription_usage_as_cost = match object.get("countSubscriptionUsageAsCost") {
        None | Some(Value::Null) => true,
        Some(Value::Bool(value)) => *value,
        Some(_) => {
            return Err(invalid(
                "subscription usage billing setting must be boolean",
            ));
        }
    };
    for key in ["args", "extraArgs"] {
        if let Some(value) = object.get(key)
            && !value.as_array().is_some_and(Vec::is_empty)
        {
            return Err(unsupported(
                "custom Codex command arguments are not enabled",
            ));
        }
    }

    let configured_model = configured_model(object)?;
    let model = chat_model
        .filter(|value| !value.trim().is_empty())
        .or(configured_model)
        .or_else(|| (!inherit_profile_defaults).then(|| DEFAULT_CODEX_MODEL.to_owned()));
    if let Some(model) = &model {
        validate_model(model)?;
    }

    let model_effort = optional_string(object, "modelReasoningEffort")?;
    let legacy_effort = optional_string(object, "reasoningEffort")?;
    if model_effort.is_some() && legacy_effort.is_some() && model_effort != legacy_effort {
        return Err(invalid("conflicting reasoning effort settings"));
    }
    let configured_effort = model_effort.or(legacy_effort);
    let effort = chat_effort
        .filter(|value| !value.trim().is_empty())
        .map(|value| value.trim().to_owned())
        .or(configured_effort)
        .or_else(|| (!inherit_profile_defaults).then(|| DEFAULT_CODEX_EFFORT.to_owned()));
    if let Some(effort) = &effort {
        validate_effort(effort)?;
    }

    if let Some(value) = object.get("planMode")
        && value.as_bool() != Some(chat_plan_mode)
    {
        return Err(invalid("Agent and Chat plan settings conflict"));
    }

    // The pinned App Server turn/start schema has no planning-mode field.
    // Reject before admission instead of silently executing a planning request
    // as a normal turn. Enable only with a verified native protocol mapping.
    if chat_plan_mode {
        return Err(unsupported(
            "planning mode has no verified native protocol mapping",
        ));
    }

    let cwd_override = optional_string(object, "cwd")?
        .map(|value| resolve_configured_path(&value, operator_home))
        .transpose()?;
    let profile_id = optional_string(object, "profileId")?.unwrap_or_else(|| "default".into());
    validate_profile_id(&profile_id, 64, "managed profile identity is invalid")?;
    let command = optional_string(object, "command")?
        .map(|value| PathBuf::from(value.trim()))
        .map(|path| {
            if !path.is_absolute() {
                return Err(unsupported(
                    "configured Codex command must be an absolute path",
                ));
            }
            Ok(path)
        })
        .transpose()?;
    validate_instruction_settings(object)?;

    let search_enabled = object.get("search") == Some(&Value::Bool(true));

    let capability_revision_input = json!({
        "model": model,
        "effort": effort,
        "planMode": chat_plan_mode,
        "bypassApprovalsAndSandbox": bypass_approvals_and_sandbox,
        "countSubscriptionUsageAsCost": count_subscription_usage_as_cost,
        "cwd": cwd_override.as_ref().map(|path| path.to_string_lossy().to_string()),
        "profileId": profile_id,
        "command": command.as_ref().map(|path| path.to_string_lossy().to_string()),
        "searchEnabled": search_enabled,
    });

    Ok(RuntimeSettings {
        model,
        effort,
        plan_mode: chat_plan_mode,
        search_enabled,
        bypass_approvals_and_sandbox,
        count_subscription_usage_as_cost,
        cwd_override,
        profile_id,
        command,
        capability_revision_input,
    })
}

// Only settings recognized by all four adapters belong here. In particular,
// cwd and env are provider-specific and must stay on the individual allowlists.
pub(super) fn local_settings<'a>(
    config: &'a Value,
    provider_keys: &[&str],
    object_error: &'static str,
    unknown_error: &'static str,
) -> Result<&'a Map<String, Value>> {
    const COMMON: &[&str] = &[
        "profileId",
        "command",
        "model",
        "timeoutSec",
        "graceSec",
        "instructionsBundleMode",
        "instructionsRootPath",
        "instructionsEntryFile",
        "instructionsFilePath",
        "heartbeat",
    ];
    let object = config.as_object().ok_or_else(|| invalid(object_error))?;
    if object
        .keys()
        .any(|key| !COMMON.contains(&key.as_str()) && !provider_keys.contains(&key.as_str()))
    {
        return Err(unsupported(unknown_error));
    }
    Ok(object)
}

pub(super) fn local_profile_id(object: &Map<String, Value>, error: &'static str) -> Result<String> {
    let id = bounded_runtime_string(object.get("profileId"), error)?
        .unwrap_or_else(|| "default".to_owned());
    validate_profile_id(&id, 128, error)?;
    Ok(id)
}

pub(super) fn cli_seconds(
    provider: &str,
    value: Option<&Value>,
    label: &str,
    max: u64,
    nonzero: bool,
) -> Result<Option<u64>> {
    let Some(value) = value else { return Ok(None) };
    let Some(seconds) = value.as_u64().filter(|v| *v <= max) else {
        let setting = if value.is_number() && label == "timeoutSec" {
            "timeoutSec"
        } else {
            "runtime setting"
        };
        return Err(invalid(format_args!("{provider} {setting} is invalid")));
    };
    if nonzero && seconds == 0 {
        return Err(invalid(format_args!(
            "{provider} graceSec must be between 1 and 60"
        )));
    }
    Ok(Some(seconds))
}

pub(super) fn bounded_runtime_string(
    value: Option<&Value>,
    error: &'static str,
) -> Result<Option<String>> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) if value.trim().is_empty() => Ok(None),
        Some(Value::String(value))
            if value.len() <= 4096 && !value.chars().any(char::is_control) =>
        {
            Ok(Some(value.trim().to_owned()))
        }
        _ => Err(invalid(error)),
    }
}

fn optional_string(object: &Map<String, Value>, key: &str) -> Result<Option<String>> {
    match object.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) => {
            let trimmed = value.trim();
            if trimmed.is_empty() {
                Ok(None)
            } else if trimmed.len() > 4_096 || trimmed.chars().any(char::is_control) {
                Err(invalid("Agent runtime setting has an invalid string value"))
            } else {
                Ok(Some(trimmed.to_owned()))
            }
        }
        Some(_) => Err(invalid("Agent runtime setting has an invalid value type")),
    }
}

fn configured_model(object: &Map<String, Value>) -> Result<Option<String>> {
    match object.get("model") {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) => {
            validate_model(value)?;
            Ok(Some(value.clone()))
        }
        Some(_) => Err(invalid("Codex model identifier is invalid")),
    }
}

fn validate_model(model: &str) -> Result<()> {
    if model.trim().is_empty() || model.len() > 256 || model.chars().any(char::is_control) {
        return Err(invalid("Codex model identifier is invalid"));
    }
    Ok(())
}

fn validate_effort(effort: &str) -> Result<()> {
    if !matches!(
        effort,
        "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "ultra"
    ) {
        return Err(unsupported(
            "Codex reasoning effort is not a supported App Server level",
        ));
    }
    Ok(())
}

pub(super) fn validate_profile_id(value: &str, max: usize, error: &'static str) -> Result<()> {
    if value.is_empty()
        || value.len() > max
        || matches!(value, "." | "..")
        || !value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte))
    {
        return Err(invalid(error));
    }
    Ok(())
}

fn resolve_configured_path(value: &str, operator_home: &Path) -> Result<PathBuf> {
    let path = if value == "~" {
        operator_home.to_path_buf()
    } else if let Some(tail) = value.strip_prefix("~/") {
        operator_home.join(tail)
    } else {
        PathBuf::from(value)
    };
    if !path.is_absolute()
        || path
            .components()
            .any(|component| matches!(component, std::path::Component::ParentDir))
    {
        return Err(unsupported(
            "configured cwd must be an absolute normalized path",
        ));
    }
    Ok(path)
}

fn is_empty_collection(value: &Value) -> bool {
    match value {
        Value::Null => true,
        Value::Array(values) => values.is_empty(),
        Value::Object(values) => values.is_empty(),
        _ => false,
    }
}

fn is_disabled(value: &Value) -> bool {
    match value {
        Value::Null | Value::Bool(false) => true,
        Value::Object(object) => {
            object.len() == 1 && object.get("enabled") == Some(&Value::Bool(false))
        }
        _ => false,
    }
}

pub(super) fn validate_instruction_settings(object: &Map<String, Value>) -> Result<()> {
    if let Some(value) = object.get("instructionsBundleMode") {
        match value {
            Value::Null => (),
            Value::String(mode) if matches!(mode.as_str(), "managed" | "external") => (),
            _ => return Err(invalid("instruction bundle mode is invalid")),
        }
    }
    for key in [
        "instructionsRootPath",
        "instructionsFilePath",
        "instructionsEntryFile",
    ] {
        let value = optional_string(object, key)?;
        if key == "instructionsEntryFile"
            && value.as_deref().is_some_and(|path| {
                Path::new(path).is_absolute()
                    || path.contains('\\')
                    || Path::new(path)
                        .components()
                        .any(|component| matches!(component, std::path::Component::ParentDir))
            })
        {
            return Err(invalid(
                "instruction entry file must stay within its bundle",
            ));
        }
        if key == "instructionsFilePath" {
            let relative = value
                .as_deref()
                .is_some_and(|path| !Path::new(path).is_absolute());
            let cwd = optional_string(object, "cwd")?;
            if relative
                && cwd
                    .as_deref()
                    .is_none_or(|path| !Path::new(path).is_absolute())
            {
                return Err(invalid(
                    "relative legacy instruction path requires an absolute Agent cwd",
                ));
            }
        }
    }
    Ok(())
}
