//! Response bodies written by JavaScript piece by piece.
#![forbid(unsafe_code)]

use std::collections::VecDeque;
use std::io;
use std::pin::Pin;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::task::{Context, Poll, Waker};

use bytes::Bytes;
use hyper::body::{Body, Frame, SizeHint};

use crate::exchange::{Hub, Write};

/// Writers are asked to pause above this many unsent bytes, and to go on below the second value.
const HIGH_WATER: usize = 64 * 1024;
const LOW_WATER: usize = 16 * 1024;

#[derive(Default)]
struct Inner {
    chunks: VecDeque<Bytes>,
    buffered: usize,
    ended: bool,
    aborted: bool,
    /// The connection has let go of the body.
    closed: bool,
    /// JavaScript was told to pause and waits for a drained event.
    paused: bool,
    waker: Option<Waker>,
}

/// Shared by the JavaScript thread, which writes, and the connection, which reads.
#[derive(Default)]
pub struct StreamState(Mutex<Inner>);

impl StreamState {
    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub fn push(&self, chunk: Bytes) -> Write {
        let mut inner = self.lock();
        if inner.closed || inner.ended {
            return Write::Closed;
        }
        // An empty frame would mean nothing, and must not be mistaken for the end.
        if !chunk.is_empty() {
            inner.buffered += chunk.len();
            inner.chunks.push_back(chunk);
        }
        if inner.buffered < HIGH_WATER {
            return Write::Accepted;
        }
        inner.paused = true;
        Write::Full
    }

    pub fn end(&self, abort: bool) {
        let mut inner = self.lock();
        inner.ended = true;
        if abort {
            inner.aborted = true;
            inner.chunks.clear();
        }
    }

    /// Whether the client could be sent something.
    pub fn has_data(&self) -> bool {
        let inner = self.lock();
        inner.ended || !inner.chunks.is_empty()
    }

    pub fn wake(&self) {
        let waker = self.lock().waker.take();
        if let Some(waker) = waker {
            waker.wake();
        }
    }
}

pub struct StreamBody {
    state: Arc<StreamState>,
    hub: Arc<Hub>,
    worker: usize,
    id: u64,
    /// Bytes still owed when the handler declared a Content-Length.
    remaining: Option<u64>,
    finished: bool,
}

impl StreamBody {
    pub fn new(
        state: Arc<StreamState>,
        hub: Arc<Hub>,
        worker: usize,
        id: u64,
        length: Option<u64>,
    ) -> Self {
        Self {
            state,
            hub,
            worker,
            id,
            remaining: length,
            finished: false,
        }
    }

    pub fn state(&self) -> Arc<StreamState> {
        Arc::clone(&self.state)
    }

    fn fail(&mut self, reason: &'static str) -> Poll<Option<io::Result<Frame<Bytes>>>> {
        self.finished = true;
        Poll::Ready(Some(Err(io::Error::other(reason))))
    }
}

impl Body for StreamBody {
    type Data = Bytes;
    type Error = io::Error;

    fn poll_frame(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<io::Result<Frame<Bytes>>>> {
        let this = self.get_mut();
        if this.finished {
            return Poll::Ready(None);
        }
        let mut inner = this.state.lock();
        if inner.aborted {
            drop(inner);
            // An error cuts the connection, so the client cannot take the part it got for the whole.
            return this.fail("the response was aborted");
        }
        let Some(chunk) = inner.chunks.pop_front() else {
            if !inner.ended {
                if !inner
                    .waker
                    .as_ref()
                    .is_some_and(|w| w.will_wake(cx.waker()))
                {
                    inner.waker = Some(cx.waker().clone());
                }
                return Poll::Pending;
            }
            drop(inner);
            if this.remaining.is_some_and(|left| left > 0) {
                return this.fail("the response is shorter than its Content-Length");
            }
            this.finished = true;
            return Poll::Ready(None);
        };
        inner.buffered -= chunk.len();
        let drained = inner.paused && inner.buffered <= LOW_WATER;
        if drained {
            inner.paused = false;
        }
        drop(inner);
        if drained {
            this.hub.stream_drained(this.worker, this.id);
        }
        if let Some(left) = &mut this.remaining {
            match left.checked_sub(chunk.len() as u64) {
                Some(rest) => *left = rest,
                None => return this.fail("the response is longer than its Content-Length"),
            }
        }
        Poll::Ready(Some(Ok(Frame::data(chunk))))
    }

    fn is_end_stream(&self) -> bool {
        self.finished
    }

    fn size_hint(&self) -> SizeHint {
        self.remaining
            .map_or_else(SizeHint::default, SizeHint::with_exact)
    }
}

impl Drop for StreamBody {
    fn drop(&mut self) {
        let mut inner = self.state.lock();
        inner.closed = true;
        let unsent = std::mem::take(&mut inner.chunks);
        let ended = inner.ended;
        drop(inner);
        drop(unsent);
        if !ended {
            self.hub.stream_closed(self.worker, self.id);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use http_body_util::BodyExt;

    fn body(length: Option<u64>) -> (Arc<StreamState>, StreamBody) {
        let state = Arc::new(StreamState::default());
        let hub = Arc::new(Hub::new(1, 1024, Box::new(|| true)));
        let body = StreamBody::new(Arc::clone(&state), hub, 0, 1, length);
        (state, body)
    }

    fn collect(body: StreamBody) -> io::Result<Bytes> {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap();
        runtime.block_on(async { Ok(body.collect().await?.to_bytes()) })
    }

    #[test]
    fn passes_chunks_on() {
        let (state, body) = body(None);
        assert_eq!(state.push(Bytes::from_static(b"ab")), Write::Accepted);
        assert_eq!(state.push(Bytes::new()), Write::Accepted);
        assert_eq!(state.push(Bytes::from_static(b"cd")), Write::Accepted);
        state.end(false);
        assert_eq!(state.push(Bytes::from_static(b"ef")), Write::Closed);
        assert_eq!(collect(body).unwrap(), "abcd");
    }

    #[test]
    fn applies_backpressure_and_reports_closing() {
        let (state, body) = body(None);
        let big = Bytes::from(vec![0; HIGH_WATER]);
        assert_eq!(state.push(big.clone()), Write::Full);
        drop(body);
        assert_eq!(state.push(big), Write::Closed);
        assert!(state.lock().chunks.is_empty());
    }

    #[test]
    fn enforces_the_declared_length() {
        for (sent, ok) in [("abc", true), ("ab", false), ("abcd", false)] {
            let (state, body) = body(Some(3));
            state.push(Bytes::from(sent));
            state.end(false);
            assert_eq!(collect(body).is_ok(), ok, "{sent}");
        }
    }

    #[test]
    fn abort_is_an_error() {
        let (state, body) = body(None);
        state.push(Bytes::from_static(b"partial"));
        state.end(true);
        assert!(collect(body).is_err());
    }
}
