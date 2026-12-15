from __future__ import annotations

from collections.abc import Generator
from contextlib import contextmanager
import os
from pathlib import Path
from typing import Any

from maapetit.agent.file_io import read_json, write_json
from maapetit.agent.runtime_paths import data_directory
from maapetit.paths import app_root

ROOT = app_root()
STATE_PATH = data_directory(ROOT) / "config" / "account_state.json"


def account_state_path(root: Path | None = None) -> Path:
    if root is None:
        return STATE_PATH
    return Path(root) / "config" / "account_state.json"


@contextmanager
def account_state_lock(root: Path | None = None) -> Generator[None, None, None]:
    """Cross-process lock guarding read-modify-write updates to `account_state.json`."""
    state_file = account_state_path(root)
    lock_path = state_file.with_suffix(".lock")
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


def load_account_state(root: Path | None = None) -> dict[str, Any]:
    path = account_state_path(root)
    data = read_json(path, default={"current_uid": None, "accounts": {}})
    return dict(data) if isinstance(data, dict) else {"current_uid": None, "accounts": {}}


def save_account_state(state: dict[str, Any], root: Path | None = None) -> None:
    path = account_state_path(root)
    path.parent.mkdir(parents=True, exist_ok=True)
    write_json(path, state)
