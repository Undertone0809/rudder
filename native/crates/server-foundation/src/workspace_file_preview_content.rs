use std::{
    ffi::OsStr,
    io,
    path::{Component, Path, PathBuf},
};

use actix_web::{
    HttpResponse,
    body::SizedStream,
    http::{StatusCode, header},
    web::Bytes,
};
use futures_util::stream;
use rudder_workspace_manifest_core::{ManifestError, open_file_for_streaming};
use serde_json::json;
use tokio::io::{AsyncReadExt, AsyncSeekExt};
use tokio_util::io::ReaderStream;

const FILE_NOT_FOUND: &str = "File not found inside the organization Library";
const ROOT_UNAVAILABLE: &str = "The shared Library root is not available on this machine yet.";
const OUTSIDE_ROOT: &str = "Requested path must stay inside the organization Library root";
const PROTECTED_ALIAS: &str = "Requested path cannot alias a protected organization Library root";
const SVG: &str = "image/svg+xml";
const SVG_POLICY: &str =
    "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'";

pub(crate) fn agent_path_allowed(requested_path: &str) -> bool {
    let path = trim_js(requested_path);
    let mut components = path.split(['/', '\\']).filter(|part| !part.is_empty());
    let allowed = match components.next() {
        Some("projects") => components.clone().count() >= 2,
        Some("artifacts") => {
            components.next().is_some_and(is_date_segment) && components.clone().count() >= 2
        }
        _ => false,
    };
    allowed && !components.any(|part| matches!(part, "." | ".."))
}

fn is_date_segment(value: &str) -> bool {
    value.len() == 10
        && value.bytes().enumerate().all(|(index, byte)| match index {
            4 | 7 => byte == b'-',
            _ => byte.is_ascii_digit(),
        })
}

pub(crate) async fn serve(
    root: PathBuf,
    requested_path: &str,
    range: Option<&str>,
    head: bool,
) -> HttpResponse {
    let requested = trim_js(requested_path);
    let logical_path = Path::new(requested);
    if requested.starts_with('/')
        || requested.contains('\\')
        || requested
            .split('/')
            .any(|segment| matches!(segment, "." | ".."))
        || logical_path
            .components()
            .any(|component| !matches!(component, Component::Normal(_)))
        || starts_with_parent_prefix(logical_path)
    {
        return error(StatusCode::UNPROCESSABLE_ENTITY, OUTSIDE_ROOT);
    }
    if requested.is_empty() {
        return error(StatusCode::NOT_FOUND, FILE_NOT_FOUND);
    }
    if requested.contains('\0') {
        return internal_error();
    }
    // Path.resolve removes repeated separators and a trailing separator before
    // checking the target, including when the target is a regular file.
    let normalized_path: PathBuf = logical_path.components().collect();
    let opened =
        match tokio::task::spawn_blocking(move || open_file_for_streaming(&root, &normalized_path))
            .await
        {
            Ok(Ok(file)) => file,
            Ok(Err(error)) => return open_error(error, logical_path),
            Err(_) => return internal_error(),
        };
    if let Some(response) = canonical_path_error(logical_path, &opened.canonical_relative_path) {
        return response;
    }
    let Some(content_type) = inline_content_type(logical_path) else {
        return error(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "Workspace file is not an inline preview",
        );
    };
    let Some(disposition) = logical_path
        .file_name()
        .and_then(OsStr::to_str)
        .and_then(inline_disposition)
    else {
        return internal_error();
    };

    let byte_size = opened.byte_size;
    let mut response = HttpResponse::Ok();
    response.insert_header((header::CONTENT_TYPE, content_type));
    response.insert_header((header::ACCEPT_RANGES, "bytes"));
    response.insert_header((header::CACHE_CONTROL, "private, max-age=60"));
    response.insert_header(("x-content-type-options", "nosniff"));
    response.insert_header((header::CONTENT_DISPOSITION, disposition));
    if content_type == SVG {
        response.insert_header((header::CONTENT_SECURITY_POLICY, SVG_POLICY));
    }

    let (start, length) = match select_range(range, byte_size) {
        Ok(None) => (0, byte_size),
        Ok(Some((start, end))) => {
            response.status(StatusCode::PARTIAL_CONTENT);
            response.insert_header((
                header::CONTENT_RANGE,
                format!("bytes {start}-{end}/{byte_size}"),
            ));
            (start, end - start + 1)
        }
        Err(()) => {
            response.status(StatusCode::RANGE_NOT_SATISFIABLE);
            response.insert_header((header::CONTENT_RANGE, format!("bytes */{byte_size}")));
            response.insert_header((header::CONTENT_LENGTH, "0"));
            return response.body(Bytes::new());
        }
    };
    response.insert_header((header::CONTENT_LENGTH, length.to_string()));
    if head || length == 0 {
        // Actix derives the wire Content-Length from the body's size even
        // when HEAD suppresses its bytes. Do not read from disk for HEAD.
        return response.body(SizedStream::new(
            length,
            stream::empty::<io::Result<Bytes>>(),
        ));
    }
    let mut file = tokio::fs::File::from_std(opened.file);
    if start != 0 && file.seek(io::SeekFrom::Start(start)).await.is_err() {
        return internal_error();
    }
    response.body(SizedStream::new(
        length,
        ReaderStream::new(file.take(length)),
    ))
}

fn trim_js(value: &str) -> &str {
    value.trim_matches(|character: char| {
        (character.is_whitespace() && character != '\u{0085}') || character == '\u{feff}'
    })
}

fn starts_with_parent_prefix(path: &Path) -> bool {
    path.components()
        .next()
        .is_some_and(|component| component.as_os_str().as_encoded_bytes().starts_with(b".."))
}

fn is_protected(path: &Path) -> bool {
    path.components()
        .next()
        .is_some_and(|part| part.as_os_str() == "agents" || part.as_os_str() == "skills")
}

fn canonical_path_error(logical_path: &Path, canonical_path: &Path) -> Option<HttpResponse> {
    if starts_with_parent_prefix(canonical_path) {
        return Some(error(StatusCode::UNPROCESSABLE_ENTITY, OUTSIDE_ROOT));
    }
    // An explicit Board read within a protected root is supported. An alias
    // whose logical path is outside the protected roots cannot enter one.
    if is_protected(canonical_path) && !is_protected(logical_path) {
        return Some(error(StatusCode::UNPROCESSABLE_ENTITY, PROTECTED_ALIAS));
    }
    None
}

fn inline_content_type(path: &Path) -> Option<&'static str> {
    let extension = path.extension()?.to_str()?.to_lowercase();
    Some(match extension.as_str() {
        "avif" => "image/avif",
        "bmp" => "image/bmp",
        "gif" => "image/gif",
        "ico" => "image/x-icon",
        "jpg" | "jpeg" => "image/jpeg",
        "png" => "image/png",
        "svg" => SVG,
        "webp" => "image/webp",
        "pdf" => "application/pdf",
        "mp4" => "video/mp4",
        "m4v" => "video/x-m4v",
        "mov" => "video/quicktime",
        "webm" => "video/webm",
        "ogv" => "video/ogg",
        "avi" => "video/x-msvideo",
        "mkv" => "video/x-matroska",
        "mp3" => "audio/mpeg",
        "m4a" => "audio/mp4",
        "aac" => "audio/aac",
        "wav" => "audio/wav",
        "ogg" | "oga" | "opus" => "audio/ogg",
        "flac" => "audio/flac",
        _ => return None,
    })
}

fn inline_disposition(filename: &str) -> Option<header::HeaderValue> {
    let mut value = b"inline; filename=\"".to_vec();
    for character in filename
        .chars()
        .filter(|character| !matches!(character, '"' | '\r' | '\n'))
    {
        // Node's response header accepts Latin-1 and rejects wider characters.
        value.push(u8::try_from(u32::from(character)).ok()?);
    }
    value.push(b'"');
    header::HeaderValue::from_bytes(&value).ok()
}

fn select_range(value: Option<&str>, byte_size: u64) -> Result<Option<(u64, u64)>, ()> {
    let Some(value) = value.filter(|value| !value.is_empty()) else {
        return Ok(None);
    };
    let (unit, positions) = trim_js(value).split_once('=').ok_or(())?;
    if !unit.eq_ignore_ascii_case("bytes") || byte_size == 0 {
        return Err(());
    }
    let (start, end) = positions.split_once('-').ok_or(())?;
    if start.is_empty() {
        let suffix = parse_safe_integer(end).filter(|&size| size > 0).ok_or(())?;
        return Ok(Some((byte_size.saturating_sub(suffix), byte_size - 1)));
    }
    let start = parse_safe_integer(start)
        .filter(|&start| start < byte_size)
        .ok_or(())?;
    let end = if end.is_empty() {
        byte_size - 1
    } else {
        parse_safe_integer(end).ok_or(())?
    };
    if end < start {
        return Err(());
    }
    Ok(Some((start, end.min(byte_size - 1))))
}

fn parse_safe_integer(value: &str) -> Option<u64> {
    const JS_MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;
    if value.bytes().all(|byte| byte.is_ascii_digit()) {
        value
            .parse::<u64>()
            .ok()
            .filter(|&number| number <= JS_MAX_SAFE_INTEGER)
    } else {
        None
    }
}

fn open_error(failure: ManifestError, logical_path: &Path) -> HttpResponse {
    if let Some(canonical_path) = failure.canonical_nonfile_path()
        && let Some(response) = canonical_path_error(logical_path, canonical_path)
    {
        return response;
    }
    match failure.code() {
        "workspace_file_not_found" | "workspace_not_file" => {
            error(StatusCode::NOT_FOUND, FILE_NOT_FOUND)
        }
        "workspace_root_unavailable" => error(StatusCode::NOT_FOUND, ROOT_UNAVAILABLE),
        "workspace_not_directory" => error(
            StatusCode::UNPROCESSABLE_ENTITY,
            "The organization Library root cannot be a symbolic link",
        ),
        "workspace_path_escape" | "unsafe_workspace_path" => {
            error(StatusCode::UNPROCESSABLE_ENTITY, OUTSIDE_ROOT)
        }
        _ => internal_error(),
    }
}

fn error(status: StatusCode, message: &str) -> HttpResponse {
    HttpResponse::build(status).json(json!({"error": message}))
}

fn internal_error() -> HttpResponse {
    error(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error")
}

#[cfg(test)]
mod tests {
    use super::*;
    use actix_web::body::{BodySize, MessageBody, to_bytes};
    use std::fs;

    #[test]
    fn agent_library_scope_uses_logical_components() {
        for path in [
            "projects/prj/report.png",
            " //projects///prj/report.png/ ",
            "projects\\prj\\report.png",
            "artifacts/2026-99-99/meeting/report.png",
        ] {
            assert!(agent_path_allowed(path), "{path}");
        }
        for path in [
            "",
            "projects/report.png",
            "projects//./prj/report.png",
            "projects/../prj/report.png",
            "artifacts/2026-1-01/meeting/report.png",
            "artifacts/2026-01-01/report.png",
            "agents/alice/report.png",
            "Projects/prj/report.png",
        ] {
            assert!(!agent_path_allowed(path), "{path}");
        }
    }

    #[test]
    fn single_range_matches_the_node_integer_and_suffix_rules() {
        for (header, size, expected) in [
            (None, 0, Ok(None)),
            (Some(""), 8, Ok(None)),
            (Some("  BYTES=02-003  "), 8, Ok(Some((2, 3)))),
            (Some("bytes=2-"), 8, Ok(Some((2, 7)))),
            (Some("bytes=2-9007199254740991"), 8, Ok(Some((2, 7)))),
            (Some("bytes=2-9007199254740992"), 8, Err(())),
            (Some("bytes=-20"), 8, Ok(Some((0, 7)))),
            (Some("bytes=-3"), 8, Ok(Some((5, 7)))),
            (Some("bytes=-0"), 8, Err(())),
            (Some("bytes=-"), 8, Err(())),
            (Some("bytes=8-"), 8, Err(())),
            (Some("bytes=5-4"), 8, Err(())),
            (Some("bytes=0-"), 0, Err(())),
            (Some("bytes=0-1,3-4"), 8, Err(())),
            (Some("bytes=0-1, bytes=3-4"), 8, Err(())),
            (Some("bytes =0-1"), 8, Err(())),
            (Some("bytes=+0-1"), 8, Err(())),
        ] {
            assert_eq!(select_range(header, size), expected, "{header:?}");
        }
    }

    #[actix_web::test]
    async fn checked_handle_serves_ranges_empty_files_and_head() {
        let root = tempfile::tempdir().unwrap();
        fs::write(root.path().join("demo.MP4"), b"0123456789").unwrap();
        fs::write(root.path().join("empty.png"), b"").unwrap();

        let full = serve(root.path().into(), "demo.MP4/", None, false).await;
        assert_eq!(full.status(), StatusCode::OK);
        assert_eq!(
            full.headers().get(header::CONTENT_TYPE).unwrap(),
            "video/mp4"
        );
        assert_eq!(full.headers().get(header::CONTENT_LENGTH).unwrap(), "10");
        assert_eq!(
            to_bytes(full.into_body()).await.unwrap(),
            &b"0123456789"[..]
        );

        let partial = serve(root.path().into(), "demo.MP4", Some("bytes=3-5"), false).await;
        assert_eq!(partial.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(
            partial.headers().get(header::CONTENT_RANGE).unwrap(),
            "bytes 3-5/10"
        );
        assert_eq!(partial.headers().get(header::CONTENT_LENGTH).unwrap(), "3");
        assert_eq!(to_bytes(partial.into_body()).await.unwrap(), &b"345"[..]);

        let head = serve(root.path().into(), "demo.MP4", Some("bytes=-3"), true).await;
        assert_eq!(head.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(
            head.headers().get(header::CONTENT_RANGE).unwrap(),
            "bytes 7-9/10"
        );
        assert_eq!(head.body().size(), BodySize::Sized(3));
        assert!(to_bytes(head.into_body()).await.unwrap().is_empty());

        let empty = serve(root.path().into(), "empty.png", None, false).await;
        assert_eq!(empty.status(), StatusCode::OK);
        assert_eq!(empty.headers().get(header::CONTENT_LENGTH).unwrap(), "0");
        assert!(to_bytes(empty.into_body()).await.unwrap().is_empty());

        let invalid = serve(root.path().into(), "empty.png", Some("bytes=0-1"), false).await;
        assert_eq!(invalid.status(), StatusCode::RANGE_NOT_SATISFIABLE);
        assert_eq!(invalid.headers().get(header::CONTENT_LENGTH).unwrap(), "0");
        assert_eq!(
            invalid.headers().get(header::CONTENT_RANGE).unwrap(),
            "bytes */0"
        );
        assert_eq!(
            invalid.headers().get(header::ACCEPT_RANGES).unwrap(),
            "bytes"
        );
        assert!(to_bytes(invalid.into_body()).await.unwrap().is_empty());
    }

    #[actix_web::test]
    async fn actual_head_keeps_the_representation_length_on_the_wire() {
        use actix_web::{App, HttpServer, web};
        use std::{
            io::{Read, Write},
            net::{TcpListener, TcpStream},
            time::Duration,
        };

        let root = tempfile::tempdir().unwrap();
        fs::write(root.path().join("video.mp4"), b"0123456789").unwrap();
        let root_path = root.path().to_owned();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = HttpServer::new(move || {
            let root = root_path.clone();
            App::new().route(
                "/",
                web::head().to(move || {
                    let root = root.clone();
                    async move { serve(root, "video.mp4", Some("bytes=2-5"), true).await }
                }),
            )
        })
        .workers(1)
        .listen(listener)
        .unwrap()
        .run();
        let handle = server.handle();
        actix_web::rt::spawn(server);

        let wire = tokio::task::spawn_blocking(move || {
            let mut socket = TcpStream::connect(addr).unwrap();
            socket
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            socket
                .write_all(b"HEAD / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
                .unwrap();
            let mut wire = String::new();
            socket.read_to_string(&mut wire).unwrap();
            wire
        })
        .await;
        handle.stop(false).await;
        let wire = wire.unwrap().to_ascii_lowercase();
        let (headers, body) = wire.split_once("\r\n\r\n").unwrap();
        assert!(headers.starts_with("http/1.1 206 "));
        assert!(headers.lines().any(|line| line == "content-length: 4"));
        assert!(
            headers
                .lines()
                .any(|line| line == "content-range: bytes 2-5/10")
        );
        assert!(body.is_empty());
    }

    #[actix_web::test]
    async fn nonfiles_mime_and_latin1_filename_keep_their_contracts() {
        let root = tempfile::tempdir().unwrap();
        for name in ["notes.txt", "café.svg", "雪.png"] {
            fs::write(root.path().join(name), b"preview").unwrap();
        }
        fs::create_dir(root.path().join("folder.png")).unwrap();
        for (path, status) in [
            ("", StatusCode::NOT_FOUND),
            ("missing.txt", StatusCode::NOT_FOUND),
            ("folder.png", StatusCode::NOT_FOUND),
            #[cfg(unix)]
            ("notes.txt/child.png", StatusCode::INTERNAL_SERVER_ERROR),
            ("notes.txt", StatusCode::UNSUPPORTED_MEDIA_TYPE),
            ("folder.png/./image.png", StatusCode::UNPROCESSABLE_ENTITY),
            ("..prefix.png", StatusCode::UNPROCESSABLE_ENTITY),
            ("nul\0.png", StatusCode::INTERNAL_SERVER_ERROR),
            ("雪.png", StatusCode::INTERNAL_SERVER_ERROR),
        ] {
            assert_eq!(
                serve(root.path().into(), path, None, false).await.status(),
                status,
                "{path}"
            );
        }
        let svg = serve(root.path().into(), "café.svg", None, true).await;
        assert_eq!(
            svg.headers().get(header::CONTENT_SECURITY_POLICY).unwrap(),
            SVG_POLICY
        );
        assert_eq!(
            svg.headers()
                .get(header::CONTENT_DISPOSITION)
                .unwrap()
                .as_bytes(),
            b"inline; filename=\"caf\xe9.svg\""
        );
        assert_eq!(
            inline_disposition("safe\"\r\n.png").unwrap(),
            "inline; filename=\"safe.png\""
        );
        assert!(inline_disposition("bad\u{7f}.png").is_none());
    }

    #[cfg(unix)]
    #[actix_web::test]
    async fn media_alias_preserves_logical_mime_but_cannot_enter_a_protected_root() {
        use std::os::unix::fs::symlink;
        let root = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        fs::write(root.path().join("image.data"), b"image").unwrap();
        fs::create_dir(root.path().join("skills")).unwrap();
        fs::create_dir(root.path().join("..ordinary")).unwrap();
        fs::write(root.path().join("skills/image.png"), b"protected").unwrap();
        fs::write(outside.path().join("external.png"), b"external").unwrap();
        symlink("image.data", root.path().join("alias.png")).unwrap();
        symlink("skills/image.png", root.path().join("protected.png")).unwrap();
        symlink("skills", root.path().join("protected-dir.png")).unwrap();
        symlink("..ordinary", root.path().join("relative-prefix-dir.png")).unwrap();
        symlink("absent.png", root.path().join("dangling.png")).unwrap();
        symlink(
            outside.path().join("external.png"),
            root.path().join("outside.png"),
        )
        .unwrap();

        let alias = serve(root.path().into(), "alias.png", None, false).await;
        assert_eq!(alias.status(), StatusCode::OK);
        assert_eq!(
            alias.headers().get(header::CONTENT_TYPE).unwrap(),
            "image/png"
        );
        assert_eq!(
            alias.headers().get(header::CONTENT_DISPOSITION).unwrap(),
            "inline; filename=\"alias.png\""
        );
        assert_eq!(to_bytes(alias.into_body()).await.unwrap(), &b"image"[..]);

        for (path, status) in [
            ("skills/image.png", StatusCode::OK),
            ("protected.png", StatusCode::UNPROCESSABLE_ENTITY),
            ("protected-dir.png", StatusCode::UNPROCESSABLE_ENTITY),
            ("relative-prefix-dir.png", StatusCode::UNPROCESSABLE_ENTITY),
            ("outside.png", StatusCode::UNPROCESSABLE_ENTITY),
            ("dangling.png", StatusCode::NOT_FOUND),
        ] {
            assert_eq!(
                serve(root.path().into(), path, None, false).await.status(),
                status,
                "{path}"
            );
        }
    }
}
