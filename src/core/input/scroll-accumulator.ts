// Scroll accumulator: sums sub-step pixel deltas and emits whole wheel
// steps, carrying the remainder. Shared by the mouse-wheel path and the
// two-finger touch-scroll path so both quantize identically.
export class ScrollAccumulator {
  private remainder = 0;

  constructor(private readonly pxPerStep = 100) {}

  /** Feed a signed pixel delta; returns the whole steps it completes. */
  add(deltaPx: number): number {
    this.remainder += deltaPx;
    const steps = Math.trunc(this.remainder / this.pxPerStep);
    if (steps !== 0) this.remainder -= steps * this.pxPerStep;
    return steps === 0 ? 0 : steps; // normalize -0
  }

  reset(): void {
    this.remainder = 0;
  }
}
