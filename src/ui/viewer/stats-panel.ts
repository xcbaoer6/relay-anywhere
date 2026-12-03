// Stats panel: measured values only (frame counters, resolution, decoder
// drops). Nothing here is a nominal/spec value.
import { define } from '../shared/dom.js';

export interface StatsData {
  fps: number;
  presented: number;
  received: number;
  dropped: number;
  width: number;
  height: number;
  generation: number;
  mode: string;
}

class StatsPanel extends HTMLElement {
  private data: StatsData | null = null;
  private visible = false;

  set stats(value: StatsData) {
    this.data = value;
    this.render();
  }

  toggle(): void {
    this.visible = !this.visible;
    this.render();
  }

  private render(): void {
    if (!this.visible || !this.data) {
      this.innerHTML = '';
      return;
    }
    const d = this.data;
    this.innerHTML = `
      <div class="v-stats">
        <dl class="kv">
          <dt>帧率（实测）</dt><dd>${d.fps.toFixed(1)} fps</dd>
          <dt>分辨率</dt><dd>${d.width}×${d.height}</dd>
          <dt>已呈现帧</dt><dd>${d.presented}</dd>
          <dt>收到帧</dt><dd>${d.received}</dd>
          <dt>丢弃帧</dt><dd>${d.dropped}</dd>
          <dt>流代次</dt><dd>${d.generation}</dd>
          <dt>通道模式</dt><dd>${d.mode}</dd>
        </dl>
      </div>`;
  }
}

define('ra-stats-panel', StatsPanel);
