//! Trigger creation for host flows that already authorized and saved the parent.
use super::*;
use serde::{Deserialize, Serialize};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HostTriggerCreate {
    organization_id: String,
    automation_id: String,
    origin: Origin,
    trigger: Trigger,
    api_url: String,
}

#[derive(Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Origin {
    Chat {
        agent_id: String,
        user_id: Option<String>,
        run_id: Option<String>,
        conversation_id: String,
    },
    Import {
        user_id: Option<String>,
    },
}

// Bundles already apply their manifest rules. Preserve their accepted labels
// and integer replay windows when passing a trigger to the shared writer.
#[derive(Deserialize, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Trigger {
    Schedule {
        label: Option<String>,
        #[serde(default = "default_enabled")]
        enabled: bool,
        cron_expression: String,
        #[serde(default = "default_timezone")]
        timezone: String,
    },
    Webhook {
        label: Option<String>,
        #[serde(default = "default_enabled")]
        enabled: bool,
        #[serde(default)]
        signing_mode: SigningMode,
        #[serde(default = "default_replay_window")]
        replay_window_sec: i32,
    },
    Api {
        label: Option<String>,
        #[serde(default = "default_enabled")]
        enabled: bool,
    },
}

#[derive(Default, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum SigningMode {
    #[default]
    Bearer,
    HmacSha256,
}

fn default_enabled() -> bool {
    true
}

fn default_timezone() -> String {
    "UTC".to_owned()
}

fn default_replay_window() -> i32 {
    300
}

fn host_id(raw: &str) -> Result<String> {
    Uuid::parse_str(raw)
        .map(|id| id.to_string())
        .map_err(|_| http(400, "Invalid Automation host trigger creation request"))
}

pub async fn execute_host_trigger_create(
    pool: &PgPool,
    command: HostTriggerCreate,
) -> Result<(u16, Value)> {
    let org = host_id(&command.organization_id)?;
    let id = host_id(&command.automation_id)?;
    if matches!(command.origin, Origin::Chat { .. })
        && !matches!(command.trigger, Trigger::Schedule { .. })
    {
        return Err(http(
            422,
            "Chat can only create scheduled Automation triggers",
        ));
    }
    let input = serde_json::to_value(command.trigger)?;
    let mut tx = pool.begin().await?;
    let automation = projection::automation(&mut tx, &id, true)
        .await?
        .filter(|row| row["orgId"] == org)
        .ok_or_else(|| http(404, "Automation not found"))?;

    let agent_id;
    let conversation_id;
    let actor;
    let creator = match &command.origin {
        Origin::Chat {
            agent_id: agent,
            user_id,
            run_id,
            conversation_id: conversation,
        } => {
            agent_id = host_id(agent)?;
            if automation["assigneeAgentId"] != agent_id {
                return Err(http(
                    403,
                    "Chat agent does not match the Automation assignee",
                ));
            }
            conversation_id = host_id(conversation)?;
            let conversation_exists = sqlx::query_scalar::<_, bool>(
                "SELECT EXISTS(SELECT 1 FROM chat_conversations WHERE id=$1::uuid AND org_id=$2::uuid)",
            )
            .bind(&conversation_id)
            .bind(&org)
            .fetch_one(&mut *tx)
            .await?;
            if !conversation_exists {
                return Err(http(404, "Chat conversation not found"));
            }
            actor = Actor {
                kind: "agent",
                id: &agent_id,
                run_id: run_id.as_deref(),
                local_implicit: false,
            };
            triggers::Creator::Chat {
                actor: &actor,
                user_id: user_id.as_deref(),
                conversation_id: &conversation_id,
            }
        }
        Origin::Import { user_id } => triggers::Creator::Import {
            user_id: user_id.as_deref(),
        },
    };
    let result = triggers::create(
        &mut tx,
        &org,
        creator,
        &automation,
        &input,
        &command.api_url,
    )
    .await?;
    tx.commit().await?;
    Ok((201, result))
}
