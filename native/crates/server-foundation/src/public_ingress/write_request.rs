//! Common authentication for direct writes. The two entry points keep
//! admission at the route's original point relative to actor validation.
use super::*;
use crate::local_account_ingress::{BOARD_ORIGIN_ERROR, has_trusted_board_origin};
use serde_json::json;

pub(super) enum WriteScope {
    Board,
    BoardOrAgent,
}

pub(super) struct WriteActor {
    pub(super) identity: NativeIngressIdentity,
    pub(super) actor: ActorIdentity,
    session_id: String,
}

impl WriteActor {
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
        let actor = Self::from_identity(identity, WriteScope::BoardOrAgent)?;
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
        let pair = agent_core::actor_and_session(&identity);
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
fn check_origin(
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
