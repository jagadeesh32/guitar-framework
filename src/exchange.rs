//! The two queues between the I/O threads and the JavaScript thread.
//!
//! Requests travel in batches: an I/O thread encodes everything that became ready in one turn of
//! its event loop into a [`Batch`] and asks for at most one JavaScript callback while an earlier
//! one is outstanding. Answers travel back through a per-thread list that is emptied by one task,
//! so a burst of answers costs a single thread wakeup.
#![forbid(unsafe_code)]

use std::collections::{HashMap, VecDeque};
use std::hash::{BuildHasherDefault, Hasher};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use bytes::Bytes;
use hyper::http::request::Parts;
use hyper::Response;
use tokio::sync::{oneshot, Notify};

use crate::context::{write_headers, write_params, write_query, Params};
use crate::stream::{StreamBody, StreamState};
use crate::websocket::{CloseRequest, InboundGuard, Socket, SocketData};

pub const MAX_RECORDS: usize = 64;
/// Values JavaScript keeps, such as a path, can keep the text of their whole batch alive,
/// so batches stay small.
const MAX_TEXT: usize = 16 * 1024;
/// Words per record in [`Batch::meta`].
pub const RECORD_WORDS: usize = 10;

/// Answers given while JavaScript is still busy with a batch are announced at its end. A slow
/// handler must not hold back the answers before it, so the I/O thread also looks this often.
const BUSY_POLL: Duration = Duration::from_millis(1);

/// Requests and opened sockets that may wait for JavaScript; more are refused.
const MAX_QUEUED: usize = 65_536;
/// Bytes of their bodies and heads that may wait with them. One body of the largest accepted
/// size always fits.
const MAX_QUEUED_BYTES: usize = 64 * 1024 * 1024;
const RESERVED_HEAD_BYTES: usize = 16 * 1024 * 1024;

/// Longer socket messages get a string of their own, as they would crowd out everything else.
const MAX_INLINE_MESSAGE: usize = 1024;

/// `Number.MAX_SAFE_INTEGER`
const ID_MASK: u64 = (1 << 53) - 1;

const KIND_REQUEST: u32 = 0;
const KIND_STREAM_DRAINED: u32 = 1;
const KIND_STREAM_CLOSED: u32 = 2;
const KIND_SOCKET_OPEN: u32 = 3;
const KIND_SOCKET_MESSAGE: u32 = 4;
const KIND_SOCKET_CLOSE: u32 = 5;
/// A request whose client has left. Its text is still there and must be passed over.
const KIND_SKIPPED: u32 = 6;
const KIND_MASK: u32 = 0xff;
const FLAG_SECURE: u32 = 1 << 8;
/// The record has data that travels outside of the text.
const FLAG_BODY: u32 = 1 << 9;
const FLAG_BINARY: u32 = 1 << 10;
const METHOD_SHIFT: u32 = 16;

/// The position, starting at 1, stands for the method; 0 means that its name is in the text.
/// `lib/native.ts` holds the same list.
const METHODS: [&str; 7] = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"];

pub enum Answer {
    Full(Response<Bytes>),
    Stream(Response<StreamBody>),
}

/// A request waiting for JavaScript. The sender reports whether the client is still there.
pub struct Reply {
    worker: u32,
    sender: oneshot::Sender<Answer>,
}

impl Reply {
    fn is_dead(&self) -> bool {
        self.sender.is_closed()
    }
}

/// Everything about a request that JavaScript gets to see.
pub struct RequestRecord<'a> {
    pub handler_id: u32,
    pub parts: &'a Parts,
    pub ip: &'a str,
    pub secure: bool,
    pub params: &'a Params<'a, 'a>,
    pub body: Bytes,
}

/// Records for JavaScript: fixed-size numbers in `meta`, and all strings joined in `text`.
#[derive(Default)]
pub struct Batch {
    pub text: String,
    /// Per record: kind and flags, handler id, id (low, high), then the lengths of method, path,
    /// ip, params, query and headers in UTF-16 units. Socket messages and closes have one text,
    /// whose length takes the place of the method's; a close has its code as handler id.
    pub meta: Vec<u32>,
    replies: Vec<(u64, Reply)>,
    bodies: VecDeque<Bytes>,
    closed_streams: Vec<u64>,
    /// This batch's share of the hub's queue limits.
    load: Load,
    /// Boxed because most batches have none.
    sockets: Option<Box<SocketChanges>>,
}

#[derive(Default, Clone, Copy)]
struct Load {
    records: usize,
    bytes: usize,
}

#[derive(Default)]
struct SocketChanges {
    opened: Vec<(u64, OpenSocket)>,
    closed: Vec<u64>,
    /// Held until JavaScript has processed the batch.
    guards: Vec<InboundGuard>,
}

fn utf16_len(text: &str) -> u32 {
    let units = if text.is_ascii() {
        text.len()
    } else {
        text.encode_utf16().count()
    };
    units as u32
}

impl Batch {
    fn with_room() -> Self {
        Self {
            text: String::with_capacity(4 * 1024),
            meta: Vec::with_capacity(16 * RECORD_WORDS),
            replies: Vec::with_capacity(16),
            ..Default::default()
        }
    }

    fn is_full(&self) -> bool {
        self.meta.len() >= MAX_RECORDS * RECORD_WORDS || self.text.len() >= MAX_TEXT
    }

    fn push_request(&mut self, id: u64, record: RequestRecord<'_>, reply: Reply) {
        self.push_head(KIND_REQUEST, id, record);
        self.replies.push((id, reply));
    }

    #[inline]
    fn push_head(&mut self, kind: u32, id: u64, record: RequestRecord<'_>) {
        let text = &mut self.text;
        let mut written = text.len();
        // The JSON parts are ASCII, so their byte length is their length in JavaScript.
        let mut section = |text: &String| {
            let length = text.len() - written;
            written = text.len();
            length as u32
        };
        let method = record.parts.method.as_str();
        let method_code = METHODS
            .iter()
            .position(|m| *m == method)
            .map_or(0, |i| i + 1);
        if method_code == 0 {
            text.push_str(method);
        }
        let method_len = section(text);
        let path = record.parts.uri.path();
        text.push_str(path);
        section(text);
        text.push_str(record.ip);
        let ip_len = section(text);
        write_params(text, record.params);
        let params_len = section(text);
        if let Some(query) = record.parts.uri.query() {
            write_query(text, query);
        }
        let query_len = section(text);
        write_headers(text, record.parts);
        let headers_len = section(text);

        let mut flags = kind | (method_code as u32) << METHOD_SHIFT;
        if record.secure {
            flags |= FLAG_SECURE;
        }
        if !record.body.is_empty() {
            flags |= FLAG_BODY;
            self.bodies.push_back(record.body);
        }
        self.meta.extend_from_slice(&[
            flags,
            record.handler_id,
            id as u32,
            (id >> 32) as u32,
            method_len,
            utf16_len(path),
            ip_len,
            params_len,
            query_len,
            headers_len,
        ]);
    }

    fn push_event(&mut self, kind: u32, id: u64) {
        self.push_text_event(kind, id, 0, "");
    }

    fn push_text_event(&mut self, kind: u32, id: u64, number: u32, text: &str) {
        let mut record = [0; RECORD_WORDS];
        record[0] = kind;
        record[1] = number;
        record[2] = id as u32;
        record[3] = (id >> 32) as u32;
        record[4] = utf16_len(text);
        self.meta.extend_from_slice(&record);
        self.text.push_str(text);
    }

    /// Turns requests whose clients have left into skipped records and lets go of their bodies.
    fn drop_departed(&mut self) {
        if !self.replies.iter().any(|(_, reply)| reply.is_dead()) {
            return;
        }
        let mut replies = std::mem::take(&mut self.replies).into_iter();
        let mut bodies = std::mem::take(&mut self.bodies).into_iter();
        for record in self.meta.as_chunks_mut::<RECORD_WORDS>().0 {
            let body = (record[0] & FLAG_BODY != 0)
                .then(|| bodies.next())
                .flatten();
            if record[0] & KIND_MASK == KIND_REQUEST {
                match replies.next() {
                    Some((id, reply)) if !reply.is_dead() => self.replies.push((id, reply)),
                    _ => {
                        record[0] = KIND_SKIPPED;
                        continue;
                    }
                }
            }
            self.bodies.extend(body);
        }
    }

    fn sockets(&mut self) -> &mut SocketChanges {
        self.sockets.get_or_insert_default()
    }

    fn push_message(&mut self, id: u64, data: SocketData) {
        let (kind, body) = match data {
            SocketData::Text(text) if text.len() <= MAX_INLINE_MESSAGE => {
                return self.push_text_event(KIND_SOCKET_MESSAGE, id, 0, &text);
            }
            SocketData::Text(text) => (KIND_SOCKET_MESSAGE | FLAG_BODY, text.into()),
            SocketData::Binary(bytes) => (KIND_SOCKET_MESSAGE | FLAG_BODY | FLAG_BINARY, bytes),
        };
        self.push_event(kind, id);
        self.bodies.push_back(body);
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

enum Action {
    Answer(oneshot::Sender<Answer>, Answer),
    /// Data was queued on a stream.
    Resume(Arc<StreamState>),
    SocketSend(Arc<Socket>, SocketData),
    SocketClose(Arc<Socket>, CloseRequest),
}

/// The queues of one I/O thread.
#[derive(Default)]
struct Worker {
    outbound: Mutex<Vec<Batch>>,
    inbound: Mutex<Vec<Action>>,
    notify: Notify,
    /// The thread looks at `inbound` every [`BUSY_POLL`], so announcing actions can wait.
    polling: AtomicBool,
}

#[derive(Default)]
struct Inbox {
    batches: VecDeque<Batch>,
    /// A JavaScript callback is on its way or running and will look at `batches` again.
    scheduled: bool,
    closed: bool,
}

/// Asks for one callback on the JavaScript thread; false if there can be none any more.
pub type Wake = Box<dyn Fn() -> bool + Send + Sync>;

pub struct Hub {
    workers: Vec<Worker>,
    inbox: Mutex<Inbox>,
    /// JavaScript is, or is about to be, working on a batch.
    busy: AtomicBool,
    wake: Mutex<Option<Wake>>,
    next_id: AtomicU64,
    /// Requests and opened sockets that JavaScript has not taken yet, and their bytes.
    queued: AtomicUsize,
    queued_bytes: AtomicUsize,
    max_queued_bytes: usize,
}

impl Hub {
    /// `body_limit` is the size of the largest request body there can be.
    pub fn new(workers: usize, body_limit: usize, wake: Wake) -> Self {
        Self {
            workers: (0..workers).map(|_| Worker::default()).collect(),
            inbox: Mutex::default(),
            busy: AtomicBool::new(false),
            wake: Mutex::new(Some(wake)),
            next_id: AtomicU64::new(1),
            queued: AtomicUsize::new(0),
            queued_bytes: AtomicUsize::new(0),
            max_queued_bytes: MAX_QUEUED_BYTES.max(body_limit.saturating_add(RESERVED_HEAD_BYTES)),
        }
    }

    pub fn workers(&self) -> usize {
        self.workers.len()
    }

    // ----- I/O threads -----

    pub fn next_id(&self) -> u64 {
        self.next_id.fetch_add(1, Ordering::Relaxed) & ID_MASK
    }

    /// Whether JavaScript is too far behind to take on anything new.
    pub fn is_overloaded(&self) -> bool {
        self.queued.load(Ordering::Relaxed) >= MAX_QUEUED
            || self.queued_bytes.load(Ordering::Relaxed) >= self.max_queued_bytes
    }

    /// Claims room for a body, or only checks if there is none. Records and text are counted when
    /// their batch is delivered, which is within the same turn of the event loop: counters that
    /// two threads share are too slow to touch for every request.
    fn reserve(&self, body: usize) -> bool {
        if self.is_overloaded() {
            return false;
        }
        if body == 0 {
            return true;
        }
        let queued = self.queued_bytes.fetch_add(body, Ordering::Relaxed);
        if queued.saturating_add(body) <= self.max_queued_bytes {
            return true;
        }
        self.queued_bytes.fetch_sub(body, Ordering::Relaxed);
        false
    }

    fn unload(&self, load: Load) {
        self.queued.fetch_sub(load.records, Ordering::Relaxed);
        self.queued_bytes.fetch_sub(load.bytes, Ordering::Relaxed);
    }

    /// Queues a request; `None` if too much is waiting already. The receiver fails when nobody
    /// can answer any more; dropping it tells JavaScript that the client is gone.
    pub fn request(
        &self,
        worker: usize,
        record: RequestRecord<'_>,
    ) -> Option<oneshot::Receiver<Answer>> {
        let bytes = record.body.len();
        if !self.reserve(bytes) {
            return None;
        }
        let id = self.next_id();
        let (sender, receiver) = oneshot::channel();
        let reply = Reply {
            worker: worker as u32,
            sender,
        };
        self.enqueue(worker, |batch| {
            batch.load.records += 1;
            batch.load.bytes += bytes;
            batch.push_request(id, record, reply);
        });
        Some(receiver)
    }

    pub fn stream_drained(&self, worker: usize, id: u64) {
        self.enqueue(worker, |batch| batch.push_event(KIND_STREAM_DRAINED, id));
    }

    pub fn stream_closed(&self, worker: usize, id: u64) {
        self.enqueue(worker, |batch| {
            batch.push_event(KIND_STREAM_CLOSED, id);
            batch.closed_streams.push(id);
        });
    }

    /// Returns false if too much is waiting already. Once a socket was announced, its close is
    /// too, however much is waiting: that is at most one record per socket.
    pub fn socket_opened(
        &self,
        worker: usize,
        id: u64,
        record: RequestRecord<'_>,
        state: Arc<Socket>,
    ) -> bool {
        if !self.reserve(0) {
            return false;
        }
        let socket = OpenSocket {
            worker: worker as u32,
            state,
        };
        self.enqueue(worker, |batch| {
            batch.load.records += 1;
            batch.push_head(KIND_SOCKET_OPEN, id, record);
            batch.sockets().opened.push((id, socket));
        });
        true
    }

    pub fn socket_message(&self, worker: usize, id: u64, data: SocketData, guard: InboundGuard) {
        self.enqueue(worker, |batch| {
            batch.push_message(id, data);
            batch.sockets().guards.push(guard);
        });
    }

    pub fn socket_closed(&self, worker: usize, id: u64, code: u16, reason: &str) {
        self.enqueue(worker, |batch| {
            batch.push_text_event(KIND_SOCKET_CLOSE, id, code.into(), reason);
            batch.sockets().closed.push(id);
        });
    }

    fn enqueue(&self, worker: usize, push: impl FnOnce(&mut Batch)) {
        let worker = &self.workers[worker];
        let mut batches = lock(&worker.outbound);
        let first = batches.is_empty();
        match batches.last_mut() {
            Some(batch) if !batch.is_full() => push(batch),
            _ => {
                let mut batch = Batch::with_room();
                push(&mut batch);
                batches.push(batch);
            }
        }
        drop(batches);
        if first {
            // The courier runs after the tasks that are ready already, which fills the batch.
            worker.notify.notify_one();
        }
    }

    /// Moves batches and answers between this I/O thread and JavaScript, forever.
    pub async fn run_courier(&self, index: usize) {
        let worker = &self.workers[index];
        let mut actions = Vec::new();
        loop {
            let busy = self.busy.load(Ordering::Acquire);
            worker.polling.store(busy, Ordering::Release);
            // An answer queued before `polling` was cleared was announced by the end of the drain.
            if busy {
                let _ = tokio::time::timeout(BUSY_POLL, worker.notify.notified()).await;
            } else {
                worker.notify.notified().await;
            }
            self.perform(index, &mut actions);
            self.deliver(index);
        }
    }

    fn perform(&self, index: usize, actions: &mut Vec<Action>) {
        std::mem::swap(actions, &mut *lock(&self.workers[index].inbound));
        for action in actions.drain(..) {
            match action {
                // Fails when the client has left, which nobody needs to hear about.
                Action::Answer(sender, answer) => drop(sender.send(answer)),
                Action::Resume(stream) => stream.wake(),
                Action::SocketSend(socket, data) => socket.push(data),
                Action::SocketClose(socket, request) => socket.close(request),
            }
        }
    }

    /// Carries out everything JavaScript has asked for so far. A shutdown does this first, so
    /// that messages sent right before it still reach their sockets.
    pub fn catch_up(&self, index: usize) {
        self.perform(index, &mut Vec::new());
    }

    /// Hands this thread's batches to JavaScript.
    pub fn deliver(&self, index: usize) {
        let mut batches = lock(&self.workers[index].outbound);
        if batches.is_empty() {
            return;
        }
        let mut ready = std::mem::take(&mut *batches);
        drop(batches);
        let mut added = Load::default();
        for batch in &mut ready {
            batch.load.bytes += batch.text.len();
            added.records += batch.load.records;
            added.bytes += batch.text.len();
        }
        self.queued.fetch_add(added.records, Ordering::Relaxed);
        self.queued_bytes.fetch_add(added.bytes, Ordering::Relaxed);
        let mut inbox = lock(&self.inbox);
        if inbox.closed {
            return;
        }
        inbox.batches.extend(ready);
        let schedule = !inbox.scheduled;
        inbox.scheduled = true;
        self.busy.store(true, Ordering::Release);
        drop(inbox);
        if schedule {
            self.schedule();
        }
    }

    fn schedule(&self) {
        let scheduled = lock(&self.wake).as_ref().is_some_and(|wake| wake());
        if !scheduled {
            // Dropping the batches drops their reply senders, which ends the requests.
            let mut inbox = lock(&self.inbox);
            inbox.closed = true;
            let batches = std::mem::take(&mut inbox.batches);
            self.busy.store(false, Ordering::Release);
            drop(inbox);
            drop(batches);
        }
    }

    /// Releases the JavaScript callback, which would otherwise keep the process alive.
    pub fn release(&self) {
        let wake = lock(&self.wake).take();
        drop(wake);
    }

    // ----- JavaScript thread -----

    /// The next batch. `None` ends the drain: later requests schedule a new callback.
    fn take(&self) -> Option<Batch> {
        let mut inbox = lock(&self.inbox);
        let batch = inbox.batches.pop_front();
        if batch.is_none() {
            inbox.scheduled = false;
        }
        batch
    }

    fn end_drain(&self) {
        let inbox = lock(&self.inbox);
        if !inbox.scheduled {
            self.busy.store(false, Ordering::Release);
        }
    }

    fn act(&self, worker: u32, action: Action) {
        lock(&self.workers[worker as usize].inbound).push(action);
    }
}

/// Request ids are sequential, so spreading their bits is all the hashing needed.
#[derive(Default)]
pub struct IdHasher(u64);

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

type IdMap<T> = HashMap<u64, T, BuildHasherDefault<IdHasher>>;

struct OpenStream {
    worker: u32,
    state: Arc<StreamState>,
}

struct OpenSocket {
    worker: u32,
    state: Arc<Socket>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Write {
    /// The client is gone.
    Closed,
    Accepted,
    /// Accepted, but the client is slow: a drained event follows.
    Full,
}

const MIN_PURGE: usize = 1024;

/// The JavaScript thread's side. It belongs to that thread alone, so it needs no locks.
pub struct Desk {
    hub: Arc<Hub>,
    waiting: IdMap<Reply>,
    purge_at: usize,
    streams: IdMap<OpenStream>,
    sockets: IdMap<OpenSocket>,
    /// Belongs to the socket messages of the current batch.
    guards: Vec<InboundGuard>,
    bodies: VecDeque<Bytes>,
    /// Inside a drain: answers are announced together.
    draining: bool,
    /// Workers with unannounced actions.
    dirty: Vec<bool>,
}

impl Desk {
    pub fn new(hub: Arc<Hub>) -> Self {
        Self {
            waiting: IdMap::default(),
            purge_at: MIN_PURGE,
            streams: IdMap::default(),
            sockets: IdMap::default(),
            guards: Vec::new(),
            bodies: VecDeque::new(),
            draining: false,
            dirty: vec![false; hub.workers()],
            hub,
        }
    }

    /// Announces the answers so far and returns the next batch, if any.
    pub fn take(&mut self) -> Option<Batch> {
        self.draining = true;
        self.guards.clear();
        self.announce();
        let mut batch = self.hub.take()?;
        self.hub.unload(batch.load);
        batch.drop_departed();
        for id in batch.closed_streams.drain(..) {
            self.streams.remove(&id);
        }
        if let Some(changes) = batch.sockets.take() {
            self.sockets.extend(changes.opened);
            for id in &changes.closed {
                self.sockets.remove(id);
            }
            self.guards = changes.guards;
        }
        if self.waiting.len() >= self.purge_at {
            // Handlers that never answer leave entries behind whose clients are long gone.
            self.waiting.retain(|_, reply| !reply.is_dead());
            self.purge_at = MIN_PURGE.max(self.waiting.len() * 2);
        }
        self.waiting.extend(batch.replies.drain(..));
        self.bodies = std::mem::take(&mut batch.bodies);
        Some(batch)
    }

    /// Gives up on a batch that JavaScript could not read. Its requests get a 503 and its
    /// sockets are closed.
    pub fn abandon(&mut self, meta: &[u32]) {
        for record in meta.as_chunks::<RECORD_WORDS>().0 {
            let id = u64::from(record[2]) | u64::from(record[3]) << 32;
            match record[0] & KIND_MASK {
                KIND_REQUEST => drop(self.waiting.remove(&id)),
                KIND_SOCKET_OPEN | KIND_SOCKET_MESSAGE => {
                    self.close_socket(id, CloseRequest::internal_error());
                }
                _ => {}
            }
        }
        self.bodies.clear();
    }

    pub fn take_body(&mut self) -> Option<Bytes> {
        self.bodies.pop_front()
    }

    /// The drain goes on later, so that other JavaScript work gets its turn.
    pub fn pause(&mut self) {
        self.guards.clear();
        self.announce();
    }

    pub fn end_drain(&mut self) {
        self.draining = false;
        self.hub.end_drain();
        self.announce();
    }

    fn announce(&mut self) {
        for (worker, dirty) in self.hub.workers.iter().zip(&mut self.dirty) {
            if std::mem::take(dirty) {
                worker.notify.notify_one();
            }
        }
    }

    fn act(&mut self, worker: u32, action: Action) {
        self.hub.act(worker, action);
        let queues = &self.hub.workers[worker as usize];
        if self.draining && queues.polling.load(Ordering::Acquire) {
            self.dirty[worker as usize] = true;
        } else {
            queues.notify.notify_one();
        }
    }

    /// Returns false when the client is gone or the request timed out.
    pub fn answer(&mut self, id: u64, response: Response<Bytes>) -> bool {
        let Some(reply) = self.waiting.remove(&id) else {
            return false;
        };
        if reply.is_dead() {
            return false;
        }
        self.act(
            reply.worker,
            Action::Answer(reply.sender, Answer::Full(response)),
        );
        true
    }

    /// Answers with a body that is still to be written. `length` is its declared size.
    pub fn start_stream(&mut self, id: u64, response: Response<()>, length: Option<u64>) -> bool {
        let Some(reply) = self.waiting.remove(&id) else {
            return false;
        };
        if reply.is_dead() {
            return false;
        }
        let state = Arc::new(StreamState::default());
        let hub = Arc::clone(&self.hub);
        let body = StreamBody::new(Arc::clone(&state), hub, reply.worker as usize, id, length);
        let stream = OpenStream {
            worker: reply.worker,
            state,
        };
        self.streams.insert(id, stream);
        let answer = Answer::Stream(response.map(|()| body));
        self.act(reply.worker, Action::Answer(reply.sender, answer));
        true
    }

    pub fn write_stream(&mut self, id: u64, chunk: Bytes) -> Write {
        let Some(stream) = self.streams.get(&id) else {
            return Write::Closed;
        };
        let (worker, state) = (stream.worker, Arc::clone(&stream.state));
        let outcome = state.push(chunk);
        if outcome != Write::Closed {
            self.act(worker, Action::Resume(state));
        }
        outcome
    }

    pub fn end_stream(&mut self, id: u64, abort: bool) {
        if let Some(OpenStream { worker, state }) = self.streams.remove(&id) {
            state.end(abort);
            self.act(worker, Action::Resume(state));
        }
    }

    /// Returns false when the socket is closed, or was closed now because its peer is too slow.
    pub fn send_to_socket(&mut self, id: u64, data: SocketData) -> bool {
        let Some(socket) = self.sockets.get(&id) else {
            return false;
        };
        if !socket.state.reserve(&data) {
            return false;
        }
        // The socket's own thread queues it, so many messages cost one wakeup.
        let (worker, state) = (socket.worker, Arc::clone(&socket.state));
        self.act(worker, Action::SocketSend(state, data));
        true
    }

    pub fn close_socket(&mut self, id: u64, request: CloseRequest) {
        let Some(socket) = self.sockets.get(&id) else {
            return;
        };
        if socket.state.seal() {
            let (worker, state) = (socket.worker, Arc::clone(&socket.state));
            self.act(worker, Action::SocketClose(state, request));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use hyper::Request;
    use std::sync::atomic::AtomicUsize;

    struct Fixture {
        hub: Arc<Hub>,
        desk: Desk,
        wakes: Arc<AtomicUsize>,
    }

    fn fixture() -> Fixture {
        let wakes = Arc::new(AtomicUsize::new(0));
        let counter = Arc::clone(&wakes);
        let hub = Arc::new(Hub::new(
            1,
            1024,
            Box::new(move || {
                counter.fetch_add(1, Ordering::SeqCst);
                true
            }),
        ));
        Fixture {
            desk: Desk::new(Arc::clone(&hub)),
            hub,
            wakes,
        }
    }

    fn request(hub: &Hub, uri: &str, body: &'static [u8]) -> oneshot::Receiver<Answer> {
        let (parts, ()) = Request::builder().uri(uri).body(()).unwrap().into_parts();
        let record = RequestRecord {
            handler_id: 7,
            parts: &parts,
            ip: "10.0.0.1",
            secure: true,
            params: &Vec::new(),
            body: Bytes::from_static(body),
        };
        hub.request(0, record).expect("the queue has room")
    }

    fn id_of(batch: &Batch, record: usize) -> u64 {
        let at = record * RECORD_WORDS;
        u64::from(batch.meta[at + 2]) | u64::from(batch.meta[at + 3]) << 32
    }

    #[test]
    fn encodes_requests() {
        let mut f = fixture();
        let _receiver = request(&f.hub, "/caf\u{e9}?a=1", b"xyz");
        f.hub.deliver(0);
        let batch = f.desk.take().unwrap();
        assert_eq!(batch.text, "/caf\u{e9}10.0.0.1{\"a\":\"1\"}{}");
        assert_eq!(
            batch.meta,
            [
                FLAG_SECURE | FLAG_BODY | 1 << METHOD_SHIFT,
                7,
                1,
                0,
                0,
                5,
                8,
                0,
                9,
                2
            ]
        );
        assert_eq!(f.desk.take_body().as_deref(), Some(&b"xyz"[..]));
        assert_eq!(f.desk.take_body(), None);
    }

    #[test]
    fn one_wakeup_per_drain_and_none_lost() {
        let mut f = fixture();
        let wakes = |f: &Fixture| f.wakes.load(Ordering::SeqCst);
        let mut receivers = vec![request(&f.hub, "/", b"")];
        f.hub.deliver(0);
        receivers.push(request(&f.hub, "/", b""));
        f.hub.deliver(0);
        assert_eq!(wakes(&f), 1);
        assert!(f.desk.take().is_some());
        // Arrives during the drain, which has not seen the end of the queue yet.
        receivers.push(request(&f.hub, "/", b""));
        f.hub.deliver(0);
        assert_eq!(wakes(&f), 1);
        assert!(f.desk.take().is_some());
        assert!(f.desk.take().is_some());
        assert!(f.desk.take().is_none());
        // After the end was seen, a new callback is needed, and `busy` must survive the old drain.
        receivers.push(request(&f.hub, "/", b""));
        f.hub.deliver(0);
        assert_eq!(wakes(&f), 2);
        f.desk.end_drain();
        assert!(f.hub.busy.load(Ordering::SeqCst));
        assert!(f.desk.take().is_some());
        assert!(f.desk.take().is_none());
        f.desk.end_drain();
        assert!(!f.hub.busy.load(Ordering::SeqCst));
    }

    #[test]
    fn batches_are_bounded() {
        let mut f = fixture();
        let receivers: Vec<_> = (0..200).map(|_| request(&f.hub, "/", b"")).collect();
        f.hub.deliver(0);
        let mut records = 0;
        while let Some(batch) = f.desk.take() {
            assert!(batch.meta.len() <= MAX_RECORDS * RECORD_WORDS);
            records += batch.meta.len() / RECORD_WORDS;
        }
        assert_eq!(records, receivers.len());
        let long = format!("/{}", "x".repeat(MAX_TEXT));
        let _receivers = [request(&f.hub, &long, b""), request(&f.hub, "/", b"")];
        f.hub.deliver(0);
        assert_eq!(f.desk.take().unwrap().meta.len(), RECORD_WORDS);
        assert_eq!(f.desk.take().unwrap().meta.len(), RECORD_WORDS);
    }

    #[test]
    fn answers_only_waiting_requests() {
        let mut f = fixture();
        let gone = request(&f.hub, "/", b"");
        let _here = request(&f.hub, "/", b"");
        f.hub.deliver(0);
        drop(gone);
        let batch = f.desk.take().unwrap();
        let ok = || Response::new(Bytes::new());
        assert!(!f.desk.answer(id_of(&batch, 0), ok()));
        assert!(f.desk.answer(id_of(&batch, 1), ok()));
        assert!(!f.desk.answer(id_of(&batch, 1), ok()));
        assert!(!f.desk.answer(12_345, ok()));
        assert!(f.desk.waiting.is_empty());
    }

    #[test]
    fn socket_messages_are_encoded_in_order() {
        let mut f = fixture();
        let budget = Arc::new(tokio::sync::Semaphore::new(6));
        let message = |data: SocketData| {
            let permit = || Arc::clone(&budget).try_acquire_owned().unwrap();
            f.hub
                .socket_message(0, 5, data, InboundGuard::new([permit(), permit()]));
        };
        let long = "\u{e9}".repeat(MAX_INLINE_MESSAGE);
        message("caf\u{e9}".to_owned().into());
        message(long.clone().into());
        message(Bytes::from_static(b"\xff").into());
        f.hub.socket_closed(0, 5, 4000, "bye");
        f.hub.deliver(0);
        let batch = f.desk.take().unwrap();
        assert_eq!(batch.text, "caf\u{e9}bye");
        let field = |at: usize| -> Vec<u32> {
            let records = batch.meta.chunks(RECORD_WORDS);
            records.map(|record| record[at]).collect()
        };
        let message = KIND_SOCKET_MESSAGE;
        assert_eq!(
            field(0),
            [
                message,
                message | FLAG_BODY,
                message | FLAG_BODY | FLAG_BINARY,
                KIND_SOCKET_CLOSE
            ]
        );
        assert_eq!(field(1), [0, 0, 0, 4000]);
        assert_eq!(field(2), [5; 4]);
        assert_eq!(field(4), [4, 0, 0, 3]);
        assert_eq!(f.desk.take_body().as_deref(), Some(long.as_bytes()));
        assert_eq!(f.desk.take_body().as_deref(), Some(&b"\xff"[..]));
        // The sender may only go on once JavaScript is done with the batch.
        assert_eq!(budget.available_permits(), 0);
        assert!(f.desk.take().is_none());
        assert_eq!(budget.available_permits(), 6);
    }

    #[test]
    fn requests_of_departed_clients_are_skipped() {
        let mut f = fixture();
        let gone = request(&f.hub, "/gone", b"first");
        let _here = request(&f.hub, "/here", b"second");
        let _bodiless = request(&f.hub, "/plain", b"");
        drop(gone);
        f.hub.deliver(0);
        let batch = f.desk.take().unwrap();
        let kinds: Vec<u32> = batch
            .meta
            .chunks(RECORD_WORDS)
            .map(|record| record[0] & (KIND_MASK | FLAG_BODY))
            .collect();
        assert_eq!(
            kinds,
            [KIND_SKIPPED, KIND_REQUEST | FLAG_BODY, KIND_REQUEST]
        );
        // The text stays, so the lengths must as well.
        let lengths: u32 = batch
            .meta
            .chunks(RECORD_WORDS)
            .flat_map(|record| &record[4..])
            .sum();
        assert_eq!(lengths as usize, batch.text.len());
        assert_eq!(f.desk.take_body().as_deref(), Some(&b"second"[..]));
        assert_eq!(f.desk.take_body(), None);
        let answer = |id| Response::new(Bytes::from(format!("{id}")));
        assert!(!f.desk.answer(id_of(&batch, 0), answer(0)));
        assert!(f.desk.answer(id_of(&batch, 1), answer(1)));
        assert!(f.desk.answer(id_of(&batch, 2), answer(2)));
    }

    #[test]
    fn the_queue_is_bounded() {
        static BODY: [u8; 1024 * 1024] = [0; 1024 * 1024];
        let mut f = fixture();
        let (parts, ()) = Request::new(()).into_parts();
        let send = |hub: &Hub, body: &'static [u8]| {
            let record = RequestRecord {
                handler_id: 7,
                parts: &parts,
                ip: "10.0.0.1",
                secure: true,
                params: &Vec::new(),
                body: Bytes::from_static(body),
            };
            let accepted = hub.request(0, record);
            hub.deliver(0);
            accepted
        };
        // Clients that leave at once must not make room for more.
        let accepted = (0..200).filter(|_| send(&f.hub, &BODY).is_some()).count();
        assert!((60..=64).contains(&accepted), "{accepted}");
        while f.desk.take().is_some() {}
        let accepted = (0..MAX_QUEUED * 2)
            .filter(|_| send(&f.hub, b"").is_some())
            .count();
        assert!(accepted <= MAX_QUEUED);
        assert!(f.hub.is_overloaded());
        while f.desk.take().is_some() {}
        assert_eq!(f.hub.queued.load(Ordering::Relaxed), 0);
        assert_eq!(f.hub.queued_bytes.load(Ordering::Relaxed), 0);
        assert!(send(&f.hub, &BODY).is_some());
    }

    #[test]
    fn unanswered_requests_do_not_leak() {
        let mut f = fixture();
        for _ in 0..MIN_PURGE * 5 {
            drop(request(&f.hub, "/", b""));
            f.hub.deliver(0);
            while f.desk.take().is_some() {}
        }
        assert!(f.desk.waiting.len() <= MIN_PURGE);
    }

    #[test]
    fn requests_end_when_javascript_is_gone() {
        let hub = Hub::new(1, 1024, Box::new(|| false));
        let mut receiver = request(&hub, "/", b"");
        hub.deliver(0);
        assert!(matches!(
            receiver.try_recv(),
            Err(oneshot::error::TryRecvError::Closed)
        ));
        let mut receiver = request(&hub, "/", b"");
        hub.deliver(0);
        assert!(receiver.try_recv().is_err());
        assert!(lock(&hub.inbox).batches.is_empty());
    }

    /// An I/O thread and a "JavaScript" thread exchange requests as fast as they can.
    #[test]
    fn no_wakeup_is_lost_between_threads() {
        const TASKS: usize = 32;
        const ROUNDS: usize = 2_000;
        let (wake, woken) = std::sync::mpsc::channel();
        let hub = Arc::new(Hub::new(1, 1024, Box::new(move || wake.send(()).is_ok())));
        let io_hub = Arc::clone(&hub);
        let io = std::thread::spawn(move || {
            let runtime = tokio::runtime::Builder::new_current_thread()
                .enable_time()
                .build()
                .unwrap();
            runtime.block_on(async {
                let courier = Arc::clone(&io_hub);
                tokio::spawn(async move { courier.run_courier(0).await });
                let mut tasks = tokio::task::JoinSet::new();
                for _ in 0..TASKS {
                    let hub = Arc::clone(&io_hub);
                    tasks.spawn(async move {
                        for _ in 0..ROUNDS {
                            let answer = request(&hub, "/", b"");
                            let answer = tokio::time::timeout(Duration::from_secs(10), answer);
                            assert!(answer.await.expect("lost wakeup").is_ok());
                        }
                    });
                }
                while let Some(result) = tasks.join_next().await {
                    result.unwrap();
                }
            });
            io_hub.release();
        });
        let mut desk = Desk::new(hub);
        let mut late = Vec::new();
        while woken.recv().is_ok() {
            while let Some(batch) = desk.take() {
                for record in 0..batch.meta.len() / RECORD_WORDS {
                    let id = id_of(&batch, record);
                    if id.is_multiple_of(3) {
                        late.push(id);
                    } else {
                        assert!(desk.answer(id, Response::new(Bytes::new())));
                    }
                }
            }
            desk.end_drain();
            for id in late.drain(..) {
                assert!(desk.answer(id, Response::new(Bytes::new())));
            }
        }
        io.join().unwrap();
    }
}
