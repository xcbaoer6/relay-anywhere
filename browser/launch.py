"""Launch the relay desktop browser with its pinned identity.

Run this inside the desktop session (it is what the `relay-browser`
command installed by install.sh executes). The browser opens with:

- the pinned device identity from identity.py (same device every time),
- a persistent profile in the state dir (cookies and history carry over
  between sessions, like a real person's browser),
- humanized input timing (Camoufox's driver-level mouse/keyboard curves).

Headless mode is never used on a real desktop: when DISPLAY is present
the browser opens headed on it; on a display-less host it falls back to
Camoufox's virtual display. RELAY_BROWSER_HEADLESS=1 forces plain
headless for smoke checks only.
"""

from __future__ import annotations

import argparse
import os
import signal
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from identity import load_or_create_identity  # noqa: E402

DEFAULT_STATE_DIR = Path.home() / ".relay-anywhere" / "browser"


def _headless_mode() -> bool | str:
    if os.environ.get("RELAY_BROWSER_HEADLESS") == "1":
        return True
    if os.environ.get("DISPLAY"):
        return False
    return "virtual"


def main() -> int:
    parser = argparse.ArgumentParser(description="Relay desktop browser")
    parser.add_argument("url", nargs="?", default="about:home",
                        help="page to open (default: about:home)")
    parser.add_argument("--state-dir", type=Path, default=DEFAULT_STATE_DIR,
                        help="browser state dir (identity + profile)")
    args = parser.parse_args()

    from camoufox.sync_api import Camoufox

    identity = load_or_create_identity(args.state_dir)
    profile_dir = args.state_dir / "profile"

    stop = False

    def _on_signal(_signum, _frame):
        nonlocal stop
        stop = True

    signal.signal(signal.SIGTERM, _on_signal)
    signal.signal(signal.SIGINT, _on_signal)

    with Camoufox(
        headless=_headless_mode(),
        humanize=True,
        fingerprint=identity,
        persistent_context=True,
        user_data_dir=str(profile_dir),
    ) as context:
        page = context.pages[0] if context.pages else context.new_page()
        if args.url != "about:home":
            page.goto(args.url)
        # Stay alive until the browser window is closed or we are stopped.
        while not stop and context.pages:
            page.wait_for_timeout(1000)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
