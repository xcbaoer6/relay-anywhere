// Named key chords for the viewer's key surfaces (pure data + sequence plan).
// planChord turns a chord into the ordered transitions to send: presses in
// listed order, releases in reverse order. Keys already held (sticky
// modifiers) are neither re-pressed nor released by the chord.
//
// Two families live here:
// - KEY_CHORDS: platform-independent chords (nav keys, setup keys) that
//   mean the same on every host.
// - SHORTCUT_CHORDS: the shortcut card's semantic actions, resolved per
//   host platform. The same action sends different keys per platform
//   (Ctrl+C on Windows/Linux, Cmd+C on macOS). An action with no entry
//   on a platform resolves to undefined and its key is disabled there —
//   no near-miss substitute is ever sent.
import { HID_KEYS } from '../protocol/hid-keys.js';
import type { HostPlatform } from '../../ports/host-transport.js';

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
  { id: 'print-screen', label: 'Print Screen', codes: [k('PrintScreen')] },
];

export function chordById(id: string): KeyChord | undefined {
  return KEY_CHORDS.find((chord) => chord.id === id);
}

/** The shortcut card's actions, named by intent rather than by keys. */
export type ShortcutAction =
  | 'copy'
  | 'paste'
  | 'cut'
  | 'undo'
  | 'redo'
  | 'select-all'
  | 'find'
  | 'save'
  | 'switch-window'
  | 'show-desktop'
  | 'task-manager'
  | 'lock-screen'
  | 'terminal-copy';

type ShortcutTable = Record<ShortcutAction, KeyChord | null>;

const chord = (action: ShortcutAction, label: string, codes: readonly number[]): KeyChord => ({
  id: action,
  label,
  codes,
});

// The Ctrl-based table: Windows, and Linux as shipped (the pre-platform
// behaviour, kept as the Linux table and as the fallback for hosts whose
// platform is not recognised).
const CTRL_SHORTCUTS: ShortcutTable = {
  copy: chord('copy', 'Ctrl+C', [k('ControlLeft'), k('KeyC')]),
  paste: chord('paste', 'Ctrl+V', [k('ControlLeft'), k('KeyV')]),
  cut: chord('cut', 'Ctrl+X', [k('ControlLeft'), k('KeyX')]),
  undo: chord('undo', 'Ctrl+Z', [k('ControlLeft'), k('KeyZ')]),
  redo: chord('redo', 'Ctrl+Y', [k('ControlLeft'), k('KeyY')]),
  'select-all': chord('select-all', 'Ctrl+A', [k('ControlLeft'), k('KeyA')]),
  find: chord('find', 'Ctrl+F', [k('ControlLeft'), k('KeyF')]),
  save: chord('save', 'Ctrl+S', [k('ControlLeft'), k('KeyS')]),
  'switch-window': chord('switch-window', 'Alt+Tab', [k('AltLeft'), k('Tab')]),
  'show-desktop': chord('show-desktop', 'Super+D', [k('MetaLeft'), k('KeyD')]),
  'task-manager': chord('task-manager', 'Ctrl+Shift+Esc', [
    k('ControlLeft'),
    k('ShiftLeft'),
    k('Escape'),
  ]),
  'lock-screen': chord('lock-screen', 'Super+L', [k('MetaLeft'), k('KeyL')]),
  'terminal-copy': chord('terminal-copy', 'Ctrl+Shift+C', [
    k('ControlLeft'),
    k('ShiftLeft'),
    k('KeyC'),
  ]),
};

const MACOS_SHORTCUTS: ShortcutTable = {
  copy: chord('copy', '⌘C', [k('MetaLeft'), k('KeyC')]),
  paste: chord('paste', '⌘V', [k('MetaLeft'), k('KeyV')]),
  cut: chord('cut', '⌘X', [k('MetaLeft'), k('KeyX')]),
  undo: chord('undo', '⌘Z', [k('MetaLeft'), k('KeyZ')]),
  redo: chord('redo', '⌘⇧Z', [k('MetaLeft'), k('ShiftLeft'), k('KeyZ')]),
  'select-all': chord('select-all', '⌘A', [k('MetaLeft'), k('KeyA')]),
  find: chord('find', '⌘F', [k('MetaLeft'), k('KeyF')]),
  save: chord('save', '⌘S', [k('MetaLeft'), k('KeyS')]),
  'switch-window': chord('switch-window', '⌘Tab', [k('MetaLeft'), k('Tab')]),
  'show-desktop': chord('show-desktop', 'F11', [k('F11')]),
  // No macOS counterpart: the key is disabled on macOS hosts rather
  // than sending a semantically different combo.
  'task-manager': null,
  'lock-screen': chord('lock-screen', '⌃⌘Q', [k('ControlLeft'), k('MetaLeft'), k('KeyQ')]),
  'terminal-copy': chord('terminal-copy', '⌘C', [k('MetaLeft'), k('KeyC')]),
};

const SHORTCUT_TABLES: Record<Exclude<HostPlatform, 'unknown'>, ShortcutTable> = {
  windows: CTRL_SHORTCUTS,
  linux: CTRL_SHORTCUTS,
  macos: MACOS_SHORTCUTS,
};

/**
 * The chord a shortcut action sends on the given host platform, with
 * its display label. Unrecognised platforms fall back to the Ctrl-based
 * table. Undefined when the action has no counterpart on the platform
 * (its key is disabled there).
 */
export function shortcutChord(
  action: ShortcutAction,
  platform: HostPlatform,
): KeyChord | undefined {
  const table = SHORTCUT_TABLES[platform === 'unknown' ? 'windows' : platform];
  return table[action] ?? undefined;
}

/** Ordered press/release plan for a chord, skipping keys already held. */
export function planChord(
  codes: readonly number[],
  held: ReadonlySet<number>,
): { down: number[]; up: number[] } {
  const fresh = codes.filter((code) => !held.has(code));
  return { down: fresh, up: [...fresh].reverse() };
}
