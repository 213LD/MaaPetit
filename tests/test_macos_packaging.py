"""macOS bundle boundaries, dependency pins and release checksum validation."""
from pathlib import Path
import re
import sys
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
for extra in (ROOT / "src", ROOT / "scripts"):
    if str(extra) not in sys.path:
        sys.path.insert(0, str(extra))

import release
import release_macos
from maapetit.agent.runtime_paths import data_directory


class TestMacPackaging(unittest.TestCase):
    def test_runtime_lock_and_requirements_match(self):
        lock = release_macos.read_lock()
        self.assertEqual(lock["python_version"], "3.12.10")
        self.assertIn("opencv-python-headless", [w["package"] for w in lock["wheels"]])
        self.assertNotIn("opencv-python", [w["package"] for w in lock["wheels"]])

    def test_bundle_and_source_data_locations(self):
        source = Path("/tmp/maapetit-source")
        fake_home = Path("/tmp/maapetit-home")
        with mock.patch.dict("os.environ", {}, clear=True), \
             mock.patch.object(Path, "home", return_value=fake_home):
            self.assertEqual(data_directory(source), source)
            app = Path("/Applications/MaaPetit.app/Contents/Resources/runtime")
            self.assertEqual(data_directory(app), fake_home / "Library/Application Support/MXU")
        with mock.patch.dict("os.environ", {"MAAPETIT_DATA_DIR": "/tmp/maapetit-data"}):
            self.assertEqual(data_directory(source), Path("/tmp/maapetit-data"))

    def test_mcp_macos_running_detection(self):
        from maapetit import mcp as mcp_server

        with mock.patch.object(
            mcp_server.subprocess, "run",
            return_value=mock.Mock(returncode=0, stdout="/Applications/MaaPetit.app/Contents/MacOS/MaaPetit\n/usr/sbin/syslogd\n"),
        ):
            self.assertTrue(mcp_server._macos_running())
        with mock.patch.object(
            mcp_server.subprocess, "run",
            return_value=mock.Mock(returncode=0, stdout="/usr/sbin/syslogd\n/bin/zsh\n"),
        ):
            self.assertFalse(mcp_server._macos_running())
        with mock.patch.object(mcp_server.subprocess, "run", side_effect=OSError("blocked")):
            self.assertTrue(mcp_server._macos_running())

    def test_notarization_rejects_invalid_status_even_when_command_succeeds(self):
        with mock.patch.object(release_macos.subprocess, "run", return_value=mock.Mock(stdout='{"status": "Invalid"}')):
            with self.assertRaises(RuntimeError):
                release_macos.notarize(Path("MaaPetit.zip"), "notary-profile")

    def test_sign_supports_fixed_self_signed_certificate_without_timestamp(self):
        with mock.patch.object(release_macos.subprocess, "run") as run:
            release_macos.sign(Path("MaaPetit.app"), "MaaPetit Release Cert", executable=True, self_signed=True)
        cmd = run.call_args.args[0]
        self.assertIn("MaaPetit Release Cert", cmd)
        self.assertIn("--entitlements", cmd)
        self.assertNotIn("--timestamp", cmd)
        self.assertNotIn("runtime", cmd)

    def test_bundle_version_resolves_client_semver_not_relative_path(self):
        bundle_version = release.expected_client_version(ROOT).split("-")[0]
        self.assertRegex(bundle_version, r"^\d+\.\d+\.\d+$")
        self.assertNotIn("package.json", bundle_version)


if __name__ == "__main__":
    unittest.main()
