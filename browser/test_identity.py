"""Unit tests for the pinned identity store.

Run with the component venv (or any python3 >= 3.10):
    python3 -m unittest browser.test_identity
The fingerprint generator is stubbed: these tests cover the store's
contract (create once, reuse forever, private permissions), not the
generator itself.
"""

import json
import os
import stat
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import identity as identity_mod


class LoadOrCreateTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.state_dir = Path(self._tmp.name) / "browser"
        self.calls = 0

        def fake_generate():
            self.calls += 1
            return {"navigator": {"userAgent": "fake"}, "n": self.calls}

        self._orig = identity_mod._generate
        identity_mod._generate = fake_generate

    def tearDown(self):
        identity_mod._generate = self._orig
        self._tmp.cleanup()

    def test_creates_once_then_reuses(self):
        first = identity_mod.load_or_create_identity(self.state_dir)
        second = identity_mod.load_or_create_identity(self.state_dir)
        self.assertEqual(first, second)
        self.assertEqual(self.calls, 1)

    def test_identity_file_is_json_and_private(self):
        identity_mod.load_or_create_identity(self.state_dir)
        path = identity_mod.identity_path(self.state_dir)
        self.assertTrue(path.exists())
        self.assertEqual(json.loads(path.read_text())["n"], 1)
        mode = stat.S_IMODE(os.stat(path).st_mode)
        self.assertEqual(mode, 0o600)

    def test_state_dir_created_on_demand(self):
        self.assertFalse(self.state_dir.exists())
        identity_mod.load_or_create_identity(self.state_dir)
        self.assertTrue(self.state_dir.is_dir())


if __name__ == "__main__":
    unittest.main()
