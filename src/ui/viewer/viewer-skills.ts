// Touch skill cluster (MOBA layout): one big labelled button for the
// left click under the right thumb, with smaller labelled buttons fanned
// out above-left of it — Enter, right click, double click and delete
// (Backspace). Every button carries a text label; nothing is left to
// guess. The big button uses press phases (down on touch-down, up on
// release) so it can also drag; the small ones fire on activation.
// Delete repeats while held — erasing a mistyped word one tap at a
// time would be miserable. Esc and the special-keys panel live on the
// left edge instead (viewer.html edge keys) — the right thumb cluster
// keeps only pointer-and-Enter actions.
import { define } from '../shared/dom.js';

export type SkillAction = 'double-click' | 'right-click';

const DELETE_REPEAT_DELAY = 380;
const DELETE_REPEAT_INTERVAL = 70;

export class ViewerSkills extends HTMLElement {
  onButton: ((button: 1 | 3, phase: 'down' | 'up') => void) | null = null;
  onAction: ((action: SkillAction) => void) | null = null;
  onKey: ((chordId: string) => void) | null = null;
  enabled = false;

  private bigPointer = -1;
  private deleteDelay = 0;
  private deleteTimer = 0;

  connectedCallback(): void {
    this.innerHTML = `
      <div class="skills">
        <button type="button" class="skill skill--enter" data-skill="enter">Enter</button>
        <button type="button" class="skill skill--right" data-skill="right">右键</button>
        <button type="button" class="skill skill--double" data-skill="double">双击</button>
        <button type="button" class="skill skill--delete" data-skill="delete">删除</button>
        <button type="button" class="skill skill--big" data-skill="click">点击</button>
      </div>`;
    this.setAttribute('aria-label', '快捷键：点击、删除、双击、右键、Enter');
    this.bind();
  }

  disconnectedCallback(): void {
    this.stopDeleteRepeat();
    if (this.bigPointer >= 0) {
      this.bigPointer = -1;
      this.onButton?.(1, 'up');
    }
  }

  private bind(): void {
    const big = this.querySelector<HTMLButtonElement>('[data-skill="click"]')!;
    big.addEventListener('pointerdown', (event) => {
      if (!this.enabled || this.bigPointer >= 0) return;
      event.preventDefault();
      big.setPointerCapture(event.pointerId);
      this.bigPointer = event.pointerId;
      big.classList.add('is-held');
      this.onButton?.(1, 'down');
    });
    const releaseBig = (event: PointerEvent) => {
      if (event.pointerId !== this.bigPointer) return;
      this.bigPointer = -1;
      big.classList.remove('is-held');
      this.onButton?.(1, 'up');
    };
    big.addEventListener('pointerup', releaseBig);
    big.addEventListener('pointercancel', releaseBig);
    const del = this.querySelector<HTMLButtonElement>('[data-skill="delete"]')!;
    del.addEventListener('pointerdown', (event) => {
      if (!this.enabled) return;
      event.preventDefault();
      del.setPointerCapture(event.pointerId);
      del.classList.add('is-held');
      this.onKey?.('backspace');
      this.stopDeleteRepeat();
      this.deleteDelay = window.setTimeout(() => {
        this.deleteTimer = window.setInterval(() => this.onKey?.('backspace'), DELETE_REPEAT_INTERVAL);
      }, DELETE_REPEAT_DELAY);
    });
    const releaseDelete = () => {
      del.classList.remove('is-held');
      this.stopDeleteRepeat();
    };
    del.addEventListener('pointerup', releaseDelete);
    del.addEventListener('pointercancel', releaseDelete);
    del.addEventListener('lostpointercapture', releaseDelete);
    const fire: Record<string, () => void> = {
      double: () => this.onAction?.('double-click'),
      right: () => this.onAction?.('right-click'),
      enter: () => this.onKey?.('enter'),
    };
    for (const [name, action] of Object.entries(fire)) {
      this.querySelector<HTMLButtonElement>(`[data-skill="${name}"]`)!.addEventListener(
        'click',
        () => {
          if (this.enabled) action();
        },
      );
    }
    this.addEventListener('contextmenu', (event) => event.preventDefault());
  }

  private stopDeleteRepeat(): void {
    clearTimeout(this.deleteDelay);
    clearInterval(this.deleteTimer);
    this.deleteDelay = 0;
    this.deleteTimer = 0;
  }
}

define('ra-viewer-skills', ViewerSkills);
