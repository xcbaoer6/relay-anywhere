// Composition root of the viewer: this file only wires components
// together (session, stage, controls, key layer, mascot) and translates
// between their public callbacks. It exceeds 300 lines because every
// viewer component's wiring lives here by design — splitting it would
// scatter the composition across files without isolating any logic,
// since all behaviour lives in the components and in core.
import { PointerPosition } from '../../core/input/pointer-position.js';
import { ViewerSession } from '../../core/session/viewer-session.js';
import { initialState, type MachineState } from '../../core/session/session-machine.js';
import type { EnhancePreference } from '../../ports/enhance-preference.js';
import type { FileTransfer } from '../../ports/file-transfer.js';
import type { FrameDecoder } from '../../ports/frame-decoder.js';
import type { FrameEnhancer } from '../../ports/frame-enhancer.js';
import type { HostTransport, SessionRef } from '../../ports/host-transport.js';
import type { KeyPreferences } from '../../ports/key-preferences.js';
import type { ThemePreference } from '../../ports/theme-preference.js';
import { all, bindPopovers, bindTabs, define, find } from '../shared/dom.js';
import { I18n, tr } from '../shared/i18n.js';
import { bindLanguageMenu, renderLanguageMenu } from '../shared/language-menu.js';
import symbols from '../shared/symbols.html?raw';
import { bindTheme } from '../shared/theme.js';
import { STICKY_MODIFIERS } from '../../core/input/sticky-modifiers.js';
import { HID_KEYS } from '../../core/protocol/hid-keys.js';
import { ViewerControls } from './viewer-controls.js';
import { ViewerEnhance } from './viewer-enhance.js';
import { ViewerFiles } from './viewer-files.js';
import { ViewerFullscreen } from './viewer-fullscreen.js';
import { ViewerInputController } from './viewer-input.js';
import { ViewerKeyLayer } from './key-layer.js';
import { ViewerMascot } from './viewer-mascot.js';
import { ViewerRelay } from './viewer-relay.js';
import { ViewerStage } from './viewer-stage.js';
import { TopbarBall } from './topbar-ball.js';
import shell from './viewer.html?raw';
import inputControls from './input-controls.html?raw';

const MODIFIER_LABELS: ReadonlyMap<number, string> = new Map([
  [HID_KEYS.ControlLeft!, 'Ctrl'],
  [HID_KEYS.AltLeft!, 'Alt'],
  [HID_KEYS.ShiftLeft!, 'Shift'],
  [HID_KEYS.MetaLeft!, 'Win'],
]);

export interface ViewerDeps {
  host: HostTransport;
  session: SessionRef;
  title: string;
  theme: ThemePreference;
  keys: KeyPreferences;
  enhance: EnhancePreference;
  i18n: I18n;
  fileTransfer: FileTransfer;
  createDecoder(canvas: HTMLCanvasElement): FrameDecoder | null;
  createEnhancer(): FrameEnhancer | null;
}

export class ViewerApp extends HTMLElement {
  private session: ViewerSession | null = null;
  private relay: ViewerRelay | null = null;
  private enhance: ViewerEnhance | null = null;
  private fullscreen: ViewerFullscreen | null = null;
  private i18n: I18n | null = null;
  private input!: ViewerInputController;
  private controls!: ViewerControls;
  private keyLayer!: ViewerKeyLayer;
  private stage!: ViewerStage;
  private stageEl!: HTMLElement;
  private mascot: ViewerMascot | null = null;
  private frame = 'connecting';
  private prevFrame = '';
  /** The top bar is either expanded or collapsed into its ball. It
   * starts expanded; the moment the user operates (a touch on the
   * picture or the deck) it collapses into the ball, a tap on the
   * ball expands it again, and the next operation collapses it once
   * more. The idle clock no longer touches the bar — it only drives
   * the mascot and the banner offset. */
  private topbar!: HTMLElement;
  private ball!: TopbarBall;
  private barBalled = false;
  /** Shared pointer position: stage gestures and the touch pads both write
   * here (core state); the stage overlay renders it from here. */
  private pointer = new PointerPosition();
  /** Whether the stage overlay currently shows the remote pointer;
   *  stream teardown only takes the overlay down when it does, so a
   *  parked local virtual cursor survives a reconnect. */
  private remotePointerShown = false;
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
    this.stageEl = find(this, '.stage');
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
    this.relay = new ViewerRelay(this, deps.session, deps.host);
    new ViewerFiles(this, this.stageEl, deps.session, deps.host, deps.fileTransfer, () =>
      this.session?.snapshot.status === 'controlling',
    );
    this.fullscreen = new ViewerFullscreen(
      this,
      this.viewer,
      find<HTMLButtonElement>(this, '[data-view-action=fullscreen]'),
      find<HTMLButtonElement>(this, '[data-view-action=landscape]'),
      () => {
        this.stage.resetView();
        this.syncLayoutMode();
      },
      (rotated) => {
        this.stage.rotated90 = rotated;
        this.syncLayoutMode();
      },
    );
    this.i18n = deps.i18n;
    bindLanguageMenu(find(this, '[data-lang-menu]'), deps.i18n, () => {
      const popover = find(this, '#morePop');
      if (popover.matches(':popover-open')) popover.hidePopover();
    });
    deps.i18n.onChange(() => {
      renderLanguageMenu(find(this, '[data-lang-menu]'), deps.i18n);
      if (this.session) this.renderState(this.session.snapshot);
      this.stage.refreshLabels();
      this.fullscreen?.sync();
      this.syncEnhanceMenu();
    });
    this.stage.onGesture = (gesture) => {
      if (gesture.kind !== 'wheel' && gesture.x !== undefined && gesture.y !== undefined) {
        if (this.pointer.set(gesture.x, gesture.y, gesture.origin)) this.syncCursor();
      }
      this.input.gesture(gesture);
    };
    this.stage.onCancel = () => {
      this.releaseInput();
    };
    const pressButton = (button: 1 | 2 | 3, phase: 'down' | 'up') => {
      const { x, y } = this.pointer.position;
      this.input.gesture({ kind: phase, button, x, y, origin: 'virtual', discrete: true });
    };
    const keyLayer = find(this, 'ra-key-layer');
    if (!(keyLayer instanceof ViewerKeyLayer)) throw new Error('Viewer key layer is unavailable');
    this.keyLayer = keyLayer;
    this.keyLayer.host = {
      pointerButton: (button, phase) => pressButton(button, phase),
      click: () => {
        pressButton(1, 'down');
        pressButton(1, 'up');
      },
      rightClick: () => {
        pressButton(3, 'down');
        pressButton(3, 'up');
      },
      pointerGlide: (dx, dy) => {
        if (this.pointer.translate(dx, dy, 'virtual')) this.syncCursor();
        this.input.gesture({ kind: 'move', ...this.pointer.position, origin: 'virtual', discrete: false });
      },
      doubleClick: () => {
        pressButton(1, 'down');
        pressButton(1, 'up');
        pressButton(1, 'down');
        pressButton(1, 'up');
      },
      wheel: (axis, steps) => {
        this.input.gesture({
          kind: 'wheel',
          axis,
          deltaSteps: steps,
          ...this.pointer.position,
          origin: 'virtual',
          discrete: true,
        });
      },
      chord: (codes) => {
        this.input.chord(codes);
      },
      toggleModifier: (code) => this.input.toggleSticky(code),
      releaseModifiers: () => this.input.releaseSticky(),
      modifierStates: () =>
        STICKY_MODIFIERS.map((code) => ({
          code,
          label: MODIFIER_LABELS.get(code) ?? '',
          state: this.input.stickyState(code),
        })),
      openKeyboard: () => this.controls.openTextPanel(),
      stageBox: () => {
        const rect = this.stageEl.getBoundingClientRect();
        return {
          width: this.stageEl.clientWidth || rect.width,
          height: this.stageEl.clientHeight || rect.height,
        };
      },
    };
    this.syncLayoutMode();
    // Sticky changes render in exactly one place: the key layer.
    this.input.onStickyChange = () => {
      this.keyLayer.refreshModifiers();
    };
    const mascot = find(this, 'ra-viewer-mascot');
    if (!(mascot instanceof ViewerMascot)) throw new Error('Viewer mascot is unavailable');
    this.mascot = mascot;
    this.topbar = find(this, '.viewer-topbar');
    const ball = find(this, 'ra-topbar-ball');
    if (!(ball instanceof TopbarBall)) throw new Error('Top bar ball is unavailable');
    this.ball = ball;
    this.ball.onTap = () => this.setBalled(false);
    this.applyBarState();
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
      },
      cursor: (cursor) => {
        if (cursor) this.stage.setCursor(cursor);
        else this.stage.clearCursor();
      },
      cursorPosition: (position) => {
        // Drawn straight on the stage, never written into the shared
        // local pointer: someone else steering must not move where
        // this viewer's own next click lands. A local placement
        // re-renders with its own origin and takes the overlay back.
        if (position) {
          this.remotePointerShown = true;
          this.stage.renderPointer(position.x, position.y, 'remote');
        } else if (this.remotePointerShown) {
          this.remotePointerShown = false;
          this.stage.renderPointer(0, 0, 'real');
        }
      },
      clipboard: () => this.controls.clipboardChanged(),
    });
    // Learn the host platform once from the engine's own report so the
    // shortcut card sends (and labels) that platform's combos. probe()
    // resolves with reachable:false when the engine cannot be asked;
    // the key layer then keeps its Ctrl-based fallback.
    void deps.host.probe(deps.session).then((probe) => {
      if (probe.platform) this.keyLayer.setPlatform(probe.platform);
    });
    this.session.dispatch({ type: 'connect' });
    const enhancer = deps.createEnhancer();
    if (enhancer) {
      this.enhance = new ViewerEnhance(enhancer, this.stage, deps.enhance, {
        presented: () => this.session?.stats.presented ?? 0,
        active: () => this.frame === 'view' || this.frame === 'control' || this.frame === 'taken',
        onStatus: (text) => {
          find(this, '[data-metric=quality]').textContent = text;
        },
        onTierChanged: () => this.syncEnhanceMenu(),
      });
      this.enhance.start();
      this.syncEnhanceMenu();
    }
    this.startMetrics(deps);
  }

  disconnectedCallback(): void {
    this.releaseInput();
    this.fullscreen?.dispose();
    this.relay?.dispose();
    this.enhance?.dispose();
    this.session?.dispose();
    this.lifecycle.abort();
    clearInterval(this.metricsTimer);
    clearTimeout(this.idleTimer);
  }

  /** Reflect the enhance controller's state into the "more" menu:
   * only 流畅 is offered (owner decision 2026-12-04), so the higher
   * tiers stay visible but disabled in every browser. The entries are
   * kept so the tiers can be re-enabled later without re-adding them. */
  private syncEnhanceMenu(): void {
    if (!this.enhance) return;
    for (const item of all<HTMLElement>(this, '[data-enhance-tier]')) {
      item.setAttribute('aria-checked', String(item.dataset.enhanceTier === this.enhance.tier));
      (item as HTMLButtonElement).disabled = item.dataset.enhanceTier !== 'off';
    }
    const note = find<HTMLElement>(this, '[data-enhance-note]');
    note.hidden = false;
    note.textContent = tr('「清晰」「超分」暂不可用，目前只有「流畅」。');
  }

  private bind(): void {
    for (const item of all<HTMLElement>(this, '[data-enhance-tier]')) {
      item.addEventListener('click', () => {
        const tier = item.dataset.enhanceTier;
        if (tier === 'off' || tier === 'sharpen' || tier === 'sr') this.enhance?.setTier(tier);
        const popover = find(this, '#morePop');
        if (popover.matches(':popover-open')) popover.hidePopover();
      });
    }
    find(this, '#morePop').addEventListener('toggle', () => this.syncEnhanceMenu());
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
      }
    }
    for (const event of ['pointermove', 'pointerdown', 'keydown', 'click', 'focusin']) {
      this.addEventListener(event, this.wake, { passive: true });
    }
    // Operating means touching the picture or the deck: the first
    // such touch collapses the top bar into its ball. Touches on the
    // bar itself (and on the ball) are not operations — the bar's own
    // controls must stay usable while it is up, and the ball's tap is
    // what brings the bar back.
    const ballOnOperate = () => this.setBalled(true);
    const signal = this.lifecycle.signal;
    this.stageEl.addEventListener('pointerdown', ballOnOperate, { signal });
    this.stageEl.addEventListener('keydown', ballOnOperate, { signal });
    find(this, '.deck').addEventListener('pointerdown', ballOnOperate, { signal });
    for (const popover of all(this, '[popover]')) popover.addEventListener('toggle', this.wake);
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
    // Rotation invalidates every piece of pre-rotation geometry: the
    // pan offset is in old coordinates and summoned bars and panels
    // hang where the old layout left them. Only an aspect flip counts
    // (keyboards and browser chrome merely resize), and it restores
    // the initial display state wholesale.
    let lastLandscape = window.innerWidth >= window.innerHeight;
    let flipTimer = 0;
    const onFlipCandidate = () => {
      window.clearTimeout(flipTimer);
      flipTimer = window.setTimeout(() => {
        this.syncLayoutMode();
        const landscape = window.innerWidth >= window.innerHeight;
        if (landscape === lastLandscape) return;
        lastLandscape = landscape;
        this.resetDisplayState();
      }, 160);
    };
    window.addEventListener('resize', onFlipCandidate, { signal });
    screen.orientation?.addEventListener('change', onFlipCandidate, { signal });
  }

  /** The idle clock drives only the mascot and the banner offset
   * (via is-idle); it never touches the top bar anymore — the bar's
   * collapsed/expanded state belongs to the operation/ball cycle in
   * setBalled(). Every pointer/key event in the app re-arms this
   * timer via wake(). */
  private static readonly IDLE_HIDE_MS = 5000;

  private readonly wake = () => {
    this.viewer.classList.remove('is-idle');
    this.syncMascot();
    clearTimeout(this.idleTimer);
    if (this.viewer.dataset.state !== 'view' && this.viewer.dataset.state !== 'control') return;
    this.idleTimer = window.setTimeout(() => {
      if (this.controls.hasOpenPanel || this.querySelector(':popover-open')) return;
      const active = document.activeElement;
      if (active instanceof HTMLElement && active.matches('.viewer-topbar :focus-visible')) return;
      this.viewer.classList.add('is-idle');
      this.syncMascot();
    }, ViewerApp.IDLE_HIDE_MS);
  };

  private applyBarState(): void {
    this.topbar.classList.toggle('is-balled', this.barBalled);
    this.ball.hidden = !this.barBalled;
  }

  /** Collapse the bar into its ball (operating) or expand it back
   * (ball tap). Collapsing only happens while a session is on screen
   * — the ball never floats over the connecting/ended overlays. */
  private setBalled(balled: boolean): void {
    if (balled && this.frame !== 'view' && this.frame !== 'control' && this.frame !== 'taken')
      return;
    if (this.barBalled === balled) return;
    this.barBalled = balled;
    this.applyBarState();
  }

  /** The initial bar state: expanded, ball hidden. */
  private resetBars(): void {
    this.barBalled = false;
    this.applyBarState();
  }

  /** Restore the initial display state after an orientation flip:
   * the frame refits centred (CSS does the fitting; the pan offset
   * and any in-flight pan are dropped), panels close, and the bars
   * return to their default states and anchors. */
  private resetDisplayState(): void {
    this.stage.resetView();
    this.controls.closePanels();
    this.keyLayer.closeCard();
    this.resetBars();
    this.ball.reset();
    this.syncMascot();
    this.wake();
  }

  /** The mascot belongs in the middle only while the session is
   * connected, not taken over, and untouched (the idle clock).
   * Every other moment it is hidden outright — there is no parked
   * corner badge, so nothing of it covers the picture while the
   * user works. */
  private syncMascot(): void {
    if (!this.mascot) return;
    const centered =
      this.frame === 'view' && this.viewer.classList.contains('is-idle');
    this.mascot.mode = centered ? 'center' : 'hidden';
  }

  /** Push the shared pointer position to the stage's cursor overlay. */
  private syncCursor(): void {
    const { x, y } = this.pointer.position;
    this.remotePointerShown = false;
    this.stage.renderPointer(x, y, this.pointer.origin);
  }

  /** Derive the deck layout mode from the viewport (mirrors the
   * breakpoints in deck.css: the device fills the window, so window
   * dimensions stand in for the container's) and report it. */
  private syncLayoutMode(): void {
    const coarse = window.matchMedia('(pointer: coarse)').matches;
    const width = this.viewer.clientWidth || window.innerWidth;
    const height = this.viewer.clientHeight || window.innerHeight;
    const mode = !coarse
      ? 'overlay'
      : width <= 767 && height >= width
        ? 'portrait'
        : height <= 480 && width > height
          ? 'landscape'
          : 'overlay';
    this.keyLayer?.setLayoutMode(mode);
  }

  private releaseInput(): void {
    this.input?.releaseAll();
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
    this.frame = frame;
    this.viewer.dataset.state = frame;
    // The ball belongs to live sessions only: any other frame (the
    // connecting / ended / failed overlays) gets the full bar back.
    if (frame !== 'view' && frame !== 'control' && frame !== 'taken' && this.barBalled) {
      this.barBalled = false;
      this.applyBarState();
    }
    this.stage.canInput = state.status === 'controlling';
    this.stage.panEnabled = frame === 'view' || frame === 'control' || frame === 'taken';
    if (
      (frame === 'view' || frame === 'control') &&
      this.prevFrame !== 'view' &&
      this.prevFrame !== 'control'
    )
      this.resetBars();
    const tookControl = frame === 'control' && this.prevFrame !== 'control';
    this.prevFrame = frame;
    this.stage.canvas.tabIndex = this.stage.canInput ? 0 : -1;
    this.controls.update(this.stage.canInput);
    // The take button just disappeared; without this, keys go nowhere
    // until the user clicks the picture. An open panel keeps its focus.
    if (tookControl && !this.controls.hasOpenPanel) this.stage.focusStage();
    if (frame === 'ended' || frame === 'closed' || frame === 'failed') {
      this.controls.clearSensitiveState();
      this.relay?.dispose();
      this.keyLayer.closeCard();
    }
    const loading = find(this, '.dots');
    loading.textContent =
      state.mode === 'claim'
        ? tr('正在接管')
        : state.notice === 'releasing'
          ? tr('正在释放控制')
          : tr('正在连接');
    find(this, '[data-attempt]').textContent = tr('第 {n} 次', { n: state.attempt });
    find(this, '[data-claim-feedback]').hidden =
      state.status !== 'watching' || state.notice !== 'claimFailed';
    find(this, '[data-stop-title]').textContent =
      frame === 'closed' ? tr('连接已断开') : tr('连接失败');
    find(this, '[data-stop-message]').textContent =
      state.failure === 'unsupported'
        ? tr('请使用支持 WebCodecs 的浏览器，并通过 HTTPS 或本机地址访问。')
        : state.failure === 'unauthorized'
          ? tr('令牌无效或会话权限不足。')
          : frame === 'closed'
            ? tr('重新连接后会先进入观看。')
            : tr('请检查会话和引擎连接后重试。');
    find<HTMLButtonElement>(this, '[data-view-action=connect]').hidden =
      state.failure === 'unsupported';
    this.i18n?.applyTo(this);
    this.stage.refreshLabels();
    this.fullscreen?.sync();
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
      if (stats.codecKind) {
        const label = stats.codecKind === 'hevc' ? 'HEVC' : 'H.264';
        find(this, '[data-metric=codec]').textContent = stats.codecString
          ? `${label} · ${stats.codecString}`
          : label;
      }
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
