// MCP tool registration: read-only tools, control tools, and the
// evidence tool. Mutating action tools live in actions.ts. Every
// handler returns either a text/JSON result or a structured error
// whose `code` is stable enough for an agent to act on.

import { appendFileSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { AdapterError, type AgentDesktopAdapter } from "./adapters/agent-desktop.js";
import type { AgentBrowserAdapter } from "./adapters/agent-browser.js";
import type { MarksAdapter } from "./adapters/marks.js";
import { RelaySessionAdapter, relayReason } from "./adapters/relay-session.js";
import type { ControlGate } from "./ownership.js";
import type { SessionEnv } from "./session-env.js";
import type { UpdateChecker } from "./update-check.js";
import { VERSION } from "./version.js";

export interface ToolDeps {
  desktop: AgentDesktopAdapter;
  browser: AgentBrowserAdapter;
  marks: MarksAdapter;
  stateDir: string;
  relay: RelaySessionAdapter;
  gate: ControlGate;
  sessions: SessionEnv;
  updates: UpdateChecker;
}

type ToolResult = {
  content: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[];
  isError?: boolean;
};

export function textResult(value: unknown): ToolResult {
  return { content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }] };
}

export function errorResult(code: string, message: string): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify({ error: code, message }) }], isError: true };
}

export function imageResult(png: Uint8Array, note: string): ToolResult {
  return {
    content: [
      { type: "text", text: note },
      { type: "image", data: Buffer.from(png).toString("base64"), mimeType: "image/png" },
    ],
  };
}

/** Map any adapter/gate failure onto a stable tool error code. */
export function mapError(deps: ToolDeps, error: unknown): ToolResult {
  const gateCode = deps.gate.noteFailure(error);
  if (gateCode === "HUMAN_HAS_CONTROL") {
    return errorResult("HUMAN_HAS_CONTROL", "a human holds control of the desktop; wait until they release it, then call control_request again");
  }
  if (gateCode === "NO_CONTROL") {
    return errorResult("NO_CONTROL", "you do not hold control; call control_request first");
  }
  if (error instanceof AdapterError) {
    return errorResult(error.code, error.message);
  }
  const reason = relayReason(error);
  if (reason) return errorResult(reason.toUpperCase(), error instanceof Error ? error.message : reason);
  return errorResult("ERROR", error instanceof Error ? error.message : String(error));
}

export function registerCoreTools(server: McpServer, deps: ToolDeps, agentName: string): void {
  server.registerTool(
    "session_info",
    {
      description:
        "Describe the desktop session you are connected to: state, resolution, display, public viewer URL, and who currently holds control. Also reports the bridge version and, when a newer relay-anywhere release exists, an update notice — relay it to your user as the guide's Updates section requires. Read-only.",
      inputSchema: {},
    },
    async () => {
      try {
        const info = await deps.sessions.get();
        const control = deps.gate.status();
        return textResult({
          name: info.name,
          state: info.state,
          running: info.running,
          resolution: info.resolution,
          viewerUrl: info.publicUrl,
          control,
          version: VERSION,
          update: await deps.updates.status(control.state === "free"),
        });
      } catch (error) {
        return mapError(deps, error);
      }
    },
  );

  server.registerTool(
    "control_status",
    { description: "Who holds control of the desktop right now: free, agent (you), or human. Read-only.", inputSchema: {} },
    async () => textResult(deps.gate.status()),
  );

  server.registerTool(
    "control_request",
    {
      description:
        "Take control of the desktop so you can change things. Required before any mutating tool. Refused with HUMAN_HAS_CONTROL while a human is using the desktop — wait, do not retry in a loop.",
      inputSchema: {},
    },
    async () => {
      try {
        const surface = await deps.gate.request(agentName);
        return textResult({ control: "agent", surface });
      } catch (error) {
        return mapError(deps, error);
      }
    },
  );

  server.registerTool(
    "control_release",
    { description: "Give control of the desktop back when your task is done or paused.", inputSchema: {} },
    async () => {
      deps.gate.release();
      return textResult({ control: "free" });
    },
  );

  server.registerTool(
    "list_windows",
    { description: "List the desktop's windows with ids, app names, titles and bounds. Read-only.", inputSchema: {} },
    async () => {
      try {
        return textResult(await deps.desktop.listWindows());
      } catch (error) {
        return mapError(deps, error);
      }
    },
  );

  server.registerTool(
    "snapshot",
    {
      description:
        "Capture the accessibility tree of a window (or the focused window) as structured JSON with @refs. Refs are valid only for this snapshot. Prefer this over screenshots: it is precise and cheap. By default only interactive elements are returned; set include_static to also get static text (page copy, results, validation messages). Read-only.",
      inputSchema: {
        window_id: z.string().optional().describe("Window id from list_windows; omit for the focused window"),
        app: z.string().optional().describe("Filter to one application by name"),
        compact: z.boolean().optional().describe("Collapse single-child unnamed nodes to shrink the tree"),
        include_static: z.boolean().optional().describe("Include static text nodes, not just interactive elements"),
      },
    },
    async ({ window_id, app, compact, include_static }) => {
      try {
        return textResult(await deps.desktop.snapshot({ windowId: window_id, app, compact, interactiveOnly: include_static ? false : undefined }));
      } catch (error) {
        return mapError(deps, error);
      }
    },
  );

  server.registerTool(
    "find_element",
    {
      description: "Search the accessibility tree by role, name, value or text content, without a full snapshot. Read-only.",
      inputSchema: { query: z.string().describe("Text or role to search for") },
    },
    async ({ query }) => {
      try {
        return textResult(await deps.desktop.find(query));
      } catch (error) {
        return mapError(deps, error);
      }
    },
  );

  server.registerTool(
    "get_element",
    {
      description: "Read one element property (text, value, title, bounds, role, states) by its snapshot @ref. Read-only.",
      inputSchema: {
        ref: z.string().describe("Qualified ref from a snapshot, like @abc:e12"),
        property: z.string().optional().describe("text (default), value, title, bounds, role, or states"),
      },
    },
    async ({ ref, property }) => {
      try {
        return textResult(await deps.desktop.get(ref, property ?? "text"));
      } catch (error) {
        return mapError(deps, error);
      }
    },
  );

  server.registerTool(
    "screenshot",
    {
      description:
        "LAST RESORT. Take a PNG screenshot only when no element list can see the target: a native app without an accessibility tree, canvas/games/custom-drawn surfaces, image content, or after browser_snapshot/snapshot errored. For web pages use browser_snapshot; for native windows use snapshot. Every screenshot is logged with its reason. Read-only.",
      inputSchema: {
        window_id: z.string().optional().describe("Window id from list_windows"),
        reason: z
          .string()
          .describe("Why the element lists could not see this target (required; logged for fallback auditing)"),
      },
    },
    async ({ window_id, reason }) => {
      try {
        try {
          mkdirSync(deps.stateDir, { recursive: true });
          appendFileSync(
            join(deps.stateDir, "screenshot-fallback.jsonl"),
            JSON.stringify({ at: new Date().toISOString(), reason, windowId: window_id ?? null }) + "\n",
            "utf8",
          );
        } catch {
          // Logging must never block the fallback itself.
        }
        if (window_id) {
          const file = join(tmpdir(), `relay-mcp-shot-${Date.now()}.png`);
          await deps.desktop.screenshotWindow(window_id, file);
          const png = readFileSync(file);
          unlinkSync(file);
          return imageResult(png, `window ${window_id}`);
        }
        const png = deps.relay.connected ? await deps.relay.screenshot() : await deps.relay.screenshotReadOnly();
        return imageResult(png, "full screen");
      } catch (error) {
        return mapError(deps, error);
      }
    },
  );

  server.registerTool(
    "task_done",
    {
      description:
        "Finish a task with proof: captures a fresh full-screen screenshot of the result and returns it as the completion record, with your note. Never claim completion without calling this.",
      inputSchema: { note: z.string().describe("Plain-language summary of what was done and verified") },
    },
    async ({ note }) => {
      try {
        const png = deps.relay.connected ? await deps.relay.screenshot() : await deps.relay.screenshotReadOnly();
        return imageResult(png, `task complete: ${note}`);
      } catch (error) {
        return mapError(deps, error);
      }
    },
  );
}
