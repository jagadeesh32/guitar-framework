//! Accept loop, request pipeline and graceful shutdown.
#![forbid(unsafe_code)]

use std::convert::Infallible;
use std::io;
use std::net::IpAddr;
use std::pin::pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use bytes::{Bytes, BytesMut};
use http_body_util::BodyExt;
use hyper::body::{Body, Incoming};
use hyper::header::{self, HeaderValue};
use hyper::http::request::Parts;
use hyper::service::service_fn;
use hyper::{HeaderMap, Method, Request, Response, StatusCode};
use hyper_util::rt::{TokioExecutor, TokioIo, TokioTimer};
use hyper_util::server::conn::auto;
use hyper_util::server::graceful::{GracefulShutdown, Watcher};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::watch;
use tokio::task::JoinSet;
use tokio::time::{sleep, timeout, timeout_at};

use crate::context::{
    empty_response, error_response, full_response, headers_json, params_json, query_json, Pending,
    ResponseBody,
};
use crate::middleware::{Cors, RateLimiter};
use crate::router::{Lookup, Router};
use crate::static_files::{self, Resolved, StaticMount};

/// Bounds the wait for a request head, and so also idle keep-alive connections.
const HEADER_TIMEOUT: Duration = Duration::from_secs(30);
/// Longest pause allowed between two pieces of a request body.
const BODY_IDLE_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_HEAD_BYTES: usize = 64 * 1024;
const DRAIN_BYTES: usize = 1024 * 1024;
const DRAIN_TIME: Duration = Duration::from_secs(1);
const ACCEPT_BACKOFF: Duration = Duration::from_millis(100);
/// Time for the final 503s to be written once the grace period is over.
const FORCE_FLUSH_TIME: Duration = Duration::from_millis(100);

/// Everything configured before `listen`; read-only afterwards.
pub struct AppConfig {
    pub router: Router,
    pub cors: Option<Cors>,
    pub rate_limiter: Option<RateLimiter>,
    pub mounts: Vec<StaticMount>,
    pub body_limit: usize,
    pub handler_timeout: Option<Duration>,
}

/// A matched request, ready to be handed to JavaScript.
pub struct Matched {
    pub id: u64,
    pub handler_id: u32,
    pub method: String,
    pub path: String,
    pub params_json: Option<String>,
    pub query_json: Option<String>,
    pub headers_json: String,
    pub body: Bytes,
}

/// Queues a request for the JS thread; false if it can no longer accept any.
pub type Dispatch = Box<dyn Fn(Matched) -> bool + Send + Sync>;

pub struct Shared {
    pub config: Arc<AppConfig>,
    pub pending: Arc<Pending>,
    pub dispatch: Dispatch,
    pub closing: AtomicBool,
}

struct Connection {
    peer: IpAddr,
    saw_request: AtomicBool,
}

pub async fn bind(host: &str, port: u16) -> io::Result<(TcpListener, u16)> {
    let host = host
        .strip_prefix('[')
        .and_then(|h| h.strip_suffix(']'))
        .unwrap_or(host);
    let listener = TcpListener::bind((host, port)).await?;
    let port = listener.local_addr()?.port();
    Ok((listener, port))
}

/// Serves until `shutdown` yields a grace period (or its sender is dropped), then drains.
pub async fn run(
    listener: TcpListener,
    shared: Arc<Shared>,
    mut shutdown: watch::Receiver<Option<Duration>>,
) {
    let mut builder = auto::Builder::new(TokioExecutor::new());
    builder
        .http1()
        .timer(TokioTimer::new())
        .header_read_timeout(HEADER_TIMEOUT)
        .max_buf_size(MAX_HEAD_BYTES);
    builder
        .http2()
        .timer(TokioTimer::new())
        .keep_alive_interval(HEADER_TIMEOUT)
        .max_header_list_size(MAX_HEAD_BYTES as u32);
    let builder = Arc::new(builder);

    let graceful = GracefulShutdown::new();
    let mut connections = JoinSet::new();
    let mut stop = pin!(async move {
        let requested = shutdown.wait_for(Option::is_some).await;
        requested.ok().and_then(|grace| *grace).unwrap_or_default()
    });
    let grace = loop {
        tokio::select! {
            grace = &mut stop => break grace,
            Some(_) = connections.join_next(), if !connections.is_empty() => {}
            accepted = listener.accept() => match accepted {
                Ok((stream, peer)) => {
                    let connection = Arc::new(Connection {
                        peer: peer.ip(),
                        saw_request: AtomicBool::new(false),
                    });
                    connections.spawn(serve_connection(
                        stream,
                        connection,
                        Arc::clone(&builder),
                        Arc::clone(&shared),
                        graceful.watcher(),
                    ));
                }
                Err(error) if is_connection_error(&error) => {}
                // Typically EMFILE: retrying at once would spin until a descriptor is freed.
                Err(_) => sleep(ACCEPT_BACKOFF).await,
            },
        }
    };

    shared.closing.store(true, Ordering::Release);
    drop(listener);
    let now = tokio::time::Instant::now();
    let deadline = now
        .checked_add(grace)
        .unwrap_or_else(|| now + Duration::from_secs(86_400 * 365));
    if timeout_at(deadline, graceful.shutdown()).await.is_err() {
        shared.pending.abandon_all();
        let finish = async { while connections.join_next().await.is_some() {} };
        let _ = timeout(FORCE_FLUSH_TIME, finish).await;
    }
    connections.shutdown().await;
    // HTTP/2 streams run in tasks of their own, which may have registered after the first sweep.
    shared.pending.abandon_all();
}

fn is_connection_error(error: &io::Error) -> bool {
    matches!(
        error.kind(),
        io::ErrorKind::ConnectionAborted
            | io::ErrorKind::ConnectionReset
            | io::ErrorKind::ConnectionRefused
            | io::ErrorKind::Interrupted
    )
}

async fn serve_connection(
    stream: TcpStream,
    connection: Arc<Connection>,
    builder: Arc<auto::Builder<TokioExecutor>>,
    shared: Arc<Shared>,
    watcher: Watcher,
) {
    let _ = stream.set_nodelay(true);
    let state = Arc::clone(&connection);
    let service = service_fn(move |request| {
        state.saw_request.store(true, Ordering::Relaxed);
        let shared = Arc::clone(&shared);
        let peer = state.peer;
        async move { Ok::<_, Infallible>(handle(&shared, peer, request).await) }
    });
    let serving = watcher.watch(builder.serve_connection(TokioIo::new(stream), service));
    let mut serving = pin!(serving);
    // hyper's own header timeout only starts after HTTP/1 vs HTTP/2 detection has read enough bytes.
    tokio::select! {
        _ = &mut serving => return,
        _ = sleep(HEADER_TIMEOUT) => {}
    }
    if connection.saw_request.load(Ordering::Relaxed) {
        let _ = serving.await;
    }
}

async fn handle(
    shared: &Shared,
    peer: IpAddr,
    request: Request<Incoming>,
) -> Response<ResponseBody> {
    let config = &*shared.config;
    let (parts, mut body) = request.into_parts();
    let decision = config
        .rate_limiter
        .as_ref()
        .map(|l| l.check(l.client_ip(peer, &parts.headers), Instant::now()));

    let mut response = if decision.is_some_and(|d| !d.allowed) {
        error_response(StatusCode::TOO_MANY_REQUESTS)
    } else if let Some(cors) = config
        .cors
        .as_ref()
        .filter(|_| Cors::is_preflight(&parts.method, &parts.headers))
    {
        let mut response = empty_response(StatusCode::NO_CONTENT);
        cors.apply_preflight(&parts.headers, response.headers_mut());
        response
    } else if shared.closing.load(Ordering::Acquire) {
        error_response(StatusCode::SERVICE_UNAVAILABLE)
    } else {
        route(shared, &parts, &mut body).await
    };

    if !body.is_end_stream() {
        drain(&parts.headers, body).await;
    }
    if let Some(decision) = decision {
        decision.apply(response.headers_mut());
    }
    if let Some(cors) = &config.cors {
        cors.apply(parts.headers.get(header::ORIGIN), response.headers_mut());
    }
    finalize(response, parts.method == Method::HEAD)
}

/// Closing a socket with unread input resets it, which can destroy the response in flight,
/// so a bounded amount of an ignored body is consumed first.
async fn drain(headers: &HeaderMap, mut body: Incoming) {
    // Polling would send `100 Continue` and invite the very body that was refused.
    if headers.contains_key(header::EXPECT) {
        return;
    }
    let consume = async {
        let mut seen = 0;
        while let Some(Ok(frame)) = body.frame().await {
            seen += frame.data_ref().map_or(0, Bytes::len);
            if seen > DRAIN_BYTES {
                break;
            }
        }
    };
    let _ = timeout(DRAIN_TIME, consume).await;
}

/// Drops bodies that must not be sent while keeping the Content-Length a HEAD should report.
fn finalize(mut response: Response<ResponseBody>, is_head: bool) -> Response<ResponseBody> {
    let bodiless = matches!(
        response.status(),
        StatusCode::NO_CONTENT | StatusCode::RESET_CONTENT | StatusCode::NOT_MODIFIED
    );
    if is_head && !bodiless {
        if let Some(length) = response.body().size_hint().exact() {
            response
                .headers_mut()
                .insert(header::CONTENT_LENGTH, length.into());
        }
    }
    if is_head || bodiless {
        *response.body_mut() = ResponseBody::Left(Default::default());
    }
    response
}

async fn route(shared: &Shared, parts: &Parts, body: &mut Incoming) -> Response<ResponseBody> {
    let path = parts.uri.path();
    match shared.config.router.find(&parts.method, path) {
        Lookup::Found { handler_id, params } => {
            let body = match read_body(parts, body, shared.config.body_limit).await {
                Ok(body) => body,
                Err(status) => return error_response(status),
            };
            call_handler(shared, parts, handler_id, params_json(&params), body).await
        }
        Lookup::BadParam => error_response(StatusCode::BAD_REQUEST),
        Lookup::MethodNotAllowed { allow } => match serve_static(shared, parts).await {
            Some(response) if response.status() != StatusCode::METHOD_NOT_ALLOWED => response,
            _ => method_not_allowed(&allow),
        },
        Lookup::NotFound => serve_static(shared, parts)
            .await
            .unwrap_or_else(|| error_response(StatusCode::NOT_FOUND)),
    }
}

fn method_not_allowed(allow: &str) -> Response<ResponseBody> {
    let mut response = error_response(StatusCode::METHOD_NOT_ALLOWED);
    if let Ok(allow) = HeaderValue::from_str(allow) {
        response.headers_mut().insert(header::ALLOW, allow);
    }
    response
}

async fn serve_static(shared: &Shared, parts: &Parts) -> Option<Response<ResponseBody>> {
    let path = parts.uri.path();
    if !static_files::could_match(&shared.config.mounts, path) {
        return None;
    }
    let config = Arc::clone(&shared.config);
    let owned_path = path.to_owned();
    let resolved =
        tokio::task::spawn_blocking(move || static_files::resolve(&config.mounts, &owned_path))
            .await
            .ok()??;
    let is_get = parts.method == Method::GET;
    if !is_get && parts.method != Method::HEAD {
        return Some(method_not_allowed("GET, HEAD"));
    }
    Some(match resolved {
        Resolved::AddSlash => static_files::redirect_to_directory(path, parts.uri.query()),
        Resolved::File(file) => static_files::respond(file, &parts.headers, is_get).await,
    })
}

async fn read_body(parts: &Parts, body: &mut Incoming, limit: usize) -> Result<Bytes, StatusCode> {
    if body.is_end_stream() {
        return Ok(Bytes::new());
    }
    // For Content-Length bodies hyper's lower bound is the declared length.
    if body.size_hint().lower() > limit as u64 {
        return Err(StatusCode::PAYLOAD_TOO_LARGE);
    }
    let mut first = Bytes::new();
    let mut joined = BytesMut::new();
    loop {
        let frame = match timeout(BODY_IDLE_TIMEOUT, body.frame()).await {
            Err(_) => return Err(StatusCode::REQUEST_TIMEOUT),
            Ok(None) => break,
            Ok(Some(Err(_))) => return Err(StatusCode::BAD_REQUEST),
            Ok(Some(Ok(frame))) => frame,
        };
        let Ok(data) = frame.into_data() else {
            continue;
        };
        if first.len() + joined.len() + data.len() > limit {
            return Err(StatusCode::PAYLOAD_TOO_LARGE);
        }
        if first.is_empty() && joined.is_empty() {
            first = data;
            continue;
        }
        if joined.is_empty() {
            let declared = parts
                .headers
                .get(header::CONTENT_LENGTH)
                .and_then(|v| v.to_str().ok()?.parse::<usize>().ok())
                .unwrap_or(0);
            joined.reserve(declared.min(limit).max(first.len() + data.len()));
            joined.extend_from_slice(&std::mem::take(&mut first));
        }
        joined.extend_from_slice(&data);
    }
    Ok(if joined.is_empty() {
        first
    } else {
        joined.freeze()
    })
}

async fn call_handler(
    shared: &Shared,
    parts: &Parts,
    handler_id: u32,
    params_json: Option<String>,
    body: Bytes,
) -> Response<ResponseBody> {
    let mut pending = shared.pending.register();
    let queued = (shared.dispatch)(Matched {
        id: pending.id,
        handler_id,
        method: parts.method.as_str().to_owned(),
        path: parts.uri.path().to_owned(),
        params_json,
        query_json: parts.uri.query().and_then(query_json),
        headers_json: headers_json(parts),
        body,
    });
    if !queued {
        return error_response(StatusCode::SERVICE_UNAVAILABLE);
    }
    let answer = match shared.config.handler_timeout {
        Some(limit) => match timeout(limit, pending.wait()).await {
            Ok(answer) => answer,
            Err(_) => return error_response(StatusCode::GATEWAY_TIMEOUT),
        },
        None => pending.wait().await,
    };
    match answer {
        Some(response) => full_response(response),
        None => error_response(StatusCode::SERVICE_UNAVAILABLE),
    }
}
