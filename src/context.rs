//! Conversion between HTTP messages and what crosses the N-API boundary.
#![forbid(unsafe_code)]

use std::borrow::Cow;
use std::collections::HashMap;
use std::fmt::Write;
use std::io;
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};

use bytes::Bytes;
use hyper::body::{Body, Frame, SizeHint};
use hyper::header::{self, HeaderName, HeaderValue};
use hyper::http::request::Parts;
use hyper::{HeaderMap, Response, StatusCode};

use crate::router::decode_query_component;
use crate::server::{ActiveGuard, StreamGuard};
use crate::static_files::FileBody;
use crate::stream::{StreamBody, StreamState};

pub enum BodyKind {
    Full(Bytes),
    File(FileBody),
    Stream(StreamBody),
}

/// The body of every response. While it exists, its connection counts as busy.
pub struct ResponseBody {
    pub kind: BodyKind,
    /// Only for HTTP/2.
    watch: Option<StreamGuard>,
    _active: Option<ActiveGuard>,
}

/// HTTP/2 bodies are handed over in pieces, so that what a client does not take stays here,
/// where its lack of progress is noticed.
const HTTP2_CHUNK: usize = 64 * 1024;

impl ResponseBody {
    pub fn new(kind: BodyKind) -> Self {
        Self {
            kind,
            watch: None,
            _active: None,
        }
    }

    pub fn watch(&mut self, watch: StreamGuard) {
        self.watch = Some(watch);
    }

    pub fn stream_state(&self) -> Option<Arc<StreamState>> {
        match &self.kind {
            BodyKind::Stream(stream) => Some(stream.state()),
            BodyKind::Full(_) | BodyKind::File(_) => None,
        }
    }

    pub fn hold(&mut self, guard: ActiveGuard) {
        self._active = Some(guard);
    }
}

impl Body for ResponseBody {
    type Data = Bytes;
    type Error = io::Error;

    fn poll_frame(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<io::Result<Frame<Bytes>>>> {
        let this = self.get_mut();
        let result = match &mut this.kind {
            BodyKind::Full(data) if data.is_empty() => Poll::Ready(None),
            BodyKind::Full(data) => {
                let piece = if this.watch.is_some() && data.len() > HTTP2_CHUNK {
                    data.split_to(HTTP2_CHUNK)
                } else {
                    std::mem::take(data)
                };
                Poll::Ready(Some(Ok(Frame::data(piece))))
            }
            BodyKind::File(file) => Pin::new(file).poll_frame(cx),
            BodyKind::Stream(stream) => Pin::new(stream).poll_frame(cx),
        };
        if let Some(watch) = &this.watch {
            watch.polled(result.is_pending());
        }
        result
    }

    fn is_end_stream(&self) -> bool {
        match &self.kind {
            BodyKind::Full(data) => data.is_empty(),
            BodyKind::File(file) => file.is_end_stream(),
            BodyKind::Stream(stream) => stream.is_end_stream(),
        }
    }

    fn size_hint(&self) -> SizeHint {
        match &self.kind {
            BodyKind::Full(data) => SizeHint::with_exact(data.len() as u64),
            BodyKind::File(file) => file.size_hint(),
            BodyKind::Stream(stream) => stream.size_hint(),
        }
    }
}

pub fn full_response(response: Response<Bytes>) -> Response<ResponseBody> {
    response.map(|body| ResponseBody::new(BodyKind::Full(body)))
}

pub fn empty_response(status: StatusCode) -> Response<ResponseBody> {
    let mut response = full_response(Response::new(Bytes::new()));
    *response.status_mut() = status;
    response
}

/// `{"error":"<reason phrase>"}` with the given status.
pub fn error_response(status: StatusCode) -> Response<ResponseBody> {
    let reason = match status {
        StatusCode::PAYLOAD_TOO_LARGE => "Payload Too Large",
        _ => status.canonical_reason().unwrap_or("Error"),
    };
    let mut response = Response::new(Bytes::from(format!("{{\"error\":\"{reason}\"}}")));
    *response.status_mut() = status;
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    full_response(response)
}

/// Writes a JSON string in pure ASCII.
fn push_json_string(out: &mut String, value: &str) {
    out.push('"');
    push_json_text(out, value);
    out.push('"');
}

fn push_json_text(out: &mut String, value: &str) {
    // Ordinary tokens dominate headers and params, so the escaper is skipped for them.
    if value
        .bytes()
        .all(|b| (0x20..0x7f).contains(&b) && b != b'"' && b != b'\\')
    {
        out.push_str(value);
    } else {
        value.chars().for_each(|c| push_json_char(out, c));
    }
}

fn push_json_char(out: &mut String, c: char) {
    match c {
        '"' => out.push_str("\\\""),
        '\\' => out.push_str("\\\\"),
        ' '..='~' => out.push(c),
        _ => {
            for unit in c.encode_utf16(&mut [0; 2]) {
                // Writing to a String cannot fail.
                let _ = write!(out, "\\u{unit:04x}");
            }
        }
    }
}

fn push_json_key(out: &mut String, first: &mut bool, key: &str) {
    out.push(if *first { '{' } else { ',' });
    *first = false;
    push_json_string(out, key);
    out.push(':');
}

/// Decoded path parameters in pattern order.
pub type Params<'r, 'p> = Vec<(&'r str, Cow<'p, str>)>;

/// Appends a JSON object, or nothing when there are no parameters.
pub fn write_params(out: &mut String, params: &Params<'_, '_>) {
    let mut first = true;
    for (name, value) in params {
        push_json_key(out, &mut first, name);
        push_json_string(out, value);
    }
    if !first {
        out.push('}');
    }
}

/// Appends a JSON object, or nothing for an empty query. Repeated keys become arrays; first-seen
/// key order is kept.
pub fn write_query(out: &mut String, query: &str) {
    let mut pairs = query
        .split('&')
        .filter(|p| !p.is_empty())
        .map(|pair| pair.split_once('=').unwrap_or((pair, "")))
        .map(|(key, value)| (decode_query_component(key), decode_query_component(value)));
    let Some(head) = pairs.next() else { return };
    let mut first = true;
    let Some(second) = pairs.next() else {
        push_json_key(out, &mut first, &head.0);
        push_json_string(out, &head.1);
        out.push('}');
        return;
    };

    let mut groups: Vec<(Cow<'_, str>, Vec<Cow<'_, str>>)> = Vec::new();
    let mut index: HashMap<Cow<'_, str>, usize> = HashMap::new();
    for (key, value) in [head, second].into_iter().chain(pairs) {
        match index.get(&key) {
            Some(&at) => groups[at].1.push(value),
            None => {
                index.insert(key.clone(), groups.len());
                groups.push((key, vec![value]));
            }
        }
    }
    for (key, values) in &groups {
        push_json_key(out, &mut first, key);
        if let [value] = values.as_slice() {
            push_json_string(out, value);
            continue;
        }
        for (i, value) in values.iter().enumerate() {
            out.push(if i == 0 { '[' } else { ',' });
            push_json_string(out, value);
        }
        out.push(']');
    }
    out.push('}');
}

/// Header bytes are read as Latin-1, as Node does.
fn push_header_text(out: &mut String, value: &HeaderValue) {
    match value.to_str() {
        Ok(text) => push_json_text(out, text),
        Err(_) => {
            for &byte in value.as_bytes() {
                push_json_char(out, char::from(byte));
            }
        }
    }
}

/// Appends a JSON object with lowercase names; repeated headers are joined.
pub fn write_headers(out: &mut String, parts: &Parts) {
    let mut first = true;
    // HTTP/2 carries the host in `:authority`, which handlers expect as `host`.
    if let Some(authority) = parts.uri.authority() {
        if !parts.headers.contains_key(header::HOST) {
            push_json_key(out, &mut first, "host");
            push_json_string(out, authority.as_str());
        }
    }
    // The map yields all values of a name one after the other.
    let mut previous: Option<&HeaderName> = None;
    for (name, value) in &parts.headers {
        if previous == Some(name) {
            let separator = if *name == header::COOKIE { "; " } else { ", " };
            out.push_str(separator);
        } else {
            if previous.is_some() {
                out.push('"');
            }
            push_json_key(out, &mut first, name.as_str());
            out.push('"');
            previous = Some(name);
        }
        push_header_text(out, value);
    }
    if previous.is_some() {
        out.push('"');
    }
    out.push_str(if first { "{}" } else { "}" });
}

const MAX_RESPONSE_HEADERS: usize = 1024;

/// Message framing belongs to hyper; a handler's value could desynchronise the connection.
fn is_framing_header(name: &HeaderName) -> bool {
    matches!(
        *name,
        header::CONTENT_LENGTH
            | header::TRANSFER_ENCODING
            | header::CONNECTION
            | header::UPGRADE
            | header::TRAILER
            | header::TE
    ) || matches!(name.as_str(), "keep-alive" | "proxy-connection")
}

fn header_value(name: &str, value: &str) -> Result<HeaderValue, String> {
    let invalid = || format!("Invalid character in header content [{name:?}]");
    if value.is_ascii() {
        return HeaderValue::from_str(value).map_err(|_| invalid());
    }
    let latin1 = value
        .chars()
        .map(|c| u8::try_from(u32::from(c)).map_err(|_| invalid()))
        .collect::<Result<Vec<u8>, _>>()?;
    HeaderValue::from_bytes(&latin1).map_err(|_| invalid())
}

/// Validates a handler's status and headers. `headers` holds `count` strings, alternating names
/// and values, joined by NUL. A NUL inside of one makes the count wrong and is refused.
pub fn response_head(status: f64, count: usize, headers: &str) -> Result<Response<()>, String> {
    // 1xx is excluded: interim responses are not final and would stall the client.
    let status = Some(status)
        .filter(|s| s.fract() == 0.0 && (200.0..=999.0).contains(s))
        .and_then(|s| StatusCode::from_u16(s as u16).ok())
        .ok_or_else(|| format!("Invalid status code: {status}"))?;
    if !count.is_multiple_of(2) {
        return Err("headers must be a flat list of name/value pairs".into());
    }
    if count / 2 > MAX_RESPONSE_HEADERS {
        return Err(format!("more than {MAX_RESPONSE_HEADERS} response headers"));
    }
    // Checked first: a NUL inside of a string would shift names and values.
    if headers.bytes().filter(|&b| b == 0).count() != count.saturating_sub(1) {
        return Err("Invalid character in header content".into());
    }
    let mut map = HeaderMap::with_capacity(count / 2 + 4);
    let mut strings = headers.split('\0').take(count);
    while let (Some(name), Some(value)) = (strings.next(), strings.next()) {
        let parsed = HeaderName::from_bytes(name.as_bytes())
            .map_err(|_| format!("Invalid header name [{name:?}]"))?;
        let value = header_value(name, value)?;
        if !is_framing_header(&parsed) {
            map.append(parsed, value);
        }
    }
    let mut response = Response::new(());
    *response.status_mut() = status;
    *response.headers_mut() = map;
    Ok(response)
}

/// The Content-Length a handler declared for a streamed body, which cannot be measured.
pub fn declared_length(headers: &str) -> Option<u64> {
    let mut strings = headers.split('\0');
    while let (Some(name), Some(value)) = (strings.next(), strings.next()) {
        if name.eq_ignore_ascii_case("content-length")
            && !value.is_empty()
            && value.bytes().all(|b| b.is_ascii_digit())
        {
            return value.parse().ok();
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use hyper::Request;

    fn written(write: impl FnOnce(&mut String)) -> String {
        let mut out = String::from("before");
        write(&mut out);
        out.split_off("before".len())
    }

    #[test]
    fn query_parsing() {
        for (query, expected) in [
            ("", ""),
            ("&&", ""),
            ("page=1", r#"{"page":"1"}"#),
            ("&page=1&", r#"{"page":"1"}"#),
            ("k=%C3%A9%F0%9F%98%80", r#"{"k":"\u00e9\ud83d\ude00"}"#),
            ("a=1&b=2&a=3", r#"{"a":["1","3"],"b":"2"}"#),
            ("q=a+b%26c&flag", r#"{"q":"a b&c","flag":""}"#),
            ("a=b=c", r#"{"a":"b=c"}"#),
            ("%22=%5C%0A", r#"{"\"":"\\\u000a"}"#),
            ("x=100%", r#"{"x":"100%"}"#),
        ] {
            assert_eq!(written(|out| write_query(out, query)), expected, "{query}");
        }
    }

    #[test]
    fn request_headers_are_joined() {
        let (parts, _) = Request::builder()
            .uri("http://example.com/x")
            .header("Accept", "a")
            .header("accept", "b")
            .header("cookie", "a=1")
            .header("cookie", "b=2")
            .header("x-l1", HeaderValue::from_bytes(b"caf\xe9").unwrap())
            .body(())
            .unwrap()
            .into_parts();
        let text = written(|out| write_headers(out, &parts));
        assert!(text.is_ascii());
        let json: serde_json::Value = serde_json::from_str(&text).unwrap();
        assert_eq!(
            json,
            serde_json::json!({
                "host": "example.com", "accept": "a, b", "cookie": "a=1; b=2", "x-l1": "caf\u{e9}"
            })
        );
    }

    #[test]
    fn response_validation() {
        let build = |status, list: &[&str]| response_head(status, list.len(), &list.join("\0"));
        for status in [0.0, 101.0, 199.0, 200.5, 1000.0, -1.0, f64::NAN] {
            assert!(build(status, &[]).is_err(), "{status}");
        }
        for headers in [
            &["x"][..],
            &["bad name", "v"],
            &["", "v"],
            &["x", "a\r\nb: c"],
            &["x", "\u{4e2d}"],
            &["x", "a\0b"],
            &["x", "a\0b\0c"],
            &["x\0y", "b"],
        ] {
            assert!(build(200.0, headers).is_err(), "{headers:?}");
        }
        let response = build(
            200.0,
            &[
                "Set-Cookie",
                "a=1",
                "set-cookie",
                "b=2",
                "Content-Length",
                "999",
                "Transfer-Encoding",
                "chunked",
                "Connection",
                "upgrade",
                "X-L1",
                "caf\u{e9}",
            ],
        )
        .unwrap();
        let headers = response.headers();
        assert_eq!(headers.get_all("set-cookie").iter().count(), 2);
        assert_eq!(headers["x-l1"].as_bytes(), b"caf\xe9");
        assert_eq!(headers.len(), 3);
    }

    #[test]
    fn declared_lengths() {
        assert_eq!(declared_length("a\0b\0Content-Length\x0042"), Some(42));
        for headers in [
            "",
            "content-length",
            "content-length\0",
            "content-length\0-1",
            "x\x001",
        ] {
            assert_eq!(declared_length(headers), None, "{headers:?}");
        }
    }
}
