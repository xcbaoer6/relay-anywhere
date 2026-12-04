// Icon set for the key dock and its cards (pure data: inner SVG markup
// for a 24x24 viewBox, stroked by the .kd-icon rule in key-dock.css).
// Shapes follow the approved key-layer design draft; keys always pair an
// icon with a text label, so no icon has to be self-explanatory.
export const KEY_ICONS: Record<string, string> = {
  grip:
    '<circle cx="9" cy="6" r="1"/><circle cx="15" cy="6" r="1"/>' +
    '<circle cx="9" cy="12" r="1"/><circle cx="15" cy="12" r="1"/>' +
    '<circle cx="9" cy="18" r="1"/><circle cx="15" cy="18" r="1"/>',
  mouse: '<rect x="6" y="3" width="12" height="18" rx="6"/><path d="M12 7v4"/>',
  nav: '<path d="M9 3h6v6h6v6h-6v6H9v-6H3V9h6z"/>',
  mod: '<path d="M12 3 3 12h5v8h8v-8h5z"/>',
  bolt: '<path d="M13 2 4 14h7l-1 8 9-12h-7z"/>',
  kbd:
    '<rect x="2" y="6" width="20" height="12" rx="3"/>' +
    '<path d="M6 10h.01M10 10h.01M14 10h.01M18 10h.01M7 14h10"/>',
  pin: '<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>',
  edit: '<path d="M4 20h4L19 9l-4-4L4 16z"/><path d="m13.5 6.5 4 4"/>',
  lock: '<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>',
  close: '<path d="M6 6l12 12M18 6 6 18"/>',
  'mouse-left':
    '<rect x="6" y="3" width="12" height="18" rx="6"/>' +
    '<path d="M12 3v8H6V9a6 6 0 0 1 6-6z" fill="currentColor"/><path d="M6 11h12"/>',
  'mouse-right':
    '<rect x="6" y="3" width="12" height="18" rx="6"/>' +
    '<path d="M12 3v8h6V9a6 6 0 0 0-6-6z" fill="currentColor"/><path d="M6 11h12"/>',
  'mouse-mid':
    '<rect x="6" y="3" width="12" height="18" rx="6"/>' +
    '<rect x="10.5" y="6" width="3" height="5" rx="1.5" fill="currentColor"/>',
  'wheel-up': '<rect x="8" y="9" width="8" height="12" rx="4"/><path d="M12 12v3M8 6l4-3 4 3"/>',
  'wheel-down': '<rect x="8" y="3" width="8" height="12" rx="4"/><path d="M12 6v3M8 18l4 3 4-3"/>',
  'mouse-double':
    '<rect x="7" y="6" width="10" height="15" rx="5"/><path d="M12 6v6H7"/>' +
    '<path d="M4 4.5a4 4 0 0 1 3-2M20 4.5a4 4 0 0 0-3-2"/>',
  'mouse-click':
    '<rect x="7" y="7" width="10" height="14" rx="5"/><path d="M12 7v4"/>' +
    '<path d="M12 1.5v2M4.4 3.4l1.4 1.4M19.6 3.4l-1.4 1.4"/>',
  esc: '<path d="M9 4H4v5M4 4l7 7"/><path d="M8 18.5A8 8 0 1 0 6 9"/>',
  up: '<path d="M12 19V5M5 12l7-7 7 7"/>',
  tab: '<path d="M3 12h13M12 8l4 4-4 4M20 6v12"/>',
  left: '<path d="M19 12H5M12 5l-7 7 7 7"/>',
  down: '<path d="M12 5v14M5 12l7 7 7-7"/>',
  right: '<path d="M5 12h14M12 5l7 7-7 7"/>',
  backspace: '<path d="M21 5H9l-6 7 6 7h12z"/><path d="m12 9 6 6M18 9l-6 6"/>',
  space: '<path d="M4 10v4h16v-4"/>',
  enter: '<path d="M20 5v7a3 3 0 0 1-3 3H5M9 11l-4 4 4 4"/>',
  ctrl: '<path d="M6 15l6-6 6 6"/>',
  alt: '<path d="M3 6h5l8 12h5M14 6h7"/>',
  shift: '<path d="M12 3 3 12h5v8h8v-8h5z"/>',
  win:
    '<rect x="4" y="4" width="7" height="7" rx="1.5"/><rect x="13" y="4" width="7" height="7" rx="1.5"/>' +
    '<rect x="4" y="13" width="7" height="7" rx="1.5"/><rect x="13" y="13" width="7" height="7" rx="1.5"/>',
  copy:
    '<rect x="8" y="8" width="12" height="12" rx="2"/>' +
    '<path d="M16 8V5a1 1 0 0 0-1-1H5a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h3"/>',
  paste:
    '<rect x="5" y="4" width="14" height="17" rx="2"/><rect x="9" y="2" width="6" height="4" rx="1"/>' +
    '<path d="M9 12h6M9 16h4"/>',
  cut: '<circle cx="6" cy="18" r="3"/><circle cx="18" cy="18" r="3"/><path d="M8 15.5 17 3M16 15.5 7 3"/>',
  undo: '<path d="M9 14 4 9l5-5"/><path d="M4 9h11a5 5 0 0 1 0 10h-3"/>',
  redo: '<path d="m15 14 5-5-5-5"/><path d="M20 9H9a5 5 0 0 0 0 10h3"/>',
  'select-all': '<rect x="3" y="3" width="18" height="18" rx="2" stroke-dasharray="3 3"/><path d="m8 12 3 3 5-6"/>',
  find: '<circle cx="11" cy="11" r="6"/><path d="m20 20-4.5-4.5"/>',
  save: '<path d="M5 3h11l3 3v15H5z"/><path d="M8 3v5h7V3M8 21v-7h8v7"/>',
  switch: '<rect x="3" y="8" width="13" height="11" rx="2"/><path d="M8 5h11a2 2 0 0 1 2 2v9"/>',
  desktop: '<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/>',
  task: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M6 14l3-3 3 3 5-5"/>',
  'term-copy':
    '<path d="M9 3h9a2 2 0 0 1 2 2v9"/><rect x="3" y="8" width="14" height="12" rx="2"/>' +
    '<path d="m6.5 11.5 2.5 2.5-2.5 2.5M10 17.5h3.5"/>',
};

/** Wrap icon inner markup in an <svg> element with the shared icon class. */
export function keyIcon(name: string, cls = ''): string {
  return `<svg class="kd-icon ${cls}" viewBox="0 0 24 24" aria-hidden="true">${KEY_ICONS[name] ?? ''}</svg>`;
}
