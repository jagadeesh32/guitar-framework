//! Static file mounts: path resolution, conditional and range requests, streaming.
#![forbid(unsafe_code)]

use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::task::{ready, Context, Poll};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use bytes::Bytes;
use hyper::body::{Body, Frame, SizeHint};
use hyper::header::{self, HeaderValue};
use hyper::{HeaderMap, Response, StatusCode};
use tokio::io::{AsyncRead, AsyncSeekExt, ReadBuf};

use crate::context::{empty_response, error_response, BodyKind, ResponseBody};
use crate::router::percent_decode_strict;

const CHUNK: usize = 64 * 1024;

pub struct StaticMount {
    prefix: Vec<String>,
    root: PathBuf,
}

pub struct ResolvedFile {
    file: fs::File,
    path: PathBuf,
    len: u64,
    modified: Option<SystemTime>,
}

pub enum Resolved {
    File(ResolvedFile),
    /// A directory with an index was requested without its trailing slash.
    AddSlash,
}

/// Splits a raw URL path into decoded segments; the flag reports a trailing slash.
/// `None` for anything that could address a file outside the literal tree.
fn split_path(path: &str) -> Option<(Vec<String>, bool)> {
    let path = path.strip_prefix('/')?;
    let (path, trailing_slash) = match path.strip_suffix('/') {
        Some(stripped) => (stripped, true),
        None => (path, path.is_empty()),
    };
    if path.is_empty() {
        return Some((Vec::new(), true));
    }
    let mut segments = Vec::new();
    for raw in path.split('/') {
        let segment = percent_decode_strict(raw)?;
        let unsafe_char = |c: char| {
            matches!(c, '/' | '\\' | '\0') || (cfg!(windows) && matches!(c, ':' | '*' | '?'))
        };
        // Rejecting a leading dot covers `.`, `..` and dotfiles.
        if segment.is_empty() || segment.starts_with('.') || segment.contains(unsafe_char) {
            return None;
        }
        segments.push(segment.into_owned());
    }
    Some((segments, trailing_slash))
}

impl StaticMount {
    pub fn new(prefix: &str, dir: &str) -> Result<Self, String> {
        if !prefix.starts_with('/') {
            return Err(format!(
                "serveStatic: prefix {prefix:?} must start with '/'"
            ));
        }
        let root = fs::canonicalize(dir).map_err(|e| format!("serveStatic: {dir:?}: {e}"))?;
        if !root.is_dir() {
            return Err(format!("serveStatic: {dir:?} is not a directory"));
        }
        let prefix = prefix
            .split('/')
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .collect();
        Ok(Self { prefix, root })
    }

    /// Does blocking file system work; call it off the async workers.
    fn resolve(&self, segments: &[String], trailing_slash: bool) -> Option<Resolved> {
        let relative = segments.strip_prefix(self.prefix.as_slice())?;
        let mut path = self.root.clone();
        path.extend(relative);
        let mut path = self.canonical_inside_root(&path)?;
        if fs::metadata(&path).ok()?.is_dir() {
            path = self.canonical_inside_root(&path.join("index.html"))?;
            if !trailing_slash {
                return Some(Resolved::AddSlash);
            }
        } else if trailing_slash {
            return None;
        }
        let (file, metadata) = open(&path)?;
        // The path could have been changed between the checks and the opening. What was opened
        // must still be what the path names, without any symlink in it.
        if fs::canonicalize(&path).ok()? != path || !is_same_file(&metadata, &path) {
            return None;
        }
        Some(Resolved::File(ResolvedFile {
            file,
            path,
            len: metadata.len(),
            modified: metadata.modified().ok(),
        }))
    }

    /// Follows symlinks, then requires the target to be a visible path under the root.
    fn canonical_inside_root(&self, path: &Path) -> Option<PathBuf> {
        let path = fs::canonicalize(path).ok()?;
        let relative = path.strip_prefix(&self.root).ok()?;
        let hidden = relative
            .components()
            .any(|c| c.as_os_str().as_encoded_bytes().starts_with(b"."));
        (!hidden).then_some(path)
    }
}

/// Opens a regular file, never a symlink and without waiting for a FIFO's writer.
fn open(path: &Path) -> Option<(fs::File, fs::Metadata)> {
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    // Windows has no such flags, and opening something special there could block.
    #[cfg(not(unix))]
    if !fs::metadata(path).ok()?.is_file() {
        return None;
    }
    let file = options.open(path).ok()?;
    let metadata = file.metadata().ok()?;
    metadata.is_file().then_some((file, metadata))
}

#[cfg(unix)]
fn is_same_file(opened: &fs::Metadata, path: &Path) -> bool {
    use std::os::unix::fs::MetadataExt;
    fs::symlink_metadata(path)
        .is_ok_and(|named| (named.dev(), named.ino()) == (opened.dev(), opened.ino()))
}

/// The standard library offers no stable way to compare file identities elsewhere.
#[cfg(not(unix))]
fn is_same_file(_opened: &fs::Metadata, _path: &Path) -> bool {
    true
}

pub fn could_match(mounts: &[StaticMount], path: &str) -> bool {
    split_path(path).is_some_and(|(segments, _)| {
        mounts
            .iter()
            .any(|m| segments.starts_with(m.prefix.as_slice()))
    })
}

/// Looks the path up in every mount, in registration order. Blocking.
pub fn resolve(mounts: &[StaticMount], path: &str) -> Option<Resolved> {
    let (segments, trailing_slash) = split_path(path)?;
    mounts
        .iter()
        .find_map(|mount| mount.resolve(&segments, trailing_slash))
}

pub fn redirect_to_directory(path: &str, query: Option<&str>) -> Response<ResponseBody> {
    let location = match query {
        Some(query) => format!("{path}/?{query}"),
        None => format!("{path}/"),
    };
    match HeaderValue::from_str(&location) {
        Ok(location) => {
            let mut response = empty_response(StatusCode::MOVED_PERMANENTLY);
            response.headers_mut().insert(header::LOCATION, location);
            response
        }
        Err(_) => error_response(StatusCode::NOT_FOUND),
    }
}

pub async fn respond(
    resolved: ResolvedFile,
    request: &HeaderMap,
    is_get: bool,
) -> Response<ResponseBody> {
    let ResolvedFile {
        file,
        path,
        len,
        modified,
    } = resolved;
    let etag = etag(len, modified);
    // httpdate panics for dates before 1970 or after 9999.
    let modified = modified.filter(|m| {
        m.duration_since(UNIX_EPOCH)
            .is_ok_and(|d| d < Duration::from_secs(253_402_300_800))
    });
    let last_modified = modified.map(httpdate::fmt_http_date);

    let mut headers = HeaderMap::new();
    if let Ok(value) = HeaderValue::from_str(&etag) {
        headers.insert(header::ETAG, value);
    }
    if let Some(value) = last_modified
        .as_deref()
        .and_then(|v| HeaderValue::from_str(v).ok())
    {
        headers.insert(header::LAST_MODIFIED, value);
    }
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("public, max-age=0"),
    );

    if not_modified(request, &etag, modified) {
        let mut response = empty_response(StatusCode::NOT_MODIFIED);
        *response.headers_mut() = headers;
        return response;
    }

    headers.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    let range = if is_get && if_range_holds(request, &etag, last_modified.as_deref()) {
        request
            .get(header::RANGE)
            .and_then(|v| v.to_str().ok())
            .map_or(Range::Full, |v| parse_range(v, len))
    } else {
        Range::Full
    };

    let (status, start, count) = match range {
        Range::Full => (StatusCode::OK, 0, len),
        Range::Partial { start, end } => {
            if let Ok(value) = HeaderValue::from_str(&format!("bytes {start}-{end}/{len}")) {
                headers.insert(header::CONTENT_RANGE, value);
            }
            (StatusCode::PARTIAL_CONTENT, start, end - start + 1)
        }
        Range::Unsatisfiable => {
            let mut response = error_response(StatusCode::RANGE_NOT_SATISFIABLE);
            if let Ok(value) = HeaderValue::from_str(&format!("bytes */{len}")) {
                response.headers_mut().insert(header::CONTENT_RANGE, value);
            }
            return response;
        }
    };

    let mut file = tokio::fs::File::from_std(file);
    if start > 0 && file.seek(io::SeekFrom::Start(start)).await.is_err() {
        return error_response(StatusCode::INTERNAL_SERVER_ERROR);
    }
    headers.insert(header::CONTENT_TYPE, content_type(&path));
    let mut response = Response::new(ResponseBody::new(BodyKind::File(FileBody {
        file,
        remaining: count,
        buffer: Vec::new(),
    })));
    *response.status_mut() = status;
    *response.headers_mut() = headers;
    response
}

fn content_type(path: &Path) -> HeaderValue {
    let mime = mime_guess::from_path(path).first_or_octet_stream();
    let essence = mime.essence_str();
    let textual = essence.starts_with("text/")
        || matches!(essence, "application/javascript" | "application/json");
    let value = if textual {
        format!("{essence}; charset=utf-8")
    } else {
        essence.to_owned()
    };
    HeaderValue::from_str(&value)
        .unwrap_or_else(|_| HeaderValue::from_static("application/octet-stream"))
}

fn etag(len: u64, modified: Option<SystemTime>) -> String {
    let nanos = modified
        .and_then(|m| m.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_nanos());
    format!("\"{len:x}-{nanos:x}\"")
}

fn not_modified(request: &HeaderMap, etag: &str, modified: Option<SystemTime>) -> bool {
    // If-None-Match takes precedence over If-Modified-Since when both are present.
    if request.contains_key(header::IF_NONE_MATCH) {
        return request
            .get_all(header::IF_NONE_MATCH)
            .iter()
            .filter_map(|v| v.to_str().ok())
            .flat_map(|v| v.split(','))
            .map(str::trim)
            .any(|tag| tag == "*" || tag.strip_prefix("W/").unwrap_or(tag) == etag);
    }
    let since = request
        .get(header::IF_MODIFIED_SINCE)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| httpdate::parse_http_date(v).ok())
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok());
    let modified = modified.and_then(|m| m.duration_since(UNIX_EPOCH).ok());
    matches!((since, modified), (Some(since), Some(modified)) if modified.as_secs() <= since.as_secs())
}

fn if_range_holds(request: &HeaderMap, etag: &str, last_modified: Option<&str>) -> bool {
    match request.get(header::IF_RANGE) {
        None => true,
        Some(value) => value
            .to_str()
            .is_ok_and(|v| v == etag || Some(v) == last_modified),
    }
}

#[derive(Debug, PartialEq, Eq)]
enum Range {
    Full,
    /// Inclusive bounds.
    Partial {
        start: u64,
        end: u64,
    },
    Unsatisfiable,
}

/// Parses a single byte range. Malformed and multi-range headers are ignored, as RFC 9110 allows.
fn parse_range(value: &str, len: u64) -> Range {
    let number = |s: &str| -> Option<u64> {
        (!s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()))
            .then(|| s.parse().unwrap_or(u64::MAX))
    };
    let Some((unit, spec)) = value.split_once('=') else {
        return Range::Full;
    };
    let Some((first, last)) = spec.trim().split_once('-') else {
        return Range::Full;
    };
    if !unit.trim().eq_ignore_ascii_case("bytes") {
        return Range::Full;
    }
    let (start, end) = match (number(first), number(last)) {
        (Some(start), Some(end)) if start <= end => (start, end),
        (Some(start), None) if last.is_empty() => (start, u64::MAX),
        (None, Some(suffix)) if first.is_empty() => {
            if suffix == 0 {
                return Range::Unsatisfiable;
            }
            (len.saturating_sub(suffix), u64::MAX)
        }
        _ => return Range::Full,
    };
    if start >= len {
        return Range::Unsatisfiable;
    }
    Range::Partial {
        start,
        end: end.min(len - 1),
    }
}

/// Streams `remaining` bytes of a file in chunks.
pub struct FileBody {
    file: tokio::fs::File,
    remaining: u64,
    buffer: Vec<u8>,
}

impl Body for FileBody {
    type Data = Bytes;
    type Error = io::Error;

    fn poll_frame(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<io::Result<Frame<Bytes>>>> {
        let this = self.get_mut();
        if this.remaining == 0 {
            return Poll::Ready(None);
        }
        let want = usize::try_from(this.remaining).map_or(CHUNK, |r| r.min(CHUNK));
        this.buffer.resize(want, 0);
        let mut read = ReadBuf::new(&mut this.buffer);
        if let Err(error) = ready!(Pin::new(&mut this.file).poll_read(cx, &mut read)) {
            return Poll::Ready(Some(Err(error)));
        }
        let filled = read.filled();
        if filled.is_empty() {
            // Content-Length is already on the wire, so a truncated file must abort the response.
            return Poll::Ready(Some(Err(io::ErrorKind::UnexpectedEof.into())));
        }
        this.remaining -= filled.len() as u64;
        Poll::Ready(Some(Ok(Frame::data(Bytes::copy_from_slice(filled)))))
    }

    fn is_end_stream(&self) -> bool {
        self.remaining == 0
    }

    fn size_hint(&self) -> SizeHint {
        SizeHint::with_exact(self.remaining)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TempTree(PathBuf);

    impl TempTree {
        fn new(name: &str) -> Self {
            let base = std::env::temp_dir()
                .join(format!("guitar-framework-{name}-{}", std::process::id()));
            let _ = fs::remove_dir_all(&base);
            fs::create_dir_all(base.join("public/docs")).unwrap();
            fs::write(base.join("secret.txt"), "secret").unwrap();
            fs::write(base.join("public/a b.txt"), "hello").unwrap();
            fs::write(base.join("public/.env"), "KEY=1").unwrap();
            fs::write(base.join("public/docs/index.html"), "<p>").unwrap();
            Self(base)
        }

        fn mount(&self, prefix: &str) -> Vec<StaticMount> {
            let dir = self.0.join("public");
            vec![StaticMount::new(prefix, dir.to_str().unwrap()).unwrap()]
        }
    }

    impl Drop for TempTree {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[cfg(unix)]
    #[test]
    fn opens_only_regular_files() {
        let dir = std::env::temp_dir().join(format!("guitar-open-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("file"), "x").unwrap();
        std::os::unix::fs::symlink(dir.join("file"), dir.join("link")).unwrap();
        // Without O_NONBLOCK this would wait for a writer.
        let made = std::process::Command::new("mkfifo")
            .arg(dir.join("fifo"))
            .status();
        assert!(made.unwrap().success());
        let (_, opened) = open(&dir.join("file")).unwrap();
        assert!(is_same_file(&opened, &dir.join("file")));
        assert!(!is_same_file(&opened, &dir.join("link")));
        for name in ["link", "fifo", "", "missing"] {
            assert!(open(&dir.join(name)).is_none(), "{name}");
        }
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn serves_files_inside_the_root() {
        let tree = TempTree::new("inside");
        let mounts = tree.mount("/public");
        let is_file = |p: &str| matches!(resolve(&mounts, p), Some(Resolved::File(_)));
        assert!(is_file("/public/a%20b.txt"));
        assert!(is_file("/public/docs/"));
        assert!(matches!(
            resolve(&mounts, "/public/docs"),
            Some(Resolved::AddSlash)
        ));
        for missing in [
            "/public/",
            "/public",
            "/public/a%20b.txt/",
            "/publicity/a%20b.txt",
        ] {
            assert!(resolve(&mounts, missing).is_none(), "{missing}");
        }
        let root = tree.mount("/");
        assert!(matches!(
            resolve(&root, "/a%20b.txt"),
            Some(Resolved::File(_))
        ));
    }

    #[test]
    fn blocks_traversal_and_dotfiles() {
        let tree = TempTree::new("traversal");
        let mounts = tree.mount("/public");
        for path in [
            "/public/../secret.txt",
            "/public/%2e%2e/secret.txt",
            "/public/%2e%2e%2fsecret.txt",
            "/public/..%2Fsecret.txt",
            "/public/..%5Csecret.txt",
            "/public/docs/../../secret.txt",
            "/public//etc/passwd",
            "/public/.env",
            "/public/%2Eenv",
            "/public/a%20b.txt%00",
            "/public/%FF",
        ] {
            assert!(resolve(&mounts, path).is_none(), "{path}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn blocks_symlink_escape() {
        use std::os::unix::fs::symlink;
        let tree = TempTree::new("symlink");
        let public = tree.0.join("public");
        symlink(tree.0.join("secret.txt"), public.join("leak.txt")).unwrap();
        symlink(&tree.0, public.join("up")).unwrap();
        symlink(public.join(".env"), public.join("env.txt")).unwrap();
        symlink(public.join("a b.txt"), public.join("ok.txt")).unwrap();
        let mounts = tree.mount("/public");
        for path in [
            "/public/leak.txt",
            "/public/up/secret.txt",
            "/public/env.txt",
        ] {
            assert!(resolve(&mounts, path).is_none(), "{path}");
        }
        assert!(matches!(
            resolve(&mounts, "/public/ok.txt"),
            Some(Resolved::File(_))
        ));
    }

    #[test]
    fn mount_requires_a_directory() {
        let tree = TempTree::new("dir");
        let file = tree.0.join("secret.txt");
        assert!(StaticMount::new("/s", file.to_str().unwrap()).is_err());
        assert!(StaticMount::new("/s", "/definitely/not/here").is_err());
        assert!(StaticMount::new("s", tree.0.to_str().unwrap()).is_err());
    }

    #[test]
    fn parses_ranges() {
        let partial = |start, end| Range::Partial { start, end };
        for (value, expected) in [
            ("bytes=0-4", partial(0, 4)),
            ("bytes=5-", partial(5, 9)),
            ("bytes=-3", partial(7, 9)),
            ("bytes=-99", partial(0, 9)),
            ("bytes=2-99999999999999999999999", partial(2, 9)),
            ("bytes=10-", Range::Unsatisfiable),
            ("bytes=-0", Range::Unsatisfiable),
            ("bytes=4-2", Range::Full),
            ("bytes=0-1,3-4", Range::Full),
            ("bytes=a-b", Range::Full),
            ("bytes=-", Range::Full),
            ("items=0-1", Range::Full),
            ("bytes", Range::Full),
        ] {
            assert_eq!(parse_range(value, 10), expected, "{value}");
        }
        assert_eq!(parse_range("bytes=0-", 0), Range::Unsatisfiable);
    }

    #[test]
    fn conditional_requests() {
        let modified = UNIX_EPOCH + Duration::from_millis(1_700_000_000_500);
        let tag = etag(5, Some(modified));
        let check = |name: header::HeaderName, value: &str| {
            let mut headers = HeaderMap::new();
            headers.insert(name, HeaderValue::from_str(value).unwrap());
            not_modified(&headers, &tag, Some(modified))
        };
        assert!(check(header::IF_NONE_MATCH, &format!("\"other\", W/{tag}")));
        assert!(check(header::IF_NONE_MATCH, "*"));
        assert!(!check(header::IF_NONE_MATCH, "\"other\""));
        assert!(check(
            header::IF_MODIFIED_SINCE,
            &httpdate::fmt_http_date(modified)
        ));
        assert!(!check(
            header::IF_MODIFIED_SINCE,
            "Mon, 01 Jan 2001 00:00:00 GMT"
        ));
        assert!(!not_modified(&HeaderMap::new(), &tag, Some(modified)));
    }
}
