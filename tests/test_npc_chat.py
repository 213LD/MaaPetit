"""Unit and config integration tests for `maapetit.npc_chat` (stdlib unittest only)."""
from __future__ import annotations

from dataclasses import dataclass, field
import importlib.util
import json
from pathlib import Path
import sys
import types
import unittest


ROOT = Path(__file__).resolve().parents[1]
SRC_DIR = ROOT / "src"
for _entry in (str(ROOT), str(SRC_DIR)):
    if _entry not in sys.path:
        sys.path.insert(0, _entry)


def _install_optional_runtime_stubs() -> None:
    """Install minimal module stubs when `maa` / `cv2` are absent on the host Python."""
    if "cv2" not in sys.modules:
        try:
            __import__("cv2")
        except ModuleNotFoundError:
            sys.modules["cv2"] = types.ModuleType("cv2")

    if "maa" not in sys.modules:
        try:
            __import__("maa")
        except ModuleNotFoundError:
            maa_pkg = types.ModuleType("maa")
            maa_agent = types.ModuleType("maa.agent")
            maa_server = types.ModuleType("maa.agent.agent_server")
            maa_action = types.ModuleType("maa.custom_action")

            class _FakeAgentServer:
                registered: dict[str, type] = {}

                @classmethod
                def custom_action(cls, name: str):
                    def _decorator(action_cls):
                        cls.registered[name] = action_cls
                        return action_cls

                    return _decorator

            class _FakeCustomAction:
                pass

            maa_server.AgentServer = _FakeAgentServer
            maa_action.CustomAction = _FakeCustomAction
            sys.modules["maa"] = maa_pkg
            sys.modules["maa.agent"] = maa_agent
            sys.modules["maa.agent.agent_server"] = maa_server
            sys.modules["maa.custom_action"] = maa_action


_install_optional_runtime_stubs()

from maapetit.agent import registration  # noqa: E402
from maapetit.agent.daily.catalog import RESIDENT_NAME_ALIASES, resident_name_candidates  # noqa: E402
from maapetit.agent.task_control import TaskStopped  # noqa: E402
from maapetit.agent.action import npc_chat  # noqa: E402
from maapetit.agent.action.npc_chat import (  # noqa: E402
    CHOICE_ROI,
    ChoiceItem,
    collect_dialogue_choices,
    parse_npc_chat_params,
    run_npc_chat,
    select_dialogue_choice,
)


@dataclass(frozen=True)
class FakeOCRHit:
    text: str
    box: tuple[int, int, int, int]
    score: float = 1.0


@dataclass
class FakeFrame:
    name: str
    has_bubble: bool = False
    waiting_dots: bool = False
    hit_kind: str | None = None
    pills: list[tuple[int, int, int, int]] = field(default_factory=list)
    ocr_by_roi: dict[tuple[int, int, int, int], list[FakeOCRHit]] = field(default_factory=dict)
    choice_ocr: list[FakeOCRHit] = field(default_factory=list)
    nearby_npcs: set[str] = field(default_factory=set)
    main_hud: bool = False


class FakeClock:
    def __init__(self, start: float = 100.0):
        self.now = start

    def __call__(self) -> float:
        return self.now

    def advance(self, seconds: float) -> None:
        self.now += max(0.0, float(seconds))


class FakeUI:
    def is_main_hud(self, frame: FakeFrame | None = None) -> bool:
        return bool(frame and frame.main_hud)


class FakeDetector:
    def has_bubble_body(self, frame: FakeFrame) -> bool:
        return frame.has_bubble

    def find_choice_pills(self, frame: FakeFrame) -> list[tuple[int, int, int, int]]:
        return list(frame.pills)

    def detect(self, frame: FakeFrame, *, include_waiting: bool = False):
        if not frame.has_bubble and frame.hit_kind is None:
            return None
        if frame.pills:
            return types.SimpleNamespace(
                kind="choice",
                box=frame.pills[0],
                choice_count=len(frame.pills),
                choice_boxes=tuple(frame.pills),
            )
        if frame.waiting_dots:
            return types.SimpleNamespace(kind="waiting", choice_boxes=()) if include_waiting else None
        if frame.hit_kind is not None:
            return types.SimpleNamespace(kind=frame.hit_kind, choice_boxes=())
        if frame.has_bubble:
            return types.SimpleNamespace(kind="typing", choice_boxes=())
        return None


class FakeNavigator:
    def __init__(self, navigate_fn=None):
        self._navigate_fn = navigate_fn
        self.navigate_calls: list[tuple[str, float]] = []

    def detect_target_interact(self, frame: FakeFrame, target_name: str) -> bool:
        return target_name in frame.nearby_npcs

    def navigate_to(self, target_name: str, *, timeout_s: float = 65.0) -> bool:
        self.navigate_calls.append((target_name, timeout_s))
        if self._navigate_fn is None:
            return True
        return bool(self._navigate_fn(target_name, timeout_s))


class ScriptedRuntime:
    def __init__(self, frame_provider, clock: FakeClock, *, on_action=None):
        self._frame_provider = frame_provider
        self._clock = clock
        self._on_action = on_action
        self.ui = FakeUI()
        self.stopped = False
        self.logs: list[str] = []
        self.clicks: list[tuple[int, int, int, int]] = []
        self.keys: list[str] = []
        self.sleeps: list[float] = []
        self.raise_on_sleep = False

    def log(self, text: str, **kwargs) -> None:
        del kwargs
        self.logs.append(text)

    def capture(self) -> FakeFrame:
        return self._frame_provider()

    def ocr(self, *, roi=None, frame: FakeFrame | None = None, **kwargs):
        del kwargs
        assert frame is not None
        roi_key = tuple(int(v) for v in roi) if roi is not None else CHOICE_ROI
        if roi_key in frame.ocr_by_roi:
            return list(frame.ocr_by_roi[roi_key])
        if roi_key == CHOICE_ROI:
            return list(frame.choice_ocr)
        # Match choice_ocr entries whose center falls inside the requested pill ROI.
        rx, ry, rw, rh = roi_key
        matched = []
        for hit in frame.choice_ocr:
            hx, hy, hw, hh = hit.box
            cx, cy = hx + hw // 2, hy + hh // 2
            if rx <= cx <= rx + rw and ry <= cy <= ry + rh:
                matched.append(hit)
        return matched

    def click_box(self, box, *, post_delay: float = 0.45) -> bool:
        norm = tuple(int(v) for v in box)
        self.clicks.append(norm)
        if self._on_action:
            self._on_action("click_box", norm)
        self.sleep(post_delay)
        return True

    def press_key(self, target: str, *, post_delay: float = 0.4, **kwargs) -> bool:
        del kwargs
        self.keys.append(str(target))
        if self._on_action:
            self._on_action("press_key", str(target))
        self.sleep(post_delay)
        return True

    def sleep(self, seconds: float) -> None:
        self.sleeps.append(float(seconds))
        self._clock.advance(seconds)
        if self.raise_on_sleep and self.stopped:
            raise TaskStopped("stopped")


def _menu_frame(
    name: str,
    entries: list[tuple[str, tuple[int, int, int, int]]],
    *,
    include_pills: bool = True,
) -> FakeFrame:
    return FakeFrame(
        name=name,
        has_bubble=True,
        hit_kind="choice" if include_pills else "typing",
        pills=[box for _, box in entries] if include_pills else [],
        choice_ocr=[FakeOCRHit(text=text, box=box) for text, box in entries],
    )


def _load_mcp_server_module():
    from maapetit import mcp as mcp_module
    return mcp_module


class TestNpcChatRegistrationAndAliases(unittest.TestCase):
    def test_action_registered(self):
        self.assertIn("maapetit.npc_chat", registration._ACTION_TYPES)
        self.assertIs(registration._ACTION_TYPES["maapetit.npc_chat"], npc_chat.NpcChatAction)

    def test_bidirectional_aliases_and_param_validation(self):
        # 场景 10：异体字双向解析 + 参数校验
        expected_pairs = [
            ("萨飞里", "萨菲里"),
            ("绵朵莉", "棉朵莉"),
            ("缇卡", "媞卡"),
            ("热贝尔", "热贝儿"),
        ]
        for canonical, alias in expected_pairs:
            self.assertIn(canonical, RESIDENT_NAME_ALIASES)
            self.assertEqual(resident_name_candidates(canonical), (canonical, alias))
            self.assertEqual(resident_name_candidates(alias), (alias, canonical))

        self.assertEqual(resident_name_candidates("  云果 "), ("云果",))
        self.assertEqual(resident_name_candidates("  "), ())

        cfg = parse_npc_chat_params({"target_mode": "萨菲里", "max_rounds": 0, "nav_mode": "nearby_only"})
        self.assertEqual(cfg.target_name, "萨菲里")
        self.assertEqual(cfg.target_candidates, ("萨菲里", "萨飞里"))
        self.assertEqual(cfg.max_rounds, 0)
        self.assertEqual(cfg.nav_mode, "nearby_only")

        legacy = parse_npc_chat_params({"npc_name": "云果"})
        self.assertEqual(legacy.target_name, "云果")
        self.assertEqual(legacy.max_rounds, 5)

        with self.assertRaisesRegex(ValueError, "自定义友邻名称"):
            parse_npc_chat_params({"target_mode": "custom", "custom_name": "   "})
        with self.assertRaisesRegex(ValueError, "未指定目标友邻名称"):
            parse_npc_chat_params({})
        with self.assertRaises(ValueError):
            parse_npc_chat_params({"target_mode": "云果", "max_rounds": -1})
        with self.assertRaises(ValueError):
            parse_npc_chat_params({"target_mode": "云果", "max_rounds": True})
        with self.assertRaises(ValueError):
            parse_npc_chat_params({"target_mode": "云果", "nav_mode": "teleport"})


class TestNpcChatChoiceLogic(unittest.TestCase):
    def test_selects_chat_option_when_not_first_and_skips_danger_items(self):
        # 场景 6：多干扰项且「找你聊天。」非首位，绝不误点送礼/传送/委托/退出
        chat_box = (860, 360, 260, 44)
        choices = [
            ChoiceItem("送礼物", (860, 120, 260, 44)),
            ChoiceItem("去星空街市，逛街！", (860, 180, 260, 44)),
            ChoiceItem("日常委托", (860, 240, 260, 44)),
            ChoiceItem("现在没事了……", (860, 300, 260, 44)),
            ChoiceItem("找你聊天。", chat_box),
        ]
        decision = select_dialogue_choice(
            choices,
            chat_option_clicked=False,
            progressed_after_choice=False,
            need_more_rounds=True,
        )
        self.assertEqual(decision.action, "click_chat")
        self.assertIsNotNone(decision.choice)
        self.assertEqual(decision.choice.box, chat_box)

    def test_wait_when_menu_not_yet_dismissed_after_click(self):
        # 场景 2：刚点完「找你聊天。」菜单尚未消失，不得重复计数
        choices = [
            ChoiceItem("找你聊天。", (860, 260, 260, 44)),
            ChoiceItem("现在没事了……", (860, 320, 260, 44)),
        ]
        decision = select_dialogue_choice(
            choices,
            chat_option_clicked=True,
            progressed_after_choice=False,
            need_more_rounds=True,
        )
        self.assertEqual(decision.action, "wait")

    def test_mid_chat_reply_does_not_complete_round_and_skips_danger(self):
        # 场景 7：聊天中途普通回复选项 -> 点首个安全回复，不提前计完成轮次
        safe_box = (860, 240, 260, 44)
        choices = [
            ChoiceItem("送礼", (860, 180, 260, 44)),
            ChoiceItem("今天的阳光真舒服！", safe_box),
            ChoiceItem("下次再聊", (860, 300, 260, 44)),
        ]
        # 含 skip + exit 时视为回到主菜单；纯聊天中途选项不含 skip：
        mid_chat_choices = [
            ChoiceItem("今天的阳光真舒服！", safe_box),
            ChoiceItem("我也喜欢种花", (860, 300, 260, 44)),
        ]
        decision = select_dialogue_choice(
            mid_chat_choices,
            chat_option_clicked=True,
            progressed_after_choice=True,
            need_more_rounds=True,
        )
        self.assertEqual(decision.action, "click_reply")
        self.assertEqual(decision.choice.box, safe_box)

        # 即便主菜单只剩送礼 + 退出，也不会误点中间其他项
        root_without_chat = select_dialogue_choice(
            choices,
            chat_option_clicked=True,
            progressed_after_choice=True,
            need_more_rounds=False,
        )
        self.assertEqual(root_without_chat.action, "complete_and_exit")
        self.assertEqual(root_without_chat.choice.text, "下次再聊")

    def test_collect_choices_fallback_without_pills(self):
        # 胶囊配色微调导致 _find_choice_pills 漏检时，CHOICE_ROI 仍可捞出聊天/退出关键词，且过滤背景杂字
        chat_box = (880, 280, 180, 36)
        exit_box = (880, 340, 180, 36)
        frame = FakeFrame(
            name="color_shifted",
            has_bubble=True,
            pills=[],
            choice_ocr=[
                FakeOCRHit("背景路牌文字", (880, 120, 140, 30)),
                FakeOCRHit("找你聊天。", chat_box),
                FakeOCRHit("现在没事了……", exit_box),
            ],
        )
        runtime = ScriptedRuntime(lambda: frame, FakeClock())
        items = collect_dialogue_choices(runtime, FakeDetector(), frame)
        self.assertEqual([i.text for i in items], ["找你聊天。", "现在没事了……"])
        self.assertTrue(all(not i.is_pill for i in items))


class TestNpcChatStateMachine(unittest.TestCase):
    def test_menu_chained_multiple_rounds_and_exit(self):
        # 场景 1（情形 β）：菜单直连多轮 -> 气泡推进 -> 回到菜单 -> 再点找你聊天 -> 达标点现在没事了退出
        chat_box = (860, 260, 260, 44)
        exit_box = (860, 320, 260, 44)
        menu = _menu_frame("menu", [("找你聊天。", chat_box), ("现在没事了……", exit_box)])
        bubble = FakeFrame("bubble", has_bubble=True, hit_kind="teardrop")
        hud = FakeFrame("hud", main_hud=True, nearby_npcs={"云果"})

        phase = {"stage": "menu"}

        def on_action(kind, payload):
            if kind == "click_box" and payload == chat_box:
                phase["stage"] = "bubble_1"
            elif kind == "press_key" and payload == "skip":
                phase["stage"] = "menu"
            elif kind == "click_box" and payload == exit_box:
                phase["stage"] = "hud"

        def next_frame():
            return {"menu": menu, "bubble_1": bubble, "hud": hud}[phase["stage"]]

        clock = FakeClock()
        rt = ScriptedRuntime(next_frame, clock, on_action=on_action)
        nav = FakeNavigator()
        tracker_calls = []

        def tracker(runtime, name, *, category="友邻"):
            tracker_calls.append((name, category))
            return True

        cfg = parse_npc_chat_params({"target_mode": "云果", "max_rounds": 2, "nav_mode": "auto"})
        res = run_npc_chat(rt, cfg, navigator=nav, detector=FakeDetector(), tracker=tracker, clock=clock)

        self.assertTrue(res.succeeded)
        self.assertEqual(res.completed_rounds, 2)
        self.assertEqual(tracker_calls, [])
        self.assertEqual(nav.navigate_calls, [])
        self.assertEqual(rt.clicks, [chat_box, chat_box, exit_box])
        self.assertEqual(rt.keys, ["skip", "skip"])

    def test_stale_menu_after_click_does_not_double_count(self):
        # 场景 2（状态机端到端）：点完找你聊天后连续 2 帧菜单仍未消失，不重复计数
        chat_box = (860, 260, 260, 44)
        exit_box = (860, 320, 260, 44)
        menu = _menu_frame("menu", [("找你聊天。", chat_box), ("现在没事了……", exit_box)])
        bubble = FakeFrame("bubble", has_bubble=True, hit_kind="typing")
        hud = FakeFrame("hud", main_hud=True)

        state = {"stage": "menu", "stale_left": 0}

        def on_action(kind, payload):
            if kind == "click_box" and payload == chat_box:
                state["stage"] = "stale_menu"
                state["stale_left"] = 2
            elif kind == "press_key" and payload == "skip":
                state["stage"] = "menu_after"
            elif kind == "click_box" and payload == exit_box:
                state["stage"] = "hud"

        def next_frame():
            if state["stage"] == "stale_menu":
                if state["stale_left"] > 0:
                    state["stale_left"] -= 1
                    return menu
                state["stage"] = "bubble"
            if state["stage"] in ("menu", "menu_after"):
                return menu
            if state["stage"] == "bubble":
                return bubble
            return hud

        clock = FakeClock()
        rt = ScriptedRuntime(next_frame, clock, on_action=on_action)
        cfg = parse_npc_chat_params({"target_mode": "云果", "max_rounds": 1})
        res = run_npc_chat(rt, cfg, navigator=FakeNavigator(), detector=FakeDetector(), tracker=lambda *a, **k: False, clock=clock)

        self.assertTrue(res.succeeded)
        self.assertEqual(res.completed_rounds, 1)
        self.assertEqual(rt.clicks, [chat_box, exit_box])
        self.assertEqual(rt.keys, ["skip"])

    def test_return_to_hud_reuses_nearby_interact_without_map(self):
        # 场景 3（情形 α）：每轮退回主界面 -> 下一轮面前仍有 [F] 云果，直接按 interact 不开地图
        chat_box = (860, 260, 260, 44)
        hud_near = FakeFrame("hud_near", main_hud=True, nearby_npcs={"云果"})
        menu = _menu_frame("menu", [("找你聊天。", chat_box), ("现在没事了……", (860, 320, 260, 44))])
        bubble = FakeFrame("bubble", has_bubble=True, hit_kind="teardrop")

        state = {"stage": "hud_near"}

        def on_action(kind, payload):
            if kind == "press_key" and payload == "interact":
                state["stage"] = "menu"
            elif kind == "click_box" and payload == chat_box:
                state["stage"] = "bubble"
            elif kind == "press_key" and payload == "skip":
                state["stage"] = "hud_near"

        def next_frame():
            return {"hud_near": hud_near, "menu": menu, "bubble": bubble}[state["stage"]]

        tracker_calls = []
        clock = FakeClock()
        rt = ScriptedRuntime(next_frame, clock, on_action=on_action)
        nav = FakeNavigator()
        cfg = parse_npc_chat_params({"target_mode": "云果", "max_rounds": 2, "nav_mode": "auto"})
        res = run_npc_chat(
            rt,
            cfg,
            navigator=nav,
            detector=FakeDetector(),
            tracker=lambda *a, **k: (tracker_calls.append(a), True)[1],
            clock=clock,
        )

        self.assertTrue(res.succeeded)
        self.assertEqual(res.completed_rounds, 2)
        self.assertEqual(tracker_calls, [])
        self.assertEqual(rt.keys.count("interact"), 2)
        self.assertEqual(rt.keys.count("skip"), 2)

    def test_npc_walked_away_auto_vs_nearby_only(self):
        # 场景 4：友邻走开 [F] 消失 -> auto 触发寻路追人（含别名匹配）；nearby_only 不开地图安全退出
        chat_box = (860, 260, 260, 44)
        hud_empty = FakeFrame("hud_empty", main_hud=True)
        hud_near_alias = FakeFrame("hud_near", main_hud=True, nearby_npcs={"萨菲里"})
        menu = _menu_frame("menu", [("找你聊天。", chat_box), ("现在没事了……", (860, 320, 260, 44))])
        bubble = FakeFrame("bubble", has_bubble=True, hit_kind="teardrop")

        # 4a. auto 模式：第 1 轮在面前完成，第 2 轮 NPC 走远，主名追踪失败后别名「萨菲里」成功寻路
        state = {"stage": "hud_near", "rounds_done": 0}

        def on_action_auto(kind, payload):
            if kind == "press_key" and payload == "interact":
                state["stage"] = "menu"
            elif kind == "click_box" and payload == chat_box:
                state["stage"] = "bubble"
            elif kind == "press_key" and payload == "skip":
                state["rounds_done"] += 1
                state["stage"] = "hud_empty"

        tracker_calls = []

        def tracker(runtime, name, *, category="友邻"):
            del runtime, category
            tracker_calls.append(name)
            return name == "萨菲里"

        def navigate_fn(name, timeout_s):
            del timeout_s
            self.assertEqual(name, "萨菲里")
            state["stage"] = "hud_near"
            return True

        clock = FakeClock()
        rt = ScriptedRuntime(
            lambda: {"hud_near": hud_near_alias, "hud_empty": hud_empty, "menu": menu, "bubble": bubble}[state["stage"]],
            clock,
            on_action=on_action_auto,
        )
        nav = FakeNavigator(navigate_fn=navigate_fn)
        cfg = parse_npc_chat_params({"target_mode": "萨飞里", "max_rounds": 2, "nav_mode": "auto", "reacquire_wait_s": 0.4})
        res = run_npc_chat(rt, cfg, navigator=nav, detector=FakeDetector(), tracker=tracker, clock=clock)

        self.assertTrue(res.succeeded)
        self.assertEqual(res.completed_rounds, 2)
        self.assertEqual(res.nav_attempts, 1)
        self.assertEqual(tracker_calls, ["萨飞里", "萨菲里"])
        self.assertEqual(len(nav.navigate_calls), 1)

        # 4b. nearby_only 模式：第 1 轮完成后走远，绝不开地图，安全退出
        state2 = {"stage": "hud_near"}

        def on_action_nearby(kind, payload):
            if kind == "press_key" and payload == "interact":
                state2["stage"] = "menu"
            elif kind == "click_box" and payload == chat_box:
                state2["stage"] = "bubble"
            elif kind == "press_key" and payload == "skip":
                state2["stage"] = "hud_empty"

        tracker_calls_2 = []
        clock2 = FakeClock()
        rt2 = ScriptedRuntime(
            lambda: {"hud_near": hud_near_alias, "hud_empty": hud_empty, "menu": menu, "bubble": bubble}[state2["stage"]],
            clock2,
            on_action=on_action_nearby,
        )
        cfg2 = parse_npc_chat_params({"target_mode": "萨飞里", "max_rounds": 3, "nav_mode": "nearby_only", "reacquire_wait_s": 0.4})
        res2 = run_npc_chat(
            rt2,
            cfg2,
            navigator=FakeNavigator(),
            detector=FakeDetector(),
            tracker=lambda *a, **k: (tracker_calls_2.append(a), True)[1],
            clock=clock2,
        )
        self.assertTrue(res2.succeeded)
        self.assertEqual(res2.completed_rounds, 1)
        self.assertEqual(tracker_calls_2, [])
        self.assertIn("仅原地模式", res2.exit_reason)

    def test_indoor_tracking_fails_twice_stops_safely(self):
        # 场景 5：室内不在面前且 start_map_tracking 连续失败 2 次 -> 安全停机并提示室内/仅原地模式
        hud_empty = FakeFrame("hud_empty", main_hud=True)
        tracker_calls = []
        clock = FakeClock()
        rt = ScriptedRuntime(lambda: hud_empty, clock)
        cfg = parse_npc_chat_params({"target_mode": "云果", "max_rounds": 3, "nav_mode": "auto", "reacquire_wait_s": 0.2})
        res = run_npc_chat(
            rt,
            cfg,
            navigator=FakeNavigator(),
            detector=FakeDetector(),
            tracker=lambda runtime, name, *, category="友邻": (tracker_calls.append(name), False)[1],
            clock=clock,
        )
        self.assertFalse(res.succeeded)
        self.assertEqual(res.completed_rounds, 0)
        self.assertEqual(res.nav_attempts, 2)
        self.assertEqual(len(tracker_calls), 2)
        self.assertIn("仅原地聊天", res.exit_reason)
        self.assertIn("室内", res.exit_reason)

    def test_mid_chat_reply_in_loop_counts_single_round(self):
        # 场景 7（状态机端到端）：找你聊天 -> 普通回复 -> 对白 -> 回到菜单退出，只计 1 轮
        chat_box = (860, 260, 260, 44)
        reply_box = (860, 220, 260, 44)
        exit_box = (860, 320, 260, 44)
        root_menu = _menu_frame("root", [("找你聊天。", chat_box), ("现在没事了……", exit_box)])
        reply_menu = _menu_frame("reply", [("真不错！", reply_box), ("下次我也试试", (860, 280, 260, 44))])
        bubble = FakeFrame("bubble", has_bubble=True, hit_kind="teardrop")
        hud = FakeFrame("hud", main_hud=True)

        stage = {"cur": "root"}

        def on_action(kind, payload):
            if kind == "click_box" and payload == chat_box:
                stage["cur"] = "reply"
            elif kind == "click_box" and payload == reply_box:
                stage["cur"] = "bubble"
            elif kind == "press_key" and payload == "skip":
                stage["cur"] = "root"
            elif kind == "click_box" and payload == exit_box:
                stage["cur"] = "hud"

        clock = FakeClock()
        rt = ScriptedRuntime(
            lambda: {"root": root_menu, "reply": reply_menu, "bubble": bubble, "hud": hud}[stage["cur"]],
            clock,
            on_action=on_action,
        )
        cfg = parse_npc_chat_params({"target_mode": "云果", "max_rounds": 1})
        res = run_npc_chat(rt, cfg, navigator=FakeNavigator(), detector=FakeDetector(), tracker=lambda *a, **k: False, clock=clock)

        self.assertTrue(res.succeeded)
        self.assertEqual(res.completed_rounds, 1)
        self.assertEqual(rt.clicks, [chat_box, reply_box, exit_box])

    def test_waiting_dots_does_not_skip_or_end_dialogue(self):
        # 场景 8：三圆点等待动画期间（含连续 6 帧）不误判结束、不按 skip
        chat_box = (860, 260, 260, 44)
        exit_box = (860, 320, 260, 44)
        menu = _menu_frame("menu", [("找你聊天。", chat_box), ("现在没事了……", exit_box)])
        dots = FakeFrame("dots", has_bubble=True, waiting_dots=True, hit_kind=None)
        blank = FakeFrame("blank", has_bubble=False, waiting_dots=False, hit_kind=None, main_hud=False)

        frames_after_click = [dots] * 6 + [blank, blank, blank, blank]
        idx = {"clicked": False, "pos": 0}

        def on_action(kind, payload):
            if kind == "click_box" and payload == chat_box:
                idx["clicked"] = True

        def next_frame():
            if not idx["clicked"]:
                return menu
            pos = idx["pos"]
            idx["pos"] = min(pos + 1, len(frames_after_click) - 1)
            return frames_after_click[pos]

        clock = FakeClock()
        rt = ScriptedRuntime(next_frame, clock, on_action=on_action)
        cfg = parse_npc_chat_params({"target_mode": "云果", "max_rounds": 1})
        res = run_npc_chat(rt, cfg, navigator=FakeNavigator(), detector=FakeDetector(), tracker=lambda *a, **k: False, clock=clock)

        self.assertTrue(res.succeeded)
        self.assertEqual(res.completed_rounds, 1)
        # 6 帧三圆点期间绝不能按 skip，直到 4 帧空白才确认对话结束
        self.assertEqual(rt.keys, [])
        self.assertGreaterEqual(idx["pos"], 9)

    def test_consecutive_unavailable_stops_safely(self):
        # 场景 9：连续 2 轮无聊天选项（exit_unavailable）安全停机
        exit_box = (860, 320, 260, 44)
        no_chat_menu = _menu_frame("no_chat", [("送礼", (860, 200, 260, 44)), ("现在没事了……", exit_box)])
        hud_near = FakeFrame("hud_near", main_hud=True, nearby_npcs={"云果"})

        stage = {"cur": "hud_near"}

        def on_action(kind, payload):
            if kind == "press_key" and payload == "interact":
                stage["cur"] = "no_chat"
            elif kind == "click_box" and payload == exit_box:
                stage["cur"] = "hud_near"

        clock = FakeClock()
        rt = ScriptedRuntime(
            lambda: hud_near if stage["cur"] == "hud_near" else no_chat_menu,
            clock,
            on_action=on_action,
        )
        cfg = parse_npc_chat_params({"target_mode": "云果", "max_rounds": 5})
        res = run_npc_chat(rt, cfg, navigator=FakeNavigator(), detector=FakeDetector(), tracker=lambda *a, **k: False, clock=clock)

        self.assertFalse(res.succeeded)
        self.assertEqual(res.completed_rounds, 0)
        self.assertEqual(rt.clicks, [exit_box, exit_box])
        self.assertIn("连续 2 轮", res.exit_reason)

    def test_infinite_rounds_stops_immediately_when_stopped(self):
        # 场景 10b：max_rounds=0 持续循环遇 runtime.stopped 立即退出并汇报已完成轮数
        chat_box = (860, 260, 260, 44)
        menu = _menu_frame("menu", [("找你聊天。", chat_box), ("现在没事了……", (860, 320, 260, 44))])
        bubble = FakeFrame("bubble", has_bubble=True, hit_kind="teardrop")

        stage = {"cur": "menu", "chat_clicks": 0}
        clock = FakeClock()

        def on_action(kind, payload):
            if kind == "click_box" and payload == chat_box:
                stage["chat_clicks"] += 1
                if stage["chat_clicks"] >= 4:
                    rt.stopped = True
                stage["cur"] = "bubble"
            elif kind == "press_key" and payload == "skip":
                stage["cur"] = "menu"

        rt = ScriptedRuntime(lambda: menu if stage["cur"] == "menu" else bubble, clock, on_action=on_action)
        cfg = parse_npc_chat_params({"target_mode": "云果", "max_rounds": 0})
        res = run_npc_chat(rt, cfg, navigator=FakeNavigator(), detector=FakeDetector(), tracker=lambda *a, **k: False, clock=clock)

        self.assertTrue(res.succeeded)
        self.assertEqual(res.completed_rounds, 3)
        self.assertIn("手动停止", res.exit_reason)

    def test_task_stopped_exception_logs_summary_and_reraises(self):
        # 场景 10c：runtime.sleep 抛出 TaskStopped 时先写汇总日志再向上传播
        chat_box = (860, 260, 260, 44)
        menu = _menu_frame("menu", [("找你聊天。", chat_box), ("现在没事了……", (860, 320, 260, 44))])
        clock = FakeClock()

        def on_action(kind, payload):
            del payload
            if kind == "click_box":
                rt.stopped = True

        rt = ScriptedRuntime(lambda: menu, clock, on_action=on_action)
        rt.raise_on_sleep = True
        cfg = parse_npc_chat_params({"target_mode": "云果", "max_rounds": 0})
        with self.assertRaises(TaskStopped):
            run_npc_chat(rt, cfg, navigator=FakeNavigator(), detector=FakeDetector(), tracker=lambda *a, **k: False, clock=clock)
        self.assertTrue(any("已完成 0 轮" in msg and "手动停止" in msg for msg in rt.logs))

    def test_stale_menu_reclicks_only_after_cooldown_without_counting(self):
        # 场景 2b：菜单持续不消失超过冷却时间后补点一次，仍不重复计数
        chat_box = (860, 260, 260, 44)
        exit_box = (860, 320, 260, 44)
        menu = _menu_frame("menu", [("找你聊天。", chat_box), ("现在没事了……", exit_box)])
        bubble = FakeFrame("bubble", has_bubble=True, hit_kind="teardrop")
        hud = FakeFrame("hud", main_hud=True)

        state = {"clicks": 0, "stage": "menu"}

        def on_action(kind, payload):
            if kind == "click_box" and payload == chat_box:
                state["clicks"] += 1
                if state["clicks"] >= 2:
                    state["stage"] = "bubble"
            elif kind == "press_key" and payload == "skip":
                state["stage"] = "menu"
            elif kind == "click_box" and payload == exit_box:
                state["stage"] = "hud"

        clock = FakeClock()
        rt = ScriptedRuntime(
            lambda: {"menu": menu, "bubble": bubble, "hud": hud}[state["stage"]],
            clock,
            on_action=on_action,
        )
        cfg = parse_npc_chat_params({"target_mode": "云果", "max_rounds": 1})
        res = run_npc_chat(rt, cfg, navigator=FakeNavigator(), detector=FakeDetector(), tracker=lambda *a, **k: False, clock=clock)
        self.assertTrue(res.succeeded)
        self.assertEqual(res.completed_rounds, 1)
        self.assertEqual(rt.clicks, [chat_box, chat_box, exit_box])


class TestNpcChatConfigIntegration(unittest.TestCase):
    def test_json_utf8_no_bom_and_mcp_server_discovery(self):
        # 场景 11：Routine.json / common.json 合法 UTF-8 无 BOM + ai/mcp_server.py 正常识别
        for rel in ("tasks/Routine.json", "resource/pipeline/common.json"):
            raw = (ROOT / rel).read_bytes()
            self.assertFalse(raw.startswith(b"\xef\xbb\xbf"), f"{rel} should not have UTF-8 BOM")
            parsed = json.loads(raw.decode("utf-8"))
            self.assertIsInstance(parsed, dict)

        common = json.loads((ROOT / "resource/pipeline/common.json").read_text(encoding="utf-8"))
        node = common["MaaPetit_NpcChat"]
        self.assertEqual(node["custom_action"], "maapetit.npc_chat")
        self.assertEqual(node["timeout"], 7200000)
        self.assertEqual(node["custom_action_param"]["target_mode"], "云果")
        self.assertEqual(node["custom_action_param"]["max_rounds"], 5)
        self.assertEqual(node["custom_action_param"]["nav_mode"], "auto")

        mcp = _load_mcp_server_module()
        interface = mcp.load_interface()
        self.assertIn("NpcChat_Target", interface["options"])

        tasks = mcp.list_tasks({})
        entry = next((item for item in tasks if item["name"] == "npc_chat"), None)
        self.assertIsNotNone(entry)
        self.assertEqual(entry["label"], "自动找友邻聊天")
        self.assertEqual(entry["group"], ["routine"])
        self.assertFalse(entry["default_enabled"])
        self.assertEqual(
            entry["options"],
            ["NpcChat_Target", "NpcChat_CustomName", "NpcChat_Rounds", "NpcChat_NavMode"],
        )

        opts = {item["key"]: item for item in mcp.get_task_options({"task": "npc_chat"})["options"]}
        self.assertEqual(len(opts), 4)
        self.assertEqual(opts["NpcChat_Target"]["default"], "yunguo")
        self.assertEqual(len(opts["NpcChat_Target"]["cases"]), 18)
        self.assertEqual(opts["NpcChat_CustomName"]["type"], "input")
        self.assertEqual(opts["NpcChat_CustomName"]["fields"][0]["default"], "")
        self.assertEqual(opts["NpcChat_Rounds"]["default"], "rounds_5")
        self.assertEqual(len(opts["NpcChat_Rounds"]["cases"]), 7)
        self.assertEqual(opts["NpcChat_NavMode"]["default"], "auto")
        self.assertEqual([c["name"] for c in opts["NpcChat_NavMode"]["cases"]], ["auto", "nearby_only"])


if __name__ == "__main__":
    unittest.main()
