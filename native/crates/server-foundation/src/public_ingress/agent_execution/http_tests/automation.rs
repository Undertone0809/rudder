use super::*;
use hmac::{Hmac, Mac};
use sha2::Sha256;

pub(super) async fn issue_dispatch(
    pool: &sqlx::PgPool,
    client: &awc::Client,
    base: &str,
    user: &str,
    token: &str,
    agent: &str,
) {
    let create = format!("/api/orgs/{}/automations", support::ORG);
    let body = json!({
        "title":"Public dispatch", "assigneeAgentId":agent, "outputMode":"track_issue"
    });
    assert_eq!(
        call(
            client,
            base,
            token,
            Method::POST,
            &create,
            Some(body.clone())
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    sqlx::query(
        "INSERT INTO principal_permission_grants(org_id,principal_type,principal_id,permission_key)
         VALUES($1::uuid,'user',$2,'tasks:assign')",
    )
    .bind(support::ORG)
    .bind(user)
    .execute(pool)
    .await
    .unwrap();
    let (code, created) = call(client, base, token, Method::POST, &create, Some(body)).await;
    assert_eq!(code, StatusCode::CREATED, "{created}");
    let id = created["id"].as_str().unwrap();
    let run = format!("/api/automations/{id}/run");
    let request = json!({
        "source":"api","idempotencyKey":"public-issue",
        "payload":{"report":"r".repeat(1024 * 1024)}
    });
    let (code, admitted) = call(
        client,
        base,
        token,
        Method::POST,
        &run,
        Some(request.clone()),
    )
    .await;
    assert_eq!(code, StatusCode::ACCEPTED, "{admitted}");
    assert_eq!(admitted["status"], "issue_created");
    let (code, replay) = call(client, base, token, Method::POST, &run, Some(request)).await;
    assert_eq!(code, StatusCode::ACCEPTED);
    assert_eq!(replay["id"], admitted["id"]);
    let issue = admitted["linkedIssueId"].as_str().unwrap();
    let wake: String = sqlx::query_scalar(
        "SELECT id::text FROM heartbeat_runs
         WHERE org_id=$1::uuid AND execution_authority='native_rust'
           AND context_snapshot->>'issueId'=$2
           AND context_snapshot->>'source'='automation.dispatch'",
    )
    .bind(support::ORG)
    .bind(issue)
    .fetch_one(pool)
    .await
    .unwrap();
    completed(client, base, token, &wake, "succeeded").await;
    settled(pool, &wake).await;

    let post = || {
        client
            .post(format!("{base}{run}"))
            .insert_header(("authorization", format!("Bearer {token}")))
            .insert_header(("content-type", "application/json"))
    };
    let mut empty = post().send_body("").await.unwrap();
    assert_eq!(empty.status(), StatusCode::ACCEPTED);
    assert_eq!(empty.json::<Value>().await.unwrap()["source"], "manual");
    let oversized = post()
        .send_body(vec![b' '; 10 * 1024 * 1024 + 1])
        .await
        .unwrap();
    assert_eq!(oversized.status(), StatusCode::PAYLOAD_TOO_LARGE);

    let triggers = format!("/api/automations/{id}/triggers");
    for mode in ["hmac_sha256", "bearer"] {
        let (code, created) = call(
            client,
            base,
            token,
            Method::POST,
            &triggers,
            Some(json!({"kind":"webhook","signingMode":mode,"replayWindowSec":300})),
        )
        .await;
        assert_eq!(code, StatusCode::CREATED);
        let public_id = created["trigger"]["publicId"].as_str().unwrap();
        let secret = created["secretMaterial"]["webhookSecret"].as_str().unwrap();
        let url = format!("{base}/api/automation-triggers/public/{public_id}/fire");
        let body = r#"{"fixture": true}"#;
        let stamp = time::OffsetDateTime::now_utc().unix_timestamp();
        let delivery = |stamp: i64, valid: bool, body: &'static str| {
            let request = client
                .post(&url)
                .insert_header(("content-type", "application/json"))
                .insert_header((
                    "idempotency-key",
                    if body.is_empty() { "empty" } else { "delivery" },
                ));
            if mode == "bearer" {
                let value = if valid { secret } else { "wrong" };
                request.insert_header(("authorization", format!("Bearer {value}")))
            } else {
                let mut hmac = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).unwrap();
                let signed = if valid { body } else { r#"{"fixture":true}"# };
                hmac.update(format!("{stamp}.{signed}").as_bytes());
                let signature = format!("sha256={:x}", hmac.finalize().into_bytes());
                request
                    .insert_header(("x-rudder-timestamp", stamp.to_string()))
                    .insert_header(("x-rudder-signature", signature))
            }
            .send_body(body)
        };
        if mode == "hmac_sha256" {
            let expired = delivery(stamp - 600, true, body).await.unwrap();
            assert_eq!(expired.status(), StatusCode::UNAUTHORIZED);
            let mut empty = delivery(stamp, true, "").await.unwrap();
            assert_eq!(empty.status(), StatusCode::ACCEPTED);
            assert_eq!(
                empty.json::<Value>().await.unwrap()["triggerPayload"],
                json!({})
            );
        }
        let mut first = delivery(stamp, true, body).await.unwrap();
        assert_eq!(first.status(), StatusCode::ACCEPTED);
        let result: Value = first.json().await.unwrap();
        assert_eq!(result["triggerPayload"], json!({"fixture": true}));
        assert_eq!(result["source"], "webhook");

        // Invalid redeliveries must fail before locking the organization or looking up a prior run.
        let mut held = pool.begin().await.unwrap();
        sqlx::query("SELECT id FROM organizations WHERE id=$1::uuid FOR UPDATE")
            .bind(support::ORG)
            .execute(&mut *held)
            .await
            .unwrap();
        assert_eq!(
            delivery(stamp, false, body).await.unwrap().status(),
            StatusCode::UNAUTHORIZED
        );
        held.rollback().await.unwrap();
        let mut replay = delivery(stamp, true, body).await.unwrap();
        assert_eq!(replay.status(), StatusCode::ACCEPTED);
        assert_eq!(replay.json::<Value>().await.unwrap()["id"], result["id"]);
    }
    let count: i64 =
        sqlx::query_scalar("SELECT count(*) FROM automation_runs WHERE automation_id=$1::uuid")
            .bind(id)
            .fetch_one(pool)
            .await
            .unwrap();
    assert_eq!(count, 5);
}
