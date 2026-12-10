// RFL1 file frame codec — the relay-engine extension channel
// format for file transfer (the upstream stream protocol has no
// file message type, so files travel on their own WebSocket
// endpoint with this self-describing frame):
//
//   0  u32 magic "RFL1" | 4 u8 version | 5 u8 kind | 6 u16 reserved
//   8  u32 transfer id | 12 u64 declared total size (meta frames)
//   20 u32 payload length | 24 payload
//
// Transfer dialogue:
//   upload   — MetaUpload (JSON {"name","size"}), Chunk frames,
//              End (payload = the file's 32-byte SHA-256). The
//              engine answers Progress after each chunk and Done
//              once the file is stored and its hash verified.
//   download — DownloadRequest (JSON {"name"}); the engine answers
//              MetaDownload, Chunk frames, End.
//   either   — Error (JSON {"error","detail"}) aborts the transfer.
//
// Header integers are big-endian. Pure logic over raw bytes.

export const FILE_HEADER_SIZE = 24;
export const MAX_FILE_CHUNK_BYTES = 64 * 1024;

export const FileKind = {
  MetaUpload: 1,
  Chunk: 2,
  End: 3,
  DownloadRequest: 4,
  MetaDownload: 5,
  Error: 6,
  Progress: 7,
  Done: 8,
} as const;

export interface FileFrame {
  kind: number;
  transferId: number;
  /** Declared total size on meta frames; bytes received on Progress. */
  total: number;
  payload: Uint8Array;
}

export function encodeFileFrame(frame: FileFrame): Uint8Array {
  const out = new Uint8Array(FILE_HEADER_SIZE + frame.payload.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, 0x52464c31);
  view.setUint8(4, 1);
  view.setUint8(5, frame.kind);
  view.setUint32(8, frame.transferId);
  view.setBigUint64(12, BigInt(frame.total));
  view.setUint32(20, frame.payload.length);
  out.set(frame.payload, FILE_HEADER_SIZE);
  return out;
}

export function parseFileFrame(bytes: Uint8Array): FileFrame | null {
  if (bytes.length < FILE_HEADER_SIZE) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0) !== 0x52464c31 || view.getUint8(4) !== 1) return null;
  const length = view.getUint32(20);
  if (length !== bytes.length - FILE_HEADER_SIZE) return null;
  return {
    kind: view.getUint8(5),
    transferId: view.getUint32(8),
    total: Number(view.getBigUint64(12)),
    payload: bytes.subarray(FILE_HEADER_SIZE),
  };
}

/** The received-byte count a Progress frame carries (u64 payload). */
export function progressBytes(frame: FileFrame): number {
  if (frame.payload.length === 8) {
    return Number(new DataView(frame.payload.buffer, frame.payload.byteOffset).getBigUint64(0));
  }
  return frame.total;
}
