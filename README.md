# relay-anywhere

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

Early stage. The first milestone is a verified end-to-end path:

1. A screen-relay session running on a host desktop.
2. The viewer opened from a mobile browser (Android and iOS).
3. Take control, operate the desktop, release control — documented with
   evidence, not just claims.

Further platform work (including additional host targets) is tracked in the
repository issues as it is scoped.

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

Open the portal, select **添加会话** (Add session), leave the engine address
empty and enter the session token shown by `screen-relay status --show-token`.
The portal stores the token in the current browser profile. Use a temporary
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

## Relationship to screen-relay

relay-anywhere is an independent companion project. It reuses the
screen-relay protocol and interoperates with upstream screen-relay, which is
licensed under Apache-2.0 by Vercel Labs. This project is not affiliated with
or endorsed by Vercel.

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
