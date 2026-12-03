// "Needs handling" zone: sessions whose last probe failed, with the reason
// and a direct way in. Rendered above the list, never buried in it.
import { define, emit, esc } from '../shared/dom.js';

export interface AttentionItem {
  sessionId: string;
  label: string;
  reason: string;
}

const REASON_TEXT: Record<string, string> = {
  unauthorized: '令牌失效或不正确',
  notFound: '引擎上找不到这个会话',
  network: '引擎不可达（网络或服务未启动）',
  timeout: '探测超时',
  busy: '引擎忙',
  unknown: '探测失败',
};

export function reasonText(reason: string): string {
  return REASON_TEXT[reason] ?? reason;
}

class NeedsAttention extends HTMLElement {
  private items: AttentionItem[] = [];

  set attentionItems(value: AttentionItem[]) {
    this.items = value;
    this.render();
  }

  private render(): void {
    if (this.items.length === 0) {
      this.innerHTML = '';
      this.style.display = 'none';
      return;
    }
    this.style.display = '';
    this.innerHTML = `
      <div class="attention" role="alert">
        <h2>需要处理（${this.items.length}）</h2>
        ${this.items.map((item) => `
          <div class="a-row">
            <span class="dot bad"></span>
            <strong>${esc(item.label)}</strong>
            <span>${esc(reasonText(item.reason))}</span>
            <button data-open="${esc(item.sessionId)}">查看</button>
          </div>`).join('')}
      </div>`;
    this.querySelectorAll<HTMLButtonElement>('button[data-open]').forEach((button) => {
      button.addEventListener('click', () => emit(this, 'attention-open', button.dataset.open!));
    });
  }
}

define('ra-needs-attention', NeedsAttention);
