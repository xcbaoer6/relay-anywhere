// MCP tool registration: the browser element-list tools.
//
// For anything inside a web page this is the default path, ahead of
// desktop snapshots and far ahead of screenshots: browser_snapshot
// returns the page's interactive elements with @refs, and the action
// tools address elements by ref — exact, cheap, no coordinate
// guessing. The browser runs headed on the desktop, so the human
// watching sees the same page. Screenshots are the last resort for
// surfaces no element list can see (native apps, canvas, images).

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { mapError, textResult, type ToolDeps } from "./tools.js";

const refArg = z
  .string()
  .describe("Element ref from browser_snapshot, like @e12. Refs go stale when the page changes; re-snapshot instead of guessing.");

export function registerBrowserTools(server: McpServer, deps: ToolDeps): void {
  const read =
    (fn: () => Promise<unknown>) =>
    async (): Promise<ReturnType<typeof textResult>> => {
      try {
        return textResult(await fn());
      } catch (error) {
        return mapError(deps, error);
      }
    };

  const mutate =
    (fn: () => Promise<unknown>) =>
    async (): Promise<ReturnType<typeof textResult>> => {
      try {
        await deps.gate.requireAgentControl(true);
        return textResult(await fn());
      } catch (error) {
        return mapError(deps, error);
      }
    };

  server.registerTool(
    "browser_open",
    {
      description:
        "Open a URL in the desktop's browser (headed, visible to the human watching). This is how web work starts: open, then browser_snapshot for the element list, then act by @ref. Requires control.",
      inputSchema: { url: z.string().describe("URL to open, e.g. https://example.com") },
    },
    async ({ url }) => mutate(() => deps.browser.open(url))(),
  );

  server.registerTool(
    "browser_snapshot",
    {
      description:
        "List the current web page's interactive elements with @refs (links, buttons, fields, menus), including iframe content. This is the default way to see a web page — always try it before any screenshot. Refs are valid only until the page changes. Read-only.",
      inputSchema: {
        include_static: z.boolean().optional().describe("Also include static text (page copy, results, messages)"),
        compact: z.boolean().optional().describe("Collapse empty structure to shrink the list"),
        urls: z.boolean().optional().describe("Include href URLs for links"),
        selector: z.string().optional().describe("Scope the list to a CSS selector, e.g. a form or dialog"),
        depth: z.number().int().min(1).max(30).optional().describe("Limit tree depth"),
      },
    },
    async ({ include_static, compact, urls, selector, depth }) =>
      read(() =>
        deps.browser.snapshot({
          interactiveOnly: include_static ? false : undefined,
          compact,
          urls,
          selector,
          depth,
        }),
      )(),
  );

  server.registerTool(
    "browser_click",
    {
      description: "Click a web page element by its browser_snapshot @ref. Exact — no coordinates. Requires control.",
      inputSchema: { ref: refArg },
    },
    async ({ ref }) => mutate(() => deps.browser.click(ref))(),
  );

  server.registerTool(
    "browser_fill",
    {
      description: "Clear a web form field and fill it with text, by @ref. Requires control.",
      inputSchema: { ref: refArg, text: z.string() },
    },
    async ({ ref, text }) => mutate(() => deps.browser.fill(ref, text))(),
  );

  server.registerTool(
    "browser_type",
    {
      description: "Type text into a web field by @ref, appending to what is there. Requires control.",
      inputSchema: { ref: refArg, text: z.string() },
    },
    async ({ ref, text }) => mutate(() => deps.browser.type(ref, text))(),
  );

  server.registerTool(
    "browser_press",
    {
      description: "Send a key to the web page, e.g. Enter, Tab, Escape, Control+a. Requires control.",
      inputSchema: { key: z.string() },
    },
    async ({ key }) => mutate(() => deps.browser.press(key))(),
  );

  server.registerTool(
    "browser_select",
    {
      description: "Choose option(s) in a web dropdown by @ref, by value or visible label. Requires control.",
      inputSchema: { ref: refArg, values: z.array(z.string()).min(1) },
    },
    async ({ ref, values }) => mutate(() => deps.browser.select(ref, values))(),
  );

  server.registerTool(
    "browser_check",
    {
      description: "Check or uncheck a web checkbox/radio by @ref. Requires control.",
      inputSchema: { ref: refArg, checked: z.boolean() },
    },
    async ({ ref, checked }) => mutate(() => deps.browser.check(ref, checked))(),
  );

  server.registerTool(
    "browser_scroll",
    {
      description: "Scroll the web page. After scrolling, re-snapshot: new elements may have loaded. Requires control.",
      inputSchema: {
        direction: z.enum(["up", "down", "left", "right"]),
        amount: z.number().int().min(1).max(5000).optional().describe("Pixels; omit for a page step"),
      },
    },
    async ({ direction, amount }) => mutate(() => deps.browser.scroll(direction, amount))(),
  );

  server.registerTool(
    "browser_wait",
    {
      description:
        "Wait for a page condition instead of sleeping or screenshotting: an element selector/@ref, text, or a load state (load, domcontentloaded, networkidle). Use after clicks that load content, then browser_snapshot. Read-only.",
      inputSchema: {
        target: z.string().optional().describe("Selector, @ref, or text to wait for"),
        load_state: z.enum(["load", "domcontentloaded", "networkidle"]).optional(),
      },
    },
    async ({ target, load_state }) =>
      read(() => (load_state ? deps.browser.waitLoad(load_state) : deps.browser.waitFor(target ?? "body")))(),
  );

  server.registerTool(
    "browser_get_text",
    {
      description: "Read text from the web page: one element by @ref, or the whole page body. Read-only.",
      inputSchema: { ref: refArg.optional() },
    },
    async ({ ref }) => read(() => deps.browser.getText(ref))(),
  );

  server.registerTool(
    "browser_status",
    {
      description: "Current browser page URL and title. Read-only.",
      inputSchema: {},
    },
    async () =>
      read(async () => ({ url: await deps.browser.getUrl(), title: await deps.browser.getTitle() }))(),
  );

  server.registerTool(
    "browser_find",
    {
      description:
        "Semantic fallback when you know an element's role and name but have no fresh @ref: find it and act in one step, e.g. role=button action=click name=Submit. Prefer browser_snapshot refs when you have them. Requires control for actions other than reading.",
      inputSchema: {
        role: z.string().describe("ARIA role, e.g. button, link, textbox"),
        action: z.string().describe("click, fill, type, hover, focus, check, uncheck, select, text, ..."),
        name: z.string().optional().describe("Accessible name to match"),
      },
    },
    async ({ role, action, name }) => mutate(() => deps.browser.find(role, action, name))(),
  );

  server.registerTool(
    "browser_close",
    {
      description: "Close the desktop browser. Login state stays in the bridge profile for next time. Requires control.",
      inputSchema: {},
    },
    async () => mutate(() => deps.browser.close())(),
  );
}
