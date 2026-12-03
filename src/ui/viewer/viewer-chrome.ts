// Viewer chrome sync: renders top bar, control bar, banner and stats from
// the session machine + pipeline counters. Rendering only — no transport,
// no input logic. The app calls sync() on state changes and on its stats
// interval with the latest measured fps.
import type { MachineState } from '../../core/session/session-machine.js';
import type { FramePipeline } from '../../core/frames/frame-pipeline.js';
import type { TopbarData } from './viewer-topbar.js';
import type { BannerData } from './state-banner.js';
import type { StatsData } from './stats-panel.js';

export const STATUS_TEXT: Record<MachineState['status'], string> = {
  idle: '未连接', connecting: '连接中', live: '已连接', taken: '已被接管',
  busy: '对方控制中', grantEnded: '链接已失效', failed: '连接失败', closed: '已断开',
};

export interface ChromeContext {
  title: string;
  scope: 'full' | 'watch' | 'control';
  holding: boolean;
  mode: string;
  mouseMode: 'direct' | 'trackpad';
  clipboardNotice: boolean;
  decoderDropped: number;
}

export class ViewerChrome {
  private lastPresented = 0;
  private lastAt = 0;

  constructor(private readonly root: HTMLElement) {}

  private query<T>(selector: string): T {
    return this.root.querySelector(selector) as T;
  }

  sync(machine: MachineState, ctx: ChromeContext): void {
    const status = machine.status;
    this.query<HTMLElement & { topbarData: TopbarData }>('ra-viewer-topbar').topbarData = {
      title: ctx.title,
      statusText: STATUS_TEXT[status],
      statusKind: status === 'live' ? 'ok' : status === 'connecting' ? 'warn'
        : status === 'idle' || status === 'closed' ? 'idle' : 'bad',
      fpsText: '',
      canClipboard: ctx.holding && ctx.scope === 'full',
      clipboardNotice: ctx.clipboardNotice,
    };
    this.query<HTMLElement & {
      controlData: { holding: boolean; canControl: boolean; mouseMode: 'direct' | 'trackpad' };
    }>('ra-control-bar').controlData = {
      holding: ctx.holding,
      canControl: ctx.scope !== 'watch',
      mouseMode: ctx.mouseMode,
    };
    this.query<HTMLElement & { banner: BannerData | null }>('ra-state-banner').banner =
      status === 'taken' ? { kind: 'warn', message: '控制权已被其他连接接管，画面仍可观看。', actionLabel: '重新接管' }
      : status === 'busy' ? { kind: 'warn', message: '已有连接正在控制这台桌面。', actionLabel: '接管控制' }
      : status === 'grantEnded' ? { kind: 'bad', message: '这条授权链接已到期或被吊销。', actionLabel: '返回门户' }
      : status === 'failed' ? { kind: 'bad', message: '连接失败，已停止自动重试。', actionLabel: '重新连接' }
      : status === 'connecting' && machine.attempt > 0
        ? { kind: 'info', message: `连接中断，正在重连（第 ${machine.attempt} 次）…` }
        : null;
    const connecting = this.query<HTMLElement>('[data-role="connecting"]');
    connecting.style.display = status === 'connecting' && machine.attempt === 0 ? '' : 'none';
  }

  /** Interval sync: measured fps into the top bar + the stats panel. */
  syncStats(machine: MachineState, ctx: ChromeContext, pipeline: FramePipeline): void {
    const now = performance.now();
    const stats = pipeline.stats;
    if (this.lastAt > 0) {
      const fps = (stats.presented - this.lastPresented) / ((now - this.lastAt) / 1000);
      const top = this.query<HTMLElement & { topbarData: TopbarData }>('ra-viewer-topbar');
      top.topbarData = {
        ...top.topbarData,
        fpsText: machine.status === 'live' ? `${fps.toFixed(0)} fps` : '',
      };
      this.query<HTMLElement & { stats: StatsData }>('ra-stats-panel').stats = {
        fps, presented: stats.presented, received: stats.received,
        dropped: stats.droppedNoKeyframe + stats.droppedStaleGeneration + ctx.decoderDropped,
        width: stats.width, height: stats.height,
        generation: pipeline.currentGeneration,
        mode: ctx.mode,
      };
    }
    this.lastPresented = stats.presented;
    this.lastAt = now;
  }
}
