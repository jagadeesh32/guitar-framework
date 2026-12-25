//! Negotiated gzip and brotli compression of complete in-memory responses.
#![forbid(unsafe_code)]

use std::cell::RefCell;
use std::sync::Arc;

use bytes::Bytes;
use flate2::{Compress, Crc, FlushCompress, Status};
use hyper::header::{self, HeaderName, HeaderValue};
use hyper::{HeaderMap, Response, StatusCode};
use tokio::sync::Semaphore;

/// Past level 2 the ratio barely improves while throughput drops by a third or more.
const GZIP_LEVEL: u32 = 2;
/// The fastest brotli level on JSON, and clearly smaller than gzip from a few KiB on.
const BROTLI_QUALITY: i32 = 2;
/// Bodies from this size on (about 0.3 ms of work) are compressed off the async threads.
const BLOCKING_BYTES: usize = 64 * 1024;

/// Large bodies compressed at the same time. The others are sent uncompressed, which beats a
/// queue: waiting costs memory and delays every response behind it.
const MAX_BLOCKING_JOBS: usize = 8;

pub const DEFAULT_THRESHOLD: usize = 1024;

pub struct CompressionConfig {
    /// Smaller bodies are sent as they are.
    pub threshold: usize,
    pub gzip: bool,
    pub brotli: bool,
}

impl Default for CompressionConfig {
    fn default() -> Self {
        Self {
            threshold: DEFAULT_THRESHOLD,
            gzip: true,
            brotli: true,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Encoding {
    Brotli,
    Gzip,
}

pub struct Compression {
    config: CompressionConfig,
    jobs: Arc<Semaphore>,
}

impl Compression {
    pub fn new(config: CompressionConfig) -> Self {
        let cores = std::thread::available_parallelism().map_or(1, usize::from);
        Self {
            config,
            jobs: Arc::new(Semaphore::new(cores.min(MAX_BLOCKING_JOBS))),
        }
    }

    /// Compresses the response if the client accepts it and it is worthwhile. A HEAD response
    /// that still has its body gets the same headers as the GET would.
    pub async fn apply(&self, request: &HeaderMap, response: Response<Bytes>) -> Response<Bytes> {
        if !(self.config.gzip || self.config.brotli)
            || response.body().is_empty()
            || response.body().len() < self.config.threshold
            || !is_eligible(&response)
        {
            return response;
        }
        let (mut parts, body) = response.into_parts();
        // Also on the uncompressed variant, or a cache could serve one variant to everyone.
        vary_on_encoding(&mut parts.headers);
        let Some(encoding) = self.negotiate(request) else {
            return Response::from_parts(parts, body);
        };
        let compressed = if body.len() < BLOCKING_BYTES {
            compress(encoding, &body)
        } else if let Ok(permit) = Arc::clone(&self.jobs).try_acquire_owned() {
            let input = body.clone();
            // The job keeps its permit when the client leaves, because it runs to its end.
            tokio::task::spawn_blocking(move || {
                let _permit = permit;
                compress(encoding, &input)
            })
            .await
            .ok()
            .flatten()
        } else {
            None
        };
        let Some(compressed) = compressed else {
            return Response::from_parts(parts, body);
        };
        parts.headers.insert(
            header::CONTENT_ENCODING,
            HeaderValue::from_static(match encoding {
                Encoding::Brotli => "br",
                Encoding::Gzip => "gzip",
            }),
        );
        // Both describe the uncompressed bytes.
        parts.headers.remove(header::CONTENT_LENGTH);
        parts.headers.remove(header::ACCEPT_RANGES);
        weaken_etag(&mut parts.headers);
        Response::from_parts(parts, compressed)
    }

    fn negotiate(&self, request: &HeaderMap) -> Option<Encoding> {
        let accepted = Accepted::parse(request)?;
        let mut best = None;
        let mut best_q = 0;
        // Brotli comes first, so it wins ties.
        for (enabled, encoding, q) in [
            (self.config.brotli, Encoding::Brotli, accepted.brotli),
            (self.config.gzip, Encoding::Gzip, accepted.gzip),
        ] {
            let q = q.or(accepted.any).unwrap_or(0);
            if enabled && q > best_q {
                best = Some(encoding);
                best_q = q;
            }
        }
        // Without its own entry identity is merely acceptable, so it never outranks a listed coding.
        best.filter(|_| accepted.identity.is_none_or(|identity| identity <= best_q))
    }
}

/// The q-values of an Accept-Encoding header, in thousandths.
#[derive(Default)]
struct Accepted {
    brotli: Option<u16>,
    gzip: Option<u16>,
    identity: Option<u16>,
    any: Option<u16>,
}

impl Accepted {
    /// `None` when the client sent no Accept-Encoding.
    fn parse(request: &HeaderMap) -> Option<Self> {
        let mut values = request.get_all(header::ACCEPT_ENCODING).iter().peekable();
        values.peek()?;
        let mut accepted = Self::default();
        for item in values
            .filter_map(|value| value.to_str().ok())
            .flat_map(|value| value.split(','))
        {
            let mut parts = item.split(';');
            let name = parts.next().unwrap_or_default().trim();
            let slot = if name.eq_ignore_ascii_case("br") {
                &mut accepted.brotli
            } else if name.eq_ignore_ascii_case("gzip") || name.eq_ignore_ascii_case("x-gzip") {
                &mut accepted.gzip
            } else if name.eq_ignore_ascii_case("identity") {
                &mut accepted.identity
            } else if name == "*" {
                &mut accepted.any
            } else {
                continue;
            };
            let q = parts
                .filter_map(|parameter| parameter.split_once('='))
                .find(|(key, _)| key.trim().eq_ignore_ascii_case("q"))
                // A malformed weight counts as a refusal: identity is always safe to send.
                .map_or(1000, |(_, q)| parse_q(q.trim()).unwrap_or(0));
            *slot = Some(q);
        }
        Some(accepted)
    }
}

/// `0`, `1`, or either with up to three decimals, in thousandths.
fn parse_q(text: &str) -> Option<u16> {
    let (whole, decimals) = text.split_once('.').unwrap_or((text, ""));
    if decimals.len() > 3 || !decimals.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let decimals: u16 = format!("{decimals:0<3}").parse().ok()?;
    match whole {
        "0" => Some(decimals),
        "1" if decimals == 0 => Some(1000),
        _ => None,
    }
}

fn is_eligible(response: &Response<Bytes>) -> bool {
    // Digests cover the bytes as sent, and a range must keep its offsets.
    const FIXED: [HeaderName; 4] = [
        header::CONTENT_ENCODING,
        header::CONTENT_RANGE,
        HeaderName::from_static("content-digest"),
        HeaderName::from_static("content-md5"),
    ];
    let headers = response.headers();
    let status = response.status();
    !status.is_informational()
        && !matches!(
            status,
            StatusCode::NO_CONTENT
                | StatusCode::RESET_CONTENT
                | StatusCode::PARTIAL_CONTENT
                | StatusCode::NOT_MODIFIED
        )
        && !FIXED.iter().any(|name| headers.contains_key(name))
        && headers
            .get(header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .is_some_and(is_compressible)
        && !has_token(headers, &header::CACHE_CONTROL, "no-transform")
}

fn is_compressible(content_type: &str) -> bool {
    let essence = content_type.split(';').next().unwrap_or_default().trim();
    let essence = essence.to_ascii_lowercase();
    essence.starts_with("text/")
        || essence.ends_with("+json")
        || essence.ends_with("+xml")
        || matches!(
            essence.as_str(),
            "application/json"
                | "application/javascript"
                | "application/x-javascript"
                | "application/ecmascript"
                | "application/xml"
                | "application/x-ndjson"
                | "application/x-www-form-urlencoded"
                | "application/graphql"
                | "application/yaml"
                | "application/toml"
                | "application/wasm"
                | "application/rtf"
                | "application/vnd.ms-fontobject"
                | "font/ttf"
                | "font/otf"
                | "image/bmp"
                | "image/x-icon"
                | "image/vnd.microsoft.icon"
        )
}

fn has_token(headers: &HeaderMap, name: &HeaderName, token: &str) -> bool {
    headers
        .get_all(name)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(','))
        .any(|item| item.trim().eq_ignore_ascii_case(token))
}

fn vary_on_encoding(headers: &mut HeaderMap) {
    if !has_token(headers, &header::VARY, "*")
        && !has_token(headers, &header::VARY, "accept-encoding")
    {
        headers.append(header::VARY, HeaderValue::from_static("Accept-Encoding"));
    }
}

/// The compressed bytes differ from those a strong validator vouches for.
fn weaken_etag(headers: &mut HeaderMap) {
    let Some(etag) = headers.get(header::ETAG) else {
        return;
    };
    if etag.as_bytes().starts_with(b"W/") {
        return;
    }
    match HeaderValue::from_bytes(&[b"W/", etag.as_bytes()].concat()) {
        Ok(weak) => headers.insert(header::ETAG, weak),
        Err(_) => headers.remove(header::ETAG),
    };
}

/// `None` when the result would not be smaller.
fn compress(encoding: Encoding, input: &[u8]) -> Option<Bytes> {
    let output = match encoding {
        Encoding::Brotli => brotli(input),
        Encoding::Gzip => gzip(input),
    }?;
    (output.len() < input.len()).then(|| output.into())
}

fn gzip(input: &[u8]) -> Option<Vec<u8>> {
    // Deflate, no flags, no timestamp, unknown OS.
    const HEADER: [u8; 10] = [0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 0xff];
    thread_local! {
        // The state is a few hundred KiB, far more than most bodies.
        static DEFLATE: RefCell<Compress> =
            RefCell::new(Compress::new(flate2::Compression::new(GZIP_LEVEL), false));
    }
    // Never grows: output that does not fit is of no use.
    let mut output = Vec::with_capacity(input.len().max(HEADER.len()));
    output.extend_from_slice(&HEADER);
    let status = DEFLATE.with_borrow_mut(|deflate| {
        deflate.reset();
        deflate.compress_vec(input, &mut output, FlushCompress::Finish)
    });
    if !matches!(status, Ok(Status::StreamEnd)) {
        return None;
    }
    let mut crc = Crc::new();
    crc.update(input);
    output.extend_from_slice(&crc.sum().to_le_bytes());
    // The format stores the length modulo 2^32.
    output.extend_from_slice(&(input.len() as u32).to_le_bytes());
    Some(output)
}

fn brotli(mut input: &[u8]) -> Option<Vec<u8>> {
    let window = usize::BITS - input.len().leading_zeros();
    let params = brotli::enc::BrotliEncoderParams {
        quality: BROTLI_QUALITY,
        // The encoder allocates in proportion to its window, so it is fitted to the body.
        lgwin: window.clamp(16, 20) as i32,
        size_hint: input.len(),
        ..Default::default()
    };
    let mut output = Vec::with_capacity(input.len() / 4);
    brotli::BrotliCompress(&mut input, &mut output, &params).ok()?;
    Some(output)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;

    fn accept(value: &'static str) -> HeaderMap {
        let mut headers = HeaderMap::new();
        headers.insert(header::ACCEPT_ENCODING, HeaderValue::from_static(value));
        headers
    }

    fn json(len: usize) -> Response<Bytes> {
        let mut text = String::from("[");
        for i in 0.. {
            if text.len() >= len {
                break;
            }
            text.push_str(&format!("{{\"id\":{i},\"name\":\"User {}\"}},", i * 31));
        }
        Response::builder()
            .header(header::CONTENT_TYPE, "application/json; charset=utf-8")
            .body(Bytes::from(text))
            .unwrap()
    }

    fn decode(response: &Response<Bytes>) -> Vec<u8> {
        let mut out = Vec::new();
        let body = response.body().as_ref();
        match response.headers()[header::CONTENT_ENCODING].as_bytes() {
            b"gzip" => flate2::read::GzDecoder::new(body).read_to_end(&mut out),
            _ => brotli::Decompressor::new(body, 4096).read_to_end(&mut out),
        }
        .unwrap();
        out
    }

    fn encoding(response: &Response<Bytes>) -> Option<&str> {
        let value = response.headers().get(header::CONTENT_ENCODING)?;
        Some(value.to_str().unwrap())
    }

    #[test]
    fn negotiation() {
        use Encoding::{Brotli, Gzip};
        let compression = Compression::new(Default::default());
        for (value, expected) in [
            ("gzip, deflate, br", Some(Brotli)),
            ("gzip", Some(Gzip)),
            ("X-GZIP", Some(Gzip)),
            ("gzip;q=1.0, br;q=0.9", Some(Gzip)),
            ("br;q=0, gzip;q=0.001", Some(Gzip)),
            ("br ; Q=0.000 , GZIP", Some(Gzip)),
            ("*", Some(Brotli)),
            ("*;q=0.5, br;q=0", Some(Gzip)),
            ("*;q=0", None),
            ("gzip;q=0, *", Some(Brotli)),
            ("identity", None),
            ("identity;q=1, gzip;q=0.5", None),
            ("identity;q=0.5, gzip;q=0.5", Some(Gzip)),
            ("identity;q=0, gzip;q=0.1", Some(Gzip)),
            ("deflate, zstd", None),
            ("gzip;q=2", None),
            ("gzip;q=0.1234", None),
            ("gzip;q=", None),
            ("gzip;q=-1", None),
            ("gzip;q=1.001", None),
            ("", None),
            (",;,;q=1", None),
        ] {
            assert_eq!(compression.negotiate(&accept(value)), expected, "{value:?}");
        }
        assert_eq!(compression.negotiate(&HeaderMap::new()), None);

        let mut split = accept("gzip;q=0");
        split.append(header::ACCEPT_ENCODING, HeaderValue::from_static("br"));
        assert_eq!(compression.negotiate(&split), Some(Brotli));

        let gzip_only = Compression::new(CompressionConfig {
            brotli: false,
            ..Default::default()
        });
        assert_eq!(gzip_only.negotiate(&accept("br, gzip;q=0.1")), Some(Gzip));
        assert_eq!(gzip_only.negotiate(&accept("br")), None);
    }

    #[tokio::test]
    async fn round_trips_small_and_large_bodies() {
        let compression = Compression::new(Default::default());
        for len in [1024, 5_000, BLOCKING_BYTES + 1, 3_000_000] {
            for (value, name) in [("gzip", "gzip"), ("br", "br")] {
                let original = json(len).into_body();
                // Twice, so that the reused state is covered as well.
                for _ in 0..2 {
                    let response = compression.apply(&accept(value), json(len)).await;
                    assert_eq!(encoding(&response), Some(name));
                    assert_eq!(response.headers()[header::VARY], "Accept-Encoding");
                    assert!(response.body().len() < original.len() / 2);
                    assert_eq!(decode(&response), original);
                }
            }
        }
    }

    #[tokio::test]
    async fn large_jobs_are_bounded() {
        let compression = Compression::new(Default::default());
        let request = accept("gzip");
        let all = compression.jobs.available_permits() as u32;
        let busy = compression.jobs.acquire_many(all).await.unwrap();
        let response = compression.apply(&request, json(BLOCKING_BYTES * 2)).await;
        assert_eq!(encoding(&response), None);
        assert_eq!(response.headers()[header::VARY], "Accept-Encoding");
        let small = compression.apply(&request, json(5000)).await;
        assert_eq!(encoding(&small), Some("gzip"));
        drop(busy);
        let response = compression.apply(&request, json(BLOCKING_BYTES * 2)).await;
        assert_eq!(encoding(&response), Some("gzip"));
        assert_eq!(compression.jobs.available_permits() as u32, all);
    }

    #[tokio::test]
    async fn skips_what_must_not_change() {
        let compression = Compression::new(Default::default());
        let request = accept("gzip, br");
        let skipped = |response: Response<Bytes>| {
            let (request, compression) = (&request, &compression);
            async move {
                let (headers, body) = (response.headers().clone(), response.body().clone());
                let response = compression.apply(request, response).await;
                assert_eq!(response.headers(), &headers);
                assert_eq!(response.body(), &body);
            }
        };
        skipped(json(100)).await;
        for status in [204, 205, 206, 304] {
            let mut response = json(5000);
            *response.status_mut() = StatusCode::from_u16(status).unwrap();
            skipped(response).await;
        }
        for (name, value) in [
            (header::CONTENT_ENCODING, "br"),
            (header::CONTENT_ENCODING, "identity"),
            (header::CONTENT_RANGE, "bytes 0-1/5"),
            (header::CACHE_CONTROL, "public, No-Transform"),
            (header::CONTENT_TYPE, "image/png"),
            (header::CONTENT_TYPE, "application/octet-stream"),
        ] {
            let mut response = json(5000);
            response
                .headers_mut()
                .insert(name, HeaderValue::from_static(value));
            skipped(response).await;
        }
        let mut untyped = json(5000);
        untyped.headers_mut().remove(header::CONTENT_TYPE);
        skipped(untyped).await;
    }

    #[tokio::test]
    async fn adjusts_dependent_headers() {
        let compression = Compression::new(Default::default());
        let build = || {
            let mut response = json(5000);
            let headers = response.headers_mut();
            headers.insert(header::ETAG, HeaderValue::from_static("\"abc\""));
            headers.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
            headers.insert(header::CONTENT_LENGTH, HeaderValue::from_static("5000"));
            headers.insert(header::VARY, HeaderValue::from_static("Origin"));
            response
        };
        let response = compression.apply(&accept("gzip"), build()).await;
        let headers = response.headers();
        assert_eq!(headers[header::ETAG], "W/\"abc\"");
        assert!(!headers.contains_key(header::ACCEPT_RANGES));
        assert!(!headers.contains_key(header::CONTENT_LENGTH));
        let vary: Vec<_> = headers.get_all(header::VARY).iter().collect();
        assert_eq!(vary, ["Origin", "Accept-Encoding"]);

        let response = compression.apply(&accept("identity"), build()).await;
        assert_eq!(encoding(&response), None);
        assert_eq!(response.headers()[header::ETAG], "\"abc\"");
        assert_eq!(response.headers().get_all(header::VARY).iter().count(), 2);

        for present in ["*", "origin, accept-encoding"] {
            let mut response = build();
            response
                .headers_mut()
                .insert(header::VARY, HeaderValue::from_static(present));
            response
                .headers_mut()
                .insert(header::ETAG, HeaderValue::from_static("W/\"abc\""));
            let response = compression.apply(&accept("br"), response).await;
            assert_eq!(response.headers()[header::VARY], present);
            assert_eq!(response.headers().get_all(header::VARY).iter().count(), 1);
            assert_eq!(response.headers()[header::ETAG], "W/\"abc\"");
        }
    }

    #[tokio::test]
    async fn keeps_bodies_that_do_not_shrink() {
        // Pseudo-random bytes, mislabelled as text.
        let mut state = 1u64;
        let noise: Vec<u8> = std::iter::repeat_with(|| {
            state = state.wrapping_mul(6364136223846793005).wrapping_add(1);
            (state >> 56) as u8
        })
        .take(4096)
        .collect();
        let compression = Compression::new(CompressionConfig {
            threshold: 0,
            ..Default::default()
        });
        for body in [Bytes::from(noise), Bytes::from_static(b"a"), Bytes::new()] {
            for value in ["gzip", "br"] {
                let mut response = Response::new(body.clone());
                response
                    .headers_mut()
                    .insert(header::CONTENT_TYPE, HeaderValue::from_static("text/plain"));
                let response = compression.apply(&accept(value), response).await;
                assert_eq!(encoding(&response), None);
                assert_eq!(response.body(), &body);
            }
        }
    }
}
