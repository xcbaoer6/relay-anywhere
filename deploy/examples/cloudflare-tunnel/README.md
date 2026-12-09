# Cloudflare Tunnel route — a stable public address for your desktop

Use this route when the desktop lives on a machine without a public
address (home network, NAT, a cloud VM with no open ports) and you want
a **stable public HTTPS address** for it — one you can bookmark and use
for temporary grant links you send to other people.

How it works, in one paragraph: the screen-relay engine and the portal
run on the host as usual. A small local proxy (Caddy, config in this
folder) puts the portal and the engine on **one origin** on a loopback
port. `cloudflared` opens an outbound tunnel from the host to
Cloudflare and maps your public hostname onto that loopback port. No
inbound ports are opened anywhere; the connection is outbound-only.

You need: a Cloudflare account and a domain whose DNS is managed by
Cloudflare. Both are free for this use.

## Steps

1. **Build the portal** (once, on the host or any machine, then copy
   `dist/` to the host):

   ```sh
   npm ci
   npm run build
   ```

2. **Run Caddy with the Caddyfile from this folder.** Edit the `dist`
   path first. Caddy now serves the combined origin at
   `http://127.0.0.1:8081` — check it locally:

   ```sh
   caddy run --config Caddyfile --adapter caddyfile
   curl http://127.0.0.1:8081/   # should return the portal HTML
   ```

3. **Start the engine, telling it its public origin.** The origin must
   match the hostname you will use in step 4, exactly:

   ```sh
   screen-relay up -d --audio-output off --mic off --public https://desktop.example.com
   ```

4. **Create the tunnel and point your hostname at it:**

   ```sh
   cloudflared tunnel login
   cloudflared tunnel create relay-desktop
   cloudflared tunnel route dns relay-desktop desktop.example.com
   ```

   Copy `config.yml` from this folder to `~/.cloudflared/config.yml`
   and replace the tunnel UUID, the credentials-file path and the
   hostname with your real values.

5. **Run the tunnel:**

   ```sh
   cloudflared tunnel run relay-desktop
   ```

6. **Open the portal link in any browser:**
   `https://desktop.example.com/#token=<token>`, with the token from
   `screen-relay status --show-token`. The portal registers this
   origin's engine as its local session automatically; afterwards the
   plain address (no fragment) opens the same session list in that
   browser. Connect — you should see the live desktop. (Adding the
   session by hand with **添加会话**, engine address left empty, works
   too.)

## Just trying it out? Use a quick tunnel instead

No account and no domain are needed for a one-off trial:

```sh
cloudflared tunnel --url http://127.0.0.1:8081
```

cloudflared prints a random `https://<words>.trycloudflare.com`
address. Because the address changes on every start, restart the
engine with that exact address so the origins line up:

```sh
screen-relay down
screen-relay up -d --audio-output off --mic off --public https://<words>.trycloudflare.com
```

Then open `https://<words>.trycloudflare.com/#token=<token>` — the
portal registers the local session on first open, so the session list
is never empty on a fresh browser. The fragment is part of the
credential: anyone holding the full link holds the token, so share
the plain address plus a grant link instead when letting others in.

Quick tunnels have no uptime guarantee; use a named tunnel (above) for
anything you rely on.

## Notes

- Keep the engine itself on loopback (its default). The only things
  exposed are Caddy's loopback port (via the tunnel) — never publish
  the engine port directly.
- The session token is the key to the desktop. The tunnel makes the
  address public, so treat the token like a password, and prefer
  short-lived grant links when letting someone else in.
- If the portal loads but the desktop never connects, the usual cause
  is a `--public` origin that does not exactly match the hostname in
  the browser's address bar. Fix the engine side, not the tunnel.
- If the public address returns a blank page (an empty 200 response),
  the Caddyfile site address has been narrowed to a specific host. It
  must stay `:8081` with `bind 127.0.0.1`: the tunnel forwards the
  public hostname in the Host header, and Caddy matches sites by host,
  so a host-qualified site address never matches tunnel traffic.
