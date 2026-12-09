# Desktop browser component

The browser that ships with a relay desktop session. It exists because a
stock server-side browser announces itself: a headless user agent, a
software renderer's name in WebGL, a blank profile with no history.
Sites with device checks (DataDome and similar) refuse it before any
page loads, even from a clean IP.

This component gives the desktop a browser with a believable, stable
device identity:

- **One identity, pinned.** On first run, a device identity is drawn
  from real device distributions (Camoufox's fpgen) and stored in the
  state dir. Every later launch presents the same device — same user
  agent, screen, GPU, fonts and voices — instead of a stranger's face
  every session.
- **A persistent profile.** Cookies, history and site data live in the
  state dir and carry over between sessions, like a real person's
  browser that has been places before.
- **Human input timing.** Mouse and keyboard go through Camoufox's
  humanized driver curves.

## Layout

State lives in `~/.relay-anywhere/browser/` (override with
`RELAY_BROWSER_HOME`):

- `identity.json` — the pinned device identity (mode 0600)
- `profile/` — the persistent browser profile
- `venv/` — the component's own Python environment

## Usage

Installed by `install.sh` (skip with `--no-browser`). Inside the
desktop session:

```sh
relay-browser                 # open the browser
relay-browser https://example.com
```

## Files

- `identity.py` — the pinned identity store (create once, reuse)
- `launch.py` — the launcher: identity + persistent profile + browser
- `relay-browser.sh` — the `relay-browser` command wrapper
- `requirements.txt` — pinned Camoufox/Playwright pair; the two must
  move together (driver protocol and browser build are matched)
- `test_identity.py` — unit tests for the identity store

## Limits

This fixes the browser's presented identity only. It does not change
the machine's network exit, and it does not solve interactive
challenges (sliders, click-the-image). A site that distrusts the exit
IP itself will still refuse the machine no matter how the browser
presents.
