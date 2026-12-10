//! Per-connection outbound queue for /stream: latest-wins frame
//! dropping plus token-bucket pacing.
//!
//! Why this exists: the old loop awaited `sink.send()` inline, so a
//! slow viewer (or one big keyframe) blocked reading that viewer's
//! own input — the worse the link, the less you could steer. Now a
//! dedicated send task owns the socket; producers only enqueue.
//! Frames are droppable (a stale delta is worthless and breaks the
//! decode chain anyway, so dropping one requests a keyframe);
//! control-class messages (cursor, notices, ping) are never dropped
//! and jump ahead of queued frames.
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
    /// Cursor shape/position, clipboard notice: small, never dropped.
    Control(Vec<u8>),
    /// One encoded frame message. `keyframe` frames are never
    /// dropped in favour of deltas.
    Frame(Vec<u8>),
}

const MAX_QUEUED_FRAMES: usize = 4;

#[derive(Default)]
struct Inner {
    control: VecDeque<Vec<u8>>,
    frames: VecDeque<(Vec<u8>, bool)>,
    closed: bool,
    dropped_deltas: u64,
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

    pub fn push_control(&self, bytes: Vec<u8>) {
        let mut inner = self.inner.lock().unwrap();
        if inner.closed {
            return;
        }
        inner.control.push_back(bytes);
        drop(inner);
        self.notify.notify_one();
    }

    /// Enqueue a frame. Returns true when a delta had to be dropped
    /// (the caller should request a fresh keyframe, because the
    /// decode chain is broken for this viewer).
    pub fn push_frame(&self, bytes: Vec<u8>, keyframe: bool) -> bool {
        let mut inner = self.inner.lock().unwrap();
        if inner.closed {
            return false;
        }
        let mut dropped = false;
        if keyframe {
            // A keyframe supersedes every queued delta.
            let before = inner.frames.len();
            inner.frames.retain(|(_, k)| *k);
            if inner.frames.len() != before {
                dropped = true;
            }
        }
        while inner.frames.len() >= MAX_QUEUED_FRAMES {
            // Drop the oldest delta; keep keyframes.
            match inner.frames.iter().position(|(_, k)| !*k) {
                Some(pos) => {
                    inner.frames.remove(pos);
                    inner.dropped_deltas += 1;
                    dropped = true;
                }
                None => break,
            }
        }
        if inner.frames.len() < MAX_QUEUED_FRAMES || keyframe {
            inner.frames.push_back((bytes, keyframe));
        } else {
            inner.dropped_deltas += 1;
            dropped = true;
        }
        drop(inner);
        self.notify.notify_one();
        dropped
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

    /// Next message to write, control before frames. None once
    /// closed and drained.
    pub async fn next(&self) -> Option<Outbound> {
        loop {
            {
                let mut inner = self.inner.lock().unwrap();
                if let Some(bytes) = inner.control.pop_front() {
                    return Some(Outbound::Control(bytes));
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
    async fn slow_viewer_drops_deltas_and_reports() {
        let q = SendQueue::new();
        let mut dropped = false;
        for i in 0..10 {
            dropped |= q.push_frame(vec![i], false);
        }
        assert!(dropped);
        assert!(q.dropped_deltas() >= 6);
        // Queue stays bounded.
        q.close();
        let mut count = 0;
        while q.next().await.is_some() {
            count += 1;
        }
        assert!(count <= MAX_QUEUED_FRAMES);
    }

    #[tokio::test]
    async fn keyframe_supersedes_queued_deltas() {
        let q = SendQueue::new();
        q.push_frame(vec![1], false);
        q.push_frame(vec![2], false);
        assert!(q.push_frame(vec![3], true));
        match q.next().await {
            Some(Outbound::Frame(bytes)) => {
                assert_eq!(bytes, vec![3]);
            }
            other => panic!("expected keyframe, got {other:?}"),
        }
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
