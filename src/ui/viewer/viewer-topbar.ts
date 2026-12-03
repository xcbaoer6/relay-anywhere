// Viewer top bar: back, title, live status chip, measured fps, actions.
// Rendered once per structure change; the 500ms stats sync only touches
// text/class nodes (a full innerHTML rebuild measurably cost >50ms tasks
// under software rendering — see the local acceptance record).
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
  private structureKey = '';

  set topbarData(value: TopbarData) {
    this.data = value;
    const key = `${value.title}|${value.canClipboard}`;
    if (key !== this.structureKey) {
      this.structureKey = key;
      this.render();
    }
    this.update();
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
        <span class="chip" data-role="status"></span>
        <span class="chip mono" data-role="fps"></span>
        <span class="spacer"></span>
        ${d.canClipboard ? `<button data-act="clip" aria-label="剪贴板">剪贴板<span data-role="clipdot"></span></button>` : ''}
        <button data-act="shot" aria-label="保存当前帧">截图</button>
        <button data-act="stats" aria-label="运行统计">统计</button>
      </div>`;
    this.querySelector('[data-act="back"]')!.addEventListener('click', () => emit(this, 'topbar-back', null));
    this.querySelector('[data-act="shot"]')!.addEventListener('click', () => emit(this, 'topbar-shot', null));
    this.querySelector('[data-act="stats"]')!.addEventListener('click', () => emit(this, 'topbar-stats', null));
    this.querySelector('[data-act="clip"]')?.addEventListener('click', () => emit(this, 'topbar-clipboard', null));
  }

  private update(): void {
    const d = this.data;
    const status = this.querySelector('[data-role="status"]');
    if (status) {
      status.innerHTML = `<span class="dot ${d.statusKind === 'idle' ? '' : d.statusKind}"></span>${esc(d.statusText)}`;
    }
    const fps = this.querySelector('[data-role="fps"]');
    if (fps) {
      fps.textContent = d.fpsText;
      (fps as HTMLElement).style.display = d.fpsText ? '' : 'none';
    }
    const dot = this.querySelector('[data-role="clipdot"]');
    if (dot) dot.textContent = d.clipboardNotice ? ' •' : '';
  }
}

define('ra-viewer-topbar', ViewerTopbar);
