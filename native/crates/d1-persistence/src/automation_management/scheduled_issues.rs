//! Claim one trigger and admit all its due Issue runs in the same transaction.
use super::*;
use crate::goal_writes::lock_organization;

pub async fn tick_scheduled_issues(pool: &PgPool, now: i64) -> Result<u64> {
    let due = sqlx::query_as::<_, (String, String, String)>(
        "SELECT a.org_id::text, a.id::text, t.id::text
         FROM automation_triggers t JOIN automations a ON a.id=t.automation_id AND a.org_id=t.org_id
         WHERE t.kind='schedule' AND t.enabled AND a.status='active' AND a.output_mode='track_issue'
           AND t.next_run_at <= to_timestamp($1::double precision / 1000)
         ORDER BY t.next_run_at, t.created_at, t.id",
    )
    .bind(now)
    .fetch_all(pool)
    .await?;
    let mut dispatched = 0;
    let mut first_error = None;
    for (org, id, trigger) in due {
        // A malformed legacy schedule must not deprive later organizations
        // of their tick. The failed trigger remains due for the next pass.
        match claim(pool, now, &org, &id, &trigger).await {
            Ok(count) => dispatched += count,
            Err(err) => {
                first_error.get_or_insert(err);
            }
        }
    }
    first_error.map_or(Ok(dispatched), Err)
}

async fn claim(pool: &PgPool, now: i64, org: &str, id: &str, trigger: &str) -> Result<u64> {
    let mut tx = pool.begin().await?;
    // A checkout can hold the assignee or parent row before it waits for
    // the organization. Lock contention rolls this claim back for a later pass.
    sqlx::query("SET LOCAL lock_timeout = '500ms'")
        .execute(&mut *tx)
        .await?;
    // Take the Issue writer's organization lock first. The initial scan
    // is only a hint, so revalidate both owners and the due time under lock.
    match lock_organization(&mut tx, org).await {
        Ok(()) => {}
        Err(crate::StoreError::NotFound | crate::StoreError::NotOwned) => return Ok(0),
        Err(crate::StoreError::Database(error)) => return Err(error.into()),
        Err(error) => return Err(http(500, error.to_string())),
    }
    // Manual dispatch can hold the Automation while creating an Issue on
    // another connection. Never wait for that connection under the org lock.
    if sqlx::query(
        "SELECT id FROM automations WHERE id=$1::uuid AND org_id=$2::uuid AND status='active'
        AND output_mode='track_issue' FOR UPDATE SKIP LOCKED",
    )
    .bind(id)
    .bind(org)
    .fetch_optional(&mut *tx)
    .await?
    .is_none()
    {
        return Ok(0);
    }
    let Some(a) = projection::automation(&mut tx, id, false).await? else {
        return Ok(0);
    };
    let Some((cron, zone, due_at)) = sqlx::query_as::<_, (String, String, i64)>(
            "SELECT cron_expression, timezone, floor(extract(epoch FROM next_run_at)*1000)::bigint
             FROM automation_triggers WHERE id=$1::uuid AND automation_id=$2::uuid AND org_id=$3::uuid
             AND kind='schedule' AND enabled AND cron_expression IS NOT NULL AND timezone IS NOT NULL
             AND next_run_at<=to_timestamp($4::double precision/1000) FOR UPDATE SKIP LOCKED"
        )
        .bind(trigger)
        .bind(id)
        .bind(org)
        .bind(now)
        .fetch_optional(&mut *tx)
        .await? else { return Ok(0); };
    let catch_up = a["catchUpPolicy"] == "enqueue_missed_with_cap";
    let mut cursor = if catch_up { due_at } else { now };
    let mut count = 0;
    let next = loop {
        let next = schedule::next_tick(&cron, &zone, cursor)?;
        issue_dispatch::dispatch(
            &mut tx,
            &a,
            issue_dispatch::Delivery {
                actor: None,
                source: "schedule",
                trigger: Some(trigger),
                key: None,
                payload: None,
            },
        )
        .await?;
        count += 1;
        match next {
            Some(t) if t <= now && count < 25 && catch_up => cursor = t,
            _ => break next,
        }
    };
    sqlx::query("UPDATE automation_triggers SET next_run_at=$3::timestamptz WHERE org_id=$1::uuid AND id=$2::uuid")
            .bind(org).bind(trigger).bind(next.map(schedule::stamp).transpose()?).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(count)
}
