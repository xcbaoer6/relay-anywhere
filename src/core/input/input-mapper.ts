// Input mapper: semantic UI gestures -> ordered input events.
// Owns pressed-key/button state, coalesces pointer moves between flushes
// (a move supersedes the previous un-flushed move unless a discrete event
// intervened), and guarantees releaseAll on blur so no key ever sticks.
import { MAX_INPUT_BATCH, type InputEvent } from '../protocol/input-records.js';
import { modifierMask } from '../protocol/hid-keys.js';

export class InputMapper {
  private queue: InputEvent[] = [];
  private head = 0;
  private pressedKeys = new Set<number>();
  private pressedButtons = new Set<number>();
  private moveIndex = -1; // queue index of the coalescible pointerMove, if any

  private masks(): { buttons: number; modifiers: number } {
    let buttons = 0;
    for (const b of this.pressedButtons) buttons |= 1 << (b - 1);
    return { buttons, modifiers: modifierMask(this.pressedKeys) };
  }

  private push(event: InputEvent, coalescible = false): void {
    if (coalescible && this.moveIndex >= 0) {
      this.queue[this.moveIndex] = event;
      return;
    }
    this.queue.push(event);
    this.moveIndex = coalescible ? this.queue.length - 1 : -1;
  }

  keyDown(hidCode: number): void {
    if (this.pressedKeys.has(hidCode)) return; // swallow OS auto-repeat
    this.pressedKeys.add(hidCode);
    this.push({ type: 'keyDown', key: hidCode, ...this.masks() });
  }

  keyUp(hidCode: number): void {
    if (!this.pressedKeys.delete(hidCode)) return;
    this.push({ type: 'keyUp', key: hidCode, ...this.masks() });
  }

  pointerMove(x: number, y: number): void {
    this.push({ type: 'pointerMove', x, y, ...this.masks() }, true);
  }

  buttonDown(button: 1 | 2 | 3, x: number, y: number): void {
    this.pressedButtons.add(button);
    this.push({ type: 'buttonDown', button, x, y, ...this.masks() });
  }

  buttonUp(button: 1 | 2 | 3, x: number, y: number): void {
    this.pressedButtons.delete(button);
    this.push({ type: 'buttonUp', button, x, y, ...this.masks() });
  }

  wheel(axis: 'vertical' | 'horizontal', delta: number, x: number, y: number): void {
    this.push({ type: 'wheel', axis, delta, x, y, ...this.masks() });
  }

  /** Immediate (non-coalesced) discrete events: combos, text runs. */
  enqueue(events: readonly InputEvent[]): void {
    for (const event of events) this.push(event);
  }

  reset(): void {
    this.queue = [];
    this.head = 0;
    this.pressedKeys.clear();
    this.pressedButtons.clear();
    this.moveIndex = -1;
  }

  /** Release held input without sending queued actions after a handoff or blur. */
  releaseAll(): void {
    this.reset();
    this.push({ type: 'releaseAll' });
  }

  get hasPressedState(): boolean {
    return this.pressedKeys.size > 0 || this.pressedButtons.size > 0;
  }

  /** Drain queued events (at most one batch of 256 per call). */
  flush(): InputEvent[] {
    const end = this.head + MAX_INPUT_BATCH;
    const out = this.queue.slice(this.head, end);
    this.head += out.length;
    if (this.moveIndex < this.head) this.moveIndex = -1;
    if (this.head === this.queue.length) {
      this.queue.length = 0;
      this.head = 0;
    }
    return out;
  }

  get pendingCount(): number {
    return this.queue.length - this.head;
  }
}
