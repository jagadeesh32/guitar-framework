//! Per-method radix routing with Express-style patterns.
#![forbid(unsafe_code)]

use std::borrow::Cow;

use hyper::Method;

/// Method + path routing table. Built on the JS thread, then shared read-only.
#[derive(Default)]
pub struct Router {
    methods: Vec<(Method, matchit::Router<u32>)>,
    /// `/a/` also matches the route `/a`, and the reverse. Exact matches win.
    pub ignore_trailing_slash: bool,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Lookup<'r, 'p> {
    Found {
        handler_id: u32,
        params: Vec<(&'r str, Cow<'p, str>)>,
    },
    /// The path matched, but a parameter is not valid percent-encoded UTF-8.
    BadParam,
    MethodNotAllowed {
        allow: String,
    },
    NotFound,
}

impl Router {
    pub fn new(ignore_trailing_slash: bool) -> Self {
        Self {
            methods: Vec::new(),
            ignore_trailing_slash,
        }
    }

    pub fn add(&mut self, method: &str, pattern: &str, handler_id: u32) -> Result<(), String> {
        let method = Method::from_bytes(method.to_ascii_uppercase().as_bytes())
            .map_err(|_| format!("invalid HTTP method {method:?}"))?;
        let converted = convert_pattern(pattern)?;
        let index = match self.methods.iter().position(|(m, _)| *m == method) {
            Some(index) => index,
            None => {
                self.methods.push((method.clone(), matchit::Router::new()));
                self.methods.len() - 1
            }
        };
        self.methods[index]
            .1
            .insert(converted, handler_id)
            .map_err(|e| format!("cannot add route {method} {pattern}: {e}"))
    }

    /// `other_path` is storage for the path with its trailing slash toggled.
    pub fn find<'r, 'p>(
        &'r self,
        method: &Method,
        path: &'p str,
        other_path: &'p mut String,
    ) -> Lookup<'r, 'p> {
        let exact = self.find_exact(method, path);
        if !self.ignore_trailing_slash
            || path.len() < 2
            || path.ends_with("//")
            || matches!(exact, Lookup::Found { .. } | Lookup::BadParam)
        {
            return exact;
        }
        other_path.push_str(path.strip_suffix('/').unwrap_or(path));
        if !path.ends_with('/') {
            other_path.push('/');
        }
        match self.find_exact(method, other_path) {
            Lookup::NotFound => exact,
            // Both spellings exist, but neither for this method.
            Lookup::MethodNotAllowed { allow } => match exact {
                Lookup::MethodNotAllowed { allow: more } => Lookup::MethodNotAllowed {
                    allow: merge_allow(&allow, &more),
                },
                _ => Lookup::MethodNotAllowed { allow },
            },
            found => found,
        }
    }

    fn find_exact<'r, 'p>(&'r self, method: &Method, path: &'p str) -> Lookup<'r, 'p> {
        let matched = self.find_in(method, path).or_else(|| {
            (*method == Method::HEAD)
                .then(|| self.find_in(&Method::GET, path))
                .flatten()
        });
        let Some(matched) = matched else {
            return self.not_matched(path);
        };
        let mut params = Vec::with_capacity(matched.params.len());
        for (name, raw) in matched.params.iter() {
            match percent_decode_strict(raw) {
                Some(value) => params.push((name, value)),
                None => return Lookup::BadParam,
            }
        }
        Lookup::Found {
            handler_id: *matched.value,
            params,
        }
    }

    fn find_in<'r, 'p>(
        &'r self,
        method: &Method,
        path: &'p str,
    ) -> Option<matchit::Match<'r, 'p, &'r u32>> {
        let (_, router) = self.methods.iter().find(|(m, _)| m == method)?;
        router.at(path).ok()
    }

    fn not_matched(&self, path: &str) -> Lookup<'static, 'static> {
        let mut allow: Vec<&str> = Vec::new();
        for (method, router) in &self.methods {
            if router.at(path).is_ok() {
                allow.push(method.as_str());
                if *method == Method::GET {
                    allow.push("HEAD");
                }
            }
        }
        if allow.is_empty() {
            return Lookup::NotFound;
        }
        allow.sort_unstable();
        allow.dedup();
        Lookup::MethodNotAllowed {
            allow: allow.join(", "),
        }
    }
}

fn merge_allow(a: &str, b: &str) -> String {
    let mut methods: Vec<&str> = a.split(", ").chain(b.split(", ")).collect();
    methods.sort_unstable();
    methods.dedup();
    methods.join(", ")
}

/// Converts `/users/:id` and `/files/*path` to matchit's `{id}` / `{*path}`.
///
/// Requests are matched on the raw path, so literal characters that clients
/// always percent-encode are encoded here too.
pub fn convert_pattern(pattern: &str) -> Result<String, String> {
    let fail = |reason: &str| Err(format!("invalid route pattern {pattern:?}: {reason}"));
    if !pattern.starts_with('/') {
        return fail("it must start with '/'");
    }
    if pattern.contains(['?', '#']) {
        return fail("'?' and '#' cannot appear in a path");
    }

    let mut out = String::with_capacity(pattern.len() + 8);
    let mut names: Vec<&str> = Vec::new();
    let mut rest = pattern;
    while let Some(c) = rest.chars().next() {
        let tail = &rest[c.len_utf8()..];
        match c {
            ':' | '*' => {
                let end = tail
                    .find(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
                    .unwrap_or(tail.len());
                let (name, after) = tail.split_at(end);
                if name.is_empty() {
                    return fail("':' and '*' must be followed by a parameter name");
                }
                if names.contains(&name) {
                    return fail("parameter names must be unique");
                }
                names.push(name);
                if c == '*' {
                    if !out.ends_with('/') || !after.is_empty() {
                        return fail("a wildcard must be the whole last segment");
                    }
                    out.push_str("{*");
                } else {
                    out.push('{');
                }
                out.push_str(name);
                out.push('}');
                rest = after;
                continue;
            }
            '{' => out.push_str("{{"),
            '}' => out.push_str("}}"),
            c if c.is_ascii_graphic() => out.push(c),
            c => {
                let mut buf = [0u8; 4];
                for byte in c.encode_utf8(&mut buf).bytes() {
                    out.push_str(&format!("%{byte:02X}"));
                }
            }
        }
        rest = tail;
    }
    Ok(out)
}

fn hex(byte: u8) -> Option<u8> {
    char::from(byte).to_digit(16).map(|d| d as u8)
}

/// Returns the decoded bytes and whether every `%` started a valid escape.
/// Malformed escapes are kept literally.
fn decode_bytes(input: &str, plus_as_space: bool) -> (Vec<u8>, bool) {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut valid = true;
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'%' => {
                let high = bytes.get(i + 1).copied().and_then(hex);
                let low = bytes.get(i + 2).copied().and_then(hex);
                if let (Some(high), Some(low)) = (high, low) {
                    out.push(high << 4 | low);
                    i += 3;
                    continue;
                }
                valid = false;
                out.push(b'%');
            }
            b'+' if plus_as_space => out.push(b' '),
            byte => out.push(byte),
        }
        i += 1;
    }
    (out, valid)
}

/// Path decoding: `None` for malformed escapes or invalid UTF-8.
pub fn percent_decode_strict(input: &str) -> Option<Cow<'_, str>> {
    if !input.contains('%') {
        return Some(Cow::Borrowed(input));
    }
    match decode_bytes(input, false) {
        (bytes, true) => String::from_utf8(bytes).ok().map(Cow::Owned),
        _ => None,
    }
}

/// Query decoding: never fails, `+` is a space, bad UTF-8 is replaced.
pub fn decode_query_component(input: &str) -> Cow<'_, str> {
    if !input.contains(['%', '+']) {
        return Cow::Borrowed(input);
    }
    let (bytes, _) = decode_bytes(input, true);
    Cow::Owned(
        String::from_utf8(bytes)
            .unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned()),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn found(router: &Router, method: Method, path: &str) -> (u32, Vec<(String, String)>) {
        match router.find(&method, path, &mut String::new()) {
            Lookup::Found { handler_id, params } => (
                handler_id,
                params
                    .into_iter()
                    .map(|(k, v)| (k.to_owned(), v.into_owned()))
                    .collect(),
            ),
            other => panic!("expected a match for {path}, got {other:?}"),
        }
    }

    #[test]
    fn converts_patterns() {
        for (input, expected) in [
            ("/", "/"),
            ("/users/:id", "/users/{id}"),
            ("/users/:id/posts/:post_id", "/users/{id}/posts/{post_id}"),
            ("/files/*path", "/files/{*path}"),
            ("/img/:name.png", "/img/{name}.png"),
            ("/lit/{x}", "/lit/{{x}}"),
            ("/caf\u{e9} x", "/caf%C3%A9%20x"),
        ] {
            assert_eq!(convert_pattern(input).as_deref(), Ok(expected), "{input}");
        }
    }

    #[test]
    fn rejects_bad_patterns() {
        for input in [
            "",
            "users",
            "/:",
            "/*",
            "/a/*rest/b",
            "/a*rest",
            "/:id/:id",
            "/a?b=1",
        ] {
            assert!(convert_pattern(input).is_err(), "{input}");
        }
        let mut router = Router::default();
        router.add("GET", "/users/:id", 0).unwrap();
        assert!(router.add("GET", "/users/:id", 1).is_err());
        assert!(router.add("GET", "/x/:a-:b", 1).is_err());
        assert!(router.add("BAD METHOD", "/x", 1).is_err());
    }

    #[test]
    fn matches_and_decodes_params() {
        let mut router = Router::default();
        router.add("get", "/users/:id", 1).unwrap();
        router.add("GET", "/users/me", 2).unwrap();
        router.add("GET", "/files/*path", 3).unwrap();
        router.add("GET", "/lit/{x}", 4).unwrap();

        let pair = |k: &str, v: &str| vec![(k.to_owned(), v.to_owned())];
        assert_eq!(
            found(&router, Method::GET, "/users/a%20b%2Fc"),
            (1, pair("id", "a b/c"))
        );
        assert_eq!(found(&router, Method::GET, "/users/me").0, 2);
        assert_eq!(
            found(&router, Method::GET, "/files/a/b.txt"),
            (3, pair("path", "a/b.txt"))
        );
        assert_eq!(found(&router, Method::GET, "/lit/{x}").0, 4);
        assert_eq!(
            router.find(&Method::GET, "/users/%zz", &mut String::new()),
            Lookup::BadParam
        );
        assert_eq!(
            router.find(&Method::GET, "/users/%FF", &mut String::new()),
            Lookup::BadParam
        );
    }

    #[test]
    fn head_falls_back_and_405_lists_methods() {
        let mut router = Router::default();
        router.add("GET", "/a", 1).unwrap();
        router.add("POST", "/a", 2).unwrap();
        assert_eq!(found(&router, Method::HEAD, "/a").0, 1);
        assert_eq!(
            router.find(&Method::DELETE, "/a", &mut String::new()),
            Lookup::MethodNotAllowed {
                allow: "GET, HEAD, POST".into()
            }
        );
        assert_eq!(
            router.find(&Method::GET, "/b", &mut String::new()),
            Lookup::NotFound
        );
        assert_eq!(
            router.find(&Method::GET, "*", &mut String::new()),
            Lookup::NotFound
        );
    }

    #[test]
    fn trailing_slashes_can_be_ignored() {
        let mut router = Router::default();
        router.add("GET", "/a", 1).unwrap();
        router.add("POST", "/a/", 2).unwrap();
        router.add("GET", "/users/:id", 3).unwrap();
        router.add("GET", "/both", 4).unwrap();
        router.add("GET", "/both/", 5).unwrap();
        router.add("GET", "/", 6).unwrap();
        let missing = Lookup::NotFound;
        assert_eq!(
            router.find(&Method::GET, "/users/x/", &mut String::new()),
            missing
        );
        router.ignore_trailing_slash = true;
        assert_eq!(found(&router, Method::GET, "/a/").0, 1);
        assert_eq!(found(&router, Method::POST, "/a").0, 2);
        let id = vec![("id".to_owned(), "x".to_owned())];
        assert_eq!(found(&router, Method::GET, "/users/x/"), (3, id));
        assert_eq!(found(&router, Method::GET, "/both").0, 4);
        assert_eq!(found(&router, Method::GET, "/both/").0, 5);
        assert_eq!(found(&router, Method::GET, "/").0, 6);
        for path in ["/a//", "//", "/none/"] {
            assert_eq!(
                router.find(&Method::GET, path, &mut String::new()),
                missing,
                "{path}"
            );
        }
        assert_eq!(
            router.find(&Method::PUT, "/a", &mut String::new()),
            Lookup::MethodNotAllowed {
                allow: "GET, HEAD, POST".into()
            }
        );
    }

    #[test]
    fn query_components_decode_leniently() {
        assert_eq!(decode_query_component("a+b%21"), "a b!");
        assert_eq!(decode_query_component("100%"), "100%");
        assert_eq!(decode_query_component("%FF"), "\u{fffd}");
    }
}
