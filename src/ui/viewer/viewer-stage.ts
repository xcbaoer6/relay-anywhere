// Viewer stage: the canvas surface plus all raw pointer/keyboard capture.
// Converts DOM events into normalized gestures for the app; knows nothing
// about transports. Discrete gestures are flagged so the app can flush them
// immediately (input latency budget), moves are coalesced by the mapper.
import { define } from '../shared/dom.js';
import type { CursorMessage } from '../../core/protocol/nsl1.js';

export interface Gesture {
  kind: 'move' | 'down' | 'up' | 'wheel' | 'keydown' | 'keyup';
  x?: number;
  y?: number;
  button?: 1 | 2 | 3;
  axis?: 'vertical' | 'horizontal';
  deltaSteps?: number; // wheel, in 120-unit steps
  code?: string; // KeyboardEvent.code for key gestures
  discrete: boolean;
}

const BUTTONS: Record<number, 1 | 2 | 3 | undefined> = { 0: 1, 1: 2, 2: 3 };

class ViewerStage extends HTMLElement {
  onGesture: ((gesture: Gesture) => void) | null = null;
  readonly canvas = document.createElement('canvas');
  private wheelRemainder = 0;

  connectedCallback(): void {
    this.canvas.className = 'screen';
    this.canvas.tabIndex = 0;
    this.canvas.setAttribute('aria-label', '远程桌面画面。在此区域点击后可直接键鼠操作。');
    this.appendChild(this.canvas);
    this.bind();
  }

  /** Normalized 0..1 coordinates inside the frame, or null when outside. */
  private coords(event: { clientX: number; clientY: number }): { x: number; y: number } | null {
    const rect = this.canvas.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return null;
    const x = (event.clientX - rect.left) / rect.width;
    const y = (event.clientY - rect.top) / rect.height;
    if (x < 0 || x > 1 || y < 0 || y > 1) return null;
    return { x, y };
  }

  private bind(): void {
    const c = this.canvas;
    c.addEventListener('pointerdown', (event) => {
      c.focus();
      c.setPointerCapture(event.pointerId);
      const pos = this.coords(event);
      const button = BUTTONS[event.button];
      if (!pos || !button) return;
      event.preventDefault();
      this.onGesture?.({ kind: 'down', button, ...pos, discrete: true });
    });
    c.addEventListener('pointermove', (event) => {
      const pos = this.coords(event);
      if (!pos) return;
      this.onGesture?.({ kind: 'move', ...pos, discrete: false });
    });
    c.addEventListener('pointerup', (event) => {
      const pos = this.coords(event);
      const button = BUTTONS[event.button];
      if (!pos || !button) return;
      this.onGesture?.({ kind: 'up', button, ...pos, discrete: true });
    });
    c.addEventListener('contextmenu', (event) => event.preventDefault());
    c.addEventListener('wheel', (event) => {
      const pos = this.coords(event);
      if (!pos) return;
      event.preventDefault();
      const axis = event.shiftKey || Math.abs(event.deltaX) > Math.abs(event.deltaY)
        ? 'horizontal' : 'vertical';
      const raw = axis === 'horizontal' ? event.deltaX : event.deltaY;
      const scaled = event.deltaMode === 1 ? raw * 33 : raw;
      this.wheelRemainder += scaled;
      const steps = Math.trunc(this.wheelRemainder / 100);
      if (steps !== 0) {
        this.wheelRemainder -= steps * 100;
        this.onGesture?.({ kind: 'wheel', axis, deltaSteps: -steps, ...pos, discrete: true });
      }
    }, { passive: false });
    c.addEventListener('keydown', (event) => {
      // Keep keys like Tab/arrows/Space inside the remote session.
      if (event.code !== 'F5' && event.code !== 'F12') event.preventDefault();
      this.onGesture?.({ kind: 'keydown', code: event.code, discrete: true });
    });
    c.addEventListener('keyup', (event) => {
      if (event.code !== 'F5' && event.code !== 'F12') event.preventDefault();
      this.onGesture?.({ kind: 'keyup', code: event.code, discrete: true });
    });
  }

  focusStage(): void {
    this.canvas.focus();
  }

  /** Render the engine's cursor shape as the canvas CSS cursor. */
  setCursor(cursor: CursorMessage): void {
    const temp = document.createElement('canvas');
    temp.width = cursor.width;
    temp.height = cursor.height;
    const ctx = temp.getContext('2d');
    if (!ctx || cursor.width === 0) return;
    ctx.putImageData(new ImageData(new Uint8ClampedArray(cursor.pixels), cursor.width, cursor.height), 0, 0);
    this.canvas.style.cursor =
      `url(${temp.toDataURL()}) ${cursor.hotX} ${cursor.hotY}, auto`;
  }

  clearCursor(): void {
    this.canvas.style.cursor = '';
  }
}

define('ra-viewer-stage', ViewerStage);
