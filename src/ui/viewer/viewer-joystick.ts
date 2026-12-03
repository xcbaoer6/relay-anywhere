// On-screen five-way joystick for touch viewers: always present alongside
// direct touch (never a mode switch). Holding a direction glides the remote
// cursor via the core joystick engine; the center pad classifies taps into
// click / double-click / right-click via the core center-button classifier.
// Emits normalized deltas and semantic actions only — the app owns the
// shared cursor position and the single input pipeline.
import { define } from '../shared/dom.js';
import {
  JoystickEngine,
  JOYSTICK_TUNING,
} from '../../core/input/joystick-engine.js';
import {
  CenterButtonClassifier,
  type CenterAction,
} from '../../core/input/center-button.js';

type Zone = 'center' | 'up' | 'down' | 'left' | 'right';

const DIRECTIONS: Record<Exclude<Zone, 'center'>, { x: number; y: number }> = {
  up: { x: 0, y: -1 },
  down: { x: 0, y: 1 },
  left: { x: -1, y: 0 },
  right: { x: 1, y: 0 },
};

const ARROW = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 15l6-6 6 6"/></svg>';

export class ViewerJoystick extends HTMLElement {
  onMove: ((dx: number, dy: number) => void) | null = null;
  onAction: ((action: CenterAction) => void) | null = null;
  enabled = false;

  private engine = new JoystickEngine();
  private classifier = new CenterButtonClassifier();
  private pointerId = -1;
  private zone: Zone | null = null;
  private frame = 0;
  private longTimer = 0;

  connectedCallback(): void {
    this.innerHTML = `
      <div class="joy-base">
        <span class="joy-arrow joy-arrow--up">${ARROW}</span>
        <span class="joy-arrow joy-arrow--right">${ARROW}</span>
        <span class="joy-arrow joy-arrow--down">${ARROW}</span>
        <span class="joy-arrow joy-arrow--left">${ARROW}</span>
        <span class="joy-ring"></span>
        <div class="joy-cap"></div>
      </div>`;
    this.setAttribute('aria-label', '方向摇杆：按住方向移动光标，中间键单击，快速点两下双击，长按右键');
    this.bind();
  }

  disconnectedCallback(): void {
    this.stopMotion();
    clearTimeout(this.longTimer);
  }

  private bind(): void {
    this.addEventListener('pointerdown', (event) => {
      if (!this.enabled || this.pointerId >= 0) return;
      this.pointerId = event.pointerId;
      this.setPointerCapture(event.pointerId);
      event.preventDefault();
      const zone = this.zoneAt(event);
      if (!zone) {
        this.pointerId = -1;
        return;
      }
      this.zone = zone;
      this.classList.add('is-engaged');
      if (zone === 'center') {
        this.classList.add('is-center-down');
        this.classifier.press(performance.now());
        this.longTimer = window.setTimeout(() => {
          for (const action of this.classifier.poll(performance.now())) this.emit(action);
        }, JOYSTICK_TUNING.longPressMs);
      } else {
        const dir = DIRECTIONS[zone];
        this.dataset.dir = zone;
        this.engine.press(dir.x, dir.y, performance.now());
        this.startMotion();
      }
    });
    const release = (event: PointerEvent) => {
      if (event.pointerId !== this.pointerId) return;
      this.pointerId = -1;
      this.classList.remove('is-engaged', 'is-center-down');
      delete this.dataset.dir;
      if (this.zone === 'center') {
        clearTimeout(this.longTimer);
        for (const action of this.classifier.release(performance.now())) this.emit(action);
      }
      this.zone = null;
      this.stopMotion();
    };
    this.addEventListener('pointerup', release);
    this.addEventListener('pointercancel', release);
    this.addEventListener('contextmenu', (event) => event.preventDefault());
  }

  private emit(action: CenterAction): void {
    if (action === 'right-click') this.classList.add('is-center-down');
    this.onAction?.(action);
  }

  private startMotion(): void {
    const step = () => {
      const { dx, dy } = this.engine.tick(performance.now());
      if (dx !== 0 || dy !== 0) this.onMove?.(dx, dy);
      if (this.engine.held) this.frame = requestAnimationFrame(step);
    };
    this.frame = requestAnimationFrame(step);
  }

  private stopMotion(): void {
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.engine.release();
  }

  /** Hit-test a pointer position against the pad geometry. */
  private zoneAt(event: { clientX: number; clientY: number }): Zone | null {
    const rect = this.getBoundingClientRect();
    if (rect.width === 0) return null;
    const dx = event.clientX - (rect.left + rect.width / 2);
    const dy = event.clientY - (rect.top + rect.height / 2);
    const dist = Math.hypot(dx, dy);
    const radius = rect.width / 2;
    if (dist > radius) return null;
    if (dist <= radius * 0.42) return 'center';
    const angle = Math.atan2(dy, dx);
    if (angle >= -Math.PI / 4 && angle < Math.PI / 4) return 'right';
    if (angle >= Math.PI / 4 && angle < (3 * Math.PI) / 4) return 'down';
    if (angle >= (3 * Math.PI) / 4 || angle < (-3 * Math.PI) / 4) return 'left';
    return 'up';
  }
}

define('ra-viewer-joystick', ViewerJoystick);
