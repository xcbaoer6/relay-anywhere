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

mod conn;
mod ladder;

pub use ladder::{base_bitrate_bps, ladder, max_level, Ladder};

use conn::ConnStats;
use std::collections::HashMap;
use std::time::Duration;

/// Queueing delay (recent min RTT minus baseline min RTT) above
/// which a connection counts as congested. Calibrated for WAN RTTs;
/// uulan's 10 ms LAN threshold would misfire across the internet.
/// The baseline is a single lucky probe, so the recent minimum of
/// an ordinary Wi-Fi/tunnel path sits tens of milliseconds above it
/// with no queue anywhere — the threshold must clear that jitter
/// gap, or every viewer cascades to the bottom rung and stays
/// there (fluidity dies to a measurement artefact, not congestion).
const CONGESTED_QUEUEING: Duration = Duration::from_millis(80);
/// Queueing delay below which a connection counts as clean. The
/// band between clean and congested is neutral: neither step down
/// nor step up, so borderline links hold their rung.
const CLEAN_QUEUEING: Duration = Duration::from_millis(40);
/// Decoder wait above which the viewer itself is the bottleneck.
/// Receive-to-present wait includes the decoder's own pipeline
/// buffering (WebKit holds roughly a dozen chunks; a full decode
/// queue at 30 fps is >100 ms of wait on a healthy decoder), so
/// this must sit far above normal buffering or it punishes every
/// phone viewer for its decoder's design.
const DECODER_PRESSURE: Duration = Duration::from_millis(300);
/// Congestion must persist this long before the first step down:
/// a busy host CPU or a Wi-Fi roam delays probes for a second
/// without the link queueing at all.
const CONGESTED_SUSTAIN: Duration = Duration::from_secs(2);
/// Decoder pressure must persist this long before stepping down.
const DECODER_PRESSURE_SUSTAIN: Duration = Duration::from_secs(2);
/// Minimum spacing between step-downs. Every level change restarts
/// the encoder (keyframe + gap), so a cascade must give each rung
/// time to relieve the link before paying for the next restart.
const DOWN_COOLDOWN: Duration = Duration::from_secs(3);
const CLEAN_WINDOW_FOR_UP: Duration = Duration::from_secs(3);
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

#[derive(Debug)]
pub struct AdaptController {
    level: u8,
    conns: HashMap<u64, ConnStats>,
    last_change_ms: u64,
    clean_since_ms: Option<u64>,
    congested_since_ms: Option<u64>,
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
            congested_since_ms: None,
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
            self.congested_since_ms = None;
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
            if now_ms.saturating_sub(since) >= DECODER_PRESSURE_SUSTAIN.as_millis() as u64 {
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
            // Congestion must persist before it costs a restart:
            // transient probe delay (busy host, Wi-Fi roam) is not
            // a queueing link.
            let since = *self.congested_since_ms.get_or_insert(now_ms);
            if now_ms.saturating_sub(since) < CONGESTED_SUSTAIN.as_millis() as u64 {
                return None;
            }
            return self.step_down(now_ms);
        }
        self.congested_since_ms = None;
        if any_fresh && all_clean {
            let since = *self.clean_since_ms.get_or_insert(now_ms);
            if now_ms.saturating_sub(since) >= CLEAN_WINDOW_FOR_UP.as_millis() as u64 {
                self.clean_since_ms = Some(now_ms);
                return self.step_up(now_ms);
            }
        }
        // Neutral band (queueing between clean and congested) holds
        // the rung and keeps the clean timer: a borderline link must
        // not pin quality down forever by resetting recovery.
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
mod tests;
