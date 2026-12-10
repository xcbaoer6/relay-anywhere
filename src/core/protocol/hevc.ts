// H.265/HEVC helpers: derive the WebCodecs codec string from a
// keyframe's SPS, mirroring h264.ts. The wire protocol's frame
// payload is codec-agnostic Annex B bytes; the viewer detects which
// codec a keyframe carries (see frames/codec.ts) so an HEVC stream
// would decode through the same pipeline. Pure functions only.

/** Remove emulation-prevention bytes (00 00 03 → 00 00) to get RBSP. */
function toRbsp(nal: Uint8Array): Uint8Array {
  const out: number[] = [];
  let zeros = 0;
  for (const byte of nal) {
    if (zeros >= 2 && byte === 3) {
      zeros = 0;
      continue;
    }
    out.push(byte);
    zeros = byte === 0 ? zeros + 1 : 0;
  }
  return new Uint8Array(out);
}

class BitReader {
  private pos = 0;
  constructor(private readonly bytes: Uint8Array) {}
  bit(): number {
    const byte = this.bytes[this.pos >> 3] ?? 0;
    const value = (byte >> (7 - (this.pos & 7))) & 1;
    this.pos += 1;
    return value;
  }
  bits(count: number): number {
    let value = 0;
    for (let i = 0; i < count; i++) value = (value << 1) | this.bit();
    return value;
  }
  /** Unsigned Exp-Golomb. */
  ue(): number {
    let zeros = 0;
    while (this.bit() === 0 && zeros < 31) zeros += 1;
    return (1 << zeros) - 1 + (zeros ? this.bits(zeros) : 0);
  }
}

/** Find the first NAL unit of `type` in an Annex B access unit. */
export function findHevcNal(
  unit: Uint8Array,
  type: number,
): { offset: number; length: number } | null {
  for (let i = 0; i + 3 < unit.length; i++) {
    let nal = -1;
    if (unit[i] === 0 && unit[i + 1] === 0 && unit[i + 2] === 1) nal = i + 3;
    else if (i + 4 < unit.length && unit[i] === 0 && unit[i + 1] === 0 && unit[i + 2] === 0 && unit[i + 3] === 1)
      nal = i + 4;
    if (nal < 0 || nal + 1 >= unit.length) continue;
    // HEVC NAL header: 1 forbidden bit + 6 type bits across the first byte.
    if (((unit[nal]! >> 1) & 0x3f) === type) {
      let end = unit.length;
      for (let j = nal + 1; j + 2 < unit.length; j++) {
        if (unit[j] === 0 && unit[j + 1] === 0 && (unit[j + 2] === 1 || (j + 3 < unit.length && unit[j + 2] === 0 && unit[j + 3] === 1))) {
          end = j;
          break;
        }
      }
      return { offset: nal, length: end - nal };
    }
  }
  return null;
}

export const HEVC_NAL = { VPS: 32, SPS: 33, PPS: 34 } as const;

export interface HevcProfileTierLevel {
  profileSpace: number;
  tier: boolean;
  profileIdc: number;
  /** 32-bit profile compatibility flags, as read from the bitstream. */
  compatibility: number;
  /** The 6 constraint-indicator bytes that follow the compatibility flags. */
  constraints: Uint8Array;
  levelIdc: number;
}

/** Parse the general profile_tier_level out of an SPS NAL unit. */
export function parseSpsProfileTierLevel(spsNal: Uint8Array): HevcProfileTierLevel | null {
  if (spsNal.length < 3) return null;
  try {
    const reader = new BitReader(toRbsp(spsNal.subarray(2)));
    reader.bits(4); // sps_video_parameter_set_id
    reader.bits(3); // max_sub_layers_minus1
    reader.bit(); // sps_temporal_id_nesting_flag
    const profileSpace = reader.bits(2);
    const tier = reader.bit() === 1;
    const profileIdc = reader.bits(5);
    const compatibility = reader.bits(32) >>> 0;
    const constraints = new Uint8Array(6);
    for (let i = 0; i < 6; i++) constraints[i] = reader.bits(8);
    const levelIdc = reader.bits(8);
    return { profileSpace, tier, profileIdc, compatibility, constraints, levelIdc };
  } catch {
    return null;
  }
}

/** Hex of a byte list with trailing zero bytes dropped ('0' when
 *  nothing remains) — the constraint-field trimming of ISO/IEC
 *  14496-15: whole bytes go, a byte like 0xB0 keeps its zero nibble. */
function hexTrimmedBytes(bytes: readonly number[]): string {
  let end = bytes.length;
  while (end > 0 && bytes[end - 1] === 0) end -= 1;
  if (end === 0) return '0';
  return bytes
    .slice(0, end)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function reverseBits32(value: number): number {
  let result = 0;
  for (let i = 0; i < 32; i++) result = (result << 1) | ((value >>> i) & 1);
  return result >>> 0;
}

/**
 * `hvc1.…` codec string from a parsed profile_tier_level, following
 * the RFC 6381 / ISO/IEC 14496-15 construction for HEVC: profile,
 * the compatibility flags bit-reversed and hex-encoded (Main's
 * 0x60000000 becomes '6', Main10's 0x20000000 becomes '4'), tier
 * (L/H) + level, then the constraint bytes as hex with trailing
 * zero bytes dropped.
 */
export function hevcCodecString(ptl: HevcProfileTierLevel): string {
  const profile = ptl.profileSpace === 0 ? `${ptl.profileIdc}` : `${ptl.profileSpace}${ptl.profileIdc}`;
  const compat = reverseBits32(ptl.compatibility).toString(16);
  const tier = ptl.tier ? 'H' : 'L';
  const constraints = hexTrimmedBytes([...ptl.constraints]);
  return `hvc1.${profile}.${compat}.${tier}${ptl.levelIdc}.${constraints}`;
}

/** `hvc1.…` codec string from the SPS inside a keyframe access unit. */
export function hevcCodecStringFromKeyframe(unit: Uint8Array): string | null {
  const sps = findHevcNal(unit, HEVC_NAL.SPS);
  if (!sps) return null;
  const ptl = parseSpsProfileTierLevel(unit.subarray(sps.offset, sps.offset + sps.length));
  // Sanity bounds: a misdetected H.264 slice can alias an HEVC SPS
  // header, but it will not also parse as a plausible profile/level.
  if (!ptl || ptl.profileIdc < 1 || ptl.profileIdc > 16 || ptl.levelIdc === 0) return null;
  return hevcCodecString(ptl);
}
