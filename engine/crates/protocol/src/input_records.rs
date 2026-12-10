//! The 16-byte input record layout (all integers big-endian):
//!   0 u8 type | 2 u16 key/button/wheel-axis | 4 i32 wheel-delta/text-codepoint
//!   8 u16 x (0..65535) | 10 u16 y | 12 u16 buttons mask | 14 u16 modifiers mask
//!
//! Coordinates are normalised 0..1 scaled to 0..65535. Wheel deltas are
//! multiples of 120, positive = scroll down. Key codes are USB HID
//! usage IDs (page 0x07), matching the portal-side encoder.

pub const RECORD_SIZE: usize = 16;
pub const MAX_BATCH: usize = 256;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecordError(pub &'static str);

impl std::fmt::Display for RecordError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "input record error: {}", self.0)
    }
}
impl std::error::Error for RecordError {}

type Result<T> = std::result::Result<T, RecordError>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InputRecord {
    KeyDown { key: u16, buttons: u16, modifiers: u16 },
    KeyUp { key: u16, buttons: u16, modifiers: u16 },
    PointerMove { x: u16, y: u16, buttons: u16, modifiers: u16 },
    ButtonDown { button: u16, x: u16, y: u16, buttons: u16, modifiers: u16 },
    ButtonUp { button: u16, x: u16, y: u16, buttons: u16, modifiers: u16 },
    Wheel { horizontal: bool, delta: i32, x: u16, y: u16, buttons: u16, modifiers: u16 },
    ReleaseAll,
    Text { codepoint: u32 },
}

impl InputRecord {
    /// Normalised 0..1 coordinate from the raw 0..65535 wire value.
    pub fn norm(raw: u16) -> f32 {
        raw as f32 / 65535.0
    }

    pub fn decode(bytes: &[u8]) -> Result<InputRecord> {
        if bytes.len() != RECORD_SIZE {
            return Err(RecordError("record must be exactly 16 bytes"));
        }
        let be16 = |off: usize| u16::from_be_bytes([bytes[off], bytes[off + 1]]);
        let be32 = |off: usize| i32::from_be_bytes([bytes[off], bytes[off + 1], bytes[off + 2], bytes[off + 3]]);
        let code = be16(2);
        let x = be16(8);
        let y = be16(10);
        let buttons = be16(12);
        let modifiers = be16(14);
        match bytes[0] {
            1 => Ok(InputRecord::KeyDown { key: code, buttons, modifiers }),
            2 => Ok(InputRecord::KeyUp { key: code, buttons, modifiers }),
            3 => Ok(InputRecord::PointerMove { x, y, buttons, modifiers }),
            4 => {
                if !(1..=3).contains(&code) {
                    return Err(RecordError("button out of range"));
                }
                Ok(InputRecord::ButtonDown { button: code, x, y, buttons, modifiers })
            }
            5 => {
                if !(1..=3).contains(&code) {
                    return Err(RecordError("button out of range"));
                }
                Ok(InputRecord::ButtonUp { button: code, x, y, buttons, modifiers })
            }
            6 => {
                let delta = be32(4);
                if delta % 120 != 0 || !(-1200..=1200).contains(&delta) {
                    return Err(RecordError("wheel delta out of range"));
                }
                Ok(InputRecord::Wheel {
                    horizontal: code == 1,
                    delta,
                    x,
                    y,
                    buttons,
                    modifiers,
                })
            }
            7 => {
                if buttons != 0 || modifiers != 0 {
                    return Err(RecordError("release record must carry zero masks"));
                }
                Ok(InputRecord::ReleaseAll)
            }
            8 => {
                if buttons != 0 || modifiers != 0 {
                    return Err(RecordError("text record must carry zero masks"));
                }
                let cp = be32(4);
                if cp < 1 || cp > 0x10FFFF || (0xD800..=0xDFFF).contains(&cp) {
                    return Err(RecordError("invalid unicode scalar"));
                }
                Ok(InputRecord::Text { codepoint: cp as u32 })
            }
            _ => Err(RecordError("unknown record type")),
        }
    }

    /// Decode a concatenated batch (the HTTP /input body shape).
    pub fn decode_batch(bytes: &[u8]) -> Result<Vec<InputRecord>> {
        if bytes.is_empty() || bytes.len() % RECORD_SIZE != 0 || bytes.len() / RECORD_SIZE > MAX_BATCH {
            return Err(RecordError("invalid batch length"));
        }
        bytes.chunks_exact(RECORD_SIZE).map(InputRecord::decode).collect()
    }
}
