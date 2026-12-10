//! ffmpeg-backed encoder adapter.
//!
//! The engine feeds raw BGRA frames to an ffmpeg child process over
//! stdin and reads Annex B access units from stdout. Using the
//! ffmpeg binary (instead of linking libavcodec) keeps the adapter
//! small and lets the deployment pick its own ffmpeg build.
//!
//! What this adapter actually does, plainly:
//!
//! - **Backend probing.** `EncoderBackend::Auto` tries VAAPI, then
//!   NVENC, then QSV, then software — each hardware candidate must
//!   really encode synthetic frames and produce a keyframe before it
//!   is trusted (an ffmpeg build listing a hardware encoder proves
//!   nothing on a machine with no GPU). A requested hardware backend
//!   that fails its probe falls back to software. Either way
//!   `backend_name` reports the concrete encoder in effect
//!   ("libx264", "h264_vaapi", …), never the request.
//! - **Rate control.** Target bitrate with a peak cap and a
//!   half-second VBV buffer, a 10-second GOP, scene-cut keyframes
//!   off, no B-frames — on every backend (see `args`).
//! - **Immediate publishing.** The stdout reader thread sends each
//!   access unit into the packet channel the moment it is complete,
//!   paired with its frame's capture timestamp (see `process`).
//!   Callers submit frames and consume the channel; nobody polls.
//! - **Runtime hardware failure downgrades to software.** A
//!   backend that passed its probe but keeps dying shortly after
//!   each start (driver reset, GPU hang) is abandoned after a few
//!   consecutive early deaths; `backend_name` then reports the
//!   software encoder, so /capabilities stays truthful.
//! - **Keyframes and reconfiguration restart ffmpeg.** There is no
//!   runtime control channel into the child process, so
//!   `request_keyframe`, `reconfigure` and input-size changes take
//!   effect by restarting the pipeline on the next `submit`. The
//!   packet channel and its sender survive restarts. With the long
//!   GOP, restarts happen only when someone actually asks.

mod annexb;
mod args;
mod probe;
mod process;

use args::{encoder_name, ResolvedBackend};
use process::{new_shared, SharedState};
use relay_engine_ports::{
    Codec, EncodedPacket, Encoder, EncoderConfig, EngineError, RawFrame, Result,
};
use std::io::Write;
use std::sync::mpsc;

/// A pipeline that dies within this many submitted frames of
/// starting counts as an early death (~10 s at 30 fps, one GOP).
/// Dying later than that is a crash, not a sick backend.
const EARLY_DEATH_SUBMITS: u32 = 300;
/// Consecutive early deaths before a hardware backend is abandoned
/// for software.
const DEATHS_BEFORE_SOFTWARE: u32 = 3;

/// Counts consecutive early pipeline deaths. Pure logic so the
/// downgrade policy is unit-testable without a dying GPU.
#[derive(Debug, Default)]
struct FailureTracker {
    submits_since_start: u32,
    consecutive_early_deaths: u32,
}

impl FailureTracker {
    fn on_pipeline_started(&mut self) {
        self.submits_since_start = 0;
    }

    fn on_submit_ok(&mut self) {
        self.submits_since_start = self.submits_since_start.saturating_add(1);
        if self.submits_since_start >= EARLY_DEATH_SUBMITS {
            // Survived a full GOP: whatever died before, this
            // backend is healthy now.
            self.consecutive_early_deaths = 0;
        }
    }

    /// Record a pipeline death. True when the backend should be
    /// abandoned for software.
    fn on_death(&mut self) -> bool {
        if self.submits_since_start < EARLY_DEATH_SUBMITS {
            self.consecutive_early_deaths += 1;
        } else {
            self.consecutive_early_deaths = 0;
        }
        self.submits_since_start = 0;
        self.consecutive_early_deaths >= DEATHS_BEFORE_SOFTWARE
    }
}

pub struct FfmpegEncoder {
    config: EncoderConfig,
    backend: ResolvedBackend,
    running: Option<process::Running>,
    in_width: u32,
    in_height: u32,
    /// Restart the pipeline on the next submit (keyframe request,
    /// reconfiguration, or recovery from a dead ffmpeg).
    restart_pending: bool,
    failures: FailureTracker,
    packets_tx: mpsc::Sender<EncodedPacket>,
    packets_rx: Option<mpsc::Receiver<EncodedPacket>>,
    shared: SharedState,
}

impl FfmpegEncoder {
    /// Create an encoder for `config`, resolving (and, for hardware,
    /// probing) the backend now so `backend_name` is truthful from
    /// the start. The ffmpeg pipeline itself starts on first submit,
    /// when the input size is known.
    pub fn new(config: EncoderConfig) -> FfmpegEncoder {
        let backend = probe::resolve(&config);
        let (packets_tx, packets_rx) = mpsc::channel();
        FfmpegEncoder {
            config,
            backend,
            running: None,
            in_width: 0,
            in_height: 0,
            restart_pending: true,
            failures: FailureTracker::default(),
            packets_tx,
            packets_rx: Some(packets_rx),
            shared: new_shared(),
        }
    }

    fn start(&mut self, width: u32, height: u32) -> Result<()> {
        self.stop();
        let generation = self.shared.lock().expect("encoder shared state").generation;
        let running = process::spawn(
            &self.config,
            self.backend,
            width,
            height,
            self.packets_tx.clone(),
            self.shared.clone(),
            generation,
        )?;
        self.running = Some(running);
        self.failures.on_pipeline_started();
        self.in_width = width;
        self.in_height = height;
        self.restart_pending = false;
        Ok(())
    }

    /// Stop the pipeline, if any. Bumping the generation and
    /// clearing the timestamp queue first guarantees the old
    /// reader thread cannot publish into the next pipeline.
    fn stop(&mut self) {
        {
            let mut state = self.shared.lock().expect("encoder shared state");
            state.generation += 1;
            state.timestamps.clear();
        }
        if let Some(mut running) = self.running.take() {
            drop(running.stdin);
            let _ = running.child.kill();
            let _ = running.child.wait();
        }
    }

    /// A pipeline died on its own (not a requested restart). Count
    /// it; a hardware backend that keeps dying early is abandoned
    /// for software and the probe cache poisoned so reconfiguration
    /// cannot resurrect it.
    fn note_death(&mut self) {
        if self.backend != ResolvedBackend::Software && self.failures.on_death() {
            eprintln!(
                "relay-engine: {} died {} times shortly after start; falling back to software encoding",
                encoder_name(self.config.codec, self.backend),
                DEATHS_BEFORE_SOFTWARE
            );
            self.backend = ResolvedBackend::Software;
            probe::mark_backend_dead(self.config.codec, self.config.backend);
        }
    }

    /// True when the running ffmpeg has already exited on its own.
    fn pipeline_dead(&mut self) -> bool {
        match self.running.as_mut() {
            Some(running) => matches!(running.child.try_wait(), Ok(Some(_)) | Err(_)),
            None => false,
        }
    }
}

impl Encoder for FfmpegEncoder {
    fn codec(&self) -> Codec {
        self.config.codec
    }

    fn backend_name(&self) -> &'static str {
        encoder_name(self.config.codec, self.backend)
    }

    fn config(&self) -> EncoderConfig {
        self.config
    }

    fn submit(&mut self, frame: &RawFrame) -> Result<()> {
        if self.running.is_some() && !self.restart_pending && self.pipeline_dead() {
            // ffmpeg died under us: say so once, and let the next
            // submit restart the pipeline and recover. Never wedge.
            self.note_death();
            self.stop();
            self.restart_pending = true;
            return Err(EngineError::internal(
                "ffmpeg encoder exited unexpectedly; restarting on next frame",
            ));
        }
        if self.running.is_none()
            || self.restart_pending
            || frame.width != self.in_width
            || frame.height != self.in_height
        {
            self.start(frame.width, frame.height)?;
        }

        // Queue the capture timestamp before writing: the reader
        // pairs packets with timestamps FIFO, and the packet for
        // this frame can only appear after the write lands.
        self.shared
            .lock()
            .expect("encoder shared state")
            .timestamps
            .push_back(frame.timestamp_us);

        let running = self.running.as_mut().expect("encoder running");
        // Frames arrive tightly packed per the port contract; write
        // row by row anyway so a wider stride cannot corrupt the
        // stream. Blocking here is by design: the caller is a
        // dedicated encoding thread, and the pipe is the backpressure.
        let write = (|| -> std::io::Result<()> {
            if frame.stride == frame.width as usize * 4 {
                running.stdin.write_all(&frame.data)?;
            } else {
                let row = frame.width as usize * 4;
                for y in 0..frame.height as usize {
                    let start = y * frame.stride;
                    running.stdin.write_all(&frame.data[start..start + row])?;
                }
            }
            running.stdin.flush()
        })();
        if let Err(e) = write {
            // Unqueue this frame's timestamp (it is the newest one)
            // so pairing stays aligned, then report and recover on
            // the next submit exactly like a detected death.
            {
                let mut state = self.shared.lock().expect("encoder shared state");
                if state.timestamps.back() == Some(&frame.timestamp_us) {
                    state.timestamps.pop_back();
                }
            }
            self.note_death();
            self.stop();
            self.restart_pending = true;
            return Err(EngineError::internal(format!("ffmpeg stdin: {e}")));
        }
        self.failures.on_submit_ok();
        Ok(())
    }

    fn take_packets(&mut self) -> mpsc::Receiver<EncodedPacket> {
        self.packets_rx.take().unwrap_or_else(|| mpsc::channel().1)
    }

    fn request_keyframe(&mut self) {
        self.restart_pending = true;
    }

    fn reconfigure(&mut self, config: EncoderConfig) {
        self.backend = probe::resolve(&config);
        self.config = config;
        self.restart_pending = true;
    }
}

impl Drop for FfmpegEncoder {
    fn drop(&mut self) {
        self.stop();
    }
}

#[cfg(test)]
mod tests;
