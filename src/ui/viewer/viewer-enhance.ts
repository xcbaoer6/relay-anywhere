import { EnhancePolicy } from '../../core/frames/enhance-policy.js';
import type { EnhancePreference } from '../../ports/enhance-preference.js';
import type { EnhanceTier, FrameEnhancer } from '../../ports/frame-enhancer.js';
import type { ViewerStage } from './viewer-stage.js';

export interface EnhanceHooks {
  /** Latest presented-frame counter from the session stats. */
  presented(): number;
  /** Whether the session is in a state where frames are on screen. */
  active(): boolean;
  /** Status line for the metrics popover (effective tier + cost). */
  onStatus(text: string): void;
  /** Fired when the requested tier or SR availability changes, so the
   * menu can re-render its checks and notes. */
  onTierChanged(): void;
}

const TIER_LABEL: Record<EnhanceTier, string> = {
  off: '流畅',
  sharpen: '清晰',
  sr: '超分',
};

/**
 * Drives the FrameEnhancer from the stage's presented frames: each new
 * decoded frame is sampled once, the core policy decides the effective
 * tier (motion and cost rules), and the enhancer presents it. When the
 * tier is off or the session leaves the stage, the raw canvas is shown
 * untouched. The loop runs on rAF but only works when a new frame has
 * actually been presented, so an idle picture costs one counter read
 * per display refresh.
 */
export class ViewerEnhance {
  private readonly policy = new EnhancePolicy();
  private raf = 0;
  private lastPresented = -1;
  private lastStatus = '';
  private running = false;
  readonly tier: EnhanceTier;

  constructor(
    private readonly enhancer: FrameEnhancer,
    private readonly stage: ViewerStage,
    private readonly preference: EnhancePreference,
    private readonly hooks: EnhanceHooks,
  ) {
    this.tier = preference.read();
    this.policy.setRequested(this.tier);
  }

  get srAvailable(): boolean {
    return this.enhancer.srAvailable;
  }

  get srUnavailableReason(): string | null {
    return this.enhancer.srUnavailableReason;
  }

  start(): void {
    this.stage.attachEnhancer(this.enhancer.element);
    this.stage.setEnhanceActive(this.tier !== 'off' && this.hooks.active());
    this.running = true;
    this.raf = requestAnimationFrame(this.tick);
    this.reportStatus();
  }

  setTier(tier: EnhanceTier): void {
    this.applyTier(tier, true);
  }

  /**
   * Brave renders the SR pass as a black frame, so there the top tier
   * is not offered: an 'sr' request runs as 'sharpen' instead. The
   * stored preference is left untouched — the clamp is re-applied on
   * every load in that browser, and other browsers keep the choice.
   */
  clampSrToSharpen(): void {
    if (this.tier === 'sr') this.applyTier('sharpen', false);
  }

  private applyTier(tier: EnhanceTier, persist: boolean): void {
    if (tier === this.tier) return;
    (this as { tier: EnhanceTier }).tier = tier;
    if (persist) this.preference.write(tier);
    this.policy.setRequested(tier);
    this.lastPresented = -1;
    this.stage.setEnhanceActive(tier !== 'off' && this.hooks.active());
    this.reportStatus();
    this.hooks.onTierChanged();
  }

  dispose(): void {
    this.running = false;
    cancelAnimationFrame(this.raf);
    this.enhancer.dispose();
  }

  private readonly tick = () => {
    if (!this.running) return;
    this.raf = requestAnimationFrame(this.tick);
    if (this.tier === 'off') return;
    if (!this.hooks.active()) {
      this.stage.setEnhanceActive(false);
      return;
    }
    const presented = this.hooks.presented();
    if (presented === 0 || presented === this.lastPresented) return;
    this.lastPresented = presented;
    const box = this.stage.syncEnhanceGeometry();
    if (box) this.enhancer.resize(box.width, box.height, window.devicePixelRatio || 1);
    const motion = this.enhancer.sample(this.stage.canvas);
    const now = performance.now();
    const tier = this.policy.decide(now, motion);
    if (!tier) {
      this.stage.setEnhanceActive(false);
      this.reportStatus();
      return;
    }
    this.stage.setEnhanceActive(true);
    const cost = this.enhancer.present(tier);
    if (cost !== null) this.policy.reportCost(cost, performance.now());
    this.reportStatus();
  };

  private reportStatus(): void {
    const label =
      this.tier === 'off'
        ? '流畅 · 直通'
        : `${TIER_LABEL[this.tier]}${this.policy.degraded ? ' · 已自动降级' : ''}`;
    if (label === this.lastStatus) return;
    this.lastStatus = label;
    this.hooks.onStatus(label);
  }
}
