// Sticky modifier strip for touch control: Ctrl/Shift/Alt/Meta toggles plus
// one-shot keys. Emits sticky-change (HID codes held) and key-tap (HID code).
import { define, emit } from '../shared/dom.js';

const STICKY: Array<{ label: string; code: number }> = [
  { label: 'Ctrl', code: 224 },
  { label: 'Shift', code: 225 },
  { label: 'Alt', code: 226 },
  { label: 'Meta', code: 227 },
];
const TAPS: Array<{ label: string; code: number }> = [
  { label: 'Esc', code: 41 },
  { label: 'Tab', code: 43 },
  { label: 'Enter', code: 40 },
  { label: '←', code: 80 },
  { label: '↑', code: 82 },
  { label: '↓', code: 81 },
  { label: '→', code: 79 },
  { label: 'Del', code: 76 },
];

class ModifierStrip extends HTMLElement {
  private held = new Set<number>();

  connectedCallback(): void {
    this.render();
  }

  clear(): void {
    this.held.clear();
    this.render();
  }

  private render(): void {
    this.innerHTML = `
      <div class="mod-strip" role="group" aria-label="修饰键与功能键">
        ${STICKY.map(({ label, code }) => `
          <button data-sticky="${code}" class="${this.held.has(code) ? 'active' : ''}"
            aria-pressed="${this.held.has(code)}">${label}</button>`).join('')}
        ${TAPS.map(({ label, code }) => `<button data-tap="${code}">${label}</button>`).join('')}
      </div>`;
    this.querySelectorAll<HTMLButtonElement>('[data-sticky]').forEach((button) => {
      button.addEventListener('click', () => {
        const code = Number(button.dataset.sticky);
        if (this.held.has(code)) this.held.delete(code);
        else this.held.add(code);
        this.render();
        emit(this, 'sticky-change', [...this.held]);
      });
    });
    this.querySelectorAll<HTMLButtonElement>('[data-tap]').forEach((button) => {
      button.addEventListener('click', () => emit(this, 'key-tap', Number(button.dataset.tap)));
    });
  }
}

define('ra-modifier-strip', ModifierStrip);
