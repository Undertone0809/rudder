//! Public Activity writes use the same native contract as the signed bridge.
use super::*;
use crate::activity_create as contract;
use actix_web::HttpMessage;
use serde_json::value::RawValue;
use std::{borrow::Cow, fmt::Write as _, time::Duration};

const MAX_JSON_BYTES: usize = 10 * 1024 * 1024;

pub(super) fn organization_path(path: &str, method: &Method) -> Option<String> {
    if *method != Method::POST {
        return None;
    }
    let path = path.strip_prefix('/')?;
    let path = path.strip_suffix('/').unwrap_or(path);
    let parts = path.split('/').collect::<Vec<_>>();
    let [api, orgs, org, activity] = parts.as_slice() else {
        return None;
    };
    if !api.eq_ignore_ascii_case("api")
        || !orgs.eq_ignore_ascii_case("orgs")
        || org.is_empty()
        || !activity.eq_ignore_ascii_case("activity")
    {
        return None;
    }
    Some((*org).to_owned())
}

pub(super) async fn handle(
    state: web::Data<IngressState>,
    request: HttpRequest,
    payload: web::Payload,
    org: String,
) -> HttpResponse {
    if let Some(response) = private_host_rejection(&state, &request) {
        return response;
    }
    if state.config.identity_auth.is_none() {
        return contract::unavailable();
    }
    let identity = {
        let Ok(_permit) = state.foundation.admission.acquire().await else {
            return state
                .foundation
                .json_error(StatusCode::SERVICE_UNAVAILABLE, "request_queue_full");
        };
        match resolve_public_http_identity(&state, &request).await {
            Ok(identity) => identity,
            Err((status, code)) => return state.foundation.json_error(status, code),
        }
    };
    if let Some(response) = agent_run_context_mismatch_response(&request, &identity) {
        return response;
    }
    if state.config.forwarding_policy.identity(&request).is_err() {
        return state
            .foundation
            .json_error(StatusCode::BAD_REQUEST, "invalid_forwarding_identity");
    }

    // The existing proxy checked identity before forwarding to express.json().
    // Do not retain database admission during the bounded client upload.
    let body = match tokio::time::timeout(Duration::from_secs(120), parsed_body(&request, payload))
        .await
    {
        Ok(Ok(body)) => body,
        Ok(Err(())) => {
            return contract::error(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error");
        }
        Err(_) => {
            return state
                .foundation
                .json_error(StatusCode::GATEWAY_TIMEOUT, "upstream_timeout");
        }
    };
    if matches!(identity, NativeIngressIdentity::None) {
        return crate::local_account_ingress::session_required();
    }
    if matches!(&identity, NativeIngressIdentity::Session(_))
        && !crate::local_account_ingress::has_trusted_board_origin(&request)
    {
        return contract::error(
            StatusCode::FORBIDDEN,
            crate::local_account_ingress::BOARD_ORIGIN_ERROR,
        );
    }
    let input = match contract::validate(body.as_deref()) {
        Ok(input) => input,
        Err(issues) => return contract::invalid(issues),
    };
    let Some((actor, session_id)) = agent_core::actor_and_session(&identity) else {
        return contract::error(StatusCode::FORBIDDEN, "Board access required");
    };
    if actor.kind != "user" {
        return contract::error(StatusCode::FORBIDDEN, "Board access required");
    }
    let Some(authorization) = agent_core::native_authorizer(&identity, &actor, &session_id, &state)
    else {
        return contract::error(StatusCode::UNAUTHORIZED, "Unauthorized");
    };
    let Ok(org) = percent_encoding::percent_decode_str(&org).decode_utf8() else {
        return contract::error(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error");
    };
    let Ok(_permit) = state.foundation.admission.acquire().await else {
        return state
            .foundation
            .json_error(StatusCode::SERVICE_UNAVAILABLE, "request_queue_full");
    };
    contract::create_response(&state.foundation, &org, &input, &authorization).await
}

async fn parsed_body(
    request: &HttpRequest,
    payload: web::Payload,
) -> Result<Option<Box<RawValue>>, ()> {
    let mime = request.mime_type().ok().flatten();
    let Some(mime) =
        mime.filter(|mime| mime.essence_str().eq_ignore_ascii_case("application/json"))
    else {
        return Ok(None);
    };
    let mut encodings = request.headers().get_all(header::CONTENT_ENCODING);
    let encoding = encodings.next();
    if encodings.next().is_some()
        || encoding.is_some_and(|value| {
            !value.to_str().is_ok_and(|value| {
                matches!(
                    value.trim().to_ascii_lowercase().as_str(),
                    "" | "identity" | "gzip" | "deflate" | "br"
                )
            })
        })
    {
        return Err(());
    }
    let stream = actix_web::body::BodyStream::new(actix_web::dev::Decompress::from_headers(
        payload.into_inner(),
        request.headers(),
    ));
    let body = actix_web::body::to_bytes_limited(stream, MAX_JSON_BYTES)
        .await
        .map_err(|_| ())?
        .map_err(|_| ())?;
    if body.is_empty() {
        return if request.headers().contains_key(header::CONTENT_LENGTH)
            || request.headers().contains_key(header::TRANSFER_ENCODING)
        {
            serde_json::from_str("{}").map(Some).map_err(|_| ())
        } else {
            Ok(None)
        };
    }
    let charset = mime
        .get_param("charset")
        .map(|value| value.as_str().to_ascii_lowercase());
    let body = decode_json_charset(&body, charset.as_deref())?;
    let raw: Box<RawValue> = serde_json::from_str(&body).map_err(|_| ())?;
    if !raw.get().starts_with(['{', '[']) {
        return Err(());
    }
    Ok(Some(raw))
}

fn decode_json_charset<'a>(body: &'a [u8], charset: Option<&str>) -> Result<Cow<'a, str>, ()> {
    let (little_endian, data) = match charset {
        None | Some("utf-8") => {
            return Ok(String::from_utf8_lossy(
                body.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(body),
            ));
        }
        Some("utf-16le") => (true, body.strip_prefix(&[0xff, 0xfe]).unwrap_or(body)),
        Some("utf-16be") => (false, body.strip_prefix(&[0xfe, 0xff]).unwrap_or(body)),
        Some("utf-16") => {
            if let Some(data) = body.strip_prefix(&[0xfe, 0xff]) {
                (false, data)
            } else if let Some(data) = body.strip_prefix(&[0xff, 0xfe]) {
                (true, data)
            } else {
                (body.first() != Some(&0), body)
            }
        }
        Some(charset @ ("utf-32" | "utf-32le" | "utf-32be")) => {
            let little_endian = match charset {
                "utf-32le" => true,
                "utf-32be" => false,
                _ => body.starts_with(&[0xff, 0xfe, 0, 0]) || body.first() != Some(&0),
            };
            let (units, _) = body.as_chunks::<4>();
            let decode = if little_endian {
                u32::from_le_bytes
            } else {
                u32::from_be_bytes
            };
            let mut points = units.iter().copied().map(decode).peekable();
            if points.peek() == Some(&0xfeff) {
                points.next();
            }
            let mut output = String::new();
            for point in points {
                if (0xd800..=0xdfff).contains(&point) {
                    append_unpaired_surrogate(&mut output, point)?;
                } else {
                    output.push(char::from_u32(point).unwrap_or(char::REPLACEMENT_CHARACTER));
                }
            }
            return Ok(output.into());
        }
        _ => return Err(()),
    };
    let (units, remainder) = data.as_chunks::<2>();
    if !remainder.is_empty() {
        return Err(());
    }
    let units = units.iter().copied().map(if little_endian {
        u16::from_le_bytes
    } else {
        u16::from_be_bytes
    });
    let mut output = String::new();
    for point in char::decode_utf16(units) {
        match point {
            Ok(character) => output.push(character),
            Err(error) => {
                append_unpaired_surrogate(&mut output, error.unpaired_surrogate().into())?
            }
        }
    }
    Ok(output.into())
}

fn append_unpaired_surrogate(output: &mut String, unit: u32) -> Result<(), ()> {
    // A literal UTF-16 unit cannot be the target of a JSON backslash escape.
    // Adding a lexical escape there would admit a malformed request.
    let preceding_backslashes = output
        .bytes()
        .rev()
        .take_while(|byte| *byte == b'\\')
        .count();
    if !preceding_backslashes.is_multiple_of(2) {
        return Err(());
    }
    write!(output, "\\u{unit:04x}").map_err(|_| ())
}
