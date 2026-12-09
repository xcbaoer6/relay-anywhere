"""Pinned browser identity for the relay desktop browser.

The browser inside a streamed desktop session gives itself away when it
presents a fresh, incoherent device identity on every launch: a software
renderer's name in WebGL, a headless user agent, no browsing history.
This module gives the desktop browser ONE identity, generated once from
real device distributions (Camoufox/fpgen), stored in the state dir, and
reused on every launch, so the machine presents the same believable
device every time.

The identity file holds no credentials; it is still written 0600 because
a device's fingerprint is identifying information.
"""

from __future__ import annotations

import json
import os
import stat
from pathlib import Path

IDENTITY_FILE = "identity.json"


def identity_path(state_dir: Path) -> Path:
    return state_dir / IDENTITY_FILE


def _generate() -> dict:
    # Imported lazily: identity loading must stay cheap and importable
    # without the browser stack present (tests, provisioning checks).
    from camoufox.fingerprints import generate_fingerprint

    return generate_fingerprint(os="linux")


def load_or_create_identity(state_dir: Path) -> dict:
    """Return the pinned identity, generating and storing it on first use."""
    path = identity_path(state_dir)
    if path.exists():
        return json.loads(path.read_text(encoding="utf-8"))
    state_dir.mkdir(parents=True, exist_ok=True)
    identity = _generate()
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(identity), encoding="utf-8")
    os.chmod(tmp, stat.S_IRUSR | stat.S_IWUSR)
    tmp.replace(path)
    return identity


if __name__ == "__main__":
    # Provisioning entry used by install.sh: pin the identity at install
    # time so the very first desktop session already presents it.
    import sys

    state = Path(sys.argv[1]) if len(sys.argv) > 1 else Path.home() / ".relay-anywhere" / "browser"
    load_or_create_identity(state)
    print(identity_path(state))
