// Viewer input controller: gestures -> InputMapper -> batched stream writes.
// Flush policy (latency budget): discrete gestures flush on a microtask
// after discrete events; pointer moves flush on the next frame or after a short deadline.
import { InputMapper } from '../../core/input/input-mapper.js';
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
  private stickyHeld = new Set<number>();
  private flushQueued = false;
  private frameRequest = 0;
  private flushDeadline = 0;

  constructor(private readonly host: InputHost) {}

  gesture(gesture: Gesture): void {
    if (!this.host.isHolding()) return;
    switch (gesture.kind) {
      case 'keydown': {
        const code = gesture.code ? HID_KEYS[gesture.code] : undefined;
        if (code !== undefined) {
          this.mapper.keyDown(code);
          this.scheduleFlush(true);
        }
        break;
      }
      case 'keyup': {
        const code = gesture.code ? HID_KEYS[gesture.code] : undefined;
        if (code !== undefined) {
          this.mapper.keyUp(code);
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
        this.scheduleFlush(true);
        break;
      case 'wheel':
        this.mapper.wheel(gesture.axis!, gesture.deltaSteps! * 120, gesture.x!, gesture.y!);
        this.scheduleFlush(true);
        break;
    }
  }

  chord(codes: number[]): void {
    if (!this.host.isHolding()) return;
    for (const code of codes) this.mapper.keyDown(code);
    for (let index = codes.length - 1; index >= 0; index -= 1) {
      const code = codes[index]!;
      if (!this.stickyHeld.has(code)) this.mapper.keyUp(code);
    }
    this.scheduleFlush(true);
  }

  stickyChange(codes: number[]): void {
    if (!this.host.isHolding()) return;
    const next = new Set(codes);
    for (const code of next) if (!this.stickyHeld.has(code)) this.mapper.keyDown(code);
    for (const code of this.stickyHeld) if (!next.has(code)) this.mapper.keyUp(code);
    this.stickyHeld = next;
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
    this.stickyHeld.clear();
    this.cancelScheduledFrame();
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
