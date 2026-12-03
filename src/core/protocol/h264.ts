// H.264 helpers: derive the WebCodecs codec string from a keyframe's SPS.
import { CodecError } from './nsl1.js';

/** Find the first SPS (NAL type 7) in an Annex B access unit; returns its offset/length. */
export function findSps(unit: Uint8Array): { offset: number; length: number } | null {
  for (let i = 0; i + 3 < unit.length; i++) {
    let nal = -1;
    if (unit[i] === 0 && unit[i + 1] === 0 && unit[i + 2] === 1) nal = i + 3;
    else if (i + 4 < unit.length && unit[i] === 0 && unit[i + 1] === 0 && unit[i + 2] === 0 && unit[i + 3] === 1) nal = i + 4;
    if (nal < 0 || nal >= unit.length) continue;
    if ((unit[nal]! & 31) === 7) {
      // SPS runs to the next start code or end of unit.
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

/** `avc1.PPCCLL` codec string from the SPS inside a keyframe access unit. */
export function codecStringFromKeyframe(unit: Uint8Array): string {
  const sps = findSps(unit);
  if (!sps || sps.length < 4) throw new CodecError('Keyframe is missing SPS');
  const hex = (n: number) => unit[sps.offset + n]!.toString(16).padStart(2, '0');
  return `avc1.${hex(1)}${hex(2)}${hex(3)}`;
}
