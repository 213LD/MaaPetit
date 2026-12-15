"""Bounded, action-scoped model-inference timing collection.

This module deliberately lives below the model classes.  ORT sessions, cv2
fallback wrappers and the high-level Runtime OCR call record an attempt here;
callers do not have to add per-model timing code.
"""
from __future__ import annotations

import asyncio
import atexit
from collections import OrderedDict
from collections.abc import Callable, Generator
from contextlib import contextmanager
from contextvars import ContextVar
import logging
import os
import random
import threading
import time
from typing import Any, TypeVar

_R = TypeVar("_R")

SAMPLE_CAP = 512
_STATUSES = frozenset({"success", "error", "cancelled"})
_LOG = logging.getLogger(__name__)


def _read_enabled() -> bool:
    raw = os.environ.get("MAAPETIT_MODEL_METRICS", "").strip().lower()
    return raw not in {"0", "false", "off", "no"}


_ENABLED = _read_enabled()


class _Bucket:
    __slots__ = (
        "samples",
        "attempts",
        "success",
        "errors",
        "cancelled",
        "abandoned",
        "ok_total_s",
        "cold",
    )

    def __init__(self) -> None:
        self.samples: list[float] = []
        self.attempts = 0
        self.success = 0
        self.errors = 0
        self.cancelled = 0
        self.abandoned = 0
        self.ok_total_s = 0.0
        self.cold = 0


class _Attempt:
    """One started inference; its terminal state can be set exactly once."""

    __slots__ = ("metrics", "key", "started", "token", "finished")

    def __init__(self, metrics: "ModelMetrics", key: tuple[str, str], started: float, token: int) -> None:
        self.metrics = metrics
        self.key = key
        self.started = started
        self.token = token
        self.finished = False

    def finish(self, status: str) -> None:
        self.metrics._finish(self, status)


class ModelMetrics:
    """Thread-safe per-action collection of bounded model latency samples."""

    def __init__(
        self,
        *,
        rng: random.Random | None = None,
        max_buckets: int | None = None,
    ) -> None:
        self._lock = threading.Lock()
        self._buckets: OrderedDict[tuple[str, str], _Bucket] = OrderedDict()
        self._inflight: dict[int, _Attempt] = {}
        self._next_token = 0
        self._closed = False
        self._rng = rng
        self._max_buckets = max_buckets if max_buckets and max_buckets > 0 else None

    @property
    def closed(self) -> bool:
        return self._closed

    def begin(self, model_id: str, backend: str, *, cold: bool = False) -> _Attempt | None:
        started = time.perf_counter()
        with self._lock:
            if self._closed:
                return None
            key = (model_id, backend)
            bucket = self._buckets.get(key)
            if bucket is None:
                if self._max_buckets is not None and len(self._buckets) >= self._max_buckets:
                    self._buckets.popitem(last=False)
                bucket = _Bucket()
                self._buckets[key] = bucket
            else:
                self._buckets.move_to_end(key)
            bucket.attempts += 1
            if cold:
                bucket.cold += 1
            self._next_token += 1
            attempt = _Attempt(self, key, started, self._next_token)
            self._inflight[attempt.token] = attempt
            return attempt

    def _finish(self, attempt: _Attempt, status: str) -> None:
        if status not in _STATUSES:
            status = "error"
        with self._lock:
            if attempt.finished:
                return
            attempt.finished = True
            self._inflight.pop(attempt.token, None)
            bucket = self._buckets.get(attempt.key)
            if bucket is None:
                return
            if status == "success":
                elapsed = max(0.0, time.perf_counter() - attempt.started)
                bucket.success += 1
                bucket.ok_total_s += elapsed
                self._add_sample(bucket, elapsed)
            elif status == "cancelled":
                bucket.cancelled += 1
            else:
                bucket.errors += 1

    def _add_sample(self, bucket: _Bucket, elapsed: float) -> None:
        if len(bucket.samples) < SAMPLE_CAP:
            bucket.samples.append(elapsed)
            return
        # Reservoir sampling keeps memory bounded while covering the whole run.
        rng = self._rng
        n = bucket.success
        if rng is None:
            j = random.randrange(n)
        else:
            j = rng.randrange(n)
        if j < SAMPLE_CAP:
            bucket.samples[j] = elapsed

    def close(self) -> None:
        with self._lock:
            if self._closed:
                return
            for attempt in self._inflight.values():
                attempt.finished = True
                bucket = self._buckets.get(attempt.key)
                if bucket is not None:
                    bucket.abandoned += 1
            self._inflight.clear()
            self._closed = True

    def drain(self) -> dict[tuple[str, str], dict[str, Any]]:
        """Take a snapshot and clear the buckets (used by global fallback flush)."""
        with self._lock:
            for attempt in self._inflight.values():
                attempt.finished = True
                bucket = self._buckets.get(attempt.key)
                if bucket is not None:
                    bucket.abandoned += 1
            self._closed = False
            out = self._snapshot_locked()
            self._buckets.clear()
            self._inflight.clear()
            return out

    def snapshot(self) -> dict[tuple[str, str], dict[str, Any]]:
        with self._lock:
            return self._snapshot_locked()

    def _snapshot_locked(self) -> dict[tuple[str, str], dict[str, Any]]:
        out: dict[tuple[str, str], dict[str, Any]] = {}
        for key in sorted(self._buckets):
            bucket = self._buckets[key]
            samples = sorted(bucket.samples)
            out[key] = {
                "attempts": bucket.attempts,
                "success": bucket.success,
                "errors": bucket.errors,
                "cancelled": bucket.cancelled,
                "abandoned": bucket.abandoned,
                "cold": bucket.cold,
                "ok_total_s": bucket.ok_total_s,
                "p50_ms": _percentile(samples, 0.50) * 1000.0,
                "p95_ms": _percentile(samples, 0.95) * 1000.0,
                "estimated": bucket.success > SAMPLE_CAP,
                "sample_n": len(samples),
            }
        return out


def _percentile(samples: list[float], pct: float) -> float:
    if not samples:
        return 0.0
    idx = int(round((len(samples) - 1) * max(0.0, min(1.0, pct))))
    return samples[idx]


class ModelMetricsScope:
    """Action-scoped facade; closing marks unfinished attempts as abandoned."""

    def __init__(self, *, rng: random.Random | None = None) -> None:
        self.metrics = ModelMetrics(rng=rng)

    @property
    def closed(self) -> bool:
        return self.metrics.closed

    def begin(self, model_id: str, backend: str, *, cold: bool = False) -> _Attempt | None:
        return self.metrics.begin(model_id, backend, cold=cold)

    def close(self) -> None:
        self.metrics.close()

    def snapshot(self) -> dict[tuple[str, str], dict[str, Any]]:
        return self.metrics.snapshot()


_CURRENT: ContextVar[ModelMetricsScope | None] = ContextVar("maapetit_model_metrics", default=None)
_UNATTRIBUTED = ModelMetrics(max_buckets=128)
_UNATTRIBUTED_KEYS: set[tuple[str, str]] = set()
_UNATTRIBUTED_LOCK = threading.Lock()
_ATEXIT_REGISTERED = False


def current_model_metrics_scope() -> ModelMetricsScope | None:
    return _CURRENT.get()


@contextmanager
def model_metrics_scope() -> Generator[ModelMetricsScope]:
    """Reuse the current scope for nested actions; create one at top level."""
    parent = _CURRENT.get()
    if parent is not None and not parent.closed:
        yield parent
        return
    scope = ModelMetricsScope()
    token = _CURRENT.set(scope)
    try:
        yield scope
    finally:
        try:
            scope.close()
        except Exception:
            pass
        _CURRENT.reset(token)


def start_model_attempt(model_id: str, backend: str, *, cold: bool = False) -> _Attempt | None:
    """Start an inference attempt; never raise into the inference path."""
    if not _ENABLED:
        return None
    try:
        scope = _CURRENT.get()
        if scope is not None and not scope.closed:
            return scope.begin(model_id, backend, cold=cold)
        return _begin_unattributed(model_id, backend, cold=cold)
    except Exception:
        return None


def _register_atexit() -> None:
    global _ATEXIT_REGISTERED
    if _ATEXIT_REGISTERED:
        return
    _ATEXIT_REGISTERED = True
    atexit.register(flush_unattributed)


def _warn_unattributed(key: tuple[str, str]) -> None:
    with _UNATTRIBUTED_LOCK:
        if key in _UNATTRIBUTED_KEYS or len(_UNATTRIBUTED_KEYS) >= 256:
            return
        _UNATTRIBUTED_KEYS.add(key)
    _LOG.warning("模型推理统计未绑定 action：model_id=%s backend=%s", key[0], key[1])


def _begin_unattributed(model_id: str, backend: str, *, cold: bool = False) -> _Attempt | None:
    key = (model_id, backend)
    _warn_unattributed(key)
    _register_atexit()
    return _unattributed.begin(model_id, backend, cold=cold)


def _status_for_exception(error: BaseException) -> str:
    if isinstance(error, (asyncio.CancelledError,)):
        return "cancelled"
    return "error"


def run_with_metrics(
    model_id: str,
    backend: str,
    fn: Callable[[], _R],
    *,
    cold: bool = False,
) -> _R:
    """Run one inference and record its terminal state without changing results."""
    try:
        attempt = start_model_attempt(model_id, backend, cold=cold)
    except Exception:
        attempt = None
    try:
        result = fn()
    except BaseException as error:
        if attempt is not None:
            try:
                attempt.finish(_status_for_exception(error))
            except Exception:
                pass
        raise
    if attempt is not None:
        try:
            attempt.finish("success")
        except Exception:
            pass
    return result


def _sanitize_name(value: str) -> str:
    clean = "".join(ch if (ch.isalnum() or ch in "._:-/") else "_" for ch in value)
    return (clean or "unattributed")[:64]


def format_model_metrics(
    snapshot: dict[tuple[str, str], dict[str, Any]],
    *,
    action: str = "",
    max_models: int = 64,
) -> str:
    if not snapshot:
        return ""
    items = list(snapshot.items())
    hidden = max(0, len(items) - max(1, max_models))
    if hidden:
        items = items[: max(1, max_models)]
    lines = ["[模型推理]" + (f" action={_sanitize_name(action)}" if action else "")]
    for (model_id, backend), stat in items:
        parts = [
            f"model={_sanitize_name(model_id)}",
            f"backend={_sanitize_name(backend)}",
            f"attempts={stat['attempts']}",
            f"success={stat['success']}",
            f"errors={stat['errors']}",
            f"cancelled={stat['cancelled']}",
            f"abandoned={stat['abandoned']}",
            f"cold={stat['cold']}",
            f"ok_total_s={stat['ok_total_s']:.3f}",
        ]
        if stat["success"]:
            mark = "≈" if stat["estimated"] else ""
            parts.extend(
                [
                    f"{mark}p50={stat['p50_ms']:.2f}ms",
                    f"{mark}p95={stat['p95_ms']:.2f}ms",
                ]
            )
        lines.append(" ".join(parts))
    if hidden:
        lines.append(f"... 另有 {hidden} 个模型条目未展开")
    return "\n".join(lines)


def flush_unattributed() -> None:
    """Best-effort detail-log flush for calls that happened outside an action."""
    try:
        snapshot = _unattributed.drain()
        if not snapshot:
            return
        from maapetit.agent.message_log import write_message

        write_message(format_model_metrics(snapshot), None)
    except Exception:
        pass


# The global fallback is created lazily on the first unattributed call.
_unattributed = _UNATTRIBUTED
