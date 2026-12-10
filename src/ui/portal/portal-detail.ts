import type { GrantRecord, GrantScope, GrantTtl } from '../../ports/grant-service.js';
import type { HostTransport, SessionProbe } from '../../ports/host-transport.js';
import type { StoredSession } from '../../ports/session-store.js';
import type { DiagnosticsStore } from '../../ports/diagnostics-store.js';
import type { GrantManager } from '../../core/session/grant-manager.js';
import { TransportError } from '../../ports/errors.js';
import { all, esc, find, icon } from '../shared/dom.js';
import { countdownText, relativeTime } from '../shared/format.js';
import { tr } from '../shared/i18n.js';
import { probeMessage, resolution, sessionState } from './portal-dashboard.js';
import { PortalLinkCheck } from './portal-link-check.js';

export class PortalDetail {
  private readonly linkCheck: PortalLinkCheck;
  private session: StoredSession | null = null;
  private snapshot: { url: string; takenAt: number } | null = null;
  private snapshotRequest = 0;
  private snapshotPending = false;
  private grantRequest = 0;
  private records: GrantRecord[] = [];
  private expiryTimer = 0;
  private busy = false;
  private scope: GrantScope = 'watch';
  private ttl: GrantTtl = 900;

  constructor(
    private readonly root: HTMLElement,
    private readonly host: HostTransport,
    private readonly grants: GrantManager,
    private readonly onRecords: (sessionId: string, records: GrantRecord[]) => void,
    diagnostics: DiagnosticsStore,
  ) {
    this.linkCheck = new PortalLinkCheck(root, host, diagnostics);
    for (const button of all(root, '[data-scope]')) {
      button.addEventListener('click', () => {
        this.scope = button.dataset.scope as GrantScope;
        this.renderOptions();
      });
    }
    for (const button of all(root, '[data-ttl]')) {
      button.addEventListener('click', () => {
        this.ttl = Number(button.dataset.ttl) as GrantTtl;
        this.renderOptions();
      });
    }
    find(root, '[data-issue-grant]').addEventListener('click', () => void this.issue());
    find(root, '.grant-list').addEventListener('click', (event) => {
      const target = (event.target as Element).closest<HTMLButtonElement>(
        '[data-revoke], [data-copy-grant]',
      );
      if (!target) return;
      const id = target.dataset.revoke ?? target.dataset.copyGrant;
      const record = this.records.find((grant) => grant.id === id);
      if (record) void (target.dataset.revoke ? this.revoke(record) : this.copy(record));
    });
  }

  setSession(session: StoredSession | null, probe?: SessionProbe): void {
    const changed = session?.id !== this.session?.id;
    this.session = session;
    if (changed) this.linkCheck.setSession(session);
    find(this.root, '.session-detail').hidden = !session;
    find(this.root, '[data-detail-empty]').hidden = !!session;
    if (changed) {
      this.setSnapshot(null);
      this.snapshotRequest += 1;
      this.snapshotPending = false;
      this.scope = 'watch';
      this.ttl = 900;
      find(this.root, '#t-active').click();
      this.feedback('');
      this.records = [];
      this.renderGrants();
      void this.refreshGrants();
    }
    if (!session) return;
    const { tone, label } = sessionState(probe, !!session.engineUrl);
    this.field('name').textContent = session.label;
    this.field('status').textContent = label;
    this.field('pill').className = `pill pill--${tone}`;
    this.field('dot').className = `dot dot--${tone}`;
    this.field('addr').textContent = session.engineUrl || location.origin;
    this.field('ctrl-chip').hidden = true;
    this.field('ctrl2').textContent = tr('引擎未提供');
    this.field('reason').textContent = session.engineUrl
      ? tr('异源连接 · 临时授权需同源部署')
      : probe?.reachable
        ? tr('进入后先观看，随后可主动接管')
        : probe
          ? probeMessage(probe.reason)
          : tr('正在探测');
    this.field('res').textContent = resolution(probe);
    this.field('fps').textContent = '—';
    this.field('lat').textContent = String(probe?.latencyMs ?? '—');
    this.field('snap').classList.toggle('is-off', tone === 'bad');
    find<HTMLButtonElement>(this.root, '[data-f=primary]').disabled = tone === 'bad';
    find<HTMLButtonElement>(this.root, '#t-new').disabled =
      session.scope !== 'full' || !!session.engineUrl;
    this.renderOptions();
    if (probe?.reachable && !this.snapshot && !this.snapshotPending) void this.loadSnapshot();
  }

  openSigning(scope: GrantScope): void {
    this.scope = scope;
    this.renderOptions();
    find(this.root, '#t-new').click();
  }

  async loadSnapshot(): Promise<void> {
    const session = this.session;
    if (!session) return;
    const request = ++this.snapshotRequest;
    this.snapshotPending = true;
    try {
      const snapshot = await this.host.getSnapshot(session);
      if (request !== this.snapshotRequest) {
        URL.revokeObjectURL(snapshot.url);
        return;
      }
      this.setSnapshot(snapshot);
    } catch {
      if (request === this.snapshotRequest) this.setSnapshot(null);
    } finally {
      if (request === this.snapshotRequest) this.snapshotPending = false;
    }
  }

  dispose(): void {
    this.snapshotRequest += 1;
    this.grantRequest += 1;
    clearTimeout(this.expiryTimer);
    this.setSnapshot(null);
  }

  private field(name: string): HTMLElement {
    return find(this.root, `[data-f="${name}"]`);
  }

  private setSnapshot(snapshot: typeof this.snapshot): void {
    if (this.snapshot) URL.revokeObjectURL(this.snapshot.url);
    this.snapshot = snapshot;
    const image = find<HTMLImageElement>(this.root, '.snapshot__image');
    image.hidden = !snapshot;
    if (snapshot) image.src = snapshot.url;
    else image.removeAttribute('src');
    find(this.root, '.snapshot__label').hidden = !!snapshot;
    find(this.root, '.snapshot__label small').textContent = snapshot
      ? relativeTime(snapshot.takenAt)
      : '';
    this.field('snap').setAttribute(
      'aria-label',
      snapshot ? tr('最近画面 · {t}', { t: relativeTime(snapshot.takenAt) }) : tr('暂无最近画面'),
    );
  }

  private feedback(text: string): void {
    const target = find(this.root, '[data-grant-feedback]');
    target.textContent = text;
    target.hidden = !text;
  }

  private renderOptions(): void {
    for (const button of all(this.root, '[data-scope], [data-ttl]')) {
      button.setAttribute(
        'aria-pressed',
        String(button.dataset.scope === this.scope || Number(button.dataset.ttl) === this.ttl),
      );
    }
    find<HTMLButtonElement>(this.root, '[data-issue-grant]').disabled =
      this.busy || this.session?.scope !== 'full' || !!this.session.engineUrl;
  }

  private async refreshGrants(): Promise<void> {
    const session = this.session;
    const request = ++this.grantRequest;
    if (!session) return;
    try {
      const records = await this.grants.list(session);
      if (request !== this.grantRequest) return;
      this.records = records;
      this.onRecords(session.id, records);
      this.renderGrants();
    } catch {
      if (request === this.grantRequest) this.feedback(tr('读取授权列表失败，请重新打开会话详情。'));
    }
  }

  private renderGrants(): void {
    clearTimeout(this.expiryTimer);
    const now = Date.now();
    const active = this.records.filter((grant) => grant.expiresAt > now);
    if (this.session && this.records.length !== active.length)
      this.onRecords(this.session.id, active);
    this.records = active;
    find(this.root, '#t-active .tab__n').textContent = String(this.records.length);
    const empty = find(this.root, '[data-grants-empty]');
    empty.hidden = this.records.length > 0;
    empty.textContent = this.session?.engineUrl
      ? tr('异源连接 · 无法探测时仍可尝试观看，临时授权需同源部署')
      : tr('暂无生效授权');
    const list = find(this.root, '.grant-list');
    list.innerHTML = this.records
      .map((grant) => {
        const expiresSoon = grant.expiresAt - now < 30 * 60_000;
        const left = (100 * (grant.expiresAt - now)) / (grant.expiresInSeconds * 1000);
        const control = grant.scope === 'control';
        const id = esc(grant.id);
        return `<li class="grant">
        <span class="ring${expiresSoon ? '' : ' ring--ok'}" style="--p:${Math.min(100, Math.round(left))}" aria-hidden="true"></span>
        <span class="grant__scope">${icon(control ? 'hand' : 'eye')}${tr(control ? '可控制' : '仅观看')}</span>
        <span class="grant__left num${expiresSoon ? ' is-expiring' : ''}">${tr('剩 {t}', { t: countdownText(grant.expiresAt, now) })}</span>
        ${this.grants.canCopy(grant) ? `<button type="button" class="ibtn ibtn--xs" data-copy-grant="${id}" data-tip="复制链接" aria-label="复制链接">${icon('link')}</button>` : ''}
        <button type="button" class="ibtn ibtn--xs ibtn--danger" data-revoke="${id}" data-tip="吊销" aria-label="吊销"${this.busy ? ' disabled' : ''}>${icon('x')}</button>
      </li>`;
      })
      .join('');
    if (this.records.length) {
      const nextExpiry = Math.min(...this.records.map((grant) => grant.expiresAt));
      this.expiryTimer = window.setTimeout(
        () => this.renderGrants(),
        Math.min(1000, nextExpiry - now),
      );
    }
  }

  private async issue(): Promise<void> {
    const session = this.session;
    if (!session || this.busy) return;
    this.busy = true;
    this.renderOptions();
    this.feedback(tr('正在签发…'));
    try {
      const { copied } = await this.grants.issueAndCopy(session, this.scope, this.ttl);
      if (this.session?.id !== session.id) return;
      find(this.root, '#t-active').click();
      this.feedback(copied ? tr('授权已签发，链接已复制。') : tr('授权已签发，请在列表中点复制链接。'));
    } catch (error) {
      if (this.session?.id === session.id) {
        this.feedback(
          error instanceof TransportError && error.kind === 'storage'
            ? tr('保存授权失败，请检查浏览器存储。')
            : tr('签发失败，请检查引擎连接和会话权限。'),
        );
      }
    } finally {
      this.busy = false;
      this.renderOptions();
      await this.refreshGrants();
    }
  }

  private async copy(record: GrantRecord): Promise<void> {
    try {
      await this.grants.copyLink(record);
      if (this.session?.id === record.sessionId) this.feedback(tr('授权链接已复制。'));
    } catch {
      if (this.session?.id === record.sessionId)
        this.feedback(tr('复制失败，请检查浏览器的剪贴板权限。'));
    }
  }

  private async revoke(record: GrantRecord): Promise<void> {
    const session = this.session;
    if (!session || this.busy) return;
    this.busy = true;
    this.renderOptions();
    this.renderGrants();
    try {
      await this.grants.revoke(session, record);
      if (this.session?.id === session.id) this.feedback(tr('授权已吊销。'));
    } catch {
      if (this.session?.id === session.id) this.feedback(tr('吊销失败，请检查连接后重试。'));
    } finally {
      this.busy = false;
      this.renderOptions();
      this.renderGrants();
      await this.refreshGrants();
    }
  }
}
