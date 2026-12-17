"""自动吃食物进食前空闲守卫（防工具/界面遮挡吞 Z）专项回归测试。"""
from __future__ import annotations

import json
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import numpy as np

from maapetit.agent.action import bazaar_bridge_fishing as bf_mod
from maapetit.agent.action import coastal_fishing as cf_mod
from maapetit.agent.coastal_ai import PierAbsent
from maapetit.agent.daily import exploration as exp_mod
from maapetit.agent import ui_overlays as overlays
from maapetit.agent import fishing_shared as fs_mod
from maapetit.agent import fishing_vision as fv_mod
from maapetit.agent.stamina import engine as food_mod
from maapetit.agent.food_vision import FoodStatus, VK_Z, perform_safe_eat
from maapetit.agent.game_keys import Binding
from maapetit.agent.game_view import DisplayProfile
from maapetit.agent.navigation import controller as nav_ctrl


class _ClockRuntime:
    """带可控虚拟时钟的轻量 Runtime 测试桩。"""

    def __init__(self, frames: list[str], *, ocr_by_frame: dict | None = None) -> None:
        self._frames, self._idx = list(frames), 0
        self.ocr_by_frame = ocr_by_frame or {}
        self.stopped, self.now = False, 0.0
        self.keys: list[int] = []; self.logs: list[str] = []

    def capture(self):
        if self._idx < len(self._frames):
            cur = self._frames[self._idx]; self._idx += 1; return cur
        return self._frames[-1] if self._frames else None

    def sleep(self, sec: float) -> None: self.now += max(0.0, float(sec))
    def press_key(self, vk: int | str, post_delay: float = 0.0) -> None:
        self.keys.append(VK_Z if vk == "food" else int(vk))
        self.now += max(0.0, float(post_delay))
    def diagnostic(self, *args, **kwargs): pass
    def ocr(self, *, roi=None, frame=None): return list(self.ocr_by_frame.get(frame, ()))
    def find_text(self, *_a, **_kw): return None
    def click(self, *_a, **_kw) -> None: pass
    def log(self, msg: str, **_kw) -> None: self.logs.append(str(msg))


class _MapFoodVision:
    toast_ready = True
    ready = True
    def __init__(self, mapping: dict[str, tuple[bool, bool, bool] | tuple[bool, bool, bool, bool]]) -> None: self.mapping = mapping
    def is_hud_visible(self, frame) -> bool: return bool(self.mapping[str(frame)][0])
    def eat_rejected(self, frame) -> bool: return frame == "blocked"
    def inspect(self, frame) -> FoodStatus:
        row = self.mapping[str(frame)]
        return FoodStatus(hud_visible=row[0], hunger_zero=row[1], food_configured=row[2], low_stamina_toast=bool(row[3]) if len(row) >= 4 else False)


class TestFishingPreEatRecovery(unittest.TestCase):
    def setUp(self) -> None:
        from tests._fishing_fakes import FakeFishingVision, FakeForegroundInput

        self.rt = _ClockRuntime([])
        self.records = []
        self.metrics = fs_mod.FishingEatMetrics()
        self.rt.diagnostic = lambda *args, **kw: self.records.append((args, kw))
        self.adapter = FakeForegroundInput()
        self.food = _MapFoodVision({
            "busy": (True, True, True), "hidden": (False, False, False),
            "zero": (True, True, True), "empty": (True, True, False), "full": (True, False, True),
            "popup": (True, True, True), "map": (True, True, True),
        })
        self.fish = FakeFishingVision(tool_tab_ready=True, tool_visible_fn=lambda f: f != "busy")
        self.enterContext(patch.object(food_mod, "task_time", SimpleNamespace(monotonic=lambda: self.rt.now)))
        self.enterContext(patch.object(overlays, "is_map_overlay_frame", side_effect=lambda f: f == "map"))
        self.enterContext(patch.object(overlays, "_is_map_blocking", side_effect=lambda rt, f: f == "map"))
        self.enterContext(patch.object(overlays, "detect_incoming_call_popup", return_value=None))
        self.enterContext(patch.object(overlays, "has_blocking_popup_cue", side_effect=lambda f: f == "popup"))
        self.dismiss = self.enterContext(patch.object(overlays, "dismiss_blocking_popup", return_value=(True, "full")))

    def eat(self, *, toast=False):
        return fs_mod._perform_fishing_eat(
            self.rt, self.food, "busy", self.fish, None, adapter=self.adapter,
            mode=fs_mod.FishingModeConfig("鱼塘"), cast_strategy_key="flick_cast",
            toast_check=(lambda _: False) if toast else None, eat_metrics=self.metrics,
        )

    def test_first_toast_waits_for_visible_slot_even_when_tool_is_idle(self) -> None:
        self.rt.capture = lambda: "hidden" if self.rt.now < 2 else ("full" if self.rt.keys else "zero")
        self.assertEqual(self.eat(toast=True), (True, 1, "full", ""))
        self.assertEqual(self.rt.keys, [VK_Z])
        self.assertGreaterEqual(self.rt.now, 2.35)
        self.assertEqual(self.records, [])

    def test_single_frame_glitches_do_not_stop_or_skip_meal(self) -> None:
        frames = iter(["empty", "full", "zero", "hidden", "zero", "zero"])
        seen = []
        def capture():
            if self.rt.now < 5.2:
                return "busy"
            if self.rt.keys:
                return "full"
            seen.append(next(frames))
            return seen[-1]
        self.rt.capture = capture
        self.assertEqual(self.eat(toast=True), (True, 1, "full", ""))
        self.assertEqual(len(seen), 6)
        self.assertEqual(self.rt.keys, [VK_Z])
        self.assertEqual(len(self.records), 1)

    def test_empty_after_timeout_skips_final_error_bundle(self) -> None:
        self.rt.capture = lambda: "busy" if self.rt.now < 5.6 else "empty"
        self.assertFalse(self.eat()[0])
        self.assertGreaterEqual(self.rt.now, 5.95 - 1e-6)
        self.assertEqual(self.rt.keys, [])
        self.assertEqual([args[0] for args, _ in self.records], ["pre_eat_timeout"])
        self.assertEqual(self.metrics.failure, "eat_food_empty")
        self.assertEqual(self.metrics.counts["precheck_timeouts"], 1)

    def test_alternating_empty_and_ready_never_overruns_budget(self) -> None:
        frames = iter(["empty", "zero"] * 60)
        self.rt.capture = lambda: next(frames)
        self.assertFalse(self.eat()[0])
        self.assertAlmostEqual(self.rt.now, 13.2)
        self.assertEqual(self.rt.keys, [])
        self.assertEqual(len(self.records), 2)

    def test_first_timeout_popup_work_uses_shared_budget(self) -> None:
        times = []
        def slow_popup(*args, **kwargs):
            times.append(self.rt.now)
            self.rt.sleep(1.5)
            return False, "popup"
        self.dismiss.side_effect = slow_popup
        self.rt.capture = lambda: "popup"
        self.assertFalse(self.eat()[0])
        self.assertEqual(times, [5.2])
        self.assertAlmostEqual(self.rt.now, 13.2)
        self.assertEqual(self.rt.keys, [])

    def test_popup_replaced_by_map_is_not_clicked(self) -> None:
        self.rt.capture = lambda: "map" if self.records else "popup"
        self.assertFalse(self.eat()[0])
        self.dismiss.assert_not_called()
        self.assertEqual(self.rt.keys, [])

    def test_late_ready_still_requires_settle_and_only_one_press(self) -> None:
        for delay in (5.6, 8.6):
            with self.subTest(delay=delay):
                self.rt.now = 0
                self.rt.keys.clear()
                self.records.clear()
                self.rt.capture = lambda: "busy" if self.rt.now < delay else ("full" if self.rt.keys else "zero")
                self.assertEqual(self.eat(), (True, 1, "full", ""))
                self.assertEqual(self.rt.keys, [VK_Z])
                self.assertGreaterEqual(self.rt.now, delay + 0.35)
                self.assertEqual([args[0] for args, _ in self.records], ["pre_eat_timeout"])

        self.assertEqual(self.metrics.counts["precheck_retry_count"], 3)
        self.assertEqual(self.metrics.counts["precheck_retry_successes"], 2)
        self.assertEqual(self.metrics.counts["precheck_first_retry_ok"], 1)
        self.assertEqual(self.metrics.counts["precheck_second_retry_ok"], 1)
        self.assertNotIn("eat_failure_reason", self.metrics.summary())

    def test_permanent_timeout_saves_two_frames_and_never_presses(self) -> None:
        self.rt.capture = lambda: "busy"
        ok, _, _, reason = self.eat(toast=True)
        self.assertFalse(ok)
        self.assertAlmostEqual(self.rt.now, 13.2)
        self.assertEqual(self.metrics.failure, "eat_tool_busy")
        self.assertEqual(self.metrics.counts["precheck_timeouts"], 3)
        self.assertEqual(self.metrics.counts["precheck_retry_failures"], 1)
        self.assertIn("未确认工具空闲", reason)
        self.assertEqual(fs_mod.fishing_summary_ending("已完成", reason), "进食异常安全停止")
        self.assertEqual(fs_mod.fishing_summary_ending("已停止", reason), "已停止")
        self.assertEqual(self.rt.keys, [])
        self.assertEqual(self.adapter.releases, 1)
        self.assertEqual([args[0] for args, _ in self.records], ["pre_eat_timeout", "pre_eat_failed"])
        detail = self.records[-1][1]["details"]
        self.assertEqual((detail["source"], detail["cast_strategy"], detail["sent"], detail["retries"]),
                         ("toast", "flick_cast", 0, 2))
        self.dismiss.assert_not_called()

    def test_recovered_empty_or_hidden_slot_no_blind_z(self) -> None:
        for state, success, reason in (("full", True, ""), ("empty", False, "未配置食物"),
                                       ("hidden", False, "快捷栏不可见"), ("map", False, "地图")):
            with self.subTest(state=state):
                self.rt.now = 0
                self.rt.capture = lambda: "busy" if self.rt.now < 5.5 else state
                ok, _, _, stop = self.eat(toast=True)
                self.assertEqual(ok, success)
                self.assertIn(reason, stop)
                self.assertEqual(self.rt.keys, [])
        self.dismiss.assert_not_called()

    def test_popup_checked_once_then_fresh_frame(self) -> None:
        self.rt.capture = lambda: "full" if self.dismiss.called else "popup"
        self.assertEqual(self.eat(), (True, 0, "full", ""))
        self.dismiss.assert_called_once()
        self.assertEqual(self.metrics.counts["popup_recoveries"], 1)
        self.assertEqual(self.rt.keys, [])

    def test_stop_during_retry_does_not_save_final_failure(self) -> None:
        def capture():
            self.rt.stopped = self.rt.now >= 6.0
            return "busy"
        self.rt.capture = capture
        self.assertFalse(self.eat()[0])
        self.assertEqual(len(self.records), 1)
        self.assertEqual(self.rt.keys, [])
        self.assertEqual(self.adapter.releases, 0)
        self.assertEqual(self.metrics.summary(), {})

    def test_pond_summary_preserves_counts_and_never_sends_free_text(self) -> None:
        from maapetit.agent import telemetry
        from maapetit.agent.action import inland_lake_fishing as pond

        self.rt.capture = lambda: "hidden"
        self.assertFalse(self.eat(toast=True)[0])
        counters = pond._SessionCounters(eat_metrics=self.metrics, stop_reason="local-only text")
        with telemetry.telemetry_scope() as bag:
            pond._emit_inland_telemetry(
                counters, runtime=self.rt, patrol=SimpleNamespace(grid_steps=10), budget=None,
                target_quality="all", cast_strategy_key="flick_cast", route_end_mode="stop",
                enable_sprint=False, line_model="v4", seg_backend="cpu",
            )
            clean = telemetry._sanitize_value({"metrics": bag})["metrics"]
        self.assertEqual(clean["stop_reason"], "pre_eat_timeout")
        self.assertEqual(clean["eat_failure_reason"], "eat_hud_hidden")
        self.assertEqual(clean["eat_stats"]["timeout_hud_hidden"], 3)
        self.assertNotIn("local-only", json.dumps(clean))
        self.assertEqual(pond._inland_stop_code(counters, True), "stopped")
        self.assertEqual(pond._SessionCounters().eat_metrics.summary(), {})

    def test_failure_code_does_not_depend_on_message(self) -> None:
        diag = food_mod.EatDiagnostics()
        diag.set_failure(food_mod.EatFailure.KEY, "local-only text")
        self.metrics.record_stop(diag.failure_code)
        self.assertEqual(self.metrics.summary(), {"eat_failure_reason": "eat_key_failed"})

    def test_both_entry_points_recheck_a_single_empty_frame(self) -> None:
        mode = fs_mod.FishingModeConfig("鱼塘")
        for fallback in (False, True):
            with self.subTest(fallback=fallback):
                self.rt.keys.clear()
                self.rt.capture = lambda: "full" if self.rt.keys else "zero"
                if fallback:
                    with patch.object(fv_mod, "retract_if_line_still_active", return_value="empty"):
                        result = fs_mod.try_fallback_eat(
                            self.rt, self.food, "empty", auto_eat=True, exhausted_recoveries=0,
                            reason="test", mode=mode, fishing_vision=self.fish,
                            adapter=self.adapter, eat_metrics=self.metrics,
                        )
                    self.assertIsInstance(result, fs_mod.FallbackEatRecovered)
                else:
                    result = fs_mod.ensure_stamina(
                        self.rt, self.adapter, self.food, "empty", auto_eat=True, mode=mode,
                        fishing_vision=self.fish, eat_metrics=self.metrics,
                    )
                    self.assertIsInstance(result, fs_mod.StaminaReady)
                self.assertEqual(self.rt.keys, [VK_Z])
                self.assertEqual(self.records, [])
                self.assertIsNone(self.metrics.failure)

    def test_press_retry_after_rejection_is_not_precheck_retry(self) -> None:
        self.food.mapping["blocked"] = (True, True, True)
        def capture():
            if len(self.rt.keys) > 1:
                return "full"
            return "blocked" if self.rt.keys and self.rt.now < 1.25 else "zero"
        self.rt.capture = capture
        self.assertTrue(self.eat(toast=True)[0])
        self.assertEqual(self.metrics.counts["press_attempts"], 2)
        self.assertEqual(self.metrics.counts["press_retry_count"], 1)
        self.assertEqual(self.metrics.counts["press_retry_successes"], 1)
        self.assertEqual(self.metrics.counts["press_rejections"], 1)
        self.assertNotIn("precheck_retry_count", self.metrics.counts)
        self.assertEqual(self.records, [])

    def test_press_failure_without_precheck_timeout_has_one_final_frame(self) -> None:
        self.rt.capture = lambda: "zero"
        for send, code in ((False, "eat_key_failed"), (True, "eat_recovery_failed")):
            with self.subTest(send=send):
                self.metrics = fs_mod.FishingEatMetrics()
                self.records.clear()
                self.rt.press_key = lambda *a, **kw: send
                self.assertFalse(self.eat(toast=True)[0])
                self.assertEqual(self.metrics.failure, code)
                self.assertEqual(self.metrics.counts["press_retry_failures"], 1)
                self.assertEqual([args[0] for args, _ in self.records], ["pre_eat_failed"])
                self.assertEqual(self.records[0][1]["details"]["sent"], 2 if send else 0)

    def test_timeout_dominant_blocker_is_not_just_last_frame(self) -> None:
        self.rt.capture = lambda: "busy" if self.rt.now < 13.0 else "hidden"
        self.assertFalse(self.eat(toast=True)[0])
        self.assertEqual(self.metrics.counts["timeout_tool_busy"], 3)
        self.assertEqual(self.metrics.failure, "eat_hud_hidden")

    def test_normal_empty_slot_no_failure_screenshot(self) -> None:
        self.rt.capture = lambda: "empty"
        self.assertFalse(self.eat()[0])
        self.assertEqual(self.metrics.failure, "eat_food_empty")
        self.assertEqual(self.records, [])
        self.assertEqual(self.rt.keys, [])


class TestFoodTap(unittest.TestCase):
    def test_food_short_press_uses_one_controller_click_and_honors_stop(self) -> None:
        from maapetit.agent.daily import runtime as runtime_mod
        from maapetit.agent.game_keys import GameKeys

        events = []
        def click(key):
            events.append(key)
            return SimpleNamespace(wait=lambda: SimpleNamespace(succeeded=key == VK_Z))

        rt = object.__new__(runtime_mod.Runtime)
        rt.allow_background = False
        rt.context = SimpleNamespace(tasker=SimpleNamespace(stopping=False))
        rt.game_keys = GameKeys()
        rt.controller = SimpleNamespace(post_click_key=click)
        with patch.object(runtime_mod, "active_session", return_value=None):
            self.assertTrue(rt.press_key("food", post_delay=0))
            rt.game_keys = GameKeys(values={"food": "X"})
            self.assertFalse(rt.press_key("food", post_delay=0))
            rt.context.tasker.stopping = True
            self.assertFalse(rt.press_key("food", post_delay=0))
        self.assertEqual(events, [VK_Z, ord("X")])


class TestPerformSafeEatPrecheck(unittest.TestCase):
    """1. perform_safe_eat 带 pre_eat_ready_fn 时的等待、超时零按 Z、空槽早退、稳定复核与 toast 假阳性防护。"""

    def test_zero_clears_during_settle_or_delayed_recovery_before_retry(self) -> None:
        vision = _MapFoodVision({"zero": (True, True, True), "busy": (False, False, False),
                                 "full": (True, False, True)})
        for frames, expected_keys in ((["full"], []), (["zero", "busy", "busy", "busy", "full"], [VK_Z])):
            rt = _ClockRuntime(frames)
            with patch.object(food_mod, "task_time", SimpleNamespace(monotonic=lambda: rt.now)):
                result = perform_safe_eat(
                    rt, vision, "zero", settle_timeout_s=0.5, poll_interval_s=0.2,
                    pre_eat_ready_fn=lambda f: f != "busy", idle_hud_ready_fn=lambda f: f != "busy",
                    pre_eat_settle_s=0.12,
                )
            self.assertEqual(rt.keys, expected_keys)
            self.assertEqual(result, (True, len(expected_keys), "full"))

    def test_rejected_z_waits_for_clear_and_stable_frame_before_retry(self) -> None:
        vision = _MapFoodVision({"zero": (True, True, True), "blocked": (True, True, True),
                                 "full": (True, False, True)})
        for frames, expected, keys in (
            (["zero", "blocked", "blocked", "zero", "zero", "full"], True, 2),
            (["zero", "blocked"], False, 1),
            (["zero"], False, 2),
        ):
            rt = _ClockRuntime(frames)
            pressed_on = []
            rt.press_key = lambda vk, **kw: pressed_on.append(frames[rt._idx - 1]) or True
            with patch.object(food_mod, "task_time", SimpleNamespace(monotonic=lambda: rt.now)):
                ok, eaten, _ = perform_safe_eat(
                    rt, vision, "zero", settle_timeout_s=0.5, poll_interval_s=0.2,
                    pre_eat_ready_fn=lambda f: True, pre_eat_settle_s=0.35,
                    eat_rejected_fn=vision.eat_rejected,
                )
            self.assertEqual((ok, eaten), (expected, int(expected)))
            self.assertEqual(pressed_on, ["zero"] * keys)
            self.assertTrue(any(("游戏拒绝" if "blocked" in frames else "未观察到进食动画") in m for m in rt.logs))

    def test_rejected_z_followed_by_hidden_slot_is_not_recovery(self) -> None:
        vision = _MapFoodVision({"zero": (True, True, True), "blocked": (True, True, True),
                                 "hidden": (False, False, False), "full": (True, False, True)})
        for frames, goal, count in ((["blocked", "hidden"], False, 1),
                                    (["blocked", "hidden", "zero", "full"], True, 2)):
            rt = _ClockRuntime(frames)
            with patch.object(food_mod, "task_time", SimpleNamespace(monotonic=lambda: rt.now)):
                ok, eaten, _ = perform_safe_eat(
                    rt, vision, "zero", pre_eat_ready_fn=lambda _: True, idle_hud_ready_fn=lambda _: True,
                    eat_rejected_fn=vision.eat_rejected, pre_eat_timeout_s=1.0,
                )
            self.assertEqual((ok, eaten, rt.keys), (goal, int(goal), [VK_Z] * count))

    def test_bag_is_closed_once_and_replaced_only_after_idle_hud(self) -> None:
        vision = _MapFoodVision({"zero": (True, True, True), "bag": (False, False, False),
                                 "full": (True, False, True), "empty": (True, True, False)})
        for frames, expected, keys in (
            (["bag"] * 3 + ["zero", "full"], True, ["food", "menu", "food"]),
            (["bag"] * 3 + ["empty"], False, ["food", "menu"]),
            (["bag"], False, ["food", "menu", "menu"]),
            (["bag"] * 11 + ["zero", "full"], True, ["food", "menu", "menu", "food"]),
            (["bag", "bag", "full"], True, ["food"]),
            ((["bag"] * 3 + ["zero"]) * 2, False, ["food", "menu", "food", "menu"]),
        ):
            rt = _ClockRuntime(frames)
            rt.press_key = lambda key, **kw: rt.keys.append(key) or True
            with (
                patch.object(food_mod, "task_time", SimpleNamespace(monotonic=lambda: rt.now)),
                patch.object(food_mod, "is_food_bag", side_effect=lambda frame, scale: frame == "bag"),
            ):
                ok, eaten, _ = perform_safe_eat(
                    rt, vision, "zero", max_attempts=2,
                    pre_eat_ready_fn=lambda f: f != "bag", idle_hud_ready_fn=lambda f: f != "bag",
                )
            self.assertEqual((ok, eaten, rt.keys), (expected, int(expected), keys))

    def test_bag_opening_limit_survives_new_eat_sessions(self) -> None:
        vision = _MapFoodVision({"zero": (True, True, True), "bag": (False, False, False),
                                 "full": (True, False, True)})
        vision.bag_backoff = food_mod.FoodBagBackoff()
        # A transient nonzero reading after Esc must not reset the failure count.
        for attempt in range(4):
            rt = _ClockRuntime(["zero"] + ["bag"] * 3 + ["full", "zero"])
            rt.press_key = lambda key, **kw: rt.keys.append(key) or True
            with (
                patch.object(food_mod, "task_time", SimpleNamespace(monotonic=lambda: rt.now)),
                patch.object(food_mod, "is_food_bag", side_effect=lambda frame, scale: frame == "bag"),
            ):
                ok, eaten, _ = perform_safe_eat(
                    rt, vision, "zero", max_attempts=1, pre_eat_settle_s=0.35,
                    pre_eat_ready_fn=lambda f: f != "bag", idle_hud_ready_fn=lambda f: f != "bag",
                )
            self.assertEqual((ok, eaten), (False, 0))
            self.assertEqual(rt.keys, ["food", "menu"] if attempt < 3 else [])
            self.assertEqual(any("暂停自动进食" in s for s in rt.logs), attempt == 2)

    def test_first_hud_after_escape_cannot_mask_zero_hunger(self) -> None:
        vision = _MapFoodVision({"zero": (True, True, True), "bag": (False, False, False),
                                 "full": (True, False, True)})
        vision.bag_backoff = food_mod.FoodBagBackoff()
        rt = _ClockRuntime(["zero"] + ["bag"] * 3 + ["full", "zero", "full"])
        rt.press_key = lambda key, **kw: rt.keys.append(key) or True
        with (
            patch.object(food_mod, "task_time", SimpleNamespace(monotonic=lambda: rt.now)),
            patch.object(food_mod, "is_food_bag", side_effect=lambda frame, scale: frame == "bag"),
        ):
            result = perform_safe_eat(
                rt, vision, "zero", pre_eat_settle_s=0.35,
                pre_eat_ready_fn=lambda f: f != "bag", idle_hud_ready_fn=lambda f: f != "bag",
            )
        self.assertEqual(result, (True, 1, "full"))
        self.assertEqual(rt.keys, ["food", "menu", "food"])
        self.assertEqual(vision.bag_backoff.openings, 0)

    def test_waits_until_idle_before_pressing_z(self) -> None:
        rt = _ClockRuntime(["busy_1", "busy_2", "idle_zero", "eating", "idle_full"])
        fv = _MapFoodVision({
            "busy_0": (False, False, False),
            "busy_1": (False, False, False),
            "busy_2": (False, False, False),
            "idle_zero": (True, True, True),
            "eating": (False, False, False),
            "idle_full": (True, False, True),
        })
        idle = {"idle_zero", "idle_full"}
        fake_tt = SimpleNamespace(monotonic=lambda: rt.now)
        with patch.object(food_mod, "task_time", fake_tt):
            ok, eaten, latest = perform_safe_eat(
                rt, fv, "busy_0",
                max_attempts=1, settle_timeout_s=2.0, poll_interval_s=0.1,
                idle_hud_ready_fn=lambda f: str(f) in idle,
                pre_eat_ready_fn=lambda f: str(f) in idle,
                pre_eat_timeout_s=1.0,
            )
        self.assertTrue(ok)
        self.assertEqual((eaten, latest, rt.keys), (1, "idle_full", [VK_Z]))

    def test_timeout_while_busy_never_presses_z(self) -> None:
        rt = _ClockRuntime(["busy_1", "busy_2", "busy_3", "busy_4"])
        fv = _MapFoodVision({k: (False, False, False) for k in ("busy_0", "busy_1", "busy_2", "busy_3", "busy_4")})
        fake_tt = SimpleNamespace(monotonic=lambda: rt.now)
        with patch.object(food_mod, "task_time", fake_tt):
            ok, eaten, _ = perform_safe_eat(
                rt, fv, "busy_0",
                max_attempts=2, poll_interval_s=0.1,
                pre_eat_ready_fn=lambda _f: False,
                pre_eat_timeout_s=0.35,
            )
        self.assertFalse(ok)
        self.assertEqual((eaten, rt.keys), (0, []))
        self.assertTrue(any("跳过按 Z" in m for m in rt.logs))

    def test_empty_food_slot_after_wait_returns_false_without_pressing_z(self) -> None:
        rt = _ClockRuntime(["idle_empty"])
        fv = _MapFoodVision({
            "busy_0": (False, False, False),
            "idle_empty": (True, True, False),
        })
        fake_tt = SimpleNamespace(monotonic=lambda: rt.now)
        with patch.object(food_mod, "task_time", fake_tt):
            ok, eaten, latest = perform_safe_eat(
                rt, fv, "busy_0",
                max_attempts=2, poll_interval_s=0.1,
                pre_eat_ready_fn=lambda f: str(f) == "idle_empty",
                pre_eat_timeout_s=0.6,
            )
        self.assertEqual((ok, eaten, latest, rt.keys), (False, 0, "idle_empty", []))

    def test_settle_recheck_blocks_blind_z_when_popup_reopens(self) -> None:
        # 初始 idle -> settle 复抓时弹出 popup -> 等待 popup 消失 -> 再次 idle 且 settle 复抓仍 idle -> 按 Z。
        rt = _ClockRuntime(["popup", "idle_zero", "idle_zero_2", "idle_full"])
        fv = _MapFoodVision({
            "idle_zero": (True, True, True),
            "popup": (False, False, False),
            "idle_zero_2": (True, True, True),
            "idle_full": (True, False, True),
        })
        idle = {"idle_zero", "idle_zero_2", "idle_full"}
        pressed_at: list[float] = []
        orig_press = rt.press_key

        def _rec_press(vk: int, post_delay: float = 0.0) -> None:
            pressed_at.append(round(rt.now, 2))
            orig_press(vk, post_delay=post_delay)

        rt.press_key = _rec_press  # type: ignore[method-assign]
        fake_tt = SimpleNamespace(monotonic=lambda: rt.now)
        with patch.object(food_mod, "task_time", fake_tt):
            ok, eaten, latest = perform_safe_eat(
                rt, fv, "idle_zero",
                max_attempts=1, settle_timeout_s=1.5, poll_interval_s=0.1,
                idle_hud_ready_fn=lambda f: str(f) in idle,
                pre_eat_ready_fn=lambda f: str(f) in idle,
                pre_eat_timeout_s=1.5,
                pre_eat_settle_s=0.12,
            )
        self.assertEqual((ok, eaten, latest, rt.keys), (True, 1, "idle_full", [VK_Z]))
        self.assertGreaterEqual(pressed_at[0], 0.34)  # 0.12(popup) + 0.10(poll) + 0.12(confirm)

    def test_toast_fast_fade_without_hud_hide_waits_before_confirming(self) -> None:
        # toast 在 0.2s 就消失但从未见过 HUD 隐藏 -> 继续等满 0.9s，期间捕获到真实进食动画隐藏 HUD。
        rt = _ClockRuntime(["faded_1", "faded_2", "eating_hide", "idle_done"])
        fv = _MapFoodVision({
            "toast_0": (True, False, True, True),
            "faded_1": (True, False, True, False),
            "faded_2": (True, False, True, False),
            "eating_hide": (False, False, False, False),
            "idle_done": (True, False, True, False),
        })
        fake_tt = SimpleNamespace(monotonic=lambda: rt.now)
        with patch.object(food_mod, "task_time", fake_tt):
            ok, eaten, latest = perform_safe_eat(
                rt, fv, "toast_0",
                max_attempts=1, settle_timeout_s=2.0, poll_interval_s=0.2,
                idle_hud_ready_fn=lambda f: str(f) != "eating_hide",
                pre_eat_ready_fn=lambda f: str(f) != "eating_hide",
            )
        self.assertEqual((ok, eaten, latest), (True, 1, "idle_done"))

    def test_toast_fast_fade_poll_cap_prevents_spin_with_noop_sleep(self) -> None:
        # sleep 不推进 monotonic 时，受 toast_wait_polls 上限保护，绝不耗尽有限帧序列空转。
        seq = iter(["f1", "f2", "f3", "f4", "f5", "f6"])
        cap_count = {"n": 0}
        rt_spin = SimpleNamespace(
            stopped=False, keys=[],
            capture=lambda: (cap_count.__setitem__("n", cap_count["n"] + 1) or next(seq)),
            sleep=lambda _s: None,
            press_key=lambda vk, post_delay=0.0: rt_spin.keys.append(VK_Z if vk == "food" else vk),
            ocr=lambda **_kw: [], find_text=lambda *_a, **_kw: None, log=lambda *_a, **_kw: None,
        )
        fv = _MapFoodVision({k: (True, False, True, k == "t0") for k in ("t0", "f1", "f2", "f3", "f4", "f5", "f6")})
        with patch.object(food_mod, "task_time", SimpleNamespace(monotonic=lambda: 0.0)):
            ok, eaten, _ = perform_safe_eat(
                rt_spin, fv, "t0", max_attempts=1, settle_timeout_s=2.0, poll_interval_s=0.3,
                idle_hud_ready_fn=lambda _f: True, pre_eat_ready_fn=lambda _f: True,
            )
        self.assertEqual((ok, eaten, rt_spin.keys), (True, 1, [VK_Z]))
        self.assertEqual(cap_count["n"], 4)  # ceil(0.9 / 0.3) = 3 次跳过 + 第 4 帧确认返回


class TestMakePreEatReadyFn(unittest.TestCase):
    """2. make_pre_eat_ready_fn 校验空闲、Tab 隐藏、抛竿激活、M 地图、来电弹窗与对话气泡。"""

    def test_blocks_all_non_idle_states(self) -> None:
        frame = np.zeros((720, 1280, 3), dtype=np.uint8)
        state = {"tab": True, "rod_act": False, "map": False, "call": None, "dlg": None}
        vision = SimpleNamespace(
            tool_tab_ready=True,
            rod_action_ready=True,
            is_tool_visible=lambda _f: state["tab"],
            is_fishing_rod_equipped=lambda _f: state["tab"] and not state["rod_act"],
            is_fishing_rod_active=lambda _f: state["rod_act"],
        )
        dlg = SimpleNamespace(detect=lambda _f: state["dlg"])
        ready_fn = fv_mod.make_pre_eat_ready_fn(vision, dialogue_detector=dlg)
        self.assertIsNotNone(ready_fn)
        assert ready_fn is not None

        with (
            patch.object(fv_mod, "is_map_overlay_frame", side_effect=lambda _f: state["map"]),
            patch.object(fv_mod, "detect_incoming_call_popup", side_effect=lambda _f: state["call"]),
        ):
            self.assertTrue(ready_fn(frame))
            for key, bad_val in (("tab", False), ("rod_act", True), ("map", True), ("call", (1120, 134)), ("dlg", object())):
                orig = state[key]
                state[key] = bad_val
                self.assertFalse(ready_fn(frame), f"should reject when {key}={bad_val!r}")
                state[key] = orig
            self.assertTrue(ready_fn(frame))


class TestFishingFallbackEatAndWalkingReset(unittest.TestCase):
    """3. _try_fallback_eat 释放 adapter、抛竿先收竿、兼容旧签名；coastal_fishing walking 复位。"""

    def setUp(self):
        self.enterContext(patch.object(overlays, "detect_incoming_call_popup", return_value=None))
        self.enterContext(patch.object(overlays, "has_blocking_popup_cue", return_value=False))
        self.enterContext(patch.object(overlays, "_is_map_blocking", return_value=False))

    def test_patrol_hidden_hud_does_not_eat_or_retract(self) -> None:
        from tests._fishing_fakes import FakeFishingVision, FakeForegroundInput

        fish = FakeFishingVision(rod_action_ready=True, rod_active_fn=lambda f: f == "cast",
                                 rod_equipped_fn=lambda f: f != "cast")
        food = _MapFoodVision({"cast": (False, False, False), "zero": (True, True, True),
                               "hidden": (False, False, False), "full": (True, False, True)})
        rt = _ClockRuntime(["hidden", "full"])
        adapter = FakeForegroundInput()
        with (
            patch.object(food_mod, "task_time", SimpleNamespace(monotonic=lambda: rt.now)),
            patch.object(fv_mod, "retract_cast_and_wait") as retract,
            patch.object(fv_mod, "is_map_overlay_frame", return_value=False),
            patch.object(fv_mod, "detect_incoming_call_popup", return_value=None),
            patch.object(fv_mod, "has_fishing_blocking_popup_cue", return_value=False),
        ):
            for frame, expected in (("cast", "cast"), ("zero", "full")):
                result = fs_mod.ensure_stamina(
                    rt, adapter, food, frame, auto_eat=True,
                    mode=fs_mod.FishingModeConfig("鱼塘"), fishing_vision=fish,
                )
                self.assertEqual(result, fs_mod.StaminaReady(frame=expected, released=frame == "zero"))
        retract.assert_not_called()
        self.assertEqual(rt.keys, [])

    def test_fishing_diagnostics_do_not_retry_empty_slot_after_bag_or_rejection(self) -> None:
        from tests._fishing_fakes import FakeFishingVision

        food = _MapFoodVision({"zero": (True, True, True), "bag": (False, False, False),
                               "empty": (True, True, False), "blocked": (True, True, False),
                               "full": (True, False, True)})
        for frames, keys in ((["zero", "bag", "bag", "bag", "empty", "empty"], ["food", "menu"]),
                             (["zero", "blocked", "empty", "empty"], ["food"])):
            rt = _ClockRuntime(frames + ["full"])
            rt.press_key = lambda key, **kw: rt.keys.append(key) or True
            with (
                self.subTest(frames=frames),
                patch.object(food_mod, "task_time", SimpleNamespace(monotonic=lambda: rt.now)),
                patch.object(food_mod, "is_food_bag", side_effect=lambda f, scale: f == "bag"),
                patch.object(fv_mod, "retract_if_line_still_active", return_value="zero"),
                patch.object(fv_mod, "make_pre_eat_ready_fn", return_value=lambda f: f != "bag"),
                patch.object(fv_mod, "make_idle_hud_ready_fn", return_value=lambda f: f != "bag"),
            ):
                result = fs_mod.try_fallback_eat(
                    rt, food, "zero", auto_eat=True, exhausted_recoveries=0, reason="没有力气",
                    mode=fs_mod.FishingModeConfig("鱼塘"), fishing_vision=FakeFishingVision(),
                )
                self.assertIsInstance(result, fs_mod.FallbackEatBlocked)
                self.assertIn("食物", result.stop_reason)
                self.assertEqual(rt.keys, keys)
                self.assertEqual(rt._idx, len(frames))

    def test_third_food_bag_opening_sets_paused_stop_reason(self) -> None:
        food = _MapFoodVision({"zero": (True, True, True), "bag": (False, False, False)})
        food.bag_backoff = food_mod.FoodBagBackoff(openings=food_mod.FoodBagBackoff.LIMIT - 1)
        rt = _ClockRuntime(["bag", "bag", "bag", "zero"])
        rt.press_key = lambda key, **kw: rt.keys.append(key) or True
        diag = food_mod.EatDiagnostics()
        with (
            patch.object(food_mod, "task_time", SimpleNamespace(monotonic=lambda: rt.now)),
            patch.object(food_mod, "is_food_bag", side_effect=lambda f, scale: f == "bag"),
        ):
            result = perform_safe_eat(
                rt, food, "zero", max_attempts=2, pre_eat_ready_fn=lambda f: f != "bag",
                idle_hud_ready_fn=lambda f: f != "bag", diagnostics=diag,
            )
        self.assertEqual(result, (False, 0, "zero"))
        self.assertEqual(diag.stop_reason, "连续误开食物背包，自动进食已暂停")
        self.assertEqual(rt.keys, ["food", "menu"])

    def test_patrol_persistent_tool_block_does_not_claim_two_keypresses(self) -> None:
        from tests._fishing_fakes import FakeFishingVision, FakeForegroundInput

        rt = _ClockRuntime(["busy"])
        with patch.object(food_mod, "task_time", SimpleNamespace(monotonic=lambda: rt.now)):
            result = fs_mod.ensure_stamina(
                rt, FakeForegroundInput(), _MapFoodVision({"busy": (True, True, True)}), "busy",
                auto_eat=True, mode=fs_mod.FishingModeConfig("鱼塘"),
                fishing_vision=FakeFishingVision(tool_tab_ready=True),
            )
        self.assertIsInstance(result, fs_mod.StaminaExhausted)
        self.assertEqual(rt.keys, [])
        self.assertIsInstance(result, fs_mod.StaminaBlocked)
        self.assertIn("进食前置检测超时", result.stop_reason)
        self.assertIn("工具空闲", rt.logs[-1])
        self.assertNotIn("连续 2 次", rt.logs[-1])

    def test_try_fallback_eat_releases_retracts_and_keeps_legacy_signature(self) -> None:
        frame_cast = np.zeros((720, 1280, 3), dtype=np.uint8)
        frame_cast_live = np.full((720, 1280, 3), 2, dtype=np.uint8)
        frame_idle = np.ones((720, 1280, 3), dtype=np.uint8)
        events: list[str] = []
        cap_q: list[np.ndarray] = []
        rt = SimpleNamespace(
            stopped=False, sleep=lambda _s: events.append("sleep"),
            capture=lambda: cap_q.pop(0) if cap_q else frame_idle,
            log=lambda *a, **kw: None, find_text=lambda *a, **kw: None,
        )
        ad = SimpleNamespace(release=lambda: events.append("release"))
        dlg = SimpleNamespace(detect=lambda _f: None)
        fv_food = SimpleNamespace(ready=False)
        fv_fish = SimpleNamespace(
            tool_tab_ready=True, rod_action_ready=True,
            is_tool_visible=lambda f: f is frame_idle,
            is_fishing_rod_equipped=lambda f: f is frame_idle,
            is_fishing_rod_active=lambda f: f is frame_cast or f is frame_cast_live,
        )

        def _fake_eat(_rt, _fv, ref, **kw):
            events.append("eat")
            self.assertIs(ref, frame_idle)
            self.assertTrue(callable(kw.get("pre_eat_ready_fn")))
            self.assertEqual(kw.get("pre_eat_settle_s"), 0.35)
            return (True, 1, ref)

        # 1) 松键 0.18s 后实时帧仍为 is_fishing_rod_active=True -> 才调用 retract_cast_and_wait。
        for mod, mode_cfg in (
            (cf_mod, cf_mod._COASTAL_MODE_CONFIG),
            (bf_mod, bf_mod._BAZAAR_MODE_CONFIG),
        ):
            events.clear(); cap_q[:] = [frame_cast_live, frame_idle]
            with (
                patch.object(fv_mod, "retract_cast_and_wait", side_effect=lambda *_a, **_kw: events.append("retract") or True),
                patch.object(food_mod, "perform_safe_eat", side_effect=_fake_eat),
            ):
                mod.try_fallback_eat(
                    rt, fv_food, frame_cast, auto_eat=True, exhausted_recoveries=0, reason="low",
                    mode=mode_cfg, fishing_vision=fv_fish, adapter=ad, dialogue_detector=dlg,
                )
            self.assertEqual(events, ["release", "sleep", "retract", "eat"], mod.__name__)

        # 2) 旧 ref_frame 为松键前瞄准/空挥激活态，但松键后实时帧已空闲或非激活 -> 绝不误点左键收竿。
        frame_shake = np.full((720, 1280, 3), 3, dtype=np.uint8)
        for live_f in (frame_idle, frame_shake):
            events.clear(); cap_q[:] = [live_f]
            seen_ref: list[object] = []
            with (
                patch.object(fv_mod, "retract_cast_and_wait") as m_ret,
                patch.object(food_mod, "perform_safe_eat", side_effect=lambda _r, _f, ref, **_kw: seen_ref.append(ref) or (True, 1, ref)),
            ):
                cf_mod.try_fallback_eat(
                    rt, fv_food, frame_cast, auto_eat=True, exhausted_recoveries=0, reason="low",
                    mode=cf_mod._COASTAL_MODE_CONFIG, fishing_vision=fv_fish, adapter=ad, dialogue_detector=dlg,
                )
            m_ret.assert_not_called()
            self.assertIs(seen_ref[0], live_f)

        # 3) rod_action_ready=False（仅 Tab 隐藏）-> 不盲点左键收竿。
        fv_tab_only = SimpleNamespace(tool_tab_ready=True, rod_action_ready=False, is_tool_visible=lambda _f: False)
        with patch.object(fv_mod, "retract_cast_and_wait") as m_ret2, patch.object(food_mod, "perform_safe_eat", return_value=(True, 1, frame_cast)):
            cf_mod.try_fallback_eat(
                rt, fv_food, frame_cast, auto_eat=True, exhausted_recoveries=0, reason="low",
                mode=cf_mod._COASTAL_MODE_CONFIG, fishing_vision=fv_tab_only, adapter=ad, dialogue_detector=dlg,
            )
        m_ret2.assert_not_called()

        # 4) 空闲帧回退进食时仍传递稳定等待 pre_eat_settle_s=0.35 并递增恢复次数。
        with patch.object(food_mod, "perform_safe_eat", return_value=(True, 1, frame_idle)) as m_cf:
            self.assertEqual(
                cf_mod.try_fallback_eat(
                    rt,
                    fv_food,
                    frame_idle,
                    auto_eat=True,
                    exhausted_recoveries=0,
                    reason="low",
                    mode=cf_mod._COASTAL_MODE_CONFIG,
                    fishing_vision=fv_tab_only,
                    adapter=ad,
                    dialogue_detector=dlg,
                ),
                fs_mod.FallbackEatRecovered(eaten=1, next_recoveries=1),
            )
            self.assertEqual(m_cf.call_args.kwargs["pre_eat_settle_s"], 0.35)

    def test_coastal_ensure_stamina_overeat_cancel_resets_walking_flag(self) -> None:
        action = cf_mod.CoastalFishingAction()
        blank = np.zeros((720, 1280, 3), dtype=np.uint8)
        ocean_left = np.zeros((720, 1280), dtype=np.uint8); ocean_left[:, :450] = 255
        empty_pr = np.zeros((720, 1280), dtype=np.uint8)
        key_ops: list[str] = []

        class _WalkAd:
            bindings = {
                "forward": Binding("key", ord("W")),
                "backward": Binding("key", ord("S")),
                "left": Binding("key", ord("A")),
                "right": Binding("key", ord("D")),
            }
            def foreground(self): return True
            def check(self): pass
            def release(self): key_ops.append("release")
            def release_key(self, code): key_ops.append(f"up:{chr(code)}")
            def _down(self, b): key_ops.append(f"down:{chr(b.code)}")
            def _up(self, b): key_ops.append(f"up:{chr(b.code)}")

        tick = {"n": 0}
        rt = SimpleNamespace(
            stopped=False, controller=object(), display_profile=DisplayProfile.WINDOWED,
            capture_vertical_scale=1.0,
            sleep=lambda _s: None, log=lambda *a, **kw: None,
            ocr=lambda *_a, **_kw: (), find_text=lambda *a, **kw: None,
            _foreground_input=lambda: _WalkAd(),
        )

        def _cap():
            tick["n"] += 1
            if tick["n"] >= 5:
                rt.stopped = True
            return blank

        rt.capture = _cap
        # 第 1 轮巡逻开始 walking=True (down:W)；第 2 轮饥饿为 0 -> 取消「还不是很饿」返回 (True, 0, frame)；
        # 若 walking 正确复位为 False，第 2 轮巡逻末尾会重新发出第 2 次 down:W！
        fv_food = SimpleNamespace(
            ready=True,
            inspect=lambda _f: FoodStatus(hud_visible=True, hunger_zero=(tick["n"] == 3), food_configured=True),
            eat_rejected=lambda _f: False,
        )
        coast_ok = SimpleNamespace(
            ocean_ratio=0.25,
            ahead_x=None,
            side_x=None,
            steer_err_x=10.0,
            front_ocean_ratio=0.05,
            has_ahead_coast=True,
            inland_ocean_ratio=0.0,
        )
        with (
            patch.object(cf_mod, "Runtime", return_value=rt),
            patch.object(cf_mod, "FishingVision", return_value=SimpleNamespace(bite_ready=True, tool_tab_ready=False, rod_action_ready=False)),
            patch.object(cf_mod, "CoastalVision", return_value=SimpleNamespace(reticle_ready=True)),
            patch.object(cf_mod, "FoodVision", return_value=fv_food),
            patch.object(cf_mod, "DialogueDetector", return_value=SimpleNamespace(detect=lambda _f: None)),
            patch.object(cf_mod, "CoastalSampleCollector", return_value=SimpleNamespace(submit=lambda *a, **kw: None, maybe_capture_lighting_shift=lambda _f: None)),
            patch.object(cf_mod, "FishingSessionTracker", return_value=SimpleNamespace(finish=lambda *a, **kw: None, try_detect_account=lambda *a, **kw: "default", fish_rarity={})),
            patch.object(cf_mod, "ensure_fishing_rod_equipped", return_value=True),
            patch.object(cf_mod, "pitch_to_top_down"),
            patch.object(nav_ctrl, "relative_camera"),
            patch.object(cf_mod, "segment_open_ocean", return_value=ocean_left),
            patch.object(cf_mod, "segment_coastal_scene", return_value=(ocean_left, empty_pr)),
            patch.object(cf_mod, "extend_ocean_with_surf", return_value=ocean_left),
            patch.object(cf_mod, "detect_ocean_side", return_value="left"),
            patch.object(cf_mod, "detect_fish_shadows", return_value=[]),
            patch.object(cf_mod, "analyze_coastline", return_value=coast_ok),
            patch.object(cf_mod, "analyze_pier_obstacle", return_value=PierAbsent()),
            patch.object(food_mod, "perform_safe_eat", return_value=(True, 0, blank)),
            patch("maapetit.agent.telemetry.record_task_metrics"),
        ):
            action.run(object(), SimpleNamespace(node_name="coastal_fishing", custom_action_param=json.dumps({})))
        self.assertGreaterEqual(key_ops.count("down:W"), 2)
        self.assertIn("release", key_ops)

    def test_coastal_food_stop_reason_maps_to_stamina_exhausted_telemetry(self) -> None:
        action = cf_mod.CoastalFishingAction()
        blank = np.zeros((720, 1280, 3), dtype=np.uint8)
        ocean_left = np.zeros((720, 1280), dtype=np.uint8); ocean_left[:, :450] = 255
        empty_pr = np.zeros((720, 1280), dtype=np.uint8)
        ad = SimpleNamespace(
            bindings={
                "forward": Binding("key", ord("W")),
                "backward": Binding("key", ord("S")),
                "left": Binding("key", ord("A")),
                "right": Binding("key", ord("D")),
            },
            foreground=lambda: True, check=lambda: None, release=lambda: None,
            release_key=lambda _c: None, _down=lambda _b: None, _up=lambda _b: None,
        )
        rt = SimpleNamespace(
            stopped=False, controller=object(), display_profile=DisplayProfile.WINDOWED,
            capture_vertical_scale=1.0, capture=lambda: blank,
            sleep=lambda _s: None, log=lambda *a, **kw: None,
            ocr=lambda *_a, **_kw: (), find_text=lambda *a, **kw: None,
            _foreground_input=lambda: ad,
        )
        fv_food = SimpleNamespace(
            ready=True,
            is_hud_visible=lambda _f: True,
            inspect=lambda _f: FoodStatus(hud_visible=True, hunger_zero=True, food_configured=False),
            eat_rejected=lambda _f: False,
        )
        finish_calls: list[dict] = []
        with (
            patch.object(cf_mod, "Runtime", return_value=rt),
            patch.object(cf_mod, "FishingVision", return_value=SimpleNamespace(bite_ready=True, tool_tab_ready=False, rod_action_ready=False)),
            patch.object(cf_mod, "CoastalVision", return_value=SimpleNamespace(reticle_ready=True)),
            patch.object(cf_mod, "FoodVision", return_value=fv_food),
            patch.object(cf_mod, "DialogueDetector", return_value=SimpleNamespace(detect=lambda _f: None)),
            patch.object(cf_mod, "CoastalSampleCollector", return_value=SimpleNamespace(submit=lambda *a, **kw: None, maybe_capture_lighting_shift=lambda _f: None)),
            patch.object(cf_mod, "FishingSessionTracker", return_value=SimpleNamespace(finish=lambda **kw: finish_calls.append(kw), try_detect_account=lambda *a, **kw: "default", fish_rarity={})),
            patch.object(cf_mod, "ensure_fishing_rod_equipped", return_value=True),
            patch.object(cf_mod, "pitch_to_top_down"),
            patch.object(nav_ctrl, "relative_camera"),
            patch.object(cf_mod, "segment_open_ocean", return_value=ocean_left),
            patch.object(cf_mod, "segment_coastal_scene", return_value=(ocean_left, empty_pr)),
            patch.object(cf_mod, "detect_ocean_side", return_value="left"),
            patch("maapetit.agent.telemetry.record_task_metrics") as mock_metrics,
        ):
            action.run(object(), SimpleNamespace(node_name="coastal_fishing", custom_action_param=json.dumps({})))
        self.assertEqual(finish_calls[-1]["stop_reason"], "快捷栏未配置食物")
        self.assertEqual(mock_metrics.call_args.kwargs["stop_reason"], "stamina_exhausted")
        self.assertEqual(mock_metrics.call_args.kwargs["eat_failure_reason"], "eat_food_empty")


class TestExplorationAutoEatGuard(unittest.TestCase):
    """4. exploration 常驻自动吃食物：tab_visible=False 跳过且不拉长到 8s 冷却；咬钩瞬间不吞 Z 丢鱼。"""

    def _run_assist_case(self, *, tab_fn, bite_at_t=None, stop_at: float = 3.2, food_fn=None, rejected_fn=None):
        clock = [0.0]

        class _FakeClock:
            @staticmethod
            def monotonic() -> float: return clock[0]
            @staticmethod
            def sleep(s: float) -> None: clock[0] += max(0.0, float(s))

        keys_z: list[float] = []
        reels: list[float] = []
        frame = np.zeros((720, 1280, 3), dtype=np.uint8)

        exp = object.__new__(exp_mod.Exploration)
        exp.allow_background = False
        exp.context = SimpleNamespace(tasker=SimpleNamespace(stopping=False), get_node_data=lambda _n: {})
        exp.controller = SimpleNamespace(
            post_click_key=lambda vk: (keys_z.append(round(clock[0], 2)) if vk == VK_Z else None)
            or SimpleNamespace(wait=lambda: SimpleNamespace(succeeded=True)),
        )
        exp.display_profile = DisplayProfile.WINDOWED
        exp.game_keys = SimpleNamespace(get=lambda name: Binding("key", {"food": VK_Z, "skip": ord("F")}.get(name, 32)))
        exp._input = SimpleNamespace(
            foreground=lambda: True, capturable=lambda: True, capture_requires_foreground=True,
            window_alive=lambda: True, minimized=lambda: False, allow_background_input=lambda: False, release=lambda: None, check=lambda: None,
        )
        exp._detector = SimpleNamespace(ready=False, detect=lambda _f: None)
        exp._pickup = SimpleNamespace(ready=False)
        exp._fishing_vision = exp._food_vision = exp._tongs_vision = None
        exp._bug_vision = exp._rhythm_vision = exp._cooking_vision = None
        exp._collection_vision = exp._tool_tab_tpl = exp._last_frame_size_error = None
        exp.frame_viewport = exp._viewport_generation = None
        exp.log = lambda *_a, **_kw: None
        exp._foreground_input = lambda: exp._input
        enabled = {"MaaPetit_Assist_AutoEat"} | ({"MaaPetit_Assist_Fishing"} if bite_at_t is not None else set())
        exp._feature_enabled = lambda node, default=True: node in enabled
        exp._is_tab_hud_visible = lambda _f: tab_fn(clock[0])
        exp._load_tool_tab_template = lambda: None
        exp._run_auto_reel = lambda _ad, _fv: (reels.append(round(clock[0], 2)) or SimpleNamespace(outcome="caught", red_events=0, used_background=False, dialogue_frame=None, catch_toast_frames=()))
        exp._capture_assist = lambda: (setattr(exp.context.tasker, "stopping", True) if clock[0] >= stop_at else None) or frame

        def _inspect_food(_f):
            if food_fn is not None:
                return food_fn(clock[0], keys_z)
            return FoodStatus(hud_visible=True, hunger_zero=True, food_configured=True)

        fake_food_cls = lambda **_kw: SimpleNamespace(
            ready=True,
            is_hud_visible=lambda f: _inspect_food(f).hud_visible,
            inspect_resident=lambda frame, **kwargs: _inspect_food(frame),
            eat_rejected=lambda frame: rejected_fn is not None and rejected_fn(clock[0]),
        )
        fake_fish_cls = lambda **_kw: SimpleNamespace(
            bite_ready=True, tool_tab_ready=False, rod_action_ready=False,
            is_tool_visible=lambda _f: bool(tab_fn(clock[0])),
            detect_assist_bite=lambda _f, tab_visible=None: object() if (bite_at_t is not None and not reels and clock[0] >= bite_at_t) else None,
        )
        with (
            patch.object(exp_mod, "wall_time", _FakeClock),
            patch.object(exp_mod, "active_session", lambda: None),
            patch("maapetit.agent.stamina.FoodVision", fake_food_cls),
            patch.object(food_mod, "resolve_resident_prompt", return_value=False),
            patch.object(fv_mod, "FishingVision", fake_fish_cls),
            patch.object(overlays, "is_map_overlay_frame", return_value=False),
            patch.object(overlays, "detect_incoming_call_popup", return_value=None),
        ):
            exp.run_assist()
        return (keys_z, reels)

    def test_skips_z_when_tab_hidden_without_8s_backoff_and_reels_immediately_on_bite(self) -> None:
        # 0..2.5s tab_visible=False（用工具/开界面）-> 零按 Z；2.6s 恢复空闲 -> 立即按 Z（未落入 8.0s 冷却）！
        keys_z, _ = self._run_assist_case(tab_fn=lambda t: t >= 2.6, stop_at=3.6)
        self.assertGreaterEqual(len(keys_z), 1)
        self.assertGreaterEqual(keys_z[0], 2.6)
        self.assertLess(keys_z[0], 3.6)

        # 鱼咬钩瞬间（即使 t=0.2s auto_eat 尚未到自身周期且 tab_visible=None）-> 直接提竿，不再调 _check_auto_eat 吞 Z 丢鱼。
        keys_bite, reels = self._run_assist_case(tab_fn=lambda t: False if t < 0.15 else None, bite_at_t=0.2, stop_at=0.6)
        self.assertEqual(keys_bite, [])
        self.assertEqual(len(reels), 1)

        # _is_auto_eat_hud_clear 拦截地图/来电/抛竿激活态。
        exp = object.__new__(exp_mod.Exploration)
        exp._detector = SimpleNamespace(ready=False)
        exp._fishing_vision = SimpleNamespace(tool_tab_ready=True, rod_action_ready=True, is_tool_visible=lambda _f: True, is_fishing_rod_equipped=lambda _f: True, is_fishing_rod_active=lambda _f: True)
        blank = np.zeros((720, 1280, 3), dtype=np.uint8)
        self.assertFalse(exp._is_auto_eat_hud_clear(blank, tab_visible=False))
        self.assertFalse(exp._is_auto_eat_hud_clear(blank, tab_visible=True))
        exp._fishing_vision = None
        with patch.object(overlays, "is_map_overlay_frame", return_value=True):
            self.assertFalse(exp._is_auto_eat_hud_clear(blank, tab_visible=True))
        with patch.object(overlays, "is_map_overlay_frame", return_value=False), patch.object(overlays, "detect_incoming_call_popup", return_value=(1120, 134)):
            self.assertFalse(exp._is_auto_eat_hud_clear(blank, tab_visible=True))

    def test_tab_keycap_under_larger_equipped_tool_still_counts_as_idle(self) -> None:
        cv2 = fv_mod.cv2
        if not hasattr(cv2, "resize"):
            self.skipTest("requires real OpenCV runtime")
        vision = fv_mod.FishingVision()
        template = vision._tool_tab
        self.assertIsNotNone(template)
        for scale, y in ((1.0, 604), (0.9, 624)):
            with self.subTest(scale=scale):
                frame = np.zeros((720, 1280, 3), dtype=np.uint8)
                key = cv2.resize(template[12:], (template.shape[1], round((template.shape[0] - 12) * scale)))
                h, w = key.shape[:2]
                frame[y - 12:y, 1207:1258] = (178, 186, 192)
                frame[y:y + h, 1217:1217 + w] = key
                self.assertTrue(vision.is_tool_visible(frame))
                with patch.object(overlays, "is_map_overlay_frame", return_value=True):
                    exp = object.__new__(exp_mod.Exploration)
                    exp._detector = SimpleNamespace(ready=False)
                    exp._fishing_vision = vision
                    self.assertTrue(exp._is_tab_hud_visible(frame))
                    self.assertFalse(exp._is_auto_eat_hud_clear(frame, tab_visible=True))
                frame[y:y + h, 1217:1217 + w] = 0
                self.assertFalse(vision.is_tool_visible(frame))

    def test_tab_fallback_template_is_squeezed_on_ultrawide(self) -> None:
        cv2 = fv_mod.cv2
        if not hasattr(cv2, "resize"):
            self.skipTest("requires real OpenCV runtime")
        from maapetit.agent.game_view import GameViewport, hud_roi
        from maapetit.agent.vision import anisotropic_scale

        vision = fv_mod.FishingVision()
        self.assertIsNotNone(vision._tool_tab)
        viewport = GameViewport((3440, 1440), 0, 1440)
        scale = viewport.horizontal_scale
        tpl = np.ascontiguousarray(anisotropic_scale(vision._tool_tab, scale_x=scale))
        frame = np.zeros((720, 1280, 3), dtype=np.uint8)
        rx, ry, _rw, _rh = hud_roi(fv_mod.TOOL_TAB_ROI, scale)
        frame[ry:ry + tpl.shape[0], rx:rx + tpl.shape[1]] = tpl

        exp = object.__new__(exp_mod.Exploration)
        exp._fishing_vision = None
        exp._tool_tab_tpl = vision._tool_tab
        exp._scaled_tool_tab_tpl = {}
        exp.frame_viewport = viewport
        self.assertTrue(exp._is_tab_hud_visible(frame))
        self.assertIn(round(scale, 3), exp._scaled_tool_tab_tpl)

    def test_assist_only_closes_food_bag_after_own_z(self) -> None:
        with (
            patch.object(food_mod, "is_food_bag", return_value=True),
            patch.object(exp_mod.Exploration, "_press_escape", return_value=True) as esc,
        ):
            def food(t, keys):
                hidden = not keys and t < 0.8 or bool(keys) and t < keys[0] + 1.0
                return FoodStatus(not hidden, not hidden, not hidden)

            keys, _ = self._run_assist_case(tab_fn=lambda t: True, stop_at=4.4, food_fn=food)
            self.assertEqual(esc.call_count, 1)
            self.assertGreaterEqual(len(keys), 2)
            self.assertGreaterEqual(keys[1] - keys[0], 1.0)

    def test_assist_pauses_after_three_bags_until_sustained_recovery(self) -> None:
        def food(t, keys):
            hidden = bool(keys) and t < keys[-1] + 1.0
            return FoodStatus(not hidden, not hidden and not (19.0 <= t < 24.0), not hidden)

        with (
            patch.object(food_mod, "is_food_bag", return_value=True),
            patch.object(exp_mod.Exploration, "_press_escape", return_value=True) as esc,
        ):
            keys, _ = self._run_assist_case(tab_fn=lambda _: True, stop_at=26.0, food_fn=food)
        self.assertEqual(len(keys), 4, keys)
        self.assertEqual(esc.call_count, 4)
        self.assertGreaterEqual(keys[2] - keys[1], 4.2)
        self.assertLess(keys[2], 19.0)
        self.assertGreaterEqual(keys[3], 24.0)

    def test_unrelated_hud_block_after_z_does_not_confirm_eating(self) -> None:
        keys_z, _ = self._run_assist_case(
            tab_fn=lambda t: t < 0.9 or t >= 2.1,
            stop_at=3.8,
        )
        self.assertGreaterEqual(len(keys_z), 2, keys_z)
        self.assertGreaterEqual(keys_z[1], 2.1)
        self.assertLess(keys_z[1], 3.8)

    def test_resident_eat_does_not_consume_lingering_toast_twice(self) -> None:
        # #725: the food slot stays visible while Tab disappears during the animation.
        # A hidden HUD cannot establish that the original toast has cleared.
        for duration in (3.2, 7.0):
            with self.subTest(duration=duration):
                keys, _ = self._run_assist_case(
                    tab_fn=lambda t: t < 0.8 or t >= 3.0,
                    food_fn=lambda t, _: FoodStatus(
                        True, False, True, low_stamina_toast=(t < 0.8 or 3.0 <= t < duration),
                    ),
                    stop_at=7.8,
                )
                self.assertEqual(keys, [0.6])

    def test_resident_eat_toast_still_allows_one_explicit_rejection_retry(self) -> None:
        keys, _ = self._run_assist_case(
            tab_fn=lambda _: True,
            food_fn=lambda *_: FoodStatus(True, False, True, low_stamina_toast=True),
            rejected_fn=lambda t: t >= 0.7,
            stop_at=5.5,
        )
        self.assertEqual(len(keys), 2, keys)
        self.assertLess(keys[1] - keys[0], 0.4)

    def test_resident_eat_toast_does_not_suppress_zero_hunger(self) -> None:
        keys, _ = self._run_assist_case(
            tab_fn=lambda _: True,
            food_fn=lambda t, _: FoodStatus(True, t >= 2.0, True, low_stamina_toast=t < 2.0),
            stop_at=3.0,
        )
        self.assertEqual(len(keys), 2, keys)
        self.assertGreaterEqual(keys[1], 2.0)

    def test_low_stamina_toast_fade_does_not_confirm_eating(self) -> None:
        def food_fn(t, _pressed):
            return FoodStatus(
                hud_visible=True,
                hunger_zero=False,
                food_configured=True,
                low_stamina_toast=t < 0.9 or t >= 1.7,
            )

        keys_z, _ = self._run_assist_case(tab_fn=lambda _t: True, stop_at=3.1, food_fn=food_fn)
        self.assertGreaterEqual(len(keys_z), 2, keys_z)
        self.assertGreaterEqual(keys_z[1], 1.7)
        self.assertLess(keys_z[1] - keys_z[0], 3.0)

    def test_new_rejection_after_eating_gets_one_early_retry(self) -> None:
        # The generic rejection toast alone must never start an eating attempt.
        for hungry_at_start, toast_at, expected in ((True, 0.7, 2), (False, 0.7, 0), (True, 0.0, 1)):
            with self.subTest(hungry=hungry_at_start, toast=toast_at):
                keys, _ = self._run_assist_case(
                    tab_fn=lambda t: True, stop_at=1.7,
                    food_fn=lambda t, pressed: FoodStatus(True, hungry_at_start and not pressed, True),
                    rejected_fn=lambda t: t >= toast_at,
                )
                self.assertEqual(len(keys), expected, keys)
                if expected == 2:
                    self.assertLess(keys[1] - keys[0], 0.4)

    def test_rejection_never_retries_into_a_hidden_tool_hud_or_empty_slot(self) -> None:
        for blocked in ("hidden", "empty"):
            with self.subTest(blocked=blocked):
                keys, _ = self._run_assist_case(
                    tab_fn=lambda t: t < 0.7 or blocked != "hidden", stop_at=1.1,
                    food_fn=lambda t, pressed: FoodStatus(True, True, not pressed or blocked != "empty"),
                    rejected_fn=lambda t: t >= 0.7,
                )
                self.assertEqual(keys, [0.6])

    def test_rejected_z_retries_shortly_without_long_cooldown_and_confirmed_eat_keeps_4_2s_guard(self) -> None:
        # 模拟前 2 次按 Z 被游戏以「当前状态无法打开界面」拒键（HUD 与饥饿 0 纹丝不动），
        # 第 3 次按 Z 真正进入进食动画（HUD 隐藏 2.0s，随后饥饿值恢复）。
        eat_started_at = [None]

        def _food_fn(t: float, pressed: list[float]) -> FoodStatus:
            if len(pressed) >= 3 and eat_started_at[0] is None:
                eat_started_at[0] = pressed[2]
            if eat_started_at[0] is not None:
                elapsed = t - eat_started_at[0]
                if elapsed < 2.0:
                    return FoodStatus(hud_visible=False, hunger_zero=False, food_configured=True)
                return FoodStatus(hud_visible=True, hunger_zero=False, food_configured=True)
            return FoodStatus(hud_visible=True, hunger_zero=True, food_configured=True)

        keys_z, _ = self._run_assist_case(tab_fn=lambda _t: True, stop_at=7.0, food_fn=_food_fn)
        self.assertEqual(len(keys_z), 3, f"expected 2 rejected retries + 1 confirmed eat, got {keys_z}")
        # 前两次拒键重试均应在 ~1.2s 内补按，不会落入 4.2s 或 8.0s 长冷却。
        self.assertLess(keys_z[1] - keys_z[0], 2.0)
        self.assertLess(keys_z[2] - keys_z[1], 2.0)

    def test_confirmed_eat_retains_full_4_2s_cooldown_even_if_still_hungry(self) -> None:
        # 第 1 次按 Z 真正进入进食动画（HUD 隐藏 2.0s），吃完后饥饿值仍为 0 ->
        # 必须等待完整 4.2s 防过饱冷却，再按第 2 次 Z（且不会退避到 8.0s）。
        def _food_fn(t: float, pressed: list[float]) -> FoodStatus:
            if pressed and (t - pressed[-1]) < 2.0:
                return FoodStatus(hud_visible=False, hunger_zero=False, food_configured=True)
            return FoodStatus(hud_visible=True, hunger_zero=True, food_configured=True)

        keys_z, _ = self._run_assist_case(tab_fn=lambda _t: True, stop_at=9.5, food_fn=_food_fn)
        self.assertGreaterEqual(len(keys_z), 2, f"expected >=2 confirmed eats, got {keys_z}")
        self.assertGreaterEqual(keys_z[1] - keys_z[0], 4.2)
        self.assertLess(keys_z[1] - keys_z[0], 5.5)

    def test_persistent_rejected_z_backs_off_to_4_2s_then_8s(self) -> None:
        # 持续被拒键（HUD 与饥饿 0 始终不变）：前 3 次短重试后逐步退避至 4.2s、8.0s，避免无限刷 Z。
        keys_z, _ = self._run_assist_case(tab_fn=lambda _t: True, stop_at=22.0)
        self.assertGreaterEqual(len(keys_z), 6, f"expected backoff sequence, got {keys_z}")
        gaps = [round(keys_z[i] - keys_z[i - 1], 2) for i in range(1, len(keys_z))]
        self.assertLess(gaps[0], 2.0)
        self.assertLess(gaps[1], 2.0)
        self.assertLess(gaps[2], 2.0)
        self.assertGreaterEqual(gaps[3], 4.2)
        self.assertGreaterEqual(gaps[4], 8.0)


if __name__ == "__main__":
    unittest.main()
