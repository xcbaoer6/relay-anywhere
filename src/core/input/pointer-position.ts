// Pointer position: the single source of truth for where the remote
// pointer is, in normalized frame coordinates (0..1 on both axes).
// Every input path writes here. A real mouse or pen reports placements
// backed by a physical pointer (origin 'real') — the browser already
// draws its own cursor for those. Touch taps and the touch pads report
// placements with no physical pointer behind them (origin 'virtual') —
// the UI must draw an on-screen cursor for those, or the user is
// steering blind. A placement reported by the engine (origin
// 'remote') is someone else steering — an agent or another
// controller — and the UI draws it for watchers too. Pure logic:
// no DOM, no transport.

export type PointerOrigin = 'real' | 'virtual' | 'remote';

export interface PointerPoint {
  x: number;
  y: number;
}

const clamp01 = (value: number): number => Math.max(0, Math.min(1, value));

export class PointerPosition {
  private point: PointerPoint = { x: 0.5, y: 0.5 };
  private currentOrigin: PointerOrigin = 'virtual';

  /** Current position as a snapshot; mutating it affects nothing. */
  get position(): PointerPoint {
    return { ...this.point };
  }

  get origin(): PointerOrigin {
    return this.currentOrigin;
  }

  /** Absolute placement (mouse move, tap). Returns true on any change. */
  set(x: number, y: number, origin: PointerOrigin): boolean {
    return this.place(clamp01(x), clamp01(y), origin);
  }

  /** Relative move (pad glide). Returns true on any change. */
  translate(dx: number, dy: number, origin: PointerOrigin): boolean {
    return this.place(clamp01(this.point.x + dx), clamp01(this.point.y + dy), origin);
  }

  private place(x: number, y: number, origin: PointerOrigin): boolean {
    if (x === this.point.x && y === this.point.y && origin === this.currentOrigin) return false;
    this.point = { x, y };
    this.currentOrigin = origin;
    return true;
  }
}
