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

**v0.1.1 is released** — a documentation-only update. New in this version:
a full Chinese edition of this README (`README.zh-CN.md`, with a language
switcher at the top of both files), and a "Legal Notice and Terms of Use"
section in both editions. No code changed — features, behaviour and known
limitations are identical to v0.1.0. It delivers the verified
end-to-end path:

1. A screen-relay session running on a host desktop.
2. The portal and viewer opened from a mobile or desktop browser.
3. Watch, take control, operate the desktop, release control — plus
   time-limited grant links that end on revocation or expiry.

The full path was exercised against a real screen-relay engine through a
public tunnel address for the release; see the
[v0.1.1 release notes](https://github.com/xcbaoer6/relay-anywhere/releases/tag/v0.1.1)
for what is included and the known limitations, stated plainly. Further
platform work is tracked in the repository issues as it is scoped.

## Quick start — working in about 10 minutes

You need three things: a **host** machine whose desktop will be controlled
(a Linux VM, sandbox or container, or a Mac/Windows PC), the
[screen-relay](https://github.com/vercel-labs/screen-relay) engine on that
host, and **any browser** on the side doing the controlling. No client app
to install, no account to create.

1. **Start the desktop session on the host.** Install screen-relay by
   following its own guide, then start it. For now, start it plainly —
   you will restart it with its public address in step 3:

   ```sh
   screen-relay up -d
   screen-relay status --show-token   # note the session token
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
   screen-relay up -d --public https://example.com
   ```

4. **Open the portal and add the session.** Append the token from
   step 1 to your address as a fragment — `https://example.com/#token=<token>`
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
   screen-relay up -d --public https://example.com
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

## Legal Notice and Terms of Use

1. **Permitted use only.** This software may be used solely for providing remote assistance to your own family members, and for personal study and research. All other uses are prohibited, including, without limitation, any commercial use and any provision of services to the public or to third parties.
2. **No commercial use.** No commercial use of this software or of any derivative work is permitted without the prior written authorization of the copyright holder (Sift Bao).
3. **Regional restriction.** This software is not provided in mainland China. No individual or organization located in mainland China may download, install, copy, or use this software.
4. **No warranty.** This software is provided "as is", without warranties of any kind, express or implied, including, without limitation, warranties of merchantability, fitness for a particular purpose, and non-infringement.
5. **Limitation of liability.** You use this software entirely at your own risk. In no event shall the copyright holder or any contributor be liable for any loss or damage arising from the use of or inability to use this software, including, without limitation, loss of data, damage to equipment, economic loss, and any direct, indirect, incidental, special, or consequential damages.
6. **Termination.** Any breach of the above terms terminates all rights granted to you automatically. You must cease all use immediately and destroy all copies in your possession.

By downloading, installing, or using this software, you acknowledge that you have read and agree to all of the above terms.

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

---

中文说明：本项目按 AGPLv3 开源，任何改动（包括拿去架设网络服务）都必须同样开源；
商业使用须事先获得版权人书面授权，详见上文。
