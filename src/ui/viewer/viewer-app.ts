// Composition root of the viewer: this file only wires components
// together (session, stage, controls, pads, mascot) and translates
// between their public callbacks. It exceeds 300 lines because every
// viewer component's wiring lives here by design — splitting it would
// scatter the composition across files without isolating any logic,
// since all behaviour lives in the components and in core.
import { PointerPosition } from '../../core/input/pointer-position.js';
import { ViewerSession } from '../../core/session/viewer-session.js';
import { initialState, type MachineState } from '../../core/session/session-machine.js';
import type { EnhancePreference } from '../../ports/enhance-preference.js';
import type { FrameDecoder } from '../../ports/frame-decoder.js';
import type { FrameEnhancer } from '../../ports/frame-enhancer.js';
import type { HostTransport, SessionRef } from '../../ports/host-transport.js';
import type { KeyPreferences } from '../../ports/key-preferences.js';
import type { ThemePreference } from '../../ports/theme-preference.js';
import { all, bindPopovers, bindTabs, define, find } from '../shared/dom.js';
import symbols from '../shared/symbols.html?raw';
import { bindTheme } from '../shared/theme.js';
import { chordById } from '../../core/input/key-chords.js';
import { STICKY_MODIFIERS } from '../../core/input/sticky-modifiers.js';
import { HID_KEYS } from '../../core/protocol/hid-keys.js';
import { ViewerControls } from './viewer-controls.js';
import { ViewerDpad } from './viewer-dpad.js';
import { ViewerEnhance } from './viewer-enhance.js';
import { ViewerInputController } from './viewer-input.js';
import { ViewerKeyLayer } from './key-layer.js';
import { ViewerMascot } from './viewer-mascot.js';
import { ViewerSkills } from './viewer-skills.js';
import { ViewerStage } from './viewer-stage.js';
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
  /** Resolves true only in Brave, where the SR tier renders black. */
  isBrave(): Promise<boolean>;
  createDecoder(canvas: HTMLCanvasElement): FrameDecoder | null;
  createEnhancer(): FrameEnhancer | null;
}

export class ViewerApp extends HTMLElement {
  private session: ViewerSession | null = null;
  private enhance: ViewerEnhance | null = null;
  /** Set once Brave detection resolves: the SR tier is disabled and
   * clamped to 'sharpen' there (it renders as a black frame). */
  private brave = false;
  private input!: ViewerInputController;
  private controls!: ViewerControls;
  private keyLayer!: ViewerKeyLayer;
  private stage!: ViewerStage;
  private dpad!: ViewerDpad;
  private skills!: ViewerSkills;
  private mascot: ViewerMascot | null = null;
  /** Corner-avatar recall: pins the mascot to the middle until the next
   * real operation (stage gesture, pad press, takeover). */
  private mascotPinned = false;
  private frame = 'connecting';
  private prevFrame = '';
  /** Collapsible bars: each bar is either shown or tucked into its
   * floating orb. The top bar starts shown; the input segment starts
   * tucked — its keyboard toggle on the left edge is all that shows
   * until tapped (owner's layout). The idle clock tucks both; an orb
   * tap summons its bar back as an overlay (marked in barSummoned)
   * until the idle clock, another orb tap, an Escape, or a tap on the
   * stage puts it away again. */
  private topbar!: HTMLElement;
  private controlBar!: HTMLElement;
  private readonly barCollapsed = { top: false, bottom: true };
  private readonly barSummoned = new Set<'top' | 'bottom'>();
  /** Shared pointer position: stage gestures and the touch pads both write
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
      this.mascotPinned = false;
      this.syncMascot();
      if (gesture.kind !== 'wheel' && gesture.x !== undefined && gesture.y !== undefined) {
        if (this.pointer.set(gesture.x, gesture.y, gesture.origin)) this.syncCursor();
      }
      this.input.gesture(gesture);
    };
    this.stage.onCancel = () => this.releaseInput();
    const dpad = find(this, 'ra-viewer-dpad');
    if (!(dpad instanceof ViewerDpad)) throw new Error('Viewer direction pad is unavailable');
    this.dpad = dpad;
    this.dpad.onMove = (dx, dy) => {
      this.mascotPinned = false;
      this.syncMascot();
      if (this.pointer.translate(dx, dy, 'virtual')) this.syncCursor();
      this.input.gesture({ kind: 'move', ...this.pointer.position, origin: 'virtual', discrete: false });
    };
    const pressButton = (button: 1 | 2 | 3, phase: 'down' | 'up') => {
      this.mascotPinned = false;
      this.syncMascot();
      const { x, y } = this.pointer.position;
      this.input.gesture({ kind: phase, button, x, y, origin: 'virtual', discrete: true });
    };
    this.dpad.onButton = pressButton;
    const skills = find(this, 'ra-viewer-skills');
    if (!(skills instanceof ViewerSkills)) throw new Error('Viewer skill cluster is unavailable');
    this.skills = skills;
    this.skills.onButton = pressButton;
    this.skills.onAction = (action) => {
      this.mascotPinned = false;
      this.syncMascot();
      if (action === 'right-click') {
        pressButton(3, 'down');
        pressButton(3, 'up');
        return;
      }
      // Double click: two real down/up pairs at the same spot, so the
      // remote OS synthesizes the double click itself.
      pressButton(1, 'down');
      pressButton(1, 'up');
      pressButton(1, 'down');
      pressButton(1, 'up');
    };
    this.skills.onKey = (chordId) => {
      this.mascotPinned = false;
      this.syncMascot();
      const chord = chordById(chordId);
      if (chord) this.input.chord(chord.codes);
    };
    const keyLayer = find(this, 'ra-key-layer');
    if (!(keyLayer instanceof ViewerKeyLayer)) throw new Error('Viewer key layer is unavailable');
    this.keyLayer = keyLayer;
    this.keyLayer.host = {
      pointerButton: (button, phase) => pressButton(button, phase),
      doubleClick: () => {
        pressButton(1, 'down');
        pressButton(1, 'up');
        pressButton(1, 'down');
        pressButton(1, 'up');
      },
      wheel: (steps) => {
        this.mascotPinned = false;
        this.syncMascot();
        this.input.gesture({
          kind: 'wheel',
          axis: 'vertical',
          deltaSteps: steps,
          ...this.pointer.position,
          origin: 'virtual',
          discrete: true,
        });
      },
      chord: (codes) => {
        this.mascotPinned = false;
        this.syncMascot();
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
    };
    // One sticky-change fan-out: the mobile bar and the key layer both
    // render the same core sticky state.
    this.input.onStickyChange = () => {
      this.controls.refreshStickyKeys();
      this.keyLayer.refreshModifiers();
    };
    for (const button of all<HTMLButtonElement>(this, '[data-edge-key]')) {
      button.addEventListener('click', () => {
        const chord = chordById(button.dataset.edgeKey!);
        if (chord) this.input.chord(chord.codes);
        this.stage.focusStage();
      });
    }
    const mascot = find(this, 'ra-viewer-mascot');
    if (!(mascot instanceof ViewerMascot)) throw new Error('Viewer mascot is unavailable');
    this.mascot = mascot;
    this.mascot.onRecall = () => {
      if (this.frame !== 'view') return;
      this.mascotPinned = true;
      this.syncMascot();
    };
    find(this, '[data-dismiss-rotate]').addEventListener('click', () => {
      find(this, '.rotate-hint').classList.add('is-dismissed');
    });
    this.topbar = find(this, '.viewer-topbar');
    this.controlBar = find(this, '.control-bar');
    for (const orb of all<HTMLButtonElement>(this, '[data-orb]')) {
      orb.addEventListener('click', () =>
        this.toggleOrb(orb.dataset.orb as 'top' | 'bottom'),
      );
    }
    this.applyBars();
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
      void deps.isBrave().then(
        (brave) => {
          if (!brave) return;
          this.brave = true;
          this.enhance?.clampSrToSharpen();
          this.syncEnhanceMenu();
        },
        () => {
          // Detection is best-effort: standard behaviour stands.
        },
      );
    }
    this.startMetrics(deps);
  }

  disconnectedCallback(): void {
    this.releaseInput();
    this.enhance?.dispose();
    this.session?.dispose();
    this.lifecycle.abort();
    clearInterval(this.metricsTimer);
    clearTimeout(this.idleTimer);
  }

  /** Reflect the enhance controller's state into the "more" menu:
   * the checked tier and, when the SR engine cannot run here, why. */
  private syncEnhanceMenu(): void {
    if (!this.enhance) return;
    for (const item of all<HTMLElement>(this, '[data-enhance-tier]')) {
      item.setAttribute('aria-checked', String(item.dataset.enhanceTier === this.enhance.tier));
      if (item.dataset.enhanceTier === 'sr') {
        (item as HTMLButtonElement).disabled = this.brave;
      }
    }
    const note = find<HTMLElement>(this, '[data-enhance-note]');
    let noteText: string | null = null;
    if (this.brave) {
      noteText = '「超分」在 Brave 下不可用。';
    } else if (!this.enhance.srAvailable && this.enhance.srUnavailableReason) {
      noteText = `超分不可用：${this.enhance.srUnavailableReason}。已自动使用「清晰」。`;
    }
    note.hidden = noteText === null;
    if (noteText) note.textContent = noteText;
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
    // Discrete actions (not hover) end a corner-avatar recall: the next
    // deliberate touch counts as operating, so the mascot tucks away.
    // The badge's own events are stopped inside the component and never
    // reach these listeners.
    for (const event of ['pointerdown', 'keydown', 'click']) {
      this.addEventListener(event, this.unpinMascot, { passive: true });
    }
    for (const popover of all(this, '[popover]')) popover.addEventListener('toggle', this.wake);
    // A stage tap while a bar is summoned puts the bar away instead of
    // reaching the remote: capture-phase, so the stage never sees it.
    this.addEventListener(
      'pointerdown',
      (event) => {
        if (!this.barSummoned.size) return;
        if (this.stage.contains(event.target as Node)) {
          this.collapseSummoned();
          event.stopPropagation();
          event.preventDefault();
        }
      },
      { capture: true },
    );
    this.addEventListener(
      'keydown',
      (event) => {
        if (event.key === 'Escape' && this.barSummoned.size) {
          this.collapseSummoned();
          event.stopPropagation();
        }
      },
      { capture: true },
    );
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
        const landscape = window.innerWidth >= window.innerHeight;
        if (landscape === lastLandscape) return;
        lastLandscape = landscape;
        this.resetDisplayState();
      }, 160);
    };
    window.addEventListener('resize', onFlipCandidate, { signal });
    screen.orientation?.addEventListener('change', onFlipCandidate, { signal });
  }

  /** Bars stay up long enough for a thumb to cross the whole screen and
   * tap the far bar (field feedback: at 2 s they vanished mid-reach).
   * Every pointer/key event in the app — toolbar touches included —
   * re-arms this timer via wake(). */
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
      this.collapseAllBars();
      this.syncMascot();
    }, ViewerApp.IDLE_HIDE_MS);
  };

  private applyBars(): void {
    const apply = (which: 'top' | 'bottom', bar: HTMLElement) => {
      bar.classList.toggle('is-orb', this.barCollapsed[which]);
      this.viewer.dataset[which === 'top' ? 'orbTop' : 'orbBottom'] = this.barCollapsed[which]
        ? 'shown'
        : this.barSummoned.has(which)
          ? 'open'
          : 'hidden';
    };
    apply('top', this.topbar);
    apply('bottom', this.controlBar);
  }

  private toggleOrb(which: 'top' | 'bottom'): void {
    if (this.barCollapsed[which]) {
      this.barCollapsed[which] = false;
      this.barSummoned.add(which);
    } else if (this.barSummoned.has(which)) {
      this.barSummoned.delete(which);
      this.barCollapsed[which] = true;
    } else return;
    this.applyBars();
    this.wake();
  }

  private collapseSummoned(): void {
    for (const which of this.barSummoned) this.barCollapsed[which] = true;
    this.barSummoned.clear();
    this.applyBars();
  }

  private collapseAllBars(): void {
    this.barCollapsed.top = true;
    this.barCollapsed.bottom = true;
    this.barSummoned.clear();
    this.applyBars();
  }

  /** The initial bar state: top bar shown, the input segment tucked
   * behind its left-edge keyboard toggle. */
  private resetBars(): void {
    this.barCollapsed.top = false;
    this.barCollapsed.bottom = true;
    this.barSummoned.clear();
    this.applyBars();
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
    this.syncMascot();
    this.wake();
  }

  private readonly unpinMascot = () => {
    if (!this.mascotPinned) return;
    this.mascotPinned = false;
    this.syncMascot();
  };

  /** The mascot belongs in the middle only while the session is
   * connected, not taken over, and untouched (the same idle clock that
   * hides the bars) — or while a corner-avatar recall pins it there.
   * Every other moment it stays tucked in the corner. */
  private syncMascot(): void {
    if (!this.mascot) return;
    const centered =
      this.frame === 'view' &&
      (this.mascotPinned || this.viewer.classList.contains('is-idle'));
    this.mascot.mode = centered ? 'center' : 'corner';
  }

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
    this.frame = frame;
    if (frame !== 'view') this.mascotPinned = false;
    this.viewer.dataset.state = frame;
    this.stage.canInput = state.status === 'controlling';
    this.stage.panEnabled = frame === 'view' || frame === 'control' || frame === 'taken';
    if (
      (frame === 'view' || frame === 'control') &&
      this.prevFrame !== 'view' &&
      this.prevFrame !== 'control'
    )
      this.resetBars();
    this.prevFrame = frame;
    this.dpad.enabled = state.status === 'controlling';
    this.skills.enabled = state.status === 'controlling';
    this.stage.canvas.tabIndex = this.stage.canInput ? 0 : -1;
    this.controls.update(this.stage.canInput);
    if (frame === 'ended' || frame === 'closed' || frame === 'failed') {
      this.controls.clearSensitiveState();
      this.keyLayer.closeCard();
    }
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
