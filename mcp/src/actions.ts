// MCP tool registration: the mutating action tools.
//
// Two families, one gate. Semantic actions go through agent-desktop
// and are probed first, because they bypass the engine's ownership.
// Pointer actions ride the bridge's own control session, so the
// engine itself refuses them the moment a human takes over.

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { mapError, textResult, type ToolDeps } from "./tools.js";
import { MAX_TYPE_STDIN_BYTES } from "./adapters/agent-desktop.js";

const refArg = z.string().describe("Qualified ref from a snapshot, like @abc:e12");

export function registerActionTools(server: McpServer, deps: ToolDeps): void {
  const semantic =
    (fn: () => Promise<unknown>) =>
    async (): Promise<ReturnType<typeof textResult>> => {
      try {
        await deps.gate.requireAgentControl(true);
        return textResult(await fn());
      } catch (error) {
        return mapError(deps, error);
      }
    };

  const pointer =
    (fn: () => Promise<void>) =>
    async (): Promise<ReturnType<typeof textResult>> => {
      try {
        await deps.gate.requireAgentControl(false);
        await fn();
        return textResult({ applied: true });
      } catch (error) {
        return mapError(deps, error);
      }
    };

  server.registerTool(
    "click",
    { description: "Click an element by snapshot @ref (semantic press, physical fallback). Requires control.", inputSchema: { ref: refArg } },
    async ({ ref }) => semantic(() => deps.desktop.click(ref))(),
  );

  server.registerTool(
    "type_text",
    {
      description: "Type text into a text element by snapshot @ref. Requires control.",
      inputSchema: { ref: refArg, text: z.string().describe("The text to type") },
    },
    async ({ ref, text }) => semantic(() => deps.desktop.type(ref, text))(),
  );

  server.registerTool(
    "set_value",
    {
      description: "Set an element's value directly (fields, sliders, steppers) by snapshot @ref. Requires control.",
      inputSchema: { ref: refArg, value: z.string() },
    },
    async ({ ref, value }) => semantic(() => deps.desktop.setValue(ref, value))(),
  );

  server.registerTool(
    "press_key",
    {
      description:
        "Send a key or combo to the desktop, e.g. \"return\", \"escape\", \"ctrl+l\", \"alt+Tab\", \"ctrl+shift+t\". Requires control.",
      inputSchema: {
        combo: z.string(),
        window_id: z.string().optional().describe("Scope the key press to a window id"),
      },
    },
    async ({ combo, window_id }) => semantic(() => deps.desktop.press(combo, window_id))(),
  );

  server.registerTool(
    "scroll",
    {
      description: "Scroll an element by snapshot @ref. Requires control.",
      inputSchema: {
        ref: refArg,
        direction: z.enum(["up", "down", "left", "right"]),
        amount: z.number().int().min(1).max(50).optional().describe("Scroll amount, default 5"),
      },
    },
    async ({ ref, direction, amount }) => semantic(() => deps.desktop.scroll(ref, direction, amount ?? 5))(),
  );

  server.registerTool(
    "focus_window",
    {
      description: "Bring a window to the front and give it keyboard focus. Requires control.",
      inputSchema: { window_id: z.string().describe("Window id from list_windows") },
    },
    async ({ window_id }) => semantic(() => deps.desktop.focusWindow(window_id))(),
  );

  server.registerTool(
    "launch_app",
    {
      description: "Launch an application on the desktop by name or path, and activate its window. Requires control.",
      inputSchema: { app: z.string().describe("Application name or path, e.g. xfce4-terminal, thunar, chromium") },
    },
    async ({ app }) => semantic(() => deps.desktop.launch(app))(),
  );

  server.registerTool(
    "close_app",
    {
      description: "Quit an application gracefully by name. Check for unsaved work first. Requires control.",
      inputSchema: { app: z.string() },
    },
    async ({ app }) => semantic(() => deps.desktop.closeApp(app))(),
  );

  const frac = z.number().min(0).max(1).describe("Fraction of the screen, 0..1 from the top-left");

  server.registerTool(
    "pointer_click",
    {
      description:
        "Click at fractional screen coordinates through the relay channel. Use only for targets the accessibility tree cannot see (canvas, games, custom-drawn surfaces). Requires control.",
      inputSchema: {
        x: frac,
        y: frac,
        button: z.enum(["left", "middle", "right"]).optional(),
        double: z.boolean().optional(),
      },
    },
    async ({ x, y, button, double }) =>
      pointer(() => deps.relay.clickAt(x, y, button === "right" ? 3 : button === "middle" ? 2 : 1, double ?? false))(),
  );

  server.registerTool(
    "pointer_move",
    { description: "Move the pointer to fractional screen coordinates. Requires control.", inputSchema: { x: frac, y: frac } },
    async ({ x, y }) => pointer(() => deps.relay.moveTo(x, y))(),
  );

  server.registerTool(
    "pointer_type",
    {
      description:
        "Type text at the currently focused element. Click the target first. On X11, can use a focused accessible text field. Requires control.",
      inputSchema: { text: z.string() },
    },
    async ({ text }) => pointer(async () => {
      if (text === "") return;
      // screen-relay 0.1.6 reuses temporary X11 keycodes during text input.
      // agent-desktop 1.4.0 verifies delivery to a known text field.
      if (
        Buffer.byteLength(text, "utf8") <= MAX_TYPE_STDIN_BYTES &&
        (await deps.sessions.get()).backend === "x11"
      ) {
        const field = await deps.desktop.findFocusedTextField();
        if (field) {
          await deps.gate.requireAgentControl(true);
          await deps.desktop.type(field, text);
          return;
        }
      }
      await deps.relay.typeText(text);
    })(),
  );

  server.registerTool(
    "pointer_key",
    {
      description: "Send a key combo through the relay channel, e.g. \"ctrl+l\", \"Enter\", \"alt+F4\". Requires control.",
      inputSchema: { combo: z.string() },
    },
    async ({ combo }) => pointer(() => deps.relay.keyCombo(combo))(),
  );

  server.registerTool(
    "pointer_scroll",
    {
      description: "Scroll the wheel at fractional screen coordinates through the relay channel. Requires control.",
      inputSchema: { x: frac, y: frac, dy: z.number().describe("Wheel notches; positive scrolls down. One notch is a typical scroll step.") },
    },
    async ({ x, y, dy }) => pointer(() => deps.relay.wheel(x, y, dy))(),
  );
}
