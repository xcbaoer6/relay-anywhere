//! Background workers: the input thread (owns the input sink), the
//! capture thread (owns capturer + encoder, publishes frames and
//! clipboard notices), and the audio thread (owns the audio source).

use crate::state::{CaptureCommand, SharedState};
use relay_engine_capture_x11::{FullscreenCapturer, WindowCapturer};
use relay_engine_clipboard_x11::X11Clipboard;
use relay_engine_encode_ffmpeg::FfmpegEncoder;
use relay_engine_ports::{AudioSource, Capturer, ClipboardStore, Codec, Encoder, InputSink};
use relay_engine_protocol::{InputRecord, ServerMessage};
use std::sync::atomic::Ordering;
use std::sync::mpsc;
use std::time::{Duration, Instant};

pub struct InputHandle {
    commands: mpsc::Sender<(InputRecord, Option<tokio::sync::oneshot::Sender<u8>>)>,
}

impl InputHandle {
    /// Apply a record and wait for its wire status.
    pub async fn apply(&self, record: InputRecord) -> u8 {
        let (tx, rx) = tokio::sync::oneshot::channel();
        if self.commands.send((record, Some(tx))).is_err() {
            return 1;
        }
        rx.await.unwrap_or(1)
    }

    /// Apply without waiting (stream-channel input, release-all).
    pub fn apply_nowait(&self, record: InputRecord) {
        let _ = self.commands.send((record, None));
    }
}

pub fn spawn_input(state: SharedState, mut sink: Box<dyn InputSink>) -> InputHandle {
    let (tx, rx) = mpsc::channel::<(InputRecord, Option<tokio::sync::oneshot::Sender<u8>>)>();
    std::thread::spawn(move || {
        while let Ok((record, reply)) = rx.recv() {
            let status = match sink.apply(&record) {
                Ok(status) => status,
                Err(_) => 1,
            };
            state.metrics_inputs.fetch_add(1, Ordering::Relaxed);
            if let Some(reply) = reply {
                let _ = reply.send(status);
            }
        }
        let _ = sink.release_all();
    });
    InputHandle { commands: tx }
}

pub fn spawn_capture(
    state: SharedState,
    mut capturer: Box<dyn Capturer>,
    codec: Codec,
    fps: u32,
    clipboard: Option<X11Clipboard>,
    display: Option<String>,
) {
    std::thread::spawn(move || {
        let mut encoder = FfmpegEncoder::new(codec, fps);
        let frame_period = Duration::from_millis((1000 / fps.max(1)) as u64);
        let mut clipboard = clipboard;
        let mut last_clipboard = String::new();
        let mut last_poll = Instant::now();
        let mut frame_count: u64 = 0;
        {
            let mut backend = state.backend.lock().unwrap();
            *backend = capturer.backend_name();
        }
        *state.codec_active.lock().unwrap() = codec;
        *state.codec_desired.lock().unwrap() = codec;
        loop {
            let started = Instant::now();
            // Runtime retarget: this thread owns the capturer, so it
            // is the only place a replacement may be built. A failed
            // retarget keeps the current capturer and target.
            let command = state.capture_command.lock().unwrap().take();
            if let Some(command) = command {
                let replacement: relay_engine_ports::Result<(
                    Box<dyn Capturer>,
                    Option<(i32, i32, u32, u32)>,
                    String,
                    Option<u32>,
                )> = match command {
                    CaptureCommand::Fullscreen => FullscreenCapturer::connect(display.as_deref())
                        .map(|cap| (Box::new(cap) as Box<dyn Capturer>, None, "fullscreen".to_string(), None)),
                    CaptureCommand::Window(id) => WindowCapturer::connect(display.as_deref(), Some(id), None)
                        .and_then(|cap| {
                            let viewport = cap.viewport()?;
                            Ok((Box::new(cap) as Box<dyn Capturer>, Some(viewport), "window".to_string(), Some(id)))
                        }),
                };
                match replacement {
                    Ok((next, viewport, target, window_id)) => {
                        capturer = next;
                        {
                            let mut backend = state.backend.lock().unwrap();
                            *backend = capturer.backend_name();
                        }
                        *state.input_viewport.lock().unwrap() = viewport;
                        *state.capture_target.lock().unwrap() = (target, window_id);
                        let (w, h) = capturer.geometry();
                        state.bump_generation(w, h);
                    }
                    Err(e) => {
                        eprintln!("relay-engine: capture retarget failed: {}", e.message);
                    }
                }
            }
            // Codec negotiation: a stream may ask for the other
            // codec; rebuilding the encoder makes its next emitted
            // frame a keyframe in the new codec.
            let desired = *state.codec_desired.lock().unwrap();
            if desired != encoder.codec() {
                encoder = FfmpegEncoder::new(desired, fps);
                *state.codec_active.lock().unwrap() = desired;
                let (w, h) = capturer.geometry();
                state.bump_generation(w, h);
            }
            let (w, h) = capturer.geometry();
            {
                let geometry = *state.geometry.lock().unwrap();
                if geometry != (w, h) {
                    state.bump_generation(w, h);
                }
            }
            match capturer.capture() {
                Ok(frame) => {
                    if (frame.width, frame.height) != (w, h) {
                        state.bump_generation(frame.width, frame.height);
                    }
                    frame_count += 1;
                    if frame_count % fps.max(1) as u64 == 0 {
                        *state.latest_still.lock().unwrap() = Some(frame.clone());
                    }
                    match encoder.encode(&frame) {
                        Ok(packets) => {
                            for packet in packets {
                                let generation = state.generation.load(Ordering::Relaxed);
                                let sequence =
                                    state.metrics_frames.load(Ordering::Relaxed) as u32 + 1;
                                let message = ServerMessage::Frame {
                                    generation,
                                    sequence,
                                    keyframe: packet.keyframe,
                                    width: frame.width as u16,
                                    height: frame.height as u16,
                                    timestamp_us: packet.timestamp_us,
                                    data: packet.data,
                                };
                                let encoded = message.encode();
                                state.publish_frame(&message, encoded, packet.keyframe);
                            }
                        }
                        Err(e) => {
                            eprintln!("relay-engine: encoder error: {}", e.message);
                            std::thread::sleep(Duration::from_millis(200));
                        }
                    }
                }
                Err(e) => {
                    eprintln!("relay-engine: capture error: {}", e.message);
                    std::thread::sleep(Duration::from_millis(200));
                }
            }
            // Clipboard change notice, polled at 1 Hz on this thread:
            // X11 has no change event for other owners' selections.
            if let Some(clip) = clipboard.as_mut() {
                if last_poll.elapsed() >= Duration::from_secs(1) {
                    last_poll = Instant::now();
                    if let Ok(text) = clip.read_text() {
                        if text != last_clipboard {
                            let first = last_clipboard.is_empty();
                            last_clipboard = text;
                            if !first {
                                state.publish_clipboard_notice();
                            }
                        }
                    }
                }
            }
            let elapsed = started.elapsed();
            if elapsed < frame_period {
                std::thread::sleep(frame_period - elapsed);
            }
        }
    });
}

pub fn spawn_audio(state: SharedState, mut source: Box<dyn AudioSource>) {
    std::thread::spawn(move || loop {
        match source.next_frame() {
            Ok(Some(frame)) => {
                let _ = state.audio_frames.send(frame.encode());
            }
            Ok(None) => {
                eprintln!("relay-engine: audio source ended");
                break;
            }
            Err(e) => {
                eprintln!("relay-engine: audio error: {}", e.message);
                std::thread::sleep(Duration::from_millis(200));
            }
        }
    });
}
