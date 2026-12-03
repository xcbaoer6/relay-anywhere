// Session list with search and footer-driven pagination (15 per page).
// Emits: session-select (id), page-change ({page, pages, total, shown}).
import { define, emit, esc } from '../shared/dom.js';
import { latencyText, relativeTime } from '../shared/format.js';
import type { SessionProbe } from '../../ports/host-transport.js';
import type { StoredSession } from '../../ports/session-store.js';

export const PAGE_SIZE = 15;

export interface SessionRow {
  session: StoredSession;
  probe?: SessionProbe;
}

class SessionList extends HTMLElement {
  private rows: SessionRow[] = [];
  private selectedId: string | null = null;
  private query = '';
  private page = 1;

  set data(value: { rows: SessionRow[]; selectedId: string | null }) {
    this.rows = value.rows;
    this.selectedId = value.selectedId;
    this.render();
  }

  get pageInfo(): { page: number; pages: number; total: number; shown: number } {
    const filtered = this.filtered();
    const pages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
    if (this.page > pages) this.page = pages;
    const shown = filtered.slice((this.page - 1) * PAGE_SIZE, this.page * PAGE_SIZE).length;
    return { page: this.page, pages, total: filtered.length, shown };
  }

  setPage(page: number): void {
    this.page = page;
    this.render();
    emit(this, 'page-change', this.pageInfo);
  }

  private filtered(): SessionRow[] {
    const q = this.query.trim().toLowerCase();
    if (!q) return this.rows;
    return this.rows.filter(({ session }) =>
      session.label.toLowerCase().includes(q) || session.engineUrl.toLowerCase().includes(q));
  }

  private render(): void {
    // Probe refreshes re-render the list; never steal an in-progress search.
    const hadFocus = this.querySelector('[data-role="search"]') === document.activeElement;
    const filtered = this.filtered();
    const info = this.pageInfo;
    const pageRows = filtered.slice((this.page - 1) * PAGE_SIZE, this.page * PAGE_SIZE);
    this.innerHTML = `
      <div class="p-list-tools">
        <input type="search" placeholder="搜索会话（名称或地址）" value="${esc(this.query)}"
          aria-label="搜索会话" data-role="search" />
      </div>
      <div class="p-list" role="listbox" aria-label="会话列表">
        ${pageRows.length === 0 ? '<div class="empty">没有符合的会话</div>' : pageRows.map(({ session, probe }) => `
          <button class="s-row ${session.id === this.selectedId ? 'selected' : ''}"
            data-id="${esc(session.id)}" role="option" aria-selected="${session.id === this.selectedId}">
            <span class="dot ${!probe ? 'warn' : probe.reachable ? 'ok' : 'bad'}" style="margin-top:5px"></span>
            <span class="s-main">
              <span class="s-label">${session.favorite ? '★ ' : ''}${esc(session.label)}</span>
              <span class="s-sub">
                <span>${session.scope === 'full' ? '完整令牌' : session.scope === 'watch' ? '观看链接' : '控制链接'}</span>
                ${probe?.reachable ? `<span>${probe.width}×${probe.height}</span><span>${latencyText(probe.latencyMs)}</span>` : ''}
                <span>${relativeTime(session.lastUsedAt)}</span>
              </span>
            </span>
          </button>`).join('')}
      </div>`;
    const search = this.querySelector<HTMLInputElement>('[data-role="search"]')!;
    if (hadFocus) {
      search.focus();
      search.setSelectionRange(search.value.length, search.value.length);
    }
    search.addEventListener('input', () => {
      this.query = search.value;
      this.page = 1;
      this.render();
      emit(this, 'page-change', this.pageInfo);
      const again = this.querySelector<HTMLInputElement>('[data-role="search"]')!;
      again.focus();
      again.setSelectionRange(again.value.length, again.value.length);
    });
    this.querySelectorAll<HTMLButtonElement>('.s-row').forEach((row) => {
      row.addEventListener('click', () => emit(this, 'session-select', row.dataset.id!));
    });
    void info;
  }
}

define('ra-session-list', SessionList);
