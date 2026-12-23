// Fullscreen and mobile landscape controller for the viewer:
// enters browser fullscreen on the viewer host (falling back to CSS
// fullscreen when requestFullscreen is unavailable or rejected) and,
// when landscape is requested, locks screen orientation to landscape
// or falls back to a 90deg CSS rotation if orientation.lock is
// unsupported, rejected, or still portrait after 300ms.
import { isLandscapeOrientation, LANDSCAPE_CHECK_MS } from '../../core/input/stage-viewport.js';
import { tr } from '../shared/i18n.js';

interface LockableOrientation {
  type?: string;
  lock?: (orientation: 'landscape' | 'portrait' | 'any') => Promise<void>;
  unlock?: () => void;
  addEventListener?: (
    type: string,
    listener: EventListener,
    options?: AddEventListenerOptions,
  ) => void;
  removeEventListener?: (type: string, listener: EventListener) => void;
}

export type LandscapeMode = 'off' | 'native' | 'rotate';

export class ViewerFullscreen {
  private fullscreenActive = false;
  private nativeFullscreen = false;
  private landscapeMode: LandscapeMode = 'off';
  private landscapeAttempt = 0;
  private lastRotated = false;
  private readonly lifecycle = new AbortController();

  constructor(
    private readonly host: HTMLElement,
    private readonly viewer: HTMLElement,
    private readonly fsButton: HTMLButtonElement,
    private readonly landButton: HTMLButtonElement,
    private readonly onResetView: () => void,
    private readonly onRotateChange?: (rotated: boolean) => void,
  ) {
    this.bind();
    this.sync();
  }

  get isFullscreen(): boolean {
    return this.fullscreenActive;
  }

  get isLandscapeLocked(): boolean {
    return this.landscapeMode !== 'off';
  }

  get isRotated(): boolean {
    return this.shouldApplyCssRotation();
  }

  /** Re-render button labels and visibility (e.g. after a locale switch). */
  sync(): void {
    const rotated = this.shouldApplyCssRotation();
    const prevRotated = this.lastRotated;
    this.lastRotated = rotated;

    this.host.dataset.fullscreen = String(this.fullscreenActive);
    this.host.dataset.rotate = String(rotated);
    this.viewer.dataset.fullscreen = String(this.fullscreenActive);
    this.viewer.dataset.landscapeLock = String(this.landscapeMode !== 'off');
    this.viewer.dataset.rotate = String(rotated);

    const fsLabel = tr(this.fullscreenActive ? '退出全屏' : '全屏');
    this.fsButton.setAttribute('aria-pressed', String(this.fullscreenActive));
    this.fsButton.setAttribute('aria-label', fsLabel);
    this.fsButton.setAttribute('data-tip', fsLabel);

    const landActive = this.landscapeMode !== 'off';
    const landLabel = tr(landActive ? '退出横屏' : '横屏');
    this.landButton.hidden = !this.fullscreenActive;
    this.landButton.setAttribute('aria-pressed', String(landActive));
    this.landButton.setAttribute('aria-label', landLabel);
    this.landButton.setAttribute('data-tip', landLabel);

    if (rotated !== prevRotated) {
      this.onRotateChange?.(rotated);
    }
  }

  async toggleFullscreen(): Promise<void> {
    if (this.fullscreenActive || document.fullscreenElement === this.host) {
      await this.exitFullscreen();
      return;
    }
    await this.enterFullscreen();
  }

  async enterFullscreen(): Promise<boolean> {
    if (this.lifecycle.signal.aborted) return false;
    this.landscapeAttempt += 1;
    let native = false;
    if (typeof this.host.requestFullscreen === 'function') {
      try {
        if (document.fullscreenElement !== this.host) {
          await this.host.requestFullscreen();
        }
        native = document.fullscreenElement === this.host;
      } catch {
        native = false;
      }
    }
    if (this.lifecycle.signal.aborted) {
      if (
        native &&
        document.fullscreenElement === this.host &&
        typeof document.exitFullscreen === 'function'
      ) {
        void document.exitFullscreen().catch(() => {});
      }
      return false;
    }
    this.nativeFullscreen = native;
    this.fullscreenActive = true;
    this.landscapeMode = 'off';
    this.sync();
    return true;
  }

  async exitFullscreen(): Promise<void> {
    this.landscapeAttempt += 1;
    this.unlockOrientation();
    const hadState = this.fullscreenActive || this.landscapeMode !== 'off';
    this.nativeFullscreen = false;
    this.fullscreenActive = false;
    this.landscapeMode = 'off';
    if (document.fullscreenElement === this.host && typeof document.exitFullscreen === 'function') {
      try {
        await document.exitFullscreen();
      } catch {
        /* ignore exit rejection */
      }
    }
    if (hadState) this.onResetView();
    this.sync();
  }

  async toggleLandscape(): Promise<void> {
    if (this.lifecycle.signal.aborted) return;
    if (this.landscapeMode !== 'off') {
      this.landscapeAttempt += 1;
      this.landscapeMode = 'off';
      this.unlockOrientation();
      this.onResetView();
      this.sync();
      return;
    }

    let triedNativeFs = false;
    if (!this.fullscreenActive) {
      triedNativeFs = true;
      const entered = await this.enterFullscreen();
      if (!entered || !this.fullscreenActive || this.lifecycle.signal.aborted) return;
    }

    const attemptId = ++this.landscapeAttempt;
    if (
      !triedNativeFs &&
      !this.nativeFullscreen &&
      typeof this.host.requestFullscreen === 'function' &&
      document.fullscreenElement !== this.host
    ) {
      try {
        await this.host.requestFullscreen();
        if (document.fullscreenElement === this.host) this.nativeFullscreen = true;
      } catch {
        // Standalone PWAs or iOS Safari may allow CSS fullscreen without requestFullscreen.
      }
      if (this.isStale(attemptId)) return;
    }

    let locked = false;
    const orientation = this.orientationApi();
    if (typeof orientation?.lock === 'function') {
      try {
        await orientation.lock('landscape');
        locked = true;
      } catch {
        /* Fall back to CSS 90deg rotation below. */
      }
    }
    if (this.isStale(attemptId)) {
      if (locked) this.unlockOrientation();
      return;
    }

    if (locked && !this.isNativeLandscape()) {
      await this.waitForLandscapeOrTimeout(
        LANDSCAPE_CHECK_MS,
        () => this.isStale(attemptId) || this.isNativeLandscape(),
      );
      if (this.isStale(attemptId)) {
        this.unlockOrientation();
        return;
      }
    }

    if (locked && this.isNativeLandscape()) {
      this.landscapeMode = 'native';
    } else {
      if (locked) this.unlockOrientation();
      this.landscapeMode = this.isNativeLandscape() ? 'native' : 'rotate';
    }
    this.onResetView();
    this.sync();
  }

  dispose(): void {
    this.lifecycle.abort();
    this.landscapeAttempt += 1;
    this.unlockOrientation();
    const hadRotate = this.lastRotated;
    this.nativeFullscreen = false;
    this.fullscreenActive = false;
    this.landscapeMode = 'off';
    this.lastRotated = false;
    this.host.dataset.fullscreen = 'false';
    this.host.dataset.rotate = 'false';
    this.viewer.dataset.fullscreen = 'false';
    this.viewer.dataset.landscapeLock = 'false';
    this.viewer.dataset.rotate = 'false';
    if (hadRotate) this.onRotateChange?.(false);
    if (document.fullscreenElement === this.host && typeof document.exitFullscreen === 'function') {
      void document.exitFullscreen().catch(() => {});
    }
  }

  private bind(): void {
    const { signal } = this.lifecycle;
    this.fsButton.addEventListener('click', () => void this.toggleFullscreen(), { signal });
    this.landButton.addEventListener('click', () => void this.toggleLandscape(), { signal });
    document.addEventListener(
      'fullscreenchange',
      () => {
        const active = document.fullscreenElement === this.host;
        if (active) {
          this.nativeFullscreen = true;
          this.fullscreenActive = true;
          this.sync();
          return;
        }
        if (this.nativeFullscreen && this.fullscreenActive) {
          this.landscapeAttempt += 1;
          this.unlockOrientation();
          this.nativeFullscreen = false;
          this.fullscreenActive = false;
          this.landscapeMode = 'off';
          this.onResetView();
          this.sync();
        }
      },
      { signal },
    );

    const onViewportChange = () => {
      if (this.landscapeMode !== 'rotate') return;
      const rotated = this.shouldApplyCssRotation();
      if (rotated !== this.lastRotated) {
        this.onResetView();
        this.sync();
      }
    };
    if (typeof window !== 'undefined') {
      window.addEventListener('resize', onViewportChange, { signal });
      window.addEventListener('orientationchange', onViewportChange, { signal });
    }
    this.orientationApi()?.addEventListener?.('change', onViewportChange, { signal });
  }

  private isStale(attemptId: number): boolean {
    return (
      this.lifecycle.signal.aborted ||
      !this.fullscreenActive ||
      this.landscapeAttempt !== attemptId
    );
  }

  private orientationApi(): LockableOrientation | undefined {
    return (typeof screen !== 'undefined' ? screen.orientation : undefined) as
      | LockableOrientation
      | undefined;
  }

  private isNativeLandscape(): boolean {
    const orientationType = this.orientationApi()?.type;
    if (
      typeof window !== 'undefined' &&
      typeof window.innerWidth === 'number' &&
      typeof window.innerHeight === 'number' &&
      window.innerWidth > 0 &&
      window.innerHeight > 0
    ) {
      return (
        isLandscapeOrientation(orientationType, window.innerWidth, window.innerHeight) &&
        window.innerWidth >= window.innerHeight
      );
    }
    return orientationType ? orientationType.startsWith('landscape') : false;
  }

  private shouldApplyCssRotation(): boolean {
    if (!this.fullscreenActive || this.landscapeMode !== 'rotate') return false;
    if (
      typeof window !== 'undefined' &&
      typeof window.innerWidth === 'number' &&
      typeof window.innerHeight === 'number' &&
      window.innerWidth > 0 &&
      window.innerHeight > 0
    ) {
      return window.innerHeight > window.innerWidth;
    }
    const orientationType = this.orientationApi()?.type;
    return !orientationType || !orientationType.startsWith('landscape');
  }

  private waitForLandscapeOrTimeout(timeoutMs: number, shouldStop: () => boolean): Promise<void> {
    if (shouldStop()) return Promise.resolve();
    return new Promise((resolve) => {
      let settled = false;
      const orientation = this.orientationApi();
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (typeof window !== 'undefined') {
          window.removeEventListener('orientationchange', onChange);
          window.removeEventListener('resize', onChange);
        }
        if (typeof document !== 'undefined') {
          document.removeEventListener('fullscreenchange', onChange);
        }
        orientation?.removeEventListener?.('change', onChange);
        this.lifecycle.signal.removeEventListener('abort', finish);
        resolve();
      };
      const onChange = () => {
        if (shouldStop()) finish();
      };
      const timer = setTimeout(finish, timeoutMs);
      if (typeof window !== 'undefined') {
        window.addEventListener('orientationchange', onChange);
        window.addEventListener('resize', onChange);
      }
      if (typeof document !== 'undefined') {
        document.addEventListener('fullscreenchange', onChange);
      }
      orientation?.addEventListener?.('change', onChange);
      this.lifecycle.signal.addEventListener('abort', finish, { once: true });
    });
  }

  private unlockOrientation(): void {
    try {
      this.orientationApi()?.unlock?.();
    } catch {
      /* ignore unlock errors */
    }
  }
}
