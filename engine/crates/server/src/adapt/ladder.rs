//! The quality ladder: rungs the controller steps between, and
//! the base bitrate a picture size starts from.

/// One rung of the quality ladder. Level 0 is full quality.
/// Fluidity first, sharpness second: bitrate and resolution are
/// traded before frame rate, because a softer picture that moves
/// smoothly beats a sharp one that jumps. Cutting resolution also
/// cuts encode/decode CPU on both ends, which is often the real
/// bottleneck; cutting frame rate never helps motion. Frame rate
/// only falls on the last two rungs, where the link truly cannot
/// carry more.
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
    Ladder { level: 2, bitrate_pct: 50, fps_cap: 0, scale_num: 3, scale_den: 4 },
    Ladder { level: 3, bitrate_pct: 35, fps_cap: 0, scale_num: 1, scale_den: 2 },
    Ladder { level: 4, bitrate_pct: 25, fps_cap: 20, scale_num: 1, scale_den: 2 },
    Ladder { level: 5, bitrate_pct: 15, fps_cap: 15, scale_num: 1, scale_den: 2 },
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

