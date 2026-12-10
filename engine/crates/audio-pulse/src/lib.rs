//! PulseAudio audio capture adapter.
//!
//! Two capture shapes behind the `AudioSource` port:
//! - Default output: record the default sink's monitor source, i.e.
//!   everything the host plays.
//! - Per application: find the application's sink-input, move it to a
//!   private null sink, and record that sink's monitor — the session
//!   hears only that application. The stream is moved back and the
//!   null sink unloaded when the source is dropped.
//!
//! Decoding/resampling is delegated to an ffmpeg child process reading
//! the PulseAudio source and emitting 24 kHz stereo PCM in 20 ms
//! chunks, the same "ffmpeg binary as adapter" pattern as video.
//! 24 kHz halves the uncompressed rate versus 48 kHz (0.77 vs
//! 1.54 Mbit/s): audio shares the viewer's link with video, and at
//! 48 kHz it alone could starve the picture on a weak connection.
//! The frame header carries rate/channels, so viewers need no
//! change. Opus (protocol codec 2) is the proper end state and
//! needs viewer capability negotiation first.

use relay_engine_ports::{AudioSource, EngineError, Result};
use relay_engine_protocol::audio::{AudioFrame, CODEC_PCM_S16LE};
use std::io::Read;
use std::process::{Child, Command, Stdio};
use std::time::Instant;

pub const SAMPLE_RATE: u32 = 24_000;
pub const CHANNELS: u16 = 2;
const CHUNK_BYTES: usize = (SAMPLE_RATE as usize / 50) * CHANNELS as usize * 2; // 20 ms

pub struct PulseAudioSource {
    source_name: String,
    ffmpeg: Option<Child>,
    stdout: Option<std::process::ChildStdout>,
    epoch: Instant,
    cleanup: Option<Box<dyn FnOnce() + Send>>,
}

fn pactl(args: &[&str]) -> Result<String> {
    let out = Command::new("pactl")
        .args(args)
        .output()
        .map_err(|e| EngineError::internal(format!("cannot run pactl: {e}")))?;
    if !out.status.success() {
        return Err(EngineError::internal(format!(
            "pactl {} failed: {}",
            args.join(" "),
            String::from_utf8_lossy(&out.stderr).trim()
        )));
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

impl PulseAudioSource {
    /// Capture everything the host plays (default sink monitor).
    pub fn default_output() -> Result<PulseAudioSource> {
        let sink = pactl(&["get-default-sink"])?.trim().to_string();
        if sink.is_empty() {
            return Err(EngineError::unsupported("no default PulseAudio sink"));
        }
        PulseAudioSource::from_source(format!("{sink}.monitor"), None)
    }

    /// Capture one application only, by matching its sink-input's
    /// application name (substring, case-insensitive).
    pub fn application(name: &str) -> Result<PulseAudioSource> {
        let inputs = pactl(&["list", "sink-inputs"])?;
        let stream_id = find_app_stream(&inputs, name).ok_or_else(|| {
            EngineError::new("not_found", format!("no playing application matches {name:?}"))
        })?;
        let module = pactl(&[
            "load-module",
            "module-null-sink",
            "sink_name=relay_engine_app",
            "sink_properties=device.description=relay-engine-app",
        ])?
        .trim()
        .to_string();
        let move_result = pactl(&["move-sink-input", &stream_id.to_string(), "relay_engine_app"]);
        if let Err(e) = move_result {
            let _ = pactl(&["unload-module", &module]);
            return Err(e);
        }
        let cleanup = Box::new(move || {
            // Best effort restore: move the stream back to the default
            // sink, then unload the private sink module.
            if let Ok(sink) = pactl(&["get-default-sink"]) {
                let _ = pactl(&["move-sink-input", &stream_id.to_string(), sink.trim()]);
            }
            let _ = pactl(&["unload-module", &module]);
        });
        PulseAudioSource::from_source(
            "relay_engine_app.monitor".to_string(),
            Some(cleanup as Box<dyn FnOnce() + Send>),
        )
    }

    fn from_source(source_name: String, cleanup: Option<Box<dyn FnOnce() + Send>>) -> Result<PulseAudioSource> {
        let mut child = Command::new("ffmpeg")
            .args([
                "-hide_banner",
                "-loglevel",
                "error",
                "-f",
                "pulse",
                "-i",
                &source_name,
                "-ac",
                "2",
                "-ar",
                "24000",
                "-f",
                "s16le",
                "-",
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| EngineError::internal(format!("cannot spawn ffmpeg for audio: {e}")))?;
        let stdout = child.stdout.take().expect("piped stdout");
        Ok(PulseAudioSource {
            source_name,
            ffmpeg: Some(child),
            stdout: Some(stdout),
            epoch: Instant::now(),
            cleanup,
        })
    }

    pub fn source_name(&self) -> &str {
        &self.source_name
    }

    /// List currently playing application streams (id, app name), for
    /// capability reporting and per-app selection UIs.
    pub fn list_app_streams() -> Result<Vec<(u32, String)>> {
        let inputs = pactl(&["list", "sink-inputs"])?;
        Ok(parse_streams(&inputs))
    }
}

fn parse_streams(listing: &str) -> Vec<(u32, String)> {
    let mut out = Vec::new();
    let mut current: Option<u32> = None;
    for line in listing.lines() {
        let line = line.trim();
        if let Some(rest) = line.strip_prefix("Sink Input #") {
            current = rest.trim().parse().ok();
        } else if let Some(rest) = line.strip_prefix("application.name = ") {
            if let Some(id) = current {
                out.push((id, rest.trim_matches('"').to_string()));
            }
        }
    }
    out
}

fn find_app_stream(listing: &str, name: &str) -> Option<u32> {
    let needle = name.to_lowercase();
    parse_streams(listing)
        .into_iter()
        .find(|(_, app)| app.to_lowercase().contains(&needle))
        .map(|(id, _)| id)
}

impl AudioSource for PulseAudioSource {
    fn next_frame(&mut self) -> Result<Option<AudioFrame>> {
        let stdout = self.stdout.as_mut().expect("audio running");
        let mut buf = vec![0u8; CHUNK_BYTES];
        let mut filled = 0;
        while filled < CHUNK_BYTES {
            match stdout.read(&mut buf[filled..]) {
                Ok(0) => {
                    if filled == 0 {
                        return Ok(None);
                    }
                    break;
                }
                Ok(n) => filled += n,
                Err(e) => return Err(EngineError::internal(format!("audio read: {e}"))),
            }
        }
        buf.truncate(filled);
        Ok(Some(AudioFrame {
            codec: CODEC_PCM_S16LE,
            channels: CHANNELS,
            sample_rate: SAMPLE_RATE,
            timestamp_us: self.epoch.elapsed().as_micros() as u64,
            data: buf,
        }))
    }

    fn sample_rate(&self) -> u32 {
        SAMPLE_RATE
    }

    fn channels(&self) -> u16 {
        CHANNELS
    }
}

impl Drop for PulseAudioSource {
    fn drop(&mut self) {
        if let Some(mut child) = self.ffmpeg.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
        if let Some(cleanup) = self.cleanup.take() {
            cleanup();
        }
    }
}
