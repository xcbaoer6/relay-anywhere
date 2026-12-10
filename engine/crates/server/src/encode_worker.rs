//! Encode pipeline: latest-frame mailbox, encode thread, publish
//! thread.
//!
//! Capture and encode are decoupled by a single-slot mailbox: a new
//! captured frame replaces any frame the encoder has not taken yet,
//! so the encoder always works on the freshest picture and latency
//! never accumulates in a queue (uulan's "always encode the newest
//! frame" discipline). Encoded packets are published by a dedicated
//! thread the moment the encoder emits them, instead of waiting for
//! the capture loop to come back around and collect them.

use crate::adapt::{base_bitrate_bps, ladder};
use crate::state::SharedState;
use relay_engine_encode_ffmpeg::FfmpegEncoder;
use relay_engine_ports::{
    Codec, Encoder, EncoderBackend, EncoderConfig, EncoderPreset, RateControl, RawFrame,
};
use relay_engine_protocol::ServerMessage;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

/// Minimum spacing between encoder reconfigurations. Applying a
/// new ladder rung restarts ffmpeg (keyframe + a visible gap), so
/// rung changes that arrive faster than this are coalesced: only
/// the latest desired config is applied when the cooldown ends,
/// and a level that recovers inside the window costs no restart
/// at all. Codec switches apply immediately — the viewer is
/// already reconfiguring its decoder for those.
const RECONFIGURE_COOLDOWN: Duration = Duration::from_secs(4);

/// Output-pixel ceiling for the superfast software preset.
/// Ultrafast is a quality hole (~4.5 dB below superfast at equal
/// bitrate on real video) but superfast costs real CPU; above
/// 1280x800-class output a weak host keeps frame rate with
/// ultrafast instead. Ladder downscaling re-enters superfast.
const SUPERFAST_MAX_PIXELS: u64 = 1280 * 800;
/// Mailbox displacement above this fraction over a check window
/// means the encoder cannot keep up with capture: fall back to
/// ultrafast for the rest of the session (fluidity first; the
/// next session retries superfast).
const PRESET_FALLBACK_DISPLACED_RATIO: f64 = 0.2;
const PRESET_CHECK_WINDOW: Duration = Duration::from_secs(2);

/// Operator-chosen capture/encode settings (config file).
#[derive(Debug, Clone, Copy)]
pub struct EncodeSettings {
    pub fps: u32,
    /// 0 = auto from picture size.
    pub bitrate_kbps: u32,
    pub backend: EncoderBackend,
}

/// Single-slot latest-frame mailbox between capture and encode.
pub struct FrameMailbox {
    slot: Mutex<Option<RawFrame>>,
    ready: Condvar,
    puts: AtomicU64,
    displaced: AtomicU64,
}

impl FrameMailbox {
    pub fn new() -> Arc<FrameMailbox> {
        Arc::new(FrameMailbox {
            slot: Mutex::new(None),
            ready: Condvar::new(),
            puts: AtomicU64::new(0),
            displaced: AtomicU64::new(0),
        })
    }

    /// Deposit a frame, replacing any untaken one. Returns true when
    /// an older frame was displaced (encoder is behind capture).
    pub fn put(&self, frame: RawFrame) -> bool {
        let mut slot = self.slot.lock().unwrap();
        let displaced = slot.replace(frame).is_some();
        drop(slot);
        self.puts.fetch_add(1, Ordering::Relaxed);
        if displaced {
            self.displaced.fetch_add(1, Ordering::Relaxed);
        }
        self.ready.notify_one();
        displaced
    }

    /// (puts, displaced) counters for encoder-throughput checks.
    fn counts(&self) -> (u64, u64) {
        (
            self.puts.load(Ordering::Relaxed),
            self.displaced.load(Ordering::Relaxed),
        )
    }

    fn take(&self) -> RawFrame {
        let mut slot = self.slot.lock().unwrap();
        loop {
            if let Some(frame) = slot.take() {
                return frame;
            }
            slot = self.ready.wait(slot).unwrap();
        }
    }
}

/// Effective encoder configuration for the current adaptation level,
/// codec negotiation and picture size.
fn effective_config(
    state: &SharedState,
    settings: EncodeSettings,
    codec: Codec,
    width: u32,
    height: u32,
    preset_fallback: bool,
) -> EncoderConfig {
    let level = state.adapt.lock().unwrap().level();
    let rung = ladder(level);
    let base = if settings.bitrate_kbps > 0 {
        settings.bitrate_kbps * 1000
    } else {
        base_bitrate_bps(width, height, settings.fps)
    };
    let fps = if rung.fps_cap == 0 {
        settings.fps
    } else {
        settings.fps.min(rung.fps_cap)
    };
    EncoderConfig {
        codec,
        fps,
        rate: RateControl {
            target_bps: (base as u64 * rung.bitrate_pct as u64 / 100) as u32,
            peak_ratio_x100: 135,
        },
        scale_num: rung.scale_num,
        scale_den: rung.scale_den,
        backend: settings.backend,
        preset: {
            let out_px = (u64::from(width) * u64::from(rung.scale_num) / u64::from(rung.scale_den))
                * (u64::from(height) * u64::from(rung.scale_num) / u64::from(rung.scale_den));
            if preset_fallback || out_px > SUPERFAST_MAX_PIXELS {
                EncoderPreset::Ultrafast
            } else {
                EncoderPreset::Superfast
            }
        },
    }
}

/// Spawn the encode + publish threads. The capture worker feeds the
/// mailbox; everything downstream of it lives here.
pub fn spawn_encode(
    state: SharedState,
    mailbox: Arc<FrameMailbox>,
    settings: EncodeSettings,
    initial_codec: Codec,
) {
    let (w, h) = *state.geometry.lock().unwrap();
    let initial = effective_config(&state, settings, initial_codec, w.max(2), h.max(2), false);
    let mut encoder = FfmpegEncoder::new(initial);
    let packets = encoder.take_packets();

    // Publish thread: packets out the moment they exist.
    {
        let state = state.clone();
        std::thread::spawn(move || {
            while let Ok(packet) = packets.recv() {
                let generation = state.generation.load(Ordering::Relaxed);
                let sequence = state.metrics_frames.load(Ordering::Relaxed) as u32 + 1;
                let message = ServerMessage::Frame {
                    generation,
                    sequence,
                    keyframe: packet.keyframe,
                    width: packet.width as u16,
                    height: packet.height as u16,
                    timestamp_us: packet.timestamp_us,
                    data: packet.data,
                };
                let encoded = message.encode();
                state.publish_frame(&message, encoded, packet.keyframe);
            }
        });
    }

    std::thread::spawn(move || {
        let mut last_reconfigure: Option<Instant> = None;
        let mut preset_fallback = false;
        let mut preset_check_at = Instant::now();
        let mut preset_counts = mailbox.counts();
        loop {
        let frame = mailbox.take();
        // Encoder-throughput check: if capture frames are being
        // displaced in the mailbox, the encoder is behind and
        // presented frame rate is encoder-bound. Shed preset
        // quality before shedding frames.
        let mut force_reconfigure = false;
        if !preset_fallback && preset_check_at.elapsed() >= PRESET_CHECK_WINDOW {
            let (puts, displaced) = mailbox.counts();
            let window_puts = puts - preset_counts.0;
            let window_displaced = displaced - preset_counts.1;
            preset_counts = (puts, displaced);
            preset_check_at = Instant::now();
            if window_puts >= 30
                && window_displaced as f64 / window_puts as f64
                    > PRESET_FALLBACK_DISPLACED_RATIO
                && encoder.config().preset == EncoderPreset::Superfast
            {
                preset_fallback = true;
                force_reconfigure = true;
                eprintln!(
                    "relay-engine: encoder behind capture ({window_displaced}/{window_puts} frames displaced); preset superfast -> ultrafast"
                );
            }
        }
        let codec = *state.codec_desired.lock().unwrap();
        let desired = effective_config(
            &state,
            settings,
            codec,
            frame.width,
            frame.height,
            preset_fallback,
        );
        if desired != encoder.config() {
            let codec_switch = desired.codec != encoder.config().codec;
            let cooled = last_reconfigure
                .map(|at| at.elapsed() >= RECONFIGURE_COOLDOWN)
                .unwrap_or(true);
            if codec_switch || force_reconfigure || cooled {
                encoder.reconfigure(desired);
                last_reconfigure = Some(Instant::now());
                *state.codec_active.lock().unwrap() = codec;
            }
        }
        if state.take_keyframe_request() {
            encoder.request_keyframe();
        }
        // Report the config actually in force, not a deferred one.
        let active = encoder.config();
        match encoder.submit(&frame) {
            Ok(()) => {
                let level = state.adapt.lock().unwrap().level();
                *state.encoder_facts.lock().unwrap() = (
                    encoder.backend_name(),
                    active.rate.target_bps,
                    active.fps,
                    level,
                );
            }
            Err(e) => {
                // Keep /capabilities truthful even while the encoder
                // is failing — in particular after a hardware
                // backend was abandoned for software.
                let level = state.adapt.lock().unwrap().level();
                *state.encoder_facts.lock().unwrap() = (
                    encoder.backend_name(),
                    active.rate.target_bps,
                    active.fps,
                    level,
                );
                eprintln!("relay-engine: encoder error: {}", e.message);
                std::thread::sleep(Duration::from_millis(200));
            }
        }
        }
    });
}
