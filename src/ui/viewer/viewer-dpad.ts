// Touch direction pad: four separate round buttons in a cross layout
// (Switch-style — buttons, not a stick, so nobody expects analog gliding)
// plus a labelled center button. A tap on a direction nudges the remote
// cursor one small step; holding glides it via the core glide engine
// (slow start, ramped). Several fingers can hold several directions at
// once — the core direction pad combines them. The center button is a
// plain left-button press (down on touch-down, up on release), so it can
// also drag. Emits normalized deltas and button phases only — the app
// owns the shared cursor position and the single input pipeline.
import { define } from '../shared/dom.js';
import {
  DirectionPad,
  PAD_TAP_STEP,
  PAD_VECTORS,
  type PadDirection,
} from '../../core/input/direction-pad.js';
import { GlideEngine } from '../../core/input/glide-engine.js';

const ARROW = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 15l6-6 6 6"/></svg>';

const DIRECTION_LABEL: Record<PadDirection, string> = {
  up: '上',
  down: '下',
  left: '左',
  right: '右',
};

export class ViewerDpad extends HTMLElement {
  onMove: ((dx: number, dy: number) => void) | null = null;
  onButton: ((button: 1 | 3, phase: 'down' | 'up') => void) | null = null;
  enabled = false;

  private pad = new DirectionPad();
  private engine = new GlideEngine();
  private pointers = new Map<number, PadDirection>();
  private centerPointer = -1;
  private frame = 0;

  connectedCallback(): void {
    const directions = (Object.keys(PAD_VECTORS) as PadDirection[])
      .map(
        (dir) =>
          `<button type="button" class="pad-btn pad-btn--${dir}" data-dir="${dir}" ` +
          `aria-label="向${DIRECTION_LABEL[dir]}移动">${ARROW}</button>`,
      )
      .join('');
    this.innerHTML = `
      <div class="dpad">
        ${directions}
        <button type="button" class="pad-btn pad-btn--center" data-center aria-label="左键单击">单击</button>
      </div>`;
    this.setAttribute(
      'aria-label',
      '方向键：点按小步移动，按住连续移动，中间键单击',
    );
    this.bind();
  }

  disconnectedCallback(): void {
    this.stopMotion();
    this.pad.releaseAll();
    this.pointers.clear();
    if (this.centerPointer >= 0) {
      this.centerPointer = -1;
      this.onButton?.(1, 'up');
    }
  }

  private bind(): void {
    for (const button of this.querySelectorAll<HTMLButtonElement>('[data-dir]')) {
      const dir = button.dataset.dir as PadDirection;
      button.addEventListener('pointerdown', (event) => {
        if (!this.enabled || this.pointers.has(event.pointerId)) return;
        event.preventDefault();
        button.setPointerCapture(event.pointerId);
        this.pointers.set(event.pointerId, dir);
        button.classList.add('is-held');
        const wasActive = this.pad.active;
        if (this.pad.press(dir)) {
          if (!wasActive) {
            const v = PAD_VECTORS[dir];
            this.onMove?.(v.x * PAD_TAP_STEP, v.y * PAD_TAP_STEP);
          }
          this.retarget();
        }
      });
      const release = (event: PointerEvent) => {
        if (this.pointers.get(event.pointerId) !== dir) return;
        this.pointers.delete(event.pointerId);
        button.classList.remove('is-held');
        if (this.pad.release(dir)) this.retarget();
        if (!this.pad.active) this.stopMotion();
      };
      button.addEventListener('pointerup', release);
      button.addEventListener('pointercancel', release);
    }
    const center = this.querySelector<HTMLButtonElement>('[data-center]')!;
    center.addEventListener('pointerdown', (event) => {
      if (!this.enabled || this.centerPointer >= 0) return;
      event.preventDefault();
      center.setPointerCapture(event.pointerId);
      this.centerPointer = event.pointerId;
      center.classList.add('is-held');
      this.onButton?.(1, 'down');
    });
    const releaseCenter = (event: PointerEvent) => {
      if (event.pointerId !== this.centerPointer) return;
      this.centerPointer = -1;
      center.classList.remove('is-held');
      this.onButton?.(1, 'up');
    };
    center.addEventListener('pointerup', releaseCenter);
    center.addEventListener('pointercancel', releaseCenter);
    this.addEventListener('contextmenu', (event) => event.preventDefault());
  }

  /** Point the glide engine at the pad's current combined vector. */
  private retarget(): void {
    const { x, y } = this.pad.vector();
    this.engine.press(x, y, performance.now());
    if (this.pad.active && !this.frame) this.startMotion();
  }

  private startMotion(): void {
    const step = () => {
      const { dx, dy } = this.engine.tick(performance.now());
      if (dx !== 0 || dy !== 0) this.onMove?.(dx, dy);
      this.frame = this.engine.held ? requestAnimationFrame(step) : 0;
    };
    this.frame = requestAnimationFrame(step);
  }

  private stopMotion(): void {
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.engine.release();
  }
}

define('ra-viewer-dpad', ViewerDpad);
