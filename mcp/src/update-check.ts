// Update checker: compares the running bridge version against the
// latest published release and reports whether an update exists.
//
// Checks are rare (at most once per 24 hours), cached on disk in the
// state dir so a restart does not re-check, and fail silent: any
// network or parse error keeps the last known answer and never
// blocks or breaks a tool call. The checker only reads and plans;
// updating is a separate action (see the guide's Updates section).
//
// When the user has opted into automatic updates (an
// `auto-update.enabled` flag file in the state dir, created by
// `install.sh --auto-update`), discovering a new release does not
// update anything on the spot: the checker records a plan in
// `update-schedule.json` at least AUTO_UPDATE_DELAY_MS ahead, so the
// connected agent can warn the user before the installer acts on it.

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { VERSION } from "./version.js";

export interface UpdateStatus {
  /** The version this bridge is running. */
  current: string;
  /** The latest published release version, or null when never checked successfully. */
  latest: string | null;
  /** True only when latest is known and strictly newer than current. */
  updateAvailable: boolean;
  /** Release page URL for the latest release, when known. */
  releaseUrl: string | null;
  /** One-line summary of the latest release (its notes' first line). */
  notes: string | null;
  /** ISO timestamp of the last successful check, or null. */
  checkedAt: string | null;
  /** Automatic-update opt-in state and, when planned, the scheduled update. */
  autoUpdate: {
    enabled: boolean;
    /** Version the automatic update will move to, when one is planned. */
    scheduledVersion: string | null;
    /** ISO timestamp before which the automatic update will not run. */
    scheduledFor: string | null;
  };
}

const REPO = "xcbaoer6/relay-anywhere";
const LATEST_URL = `https://api.github.com/repos/${REPO}/releases/latest`;
const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** A cache whose latest is older than the running version is provably
 * stale (this build was installed after the check); re-checking it is
 * throttled to this shorter interval instead of the daily one. */
const STALE_RETRY_MS = 5 * 60 * 1000;
const FETCH_TIMEOUT_MS = 5000;
const CACHE_FILE = "update-check.json";
const SCHEDULE_FILE = "update-schedule.json";
const AUTO_FLAG_FILE = "auto-update.enabled";
/** Minimum warning window between planning an automatic update and running it. */
export const AUTO_UPDATE_DELAY_MS = 24 * 60 * 60 * 1000;

interface CacheFile {
  checkedAtMs: number;
  latest: string;
  releaseUrl: string | null;
  notes: string | null;
}

interface ScheduleFile {
  version: string;
  releaseUrl: string | null;
  scheduledForMs: number;
}

/**
 * Version comparison: is `latest` a newer version than `current`?
 * Versions are x.y.z with an optional `_N` respin suffix; the suffix
 * counts as a further increment of the same x.y.z and compares
 * numerically, so 0.3.0_2 > 0.3.0_1 > 0.3.0 > 0.2.2. A version with
 * no suffix sorts as suffix 0. Unparseable input is never newer.
 */
export function isNewerVersion(latest: string, current: string): boolean {
  const parse = (v: string): number[] | null => {
    const m = /^v?(\d+)\.(\d+)\.(\d+)(?:_(\d+))?$/.exec(v.trim());
    return m ? [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 0 : Number(m[4])] : null;
  };
  const a = parse(latest);
  const b = parse(current);
  if (!a || !b) return false;
  for (let i = 0; i < 4; i += 1) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return false;
}

function firstLineSummary(body: unknown): string | null {
  if (typeof body !== "string") return null;
  for (const raw of body.split("\n")) {
    const line = raw.replace(/^#+\s*/, "").trim();
    if (line) return line.slice(0, 200);
  }
  return null;
}

export class UpdateChecker {
  private cache: CacheFile | null = null;
  private lastAttemptMs = 0;

  constructor(private readonly stateDir: string) {
    try {
      const parsed = JSON.parse(readFileSync(join(stateDir, CACHE_FILE), "utf8")) as CacheFile;
      if (typeof parsed?.latest === "string" && typeof parsed?.checkedAtMs === "number") {
        this.cache = parsed;
        this.lastAttemptMs = parsed.checkedAtMs;
      }
    } catch {
      // No cache yet: the first status() call performs the first check.
    }
  }

  /** Best-known update status; refreshes from GitHub when the cache is stale. Never throws. */
  async status(): Promise<UpdateStatus> {
    const now = Date.now();
    const provablyStale = this.cache !== null && isNewerVersion(VERSION, this.cache.latest);
    const fresh = this.cache !== null && !provablyStale && now - this.cache.checkedAtMs < CHECK_INTERVAL_MS;
    if (!fresh && now - this.lastAttemptMs >= (provablyStale ? STALE_RETRY_MS : CHECK_INTERVAL_MS)) {
      this.lastAttemptMs = now;
      await this.refresh(now);
    }
    const updateAvailable = this.cache !== null && isNewerVersion(this.cache.latest, VERSION);
    const autoEnabled = existsSync(join(this.stateDir, AUTO_FLAG_FILE));
    const schedule = this.syncSchedule(now, updateAvailable && autoEnabled);
    return {
      current: VERSION,
      latest: this.cache?.latest ?? null,
      updateAvailable,
      releaseUrl: this.cache?.releaseUrl ?? null,
      notes: this.cache?.notes ?? null,
      checkedAt: this.cache ? new Date(this.cache.checkedAtMs).toISOString() : null,
      autoUpdate: {
        enabled: autoEnabled,
        scheduledVersion: schedule?.version ?? null,
        scheduledFor: schedule ? new Date(schedule.scheduledForMs).toISOString() : null,
      },
    };
  }

  /**
   * Keep the automatic-update plan in step with what is known:
   * plan when a newer release exists and auto-update is on; drop the
   * plan when it no longer points past the running version.
   */
  private syncSchedule(now: number, shouldPlan: boolean): ScheduleFile | null {
    const path = join(this.stateDir, SCHEDULE_FILE);
    let existing: ScheduleFile | null = null;
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8")) as ScheduleFile;
      if (typeof parsed?.version === "string" && typeof parsed?.scheduledForMs === "number") {
        existing = parsed;
      }
    } catch {
      // No plan on disk.
    }
    if (existing && !isNewerVersion(existing.version, VERSION)) {
      try {
        rmSync(path, { force: true });
      } catch {
        // Read-only state dir: a stale plan file is harmless; the
        // installer compares versions before acting.
      }
      existing = null;
    }
    if (shouldPlan && this.cache && (!existing || existing.version !== this.cache.latest)) {
      existing = {
        version: this.cache.latest,
        releaseUrl: this.cache.releaseUrl,
        scheduledForMs: now + AUTO_UPDATE_DELAY_MS,
      };
      try {
        mkdirSync(this.stateDir, { recursive: true });
        writeFileSync(path, JSON.stringify(existing), "utf8");
      } catch {
        // As above: planning is best-effort, never a hard failure.
      }
    }
    return existing;
  }

  private async refresh(now: number): Promise<void> {
    try {
      const res = await fetch(LATEST_URL, {
        headers: { "User-Agent": `relay-anywhere-mcp/${VERSION}`, Accept: "application/vnd.github+json" },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!res.ok) return;
      const data = (await res.json()) as { tag_name?: unknown; html_url?: unknown; body?: unknown };
      if (typeof data.tag_name !== "string") return;
      this.cache = {
        checkedAtMs: now,
        latest: data.tag_name.replace(/^v/, ""),
        releaseUrl: typeof data.html_url === "string" ? data.html_url : null,
        notes: firstLineSummary(data.body),
      };
      try {
        mkdirSync(this.stateDir, { recursive: true });
        writeFileSync(join(this.stateDir, CACHE_FILE), JSON.stringify(this.cache), "utf8");
      } catch {
        // A read-only state dir must not break the check itself.
      }
    } catch {
      // Offline or GitHub unreachable: keep the last known answer.
    }
  }
}
