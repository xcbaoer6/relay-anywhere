// Portal composition root: wires store + vault + host, owns probe state and
// selection, renders header/main/footer and delegates to child components.
import { define } from '../shared/dom.js';
import { ScreenRelayHost } from '../../adapters/screen-relay/screen-relay-host.js';
import type { CredentialVault } from '../../ports/credential-vault.js';
import type { SessionProbe, SessionRef } from '../../ports/host-transport.js';
import type { SessionStore, StoredSession } from '../../ports/session-store.js';
import type { HealthData } from './health-bar.js';
import type { SessionRow } from './session-list.js';
import type { DetailServices } from './session-detail.js';
import './health-bar.js';
import './needs-attention.js';
import './session-list.js';
import './session-detail.js';
import './quick-connect.js';

export interface PortalDeps {
  store: SessionStore;
  vault: CredentialVault;
  host: ScreenRelayHost;
}

const PROBE_INTERVAL_MS = 30000; // constitution: probes at most every 30s

class PortalApp extends HTMLElement {
  deps: PortalDeps | null = null;
  private sessions: StoredSession[] = [];
  private probes = new Map<string, SessionProbe>();
  private probedOnce = new Set<string>();
  private selectedId: string | null = null;
  private pageInfo = { page: 1, pages: 1, total: 0, shown: 0 };
  private probeTimer: ReturnType<typeof setInterval> | null = null;

  connectedCallback(): void {
    this.renderShell();
  }

  /** Composition entry: called by portal-main once adapters exist. */
  init(deps: PortalDeps): void {
    this.deps = deps;
    const detail = this.querySelector('ra-session-detail') as HTMLElement & { services: DetailServices | null };
    detail.services = this.detailServices();
    void this.refresh();
    this.probeTimer = setInterval(() => void this.probeAll(), PROBE_INTERVAL_MS);
  }

  disconnectedCallback(): void {
    if (this.probeTimer) clearInterval(this.probeTimer);
  }

  private renderShell(): void {
    this.innerHTML = `
      <header class="p-header">
        <span class="p-brand">relay-anywhere</span>
        <ra-health-bar class="p-health"></ra-health-bar>
      </header>
      <ra-needs-attention></ra-needs-attention>
      <div class="p-main">
        <div class="p-list-pane">
          <ra-session-list></ra-session-list>
          <div style="padding:10px 12px;border-top:1px solid var(--line)">
            <ra-quick-connect></ra-quick-connect>
          </div>
        </div>
        <div class="p-detail-pane">
          <ra-session-detail></ra-session-detail>
        </div>
      </div>
      <footer class="p-footer">
        <button data-act="prev" aria-label="上一页">‹</button>
        <span data-role="pageinfo"></span>
        <button data-act="next" aria-label="下一页">›</button>
        <span class="spacer"></span>
        <span>令牌只保存在本设备</span>
      </footer>`;
    const list = this.querySelector('ra-session-list')!;
    list.addEventListener('session-select', (e) => {
      this.selectedId = (e as CustomEvent<string>).detail;
      void this.touchSelected();
      this.sync();
    });
    list.addEventListener('page-change', (e) => {
      this.pageInfo = (e as CustomEvent<typeof this.pageInfo>).detail;
      this.syncFooter();
    });
    this.querySelector('ra-needs-attention')!.addEventListener('attention-open', (e) => {
      this.selectedId = (e as CustomEvent<string>).detail;
      this.sync();
    });
    this.querySelector('ra-quick-connect')!.addEventListener('quick-connect', (e) => {
      const detail = (e as CustomEvent<{ label: string; engineUrl: string; token: string }>).detail;
      void this.addSession(detail);
    });
    const detail = this.querySelector('ra-session-detail')!;
    detail.addEventListener('session-open', (e) => this.openViewer((e as CustomEvent<string>).detail));
    detail.addEventListener('session-copy', (e) => {
      const session = this.sessions.find((s) => s.id === (e as CustomEvent<string>).detail);
      if (session) void navigator.clipboard?.writeText(this.viewerUrl(session));
    });
    detail.addEventListener('session-favorite', (e) => void this.toggleFavorite((e as CustomEvent<string>).detail));
    detail.addEventListener('session-remove', (e) => void this.removeSession((e as CustomEvent<string>).detail));
    this.querySelector('[data-act="prev"]')!.addEventListener('click', () => {
      (list as HTMLElement & { setPage(n: number): void }).setPage(Math.max(1, this.pageInfo.page - 1));
    });
    this.querySelector('[data-act="next"]')!.addEventListener('click', () => {
      (list as HTMLElement & { setPage(n: number): void }).setPage(Math.min(this.pageInfo.pages, this.pageInfo.page + 1));
    });
  }

  private detailServices(): DetailServices {
    const host = this.deps!.host;
    return {
      getSnapshot: (session) => host.getSnapshot(this.ref(session)),
      issueGrant: (session, scope) => host.issue(this.ref(session), scope),
      revokeGrant: (session, grant) => host.revoke(this.ref(session), grant.id),
      viewerUrl: (session) => this.viewerUrl(session),
      grantViewerUrl: (grant) => this.grantViewerUrl(grant.token, grant.scope),
    };
  }

  private ref(session: StoredSession): SessionRef {
    return { id: session.id, engineUrl: session.engineUrl, scope: session.scope };
  }

  private viewerUrl(session: StoredSession): string {
    const url = new URL('viewer.html', location.href);
    url.search = `?s=${encodeURIComponent(session.id)}`;
    return url.href;
  }

  private grantViewerUrl(token: string, scope: 'watch' | 'control'): string {
    const url = new URL('viewer.html', location.href);
    url.hash = `#token=${encodeURIComponent(token)}&scope=${scope}`;
    return url.href;
  }

  private openViewer(sessionId: string): void {
    const session = this.sessions.find((s) => s.id === sessionId);
    if (session) window.open(this.viewerUrl(session), '_blank', 'noopener');
  }

  private async addSession(input: { label: string; engineUrl: string; token: string }): Promise<void> {
    const session: StoredSession = {
      id: crypto.randomUUID(),
      label: input.label || '未命名会话',
      engineUrl: input.engineUrl,
      scope: 'full',
      lastUsedAt: Date.now(),
      favorite: false,
    };
    await this.deps!.vault.put(session.id, input.token);
    await this.deps!.store.put(session);
    this.selectedId = session.id;
    await this.refresh();
  }

  private async toggleFavorite(id: string): Promise<void> {
    const session = this.sessions.find((s) => s.id === id);
    if (!session) return;
    await this.deps!.store.put({ ...session, favorite: !session.favorite });
    await this.refresh(false);
  }

  private async removeSession(id: string): Promise<void> {
    await this.deps!.store.remove(id);
    await this.deps!.vault.remove(id);
    if (this.selectedId === id) this.selectedId = null;
    this.probes.delete(id);
    await this.refresh(false);
  }

  private async touchSelected(): Promise<void> {
    const session = this.sessions.find((s) => s.id === this.selectedId);
    if (!session) return;
    await this.deps!.store.put({ ...session, lastUsedAt: Date.now() });
  }

  private async refresh(probe = true): Promise<void> {
    this.sessions = await this.deps!.store.list();
    if (this.selectedId && !this.sessions.some((s) => s.id === this.selectedId)) {
      this.selectedId = null;
    }
    this.sync();
    if (probe) await this.probeAll();
  }

  private async probeAll(): Promise<void> {
    await Promise.all(this.sessions.map(async (session) => {
      const probe = await this.deps!.host.probe(this.ref(session));
      this.probes.set(session.id, probe);
      this.probedOnce.add(session.id);
    }));
    this.sync();
  }

  private sync(): void {
    const health: HealthData = {
      total: this.sessions.length,
      reachable: this.sessions.filter((s) => this.probes.get(s.id)?.reachable).length,
      unreachable: this.sessions.filter((s) => {
        const probe = this.probes.get(s.id);
        return probe && !probe.reachable;
      }).length,
      unprobed: this.sessions.filter((s) => !this.probedOnce.has(s.id)).length,
    };
    (this.querySelector('ra-health-bar') as HTMLElement & { health: HealthData }).health = health;
    const attention = this.sessions
      .filter((s) => {
        const probe = this.probes.get(s.id);
        return probe && !probe.reachable;
      })
      .map((s) => ({
        sessionId: s.id,
        label: s.label,
        reason: this.probes.get(s.id)?.reason ?? 'unknown',
      }));
    (this.querySelector('ra-needs-attention') as HTMLElement & { attentionItems: typeof attention })
      .attentionItems = attention;
    const rows: SessionRow[] = this.sessions.map((session) => ({
      session,
      probe: this.probes.get(session.id),
    }));
    (this.querySelector('ra-session-list') as HTMLElement & { data: { rows: SessionRow[]; selectedId: string | null } })
      .data = { rows, selectedId: this.selectedId };
    const selected = this.sessions.find((s) => s.id === this.selectedId) ?? null;
    (this.querySelector('ra-session-detail') as HTMLElement & {
      data: { session: StoredSession | null; probe?: SessionProbe };
    }).data = { session: selected, probe: selected ? this.probes.get(selected.id) : undefined };
    this.syncFooter();
  }

  private syncFooter(): void {
    const node = this.querySelector('[data-role="pageinfo"]');
    if (node) {
      node.textContent = `第 ${this.pageInfo.page} / ${this.pageInfo.pages} 页 · 每页 15 · 本页 ${this.pageInfo.shown} · 共 ${this.pageInfo.total} 个会话`;
    }
  }
}

define('ra-portal', PortalApp);
