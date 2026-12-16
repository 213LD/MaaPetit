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

    def test_macos_release_workflows_wire_fallback_retry_and_parallel_build(self):
        macos_wf = (ROOT / ".github/workflows/build-macos.yml").read_text(encoding="utf-8")
        windows_wf = (ROOT / ".github/workflows/build-windows.yml").read_text(encoding="utf-8")
        build_action = (ROOT / ".github/actions/build-macos-arm64/action.yml").read_text(encoding="utf-8")

        # Shared composite action pins minimum deployment target matching Info.plist (14.0)
        self.assertIn("MACOSX_DEPLOYMENT_TARGET", build_action)
        self.assertIn("default: '14.0'", build_action)
        self.assertIn("MaaPetit-macOS-ARM64", build_action)

        # build-macos.yml: primary macos-15 -> fallback macos-26 only when runner was not acquired
        self.assertIn("runs-on: macos-15", macos_wf)
        self.assertIn("runs-on: macos-26", macos_wf)
        self.assertIn('echo "acquired=true" >> "$GITHUB_OUTPUT"', macos_wf)
        self.assertIn("needs.build-primary.outputs.acquired != 'true'", macos_wf)
        self.assertIn("needs.build-fallback.outputs.acquired != 'true'", macos_wf)
        self.assertIn("gh workflow run build-macos.yml", macos_wf)
        self.assertIn("primary_built:", macos_wf)
        self.assertIn("fallback_built:", macos_wf)
        # In reusable workflows called from workflow_dispatch callers (build-windows.yml),
        # github.event_name is still 'workflow_dispatch', so gating must check publish_release directly.
        self.assertEqual(macos_wf.count("format('{0}', inputs.publish_release) != 'false'"), 2)
        self.assertNotIn("github.event_name == 'workflow_dispatch'", macos_wf)

        # build-windows.yml: macos builds in parallel with Windows (needs: prepare),
        # grants permissions required by reusable workflow, and defers upload to macos-publish
        macos_job = re.search(r"(?ms)^  macos:\n(.*?)(?=^  \S|\Z)", windows_wf)
        self.assertIsNotNone(macos_job)
        assert macos_job is not None
        self.assertIn("needs: prepare", macos_job.group(1))
        self.assertIn("publish_release: false", macos_job.group(1))
        self.assertIn("contents: write", macos_job.group(1))
        self.assertIn("actions: write", macos_job.group(1))

        macos_publish = re.search(r"(?ms)^  macos-publish:\n(.*?)(?=^  \S|\Z)", windows_wf)
        self.assertIsNotNone(macos_publish)
        assert macos_publish is not None
        self.assertIn("needs: [prepare, publish, macos]", macos_publish.group(1))
        self.assertIn("gh release upload", macos_publish.group(1))
        self.assertIn("gh workflow run build-macos.yml", macos_publish.group(1))

        # Integrity signing wiring stays intact across composite action, primary/fallback pools, and caller
        self.assertIn("INTEGRITY_SIGNING_KEY", build_action)
        self.assertIn("MAAPETIT_REQUIRE_INTEGRITY_SIGNATURE", build_action)
        self.assertEqual(macos_wf.count("integrity-signing-key:"), 2)
        self.assertEqual(macos_wf.count("require-integrity-signature:"), 2)
        self.assertIn("INTEGRITY_SIGNING_KEY", macos_job.group(1))


if __name__ == "__main__":
    unittest.main()
