// Update checker: compares the running bridge version against the
// latest published release and reports whether an update exists.
//
// Checks are rare (at most once per 24 hours), cached on disk in the
// state dir so a restart does not re-check, and fail silent: any
// network or parse error keeps the last known answer and never
// blocks or breaks a tool call. The checker only reads and reports;
// updating is a separate action (see the guide's Updates section).
//
// When the user has opted into automatic updates (an
// `auto-update.enabled` flag file in the state dir, created by
// `install.sh --auto-update`), a discovered release is reported as
// pending: the installer's timer installs it at the first moment
// the desktop is idle, never in the middle of a session. There is
// no schedule and no waiting period — this status is the report,
// the timer is the actor.
//
// Update channels: a host follows either the stable channel (the
// latest published release, GitHub's own notion) or the beta
// channel (the newest non-draft release, pre-releases included).
// The channel is chosen by `install.sh --channel <stable|beta>`,
// which writes an `update-channel` file into the state dir; the
// RELAY_UPDATE_CHANNEL environment variable overrides it. Each
// channel keeps its own cache file, so switching channels never
// mixes answers.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { VERSION } from "./version.js";

export type UpdateChannel = "stable" | "beta";

/**
 * Which channel this host follows: the RELAY_UPDATE_CHANNEL
 * environment variable wins, then the `update-channel` file in the
 * state dir (written by `install.sh --channel`), else stable.
 */
export function resolveUpdateChannel(
  stateDir: string,
  env: NodeJS.ProcessEnv = process.env,
): UpdateChannel {
  const fromEnv = env.RELAY_UPDATE_CHANNEL?.trim().toLowerCase();
  if (fromEnv === "beta" || fromEnv === "stable") return fromEnv;
  try {
    const fromFile = readFileSync(join(stateDir, CHANNEL_FILE), "utf8").trim().toLowerCase();
    if (fromFile === "beta" || fromFile === "stable") return fromFile;
  } catch {
    // No channel file: stable.
  }
  return "stable";
}

export interface UpdateStatus {
  /** The update channel this host follows. */
  channel: UpdateChannel;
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
  /** Automatic-update opt-in state and what it is waiting to install. */
  autoUpdate: {
    enabled: boolean;
    /** Version the automatic update will install at the first idle moment, when one is pending. */
    pendingVersion: string | null;
    /** True when a version is pending and only waiting for the desktop to go idle. */
    waitingIdle: boolean;
  };
}

const REPO = "xcbaoer6/relay-anywhere";
const LATEST_URL = `https://api.github.com/repos/${REPO}/releases/latest`;
const LIST_URL = `https://api.github.com/repos/${REPO}/releases?per_page=10`;
const CHANNEL_FILE = "update-channel";
const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** A cache whose latest is older than the running version is provably
 * stale (this build was installed after the check); re-checking it is
 * throttled to this shorter interval instead of the daily one. */
const STALE_RETRY_MS = 5 * 60 * 1000;
const FETCH_TIMEOUT_MS = 5000;
const AUTO_FLAG_FILE = "auto-update.enabled";

function cacheFileFor(channel: UpdateChannel): string {
  return channel === "beta" ? "update-check.beta.json" : "update-check.json";
}

interface CacheFile {
  checkedAtMs: number;
  latest: string;
  releaseUrl: string | null;
  notes: string | null;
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
  private readonly channel: UpdateChannel;

  constructor(private readonly stateDir: string) {
    this.channel = resolveUpdateChannel(stateDir);
    try {
      const parsed = JSON.parse(
        readFileSync(join(stateDir, cacheFileFor(this.channel)), "utf8"),
      ) as CacheFile;
      if (typeof parsed?.latest === "string" && typeof parsed?.checkedAtMs === "number") {
        this.cache = parsed;
        this.lastAttemptMs = parsed.checkedAtMs;
      }
    } catch {
      // No cache yet: the first status() call performs the first check.
    }
  }

  /**
   * Best-known update status; refreshes from GitHub when the cache is
   * stale. Never throws. `idle` says whether the desktop currently
   * has no control session: a pending automatic update reports
   * waitingIdle until it is true.
   */
  async status(idle: boolean): Promise<UpdateStatus> {
    const now = Date.now();
    const provablyStale = this.cache !== null && isNewerVersion(VERSION, this.cache.latest);
    const fresh = this.cache !== null && !provablyStale && now - this.cache.checkedAtMs < CHECK_INTERVAL_MS;
    if (!fresh && now - this.lastAttemptMs >= (provablyStale ? STALE_RETRY_MS : CHECK_INTERVAL_MS)) {
      this.lastAttemptMs = now;
      await this.refresh(now);
    }
    const updateAvailable = this.cache !== null && isNewerVersion(this.cache.latest, VERSION);
    const autoEnabled = existsSync(join(this.stateDir, AUTO_FLAG_FILE));
    const pendingVersion = autoEnabled && updateAvailable && this.cache ? this.cache.latest : null;
    return {
      channel: this.channel,
      current: VERSION,
      latest: this.cache?.latest ?? null,
      updateAvailable,
      releaseUrl: this.cache?.releaseUrl ?? null,
      notes: this.cache?.notes ?? null,
      checkedAt: this.cache ? new Date(this.cache.checkedAtMs).toISOString() : null,
      autoUpdate: {
        enabled: autoEnabled,
        pendingVersion,
        waitingIdle: pendingVersion !== null && !idle,
      },
    };
  }

  private async refresh(now: number): Promise<void> {
    try {
      const res = await fetch(this.channel === "beta" ? LIST_URL : LATEST_URL, {
        headers: { "User-Agent": `relay-anywhere-mcp/${VERSION}`, Accept: "application/vnd.github+json" },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!res.ok) return;
      const data = (await res.json()) as
        | { tag_name?: unknown; html_url?: unknown; body?: unknown; draft?: unknown }
        | Array<{ tag_name?: unknown; html_url?: unknown; body?: unknown; draft?: unknown }>;
      // Stable reads GitHub's /releases/latest object; beta reads the
      // release list (newest first) and takes the first non-draft,
      // pre-releases included — that is the whole point of the channel.
      const release = Array.isArray(data) ? data.find((entry) => entry?.draft !== true) : data;
      if (!release || typeof release.tag_name !== "string") return;
      this.cache = {
        checkedAtMs: now,
        latest: release.tag_name.replace(/^v/, ""),
        releaseUrl: typeof release.html_url === "string" ? release.html_url : null,
        notes: firstLineSummary(release.body),
      };
      try {
        mkdirSync(this.stateDir, { recursive: true });
        writeFileSync(join(this.stateDir, cacheFileFor(this.channel)), JSON.stringify(this.cache), "utf8");
      } catch {
        // A read-only state dir must not break the check itself.
      }
    } catch {
      // Offline or GitHub unreachable: keep the last known answer.
    }
  }
}
