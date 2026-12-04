// Card contents for the key dock (pure data). Each key pairs an icon
// with a text label; `action` is the id the key layer dispatches on.
// - pressPhase keys report down on press and up on release: mouse
//   buttons (a hold becomes a drag, a quick tap a click) and pointer
//   glide keys (a tap nudges the pointer one step, a hold glides it).
// - spacer keys render an empty cell; they only exist to pad a row
//   out to the grid's column count, so the rows below it stay in
//   their intended lines (the mouse card's scroll row carries one,
//   keeping its four direction keys together on the last row).
// - tip keys (shortcuts) reveal the combo they send on a 0.4 s hold
//   instead of firing.
// - confirm keys (task manager, lock screen) arm on the first tap and
//   only send on a second tap while armed.
// - wide keys span the whole grid row (a deliberate full-width footer
//   key, so an odd key count never leaves a ragged last row).
// - disabled keys stay in the grid (layout never jumps) but cannot be
//   pressed and show no tip: an action with no counterpart on the
//   host's platform is disabled there, never substituted.
// - glyph keys carry their face as text instead of an icon plus a
//   caption (the modifier card's letter pad).
// A card may add a pad: a denser second key area under the main grid.
// The mouse card instead adds a touchpad: a full-width glass plate
// under its grid (one finger glides the pointer, two fingers scroll,
// taps click — see core/input/touchpad.ts).
// The modifier card's pad is the A-Z letter pad — hold a modifier with
// the sticky keys above it, tap a letter, and the combo fires in
// place instead of sending the user off to the system keyboard.
// Shortcut keys carry a semantic `chord` instead of a literal tip:
// shortcutCardSpec() resolves the chord for the host platform, fills
// the tip with the combo that will actually be sent, and disables the
// key when the action has no chord on that platform.
import { shortcutChord, type ShortcutAction } from '../../core/input/key-chords.js';
import type { HostPlatform } from '../../ports/host-transport.js';

export type KeyCategory = 'mouse' | 'nav' | 'mod' | 'shortcut' | 'keyboard';

export interface KeySpec {
  action: string;
  icon: string;
  label: string;
  tip?: string;
  chord?: ShortcutAction;
  confirm?: boolean;
  pressPhase?: boolean;
  wide?: boolean;
  spacer?: boolean;
  disabled?: boolean;
  glyph?: string;
}

/** A dense auxiliary key area under a card's main grid, row by row. */
export interface CardPad {
  /** Keycap width in px (pad keys shrink evenly on narrow cards). */
  cell: number;
  rows: readonly (readonly KeySpec[])[];
}

/** Empty grid cell (see the spacer note above); never dispatched. */
const SPACER: KeySpec = { action: 'spacer', icon: '', label: '', spacer: true };

export interface CardSpec {
  category: Exclude<KeyCategory, 'keyboard'>;
  title: string;
  columns: number;
  keys: readonly KeySpec[];
  pad?: CardPad;
  /** Render the touch plate under the grid (mouse card only). */
  touchpad?: boolean;
}

// The modifier card's letter pad, QWERTY rows generated from the row
// strings so the 26 letters can never drift out of order. A letter tap
// sends the letter key through the same chord path as every other
// discrete key: the pipeline composes it with any sticky-held
// modifiers and consumes the armed ones afterwards.
const LETTER_PAD: CardPad = {
  cell: 32,
  rows: ['QWERTYUIOP', 'ASDFGHJKL', 'ZXCVBNM'].map((row) =>
    [...row].map((letter) => ({
      action: `letter-${letter.toLowerCase()}`,
      icon: '',
      label: letter,
      glyph: letter,
    })),
  ),
};

export const CARD_SPECS: Record<CardSpec['category'], CardSpec> = {
  mouse: {
    category: 'mouse',
    title: '鼠标',
    columns: 4,
    keys: [
      { action: 'mouse-left', icon: 'mouse-left', label: '左键', pressPhase: true },
      { action: 'mouse-right', icon: 'mouse-right', label: '右键', pressPhase: true },
      { action: 'mouse-mid', icon: 'mouse-mid', label: '中键', pressPhase: true },
      { action: 'mouse-double', icon: 'mouse-double', label: '双击' },
      { action: 'wheel-up', icon: 'wheel-up', label: '上滚' },
      { action: 'wheel-down', icon: 'wheel-down', label: '下滚' },
      { action: 'key-enter', icon: 'enter', label: '回车' },
      SPACER,
      { action: 'glide-left', icon: 'left', label: '左', pressPhase: true },
      { action: 'glide-up', icon: 'up', label: '上', pressPhase: true },
      { action: 'glide-down', icon: 'down', label: '下', pressPhase: true },
      { action: 'glide-right', icon: 'right', label: '右', pressPhase: true },
    ],
    touchpad: true,
  },
  nav: {
    category: 'nav',
    title: '方向',
    columns: 3,
    keys: [
      { action: 'key-escape', icon: 'esc', label: 'Esc' },
      { action: 'key-up', icon: 'up', label: '上' },
      { action: 'key-tab', icon: 'tab', label: 'Tab' },
      { action: 'key-left', icon: 'left', label: '左' },
      { action: 'key-down', icon: 'down', label: '下' },
      { action: 'key-right', icon: 'right', label: '右' },
      { action: 'key-backspace', icon: 'backspace', label: '退格' },
      { action: 'key-space', icon: 'space', label: '空格' },
      { action: 'key-enter', icon: 'enter', label: '回车' },
    ],
  },
  mod: {
    category: 'mod',
    title: '修饰',
    columns: 2,
    keys: [
      { action: 'mod-control', icon: 'ctrl', label: 'Ctrl' },
      { action: 'mod-alt', icon: 'alt', label: 'Alt' },
      { action: 'mod-shift', icon: 'shift', label: 'Shift' },
      { action: 'mod-meta', icon: 'win', label: 'Win' },
    ],
    pad: LETTER_PAD,
  },
  shortcut: {
    category: 'shortcut',
    title: '快捷',
    columns: 4,
    keys: [
      { action: 'sc-copy', icon: 'copy', label: '复制', chord: 'copy' },
      { action: 'sc-paste', icon: 'paste', label: '粘贴', chord: 'paste' },
      { action: 'sc-cut', icon: 'cut', label: '剪切', chord: 'cut' },
      { action: 'sc-undo', icon: 'undo', label: '撤销', chord: 'undo' },
      { action: 'sc-redo', icon: 'redo', label: '重做', chord: 'redo' },
      { action: 'sc-select-all', icon: 'select-all', label: '全选', chord: 'select-all' },
      { action: 'sc-find', icon: 'find', label: '查找', chord: 'find' },
      { action: 'sc-save', icon: 'save', label: '保存', chord: 'save' },
      { action: 'sc-switch', icon: 'switch', label: '切窗口', chord: 'switch-window' },
      { action: 'sc-desktop', icon: 'desktop', label: '回桌面', chord: 'show-desktop' },
      { action: 'sc-task', icon: 'task', label: '任务管理', chord: 'task-manager', confirm: true },
      { action: 'sc-lock', icon: 'pin', label: '锁屏', chord: 'lock-screen', confirm: true },
      { action: 'sc-term-copy', icon: 'term-copy', label: '终端复制', chord: 'terminal-copy', wide: true },
    ],
  },
};

/** The shortcut card as shown for one host platform: tips resolved to
 * the combo that platform will actually send, and keys whose action
 * has no chord on the platform marked disabled (tip dropped, so a
 * long press reveals nothing rather than a combo that is not sent). */
export function shortcutCardSpec(platform: HostPlatform): CardSpec {
  const base = CARD_SPECS.shortcut;
  return {
    ...base,
    keys: base.keys.map((key) => {
      if (!key.chord) return key;
      const resolved = shortcutChord(key.chord, platform);
      if (!resolved) return { ...key, tip: undefined, disabled: true };
      return { ...key, tip: resolved.label };
    }),
  };
}
