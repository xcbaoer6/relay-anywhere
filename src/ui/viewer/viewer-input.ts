// Viewer input controller: gestures -> InputMapper -> batched stream writes.
// Flush policy (latency budget): discrete gestures flush on a microtask
// (same-frame merge, sub-millisecond), pointer moves ride the rAF loop.
import { InputMapper } from '../../core/input/input-mapper.js';
import { TrackpadController } from '../../core/input/trackpad.js';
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
  private trackpad = new TrackpadController(this.mapper);
  private stickyHeld = new Set<number>();
  private flushQueued = false;
  mouseMode: 'direct' | 'trackpad' = 'direct';

  constructor(private readonly host: InputHost) {}

  gesture(gesture: Gesture): void {
    if (!this.host.isHolding()) return;
    switch (gesture.kind) {
      case 'keydown': {
        const code = gesture.code ? HID_KEYS[gesture.code] : undefined;
        if (code !== undefined) { this.mapper.keyDown(code); this.scheduleFlush(true); }
        break;
      }
      case 'keyup': {
        const code = gesture.code ? HID_KEYS[gesture.code] : undefined;
        if (code !== undefined) { this.mapper.keyUp(code); this.scheduleFlush(true); }
        break;
      }
      case 'move':
        if (this.mouseMode === 'direct') this.mapper.pointerMove(gesture.x!, gesture.y!);
        else this.trackpad.move(gesture.x!, gesture.y!);
        this.scheduleFlush(false);
        break;
      case 'down':
        if (this.mouseMode === 'direct') {
          this.mapper.pointerMove(gesture.x!, gesture.y!);
          this.mapper.buttonDown(gesture.button!, gesture.x!, gesture.y!);
        } else this.trackpad.down(gesture.x!, gesture.y!);
        this.scheduleFlush(true);
        break;
      case 'up':
        if (this.mouseMode === 'direct') {
          this.mapper.buttonUp(gesture.button!, gesture.x!, gesture.y!);
        } else this.trackpad.up(gesture.button!);
        this.scheduleFlush(true);
        break;
      case 'wheel':
        this.mapper.wheel(gesture.axis!, gesture.deltaSteps! * 120, gesture.x!, gesture.y!);
        this.scheduleFlush(true);
        break;
    }
  }

  keyTap(code: number): void {
    this.mapper.keyDown(code);
    this.mapper.keyUp(code);
    this.scheduleFlush(true);
  }

  stickyChange(codes: number[]): void {
    const next = new Set(codes);
    for (const code of next) if (!this.stickyHeld.has(code)) this.mapper.keyDown(code);
    for (const code of this.stickyHeld) if (!next.has(code)) this.mapper.keyUp(code);
    this.stickyHeld = next;
    this.scheduleFlush(true);
  }

  sendText(text: string): void {
    this.mapper.enqueue(textToEvents(text));
    this.scheduleFlush(true);
  }

  releaseAll(): void {
    this.mapper.releaseAll();
    this.flush();
  }

  private scheduleFlush(discrete: boolean): void {
    if (discrete) {
      if (!this.flushQueued) {
        this.flushQueued = true;
        queueMicrotask(() => {
          this.flushQueued = false;
          this.flush();
        });
      }
    } else {
      requestAnimationFrame(() => this.flush());
    }
  }

  private flush(): void {
    const stream = this.host.getStream();
    if (!this.host.isHolding() || !stream || this.mapper.pendingCount === 0) return;
    const events = this.mapper.flush();
    if (events.length === 0) return;
    try {
      stream.sendInputBatch(encodeInputBatch(events));
    } catch {
      // Stream hiccup: the session machine's close handling drives recovery.
    }
  }
}
