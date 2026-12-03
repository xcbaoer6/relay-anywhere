// USB HID usage codes for keyboard events, keyed by KeyboardEvent.code names.
// Data table (pure data, no logic beyond the combo/text helpers below).
import { CodecError } from './nsl1.js';
import type { InputEvent } from './input-records.js';

function range(first: number, names: string[], into: Record<string, number>): void {
  names.forEach((name, i) => { into[name] = first + i; });
}

export const HID_KEYS: Record<string, number> = {};
range(4, Array.from({ length: 26 }, (_, i) => `Key${String.fromCharCode(65 + i)}`), HID_KEYS);
range(30, 'Digit1 Digit2 Digit3 Digit4 Digit5 Digit6 Digit7 Digit8 Digit9 Digit0'.split(' '), HID_KEYS);
range(40, 'Enter Escape Backspace Tab Space Minus Equal BracketLeft BracketRight Backslash'.split(' '), HID_KEYS);
range(51, 'Semicolon Quote Backquote Comma Period Slash CapsLock'.split(' '), HID_KEYS);
range(58, Array.from({ length: 12 }, (_, i) => `F${i + 1}`), HID_KEYS);
range(70, 'PrintScreen ScrollLock Pause Insert Home PageUp Delete End PageDown ArrowRight ArrowLeft ArrowDown ArrowUp NumLock'.split(' '), HID_KEYS);
range(84, 'NumpadDivide NumpadMultiply NumpadSubtract NumpadAdd NumpadEnter Numpad1 Numpad2 Numpad3 Numpad4 Numpad5 Numpad6 Numpad7 Numpad8 Numpad9 Numpad0 NumpadDecimal'.split(' '), HID_KEYS);
HID_KEYS.IntlBackslash = 100;
HID_KEYS.ContextMenu = 101;
range(104, Array.from({ length: 12 }, (_, i) => `F${i + 13}`), HID_KEYS);
range(224, 'ControlLeft ShiftLeft AltLeft MetaLeft ControlRight ShiftRight AltRight MetaRight'.split(' '), HID_KEYS);
Object.freeze(HID_KEYS);

/** HID codes for the modifier keys, for the record modifiers mask (bit = code - 224). */
export const MODIFIER_CODES = [224, 225, 226, 227, 228, 229, 230, 231] as const;

export function modifierMask(pressedCodes: ReadonlySet<number>): number {
  let mask = 0;
  for (const code of pressedCodes) {
    if (code >= 224 && code <= 231) mask |= 1 << (code - 224);
  }
  return mask;
}

const NAMED: Record<string, number> = {};
for (const [name, code] of Object.entries(HID_KEYS)) {
  if (!name.startsWith('Key') && !name.startsWith('Digit')) NAMED[name.toLowerCase()] = code;
}
Object.assign(NAMED, { return: 40, esc: 41, right: 79, left: 80, down: 81, up: 82, menu: 101 });
const MODIFIER_NAMES: Record<string, number> = {
  ctrl: 224, control: 224, shift: 225, alt: 226, super: 227, meta: 227, cmd: 227, win: 227,
};

const CHARS = 'abcdefghijklmnopqrstuvwxyz1234567890';
const PUNCT = '-=[]\\"';
const PUNCT_TAIL = ";'`,./";
const SHIFTED = '!@#$%^&*()_+{}|:"~<>?';
const UNSHIFTED = "1234567890-=[]\\;'`,./";

/** Expand a combo spec like "ctrl+shift+t" into keyDown/keyUp event pairs. */
export function comboToEvents(spec: string): InputEvent[] {
  if (!spec) throw new CodecError('Invalid key combo');
  const split = spec === '+' || spec.endsWith('++') ? spec.length - 2 : spec.lastIndexOf('+');
  if (split === 0 && spec !== '+') throw new CodecError(`Invalid key combo "${spec}"`);
  const held = split > 0 ? spec.slice(0, split).split('+') : [];
  const keyName = spec === '+' || spec.endsWith('++') ? '+' : spec.slice(split + 1);
  const modifiers: number[] = [];
  for (const name of held) {
    const code = MODIFIER_NAMES[name.toLowerCase()];
    if (code === undefined) throw new CodecError(`Invalid key combo "${spec}"`);
    if (!modifiers.includes(code)) modifiers.push(code);
  }
  const lower = keyName.toLowerCase();
  let code: number | undefined = NAMED[lower] ?? MODIFIER_NAMES[lower];
  if (code === undefined && keyName.length === 1) {
    const shiftedIndex = SHIFTED.indexOf(keyName);
    const plain = shiftedIndex >= 0 ? UNSHIFTED[shiftedIndex]! : lower;
    const idx = CHARS.indexOf(plain);
    if (idx >= 0) code = idx + 4;
    else if (PUNCT.includes(plain)) code = PUNCT.indexOf(plain) + 45;
    else if (PUNCT_TAIL.includes(plain)) code = PUNCT_TAIL.indexOf(plain) + 51;
    else code = ({ '\n': 40, '\t': 43, ' ': 44 } as Record<string, number>)[plain];
    if ((shiftedIndex >= 0 || /[A-Z]/.test(keyName)) && !modifiers.includes(225)) modifiers.push(225);
  }
  if (code === undefined || !keyName) throw new CodecError(`Unknown key "${keyName}"`);
  const keys = [...modifiers.filter((m) => m !== code), code];
  return [
    ...keys.map((key): InputEvent => ({ type: 'keyDown', key })),
    ...[...keys].reverse().map((key): InputEvent => ({ type: 'keyUp', key })),
  ];
}
