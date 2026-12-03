import type { EnhanceTier } from '../../ports/frame-enhancer.js';

/**
 * Enhancement scheduling policy (pure logic): decides, per presented
 * frame, whether the enhancer renders at all and at which tier.
 *
 * The point of the policy is that enhancement must never tax motion:
 * while the picture keeps changing, the neural stage is skipped (only
 * the cheap sharpening runs); once the picture has been still for
 * STILL_HOLD_MS the full requested tier applies. A rolling cost window
 * drives automatic degradation — sustained over-budget renders step the
 * effective tier down (sr -> sharpen -> passthrough) and sustained
 * headroom while still steps it back up. All thresholds are constants
 * so the behaviour is tunable in one place.
 */
export const ENHANCE_TUNING = {
  /** Mean absolute luma difference (0..1) at or below which a frame
   * counts as unchanged. */
  stillMotionMax: 0.0035,
  /** How long the picture must stay unchanged before the full tier
   * (including the neural stage) is applied. */
  stillHoldMs: 250,
  /** Rolling average submit-cost budget per rendered frame. */
  costBudgetMs: 9,
  /** Frames kept in the rolling cost window. */
  costWindow: 30,
  /** A single render above this cost counts as a hard strike. */
  hardCostMs: 25,
  /** Hard strikes inside the window that force a step down. */
  hardCostStrikes: 3,
  /** Sustained low cost while still for this long steps back up. */
  recoverMs: 4000,
} as const;

type RenderTier = 'sharpen' | 'sr';

export class EnhancePolicy {
  private requested: EnhanceTier = 'off';
  /** 0 = full requested tier, 1 = one step down, 2 = passthrough. */
  private level = 0;
  private stillSince: number | null = null;
  private still = false;
  private costs: number[] = [];
  private strikes = 0;
  private lowSince: number | null = null;

  setRequested(tier: EnhanceTier): void {
    this.requested = tier;
    this.level = 0;
    this.costs = [];
    this.strikes = 0;
    this.lowSince = null;
    this.stillSince = null;
    this.still = false;
  }

  get degraded(): boolean {
    return this.level > 0;
  }

  get isStill(): boolean {
    return this.still;
  }

  /**
   * Decide what to render for the frame sampled at `now` whose
   * inter-frame motion is `motion` (null when the sampler could not
   * measure; an unmeasurable frame counts as still so enhancement is
   * not blocked by a missing metric). Returns null for passthrough.
   */
  decide(now: number, motion: number | null): RenderTier | null {
    if (this.requested === 'off') return null;
    if (motion !== null && motion > ENHANCE_TUNING.stillMotionMax) {
      this.stillSince = null;
      this.still = false;
    } else {
      if (this.stillSince === null) this.stillSince = now;
      this.still = now - this.stillSince >= ENHANCE_TUNING.stillHoldMs;
    }
    let tier: RenderTier = this.requested === 'sr' ? 'sr' : 'sharpen';
    // Motion tax rule: the neural stage only runs on a still picture.
    if (tier === 'sr' && !this.still) tier = 'sharpen';
    if (this.level === 2) return null;
    if (this.level === 1) {
      if (tier === 'sr') tier = 'sharpen';
      else return null;
    }
    return tier;
  }

  /** Feed back the measured submit cost of a rendered frame. */
  reportCost(ms: number, now: number): void {
    if (this.requested === 'off') return;
    this.costs.push(ms);
    if (this.costs.length > ENHANCE_TUNING.costWindow) this.costs.shift();
    if (ms > ENHANCE_TUNING.hardCostMs) this.strikes += 1;
    else if (this.strikes > 0) this.strikes -= 1;
    const avg = this.costs.reduce((a, b) => a + b, 0) / this.costs.length;
    const overBudget =
      this.costs.length >= ENHANCE_TUNING.costWindow && avg > ENHANCE_TUNING.costBudgetMs;
    if ((overBudget || this.strikes >= ENHANCE_TUNING.hardCostStrikes) && this.level < 2) {
      this.level += 1;
      this.costs = [];
      this.strikes = 0;
      this.lowSince = null;
      return;
    }
    if (this.level === 0) return;
    // Recovery needs sustained headroom while the picture is still.
    if (this.still && avg < ENHANCE_TUNING.costBudgetMs * 0.5) {
      if (this.lowSince === null) this.lowSince = now;
      if (now - this.lowSince >= ENHANCE_TUNING.recoverMs) {
        this.level -= 1;
        this.costs = [];
        this.lowSince = null;
      }
    } else {
      this.lowSince = null;
    }
  }
}
