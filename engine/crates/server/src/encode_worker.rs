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
    Codec, Encoder, EncoderBackend, EncoderConfig, RateControl, RawFrame,
};
use relay_engine_protocol::ServerMessage;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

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
}

impl FrameMailbox {
    pub fn new() -> Arc<FrameMailbox> {
        Arc::new(FrameMailbox {
            slot: Mutex::new(None),
            ready: Condvar::new(),
        })
    }

    /// Deposit a frame, replacing any untaken one. Returns true when
    /// an older frame was displaced (encoder is behind capture).
    pub fn put(&self, frame: RawFrame) -> bool {
        let mut slot = self.slot.lock().unwrap();
        let displaced = slot.replace(frame).is_some();
        drop(slot);
        self.ready.notify_one();
        displaced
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
    let initial = effective_config(&state, settings, initial_codec, w.max(2), h.max(2));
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

    std::thread::spawn(move || loop {
        let frame = mailbox.take();
        let codec = *state.codec_desired.lock().unwrap();
        let desired = effective_config(&state, settings, codec, frame.width, frame.height);
        if desired != encoder.config() {
            encoder.reconfigure(desired);
            *state.codec_active.lock().unwrap() = codec;
        }
        if state.take_keyframe_request() {
            encoder.request_keyframe();
        }
        match encoder.submit(&frame) {
            Ok(()) => {
                let level = state.adapt.lock().unwrap().level();
                *state.encoder_facts.lock().unwrap() = (
                    encoder.backend_name(),
                    desired.rate.target_bps,
                    desired.fps,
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
                    desired.rate.target_bps,
                    desired.fps,
                    level,
                );
                eprintln!("relay-engine: encoder error: {}", e.message);
                std::thread::sleep(Duration::from_millis(200));
            }
        }
    });
}
