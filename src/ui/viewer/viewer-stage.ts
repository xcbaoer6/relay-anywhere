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
  deltaSteps?: number; // wheel steps, positive = scroll up (converted to the wire's positive-down delta in ViewerInputController)
  code?: string; // KeyboardEvent.code for key gestures
  /** 'real' when a physical pointer produced this gesture, else 'virtual'. */
  origin: PointerOrigin;
  discrete: boolean;
}

const BUTTONS: Record<number, 1 | 2 | 3 | undefined> = { 0: 1, 1: 2, 2: 3 };

/** A press is classified before it reaches the remote: a quick release
 * is a click (emitted as a down/up pair), early movement past the slop
 * is a remote drag (the down fires at the press point), and a press
 * held still this long becomes a local view pan instead — no remote
 * events at all. The window also covers the two-finger case: a second
 * finger landing inside it turns the gesture into a scroll. */
const PRESS_CLASSIFY_MS = 300;
const PRESS_SLOP_PX = 10;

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
  private pendingTouch: {
    id: number;
    startX: number;
    startY: number;
    x: number;
    y: number;
    timer: number;
  } | null = null;
  private downTouchId = -1;
  /** Local view pan (long-press drag): purely a CSS transform on the
   * canvas plus the matching cursor-overlay offset — the remote only
   * ever sees the shared pointer position, never the pan itself. */
  panEnabled = false;
  private panning = false;
  private panId = -1;
  private panStart = { x: 0, y: 0 };
  private panBase = { x: 0, y: 0 };
  private panOffset = { x: 0, y: 0 };
  private lastTap = { t: 0, x: 0, y: 0 };
  private pendingMouse: {
    id: number;
    startX: number;
    startY: number;
    x: number;
    y: number;
    timer: number;
  } | null = null;
  private mouseDownSent = false;
  private readonly panHint = document.createElement('div');
  /** Enhancement overlay: stacked exactly over the canvas (the cursor
   * overlay keeps reading the canvas box, so coordinates never move).
   * While active the source canvas is hidden, not removed. */
  private enhanceEl: HTMLElement | null = null;
  private enhanceOn = false;
  private enhanceBox = { left: -1, top: -1, width: 0, height: 0 };

  connectedCallback(): void {
    this.canvas.tabIndex = 0;
    this.canvas.setAttribute('aria-label', '远程桌面画面。在此区域点击后可直接键鼠操作。');
    this.appendChild(this.canvas);
    this.panHint.className = 'pan-hint';
    this.panHint.textContent = '拖屏中 · 松手放开 · 双击复位';
    this.panHint.setAttribute('aria-hidden', 'true');
    this.appendChild(this.panHint);
    this.cursor.attach(this);
    this.bind();
  }

  disconnectedCallback(): void {
    this.dropPendingTouch();
    this.dropPendingMouse();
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
      if (!this.canInput && !this.panEnabled) return;
      c.focus();
      c.setPointerCapture(event.pointerId);
      if (event.pointerType === 'touch') {
        this.touches.set(event.pointerId, { x: event.clientX, y: event.clientY });
        event.preventDefault();
        if (this.touches.size === 2) {
          if (!this.canInput) return;
          if (this.panning) this.endPan();
          this.dropPendingTouch();
          this.beginScroll();
          return;
        }
        if (this.touches.size > 2) return;
        // Single touch: classify the press first (see PRESS_CLASSIFY_MS).
        const id = event.pointerId;
        const timer = window.setTimeout(() => {
          if (this.pendingTouch?.id !== id) return;
          const pending = this.pendingTouch;
          this.pendingTouch = null;
          this.expirePress('touch', id, pending.x, pending.y);
        }, PRESS_CLASSIFY_MS);
        this.pendingTouch = {
          id,
          startX: event.clientX,
          startY: event.clientY,
          x: event.clientX,
          y: event.clientY,
          timer,
        };
        return;
      }
      const button = BUTTONS[event.button];
      if (!button) return;
      if (button === 1) {
        // Left button goes through the same classification as touch.
        const id = event.pointerId;
        const timer = window.setTimeout(() => {
          if (this.pendingMouse?.id !== id) return;
          const pending = this.pendingMouse;
          this.pendingMouse = null;
          this.expirePress('mouse', id, pending.x, pending.y);
        }, PRESS_CLASSIFY_MS);
        this.pendingMouse = {
          id,
          startX: event.clientX,
          startY: event.clientY,
          x: event.clientX,
          y: event.clientY,
          timer,
        };
        event.preventDefault();
        return;
      }
      if (!this.canInput) return;
      const pos = this.coords(event);
      if (!pos) return;
      event.preventDefault();
      this.onGesture?.({ kind: 'down', button, ...pos, origin: 'real', discrete: true });
    });
    // Native pointermove can be held until the next refresh by the browser.
    const motion = 'onpointerrawupdate' in window ? 'pointerrawupdate' : 'pointermove';
    c.addEventListener(motion, (event) => {
      if (!(event instanceof PointerEvent)) return;
      if (this.panning && event.pointerId === this.panId) {
        this.updatePan(event.clientX, event.clientY);
        return;
      }
      if (!this.canInput && !this.panEnabled) return;
      if (event.pointerType === 'touch' && this.touchMove(event)) return;
      if (event.pointerType !== 'touch' && this.mouseMove(event)) return;
      if (!this.canInput) return;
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
      if (event.pointerType !== 'touch') return;
      if (this.panning && event.pointerId === this.panId) {
        this.updatePan(event.clientX, event.clientY);
        return;
      }
      if (!this.canInput && !this.panEnabled) return;
      if (this.touchMove(event)) return;
      if (!this.canInput) return;
      const pos = this.coords(event, c.hasPointerCapture(event.pointerId));
      if (!pos) return;
      this.onGesture?.({ kind: 'move', ...pos, origin: 'virtual', discrete: false });
    });
    c.addEventListener('pointerup', (event) => {
      if (!this.canInput && !this.panEnabled) return;
      if (this.panning && event.pointerId === this.panId) {
        this.endPan();
        this.touches.delete(event.pointerId);
        return;
      }
      if (event.pointerType !== 'touch' && event.button === 0) {
        if (this.pendingMouse?.id === event.pointerId) {
          this.dropPendingMouse();
          this.noteTap(event.clientX, event.clientY);
          if (this.canInput) {
            const pos = this.coords(event, true);
            if (pos) {
              this.onGesture?.({ kind: 'down', button: 1, ...pos, origin: 'real', discrete: true });
              this.onGesture?.({ kind: 'up', button: 1, ...pos, origin: 'real', discrete: true });
            }
          }
          return;
        }
        if (this.mouseDownSent) this.mouseDownSent = false;
      }
      if (!this.canInput) {
        this.touches.delete(event.pointerId);
        return;
      }
      if (this.touchEnd(event, true)) return;
      const pos = this.coords(event, true);
      const button = BUTTONS[event.button];
      if (!pos || !button) return;
      const origin = event.pointerType === 'touch' ? 'virtual' : 'real';
      this.onGesture?.({ kind: 'up', button, ...pos, origin, discrete: true });
    });
    c.addEventListener('pointercancel', (event) => {
      if (this.panning && event.pointerId === this.panId) {
        this.endPan();
        this.touches.delete(event.pointerId);
        return;
      }
      this.dropPendingMouse();
      if (!this.touchEnd(event, false)) this.onCancel?.();
    });
    c.addEventListener('blur', () => {
      this.dropPendingTouch();
      this.dropPendingMouse();
      if (this.panning) this.endPan();
      this.onCancel?.();
    });
    c.addEventListener('dblclick', () => this.resetPan());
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
      const pending = this.pendingTouch;
      pending.x = event.clientX;
      pending.y = event.clientY;
      // Movement past the slop settles it: this is a remote drag, so the
      // held-back down fires now, at the original press point.
      if (
        Math.hypot(event.clientX - pending.startX, event.clientY - pending.startY) >
        PRESS_SLOP_PX
      ) {
        this.dropPendingTouch();
        if (this.canInput) {
          const pos = this.coords({ clientX: pending.startX, clientY: pending.startY }, true);
          if (pos) {
            this.downTouchId = event.pointerId;
            this.onGesture?.({
              kind: 'down',
              button: 1,
              ...pos,
              origin: 'virtual',
              discrete: true,
            });
          }
        }
      }
      return true;
    }
    return false;
  }

  /** Route a mouse move while a left press is being classified; returns
   * true when the move was swallowed (still inside the slop). Once the
   * drag is real the held-back down fires at the press point and the
   * move itself flows on to the generic emission. */
  private mouseMove(event: PointerEvent): boolean {
    if (this.pendingMouse?.id !== event.pointerId) return false;
    const pending = this.pendingMouse;
    pending.x = event.clientX;
    pending.y = event.clientY;
    if (
      Math.hypot(event.clientX - pending.startX, event.clientY - pending.startY) <=
      PRESS_SLOP_PX
    )
      return true;
    this.dropPendingMouse();
    if (this.canInput) {
      const pos = this.coords({ clientX: pending.startX, clientY: pending.startY }, true);
      if (pos) {
        this.mouseDownSent = true;
        this.onGesture?.({ kind: 'down', button: 1, ...pos, origin: 'real', discrete: true });
      }
    }
    return false;
  }

  private dropPendingMouse(): void {
    if (!this.pendingMouse) return;
    clearTimeout(this.pendingMouse.timer);
    this.pendingMouse = null;
  }

  /** The classification window expired with the press held still: pan
   * the local view when panning is on; if the session state changed
   * mid-press and panning is off, fall back to a plain remote press so
   * the gesture is never swallowed silently. */
  private expirePress(source: 'touch' | 'mouse', id: number, x: number, y: number): void {
    if (this.panEnabled) {
      this.enterPan(id, x, y);
      return;
    }
    if (!this.canInput) return;
    const pos = this.coords({ clientX: x, clientY: y }, true);
    if (!pos) return;
    if (source === 'touch') this.downTouchId = id;
    else this.mouseDownSent = true;
    this.onGesture?.({
      kind: 'down',
      button: 1,
      ...pos,
      origin: source === 'touch' ? 'virtual' : 'real',
      discrete: true,
    });
  }

  private enterPan(id: number, x: number, y: number): void {
    this.panning = true;
    this.panId = id;
    this.panStart = { x, y };
    this.panBase = { ...this.panOffset };
    this.canvas.style.transition = '';
    if (this.enhanceEl) this.enhanceEl.style.transition = '';
    this.canvas.style.cursor = 'grabbing';
    this.classList.add('is-panning');
  }

  private updatePan(x: number, y: number): void {
    const maxX = this.canvas.clientWidth / 2;
    const maxY = this.canvas.clientHeight / 2;
    this.panOffset = {
      x: Math.max(-maxX, Math.min(maxX, this.panBase.x + (x - this.panStart.x))),
      y: Math.max(-maxY, Math.min(maxY, this.panBase.y + (y - this.panStart.y))),
    };
    this.applyPan();
  }

  private endPan(): void {
    this.panning = false;
    this.panId = -1;
    this.canvas.style.cursor = '';
    this.classList.remove('is-panning');
  }

  private applyPan(): void {
    const transform = `translate(${this.panOffset.x}px, ${this.panOffset.y}px)`;
    this.canvas.style.transform = transform;
    if (this.enhanceEl) this.enhanceEl.style.transform = transform;
    this.cursor.setPan(this.panOffset.x, this.panOffset.y);
  }

  /** Attach the enhancement overlay element (owned by the enhancer). */
  attachEnhancer(element: HTMLElement): void {
    this.enhanceEl = element;
    element.style.display = 'none';
    this.appendChild(element);
    this.enhanceBox = { left: -1, top: -1, width: 0, height: 0 };
    this.syncEnhanceGeometry();
  }

  /** Show the enhancement overlay instead of the raw canvas (or back). */
  setEnhanceActive(on: boolean): void {
    if (!this.enhanceEl || on === this.enhanceOn) return;
    this.enhanceOn = on;
    this.enhanceEl.style.display = on ? '' : 'none';
    this.canvas.style.visibility = on ? 'hidden' : '';
    if (on) this.syncEnhanceGeometry();
  }

  /** Keep the overlay glued to the canvas box; returns the box's CSS
   * size (for the enhancer's render-target sizing), or null when the
   * canvas has no layout box yet. Only writes styles when the box
   * actually moved, so calling it per frame is cheap. */
  syncEnhanceGeometry(): { width: number; height: number } | null {
    const el = this.enhanceEl;
    if (!el) return null;
    const { offsetLeft: left, offsetTop: top, clientWidth: width, clientHeight: height } =
      this.canvas;
    if (width === 0 || height === 0) return null;
    const box = this.enhanceBox;
    if (box.left !== left || box.top !== top || box.width !== width || box.height !== height) {
      this.enhanceBox = { left, top, width, height };
      el.style.left = `${left}px`;
      el.style.top = `${top}px`;
      el.style.width = `${width}px`;
      el.style.height = `${height}px`;
    }
    return { width, height };
  }

  /** Two quick taps (or a native double-click) reset the view. The tap
   * path is the reliable one on touch, where compatibility dblclick
   * events are not guaranteed. */
  private noteTap(x: number, y: number): void {
    const now = performance.now();
    const last = this.lastTap;
    this.lastTap = { t: now, x, y };
    if (now - last.t < 350 && Math.hypot(x - last.x, y - last.y) < 24) {
      this.lastTap = { t: 0, x: 0, y: 0 };
      this.resetPan();
    }
  }

  /** Drop the local view pan instantly and refit: used when the
   * viewport's orientation flips and the old offset is meaningless.
   * Unlike resetPan there is no glide — the new geometry applies now. */
  resetView(): void {
    if (this.panning) this.endPan();
    this.panOffset = { x: 0, y: 0 };
    this.canvas.style.transition = '';
    if (this.enhanceEl) this.enhanceEl.style.transition = '';
    this.applyPan();
    this.syncEnhanceGeometry();
  }

  /** Double-click: glide the view back to the fitted position. */
  private resetPan(): void {
    if (this.panOffset.x === 0 && this.panOffset.y === 0) return;
    this.panOffset = { x: 0, y: 0 };
    this.canvas.style.transition = 'transform 180ms ease-out';
    if (this.enhanceEl) this.enhanceEl.style.transition = 'transform 180ms ease-out';
    this.applyPan();
    window.setTimeout(() => {
      this.canvas.style.transition = '';
      if (this.enhanceEl) this.enhanceEl.style.transition = '';
    }, 200);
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
      if (emitTap) this.noteTap(event.clientX, event.clientY);
      const pos = emitTap && this.canInput ? this.coords(event, true) : null;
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
