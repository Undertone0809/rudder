use super::Result;
use super::common::Audit;
use serde_json::Value;
pub(super) async fn audit(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    org: &str,
    audit: &Audit,
    action: &str,
    entity_type: &str,
    entity_id: &str,
    details: Option<&Value>,
) -> Result<()> {
    crate::activity::write_activity(
        tx,
        org,
        &crate::activity::ActivityActor::new(
            audit.actor_type,
            &audit.actor_id,
            audit.run_id.as_deref(),
        ),
        action,
        entity_type,
        entity_id,
        details,
    )
    .await?;
    Ok(())
}
