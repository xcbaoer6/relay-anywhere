//! Background workers: the input thread (owns the input sink), the
//! capture thread (owns the capturer; feeds the encode pipeline's
//! latest-frame mailbox and publishes cursor/clipboard notices), and
//! the audio thread (owns the audio source). Encoding and packet
//! publishing live in encode_worker.

use crate::adapt::ladder;
use crate::change_detect::ChangeDetector;
use crate::encode_worker::{spawn_encode, EncodeSettings, FrameMailbox};
use crate::state::{CaptureCommand, SharedState};
use relay_engine_capture_x11::{FullscreenCapturer, WindowCapturer};
use relay_engine_clipboard_x11::X11Clipboard;
use relay_engine_ports::{AudioSource, Capturer, ClipboardStore, Codec, InputSink};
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

/// Whether an input record must force the next capture through the
/// static-picture skip. Keys, clicks, wheel and text change the
/// picture in ways the change detector might sample-miss, so they
/// force a frame. A pure pointer move does not: the cursor travels
/// on its own channel, and forcing an encode per move event would
/// defeat the static skip exactly while the pointer glides over a
/// still desktop. (A drag changes pixels, which the detector sees.)
fn forces_frame(record: &InputRecord) -> bool {
    !matches!(record, InputRecord::PointerMove { .. })
}

/// Announces codec switches exactly once. The encode worker applies
/// a switch asynchronously, so desired != active can hold for many
/// capture turns; bumping the generation on every turn would make
/// viewers reconfigure repeatedly for one switch.
struct CodecSwitchAnnouncer {
    announced: Codec,
}

impl CodecSwitchAnnouncer {
    fn new(current: Codec) -> CodecSwitchAnnouncer {
        CodecSwitchAnnouncer { announced: current }
    }

    /// True once per switch initiation.
    fn observe(&mut self, desired: Codec) -> bool {
        if desired == self.announced {
            return false;
        }
        self.announced = desired;
        true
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
            // After apply, so the forced frame shows the input's
            // effect rather than racing ahead of it.
            if forces_frame(&record) {
                state.input_dirty.store(true, Ordering::Relaxed);
            }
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
    settings: EncodeSettings,
    clipboard: Option<X11Clipboard>,
    display: Option<String>,
) {
    let mailbox = FrameMailbox::new();
    spawn_encode(state.clone(), mailbox.clone(), settings, codec);
    std::thread::spawn(move || {
        let mut clipboard = clipboard;
        let mut last_clipboard = String::new();
        let mut last_poll = Instant::now();
        let mut frame_count: u64 = 0;
        let mut detector = ChangeDetector::new();
        let mut last_sent = Instant::now() - Duration::from_secs(2);
        let mut last_cursor_serial: Option<u32> = None;
        let mut codec_switch = CodecSwitchAnnouncer::new(codec);
        let mut last_cursor_pos: Option<(i32, i32)> = None;
        {
            let mut backend = state.backend.lock().unwrap();
            *backend = capturer.backend_name();
        }
        *state.codec_active.lock().unwrap() = codec;
        *state.codec_desired.lock().unwrap() = codec;
        loop {
            let started = Instant::now();
            // Effective frame rate follows the adaptation ladder.
            let level = state.adapt.lock().unwrap().level();
            let rung = ladder(level);
            let fps = if rung.fps_cap == 0 {
                settings.fps
            } else {
                settings.fps.min(rung.fps_cap)
            }
            .max(1);
            let frame_period = Duration::from_millis((1000 / fps) as u64);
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
                        detector.reset();
                        last_cursor_serial = None;
                        state.request_keyframe();
                    }
                    Err(e) => {
                        eprintln!("relay-engine: capture retarget failed: {}", e.message);
                    }
                }
            }
            // Codec negotiation: the encode worker performs the
            // switch; a new generation tells viewers to reconfigure.
            // Announced once per switch, not once per capture turn
            // while the encode worker catches up.
            let desired = *state.codec_desired.lock().unwrap();
            if codec_switch.observe(desired) {
                let (w, h) = capturer.geometry();
                state.bump_generation(w, h);
                detector.reset();
                state.request_keyframe();
            }
            let (w, h) = capturer.geometry();
            {
                let geometry = *state.geometry.lock().unwrap();
                if geometry != (w, h) {
                    state.bump_generation(w, h);
                    detector.reset();
                }
            }
            // Cursor shape + position, polled with capture. Shape
            // only when the X server's serial changes; position only
            // when it moved. Watchers see where an agent points.
            if let Some(cursor) = capturer.cursor() {
                let generation = state.generation.load(Ordering::Relaxed);
                if last_cursor_serial != Some(cursor.serial) {
                    last_cursor_serial = Some(cursor.serial);
                    let shape = ServerMessage::Cursor {
                        generation,
                        width: cursor.shape.width as u16,
                        height: cursor.shape.height as u16,
                        hot_x: cursor.shape.hot_x as u16,
                        hot_y: cursor.shape.hot_y as u16,
                        pixels: cursor.shape.rgba,
                    };
                    state.publish_cursor_shape(shape.encode());
                }
                if last_cursor_pos != Some((cursor.x, cursor.y)) {
                    last_cursor_pos = Some((cursor.x, cursor.y));
                    let (vx, vy, vw, vh) = state
                        .input_viewport
                        .lock()
                        .unwrap()
                        .unwrap_or((0, 0, w, h));
                    let nx = ((cursor.x - vx) as f64 / vw.max(1) as f64).clamp(0.0, 1.0);
                    let ny = ((cursor.y - vy) as f64 / vh.max(1) as f64).clamp(0.0, 1.0);
                    let pos = ServerMessage::CursorPosition {
                        generation,
                        x: (nx * 65535.0) as u16,
                        y: (ny * 65535.0) as u16,
                    };
                    state.publish_cursor_position(pos.encode());
                }
            }
            match capturer.capture() {
                Ok(frame) => {
                    if (frame.width, frame.height) != (w, h) {
                        state.bump_generation(frame.width, frame.height);
                        detector.reset();
                    }
                    frame_count += 1;
                    if frame_count % fps as u64 == 0 {
                        *state.latest_still.lock().unwrap() = Some(frame.clone());
                    }
                    // Static-picture skip: unchanged frames are not
                    // re-encoded. A 1 Hz heartbeat, fresh input, or a
                    // keyframe request always goes through.
                    let forced = state.input_dirty.swap(false, Ordering::Relaxed)
                        || state.keyframe_due()
                        || last_sent.elapsed() >= Duration::from_secs(1);
                    if forced || detector.changed(&frame) {
                        if forced {
                            detector.changed(&frame);
                        }
                        mailbox.put(frame);
                        last_sent = Instant::now();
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

#[cfg(test)]
#[path = "workers_tests.rs"]
mod tests;
