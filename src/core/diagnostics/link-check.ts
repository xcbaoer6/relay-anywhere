// Link Check: actively probe a session several times and turn the
// raw numbers into a plain report — which path the connection most
// likely takes, how fast and how steady it is, and what to do when
// it is not. Pure logic over the HostTransport port: probing never
// opens a stream, so a check never disturbs a live viewing session.
import type { HostTransport, SessionProbe, SessionRef } from '../../ports/host-transport.js';

export interface ProbeSample {
  ok: boolean;
  latencyMs?: number;
  /** TransportErrorKind when the probe failed. */
  reason?: string;
}

export interface LinkStats {
  attempts: number;
  received: number;
  /** 0..1 fraction of probes that failed. */
  lossRate: number;
  minMs: number | null;
  avgMs: number | null;
  maxMs: number | null;
  /** Mean absolute difference between successive probe latencies. */
  jitterMs: number | null;
}

export type PathKind = 'loopback' | 'lan' | 'same-origin' | 'internet';
export type LinkGrade = 'good' | 'fair' | 'poor' | 'down';
export type SuggestionCode =
  | 'check-engine'
  | 'check-network'
  | 'prefer-lan'
  | 'expect-tunnel-delay'
  | 'stable';

export interface LinkCheckReport {
  /** Epoch milliseconds when the check ran. */
  at: number;
  path: PathKind;
  stats: LinkStats;
  grade: LinkGrade;
  width?: number;
  height?: number;
  platform?: string;
  suggestions: SuggestionCode[];
}

export function summarizeSamples(samples: readonly ProbeSample[]): LinkStats {
  const latencies = samples
    .filter((sample) => sample.ok && typeof sample.latencyMs === 'number')
    .map((sample) => sample.latencyMs!);
  const attempts = samples.length;
  const received = latencies.length;
  if (!received) {
    return { attempts, received, lossRate: attempts ? 1 : 0, minMs: null, avgMs: null, maxMs: null, jitterMs: null };
  }
  let jitter: number | null = null;
  if (latencies.length > 1) {
    let total = 0;
    for (let i = 1; i < latencies.length; i++) total += Math.abs(latencies[i]! - latencies[i - 1]!);
    jitter = Math.round((total / (latencies.length - 1)) * 10) / 10;
  }
  const sum = latencies.reduce((acc, value) => acc + value, 0);
  return {
    attempts,
    received,
    lossRate: attempts ? (attempts - received) / attempts : 0,
    minMs: Math.min(...latencies),
    avgMs: Math.round((sum / received) * 10) / 10,
    maxMs: Math.max(...latencies),
    jitterMs: jitter,
  };
}

function isLoopbackHost(host: string): boolean {
  return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
}

function isPrivateHost(host: string): boolean {
  if (host.endsWith('.local') || host.endsWith('.lan')) return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(host);
  if (v4) {
    const a = Number(v4[1]);
    const b = Number(v4[2]);
    return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a === 169;
  }
  const lower = host.toLowerCase();
  return lower.startsWith('[fc') || lower.startsWith('[fd') || lower.startsWith('[fe8') ||
    lower.startsWith('[fe9') || lower.startsWith('[fea') || lower.startsWith('[feb');
}

/**
 * Which path a session's traffic most likely takes, judged from the
 * engine address and the portal's own address. A same-origin session
 * served from a private address is a LAN path; a public same-origin
 * deployment almost always traverses a tunnel or reverse proxy.
 */
export function classifyPath(engineUrl: string, pageHost: string): PathKind {
  const host = engineUrl ? safeHost(engineUrl) : pageHost;
  if (isLoopbackHost(host)) return 'loopback';
  if (isPrivateHost(host)) return 'lan';
  return engineUrl ? 'internet' : 'same-origin';
}

function safeHost(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

export function gradeLink(stats: LinkStats): LinkGrade {
  if (!stats.received || stats.avgMs === null) return 'down';
  if (stats.lossRate > 0 || stats.avgMs > 300) return 'poor';
  if (stats.avgMs > 120 || (stats.jitterMs ?? 0) > 40) return 'fair';
  return 'good';
}

export function suggestionsFor(path: PathKind, stats: LinkStats, grade: LinkGrade): SuggestionCode[] {
  if (grade === 'down') return ['check-engine', 'check-network'];
  const out: SuggestionCode[] = [];
  if ((path === 'internet' || path === 'same-origin') && (stats.avgMs ?? 0) > 150) {
    out.push('expect-tunnel-delay', 'prefer-lan');
  }
  if ((stats.jitterMs ?? 0) > 50 || stats.lossRate > 0) out.push('check-network');
  return out.length ? out : ['stable'];
}

export interface LinkCheckDelta {
  /** next.avgMs − prev.avgMs; negative means faster than last time. */
  avgDeltaMs: number | null;
  gradeChanged: boolean;
}

export function compareReports(prev: LinkCheckReport, next: LinkCheckReport): LinkCheckDelta {
  return {
    avgDeltaMs:
      prev.stats.avgMs !== null && next.stats.avgMs !== null
        ? Math.round((next.stats.avgMs - prev.stats.avgMs) * 10) / 10
        : null,
    gradeChanged: prev.grade !== next.grade,
  };
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Run one check: `rounds` probes spaced by `gapMs`, reporting each
 * sample as it lands so the UI can show progress live.
 */
export async function runLinkCheck(
  host: HostTransport,
  session: SessionRef,
  pageHost: string,
  options: { rounds?: number; gapMs?: number; onSample?: (sample: ProbeSample, done: number, total: number) => void } = {},
): Promise<LinkCheckReport> {
  const rounds = options.rounds ?? 5;
  const gapMs = options.gapMs ?? 350;
  const samples: ProbeSample[] = [];
  let lastProbe: SessionProbe | null = null;
  for (let i = 0; i < rounds; i++) {
    if (i > 0) await sleep(gapMs);
    const probe = await host.probe(session);
    lastProbe = probe;
    const sample: ProbeSample = probe.reachable
      ? { ok: true, latencyMs: probe.latencyMs }
      : { ok: false, reason: probe.reason };
    samples.push(sample);
    options.onSample?.(sample, samples.length, rounds);
  }
  const stats = summarizeSamples(samples);
  const grade = gradeLink(stats);
  const path = classifyPath(session.engineUrl, pageHost);
  return {
    at: Date.now(),
    path,
    stats,
    grade,
    width: lastProbe?.width,
    height: lastProbe?.height,
    platform: lastProbe?.platform,
    suggestions: suggestionsFor(path, stats, grade),
  };
}
