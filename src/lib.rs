//! Guitar Framework native core: the N-API surface. All request handling lives in the
//! other modules, which are free of unsafe code and of N-API types.

#![deny(unsafe_code)]

mod compression;
mod context;
mod exchange;
mod middleware;
mod router;
mod security;
mod server;
mod static_files;
mod stream;
mod tls;
mod websocket;

use std::cell::RefCell;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::thread::JoinHandle;
use std::time::Duration;

use bytes::Bytes;
use napi::bindgen_prelude::{BufferSlice, Either, Function, Object};
use napi::threadsafe_function::{
    ThreadsafeFunction, ThreadsafeFunctionCallMode, UnknownReturnValue,
};
use napi::{CleanupEnvHook, Env, Error, JsDeferred, JsString, Result, Status};
use napi_derive::napi;
use tokio::sync::watch;

use compression::{Compression, CompressionConfig};
use exchange::{Desk, Hub, Write, RECORD_WORDS};
use middleware::{Cors, CorsConfig, RateLimiter};
use router::Router;
use security::{SecurityHeaders, SecurityHeadersConfig, Setting};
use server::{AppConfig, Shared, Shutdown, SocketRoute};
use static_files::StaticMount;
use websocket::{CloseRequest, SocketData, WebSocketConfig, WebSocketRoute};

const DEFAULT_BODY_LIMIT: f64 = 1024.0 * 1024.0;
const DEFAULT_HANDLER_TIMEOUT_MS: f64 = 30_000.0;
const DEFAULT_KEEP_ALIVE_TIMEOUT_MS: f64 = 30_000.0;
/// A year, which keeps arithmetic on instants far from overflowing.
const MAX_TIMEOUT_MS: f64 = 31_536_000_000.0;
const MAX_IO_THREADS: f64 = 64.0;
/// Bodies up to this size are copied into a Buffer, which is cheaper than tracking foreign memory.
const COPIED_BODY: usize = 16 * 1024;

#[napi(object, object_to_js = false)]
pub struct CorsOptions {
    pub origin: Option<Vec<String>>,
    pub methods: Option<Vec<String>>,
    pub allowed_headers: Option<Vec<String>>,
    pub exposed_headers: Option<Vec<String>>,
    pub credentials: Option<bool>,
    pub max_age: Option<f64>,
}

#[napi(object, object_to_js = false)]
pub struct RateLimitOptions {
    pub max: f64,
    pub window_ms: f64,
    /// Defaults to the server's own setting.
    pub trust_proxy: Option<bool>,
}

#[napi(object, object_to_js = false)]
#[derive(Default)]
pub struct CompressionOptions {
    pub threshold: Option<f64>,
    pub gzip: Option<bool>,
    pub brotli: Option<bool>,
}

/// `false` leaves a header out.
#[napi(object, object_to_js = false)]
#[derive(Default)]
pub struct SecurityHeadersOptions {
    pub content_security_policy: Option<Either<String, bool>>,
    pub hsts: Option<Either<String, bool>>,
    pub frame_options: Option<Either<String, bool>>,
    pub referrer_policy: Option<Either<String, bool>>,
    pub permissions_policy: Option<Either<String, bool>>,
    pub cross_origin_opener_policy: Option<Either<String, bool>>,
    pub cross_origin_resource_policy: Option<Either<String, bool>>,
    pub no_sniff: Option<bool>,
}

#[napi(object, object_to_js = false)]
pub struct WebSocketOptions {
    pub max_payload: Option<f64>,
    /// 0 disables both pings and the timeout.
    pub idle_timeout_ms: Option<f64>,
    pub origins: Option<Vec<String>>,
}

#[napi(object, object_to_js = false)]
#[derive(Default)]
pub struct ServerOptions {
    /// Largest accepted request body in bytes. Default 1 MiB.
    pub body_limit: Option<f64>,
    /// Time a handler has to respond before the client gets a 504. Default 30000; 0 disables it.
    pub handler_timeout_ms: Option<f64>,
    pub io_threads: Option<f64>,
    pub max_connections: Option<f64>,
    pub keep_alive_timeout_ms: Option<f64>,
    pub trust_proxy: Option<bool>,
    pub ignore_trailing_slash: Option<bool>,
    /// PEM certificate chain, leaf first. Needs `tls_key`.
    pub tls_cert: Option<String>,
    pub tls_key: Option<String>,
}

fn invalid_arg(message: impl Into<String>) -> Error {
    Error::new(Status::InvalidArg, message.into())
}

fn failure(message: impl Into<String>) -> Error {
    Error::new(Status::GenericFailure, message.into())
}

/// Numbers arrive as f64 because N-API's integer conversions silently wrap and turn NaN into 0.
fn integer(name: &str, value: f64, min: f64, max: f64) -> Result<u64> {
    if value.fract() == 0.0 && (min..=max).contains(&value) {
        Ok(value as u64)
    } else {
        Err(invalid_arg(format!(
            "{name} must be an integer between {min} and {max}, got {value}"
        )))
    }
}

const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

type PortResolver = Box<dyn FnOnce(Env) -> Result<u32>>;
type StopResolver = fn(Env) -> Result<()>;

/// Completion of a running server, observed by at most one `close` promise.
#[derive(Default)]
struct Stopped {
    done: bool,
    waiter: Option<JsDeferred<(), StopResolver>>,
}

struct Running {
    shutdown: watch::Sender<Option<Shutdown>>,
    stopped: Mutex<Stopped>,
    thread: Mutex<Option<JoinHandle<()>>>,
}

impl Running {
    /// The JavaScript environment is being torn down: nothing of it may be used after this returns.
    fn abort(&self) {
        self.shutdown.send_replace(Some(Shutdown::Abort));
        if let Some(thread) = lock(&self.thread).take() {
            let _ = thread.join();
        }
    }
}

enum State {
    /// Still configurable. The config is shared only while a `listen` attempt runs.
    Idle(Arc<AppConfig>),
    Running(Arc<Running>),
    Closed,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

#[napi]
pub struct NativeServer {
    state: Arc<Mutex<State>>,
    trust_proxy: bool,
    /// Queues as seen from the JavaScript thread, present after `listen`.
    desk: RefCell<Option<Desk>>,
    teardown: RefCell<Option<CleanupEnvHook<Arc<Running>>>>,
}

impl NativeServer {
    fn configure<T>(&self, change: impl FnOnce(&mut AppConfig) -> Result<T>) -> Result<T> {
        match &mut *lock(&self.state) {
            State::Idle(config) => match Arc::get_mut(config) {
                Some(config) => change(config),
                None => Err(failure("server is still releasing a failed listen()")),
            },
            _ => Err(failure("server cannot be configured after listen()")),
        }
    }

    fn with_desk<T: Default>(&self, act: impl FnOnce(&mut Desk) -> T) -> T {
        self.desk.borrow_mut().as_mut().map(act).unwrap_or_default()
    }

    fn remove_teardown_hook(&self, env: &Env) -> Result<()> {
        match self.teardown.borrow_mut().take() {
            Some(hook) => env.remove_env_cleanup_hook(hook),
            None => Ok(()),
        }
    }
}

/// Request ids stay below 2^53, so anything else cannot name a request.
fn request_id(id: f64) -> u64 {
    // Saturates: negative values and NaN become 0, which is never used.
    id as u64
}

fn setting(option: Option<Either<String, bool>>) -> Setting {
    match option {
        None | Some(Either::B(true)) => Setting::Default,
        Some(Either::B(false)) => Setting::Off,
        Some(Either::A(value)) => Setting::Value(value),
    }
}

fn body_bytes(body: Option<Either<String, BufferSlice<'_>>>) -> Bytes {
    match body {
        None => Bytes::new(),
        Some(Either::A(text)) => Bytes::from(text),
        Some(Either::B(buffer)) => Bytes::copy_from_slice(&buffer),
    }
}

fn millis(value: u64) -> Option<Duration> {
    (value > 0).then(|| Duration::from_millis(value))
}

#[napi]
impl NativeServer {
    #[napi(constructor)]
    pub fn new(options: Option<ServerOptions>) -> Result<Self> {
        let options = options.unwrap_or_default();
        let number = |name, value: Option<f64>, default, min, max| {
            integer(name, value.unwrap_or(default), min, max)
        };
        // Bounded by what one Buffer can hold on every supported engine.
        let max_body = f64::from(u32::MAX);
        let body_limit = number(
            "bodyLimit",
            options.body_limit,
            DEFAULT_BODY_LIMIT,
            0.0,
            max_body,
        )?;
        let handler_timeout = number(
            "handlerTimeoutMs",
            options.handler_timeout_ms,
            DEFAULT_HANDLER_TIMEOUT_MS,
            0.0,
            MAX_SAFE_INTEGER,
        )?;
        let keep_alive_timeout = number(
            "keepAliveTimeoutMs",
            options.keep_alive_timeout_ms,
            DEFAULT_KEEP_ALIVE_TIMEOUT_MS,
            0.0,
            MAX_SAFE_INTEGER,
        )?;
        let max_connections = number(
            "maxConnections",
            options.max_connections,
            0.0,
            0.0,
            f64::from(u32::MAX),
        )?;
        let io_threads = number("ioThreads", options.io_threads, 1.0, 1.0, MAX_IO_THREADS)?;
        let trust_proxy = options.trust_proxy.unwrap_or(false);
        let router = || Router::new(options.ignore_trailing_slash.unwrap_or(false));
        let tls = match (&options.tls_cert, &options.tls_key) {
            (None, None) => None,
            (Some(cert), Some(key)) => {
                Some(tls::server_config(cert.as_bytes(), key.as_bytes()).map_err(invalid_arg)?)
            }
            _ => return Err(invalid_arg("tls needs both cert and key")),
        };
        Ok(Self {
            state: Arc::new(Mutex::new(State::Idle(Arc::new(AppConfig {
                router: router(),
                fallback: None,
                cors: None,
                rate_limiter: None,
                mounts: Vec::new(),
                compression: None,
                security: None,
                socket_router: router(),
                socket_routes: Vec::new(),
                tls,
                patience: Default::default(),
                body_limit: usize::try_from(body_limit).unwrap_or(usize::MAX),
                handler_timeout: millis(handler_timeout),
                keep_alive_timeout: millis(keep_alive_timeout),
                max_connections: max_connections as usize,
                io_threads: io_threads as usize,
                trust_proxy,
            })))),
            trust_proxy,
            desk: RefCell::new(None),
            teardown: RefCell::new(None),
        })
    }

    #[napi]
    pub fn add_route(&self, method: String, path: String, handler_id: u32) -> Result<()> {
        self.configure(|config| {
            config
                .router
                .add(&method, &path, handler_id)
                .map_err(invalid_arg)
        })
    }

    #[napi]
    pub fn set_fallback(&self, handler_id: u32) -> Result<()> {
        self.configure(|config| {
            config.fallback = Some(handler_id);
            Ok(())
        })
    }

    #[napi]
    pub fn use_cors(&self, options: Option<CorsOptions>) -> Result<()> {
        let config = match options {
            None => CorsConfig::default(),
            Some(options) => CorsConfig {
                origin: options.origin,
                methods: options.methods,
                allowed_headers: options.allowed_headers,
                exposed_headers: options.exposed_headers,
                credentials: options.credentials.unwrap_or(false),
                max_age: options
                    .max_age
                    .map(|v| integer("maxAge", v, 0.0, f64::from(u32::MAX)))
                    .transpose()?,
            },
        };
        let cors = Cors::new(config).map_err(invalid_arg)?;
        self.configure(|config| {
            config.cors = Some(cors);
            Ok(())
        })
    }

    #[napi]
    pub fn serve_static(&self, prefix: String, dir: String) -> Result<()> {
        let mount = StaticMount::new(&prefix, &dir).map_err(invalid_arg)?;
        self.configure(|config| {
            config.mounts.push(mount);
            Ok(())
        })
    }

    #[napi]
    pub fn rate_limit(&self, options: RateLimitOptions) -> Result<()> {
        let max = integer("max", options.max, 1.0, MAX_SAFE_INTEGER)?;
        let window_ms = integer("windowMs", options.window_ms, 1.0, MAX_TIMEOUT_MS)?;
        let limiter = RateLimiter::new(
            max,
            Duration::from_millis(window_ms),
            options.trust_proxy.unwrap_or(self.trust_proxy),
        );
        self.configure(|config| {
            config.rate_limiter = Some(limiter);
            Ok(())
        })
    }

    #[napi]
    pub fn use_compression(&self, options: Option<CompressionOptions>) -> Result<()> {
        let options = options.unwrap_or_default();
        let defaults = CompressionConfig::default();
        let threshold = options
            .threshold
            .map(|v| integer("threshold", v, 0.0, f64::from(u32::MAX)))
            .transpose()?;
        let compression = Compression::new(CompressionConfig {
            threshold: threshold.map_or(defaults.threshold, |v| v as usize),
            gzip: options.gzip.unwrap_or(defaults.gzip),
            brotli: options.brotli.unwrap_or(defaults.brotli),
        });
        self.configure(|config| {
            config.compression = Some(compression);
            Ok(())
        })
    }

    #[napi]
    pub fn use_security_headers(&self, options: Option<SecurityHeadersOptions>) -> Result<()> {
        let options = options.unwrap_or_default();
        let security = SecurityHeaders::new(SecurityHeadersConfig {
            content_security_policy: setting(options.content_security_policy),
            hsts: setting(options.hsts),
            frame_options: setting(options.frame_options),
            referrer_policy: setting(options.referrer_policy),
            permissions_policy: setting(options.permissions_policy),
            cross_origin_opener_policy: setting(options.cross_origin_opener_policy),
            cross_origin_resource_policy: setting(options.cross_origin_resource_policy),
            no_sniff: options.no_sniff.unwrap_or(true),
        })
        .map_err(invalid_arg)?;
        self.configure(|config| {
            config.security = Some(security);
            Ok(())
        })
    }

    #[napi]
    pub fn add_web_socket(
        &self,
        path: String,
        handler_id: u32,
        options: WebSocketOptions,
    ) -> Result<()> {
        let mut settings = WebSocketConfig {
            origins: options.origins,
            ..Default::default()
        };
        if let Some(max) = options.max_payload {
            settings.max_payload = integer("maxPayload", max, 1.0, f64::from(u32::MAX))? as usize;
        }
        if let Some(limit) = options.idle_timeout_ms {
            settings.idle_timeout = millis(integer("idleTimeoutMs", limit, 0.0, MAX_TIMEOUT_MS)?);
        }
        let route = WebSocketRoute::new(settings).map_err(invalid_arg)?;
        self.configure(|config| {
            let position = config.socket_routes.len() as u32;
            config
                .socket_router
                .add("GET", &path, position)
                .map_err(|error| invalid_arg(format!("WebSocket: {error}")))?;
            config.socket_routes.push(SocketRoute { handler_id, route });
            Ok(())
        })
    }

    /// Resolves with the bound port. `drain` is called whenever there are batches to `take`.
    #[napi(
        ts_args_type = "port: number, host: string, drain: () => void",
        ts_return_type = "Promise<number>"
    )]
    pub fn listen<'env>(
        &self,
        env: &'env Env,
        port: f64,
        host: String,
        drain: Function<'_, (), UnknownReturnValue>,
    ) -> Result<Object<'env>> {
        let port = integer("port", port, 0.0, 65_535.0)? as u16;
        let mut state = lock(&self.state);
        let config = match &*state {
            State::Idle(config) => Arc::clone(config),
            State::Running(_) => return Err(failure("server is already listening")),
            State::Closed => return Err(failure("server is closed")),
        };
        let callback: ThreadsafeFunction<(), UnknownReturnValue, (), Status, false> =
            drain.build_threadsafe_function().build()?;
        let hub = Arc::new(Hub::new(
            config.io_threads,
            config.body_limit,
            Box::new(move || {
                callback.call((), ThreadsafeFunctionCallMode::NonBlocking) == Status::Ok
            }),
        ));
        let shared = Arc::new(Shared::new(Arc::clone(&config), Arc::clone(&hub)));
        let (deferred, promise) = env.create_deferred::<u32, PortResolver>()?;

        let (shutdown, shutdown_rx) = watch::channel(None);
        let running = Arc::new(Running {
            shutdown,
            stopped: Mutex::default(),
            thread: Mutex::default(),
        });
        let shared_state = Arc::clone(&self.state);
        let bound_hub = Arc::clone(&hub);
        let address = host.clone();
        let on_bound = move |result: std::io::Result<u16>, shared: Arc<Shared>| match result {
            Ok(port) => deferred.resolve(Box::new(move |_| Ok(u32::from(port)))),
            Err(error) => {
                // Releases the callback, so a failed listen cannot keep the process alive.
                bound_hub.release();
                drop(shared);
                let mut state = lock(&shared_state);
                if matches!(*state, State::Running(_)) {
                    *state = State::Idle(config);
                }
                drop(state);
                deferred.reject(failure(bind_error(&address, port, &error)));
            }
        };
        let finished = Arc::clone(&running);
        let on_stopped = move || {
            let mut stopped = lock(&finished.stopped);
            stopped.done = true;
            if let Some(waiter) = stopped.waiter.take() {
                waiter.resolve(|_| Ok(()));
            }
        };
        let thread = server::start(shared, host, port, shutdown_rx, on_bound, on_stopped)
            .map_err(|error| failure(format!("cannot start the server threads: {error}")))?;
        *lock(&running.thread) = Some(thread);
        *state = State::Running(Arc::clone(&running));
        drop(state);

        *self.desk.borrow_mut() = Some(Desk::new(hub));
        self.remove_teardown_hook(env)?;
        let hook = env.add_env_cleanup_hook(running, |running| running.abort())?;
        *self.teardown.borrow_mut() = Some(hook);
        Ok(promise)
    }

    /// Writes the next batch's numbers to `meta`, the record count first, and returns its text.
    /// Without a batch it returns null, and `drain` will be called again for the next one.
    #[napi(ts_args_type = "meta: Buffer", ts_return_type = "string | null")]
    pub fn take<'env>(
        &self,
        env: &'env Env,
        mut meta: BufferSlice<'_>,
    ) -> Result<Option<JsString<'env>>> {
        let Some(batch) = self.desk.borrow_mut().as_mut().and_then(Desk::take) else {
            return Ok(None);
        };
        let count = (batch.meta.len() / RECORD_WORDS) as u32;
        let words = std::iter::once(count).chain(batch.meta);
        for (slot, word) in meta.chunks_exact_mut(4).zip(words) {
            slot.copy_from_slice(&word.to_ne_bytes());
        }
        // Only paths and socket messages can contain other characters.
        let text = if batch.text.is_ascii() {
            env.create_string_latin1(batch.text)
        } else {
            env.create_string(batch.text)
        };
        if text.is_err() {
            let records = meta[4..]
                .chunks_exact(4)
                .take(count as usize * RECORD_WORDS);
            let words: Vec<u32> = records
                .filter_map(|word| Some(u32::from_ne_bytes(word.try_into().ok()?)))
                .collect();
            self.with_desk(|desk| desk.abandon(&words));
        }
        text.map(Some)
    }

    /// The body of the next record that has one. Call it once for each of them, in order.
    #[napi(ts_return_type = "Buffer")]
    pub fn take_body<'env>(&self, env: &'env Env) -> Result<BufferSlice<'env>> {
        let body = self.with_desk(Desk::take_body).unwrap_or_default();
        if body.len() <= COPIED_BODY {
            BufferSlice::copy_from(env, body)
        } else {
            BufferSlice::from_data(env, Vec::from(body))
        }
    }

    /// Like `take_body`, for the long text messages of sockets.
    #[napi(ts_return_type = "string")]
    pub fn take_text<'env>(&self, env: &'env Env) -> Result<JsString<'env>> {
        let body = self.with_desk(Desk::take_body).unwrap_or_default();
        let text = std::str::from_utf8(&body).map_err(|error| failure(error.to_string()))?;
        if text.is_ascii() {
            env.create_string_latin1(text)
        } else {
            env.create_string(text)
        }
    }

    /// Call instead of `take` to go on with the drain later.
    #[napi]
    pub fn pause_drain(&self) {
        self.with_desk(Desk::pause);
    }

    /// Call after `take` returned null and all handlers that could answer at once have done so.
    #[napi]
    pub fn end_drain(&self) {
        self.with_desk(Desk::end_drain);
    }

    /// Answers a request. `headers` holds `count` strings, alternating names and values, joined
    /// by NUL. Returns false when the client is gone or the handler timed out; throws on an
    /// invalid status or header, leaving the request pending.
    #[napi]
    pub fn respond(
        &self,
        id: f64,
        status: f64,
        count: u32,
        headers: String,
        body: Option<Either<String, BufferSlice<'_>>>,
    ) -> Result<bool> {
        let head = context::response_head(status, count as usize, &headers).map_err(invalid_arg)?;
        let response = head.map(|()| body_bytes(body));
        Ok(self.with_desk(|desk| desk.answer(request_id(id), response)))
    }

    /// Like `respond`, with a body that is written piece by piece.
    #[napi]
    pub fn start_stream(&self, id: f64, status: f64, count: u32, headers: String) -> Result<bool> {
        let head = context::response_head(status, count as usize, &headers).map_err(invalid_arg)?;
        let length = context::declared_length(&headers);
        Ok(self.with_desk(|desk| desk.start_stream(request_id(id), head, length)))
    }

    /// 0: the client is gone, 1: accepted, 2: accepted, but wait for the drained event.
    #[napi]
    pub fn write_stream(&self, id: f64, chunk: Either<String, BufferSlice<'_>>) -> u32 {
        let chunk = body_bytes(Some(chunk));
        self.with_desk(|desk| match desk.write_stream(request_id(id), chunk) {
            Write::Closed => 0,
            Write::Accepted => 1,
            Write::Full => 2,
        })
    }

    #[napi]
    pub fn end_stream(&self, id: f64, abort: bool) {
        self.with_desk(|desk| desk.end_stream(request_id(id), abort));
    }

    /// False when the socket is closed, or was closed now because its peer reads too slowly.
    #[napi]
    pub fn socket_send(&self, id: f64, data: Either<String, BufferSlice<'_>>) -> bool {
        let data = match data {
            Either::A(text) => SocketData::from(text),
            Either::B(buffer) => SocketData::from(Bytes::copy_from_slice(&buffer)),
        };
        self.with_desk(|desk| desk.send_to_socket(request_id(id), data))
    }

    /// Closes a socket after its queued messages; throws on an invalid code or a long reason.
    #[napi]
    pub fn socket_close(&self, id: f64, code: f64, reason: String) -> Result<()> {
        let request = CloseRequest::new(code, reason).map_err(invalid_arg)?;
        self.with_desk(|desk| desk.close_socket(request_id(id), request));
        Ok(())
    }

    /// Stops accepting, waits up to `graceMs` for in-flight requests, then drops the rest.
    /// Call it once.
    #[napi(ts_return_type = "Promise<void>")]
    pub fn close<'env>(&self, env: &'env Env, grace_ms: f64) -> Result<Object<'env>> {
        let grace = Duration::from_millis(integer("graceMs", grace_ms, 0.0, MAX_SAFE_INTEGER)?);
        let (deferred, promise) = env.create_deferred::<(), StopResolver>()?;
        let previous = std::mem::replace(&mut *lock(&self.state), State::Closed);
        if let State::Running(running) = previous {
            let mut stopped = lock(&running.stopped);
            if !stopped.done {
                stopped.waiter = Some(deferred);
                drop(stopped);
                running
                    .shutdown
                    .send_replace(Some(Shutdown::Graceful(grace)));
                return Ok(promise);
            }
        }
        deferred.resolve(|_| Ok(()));
        Ok(promise)
    }

    /// Call after `close` has finished.
    #[napi]
    pub fn release(&self, env: &Env) -> Result<()> {
        self.remove_teardown_hook(env)
    }
}

fn bind_error(host: &str, port: u16, error: &std::io::Error) -> String {
    use std::io::ErrorKind;
    let code = match error.kind() {
        ErrorKind::AddrInUse => "EADDRINUSE: ",
        ErrorKind::PermissionDenied => "EACCES: ",
        ErrorKind::AddrNotAvailable => "EADDRNOTAVAIL: ",
        _ => "",
    };
    format!("{code}cannot listen on {host}:{port}: {error}")
}
