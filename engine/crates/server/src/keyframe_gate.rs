//! Keyframe request coalescing and throttling.
//!
//! A keyframe here means restarting ffmpeg, so requests are
//! expensive and must never be honoured at frame rate. Every
//! source of requests — a viewer joining, a viewer reporting a
//! broken decode chain, a slow viewer's queue dropping deltas, a
//! capture retarget — funnels through this gate:
//!
//! - Requests coalesce: while one is pending, more requests add
//!   nothing. One restart serves every waiter.
//! - Restarts are throttled to a minimum interval. A request that
//!   arrives inside the interval stays pending and is honoured
//!   when the interval elapses, so a chronically slow viewer gets
//!   a fresh keyframe every interval instead of driving the
//!   encoder into a restart loop (drop delta -> request ->
//!   restart -> keyframe evicts deltas -> request -> ...).
//!
//! Pure logic over injected millisecond timestamps, unit-testable
//! without threads or an encoder.

/// Minimum spacing between honoured keyframe restarts.
pub const MIN_KEYFRAME_INTERVAL_MS: u64 = 1500;

#[derive(Debug, Default)]
pub struct KeyframeGate {
    pending: bool,
    last_honoured_ms: Option<u64>,
}

impl KeyframeGate {
    pub fn new() -> KeyframeGate {
        KeyframeGate::default()
    }

    /// Record a request. Coalesces with any pending request.
    pub fn request(&mut self) {
        self.pending = true;
    }

    #[cfg(test)]
    pub fn is_pending(&self) -> bool {
        self.pending
    }

    /// True when a pending request would be honoured now. The
    /// capture worker uses this to force a frame through the
    /// static-picture skip exactly when it can become a keyframe,
    /// instead of forcing frames for the whole throttle interval.
    pub fn due(&self, now_ms: u64) -> bool {
        self.pending
            && self
                .last_honoured_ms
                .map(|last| now_ms.saturating_sub(last) >= MIN_KEYFRAME_INTERVAL_MS)
                .unwrap_or(true)
    }

    /// Take the pending request if the throttle interval has
    /// elapsed. Returns true exactly once per honoured restart.
    /// A pending request inside the interval stays pending.
    pub fn take(&mut self, now_ms: u64) -> bool {
        if !self.pending {
            return false;
        }
        if let Some(last) = self.last_honoured_ms {
            if now_ms.saturating_sub(last) < MIN_KEYFRAME_INTERVAL_MS {
                return false;
            }
        }
        self.pending = false;
        self.last_honoured_ms = Some(now_ms);
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn first_request_is_honoured_immediately() {
        let mut g = KeyframeGate::new();
        assert!(!g.take(0));
        g.request();
        assert!(g.is_pending());
        assert!(g.take(0));
        assert!(!g.is_pending());
        assert!(!g.take(10_000));
    }

    #[test]
    fn requests_coalesce_and_throttle_to_the_interval() {
        let mut g = KeyframeGate::new();
        g.request();
        assert!(g.take(1_000));
        // A slow viewer re-requesting every frame for ten seconds
        // gets one restart per interval, not one per request.
        let mut honoured = 0;
        for t in (1_033..11_000).step_by(33) {
            g.request();
            if g.take(t) {
                honoured += 1;
            }
        }
        // 10 s of begging at 30 fps: floor(10000/1500) = 6 restarts.
        assert_eq!(honoured, 6);
    }

    #[test]
    fn pending_request_survives_until_the_interval_elapses() {
        let mut g = KeyframeGate::new();
        g.request();
        assert!(g.take(0));
        g.request();
        assert!(!g.take(MIN_KEYFRAME_INTERVAL_MS - 1));
        assert!(g.is_pending(), "throttled request must not be lost");
        assert!(g.take(MIN_KEYFRAME_INTERVAL_MS));
    }
}
