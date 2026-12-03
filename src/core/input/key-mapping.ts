// Physical keyboard code mapping (pure). The "Use Cmd as Ctrl" preference
// rewrites Meta keys to Control on the client side, so Command shortcuts
// from a macOS keyboard land as Ctrl shortcuts on the remote. Off (the
// default) is the identity mapping.
export function mapKeyCode(code: string, cmdAsCtrl: boolean): string {
  if (!cmdAsCtrl) return code;
  if (code === 'MetaLeft') return 'ControlLeft';
  if (code === 'MetaRight') return 'ControlRight';
  return code;
}
