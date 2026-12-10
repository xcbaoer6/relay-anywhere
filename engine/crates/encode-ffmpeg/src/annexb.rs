//! Annex B access-unit splitting: ffmpeg emits a byte stream; the
//! wire protocol wants one access unit per frame message. With AUDs
//! enabled (`aud=1`) each access unit starts with an access unit
//! delimiter NAL, which makes splitting exact.

use relay_engine_ports::Codec;

/// Find the offset of the next start code (00 00 01 or 00 00 00 01)
/// at or after `from`, returning (offset, prefix length).
fn find_start_code(data: &[u8], from: usize) -> Option<(usize, usize)> {
    let mut i = from;
    while i + 3 <= data.len() {
        if data[i] == 0 && data[i + 1] == 0 {
            if data[i + 2] == 1 {
                return Some((i, 3));
            }
            if i + 4 <= data.len() && data[i + 2] == 0 && data[i + 3] == 1 {
                return Some((i, 4));
            }
        }
        i += 1;
    }
    None
}

fn nal_type(codec: Codec, data: &[u8], offset: usize, prefix: usize) -> u8 {
    let start = offset + prefix;
    if start >= data.len() {
        return 0;
    }
    match codec {
        Codec::H264 => data[start] & 0x1F,
        Codec::Hevc => {
            if start + 1 >= data.len() {
                0
            } else {
                (data[start] >> 1) & 0x3F
            }
        }
    }
}

fn is_aud(codec: Codec, data: &[u8], offset: usize, prefix: usize) -> bool {
    match codec {
        Codec::H264 => nal_type(codec, data, offset, prefix) == 9,
        Codec::Hevc => nal_type(codec, data, offset, prefix) == 35,
    }
}

/// True when the access unit carries an IDR frame (or, for HEVC, any
/// IRAP picture), i.e. a decoder can start here.
pub fn is_keyframe(codec: Codec, au: &[u8]) -> bool {
    let mut pos = 0;
    while let Some((off, prefix)) = find_start_code(au, pos) {
        let t = nal_type(codec, au, off, prefix);
        let key = match codec {
            Codec::H264 => t == 5,
            Codec::Hevc => (19..=21).contains(&t),
        };
        if key {
            return true;
        }
        pos = off + prefix;
    }
    false
}

pub struct AuSplitter {
    buf: Vec<u8>,
}

impl AuSplitter {
    pub fn new() -> AuSplitter {
        AuSplitter { buf: Vec::new() }
    }

    /// Feed stream bytes; returns every access unit completed by them.
    /// An access unit is complete when the next AUD appears.
    pub fn push(&mut self, data: &[u8]) -> Vec<Vec<u8>> {
        self.buf.extend_from_slice(data);
        let mut out = Vec::new();
        loop {
            // Find the second AUD: everything before it is one AU.
            let Some((first_off, first_prefix)) = find_start_code(&self.buf, 0) else {
                break;
            };
            if !is_aud_for_stream(&self.buf, first_off, first_prefix) {
                // Not aligned yet: drop up to the first start code and
                // wait — the first AU begins at its first NAL only if
                // it starts with an AUD; encoders here always emit
                // AUDs, so a non-AUD head means stream start garbage.
                // Keep buffering instead of guessing.
                break;
            }
            let mut scan = first_off + first_prefix;
            let mut split_at = None;
            while let Some((off, prefix)) = find_start_code(&self.buf, scan) {
                if is_aud_for_stream(&self.buf, off, prefix) {
                    split_at = Some(off);
                    break;
                }
                scan = off + prefix;
            }
            let Some(split) = split_at else { break };
            let au: Vec<u8> = self.buf.drain(..split).collect();
            if !au.is_empty() {
                out.push(au);
            }
        }
        out
    }

    pub fn finish(mut self) -> Option<Vec<u8>> {
        if self.buf.is_empty() {
            None
        } else {
            Some(std::mem::take(&mut self.buf))
        }
    }
}

// The splitter is codec-agnostic: both AUD types are checked against
// both codecs' values because an AU head is identified structurally —
// H.264 AUD is type 9 with a 1-byte header, HEVC AUD is type 35 with a
// 2-byte header; checking both patterns at a start code is unambiguous
// for streams this encoder produces (AUD present in both configs).
fn is_aud_for_stream(data: &[u8], offset: usize, prefix: usize) -> bool {
    is_aud(Codec::H264, data, offset, prefix) || is_aud(Codec::Hevc, data, offset, prefix)
}
