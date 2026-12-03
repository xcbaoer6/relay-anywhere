import { PointerPosition } from '../../core/input/pointer-position.js';
import { ViewerSession } from '../../core/session/viewer-session.js';
import { initialState, type MachineState } from '../../core/session/session-machine.js';
import type { FrameDecoder } from '../../ports/frame-decoder.js';
import type { HostTransport, SessionRef } from '../../ports/host-transport.js';
import type { KeyPreferences } from '../../ports/key-preferences.js';
import type { ThemePreference } from '../../ports/theme-preference.js';
import { all, bindPopovers, bindTabs, define, find } from '../shared/dom.js';
import symbols from '../shared/symbols.html?raw';
import { bindTheme } from '../shared/theme.js';
import { ViewerControls } from './viewer-controls.js';
import { ViewerInputController } from './viewer-input.js';
import { ViewerJoystick } from './viewer-joystick.js';
import { ViewerStage } from './viewer-stage.js';
import shell from './viewer.html?raw';
import inputControls from './input-controls.html?raw';

export interface ViewerDeps {
  host: HostTransport;
  session: SessionRef;
  title: string;
  theme: ThemePreference;
  keys: KeyPreferences;
  createDecoder(canvas: HTMLCanvasElement): FrameDecoder | null;
}

export class ViewerApp extends HTMLElement {
  private session: ViewerSession | null = null;
  private input!: ViewerInputController;
  private controls!: ViewerControls;
  private stage!: ViewerStage;
  private joystick!: ViewerJoystick;
  /** Shared pointer position: stage gestures and the joystick both write
   * here (core state); the stage overlay renders it from here. */
  private pointer = new PointerPosition();
  private viewer!: HTMLElement;
  private idleTimer = 0;
  private metricsTimer = 0;
  private lastStats = { at: 0, count: 0 };
  private lifecycle = new AbortController();
  private resume = false;

  init(deps: ViewerDeps): void {
    this.innerHTML = symbols + shell.replace('<!-- input-controls -->', inputControls);
    this.viewer = find(this, '#viewer');
    const stage = find(this, 'ra-viewer-stage');
    if (!(stage instanceof ViewerStage)) throw new Error('Viewer stage is unavailable');
    this.stage = stage;
    find(this, '.viewer-topbar__name').textContent = deps.title;
    find(this, '[data-connecting-name]').textContent = deps.title;
    document.title = `relay-anywhere · ${deps.title}`;
    bindTheme(this, deps.theme);
    bindTabs(this);
    bindPopovers(this);
    this.input = new ViewerInputController({
      isHolding: () => this.session?.snapshot.status === 'controlling',
      getStream: () => this.session?.stream ?? null,
    });
    this.controls = new ViewerControls(this, deps.session, deps.host, this.input, deps.keys, () =>
      this.stage.focusStage(),
    );
    this.controls.update(false);
    this.stage.onGesture = (gesture) => {
      if (gesture.kind !== 'wheel' && gesture.x !== undefined && gesture.y !== undefined) {
        if (this.pointer.set(gesture.x, gesture.y, gesture.origin)) this.syncCursor();
      }
      this.input.gesture(gesture);
    };
    this.stage.onCancel = () => this.releaseInput();
    const joystick = find(this, 'ra-viewer-joystick');
    if (!(joystick instanceof ViewerJoystick)) throw new Error('Viewer joystick is unavailable');
    this.joystick = joystick;
    this.joystick.onMove = (dx, dy) => {
      if (this.pointer.translate(dx, dy, 'virtual')) this.syncCursor();
      this.input.gesture({ kind: 'move', ...this.pointer.position, origin: 'virtual', discrete: false });
    };
    this.joystick.onAction = (action) => {
      const { x, y } = this.pointer.position;
      const button = action === 'right-click' ? 3 : 1;
      this.input.gesture({ kind: 'down', button, x, y, origin: 'virtual', discrete: true });
      this.input.gesture({ kind: 'up', button, x, y, origin: 'virtual', discrete: true });
    };
    find(this, '[data-dismiss-rotate]').addEventListener('click', () => {
      find(this, '.rotate-hint').classList.add('is-dismissed');
    });
    this.bind();
    const decoder = deps.createDecoder(this.stage.canvas);
    if (!decoder) {
      this.renderState({ ...initialState, status: 'failed', failure: 'unsupported' });
      return;
    }
    this.session = new ViewerSession(deps.host, deps.session, decoder, {
      changed: (state) => this.renderState(state),
      releaseInput: () => this.releaseInput(),
      resetInput: () => {
        this.input.reset();
        this.controls.refreshStickyKeys();
      },
      cursor: (cursor) => {
        if (cursor) this.stage.setCursor(cursor);
        else this.stage.clearCursor();
      },
      clipboard: () => this.controls.clipboardChanged(),
    });
    this.session.dispatch({ type: 'connect' });
    this.startMetrics(deps);
  }

  disconnectedCallback(): void {
    this.releaseInput();
    this.session?.dispose();
    this.lifecycle.abort();
    clearInterval(this.metricsTimer);
    clearTimeout(this.idleTimer);
  }

  private bind(): void {
    for (const button of all(this, '[data-view-action]')) {
      const action = button.dataset.viewAction;
      if (action === 'take' || action === 'release' || action === 'connect') {
        button.addEventListener('click', () => this.session?.dispatch({ type: action }));
      } else if (action === 'disconnect') {
        button.addEventListener('click', () => {
          const popover = find(this, '#morePop');
          if (popover.matches(':popover-open')) popover.hidePopover();
          this.session?.dispatch({ type: 'userClose' });
        });
      } else if (action === 'fullscreen') {
        button.addEventListener('click', () => {
          const change = document.fullscreenElement
            ? document.exitFullscreen()
            : this.requestFullscreen();
          void change.catch(() => {
            button.setAttribute('aria-label', '浏览器当前无法进入全屏');
          });
        });
      }
    }
    for (const event of ['pointermove', 'pointerdown', 'keydown', 'click', 'focusin']) {
      this.addEventListener(event, this.wake, { passive: true });
    }
    for (const popover of all(this, '[popover]')) popover.addEventListener('toggle', this.wake);
    const signal = this.lifecycle.signal;
    window.addEventListener('blur', () => this.releaseInput(), { signal });
    window.addEventListener(
      'pagehide',
      (event) => {
        const status = this.session?.snapshot.status;
        this.resume =
          event.persisted &&
          (status === 'watching' || status === 'controlling' || status === 'connecting');
        if (this.resume || !event.persisted) this.session?.dispatch({ type: 'userClose' });
      },
      { signal },
    );
    window.addEventListener(
      'pageshow',
      (event) => {
        if (event.persisted && this.resume) this.session?.dispatch({ type: 'connect' });
        this.resume = false;
      },
      { signal },
    );
  }

  private readonly wake = () => {
    this.viewer.classList.remove('is-idle');
    clearTimeout(this.idleTimer);
    if (this.viewer.dataset.state !== 'view' && this.viewer.dataset.state !== 'control') return;
    this.idleTimer = window.setTimeout(() => {
      if (this.controls.hasOpenPanel || this.querySelector(':popover-open')) return;
      const active = document.activeElement;
      if (active instanceof HTMLElement && active.matches('.viewer-topbar :focus-visible')) return;
      this.viewer.classList.add('is-idle');
    }, 2000);
  };

  /** Push the shared pointer position to the stage's cursor overlay. */
  private syncCursor(): void {
    const { x, y } = this.pointer.position;
    this.stage.renderPointer(x, y, this.pointer.origin);
  }

  private releaseInput(): void {
    this.input?.releaseAll();
    this.controls?.refreshStickyKeys();
  }

  private renderState(state: MachineState): void {
    const frame = {
      idle: 'connecting',
      connecting: state.attempt ? 'reconnect' : 'connecting',
      watching: state.notice === 'taken' ? 'taken' : 'view',
      controlling: 'control',
      grantEnded: 'ended',
      failed: 'failed',
      closed: 'closed',
    }[state.status];
    this.viewer.dataset.state = frame;
    this.stage.canInput = state.status === 'controlling';
    this.joystick.enabled = state.status === 'controlling';
    this.stage.canvas.tabIndex = this.stage.canInput ? 0 : -1;
    this.controls.update(this.stage.canInput);
    if (frame === 'ended' || frame === 'closed' || frame === 'failed')
      this.controls.clearSensitiveState();
    const loading = find(this, '.dots');
    loading.textContent =
      state.mode === 'claim'
        ? '正在接管'
        : state.notice === 'releasing'
          ? '正在释放控制'
          : '正在连接';
    find(this, '[data-attempt]').textContent = `第 ${state.attempt} 次`;
    find(this, '[data-claim-feedback]').hidden =
      state.status !== 'watching' || state.notice !== 'claimFailed';
    find(this, '[data-stop-title]').textContent = frame === 'closed' ? '连接已断开' : '连接失败';
    find(this, '[data-stop-message]').textContent =
      state.failure === 'unsupported'
        ? '请使用支持 WebCodecs 的浏览器，并通过 HTTPS 或本机地址访问。'
        : state.failure === 'unauthorized'
          ? '令牌无效或会话权限不足。'
          : frame === 'closed'
            ? '重新连接后会先进入观看。'
            : '请检查会话和引擎连接后重试。';
    find<HTMLButtonElement>(this, '[data-view-action=connect]').hidden =
      state.failure === 'unsupported';
    this.wake();
  }

  private startMetrics(deps: ViewerDeps): void {
    const update = () => {
      const stats = this.session?.stats;
      if (!stats) return;
      const at = performance.now();
      const elapsed = at - this.lastStats.at;
      const fps =
        this.lastStats.at && stats.presented
          ? Math.round(((stats.presented - this.lastStats.count) * 1000) / elapsed)
          : null;
      this.lastStats = { at, count: stats.presented };
      find(this, '[data-metric=fps]').textContent = fps === null ? '—' : String(fps);
      find(this, '[data-metric=fps-detail]').textContent = fps === null ? '—' : `${fps} fps`;
      if (stats.width && stats.height)
        find(this, '[data-metric=resolution]').textContent = `${stats.width}×${stats.height}`;
    };
    update();
    this.metricsTimer = window.setInterval(update, 1000);
    let lastProbe = -Infinity;
    find(this, '#metricPop').addEventListener('toggle', (event) => {
      if (event.newState !== 'open' || performance.now() - lastProbe < 30_000) return;
      lastProbe = performance.now();
      void deps.host.probe(deps.session).then(({ latencyMs }) => {
        find(this, '[data-metric=latency]').textContent =
          latencyMs === undefined ? '—' : `${latencyMs} ms`;
      });
    });
  }
}

define('ra-viewer', ViewerApp);
