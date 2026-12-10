// Multi-host grid: watch up to four sessions side by side on one
// screen. Each cell embeds the ordinary viewer page for its session
// (the viewer is a separate entry point; embedding reuses it whole
// instead of duplicating stream logic), so a cell can be taken over
// exactly like a standalone viewer. The portal owns selection,
// layout and focus; cell streams are the viewer's own business.
import { gridLayout, MAX_GRID_CELLS } from '../../core/portal/grid-layout.js';
import type { GridPreference } from '../../ports/grid-preference.js';
import type { SessionProbe } from '../../ports/host-transport.js';
import type { StoredSession } from '../../ports/session-store.js';
import { esc, find } from '../shared/dom.js';
import { tr } from '../shared/i18n.js';
import { sessionState } from './portal-dashboard.js';

interface Cell {
  sessionId: string;
  frame: HTMLIFrameElement;
}

export class PortalGrid {
  private active = false;
  private cells: Cell[] = [];
  /** Focus is tracked by session id, not cell index: removing a
   *  cell shifts indices, and the focus must stay on its session. */
  private focusedId: string | null = null;
  private sessions: StoredSession[] = [];

  constructor(
    private readonly root: HTMLElement,
    private readonly preference: GridPreference,
    private readonly viewerUrl: (session: StoredSession) => string,
    private readonly onToggle: (active: boolean) => void,
  ) {
    find(root, '[data-grid-toggle]').addEventListener('click', () => this.setActive(!this.active));
    find(root, '[data-grid-exit]').addEventListener('click', () => this.setActive(false));
    find(root, '[data-grid-picker]').addEventListener('click', (event) => {
      const chip = (event.target as Element).closest<HTMLElement>('[data-grid-pick]');
      if (chip) this.toggleSession(chip.dataset.gridPick!);
    });
    find(root, '[data-grid-cells]').addEventListener('click', (event) => {
      const button = (event.target as Element).closest<HTMLElement>(
        '[data-grid-focus], [data-grid-remove]',
      );
      if (!button) return;
      const id = button.dataset.gridFocus ?? button.dataset.gridRemove;
      if (!id || !this.cells.some((cell) => cell.sessionId === id)) return;
      if (button.dataset.gridFocus) {
        this.focusedId = this.focusedId === id ? null : id;
      } else {
        this.removeCell(id);
      }
      this.render();
    });
  }

  get isActive(): boolean {
    return this.active;
  }

  /** Restore the remembered selection once sessions are known. */
  restore(sessions: StoredSession[]): void {
    this.sessions = sessions;
    for (const id of this.preference.read()) {
      const session = sessions.find((entry) => entry.id === id);
      if (session && !this.cells.some((cell) => cell.sessionId === id)) this.addCell(session);
    }
    if (this.active) this.render();
  }

  /** Keep the picker and cell status dots in step with the portal. */
  sync(sessions: StoredSession[], probes: ReadonlyMap<string, SessionProbe>): void {
    this.sessions = sessions;
    // Sessions removed from the portal leave the grid too.
    for (const cell of [...this.cells]) {
      if (!sessions.some((session) => session.id === cell.sessionId)) this.removeCell(cell.sessionId);
    }
    if (!this.active) return;
    this.renderPicker();
    for (const cell of this.cells) {
      const dot = this.cellElement(cell.sessionId)?.querySelector('[data-grid-dot]');
      const session = sessions.find((entry) => entry.id === cell.sessionId);
      if (dot && session) {
        const { tone } = sessionState(probes.get(session.id), !!session.engineUrl);
        dot.className = `dot dot--${tone}`;
      }
    }
  }

  private setActive(active: boolean): void {
    this.active = active;
    find(this.root, '[data-grid-zone]').hidden = !active;
    find(this.root, '.layout').toggleAttribute('hidden', active);
    const toggle = find(this.root, '[data-grid-toggle]');
    toggle.setAttribute('aria-pressed', String(active));
    if (active) this.render();
    this.onToggle(active);
  }

  private toggleSession(id: string): void {
    if (this.cells.some((cell) => cell.sessionId === id)) {
      this.removeCell(id);
    } else {
      const session = this.sessions.find((entry) => entry.id === id);
      if (!session) return;
      if (this.cells.length >= MAX_GRID_CELLS) return;
      this.addCell(session);
    }
    this.persist();
    this.render();
  }

  private addCell(session: StoredSession): void {
    const frame = document.createElement('iframe');
    frame.src = this.viewerUrl(session);
    frame.title = session.label;
    frame.setAttribute('allow', 'fullscreen');
    this.cells.push({ sessionId: session.id, frame });
  }

  private removeCell(id: string): void {
    const index = this.cells.findIndex((cell) => cell.sessionId === id);
    if (index < 0) return;
    this.cells[index]!.frame.remove();
    this.cells.splice(index, 1);
    if (this.focusedId === id) this.focusedId = null;
    this.persist();
  }

  private persist(): void {
    this.preference.write(this.cells.map((cell) => cell.sessionId));
  }

  private cellElement(id: string): HTMLElement | null {
    return find(this.root, '[data-grid-cells]').querySelector<HTMLElement>(
      `[data-grid-cell="${CSS.escape(id)}"]`,
    );
  }

  private render(): void {
    this.renderPicker();
    this.renderCells();
    find(this.root, '[data-grid-count]').textContent = tr('已选 {n} 台', {
      n: this.cells.length,
    });
  }

  private renderPicker(): void {
    const picker = find(this.root, '[data-grid-picker]');
    picker.innerHTML = this.sessions
      .map((session) => {
        const inGrid = this.cells.some((cell) => cell.sessionId === session.id);
        const disabled = !inGrid && this.cells.length >= MAX_GRID_CELLS;
        return `<button type="button" class="chip chip--pick${inGrid ? ' is-on' : ''}" data-grid-pick="${esc(session.id)}"${disabled ? ' disabled' : ''}>${esc(session.label)}</button>`;
      })
      .join('');
  }

  private renderCells(): void {
    const host = find(this.root, '[data-grid-cells]');
    const focusIndex = this.focusedId
      ? this.cells.findIndex((cell) => cell.sessionId === this.focusedId)
      : null;
    const layout = gridLayout(this.cells.length, focusIndex !== null && focusIndex >= 0 ? focusIndex : null);
    host.style.gridTemplateColumns = layout.columns;
    host.style.gridTemplateRows = layout.rows;
    host.style.gridTemplateAreas = layout.templateAreas;
    const wanted = new Set(this.cells.map((cell) => cell.sessionId));
    for (const child of [...host.children]) {
      const element = child as HTMLElement;
      if (!wanted.has(element.dataset.gridCell ?? '')) element.remove();
    }
    this.cells.forEach((cell, index) => {
      let element = this.cellElement(cell.sessionId);
      const session = this.sessions.find((entry) => entry.id === cell.sessionId);
      if (!element) {
        element = document.createElement('div');
        element.className = 'grid-cell';
        element.dataset.gridCell = cell.sessionId;
        element.innerHTML = `
          <div class="grid-cell__bar">
            <span class="dot dot--off" data-grid-dot></span>
            <span class="grid-cell__name"></span>
            <button type="button" class="ibtn ibtn--xs" data-grid-focus="${esc(cell.sessionId)}">${esc(tr('聚焦'))}</button>
            <button type="button" class="ibtn ibtn--xs" data-grid-remove="${esc(cell.sessionId)}" aria-label="${esc(tr('移出同屏'))}"><svg class="i"><use href="#i-x"/></svg></button>
          </div>`;
        element.append(cell.frame);
        host.append(element);
      }
      element.style.gridArea = layout.areas[index]!;
      element.querySelector('.grid-cell__name')!.textContent = session?.label ?? '';
      const focusButton = element.querySelector<HTMLElement>('[data-grid-focus]');
      if (focusButton) {
        focusButton.textContent = tr(this.focusedId === cell.sessionId ? '取消聚焦' : '聚焦');
      }
    });
  }
}
