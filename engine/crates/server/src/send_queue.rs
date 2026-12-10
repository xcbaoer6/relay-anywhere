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
mod tests {
    use super::*;

    #[tokio::test]
    async fn control_jumps_ahead_of_frames() {
        let q = SendQueue::new();
        q.push_frame(vec![1], false);
        q.push_control(vec![2]);
        match q.next().await {
            Some(Outbound::Control(b)) => assert_eq!(b, vec![2]),
            other => panic!("expected control first, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn overflow_enters_awaiting_keyframe_and_drops_all_later_deltas() {
        let q = SendQueue::new();
        for i in 0..MAX_QUEUED_FRAMES {
            assert_eq!(q.push_frame(vec![i as u8], false), FrameOutcome::Queued);
        }
        // First unqueueable delta breaks the chain...
        assert_eq!(
            q.push_frame(vec![9], false),
            FrameOutcome::DroppedNeedsKeyframe
        );
        // ...and every later delta is dropped, never queued behind
        // the break, even as the send task drains the valid prefix.
        assert_eq!(
            q.push_frame(vec![10], false),
            FrameOutcome::DroppedNeedsKeyframe
        );
        assert!(matches!(q.next().await, Some(Outbound::Frame(_))));
        assert_eq!(
            q.push_frame(vec![11], false),
            FrameOutcome::DroppedNeedsKeyframe
        );
        assert_eq!(q.dropped_deltas(), 3);
        // The queued prefix still decodes in order.
        for i in 1..MAX_QUEUED_FRAMES {
            match q.next().await {
                Some(Outbound::Frame(b)) => assert_eq!(b, vec![i as u8]),
                other => panic!("expected queued delta {i}, got {other:?}"),
            }
        }
        // A keyframe re-anchors: deltas flow again.
        assert_eq!(q.push_frame(vec![20], true), FrameOutcome::Queued);
        assert_eq!(q.push_frame(vec![21], false), FrameOutcome::Queued);
    }

    #[tokio::test]
    async fn keyframe_covers_queued_deltas_without_requesting_another() {
        let q = SendQueue::new();
        q.push_frame(vec![1], false);
        q.push_frame(vec![2], false);
        // Covered drops are not chain breaks: no keyframe request.
        // (The old code reported a drop here, and the caller turned
        // it into an encoder restart — the self-exciting loop.)
        assert_eq!(q.push_frame(vec![3], true), FrameOutcome::Queued);
        assert_eq!(q.queued_frames(), 1);
        match q.next().await {
            Some(Outbound::Frame(bytes)) => assert_eq!(bytes, vec![3]),
            other => panic!("expected keyframe, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn keyframes_never_stack_and_queue_stays_bounded() {
        let q = SendQueue::new();
        // Slow viewer: keyframes keep arriving while nothing drains.
        for i in 0..50u8 {
            assert_eq!(q.push_frame(vec![i], true), FrameOutcome::Queued);
            assert_eq!(q.push_frame(vec![100 + i], false), FrameOutcome::Queued);
            assert!(q.queued_frames() <= MAX_QUEUED_FRAMES);
        }
        // Only the newest keyframe (and its delta) survive.
        match q.next().await {
            Some(Outbound::Frame(b)) => assert_eq!(b, vec![49]),
            other => panic!("expected newest keyframe, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn position_is_latest_wins_and_control_is_bounded() {
        let q = SendQueue::new();
        for i in 0..100u8 {
            q.push_position(vec![i]);
        }
        assert_eq!(q.queued_control(), 1);
        match q.next().await {
            Some(Outbound::Control(b)) => assert_eq!(b, vec![99]),
            other => panic!("expected latest position, got {other:?}"),
        }
        for i in 0..(MAX_QUEUED_CONTROL + 50) {
            q.push_control(vec![(i % 251) as u8]);
        }
        assert_eq!(q.queued_control(), MAX_QUEUED_CONTROL);
        // Oldest evicted, newest kept: first out is #50, last is last.
        match q.next().await {
            Some(Outbound::Control(b)) => assert_eq!(b, vec![50]),
            other => panic!("expected oldest surviving control, got {other:?}"),
        }
        let mut last = None;
        q.close();
        while let Some(Outbound::Control(b)) = q.next().await {
            last = Some(b);
        }
        assert_eq!(last, Some(vec![((MAX_QUEUED_CONTROL + 49) % 251) as u8]));
    }

    #[tokio::test]
    async fn next_control_waits_past_frames() {
        let q = SendQueue::new();
        q.push_frame(vec![1], true);
        q.push_position(vec![2]);
        // While a frame pacing-waits, control still gets out.
        match q.next_control().await {
            Some(Outbound::Control(b)) => assert_eq!(b, vec![2]),
            other => panic!("expected position, got {other:?}"),
        }
        q.close();
        assert!(q.next_control().await.is_none());
        // The frame is still there for next().
        assert!(matches!(q.next().await, Some(Outbound::Frame(_))));
    }

    #[test]
    fn pacer_bounds_sustained_rate() {
        let mut p = Pacer::new(100_000);
        let t0 = Instant::now();
        // Burst allowance (64 KB floor) covers the first chunk.
        assert_eq!(p.wait_for(64 * 1024, t0), Duration::ZERO);
        // Next 100 KB at 100 KB/s waits about a second.
        let wait = p.wait_for(100_000, t0);
        assert!(wait > Duration::from_millis(900) && wait < Duration::from_millis(1100));
        // After time passes, tokens refill.
        assert_eq!(p.wait_for(10_000, t0 + Duration::from_secs(3)), Duration::ZERO);
    }
}
