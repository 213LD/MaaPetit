"""Validate and assemble conflict-free per-PR changelog fragments under changelog.d/."""
from __future__ import annotations

from pathlib import Path
import re

ROOT = Path(__file__).resolve().parents[1]
FRAGMENTS_DIR = "changelog.d"
CATEGORY_HEADINGS = (
    ("feat", "### ✨ 新功能"),
    ("opt", "### 🚀 优化"),
    ("fix", "### 🐛 Bug 修复"),
    ("refactor", "### ♻️ 重构"),
    ("docs", "### 📚 文档"),
)
CATEGORY_MAP = dict(CATEGORY_HEADINGS)
CANONICAL_HEADINGS = tuple(heading for _, heading in CATEGORY_HEADINGS)
FRAGMENT_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*\.(feat|opt|fix|refactor|docs)\.md$")
README_NAMES = {"readme.md"}


def parse_fragment(path: Path) -> tuple[str, list[str]]:
    match = FRAGMENT_NAME_RE.fullmatch(path.name)
    if match is None:
        raise ValueError(
            f"Invalid changelog fragment filename '{path.name}': "
            "expected '<short-name>.<feat|opt|fix|refactor|docs>.md'"
        )
    heading = CATEGORY_MAP[match.group(1)]
    try:
        text = path.read_text(encoding="utf-8-sig")
    except UnicodeDecodeError as error:
        raise ValueError(f"{path.name}: changelog fragment must be valid UTF-8") from error

    bullets: list[str] = []
    for line_no, raw_line in enumerate(text.splitlines(), start=1):
        stripped = raw_line.strip()
        if not stripped:
            continue
        if stripped.startswith("#"):
            raise ValueError(
                f"{path.name}:{line_no}: do not include markdown headings inside changelog.d fragments; "
                "the category comes from the filename suffix (.feat.md / .opt.md / .fix.md / .refactor.md / .docs.md)"
            )
        if raw_line != raw_line.lstrip() and stripped.startswith(("-", "*", "+")):
            raise ValueError(
                f"{path.name}:{line_no}: use single-level bullets starting with '- ' (nested lists are not allowed)"
            )
        if not raw_line.startswith("- ") or not raw_line[2:].strip():
            raise ValueError(
                f"{path.name}:{line_no}: each non-empty line must be a single-level bullet starting with '- '"
            )
        bullets.append(raw_line.rstrip())

    if not bullets:
        raise ValueError(f"{path.name}: changelog fragment must contain at least one '- ...' bullet")
    return heading, bullets


def list_fragment_paths(root: Path = ROOT) -> list[Path]:
    directory = root / FRAGMENTS_DIR
    if not directory.exists():
        return []
    if not directory.is_dir():
        raise ValueError(f"{FRAGMENTS_DIR} must be a directory")

    fragments: list[Path] = []
    for entry in sorted(directory.iterdir(), key=lambda path: path.name.lower()):
        if entry.is_dir():
            raise ValueError(f"Unexpected subdirectory inside {FRAGMENTS_DIR}: {entry.name}")
        if entry.name.lower() in README_NAMES:
            continue
        if FRAGMENT_NAME_RE.fullmatch(entry.name) is None:
            raise ValueError(
                f"Invalid file in {FRAGMENTS_DIR}/: '{entry.name}'. "
                "Use '<short-name>.<feat|opt|fix|refactor|docs>.md' (e.g. 'fix-fishing-rod.fix.md')"
            )
        fragments.append(entry)
    return fragments


def validate_fragments(root: Path = ROOT) -> list[Path]:
    paths = list_fragment_paths(root)
    for path in paths:
        parse_fragment(path)
    return paths


def collect_fragments(root: Path = ROOT) -> tuple[list[Path], str]:
    paths = list_fragment_paths(root)
    if not paths:
        return [], ""

    grouped: dict[str, list[str]] = {heading: [] for heading in CANONICAL_HEADINGS}
    for path in paths:
        heading, bullets = parse_fragment(path)
        grouped[heading].extend(bullets)

    blocks = [
        f"{heading}\n\n" + "\n".join(bullets)
        for heading in CANONICAL_HEADINGS
        if (bullets := grouped[heading])
    ]
    return paths, "\n\n".join(blocks) + "\n\n"
