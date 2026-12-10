// Tests for the sibling module; split out to keep each file
// single-responsibility and under the size limit.

use super::*;
use relay_engine_ports::{EncoderBackend, EncoderPreset, RateControl};
use std::time::Duration;

fn config() -> EncoderConfig {
    EncoderConfig {
        codec: Codec::H264,
        fps: 30,
        rate: RateControl { target_bps: 2_000_000, peak_ratio_x100: 135 },
        scale_num: 1,
        scale_den: 1,
        backend: EncoderBackend::Software,
        preset: EncoderPreset::Ultrafast,
    }
}

fn frame(width: u32, height: u32, timestamp_us: u64) -> RawFrame {
    // A gradient, not a solid fill, so the encoder does real work.
    let mut data = vec![0u8; (width * height * 4) as usize];
    for y in 0..height {
        for x in 0..width {
            let i = ((y * width + x) * 4) as usize;
            data[i] = (x % 256) as u8;
            data[i + 1] = (y % 256) as u8;
            data[i + 2] = ((x + y) % 256) as u8;
            data[i + 3] = 255;
        }
    }
    RawFrame { width, height, stride: width as usize * 4, data, timestamp_us }
}

#[test]
fn one_frame_yields_a_keyframe_packet_with_its_timestamp() {
    let mut encoder = FfmpegEncoder::new(config());
    assert_eq!(encoder.backend_name(), "libx264");
    let packets = encoder.take_packets();
    encoder.submit(&frame(320, 240, 123_456)).expect("submit");
    let packet = packets
        .recv_timeout(Duration::from_secs(5))
        .expect("keyframe packet");
    assert!(packet.keyframe);
    assert_eq!(packet.codec, Codec::H264);
    assert_eq!(packet.timestamp_us, 123_456);
    assert_eq!((packet.width, packet.height), (320, 240));
    assert!(!packet.data.is_empty());
}

#[test]
fn scaled_output_reports_scaled_dimensions() {
    let mut c = config();
    c.scale_num = 1;
    c.scale_den = 2;
    let mut encoder = FfmpegEncoder::new(c);
    let packets = encoder.take_packets();
    encoder.submit(&frame(320, 240, 7)).expect("submit");
    let packet = packets.recv_timeout(Duration::from_secs(5)).expect("packet");
    assert!(packet.keyframe);
    assert_eq!((packet.width, packet.height), (160, 120));
}

#[test]
fn timestamps_pair_in_submission_order() {
    let mut encoder = FfmpegEncoder::new(config());
    let packets = encoder.take_packets();
    for ts in [1_000u64, 34_000, 67_000] {
        encoder.submit(&frame(320, 240, ts)).expect("submit");
    }
    let stamps: Vec<u64> = (0..3)
        .map(|_| {
            packets
                .recv_timeout(Duration::from_secs(5))
                .expect("packet")
                .timestamp_us
        })
        .collect();
    assert_eq!(stamps, vec![1_000, 34_000, 67_000]);
}

#[test]
fn request_keyframe_and_reconfigure_restart_cleanly() {
    let mut encoder = FfmpegEncoder::new(config());
    let packets = encoder.take_packets();
    encoder.submit(&frame(320, 240, 1)).expect("submit");
    let first = packets.recv_timeout(Duration::from_secs(5)).expect("packet");
    assert!(first.keyframe);

    encoder.request_keyframe();
    encoder.submit(&frame(320, 240, 2)).expect("submit after keyframe request");
    let second = packets.recv_timeout(Duration::from_secs(5)).expect("packet");
    assert!(second.keyframe, "restart must produce a keyframe");
    assert_eq!(second.timestamp_us, 2);

    let mut c = config();
    c.rate.target_bps = 500_000;
    c.scale_num = 1;
    c.scale_den = 2;
    encoder.reconfigure(c);
    assert_eq!(encoder.config(), c);
    encoder.submit(&frame(320, 240, 3)).expect("submit after reconfigure");
    let third = packets.recv_timeout(Duration::from_secs(5)).expect("packet");
    assert!(third.keyframe);
    assert_eq!((third.width, third.height), (160, 120));
    assert_eq!(third.timestamp_us, 3);
}

#[test]
fn hevc_software_encodes_a_keyframe() {
    let mut c = config();
    c.codec = Codec::Hevc;
    let mut encoder = FfmpegEncoder::new(c);
    assert_eq!(encoder.backend_name(), "libx265");
    let packets = encoder.take_packets();
    encoder.submit(&frame(320, 240, 42)).expect("submit");
    let packet = packets.recv_timeout(Duration::from_secs(5)).expect("packet");
    assert!(packet.keyframe);
    assert_eq!(packet.timestamp_us, 42);
}

#[test]
fn dead_ffmpeg_errors_once_then_recovers_on_next_submit() {
    let mut encoder = FfmpegEncoder::new(config());
    let packets = encoder.take_packets();
    encoder.submit(&frame(320, 240, 1)).expect("submit");
    let _ = packets.recv_timeout(Duration::from_secs(5)).expect("packet");

    // Kill ffmpeg out from under the encoder.
    let running = encoder.running.as_mut().expect("running");
    running.child.kill().expect("kill ffmpeg");
    std::thread::sleep(Duration::from_millis(100));

    assert!(encoder.submit(&frame(320, 240, 2)).is_err(), "death must surface");
    encoder.submit(&frame(320, 240, 3)).expect("recovery submit");
    // Drain until the recovery keyframe (a stale packet from the
    // killed pipeline may still be queued ahead of it).
    loop {
        let packet = packets.recv_timeout(Duration::from_secs(5)).expect("packet");
        if packet.timestamp_us == 3 {
            assert!(packet.keyframe);
            break;
        }
    }
}

#[test]
fn repeated_early_deaths_abandon_the_backend() {
    let mut t = FailureTracker::default();
    for round in 0..DEATHS_BEFORE_SOFTWARE {
        t.on_pipeline_started();
        for _ in 0..10 {
            t.on_submit_ok();
        }
        let abandon = t.on_death();
        assert_eq!(abandon, round + 1 == DEATHS_BEFORE_SOFTWARE);
    }
}

#[test]
fn a_healthy_run_clears_the_death_count() {
    let mut t = FailureTracker::default();
    // Two early deaths, then a pipeline that survives a full GOP
    // and dies late: the count must reset, not accumulate forever.
    for _ in 0..2 {
        t.on_pipeline_started();
        assert!(!t.on_death());
    }
    t.on_pipeline_started();
    for _ in 0..EARLY_DEATH_SUBMITS {
        t.on_submit_ok();
    }
    assert!(!t.on_death());
    // One more early death after that is the first, not the third.
    t.on_pipeline_started();
    assert!(!t.on_death());
}
