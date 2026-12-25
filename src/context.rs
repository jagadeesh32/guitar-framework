//! Conversion between HTTP messages and what crosses the N-API boundary,
//! and the registry of requests waiting for JavaScript to answer.
#![forbid(unsafe_code)]

use std::borrow::Cow;
use std::collections::HashMap;
use std::hash::{BuildHasherDefault, Hasher};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use bytes::Bytes;
use http_body_util::{Either, Full};
use hyper::header::{self, HeaderName, HeaderValue};
use hyper::http::request::Parts;
use hyper::{HeaderMap, Response, StatusCode};
use tokio::sync::oneshot;

use crate::router::decode_query_component;
use crate::static_files::FileBody;

pub type ResponseBody = Either<Full<Bytes>, FileBody>;

pub fn full_response(response: Response<Bytes>) -> Response<ResponseBody> {
    response.map(|body| ResponseBody::Left(Full::new(body)))
}

pub fn empty_response(status: StatusCode) -> Response<ResponseBody> {
    let mut response = Response::new(ResponseBody::Left(Full::default()));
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

fn push_json_string(out: &mut String, value: &str) {
    // Ordinary tokens dominate headers and params, so the escaper is skipped for them.
    if value.bytes().all(|b| b >= 0x20 && b != b'"' && b != b'\\') {
        out.push('"');
        out.push_str(value);
        out.push('"');
    } else {
        out.push_str(&serde_json::Value::from(value).to_string());
    }
}

fn push_json_key(out: &mut String, key: &str) {
    out.push(if out.is_empty() { '{' } else { ',' });
    push_json_string(out, key);
    out.push(':');
}

pub fn params_json(params: &[(&str, Cow<'_, str>)]) -> Option<String> {
    if params.is_empty() {
        return None;
    }
    let mut out = String::new();
    for (name, value) in params {
        push_json_key(&mut out, name);
        push_json_string(&mut out, value);
    }
    out.push('}');
    Some(out)
}

/// Repeated keys become arrays; first-seen key order is kept.
pub fn query_json(query: &str) -> Option<String> {
    let mut groups: Vec<(Cow<'_, str>, Vec<Cow<'_, str>>)> = Vec::new();
    let mut index: HashMap<Cow<'_, str>, usize> = HashMap::new();
    for pair in query.split('&').filter(|p| !p.is_empty()) {
        let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
        let key = decode_query_component(key);
        let value = decode_query_component(value);
        match index.get(&key) {
            Some(&at) => groups[at].1.push(value),
            None => {
                index.insert(key.clone(), groups.len());
                groups.push((key, vec![value]));
            }
        }
    }
    if groups.is_empty() {
        return None;
    }
    let mut out = String::with_capacity(query.len() + 16);
    for (key, values) in &groups {
        push_json_key(&mut out, key);
        if let [value] = values.as_slice() {
            push_json_string(&mut out, value);
            continue;
        }
        for (i, value) in values.iter().enumerate() {
            out.push(if i == 0 { '[' } else { ',' });
            push_json_string(&mut out, value);
        }
        out.push(']');
    }
    out.push('}');
    Some(out)
}

/// Header bytes are read as Latin-1, as Node does.
fn header_text(value: &HeaderValue) -> Cow<'_, str> {
    match value.to_str() {
        Ok(text) => Cow::Borrowed(text),
        Err(_) => Cow::Owned(value.as_bytes().iter().copied().map(char::from).collect()),
    }
}

pub fn headers_json(parts: &Parts) -> String {
    let headers = &parts.headers;
    let mut out = String::with_capacity(256);
    // HTTP/2 carries the host in `:authority`, which handlers expect as `host`.
    if !headers.contains_key(header::HOST) {
        if let Some(authority) = parts.uri.authority() {
            push_json_key(&mut out, "host");
            push_json_string(&mut out, authority.as_str());
        }
    }
    for name in headers.keys() {
        push_json_key(&mut out, name.as_str());
        let mut values = headers.get_all(name).iter();
        let Some(first) = values.next() else { continue };
        let mut text = header_text(first);
        let separator = if name == header::COOKIE { "; " } else { ", " };
        for value in values {
            let joined = text.to_mut();
            joined.push_str(separator);
            joined.push_str(&header_text(value));
        }
        push_json_string(&mut out, &text);
    }
    if out.is_empty() {
        out.push('{');
    }
    out.push('}');
    out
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

/// Validates a handler's status and flat `[name, value, ...]` headers.
pub fn build_response(
    status: f64,
    headers: &[String],
    body: Bytes,
) -> Result<Response<Bytes>, String> {
    // 1xx is excluded: interim responses are not final and would stall the client.
    let status = Some(status)
        .filter(|s| s.fract() == 0.0 && (200.0..=999.0).contains(s))
        .and_then(|s| StatusCode::from_u16(s as u16).ok())
        .ok_or_else(|| format!("Invalid status code: {status}"))?;
    if !headers.len().is_multiple_of(2) {
        return Err("headers must be a flat list of name/value pairs".into());
    }
    if headers.len() / 2 > MAX_RESPONSE_HEADERS {
        return Err(format!("more than {MAX_RESPONSE_HEADERS} response headers"));
    }
    let mut map = HeaderMap::with_capacity(headers.len() / 2 + 4);
    for pair in headers.chunks_exact(2) {
        let name = HeaderName::from_bytes(pair[0].as_bytes())
            .map_err(|_| format!("Invalid header name [{:?}]", pair[0]))?;
        let value = header_value(&pair[0], &pair[1])?;
        if !is_framing_header(&name) {
            map.append(name, value);
        }
    }
    let mut response = Response::new(body);
    *response.status_mut() = status;
    *response.headers_mut() = map;
    Ok(response)
}

/// Request ids are sequential, so spreading their bits is all the hashing needed.
#[derive(Default)]
struct IdHasher(u64);

impl Hasher for IdHasher {
    fn finish(&self) -> u64 {
        self.0
    }
    fn write(&mut self, bytes: &[u8]) {
        for &byte in bytes {
            self.write_u64(self.0 ^ u64::from(byte));
        }
    }
    fn write_u64(&mut self, value: u64) {
        self.0 = value.wrapping_mul(0x9E37_79B9_7F4A_7C15).rotate_left(32);
    }
}

type Shard = Mutex<HashMap<u64, oneshot::Sender<Response<Bytes>>, BuildHasherDefault<IdHasher>>>;

const PENDING_SHARDS: usize = 32;
/// `Number.MAX_SAFE_INTEGER`
const ID_MASK: u64 = (1 << 53) - 1;

/// Requests handed to JavaScript and not answered yet.
pub struct Pending {
    next_id: AtomicU64,
    shards: Vec<Shard>,
}

impl Pending {
    pub fn new() -> Self {
        Self {
            next_id: AtomicU64::new(1),
            shards: (0..PENDING_SHARDS).map(|_| Shard::default()).collect(),
        }
    }

    fn shard(
        &self,
        id: u64,
    ) -> MutexGuard<'_, HashMap<u64, oneshot::Sender<Response<Bytes>>, BuildHasherDefault<IdHasher>>>
    {
        self.shards[id as usize % PENDING_SHARDS]
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
    }

    pub fn register(self: &Arc<Self>) -> PendingRequest {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed) & ID_MASK;
        let (sender, receiver) = oneshot::channel();
        self.shard(id).insert(id, sender);
        PendingRequest {
            id,
            registry: Arc::clone(self),
            receiver,
            settled: false,
        }
    }

    /// Returns false when the request is no longer waiting.
    pub fn complete(&self, id: i64, response: Response<Bytes>) -> bool {
        let Ok(id) = u64::try_from(id) else {
            return false;
        };
        let sender = self.shard(id).remove(&id);
        sender.is_some_and(|sender| sender.send(response).is_ok())
    }

    /// Drops every waiting request, which wakes each one with `None`.
    pub fn abandon_all(&self) {
        for shard in &self.shards {
            shard.lock().unwrap_or_else(PoisonError::into_inner).clear();
        }
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.shards.iter().map(|s| s.lock().unwrap().len()).sum()
    }
}

/// Owns one registry entry; dropping it (disconnect, timeout) removes the entry.
pub struct PendingRequest {
    pub id: u64,
    registry: Arc<Pending>,
    receiver: oneshot::Receiver<Response<Bytes>>,
    settled: bool,
}

impl PendingRequest {
    /// `None` when the server gave up on the request.
    pub async fn wait(&mut self) -> Option<Response<Bytes>> {
        let result = (&mut self.receiver).await;
        self.settled = true;
        result.ok()
    }
}

impl Drop for PendingRequest {
    fn drop(&mut self) {
        // Once settled the sender has already left the registry.
        if !self.settled {
            drop(self.registry.shard(self.id).remove(&self.id));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use hyper::Request;

    fn list(values: &[&str]) -> Vec<String> {
        values.iter().map(|v| v.to_string()).collect()
    }

    #[test]
    fn query_parsing() {
        for (query, expected) in [
            ("", None),
            ("&&", None),
            ("page=1", Some(r#"{"page":"1"}"#)),
            ("a=1&b=2&a=3", Some(r#"{"a":["1","3"],"b":"2"}"#)),
            ("q=a+b%26c&flag", Some(r#"{"q":"a b&c","flag":""}"#)),
            ("a=b=c", Some(r#"{"a":"b=c"}"#)),
            ("%22=%5C%0A", Some(r#"{"\"":"\\\n"}"#)),
            ("x=100%", Some(r#"{"x":"100%"}"#)),
        ] {
            assert_eq!(query_json(query).as_deref(), expected, "{query}");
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
        let json: serde_json::Value = serde_json::from_str(&headers_json(&parts)).unwrap();
        assert_eq!(
            json,
            serde_json::json!({
                "host": "example.com", "accept": "a, b", "cookie": "a=1; b=2", "x-l1": "caf\u{e9}"
            })
        );
    }

    #[test]
    fn response_validation() {
        let build = |status, headers: &[&str]| build_response(status, &list(headers), Bytes::new());
        for status in [0.0, 101.0, 199.0, 200.5, 1000.0, -1.0, f64::NAN] {
            assert!(build(status, &[]).is_err(), "{status}");
        }
        for headers in [
            &["x"][..],
            &["bad name", "v"],
            &["", "v"],
            &["x", "a\r\nb: c"],
            &["x", "\u{4e2d}"],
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
    fn pending_entries_do_not_leak() {
        let pending = Arc::new(Pending::new());
        let request = pending.register();
        let id = request.id as i64;
        assert_eq!(pending.len(), 1);
        drop(request);
        assert_eq!(pending.len(), 0);
        assert!(!pending.complete(id, Response::new(Bytes::new())));
        assert!(!pending.complete(-1, Response::new(Bytes::new())));

        let request = pending.register();
        assert!(pending.complete(request.id as i64, Response::new(Bytes::new())));
        assert!(!pending.complete(request.id as i64, Response::new(Bytes::new())));
        assert_eq!(pending.len(), 0);
    }
}
