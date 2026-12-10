//! Hardware encoder probing: find out what this machine can
//! actually encode with, by really encoding.
//!
//! Listing `ffmpeg -encoders` proves nothing — a build can carry
//! VAAPI/NVENC/QSV encoders on a machine with no GPU at all, and
//! they fail only when opened. So each candidate backend is probed
//! by running the real pipeline arguments over a few synthetic
//! frames and requiring a keyframe access unit back before a
//! deadline. Results are cached per (codec, requested backend);
//! probing happens once, at first encoder construction. The cache
//! is not blind trust for life: if a hardware backend that passed
//! its probe keeps dying at runtime, the encoder reports it via
//! `mark_backend_dead` and resolution falls to software from then
//! on, so a sick GPU/driver cannot crash-loop the pipeline.

use crate::annexb;
use crate::args::{encoder_args, vaapi_device, ResolvedBackend};
use relay_engine_ports::{Codec, EncoderBackend, EncoderConfig, EncoderPreset};
use std::io::{Read, Write};
use std::os::unix::io::AsRawFd;
use std::process::{Command, Stdio};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

const PROBE_WIDTH: u32 = 320;
const PROBE_HEIGHT: u32 = 240;
const PROBE_FRAMES: usize = 3;
const PROBE_DEADLINE: Duration = Duration::from_secs(4);

type Cache = Vec<(Codec, EncoderBackend, ResolvedBackend)>;

fn cache() -> &'static Mutex<Cache> {
    static CACHE: OnceLock<Mutex<Cache>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(Vec::new()))
}

/// Resolve the requested backend to the one that will really run:
/// `Auto` tries VAAPI, then NVENC, then QSV, then software; a
/// specifically requested hardware backend that fails its probe
/// falls back to software. The caller reports the resolved backend
/// by name, so the fallback is never silent.
pub fn resolve(config: &EncoderConfig) -> ResolvedBackend {
    let mut cache = cache().lock().expect("probe cache");
    if let Some((_, _, resolved)) =
        cache.iter().find(|(c, b, _)| *c == config.codec && *b == config.backend)
    {
        return *resolved;
    }
    let resolved = match config.backend {
        EncoderBackend::Software => ResolvedBackend::Software,
        EncoderBackend::Auto => [
            ResolvedBackend::Vaapi,
            ResolvedBackend::Nvenc,
            ResolvedBackend::Qsv,
        ]
        .into_iter()
        .find(|backend| probe(config, *backend))
        .unwrap_or(ResolvedBackend::Software),
        requested => {
            let backend = ResolvedBackend::from_requested(requested)
                .expect("non-auto backend resolves");
            if probe(config, backend) {
                backend
            } else {
                ResolvedBackend::Software
            }
        }
    };
    cache.push((config.codec, config.backend, resolved));
    resolved
}

/// Record that the resolved backend for this (codec, requested
/// backend) died repeatedly at runtime. Later resolutions return
/// software without re-probing the corpse.
pub fn mark_backend_dead(codec: Codec, requested: EncoderBackend) {
    let mut cache = cache().lock().expect("probe cache");
    match cache.iter_mut().find(|(c, b, _)| *c == codec && *b == requested) {
        Some(entry) => entry.2 = ResolvedBackend::Software,
        None => cache.push((codec, requested, ResolvedBackend::Software)),
    }
}

/// Run one candidate backend over synthetic frames; true only when
/// a keyframe access unit comes back before the deadline.
fn probe(config: &EncoderConfig, backend: ResolvedBackend) -> bool {
    let device = vaapi_device();
    if backend == ResolvedBackend::Vaapi && device.is_none() {
        // No render node exists, so there is no device ffmpeg could
        // open; spawning it would only re-prove that.
        return false;
    }
    let mut probe_config = *config;
    probe_config.scale_num = 1;
    probe_config.scale_den = 1;
    let args = encoder_args(
        &probe_config,
        backend,
        PROBE_WIDTH,
        PROBE_HEIGHT,
        device.as_deref(),
    );
    let mut child = match Command::new("ffmpeg")
        .args(&args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
    {
        Ok(child) => child,
        Err(_) => return false,
    };
    let mut stdin = child.stdin.take().expect("piped stdin");
    let mut stdout = child.stdout.take().expect("piped stdout");
    // Feed frames from a side thread: a backend that dies on open
    // turns the write into a broken pipe, and a backend that stalls
    // must not block the deadline logic below.
    let feeder = std::thread::spawn(move || {
        let frame = vec![0x40u8; (PROBE_WIDTH * PROBE_HEIGHT * 4) as usize];
        for _ in 0..PROBE_FRAMES {
            if stdin.write_all(&frame).is_err() {
                return;
            }
        }
        let _ = stdin.flush();
        // Dropping stdin here signals end of input.
    });

    let deadline = Instant::now() + PROBE_DEADLINE;
    let mut received: Vec<u8> = Vec::new();
    let mut buf = [0u8; 64 * 1024];
    let ok = loop {
        if annexb::is_keyframe(config.codec, &received) {
            break true;
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            break false;
        }
        let mut pfd = libc::pollfd {
            fd: stdout.as_raw_fd(),
            events: libc::POLLIN,
            revents: 0,
        };
        let ready = unsafe {
            libc::poll(&mut pfd, 1, remaining.as_millis().min(i32::MAX as u128) as i32)
        };
        if ready <= 0 {
            break false;
        }
        match stdout.read(&mut buf) {
            Ok(0) => break annexb::is_keyframe(config.codec, &received),
            Ok(n) => received.extend_from_slice(&buf[..n]),
            Err(_) => break false,
        }
    };
    let _ = child.kill();
    let _ = child.wait();
    let _ = feeder.join();
    ok
}

#[cfg(test)]
mod tests {
    use super::*;
    use relay_engine_ports::RateControl;

    fn config(backend: EncoderBackend) -> EncoderConfig {
        EncoderConfig {
            codec: Codec::H264,
            fps: 30,
            rate: RateControl { target_bps: 2_000_000, peak_ratio_x100: 135 },
            scale_num: 1,
            scale_den: 1,
            backend,
            preset: EncoderPreset::Ultrafast,
        }
    }

    /// On a machine with no GPU the probe must land on software even
    /// though the ffmpeg build lists hardware encoders. On a machine
    /// that really has one, any resolved backend is acceptable —
    /// what matters is that resolution never panics or hangs.
    #[test]
    fn auto_resolution_matches_the_machine() {
        let resolved = resolve(&config(EncoderBackend::Auto));
        // No render node (VAAPI/QSV) and no NVIDIA device node means
        // no hardware encoder can possibly open, whatever the ffmpeg
        // build lists — resolution must land on software. With real
        // hardware present, any resolved backend is acceptable.
        let no_gpu = vaapi_device().is_none()
            && !std::path::Path::new("/dev/nvidiactl").exists();
        if no_gpu {
            assert_eq!(resolved, ResolvedBackend::Software);
        }
        // Second call is served from the cache and agrees.
        assert_eq!(resolve(&config(EncoderBackend::Auto)), resolved);
    }

    #[test]
    fn requested_hardware_without_a_gpu_falls_back_to_software() {
        let no_gpu = vaapi_device().is_none()
            && !std::path::Path::new("/dev/nvidiactl").exists();
        if !no_gpu {
            return;
        }
        for backend in [EncoderBackend::Vaapi, EncoderBackend::Nvenc, EncoderBackend::Qsv] {
            assert_eq!(resolve(&config(backend)), ResolvedBackend::Software);
        }
    }

    #[test]
    fn runtime_death_poisons_the_cache() {
        // A backend that passed its probe but died at runtime must
        // resolve to software afterwards, without re-probing.
        mark_backend_dead(Codec::Hevc, EncoderBackend::Nvenc);
        let mut c = config(EncoderBackend::Nvenc);
        c.codec = Codec::Hevc;
        assert_eq!(resolve(&c), ResolvedBackend::Software);
    }

    #[test]
    fn software_request_never_probes_hardware() {
        assert_eq!(
            resolve(&config(EncoderBackend::Software)),
            ResolvedBackend::Software
        );
    }
}
