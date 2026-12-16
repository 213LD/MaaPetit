"""Local 06:00-game-day resident harvest statistics ledger (赶海 / 捕虫) for 《星布谷地》(Petit Planet).

Registration-free module safe to import from resident assist (`daily/exploration.py`).

Design mirrors `fishing_stats.py`:
- Game-day partitioned at 06:00 local server time (`daily.clock.server_day_key`).
- Multi-account isolation under `config/harvest_stats/CN/<uid>.json` (with
  `default.json` fallback and automatic legacy migration when a UID is detected).
- Cross-process OS file locking (`msvcrt.locking` / `fcntl.flock`) + atomic JSON
  writes (`file_io.write_json`) so the Tauri desktop backend can safely read live
  progress while resident assist is running.
- Separate per-kind ledgers (`kinds.shore` for 赶海 and `kinds.insect` for 捕虫)
  so daily reports, calendars, species tables, and clearing remain clean per kind.
"""
from __future__ import annotations

from collections import Counter
from collections.abc import Callable, Mapping
from contextlib import contextmanager
from datetime import datetime, timedelta
import os
from pathlib import Path
import time
from typing import Any
from uuid import uuid4

from maapetit.agent.creature_catalog import (
    HARVEST_KINDS,
    HarvestKind,
    resolve_creature_rarity,
)
from maapetit.agent.daily.clock import server_day_key, server_now
from maapetit.agent.file_io import read_json, write_json
from maapetit.agent.fish_rarity import RARE_TIERS
from maapetit.agent.fishing_stats import (
    ResidentAccountResolver,
    _UidOcrRuntime,
    detect_account_key,
    is_multi_account_stats_enabled,
    normalize_account_key,
)
from maapetit.agent.img_types import Frame
from maapetit.agent.runtime_paths import data_directory
from maapetit.paths import app_root

ROOT = app_root()
SCHEMA_VERSION = 1
MAX_DAYS = 400
MAX_SESSIONS_PER_DAY = 200
VALID_KINDS: tuple[HarvestKind, ...] = HARVEST_KINDS
STALE_RUNNING_GRACE_SECS = 600


def harvest_stats_dir(root: Path | None = None) -> Path:
    base = Path(root) if root is not None else data_directory(ROOT)
    return base / "config" / "harvest_stats"


def harvest_stats_path(root: Path | None = None, account_key: str = "default") -> Path:
    base = harvest_stats_dir(root)
    normalized = normalize_account_key(account_key)
    if normalized.startswith("CN:"):
        return base / "CN" / f"{normalized[3:]}.json"
    return base / "default.json"


@contextmanager
def _harvest_stats_lock(root: Path | None = None):
    lock_path = harvest_stats_dir(root) / "store.lock"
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


def _empty_kind_totals() -> dict[str, Any]:
    return {
        "first_recorded_at": None,
        "active_days": 0,
        "total_sessions": 0,
        "completed_sessions": 0,
        "total_catches": 0,
        "total_gold_rarity_catches": 0,
        "total_purple_catches": 0,
        "total_radiant_catches": 0,
        "total_new_catches": 0,
        "total_unidentified_catches": 0,
        "total_duration_secs": 0,
        "best_catches_per_hour": 0.0,
        "species": {},
    }


def _blank_kind_ledger() -> dict[str, Any]:
    return {
        "totals": _empty_kind_totals(),
        "days": {},
    }


def _blank_ledger(account_key: str = "default") -> dict[str, Any]:
    return {
        "schema_version": SCHEMA_VERSION,
        "scope": "harvest_stats",
        "account_key": account_key,
        "updated_at": None,
        "kinds": {
            "shore": _blank_kind_ledger(),
            "insect": _blank_kind_ledger(),
        },
    }


def _sanitize_species_map(species: dict[str, int] | Counter[str] | None) -> dict[str, int]:
    cleaned: dict[str, int] = {}
    if not isinstance(species, dict):
        return cleaned
    for raw_name, raw_qty in species.items():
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


def _sanitize_species_rarity(species_rarity: dict[str, str] | None) -> dict[str, str]:
    cleaned: dict[str, str] = {}
    if not isinstance(species_rarity, dict):
        return cleaned
    for raw_name, raw_rarity in species_rarity.items():
        name = str(raw_name or "").strip()
        if not name or len(name) > 24:
            continue
        resolved = resolve_creature_rarity(name, str(raw_rarity or ""))
        if resolved in RARE_TIERS:
            cleaned[name] = resolved
    return cleaned


def _merge_rare_species_map(
    species_map: dict[str, int],
    recorded_rarity: dict[str, str] | None = None,
) -> tuple[dict[str, str], int, int]:
    rarity_map = _sanitize_species_rarity(recorded_rarity)
    purple_named = 0
    gold_named = 0
    for sname, qty in species_map.items():
        resolved = resolve_creature_rarity(sname, rarity_map.get(sname))
        if resolved == "gold":
            rarity_map[sname] = "gold"
            gold_named += qty
        elif resolved == "purple":
            rarity_map[sname] = "purple"
            purple_named += qty
        else:
            rarity_map.pop(sname, None)
    return rarity_map, purple_named, gold_named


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
    resolved = resolve_creature_rarity(name or None, raw_rarity or None) or "normal"
    if resolved not in ("gold", "purple", "normal"):
        resolved = "normal"
    return {
        "time": caught_at,
        "name": name,
        "rarity": resolved,
        "radiant": bool(last_catch.get("radiant")),
        "is_new": bool(last_catch.get("is_new")),
    }


def _recompute_day(day_doc: dict[str, Any]) -> dict[str, Any]:
    sessions = day_doc.get("sessions")
    if not isinstance(sessions, list):
        sessions = []
    if len(sessions) > MAX_SESSIONS_PER_DAY:
        sessions = sessions[-MAX_SESSIONS_PER_DAY:]

    merged_species: dict[str, int] = {}
    merged_species_rarity: dict[str, str] = {}
    merged_radiant_species: dict[str, int] = {}
    merged_hourly: dict[str, dict[str, int]] = {}
    latest_catch: dict[str, Any] | None = None
    total_catches = 0
    total_purple = 0
    total_gold_rarity = 0
    total_radiant = 0
    total_new = 0
    total_unid = 0
    total_duration = 0
    completed_sessions = 0

    for entry in sessions:
        if not isinstance(entry, dict):
            continue
        catches = max(0, int(entry.get("catches") or 0))
        new_c = max(0, int(entry.get("new_catches") or 0))
        duration = max(0, int(entry.get("duration_secs") or 0))
        status = str(entry.get("status") or "completed")

        species_map = _sanitize_species_map(entry.get("species"))
        radiant_map = _sanitize_species_map(entry.get("radiant_species"))
        species_rarity, named_purple, named_gold_rarity = _merge_rare_species_map(
            species_map,
            entry.get("species_rarity"),
        )
        purple = max(named_purple, max(0, int(entry.get("purple_catches") or 0)))
        gold_rarity = max(named_gold_rarity, max(0, int(entry.get("gold_rarity_catches") or 0)))
        radiant = max(sum(radiant_map.values()), max(0, int(entry.get("radiant_catches") or 0)))
        named_total = sum(species_map.values())
        unid = max(0, catches - named_total)

        entry["species"] = species_map
        entry["purple_catches"] = purple
        entry["gold_rarity_catches"] = gold_rarity
        entry["radiant_catches"] = radiant
        entry["unidentified_catches"] = unid
        if radiant_map:
            entry["radiant_species"] = radiant_map
        else:
            entry.pop("radiant_species", None)
        if species_rarity:
            entry["species_rarity"] = species_rarity
        else:
            entry.pop("species_rarity", None)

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

        for sname, qty in species_map.items():
            merged_species[sname] = merged_species.get(sname, 0) + qty
        for sname, qty in radiant_map.items():
            merged_radiant_species[sname] = merged_radiant_species.get(sname, 0) + qty
        for sname, rarity in species_rarity.items():
            if rarity == "gold" or sname not in merged_species_rarity:
                merged_species_rarity[sname] = rarity

        total_catches += catches
        total_purple += purple
        total_gold_rarity += gold_rarity
        total_radiant += radiant
        total_new += new_c
        total_unid += unid
        total_duration += duration
        if status == "completed":
            completed_sessions += 1

    summary = {
        "sessions": len(sessions),
        "completed_sessions": completed_sessions,
        "catches": total_catches,
        "purple_catches": total_purple,
        "gold_rarity_catches": total_gold_rarity,
        "radiant_catches": total_radiant,
        "new_catches": total_new,
        "unidentified_catches": total_unid,
        "duration_secs": total_duration,
    }
    res: dict[str, Any] = {
        "summary": summary,
        "species": merged_species,
        "sessions": sessions,
    }
    if merged_species_rarity:
        res["species_rarity"] = merged_species_rarity
    if merged_radiant_species:
        res["radiant_species"] = merged_radiant_species
    if merged_hourly:
        res["hourly"] = merged_hourly
    if latest_catch is not None:
        res["last_catch"] = latest_catch
    return res


def _recompute_kind_totals(days: dict[str, dict[str, Any]]) -> dict[str, Any]:
    totals = _empty_kind_totals()
    species_stats: dict[str, dict[str, Any]] = {}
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

            catches = max(0, int(entry.get("catches") or 0))
            entry_species = _sanitize_species_map(entry.get("species"))
            entry_rarity, named_purple, named_gold_rarity = _merge_rare_species_map(
                entry_species,
                entry.get("species_rarity"),
            )
            purple = max(named_purple, max(0, int(entry.get("purple_catches") or 0)))
            gold_rarity = max(named_gold_rarity, max(0, int(entry.get("gold_rarity_catches") or 0)))
            entry_radiant = _sanitize_species_map(entry.get("radiant_species"))
            radiant = max(sum(entry_radiant.values()), max(0, int(entry.get("radiant_catches") or 0)))
            new_c = max(0, int(entry.get("new_catches") or 0))
            unid = max(0, int(entry.get("unidentified_catches") or 0))
            duration = max(0, int(entry.get("duration_secs") or 0))
            status = str(entry.get("status") or "completed")

            totals["total_sessions"] += 1
            if status == "completed":
                totals["completed_sessions"] += 1
            totals["total_catches"] += catches
            totals["total_purple_catches"] += purple
            totals["total_gold_rarity_catches"] += gold_rarity
            totals["total_radiant_catches"] += radiant
            totals["total_new_catches"] += new_c
            totals["total_unidentified_catches"] += unid
            totals["total_duration_secs"] += duration

            if duration >= 180 and catches >= 3:
                cph = round(catches / (duration / 3600.0), 1)
                if cph > best_cph:
                    best_cph = cph

            stamp = entry.get("ended_at") or entry.get("updated_at") or started
            for sname, qty in entry_species.items():
                srec = species_stats.setdefault(sname, {"count": 0, "last_caught_at": None})
                srec["count"] += qty
                resolved = entry_rarity.get(sname) or resolve_creature_rarity(sname)
                if resolved == "gold" or (resolved == "purple" and srec.get("rarity") != "gold"):
                    srec["rarity"] = resolved
                if isinstance(stamp, str) and (srec["last_caught_at"] is None or stamp > srec["last_caught_at"]):
                    srec["last_caught_at"] = stamp
            for sname, rqty in entry_radiant.items():
                srec = species_stats.setdefault(sname, {"count": 0, "last_caught_at": None})
                srec["radiant_count"] = int(srec.get("radiant_count") or 0) + rqty
                resolved = entry_rarity.get(sname) or resolve_creature_rarity(sname)
                if resolved == "gold" or (resolved == "purple" and srec.get("rarity") != "gold"):
                    srec["rarity"] = resolved

    totals["first_recorded_at"] = first_at
    totals["active_days"] = active_days
    totals["best_catches_per_hour"] = best_cph
    totals["species"] = species_stats
    return totals


def _reconcile_running_sessions(
    days: dict[str, dict[str, Any]],
    *,
    active_session_key: tuple[str, str] | None = None,
) -> set[str]:
    """Mark abandoned `running` sessions from prior runs as `interrupted`."""
    touched: set[str] = set()
    for day_key, day_doc in days.items():
        if not isinstance(day_doc, dict):
            continue
        sessions = day_doc.get("sessions")
        if not isinstance(sessions, list):
            continue
        for entry in sessions:
            if not isinstance(entry, dict):
                continue
            if entry.get("status") != "running":
                continue
            sid = str(entry.get("session_id") or "")
            if active_session_key is not None and (day_key, sid) == active_session_key:
                continue
            entry["status"] = "interrupted"
            if not entry.get("stop_reason"):
                entry["stop_reason"] = "异常中断"
            if not entry.get("ended_at"):
                entry["ended_at"] = entry.get("updated_at") or entry.get("started_at")
            touched.add(day_key)
    return touched


def _ensure_ledger_shape(doc: Any, account_key: str) -> dict[str, Any]:
    if not isinstance(doc, dict) or doc.get("schema_version") != SCHEMA_VERSION:
        return _blank_ledger(account_key)
    doc["account_key"] = account_key
    kinds = doc.get("kinds")
    if not isinstance(kinds, dict):
        kinds = {}
        doc["kinds"] = kinds
    for kind in VALID_KINDS:
        kdoc = kinds.get(kind)
        if not isinstance(kdoc, dict):
            kinds[kind] = _blank_kind_ledger()
        else:
            if not isinstance(kdoc.get("days"), dict):
                kdoc["days"] = {}
            if not isinstance(kdoc.get("totals"), dict):
                kdoc["totals"] = _empty_kind_totals()
    return doc


def _merge_kind_ledgers(dst_kind: dict[str, Any], src_kind: dict[str, Any]) -> None:
    dst_days = dst_kind.setdefault("days", {})
    src_days = src_kind.get("days")
    if not isinstance(src_days, dict):
        return
    for day_key, src_day in src_days.items():
        if not isinstance(src_day, dict):
            continue
        src_sessions = src_day.get("sessions")
        if not isinstance(src_sessions, list) or not src_sessions:
            continue
        dst_day = dst_days.get(day_key)
        if not isinstance(dst_day, dict):
            dst_day = {"summary": {}, "species": {}, "sessions": []}
        dst_sessions = list(dst_day.get("sessions") or [])
        existing_ids = {
            str(item.get("session_id") or "")
            for item in dst_sessions
            if isinstance(item, dict) and item.get("session_id")
        }
        for item in src_sessions:
            if not isinstance(item, dict):
                continue
            sid = str(item.get("session_id") or "")
            if sid and sid in existing_ids:
                continue
            dst_sessions.append(dict(item))
            if sid:
                existing_ids.add(sid)
        dst_day["sessions"] = dst_sessions
        dst_days[day_key] = _recompute_day(dst_day)
    if len(dst_days) > MAX_DAYS:
        for old_day in sorted(dst_days.keys())[:-MAX_DAYS]:
            del dst_days[old_day]
    dst_kind["totals"] = _recompute_kind_totals(dst_days)


def _migrate_legacy_default_locked(
    root: Path | None,
    account_key: str,
    now_iso: str,
) -> bool:
    """Fold `config/harvest_stats/default.json` into the first detected `CN:<uid>` ledger."""
    normalized = normalize_account_key(account_key)
    if not normalized.startswith("CN:"):
        return False
    default_path = harvest_stats_path(root, "default")
    if not default_path.is_file():
        return False
    cn_dir = harvest_stats_dir(root) / "CN"
    existing_cn = list(cn_dir.glob("*.json")) if cn_dir.is_dir() else []
    target_path = harvest_stats_path(root, normalized)
    # Only auto-migrate when there are no other CN accounts yet (or only this target exists).
    if any(p.resolve() != target_path.resolve() for p in existing_cn):
        return False
    legacy_doc = read_json(default_path, default=None)
    if not isinstance(legacy_doc, dict) or legacy_doc.get("schema_version") != SCHEMA_VERSION:
        return False
    legacy_kinds = legacy_doc.get("kinds")
    if not isinstance(legacy_kinds, dict):
        return False
    target_doc = _ensure_ledger_shape(read_json(target_path, default=None), normalized)
    for kind in VALID_KINDS:
        src_k = legacy_kinds.get(kind)
        if isinstance(src_k, dict):
            _merge_kind_ledgers(target_doc["kinds"][kind], src_k)
    target_doc["updated_at"] = now_iso
    write_json(target_path, target_doc)
    try:
        default_path.unlink()
    except OSError:
        pass
    return True


def try_migrate_legacy_default_harvest_ledger(
    account_key: str,
    *,
    root: Path | None = None,
) -> bool:
    try:
        now_iso = datetime.now().astimezone().isoformat(timespec="seconds")
        with _harvest_stats_lock(root):
            return _migrate_legacy_default_locked(root, account_key, now_iso)
    except Exception:
        return False


def upsert_harvest_session(
    *,
    kind: HarvestKind,
    session_id: str,
    started_at: str,
    day_key: str,
    catches: int = 0,
    purple_catches: int = 0,
    gold_rarity_catches: int = 0,
    radiant_catches: int = 0,
    new_catches: int = 0,
    duration_secs: int = 0,
    status: str = "completed",
    stop_reason: str = "",
    species: dict[str, int] | Counter[str] | None = None,
    species_rarity: dict[str, str] | None = None,
    radiant_species: dict[str, int] | Counter[str] | None = None,
    hourly: Mapping[str, Any] | None = None,
    last_catch: Mapping[str, Any] | None = None,
    meta: Mapping[str, Any] | None = None,
    ended_at: str | None = None,
    root: Path | None = None,
    account_key: str = "default",
) -> bool:
    if kind not in VALID_KINDS:
        return False
    normalized_account_key = normalize_account_key(account_key)
    path = harvest_stats_path(root, normalized_account_key)
    now_iso = datetime.now().astimezone().isoformat(timespec="seconds")

    species_map = _sanitize_species_map(species)
    radiant_map = _sanitize_species_map(radiant_species)
    merged_rarity, named_purple, named_gold = _merge_rare_species_map(
        species_map,
        species_rarity,
    )
    clean_catches = max(0, int(catches), sum(species_map.values()))
    clean_purple = max(named_purple, max(0, int(purple_catches)))
    clean_gold = max(named_gold, max(0, int(gold_rarity_catches)))
    clean_radiant = max(sum(radiant_map.values()), max(0, int(radiant_catches)))

    entry: dict[str, Any] = {
        "id": session_id,
        "session_id": session_id,
        "kind": kind,
        "mode": "assist",
        "started_at": started_at,
        "updated_at": now_iso,
        "ended_at": ended_at,
        "duration_secs": max(1, int(duration_secs)),
        "status": status,
        "stop_reason": str(stop_reason or "")[:80],
        "catches": clean_catches,
        "purple_catches": clean_purple,
        "gold_rarity_catches": clean_gold,
        "radiant_catches": clean_radiant,
        "new_catches": max(0, int(new_catches)),
        "unidentified_catches": max(0, clean_catches - sum(species_map.values())),
        "species": species_map,
    }
    if merged_rarity:
        entry["species_rarity"] = merged_rarity
    if radiant_map:
        entry["radiant_species"] = radiant_map
    clean_hourly = _sanitize_hourly(hourly)
    if clean_hourly:
        entry["hourly"] = clean_hourly
    clean_last_catch = _sanitize_last_catch(last_catch)
    if clean_last_catch is not None:
        entry["last_catch"] = clean_last_catch
    clean_meta = _sanitize_meta(meta)
    if clean_meta:
        entry["meta"] = clean_meta

    with _harvest_stats_lock(root):
        if normalized_account_key.startswith("CN:"):
            _migrate_legacy_default_locked(root, normalized_account_key, now_iso)
        doc = _ensure_ledger_shape(read_json(path, default=None), normalized_account_key)
        kind_doc = doc["kinds"][kind]
        days = kind_doc["days"]
        day_doc = days.get(day_key)
        if not isinstance(day_doc, dict):
            day_doc = {"summary": {}, "species": {}, "sessions": []}
        sessions = list(day_doc.get("sessions") or [])
        replaced = False
        for idx, existing in enumerate(sessions):
            if isinstance(existing, dict) and existing.get("session_id") == session_id:
                entry["id"] = existing.get("id") or entry["id"]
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
        kind_doc["totals"] = _recompute_kind_totals(days)
        doc["updated_at"] = now_iso
        write_json(path, doc)
    return True


def try_upsert_harvest_session(**kwargs: Any) -> bool:
    """Best-effort wrapper that never interrupts resident assist."""
    try:
        return upsert_harvest_session(**kwargs)
    except Exception:
        return False


class HarvestSessionTracker:
    """Incremental live tracker for one resident harvest kind (`shore` or `insect`)."""

    def __init__(
        self,
        kind: HarvestKind,
        *,
        meta: Mapping[str, Any] | None = None,
        root: Path | None = None,
        min_flush_interval_s: float = 2.0,
        clock: Callable[[], float] | None = None,
        now_dt: Callable[[], datetime] | None = None,
        account_key: str = "default",
    ) -> None:
        if kind not in VALID_KINDS:
            raise ValueError(f"Invalid harvest kind: {kind!r}")
        self.kind: HarvestKind = kind
        self.meta: dict[str, Any] = dict(meta or {})
        self.root = root
        self.account_key = (
            normalize_account_key(account_key)
            if is_multi_account_stats_enabled(self.root)
            else "default"
        )
        self._account_resolver = ResidentAccountResolver(root=self.root)
        if self.account_key != "default":
            self._account_resolver.confirmed_key = self.account_key
        self.min_flush_interval_s = max(0.0, float(min_flush_interval_s))
        self._clock = clock if clock is not None else time.monotonic
        self._now_dt_fn = now_dt if now_dt is not None else server_now

        cur_dt = server_now(self._now_dt_fn())
        self.day_key = server_day_key(cur_dt)
        self.started_at = cur_dt.isoformat(timespec="seconds")
        self.session_id = f"{self.kind}-{uuid4().hex[:10]}"
        self._start_clock = self._clock()
        self._last_hourly_clock = self._start_clock
        self._last_hourly_dt = cur_dt
        self._last_flush_mono = 0.0
        self._flushed_once = False
        self._finished = False

        self.catches = 0
        self.purple_catches = 0
        self.gold_rarity_catches = 0
        self.radiant_catches = 0
        self.new_catches = 0
        self.species: Counter[str] = Counter()
        self.species_rarity: dict[str, str] = {}
        self.radiant_species: Counter[str] = Counter()
        self._hourly_catches: Counter[str] = Counter()
        self._hourly_active_secs: dict[str, float] = {}
        self.last_catch: dict[str, Any] | None = None

    def _now_dt(self) -> datetime:
        return server_now(self._now_dt_fn())

    def _advance_hourly_time(self, now_dt: datetime | None = None) -> datetime:
        cur_dt = server_now(now_dt if now_dt is not None else self._now_dt())
        cur_clock = self._clock()
        delta_active = max(0.0, cur_clock - self._last_hourly_clock)
        prev_dt = self._last_hourly_dt
        self._last_hourly_clock = cur_clock
        self._last_hourly_dt = cur_dt
        if delta_active <= 0.0:
            return cur_dt
        if (
            prev_dt.year == cur_dt.year
            and prev_dt.month == cur_dt.month
            and prev_dt.day == cur_dt.day
            and prev_dt.hour == cur_dt.hour
        ):
            key = f"{cur_dt.hour:02d}"
            self._hourly_active_secs[key] = self._hourly_active_secs.get(key, 0.0) + delta_active
            return cur_dt
        wall_total = (cur_dt - prev_dt).total_seconds()
        if wall_total <= 0.0:
            key = f"{cur_dt.hour:02d}"
            self._hourly_active_secs[key] = self._hourly_active_secs.get(key, 0.0) + delta_active
            return cur_dt
        cursor = prev_dt
        segments: list[tuple[str, float]] = []
        while cursor < cur_dt and len(segments) < 26:
            next_hour = cursor.replace(minute=0, second=0, microsecond=0) + timedelta(hours=1)
            seg_end = cur_dt if cur_dt < next_hour else next_hour
            seg_wall = max(0.0, (seg_end - cursor).total_seconds())
            if seg_wall > 0.0:
                segments.append((f"{cursor.hour:02d}", seg_wall))
            cursor = seg_end
        seg_sum = sum(w for _, w in segments)
        if seg_sum <= 0.0:
            key = f"{cur_dt.hour:02d}"
            self._hourly_active_secs[key] = self._hourly_active_secs.get(key, 0.0) + delta_active
        else:
            for key, seg_wall in segments:
                self._hourly_active_secs[key] = self._hourly_active_secs.get(key, 0.0) + delta_active * (
                    seg_wall / seg_sum
                )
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

    def _elapsed_secs(self) -> int:
        return max(1, int(round(self._clock() - self._start_clock)))

    def bind_account_key(self, account_key: str | None) -> bool:
        if not is_multi_account_stats_enabled(self.root):
            return False
        normalized = normalize_account_key(account_key)
        if normalized == "default" or self.account_key != "default" or self._flushed_once:
            return False
        self.account_key = normalized
        self._account_resolver.confirmed_key = normalized
        try_migrate_legacy_default_harvest_ledger(normalized, root=self.root)
        return True

    def try_detect_account(
        self,
        runtime: _UidOcrRuntime,
        frame: Frame | None = None,
        *,
        resolver: ResidentAccountResolver | None = None,
    ) -> str:
        if not is_multi_account_stats_enabled(self.root):
            return self.account_key
        if self.account_key == "default" and not self._flushed_once:
            active_resolver = resolver if resolver is not None else self._account_resolver
            raw_detected = detect_account_key(runtime, frame=frame, root=self.root)
            detected = active_resolver.resolve(raw_detected)
            if detected:
                self.bind_account_key(detected)
        return self.account_key

    def record_catch(
        self,
        species_name: str | None,
        *,
        rarity: str | None = None,
        is_radiant: bool = False,
        is_new: bool = False,
        meta: Mapping[str, Any] | None = None,
    ) -> None:
        cur_dt = self._advance_hourly_time()
        clean_name = str(species_name or "").strip()[:24]
        self.catches += 1
        self._hourly_catches[f"{cur_dt.hour:02d}"] += 1
        if is_new:
            self.new_catches += 1
        if is_radiant:
            self.radiant_catches += 1
            if clean_name:
                self.radiant_species[clean_name] += 1
        if clean_name:
            self.species[clean_name] += 1
        resolved = resolve_creature_rarity(clean_name or None, rarity) or "normal"
        if resolved == "gold":
            self.gold_rarity_catches += 1
            if clean_name:
                self.species_rarity[clean_name] = "gold"
        elif resolved == "purple":
            self.purple_catches += 1
            if clean_name and self.species_rarity.get(clean_name) != "gold":
                self.species_rarity[clean_name] = "purple"
        if meta:
            self.meta.update(meta)
        self.last_catch = {
            "time": cur_dt.isoformat(timespec="seconds"),
            "name": clean_name,
            "rarity": resolved,
            "radiant": bool(is_radiant),
            "is_new": bool(is_new),
        }
        self.flush(force=True)

    def upgrade_recent_catch(
        self,
        species_name: str | None,
        *,
        is_radiant: bool = False,
        is_new: bool = False,
    ) -> bool:
        """Annotate a just-recorded toast catch when its radiant/new dialogue arrives."""
        if not is_radiant and not is_new:
            return False
        clean_name = str(species_name or "").strip()[:24]
        changed = False
        if is_radiant:
            self.radiant_catches += 1
            if clean_name:
                self.radiant_species[clean_name] += 1
            if self.last_catch is not None and (not clean_name or self.last_catch.get("name") == clean_name):
                self.last_catch["radiant"] = True
            changed = True
        if is_new:
            self.new_catches += 1
            if self.last_catch is not None and (not clean_name or self.last_catch.get("name") == clean_name):
                self.last_catch["is_new"] = True
            changed = True
        if changed:
            self.flush(force=True)
        return changed

    def flush(
        self,
        *,
        force: bool = False,
        status: str = "running",
        stop_reason: str = "",
        ended_at: str | None = None,
    ) -> bool:
        if self.catches <= 0 and not self._flushed_once:
            return False
        now_m = time.monotonic()
        if not force and (now_m - self._last_flush_mono) < self.min_flush_interval_s:
            return False
        self._advance_hourly_time()
        ok = try_upsert_harvest_session(
            kind=self.kind,
            session_id=self.session_id,
            started_at=self.started_at,
            day_key=self.day_key,
            catches=self.catches,
            purple_catches=self.purple_catches,
            gold_rarity_catches=self.gold_rarity_catches,
            radiant_catches=self.radiant_catches,
            new_catches=self.new_catches,
            duration_secs=self._elapsed_secs(),
            status=status,
            stop_reason=stop_reason,
            species=self.species,
            species_rarity=self.species_rarity,
            radiant_species=self.radiant_species,
            hourly=self._build_hourly_snapshot(),
            last_catch=self.last_catch,
            meta=self.meta,
            ended_at=ended_at,
            root=self.root,
            account_key=self.account_key,
        )
        if ok:
            self._last_flush_mono = now_m
            self._flushed_once = True
        return ok

    def finish(
        self,
        *,
        status: str = "completed",
        stop_reason: str = "",
        meta: Mapping[str, Any] | None = None,
    ) -> bool:
        if self._finished:
            return False
        self._finished = True
        if meta:
            self.meta.update(meta)
        ended_iso = datetime.now().astimezone().isoformat(timespec="seconds")
        return self.flush(force=True, status=status, stop_reason=stop_reason, ended_at=ended_iso)
