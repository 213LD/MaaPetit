//! 半透明钓鱼数据悬浮窗（HUD Overlay）管理模块
//!
//! 职责：
//! 1. 按需创建/销毁无边框透明置顶副窗口 `fishing-overlay`（关闭或未检测到游戏时零 WebView 占用）；
//! 2. Windows 下默认排除桌面捕获，可单独关闭防截屏以供录屏或远程查看。
//! 3. 设置 `WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE`，避免出现在任务栏/Alt+Tab 并减少抢焦；
//! 4. 后台单协调线程跟踪游戏窗口客户区（Per-Monitor DPI 感知），支持六方位预设锚定与自由拖动相对偏移，
//!    Windows 下默认在游戏未启动、客户区未就绪或最小化时自动隐藏（仅在设置页临时开启桌面预览时回退到工作区显示）；
//! 5. 智能鼠标穿透：面板主体始终穿透（不拦截 `SendInput` 模拟点击），仅当物理鼠标悬停在
//!    顶部抬头栏且未被锁定时临时允许点击展开/收起或拖动（按住 Alt 亦可临时解锁）；
//! 6. 无跨线程窗口操作锁：所有窗口建/毁/显/隐/定位/配置广播由单一协调线程串行执行，
//!    `OVERLAY_STATE` 仅在纯内存读写期间短暂加锁；通过独立的配置修订号、尺寸修订号以及
//!    「原生操作 → 提交快照与单调序号 → 广播事件 → 确认已广播」四段式提交，保证退出零死锁、
//!    同代次更新不丢失、冷启动先订阅后拉快照永不漏终态。

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, PhysicalPosition, WebviewUrl, WindowEvent};

use super::overlay_common::{
    apply_physical_size_if_needed, build_layout_event, build_size_result, compute_anchor_position,
    compute_custom_drag_offset, default_anti_capture, log_geometry_debug, resolve_overlay_anchor,
    sanitize_scale,
    win32_overlay, window_origin_px, OverlayAnchor, OverlayGeometryRequest, OverlayGeometryState,
    OverlayLayoutEvent, OverlaySizeLimits, OverlaySizeResult, ScreenRect,
};

pub const OVERLAY_WINDOW_LABEL: &str = "fishing-overlay";
const OVERLAY_LAYOUT_EVENT: &str = "fishing-overlay-layout";
const DEFAULT_POSITION: &str = "top-right";
const DEFAULT_WIDTH_LOGICAL: f64 = 520.0;
const DEFAULT_HEIGHT_LOGICAL: f64 = 40.0;
const TRACKER_POLL_MS: u64 = 55;
const HIDDEN_POLL_MS: u64 = TRACKER_POLL_MS * 4;
const DESTROY_WAIT_TIMEOUT: Duration = Duration::from_secs(2);
const CREATE_BACKOFF_BASE_MS: u64 = 250;
const CREATE_BACKOFF_MAX_MS: u64 = 5_000;

const FISHING_SIZE_LIMITS: OverlaySizeLimits = OverlaySizeLimits {
    min_css_width: 220.0,
    max_css_width: 1200.0,
    min_css_height: 28.0,
    max_css_height: 1600.0,
    min_header_css_height: 20.0,
    max_header_css_height: 120.0,
};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FishingOverlayOptions {
    pub enabled: bool,
    pub visible: bool,
    #[serde(default = "default_position")]
    pub position: String,
    #[serde(default)]
    pub custom_x: Option<f64>,
    #[serde(default)]
    pub custom_y: Option<f64>,
    #[serde(default)]
    pub collapsed: bool,
    #[serde(default)]
    pub click_through_locked: bool,
    #[serde(default = "default_anti_capture")]
    pub anti_capture: bool,
    #[serde(default = "default_opacity")]
    pub opacity: f64,
    #[serde(default = "default_header_height")]
    pub header_height: f64,
    #[serde(default)]
    pub fishing_active: bool,
    #[serde(default)]
    pub preview: bool,
    #[serde(default)]
    pub preview_reset_nonce: Option<u64>,
    #[serde(default)]
    pub language: Option<String>,
    #[serde(default)]
    pub sync_session: Option<u64>,
    #[serde(default)]
    pub sync_seq: Option<u64>,
    #[serde(default)]
    pub config_seq: u64,
}

fn default_position() -> String {
    DEFAULT_POSITION.to_string()
}

fn default_opacity() -> f64 {
    0.84
}

fn default_header_height() -> f64 {
    38.0
}

impl Default for FishingOverlayOptions {
    fn default() -> Self {
        Self {
            enabled: false,
            visible: false,
            position: default_position(),
            custom_x: None,
            custom_y: None,
            collapsed: false,
            click_through_locked: false,
            anti_capture: default_anti_capture(),
            opacity: default_opacity(),
            header_height: default_header_height(),
            fishing_active: false,
            preview: false,
            preview_reset_nonce: None,
            language: None,
            sync_session: None,
            sync_seq: None,
            config_seq: 0,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FishingOverlayDragResult {
    pub position: String,
    pub custom_x: f64,
    pub custom_y: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DragKind {
    GameWindow,
    DesktopPreview,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct ActiveDragSession {
    kind: DragKind,
    generation: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DragFinishOutcome {
    PersistGameOffset,
    StoreTransientPreview,
    Discard,
}

struct OverlayState {
    options: FishingOverlayOptions,
    geometry: OverlayGeometryState,
    drag_session: Option<ActiveDragSession>,
    shutdown: bool,
    lifecycle_gen: u64,
    last_sync_session: u64,
    last_sync_seq: Option<u64>,
    last_preview_reset_nonce: Option<u64>,
    /// 每次接收有效配置递增；与 `emitted_options_revision` 对比，确保同生命周期内新配置永不被旧提交覆盖
    options_revision: u64,
    emitted_options_revision: u64,
    emitted_visibility: Option<bool>,
    /// 每次接收尺寸测量或锚点缩放导致尺寸变化递增；与 `applied_geometry_revision` 对比防止旧动作或取消动作吞掉 resize
    geometry_revision: u64,
    applied_geometry_revision: u64,
    /// 未成功下发的布局事件缓存，动作被取消或 emit 失败时保留到下一轮补发
    pending_layout_event: Option<OverlayLayoutEvent>,
    /// 每次需要强制重定位递增；与 `applied_reposition_revision` 对比防止旧动作清掉新重定位请求
    reposition_revision: u64,
    applied_reposition_revision: u64,
    config_seq: u64,
    has_live_window: bool,
    /// 已实际应用到原生窗口的防截屏策略（避免拖动不透明度等无关同步重复调用 `SetWindowDisplayAffinity`）
    applied_anti_capture: Option<bool>,
    /// 已实际应用到原生窗口的隐藏状态（仅在原生 hide/show 执行成功后提交，且先于事件广播供快照查询读取）
    window_is_hidden: bool,
    hidden_by_game_state: bool,
    window_destroying: bool,
    destroying_since: Option<Instant>,
    next_coordinator_id: u64,
    coordinator_owner_id: Option<u64>,
    /// 外部输入到达时置 true，协调线程每次循环消费后清零，避免待发配置造成无等待空转
    wakeup_requested: bool,
    cursor_sync_dirty: bool,
    create_failure_count: u32,
    create_retry_after: Option<Instant>,
    preview_custom_pos: Option<(f64, f64)>,
    last_anchor: Option<ScreenRect>,
    last_placed: Option<(i32, i32)>,
}

impl Default for OverlayState {
    fn default() -> Self {
        Self {
            options: FishingOverlayOptions::default(),
            geometry: OverlayGeometryState::new(
                DEFAULT_WIDTH_LOGICAL,
                DEFAULT_HEIGHT_LOGICAL,
                default_header_height(),
            ),
            drag_session: None,
            shutdown: false,
            lifecycle_gen: 0,
            last_sync_session: 0,
            last_sync_seq: None,
            last_preview_reset_nonce: None,
            options_revision: 0,
            emitted_options_revision: 0,
            emitted_visibility: None,
            geometry_revision: 0,
            applied_geometry_revision: 0,
            pending_layout_event: None,
            reposition_revision: 0,
            applied_reposition_revision: 0,
            config_seq: 0,
            has_live_window: false,
            applied_anti_capture: None,
            window_is_hidden: true,
            hidden_by_game_state: false,
            window_destroying: false,
            destroying_since: None,
            next_coordinator_id: 0,
            coordinator_owner_id: None,
            wakeup_requested: false,
            cursor_sync_dirty: false,
            create_failure_count: 0,
            create_retry_after: None,
            preview_custom_pos: None,
            last_anchor: None,
            last_placed: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
enum ReconcileAction {
    None,
    WaitDestroy,
    Destroy,
    Create {
        generation: u64,
    },
    Hide {
        generation: u64,
        due_to_game_state: bool,
    },
    ShowAndUpdate {
        generation: u64,
        need_show: bool,
        apply_anti_capture: Option<bool>,
        resize: Option<(u32, u32)>,
        position: Option<(i32, i32)>,
        anchor: ScreenRect,
        geometry_revision: u64,
        reposition_revision: u64,
        layout_event: Option<OverlayLayoutEvent>,
        need_config_emit: bool,
    },
}

static OVERLAY_STATE: OnceLock<(Mutex<OverlayState>, Condvar)> = OnceLock::new();
static NEXT_SYNC_SESSION_ID: AtomicU64 = AtomicU64::new(1);

fn state_pair() -> &'static (Mutex<OverlayState>, Condvar) {
    OVERLAY_STATE.get_or_init(|| (Mutex::new(OverlayState::default()), Condvar::new()))
}

struct CoordinatorGuard {
    owner_id: u64,
}

impl CoordinatorGuard {
    fn new(owner_id: u64) -> Self {
        Self { owner_id }
    }

    fn release_locked(&mut self, st: &mut OverlayState) {
        if self.owner_id != 0 {
            if st.coordinator_owner_id == Some(self.owner_id) {
                st.coordinator_owner_id = None;
            }
            self.owner_id = 0;
        }
    }
}

impl Drop for CoordinatorGuard {
    fn drop(&mut self) {
        if self.owner_id == 0 {
            return;
        }
        let (lock, _) = state_pair();
        if let Ok(mut st) = lock.lock() {
            self.release_locked(&mut st);
        }
    }
}

fn next_create_backoff(failures: u32) -> Duration {
    let shift = failures.saturating_sub(1).min(5);
    let ms = CREATE_BACKOFF_BASE_MS
        .saturating_mul(1u64 << shift)
        .min(CREATE_BACKOFF_MAX_MS);
    Duration::from_millis(ms)
}

fn should_display_for_anchor(
    options: &FishingOverlayOptions,
    anchor: OverlayAnchor,
    require_game_on_platform: bool,
) -> bool {
    if !options.enabled || !options.visible {
        return false;
    }
    if options.preview {
        return true;
    }
    match anchor {
        OverlayAnchor::GameActive(_) => true,
        OverlayAnchor::GameMinimized(_) | OverlayAnchor::GameNotReady(_) => false,
        OverlayAnchor::NoGameWindow(_) => !require_game_on_platform,
    }
}

fn options_with_effective_visibility(
    options: &FishingOverlayOptions,
    effectively_visible: bool,
    config_seq: u64,
) -> FishingOverlayOptions {
    let mut out = options.clone();
    out.visible = effectively_visible;
    out.config_seq = config_seq;
    out
}

fn build_config_snapshot(st: &OverlayState) -> FishingOverlayOptions {
    let effectively_visible =
        !st.shutdown && st.options.enabled && st.options.visible && !st.window_is_hidden;
    options_with_effective_visibility(&st.options, effectively_visible, st.config_seq)
}

fn needs_config_emit(st: &OverlayState, target_visible: bool) -> bool {
    st.emitted_visibility != Some(target_visible)
        || st.emitted_options_revision < st.options_revision
}

fn classify_drag_start(
    options: &FishingOverlayOptions,
    anchor_state: OverlayAnchor,
) -> Option<DragKind> {
    if !options.enabled || !options.visible {
        return None;
    }
    if options.preview {
        return Some(DragKind::DesktopPreview);
    }
    if matches!(anchor_state, OverlayAnchor::GameActive(_)) {
        Some(DragKind::GameWindow)
    } else {
        None
    }
}

fn decide_drag_finish(
    session: Option<ActiveDragSession>,
    current_gen: u64,
    current_preview: bool,
    end_anchor: OverlayAnchor,
) -> DragFinishOutcome {
    let Some(drag) = session else {
        return DragFinishOutcome::Discard;
    };
    if drag.generation != current_gen {
        return DragFinishOutcome::Discard;
    }
    match drag.kind {
        DragKind::GameWindow => {
            if !current_preview && matches!(end_anchor, OverlayAnchor::GameActive(_)) {
                DragFinishOutcome::PersistGameOffset
            } else {
                DragFinishOutcome::Discard
            }
        }
        DragKind::DesktopPreview => {
            if current_preview {
                DragFinishOutcome::StoreTransientPreview
            } else {
                DragFinishOutcome::Discard
            }
        }
    }
}

/// 将前端同步的新配置应用到内存状态；按 `(sync_session, sync_seq)` 丢弃旧会话或乱序请求。
fn apply_synced_options(st: &mut OverlayState, mut options: FishingOverlayOptions) -> bool {
    if st.shutdown {
        return false;
    }

    match (options.sync_session, options.sync_seq) {
        (Some(session), Some(seq)) => {
            if session < st.last_sync_session {
                return false;
            }
            if session > st.last_sync_session {
                st.last_sync_session = session;
                st.last_sync_seq = Some(seq);
            } else {
                if st.last_sync_seq.is_some_and(|prev| seq < prev) {
                    return false;
                }
                st.last_sync_seq = Some(seq);
            }
        }
        (Some(session), None) => {
            if session < st.last_sync_session {
                return false;
            }
            if session > st.last_sync_session {
                st.last_sync_session = session;
                st.last_sync_seq = None;
            }
        }
        (None, Some(seq)) => {
            if st.last_sync_session > 0 {
                return false;
            }
            if st.last_sync_seq.is_some_and(|prev| seq < prev) {
                return false;
            }
            st.last_sync_seq = Some(seq);
        }
        (None, None) => {}
    }

    // 保留前端已实测的抬头高度，防止主窗口周期性配置同步用默认 36px 覆写实测热区。
    if st.geometry.has_measured_size {
        options.header_height = st.geometry.last_request.header_css_height;
    }

    let lifecycle_changed = st.options.enabled != options.enabled
        || st.options.visible != options.visible
        || st.options.preview != options.preview
        || st.options.anti_capture != options.anti_capture;
    let position_changed = st.options.position != options.position
        || st.options.custom_x != options.custom_x
        || st.options.custom_y != options.custom_y;
    let preview_reset_changed = options.preview_reset_nonce.is_some()
        && options.preview_reset_nonce != st.last_preview_reset_nonce;

    if preview_reset_changed {
        st.last_preview_reset_nonce = options.preview_reset_nonce;
    }
    if !options.preview || position_changed || preview_reset_changed {
        st.preview_custom_pos = None;
    }

    options.config_seq = st.config_seq;
    st.options = options;

    if lifecycle_changed {
        st.lifecycle_gen = st.lifecycle_gen.wrapping_add(1);
        st.create_failure_count = 0;
        st.create_retry_after = None;
    }
    st.options_revision = st.options_revision.wrapping_add(1);
    st.reposition_revision = st.reposition_revision.wrapping_add(1);
    st.wakeup_requested = true;
    true
}

fn compute_fishing_anchor_position(
    anchor: ScreenRect,
    width_px: i32,
    height_px: i32,
    scale: f64,
    options: &FishingOverlayOptions,
    preview_custom_pos: Option<(f64, f64)>,
) -> (i32, i32) {
    if options.preview {
        if let Some((px, py)) = preview_custom_pos {
            return compute_anchor_position(
                anchor,
                width_px,
                height_px,
                scale,
                "custom",
                DEFAULT_POSITION,
                Some(px),
                Some(py),
            );
        }
    }
    compute_anchor_position(
        anchor,
        width_px,
        height_px,
        scale,
        options.position.as_str(),
        DEFAULT_POSITION,
        options.custom_x,
        options.custom_y,
    )
}

/// 纯状态机决策：优先采纳实测 `native_visible` 做双向自愈，且不提前提交未执行的显隐或配置确认。
#[allow(clippy::too_many_arguments)]
fn plan_reconcile_step(
    st: &mut OverlayState,
    window_exists: bool,
    native_visible: Option<bool>,
    anchor_state: OverlayAnchor,
    scale: f64,
    require_game_on_platform: bool,
    destroy_timed_out: bool,
    create_backoff_active: bool,
) -> ReconcileAction {
    st.wakeup_requested = false;
    st.has_live_window = window_exists;
    if !window_exists {
        st.applied_anti_capture = None;
    }

    if st.shutdown {
        if window_exists && !st.window_destroying {
            st.window_destroying = true;
            st.destroying_since = Some(Instant::now());
            return ReconcileAction::Destroy;
        }
        return ReconcileAction::None;
    }

    if st.window_destroying {
        if !window_exists || destroy_timed_out {
            st.window_destroying = false;
            st.destroying_since = None;
        } else {
            return ReconcileAction::WaitDestroy;
        }
    }

    if !st.options.enabled {
        st.drag_session = None;
        st.hidden_by_game_state = false;
        st.preview_custom_pos = None;
        st.emitted_visibility = None;
        st.create_failure_count = 0;
        st.create_retry_after = None;
        if window_exists {
            st.geometry.reset();
            st.pending_layout_event = None;
            st.last_anchor = None;
            st.last_placed = None;
            st.applied_anti_capture = None;
            st.window_is_hidden = true;
            st.window_destroying = true;
            st.destroying_since = Some(Instant::now());
            return ReconcileAction::Destroy;
        }
        st.window_is_hidden = true;
        return ReconcileAction::None;
    }

    // 双向自愈：原生查询成功时以真实窗口可见性为准，失败时回退到缓存
    let currently_hidden = if !window_exists {
        true
    } else if let Some(visible) = native_visible {
        !visible
    } else {
        st.window_is_hidden
    };

    if !st.options.visible {
        st.drag_session = None;
        st.hidden_by_game_state = false;
        if window_exists {
            if !currently_hidden || needs_config_emit(st, false) {
                return ReconcileAction::Hide {
                    generation: st.lifecycle_gen,
                    due_to_game_state: false,
                };
            }
            return ReconcileAction::None;
        }
        st.window_is_hidden = true;
        return ReconcileAction::None;
    }

    if st.drag_session.is_some() {
        return ReconcileAction::None;
    }

    let should_display =
        should_display_for_anchor(&st.options, anchor_state, require_game_on_platform);
    if !should_display {
        if window_exists {
            if !currently_hidden || !st.hidden_by_game_state || needs_config_emit(st, false) {
                return ReconcileAction::Hide {
                    generation: st.lifecycle_gen,
                    due_to_game_state: true,
                };
            }
            return ReconcileAction::None;
        }
        st.window_is_hidden = true;
        st.hidden_by_game_state = true;
        return ReconcileAction::None;
    }

    if !window_exists {
        if create_backoff_active {
            return ReconcileAction::None;
        }
        return ReconcileAction::Create {
            generation: st.lifecycle_gen,
        };
    }

    let need_show = currently_hidden || st.hidden_by_game_state;
    let anchor = anchor_state.rect();
    let outcome = st
        .geometry
        .recompute_for_anchor(FISHING_SIZE_LIMITS, anchor, scale);
    if outcome.size_changed {
        st.geometry_revision = st.geometry_revision.wrapping_add(1);
    }
    if st.geometry.has_measured_size
        && (outcome.size_changed || outcome.fit_scale_changed || outcome.scale_factor_changed)
    {
        let prev_resync = st
            .pending_layout_event
            .as_ref()
            .is_some_and(|prev| prev.resync_requested);
        st.pending_layout_event = Some(build_layout_event(
            outcome.resolved,
            scale,
            outcome.scale_factor_changed || prev_resync,
        ));
    }

    let width_px = st.geometry.width_px();
    let height_px = st.geometry.height_px();
    let pos = compute_fishing_anchor_position(
        anchor,
        width_px,
        height_px,
        scale,
        &st.options,
        st.preview_custom_pos,
    );
    let geometry_revision = st.geometry_revision;
    let reposition_revision = st.reposition_revision;
    let pending_resize = st.applied_geometry_revision < geometry_revision;
    let pending_reposition = st.applied_reposition_revision < reposition_revision;

    let moved = pending_reposition
        || need_show
        || outcome.size_changed
        || pending_resize
        || st.last_anchor != Some(anchor)
        || st.last_placed != Some(pos);

    let resize = if outcome.size_changed || pending_resize {
        Some((outcome.resolved.width_px, outcome.resolved.height_px))
    } else {
        None
    };

    let layout_event = st.pending_layout_event.clone();

    let need_config_emit = need_show || needs_config_emit(st, true);
    let apply_anti_capture = if need_show || st.applied_anti_capture != Some(st.options.anti_capture) {
        Some(st.options.anti_capture)
    } else {
        None
    };

    ReconcileAction::ShowAndUpdate {
        generation: st.lifecycle_gen,
        need_show,
        apply_anti_capture,
        resize,
        position: if moved { Some(pos) } else { None },
        anchor,
        geometry_revision,
        reposition_revision,
        layout_event,
        need_config_emit,
    }
}

/// 原生隐藏成功后先提交快照状态并分配 `config_seq`，再由调用方在锁外广播事件，消除冷启动丢终态窗口。
fn commit_hide_and_prepare_emit(
    st: &mut OverlayState,
    generation: u64,
    due_to_game_state: bool,
) -> Option<(FishingOverlayOptions, u64)> {
    if st.shutdown || st.lifecycle_gen != generation {
        return None;
    }
    st.window_is_hidden = true;
    st.hidden_by_game_state = due_to_game_state;
    if needs_config_emit(st, false) {
        st.config_seq = st.config_seq.wrapping_add(1);
        let rev = st.options_revision;
        let cfg = options_with_effective_visibility(&st.options, false, st.config_seq);
        Some((cfg, rev))
    } else {
        None
    }
}

/// 原生显示/定位/缩放完成后先提交快照与已确认修订号，再由调用方在锁外广播事件。
#[allow(clippy::too_many_arguments)]
fn commit_show_and_prepare_emit(
    st: &mut OverlayState,
    generation: u64,
    anchor: ScreenRect,
    placed: Option<(i32, i32)>,
    geometry_revision: u64,
    reposition_revision: u64,
    force_emit: bool,
) -> Option<(FishingOverlayOptions, u64)> {
    if st.shutdown || st.lifecycle_gen != generation {
        return None;
    }
    st.window_is_hidden = false;
    st.hidden_by_game_state = false;
    st.applied_geometry_revision = st.applied_geometry_revision.max(geometry_revision);
    st.applied_reposition_revision = st.applied_reposition_revision.max(reposition_revision);
    st.last_anchor = Some(anchor);
    if let Some(pos) = placed {
        st.last_placed = Some(pos);
    }
    if force_emit || needs_config_emit(st, true) {
        st.config_seq = st.config_seq.wrapping_add(1);
        let rev = st.options_revision;
        let cfg = options_with_effective_visibility(&st.options, true, st.config_seq);
        Some((cfg, rev))
    } else {
        None
    }
}

/// 仅在 `window.emit("fishing-overlay-layout", ...)` 成功后清除对应的待发布局事件（新事件不被旧确认清掉）。
fn confirm_layout_emitted(st: &mut OverlayState, emitted: &OverlayLayoutEvent) {
    if st.pending_layout_event.as_ref() == Some(emitted) {
        st.pending_layout_event = None;
    }
}

/// 仅在 `window.emit("fishing-overlay-config", ...)` 实际返回 `Ok(())` 后确认已广播修订号与可见性。
fn confirm_config_emitted(st: &mut OverlayState, emitted_revision: u64, emitted_visible: bool) {
    if st.shutdown {
        return;
    }
    st.emitted_options_revision = st.emitted_options_revision.max(emitted_revision);
    st.emitted_visibility = Some(emitted_visible);
}

fn confirm_anti_capture_applied(st: &mut OverlayState, anti_capture: bool) {
    if st.shutdown {
        return;
    }
    st.applied_anti_capture = Some(anti_capture);
}

fn record_create_failure(st: &mut OverlayState, now: Instant) -> Duration {
    st.create_failure_count = st.create_failure_count.saturating_add(1);
    let backoff = next_create_backoff(st.create_failure_count);
    st.create_retry_after = Some(now + backoff);
    backoff
}

fn should_coordinator_exit(st: &OverlayState, window_exists: bool) -> bool {
    if st.shutdown {
        return !window_exists || st.window_destroying;
    }
    if st.wakeup_requested || st.window_destroying {
        return false;
    }
    if !st.options.enabled {
        return !window_exists;
    }
    if !st.options.visible {
        return !window_exists || (st.window_is_hidden && !needs_config_emit(st, false));
    }
    false
}

fn is_generation_current(generation: u64) -> bool {
    let (lock, _) = state_pair();
    let st = lock.lock().unwrap();
    !st.shutdown && st.lifecycle_gen == generation
}

fn create_overlay_window_for_coordinator(app: &AppHandle, generation: u64) {
    #[allow(unused_mut)]
    let mut builder = tauri::WebviewWindowBuilder::new(
        app,
        OVERLAY_WINDOW_LABEL,
        WebviewUrl::App("index.html?window=fishing-overlay".into()),
    )
    .title("MaaPetit Fishing Overlay")
    .inner_size(DEFAULT_WIDTH_LOGICAL, DEFAULT_HEIGHT_LOGICAL)
    .decorations(false)
    .always_on_top(true)
    .skip_taskbar(true)
    .shadow(false)
    .resizable(false)
    .focused(false)
    .focusable(false)
    .visible(false);

    #[cfg(not(target_os = "macos"))]
    {
        builder = builder.transparent(true);
    }

    #[cfg(target_os = "windows")]
    {
        if let Ok(data_dir) = maapetit_core::commands::utils::get_app_data_dir() {
            builder = builder.data_directory(data_dir.join("cache").join("webview_data"));
        }
    }

    let window = match builder.build() {
        Ok(w) => w,
        Err(err) => {
            let backoff = {
                let (lock, _) = state_pair();
                let mut st = lock.lock().unwrap();
                record_create_failure(&mut st, Instant::now())
            };
            log::warn!(
                "fishing_overlay: create window failed (retry in {}ms): {err}",
                backoff.as_millis()
            );
            return;
        }
    };

    window.on_window_event(|event| {
        if matches!(event, WindowEvent::Destroyed) {
            let (lock, cvar) = state_pair();
            if let Ok(mut st) = lock.lock() {
                st.has_live_window = false;
                st.window_destroying = false;
                st.destroying_since = None;
                st.applied_anti_capture = None;
                st.window_is_hidden = true;
                st.emitted_visibility = None;
                st.wakeup_requested = true;
            }
            cvar.notify_all();
        }
    });

    // 建窗期间若应用退出或总开关已关，立即销毁且绝不显示。
    let anti_capture = {
        let (lock, _) = state_pair();
        let mut st = lock.lock().unwrap();
        st.create_failure_count = 0;
        st.create_retry_after = None;
        if st.shutdown || !st.options.enabled {
            st.window_destroying = true;
            st.destroying_since = Some(Instant::now());
            st.has_live_window = false;
            st.applied_anti_capture = None;
            st.window_is_hidden = true;
            st.emitted_visibility = None;
            drop(st);
            let _ = window.destroy();
            return;
        }
        st.has_live_window = true;
        st.applied_anti_capture = None;
        st.window_is_hidden = true;
        st.emitted_visibility = None;
        if st.lifecycle_gen != generation || !st.options.visible {
            st.wakeup_requested = true;
            return;
        }
        st.options.anti_capture
    };

    win32_overlay::configure_overlay_window(&window, "fishing_overlay", anti_capture);
    let _ = window.set_ignore_cursor_events(true);

    let scale = sanitize_scale(window.scale_factor().unwrap_or(1.0));
    let anchor_state = resolve_overlay_anchor(Some(&window));
    let anchor = anchor_state.rect();

    let init_plan = {
        let (lock, _) = state_pair();
        let mut st = lock.lock().unwrap();
        if st.shutdown || !st.options.enabled {
            st.window_destroying = true;
            st.destroying_since = Some(Instant::now());
            st.has_live_window = false;
            st.applied_anti_capture = None;
            st.window_is_hidden = true;
            st.emitted_visibility = None;
            None
        } else if st.lifecycle_gen != generation || !st.options.visible {
            confirm_anti_capture_applied(&mut st, anti_capture);
            st.wakeup_requested = true;
            Some((false, None, 0, 0))
        } else {
            confirm_anti_capture_applied(&mut st, anti_capture);
            let should_display = should_display_for_anchor(
                &st.options,
                anchor_state,
                cfg!(target_os = "windows"),
            );
            let outcome = st
                .geometry
                .recompute_for_anchor(FISHING_SIZE_LIMITS, anchor, scale);
            let width_px = outcome.resolved.width_px as i32;
            let height_px = outcome.resolved.height_px as i32;
            let pos = compute_fishing_anchor_position(
                anchor,
                width_px,
                height_px,
                scale,
                &st.options,
                st.preview_custom_pos,
            );
            Some((
                should_display,
                Some((pos, outcome.resolved.width_px, outcome.resolved.height_px)),
                st.geometry_revision,
                st.reposition_revision,
            ))
        }
    };

    match init_plan {
        None => {
            let _ = window.destroy();
        }
        Some((should_display, geom, geom_rev, repo_rev)) => {
            let placed = geom.map(|(pos, _, _)| pos);
            if let Some((pos, init_w_px, init_h_px)) = geom {
                apply_physical_size_if_needed(&window, init_w_px, init_h_px, false);
                let _ = window.set_position(PhysicalPosition::new(pos.0, pos.1));
            }
            if should_display {
                if !is_generation_current(generation) {
                    return;
                }
                if !win32_overlay::show_no_activate(&window) {
                    return;
                }
                // 先在锁内提交有效可见性与 config_seq，再在锁外广播事件
                let emit_payload = {
                    let (lock, _) = state_pair();
                    let mut st = lock.lock().unwrap();
                    commit_show_and_prepare_emit(
                        &mut st,
                        generation,
                        anchor,
                        placed,
                        geom_rev,
                        repo_rev,
                        true,
                    )
                };
                if let Some((cfg, rev)) = emit_payload {
                    if window.emit("fishing-overlay-config", &cfg).is_ok() {
                        let (lock, _) = state_pair();
                        let mut st = lock.lock().unwrap();
                        confirm_config_emitted(&mut st, rev, true);
                    }
                }
            } else {
                let emit_payload = {
                    let (lock, _) = state_pair();
                    let mut st = lock.lock().unwrap();
                    commit_hide_and_prepare_emit(&mut st, generation, true)
                };
                if let Some((cfg, rev)) = emit_payload {
                    if window.emit("fishing-overlay-config", &cfg).is_ok() {
                        let (lock, _) = state_pair();
                        let mut st = lock.lock().unwrap();
                        confirm_config_emitted(&mut st, rev, false);
                    }
                }
            }
        }
    }
}

fn ensure_coordinator_running(app: &AppHandle) {
    let (lock, cvar) = state_pair();
    let spawned_owner_id = {
        let mut st = lock.lock().unwrap();
        if st.shutdown || st.coordinator_owner_id.is_some() {
            None
        } else {
            st.next_coordinator_id = st.next_coordinator_id.wrapping_add(1).max(1);
            let id = st.next_coordinator_id;
            st.coordinator_owner_id = Some(id);
            Some(id)
        }
    };
    cvar.notify_one();

    let Some(owner_id) = spawned_owner_id else {
        return;
    };

    let app_handle = app.clone();
    let spawn_result = std::thread::Builder::new()
        .name("maapetit-fishing-overlay".into())
        .spawn(move || {
            let mut guard = CoordinatorGuard::new(owner_id);
            let mut last_ignore: Option<bool> = None;
            let mut tick: u32 = 0;

            loop {
                let existing = app_handle.get_webview_window(OVERLAY_WINDOW_LABEL);
                let window_exists = existing.is_some();

                let (should_run_reconcile, destroy_timed_out, create_backoff_active) = {
                    let (lock, _) = state_pair();
                    let st = lock.lock().unwrap();
                    let now = Instant::now();
                    let timed_out = st.destroying_since.is_some_and(|since| {
                        now.saturating_duration_since(since) >= DESTROY_WAIT_TIMEOUT
                    });
                    let backoff_active = st.create_retry_after.is_some_and(|until| now < until);
                    // 隐藏/未建窗时本就按 220ms 休眠，每轮直接探测游戏窗口，避免 220ms*4=880ms 双重降频
                    let run = st.wakeup_requested
                        || st.shutdown
                        || st.window_destroying
                        || !window_exists
                        || st.window_is_hidden
                        || tick.is_multiple_of(4);
                    (run, timed_out, backoff_active)
                };

                if should_run_reconcile {
                    let scale = existing
                        .as_ref()
                        .and_then(|w| w.scale_factor().ok())
                        .map(sanitize_scale)
                        .unwrap_or(1.0);
                    let native_visible = existing.as_ref().and_then(|w| w.is_visible().ok());
                    let anchor_state = resolve_overlay_anchor(existing.as_ref());

                    let action = {
                        let (lock, _) = state_pair();
                        let mut st = lock.lock().unwrap();
                        plan_reconcile_step(
                            &mut st,
                            window_exists,
                            native_visible,
                            anchor_state,
                            scale,
                            cfg!(target_os = "windows"),
                            destroy_timed_out,
                            create_backoff_active,
                        )
                    };

                    match action {
                        ReconcileAction::None | ReconcileAction::WaitDestroy => {}
                        ReconcileAction::Destroy => {
                            if let Some(window) = existing.as_ref() {
                                let _ = window.destroy();
                            }
                            last_ignore = None;
                        }
                        ReconcileAction::Create { generation } => {
                            create_overlay_window_for_coordinator(&app_handle, generation);
                            last_ignore = None;
                        }
                        ReconcileAction::Hide {
                            generation,
                            due_to_game_state,
                        } => {
                            if let Some(window) = existing.as_ref() {
                                if is_generation_current(generation)
                                    && win32_overlay::hide_window(window)
                                {
                                    // 先提交快照与 config_seq，再在锁外广播事件
                                    let emit_payload = {
                                        let (lock, _) = state_pair();
                                        let mut st = lock.lock().unwrap();
                                        commit_hide_and_prepare_emit(
                                            &mut st,
                                            generation,
                                            due_to_game_state,
                                        )
                                    };
                                    if let Some((cfg, rev)) = emit_payload {
                                        if window.emit("fishing-overlay-config", &cfg).is_ok() {
                                            let (lock, _) = state_pair();
                                            let mut st = lock.lock().unwrap();
                                            confirm_config_emitted(&mut st, rev, false);
                                        }
                                    }
                                }
                            }
                        }
                        ReconcileAction::ShowAndUpdate {
                            generation,
                            need_show,
                            apply_anti_capture,
                            resize,
                            position,
                            anchor,
                            geometry_revision,
                            reposition_revision,
                            layout_event,
                            need_config_emit,
                        } => {
                            if let Some(window) = existing.as_ref() {
                                if is_generation_current(generation) {
                                    if let Some(anti_capture) = apply_anti_capture {
                                        win32_overlay::configure_overlay_window(
                                            window,
                                            "fishing_overlay",
                                            anti_capture,
                                        );
                                        let (lock, _) = state_pair();
                                        let mut st = lock.lock().unwrap();
                                        confirm_anti_capture_applied(&mut st, anti_capture);
                                    }
                                    if let Some((w_px, h_px)) = resize {
                                        apply_physical_size_if_needed(window, w_px, h_px, true);
                                    }
                                    if let Some((x, y)) = position {
                                        let _ = window.set_position(PhysicalPosition::new(x, y));
                                    }
                                    if is_generation_current(generation)
                                        && (!need_show || win32_overlay::show_no_activate(window))
                                    {
                                        // 先提交有效可见性、修订号与快照序号，再在锁外广播事件
                                        let emit_payload = {
                                            let (lock, _) = state_pair();
                                            let mut st = lock.lock().unwrap();
                                            commit_show_and_prepare_emit(
                                                &mut st,
                                                generation,
                                                anchor,
                                                position,
                                                geometry_revision,
                                                reposition_revision,
                                                need_config_emit,
                                            )
                                        };
                                        if let Some(event) = layout_event {
                                            if window.emit(OVERLAY_LAYOUT_EVENT, &event).is_ok() {
                                                let (lock, _) = state_pair();
                                                let mut st = lock.lock().unwrap();
                                                confirm_layout_emitted(&mut st, &event);
                                            }
                                        }
                                        if let Some((cfg, rev)) = emit_payload {
                                            if window.emit("fishing-overlay-config", &cfg).is_ok() {
                                                let (lock, _) = state_pair();
                                                let mut st = lock.lock().unwrap();
                                                confirm_config_emitted(&mut st, rev, true);
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }

                // 每 ~55ms 更新一次智能鼠标穿透状态（仅窗口存活且可见时）
                let live_window = app_handle.get_webview_window(OVERLAY_WINDOW_LABEL);
                let (can_poll_cursor, dragging, locked, header_px, cursor_dirty, wait_duration) = {
                    let (lock, _) = state_pair();
                    let mut st = lock.lock().unwrap();
                    if should_coordinator_exit(&st, live_window.is_some()) {
                        guard.release_locked(&mut st);
                        break;
                    }
                    let dirty_cursor = st.cursor_sync_dirty;
                    st.cursor_sync_dirty = false;
                    let visible_now = live_window.is_some()
                        && st.options.enabled
                        && st.options.visible
                        && !st.window_is_hidden
                        && !st.window_destroying
                        && !st.shutdown;
                    let wait = if visible_now {
                        Duration::from_millis(TRACKER_POLL_MS)
                    } else if st.window_destroying {
                        Duration::from_millis(TRACKER_POLL_MS * 2)
                    } else if let Some(until) = st.create_retry_after {
                        let remaining = until.saturating_duration_since(Instant::now());
                        remaining.max(Duration::from_millis(HIDDEN_POLL_MS))
                    } else {
                        Duration::from_millis(HIDDEN_POLL_MS)
                    };
                    (
                        visible_now,
                        st.drag_session.is_some(),
                        st.options.click_through_locked,
                        st.geometry.header_height_px(),
                        dirty_cursor,
                        wait,
                    )
                };

                if cursor_dirty {
                    last_ignore = None;
                }

                if can_poll_cursor {
                    if let Some(window) = live_window.as_ref() {
                        let mouse_guard_armed = maapetit_core::mouse_guard::is_armed();

                        let want_interactive = if mouse_guard_armed {
                            false
                        } else if dragging {
                            true
                        } else if locked {
                            win32_overlay::is_alt_pressed()
                                && win32_overlay::cursor_in_header(window, header_px)
                        } else {
                            win32_overlay::cursor_in_header(window, header_px)
                        };

                        let ignore = !want_interactive;
                        if last_ignore != Some(ignore)
                            && window.set_ignore_cursor_events(ignore).is_ok()
                        {
                            last_ignore = Some(ignore);
                        }
                    }
                }

                tick = tick.wrapping_add(1);

                let (lock, cvar) = state_pair();
                let st = lock.lock().unwrap();
                if !st.wakeup_requested && !st.shutdown {
                    let _ = cvar.wait_timeout(st, wait_duration);
                }
            }
        });

    if spawn_result.is_err() {
        let (lock, _) = state_pair();
        if let Ok(mut st) = lock.lock() {
            if st.coordinator_owner_id == Some(owner_id) {
                st.coordinator_owner_id = None;
            }
        }
    }
}

/// 关闭并销毁悬浮窗（应用退出或重启时调用，绝不阻塞主事件循环）
pub fn destroy_overlay(app: &AppHandle) {
    let (lock, cvar) = state_pair();
    {
        let mut st = lock.lock().unwrap();
        st.shutdown = true;
        st.options.enabled = false;
        st.options.visible = false;
        st.options.preview = false;
        st.lifecycle_gen = st.lifecycle_gen.wrapping_add(1);
        st.geometry.reset();
        st.pending_layout_event = None;
        st.drag_session = None;
        st.has_live_window = false;
        st.window_is_hidden = true;
        st.hidden_by_game_state = false;
        st.emitted_visibility = None;
        st.window_destroying = true;
        st.destroying_since = Some(Instant::now());
        st.wakeup_requested = true;
        st.create_failure_count = 0;
        st.create_retry_after = None;
        st.preview_custom_pos = None;
        st.last_anchor = None;
        st.last_placed = None;
    }
    cvar.notify_all();
    if let Some(window) = app.get_webview_window(OVERLAY_WINDOW_LABEL) {
        let _ = window.destroy();
    }
}

/// 为主窗口同步队列分配单调递增的同步会话 ID，避免前端重载后 `syncSeq` 归零被旧状态拒绝
#[tauri::command]
pub fn begin_fishing_overlay_sync_session() -> u64 {
    NEXT_SYNC_SESSION_ID.fetch_add(1, Ordering::Relaxed)
}

/// 主窗口同步悬浮窗开关、显示状态、位置与外观参数（非阻塞写入期望态并唤醒单一协调线程）
#[tauri::command]
pub async fn sync_fishing_overlay(
    app: AppHandle,
    options: FishingOverlayOptions,
) -> Result<(), String> {
    // 悬浮窗依赖 Windows 的 WDA 截图排除、游戏窗口探测与 Win32 命中测试；非 Windows 平台不创建窗口。
    if !cfg!(target_os = "windows") {
        return Ok(());
    }

    let needs_coordinator = {
        let (lock, cvar) = state_pair();
        let mut st = lock.lock().unwrap();
        if !apply_synced_options(&mut st, options) {
            return Ok(());
        }
        let need = st.options.enabled || st.has_live_window || st.window_destroying;
        cvar.notify_one();
        need
    };

    if needs_coordinator || app.get_webview_window(OVERLAY_WINDOW_LABEL).is_some() {
        ensure_coordinator_running(&app);
    }
    Ok(())
}

/// 悬浮窗启动完成后拉取当前配置快照（携带单调 `config_seq` 防旧快照覆盖新事件）
#[tauri::command]
pub fn get_fishing_overlay_config() -> FishingOverlayOptions {
    let (lock, _) = state_pair();
    let st = lock.lock().unwrap();
    build_config_snapshot(&st)
}

/// 悬浮窗根据自然 CSS 尺寸与有效像素倍率精确调整原生窗口物理尺寸，并由协调线程重新锚定
#[tauri::command]
pub async fn fishing_overlay_set_size(
    app: AppHandle,
    width: f64,
    height: f64,
    header_height: Option<f64>,
    pixel_ratio: Option<f64>,
) -> Result<OverlaySizeResult, String> {
    let window = app.get_webview_window(OVERLAY_WINDOW_LABEL);
    let scale = window
        .as_ref()
        .and_then(|w| w.scale_factor().ok())
        .map(sanitize_scale)
        .unwrap_or(1.0);
    let anchor = resolve_overlay_anchor(window.as_ref()).rect();

    let (resolved, changed) = {
        let (lock, cvar) = state_pair();
        let mut st = lock.lock().unwrap();
        let fallback_header = if st.geometry.has_measured_size {
            st.geometry.last_request.header_css_height
        } else {
            st.options.header_height
        };
        let req = OverlayGeometryRequest {
            css_width: width,
            css_height: height,
            header_css_height: header_height.unwrap_or(fallback_header),
            pixel_ratio: pixel_ratio.unwrap_or(scale),
        };
        let (resolved, changed) = st
            .geometry
            .apply_measurement(req, FISHING_SIZE_LIMITS, anchor, scale);
        st.options.header_height = resolved.header_css_height;
        st.geometry_revision = st.geometry_revision.wrapping_add(1);
        st.reposition_revision = st.reposition_revision.wrapping_add(1);
        st.wakeup_requested = true;
        cvar.notify_one();
        (resolved, changed)
    };

    if changed {
        log_geometry_debug("fishing_overlay", resolved, scale);
    }

    if window.is_some() {
        ensure_coordinator_running(&app);
    }

    Ok(build_size_result(resolved, scale))
}

/// 开始鼠标拖动悬浮窗：记录拖动来源与生命周期代次，暂停自动锚定并保持交互（鼠标守护激活时不解除穿透）
#[tauri::command]
pub async fn fishing_overlay_begin_drag(app: AppHandle) -> Result<(), String> {
    let window = app.get_webview_window(OVERLAY_WINDOW_LABEL);
    let anchor_state = resolve_overlay_anchor(window.as_ref());
    let started = {
        let (lock, cvar) = state_pair();
        let mut st = lock.lock().unwrap();
        if st.shutdown {
            return Ok(());
        }
        if let Some(kind) = classify_drag_start(&st.options, anchor_state) {
            st.drag_session = Some(ActiveDragSession {
                kind,
                generation: st.lifecycle_gen,
            });
            st.cursor_sync_dirty = true;
            st.wakeup_requested = true;
            cvar.notify_one();
            true
        } else {
            false
        }
    };
    if started && !maapetit_core::mouse_guard::is_armed() {
        if let Some(window) = window {
            let _ = window.set_ignore_cursor_events(false);
        }
    }
    Ok(())
}

/// 结束鼠标拖动：仅起止均属于同一生命周期的有效游戏锚点拖动才持久化游戏相对偏移；预览拖动仅保留临时偏移
#[tauri::command]
pub async fn fishing_overlay_finish_drag(
    app: AppHandle,
) -> Result<Option<FishingOverlayDragResult>, String> {
    let Some(window) = app.get_webview_window(OVERLAY_WINDOW_LABEL) else {
        let (lock, cvar) = state_pair();
        let mut st = lock.lock().unwrap();
        st.drag_session = None;
        st.wakeup_requested = true;
        cvar.notify_one();
        return Ok(None);
    };

    let scale = sanitize_scale(window.scale_factor().unwrap_or(1.0));
    let anchor_state = resolve_overlay_anchor(Some(&window));
    let anchor = anchor_state.rect();
    let (origin_x, origin_y) = match window_origin_px(&window) {
        Ok(pos) => pos,
        Err(err) => {
            let (lock, cvar) = state_pair();
            let mut st = lock.lock().unwrap();
            st.drag_session = None;
            st.cursor_sync_dirty = true;
            st.wakeup_requested = true;
            cvar.notify_one();
            return Err(err);
        }
    };

    let (persist_result, should_focus_game, layout_event) = {
        let (lock, cvar) = state_pair();
        let mut st = lock.lock().unwrap();
        let session = st.drag_session.take();
        st.cursor_sync_dirty = true;
        let outcome = st
            .geometry
            .recompute_for_anchor(FISHING_SIZE_LIMITS, anchor, scale);
        let width_px = st.geometry.width_px();
        let height_px = st.geometry.height_px();
        let (cx, cy) =
            compute_custom_drag_offset(anchor, origin_x, origin_y, width_px, height_px, scale);
        st.last_anchor = Some(anchor);
        st.last_placed = Some((origin_x, origin_y));
        st.wakeup_requested = true;
        if outcome.size_changed {
            st.geometry_revision = st.geometry_revision.wrapping_add(1);
        }

        let finish_outcome =
            decide_drag_finish(session, st.lifecycle_gen, st.options.preview, anchor_state);
        let persist = match finish_outcome {
            DragFinishOutcome::PersistGameOffset => {
                st.preview_custom_pos = None;
                st.options.position = "custom".to_string();
                st.options.custom_x = Some(cx);
                st.options.custom_y = Some(cy);
                Some(FishingOverlayDragResult {
                    position: "custom".to_string(),
                    custom_x: cx,
                    custom_y: cy,
                })
            }
            DragFinishOutcome::StoreTransientPreview => {
                st.preview_custom_pos = Some((cx, cy));
                None
            }
            DragFinishOutcome::Discard => {
                st.reposition_revision = st.reposition_revision.wrapping_add(1);
                None
            }
        };

        let should_focus = matches!(finish_outcome, DragFinishOutcome::PersistGameOffset);
        let layout = if st.geometry.has_measured_size
            && (outcome.size_changed || outcome.fit_scale_changed || outcome.scale_factor_changed)
        {
            Some(build_layout_event(
                outcome.resolved,
                scale,
                outcome.scale_factor_changed,
            ))
        } else {
            None
        };
        cvar.notify_one();
        (persist, should_focus, layout)
    };

    if let Some(event) = layout_event {
        let _ = window.emit(OVERLAY_LAYOUT_EVENT, &event);
    }

    if let Some(result) = persist_result {
        let _ = app.emit("fishing-overlay-position-changed", &result);
        if should_focus_game {
            win32_overlay::focus_game_window();
        }
        return Ok(Some(result));
    }

    Ok(None)
}

/// 点击抬头展开/收起或锁穿透后，仅在非预览态下将前台焦点归还游戏窗口，防止触发挂机失焦暂停
#[tauri::command]
pub fn fishing_overlay_focus_game() -> bool {
    let is_preview = {
        let (lock, _) = state_pair();
        lock.lock().unwrap().options.preview
    };
    if is_preview {
        return false;
    }
    win32_overlay::focus_game_window()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn capture_protection_defaults_on_and_accepts_explicit_opt_out() {
        let mut payload = serde_json::json!({"enabled": true, "visible": true});
        let legacy: FishingOverlayOptions = serde_json::from_value(payload.clone()).unwrap();
        assert!(legacy.anti_capture);
        payload["antiCapture"] = false.into();
        let updated: FishingOverlayOptions = serde_json::from_value(payload).unwrap();
        assert!(!updated.anti_capture);
    }

    #[test]
    fn toggling_capture_updates_a_visible_window_without_recreating_it() {
        let mut st = OverlayState::default();
        for anti_capture in [true, false, true] {
            assert!(apply_synced_options(
                &mut st,
                FishingOverlayOptions {
                    enabled: true,
                    visible: true,
                    anti_capture,
                    ..Default::default()
                },
            ));
            let action = plan_reconcile_step(
                &mut st,
                true,
                Some(true),
                OverlayAnchor::GameActive(test_rect()),
                1.0,
                true,
                false,
                false,
            );
            assert!(matches!(
                action,
                ReconcileAction::ShowAndUpdate {
                    need_show: false,
                    need_config_emit: true,
                    apply_anti_capture: Some(requested),
                    ..
                } if requested == anti_capture
            ));
            let rev = st.options_revision;
            confirm_anti_capture_applied(&mut st, anti_capture);
            confirm_config_emitted(&mut st, rev, true);

            // 无关配置（如透明度）同步不应重复触发 SetWindowDisplayAffinity
            assert!(apply_synced_options(
                &mut st,
                FishingOverlayOptions {
                    enabled: true,
                    visible: true,
                    anti_capture,
                    opacity: 0.72,
                    ..Default::default()
                },
            ));
            let unrelated = plan_reconcile_step(
                &mut st,
                true,
                Some(true),
                OverlayAnchor::GameActive(test_rect()),
                1.0,
                true,
                false,
                false,
            );
            assert!(matches!(
                unrelated,
                ReconcileAction::ShowAndUpdate {
                    need_show: false,
                    need_config_emit: true,
                    apply_anti_capture: None,
                    ..
                }
            ));
            let rev = st.options_revision;
            confirm_config_emitted(&mut st, rev, true);
        }
    }

    fn test_rect() -> ScreenRect {
        ScreenRect {
            left: 100,
            top: 50,
            right: 1380,
            bottom: 770,
        }
    }

    fn work_rect() -> ScreenRect {
        ScreenRect {
            left: 0,
            top: 0,
            right: 1920,
            bottom: 1040,
        }
    }

    #[test]
    fn computes_all_corner_and_center_anchors() {
        let anchor = test_rect();
        let mut opts = FishingOverlayOptions {
            enabled: true,
            visible: true,
            ..Default::default()
        };

        opts.position = "top-right".into();
        assert_eq!(
            compute_fishing_anchor_position(anchor, 400, 200, 1.0, &opts, None),
            (968, 62)
        );

        opts.position = "top-left".into();
        assert_eq!(
            compute_fishing_anchor_position(anchor, 400, 200, 1.0, &opts, None),
            (112, 62)
        );

        opts.position = "bottom-right".into();
        assert_eq!(
            compute_fishing_anchor_position(anchor, 400, 200, 1.0, &opts, None),
            (968, 558)
        );

        opts.position = "bottom-left".into();
        assert_eq!(
            compute_fishing_anchor_position(anchor, 400, 200, 1.0, &opts, None),
            (112, 558)
        );

        opts.position = "top-center".into();
        assert_eq!(
            compute_fishing_anchor_position(anchor, 400, 200, 1.0, &opts, None),
            (540, 62)
        );

        opts.position = "bottom-center".into();
        assert_eq!(
            compute_fishing_anchor_position(anchor, 400, 200, 1.0, &opts, None),
            (540, 558)
        );

        opts.position = "custom".into();
        opts.custom_x = Some(2000.0);
        opts.custom_y = Some(-50.0);
        assert_eq!(
            compute_fishing_anchor_position(anchor, 400, 200, 1.0, &opts, None),
            (980, 50)
        );

        opts.preview = true;
        assert_eq!(
            compute_fishing_anchor_position(anchor, 400, 200, 1.0, &opts, Some((20.0, 30.0))),
            (120, 80)
        );
        opts.preview = false;
        assert_eq!(
            compute_fishing_anchor_position(anchor, 400, 200, 1.0, &opts, Some((20.0, 30.0))),
            (980, 50)
        );
    }

    #[test]
    fn sync_options_does_not_overwrite_measured_header_height_or_physical_hitbox() {
        let mut st = OverlayState::default();
        let anchor = work_rect();
        st.geometry.apply_measurement(
            OverlayGeometryRequest {
                css_width: 548.0,
                css_height: 560.0,
                header_css_height: 41.0,
                pixel_ratio: 1.5,
            },
            FISHING_SIZE_LIMITS,
            anchor,
            1.25,
        );
        assert_eq!(st.geometry.header_height_px(), 62);

        assert!(apply_synced_options(
            &mut st,
            FishingOverlayOptions {
                enabled: true,
                visible: true,
                header_height: 36.0,
                sync_session: Some(1),
                sync_seq: Some(1),
                ..Default::default()
            },
        ));
        assert_eq!(st.options.header_height, 41.0);
        assert_eq!(st.geometry.header_height_px(), 62);
    }

    #[test]
    fn hides_when_game_absent_or_not_ready_on_windows_unless_preview_enabled() {
        let rect = work_rect();
        let opts = FishingOverlayOptions {
            enabled: true,
            visible: true,
            preview: false,
            ..Default::default()
        };

        assert!(should_display_for_anchor(
            &opts,
            OverlayAnchor::GameActive(rect),
            true
        ));
        assert!(!should_display_for_anchor(
            &opts,
            OverlayAnchor::GameMinimized(rect),
            true
        ));
        assert!(!should_display_for_anchor(
            &opts,
            OverlayAnchor::GameNotReady(rect),
            true
        ));
        assert!(!should_display_for_anchor(
            &opts,
            OverlayAnchor::NoGameWindow(rect),
            true
        ));

        let preview_opts = FishingOverlayOptions {
            preview: true,
            ..opts.clone()
        };
        assert!(should_display_for_anchor(
            &preview_opts,
            OverlayAnchor::NoGameWindow(rect),
            true
        ));
        assert!(should_display_for_anchor(
            &preview_opts,
            OverlayAnchor::GameMinimized(rect),
            true
        ));
        assert!(should_display_for_anchor(
            &preview_opts,
            OverlayAnchor::GameNotReady(rect),
            true
        ));
    }

    #[test]
    fn coordinator_guard_never_clears_newer_owner() {
        let mut st = OverlayState {
            coordinator_owner_id: Some(1),
            ..Default::default()
        };
        let mut guard_a = CoordinatorGuard::new(1);

        guard_a.release_locked(&mut st);
        assert_eq!(st.coordinator_owner_id, None);

        st.coordinator_owner_id = Some(2);
        drop(guard_a);
        assert_eq!(st.coordinator_owner_id, Some(2));

        let mut stale_guard = CoordinatorGuard::new(1);
        stale_guard.release_locked(&mut st);
        assert_eq!(st.coordinator_owner_id, Some(2));
    }

    #[test]
    fn same_generation_config_update_during_show_is_not_swallowed() {
        let mut st = OverlayState::default();
        let game = test_rect();

        // 1. 接收配置 A（opacity=0.8）并规划 ShowAndUpdate
        assert!(apply_synced_options(
            &mut st,
            FishingOverlayOptions {
                enabled: true,
                visible: true,
                opacity: 0.8,
                sync_session: Some(1),
                sync_seq: Some(1),
                ..Default::default()
            },
        ));
        st.has_live_window = true;
        st.window_is_hidden = false;
        let gen_a = st.lifecycle_gen;

        let (geom_rev, repo_rev) = match plan_reconcile_step(
            &mut st,
            true,
            Some(true),
            OverlayAnchor::GameActive(game),
            1.0,
            true,
            false,
            false,
        ) {
            ReconcileAction::ShowAndUpdate {
                geometry_revision,
                reposition_revision,
                need_config_emit,
                ..
            } => {
                assert!(need_config_emit);
                (geometry_revision, reposition_revision)
            }
            other => panic!("expected ShowAndUpdate, got {other:?}"),
        };

        // 2. 先提交配置 A 并准备广播载荷（尚未确认 emit）
        let (cfg_a, rev_a) =
            commit_show_and_prepare_emit(&mut st, gen_a, game, None, geom_rev, repo_rev, true)
                .unwrap();
        assert_eq!(cfg_a.opacity, 0.8);

        // 3. 模拟锁外广播配置 A 期间收到同代次配置 B（opacity=0.9）
        assert!(apply_synced_options(
            &mut st,
            FishingOverlayOptions {
                enabled: true,
                visible: true,
                opacity: 0.9,
                sync_session: Some(1),
                sync_seq: Some(2),
                ..Default::default()
            },
        ));
        assert_eq!(st.lifecycle_gen, gen_a);
        assert!(st.options_revision > rev_a);

        // 4. 配置 A 广播完成并确认 rev_a：因为 emitted_options_revision == rev_a < options_revision，下一轮必须继续广播配置 B
        confirm_config_emitted(&mut st, rev_a, true);
        match plan_reconcile_step(
            &mut st,
            true,
            Some(true),
            OverlayAnchor::GameActive(game),
            1.0,
            true,
            false,
            false,
        ) {
            ReconcileAction::ShowAndUpdate {
                need_config_emit, ..
            } => assert!(need_config_emit),
            other => panic!("expected ShowAndUpdate for config B, got {other:?}"),
        }
    }

    #[test]
    fn cancelled_anchor_resize_preserves_pending_resize_and_layout_event_next_round() {
        let mut st = OverlayState::default();
        let large_game = work_rect();
        let tiny_game = ScreenRect {
            left: 100,
            top: 80,
            right: 100 + 600,
            bottom: 80 + 400,
        };

        assert!(apply_synced_options(
            &mut st,
            FishingOverlayOptions {
                enabled: true,
                visible: true,
                preview: false,
                sync_session: Some(1),
                sync_seq: Some(1),
                ..Default::default()
            },
        ));
        st.has_live_window = true;
        st.window_is_hidden = false;
        st.emitted_visibility = Some(true);
        st.emitted_options_revision = st.options_revision;
        st.geometry.apply_measurement(
            OverlayGeometryRequest {
                css_width: 548.0,
                css_height: 560.0,
                header_css_height: 38.0,
                pixel_ratio: 1.5,
            },
            FISHING_SIZE_LIMITS,
            large_game,
            1.25,
        );
        st.applied_geometry_revision = st.geometry_revision;

        // 1. 游戏窗口缩小，规划出 resize + layout_event（但执行前被新代次取消）
        let (planned_resize, planned_layout) = match plan_reconcile_step(
            &mut st,
            true,
            Some(true),
            OverlayAnchor::GameActive(tiny_game),
            1.25,
            true,
            false,
            false,
        ) {
            ReconcileAction::ShowAndUpdate {
                resize,
                layout_event,
                ..
            } => (
                resize.expect("shrinking anchor must request resize"),
                layout_event.expect("shrinking anchor must produce layout event"),
            ),
            other => panic!("expected ShowAndUpdate, got {other:?}"),
        };
        assert!(planned_layout.fit_scale < 1.0);
        // 动作取消，未调用 commit_show_and_prepare_emit / confirm_layout_emitted
        assert!(apply_synced_options(
            &mut st,
            FishingOverlayOptions {
                enabled: true,
                visible: true,
                preview: true,
                sync_session: Some(1),
                sync_seq: Some(2),
                ..Default::default()
            },
        ));

        // 2. 下一轮面对同一个缩小后的游戏客户区，即使 geometry.resolved 未再变化，也必须继续给出 resize 与 layout_event
        match plan_reconcile_step(
            &mut st,
            true,
            Some(true),
            OverlayAnchor::GameActive(tiny_game),
            1.25,
            true,
            false,
            false,
        ) {
            ReconcileAction::ShowAndUpdate {
                generation,
                resize,
                layout_event,
                anchor,
                position,
                geometry_revision,
                reposition_revision,
                ..
            } => {
                assert_eq!(resize, Some(planned_resize));
                let evt = layout_event.expect("pending layout event must be preserved");
                assert_eq!(evt, planned_layout);
                commit_show_and_prepare_emit(
                    &mut st,
                    generation,
                    anchor,
                    position,
                    geometry_revision,
                    reposition_revision,
                    false,
                );
                confirm_layout_emitted(&mut st, &evt);
                assert!(st.pending_layout_event.is_none());
                assert_eq!(st.applied_geometry_revision, st.geometry_revision);
            }
            other => panic!("expected ShowAndUpdate on retry, got {other:?}"),
        }
    }

    #[test]
    fn failed_show_leaves_wakeup_cleared_so_coordinator_waits_instead_of_spinning() {
        let mut st = OverlayState::default();
        let game = test_rect();

        assert!(apply_synced_options(
            &mut st,
            FishingOverlayOptions {
                enabled: true,
                visible: true,
                sync_session: Some(1),
                sync_seq: Some(1),
                ..Default::default()
            },
        ));
        st.has_live_window = true;
        st.window_is_hidden = true;

        // 规划 ShowAndUpdate 消费掉 wakeup_requested；若 show_no_activate 返回 false 则不提交且不置 wakeup_requested
        assert!(matches!(
            plan_reconcile_step(
                &mut st,
                true,
                Some(false),
                OverlayAnchor::GameActive(game),
                1.0,
                true,
                false,
                false,
            ),
            ReconcileAction::ShowAndUpdate { need_show: true, .. }
        ));
        assert!(!st.wakeup_requested);
        assert!(st.window_is_hidden);
    }

    #[test]
    fn concurrent_measurement_during_show_is_not_cleared_by_old_commit() {
        let mut st = OverlayState::default();
        let game = test_rect();

        assert!(apply_synced_options(
            &mut st,
            FishingOverlayOptions {
                enabled: true,
                visible: true,
                sync_session: Some(1),
                sync_seq: Some(1),
                ..Default::default()
            },
        ));
        st.has_live_window = true;
        st.window_is_hidden = false;
        let gen = st.lifecycle_gen;

        // 1. 规划旧尺寸动作（geometry_revision = 0）
        let (old_geom_rev, old_repo_rev) = match plan_reconcile_step(
            &mut st,
            true,
            Some(true),
            OverlayAnchor::GameActive(game),
            1.0,
            true,
            false,
            false,
        ) {
            ReconcileAction::ShowAndUpdate {
                geometry_revision,
                reposition_revision,
                ..
            } => (geometry_revision, reposition_revision),
            other => panic!("expected ShowAndUpdate, got {other:?}"),
        };

        // 2. 旧动作执行期间，前端展开面板上报新高度（直接更新 geometry.resolved 并递增 geometry_revision）
        st.geometry.apply_measurement(
            OverlayGeometryRequest {
                css_width: 548.0,
                css_height: 520.0,
                header_css_height: 38.0,
                pixel_ratio: 1.0,
            },
            FISHING_SIZE_LIMITS,
            game,
            1.0,
        );
        st.geometry_revision += 1;
        st.reposition_revision += 1;

        // 3. 旧动作提交：只能确认 old_geom_rev，绝不能吞掉新尺寸修订号
        commit_show_and_prepare_emit(&mut st, gen, game, None, old_geom_rev, old_repo_rev, false);
        assert!(st.applied_geometry_revision < st.geometry_revision);

        // 4. 下一轮即使 geometry.resolved 已经是新尺寸（outcome.size_changed=false），也必须产生 resize
        match plan_reconcile_step(
            &mut st,
            true,
            Some(true),
            OverlayAnchor::GameActive(game),
            1.0,
            true,
            false,
            false,
        ) {
            ReconcileAction::ShowAndUpdate { resize, .. } => {
                assert_eq!(resize, Some((548, 520)));
            }
            other => panic!("expected ShowAndUpdate with resize, got {other:?}"),
        }
    }

    #[test]
    fn commit_before_emit_guarantees_snapshot_sees_effective_state_and_seq_even_if_event_missed() {
        let mut st = OverlayState::default();
        let game = test_rect();

        assert!(apply_synced_options(
            &mut st,
            FishingOverlayOptions {
                enabled: true,
                visible: true,
                sync_session: Some(1),
                sync_seq: Some(1),
                ..Default::default()
            },
        ));
        st.has_live_window = true;
        st.window_is_hidden = true;
        let gen = st.lifecycle_gen;

        // 1. 原生 show 成功后先调用 commit_show_and_prepare_emit（尚未调用 window.emit）
        let (emitted_cfg, rev) =
            commit_show_and_prepare_emit(&mut st, gen, game, Some((10, 20)), 0, 1, true).unwrap();
        assert!(emitted_cfg.visible);
        assert!(emitted_cfg.config_seq >= 1);

        // 2. 即使前端错过事件、紧接着读取 get_fishing_overlay_config 快照，也必然看到一致的 visible 与序号
        let snapshot = build_config_snapshot(&st);
        assert!(snapshot.visible);
        assert_eq!(snapshot.config_seq, emitted_cfg.config_seq);

        // 3. 若广播失败（不调用 confirm_config_emitted），仍保持待重试；广播成功后才确认
        assert!(needs_config_emit(&st, true));
        confirm_config_emitted(&mut st, rev, true);
        assert!(!needs_config_emit(&st, true));
    }

    #[test]
    fn bidirectional_native_visibility_heals_stuck_visible_window_when_cache_says_hidden() {
        let mut st = OverlayState::default();
        let work = work_rect();

        assert!(apply_synced_options(
            &mut st,
            FishingOverlayOptions {
                enabled: true,
                visible: true,
                sync_session: Some(1),
                sync_seq: Some(1),
                ..Default::default()
            },
        ));
        // 内存缓存误以为已隐藏且已广播，但原生窗口实际仍可见（native_visible = Some(true)）
        st.has_live_window = true;
        st.window_is_hidden = true;
        st.hidden_by_game_state = true;
        st.emitted_visibility = Some(false);
        st.emitted_options_revision = st.options_revision;

        assert!(matches!(
            plan_reconcile_step(
                &mut st,
                true,
                Some(true),
                OverlayAnchor::GameMinimized(work),
                1.0,
                true,
                false,
                false,
            ),
            ReconcileAction::Hide {
                due_to_game_state: true,
                ..
            }
        ));
    }

    #[test]
    fn wait_destroy_blocks_recreate_until_destroyed_or_timeout() {
        let mut st = OverlayState::default();
        let work = work_rect();

        assert!(apply_synced_options(
            &mut st,
            FishingOverlayOptions {
                enabled: false,
                visible: false,
                sync_session: Some(1),
                sync_seq: Some(1),
                ..Default::default()
            },
        ));
        assert_eq!(
            plan_reconcile_step(
                &mut st,
                true,
                Some(true),
                OverlayAnchor::NoGameWindow(work),
                1.0,
                true,
                false,
                false,
            ),
            ReconcileAction::Destroy
        );

        // 异步销毁中重新开启预览：旧窗口仍在，必须 WaitDestroy
        assert!(apply_synced_options(
            &mut st,
            FishingOverlayOptions {
                enabled: true,
                visible: true,
                preview: true,
                sync_session: Some(1),
                sync_seq: Some(2),
                ..Default::default()
            },
        ));
        assert_eq!(
            plan_reconcile_step(
                &mut st,
                true,
                Some(false),
                OverlayAnchor::NoGameWindow(work),
                1.0,
                true,
                false,
                false,
            ),
            ReconcileAction::WaitDestroy
        );

        // 收到 Destroyed（window_exists=false）后立即建窗
        assert!(matches!(
            plan_reconcile_step(
                &mut st,
                false,
                None,
                OverlayAnchor::NoGameWindow(work),
                1.0,
                true,
                false,
                false,
            ),
            ReconcileAction::Create { .. }
        ));

        // 2s 超时兜底分支：即使 window_exists 仍为 true，超时后也能解除 WaitDestroy
        st.window_destroying = true;
        assert!(matches!(
            plan_reconcile_step(
                &mut st,
                true,
                Some(false),
                OverlayAnchor::NoGameWindow(work),
                1.0,
                true,
                true,
                false,
            ),
            ReconcileAction::ShowAndUpdate { need_show: true, .. }
        ));
        assert!(!st.window_destroying);
    }

    #[test]
    fn cancelled_show_does_not_mark_window_visible_and_retries_show_next_round() {
        let mut st = OverlayState::default();
        let game = test_rect();

        assert!(apply_synced_options(
            &mut st,
            FishingOverlayOptions {
                enabled: true,
                visible: true,
                preview: false,
                sync_session: Some(1),
                sync_seq: Some(1),
                ..Default::default()
            },
        ));
        st.has_live_window = true;
        st.window_is_hidden = true;
        st.hidden_by_game_state = true;

        let first_gen = match plan_reconcile_step(
            &mut st,
            true,
            Some(false),
            OverlayAnchor::GameActive(game),
            1.0,
            true,
            false,
            false,
        ) {
            ReconcileAction::ShowAndUpdate {
                generation,
                need_show,
                ..
            } => {
                assert!(need_show);
                generation
            }
            other => panic!("expected ShowAndUpdate, got {other:?}"),
        };
        assert!(st.window_is_hidden);

        assert!(apply_synced_options(
            &mut st,
            FishingOverlayOptions {
                enabled: true,
                visible: true,
                preview: true,
                sync_session: Some(1),
                sync_seq: Some(2),
                ..Default::default()
            },
        ));
        assert_ne!(st.lifecycle_gen, first_gen);
        assert!(
            commit_show_and_prepare_emit(&mut st, first_gen, game, Some((10, 10)), 0, 1, true)
                .is_none()
        );
        assert!(st.window_is_hidden);

        match plan_reconcile_step(
            &mut st,
            true,
            Some(false),
            OverlayAnchor::GameActive(game),
            1.0,
            true,
            false,
            false,
        ) {
            ReconcileAction::ShowAndUpdate {
                generation,
                need_show,
                geometry_revision,
                reposition_revision,
                ..
            } => {
                assert_eq!(generation, st.lifecycle_gen);
                assert!(need_show);
                let (cfg, rev) = commit_show_and_prepare_emit(
                    &mut st,
                    generation,
                    game,
                    Some((10, 10)),
                    geometry_revision,
                    reposition_revision,
                    true,
                )
                .expect("must prepare visible=true config");
                assert!(cfg.visible);
                confirm_config_emitted(&mut st, rev, true);
                assert!(!st.window_is_hidden);
            }
            other => panic!("expected ShowAndUpdate on retry, got {other:?}"),
        }
    }

    #[test]
    fn reconcile_lifecycle_no_game_to_launch_minimize_restore_and_exit() {
        let mut st = OverlayState::default();
        let game = test_rect();
        let work = work_rect();

        assert!(apply_synced_options(
            &mut st,
            FishingOverlayOptions {
                enabled: true,
                visible: true,
                preview: false,
                sync_session: Some(1),
                sync_seq: Some(1),
                ..Default::default()
            },
        ));

        // 1. 游戏未启动：不建窗
        assert_eq!(
            plan_reconcile_step(
                &mut st,
                false,
                None,
                OverlayAnchor::NoGameWindow(work),
                1.0,
                true,
                false,
                false,
            ),
            ReconcileAction::None
        );
        assert!(st.hidden_by_game_state);

        // 2. 游戏窗口出现但客户区尚未就绪：仍不建窗
        assert_eq!(
            plan_reconcile_step(
                &mut st,
                false,
                None,
                OverlayAnchor::GameNotReady(work),
                1.0,
                true,
                false,
                false,
            ),
            ReconcileAction::None
        );

        // 3. 游戏窗口就绪：按需建窗
        assert!(matches!(
            plan_reconcile_step(
                &mut st,
                false,
                None,
                OverlayAnchor::GameActive(game),
                1.0,
                true,
                false,
                false,
            ),
            ReconcileAction::Create { .. }
        ));
        st.has_live_window = true;
        st.window_is_hidden = false;
        st.hidden_by_game_state = false;
        st.emitted_visibility = Some(true);
        st.emitted_options_revision = st.options_revision;

        // 4. 游戏最小化：隐藏、先提交后广播，确认后不再重复 Hide
        let hide_seq = match plan_reconcile_step(
            &mut st,
            true,
            Some(true),
            OverlayAnchor::GameMinimized(work),
            1.0,
            true,
            false,
            false,
        ) {
            ReconcileAction::Hide {
                generation,
                due_to_game_state,
            } => {
                assert!(due_to_game_state);
                let (cfg, rev) =
                    commit_hide_and_prepare_emit(&mut st, generation, due_to_game_state).unwrap();
                assert!(!cfg.visible);
                confirm_config_emitted(&mut st, rev, false);
                cfg.config_seq
            }
            other => panic!("expected Hide, got {other:?}"),
        };
        assert_eq!(
            plan_reconcile_step(
                &mut st,
                true,
                Some(false),
                OverlayAnchor::GameMinimized(work),
                1.0,
                true,
                false,
                false,
            ),
            ReconcileAction::None
        );

        // 5. 游戏恢复：重新显示并携带更高 config_seq
        match plan_reconcile_step(
            &mut st,
            true,
            Some(false),
            OverlayAnchor::GameActive(game),
            1.0,
            true,
            false,
            false,
        ) {
            ReconcileAction::ShowAndUpdate {
                generation,
                need_show,
                anchor,
                position,
                geometry_revision,
                reposition_revision,
                need_config_emit,
                ..
            } => {
                assert!(need_show);
                assert!(need_config_emit);
                let (cfg, rev) = commit_show_and_prepare_emit(
                    &mut st,
                    generation,
                    anchor,
                    position,
                    geometry_revision,
                    reposition_revision,
                    need_config_emit,
                )
                .unwrap();
                assert!(cfg.visible);
                assert!(cfg.config_seq > hide_seq);
                confirm_config_emitted(&mut st, rev, true);
            }
            other => panic!("expected ShowAndUpdate, got {other:?}"),
        }

        // 6. 游戏退出：再次隐藏
        assert!(matches!(
            plan_reconcile_step(
                &mut st,
                true,
                Some(true),
                OverlayAnchor::NoGameWindow(work),
                1.0,
                true,
                false,
                false,
            ),
            ReconcileAction::Hide {
                due_to_game_state: true,
                ..
            }
        ));
    }

    #[test]
    fn sync_session_resets_seq_on_remount_and_rejects_old_session_in_flight() {
        let mut st = OverlayState::default();

        assert!(apply_synced_options(
            &mut st,
            FishingOverlayOptions {
                enabled: true,
                visible: true,
                preview: true,
                sync_session: Some(1),
                sync_seq: Some(30),
                ..Default::default()
            },
        ));

        assert!(apply_synced_options(
            &mut st,
            FishingOverlayOptions {
                enabled: false,
                visible: false,
                preview: false,
                sync_session: Some(2),
                sync_seq: Some(1),
                ..Default::default()
            },
        ));
        assert!(!st.options.enabled);
        assert!(!st.options.preview);

        assert!(!apply_synced_options(
            &mut st,
            FishingOverlayOptions {
                enabled: true,
                visible: true,
                preview: true,
                sync_session: Some(1),
                sync_seq: Some(31),
                ..Default::default()
            },
        ));
        assert!(!st.options.enabled);

        assert!(!apply_synced_options(
            &mut st,
            FishingOverlayOptions {
                enabled: true,
                visible: true,
                sync_session: Some(2),
                sync_seq: Some(0),
                ..Default::default()
            },
        ));
        assert!(!st.options.enabled);
    }

    #[test]
    fn drag_finish_decision_isolates_preview_and_discards_cross_state_drags() {
        let game = test_rect();
        let work = work_rect();

        let preview_opts = FishingOverlayOptions {
            enabled: true,
            visible: true,
            preview: true,
            ..Default::default()
        };
        let preview_kind =
            classify_drag_start(&preview_opts, OverlayAnchor::NoGameWindow(work)).unwrap();
        assert_eq!(preview_kind, DragKind::DesktopPreview);
        assert_eq!(
            decide_drag_finish(
                Some(ActiveDragSession {
                    kind: preview_kind,
                    generation: 5,
                }),
                5,
                true,
                OverlayAnchor::GameActive(game),
            ),
            DragFinishOutcome::StoreTransientPreview
        );

        let game_opts = FishingOverlayOptions {
            enabled: true,
            visible: true,
            preview: false,
            ..Default::default()
        };
        let game_kind = classify_drag_start(&game_opts, OverlayAnchor::GameActive(game)).unwrap();
        assert_eq!(game_kind, DragKind::GameWindow);
        assert_eq!(
            decide_drag_finish(
                Some(ActiveDragSession {
                    kind: game_kind,
                    generation: 7,
                }),
                7,
                false,
                OverlayAnchor::NoGameWindow(work),
            ),
            DragFinishOutcome::Discard
        );
        assert_eq!(
            decide_drag_finish(
                Some(ActiveDragSession {
                    kind: game_kind,
                    generation: 7,
                }),
                7,
                false,
                OverlayAnchor::GameMinimized(work),
            ),
            DragFinishOutcome::Discard
        );
        assert_eq!(
            decide_drag_finish(
                Some(ActiveDragSession {
                    kind: game_kind,
                    generation: 7,
                }),
                7,
                false,
                OverlayAnchor::GameActive(game),
            ),
            DragFinishOutcome::PersistGameOffset
        );
        assert_eq!(
            decide_drag_finish(
                Some(ActiveDragSession {
                    kind: DragKind::DesktopPreview,
                    generation: 5,
                }),
                6,
                false,
                OverlayAnchor::GameActive(game),
            ),
            DragFinishOutcome::Discard
        );
    }

    #[test]
    fn create_failure_applies_bounded_backoff_and_prevents_busy_retry_loop() {
        let mut st = OverlayState::default();
        let work = work_rect();

        assert!(apply_synced_options(
            &mut st,
            FishingOverlayOptions {
                enabled: true,
                visible: true,
                preview: true,
                sync_session: Some(1),
                sync_seq: Some(1),
                ..Default::default()
            },
        ));
        assert!(st.wakeup_requested);

        assert!(matches!(
            plan_reconcile_step(
                &mut st,
                false,
                None,
                OverlayAnchor::NoGameWindow(work),
                1.0,
                true,
                false,
                false,
            ),
            ReconcileAction::Create { .. }
        ));
        assert!(!st.wakeup_requested);

        let t0 = Instant::now();
        assert_eq!(record_create_failure(&mut st, t0), Duration::from_millis(250));
        assert_eq!(
            plan_reconcile_step(
                &mut st,
                false,
                None,
                OverlayAnchor::NoGameWindow(work),
                1.0,
                true,
                false,
                true,
            ),
            ReconcileAction::None
        );
        assert!(!st.wakeup_requested);

        assert_eq!(record_create_failure(&mut st, t0), Duration::from_millis(500));
        assert_eq!(record_create_failure(&mut st, t0), Duration::from_millis(1000));
        assert_eq!(record_create_failure(&mut st, t0), Duration::from_millis(2000));
        assert_eq!(record_create_failure(&mut st, t0), Duration::from_millis(4000));
        assert_eq!(record_create_failure(&mut st, t0), Duration::from_millis(5000));
        assert_eq!(record_create_failure(&mut st, t0), Duration::from_millis(5000));
    }

    #[test]
    fn preview_reset_nonce_clears_transient_preview_offset_even_when_position_unchanged() {
        let mut st = OverlayState::default();
        assert!(apply_synced_options(
            &mut st,
            FishingOverlayOptions {
                enabled: true,
                visible: true,
                position: "top-right".into(),
                preview: true,
                preview_reset_nonce: Some(0),
                sync_session: Some(1),
                sync_seq: Some(1),
                ..Default::default()
            },
        ));
        st.preview_custom_pos = Some((300.0, 400.0));

        assert!(apply_synced_options(
            &mut st,
            FishingOverlayOptions {
                enabled: true,
                visible: true,
                position: "top-right".into(),
                preview: true,
                preview_reset_nonce: Some(1),
                sync_session: Some(1),
                sync_seq: Some(2),
                ..Default::default()
            },
        ));
        assert_eq!(st.preview_custom_pos, None);
    }
}
