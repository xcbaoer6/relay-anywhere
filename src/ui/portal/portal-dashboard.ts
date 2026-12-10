import type { GrantRecord } from '../../ports/grant-service.js';
import type { SessionProbe } from '../../ports/host-transport.js';
import type { StoredSession } from '../../ports/session-store.js';
import { all, esc, find, icon } from '../shared/dom.js';
import { tr } from '../shared/i18n.js';

export type Filter = 'all' | 'reachable' | 'busy' | 'offline';

export function sessionState(probe?: SessionProbe, crossOrigin = false) {
  if (!probe) return { tone: 'off', label: tr('待探测') };
  if (crossOrigin && !probe.reachable) return { tone: 'off', label: tr('无法探测') };
  if (probe.reason === 'busy') return { tone: 'warn', label: tr('占用') };
  return probe.reachable ? { tone: 'ok', label: tr('可达') } : { tone: 'bad', label: tr('不可达') };
}

export function probeMessage(reason?: string): string {
  switch (reason) {
    case 'unauthorized':
      return tr('令牌无效或当前权限不足');
    case 'busy':
      return tr('引擎正在处理其他连接');
    case 'timeout':
      return tr('引擎响应超时');
    case 'protocol':
      return tr('引擎返回了无法识别的响应');
    case 'unsupported':
      return tr('当前部署形态不支持此操作');
    case 'notFound':
      return tr('在该地址找不到会话接口');
    default:
      return tr('会话不可达，请检查引擎和连接地址');
  }
}

export function resolution(probe?: SessionProbe): string {
  return probe?.width && probe.height ? `${probe.width}×${probe.height}` : '—';
}

function statusCounts(sessions: StoredSession[], probes: ReadonlyMap<string, SessionProbe>) {
  const states = sessions.map((session) =>
    sessionState(probes.get(session.id), !!session.engineUrl),
  );
  return {
    all: sessions.length,
    reachable: states.filter(({ tone }) => tone === 'ok').length,
    busy: states.filter(({ tone }) => tone === 'warn').length,
    offline: states.filter(({ tone }) => tone === 'bad').length,
  };
}

function card(
  session: StoredSession,
  probe: SessionProbe | undefined,
  selected: boolean,
  grant?: GrantRecord,
): string {
  const { tone, label } = sessionState(probe, !!session.engineUrl);
  const offline = tone === 'bad';
  const minutesLeft = grant && remainingMinutes(grant);
  const action = offline ? tr('重试探测') : tr('进入观看');
  return `<li><div role="option" tabindex="0" class="card${offline ? ' is-unreachable' : ''}"
      data-session="${esc(session.id)}" aria-selected="${selected}">
      <span class="thumb">${icon('monitor')}<span class="dot dot--${tone}"></span></span>
      <span class="card__body">
        <span class="card__top"><span class="card__name">${esc(session.label)}</span>
          <span class="pill pill--${tone}"><span class="dot dot--${tone}"></span>${label}</span></span>
        <span class="card__metrics num"><span class="m-res">${resolution(probe)}</span>
          <span>—<i> fps</i></span><span>${probe?.latencyMs ?? '—'}<i> ms</i></span></span>
        ${minutesLeft ? `<span class="card__badges"><span class="badge badge--grant" data-tip="${tr('授权剩 {n} 分钟', { n: minutesLeft })}">${icon('key')}${tr('{n} 分', { n: minutesLeft })}</span></span>` : ''}
      </span>
      <span class="card__go"><button type="button" class="ibtn ibtn--soft" data-card-action="${offline ? 'probe' : 'open'}"
        data-tip="${action}" aria-label="${action}">${icon(offline ? 'refresh' : 'eye')}</button></span>
    </div></li>`;
}

interface DashboardData {
  sessions: StoredSession[];
  probes: ReadonlyMap<string, SessionProbe>;
  soonestGrant: ReadonlyMap<string, GrantRecord>;
  selected: string | null;
  filter: Filter;
  query: string;
  loading: boolean;
}

function remainingMinutes(grant: GrantRecord): number {
  return Math.max(0, Math.ceil((grant.expiresAt - Date.now()) / 60_000));
}

function attentionItems(data: DashboardData) {
  return data.sessions.flatMap((session) => {
    const probe = data.probes.get(session.id);
    const grant = data.soonestGrant.get(session.id);
    const minutes = grant ? remainingMinutes(grant) : 0;
    const offline = sessionState(probe, !!session.engineUrl).tone === 'bad';
    const id = esc(session.id);
    const name = esc(session.label);
    const entries = [];
    if (offline)
      entries.push(`<li class="att">
      <span class="att__ic att__ic--bad">${icon('unplug')}</span>
      <span class="att__text"><b>${name}</b><small>${probeMessage(probe?.reason)}</small></span>
      <button type="button" class="btn btn--sm btn--primary" data-retry-session="${id}">${icon('refresh')}${tr('重试探测')}</button>
    </li>`);
    if (minutes > 0 && minutes <= 10)
      entries.push(`<li class="att">
      <span class="att__ic att__ic--warn">${icon('clock')}</span>
      <span class="att__text"><b>${name}</b><small>${tr('授权还剩 {n} 分钟', { n: minutes })}</small></span>
      <button type="button" class="btn btn--sm btn--primary" data-renew-session="${id}">${icon('key')}${tr('续签')}</button>
    </li>`);
    return entries;
  });
}

// Probe completions re-render the dashboard constantly; rewriting the
// list DOM when nothing changed churns style recalc and can swallow a
// tap mid-gesture. Cache the last HTML per element and skip no-op writes.
const htmlCache = new WeakMap<HTMLElement, string>();
function setHtml(element: HTMLElement, html: string): void {
  if (htmlCache.get(element) === html) return;
  htmlCache.set(element, html);
  element.innerHTML = html;
}

export function renderDashboard(root: HTMLElement, data: DashboardData): void {
  const { sessions, probes, selected, filter, query, loading } = data;
  find(root, '#app').dataset.state = loading ? 'loading' : sessions.length ? 'data' : 'empty';
  const counts = statusCounts(sessions, probes);
  const attention = attentionItems(data);
  const badges = all(root, '.stats[data-frame~="data"] .num');
  for (const [index, count] of [counts.all, counts.reachable, attention.length].entries()) {
    badges[index]!.textContent = String(count);
  }
  find(root, '.tabbar__badge').textContent = String(attention.length);
  for (const button of all(root, '[data-filter]')) {
    const key = button.dataset.filter as Filter;
    find(button, '.tab__n').textContent = String(counts[key]);
    button.setAttribute('aria-pressed', String(key === filter));
  }
  const needle = query.trim().toLocaleLowerCase();
  const colorForFilter = { all: '', reachable: 'ok', busy: 'warn', offline: 'bad' }[filter];
  const rows = sessions.filter((session) => {
    const tone = sessionState(probes.get(session.id), !!session.engineUrl).tone;
    return (
      (!colorForFilter || tone === colorForFilter) &&
      `${session.label} ${session.engineUrl || location.host}`.toLocaleLowerCase().includes(needle)
    );
  });
  setHtml(
    find(root, '[role=listbox]'),
    rows
      .map((session) =>
        card(
          session,
          probes.get(session.id),
          session.id === selected,
          data.soonestGrant.get(session.id),
        ),
      )
      .join(''),
  );
  find(root, '[data-no-results]').hidden = loading || !sessions.length || !!rows.length;
  find(root, '[data-attention-title]').textContent = attention.length
    ? tr('有 {n} 件事要你看一下', { n: attention.length })
    : tr('暂无需要处理的会话');
  setHtml(find(root, '.attention-zone__list'), attention.join(''));
}
