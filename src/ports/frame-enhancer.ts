/**
 * Client-side frame enhancement: the decoded frame is presented through
 * an enhancement surface instead of the raw canvas when a tier is on.
 * Tiers: 'off' (passthrough, enhancer never touches the frame),
 * 'sharpen' (high-quality scale + contrast-adaptive sharpening),
 * 'sr' (sharpen pipeline plus a 2x neural super-resolution stage).
 */
export type EnhanceTier = 'off' | 'sharpen' | 'sr';

export interface FrameEnhancer {
  /** Overlay element the stage stacks exactly over the source canvas. */
  readonly element: HTMLElement;
  /** Whether the 'sr' tier can actually run on this device. */
  readonly srAvailable: boolean;
  /** Human-readable reason when srAvailable is false, else null. */
  readonly srUnavailableReason: string | null;
  /** The overlay box in CSS pixels plus the device pixel ratio. */
  resize(cssWidth: number, cssHeight: number, devicePixelRatio: number): void;
  /**
   * Upload the newest presented source frame and return the inter-frame
   * motion (mean absolute luma difference, 0..1), or null when no frame
   * could be sampled. The sampled frame stays resident for present().
   */
  sample(source: HTMLCanvasElement): number | null;
  /**
   * Present the sampled frame at the given tier. Returns the CPU submit
   * cost in milliseconds, or null when nothing was rendered.
   */
  present(tier: 'sharpen' | 'sr'): number | null;
  dispose(): void;
}
