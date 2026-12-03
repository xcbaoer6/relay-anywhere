// Joystick motion engine: a held direction -> per-frame cursor displacement.
// Pure logic: the caller feeds timestamps, the engine owns the speed ramp
// (slow at first for precise landing, faster the longer the direction is
// held). Displacement is in normalized frame coordinates (0..1 per axis).
export const JOYSTICK_TUNING = {
  /** Cursor speed the moment a direction is pressed, fraction of frame / s. */
  startSpeed: 0.1,
  /** Cursor speed once the ramp completes, fraction of frame / s. */
  maxSpeed: 0.85,
  /** Time from press to full speed, ms. */
  rampMs: 1100,
  /** Center-button hold time that becomes a right click, ms. */
  longPressMs: 450,
  /** Max gap between two taps that still reads as a double click, ms. */
  doubleTapMs: 300,
} as const;

export interface JoystickDelta {
  dx: number;
  dy: number;
}

export class JoystickEngine {
  private dirX = 0;
  private dirY = 0;
  private heldSince = 0;
  private lastTick = 0;

  /** Begin (or redirect) a hold. Direction components are -1, 0 or 1. */
  press(dirX: number, dirY: number, now: number): void {
    const fresh = this.dirX === 0 && this.dirY === 0;
    this.dirX = dirX;
    this.dirY = dirY;
    if (fresh) this.heldSince = now;
    this.lastTick = now;
  }

  release(): void {
    this.dirX = 0;
    this.dirY = 0;
  }

  get held(): boolean {
    return this.dirX !== 0 || this.dirY !== 0;
  }

  /** Current speed in fraction-of-frame per second, ramped by hold time. */
  speedAt(now: number): number {
    if (!this.held) return 0;
    const t = Math.min(1, Math.max(0, (now - this.heldSince) / JOYSTICK_TUNING.rampMs));
    const { startSpeed, maxSpeed } = JOYSTICK_TUNING;
    return startSpeed + (maxSpeed - startSpeed) * t;
  }

  /** Advance to `now`; returns the displacement since the previous tick. */
  tick(now: number): JoystickDelta {
    if (!this.held) {
      this.lastTick = now;
      return { dx: 0, dy: 0 };
    }
    const dt = Math.max(0, now - this.lastTick);
    this.lastTick = now;
    const length = Math.hypot(this.dirX, this.dirY) || 1;
    const scale = (this.speedAt(now) * dt) / 1000 / length;
    return { dx: this.dirX * scale, dy: this.dirY * scale };
  }
}
