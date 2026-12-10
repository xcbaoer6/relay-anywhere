//! ffmpeg child process and its stdout reader thread.
//!
//! The reader is where immediate publishing happens: as soon as an
//! access unit is complete in the byte stream it is paired with the
//! capture timestamp of the frame it was encoded from (FIFO — the
//! encoder emits pictures in submission order, no B-frames) and sent
//! straight into the packet channel. Nobody polls for output.
//!
//! A generation counter guards restarts: stopping a pipeline bumps
//! the generation and clears the timestamp queue, so a dying
//! process's reader can never steal a timestamp from, or inject a
//! stale packet into, the pipeline that replaced it.

use crate::annexb::{self, AuSplitter};
use crate::args::{encoder_args, output_size, vaapi_device, ResolvedBackend};
use relay_engine_ports::{Codec, EncodedPacket, EncoderConfig, EngineError, Result};
use std::collections::VecDeque;
use std::io::Read;
use std::os::unix::io::AsRawFd;
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::mpsc::Sender;
use std::sync::{Arc, Mutex};

/// How long the stdout stream must stay quiet, with a whole picture
/// buffered, before that picture is published as-is. ffmpeg flushes
/// each encoded frame in one write, so quiet means complete; the
/// alternative — waiting for the next frame's AUD — would hold every
/// packet for a full extra frame period.
///
/// The window is a trade-off, not a proof: too short and a pipe
/// read split by a scheduler stall mid-access-unit publishes half a
/// picture, which costs the viewer a decode error and a keyframe
/// restart; too long and every packet pays the delay. 9 ms sits
/// well above pipe/scheduler jitter on a loaded host while staying
/// under a third of a 30 fps frame period.
const QUIET_MS: i32 = 9;

pub struct Shared {
    /// Capture timestamps of submitted frames not yet paired with a
    /// packet, in submission order.
    pub timestamps: VecDeque<u64>,
    pub generation: u64,
}

pub type SharedState = Arc<Mutex<Shared>>;

pub fn new_shared() -> SharedState {
    Arc::new(Mutex::new(Shared { timestamps: VecDeque::new(), generation: 0 }))
}

/// A running ffmpeg pipeline.
pub struct Running {
    pub child: Child,
    pub stdin: ChildStdin,
}

/// Spawn ffmpeg for `config`/`backend` at the given input size and
/// start its reader thread publishing into `packets`. The reader
/// tags its packets with `generation`; see module docs.
pub fn spawn(
    config: &EncoderConfig,
    backend: ResolvedBackend,
    in_width: u32,
    in_height: u32,
    packets: Sender<EncodedPacket>,
    shared: SharedState,
    generation: u64,
) -> Result<Running> {
    let device = vaapi_device();
    let args = encoder_args(config, backend, in_width, in_height, device.as_deref());
    let mut child = Command::new("ffmpeg")
        .args(&args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| EngineError::internal(format!("cannot spawn ffmpeg: {e}")))?;
    let stdin = child.stdin.take().expect("piped stdin");
    let stdout = child.stdout.take().expect("piped stdout");
    let (out_width, out_height) = output_size(config, in_width, in_height);
    let codec = config.codec;
    std::thread::spawn(move || {
        reader(stdout, codec, out_width, out_height, packets, shared, generation)
    });
    Ok(Running { child, stdin })
}

fn reader(
    mut stdout: ChildStdout,
    codec: Codec,
    out_width: u32,
    out_height: u32,
    packets: Sender<EncodedPacket>,
    shared: SharedState,
    generation: u64,
) {
    let mut splitter = AuSplitter::new(codec);
    let mut last_timestamp = 0u64;
    let mut receiver_gone = false;
    let mut buf = [0u8; 64 * 1024];

    // Publish one access unit: pair it with the oldest unpaired
    // capture timestamp and send it immediately. Packets from a
    // superseded generation are dropped, and a dropped receiver
    // turns publishing into draining so ffmpeg never blocks on a
    // full stdout pipe.
    let publish = |au: Vec<u8>, last: &mut u64, gone: &mut bool| {
        let timestamp = {
            let mut state = shared.lock().expect("encoder shared state");
            if state.generation != generation {
                return;
            }
            state.timestamps.pop_front().unwrap_or(*last)
        };
        *last = timestamp;
        if *gone {
            return;
        }
        let packet = EncodedPacket {
            codec,
            keyframe: annexb::is_keyframe(codec, &au),
            timestamp_us: timestamp,
            width: out_width,
            height: out_height,
            data: au,
        };
        if packets.send(packet).is_err() {
            *gone = true;
        }
    };

    loop {
        let timeout = if splitter.has_pending_picture() { QUIET_MS } else { -1 };
        let mut pfd = libc::pollfd {
            fd: stdout.as_raw_fd(),
            events: libc::POLLIN,
            revents: 0,
        };
        let ready = unsafe { libc::poll(&mut pfd, 1, timeout) };
        if ready == 0 {
            // Quiet stream with a whole picture buffered: publish it
            // now instead of waiting for the next frame's AUD.
            if let Some(au) = splitter.take_pending() {
                publish(au, &mut last_timestamp, &mut receiver_gone);
            }
            continue;
        }
        if ready < 0 {
            if std::io::Error::last_os_error().kind() == std::io::ErrorKind::Interrupted {
                continue;
            }
            break;
        }
        match stdout.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                for au in splitter.push(&buf[..n]) {
                    publish(au, &mut last_timestamp, &mut receiver_gone);
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
    }
    // End of stream: whatever picture remains buffered is the last
    // access unit of this pipeline.
    if splitter.has_pending_picture() {
        if let Some(au) = splitter.take_pending() {
            publish(au, &mut last_timestamp, &mut receiver_gone);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::QUIET_MS;

    #[test]
    fn quiet_window_stays_in_the_calibrated_band() {
        // Below ~8 ms a split pipe read can publish half an access
        // unit; above ~10 ms the publish delay itself hurts.
        assert!((8..=10).contains(&QUIET_MS));
    }
}
