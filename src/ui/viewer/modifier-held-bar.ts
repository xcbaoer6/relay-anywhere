// The held-modifier bar: a pill at the top of the stage that appears
// while any sticky modifier is held, listing each held key (locked ones
// marked) with a one-tap release-all. Without it a latched modifier
// would be invisible once its card is closed.
import { define } from '../shared/dom.js';
import { keyIcon } from './key-dock-icons.js';

export interface HeldModifier {
  label: string;
  locked: boolean;
}

export class ViewerHeldBar extends HTMLElement {
  onReleaseAll: (() => void) | null = null;

  connectedCallback(): void {
    this.hidden = true;
    this.setAttribute('role', 'status');
  }

  /** Render the held set; an empty set hides the bar. */
  render(held: readonly HeldModifier[]): void {
    if (held.length === 0) {
      this.hidden = true;
      this.innerHTML = '';
      return;
    }
    this.innerHTML = `
      ${keyIcon('pin', 'kd-icon--btn')}<span>按住中</span>
      ${held
        .map(
          (mod) =>
            `<em>${mod.label}${mod.locked ? keyIcon('lock', 'kd-icon--chip') : ''}</em>`,
        )
        .join('')}
      <button type="button" class="kd-held__x" data-release>
        ${keyIcon('close', 'kd-icon--btn')}全部松开
      </button>`;
    this.hidden = false;
    this.querySelector<HTMLButtonElement>('[data-release]')!.addEventListener('click', () => {
      this.onReleaseAll?.();
    });
  }
}

define('ra-modifier-held-bar', ViewerHeldBar);
