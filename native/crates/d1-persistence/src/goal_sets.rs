use crate::{CommittedMutation, Outcome, ResultState, StoreError, transaction};
use rudder_project_goal_link_core::ProjectGoalSetReplacementCommand;
use serde_json::json;
use sqlx::Row;

/// Persist the complete Project goal set as one fenced business mutation.
///
/// The join-table replacement, legacy `projects.goal_id` projection, mutation
/// version, activity row, and immutable receipt all share the caller's
/// transaction. Any failed step is rolled back by `transaction::finish`.
pub(crate) async fn apply(
    tx: &mut transaction::Tx<'_>,
    command: ProjectGoalSetReplacementCommand,
    metadata: &transaction::Metadata,
) -> Result<CommittedMutation, StoreError> {
    // A goal-only Project PATCH follows the public Node route's organization-
    // scoped Agent policy, matching the mixed Project PATCH transaction.
    let scope = transaction::lock_scope_for_project_patch(tx, metadata).await?;
    if let Some(receipt) = transaction::replay(tx, metadata).await? {
        return Ok(receipt);
    }
    metadata.check_fresh(scope.version, scope.fence_epoch)?;

    let view = command.as_integration_view()?;
    let context = view.context();
    let project_id = context.project_id();
    lock_primary_goal(tx, project_id, &metadata.org).await?;

    let existing = sqlx::query(
        "SELECT org_id::text, goal_id::text
         FROM project_goals
         WHERE project_id=$1::uuid
         ORDER BY goal_id
         FOR UPDATE",
    )
    .bind(project_id)
    .fetch_all(&mut **tx)
    .await?;
    for row in existing {
        checked_goal_id(row, &metadata.org)?;
    }

    lock_goals(tx, &metadata.org, context.goal_ids(), StoreError::NotFound).await?;
    let state = view.resulting_state(
        scope
            .version
            .checked_add(1)
            .ok_or(StoreError::VersionRange)?,
        scope.fence_epoch,
    )?;
    state.validate_persisted()?;

    replace_goals(tx, project_id, &metadata.org, context.goal_ids()).await?;

    let updated = sqlx::query(
        "UPDATE projects
         SET goal_id=$3::uuid, updated_at=now()
         WHERE id=$1::uuid AND org_id=$2::uuid",
    )
    .bind(project_id)
    .bind(&metadata.org)
    .bind(context.primary_goal_after())
    .execute(&mut **tx)
    .await?;
    if updated.rows_affected() != 1 {
        return Err(StoreError::NotFound);
    }

    let details = json!({
        "goalIds": &state.goal_ids,
        "primaryGoalId": state.primary_goal_after,
    });
    transaction::persist(
        tx,
        metadata,
        &scope,
        transaction::Effect {
            version: state.version,
            fence_epoch: state.fence_epoch,
            outcome: Outcome::Applied,
            result: ResultState::ProjectGoalSetReplacement {
                state: Box::new(state.clone()),
                project_id: project_id.to_owned(),
                goal_ids: state.goal_ids.clone(),
                primary_goal_after: state.primary_goal_after.clone(),
                state_integrity: state.state_integrity().to_owned(),
            },
            entity_id: project_id.to_owned(),
            activity_action: None,
            activity_entity_type: None,
            details,
        },
    )
    .await
}

pub(super) async fn lock_primary_goal(
    tx: &mut transaction::Tx<'_>,
    project_id: &str,
    org_id: &str,
) -> Result<Option<String>, StoreError> {
    let project = sqlx::query(
        "SELECT goal_id::text
         FROM projects
         WHERE id=$1::uuid AND org_id=$2::uuid
         FOR UPDATE",
    )
    .bind(project_id)
    .bind(org_id)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or(StoreError::NotFound)?;
    Ok(project.try_get("goal_id")?)
}

pub(super) fn checked_goal_id(
    row: sqlx::postgres::PgRow,
    org_id: &str,
) -> Result<String, StoreError> {
    let row_org: String = row.try_get("org_id")?;
    let goal_id: String = row.try_get("goal_id")?;
    if row_org != org_id {
        return Err(StoreError::InvalidProjection);
    }
    transaction::uuid(&goal_id)?;
    Ok(goal_id)
}

pub(super) async fn replace_goals(
    tx: &mut transaction::Tx<'_>,
    project_id: &str,
    org_id: &str,
    goal_ids: &[String],
) -> Result<(), StoreError> {
    sqlx::query(
        "DELETE FROM project_goals
         WHERE project_id=$1::uuid AND org_id=$2::uuid",
    )
    .bind(project_id)
    .bind(org_id)
    .execute(&mut **tx)
    .await?;

    for goal_id in goal_ids {
        sqlx::query(
            "INSERT INTO project_goals (project_id, goal_id, org_id)
             VALUES ($1::uuid, $2::uuid, $3::uuid)",
        )
        .bind(project_id)
        .bind(goal_id)
        .bind(org_id)
        .execute(&mut **tx)
        .await?;
    }

    Ok(())
}

pub(super) async fn lock_goals(
    tx: &mut transaction::Tx<'_>,
    organization_id: &str,
    goal_ids: &[String],
    missing: StoreError,
) -> Result<(), StoreError> {
    if goal_ids.is_empty() {
        return Ok(());
    }
    let found: Vec<String> = sqlx::query_scalar(
        "SELECT id::text
         FROM goals
         WHERE org_id=$1::uuid AND id=ANY($2::text[]::uuid[])
         ORDER BY id
         FOR UPDATE",
    )
    .bind(organization_id)
    .bind(goal_ids)
    .fetch_all(&mut **tx)
    .await?;
    if found.len() != goal_ids.len() {
        return Err(missing);
    }
    Ok(())
}
