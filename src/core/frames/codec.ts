// Codec detection for a keyframe access unit: the frame payload is
// Annex B bytes whose NAL headers say which codec they carry —
// H.264 SPS is NAL type 7 with a 1-byte header, HEVC SPS is type 33
// with a 2-byte header. Detection is how the pipeline stays correct
// if a future engine emits HEVC: same frames, different codec string.
import { codecStringFromKeyframe, findSps } from '../protocol/h264.js';
import { findHevcNal, HEVC_NAL, hevcCodecStringFromKeyframe } from '../protocol/hevc.js';

export type FrameCodecKind = 'h264' | 'hevc';

export interface DetectedCodec {
  kind: FrameCodecKind;
  /** WebCodecs codec string, e.g. `avc1.640028` or `hvc1.1.6.L123.B0`. */
  codec: string;
}

export function detectCodecFromKeyframe(unit: Uint8Array): DetectedCodec | null {
  if (findHevcNal(unit, HEVC_NAL.VPS) && findHevcNal(unit, HEVC_NAL.SPS)) {
    const codec = hevcCodecStringFromKeyframe(unit);
    return codec ? { kind: 'hevc', codec } : null;
  }
  if (findSps(unit)) {
    try {
      return { kind: 'h264', codec: codecStringFromKeyframe(unit) };
    } catch {
      return null;
    }
  }
  return null;
}
