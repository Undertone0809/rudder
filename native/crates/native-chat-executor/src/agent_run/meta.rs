//! Emit the one resolved invocation before its one-use launch is consumed.
use super::{AgentProcessLaunch, AgentRunOutput, AgentRunRequest};
use serde_json::{Value, json};
use std::time::Duration;

pub(super) async fn emit(
    runtime: &str,
    request: &AgentRunRequest,
    launch: Option<&AgentProcessLaunch>,
) -> Result<(), String> {
    let Some(output) = &request.output else {
        return Ok(());
    };
    let metadata = metadata(runtime, request, launch);
    tokio::time::timeout(
        Duration::from_secs(5),
        output.send(AgentRunOutput::InvocationMeta { metadata }),
    )
    .await
    .map_err(|_| "Run invocation metadata persistence timed out".to_owned())?
    .map_err(|_| "Run invocation metadata persistence channel closed".to_owned())
}
fn metadata(
    runtime: &str,
    request: &AgentRunRequest,
    launch: Option<&AgentProcessLaunch>,
) -> Value {
    // The effective launch environment includes the server's own credentials.
    // Record only explicit binding names, never the inherited map or resolved values.
    let env = request.config["env"]
        .as_object()
        .into_iter()
        .flat_map(|bindings| bindings.keys())
        .map(|key| (key.clone(), json!("***REDACTED***")))
        .collect::<serde_json::Map<_, _>>();
    let (command, args, cwd) = if let Some(launch) = launch {
        let args = launch
            .args
            .iter()
            .map(|arg| {
                if matches!(runtime, "pi_local" | "hermes_local") && arg == &request.prompt {
                    format!("<prompt {} chars>", request.prompt.encode_utf16().count())
                } else {
                    arg.clone()
                }
            })
            .collect::<Vec<_>>();
        (launch.executable.clone(), args, launch.cwd.clone())
    } else {
        let command = if runtime == "hermes_gateway" {
            "hermes-api"
        } else {
            "openclaw-gateway"
        };
        (command.into(), Vec::new(), request.cwd.clone())
    };
    json!({"agentRuntimeType":runtime,"command":command,"commandArgs":args,"cwd":cwd,"env":env,"prompt":request.prompt,"promptMetrics":{"promptChars":request.prompt.encode_utf16().count()},"context":request.context})
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        collections::BTreeMap,
        sync::{Arc, atomic::AtomicBool},
    };
    #[test]
    fn invocation_metadata_masks_provider_keys_and_positional_prompts() {
        let request = AgentRunRequest {
            prompt: "trusted prompt".into(),
            context: json!({}),
            config: json!({
                "env": {"OPENAI_API_KEY": "secret-value", "CUSTOM": "configured-value"},
                "url": "https://user:gateway-secret@gateway.invalid/path?auth=private",
            }),
            cwd: "/tmp/agent".into(),
            process_host: "/bin/true".into(),
            runtime_root: "/tmp/agent/runtime".into(),
            env: BTreeMap::from([
                (
                    "DATABASE_URL".into(),
                    "postgres://u:db-secret@localhost/db".into(),
                ),
                ("UNRELATED".into(), "ambient-sentinel".into()),
            ]),
            managed_args: Vec::new(),
            output: None,
            cancelled: Arc::new(AtomicBool::new(false)),
        };
        let launch = AgentProcessLaunch {
            executable: "/bin/pi".into(),
            args: vec!["--print".into(), request.prompt.clone()],
            cwd: request.cwd.clone(),
            env: request.env.clone(),
            stdin: None,
            timeout: None,
            grace: Duration::ZERO,
            resumed_session: None,
        };
        let process = metadata("pi_local", &request, Some(&launch));
        let gateway = metadata("hermes_gateway", &request, None);
        assert_eq!(process["commandArgs"][1], "<prompt 14 chars>");
        assert_eq!(gateway["commandArgs"], json!([]));
        for event in [process, gateway] {
            assert_eq!(
                event["env"],
                json!({"OPENAI_API_KEY": "***REDACTED***", "CUSTOM": "***REDACTED***"})
            );
            let encoded = event.to_string();
            for value in [
                "db-secret",
                "ambient-sentinel",
                "secret-value",
                "configured-value",
                "gateway-secret",
            ] {
                assert!(!encoded.contains(value));
            }
        }
    }
}
