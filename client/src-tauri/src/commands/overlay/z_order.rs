//! 只维护悬浮窗相对游戏的层级，不与其它置顶窗口争抢最前位置。
use super::{probe_game_window, window_rect, ScreenRect};
use std::time::{Duration, Instant};
use tauri::WebviewWindow;
use winsafe::{co, HwndPlace, HWND};

const RECHECK: Duration = Duration::from_millis(200);
const PERIOD: Duration = Duration::from_secs(1);
const COOLDOWN: Duration = Duration::from_millis(500);

#[derive(Default)]
pub(super) struct Tracker {
    foreground: Option<usize>,
    next_check: Option<Instant>,
    retry_after: Option<Instant>,
    attempts: u32,
}

impl Tracker {
    // 每个悬浮窗在自己的跟踪线程内调用，不持有布局/配置锁。
    pub(super) fn update(&mut self, window: &WebviewWindow, active: bool) {
        if !active {
            *self = Self::default();
            return;
        }
        let now = Instant::now();
        let foreground = HWND::GetForegroundWindow().map(|h| h.ptr() as usize);
        if !self.due(now, foreground) {
            return;
        }
        let Some((overlay, misplaced)) = inspect(window) else {
            return;
        };
        if !misplaced {
            if self.attempts > 0 {
                log::debug!("{}: overlay Z-order restored", window.label());
            }
            self.attempts = 0;
            return;
        }
        if !self.allow_repair(now) {
            return;
        }
        // 不激活、不改变几何和显隐，也不重写 tao 管理的穿透/透明样式。
        let flags = co::SWP::NOMOVE
            | co::SWP::NOSIZE
            | co::SWP::NOACTIVATE
            | co::SWP::NOOWNERZORDER
            | co::SWP::ASYNCWINDOWPOS;
        let result = overlay.SetWindowPos(
            HwndPlace::Place(co::HWND_PLACE::TOPMOST),
            Default::default(),
            Default::default(),
            flags,
        );
        if self.attempts.is_power_of_two() {
            let label = window.label();
            let n = self.attempts;
            match result {
                Err(e) => log::warn!("{label}: Z-order repair #{n} failed: {e}"),
                Ok(()) if n >= 4 => log::warn!("{label}: repeated Z-order repairs (#{n})"),
                Ok(()) => log::debug!("{label}: Z-order repair #{n} requested"),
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
        if self.retry_after.is_some_and(|t| now < t) {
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
fn inspect(window: &WebviewWindow) -> Option<(HWND, bool)> {
    let game = probe_game_window()?;
    let rect = game.client_rect?;
    if game.minimized || !overlaps(rect, window_rect(window)?) {
        return None;
    }
    let overlay = unsafe { HWND::from_ptr(window.hwnd().ok()?.0) };
    if !overlay.IsWindowVisible() || overlay.IsIconic() {
        return None;
    }
    // 即便 WS_EX_TOPMOST 仍在，游戏也可能实际排在悬浮窗前面 (#424)。
    let above = std::iter::successors(overlay.GetWindow(co::GW::HWNDPREV).ok(), |h| {
        h.GetWindow(co::GW::HWNDPREV).ok()
    });
    let misplaced = needs_repair(
        overlay.style_ex().has(co::WS_EX::TOPMOST),
        game.hwnd,
        above.map(|h| h.ptr() as usize),
    );
    Some((overlay, misplaced))
}

fn needs_repair(topmost: bool, game: usize, above: impl Iterator<Item = usize>) -> bool {
    // 遍历期间窗口可能被销毁或重新排序，限制上溯次数，无法确认时不猜测层级。
    !topmost || above.take(128).any(|h| h == game)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_game_above_or_missing_topmost_requires_repair() {
        assert!(needs_repair(true, 42, [7, 42].into_iter()));
        assert!(!needs_repair(true, 42, [7, 9].into_iter()));
        assert!(needs_repair(false, 42, std::iter::empty()));
        assert!(!needs_repair(true, 42, std::iter::repeat(7)));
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
}
