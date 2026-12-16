//! 只维护悬浮窗与置顶窗口相对游戏的层级，不与其它置顶窗口争抢最前位置。
//!
//! 除恢复自身 `HWND_TOPMOST` 外，当检测到非独占全屏的游戏窗口残留 `WS_EX_TOPMOST`
//! （例如 Seize 切前台瞬时置顶未及时撤回）时，以 `SWP_NOACTIVATE | SWP_ASYNCWINDOWPOS`
//! 清除游戏窗口残留的置顶位，避免每次开始任务或激活游戏都反复遮盖悬浮窗与置顶主窗口 (#594)。
use super::{probe_game_window, window_rect, ScreenRect};
use std::ffi::c_void;
use std::time::{Duration, Instant};
use tauri::WebviewWindow;
use winsafe::{co, HwndPlace, HWND};

const RECHECK: Duration = Duration::from_millis(200);
const PERIOD: Duration = Duration::from_secs(1);
const COOLDOWN: Duration = Duration::from_millis(500);
const QUNS_RUNNING_D3D_FULL_SCREEN: i32 = 3;

#[link(name = "shell32")]
extern "system" {
    fn SHQueryUserNotificationState(pquns: *mut i32) -> i32;
}

/// 独占 Direct3D 全屏下 DXGI 会为游戏窗口附加 `WS_EX_TOPMOST`，不能对其发送 `HWND_NOTOPMOST`。
fn is_d3d_exclusive_fullscreen() -> bool {
    let mut state = 0i32;
    unsafe {
        SHQueryUserNotificationState(&mut state) == 0 && state == QUNS_RUNNING_D3D_FULL_SCREEN
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct RepairPlan {
    demote_game: bool,
    raise_overlay: bool,
}

impl RepairPlan {
    fn needed(self) -> bool {
        self.demote_game || self.raise_overlay
    }
}

struct Inspection {
    overlay: HWND,
    game: HWND,
    game_hwnd: usize,
    plan: RepairPlan,
}

#[derive(Default)]
pub(in crate::commands) struct Tracker {
    foreground: Option<usize>,
    next_check: Option<Instant>,
    retry_after: Option<Instant>,
    attempts: u32,
    demote_denied_hwnd: Option<usize>,
}

impl Tracker {
    // 每个悬浮窗/置顶主窗口在自己的跟踪线程内调用，不持有布局/配置锁。
    pub(in crate::commands) fn update(&mut self, window: &WebviewWindow, active: bool) {
        if !active {
            *self = Self::default();
            return;
        }
        let now = Instant::now();
        let foreground = HWND::GetForegroundWindow().map(|h| h.ptr() as usize);
        if !self.due(now, foreground) {
            return;
        }
        let Some(inspected) = inspect(window, self.demote_denied_hwnd) else {
            return;
        };
        if !inspected.plan.needed() {
            if self.attempts > 0 {
                log::debug!("{}: overlay Z-order restored", window.label());
            }
            self.attempts = 0;
            return;
        }
        if !self.allow_repair(now) {
            return;
        }
        // 不激活、不改变几何和显隐，也不重写 tao/window_pin 管理的穿透/透明样式。
        let flags = co::SWP::NOMOVE
            | co::SWP::NOSIZE
            | co::SWP::NOACTIVATE
            | co::SWP::NOOWNERZORDER
            | co::SWP::ASYNCWINDOWPOS;
        let demote_result = if inspected.plan.demote_game {
            let res = inspected.game.SetWindowPos(
                HwndPlace::Place(co::HWND_PLACE::NOTOPMOST),
                Default::default(),
                Default::default(),
                flags,
            );
            if matches!(res, Err(co::ERROR::ACCESS_DENIED)) {
                self.demote_denied_hwnd = Some(inspected.game_hwnd);
                log::debug!(
                    "{}: game HWND_NOTOPMOST denied (UIPI); skipping game demotion for this window",
                    window.label()
                );
                if !inspected.plan.raise_overlay {
                    self.attempts = 0;
                    return;
                }
            }
            Some(res)
        } else {
            None
        };
        let raise_result = if inspected.plan.raise_overlay {
            Some(inspected.overlay.SetWindowPos(
                HwndPlace::Place(co::HWND_PLACE::TOPMOST),
                Default::default(),
                Default::default(),
                flags,
            ))
        } else {
            None
        };
        if self.attempts.is_power_of_two() {
            let label = window.label();
            let n = self.attempts;
            match (demote_result, raise_result) {
                (_, Some(Err(e))) => log::warn!("{label}: Z-order repair #{n} failed: {e}"),
                (Some(Err(e)), _) if e != co::ERROR::ACCESS_DENIED => {
                    log::warn!("{label}: game Z-order demotion #{n} failed: {e}");
                }
                _ if n >= 4 => log::warn!(
                    "{label}: repeated Z-order repairs (#{n}, demote_game={}, raise_overlay={})",
                    inspected.plan.demote_game,
                    inspected.plan.raise_overlay
                ),
                _ => log::debug!(
                    "{label}: Z-order repair #{n} requested (demote_game={}, raise_overlay={})",
                    inspected.plan.demote_game,
                    inspected.plan.raise_overlay
                ),
            }
        }
    }

    fn due(&mut self, now: Instant, foreground: Option<usize>) -> bool {
        let changed = self.foreground != foreground;
        if !changed && self.next_check.is_some_and(|t| now < t) {
            return false;
        }
        self.foreground = foreground;
        // 焦点切换后游戏可能异步调整层级，首次检查正常也要复查。
        self.next_check = Some(now + if changed { RECHECK } else { PERIOD });
        true
    }

    fn allow_repair(&mut self, now: Instant) -> bool {
        if let Some(retry_after) = self.retry_after.filter(|&t| now < t) {
            // 仍在冷却期且层级仍异常时，把下次检查对齐到冷却结束时刻，避免多等一个 PERIOD。
            self.next_check = Some(self.next_check.map_or(retry_after, |next| next.min(retry_after)));
            return false;
        }
        self.retry_after = Some(now + COOLDOWN * (1 << self.attempts.min(4)));
        self.attempts = self.attempts.saturating_add(1);
        self.next_check = Some(now + RECHECK);
        true
    }
}

fn overlaps(a: ScreenRect, b: ScreenRect) -> bool {
    a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom
}

// 仅在低频检查时取得最新游戏句柄，不跨轮次复用可能已销毁的 HWND。
fn inspect(window: &WebviewWindow, demote_denied_hwnd: Option<usize>) -> Option<Inspection> {
    let game = probe_game_window()?;
    let rect = game.client_rect?;
    if game.minimized || game.hwnd == 0 || !overlaps(rect, window_rect(window)?) {
        return None;
    }
    let overlay = unsafe { HWND::from_ptr(window.hwnd().ok()?.0) };
    if !overlay.IsWindowVisible() || overlay.IsIconic() {
        return None;
    }
    let game_window = unsafe { HWND::from_ptr(game.hwnd as *mut c_void) };
    if !game_window.IsWindow() || !game_window.IsWindowVisible() {
        return None;
    }
    let game_leaked_topmost = demote_denied_hwnd != Some(game.hwnd)
        && game_window.style_ex().has(co::WS_EX::TOPMOST)
        && !is_d3d_exclusive_fullscreen();
    // 即便 WS_EX_TOPMOST 仍在，游戏也可能实际排在悬浮窗前面 (#424)。
    let above = std::iter::successors(overlay.GetWindow(co::GW::HWNDPREV).ok(), |h| {
        h.GetWindow(co::GW::HWNDPREV).ok()
    });
    let plan = plan_repair(
        overlay.style_ex().has(co::WS_EX::TOPMOST),
        game_leaked_topmost,
        game.hwnd,
        above.map(|h| h.ptr() as usize),
    );
    Some(Inspection {
        overlay,
        game: game_window,
        game_hwnd: game.hwnd,
        plan,
    })
}

fn plan_repair(
    overlay_topmost: bool,
    game_leaked_topmost: bool,
    game: usize,
    above: impl Iterator<Item = usize>,
) -> RepairPlan {
    // 遍历期间窗口可能被销毁或重新排序，限制上溯次数，无法确认时不猜测层级。
    let game_above = above.take(128).any(|h| h == game);
    RepairPlan {
        demote_game: game_leaked_topmost,
        raise_overlay: !overlay_topmost || game_above,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_game_above_or_missing_topmost_requires_repair() {
        assert_eq!(
            plan_repair(true, false, 42, [7, 42].into_iter()),
            RepairPlan {
                demote_game: false,
                raise_overlay: true,
            }
        );
        assert_eq!(
            plan_repair(true, false, 42, [7, 9].into_iter()),
            RepairPlan {
                demote_game: false,
                raise_overlay: false,
            }
        );
        assert_eq!(
            plan_repair(false, false, 42, std::iter::empty()),
            RepairPlan {
                demote_game: false,
                raise_overlay: true,
            }
        );
        assert_eq!(
            plan_repair(true, false, 42, std::iter::repeat(7)),
            RepairPlan {
                demote_game: false,
                raise_overlay: false,
            }
        );
    }

    #[test]
    fn leaked_game_topmost_schedules_demotion_with_or_without_overlay_raise() {
        let covered = plan_repair(true, true, 42, [7, 42].into_iter());
        assert_eq!(
            covered,
            RepairPlan {
                demote_game: true,
                raise_overlay: true,
            }
        );
        assert!(covered.needed());

        // 游戏窗口残留 WS_EX_TOPMOST 但尚未覆盖新打开的悬浮窗时，只清除游戏置顶位、不争抢其它置顶窗顺序。
        let proactive = plan_repair(true, true, 42, [7, 9].into_iter());
        assert_eq!(
            proactive,
            RepairPlan {
                demote_game: true,
                raise_overlay: false,
            }
        );
        assert!(proactive.needed());
    }

    #[test]
    fn touching_edges_on_adjacent_monitors_are_not_overlap() {
        let game = ScreenRect { left: -1920, top: 0, right: 0, bottom: 1080 };
        let overlay = ScreenRect { left: 0, top: 12, right: 460, bottom: 538 };
        assert!(!overlaps(game, overlay));
        assert!(overlaps(game, ScreenRect { left: -1, ..overlay }));
    }

    #[test]
    fn focus_change_interrupts_periodic_check_and_schedules_recheck() {
        let mut tracker = Tracker::default();
        let start = Instant::now();
        assert!(tracker.due(start, Some(1)));
        assert!(!tracker.due(start + Duration::from_millis(55), Some(1)));
        assert!(tracker.due(start + RECHECK, Some(1)));
        let switch = start + Duration::from_millis(300);
        assert!(tracker.due(switch, Some(2)));
        assert!(tracker.due(switch + RECHECK, Some(2)));
        assert!(!tracker.due(switch + PERIOD, Some(2)));
        assert!(tracker.due(switch + RECHECK + PERIOD, Some(2)));
    }

    #[test]
    fn failed_repairs_back_off_even_across_focus_changes() {
        let mut tracker = Tracker::default();
        let start = Instant::now();
        assert!(tracker.allow_repair(start));
        assert!(tracker.due(start + RECHECK, Some(2)));
        assert!(!tracker.allow_repair(start + RECHECK));
        assert!(tracker.allow_repair(start + COOLDOWN));
        assert!(!tracker.allow_repair(start + COOLDOWN * 2));
        assert!(tracker.allow_repair(start + COOLDOWN * 3));
    }

    #[test]
    fn cooldown_rejection_aligns_next_check_with_retry_after() {
        let mut tracker = Tracker::default();
        let start = Instant::now();
        assert!(tracker.due(start, Some(1)));
        assert!(tracker.allow_repair(start));

        // 200ms 复查时前台未切换，due 会把 next_check 推到 +1s，
        // 但若仍处于异常态并被冷却挡下，应在 COOLDOWN (500ms) 到点时立刻复查重试。
        assert!(tracker.due(start + RECHECK, Some(1)));
        assert!(!tracker.allow_repair(start + RECHECK));
        assert!(!tracker.due(start + COOLDOWN - Duration::from_millis(1), Some(1)));
        assert!(tracker.due(start + COOLDOWN, Some(1)));
        assert!(tracker.allow_repair(start + COOLDOWN));
    }
}
