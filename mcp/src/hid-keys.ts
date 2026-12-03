// USB HID usage codes for the screen-relay raw input channel, plus a
// parser for combo strings such as "ctrl+shift+t" or "alt+Tab".
//
// Codes follow the USB HID keyboard/keypad usage page (0x07), which is
// what the relay engine expects on its control socket.

const LETTERS: Record<string, number> = {};
for (let i = 0; i < 26; i += 1) {
  LETTERS[String.fromCharCode("a".charCodeAt(0) + i)] = 4 + i;
}

const DIGITS: Record<string, number> = {
  "1": 30, "2": 31, "3": 32, "4": 33, "5": 34,
  "6": 35, "7": 36, "8": 37, "9": 38, "0": 39,
};

export const KEY_CODES: Record<string, number> = {
  ...LETTERS,
  ...DIGITS,
  enter: 40,
  return: 40,
  escape: 41,
  esc: 41,
  backspace: 42,
  tab: 43,
  space: 44,
  "-": 45,
  "=": 46,
  "[": 47,
  "]": 48,
  "\\": 49,
  ";": 51,
  "'": 52,
  "`": 53,
  ",": 54,
  ".": 55,
  "/": 56,
  capslock: 57,
  printscreen: 70,
  scrolllock: 71,
  pause: 72,
  insert: 73,
  home: 74,
  pageup: 75,
  delete: 76,
  end: 77,
  pagedown: 78,
  right: 79,
  arrowright: 79,
  left: 80,
  arrowleft: 80,
  down: 81,
  arrowdown: 81,
  up: 82,
  arrowup: 82,
  numlock: 83,
};

for (let i = 1; i <= 12; i += 1) {
  KEY_CODES[`f${i}`] = 57 + i;
}

export const MODIFIER_CODES: Record<string, number> = {
  ctrl: 224,
  control: 224,
  shift: 225,
  alt: 226,
  super: 227,
  cmd: 227,
  meta: 227,
  win: 227,
};

export interface ParsedCombo {
  modifiers: number[];
  key: number;
  keyName: string;
}

/** Parse "ctrl+shift+t" into HID codes. Throws on an unknown key name. */
export function parseCombo(combo: string): ParsedCombo {
  const parts = combo
    .split("+")
    .map((p) => p.trim().toLowerCase())
    .filter((p) => p.length > 0);
  if (parts.length === 0) throw new Error(`empty key combo`);
  const modifiers: number[] = [];
  let key: number | undefined;
  let keyName = "";
  for (const part of parts) {
    if (part in MODIFIER_CODES) {
      modifiers.push(MODIFIER_CODES[part]);
    } else if (part in KEY_CODES) {
      if (key !== undefined) throw new Error(`combo "${combo}" has more than one key`);
      key = KEY_CODES[part];
      keyName = part;
    } else {
      throw new Error(`unknown key "${part}" in combo "${combo}"`);
    }
  }
  if (key === undefined) throw new Error(`combo "${combo}" has no main key`);
  return { modifiers, key, keyName };
}
