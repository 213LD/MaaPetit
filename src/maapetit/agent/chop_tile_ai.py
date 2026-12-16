"""Registration-free ONNX chop-point semantic segmenter for 《星布谷地》(Petit Planet) auto tree chopping.

Runs pure-CPU ONNX inference with zero extra Python dependencies by reusing
MaaFramework's bundled ONNX Runtime shared library via `ort_ctypes` (with
automatic fallback to OpenCV's `cv2.dnn` CPU backend):

`ChopTileSegmenterAI` (`resource/model/tree/chop_tile_seg.onnx`, MobileNetV2 + /2-FPN, 480x288):
  - class 0: background (grass, tree canopies, stone paths, lit plazas, wooden cliffs, yellow grass)
  - class 1: chop_tile (原始沙土路 chop spots beside the white-line route across day, dusk, night,
             deep tree shade, and partial canopy occlusion — without relying on game clock / sun hours)
  - class 2: tilled_soil (耕种土路 roadbed auxiliary class)
"""
from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
import threading

import cv2
import numpy as np

from maapetit.agent.coastal_ai import _OnnxNet, _infer_net, _load_onnx_net, _net_backend_name
from maapetit.agent.daily.runtime import RESOURCE
from maapetit.agent.img_types import Frame
from maapetit.agent.ort_ctypes import OrtCtypesSession
from maapetit.agent.tree_chopping_vision import build_chop_hud_mask, build_player_sprite_mask

CHOP_TILE_SEG_MODEL_PATH = RESOURCE / "model" / "tree" / "chop_tile_seg.onnx"
_CHOP_TILE_INPUT_W = 480
_CHOP_TILE_INPUT_H = 288
DEFAULT_CHOP_TILE_THR = 0.50


@dataclass(frozen=True)
class ChopTileSegResult:
    tile_mask: Frame
    tile_px: int
    soil_mask: Frame | None = None
    soil_px: int = 0


class ChopTileSegmenterAI:
    """Thread-safe MobileNetV2-FPN chop-point segmenter (`bg / chop_tile / tilled_soil`)."""

    def __init__(
        self,
        model_path: Path = CHOP_TILE_SEG_MODEL_PATH,
        *,
        input_w: int = _CHOP_TILE_INPUT_W,
        input_h: int = _CHOP_TILE_INPUT_H,
        prefer_ort: bool = True,
    ) -> None:
        self.model_path = Path(model_path)
        self.input_w = int(input_w)
        self.input_h = int(input_h)
        self._lock = threading.Lock()
        self._net: _OnnxNet | None = _load_onnx_net(
            self.model_path,
            prefer_ort=prefer_ort,
            warmup_shape=(1, 3, self.input_h, self.input_w),
        )

    @property
    def ready(self) -> bool:
        return self._net is not None

    @property
    def backend(self) -> str:
        return _net_backend_name(self._net)

    def close(self) -> None:
        with self._lock:
            net = self._net
            self._net = None
        if isinstance(net, OrtCtypesSession):
            net.close()

    def segment(
        self,
        bgr: Frame,
        *,
        tile_thr: float = DEFAULT_CHOP_TILE_THR,
        soil_thr: float = 0.45,
        mask_hud_and_player: bool = True,
    ) -> ChopTileSegResult | None:
        if self._net is None or bgr.size == 0:
            return None

        h, w = bgr.shape[:2]
        small = cv2.resize(bgr, (self.input_w, self.input_h), interpolation=cv2.INTER_AREA)
        blob = cv2.dnn.blobFromImage(
            small, 1.0 / 255.0, (self.input_w, self.input_h), swapRB=True, crop=False
        )
        with self._lock:
            net = self._net
            if net is None:
                return None
            out = _infer_net(net, blob)

        logits = out[0] if out.ndim == 4 else out  # (C, H, W), C >= 2
        if logits.ndim != 3 or logits.shape[0] < 2:
            return None
        logits = logits - np.max(logits, axis=0, keepdims=True)
        ex = np.exp(logits)
        probs = ex / np.sum(ex, axis=0, keepdims=True)

        prob_tile = probs[1].astype(np.float32)
        if prob_tile.shape != (h, w):
            prob_tile = cv2.resize(prob_tile, (w, h), interpolation=cv2.INTER_LINEAR)
        tile_full = (prob_tile >= float(tile_thr)).astype(np.uint8) * 255
        if mask_hud_and_player:
            tile_full[build_chop_hud_mask(h, w) > 0] = 0
            tile_full[build_player_sprite_mask(h, w) > 0] = 0

        soil_full: Frame | None = None
        soil_px = 0
        if probs.shape[0] >= 3:
            so_s = (probs[2] >= float(soil_thr)).astype(np.uint8) * 255
            soil_full = cv2.resize(so_s, (w, h), interpolation=cv2.INTER_NEAREST)
            soil_px = int(np.count_nonzero(soil_full))

        return ChopTileSegResult(
            tile_mask=tile_full,
            tile_px=int(np.count_nonzero(tile_full)),
            soil_mask=soil_full,
            soil_px=soil_px,
        )


_chop_tile_seg_lock = threading.Lock()
_chop_tile_seg_singleton: ChopTileSegmenterAI | None = None
_chop_tile_seg_init_attempted: bool = False


def get_chop_tile_segmenter() -> ChopTileSegmenterAI | None:
    """Return the shared `ChopTileSegmenterAI` singleton if `chop_tile_seg.onnx` is present and valid."""
    global _chop_tile_seg_singleton, _chop_tile_seg_init_attempted
    if _chop_tile_seg_init_attempted:
        return _chop_tile_seg_singleton
    with _chop_tile_seg_lock:
        if not _chop_tile_seg_init_attempted:
            seg = ChopTileSegmenterAI()
            _chop_tile_seg_singleton = seg if seg.ready else None
            _chop_tile_seg_init_attempted = True
    return _chop_tile_seg_singleton
