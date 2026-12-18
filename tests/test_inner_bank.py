"""Synthetic segmented ponds and integration with the existing fishing loop."""

import json
from pathlib import Path
from unittest.mock import Mock, patch

import cv2
import numpy as np
import pytest

from maapetit.agent.action import inland_lake_fishing as pond
from maapetit.agent.inland_ai import InlandSegResult
from maapetit.agent.navigation.inner_bank import InnerBankRoute
from maapetit.agent.task_control import TaskStopped


def _pools(lip=588, *, mirror=False):
    water = np.zeros((720, 1280), np.uint8)
    water[:320, :lip] = 255
    water[500:, :lip] = 255
    return water[:, ::-1].copy() if mirror else water


@pytest.mark.parametrize("sign", [1, -1])
@pytest.mark.parametrize("height", [720, 800])
def test_follow_inner_lip_in_either_direction_without_filling_the_cast_mask(sign, height):
    water = cv2.resize(_pools(mirror=sign < 0), (1280, height), interpolation=cv2.INTER_NEAREST)
    original = water.copy()
    route = InnerBankRoute()
    straight = route.plan(water)
    assert straight.found and not straight.at_dead_end and route.inward == sign
    assert abs(straight.bearing_deg) < 5 and abs(straight.preview_bearing_deg) < 5
    assert straight.reach_px > 235 and straight.dist_to_line_px < 8
    assert np.array_equal(water, original)
    assert not route.plan(None).found
    corner = _pools(mirror=sign < 0)
    corner[:296] = 255
    turn = route.plan(corner)
    assert turn.found and sign * turn.bearing_deg > 34 and route.inward == sign


@pytest.mark.parametrize("sign", [1, -1])
def test_rejoin_before_casting_and_resume_the_same_lap(sign):
    route = InnerBankRoute()
    bank = _pools(mirror=sign < 0)
    assert route.plan(bank).found
    spur = _pools(840, mirror=sign < 0)
    assert not route.plan(spur).found
    assert 0 < route.rejoin_dx * sign <= 144
    assert not route.plan(None).found and not route.rejoin_dx
    assert route.plan(bank).found and route.inward == sign and not route.rejoin_dx


def test_no_crossing_water_or_switching_to_a_distant_shore():
    route = InnerBankRoute()
    assert route.plan(_pools()).found
    water = _pools(850)
    water[416:478, 690:722] = 255
    assert not route.plan(water).found and route.rejoin_dx == 0
    for mask in (np.zeros_like(water), np.full_like(water, 255), _pools(100)):
        assert not route.plan(mask).found and not route.rejoin_dx
    assert route.inward == 1
    assert not InnerBankRoute().plan(_pools() | _pools(mirror=True)).found


def test_side_step_releases_binding_on_task_stop():
    patrol = pond._ContinuousLinePatrol()
    patrol.inner_bank = InnerBankRoute(inward=-1, rejoin_dx=-100)
    adapter = Mock()
    adapter.wait.side_effect = TaskStopped("stop")
    with patch.object(patrol, "sync_sprint"), patch.object(pond, "release_binding") as release:
        with pytest.raises(TaskStopped):
            patrol.rejoin_bank(Mock(stopped=False), adapter, _pools(), 1.0)
    adapter.bindings.get.assert_called_once_with("left")
    release.assert_called_once_with(adapter, adapter.bindings.get.return_value)


def _run(monkeypatch, masks, params, *, model=True):
    frame = np.zeros((720, 1280, 3), np.uint8)
    runtime = Mock(stopped=False, capture_horizontal_scale=1.0, capture_vertical_scale=1.0)
    runtime.capture.return_value = frame
    adapter = Mock()
    tracker = Mock()
    tracker.fish_rarity = {}

    def make_tracker(mode, *, meta, **kwargs):
        tracker.meta = meta
        return tracker

    monkeypatch.setattr(pond, "FishingSessionTracker", make_tracker)
    detector = Mock(return_value=[])
    seg = Mock(backend="test")
    seg.segment.side_effect = [
        InlandSegResult(np.zeros_like(w), w, 0, int(np.count_nonzero(w))) if w is not None else None
        for w in masks
    ]
    for name in ("_clear_startup_blocking_popup", "pitch_to_top_down", "ensure_walk_mode",
                 "_emit_inland_telemetry", "CoastalSampleCollector", "relative_camera"):
        monkeypatch.setattr(pond, name, Mock())
    monkeypatch.setattr(pond, "ensure_fishing_rod_equipped", Mock(return_value=True))
    monkeypatch.setattr(pond, "_guard_patrol_frame", Mock(return_value=("ok", frame)))
    monkeypatch.setattr(pond, "_safe_is_sprinting", Mock(return_value=False))
    pulse = Mock()
    monkeypatch.setattr(pond, "_hold_keys_pulse", pulse)
    result = pond.run_inland_lake_fishing(
        runtime, adapter, params, fishing_vision=Mock(bite_ready=True), coastal_vision=Mock(reticle_ready=True),
        food_vision=Mock(), dialogue_detector=Mock(), network_guard=Mock(), fish_detector_fn=detector,
        inland_segmenter=seg if model else None,
    )
    return result, pulse, detector, tracker


@pytest.mark.parametrize("mirror", [False, True])
def test_wrong_turn_is_bounded_and_never_reported_as_success(monkeypatch, mirror):
    result, pulse, detector, tracker = _run(
        monkeypatch, [_pools(mirror=mirror)] + [_pools(840, mirror=mirror)] * 5,
        {"patrol_strategy": "inner_bank", "target_quality": "gold_only"},
    )
    assert not result.succeeded and result.stop_reason == "bank_rejoin_failed"
    assert tracker.meta["patrol_strategy"] == "inner_bank"
    assert pulse.call_count == 4 and not detector.called
    assert all(c.args[1] == (("left",) if mirror else ("right",)) for c in pulse.call_args_list)
    assert tracker.finish.call_args.kwargs["status"] == "stopped"


def test_missing_segmentation_stops_without_a_blind_walk_or_cast(monkeypatch):
    monkeypatch.setattr(pond, "_clear_line_loss_popup", Mock(return_value=False))
    monkeypatch.setattr(pond._ContinuousLinePatrol, "_pulse_forward", Mock(side_effect=AssertionError))
    result, pulse, detector, tracker = _run(
        monkeypatch, [_pools()] + [None] * 20, {"patrol_strategy": "inner_bank"},
    )
    assert not result.succeeded and result.stop_reason == "bank_lost"
    assert not pulse.called and not detector.called
    assert tracker.finish.call_args.kwargs["status"] == "stopped"


def test_unconfirmed_start_does_not_begin_a_lap(monkeypatch):
    result, pulse, detector, tracker = _run(monkeypatch, [None], {"patrol_strategy": "inner_bank"})
    assert not result.succeeded and result.stop_reason == "no_start_bank"
    assert not pulse.called and not detector.called
    assert tracker.finish.call_args.kwargs["status"] == "stopped"


def test_missing_model_declines_inner_bank(monkeypatch):
    result, *_ = _run(monkeypatch, [], {"patrol_strategy": "inner_bank"}, model=False)
    assert not result.succeeded and result.stop_reason == "missing_water_model"


@pytest.mark.parametrize("params", [
    {},
    {"patrol_strategy": "white_line"},
    {"patrol_strategy": "unknown"},
    {"patrol_strategy": "inner_bank", "route_end_mode": "stop"},
])
def test_default_and_explicit_stop_keep_the_white_line(monkeypatch, params):
    with patch.object(InnerBankRoute, "plan", side_effect=AssertionError):
        # No painted line in the frame. The usual white-line startup check must run.
        result, pulse, _, tracker = _run(monkeypatch, [_pools()], {**params, "align_camera": False})
    assert not result.succeeded and result.stop_reason == "no_start_line"
    assert tracker.meta["patrol_strategy"] == "white_line"
    assert not pulse.called


def test_option_is_scoped_to_inland_and_defaults_to_white_line():
    root = Path(__file__).resolve().parents[1]
    cfg = json.loads((root / "tasks/Fishing.json").read_text("utf-8"))
    key = "InlandLakeFishing_PatrolStrategy"
    assert [t["name"] for t in cfg["task"] if key in t.get("option", [])] == ["fishing_inland_lake"]
    option = cfg["option"][key]
    assert option["default_case"] == "white_line"
    assert {"white_line", "inner_bank"} <= {case["name"] for case in option["cases"]}
    for case in option["cases"]:
        assert case["pipeline_override"] == {
            "MaaPetit_InlandLakeFishing": {"custom_action_param": {"patrol_strategy": case["name"]}}
        }
