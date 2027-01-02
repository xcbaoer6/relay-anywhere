# relay-anywhere

[![relay-anywhere on Product Hunt](https://api.producthunt.com/widgets/embed-image/v1/featured.svg?post_id=1356858&theme=neutral)](https://www.producthunt.com/products/relay-anywhere?embed=true&utm_source=badge-featured&utm_medium=badge&utm_campaign=badge-relay-anywhere)

English | [简体中文](README.zh-CN.md)

**Turn your server into a TV — you and your agent, on the same couch, watching the same screen.**

When your agent is off working on a server, what are you doing?
Probably staring at log lines, guessing what it's up to,
guessing where it's stuck, guessing whether it actually finished.

relay-anywhere changes that picture. The server's desktop becomes
a live stream, and you watch it from a link. Every click your agent
makes, every word it types, every window it opens — you see it all,
like watching it work on a livestream. Want to lend a hand?
Click into the picture and the mouse and keyboard are yours;
the moment you take over, it stops and lets you drive.
And when it's done, it has to hand in a screenshot of the result.
No "trust me, it's fixed."

No client to install. No account to create.
**One link and a browser — that's the whole requirement.**
Phone, tablet, another computer: they all open the same screen.

## The three things it's best at

### Watching TV together

You and your agent look at the same desktop, the same picture.
It acts, you watch. You act, it watches. Neither side ever wonders
what the other just did. It's like casting your screen to the living-room
TV — except this "TV" can sit anywhere: a cloud server, a little box
at home, that old machine in the corner of the office.

### Watching your agent work, live

Give your agent one sentence and it goes to work: opening browsers,
filling forms, installing software, chasing down problems.
You watch the whole thing like a livestream, progress in plain sight.
If it starts heading the wrong way, you don't wait for a failure report —
you grab the controls on the spot and steer it back.
When it finishes, it calls `task_done` with a screenshot attached,
so you accept the work itself, not a promise.

### One link is all it takes

The watching side installs nothing. Send someone the link and they
watch in their browser. Want them to look but not touch? Issue a
view-only guest pass. Fine with them driving? Issue a control pass.
Guest passes expire on their own, and you can take one back any time —
no password changes, no kicking people offline.

## What else it does

- **Configurable presses** — once in control, open **More → Press behavior**.
  Long presses pan the view by default. Pick **Long press to right-click**
  for a right-click after half a second, or **Hold left button and drag**
  for an immediate press that lasts until you lift. Use it to hold a game
  button or drag a selection. Adding a second finger releases the button.
- **File transfer** — both directions between you and the host,
  no cloud-drive detour.
- **Clipboard images** — copy an image on one side, paste it on the other.
- **Desktop audio** — hear what the host is playing.
- **Window selection** — stream a single window instead of the whole desktop.
- **Reliable CJK typing** — long pastes and fast batches land
  character-for-character, nothing dropped, nothing mangled.
- **Many machines, one screen** — the portal lines them up,
  shows who's online, and you click the one you want to watch.
- **Ten languages** — the interface speaks English, Chinese, Japanese,
  Korean, German, French, Spanish, Portuguese, Russian and Traditional
  Chinese, switchable on the fly.
- **See your agent's pointer** — where it points, you see; the pointer
  even changes shape over text fields, instead of staying one arrow.
- **Responsive on weak networks** — when the connection struggles, the
  picture lightens itself and control stays snappy; when it recovers,
  clarity comes back on its own.
- **No more sudden blur** — scrolling and video no longer smear
  into mush.
- **Easier on the machine** — a still desktop costs almost nothing,
  so the host's strength goes to your agent's work.
- **Watch on iPhone too** — Safari opens the link and the stream
  just plays.

## Getting started

On the Linux machine you want to watch, grab this repository and run:

```sh
./install.sh
```

That's the whole ceremony. It installs the engine and the agent bridge,
starts everything, runs self-checks, and prints three things:
the **watch link** (open it and you're on the couch),
the **agent configuration** (paste it into your agent and it's connected),
and a **key** (the token, more below). From running the command
to watching TV: about ten minutes.

Once connected, your agent can do roughly what you can do with a mouse
and keyboard: see windows, read the interface, click buttons, type,
scroll, launch apps. Where the interface can't be read — a game,
a custom-drawn surface — it takes a screenshot and clicks by coordinates.
The full toolbox is listed below.

## House rules that keep it calm

- **There's only one remote control.** At any moment exactly one side
  is driving: your agent, or you in the browser. It never fights you
  for the mouse — the instant you take over, its actions stop and it
  says so plainly: a human has control.
- **The key shows its face once.** The token your agent uses to get in
  is displayed a single time when issued; the system keeps only its
  fingerprint (a hash). Lost it, or want it gone? One command revokes it,
  effective immediately, even for clients already connected.
  Think of it as changing the lock.
- **Updates knock first.** When a new version exists, your agent tells
  you and asks before updating — nothing swaps itself out overnight.
  Say yes and one command updates, rolling back on failure.
  Prefer hands-free? Auto-update exists, but even then it only installs
  while nobody is using the desktop. It will never interrupt your stream.
- **Guest passes expire.** What you share is always a temporary link,
  never your key. It runs out on its own, and you can revoke it early.

Manage keys on the host any time:

```sh
node /opt/relay-anywhere/mcp-bridge/dist/server.js token issue --name <name>
node /opt/relay-anywhere/mcp-bridge/dist/server.js token list
node /opt/relay-anywhere/mcp-bridge/dist/server.js token revoke <id-or-name>
```

One thing worth saying out loud: the token is the only key to the agent
entrance, and whoever holds it can direct an agent on this desktop.
Keep the port on networks you trust, or tuck it behind the same tunnel
or reverse proxy as the portal.

## The agent's toolbox

Once connected, your agent holds this set of tools:

- **See** — `list_windows`, `snapshot`, `find_element`, `get_element`
  read the interface structure; `screenshot` looks at the screen itself.
- **Act on elements** — `click`, `type_text`, `set_value`, `press_key`,
  `scroll`, `launch_app`, `close_app`, `focus_window`.
- **Act by coordinates** — `pointer_click`, `pointer_move`, `pointer_drag`,
  `pointer_type`, `pointer_key`, `pointer_scroll`, for surfaces the interface
  tree can't see. A key or a mouse button can be held down (`hold_ms`) for
  games and press-and-hold controls.
- **Mind the rules** — `control_request` / `control_release` /
  `control_status` manage who holds the remote; `task_done` closes
  the job with a screenshot of the result attached.

On connect, the server hands every agent an operating guide: look before
you act, re-check after each step, hand in a picture when you're done.
The rules aren't decoration — they're wired into how it works.

One quirk to know: on Linux, Chromium-based browsers only share their
interface structure when the desktop's accessibility setting is on.
`install.sh` turns it on for you; without it, browser windows are
invisible to the element tools (screenshots and coordinates still work).

The full setup is verified on Linux hosts today. Mac and Windows hosts
run the browser-watching path; agent control there is still to be verified.

## Advanced: setting up the TV yourself

The one command above is for most people. If you'd rather run the
deployment yourself, or your host hides behind NAT where the outside
world can't reach it, this part is for you.

### Same-origin deployment (form A)

The portal, viewer and engine share one HTTPS address. This is the
setup for full session access and guest passes. Run Caddy on the same
host as the engine and point your HTTPS hostname at it.

1. Build the static bundle with the [current Node.js LTS release](https://nodejs.org/en/download).

   ```sh
   npm ci
   npm run build
   ```

2. Start the engine, replacing `https://example.com` with your portal's
   actual HTTPS address.

   ```sh
   screen-relay up -d --audio-output off --mic off --public https://example.com
   ```

#### Caddyfile

Replace `example.com` with your hostname and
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
co-located engine as its local session automatically. The token lives
in your current browser profile. To share access, issue a guest pass
from the session details: a view-only pass can watch the desktop,
a control pass can also ask to drive.

### Cross-origin portal (form B)

When the portal uses a different origin, set the engine address when adding a
session. The engine must allow the portal origin for a session-token WebSocket.
Browser access to engine HTTP endpoints is subject to the engine's CORS policy.
The portal can still open the Viewer to attempt a WebSocket connection when
HTTP probing is unavailable. Issue temporary links through the same-origin
deployment.

### When the host lives on a private network

relay-anywhere only ever talks to an engine **address** — it doesn't care
how that address becomes reachable. If the host sits behind NAT or on a
network you don't control, pick one of these two tunnels. Both keep the
same-origin setup above; they only change what carries the traffic,
so nothing is degraded either way.

| Route | Pick it when | Who can open the address | Ready-made config |
| --- | --- | --- | --- |
| Cloudflare Tunnel | You want a stable public link you can bookmark and send to other people | Anyone with the link (the token and guest passes still guard the desktop) | [`deploy/examples/cloudflare-tunnel/`](deploy/examples/cloudflare-tunnel/) |
| Tailscale | Only you and your own devices should ever reach the desktop | Devices signed in to your tailnet — nothing is exposed to the public internet | [`deploy/examples/tailscale/`](deploy/examples/tailscale/) |

- **Cloudflare Tunnel** — `cloudflared` on the host dials out to
  Cloudflare and maps your hostname onto the local portal+engine
  origin. No inbound ports, address stays the same, guest passes keep
  working. A no-account quick tunnel exists for one-off trials. Steps
  and config: the README inside the folder above.
- **Tailscale** — the host joins your private tailnet and Tailscale
  Serve publishes the same origin under the host's tailnet name, with
  HTTPS. Safest option, but every viewing device (including anyone you
  send a guest pass to) must run Tailscale and be signed in — a portal
  opened from the public internet cannot reach tailnet addresses.
  Steps, config and this warning in full: the README inside the folder
  above.

### Embedding the picture in your own page

Want the desktop in a corner of a page you already have? Embed the
viewer, or draw the picture yourself and wire up the keyboard as well.
Both ways are in [`deploy/examples/embed/`](deploy/examples/embed/).

## Status

**v1.3.1 is released.** Bursts now retain completed frames when sampling runs out of time. Chromium can capture high-DPR mobile viewports directly at the requested smaller size.

Use the read-only MCP tool `screenshot_burst` for short animations that element lists cannot show. Try `{"reason":"Inspect a canvas transition","count":6,"interval_ms":250,"max_edge":960}`. Frames arrive in order with relative request times. Capture starts when called. Slow sources may delay frames.
[v1.3.1 release notes](https://github.com/xcbaoer6/relay-anywhere/releases/tag/v1.3.1).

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
