import json
from threading import get_ident
from types import SimpleNamespace
from unittest.mock import Mock

import numpy as np
import pytest
from maa.define import OCRResult, Rect

from maapetit.agent.action import album_sync as album
from maapetit.agent.game_view import DisplayProfile, GameViewport, parse_game_frame
from maapetit.agent.task_control import TaskStopped


def test_ocr_uses_active_context_without_cloning_and_supports_fallbacks():
    context = Mock()
    context.run_recognition.return_value = None
    reader = album.Reader(context)
    context.clone.assert_not_called()

    # Empty crop short-circuits without calling OCR
    assert reader.read_name(np.zeros((0, 100, 3), dtype=np.uint8)) == ""
    context.run_recognition.assert_not_called()

    assert reader.read_name(np.zeros((20, 100, 3), dtype=np.uint8)) == ""
    entry, frame, override = context.run_recognition.call_args.args
    assert entry == "MaaPetit_Daily_OCR"
    assert frame.shape == (60, 300, 3)
    assert override[entry]["roi"] == [0, 0, 300, 60]

    # Falls back from filtered_results to all_results and best_result
    hit_all = OCRResult(text="草鱼", score=0.95, box=Rect(x=0, y=0, w=20, h=10))
    context.run_recognition.return_value = SimpleNamespace(
        filtered_results=[],
        all_results=[hit_all],
        best_result=None,
    )
    assert reader.read_name(np.zeros((20, 100, 3), dtype=np.uint8)) == "草鱼"

    hit_best = OCRResult(text="黑珍珠鳉", score=0.9, box=Rect(x=0, y=0, w=20, h=10))
    context.run_recognition.return_value = SimpleNamespace(
        filtered_results=[],
        all_results=[],
        best_result=hit_best,
    )
    assert reader.read_name(np.zeros((20, 100, 3), dtype=np.uint8)) == "黑珍珠鳉"


def test_cancel_keeps_finished_sections_and_uses_data_directory(tmp_path, monkeypatch):
    data_dir = tmp_path / "custom-data"
    monkeypatch.setattr(album, "app_root", lambda: tmp_path / "app")
    monkeypatch.setattr(album, "data_directory", lambda _root: data_dir)
    scanner = album.Scanner(Mock(stopped=False), "a" * 32, 1, section_keys=("creature",))
    reader = Mock()
    reader.read_name.return_value = "草鱼"
    monkeypatch.setattr(album, "nameplates", lambda image, tab: [image])
    scanner.recognize(reader, "fish", [np.zeros((720, 1280, 3), np.uint8)], 1)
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
    uniform_21x9 = album.to_uniform_ui(frame, vp_21x9)
    assert uniform_21x9.shape == (720, 1280, 3)
    assert uniform_21x9.base is None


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
    frames: list[album.Frame] = [rng.integers(0, 255, (720, 1280, 3), dtype=np.uint8) for _ in range(2)]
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
    rt.ocr.assert_called_once_with(roi=(65, 0, 275, 78), frame=frame, anchor="hud")
    rt.hud_roi.assert_not_called()

    rt.ocr.reset_mock()
    rt.ocr.return_value = [Mock(text="水生"), Mock(text="76/76")]
    _, _, title_text, count = scanner.title()
    assert title_text == "水生 76/76"
    assert count == 76
    rt.ocr.assert_called_once_with(roi=(65, 0, 410, 74), frame=frame, anchor="hud")
    rt.hud_roi.assert_not_called()

    # 16:10 scales header ROI height vertically so the first group header cannot leak in,
    # and spaces separate adjacent OCR boxes so counts never fuse (e.g. 48/93 + 4/6).
    rt.viewport = GameViewport((2560, 1600), top=0, height=1600)
    rt.ocr.reset_mock()
    rt.ocr.return_value = [Mock(text="万象收藏")]
    ok_16x10, _ = scanner._is_main_home()
    assert ok_16x10 is True
    rt.ocr.assert_called_once_with(roi=(65, 0, 275, 70), frame=frame, anchor="hud")

    rt.ocr.reset_mock()
    rt.ocr.return_value = [Mock(text="花"), Mock(text="48/93"), Mock(text="4/6")]
    _, _, flower_title, flower_count = scanner.title(expected="花")
    assert flower_title == "花 48/93 4/6"
    assert flower_count == 48
    rt.ocr.assert_called_once_with(roi=(65, 0, 410, 67), frame=frame, anchor="hud")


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


@pytest.fixture
def creature_scanner(tmp_path, monkeypatch):
    monkeypatch.setattr(album, "data_directory", lambda _root: tmp_path)
    rt = Mock(stopped=False, viewport=album.REFERENCE_VIEWPORT)
    frame = np.zeros((720, 1280, 3), np.uint8)
    scanner = album.Scanner(rt, "e" * 32, 1, section_keys=("creature",))
    monkeypatch.setattr(scanner, "_is_main_home", lambda: (True, frame))
    monkeypatch.setattr(scanner, "_click_home_section", Mock())
    monkeypatch.setattr(scanner, "title", Mock(side_effect=[
        (frame, frame, f"{label}生物 1/{total}", 1)
        for label, total in [("水生", 139), ("陆地", 96), ("海岸", 82)]
    ]))
    monkeypatch.setattr(scanner, "walk", Mock(return_value=(frame, frame, [frame])))
    monkeypatch.setattr(album, "nameplates", lambda image, tab: [image[:30, :100]])
    return scanner


def test_join_frames_ignores_band1_zero_shift_poisoning():
    rng = np.random.default_rng(11)
    image = np.full((950, 1280, 3), 240, dtype=np.uint8)
    # Upper-middle band scrolls cleanly by 150px.
    image[240:440, 120:1120] = rng.integers(20, 230, (200, 1000, 3), dtype=np.uint8)
    frame0 = image[:800].copy()
    frame1 = image[150:950].copy()
    # Inject a stationary HUD/divider bar inside Band 1 (y=550..690) at the exact same y
    # in both frames so Band 1 peaks at shift=0 with score=1.0 while Band 2 matches at shift=150.
    static_bar = rng.integers(40, 200, (140, 1080, 3), dtype=np.uint8)
    frame0[550:690, 90:1170] = static_bar
    frame1[550:690, 90:1170] = static_bar

    stitched = album.join_frames([frame0, frame1])
    assert stitched.shape == (950, 1280, 3)


def test_join_frames_skips_elastic_bounce_duplicate_frame():
    rng = np.random.default_rng(19)
    image = np.full((1100, 1280, 3), 235, dtype=np.uint8)
    image[90:1010, 90:1170] = rng.integers(20, 230, (920, 1080, 3), dtype=np.uint8)
    f0 = image[10:810]
    # Simulate a slight Unity ScrollRect elastic rebound (-6 px) before advancing +150 px.
    f_bounce = image[4:804]
    f1 = image[160:960]

    stitched = album.join_frames([f0, f_bounce, f1])
    assert stitched.shape == (950, 1280, 3)


def test_join_frames_rejects_window_resize_mid_scan():
    f0 = np.zeros((720, 1280, 3), dtype=np.uint8)
    f1 = np.zeros((800, 1280, 3), dtype=np.uint8)
    with pytest.raises(ValueError, match="窗口尺寸"):
        album.join_frames([f0, f1])


def test_nameplates_ignores_top_and_bottom_hud_circles():
    canvas = np.full((700, 1280, 3), 242, dtype=np.uint8)
    # Fake dark 30x30 icons in top HUD (y=20..50) and bottom HUD (y=630..660)
    canvas[20:50, 80:110] = 30
    canvas[630:660, 80:110] = 30
    # Real group anchor inside list viewport
    canvas[120:150, 80:110] = 35
    # Unlocked slot at row 1 (y = 135 + 194 = 329, x = 167)
    canvas[322:336, 130:200] = 40

    patches = list(album.nameplates(canvas, "fish"))
    assert len(patches) == 1
    assert patches[0].base is None


def test_title_retries_until_expected_tab_appears_and_separates_popup_budget(
    tmp_path, monkeypatch
):
    monkeypatch.setattr(album, "data_directory", lambda _root: tmp_path)
    popup_states = iter([True, True, False, False, False])
    dismissed = {"count": 0}
    monkeypatch.setattr(album, "has_reward_popup", lambda _rt, _f: next(popup_states, False))
    monkeypatch.setattr(
        album,
        "dismiss_encyclopedia_reward",
        lambda _rt: dismissed.__setitem__("count", dismissed["count"] + 1) or True,
    )

    rt = Mock()
    rt.stopped = False
    rt.viewport = GameViewport((1920, 1080), top=0, height=1080)
    frame = np.zeros((720, 1280, 3), dtype=np.uint8)
    rt.capture.return_value = frame
    rt.ocr.side_effect = [
        [Mock(text="生物 水生 76/76")],
        [Mock(text="生物 水生 76/76")],
        [Mock(text="生物 陆地 48/96")],
    ]
    scanner = album.Scanner(rt, "e" * 32, 1)

    _, _, text, count = scanner.title(expected="陆地")
    assert text == "生物 陆地 48/96"
    assert count == 48
    assert dismissed["count"] == 2
    assert rt.ocr.call_count == 3


def test_run_executes_serially_skips_zero_count_and_retries_home_return(
    tmp_path, monkeypatch
):
    monkeypatch.setattr(album, "data_directory", lambda _root: tmp_path)
    monkeypatch.setattr(album, "has_reward_popup", lambda _rt, _f: False)

    main_thread = get_ident()
    ocr_threads: list[int] = []

    frame = np.full((720, 1280, 3), 240, dtype=np.uint8)
    canvas = np.full((720, 1280, 3), 242, dtype=np.uint8)
    canvas[120:150, 80:110] = 35
    canvas[322:336, 130:200] = 40
    canvas[210:275, 135:195] = (30, 200, 240)

    context = Mock()

    def fake_run_recognition(entry, img, override):
        ocr_threads.append(get_ident())
        return SimpleNamespace(
            filtered_results=[OCRResult(text="草鱼", score=0.99, box=Rect(x=0, y=0, w=10, h=10))],
            all_results=[],
            best_result=None,
        )

    context.run_recognition.side_effect = fake_run_recognition

    rt = Mock()
    rt.stopped = False
    rt.context = context
    rt.viewport = GameViewport((1920, 1080), top=0, height=1080)
    rt.capture.return_value = frame
    rt.click.return_value = True
    rt.find_text.return_value = None

    scanner = album.Scanner(rt, "f" * 32, 1, section_keys=("creature", "dishes"))

    home_sequence = iter(
        [
            (True, frame),   # initial creature home check
            (False, None),   # first return click misses
            (True, frame),   # second return click succeeds
            (True, frame),   # dishes home check
        ]
    )
    monkeypatch.setattr(scanner, "_is_main_home", lambda: next(home_sequence))

    title_sequence = iter(
        [
            (frame, canvas, "生物 水生 1/76", 1),
            (frame, canvas, "生物 陆地 0/96", 0),
            (frame, canvas, "生物 陆地 0/96", 0),  # count==0 confirmation
            (frame, canvas, "生物 海岸 0/20", 0),
            (frame, canvas, "生物 海岸 0/20", 0),  # count==0 confirmation
            (frame, canvas, "菜肴 1/146", 1),
        ]
    )
    monkeypatch.setattr(scanner, "title", lambda expected=None: next(title_sequence))

    walked_tabs: list[tuple[str, bool]] = []

    def fake_walk(norm, uniform, name, down):
        walked_tabs.append((name, down))
        return norm, uniform, [canvas] if down else []

    monkeypatch.setattr(scanner, "walk", fake_walk)

    scanner.run()

    context.clone.assert_not_called()
    assert ocr_threads == [main_thread, main_thread]
    assert walked_tabs == [("水生", False), ("水生", True), ("菜肴", False), ("菜肴", True)]
    cache = json.loads(scanner.path.read_text(encoding="utf8"))
    assert cache["status"] == "succeeded"
    assert cache["results"] == {
        "fish": {"count": 1, "names": ["草鱼"]},
        "land": {"count": 0, "names": []},
        "star": {"count": 0, "names": []},
        "dishes": {"count": 1, "names": ["草鱼"]},
    }


def test_action_preserves_task_stopped_reason_and_handles_stop_race(
    tmp_path, monkeypatch
):
    monkeypatch.setattr(album, "data_directory", lambda _root: tmp_path)
    action = album.AlbumSyncAction()
    raw_run = getattr(action.run, "__wrapped__")
    argv = SimpleNamespace(
        node_name="AlbumSync",
        custom_action_param=json.dumps(
            {"session": "1" * 32, "speed": None, "sections": ["creature"]}
        ),
    )

    rt_stopped_reason = Mock(stopped=False)
    monkeypatch.setattr(album, "Runtime", lambda _ctx: rt_stopped_reason)
    monkeypatch.setattr(
        album.Scanner,
        "run",
        lambda self: (_ for _ in ()).throw(TaskStopped("窗口分辨率不受支持")),
    )
    with pytest.raises(TaskStopped, match="窗口分辨率不受支持"):
        raw_run(action, Mock(), argv)
    cache = json.loads((tmp_path / "cache" / "album-sync.json").read_text(encoding="utf8"))
    assert cache["status"] == "stopped"
    assert cache["lines"][-1] == "窗口分辨率不受支持"

    # Non-fatal exception raised after stop flag is set is classified as stopped, not failed.
    rt_race = Mock(stopped=True)
    monkeypatch.setattr(album, "Runtime", lambda _ctx: rt_race)
    monkeypatch.setattr(
        album.Scanner,
        "run",
        lambda self: (_ for _ in ()).throw(RuntimeError("拖动失败")),
    )
    with pytest.raises(TaskStopped):
        raw_run(action, Mock(), argv)
    cache = json.loads((tmp_path / "cache" / "album-sync.json").read_text(encoding="utf8"))
    assert cache["status"] == "stopped"
    assert cache["lines"][-1] == "图鉴同步已停止。"

    # Terminal cache OSError must not mask TaskStopped.
    monkeypatch.setattr(
        album.Scanner,
        "report",
        lambda self, *args, **kwargs: (_ for _ in ()).throw(PermissionError("locked")),
    )
    with pytest.raises(TaskStopped):
        raw_run(action, Mock(), argv)
    assert rt_race.log.called


def test_ocr_and_navigation_share_one_thread_and_cache_before_switch(creature_scanner):
    scanner = creature_scanner
    thread = get_ident()
    events = []

    def recognize(*args):
        assert get_ident() == thread
        events.append("ocr")

    def click(*args, **kwargs):
        assert get_ident() == thread
        cache = json.loads(scanner.path.read_text(encoding="utf8"))
        events.append(list(cache["results"]))
        return True

    scanner.rt.context.run_recognition.side_effect = recognize
    scanner.rt.click.side_effect = click
    scanner.run()
    scanner.rt.context.clone.assert_not_called()
    assert events == ["ocr", ["fish"], "ocr", ["fish", "land"], "ocr"]
    assert scanner.status == "succeeded"


def test_stop_during_ocr_does_not_publish_partial_tab_or_click(creature_scanner):
    scanner = creature_scanner

    def stop(*args):
        scanner.rt.stopped = True

    scanner.rt.context.run_recognition.side_effect = stop
    with pytest.raises(album.TaskStopped):
        scanner.run()
    scanner.rt.click.assert_not_called()
    assert not scanner.results


def test_ocr_error_aborts_before_switch(creature_scanner):
    scanner = creature_scanner
    scanner.rt.context.run_recognition.side_effect = ValueError("OCR failed")
    with pytest.raises(ValueError, match="OCR failed"):
        scanner.run()
    scanner.rt.click.assert_not_called()
    assert not scanner.results


def test_selected_creature_tab_only(creature_scanner):
    scanner = creature_scanner
    scanner.creature_tabs = frozenset({"land"})
    scanner.rt.context.run_recognition.return_value = None
    scanner.run()
    assert list(scanner.results) == ["land"]
    scanner.rt.click.assert_called_once_with(640, 45, post_delay=1.0)
    assert [call.args[2] for call in scanner.walk.call_args_list] == ["陆地", "陆地"]


def test_all_skipped_needs_two_matching_headers_and_no_swipes(creature_scanner):
    scanner = creature_scanner
    scanner.creature_tabs = frozenset({"fish"})
    scanner.creature_counts = {"fish": {"owned": 1, "total": 139}}
    first = next(scanner.title.side_effect)
    scanner.title.side_effect = [first, first]
    scanner.run()
    scanner.walk.assert_not_called()
    scanner.rt.click.assert_not_called()
    scanner.rt.context.run_recognition.assert_not_called()
    scanner.rt.context.clone.assert_not_called()
    cache = json.loads(scanner.path.read_text(encoding="utf8"))
    assert cache["status"] == "succeeded"
    assert cache["results"] == {}
    assert cache["skipped"] == {"fish": 1}


def test_mixed_scan_publishes_only_changed_tabs(creature_scanner):
    scanner = creature_scanner
    scanner.creature_counts = {
        "fish": {"owned": 1, "total": 139},
        "land": {"owned": 0, "total": 96},
        "star": {"owned": 1, "total": 82},
    }
    fish, land, shore = scanner.title.side_effect
    scanner.title.side_effect = [fish, fish, land, shore, shore]
    scanner.rt.context.run_recognition.return_value = None
    scanner.run()
    cache = json.loads(scanner.path.read_text(encoding="utf8"))
    assert cache["status"] == "succeeded"
    assert cache["skipped"] == {"fish": 1, "star": 1}
    assert list(cache["results"]) == ["land"]
    assert [call.args[2] for call in scanner.walk.call_args_list] == ["陆地", "陆地"]


def test_changed_second_read_forces_scan(creature_scanner):
    scanner = creature_scanner
    scanner.creature_tabs = frozenset({"fish"})
    scanner.creature_counts = {"fish": {"owned": 1, "total": 139}}
    first = next(scanner.title.side_effect)
    scanner.title.side_effect = [first, (*first[:2], "水生生物 2/139", 2)]
    scanner.rt.context.run_recognition.return_value = None
    scanner.run()
    assert scanner.results["fish"]["count"] == 2
    assert scanner.skipped == {}


@pytest.mark.parametrize("local", [None, {}, {"owned": True, "total": 139},
    {"owned": 1, "total": 138}, {"owned": 0, "total": 139}])
def test_incomplete_or_mismatched_counts_force_scan(creature_scanner, local):
    scanner = creature_scanner
    scanner.creature_counts = {"fish": local}
    assert not scanner._matches_local("fish", "水生生物 1/139", 1)


def test_invalid_selection_does_not_start_navigation(tmp_path, monkeypatch):
    monkeypatch.setattr(album, "data_directory", lambda _root: tmp_path)
    rt = Mock(stopped=False)
    scanner = album.Scanner(rt, "a" * 32, 1, creature_tabs=["unknown"])
    with pytest.raises(ValueError, match="至少选择"):
        scanner.run()
    rt.capture.assert_not_called()


def test_nameplates_masks_new_badge_on_locked_dish_keeps_pale_dish_and_excludes_bottom_hud():
    canvas = np.full((600, 1280, 3), 242, dtype=np.uint8)
    # Group anchor at cy=135 -> row 1 at y=329, row 2 at y=527 (inside bottom 70px HUD zone: 600-70-20=510)
    canvas[120:150, 80:110] = 35
    # Slot 0 (x=167): pale unlocked dish (15x15 = 225 saturated pixels in icon center, well outside badge)
    canvas[235:250, 150:165] = (180, 160, 240)
    # Slot 1 (x=351): grayscale locked dish WITH bright yellow "新" badge in top-right corner [:34, -40:]
    canvas[210:275, 310:370] = (150, 150, 150)
    canvas[201:233, 375:410] = (0, 220, 255)  # yellow badge in top-right corner of icon [201:287, 291:411]
    # Row 2 (y=527, inside bottom HUD exclusion zone >= 510): colorful bottom HUD badge must be ignored
    canvas[405:470, 130:195] = (30, 200, 240)

    patches = list(album.nameplates(canvas, "dishes"))
    assert len(patches) == 1


def test_ensure_main_home_recovers_from_subpage_and_rejects_overworld(tmp_path, monkeypatch):
    monkeypatch.setattr(album, "data_directory", lambda _root: tmp_path)
    monkeypatch.setattr(album, "has_reward_popup", lambda _rt, _f: False)
    rt = Mock(stopped=False, viewport=album.REFERENCE_VIEWPORT)
    rt.click.return_value = True
    subpage = np.full((720, 1280, 3), 200, dtype=np.uint8)
    home = np.full((720, 1280, 3), 240, dtype=np.uint8)
    rt.capture.side_effect = [subpage, subpage, subpage, subpage, home]
    rt.ocr.side_effect = [
        [Mock(text="生物 陆地 48/96")],
        [Mock(text="生物 陆地 48/96")],
        [Mock(text="生物 陆地 48/96")],
        [Mock(text="生物 陆地 48/96")],
        [Mock(text="生物 陆地 48/96")],  # _is_encyclopedia_subpage check
        [Mock(text="万象收藏")],         # after back click
    ]
    scanner = album.Scanner(rt, "1" * 32, 1)
    result = scanner._ensure_main_home()
    assert result is home
    rt.click.assert_called_once_with(1222, 40, post_delay=1.0)

    # Non-encyclopedia screen must not be clicked blindly
    rt_world = Mock(stopped=False, viewport=album.REFERENCE_VIEWPORT)
    rt_world.capture.return_value = subpage
    rt_world.ocr.return_value = [Mock(text="Lv.32 小镇广场")]
    scanner_world = album.Scanner(rt_world, "2" * 32, 1)
    with pytest.raises(ValueError, match="打开万象收藏首页"):
        scanner_world._ensure_main_home()
    rt_world.click.assert_not_called()


def test_return_to_main_home_waits_for_slow_transition_without_double_clicking(
    tmp_path, monkeypatch
):
    monkeypatch.setattr(album, "data_directory", lambda _root: tmp_path)
    monkeypatch.setattr(album, "has_reward_popup", lambda _rt, _f: False)
    rt = Mock(stopped=False, viewport=album.REFERENCE_VIEWPORT)
    rt.click.return_value = True
    fade_frame = np.zeros((720, 1280, 3), dtype=np.uint8)
    home_frame = np.full((720, 1280, 3), 240, dtype=np.uint8)
    scanner = album.Scanner(rt, "3" * 32, 1)

    home_checks = iter([(False, fade_frame), (True, home_frame)])
    monkeypatch.setattr(scanner, "_is_main_home", lambda: next(home_checks))
    monkeypatch.setattr(scanner, "_is_encyclopedia_subpage", lambda _f: False)

    returned = scanner._return_to_main_home()
    assert returned is home_frame
    # Clicked exactly once: waiting for transition avoided clicking "Exit" on main home.
    rt.click.assert_called_once_with(1222, 40, post_delay=1.0)
    rt.sleep.assert_called_once_with(0.6)


def test_recognize_releases_frame_references_and_accepts_tuple_creature_tabs(
    tmp_path, monkeypatch
):
    import gc
    import weakref

    monkeypatch.setattr(album, "data_directory", lambda _root: tmp_path)
    scanner = album.Scanner(
        Mock(stopped=False),
        "4" * 32,
        1,
        section_keys=("creature",),
        creature_tabs=("fish", "star"),
    )
    assert scanner.creature_tabs == frozenset({"fish", "star"})

    class TrackableFrame(np.ndarray):
        pass

    wref_box: list[weakref.ReferenceType[TrackableFrame]] = []

    def make_frames_only():
        arr = np.zeros((720, 1280, 3), dtype=np.uint8).view(TrackableFrame)
        wref_box.append(weakref.ref(arr))
        return [arr]

    alive_during_ocr: list[bool] = []

    class DirectCheckingReader:
        def read_name(self, _patch):
            gc.collect()
            alive_during_ocr.append(wref_box[0]() is not None)
            return "草鱼"

    monkeypatch.setattr(album, "nameplates", lambda image, tab: [image[:20, :20].copy()])
    # Passing directly from factory (as Scanner.run does) frees frames before serial OCR
    # without mutating caller-owned lists in place.
    scanner.recognize(DirectCheckingReader(), "fish", make_frames_only(), 1)  # type: ignore[arg-type]
    assert alive_during_ocr == [False]

    caller_list = [np.zeros((720, 1280, 3), dtype=np.uint8)]
    reader = Mock()
    reader.read_name.return_value = "草鱼"
    scanner.recognize(reader, "fish", caller_list, 1)
    assert len(caller_list) == 1


def test_plant_entry_accepts_tab_keyword_and_retries_swallowed_pill_click(
    tmp_path, monkeypatch
):
    monkeypatch.setattr(album, "data_directory", lambda _root: tmp_path)
    monkeypatch.setattr(album, "has_reward_popup", lambda _rt, _f: False)
    frame = np.full((720, 1280, 3), 240, dtype=np.uint8)
    rt = Mock(stopped=False, viewport=album.REFERENCE_VIEWPORT)
    rt.click.return_value = True
    rt.context = Mock()
    rt.context.run_recognition.return_value = None
    scanner = album.Scanner(rt, "5" * 32, 1, section_keys=("plant",))
    monkeypatch.setattr(scanner, "_ensure_main_home", lambda: frame)
    monkeypatch.setattr(scanner, "_click_home_section", Mock())
    monkeypatch.setattr(scanner, "walk", Mock(return_value=(frame, frame, [frame])))
    monkeypatch.setattr(album, "nameplates", lambda image, tab: [image[:20, :20]])

    title_calls = iter(
        [
            # Plant breadcrumb "植物" omitted by OCR, only "作物" visible
            (frame, frame, "作物 1/28", 1),
            # First pill click to "花" swallowed -> raises ValueError
            ValueError("未识别到花"),
            # Retry pill click succeeds
            (frame, frame, "花 1/93", 1),
        ]
    )

    def fake_title(expected=None):
        item = next(title_calls)
        if isinstance(item, Exception):
            raise item
        return item

    monkeypatch.setattr(scanner, "title", fake_title)
    scanner.run()
    assert list(scanner.results) == ["crop", "flower"]
    assert rt.click.call_count == 2


def test_action_broken_ipc_stopped_check_still_writes_failed_terminal(tmp_path, monkeypatch):
    monkeypatch.setattr(album, "data_directory", lambda _root: tmp_path)
    action = album.AlbumSyncAction()
    raw_run = getattr(action.run, "__wrapped__")
    argv = SimpleNamespace(
        node_name="AlbumSync",
        custom_action_param=json.dumps({"session": "6" * 32, "speed": 1, "sections": ["dishes"]}),
    )

    class BrokenRuntime:
        log = Mock()

        @property
        def stopped(self):
            raise RuntimeError("ZMQ broken")

    broken_rt = BrokenRuntime()
    monkeypatch.setattr(album, "Runtime", lambda _ctx: broken_rt)
    monkeypatch.setattr(
        album.Scanner,
        "run",
        lambda self: (_ for _ in ()).throw(RuntimeError("IPC断连")),
    )
    assert raw_run(action, Mock(), argv) is False
    cache = json.loads((tmp_path / "cache" / "album-sync.json").read_text(encoding="utf8"))
    assert cache["status"] == "failed"
    assert cache["lines"][-1] == "IPC断连"


def test_join_frames_stitches_periodic_locked_rows_scrolled_by_one_pitch():
    rng = np.random.default_rng(31)
    # Build a repeating 198px row pattern (simulating all-locked "???" cards) across the
    # template band, with a distinct left group anchor marker that scrolls down by 198px.
    row_tile = rng.integers(80, 210, (198, 1080, 3), dtype=np.uint8)
    canvas = np.full((1200, 1280, 3), 240, dtype=np.uint8)
    for r in range(5):
        y0 = 100 + r * 198
        canvas[y0 : y0 + 198, 90:1170] = row_tile
    # Distinct group anchor marker inside left strip (x=80..110) outside template band's x>=90?
    # Note template band is x=90..1170, while unchanged() marker strip is x=75..235.
    # Place anchor at x=78..88 (visible to unchanged(), outside matchTemplate x>=90).
    canvas[260:290, 78:89] = 20
    f0 = canvas[:800].copy()
    f1 = canvas[198:998].copy()
    stitched = album.join_frames([f0, f1])
    assert stitched.shape == (998, 1280, 3)


def test_join_frames_raises_when_band1_static_bar_masks_overscroll():
    rng = np.random.default_rng(43)
    # Two unrelated textured views (simulating overscroll past max_shift), sharing
    # an identical stationary overlay inside Band 1 (y=550..690).
    f0 = np.full((800, 1280, 3), 240, dtype=np.uint8)
    f1 = np.full((800, 1280, 3), 240, dtype=np.uint8)
    f0[120:540, 120:1120] = rng.integers(20, 230, (420, 1000, 3), dtype=np.uint8)
    f1[120:540, 120:1120] = rng.integers(20, 230, (420, 1000, 3), dtype=np.uint8)
    static_bar = rng.integers(40, 200, (140, 1080, 3), dtype=np.uint8)
    f0[550:690, 90:1170] = static_bar
    f1[550:690, 90:1170] = static_bar

    with pytest.raises(ValueError, match="画面重叠不足"):
        album.join_frames([f0, f1])
