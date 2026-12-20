//! Direct public Goal reads; resolution, native authorization and projection
//! share the existing read-only transaction. Selected routes never proxy.
use super::*;

pub(super) fn classify(request: &HttpRequest) -> Option<(String, GoalReadView)> {
    if !matches!(*request.method(), Method::GET | Method::HEAD) {
        return None;
    }
    let segments = request
        .path()
        .trim_end_matches('/')
        .split('/')
        .collect::<Vec<_>>();
    if !(4..=5).contains(&segments.len())
        || !segments[1].eq_ignore_ascii_case("api")
        || !segments[2].eq_ignore_ascii_case("goals")
        || segments[3].is_empty()
    {
        return None;
    }
    let view = match segments.get(4).map(|suffix| suffix.to_ascii_lowercase()) {
        None => GoalReadView::Detail,
        Some(suffix) => match suffix.as_str() {
            "activities" => GoalReadView::Activities,
            "history" => GoalReadView::History,
            "dependencies" => GoalReadView::Dependencies,
            "workspace" => GoalReadView::Workspace,
            "timeline" => GoalReadView::Timeline,
            "agent-context" => GoalReadView::AgentContext,
            _ => return None,
        },
    };
    let reference = percent_encoding::percent_decode_str(segments[3])
        .decode_utf8()
        .ok()?
        .into_owned();
    Some((reference, view))
}

pub(super) async fn dispatch(
    state: web::Data<IngressState>,
    request: HttpRequest,
    mut payload: web::Payload,
    reference: String,
    view: GoalReadView,
) -> HttpResponse {
    let body = try_response!(
        super::read_request::load_foundation_body(&state, &mut payload, "request_body_invalid")
            .await
    );
    if let Some(response) = super::read_request::body_or_host_rejection(&state, &request, &body) {
        return response;
    }
    let identity = try_response!(state.checked_identity(&request).await);
    let _permit = try_response!(state.foundation.admit().await);
    let paged = matches!(view, GoalReadView::History | GoalReadView::Timeline);
    let input = GoalReadRequest {
        view,
        goal_id: None,
        cursor: paged
            .then(|| single_query_string(&request, "cursor"))
            .flatten(),
        limit: paged
            .then(|| single_query_string(&request, "limit"))
            .flatten(),
        agent_id: identity_agent_id(&identity).map(str::to_owned),
        lifecycle: None,
        focus: None,
        facet: None,
    };
    let agent_organization_id = match &identity {
        NativeIngressIdentity::AgentKey { org_id, .. } => Some(org_id.as_str()),
        NativeIngressIdentity::AgentJwt(identity) => Some(identity.org_id.as_str()),
        _ => None,
    };
    let target = NativeGoalReadTarget::Reference {
        reference: &reference,
        agent_organization_id,
    };
    dispatch_goal_read(&state, target, &input, &identity).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use actix_web::test::TestRequest;

    #[test]
    fn only_the_existing_seven_singular_reads_are_reserved() {
        for suffix in [
            "",
            "/activities",
            "/history",
            "/dependencies",
            "/workspace",
            "/timeline",
            "/agent-context",
        ] {
            let request = TestRequest::get()
                .uri(&format!("/api/goals/gol_abcdef12{suffix}"))
                .to_http_request();
            assert!(classify(&request).is_some());
        }
        assert!(classify(&TestRequest::post().uri("/api/goals/id").to_http_request()).is_none());
        assert!(
            classify(
                &TestRequest::get()
                    .uri("/api/goals/id/feedback")
                    .to_http_request()
            )
            .is_none()
        );
        let request = TestRequest::get()
            .uri("/api/goals/id/history?limit=2&limit=3&cursor=")
            .to_http_request();
        assert_eq!(single_query_string(&request, "limit"), None);
        assert_eq!(single_query_string(&request, "cursor"), Some(String::new()));
    }
}
