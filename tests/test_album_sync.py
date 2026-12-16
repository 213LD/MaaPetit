import json
from threading import Event
from unittest.mock import Mock

import numpy as np
import pytest

from maapetit.agent.action import album_sync as album
from maapetit.agent.game_view import DisplayProfile, GameViewport, parse_game_frame


def test_ocr_uses_only_the_supplied_crop():
    context = Mock()
    clone = context.clone.return_value
    clone.run_recognition.return_value = None
    reader = album.Reader(context)
    assert reader.read_name(np.zeros((20, 100, 3), dtype=np.uint8)) == ""
    entry, frame, override = clone.run_recognition.call_args.args
    assert entry == "MaaPetit_Daily_OCR"
    assert frame.shape == (60, 300, 3)
    assert override[entry]["roi"] == [0, 0, 300, 60]
    assert len(clone.method_calls) == 1


def test_cancel_keeps_finished_sections_and_uses_data_directory(tmp_path, monkeypatch):
    data_dir = tmp_path / "custom-data"
    monkeypatch.setattr(album, "app_root", lambda: tmp_path / "app")
    monkeypatch.setattr(album, "data_directory", lambda _root: data_dir)
    scanner = album.Scanner(Mock(), "a" * 32, 1, section_keys=("creature",))
    reader = Mock()
    reader.read.return_value = ["草鱼"]
    scanner.recognize(reader, "fish", [], Event(), 1)
    scanner.report("stopped", status="stopped")
    assert scanner.path == data_dir / "cache" / "album-sync.json"
    cache = json.loads(scanner.path.read_text(encoding="utf8"))
    assert cache["session"] == "a" * 32
    assert cache["status"] == "stopped"
    assert cache["sections"] == ["creature"]
    assert cache["results"] == {"fish": {"count": 1, "names": ["草鱼"]}}
    assert not scanner.path.with_suffix(".tmp").exists()


def test_to_uniform_ui_restores_16x9_16x10_and_21x9():
    frame = np.full((720, 1280, 3), 240, dtype=np.uint8)
    vp_16x9 = GameViewport((1920, 1080), top=0, height=1080)
    vp_16x10 = GameViewport((2560, 1600), top=0, height=1600)
    vp_21x9 = GameViewport((3440, 1440), top=0, height=1440)

    assert album.to_uniform_ui(frame, vp_16x9).shape == (720, 1280, 3)
    assert album.to_uniform_ui(frame, vp_16x10).shape == (800, 1280, 3)
    assert album.to_uniform_ui(frame, vp_21x9).shape == (720, 1280, 3)


@pytest.mark.parametrize("width,height", [(1280, 720), (2560, 1600)])
def test_normalized_scroll_and_overlap(width, height):
    frame = np.zeros((height, width, 3), dtype=np.uint8)
    top = (height - width * 9 // 16) // 2
    frame[top : height - top] = 100
    view, raw = parse_game_frame(frame, DisplayProfile.FULLSCREEN)
    normalized = view.normalize(raw)
    assert normalized.shape == (720, 1280, 3)
    assert view.to_capture(640, 360) == (width // 2, height // 2)
    assert album.difference(normalized, normalized) == 0

    uniform_h = album.to_uniform_ui(normalized, view).shape[0]
    image = np.random.default_rng(1).integers(
        0, 255, (uniform_h + 150, 1280, 3), dtype=np.uint8
    )
    assert np.array_equal(
        album.join_frames([image[:uniform_h], image[150:]]), image
    )


def test_join_frames_falls_back_when_bottom_band_is_blank():
    rng = np.random.default_rng(7)
    image = np.full((950, 1280, 3), 240, dtype=np.uint8)
    # Place textured content only in the upper-middle band, leaving y=470..690 blank
    image[260:440, 140:1120] = rng.integers(30, 220, (180, 980, 3), dtype=np.uint8)
    stitched = album.join_frames([image[:800], image[150:950]])
    assert stitched.shape == image.shape


def test_unrelated_frames_are_rejected():
    rng = np.random.default_rng(2)
    frames = [rng.integers(0, 255, (720, 1280, 3), dtype=np.uint8) for _ in range(2)]
    with pytest.raises(ValueError):
        album.join_frames(frames)


def test_sparse_group_movement_is_not_a_duplicate():
    previous = np.full((800, 1280, 3), 240, dtype=np.uint8)
    current = previous.copy()
    previous[130:160, 80:110] = 20
    current[390:420, 80:110] = 20
    assert album.difference(previous, current) < album.STABLE_DELTA
    assert not album.unchanged(previous, current)
    assert album.unchanged(current, current)


def test_nameplates_distinguish_unlocked_creatures_and_colored_dishes():
    canvas = np.full((600, 1280, 3), 242, dtype=np.uint8)
    # Draw left group anchor circle (x=80, y=120, w=30, h=30 -> cy=135)
    canvas[120:150, 80:110] = 35
    # Row 1 sits at y = 135 + 194 = 329
    # Slot 0 (x=167): dark nameplate text + colorful dish icon
    canvas[322:336, 130:200] = 40
    canvas[210:275, 135:195] = (30, 200, 240)  # high HSV saturation
    # Slot 1 (x=351): dark nameplate text + grayscale locked dish icon (must be rejected for dishes)
    canvas[322:336, 315:385] = 40
    canvas[210:275, 320:380] = (150, 150, 150)  # zero saturation

    fish_patches = list(album.nameplates(canvas, "fish"))
    dish_patches = list(album.nameplates(canvas, "dishes"))
    assert len(fish_patches) == 2
    assert len(dish_patches) == 1
    assert dish_patches[0].shape == (28, 180, 3)


def test_normalize_sections_param():
    assert album.normalize_sections_param(None) == ("creature", "plant", "dishes")
    assert album.normalize_sections_param(["dishes", "creature", "invalid"]) == (
        "creature",
        "dishes",
    )
    assert album.normalize_sections_param([]) == ("creature", "plant", "dishes")


def test_scanner_passes_reference_rois_with_explicit_anchor(tmp_path, monkeypatch):
    monkeypatch.setattr(album, "data_directory", lambda _root: tmp_path)
    monkeypatch.setattr(album, "has_reward_popup", lambda _rt, _frame: False)
    rt = Mock()
    rt.stopped = False
    rt.viewport = GameViewport((3440, 1440), top=0, height=1440)
    frame = np.zeros((720, 1280, 3), dtype=np.uint8)
    rt.capture.return_value = frame
    hit = Mock(text="万象收藏")
    rt.ocr.return_value = [hit]
    scanner = album.Scanner(rt, "b" * 32, 1)

    ok, captured = scanner._is_main_home()
    assert ok is True
    assert captured is frame
    rt.ocr.assert_called_once_with(roi=(0, 0, 340, 90), frame=frame, anchor="hud")
    rt.hud_roi.assert_not_called()

    rt.ocr.reset_mock()
    rt.ocr.return_value = [Mock(text="水生 76/76")]
    _, _, title_text, count = scanner.title()
    assert title_text == "水生 76/76"
    assert count == 76
    rt.ocr.assert_called_once_with(roi=(0, 0, 475, 85), frame=frame, anchor="hud")
    rt.hud_roi.assert_not_called()


def test_publish_retries_transient_sharing_error_and_cleans_tmp(tmp_path, monkeypatch):
    from pathlib import Path

    monkeypatch.setattr(album, "data_directory", lambda _root: tmp_path)
    monkeypatch.setattr(album.time, "sleep", lambda _s: None)
    scanner = album.Scanner(Mock(), "c" * 32, 1)

    real_replace = Path.replace
    attempts = {"count": 0}

    def flaky_replace(self: Path, target):
        attempts["count"] += 1
        if attempts["count"] <= 2:
            raise PermissionError(13, "WinError 32: file in use")
        return real_replace(self, target)

    monkeypatch.setattr(Path, "replace", flaky_replace)
    scanner.report("step 1")
    assert attempts["count"] == 3
    cache = json.loads(scanner.path.read_text(encoding="utf8"))
    assert cache["lines"] == ["step 1"]
    assert list(scanner.path.parent.glob("*.tmp")) == []


def test_publish_skips_non_critical_sharing_error_but_raises_on_critical(tmp_path, monkeypatch):
    from pathlib import Path

    monkeypatch.setattr(album, "data_directory", lambda _root: tmp_path)
    monkeypatch.setattr(album.time, "sleep", lambda _s: None)
    rt = Mock()
    scanner = album.Scanner(rt, "d" * 32, 1)

    def locked_replace(self: Path, _target):
        raise PermissionError(13, "WinError 5: access denied")

    monkeypatch.setattr(Path, "replace", locked_replace)

    # Non-critical progress update skips gracefully and cleans temp file
    scanner.report("progress")
    assert rt.log.called
    assert list(scanner.path.parent.glob("*.tmp")) == []

    # Terminal / critical write raises after exhausting retries and still cleans temp file
    with pytest.raises(PermissionError):
        scanner.report("finished", status="succeeded")
    assert list(scanner.path.parent.glob("*.tmp")) == []


def test_header_crop_detects_left_hud_change_on_21x9_ultrawide():
    vp_21x9 = GameViewport((3440, 1440), top=0, height=1440)
    a = np.full((720, 1280, 3), 240, dtype=np.uint8)
    b = a.copy()
    # Mutate the left HUD header band in the normalized 21:9 frame (x=10..150, y=15..60).
    # `to_uniform_ui()` crops this edge region out, so `header_crop` must inspect `norm`.
    b[15:60, 10:150] = 30

    assert np.array_equal(album.to_uniform_ui(a, vp_21x9), album.to_uniform_ui(b, vp_21x9))
    diff = float(
        np.abs(
            album.header_crop(a, vp_21x9).astype(np.float32)
            - album.header_crop(b, vp_21x9).astype(np.float32)
        ).mean()
    )
    assert diff > 20.0


def test_drain_finished_jobs_surfaces_background_error_early():
    from concurrent.futures import Future

    ok_job: Future[None] = Future()
    ok_job.set_result(None)
    bad_job: Future[None] = Future()
    bad_job.set_exception(ValueError("stitch failed"))
    pending_job: Future[None] = Future()

    jobs = {"fish": ok_job, "land": bad_job, "star": pending_job}
    with pytest.raises(ValueError, match="stitch failed"):
        album.Scanner._drain_finished_jobs(jobs)
    assert "fish" not in jobs
    assert "land" not in jobs
    assert "star" in jobs


