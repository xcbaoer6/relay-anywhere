// stdio shim: lets an agent that only speaks stdio MCP use a remote
// relay-anywhere bridge. It connects to the bridge over Streamable
// HTTP with the user's token and re-serves the same tools, resources
// and instructions on stdio, forwarding every call unchanged.
//
//   RELAY_MCP_URL=https://example.com/mcp RELAY_MCP_TOKEN=ramcp_...
//   relay-anywhere-mcp

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

async function main(): Promise<void> {
  const url = process.env.RELAY_MCP_URL;
  const token = process.env.RELAY_MCP_TOKEN;
  if (!url || !token) {
    console.error("RELAY_MCP_URL and RELAY_MCP_TOKEN must be set");
    process.exit(2);
  }
  const client = new Client({ name: "relay-anywhere-mcp-shim", version: "0.2.0" });
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  await client.connect(transport);

  const server = new Server(
    { name: "relay-anywhere", version: "0.2.0" },
    {
      capabilities: { tools: {}, resources: {} },
      instructions: client.getInstructions(),
    },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => client.listTools());
  server.setRequestHandler(CallToolRequestSchema, async (request) =>
    client.callTool({ name: request.params.name, arguments: request.params.arguments ?? {} }),
  );
  server.setRequestHandler(ListResourcesRequestSchema, async () => client.listResources());
  server.setRequestHandler(ReadResourceRequestSchema, async (request) =>
    client.readResource({ uri: request.params.uri }),
  );

  await server.connect(new StdioServerTransport());
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
