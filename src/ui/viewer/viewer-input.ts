// Viewer input controller: gestures -> InputMapper -> batched stream writes.
// Flush policy (latency budget): discrete gestures flush on a microtask
// after discrete events; pointer moves flush on the next frame or after a short deadline.
// Sticky panel modifiers live in the core StickyModifiers machine: armed
// ones are consumed (released) when a discrete action completes — a
// pointer click (on button-up), a physical key press (on key-up), or a
// chord — while locked ones stay held until toggled off.
import { InputMapper } from '../../core/input/input-mapper.js';
import { planChord } from '../../core/input/key-chords.js';
import { mapKeyCode } from '../../core/input/key-mapping.js';
import { StickyModifiers, type StickyState } from '../../core/input/sticky-modifiers.js';
import { HID_KEYS } from '../../core/protocol/hid-keys.js';
import { encodeInputBatch, textToEvents } from '../../core/protocol/input-records.js';
import type { StreamHandle } from '../../ports/host-transport.js';
import type { Gesture } from './viewer-stage.js';

export interface InputHost {
  isHolding(): boolean;
  getStream(): StreamHandle | null;
}

export class ViewerInputController {
  private mapper = new InputMapper();
  private sticky = new StickyModifiers();
  private cmdAsCtrl = false;
  private flushQueued = false;
  private frameRequest = 0;
  private flushDeadline = 0;

  /** Notified whenever sticky state changes, so the UI can re-render keys. */
  onStickyChange: (() => void) | null = null;

  constructor(private readonly host: InputHost) {}

  setCmdAsCtrl(on: boolean): void {
    this.cmdAsCtrl = on;
  }

  stickyState(code: number): StickyState {
    return this.sticky.stateOf(code);
  }

  /** Cycle a panel sticky modifier (off -> armed -> locked -> off). */
  toggleSticky(code: number): void {
    if (!this.host.isHolding()) return;
    const { down, up } = this.sticky.toggle(code);
    for (const key of down) this.mapper.keyDown(key);
    for (const key of up) this.mapper.keyUp(key);
    this.scheduleFlush(true);
    this.onStickyChange?.();
  }

  /** Release every held sticky modifier at once (armed and locked). */
  releaseSticky(): void {
    if (!this.host.isHolding()) return;
    const held = this.sticky.heldCodes();
    if (held.length === 0) return;
    for (const code of held) this.mapper.keyUp(code);
    this.sticky.reset();
    this.scheduleFlush(true);
    this.onStickyChange?.();
  }

  gesture(gesture: Gesture): void {
    if (!this.host.isHolding()) return;
    switch (gesture.kind) {
      case 'keydown': {
        const code = gesture.code ? HID_KEYS[mapKeyCode(gesture.code, this.cmdAsCtrl)] : undefined;
        if (code !== undefined) {
          this.mapper.keyDown(code);
          this.scheduleFlush(true);
        }
        break;
      }
      case 'keyup': {
        const code = gesture.code ? HID_KEYS[mapKeyCode(gesture.code, this.cmdAsCtrl)] : undefined;
        if (code !== undefined) {
          this.mapper.keyUp(code);
          this.consumeSticky();
          this.scheduleFlush(true);
        }
        break;
      }
      case 'move':
        this.mapper.pointerMove(gesture.x!, gesture.y!);
        this.scheduleFlush(false);
        break;
      case 'down':
        this.mapper.pointerMove(gesture.x!, gesture.y!);
        this.mapper.buttonDown(gesture.button!, gesture.x!, gesture.y!);
        this.scheduleFlush(true);
        break;
      case 'up':
        this.mapper.buttonUp(gesture.button!, gesture.x!, gesture.y!);
        this.consumeSticky();
        this.scheduleFlush(true);
        break;
      case 'wheel':
        // Sign conversion lives here, the one place gestures become
        // wire events: gesture steps count positive = scroll up, while
        // the engine's wheel delta counts positive = scroll down
        // (upstream record convention; the SDK documents "Positive dy
        // scrolls down"). Negate, or every wheel path lands inverted.
        this.mapper.wheel(gesture.axis!, gesture.deltaSteps! * -120, gesture.x!, gesture.y!);
        this.scheduleFlush(true);
        break;
    }
  }

  chord(codes: readonly number[]): void {
    if (!this.host.isHolding()) return;
    const plan = planChord(codes, new Set(this.sticky.heldCodes()));
    for (const code of plan.down) this.mapper.keyDown(code);
    for (const code of plan.up) this.mapper.keyUp(code);
    this.consumeSticky();
    this.scheduleFlush(true);
  }

  sendText(text: string): void {
    if (!this.host.isHolding()) return;
    this.mapper.enqueue(textToEvents(text));
    this.scheduleFlush(true);
  }

  releaseAll(): void {
    const hadInput = this.mapper.hasPressedState;
    this.reset();
    if (hadInput && this.host.isHolding()) {
      this.mapper.releaseAll();
      this.flush();
    }
  }

  reset(): void {
    this.mapper.reset();
    this.sticky.reset();
    this.cancelScheduledFrame();
    this.onStickyChange?.();
  }

  /** Release armed sticky modifiers after a completed action; locked stay. */
  private consumeSticky(): void {
    const released = this.sticky.consumeAction();
    if (released.length === 0) return;
    for (const code of released) this.mapper.keyUp(code);
    this.onStickyChange?.();
  }

  private cancelScheduledFrame(): void {
    cancelAnimationFrame(this.frameRequest);
    clearTimeout(this.flushDeadline);
    this.frameRequest = 0;
    this.flushDeadline = 0;
  }

  private scheduleFlush(discrete: boolean, paced = false): void {
    if (discrete) {
      if (!this.flushQueued) {
        this.flushQueued = true;
        queueMicrotask(() => {
          this.flushQueued = false;
          this.flush();
        });
      }
    } else if (!this.frameRequest) {
      const flush = () => {
        this.cancelScheduledFrame();
        this.flush();
      };
      this.frameRequest = requestAnimationFrame(flush);
      if (!paced) this.flushDeadline = window.setTimeout(flush, 1);
    }
  }

  private flush(): void {
    this.cancelScheduledFrame();
    const stream = this.host.getStream();
    if (!this.host.isHolding() || !stream || this.mapper.pendingCount === 0) return;
    const events = this.mapper.flush();
    if (events.length === 0) return;
    try {
      stream.sendInputBatch(encodeInputBatch(events));
    } catch {
      this.reset();
      return;
    }
    if (this.mapper.pendingCount) this.scheduleFlush(false, true);
  }
}
