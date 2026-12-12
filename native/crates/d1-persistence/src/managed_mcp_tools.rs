//! Run-scoped catalog for the existing managed MCP `tools/list` request.
use serde::Serialize;
use serde_json::Value;
use sqlx::{PgPool, Postgres, Row, Transaction};

#[derive(Debug, thiserror::Error)]
pub enum ListError {
    #[error("Managed MCP binding is unavailable")]
    Denied,
    #[error(transparent)]
    Database(#[from] sqlx::Error),
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Tool {
    name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    description: Option<String>,
    input_schema: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    output_schema: Option<Value>,
}

struct Binding {
    connection_id: String,
    provider: String,
    transport: String,
    connection_access: String,
    binding_access: String,
}

/// The caller holds the connection lock. Keep the grant and owner decisions
/// stable until the catalog has been read.
async fn verify_grant(
    tx: &mut Transaction<'_, Postgres>,
    organization: &str,
    connection: &str,
    local_trusted: bool,
) -> Result<bool, sqlx::Error> {
    let grant = sqlx::query_as::<_, (String, Option<String>)>(
        "SELECT status, authorizing_user_id FROM mcp_oauth_grants
           WHERE connection_id=$1::uuid AND org_id=$2::uuid FOR SHARE",
    )
    .bind(connection)
    .bind(organization)
    .fetch_optional(&mut **tx)
    .await?;
    let Some((status, authorizer)) = grant else {
        return Ok(false);
    };
    if status != "active" {
        return Ok(false);
    }
    let Some(authorizer) = authorizer else {
        return Ok(local_trusted);
    };
    let member = sqlx::query_scalar::<_, bool>(
        "SELECT true FROM organization_memberships
           WHERE org_id=$1::uuid AND principal_type='user' AND principal_id=$2
             AND status='active' AND membership_role='owner' FOR SHARE",
    )
    .bind(organization)
    .bind(&authorizer)
    .fetch_optional(&mut **tx)
    .await?;
    if member.is_some() {
        return Ok(true);
    }
    Ok(sqlx::query_scalar::<_, bool>(
        "SELECT true FROM instance_user_roles WHERE user_id=$1 AND role='instance_admin' FOR SHARE",
    )
    .bind(authorizer)
    .fetch_optional(&mut **tx)
    .await?
    .is_some())
}

fn allowed_names<'a>(snapshot: &'a Value, binding: &str) -> Option<&'a [Value]> {
    let mut matches = snapshot["managedMcpPolicySnapshot"]
        .as_array()?
        .iter()
        .filter(|entry| entry["bindingId"].as_str() == Some(binding));
    let entry = matches.next()?;
    if matches.next().is_some()
        || !matches!(
            entry["accessMode"].as_str(),
            Some("none" | "read_only" | "read_write" | "provider_granted" | "full")
        )
        || entry["toolPolicy"]["mode"] != "allowlist"
    {
        return None;
    }
    let names = entry["toolPolicy"]["allowedToolNames"].as_array()?;
    names.iter().all(Value::is_string).then_some(names)
}

fn access(binding: &Binding) -> &str {
    match (binding.binding_access.as_str(), binding.provider.as_str()) {
        ("none", _) => "none",
        ("full", "custom") => "full",
        ("provider_granted", "notion") => "provider_granted",
        (_, "custom" | "notion") => "none",
        (_, _) if binding.connection_access == "read_only" => "read_only",
        (access, _) => access,
    }
}

fn permits(access: &str, capability: &str) -> bool {
    match access {
        "full" => true,
        "none" => false,
        _ => {
            capability == "read"
                || capability == "normal_write"
                    && matches!(access, "read_write" | "provider_granted")
        }
    }
}

pub async fn list_tools(
    pool: &PgPool,
    organization: &str,
    agent: &str,
    run: &str,
    reference: &str,
    local_trusted: bool,
) -> Result<Vec<Tool>, ListError> {
    let mut tx = pool.begin().await?;
    // Release a blocked database transaction before the Node bridge times out.
    sqlx::query("SET LOCAL statement_timeout = '2s'")
        .execute(&mut *tx)
        .await?;
    let snapshot = sqlx::query_scalar::<_, Option<Value>>(
        "SELECT context_snapshot FROM heartbeat_runs
           WHERE org_id=$1::uuid AND agent_id=$2::uuid AND id=$3::uuid AND status='running'",
    )
    .bind(organization)
    .bind(agent)
    .bind(run)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or(ListError::Denied)?;
    let row = sqlx::query(
        "SELECT c.id::text AS connection_id, c.provider, c.transport,
                c.access_mode AS connection_access, b.access_mode AS binding_access, b.enabled_tool_ids
           FROM agent_custom_integration_bindings b
           JOIN mcp_connections c ON c.id=b.connection_id AND c.org_id=b.org_id
           WHERE b.org_id=$1::uuid AND b.agent_id=$2::uuid AND b.id=$3::uuid AND b.status='active'
             AND c.enabled AND c.status='active' AND (c.provider='custom' OR c.canonical_state='canonical')
           FOR SHARE OF c",
    )
    .bind(organization)
    .bind(agent)
    .bind(reference)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or(ListError::Denied)?;
    let binding = Binding {
        connection_id: row.try_get("connection_id")?,
        provider: row.try_get("provider")?,
        transport: row.try_get("transport")?,
        connection_access: row.try_get("connection_access")?,
        binding_access: row.try_get("binding_access")?,
    };
    if binding.transport == "legacy_manual" {
        return Err(ListError::Denied);
    }
    if !matches!(binding.provider.as_str(), "custom" | "github")
        && !verify_grant(&mut tx, organization, &binding.connection_id, local_trusted)
            .await
            .map_err(|_| ListError::Denied)?
    {
        // The compatibility list transaction rolled back the reauthorization
        // transition on denial. Listing leaves those persisted rows alone.
        return Err(ListError::Denied);
    }
    let names = snapshot
        .as_ref()
        .and_then(|snapshot| allowed_names(snapshot, reference))
        .ok_or(ListError::Denied)?;
    let enabled: sqlx::types::Json<Vec<String>> = row.try_get("enabled_tool_ids")?;
    // UUID lookup preserves the database's input validation. The text match
    // preserves the stored list's exact comparison with canonical tool IDs.
    let rows = sqlx::query(
        "SELECT rudder_tool_name, description, input_schema, output_schema, capability_class
           FROM custom_integration_tools WHERE org_id=$1::uuid AND connection_id=$2::uuid
             AND status='active' AND enabled AND removed_at IS NULL
             AND id=ANY($3::text[]::uuid[]) AND id::text=ANY($3::text[])",
    )
    .bind(organization)
    .bind(&binding.connection_id)
    .bind(&enabled.0)
    .fetch_all(&mut *tx)
    .await?;
    let names = names
        .iter()
        .filter_map(Value::as_str)
        .collect::<std::collections::HashSet<_>>();
    let access = access(&binding);
    let mut selected = Vec::new();
    for row in rows {
        let name: String = row.try_get("rudder_tool_name")?;
        let capability: &str = row.try_get("capability_class")?;
        if names.contains(name.as_str()) && permits(access, capability) {
            selected.push(Tool {
                name,
                description: row
                    .try_get::<Option<String>, _>("description")?
                    .filter(|description| !description.is_empty()),
                input_schema: row.try_get("input_schema")?,
                output_schema: row
                    .try_get::<Option<Value>, _>("output_schema")?
                    .filter(|schema| !schema.is_null()),
            });
        }
    }
    tx.commit().await?;
    Ok(selected)
}
