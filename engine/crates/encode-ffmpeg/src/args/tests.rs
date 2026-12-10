// Tests for the sibling module; split out to keep each file
// single-responsibility and under the size limit.

use super::*;
use relay_engine_ports::{EncoderPreset, RateControl};

fn config() -> EncoderConfig {
    EncoderConfig {
        codec: Codec::H264,
        fps: 30,
        rate: RateControl { target_bps: 4_000_000, peak_ratio_x100: 135 },
        scale_num: 1,
        scale_den: 1,
        backend: EncoderBackend::Auto,
        preset: EncoderPreset::Superfast,
    }
}

fn pair<'a>(args: &'a [String], flag: &str) -> Option<&'a str> {
    args.windows(2).find(|w| w[0] == flag).map(|w| w[1].as_str())
}

#[test]
fn rate_numbers_cap_peak_and_halve_buffer() {
    assert_eq!(rate_numbers(&config()), (4_000_000, 5_400_000, 2_000_000));
    let mut c = config();
    c.rate = RateControl { target_bps: 3_000_001, peak_ratio_x100: 150 };
    assert_eq!(rate_numbers(&c), (3_000_001, 4_500_001, 1_500_000));
}

#[test]
fn gop_is_ten_seconds() {
    assert_eq!(gop_frames(&config()), 300);
    let mut c = config();
    c.fps = 60;
    assert_eq!(gop_frames(&c), 600);
}

#[test]
fn output_size_scales_and_rounds_down_to_even() {
    let mut c = config();
    assert_eq!(output_size(&c, 1920, 1080), (1920, 1080));
    assert_eq!(output_size(&c, 1919, 1079), (1918, 1078));
    c.scale_num = 1;
    c.scale_den = 2;
    assert_eq!(output_size(&c, 1920, 1080), (960, 540));
    assert_eq!(output_size(&c, 1365, 767), (682, 382));
    c.scale_num = 3;
    c.scale_den = 4;
    assert_eq!(output_size(&c, 1280, 720), (960, 540));
    c.scale_den = 1000;
    assert_eq!(output_size(&c, 320, 240), (2, 2));
}

#[test]
fn software_args_carry_rate_gop_and_no_scenecut() {
    let args = encoder_args(&config(), ResolvedBackend::Software, 1920, 1080, None);
    assert_eq!(pair(&args, "-c:v"), Some("libx264"));
    assert_eq!(pair(&args, "-b:v"), Some("4000000"));
    assert_eq!(pair(&args, "-maxrate"), Some("5400000"));
    assert_eq!(pair(&args, "-bufsize"), Some("2000000"));
    assert_eq!(pair(&args, "-g"), Some("300"));
    assert_eq!(pair(&args, "-bf"), Some("0"));
    assert_eq!(pair(&args, "-sc_threshold"), Some("0"));
    assert_eq!(pair(&args, "-vf"), Some("format=yuv420p"), "native size must not pay a same-size scale pass");
}

#[test]
fn hevc_software_args_disable_scenecut_in_x265_params() {
    let mut c = config();
    c.codec = Codec::Hevc;
    let args = encoder_args(&c, ResolvedBackend::Software, 1280, 720, None);
    assert_eq!(pair(&args, "-c:v"), Some("libx265"));
    let params = pair(&args, "-x265-params").expect("x265 params");
    assert!(params.contains("scenecut=0"), "{params}");
    assert!(params.contains("aud=1"), "{params}");
    assert_eq!(args.last().map(String::as_str), Some("-"));
    assert!(args.windows(2).any(|w| w[0] == "-f" && w[1] == "hevc"));
}

#[test]
fn scaled_args_scale_before_hwupload() {
    let mut c = config();
    c.scale_num = 1;
    c.scale_den = 2;
    let vaapi = encoder_args(&c, ResolvedBackend::Vaapi, 1920, 1080, Some("/dev/dri/renderD128"));
    assert_eq!(pair(&vaapi, "-c:v"), Some("h264_vaapi"));
    assert_eq!(pair(&vaapi, "-vaapi_device"), Some("/dev/dri/renderD128"));
    assert_eq!(pair(&vaapi, "-vf"), Some("scale=960:540,format=nv12,hwupload"));
    assert_eq!(pair(&vaapi, "-aud"), Some("1"));
    assert_eq!(pair(&vaapi, "-bf"), Some("0"));

    let qsv = encoder_args(&c, ResolvedBackend::Qsv, 1920, 1080, None);
    assert_eq!(pair(&qsv, "-c:v"), Some("h264_qsv"));
    assert_eq!(
        pair(&qsv, "-vf"),
        Some("scale=960:540,format=nv12,hwupload=extra_hw_frames=64")
    );
    assert_eq!(pair(&qsv, "-adaptive_i"), Some("0"));

    let nvenc = encoder_args(&c, ResolvedBackend::Nvenc, 1920, 1080, None);
    assert_eq!(pair(&nvenc, "-c:v"), Some("h264_nvenc"));
    assert_eq!(pair(&nvenc, "-vf"), Some("scale=960:540,format=yuv420p"));
    assert_eq!(pair(&nvenc, "-no-scenecut"), Some("1"));
    assert_eq!(pair(&nvenc, "-delay"), Some("0"));
}

#[test]
fn encoder_names_cover_every_pair() {
    assert_eq!(encoder_name(Codec::H264, ResolvedBackend::Software), "libx264");
    assert_eq!(encoder_name(Codec::Hevc, ResolvedBackend::Software), "libx265");
    assert_eq!(encoder_name(Codec::H264, ResolvedBackend::Vaapi), "h264_vaapi");
    assert_eq!(encoder_name(Codec::Hevc, ResolvedBackend::Vaapi), "hevc_vaapi");
    assert_eq!(encoder_name(Codec::H264, ResolvedBackend::Nvenc), "h264_nvenc");
    assert_eq!(encoder_name(Codec::Hevc, ResolvedBackend::Nvenc), "hevc_nvenc");
    assert_eq!(encoder_name(Codec::H264, ResolvedBackend::Qsv), "h264_qsv");
    assert_eq!(encoder_name(Codec::Hevc, ResolvedBackend::Qsv), "hevc_qsv");
}

#[test]
fn backend_name_parse_round_trips() {
    for backend in [
        EncoderBackend::Auto,
        EncoderBackend::Software,
        EncoderBackend::Vaapi,
        EncoderBackend::Nvenc,
        EncoderBackend::Qsv,
    ] {
        assert_eq!(EncoderBackend::parse(backend.name()), Some(backend));
    }
    assert_eq!(EncoderBackend::parse("cuda"), None);
}

#[test]
fn x264_preset_comes_from_config() {
    let args = encoder_args(&config(), ResolvedBackend::Software, 1280, 800, None);
    assert_eq!(pair(&args, "-preset"), Some("superfast"));
    let mut c = config();
    c.preset = EncoderPreset::Ultrafast;
    let args = encoder_args(&c, ResolvedBackend::Software, 1280, 800, None);
    assert_eq!(pair(&args, "-preset"), Some("ultrafast"));
}
