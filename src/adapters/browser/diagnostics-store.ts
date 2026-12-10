import type { LinkCheckReport } from '../../core/diagnostics/link-check.js';
import type { DiagnosticsStore } from '../../ports/diagnostics-store.js';

const prefix = 'ra.linkcheck.';

function isReport(value: unknown): value is LinkCheckReport {
  if (typeof value !== 'object' || value === null) return false;
  const report = value as Record<string, unknown>;
  return (
    typeof report.at === 'number' &&
    typeof report.path === 'string' &&
    typeof report.grade === 'string' &&
    typeof report.stats === 'object' &&
    report.stats !== null
  );
}

export const browserDiagnostics: DiagnosticsStore = {
  load(sessionId: string) {
    try {
      const parsed: unknown = JSON.parse(localStorage.getItem(prefix + sessionId) ?? 'null');
      return isReport(parsed) ? parsed : null;
    } catch {
      return null;
    }
  },
  save(sessionId: string, report: LinkCheckReport) {
    try {
      localStorage.setItem(prefix + sessionId, JSON.stringify(report));
    } catch {
      // Storage full/blocked: the check still shows for this visit.
    }
  },
};
