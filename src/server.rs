//! I/O threads, accept loop, connection timeouts, request pipeline and graceful shutdown.
#![forbid(unsafe_code)]

use std::convert::Infallible;
use std::future::{poll_fn, Future};
use std::io;
use std::net::{IpAddr, SocketAddr};
use std::pin::{pin, Pin};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, AtomicU8, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::task::{Context, Poll};
use std::thread;
use std::time::{Duration, Instant};

use bytes::{Bytes, BytesMut};
use http_body_util::BodyExt;
use hyper::body::{Body, Incoming};
use hyper::header::{self, HeaderValue};
use hyper::http::request::Parts;
use hyper::service::service_fn;
use hyper::upgrade::OnUpgrade;
use hyper::{HeaderMap, Method, Request, Response, StatusCode, Version};
use hyper_util::rt::{TokioExecutor, TokioIo, TokioTimer};
use hyper_util::server::conn::auto;
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, oneshot, watch, Notify};
use tokio::task::JoinSet;
use tokio::time::{sleep, sleep_until, timeout, timeout_at};
use tokio_rustls::rustls::ServerConfig;

use crate::compression::Compression;
use crate::context::{
    empty_response, error_response, full_response, BodyKind, Params, ResponseBody,
};
use crate::exchange::{Answer, Hub, RequestRecord};
use crate::middleware::{forwarded_https, forwarded_ip, Cors, Decision, RateLimiter};
use crate::router::{Lookup, Router};
use crate::security::SecurityHeaders;
use crate::static_files::{self, Resolved, StaticMount};
use crate::stream::StreamState;
use crate::tls;
use crate::websocket::{self, Accept, Event, SocketRegistry, WebSocketRoute};

/// Time a client has to send a complete request head.
const HEADER_TIMEOUT: Duration = Duration::from_secs(30);
/// Longest pause allowed between two pieces of a request body.
const BODY_IDLE_TIMEOUT: Duration = Duration::from_secs(30);
/// How often HTTP/2 connections look for responses that their clients do not take.
const STALL_CHECK: Duration = Duration::from_secs(5);
/// Time an expired idle connection gets to finish by itself.
const RETIRE_TIME: Duration = Duration::from_secs(1);
const MAX_HEAD_BYTES: usize = 64 * 1024;
const DRAIN_BYTES: usize = 1024 * 1024;
const DRAIN_TIME: Duration = Duration::from_secs(1);
const ACCEPT_BACKOFF: Duration = Duration::from_millis(100);
/// Time for the final 503s to be written once the grace period is over.
const FORCE_FLUSH_TIME: Duration = Duration::from_millis(100);

/// Limits on slow clients. They are not options; tests shorten them.
#[derive(Clone, Copy)]
pub struct Patience {
    /// For a client that takes none of the response data that is ready for it.
    pub write: Duration,
    /// For a single HTTP/2 response, even if others of its connection make progress.
    pub stream: Duration,
    /// For a complete request body.
    pub body: Duration,
}

impl Default for Patience {
    fn default() -> Self {
        Self {
            write: Duration::from_secs(30),
            stream: Duration::from_secs(300),
            body: Duration::from_secs(300),
        }
    }
}

/// Everything configured before `listen`; read-only afterwards.
pub struct AppConfig {
    pub router: Router,
    /// Handler of requests that would otherwise get the native 404.
    pub fallback: Option<u32>,
    pub cors: Option<Cors>,
    pub rate_limiter: Option<RateLimiter>,
    pub mounts: Vec<StaticMount>,
    pub compression: Option<Compression>,
    pub security: Option<SecurityHeaders>,
    /// Leads to positions in `socket_routes`.
    pub socket_router: Router,
    pub socket_routes: Vec<SocketRoute>,
    pub tls: Option<Arc<ServerConfig>>,
    pub body_limit: usize,
    pub handler_timeout: Option<Duration>,
    pub keep_alive_timeout: Option<Duration>,
    /// 0 means unlimited.
    pub max_connections: usize,
    pub io_threads: usize,
    pub trust_proxy: bool,
    pub patience: Patience,
}

pub struct SocketRoute {
    pub handler_id: u32,
    pub route: WebSocketRoute,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Shutdown {
    /// Lets requests in progress finish for up to this long.
    Graceful(Duration),
    /// The JavaScript environment is going away.
    Abort,
}

const RUNNING: u8 = 0;
/// Requests in progress may finish, new ones are refused.
const CLOSING: u8 = 1;
/// Whoever still waits for JavaScript gets a 503.
const ABANDONED: u8 = 2;

pub struct Shared {
    config: Arc<AppConfig>,
    hub: Arc<Hub>,
    /// One per I/O thread.
    sockets: Vec<Arc<SocketRegistry>>,
    phase: AtomicU8,
    phase_changed: Notify,
    connections: AtomicUsize,
    epoch: Instant,
}

impl Shared {
    pub fn new(config: Arc<AppConfig>, hub: Arc<Hub>) -> Self {
        let inbound = websocket::shared_inbound_budget();
        Self {
            sockets: (0..hub.workers())
                .map(|_| Arc::new(SocketRegistry::new(Arc::clone(&inbound))))
                .collect(),
            config,
            hub,
            phase: AtomicU8::new(RUNNING),
            phase_changed: Notify::new(),
            connections: AtomicUsize::new(0),
            epoch: Instant::now(),
        }
    }

    fn phase(&self) -> u8 {
        self.phase.load(Ordering::Acquire)
    }

    fn enter(&self, phase: u8) {
        self.phase.fetch_max(phase, Ordering::AcqRel);
        self.phase_changed.notify_waiters();
    }

    /// Completes in the given phase or a later one.
    async fn reached(&self, phase: u8) {
        let mut changed = pin!(self.phase_changed.notified());
        loop {
            changed.as_mut().enable();
            if self.phase() >= phase {
                return;
            }
            changed.as_mut().await;
            changed.set(self.phase_changed.notified());
        }
    }

    /// Microseconds since the server started.
    fn now(&self) -> u64 {
        self.epoch.elapsed().as_micros() as u64
    }
}

fn micros(duration: Duration) -> u64 {
    u64::try_from(duration.as_micros()).unwrap_or(u64::MAX)
}

const NEVER: u64 = u64::MAX;
/// Stands for a moment that [`drive`] has yet to fill in. Reading the clock is slow enough on some
/// systems that a request should not do it at every step.
const JUST_NOW: u64 = u64::MAX - 1;

/// Turns of the event loop between two looks at the sockets. More than Tokio's 61, because
/// requests found together also travel to JavaScript and back together.
const EVENT_INTERVAL: u32 = 256;

/// What a connection is doing, kept so that one lazily set timer can enforce every timeout.
/// Only the thread that owns the connection touches it; the atomics exist because connections are
/// spawned as `Send` tasks.
struct Connection {
    shared: Arc<Shared>,
    worker: usize,
    peer: IpAddr,
    ip: String,
    secure: bool,
    /// Requests whose response is not finished.
    active: AtomicU32,
    http2: AtomicBool,
    /// Part of a request head has arrived.
    reading: AtomicBool,
    /// Start of the current wait: for a request, or for the rest of its head.
    since: AtomicU64,
    /// When the HTTP/1 request in progress runs out of time.
    handler_due: AtomicU64,
    handler_expired: AtomicBool,
    /// Since when the client has taken none of the data that is ready for it.
    blocked_since: AtomicU64,
    /// HTTP/2 only: when to look at `streams` next.
    stall_check: AtomicU64,
    /// HTTP/2 only: when any response last made progress.
    progress: AtomicU64,
    /// HTTP/2 only: the responses being sent.
    streams: Mutex<Vec<Arc<StreamWatch>>>,
    /// Kept until the socket is closed, which for a WebSocket is long after the request.
    _slot: Slot,
}

enum Verdict {
    Fine,
    /// Idle for too long: finish politely.
    Retire,
    Drop,
}

impl Connection {
    fn new(slot: Slot, worker: usize, peer: IpAddr, secure: bool) -> Self {
        let shared = Arc::clone(&slot.0);
        let peer = peer.to_canonical();
        Self {
            since: AtomicU64::new(shared.now()),
            shared,
            worker,
            peer,
            ip: peer.to_string(),
            secure,
            active: AtomicU32::new(0),
            http2: AtomicBool::new(false),
            // A new connection owes us a request, so it gets no longer than one takes.
            reading: AtomicBool::new(true),
            handler_due: AtomicU64::new(NEVER),
            handler_expired: AtomicBool::new(false),
            blocked_since: AtomicU64::new(NEVER),
            stall_check: AtomicU64::new(NEVER),
            progress: AtomicU64::new(0),
            streams: Mutex::default(),
            _slot: slot,
        }
    }

    /// Whether the client used TLS, as far as `trustProxy` allows to tell.
    fn is_secure(&self, headers: &HeaderMap) -> bool {
        self.secure || self.shared.config.trust_proxy && forwarded_https(headers)
    }

    /// The client's address if a trusted proxy reports another one than the peer's.
    fn forwarded_ip(&self, headers: &HeaderMap) -> Option<String> {
        if !self.shared.config.trust_proxy {
            return None;
        }
        forwarded_ip(headers).map(|ip| ip.to_string())
    }

    fn is_idle(&self) -> bool {
        self.active.load(Ordering::Relaxed) == 0
    }

    fn received(&self) {
        if self.is_idle()
            && !self.reading.load(Ordering::Relaxed)
            && !self.http2.load(Ordering::Relaxed)
        {
            self.reading.store(true, Ordering::Relaxed);
            self.since.store(JUST_NOW, Ordering::Relaxed);
        }
    }

    fn wrote(&self, progress: bool) {
        let blocked = self.blocked_since.load(Ordering::Relaxed) != NEVER;
        if blocked == progress {
            let since = if progress { NEVER } else { self.shared.now() };
            self.blocked_since.store(since, Ordering::Relaxed);
        }
        if progress {
            self.sent();
        }
    }

    /// Hyper cannot give up on one stream from here, so a stalled one ends the connection. As
    /// long as other responses move on it gets more time, since the client may just have paused.
    fn has_stalled_stream(&self, now: u64) -> bool {
        if now < self.stall_check.load(Ordering::Relaxed) {
            return false;
        }
        let streams = lock(&self.streams);
        let next = if streams.is_empty() {
            NEVER
        } else {
            now.saturating_add(micros(STALL_CHECK.min(self.shared.config.patience.write)))
        };
        self.stall_check.store(next, Ordering::Relaxed);
        let patience = &self.shared.config.patience;
        let progress = self.progress.load(Ordering::Relaxed);
        streams.iter().any(|stream| {
            let since = stream.since.load(Ordering::Relaxed);
            // `NEVER` lies ahead, so a stream that waits for JavaScript has waited for no time.
            stream.has_data()
                && (now.saturating_sub(since) >= micros(patience.stream)
                    || now.saturating_sub(since.max(progress)) >= micros(patience.write))
        })
    }

    fn sent(&self) {
        // The end of a response is written after its body was dropped.
        if self.is_idle() && !self.reading.load(Ordering::Relaxed) {
            self.since.store(JUST_NOW, Ordering::Relaxed);
        }
    }

    /// Fills in the start of a wait that began since the last call.
    fn settle(&self) {
        if self.since.load(Ordering::Relaxed) == JUST_NOW && self.is_idle() {
            self.since.store(self.shared.now(), Ordering::Relaxed);
        }
    }

    /// When the next timeout is up if nothing else happens.
    fn due(&self) -> u64 {
        self.wait_due()
            .min(self.write_due())
            .min(self.stall_check.load(Ordering::Relaxed))
    }

    fn write_due(&self) -> u64 {
        let limit = micros(self.shared.config.patience.write);
        self.blocked_since
            .load(Ordering::Relaxed)
            .saturating_add(limit)
    }

    fn wait_due(&self) -> u64 {
        if !self.is_idle() {
            return self.handler_due.load(Ordering::Relaxed);
        }
        let limit = if self.reading.load(Ordering::Relaxed) {
            Some(HEADER_TIMEOUT)
        } else {
            self.shared.config.keep_alive_timeout
        };
        limit.map_or(NEVER, |limit| {
            self.since
                .load(Ordering::Relaxed)
                .saturating_add(micros(limit))
        })
    }

    fn check(&self) -> Verdict {
        self.settle();
        let now = self.shared.now();
        if now >= self.write_due() || self.has_stalled_stream(now) {
            return Verdict::Drop;
        }
        if now < self.wait_due() {
            return Verdict::Fine;
        }
        if !self.is_idle() {
            self.handler_due.store(NEVER, Ordering::Relaxed);
            self.handler_expired.store(true, Ordering::Relaxed);
            Verdict::Fine
        } else if self.reading.load(Ordering::Relaxed) {
            Verdict::Drop
        } else {
            Verdict::Retire
        }
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Follows one HTTP/2 response. Its client can stop it through flow control, which shows only in
/// hyper no longer asking for data.
struct StreamWatch {
    /// Since when it has been up to the client to go on, or `NEVER` while it is up to us.
    since: AtomicU64,
    state: Option<Arc<StreamState>>,
}

impl StreamWatch {
    fn has_data(&self) -> bool {
        self.state.as_ref().is_none_or(|state| state.has_data())
    }
}

/// Keeps a [`StreamWatch`] up to date.
pub struct StreamGuard {
    connection: Arc<Connection>,
    watch: Arc<StreamWatch>,
}

impl StreamGuard {
    fn new(connection: Arc<Connection>, state: Option<Arc<StreamState>>) -> Self {
        let now = connection.shared.now();
        let watch = Arc::new(StreamWatch {
            since: AtomicU64::new(now),
            state,
        });
        lock(&connection.streams).push(Arc::clone(&watch));
        if connection.stall_check.load(Ordering::Relaxed) == NEVER {
            let interval = STALL_CHECK.min(connection.shared.config.patience.write);
            let next = now.saturating_add(micros(interval));
            connection.stall_check.store(next, Ordering::Relaxed);
        }
        Self { connection, watch }
    }

    /// The body was asked for data. `waiting` says that there was none yet.
    pub fn polled(&self, waiting: bool) {
        let since = if waiting {
            NEVER
        } else {
            let now = self.connection.shared.now();
            self.connection.progress.store(now, Ordering::Relaxed);
            now
        };
        self.watch.since.store(since, Ordering::Relaxed);
    }
}

impl Drop for StreamGuard {
    fn drop(&mut self) {
        let mut streams = lock(&self.connection.streams);
        if let Some(at) = streams.iter().position(|w| Arc::ptr_eq(w, &self.watch)) {
            streams.swap_remove(at);
        }
    }
}

/// Marks its connection as busy until the response body has been handed to the socket.
pub struct ActiveGuard(Arc<Connection>);

impl ActiveGuard {
    fn new(connection: Arc<Connection>) -> Self {
        connection.active.fetch_add(1, Ordering::Relaxed);
        connection.reading.store(false, Ordering::Relaxed);
        Self(connection)
    }
}

impl Drop for ActiveGuard {
    fn drop(&mut self) {
        if self.0.active.fetch_sub(1, Ordering::Relaxed) == 1 {
            self.0.since.store(JUST_NOW, Ordering::Relaxed);
        }
    }
}

/// Windows accepts a write of any size at once while its send buffer has room, so a large response
/// would look sent although the client reads nothing. Smaller writes fill the buffer and then wait.
const MAX_WRITE: Option<usize> = if cfg!(windows) { Some(64 * 1024) } else { None };

/// The part of `bufs` to write on its own if together they are larger than `max`.
fn oversized<'a>(bufs: &'a [io::IoSlice<'_>], max: usize) -> Option<&'a [u8]> {
    let total = bufs
        .iter()
        .fold(0, |total: usize, buf| total.saturating_add(buf.len()));
    if total <= max {
        return None;
    }
    let first = bufs.iter().find(|buf| !buf.is_empty())?;
    Some(&first[..first.len().min(max)])
}

/// Reports traffic on a TCP stream to its [`Connection`]. It sits below TLS, whose own buffers
/// would hide that a client has stopped reading.
struct Observed {
    stream: TcpStream,
    connection: Arc<Connection>,
}

impl AsyncRead for Observed {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        let this = self.get_mut();
        let before = buf.filled().len();
        let result = Pin::new(&mut this.stream).poll_read(cx, buf);
        if buf.filled().len() > before {
            this.connection.received();
        }
        result
    }
}

impl AsyncWrite for Observed {
    fn poll_write(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        let this = self.get_mut();
        let buf = MAX_WRITE.and_then(|max| buf.get(..max)).unwrap_or(buf);
        let result = Pin::new(&mut this.stream).poll_write(cx, buf);
        this.connection.wrote(result.is_ready());
        result
    }

    fn poll_write_vectored(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        bufs: &[io::IoSlice<'_>],
    ) -> Poll<io::Result<usize>> {
        if let Some(part) = MAX_WRITE.and_then(|max| oversized(bufs, max)) {
            return self.poll_write(cx, part);
        }
        let this = self.get_mut();
        let result = Pin::new(&mut this.stream).poll_write_vectored(cx, bufs);
        this.connection.wrote(result.is_ready());
        result
    }

    fn is_write_vectored(&self) -> bool {
        self.stream.is_write_vectored()
    }

    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.get_mut().stream).poll_flush(cx)
    }

    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.get_mut().stream).poll_shutdown(cx)
    }
}

// ---------------------------------------------------------------------------
// Threads
// ---------------------------------------------------------------------------

fn runtime() -> io::Result<tokio::runtime::Runtime> {
    tokio::runtime::Builder::new_current_thread()
        .enable_io()
        .event_interval(EVENT_INTERVAL)
        .enable_time()
        .build()
}

fn spawn_thread(
    index: usize,
    run: impl FnOnce() + Send + 'static,
) -> io::Result<thread::JoinHandle<()>> {
    thread::Builder::new()
        .name(format!("guitar-io-{index}"))
        .spawn(run)
}

/// Starts the server on threads of its own. `on_bound` gets the port or the reason why there is
/// none, in which case the server is over. `on_stopped` runs last.
pub fn start(
    shared: Arc<Shared>,
    host: String,
    port: u16,
    shutdown: watch::Receiver<Option<Shutdown>>,
    on_bound: impl FnOnce(io::Result<u16>, Arc<Shared>) + Send + 'static,
    on_stopped: impl FnOnce() + Send + 'static,
) -> io::Result<thread::JoinHandle<()>> {
    // Created here so that running out of descriptors is reported to the caller.
    let main = runtime()?;
    let others = (1..shared.hub.workers())
        .map(|_| runtime())
        .collect::<io::Result<Vec<_>>>()?;
    spawn_thread(0, move || {
        match main.block_on(bind(&host, port)) {
            Ok((listener, port)) => {
                let mut threads = Vec::new();
                let mut peers = Vec::new();
                for (index, runtime) in (1..).zip(others) {
                    let (sender, streams) = mpsc::unbounded_channel();
                    let shared = Arc::clone(&shared);
                    let shutdown = shutdown.clone();
                    let run = move || {
                        runtime.block_on(serve(Source::Queue(streams), index, shared, shutdown));
                        runtime.shutdown_background();
                    };
                    // Without the thread, the others carry its share.
                    if let Ok(thread) = spawn_thread(index, run) {
                        threads.push(thread);
                        peers.push(sender);
                    }
                }
                on_bound(Ok(port), Arc::clone(&shared));
                let source = Source::Listener {
                    listener,
                    peers,
                    turn: 0,
                };
                main.block_on(serve(source, 0, Arc::clone(&shared), shutdown));
                for thread in threads {
                    let _ = thread.join();
                }
                shared.hub.release();
            }
            Err(error) => on_bound(Err(error), shared),
        }
        // Does not wait for file system calls that may still be running.
        main.shutdown_background();
        on_stopped();
    })
}

async fn bind(host: &str, port: u16) -> io::Result<(TcpListener, u16)> {
    let host = host
        .strip_prefix('[')
        .and_then(|h| h.strip_suffix(']'))
        .unwrap_or(host);
    let listener = TcpListener::bind((host, port)).await?;
    let port = listener.local_addr()?.port();
    Ok((listener, port))
}

type Handover = (std::net::TcpStream, SocketAddr);

/// Where an I/O thread gets its connections from.
enum Source {
    /// The first thread accepts and deals them out in turn.
    Listener {
        listener: TcpListener,
        peers: Vec<mpsc::UnboundedSender<Handover>>,
        turn: usize,
    },
    Queue(mpsc::UnboundedReceiver<Handover>),
}

impl Source {
    /// The next connection for this thread. Cancel safe.
    async fn next(&mut self) -> (TcpStream, SocketAddr) {
        loop {
            match self {
                Source::Listener {
                    listener,
                    peers,
                    turn,
                } => match listener.accept().await {
                    Ok((stream, peer)) => {
                        *turn = (*turn + 1) % (peers.len() + 1);
                        if *turn == 0 {
                            return (stream, peer);
                        }
                        if let Ok(stream) = stream.into_std() {
                            let _ = peers[*turn - 1].send((stream, peer));
                        }
                    }
                    Err(error) if is_connection_error(&error) => {}
                    // Typically EMFILE: retrying at once would spin until a descriptor is freed.
                    Err(_) => sleep(ACCEPT_BACKOFF).await,
                },
                Source::Queue(streams) => match streams.recv().await {
                    Some((stream, peer)) => {
                        if let Ok(stream) = TcpStream::from_std(stream) {
                            return (stream, peer);
                        }
                    }
                    None => std::future::pending().await,
                },
            }
        }
    }
}

type Http = auto::Builder<TokioExecutor>;

fn http_builder() -> Http {
    let mut builder = auto::Builder::new(TokioExecutor::new());
    // Head and idle timeouts are enforced by `drive`, for both protocols and with one timer.
    builder
        .http1()
        .header_read_timeout(None)
        .max_buf_size(MAX_HEAD_BYTES);
    builder
        .http2()
        .timer(TokioTimer::new())
        .keep_alive_interval(HEADER_TIMEOUT)
        .max_header_list_size(MAX_HEAD_BYTES as u32);
    builder
}

/// Counts a connection for `maxConnections`.
struct Slot(Arc<Shared>);

impl Slot {
    fn take(shared: &Arc<Shared>) -> Option<Self> {
        let taken = shared.connections.fetch_add(1, Ordering::Relaxed);
        let slot = Self(Arc::clone(shared));
        let limit = shared.config.max_connections;
        (limit == 0 || taken < limit).then_some(slot)
    }
}

impl Drop for Slot {
    fn drop(&mut self) {
        self.0.connections.fetch_sub(1, Ordering::Relaxed);
    }
}

/// Serves on the current thread until `shutdown` is requested (or its sender dropped).
async fn serve(
    mut source: Source,
    worker: usize,
    shared: Arc<Shared>,
    mut shutdown: watch::Receiver<Option<Shutdown>>,
) {
    let courier_hub = Arc::clone(&shared.hub);
    let courier = tokio::spawn(async move { courier_hub.run_courier(worker).await });
    let builder = Arc::new(http_builder());
    let mut connections = JoinSet::new();
    let mut first_request = shutdown.clone();
    let mut stop = pin!(async {
        let requested = first_request.wait_for(Option::is_some).await;
        requested.ok().and_then(|s| *s).unwrap_or(Shutdown::Abort)
    });
    let mut requested = loop {
        tokio::select! {
            requested = &mut stop => break requested,
            Some(_) = connections.join_next(), if !connections.is_empty() => {}
            (stream, peer) = source.next() => {
                let Some(slot) = Slot::take(&shared) else { continue };
                let _ = stream.set_nodelay(true);
                let tls = shared.config.tls.clone();
                let connection = Connection::new(slot, worker, peer.ip(), tls.is_some());
                let connection = Arc::new(connection);
                let stream = Observed {
                    stream,
                    connection: Arc::clone(&connection),
                };
                let builder = Arc::clone(&builder);
                if let Some(tls) = tls {
                    connections.spawn(async move {
                        serve_tls(tls, stream, connection, &builder).await;
                    });
                } else {
                    connections.spawn(async move {
                        serve_connection(stream, connection, &builder).await;
                    });
                }
            }
        }
    };

    drop(source);
    shared.enter(CLOSING);
    if let Shutdown::Graceful(grace) = requested {
        let now = tokio::time::Instant::now();
        let deadline = now
            .checked_add(grace)
            .unwrap_or_else(|| now + Duration::from_secs(86_400 * 365));
        let aborted = async {
            let abort = shutdown.wait_for(|s| *s == Some(Shutdown::Abort)).await;
            // Without a sender nobody can ask any more.
            if abort.is_err() {
                std::future::pending::<()>().await;
            }
        };
        let finish_requests = async {
            let finish = async { while connections.join_next().await.is_some() {} };
            if timeout_at(deadline, finish).await.is_err() {
                shared.enter(ABANDONED);
                let finish = async { while connections.join_next().await.is_some() {} };
                let _ = timeout(FORCE_FLUSH_TIME, finish).await;
            }
        };
        let close_sockets = async {
            shared.hub.catch_up(worker);
            shared.sockets[worker].shutdown(grace).await;
        };
        tokio::select! {
            _ = async { tokio::join!(finish_requests, close_sockets) } => {}
            () = aborted => requested = Shutdown::Abort,
        }
    }
    if requested == Shutdown::Abort {
        shared.enter(ABANDONED);
    }
    connections.shutdown().await;
    courier.abort();
    // JavaScript still has to hear about streams that were cut off.
    shared.hub.deliver(worker);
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

// ---------------------------------------------------------------------------
// Connections
// ---------------------------------------------------------------------------

/// The handshake happens in the connection's own task, so a slow one delays nobody else.
async fn serve_tls(
    config: Arc<ServerConfig>,
    stream: Observed,
    connection: Arc<Connection>,
    builder: &Http,
) {
    let shared = Arc::clone(&connection.shared);
    let accepted = tokio::select! {
        accepted = tls::accept(config, stream, tls::HANDSHAKE_TIMEOUT) => accepted,
        // No request can be in progress yet.
        () = shared.reached(CLOSING) => return,
    };
    if let Ok(stream) = accepted {
        serve_connection(stream, connection, builder).await;
    }
}

/// Works on any byte stream.
async fn serve_connection<S>(stream: S, connection: Arc<Connection>, builder: &Http)
where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let io = TokioIo::new(stream);
    let state = Arc::clone(&connection);
    let service = service_fn(move |request| {
        let guard = ActiveGuard::new(Arc::clone(&state));
        async move { Ok::<_, Infallible>(handle(guard, request).await) }
    });
    let serving = pin!(builder.serve_connection_with_upgrades(io, service));
    drive(serving, &connection).await;
}

/// Runs a connection to its end while enforcing its timeouts and the server's shutdown.
///
/// Timers and notifications are only polled when they are due. That is sound because the
/// connection is a task of its own, so the waker they were registered with never changes.
async fn drive<C>(mut serving: Pin<&mut C>, connection: &Connection)
where
    C: Future + Graceful,
{
    let shared = &*connection.shared;
    let at = |due: u64| {
        // Far enough for "never", and safe to add to any instant.
        let ahead = due.saturating_sub(shared.now()).min(86_400_000_000);
        tokio::time::Instant::now() + Duration::from_micros(ahead)
    };
    let mut armed = connection.due();
    let mut timer = pin!(sleep_until(at(armed)));
    let mut timer_set = false;
    let mut phase = RUNNING;
    let mut phase_changed = pin!(shared.phase_changed.notified());
    let mut registered = false;
    let mut retire_until = None;

    poll_fn(|cx| {
        if !registered {
            registered = true;
            let _ = phase_changed.as_mut().poll(cx);
        }
        while phase != shared.phase() {
            if phase == RUNNING {
                serving.as_mut().begin_shutdown();
            }
            phase = shared.phase();
            // Registering before the phase is read again leaves no gap for a missed change.
            phase_changed.set(shared.phase_changed.notified());
            let _ = phase_changed.as_mut().poll(cx);
        }

        while !timer_set || timer.is_elapsed() {
            timer_set = true;
            match connection.check() {
                Verdict::Fine => armed = connection.due(),
                Verdict::Drop => return Poll::Ready(()),
                Verdict::Retire => match retire_until {
                    Some(until) if shared.now() >= until => return Poll::Ready(()),
                    Some(until) => armed = until,
                    None => {
                        serving.as_mut().begin_shutdown();
                        armed = shared.now() + micros(RETIRE_TIME);
                        retire_until = Some(armed);
                    }
                },
            }
            timer.as_mut().reset(at(armed));
            if timer.as_mut().poll(cx).is_pending() {
                break;
            }
        }

        if serving.as_mut().poll(cx).is_ready() {
            return Poll::Ready(());
        }
        connection.settle();
        let due = connection.due().max(retire_until.unwrap_or(0));
        if due < armed {
            armed = due;
            timer.as_mut().reset(at(armed));
            if timer.as_mut().poll(cx).is_ready() {
                cx.waker().wake_by_ref();
            }
        }
        Poll::Pending
    })
    .await;
}

trait Graceful {
    /// Finishes the requests in progress, then closes.
    fn begin_shutdown(self: Pin<&mut Self>);
}

impl<S, V> Graceful for auto::UpgradeableConnection<'_, TokioIo<S>, V, TokioExecutor>
where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
    V: hyper::service::Service<
        Request<Incoming>,
        Response = Response<ResponseBody>,
        Error = Infallible,
    >,
    V::Future: Send + 'static,
{
    fn begin_shutdown(self: Pin<&mut Self>) {
        self.graceful_shutdown();
    }
}

// ---------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------

async fn handle(guard: ActiveGuard, request: Request<Incoming>) -> Response<ResponseBody> {
    let connection = &*guard.0;
    let shared = &*connection.shared;
    let config = &*shared.config;
    let (parts, mut body) = request.into_parts();
    if parts.version == Version::HTTP_2 {
        connection.http2.store(true, Ordering::Relaxed);
    }
    let decision = config.rate_limiter.as_ref().map(|limiter| {
        let ip = limiter.client_ip(connection.peer, &parts.headers);
        limiter.check(ip, Instant::now())
    });

    let mut response = if decision.is_some_and(|d| !d.allowed) {
        error_response(StatusCode::TOO_MANY_REQUESTS)
    } else if !has_valid_host(&parts) {
        error_response(StatusCode::BAD_REQUEST)
    } else if let Some(cors) = config
        .cors
        .as_ref()
        .filter(|_| Cors::is_preflight(&parts.method, &parts.headers))
    {
        let mut response = empty_response(StatusCode::NO_CONTENT);
        cors.apply_preflight(&parts.headers, response.headers_mut());
        response
    } else if shared.phase() != RUNNING {
        error_response(StatusCode::SERVICE_UNAVAILABLE)
    } else {
        route(connection, &parts, &mut body).await
    };

    if !body.is_end_stream() {
        Box::pin(drain(&parts.headers, body)).await;
    }
    finish(connection, &parts, decision, &mut response);
    if parts.version == Version::HTTP_2 && !response.body().is_end_stream() {
        let state = response.body().stream_state();
        let watch = StreamGuard::new(Arc::clone(&guard.0), state);
        response.body_mut().watch(watch);
    }
    response.body_mut().hold(guard);
    response
}

/// Exactly one host, wherever it is given. Anything else is a chance for a proxy in front of the
/// server to see another host than the application does.
fn has_valid_host(parts: &Parts) -> bool {
    let mut hosts = parts.headers.get_all(header::HOST).iter();
    let host = hosts.next();
    if hosts.next().is_some() {
        return false;
    }
    match (parts.uri.authority(), host) {
        (None, host) => host.is_some() || parts.version != Version::HTTP_11,
        (Some(authority), host) => {
            let authority = authority.as_str().as_bytes();
            !authority.contains(&b'@')
                && host.map_or(parts.version != Version::HTTP_11, |host| {
                    host.as_bytes().eq_ignore_ascii_case(authority)
                })
        }
    }
}

/// The last step for every response, whoever made it.
fn finish(
    connection: &Connection,
    parts: &Parts,
    decision: Option<Decision>,
    response: &mut Response<ResponseBody>,
) {
    let config = &*connection.shared.config;
    if let Some(decision) = decision {
        decision.apply(response.headers_mut());
    }
    if let Some(security) = &config.security {
        security.apply(connection.is_secure(&parts.headers), response.headers_mut());
    }
    if let Some(cors) = &config.cors {
        cors.apply(parts.headers.get(header::ORIGIN), response.headers_mut());
    }
    strip_body(response, parts.method == Method::HEAD);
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
fn strip_body(response: &mut Response<ResponseBody>, is_head: bool) {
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
        response.body_mut().kind = BodyKind::Full(Bytes::new());
    }
}

async fn route(
    connection: &Connection,
    parts: &Parts,
    body: &mut Incoming,
) -> Response<ResponseBody> {
    let config = &connection.shared.config;
    if !config.socket_routes.is_empty() && websocket::is_upgrade(&parts.headers) {
        if let Some(response) = open_socket(connection, parts) {
            return response;
        }
    }
    let mut other_path = String::new();
    let lookup = config
        .router
        .find(&parts.method, parts.uri.path(), &mut other_path);
    match lookup {
        Lookup::Found { handler_id, params } => {
            call_handler(connection, parts, handler_id, &params, body).await
        }
        Lookup::BadParam => error_response(StatusCode::BAD_REQUEST),
        Lookup::MethodNotAllowed { allow } => match serve_static(config, parts).await {
            Some(response) if response.status() != StatusCode::METHOD_NOT_ALLOWED => response,
            _ => method_not_allowed(&allow),
        },
        Lookup::NotFound => {
            if let Some(response) = serve_static(config, parts).await {
                return response;
            }
            match config.fallback {
                Some(handler_id) => {
                    call_handler(connection, parts, handler_id, &Vec::new(), body).await
                }
                // Tells a client that forgot the upgrade what the path is for.
                None => open_socket(connection, parts)
                    .unwrap_or_else(|| error_response(StatusCode::NOT_FOUND)),
            }
        }
    }
}

/// Answers a WebSocket handshake; `None` if the path belongs to no socket route.
fn open_socket(connection: &Connection, parts: &Parts) -> Option<Response<ResponseBody>> {
    let shared = &*connection.shared;
    let config = &*shared.config;
    let mut other_path = String::new();
    let path = parts.uri.path();
    let lookup = config
        .socket_router
        .find(&Method::GET, path, &mut other_path);
    let (index, params) = match lookup {
        Lookup::Found { handler_id, params } => (handler_id as usize, params),
        Lookup::BadParam => return Some(error_response(StatusCode::BAD_REQUEST)),
        Lookup::MethodNotAllowed { .. } | Lookup::NotFound => return None,
    };
    let SocketRoute { handler_id, route } = config.socket_routes.get(index)?;
    let upgrade = parts.extensions.get::<OnUpgrade>();
    let secure = connection.is_secure(&parts.headers);
    let handshake = route.handshake(&parts.method, parts.version, &parts.headers, secure);
    let (response, upgrade) = match (handshake, upgrade) {
        (Ok(response), Some(upgrade)) => (response, upgrade.clone()),
        (Ok(_), None) => return Some(error_response(StatusCode::NOT_IMPLEMENTED)),
        (Err(rejection), _) => {
            let mut response = error_response(rejection.status());
            rejection.apply(response.headers_mut());
            return Some(response);
        }
    };

    if shared.hub.is_overloaded() {
        return Some(error_response(StatusCode::SERVICE_UNAVAILABLE));
    }
    let id = shared.hub.next_id();
    let worker = connection.worker;
    let opening = Opening {
        handler_id: *handler_id,
        ip: connection
            .forwarded_ip(&parts.headers)
            .unwrap_or_else(|| connection.ip.clone()),
        secure,
        params: params
            .into_iter()
            .map(|(name, value)| (name.to_owned(), value.into_owned()))
            .collect(),
        parts: parts.clone(),
    };
    let hub = Arc::clone(&shared.hub);
    let accepted = shared.sockets[worker].accept(Accept {
        id,
        route,
        upgrade,
        context: Box::new(opening),
        events: Box::new(move |event| match event {
            Event::Open { socket, context } => context.announce(&hub, worker, id, socket),
            Event::Message { data, guard } => {
                hub.socket_message(worker, id, data, guard);
                true
            }
            Event::Close { code, reason } => {
                hub.socket_closed(worker, id, code, &reason);
                true
            }
        }),
    });
    Some(if accepted {
        response.map(|()| ResponseBody::new(BodyKind::Full(Bytes::new())))
    } else {
        error_response(StatusCode::SERVICE_UNAVAILABLE)
    })
}

/// The request behind a socket, kept until the connection has been handed over.
struct Opening {
    handler_id: u32,
    parts: Parts,
    ip: String,
    secure: bool,
    params: Vec<(String, String)>,
}

impl Opening {
    fn announce(&self, hub: &Hub, worker: usize, id: u64, socket: Arc<websocket::Socket>) -> bool {
        let params = self
            .params
            .iter()
            .map(|(name, value)| (name.as_str(), value.as_str().into()))
            .collect();
        let record = RequestRecord {
            handler_id: self.handler_id,
            parts: &self.parts,
            ip: &self.ip,
            secure: self.secure,
            params: &params,
            body: Bytes::new(),
        };
        hub.socket_opened(worker, id, record, socket)
    }
}

fn method_not_allowed(allow: &str) -> Response<ResponseBody> {
    let mut response = error_response(StatusCode::METHOD_NOT_ALLOWED);
    if let Ok(allow) = HeaderValue::from_str(allow) {
        response.headers_mut().insert(header::ALLOW, allow);
    }
    response
}

async fn serve_static(config: &Arc<AppConfig>, parts: &Parts) -> Option<Response<ResponseBody>> {
    let path = parts.uri.path();
    if !static_files::could_match(&config.mounts, path) {
        return None;
    }
    let config = Arc::clone(config);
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

async fn read_body(
    parts: &Parts,
    body: &mut Incoming,
    config: &AppConfig,
) -> Result<Bytes, StatusCode> {
    let limit = config.body_limit;
    if body.is_end_stream() {
        return Ok(Bytes::new());
    }
    // For Content-Length bodies hyper's lower bound is the declared length.
    if body.size_hint().lower() > limit as u64 {
        return Err(StatusCode::PAYLOAD_TOO_LARGE);
    }
    let deadline = tokio::time::Instant::now() + config.patience.body;
    let mut first = Bytes::new();
    let mut joined = BytesMut::new();
    loop {
        let pause_ends = tokio::time::Instant::now() + BODY_IDLE_TIMEOUT;
        let frame = match timeout_at(deadline.min(pause_ends), body.frame()).await {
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

enum Outcome {
    Answered(Answer),
    TimedOut,
    /// The server gave up on the request.
    Abandoned,
}

async fn call_handler(
    connection: &Connection,
    parts: &Parts,
    handler_id: u32,
    params: &Params<'_, '_>,
    body: &mut Incoming,
) -> Response<ResponseBody> {
    let shared = &*connection.shared;
    let config = &*shared.config;
    let body = if body.is_end_stream() {
        Bytes::new()
    } else {
        match Box::pin(read_body(parts, body, config)).await {
            Ok(body) => body,
            Err(status) => return error_response(status),
        }
    };
    let forwarded = connection.forwarded_ip(&parts.headers);
    let answer = shared.hub.request(
        connection.worker,
        RequestRecord {
            handler_id,
            parts,
            ip: forwarded.as_deref().unwrap_or(&connection.ip),
            secure: connection.is_secure(&parts.headers),
            params,
            body,
        },
    );
    let Some(answer) = answer else {
        return error_response(StatusCode::SERVICE_UNAVAILABLE);
    };
    let outcome = if parts.version == Version::HTTP_2 {
        Box::pin(wait_http2(shared, answer)).await
    } else {
        wait_http1(connection, answer).await
    };
    match outcome {
        Outcome::Answered(Answer::Full(response)) => full_response(match &config.compression {
            Some(compression) => Box::pin(compression.apply(&parts.headers, response)).await,
            None => response,
        }),
        Outcome::Answered(Answer::Stream(response)) => {
            response.map(|body| ResponseBody::new(BodyKind::Stream(body)))
        }
        Outcome::TimedOut => error_response(StatusCode::GATEWAY_TIMEOUT),
        Outcome::Abandoned => error_response(StatusCode::SERVICE_UNAVAILABLE),
    }
}

/// An HTTP/1 connection has one request at a time, which runs inside of the connection's task.
/// So [`drive`] keeps the time and watches for shutdown, and this only looks at the result.
async fn wait_http1(connection: &Connection, mut answer: oneshot::Receiver<Answer>) -> Outcome {
    let shared = &*connection.shared;
    let due = shared
        .config
        .handler_timeout
        .map_or(NEVER, |limit| shared.now().saturating_add(micros(limit)));
    connection.handler_due.store(due, Ordering::Relaxed);
    let outcome = poll_fn(|cx| {
        if let Poll::Ready(answer) = Pin::new(&mut answer).poll(cx) {
            return Poll::Ready(answer.map_or(Outcome::Abandoned, Outcome::Answered));
        }
        if connection.handler_expired.swap(false, Ordering::Relaxed) {
            return Poll::Ready(Outcome::TimedOut);
        }
        if shared.phase() == ABANDONED {
            return Poll::Ready(Outcome::Abandoned);
        }
        Poll::Pending
    })
    .await;
    connection.handler_due.store(NEVER, Ordering::Relaxed);
    connection.handler_expired.store(false, Ordering::Relaxed);
    outcome
}

/// HTTP/2 requests are tasks of their own.
async fn wait_http2(shared: &Shared, answer: oneshot::Receiver<Answer>) -> Outcome {
    let expired = async {
        match shared.config.handler_timeout {
            Some(limit) => sleep(limit).await,
            None => std::future::pending().await,
        }
    };
    tokio::select! {
        biased;
        answer = answer => answer.map_or(Outcome::Abandoned, Outcome::Answered),
        () = shared.reached(ABANDONED) => Outcome::Abandoned,
        () = expired => Outcome::TimedOut,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::exchange::{Desk, RECORD_WORDS};
    use http_body_util::Empty;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    const BIG: usize = 32 * 1024 * 1024;

    fn config() -> AppConfig {
        let mut router = Router::default();
        router.add("GET", "/big", 0).unwrap();
        router.add("GET", "/quiet", 1).unwrap();
        router.add("POST", "/echo", 2).unwrap();
        AppConfig {
            router,
            fallback: None,
            cors: None,
            rate_limiter: None,
            mounts: Vec::new(),
            compression: None,
            security: None,
            socket_router: Router::default(),
            socket_routes: Vec::new(),
            tls: None,
            body_limit: 1024 * 1024,
            handler_timeout: None,
            keep_alive_timeout: None,
            max_connections: 0,
            io_threads: 1,
            trust_proxy: false,
            patience: Patience {
                write: Duration::from_millis(500),
                stream: Duration::from_secs(60),
                body: Duration::from_millis(700),
            },
        }
    }

    /// A server whose "JavaScript" answers by handler id. It runs until the test process ends.
    async fn start_server(config: AppConfig) -> SocketAddr {
        let (wake, woken) = std::sync::mpsc::channel();
        let hub = Arc::new(Hub::new(
            config.io_threads,
            config.body_limit,
            Box::new(move || wake.send(()).is_ok()),
        ));
        let shared = Arc::new(Shared::new(Arc::new(config), Arc::clone(&hub)));
        let (shutdown, shutdown_rx) = watch::channel(None);
        let (bound, port) = oneshot::channel();
        start(
            shared,
            "127.0.0.1".to_owned(),
            0,
            shutdown_rx,
            move |result, _| bound.send(result.unwrap()).unwrap(),
            || {},
        )
        .unwrap();
        thread::spawn(move || {
            let _shutdown = shutdown;
            let big = Bytes::from(vec![7; BIG]);
            let mut desk = Desk::new(hub);
            while woken.recv().is_ok() {
                while let Some(batch) = desk.take() {
                    for record in batch.meta.chunks(RECORD_WORDS) {
                        let id = u64::from(record[2]);
                        match record[1] {
                            0 => drop(desk.answer(id, Response::new(big.clone()))),
                            1 => {
                                desk.start_stream(id, Response::new(()), None);
                                desk.write_stream(id, Bytes::from_static(b"hello"));
                            }
                            _ => drop(desk.answer(id, Response::new(Bytes::new()))),
                        }
                    }
                }
                desk.end_drain();
            }
        });
        (std::net::Ipv4Addr::LOCALHOST, port.await.unwrap()).into()
    }

    async fn request(address: SocketAddr, head: &str) -> TcpStream {
        let mut stream = TcpStream::connect(address).await.unwrap();
        stream.write_all(head.as_bytes()).await.unwrap();
        stream
    }

    #[tokio::test]
    async fn a_client_that_does_not_read_is_dropped() {
        let address = start_server(config()).await;
        let mut stalled = request(address, "GET /big HTTP/1.1\r\nHost: x\r\n\r\n").await;
        let mut slow = request(address, "GET /big HTTP/1.1\r\nHost: x\r\n\r\n").await;
        let mut quiet = request(address, "GET /quiet HTTP/1.1\r\nHost: x\r\n\r\n").await;
        // Slower than the timeout as a whole, but it never stops.
        let reads_on = async {
            let mut buffer = vec![0; BIG / 8];
            for _ in 0..8 {
                slow.read_exact(&mut buffer).await.unwrap();
                sleep(Duration::from_millis(200)).await;
            }
        };
        reads_on.await;
        let mut received = Vec::new();
        let end = timeout(Duration::from_secs(5), stalled.read_to_end(&mut received)).await;
        assert!(end.is_ok(), "the connection is still open");
        assert!(received.len() < BIG);
        // A stream that waits for JavaScript is not the client's fault.
        let mut received = Vec::new();
        let end = timeout(
            Duration::from_millis(1500),
            quiet.read_to_end(&mut received),
        );
        assert!(end.await.is_err(), "the quiet stream was closed");
        assert!(received.windows(5).any(|part| part == b"hello"));
    }

    #[tokio::test]
    async fn an_http2_client_that_does_not_read_is_dropped() {
        let address = start_server(config()).await;
        let connect = async |window: u32| {
            let stream = TcpStream::connect(address).await.unwrap();
            let (sender, connection) =
                hyper::client::conn::http2::Builder::new(TokioExecutor::new())
                    .initial_stream_window_size(window)
                    .handshake::<_, Empty<Bytes>>(TokioIo::new(stream))
                    .await
                    .unwrap();
            (sender, tokio::spawn(connection))
        };
        let get = |path: &str| {
            Request::get(format!("http://{address}{path}"))
                .body(Empty::new())
                .unwrap()
        };
        let (mut sender, connection) = connect(1000).await;
        let stalled = sender.send_request(get("/big")).await.unwrap();
        assert!(timeout(Duration::from_secs(5), connection).await.is_ok());
        drop(stalled);

        let (mut sender, connection) = connect(65_535).await;
        let mut quiet = sender.send_request(get("/quiet")).await.unwrap();
        let first = quiet.body_mut().frame().await.unwrap().unwrap();
        assert_eq!(first.into_data().unwrap(), "hello");
        assert!(timeout(Duration::from_millis(1500), connection)
            .await
            .is_err());
        let body = sender.send_request(get("/big")).await.unwrap().collect();
        assert_eq!(body.await.unwrap().to_bytes().len(), BIG);
    }

    #[tokio::test]
    async fn a_request_body_has_a_deadline() {
        let address = start_server(config()).await;
        let head = "POST /echo HTTP/1.1\r\nHost: x\r\nContent-Length: 100\r\n\r\n";
        let mut stream = request(address, head).await;
        let (mut reader, mut writer) = stream.split();
        let trickle = async {
            while writer.write_all(b"x").await.is_ok() {
                sleep(Duration::from_millis(100)).await;
            }
            std::future::pending::<()>().await;
        };
        let mut status = [0; 12];
        tokio::select! {
            () = trickle => {}
            result = timeout(Duration::from_secs(5), reader.read_exact(&mut status)) => {
                result.unwrap().unwrap();
            }
        }
        assert_eq!(&status, b"HTTP/1.1 408");
    }

    #[test]
    fn large_writes_are_split() {
        let bufs = [b"".as_slice(), b"head", b"body"].map(io::IoSlice::new);
        assert_eq!(oversized(&bufs, usize::MAX), None);
        assert_eq!(oversized(&bufs, 8), None);
        assert_eq!(oversized(&bufs, 7), Some(b"head".as_slice()));
        assert_eq!(oversized(&bufs, 3), Some(b"hea".as_slice()));
        assert_eq!(oversized(&[], 0), None);
    }

    #[test]
    fn hosts_must_be_unambiguous() {
        for (version, uri, hosts, valid) in [
            (Version::HTTP_11, "/", &["a"][..], true),
            (Version::HTTP_11, "/", &[""], true),
            (Version::HTTP_11, "/", &[], false),
            (Version::HTTP_11, "/", &["a", "a"], false),
            (Version::HTTP_11, "http://a:80/", &["A:80"], true),
            (Version::HTTP_11, "http://a/", &["b"], false),
            (Version::HTTP_11, "http://a/", &[], false),
            (Version::HTTP_11, "http://b@a/", &["b@a"], false),
            (Version::HTTP_10, "/", &[], true),
            (Version::HTTP_10, "/", &["a", "b"], false),
            (Version::HTTP_2, "https://a/", &[], true),
            (Version::HTTP_2, "https://a/", &["a"], true),
            (Version::HTTP_2, "https://a/", &["b"], false),
        ] {
            let mut request = Request::builder().version(version).uri(uri);
            for host in hosts {
                request = request.header("host", *host);
            }
            let (parts, ()) = request.body(()).unwrap().into_parts();
            assert_eq!(has_valid_host(&parts), valid, "{version:?} {uri} {hosts:?}");
        }
    }
}
