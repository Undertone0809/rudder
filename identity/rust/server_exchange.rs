use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use chrono::{DateTime, Utc};
use serde_json::json;
use sha2::{Digest, Sha256};
use sqlx::PgPool;
use uuid::Uuid;

pub struct ServerExchangeInput<'a> {
    pub code: &'a str,
    pub expected_audience: &'a str,
    pub expected_installation_id: &'a str,
}

pub struct ServerExchange {
    pub subject: String,
    pub audience: String,
    pub installation_id: String,
    pub jti: String,
    pub expires_at: DateTime<Utc>,
    pub email: String,
    pub name: String,
}

#[derive(Debug, thiserror::Error)]
pub enum ServerExchangeError {
    #[error("invalid server exchange grant")]
    InvalidGrant,
    #[error("server exchange storage failed")]
    Database(#[from] sqlx::Error),
}

pub async fn consume_server_exchange_code(
    pool: &PgPool,
    input: ServerExchangeInput<'_>,
) -> Result<ServerExchange, ServerExchangeError> {
    if input.expected_audience != input.expected_installation_id {
        return Err(ServerExchangeError::InvalidGrant);
    }

    let now = Utc::now();
    let code_hash = URL_SAFE_NO_PAD.encode(Sha256::digest(input.code.as_bytes()));
    let mut transaction = pool.begin().await?;
    let exchange = sqlx::query_as::<_, (String, String, String, String, DateTime<Utc>)>(
        r#"
        UPDATE rudder_identity.server_exchange_code
        SET consumed_at = $1
        WHERE code_hash = $2
          AND audience = $3
          AND installation_id = $4
          AND expires_at > $1
          AND consumed_at IS NULL
        RETURNING user_id, installation_id, audience, jti, expires_at
        "#,
    )
    .persistent(false)
    .bind(now)
    .bind(code_hash)
    .bind(input.expected_audience)
    .bind(input.expected_installation_id)
    .fetch_optional(&mut *transaction)
    .await?;
    let Some((user_id, installation_id, audience, jti, expires_at)) = exchange else {
        transaction.rollback().await?;
        return Err(ServerExchangeError::InvalidGrant);
    };

    let account = sqlx::query_as::<_, (String, String, String)>(
        r#"
        SELECT account.id, email.normalized_email, account.name
        FROM rudder_identity."user" account
        INNER JOIN rudder_identity.account_email email
          ON email.user_id = account.id AND email.is_primary = true
        WHERE account.id = $1
        LIMIT 1
        "#,
    )
    .persistent(false)
    .bind(&user_id)
    .fetch_optional(&mut *transaction)
    .await?;
    let Some((subject, email, name)) = account else {
        transaction.rollback().await?;
        return Err(ServerExchangeError::InvalidGrant);
    };

    sqlx::query(
        r#"
        INSERT INTO rudder_identity.security_event (id, user_id, event_type, metadata)
        VALUES ($1, $2, 'server.exchange.consumed', $3)
        "#,
    )
    .persistent(false)
    .bind(Uuid::new_v4().to_string())
    .bind(&user_id)
    .bind(json!({"audience": audience, "installationId": installation_id, "jti": jti}))
    .execute(&mut *transaction)
    .await?;
    transaction.commit().await?;
    Ok(ServerExchange {
        subject,
        audience,
        installation_id,
        jti,
        expires_at,
        email,
        name,
    })
}

#[cfg(test)]
#[path = "server_exchange_tests.rs"]
mod tests;
