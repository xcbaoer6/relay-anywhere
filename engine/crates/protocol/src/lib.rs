//! Wire protocol for the relay engine: the NSL1 message codec and the
//! 16-byte input record layout. Pure functions only — no I/O, no global
//! state — so the whole crate is unit-testable in isolation.
//!
//! The byte layout is the public host protocol the portal already
//! speaks: 20-byte big-endian header (magic "NSL1", version, type,
//! flags, generation, sequence, payload length) followed by a typed
//! payload. This crate implements the engine (server) side of it.

pub mod audio;
pub mod files;
pub mod input_records;
pub mod nsl1;

pub use input_records::{InputRecord, RecordError};
pub use nsl1::{ClientMessage, CodecError, ServerMessage, STATUS_APPLIED, STATUS_INVALID, STATUS_UNSUPPORTED};
