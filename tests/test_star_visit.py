from contextlib import nullcontext
from unittest.mock import Mock, patch

import cv2
import numpy as np
import pytest

from maapetit.agent import star_visit as star
from maapetit.agent.daily.runtime import OCRHit
from maapetit.agent.game_view import GameViewport
from maapetit.agent.star_clipboard import TextClipboard
from maapetit.agent.task_control import TaskStopped


def screen(n=0, enabled=False):
    frame = np.full((720, 1280), 210, np.uint8)
    for name, x, y in (("use", 500, 157), ("paste", 824, 314), ("visit", 608, 472)):
        tile = star._template("star_code_" + name)
        if name == "visit" and enabled:
            tile = cv2.bitwise_not(tile)
        h, w = tile.shape
        frame[y:y+h, x:x+w] = tile
    for x in (505, 542, 578, 615, 659, 695, 732, 768)[:n]:
        frame[328:347, x-4:x+4] = 55
    return cv2.cvtColor(frame, cv2.COLOR_GRAY2BGR)


def fake_clipboard():
    cb = TextClipboard.__new__(TextClipboard)
    cb.user = Mock()
    cb.window = 1
    cb.user.GetClipboardOwner.return_value = cb.window
    cb.opened = nullcontext
    cb.user.GetClipboardSequenceNumber.return_value = 42
    cb.snapshot = Mock(side_effect=["previous", "ABCD1234", "ABCD1234"])
    cb.replace = Mock()
    return cb


def test_visit_and_restore():
    cb = fake_clipboard()
    rt = Mock(stopped=False)
    rt.capture.side_effect = [screen(), screen(8, True), screen(8, True), screen(8, True), np.zeros_like(screen())]
    rt.ocr.side_effect = [[OCRHit("请求已发出", (460, 165, 150, 25))],
                          [OCRHit("Esc", (1100, 30, 34, 20)), OCRHit("跳过", (1150, 31, 48, 22))]]
    with patch.object(star, "TextClipboard", return_value=cb):
        assert star.visit_by_star_code(rt, " abcd1234 ")
    rt.press_key.assert_called_once_with("Esc", post_delay=.65)
    assert not rt.ocr.call_args_list[0].kwargs["frame"][315:360, 485:790].any()
    assert [c.args for c in rt.click.call_args_list] == [(860, 339), (640, 487)]
    assert [c.args for c in cb.replace.call_args_list] == [("ABCD1234",), ("previous",)]
    assert "ABCD1234" not in str(rt.log.call_args_list)


@pytest.mark.parametrize("stage", ["before_open", "after_paste", "waiting"])
def test_fishing_deadline_stops_visit_and_restores_clipboard(stage):
    cb = fake_clipboard()
    rt = Mock(stopped=False, allow_background=True)
    rt.capture.side_effect = [screen(), screen(8, True), screen(8, True), screen(8, True)]
    rt.ocr.return_value = []

    def expired():
        return {"before_open": True, "after_paste": rt.click.called, "waiting": rt.ocr.called}[stage]

    with patch.object(star, "TextClipboard", return_value=cb):
        assert not star.visit_by_star_code(rt, "ABCD1234", expired=expired)
    assert rt.allow_background
    assert rt.click.call_count == {"before_open": 0, "after_paste": 1, "waiting": 2}[stage]
    if stage == "before_open":
        rt.capture.assert_not_called()
        cb.replace.assert_not_called()
    else:
        assert [c.args for c in cb.replace.call_args_list] == [("ABCD1234",), ("previous",)]


@pytest.mark.parametrize("code", [None, "", "ABCD", "12345678", "ABC!1234", "ABCDEFGH5"])
def test_reject_before_input(code):
    rt = Mock(stopped=False)
    assert not star.visit_by_star_code(rt, code)
    rt.capture.assert_not_called()


@pytest.mark.parametrize("count,enabled", [(7, True), (8, False)])
def test_incomplete_or_disabled(count, enabled):
    rt = Mock(stopped=False)
    rt.capture.side_effect = [screen()] + [screen(count, enabled)] * 7
    with patch.object(star, "TextClipboard", return_value=fake_clipboard()):
        assert not star.visit_by_star_code(rt, "ABCD1234")
    assert rt.click.call_count == 1


@pytest.mark.parametrize("prefill", ["cursor", "partial", "full"])
def test_paste_replaces_input_even_if_button_already_enabled(prefill):
    initial = screen(8 if prefill == "full" else 2 if prefill == "partial" else 0, prefill == "full")
    if prefill == "cursor":
        initial[328:351, 504:507] = 75
        assert star.filled_cells(initial, *star.panel(initial)) == 0
    if prefill == "full":
        initial[328:347, 495:502] = 50
    rt = Mock(stopped=False)
    rt.capture.side_effect = [initial, screen(8, True), screen(8, True)]
    with patch.object(star, "TextClipboard", return_value=fake_clipboard()), patch.object(star, "_wait_for_arrival", return_value=True):
        assert star.visit_by_star_code(rt, "ABCD1234")
    assert [c.args for c in rt.click.call_args_list] == [(860, 339), (640, 487)]


def test_missed_paste_must_not_submit_old_code():
    rt = Mock(stopped=False)
    rt.capture.return_value = screen(8, True)
    with patch.object(star, "TextClipboard", return_value=fake_clipboard()):
        assert not star.visit_by_star_code(rt, "ABCD1234")
    assert rt.click.call_count == 1


def test_bad_star_code_message_stops_without_resending():
    rt = Mock(stopped=False)
    rt.capture.return_value = screen(8, True)
    rt.ocr.return_value = [OCRHit("当前星空码错误，", (420, 160, 180, 24)), OCRHit("请重新输入", (610, 160, 160, 24))]
    assert not star._wait_for_arrival(rt)
    assert "当前星空码错误，请重新输入" in rt.log.call_args.args[0]
    rt.click.assert_not_called()
    rt.sleep.assert_not_called()


def test_no_overwrite_concurrent_copy():
    rt = Mock(stopped=False)
    cb = fake_clipboard()
    cb.user.GetClipboardSequenceNumber.side_effect = [42, 43]
    cb.snapshot.side_effect = ["previous", "OTHER123"]
    rt.capture.side_effect = [screen(), screen(8, True)]
    with patch.object(star, "TextClipboard", return_value=cb):
        assert not star.visit_by_star_code(rt, "ABCD1234")
    assert rt.click.call_count == 1
    cb.replace.assert_called_once_with("ABCD1234")


def test_cancellation_restores_clipboard():
    cb = fake_clipboard()
    with pytest.raises(TaskStopped), cb.borrow("ABCD1234"):
        raise TaskStopped("stop")
    cb.replace.assert_called_with("previous")


def test_main_menu_to_multiplayer_to_use_tab():
    rt = Mock(stopped=False)
    hud = np.zeros((720, 1280, 3), np.uint8)
    icon = star._template("multiplayer_entry")
    hud[35:67, 70:113] = cv2.cvtColor(icon, cv2.COLOR_GRAY2BGR)
    menu = np.zeros_like(hud)
    other_tab = menu.copy()
    other_tab[157:184, 500:604] = 255 - screen()[157:184, 500:604]
    blank = screen()
    rt.capture.side_effect = [hud, menu, other_tab, blank]
    rt.find_text.side_effect = [None, Mock(score=.93, box=(295, 587, 70, 22))]
    assert star.open_panel(rt) is blank
    assert rt.click.call_args_list[0].kwargs == {"hold_alt": True}
    rt.click_box.assert_called_once_with((295, 587, 70, 22))
    assert rt.click.call_args_list[-1].args == (552, 170)


@pytest.mark.parametrize("marker", ["回家", "phone"])
@pytest.mark.parametrize("width", [1920, 2560])
def test_visit_from_guest_hud_after_closing_nested_menus(marker, width):
    viewport = GameViewport((width, 1080), 0, 1080)
    rt = Mock(stopped=False, frame_viewport=viewport)
    overlay, phone, guest, loading = (np.zeros_like(screen()) for _ in range(4))
    blank = screen()
    rt.capture.side_effect = [overlay, phone, guest, loading, blank]

    def find(pattern, *, frame, roi, anchor="auto", **kwargs):
        if frame is guest and anchor == "hud" and roi == star._RETURN_HOME_ROI and pattern == marker == "回家":
            return OCRHit(marker, (855, 60, 32, 18))
        return None

    def phone_labels(*, frame, **kwargs):
        hits = [OCRHit("Esc", (20, 5, 38, 20))]
        if frame is guest:
            hits.append(OCRHit("267 ms", (30, 65, 45, 15)))
        return hits

    rt.find_text.side_effect = find
    rt.ocr.side_effect = phone_labels
    assert star.open_panel(rt) is blank
    assert [c.args for c in rt.press_key.call_args_list] == [("menu",), ("menu",)]
    rt.click.assert_called_once_with(viewport.hud_x(130), 40, hold_alt=True)


def test_unknown_screen_limits_escape_and_never_clicks():
    rt = Mock(stopped=False)
    rt.capture.return_value = np.zeros_like(screen())
    rt.find_text.return_value = None
    rt.ocr.return_value = []
    assert star.open_panel(rt) is None
    assert rt.press_key.call_count == 3
    rt.click.assert_not_called()


def test_deadline_during_hud_search_prevents_escape():
    rt = Mock(stopped=False)
    rt.capture.return_value = np.zeros_like(screen())
    rt.find_text.return_value = None
    rt.ocr.return_value = []
    assert star.open_panel(rt, expired=lambda: rt.find_text.called) is None
    rt.press_key.assert_not_called()
    rt.click.assert_not_called()


def test_shared_visit_restores_caller_state_when_stopped():
    rt = Mock(stopped=False, allow_background=True)
    session = Mock()

    def cancel():
        assert not rt.allow_background
        raise TaskStopped("stop")

    rt.capture.side_effect = cancel
    with patch.object(star, "active_session", return_value=session), pytest.raises(TaskStopped):
        star.visit_by_star_code(rt, "ABCD1234")
    assert rt.allow_background is True
    session.evidence.release_frame.assert_called_once()
    session.set_allow_background.assert_called_once_with(True)


def test_star_visit_is_experimental_and_opt_in():
    import json
    from pathlib import Path

    routine = Path(__file__).resolve().parents[1] / "tasks" / "Routine.json"
    tasks = json.loads(routine.read_text(encoding="utf-8"))["task"]
    task, = [item for item in tasks if item["name"] == "star_visit"]
    assert task["group"] == ["experimental"]
    assert task["default_check"] is False


@pytest.mark.parametrize("message", [
    "该星球正在建设中，暂时无法拜访。", "星空码已过期", "对方已关闭访问权限", "星球人数已满",
    "联机玩家客户端版本不一致，无法进行多人游戏",
    "主人正忙，没有回应拜访请求", "访问请求已被拒绝", "目标星球主人某位好友正忙，没有回应拜访请求。",
])
def test_rejection_after_pending_never_resends(message):
    rt = Mock(stopped=False)
    rt.capture.return_value = screen(8, True)
    box = (450, 165, 250, 25)
    sent = [OCRHit("访问请求已发出", box)]
    rt.ocr.side_effect = [sent, sent, [], [OCRHit(message[:3], box), OCRHit(message[3:], box)]]
    assert not star._wait_for_arrival(rt)
    assert sum("等待对方回应" in c.args[0] for c in rt.log.call_args_list) == 1
    assert "失败" in rt.log.call_args.args[0]
    rt.click.assert_not_called()
    rt.press_key.assert_not_called()


def test_star_visit_unknown_prompt_times_out_without_input():
    rt = Mock(stopped=False)
    rt.capture.return_value = np.zeros_like(screen())
    rt.ocr.return_value = [OCRHit("确认", (675, 460, 60, 20)), OCRHit("Esc 跳过", (210, 26, 110, 24)),
                           OCRHit("拜访请求已发送", (480, 170, 220, 26))]
    with patch.object(star.task_time, "monotonic", side_effect=[0, 0, 91]):
        assert not star._wait_for_arrival(rt)
    assert "超时" in rt.log.call_args.args[0]
    rt.click.assert_not_called()
    rt.press_key.assert_not_called()


def test_star_visit_home_requires_two_consecutive_frames():
    rt = Mock(stopped=False)
    rt.capture.return_value = np.zeros_like(screen())
    home = [OCRHit("回家", (770, 55, 55, 24))]
    rt.ocr.side_effect = [home, [], home, home]
    assert star._wait_for_arrival(rt)
    assert rt.capture.call_count == 4
    rt.press_key.assert_not_called()


def test_same_text_with_new_clipboard_sequence_can_visit_without_overwriting_copy():
    cb = fake_clipboard()
    cb.user.GetClipboardSequenceNumber.side_effect = [42, 43]
    rt = Mock(stopped=False)
    rt.capture.side_effect = [screen(), screen(8, True), screen(8, True)]
    with patch.object(star, "TextClipboard", return_value=cb), patch.object(star, "_wait_for_arrival", return_value=True):
        assert star.visit_by_star_code(rt, "ABCD1234")
    assert [c.args for c in rt.click.call_args_list] == [(860, 339), (640, 487)]
    cb.replace.assert_called_once_with("ABCD1234")


def test_clipboard_owner_changed_before_sequence_sample_does_not_restore():
    cb = fake_clipboard()
    cb.user.GetClipboardOwner.return_value = 99
    with cb.borrow("ABCD1234"):
        pass
    cb.replace.assert_called_once_with("ABCD1234")


@pytest.mark.parametrize(("formats", "hint"), [
    ([2], "图片"), ([8, 17], "图片"), ([13, 8], "图片"),
    ([15, 8], "文件"), ([49160], "非纯文本"),
])
def test_clipboard_notice_preserves_nontext_and_hides_code(formats, hint):
    cb = fake_clipboard()
    cb.snapshot = TextClipboard.snapshot.__get__(cb)
    cb.user.EnumClipboardFormats.side_effect = [*formats, 0]
    rt = Mock(stopped=False)
    rt.capture.return_value = screen()
    with (patch.object(star, "TextClipboard", return_value=cb),
          patch("maapetit.agent.star_clipboard.ct.set_last_error", create=True),
          patch("maapetit.agent.star_clipboard.ct.get_last_error", return_value=0, create=True)):
        assert not star.visit_by_star_code(rt, "ABCD1234")
    message = rt.log.call_args.args[0]
    assert hint in message and "纯文本" in message and "ABCD1234" not in message
    assert "复制目标星空码" in message and "一键前往" in message
    cb.user.GetClipboardData.assert_not_called()
    cb.replace.assert_not_called()
    rt.click.assert_not_called()


def test_busy_clipboard_has_its_own_hint():
    cb = fake_clipboard()
    cb.opened = TextClipboard.opened.__get__(cb)
    cb.user.OpenClipboard.return_value = False
    rt = Mock(stopped=False)
    rt.capture.return_value = screen()
    with patch.object(star, "TextClipboard", return_value=cb):
        assert not star.visit_by_star_code(rt, "ABCD1234")
    assert "占用" in rt.log.call_args.args[0]
    cb.replace.assert_not_called()
    rt.click.assert_not_called()


def test_same_clipboard_and_panel_reuse_requires_local_verification():
    cb = fake_clipboard()
    cb.snapshot.side_effect = ["ABCD1234", "ABCD1234"]
    rt = Mock(stopped=False)
    rt.capture.return_value = screen(8, True)
    with (patch.object(star, "TextClipboard", return_value=cb),
          patch.object(star, "_matches_target", return_value=True) as check,
          patch.object(star, "_wait_for_arrival", return_value=True)):
        assert star.visit_by_star_code(rt, "ABCD1234")
    assert check.call_count == 2
    assert rt.click.call_count == 2
    cb.replace.assert_not_called()


def test_identical_clipboard_not_modified_even_on_stop():
    cb = fake_clipboard()
    cb.snapshot.side_effect = ["ABCD1234"]
    with pytest.raises(TaskStopped), cb.borrow("ABCD1234"):
        raise TaskStopped("stop")
    cb.replace.assert_not_called()
    cb.user.DestroyWindow.assert_called_once()


def test_local_code_check_rejects_wrong_or_uncertain_characters():
    cells = star._cell_ink(screen(8, True), (860, 339), (640, 487))
    model = Mock()
    keys = list("_ABCD1234")
    scores = np.eye(len(keys), dtype=np.float32)[None, :, :]
    model.run.return_value = scores
    with patch.object(star, "_local_ocr", return_value=(model, keys)):
        assert star._matches_target(cells, "ABCD1234")
        assert not star._matches_target(cells, "ABCD1235")
        scores[0, 1, 1] = .4
        assert not star._matches_target(cells, "ABCD1234")


@pytest.mark.parametrize("value", ["ABCD1234", "OTHER123"])
def test_formatted_clipboard_can_only_be_reused_in_place(value):
    cb = fake_clipboard()
    cb.snapshot = TextClipboard.snapshot.__get__(cb)
    cb.user.EnumClipboardFormats.side_effect = [13, 49160, 0]
    cb.kernel = Mock()
    cb.kernel.GlobalSize.return_value = 18
    with (patch("maapetit.agent.star_clipboard.ct.set_last_error", create=True),
          patch("maapetit.agent.star_clipboard.ct.get_last_error", return_value=0, create=True),
          patch("maapetit.agent.star_clipboard.ct.wstring_at", return_value=value)):
        if value == "ABCD1234":
            with cb.borrow("ABCD1234"):
                pass
        else:
            with pytest.raises(star.ClipboardNotice), cb.borrow("ABCD1234"):
                pytest.fail("Must not replace formatted clipboard data")
    cb.replace.assert_not_called()


def test_cancellation_not_swallowed_when_restore_clipboard_busy():
    cb = fake_clipboard()
    cb.opened = TextClipboard.opened.__get__(cb)
    cb.user.OpenClipboard.side_effect = [True, False, False, False, False, False]
    with (patch("maapetit.agent.star_clipboard.time.sleep"),
          pytest.raises(TaskStopped),
          cb.borrow("ABCD1234")):
        raise TaskStopped("stop")
    cb.replace.assert_called_once_with("ABCD1234")
    cb.user.DestroyWindow.assert_called_once()


def test_open_clipboard_retries_transient_busy():
    cb = fake_clipboard()
    cb.opened = TextClipboard.opened.__get__(cb)
    cb.user.OpenClipboard.side_effect = [False, False, True]
    with patch("maapetit.agent.star_clipboard.time.sleep") as sleep:
        with cb.opened():
            pass
    assert cb.user.OpenClipboard.call_count == 3
    assert sleep.call_count == 2
    cb.user.CloseClipboard.assert_called_once()


def test_history_exclusion_formats_written_and_allowed_on_restore():
    cb = fake_clipboard()
    cb._history_formats = (49200, 49201)
    cb.kernel = Mock()
    cb.kernel.GlobalAlloc.side_effect = [101, 102]
    cb.kernel.GlobalLock.return_value = 201
    cb.kernel.GlobalSize.return_value = 18
    cb.user.SetClipboardData.return_value = 1
    cb.snapshot = TextClipboard.snapshot.__get__(cb)
    cb.user.EnumClipboardFormats.side_effect = [
        13, 0,
        13, 49200, 49201, 0,
    ]
    with (patch("maapetit.agent.star_clipboard.ct.set_last_error", create=True),
          patch("maapetit.agent.star_clipboard.ct.get_last_error", return_value=0, create=True),
          patch("maapetit.agent.star_clipboard.ct.wstring_at", side_effect=["previous", "ABCD1234"]),
          patch("maapetit.agent.star_clipboard.ct.memmove")):
        with cb.borrow("ABCD1234"):
            pass
    assert [c.args for c in cb.user.SetClipboardData.call_args_list] == [(49200, 101), (49201, 102)]
    assert [c.args for c in cb.replace.call_args_list] == [("ABCD1234",), ("previous",)]


def test_star_visit_home_adapts_to_ultrawide_viewport():
    rt = Mock(stopped=False, frame_viewport=GameViewport((2560, 1080), 0, 1080))
    rt.capture.return_value = np.zeros_like(screen())
    home = [OCRHit("回家", (910, 55, 55, 24))]
    rt.ocr.side_effect = [home, home]
    assert star._wait_for_arrival(rt)
    assert rt.capture.call_count == 2
    rt.press_key.assert_not_called()


def test_macos_visit_restores_private_pasteboard_before_submit():
    from maapetit.agent.mac.star_clipboard import AppKit, MacTextClipboard

    if AppKit is None or star.TextClipboard is not MacTextClipboard:
        pytest.skip("requires macOS PyObjC")
    board = AppKit.NSPasteboard.pasteboardWithUniqueName()
    try:
        board.setString_forType_("previous", AppKit.NSPasteboardTypeString)
        rt = Mock(stopped=False)
        rt.capture.side_effect = [screen(), screen(8, True), screen(8, True)]
        observed = []

        def click(*args, **kwargs):
            observed.append(board.stringForType_(AppKit.NSPasteboardTypeString))
            return True

        rt.click.side_effect = click
        with (
            patch.object(star, "TextClipboard", return_value=MacTextClipboard(board)),
            patch.object(star, "_wait_for_arrival", return_value=True),
        ):
            assert star.visit_by_star_code(rt, "abcd1234")
        assert observed == ["ABCD1234", "previous"]
    finally:
        board.releaseGlobally()


def mac_input_runtime():
    rt = Mock(stopped=False, controller=Mock(spec=star.MacController))
    rt.find_text.return_value = None
    return rt


@pytest.mark.parametrize("verified", [True, False])
def test_mac_types_first_and_verifies_before_visit(verified):
    rt = mac_input_runtime()
    empty = screen()
    full = screen(8, True)
    rt.capture.side_effect = [empty] + [np.roll(screen(i), i % 3, axis=0) for i in range(8)] + [full] * 5 + [empty * 0]
    cb = fake_clipboard()
    with (
        patch.object(star, "TextClipboard", return_value=cb),
        patch.object(star, "_matches_target", return_value=verified) as verify,
        patch.object(star, "_wait_for_arrival", return_value=True) as arrival,
    ):
        assert star.visit_by_star_code(rt, "abcd1234") is verified
    assert verify.called
    cb.replace.assert_not_called()
    assert [c.args[0] for c in rt.press_key.call_args_list] == [ord(c) for c in "ABCD1234"] + ([] if verified else ["Esc"])
    assert [c.args for c in rt.click.call_args_list] == [(505, 339)] + ([(640, 487)] if verified else [])
    assert arrival.call_count == int(verified)
    assert "ABCD1234" not in str(rt.log.call_args_list)


def test_mac_partial_paste_never_appends_and_closes_known_panels():
    rt = mac_input_runtime()
    rt.capture.side_effect = [screen(3)] * 10 + [screen() * 0]
    rt.find_text.return_value = Mock(score=.95)
    with patch.object(star, "TextClipboard", return_value=fake_clipboard()):
        assert not star.visit_by_star_code(rt, "abcd1234")
    assert [c.args for c in rt.click.call_args_list] == [(860, 339)]
    assert [c.args for c in rt.press_key.call_args_list] == [("Esc",), ("Esc",)]


def test_mac_late_paste_or_lost_panel_stops_keyboard():
    for changed in [screen(8, True), screen() * 0]:
        rt = mac_input_runtime()
        rt.capture.side_effect = [screen(), changed]
        assert not star._type_empty_row(rt, "ABCD1234", ((860, 339), (640, 487)), lambda: False)
        assert [c.args for c in rt.press_key.call_args_list] == [(ord("A"),)]


def test_mac_cancel_during_paste_delay_sends_no_input():
    rt = mac_input_runtime()
    rt.capture.return_value = screen(2)
    rt.sleep.side_effect = TaskStopped("cancel")
    with patch.object(star, "TextClipboard", return_value=fake_clipboard()), pytest.raises(TaskStopped):
        star.visit_by_star_code(rt, "abcd1234")
    rt.press_key.assert_not_called()
    rt.click.assert_not_called()


def test_mac_zero_response_uses_paste_only_after_empty_recheck():
    rt = mac_input_runtime()
    rt.capture.side_effect = [screen()] * 11 + [screen(8, True)] * 2
    with patch.object(star, "TextClipboard", return_value=fake_clipboard()), patch.object(star, "_wait_for_arrival", return_value=True):
        assert star.visit_by_star_code(rt, "abcd1234")
    assert [c.args for c in rt.press_key.call_args_list] == [(ord("A"),)]
    assert [c.args for c in rt.click.call_args_list] == [(505, 339), (860, 339), (640, 487)]
    rt.sleep.assert_any_call(.55)


def test_mac_panel_tolerance_is_bounded():
    original = ((861, 341), (640, 474))
    assert star._same_panel(((861, 342), (639, 473)), original)
    assert not star._same_panel(((861, 342), (640, 480)), original)
    assert not star._same_panel(None, original)
