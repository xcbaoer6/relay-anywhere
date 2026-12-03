// Direction pad state: which of the four direction buttons are currently
// held. Pure logic — the UI feeds one press/release per button (several
// fingers can hold several buttons at once); the pad owns the set and
// reports the combined movement vector, so holding two adjacent buttons
// glides diagonally and opposite buttons cancel out.
export type PadDirection = 'up' | 'down' | 'left' | 'right';

export const PAD_VECTORS: Record<PadDirection, { x: number; y: number }> = {
  up: { x: 0, y: -1 },
  down: { x: 0, y: 1 },
  left: { x: -1, y: 0 },
  right: { x: 1, y: 0 },
};

/** Displacement of a single tap on a direction button, fraction of frame.
 * A tap must land somewhere deliberate: big enough to see, small enough
 * to nudge onto a target in a few taps. */
export const PAD_TAP_STEP = 0.012;

export class DirectionPad {
  private held = new Set<PadDirection>();

  /** Begin holding a direction; returns true when the vector changed. */
  press(dir: PadDirection): boolean {
    const before = this.vector();
    this.held.add(dir);
    const after = this.vector();
    return before.x !== after.x || before.y !== after.y;
  }

  /** Stop holding a direction; returns true when the vector changed. */
  release(dir: PadDirection): boolean {
    const before = this.vector();
    this.held.delete(dir);
    const after = this.vector();
    return before.x !== after.x || before.y !== after.y;
  }

  releaseAll(): void {
    this.held.clear();
  }

  get active(): boolean {
    return this.held.size > 0;
  }

  isHeld(dir: PadDirection): boolean {
    return this.held.has(dir);
  }

  /** Combined vector of all held directions (opposites cancel). */
  vector(): { x: number; y: number } {
    let x = 0;
    let y = 0;
    for (const dir of this.held) {
      x += PAD_VECTORS[dir].x;
      y += PAD_VECTORS[dir].y;
    }
    return { x, y };
  }
}
