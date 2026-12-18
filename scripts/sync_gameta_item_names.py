"""Sync numeric gameta.gg item ID -> Simplified Chinese name lookup table.

Builds ``client/src/data/gametaItemNames.json`` (embedded by the Rust
``maapetit-aggregator`` crate via ``include_str!``) from gameta.gg's bundled
``data/zh-hans/mcnames.json`` Nuxt chunk.

Chunk hashes change on every gameta deploy; the current chunk path is
discovered dynamically from gameta's entry JS bundles.

Usage: uv run --no-project python scripts/sync_gameta_item_names.py
"""

from __future__ import annotations

import json
import re
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CACHE = ROOT / ".build" / "gameta"
OUTPUT = ROOT / "client" / "src" / "data" / "gametaItemNames.json"
BASE = "https://gameta.gg/petit-planet"


def fetch(path: str, cache_name: str, refresh: bool = False) -> str:
    cached = CACHE / cache_name
    if refresh or not cached.exists():
        cached.parent.mkdir(parents=True, exist_ok=True)
        request = urllib.request.Request(f"{BASE}/{path}", headers={"User-Agent": "Mozilla/5.0"})
        with urllib.request.urlopen(request, timeout=30) as response:
            cached.write_bytes(response.read())
    return cached.read_text(encoding="utf-8", errors="replace")


def discover_mcnames_chunk(refresh: bool = False) -> str:
    """Find the hashed Nuxt JS chunk for ``../data/zh-hans/mcnames.json``."""
    page = fetch("furniture/", "en-furniture.html", refresh=refresh)
    for entry in dict.fromkeys(re.findall(r"/petit-planet/_nuxt/([A-Za-z0-9_.-]+\.js)", page)):
        source = fetch(f"_nuxt/{entry}", f"js/{entry}", refresh=refresh)
        match = re.search(
            r'"\.\./data/zh-hans/mcnames\.json":\(\)=>\w+\(\(\)=>import\(`\./([A-Za-z0-9_.-]+\.js)`',
            source,
        )
        if match:
            return str(match.group(1))
    raise RuntimeError("Could not locate gameta zh-hans/mcnames Nuxt chunk")


def parse_mcnames(source: str) -> dict[str, str]:
    """Parse ``{1101:`手工图桌`, 5e4:`杂草`, ...}`` or quoted entries from the mcnames chunk."""
    pairs: dict[str, str] = {}
    for raw_id, backtick_name, quoted_name in re.findall(
        r"""(?:^|[{,])\s*"?(\d+(?:[eE]\d+)?)"?\s*:\s*(?:`([^`]+)`|"([^"]+)")""",
        source,
    ):
        name = backtick_name or quoted_name
        if name:
            item_id = str(int(float(raw_id)))
            pairs[item_id] = name
    if not pairs:
        raise ValueError("Parsed 0 item entries from gameta mcnames chunk")
    return dict(sorted(pairs.items(), key=lambda kv: int(kv[0])))


def main() -> None:
    chunk = discover_mcnames_chunk()
    source = fetch(f"_nuxt/{chunk}", f"js/{chunk}")
    names = parse_mcnames(source)
    OUTPUT.write_text(
        json.dumps(names, ensure_ascii=False, separators=(",", ":")) + "\n",
        encoding="utf-8",
        newline="\n",
    )
    print(f"Wrote {len(names)} gameta item names to {OUTPUT.relative_to(ROOT)} (chunk: {chunk})")


if __name__ == "__main__":
    main()
