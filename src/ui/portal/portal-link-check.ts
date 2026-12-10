// Link Check UI: lives in the session detail. One click runs the
// core check (several probes, no stream opened, a live viewing
// session elsewhere is never disturbed) and renders the report in
// plain language: path, latency spread, jitter, loss, a verdict,
// concrete suggestions, and the delta against the previous check
// for this session (persisted via the DiagnosticsStore port).
import {
  compareReports,
  runLinkCheck,
  type LinkCheckReport,
  type PathKind,
} from '../../core/diagnostics/link-check.js';
import type { DiagnosticsStore } from '../../ports/diagnostics-store.js';
import type { HostTransport } from '../../ports/host-transport.js';
import type { StoredSession } from '../../ports/session-store.js';
import { esc, find } from '../shared/dom.js';
import { tr } from '../shared/i18n.js';

const PATH_LABELS: Record<PathKind, string> = {
  loopback: '本机',
  lan: '局域网',
  'same-origin': '同源部署',
  internet: '互联网',
};

const GRADE_LABELS: Record<LinkCheckReport['grade'], string> = {
  good: '很好',
  fair: '一般',
  poor: '较差',
  down: '不通',
};

const SUGGESTION_TEXT: Record<LinkCheckReport['suggestions'][number], string> = {
  'check-engine': '检查引擎是否在运行',
  'check-network': '检查网络是否稳定',
  'prefer-lan': '同网络时优先填局域网地址，延迟更低',
  'expect-tunnel-delay': '当前可能经过隧道或代理，延迟偏高是正常现象',
  stable: '链路稳定，无需处理',
};

export class PortalLinkCheck {
  private session: StoredSession | null = null;
  private running = false;
  private runId = 0;

  constructor(
    private readonly root: HTMLElement,
    private readonly host: HostTransport,
    private readonly store: DiagnosticsStore,
  ) {
    find(root, '[data-link-check-run]').addEventListener('click', () => void this.run());
  }

  setSession(session: StoredSession | null): void {
    this.session = session;
    this.runId += 1;
    this.running = false;
    this.renderRunButton();
    const result = find(this.root, '[data-link-check-result]');
    const progress = find(this.root, '[data-link-check-progress]');
    progress.hidden = true;
    if (!session) {
      result.hidden = true;
      return;
    }
    const previous = this.store.load(session.id);
    if (previous) {
      this.renderReport(previous, null);
    } else {
      result.hidden = true;
    }
  }

  private renderRunButton(): void {
    const button = find<HTMLButtonElement>(this.root, '[data-link-check-run]');
    button.disabled = this.running || !this.session;
    button.textContent = tr(this.running ? '诊断中…' : '开始诊断');
  }

  private async run(): Promise<void> {
    const session = this.session;
    if (!session || this.running) return;
    const runId = ++this.runId;
    this.running = true;
    this.renderRunButton();
    const progress = find(this.root, '[data-link-check-progress]');
    const previous = this.store.load(session.id);
    progress.hidden = false;
    try {
      const report = await runLinkCheck(this.host, session, location.hostname, {
        onSample: (_sample, done, total) => {
          if (runId === this.runId) {
            progress.textContent = tr('探测 {done}/{total}', { done, total });
          }
        },
      });
      if (runId !== this.runId) return;
      this.store.save(session.id, report);
      this.renderReport(report, previous);
    } finally {
      if (runId === this.runId) {
        this.running = false;
        progress.hidden = true;
        this.renderRunButton();
      }
    }
  }

  private renderReport(report: LinkCheckReport, previous: LinkCheckReport | null): void {
    const { stats } = report;
    const tone = { good: 'ok', fair: 'warn', poor: 'bad', down: 'bad' }[report.grade];
    const ms = (value: number | null) => (value === null ? '—' : `${value}`);
    let delta = '';
    if (previous) {
      const { avgDeltaMs } = compareReports(previous, report);
      if (avgDeltaMs !== null) {
        delta =
          Math.abs(avgDeltaMs) < 1
            ? `<p class="link-check__delta">${esc(tr('与上次基本持平'))}</p>`
            : avgDeltaMs < 0
              ? `<p class="link-check__delta">${esc(tr('比上次快 {n} ms', { n: Math.abs(avgDeltaMs) }))}</p>`
              : `<p class="link-check__delta">${esc(tr('比上次慢 {n} ms', { n: avgDeltaMs }))}</p>`;
      }
    }
    const loss = `${Math.round(stats.lossRate * 100)}% (${stats.attempts - stats.received}/${stats.attempts})`;
    find(this.root, '[data-link-check-result]').innerHTML = `
      <div class="link-check__verdict">
        <span class="pill pill--${tone}"><span class="dot dot--${tone}"></span>${esc(tr(GRADE_LABELS[report.grade]))}</span>
        <span class="link-check__path">${esc(tr('路径'))} · ${esc(tr(PATH_LABELS[report.path]))}</span>
      </div>
      <dl class="link-check__stats num">
        <div><dt>${esc(tr('平均延迟'))}</dt><dd>${ms(stats.avgMs)} ms</dd></div>
        <div><dt>${esc(tr('最低'))} / ${esc(tr('最高'))}</dt><dd>${ms(stats.minMs)} / ${ms(stats.maxMs)} ms</dd></div>
        <div><dt>${esc(tr('抖动'))}</dt><dd>${ms(stats.jitterMs)} ms</dd></div>
        <div><dt>${esc(tr('丢包'))}</dt><dd>${loss}</dd></div>
      </dl>
      <ul class="link-check__suggestions">
        ${report.suggestions.map((code) => `<li>${esc(tr(SUGGESTION_TEXT[code]))}</li>`).join('')}
      </ul>
      ${delta}`;
    find(this.root, '[data-link-check-result]').hidden = false;
  }
}
