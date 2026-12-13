"""Cooking exploration: recipe vision."""
import cv2
import numpy as np
from .recipe_inventory import SLOT_QUALITY


def _color_mask(image, low, high):
    return cv2.inRange(image, np.asarray(low, dtype=np.uint8), np.asarray(high, dtype=np.uint8))


class IngredientAtlas:
    def __init__(self, path):
        with np.load(path) as data:
            self.names = data["names"].tolist()
            self.templates = []
            for icon in data["icons"]:
                small = cv2.resize(icon, (24, 24), interpolation=cv2.INTER_AREA)
                self.templates.append(small)
        templates = np.asarray(self.templates, dtype=np.float32)[:, 5:19, 2:22]
        alpha = templates[:, :, :, 3:] / 255
        self.backgrounds = {
            color: templates[:, :, :, :3] * alpha + np.asarray(color, np.float32) * (1 - alpha)
            for color in SWATCHES
        }

    def identify(self, frame, center, color):
        x, y = center
        expected = self.backgrounds[tuple(color)]
        scores = np.full(len(expected), np.inf)
        for side in (50, 54, 58, 62, 66):
            crop = frame[y-side//2:y+side//2, x-side//2:x+side//2]
            if crop.shape[:2] != (side, side):
                continue
            actual = cv2.resize(crop, (24, 24), interpolation=cv2.INTER_AREA)[5:19, 2:22]
            scores = np.minimum(scores, np.abs(expected - actual).mean(axis=(1, 2, 3)))
        a, b = np.argsort(scores)[:2]
        if scores[a] < 16 and scores[b] - scores[a] > 3:
            return self.names[a]
        return None


SWATCHES = [(198,203,203), (187,181,132), (165,133,159), (60,166,207)]


def verified_slots(report, ranks, limit):
    return (report.allowed and len(report.slots) == len(ranks)
            and all(0 <= rank <= limit for rank in ranks)
            and sorted(slot.rarity for slot in report.slots) == sorted(SLOT_QUALITY[r] for r in ranks))


def selected_ingredients(frame, atlas, allowed, limit=1):
    """A selected stack has an orange minus badge that breaks its colour contour."""
    mask = _color_mask(frame[136:658, 99:378], (40, 90, 195), (100, 165, 255))
    for contour in cv2.findContours(mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)[0]:
        left, top, w, h = cv2.boundingRect(contour)
        if not (19 <= w <= 25 and 16 <= h <= 22):
            continue
        x, y = left + 99 + w // 2 - 13, top + 136 + h // 2 + 23
        if not (169 <= y <= 625 and 130 <= x <= 345):
            continue
        rim = frame[y, [x-31, x+31]].astype(np.int16)
        if np.max(np.abs(rim - (225, 254, 255))) > 16:
            continue
        for rank, color in enumerate(SWATCHES[:limit+1]):
            sides = frame[y, [x-25, x+25]].astype(np.int16)
            if np.max(np.abs(sides - color)) > 14:
                continue
            name = selected_icon(frame, atlas, (x, y), rank)
            if name in allowed and not any(word in name for word in ("巨型", "巨大", "特大")):
                yield rank, name, (x, y)


def inventory(frame, atlas, allowed, *, limit=1):
    yield from selected_ingredients(frame, atlas, allowed, limit)
    area = frame[136:658, 79:377]
    for rank, color in enumerate(SWATCHES):
        if rank > limit:
            break
        mask = _color_mask(area, tuple(v-14 for v in color), tuple(v+14 for v in color))
        contours, _ = cv2.findContours(mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
        for contour in contours:
            x,y,w,h = cv2.boundingRect(contour)
            if not (51 <= w <= 62 and 51 <= h <= 62):
                continue
            center = (79+x+w//2, 136+y+h//2)
            name = atlas.identify(frame, center, np.array(color, dtype=np.float32))
            if name in allowed and not any(word in name for word in ("巨型","巨大","特大")):
                yield rank, name, center

def selected_icon(frame, atlas, center, rank):
    # The artwork sits slightly lower than the ring. Reject ambiguous matches.
    x, y = center
    names = {atlas.identify(frame, (x + dx, y + dy), SWATCHES[rank])
             for dx, dy in ((0, 0), (0, 2), (1, 3), (2, 3), (0, 4), (-1, 1))}
    names.discard(None)
    return names.pop() if len(names) == 1 else None


def verified_tray(frame, atlas, report, chosen, limit):
    if not verified_slots(report, [rank for rank, _ in chosen], limit):
        return False
    actual = []
    for slot in report.slots:
        rank = SLOT_QUALITY.index(slot.rarity)
        item = selected_icon(frame, atlas, slot.center, rank)
        if not item:
            return False
        actual.append((rank, item))
    return sorted(actual) == sorted(chosen)
