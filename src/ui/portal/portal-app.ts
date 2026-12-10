import type { GrantManager } from '../../core/session/grant-manager.js';
import type { AnnouncementSource } from '../../ports/announcements.js';
import type { DiagnosticsStore } from '../../ports/diagnostics-store.js';
import type { GrantRecord } from '../../ports/grant-service.js';
import type { GridPreference } from '../../ports/grid-preference.js';
import type { HostTransport, SessionProbe } from '../../ports/host-transport.js';
import type { SessionRegistry, SessionStore, StoredSession } from '../../ports/session-store.js';
import type { ThemePreference } from '../../ports/theme-preference.js';
import { all, bindPopovers, bindTabs, define, find } from '../shared/dom.js';
import { I18n, tr } from '../shared/i18n.js';
import { bindLanguageMenu, renderLanguageMenu } from '../shared/language-menu.js';
import symbols from '../shared/symbols.html?raw';
import { bindTheme } from '../shared/theme.js';
import { PortalAnnouncements } from './portal-announcements.js';
import { renderDashboard, sessionState, type Filter } from './portal-dashboard.js';
import { PortalDetail } from './portal-detail.js';
import { PortalGrid } from './portal-grid.js';
import { bindRegistration } from './portal-registration.js';
import shell from './portal.html?raw';
import detail from './session-detail.html?raw';
import detailPopovers from './detail-popovers.html?raw';

export interface PortalDeps {
  store: SessionStore;
  registry: SessionRegistry;
  host: HostTransport;
  grants: GrantManager;
  theme: ThemePreference;
  i18n: I18n;
  announcements: AnnouncementSource;
  diagnostics: DiagnosticsStore;
  grid: GridPreference;
  copy(text: string): Promise<void>;
}

const PROBE_INTERVAL = 30_000;

export class PortalApp extends HTMLElement {
  private deps!: PortalDeps;
  private detail!: PortalDetail;
  private announcements!: PortalAnnouncements;
  private grid!: PortalGrid;
  private sessions: StoredSession[] = [];
  private readonly soonestGrant = new Map<string, GrantRecord>();
  private readonly probes = new Map<string, SessionProbe>();
  private readonly pendingProbes = new Map<string, Promise<SessionProbe>>();
  private selectedId: string | null = null;
  private filter: Filter = 'all';
  private query = '';
  private loading = true;
  private probeTimer = 0;
  private feedbackTimer = 0;
  private removing = false;

  init(deps: PortalDeps): void {
    this.deps = deps;
    this.innerHTML =
      symbols +
      shell
        .replace('<!-- session-detail -->', detail)
        .replace('<!-- detail-popovers -->', detailPopovers);
    this.detail = new PortalDetail(
      this,
      deps.host,
      deps.grants,
      (id, records) => {
        this.updateGrantSummary(id, records);
        this.renderList();
      },
      deps.diagnostics,
    );
    this.announcements = new PortalAnnouncements(this, deps.announcements);
    this.grid = new PortalGrid(
      this,
      deps.grid,
      (session) => this.viewerUrl(session),
      () => this.render(),
    );
    bindTabs(this);
    bindPopovers(this, 'center');
    bindTheme(this, deps.theme);
    bindLanguageMenu(find(this, '[data-lang-menu]'), deps.i18n, () => {
      find(this, '#langPop').hidePopover();
    });
    deps.i18n.onChange(() => {
      renderLanguageMenu(find(this, '[data-lang-menu]'), deps.i18n);
      this.announcements.refresh();
      this.render();
    });
    this.bind();
    bindRegistration(
      this,
      deps.registry,
      (session) => this.add(session),
      (message) => this.message(message),
    );
    this.render();
    void this.load();
    void this.announcements.load();
    this.probeTimer = window.setInterval(() => {
      if (!document.hidden) void this.probeAll();
    }, PROBE_INTERVAL);
  }

  disconnectedCallback(): void {
    clearInterval(this.probeTimer);
    clearTimeout(this.feedbackTimer);
    this.detail?.dispose();
  }

  private get selected(): StoredSession | undefined {
    return this.sessions.find((session) => session.id === this.selectedId);
  }

  private async load(): Promise<void> {
    try {
      this.sessions = await this.deps.store.list();
      this.selectedId = this.sessions[0]?.id ?? null;
    } catch {
      this.message(tr('读取会话失败，请检查浏览器存储。'));
    } finally {
      this.loading = false;
      this.render();
    }
    this.grid.restore(this.sessions);
    await this.probeAll();
  }

  private bind(): void {
    const list = find(this, '[role=listbox]');
    list.addEventListener('click', (event) => {
      const target = event.target as Element;
      const card = target.closest<HTMLElement>('[data-session]');
      if (!card) return;
      const session = this.sessions.find(({ id }) => id === card.dataset.session);
      if (!session) return;
      const action = target.closest<HTMLElement>('[data-card-action]')?.dataset.cardAction;
      if (action === 'open') this.open(session);
      else {
        this.select(session.id, true);
        if (action === 'probe') void this.probe(session);
      }
    });
    list.addEventListener('keydown', (event) => {
      const card = (event.target as Element).closest<HTMLElement>('[data-session]');
      if (!card || event.target !== card) return;
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        this.select(card.dataset.session!, true);
      }
    });
    find(this, '[type=search]').addEventListener('input', (event) => {
      this.query = (event.target as HTMLInputElement).value;
      this.render();
    });
    for (const filter of all(this, '[data-filter]')) {
      filter.addEventListener('click', () => {
        this.filter = filter.dataset.filter as Filter;
        this.render();
      });
    }
    find(this, '#scrim').addEventListener('click', () => this.setDrawer(false));
    find(this, '.tabbar [aria-current=page]').addEventListener('click', () => {
      this.setDrawer(false);
      // The sessions tab is the home tab: tapping it while the
      // attention popover is up dismisses the popover (its toggle
      // event then moves the tab highlight back here on its own).
      const attention = find(this, '#attPop');
      if (attention.matches(':popover-open')) attention.hidePopover();
    });
    // The bottom tab bar is a two-tab nav: 会话 is the resting tab and
    // 需处理 is current exactly while its popover is open. The popover
    // can be opened from the tab bar or the health-bar stat, so the
    // highlight follows the popover's own toggle event, not the click.
    find(this, '#attPop').addEventListener('toggle', (event) => {
      this.setTabbarCurrent(event.newState === 'open');
    });
    this.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') this.setDrawer(false);
    });
    find(this, '[data-f=primary]').addEventListener('click', () => {
      if (this.selected) this.open(this.selected);
    });
    find(this, '[data-refresh]').addEventListener('click', () => {
      if (this.selected) void this.probe(this.selected).then(() => this.detail.loadSnapshot());
    });
    find(this, '[data-copy-viewer]').addEventListener('click', () => {
      if (this.selected)
        void this.deps.copy(this.viewerUrl(this.selected)).then(
          () => this.message(tr('本设备观看链接已复制。跨设备可签发临时授权。')),
          () => this.message(tr('复制失败，请检查浏览器的剪贴板权限。')),
        );
    });
    find(this, '[data-remove]').addEventListener('click', () => void this.removeSession());
    find(this, '.attention-zone__list').addEventListener('click', (event) => {
      const button = (event.target as Element).closest<HTMLElement>(
        '[data-retry-session], [data-renew-session]',
      );
      const id = button?.dataset.retrySession ?? button?.dataset.renewSession;
      const session = this.sessions.find((entry) => entry.id === id);
      if (!session) return;
      find(this, '#attPop').hidePopover();
      this.select(session.id, true);
      const renewal = this.soonestGrant.get(session.id);
      if (button?.dataset.renewSession && renewal) this.detail.openSigning(renewal.scope);
      else void this.probe(session);
    });
  }

  private add(session: StoredSession): Promise<SessionProbe> {
    this.sessions = [session, ...this.sessions];
    this.filter = 'all';
    this.query = '';
    find<HTMLInputElement>(this, '[type=search]').value = '';
    this.select(session.id, false);
    return this.probe(session);
  }

  private select(id: string, drawer: boolean): void {
    this.selectedId = id;
    this.render();
    if (drawer && matchMedia('(max-width: 767px)').matches) this.setDrawer(true);
  }

  private setTabbarCurrent(attention: boolean): void {
    for (const item of all(this, '.tabbar__item')) {
      if (item.hasAttribute('popovertarget') === attention)
        item.setAttribute('aria-current', 'page');
      else item.removeAttribute('aria-current');
    }
  }

  private setDrawer(open: boolean): void {
    const detail = find(this, '#detail');
    const scrim = find(this, '#scrim');
    detail.classList.toggle('is-open', open);
    scrim.classList.toggle('is-open', open);
    // WebKit can drop the class-driven paint of the sheet/scrim while the
    // scrim already intercepts taps, leaving the page visibly unchanged
    // and inert. Inline styles plus a forced flush land the state in the
    // same frame; clearing them hands control back to the stylesheet.
    detail.style.transform = open ? 'none' : '';
    scrim.style.opacity = open ? '1' : '';
    scrim.style.pointerEvents = open ? 'auto' : '';
    void detail.offsetWidth;
  }

  private viewerUrl(session: StoredSession): string {
    const url = new URL('viewer.html', location.href);
    url.searchParams.set('s', session.id);
    return url.href;
  }

  private open(session: StoredSession): void {
    window.open(this.viewerUrl(session), '_blank', 'noopener');
  }

  private async removeSession(): Promise<void> {
    const session = this.selected;
    if (!session || this.removing) return;
    this.removing = true;
    find(this, '#rmPop').hidePopover();
    try {
      const grants = await this.deps.grants.list(session);
      for (const grant of grants) await this.deps.grants.revoke(session, grant);
      await this.deps.registry.remove(session);
      this.sessions = this.sessions.filter((entry) => entry.id !== session.id);
      this.probes.delete(session.id);
      this.soonestGrant.delete(session.id);
      if (this.selectedId === session.id) this.selectedId = this.sessions[0]?.id ?? null;
      this.setDrawer(false);
      this.render();
    } catch {
      this.message(tr('移除失败。请检查连接，确认授权已吊销后再重试。'));
    } finally {
      this.removing = false;
    }
  }

  private async probeAll(): Promise<void> {
    await Promise.allSettled(
      this.sessions.flatMap((session) => [
        this.probe(session, false),
        this.deps.grants.list(session).then((records) => {
          if (this.sessions.some(({ id }) => id === session.id))
            this.updateGrantSummary(session.id, records);
        }),
      ]),
    );
    this.render();
  }

  private probe(session: StoredSession, render = true): Promise<SessionProbe> {
    const pending = this.pendingProbes.get(session.id);
    if (pending) return pending;
    const probe = this.deps.host
      .probe(session)
      .then((result) => {
        if (this.sessions.some(({ id }) => id === session.id)) {
          this.probes.set(session.id, result);
          if (render) this.render();
        }
        return result;
      })
      .finally(() => this.pendingProbes.delete(session.id));
    this.pendingProbes.set(session.id, probe);
    return probe;
  }

  private updateGrantSummary(id: string, records: GrantRecord[]): void {
    const next = records[0];
    if (next) this.soonestGrant.set(id, next);
    else this.soonestGrant.delete(id);
  }

  private renderList(): void {
    renderDashboard(this, {
      sessions: this.sessions,
      probes: this.probes,
      soonestGrant: this.soonestGrant,
      selected: this.selectedId,
      filter: this.filter,
      query: this.query,
      loading: this.loading,
    });
  }

  private render(): void {
    this.renderList();
    const selected = this.selected;
    this.detail.setSession(selected ?? null, selected ? this.probes.get(selected.id) : undefined);
    this.renderOnlineBadge();
    this.grid?.sync(this.sessions, this.probes);
    this.deps.i18n.applyTo(this);
  }

  /** The header's device-online badge: reachable (plus busy, which
   *  is online but occupied) over total, straight from probe truth. */
  private renderOnlineBadge(): void {
    let online = 0;
    for (const session of this.sessions) {
      const tone = sessionState(this.probes.get(session.id), !!session.engineUrl).tone;
      if (tone === 'ok' || tone === 'warn') online += 1;
    }
    find(this, '[data-online-text]').textContent = tr('在线 {online}/{total}', {
      online,
      total: this.sessions.length,
    });
    find(this, '[data-online-dot]').className = `dot dot--${
      !this.sessions.length ? 'off' : online === this.sessions.length ? 'ok' : online ? 'warn' : 'bad'
    }`;
  }

  private message(text: string): void {
    const node = find(this, '[data-portal-feedback]');
    node.textContent = text;
    node.hidden = false;
    clearTimeout(this.feedbackTimer);
    this.feedbackTimer = window.setTimeout(() => {
      node.hidden = true;
    }, 4500);
  }
}

define('ra-portal', PortalApp);
