# relay-anywhere

English | [简体中文](README.zh-CN.md)

**Control a desktop from anywhere — if it has a browser, it can be the controller.**

relay-anywhere builds on the [screen-relay](https://github.com/vercel-labs/screen-relay)
protocol by Vercel Labs. screen-relay streams a desktop (a Linux VM, sandbox or
container, or the signed-in desktop of a Mac or Windows PC) into a browser as
H.264 and lets humans and AI agents watch, click, type and take screenshots.

That means the controlling side was never tied to one platform: a phone, a
tablet, or another computer all open the same viewer page and drive the same
session. relay-anywhere is the home for that universal access layer — one
browser entry point, no per-platform client apps.

## Status

**v0.3.1 is released** — the phone viewer layout update: a tighter
portrait control deck, picture fit fixed in both orientations, and a
top bar that tucks into a draggable ball while you operate. It builds
on v0.3.0_2; the MCP bridge described below carries over unchanged.
relay-anywhere ships an MCP server that lets your own AI agent operate
the same desktop you watch in the browser:

- **One MCP, two ways to act.** Semantic control (read the accessibility
  tree, click and type by element) through an
  [agent-desktop](https://github.com/vercel-labs/agent-desktop) adapter,
  plus the relay's own screen channel for screenshots and raw pointer
  input where the tree is blind (canvas, games, custom-drawn surfaces).
- **One control owner at a time.** The agent, a person in the viewer and
  the host CLI share the engine's single control session. When a person
  takes control, the agent's writes stop with a clear
  `HUMAN_HAS_CONTROL` answer instead of fighting for the mouse.
- **Evidence, not claims.** The server hands every connected agent an
  operating guide: look before you act, re-check after each step, and
  finish with `task_done`, which attaches a fresh screenshot of the
  result to the completion report.
- **Token access.** The MCP endpoint is protected by bearer tokens that
  are stored hashed, shown once when issued, and revocable at any time;
  revocation takes effect immediately, including for connected clients.
- **One-command install.** `./install.sh` installs the engine, the
  semantic adapter and the MCP bridge on a Linux host, starts
  everything, runs self-checks, and prints the watch link, the MCP
  endpoint, the token and a ready-to-paste agent configuration.
- **Updates that find you.** The bridge checks for a newer release at
  most once a day. When one exists, `session_info` carries the notice
  and the operating guide makes the connected agent tell you and ask
  before updating — nothing replaces itself silently. On your yes,
  `./install.sh --update` rebuilds, restarts, health-checks and rolls
  back on failure. Prefer hands-free? `./install.sh --auto-update`
  registers a timer that checks every 10 minutes — and even then an
  update only installs at the first idle moment, never while the
  desktop is in use, and your agent can tell you one is waiting. An
  update restarts only the bridge; watching the desktop in a browser
  is not interrupted.

The verified paths now are:

1. A screen-relay session running on a host desktop.
2. The portal and viewer opened from a mobile or desktop browser.
3. Watch, take control, operate the desktop, release control — plus
   time-limited grant links that end on revocation or expiry.
4. An agent connected over MCP operating the same desktop under the
   same single-owner rule, with screenshot evidence for its work.

Both paths were exercised end to end against a real screen-relay engine
through a public tunnel address for this release; see the
[v0.3.1 release notes](https://github.com/xcbaoer6/relay-anywhere/releases/tag/v0.3.1)
for what is included and the known limitations, stated plainly.

## Quick start — working in about 10 minutes

You need three things: a **host** machine whose desktop will be controlled
(a Linux VM, sandbox or container, or a Mac/Windows PC), the
[screen-relay](https://github.com/vercel-labs/screen-relay) engine on that
host, and **any browser** on the side doing the controlling. No client app
to install, no account to create.

1. **Start the desktop session on the host.** Install screen-relay by
   following its own guide (version 0.2.0 or newer), then start it with
   desktop audio and microphone access disabled. Step 3 adds the public address:

   ```sh
   screen-relay up -d --audio-output off --mic off
   ```

2. **Build the portal** (on the host, or anywhere, then copy `dist/`
   to the host). Use the current Node.js LTS:

   ```sh
   npm ci
   npm run build
   ```

3. **Serve the portal and the engine from one address.** This is the
   one step that matters most: the portal page and the engine must
   share a single HTTPS origin, or the browser will not let the page
   fully talk to the engine (watching may work; control and share
   links will not). The Caddy setup in
   [Same-origin deployment (form A)](#same-origin-deployment-form-a)
   below does exactly this. Restart the engine with that address:

   ```sh
   screen-relay down
   screen-relay up -d --audio-output off --mic off --public https://example.com
   screen-relay status --show-token   # note the session token
   ```

4. **Open the portal and add the session.** Append the token from
   step 3 to your address as a fragment — `https://example.com/#token=<token>`
   — and open it: the portal registers this origin's engine as its
   local session automatically, and the plain address keeps working
   in that browser from then on. (Equivalently, open the plain address
   and choose **添加会话** (Add session), leave the engine address
   empty (same origin) and paste the token by hand.) Connect — you
   should see the live desktop; click into it to take control.

5. **Letting someone else in?** Open the session details and issue a
   temporary grant link instead of sharing your token. A viewing grant
   lets the recipient watch; a control grant also lets them take over.
   Grants expire on their own and can be revoked at any time.

Host has no public address, or you want to reach it from outside your
network? Pick one of the two [remote access recipes](#remote-access-recipes)
below — they change how the address in step 3 is reached, nothing else.

## Agent control over MCP

The MCP bridge runs on the host, next to the desktop session, and gives
an agent a single tool surface for the whole desktop:

- **See** — `list_windows`, `snapshot`, `find_element`, `get_element`
  read the accessibility tree; `screenshot` returns the actual screen.
- **Act semantically** — `click`, `type_text`, `set_value`, `press_key`,
  `scroll`, `launch_app`, `close_app`, `focus_window` work on elements.
- **Act by coordinates** — `pointer_click`, `pointer_move`,
  `pointer_type`, `pointer_key`, `pointer_scroll` go through the relay
  control session for surfaces the tree cannot see.
- **Stay honest** — `control_request` / `control_release` /
  `control_status` manage the single control owner, and `task_done`
  closes a task with a screenshot of the result attached.

**Install (Linux).** From a checkout of this repository:

```sh
./install.sh
```

The script installs Node.js 22 if needed, `screen-relay` and
`agent-desktop` (pinned), builds the bridge in `mcp/`, registers it as a
systemd service, starts the desktop session, runs self-checks, issues
the first MCP token and prints everything you need: the watch link, the
MCP endpoint (`http://127.0.0.1:8090/mcp` by default), the token, and
agent configuration in two forms — remote MCP for agents that support
HTTP servers, and a stdio shim (`mcp/dist/shim.js`) for agents that only
speak stdio. Connecting an agent is one paste of that configuration.

Manage tokens from the host at any time:

```sh
node /opt/relay-anywhere/mcp-bridge/dist/server.js token issue --name <name>
node /opt/relay-anywhere/mcp-bridge/dist/server.js token list
node /opt/relay-anywhere/mcp-bridge/dist/server.js token revoke <id-or-name>
```

Notes that matter:

- The token is the only credential for the MCP endpoint, and whoever
  holds it can drive the desktop through an agent. Keep the port on
  trusted networks, or put it behind the same tunnel or reverse proxy
  as the portal.
- On Linux, Chromium-based browsers publish their accessibility tree
  only when the desktop's assistive-technology setting is on;
  `install.sh` sets it. Without it, browser windows stay invisible to
  semantic control (screenshots and pointer tools still work).
- The fused MCP setup is verified on Linux hosts. macOS and Windows
  hosts run the browser path today; their MCP verification is pending.

## Same-origin deployment (form A)

The portal, viewer and engine share one HTTPS origin. This is the primary
deployment for full session access and temporary links. Run Caddy on the same
host as the engine and point your HTTPS hostname to Caddy.

1. Build the static bundle with the [current Node.js LTS release](https://nodejs.org/en/download).

   ```sh
   npm ci
   npm run build
   ```

2. Start the engine. Replace `https://example.com` with the exact HTTPS
   origin of your portal. The engine can stay on its default loopback address
   because Caddy runs on the same host.

   ```sh
   screen-relay up -d --audio-output off --mic off --public https://example.com
   ```

   The engine accepts the configured origin for browser requests. See
   [screen-relay's remote access guide](https://screen-relay.dev/docs/remote-access).

### Caddyfile

Replace `example.com` with the same hostname and
`/absolute/path/to/relay-anywhere/dist` with the absolute path to the build directory.

```caddy
example.com {
	@engine path /capabilities /metrics /screenshot.png /input /clipboard /grants/* /stream /control
	handle @engine {
		reverse_proxy 127.0.0.1:8080
	}
	handle {
		root * /absolute/path/to/relay-anywhere/dist
		file_server
	}
}
```

Validate the Caddyfile with `caddy validate --config Caddyfile --adapter caddyfile`
before reloading Caddy. Preserve the browser's `Origin`, `Authorization`
and WebSocket subprotocol headers when adding any proxy in front of Caddy.

Open the portal with the session token appended as a fragment —
`https://<your-origin>/#token=<token>`, the token shown by
`screen-relay status --show-token` — and the portal registers the
co-located engine as its local session automatically. (Selecting
**添加会话** (Add session), leaving the engine address empty and typing
the token by hand does the same thing.) The portal stores the token in
the current browser profile. Use a temporary
grant from the session details when sharing access. A recipient with a viewing
grant can see the desktop. A recipient with a control grant can also request
control.

## Cross-origin portal (form B)

When the portal uses a different origin, set the engine address when adding a
session. The engine must allow the portal origin for a session-token WebSocket.
Browser access to engine HTTP endpoints is subject to the engine's CORS policy.
The portal can still open the Viewer to attempt a WebSocket connection when
HTTP probing is unavailable. Issue temporary links through the same-origin
deployment.

## Remote access recipes

relay-anywhere only ever talks to an engine **address** — it does not
care how that address becomes reachable. If the host sits behind NAT or
on a network you do not control, use one of these two tunnels. Both keep
the full same-origin setup above; they only change what carries the
traffic, so nothing is degraded either way.

| Route | Pick it when | Who can open the address | Ready-made config |
| --- | --- | --- | --- |
| Cloudflare Tunnel | You want a stable public link you can bookmark and send to other people | Anyone with the link (the token and grants still guard the desktop) | [`deploy/examples/cloudflare-tunnel/`](deploy/examples/cloudflare-tunnel/) |
| Tailscale | Only you and your own devices should ever reach the desktop | Devices signed in to your tailnet — nothing is exposed to the public internet | [`deploy/examples/tailscale/`](deploy/examples/tailscale/) |

- **Cloudflare Tunnel** — `cloudflared` on the host dials out to
  Cloudflare and maps your hostname onto the local portal+engine
  origin. No inbound ports, address stays the same, grant links keep
  working. A no-account quick tunnel exists for one-off trials. Steps
  and config: the README inside the folder above.
- **Tailscale** — the host joins your private tailnet and Tailscale
  Serve publishes the same origin under the host's tailnet name, with
  HTTPS. Safest option, but every viewing device (including anyone you
  send a grant link to) must run Tailscale and be signed in — a portal
  opened from the public internet cannot reach tailnet addresses.
  Steps, config and this warning in full: the README inside the folder
  above.

## Relationship to screen-relay

relay-anywhere is an independent companion project. It reuses the
screen-relay protocol and interoperates with upstream screen-relay, which is
licensed under Apache-2.0 by Vercel Labs. This project is not affiliated with
or endorsed by Vercel.

## Hosting

[Hosted on CubePath](https://cubepath.com/?utm_source=open-source&utm_medium=referral&utm_campaign=hosted-on-cubepath)

## License — AGPLv3 + dual licensing

relay-anywhere is Copyright (C) 2026 Sift Bao (xcbaoer6).

It is free software, licensed under the **GNU Affero General Public License
v3.0** (see [LICENSE](LICENSE)). In plain terms:

- You may use, study, modify and redistribute it.
- If you modify it — including running a modified version as a network
  service for others — you **must** release your modifications under AGPLv3
  as well. There is no closed-source fork of this code.

**Commercial use requires a separate license.** If you want to use
relay-anywhere commercially without the obligations of the AGPL (for example,
inside a closed-source or paid product or service), you must obtain prior
written authorization from the copyright holder. Contact via GitHub:
[@xcbaoer6](https://github.com/xcbaoer6).

Use of this software is also subject to the Terms of Use — see the `TERMS.md` file in the repository root.

---

中文说明：本项目按 AGPLv3 开源，任何改动（包括拿去架设网络服务）都必须同样开源；
商业使用须事先获得版权人书面授权，详见上文。
