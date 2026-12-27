use crate::native_agent_jwt::NativeAgentJwtIdentity;
use crate::native_bearer_auth;
use crate::native_session_auth::{self, NativeSessionIdentity};
use crate::public_ingress_config::NativeSessionAuthKind;
use crate::{ActorIdentity, PgConnection};
use rudder_d1_persistence::agent_core::{NativeAgentAccess, NativeAgentAuthorizer};
use std::{future::Future, pin::Pin};

pub(super) enum MemberDirectoryNativeAuth<'a> {
    Bearer {
        actor: &'a ActorIdentity,
        session_id: &'a str,
        token_hash: &'a str,
    },
    Session {
        identity: &'a NativeSessionIdentity,
        kind: NativeSessionAuthKind,
    },
    SignedSession {
        user_id: &'a str,
        session_id: &'a str,
    },
    AgentJwt {
        identity: std::borrow::Cow<'a, NativeAgentJwtIdentity>,
    },
    LocalImplicit,
}

pub(super) use rudder_d1_persistence::agent_core::NativeAgentAccess as MemberDirectoryNativeAccess;

/// Start a snapshot for native revalidation and the protected reads. The
/// caller owns commit/rollback and chooses the route-specific error response.
pub(super) async fn read_snapshot(
    pool: &sqlx::PgPool,
) -> Result<sqlx::Transaction<'static, sqlx::Postgres>, sqlx::Error> {
    let mut tx = pool.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
        .execute(&mut *tx)
        .await?;
    Ok(tx)
}

impl MemberDirectoryNativeAuth<'_> {
    pub(super) async fn revalidate(
        &self,
        connection: &mut PgConnection,
        org_id: &str,
    ) -> Result<MemberDirectoryNativeAccess, sqlx::Error> {
        match self {
            Self::Bearer {
                actor,
                session_id,
                token_hash,
            } => {
                native_bearer_auth::revalidate_native_bearer_in_snapshot(
                    connection,
                    token_hash,
                    Some(org_id),
                    actor,
                    session_id,
                )
                .await
            }
            Self::Session { identity, kind } => {
                native_session_auth::revalidate_in_snapshot(connection, identity, org_id, *kind)
                    .await
            }
            Self::SignedSession {
                user_id,
                session_id,
            } => {
                native_session_auth::revalidate_signed_session_in_snapshot(
                    connection, user_id, session_id, org_id,
                )
                .await
            }
            Self::AgentJwt { identity } => {
                native_bearer_auth::revalidate_native_agent_jwt_in_snapshot(
                    connection,
                    identity,
                    Some(org_id),
                )
                .await
            }
            // This identity is issued only by the public ingress after both
            // the configured listener bind and the actual socket peer are
            // verified as numeric loopback. It is the existing local-trusted
            // full-control Board actor and has no user row to revalidate.
            Self::LocalImplicit => Ok(MemberDirectoryNativeAccess::Authorized),
        }
    }
}

impl NativeAgentAuthorizer for MemberDirectoryNativeAuth<'_> {
    fn revalidate<'a>(
        &'a self,
        connection: &'a mut PgConnection,
        org_id: &'a str,
    ) -> Pin<Box<dyn Future<Output = Result<NativeAgentAccess, sqlx::Error>> + Send + 'a>> {
        Box::pin(self.revalidate(connection, org_id))
    }
}
