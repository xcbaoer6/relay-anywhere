//! Static-picture detection: cheap sampled hashing so a still
//! desktop is not re-encoded thirty times a second.
//!
//! The capture worker asks `changed(frame)` before handing a frame
//! to the encoder. Sampling a grid of pixels (plus a coarse byte
//! sum) catches real changes — window updates, scrolling, video —
//! at a tiny fraction of a full-frame compare. A heartbeat frame
//! every second (the caller's policy) covers anything the sampler
//! could theoretically miss, and input injection forces a frame.

use relay_engine_ports::RawFrame;

#[derive(Default)]
pub struct ChangeDetector {
    last_hash: Option<u64>,
    last_geometry: (u32, u32),
}

impl ChangeDetector {
    pub fn new() -> ChangeDetector {
        ChangeDetector::default()
    }

    /// True when the frame differs from the last one reported as
    /// changed (or geometry changed, or it is the first frame).
    /// Updates the reference only on change, so slow drift still
    /// accumulates against the last encoded picture.
    pub fn changed(&mut self, frame: &RawFrame) -> bool {
        let hash = sampled_hash(frame);
        let geometry = (frame.width, frame.height);
        if self.last_hash == Some(hash) && self.last_geometry == geometry {
            return false;
        }
        self.last_hash = Some(hash);
        self.last_geometry = geometry;
        true
    }

    /// Forget the reference: the next frame always counts as changed
    /// (retarget, codec switch, keyframe request).
    pub fn reset(&mut self) {
        self.last_hash = None;
    }
}

fn sampled_hash(frame: &RawFrame) -> u64 {
    // FNV-1a over a sampling grid: every 16th pixel horizontally on
    // every 8th row, plus the frame length. ~1/128 of pixels.
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    let mut mix = |byte: u8| {
        hash ^= byte as u64;
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    };
    let row_bytes = frame.width as usize * 4;
    let mut y = 0usize;
    while y < frame.height as usize {
        let row_start = y * frame.stride;
        let mut x = 0usize;
        while x < row_bytes {
            mix(frame.data[row_start + x]);
            mix(frame.data[row_start + x + 1]);
            mix(frame.data[row_start + x + 2]);
            x += 64; // 16 pixels
        }
        y += 8;
    }
    hash ^ (frame.data.len() as u64)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn frame(fill: u8) -> RawFrame {
        RawFrame {
            width: 320,
            height: 240,
            stride: 320 * 4,
            data: vec![fill; 320 * 240 * 4],
            timestamp_us: 0,
        }
    }

    #[test]
    fn static_frames_are_skipped() {
        let mut d = ChangeDetector::new();
        assert!(d.changed(&frame(10)));
        assert!(!d.changed(&frame(10)));
        assert!(!d.changed(&frame(10)));
        assert!(d.changed(&frame(11)));
        assert!(!d.changed(&frame(11)));
    }

    #[test]
    fn small_local_change_is_caught() {
        let mut d = ChangeDetector::new();
        assert!(d.changed(&frame(0)));
        let mut f = frame(0);
        // Paint a 32x32 block; the sampling grid must hit it.
        for y in 100..132 {
            for x in 100..132 {
                let i = (y * 320 + x) * 4;
                f.data[i] = 255;
            }
        }
        assert!(d.changed(&f));
    }

    #[test]
    fn reset_forces_change() {
        let mut d = ChangeDetector::new();
        assert!(d.changed(&frame(5)));
        d.reset();
        assert!(d.changed(&frame(5)));
    }
}
