from __future__ import annotations

import html
import json
from pathlib import Path
import re
import tempfile
import unittest
from unittest import mock
from urllib.parse import unquote

from maapetit import mcp as mcp_server

ROOT = Path(__file__).resolve().parents[1]

LOCALES = ("zh-cn", "en-us")
FENCE_RE = re.compile(r"^\s*(`{3,}|~{3,})")
HEADING_RE = re.compile(r"^(#{1,6})\s+(.+?)\s*#*\s*$")
REF_DEF_RE = re.compile(r"^\s{0,3}\[[^\]]+\]:\s*(?:<([^>\r\n]+)>|(\S+))")
SKIP_SCHEME_RE = re.compile(r"^(?:https?|mailto|tel|data):", re.IGNORECASE)
HTML_BLOCK_TAGS = (
    "address", "article", "aside", "audio", "blockquote", "br", "center", "dd",
    "details", "dialog", "div", "dl", "dt", "fieldset", "figcaption", "figure",
    "footer", "form", "h1", "h2", "h3", "h4", "h5", "h6", "header", "hgroup",
    "hr", "iframe", "img", "li", "main", "nav", "noscript", "ol", "p", "picture",
    "pre", "script", "section", "source", "style", "summary", "svg", "table",
    "tbody", "td", "tfoot", "th", "thead", "tr", "ul", "video",
)
RAW_HTML_TAG_RE = re.compile(
    rf"</?(?:{'|'.join(HTML_BLOCK_TAGS)})(?=[\s/>]|$)",
    re.IGNORECASE,
)


def _iter_nav_items(items):
    for item in items:
        yield item
        children = item.get("children")
        if children:
            yield from _iter_nav_items(children)


def _iter_non_fenced_lines(text: str):
    """逐行产出 (1-based line_no, line)，跳过 fenced code block 内容。"""
    fence_char = ""
    fence_len = 0
    for line_no, line in enumerate(text.splitlines(), start=1):
        match = FENCE_RE.match(line)
        if match:
            marker = match.group(1)
            if not fence_char:
                fence_char, fence_len = marker[0], len(marker)
            elif marker[0] == fence_char and len(marker) >= fence_len and line[match.end():].strip() == "":
                fence_char, fence_len = "", 0
            continue
        if not fence_char:
            yield line_no, line


def _strip_inline_code(line: str) -> str:
    """移除行内反引号代码 span，避免把示例代码误判为链接或原始 HTML。"""
    out = []
    idx = 0
    length = len(line)
    while idx < length:
        if line[idx] == "`":
            end_ticks = idx
            while end_ticks < length and line[end_ticks] == "`":
                end_ticks += 1
            ticks = line[idx:end_ticks]
            close = line.find(ticks, end_ticks)
            if close != -1:
                idx = close + len(ticks)
                out.append(" ")
                continue
        out.append(line[idx])
        idx += 1
    return "".join(out)


def _strip_markdown_inline(heading: str) -> str:
    """剥离标题中的常见行内 Markdown 语法，保留渲染后的纯文本用于 slug 计算。"""
    text = re.sub(r"!\[([^\]]*)\]\([^)]*\)", r"\1", heading)
    text = re.sub(r"\[([^\]]+)\]\([^)]*\)", r"\1", text)
    text = re.sub(r"`([^`]+)`", r"\1", text)
    text = re.sub(r"<[^>]+>", "", text)
    text = re.sub(r"(\*\*|__|~~)(.*?)\1", r"\2", text)
    text = re.sub(r"(?<!\w)(\*|_)(.*?)\1(?!\w)", r"\2", text)
    text = re.sub(r"\\([\\`*_{}\[\]()#+\-.!~|&<>])", r"\1", text)
    return html.unescape(text)


def _github_slug(heading: str, used: dict[str, int]) -> str:
    plain = _strip_markdown_inline(heading).lower()
    # 与 GitHub 及官网 build.mjs 一致：保留 Unicode 字母/数字/CJK/下划线/连字符/空白，空白逐字符转 `-`
    cleaned = re.sub(r"[^\w\-\s]", "", plain, flags=re.UNICODE).strip()
    base = re.sub(r"\s", "-", cleaned) or "section"
    count = used.get(base, 0)
    used[base] = count + 1
    return f"{base}-{count}" if count else base


def _collect_heading_anchors(path: Path, cache: dict[Path, set[str]]) -> set[str]:
    resolved = path.resolve()
    if resolved in cache:
        return cache[resolved]
    used: dict[str, int] = {}
    anchors: set[str] = set()
    text = resolved.read_text(encoding="utf-8-sig")
    for _, line in _iter_non_fenced_lines(text):
        match = HEADING_RE.match(line)
        if match:
            anchors.add(_github_slug(match.group(2), used))
    cache[resolved] = anchors
    return anchors


def _extract_inline_targets(line: str) -> list[str]:
    """解析行内 Markdown 链接/图片目标，支持尖括号目标、一层嵌套括号及可选标题。"""
    targets: list[str] = []
    cleaned = _strip_inline_code(line)
    idx = 0
    length = len(cleaned)
    while idx < length:
        if cleaned[idx] == "\\" and idx + 1 < length:
            idx += 2
            continue
        if cleaned[idx] == "[":
            # 寻找配对的 `]`（允许图片嵌套 `[![alt](img)](url)`）
            bracket_depth = 1
            pos = idx + 1
            while pos < length and bracket_depth > 0:
                if cleaned[pos] == "\\" and pos + 1 < length:
                    pos += 2
                    continue
                if cleaned[pos] == "[":
                    bracket_depth += 1
                elif cleaned[pos] == "]":
                    bracket_depth -= 1
                pos += 1
            if bracket_depth == 0 and pos < length and cleaned[pos] == "(":
                pos += 1
                while pos < length and cleaned[pos] in " \t":
                    pos += 1
                if pos < length and cleaned[pos] == "<":
                    close_angle = cleaned.find(">", pos + 1)
                    if close_angle != -1:
                        targets.append(cleaned[pos + 1:close_angle].strip())
                        idx = idx + 1
                        continue
                paren_depth = 0
                start = pos
                while pos < length:
                    ch = cleaned[pos]
                    if ch == "\\" and pos + 1 < length:
                        pos += 2
                        continue
                    if ch == "(":
                        paren_depth += 1
                    elif ch == ")":
                        if paren_depth == 0:
                            break
                        paren_depth -= 1
                    elif ch in " \t" and paren_depth == 0:
                        break
                    pos += 1
                raw_target = cleaned[start:pos].strip()
                if raw_target:
                    targets.append(raw_target)
        idx += 1
    ref_match = REF_DEF_RE.match(cleaned)
    if ref_match:
        target = (ref_match.group(1) or ref_match.group(2) or "").strip()
        if target:
            targets.append(target)
    return targets


class DocsStructureTests(unittest.TestCase):
    def test_nav_json_schema_and_bilingual_mirror(self):
        nav_path = ROOT / "docs" / "nav.json"
        self.assertTrue(nav_path.is_file(), "Missing docs/nav.json")
        nav = json.loads(nav_path.read_text(encoding="utf-8"))

        self.assertEqual(nav.get("schemaVersion"), 1)
        self.assertEqual(nav.get("defaultLocale"), "zh-cn")
        locales = nav.get("locales")
        self.assertIsInstance(locales, dict)
        for loc in LOCALES:
            self.assertIn(loc, locales)
            self.assertTrue(locales[loc].get("urlPrefix"))
            self.assertTrue(locales[loc].get("label"))

        sections = nav.get("sections")
        self.assertIsInstance(sections, list)
        self.assertTrue(sections, "nav.json sections must not be empty")

        seen_slugs: set[str] = set()
        seen_files: set[str] = set()
        for group in sections:
            self.assertTrue(group.get("id"), f"Missing section id: {group}")
            self.assertIsInstance(group.get("title"), dict)
            for loc in LOCALES:
                self.assertTrue(group["title"].get(loc), f"Missing title[{loc}] in section {group['id']}")
            for item in _iter_nav_items(group.get("items", [])):
                slug = item.get("slug")
                rel_file = item.get("file")
                self.assertTrue(isinstance(slug, str) and slug, f"Invalid slug: {item}")
                self.assertTrue(isinstance(rel_file, str) and rel_file.endswith(".md"), f"Invalid file: {item}")
                self.assertNotIn(slug, seen_slugs, f"Duplicate slug in nav.json: {slug}")
                self.assertNotIn(rel_file, seen_files, f"Duplicate file in nav.json: {rel_file}")
                seen_slugs.add(slug)
                seen_files.add(rel_file)
                for field in ("title", "description"):
                    localized = item.get(field)
                    self.assertIsInstance(localized, dict, f"Missing {field} dict for {slug}")
                    for loc in LOCALES:
                        self.assertTrue(localized.get(loc), f"Missing {field}[{loc}] for {slug}")
                for loc in LOCALES:
                    target = ROOT / "docs" / loc / rel_file
                    self.assertTrue(target.is_file(), f"Missing doc declared in nav.json: docs/{loc}/{rel_file}")

        legacy = nav.get("legacyManualAnchors") or {}
        for loc, mapping in legacy.items():
            self.assertIn(loc, LOCALES)
            for anchor, target_slug in mapping.items():
                self.assertIn(
                    target_slug,
                    seen_slugs,
                    f"legacyManualAnchors[{loc}][{anchor!r}] points to unknown slug {target_slug!r}",
                )

        # 总览 README.md 与 nav.json 声明文件共同构成完整集合，双语目录必须完全镜像且无孤儿页
        expected_files = seen_files | {"README.md"}
        actual_by_locale = {}
        for loc in LOCALES:
            loc_dir = ROOT / "docs" / loc
            self.assertTrue(loc_dir.is_dir(), f"Missing locale directory: docs/{loc}")
            self.assertTrue((loc_dir / "README.md").is_file(), f"Missing locale index: docs/{loc}/README.md")
            actual = {p.relative_to(loc_dir).as_posix() for p in loc_dir.rglob("*.md")}
            actual_by_locale[loc] = actual
            orphans = sorted(actual - expected_files)
            self.assertEqual(orphans, [], f"Orphan markdown files in docs/{loc}: {orphans}")

        self.assertEqual(
            actual_by_locale["zh-cn"],
            actual_by_locale["en-us"],
            "docs/zh-cn and docs/en-us markdown trees must be exact mirrors",
        )

    def test_markdown_relative_links_images_and_anchors(self):
        scan_files: list[Path] = []
        for top in ("README.md", "README.en.md", "ai/README.md"):
            path = ROOT / top
            if path.is_file():
                scan_files.append(path)
        scan_files.extend(sorted((ROOT / "docs").rglob("*.md")))

        root_resolved = ROOT.resolve()
        anchor_cache: dict[Path, set[str]] = {}
        errors: list[str] = []

        for md_file in scan_files:
            rel_src = md_file.relative_to(ROOT).as_posix()
            text = md_file.read_text(encoding="utf-8-sig")
            for line_no, line in _iter_non_fenced_lines(text):
                for raw_target in _extract_inline_targets(line):
                    if not raw_target or SKIP_SCHEME_RE.match(raw_target):
                        continue
                    path_part, has_hash, raw_anchor = raw_target.partition("#")
                    path_part = unquote(path_part.split("?", 1)[0]).strip()
                    anchor = unquote(raw_anchor).strip().lower() if has_hash else ""

                    if not path_part:
                        target_path = md_file.resolve()
                    elif path_part.startswith("/"):
                        target_path = (ROOT / path_part.lstrip("/")).resolve()
                    else:
                        target_path = (md_file.parent / path_part).resolve()

                    if not target_path.is_relative_to(root_resolved):
                        errors.append(f"{rel_src}:{line_no}: escapes repo root -> {raw_target}")
                        continue
                    if not target_path.exists():
                        errors.append(f"{rel_src}:{line_no}: broken target -> {raw_target}")
                        continue
                    if target_path.is_dir():
                        readme = target_path / "README.md"
                        if has_hash and anchor and readme.is_file():
                            target_path = readme
                        else:
                            continue
                    if has_hash and anchor and target_path.suffix.lower() == ".md":
                        anchors = _collect_heading_anchors(target_path, anchor_cache)
                        if anchor not in anchors:
                            rel_dst = target_path.relative_to(root_resolved).as_posix()
                            errors.append(
                                f"{rel_src}:{line_no}: missing anchor #{raw_anchor} in {rel_dst}"
                            )

        self.assertEqual(errors, [], "Broken markdown links/anchors:\n" + "\n".join(errors))

    def test_locale_docs_utf8_no_bom_and_no_raw_html_blocks(self):
        bom_files: list[str] = []
        decode_errors: list[str] = []
        html_hits: list[str] = []

        doc_files: list[Path] = []
        for loc in LOCALES:
            loc_dir = ROOT / "docs" / loc
            self.assertTrue(loc_dir.is_dir(), f"Missing locale directory: docs/{loc}")
            doc_files.extend(sorted(loc_dir.rglob("*.md")))
        self.assertTrue(doc_files, "No markdown files found under docs/{zh-cn,en-us}")

        for md_file in doc_files:
            rel_src = md_file.relative_to(ROOT).as_posix()
            raw = md_file.read_bytes()
            if raw.startswith(b"\xef\xbb\xbf"):
                bom_files.append(rel_src)
            try:
                text = raw.decode("utf-8")
            except UnicodeDecodeError as err:
                decode_errors.append(f"{rel_src}: {err}")
                continue
            for line_no, line in _iter_non_fenced_lines(text):
                cleaned = _strip_inline_code(line)
                match = RAW_HTML_TAG_RE.search(cleaned)
                if match:
                    html_hits.append(f"{rel_src}:{line_no}: raw HTML tag {match.group(0)!r}")

        self.assertEqual(bom_files, [], f"UTF-8 BOM found in docs: {bom_files}")
        self.assertEqual(decode_errors, [], f"Invalid UTF-8 docs: {decode_errors}")
        self.assertEqual(html_hits, [], "Raw HTML block tags found in docs:\n" + "\n".join(html_hits))


class McpReadManualTests(unittest.TestCase):
    def test_structured_manual_index_and_queries(self):
        listing = mcp_server.read_manual({})
        self.assertIn("sections", listing)
        self.assertIn("pages", listing)
        self.assertIsInstance(listing["sections"], list)
        self.assertTrue(listing["sections"])
        self.assertIsInstance(listing["pages"], list)
        self.assertTrue(listing["pages"])
        for page in listing["pages"]:
            self.assertIn("slug", page)
            self.assertIn("title", page)
            self.assertIn("sections", page)

        quick = mcp_server.read_manual({"section": "快速开始"})
        self.assertEqual(quick["slug"], "manual/quick-start")
        self.assertEqual(quick["source"], "docs/zh-cn/manual/quick-start.md")
        self.assertTrue(quick["content"].strip())

        fishing = mcp_server.read_manual({"section": "自动钓鱼"})
        self.assertEqual(fishing["slug"], "manual/features/fishing")
        self.assertEqual(fishing["source"], "docs/zh-cn/manual/features/fishing.md")
        self.assertTrue(fishing["content"].strip())

        by_slug = mcp_server.read_manual({"section": "manual/features/fishing"})
        self.assertEqual(by_slug["source"], "docs/zh-cn/manual/features/fishing.md")
        by_stem = mcp_server.read_manual({"section": "fishing"})
        self.assertEqual(by_stem["source"], "docs/zh-cn/manual/features/fishing.md")

        # 选取任一不会先命中页面 slug/标题的二级标题，验证按 ## 二级标题查询返回分节正文与 source
        page_keys = [
            key.casefold()
            for p in listing["pages"]
            for key in (p["slug"], p["slug"].removeprefix("manual/"), p["title"])
            if key
        ]
        h2_candidate = next(
            (
                (p["slug"], sec)
                for p in listing["pages"]
                for sec in p["sections"]
                if not any(pk.startswith(sec.casefold()) for pk in page_keys)
            ),
            None,
        )
        if h2_candidate is not None:
            _, h2_title = h2_candidate
            h2_res = mcp_server.read_manual({"section": h2_title})
            self.assertEqual(h2_res.get("section"), h2_title)
            self.assertTrue(h2_res["content"].startswith(f"## {h2_title}"))
            self.assertTrue(h2_res["source"].startswith("docs/zh-cn/manual/"))

        # 确认移除带 .md 的 name 后，README.md 不会在前缀匹配轮误吞 "re" / "read"
        re_hit = mcp_server.read_manual({"section": "re"})
        self.assertEqual(re_hit["slug"], "manual/features/resident-assist")
        with self.assertRaises(mcp_server.ToolError):
            mcp_server.read_manual({"section": "read"})
        with self.assertRaises(mcp_server.ToolError):
            mcp_server.read_manual({"section": "__nonexistent_section_xyz__"})
        with self.assertRaises(mcp_server.ToolError):
            mcp_server.read_manual({"section": 123})

    def test_fallback_to_single_manual_md(self):
        with tempfile.TemporaryDirectory() as tmp:
            fake_root = Path(tmp)
            legacy_file = fake_root / "docs" / "manual.md"
            legacy_file.parent.mkdir(parents=True, exist_ok=True)
            legacy_file.write_text(
                "# 用户手册\n\n"
                "## 快速开始\n"
                "解压后运行。\n\n"
                "```bash\n"
                "## 代码块里的注释不应成为章节\n"
                "echo ok\n"
                "```\n\n"
                "## 自动钓鱼\n"
                "支持三种模式。\n",
                encoding="utf-8",
            )
            with mock.patch.object(mcp_server, "ROOT", fake_root):
                listing = mcp_server.read_manual({})
                self.assertEqual(listing, {"sections": ["快速开始", "自动钓鱼"]})

                res = mcp_server.read_manual({"section": "快速"})
                self.assertIn("解压后运行", res["content"])
                self.assertEqual(res["source"], "docs/manual.md")

                with self.assertRaises(mcp_server.ToolError):
                    mcp_server.read_manual({"section": "不存在的章节"})

    def test_structured_manual_without_nav_json_falls_back_to_sorted(self):
        with tempfile.TemporaryDirectory() as tmp:
            fake_root = Path(tmp)
            manual_dir = fake_root / "docs" / "zh-cn" / "manual"
            (manual_dir / "features").mkdir(parents=True, exist_ok=True)
            (manual_dir / "README.md").write_text("# 导览\n\n## 总览\n内容 A\n", encoding="utf-8")
            (manual_dir / "features" / "fishing.md").write_text(
                "# 自动钓鱼\n\n## 海岸巡逻\n沿深水线巡航。\n",
                encoding="utf-8",
            )
            with mock.patch.object(mcp_server, "ROOT", fake_root):
                listing = mcp_server.read_manual({})
                slugs = [page["slug"] for page in listing["pages"]]
                self.assertEqual(slugs, ["manual", "manual/features/fishing"])
                sec = mcp_server.read_manual({"section": "海岸巡逻"})
                self.assertEqual(sec["source"], "docs/zh-cn/manual/features/fishing.md")
                self.assertIn("沿深水线巡航", sec["content"])
                with self.assertRaises(mcp_server.ToolError):
                    mcp_server.read_manual({"section": "re"})

    def test_app_root_prefers_env_override(self):
        import os
        from maapetit.paths import app_root

        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp).resolve()
            with mock.patch.dict(os.environ, {"MAAPETIT_ROOT": str(target)}, clear=False):
                self.assertEqual(app_root(), target)
            with mock.patch.dict(os.environ, {"MAAPETIT_ROOT": "", "MAAPETIT_DEV_HOME": str(target)}, clear=False):
                self.assertEqual(app_root(), target)

    def test_legacy_mcp_shim_warns_on_stderr_without_polluting_stdout(self):
        import subprocess
        import sys

        result = subprocess.run(
            [sys.executable, str(ROOT / "ai" / "mcp_server.py"), "--help"],
            capture_output=True,
            text=True,
            check=True,
        )
        self.assertIn("deprecated", result.stderr.lower())
        self.assertIn("python -m maapetit.mcp", result.stderr)
        self.assertNotIn("deprecated", result.stdout.lower())



class McpRequestTests(unittest.TestCase):
    def test_invalid_requests_do_not_interrupt_the_stdio_session(self):
        import subprocess
        import sys

        messages = [
            None, 123, ["id"], {"method": "notifications/initialized"},
            {"id": 1, "method": "tools/call", "params": "bad"},
            {"id": 2, "method": "tools/call", "params": {"name": ["list_tasks"]}},
            {"id": 3, "method": "tools/call", "params": {"name": "list_tasks", "arguments": []}},
            {"id": 4, "method": "tools/call", "params": {
                "name": "get_task_options", "arguments": {"task": ["claim_mail"]},
            }},
            {"id": 5, "method": "unknown"},
            {"id": 6, "method": "tools/call", "params": {"name": "list_tasks"}},
            {"id": "last", "method": "ping"},
        ]
        lines = [
            json.dumps({"jsonrpc": "2.0", **message} if isinstance(message, dict) else message)
            for message in messages
        ]
        result = subprocess.run(
            [sys.executable, "-m", "maapetit.mcp"], cwd=ROOT,
            input="\n".join(lines) + "\n", capture_output=True, encoding="utf-8", timeout=15,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        replies = [json.loads(line) for line in result.stdout.splitlines()]
        self.assertEqual([reply["id"] for reply in replies], [1, 2, 3, 4, 5, 6, "last"])
        self.assertEqual(replies[0]["error"]["code"], -32602)
        for reply in replies[1:4]:
            self.assertTrue(reply["result"]["isError"], reply)
        self.assertEqual(replies[4]["error"]["code"], -32601)
        self.assertFalse(replies[5]["result"]["isError"])
        self.assertEqual(replies[6]["result"], {})

    def test_optional_null_arguments_keep_their_defaults(self):
        for name, arguments in (
            ("read_manual", {"section": None}),
            ("get_task_options", {"task": "claim_mail", "page": None}),
        ):
            with self.subTest(name=name):
                result = mcp_server.handle({
                    "method": "tools/call", "params": {"name": name, "arguments": arguments},
                })
                self.assertFalse(result["isError"], result)

    def test_invalid_task_name_is_rejected_before_a_write_tool_runs(self):
        with mock.patch.object(mcp_server, "ALLOW_WRITE", True), \
             mock.patch.object(mcp_server, "writable_config") as writable:
            result = mcp_server.handle({
                "method": "tools/call",
                "params": {"name": "add_task", "arguments": {"page": "默认", "task": {}}},
            })
        writable.assert_not_called()
        self.assertTrue(result["isError"])
        self.assertIn("task", result["content"][0]["text"])


class McpProcessAndDeveloperGuardTests(unittest.TestCase):
    def test_linux_running_detects_maapetit_and_mxu_in_proc(self):
        with tempfile.TemporaryDirectory() as tmp:
            proc = Path(tmp)
            # Unrelated process
            (proc / "1001").mkdir()
            (proc / "1001" / "comm").write_text("python3\n", encoding="utf-8")
            (proc / "1001" / "cmdline").write_bytes(b"/usr/bin/python3\x00-m\x00maapetit.mcp\x00")
            self.assertFalse(mcp_server._linux_running(proc))

            # Release binary MaaPetit
            (proc / "1002").mkdir()
            (proc / "1002" / "comm").write_text("MaaPetit\n", encoding="utf-8")
            self.assertTrue(mcp_server._linux_running(proc))

        with tempfile.TemporaryDirectory() as tmp:
            proc = Path(tmp)
            # Dev binary mxu via cmdline
            (proc / "2002").mkdir()
            (proc / "2002" / "comm").write_text("other\n", encoding="utf-8")
            (proc / "2002" / "cmdline").write_bytes(b"/tmp/target/debug/mxu\x00--dev\x00")
            self.assertTrue(mcp_server._linux_running(proc))

        # Vanished PID (missing comm/cmdline) is treated as exited, not running
        with tempfile.TemporaryDirectory() as tmp:
            proc = Path(tmp)
            (proc / "3003").mkdir()
            self.assertFalse(mcp_server._linux_running(proc))

        # Unreadable PID (PermissionError on both comm and cmdline) fails closed and blocks writes
        with tempfile.TemporaryDirectory() as tmp:
            proc = Path(tmp)
            pid_dir = proc / "4004"
            pid_dir.mkdir()
            (pid_dir / "comm").write_text("other\n", encoding="utf-8")
            (pid_dir / "cmdline").write_bytes(b"/usr/bin/other\x00")
            orig_read_text = Path.read_text
            orig_read_bytes = Path.read_bytes

            def deny_pid_text(self_path, *args, **kwargs):
                if self_path.parent == pid_dir:
                    raise PermissionError("denied")
                return orig_read_text(self_path, *args, **kwargs)

            def deny_pid_bytes(self_path, *args, **kwargs):
                if self_path.parent == pid_dir:
                    raise PermissionError("denied")
                return orig_read_bytes(self_path, *args, **kwargs)

            with mock.patch.object(Path, "read_text", deny_pid_text), \
                 mock.patch.object(Path, "read_bytes", deny_pid_bytes):
                self.assertTrue(mcp_server._linux_running(proc))
                with mock.patch.object(mcp_server.os, "name", "posix"), \
                     mock.patch.object(mcp_server.sys, "platform", "linux"), \
                     mock.patch.object(mcp_server, "ALLOW_WRITE", True), \
                     mock.patch.object(mcp_server, "_linux_running", lambda _orig=mcp_server._linux_running: _orig(proc)):
                    with self.assertRaises(mcp_server.ToolError):
                        mcp_server.writable_config()

        # Missing /proc fails closed
        self.assertTrue(mcp_server._linux_running(Path("/nonexistent_proc_dir_xyz")))

    def test_windows_running_handles_localized_tasklist_output_as_bytes(self):
        no_match = "信息: 没有运行的任务匹配指定标准。\r\n".encode("gbk")
        with (
            mock.patch.object(mcp_server.os, "name", "nt"),
            mock.patch.object(mcp_server.subprocess, "CREATE_NO_WINDOW", 0, create=True),
            mock.patch.object(mcp_server.subprocess, "run") as run,
        ):
            run.return_value = mock.Mock(returncode=0, stdout=no_match)
            self.assertFalse(mcp_server.running())
            self.assertFalse(run.call_args.kwargs.get("text"))

            run.return_value.stdout = b"MaaPetit.exe             1234 Console    1    80,000 K\r\n"
            self.assertTrue(mcp_server.running())

            run.return_value.stdout = b""
            self.assertTrue(mcp_server.running())

    def test_windows_running_fails_closed_on_nonzero_exit(self):
        fake_res = mock.Mock(returncode=1, stdout=b"Access denied")
        with mock.patch.object(mcp_server.os, "name", "nt"), \
             mock.patch.object(mcp_server.subprocess, "run", return_value=fake_res), \
             mock.patch.object(mcp_server.subprocess, "CREATE_NO_WINDOW", 0, create=True):
            self.assertTrue(mcp_server.running())

    def test_backup_refuses_lossy_rollback_and_keeps_sealed_fields(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            config = root / "mxu-MaaPetit.json"
            original = {
                "settings": {"theme": "dark", "mirrorChyan": {"githubPat": "unsafe"},
                             "externalNotification": {"configs": [{"body": "enc:v1:unsafe",
                                                                   "url": "enc:v2:sealed"}]},
                             "proxy": {"url": "http://user:unsafe@proxy"}},
                "instances": [{"encryptedValues": {"pass": "unsafe"}, "args": "unsafe"}],
            }
            config.write_text(json.dumps(original), encoding="utf-8")
            with mock.patch.multiple(mcp_server, ROOT=root, CONFIG=config, BACKUPS=root / "ai-backups"):
                with self.assertRaisesRegex(mcp_server.ToolError, "桌面端"):
                    mcp_server.save_config(original)
                self.assertEqual(mcp_server.read_json(config), original)
                self.assertFalse(list((root / "ai-backups").glob("*.json")))
                original = {"settings": {"theme": "dark"}, "instances": [{"args": "enc:v2:sealed"}]}
                config.write_text(json.dumps(original), encoding="utf-8")
                backup = root / mcp_server.save_config(original)
            saved = backup.read_text(encoding="utf-8")
            self.assertNotIn("unsafe", saved)
            self.assertIn("enc:v2:sealed", saved)
            self.assertIn("dark", saved)
            self.assertEqual(mcp_server.read_json(config), original)

    def test_retired_webhooks_are_removed_from_live_and_backup_configs(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            path = root / "mxu-MaaPetit.json"
            config = {"settings": {
                "runResultWebhook": "old",
                "externalNotification": {
                    "delivery": {"enable": True},
                    "configs": [{"type": "legacyWebhook", "url": "enc:v2:old"}],
                },
            }}
            path.write_text(json.dumps(config), encoding="utf-8")
            with mock.patch.multiple(mcp_server, ROOT=root, CONFIG=path, BACKUPS=root / "ai-backups"):
                backup = root / mcp_server.save_config(config)
            for source in (path, backup):
                self.assertEqual(mcp_server.read_json(source)["settings"], {
                    "externalNotification": {"delivery": {"enable": False}, "configs": []},
                })

    def test_visible_blocks_developer_only_and_route_test_tasks(self):
        self.assertFalse(mcp_server.visible({"name": "x", "group": ["daily"], "developer_only": True}))
        self.assertFalse(mcp_server.visible({"name": "y", "group": ["routine"], "entry": "MaaPetit_RouteTest"}))
        self.assertTrue(mcp_server.visible({"name": "z", "group": ["routine"]}))

        listed_names = {t["name"] for t in mcp_server.list_tasks({})}
        for dev_task in ("daily_routine", "crop_market_check", "galactic_bazaar_daily", "coastal_patrol_test"):
            self.assertNotIn(dev_task, listed_names)

    def test_write_tools_block_developer_tasks_and_setup_status_filters_them(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg_path = Path(tmp) / "mxu-MaaPetit.json"
            cfg_data = {
                "settings": {"setupVersion": "0.2.5"},
                "instances": [{
                    "id": "default",
                    "name": "默认配置",
                    "tasks": [
                        {"id": "1", "taskName": "claim_mail", "enabled": True, "optionValues": {}},
                        {"id": "2", "taskName": "daily_routine", "enabled": False, "optionValues": {}},
                    ],
                }],
            }
            cfg_path.write_text(json.dumps(cfg_data, ensure_ascii=False), encoding="utf-8")

            running_mock = mock.Mock(return_value=False)
            with mock.patch.object(mcp_server, "CONFIG", cfg_path), \
                 mock.patch.object(mcp_server, "BACKUPS", Path(tmp) / "backups"), \
                 mock.patch.object(mcp_server, "ALLOW_WRITE", True), \
                 mock.patch.object(mcp_server, "running", running_mock):
                status = mcp_server.get_setup_status({})
                self.assertEqual(running_mock.call_count, 1)
                self.assertTrue(status["can_write"])
                page_tasks = [t["task"] for t in status["pages"][0]["tasks"]]
                self.assertIn("claim_mail", page_tasks)
                self.assertNotIn("daily_routine", page_tasks)

                original_bytes = cfg_path.read_bytes()
                with mock.patch.object(mcp_server, "save_config") as save_mock:
                    with self.assertRaises(mcp_server.ToolError):
                        mcp_server.set_task_enabled({"page": "默认配置", "task": "daily_routine", "enabled": True})
                    with self.assertRaises(mcp_server.ToolError):
                        mcp_server.set_task_option({
                            "page": "默认配置",
                            "task": "daily_routine",
                            "option": "Daily_CropMarketMinRatio",
                            "value": "150",
                        })
                    save_mock.assert_not_called()
                self.assertEqual(cfg_path.read_bytes(), original_bytes)


if __name__ == "__main__":
    unittest.main()
