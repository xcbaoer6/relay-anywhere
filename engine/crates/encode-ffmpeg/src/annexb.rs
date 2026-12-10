//! Annex B access-unit splitting: ffmpeg emits a byte stream; the
//! wire protocol wants one access unit per frame message. With AUDs
//! enabled (`aud=1`) each access unit starts with an access unit
//! delimiter NAL, which makes splitting exact: an access unit is
//! complete when the next AUD appears, or when the reader observes
//! the stream go quiet with a whole access unit buffered (ffmpeg
//! flushes each encoded frame as one write, so a quiet stream means
//! the buffered access unit is finished — waiting for the next
//! frame's AUD would add a full frame period of publish latency).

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
    codec: Codec,
    buf: Vec<u8>,
}

impl AuSplitter {
    pub fn new(codec: Codec) -> AuSplitter {
        AuSplitter { codec, buf: Vec::new() }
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
            if !is_aud(self.codec, &self.buf, first_off, first_prefix) {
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
                if is_aud(self.codec, &self.buf, off, prefix) {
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

    /// True when the buffer holds one access unit that already
    /// carries a slice NAL — i.e. a picture, not just headers. The
    /// reader uses this to decide whether a quiet stream means
    /// "publish now" or "still waiting for the picture".
    pub fn has_pending_picture(&self) -> bool {
        let mut pos = 0;
        while let Some((off, prefix)) = find_start_code(&self.buf, pos) {
            if is_slice(self.codec, &self.buf, off, prefix) {
                return true;
            }
            pos = off + prefix;
        }
        false
    }

    /// Take the buffered access unit whole. Only called when the
    /// stream went quiet (see module docs) or at end of stream.
    pub fn take_pending(&mut self) -> Option<Vec<u8>> {
        if self.buf.is_empty() {
            None
        } else {
            Some(std::mem::take(&mut self.buf))
        }
    }

}

/// True when the NAL at `offset` carries picture data: H.264 coded
/// slice / IDR (types 1 and 5), or any HEVC VCL type (0..=31 covers
/// TRAIL/IDR/CRA pictures; headers and SEI live above 31).
fn is_slice(codec: Codec, data: &[u8], offset: usize, prefix: usize) -> bool {
    let t = nal_type(codec, data, offset, prefix);
    match codec {
        Codec::H264 => t == 1 || t == 5,
        Codec::Hevc => t <= 31,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn partial_access_unit_is_never_completed_by_push() {
        // AUD + IDR header, slice body cut off mid-NAL: push must
        // not emit it. Only the next AUD (or the reader's quiet
        // window) completes an access unit.
        let mut splitter = AuSplitter::new(Codec::H264);
        let partial = [
            0, 0, 0, 1, 0x09, 0x10, // AUD
            0, 0, 0, 1, 0x65, 0x88, 0x84, // IDR slice, truncated
        ];
        assert!(splitter.push(&partial).is_empty());
        assert!(splitter.has_pending_picture());
        // The next frame's AUD completes the first access unit.
        let next = [0, 0, 0, 1, 0x09, 0x10, 0, 0, 0, 1, 0x41, 0x9a];
        let out = splitter.push(&next);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].len(), partial.len());
    }
}
