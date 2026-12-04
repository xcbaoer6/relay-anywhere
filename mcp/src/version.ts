// The bridge version, in exactly one place. server.ts reports it on
// /health and in the MCP handshake; update-check.ts compares it
// against the latest published release. Keep it in lock-step with
// this package's package.json version and the repository release tag.
export const VERSION = "0.3.0_2";
