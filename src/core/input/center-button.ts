// Center-button classifier: turns raw press/release timings into semantic
// actions. A tap emits a click immediately (no double-click wait, so click
// latency stays zero); a second tap inside the double-tap window additionally
// labels a double-click, and the two real down/up pairs let the remote OS
// synthesize the double click itself. Holding past the long-press threshold
// emits one right click at the threshold moment and consumes the press.
import { JOYSTICK_TUNING } from './joystick-engine.js';

export type CenterAction = 'click' | 'double-click' | 'right-click';

export class CenterButtonClassifier {
  private pressAt = -1;
  private longFired = false;
  private lastTapAt = -Infinity;

  press(now: number): void {
    this.pressAt = now;
    this.longFired = false;
  }

  /** Called while pressed (timer / frame): fires the long-press action once. */
  poll(now: number): CenterAction[] {
    if (this.pressAt < 0 || this.longFired) return [];
    if (now - this.pressAt >= JOYSTICK_TUNING.longPressMs) {
      this.longFired = true;
      return ['right-click'];
    }
    return [];
  }

  release(now: number): CenterAction[] {
    if (this.pressAt < 0) return [];
    const wasLong = this.longFired || now - this.pressAt >= JOYSTICK_TUNING.longPressMs;
    this.pressAt = -1;
    this.longFired = false;
    if (wasLong) {
      this.lastTapAt = -Infinity; // a long press never pairs into a double click
      return [];
    }
    const double = now - this.lastTapAt <= JOYSTICK_TUNING.doubleTapMs;
    this.lastTapAt = double ? -Infinity : now;
    return [double ? 'double-click' : 'click'];
  }
}
