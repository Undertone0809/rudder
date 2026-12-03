use super::*;
use sqlx::postgres::{PgConnectOptions, PgPoolOptions};

const INSTALLATION: &str = "local-test-installation";

async fn disposable_pool() -> PgPool {
    let url = std::env::var("RUDDER_HOSTED_IDENTITY_TEST_DATABASE_URL")
        .expect("set a migrated, disposable PostgreSQL database URL");
    let options = url.parse::<PgConnectOptions>().unwrap();
    assert!(matches!(
        options.get_host(),
        "127.0.0.1" | "localhost" | "::1"
    ));
    assert!(
        options
            .get_database()
            .is_some_and(|db| db.ends_with("_test"))
    );
    PgPoolOptions::new()
        .max_connections(4)
        .connect_with(options)
        .await
        .expect("connect to the disposable identity test database")
}

async fn account(pool: &PgPool) -> (String, String, String) {
    let user = Uuid::new_v4().to_string();
    let device = Uuid::new_v4().to_string();
    let email = format!("{user}@identity.test");
    sqlx::query(
        r#"INSERT INTO rudder_identity."user" (id, email, name) VALUES ($1, $2, 'Test Account')"#,
    )
    .bind(&user)
    .bind(&email)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query("INSERT INTO rudder_identity.identity_device (id, user_id, installation_id, display_name) VALUES ($1, $2, $3, 'Test Client')")
        .bind(&device).bind(&user).bind(INSTALLATION).execute(pool).await.unwrap();
    (user, device, email)
}

async fn grant(pool: &PgPool, user: &str, device: &str, expires_at: DateTime<Utc>) -> String {
    let code = Uuid::new_v4().to_string();
    let hash = URL_SAFE_NO_PAD.encode(Sha256::digest(code.as_bytes()));
    sqlx::query("INSERT INTO rudder_identity.server_exchange_code (id, code_hash, user_id, device_id, installation_id, audience, jti, expires_at) VALUES ($1,$2,$3,$4,$5,$5,$1,$6)")
        .bind(&code).bind(hash).bind(user).bind(device).bind(INSTALLATION).bind(expires_at)
        .execute(pool).await.unwrap();
    code
}

async fn mark_primary(pool: &PgPool, user: &str, email: &str) {
    sqlx::query("INSERT INTO rudder_identity.account_email (id, user_id, email, normalized_email, verified_at, is_primary) VALUES ($1,$2,$3,$3,now(),true)")
        .bind(user).bind(user).bind(email).execute(pool).await.unwrap();
}

async fn exchange_state(pool: &PgPool, code: &str) -> (bool, i64) {
    sqlx::query_as(
        "SELECT consumed_at IS NOT NULL, (SELECT count(*) FROM rudder_identity.security_event WHERE event_type='server.exchange.consumed' AND metadata->>'jti'=$1) FROM rudder_identity.server_exchange_code WHERE id=$1",
    ).bind(code).fetch_one(pool).await.unwrap()
}

fn exchange_input(code: &str) -> ServerExchangeInput<'_> {
    ServerExchangeInput {
        code,
        expected_audience: INSTALLATION,
        expected_installation_id: INSTALLATION,
    }
}

#[tokio::test]
#[ignore = "requires a migrated loopback PostgreSQL database named *_test"]
async fn one_exchange_commits_with_one_audit_and_rolled_back_grants_can_retry() {
    let pool = disposable_pool().await;
    let (user, device, email) = account(&pool).await;
    let valid_until = Utc::now() + chrono::Duration::minutes(5);
    let code = grant(&pool, &user, &device, valid_until).await;
    let expired = grant(
        &pool,
        &user,
        &device,
        Utc::now() - chrono::Duration::seconds(10),
    )
    .await;

    for rejected in [
        ServerExchangeInput {
            expected_audience: "other",
            ..exchange_input(&code)
        },
        ServerExchangeInput {
            expected_audience: "other",
            expected_installation_id: "other",
            ..exchange_input(&code)
        },
        exchange_input(&expired),
        exchange_input(&code), // The account has no primary email yet.
    ] {
        let rejected_code = rejected.code;
        assert!(matches!(
            consume_server_exchange_code(&pool, rejected).await,
            Err(ServerExchangeError::InvalidGrant)
        ));
        assert_eq!(exchange_state(&pool, rejected_code).await, (false, 0));
    }

    mark_primary(&pool, &user, &email).await;
    let constraint = format!("reject_exchange_{}", Uuid::new_v4().simple());
    sqlx::query(&format!("ALTER TABLE rudder_identity.security_event ADD CONSTRAINT {constraint} CHECK (event_type <> 'server.exchange.consumed' OR metadata->>'jti' <> '{code}')"))
        .execute(&pool).await.unwrap();
    let interrupted = consume_server_exchange_code(&pool, exchange_input(&code)).await;
    sqlx::query(&format!(
        "ALTER TABLE rudder_identity.security_event DROP CONSTRAINT {constraint}"
    ))
    .execute(&pool)
    .await
    .unwrap();
    assert!(matches!(interrupted, Err(ServerExchangeError::Database(_))));
    assert_eq!(exchange_state(&pool, &code).await, (false, 0));

    let (first, second) = tokio::join!(
        consume_server_exchange_code(&pool, exchange_input(&code)),
        consume_server_exchange_code(&pool, exchange_input(&code)),
    );
    let accepted = match (first, second) {
        (Ok(value), Err(ServerExchangeError::InvalidGrant))
        | (Err(ServerExchangeError::InvalidGrant), Ok(value)) => value,
        _ => panic!("the shared database must allow exactly one consumption"),
    };
    assert_eq!(accepted.subject, user);
    assert_eq!(accepted.email, email);
    assert_eq!(accepted.name, "Test Account");
    assert_eq!(accepted.audience, INSTALLATION);
    assert_eq!(accepted.installation_id, INSTALLATION);
    assert_eq!(accepted.jti, code);
    assert_eq!(
        accepted.expires_at.timestamp_millis(),
        valid_until.timestamp_millis()
    );
    assert_eq!(exchange_state(&pool, &code).await, (true, 1));
    let metadata: serde_json::Value = sqlx::query_scalar("SELECT metadata FROM rudder_identity.security_event WHERE event_type='server.exchange.consumed' AND metadata->>'jti'=$1")
        .bind(&code).fetch_one(&pool).await.unwrap();
    assert_eq!(
        metadata,
        json!({"audience":INSTALLATION,"installationId":INSTALLATION,"jti":code})
    );
}
