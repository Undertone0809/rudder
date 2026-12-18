mod credential_revocation;
mod exchange_config;
mod server_exchange;

pub use credential_revocation::recover_credential_revocation_intents;
pub use exchange_config::ExchangeConfig;
pub use server_exchange::{
    ServerExchange, ServerExchangeError, ServerExchangeInput, consume_server_exchange_code,
};

use sqlx::PgPool;
use sqlx::postgres::{PgConnectOptions, PgPoolOptions, PgSslMode};
use std::time::Duration;

/// Match the hosted Node service's one-connection pool and disabled statement
/// cache so both functions can use the existing PostgreSQL pooler.
pub fn connect_identity_db(database_url: &str) -> Result<PgPool, sqlx::Error> {
    let options = database_url.parse::<PgConnectOptions>()?;
    let ssl_mode = if matches!(options.get_host(), "localhost" | "127.0.0.1") {
        PgSslMode::Disable
    } else {
        PgSslMode::Require
    };
    Ok(PgPoolOptions::new()
        .max_connections(1)
        .acquire_timeout(Duration::from_secs(5))
        .connect_lazy_with(
            options
                .ssl_mode(ssl_mode)
                .statement_cache_capacity(0)
                // Identity does not read float columns. PgBouncer may reject
                // this SQLx startup option before any statement can run.
                .extra_float_digits(None),
        ))
}
