// Persistence for link-check reports: the last report per session,
// so the portal can show "compared with last time" deltas. Only the
// summary is stored, never any credential material.
import type { LinkCheckReport } from '../core/diagnostics/link-check.js';

export interface DiagnosticsStore {
  load(sessionId: string): LinkCheckReport | null;
  save(sessionId: string, report: LinkCheckReport): void;
}
