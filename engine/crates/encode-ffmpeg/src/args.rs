//! Pure ffmpeg argument assembly for one encoder pipeline.
//!
//! Everything here is a deterministic function of the configuration:
//! rate control (target / peak cap / 0.5s VBV buffer), GOP length
//! (10 seconds, scene-cut keyframes off, no B-frames), output scaling
//! and the per-backend low-latency flags. No process is spawned in
//! this module, so the whole surface is unit-testable.

use relay_engine_ports::{Codec, EncoderBackend, EncoderConfig};

/// A backend that has been resolved to something concrete. `Auto`
/// never reaches argument assembly; probing resolves it first.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ResolvedBackend {
    Software,
    Vaapi,
    Nvenc,
    Qsv,
}

impl ResolvedBackend {
    pub fn from_requested(backend: EncoderBackend) -> Option<ResolvedBackend> {
        match backend {
            EncoderBackend::Auto => None,
            EncoderBackend::Software => Some(ResolvedBackend::Software),
            EncoderBackend::Vaapi => Some(ResolvedBackend::Vaapi),
            EncoderBackend::Nvenc => Some(ResolvedBackend::Nvenc),
            EncoderBackend::Qsv => Some(ResolvedBackend::Qsv),
        }
    }
}

/// The concrete ffmpeg encoder name for a codec/backend pair. This
/// is also what `Encoder::backend_name` reports.
pub fn encoder_name(codec: Codec, backend: ResolvedBackend) -> &'static str {
    match (codec, backend) {
        (Codec::H264, ResolvedBackend::Software) => "libx264",
        (Codec::Hevc, ResolvedBackend::Software) => "libx265",
        (Codec::H264, ResolvedBackend::Vaapi) => "h264_vaapi",
        (Codec::Hevc, ResolvedBackend::Vaapi) => "hevc_vaapi",
        (Codec::H264, ResolvedBackend::Nvenc) => "h264_nvenc",
        (Codec::Hevc, ResolvedBackend::Nvenc) => "hevc_nvenc",
        (Codec::H264, ResolvedBackend::Qsv) => "h264_qsv",
        (Codec::Hevc, ResolvedBackend::Qsv) => "hevc_qsv",
    }
}

/// Rate-control numbers derived from the port-level `RateControl`:
/// (target, peak cap, VBV buffer). The buffer holds half a second at
/// the target rate, which is what actually smooths keyframe bursts.
pub fn rate_numbers(config: &EncoderConfig) -> (u64, u64, u64) {
    let target = u64::from(config.rate.target_bps.max(1));
    let peak = target * u64::from(config.rate.peak_ratio_x100.max(100)) / 100;
    let bufsize = (target / 2).max(1);
    (target, peak, bufsize)
}

/// Keyframe interval: one forced keyframe every 10 seconds. Joining
/// viewers and error recovery ask for keyframes explicitly, so the
/// periodic one only bounds how stale a stream can get.
pub fn gop_frames(config: &EncoderConfig) -> u32 {
    config.fps.max(1) * 10
}

/// Encoded output size for an input frame: scaled by
/// `scale_num / scale_den`, rounded down to even (4:2:0 chroma),
/// never below 2x2.
pub fn output_size(config: &EncoderConfig, width: u32, height: u32) -> (u32, u32) {
    let num = u64::from(config.scale_num.max(1));
    let den = u64::from(config.scale_den.max(1));
    let scale = |v: u32| -> u32 {
        let scaled = u64::from(v) * num / den;
        let even = scaled & !1;
        even.max(2) as u32
    };
    (scale(width), scale(height))
}

/// The VAAPI render node to use, when one exists. Scanning the
/// directory (instead of hard-coding renderD128) keeps multi-GPU
/// hosts working; absence means VAAPI cannot run here at all.
pub fn vaapi_device() -> Option<String> {
    let mut nodes: Vec<String> = std::fs::read_dir("/dev/dri")
        .ok()?
        .filter_map(|e| e.ok())
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .filter(|name| name.starts_with("renderD"))
        .collect();
    nodes.sort();
    nodes.first().map(|name| format!("/dev/dri/{name}"))
}

/// Full ffmpeg argv (without the program name) for encoding raw BGRA
/// frames of `in_width`x`in_height` from stdin to an Annex B stream
/// on stdout. `vaapi_dev` is only consulted for the VAAPI backend.
pub fn encoder_args(
    config: &EncoderConfig,
    backend: ResolvedBackend,
    in_width: u32,
    in_height: u32,
    vaapi_dev: Option<&str>,
) -> Vec<String> {
    let (out_w, out_h) = output_size(config, in_width, in_height);
    let (target, peak, bufsize) = rate_numbers(config);
    let mut args: Vec<String> = vec!["-hide_banner".into(), "-loglevel".into(), "error".into()];

    // Hardware device setup must precede the input.
    match backend {
        ResolvedBackend::Vaapi => {
            if let Some(dev) = vaapi_dev {
                args.extend(["-vaapi_device".into(), dev.into()]);
            }
        }
        ResolvedBackend::Qsv => {
            args.extend([
                "-init_hw_device".into(),
                "qsv=hw".into(),
                "-filter_hw_device".into(),
                "hw".into(),
            ]);
        }
        _ => {}
    }

    args.extend([
        "-f".into(),
        "rawvideo".into(),
        "-pix_fmt".into(),
        "bgra".into(),
        "-s".into(),
        format!("{in_width}x{in_height}"),
        "-r".into(),
        config.fps.max(1).to_string(),
        "-i".into(),
        "-".into(),
        "-an".into(),
    ]);

    // Scale (and convert) before upload so hardware encoders only
    // ever see their native surface format at the output size.
    // At native size there is no scale step at all: a same-size
    // swscale pass over every frame is pure CPU on the host that
    // is also playing the video being captured.
    let native = out_w == in_width && out_h == in_height;
    let filter = match backend {
        ResolvedBackend::Software | ResolvedBackend::Nvenc => {
            if native {
                "format=yuv420p".to_string()
            } else {
                format!("scale={out_w}:{out_h},format=yuv420p")
            }
        }
        ResolvedBackend::Vaapi => {
            if native {
                "format=nv12,hwupload".to_string()
            } else {
                format!("scale={out_w}:{out_h},format=nv12,hwupload")
            }
        }
        ResolvedBackend::Qsv => {
            if native {
                "format=nv12,hwupload=extra_hw_frames=64".to_string()
            } else {
                format!("scale={out_w}:{out_h},format=nv12,hwupload=extra_hw_frames=64")
            }
        }
    };
    args.extend(["-vf".into(), filter]);
    args.extend(["-c:v".into(), encoder_name(config.codec, backend).into()]);

    // Per-backend low-latency discipline. Every backend emits AUDs
    // (the access-unit splitter keys on them), repeats headers on
    // keyframes where the encoder supports it, and never inserts
    // scene-cut keyframes on its own. (x265 also needs
    // frame-threads=1: its default frame threading delays output by
    // two frames despite the zerolatency tune; WPP parallelism
    // within a frame stays on.)
    let gop = gop_frames(config);
    match (config.codec, backend) {
        (Codec::H264, ResolvedBackend::Software) => args.extend(strs(&[
            "-preset", config.preset.name(), "-tune", "zerolatency", "-sc_threshold", "0",
            "-x264-params", "repeat-headers=1:aud=1",
        ])),
        (Codec::Hevc, ResolvedBackend::Software) => args.extend(strs(&[
            "-preset", "ultrafast", "-tune", "zerolatency",
            "-x265-params", "repeat-headers=1:aud=1:scenecut=0:bframes=0:frame-threads=1",
        ])),
        (_, ResolvedBackend::Vaapi) => {
            args.extend(strs(&["-aud", "1", "-async_depth", "1"]))
        }
        (_, ResolvedBackend::Nvenc) => args.extend(strs(&[
            "-preset", "p1", "-tune", "ull", "-rc", "vbr", "-delay", "0",
            "-rc-lookahead", "0", "-no-scenecut", "1", "-aud", "1",
        ])),
        (_, ResolvedBackend::Qsv) => args.extend(strs(&[
            "-preset", "veryfast", "-async_depth", "1", "-adaptive_i", "0",
            "-adaptive_b", "0", "-aud", "1",
        ])),
    }

    // Rate control + GOP, identical discipline on every backend:
    // average at target, peaks capped, half-second VBV, no B-frames.
    args.extend([
        "-b:v".into(),
        target.to_string(),
        "-maxrate".into(),
        peak.to_string(),
        "-bufsize".into(),
        bufsize.to_string(),
        "-g".into(),
        gop.to_string(),
        "-bf".into(),
        "0".into(),
        "-f".into(),
        match config.codec {
            Codec::H264 => "h264".into(),
            Codec::Hevc => "hevc".into(),
        },
        "-".into(),
    ]);
    args
}

fn strs(items: &[&str]) -> Vec<String> {
    items.iter().map(|s| s.to_string()).collect()
}


#[cfg(test)]
mod tests;
