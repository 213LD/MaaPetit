"""Build the local cooking ingredient recognition atlas from the handbook icon index."""
import concurrent.futures
import json
from pathlib import Path
import tempfile
from urllib.request import urlopen

import cv2
import numpy as np

ROOT = Path(__file__).resolve().parents[1]
DATA = ROOT / "resource/data"


def report_missing(slots, names):
    required = {item for groups in slots.values() for group in groups for item in group}
    missing = sorted(required.difference(names))
    print(f"Missing ingredient templates: {len(missing)}/{len(required)}")
    for item in missing:
        print(f"  - {item}")
    return missing


def build():
    def load(name):
        return json.loads((ROOT / "client/src/data" / name).read_text(encoding="utf-8"))

    handbook = load("handbook/cookingDetails.json")
    paths = load("aggregatorWikiIcons.json")
    names = sorted({item["name"] for item in handbook["items"].values()})
    cache = Path(tempfile.gettempdir()) / "maapetit-ingredient-icons"
    cache.mkdir(exist_ok=True)

    def thumbnail(name):
        path = paths.get(name)
        if not path:
            return None
        dest = cache / path.split("/")[-1]
        for attempt in range(3):
            try:
                if not dest.exists():
                    with urlopen("https://patchwiki.biligame.com/images/xbgd/" + path, timeout=15) as response:
                        dest.write_bytes(response.read())
                icon = cv2.imdecode(np.frombuffer(dest.read_bytes(), np.uint8), cv2.IMREAD_UNCHANGED)
                if icon is None or icon.ndim != 3 or icon.shape[2] != 4:
                    raise ValueError(name)
                return cv2.resize(icon, (64, 64), interpolation=cv2.INTER_AREA)
            except (OSError, ValueError):
                dest.unlink(missing_ok=True)
                if attempt == 2:
                    return None

    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
        icons = list(pool.map(thumbnail, names))
    available = [(name, icon) for name, icon in zip(names, icons) if icon is not None]
    if not available:
        raise RuntimeError("No ingredient templates available")
    print(f"Available ingredient templates: {len(available)}/{len(names)}")
    names, icons = zip(*available)
    slots = {name: [[handbook["items"][i]["name"] for i in group] for group in recipe["slotItems"]]
             for name, recipe in handbook["recipes"].items()}
    if report_missing(slots, names):
        raise RuntimeError("Incomplete ingredient atlas. Existing files were not replaced.")
    np.savez_compressed(DATA / "cuisine_ingredient_icons.npz", names=names, icons=np.stack(icons))
    (DATA / "cuisine_slot_items.json").write_text(json.dumps(slots, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")


if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check-missing", action="store_true", help="List missing templates without rebuilding")
    if parser.parse_args().check_missing:
        slots = json.loads((DATA / "cuisine_slot_items.json").read_text(encoding="utf8"))
        with np.load(DATA / "cuisine_ingredient_icons.npz") as atlas:
            report_missing(slots, atlas["names"].tolist())
    else:
        build()
