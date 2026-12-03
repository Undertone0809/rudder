//! Automation creation for host flows that already authorized the operation.
use super::*;
use serde::{Deserialize, Serialize};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HostCreate {
    organization_id: String,
    origin: Origin,
    definition: Value,
    triggers: Vec<Trigger>,
}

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

impl Origin {
    fn canonicalize(&mut self, message: &'static str) -> Result<()> {
        if let Self::Chat {
            agent_id,
            conversation_id,
            ..
        } = self
        {
            *agent_id = host_id(agent_id, message)?;
            *conversation_id = host_id(conversation_id, message)?;
        }
        Ok(())
    }

    async fn creator<'a>(
        &'a self,
        tx: &mut Tx<'_>,
        org: &str,
        assignee_id: Option<&str>,
        check_plan_mode: bool,
    ) -> Result<Creator<'a>> {
        match self {
            Self::Chat {
                agent_id,
                user_id,
                run_id,
                conversation_id,
            } => {
                if assignee_id.and_then(|id| Uuid::parse_str(id).ok())
                    != Uuid::parse_str(agent_id).ok()
                {
                    return Err(http(
                        403,
                        "Chat agent does not match the Automation assignee",
                    ));
                }
                let plan_mode = sqlx::query_scalar::<_, bool>(
                    "SELECT plan_mode FROM chat_conversations WHERE id=$1::uuid AND org_id=$2::uuid",
                )
                .bind(conversation_id)
                .bind(org)
                .fetch_optional(&mut **tx)
                .await?
                .ok_or_else(|| http(404, "Chat conversation not found"))?;
                if check_plan_mode && plan_mode {
                    return Err(http(422, "Plan mode cannot create automations"));
                }
                Ok(Creator::Chat {
                    actor: Actor {
                        kind: "agent",
                        id: agent_id,
                        run_id: run_id.as_deref(),
                        local_implicit: false,
                    },
                    user_id: user_id.as_deref(),
                    conversation_id,
                })
            }
            Self::Import { user_id } => Ok(Creator::Import {
                user_id: user_id.as_deref(),
            }),
        }
    }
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

fn host_id(raw: &str, message: &'static str) -> Result<String> {
    Uuid::parse_str(raw)
        .map(|id| id.to_string())
        .map_err(|_| http(400, message))
}

pub async fn execute_host_create(pool: &PgPool, mut command: HostCreate) -> Result<(u16, Value)> {
    let invalid = "Invalid Automation host creation request";
    let org = host_id(&command.organization_id, invalid)?;
    command.origin.canonicalize(invalid)?;
    let mut definition = match &command.origin {
        Origin::Chat { .. } => {
            if !matches!(command.triggers.as_slice(), [Trigger::Schedule { .. }]) {
                return Err(http(
                    422,
                    "Chat must create exactly one scheduled Automation trigger",
                ));
            }
            normalize_input(Operation::Create, command.definition)?
        }
        Origin::Import { .. } => {
            let mut definition = validation::normalize_import_definition(command.definition)?;
            definition["outputMode"] = json!("track_issue");
            definition
        }
    };
    definition["notifyOnIssueCreated"] = json!(false);

    let mut tx = pool.begin().await?;
    let creator = command
        .origin
        .creator(&mut tx, &org, text(&definition, "assigneeAgentId"), true)
        .await?;
    let automation = definitions::create(&mut tx, &org, creator, &definition).await?;
    let mut rows = Vec::with_capacity(command.triggers.len());
    for trigger in command.triggers {
        let input = serde_json::to_value(trigger)?;
        let created = triggers::create(&mut tx, &org, creator, &automation, &input, None).await?;
        rows.push(created.trigger);
    }
    tx.commit().await?;
    Ok((201, json!({"automation": automation, "triggers": rows})))
}

// Older Node hosts have already saved the parent when calling this endpoint.
pub async fn execute_host_trigger_create(
    pool: &PgPool,
    mut command: HostTriggerCreate,
) -> Result<(u16, Value)> {
    let invalid = "Invalid Automation host trigger creation request";
    let org = host_id(&command.organization_id, invalid)?;
    let id = host_id(&command.automation_id, invalid)?;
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

    command.origin.canonicalize(invalid)?;
    let creator = command
        .origin
        .creator(&mut tx, &org, text(&automation, "assigneeAgentId"), false)
        .await?;
    let result = triggers::create(
        &mut tx,
        &org,
        creator,
        &automation,
        &input,
        Some(&command.api_url),
    )
    .await?;
    tx.commit().await?;
    Ok((201, result.receipt()))
}
