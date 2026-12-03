// Viewer control bar: hold/release state, mouse mode, text entry, modifier
// strip. Portrait phones get the same controls in a thumb-reach bottom bar;
// landscape uses the compact variant (CSS + auto-hide in the app).
import { define, emit } from '../shared/dom.js';
import './modifier-strip.js';

export interface ControlBarData {
  holding: boolean;
  canControl: boolean;
  mouseMode: 'direct' | 'trackpad';
}

class ControlBar extends HTMLElement {
  private data: ControlBarData = { holding: false, canControl: false, mouseMode: 'direct' };

  set controlData(value: ControlBarData) {
    this.data = value;
    this.render();
  }

  private render(): void {
    const d = this.data;
    this.innerHTML = `
      <div class="v-controls">
        <ra-modifier-strip></ra-modifier-strip>
        <div class="row">
          ${d.canControl
            ? d.holding
              ? '<button data-act="release">释放控制</button>'
              : '<button class="primary" data-act="take">接管控制</button>'
            : '<span class="chip">仅观看</span>'}
          <button data-act="mode">${d.mouseMode === 'direct' ? '直接点按' : '触控板模式'}</button>
          <button data-act="text">输入文本</button>
          <button data-act="releaseall">松开全部按键</button>
          <span class="spacer"></span>
          <button data-act="hide">隐藏工具栏</button>
        </div>
      </div>`;
    const on = (act: string, name: string) => {
      this.querySelector(`[data-act="${act}"]`)?.addEventListener('click', () => emit(this, name, null));
    };
    on('take', 'control-take');
    on('release', 'control-release');
    on('mode', 'control-mode');
    on('text', 'control-text');
    on('releaseall', 'control-releaseall');
    on('hide', 'control-hide');
    const strip = this.querySelector('ra-modifier-strip')!;
    strip.addEventListener('sticky-change', (e) => emit(this, 'sticky-change', (e as CustomEvent<number[]>).detail));
    strip.addEventListener('key-tap', (e) => emit(this, 'key-tap', (e as CustomEvent<number>).detail));
  }
}

define('ra-control-bar', ControlBar);
