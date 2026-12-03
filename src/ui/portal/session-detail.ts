// Session detail (master-detail right pane / mobile drawer content):
// snapshot, facts, open/copy/remove, and grant link issuing with countdown.
import { define, emit, esc } from '../shared/dom.js';
import { countdownText, latencyText } from '../shared/format.js';
import { reasonText } from './needs-attention.js';
import type { Grant, GrantScope } from '../../ports/grant-service.js';
import type { SessionProbe, SnapshotRef } from '../../ports/host-transport.js';
import type { StoredSession } from '../../ports/session-store.js';

export interface DetailServices {
  getSnapshot(session: StoredSession): Promise<SnapshotRef>;
  issueGrant(session: StoredSession, scope: GrantScope): Promise<Grant>;
  revokeGrant(session: StoredSession, grant: Grant): Promise<void>;
  // (session is passed whole; the app maps it to a SessionRef for the host)
  viewerUrl(session: StoredSession): string;
  grantViewerUrl(grant: Grant): string;
}

interface IssuedGrant extends Grant {
  sessionId: string;
  expiresAt: number;
}

class SessionDetail extends HTMLElement {
  services: DetailServices | null = null;
  private session: StoredSession | null = null;
  private probe: SessionProbe | undefined;
  private snapshotUrl: string | null = null;
  private grants: IssuedGrant[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  private error = '';

  set data(value: { session: StoredSession | null; probe?: SessionProbe }) {
    this.session = value.session;
    this.probe = value.probe;
    this.snapshotUrl = null;
    this.error = '';
    this.render();
  }

  disconnectedCallback(): void {
    if (this.timer) clearInterval(this.timer);
  }

  private render(): void {
    const session = this.session;
    if (!session || !this.services) {
      this.innerHTML = '<div class="empty">从左侧列表选择一个会话查看详情</div>';
      return;
    }
    const probe = this.probe;
    this.innerHTML = `
      <div class="card">
        <h2>${session.favorite ? '★ ' : ''}${esc(session.label)}</h2>
        ${this.snapshotUrl
          ? `<img class="snap" src="${this.snapshotUrl}" alt="会话截图" />`
          : '<div class="empty">尚未取截图</div>'}
        <div class="btn-row">
          <button class="primary" data-act="open">打开 viewer</button>
          <button data-act="snapshot" ${probe?.reachable ? '' : 'disabled'}>刷新截图</button>
          <button data-act="copy">复制 viewer 链接</button>
          <button data-act="favorite">${session.favorite ? '取消收藏' : '收藏'}</button>
          <button class="danger" data-act="remove">删除会话</button>
        </div>
        ${this.error ? `<p class="form-error">${esc(this.error)}</p>` : ''}
      </div>
      <div class="card">
        <h2>会话信息</h2>
        <dl class="kv">
          <dt>状态</dt><dd>${!probe ? '未探测' : probe.reachable
            ? `<span class="dot ok"></span> 可达 · ${latencyText(probe.latencyMs)}`
            : `<span class="dot bad"></span> ${esc(reasonText(probe.reason ?? 'unknown'))}`}</dd>
          <dt>分辨率</dt><dd>${probe?.width ? `${probe.width}×${probe.height}` : '—'}</dd>
          <dt>凭据范围</dt><dd>${session.scope === 'full' ? '完整令牌（可观看与控制）' : session.scope === 'watch' ? '仅观看' : '仅控制'}</dd>
          <dt>引擎地址</dt><dd class="mono">${esc(session.engineUrl || '同源（与门户同一地址）')}</dd>
        </dl>
      </div>
      ${session.scope === 'full' ? `
      <div class="card">
        <h2>临时授权链接</h2>
        <p class="muted">签发一条限时链接发给协作者：观看链接只能看；控制链接可操作，
        但拿不到剪贴板与引擎指标。到期自动失效，也可随时吊销。</p>
        <div class="btn-row">
          <button data-act="grant-watch">签发观看链接</button>
          <button data-act="grant-control">签发控制链接</button>
        </div>
        ${this.grants.map((grant) => `
          <div class="a-row" style="display:flex;gap:10px;align-items:center;padding-top:8px;flex-wrap:wrap">
            <span class="chip">${grant.scope === 'watch' ? '观看' : '控制'}</span>
            <span class="mono" style="word-break:break-all">${esc(this.services!.grantViewerUrl(grant))}</span>
            <span data-countdown="${grant.id}">剩余 ${countdownText(grant.expiresAt)}</span>
            <button data-copy-grant="${grant.id}">复制</button>
            <button class="danger" data-revoke="${grant.id}">吊销</button>
          </div>`).join('')}
      </div>` : ''}`;
    this.bind(session);
    this.syncTimer();
  }

  private syncTimer(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.grants.length === 0) return;
    this.timer = setInterval(() => {
      const now = Date.now();
      this.grants = this.grants.filter((g) => g.expiresAt > now);
      if (this.grants.length === 0) this.render();
      else {
        this.querySelectorAll<HTMLElement>('[data-countdown]').forEach((node) => {
          const grant = this.grants.find((g) => g.id === node.dataset.countdown);
          if (grant) node.textContent = `剩余 ${countdownText(grant.expiresAt, now)}`;
        });
      }
    }, 1000);
  }

  private bind(session: StoredSession): void {
    const on = (act: string, fn: () => void) => {
      this.querySelector<HTMLButtonElement>(`[data-act="${act}"]`)?.addEventListener('click', fn);
    };
    on('open', () => emit(this, 'session-open', session.id));
    on('copy', () => emit(this, 'session-copy', session.id));
    on('favorite', () => emit(this, 'session-favorite', session.id));
    on('remove', () => emit(this, 'session-remove', session.id));
    on('snapshot', () => {
      void this.services!.getSnapshot(session).then((snap) => {
        this.snapshotUrl = snap.url;
        this.render();
      }).catch(() => {
        this.error = '取截图失败，请稍后重试';
        this.render();
      });
    });
    const issue = (scope: GrantScope) => {
      void this.services!.issueGrant(session, scope).then((grant) => {
        this.grants.push({ ...grant, sessionId: session.id, expiresAt: Date.now() + grant.expiresInSeconds * 1000 });
        this.render();
      }).catch(() => {
        this.error = '签发失败，请稍后重试';
        this.render();
      });
    };
    on('grant-watch', () => issue('watch'));
    on('grant-control', () => issue('control'));
    this.querySelectorAll<HTMLButtonElement>('[data-copy-grant]').forEach((button) => {
      button.addEventListener('click', () => {
        const grant = this.grants.find((g) => g.id === button.dataset.copyGrant);
        if (grant) void navigator.clipboard?.writeText(this.services!.grantViewerUrl(grant));
      });
    });
    this.querySelectorAll<HTMLButtonElement>('[data-revoke]').forEach((button) => {
      button.addEventListener('click', () => {
        const grant = this.grants.find((g) => g.id === button.dataset.revoke);
        if (!grant) return;
        void this.services!.revokeGrant(session, grant).then(() => {
          this.grants = this.grants.filter((g) => g.id !== grant.id);
          this.render();
        });
      });
    });
  }
}

define('ra-session-detail', SessionDetail);
