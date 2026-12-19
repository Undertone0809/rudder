//! Authenticated request actors. Direct writes keep admission at the
//! original point relative to actor and origin validation.
use super::*;
use crate::local_account_ingress::{BOARD_ORIGIN_ERROR, has_trusted_board_origin};
use serde_json::json;

// The private Label and Automation adapters carry identical credentials.
// Only a verified envelope supplies the actor and session binding.
#[derive(Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub(super) enum SignedCredential {
    BearerKey {
        token_hash: String,
    },
    Session,
    AgentJwt {
        org_id: String,
        adapter_type: String,
        expires_at: f64,
    },
    LocalImplicit,
}

impl SignedCredential {
    pub(super) fn authorizer<'a>(
        &'a self,
        envelope: &'a VerifiedActor,
        run_id: Option<&str>,
    ) -> Option<MemberDirectoryNativeAuth<'a>> {
        let actor = envelope.actor();
        let session_id = envelope.session_id();
        Some(match self {
            Self::BearerKey { token_hash }
                if token_hash.len() == 64
                    && token_hash.bytes().all(|byte| byte.is_ascii_hexdigit()) =>
            {
                MemberDirectoryNativeAuth::Bearer {
                    actor,
                    session_id,
                    token_hash,
                }
            }
            Self::Session if actor.kind == "user" => MemberDirectoryNativeAuth::SignedSession {
                user_id: &actor.id,
                session_id,
            },
            Self::LocalImplicit
                if actor.kind == "user"
                    && actor.id == "local-board"
                    && session_id == "local-implicit" =>
            {
                MemberDirectoryNativeAuth::LocalImplicit
            }
            Self::AgentJwt {
                org_id,
                adapter_type,
                expires_at,
            } if actor.kind == "agent" && session_id == format!("agent-jwt:{}", actor.id) => {
                let identity = NativeAgentJwtIdentity {
                    agent_id: actor.id.clone(),
                    org_id: org_id.clone(),
                    adapter_type: adapter_type.clone(),
                    run_id: run_id?.to_owned(),
                    expires_at: *expires_at,
                    token_id: None,
                };
                MemberDirectoryNativeAuth::AgentJwt {
                    identity: std::borrow::Cow::Owned(identity),
                }
            }
            _ => return None,
        })
    }
}

pub(super) enum WriteScope {
    Board,
    BoardOrAgent,
}

pub(super) struct RequestActor {
    pub(super) identity: NativeIngressIdentity,
    pub(super) actor: ActorIdentity,
    session_id: String,
}

impl RequestActor {
    #[allow(clippy::result_large_err)]
    pub(super) fn authenticated(identity: NativeIngressIdentity) -> Result<Self, HttpResponse> {
        Self::from_identity(identity, WriteScope::BoardOrAgent)
    }

    pub(super) fn agent_id(&self) -> Option<&str> {
        (self.actor.kind == "agent").then_some(self.actor.id.as_str())
    }

    #[allow(clippy::result_large_err)]
    pub(super) fn board_user(&self) -> Result<&str, HttpResponse> {
        crate::run_reads::native_run_owner(&self.identity)?
            .ok_or_else(|| HttpResponse::Forbidden().json(json!({"error":"Board access required"})))
    }

    pub(super) fn user_id(&self) -> Option<&str> {
        (self.actor.kind == "user").then_some(self.actor.id.as_str())
    }

    // Project, Goal and Run enforce origin and queue limits before requiring
    // an actor. The caller owns the permit through transaction and response.
    #[allow(clippy::result_large_err)]
    pub(super) async fn admitted(
        state: &IngressState,
        request: &HttpRequest,
    ) -> Result<(Self, RequestPermit), HttpResponse> {
        state.check_forwarding(request)?;
        let identity = state.checked_identity(request).await?;
        check_origin(request, &identity)?;
        let permit = state.foundation.admit().await?;
        let actor = Self::authenticated(identity)?;
        Ok((actor, permit))
    }

    // These routes check the actor and origin before admission. Some have
    // additional path validation between authorization and taking the permit.
    #[allow(clippy::result_large_err)]
    pub(super) async fn resolve(
        state: &IngressState,
        request: &HttpRequest,
        scope: WriteScope,
        unavailable: &'static str,
    ) -> Result<Self, HttpResponse> {
        state.check_forwarding(request)?;
        if state.config.identity_auth.is_none() {
            return Err(HttpResponse::ServiceUnavailable().json(json!({"error": unavailable})));
        }
        let identity = state.checked_identity(request).await?;
        let actor = Self::from_identity(identity, scope)?;
        check_origin(request, &actor.identity)?;
        Ok(actor)
    }

    #[allow(clippy::result_large_err)]
    fn from_identity(
        identity: NativeIngressIdentity,
        scope: WriteScope,
    ) -> Result<Self, HttpResponse> {
        let pair = identity.actor_and_session();
        let (actor, session_id) = match scope {
            WriteScope::Board => {
                pair.filter(|(actor, _)| actor.kind == "user")
                    .ok_or_else(|| {
                        HttpResponse::Forbidden().json(json!({"error":"Board access required"}))
                    })?
            }
            WriteScope::BoardOrAgent => pair.ok_or_else(unauthorized)?,
        };
        Ok(Self {
            identity,
            actor,
            session_id,
        })
    }

    #[allow(clippy::result_large_err)]
    pub(super) fn authorizer<'a>(
        &'a self,
        state: &'a IngressState,
    ) -> Result<MemberDirectoryNativeAuth<'a>, HttpResponse> {
        agent_core::native_authorizer(&self.identity, &self.actor, &self.session_id, state)
            .ok_or_else(unauthorized)
    }
}

#[allow(clippy::result_large_err)]
pub(super) fn check_origin(
    request: &HttpRequest,
    identity: &NativeIngressIdentity,
) -> Result<(), HttpResponse> {
    if matches!(identity, NativeIngressIdentity::Session(_)) && !has_trusted_board_origin(request) {
        return Err(HttpResponse::Forbidden().json(json!({"error": BOARD_ORIGIN_ERROR})));
    }
    Ok(())
}

fn unauthorized() -> HttpResponse {
    HttpResponse::Unauthorized().json(json!({"error":"Unauthorized"}))
}
