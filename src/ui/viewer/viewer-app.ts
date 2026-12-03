// Viewer composition root: entry resolution is done by viewer-main; this
// component wires stage + pipeline + transport + input mapper + machine,
// owns the flush loop, stats loop, chrome auto-hide and lifecycle rules.
import { define } from '../shared/dom.js';
import { WebCodecsDecoder } from '../../adapters/browser/webcodecs-decoder.js';
import { FramePipeline } from '../../core/frames/frame-pipeline.js';
import {
  transition, canTakeOver, type MachineState, initialState, type SessionEffect,
} from '../../core/session/session-machine.js';
import { backoffDelayMs } from '../../core/session/reconnect.js';
import type { SessionRef, StreamHandle, StreamMode } from '../../ports/host-transport.js';
import type { ScreenRelayHost } from '../../adapters/screen-relay/screen-relay-host.js';
import './viewer-stage.js';
import './viewer-topbar.js';
import './control-bar.js';
import './text-sheet.js';
import './state-banner.js';
import './stats-panel.js';
import type { Gesture } from './viewer-stage.js';
import { ViewerChrome } from './viewer-chrome.js';
import { ViewerInputController } from './viewer-input.js';

export interface ViewerDeps {
  host: ScreenRelayHost;
  session: SessionRef;
  title: string;
}

class ViewerApp extends HTMLElement {
  private deps: ViewerDeps | null = null;
  private machine: MachineState = initialState;
  private input = new ViewerInputController({
    isHolding: () => this.holding,
    getStream: () => this.stream,
  });
  private pipeline: FramePipeline | null = null;
  private decoder: WebCodecsDecoder | null = null;
  private stream: StreamHandle | null = null;
  private mode: StreamMode = 'view';
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private statsTimer: ReturnType<typeof setInterval> | null = null;
  private hideTimer: ReturnType<typeof setTimeout> | null = null;
  private hiddenTimer: ReturnType<typeof setTimeout> | null = null;
  private chrome: ViewerChrome | null = null;

  private clipboardNotice = false;
  private flushQueued = false;

  init(deps: ViewerDeps): void {
    this.deps = deps;
    this.mode = deps.session.scope === 'watch' ? 'view' : 'clipboard';
    this.renderShell();
    this.apply({ type: 'connect' });
    this.statsTimer = setInterval(() => this.syncStats(), 500);
    document.addEventListener('visibilitychange', this.onVisibility);
    window.addEventListener('blur', this.onBlur);
    this.armChromeHide();
  }

  disconnectedCallback(): void {
    if (this.statsTimer) clearInterval(this.statsTimer);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    document.removeEventListener('visibilitychange', this.onVisibility);
    window.removeEventListener('blur', this.onBlur);
    this.stream?.close();
    this.pipeline?.close();
  }

  // -- shell ---------------------------------------------------------------
  private renderShell(): void {
    this.innerHTML = `
      <div class="v-stage"><ra-viewer-stage></ra-viewer-stage></div>
      <ra-viewer-topbar></ra-viewer-topbar>
      <ra-state-banner></ra-state-banner>
      <ra-stats-panel></ra-stats-panel>
      <ra-control-bar></ra-control-bar>
      <ra-text-sheet></ra-text-sheet>
      <div class="v-connecting" data-role="connecting">正在连接桌面…</div>`;
    const stage = this.stageEl;
    stage.onGesture = (gesture) => this.input.gesture(gesture);
    this.decoder = new WebCodecsDecoder(stage.canvas);
    this.pipeline = new FramePipeline(this.decoder);
    this.chrome = new ViewerChrome(this);
    this.bindChrome();
    this.syncChrome();
  }

  private get stageEl() {
    return this.querySelector('ra-viewer-stage') as HTMLElement & {
      canvas: HTMLCanvasElement;
      onGesture: ((g: Gesture) => void) | null;
      setCursor(c: import('../../core/protocol/nsl1.js').CursorMessage): void;
      focusStage(): void;
    };
  }

  private bindChrome(): void {
    const top = this.querySelector('ra-viewer-topbar')!;
    top.addEventListener('topbar-back', () => { location.href = 'index.html'; });
    top.addEventListener('topbar-stats', () => {
      (this.querySelector('ra-stats-panel') as HTMLElement & { toggle(): void }).toggle();
    });
    top.addEventListener('topbar-shot', () => this.saveScreenshot());
    top.addEventListener('topbar-clipboard', () => this.openClipboardMenu());
    const bar = this.querySelector('ra-control-bar')!;
    bar.addEventListener('control-take', () => this.takeOver());
    bar.addEventListener('control-release', () => this.releaseControl());
    bar.addEventListener('control-mode', () => {
      this.input.mouseMode = this.input.mouseMode === 'direct' ? 'trackpad' : 'direct';
      this.syncChrome();
    });
    bar.addEventListener('control-text', () => this.sheet.open('text'));
    bar.addEventListener('control-releaseall', () => this.input.releaseAll());
    bar.addEventListener('control-hide', () => this.classList.add('chromeless'));
    bar.addEventListener('sticky-change', (e) => this.input.stickyChange((e as CustomEvent<number[]>).detail));
    bar.addEventListener('key-tap', (e) => this.input.keyTap((e as CustomEvent<number>).detail));
    this.querySelector('ra-state-banner')!.addEventListener('banner-action', () => this.onBannerAction());
    this.sheet.addEventListener('sheet-push-request', () => {
      void (navigator.clipboard?.readText().catch(() => '') ?? Promise.resolve(''))
        .then((text) => this.sheet.open('push', text));
    });
    this.sheet.addEventListener('sheet-send', (e) => {
      const { mode, text } = (e as CustomEvent<{ mode: string; text: string }>).detail;
      if (mode === 'text') {
        this.input.sendText(text);
      } else if (mode === 'push') {
        void this.deps!.host.writeClipboard(this.deps!.session, text).catch(() => undefined);
      }
      this.sheet.close();
    });
    this.addEventListener('pointermove', () => this.armChromeHide());
    this.addEventListener('pointerdown', () => {
      if (this.classList.contains('chromeless')) this.classList.remove('chromeless');
      this.armChromeHide();
    });
  }

  private get sheet() {
    return this.querySelector('ra-text-sheet') as HTMLElement & {
      open(mode: 'text' | 'push' | 'pull', initial?: string): void;
      close(): void;
    };
  }

  // -- session machine -------------------------------------------------------
  private apply(event: Parameters<typeof transition>[1]): void {
    const { state, effects } = transition(this.machine, event);
    this.machine = state;
    for (const effect of effects) this.runEffect(effect);
    this.syncChrome();
  }

  private runEffect(effect: SessionEffect): void {
    if (effect === 'openSocket') this.openSocket();
    if (effect === 'scheduleRetry') {
      this.retryTimer = setTimeout(() => this.apply({ type: 'retryFired' }),
        backoffDelayMs(this.machine.attempt));
    }
    if (effect === 'cancelRetry' && this.retryTimer) clearTimeout(this.retryTimer);
    if (effect === 'releaseInput') this.input.releaseAll();
  }

  private openSocket(): void {
    this.stream?.close();
    const deps = this.deps!;
    this.stream = deps.host.openStream(deps.session, this.mode, {
      onOpen: () => this.apply({ type: 'opened' }),
      onFrame: (frame) => {
        if (this.pipeline?.handleFrame(frame)) this.stream?.sendAck(frame.generation, frame.sequence);
      },
      onCursor: (cursor) => this.pipeline?.handleCursor(cursor, (c) => this.stageEl.setCursor(c)),
      onClipboardNotice: () => {
        this.clipboardNotice = true;
        this.syncChrome();
      },
      onClose: (code) => this.apply({ type: 'socketClosed', code }),
    });
  }

  private takeOver(): void {
    if (!canTakeOver(this.machine.status) && this.machine.status !== 'live') return;
    this.mode = 'claim';
    this.stream?.close();
    this.machine = { ...this.machine, status: 'connecting', attempt: 0 };
    this.openSocket();
    this.syncChrome();
  }

  private releaseControl(): void {
    this.mode = this.deps!.session.scope === 'watch' ? 'view' : 'clipboard';
    this.input.releaseAll();
    // Reconnect in clipboard mode: yields the claim without dropping frames.
    this.stream?.close();
    this.machine = { ...this.machine, status: 'connecting', attempt: 0 };
    this.openSocket();
    this.syncChrome();
  }

  private onBannerAction(): void {
    if (this.machine.status === 'taken' || this.machine.status === 'busy') this.takeOver();
    else if (this.machine.status === 'grantEnded') location.href = 'index.html';
    else this.apply({ type: 'connect' });
  }

  // -- input -----------------------------------------------------------------
  private get holding(): boolean {
    return this.machine.status === 'live' && this.mode !== 'view';
  }

  // -- chrome / stats ----------------------------------------------------------
  private chromeCtx() {
    return {
      title: this.deps?.title ?? '',
      scope: this.deps?.session.scope ?? 'watch',
      holding: this.holding,
      mode: this.mode,
      mouseMode: this.input.mouseMode,
      clipboardNotice: this.clipboardNotice,
      decoderDropped: this.decoder?.droppedForLatency ?? 0,
    };
  }

  private syncChrome(): void {
    this.chrome?.sync(this.machine, this.chromeCtx());
  }

  private syncStats(): void {
    if (this.pipeline && this.chrome) {
      this.chrome.syncStats(this.machine, this.chromeCtx(), this.pipeline);
    }
  }

  private armChromeHide(): void {
    if (this.hideTimer) clearTimeout(this.hideTimer);
    this.hideTimer = setTimeout(() => {
      if (this.machine.status === 'live') this.classList.add('chromeless');
    }, 4000);
  }

  private saveScreenshot(): void {
    this.stageEl.canvas.toBlob((blob) => {
      if (!blob) return;
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = 'relay-screenshot.png';
      anchor.click();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
    });
  }

  private openClipboardMenu(): void {
    this.clipboardNotice = false;
    this.syncChrome();
    // Pull first (shows current desktop clipboard); pushing is one tap away
    // via re-opening the sheet in push mode from the pull sheet's context.
    void this.deps!.host.readClipboard(this.deps!.session)
      .then((text) => this.sheet.open('pull', text))
      .catch(() => this.sheet.open('push'));
  }

  private onVisibility = (): void => {
    if (document.hidden) {
      this.hiddenTimer = setTimeout(() => {
        this.apply({ type: 'userClose' });
        this.stream?.close();
      }, 60000);
    } else {
      if (this.hiddenTimer) clearTimeout(this.hiddenTimer);
      if (this.machine.status === 'closed') this.apply({ type: 'connect' });
    }
  };

  private onBlur = (): void => {
    this.input.releaseAll();
  };
}

define('ra-viewer', ViewerApp);
