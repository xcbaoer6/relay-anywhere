//! Per-connection congestion statistics: recent-min RTT, the
//! frozen baseline, and decoder-pressure timing. The controller in
//! the parent module decides; this module only remembers and
//! judges one connection at a time.

use super::{
    ABSOLUTE_RTT_CEILING, CLEAN_QUEUEING, CONGESTED_QUEUEING, RECENT_WINDOW, STALE_AFTER,
};
use std::collections::VecDeque;
use std::time::Duration;

#[derive(Debug, Default)]
pub(super) struct ConnStats {
    /// (sample time ms, rtt), pruned to the recent window.
    pub(super) rtt: VecDeque<(u64, Duration)>,
    pub(super) last_sample_ms: Option<u64>,
    /// Lowest RTT ever seen on this connection; falls freely,
    /// rises only via the full-quality re-anchor.
    pub(super) baseline: Option<Duration>,
    pub(super) baseline_since_ms: u64,
    pub(super) decoder_pressure_since_ms: Option<u64>,
}

impl ConnStats {
    pub(super) fn recent_min(&self, now_ms: u64) -> Option<Duration> {
        let floor = now_ms.saturating_sub(RECENT_WINDOW.as_millis() as u64);
        self.rtt
            .iter()
            .filter(|(t, _)| *t >= floor)
            .map(|(_, r)| *r)
            .min()
    }

    pub(super) fn fresh(&self, now_ms: u64) -> bool {
        self.last_sample_ms
            .map(|t| now_ms.saturating_sub(t) <= STALE_AFTER.as_millis() as u64)
            .unwrap_or(false)
    }

    /// Queueing delay against the frozen baseline, when both the
    /// recent window and a baseline exist.
    pub(super) fn queueing(&self, now_ms: u64) -> Option<Duration> {
        let recent = self.recent_min(now_ms)?;
        let baseline = self.baseline?;
        Some(recent.saturating_sub(baseline))
    }

    /// Congested from birth: never seen below the absolute ceiling
    /// and still above it.
    pub(super) fn absolute_congested(&self, now_ms: u64) -> bool {
        match (self.baseline, self.recent_min(now_ms)) {
            (Some(baseline), Some(recent)) => {
                baseline >= ABSOLUTE_RTT_CEILING && recent >= ABSOLUTE_RTT_CEILING
            }
            _ => false,
        }
    }

    pub(super) fn congested(&self, now_ms: u64) -> bool {
        self.queueing(now_ms)
            .map(|q| q > CONGESTED_QUEUEING)
            .unwrap_or(false)
            || self.absolute_congested(now_ms)
    }

    pub(super) fn clean(&self, now_ms: u64) -> bool {
        !self.absolute_congested(now_ms)
            && self
                .queueing(now_ms)
                .map(|q| q < CLEAN_QUEUEING)
                .unwrap_or(false)
    }
}

