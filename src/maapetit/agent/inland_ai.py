"""Registration-free ONNX inland lake & white-line semantic segmenter for 《星布谷地》(Petit Planet).

Runs pure-CPU ONNX inference with zero extra Python dependencies by reusing
MaaFramework's bundled ONNX Runtime shared library via `ort_ctypes` (with
automatic fallback to OpenCV's `cv2.dnn` CPU backend):

`InlandSegmenterAI` (`resource/model/inland/inland_seg.onnx`, MobileNetV2-FPN 320x192):
  - class 0: land / grass / soil / cliffs / trees / buildings / HUD
  - class 1: white_line (耕种土路 + 绿茵场 white route ribbon across day/dusk/night/shadows)
  - class 2: inland_water (inland lakes, ponds, and rivers across day/snow/dusk/sunset/night)
"""
from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
import threading

import cv2
import numpy as np

from maapetit.agent.coastal_ai import _OnnxNet, _infer_net, _load_onnx_net, _net_backend_name
from maapetit.agent.daily.runtime import RESOURCE
from maapetit.agent.img_types import Frame, MaskBool
from maapetit.agent.ort_ctypes import OrtCtypesSession
from maapetit.agent.tree_chopping_vision import build_player_sprite_mask

INLAND_SEG_MODEL_PATH = RESOURCE / "model" / "inland" / "inland_seg.onnx"
_INLAND_SEG_INPUT_W = 320
_INLAND_SEG_INPUT_H = 192
_SOIL_CV_W = 480
_SOIL_CV_H = 270


def _shift_bool(mask: MaskBool, dx: int, dy: int) -> MaskBool:
    h, w = mask.shape[:2]
    out = np.zeros_like(mask)
    xs0, xs1 = max(0, -dx), min(w, w - dx)
    ys0, ys1 = max(0, -dy), min(h, h - dy)
    xd0, xd1 = max(0, dx), max(0, dx) + (xs1 - xs0)
    yd0, yd1 = max(0, dy), max(0, dy) + (ys1 - ys0)
    if xs1 > xs0 and ys1 > ys0:
        out[yd0:yd1, xd0:xd1] = mask[ys0:ys1, xs0:xs1]
    return out


def extract_soil_sandwich_white_line(bgr: Frame, water_mask: Frame | None = None) -> Frame:
    """Fast (~5 ms at 480x270) geometry-guided Lab Top-Hat white-line extractor inside brown tilled soil.

    Complements the 320x192 neural segmenter on sharp 90-degree corners, Z-bend staircases, and
    low-light night tracks where low-resolution CNN features thin out:
      1. Separates warm brown tilled soil from cooler grass via frame-adaptive Lab ``a*``.
      2. Forms a Soil-Sandwich corridor (pixels flanked on opposite E/W, N/S, or diagonal sides by soil),
         automatically excluding water, north pond cliff banks, fishing rods, HUD, and the player sprite.
      3. Extracts thin bright ribbons inside the corridor via separable Lab ``L`` white top-hat + width cap.
    """
    if bgr.ndim != 3 or bgr.size == 0:
        return np.zeros(bgr.shape[:2], dtype=np.uint8)
    oh, ow = bgr.shape[:2]
    w, h = _SOIL_CV_W, _SOIL_CV_H
    im = cv2.resize(bgr, (w, h), interpolation=cv2.INTER_AREA) if (oh, ow) != (h, w) else bgr

    water_excl = np.zeros((h, w), dtype=bool)
    if water_mask is not None and water_mask.ndim >= 2 and water_mask.size > 0:
        wm = (
            water_mask
            if water_mask.shape[:2] == (h, w)
            else cv2.resize(water_mask, (w, h), interpolation=cv2.INTER_NEAREST)
        )
        wm_b = wm > 0
        wm_dil = cv2.dilate(wm, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (9, 9))) > 0
        # Exclude vertical north pond cliff bank (0..16 px above water at 480x270, ~42 px at 720p)
        # without clipping horizontal white-line tracks laid flush along a pond's north shore.
        cliff_n = _shift_bool(wm_b, 0, -6) | _shift_bool(wm_b, 0, -12) | _shift_bool(wm_b, 0, -16)
        water_excl = wm_dil | cliff_n

    hud = np.zeros((h, w), dtype=bool)
    hud[: int(h * 0.12), int(w * 0.56) :] = True
    hud[: int(h * 0.14), : int(w * 0.16)] = True
    hud[int(h * 0.12) : int(h * 0.34), : int(w * 0.24)] = True
    hud[int(h * 0.84) :, : int(w * 0.16)] = True
    hud[int(h * 0.72) :, int(w * 0.78) :] = True
    hud[int(h * 0.92) :, int(w * 0.72) :] = True
    player_m = build_player_sprite_mask(h, w) > 0

    valid_land = (~water_excl) & (~hud) & (~player_m)
    if int(np.count_nonzero(valid_land)) < 5500:
        return np.zeros((oh, ow), dtype=np.uint8)

    lab = cv2.cvtColor(im, cv2.COLOR_BGR2LAB)
    hsv = cv2.cvtColor(im, cv2.COLOR_BGR2HSV)
    L = lab[:, :, 0]
    a_ch = lab[:, :, 1]
    S = hsv[:, :, 1]

    grass_a = float(np.percentile(a_ch[valid_land], 42))
    L_p88 = float(np.percentile(L[valid_land], 88))
    if L_p88 < 20.0:
        return np.zeros((oh, ow), dtype=np.uint8)

    # Deep-night charcoal soil has slightly smaller Lab a* contrast against dark night grass.
    soil_a_margin = 9.0 if L_p88 < 135.0 else 12.0
    soil_raw = (valid_land & (a_ch >= grass_a + soil_a_margin) & (L <= L_p88)).astype(np.uint8) * 255
    soil_clean = cv2.morphologyEx(soil_raw, cv2.MORPH_OPEN, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (3, 3)))
    soil_clean = cv2.morphologyEx(soil_clean, cv2.MORPH_CLOSE, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (7, 7)))

    num_s, lbl_s, stats_s, _ = cv2.connectedComponentsWithStats(soil_clean)
    soil_road = np.zeros((h, w), dtype=np.uint8)
    for i in range(1, num_s):
        if int(stats_s[i, cv2.CC_STAT_AREA]) >= 220:
            soil_road[lbl_s == i] = 255
    if int(np.count_nonzero(soil_road)) < 400:
        return np.zeros((oh, ow), dtype=np.uint8)

    soil_b = soil_road > 0
    sandwich = np.zeros((h, w), dtype=bool)
    for d in (6, 9, 12):
        sandwich |= _shift_bool(soil_b, -d, 0) & _shift_bool(soil_b, d, 0)
        sandwich |= _shift_bool(soil_b, 0, -d) & _shift_bool(soil_b, 0, d)
        dd = int(round(d * 0.72))
        sandwich |= _shift_bool(soil_b, -dd, -dd) & _shift_bool(soil_b, dd, dd)
        sandwich |= _shift_bool(soil_b, -dd, dd) & _shift_bool(soil_b, dd, -dd)
    border = np.zeros((h, w), dtype=bool)
    border[:14, :] = True
    border[-14:, :] = True
    soil_dil = cv2.dilate(soil_road, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (9, 9))) > 0
    corridor = (
        cv2.dilate(
            (sandwich | (border & soil_dil)).astype(np.uint8) * 255,
            cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (3, 3)),
        )
        > 0
    )

    soil_L_med = float(np.median(L[soil_b]))
    # Separable rectangular morphological opening (~3x faster than elliptical on CPU).
    k_th = cv2.getStructuringElement(cv2.MORPH_RECT, (15, 15))
    L_open = cv2.morphologyEx(L, cv2.MORPH_OPEN, k_th)
    L_tophat = cv2.subtract(L, L_open)

    cand = (
        corridor
        & valid_land
        & (L_tophat >= 15)
        & (L >= max(82.0, soil_L_med + 19.0))
        & (S <= 102)
    ).astype(np.uint8) * 255
    cand = cv2.morphologyEx(cand, cv2.MORPH_OPEN, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (3, 3)))
    cand = cv2.morphologyEx(cand, cv2.MORPH_CLOSE, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (3, 3)))

    dist = cv2.distanceTransform(cand, cv2.DIST_L2, 5)
    fat = (dist > 6.5).astype(np.uint8) * 255
    if int(np.count_nonzero(fat)) > 0:
        cand[cv2.dilate(fat, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (13, 13))) > 0] = 0

    num_w, lbl_w, stats_w, _ = cv2.connectedComponentsWithStats(cand)
    wl = np.zeros((h, w), dtype=np.uint8)
    for i in range(1, num_w):
        area = int(stats_w[i, cv2.CC_STAT_AREA])
        bw = int(stats_w[i, cv2.CC_STAT_WIDTH])
        bh = int(stats_w[i, cv2.CC_STAT_HEIGHT])
        if area < 55 or max(bw, bh) < 16:
            continue
        if (area / max(1.0, float(bw * bh))) > 0.68 and min(bw, bh) > 14:
            continue
        comp = (lbl_w == i).astype(np.uint8) * 255
        halo = cv2.dilate(comp, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (15, 15))) & (~comp)
        hp = int(np.count_nonzero(halo))
        if hp > 0 and (int(np.count_nonzero((halo > 0) & soil_b)) / hp) < 0.28:
            continue
        wl[lbl_w == i] = 255

    return cv2.resize(wl, (ow, oh), interpolation=cv2.INTER_NEAREST) if (oh, ow) != (h, w) else wl


@dataclass(frozen=True)
class InlandSegResult:
    white_line_mask: Frame
    water_mask: Frame
    white_line_px: int
    water_px: int


class InlandSegmenterAI:
    """Thread-safe MobileNetV2-FPN inland semantic segmenter (`land / white_line / inland_water`)."""

    def __init__(
        self,
        model_path: Path = INLAND_SEG_MODEL_PATH,
        *,
        input_w: int = _INLAND_SEG_INPUT_W,
        input_h: int = _INLAND_SEG_INPUT_H,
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
        white_line_thr: float = 0.45,
        water_thr: float = 0.50,
        refine_white_line_cv: bool = True,
    ) -> InlandSegResult | None:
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

        logits = out[0] if out.ndim == 4 else out  # (3, H, W)
        logits = logits - np.max(logits, axis=0, keepdims=True)
        ex = np.exp(logits)
        probs = ex / np.sum(ex, axis=0, keepdims=True)

        wl_s = (probs[1] >= float(white_line_thr)).astype(np.uint8) * 255
        wa_s = (probs[2] >= float(water_thr)).astype(np.uint8) * 255

        k3 = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (3, 3))
        wa_s = cv2.morphologyEx(wa_s, cv2.MORPH_OPEN, k3)

        wl_full = cv2.resize(wl_s, (w, h), interpolation=cv2.INTER_NEAREST)
        wa_full = cv2.resize(wa_s, (w, h), interpolation=cv2.INTER_NEAREST)
        if refine_white_line_cv and bgr.ndim == 3:
            wl_cv = extract_soil_sandwich_white_line(bgr, wa_full)
            if int(np.count_nonzero(wl_cv)) > 0:
                wl_full = cv2.bitwise_or(wl_full, wl_cv)
                wl_full[wa_full > 0] = 0
        return InlandSegResult(
            white_line_mask=wl_full,
            water_mask=wa_full,
            white_line_px=int(np.count_nonzero(wl_full)),
            water_px=int(np.count_nonzero(wa_full)),
        )


_inland_seg_lock = threading.Lock()
_inland_seg_singleton: InlandSegmenterAI | None = None
_inland_seg_init_attempted: bool = False


def get_inland_segmenter() -> InlandSegmenterAI | None:
    """Return the shared `InlandSegmenterAI` singleton if `inland_seg.onnx` is present and valid."""
    global _inland_seg_singleton, _inland_seg_init_attempted
    if _inland_seg_init_attempted:
        return _inland_seg_singleton
    with _inland_seg_lock:
        if not _inland_seg_init_attempted:
            seg = InlandSegmenterAI()
            _inland_seg_singleton = seg if seg.ready else None
            _inland_seg_init_attempted = True
    return _inland_seg_singleton
