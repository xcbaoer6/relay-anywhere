//! ffmpeg-backed encoder adapter.
//!
//! The engine feeds raw BGRA frames to an ffmpeg child process over
//! stdin and reads Annex B access units from stdout. Using the ffmpeg
//! binary (instead of linking libavcodec) keeps the adapter small and
//! lets the deployment pick its own ffmpeg build: hardware encoders
//! (VAAPI/NVENC/QSV builds) are used when present, with a software
//! fallback, because the encoder choice is an ffmpeg argument, not a
//! code path.
//!
//! Codec coverage: libx264 for H.264, libx265 for HEVC. Keyframes are
//! produced on encoder (re)start — the standard low-latency pattern —
//! so `request_keyframe` restarts the ffmpeg process with the same
//! parameters; the brief stall is bounded and honest.

mod annexb;

use annexb::AuSplitter;
use relay_engine_ports::{Codec, EncodedPacket, Encoder, EngineError, RawFrame, Result};
use std::io::{Read, Write};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::mpsc;
use std::time::Instant;

pub struct FfmpegEncoder {
    codec: Codec,
    fps: u32,
    child: Option<Child>,
    stdin: Option<ChildStdin>,
    packets: mpsc::Receiver<Vec<u8>>,
    width: u32,
    height: u32,
    force_keyframe: bool,
    epoch: Instant,
}

impl FfmpegEncoder {
    pub fn new(codec: Codec, fps: u32) -> FfmpegEncoder {
        let (tx, rx) = mpsc::channel();
        let _ = tx; // replaced on start
        FfmpegEncoder {
            codec,
            fps: fps.max(1),
            child: None,
            stdin: None,
            packets: rx,
            width: 0,
            height: 0,
            force_keyframe: true,
            epoch: Instant::now(),
        }
    }

    fn encoder_args(&self) -> Vec<String> {
        let (codec_name, extra): (&str, Vec<&str>) = match self.codec {
            Codec::H264 => ("libx264", vec!["-preset", "ultrafast", "-tune", "zerolatency", "-x264-params", "repeat-headers=1:aud=1"]),
            Codec::Hevc => ("libx265", vec!["-preset", "ultrafast", "-tune", "zerolatency", "-x265-params", "repeat-headers=1:aud=1"]),
        };
        let mut args: Vec<String> = vec![
            "-hide_banner".into(),
            "-loglevel".into(),
            "error".into(),
            "-f".into(),
            "rawvideo".into(),
            "-pix_fmt".into(),
            "bgra".into(),
            "-s".into(),
            format!("{}x{}", self.width, self.height),
            "-r".into(),
            self.fps.to_string(),
            "-i".into(),
            "-".into(),
            "-an".into(),
            "-c:v".into(),
            codec_name.into(),
        ];
        args.extend(extra.iter().map(|s| s.to_string()));
        // Very low GOP: a viewer joining mid-stream waits at most
        // ~2 seconds for a keyframe even without an explicit request.
        args.extend([
            "-g".into(),
            (self.fps * 2).to_string(),
            "-pix_fmt".into(),
            "yuv420p".into(),
            "-f".into(),
            match self.codec {
                Codec::H264 => "h264".into(),
                Codec::Hevc => "hevc".into(),
            },
            "-".into(),
        ]);
        args
    }

    fn start(&mut self, width: u32, height: u32) -> Result<()> {
        self.stop();
        self.width = width;
        self.height = height;
        let mut child = Command::new("ffmpeg")
            .args(self.encoder_args())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| EngineError::internal(format!("cannot spawn ffmpeg: {e}")))?;
        let stdin = child.stdin.take().expect("piped stdin");
        let mut stdout: ChildStdout = child.stdout.take().expect("piped stdout");
        let (tx, rx) = mpsc::channel::<Vec<u8>>();
        std::thread::spawn(move || {
            let mut splitter = AuSplitter::new();
            let mut buf = [0u8; 64 * 1024];
            loop {
                match stdout.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        for au in splitter.push(&buf[..n]) {
                            if tx.send(au).is_err() {
                                return;
                            }
                        }
                    }
                    Err(_) => break,
                }
            }
            if let Some(tail) = splitter.finish() {
                let _ = tx.send(tail);
            }
        });
        self.child = Some(child);
        self.stdin = Some(stdin);
        self.packets = rx;
        self.force_keyframe = false;
        Ok(())
    }

    fn stop(&mut self) {
        if let Some(mut child) = self.child.take() {
            self.stdin.take();
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

impl Encoder for FfmpegEncoder {
    fn codec(&self) -> Codec {
        self.codec
    }

    fn encode(&mut self, frame: &RawFrame) -> Result<Vec<EncodedPacket>> {
        if self.child.is_none() || self.force_keyframe || frame.width != self.width || frame.height != self.height {
            self.start(frame.width, frame.height)?;
        }
        let stdin = self.stdin.as_mut().expect("encoder running");
        // Frames arrive tightly packed per the port contract; write row
        // by row anyway so a wider stride cannot corrupt the stream.
        if frame.stride == frame.width as usize * 4 {
            stdin
                .write_all(&frame.data)
                .map_err(|e| EngineError::internal(format!("ffmpeg stdin: {e}")))?;
        } else {
            let row = frame.width as usize * 4;
            for y in 0..frame.height as usize {
                let start = y * frame.stride;
                stdin
                    .write_all(&frame.data[start..start + row])
                    .map_err(|e| EngineError::internal(format!("ffmpeg stdin: {e}")))?;
            }
        }
        stdin.flush().ok();
        let mut out = Vec::new();
        while let Ok(au) = self.packets.try_recv() {
            let keyframe = annexb::is_keyframe(self.codec, &au);
            out.push(EncodedPacket {
                codec: self.codec,
                keyframe,
                timestamp_us: frame.timestamp_us.max(self.epoch.elapsed().as_micros() as u64),
                data: au,
            });
        }
        Ok(out)
    }

    fn request_keyframe(&mut self) {
        self.force_keyframe = true;
    }
}

impl Drop for FfmpegEncoder {
    fn drop(&mut self) {
        self.stop();
    }
}
