// Viewer stage: the canvas surface plus all raw pointer/keyboard capture.
// Converts DOM events into normalized gestures for the app; knows nothing
// about transports. Discrete gestures are flagged so the app can flush them
// immediately (input latency budget), moves are coalesced by the mapper.
// (File-size note: capture stays in one file on purpose — the touch state
// machine, pinch-zoom/pan, scroll mode and gesture emission share one
// coordinate space and one event ordering; cursor rendering lives in
// stage-cursor.ts and pure zoom math lives in stage-viewport.ts.)
import {
  clampPan,
  clampUnzoomedPan,
  clientToStageCoords,
  isPointInsideRect,
  MAX_ZOOM,
  MIN_ZOOM,
  screenDeltaToLocal,
  zoomPanAroundPoint,
  type ViewportSizes,
} from '../../core/input/stage-viewport.js';
import { ScrollAccumulator } from '../../core/input/scroll-accumulator.js';
import type { PointerOrigin } from '../../core/input/pointer-position.js';
import type { CursorMessage } from '../../core/protocol/nsl1.js';
import { define } from '../shared/dom.js';
import { tr } from '../shared/i18n.js';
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
 * finger landing inside it turns the gesture into pinch-zoom or scroll. */
const PRESS_CLASSIFY_MS = 300;
const PRESS_SLOP_PX = 10;
const PINCH_SLOP_PX = 10;
const PINCH_RATIO_SLOP = 0.12;
const SCROLL_SLOP_PX = 16;
const ZOOM_STEP = 0.5;

export class ViewerStage extends HTMLElement {
  onGesture: ((gesture: Gesture) => void) | null = null;
  onCancel: (() => void) | null = null;
  readonly canvas = document.createElement('canvas');
  private readonly cursor = new StageCursor(this.canvas);
  private inputEnabled = false;
  private rotate90 = false;

  get canInput(): boolean {
    return this.inputEnabled;
  }

  set canInput(on: boolean) {
    this.inputEnabled = on;
    this.cursor.setEnabled(on);
  }

  get rotated90(): boolean {
    return this.rotate90;
  }

  set rotated90(on: boolean) {
    if (this.rotate90 === on) return;
    this.rotate90 = on;
    if (this.panning) this.endPan();
  }

  /** Current local viewport zoom factor (1..4). */
  get zoomLevel(): number {
    return this.zoom;
  }

  /** Current local viewport pan offset in CSS pixels. */
  get panPosition(): { x: number; y: number } {
    return { ...this.panOffset };
  }

  /** Give the picture keyboard focus; a no-op unless input is enabled. */
  focusStage(): void {
    if (this.canInput) this.canvas.focus({ preventScroll: true });
  }

  private wheelAcc = new ScrollAccumulator();
  private touchScrollAcc = new ScrollAccumulator();
  private touches = new Map<number, { x: number; y: number }>();
  private twoFingerMode: 'none' | 'classify' | 'scroll' | 'pinch' = 'none';
  private pinchStart = { dist: 0, midX: 0, midY: 0 };
  private pinchPrev = { dist: 0, midX: 0, midY: 0 };
  private scrollMid = { x: 0, y: 0 };
  private pendingTouch: {
    id: number;
    startX: number;
    startY: number;
    x: number;
    y: number;
    startedInCanvas: boolean;
    timer: number;
  } | null = null;
  private downTouchId = -1;
  /** Local view zoom and pan: purely a CSS transform on the canvas
   * plus the matching cursor-overlay transform — the remote only ever
   * sees normalized pointer coordinates, never the local zoom or pan. */
  panEnabled = false;
  private zoom = MIN_ZOOM;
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
    startedInCanvas: boolean;
    timer: number;
  } | null = null;
  private mouseDownSent = false;
  private pressedCtrlKeys = new Set<string>();
  private readonly panHint = document.createElement('div');
  private readonly zoomHud = document.createElement('div');
  private readonly zoomOutBtn = document.createElement('button');
  private readonly zoomLabel = document.createElement('span');
  private readonly zoomInBtn = document.createElement('button');
  private readonly zoomResetBtn = document.createElement('button');
  private resizeObserver: ResizeObserver | null = null;
  /** Enhancement overlay: stacked exactly over the canvas (the cursor
   * overlay keeps reading the canvas box, so coordinates never move).
   * While active the source canvas is hidden, not removed. */
  private enhanceEl: HTMLElement | null = null;
  private enhanceOn = false;
  private enhanceBox = { left: -1, top: -1, width: 0, height: 0 };

  connectedCallback(): void {
    this.canvas.tabIndex = 0;
    this.appendChild(this.canvas);
    this.panHint.className = 'pan-hint';
    this.panHint.setAttribute('aria-hidden', 'true');
    this.appendChild(this.panHint);
    this.buildZoomHud();
    this.appendChild(this.zoomHud);
    this.refreshLabels();
    this.syncZoomHud();
    this.cursor.attach(this);
    if (typeof ResizeObserver === 'function') {
      this.resizeObserver = new ResizeObserver(() => this.handleResize());
      this.resizeObserver.observe(this);
    }
    this.bind();
  }

  disconnectedCallback(): void {
    this.dropPendingTouch();
    this.dropPendingMouse();
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.cursor.detach();
  }

  /** Refresh translated HUD labels after a locale switch. */
  refreshLabels(): void {
    this.canvas.setAttribute('aria-label', tr('远程桌面画面。在此区域点击后可直接键鼠操作。'));
    this.panHint.textContent = tr('拖屏中 · 松手放开 · 双击复位');
    this.zoomOutBtn.setAttribute('aria-label', tr('缩小'));
    this.zoomInBtn.setAttribute('aria-label', tr('放大'));
    this.zoomResetBtn.textContent = tr('复位');
  }

  /** Normalized 0..1 coordinates inside the transformed canvas, or null when outside. */
  private coords(
    event: { clientX: number; clientY: number },
    clampToEdge = false,
  ): { x: number; y: number } | null {
    return clientToStageCoords(
      event.clientX,
      event.clientY,
      this.canvas.getBoundingClientRect(),
      clampToEdge,
      this.rotate90,
    );
  }

  private buildZoomHud(): void {
    this.zoomHud.className = 'zoom-hud';
    this.zoomHud.hidden = true;
    const swallow = (event: Event) => event.stopPropagation();
    for (const type of ['pointerdown', 'pointerup', 'pointercancel', 'dblclick']) {
      this.zoomHud.addEventListener(type, swallow);
    }
    this.zoomOutBtn.type = 'button';
    this.zoomOutBtn.className = 'zoom-hud__btn';
    this.zoomOutBtn.dataset.zoomOut = '';
    this.zoomOutBtn.textContent = '−';
    this.zoomOutBtn.addEventListener('click', () => this.stepZoom(-ZOOM_STEP));

    this.zoomLabel.className = 'zoom-hud__label num';
    this.zoomLabel.dataset.zoomLabel = '';

    this.zoomInBtn.type = 'button';
    this.zoomInBtn.className = 'zoom-hud__btn';
    this.zoomInBtn.dataset.zoomIn = '';
    this.zoomInBtn.textContent = '+';
    this.zoomInBtn.addEventListener('click', () => this.stepZoom(ZOOM_STEP));

    this.zoomResetBtn.type = 'button';
    this.zoomResetBtn.className = 'zoom-hud__reset';
    this.zoomResetBtn.dataset.zoomReset = '';
    this.zoomResetBtn.addEventListener('click', () => this.resetPan());

    this.zoomHud.append(this.zoomOutBtn, this.zoomLabel, this.zoomInBtn, this.zoomResetBtn);
  }

  private bind(): void {
    const c = this.canvas;
    this.addEventListener('pointerdown', (event) => {
      if ((event.target as Element | null)?.closest?.('.zoom-hud')) return;
      if (!this.canInput && !this.panEnabled) return;
      if (this.canInput) c.focus({ preventScroll: true });
      this.capturePointer(event.pointerId);
      if (event.pointerType === 'touch') {
        this.touches.set(event.pointerId, { x: event.clientX, y: event.clientY });
        event.preventDefault();
        if (this.touches.size === 2) {
          if (this.panning) this.endPan();
          this.dropPendingTouch();
          this.releaseDownTouch();
          this.beginTwoFinger();
          return;
        }
        if (this.touches.size > 2 || this.twoFingerMode !== 'none') return;
        const startedInCanvas = isPointInsideRect(
          event.clientX,
          event.clientY,
          c.getBoundingClientRect(),
        );
        // Single touch: classify the press first (see PRESS_CLASSIFY_MS).
        const id = event.pointerId;
        const timer = window.setTimeout(() => {
          if (this.pendingTouch?.id !== id) return;
          const pending = this.pendingTouch;
          this.pendingTouch = null;
          this.expirePress('touch', id, pending.x, pending.y, pending.startedInCanvas);
        }, PRESS_CLASSIFY_MS);
        this.pendingTouch = {
          id,
          startX: event.clientX,
          startY: event.clientY,
          x: event.clientX,
          y: event.clientY,
          startedInCanvas,
          timer,
        };
        return;
      }
      const button = BUTTONS[event.button];
      if (!button) return;
      const startedInCanvas = isPointInsideRect(
        event.clientX,
        event.clientY,
        c.getBoundingClientRect(),
      );
      if (button === 1) {
        if (!startedInCanvas && !this.panEnabled) return;
        // Left button goes through the same classification as touch.
        const id = event.pointerId;
        const timer = window.setTimeout(() => {
          if (this.pendingMouse?.id !== id) return;
          const pending = this.pendingMouse;
          this.pendingMouse = null;
          this.expirePress('mouse', id, pending.x, pending.y, pending.startedInCanvas);
        }, PRESS_CLASSIFY_MS);
        this.pendingMouse = {
          id,
          startX: event.clientX,
          startY: event.clientY,
          x: event.clientX,
          y: event.clientY,
          startedInCanvas,
          timer,
        };
        event.preventDefault();
        return;
      }
      if (!this.canInput || !startedInCanvas) return;
      const pos = this.coords(event);
      if (!pos) return;
      event.preventDefault();
      this.onGesture?.({ kind: 'down', button, ...pos, origin: 'real', discrete: true });
    });
    // Native pointermove can be held until the next refresh by the browser.
    const motion = 'onpointerrawupdate' in window ? 'pointerrawupdate' : 'pointermove';
    this.addEventListener(motion, (event) => {
      if (!(event instanceof PointerEvent)) return;
      if (this.panning && event.pointerId === this.panId) {
        this.updatePan(event.clientX, event.clientY);
        return;
      }
      if (!this.canInput && !this.panEnabled) return;
      if (event.pointerType === 'touch' && this.touchMove(event)) return;
      if (event.pointerType !== 'touch' && this.mouseMove(event)) return;
      if (!this.canInput) return;
      if (event.pointerType === 'touch' && this.downTouchId !== event.pointerId) return;
      const pos = this.coords(event, this.hasCapturedPointer(event.pointerId));
      if (!pos) return;
      const origin = event.pointerType === 'touch' ? 'virtual' : 'real';
      this.onGesture?.({ kind: 'move', ...pos, origin, discrete: false });
    });
    // pointerrawupdate does not fire for touch pointers in every browser;
    // touch moves are also routed through pointermove. Duplicates are
    // harmless: pinch and scroll deltas read from previous coordinates
    // (a repeat is zero delta) and the mapper coalesces plain moves.
    this.addEventListener('pointermove', (event) => {
      if (event.pointerType !== 'touch') return;
      if (this.panning && event.pointerId === this.panId) {
        this.updatePan(event.clientX, event.clientY);
        return;
      }
      if (!this.canInput && !this.panEnabled) return;
      if (this.touchMove(event)) return;
      if (!this.canInput) return;
      if (this.downTouchId !== event.pointerId) return;
      const pos = this.coords(event, this.hasCapturedPointer(event.pointerId));
      if (!pos) return;
      this.onGesture?.({ kind: 'move', ...pos, origin: 'virtual', discrete: false });
    });
    this.addEventListener('pointerup', (event) => {
      if (this.panning && event.pointerId === this.panId) {
        this.endPan();
        this.touches.delete(event.pointerId);
        if (this.touches.size === 0) this.twoFingerMode = 'none';
        return;
      }
      if (event.pointerType === 'touch') {
        if (this.touchEnd(event, true)) return;
        if (!this.canInput) return;
        const pos = this.coords(event, this.hasCapturedPointer(event.pointerId));
        if (pos) this.onGesture?.({ kind: 'up', button: 1, ...pos, origin: 'virtual', discrete: true });
        return;
      }
      if (!this.canInput && !this.panEnabled) return;
      if (event.button === 0) {
        if (this.pendingMouse?.id === event.pointerId) {
          const { startedInCanvas } = this.pendingMouse;
          this.dropPendingMouse();
          const pos = startedInCanvas && this.canInput ? this.coords(event, true) : null;
          if (pos) {
            this.onGesture?.({ kind: 'down', button: 1, ...pos, origin: 'real', discrete: true });
            this.onGesture?.({ kind: 'up', button: 1, ...pos, origin: 'real', discrete: true });
          }
          if (this.zoom === MIN_ZOOM || !this.canInput) this.noteTap(event.clientX, event.clientY);
          return;
        }
        if (this.mouseDownSent) this.mouseDownSent = false;
      }
      if (!this.canInput) return;
      const pos = this.coords(event, this.hasCapturedPointer(event.pointerId));
      const button = BUTTONS[event.button];
      if (!pos || !button) return;
      this.onGesture?.({ kind: 'up', button, ...pos, origin: 'real', discrete: true });
    });
    this.addEventListener('pointercancel', (event) => {
      if (this.panning && event.pointerId === this.panId) {
        this.endPan();
        this.touches.delete(event.pointerId);
        if (this.touches.size === 0) this.twoFingerMode = 'none';
        return;
      }
      this.dropPendingMouse();
      if (event.pointerType === 'touch') {
        if (!this.touchEnd(event, false)) this.onCancel?.();
        return;
      }
      this.onCancel?.();
    });
    c.addEventListener('blur', () => {
      this.pressedCtrlKeys.clear();
      this.dropPendingTouch();
      this.dropPendingMouse();
      this.touches.clear();
      this.twoFingerMode = 'none';
      this.endScroll();
      if (this.panning) this.endPan();
      this.onCancel?.();
    });
    this.addEventListener('dblclick', (event) => {
      if ((event.target as Element | null)?.closest?.('.zoom-hud')) return;
      if (this.zoom === MIN_ZOOM || !this.canInput) this.resetPan();
    });
    this.addEventListener('contextmenu', (event) => {
      if (this.canInput) event.preventDefault();
    });
    this.addEventListener(
      'wheel',
      (event) => {
        // Trackpad pinch-zoom arrives as Ctrl+wheel without a physical Ctrl keydown.
        if (event.ctrlKey && this.pressedCtrlKeys.size === 0 && (this.canInput || this.panEnabled)) {
          event.preventDefault();
          const factor = Math.exp(-event.deltaY * 0.005);
          this.applyZoomAround(this.zoom * factor, event.clientX, event.clientY, 0, 0);
          return;
        }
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
      if (event.code === 'ControlLeft' || event.code === 'ControlRight') {
        this.pressedCtrlKeys.add(event.code);
      }
      if (!this.canInput || event.code === 'F5' || event.code === 'F12') return;
      // Keep keys like Tab/arrows/Space inside the remote session.
      event.preventDefault();
      this.onGesture?.({ kind: 'keydown', code: event.code, origin: 'real', discrete: true });
    });
    c.addEventListener('keyup', (event) => {
      if (event.code === 'ControlLeft' || event.code === 'ControlRight') {
        this.pressedCtrlKeys.delete(event.code);
      }
      if (!this.canInput || event.code === 'F5' || event.code === 'F12') return;
      event.preventDefault();
      this.onGesture?.({ kind: 'keyup', code: event.code, origin: 'real', discrete: true });
    });
  }

  private capturePointer(pointerId: number): void {
    try {
      this.setPointerCapture?.(pointerId);
    } catch {
      /* synthetic test events may not have an active pointer */
    }
  }

  private hasCapturedPointer(pointerId: number): boolean {
    try {
      return this.hasPointerCapture?.(pointerId) ?? false;
    } catch {
      return false;
    }
  }

  /** Route a touch move; returns true when the move was consumed. */
  private touchMove(event: PointerEvent): boolean {
    if (!this.touches.has(event.pointerId)) return false;
    this.touches.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (this.twoFingerMode === 'classify') {
      if (this.touches.size < 2) return true;
      const { dist, midX, midY } = this.twoFingerMetrics();
      const distDelta = Math.abs(dist - this.pinchStart.dist);
      const midDelta = Math.hypot(midX - this.pinchStart.midX, midY - this.pinchStart.midY);
      const ratio = this.pinchStart.dist > 1 ? dist / this.pinchStart.dist : 1;
      if (
        distDelta >= PINCH_SLOP_PX ||
        (this.pinchStart.dist > 20 && Math.abs(ratio - 1) >= PINCH_RATIO_SLOP)
      ) {
        this.twoFingerMode = 'pinch';
        this.stepPinch(dist, midX, midY);
        return true;
      }
      if (midDelta >= SCROLL_SLOP_PX && distDelta < midDelta * 0.5) {
        this.twoFingerMode = 'scroll';
        this.scrollMid = { x: this.pinchStart.midX, y: this.pinchStart.midY };
        this.touchScrollAcc.reset();
        this.feedScroll();
      }
      return true;
    }
    if (this.twoFingerMode === 'pinch') {
      if (this.touches.size < 2) return true;
      const { dist, midX, midY } = this.twoFingerMetrics();
      this.stepPinch(dist, midX, midY);
      return true;
    }
    if (this.twoFingerMode === 'scroll') {
      if (this.touches.size < 2) return true;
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
        if (this.canInput && pending.startedInCanvas) {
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
    if (this.canInput && pending.startedInCanvas) {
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
  private expirePress(
    source: 'touch' | 'mouse',
    id: number,
    x: number,
    y: number,
    startedInCanvas: boolean,
  ): void {
    if (this.panEnabled) {
      this.enterPan(id, x, y);
      return;
    }
    if (!this.canInput || !startedInCanvas) return;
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
    const delta = screenDeltaToLocal(x - this.panStart.x, y - this.panStart.y, this.rotate90);
    const rawX = this.panBase.x + delta.x;
    const rawY = this.panBase.y + delta.y;
    const sizes = this.viewportSizes();
    if (this.zoom > MIN_ZOOM && sizes) {
      this.panOffset = clampPan(
        rawX,
        rawY,
        this.zoom,
        sizes.baseWidth,
        sizes.baseHeight,
        sizes.viewWidth,
        sizes.viewHeight,
      );
    } else {
      this.panOffset = clampUnzoomedPan(
        rawX,
        rawY,
        this.canvas.clientWidth,
        this.canvas.clientHeight,
      );
    }
    this.applyTransform();
  }

  private endPan(): void {
    this.panning = false;
    this.panId = -1;
    this.canvas.style.cursor = '';
    this.classList.remove('is-panning');
  }

  private applyTransform(): void {
    const transformed =
      this.zoom !== MIN_ZOOM || this.panOffset.x !== 0 || this.panOffset.y !== 0;
    const transform = transformed
      ? `translate3d(${this.panOffset.x}px, ${this.panOffset.y}px, 0) scale(${this.zoom})`
      : '';
    this.canvas.style.transform = transform;
    if (this.enhanceEl) this.enhanceEl.style.transform = transform;
    this.cursor.setTransform(this.panOffset.x, this.panOffset.y, this.zoom);
  }

  private syncZoomHud(): void {
    const zoomed = this.zoom > MIN_ZOOM;
    this.zoomHud.hidden = !zoomed;
    this.zoomLabel.textContent = `${Math.round(this.zoom * 100)}%`;
    this.zoomOutBtn.disabled = this.zoom <= MIN_ZOOM;
    this.zoomInBtn.disabled = this.zoom >= MAX_ZOOM;
  }

  private viewportSizes(): ViewportSizes | null {
    const baseWidth = this.canvas.clientWidth;
    const baseHeight = this.canvas.clientHeight;
    const viewWidth = this.clientWidth;
    const viewHeight = this.clientHeight;
    if (baseWidth <= 0 || baseHeight <= 0 || viewWidth <= 0 || viewHeight <= 0) return null;
    return { baseWidth, baseHeight, viewWidth, viewHeight };
  }

  private applyZoomAround(
    targetZoom: number,
    pointX: number,
    pointY: number,
    dx: number,
    dy: number,
  ): void {
    const box = this.canvas.getBoundingClientRect();
    const sizes = this.viewportSizes();
    if (box.width <= 0 || box.height <= 0 || !sizes) return;
    this.canvas.style.transition = '';
    if (this.enhanceEl) this.enhanceEl.style.transition = '';
    const next = zoomPanAroundPoint(
      { zoom: this.zoom, panX: this.panOffset.x, panY: this.panOffset.y },
      targetZoom,
      pointX,
      pointY,
      dx,
      dy,
      box,
      sizes,
      this.rotate90,
    );
    this.zoom = next.zoom;
    this.panOffset = { x: next.panX, y: next.panY };
    this.applyTransform();
    this.syncZoomHud();
  }

  private stepZoom(delta: number): void {
    const view = this.getBoundingClientRect();
    if (view.width <= 0 || view.height <= 0) return;
    const target = Math.max(
      MIN_ZOOM,
      Math.min(MAX_ZOOM, Math.round((this.zoom + delta) * 100) / 100),
    );
    this.applyZoomAround(
      target,
      view.left + view.width / 2,
      view.top + view.height / 2,
      0,
      0,
    );
  }

  private stepPinch(dist: number, midX: number, midY: number): void {
    const scaleFactor = this.pinchPrev.dist > 4 && dist > 4 ? dist / this.pinchPrev.dist : 1;
    const prevMidX = this.pinchPrev.midX;
    const prevMidY = this.pinchPrev.midY;
    const dx = midX - prevMidX;
    const dy = midY - prevMidY;
    this.pinchPrev = { dist, midX, midY };
    this.applyZoomAround(this.zoom * scaleFactor, prevMidX, prevMidY, dx, dy);
  }

  private handleResize(): void {
    this.syncEnhanceGeometry();
    if (this.zoom <= MIN_ZOOM) return;
    const sizes = this.viewportSizes();
    if (!sizes) return;
    this.panOffset = clampPan(
      this.panOffset.x,
      this.panOffset.y,
      this.zoom,
      sizes.baseWidth,
      sizes.baseHeight,
      sizes.viewWidth,
      sizes.viewHeight,
    );
    this.applyTransform();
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

  /** Drop the local view zoom and pan instantly and refit: used when the
   * viewport's orientation flips and the old offset is meaningless.
   * Unlike resetPan there is no glide — the new geometry applies now. */
  resetView(): void {
    if (this.panning) this.endPan();
    this.zoom = MIN_ZOOM;
    this.panOffset = { x: 0, y: 0 };
    this.canvas.style.transition = '';
    if (this.enhanceEl) this.enhanceEl.style.transition = '';
    this.applyTransform();
    this.syncZoomHud();
    this.syncEnhanceGeometry();
  }

  /** Double-click / reset button: glide the view back to 1x at center. */
  private resetPan(): void {
    if (this.zoom === MIN_ZOOM && this.panOffset.x === 0 && this.panOffset.y === 0) return;
    this.zoom = MIN_ZOOM;
    this.panOffset = { x: 0, y: 0 };
    this.canvas.style.transition = 'transform 180ms ease-out';
    if (this.enhanceEl) this.enhanceEl.style.transition = 'transform 180ms ease-out';
    this.applyTransform();
    this.syncZoomHud();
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
    if (this.twoFingerMode !== 'none') {
      if (this.touches.size === 0) {
        if (this.twoFingerMode === 'scroll') this.endScroll();
        this.twoFingerMode = 'none';
      }
      return true;
    }
    if (this.pendingTouch?.id === event.pointerId) {
      // Quick tap: the deferred down never fired — emit the pair now.
      const { startedInCanvas } = this.pendingTouch;
      this.dropPendingTouch();
      const pos = emitTap && this.canInput && startedInCanvas ? this.coords(event, true) : null;
      if (pos) {
        this.onGesture?.({ kind: 'down', button: 1, ...pos, origin: 'virtual', discrete: true });
        this.onGesture?.({ kind: 'up', button: 1, ...pos, origin: 'virtual', discrete: true });
      }
      if (emitTap && (this.zoom === MIN_ZOOM || !this.canInput)) {
        this.noteTap(event.clientX, event.clientY);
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

  private releaseDownTouch(): void {
    if (this.downTouchId < 0) return;
    const first = this.touches.get(this.downTouchId) ?? [...this.touches.values()][0];
    const pos = first ? this.coords({ clientX: first.x, clientY: first.y }, true) : null;
    if (pos) this.onGesture?.({ kind: 'up', button: 1, ...pos, origin: 'virtual', discrete: true });
    this.downTouchId = -1;
  }

  /** Second touch landed: enter pinch immediately when zoomed or view-only,
   * otherwise classify between pinch-zoom and two-finger remote scroll. */
  private beginTwoFinger(): void {
    const metrics = this.twoFingerMetrics();
    this.pinchStart = metrics;
    this.pinchPrev = metrics;
    this.scrollMid = { x: metrics.midX, y: metrics.midY };
    this.touchScrollAcc.reset();
    this.twoFingerMode = this.zoom > MIN_ZOOM || !this.canInput ? 'pinch' : 'classify';
  }

  private endScroll(): void {
    this.touchScrollAcc.reset();
  }

  private twoFingerMetrics(): { dist: number; midX: number; midY: number } {
    const [p1, p2] = [...this.touches.values()];
    if (!p1 || !p2) {
      const mid = this.midpoint();
      return { dist: 0, midX: mid.x, midY: mid.y };
    }
    return {
      dist: Math.hypot(p2.x - p1.x, p2.y - p1.y),
      midX: (p1.x + p2.x) / 2,
      midY: (p1.y + p2.y) / 2,
    };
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
    const localDelta = screenDeltaToLocal(
      mid.x - this.scrollMid.x,
      mid.y - this.scrollMid.y,
      this.rotate90,
    );
    const steps = this.touchScrollAcc.add(-localDelta.y);
    this.scrollMid = mid;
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
