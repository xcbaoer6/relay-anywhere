// Deck side decision for the landscape split layout: the control
// deck parks on the opposite half of the screen from the pointer, so
// it never covers the half the user is steering in. The decision is
// deliberately conservative — the pointer must commit to one half
// (past a dead zone around the middle), stay there for a dwell, and
// respect a cooldown after every switch, so skimming along the
// centre line can never make the deck flap. While an operation is in
// flight (a drag, a card interaction, a held modifier) samples are
// ignored outright: the deck only moves once the user is done, and
// the dwell restarts from there. Pure logic: no DOM, no timers —
// callers feed samples with their own clock and re-sample when a
// dwell may have elapsed.

export type DeckSide = 'left' | 'right';

export interface DeckSideSample {
  /** Pointer position across the frame, 0..1 (frame coordinates). */
  x: number;
  /** An operation is in flight; the deck must not move. */
  busy: boolean;
  /** Caller clock, milliseconds (any monotonic base). */
  now: number;
}

/** The pointer must cross this far past the middle to count as
 * committed to a half; inside the band the deck stays put. */
const DEAD_ZONE = 0.06;
/** How long the pointer must stay committed before the deck moves. */
const DWELL_MS = 600;
/** Minimum quiet period after a switch before another may fire. */
const COOLDOWN_MS = 1200;

export class DeckSideDecider {
  private current: DeckSide = 'right';
  private candidate: DeckSide | null = null;
  private candidateSince = 0;
  private lastSwitchAt = Number.NEGATIVE_INFINITY;

  /** The side the deck is on (starts right, like the dock before it). */
  get side(): DeckSide {
    return this.current;
  }

  /** A switch is armed and waiting out its dwell or cooldown. */
  get pending(): boolean {
    return this.candidate !== null;
  }

  /** Feed one sample. Returns the new side when a switch fires,
   * otherwise null. */
  sample({ x, busy, now }: DeckSideSample): DeckSide | null {
    const want: DeckSide | null =
      x < 0.5 - DEAD_ZONE ? 'right' : x > 0.5 + DEAD_ZONE ? 'left' : null;
    if (busy || want === null || want === this.current) {
      this.candidate = null;
      return null;
    }
    if (this.candidate !== want) {
      this.candidate = want;
      this.candidateSince = now;
      return null;
    }
    if (now - this.candidateSince < DWELL_MS) return null;
    if (now - this.lastSwitchAt < COOLDOWN_MS) return null;
    this.current = want;
    this.candidate = null;
    this.lastSwitchAt = now;
    return want;
  }
}
