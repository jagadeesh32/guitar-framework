//! CORS and rate limiting, evaluated before a request can reach JavaScript.
#![forbid(unsafe_code)]

use std::collections::hash_map::{Entry, RandomState};
use std::collections::HashMap;
use std::hash::BuildHasher;
use std::net::{IpAddr, SocketAddr};
use std::sync::{Mutex, PoisonError};
use std::time::{Duration, Instant};

use hyper::header::{self, HeaderName, HeaderValue};
use hyper::{HeaderMap, Method};

const DEFAULT_METHODS: &str = "GET, HEAD, PUT, PATCH, POST, DELETE";

#[derive(Default)]
pub struct CorsConfig {
    pub origin: Option<Vec<String>>,
    pub methods: Option<Vec<String>>,
    pub allowed_headers: Option<Vec<String>>,
    pub exposed_headers: Option<Vec<String>>,
    pub credentials: bool,
    pub max_age: Option<u64>,
}

enum Origins {
    Any,
    List(Vec<String>),
}

pub struct Cors {
    origins: Origins,
    methods: HeaderValue,
    /// `None` reflects whatever the preflight asks for.
    allowed_headers: Option<HeaderValue>,
    exposed_headers: Option<HeaderValue>,
    credentials: bool,
    max_age: Option<HeaderValue>,
}

fn join_header(name: &str, values: &[String]) -> Result<HeaderValue, String> {
    HeaderValue::from_str(&values.join(", ")).map_err(|_| format!("useCors: invalid {name}"))
}

impl Cors {
    pub fn new(config: CorsConfig) -> Result<Self, String> {
        let origins = match config.origin {
            None => Origins::Any,
            Some(list) if list.iter().any(|o| o == "*") => Origins::Any,
            Some(list) => Origins::List(
                list.iter()
                    .map(|o| o.trim_end_matches('/').to_ascii_lowercase())
                    .collect(),
            ),
        };
        if config.credentials {
            if matches!(origins, Origins::Any) {
                return Err("useCors: credentials requires an explicit origin list".into());
            }
            // Browsers treat `*` literally on credentialed requests, so it would silently not work.
            let lists = [
                &config.methods,
                &config.allowed_headers,
                &config.exposed_headers,
            ];
            if lists.into_iter().flatten().flatten().any(|v| v == "*") {
                return Err("useCors: '*' cannot be combined with credentials".into());
            }
        }
        let non_empty = |list: Option<Vec<String>>| list.filter(|l| !l.is_empty());
        Ok(Self {
            origins,
            methods: match non_empty(config.methods) {
                Some(list) => join_header("methods", &list)?,
                None => HeaderValue::from_static(DEFAULT_METHODS),
            },
            allowed_headers: config
                .allowed_headers
                .map(|list| join_header("allowedHeaders", &list))
                .transpose()?,
            exposed_headers: non_empty(config.exposed_headers)
                .map(|list| join_header("exposedHeaders", &list))
                .transpose()?,
            credentials: config.credentials,
            max_age: config.max_age.map(HeaderValue::from),
        })
    }

    pub fn is_preflight(method: &Method, headers: &HeaderMap) -> bool {
        *method == Method::OPTIONS
            && headers.contains_key(header::ORIGIN)
            && headers.contains_key(header::ACCESS_CONTROL_REQUEST_METHOD)
    }

    fn allows(&self, origin: &HeaderValue) -> bool {
        match &self.origins {
            Origins::Any => true,
            Origins::List(list) => list
                .iter()
                .any(|o| o.as_bytes().eq_ignore_ascii_case(origin.as_bytes())),
        }
    }

    /// Adds the headers every response carries. `origin` is the request's Origin.
    pub fn apply(&self, origin: Option<&HeaderValue>, out: &mut HeaderMap) {
        let allow_origin = match &self.origins {
            Origins::Any => Some(HeaderValue::from_static("*")),
            Origins::List(_) => {
                // Also sent for refused origins, or a cache could replay that response to an allowed one.
                out.append(header::VARY, HeaderValue::from_static("Origin"));
                origin.filter(|o| self.allows(o)).cloned()
            }
        };
        let Some(allow_origin) = allow_origin else {
            return;
        };
        out.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, allow_origin);
        if self.credentials {
            out.insert(
                header::ACCESS_CONTROL_ALLOW_CREDENTIALS,
                HeaderValue::from_static("true"),
            );
        }
        if let Some(exposed) = &self.exposed_headers {
            out.insert(header::ACCESS_CONTROL_EXPOSE_HEADERS, exposed.clone());
        }
    }

    /// Adds the preflight-only headers; [`Cors::apply`] still adds the common ones.
    pub fn apply_preflight(&self, request: &HeaderMap, out: &mut HeaderMap) {
        if !request
            .get(header::ORIGIN)
            .is_some_and(|origin| self.allows(origin))
        {
            return;
        }
        out.insert(header::ACCESS_CONTROL_ALLOW_METHODS, self.methods.clone());
        match &self.allowed_headers {
            Some(allowed) => {
                out.insert(header::ACCESS_CONTROL_ALLOW_HEADERS, allowed.clone());
            }
            None => {
                out.append(
                    header::VARY,
                    HeaderValue::from_static("Access-Control-Request-Headers"),
                );
                if let Some(requested) = request.get(header::ACCESS_CONTROL_REQUEST_HEADERS) {
                    out.insert(header::ACCESS_CONTROL_ALLOW_HEADERS, requested.clone());
                }
            }
        }
        if let Some(max_age) = &self.max_age {
            out.insert(header::ACCESS_CONTROL_MAX_AGE, max_age.clone());
        }
    }
}

const SHARDS: usize = 16;
const MAX_ENTRIES_PER_SHARD: usize = 65_536;

struct Window {
    started: Instant,
    count: u64,
}

struct Shard {
    windows: HashMap<IpAddr, Window>,
    next_sweep: Instant,
}

/// Fixed-window request counter per client address.
pub struct RateLimiter {
    max: u64,
    window: Duration,
    trust_proxy: bool,
    hasher: RandomState,
    shards: Vec<Mutex<Shard>>,
    max_entries_per_shard: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Decision {
    pub allowed: bool,
    pub limit: u64,
    pub remaining: u64,
    pub reset_secs: u64,
}

impl RateLimiter {
    pub fn new(max: u64, window: Duration, trust_proxy: bool) -> Self {
        let now = Instant::now();
        Self {
            max,
            window,
            trust_proxy,
            hasher: RandomState::new(),
            shards: (0..SHARDS)
                .map(|_| {
                    Mutex::new(Shard {
                        windows: HashMap::new(),
                        next_sweep: now,
                    })
                })
                .collect(),
            max_entries_per_shard: MAX_ENTRIES_PER_SHARD,
        }
    }

    /// The address a request is counted against.
    pub fn client_ip(&self, peer: IpAddr, headers: &HeaderMap) -> IpAddr {
        let forwarded = self.trust_proxy.then(|| forwarded_ip(headers)).flatten();
        forwarded.unwrap_or(peer).to_canonical()
    }

    pub fn check(&self, ip: IpAddr, now: Instant) -> Decision {
        let ip = network(ip);
        let index = self.hasher.hash_one(ip) as usize % SHARDS;
        let mut shard = self.shards[index]
            .lock()
            .unwrap_or_else(PoisonError::into_inner);

        if now >= shard.next_sweep {
            let window = self.window;
            shard
                .windows
                .retain(|_, w| now.saturating_duration_since(w.started) < window);
            shard.windows.shrink_to(1024);
            shard.next_sweep = now + window;
        }
        // Expired entries are only swept once per window, so a flood of distinct addresses needs a hard cap.
        if shard.windows.len() >= self.max_entries_per_shard && !shard.windows.contains_key(&ip) {
            if let Some(victim) = shard.windows.keys().next().copied() {
                shard.windows.remove(&victim);
            }
        }

        let entry = match shard.windows.entry(ip) {
            Entry::Occupied(entry) => {
                let entry = entry.into_mut();
                if now.saturating_duration_since(entry.started) >= self.window {
                    *entry = Window {
                        started: now,
                        count: 0,
                    };
                }
                entry
            }
            Entry::Vacant(entry) => entry.insert(Window {
                started: now,
                count: 0,
            }),
        };
        let allowed = entry.count < self.max;
        if allowed {
            entry.count += 1;
        }
        let left = self
            .window
            .saturating_sub(now.saturating_duration_since(entry.started));
        Decision {
            allowed,
            limit: self.max,
            remaining: self.max - entry.count,
            reset_secs: (left.as_millis().div_ceil(1000) as u64).max(1),
        }
    }
}

/// What counts as one client. A single IPv6 subscriber usually controls a whole /64.
fn network(ip: IpAddr) -> IpAddr {
    match ip {
        IpAddr::V4(_) => ip,
        IpAddr::V6(v6) => IpAddr::V6((u128::from(v6) >> 64 << 64).into()),
    }
}

/// The client address our own proxy reports.
pub fn forwarded_ip(headers: &HeaderMap) -> Option<IpAddr> {
    // The right-most entry is the one our own proxy appended; anything to its left is client-supplied.
    let value = last_forwarded(headers, "x-forwarded-for")?;
    parse_ip(value).map(|ip| ip.to_canonical())
}

/// Whether our own proxy reports that the client used TLS.
pub fn forwarded_https(headers: &HeaderMap) -> bool {
    last_forwarded(headers, "x-forwarded-proto").is_some_and(|v| v.eq_ignore_ascii_case("https"))
}

fn last_forwarded<'h>(headers: &'h HeaderMap, name: &str) -> Option<&'h str> {
    let value = headers.get_all(name).iter().next_back()?.to_str().ok()?;
    value.rsplit(',').next().map(str::trim)
}

fn parse_ip(value: &str) -> Option<IpAddr> {
    value
        .parse::<IpAddr>()
        .ok()
        .or_else(|| value.parse::<SocketAddr>().ok().map(|a| a.ip()))
        .or_else(|| {
            value
                .strip_prefix('[')?
                .strip_suffix(']')?
                .parse::<IpAddr>()
                .ok()
        })
}

impl Decision {
    pub fn apply(&self, out: &mut HeaderMap) {
        const LIMIT: HeaderName = HeaderName::from_static("x-ratelimit-limit");
        const REMAINING: HeaderName = HeaderName::from_static("x-ratelimit-remaining");
        const RESET: HeaderName = HeaderName::from_static("x-ratelimit-reset");
        out.insert(LIMIT, self.limit.into());
        out.insert(REMAINING, self.remaining.into());
        out.insert(RESET, self.reset_secs.into());
        if !self.allowed {
            out.insert(header::RETRY_AFTER, self.reset_secs.into());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn strings(values: &[&str]) -> Option<Vec<String>> {
        Some(values.iter().map(|v| v.to_string()).collect())
    }

    fn ip(value: &str) -> IpAddr {
        value.parse().unwrap()
    }

    #[test]
    fn cors_defaults_to_any_origin() {
        let cors = Cors::new(CorsConfig::default()).unwrap();
        let mut out = HeaderMap::new();
        cors.apply(None, &mut out);
        assert_eq!(out["access-control-allow-origin"], "*");
        assert!(!out.contains_key("vary"));
    }

    #[test]
    fn cors_credentials_need_explicit_origins() {
        let config = |origin, allowed_headers| CorsConfig {
            origin,
            allowed_headers,
            credentials: true,
            ..Default::default()
        };
        assert!(Cors::new(config(None, None)).is_err());
        assert!(Cors::new(config(strings(&["*"]), None)).is_err());
        assert!(Cors::new(config(strings(&["https://a.com"]), strings(&["*"]))).is_err());
        assert!(Cors::new(config(strings(&["https://a.com"]), None)).is_ok());
    }

    #[test]
    fn cors_reflects_only_listed_origins() {
        let cors = Cors::new(CorsConfig {
            origin: strings(&["https://a.com/"]),
            credentials: true,
            ..Default::default()
        })
        .unwrap();
        let good = HeaderValue::from_static("https://a.com");
        let mut out = HeaderMap::new();
        cors.apply(Some(&good), &mut out);
        assert_eq!(out["access-control-allow-origin"], "https://a.com");
        assert_eq!(out["access-control-allow-credentials"], "true");
        assert_eq!(out["vary"], "Origin");

        let bad = HeaderValue::from_static("https://a.com.evil.com");
        let mut out = HeaderMap::new();
        cors.apply(Some(&bad), &mut out);
        assert!(!out.contains_key("access-control-allow-origin"));
        assert!(!out.contains_key("access-control-allow-credentials"));
        assert_eq!(out["vary"], "Origin");
    }

    #[test]
    fn cors_preflight() {
        let cors = Cors::new(CorsConfig {
            max_age: Some(600),
            ..Default::default()
        })
        .unwrap();
        let mut request = HeaderMap::new();
        request.insert("origin", HeaderValue::from_static("https://x.dev"));
        assert!(!Cors::is_preflight(&Method::OPTIONS, &request));
        request.insert(
            "access-control-request-method",
            HeaderValue::from_static("PUT"),
        );
        request.insert(
            "access-control-request-headers",
            HeaderValue::from_static("x-token"),
        );
        assert!(Cors::is_preflight(&Method::OPTIONS, &request));
        assert!(!Cors::is_preflight(&Method::GET, &request));
        let mut out = HeaderMap::new();
        cors.apply_preflight(&request, &mut out);
        assert_eq!(out["access-control-allow-headers"], "x-token");
        assert_eq!(out["access-control-allow-methods"], DEFAULT_METHODS);
        assert_eq!(out["access-control-max-age"], "600");
    }

    #[test]
    fn limiter_counts_and_resets() {
        let limiter = RateLimiter::new(2, Duration::from_secs(10), false);
        let start = Instant::now();
        let a = ip("10.0.0.1");
        assert_eq!(limiter.check(a, start).remaining, 1);
        assert_eq!(limiter.check(a, start).remaining, 0);
        let denied = limiter.check(a, start + Duration::from_millis(8_500));
        assert_eq!(
            denied,
            Decision {
                allowed: false,
                limit: 2,
                remaining: 0,
                reset_secs: 2
            }
        );
        assert!(limiter.check(ip("10.0.0.2"), start).allowed);
        assert!(limiter.check(a, start + Duration::from_secs(10)).allowed);
    }

    #[test]
    fn limiter_counts_ipv6_networks() {
        let limiter = RateLimiter::new(1, Duration::from_secs(10), false);
        let now = Instant::now();
        assert!(limiter.check(ip("2001:db8:1:1::1"), now).allowed);
        assert!(!limiter.check(ip("2001:db8:1:1:ffff::2"), now).allowed);
        assert!(limiter.check(ip("2001:db8:1:2::1"), now).allowed);
        assert!(limiter.check(ip("10.0.0.1"), now).allowed);
        assert!(limiter.check(ip("10.0.0.2"), now).allowed);
    }

    #[test]
    fn limiter_memory_is_bounded() {
        let entries = |l: &RateLimiter| -> usize {
            l.shards
                .iter()
                .map(|s| s.lock().unwrap().windows.len())
                .sum()
        };
        let mut limiter = RateLimiter::new(1, Duration::from_secs(1), false);
        limiter.max_entries_per_shard = 8;
        let start = Instant::now();
        for i in 0..5_000u32 {
            limiter.check(IpAddr::V4(i.into()), start);
        }
        assert!(entries(&limiter) <= 8 * SHARDS);
        for i in 0..200u32 {
            limiter.check(ip("10.0.0.1"), start + Duration::from_secs(2));
            limiter.check(IpAddr::V4(i.into()), start + Duration::from_secs(4));
        }
        assert!(entries(&limiter) <= 8 * SHARDS);
    }

    #[test]
    fn forwarded_proto() {
        for (value, expected) in [
            ("https", true),
            ("HTTPS", true),
            ("http", false),
            ("https, http", false),
            ("http, https", true),
        ] {
            let mut headers = HeaderMap::new();
            headers.insert("x-forwarded-proto", HeaderValue::from_static(value));
            assert_eq!(forwarded_https(&headers), expected, "{value}");
        }
        assert!(!forwarded_https(&HeaderMap::new()));
    }

    #[test]
    fn limiter_resolves_client_ip() {
        let mut headers = HeaderMap::new();
        headers.insert(
            "x-forwarded-for",
            HeaderValue::from_static("6.6.6.6, 203.0.113.9"),
        );
        let direct = RateLimiter::new(1, Duration::from_secs(1), false);
        let proxied = RateLimiter::new(1, Duration::from_secs(1), true);
        assert_eq!(
            direct.client_ip(ip("::ffff:10.1.2.3"), &headers),
            ip("10.1.2.3")
        );
        assert_eq!(
            proxied.client_ip(ip("10.1.2.3"), &headers),
            ip("203.0.113.9")
        );
        for (value, expected) in [
            ("garbage", "10.1.2.3"),
            ("[2001:db8::1]:443", "2001:db8::1"),
            ("::ffff:9.9.9.9", "9.9.9.9"),
        ] {
            headers.insert("x-forwarded-for", HeaderValue::from_static(value));
            assert_eq!(
                proxied.client_ip(ip("10.1.2.3"), &headers),
                ip(expected),
                "{value}"
            );
        }
    }
}
