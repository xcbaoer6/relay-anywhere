// Composition root for the relay-anywhere MCP bridge.
//
// One bridge serves one desktop. It binds localhost only; putting it
// on a public origin is the deployment layer's job, under the same
// origin as the viewer. Every /mcp request must carry a Bearer token
// from the bridge's own token store. Token administration is a CLI
// subcommand of this same binary:
//
//   relay-anywhere-mcp-bridge token issue --name <name>
//   relay-anywhere-mcp-bridge token list
//   relay-anywhere-mcp-bridge token revoke <id-or-name>

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { loadConfig } from "./config.js";
import { TokenStore } from "./tokens.js";
import { SessionEnv } from "./session-env.js";
import { AgentDesktopAdapter } from "./adapters/agent-desktop.js";
import { AgentBrowserAdapter } from "./adapters/agent-browser.js";
import { MarksAdapter } from "./adapters/marks.js";
import { RelaySessionAdapter } from "./adapters/relay-session.js";
import { ControlGate } from "./ownership.js";
import { GUIDE } from "./guide.js";
import { registerCoreTools, type ToolDeps } from "./tools.js";
import { registerActionTools } from "./actions.js";
import { registerBrowserTools } from "./browser-tools.js";
import { registerMarksTools } from "./marks-tools.js";
import { VERSION } from "./version.js";
import { UpdateChecker } from "./update-check.js";

function runTokenCli(store: TokenStore, argv: string[]): boolean {
  if (argv[0] !== "token") return false;
  const [, sub, ...rest] = argv;
  if (sub === "issue") {
    const nameIdx = rest.indexOf("--name");
    const name = nameIdx >= 0 ? rest[nameIdx + 1] : "agent";
    const { record, plaintext } = store.issue(name ?? "agent");
    console.log(JSON.stringify({ id: record.id, name: record.name, token: plaintext }));
    return true;
  }
  if (sub === "list") {
    console.log(JSON.stringify(store.list(), null, 2));
    return true;
  }
  if (sub === "revoke" && rest[0]) {
    console.log(JSON.stringify({ revoked: store.revoke(rest[0]) }));
    return true;
  }
  console.error("usage: token issue --name <name> | token list | token revoke <id-or-name>");
  process.exit(2);
}

function buildMcpServer(deps: ToolDeps, agentName: string): McpServer {
  const server = new McpServer(
    { name: "relay-anywhere", version: VERSION },
    { instructions: GUIDE },
  );
  server.registerResource(
    "guide",
    "relay://guide",
    { description: "How to operate this desktop: control, verification, proof, and when to stop.", mimeType: "text/plain" },
    async (uri) => ({ contents: [{ uri: uri.href, text: GUIDE }] }),
  );
  registerCoreTools(server, deps, agentName);
  registerActionTools(server, deps);
  registerBrowserTools(server, deps);
  registerMarksTools(server, deps);
  return server;
}

async function main(): Promise<void> {
  const config = loadConfig();
  const store = new TokenStore(config.stateDir);
  if (runTokenCli(store, process.argv.slice(2))) return;

  const sessions = new SessionEnv(config.screenRelayBin, config.adapterTimeoutMs);
  const deps: ToolDeps = {
    desktop: new AgentDesktopAdapter(config.agentDesktopBin, sessions, config.adapterTimeoutMs),
    browser: new AgentBrowserAdapter(config.agentBrowserBin, sessions, config.adapterTimeoutMs, config.stateDir),
    marks: new MarksAdapter(config.stateDir),
    stateDir: config.stateDir,
    relay: new RelaySessionAdapter(sessions),
    gate: null as unknown as ControlGate,
    sessions,
    updates: new UpdateChecker(config.stateDir),
  };
  deps.gate = new ControlGate(deps.relay);
  // Persist the control state in the state dir on every change (and
  // once at startup): the installer's automatic mode reads
  // control-state.json to apply an update only while the desktop is
  // idle, never in the middle of a session.
  const persistControlState = (): void => {
    try {
      mkdirSync(config.stateDir, { recursive: true });
      writeFileSync(
        join(config.stateDir, "control-state.json"),
        JSON.stringify({ state: deps.gate.status().state, updatedAtMs: Date.now() }),
        "utf8",
      );
    } catch {
      // Best effort: a read-only state dir must not break the bridge.
    }
  };
  deps.gate.onChange = persistControlState;
  persistControlState();

  const transports = new Map<string, StreamableHTTPServerTransport>();

  const readBody = (req: IncomingMessage): Promise<unknown> =>
    new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c as Buffer));
      req.on("end", () => {
        if (chunks.length === 0) return resolve(undefined);
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        } catch (e) {
          reject(e as Error);
        }
      });
      req.on("error", reject);
    });

  const http = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (url.pathname === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, version: VERSION }));
        return;
      }
      if (url.pathname !== "/mcp") {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "not_found" }));
        return;
      }
      const auth = req.headers.authorization ?? "";
      const presented = auth.startsWith("Bearer ") ? auth.slice("Bearer ".length) : undefined;
      const record = store.verify(presented);
      if (!record) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      const sessionId = req.headers["mcp-session-id"];
      let transport = typeof sessionId === "string" ? transports.get(sessionId) : undefined;
      if (sessionId !== undefined && !transport) {
        // Streamable HTTP uses 404 to tell clients to initialize a new session.
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32001, message: "Session not found" },
        }));
        return;
      }
      const body = req.method === "POST" ? await readBody(req) : undefined;
      if (!transport) {
        if (req.method !== "POST" || !isInitializeRequest(body)) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "no_session" }));
          return;
        }
        transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (id) => {
            transports.set(id, transport as StreamableHTTPServerTransport);
          },
        });
        transport.onclose = () => {
          if (transport?.sessionId) transports.delete(transport.sessionId);
        };
        const server = buildMcpServer(deps, record.name);
        await server.connect(transport);
      }
      await transport.handleRequest(req, res, body);
    } catch (error) {
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "internal", message: error instanceof Error ? error.message : String(error) }));
      }
    }
  });

  http.listen(config.port, "127.0.0.1", () => {
    console.log(`relay-anywhere-mcp bridge ${VERSION} listening on 127.0.0.1:${config.port}`);
  });
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
