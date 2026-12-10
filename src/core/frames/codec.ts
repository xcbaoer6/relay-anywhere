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

/**
 * Stream codec negotiation: given the codec the engine is streaming
 * now, the codecs it can switch to, and whether this browser can
 * decode HEVC, decide the `codec` stream parameter to ask for —
 * or null to leave the stream exactly as the engine configured it.
 *
 * The only switch that matters: the engine is on HEVC, this browser
 * cannot decode HEVC, and the engine can fall back to H.264. When
 * the browser can decode HEVC the engine's configured codec stands
 * either way (asking for HEVC explicitly would only restart the
 * encoder for nothing when it already is the configured codec).
 */
export function chooseNegotiatedCodec(
  active: string | undefined,
  supported: readonly string[] | undefined,
  browserHevc: boolean,
): 'hevc' | 'h264' | null {
  if (active !== 'hevc' || browserHevc) return null;
  return supported?.includes('h264') ? 'h264' : null;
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
