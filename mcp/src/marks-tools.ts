// MCP tool registration: the visual marks (Set-of-Mark) tools.
//
// Second layer under the element lists: when a surface is canvas-drawn
// or its controls have no names, screen_marks detects the clickable
// places on screen locally and numbers them (@m1, @m2, ...); the agent
// clicks by number with click_mark. The screen capture stays inside
// the bridge — only the numbered list comes back, unless the agent
// explicitly asks for the annotated image to tell marks apart.

import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { imageResult, mapError, textResult, type ToolDeps } from "./tools.js";

export function registerMarksTools(server: McpServer, deps: ToolDeps): void {
  server.registerTool(
    "screen_marks",
    {
      description:
        "Detect and number every clickable place on the current screen (@m1, @m2, ... with exact centers), for canvas games, custom-drawn apps and unnamed controls that element lists cannot see. Try browser_snapshot / snapshot first; use this when they come back empty or nameless. Returns the numbered list only — no screenshot. Set annotate=true only when you cannot tell marks apart from the list; that returns the marked image and is logged. Read-only.",
      inputSchema: {
        annotate: z.boolean().optional().describe("Also return the screenshot with numbered boxes drawn"),
      },
    },
    async ({ annotate }) => {
      try {
        const png = deps.relay.connected ? await deps.relay.screenshot() : await deps.relay.screenshotReadOnly();
        const marks = await deps.marks.detect(png);
        if (!annotate) return textResult({ marks });
        try {
          mkdirSync(deps.stateDir, { recursive: true });
          appendFileSync(
            join(deps.stateDir, "screenshot-fallback.jsonl"),
            JSON.stringify({ at: new Date().toISOString(), reason: "screen_marks annotate", windowId: null }) + "\n",
            "utf8",
          );
        } catch {
          // Logging must never block the fallback itself.
        }
        const marked = await deps.marks.annotate(png, marks);
        return {
          content: [
            { type: "text" as const, text: JSON.stringify({ marks }, null, 2) },
            { type: "image" as const, data: Buffer.from(marked).toString("base64"), mimeType: "image/png" },
          ],
        };
      } catch (error) {
        return mapError(deps, error);
      }
    },
  );

  server.registerTool(
    "click_mark",
    {
      description:
        "Click a numbered mark from the latest screen_marks result, e.g. @m3. The bridge clicks the mark's exact center. Marks go stale when the screen changes; re-run screen_marks. Requires control.",
      inputSchema: {
        mark: z.string().describe("Mark id from screen_marks, like @m3"),
        double: z.boolean().optional(),
      },
    },
    async ({ mark, double }) => {
      try {
        await deps.gate.requireAgentControl(false);
        const found = deps.marks.resolve(mark);
        await deps.relay.clickAt(found.center.x, found.center.y, 1, double ?? false);
        return textResult({ applied: true, mark, center: found.center });
      } catch (error) {
        return mapError(deps, error);
      }
    },
  );
}
