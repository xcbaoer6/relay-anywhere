//! Congestion adaptation: turns viewer telemetry (WebSocket ping RTT
//! and per-frame decode-wait acks) into encoder ladder steps.
//!
//! Signal discipline borrowed from uulan: congestion is judged by the
//! *minimum* RTT in a recent window against a longer baseline, never
//! by averages or spikes. A link that is truly queueing slows even
//! its fastest probe; a Wi-Fi hiccup only slows some probes and the
//! minimum does not move, so it must not cost picture quality.
//!
//! The controller is pure logic over timestamped samples so the
//! ladder behaviour is unit-testable without a network. It emits a
//! new `Ladder` only when the level actually changes; applying it
//! (encoder reconfigure) is the caller's job. Downgrades are quick
//! with a short cooldown, upgrades require a sustained clean window,
//! so the ladder does not oscillate.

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
/// which the link counts as congested. Calibrated for WAN RTTs;
/// uulan's 10 ms LAN threshold would misfire across the internet.
const CONGESTED_QUEUEING: Duration = Duration::from_millis(30);
/// Queueing delay below which the link counts as clean.
const CLEAN_QUEUEING: Duration = Duration::from_millis(10);
/// Decoder wait above which the viewer itself is the bottleneck.
const DECODER_PRESSURE: Duration = Duration::from_millis(60);
const DOWN_COOLDOWN: Duration = Duration::from_millis(1000);
const CLEAN_WINDOW_FOR_UP: Duration = Duration::from_secs(8);
const RECENT_WINDOW: Duration = Duration::from_secs(1);
const BASELINE_WINDOW: Duration = Duration::from_secs(20);

#[derive(Debug)]
pub struct AdaptController {
    level: u8,
    /// (sample time as ms since controller start, rtt)
    rtt: VecDeque<(u64, Duration)>,
    last_change_ms: u64,
    clean_since_ms: Option<u64>,
    decoder_pressure_since_ms: Option<u64>,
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
            rtt: VecDeque::new(),
            last_change_ms: 0,
            clean_since_ms: None,
            decoder_pressure_since_ms: None,
        }
    }

    pub fn level(&self) -> u8 {
        self.level
    }

    pub fn ladder(&self) -> Ladder {
        ladder(self.level)
    }

    fn min_rtt(&self, now_ms: u64, window: Duration) -> Option<Duration> {
        let floor = now_ms.saturating_sub(window.as_millis() as u64);
        self.rtt
            .iter()
            .filter(|(t, _)| *t >= floor)
            .map(|(_, r)| *r)
            .min()
    }

    /// Feed one RTT probe result. Returns the new ladder when the
    /// level changed.
    pub fn on_rtt(&mut self, now_ms: u64, rtt: Duration) -> Option<Ladder> {
        self.rtt.push_back((now_ms, rtt));
        let floor = now_ms.saturating_sub(BASELINE_WINDOW.as_millis() as u64);
        while self.rtt.front().map(|(t, _)| *t < floor).unwrap_or(false) {
            self.rtt.pop_front();
        }
        let recent = self.min_rtt(now_ms, RECENT_WINDOW)?;
        let baseline = self.min_rtt(now_ms, BASELINE_WINDOW)?;
        let queueing = recent.saturating_sub(baseline);
        if queueing > CONGESTED_QUEUEING {
            self.clean_since_ms = None;
            return self.step_down(now_ms);
        }
        if queueing < CLEAN_QUEUEING {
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

    /// Feed one viewer decode-wait ack. Sustained decoder pressure
    /// steps down even when the network looks clean — the viewer's
    /// decoder is part of the pipeline.
    pub fn on_decode_wait(&mut self, now_ms: u64, wait: Duration) -> Option<Ladder> {
        if wait > DECODER_PRESSURE {
            let since = *self.decoder_pressure_since_ms.get_or_insert(now_ms);
            if now_ms.saturating_sub(since) >= 1000 {
                self.decoder_pressure_since_ms = Some(now_ms);
                self.clean_since_ms = None;
                return self.step_down(now_ms);
            }
        } else {
            self.decoder_pressure_since_ms = None;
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

    fn feed(c: &mut AdaptController, start_ms: u64, count: u64, step_ms: u64, rtt_ms: u64) -> Option<Ladder> {
        let mut out = None;
        for i in 0..count {
            if let Some(l) = c.on_rtt(start_ms + i * step_ms, Duration::from_millis(rtt_ms)) {
                out = Some(l);
            }
        }
        out
    }

    #[test]
    fn spike_does_not_downgrade_but_queueing_does() {
        let mut c = AdaptController::new();
        // Baseline 20 ms for 2 s.
        feed(&mut c, 0, 20, 100, 20);
        // Wi-Fi style spikes: most probes slow, the minimum stays.
        for i in 0..20 {
            let rtt = if i % 5 == 0 { 20 } else { 180 };
            c.on_rtt(2000 + i * 100, Duration::from_millis(rtt));
        }
        assert_eq!(c.level(), 0, "spikes with a clean minimum must not downgrade");
        // True queueing: every probe slow, minimum rises 60 ms.
        let changed = feed(&mut c, 5000, 15, 100, 80);
        assert!(changed.is_some());
        assert!(c.level() >= 1);
    }

    #[test]
    fn recovers_after_clean_window() {
        let mut c = AdaptController::new();
        feed(&mut c, 0, 20, 100, 20);
        feed(&mut c, 3000, 15, 100, 90);
        assert!(c.level() >= 1);
        let before = c.level();
        // Clean again; baseline window still holds old minima, queueing ~0.
        feed(&mut c, 6000, 120, 100, 22);
        assert!(c.level() < before, "level {} should recover below {}", c.level(), before);
    }

    #[test]
    fn decoder_pressure_steps_down() {
        let mut c = AdaptController::new();
        assert!(c.on_decode_wait(0, Duration::from_millis(90)).is_none());
        let changed = c.on_decode_wait(1500, Duration::from_millis(90));
        assert!(changed.is_some());
        assert_eq!(c.level(), 1);
    }

    #[test]
    fn base_bitrate_in_band() {
        assert_eq!(base_bitrate_bps(1280, 800, 30), 1_843_200);
        assert!(base_bitrate_bps(3840, 2160, 60) <= 8_000_000);
        assert!(base_bitrate_bps(320, 240, 30) >= 600_000);
    }
}
