//! Security response headers, validated and built once at configuration time.
#![forbid(unsafe_code)]

use hyper::header::{self, HeaderName, HeaderValue};
use hyper::HeaderMap;

const DEFAULT_CSP: &str =
    "default-src 'self'; base-uri 'self'; frame-ancestors 'self'; object-src 'none'";
const DEFAULT_HSTS: &str = "max-age=31536000";

/// One configurable header: `undefined`, `false` or a string on the JavaScript side.
#[derive(Default)]
pub enum Setting {
    #[default]
    Default,
    Off,
    Value(String),
}

pub struct SecurityHeadersConfig {
    pub content_security_policy: Setting,
    /// Only ever sent over TLS.
    pub hsts: Setting,
    pub frame_options: Setting,
    pub referrer_policy: Setting,
    /// Absent by default.
    pub permissions_policy: Setting,
    pub cross_origin_opener_policy: Setting,
    pub cross_origin_resource_policy: Setting,
    pub no_sniff: bool,
}

impl Default for SecurityHeadersConfig {
    fn default() -> Self {
        Self {
            content_security_policy: Setting::Default,
            hsts: Setting::Default,
            frame_options: Setting::Default,
            referrer_policy: Setting::Default,
            permissions_policy: Setting::Default,
            cross_origin_opener_policy: Setting::Default,
            cross_origin_resource_policy: Setting::Default,
            no_sniff: true,
        }
    }
}

pub struct SecurityHeaders {
    always: Vec<(HeaderName, HeaderValue)>,
    hsts: Option<HeaderValue>,
}

/// `allowed` lists the valid keywords, because browsers silently ignore a misspelt one.
fn build(
    option: &str,
    setting: Setting,
    default: Option<&'static str>,
    allowed: &[&str],
) -> Result<Option<HeaderValue>, String> {
    let text = match setting {
        Setting::Off => return Ok(None),
        Setting::Default => return Ok(default.map(HeaderValue::from_static)),
        Setting::Value(text) => text,
    };
    let text = text.trim();
    if text.is_empty() {
        return Err(format!(
            "useSecurityHeaders: {option} is empty; use false to disable it"
        ));
    }
    if !allowed.is_empty() && !allowed.iter().any(|a| a.eq_ignore_ascii_case(text)) {
        return Err(format!(
            "useSecurityHeaders: {option} must be one of {}",
            allowed.join(", ")
        ));
    }
    HeaderValue::from_str(text)
        .map(Some)
        .map_err(|_| format!("useSecurityHeaders: {option} contains invalid characters"))
}

impl SecurityHeaders {
    pub fn new(config: SecurityHeadersConfig) -> Result<Self, String> {
        let mut always = Vec::with_capacity(7);
        if config.no_sniff {
            always.push((
                header::X_CONTENT_TYPE_OPTIONS,
                HeaderValue::from_static("nosniff"),
            ));
        }
        let mut add = |name, value: Option<HeaderValue>| always.extend(value.map(|v| (name, v)));
        add(
            header::X_FRAME_OPTIONS,
            build(
                "frameOptions",
                config.frame_options,
                Some("SAMEORIGIN"),
                &["DENY", "SAMEORIGIN"],
            )?,
        );
        add(
            header::REFERRER_POLICY,
            build(
                "referrerPolicy",
                config.referrer_policy,
                Some("no-referrer"),
                &[],
            )?,
        );
        add(
            HeaderName::from_static("cross-origin-opener-policy"),
            build(
                "crossOriginOpenerPolicy",
                config.cross_origin_opener_policy,
                Some("same-origin"),
                &[
                    "same-origin",
                    "same-origin-allow-popups",
                    "noopener-allow-popups",
                    "unsafe-none",
                ],
            )?,
        );
        add(
            HeaderName::from_static("cross-origin-resource-policy"),
            build(
                "crossOriginResourcePolicy",
                config.cross_origin_resource_policy,
                Some("same-origin"),
                &["same-origin", "same-site", "cross-origin"],
            )?,
        );
        add(
            header::CONTENT_SECURITY_POLICY,
            build(
                "contentSecurityPolicy",
                config.content_security_policy,
                Some(DEFAULT_CSP),
                &[],
            )?,
        );
        add(
            HeaderName::from_static("permissions-policy"),
            build("permissionsPolicy", config.permissions_policy, None, &[])?,
        );
        Ok(Self {
            always,
            hsts: build("hsts", config.hsts, Some(DEFAULT_HSTS), &[])?,
        })
    }

    /// Adds the headers the response does not carry yet. `secure` means the client uses TLS.
    pub fn apply(&self, secure: bool, out: &mut HeaderMap) {
        out.reserve(self.always.len() + 1);
        for (name, value) in &self.always {
            if !out.contains_key(name) {
                out.insert(name.clone(), value.clone());
            }
        }
        if let Some(hsts) = self.hsts.as_ref().filter(|_| secure) {
            if !out.contains_key(header::STRICT_TRANSPORT_SECURITY) {
                out.insert(header::STRICT_TRANSPORT_SECURITY, hsts.clone());
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn applied(config: SecurityHeadersConfig, secure: bool) -> HeaderMap {
        let mut out = HeaderMap::new();
        SecurityHeaders::new(config)
            .unwrap()
            .apply(secure, &mut out);
        out
    }

    fn value(text: &str) -> Setting {
        Setting::Value(text.to_owned())
    }

    #[test]
    fn defaults() {
        let out = applied(Default::default(), false);
        assert_eq!(out["x-content-type-options"], "nosniff");
        assert_eq!(out["x-frame-options"], "SAMEORIGIN");
        assert_eq!(out["referrer-policy"], "no-referrer");
        assert_eq!(out["cross-origin-opener-policy"], "same-origin");
        assert_eq!(out["cross-origin-resource-policy"], "same-origin");
        assert_eq!(out["content-security-policy"], DEFAULT_CSP);
        assert_eq!(out.len(), 6);
        let out = applied(Default::default(), true);
        assert_eq!(out["strict-transport-security"], DEFAULT_HSTS);
        assert_eq!(out.len(), 7);
    }

    #[test]
    fn headers_can_be_replaced_or_disabled() {
        let out = applied(
            SecurityHeadersConfig {
                content_security_policy: Setting::Off,
                hsts: Setting::Off,
                frame_options: value("DENY"),
                referrer_policy: value("same-origin"),
                permissions_policy: value("camera=()"),
                cross_origin_opener_policy: Setting::Off,
                cross_origin_resource_policy: value("cross-origin"),
                no_sniff: false,
            },
            true,
        );
        assert_eq!(out["x-frame-options"], "DENY");
        assert_eq!(out["referrer-policy"], "same-origin");
        assert_eq!(out["permissions-policy"], "camera=()");
        assert_eq!(out["cross-origin-resource-policy"], "cross-origin");
        assert_eq!(out.len(), 4);
    }

    #[test]
    fn handler_headers_win() {
        let security = SecurityHeaders::new(Default::default()).unwrap();
        let mut out = HeaderMap::new();
        out.insert("x-frame-options", HeaderValue::from_static("DENY"));
        out.insert(
            "strict-transport-security",
            HeaderValue::from_static("max-age=0"),
        );
        security.apply(true, &mut out);
        assert_eq!(out["x-frame-options"], "DENY");
        assert_eq!(out.get_all("x-frame-options").iter().count(), 1);
        assert_eq!(out["strict-transport-security"], "max-age=0");
    }

    #[test]
    fn invalid_values_are_refused() {
        for (config, expected) in [
            (
                SecurityHeadersConfig {
                    content_security_policy: value("default-src 'self'\r\nset-cookie: a=b"),
                    ..Default::default()
                },
                "contentSecurityPolicy contains invalid",
            ),
            (
                SecurityHeadersConfig {
                    hsts: value(" "),
                    ..Default::default()
                },
                "hsts is empty",
            ),
            (
                SecurityHeadersConfig {
                    frame_options: value("SAME-ORIGIN"),
                    ..Default::default()
                },
                "frameOptions must be one of",
            ),
        ] {
            let error = SecurityHeaders::new(config).err().unwrap();
            assert!(error.contains(expected), "{error}");
        }
    }
}
