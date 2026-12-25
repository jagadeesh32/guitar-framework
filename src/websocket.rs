//! WebSocket upgrades (RFC 6455): handshake checks, one task per socket, and the registry
//! that closes them all at shutdown.
#![forbid(unsafe_code)]

use std::collections::HashMap;
use std::future::Future;
use std::io;
use std::pin::{pin, Pin};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::task::{Context, Poll};
use std::time::Duration;

use bytes::Bytes;
use futures_util::{SinkExt, StreamExt};
use hyper::header::{self, HeaderName, HeaderValue};
use hyper::upgrade::{OnUpgrade, Upgraded};
use hyper::{HeaderMap, Method, Response, StatusCode, Version};
use hyper_util::rt::TokioIo;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, ReadBuf};
use tokio::sync::{mpsc, watch, Notify, OwnedSemaphorePermit, Semaphore};
use tokio::time::{sleep, timeout, Instant, MissedTickBehavior};
use tokio_tungstenite::tungstenite::error::ProtocolError;
use tokio_tungstenite::tungstenite::handshake::derive_accept_key;
use tokio_tungstenite::tungstenite::protocol::{
    CloseFrame, Message, Role, WebSocketConfig as ProtocolConfig,
};
use tokio_tungstenite::tungstenite::{Error, Utf8Bytes};
use tokio_tungstenite::WebSocketStream;

pub const DEFAULT_MAX_PAYLOAD: usize = 1024 * 1024;
pub const DEFAULT_IDLE_TIMEOUT: Duration = Duration::from_secs(120);
pub const DEFAULT_MAX_BUFFERED: usize = 4 * 1024 * 1024;

/// Time for hyper to hand over the connection once the 101 has been returned.
const UPGRADE_TIMEOUT: Duration = Duration::from_secs(10);
/// Time for queued messages and the closing handshake after a close was requested.
const CLOSE_TIMEOUT: Duration = Duration::from_secs(10);
/// Time for the last frame to reach the peer before the connection is dropped.
const LINGER: Duration = Duration::from_secs(1);
const LINGER_BYTES: usize = 4 * 1024 * 1024;
/// Time a peer may refuse to take data that is ready for it.
const WRITE_TIMEOUT: Duration = Duration::from_secs(30);
/// Time for a whole message to arrive. Its bytes count as activity, so the idle timeout alone
/// would let a peer spend forever on one.
const MESSAGE_TIMEOUT: Duration = Duration::from_secs(300);
/// Pings and pongs beyond this many in a second close the socket.
const MAX_CONTROL_FRAMES: u32 = 100;
/// Room for answers to pings on top of the queued messages.
const WRITE_BUFFER_SLACK: usize = 1024 * 1024;
/// Time for a Close frame that arrived just before a failed write to be read.
const READ_AFTER_WRITE_ERROR: Duration = Duration::from_millis(100);
/// Least time a shutdown gives sockets, so that a grace of zero still sends the 1001.
const MIN_SHUTDOWN_GRACE: Duration = Duration::from_millis(100);
const READ_BUFFER: usize = 8 * 1024;
const WRITE_BUFFER: usize = 16 * 1024;
/// Queued messages are written in batches of about this size, with one flush each.
const BATCH_BYTES: usize = 64 * 1024;
/// Added to each payload, so that floods of empty messages are bounded as well.
const MESSAGE_OVERHEAD: usize = 128;
/// Smallest allowance for received messages that have not been processed yet.
const MIN_INBOUND_BUDGET: usize = 256 * 1024;
/// The same for all sockets together.
const SHARED_INBOUND_BUDGET: usize = 64 * 1024 * 1024;
/// Close frames hold at most 125 bytes, two of which are the code.
const MAX_CLOSE_REASON: usize = 123;

const GOING_AWAY: u16 = 1001;
const PROTOCOL_ERROR: u16 = 1002;
const NO_STATUS: u16 = 1005;
const ABNORMAL: u16 = 1006;
const INVALID_DATA: u16 = 1007;
const POLICY_VIOLATION: u16 = 1008;
const TOO_BIG: u16 = 1009;
const INTERNAL_ERROR: u16 = 1011;
const TRY_AGAIN_LATER: u16 = 1013;

pub struct WebSocketConfig {
    /// Largest accepted message in bytes.
    pub max_payload: usize,
    /// Silence after which a peer counts as gone; it is pinged before that. `None` disables both.
    pub idle_timeout: Option<Duration>,
    /// Accepted browser origins. `None` accepts only the origin's own host, `*` any origin.
    pub origins: Option<Vec<String>>,
    /// Outgoing bytes a slow peer may leave queued before it is disconnected.
    pub max_buffered: usize,
}

impl Default for WebSocketConfig {
    fn default() -> Self {
        Self {
            max_payload: DEFAULT_MAX_PAYLOAD,
            idle_timeout: Some(DEFAULT_IDLE_TIMEOUT),
            origins: None,
            max_buffered: DEFAULT_MAX_BUFFERED,
        }
    }
}

enum Origins {
    SameHost,
    Any,
    List(Vec<Origin>),
}

/// The validated settings of one WebSocket path.
pub struct WebSocketRoute {
    origins: Origins,
    limits: Limits,
}

#[derive(Clone, Copy)]
struct Limits {
    max_payload: usize,
    idle_timeout: Option<Duration>,
    max_buffered: usize,
}

/// Whether a request asks for a WebSocket, however wrongly.
pub fn is_upgrade(headers: &HeaderMap) -> bool {
    has_token(headers, &header::UPGRADE, "websocket")
}

/// Why a request was not upgraded.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Rejection {
    Method,
    HttpVersion,
    NotAnUpgrade,
    ProtocolVersion,
    Malformed,
    Origin,
}

impl Rejection {
    pub fn status(self) -> StatusCode {
        match self {
            Self::Method => StatusCode::METHOD_NOT_ALLOWED,
            Self::HttpVersion => StatusCode::HTTP_VERSION_NOT_SUPPORTED,
            Self::NotAnUpgrade | Self::ProtocolVersion => StatusCode::UPGRADE_REQUIRED,
            Self::Malformed => StatusCode::BAD_REQUEST,
            Self::Origin => StatusCode::FORBIDDEN,
        }
    }

    /// Adds the headers that tell the client what would have been accepted.
    pub fn apply(self, out: &mut HeaderMap) {
        match self {
            Self::Method => {
                out.insert(header::ALLOW, HeaderValue::from_static("GET"));
            }
            Self::NotAnUpgrade | Self::ProtocolVersion => {
                out.insert(header::UPGRADE, HeaderValue::from_static("websocket"));
                out.insert(header::CONNECTION, HeaderValue::from_static("Upgrade"));
                out.insert(
                    header::SEC_WEBSOCKET_VERSION,
                    HeaderValue::from_static("13"),
                );
            }
            Self::HttpVersion | Self::Malformed | Self::Origin => {}
        }
    }
}

impl WebSocketRoute {
    pub fn new(config: WebSocketConfig) -> Result<Self, String> {
        let origins = match config.origins {
            None => Origins::SameHost,
            Some(list) if list.iter().any(|origin| origin == "*") => Origins::Any,
            Some(list) => Origins::List(
                list.iter()
                    .map(|text| {
                        Origin::parse(text.strip_suffix('/').unwrap_or(text)).ok_or_else(|| {
                            format!("invalid WebSocket origin {text:?}, expected scheme://host")
                        })
                    })
                    .collect::<Result<_, _>>()?,
            ),
        };
        Ok(Self {
            origins,
            limits: Limits {
                max_payload: config.max_payload,
                idle_timeout: config.idle_timeout.filter(|limit| !limit.is_zero()),
                max_buffered: config.max_buffered,
            },
        })
    }

    /// Checks the opening handshake. `secure` says that the client is known to use TLS. The 101 it returns must be sent unmodified in substance,
    /// and the request's `OnUpgrade` passed to [`SocketRegistry::accept`].
    pub fn handshake(
        &self,
        method: &Method,
        version: Version,
        headers: &HeaderMap,
        secure: bool,
    ) -> Result<Response<()>, Rejection> {
        if version != Version::HTTP_11 {
            return Err(Rejection::HttpVersion);
        }
        if *method != Method::GET {
            return Err(Rejection::Method);
        }
        if !is_upgrade(headers) || !has_token(headers, &header::CONNECTION, "upgrade") {
            return Err(Rejection::NotAnUpgrade);
        }
        let version = single(headers, &header::SEC_WEBSOCKET_VERSION);
        if version.is_none_or(|version| version.trim() != "13") {
            return Err(Rejection::ProtocolVersion);
        }
        // A body would be read as the first frames.
        let has_body = headers.contains_key(header::TRANSFER_ENCODING)
            || headers
                .get(header::CONTENT_LENGTH)
                .is_some_and(|length| length != "0");
        let key = single(headers, &header::SEC_WEBSOCKET_KEY)
            .map(str::trim)
            .filter(|key| is_valid_key(key) && !has_body)
            .ok_or(Rejection::Malformed)?;
        if !self.allows_origin(headers, secure) {
            return Err(Rejection::Origin);
        }

        let accept = HeaderValue::from_str(&derive_accept_key(key.as_bytes()))
            .map_err(|_| Rejection::Malformed)?;
        let mut response = Response::new(());
        *response.status_mut() = StatusCode::SWITCHING_PROTOCOLS;
        let out = response.headers_mut();
        out.insert(header::UPGRADE, HeaderValue::from_static("websocket"));
        out.insert(header::CONNECTION, HeaderValue::from_static("Upgrade"));
        out.insert(header::SEC_WEBSOCKET_ACCEPT, accept);
        Ok(response)
    }

    /// Browsers let any page open a WebSocket with the user's cookies, so the server must check.
    /// Other clients send no Origin and could forge one anyway.
    fn allows_origin(&self, headers: &HeaderMap, secure: bool) -> bool {
        if matches!(self.origins, Origins::Any) || !headers.contains_key(header::ORIGIN) {
            return true;
        }
        let Some(origin) = single(headers, &header::ORIGIN).and_then(Origin::parse) else {
            return false;
        };
        match &self.origins {
            Origins::Any => true,
            Origins::List(list) => list.contains(&origin),
            // Over TLS an http page is a stranger, since anyone on its path could have written it.
            Origins::SameHost if secure && origin.scheme != "https" => false,
            // Otherwise the scheme says nothing: a TLS proxy may be in front of the server.
            Origins::SameHost => {
                let default_port = default_port(&origin.scheme);
                default_port.is_some()
                    && single(headers, &header::HOST)
                        .and_then(split_host)
                        .is_some_and(|(host, port)| {
                            host == origin.host && port.or(default_port) == origin.port
                        })
            }
        }
    }
}

/// A normalised origin: lowercase, with the port filled in for http and https.
#[derive(PartialEq, Eq)]
struct Origin {
    scheme: String,
    host: String,
    port: Option<u16>,
}

impl Origin {
    fn parse(text: &str) -> Option<Self> {
        let (scheme, rest) = text.split_once("://")?;
        let valid_scheme = scheme.starts_with(|c: char| c.is_ascii_alphabetic())
            && scheme
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'-' | b'.'));
        if !valid_scheme {
            return None;
        }
        let scheme = scheme.to_ascii_lowercase();
        let (host, port) = split_host(rest)?;
        let port = port.or(default_port(&scheme));
        Some(Self { scheme, host, port })
    }
}

fn default_port(scheme: &str) -> Option<u16> {
    match scheme {
        "http" => Some(80),
        "https" => Some(443),
        _ => None,
    }
}

/// Splits `host[:port]`, including bracketed IPv6 addresses, and lowercases the host.
fn split_host(text: &str) -> Option<(String, Option<u16>)> {
    let text = text.trim();
    let (host, port) = if text.starts_with('[') {
        let end = text.find(']')? + 1;
        let (host, rest) = text.split_at(end);
        match rest.strip_prefix(':') {
            Some(port) => (host, Some(port)),
            None if rest.is_empty() => (host, None),
            None => return None,
        }
    } else {
        match text.split_once(':') {
            Some((host, port)) => (host, Some(port)),
            None => (text, None),
        }
    };
    let unexpected =
        |b: u8| !b.is_ascii_graphic() || matches!(b, b'/' | b'\\' | b'@' | b'?' | b'#' | b',');
    if host.is_empty() || host.bytes().any(unexpected) {
        return None;
    }
    let port = match port {
        None | Some("") => None,
        // `parse` alone would also take a leading plus sign.
        Some(port) if port.bytes().all(|b| b.is_ascii_digit()) => Some(port.parse().ok()?),
        Some(_) => return None,
    };
    Some((host.to_ascii_lowercase(), port))
}

/// The value of a header that must occur exactly once.
fn single<'a>(headers: &'a HeaderMap, name: &HeaderName) -> Option<&'a str> {
    let mut values = headers.get_all(name).iter();
    let value = values.next()?;
    values.next().is_none().then(|| value.to_str().ok())?
}

fn has_token(headers: &HeaderMap, name: &HeaderName, token: &str) -> bool {
    headers
        .get_all(name)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(','))
        .any(|item| item.trim().eq_ignore_ascii_case(token))
}

/// Sixteen bytes in base64.
fn is_valid_key(key: &str) -> bool {
    key.len() == 24
        && key.strip_suffix("==").is_some_and(|digits| {
            digits
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/'))
        })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SocketData {
    Text(Utf8Bytes),
    Binary(Bytes),
}

impl SocketData {
    fn cost(&self) -> usize {
        MESSAGE_OVERHEAD
            + match self {
                Self::Text(text) => text.len(),
                Self::Binary(bytes) => bytes.len(),
            }
    }
}

impl From<String> for SocketData {
    fn from(text: String) -> Self {
        Self::Text(text.into())
    }
}

impl From<Bytes> for SocketData {
    fn from(bytes: Bytes) -> Self {
        Self::Binary(bytes)
    }
}

/// Keeps a received message counted against its socket. Drop it once the message has been
/// processed: while too much is outstanding the socket is not read, so a peer that sends
/// faster than messages are handled is slowed down instead of filling memory.
pub struct InboundGuard {
    _permits: [OwnedSemaphorePermit; 2],
}

impl InboundGuard {
    pub fn new(permits: [OwnedSemaphorePermit; 2]) -> Self {
        Self { _permits: permits }
    }
}

/// What happens on a socket. `Open` comes first, then messages in order, then exactly one
/// `Close`; a socket that never opened has no events at all.
pub enum Event<T> {
    Open {
        socket: Arc<Socket>,
        /// What was passed to [`SocketRegistry::accept`].
        context: T,
    },
    Message {
        data: SocketData,
        guard: InboundGuard,
    },
    Close {
        code: u16,
        reason: String,
    },
}

/// Receives the events of one socket on its I/O thread, so it must not block. Returning false
/// for `Open` refuses the socket, which then has no further events; otherwise it means nothing.
pub type EventSink<T> = Box<dyn Fn(Event<T>) -> bool + Send + Sync>;

/// A checked handshake, ready to become a socket.
pub struct Accept<'a, T> {
    pub id: u64,
    pub route: &'a WebSocketRoute,
    pub upgrade: OnUpgrade,
    /// Handed to the `Open` event.
    pub context: T,
    pub events: EventSink<T>,
}

#[derive(Clone)]
pub struct CloseRequest {
    code: u16,
    reason: Utf8Bytes,
    /// Skips messages that are still queued.
    discard: bool,
}

impl CloseRequest {
    pub fn internal_error() -> Self {
        Self {
            code: INTERNAL_ERROR,
            reason: Utf8Bytes::from_static("Internal error"),
            discard: true,
        }
    }

    /// Fails on a code that must not be sent or a reason over 123 bytes.
    pub fn new(code: f64, reason: String) -> Result<Self, String> {
        let valid = |code: &u16| matches!(code, 1000..=1003 | 1007..=1014 | 3000..=4999);
        // The cast saturates, and the comparison catches everything that it changed.
        let code = Some(code as u16)
            .filter(|c| f64::from(*c) == code)
            .filter(valid)
            .ok_or_else(|| format!("Invalid WebSocket close code: {code}"))?;
        if reason.len() > MAX_CLOSE_REASON {
            return Err(format!(
                "A WebSocket close reason has at most {MAX_CLOSE_REASON} bytes"
            ));
        }
        Ok(Self {
            code,
            reason: reason.into(),
            discard: false,
        })
    }
}

#[derive(Default)]
struct Phase {
    /// Set once, by whichever side ends the socket first.
    close: Option<CloseRequest>,
    killed: bool,
}

/// The part of a socket that is shared with the thread that sends.
pub struct Socket {
    outgoing: mpsc::UnboundedSender<SocketData>,
    /// Bytes accepted but not flushed yet.
    buffered: AtomicUsize,
    max_buffered: usize,
    /// Set by the sending thread as soon as it asks for the close, which may still be on its way.
    sealed: AtomicBool,
    phase: watch::Sender<Phase>,
}

impl Socket {
    fn new(outgoing: mpsc::UnboundedSender<SocketData>, max_buffered: usize) -> Self {
        Self {
            outgoing,
            buffered: AtomicUsize::new(0),
            max_buffered,
            sealed: AtomicBool::new(false),
            phase: watch::Sender::new(Phase::default()),
        }
    }

    fn is_closing(&self) -> bool {
        self.phase.borrow().close.is_some()
    }

    /// Asks for the close once everything pushed before it is written. The first request wins.
    pub fn close(&self, request: CloseRequest) {
        self.phase.send_if_modified(|phase| {
            let first = phase.close.is_none();
            if first {
                phase.close = Some(request);
            }
            first
        });
    }

    /// Makes later calls of [`Socket::reserve`] fail. Returns false if they already do.
    pub fn seal(&self) -> bool {
        !self.sealed.swap(true, Ordering::Relaxed) && !self.is_closing()
    }

    /// Claims space for a message, which must then be given to [`Socket::push`]. Returns false if
    /// the socket is closed or closing, or if its peer reads too slowly, in which case it is
    /// closed with 1013.
    pub fn reserve(&self, data: &SocketData) -> bool {
        if self.sealed.load(Ordering::Relaxed) || self.is_closing() {
            return false;
        }
        let cost = data.cost();
        let buffered = self.buffered.fetch_add(cost, Ordering::Relaxed);
        if buffered.saturating_add(cost) > self.max_buffered {
            self.close(CloseRequest {
                code: TRY_AGAIN_LATER,
                reason: Utf8Bytes::from_static("Too much buffered data"),
                discard: true,
            });
            return false;
        }
        true
    }

    /// Queues a message that space was reserved for. Waking the socket's task is cheap only on
    /// its own thread.
    pub fn push(&self, data: SocketData) {
        // Fails once the socket's task is over, when nobody is left to read it.
        let _ = self.outgoing.send(data);
    }
}

/// The open sockets of one I/O thread.
pub struct SocketRegistry {
    sockets: Mutex<HashMap<u64, Arc<Socket>>>,
    drained: Notify,
    closing: AtomicBool,
    /// Bytes of received messages that all sockets together may have waiting.
    inbound: Arc<Semaphore>,
}

/// The allowance shared by all sockets of a server.
pub fn shared_inbound_budget() -> Arc<Semaphore> {
    Arc::new(Semaphore::new(SHARED_INBOUND_BUDGET))
}

impl SocketRegistry {
    pub fn new(inbound: Arc<Semaphore>) -> Self {
        Self {
            inbound,
            sockets: Mutex::default(),
            drained: Notify::new(),
            closing: AtomicBool::new(false),
        }
    }

    fn sockets(&self) -> MutexGuard<'_, HashMap<u64, Arc<Socket>>> {
        self.sockets.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Starts the socket's task on the current Tokio runtime. Returns false if the registry is
    /// shutting down, in which case the 101 must not be sent.
    pub fn accept<T: Send + 'static>(self: &Arc<Self>, accept: Accept<'_, T>) -> bool {
        let limits = accept.route.limits;
        let (outgoing, queue) = mpsc::unbounded_channel();
        let socket = Arc::new(Socket::new(outgoing, limits.max_buffered));
        self.sockets().insert(accept.id, Arc::clone(&socket));
        let session = Session {
            id: accept.id,
            registry: Arc::clone(self),
            socket,
            events: accept.events,
            opened: false,
            finished: false,
        };
        // Checked after the insertion, so `shutdown` either sees this socket or is seen here.
        if self.closing.load(Ordering::SeqCst) {
            return false;
        }
        tokio::spawn(run(session, accept.upgrade, accept.context, queue, limits));
        true
    }

    /// Refuses new sockets, closes all others with 1001 and drops those that are still there
    /// after `grace`. Every `Close` event has been delivered when this returns.
    pub async fn shutdown(&self, grace: Duration) {
        self.closing.store(true, Ordering::SeqCst);
        for socket in self.sockets().values() {
            socket.close(CloseRequest {
                code: GOING_AWAY,
                reason: Utf8Bytes::from_static("Server shutting down"),
                discard: false,
            });
        }
        let grace = grace.max(MIN_SHUTDOWN_GRACE);
        if timeout(grace, self.drained()).await.is_err() {
            for socket in self.sockets().values() {
                socket.phase.send_modify(|phase| phase.killed = true);
            }
            // Only waits for tasks to be scheduled once more.
            let _ = timeout(LINGER, self.drained()).await;
        }
    }

    async fn drained(&self) {
        loop {
            let mut drained = pin!(self.drained.notified());
            drained.as_mut().enable();
            if self.sockets().is_empty() {
                return;
            }
            drained.await;
        }
    }
}

/// Owned by the socket's task. However that ends, dropping this removes the socket and
/// reports the close if that has not happened yet.
struct Session<T> {
    id: u64,
    registry: Arc<SocketRegistry>,
    socket: Arc<Socket>,
    events: EventSink<T>,
    opened: bool,
    finished: bool,
}

impl<T> Session<T> {
    /// Reports the close. If the server had asked for one, its code wins over the given one.
    fn finish(&mut self, code: u16, reason: Utf8Bytes) {
        if std::mem::replace(&mut self.finished, true) {
            return;
        }
        // Also makes later sends return false.
        self.socket.close(CloseRequest {
            code,
            reason,
            discard: true,
        });
        let request = self.socket.phase.borrow().close.clone();
        if let Some(CloseRequest { code, reason, .. }) = request.filter(|_| self.opened) {
            (self.events)(Event::Close {
                code,
                reason: reason.as_str().to_owned(),
            });
        }
    }
}

impl<T> Drop for Session<T> {
    fn drop(&mut self) {
        self.finish(ABNORMAL, Utf8Bytes::default());
        let mut sockets = self.registry.sockets();
        sockets.remove(&self.id);
        if sockets.is_empty() {
            self.registry.drained.notify_waiters();
        }
    }
}

type Stream = WebSocketStream<Monitored>;

/// How the exchange of messages ended.
enum Ending {
    /// The peer sent a Close frame.
    Peer { code: u16, reason: Utf8Bytes },
    /// The connection works, but this side has to end it with the given code.
    Fail { code: u16, reason: Utf8Bytes },
    /// The connection is gone, or must be dropped.
    Lost,
}

async fn run<T: Send + 'static>(
    mut session: Session<T>,
    upgrade: OnUpgrade,
    context: T,
    mut queue: mpsc::UnboundedReceiver<SocketData>,
    limits: Limits,
) {
    let socket = Arc::clone(&session.socket);
    let upgraded = tokio::select! {
        result = timeout(UPGRADE_TIMEOUT, upgrade) => match result {
            Ok(Ok(upgraded)) => upgraded,
            _ => return,
        },
        () = killed(&socket) => return,
    };
    let config = ProtocolConfig::default()
        .read_buffer_size(READ_BUFFER)
        .write_buffer_size(WRITE_BUFFER)
        .max_write_buffer_size(limits.max_buffered.saturating_add(WRITE_BUFFER_SLACK))
        .max_message_size(Some(limits.max_payload))
        .max_frame_size(Some(limits.max_payload));
    let activity = Arc::new(Activity::new());
    let io = Monitored {
        io: TokioIo::new(upgraded),
        activity: Arc::clone(&activity),
    };
    let mut stream = WebSocketStream::from_raw_socket(io, Role::Server, Some(config)).await;

    // A shutdown may have begun meanwhile; then the peer only gets the Close frame.
    if !socket.is_closing() {
        session.opened = (session.events)(Event::Open {
            socket: Arc::clone(&socket),
            context,
        });
        if !session.opened {
            socket.close(CloseRequest {
                code: TRY_AGAIN_LATER,
                reason: Utf8Bytes::from_static("Server is busy"),
                discard: true,
            });
        }
    }

    let (mut sink, mut source) = stream.split();
    let shared_inbound = Arc::clone(&session.registry.inbound);
    let ending = tokio::select! {
        // Reading comes first, so a Close frame from the peer beats the write error it causes.
        biased;
        ending = read(&mut source, &session.events, &socket, &activity, &shared_inbound, limits) => ending,
        () = write(&mut sink, &mut queue, &socket, &activity, limits) => Ending::Lost,
        () = stalled(&activity, limits.idle_timeout) => Ending::Lost,
        () = close_deadline(&socket) => Ending::Lost,
        () = killed(&socket) => Ending::Lost,
    };
    let Ok(reunited) = sink.reunite(source) else {
        return;
    };
    stream = reunited;

    // The event does not wait for the peer; the registry entry stays until the task ends.
    match ending {
        Ending::Lost => {}
        Ending::Peer { code, reason } => {
            session.finish(code, reason);
            // Writes the answering Close frame.
            linger(&socket, async {
                while let Some(Ok(_)) = stream.next().await {}
                let _ = stream.get_mut().shutdown().await;
            })
            .await;
        }
        Ending::Fail { code, reason } => {
            session.finish(code, reason.clone());
            linger(&socket, refuse(&mut stream, code, reason)).await;
        }
    }
}

async fn linger(socket: &Socket, work: impl Future<Output = ()>) {
    tokio::select! {
        _ = timeout(LINGER, work) => {}
        () = killed(socket) => {}
    }
}

/// Sends a Close frame after a violation. Closing a connection with unread input resets it,
/// which could destroy that frame in flight, so a bounded amount of input is discarded.
async fn refuse(stream: &mut Stream, code: u16, reason: Utf8Bytes) {
    let frame = CloseFrame {
        code: code.into(),
        reason,
    };
    // An error here can also mean that a Close frame was already sent.
    let _ = stream.send(Message::Close(Some(frame))).await;
    let io = stream.get_mut();
    if io.shutdown().await.is_err() {
        return;
    }
    let mut scratch = [0; 4096];
    let mut seen = 0;
    while let Ok(read @ 1..) = io.read(&mut scratch).await {
        seen += read;
        if seen > LINGER_BYTES {
            break;
        }
    }
}

/// Completes once the socket's phase satisfies the condition.
async fn reached(socket: &Socket, condition: impl Fn(&Phase) -> bool) {
    // Cannot fail, as the sender is part of the socket.
    let _ = socket.phase.subscribe().wait_for(|p| condition(p)).await;
}

async fn killed(socket: &Socket) {
    reached(socket, |phase| phase.killed).await;
}

async fn close_deadline(socket: &Socket) {
    reached(socket, |phase| phase.close.is_some()).await;
    sleep(CLOSE_TIMEOUT).await;
}

const NEVER: u64 = u64::MAX;

/// What the connection is doing, in milliseconds since `start`.
struct Activity {
    start: Instant,
    /// When bytes last arrived.
    heard: AtomicU64,
    /// When the first bytes of the unfinished message arrived.
    message_since: AtomicU64,
    /// Since when the peer has taken none of the data that is ready for it.
    blocked_since: AtomicU64,
    /// Set while reading waits for messages to be processed: the silence is then our own.
    paused: AtomicBool,
}

impl Activity {
    fn new() -> Self {
        Self {
            start: Instant::now(),
            heard: AtomicU64::new(0),
            message_since: AtomicU64::new(NEVER),
            blocked_since: AtomicU64::new(NEVER),
            paused: AtomicBool::new(false),
        }
    }

    fn now(&self) -> u64 {
        self.start.elapsed().as_millis() as u64
    }

    fn touch(&self) {
        self.heard.store(self.now(), Ordering::Relaxed);
    }

    fn received(&self) {
        let now = self.now();
        self.heard.store(now, Ordering::Relaxed);
        if self.message_since.load(Ordering::Relaxed) == NEVER {
            self.message_since.store(now, Ordering::Relaxed);
        }
    }

    fn wrote(&self, progress: bool) {
        let blocked = self.blocked_since.load(Ordering::Relaxed) != NEVER;
        if progress && blocked {
            self.blocked_since.store(NEVER, Ordering::Relaxed);
        } else if !progress && !blocked {
            self.blocked_since.store(self.now(), Ordering::Relaxed);
        }
    }

    fn silence(&self) -> Duration {
        if self.paused.load(Ordering::Relaxed) {
            return Duration::ZERO;
        }
        self.since(&self.heard)
    }

    fn since(&self, moment: &AtomicU64) -> Duration {
        let moment = moment.load(Ordering::Relaxed);
        Duration::from_millis(self.now().saturating_sub(moment))
    }
}

/// Reports traffic to an [`Activity`].
struct Monitored {
    io: TokioIo<Upgraded>,
    activity: Arc<Activity>,
}

impl AsyncRead for Monitored {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        let this = self.get_mut();
        let before = buf.filled().len();
        let result = Pin::new(&mut this.io).poll_read(cx, buf);
        if buf.filled().len() > before {
            this.activity.received();
        }
        result
    }
}

impl AsyncWrite for Monitored {
    fn poll_write(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        let this = self.get_mut();
        let result = Pin::new(&mut this.io).poll_write(cx, buf);
        this.activity.wrote(result.is_ready());
        result
    }

    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.get_mut().io).poll_flush(cx)
    }

    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.get_mut().io).poll_shutdown(cx)
    }
}

/// Completes when the peer has been silent, has not taken any data, or has not finished a
/// message for too long.
async fn stalled(activity: &Activity, idle_timeout: Option<Duration>) {
    loop {
        let left = [
            idle_timeout.map(|limit| limit.saturating_sub(activity.silence())),
            Some(WRITE_TIMEOUT.saturating_sub(activity.since(&activity.blocked_since))),
            Some(MESSAGE_TIMEOUT.saturating_sub(activity.since(&activity.message_since))),
        ];
        let left = left.into_iter().flatten().min().unwrap_or(WRITE_TIMEOUT);
        if left.is_zero() {
            return;
        }
        // What starts during the sleep has at least as long to go, so nothing is noticed late
        // by more than the shortest limit.
        sleep(left).await;
    }
}

/// At most [`MAX_CONTROL_FRAMES`] in each second.
struct ControlLimit {
    second: Instant,
    seen: u32,
}

impl ControlLimit {
    fn exceeded(&mut self) -> bool {
        let now = Instant::now();
        if now - self.second >= Duration::from_secs(1) {
            self.second = now;
            self.seen = 0;
        }
        self.seen += 1;
        self.seen > MAX_CONTROL_FRAMES
    }
}

async fn read<T>(
    source: &mut futures_util::stream::SplitStream<Stream>,
    events: &EventSink<T>,
    socket: &Socket,
    activity: &Activity,
    shared_inbound: &Arc<Semaphore>,
    limits: Limits,
) -> Ending {
    let budget = limits
        .max_payload
        .max(MIN_INBOUND_BUDGET)
        .saturating_add(MESSAGE_OVERHEAD)
        .min(u32::MAX as usize);
    let inbound = Arc::new(Semaphore::new(budget));
    let mut control = ControlLimit {
        second: Instant::now(),
        seen: 0,
    };
    while let Some(message) = source.next().await {
        activity.message_since.store(NEVER, Ordering::Relaxed);
        let data = match message {
            Ok(Message::Text(text)) => SocketData::Text(text),
            Ok(Message::Binary(bytes)) => SocketData::Binary(bytes),
            Ok(Message::Close(Some(CloseFrame { code, reason }))) => {
                return Ending::Peer {
                    code: code.into(),
                    reason,
                }
            }
            Ok(Message::Close(None)) => {
                return Ending::Peer {
                    code: NO_STATUS,
                    reason: Utf8Bytes::default(),
                }
            }
            // Tungstenite answers pings itself.
            Ok(Message::Ping(_) | Message::Pong(_) | Message::Frame(_)) => {
                if control.exceeded() {
                    return Ending::Fail {
                        code: POLICY_VIOLATION,
                        reason: Utf8Bytes::from_static("Too many control frames"),
                    };
                }
                continue;
            }
            Err(error) => return failure(&error),
        };
        // Once the application has closed a socket it expects no more messages.
        if socket.is_closing() {
            continue;
        }
        let cost = data.cost();
        let own = cost.min(budget) as u32;
        let shared = cost.min(SHARED_INBOUND_BUDGET) as u32;
        let ready = (
            Arc::clone(&inbound).try_acquire_many_owned(own),
            Arc::clone(shared_inbound).try_acquire_many_owned(shared),
        );
        let permits = if let (Ok(own), Ok(shared)) = ready {
            [own, shared]
        } else {
            drop(ready);
            activity.paused.store(true, Ordering::Relaxed);
            let own = Arc::clone(&inbound).acquire_many_owned(own).await;
            let shared = Arc::clone(shared_inbound).acquire_many_owned(shared).await;
            activity.touch();
            activity.paused.store(false, Ordering::Relaxed);
            // Neither semaphore is ever closed.
            let (Ok(own), Ok(shared)) = (own, shared) else {
                return Ending::Lost;
            };
            if socket.is_closing() {
                continue;
            }
            [own, shared]
        };
        let guard = InboundGuard::new(permits);
        events(Event::Message { data, guard });
    }
    Ending::Lost
}

fn failure(error: &Error) -> Ending {
    let (code, reason) = match error {
        Error::Capacity(_) => (TOO_BIG, "Message too big"),
        Error::Utf8(_) => (INVALID_DATA, "Invalid UTF-8"),
        Error::Protocol(ProtocolError::ResetWithoutClosingHandshake) => return Ending::Lost,
        Error::Protocol(_) => (PROTOCOL_ERROR, "Protocol error"),
        _ => return Ending::Lost,
    };
    Ending::Fail {
        code,
        reason: Utf8Bytes::from_static(reason),
    }
}

type Sink = futures_util::stream::SplitSink<Stream, Message>;

/// Writes messages, pings and finally the Close frame. Returns only if the connection fails;
/// after the Close frame it is up to the peer, or the deadline, to end the socket.
async fn write(
    sink: &mut Sink,
    queue: &mut mpsc::UnboundedReceiver<SocketData>,
    socket: &Socket,
    activity: &Activity,
    limits: Limits,
) {
    let discard = async {
        reached(socket, |phase| {
            phase.close.as_ref().is_some_and(|close| close.discard)
        })
        .await;
        Ok(())
    };
    let written = tokio::select! {
        biased;
        result = discard => result,
        result = write_queue(sink, queue, socket, activity, limits.idle_timeout) => result,
    };
    let request = socket.phase.borrow().close.clone();
    let result = match (written, request) {
        (Ok(()), Some(CloseRequest { code, reason, .. })) => {
            let code = code.into();
            sink.send(Message::Close(Some(CloseFrame { code, reason })))
                .await
        }
        (result, _) => result,
    };
    match result {
        // The peer closed first; reading reports that.
        Ok(()) | Err(Error::Protocol(_) | Error::ConnectionClosed | Error::AlreadyClosed) => {
            std::future::pending().await
        }
        Err(_) => sleep(READ_AFTER_WRITE_ERROR).await,
    }
}

/// Returns once a close was requested and everything queued before it is written.
async fn write_queue(
    sink: &mut Sink,
    queue: &mut mpsc::UnboundedReceiver<SocketData>,
    socket: &Socket,
    activity: &Activity,
    idle_timeout: Option<Duration>,
) -> Result<(), Error> {
    // Three chances per timeout: a skipped ping still leaves two thirds of it for the next one.
    let ping_every = idle_timeout.map(|limit| (limit / 3).max(Duration::from_millis(1)));
    let mut ticker = ping_every.map(|period| {
        let mut ticker = tokio::time::interval_at(Instant::now() + period, period);
        ticker.set_missed_tick_behavior(MissedTickBehavior::Delay);
        ticker
    });
    let tick = async |ticker: &mut Option<tokio::time::Interval>| match ticker {
        Some(ticker) => drop(ticker.tick().await),
        None => std::future::pending().await,
    };
    let mut close_requested = pin!(reached(socket, |phase| phase.close.is_some()));
    loop {
        tokio::select! {
            // Pings come first, or a peer that only listens to a steady stream would look idle.
            biased;
            () = tick(&mut ticker) => {
                if ping_every.is_some_and(|period| activity.silence() >= period / 2) {
                    sink.send(Message::Ping(Bytes::new())).await?;
                }
            }
            Some(first) = queue.recv() => write_batch(sink, first, queue, socket).await?,
            () = &mut close_requested => return Ok(()),
        }
    }
}

async fn write_batch(
    sink: &mut Sink,
    first: SocketData,
    queue: &mut mpsc::UnboundedReceiver<SocketData>,
    socket: &Socket,
) -> Result<(), Error> {
    let mut next = Some(first);
    let mut written = 0;
    while let Some(data) = next {
        written += data.cost();
        sink.feed(match data {
            SocketData::Text(text) => Message::Text(text),
            SocketData::Binary(bytes) => Message::Binary(bytes),
        })
        .await?;
        next = if written < BATCH_BYTES {
            queue.try_recv().ok()
        } else {
            None
        };
    }
    sink.flush().await?;
    socket.buffered.fetch_sub(written, Ordering::Relaxed);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::convert::Infallible;
    use std::net::SocketAddr;

    use http_body_util::Empty;
    use hyper::body::Incoming;
    use hyper::service::service_fn;
    use hyper::Request;
    use tokio::net::{TcpListener, TcpStream};
    use tokio_tungstenite::client_async;
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;

    const KEY: &str = "dGhlIHNhbXBsZSBub25jZQ==";

    fn upgrade_headers() -> HeaderMap {
        let mut headers = HeaderMap::new();
        for (name, value) in [
            ("host", "example.com"),
            ("connection", "keep-alive, Upgrade"),
            ("upgrade", "WebSocket"),
            ("sec-websocket-version", "13"),
            ("sec-websocket-key", KEY),
        ] {
            headers.insert(name, HeaderValue::from_static(value));
        }
        headers
    }

    fn route(config: WebSocketConfig) -> WebSocketRoute {
        WebSocketRoute::new(config).unwrap()
    }

    #[test]
    fn accepts_a_valid_handshake() {
        let response = route(Default::default())
            .handshake(&Method::GET, Version::HTTP_11, &upgrade_headers(), false)
            .unwrap();
        assert_eq!(response.status(), StatusCode::SWITCHING_PROTOCOLS);
        assert_eq!(
            response.headers()["sec-websocket-accept"],
            "s3pPLMBiTxaQ9kYGzzhZRbK+xOo="
        );
    }

    #[test]
    fn rejects_invalid_handshakes() {
        let route = route(Default::default());
        let check = |name: &'static str, value: Option<&'static str>| {
            let mut headers = upgrade_headers();
            headers.remove(name);
            if let Some(value) = value {
                headers.insert(name, HeaderValue::from_static(value));
            }
            route
                .handshake(&Method::GET, Version::HTTP_11, &headers, false)
                .err()
        };
        for (name, value, expected) in [
            ("upgrade", None, Rejection::NotAnUpgrade),
            ("upgrade", Some("h2c"), Rejection::NotAnUpgrade),
            ("connection", Some("keep-alive"), Rejection::NotAnUpgrade),
            ("sec-websocket-version", None, Rejection::ProtocolVersion),
            (
                "sec-websocket-version",
                Some("8"),
                Rejection::ProtocolVersion,
            ),
            ("sec-websocket-key", None, Rejection::Malformed),
            ("sec-websocket-key", Some("short=="), Rejection::Malformed),
            (
                "sec-websocket-key",
                Some("dGhlIHNhbXBsZSBub25j!Q=="),
                Rejection::Malformed,
            ),
            ("content-length", Some("5"), Rejection::Malformed),
            ("transfer-encoding", Some("chunked"), Rejection::Malformed),
        ] {
            assert_eq!(check(name, value), Some(expected), "{name}: {value:?}");
        }
        assert_eq!(check("content-length", Some("0")), None);

        let mut twice = upgrade_headers();
        twice.append("sec-websocket-key", HeaderValue::from_static(KEY));
        let handshake = |method: Method, version, headers: &HeaderMap| {
            route.handshake(&method, version, headers, false).err()
        };
        assert_eq!(
            handshake(Method::GET, Version::HTTP_11, &twice),
            Some(Rejection::Malformed)
        );
        let headers = upgrade_headers();
        assert_eq!(
            handshake(Method::POST, Version::HTTP_11, &headers),
            Some(Rejection::Method)
        );
        for version in [Version::HTTP_10, Version::HTTP_2] {
            assert_eq!(
                handshake(Method::GET, version, &headers),
                Some(Rejection::HttpVersion)
            );
        }

        let mut out = HeaderMap::new();
        Rejection::ProtocolVersion.apply(&mut out);
        assert_eq!(out["sec-websocket-version"], "13");
        assert_eq!(Rejection::ProtocolVersion.status(), 426);
    }

    #[test]
    fn origin_checks() {
        let allowed = |route: &WebSocketRoute, host: &'static str, origins: &[&'static str]| {
            let mut headers = upgrade_headers();
            headers.insert("host", HeaderValue::from_static(host));
            for origin in origins {
                headers.append("origin", HeaderValue::from_static(origin));
            }
            route
                .handshake(&Method::GET, Version::HTTP_11, &headers, false)
                .is_ok()
        };
        let same_host = route(Default::default());
        for (host, origin, expected) in [
            ("example.com", "https://example.com", true),
            ("example.com", "http://example.com", true),
            ("Example.COM", "https://EXAMPLE.com", true),
            ("example.com:443", "https://example.com", true),
            ("example.com", "https://example.com:443", true),
            ("example.com:80", "http://example.com", true),
            ("localhost:3000", "http://localhost:3000", true),
            ("[::1]:3000", "http://[::1]:3000", true),
            ("[::1]", "http://[::1]", true),
            ("localhost:3000", "http://localhost:3001", false),
            ("localhost:3000", "http://localhost", false),
            ("example.com", "http://example.com:443", false),
            ("example.com", "https://example.com.evil.com", false),
            ("example.com", "https://evil.com", false),
            ("example.com", "https://sub.example.com", false),
            ("example.com", "https://evil.com@example.com", false),
            ("example.com", "https://evil.com/example.com", false),
            ("example.com", "ftp://example.com", false),
            ("example.com", "null", false),
            ("example.com", "", false),
            ("example.com", "example.com", false),
            ("example.com:+80", "http://example.com", false),
            ("example.com:99999", "http://example.com", false),
            ("", "http://", false),
        ] {
            assert_eq!(
                allowed(&same_host, host, &[origin]),
                expected,
                "{host} {origin}"
            );
        }
        assert!(allowed(&same_host, "example.com", &[]));
        assert!(!allowed(
            &same_host,
            "example.com",
            &["https://example.com", "https://evil.com"]
        ));

        let with = |origins: &[&str]| {
            WebSocketRoute::new(WebSocketConfig {
                origins: Some(origins.iter().map(|o| o.to_string()).collect()),
                ..Default::default()
            })
        };
        let listed = with(&["https://App.example.com/", "capacitor://localhost"]).unwrap();
        for (origin, expected) in [
            ("https://app.example.com", true),
            ("https://app.example.com:443", true),
            ("capacitor://localhost", true),
            ("http://app.example.com", false),
            ("https://example.com", false),
        ] {
            assert_eq!(
                allowed(&listed, "example.com", &[origin]),
                expected,
                "{origin}"
            );
        }
        assert!(allowed(&with(&["*"]).unwrap(), "a.com", &["null"]));
        assert!(!allowed(&with(&[]).unwrap(), "a.com", &["https://a.com"]));
        assert!(with(&["example.com"]).is_err());
        assert!(with(&["https://example.com/path"]).is_err());
    }

    type Events = mpsc::UnboundedReceiver<Event<String>>;

    struct TestServer {
        address: SocketAddr,
        registry: Arc<SocketRegistry>,
        events: Events,
    }

    fn send(socket: &Socket, data: impl Into<SocketData>) -> bool {
        let data = data.into();
        let accepted = socket.reserve(&data);
        if accepted {
            socket.push(data);
        }
        accepted
    }

    /// A hyper server whose every path is the given WebSocket route.
    async fn serve(config: WebSocketConfig) -> TestServer {
        serve_with(config, |_| true).await
    }

    /// `filter` decides which events are taken.
    async fn serve_with(config: WebSocketConfig, filter: fn(&Event<String>) -> bool) -> TestServer {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let registry = Arc::new(SocketRegistry::new(shared_inbound_budget()));
        let route = Arc::new(route(config));
        let (sender, events) = mpsc::unbounded_channel();
        let next_id = Arc::new(AtomicU64::new(1));
        let sockets = Arc::clone(&registry);
        tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                let (route, sockets) = (Arc::clone(&route), Arc::clone(&sockets));
                let (sender, next_id) = (sender.clone(), Arc::clone(&next_id));
                let service = service_fn(move |mut request: Request<Incoming>| {
                    let answer = answer(
                        &route,
                        &sockets,
                        next_id.fetch_add(1, Ordering::Relaxed),
                        sender.clone(),
                        filter,
                        &mut request,
                    );
                    async move { Ok::<_, Infallible>(answer) }
                });
                tokio::spawn(
                    hyper::server::conn::http1::Builder::new()
                        .serve_connection(TokioIo::new(stream), service)
                        .with_upgrades(),
                );
            }
        });
        TestServer {
            address,
            registry,
            events,
        }
    }

    fn answer(
        route: &WebSocketRoute,
        sockets: &Arc<SocketRegistry>,
        id: u64,
        events: mpsc::UnboundedSender<Event<String>>,
        filter: fn(&Event<String>) -> bool,
        request: &mut Request<Incoming>,
    ) -> Response<Empty<Bytes>> {
        let response = route.handshake(
            request.method(),
            request.version(),
            request.headers(),
            false,
        );
        match response {
            Ok(response) => {
                let accepted = sockets.accept(Accept {
                    id,
                    route,
                    upgrade: hyper::upgrade::on(&mut *request),
                    context: request.uri().path().to_owned(),
                    events: Box::new(move |event| filter(&event) && events.send(event).is_ok()),
                });
                if accepted {
                    return response.map(|()| Empty::new());
                }
                let mut response = Response::new(Empty::new());
                *response.status_mut() = StatusCode::SERVICE_UNAVAILABLE;
                response
            }
            Err(rejection) => {
                let mut response = Response::new(Empty::new());
                *response.status_mut() = rejection.status();
                rejection.apply(response.headers_mut());
                response
            }
        }
    }

    impl TestServer {
        async fn connect(&self) -> WebSocketStream<TcpStream> {
            let request = format!("ws://{}/chat", self.address)
                .into_client_request()
                .unwrap();
            let stream = TcpStream::connect(self.address).await.unwrap();
            client_async(request, stream).await.unwrap().0
        }

        /// A connection past the handshake, for sending arbitrary bytes.
        async fn connect_raw(&self) -> TcpStream {
            let mut stream = TcpStream::connect(self.address).await.unwrap();
            let request = format!(
                "GET /raw HTTP/1.1\r\nHost: {}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\
                 Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: {KEY}\r\n\r\n",
                self.address
            );
            stream.write_all(request.as_bytes()).await.unwrap();
            let mut head = Vec::new();
            while !head.ends_with(b"\r\n\r\n") {
                head.push(stream.read_u8().await.unwrap());
            }
            assert!(head.starts_with(b"HTTP/1.1 101"));
            stream
        }

        async fn next(&mut self) -> Event<String> {
            timeout(Duration::from_secs(5), self.events.recv())
                .await
                .expect("an event in time")
                .unwrap()
        }

        async fn opened(&mut self) -> Arc<Socket> {
            match self.next().await {
                Event::Open { socket, .. } => socket,
                _ => panic!("expected an open event"),
            }
        }

        /// The next event must be the close, and nothing may follow it.
        async fn closed(&mut self, code: u16) -> String {
            let Event::Close {
                code: actual,
                reason,
                ..
            } = self.next().await
            else {
                panic!("expected a close event");
            };
            assert_eq!(actual, code);
            timeout(Duration::from_secs(5), self.registry.drained())
                .await
                .expect("the socket's task ends");
            assert!(self.events.try_recv().is_err());
            reason
        }
    }

    /// A client frame with an all-zero mask, so its payload is readable as is.
    fn frame(first: u8, payload: &[u8]) -> Vec<u8> {
        let mut out = vec![first];
        match payload.len() {
            len @ 0..=125 => out.push(0x80 | len as u8),
            len => {
                out.push(0x80 | 126);
                out.extend_from_slice(&(len as u16).to_be_bytes());
            }
        }
        out.extend_from_slice(&[0; 4]);
        out.extend_from_slice(payload);
        out
    }

    fn close_payload(code: u16, reason: &str) -> Vec<u8> {
        [&code.to_be_bytes(), reason.as_bytes()].concat()
    }

    /// The code of the Close frame that must be the next thing the server sends.
    async fn read_close(stream: &mut TcpStream) -> Option<u16> {
        assert_eq!(stream.read_u8().await.unwrap(), 0x88);
        let mut payload = vec![0; stream.read_u8().await.unwrap() as usize];
        stream.read_exact(&mut payload).await.unwrap();
        payload.first_chunk().map(|code| u16::from_be_bytes(*code))
    }

    #[tokio::test]
    async fn events_arrive_in_order() {
        let mut server = serve(Default::default()).await;
        let mut client = server.connect().await;
        for i in 0..500 {
            client.feed(Message::text(format!("{i}"))).await.unwrap();
        }
        client.feed(Message::binary(vec![0, 255])).await.unwrap();
        client
            .close(Some(CloseFrame {
                code: 4001.into(),
                reason: "bye".into(),
            }))
            .await
            .unwrap();

        let Event::Open { socket, context } = server.next().await else {
            panic!("expected an open event");
        };
        assert_eq!(context, "/chat");
        for i in 0..500 {
            match server.next().await {
                Event::Message { data, .. } => {
                    assert_eq!(data, SocketData::from(i.to_string()));
                }
                _ => panic!("expected message {i}"),
            }
        }
        assert!(matches!(
            server.next().await,
            Event::Message { data: SocketData::Binary(bytes), .. } if bytes[..] == [0, 255]
        ));
        assert_eq!(server.closed(4001).await, "bye");
        assert!(!send(&socket, "late".to_owned()));
        // The server completes the closing handshake.
        assert!(matches!(client.next().await, Some(Ok(Message::Close(_)))));
        assert!(client.next().await.is_none());
    }

    #[test]
    fn close_codes_and_reasons() {
        let request = |code, reason: &str| CloseRequest::new(code, reason.to_owned());
        for code in [1000.0, 1003.0, 1007.0, 1014.0, 3000.0, 4999.0] {
            assert!(request(code, &"x".repeat(123)).is_ok(), "{code}");
        }
        for code in [
            0.0,
            -1.0,
            999.0,
            1004.0,
            1005.0,
            1006.0,
            1015.0,
            2999.0,
            5000.0,
            1000.5,
            66_536.0,
            f64::NAN,
        ] {
            assert!(request(code, "").is_err(), "{code}");
        }
        assert!(request(1000.0, &"x".repeat(124)).is_err());
        assert!(request(1000.0, &"\u{e9}".repeat(62)).is_err());
    }

    #[tokio::test]
    async fn server_sends_then_closes() {
        let mut server = serve(Default::default()).await;
        let mut client = server.connect().await;
        let socket = server.opened().await;
        for i in 0..1000 {
            assert!(send(&socket, i.to_string()));
        }
        assert!(send(&socket, Bytes::from_static(b"\x00\xff")));
        assert!(socket.seal());
        assert!(!socket.seal());
        socket.close(CloseRequest::new(4000.0, "done".to_owned()).unwrap());
        socket.close(CloseRequest::new(1000.0, String::new()).unwrap());
        assert!(!send(&socket, "late".to_owned()));

        for i in 0..1000 {
            assert_eq!(
                client.next().await.unwrap().unwrap(),
                Message::text(i.to_string())
            );
        }
        assert_eq!(
            client.next().await.unwrap().unwrap(),
            Message::binary(vec![0, 255])
        );
        let Message::Close(Some(close)) = client.next().await.unwrap().unwrap() else {
            panic!("expected a close frame");
        };
        assert_eq!(
            (u16::from(close.code), close.reason.as_str()),
            (4000, "done")
        );
        assert!(client.next().await.is_none());
        assert_eq!(server.closed(4000).await, "done");
        assert!(!socket.seal());
    }

    #[tokio::test]
    async fn payload_limit() {
        let mut server = serve(WebSocketConfig {
            max_payload: 1000,
            ..Default::default()
        })
        .await;
        let mut client = server.connect().await;
        server.opened().await;
        client.send(Message::text("x".repeat(1000))).await.unwrap();
        assert!(matches!(server.next().await, Event::Message { .. }));
        client.send(Message::text("x".repeat(1001))).await.unwrap();
        let Message::Close(Some(close)) = client.next().await.unwrap().unwrap() else {
            panic!("expected a close frame");
        };
        assert_eq!(u16::from(close.code), 1009);
        server.closed(1009).await;

        // Fragments count together.
        let mut raw = server.connect_raw().await;
        server.opened().await;
        let half = [b'x'; 600];
        raw.write_all(&[frame(0x01, &half), frame(0x80, &half)].concat())
            .await
            .unwrap();
        assert_eq!(read_close(&mut raw).await, Some(1009));
        drop(raw);
        server.closed(1009).await;

        // The declared length is enough; the server does not wait for 2^62 bytes.
        let mut raw = server.connect_raw().await;
        server.opened().await;
        raw.write_all(&[0x82, 0xff, 0x40, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])
            .await
            .unwrap();
        assert_eq!(read_close(&mut raw).await, Some(1009));
        drop(raw);
        server.closed(1009).await;
    }

    #[tokio::test]
    async fn protocol_violations_and_close_codes() {
        let mut server = serve(Default::default()).await;
        for (bytes, answer, event) in [
            // Unmasked, reserved bits, unknown opcode, stray continuation.
            (vec![0x81, 1, b'a'], Some(1002), 1002),
            (frame(0xc1, b"a"), Some(1002), 1002),
            (frame(0x83, b"a"), Some(1002), 1002),
            (frame(0x80, b"a"), Some(1002), 1002),
            // Fragmented and oversized pings.
            (frame(0x09, b""), Some(1002), 1002),
            (frame(0x89, &[0; 126]), Some(1002), 1002),
            (frame(0x81, &[0xff, 0xfe]), Some(1007), 1007),
            (frame(0x88, b""), None, 1005),
            (frame(0x88, b"\x03"), Some(1002), 1002),
            (frame(0x88, &close_payload(1000, "")), Some(1000), 1000),
            (frame(0x88, &close_payload(4999, "x")), Some(4999), 4999),
            (frame(0x88, &close_payload(0, "")), Some(1002), 1002),
            (frame(0x88, &close_payload(1005, "")), Some(1002), 1002),
            (frame(0x88, &close_payload(1006, "")), Some(1002), 1002),
            (frame(0x88, &close_payload(2500, "")), Some(1002), 1002),
            (frame(0x88, &close_payload(5000, "")), Some(1002), 1002),
            (frame(0x88, b"\x03\xe8\xff"), Some(1007), 1007),
        ] {
            let mut raw = server.connect_raw().await;
            server.opened().await;
            raw.write_all(&bytes).await.unwrap();
            assert_eq!(read_close(&mut raw).await, answer, "{bytes:x?}");
            // The server then closes the connection by itself.
            assert_eq!(raw.read(&mut [0; 16]).await.unwrap(), 0);
            drop(raw);
            server.closed(event).await;
        }
    }

    #[tokio::test]
    async fn abrupt_disconnects_close_once() {
        let mut server = serve(Default::default()).await;
        let client = server.connect().await;
        server.opened().await;
        drop(client);
        server.closed(1006).await;

        // In the middle of a frame, and with a reset instead of an orderly end.
        let mut raw = server.connect_raw().await;
        server.opened().await;
        raw.write_all(&[0x81, 0xfe, 0x01]).await.unwrap();
        drop(raw);
        server.closed(1006).await;
        let raw = server.connect_raw().await;
        let socket = server.opened().await;
        raw.set_zero_linger().unwrap();
        drop(raw);
        server.closed(1006).await;
        assert!(!send(&socket, Bytes::new()));
    }

    #[tokio::test]
    async fn slow_readers_are_disconnected() {
        let mut server = serve(WebSocketConfig {
            max_buffered: 1024 * 1024,
            ..Default::default()
        })
        .await;
        let mut client = server.connect().await;
        let socket = server.opened().await;
        let chunk = Bytes::from(vec![7; 64 * 1024]);
        let mut sent = 0;
        while send(&socket, chunk.clone()) {
            sent += 1;
            assert!(sent < 1000, "the buffer is not bounded");
            tokio::task::yield_now().await;
        }
        assert!(!send(&socket, Bytes::new()));
        // Once it reads again, it finds the reason after what was already on its way.
        let mut received = 0;
        let close = loop {
            match client.next().await.unwrap().unwrap() {
                Message::Binary(_) => received += 1,
                Message::Close(Some(close)) => break close,
                other => panic!("unexpected {other:?}"),
            }
        };
        assert!(received <= sent);
        assert_eq!(u16::from(close.code), 1013);
        assert!(client.next().await.is_none());
        server.closed(1013).await;
    }

    #[tokio::test]
    async fn unprocessed_messages_stop_reading() {
        let mut server = serve(WebSocketConfig {
            max_payload: 64 * 1024,
            // Waiting for the application must not count as the peer's silence.
            idle_timeout: Some(Duration::from_millis(200)),
            ..Default::default()
        })
        .await;
        let client = server.connect().await;
        server.opened().await;
        let (mut sink, mut source) = client.split();
        let total = 40;
        let writer = tokio::spawn(async move {
            for _ in 0..total {
                sink.send(Message::binary(vec![1; 60 * 1024]))
                    .await
                    .unwrap();
            }
            sink
        });
        // Reading as well lets the client answer pings.
        let reader = tokio::spawn(async move { while let Some(Ok(_)) = source.next().await {} });
        sleep(Duration::from_millis(500)).await;
        let mut held = Vec::new();
        while let Ok(event) = server.events.try_recv() {
            assert!(matches!(event, Event::Message { .. }));
            held.push(event);
        }
        assert!((1..=5).contains(&held.len()), "{} messages", held.len());
        let first = held.len();
        held.clear();
        for _ in first..total {
            assert!(matches!(server.next().await, Event::Message { .. }));
        }
        let sink = writer.await.unwrap();
        reader.abort();
        drop((sink, reader.await));
        server.closed(1006).await;
    }

    #[tokio::test]
    async fn idle_peers_are_pinged_then_dropped() {
        let mut server = serve(WebSocketConfig {
            idle_timeout: Some(Duration::from_millis(300)),
            ..Default::default()
        })
        .await;
        // Answers pings while it is polled.
        let mut client = server.connect().await;
        let socket = server.opened().await;
        let polled = timeout(Duration::from_millis(1000), async {
            loop {
                let message = client.next().await.unwrap().unwrap();
                assert!(matches!(message, Message::Ping(_)), "{message:?}");
            }
        });
        assert!(polled.await.is_err());
        assert!(send(&socket, Bytes::new()));
        client.close(None).await.unwrap();
        server.closed(1005).await;

        let started = Instant::now();
        let mut silent = server.connect_raw().await;
        server.opened().await;
        server.closed(1006).await;
        assert!((250..2000).contains(&started.elapsed().as_millis()));
        assert_eq!(silent.read_u8().await.unwrap(), 0x89);
    }

    #[tokio::test]
    async fn shutdown_closes_everything_in_bounded_time() {
        let mut server = serve(Default::default()).await;
        let mut client = server.connect().await;
        let socket = server.opened().await;
        assert!(send(&socket, "last".to_owned()));
        // Never answers the Close frame.
        let _stuck = server.connect_raw().await;
        server.opened().await;
        assert_eq!(server.registry.sockets().len(), 2);

        let registry = Arc::clone(&server.registry);
        let started = Instant::now();
        let shutdown =
            tokio::spawn(async move { registry.shutdown(Duration::from_millis(300)).await });
        assert_eq!(client.next().await.unwrap().unwrap(), Message::text("last"));
        let Message::Close(Some(close)) = client.next().await.unwrap().unwrap() else {
            panic!("expected a close frame");
        };
        assert_eq!(u16::from(close.code), 1001);
        assert!(client.next().await.is_none());
        shutdown.await.unwrap();
        assert!(started.elapsed() < Duration::from_secs(1));
        assert_eq!(server.registry.sockets().len(), 0);
        for _ in 0..2 {
            assert!(matches!(
                server.events.try_recv(),
                Ok(Event::Close { code: 1001, .. })
            ));
        }
        assert!(server.events.try_recv().is_err());

        let request = format!("ws://{}/", server.address);
        let stream = TcpStream::connect(server.address).await.unwrap();
        match client_async(request, stream).await {
            Err(Error::Http(response)) => assert_eq!(response.status(), 503),
            _ => panic!("expected a refusal"),
        }
        assert_eq!(server.registry.sockets().len(), 0);
        // Nothing left to wait for.
        server.registry.shutdown(Duration::from_secs(60)).await;
    }

    #[tokio::test]
    async fn an_upgrade_that_fails_has_no_events() {
        let registry = Arc::new(SocketRegistry::new(shared_inbound_budget()));
        let (sender, mut events) = mpsc::unbounded_channel();
        // A request that did not come from a connection can never be upgraded.
        let accepted = registry.accept(Accept {
            id: 1,
            route: &route(Default::default()),
            upgrade: hyper::upgrade::on(Request::new(())),
            context: (),
            events: Box::new(move |event| sender.send(event).is_ok()),
        });
        assert!(accepted);
        timeout(Duration::from_secs(5), registry.drained())
            .await
            .unwrap();
        assert!(events.recv().await.is_none());
    }

    #[test]
    fn a_secure_connection_requires_an_https_origin() {
        let route = route(Default::default());
        for (origin, secure, expected) in [
            ("https://example.com", true, true),
            ("http://example.com", true, false),
            ("http://example.com", false, true),
        ] {
            let mut headers = upgrade_headers();
            headers.insert("origin", HeaderValue::from_static(origin));
            let result = route.handshake(&Method::GET, Version::HTTP_11, &headers, secure);
            assert_eq!(result.is_ok(), expected, "{origin} {secure}");
        }
    }

    #[tokio::test]
    async fn control_frames_are_limited() {
        let mut server = serve(Default::default()).await;
        let mut raw = server.connect_raw().await;
        server.opened().await;
        let pings = frame(0x89, &[b'x'; 125]).repeat(MAX_CONTROL_FRAMES as usize);
        raw.write_all(&pings).await.unwrap();
        for _ in 0..MAX_CONTROL_FRAMES {
            let mut pong = [0; 127];
            raw.read_exact(&mut pong).await.unwrap();
            assert_eq!(pong[..2], [0x8a, 125]);
        }
        raw.write_all(&pings).await.unwrap();
        drop(raw);
        server.closed(1008).await;
    }

    #[tokio::test]
    async fn arriving_bytes_count_as_activity() {
        let mut server = serve(WebSocketConfig {
            idle_timeout: Some(Duration::from_millis(400)),
            ..Default::default()
        })
        .await;
        let mut raw = server.connect_raw().await;
        server.opened().await;
        let message = frame(0x81, &[b'x'; 1000]);
        for piece in message.chunks(message.len().div_ceil(8)) {
            raw.write_all(piece).await.unwrap();
            sleep(Duration::from_millis(150)).await;
        }
        assert!(matches!(server.next().await, Event::Message { .. }));
    }

    #[tokio::test(start_paused = true)]
    async fn stalled_connections_are_noticed() {
        let elapsed = async |activity: &Activity, idle| {
            let started = Instant::now();
            let _ = timeout(Duration::from_secs(3600), stalled(activity, idle)).await;
            started.elapsed().as_secs()
        };
        assert_eq!(elapsed(&Activity::new(), None).await, 3600);
        let idle = Some(Duration::from_secs(50));
        assert_eq!(elapsed(&Activity::new(), idle).await, 50);

        let activity = Activity::new();
        activity.wrote(false);
        assert_eq!(elapsed(&activity, None).await, 30);
        activity.wrote(true);
        assert_eq!(elapsed(&activity, None).await, 3600);

        let activity = Activity::new();
        let trickle = async {
            loop {
                activity.received();
                sleep(Duration::from_secs(10)).await;
            }
        };
        tokio::select! {
            () = trickle => {}
            seconds = elapsed(&activity, idle) => assert!((300..=350).contains(&seconds), "{seconds}"),
        }
    }

    #[tokio::test]
    async fn a_refused_socket_has_no_events() {
        let mut server = serve_with(Default::default(), |event| {
            !matches!(event, Event::Open { .. })
        })
        .await;
        let mut raw = server.connect_raw().await;
        assert_eq!(read_close(&mut raw).await, Some(1013));
        drop(raw);
        timeout(Duration::from_secs(5), server.registry.drained())
            .await
            .unwrap();
        assert!(server.events.try_recv().is_err());
    }
}
