use crate::native_agent_jwt::NativeAgentJwtIdentity;
use crate::native_bearer_auth::{self, NativeBearerAccess};
use crate::native_session_auth::{self, NativeSessionAccess, NativeSessionIdentity};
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
        identity: &'a NativeAgentJwtIdentity,
    },
    SignedAgentClaims {
        agent_id: &'a str,
        org_id: &'a str,
        expires_at: f64,
    },
    LocalImplicit,
}

#[derive(Clone, Copy)]
pub(super) enum MemberDirectoryNativeAccess {
    Authorized,
    Unauthorized,
    Forbidden,
}

impl From<NativeBearerAccess> for MemberDirectoryNativeAccess {
    fn from(access: NativeBearerAccess) -> Self {
        match access {
            NativeBearerAccess::Authorized => Self::Authorized,
            NativeBearerAccess::Unauthorized => Self::Unauthorized,
            NativeBearerAccess::Forbidden => Self::Forbidden,
        }
    }
}

impl From<NativeSessionAccess> for MemberDirectoryNativeAccess {
    fn from(access: NativeSessionAccess) -> Self {
        match access {
            NativeSessionAccess::Authorized => Self::Authorized,
            NativeSessionAccess::Unauthorized => Self::Unauthorized,
            NativeSessionAccess::Forbidden => Self::Forbidden,
        }
    }
}

impl MemberDirectoryNativeAuth<'_> {
    pub(super) async fn revalidate(
        &self,
        connection: &mut PgConnection,
        org_id: &str,
    ) -> Result<MemberDirectoryNativeAccess, sqlx::Error> {
        let access = match self {
            Self::Bearer {
                actor,
                session_id,
                token_hash,
            } => native_bearer_auth::revalidate_native_bearer_in_snapshot(
                connection,
                token_hash,
                Some(org_id),
                actor,
                session_id,
            )
            .await?
            .into(),
            Self::Session { identity, kind } => {
                native_session_auth::revalidate_in_snapshot(connection, identity, org_id, *kind)
                    .await?
                    .into()
            }
            Self::SignedSession {
                user_id,
                session_id,
            } => native_session_auth::revalidate_signed_session_in_snapshot(
                connection, user_id, session_id, org_id,
            )
            .await?
            .into(),
            Self::AgentJwt { identity } => {
                native_bearer_auth::revalidate_native_agent_jwt_in_snapshot(
                    connection,
                    identity,
                    Some(org_id),
                )
                .await?
                .into()
            }
            Self::SignedAgentClaims {
                agent_id,
                org_id: credential_org_id,
                expires_at,
            } => native_bearer_auth::revalidate_agent_claims_in_snapshot(
                connection,
                agent_id,
                credential_org_id,
                *expires_at,
                Some(org_id),
            )
            .await?
            .into(),
            // Callers authenticate the local-trusted full-control Board on a
            // loopback listener. That identity has no database user record.
            Self::LocalImplicit => MemberDirectoryNativeAccess::Authorized,
        };
        Ok(access)
    }
}

impl NativeAgentAuthorizer for MemberDirectoryNativeAuth<'_> {
    fn revalidate<'a>(
        &'a self,
        connection: &'a mut PgConnection,
        org_id: &'a str,
    ) -> Pin<Box<dyn Future<Output = Result<NativeAgentAccess, sqlx::Error>> + Send + 'a>> {
        Box::pin(async move {
            self.revalidate(connection, org_id)
                .await
                .map(|access| match access {
                    MemberDirectoryNativeAccess::Authorized => NativeAgentAccess::Authorized,
                    MemberDirectoryNativeAccess::Unauthorized => NativeAgentAccess::Unauthorized,
                    MemberDirectoryNativeAccess::Forbidden => NativeAgentAccess::Forbidden,
                })
        })
    }
}
