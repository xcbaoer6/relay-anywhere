//! File channel framing — a relay-engine extension, deliberately
//! NOT part of NSL1: the upstream stream protocol has no file
//! message type, so files travel on their own WebSocket endpoint
//! (`/files`) with this self-describing frame:
//!
//!   0  u32 magic "RFL1" | 4 u8 version | 5 u8 kind | 6 u16 reserved
//!   8  u32 transfer id | 12 u64 declared total size (meta frames)
//!   20 u32 payload length | 24 payload
//!
//! All header integers big-endian, matching the NSL1 convention.
//! Transfer dialogue:
//!   upload   — client sends MetaUpload (JSON {"name","size"}),
//!              Chunk frames, then End (payload = the file's 32-byte
//!              SHA-256). The engine answers Progress (payload = u64
//!              bytes received) after each chunk and Done (JSON
//!              {"name","size"}) once the file is stored and its
//!              hash verified.
//!   download — client sends DownloadRequest (JSON {"name"}); the
//!              engine answers MetaDownload, Chunk frames, End.
//!   either   — Error (JSON {"error","detail"}) aborts the transfer.
//!
//! The store behind the channel only ever sees bare file names and
//! enforces its own size cap; this module is framing only.

pub const FILE_MAGIC: u32 = 0x5246_4c31; // "RFL1"
pub const FILE_VERSION: u8 = 1;
pub const FILE_HEADER_SIZE: usize = 24;
/// One chunk frame carries at most this many payload bytes.
pub const MAX_CHUNK_BYTES: usize = 64 * 1024;

pub const KIND_META_UPLOAD: u8 = 1;
pub const KIND_CHUNK: u8 = 2;
pub const KIND_END: u8 = 3;
pub const KIND_DOWNLOAD_REQUEST: u8 = 4;
pub const KIND_META_DOWNLOAD: u8 = 5;
pub const KIND_ERROR: u8 = 6;
pub const KIND_PROGRESS: u8 = 7;
pub const KIND_DONE: u8 = 8;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileFrame {
    pub kind: u8,
    pub transfer_id: u32,
    /// Declared total file size on meta frames; bytes received on
    /// Progress frames; 0 elsewhere.
    pub total: u64,
    pub payload: Vec<u8>,
}

impl FileFrame {
    pub fn new(kind: u8, transfer_id: u32, payload: Vec<u8>) -> FileFrame {
        FileFrame { kind, transfer_id, total: 0, payload }
    }

    pub fn meta(kind: u8, transfer_id: u32, total: u64, payload: Vec<u8>) -> FileFrame {
        FileFrame { kind, transfer_id, total, payload }
    }

    pub fn encode(&self) -> Vec<u8> {
        let mut out = Vec::with_capacity(FILE_HEADER_SIZE + self.payload.len());
        out.extend_from_slice(&FILE_MAGIC.to_be_bytes());
        out.push(FILE_VERSION);
        out.push(self.kind);
        out.extend_from_slice(&0u16.to_be_bytes());
        out.extend_from_slice(&self.transfer_id.to_be_bytes());
        out.extend_from_slice(&self.total.to_be_bytes());
        out.extend_from_slice(&(self.payload.len() as u32).to_be_bytes());
        out.extend_from_slice(&self.payload);
        out
    }

    pub fn parse(data: &[u8]) -> Result<FileFrame, &'static str> {
        if data.len() < FILE_HEADER_SIZE {
            return Err("file frame too short");
        }
        let be32 = |off: usize| u32::from_be_bytes([data[off], data[off + 1], data[off + 2], data[off + 3]]);
        if be32(0) != FILE_MAGIC || data[4] != FILE_VERSION {
            return Err("invalid file frame envelope");
        }
        let len = be32(20) as usize;
        if len != data.len() - FILE_HEADER_SIZE {
            return Err("file payload length mismatch");
        }
        let mut total = [0u8; 8];
        total.copy_from_slice(&data[12..20]);
        Ok(FileFrame {
            kind: data[5],
            transfer_id: be32(8),
            total: u64::from_be_bytes(total),
            payload: data[FILE_HEADER_SIZE..].to_vec(),
        })
    }
}
