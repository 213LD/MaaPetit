"""Offline unit tests for shared wheel staging and scripts/package_linux.py helpers."""
from __future__ import annotations

import json
from pathlib import Path
import tarfile
import tempfile
import unittest

import package_linux
import release


class TestPackageLinuxHelpers(unittest.TestCase):
    def test_stage_maafw_from_wheels_moves_libs_agent_binary_and_license(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            site = root / "site-packages"
            (site / "maa/bin/plugins").mkdir(parents=True)
            (site / "maa/bin/libMaaFramework.so").write_bytes(b"fake-so")
            (site / "maa/bin/libonnxruntime.so.1").write_bytes(b"fake-ort")
            (site / "maa/bin/plugins/MaaPluginDemo.dll").write_bytes(b"demo")
            (site / "MaaAgentBinary").mkdir(parents=True)
            (site / "MaaAgentBinary/agent_bin").write_bytes(b"bin-data")
            (site / "maafw-5.14.2.dist-info/licenses").mkdir(parents=True)
            (site / "maafw-5.14.2.dist-info/licenses/LICENSE.md").write_bytes(b"LGPL-3.0")

            out = root / "stage"
            release.stage_maafw_from_wheels(site, out, "5.14.2")

            self.assertFalse((site / "maa/bin").exists())
            self.assertFalse((site / "MaaAgentBinary").exists())
            self.assertFalse((out / "maafw/plugins").exists())
            self.assertEqual((out / "maafw/libMaaFramework.so").read_bytes(), b"fake-so")
            self.assertEqual((out / "maafw/libonnxruntime.so.1").read_bytes(), b"fake-ort")
            self.assertEqual((out / "maafw/MaaAgentBinary/agent_bin").read_bytes(), b"bin-data")
            self.assertEqual((out / "licenses/MaaFramework-LGPL-3.0.md").read_bytes(), b"LGPL-3.0")
            integrity = json.loads((out / "maafw/integrity.json").read_text(encoding="utf-8"))
            self.assertEqual(integrity["maafw_version"], "5.14.2")
            self.assertEqual(sorted(integrity["files"]), ["libMaaFramework.so", "libonnxruntime.so.1"])

    def test_stage_maafw_from_wheels_requires_license_file(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            site = root / "site-packages"
            (site / "maa/bin").mkdir(parents=True)
            (site / "maa/bin/libMaaFramework.so").write_bytes(b"fake-so")
            with self.assertRaises(FileNotFoundError):
                release.stage_maafw_from_wheels(site, root / "stage", "5.14.2")

    def test_collect_tar_entries_and_write_tar_gz_excludes_runtime_junk(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            stage = root / "stage"
            (stage / "agent/__pycache__").mkdir(parents=True)
            (stage / "debug").mkdir(parents=True)
            (stage / "debug_exports").mkdir(parents=True)
            (stage / "cache").mkdir(parents=True)
            (stage / "maafw").mkdir(parents=True)

            (stage / "MaaPetit").write_bytes(b"elf")
            (stage / "MaaPetit.sh").write_text(package_linux.LAUNCHER_SCRIPT, encoding="utf-8", newline="\n")
            (stage / "interface.json").write_text('{"version": "0.2.5-beta.1"}', encoding="utf-8")
            (stage / "agent/main.py").write_text("print('ok')\n", encoding="utf-8")
            (stage / "agent/__pycache__/main.cpython-312.pyc").write_bytes(b"pyc")
            (stage / "debug/maa.log").write_text("log", encoding="utf-8")
            (stage / "debug_exports/bundle.zip").write_bytes(b"zip")
            (stage / "cache/tmp.dat").write_text("tmp", encoding="utf-8")
            (stage / "maafw/libMaaFramework.so").write_bytes(b"so")

            entries = package_linux.collect_tar_entries(stage)
            rel_names = [p.relative_to(stage).as_posix() for p in entries]
            self.assertEqual(
                rel_names,
                ["MaaPetit", "MaaPetit.sh", "agent/main.py", "interface.json", "maafw/libMaaFramework.so"],
            )

            tar_path = root / "artifacts/MaaPetit-v0.2.5-beta.1-linux-x86_64.tar.gz"
            package_linux.write_tar_gz(tar_path, entries, stage)
            self.assertTrue(tar_path.is_file())
            with tarfile.open(tar_path, "r:gz") as tar:
                members = tar.getnames()
                self.assertEqual(sorted(members), rel_names)
                for member in tar.getmembers():
                    self.assertEqual(member.uid, 0)
                    self.assertEqual(member.gid, 0)


if __name__ == "__main__":
    unittest.main()
