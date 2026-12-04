// Semantic input events -> 16-byte input records (upstream record layout):
//   0 u8 type | 2 u16 key/button/wheel-axis | 4 i32 wheel-delta/text-codepoint
//   8 u16 x (0..65535) | 10 u16 y | 12 u16 buttons mask | 14 u16 modifiers mask
// Coordinates are normalized 0..1 and scaled to 0..65535. Wheel deltas are
// multiples of 120 and count positive = scroll down (upstream convention).
// Pure functions only.
import { CodecError } from './nsl1.js';

export const INPUT_SIZE = 16;
export const MAX_INPUT_BATCH = 256;

export type InputEvent = (
  | { type: 'keyDown' | 'keyUp'; key: number }
  | { type: 'pointerMove'; x: number; y: number }
  | { type: 'buttonDown' | 'buttonUp'; button: 1 | 2 | 3; x: number; y: number }
  | { type: 'wheel'; axis: 'vertical' | 'horizontal'; delta: number; x: number; y: number }
  | { type: 'releaseAll' }
  | { type: 'text'; codepoint: number }
) & { buttons?: number; modifiers?: number };

const TYPE_CODES: Record<InputEvent['type'], number> = {
  keyDown: 1, keyUp: 2, pointerMove: 3, buttonDown: 4, buttonUp: 5,
  wheel: 6, releaseAll: 7, text: 8,
};

function checkInt(value: number, min: number, max: number, name: string): number {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new CodecError(`Invalid ${name}: ${value}`);
  }
  return value;
}

export function normalizeCoordinate(value: number, name: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new CodecError(`Invalid ${name}: ${value}`);
  }
  return Math.round(value * 65535);
}

export function encodeInputRecord(event: InputEvent): Uint8Array {
  const bytes = new Uint8Array(INPUT_SIZE);
  const view = new DataView(bytes.buffer);
  view.setUint8(0, TYPE_CODES[event.type]);
  const buttons = checkInt(event.buttons ?? 0, 0, 31, 'buttons');
  const modifiers = checkInt(event.modifiers ?? 0, 0, 255, 'modifiers');
  if ((event.type === 'releaseAll' || event.type === 'text') && (buttons || modifiers)) {
    throw new CodecError('Release and text events require zero masks');
  }
  view.setUint16(12, buttons);
  view.setUint16(14, modifiers);
  if (
    event.type === 'pointerMove' || event.type === 'buttonDown' ||
    event.type === 'buttonUp' || event.type === 'wheel'
  ) {
    view.setUint16(8, normalizeCoordinate(event.x, 'x'));
    view.setUint16(10, normalizeCoordinate(event.y, 'y'));
  }
  if (event.type === 'keyDown' || event.type === 'keyUp') {
    view.setUint16(2, checkInt(event.key, 0, 231, 'key'));
  }
  if (event.type === 'buttonDown' || event.type === 'buttonUp') {
    view.setUint16(2, checkInt(event.button, 1, 3, 'button'));
  }
  if (event.type === 'wheel') {
    const delta = checkInt(event.delta, -1200, 1200, 'wheel delta');
    if (delta % 120 !== 0) throw new CodecError('Wheel delta must be a multiple of 120');
    view.setUint16(2, event.axis === 'horizontal' ? 1 : 0);
    view.setInt32(4, delta);
  }
  if (event.type === 'text') {
    const cp = checkInt(event.codepoint, 1, 1114111, 'Unicode scalar');
    if (cp >= 55296 && cp <= 57343) throw new CodecError('Invalid Unicode scalar');
    view.setInt32(4, cp);
  }
  return bytes;
}

export function encodeInputBatch(events: readonly InputEvent[]): Uint8Array {
  checkInt(events.length, 1, MAX_INPUT_BATCH, 'input batch length');
  const out = new Uint8Array(events.length * INPUT_SIZE);
  events.forEach((event, i) => out.set(encodeInputRecord(event), i * INPUT_SIZE));
  return out;
}

/** Split a string into one text event per Unicode code point. */
export function textToEvents(text: string): InputEvent[] {
  const events: InputEvent[] = [];
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (cp === undefined || cp === 0 || (cp >= 55296 && cp <= 57343)) {
      throw new CodecError('Invalid Unicode scalar in text');
    }
    events.push({ type: 'text', codepoint: cp });
  }
  return events;
}
