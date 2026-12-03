// Viewer stage: the canvas surface plus all raw pointer/keyboard capture.
// Converts DOM events into normalized gestures for the app; knows nothing
// about transports. Discrete gestures are flagged so the app can flush them
// immediately (input latency budget), moves are coalesced by the mapper.
// (File-size note: capture stays in one file on purpose — the touch state
// machine, scroll mode and gesture emission share one coordinate space and
// one event ordering; cursor rendering already lives in stage-cursor.ts.)
import { define } from '../shared/dom.js';
import { ScrollAccumulator } from '../../core/input/scroll-accumulator.js';
import type { PointerOrigin } from '../../core/input/pointer-position.js';
import type { CursorMessage } from '../../core/protocol/nsl1.js';
import { StageCursor } from './stage-cursor.js';

export interface Gesture {
  kind: 'move' | 'down' | 'up' | 'wheel' | 'keydown' | 'keyup';
  x?: number;
  y?: number;
  button?: 1 | 2 | 3;
  axis?: 'vertical' | 'horizontal';
  deltaSteps?: number; // wheel, in 120-unit steps
  code?: string; // KeyboardEvent.code for key gestures
  /** 'real' when a physical pointer produced this gesture, else 'virtual'. */
  origin: PointerOrigin;
  discrete: boolean;
}

const BUTTONS: Record<number, 1 | 2 | 3 | undefined> = { 0: 1, 1: 2, 2: 3 };

/** A first touch's button-down is held back this long so a second finger
 * can turn the gesture into a two-finger scroll without firing a click. */
const TOUCH_DOWN_DEFER_MS = 120;

export class ViewerStage extends HTMLElement {
  onGesture: ((gesture: Gesture) => void) | null = null;
  onCancel: (() => void) | null = null;
  readonly canvas = document.createElement('canvas');
  private readonly cursor = new StageCursor(this.canvas);
  private inputEnabled = false;

  get canInput(): boolean {
    return this.inputEnabled;
  }

  set canInput(on: boolean) {
    this.inputEnabled = on;
    this.cursor.setEnabled(on);
  }
  private wheelAcc = new ScrollAccumulator();
  private touchScrollAcc = new ScrollAccumulator();
  private touches = new Map<number, { x: number; y: number }>();
  private scrolling = false;
  private scrollMidY = 0;
  private pendingTouch: { id: number; x: number; y: number; timer: number } | null = null;
  private downTouchId = -1;

  connectedCallback(): void {
    this.canvas.tabIndex = 0;
    this.canvas.setAttribute('aria-label', '远程桌面画面。在此区域点击后可直接键鼠操作。');
    this.appendChild(this.canvas);
    this.cursor.attach(this);
    this.bind();
  }

  disconnectedCallback(): void {
    this.cursor.detach();
  }

  /** Normalized 0..1 coordinates inside the frame, or null when outside. */
  private coords(
    event: { clientX: number; clientY: number },
    clamp = false,
  ): { x: number; y: number } | null {
    const rect = this.canvas.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return null;
    const x = (event.clientX - rect.left) / rect.width;
    const y = (event.clientY - rect.top) / rect.height;
    if (!clamp && (x < 0 || x > 1 || y < 0 || y > 1)) return null;
    return { x: Math.max(0, Math.min(1, x)), y: Math.max(0, Math.min(1, y)) };
  }

  private bind(): void {
    const c = this.canvas;
    c.addEventListener('pointerdown', (event) => {
      if (!this.canInput) return;
      c.focus();
      c.setPointerCapture(event.pointerId);
      if (event.pointerType === 'touch') {
        this.touches.set(event.pointerId, { x: event.clientX, y: event.clientY });
        event.preventDefault();
        if (this.touches.size === 2) {
          this.dropPendingTouch();
          this.beginScroll();
          return;
        }
        if (this.touches.size > 2) return;
        // Single touch: defer the button-down briefly (see TOUCH_DOWN_DEFER_MS).
        const id = event.pointerId;
        const timer = window.setTimeout(() => {
          if (this.pendingTouch?.id !== id) return;
          const pending = this.pendingTouch;
          this.pendingTouch = null;
          const pos = this.coords({ clientX: pending.x, clientY: pending.y }, true);
          if (!pos) return;
          this.downTouchId = id;
          this.onGesture?.({ kind: 'down', button: 1, ...pos, origin: 'virtual', discrete: true });
        }, TOUCH_DOWN_DEFER_MS);
        this.pendingTouch = { id, x: event.clientX, y: event.clientY, timer };
        return;
      }
      const pos = this.coords(event);
      const button = BUTTONS[event.button];
      if (!pos || !button) return;
      event.preventDefault();
      this.onGesture?.({ kind: 'down', button, ...pos, origin: 'real', discrete: true });
    });
    // Native pointermove can be held until the next refresh by the browser.
    const motion = 'onpointerrawupdate' in window ? 'pointerrawupdate' : 'pointermove';
    c.addEventListener(motion, (event) => {
      if (!this.canInput || !(event instanceof PointerEvent)) return;
      if (event.pointerType === 'touch' && this.touchMove(event)) return;
      const pos = this.coords(event, c.hasPointerCapture(event.pointerId));
      if (!pos) return;
      const origin = event.pointerType === 'touch' ? 'virtual' : 'real';
      this.onGesture?.({ kind: 'move', ...pos, origin, discrete: false });
    });
    // pointerrawupdate does not fire for touch pointers in every browser;
    // touch moves are also routed through pointermove. Duplicates are
    // harmless: scroll deltas come from absolute midpoints (a repeat is a
    // zero delta) and the mapper coalesces plain moves between flushes.
    c.addEventListener('pointermove', (event) => {
      if (!this.canInput || event.pointerType !== 'touch') return;
      if (this.touchMove(event)) return;
      const pos = this.coords(event, c.hasPointerCapture(event.pointerId));
      if (!pos) return;
      this.onGesture?.({ kind: 'move', ...pos, origin: 'virtual', discrete: false });
    });
    c.addEventListener('pointerup', (event) => {
      if (!this.canInput) return;
      if (this.touchEnd(event, true)) return;
      const pos = this.coords(event, true);
      const button = BUTTONS[event.button];
      if (!pos || !button) return;
      const origin = event.pointerType === 'touch' ? 'virtual' : 'real';
      this.onGesture?.({ kind: 'up', button, ...pos, origin, discrete: true });
    });
    c.addEventListener('pointercancel', (event) => {
      if (!this.touchEnd(event, false)) this.onCancel?.();
    });
    c.addEventListener('blur', () => {
      this.dropPendingTouch();
      this.onCancel?.();
    });
    c.addEventListener('contextmenu', (event) => {
      if (this.canInput) event.preventDefault();
    });
    c.addEventListener(
      'wheel',
      (event) => {
        if (!this.canInput) return;
        const pos = this.coords(event);
        if (!pos) return;
        event.preventDefault();
        const axis =
          event.shiftKey || Math.abs(event.deltaX) > Math.abs(event.deltaY)
            ? 'horizontal'
            : 'vertical';
        const raw = axis === 'horizontal' ? event.deltaX : event.deltaY;
        const scaled = event.deltaMode === 1 ? raw * 33 : raw;
        const steps = this.wheelAcc.add(scaled);
        if (steps !== 0) {
          this.onGesture?.({
            kind: 'wheel',
            axis,
            deltaSteps: Math.max(-10, Math.min(10, -steps)),
            ...pos,
            origin: 'real',
            discrete: true,
          });
        }
      },
      { passive: false },
    );
    c.addEventListener('keydown', (event) => {
      if (!this.canInput || event.code === 'F5' || event.code === 'F12') return;
      // Keep keys like Tab/arrows/Space inside the remote session.
      event.preventDefault();
      this.onGesture?.({ kind: 'keydown', code: event.code, origin: 'real', discrete: true });
    });
    c.addEventListener('keyup', (event) => {
      if (!this.canInput || event.code === 'F5' || event.code === 'F12') return;
      event.preventDefault();
      this.onGesture?.({ kind: 'keyup', code: event.code, origin: 'real', discrete: true });
    });
  }

  /** Route a touch move; returns true when the move was consumed. */
  private touchMove(event: PointerEvent): boolean {
    if (!this.touches.has(event.pointerId)) return false;
    this.touches.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (this.scrolling) {
      this.feedScroll();
      return true;
    }
    if (this.pendingTouch?.id === event.pointerId) {
      this.pendingTouch.x = event.clientX;
      this.pendingTouch.y = event.clientY;
      return true;
    }
    return false;
  }

  /** Shared touch teardown for pointerup/pointercancel; returns true when
   * the event was fully consumed as a touch gesture. With emitTap, a quick
   * tap whose deferred down never fired still emits its down/up pair. */
  private touchEnd(event: PointerEvent, emitTap: boolean): boolean {
    if (event.pointerType !== 'touch' || !this.touches.delete(event.pointerId)) return false;
    if (this.scrolling) {
      if (this.touches.size === 0) this.endScroll();
      return true; // the button was already released when scroll mode began
    }
    if (this.pendingTouch?.id === event.pointerId) {
      // Quick tap: the deferred down never fired — emit the pair now.
      this.dropPendingTouch();
      const pos = emitTap ? this.coords(event, true) : null;
      if (pos) {
        this.onGesture?.({ kind: 'down', button: 1, ...pos, origin: 'virtual', discrete: true });
        this.onGesture?.({ kind: 'up', button: 1, ...pos, origin: 'virtual', discrete: true });
      }
      return true;
    }
    if (this.downTouchId === event.pointerId) this.downTouchId = -1;
    return false;
  }

  private dropPendingTouch(): void {
    if (!this.pendingTouch) return;
    clearTimeout(this.pendingTouch.timer);
    this.pendingTouch = null;
  }

  /** Second touch landed: release the first finger's button (if it was ever
   * sent), then switch to scroll mode. */
  private beginScroll(): void {
    if (this.downTouchId >= 0) {
      const [first] = this.touches.values();
      const pos = first ? this.coords({ clientX: first.x, clientY: first.y }, true) : null;
      if (pos) this.onGesture?.({ kind: 'up', button: 1, ...pos, origin: 'virtual', discrete: true });
      this.downTouchId = -1;
    }
    this.scrolling = true;
    this.scrollMidY = this.midpoint().y;
    this.touchScrollAcc.reset();
  }

  private endScroll(): void {
    this.scrolling = false;
    this.touchScrollAcc.reset();
  }

  private midpoint(): { x: number; y: number } {
    let x = 0;
    let y = 0;
    for (const point of this.touches.values()) {
      x += point.x;
      y += point.y;
    }
    const n = Math.max(1, this.touches.size);
    return { x: x / n, y: y / n };
  }

  /** Fingers sliding up scroll the remote view down (natural scrolling). */
  private feedScroll(): void {
    const mid = this.midpoint();
    const steps = this.touchScrollAcc.add(-(mid.y - this.scrollMidY));
    this.scrollMidY = mid.y;
    if (steps === 0) return;
    const pos = this.coords({ clientX: mid.x, clientY: mid.y }, true);
    if (!pos) return;
    this.onGesture?.({
      kind: 'wheel',
      axis: 'vertical',
      deltaSteps: Math.max(-10, Math.min(10, -steps)),
      ...pos,
      origin: 'virtual',
      discrete: true,
    });
  }

  focusStage(): void {
    this.canvas.focus();
  }

  /** Draw the shared pointer position as an on-screen cursor overlay. */
  renderPointer(x: number, y: number, origin: PointerOrigin): void {
    this.cursor.render(x, y, origin);
  }

  /** Render the engine's cursor shape as the canvas CSS cursor (real
   * pointers) and as the overlay image (virtual placements). */
  setCursor(cursor: CursorMessage): void {
    const css = this.cursor.setShape(cursor);
    if (css === null) {
      this.clearCursor();
      return;
    }
    this.canvas.style.cursor = css;
  }

  clearCursor(): void {
    this.cursor.clearShape();
    this.canvas.style.cursor = '';
  }
}

define('ra-viewer-stage', ViewerStage);
