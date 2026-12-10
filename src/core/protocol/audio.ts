// RAU1 audio frame parsing — the relay-engine extension channel
// format (the upstream stream protocol has no audio message type,
// so remote audio travels on its own WebSocket endpoint with this
// self-describing frame):
//
//   0  u32 magic "RAU1" | 4 u8 version | 5 u8 codec | 6 u16 channels
//   8  u32 sample rate  | 12 u64 timestamp (microseconds)
//   20 u32 payload length | 24 payload
//
// Codec 1 = PCM signed 16-bit little-endian interleaved.
// Codec 2 = Opus packets (one packet per frame). Header integers
// are big-endian. Pure logic over raw bytes.

export const AUDIO_HEADER_SIZE = 24;
export const AUDIO_CODEC_PCM_S16LE = 1;
export const AUDIO_CODEC_OPUS = 2;

export interface AudioFrame {
  codec: number;
  channels: number;
  sampleRate: number;
  timestampUs: number;
  /** The frame payload (PCM samples or one Opus packet). */
  data: Uint8Array;
}

export function parseAudioFrame(bytes: Uint8Array): AudioFrame | null {
  if (bytes.length < AUDIO_HEADER_SIZE) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0) !== 0x52415531 || view.getUint8(4) !== 1) return null;
  const length = view.getUint32(20);
  if (length !== bytes.length - AUDIO_HEADER_SIZE) return null;
  return {
    codec: view.getUint8(5),
    channels: view.getUint16(6),
    sampleRate: view.getUint32(8),
    timestampUs: Number(view.getBigUint64(12)),
    data: bytes.subarray(AUDIO_HEADER_SIZE),
  };
}
