"""Separate bundled resources from writable client data on macOS."""
from __future__ import annotations

import os
from pathlib import Path


def data_directory(root: Path) -> Path:
    configured = os.environ.get("MAAPETIT_DATA_DIR")
    if configured:
        return Path(configured).expanduser()
    # A standalone invocation from a .app follows the desktop client's data
    # location too. Source checkouts and Windows packages remain portable.
    if any(parent.suffix == ".app" for parent in root.parents):
        return Path.home()/"Library/Application Support/MXU"
    return root
