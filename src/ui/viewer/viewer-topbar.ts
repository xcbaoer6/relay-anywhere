// Viewer top bar: back, title, live status chip, measured fps, actions.
import { define, emit, esc } from '../shared/dom.js';

export interface TopbarData {
  title: string;
  statusText: string;
  statusKind: 'ok' | 'warn' | 'bad' | 'idle';
  fpsText: string;
  canClipboard: boolean;
  clipboardNotice: boolean;
}

class ViewerTopbar extends HTMLElement {
  private data: TopbarData = {
    title: '', statusText: '', statusKind: 'idle', fpsText: '', canClipboard: false, clipboardNotice: false,
  };

  set topbarData(value: TopbarData) {
    this.data = value;
    this.render();
  }

  get topbarData(): TopbarData {
    return this.data;
  }

  private render(): void {
    const d = this.data;
    this.innerHTML = `
      <div class="v-topbar">
        <button data-act="back" aria-label="返回门户">‹ 门户</button>
        <span class="title">${esc(d.title)}</span>
        <span class="chip"><span class="dot ${d.statusKind === 'idle' ? '' : d.statusKind}"></span>${esc(d.statusText)}</span>
        ${d.fpsText ? `<span class="chip mono">${esc(d.fpsText)}</span>` : ''}
        <span class="spacer"></span>
        ${d.canClipboard ? `<button data-act="clip" aria-label="剪贴板">剪贴板${d.clipboardNotice ? ' •' : ''}</button>` : ''}
        <button data-act="shot" aria-label="保存当前帧">截图</button>
        <button data-act="stats" aria-label="运行统计">统计</button>
      </div>`;
    this.querySelector('[data-act="back"]')!.addEventListener('click', () => emit(this, 'topbar-back', null));
    this.querySelector('[data-act="shot"]')!.addEventListener('click', () => emit(this, 'topbar-shot', null));
    this.querySelector('[data-act="stats"]')!.addEventListener('click', () => emit(this, 'topbar-stats', null));
    this.querySelector('[data-act="clip"]')?.addEventListener('click', () => emit(this, 'topbar-clipboard', null));
  }
}

define('ra-viewer-topbar', ViewerTopbar);
