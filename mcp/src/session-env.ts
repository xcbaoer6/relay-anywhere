// Discovery of the live desktop session, via the screen-relay CLI's own
// status record. This is the single source for the session environment
// (DISPLAY, Xauthority, D-Bus, XDG dirs) that the agent-desktop adapter
// must inherit so it lands in the same graphical session as the desktop.

import { execFile } from "node:child_process";

export interface SessionInfo {
  name: string;
  state: string;
  running: boolean;
  backend?: string;
  display: string;
  xauthority: string;
  resolution: string;
  localUrl: string;
  publicUrl: string | null;
  tokenFile: string;
  environment: Record<string, string>;
}

interface StatusJson {
  session?: {
    name?: string;
    state?: string;
    running?: boolean;
    backend?: string;
    display?: string;
    xauthority?: string;
    resolution?: string;
    localUrl?: string;
    url?: string;
    tokenFile?: string;
    environment?: Record<string, string>;
  };
}

function runStatus(bin: string, timeoutMs: number): Promise<StatusJson> {
  return new Promise((resolve, reject) => {
    execFile(
      bin,
      ["status", "--json"],
      { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout) => {
        if (error) {
          reject(new Error(`screen-relay status failed: ${error.message}`));
          return;
        }
        try {
          resolve(JSON.parse(stdout) as StatusJson);
        } catch {
          reject(new Error("screen-relay status returned unparseable output"));
        }
      },
    );
  });
}

export class SessionEnv {
  private cached: SessionInfo | null = null;
  private cachedAt = 0;
  private static readonly TTL_MS = 30_000;

  constructor(
    private readonly bin: string,
    private readonly timeoutMs: number,
  ) {}

  /** Current session info; cached briefly, refreshed on demand or failure. */
  async get(force = false): Promise<SessionInfo> {
    const now = Date.now();
    if (!force && this.cached && now - this.cachedAt < SessionEnv.TTL_MS) {
      return this.cached;
    }
    const raw = await runStatus(this.bin, this.timeoutMs);
    const s = raw.session;
    if (!s || typeof s.display !== "string" || typeof s.tokenFile !== "string") {
      throw new Error("screen-relay reports no live session");
    }
    const info: SessionInfo = {
      name: s.name ?? "default",
      state: s.state ?? "unknown",
      running: s.running === true,
      backend: s.backend,
      display: s.display,
      xauthority: s.xauthority ?? "",
      resolution: s.resolution ?? "",
      localUrl: s.localUrl ?? "http://127.0.0.1:8080",
      publicUrl: s.url ?? null,
      tokenFile: s.tokenFile,
      environment: s.environment ?? {},
    };
    this.cached = info;
    this.cachedAt = now;
    return info;
  }

  invalidate(): void {
    this.cached = null;
    this.cachedAt = 0;
  }

  /** Environment for a child process that must join the desktop session. */
  async childEnv(): Promise<NodeJS.ProcessEnv> {
    const info = await this.get();
    return {
      ...process.env,
      DISPLAY: info.display,
      XAUTHORITY: info.xauthority,
      ...info.environment,
    };
  }
}
