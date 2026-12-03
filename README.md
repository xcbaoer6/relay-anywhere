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

## Running locally (deployment form A)

Form A is the primary deployment: the portal, the viewer and the engine
share one origin, so the browser reaches the engine without CORS.

1. Build the static bundle:

   ```sh
   npm install
   npm run build   # output in dist/
   ```

2. Put one reverse proxy in front: engine endpoints
   (`/capabilities`, `/metrics`, `/screenshot.png`, `/input`, `/clipboard`,
   `/grants/*`, and the WebSocket paths `/stream` and `/control`) go to the
   engine; everything else serves `dist/`. Sketch (Caddy syntax):

   ```caddy
   example.com {
     handle /capabilities /metrics /screenshot.png /input /clipboard /grants/* /stream /control {
       reverse_proxy 127.0.0.1:8080
     }
     handle {
       root * dist
       file_server
     }
   }
   ```

3. Open the portal, choose "quick connect", and paste the session token
   shown by `screen-relay status` on the host. Tokens are stored only in
   the browser on your own device; share sessions with the time-limited
   grant links instead of handing out the session token.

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
