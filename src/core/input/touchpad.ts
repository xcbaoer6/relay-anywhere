// Touchpad gesture machine for the mouse card's touch plate: pure
// logic over pointer samples, no DOM. The card feeds it pointer
// events in plate-local pixels and calls frame() once per animation
// frame; move samples between frames coalesce into a single intent
// per frame (60/120 Hz), never a throttled trickle.
//
// Gestures (per the approved design draft):
// - one finger sliding glides the pointer, relatively, with an
//   acceleration curve (padGain grows with finger speed, so a flick
//   travels farther than a slow drag of the same length);
// - a quick, near-still tap is a left click; two quick taps land as
//   two clicks, which the host itself reads as a double click;
// - a one-finger long press that then slides is a drag: dragStart
//   presses the left button, glide intents move with it held, and
//   the release ends the drag (text selection, window dragging);
// - two fingers sliding scrolls: centroid pixel deltas the caller
//   quantizes into wheel steps, so the window under the pointer
//   scrolls in any direction; letting go with speed keeps scrolling
//   with inertia until the velocity decays away;
// - a two-finger tap is a right click.
// A second finger landing cancels any pending tap or long press and
// rebases the centroid, so the pointer never jumps; the finger left
// behind when a scroll ends is dead until it lifts.

/** Longest press that still counts as a tap. */
export const PAD_TAP_MAX_MS = 260;
/** Largest drift from the touch-down point that still counts as a tap. */
export const PAD_TAP_MAX_MOVE_PX = 10;
/** Still-press duration after which a slide becomes a drag. */
export const PAD_LONG_PRESS_MS = 350;
/** Longest two-finger press that still counts as a two-finger tap. */
export const PAD_TWO_FINGER_TAP_MS = 300;
/** Finger pixels of two-finger travel per wheel step. The wire
 * protocol only carries whole steps of 120, so pixel deltas are
 * accumulated and a step is emitted the moment one completes: the
 * scroll tracks the fingers continuously instead of jumping in
 * chunks at the end of a swipe. */
export const PAD_SCROLL_PX_PER_STEP = 24;
/** Release speed (px/ms) above which a scroll keeps its inertia. */
export const PAD_INERTIA_MIN_SPEED = 0.08;
/** Hard cap on the tracked scroll speed. Pointer events can arrive
 * in a burst after a stall, which would otherwise inflate the
 * release velocity (and the inertia travel) far past anything the
 * fingers actually did. */
export const PAD_SCROLL_MAX_SPEED = 3;
/** Inertia velocity half-life while gliding out. */
export const PAD_INERTIA_HALF_LIFE_MS = 170;
const PAD_INERTIA_STOP_SPEED = 0.015;
/** A finger held still this long before lifting has no inertia. */
const PAD_INERTIA_STALE_MS = 80;

const GAIN_BASE = 1.5;
const GAIN_MAX = 3.2;
const GAIN_BEND = 0.9; // px/ms where the curve bends

/** Pointer gain for a one-finger glide at the given finger speed. */
export function padGain(speedPxPerMs: number): number {
  const s = Math.max(0, speedPxPerMs);
  return GAIN_BASE + (GAIN_MAX - GAIN_BASE) * (1 - Math.exp(-s / GAIN_BEND));
}

export type TouchpadIntent =
  | { type: 'glide'; dx: number; dy: number; speed: number }
  | { type: 'scroll'; dx: number; dy: number }
  | { type: 'tap' }
  | { type: 'twoFingerTap' }
  | { type: 'dragStart' }
  | { type: 'dragEnd' }
  | { type: 'fingers'; count: number };

interface Finger {
  x: number;
  y: number;
  downX: number;
  downY: number;
  downT: number;
  dead: boolean;
  travel: number;
}

export class TouchpadMachine {
  onIntent: ((intent: TouchpadIntent) => void) | null = null;

  private fingers = new Map<number, Finger>();
  private scrolling = false;
  private twoFingerTapArmed = false;
  private scrollStartT = 0;
  private centroid = { x: 0, y: 0 };
  private drag: 'none' | 'pending' | 'dragging' = 'none';
  private pendingGlide = { dx: 0, dy: 0 };
  private glideDist = 0;
  private lastFlushT = 0;
  private pendingScroll = { dx: 0, dy: 0 };
  private scrollVel = { x: 0, y: 0 };
  private lastMoveT = 0;
  private inertia = false;
  private inertiaVel = { x: 0, y: 0 };
  private lastFrameT = 0;

  /** True while the UI should keep its per-frame loop running. */
  get active(): boolean {
    return this.fingers.size > 0 || this.inertia;
  }

  pointerDown(id: number, x: number, y: number, t: number): void {
    this.inertia = false;
    const finger: Finger = { x, y, downX: x, downY: y, downT: t, dead: false, travel: 0 };
    if (this.fingers.size === 0) {
      this.fingers.set(id, finger);
      this.drag = 'pending';
      this.lastFlushT = t;
      this.emit({ type: 'fingers', count: 1 });
      return;
    }
    if (this.fingers.size === 1) {
      if (this.drag === 'dragging') this.emit({ type: 'dragEnd' });
      this.drag = 'none';
      this.pendingGlide = { dx: 0, dy: 0 };
      this.glideDist = 0;
      this.fingers.set(id, finger);
      this.scrolling = true;
      this.twoFingerTapArmed = true;
      this.scrollStartT = t;
      this.scrollVel = { x: 0, y: 0 };
      this.lastMoveT = t;
      this.centroid = this.centroidNow();
      this.emit({ type: 'fingers', count: 2 });
      return;
    }
    finger.dead = true;
    this.fingers.set(id, finger);
  }

  pointerMove(id: number, x: number, y: number, t: number): void {
    const finger = this.fingers.get(id);
    if (!finger) return;
    const dx = x - finger.x;
    const dy = y - finger.y;
    finger.x = x;
    finger.y = y;
    finger.travel = Math.max(finger.travel, Math.hypot(x - finger.downX, y - finger.downY));
    if (finger.dead) return;
    if (this.scrolling) {
      if (finger.travel >= PAD_TAP_MAX_MOVE_PX) this.twoFingerTapArmed = false;
      const centroid = this.centroidNow();
      const cdx = centroid.x - this.centroid.x;
      const cdy = centroid.y - this.centroid.y;
      this.centroid = centroid;
      this.pendingScroll.dx += cdx;
      this.pendingScroll.dy += cdy;
      const dt = Math.max(1, t - this.lastMoveT);
      this.scrollVel.x = this.scrollVel.x * 0.5 + (cdx / dt) * 0.5;
      this.scrollVel.y = this.scrollVel.y * 0.5 + (cdy / dt) * 0.5;
      const speed = Math.hypot(this.scrollVel.x, this.scrollVel.y);
      if (speed > PAD_SCROLL_MAX_SPEED) {
        this.scrollVel.x *= PAD_SCROLL_MAX_SPEED / speed;
        this.scrollVel.y *= PAD_SCROLL_MAX_SPEED / speed;
      }
      this.lastMoveT = t;
      return;
    }
    if (this.drag === 'pending' && finger.travel >= PAD_TAP_MAX_MOVE_PX) this.drag = 'none';
    this.pendingGlide.dx += dx;
    this.pendingGlide.dy += dy;
    this.glideDist += Math.hypot(dx, dy);
  }

  pointerUp(id: number, x: number, y: number, t: number, cancelled = false): void {
    const finger = this.fingers.get(id);
    if (!finger) return;
    this.flush(t);
    this.fingers.delete(id);
    if (this.scrolling) {
      if (this.fingers.size < 2) {
        this.scrolling = false;
        for (const rest of this.fingers.values()) rest.dead = true;
        if (!cancelled && this.twoFingerTapArmed && t - this.scrollStartT <= PAD_TWO_FINGER_TAP_MS) {
          this.emit({ type: 'twoFingerTap' });
        } else if (
          !cancelled &&
          t - this.lastMoveT <= PAD_INERTIA_STALE_MS &&
          Math.hypot(this.scrollVel.x, this.scrollVel.y) >= PAD_INERTIA_MIN_SPEED
        ) {
          this.inertia = true;
          this.inertiaVel = { ...this.scrollVel };
          this.lastFrameT = t;
        }
        this.twoFingerTapArmed = false;
        this.emit({ type: 'fingers', count: this.fingers.size });
      }
      return;
    }
    if (finger.dead) {
      if (this.fingers.size === 0) this.emit({ type: 'fingers', count: 0 });
      return;
    }
    if (this.drag === 'dragging') {
      this.emit({ type: 'dragEnd' });
    } else if (
      !cancelled &&
      this.drag === 'pending' &&
      t - finger.downT <= PAD_TAP_MAX_MS &&
      finger.travel < PAD_TAP_MAX_MOVE_PX
    ) {
      this.emit({ type: 'tap' });
    }
    this.drag = 'none';
    this.pendingGlide = { dx: 0, dy: 0 };
    this.glideDist = 0;
    this.emit({ type: 'fingers', count: 0 });
  }

  /** Per-frame drain: long-press promotion, inertia advance, and the
   * coalesced glide/scroll intents for everything sampled since the
   * previous frame. */
  frame(t: number): void {
    if (this.drag === 'pending' && this.fingers.size === 1) {
      const finger = [...this.fingers.values()][0]!;
      if (t - finger.downT >= PAD_LONG_PRESS_MS && finger.travel < PAD_TAP_MAX_MOVE_PX) {
        this.drag = 'dragging';
        this.emit({ type: 'dragStart' });
      }
    }
    if (this.inertia) {
      const dt = Math.min(64, Math.max(0, t - this.lastFrameT));
      this.lastFrameT = t;
      if (dt > 0) {
        this.pendingScroll.dx += this.inertiaVel.x * dt;
        this.pendingScroll.dy += this.inertiaVel.y * dt;
        const decay = Math.pow(0.5, dt / PAD_INERTIA_HALF_LIFE_MS);
        this.inertiaVel.x *= decay;
        this.inertiaVel.y *= decay;
        if (Math.hypot(this.inertiaVel.x, this.inertiaVel.y) < PAD_INERTIA_STOP_SPEED) {
          this.inertia = false;
        }
      }
    }
    this.flush(t);
  }

  /** Drop every contact at once (card closed mid-gesture). A drag in
   * progress is ended first, so the host never keeps a stuck button. */
  reset(): void {
    if (this.drag === 'dragging') this.emit({ type: 'dragEnd' });
    this.fingers.clear();
    this.scrolling = false;
    this.drag = 'none';
    this.inertia = false;
    this.pendingGlide = { dx: 0, dy: 0 };
    this.glideDist = 0;
    this.pendingScroll = { dx: 0, dy: 0 };
    this.emit({ type: 'fingers', count: 0 });
  }

  private flush(t: number): void {
    if (this.pendingGlide.dx !== 0 || this.pendingGlide.dy !== 0) {
      const window = Math.max(16, t - this.lastFlushT);
      const speed = this.glideDist / window;
      this.emit({ type: 'glide', dx: this.pendingGlide.dx, dy: this.pendingGlide.dy, speed });
      this.pendingGlide = { dx: 0, dy: 0 };
      this.glideDist = 0;
    }
    this.lastFlushT = t;
    if (this.pendingScroll.dx !== 0 || this.pendingScroll.dy !== 0) {
      this.emit({ type: 'scroll', dx: this.pendingScroll.dx, dy: this.pendingScroll.dy });
      this.pendingScroll = { dx: 0, dy: 0 };
    }
  }

  private centroidNow(): { x: number; y: number } {
    let x = 0;
    let y = 0;
    for (const finger of this.fingers.values()) {
      x += finger.x;
      y += finger.y;
    }
    const n = Math.max(1, this.fingers.size);
    return { x: x / n, y: y / n };
  }

  private emit(intent: TouchpadIntent): void {
    this.onIntent?.(intent);
  }
}
