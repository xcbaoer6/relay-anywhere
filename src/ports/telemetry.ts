// Local-only counters for the viewer's stats surface. Nothing leaves the
// device; there is no remote telemetry anywhere in this product.
export interface TelemetrySink {
  record(name: string, value?: number): void;
  snapshot(): Readonly<Record<string, number>>;
}
