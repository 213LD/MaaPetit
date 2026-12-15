"""MaaPetit MCP server: lets a user's own AI tool help with first-time setup.

Speaks MCP over stdio with the standard library only, so the bundled Python runs it.
Reading is always available. Writing needs --allow-write and the app to be closed,
because the app keeps its config in memory and would overwrite the change on save.
Nothing here starts tasks, controls the game or contacts the network.
"""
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
from uuid import uuid4

from maapetit.agent.runtime_paths import data_directory
from maapetit.paths import app_root

ROOT = app_root()
DATA_DIR = data_directory(ROOT)
CONFIG = DATA_DIR / "config" / "mxu-MaaPetit.json"
BACKUPS = DATA_DIR / "config" / "ai-backups"
MANUAL = ROOT / "docs" / "manual.md"
_DEFAULT_MANUAL = MANUAL
PROTOCOL_VERSION = "2025-06-18"
MAX_BACKUPS = 20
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


def _macos_running():
    """Detect whether the MaaPetit desktop client is running on macOS."""
    try:
        res = subprocess.run(
            ["/bin/ps", "-axo", "comm="],
            capture_output=True, text=True, timeout=5,
        )
    except (OSError, subprocess.SubprocessError):
        return True
    if res.returncode != 0:
        return True
    for line in res.stdout.splitlines():
        name = Path(line.strip()).name.lower()
        if name in LINUX_APP_NAMES:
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
    if sys.platform == "darwin":
        return _macos_running()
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
    """Back up, then replace in one step, so a failure leaves the old file intact."""
    BACKUPS.mkdir(parents=True, exist_ok=True)
    backup = BACKUPS / f"mxu-MaaPetit-{datetime.now():%Y%m%d-%H%M%S}-{uuid4().hex[:6]}.json"
    previous = read_json(CONFIG)
    _remove_legacy_webhooks(previous)
    _prepare_backup(previous)
    backup.write_text(json.dumps(previous, ensure_ascii=False, indent=2), encoding="utf-8")
    for old in sorted(BACKUPS.glob("mxu-MaaPetit-*.json"))[:-MAX_BACKUPS]:
        old.unlink(missing_ok=True)
    handle, temp = tempfile.mkstemp(dir=CONFIG.parent, prefix=".mxu-ai-", suffix=".json")
    try:
        with os.fdopen(handle, "w", encoding="utf-8") as stream:
            _remove_legacy_webhooks(config)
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
    status = {
        "version": interface["version"], "app_running": is_running, "config_exists": config is not None,
        "can_write": ALLOW_WRITE and not is_running and config is not None, "write_enabled": ALLOW_WRITE,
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
    if not ALLOW_WRITE:
        raise ToolError("当前是只读模式。请让用户在「设置 → AI 助手」开启写入，并用新命令重新添加 MCP。")
    if running():
        raise ToolError("MaaPetit 正在运行，它保存时会覆盖修改。请让用户先关闭软件，然后重试。")
    config = load_config()
    if config is None:
        raise ToolError("还没有配置文件。请先打开一次 MaaPetit，完成首次设置后关闭，再继续。")
    return config


def set_task_enabled(args):
    config = writable_config()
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


def add_task(args):
    config = writable_config()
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


def set_task_option(args):
    config = writable_config()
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


def set_game_keys(args):
    config = writable_config()
    interface = load_interface()
    allowed_keys = [key for key in interface["global_options"] if key.startswith("GameKey")]
    if args["option"] not in allowed_keys:
        raise ToolError(f"按键选项只能是 {allowed_keys}。")
    raw_value = args["value"] if "value" in args else args["values"]
    value = checked_value(args["option"], interface["options"][args["option"]], raw_value)
    config.setdefault("globalOptionValues", {})[args["option"]] = value
    return {"option": args["option"], "stored": value, "backup": save_config(config)}


PAGE = {"type": "string", "description": "配置页名称，来自 get_setup_status"}
TASK = {"type": "string", "description": "任务名，来自 list_tasks"}
READ_TOOLS = {
    "get_setup_status": (get_setup_status, "首先调用。返回版本、软件是否运行、能否写入、现有配置页和任务，以及开始前要向用户确认的事项。", {}, []),
    "list_tasks": (list_tasks, "列出面向用户的全部任务及其说明和选项。", {}, []),
    "get_task_options": (get_task_options, "返回任务的选项、可选值和默认值；提供 page 时同时返回当前值。", {"task": TASK, "page": PAGE}, ["task"]),
    "read_manual": (
        read_manual,
        "读取中文用户手册（优先读取 docs/zh-cn/manual/ 分页目录，不存在时回退 docs/manual.md）。不带 section 时返回章节列表与页面索引；带 section 时依次按页面 slug/文件名、页面标题或二级标题（精确或前缀）返回正文。",
        {"section": {"type": "string", "description": "可选。页面 slug（如 manual/features/fishing 或 fishing）、页面标题（如 自动钓鱼）或二级标题。"}},
        [],
    ),
}
WRITE_TOOLS = {
    "set_task_enabled": (set_task_enabled, "勾选或取消勾选任务。需要先取得用户同意。", {"page": PAGE, "task": TASK, "enabled": {"type": "boolean"}}, ["page", "task", "enabled"]),
    "add_task": (add_task, "把任务添加到配置页末尾。需要先取得用户同意。", {"page": PAGE, "task": TASK}, ["page", "task"]),
    "set_task_option": (set_task_option, "修改任务选项。switch 传布尔值，select 传 case 名，checkbox 传 case 名数组，input 传字段对象。需要先取得用户同意。",
                        {"page": PAGE, "task": TASK, "option": {"type": "string"}, "value": {}}, ["page", "task", "option", "value"]),
    "set_game_keys": (set_game_keys, "修改全局游戏键位选项（如 GameKey_Skip）。select 传 case 名到 value，input/hotkey 传字段对象到 value 或 values。需要先取得用户同意。",
                      {"option": {"type": "string"}, "value": {}, "values": {"type": "object"}}, ["option"]),
}
ALLOW_WRITE = False


def tools():
    return {**READ_TOOLS, **(WRITE_TOOLS if ALLOW_WRITE else {})}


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
                "instructions": "帮助用户完成 MaaPetit 的首次配置。先调用 get_setup_status。修改配置前先说明要改什么并取得同意。这里不能启动任务或操作游戏。"}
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
            return text_result(json.dumps(handler(arguments), ensure_ascii=False, indent=2))
        except ToolError as error:
            return text_result(str(error), True)
        except KeyError as error:
            return text_result(f"缺少参数 {error}。", True)
        except (OSError, ValueError) as error:
            return text_result(f"读取或写入失败：{error}", True)
    raise LookupError(method)


def text_result(text, is_error=False):
    return {"content": [{"type": "text", "text": text}], "isError": is_error}


def main():
    global ALLOW_WRITE
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--allow-write", action="store_true", help="允许修改配置；默认只读")
    ALLOW_WRITE = parser.parse_args().allow_write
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
