// In-memory TelemetrySink: counters for the viewer's stats panel.
import type { TelemetrySink } from '../../ports/telemetry.js';

export class LocalTelemetry implements TelemetrySink {
  private counters = new Map<string, number>();
  record(name: string, value = 1): void {
    this.counters.set(name, (this.counters.get(name) ?? 0) + value);
  }
  snapshot(): Readonly<Record<string, number>> {
    return Object.fromEntries(this.counters);
  }
}
