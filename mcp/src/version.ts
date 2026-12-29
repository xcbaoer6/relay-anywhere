// The bridge version, read from this package's package.json so the
// two cannot drift. server.ts reports it on /health and in the MCP
// handshake; update-check.ts compares it against the latest published
// release; install.sh --update rolls back unless /health reports the
// release it just installed.
import { createRequire } from "node:module";

export const VERSION: string = createRequire(import.meta.url)("../package.json").version;
