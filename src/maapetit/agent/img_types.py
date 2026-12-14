"""Shared NumPy / OpenCV array type aliases for static type checking."""
from __future__ import annotations

from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    import numpy as np
    from numpy.typing import NDArray

# OpenCV 4.10 MatLike-compatible numeric array (BGR/HSV/gray frames, uint8 masks, float32 maps).
type Frame = NDArray[np.integer[Any] | np.floating[Any]]
type MaskBool = NDArray[np.bool_]
type F32Array = NDArray[np.float32]
type I16Array = NDArray[np.int16]
type U8Array = NDArray[np.uint8]
