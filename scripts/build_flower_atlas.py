"""Build the placement recognizer's offline features from the BWiki flower files."""
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
from urllib.parse import urlencode
from urllib.request import urlopen

import cv2
import numpy as np

ROOT = Path(__file__).resolve().parents[1]
WIKI = "https://wiki.biligame.com/xbgd/api.php"


def wiki_files(names):
    files = {}
    for start in range(0, len(names), 40):
        query = urlencode({
            "action": "query", "format": "json", "prop": "imageinfo", "iiprop": "url",
            "titles": "|".join(f"File:{name}.png" for name in names[start:start+40]),
        })
        with urlopen(f"{WIKI}?{query}", timeout=20) as response:
            pages = json.load(response)["query"]["pages"]
        for page in pages.values():
            files[page["title"].split(":", 1)[1][:-4]] = page["imageinfo"][0]["url"]
    return files


def thumbnail(url):
    cache = ROOT / ".build" / "flower-placement" / url.rsplit("/", 1)[1]
    if not cache.exists():
        with urlopen(url, timeout=20) as response:
            cache.write_bytes(response.read())
    icon = cv2.imdecode(np.frombuffer(cache.read_bytes(), np.uint8), cv2.IMREAD_UNCHANGED)
    if icon is None or icon.shape != (256, 256, 4):
        raise ValueError(url)
    alpha = icon[:, :, 3:] / 255
    tile = icon[:, :, :3] * alpha + np.array([75, 83, 90]) * (1 - alpha)
    return cv2.resize(tile.astype(np.uint8), (32, 32), interpolation=cv2.INTER_AREA)


def build():
    handbook = ROOT / "client/src/data/handbook/flowerDetails.json"
    names = [name.replace("马齿苋", "大花马齿苋") for name in json.loads(handbook.read_text("utf-8"))["variants"]]
    files = [label for name in names for label in
             (name + ("苞" if name.endswith("冰凌花") else "花苞"), name + "株")]
    urls = wiki_files(files)
    (ROOT / ".build" / "flower-placement").mkdir(parents=True, exist_ok=True)
    with ThreadPoolExecutor(max_workers=6) as pool:
        icons = list(pool.map(thumbnail, [urls[name] for name in files]))
    np.savez_compressed(ROOT / "resource/data/flower_inventory.npz", names=names, icons=np.stack(icons))


if __name__ == "__main__":
    build()
