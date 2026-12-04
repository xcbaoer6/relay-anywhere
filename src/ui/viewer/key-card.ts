// One category card for the key dock: a small floating panel with a
// header (title, pin toggle, edit placeholder) and a grid of icon keys
// (plus an optional dense pad under the grid — the modifier card's
// letter pad), with a tail pointing back at the dock category that
// opened it. The
// card only renders and reports presses; what a press sends is the key
// layer's business. Press rules follow the design draft: plain keys
// fire on tap, mouse buttons report press/release phases (a hold is a
// drag), shortcut keys reveal their combo on a 0.4 s hold instead of
// firing, and confirm keys arm on the first tap and fire on the second.
import { define } from '../shared/dom.js';
import { keyIcon } from './key-dock-icons.js';
import type { CardSpec, KeySpec } from './key-card-specs.js';

const TIP_HOLD_MS = 400;
const CONFIRM_WINDOW_MS = 3000;

export class ViewerKeyCard extends HTMLElement {
  onAction: ((action: string) => void) | null = null;
  onPressPhase: ((action: string, phase: 'down' | 'up') => void) | null = null;
  onPinToggle: ((pinned: boolean) => void) | null = null;

  private spec: CardSpec | null = null;
  private pinned = false;
  private tipTimer = 0;
  private tipShownFor: string | null = null;
  private armed: { action: string; timer: number } | null = null;

  get openCategory(): CardSpec['category'] | null {
    return this.spec?.category ?? null;
  }

  show(spec: CardSpec, pinned: boolean): void {
    this.spec = spec;
    this.pinned = pinned;
    this.clearTip();
    this.disarm();
    this.innerHTML = `
      <div class="kd-card__head">
        <b>${spec.title}</b>
        <button type="button" class="kd-pin${pinned ? ' is-on' : ''}" data-pin aria-pressed="${pinned}">
          ${keyIcon('pin', 'kd-icon--btn')}<span>${pinned ? '已钉住' : '钉住'}</span>
        </button>
        <button type="button" class="kd-edit" data-edit aria-label="编辑（即将推出）">
          ${keyIcon('edit', 'kd-icon--btn')}
        </button>
      </div>
      <div class="kd-card__grid" style="grid-template-columns:repeat(${spec.columns},56px)">
        ${spec.keys.map((key) => this.keyMarkup(key)).join('')}
      </div>
      ${spec.pad ? `
      <div class="kd-card__pad" style="--kd-pad-cell:${spec.pad.cell}px">
        ${spec.pad.rows
          .map(
            (row) =>
              `<div class="kd-card__padrow">${row.map((key) => this.keyMarkup(key)).join('')}</div>`,
          )
          .join('')}
      </div>` : ''}
      <span class="kd-tail" aria-hidden="true"></span>
      <span class="kd-tip" data-tip hidden></span>`;
    this.hidden = false;
    this.bind();
  }

  hide(): void {
    this.spec = null;
    this.clearTip();
    this.disarm();
    this.hidden = true;
    this.innerHTML = '';
  }

  setPinned(pinned: boolean): void {
    this.pinned = pinned;
    const pin = this.querySelector<HTMLButtonElement>('[data-pin]');
    if (!pin) return;
    pin.setAttribute('aria-pressed', String(pinned));
    pin.querySelector('span')!.textContent = pinned ? '已钉住' : '钉住';
    pin.classList.toggle('is-on', pinned);
  }

  /** Reflect a modifier key's sticky state (off / latched / locked). */
  setKeyState(action: string, state: 'off' | 'latch' | 'lock'): void {
    const button = this.querySelector<HTMLButtonElement>(`[data-action="${action}"]`);
    if (!button) return;
    button.classList.toggle('is-latch', state === 'latch');
    button.classList.toggle('is-lock', state === 'lock');
    button.setAttribute('aria-pressed', String(state !== 'off'));
  }

  private keyMarkup(key: KeySpec): string {
    if (key.spacer) return '<span class="kd-key kd-key--spacer" aria-hidden="true"></span>';
    if (key.glyph) {
      return `
      <button type="button" class="kd-key kd-key--glyph" data-action="${key.action}"
        aria-label="字母 ${key.glyph}">
        <span class="kd-key__glyph">${key.glyph}</span>
      </button>`;
    }
    return `
      <button type="button" class="kd-key${key.wide ? ' kd-key--wide' : ''}" data-action="${key.action}"
        aria-label="${key.label}"${key.disabled ? ' disabled aria-disabled="true"' : ''}>
        ${keyIcon(key.icon, 'kd-icon--key')}<small>${key.label}</small>
        <span class="kd-keylock">${keyIcon('lock')}</span>
      </button>`;
  }

  private bind(): void {
    this.querySelector<HTMLButtonElement>('[data-pin]')!.addEventListener('click', () => {
      this.setPinned(!this.pinned);
      this.onPinToggle?.(this.pinned);
    });
    for (const button of this.querySelectorAll<HTMLButtonElement>('[data-action]')) {
      const key = this.keyFor(button.dataset.action!)!;
      if (key.disabled) continue;
      if (key.pressPhase) this.bindPressPhase(button, key);
      else if (key.tip) this.bindTipKey(button, key);
      else {
        button.addEventListener('click', () => this.onAction?.(key.action));
      }
    }
  }

  /** Find a key by action across the main grid and the pad rows. */
  private keyFor(action: string): KeySpec | undefined {
    const spec = this.spec!;
    return (
      spec.keys.find((k) => k.action === action) ??
      spec.pad?.rows.flat().find((k) => k.action === action)
    );
  }

  connectedCallback(): void {
    this.addEventListener('contextmenu', (event) => event.preventDefault());
  }

  private bindPressPhase(button: HTMLButtonElement, key: KeySpec): void {
    let heldPointer = -1;
    button.addEventListener('pointerdown', (event) => {
      if (heldPointer >= 0) return;
      event.preventDefault();
      button.setPointerCapture(event.pointerId);
      heldPointer = event.pointerId;
      button.classList.add('is-held');
      this.onPressPhase?.(key.action, 'down');
    });
    const release = (event: PointerEvent) => {
      if (event.pointerId !== heldPointer) return;
      heldPointer = -1;
      button.classList.remove('is-held');
      this.onPressPhase?.(key.action, 'up');
    };
    button.addEventListener('pointerup', release);
    button.addEventListener('pointercancel', release);
  }

  private bindTipKey(button: HTMLButtonElement, key: KeySpec): void {
    button.addEventListener('pointerdown', (event) => {
      button.setPointerCapture(event.pointerId);
      this.clearTip();
      this.tipTimer = window.setTimeout(() => {
        this.tipShownFor = key.action;
        this.showTip(button, key.tip!);
      }, TIP_HOLD_MS);
    });
    const cancelHold = () => {
      clearTimeout(this.tipTimer);
      if (this.tipShownFor === key.action) {
        this.tipShownFor = null;
        // The release after a revealed tip is swallowed: hide the tip
        // shortly after, and let the click handler see the flag.
        window.setTimeout(() => this.clearTip(), 350);
      }
    };
    button.addEventListener('pointerup', cancelHold);
    button.addEventListener('pointercancel', cancelHold);
    button.addEventListener('click', () => {
      if (this.tipShownFor === key.action) return;
      if (!key.confirm) {
        this.onAction?.(key.action);
        return;
      }
      if (this.armed?.action === key.action) {
        this.disarm();
        this.clearTip();
        this.onAction?.(key.action);
        return;
      }
      this.disarm();
      button.classList.add('is-armed');
      this.showTip(button, '再点一次发送');
      const timer = window.setTimeout(() => this.disarm(), CONFIRM_WINDOW_MS);
      this.armed = { action: key.action, timer };
    });
  }

  private showTip(anchor: HTMLElement, text: string): void {
    const tip = this.querySelector<HTMLElement>('[data-tip]');
    if (!tip) return;
    tip.textContent = text;
    tip.hidden = false;
    const cardBox = this.getBoundingClientRect();
    const box = anchor.getBoundingClientRect();
    tip.style.left = `${box.left - cardBox.left + box.width / 2}px`;
    tip.style.top = `${box.top - cardBox.top - 8}px`;
  }

  private clearTip(): void {
    clearTimeout(this.tipTimer);
    const tip = this.querySelector<HTMLElement>('[data-tip]');
    if (tip) tip.hidden = true;
  }

  private disarm(): void {
    if (this.armed) clearTimeout(this.armed.timer);
    this.armed = null;
    for (const button of this.querySelectorAll('.kd-key.is-armed')) {
      button.classList.remove('is-armed');
    }
  }
}

define('ra-key-card', ViewerKeyCard);
