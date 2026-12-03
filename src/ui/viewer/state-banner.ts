// Full-width state banner: taken / busy / grant ended / reconnecting.
// One responsibility: present the machine's status and its one next action.
import { define, emit, esc } from '../shared/dom.js';

export interface BannerData {
  kind: 'warn' | 'bad' | 'info';
  message: string;
  actionLabel?: string;
}

class StateBanner extends HTMLElement {
  private data: BannerData | null = null;

  set banner(value: BannerData | null) {
    this.data = value;
    this.render();
  }

  private render(): void {
    if (!this.data) {
      this.innerHTML = '';
      return;
    }
    this.innerHTML = `
      <div class="v-banner ${this.data.kind}" role="alert">
        <span>${esc(this.data.message)}</span>
        ${this.data.actionLabel ? `<button class="primary" data-act="go">${esc(this.data.actionLabel)}</button>` : ''}
      </div>`;
    this.querySelector('[data-act="go"]')?.addEventListener('click', () => emit(this, 'banner-action', null));
  }
}

define('ra-state-banner', StateBanner);
