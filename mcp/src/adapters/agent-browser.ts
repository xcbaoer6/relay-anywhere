// Adapter for agent-browser (vercel-labs, Apache-2.0), pinned in
// mcp/package.json. It gives the agent a DOM element list for web
// pages: snapshot returns interactive elements with @refs, and actions
// address elements by ref instead of guessed screenshot coordinates.
//
// The browser runs headed inside the desktop session, so the human
// watching the desktop sees the same page the agent operates. One
// named session and one profile directory belong to this bridge; the
// profile persists logins across bridge restarts. The adapter is
// stateless beyond that: refs belong to the snapshot that issued them.

import { execFile } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { SessionEnv } from "../session-env.js";
import { AdapterError } from "./agent-desktop.js";

interface JsonEnvelope {
  success: boolean;
  data?: unknown;
  error?: string | { message?: string; code?: string } | null;
}

export interface BrowserSnapshotOptions {
  interactiveOnly?: boolean;
  compact?: boolean;
  urls?: boolean;
  selector?: string;
  depth?: number;
}

export class AgentBrowserAdapter {
  private readonly profileDir: string;

  constructor(
    private readonly bin: string,
    private readonly sessions: SessionEnv,
    private readonly timeoutMs: number,
    stateDir: string,
  ) {
    this.profileDir = join(stateDir, "browser-profile");
  }

  /** Run one CLI command with --json and return its data payload. */
  async run(args: string[]): Promise<unknown> {
    mkdirSync(this.profileDir, { recursive: true });
    const env = {
      ...(await this.sessions.childEnv()),
      AGENT_BROWSER_SESSION: "relay-anywhere",
      AGENT_BROWSER_PROFILE: this.profileDir,
      AGENT_BROWSER_HEADED: "1",
    };
    const stdout = await new Promise<string>((resolve, reject) => {
      execFile(
        this.bin,
        ["--json", ...args],
        { env, timeout: this.timeoutMs, maxBuffer: 16 * 1024 * 1024 },
        (error, out, stderr) => {
          if (out && out.trim().length > 0) {
            resolve(out);
            return;
          }
          reject(
            new AdapterError(
              "BROWSER_CLI_FAILED",
              `agent-browser ${args[0]} failed: ${stderr || (error ? error.message : "no output")}. ` +
                "If the browser binary is missing, run `agent-browser install` on the host.",
            ),
          );
        },
      );
    });
    let envelope: JsonEnvelope;
    try {
      envelope = JSON.parse(stdout) as JsonEnvelope;
    } catch {
      // Some commands print plain text even with --json; hand it back raw.
      return { output: stdout.trim() };
    }
    if (!envelope.success) {
      const err = envelope.error;
      const message = typeof err === "string" ? err : (err?.message ?? "agent-browser error");
      const code = typeof err === "object" && err?.code ? err.code : "BROWSER_ERROR";
      throw new AdapterError(code, message);
    }
    const data = envelope.data;
    if (data && typeof data === "object" && "lifecycle" in data) {
      const { lifecycle: _lifecycle, ...rest } = data as Record<string, unknown>;
      return rest;
    }
    return data;
  }

  open(url: string): Promise<unknown> {
    return this.run(["open", url]);
  }

  async snapshot(options: BrowserSnapshotOptions = {}): Promise<unknown> {
    const args = ["snapshot"];
    if (options.interactiveOnly !== false) args.push("-i");
    // Cursor-interactive elements (divs with onclick / cursor:pointer)
    // are real buttons in many web apps and games; always include them
    // so the list covers what a human would see as clickable.
    args.push("-C");
    if (options.compact) args.push("-c");
    if (options.urls) args.push("-u");
    if (options.selector) args.push("-s", options.selector);
    if (options.depth !== undefined) args.push("-d", String(options.depth));
    const data = (await this.run(args)) as { origin?: string; snapshot?: string } | unknown;
    // The refs map duplicates the snapshot text; returning both would
    // double the token cost of the cheapest path we have.
    if (data && typeof data === "object" && "snapshot" in data) {
      const d = data as { origin?: string; snapshot?: string };
      return { origin: d.origin, snapshot: d.snapshot };
    }
    return data;
  }

  click(ref: string): Promise<unknown> {
    return this.run(["click", ref]);
  }

  fill(ref: string, text: string): Promise<unknown> {
    return this.run(["fill", ref, text]);
  }

  type(ref: string, text: string): Promise<unknown> {
    return this.run(["type", ref, text]);
  }

  press(key: string): Promise<unknown> {
    return this.run(["press", key]);
  }

  select(ref: string, values: string[]): Promise<unknown> {
    return this.run(["select", ref, ...values]);
  }

  check(ref: string, checked: boolean): Promise<unknown> {
    return this.run([checked ? "check" : "uncheck", ref]);
  }

  scroll(direction: string, amount?: number): Promise<unknown> {
    const args = ["scroll", direction];
    if (amount !== undefined) args.push(String(amount));
    return this.run(args);
  }

  waitFor(target: string): Promise<unknown> {
    return this.run(["wait", target]);
  }

  waitLoad(state: string): Promise<unknown> {
    return this.run(["wait", "--load", state]);
  }

  getText(ref?: string): Promise<unknown> {
    return this.run(["get", "text", ref ?? "body"]);
  }

  getUrl(): Promise<unknown> {
    return this.run(["get", "url"]);
  }

  getTitle(): Promise<unknown> {
    return this.run(["get", "title"]);
  }

  find(role: string, action: string, name?: string): Promise<unknown> {
    const args = ["find", "role", role, action];
    if (name) args.push("--name", name);
    return this.run(args);
  }

  close(): Promise<unknown> {
    return this.run(["close"]);
  }
}
