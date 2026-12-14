"""MaaPetit MCP & live game Agent server.

Speaks MCP over stdio (and bridges cleanly to the built-in Tauri `/mcp` HTTP endpoint)
using the Python standard library at startup so the bundled runtime launches immediately.
Both configuration write (with live client `/api/config` sync + automatic backups) and
in-game character / M-map control are enabled by default; pass `--read-only` or
`--no-control` to restrict permissions.
"""
from collections.abc import Callable
from datetime import datetime
import argparse
import errno
import io
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
from typing import Any
import urllib.error
import urllib.request
from uuid import uuid4

from maapetit.paths import app_root

ROOT = app_root()
_DEFAULT_CONFIG = (ROOT / "config" / "mxu-MaaPetit.json").resolve()
CONFIG = ROOT / "config" / "mxu-MaaPetit.json"
BACKUPS = ROOT / "config" / "ai-backups"
MANUAL = ROOT / "docs" / "manual.md"
_DEFAULT_MANUAL = MANUAL
PROTOCOL_VERSION = "2025-06-18"
MAX_BACKUPS = 20
DEFAULT_WEB_PORT = 12701
_NO_PROXY_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))
# 由 writable_config() 探测并交给紧随其后的 save_config() 使用，避免给函数挂动态属性触发 ty 报错。
_ACTIVE_LIVE_PORT: int | None = None
# Not safe to turn on for users: they exist for development and need manual setup.
HIDDEN_GROUPS = {"developer", "developer_zhaoxi", "developer_xinghai"}
ROUTE_TEST_ENTRY = "MaaPetit_RouteTest"
LINUX_APP_NAMES = {"maapetit", "mxu"}


class ToolError(Exception):
    """A problem the AI can explain to the user or correct."""


class InvalidParamsError(Exception):
    """The request parameters cannot be passed to an MCP method."""


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


def load_interface():
    data = read_json(ROOT / "interface.json")
    translations = {}
    languages = data.get("languages") or {}
    for lang_key in ("zh_cn", "en_us"):
        rel = languages.get(lang_key)
        if rel and (ROOT / rel).is_file():
            translations = read_json(ROOT / rel)
            break

    def resolve(value):
        if isinstance(value, str) and value.startswith("$"):
            return translations.get(value[1:], value[1:])
        if isinstance(value, list):
            return [resolve(item) for item in value]
        if isinstance(value, dict):
            return {k: (resolve(v) if k in ("label", "description", "pattern_msg", "min_filled_msg") else v) for k, v in value.items()}
        return value

    def resolve_tree(obj):
        if isinstance(obj, list):
            return [resolve_tree(item) for item in obj]
        if isinstance(obj, dict):
            return {
                k: (resolve(v) if k in ("label", "description", "pattern_msg", "min_filled_msg") else resolve_tree(v))
                for k, v in obj.items()
            }
        return obj

    tasks, options, presets, pretasks, global_options = (
        list(data.get("task", [])), dict(data.get("option", {})), list(data.get("preset", [])),
        list(data.get("pretask", [])), list(data.get("global_option", [])))
    for name in data.get("import", []):
        part = read_json(ROOT / name)
        tasks += part.get("task", [])
        options.update(part.get("option", {}))
        presets += part.get("preset", [])
        pretasks += part.get("pretask", [])
        global_options += part.get("global_option", [])
    return {
        "version": data.get("version"),
        "tasks": resolve_tree(tasks),
        "options": resolve_tree(options),
        "presets": resolve_tree(presets),
        "pretasks": resolve_tree(pretasks),
        "global_options": global_options,
    }


def visible(task):
    if task.get("developer_only") is True or task.get("entry") == ROUTE_TEST_ENTRY:
        return False
    return not HIDDEN_GROUPS.intersection(task.get("group", []))


def task_definitions(interface):
    definitions = {task["name"]: task for task in interface["tasks"]}
    for item in interface["pretasks"]:
        definitions[f"__MXU_PRETASK__{item.get('name') or item.get('exec')}"] = {**item, "name": f"__MXU_PRETASK__{item.get('name') or item.get('exec')}"}
    return definitions


def option_keys(option_key, options, found=None):
    """An option and every option nested under its cases."""
    found = [] if found is None else found
    if option_key in found or option_key not in options:
        return found
    found.append(option_key)
    for case in options[option_key].get("cases", []):
        for nested in case.get("option", []):
            option_keys(nested, options, found)
    return found


def describe_option(key, definition):
    kind = definition.get("type", "select")
    result = {"key": key, "type": kind, "label": definition.get("label"),
              "description": definition.get("description")}
    if kind in ("select", "checkbox"):
        result["cases"] = [{"name": case["name"], "label": case.get("label")} for case in definition.get("cases", [])]
        result["default"] = definition.get("default_case")
    elif kind == "switch":
        result["default"] = definition.get("default_case")
    elif kind in ("input", "hotkey"):
        entries = definition.get("inputs" if kind == "input" else "hotkeys", [])
        result["fields"] = [{"name": item["name"], "label": item.get("label"), "default": item.get("default"),
                             "format": item.get("pattern_msg")} for item in entries]
        if definition.get("min_filled"):
            result["min_filled"] = definition["min_filled"]
        if definition.get("min_filled_msg"):
            result["min_filled_msg"] = definition["min_filled_msg"]
    return result


def _linux_running(proc_root=Path("/proc")):
    """Inspect /proc on Linux for MaaPetit/mxu processes. Fail-closed on error."""
    try:
        entries = list(proc_root.iterdir())
    except OSError:
        return True
    self_pid = str(os.getpid())
    for entry in entries:
        if not entry.name.isdigit() or entry.name == self_pid:
            continue
        identified = False
        exited = False
        try:
            comm = (entry / "comm").read_text(encoding="utf-8", errors="ignore").strip().lower()
            identified = True
            if comm in LINUX_APP_NAMES:
                return True
        except (FileNotFoundError, ProcessLookupError):
            exited = True
        except OSError as err:
            if err.errno in (errno.ENOENT, errno.ESRCH):
                exited = True
        if not exited:
            try:
                raw_cmd = (entry / "cmdline").read_bytes()
                identified = True
                if raw_cmd:
                    argv0 = raw_cmd.split(b"\0", 1)[0].decode("utf-8", errors="ignore")
                    if Path(argv0).name.lower() in LINUX_APP_NAMES:
                        return True
            except (FileNotFoundError, ProcessLookupError):
                exited = True
            except OSError as err:
                if err.errno in (errno.ENOENT, errno.ESRCH):
                    exited = True
        if not identified and not exited:
            return True
    return False


def running():
    """Whether the app holds the config. Unknown counts as running, so writes stay safe."""
    if os.name == "nt":
        try:
            # tasklist can use the Windows code page even in Python's UTF-8 mode.
            # Only the ASCII image name is needed, so keep the output as bytes.
            res = subprocess.run(
                ["tasklist", "/FI", "IMAGENAME eq MaaPetit.exe", "/NH"],
                capture_output=True, timeout=10,
                creationflags=subprocess.CREATE_NO_WINDOW,
            )
        except (OSError, subprocess.SubprocessError):
            return True
        if res.returncode != 0 or not res.stdout:
            return True
        return b"maapetit.exe" in res.stdout.lower()
    if sys.platform.startswith("linux"):
        return _linux_running()
    return True


def load_config():
    if not CONFIG.is_file():
        return None
    return read_json(CONFIG)


def page_of(config, page):
    if config is None:
        raise ToolError("还没有配置文件。请先打开一次 MaaPetit，完成首次设置后关闭，再继续。")
    instances = config.get("instances", [])
    matches = [item for item in instances if item.get("name") == page or item.get("id") == page]
    if len(matches) != 1:
        raise ToolError(f"找不到配置页「{page}」。现有配置页：{[item.get('name') for item in instances]}")
    return matches[0]


def task_of(page, task_name):
    tasks = [task for task in page.get("tasks", []) if task.get("taskName") == task_name]
    if not tasks:
        raise ToolError(f"配置页「{page.get('name')}」没有任务 {task_name}，可以用 add_task 添加。")
    return tasks[0]


def checked_value(key, definition, value):
    """Convert a plain JSON value to the app's stored form, or explain what is wrong."""
    kind = definition.get("type", "select")
    if kind == "switch":
        if not isinstance(value, bool):
            raise ToolError(f"选项 {key} 需要 true 或 false。")
        return {"type": "switch", "value": value}
    names = [case["name"] for case in definition.get("cases", [])]
    if kind == "select":
        if value not in names:
            raise ToolError(f"选项 {key} 只能选择 {names}。")
        return {"type": "select", "caseName": value}
    if kind == "checkbox":
        if not isinstance(value, list) or any(item not in names for item in value):
            raise ToolError(f"选项 {key} 需要从 {names} 中选择的数组。")
        return {"type": "checkbox", "caseNames": value}
    if kind in ("input", "hotkey"):
        entries = definition.get("inputs" if kind == "input" else "hotkeys", [])
        if not isinstance(value, dict) or any(not isinstance(item, str) for item in value.values()):
            raise ToolError(f"选项 {key} 需要字段名到字符串的对象：{[item['name'] for item in entries]}")
        allowed = {item["name"]: item for item in entries}
        min_filled = int(definition.get("min_filled") or 0)
        normalized = {}
        for name, text in value.items():
            if name not in allowed:
                raise ToolError(f"选项 {key} 没有字段 {name}。")
            cleaned = text.strip()
            pattern = allowed[name].get("verify")
            if pattern and (cleaned or min_filled <= 0) and not re.search(pattern, cleaned):
                raise ToolError(f"{key}.{name} 的值不符合要求：{allowed[name].get('pattern_msg') or pattern}")
            normalized[name] = cleaned
        merged = {**{item["name"]: item.get("default", "") for item in entries}, **normalized}
        if min_filled > 0:
            filled = sum(1 for item in entries if str(merged.get(item["name"], "")).strip())
            if filled < min_filled:
                raise ToolError(definition.get("min_filled_msg") or f"选项 {key} 至少需要填写 {min_filled} 项。")
        return {"type": kind, "values": merged}
    raise ToolError(f"选项 {key} 的类型 {kind} 暂不支持修改。")


def _norm_dir_str(raw: object) -> str:
    s = str(raw or "").strip().replace("\\", "/").rstrip("/")
    return s.lower() if sys.platform.startswith("win") else s


def _expected_data_dir_str() -> str | None:
    cfg_s = str(CONFIG).replace("\\", "/")
    root_s = str(ROOT).replace("\\", "/").rstrip("/")
    if not cfg_s.endswith("/config/mxu-MaaPetit.json"):
        return None
    prefix = cfg_s[: -len("/config/mxu-MaaPetit.json")].rstrip("/")
    if _norm_dir_str(prefix) != _norm_dir_str(root_s):
        return None
    return _norm_dir_str(root_s)


def _http_json(method: str, url: str, payload=None, timeout: float = 0.45):
    data = None
    headers = {"Accept": "application/json"}
    if payload is not None:
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        headers["Content-Type"] = "application/json; charset=utf-8"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    with _NO_PROXY_OPENER.open(req, timeout=timeout) as resp:
        raw = resp.read().decode("utf-8")
        return json.loads(raw) if raw.strip() else {}


def _find_live_api_port(config=None) -> int | None:
    expected_dir = _expected_data_dir_str()
    if not expected_dir:
        return None
    pref = DEFAULT_WEB_PORT
    if isinstance(config, dict):
        raw_p = (config.get("settings") or {}).get("webServerPort")
        if isinstance(raw_p, int) and 1 <= raw_p <= 65535:
            pref = raw_p
    ports = [pref] + [p for p in range(DEFAULT_WEB_PORT, DEFAULT_WEB_PORT + 5) if p != pref]
    for port in ports:
        try:
            info = _http_json("GET", f"http://127.0.0.1:{port}/api/interface", timeout=0.35)
            if not isinstance(info, dict):
                continue
            remote_data = _norm_dir_str(info.get("dataPath") or info.get("basePath"))
            if remote_data and remote_data == expected_dir:
                return port
        except (OSError, ValueError, urllib.error.URLError, NotImplementedError):
            continue
    return None


_BACKUP_SECRETS = {"cdk", "cdkEncrypted", "githubPat", "githubPatEncrypted"}
_BACKUP_METADATA = {"cdkLast4", "cdkConfigured", "githubPatLast4", "githubPatConfigured"}


def _remove_legacy_webhooks(config):
    settings = config.get("settings")
    if not isinstance(settings, dict):
        return
    had_url = "runResultWebhook" in settings
    settings.pop("runResultWebhook", None)
    notification = settings.get("externalNotification")
    if not isinstance(notification, dict) or not isinstance(notification.get("configs"), list):
        return
    channels = notification["configs"]
    kept = [c for c in channels if not isinstance(c, dict) or c.get("type") != "legacyWebhook"]
    notification["configs"] = kept
    if not kept and (channels or had_url) and isinstance(notification.get("delivery"), dict):
        notification["delivery"]["enable"] = False


def _prepare_backup(value, parent=""):
    """Keep local v2 envelopes for rollback, never copy legacy secrets."""
    if isinstance(value, list):
        for item in value:
            _prepare_backup(item, parent)
    elif isinstance(value, dict):
        for key, child in list(value.items()):
            sensitive = (
                parent == "encryptedValues"
                or key in {"runResultWebhook", "appSecret", "headers", "body", "args"}
                or (key == "url" and (parent != "proxy" or "@" in str(child)))
            )
            sealed = isinstance(child, str) and child.startswith("enc:v2:")
            secret = key in _BACKUP_SECRETS
            if child and (secret or (sensitive and not sealed)):
                raise ToolError("旧配置含无法完整备份的敏感字段，请先在桌面端保存配置并关闭软件，再重试。")
            if secret or key in _BACKUP_METADATA:
                del value[key]
            else:
                _prepare_backup(child, key)


def save_config(config):
    """Back up, then replace on disk (and sync live to running MaaPetit API when connected)."""
    global _ACTIVE_LIVE_PORT
    live_port = _ACTIVE_LIVE_PORT
    _ACTIVE_LIVE_PORT = None
    BACKUPS.mkdir(parents=True, exist_ok=True)
    backup = BACKUPS / f"mxu-MaaPetit-{datetime.now():%Y%m%d-%H%M%S}-{uuid4().hex[:6]}.json"
    previous = read_json(CONFIG) if CONFIG.is_file() else json.loads(json.dumps(config))
    _remove_legacy_webhooks(previous)
    _prepare_backup(previous)
    backup.write_text(json.dumps(previous, ensure_ascii=False, indent=2), encoding="utf-8")
    for old in sorted(BACKUPS.glob("mxu-MaaPetit-*.json"))[:-MAX_BACKUPS]:
        old.unlink(missing_ok=True)
    _remove_legacy_webhooks(config)
    if live_port:
        try:
            _http_json("POST", f"http://127.0.0.1:{live_port}/api/config", payload=config, timeout=1.5)
            return str(backup.relative_to(ROOT))
        except (OSError, ValueError, urllib.error.URLError) as exc:
            raise ToolError(f"同步配置到运行中的 MaaPetit 失败：{exc}") from exc
    handle, temp = tempfile.mkstemp(dir=CONFIG.parent, prefix=".mxu-ai-", suffix=".json")
    try:
        with os.fdopen(handle, "w", encoding="utf-8") as stream:
            json.dump(config, stream, ensure_ascii=False, indent=2)
        os.replace(temp, CONFIG)
    except BaseException:
        Path(temp).unlink(missing_ok=True)
        raise
    return str(backup.relative_to(ROOT))


# ---------- Reading ----------

def get_setup_status(_):
    interface = load_interface()
    definitions = task_definitions(interface)
    config = load_config()
    is_running = running()
    live_port = _find_live_api_port(config) if is_running else None
    if live_port is not None:
        try:
            live_cfg = _http_json("GET", f"http://127.0.0.1:{live_port}/api/config", timeout=0.5)
            if isinstance(live_cfg, dict):
                config = live_cfg
        except (OSError, ValueError, urllib.error.URLError):
            live_port = None
    game_win = None
    try:
        from maapetit.agent.live_control import find_game_window_fast
        game_win = find_game_window_fast()
    except Exception:
        game_win = None
    can_write = bool(ALLOW_WRITE and config is not None and (not is_running or live_port is not None))
    status = {
        "version": interface["version"], "app_running": is_running, "config_exists": config is not None,
        "can_write": can_write, "write_enabled": ALLOW_WRITE,
        "control_enabled": ALLOW_CONTROL,
        "live_api_connected": live_port is not None,
        "live_api_port": live_port,
        "game_window_found": game_win is not None,
        "game_window": ({"hwnd": hex(game_win[0]), "title": game_win[1]} if game_win else None),
        "first_run_notice_confirmed": False, "pages": [],
        "requirements": ["游戏画面为 16:9 窗口模式（推荐 1920×1080 或 1280×720）、16:10 全屏或 21:9 超宽屏；画面配置会按窗口分辨率自动识别",
                         "若游戏以管理员权限运行，请同样以管理员权限启动 MaaPetit",
                         "核对「设置 → 任务设置 → 游戏键位与对话辅助」符合当前操作习惯",
                         "所选任务涉及的界面或地图功能（如星空街市、足迹手册）已在游戏内解锁"],
    }
    if config:
        status["first_run_notice_confirmed"] = bool(config.get("settings", {}).get("setupVersion"))
        status["pages"] = [{"name": page.get("name"), "tasks": [
            {"task": task.get("taskName"), "enabled": task.get("enabled", False)}
            for task in page.get("tasks", [])
            if (defn := definitions.get(task.get("taskName"))) is None or visible(defn)
        ]} for page in config.get("instances", [])]
    return status


def list_tasks(_):
    interface = load_interface()
    definitions = task_definitions(interface)
    return [{"name": name, "label": task.get("label"), "description": task.get("description"),
             "group": task.get("group", []), "default_enabled": task.get("default_check", False),
             "options": task.get("option", [])}
            for name, task in definitions.items() if visible(task)]


def get_task_options(args):
    interface = load_interface()
    task = task_definitions(interface).get(args["task"])
    if not task or not visible(task):
        raise ToolError(f"没有任务 {args['task']}，可以先调用 list_tasks。")
    keys = []
    for key in task.get("option", []):
        option_keys(key, interface["options"], keys)
    result = {"options": [describe_option(key, interface["options"][key]) for key in keys]}
    page = args.get("page")
    if page:
        saved = task_of(page_of(load_config(), page), args["task"]).get("optionValues", {})
        result["current"] = {key: saved[key] for key in keys if key in saved}
    return result


_FENCE_RE = re.compile(r"^\s*(`{3,}|~{3,})")


def _parse_markdown_headings(text):
    """提取首个一级标题与所有二级标题分节，跳过 fenced code block 内的井号注释。"""
    lines = text.splitlines(keepends=True)
    fence_char = ""
    fence_len = 0
    h1 = ""
    h2_starts = []
    for idx, line in enumerate(lines):
        fence = _FENCE_RE.match(line)
        if fence:
            marker = fence.group(1)
            if not fence_char:
                fence_char, fence_len = marker[0], len(marker)
            elif marker[0] == fence_char and len(marker) >= fence_len and line[fence.end():].strip() == "":
                fence_char, fence_len = "", 0
            continue
        if fence_char:
            continue
        if not h1 and line.startswith("# ") and not line.startswith("## "):
            h1 = line[2:].strip()
        elif line.startswith("## ") and not line.startswith("### "):
            h2_starts.append((idx, line[3:].strip()))
    sections = []
    for pos, (start, heading) in enumerate(h2_starts):
        end = h2_starts[pos + 1][0] if pos + 1 < len(h2_starts) else len(lines)
        sections.append((heading, "".join(lines[start:end])))
    return h1, sections


def _iter_nav_items(items):
    for item in items or []:
        yield item
        yield from _iter_nav_items(item.get("children"))


def _slug_from_manual_path(path, docs_zh):
    rel = path.relative_to(docs_zh).as_posix()
    if rel.endswith("/README.md"):
        return rel[: -len("/README.md")]
    if rel == "README.md":
        return ""
    return rel[:-3] if rel.endswith(".md") else rel


def _load_structured_manual_pages():
    docs_zh = ROOT / "docs" / "zh-cn"
    manual_dir = docs_zh / "manual"
    if not manual_dir.is_dir():
        return []
    ordered = []
    seen = set()
    nav_path = ROOT / "docs" / "nav.json"
    if nav_path.is_file():
        nav = read_json(nav_path)
        for group in nav.get("sections", []):
            if group.get("id") != "manual":
                continue
            for item in _iter_nav_items(group.get("items")):
                rel_file = item.get("file")
                if not rel_file:
                    continue
                target = (docs_zh / rel_file).resolve()
                if not target.is_file() or not target.is_relative_to(docs_zh.resolve()):
                    continue
                seen.add(target)
                title_map = item.get("title")
                title = title_map.get("zh-cn") if isinstance(title_map, dict) else None
                ordered.append((target, item.get("slug") or _slug_from_manual_path(target, docs_zh), title))
    # README.md 固定排在同目录最前，避免 Windows 大小写不敏感与 POSIX 字典序差异
    remaining = sorted(
        manual_dir.rglob("*.md"),
        key=lambda p: (p.relative_to(manual_dir).parent.as_posix().casefold(),
                       0 if p.name.casefold() == "readme.md" else 1,
                       p.name.casefold()),
    )
    for path in remaining:
        resolved = path.resolve()
        if resolved in seen:
            continue
        seen.add(resolved)
        ordered.append((resolved, _slug_from_manual_path(path, docs_zh), None))
    pages = []
    root_resolved = ROOT.resolve()
    for path, slug, nav_title in ordered:
        text = path.read_text(encoding="utf-8-sig")
        h1, h2_sections = _parse_markdown_headings(text)
        stem = path.parent.name if path.name.lower() == "readme.md" else path.stem
        rel_source = path.relative_to(root_resolved).as_posix()
        rel_doc = path.relative_to(docs_zh.resolve()).as_posix().removesuffix(".md")
        pages.append({
            "slug": slug,
            "rel_doc": rel_doc,
            "stem": stem,
            "source": rel_source,
            "title": nav_title or h1 or slug,
            "h1": h1,
            "content": text,
            "h2_sections": h2_sections,
        })
    return pages


def _match_text(candidates, key, *, prefix):
    for candidate in candidates:
        if not candidate:
            continue
        folded = candidate.casefold()
        if (folded.startswith(key) if prefix else folded == key):
            return True
    return False


def _read_legacy_manual(wanted):
    # 同时兼容单测只 patch ROOT 或只 patch MANUAL 两种方式
    manual_path = MANUAL if MANUAL != _DEFAULT_MANUAL else ROOT / "docs" / "manual.md"
    if not manual_path.is_file():
        raise ToolError(f"未找到用户手册文件：{manual_path}")
    text = manual_path.read_text(encoding="utf-8-sig")
    _, sections = _parse_markdown_headings(text)
    titles = [heading for heading, _ in sections]
    if not wanted:
        return {"sections": titles}
    key = wanted.casefold()
    for prefix in (False, True):
        for heading, body in sections:
            folded = heading.casefold()
            if (folded.startswith(key) if prefix else folded == key):
                return {"content": body, "source": "docs/manual.md"}
    raise ToolError(f"手册没有章节「{wanted}」。现有章节：{titles}")


def read_manual(args):
    raw_wanted = args.get("section")
    if raw_wanted is not None and not isinstance(raw_wanted, str):
        raise ToolError("section 需要是字符串。")
    wanted = (raw_wanted or "").strip()
    pages = _load_structured_manual_pages()
    if not pages:
        return _read_legacy_manual(wanted)

    flat_sections = []
    seen_labels = set()
    page_index = []
    for page in pages:
        h2_titles = [heading for heading, _ in page["h2_sections"]]
        page_index.append({"slug": page["slug"], "title": page["title"], "sections": h2_titles})
        for label in (page["title"], *h2_titles):
            if label and label not in seen_labels:
                seen_labels.add(label)
                flat_sections.append(label)

    if not wanted:
        return {"sections": flat_sections, "pages": page_index}

    slug_key = wanted.strip("/").removesuffix(".md").casefold()
    raw_key = wanted.casefold()
    # 按 slug/文件名 -> 页面标题/一级标题 -> 二级标题三级顺序，每级均先精确后前缀匹配
    if slug_key:
        for prefix in (False, True):
            for page in pages:
                short_slug = page["slug"].removeprefix("manual/")
                candidates = (page["slug"], short_slug, page["rel_doc"], page["stem"])
                if _match_text(candidates, slug_key, prefix=prefix):
                    return {
                        "slug": page["slug"],
                        "title": page["title"],
                        "source": page["source"],
                        "content": page["content"],
                    }
    for prefix in (False, True):
        for page in pages:
            if _match_text((page["title"], page["h1"]), raw_key, prefix=prefix):
                return {
                    "slug": page["slug"],
                    "title": page["title"],
                    "source": page["source"],
                    "content": page["content"],
                }
    for prefix in (False, True):
        for page in pages:
            for heading, body in page["h2_sections"]:
                if _match_text((heading,), raw_key, prefix=prefix):
                    return {
                        "slug": page["slug"],
                        "title": page["title"],
                        "section": heading,
                        "source": page["source"],
                        "content": body,
                    }
    raise ToolError(f"手册没有章节「{wanted}」。可用章节：{flat_sections}")


# ---------- Writing ----------

def writable_config():
    global _ACTIVE_LIVE_PORT
    _ACTIVE_LIVE_PORT = None
    if not ALLOW_WRITE:
        raise ToolError("当前是只读模式。请移除 --read-only 参数或在「设置 → AI 助手」开启控制与写入。")
    disk_cfg = load_config()
    if running():
        live_port = _find_live_api_port(disk_cfg)
        if live_port is not None:
            try:
                live_cfg = _http_json("GET", f"http://127.0.0.1:{live_port}/api/config", timeout=0.8)
                if isinstance(live_cfg, dict):
                    _ACTIVE_LIVE_PORT = live_port
                    return live_cfg
            except (OSError, ValueError, urllib.error.URLError):
                pass
        raise ToolError("MaaPetit 正在运行且未开启本地控制服务，保存时会覆盖修改。请先关闭软件或在设置中开启本地服务后重试。")
    if disk_cfg is None:
        raise ToolError("还没有配置文件。请先打开一次 MaaPetit，完成首次设置后再继续。")
    return disk_cfg


def set_task_enabled(args):
    global _ACTIVE_LIVE_PORT
    config = writable_config()
    try:
        page = page_of(config, args["page"])
        interface = load_interface()
        definition = task_definitions(interface).get(args["task"])
        if not definition or not visible(definition):
            raise ToolError(f"没有任务 {args['task']}，可以先调用 list_tasks。")
        task = task_of(page, args["task"])
        if not isinstance(args["enabled"], bool):
            raise ToolError("enabled 需要 true 或 false。")
        task["enabled"] = args["enabled"]
        return {"task": args["task"], "enabled": args["enabled"], "backup": save_config(config)}
    finally:
        _ACTIVE_LIVE_PORT = None


def add_task(args):
    global _ACTIVE_LIVE_PORT
    config = writable_config()
    try:
        page = page_of(config, args["page"])
        interface = load_interface()
        definition = task_definitions(interface).get(args["task"])
        if not definition or not visible(definition):
            raise ToolError(f"没有任务 {args['task']}，可以先调用 list_tasks。")
        if any(task.get("taskName") == args["task"] for task in page.get("tasks", [])):
            raise ToolError(f"配置页已经有任务 {args['task']}。")
        page.setdefault("tasks", []).append({"id": uuid4().hex[:7], "taskName": args["task"], "enabled": True,
                                             "optionValues": {}, "expanded": False})
        return {"task": args["task"], "backup": save_config(config)}
    finally:
        _ACTIVE_LIVE_PORT = None


def set_task_option(args):
    global _ACTIVE_LIVE_PORT
    config = writable_config()
    try:
        page = page_of(config, args["page"])
        interface = load_interface()
        definition = task_definitions(interface).get(args["task"])
        if not definition or not visible(definition):
            raise ToolError(f"没有任务 {args['task']}，可以先调用 list_tasks。")
        allowed = []
        for key in definition.get("option", []):
            option_keys(key, interface["options"], allowed)
        if args["option"] not in allowed:
            raise ToolError(f"任务 {args['task']} 没有选项 {args['option']}。可用选项：{allowed}")
        task = task_of(page, args["task"])
        value = checked_value(args["option"], interface["options"][args["option"]], args["value"])
        task.setdefault("optionValues", {})[args["option"]] = value
        return {"option": args["option"], "stored": value, "backup": save_config(config)}
    finally:
        _ACTIVE_LIVE_PORT = None


def set_game_keys(args):
    global _ACTIVE_LIVE_PORT
    config = writable_config()
    try:
        interface = load_interface()
        allowed_keys = [key for key in interface["global_options"] if key.startswith("GameKey")]
        if args["option"] not in allowed_keys:
            raise ToolError(f"按键选项只能是 {allowed_keys}。")
        raw_value = args["value"] if "value" in args else args["values"]
        value = checked_value(args["option"], interface["options"][args["option"]], raw_value)
        config.setdefault("globalOptionValues", {})[args["option"]] = value
        return {"option": args["option"], "stored": value, "backup": save_config(config)}
    finally:
        _ACTIVE_LIVE_PORT = None


# ---------- Live Game & Map Control ----------

def _live_call(method_name: str, args: dict[str, Any]):
    if not ALLOW_CONTROL:
        raise ToolError("当前已禁用实时游戏操控（移除了控制权限）。请以默认模式启动 maapetit.mcp。")
    from maapetit.agent.live_control import get_live_session
    session = get_live_session(ROOT)
    try:
        return getattr(session, method_name)(args)
    except (RuntimeError, ValueError) as exc:
        raise ToolError(str(exc)) from exc


def get_game_state(args):
    return _live_call("get_game_state", args)


def capture_game_screen(args):
    return _live_call("capture_game_screen", args)


def move_character(args):
    return _live_call("move_character", args)


def turn_camera(args):
    return _live_call("turn_camera", args)


def press_game_key(args):
    return _live_call("press_game_key", args)


def click_or_swipe_game(args):
    return _live_call("click_or_swipe_game", args)


def open_map(args):
    return _live_call("open_map", args)


def close_map(args):
    return _live_call("close_map", args)


def move_map(args):
    return _live_call("move_map", args)


def locate_player_on_map(args):
    return _live_call("locate_player_on_map", args)


def get_player_position(args):
    return _live_call("get_player_position", args)


def convert_map_coordinates(args):
    return _live_call("convert_map_coordinates", args)


def navigate_to_map_point(args):
    return _live_call("navigate_to_map_point", args)


ToolEntry = tuple[Callable[[dict[str, Any]], Any], str, dict[str, Any], list[str]]

PAGE = {"type": "string", "description": "配置页名称，来自 get_setup_status"}
TASK = {"type": "string", "description": "任务名，来自 list_tasks"}
READ_TOOLS: dict[str, ToolEntry] = {
    "get_setup_status": (get_setup_status, "首先调用。返回版本、软件与游戏窗口状态、能否写入/操控、现有配置页和任务，以及开始前确认事项。", {}, []),
    "list_tasks": (list_tasks, "列出面向用户的全部任务及其说明和选项。", {}, []),
    "get_task_options": (get_task_options, "返回任务的选项、可选值和默认值；提供 page 时同时返回当前值。", {"task": TASK, "page": PAGE}, ["task"]),
    "read_manual": (
        read_manual,
        "读取中文用户手册（优先读取 docs/zh-cn/manual/ 分页目录，不存在时回退 docs/manual.md）。不带 section 时返回章节列表与页面索引；带 section 时依次按页面 slug/文件名、页面标题或二级标题（精确或前缀）返回正文。",
        {"section": {"type": "string", "description": "可选。页面 slug（如 manual/features/fishing 或 fishing）、页面标题（如 自动钓鱼）或二级标题。"}},
        [],
    ),
}
WRITE_TOOLS: dict[str, ToolEntry] = {
    "set_task_enabled": (set_task_enabled, "勾选或取消勾选任务（客户端运行时自动通过本地服务热同步）。", {"page": PAGE, "task": TASK, "enabled": {"type": "boolean"}}, ["page", "task", "enabled"]),
    "add_task": (add_task, "把任务添加到配置页末尾（客户端运行时自动热同步）。", {"page": PAGE, "task": TASK}, ["page", "task"]),
    "set_task_option": (set_task_option, "修改任务选项。switch 传布尔值，select 传 case 名，checkbox 传 case 名数组，input 传字段对象。",
                        {"page": PAGE, "task": TASK, "option": {"type": "string"}, "value": {}}, ["page", "task", "option", "value"]),
    "set_game_keys": (set_game_keys, "修改全局游戏键位选项（如 GameKey_Skip）。select 传 case 名到 value，input/hotkey 传字段对象到 value 或 values。",
                      {"option": {"type": "string"}, "value": {}, "values": {"type": "object"}}, ["option"]),
}
CONTROL_TOOLS: dict[str, ToolEntry] = {
    "get_game_state": (
        get_game_state,
        "只读获取《星布谷地》实时连接状态、是否打开了 M 大地图、是否冲刺中、已缓存岛屿与小地图位姿（不抢前台焦点）。",
        {
            "check_ocr": {"type": "boolean", "description": "是否启用 OCR 精确复核地图状态，默认 false"},
            "save_screenshot": {"type": "boolean", "description": "是否保存最新截图到 cache/runtime/agent_last_screen.png"},
        },
        [],
    ),
    "capture_game_screen": (
        capture_game_screen,
        "实时截取 1280×720 游戏画面并落盘，可选对指定 ROI 执行 PaddleOCR 文字识别或直接返回图像块。",
        {
            "ocr": {"type": "boolean", "description": "是否执行 OCR 提取画面文字与坐标框"},
            "roi": {"type": "array", "items": {"type": "integer"}, "description": "可选 [x, y, w, h] 1280×720 识别区域"},
            "include_base64": {"type": "boolean", "description": "是否在 MCP 响应中附带实时 JPEG 图像块"},
        },
        [],
    ),
    "move_character": (
        move_character,
        "操控游戏内角色 8 方向运动（自动切前台并在结束时强制释放按键防粘连；若 M 大地图打开默认先安全关图）。",
        {
            "direction": {
                "type": "string",
                "description": "移动方向：forward / backward / left / right / forward_left / forward_right / backward_left / backward_right（也支持 w/a/s/d/wa/wd/sa/sd）",
            },
            "duration_ms": {"type": "integer", "description": "按住移动时长（毫秒，40~15000），未传 distance_m 时默认 600"},
            "distance_m": {"type": "number", "description": "可选：按目标物理米数（0.05~60m）自动换算时长"},
            "sprint": {"type": "boolean", "description": "是否开启冲刺（奔跑）"},
            "jump": {"type": "boolean", "description": "移动途中是否触发跳跃/翻越"},
            "auto_close_map": {"type": "boolean", "description": "若当前处于 M 大地图是否自动先关图，默认 true"},
        },
        ["direction"],
    ),
    "turn_camera": (
        turn_camera,
        "操控角色第三人称镜头转向或一键压低俯视视角。",
        {
            "yaw_delta_deg": {"type": "number", "description": "水平转镜角度（顺时针右转为正、左转为负，-360~360）"},
            "dx": {"type": "integer", "description": "可选：直接指定水平鼠标相对像素增量（-4000~4000）"},
            "dy": {"type": "integer", "description": "可选：垂直俯仰鼠标相对像素增量（-1500~1500）"},
            "pitch_top_down": {"type": "boolean", "description": "是否平滑压低至俯视视角"},
            "island_id": {"type": "string", "description": "可选岛屿 ID，用于读取该岛实测鼠标灵敏度标定"},
            "auto_close_map": {"type": "boolean", "description": "若处于 M 大地图是否先自动关图，默认 true"},
        },
        [],
    ),
    "press_game_key": (
        press_game_key,
        "点按或长按游戏语义键位/键盘按键（如 interact / jump / map / phone / backpack / tool_ring / food / stow_tool / F / Space / Esc）。",
        {
            "key": {"type": "string", "description": "语义动作名或键名"},
            "hold_ms": {"type": "integer", "description": "按住时长（毫秒，默认 50 为轻点，>80 为按住后释放）"},
            "post_delay_ms": {"type": "integer", "description": "按键后等待毫秒数，默认 180"},
        },
        ["key"],
    ),
    "click_or_swipe_game": (
        click_or_swipe_game,
        "在归一化 1280×720 游戏画面执行点击（支持按住 Alt 呼出光标）或无惯性拖拽滑动。",
        {
            "x": {"type": "integer", "description": "起点 X (0~1279)"},
            "y": {"type": "integer", "description": "起点 Y (0~719)"},
            "end_x": {"type": "integer", "description": "可选：拖拽终点 X (0~1279)，与 end_y 同传时执行滑动"},
            "end_y": {"type": "integer", "description": "可选：拖拽终点 Y (0~719)"},
            "duration_ms": {"type": "integer", "description": "滑动持续毫秒数，默认 240"},
            "hold_alt": {"type": "boolean", "description": "点击时是否按住 Alt 光标键，默认 false"},
            "post_delay_ms": {"type": "integer", "description": "动作后等待毫秒数，默认 250"},
        },
        ["x", "y"],
    ),
    "open_map": (
        open_map,
        "安全打开星球 M 大地图（自动校验是否已打开避免误关，支持打开后直接缩放及检测当前视口玩家）。",
        {
            "zoom_mode": {"type": "string", "description": "可选缩放：keep（默认）/ max（放大到最大平面倍率）/ min（缩小到全局）"},
            "zoom_clicks": {"type": "integer", "description": "可选自定义缩放点击次数 (1~12)"},
            "locate_player": {"type": "boolean", "description": "是否顺带检测当前画面中的玩家标记，默认 true"},
        },
        [],
    ),
    "close_map": (
        close_map,
        "安全关闭星球 M 大地图（若已在 3D 主画面则不发送按键，严防误触背包）。",
        {},
        [],
    ),
    "move_map": (
        move_map,
        "操控 M 大地图视口移动（支持 north/south/east/west WASD 平移、坐标拖拽滑动、以及放大/缩小），并返回地图是否实际移动或触达边界及玩家入屏状态。",
        {
            "direction": {"type": "string", "description": "地图平移方向：north / south / east / west（或 up/down/left/right/w/a/s/d）"},
            "hold_ms": {"type": "integer", "description": "单步 WASD 平移按住毫秒数（35~2500，默认 220）"},
            "steps": {"type": "integer", "description": "连续平移/拖拽步数（1~12，默认 1）"},
            "drag_from": {"type": "array", "items": {"type": "integer"}, "description": "可选拖拽起点 [x1, y1] (1280×720)"},
            "drag_to": {"type": "array", "items": {"type": "integer"}, "description": "可选拖拽终点 [x2, y2] (1280×720)"},
            "duration_ms": {"type": "integer", "description": "拖拽持续毫秒数，默认 260"},
            "zoom": {"type": "string", "description": "可选缩放：keep / in / out / max / min"},
            "zoom_clicks": {"type": "integer", "description": "可选缩放点击次数 (1~12)"},
            "auto_open": {"type": "boolean", "description": "若地图未打开是否自动先打开 M 大地图，默认 true"},
        },
        [],
    ),
    "locate_player_on_map": (
        locate_player_on_map,
        "实时打开 M 大地图并按全局设置（图像识别 / 两线相交校准）定位居中玩家，解算世界三维坐标 (x, y, z)、全岛像素、0.6m 网格与朝向角。",
        {
            "zoom_max": {"type": "boolean", "description": "找到玩家后是否放大到最大倍率微调居中，默认 true"},
            "close_after": {"type": "boolean", "description": "定位完成后是否自动关闭地图，默认 false"},
            "max_steps": {"type": "integer", "description": "最大闭环平移步数，默认 16"},
            "island_id": {"type": "string", "description": "可选指定岛屿缓存 ID 以投影全岛坐标与高程"},
            "player_name": {"type": "string", "description": "可选玩家昵称覆盖"},
            "mode": {"type": "string", "description": "可选覆盖校准模式：image_recognition / axis_intersection，默认遵循全局设置 PlayerPositionCalibration"},
            "edge_pair": {"type": "string", "description": "两线相交校准选边策略：auto（默认）/ top_left / bottom_right"},
        },
        [],
    ),
    "get_player_position": (
        get_player_position,
        "打开实时 M 地图查看并按全局设置 PlayerPositionCalibration 选定的算法（图像识别 / 两线相交校准）实时计算角色世界三维坐标 (x, y, z)、网格与高程来源。",
        {
            "mode": {"type": "string", "description": "可选覆盖校准模式：image_recognition / axis_intersection，留空按全局设置自动选择"},
            "edge_pair": {"type": "string", "description": "两线相交校准边界对：auto（默认）/ top_left / bottom_right"},
            "island_id": {"type": "string", "description": "可选指定岛屿缓存 ID"},
            "player_name": {"type": "string", "description": "可选玩家昵称覆盖"},
            "close_after": {"type": "boolean", "description": "查询完成后是否自动关闭 M 地图，默认 true"},
            "max_steps": {"type": "integer", "description": "最大搜寻步数，默认 16"},
        },
        [],
    ),
    "convert_map_coordinates": (
        convert_map_coordinates,
        "离线/只读坐标互转与高程查询：在世界三维坐标 (x, y, z)、全景像素 (pano_x, pano_y)、连续格 (cell_x, cell_y)、离散格 (cell_col, cell_row) 与 WorldGrid 整数格 (world_gx, world_gz) 间无损换算。",
        {
            "island_id": {"type": "string", "description": "可选岛屿缓存 ID，默认取唯一/最新缓存岛屿"},
            "world_x": {"type": "number", "description": "世界米制东向坐标 x (Unity X)"},
            "world_y": {"type": "number", "description": "世界米制北向坐标 y (Unity Z)"},
            "x": {"type": "number", "description": "同 world_x（简写）"},
            "y": {"type": "number", "description": "同 world_y（简写）"},
            "pano_x": {"type": "number", "description": "全岛全景像素 X"},
            "pano_y": {"type": "number", "description": "全岛全景像素 Y"},
            "cell_x": {"type": "number", "description": "连续 0.6m 格列坐标"},
            "cell_y": {"type": "number", "description": "连续 0.6m 格行坐标"},
            "cell_col": {"type": "integer", "description": "离散 0.6m 格列号"},
            "cell_row": {"type": "integer", "description": "离散 0.6m 格行号"},
            "world_gx": {"type": "integer", "description": "WorldGrid 整数区块格 Gx"},
            "world_gz": {"type": "integer", "description": "WorldGrid 整数区块格 Gz"},
        },
        [],
    ),
    "navigate_to_map_point": (
        navigate_to_map_point,
        "闭环驱动角色沿 2.5D 加权 A* 路线前往岛屿目标点（支持全景像素坐标 x,y 或网格坐标 cell_col,cell_row，自动起跳、冲刺并同步悬浮小地图）。",
        {
            "x": {"type": "number", "description": "目标全景像素 X 坐标"},
            "y": {"type": "number", "description": "目标全景像素 Y 坐标"},
            "cell_col": {"type": "integer", "description": "可选：目标 0.6m 网格列号（与 cell_row 同传）"},
            "cell_row": {"type": "integer", "description": "可选：目标 0.6m 网格行号"},
            "island_id": {"type": "string", "description": "可选岛屿缓存 ID，默认取最新已建图岛屿"},
            "max_leg_sec": {"type": "number", "description": "单次导航超时秒数（5~180，默认 90）"},
        },
        [],
    ),
}
ALLOW_WRITE = True
ALLOW_CONTROL = True


def tools() -> dict[str, ToolEntry]:
    active: dict[str, ToolEntry] = dict(READ_TOOLS)
    if ALLOW_WRITE:
        active.update(WRITE_TOOLS)
    if ALLOW_CONTROL:
        active.update(CONTROL_TOOLS)
    return active


def schema(name, entry):
    _, description, properties, required = entry
    return {"name": name, "description": description, "inputSchema": {
        "type": "object", "properties": properties, "required": required, "additionalProperties": False}}


def handle(message):
    method = message.get("method")
    params = message.get("params")
    if params is None:
        params = {}
    elif not isinstance(params, dict):
        raise InvalidParamsError("params must be an object")
    if method == "initialize":
        return {"protocolVersion": PROTOCOL_VERSION, "capabilities": {"tools": {}},
                "serverInfo": {"name": "maapetit", "version": load_interface()["version"]},
                "instructions": "MaaPetit 智能体控制与配置服务（默认已启用配置热同步与实时游戏操控）。可先调用 get_setup_status 或 get_game_state 查看客户端与游戏状态；支持操控角色八向移动/冲刺/跳跃/转镜、打开/关闭/平移/缩放 M 大地图、在地图上闭环定位玩家与 A* 定点导航。"}
    if method == "ping":
        return {}
    if method == "tools/list":
        return {"tools": [schema(name, entry) for name, entry in tools().items()]}
    if method == "tools/call":
        name = params.get("name")
        if not isinstance(name, str):
            return text_result("工具名 name 需要是字符串。", True)
        entry = tools().get(name)
        if not entry:
            return text_result(f"没有工具 {name}。", True)
        arguments = params.get("arguments")
        if arguments is None:
            arguments = {}
        elif not isinstance(arguments, dict):
            return text_result("工具参数 arguments 需要是 JSON 对象。", True)
        handler, _, properties, required = entry
        for key, value in arguments.items():
            if value is None and key not in required:
                continue  # Optional page and section accept null as their default.
            if properties.get(key, {}).get("type") == "string" and not isinstance(value, str):
                return text_result(f"{key} 需要是字符串。", True)
        try:
            res = handler(arguments)
            if isinstance(res, dict) and isinstance(res.get("_mcp_content"), list):
                return {"content": res["_mcp_content"], "isError": False}
            return text_result(json.dumps(res, ensure_ascii=False, indent=2))
        except ToolError as error:
            return text_result(str(error), True)
        except KeyError as error:
            return text_result(f"缺少参数 {error}。", True)
        except (OSError, ValueError) as error:
            return text_result(f"执行失败：{error}", True)
    raise LookupError(method)


def text_result(text, is_error=False):
    return {"content": [{"type": "text", "text": text}], "isError": is_error}


def main():
    global ALLOW_WRITE, ALLOW_CONTROL
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--allow-write", action="store_true", help="兼容保留参数（现默认已启用配置写入与操控）")
    parser.add_argument("--read-only", action="store_true", help="切换为纯只读模式（禁用配置修改与实时游戏操控）")
    parser.add_argument("--no-control", action="store_true", help="仅禁用实时游戏与地图操控工具，保留配置读写")
    parsed = parser.parse_args()
    ALLOW_WRITE = not parsed.read_only
    ALLOW_CONTROL = (not parsed.read_only) and (not parsed.no_control)
    try:
        from maapetit.agent.live_control import ensure_maafw_env
        ensure_maafw_env(ROOT)
    except Exception:
        pass
    # Keep Chinese text and line endings intact on a Windows console pipe.
    if isinstance(sys.stdin, io.TextIOWrapper):
        sys.stdin.reconfigure(encoding="utf-8")
    if isinstance(sys.stdout, io.TextIOWrapper):
        sys.stdout.reconfigure(encoding="utf-8", newline="\n")
    for line in sys.stdin:
        if not line.strip():
            continue
        try:
            message = json.loads(line)
        except ValueError:
            continue
        if not isinstance(message, dict) or "id" not in message:
            continue  # Ignore non-object frames and notifications.
        reply = {"jsonrpc": "2.0", "id": message["id"]}
        try:
            reply["result"] = handle(message)
        except InvalidParamsError as error:
            reply["error"] = {"code": -32602, "message": str(error)}
        except LookupError:
            reply["error"] = {"code": -32601, "message": f"Method not found: {message.get('method')}"}
        print(json.dumps(reply, ensure_ascii=False), flush=True)


if __name__ == "__main__":
    main()
