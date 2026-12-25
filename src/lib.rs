//! Guitar Framework native core: the N-API surface. All request handling lives in the
//! other modules, which are free of unsafe code and of N-API types.

#![deny(unsafe_code)]

mod context;
mod middleware;
mod router;
mod server;
mod static_files;

use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use bytes::Bytes;
use napi::bindgen_prelude::{Buffer, BufferSlice, Either, Function, PromiseRaw};
use napi::threadsafe_function::{ThreadsafeFunctionCallMode, UnknownReturnValue};
use napi::{Env, Error, Result, Status};
use napi_derive::napi;
use tokio::sync::watch;

use context::Pending;
use middleware::{Cors, CorsConfig, RateLimiter};
use server::{AppConfig, Matched, Shared};
use static_files::StaticMount;

const DEFAULT_BODY_LIMIT: f64 = 1024.0 * 1024.0;
const DEFAULT_HANDLER_TIMEOUT_MS: f64 = 30_000.0;

#[napi(object, object_from_js = false)]
pub struct NativeRequest {
    /// Token for `respond()`.
    pub id: i64,
    pub handler_id: u32,
    pub method: String,
    /// Raw path without the query string.
    pub path: String,
    pub params_json: Option<String>,
    pub query_json: Option<String>,
    pub headers_json: String,
    pub body: Option<Buffer>,
}

impl From<Matched> for NativeRequest {
    fn from(request: Matched) -> Self {
        Self {
            // Ids stay below 2^53, so the cast is lossless.
            id: request.id as i64,
            handler_id: request.handler_id,
            method: request.method,
            path: request.path,
            params_json: request.params_json,
            query_json: request.query_json,
            headers_json: request.headers_json,
            body: (!request.body.is_empty()).then(|| Buffer::from(Vec::from(request.body))),
        }
    }
}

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
    pub trust_proxy: Option<bool>,
}

#[napi(object, object_to_js = false)]
pub struct ServerOptions {
    /// Largest accepted request body in bytes. Default 1 MiB.
    pub body_limit: Option<f64>,
    /// Time a handler has to respond before the client gets a 504. Default 30000; 0 disables it.
    pub handler_timeout_ms: Option<f64>,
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

enum State {
    /// Still configurable. The config is shared only while a `listen` attempt runs.
    Idle(Arc<AppConfig>),
    Running {
        shutdown: watch::Sender<Option<Duration>>,
        /// Closed once the server has fully stopped.
        done: watch::Receiver<()>,
    },
    Closed {
        done: watch::Receiver<()>,
    },
}

type SharedState = Arc<Mutex<State>>;

fn lock(state: &Mutex<State>) -> MutexGuard<'_, State> {
    state.lock().unwrap_or_else(PoisonError::into_inner)
}

#[napi]
pub struct NativeServer {
    state: SharedState,
    pending: Arc<Pending>,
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
}

#[napi]
impl NativeServer {
    #[napi(constructor)]
    pub fn new(options: Option<ServerOptions>) -> Result<Self> {
        let (body_limit, timeout_ms) =
            options.map_or((None, None), |o| (o.body_limit, o.handler_timeout_ms));
        // Bounded by what one Buffer can hold on every supported engine.
        let body_limit = integer(
            "bodyLimit",
            body_limit.unwrap_or(DEFAULT_BODY_LIMIT),
            0.0,
            f64::from(u32::MAX),
        )?;
        let timeout_ms = integer(
            "handlerTimeoutMs",
            timeout_ms.unwrap_or(DEFAULT_HANDLER_TIMEOUT_MS),
            0.0,
            MAX_SAFE_INTEGER,
        )?;
        Ok(Self {
            state: Arc::new(Mutex::new(State::Idle(Arc::new(AppConfig {
                router: Default::default(),
                cors: None,
                rate_limiter: None,
                mounts: Vec::new(),
                body_limit: usize::try_from(body_limit).unwrap_or(usize::MAX),
                handler_timeout: (timeout_ms > 0).then(|| Duration::from_millis(timeout_ms)),
            })))),
            pending: Arc::new(Pending::new()),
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
        // Capped at a year so window arithmetic on Instant cannot overflow.
        let window_ms = integer("windowMs", options.window_ms, 1.0, 31_536_000_000.0)?;
        let limiter = RateLimiter::new(
            max,
            Duration::from_millis(window_ms),
            options.trust_proxy.unwrap_or(false),
        );
        self.configure(|config| {
            config.rate_limiter = Some(limiter);
            Ok(())
        })
    }

    /// Resolves with the bound port.
    #[napi(
        ts_args_type = "port: number, host: string, dispatch: (req: NativeRequest) => void",
        ts_return_type = "Promise<number>"
    )]
    pub fn listen<'env>(
        &self,
        env: &'env Env,
        port: f64,
        host: String,
        dispatch: Function<'_, NativeRequest, UnknownReturnValue>,
    ) -> Result<PromiseRaw<'env, u32>> {
        let port = integer("port", port, 0.0, 65_535.0)? as u16;
        let mut state = lock(&self.state);
        let config = match &*state {
            State::Idle(config) => Arc::clone(config),
            State::Running { .. } => return Err(failure("server is already listening")),
            State::Closed { .. } => return Err(failure("server is closed")),
        };
        let tsfn = dispatch.build_threadsafe_function().build()?;
        let shared = Arc::new(Shared {
            config: Arc::clone(&config),
            pending: Arc::clone(&self.pending),
            dispatch: Box::new(move |request| {
                tsfn.call(request.into(), ThreadsafeFunctionCallMode::NonBlocking) == Status::Ok
            }),
            closing: AtomicBool::new(false),
        });

        let (shutdown, shutdown_rx) = watch::channel(None);
        let (done_tx, done) = watch::channel(());
        *state = State::Running { shutdown, done };
        drop(state);

        let state = Arc::clone(&self.state);
        env.spawn_future(async move {
            match server::bind(&host, port).await {
                Ok((listener, port)) => {
                    tokio::spawn(async move {
                        server::run(listener, shared, shutdown_rx).await;
                        drop(done_tx);
                    });
                    Ok(u32::from(port))
                }
                Err(error) => {
                    // Releases the threadsafe function, so a failed listen cannot keep the process alive.
                    drop(shared);
                    let mut state = lock(&state);
                    if matches!(*state, State::Running { .. }) {
                        *state = State::Idle(config);
                    }
                    Err(failure(bind_error(&host, port, &error)))
                }
            }
        })
    }

    /// Answers a dispatched request. Returns false when the client is gone or the handler
    /// timed out; throws on an invalid status or header, leaving the request pending.
    #[napi]
    pub fn respond(
        &self,
        id: i64,
        status: f64,
        headers: Vec<String>,
        body: Option<Either<String, BufferSlice<'_>>>,
    ) -> Result<bool> {
        let body = match body {
            None => Bytes::new(),
            Some(Either::A(text)) => Bytes::from(text),
            Some(Either::B(buffer)) => Bytes::copy_from_slice(&buffer),
        };
        let response = context::build_response(status, &headers, body).map_err(invalid_arg)?;
        Ok(self.pending.complete(id, response))
    }

    /// Stops accepting, waits up to `graceMs` for in-flight requests, then drops the rest.
    #[napi(ts_return_type = "Promise<void>")]
    pub fn close<'env>(&self, env: &'env Env, grace_ms: f64) -> Result<PromiseRaw<'env, ()>> {
        let grace = Duration::from_millis(integer("graceMs", grace_ms, 0.0, MAX_SAFE_INTEGER)?);
        let mut state = lock(&self.state);
        let done = match &*state {
            State::Idle(_) => None,
            State::Closed { done } => Some(done.clone()),
            State::Running { shutdown, done } => {
                shutdown.send_replace(Some(grace));
                let done = done.clone();
                *state = State::Closed { done: done.clone() };
                Some(done)
            }
        };
        drop(state);
        env.spawn_future(async move {
            if let Some(mut done) = done {
                // Nothing is ever sent: the error on sender drop is the signal.
                while done.changed().await.is_ok() {}
            }
            Ok(())
        })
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
