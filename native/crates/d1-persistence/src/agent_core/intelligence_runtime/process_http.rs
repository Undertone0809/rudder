use serde_json::Value;
use std::{env, ffi::OsStr, path::PathBuf, time::Duration};

const HTTP_PROBE_TIMEOUT: Duration = Duration::from_secs(3);

pub(super) async fn test_process(config: &Value) -> Result<Option<String>, String> {
    let command = super::config_string(config, "command", "");
    if command.is_empty() {
        return Ok(Some("Process adapter requires a command.".to_owned()));
    }

    let configured_cwd = super::config_string(config, "cwd", "");
    let cwd = if configured_cwd.is_empty() {
        env::current_dir().map_err(|error| error.to_string())?
    } else {
        PathBuf::from(configured_cwd)
    };
    if let Err(error) = super::ensure_cwd(&cwd, false) {
        return Ok(Some(error));
    }

    let config_with_path = config_with_runtime_path(config);
    if let Some(error) = super::command_error_with(
        &command,
        &cwd,
        &config_with_path,
        super::CommandLookup::Process,
    ) {
        return Ok(Some(error));
    }
    Ok(None)
}

fn config_with_runtime_path(config: &Value) -> Value {
    let mut normalized = config.as_object().cloned().unwrap_or_default();
    let mut runtime_env = config
        .get("env")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let mut inherited_path = None;
    let mut inherited_path_alias = None;
    for (key, value) in env::vars_os() {
        if key == OsStr::new("PATH") {
            inherited_path = Some(value.to_string_lossy().into_owned());
        } else if key == OsStr::new("Path") {
            inherited_path_alias = Some(value.to_string_lossy().into_owned());
        }
    }
    let primary_path = runtime_env
        .get("PATH")
        .and_then(Value::as_str)
        .map(str::to_owned)
        .or(inherited_path);
    let alias_path = runtime_env
        .get("Path")
        .and_then(Value::as_str)
        .map(str::to_owned)
        .or(inherited_path_alias);
    let path = primary_path
        .filter(|path| !path.is_empty())
        .or_else(|| alias_path.filter(|path| !path.is_empty()))
        .unwrap_or_else(|| super::default_path().to_owned());
    runtime_env.retain(|key, _| !key.eq_ignore_ascii_case("PATH"));
    runtime_env.insert("PATH".to_owned(), Value::String(path));
    normalized.insert("env".to_owned(), Value::Object(runtime_env));
    Value::Object(normalized)
}

pub(super) async fn test_http(config: &Value) -> Result<Option<String>, String> {
    let raw_url = super::config_string(config, "url", "");
    if raw_url.is_empty() {
        return Ok(Some("HTTP adapter requires a URL.".to_owned()));
    }
    let url = match url::Url::parse(&raw_url) {
        Ok(url) => url,
        Err(_) => return Ok(Some(format!("Invalid URL: {raw_url}"))),
    };
    if !matches!(url.scheme(), "http" | "https") {
        return Ok(Some(format!("Unsupported URL protocol: {}:", url.scheme())));
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Ok(Some("Endpoint probe failed".to_owned()));
    }

    let client = reqwest::Client::builder()
        .timeout(HTTP_PROBE_TIMEOUT)
        .build()
        .map_err(|error| error.to_string())?;
    let response = match client.head(url).send().await {
        Ok(response) => response,
        Err(_) => return Ok(Some("Endpoint probe failed".to_owned())),
    };
    let status = response.status();
    if !status.is_success() && status.as_u16() != 405 && status.as_u16() != 501 {
        return Ok(Some(format!(
            "Endpoint probe returned HTTP {}.",
            status.as_u16()
        )));
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
    };

    #[tokio::test]
    async fn process_test_checks_required_command_and_working_directory() {
        let missing_command = test_process(&json!({ "cwd": "relative" }))
            .await
            .expect("preflight should complete");
        assert_eq!(
            missing_command.as_deref(),
            Some("Process adapter requires a command.")
        );

        let executable = env::current_exe().expect("test executable path");
        let invalid_cwd = test_process(&json!({
            "command": executable,
            "cwd": "relative"
        }))
        .await
        .expect("preflight should complete");
        assert_eq!(
            invalid_cwd.as_deref(),
            Some("Working directory must be an absolute path: \"relative\"")
        );
    }

    #[tokio::test]
    async fn process_test_resolves_executable_in_configured_path_without_running_it() {
        let executable = env::current_exe().expect("test executable path");
        let command = executable
            .file_name()
            .expect("test executable has a filename")
            .to_string_lossy()
            .into_owned();
        let directory = executable
            .parent()
            .expect("test executable has a parent directory");
        let cwd = tempfile::tempdir().expect("temporary working directory");
        let result = test_process(&json!({
            "command": command,
            "cwd": cwd.path(),
            "env": { "PATH": directory }
        }))
        .await
        .expect("preflight should complete");
        assert_eq!(result, None);

        let missing = test_process(&json!({
            "command": "rudder-test-command-that-does-not-exist",
            "cwd": cwd.path(),
            "env": { "PATH": directory }
        }))
        .await
        .expect("preflight should complete");
        assert_eq!(
            missing.as_deref(),
            Some("Command not found in PATH: \"rudder-test-command-that-does-not-exist\"")
        );
    }

    #[tokio::test]
    async fn process_test_uses_process_directory_for_empty_cwd() {
        let executable = env::current_exe().expect("test executable path");
        let command = executable
            .file_name()
            .expect("test executable has a filename")
            .to_string_lossy()
            .into_owned();
        let directory = executable
            .parent()
            .expect("test executable has a parent directory");

        let result = test_process(&json!({
            "command": command,
            "cwd": "",
            "env": { "PATH": directory }
        }))
        .await
        .expect("preflight should complete");
        assert_eq!(result, None);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn process_test_requires_execute_access_for_unix_commands() {
        use std::os::unix::fs::PermissionsExt;

        let cwd = tempfile::tempdir().expect("temporary working directory");
        let command = cwd.path().join("not-executable");
        std::fs::write(&command, b"placeholder").expect("write command file");
        std::fs::set_permissions(&command, std::fs::Permissions::from_mode(0o600))
            .expect("remove execute permission");

        let result = test_process(&json!({
            "command": command,
            "cwd": cwd.path()
        }))
        .await
        .expect("preflight should complete");
        assert_eq!(
            result.as_deref(),
            Some(
                format!(
                    "Command is not executable: \"{}\" (resolved: \"{}\")",
                    command.display(),
                    command.display()
                )
                .as_str()
            )
        );
    }

    async fn serve_status(status: u16) -> (String, tokio::task::JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind loopback test server");
        let address = listener.local_addr().expect("local address");
        let task = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.expect("accept HTTP probe");
            let mut request = Vec::new();
            let mut chunk = [0u8; 512];
            while !request.windows(4).any(|window| window == b"\r\n\r\n") {
                let read = stream.read(&mut chunk).await.expect("read request");
                if read == 0 {
                    break;
                }
                request.extend_from_slice(&chunk[..read]);
            }
            let request_line = String::from_utf8_lossy(&request)
                .lines()
                .next()
                .unwrap_or_default()
                .to_owned();
            let reason = match status {
                200 => "OK",
                405 => "Method Not Allowed",
                501 => "Not Implemented",
                _ => "Service Unavailable",
            };
            let response = format!(
                "HTTP/1.1 {status} {reason}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            );
            stream
                .write_all(response.as_bytes())
                .await
                .expect("write response");
            request_line
        });
        (format!("http://{address}/health"), task)
    }

    #[tokio::test]
    async fn http_test_uses_head_and_accepts_success_405_and_501() {
        for status in [200, 405, 501] {
            let (url, server) = serve_status(status).await;
            let result = test_http(&json!({ "url": url, "method": "PATCH" }))
                .await
                .expect("preflight should complete");
            assert_eq!(result, None);
            assert_eq!(
                server.await.expect("test server task"),
                "HEAD /health HTTP/1.1"
            );
        }
    }

    #[tokio::test]
    async fn http_test_warns_for_unexpected_status_and_rejects_invalid_urls() {
        let (url, server) = serve_status(503).await;
        let result = test_http(&json!({ "url": url }))
            .await
            .expect("preflight should complete");
        assert_eq!(result.as_deref(), Some("Endpoint probe returned HTTP 503."));
        let _ = server.await.expect("test server task");

        assert_eq!(
            test_http(&json!({}))
                .await
                .expect("missing URL is a result")
                .as_deref(),
            Some("HTTP adapter requires a URL.")
        );
        assert_eq!(
            test_http(&json!({ "url": "ftp://example.test/" }))
                .await
                .expect("invalid scheme is a result")
                .as_deref(),
            Some("Unsupported URL protocol: ftp:")
        );
        assert_eq!(
            test_http(&json!({ "url": "http://user:password@example.test/" }))
                .await
                .expect("URL credentials are a blocking probe result")
                .as_deref(),
            Some("Endpoint probe failed")
        );
    }
}
