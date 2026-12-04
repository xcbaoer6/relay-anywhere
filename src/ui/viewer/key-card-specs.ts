// Card contents for the key dock (pure data). Each key pairs an icon
// with a text label; `action` is the id the key layer dispatches on.
// - pressPhase keys report down on press and up on release: mouse
//   buttons (a hold becomes a drag, a quick tap a click) and pointer
//   glide keys (a tap nudges the pointer one step, a hold glides it).
// - spacer keys render an empty cell; they only exist to keep the
//   glide cross centred in the mouse card's grid.
// - tip keys (shortcuts) reveal the combo they send on a 0.4 s hold
//   instead of firing.
// - confirm keys (task manager, lock screen) arm on the first tap and
//   only send on a second tap while armed.
// - wide keys span the whole grid row (a deliberate full-width footer
//   key, so an odd key count never leaves a ragged last row).
export type KeyCategory = 'mouse' | 'nav' | 'mod' | 'shortcut' | 'keyboard';

export interface KeySpec {
  action: string;
  icon: string;
  label: string;
  tip?: string;
  confirm?: boolean;
  pressPhase?: boolean;
  wide?: boolean;
  spacer?: boolean;
}

/** Empty grid cell (see the spacer note above); never dispatched. */
const SPACER: KeySpec = { action: 'spacer', icon: '', label: '', spacer: true };

export interface CardSpec {
  category: Exclude<KeyCategory, 'keyboard'>;
  title: string;
  columns: number;
  keys: readonly KeySpec[];
}

export const CARD_SPECS: Record<CardSpec['category'], CardSpec> = {
  mouse: {
    category: 'mouse',
    title: '鼠标',
    columns: 3,
    keys: [
      { action: 'mouse-left', icon: 'mouse-left', label: '左键', pressPhase: true },
      { action: 'mouse-right', icon: 'mouse-right', label: '右键', pressPhase: true },
      { action: 'mouse-mid', icon: 'mouse-mid', label: '中键', pressPhase: true },
      { action: 'wheel-up', icon: 'wheel-up', label: '上滚' },
      { action: 'wheel-down', icon: 'wheel-down', label: '下滚' },
      { action: 'mouse-double', icon: 'mouse-double', label: '双击' },
      SPACER,
      { action: 'glide-up', icon: 'up', label: '上', pressPhase: true },
      SPACER,
      { action: 'glide-left', icon: 'left', label: '左', pressPhase: true },
      { action: 'glide-down', icon: 'down', label: '下', pressPhase: true },
      { action: 'glide-right', icon: 'right', label: '右', pressPhase: true },
      { action: 'mouse-click', icon: 'mouse-click', label: '单击', wide: true },
    ],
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
  },
  shortcut: {
    category: 'shortcut',
    title: '快捷',
    columns: 4,
    keys: [
      { action: 'sc-copy', icon: 'copy', label: '复制', tip: 'Ctrl+C' },
      { action: 'sc-paste', icon: 'paste', label: '粘贴', tip: 'Ctrl+V' },
      { action: 'sc-cut', icon: 'cut', label: '剪切', tip: 'Ctrl+X' },
      { action: 'sc-undo', icon: 'undo', label: '撤销', tip: 'Ctrl+Z' },
      { action: 'sc-redo', icon: 'redo', label: '重做', tip: 'Ctrl+Y' },
      { action: 'sc-select-all', icon: 'select-all', label: '全选', tip: 'Ctrl+A' },
      { action: 'sc-find', icon: 'find', label: '查找', tip: 'Ctrl+F' },
      { action: 'sc-save', icon: 'save', label: '保存', tip: 'Ctrl+S' },
      { action: 'sc-switch', icon: 'switch', label: '切窗口', tip: 'Alt+Tab' },
      { action: 'sc-desktop', icon: 'desktop', label: '回桌面', tip: 'Super+D' },
      { action: 'sc-task', icon: 'task', label: '任务管理', tip: 'Ctrl+Shift+Esc', confirm: true },
      { action: 'sc-lock', icon: 'pin', label: '锁屏', tip: 'Super+L', confirm: true },
      { action: 'sc-term-copy', icon: 'term-copy', label: '终端复制', tip: 'Ctrl+Shift+C', wide: true },
    ],
  },
};
