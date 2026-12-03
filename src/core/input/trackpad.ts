// Trackpad-mode pointer translation: relative finger motion drives a
// virtual cursor; a short tap clicks at the cursor, a drag holds button 1.
// Pure translation over an InputMapper — no DOM, independently testable.
import type { InputMapper } from './input-mapper.js';

const DRAG_THRESHOLD = 0.008;
const ACCELERATION = 1.4;

export class TrackpadController {
  private virtual = { x: 0.5, y: 0.5 };
  private drag: { lastX: number; lastY: number; dragging: boolean } | null = null;

  constructor(private readonly mapper: InputMapper) {}

  move(x: number, y: number): void {
    if (!this.drag) {
      this.virtual = { x, y };
      this.mapper.pointerMove(x, y);
      return;
    }
    const dx = x - this.drag.lastX;
    const dy = y - this.drag.lastY;
    if (!this.drag.dragging && Math.hypot(dx, dy) > DRAG_THRESHOLD) {
      this.drag.dragging = true;
      this.mapper.buttonDown(1, this.virtual.x, this.virtual.y);
    }
    this.virtual = {
      x: Math.min(1, Math.max(0, this.virtual.x + dx * ACCELERATION)),
      y: Math.min(1, Math.max(0, this.virtual.y + dy * ACCELERATION)),
    };
    this.drag.lastX = x;
    this.drag.lastY = y;
    this.mapper.pointerMove(this.virtual.x, this.virtual.y);
  }

  down(x: number, y: number): void {
    this.drag = { lastX: x, lastY: y, dragging: false };
  }

  up(button: 1 | 2 | 3): void {
    if (this.drag?.dragging) {
      this.mapper.buttonUp(1, this.virtual.x, this.virtual.y);
    } else {
      this.mapper.buttonDown(button, this.virtual.x, this.virtual.y);
      this.mapper.buttonUp(button, this.virtual.x, this.virtual.y);
    }
    this.drag = null;
  }

  get cursor(): { x: number; y: number } {
    return this.virtual;
  }
}
