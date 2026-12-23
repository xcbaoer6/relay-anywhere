// Top bar ball: the collapsed form of the viewer top bar. Once the
// user starts operating — a touch on the picture or on the deck —
// the app swaps the full bar for this small semi-transparent ball so
// nothing of the bar covers the picture while they work. A tap on
// the ball brings the full bar back (the app owns that state); the
// next operation collapses it again. The ball itself owns its
// position: it can be dragged anywhere in the viewer and stays where
// it was dropped for the rest of the page session (in memory only —
// nothing is persisted across visits). A press that moves past the
// slop is a drag and never counts as a tap; a press released inside
// the slop is a tap, and keyboard activation counts as a tap too.
import { clientToLocalPixels, screenDeltaToLocal } from '../../core/input/stage-viewport.js';
import { define, isViewerRotated } from '../shared/dom.js';

/** Press movement (CSS px) beyond which the press is a drag. */
const DRAG_SLOP_PX = 6;
/** The ball never parks closer than this to the viewer's edges. */
const EDGE_MARGIN_PX = 4;

export class TopbarBall extends HTMLElement {
  onTap: (() => void) | null = null;
  private drag: {
    id: number;
    startX: number;
    startY: number;
    baseLeft: number;
    baseTop: number;
    moved: boolean;
  } | null = null;
  /** Set when a drag just ended, so the click the browser still
   * fires for that press does not also count as a tap. */
  private suppressClick = false;

  connectedCallback(): void {
    this.innerHTML =
      '<button type="button" class="topbar-ball" aria-label="展开顶栏">' +
      '<svg class="i" aria-hidden="true"><use href="#i-more" /></svg></button>';
    const button = this.querySelector('button');
    if (!button) return;
    button.addEventListener('pointerdown', (event) => this.pressStart(event));
    button.addEventListener('pointermove', (event) => this.pressMove(event));
    button.addEventListener('pointerup', (event) => this.pressEnd(event));
    button.addEventListener('pointercancel', () => {
      this.drag = null;
    });
    button.addEventListener('click', () => {
      if (this.suppressClick) {
        this.suppressClick = false;
        return;
      }
      this.onTap?.();
    });
  }

  /** Back to the default anchor (top-right margin); used when the
   * display state resets wholesale, e.g. after an orientation flip
   * makes the remembered spot meaningless. */
  reset(): void {
    this.style.left = '';
    this.style.top = '';
    this.style.right = '';
  }

  private pressStart(event: PointerEvent): void {
    const rotated = isViewerRotated(this);
    const rect = this.getBoundingClientRect();
    const parent = (this.offsetParent ?? this.parentElement)?.getBoundingClientRect();
    const base = parent
      ? clientToLocalPixels(rotated ? rect.right : rect.left, rect.top, parent, rotated)
      : { x: rect.left, y: rect.top };
    this.drag = {
      id: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      baseLeft: base.x,
      baseTop: base.y,
      moved: false,
    };
    this.suppressClick = false;
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
    event.preventDefault();
  }

  private pressMove(event: PointerEvent): void {
    const drag = this.drag;
    if (!drag || event.pointerId !== drag.id) return;
    const screenDx = event.clientX - drag.startX;
    const screenDy = event.clientY - drag.startY;
    if (!drag.moved && Math.hypot(screenDx, screenDy) <= DRAG_SLOP_PX) return;
    drag.moved = true;
    const rotated = isViewerRotated(this);
    const { x: dx, y: dy } = screenDeltaToLocal(screenDx, screenDy, rotated);
    const parent = this.offsetParent ?? this.parentElement;
    const viewW = parent?.clientWidth || (rotated ? window.innerHeight : window.innerWidth);
    const viewH = parent?.clientHeight || (rotated ? window.innerWidth : window.innerHeight);
    const maxLeft = viewW - this.offsetWidth - EDGE_MARGIN_PX;
    const maxTop = viewH - this.offsetHeight - EDGE_MARGIN_PX;
    const left = Math.max(EDGE_MARGIN_PX, Math.min(maxLeft, drag.baseLeft + dx));
    const top = Math.max(EDGE_MARGIN_PX, Math.min(maxTop, drag.baseTop + dy));
    this.style.left = `${left}px`;
    this.style.top = `${top}px`;
    this.style.right = 'auto';
  }

  private pressEnd(event: PointerEvent): void {
    if (!this.drag || event.pointerId !== this.drag.id) return;
    this.suppressClick = this.drag.moved;
    this.drag = null;
  }
}

define('ra-topbar-ball', TopbarBall);
