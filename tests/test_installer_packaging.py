"""NSIS structure and packaging integration with an optional compiler smoke test."""
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import unittest
import uuid
from unittest import mock
import zipfile

import release
import publish_release

ROOT = Path(__file__).resolve().parents[1]


class InstallerPackagingTests(unittest.TestCase):
    def stage(self, root):
        stage = root / "stage"
        stage.mkdir()
        for name, content in {"MaaPetit.exe": b"MZ-runtime", "interface.json": b'{"version":"0.2.2"}',
                              "python/python.exe": b"runtime", "python/module.py": b"pass", "python/__pycache__/bad.pyc": b"bad",
                              "debug/old.log": b"bad", "cache/image.png": b"bad", "config/user.json": b"bad",
                              "logs/old.log": b"bad", "debug_exports/bundle.zip": b"bad",
                              "assets/user.png": b"bad", "exports/report.zip": b"bad", "client.pdb": b"bad"}.items():
            path = stage / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(content)
        return stage

    def test_nsis_is_unicode_user_writable_and_preserves_data(self):
        raw = (ROOT / "build/installer/maapetit.nsi").read_bytes()
        self.assertTrue(raw.startswith(b"\xef\xbb\xbfUnicode true"))
        text = raw.decode("utf-8-sig")
        for expected in ('!include "MUI2.nsh"', 'MUI_LANGUAGE "SimpChinese"', 'MUI_LANGUAGE "English"',
                         'RequestExecutionLevel user', 'InstallDir "$LOCALAPPDATA\\Programs\\MaaPetit"',
                         'Function .onVerifyInstDir', '"$TEMP"', '"$PROGRAMFILES64"', 'Process32FirstW',
                         'WriteRegStr HKCU', '"InstallLocation"', '"DisplayVersion"', 'Section /o "$(Desktop)"',
                         'IfSilent keep_data', 'MB_DEFBUTTON2', '"${UNINSTALL_FILES}"'):
            self.assertIn(expected, text)
        self.assertNotIn('RMDir /r "$INSTDIR"', text)
        self.assertNotIn('RequestExecutionLevel admin', text)
        self.assertIn('SectionIn RO', text)
        safe_directory = text.split('!macro SafeDirectory PREFIX', 1)[1].split('!macroend', 1)[0]
        self.assertIn('!if "${PREFIX}" == "un."', safe_directory)
        self.assertIn('${un.GetRoot} "$0" $1', safe_directory)
        self.assertEqual(safe_directory.count('${GetRoot} "$0" $1'), 1)
        self.assertIn('OpenProcess(i 0x1000', text)
        self.assertIn('QueryFullProcessImageNameW', text)
        self.assertIn('python.exe', text)
        self.assertIn('pythonw.exe', text)
        self.assertIn('static file whitelist', text)
        self.assertNotRegex(text, r'(?m)^\s*GetFullPathName\s')
        self.assertIn('!insertmacro DefineNormalizePath ""', text)
        self.assertIn('!insertmacro DefineNormalizePath "un."', text)
        self.assertIn('Call ${PREFIX}NormalizePath', safe_directory)
        self.assertIn('PathGetDriveNumberW(w r4)', safe_directory)
        self.assertIn('GetFullPathNameW(w r0, i ${NSIS_MAX_STRLEN}, w .r2, p 0)', text)
        reject_tree = text.split('!macro RejectTree PREFIX DIR', 1)[1].split('!macroend', 1)[0]
        self.assertIn('Call ${PREFIX}NormalizePath', reject_tree)
        self.assertIn('GetLongPathNameW(w r4', reject_tree)
        self.assertIn('GetShortPathNameW(w r4', reject_tree)
        self.assertNotRegex(reject_tree, r'\+[0-9]+')
        check_running = text.split('!macro CheckRunning PREFIX', 1)[1].split('!macroend', 1)[0]
        self.assertIn('Call ${PREFIX}NormalizePath', check_running)
        self.assertIn('StrCmp $R0 "" free_python_length', check_running)
        self.assertIn('IntOp $R2 $R2 - 1', check_running)
        self.assertIn('StrCmp $R3 "\\" python_path_normalized', check_running)
        self.assertIn('StrCmp $R0 $R3 python_found', check_running)
        self.assertNotIn('lstrcmpiW', check_running)
        on_init = text.split('Function .onInit', 1)[1].split('FunctionEnd', 1)[0]
        self.assertNotIn('ReadRegStr $0 HKCU "Software\\MaaPetit" "InstallDir"', on_init)
        self.assertIn('Call InitInstallDirectory', on_init)
        self.assertIn('MUI_DIRECTORYPAGE_VERIFYONLEAVE', text)
        self.assertIn('MUI_PAGE_CUSTOMFUNCTION_LEAVE DirectoryLeave', text)
        self.assertIn('!define APP_PROJECT "MaaPetit"', text)
        self.assertIn('!define RUN_REG_KEY "Software\\Microsoft\\Windows\\CurrentVersion\\Run"', text)
        self.assertIn('Function un.CleanLegacyRunKeys', text)
        self.assertIn('${If} $1 S== "mxu"', text)
        self.assertIn('RMDir /r "$INSTDIR\\debug_exports"', text)
        self.assertIn('--no-elevation', text)
        self.assertIn('--clear-credentials', text)
        uninstall_section = text.split('Section "Uninstall"', 1)[1].split('SectionEnd', 1)[0]
        self.assertLess(
            uninstall_section.index('"$(KeepData)"'),
            uninstall_section.index('!include "${UNINSTALL_FILES}"'),
        )
        self.assertIn('StrCpy $R7 0', uninstall_section)
        self.assertIn('${If} $0 != ""', uninstall_section)
        self.assertIn('${AndIf} $0 == $R6', uninstall_section)
        self.assertIn('StrCpy $R7 1', uninstall_section)

    def test_build_uses_clean_stage_and_a_file_specific_uninstaller(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            stage = self.stage(root)
            (stage / "ai").mkdir()
            (stage / "ai" / "mcp.py").write_bytes(b"pass")
            (stage / ".maapetit-upgrade-old").mkdir()
            (stage / ".maapetit-upgrade-old" / "stale.py").write_bytes(b"bad")
            output = root / "artifacts/setup.exe"

            def compile_fixture(command, **kwargs):
                self.assertTrue(kwargs["check"])
                definitions = dict(arg[2:].split("=", 1) for arg in command if arg.startswith("/D"))
                install = Path(definitions["INSTALL_FILES"]).read_text(encoding="utf-8-sig")
                uninstall = Path(definitions["UNINSTALL_FILES"]).read_text(encoding="utf-8-sig")
                self.assertIn('File "/oname=MaaPetit.exe"', install)
                self.assertNotIn('$INSTDIR\\.', install)
                self.assertTrue(install.startswith('SetOutPath "$INSTDIR"\nIfErrors upgrade_rollback_abort\nFile '))
                root_block = install.split('SetOutPath "$INSTDIR\\ai"')[0]
                self.assertIn('File "/oname=MaaPetit.exe"', root_block)
                self.assertIn('File "/oname=interface.json"', root_block)
                self.assertEqual(install.count('SetOutPath "$INSTDIR"'), 1)
                self.assertEqual(install.count('SetOutPath "$INSTDIR\\ai"'), 1)
                self.assertEqual(install.count('SetOutPath "$INSTDIR\\python"'), 1)
                self.assertEqual(install.count('SetOutPath '), 3)
                self.assertEqual(install.count('IfErrors upgrade_rollback_abort'), 3)
                self.assertIn('Delete "$INSTDIR\\python\\python.exe"', uninstall)
                self.assertIn('RMDir "$INSTDIR\\python"', uninstall)
                self.assertNotIn('RMDir /r', uninstall)
                stash = Path(definitions["STASH_MANAGED_ENTRIES"]).read_text(encoding="utf-8-sig")
                restore = Path(definitions["RESTORE_MANAGED_ENTRIES"]).read_text(encoding="utf-8-sig")
                expected_entries = ("ai", "python", "MaaPetit.exe", "interface.json")
                self.assertEqual(
                    stash.strip(),
                    "\n".join(f'Push "{name}"\nCall StashManagedEntry' for name in expected_entries),
                )
                self.assertEqual(
                    restore.strip(),
                    "\n".join(f'Push "{name}"\nCall RestoreManagedEntry' for name in expected_entries),
                )
                forbidden_tokens = ('__pycache__', '.pdb', '.maapetit-upgrade-old\\') + tuple(
                    f'{d}\\' for d in sorted(release.USER_DATA_DIRS)
                )
                for forbidden in forbidden_tokens:
                    self.assertNotIn(forbidden, install)
                    self.assertNotIn(forbidden, uninstall)
                for protected in sorted(release.FORBIDDEN_MANAGED_DIRS):
                    self.assertNotIn(f'Push "{protected}"', stash)
                    self.assertNotIn(f'Push "{protected}"', restore)
                self.assertEqual(definitions["APP_VERSION"], '0.2.2')
                self.assertEqual(definitions["APP_PROJECT"], 'MaaPetit')
                Path(definitions["OUTPUT_FILE"]).write_bytes(b"MZ-fixture-installer-not-a-real-build")
            with mock.patch.object(release.subprocess, "run", side_effect=compile_fixture):
                self.assertEqual(
                    release.build_installer(stage, "0.2.2", output, makensis_path=Path("fake-makensis.exe")),
                    output.resolve(),
                )

    def test_build_installer_rejects_protected_managed_entries_and_collisions(self):
        for name in ("dist", "DIST"):
            with self.subTest(kind="dir", name=name), tempfile.TemporaryDirectory() as temp:
                root = Path(temp)
                stage = self.stage(root)
                (stage / name).mkdir()
                (stage / name / "index.html").write_bytes(b"<html></html>")
                output = root / "artifacts/setup.exe"
                with self.assertRaisesRegex(ValueError, "protected entry"):
                    release.build_installer(stage, "0.2.2", output, makensis_path=Path("fake-makensis.exe"))
            with self.subTest(kind="file", name=name), tempfile.TemporaryDirectory() as temp:
                root = Path(temp)
                stage = self.stage(root)
                (stage / name).write_bytes(b"bad")
                output = root / "artifacts/setup.exe"
                with self.assertRaisesRegex(ValueError, "protected entry"):
                    release.build_installer(stage, "0.2.2", output, makensis_path=Path("fake-makensis.exe"))
        for label, extra_rels in (
            ("dir-dir", ("python/a.py", "Python/b.py")),
            ("file-file", ("readme.txt", "README.TXT")),
            ("dir-file", ("python/a.py", "Python")),
        ):
            with self.subTest(collision=label), tempfile.TemporaryDirectory() as temp:
                root = Path(temp).resolve()
                stage = self.stage(root)
                fake_files = [stage / "MaaPetit.exe", stage / "interface.json"] + [stage / rel for rel in extra_rels]
                output = root / "artifacts/setup.exe"
                with mock.patch.object(release, "staged_release_files", return_value=fake_files):
                    with self.assertRaisesRegex(ValueError, "Case-insensitive collision"):
                        release.build_installer(stage, "0.2.2", output, makensis_path=Path("fake-makensis.exe"))

    def test_nsis_stashes_and_rolls_back_managed_entries_on_upgrade(self):
        text = (ROOT / "build/installer/maapetit.nsi").read_text(encoding="utf-8-sig")
        for expected in (
            '!define UPGRADE_STASH_PREFIX ".maapetit-upgrade-old"',
            'Var /GLOBAL UpgradeStashDir',
            'Var /GLOBAL UpgradeStashError',
            'Var /GLOBAL UpgradeInstallPhase',
            'Var /GLOBAL UpgradeRestoreError',
            'Function BeginUpgradeStash',
            'Function StashManagedEntry',
            'Function RestoreManagedEntry',
            'Function RollbackUpgradeStash',
            'Function .onInstFailed',
            'Function CommitUpgradeStash',
            '!include "${STASH_MANAGED_ENTRIES}"',
            '!include "${RESTORE_MANAGED_ENTRIES}"',
            'SetOverwrite try',
            'SetOverwrite on',
            'Call CommitUpgradeStash',
            'Call RollbackUpgradeStash',
            'LangString InstallFailed ${LANG_SIMPCHINESE}',
            'LangString InstallFailed ${LANG_ENGLISH}',
            'LangString UpgradeRestored ${LANG_SIMPCHINESE}',
            'LangString UpgradeRestored ${LANG_ENGLISH}',
            'LangString UpgradeRestorePartial ${LANG_SIMPCHINESE}',
            'LangString UpgradeRestorePartial ${LANG_ENGLISH}',
            'LangString UpgradeCleanupPartial ${LANG_SIMPCHINESE}',
            'LangString UpgradeCleanupPartial ${LANG_ENGLISH}',
        ):
            self.assertIn(expected, text)
        sec_core = text.split('Section "$(Core)" SEC_CORE', 1)[1].split('SectionEnd', 1)[0]
        self.assertLess(sec_core.index('Call BeginUpgradeStash'), sec_core.index('!include "${STASH_MANAGED_ENTRIES}"'))
        self.assertLess(sec_core.index('!include "${STASH_MANAGED_ENTRIES}"'), sec_core.index('SetOverwrite try'))
        self.assertLess(sec_core.index('SetOverwrite try'), sec_core.index('!include "${INSTALL_FILES}"'))
        self.assertLess(sec_core.index('!include "${INSTALL_FILES}"'), sec_core.index('SetOverwrite on'))
        self.assertLess(sec_core.index('SetOverwrite on'), sec_core.index('Call CommitUpgradeStash'))
        self.assertEqual(text.count('!include "${RESTORE_MANAGED_ENTRIES}"'), 1)
        rollback_fn = text.split('Function RollbackUpgradeStash', 1)[1].split('FunctionEnd', 1)[0]
        self.assertIn('SetOutPath "$TEMP"', rollback_fn)
        self.assertIn('${ElseIf} ${FileExists} "$0\\*.*"', rollback_fn)
        self.assertLess(rollback_fn.index('SetOutPath "$TEMP"'), rollback_fn.index('!include "${RESTORE_MANAGED_ENTRIES}"'))

    def test_modes_require_compiler_or_skip_and_checksum_optional_installer(self):
        for mode, compiler in (("auto", None), ("skip", None), ("auto", Path("fake.exe")), ("required", Path("fake.exe"))):
            with self.subTest(mode=mode, compiler=compiler), tempfile.TemporaryDirectory() as temp:
                root = Path(temp)
                (root / "client").mkdir()
                (root / "client/package.json").write_text('{"version":"2.7.1"}', encoding="utf-8")
                stage = self.stage(root)
                for rel, data in {
                    "python/Lib/site-packages/maapetit/__init__.py": b"",
                    "tasks/main.json": b"{}",
                    "options/Runtime.json": b"{}",
                    "resource/pipeline/core.json": b"{}",
                }.items():
                    p = stage / rel
                    p.parent.mkdir(parents=True, exist_ok=True)
                    p.write_bytes(data)
                executable = root / 'mxu.exe'
                executable.write_bytes(b'MZ-fixture-client')
                (root / 'maapetitd.exe').write_bytes(b'MZ-fixture-daemon')
                (root / "interface.json").write_text('{"version":"0.2.2"}')
                source = root / "source.py"
                source.write_text('pass')

                def installer(_stage, _version, output, **_kwargs):
                    output.write_bytes(b"MZ-mocked")
                    return output
                with mock.patch.object(release, "ROOT", root), mock.patch.object(release, "find_makensis", return_value=compiler), \
                        mock.patch.object(release, "verify_source", return_value=[source]), mock.patch.object(release, "prepare", return_value=stage), \
                        mock.patch.object(release, "collect_dependency_licenses"), mock.patch.object(release, "build_installer", side_effect=installer) as build:
                    release.package(executable, installer_mode=mode)
                    sums = (root / "artifacts/MaaPetit-v0.2.2-SHA256SUMS.txt").read_text()
                    self.assertEqual('-setup.exe' in sums, compiler is not None)
                    self.assertEqual(build.call_count, int(compiler is not None))
        with mock.patch.object(release, "find_makensis", return_value=None):
            with self.assertRaisesRegex(FileNotFoundError, 'required'):
                release.package(Path('missing.exe'), installer_mode="required")

    @unittest.skipUnless(release.find_makensis() is not None, "NSIS makensis not installed")
    def test_real_makensis_compiles_nsis_when_available(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            stage = root / "stage"
            stage.mkdir()
            (stage / "MaaPetit.exe").write_bytes(b"MZ-fixture")
            (stage / "interface.json").write_text('{"version":"0.2.2"}', encoding="utf-8")
            (stage / "python").mkdir()
            (stage / "python" / "python.exe").write_bytes(b"MZ-python-fixture")
            output = root / "artifacts" / "MaaPetit-setup.exe"

            result = release.build_installer(stage, "0.2.2", output)

            self.assertEqual(result, output.resolve())
            self.assertTrue(output.is_file())
            self.assertGreater(output.stat().st_size, 0)

    @unittest.skipUnless(release.find_makensis() is not None, "NSIS makensis not installed")
    def test_real_makensis_command_line_preserves_install_directory(self):
        # No fixture normalization: run the real .onInit with a real /D= argument.
        # Removing the production input handling must change the observed target.
        text = (ROOT / "build/installer/maapetit.nsi").read_text(encoding="utf-8-sig")
        definitions = "\n".join(
            match.group(0) for match in
            re.finditer(r"(?ms)^!macro (\w+)[^\n]*\n.*?^!macroend[^\S\n]*$", text)
            if match.group(1) != "CheckRunning"
        )
        on_init = re.search(r"(?ms)^Function \.onInit\n.*?^FunctionEnd", text).group(0)
        input_instance = ('!insertmacro DefineInstallDirectoryInput'
                          if '!macro DefineInstallDirectoryInput' in text else '')
        suffix = "MaaPetit-cli-test-" + uuid.uuid4().hex
        with tempfile.TemporaryDirectory(prefix="maapetit-nsis-input-") as temp:
            root = Path(temp)
            executable = root / "input.exe"
            source = root / "input.nsi"
            source.write_text('\n'.join([
                'Unicode true', 'SetCompress off', 'CRCCheck off',
                '!include "MUI2.nsh"', '!include "LogicLib.nsh"',
                '!include "FileFunc.nsh"', 'Name "MaaPetit directory input test"',
                f'OutFile "{release.nsis_string(str(executable))}"',
                'InstallDir "$LOCALAPPDATA\\Programs\\MaaPetit-cli-default"',
                'RequestExecutionLevel user', 'SilentInstall silent',
                '!insertmacro MUI_LANGUAGE "SimpChinese"', '!insertmacro MUI_LANGUAGE "English"',
                'LangString InvalidPath ${LANG_ENGLISH} "Invalid path"',
                'LangString InvalidPath ${LANG_SIMPCHINESE} "Invalid path"',
                definitions, '!insertmacro DefineNormalizePath ""',
                '!insertmacro SafeDirectory ""', input_instance,
                'Function CheckRunning', 'FunctionEnd', on_init,
                'Section', '  ClearErrors', '  Call VerifyDirectory',
                '  FileOpen $R9 "$EXEDIR\\input.txt" w',
                '  FileWriteUTF16LE $R9 "$INSTDIR$\\r$\\n"',
                '  ${If} ${Errors}', '    FileWriteUTF16LE $R9 "REJECT"',
                '  ${Else}', '    FileWriteUTF16LE $R9 "ACCEPT"', '  ${EndIf}',
                '  FileClose $R9', 'SectionEnd',
            ]) + '\n', encoding="utf-8-sig")
            subprocess.run([str(release.find_makensis()), "/INPUTCHARSET", "UTF8", str(source)],
                           cwd=root, check=True, capture_output=True, text=True, timeout=30)
            candidates = [
                f"D:/Games/{suffix}", f"D:\\Games/{suffix}", f"D:\\Games\\{suffix}",
                f"E:/星布谷地/Name (space)/{suffix}/", f"A:/Games/{suffix}",
                f"D:/Games/sub/../{suffix}",
            ]
            for candidate in candidates:
                with self.subTest(candidate=candidate):
                    (root / 'input.txt').unlink(missing_ok=True)
                    # NSIS requires /D= last and unquoted, even when its value has spaces.
                    result = subprocess.run(f'"{executable}" /S /D={candidate}',
                                            cwd=root, timeout=30)
                    actual = (root / "input.txt").read_text(encoding="utf-16-le").splitlines()
                    expected = candidate.replace('/', '\\').rstrip('\\').replace('sub\\..\\', '')
                    print(f"NSIS /D= input={candidate!r}, actual={actual!r}, exit={result.returncode}")
                    self.assertEqual(result.returncode, 0)
                    self.assertEqual(actual, [expected, "ACCEPT"])
                    self.assertFalse(Path(expected).exists(), "Probe must not create its install target")
            rejected_candidates = (
                '', 'D:/', 'D:relative', 'relative', '//server/share/MaaPetit',
                '1:/MaaPetit', 'D:/foo/..', 'C:/Windows/MaaPetit',
                'C:/Program Files/MaaPetit', f'D:/Games/literal"/{suffix}',
                'D:/' + 'a' * 1100,
            )
            # Concurrent NSIS probes can intermittently accept invalid /D= values.
            for candidate in rejected_candidates:
                with self.subTest(rejected=candidate):
                    (root / 'input.txt').unlink(missing_ok=True)
                    result = subprocess.run(f'"{executable}" /S /D={candidate}',
                                            cwd=root, timeout=30)
                    print(f"NSIS /D= rejected={candidate!r}, exit={result.returncode}")
                    self.assertEqual(result.returncode, 1)
                    self.assertFalse((root / 'input.txt').exists(), 'Invalid /D= must abort before the section')
            # Preserve default selection and ignore /D= embedded in a quoted earlier argument.
            for options in ('/S', '/S "/NOTE=ignore /D=D:/wrong"'):
                result = subprocess.run(f'"{executable}" {options}', cwd=root, timeout=30)
                self.assertEqual(result.returncode, 0)
                actual = (root / 'input.txt').read_text(encoding='utf-16-le').splitlines()
                self.assertEqual(actual, [str(Path(os.environ['LOCALAPPDATA']) / 'Programs' /
                                              'MaaPetit-cli-default'), 'ACCEPT'])

    @unittest.skipUnless(release.find_makensis() is not None, "NSIS makensis not installed")
    def test_real_makensis_directory_page_preserves_raw_input(self):
        # Run an isolated real MUI directory page, never the product installer.
        # The fixture only types raw text and clicks Next; the product leave callback
        # must preserve its hierarchy before NSIS sanitizes the special variable.
        text = (ROOT / 'build/installer/maapetit.nsi').read_text(encoding='utf-8-sig')
        definitions = '\n'.join(
            match.group(0) for match in
            re.finditer(r'(?ms)^!macro (\w+)[^\n]*\n.*?^!macroend[^\S\n]*$', text)
            if match.group(1) != 'CheckRunning'
        )
        directory_page = re.search(
            r'(?ms)^!define MUI_DIRECTORYPAGE_VERIFYONLEAVE\n.*?^!insertmacro MUI_PAGE_DIRECTORY', text,
        ).group(0)
        directory_leave = re.search(r'(?ms)^Function DirectoryLeave\n.*?^FunctionEnd', text).group(0)
        on_verify = re.search(r'(?ms)^Function \.onVerifyInstDir\n.*?^FunctionEnd', text).group(0)
        suffix = 'MaaPetit-page-test-' + uuid.uuid4().hex
        with tempfile.TemporaryDirectory(prefix='maapetit-nsis-page-') as temp:
            root = Path(temp)
            executable = root / 'page.exe'
            source = root / 'page.nsi'
            source.write_text('\n'.join([
                'Unicode true', 'SetCompress off', 'CRCCheck off',
                '!include "MUI2.nsh"', '!include "LogicLib.nsh"',
                '!include "FileFunc.nsh"', 'Name "MaaPetit directory page test"',
                f'OutFile "{release.nsis_string(str(executable))}"',
                'InstallDir "$LOCALAPPDATA\\Programs\\MaaPetit-page-default"',
                'RequestExecutionLevel user', 'AutoCloseWindow true',
                '!define MUI_PAGE_CUSTOMFUNCTION_SHOW TypeDirectory', directory_page,
                '!insertmacro MUI_PAGE_INSTFILES', '!insertmacro MUI_LANGUAGE "English"',
                'LangString InvalidPath ${LANG_ENGLISH} "Invalid path"', definitions,
                '!insertmacro DefineNormalizePath ""', '!insertmacro SafeDirectory ""',
                '!insertmacro DefineInstallDirectoryInput', directory_leave, on_verify,
                'Function TypeDirectory',
                '  FileOpen $0 "$EXEDIR\\candidate.txt" r',
                '  FileReadUTF16LE $0 $1', '  FileClose $0',
                '  SendMessage $mui.DirectoryPage.Directory ${WM_SETTEXT} 0 "STR:$1"',
                '  GetDlgItem $0 $HWNDPARENT 1',
                "  System::Call 'user32::IsWindowEnabled(p r0) i.r0'",
                '  FileOpen $R9 "$EXEDIR\\page.txt" w',
                '  FileWriteUTF16LE $R9 "$0$\\r$\\n"', '  FileClose $R9',
                "  System::Call 'user32::PostMessageW(p $HWNDPARENT, i ${WM_COMMAND}, p 1, p 0)'", 'FunctionEnd',
                'Section', '  FileOpen $R9 "$EXEDIR\\page.txt" a', '  FileSeek $R9 0 END',
                '  FileWriteUTF16LE $R9 "$INSTDIR$\\r$\\n"', '  FileClose $R9', 'SectionEnd',
            ]) + '\n', encoding='utf-8-sig')
            compiled = subprocess.run([str(release.find_makensis()), '/INPUTCHARSET', 'UTF8', str(source)],
                                      cwd=root, capture_output=True, text=True, timeout=30)
            self.assertEqual(compiled.returncode, 0, compiled.stdout + compiled.stderr)
            # The real MUI page queries free space. A missing drive opens a modal dialog.
            drive = root.drive
            for candidate in (f'{drive}/Games/{suffix}', f'{drive}\\Games/{suffix}',
                              f'{drive}\\Games\\{suffix}', f'{drive}/星布谷地/Name (space)/{suffix}/'):
                with self.subTest(candidate=candidate):
                    (root / 'candidate.txt').write_text(candidate, encoding='utf-16-le')
                    result = subprocess.run([str(executable)], cwd=root, timeout=30)
                    actual = (root / 'page.txt').read_text(encoding='utf-16-le').splitlines()
                    expected = candidate.replace('/', '\\').rstrip('\\')
                    print(f'NSIS page input={candidate!r}, actual={actual!r}, exit={result.returncode}')
                    self.assertEqual(result.returncode, 0)
                    self.assertEqual(actual, ['1', expected])
                    self.assertFalse(Path(expected).exists(), 'Probe must not install files')

    @unittest.skipUnless(release.find_makensis() is not None, "NSIS makensis not installed")
    def test_real_makensis_verify_directory_accepts_nonexistent_and_rejects_unsafe(self):
        # Compile the production macros, not a Python reimplementation of their policy.
        text = (ROOT / "build/installer/maapetit.nsi").read_text(encoding="utf-8-sig")
        macros = {
            match.group(1): match.group(0)
            for match in re.finditer(r"(?ms)^!macro (\w+)[^\n]*\n.*?^!macroend[^\S\n]*$", text)
        }
        macro_names = ("DefineNormalizePath", "RejectNormalizedTree", "RejectTree", "SafeDirectory")
        definitions = "\n".join(macros[name] for name in macro_names if name in macros)
        normalize_instances = (
            '!insertmacro DefineNormalizePath ""\n!insertmacro DefineNormalizePath "un."'
            if "DefineNormalizePath" in macros else ""
        )
        suffix = "MaaPetit-nonexistent-test-" + uuid.uuid4().hex
        cases = [
            ("default_new", f"$LOCALAPPDATA\\Programs\\{suffix}", True),
            ("alternate_drive_new", f"D:\\{suffix}", True),
            ("unicode_new", f"E:\\星布谷地\\{suffix}", True),
            ("trailing_separator", f"D:\\Games\\{suffix}\\", True),
            ("safe_parent", f"D:\\Games\\sub\\..\\{suffix}", True),
            ("spaces_and_parentheses", f'D:\\Games\\Name (space)\\{suffix}', True),
            ("temp_sibling", f"$TEMP-safe\\{suffix}", True),
            ("empty", "", False),
            ("system_drive_root", "C:\\", False),
            ("alternate_drive_root", "D:\\", False),
            ("bare_drive", "D:", False),
            ("drive_relative", "D:MaaPetit", False),
            ("relative", "MaaPetit", False),
            ("unc", "\\\\server\\share\\MaaPetit", False),
            ("invalid_drive_letter", "1:\\MaaPetit", False),
            ("parent_to_root", "D:\\foo\\..", False),
            ("temp_root", "$TEMP", False),
            ("temp_child", "$TEMP\\MaaPetit", False),
            ("program_files_root", "$PROGRAMFILES", False),
            ("program_files_child", "$PROGRAMFILES\\MaaPetit", False),
            ("program_files64_root", "$PROGRAMFILES64", False),
            ("program_files64_child", "$PROGRAMFILES64\\MaaPetit", False),
            ("windows_root", "$WINDIR", False),
            ("windows_child", "$WINDIR\\MaaPetit", False),
            ("parent_into_windows", "C:\\Program Files\\..\\Windows\\MaaPetit", False),
        ]
        statements = []
        absent_labels = []
        for label, candidate, _accepted in cases:
            assignment = [f'  StrCpy $INSTDIR "{candidate}"']
            if _accepted:
                absent_labels.append(label + '_absent')
                assignment.extend([
                    '  ${If} ${FileExists} "$INSTDIR\\."',
                    f'    FileWrite $R9 "{label}_absent:PRESENT$\\r$\\n"',
                    '  ${Else}', f'    FileWrite $R9 "{label}_absent:ABSENT$\\r$\\n"',
                    '  ${EndIf}',
                ])
            statements.extend([
                *assignment,
                '  ClearErrors',
                '  Call ${PREFIX}VerifyDirectory',
                '  ${If} ${Errors}',
                f'    FileWrite $R9 "{label}:REJECT$\\r$\\n"',
                '  ${Else}',
                f'    FileWrite $R9 "{label}:ACCEPT$\\r$\\n"',
                '  ${EndIf}',
            ])

        # Exercise actual long/short aliases when Windows supplies them (including
        # unchanged paths on volumes with 8.3 name creation disabled).
        alias_labels = []
        for folder in ("TEMP", "PROGRAMFILES", "PROGRAMFILES64", "WINDIR"):
            for spelling in ("Long", "Short"):
                label = f'{folder.lower()}_{spelling.lower()}_alias'
                alias_labels.append(label)
                statements.extend([
                    f'  StrCpy $R8 "${folder}"',
                    f"  System::Call 'kernel32::Get{spelling}PathNameW(w R8, w .R7, i ${{NSIS_MAX_STRLEN}}) i.R6'",
                    '  ${If} $R6 > 0',
                    '  ${AndIf} $R6 < ${NSIS_MAX_STRLEN}',
                    f'    StrCpy $INSTDIR "$R7\\{suffix}"',
                    '    ClearErrors', '    Call ${PREFIX}VerifyDirectory',
                    '    ${If} ${Errors}',
                    f'      FileWrite $R9 "{label}:REJECT$\\r$\\n"',
                    '    ${Else}', f'      FileWrite $R9 "{label}:ACCEPT$\\r$\\n"',
                    '    ${EndIf}',
                    '  ${Else}', f'    FileWrite $R9 "{label}:API_ERROR$\\r$\\n"',
                    '  ${EndIf}',
                ])

        # Lexical normalization preserves caller registers and the incoming error
        # flag. VerifyDirectory instead explicitly replaces the flag with its result.
        helper_labels = []
        if "DefineNormalizePath" in macros:
            helper_labels = ['normalize_clean', 'normalize_error', 'normalize_registers',
                             'verify_clears_error', 'verify_registers', 'reject_registers']
            statements.extend([
                *[f'  StrCpy ${i} "sentinel-{i}"' for i in range(6)],
                f'  StrCpy $R8 "D:/Name (space)/literal$\\\"/{suffix}//"',
                '  ClearErrors', '  Push $R8', '  Call ${PREFIX}NormalizePath', '  Pop $R7',
                '  ${If} ${Errors}', '    FileWrite $R9 "normalize_clean:FAIL$\\r$\\n"',
                '  ${Else}',
                f'    ${{If}} $R7 == "D:\\Name (space)\\literal$\\\"\\{suffix}"',
                '      FileWrite $R9 "normalize_clean:PASS$\\r$\\n"',
                '    ${Else}', '      FileWrite $R9 "normalize_clean:FAIL$\\r$\\n"',
                '    ${EndIf}', '  ${EndIf}',
                '  SetErrors', '  Push $R8', '  Call ${PREFIX}NormalizePath', '  Pop $R7',
                '  ${If} ${Errors}', '    FileWrite $R9 "normalize_error:PASS$\\r$\\n"',
                '  ${Else}', '    FileWrite $R9 "normalize_error:FAIL$\\r$\\n"', '  ${EndIf}',
                '  FileWrite $R9 "normalize_registers:$0|$1|$2|$3|$4|$5$\\r$\\n"',
                f'  StrCpy $INSTDIR "D:\\{suffix}"', '  SetErrors', '  Call ${PREFIX}VerifyDirectory',
                '  ${If} ${Errors}', '    FileWrite $R9 "verify_clears_error:FAIL$\\r$\\n"',
                '  ${Else}', '    FileWrite $R9 "verify_clears_error:PASS$\\r$\\n"', '  ${EndIf}',
                '  FileWrite $R9 "verify_registers:$0|$1|$2|$3|$4|$5$\\r$\\n"',
                '  StrCpy $INSTDIR "$WINDIR\\MaaPetit"', '  Call ${PREFIX}VerifyDirectory',
                '  FileWrite $R9 "reject_registers:$0|$1|$2|$3|$4|$5$\\r$\\n"',
            ])

        with tempfile.TemporaryDirectory(prefix="maapetit-nsis-path-") as temp:
            root = Path(temp)
            executable = root / "verify-path.exe"
            source = root / "verify-path.nsi"
            source.write_text(
                '\n'.join([
                    'Unicode true', 'SetCompress off', 'CRCCheck off',
                    '!include "LogicLib.nsh"', '!include "FileFunc.nsh"',
                    'Name "MaaPetit directory validation test"',
                    f'OutFile "{release.nsis_string(str(executable))}"',
                    'RequestExecutionLevel user', 'SilentInstall silent', 'SilentUnInstall silent',
                    definitions, normalize_instances,
                    '!insertmacro SafeDirectory ""', '!insertmacro SafeDirectory "un."',
                    '!macro RunChecks PREFIX TAG', 'Function ${PREFIX}RunChecks',
                    '  FileOpen $R9 "$EXEDIR\\verify-${TAG}.txt" w',
                    *statements, '  FileClose $R9', 'FunctionEnd', '!macroend',
                    '!insertmacro RunChecks "" "install"', '!insertmacro RunChecks "un." "uninstall"',
                    'Section', '  Call RunChecks',
                    '  WriteUninstaller "$EXEDIR\\verify-un.exe"', 'SectionEnd',
                    'Section "Uninstall"', '  Call un.RunChecks', 'SectionEnd',
                ]) + '\n', encoding="utf-8-sig",
            )
            # Only this isolated harness is executed. No production installer or registry code.
            subprocess.run([str(release.find_makensis()), "/INPUTCHARSET", "UTF8", str(source)],
                           cwd=root, check=True, capture_output=True, text=True, timeout=30)
            subprocess.run([str(executable), "/S"], cwd=root, check=True, timeout=30)
            subprocess.run([str(root / "verify-un.exe"), "/S", f"_?={root}"],
                           cwd=root, check=True, timeout=30)
            for prefix in ("install", "uninstall"):
                actual = dict(line.split(":", 1) for line in
                              (root / f"verify-{prefix}.txt").read_text(encoding="ascii").splitlines())
                for label, _candidate, accepted in cases:
                    with self.subTest(prefix=prefix, path=label):
                        self.assertEqual(actual[label], "ACCEPT" if accepted else "REJECT")
                for label in alias_labels:
                    with self.subTest(prefix=prefix, alias=label):
                        self.assertEqual(actual[label], "REJECT")
                for label in absent_labels:
                    with self.subTest(prefix=prefix, absent=label):
                        self.assertEqual(actual[label], "ABSENT")
                for label in helper_labels:
                    with self.subTest(prefix=prefix, helper=label):
                        expected = '|'.join(f'sentinel-{i}' for i in range(6)) if 'registers' in label else 'PASS'
                        self.assertEqual(actual[label], expected)

    def test_build_installer_resolves_and_validates_app_project(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            stage = self.stage(root)
            output = root / "artifacts/setup.exe"
            captured: list[dict[str, str]] = []

            def fake_run(command, **kwargs):
                defs = dict(arg[2:].split("=", 1) for arg in command if arg.startswith("/D"))
                captured.append(defs)
                Path(defs["OUTPUT_FILE"]).write_bytes(b"MZ-fixture")

            # Explicit name in interface.json
            (stage / "interface.json").write_text('{"name":"CustomProj","version":"0.2.2"}', encoding="utf-8")
            with mock.patch.object(release.subprocess, "run", side_effect=fake_run):
                release.build_installer(stage, "0.2.2", output, makensis_path=Path("fake-makensis.exe"))
            self.assertEqual(captured[-1]["APP_PROJECT"], "CustomProj")

            # Explicit keyword override takes precedence
            with mock.patch.object(release.subprocess, "run", side_effect=fake_run):
                release.build_installer(
                    stage, "0.2.2", output, makensis_path=Path("fake-makensis.exe"), project="OverrideProj"
                )
            self.assertEqual(captured[-1]["APP_PROJECT"], "OverrideProj")

            # Missing interface.json falls back to MaaPetit
            (stage / "interface.json").unlink()
            with mock.patch.object(release.subprocess, "run", side_effect=fake_run):
                release.build_installer(stage, "0.2.2", output, makensis_path=Path("fake-makensis.exe"))
            self.assertEqual(captured[-1]["APP_PROJECT"], "MaaPetit")

            # Unsafe characters rejected (including leading/trailing/control-only inputs)
            for bad in ('Bad"Name', "Bad'Name", "Bad`Name", "Bad\\Name", "Bad\nName", "Bad\n", "\tBad", "\n"):
                with self.subTest(bad=bad):
                    with self.assertRaisesRegex(ValueError, "Invalid installer project name"):
                        release.build_installer(
                            stage, "0.2.2", output, makensis_path=Path("fake-makensis.exe"), project=bad
                        )

    @unittest.skipUnless(os.name == "nt" and release.find_makensis() is not None, "Windows NSIS makensis not available")
    def test_real_makensis_clean_legacy_run_keys_isolated_registry(self):
        text = (ROOT / "build/installer/maapetit.nsi").read_text(encoding="utf-8-sig")
        normalize_macro = re.search(
            r"(?ms)^!macro DefineNormalizePath PREFIX\n.*?^!macroend[^\S\n]*$", text
        ).group(0)
        clean_fn = re.search(
            r"(?ms)^Function un\.CleanLegacyRunKeys\n.*?^FunctionEnd", text
        ).group(0)
        test_key = f"Software\\MaaPetit-Test-{uuid.uuid4().hex}\\Run"
        test_root_key = test_key.rsplit("\\", 1)[0]
        # Always remove the isolated key, even if an assertion fails mid-test.
        self.addCleanup(
            lambda key=test_root_key: subprocess.run(
                ["reg.exe", "delete", "HKCU\\" + key, "/f"],
                capture_output=True,
                timeout=30,
                check=False,
            )
        )
        with tempfile.TemporaryDirectory(prefix="maapetit-nsis-runkeys-") as temp:
            root = Path(temp)
            executable = root / "runkeys.exe"
            source = root / "runkeys.nsi"
            source.write_text(
                "\n".join([
                    'Unicode true',
                    '!include "LogicLib.nsh"',
                    'Name "MaaPetit CleanLegacyRunKeys test"',
                    f'OutFile "{release.nsis_string(str(executable))}"',
                    'RequestExecutionLevel user',
                    'SilentInstall silent',
                    'SilentUnInstall silent',
                    f'!define RUN_REG_KEY "{test_key}"',
                    normalize_macro,
                    '!insertmacro DefineNormalizePath "un."',
                    clean_fn,
                    'Section',
                    '  WriteUninstaller "$EXEDIR\\runkeys-un.exe"',
                    'SectionEnd',
                    'Section "Uninstall"',
                    '  SetRegView 64',
                    '  FileOpen $R9 "$EXEDIR\\runkeys.txt" w',
                    '  ; Case 1a: quoted path with spaces & --autostart (tested sequentially; Registry names are case-insensitive)',
                    '  StrCpy $R6 "C:\\Program Files\\MaaPetit Test"',
                    f'  WriteRegStr HKCU "{test_key}" "mxu" \'$\\"c:\\program files\\maapetit test\\MaaPetit.exe$\\" --autostart\'',
                    '  Call un.CleanLegacyRunKeys',
                    '  ClearErrors',
                    f'  ReadRegStr $0 HKCU "{test_key}" "mxu"',
                    '  ${If} ${Errors}',
                    '    FileWrite $R9 "case1_quoted:DELETED$\\r$\\n"',
                    '  ${Else}',
                    '    FileWrite $R9 "case1_quoted:KEPT$\\r$\\n"',
                    '  ${EndIf}',
                    '  ; Case 1b: unquoted path with spaces & --autostart',
                    f'  WriteRegStr HKCU "{test_key}" "MXU" \'C:\\Program Files\\MaaPetit Test\\MaaPetit.exe --autostart\'',
                    '  Call un.CleanLegacyRunKeys',
                    '  ClearErrors',
                    f'  ReadRegStr $0 HKCU "{test_key}" "MXU"',
                    '  ${If} ${Errors}',
                    '    FileWrite $R9 "case1_unquoted:DELETED$\\r$\\n"',
                    '  ${Else}',
                    '    FileWrite $R9 "case1_unquoted:KEPT$\\r$\\n"',
                    '  ${EndIf}',
                    '  ; Case 2a: quoted prefix collision must NOT delete C:\\MaaPetit2\\MaaPetit.exe',
                    '  StrCpy $R6 "C:\\MaaPetit"',
                    f'  WriteRegStr HKCU "{test_key}" "mxu" \'$\\"C:\\MaaPetit2\\MaaPetit.exe$\\" --autostart\'',
                    '  Call un.CleanLegacyRunKeys',
                    '  ClearErrors',
                    f'  ReadRegStr $0 HKCU "{test_key}" "mxu"',
                    '  ${If} ${Errors}',
                    '    FileWrite $R9 "case2_quoted:DELETED$\\r$\\n"',
                    '  ${Else}',
                    '    FileWrite $R9 "case2_quoted:KEPT$\\r$\\n"',
                    '  ${EndIf}',
                    f'  DeleteRegValue HKCU "{test_key}" "mxu"',
                    '  ; Case 2b: unquoted prefix collision must NOT delete C:\\MaaPetit2\\MaaPetit.exe',
                    f'  WriteRegStr HKCU "{test_key}" "MXU" \'C:\\MaaPetit2\\MaaPetit.exe --autostart\'',
                    '  Call un.CleanLegacyRunKeys',
                    '  ClearErrors',
                    f'  ReadRegStr $0 HKCU "{test_key}" "MXU"',
                    '  ${If} ${Errors}',
                    '    FileWrite $R9 "case2_unquoted:DELETED$\\r$\\n"',
                    '  ${Else}',
                    '    FileWrite $R9 "case2_unquoted:KEPT$\\r$\\n"',
                    '  ${EndIf}',
                    f'  DeleteRegValue HKCU "{test_key}" "MXU"',
                    '  ; Case 3: empty quotes "" must not match or delete',
                    f'  WriteRegStr HKCU "{test_key}" "mxu" \'$\\"$\\" C:\\MaaPetit\\MaaPetit.exe\'',
                    '  Call un.CleanLegacyRunKeys',
                    '  ClearErrors',
                    f'  ReadRegStr $0 HKCU "{test_key}" "mxu"',
                    '  ${If} ${Errors}',
                    '    FileWrite $R9 "case3_empty_quotes:DELETED$\\r$\\n"',
                    '  ${Else}',
                    '    FileWrite $R9 "case3_empty_quotes:KEPT$\\r$\\n"',
                    '  ${EndIf}',
                    f'  DeleteRegKey HKCU "{test_root_key}"',
                    '  FileClose $R9',
                    'SectionEnd',
                ]) + "\n",
                encoding="utf-8-sig",
            )
            subprocess.run([str(release.find_makensis()), "/INPUTCHARSET", "UTF8", str(source)],
                           cwd=root, check=True, capture_output=True, text=True, timeout=30)
            subprocess.run([str(executable), "/S"], cwd=root, check=True, timeout=30)
            subprocess.run([str(root / "runkeys-un.exe"), "/S", f"_?={root}"],
                           cwd=root, check=True, timeout=30)
            actual = dict(
                line.split(":", 1)
                for line in (root / "runkeys.txt").read_text(encoding="ascii").splitlines()
            )
            self.assertEqual(actual["case1_quoted"], "DELETED")
            self.assertEqual(actual["case1_unquoted"], "DELETED")
            self.assertEqual(actual["case2_quoted"], "KEPT")
            self.assertEqual(actual["case2_unquoted"], "KEPT")
            self.assertEqual(actual["case3_empty_quotes"], "KEPT")

    @unittest.skipUnless(os.name == "nt" and release.find_makensis() is not None, "Windows NSIS makensis not installed")
    def test_real_makensis_upgrade_cleans_stale_files_preserves_data_and_rolls_back(self):
        text = (ROOT / "build/installer/maapetit.nsi").read_text(encoding="utf-8-sig")
        upgrade_block = text.split('Var /GLOBAL UpgradeStashDir', 1)[1].split('Section "$(Core)" SEC_CORE', 1)[0]
        upgrade_block = 'Var /GLOBAL UpgradeStashDir' + upgrade_block
        sec_core_body = text.split('Section "$(Core)" SEC_CORE', 1)[1].split('core_files_ready:', 1)[0]
        sec_core_body = sec_core_body.split('Call BeginUpgradeStash', 1)[1]
        sec_core_body = '  Call BeginUpgradeStash' + sec_core_body

        def compile_harness(root: Path, name: str, stage: Path, *, inject_install_error: bool = False) -> Path:
            includes = release.write_installer_includes(stage, root / f"{name}-includes")
            if inject_install_error:
                # Simulate a write error AFTER the final SetOutPath (leaving CWD inside the last managed dir).
                includes.install.write_text(
                    includes.install.read_text(encoding="utf-8-sig") + "SetErrors\n",
                    encoding="utf-8-sig",
                )
            exe = root / f"{name}.exe"
            nsi = root / f"{name}.nsi"
            nsi.write_text("\n".join([
                "Unicode true", "SetCompress off", "CRCCheck off",
                '!include "MUI2.nsh"', '!include "LogicLib.nsh"',
                f'Name "{name}"',
                f'OutFile "{release.nsis_string(str(exe))}"',
                f'!define UPGRADE_STASH_PREFIX "{release.UPGRADE_STASH_PREFIX}"',
                f'!define INSTALL_FILES "{release.nsis_string(str(includes.install))}"',
                f'!define STASH_MANAGED_ENTRIES "{release.nsis_string(str(includes.stash))}"',
                f'!define RESTORE_MANAGED_ENTRIES "{release.nsis_string(str(includes.restore))}"',
                "RequestExecutionLevel user", "SilentInstall silent",
                '!insertmacro MUI_LANGUAGE "English"',
                'LangString InstallFailed ${LANG_ENGLISH} "Install failed"',
                'LangString UpgradeRestored ${LANG_ENGLISH} "Upgrade restored"',
                'LangString UpgradeRestorePartial ${LANG_ENGLISH} "Upgrade partial"',
                'LangString UpgradeCleanupPartial ${LANG_ENGLISH} "Upgrade cleanup partial"',
                upgrade_block,
                "Section",
                sec_core_body,
                "core_files_ready:",
                "SectionEnd",
            ]) + "\n", encoding="utf-8-sig")
            subprocess.run([str(release.find_makensis()), "/INPUTCHARSET", "UTF8", str(nsi)],
                           cwd=root, check=True, capture_output=True, text=True, timeout=30)
            return exe

        def write_tree(base: Path, items: dict[str, bytes]) -> None:
            for rel, data in items.items():
                p = base / rel
                p.parent.mkdir(parents=True, exist_ok=True)
                p.write_bytes(data)

        with tempfile.TemporaryDirectory(prefix="maapetit-nsis-upgrade-") as temp:
            root = Path(temp).resolve()
            stage_v2 = root / "stage-v2"
            write_tree(stage_v2, {
                "MaaPetit.exe": b"MZ-v2",
                "interface.json": b'{"version":"0.2.6-beta.9"}',
                "python/keep.py": b"v2",
                "resource/new.png": b"png-v2",
                "tasks/main.json": b'{"v":2}',
            })
            v2_ok = compile_harness(root, "upgrade-v2-ok", stage_v2)
            v2_fail = compile_harness(root, "upgrade-v2-fail", stage_v2, inject_install_error=True)

            # 0. Fresh install into a new non-empty directory skips stashing and preserves unrelated files.
            target_fresh = root / "install-fresh"
            write_tree(target_fresh, {"unrelated_note.txt": b"keep-fresh"})
            res = subprocess.run(f'"{v2_ok}" /S /D={target_fresh}', cwd=root, timeout=30)
            self.assertEqual(res.returncode, 0)
            self.assertEqual((target_fresh / "MaaPetit.exe").read_bytes(), b"MZ-v2")
            self.assertEqual((target_fresh / "tasks/main.json").read_bytes(), b'{"v":2}')
            self.assertEqual((target_fresh / "unrelated_note.txt").read_bytes(), b"keep-fresh")
            self.assertEqual(list(target_fresh.glob(".maapetit-upgrade-old*")), [])

            # 1. Successful v1 -> v2 upgrade cleans stale files & leftover stash while preserving all user data.
            target_ok = root / "install-ok"
            v1_files = {
                "MaaPetit.exe": b"MZ-v1",
                "interface.json": b'{"version":"0.2.6-beta.8"}',
                "python/keep.py": b"v1",
                "python/stale_deleted.py": b"must-be-removed",
                "resource/old.png": b"must-be-removed",
                "tasks/main.json": b'{"v":1}',
                "unrelated_note.txt": b"keep-me",
                ".maapetit-upgrade-old/leftover.txt": b"prior-failed-backup",
            }
            for user_dir in sorted(release.USER_DATA_DIRS):
                v1_files[f"{user_dir}/keep.txt"] = f"user-{user_dir}".encode()
            write_tree(target_ok, v1_files)
            res = subprocess.run(f'"{v2_ok}" /S /D={target_ok}', cwd=root, timeout=30)
            self.assertEqual(res.returncode, 0)
            self.assertFalse((target_ok / "python/stale_deleted.py").exists())
            self.assertFalse((target_ok / "resource/old.png").exists())
            self.assertEqual((target_ok / "MaaPetit.exe").read_bytes(), b"MZ-v2")
            self.assertEqual((target_ok / "python/keep.py").read_bytes(), b"v2")
            self.assertEqual((target_ok / "resource/new.png").read_bytes(), b"png-v2")
            self.assertEqual((target_ok / "unrelated_note.txt").read_bytes(), b"keep-me")
            for user_dir in sorted(release.USER_DATA_DIRS):
                self.assertEqual((target_ok / user_dir / "keep.txt").read_bytes(), f"user-{user_dir}".encode())
            self.assertEqual(list(target_ok.glob(".maapetit-upgrade-old*")), [])

            # 2. Install-phase error rolls back cleanly even after SetOutPath enters the last managed dir (tasks).
            target_fail = root / "install-fail"
            write_tree(target_fail, {
                "MaaPetit.exe": b"MZ-v1",
                "interface.json": b'{"version":"0.2.6-beta.8"}',
                "python/keep.py": b"v1",
                "tasks/main.json": b'{"v":1}',
                "config/user.json": b"keep-config",
            })
            res = subprocess.run(f'"{v2_fail}" /S /D={target_fail}', cwd=root, timeout=30)
            self.assertNotEqual(res.returncode, 0)
            self.assertEqual((target_fail / "MaaPetit.exe").read_bytes(), b"MZ-v1")
            self.assertEqual((target_fail / "python/keep.py").read_bytes(), b"v1")
            self.assertEqual((target_fail / "tasks/main.json").read_bytes(), b'{"v":1}')
            self.assertFalse((target_fail / "resource").exists(), "Partial new managed dir must be removed on rollback")
            self.assertEqual((target_fail / "config/user.json").read_bytes(), b"keep-config")
            self.assertEqual(list(target_fail.glob(".maapetit-upgrade-old*")), [], "Stash dir must be removed after clean rollback")

            # 3. Stash-phase lock on one managed directory rolls back previously stashed entries cleanly.
            target_locked = root / "install-locked"
            write_tree(target_locked, {
                "MaaPetit.exe": b"MZ-v1",
                "interface.json": b'{"version":"0.2.6-beta.8"}',
                "python/keep.py": b"v1",
                "tasks/main.json": b'{"v":1}',
            })
            with (target_locked / "tasks/main.json").open("rb"):
                res = subprocess.run(f'"{v2_ok}" /S /D={target_locked}', cwd=root, timeout=30)
            self.assertNotEqual(res.returncode, 0)
            self.assertEqual((target_locked / "MaaPetit.exe").read_bytes(), b"MZ-v1")
            self.assertEqual((target_locked / "python/keep.py").read_bytes(), b"v1")
            self.assertEqual((target_locked / "tasks/main.json").read_bytes(), b'{"v":1}')
            self.assertEqual(list(target_locked.glob(".maapetit-upgrade-old*")), [])

    def test_zip_input_rejects_traversal_and_supports_a_wrapped_runtime(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            archive = root / "portable.zip"
            with zipfile.ZipFile(archive, 'w') as z:
                z.writestr('MaaPetit/MaaPetit.exe', b'MZ')
                z.writestr('MaaPetit/interface.json', '{"version":"0.2.2"}')
            with mock.patch.object(release, 'build_installer', return_value=root / 'setup.exe') as build:
                release.installer_from_input(archive)
                self.assertEqual(build.call_args.args[1], '0.2.2')
            for unsafe in ('../outside', '/absolute', 'C:/escape', '..\\escape'):
                with zipfile.ZipFile(archive, 'w') as z:
                    z.writestr(unsafe, 'bad')
                with self.assertRaisesRegex(ValueError, 'Unsafe'):
                    release.installer_from_input(archive)

    def test_compiler_discovery_honors_explicit_local_path_without_installing(self):
        with tempfile.TemporaryDirectory() as temp:
            compiler = Path(temp) / 'makensis.exe'
            compiler.write_bytes(b'MZ')
            with mock.patch.dict(os.environ, {'MAAPETIT_MAKENSIS': str(compiler)}):
                self.assertEqual(release.find_makensis(), compiler.resolve())

    def test_publish_requires_runtime_source_and_verifies_optional_setup(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            out = root / 'artifacts'
            out.mkdir()
            names = ['MaaPetit-v0.2.2-win-x86_64.zip', 'MaaPetit-v0.2.2-source.zip', 'MaaPetit-v0.2.2-win-x86_64-setup.exe']
            for name in names:
                (out / name).write_bytes(name.encode())
            sums = out / 'MaaPetit-v0.2.2-SHA256SUMS.txt'
            def write_sums(files):
                sums.write_text(''.join(f'{hashlib.sha256((out / name).read_bytes()).hexdigest()}  {name}\n' for name in files))
            with mock.patch.object(publish_release, 'ROOT', root):
                write_sums(names[:2]); self.assertEqual(len(publish_release.verify_packages('0.2.2')), 3)
                write_sums(names); self.assertEqual(len(publish_release.verify_packages('0.2.2')), 4)
                (out / names[2]).write_bytes(b'corrupt')
                with self.assertRaisesRegex(ValueError, 'checksum'):
                    publish_release.verify_packages('0.2.2')
                (out / names[2]).unlink()
                with self.assertRaises(OSError):
                    publish_release.verify_packages('0.2.2')
                sums.write_text(sums.read_text() + 'a' * 64 + '  unexpected.exe\n')
                with self.assertRaisesRegex(ValueError, 'only the optional'):
                    publish_release.verify_packages('0.2.2')

    def test_release_notes_and_ci_retain_portable_patch_and_installer_paths(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / 'CHANGELOG.md').write_text('## [0.2.2]\n- updates\n')
            with mock.patch.object(publish_release, 'ROOT', root), mock.patch.dict(os.environ, {'GITHUB_REPOSITORY': 'example/MaaPetit'}):
                notes = publish_release.release_notes('0.2.2', 'v0.2.2', 'fixture')
            for suffix in ('-setup.exe', '-win-x86_64.zip', '.patch.zip'):
                self.assertIn(suffix, notes)
        workflow = (ROOT / '.github/workflows/build-windows.yml').read_text()
        self.assertIn('--installer auto', workflow)
        self.assertNotIn('--installer required', workflow)
        self.assertNotIn('-InstallerMode Required', workflow)
        chinese_build = (ROOT / 'docs/zh-cn/develop/build.md').read_text(encoding='utf-8')
        english_build = (ROOT / 'docs/en-us/develop/build.md').read_text(encoding='utf-8')
        self.assertIn('静态文件白名单', chinese_build)
        self.assertIn('卸载', chinese_build)
        self.assertIn('static file whitelist', english_build.lower())
        self.assertIn('uninstall', english_build.lower())


if __name__ == '__main__':
    unittest.main()
