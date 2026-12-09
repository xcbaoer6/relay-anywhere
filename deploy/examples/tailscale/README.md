# Tailscale route — your desktop on your private network only

Use this route when the only people who should ever reach the desktop
are **you and your own devices**. Tailscale puts the host and your
phone/computer on one private, encrypted network (a "tailnet"). The
desktop is **never exposed to the public internet** — there is no
public address at all. This is the safest route, and the right default
for your own machines.

The trade-off: every device that opens the portal must run Tailscale
and be signed in to the same tailnet. That includes anyone you would
send a grant link to — if they are not in your tailnet, the link will
not open for them. To share with people outside your tailnet, use the
Cloudflare Tunnel route instead.

> **Warning — read this first.** The portal must be opened from
> *inside* the tailnet: a browser on a device with Tailscale running
> and signed in. A portal page hosted on the public internet cannot
> reach tailnet addresses, and neither can a phone with Tailscale
> stopped or signed out. If the page does not load at all, check
> Tailscale on the viewing device before changing anything else.

## Steps

1. **Install Tailscale on the host and on every viewing device**, and
   sign all of them in to the same tailnet (`tailscale up`). In the
   Tailscale admin console, make sure **MagicDNS** is on and **HTTPS
   certificates** are enabled (DNS settings) — Serve needs both.

2. **Build the portal** (once; copy `dist/` to the host if you build
   elsewhere):

   ```sh
   npm ci
   npm run build
   ```

3. **Run Caddy with the Caddyfile from this folder** (edit the `dist`
   path first). This puts the portal and the engine on one origin at
   `http://127.0.0.1:8081`, exactly like the Cloudflare route:

   ```sh
   caddy run --config Caddyfile --adapter caddyfile
   ```

4. **Start the engine, telling it its tailnet origin.** Your host's
   tailnet name looks like `desktop.example-tailnet.ts.net` — find it
   with `tailscale status`:

   ```sh
   screen-relay up -d --audio-output off --mic off --public https://desktop.example-tailnet.ts.net
   ```

5. **Publish the combined origin inside the tailnet with Serve:**

   ```sh
   tailscale serve --bg --https=443 http://127.0.0.1:8081
   tailscale serve status
   ```

   `tailscale-serve.json` in this folder is the same configuration in
   declarative form (what `tailscale serve status --json` reports; in
   container deployments it can be supplied via `TS_SERVE_CONFIG`).
   Replace the placeholder host name with your real tailnet name if
   you use the file.

6. **On a viewing device (Tailscale running), open
   `https://desktop.example-tailnet.ts.net/#token=<token>`,** with the
   token from `screen-relay status --show-token`. The portal registers
   this origin's engine as its local session automatically; afterwards
   the plain address opens the same session list in that browser.
   Connect — you should see the live desktop. (Adding the session by
   hand with **添加会话**, engine address left empty, works too.)

## Notes

- Serve terminates HTTPS with a certificate for your tailnet name and
  proxies WebSocket connections as well, so the viewer works exactly
  as in the same-origin deployment — no reduced mode.
- Leave Tailscale **Funnel** off for this route. Funnel publishes the
  service on the public internet, which is precisely what this route
  exists to avoid.
- Grant links work, but only for viewers inside the tailnet (see the
  warning above). The grant still expires and can be revoked as usual;
  the tailnet is an additional wall, not a replacement for the token.
- If the portal loads but the desktop never connects, check that the
  engine's `--public` origin exactly matches the tailnet name in the
  address bar.
- If the tailnet address returns a blank page (an empty 200
  response), the Caddyfile site address has been narrowed to a
  specific host. It must stay `:8081` with `bind 127.0.0.1`: Serve
  forwards the tailnet hostname in the Host header, and Caddy matches
  sites by host, so a host-qualified site address never matches
  Serve traffic.
