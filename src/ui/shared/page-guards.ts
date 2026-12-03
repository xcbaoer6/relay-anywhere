// Page-level guards shared by the portal and the viewer: no browser
// context menu, no page zoom (pinch, Ctrl+wheel, double-tap), and a
// best-effort block of the common devtools shortcuts. These act on the
// browser page only — input the viewer synthesizes for the remote host
// (skill buttons, key chords) is produced programmatically and never
// passes through these handlers, so remote right-clicks and keys keep
// working. Devtools can still be opened from the browser's own menus;
// this is a deterrent, not a lock.

const DEBUG_KEY_CODES = new Set(['KeyI', 'KeyJ', 'KeyC', 'KeyK']);

function isDebugShortcut(event: KeyboardEvent): boolean {
  if (event.key === 'F12') return true;
  // Windows/Linux: Ctrl+Shift+I/J/C/K, Ctrl+U (view source).
  if (event.ctrlKey && event.shiftKey && DEBUG_KEY_CODES.has(event.code)) return true;
  if (event.ctrlKey && event.code === 'KeyU') return true;
  // macOS: Cmd+Option+I/J/C.
  if (event.metaKey && event.altKey && DEBUG_KEY_CODES.has(event.code)) return true;
  return false;
}

export function installPageGuards(): void {
  document.addEventListener('contextmenu', (event) => event.preventDefault());
  // Trackpad pinch-zoom arrives as a Ctrl+wheel in Chromium; a plain
  // wheel is left alone (the viewer's own scroll gestures use it).
  document.addEventListener(
    'wheel',
    (event) => {
      if (event.ctrlKey) event.preventDefault();
    },
    { passive: false },
  );
  // iOS Safari pinch gestures (not covered by the viewport meta there).
  document.addEventListener('gesturestart', (event) => event.preventDefault());
  document.addEventListener('gesturechange', (event) => event.preventDefault());
  // Capture phase + preventDefault only: the browser's default action
  // (opening devtools) is cancelled, while the event still propagates
  // so the viewer's own key handling is untouched for every other key.
  document.addEventListener(
    'keydown',
    (event) => {
      if (isDebugShortcut(event)) event.preventDefault();
    },
    { capture: true },
  );
}
