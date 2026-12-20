//! Public Activity writes use the same native contract as the signed bridge.
use super::*;
use crate::activity_create as contract;
use actix_web::HttpMessage;
use base64::{
    alphabet,
    engine::{DecodePaddingMode, GeneralPurpose, GeneralPurposeConfig},
};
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
    let body = match parsed_body(&state, &request, payload).await {
        Ok(body) => body,
        Err(response) => return response,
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

#[allow(
    clippy::result_large_err,
    reason = "Return the Actix 413, 500 or 504 response directly to each JSON route"
)]
pub(super) async fn parsed_body(
    state: &IngressState,
    request: &HttpRequest,
    payload: web::Payload,
) -> Result<Option<Box<RawValue>>, HttpResponse> {
    let invalid = || contract::error(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error");
    let mime = request.mime_type().ok().flatten();
    let Some(mime) =
        mime.filter(|mime| mime.essence_str().eq_ignore_ascii_case("application/json"))
    else {
        return Ok(None);
    };
    if !request.headers().contains_key(header::CONTENT_LENGTH)
        && !request.headers().contains_key(header::TRANSFER_ENCODING)
    {
        return Ok(None);
    }
    let charset = JsonCharset::from_header(mime.get_param("charset").map(|value| value.as_str()))
        .map_err(|_| invalid())?;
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
        return Err(invalid());
    }
    let stream = actix_web::body::BodyStream::new(actix_web::dev::Decompress::from_headers(
        payload.into_inner(),
        request.headers(),
    ));
    let body = tokio::time::timeout(
        Duration::from_secs(120),
        actix_web::body::to_bytes_limited(stream, MAX_JSON_BYTES),
    )
    .await
    .map_err(|_| {
        state
            .foundation
            .json_error(StatusCode::GATEWAY_TIMEOUT, "upstream_timeout")
    })?
    .map_err(|_| contract::error(StatusCode::PAYLOAD_TOO_LARGE, "Request body too large"))?
    .map_err(|_| invalid())?;
    let body = charset.decode(&body).map_err(|_| invalid())?;
    let raw: Box<RawValue> =
        serde_json::from_str(if body.is_empty() { "{}" } else { &body }).map_err(|_| invalid())?;
    if !raw.get().starts_with(['{', '[']) {
        return Err(invalid());
    }
    Ok(Some(raw))
}

enum Endian {
    Little,
    Big,
    Auto,
}

impl Endian {
    fn is_little(&self, body: &[u8], big_endian_bom: &[u8]) -> bool {
        match self {
            Self::Little => true,
            Self::Big => false,
            // After a BOM, valid JSON starts with an ASCII token or whitespace.
            Self::Auto => !body.starts_with(big_endian_bom) && body.first() != Some(&0),
        }
    }
}

enum JsonCharset {
    Utf8,
    Utf16(Endian),
    Utf32(Endian),
    Utf7,
    Utf7Imap,
}

impl JsonCharset {
    fn from_header(charset: Option<&str>) -> Result<Self, ()> {
        use Endian::{Auto, Big, Little};
        let charset = charset.unwrap_or("utf-8").to_ascii_lowercase();
        // body-parser first requires the utf- prefix. Only then does iconv-lite
        // fold punctuation and the optional four-digit standards suffix.
        if !charset.starts_with("utf-") {
            return Err(());
        }
        let name = charset
            .rsplit_once(':')
            .filter(|(_, year)| year.len() == 4 && year.bytes().all(|byte| byte.is_ascii_digit()))
            .map_or(charset.as_str(), |(name, _)| name);
        let canonical: String = name.chars().filter(char::is_ascii_alphanumeric).collect();
        match canonical.as_str() {
            "utf8" => Ok(Self::Utf8),
            "utf16" => Ok(Self::Utf16(Auto)),
            "utf16le" => Ok(Self::Utf16(Little)),
            "utf16be" => Ok(Self::Utf16(Big)),
            "utf32" => Ok(Self::Utf32(Auto)),
            "utf32le" => Ok(Self::Utf32(Little)),
            "utf32be" => Ok(Self::Utf32(Big)),
            "utf7" => Ok(Self::Utf7),
            "utf7imap" => Ok(Self::Utf7Imap),
            _ => Err(()),
        }
    }

    fn decode<'a>(&self, body: &'a [u8]) -> Result<Cow<'a, str>, ()> {
        let mut output = String::new();
        match self {
            Self::Utf8 => {
                return Ok(String::from_utf8_lossy(
                    body.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(body),
                ));
            }
            Self::Utf16(endian) => {
                decode_utf16(&mut output, body, endian.is_little(body, &[0xfe, 0xff]))?
            }
            Self::Utf32(endian) => decode_utf32(
                &mut output,
                body,
                endian.is_little(body, &[0, 0, 0xfe, 0xff]),
            )?,
            Self::Utf7 => decode_utf7(&mut output, body, b'+')?,
            Self::Utf7Imap => decode_utf7(&mut output, body, b'&')?,
        }
        Ok(output.into())
    }
}

fn decode_utf16(output: &mut String, body: &[u8], little: bool) -> Result<(), ()> {
    let (bom, decode) = if little {
        ([0xff, 0xfe], u16::from_le_bytes as fn([u8; 2]) -> u16)
    } else {
        ([0xfe, 0xff], u16::from_be_bytes as fn([u8; 2]) -> u16)
    };
    let (units, _) = body.strip_prefix(&bom).unwrap_or(body).as_chunks::<2>();
    for point in char::decode_utf16(units.iter().copied().map(decode)) {
        match point {
            Ok(character) => output.push(character),
            Err(error) => append_unpaired_surrogate(output, error.unpaired_surrogate().into())?,
        }
    }
    Ok(())
}

fn decode_utf32(output: &mut String, body: &[u8], little: bool) -> Result<(), ()> {
    let (units, _) = body.as_chunks::<4>();
    let decode = if little {
        u32::from_le_bytes
    } else {
        u32::from_be_bytes
    };
    let mut points = units.iter().copied().map(decode).peekable();
    if points.peek() == Some(&0xfeff) {
        points.next();
    }
    for point in points {
        if (0xd800..=0xdfff).contains(&point) {
            append_unpaired_surrogate(output, point)?;
        } else {
            output.push(char::from_u32(point).unwrap_or(char::REPLACEMENT_CHARACTER));
        }
    }
    Ok(())
}

fn decode_utf7(output: &mut String, mut input: &[u8], shift: u8) -> Result<(), ()> {
    const LEGACY_BASE64: GeneralPurpose = GeneralPurpose::new(
        &alphabet::STANDARD,
        GeneralPurposeConfig::new()
            .with_decode_padding_mode(DecodePaddingMode::Indifferent)
            .with_decode_allow_trailing_bits(true),
    );
    while let Some(start) = input.iter().position(|byte| *byte == shift) {
        output.extend(input[..start].iter().map(|byte| (byte & 0x7f) as char));
        input = &input[start + 1..];
        let length = input
            .iter()
            .position(|byte| {
                !(byte.is_ascii_alphanumeric()
                    || matches!(byte, b'+' | b'/')
                    || shift == b'&' && *byte == b',')
            })
            .unwrap_or(input.len());
        let (sequence, tail) = input.split_at(length);
        if sequence.is_empty() && tail.first() == Some(&b'-') {
            output.push(shift as char);
        } else {
            // Node's Buffer base64 decoder discards a final isolated sextet.
            let sequence = &sequence[..length - usize::from(length % 4 == 1)];
            let sequence = if shift == b'&' && sequence.contains(&b',') {
                Cow::Owned(
                    sequence
                        .iter()
                        .map(|byte| if *byte == b',' { b'/' } else { *byte })
                        .collect(),
                )
            } else {
                Cow::Borrowed(sequence)
            };
            let bytes = LEGACY_BASE64.decode(sequence).map_err(|_| ())?;
            decode_utf16(output, &bytes, false)?;
        }
        input = tail.strip_prefix(b"-").unwrap_or(tail);
    }
    output.extend(input.iter().map(|byte| (byte & 0x7f) as char));
    Ok(())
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
