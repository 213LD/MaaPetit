"""Local 06:00-game-day fishing statistics ledger for 《星布谷地》(Petit Planet).

Registration-free module safe to import from all fishing actions (`coastal_fishing.py`,
`inland_lake_fishing.py`, `bazaar_bridge_fishing.py`) and resident assist
(`daily/exploration.py`).

Design highlights (aligned with MaaNikki's adventure report architecture):
- Game-day partitioned at 06:00 local server time (`daily.clock.server_day_key`).
- Cross-process OS file locking (`msvcrt.locking` on Windows / `fcntl.flock` on POSIX)
  plus atomic JSON writes (`file_io.write_json`) so the Tauri desktop backend can
  safely read live progress while fishing is running.
- Session-scoped incremental upsert (`session_id`): long coastal/bazaar sessions
  flush progress as fish are caught, so live UI updates immediately and crashes or
  manual stops never lose catches.
"""
from __future__ import annotations

from maapetit.agent.runtime_paths import data_directory

from collections import Counter
from collections.abc import Callable, Iterable, Mapping, Sequence
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import re
import tempfile
import time
from typing import TYPE_CHECKING, Any, Protocol
from uuid import uuid4

from maapetit.agent.daily.clock import next_daily_reset, server_day_key, server_day_start, server_now
from maapetit.agent.daily_quota import current_app_version
from maapetit.agent.file_io import read_json, write_json
from maapetit.agent.fish_rarity import RARE_TIERS, resolve_fish_rarity
from maapetit.agent.img_types import Frame
from maapetit.paths import app_root

if TYPE_CHECKING:
    from maapetit.agent.daily.runtime import OCRHit


class _UidOcrRuntime(Protocol):
    def ocr(
        self,
        *,
        roi: Sequence[int],
        frame: Frame | None = None,
    ) -> Sequence[OCRHit]: ...
    def capture(self) -> Frame: ...

ROOT = app_root()
SCHEMA_VERSION = 1
MAX_DAYS = 400
MAX_SESSIONS_PER_DAY = 200
VALID_MODES = ("spot", "coastal", "bazaar_bridge", "inland_lake", "assist")
# One-time cleanup for v0.2.6-beta.1 issue #268 (`FishingSessionTracker.sync()`
# shadowing `new_catches` with total `catches`).
POLLUTED_NEW_CATCHES_MIGRATION_ID = "cleanup_v026_beta1_new_catches"
# v0.2.6-beta.1 was tagged at 2026-12-10T15:46:00Z and fixed in v0.2.6-beta.2 at
# 2026-12-11T15:35:50Z (commit 58e7745). Keep a ~24h buffer after beta.2 for
# delayed upgraders while bounding rule 2 so post-window sessions are never hit.
POLLUTED_NEW_CATCHES_WINDOW_START_EPOCH = datetime(2026, 12, 10, 15, 0, 0, tzinfo=timezone.utc).timestamp()
POLLUTED_NEW_CATCHES_WINDOW_END_EPOCH = datetime(2026, 12, 12, 16, 0, 0, tzinfo=timezone.utc).timestamp()
POLLUTED_NEW_CATCHES_HIGH_COUNT_THRESHOLD = 10
# Bottom-right HUD UID strip (verified on 16:9 / 16:10 / ultrawide captures: "UID: 123456789").
UID_EXACT_LENGTH = 9
UID_PREFIX_MIN_DIGITS = 6
UID_OCR_REF_SIZE = (1280, 720)
UID_OCR_REF_BOX = (240, 40)
UID_OCR_MIN_SCORE = 0.65
_UID_LABEL_RE = re.compile(r"(?<![A-Za-z])(?:[UuJjVv]?[IiLl1][Dd])\s*[:：;.\-]?\s*(\d+)")
_UID_BARE_9_RE = re.compile(r"(?<!\d)(\d{9})(?!\d)")


def is_valid_game_uid(uid: object) -> bool:
    """Return True iff `uid` is an exact 9-digit ASCII game UID."""
    return isinstance(uid, str) and len(uid) == UID_EXACT_LENGTH and uid.isascii() and uid.isdigit()


def is_multi_account_stats_enabled(root: Path | None = None) -> bool:
    """Return True unless `settings.multiAccountStats` is explicitly `False` in `mxu-MaaPetit.json`."""
    try:
        base = Path(root) if root is not None else data_directory(ROOT)
        cfg_path = base / "config" / "mxu-MaaPetit.json"
        if not cfg_path.is_file():
            return True
        cfg = read_json(cfg_path, default=None)
        if isinstance(cfg, dict):
            settings: object = cfg.get("settings")
            if isinstance(settings, dict) and settings.get("multiAccountStats") is False:
                return False
    except Exception:
        return True
    return True


def _repair_uid_prefix_to_known(digits: str, known_uids: Iterable[str]) -> str | None:
    """Validate an exact 9-digit UID or uniquely repair a 6-8 digit truncated prefix to a known 9-digit UID."""
    if is_valid_game_uid(digits):
        return digits
    if not (UID_PREFIX_MIN_DIGITS <= len(digits) < UID_EXACT_LENGTH and digits.isascii() and digits.isdigit()):
        return None
    matches = [k for k in known_uids if is_valid_game_uid(k) and k.startswith(digits)]
    if len(matches) == 1:
        return matches[0]
    return None


def normalize_account_key(account_key: str | None) -> str:
    """Normalize a fishing-stats account key (`CN:<digits>` or `default`)."""
    raw = str(account_key or "").strip()
    if not raw or raw == "default":
        return "default"
    if raw.startswith("CN:"):
        uid = raw[3:].strip()
        if uid and len(uid) <= 32 and uid.isascii() and uid.isdigit():
            return f"CN:{uid}"
        return "default"
    if 6 <= len(raw) <= 32 and raw.isascii() and raw.isdigit():
        return f"CN:{raw}"
    return "default"


def compute_uid_ocr_roi(frame_shape: tuple[int, ...]) -> tuple[int, int, int, int]:
    """Anchor the bottom-right UID OCR crop using the same aspect-preserving scale as diagnostics."""
    height, width = int(frame_shape[0]), int(frame_shape[1])
    rw, rh = UID_OCR_REF_SIZE
    bw, bh = UID_OCR_REF_BOX
    num, den = (width, rw) if width * rh <= height * rw else (height, rh)
    sw = min(width, max(1, (bw * num + den // 2) // den))
    sh = min(height, max(1, (bh * num + den // 2) // den))
    return (max(0, width - sw), max(0, height - sh), sw, sh)


def extract_uid_from_texts(
    texts: Iterable[str],
    *,
    known_uids: Iterable[str] = (),
    require_full_label: bool = False,
) -> str | None:
    """Extract a validated player UID from bottom-right HUD OCR texts.

    Accepts both `UID:` and `ID:` (when the leading `U` is clipped by the
    bottom-right HUD icon).
    - When `require_full_label=False` (default, stats/account detection): enforces
      exact 9-digit UID length (`UID_EXACT_LENGTH = 9`), rejects 10+ digit trailing
      OCR noise, repairs 6-8 digit truncated prefixes only when uniquely matching a
      known local 9-digit UID, and falls back to a standalone 9-digit match only
      against `known_uids`.
    - When `require_full_label=True` (strict full-strip authorization such as
      orchard ownership checks): requires the entire ordered strip to be one
      labelled 6-15 digit UID.
    """
    lines = [t.strip() for t in texts if t.strip()]
    if not lines:
        return None
    if require_full_label:
        match = _UID_LABEL_RE.fullmatch("".join("".join(lines).split()))
        digits = str(match[1]) if match else ""
        return (
            digits
            if UID_PREFIX_MIN_DIGITS <= len(digits) <= 15 and digits.isascii() and digits.isdigit()
            else None
        )
    known_set = {
        cleaned
        for raw in known_uids
        if is_valid_game_uid(cleaned := str(raw).strip())
    }
    joined = "".join("".join(lines).split())
    candidates = (*lines, joined)
    # Pass 1: prefer an exact labelled 9-digit UID before attempting prefix repair.
    for candidate in candidates:
        match = _UID_LABEL_RE.search(candidate)
        if not match:
            continue
        start, end = match.span(1)
        digits = candidate[start:end]
        if is_valid_game_uid(digits):
            return digits
    # Pass 2: uniquely repair a labelled 6-8 digit truncated prefix against known 9-digit UIDs.
    if known_set:
        for candidate in candidates:
            match = _UID_LABEL_RE.search(candidate)
            if not match:
                continue
            start, end = match.span(1)
            digits = candidate[start:end]
            repaired = _repair_uid_prefix_to_known(digits, known_set)
            if repaired is not None:
                return repaired
        # Pass 3: when the label prefix itself is clipped away, allow exact 9-digit match against known UIDs.
        for candidate_text in candidates:
            for digit_match in _UID_BARE_9_RE.finditer(candidate_text):
                start, end = digit_match.span(1)
                digits = candidate_text[start:end]
                if digits in known_set:
                    return digits
    return None


def detect_account_key(
    runtime: _UidOcrRuntime,
    frame: Frame | None = None,
    *,
    min_score: float = UID_OCR_MIN_SCORE,
    root: Path | None = None,
) -> str | None:
    """Best-effort bottom-right HUD UID detection returning `CN:<uid>`, or `None` if unavailable.

    Never raises and never logs the raw UID to preserve telemetry/diagnostic privacy boundaries.
    """
    try:
        img = runtime.capture() if frame is None else frame
        if img.ndim != 3:
            return None
        h, w = img.shape[:2]
        if h < 40 or w < 120:
            return None
        roi = compute_uid_ocr_roi((h, w))
        hits = runtime.ocr(roi=roi, frame=img)
        ordered: list[tuple[int, str]] = []
        for hit in hits:
            text = hit.text.strip()
            if not text or float(hit.score) < min_score:
                continue
            ordered.append((int(hit.box[0]), text))
        if not ordered:
            return None
        ordered.sort(key=lambda item: item[0])
        uid = extract_uid_from_texts(
            (text for _, text in ordered),
            known_uids=list_known_account_uids(root),
        )
        if uid:
            return normalize_account_key(f"CN:{uid}")
    except Exception:
        return None
    return None


def stats_dir(root: Path | None = None) -> Path:
    base = Path(root) if root is not None else data_directory(ROOT)
    return base / "config" / "fishing_stats"


def stats_path(root: Path | None = None, account_key: str = "default") -> Path:
    base = stats_dir(root)
    normalized = normalize_account_key(account_key)
    if normalized.startswith("CN:"):
        return base / "CN" / f"{normalized[3:]}.json"
    return base / "default.json"


def list_known_account_uids(root: Path | None = None) -> tuple[str, ...]:
    """Return known valid 9-digit UIDs discovered across local fishing and harvest stats ledgers.

    Strictly ignores non-9-digit files (e.g. historical OCR-truncated or trailing-noise
    ledgers) so they can never poison prefix repair or bare-digit fallback.
    """
    fishing_dir = stats_dir(root)
    raw_uids: set[str] = set()
    for folder in (
        fishing_dir / "CN",
        fishing_dir.parent / "harvest_stats" / "CN",
    ):
        if not folder.is_dir():
            continue
        try:
            for item in folder.glob("*.json"):
                uid = item.stem.strip()
                if is_valid_game_uid(uid):
                    raw_uids.add(uid)
        except OSError:
            continue
    return tuple(sorted(raw_uids))


class ResidentAccountResolver:
    """Stabilize bottom-right HUD UID OCR with strict 9-digit validation and anti-glitch confirmation.

    In 16:10 or bright terrain scenes, PaddleOCR can clip trailing digits (`102337275` -> `102337`),
    append trailing noise (`1023372750`), or misread a single digit (`102837275`). This resolver:
    1. Strictly accepts only exact 9-digit game UIDs; >9-digit noise and unrepaired <9-digit
       truncations are never bound or written as new accounts.
    2. Repairs a 6-8 digit truncated prefix when it uniquely matches a known local 9-digit UID,
       or treats it as a heartbeat for the already-confirmed 9-digit UID.
    3. Requires consecutive confirmation (`SWITCH_CONFIRM_COUNT = 2`) before switching away from
       a confirmed UID or binding an unseen 9-digit UID when local known UID(s) already exist.
    """

    MIN_DIRECT_BIND_DIGITS = UID_EXACT_LENGTH
    SWITCH_CONFIRM_COUNT = 2

    def __init__(self, *, root: Path | None = None) -> None:
        self.root = root
        self.confirmed_key: str | None = None
        self._pending_key: str | None = None
        self._pending_hits: int = 0

    def reset(self) -> None:
        """Clear confirmed and pending UID state (e.g. when multi-account stats is disabled)."""
        self.confirmed_key = None
        self._pending_key = None
        self._pending_hits = 0

    @staticmethod
    def _uid_digits(account_key: str | None) -> str | None:
        norm = normalize_account_key(account_key)
        if norm.startswith("CN:"):
            return norm[3:]
        return None

    @staticmethod
    def _repair_with_known_uids(digits: str, known: tuple[str, ...]) -> str | None:
        return _repair_uid_prefix_to_known(digits, known)

    def resolve(self, raw_detected_key: str | None) -> str | None:
        raw_digits = self._uid_digits(raw_detected_key)
        if raw_digits is None:
            return self.confirmed_key

        cur_digits = self._uid_digits(self.confirmed_key)
        if (
            cur_digits is not None
            and is_valid_game_uid(cur_digits)
            and (
                (
                    UID_PREFIX_MIN_DIGITS <= len(raw_digits) < UID_EXACT_LENGTH
                    and cur_digits.startswith(raw_digits)
                )
                or (
                    len(raw_digits) > UID_EXACT_LENGTH
                    and raw_digits.startswith(cur_digits)
                )
            )
        ):
            self._pending_key = None
            self._pending_hits = 0
            return self.confirmed_key

        known = list_known_account_uids(self.root)
        repaired = self._repair_with_known_uids(raw_digits, known)
        if repaired is None or not is_valid_game_uid(repaired):
            return self.confirmed_key
        digits = repaired
        candidate_key = f"CN:{digits}"

        if cur_digits is not None:
            if digits == cur_digits:
                self._pending_key = None
                self._pending_hits = 0
                return self.confirmed_key
            if self._pending_key == candidate_key:
                self._pending_hits += 1
            else:
                self._pending_key = candidate_key
                self._pending_hits = 1
            if self._pending_hits >= self.SWITCH_CONFIRM_COUNT:
                self.confirmed_key = candidate_key
                self._pending_key = None
                self._pending_hits = 0
            return self.confirmed_key

        if digits in known or not known:
            self.confirmed_key = candidate_key
            self._pending_key = None
            self._pending_hits = 0
            return self.confirmed_key

        # Known local 9-digit account(s) already exist: require consecutive identical hits
        # before binding an unseen 9-digit UID so a single-frame digit misread cannot create a ghost file.
        if self._pending_key == candidate_key:
            self._pending_hits += 1
        else:
            self._pending_key = candidate_key
            self._pending_hits = 1
        if self._pending_hits >= self.SWITCH_CONFIRM_COUNT:
            self.confirmed_key = candidate_key
            self._pending_key = None
            self._pending_hits = 0
            return self.confirmed_key
        return None


@contextmanager
def _stats_lock(root: Path | None = None):
    lock_path = stats_dir(root) / "store.lock"
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    with lock_path.open("a+b") as handle:
        handle.seek(0, 2)
        if handle.tell() == 0:
            handle.write(b"0")
            handle.flush()
        handle.seek(0)
        if os.name == "nt":
            import msvcrt

            msvcrt.locking(handle.fileno(), msvcrt.LK_LOCK, 1)
        else:
            import fcntl

            fcntl.flock(handle.fileno(), fcntl.LOCK_EX)
        try:
            yield
        finally:
            handle.seek(0)
            if os.name == "nt":
                msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                fcntl.flock(handle.fileno(), fcntl.LOCK_UN)


def _blank_ledger(account_key: str = "default") -> dict[str, Any]:
    return {
        "schema_version": SCHEMA_VERSION,
        "scope": "fishing_stats",
        "account_key": account_key,
        "updated_at": None,
        "migrations": [POLLUTED_NEW_CATCHES_MIGRATION_ID],
        "totals": _empty_totals(),
        "days": {},
    }


def _empty_mode_bucket() -> dict[str, Any]:
    return {
        "sessions": 0,
        "completed": 0,
        "casts": 0,
        "catches": 0,
        "gold_catches": 0,
        "purple_catches": 0,
        "gold_rarity_catches": 0,
        "radiant_catches": 0,
        "new_catches": 0,
        "unidentified_catches": 0,
        "eats": 0,
        "escaped": 0,
        "timeouts": 0,
        "duration_secs": 0,
        "last_run_at": None,
    }


def _empty_totals() -> dict[str, Any]:
    return {
        "first_recorded_at": None,
        "active_days": 0,
        "total_sessions": 0,
        "completed_sessions": 0,
        "total_casts": 0,
        "total_catches": 0,
        "total_gold_catches": 0,
        "total_purple_catches": 0,
        "total_gold_rarity_catches": 0,
        "total_radiant_catches": 0,
        "total_new_catches": 0,
        "total_unidentified_catches": 0,
        "total_eats": 0,
        "total_escaped": 0,
        "total_timeouts": 0,
        "total_duration_secs": 0,
        "best_catches_per_hour": 0.0,
        "fish": {},
        "by_mode": {},
    }


def _sanitize_fish_map(fish: dict[str, int] | Counter[str] | None) -> dict[str, int]:
    cleaned: dict[str, int] = {}
    if not isinstance(fish, dict):
        return cleaned
    for raw_name, raw_qty in fish.items():
        name = str(raw_name or "").strip()
        if not name or len(name) > 24:
            continue
        try:
            qty = int(raw_qty)
        except (TypeError, ValueError):
            continue
        if qty > 0:
            cleaned[name] = cleaned.get(name, 0) + qty
    return cleaned


def _sanitize_fish_rarity(fish_rarity: dict[str, str] | None) -> dict[str, str]:
    cleaned: dict[str, str] = {}
    if not isinstance(fish_rarity, dict):
        return cleaned
    for raw_name, raw_rarity in fish_rarity.items():
        name = str(raw_name or "").strip()
        if not name or len(name) > 24:
            continue
        resolved = resolve_fish_rarity(name, str(raw_rarity or ""))
        if resolved in RARE_TIERS:
            cleaned[name] = resolved
    return cleaned


def _merge_rare_fish_map(
    fish_map: dict[str, int],
    recorded_rarity: dict[str, str] | None = None,
) -> tuple[dict[str, str], int, int]:
    """Build per-species rare map and `(purple_count, gold_count)` from `fish_map` + runtime hints."""
    rarity_map = _sanitize_fish_rarity(recorded_rarity)
    purple_named = 0
    gold_named = 0
    for fname, qty in fish_map.items():
        resolved = resolve_fish_rarity(fname, rarity_map.get(fname))
        if resolved == "gold":
            rarity_map[fname] = "gold"
            gold_named += qty
        elif resolved == "purple":
            rarity_map[fname] = "purple"
            purple_named += qty
        else:
            rarity_map.pop(fname, None)
    return rarity_map, purple_named, gold_named


_APP_VERSION_MAX_LEN = 32
_INTERFACE_VERSION_CACHE: dict[Path, str] = {}


def _sanitize_app_version(raw: object) -> str | None:
    if not isinstance(raw, str):
        return None
    cleaned = raw.strip()
    if len(cleaned) >= 2 and cleaned[0] in ("v", "V") and cleaned[1].isdigit():
        cleaned = cleaned[1:]
    cleaned = cleaned[:_APP_VERSION_MAX_LEN].strip()
    return cleaned or None


def _interface_json_version() -> str | None:
    root = ROOT
    cached = _INTERFACE_VERSION_CACHE.get(root)
    if cached is not None:
        return cached
    doc = read_json(root / "interface.json", default=None)
    if not isinstance(doc, dict):
        return None
    cleaned = _sanitize_app_version(doc.get("version"))
    if cleaned is not None:
        _INTERFACE_VERSION_CACHE[root] = cleaned
    return cleaned


def resolve_session_app_version(explicit: str | None = None) -> str | None:
    """Resolve the normalized app version attached to a fishing session."""
    for candidate in (explicit, current_app_version(max_len=_APP_VERSION_MAX_LEN), _interface_json_version()):
        cleaned = _sanitize_app_version(candidate)
        if cleaned is not None:
            return cleaned
    return None


def _sanitize_meta(meta: Mapping[str, Any] | None) -> dict[str, Any]:
    if not isinstance(meta, Mapping):
        return {}
    cleaned: dict[str, Any] = {}
    for k, v in list(meta.items())[:24]:
        ks = str(k or "").strip()[:40]
        if not ks or v is None:
            continue
        if isinstance(v, (bool, int, float, str)):
            cleaned[ks] = v
    return cleaned


def _sanitize_hourly(hourly: Mapping[str, Any] | None) -> dict[str, dict[str, int]]:
    cleaned: dict[str, dict[str, int]] = {}
    if not isinstance(hourly, Mapping):
        return cleaned
    for raw_hour, raw_bucket in hourly.items():
        if not isinstance(raw_bucket, dict):
            continue
        try:
            hour_num = int(str(raw_hour).strip())
        except (TypeError, ValueError):
            continue
        if not (0 <= hour_num <= 23):
            continue
        try:
            catches = max(0, int(raw_bucket.get("catches") or 0))
        except (TypeError, ValueError):
            catches = 0
        try:
            active_secs = max(0, int(round(float(raw_bucket.get("active_secs") or 0))))
        except (TypeError, ValueError):
            active_secs = 0
        if catches <= 0 and active_secs <= 0:
            continue
        key = f"{hour_num:02d}"
        prev = cleaned.get(key)
        if prev is None:
            cleaned[key] = {"catches": catches, "active_secs": active_secs}
        else:
            prev["catches"] += catches
            prev["active_secs"] += active_secs
    return cleaned


def _sanitize_last_catch(last_catch: Mapping[str, Any] | None) -> dict[str, Any] | None:
    if not isinstance(last_catch, Mapping):
        return None
    caught_at = str(last_catch.get("time") or "").strip()[:40]
    if not caught_at:
        return None
    name = str(last_catch.get("name") or "").strip()[:24]
    raw_rarity = str(last_catch.get("rarity") or "").strip().lower()
    resolved = resolve_fish_rarity(name or None, raw_rarity or None) or "normal"
    if resolved not in ("gold", "purple", "normal"):
        resolved = "normal"
    try:
        cast_no = max(0, int(last_catch.get("cast_no") or 0))
    except (TypeError, ValueError):
        cast_no = 0
    return {
        "time": caught_at,
        "name": name,
        "rarity": resolved,
        "radiant": bool(last_catch.get("radiant")),
        "cast_no": cast_no,
    }


def _recompute_day(day_doc: dict[str, Any]) -> dict[str, Any]:
    sessions = day_doc.get("sessions")
    if not isinstance(sessions, list):
        sessions = []
    if len(sessions) > MAX_SESSIONS_PER_DAY:
        sessions = sessions[-MAX_SESSIONS_PER_DAY:]

    merged_fish: dict[str, int] = {}
    merged_fish_rarity: dict[str, str] = {}
    merged_radiant_fish: dict[str, int] = {}
    merged_hourly: dict[str, dict[str, int]] = {}
    latest_catch: dict[str, Any] | None = None
    by_mode: dict[str, dict[str, Any]] = {}
    total_casts = 0
    total_catches = 0
    total_gold = 0
    total_purple = 0
    total_gold_rarity = 0
    total_radiant = 0
    total_new = 0
    total_unid = 0
    total_eats = 0
    total_escaped = 0
    total_timeouts = 0
    total_duration = 0
    completed_sessions = 0

    for entry in sessions:
        if not isinstance(entry, dict):
            continue
        mode = str(entry.get("mode") or "spot")
        casts = max(0, int(entry.get("casts") or 0))
        catches = max(0, int(entry.get("catches") or 0))
        gold = max(0, int(entry.get("gold_catches") or 0))
        new_c = max(0, int(entry.get("new_catches") or 0))
        eats = max(0, int(entry.get("eats") or 0))
        escaped = max(0, int(entry.get("escaped") or 0))
        timeouts = max(0, int(entry.get("timeouts") or 0))
        duration = max(0, int(entry.get("duration_secs") or 0))
        status = str(entry.get("status") or "completed")

        fish_map = _sanitize_fish_map(entry.get("fish"))
        radiant_fish_map = _sanitize_fish_map(entry.get("radiant_fish"))
        fish_rarity, named_purple, named_gold_rarity = _merge_rare_fish_map(
            fish_map,
            entry.get("fish_rarity"),
        )
        purple = max(named_purple, max(0, int(entry.get("purple_catches") or 0)))
        gold_rarity = max(named_gold_rarity, max(0, int(entry.get("gold_rarity_catches") or 0)))
        radiant = max(sum(radiant_fish_map.values()), max(0, int(entry.get("radiant_catches") or 0)))
        named_total = sum(fish_map.values())
        unid = max(0, catches - named_total)
        entry["fish"] = fish_map
        entry["purple_catches"] = purple
        entry["gold_rarity_catches"] = gold_rarity
        entry["radiant_catches"] = radiant
        if radiant_fish_map:
            entry["radiant_fish"] = radiant_fish_map
        else:
            entry.pop("radiant_fish", None)
        if fish_rarity:
            entry["fish_rarity"] = fish_rarity
        else:
            entry.pop("fish_rarity", None)
        entry["unidentified_catches"] = unid

        entry_hourly = _sanitize_hourly(entry.get("hourly"))
        if entry_hourly:
            entry["hourly"] = entry_hourly
            for hkey, hbucket in entry_hourly.items():
                dst = merged_hourly.setdefault(hkey, {"catches": 0, "active_secs": 0})
                dst["catches"] += hbucket["catches"]
                dst["active_secs"] += hbucket["active_secs"]
        else:
            entry.pop("hourly", None)

        entry_last_catch = _sanitize_last_catch(entry.get("last_catch"))
        if entry_last_catch is not None:
            entry["last_catch"] = entry_last_catch
            if latest_catch is None or entry_last_catch["time"] >= latest_catch["time"]:
                latest_catch = entry_last_catch
        else:
            entry.pop("last_catch", None)

        clean_app_version = _sanitize_app_version(entry.get("app_version"))
        if clean_app_version is not None:
            entry["app_version"] = clean_app_version
        else:
            entry.pop("app_version", None)

        for fname, qty in fish_map.items():
            merged_fish[fname] = merged_fish.get(fname, 0) + qty
        for fname, qty in radiant_fish_map.items():
            merged_radiant_fish[fname] = merged_radiant_fish.get(fname, 0) + qty
        for fname, rarity in fish_rarity.items():
            if rarity == "gold" or fname not in merged_fish_rarity:
                merged_fish_rarity[fname] = rarity

        total_casts += casts
        total_catches += catches
        total_gold += gold
        total_purple += purple
        total_gold_rarity += gold_rarity
        total_radiant += radiant
        total_new += new_c
        total_unid += unid
        total_eats += eats
        total_escaped += escaped
        total_timeouts += timeouts
        total_duration += duration
        if status == "completed":
            completed_sessions += 1

        bucket = by_mode.setdefault(mode, _empty_mode_bucket())
        bucket["sessions"] += 1
        if status == "completed":
            bucket["completed"] += 1
        bucket["casts"] += casts
        bucket["catches"] += catches
        bucket["gold_catches"] += gold
        bucket["purple_catches"] += purple
        bucket["gold_rarity_catches"] += gold_rarity
        bucket["radiant_catches"] += radiant
        bucket["new_catches"] += new_c
        bucket["unidentified_catches"] += unid
        bucket["eats"] += eats
        bucket["escaped"] += escaped
        bucket["timeouts"] += timeouts
        bucket["duration_secs"] += duration
        stamp = entry.get("ended_at") or entry.get("updated_at") or entry.get("started_at")
        if isinstance(stamp, str) and (bucket["last_run_at"] is None or stamp > bucket["last_run_at"]):
            bucket["last_run_at"] = stamp

    summary = {
        "sessions": len(sessions),
        "completed_sessions": completed_sessions,
        "casts": total_casts,
        "catches": total_catches,
        "gold_catches": total_gold,
        "purple_catches": total_purple,
        "gold_rarity_catches": total_gold_rarity,
        "radiant_catches": total_radiant,
        "new_catches": total_new,
        "unidentified_catches": total_unid,
        "eats": total_eats,
        "escaped": total_escaped,
        "timeouts": total_timeouts,
        "duration_secs": total_duration,
        "by_mode": by_mode,
    }
    res = {
        "summary": summary,
        "fish": merged_fish,
        "sessions": sessions,
    }
    if merged_fish_rarity:
        res["fish_rarity"] = merged_fish_rarity
    if merged_radiant_fish:
        res["radiant_fish"] = merged_radiant_fish
    if merged_hourly:
        res["hourly"] = merged_hourly
    if latest_catch is not None:
        res["last_catch"] = latest_catch
    return res


def _recompute_totals(days: dict[str, dict[str, Any]]) -> dict[str, Any]:
    totals = _empty_totals()
    fish_stats: dict[str, dict[str, Any]] = {}
    by_mode: dict[str, dict[str, Any]] = {}
    active_days = 0
    first_at: str | None = None
    best_cph = 0.0

    for day_key in sorted(days.keys()):
        day_doc = days.get(day_key)
        if not isinstance(day_doc, dict):
            continue
        sessions = day_doc.get("sessions") or []
        if not sessions:
            continue
        active_days += 1
        for entry in sessions:
            if not isinstance(entry, dict):
                continue
            started = entry.get("started_at")
            if isinstance(started, str) and (first_at is None or started < first_at):
                first_at = started

            mode = str(entry.get("mode") or "spot")
            casts = max(0, int(entry.get("casts") or 0))
            catches = max(0, int(entry.get("catches") or 0))
            gold = max(0, int(entry.get("gold_catches") or 0))
            entry_fish = entry.get("fish") or {}
            entry_rarity, named_purple, named_gold_rarity = _merge_rare_fish_map(
                entry_fish if isinstance(entry_fish, dict) else {},
                entry.get("fish_rarity"),
            )
            purple = max(named_purple, max(0, int(entry.get("purple_catches") or 0)))
            gold_rarity = max(named_gold_rarity, max(0, int(entry.get("gold_rarity_catches") or 0)))
            entry_radiant_fish = _sanitize_fish_map(entry.get("radiant_fish"))
            radiant = max(sum(entry_radiant_fish.values()), max(0, int(entry.get("radiant_catches") or 0)))
            new_c = max(0, int(entry.get("new_catches") or 0))
            unid = max(0, int(entry.get("unidentified_catches") or 0))
            eats = max(0, int(entry.get("eats") or 0))
            escaped = max(0, int(entry.get("escaped") or 0))
            timeouts = max(0, int(entry.get("timeouts") or 0))
            duration = max(0, int(entry.get("duration_secs") or 0))
            status = str(entry.get("status") or "completed")

            totals["total_sessions"] += 1
            if status == "completed":
                totals["completed_sessions"] += 1
            totals["total_casts"] += casts
            totals["total_catches"] += catches
            totals["total_gold_catches"] += gold
            totals["total_purple_catches"] += purple
            totals["total_gold_rarity_catches"] += gold_rarity
            totals["total_radiant_catches"] += radiant
            totals["total_new_catches"] += new_c
            totals["total_unidentified_catches"] += unid
            totals["total_eats"] += eats
            totals["total_escaped"] += escaped
            totals["total_timeouts"] += timeouts
            totals["total_duration_secs"] += duration

            if duration >= 180 and catches >= 3:
                cph = round(catches / (duration / 3600.0), 1)
                if cph > best_cph:
                    best_cph = cph

            stamp = entry.get("ended_at") or entry.get("updated_at") or started
            bucket = by_mode.setdefault(mode, _empty_mode_bucket())
            bucket["sessions"] += 1
            if status == "completed":
                bucket["completed"] += 1
            bucket["casts"] += casts
            bucket["catches"] += catches
            bucket["gold_catches"] += gold
            bucket["purple_catches"] += purple
            bucket["gold_rarity_catches"] += gold_rarity
            bucket["radiant_catches"] += radiant
            bucket["new_catches"] += new_c
            bucket["unidentified_catches"] += unid
            bucket["eats"] += eats
            bucket["escaped"] += escaped
            bucket["timeouts"] += timeouts
            bucket["duration_secs"] += duration
            if isinstance(stamp, str) and (bucket["last_run_at"] is None or stamp > bucket["last_run_at"]):
                bucket["last_run_at"] = stamp

            for fname, qty in entry_fish.items():
                if not isinstance(qty, int) or qty <= 0:
                    continue
                frec = fish_stats.setdefault(fname, {"count": 0, "last_caught_at": None})
                frec["count"] += qty
                resolved_rarity = entry_rarity.get(fname) or resolve_fish_rarity(fname)
                if resolved_rarity == "gold" or (resolved_rarity == "purple" and frec.get("rarity") != "gold"):
                    frec["rarity"] = resolved_rarity
                if isinstance(stamp, str) and (frec["last_caught_at"] is None or stamp > frec["last_caught_at"]):
                    frec["last_caught_at"] = stamp
            for fname, rqty in entry_radiant_fish.items():
                if rqty <= 0:
                    continue
                frec = fish_stats.setdefault(fname, {"count": 0, "last_caught_at": None})
                frec["radiant_count"] = int(frec.get("radiant_count") or 0) + rqty
                resolved_rarity = entry_rarity.get(fname) or resolve_fish_rarity(fname)
                if resolved_rarity == "gold" or (resolved_rarity == "purple" and frec.get("rarity") != "gold"):
                    frec["rarity"] = resolved_rarity
                if isinstance(stamp, str) and (frec["last_caught_at"] is None or stamp > frec["last_caught_at"]):
                    frec["last_caught_at"] = stamp

    totals["first_recorded_at"] = first_at
    totals["active_days"] = active_days
    totals["best_catches_per_hour"] = best_cph
    totals["fish"] = fish_stats
    totals["by_mode"] = by_mode
    return totals


def _parse_iso_epoch(value: object) -> float | None:
    """Parse an ISO-8601 timestamp into POSIX seconds for timezone-safe ordering."""
    if not isinstance(value, str):
        return None
    text = value.strip()
    if not text:
        return None
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(text)
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.astimezone()
    return dt.timestamp()


def _timestamp_sort_key(value: object) -> tuple[int, float, str]:
    text = value.strip() if isinstance(value, str) else ""
    if not text:
        return (1, float("inf"), "")
    epoch = _parse_iso_epoch(text)
    if epoch is not None:
        return (0, epoch, text)
    return (0, float("inf"), text)


def _session_freshness_key(entry: dict[str, object]) -> tuple[float, str]:
    for field in ("updated_at", "ended_at", "started_at"):
        val = entry.get(field)
        if isinstance(val, str) and val.strip():
            epoch = _parse_iso_epoch(val)
            return (epoch if epoch is not None else float("-inf"), val.strip())
    return (float("-inf"), "")


def _session_order_key(
    day_key: str,
    idx: int,
    entry: Mapping[Any, Any],
) -> tuple[int, float, str, int]:
    """Chronological ordering key for selecting the newest session across all days."""
    for field in ("started_at", "updated_at", "ended_at"):
        val = entry.get(field)
        if isinstance(val, str) and val.strip():
            epoch = _parse_iso_epoch(val)
            if epoch is not None:
                return (1, epoch, day_key, idx)
    return (0, 0.0, day_key, idx)


def _mark_session_interrupted(entry: dict[Any, Any]) -> None:
    entry["status"] = "interrupted"
    ended_at = entry.get("ended_at")
    if not isinstance(ended_at, str) or not ended_at.strip():
        for field in ("updated_at", "started_at"):
            val = entry.get(field)
            if isinstance(val, str) and val.strip():
                entry["ended_at"] = val.strip()
                break


def _reconcile_running_sessions(
    days: dict[str, dict[str, Any]],
    *,
    active_session_key: tuple[str, str] | None = None,
) -> set[str]:
    """Reconcile sessions within each host run, or the legacy unowned group.

    A shared account ledger can contain live sessions from multiple instances.
    Owned sessions stay isolated. A newer session can supersede an
    unowned session, whose liveness cannot be verified.
    """
    candidates: dict[str | None, list[tuple[str, int, dict[Any, Any]]]] = {}
    for day_key, day_doc in days.items():
        if not isinstance(day_doc, dict) or not isinstance(day_doc.get("sessions"), list):
            continue
        for idx, entry in enumerate(day_doc["sessions"]):
            if not isinstance(entry, dict):
                continue
            meta = entry.get("meta")
            run_id = meta.get("maa_run_id") if isinstance(meta, dict) else None
            owner = run_id if isinstance(run_id, str) and run_id else None
            candidates.setdefault(owner, []).append((day_key, idx, entry))

    touched_days: set[str] = set()
    def order(item: tuple[str, int, dict[Any, Any]]) -> tuple[int, float, str, int]:
        return _session_order_key(*item)

    latest_owned = max(
        (item for owner, group in candidates.items() if owner is not None for item in group),
        key=order,
        default=None,
    )
    for owner, group in candidates.items():
        newest = max(group, key=order)
        if active_session_key is not None:
            newest = next(
                (
                    item for item in group
                    if (item[0], str(item[2].get("session_id") or "")) == active_session_key
                ),
                newest,
            )
        if owner is None and latest_owned is not None and order(latest_owned) > order(newest):
            newest = latest_owned
        for day_key, idx, entry in group:
            if (day_key, idx) != newest[:2] and entry.get("status") == "running":
                _mark_session_interrupted(entry)
                touched_days.add(day_key)
    return touched_days


def _ledger_session_count(doc: object) -> int:
    if not isinstance(doc, dict) or doc.get("schema_version") != SCHEMA_VERSION:
        return 0
    days = doc.get("days")
    if not isinstance(days, dict):
        return 0
    count = 0
    for day_doc in days.values():
        if not isinstance(day_doc, dict):
            continue
        sessions = day_doc.get("sessions")
        if isinstance(sessions, list):
            count += sum(1 for entry in sessions if isinstance(entry, dict))
    return count


def _ledger_earliest_timestamp(doc: dict[str, object]) -> tuple[int, float, str]:
    best: tuple[int, float, str] = (1, float("inf"), "")
    days = doc.get("days")
    if isinstance(days, dict):
        for day_doc in days.values():
            if not isinstance(day_doc, dict):
                continue
            sessions = day_doc.get("sessions")
            if not isinstance(sessions, list):
                continue
            for entry in sessions:
                if not isinstance(entry, dict):
                    continue
                for field in ("started_at", "updated_at", "ended_at"):
                    cand = _timestamp_sort_key(entry.get(field))
                    if cand[0] == 0:
                        if cand < best:
                            best = cand
                        break
    if best[0] == 0:
        return best
    totals = doc.get("totals")
    if isinstance(totals, dict):
        cand = _timestamp_sort_key(totals.get("first_recorded_at"))
        if cand[0] == 0:
            return cand
    return _timestamp_sort_key(doc.get("updated_at"))


def _has_legacy_default_marker(doc: object) -> bool:
    if not isinstance(doc, dict):
        return False
    sources = doc.get("legacy_sources")
    return isinstance(sources, list) and "default" in sources


def _has_migration_marker(doc: object, migration_id: str) -> bool:
    if not isinstance(doc, dict):
        return False
    migrations = doc.get("migrations")
    return isinstance(migrations, list) and migration_id in migrations


def _add_migration_marker(doc: dict[str, Any], migration_id: str) -> None:
    raw = doc.get("migrations")
    migrations = [str(m) for m in raw if isinstance(m, str) and m.strip()] if isinstance(raw, list) else []
    if migration_id not in migrations:
        migrations.append(migration_id)
    doc["migrations"] = migrations


def _session_timestamp_epoch(entry: Mapping[str, Any]) -> float | None:
    for field in ("updated_at", "ended_at", "started_at"):
        epoch = _parse_iso_epoch(entry.get(field))
        if epoch is not None:
            return epoch
    return None


def is_polluted_new_catches_session(entry: Mapping[str, Any]) -> bool:
    """Return True if a session entry matches the v0.2.6-beta.1 #268 `new_catches` bug signature.

    Strict anti-false-positive predicate:
    1. Must have `catches > 0` and `new_catches == catches` (exact #268 signature).
    2. And either:
       - Rule 1 (mathematical impossibility): `fish` is non-empty and
         `new_catches > len(fish) + max(0, catches - sum(fish.values()))`
         (even accounting for OCR-missed catches, duplicate named species make it
         impossible for every catch to be a brand-new encyclopedia entry); OR
       - Rule 2 (high-count pollution in the v0.2.6-beta.1 bug window):
         `unidentified > 0` (when `fish` already accounts for all catches with
         distinct species, Rule 1 proved the session valid and Rule 2 must never
         override it), `catches >= 10`, and the session timestamp falls within
         `[2026-12-10T15:00:00Z, 2026-12-12T16:00:00Z]`.
    """
    if not isinstance(entry, Mapping):
        return False
    try:
        catches = int(entry.get("catches") or 0)
        new_catches = int(entry.get("new_catches") or 0)
    except (TypeError, ValueError):
        return False
    if catches <= 0 or new_catches != catches:
        return False

    fish_map = _sanitize_fish_map(entry.get("fish"))
    unidentified = max(0, catches - sum(fish_map.values()))
    if fish_map:
        max_possible_new = len(fish_map) + unidentified
        if new_catches > max_possible_new:
            return True

    if unidentified > 0 and catches >= POLLUTED_NEW_CATCHES_HIGH_COUNT_THRESHOLD:
        epoch = _session_timestamp_epoch(entry)
        if (
            epoch is not None
            and POLLUTED_NEW_CATCHES_WINDOW_START_EPOCH <= epoch <= POLLUTED_NEW_CATCHES_WINDOW_END_EPOCH
        ):
            return True

    return False


def _next_backup_archive_path(path: Path, suffix: str, now_dt: datetime) -> Path:
    stamp = now_dt.strftime("%Y%m%d-%H%M%S")
    candidate = path.parent / f"{path.stem}.{suffix}-{stamp}.json"
    if not candidate.exists():
        return candidate
    for idx in range(1, 1000):
        alt = path.parent / f"{path.stem}.{suffix}-{stamp}-{idx}.json"
        if not alt.exists():
            return alt
    return path.parent / f"{path.stem}.{suffix}-{stamp}-{uuid4().hex[:8]}.json"


def _backup_ledger_file(path: Path, suffix: str, now_dt: datetime) -> Path:
    archive_path = _next_backup_archive_path(path, suffix, now_dt)
    raw_bytes = path.read_bytes()
    archive_path.parent.mkdir(parents=True, exist_ok=True)
    descriptor, filename = tempfile.mkstemp(
        prefix=archive_path.name + ".",
        suffix=".tmp",
        dir=archive_path.parent,
    )
    temporary = Path(filename)
    try:
        with os.fdopen(descriptor, "wb") as stream:
            stream.write(raw_bytes)
            stream.flush()
            os.fsync(stream.fileno())
        for attempt in range(5):
            try:
                temporary.replace(archive_path)
                break
            except PermissionError as error:
                if (
                    os.name != "nt"
                    or getattr(error, "winerror", None) not in {5, 32, 33}
                    or attempt == 4
                ):
                    raise
                time.sleep(0.05 * (2 ** attempt))
    finally:
        temporary.unlink(missing_ok=True)
    return archive_path


def _clean_polluted_new_catches_in_doc(doc: dict[str, Any]) -> int:
    """Clean #268-polluted `new_catches` in-place on a ledger dict; returns cleaned session count."""
    if not isinstance(doc, dict) or doc.get("schema_version") != SCHEMA_VERSION:
        return 0
    if _has_migration_marker(doc, POLLUTED_NEW_CATCHES_MIGRATION_ID):
        return 0
    days = doc.get("days")
    if not isinstance(days, dict):
        return 0

    cleaned = 0
    dirty_days: list[str] = []
    for day_key, day_doc in days.items():
        if not isinstance(day_doc, dict):
            continue
        sessions = day_doc.get("sessions")
        if not isinstance(sessions, list):
            continue
        day_dirty = False
        for entry in sessions:
            if isinstance(entry, dict) and is_polluted_new_catches_session(entry):
                entry["new_catches"] = 0
                cleaned += 1
                day_dirty = True
        if day_dirty:
            dirty_days.append(day_key)

    if cleaned > 0:
        for day_key in dirty_days:
            days[day_key] = _recompute_day(days[day_key])
        doc["totals"] = _recompute_totals(days)
        _add_migration_marker(doc, POLLUTED_NEW_CATCHES_MIGRATION_ID)
    return cleaned


def _cleanup_polluted_new_catches_file_locked(
    path: Path,
    *,
    now_dt: datetime | None = None,
) -> int:
    """Backup and clean #268-polluted `new_catches` in one ledger file once.

    Caller MUST hold `_stats_lock(root)`.
    """
    if not path.is_file():
        return 0
    doc = read_json(path, default=None)
    if not isinstance(doc, dict) or doc.get("schema_version") != SCHEMA_VERSION:
        return 0
    if _has_migration_marker(doc, POLLUTED_NEW_CATCHES_MIGRATION_ID):
        return 0
    cleaned = _clean_polluted_new_catches_in_doc(doc)
    if cleaned <= 0:
        return 0
    ts = now_dt if now_dt is not None else datetime.now().astimezone()
    _backup_ledger_file(path, "new-catches-backup", ts)
    write_json(path, doc)
    return cleaned


def cleanup_polluted_new_catches_ledger(
    account_key: str = "default",
    *,
    root: Path | None = None,
) -> int:
    """Safely clean legacy v0.2.6-beta.1 polluted `new_catches` once with pre-mutation backup."""
    if os.environ.get("PI_MAAPETIT_FISHING_STATS") == "0":
        return 0
    path = stats_path(root, account_key)
    if not path.is_file():
        return 0
    with _stats_lock(root):
        return _cleanup_polluted_new_catches_file_locked(path)


def cleanup_all_polluted_new_catches_ledgers(*, root: Path | None = None) -> dict[str, int]:
    """Run the one-time backup-safe `#268` cleanup across all local fishing stats ledgers."""
    if os.environ.get("PI_MAAPETIT_FISHING_STATS") == "0":
        return {}
    base = stats_dir(root)
    results: dict[str, int] = {}
    with _stats_lock(root):
        default_path = base / "default.json"
        if default_path.is_file():
            cleaned = _cleanup_polluted_new_catches_file_locked(default_path)
            if cleaned > 0:
                results["default"] = cleaned
        cn_dir = base / "CN"
        if cn_dir.is_dir():
            for cn_path in sorted(cn_dir.glob("*.json")):
                cn_key = normalize_account_key(f"CN:{cn_path.stem}")
                if not cn_key.startswith("CN:"):
                    continue
                cleaned = _cleanup_polluted_new_catches_file_locked(cn_path)
                if cleaned > 0:
                    results[cn_key] = cleaned
    return results


def _next_legacy_archive_path(base: Path, now_dt: datetime) -> Path:
    stamp = now_dt.strftime("%Y%m%d-%H%M%S")
    candidate = base / f"default.migrated-{stamp}.json"
    if not candidate.exists():
        return candidate
    for idx in range(1, 1000):
        alt = base / f"default.migrated-{stamp}-{idx}.json"
        if not alt.exists():
            return alt
    return base / f"default.migrated-{stamp}-{uuid4().hex[:8]}.json"


def _merge_ledger_docs(
    target_doc: dict[str, object] | None,
    legacy_doc: dict[str, object],
    target_account_key: str,
    now_iso: str,
) -> dict[str, object]:
    """Merge legacy `default.json` sessions into `target_doc` without double-counting totals."""
    merged_doc: dict[str, object] = {}
    if isinstance(target_doc, dict) and target_doc.get("schema_version") == SCHEMA_VERSION:
        merged_doc.update(target_doc)
    else:
        merged_doc.update(_blank_ledger(target_account_key))

    merged_doc["schema_version"] = SCHEMA_VERSION
    merged_doc["scope"] = "fishing_stats"
    merged_doc["account_key"] = target_account_key

    # Collect sessions per day deduplicated by `(day_key, session_id)`.
    # Process legacy first, then target so target wins ties and fresher timestamps always win.
    by_day: dict[str, dict[str, dict[str, object]]] = {}
    fallback_idx = 0
    for source_doc in (legacy_doc, merged_doc):
        raw_days = source_doc.get("days")
        if not isinstance(raw_days, dict):
            continue
        for raw_day_key, day_doc in raw_days.items():
            day_key = str(raw_day_key or "").strip()
            if not day_key or not isinstance(day_doc, dict):
                continue
            sessions = day_doc.get("sessions")
            if not isinstance(sessions, list):
                continue
            day_bucket = by_day.setdefault(day_key, {})
            for entry in sessions:
                if not isinstance(entry, dict):
                    continue
                copied = dict(entry)
                sid = str(copied.get("session_id") or "").strip()
                if not sid:
                    fallback_idx += 1
                    sid = f"__legacy_{fallback_idx}"
                existing = day_bucket.get(sid)
                if existing is None or _session_freshness_key(copied) >= _session_freshness_key(existing):
                    day_bucket[sid] = copied

    rebuilt_days: dict[str, dict[str, Any]] = {}
    for day_key in sorted(by_day.keys()):
        day_sessions = sorted(
            by_day[day_key].values(),
            key=lambda e: (
                _timestamp_sort_key(e.get("started_at")),
                _timestamp_sort_key(e.get("updated_at")),
                str(e.get("session_id") or ""),
            ),
        )
        if day_sessions:
            rebuilt_days[day_key] = {"sessions": day_sessions}

    _reconcile_running_sessions(rebuilt_days)
    for day_key in list(rebuilt_days.keys()):
        rebuilt_days[day_key] = _recompute_day(rebuilt_days[day_key])

    if len(rebuilt_days) > MAX_DAYS:
        for old_day in sorted(rebuilt_days.keys())[:-MAX_DAYS]:
            del rebuilt_days[old_day]

    merged_doc["days"] = rebuilt_days
    merged_doc["totals"] = _recompute_totals(rebuilt_days)

    raw_sources = merged_doc.get("legacy_sources")
    legacy_sources = [str(s) for s in raw_sources if isinstance(s, str) and s.strip()] if isinstance(raw_sources, list) else []
    if "default" not in legacy_sources:
        legacy_sources.append("default")
    merged_doc["legacy_sources"] = legacy_sources
    merged_doc["migrated_at"] = now_iso
    _add_migration_marker(merged_doc, POLLUTED_NEW_CATCHES_MIGRATION_ID)

    best_updated = now_iso
    best_updated_epoch = _parse_iso_epoch(now_iso) or float("-inf")
    for cand in (merged_doc.get("updated_at"), legacy_doc.get("updated_at")):
        if isinstance(cand, str) and cand.strip():
            cand_epoch = _parse_iso_epoch(cand)
            if cand_epoch is not None and cand_epoch > best_updated_epoch:
                best_updated = cand.strip()
                best_updated_epoch = cand_epoch
    merged_doc["updated_at"] = best_updated
    return merged_doc


def _migrate_legacy_default_locked(
    root: Path | None,
    account_key: str,
    now_iso: str,
) -> bool:
    """Auto-merge legacy `default.json` once into the first recognized UID ledger.

    Caller MUST hold `_stats_lock(root)`.
    """
    target_key = normalize_account_key(account_key)
    if not target_key.startswith("CN:"):
        return False

    base = stats_dir(root)
    legacy_path = base / "default.json"
    if not legacy_path.is_file():
        return False

    # One-shot guard: if legacy `default.json` was already archived before, never auto-merge again.
    if any(base.glob("default.migrated-*.json")):
        return False

    legacy_doc = read_json(legacy_path, default=None)
    if _ledger_session_count(legacy_doc) <= 0:
        return False
    assert isinstance(legacy_doc, dict)

    cn_dir = base / "CN"
    existing_cn: list[tuple[tuple[int, float, str], float, str, Path, dict[str, object]]] = []
    if cn_dir.is_dir():
        for cn_path in sorted(cn_dir.glob("*.json")):
            cn_key = normalize_account_key(f"CN:{cn_path.stem}")
            if not cn_key.startswith("CN:"):
                continue
            cn_doc = read_json(cn_path, default=None)
            if _has_legacy_default_marker(cn_doc):
                return False
            if _ledger_session_count(cn_doc) > 0 and isinstance(cn_doc, dict):
                try:
                    mtime = cn_path.stat().st_mtime
                except OSError:
                    mtime = float("inf")
                existing_cn.append((_ledger_earliest_timestamp(cn_doc), mtime, cn_key, cn_path, cn_doc))

    if not existing_cn:
        dest_key = target_key
        dest_path = stats_path(root, target_key)
        dest_doc = read_json(dest_path, default=None)
    else:
        earliest_ts, _mtime, dest_key, dest_path, dest_doc = min(
            existing_cn,
            key=lambda item: (item[0], item[1], item[2]),
        )
        legacy_ts = _ledger_earliest_timestamp(legacy_doc)
        # Only auto-merge genuine pre-UID legacy history; do not misattribute a newer post-UID OCR miss.
        if legacy_ts[0] == 0 and earliest_ts[0] == 0 and legacy_ts > earliest_ts:
            return False

    if dest_path.is_file():
        _cleanup_polluted_new_catches_file_locked(dest_path)
        dest_doc = read_json(dest_path, default=None)
    _clean_polluted_new_catches_in_doc(legacy_doc)
    merged_doc = _merge_ledger_docs(dest_doc, legacy_doc, dest_key, now_iso)
    write_json(dest_path, merged_doc)
    archive_path = _next_legacy_archive_path(base, datetime.now().astimezone())
    os.replace(legacy_path, archive_path)
    return True


def migrate_legacy_default_ledger(account_key: str, *, root: Path | None = None) -> bool:
    """Safely migrate legacy `default.json` once into the first recognized UID ledger."""
    if os.environ.get("PI_MAAPETIT_FISHING_STATS") == "0":
        return False
    normalized = normalize_account_key(account_key)
    if not normalized.startswith("CN:"):
        return False
    if not (stats_dir(root) / "default.json").is_file():
        return False
    now_iso = datetime.now().astimezone().isoformat(timespec="seconds")
    with _stats_lock(root):
        return _migrate_legacy_default_locked(root, normalized, now_iso)


def try_migrate_legacy_default_ledger(account_key: str, *, root: Path | None = None) -> bool:
    """Best-effort wrapper for automatic legacy ledger migration that never interrupts fishing."""
    try:
        return migrate_legacy_default_ledger(account_key, root=root)
    except Exception:
        return False


def upsert_fishing_session(
    *,
    session_id: str,
    mode: str,
    started_at: str,
    day_key: str,
    casts: int = 0,
    catches: int = 0,
    gold_catches: int = 0,
    purple_catches: int = 0,
    gold_rarity_catches: int = 0,
    radiant_catches: int = 0,
    new_catches: int = 0,
    eats: int = 0,
    escaped: int = 0,
    timeouts: int = 0,
    red_pauses: int = 0,
    duration_secs: int = 0,
    status: str = "running",
    stop_reason: str = "",
    record_harvest: bool = True,
    fish: dict[str, int] | Counter[str] | None = None,
    fish_rarity: dict[str, str] | None = None,
    radiant_fish: dict[str, int] | Counter[str] | None = None,
    hourly: dict[str, dict[str, int]] | None = None,
    last_catch: Mapping[str, Any] | None = None,
    meta: Mapping[str, Any] | None = None,
    app_version: str | None = None,
    ended_at: str | None = None,
    root: Path | None = None,
    account_key: str = "default",
) -> bool:
    """Atomically upsert one fishing session entry and recompute day & lifetime summaries."""
    if os.environ.get("PI_MAAPETIT_FISHING_STATS") == "0":
        return False

    normalized_account_key = normalize_account_key(account_key)
    path = stats_path(root, normalized_account_key)
    now_iso = datetime.now().astimezone().isoformat(timespec="seconds")
    fish_map = _sanitize_fish_map(fish)
    radiant_fish_map = _sanitize_fish_map(radiant_fish)
    merged_rarity, named_purple, named_gold_rarity = _merge_rare_fish_map(fish_map, fish_rarity)
    safe_catches = max(0, int(catches or 0))
    entry: dict[str, Any] = {
        "id": f"{day_key}-{session_id}",
        "session_id": str(session_id),
        "mode": str(mode if mode in VALID_MODES else "spot"),
        "started_at": str(started_at),
        "updated_at": now_iso,
        "ended_at": str(ended_at) if ended_at else None,
        "duration_secs": max(0, int(duration_secs or 0)),
        "status": str(status or "running"),
        "stop_reason": str(stop_reason or ""),
        "casts": max(0, int(casts or 0)),
        "catches": safe_catches,
        "gold_catches": max(0, int(gold_catches or 0)),
        "purple_catches": max(named_purple, max(0, int(purple_catches or 0))),
        "gold_rarity_catches": max(named_gold_rarity, max(0, int(gold_rarity_catches or 0))),
        "radiant_catches": max(sum(radiant_fish_map.values()), max(0, int(radiant_catches or 0))),
        "new_catches": max(0, int(new_catches or 0)),
        "unidentified_catches": max(0, safe_catches - sum(fish_map.values())),
        "eats": max(0, int(eats or 0)),
        "escaped": max(0, int(escaped or 0)),
        "timeouts": max(0, int(timeouts or 0)),
        "red_pauses": max(0, int(red_pauses or 0)),
        "record_harvest": bool(record_harvest),
        "fish": fish_map,
    }
    if merged_rarity:
        entry["fish_rarity"] = merged_rarity
    if radiant_fish_map:
        entry["radiant_fish"] = radiant_fish_map
    clean_hourly = _sanitize_hourly(hourly)
    if clean_hourly:
        entry["hourly"] = clean_hourly
    clean_last_catch = _sanitize_last_catch(last_catch)
    if clean_last_catch is not None:
        entry["last_catch"] = clean_last_catch
    clean_meta = _sanitize_meta(meta)
    if clean_meta:
        entry["meta"] = clean_meta
    clean_app_version = _sanitize_app_version(app_version)
    if clean_app_version is not None:
        entry["app_version"] = clean_app_version

    with _stats_lock(root):
        if normalized_account_key.startswith("CN:"):
            _migrate_legacy_default_locked(root, normalized_account_key, now_iso)
        _cleanup_polluted_new_catches_file_locked(path)
        doc = read_json(path, default=None)
        if not isinstance(doc, dict) or doc.get("schema_version") != SCHEMA_VERSION:
            doc = _blank_ledger(normalized_account_key)
        doc["account_key"] = normalized_account_key
        _add_migration_marker(doc, POLLUTED_NEW_CATCHES_MIGRATION_ID)
        days = doc.get("days")
        if not isinstance(days, dict):
            days = {}
            doc["days"] = days
        day_doc = days.get(day_key)
        if not isinstance(day_doc, dict):
            day_doc = {"summary": {}, "fish": {}, "sessions": []}
        sessions = list(day_doc.get("sessions") or [])
        replaced = False
        for idx, existing in enumerate(sessions):
            if isinstance(existing, dict) and existing.get("session_id") == session_id:
                entry["id"] = existing.get("id") or entry["id"]
                if "app_version" not in entry:
                    existing_ver = _sanitize_app_version(existing.get("app_version"))
                    if existing_ver is not None:
                        entry["app_version"] = existing_ver
                sessions[idx] = entry
                replaced = True
                break
        if not replaced:
            sessions.append(entry)
        day_doc["sessions"] = sessions
        days[day_key] = day_doc
        active_key = (day_key, str(session_id)) if entry["status"] == "running" else None
        touched_days = _reconcile_running_sessions(days, active_session_key=active_key)
        touched_days.add(day_key)
        for touched_day in touched_days:
            target_day_doc = days.get(touched_day)
            if isinstance(target_day_doc, dict):
                days[touched_day] = _recompute_day(target_day_doc)
        if len(days) > MAX_DAYS:
            for old_day in sorted(days.keys())[:-MAX_DAYS]:
                del days[old_day]
        doc["totals"] = _recompute_totals(days)
        doc["updated_at"] = now_iso
        write_json(path, doc)
    return True


def try_upsert_fishing_session(**kwargs) -> bool:
    """Best-effort wrapper that never interrupts active fishing."""
    try:
        return upsert_fishing_session(**kwargs)
    except Exception:
        return False


def _run_plan_id() -> str | None:
    """The host starts a fresh Agent for the task group and supplies its run ID."""
    try:
        plan = json.loads(os.environ.get("PI_MAAPETIT_RUN_PLAN", "null"))
    except ValueError:
        return None
    if not isinstance(plan, dict) or plan.get("schema_version") != 1:
        return None
    run_id = plan.get("id")
    return run_id if isinstance(run_id, str) and run_id else None


class FishingSessionTracker:
    """Incremental live tracker for a single fishing session (active or resident assist)."""

    def __init__(
        self,
        mode: str,
        *,
        record_harvest: bool = True,
        meta: Mapping[str, Any] | None = None,
        app_version: str | None = None,
        root: Path | None = None,
        min_flush_interval_s: float = 2.0,
        clock: Callable[[], float] | None = None,
        account_key: str = "default",
    ) -> None:
        self.mode = mode if mode in VALID_MODES else "spot"
        self.record_harvest = bool(record_harvest)
        self.meta: dict[str, Any] = dict(meta or {})
        self.app_version: str | None = resolve_session_app_version(app_version)
        native_id = self.meta.pop("maa_task_id", None)
        self._native_id = native_id if type(native_id) is int and native_id > 0 else None
        self._run_id = _run_plan_id() if self._native_id is not None else None
        self.root = root
        self.account_key = (
            normalize_account_key(account_key)
            if is_multi_account_stats_enabled(root)
            else "default"
        )
        self._account_resolver = ResidentAccountResolver(root=root)
        self.min_flush_interval_s = max(0.0, float(min_flush_interval_s))
        # Active running-time clock: callers inside a task session pass
        # `task_control.active_clock()` so pauses are excluded from duration.
        # The resident assist and ad-hoc callers keep the plain monotonic clock.
        self._clock = clock if clock is not None else time.monotonic

        now_dt = server_now(self._now_dt())
        self.day_key = server_day_key(now_dt)
        self.started_at = now_dt.isoformat(timespec="seconds")
        self.session_id = f"{self.mode}-{uuid4().hex[:10]}"
        self._start_clock = self._clock()
        self._last_hourly_clock = self._start_clock
        self._last_hourly_dt = now_dt
        self._last_flush_mono = 0.0
        self._flushed_once = False
        # Set when the cross-day close could not be written, so flush() leaves the
        # old slice alone and the next call retries instead of writing 06:00+ into it.
        self._rollover_blocked = False
        self._finished = False

        self.casts = 0
        self.catches = 0
        self.gold_catches = 0
        self.purple_catches = 0
        self.gold_rarity_catches = 0
        self.radiant_catches = 0
        self.new_catches = 0
        self.eats = 0
        self.escaped = 0
        self.timeouts = 0
        self.red_pauses = 0
        self.fish: Counter[str] = Counter()
        self.fish_rarity: dict[str, str] = {}
        self._day_fish_rarity: dict[str, str] = {}
        self.radiant_fish: Counter[str] = Counter()
        self._hourly_catches: Counter[str] = Counter()
        self._hourly_active_secs: dict[str, float] = {}
        self.last_catch: dict[str, Any] | None = None
        # Cumulative counts already committed to earlier game days when one
        # continuous fishing task crosses the 06:00 daily reset boundary.
        self._offset_casts = 0
        self._offset_catches = 0
        self._offset_gold_catches = 0
        self._offset_new_catches = 0
        self._offset_eats = 0
        self._offset_escaped = 0
        self._offset_timeouts = 0
        self._offset_fish: Counter[str] = Counter()

    def _now_dt(self) -> datetime:
        return server_now()

    @staticmethod
    def _add_hourly_active_span(
        hourly_secs: dict[str, float],
        start_dt: datetime,
        end_dt: datetime,
        active_secs: float,
    ) -> None:
        if active_secs <= 0.0:
            return
        if (
            start_dt.year == end_dt.year
            and start_dt.month == end_dt.month
            and start_dt.day == end_dt.day
            and start_dt.hour == end_dt.hour
        ):
            key = f"{end_dt.hour:02d}"
            hourly_secs[key] = hourly_secs.get(key, 0.0) + active_secs
            return
        wall_total = (end_dt - start_dt).total_seconds()
        if wall_total <= 0.0:
            key = f"{end_dt.hour:02d}"
            hourly_secs[key] = hourly_secs.get(key, 0.0) + active_secs
            return
        cursor = start_dt
        segments: list[tuple[str, float]] = []
        while cursor < end_dt and len(segments) < 26:
            next_hour = cursor.replace(minute=0, second=0, microsecond=0) + timedelta(hours=1)
            seg_end = end_dt if end_dt < next_hour else next_hour
            seg_wall = max(0.0, (seg_end - cursor).total_seconds())
            if seg_wall > 0.0:
                segments.append((f"{cursor.hour:02d}", seg_wall))
            cursor = seg_end
        seg_sum = sum(w for _, w in segments)
        if seg_sum <= 0.0:
            key = f"{end_dt.hour:02d}"
            hourly_secs[key] = hourly_secs.get(key, 0.0) + active_secs
        else:
            for key, seg_wall in segments:
                hourly_secs[key] = hourly_secs.get(key, 0.0) + active_secs * (seg_wall / seg_sum)

    def _rollover_if_needed(self, now_dt: datetime | None = None) -> datetime:
        """Roll over to a new game-day session when crossing the 06:00 reset boundary."""
        cur_dt = server_now(now_dt if now_dt is not None else self._now_dt())
        cur_day = server_day_key(cur_dt)
        if cur_day <= self.day_key:
            self._rollover_blocked = False
            return cur_dt

        cur_clock = self._clock()
        delta_active = max(0.0, cur_clock - self._last_hourly_clock)
        prev_dt = self._last_hourly_dt
        prev_day_end = next_daily_reset(prev_dt)
        new_day_start = server_day_start(cur_dt)
        wall_total = (cur_dt - prev_dt).total_seconds()

        if delta_active > 0.0 and wall_total > 0.0:
            pre_wall = max(0.0, (prev_day_end - prev_dt).total_seconds())
            pre_active = min(delta_active, delta_active * (pre_wall / wall_total))
            if new_day_start <= prev_day_end:
                post_active = max(0.0, delta_active - pre_active)
            else:
                post_wall = max(0.0, (cur_dt - new_day_start).total_seconds())
                post_active = min(max(0.0, delta_active - pre_active), delta_active * (post_wall / wall_total))
        else:
            pre_active = 0.0
            post_active = delta_active

        prev_hourly_secs = dict(self._hourly_active_secs)
        if pre_active > 0.0:
            self._add_hourly_active_span(self._hourly_active_secs, prev_dt, prev_day_end, pre_active)

        prev_end_clock = self._last_hourly_clock + pre_active
        prev_duration_secs = max(1, int(round(prev_end_clock - self._start_clock)))
        if self.casts > 0 or self.catches > 0 or self._flushed_once:
            closed = self._flush_current(
                force=True,
                status="completed",
                stop_reason="跨日切换",
                ended_at=prev_day_end.isoformat(timespec="seconds"),
                duration_secs=prev_duration_secs,
                advance_hourly=False,
            )
            if not closed:
                # The old day is still unwritten: restore hourly buckets and keep its
                # slice, clock, and counts so the next call retries without double-counting
                # pre_active or writing 06:00+ into the old day.
                self._hourly_active_secs = prev_hourly_secs
                self._rollover_blocked = True
                return prev_dt
        self._rollover_blocked = False

        self._offset_casts += self.casts
        self._offset_catches += self.catches
        self._offset_gold_catches += self.gold_catches
        self._offset_new_catches += self.new_catches
        self._offset_eats += self.eats
        self._offset_escaped += self.escaped
        self._offset_timeouts += self.timeouts
        self._offset_fish.update(self.fish)

        self.day_key = cur_day
        self.started_at = (
            new_day_start.isoformat(timespec="seconds")
            if post_active > 0.0 and new_day_start <= cur_dt
            else cur_dt.isoformat(timespec="seconds")
        )
        self.session_id = f"{self.mode}-{uuid4().hex[:10]}"
        self._start_clock = cur_clock - post_active
        self._last_hourly_clock = cur_clock
        self._last_hourly_dt = cur_dt
        self._last_flush_mono = 0.0
        self._flushed_once = False

        self.casts = 0
        self.catches = 0
        self.gold_catches = 0
        self.purple_catches = 0
        self.gold_rarity_catches = 0
        self.radiant_catches = 0
        self.new_catches = 0
        self.eats = 0
        self.escaped = 0
        self.timeouts = 0
        self.red_pauses = 0
        self.fish = Counter()
        self._day_fish_rarity = {}
        self.radiant_fish = Counter()
        self._hourly_catches = Counter()
        self._hourly_active_secs = {}
        if post_active > 0.0:
            self._add_hourly_active_span(self._hourly_active_secs, new_day_start, cur_dt, post_active)
        self.last_catch = None
        return cur_dt

    def _advance_hourly_time(self, now_dt: datetime | None = None) -> datetime:
        cur_dt = server_now(now_dt if now_dt is not None else self._now_dt())
        if self._rollover_blocked:
            return cur_dt
        cur_clock = self._clock()
        delta_active = max(0.0, cur_clock - self._last_hourly_clock)
        prev_dt = self._last_hourly_dt
        self._last_hourly_clock = cur_clock
        self._last_hourly_dt = cur_dt
        self._add_hourly_active_span(self._hourly_active_secs, prev_dt, cur_dt, delta_active)
        return cur_dt

    def _build_hourly_snapshot(self) -> dict[str, dict[str, int]]:
        keys = set(self._hourly_catches.keys()) | set(self._hourly_active_secs.keys())
        snapshot: dict[str, dict[str, int]] = {}
        for key in sorted(keys):
            c = max(0, int(self._hourly_catches.get(key, 0)))
            s = max(0, int(round(self._hourly_active_secs.get(key, 0.0))))
            if c > 0 or s > 0:
                snapshot[key] = {"catches": c, "active_secs": s}
        return snapshot

    def note_last_catch(
        self,
        fish_name: str | None = None,
        *,
        rarity: str | None = None,
        is_radiant: bool = False,
        cast_no: int | None = None,
        caught_at: datetime | None = None,
    ) -> None:
        """Record metadata for the most recent catch event (used by live HUD overlay)."""
        cur_dt = self._rollover_if_needed(caught_at)
        cur_dt = self._advance_hourly_time(cur_dt)
        clean_name = str(fish_name or "").strip()[:24]
        resolved = resolve_fish_rarity(clean_name or None, rarity) or "normal"
        effective_cast_no = (
            max(0, int(cast_no) - self._offset_casts)
            if cast_no is not None
            else max(self.casts, self.catches)
        )
        self.last_catch = {
            "time": cur_dt.isoformat(timespec="seconds"),
            "name": clean_name,
            "rarity": resolved,
            "radiant": bool(is_radiant),
            "cast_no": effective_cast_no,
        }

    def _elapsed_secs(self) -> int:
        return max(1, int(round(self._clock() - self._start_clock)))

    def bind_account_key(self, account_key: str | None) -> bool:
        """Bind a detected `CN:<uid>` key before the first ledger flush."""
        if not is_multi_account_stats_enabled(self.root):
            return False
        normalized = normalize_account_key(account_key)
        if normalized == "default" or self.account_key != "default" or self._flushed_once:
            return False
        self.account_key = normalized
        try_migrate_legacy_default_ledger(normalized, root=self.root)
        return True

    def try_detect_account(
        self,
        runtime: _UidOcrRuntime,
        frame: Frame | None = None,
    ) -> str:
        """Best-effort UID detection from bottom-right HUD before the first flush."""
        if not is_multi_account_stats_enabled(self.root):
            return self.account_key
        if self.account_key == "default" and not self._flushed_once:
            raw_detected = detect_account_key(runtime, frame=frame, root=self.root)
            detected = self._account_resolver.resolve(raw_detected)
            if detected:
                self.bind_account_key(detected)
        return self.account_key

    def note_new_catch(self) -> None:
        """Record one newly discovered species catch in the current game day."""
        self._rollover_if_needed()
        self.new_catches += 1

    def note_catch_radiant(self, fish_name: str | None = None) -> None:
        """Record one radiant (`焕彩`) catch, optionally attributed to `fish_name`."""
        self._rollover_if_needed()
        self.radiant_catches += 1
        if fish_name:
            self.radiant_fish[fish_name] += 1

    def note_catch_rarity(
        self,
        fish_name: str | None = None,
        observed_rarity: str | None = None,
    ) -> str | None:
        """Record rarity for one caught fish (supports both known species and future unseen species)."""
        self._rollover_if_needed()
        resolved = resolve_fish_rarity(fish_name, observed_rarity)
        if resolved == "gold":
            self.gold_rarity_catches += 1
            if fish_name:
                self.fish_rarity[fish_name] = "gold"
                self._day_fish_rarity[fish_name] = "gold"
        elif resolved == "purple":
            self.purple_catches += 1
            if fish_name and self.fish_rarity.get(fish_name) != "gold":
                self.fish_rarity[fish_name] = "purple"
            if fish_name and self._day_fish_rarity.get(fish_name) != "gold":
                self._day_fish_rarity[fish_name] = "purple"
        return resolved

    def _has_new_sync_delta(
        self,
        *,
        casts: int | None = None,
        catches: int | None = None,
        gold_catches: int | None = None,
        new_catches: int | None = None,
        eats: int | None = None,
        escaped: int | None = None,
        timeouts: int | None = None,
        fish: Counter[str] | dict[str, int] | None = None,
    ) -> bool:
        if casts is not None and int(casts) > self._offset_casts + self.casts:
            return True
        if catches is not None and int(catches) > self._offset_catches + self.catches:
            return True
        if gold_catches is not None and int(gold_catches) > self._offset_gold_catches + self.gold_catches:
            return True
        if new_catches is not None and int(new_catches) > self._offset_new_catches + self.new_catches:
            return True
        if eats is not None and int(eats) > self._offset_eats + self.eats:
            return True
        if escaped is not None and int(escaped) > self._offset_escaped + self.escaped:
            return True
        if timeouts is not None and int(timeouts) > self._offset_timeouts + self.timeouts:
            return True
        if fish is not None:
            for k, v in fish.items():
                name = str(k)
                if int(v) > self._offset_fish.get(name, 0) + self.fish.get(name, 0):
                    return True
        return False

    def _apply_sync(
        self,
        *,
        casts: int | None = None,
        catches: int | None = None,
        gold_catches: int | None = None,
        new_catches: int | None = None,
        eats: int | None = None,
        escaped: int | None = None,
        timeouts: int | None = None,
        fish: Counter[str] | dict[str, int] | None = None,
        meta: Mapping[str, Any] | None = None,
        now_dt: datetime | None = None,
    ) -> None:
        if casts is not None:
            self.casts = max(0, int(casts) - self._offset_casts)
        if catches is not None:
            updated_catches = max(0, int(catches) - self._offset_catches)
            delta_catches = updated_catches - self.catches
            self.catches = updated_catches
            if delta_catches > 0:
                cur_dt = self._advance_hourly_time(now_dt)
                self._hourly_catches[f"{cur_dt.hour:02d}"] += delta_catches
        if gold_catches is not None:
            self.gold_catches = max(0, int(gold_catches) - self._offset_gold_catches)
        if new_catches is not None:
            self.new_catches = max(0, int(new_catches) - self._offset_new_catches)
        if eats is not None:
            self.eats = max(0, int(eats) - self._offset_eats)
        if escaped is not None:
            self.escaped = max(0, int(escaped) - self._offset_escaped)
        if timeouts is not None:
            self.timeouts = max(0, int(timeouts) - self._offset_timeouts)
        if fish is not None:
            updated_fish: Counter[str] = Counter()
            for k, v in fish.items():
                name = str(k)
                delta = int(v) - self._offset_fish.get(name, 0)
                if delta > 0:
                    updated_fish[name] = delta
            self.fish = updated_fish
        if meta:
            self.meta.update(meta)

    def sync(
        self,
        *,
        casts: int | None = None,
        catches: int | None = None,
        gold_catches: int | None = None,
        new_catches: int | None = None,
        eats: int | None = None,
        escaped: int | None = None,
        timeouts: int | None = None,
        fish: Counter[str] | dict[str, int] | None = None,
        meta: Mapping[str, Any] | None = None,
    ) -> None:
        cur_dt = self._rollover_if_needed()
        self._apply_sync(
            casts=casts,
            catches=catches,
            gold_catches=gold_catches,
            new_catches=new_catches,
            eats=eats,
            escaped=escaped,
            timeouts=timeouts,
            fish=fish,
            meta=meta,
            now_dt=cur_dt,
        )

    def record_catch(
        self,
        fish_name: str | None,
        *,
        is_gold: bool = False,
        rarity: str | None = None,
        is_radiant: bool = False,
        is_new: bool = False,
        red_pauses: int = 0,
        casts: int | None = None,
        eats: int | None = None,
        timeouts: int | None = None,
        meta: Mapping[str, Any] | None = None,
    ) -> None:
        cur_dt = self._rollover_if_needed()
        cur_dt = self._advance_hourly_time(cur_dt)
        self.catches += 1
        self._hourly_catches[f"{cur_dt.hour:02d}"] += 1
        if is_gold:
            self.gold_catches += 1
        if is_new:
            self.new_catches += 1
        if is_radiant:
            self.note_catch_radiant(fish_name)
        if red_pauses > 0:
            self.red_pauses += int(red_pauses)
        if fish_name:
            self.fish[fish_name] += 1
        resolved_rarity = self.note_catch_rarity(fish_name, rarity)
        self._apply_sync(casts=casts, eats=eats, timeouts=timeouts, meta=meta, now_dt=cur_dt)
        self.note_last_catch(
            fish_name,
            rarity=resolved_rarity,
            is_radiant=is_radiant,
            caught_at=cur_dt,
        )
        self.flush(force=True)

    def upgrade_recent_catch(
        self,
        fish_name: str | None,
        *,
        is_radiant: bool = False,
        is_new: bool = False,
    ) -> bool:
        """Annotate a just-recorded toast catch when its radiant/new dialogue arrives."""
        if not is_radiant and not is_new:
            return False
        clean_name = str(fish_name or "").strip()[:24]
        changed = False
        if is_radiant:
            self.radiant_catches += 1
            if clean_name:
                self.radiant_fish[clean_name] += 1
            if self.last_catch is not None and (not clean_name or self.last_catch.get("name") == clean_name):
                self.last_catch["radiant"] = True
            changed = True
        if is_new:
            self.new_catches += 1
            changed = True
        if changed:
            self._flush_current(force=True, advance_hourly=False)
        return changed

    def _ledger_meta(self) -> dict[str, Any]:
        # Action diagnostics can change during a session. The host identity
        # belongs to the tracker and must survive every ledger update.
        details = _sanitize_meta(self.meta)
        details.pop("maa_run_id", None)
        details.pop("maa_task_id", None)
        return {
            "maa_run_id": self._run_id,
            "maa_task_id": self._native_id,
            **details,
        }

    def _flush_current(
        self,
        *,
        force: bool = False,
        status: str = "running",
        stop_reason: str = "",
        ended_at: str | None = None,
        duration_secs: int | None = None,
        advance_hourly: bool = True,
    ) -> bool:
        if self.casts <= 0 and self.catches <= 0 and not self._flushed_once:
            return False
        now_m = time.monotonic()
        if not force and (now_m - self._last_flush_mono) < self.min_flush_interval_s:
            return False
        if advance_hourly:
            self._advance_hourly_time()
        ok = try_upsert_fishing_session(
            session_id=self.session_id,
            mode=self.mode,
            started_at=self.started_at,
            day_key=self.day_key,
            casts=self.casts,
            catches=self.catches,
            gold_catches=self.gold_catches,
            purple_catches=self.purple_catches,
            gold_rarity_catches=self.gold_rarity_catches,
            radiant_catches=self.radiant_catches,
            new_catches=self.new_catches,
            eats=self.eats,
            escaped=self.escaped,
            timeouts=self.timeouts,
            red_pauses=self.red_pauses,
            duration_secs=self._elapsed_secs() if duration_secs is None else max(1, int(duration_secs)),
            status=status,
            stop_reason=stop_reason,
            record_harvest=self.record_harvest,
            fish=self.fish,
            fish_rarity=self._day_fish_rarity,
            radiant_fish=self.radiant_fish,
            hourly=self._build_hourly_snapshot(),
            last_catch=self.last_catch,
            meta=self._ledger_meta(),
            app_version=self.app_version,
            ended_at=ended_at,
            root=self.root,
            account_key=self.account_key,
        )
        if ok:
            self._last_flush_mono = now_m
            self._flushed_once = True
        return ok

    def flush(self, *, force: bool = False, status: str = "running", stop_reason: str = "", ended_at: str | None = None) -> bool:
        if status == "running":
            self._rollover_if_needed()
            if self._rollover_blocked:
                return False
        return self._flush_current(
            force=force,
            status=status,
            stop_reason=stop_reason,
            ended_at=ended_at,
        )

    def finish(
        self,
        *,
        status: str = "completed",
        stop_reason: str = "",
        casts: int | None = None,
        catches: int | None = None,
        gold_catches: int | None = None,
        eats: int | None = None,
        escaped: int | None = None,
        timeouts: int | None = None,
        fish: Counter[str] | dict[str, int] | None = None,
        meta: Mapping[str, Any] | None = None,
    ) -> bool:
        if self._finished:
            return False
        self._finished = True
        now_dt = server_now(self._now_dt())
        cur_day = server_day_key(now_dt)
        has_new = self._has_new_sync_delta(
            casts=casts,
            catches=catches,
            gold_catches=gold_catches,
            eats=eats,
            escaped=escaped,
            timeouts=timeouts,
            fish=fish,
        )
        if cur_day > self.day_key and stop_reason != "跨日切换" and has_new:
            now_dt = self._rollover_if_needed(now_dt)
            if self._rollover_blocked:
                return False
            cur_day = self.day_key

        if cur_day > self.day_key:
            # Closing a prior game day after 06:00 with no new catches/casts:
            # cap active duration and ended_at at the 06:00 boundary so the
            # previous day's hourly buckets never leak into the new game day.
            prev_dt = self._last_hourly_dt
            prev_day_end = next_daily_reset(prev_dt)
            cur_clock = self._clock()
            delta_active = max(0.0, cur_clock - self._last_hourly_clock)
            wall_total = (now_dt - prev_dt).total_seconds()
            if delta_active > 0.0 and wall_total > 0.0:
                pre_wall = max(0.0, (prev_day_end - prev_dt).total_seconds())
                pre_active = min(delta_active, delta_active * (pre_wall / wall_total))
            else:
                pre_active = 0.0
            if pre_active > 0.0:
                self._add_hourly_active_span(self._hourly_active_secs, prev_dt, prev_day_end, pre_active)
            duration_secs = max(1, int(round((self._last_hourly_clock + pre_active) - self._start_clock)))
            self._apply_sync(
                casts=casts,
                catches=catches,
                gold_catches=gold_catches,
                eats=eats,
                escaped=escaped,
                timeouts=timeouts,
                fish=fish,
                meta=meta,
                now_dt=prev_day_end,
            )
            return self._flush_current(
                force=True,
                status=status,
                stop_reason=stop_reason,
                ended_at=prev_day_end.isoformat(timespec="seconds"),
                duration_secs=duration_secs,
                advance_hourly=False,
            )

        self._apply_sync(
            casts=casts,
            catches=catches,
            gold_catches=gold_catches,
            eats=eats,
            escaped=escaped,
            timeouts=timeouts,
            fish=fish,
            meta=meta,
            now_dt=now_dt,
        )
        self._advance_hourly_time(now_dt)
        return self._flush_current(
            force=True,
            status=status,
            stop_reason=stop_reason,
            ended_at=now_dt.isoformat(timespec="seconds"),
            advance_hourly=False,
        )
