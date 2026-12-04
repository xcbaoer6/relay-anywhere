// Named key chords for the viewer's key surfaces (pure data + sequence plan).
// planChord turns a chord into the ordered transitions to send: presses in
// listed order, releases in reverse order. Keys already held (sticky
// modifiers) are neither re-pressed nor released by the chord.
import { HID_KEYS } from '../protocol/hid-keys.js';

export interface KeyChord {
  id: string;
  label: string;
  codes: readonly number[];
}

const k = (code: string): number => HID_KEYS[code]!;

export const KEY_CHORDS: readonly KeyChord[] = [
  { id: 'escape', label: 'Esc', codes: [k('Escape')] },
  { id: 'backspace', label: 'Backspace', codes: [k('Backspace')] },
  { id: 'enter', label: 'Enter', codes: [k('Enter')] },
  { id: 'tab', label: 'Tab', codes: [k('Tab')] },
  {
    id: 'ctrl-alt-del',
    label: 'Ctrl+Alt+Del',
    codes: [k('ControlLeft'), k('AltLeft'), k('Delete')],
  },
  { id: 'alt-tab', label: 'Alt+Tab', codes: [k('AltLeft'), k('Tab')] },
  { id: 'ctrl-c', label: 'Ctrl+C', codes: [k('ControlLeft'), k('KeyC')] },
  { id: 'ctrl-v', label: 'Ctrl+V', codes: [k('ControlLeft'), k('KeyV')] },
  { id: 'ctrl-x', label: 'Ctrl+X', codes: [k('ControlLeft'), k('KeyX')] },
  { id: 'ctrl-z', label: 'Ctrl+Z', codes: [k('ControlLeft'), k('KeyZ')] },
  { id: 'ctrl-y', label: 'Ctrl+Y', codes: [k('ControlLeft'), k('KeyY')] },
  { id: 'ctrl-a', label: 'Ctrl+A', codes: [k('ControlLeft'), k('KeyA')] },
  { id: 'ctrl-f', label: 'Ctrl+F', codes: [k('ControlLeft'), k('KeyF')] },
  { id: 'ctrl-s', label: 'Ctrl+S', codes: [k('ControlLeft'), k('KeyS')] },
  { id: 'super-l', label: 'Super+L', codes: [k('MetaLeft'), k('KeyL')] },
  {
    id: 'ctrl-shift-esc',
    label: 'Ctrl+Shift+Esc',
    codes: [k('ControlLeft'), k('ShiftLeft'), k('Escape')],
  },
  {
    id: 'ctrl-shift-c',
    label: 'Ctrl+Shift+C',
    codes: [k('ControlLeft'), k('ShiftLeft'), k('KeyC')],
  },
  { id: 'print-screen', label: 'Print Screen', codes: [k('PrintScreen')] },
  { id: 'super-d', label: 'Super+D', codes: [k('MetaLeft'), k('KeyD')] },
];

export function chordById(id: string): KeyChord | undefined {
  return KEY_CHORDS.find((chord) => chord.id === id);
}

/** Ordered press/release plan for a chord, skipping keys already held. */
export function planChord(
  codes: readonly number[],
  held: ReadonlySet<number>,
): { down: number[]; up: number[] } {
  const fresh = codes.filter((code) => !held.has(code));
  return { down: fresh, up: [...fresh].reverse() };
}
