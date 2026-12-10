//! Congestion adaptation: turns viewer telemetry (WebSocket ping RTT
//! and per-frame decode-wait acks) into encoder ladder steps.
//!
//! Signal discipline borrowed from uulan: congestion is judged by the
//! *minimum* RTT in a recent window against a baseline, never by
//! averages or spikes. A link that is truly queueing slows even its
//! fastest probe; a Wi-Fi hiccup only slows some probes and the
//! minimum does not move, so it must not cost picture quality.
//!
//! Statistics are per connection and the decision follows the
//! *worst* connection: one encoder feeds every viewer, so a slow
//! viewer's queueing must not be masked by a fast viewer's clean
//! probes (mixed samples taking a global minimum did exactly that),
//! and one viewer's decoder pressure must not be cleared by
//! another's healthy acks. Upgrades require every live connection
//! clean for a sustained window. When the last viewer leaves, the
//! ladder resets to full quality — the next viewer must not inherit
//! a stranger's bad network.
//!
//! Baseline discipline: each connection's baseline is the lowest
//! RTT it has ever shown, and it only ever falls while the ladder
//! is downgraded. A windowed baseline that includes recent samples
//! poisons itself under sustained congestion (after the window
//! fills with queued probes, queueing reads as zero and the ladder
//! climbs back into the congestion, oscillating). The baseline may
//! re-anchor upward only at full quality after a long age, where a
//! sustained queue would already have forced a downgrade — so what
//! remains is a genuinely changed route, not congestion. The known
//! trade-off: a route that permanently lengthens while downgraded
//! keeps quality low until the viewer reconnects; that is the safe
//! side to err on, and reconnects are cheap.
//!
//! A connection that is congested from its first probe has no clean
//! baseline to compare against (its baseline *is* the queued RTT),
//! so an absolute fallback applies: if a connection has never shown
//! an RTT below `ABSOLUTE_RTT_CEILING` and its recent minimum is
//! still above it, step down (capped at `ABSOLUTE_MAX_LEVEL` —
//! propagation delay alone should not bottom out the ladder). At
//! that RTT interactive control is already suffering, and shedding
//! bitrate is the right call whether the cause is queueing or
//! distance. Once any probe lands below the ceiling, the relative
//! signal governs alone.
//!
//! The controller is pure logic over timestamped samples so the
//! ladder behaviour is unit-testable without a network. It emits a
//! new `Ladder` only when the level actually changes; applying it
//! (encoder reconfigure) is the caller's job. Downgrades are quick
//! with a short cooldown, upgrades require a sustained clean window,
//! so the ladder does not oscillate.

use std::collections::HashMap;
use std::collections::VecDeque;
use std::time::Duration;

/// One rung of the quality ladder. Level 0 is full quality; each
/// step trades bitrate first, then frame rate, then resolution —
/// in that order, because a slightly softer picture that stays
/// responsive beats a sharp one that arrives late.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Ladder {
    pub level: u8,
    /// Fraction of the base bitrate, percent.
    pub bitrate_pct: u32,
    /// Frame-rate cap; 0 means the configured rate.
    pub fps_cap: u32,
    /// Resolution scale numerator/denominator.
    pub scale_num: u32,
    pub scale_den: u32,
}

const RUNGS: &[Ladder] = &[
    Ladder { level: 0, bitrate_pct: 100, fps_cap: 0, scale_num: 1, scale_den: 1 },
    Ladder { level: 1, bitrate_pct: 70, fps_cap: 0, scale_num: 1, scale_den: 1 },
    Ladder { level: 2, bitrate_pct: 45, fps_cap: 0, scale_num: 1, scale_den: 1 },
    Ladder { level: 3, bitrate_pct: 30, fps_cap: 20, scale_num: 1, scale_den: 1 },
    Ladder { level: 4, bitrate_pct: 30, fps_cap: 15, scale_num: 3, scale_den: 4 },
    Ladder { level: 5, bitrate_pct: 20, fps_cap: 15, scale_num: 1, scale_den: 2 },
];

pub fn ladder(level: u8) -> Ladder {
    RUNGS[(level as usize).min(RUNGS.len() - 1)]
}

pub fn max_level() -> u8 {
    (RUNGS.len() - 1) as u8
}

/// Base bitrate for a picture size: roughly 0.06 bits per pixel per
/// frame for desktop content, clamped to a sane band. 1280x800@30
/// lands near 1.8 Mbit/s, 1920x1080@30 near 3.7 Mbit/s.
pub fn base_bitrate_bps(width: u32, height: u32, fps: u32) -> u32 {
    let px_per_sec = width as u64 * height as u64 * fps.max(1) as u64;
    let bps = px_per_sec * 6 / 100;
    bps.clamp(600_000, 8_000_000) as u32
}

/// Queueing delay (recent min RTT minus baseline min RTT) above
/// which a connection counts as congested. Calibrated for WAN RTTs;
/// uulan's 10 ms LAN threshold would misfire across the internet.
const CONGESTED_QUEUEING: Duration = Duration::from_millis(30);
/// Queueing delay below which a connection counts as clean.
const CLEAN_QUEUEING: Duration = Duration::from_millis(10);
/// Decoder wait above which the viewer itself is the bottleneck.
const DECODER_PRESSURE: Duration = Duration::from_millis(60);
const DOWN_COOLDOWN: Duration = Duration::from_millis(1000);
const CLEAN_WINDOW_FOR_UP: Duration = Duration::from_secs(8);
const RECENT_WINDOW: Duration = Duration::from_secs(1);
/// A connection with no RTT sample for this long no longer votes:
/// pings run every 100 ms, so silence means the connection is dead
/// or wedged, and it must not block upgrades forever.
const STALE_AFTER: Duration = Duration::from_secs(3);
/// Baseline may re-anchor upward only after this age, and only at
/// full quality (see module docs).
const BASELINE_REANCHOR_AGE: Duration = Duration::from_secs(60);
/// Absolute fallback for connections congested from birth.
const ABSOLUTE_RTT_CEILING: Duration = Duration::from_millis(300);
const ABSOLUTE_MAX_LEVEL: u8 = 2;

#[derive(Debug, Default)]
struct ConnStats {
    /// (sample time ms, rtt), pruned to the recent window.
    rtt: VecDeque<(u64, Duration)>,
    last_sample_ms: Option<u64>,
    /// Lowest RTT ever seen on this connection; falls freely,
    /// rises only via the full-quality re-anchor.
    baseline: Option<Duration>,
    baseline_since_ms: u64,
    decoder_pressure_since_ms: Option<u64>,
}

impl ConnStats {
    fn recent_min(&self, now_ms: u64) -> Option<Duration> {
        let floor = now_ms.saturating_sub(RECENT_WINDOW.as_millis() as u64);
        self.rtt
            .iter()
            .filter(|(t, _)| *t >= floor)
            .map(|(_, r)| *r)
            .min()
    }

    fn fresh(&self, now_ms: u64) -> bool {
        self.last_sample_ms
            .map(|t| now_ms.saturating_sub(t) <= STALE_AFTER.as_millis() as u64)
            .unwrap_or(false)
    }

    /// Queueing delay against the frozen baseline, when both the
    /// recent window and a baseline exist.
    fn queueing(&self, now_ms: u64) -> Option<Duration> {
        let recent = self.recent_min(now_ms)?;
        let baseline = self.baseline?;
        Some(recent.saturating_sub(baseline))
    }

    /// Congested from birth: never seen below the absolute ceiling
    /// and still above it.
    fn absolute_congested(&self, now_ms: u64) -> bool {
        match (self.baseline, self.recent_min(now_ms)) {
            (Some(baseline), Some(recent)) => {
                baseline >= ABSOLUTE_RTT_CEILING && recent >= ABSOLUTE_RTT_CEILING
            }
            _ => false,
        }
    }

    fn congested(&self, now_ms: u64) -> bool {
        self.queueing(now_ms)
            .map(|q| q > CONGESTED_QUEUEING)
            .unwrap_or(false)
            || self.absolute_congested(now_ms)
    }

    fn clean(&self, now_ms: u64) -> bool {
        !self.absolute_congested(now_ms)
            && self
                .queueing(now_ms)
                .map(|q| q < CLEAN_QUEUEING)
                .unwrap_or(false)
    }
}

#[derive(Debug)]
pub struct AdaptController {
    level: u8,
    conns: HashMap<u64, ConnStats>,
    last_change_ms: u64,
    clean_since_ms: Option<u64>,
}

impl Default for AdaptController {
    fn default() -> Self {
        Self::new()
    }
}

impl AdaptController {
    pub fn new() -> AdaptController {
        AdaptController {
            level: 0,
            conns: HashMap::new(),
            last_change_ms: 0,
            clean_since_ms: None,
        }
    }

    pub fn level(&self) -> u8 {
        self.level
    }

    pub fn ladder(&self) -> Ladder {
        ladder(self.level)
    }

    /// A stream connection joined. It votes from its first sample.
    pub fn register(&mut self, connection: u64) {
        self.conns.entry(connection).or_default();
    }

    /// A stream connection left. When none remain, reset to full
    /// quality: nobody is watching, so nobody's network should
    /// keep the encoder degraded for the next viewer.
    pub fn unregister(&mut self, connection: u64, now_ms: u64) {
        self.conns.remove(&connection);
        if self.conns.is_empty() {
            self.level = 0;
            self.clean_since_ms = None;
            self.last_change_ms = now_ms;
        }
    }

    /// Feed one RTT probe result from a connection. Returns the
    /// new ladder when the level changed.
    pub fn on_rtt(&mut self, connection: u64, now_ms: u64, rtt: Duration) -> Option<Ladder> {
        {
            let stats = self.conns.entry(connection).or_default();
            stats.rtt.push_back((now_ms, rtt));
            let floor = now_ms.saturating_sub(RECENT_WINDOW.as_millis() as u64);
            while stats.rtt.front().map(|(t, _)| *t < floor).unwrap_or(false) {
                stats.rtt.pop_front();
            }
            stats.last_sample_ms = Some(now_ms);
            match stats.baseline {
                None => {
                    stats.baseline = Some(rtt);
                    stats.baseline_since_ms = now_ms;
                }
                Some(baseline) if rtt < baseline => {
                    stats.baseline = Some(rtt);
                    stats.baseline_since_ms = now_ms;
                }
                Some(_) => {
                    // Re-anchor upward only at full quality with an
                    // aged baseline (route change, not congestion:
                    // congestion at level 0 would have downgraded).
                    // While downgraded the baseline is frozen, so
                    // sustained congestion cannot poison it.
                    if self.level == 0
                        && now_ms.saturating_sub(stats.baseline_since_ms)
                            >= BASELINE_REANCHOR_AGE.as_millis() as u64
                    {
                        if let Some(recent) = stats.recent_min(now_ms) {
                            stats.baseline = Some(recent);
                            stats.baseline_since_ms = now_ms;
                        }
                    }
                }
            }
        }
        self.decide(now_ms)
    }

    /// Feed one viewer decode-wait ack. Only frames the viewer
    /// actually decoded carry a wait (dropped frames ack without
    /// one), so a low wait here is honest evidence about *this*
    /// connection's decoder and clears only its own pressure.
    /// Sustained pressure steps down even when the network looks
    /// clean — the viewer's decoder is part of the pipeline.
    pub fn on_decode_wait(
        &mut self,
        connection: u64,
        now_ms: u64,
        wait: Duration,
    ) -> Option<Ladder> {
        let stats = self.conns.entry(connection).or_default();
        if wait > DECODER_PRESSURE {
            let since = *stats.decoder_pressure_since_ms.get_or_insert(now_ms);
            if now_ms.saturating_sub(since) >= 1000 {
                stats.decoder_pressure_since_ms = Some(now_ms);
                self.clean_since_ms = None;
                return self.step_down(now_ms);
            }
        } else {
            stats.decoder_pressure_since_ms = None;
        }
        None
    }

    /// Worst-connection decision over fresh connections.
    fn decide(&mut self, now_ms: u64) -> Option<Ladder> {
        let mut any_fresh = false;
        let mut any_congested = false;
        let mut absolute_only = true;
        let mut all_clean = true;
        for stats in self.conns.values() {
            if !stats.fresh(now_ms) {
                continue;
            }
            any_fresh = true;
            if stats.congested(now_ms) {
                any_congested = true;
                if stats
                    .queueing(now_ms)
                    .map(|q| q > CONGESTED_QUEUEING)
                    .unwrap_or(false)
                {
                    absolute_only = false;
                }
            }
            if !stats.clean(now_ms) {
                all_clean = false;
            }
        }
        if any_congested {
            self.clean_since_ms = None;
            // The absolute fallback alone never bottoms the ladder.
            if absolute_only && self.level >= ABSOLUTE_MAX_LEVEL {
                return None;
            }
            return self.step_down(now_ms);
        }
        if any_fresh && all_clean {
            let since = *self.clean_since_ms.get_or_insert(now_ms);
            if now_ms.saturating_sub(since) >= CLEAN_WINDOW_FOR_UP.as_millis() as u64 {
                self.clean_since_ms = Some(now_ms);
                return self.step_up(now_ms);
            }
        } else {
            self.clean_since_ms = None;
        }
        None
    }

    fn step_down(&mut self, now_ms: u64) -> Option<Ladder> {
        if self.level >= max_level()
            || now_ms.saturating_sub(self.last_change_ms) < DOWN_COOLDOWN.as_millis() as u64
        {
            return None;
        }
        self.level += 1;
        self.last_change_ms = now_ms;
        Some(self.ladder())
    }

    fn step_up(&mut self, now_ms: u64) -> Option<Ladder> {
        if self.level == 0 {
            return None;
        }
        self.level -= 1;
        self.last_change_ms = now_ms;
        Some(self.ladder())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn feed(
        c: &mut AdaptController,
        conn: u64,
        start_ms: u64,
        count: u64,
        step_ms: u64,
        rtt_ms: u64,
    ) -> Option<Ladder> {
        let mut out = None;
        for i in 0..count {
            if let Some(l) = c.on_rtt(conn, start_ms + i * step_ms, Duration::from_millis(rtt_ms))
            {
                out = Some(l);
            }
        }
        out
    }

    #[test]
    fn spike_does_not_downgrade_but_queueing_does() {
        let mut c = AdaptController::new();
        c.register(1);
        // Baseline 20 ms for 2 s.
        feed(&mut c, 1, 0, 20, 100, 20);
        // Wi-Fi style spikes: most probes slow, the minimum stays.
        for i in 0..20 {
            let rtt = if i % 5 == 0 { 20 } else { 180 };
            c.on_rtt(1, 2000 + i * 100, Duration::from_millis(rtt));
        }
        assert_eq!(c.level(), 0, "spikes with a clean minimum must not downgrade");
        // True queueing: every probe slow, minimum rises 60 ms.
        let changed = feed(&mut c, 1, 5000, 15, 100, 80);
        assert!(changed.is_some());
        assert!(c.level() >= 1);
    }

    #[test]
    fn recovers_after_clean_window() {
        let mut c = AdaptController::new();
        c.register(1);
        feed(&mut c, 1, 0, 20, 100, 20);
        feed(&mut c, 1, 3000, 15, 100, 90);
        assert!(c.level() >= 1);
        let before = c.level();
        feed(&mut c, 1, 6000, 120, 100, 22);
        assert!(c.level() < before, "level {} should recover below {}", c.level(), before);
    }

    #[test]
    fn sustained_congestion_never_poisons_the_baseline() {
        let mut c = AdaptController::new();
        c.register(1);
        feed(&mut c, 1, 0, 20, 100, 20);
        // Congested for 90 s: far beyond any baseline window. The
        // ladder must stay down the whole time, never climb back
        // into the congestion because the baseline filled with
        // queued samples.
        feed(&mut c, 1, 3000, 900, 100, 90);
        assert!(c.level() >= 2, "level {} climbed during sustained congestion", c.level());
        // And recovery is still judged against the true baseline.
        let before = c.level();
        feed(&mut c, 1, 100_000, 200, 100, 21);
        assert!(c.level() < before);
    }

    #[test]
    fn congested_from_birth_steps_down_on_the_absolute_fallback() {
        let mut c = AdaptController::new();
        c.register(1);
        // No clean baseline ever: 450 ms from the first probe.
        // Relative queueing reads zero, so only the absolute
        // fallback can act — and it caps at ABSOLUTE_MAX_LEVEL.
        feed(&mut c, 1, 2000, 100, 100, 450);
        assert_eq!(c.level(), ABSOLUTE_MAX_LEVEL);
        // Once the link shows a sub-ceiling RTT, relative governs:
        // clean probes climb back after the clean window.
        feed(&mut c, 1, 20_000, 200, 100, 40);
        assert!(c.level() < ABSOLUTE_MAX_LEVEL);
    }

    #[test]
    fn worst_connection_decides_and_fast_one_cannot_mask_it() {
        let mut c = AdaptController::new();
        c.register(1);
        c.register(2);
        // Both clean, then conn 2 queues while conn 1 stays fast.
        for i in 0..20 {
            c.on_rtt(1, i * 100, Duration::from_millis(15));
            c.on_rtt(2, i * 100, Duration::from_millis(20));
        }
        for i in 0..30 {
            c.on_rtt(1, 3000 + i * 100, Duration::from_millis(15));
            c.on_rtt(2, 3000 + i * 100, Duration::from_millis(120));
        }
        assert!(c.level() >= 1, "slow connection was masked by the fast one");
        // Conn 1 alone clean for a long window must not upgrade
        // while conn 2 is still congested and fresh.
        let level = c.level();
        for i in 0..30 {
            c.on_rtt(1, 7000 + i * 100, Duration::from_millis(15));
            c.on_rtt(2, 7000 + i * 100, Duration::from_millis(120));
        }
        assert!(c.level() >= level);
    }

    #[test]
    fn decoder_pressure_is_per_connection() {
        let mut c = AdaptController::new();
        c.register(1);
        c.register(2);
        // Conn 1's decoder struggles; conn 2's healthy acks must
        // not clear conn 1's pressure timer.
        assert!(c.on_decode_wait(1, 2000, Duration::from_millis(90)).is_none());
        assert!(c.on_decode_wait(2, 2500, Duration::from_millis(5)).is_none());
        let changed = c.on_decode_wait(1, 3500, Duration::from_millis(90));
        assert!(changed.is_some());
        assert_eq!(c.level(), 1);
        // Conn 1's own healthy ack does clear its own pressure.
        assert!(c.on_decode_wait(1, 4000, Duration::from_millis(90)).is_none());
        assert!(c.on_decode_wait(1, 4500, Duration::from_millis(5)).is_none());
        assert!(c.on_decode_wait(1, 6000, Duration::from_millis(90)).is_none());
        assert_eq!(c.level(), 1);
    }

    #[test]
    fn last_viewer_leaving_resets_the_ladder() {
        let mut c = AdaptController::new();
        c.register(1);
        c.register(2);
        feed(&mut c, 1, 0, 20, 100, 20);
        feed(&mut c, 1, 3000, 30, 100, 120);
        assert!(c.level() >= 1);
        c.unregister(1, 10_000);
        assert!(c.level() >= 1, "one viewer remains: no reset yet");
        c.unregister(2, 10_100);
        assert_eq!(c.level(), 0, "no viewers: ladder must reset");
        // A fresh viewer starts from full quality and its own baseline.
        c.register(3);
        feed(&mut c, 3, 20_000, 30, 100, 25);
        assert_eq!(c.level(), 0);
    }

    #[test]
    fn base_bitrate_in_band() {
        assert_eq!(base_bitrate_bps(1280, 800, 30), 1_843_200);
        assert!(base_bitrate_bps(3840, 2160, 60) <= 8_000_000);
        assert!(base_bitrate_bps(320, 240, 30) >= 600_000);
    }
}
