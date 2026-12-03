// Bottom sheet for bulk text and clipboard transfer.
// Modes: text (type into the desktop), push (send text to the desktop
// clipboard), pull (shows the desktop clipboard content, read-only + copy).
import { define, emit, esc } from '../shared/dom.js';

export type SheetMode = 'text' | 'push' | 'pull';

const TITLES: Record<SheetMode, string> = {
  text: '输入文本到桌面',
  push: '推送到桌面剪贴板',
  pull: '桌面剪贴板内容',
};

class TextSheet extends HTMLElement {
  private mode: SheetMode = 'text';
  private value = '';

  open(mode: SheetMode, initial = ''): void {
    this.mode = mode;
    this.value = initial;
    this.render();
  }

  close(): void {
    this.innerHTML = '';
  }

  private render(): void {
    const mode = this.mode;
    this.innerHTML = `
      <div class="v-sheet" role="dialog" aria-label="${TITLES[mode]}">
        <h3>${TITLES[mode]}</h3>
        <textarea ${mode === 'pull' ? 'readonly' : ''} placeholder="在此输入或粘贴文本">${esc(this.value)}</textarea>
        <div class="row" style="display:flex;gap:8px;flex-wrap:wrap">
          ${mode === 'text' ? '<button class="primary" data-act="send">发送到桌面</button>' : ''}
          ${mode === 'push' ? '<button class="primary" data-act="send">推送</button>' : ''}
          ${mode === 'pull' ? '<button class="primary" data-act="copy">复制到本机</button><button data-act="topush">推送本机文本到桌面</button>' : ''}
          <button data-act="close">关闭</button>
        </div>
      </div>`;
    const area = this.querySelector('textarea')!;
    area.focus();
    this.querySelector('[data-act="close"]')!.addEventListener('click', () => {
      this.close();
      emit(this, 'sheet-close', null);
    });
    this.querySelector('[data-act="send"]')?.addEventListener('click', () => {
      emit(this, 'sheet-send', { mode, text: area.value });
    });
    this.querySelector('[data-act="copy"]')?.addEventListener('click', () => {
      void navigator.clipboard?.writeText(area.value);
    });
    this.querySelector('[data-act="topush"]')?.addEventListener('click', () => {
      emit(this, 'sheet-push-request', null);
    });
  }
}

define('ra-text-sheet', TextSheet);
