//! Audio channel framing — a relay-engine extension, deliberately NOT
//! part of NSL1: the upstream stream protocol has no audio message
//! type, so audio travels on its own WebSocket endpoint (`/audio`)
//! with this self-describing frame:
//!
//!   0  u32 magic "RAU1" | 4 u8 version | 5 u8 codec | 6 u16 channels
//!   8  u32 sample rate  | 12 u64 timestamp (microseconds)
//!   20 u32 payload length | 24 payload
//!
//! Codec 1 = PCM signed 16-bit little-endian interleaved.
//! Codec 2 = Opus packets (one packet per frame). All header integers
//! big-endian, matching the NSL1 convention.

pub const AUDIO_MAGIC: u32 = 0x5241_5531; // "RAU1"
pub const AUDIO_VERSION: u8 = 1;
pub const AUDIO_HEADER_SIZE: usize = 24;
pub const CODEC_PCM_S16LE: u8 = 1;
pub const CODEC_OPUS: u8 = 2;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AudioFrame {
    pub codec: u8,
    pub channels: u16,
    pub sample_rate: u32,
    pub timestamp_us: u64,
    pub data: Vec<u8>,
}

impl AudioFrame {
    pub fn encode(&self) -> Vec<u8> {
        let mut out = Vec::with_capacity(AUDIO_HEADER_SIZE + self.data.len());
        out.extend_from_slice(&AUDIO_MAGIC.to_be_bytes());
        out.push(AUDIO_VERSION);
        out.push(self.codec);
        out.extend_from_slice(&self.channels.to_be_bytes());
        out.extend_from_slice(&self.sample_rate.to_be_bytes());
        out.extend_from_slice(&self.timestamp_us.to_be_bytes());
        out.extend_from_slice(&(self.data.len() as u32).to_be_bytes());
        out.extend_from_slice(&self.data);
        out
    }

    pub fn parse(data: &[u8]) -> Result<AudioFrame, &'static str> {
        if data.len() < AUDIO_HEADER_SIZE {
            return Err("audio frame too short");
        }
        let be32 = |off: usize| u32::from_be_bytes([data[off], data[off + 1], data[off + 2], data[off + 3]]);
        if be32(0) != AUDIO_MAGIC || data[4] != AUDIO_VERSION {
            return Err("invalid audio frame envelope");
        }
        let len = be32(20) as usize;
        if len != data.len() - AUDIO_HEADER_SIZE {
            return Err("audio payload length mismatch");
        }
        let mut ts = [0u8; 8];
        ts.copy_from_slice(&data[12..20]);
        Ok(AudioFrame {
            codec: data[5],
            channels: u16::from_be_bytes([data[6], data[7]]),
            sample_rate: be32(8),
            timestamp_us: u64::from_be_bytes(ts),
            data: data[AUDIO_HEADER_SIZE..].to_vec(),
        })
    }
}
