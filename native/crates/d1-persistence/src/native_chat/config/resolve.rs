use super::{LocalHostContext, Result, fingerprint, invalid, runtime, unsupported};
use crate::agent_core::instructions;
use serde_json::{Value, json};
use sqlx::{Postgres, Row, Transaction, postgres::PgRow};
use std::{
    fs::{self, File, OpenOptions},
    io::{self, Read},
    path::{Path, PathBuf},
};

pub struct ManagedCodexProfile {
    /// Stable, non-path identity persisted with the RuntimeBinding.
    pub id: String,
    /// Selected CODEX_HOME. The resolver never creates or modifies it.
    pub home: PathBuf,
    /// True only when the trusted Rust host explicitly selected the existing
    /// per-Agent Rudder Codex home; false for isolated synthetic fixtures.
    pub native_managed: bool,
}

pub struct RuntimeBindingIdentity {
    pub agent_id: String,
    pub runtime_type: String,
    pub host_id: String,
    pub profile_id: String,
    pub workspace_binding_id: Option<String>,
    pub instructions_revision: String,
    pub capability_revision: String,
}

pub struct ResolvedCodexConfig {
    pub identity: RuntimeBindingIdentity,
    pub executable: PathBuf,
    pub cwd: PathBuf,
    pub model: Option<String>,
    pub reasoning_effort: Option<String>,
    pub plan_mode: bool,
    pub search_enabled: bool,
    /// True only when the trusted Agent config requests the same bypass policy
    /// already effective in the selected Codex profile.
    pub bypass_approvals_and_sandbox: bool,
    /// Existing Codex billing preference. Native finalization uses only
    /// provider-reported usage/cost and never fabricates an estimate.
    pub count_subscription_usage_as_cost: bool,
    pub profile: ManagedCodexProfile,
    /// Trusted operator HOME used by the established local Codex auth/config
    /// flow. The path is never accepted from a request or serialized.
    pub operator_home: PathBuf,
    /// Trusted child executable search path; only this host-provided value is
    /// inherited by Codex so configured native MCP commands remain resolvable.
    pub executable_search_path: String,
    pub instruction_source_path: Option<PathBuf>,
    /// Relative selected entry name, plus its bounded effective UTF-8 text.
    /// Instruction content is sensitive and intentionally has no `Debug` or
    /// serialization implementation on this result type.
    pub instruction_entry_file: String,
    pub instruction_content: Option<String>,
    /// Provider-specific resolved data. The Codex public carrier remains
    /// source-compatible; Hermes execution reads only this closed branch.
    pub hermes: Option<super::HermesLocalConfig>,
    /// Provider-neutral extension for the native Pi RPC branch. Pi session
    /// and leaf identities never use the Codex thread/turn fields above.
    pub pi: Option<super::PiLocalConfig>,
    /// Provider-specific resolved data for the Rust Claude Code boundary.
    pub claude: Option<super::ClaudeLocalConfig>,
    /// Provider-specific resolved data for the Rust Cursor ACP boundary.
    pub cursor: Option<super::CursorLocalConfig>,
    /// Provider-native OpenCode Server configuration. OpenCode Session and
    /// Message identities must remain separate from Codex Thread/Turn fields.
    pub opencode: Option<super::OpenCodeLocalConfig>,
}

/// Resolve the selected Agent and all identity-bearing runtime inputs from the
/// transaction's persisted ordinary Chat state. Call only after the D1
/// authority has authenticated the actor; this function re-locks the
/// conversation and derives the selected Agent itself.
pub(crate) async fn resolve_codex_config(
    tx: &mut Transaction<'_, Postgres>,
    organization_id: &str,
    conversation_id: &str,
    host: &LocalHostContext,
) -> std::result::Result<ResolvedCodexConfig, super::Error> {
    let (organization_id, conversation_id) = chat_ids(organization_id, conversation_id)?;
    if host.uses_native_codex_profile() && !host.has_trusted_executable_search_path() {
        return Err(invalid(
            "selected native Codex profile requires trusted executable paths",
        ));
    }
    let row = load_chat_agent(tx, &organization_id, &conversation_id).await?;

    let conversation_status: String = row.try_get("conversation_status")?;
    let conversation_kind: String = row.try_get("conversation_kind")?;
    if conversation_kind != "chat" {
        return Err(invalid("only ordinary Chat conversations are supported"));
    }
    if conversation_status != "active" {
        return Err(invalid("Chat conversation is not active"));
    }
    let selected_agent = row
        .try_get::<Option<String>, _>("preferred_agent_id")?
        .or(row.try_get::<Option<String>, _>("routed_agent_id")?)
        .ok_or_else(|| invalid("Chat conversation has no selected Agent"))?;
    let agent_id: String = row.try_get("agent_id")?;
    if selected_agent != agent_id {
        return Err(invalid("selected Agent changed during runtime resolution"));
    }
    let agent_status: String = row.try_get("agent_status")?;
    if matches!(agent_status.as_str(), "terminated" | "pending_approval") {
        return Err(invalid("selected Agent is unavailable"));
    }
    let runtime_type: String = row.try_get("agent_runtime_type")?;
    if runtime_type != "codex_local" {
        return Err(super::unsupported(
            "only the local Codex runtime is supported",
        ));
    }

    let raw_config: String = row.try_get("agent_runtime_config")?;
    let config: Value = serde_json::from_str(&raw_config)
        .map_err(|_| invalid("Agent runtime configuration is malformed"))?;
    let model_override: Option<String> = row.try_get("model_override")?;
    let effort_override: Option<String> = row.try_get("effort_override")?;
    let plan_mode: bool = row.try_get("plan_mode")?;
    let native_managed_profile = host.uses_native_codex_profile();
    let settings = runtime::parse_agent_config_with_profile_defaults(
        config.clone(),
        model_override,
        effort_override,
        plan_mode,
        host.operator_home(),
        native_managed_profile,
    )?;
    if let Some(configured_command) = &settings.command {
        let canonical = configured_command
            .canonicalize()
            .map_err(|_| super::unsupported("configured Codex command is unavailable"))?;
        if canonical != host.codex_executable() {
            return Err(super::unsupported(
                "configured Codex command does not match the installed executable",
            ));
        }
    }

    let ChatWorkspace {
        cwd,
        workspace_binding_id,
        instructions,
        ..
    } = resolve_chat_workspace(
        tx,
        &organization_id,
        &row,
        host,
        &agent_id,
        &config,
        settings.cwd_override.as_deref(),
    )
    .await?;

    let (profile_home, profile_config_fingerprint) = if native_managed_profile {
        let home = resolve_native_codex_profile_home(
            host,
            &settings.profile_id,
            Some(&organization_id),
            Some(&agent_id),
        )?
        .ok_or_else(|| unsupported("the selected native Codex Profile is unavailable"))?;
        let revision = codex_profile_config_revision(&home)?;
        (home, Some(revision))
    } else {
        (
            managed_profile_home(
                host.managed_profiles_root(),
                &organization_id,
                &agent_id,
                &settings.profile_id,
            )?,
            None,
        )
    };
    let profile_id = format!("managed-codex:{}:{}", agent_id, settings.profile_id);
    let mut revision_input = settings.capability_revision_input;
    revision_input["effectiveCwd"] = json!(cwd.to_string_lossy());
    revision_input["workspaceBindingId"] = json!(workspace_binding_id);
    revision_input["nativeManagedCodexProfile"] = json!(native_managed_profile);
    revision_input["selectedCodexProfileConfigRevision"] = json!(profile_config_fingerprint);
    revision_input["selectedCodexProfileLocationRevision"] = json!(fingerprint::digest(
        profile_home.to_string_lossy().as_bytes()
    ));
    if native_managed_profile {
        revision_input["nativeExecutableSearchPathRevision"] = json!(fingerprint::digest(
            host.executable_search_path().as_bytes()
        ));
    }
    let capability_revision = fingerprint::json_revision(&revision_input);

    Ok(ResolvedCodexConfig {
        identity: RuntimeBindingIdentity {
            agent_id,
            runtime_type,
            host_id: host.host_id().to_owned(),
            profile_id: profile_id.clone(),
            workspace_binding_id,
            instructions_revision: instructions.revision,
            capability_revision,
        },
        executable: host.codex_executable().to_path_buf(),
        cwd,
        model: settings.model,
        reasoning_effort: settings.effort,
        plan_mode: settings.plan_mode,
        search_enabled: settings.search_enabled,
        bypass_approvals_and_sandbox: settings.bypass_approvals_and_sandbox,
        count_subscription_usage_as_cost: settings.count_subscription_usage_as_cost,
        profile: ManagedCodexProfile {
            id: profile_id,
            home: profile_home,
            native_managed: native_managed_profile,
        },
        operator_home: host.operator_home().to_path_buf(),
        executable_search_path: host.executable_search_path().to_owned(),
        instruction_source_path: instructions.source_path,
        instruction_entry_file: instructions.entry_file,
        instruction_content: instructions.entry_content,
        hermes: None,
        pi: None,
        claude: None,
        cursor: None,
        opencode: None,
    })
}

/// Resolve the same per-Agent CODEX_HOME used by the installed Codex adapter:
/// `<instance>/organizations/<org-storage-key>/codex-home/agents/<agent>`.
/// UUIDs are already canonicalized by the caller, so removing hyphens and
/// retaining the first twelve lowercase hex digits matches the shared runtime
/// storage-key rule without accepting a path fragment from the Agent config.
fn existing_agent_codex_home(
    instance_root: &Path,
    organization_id: &str,
    agent_id: &str,
) -> Result<PathBuf> {
    let organization_key = organization_id
        .bytes()
        .filter(|byte| *byte != b'-')
        .take(12)
        .map(char::from)
        .collect::<String>()
        .to_ascii_lowercase();
    if organization_key.len() != 12 {
        return Err(invalid("managed Codex organization identity is invalid"));
    }
    let expected = instance_root
        .join("organizations")
        .join(organization_key)
        .join("codex-home")
        .join("agents")
        .join(agent_id);
    let metadata = fs::symlink_metadata(&expected)
        .map_err(|_| invalid("selected managed Codex profile is unavailable"))?;
    if !metadata.is_dir() || metadata.file_type().is_symlink() {
        return Err(invalid("selected managed Codex profile is not a directory"));
    }
    let canonical = expected
        .canonicalize()
        .map_err(|_| invalid("selected managed Codex profile is unavailable"))?;
    if canonical != expected || !canonical.starts_with(instance_root) {
        return Err(invalid(
            "selected managed Codex profile escaped its host root",
        ));
    }
    Ok(canonical)
}

/// Resolve the production Native Chat Codex profile selector. Readiness checks
/// omit the not-yet-created Agent identity, so the per-Agent `default` profile
/// is reported as deferred until creation provisions that directory.
pub(super) fn resolve_native_codex_profile_home(
    host: &LocalHostContext,
    profile_id: &str,
    organization_id: Option<&str>,
    agent_id: Option<&str>,
) -> Result<Option<PathBuf>> {
    match profile_id {
        "default" => match (organization_id, agent_id) {
            (Some(organization_id), Some(agent_id)) => Ok(Some(existing_agent_codex_home(
                host.instance_root(),
                organization_id,
                agent_id,
            )?)),
            (None, None) => Ok(None),
            _ => Err(invalid("managed Codex profile identity is incomplete")),
        },
        "operator-default" => {
            let home = host
                .operator_codex_home()
                .ok_or_else(|| unsupported("the existing operator Codex Profile is unavailable"))?
                .to_path_buf();
            let metadata = fs::symlink_metadata(&home)
                .map_err(|_| invalid("the existing operator Codex Profile is unavailable"))?;
            if !metadata.is_dir() || metadata.file_type().is_symlink() {
                return Err(invalid(
                    "the existing operator Codex Profile is unavailable",
                ));
            }
            let canonical = home
                .canonicalize()
                .map_err(|_| invalid("the existing operator Codex Profile is unavailable"))?;
            if canonical != home {
                return Err(invalid("the operator Codex Profile path is invalid"));
            }
            Ok(Some(canonical))
        }
        _ => Err(unsupported(
            "the selected native Codex Profile is unavailable",
        )),
    }
}

/// Resolve an already persisted Codex RuntimeBinding profile without reading
/// the conversation's currently selected Agent. Transcript readers use this
/// only after D1 has authorized and pinned the historical binding identity.
pub fn historical_codex_profile_home(
    host: &LocalHostContext,
    organization_id: &str,
    agent_id: &str,
    binding_profile_id: &str,
) -> std::result::Result<PathBuf, super::Error> {
    let prefix = format!("managed-codex:{agent_id}:");
    let profile_id = binding_profile_id
        .strip_prefix(&prefix)
        .filter(|value| !value.is_empty() && value.len() <= 128)
        .ok_or_else(|| invalid("historical Codex binding identity is invalid"))?;
    if !profile_id
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte))
    {
        return Err(invalid("historical Codex profile identity is invalid"));
    }

    let path = if host.uses_native_codex_profile() {
        resolve_native_codex_profile_home(host, profile_id, Some(organization_id), Some(agent_id))?
            .ok_or_else(|| invalid("historical Codex profile is unavailable"))?
    } else {
        managed_profile_home(
            host.managed_profiles_root(),
            organization_id,
            agent_id,
            profile_id,
        )?
    };
    let metadata = fs::symlink_metadata(&path)
        .map_err(|_| invalid("historical Codex profile is unavailable"))?;
    if !metadata.is_dir() || metadata.file_type().is_symlink() {
        return Err(invalid("historical Codex profile is not a directory"));
    }
    let canonical = path
        .canonicalize()
        .map_err(|_| invalid("historical Codex profile is unavailable"))?;
    if canonical != path {
        return Err(invalid("historical Codex profile escaped its host root"));
    }
    Ok(canonical)
}

/// Bind the selected profile's non-secret Codex configuration bytes into the
/// existing capability revision. Never read auth.json or return/log config
/// values; only the digest leaves this resolver.
pub(super) fn codex_profile_config_revision(home: &Path) -> Result<String> {
    const MAX_CONFIG_BYTES: usize = 1024 * 1024;
    let path = home.join("config.toml");
    let bytes = match read_codex_config_nofollow(&path, MAX_CONFIG_BYTES) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            return Ok(fingerprint::digest(b"native-codex-config-absent-v1"));
        }
        Err(_) => {
            return Err(invalid(
                "selected Codex profile configuration is unavailable",
            ));
        }
    };
    Ok(fingerprint::digest(&bytes))
}

/// Read only a bounded regular config file without following a symlink or
/// blocking on a FIFO. The content stays in this function's caller and only a
/// one-way digest is retained by the resolver.
pub(super) fn read_codex_config_nofollow(path: &Path, limit: usize) -> io::Result<Vec<u8>> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let file = options.open(path)?;
    ensure_regular_config_file(&file)?;
    let mut bytes = Vec::with_capacity(limit.saturating_add(1));
    file.take(limit.saturating_add(1) as u64)
        .read_to_end(&mut bytes)?;
    if bytes.len() > limit {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Codex profile config exceeds its size limit",
        ));
    }
    Ok(bytes)
}

fn ensure_regular_config_file(file: &File) -> io::Result<()> {
    let metadata = file.metadata()?;
    if !metadata.is_file() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Codex profile config is not a regular file",
        ));
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if metadata.file_attributes()
            & windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT
            != 0
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "Codex profile config is a reparse point",
            ));
        }
    }
    Ok(())
}

pub(super) fn chat_ids(organization_id: &str, conversation_id: &str) -> Result<(String, String)> {
    use super::super::validation::canonical_uuid;
    Ok((
        canonical_uuid(organization_id, "organization id")?,
        canonical_uuid(conversation_id, "conversation id")?,
    ))
}

pub(super) fn selected_agent(
    row: &PgRow,
    runtime: &str,
    forbidden_statuses: &[&str],
    unavailable: &'static str,
) -> Result<String> {
    let selected = row
        .try_get::<Option<String>, _>("preferred_agent_id")?
        .or(row.try_get::<Option<String>, _>("routed_agent_id")?);
    let agent_id: String = row.try_get("agent_id")?;
    if row.try_get::<String, _>("conversation_kind")? != "chat"
        || row.try_get::<String, _>("conversation_status")? != "active"
        || row.try_get::<String, _>("agent_runtime_type")? != runtime
        || forbidden_statuses.contains(&row.try_get::<String, _>("agent_status")?.as_str())
        || selected.as_deref() != Some(agent_id.as_str())
    {
        return Err(invalid(unavailable));
    }
    Ok(agent_id)
}

pub(super) async fn load_chat_agent(
    tx: &mut Transaction<'_, Postgres>,
    organization_id: &str,
    conversation_id: &str,
) -> Result<PgRow> {
    sqlx::query(
        "/* native_chat_config_agent_lock */
         SELECT c.status AS conversation_status, c.conversation_kind,
                c.preferred_agent_id::text AS preferred_agent_id,
                c.routed_agent_id::text AS routed_agent_id,
                c.primary_issue_id::text AS primary_issue_id,
                c.model_override, c.effort_override, c.plan_mode,
                a.id::text AS agent_id, a.name AS agent_name, a.role AS agent_role,
                a.status AS agent_status, a.workspace_key,
                a.agent_runtime_type, a.agent_runtime_config::text AS agent_runtime_config
         FROM chat_conversations c
         JOIN agents a ON a.org_id=c.org_id
                      AND a.id=COALESCE(c.preferred_agent_id,c.routed_agent_id)
         WHERE c.org_id=$1::uuid AND c.id=$2::uuid
         FOR UPDATE OF c FOR SHARE OF a NOWAIT",
    )
    .bind(organization_id)
    .bind(conversation_id)
    .fetch_optional(&mut **tx)
    .await
    .map_err(|error| match error {
        sqlx::Error::Database(ref database) if database.code().as_deref() == Some("55P03") => {
            super::http(409, "Native Chat Agent is being changed or removed")
        }
        other => other.into(),
    })?
    .ok_or_else(|| invalid("Chat or selected Agent is unavailable"))
}

pub(super) struct ChatWorkspace {
    pub(super) cwd: PathBuf,
    pub(super) workspace_binding_id: Option<String>,
    pub(super) instructions: instructions::RuntimeInstructionRevision,
    pub(super) agent_home: PathBuf,
    pub(super) uses_agent_workspace: bool,
}

/// Provider fields in the historical Codex carrier are inert until the
/// corresponding extension is set. The profile reference identifies the
/// binding, while the local profile id may use a provider-specific namespace.
pub(super) struct LocalBinding {
    pub agent_id: String,
    pub runtime_type: String,
    pub profile_ref: String,
    pub profile_id: String,
    pub home: PathBuf,
    pub capability_revision: String,
    pub executable: PathBuf,
    pub model: Option<String>,
    pub reasoning_effort: Option<String>,
}

impl ChatWorkspace {
    pub(super) fn into_local(
        self,
        host: &LocalHostContext,
        binding: LocalBinding,
    ) -> ResolvedCodexConfig {
        ResolvedCodexConfig {
            identity: RuntimeBindingIdentity {
                agent_id: binding.agent_id,
                runtime_type: binding.runtime_type,
                host_id: host.host_id().to_owned(),
                profile_id: binding.profile_ref,
                workspace_binding_id: self.workspace_binding_id,
                instructions_revision: self.instructions.revision,
                capability_revision: binding.capability_revision,
            },
            executable: binding.executable,
            cwd: self.cwd,
            model: binding.model,
            reasoning_effort: binding.reasoning_effort,
            plan_mode: false,
            search_enabled: false,
            bypass_approvals_and_sandbox: false,
            count_subscription_usage_as_cost: false,
            profile: ManagedCodexProfile {
                id: binding.profile_id,
                home: binding.home,
                native_managed: true,
            },
            operator_home: host.operator_home().to_path_buf(),
            executable_search_path: host.executable_search_path().to_owned(),
            instruction_source_path: self.instructions.source_path,
            instruction_entry_file: self.instructions.entry_file,
            instruction_content: self.instructions.entry_content,
            hermes: None,
            pi: None,
            claude: None,
            cursor: None,
            opencode: None,
        }
    }
}

pub(super) async fn resolve_chat_workspace(
    tx: &mut Transaction<'_, Postgres>,
    organization_id: &str,
    row: &PgRow,
    host: &LocalHostContext,
    agent_id: &str,
    config: &Value,
    configured_cwd: Option<&Path>,
) -> Result<ChatWorkspace> {
    let issue_id: Option<String> = row.try_get("primary_issue_id")?;
    let workspace = resolve_issue_workspace(tx, organization_id, issue_id.as_deref()).await?;
    let agent_row = json!({
        "id": agent_id,
        "orgId": organization_id,
        "name": row.try_get::<String, _>("agent_name")?,
        "role": row.try_get::<String, _>("agent_role")?,
        "workspaceKey": row.try_get::<Option<String>, _>("workspace_key")?,
        "agentRuntimeConfig": config,
    });
    let agent_home = instructions::managed_agent_workspace_path(
        host.instance_root(),
        host.workspace_home(),
        host.previous_documents_root(),
        host.friendly_workspace_home(),
        organization_id,
        &agent_row,
    )
    .map_err(|_| invalid("managed Agent workspace is unavailable"))?;
    let cwd = if let Some(workspace) = workspace.as_ref() {
        workspace.cwd.clone()
    } else if let Some(configured_cwd) = configured_cwd {
        canonical_cwd(configured_cwd)?
    } else {
        validate_managed_cwd(&agent_home, host.workspace_home())?
    };
    let instructions = instructions::resolve_readonly_for_runtime(
        host.instance_root(),
        host.workspace_home(),
        host.previous_documents_root(),
        host.friendly_workspace_home(),
        organization_id,
        &agent_row,
        host.operator_home(),
        &cwd,
    )
    .map_err(|_| invalid("Agent instruction bundle cannot be resolved safely"))?;
    let uses_agent_workspace =
        issue_id.is_none() && workspace.is_none() && configured_cwd.is_none() && cwd == agent_home;
    Ok(ChatWorkspace {
        cwd,
        workspace_binding_id: workspace.map(|workspace| workspace.id),
        instructions,
        agent_home,
        uses_agent_workspace,
    })
}

struct ResolvedWorkspace {
    id: String,
    cwd: PathBuf,
}

async fn resolve_issue_workspace(
    tx: &mut Transaction<'_, Postgres>,
    organization_id: &str,
    issue_id: Option<&str>,
) -> Result<Option<ResolvedWorkspace>> {
    let Some(issue_id) = issue_id else {
        return Ok(None);
    };
    let issue = sqlx::query(
        "SELECT project_id::text AS project_id,
                project_workspace_id::text AS project_workspace_id
         FROM issues WHERE org_id=$1::uuid AND id=$2::uuid FOR SHARE",
    )
    .bind(organization_id)
    .bind(issue_id)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or_else(|| invalid("Chat primary issue is outside the organization"))?;
    let project_id: Option<String> = issue.try_get("project_id")?;
    let issue_workspace_id: Option<String> = issue.try_get("project_workspace_id")?;
    let project_id = project_id.as_deref();
    if let Some(workspace_id) = issue_workspace_id.as_deref() {
        let rows = workspace_rows(tx, organization_id, workspace_id, project_id).await?;
        if rows.len() != 1 {
            return Err(invalid("Chat issue workspace is unavailable or mismatched"));
        }
        return Ok(Some(validate_workspace(
            rows.into_iter().next().expect("one row"),
        )?));
    }
    let Some(project_id) = project_id else {
        return Ok(None);
    };
    let rows = sqlx::query(
        "SELECT w.id::text AS id, w.project_id::text AS project_id, w.cwd,
                w.source_type, w.visibility, w.setup_command, w.cleanup_command,
                w.remote_provider, w.remote_workspace_ref, w.shared_workspace_key,
                p.execution_workspace_policy::text AS workspace_policy
         FROM project_workspaces w
         JOIN projects p ON p.org_id=w.org_id AND p.id=w.project_id
         WHERE w.org_id=$1::uuid AND w.project_id=$2::uuid AND w.is_primary=true
         ORDER BY w.id
         FOR SHARE OF w, p",
    )
    .bind(organization_id)
    .bind(project_id)
    .fetch_all(&mut **tx)
    .await?;
    if rows.len() != 1 {
        return Err(invalid(
            "Chat issue project must have exactly one primary workspace",
        ));
    }
    Ok(Some(validate_workspace(
        rows.into_iter().next().expect("one row"),
    )?))
}

async fn workspace_rows(
    tx: &mut Transaction<'_, Postgres>,
    organization_id: &str,
    workspace_id: &str,
    project_id: Option<&str>,
) -> Result<Vec<sqlx::postgres::PgRow>> {
    Ok(sqlx::query(
        "SELECT w.id::text AS id, w.project_id::text AS project_id, w.cwd,
                w.source_type, w.visibility, w.setup_command, w.cleanup_command,
                w.remote_provider, w.remote_workspace_ref, w.shared_workspace_key,
                p.execution_workspace_policy::text AS workspace_policy
         FROM project_workspaces w
         JOIN projects p ON p.org_id=w.org_id AND p.id=w.project_id
         WHERE w.org_id=$1::uuid AND w.id=$2::uuid
           AND ($3::uuid IS NULL OR w.project_id=$3::uuid)
         FOR SHARE OF w, p",
    )
    .bind(organization_id)
    .bind(workspace_id)
    .bind(project_id)
    .fetch_all(&mut **tx)
    .await?)
}

fn validate_workspace(row: sqlx::postgres::PgRow) -> Result<ResolvedWorkspace> {
    let policy: Option<String> = row.try_get("workspace_policy")?;
    if policy
        .as_deref()
        .is_some_and(|raw| raw != "{}" && raw != "null")
    {
        return Err(super::unsupported(
            "project execution workspace policy is configured",
        ));
    }
    let source_type: String = row.try_get("source_type")?;
    let visibility: String = row.try_get("visibility")?;
    let cwd: Option<String> = row.try_get("cwd")?;
    let setup: Option<String> = row.try_get("setup_command")?;
    let cleanup: Option<String> = row.try_get("cleanup_command")?;
    let remote_provider: Option<String> = row.try_get("remote_provider")?;
    let remote_ref: Option<String> = row.try_get("remote_workspace_ref")?;
    let shared_key: Option<String> = row.try_get("shared_workspace_key")?;
    if source_type != "local_path"
        || visibility != "default"
        || setup.is_some()
        || cleanup.is_some()
        || remote_provider.is_some()
        || remote_ref.is_some()
        || shared_key.is_some()
    {
        return Err(super::unsupported(
            "project workspace is not a plain local path",
        ));
    }
    let cwd = cwd.ok_or_else(|| invalid("primary project workspace has no cwd"))?;
    let id: String = row.try_get("id")?;
    Ok(ResolvedWorkspace {
        id,
        cwd: canonical_cwd(Path::new(&cwd))?,
    })
}

pub(super) fn canonical_cwd(path: &Path) -> Result<PathBuf> {
    if !path.is_absolute()
        || path
            .components()
            .any(|component| matches!(component, std::path::Component::ParentDir))
    {
        return Err(invalid("resolved cwd must be absolute and normalized"));
    }
    let metadata =
        fs::symlink_metadata(path).map_err(|_| invalid("resolved cwd is unavailable"))?;
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return Err(super::unsupported(
            "resolved cwd must be a real local directory",
        ));
    }
    path.canonicalize()
        .map_err(|_| invalid("resolved cwd is unavailable"))
}

pub(super) fn validate_managed_cwd(path: &Path, workspace_home: &Path) -> Result<PathBuf> {
    if path.starts_with(workspace_home) {
        let canonical = canonical_cwd(path)?;
        if canonical.starts_with(workspace_home) {
            return Ok(canonical);
        }
    }
    Err(invalid("managed Agent cwd escaped its trusted workspace"))
}

pub(super) fn resolve_managed_profile_home(
    root: &Path,
    profile_id: &str,
    provider: &str,
) -> Result<PathBuf> {
    let expected = if profile_id == "default" {
        root.to_path_buf()
    } else {
        root.join("profiles").join(profile_id)
    };
    let unavailable = || invalid(format_args!("selected {provider} profile is unavailable"));
    let metadata = fs::symlink_metadata(&expected).map_err(|_| unavailable())?;
    if !metadata.is_dir() || metadata.file_type().is_symlink() {
        return Err(invalid(format_args!(
            "selected {provider} profile is not a real directory"
        )));
    }
    let canonical = expected.canonicalize().map_err(|_| unavailable())?;
    let root = root
        .canonicalize()
        .map_err(|_| invalid(format_args!("{provider} profile root is unavailable")))?;
    if !canonical.starts_with(&root) {
        return Err(invalid(format_args!(
            "selected {provider} profile escaped its trusted root"
        )));
    }
    Ok(canonical)
}

pub(super) fn resolve_cli_profile_home(
    root: &Path,
    operator_home: &Path,
    profile_id: &str,
    provider: &str,
    config_dir_name: &str,
) -> Result<PathBuf> {
    let operator_profile = profile_id == "operator-default";
    let (profile_home, profile_label) = if operator_profile {
        (
            operator_home.canonicalize().map_err(|_| {
                invalid(format_args!(
                    "operator {provider} profile home is unavailable"
                ))
            })?,
            "operator",
        )
    } else {
        (
            resolve_managed_profile_home(root, profile_id, provider)?,
            "selected",
        )
    };
    let config_dir = profile_home.join(config_dir_name);
    let metadata = fs::symlink_metadata(&config_dir).map_err(|_| {
        invalid(format_args!(
            "{profile_label} {provider} profile has no {config_dir_name} directory"
        ))
    })?;
    let invalid_path = || {
        invalid(format_args!(
            "{profile_label} {provider} profile {config_dir_name} path is invalid"
        ))
    };
    if !metadata.is_dir() || metadata.file_type().is_symlink() {
        return Err(invalid_path());
    }
    if operator_profile && config_dir.canonicalize().map_err(|_| invalid_path())? != config_dir {
        return Err(invalid_path());
    }
    Ok(profile_home)
}

pub(super) fn managed_profile_home(
    root: &Path,
    organization_id: &str,
    agent_id: &str,
    profile_id: &str,
) -> Result<PathBuf> {
    let expected = root.join(organization_id).join(agent_id).join(profile_id);
    let mut cursor = expected.as_path();
    while !cursor.exists() {
        cursor = cursor
            .parent()
            .ok_or_else(|| invalid("managed Codex profile path is invalid"))?;
    }
    let existing = cursor
        .canonicalize()
        .map_err(|_| invalid("managed Codex profile root is unavailable"))?;
    if !existing.starts_with(root) {
        return Err(invalid(
            "managed Codex profile path escaped its trusted root",
        ));
    }
    if expected.exists() {
        let canonical = expected
            .canonicalize()
            .map_err(|_| invalid("managed Codex profile path is unavailable"))?;
        if !canonical.starts_with(root) || !canonical.is_dir() {
            return Err(invalid(
                "managed Codex profile path escaped its trusted root",
            ));
        }
        Ok(canonical)
    } else {
        Ok(expected)
    }
}

#[cfg(test)]
mod selected_codex_config_tests {
    use super::read_codex_config_nofollow;
    use std::fs;

    #[test]
    fn profile_config_read_is_bounded_and_regular_file_only() {
        let root = tempfile::tempdir().expect("temporary Codex profile");
        let config = root.path().join("config.toml");
        fs::write(&config, b"safe profile config").expect("write fixture config");
        assert_eq!(
            read_codex_config_nofollow(&config, 32).expect("bounded config read"),
            b"safe profile config"
        );
        assert!(read_codex_config_nofollow(&config, 8).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn profile_config_read_does_not_follow_symlinks() {
        let root = tempfile::tempdir().expect("temporary Codex profile");
        let target = root.path().join("target.toml");
        let link = root.path().join("config.toml");
        fs::write(&target, b"safe profile config").expect("write fixture target");
        std::os::unix::fs::symlink(&target, &link).expect("create config symlink");
        assert!(read_codex_config_nofollow(&link, 32).is_err());
    }
}
