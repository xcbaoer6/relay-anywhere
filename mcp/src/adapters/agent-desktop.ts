// Adapter for agent-desktop (vercel-labs, Apache-2.0), pinned at 1.4.0.
//
// Every call spawns the CLI inside the desktop session's environment and
// parses its JSON envelope (format version 2.7). The adapter is stateless:
// refs belong to the snapshot that produced them, exactly as upstream
// defines. Upstream errors are rethrown as AdapterError carrying the
// upstream code (STALE_REF, POLICY_DENIED, ...) so callers can map them
// without string matching.

import { execFile } from "node:child_process";
import type { SessionEnv } from "../session-env.js";

export class AdapterError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retry?: string,
  ) {
    super(message);
    this.name = "AdapterError";
  }
}

interface Envelope {
  ok: boolean;
  data?: unknown;
  error?: { code?: string; message?: string; disposition?: { retry?: string } };
}

interface FocusedFields {
  matches: { ref_id?: string; states?: string[] }[];
  total_matches: number;
}

// agent-desktop type --stdin reads at most 10,000 UTF-8 bytes.
export const MAX_TYPE_STDIN_BYTES = 10_000;
const UNEDITABLE_STATES = new Set(["disabled", "offscreen", "readonly", "secure"]);

export interface SnapshotOptions {
  windowId?: string;
  app?: string;
  interactiveOnly?: boolean;
  compact?: boolean;
}

export class AgentDesktopAdapter {
  constructor(
    private readonly bin: string,
    private readonly sessions: SessionEnv,
    private readonly timeoutMs: number,
  ) {}

  /** Run one CLI command and return its `data` payload. */
  async run(args: string[], input?: string): Promise<unknown> {
    const env = await this.sessions.childEnv();
    const stdout = await new Promise<string>((resolve, reject) => {
      const child = execFile(
        this.bin,
        args,
        { env, timeout: this.timeoutMs, maxBuffer: 16 * 1024 * 1024 },
        (error, out, stderr) => {
          // agent-desktop exits non-zero on handled errors but still prints
          // the envelope on stdout; prefer the envelope when one exists.
          if (out && out.trim().length > 0) {
            resolve(out);
            return;
          }
          reject(
            new AdapterError(
              "CLI_FAILED",
              `agent-desktop ${args[0]} failed: ${stderr || (error ? error.message : "no output")}`,
            ),
          );
        },
      );
      if (input !== undefined && child.stdin) {
        // The subprocess callback reports early exits and timeouts.
        child.stdin.on("error", () => {});
        child.stdin.end(input);
      }
    });
    let envelope: Envelope;
    try {
      envelope = JSON.parse(stdout) as Envelope;
    } catch {
      throw new AdapterError("BAD_ENVELOPE", `agent-desktop ${args[0]} returned unparseable output`);
    }
    if (!envelope.ok) {
      const err = envelope.error ?? {};
      throw new AdapterError(err.code ?? "UNKNOWN", err.message ?? "agent-desktop error", err.disposition?.retry);
    }
    return envelope.data;
  }

  status(): Promise<unknown> {
    return this.run(["status"]);
  }

  listWindows(): Promise<unknown> {
    return this.run(["list-windows"]);
  }

  snapshot(options: SnapshotOptions = {}): Promise<unknown> {
    const args = ["snapshot"];
    if (options.windowId) args.push("--window-id", options.windowId);
    if (options.app) args.push("--app", options.app);
    if (options.interactiveOnly !== false) args.push("-i");
    if (options.compact) args.push("--compact");
    return this.run(args);
  }

  find(query: string): Promise<unknown> {
    return this.run(["find", "--text", query]);
  }

  async findFocusedTextField(): Promise<string | undefined> {
    let result: FocusedFields | undefined;
    try {
      result = (await this.run([
        "find", "--role", "textfield", "--state", "focused", "--limit", "2",
      ])) as FocusedFields | undefined;
    } catch {
      // Coordinate input also works when the accessibility bus is unavailable.
      return undefined;
    }
    if (result?.total_matches !== 1 || result.matches?.length !== 1) return undefined;
    const field = result.matches[0];
    const states = field.states ?? [];
    if (!states.includes("focused") || states.some((state) => UNEDITABLE_STATES.has(state))) return undefined;
    return field.ref_id;
  }

  get(ref: string, property = "text"): Promise<unknown> {
    return this.run(["get", "--property", property, ref]);
  }

  /** Semantic-or-physical click. Headed is the bridge default: the bridge
   *  only calls this while it holds the relay control session. */
  click(ref: string): Promise<unknown> {
    return this.run(["click", "--headed", ref]);
  }

  type(ref: string, text: string): Promise<unknown> {
    if (text !== "" && Buffer.byteLength(text, "utf8") <= MAX_TYPE_STDIN_BYTES) {
      return this.run(["type", "--headed", "--stdin", ref], text);
    }
    return this.run(["type", "--headed", ref, text]);
  }

  setValue(ref: string, value: string): Promise<unknown> {
    return this.run(["set-value", ref, value]);
  }

  press(combo: string, windowId?: string): Promise<unknown> {
    const args = ["press", "--headed"];
    if (windowId) args.push("--window-id", windowId);
    args.push(combo);
    return this.run(args);
  }

  scroll(ref: string, direction: string, amount: number): Promise<unknown> {
    return this.run(["scroll", ref, "--direction", direction, "--amount", String(amount)]);
  }

  launch(app: string): Promise<unknown> {
    return this.run(["launch", "--headed", "--activate", app]);
  }

  closeApp(app: string): Promise<unknown> {
    return this.run(["close-app", app]);
  }

  /** Window screenshot as PNG bytes (written to a temp file by the CLI). */
  async screenshotWindow(windowId: string, file: string): Promise<void> {
    await this.run(["screenshot", "--window-id", windowId, file]);
  }

  /** Bring a window to the front and give it keyboard focus (headed). */
  focusWindow(windowId: string): Promise<unknown> {
    return this.run(["focus-window", "--headed", "--window-id", windowId]);
  }
}
