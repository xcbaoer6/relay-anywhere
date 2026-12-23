// The key dock: a slim vertical category rail docked to one side of
// the stage (56 px wide, five categories: mouse, navigation, modifiers,
// shortcuts, keyboard). It is the key layer's only permanent footprint;
// each category except the keyboard pops its own card (see key-card).
// Dragging the grip across the screen moves the dock to the other side.
import { clientToLocalPixels, screenDeltaToLocal } from '../../core/input/stage-viewport.js';
import { define, isViewerRotated } from '../shared/dom.js';
import { keyIcon } from './key-dock-icons.js';
import type { KeyCategory } from './key-card-specs.js';

interface DockCategory {
  id: KeyCategory;
  icon: string;
  label: string;
}

const CATEGORIES: readonly DockCategory[] = [
  { id: 'mouse', icon: 'mouse', label: '鼠标' },
  { id: 'nav', icon: 'nav', label: '方向' },
  { id: 'mod', icon: 'mod', label: '修饰' },
  { id: 'shortcut', icon: 'bolt', label: '快捷' },
  { id: 'keyboard', icon: 'kbd', label: '键盘' },
];

export class ViewerKeyDock extends HTMLElement {
  /** A category was tapped (the keyboard category included). */
  onCategory: ((category: KeyCategory) => void) | null = null;
  /** The dock was dragged to the other side of the stage. */
  onSideChange: (() => void) | null = null;

  private side: 'left' | 'right' = 'right';
  private drag: { pointerId: number; startX: number; startY: number; moved: boolean } | null =
    null;

  connectedCallback(): void {
    this.innerHTML = `
      <div class="kd-grip" data-grip aria-hidden="true">${keyIcon('grip')}</div>
      ${CATEGORIES.map(
        (cat) => `
        <button type="button" class="kd-item" data-category="${cat.id}"
          aria-label="${cat.label}键">
          ${keyIcon(cat.icon, 'kd-icon--dock')}<small>${cat.label}</small>
          ${cat.id === 'mod' ? '<span class="kd-badge" data-badge hidden></span>' : ''}
        </button>`,
      ).join('')}`;
    this.classList.add('kd-dock--right');
    this.setAttribute('role', 'toolbar');
    this.setAttribute('aria-label', '按键分类');
    this.bind();
  }

  get dockSide(): 'left' | 'right' {
    return this.side;
  }

  /** The category button element, for card positioning. */
  anchorFor(category: KeyCategory): HTMLElement | null {
    return this.querySelector(`[data-category="${category}"]`);
  }

  /** Highlight the category whose card is open (null clears). */
  setActive(category: KeyCategory | null): void {
    for (const item of this.querySelectorAll<HTMLElement>('[data-category]')) {
      item.classList.toggle('is-on', item.dataset.category === category);
    }
  }

  /** Held-modifier count badge on the modifier category (0 hides it). */
  setModBadge(count: number): void {
    const badge = this.querySelector<HTMLElement>('[data-badge]');
    if (!badge) return;
    badge.hidden = count === 0;
    badge.textContent = String(count);
  }

  private bind(): void {
    for (const item of this.querySelectorAll<HTMLButtonElement>('[data-category]')) {
      item.addEventListener('click', () => {
        this.onCategory?.(item.dataset.category as KeyCategory);
      });
    }
    const grip = this.querySelector<HTMLElement>('[data-grip]')!;
    grip.addEventListener('pointerdown', (event) => {
      event.preventDefault();
      grip.setPointerCapture(event.pointerId);
      this.drag = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        moved: false,
      };
    });
    grip.addEventListener('pointermove', (event) => {
      if (!this.drag || event.pointerId !== this.drag.pointerId) return;
      const dx = screenDeltaToLocal(
        event.clientX - this.drag.startX,
        event.clientY - this.drag.startY,
        isViewerRotated(this),
      ).x;
      if (Math.abs(dx) > 6) this.drag.moved = true;
      if (this.drag.moved) {
        const limit = this.clientWidth * 2;
        this.style.transform = `translateX(${Math.max(-limit, Math.min(limit, dx))}px)`;
      }
    });
    const endDrag = (event: PointerEvent) => {
      if (!this.drag || event.pointerId !== this.drag.pointerId) return;
      const host = this.parentElement;
      this.drag = null;
      this.style.transform = '';
      if (!host) return;
      // Released on the opposite half of the stage: move the dock there.
      const rotated = isViewerRotated(this);
      const rect = host.getBoundingClientRect();
      const local = clientToLocalPixels(event.clientX, event.clientY, rect, rotated);
      const hostWidth = rotated ? rect.height : rect.width;
      const onLeftHalf = local.x < hostWidth / 2;
      const next = onLeftHalf ? 'left' : 'right';
      if (next !== this.side) {
        this.side = next;
        this.classList.toggle('kd-dock--left', next === 'left');
        this.classList.toggle('kd-dock--right', next === 'right');
        this.onSideChange?.();
      }
    };
    grip.addEventListener('pointerup', endDrag);
    grip.addEventListener('pointercancel', endDrag);
    this.addEventListener('contextmenu', (event) => event.preventDefault());
  }
}

define('ra-key-dock', ViewerKeyDock);
