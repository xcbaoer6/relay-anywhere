//! Per-connection outbound queue for /stream: latest-wins frame
//! dropping plus token-bucket pacing.
//!
//! Why this exists: the old loop awaited `sink.send()` inline, so a
//! slow viewer (or one big keyframe) blocked reading that viewer's
//! own input — the worse the link, the less you could steer. Now a
//! dedicated send task owns the socket; producers only enqueue.
//!
//! Queue discipline (every class strictly bounded):
//! - Frames: at most `MAX_QUEUED_FRAMES`. A queued keyframe is
//!   superseded by a newer keyframe, never stacked behind it. The
//!   first delta that cannot be queued breaks this viewer's decode
//!   chain, so the queue enters an awaiting-keyframe state and drops
//!   every further delta until a keyframe lands — sending deltas the
//!   viewer cannot decode only wastes the weak link that caused the
//!   drop. Deltas evicted by an arriving keyframe are *covered* by
//!   that keyframe: they must not trigger a request for another one
//!   (that feedback loop — drop, request, restart, drop — is what
//!   turned one slow viewer into an encoder restart storm).
//! - Control (cursor shape, clipboard notice): reliable FIFO, but
//!   bounded; on overflow the oldest goes, because a stale shape or
//!   notice is worth less than the newest one.
//! - Cursor position: latest-wins single slot. Positions arrive at
//!   pointer speed; only the newest has any value, and an unbounded
//!   backlog of them would bury the frames behind stale coordinates.
//!
//! Pacing smooths frame bursts toward the encoder's peak rate so a
//! keyframe does not fill the router's buffer and delay everything
//! behind it. It gates whole messages (the WebSocket library cannot
//! fragment), which still bounds queue growth on weak links.

use std::collections::VecDeque;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::Notify;

/// Messages the send task writes, in priority order: control first.
#[derive(Debug)]
pub enum Outbound {
    /// Cursor shape/position, clipboard notice: small, reliable.
    Control(Vec<u8>),
    /// One encoded frame message.
    Frame(Vec<u8>),
}

/// What `push_frame` did, so the caller knows whether this viewer
/// now needs a fresh keyframe from the encoder.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FrameOutcome {
    /// Queued (possibly evicting frames a keyframe covers).
    Queued,
    /// A delta was dropped and the decode chain is broken: request
    /// a keyframe. The engine coalesces and throttles requests, so
    /// reporting this on every dropped delta is safe and re-asks if
    /// a keyframe never lands.
    DroppedNeedsKeyframe,
}

const MAX_QUEUED_FRAMES: usize = 4;
const MAX_QUEUED_CONTROL: usize = 32;

#[derive(Default)]
struct Inner {
    control: VecDeque<Vec<u8>>,
    /// Latest cursor position, replaced in place.
    position: Option<Vec<u8>>,
    /// (bytes, keyframe)
    frames: VecDeque<(Vec<u8>, bool)>,
    /// A delta was dropped; drop all further deltas until a
    /// keyframe is queued.
    awaiting_keyframe: bool,
    closed: bool,
    dropped_deltas: u64,
    dropped_control: u64,
}

pub struct SendQueue {
    inner: Mutex<Inner>,
    notify: Notify,
}

pub type SharedSendQueue = Arc<SendQueue>;

impl SendQueue {
    pub fn new() -> SharedSendQueue {
        Arc::new(SendQueue {
            inner: Mutex::new(Inner::default()),
            notify: Notify::new(),
        })
    }

    /// Reliable control (cursor shape, clipboard notice). Bounded:
    /// overflow evicts the oldest queued control message.
    pub fn push_control(&self, bytes: Vec<u8>) {
        let mut inner = self.inner.lock().unwrap();
        if inner.closed {
            return;
        }
        while inner.control.len() >= MAX_QUEUED_CONTROL {
            inner.control.pop_front();
            inner.dropped_control += 1;
        }
        inner.control.push_back(bytes);
        drop(inner);
        self.notify.notify_one();
    }

    /// Cursor position: only the newest is kept.
    pub fn push_position(&self, bytes: Vec<u8>) {
        let mut inner = self.inner.lock().unwrap();
        if inner.closed {
            return;
        }
        inner.position = Some(bytes);
        drop(inner);
        self.notify.notify_one();
    }

    /// Enqueue a frame under the discipline in the module docs.
    pub fn push_frame(&self, bytes: Vec<u8>, keyframe: bool) -> FrameOutcome {
        let mut inner = self.inner.lock().unwrap();
        if inner.closed {
            return FrameOutcome::Queued;
        }
        let outcome = if keyframe {
            // A keyframe supersedes everything queued: older
            // keyframes and every delta (covered, so no new
            // keyframe request). The queue restarts from this
            // frame, which also keeps it strictly bounded.
            inner.dropped_deltas += inner.frames.iter().filter(|(_, k)| !*k).count() as u64;
            inner.frames.clear();
            inner.frames.push_back((bytes, true));
            inner.awaiting_keyframe = false;
            FrameOutcome::Queued
        } else if inner.awaiting_keyframe {
            // Chain already broken; this delta is undecodable for
            // this viewer. Drop it without spending the link.
            inner.dropped_deltas += 1;
            FrameOutcome::DroppedNeedsKeyframe
        } else if inner.frames.len() >= MAX_QUEUED_FRAMES {
            // First unqueueable delta: keep the queued prefix (it
            // still decodes), drop this and everything after it
            // until a keyframe re-anchors the chain.
            inner.dropped_deltas += 1;
            inner.awaiting_keyframe = true;
            FrameOutcome::DroppedNeedsKeyframe
        } else {
            inner.frames.push_back((bytes, false));
            FrameOutcome::Queued
        };
        drop(inner);
        self.notify.notify_one();
        outcome
    }

    pub fn close(&self) {
        let mut inner = self.inner.lock().unwrap();
        inner.closed = true;
        drop(inner);
        self.notify.notify_one();
    }

    #[cfg(test)]
    pub fn dropped_deltas(&self) -> u64 {
        self.inner.lock().unwrap().dropped_deltas
    }

    #[cfg(test)]
    pub fn queued_frames(&self) -> usize {
        self.inner.lock().unwrap().frames.len()
    }

    #[cfg(test)]
    pub fn queued_control(&self) -> usize {
        let inner = self.inner.lock().unwrap();
        inner.control.len() + inner.position.is_some() as usize
    }

    /// Next message to write, control before frames. None once
    /// closed and drained.
    pub async fn next(&self) -> Option<Outbound> {
        loop {
            {
                let mut inner = self.inner.lock().unwrap();
                if let Some(out) = pop_control(&mut inner) {
                    return Some(out);
                }
                if let Some((bytes, _)) = inner.frames.pop_front() {
                    return Some(Outbound::Frame(bytes));
                }
                if inner.closed {
                    return None;
                }
            }
            self.notify.notified().await;
        }
    }

    /// Next control-class message only, for the send task while a
    /// frame is pacing-waiting: control and ping must not queue
    /// behind the pacing delay. None once closed with no control
    /// left (a pacing frame may still be pending with the caller).
    pub async fn next_control(&self) -> Option<Outbound> {
        loop {
            {
                let mut inner = self.inner.lock().unwrap();
                if let Some(out) = pop_control(&mut inner) {
                    return Some(out);
                }
                if inner.closed {
                    return None;
                }
            }
            self.notify.notified().await;
        }
    }
}

/// Reliable control first (a shape must land before the position
/// that references it), then the latest position.
fn pop_control(inner: &mut Inner) -> Option<Outbound> {
    if let Some(bytes) = inner.control.pop_front() {
        return Some(Outbound::Control(bytes));
    }
    inner.position.take().map(Outbound::Control)
}

/// Token bucket pacing frame bytes toward a target rate. Burst
/// allowance lets a single keyframe out without waiting for a whole
/// second of tokens, but sustained output cannot exceed the rate.
pub struct Pacer {
    rate_bytes_per_sec: f64,
    burst_bytes: f64,
    tokens: f64,
    last: Instant,
}

impl Pacer {
    pub fn new(rate_bytes_per_sec: u64) -> Pacer {
        let rate = rate_bytes_per_sec.max(16 * 1024) as f64;
        Pacer {
            rate_bytes_per_sec: rate,
            burst_bytes: (rate / 4.0).max(64.0 * 1024.0),
            tokens: (rate / 4.0).max(64.0 * 1024.0),
            last: Instant::now(),
        }
    }

    pub fn set_rate(&mut self, rate_bytes_per_sec: u64) {
        self.rate_bytes_per_sec = rate_bytes_per_sec.max(16 * 1024) as f64;
        self.burst_bytes = (self.rate_bytes_per_sec / 4.0).max(64.0 * 1024.0);
        self.tokens = self.tokens.min(self.burst_bytes);
    }

    /// How long to wait before sending `bytes` more. Pure accounting
    /// against an injected clock reading so it is unit-testable.
    pub fn wait_for(&mut self, bytes: usize, now: Instant) -> Duration {
        let elapsed = now.duration_since(self.last).as_secs_f64();
        self.last = now;
        self.tokens = (self.tokens + elapsed * self.rate_bytes_per_sec).min(self.burst_bytes);
        if self.tokens >= bytes as f64 {
            self.tokens -= bytes as f64;
            return Duration::ZERO;
        }
        let deficit = bytes as f64 - self.tokens;
        self.tokens = 0.0;
        // Reserve against future refill so back-to-back calls queue
        // behind each other instead of all waiting the same span.
        let wait = deficit / self.rate_bytes_per_sec;
        self.last = now + Duration::from_secs_f64(wait);
        Duration::from_secs_f64(wait)
    }
}

#[cfg(test)]
mod tests;
