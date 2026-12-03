// Portal health bar: totals + reachability at a glance (design: health first).
import { define } from '../shared/dom.js';

export interface HealthData {
  total: number;
  reachable: number;
  unreachable: number;
  unprobed: number;
}

class HealthBar extends HTMLElement {
  private data: HealthData = { total: 0, reachable: 0, unreachable: 0, unprobed: 0 };

  set health(value: HealthData) {
    this.data = value;
    this.render();
  }

  private render(): void {
    const { total, reachable, unreachable, unprobed } = this.data;
    this.innerHTML = `
      <span class="h-item"><span class="dot ${unreachable ? 'bad' : 'ok'}"></span><b>${total}</b> 个会话</span>
      <span class="h-item"><span class="dot ok"></span><b>${reachable}</b> 可达</span>
      <span class="h-item"><span class="dot bad"></span><b>${unreachable}</b> 需处理</span>
      ${unprobed ? `<span class="h-item"><span class="dot warn"></span><b>${unprobed}</b> 未探测</span>` : ''}`;
  }
}

define('ra-health-bar', HealthBar);
