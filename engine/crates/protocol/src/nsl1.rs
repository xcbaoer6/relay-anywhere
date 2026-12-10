//! NSL1 codec: 20-byte header + typed payloads.
//!
//! File-size note (repo split rule): encode and parse live in this
//! one file on purpose — the wire layout is defined exactly once,
//! and the two directions must never drift into two sources of
//! truth. It is a single responsibility: the NSL1 message codec.
//!
//! Header layout (all integers big-endian):
//!   0  u32 magic "NSL1" | 4 u8 version | 5 u8 type | 6 u16 flags
//!   8  u32 generation   | 12 u32 sequence | 16 u32 payload length
//!
//! Message types: Frame=1, Ack=2, Input=3, ControlReady=4,
//! InputResponse=5, Cursor=6, Clipboard=7, KeyframeRequest=8
//! (client->engine), CursorPosition=9 (engine->client, only sent to
//! streams that opted in with `cursor=1`). The validation rules mirror
//! the portal-side codec exactly, so a message this engine emits is
//! always one the portal accepts, and vice versa.

pub const MAGIC: u32 = 0x4E53_4C31; // "NSL1"
pub const VERSION: u8 = 1;
pub const HEADER_SIZE: usize = 20;
pub const MAX_PAYLOAD: usize = 8_388_608 + 12;

pub const TYPE_FRAME: u8 = 1;
pub const TYPE_ACK: u8 = 2;
pub const TYPE_INPUT: u8 = 3;
pub const TYPE_CONTROL_READY: u8 = 4;
pub const TYPE_INPUT_RESPONSE: u8 = 5;
pub const TYPE_CURSOR: u8 = 6;
pub const TYPE_CLIPBOARD: u8 = 7;
pub const TYPE_KEYFRAME_REQUEST: u8 = 8;
pub const TYPE_CURSOR_POSITION: u8 = 9;

/// Input application outcome, carried by InputResponse payloads.
pub const STATUS_APPLIED: u8 = 0;
pub const STATUS_INVALID: u8 = 1;
pub const STATUS_UNSUPPORTED: u8 = 2;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CodecError(pub &'static str);

impl std::fmt::Display for CodecError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "codec error: {}", self.0)
    }
}
impl std::error::Error for CodecError {}

type Result<T> = std::result::Result<T, CodecError>;

fn be_u16(b: &[u8], off: usize) -> u16 {
    u16::from_be_bytes([b[off], b[off + 1]])
}
fn be_u32(b: &[u8], off: usize) -> u32 {
    u32::from_be_bytes([b[off], b[off + 1], b[off + 2], b[off + 3]])
}
fn be_u64(b: &[u8], off: usize) -> u64 {
    let mut a = [0u8; 8];
    a.copy_from_slice(&b[off..off + 8]);
    u64::from_be_bytes(a)
}

fn encode_envelope(msg_type: u8, flags: u16, generation: u32, sequence: u32, payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(HEADER_SIZE + payload.len());
    out.extend_from_slice(&MAGIC.to_be_bytes());
    out.push(VERSION);
    out.push(msg_type);
    out.extend_from_slice(&flags.to_be_bytes());
    out.extend_from_slice(&generation.to_be_bytes());
    out.extend_from_slice(&sequence.to_be_bytes());
    out.extend_from_slice(&(payload.len() as u32).to_be_bytes());
    out.extend_from_slice(payload);
    out
}

struct Envelope {
    msg_type: u8,
    flags: u16,
    generation: u32,
    sequence: u32,
}

fn parse_envelope(data: &[u8]) -> Result<(Envelope, &[u8])> {
    if data.len() < HEADER_SIZE || data.len() > HEADER_SIZE + MAX_PAYLOAD {
        return Err(CodecError("invalid message length"));
    }
    let msg_type = data[5];
    let size = be_u32(data, 16) as usize;
    if be_u32(data, 0) != MAGIC
        || data[4] != VERSION
        || !(1..=9).contains(&msg_type)
        || be_u32(data, 8) == 0
        || size != data.len() - HEADER_SIZE
    {
        return Err(CodecError("invalid message envelope"));
    }
    let flags = be_u16(data, 6);
    if flags > 0 && msg_type != TYPE_FRAME {
        return Err(CodecError("flags set on a non-frame message"));
    }
    Ok((
        Envelope {
            msg_type,
            flags,
            generation: be_u32(data, 8),
            sequence: be_u32(data, 12),
        },
        &data[HEADER_SIZE..],
    ))
}

/// Messages the engine sends to a connected client.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ServerMessage {
    Frame {
        generation: u32,
        sequence: u32,
        keyframe: bool,
        width: u16,
        height: u16,
        /// Engine timestamp, microseconds.
        timestamp_us: u64,
        /// H.264 or HEVC Annex B access unit (codec fixed per stream).
        data: Vec<u8>,
    },
    Cursor {
        generation: u32,
        width: u16,
        height: u16,
        hot_x: u16,
        hot_y: u16,
        /// RGBA pixels (non-premultiplied), width*height*4 bytes.
        pixels: Vec<u8>,
    },
    ControlReady {
        generation: u32,
        width: u16,
        height: u16,
    },
    InputResponse {
        generation: u32,
        sequence: u32,
        status: u8,
    },
    ClipboardNotice {
        generation: u32,
    },
    /// Remote pointer position, normalised to 0..=65535 across the
    /// streamed picture. Lets watchers see where an agent (or another
    /// controller) is pointing; the shape rides the Cursor message.
    CursorPosition {
        generation: u32,
        x: u16,
        y: u16,
    },
}

impl ServerMessage {
    pub fn encode(&self) -> Vec<u8> {
        match self {
            ServerMessage::Frame {
                generation,
                sequence,
                keyframe,
                width,
                height,
                timestamp_us,
                data,
            } => {
                let mut payload = Vec::with_capacity(12 + data.len());
                payload.extend_from_slice(&width.to_be_bytes());
                payload.extend_from_slice(&height.to_be_bytes());
                payload.extend_from_slice(&timestamp_us.to_be_bytes());
                payload.extend_from_slice(data);
                encode_envelope(TYPE_FRAME, u16::from(*keyframe), *generation, *sequence, &payload)
            }
            ServerMessage::Cursor {
                generation,
                width,
                height,
                hot_x,
                hot_y,
                pixels,
            } => {
                let mut payload = Vec::with_capacity(8 + pixels.len());
                payload.extend_from_slice(&width.to_be_bytes());
                payload.extend_from_slice(&height.to_be_bytes());
                payload.extend_from_slice(&hot_x.to_be_bytes());
                payload.extend_from_slice(&hot_y.to_be_bytes());
                payload.extend_from_slice(pixels);
                encode_envelope(TYPE_CURSOR, 0, *generation, 0, &payload)
            }
            ServerMessage::ControlReady {
                generation,
                width,
                height,
            } => {
                let mut payload = Vec::with_capacity(4);
                payload.extend_from_slice(&width.to_be_bytes());
                payload.extend_from_slice(&height.to_be_bytes());
                encode_envelope(TYPE_CONTROL_READY, 0, *generation, 0, &payload)
            }
            ServerMessage::InputResponse {
                generation,
                sequence,
                status,
            } => encode_envelope(TYPE_INPUT_RESPONSE, 0, *generation, *sequence, &[*status]),
            ServerMessage::ClipboardNotice { generation } => {
                encode_envelope(TYPE_CLIPBOARD, 0, *generation, 0, &[])
            }
            ServerMessage::CursorPosition { generation, x, y } => {
                let mut payload = Vec::with_capacity(4);
                payload.extend_from_slice(&x.to_be_bytes());
                payload.extend_from_slice(&y.to_be_bytes());
                encode_envelope(TYPE_CURSOR_POSITION, 0, *generation, 0, &payload)
            }
        }
    }

    /// Decode and validate a server-bound message (used by tests and by
    /// tooling that inspects an engine stream from the client side).
    pub fn parse(data: &[u8]) -> Result<ServerMessage> {
        let (env, payload) = parse_envelope(data)?;
        match env.msg_type {
            TYPE_FRAME => {
                if payload.len() < 13 || env.sequence == 0 {
                    return Err(CodecError("invalid frame header"));
                }
                let width = be_u16(payload, 0);
                let height = be_u16(payload, 2);
                let timestamp_us = be_u64(payload, 4);
                if width == 0 || height == 0 {
                    return Err(CodecError("invalid frame header"));
                }
                Ok(ServerMessage::Frame {
                    generation: env.generation,
                    sequence: env.sequence,
                    keyframe: env.flags == 1,
                    width,
                    height,
                    timestamp_us,
                    data: payload[12..].to_vec(),
                })
            }
            TYPE_CURSOR => {
                if payload.len() < 8 || env.sequence != 0 {
                    return Err(CodecError("invalid cursor envelope"));
                }
                let width = be_u16(payload, 0);
                let height = be_u16(payload, 2);
                if width > 256 || height > 256 || payload.len() != 8 + width as usize * height as usize * 4 {
                    return Err(CodecError("invalid cursor image"));
                }
                Ok(ServerMessage::Cursor {
                    generation: env.generation,
                    width,
                    height,
                    hot_x: be_u16(payload, 4),
                    hot_y: be_u16(payload, 6),
                    pixels: payload[8..].to_vec(),
                })
            }
            TYPE_CONTROL_READY => {
                if payload.len() != 4 || env.sequence != 0 || be_u16(payload, 0) == 0 || be_u16(payload, 2) == 0 {
                    return Err(CodecError("invalid ready message"));
                }
                Ok(ServerMessage::ControlReady {
                    generation: env.generation,
                    width: be_u16(payload, 0),
                    height: be_u16(payload, 2),
                })
            }
            TYPE_INPUT_RESPONSE => {
                if payload.len() != 1 || env.sequence == 0 || payload[0] > 2 {
                    return Err(CodecError("invalid input response"));
                }
                Ok(ServerMessage::InputResponse {
                    generation: env.generation,
                    sequence: env.sequence,
                    status: payload[0],
                })
            }
            TYPE_CLIPBOARD => {
                if !payload.is_empty() || env.sequence != 0 {
                    return Err(CodecError("invalid clipboard notice"));
                }
                Ok(ServerMessage::ClipboardNotice {
                    generation: env.generation,
                })
            }
            TYPE_CURSOR_POSITION => {
                if payload.len() != 4 || env.sequence != 0 {
                    return Err(CodecError("invalid cursor position"));
                }
                Ok(ServerMessage::CursorPosition {
                    generation: env.generation,
                    x: be_u16(payload, 0),
                    y: be_u16(payload, 2),
                })
            }
            _ => Err(CodecError("not a server-bound message type")),
        }
    }
}

/// Messages a client sends to the engine.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ClientMessage {
    Ack {
        generation: u32,
        sequence: u32,
        /// Viewer wait hint, microseconds, when the client sends it.
        viewer_wait_us: Option<u32>,
    },
    Input {
        generation: u32,
        sequence: u32,
        /// Exactly one 16-byte input record.
        record: [u8; 16],
    },
    /// Viewer lost decoder state (queue overflow, decode error) and
    /// needs a fresh keyframe to resume.
    KeyframeRequest {
        generation: u32,
    },
}

impl ClientMessage {
    pub fn parse(data: &[u8]) -> Result<ClientMessage> {
        let (env, payload) = parse_envelope(data)?;
        match env.msg_type {
            TYPE_ACK => {
                let viewer_wait_us = match payload.len() {
                    0 => None,
                    4 => Some(be_u32(payload, 0)),
                    _ => return Err(CodecError("invalid ack payload")),
                };
                Ok(ClientMessage::Ack {
                    generation: env.generation,
                    sequence: env.sequence,
                    viewer_wait_us,
                })
            }
            TYPE_INPUT => {
                if payload.len() != 16 {
                    return Err(CodecError("invalid input payload"));
                }
                let mut record = [0u8; 16];
                record.copy_from_slice(payload);
                Ok(ClientMessage::Input {
                    generation: env.generation,
                    sequence: env.sequence,
                    record,
                })
            }
            TYPE_KEYFRAME_REQUEST => {
                if !payload.is_empty() {
                    return Err(CodecError("invalid keyframe request"));
                }
                Ok(ClientMessage::KeyframeRequest {
                    generation: env.generation,
                })
            }
            _ => Err(CodecError("not a client-bound message type")),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cursor_position_round_trip() {
        let msg = ServerMessage::CursorPosition { generation: 3, x: 32768, y: 65535 };
        assert_eq!(ServerMessage::parse(&msg.encode()).unwrap(), msg);
    }

    #[test]
    fn keyframe_request_round_trip() {
        // Client messages have no encoder on this side; build by hand.
        let bytes = encode_envelope(TYPE_KEYFRAME_REQUEST, 0, 2, 0, &[]);
        assert_eq!(
            ClientMessage::parse(&bytes).unwrap(),
            ClientMessage::KeyframeRequest { generation: 2 }
        );
    }

    #[test]
    fn cursor_position_rejected_as_client_message() {
        let bytes = encode_envelope(TYPE_CURSOR_POSITION, 0, 1, 0, &[0, 1, 0, 2]);
        assert!(ClientMessage::parse(&bytes).is_err());
    }
}
