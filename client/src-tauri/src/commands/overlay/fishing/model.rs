//! Only this module owns the state lock. Native calls and event delivery run outside it.
use super::super::{
    build_layout_event, compute_anchor_position, rects_overlap, sanitize_scale, OrbAlign,
    OverlayAnchor, OverlayGeometryState, OverlayLayoutEvent, OverlaySizeLimits, ScreenRect,
};
use super::super::{compute_custom_drag_offset, Measurement, ResolvedOverlayGeometry};
use super::{
    default_header_height, FishingOverlayDragResult, FishingOverlayOptions, DEFAULT_POSITION,
};
use std::sync::{Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant};
use DragFinishOutcome::{
    Discard, PersistDesktopPosition, PersistGameOffset, StoreTransientPreview,
};
use DragKind::{DesktopFree as DesktopFreeDrag, DesktopPreview, GameWindow};
use OverlayAnchor::{DesktopFree, GameActive, GameMinimized, GameNotReady, NoGameWindow};
use ReconcileAction::{Create, Destroy, Hide, None as NoAction, ShowAndUpdate, WaitDestroy};

pub(super) const DEFAULT_WIDTH_LOGICAL: f64 = 520.0;
pub(super) const DEFAULT_HEIGHT_LOGICAL: f64 = 40.0;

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

const ISLAND_SIZE_LIMITS: OverlaySizeLimits = OverlaySizeLimits {
    min_css_width: 36.0,
    max_css_width: 1200.0,
    min_css_height: 36.0,
    max_css_height: 1600.0,
    min_header_css_height: 20.0,
    max_header_css_height: 240.0,
};

const TRACKER_POLL_MS: u64 = 55;
const HIDDEN_POLL_MS: u64 = TRACKER_POLL_MS * 4;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DragKind {
    GameWindow,
    DesktopPreview,
    DesktopFree,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct ActiveDragSession {
    kind: DragKind,
    generation: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DragFinishOutcome {
    PersistGameOffset,
    PersistDesktopPosition,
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
    window_id: u64,
    /// 已实际应用到原生窗口的隐藏状态（仅在原生 hide/show 执行成功后提交，且先于事件广播供快照查询读取）
    window_is_hidden: bool,
    hidden_by_game_state: bool,

    destroying_since: Option<Instant>,
    next_coordinator_id: u64,
    coordinator_owner_id: Option<u64>,
    /// 外部输入到达时置 true，协调线程每次循环消费后清零，避免待发配置造成无等待空转
    wakeup_requested: bool,
    cursor_sync_dirty: bool,
    create_failure_count: u32,
    create_retry_after: Option<Instant>,
    preview_custom_pos: Option<(f64, f64)>,
    /// 灵动岛自由拖动/自定义位置确立时的物理像素基准宽度，用于在胶囊/圆点/展开态宽度变化时保持水平中心不变（不原地改写 `options.custom_x`）
    custom_anchor_width_px: Option<f64>,
    preview_anchor_width_px: Option<f64>,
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
            window_id: 0,
            window_is_hidden: true,
            hidden_by_game_state: false,

            destroying_since: None,
            next_coordinator_id: 0,
            coordinator_owner_id: None,
            wakeup_requested: false,
            cursor_sync_dirty: false,
            create_failure_count: 0,
            create_retry_after: None,
            preview_custom_pos: None,
            custom_anchor_width_px: None,
            preview_anchor_width_px: None,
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
    Create,
    Hide {
        generation: u64,
        due_to_game_state: bool,
    },
    ShowAndUpdate {
        generation: u64,
        need_show: bool,
        anti_capture: bool,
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

fn state_pair() -> &'static (Mutex<OverlayState>, Condvar) {
    OVERLAY_STATE.get_or_init(|| (Mutex::new(OverlayState::default()), Condvar::new()))
}

pub(super) struct CoordinatorGuard {
    owner_id: u64,
}

impl CoordinatorGuard {
    fn new(owner_id: u64) -> Self {
        Self { owner_id }
    }

    fn release_locked(&mut self, st: &mut OverlayState) {
        if self.owner_id != 0 {
            st.release(self.owner_id);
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
    if options.preview || options.is_desktop_mode() {
        return true;
    }
    match anchor {
        GameActive(_) | DesktopFree { .. } => true,
        GameMinimized(_) | GameNotReady(_) => false,
        NoGameWindow(_) => !require_game_on_platform,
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

fn classify_drag_start(
    options: &FishingOverlayOptions,
    anchor_state: OverlayAnchor,
) -> Option<DragKind> {
    if !options.enabled || !options.visible {
        return None;
    }
    if options.is_desktop_mode() {
        return Some(DesktopFreeDrag);
    }
    if options.preview {
        return Some(DesktopPreview);
    }
    if matches!(anchor_state, GameActive(_)) {
        Some(GameWindow)
    } else {
        None
    }
}

fn decide_drag_finish(
    session: Option<ActiveDragSession>,
    current_gen: u64,
    current_preview: bool,
    current_desktop_mode: bool,
    end_anchor: OverlayAnchor,
) -> DragFinishOutcome {
    let Some(drag) = session else {
        return Discard;
    };
    if drag.generation != current_gen {
        return Discard;
    }
    match drag.kind {
        DesktopFreeDrag => {
            if current_desktop_mode {
                PersistDesktopPosition
            } else {
                Discard
            }
        }
        GameWindow => {
            if !current_preview && !current_desktop_mode && matches!(end_anchor, GameActive(_)) {
                PersistGameOffset
            } else {
                Discard
            }
        }
        DesktopPreview => {
            if current_preview && !current_desktop_mode {
                StoreTransientPreview
            } else {
                Discard
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn compute_fishing_anchor_position(
    anchor: ScreenRect,
    width_px: i32,
    height_px: i32,
    scale: f64,
    options: &FishingOverlayOptions,
    preview_custom_pos: Option<(f64, f64)>,
    custom_anchor_width_px: Option<f64>,
    preview_anchor_width_px: Option<f64>,
) -> (i32, i32) {
    let is_island = options.ui_mode == "dynamic-island";
    let fallback_pos = if is_island {
        "top-center"
    } else {
        DEFAULT_POSITION
    };
    let safe_scale = sanitize_scale(scale);
    if options.is_desktop_mode() {
        if options.position == "custom" {
            if let (Some(dx), Some(dy)) = (options.desktop_custom_x, options.desktop_custom_y) {
                let compensated_x = if is_island {
                    custom_anchor_width_px
                        .map(|anchor_w| dx + (anchor_w - width_px as f64) / 2.0)
                        .unwrap_or(dx)
                } else {
                    dx
                };
                let max_x = (anchor.right - width_px).max(anchor.left);
                let max_y = (anchor.bottom - height_px).max(anchor.top);
                return (
                    (compensated_x.round() as i32).clamp(anchor.left, max_x),
                    (dy.round() as i32).clamp(anchor.top, max_y),
                );
            }
        }
        return compute_anchor_position(
            anchor,
            width_px,
            height_px,
            safe_scale,
            options.position.as_str(),
            fallback_pos,
            None,
            None,
        );
    }
    if options.preview {
        if let Some((px, py)) = preview_custom_pos {
            let compensated_x = if is_island {
                preview_anchor_width_px
                    .map(|anchor_w| px + (anchor_w - width_px as f64) / (2.0 * safe_scale))
                    .unwrap_or(px)
            } else {
                px
            };
            return compute_anchor_position(
                anchor,
                width_px,
                height_px,
                safe_scale,
                "custom",
                fallback_pos,
                Some(compensated_x),
                Some(py),
            );
        }
    }
    let effective_custom_x = if is_island && options.position == "custom" {
        options.custom_x.map(|cx| {
            custom_anchor_width_px
                .map(|anchor_w| cx + (anchor_w - width_px as f64) / (2.0 * safe_scale))
                .unwrap_or(cx)
        })
    } else {
        options.custom_x
    };
    compute_anchor_position(
        anchor,
        width_px,
        height_px,
        safe_scale,
        options.position.as_str(),
        fallback_pos,
        effective_custom_x,
        options.custom_y,
    )
}

pub(super) fn claim_coordinator() -> Option<CoordinatorGuard> {
    let (lock, cvar) = state_pair();
    let spawned_owner_id = {
        let mut st = lock.lock().unwrap();
        st.claim()
    };
    cvar.notify_one();

    spawned_owner_id.map(CoordinatorGuard::new)
}
impl CoordinatorGuard {
    pub(super) fn should_poll(&self, window_exists: bool, tick: u32) -> bool {
        let (lock, _) = state_pair();
        let st = lock.lock().unwrap();
        st.should_poll(window_exists, tick)
    }
    pub(super) fn plan(
        &self,
        window_exists: bool,
        native_visible: Option<bool>,
        anchor_state: OverlayAnchor,
        scale: f64,
        now: Instant,
    ) -> Plan<'static> {
        let (lock, _) = state_pair();
        let mut st = lock.lock().unwrap();
        Plan {
            state: lock,
            action: st.plan_reconcile_step(
                window_exists,
                native_visible,
                anchor_state,
                scale,
                cfg!(target_os = "windows"),
                now,
            ),
        }
    }
    pub(super) fn next_poll(&mut self, window_exists: bool, now: Instant) -> Option<Poll> {
        let (lock, _) = state_pair();
        let mut st = lock.lock().unwrap();
        if st.should_coordinator_exit(window_exists) {
            self.release_locked(&mut st);
            return None;
        }
        Some(st.poll(window_exists, now))
    }
    pub(super) fn wait(&self, wait_duration: Duration) {
        let (lock, cvar) = state_pair();
        let st = lock.lock().unwrap();
        if st.can_wait() {
            let _ = cvar.wait_timeout(st, wait_duration);
        }
    }
}
pub(super) struct Poll {
    pub can_poll_cursor: bool,
    pub dragging: bool,
    pub locked: bool,
    pub is_dynamic_island: bool,
    pub island_telemetry_active: bool,
    pub island_orb_hit: Option<(i32, i32, OrbAlign)>,
    pub header_px: i32,
    pub cursor_dirty: bool,
    pub wait_duration: Duration,
}
pub(super) fn create_failed(now: Instant) -> Duration {
    let (lock, _) = state_pair();
    let mut st = lock.lock().unwrap();
    st.record_create_failure(now)
}

#[derive(Clone, Copy)]
pub(super) struct WindowId(u64);

impl OverlayState {
    fn release(&mut self, owner_id: u64) {
        if self.coordinator_owner_id == Some(owner_id) {
            self.coordinator_owner_id = None;
        }
    }

    fn claim(&mut self) -> Option<u64> {
        if self.shutdown || self.coordinator_owner_id.is_some() {
            None
        } else {
            self.next_coordinator_id = self.next_coordinator_id.wrapping_add(1).max(1);
            let id = self.next_coordinator_id;
            self.coordinator_owner_id = Some(id);
            Some(id)
        }
    }

    fn should_poll(&self, window_exists: bool, tick: u32) -> bool {
        // 隐藏/未建窗时本就按 220ms 休眠，每轮直接探测游戏窗口，避免 220ms*4=880ms 双重降频
        self.wakeup_requested
            || self.shutdown
            || self.destroying_since.is_some()
            || !window_exists
            || self.window_is_hidden
            || tick.is_multiple_of(4)
    }

    fn size_limits(&self) -> OverlaySizeLimits {
        if self.options.ui_mode == "dynamic-island" {
            ISLAND_SIZE_LIMITS
        } else {
            FISHING_SIZE_LIMITS
        }
    }

    fn poll(&mut self, window_exists: bool, now: Instant) -> Poll {
        let dirty_cursor = self.cursor_sync_dirty;
        self.cursor_sync_dirty = false;
        let visible_now = window_exists
            && self.options.enabled
            && self.options.visible
            && !self.window_is_hidden
            && self.destroying_since.is_none()
            && !self.shutdown;
        let wait = if visible_now {
            Duration::from_millis(TRACKER_POLL_MS)
        } else if self.destroying_since.is_some() {
            Duration::from_millis(TRACKER_POLL_MS * 2)
        } else if let Some(until) = self.create_retry_after {
            let remaining = until.saturating_duration_since(now);
            remaining.max(Duration::from_millis(HIDDEN_POLL_MS))
        } else {
            Duration::from_millis(HIDDEN_POLL_MS)
        };

        let is_dynamic_island = self.options.ui_mode == "dynamic-island";
        let island_telemetry_active = visible_now && is_dynamic_island;
        let island_orb_hit = if is_dynamic_island
            && self.geometry.has_measured_size
            && self.geometry.resolved.css_width <= 170.0
            && self.geometry.resolved.css_height <= 50.0
        {
            let align = if self.options.preview && self.preview_custom_pos.is_some() {
                OrbAlign::Center
            } else {
                match self.options.position.as_str() {
                    "top-left" | "bottom-left" => OrbAlign::Left,
                    "top-right" | "bottom-right" => OrbAlign::Right,
                    _ => OrbAlign::Center,
                }
            };
            let orb_px = (48.0 * self.geometry.resolved.fit_scale * self.geometry.resolved.pixel_ratio)
                .ceil()
                .max(1.0) as i32;
            Some((orb_px, self.geometry.width_px(), align))
        } else {
            None
        };

        Poll {
            can_poll_cursor: visible_now,
            dragging: self.drag_session.is_some(),
            locked: self.options.click_through_locked,
            is_dynamic_island,
            island_telemetry_active,
            island_orb_hit,
            header_px: self.geometry.header_height_px(),
            cursor_dirty: dirty_cursor,
            wait_duration: wait,
        }
    }

    fn can_wait(&self) -> bool {
        !self.wakeup_requested && !self.shutdown
    }
    fn is_current(&self, generation: u64) -> bool {
        !self.shutdown && self.lifecycle_gen == generation
    }

    fn shutdown(&mut self, now: Instant) {
        self.shutdown = true;
        self.options.enabled = false;
        self.options.visible = false;
        self.options.preview = false;
        self.lifecycle_gen = self.lifecycle_gen.wrapping_add(1);
        self.geometry.reset();
        self.pending_layout_event = None;
        self.drag_session = None;

        self.window_is_hidden = true;
        self.hidden_by_game_state = false;
        self.emitted_visibility = None;

        self.destroying_since = Some(now);
        self.wakeup_requested = true;
        self.create_failure_count = 0;
        self.create_retry_after = None;
        self.preview_custom_pos = None;
        self.custom_anchor_width_px = None;
        self.preview_anchor_width_px = None;
        self.last_anchor = None;
        self.last_placed = None;
    }

    fn needs_coordinator(&self) -> bool {
        self.options.enabled || self.destroying_since.is_some()
    }
    fn may_focus_game(&self) -> bool {
        !self.options.preview && !self.options.is_desktop_mode()
    }
    fn desktop_anchor_request(&self) -> Option<Option<(i32, i32)>> {
        if !self.options.is_desktop_mode() {
            return None;
        }
        let custom_pt = if self.options.position == "custom" {
            self.options
                .desktop_custom_x
                .zip(self.options.desktop_custom_y)
                .map(|(x, y)| (x.round() as i32, y.round() as i32))
        } else {
            None
        };
        Some(custom_pt)
    }
    fn measure(&mut self, measurement: Measurement) -> (ResolvedOverlayGeometry, bool) {
        let header = self.options.header_height;
        let limits = self.size_limits();
        let (resolved, changed) = measurement.apply(&mut self.geometry, limits, header);
        self.options.header_height = resolved.header_css_height;

        // 仅在首次确立基准宽度时记录物理锚定宽；后续宽高切换在定位阶段纯函数补偿，
        // 绝不原地改写 `options.custom_x`/`desktop_custom_x`，免疫周期性配置同步导致的瞬移/漂移。
        if self.options.ui_mode == "dynamic-island" {
            let has_custom_pos = if self.options.is_desktop_mode() {
                self.options.desktop_custom_x.is_some()
            } else {
                self.options.custom_x.is_some()
            };
            if self.options.position == "custom"
                && has_custom_pos
                && self.custom_anchor_width_px.is_none()
            {
                self.custom_anchor_width_px = Some(resolved.width_px as f64);
            }
            if self.preview_custom_pos.is_some() && self.preview_anchor_width_px.is_none() {
                self.preview_anchor_width_px = Some(resolved.width_px as f64);
            }
        }

        self.geometry_revision = self.geometry_revision.wrapping_add(1);
        self.reposition_revision = self.reposition_revision.wrapping_add(1);
        self.wakeup_requested = true;

        (resolved, changed)
    }
    fn begin_drag(&mut self, anchor_state: OverlayAnchor) -> bool {
        if self.shutdown {
            return false;
        }
        if let Some(kind) = classify_drag_start(&self.options, anchor_state) {
            self.drag_session = Some(ActiveDragSession {
                kind,
                generation: self.lifecycle_gen,
            });
            self.cursor_sync_dirty = true;
            self.wakeup_requested = true;

            true
        } else {
            false
        }
    }
    fn cancel_drag(&mut self) {
        self.drag_session = None;
        self.cursor_sync_dirty = true;
        self.wakeup_requested = true;
    }
    fn finish_drag(
        &mut self,
        anchor_state: OverlayAnchor,
        scale: f64,
        (origin_x, origin_y): (i32, i32),
    ) -> (Option<FishingOverlayDragResult>, Option<OverlayLayoutEvent>) {
        let anchor = anchor_state.rect();

        let session = self.drag_session.take();
        self.cursor_sync_dirty = true;
        let limits = self.size_limits();
        let outcome = self.geometry.recompute_for_anchor(limits, anchor, scale);
        let width_px = self.geometry.width_px();
        let height_px = self.geometry.height_px();
        let (cx, cy) =
            compute_custom_drag_offset(anchor, origin_x, origin_y, width_px, height_px, scale);
        self.last_anchor = Some(anchor);
        self.last_placed = Some((origin_x, origin_y));
        self.wakeup_requested = true;
        if outcome.size_changed {
            self.geometry_revision = self.geometry_revision.wrapping_add(1);
        }

        let finish_outcome = decide_drag_finish(
            session,
            self.lifecycle_gen,
            self.options.preview,
            self.options.is_desktop_mode(),
            anchor_state,
        );
        let persist = match finish_outcome {
            PersistGameOffset => {
                self.preview_custom_pos = None;
                self.preview_anchor_width_px = None;
                self.custom_anchor_width_px = Some(width_px as f64);
                self.options.position = "custom".to_string();
                self.options.custom_x = Some(cx);
                self.options.custom_y = Some(cy);
                Some(FishingOverlayDragResult {
                    placement_mode: "game".to_string(),
                    position: "custom".to_string(),
                    custom_x: cx,
                    custom_y: cy,
                })
            }
            PersistDesktopPosition => {
                let max_x = (anchor.right - width_px).max(anchor.left);
                let max_y = (anchor.bottom - height_px).max(anchor.top);
                let clamped_x = origin_x.clamp(anchor.left, max_x) as f64;
                let clamped_y = origin_y.clamp(anchor.top, max_y) as f64;
                self.preview_custom_pos = None;
                self.preview_anchor_width_px = None;
                self.custom_anchor_width_px = Some(width_px as f64);
                self.options.position = "custom".to_string();
                self.options.desktop_custom_x = Some(clamped_x);
                self.options.desktop_custom_y = Some(clamped_y);
                self.last_placed = Some((clamped_x as i32, clamped_y as i32));
                Some(FishingOverlayDragResult {
                    placement_mode: "desktop".to_string(),
                    position: "custom".to_string(),
                    custom_x: clamped_x,
                    custom_y: clamped_y,
                })
            }
            StoreTransientPreview => {
                self.preview_custom_pos = Some((cx, cy));
                self.preview_anchor_width_px = Some(width_px as f64);
                None
            }
            Discard => {
                self.reposition_revision = self.reposition_revision.wrapping_add(1);
                None
            }
        };

        let layout = if self.geometry.has_measured_size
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

        (persist, layout)
    }
    fn build_config_snapshot(&self) -> FishingOverlayOptions {
        let effectively_visible = !self.shutdown
            && self.options.enabled
            && self.options.visible
            && !self.window_is_hidden;
        options_with_effective_visibility(&self.options, effectively_visible, self.config_seq)
    }

    fn needs_config_emit(&self, target_visible: bool) -> bool {
        self.emitted_visibility != Some(target_visible)
            || self.emitted_options_revision < self.options_revision
    }

    /// 将前端同步的新配置应用到内存状态；按 `(sync_session, sync_seq)` 丢弃旧会话或乱序请求。
    fn apply_synced_options(&mut self, mut options: FishingOverlayOptions) -> bool {
        if self.shutdown {
            return false;
        }

        match (options.sync_session, options.sync_seq) {
            (Some(session), Some(seq)) => {
                if session < self.last_sync_session {
                    return false;
                }
                if session > self.last_sync_session {
                    self.last_sync_session = session;
                    self.last_sync_seq = Some(seq);
                } else {
                    if self.last_sync_seq.is_some_and(|prev| seq < prev) {
                        return false;
                    }
                    self.last_sync_seq = Some(seq);
                }
            }
            (Some(session), None) => {
                if session < self.last_sync_session {
                    return false;
                }
                if session > self.last_sync_session {
                    self.last_sync_session = session;
                    self.last_sync_seq = None;
                }
            }
            (None, Some(seq)) => {
                if self.last_sync_session > 0 {
                    return false;
                }
                if self.last_sync_seq.is_some_and(|prev| seq < prev) {
                    return false;
                }
                self.last_sync_seq = Some(seq);
            }
            (None, None) => {}
        }

        // 保留前端已实测的抬头高度，防止主窗口周期性配置同步用默认 36px 覆写实测热区。
        if self.geometry.has_measured_size {
            options.header_height = self.geometry.last_request.header_css_height;
        }

        let placement_changed = self.options.placement_mode != options.placement_mode;
        let lifecycle_changed = self.options.enabled != options.enabled
            || self.options.visible != options.visible
            || self.options.preview != options.preview
            || self.options.anti_capture != options.anti_capture
            || placement_changed;
        let position_changed = self.options.position != options.position
            || self.options.custom_x != options.custom_x
            || self.options.custom_y != options.custom_y
            || self.options.desktop_custom_x != options.desktop_custom_x
            || self.options.desktop_custom_y != options.desktop_custom_y
            || placement_changed;
        let preview_reset_changed = options.preview_reset_nonce.is_some()
            && options.preview_reset_nonce != self.last_preview_reset_nonce;

        if preview_reset_changed {
            self.last_preview_reset_nonce = options.preview_reset_nonce;
        }
        if !options.preview || position_changed || preview_reset_changed {
            self.preview_custom_pos = None;
            self.preview_anchor_width_px = None;
        }

        let ui_mode_changed = self.options.ui_mode != options.ui_mode;
        if options.ui_mode != "dynamic-island" || options.position != "custom" {
            self.custom_anchor_width_px = None;
        } else if position_changed || ui_mode_changed {
            self.custom_anchor_width_px = if self.geometry.has_measured_size {
                Some(self.geometry.width_px() as f64)
            } else {
                None
            };
        }
        if ui_mode_changed || self.options.click_through_locked != options.click_through_locked {
            self.cursor_sync_dirty = true;
        }
        if ui_mode_changed {
            self.geometry_revision = self.geometry_revision.wrapping_add(1);
        }

        options.config_seq = self.config_seq;
        self.options = options;

        if lifecycle_changed {
            self.lifecycle_gen = self.lifecycle_gen.wrapping_add(1);
            self.create_failure_count = 0;
            self.create_retry_after = None;
        }
        self.options_revision = self.options_revision.wrapping_add(1);
        self.reposition_revision = self.reposition_revision.wrapping_add(1);
        self.wakeup_requested = true;
        true
    }

    /// 采纳原生可见性，但仅在执行成功后确认显隐和广播。
    fn plan_reconcile_step(
        &mut self,
        window_exists: bool,
        native_visible: Option<bool>,
        anchor_state: OverlayAnchor,
        scale: f64,
        require_game_on_platform: bool,
        now: Instant,
    ) -> ReconcileAction {
        self.wakeup_requested = false;

        if self.shutdown {
            if window_exists && self.destroying_since.is_none() {
                self.destroying_since = Some(now);
                return Destroy;
            }
            return NoAction;
        }

        if let Some(since) = self.destroying_since {
            if !window_exists || now.saturating_duration_since(since) >= DESTROY_WAIT_TIMEOUT {
                self.destroying_since = None;
            } else {
                return WaitDestroy;
            }
        }

        if !self.options.enabled {
            self.drag_session = None;
            self.hidden_by_game_state = false;
            self.preview_custom_pos = None;
            self.custom_anchor_width_px = None;
            self.preview_anchor_width_px = None;
            self.emitted_visibility = None;
            self.create_failure_count = 0;
            self.create_retry_after = None;
            if window_exists {
                self.geometry.reset();
                self.pending_layout_event = None;
                self.last_anchor = None;
                self.last_placed = None;
                self.window_is_hidden = true;

                self.destroying_since = Some(now);
                return Destroy;
            }
            self.window_is_hidden = true;
            return NoAction;
        }

        // 双向自愈：原生查询成功时以真实窗口可见性为准，失败时回退到缓存
        let currently_hidden = if !window_exists {
            true
        } else if let Some(visible) = native_visible {
            !visible
        } else {
            self.window_is_hidden
        };

        if !self.options.visible {
            self.drag_session = None;
            self.hidden_by_game_state = false;
            if window_exists {
                if !currently_hidden || self.needs_config_emit(false) {
                    return Hide {
                        generation: self.lifecycle_gen,
                        due_to_game_state: false,
                    };
                }
                return NoAction;
            }
            self.window_is_hidden = true;
            return NoAction;
        }

        if self.drag_session.is_some() {
            return NoAction;
        }

        let should_display =
            should_display_for_anchor(&self.options, anchor_state, require_game_on_platform);
        if !should_display {
            if window_exists {
                if !currently_hidden || !self.hidden_by_game_state || self.needs_config_emit(false)
                {
                    return Hide {
                        generation: self.lifecycle_gen,
                        due_to_game_state: true,
                    };
                }
                return NoAction;
            }
            self.window_is_hidden = true;
            self.hidden_by_game_state = true;
            return NoAction;
        }

        let anchor = anchor_state.rect();
        let limits = self.size_limits();
        let outcome = self.geometry.recompute_for_anchor(limits, anchor, scale);
        // Keep resize and layout pending even when overlap or creation defers display.
        if outcome.size_changed {
            self.geometry_revision = self.geometry_revision.wrapping_add(1);
        }
        if self.geometry.has_measured_size
            && (outcome.size_changed || outcome.fit_scale_changed || outcome.scale_factor_changed)
        {
            let prev_resync = self
                .pending_layout_event
                .as_ref()
                .is_some_and(|prev| prev.resync_requested);
            self.pending_layout_event = Some(build_layout_event(
                outcome.resolved,
                scale,
                outcome.scale_factor_changed || prev_resync,
            ));
        }

        let width_px = self.geometry.width_px();
        let height_px = self.geometry.height_px();
        let pos = compute_fishing_anchor_position(
            anchor,
            width_px,
            height_px,
            scale,
            &self.options,
            self.preview_custom_pos,
            self.custom_anchor_width_px,
            self.preview_anchor_width_px,
        );

        // 电脑桌面放置模式下：若目标位置与处于前台的游戏画面重叠（例如单屏全屏游戏），自动避让隐藏，
        // 做到不显示在游戏画面上；副屏或窗口化游戏外部区域、以及游戏最小化/切后台时保持桌面可见。
        if let DesktopFree {
            game_foreground_rect: Some(game_rect),
            ..
        } = anchor_state
        {
            if !self.options.preview {
                let overlay_rect = ScreenRect {
                    left: pos.0,
                    top: pos.1,
                    right: pos.0 + width_px,
                    bottom: pos.1 + height_px,
                };
                if rects_overlap(game_rect, overlay_rect) {
                    if window_exists {
                        if !currently_hidden
                            || !self.hidden_by_game_state
                            || self.needs_config_emit(false)
                        {
                            return Hide {
                                generation: self.lifecycle_gen,
                                due_to_game_state: true,
                            };
                        }
                        return NoAction;
                    }
                    self.window_is_hidden = true;
                    self.hidden_by_game_state = true;
                    return NoAction;
                }
            }
        }

        if !window_exists {
            if self.create_retry_after.is_some_and(|until| now < until) {
                return NoAction;
            }
            return Create;
        }

        let need_show = currently_hidden || self.hidden_by_game_state;
        let geometry_revision = self.geometry_revision;
        let reposition_revision = self.reposition_revision;
        let pending_resize = self.applied_geometry_revision < geometry_revision;
        let pending_reposition = self.applied_reposition_revision < reposition_revision;

        let moved = pending_reposition
            || need_show
            || outcome.size_changed
            || pending_resize
            || self.last_anchor != Some(anchor)
            || self.last_placed != Some(pos);

        let resize = if outcome.size_changed || pending_resize {
            Some((outcome.resolved.width_px, outcome.resolved.height_px))
        } else {
            None
        };

        let layout_event = self.pending_layout_event.clone();

        let need_config_emit = need_show || self.needs_config_emit(true);

        ShowAndUpdate {
            generation: self.lifecycle_gen,
            need_show,
            anti_capture: self.options.anti_capture,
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
        &mut self,
        generation: u64,
        due_to_game_state: bool,
    ) -> Option<(FishingOverlayOptions, u64)> {
        if !self.is_current(generation) {
            return None;
        }
        self.window_is_hidden = true;
        self.hidden_by_game_state = due_to_game_state;
        if self.needs_config_emit(false) {
            self.config_seq = self.config_seq.wrapping_add(1);
            let rev = self.options_revision;
            let cfg = options_with_effective_visibility(&self.options, false, self.config_seq);
            Some((cfg, rev))
        } else {
            None
        }
    }

    /// 原生显示/定位/缩放完成后先提交快照与已确认修订号，再由调用方在锁外广播事件。
    fn commit_show_and_prepare_emit(
        &mut self,
        generation: u64,
        anchor: ScreenRect,
        placed: Option<(i32, i32)>,
        geometry_revision: u64,
        reposition_revision: u64,
        force_emit: bool,
    ) -> Option<(FishingOverlayOptions, u64)> {
        if !self.is_current(generation) {
            return None;
        }
        self.window_is_hidden = false;
        self.hidden_by_game_state = false;
        self.applied_geometry_revision = self.applied_geometry_revision.max(geometry_revision);
        self.applied_reposition_revision =
            self.applied_reposition_revision.max(reposition_revision);
        self.last_anchor = Some(anchor);
        if let Some(pos) = placed {
            self.last_placed = Some(pos);
        }
        if force_emit || self.needs_config_emit(true) {
            self.config_seq = self.config_seq.wrapping_add(1);
            let rev = self.options_revision;
            let cfg = options_with_effective_visibility(&self.options, true, self.config_seq);
            Some((cfg, rev))
        } else {
            None
        }
    }

    /// 仅在 `window.emit("fishing-overlay-layout", ...)` 成功后清除对应的待发布局事件（新事件不被旧确认清掉）。
    fn confirm_layout_emitted(&mut self, emitted: &OverlayLayoutEvent) {
        if self.pending_layout_event.as_ref() == Some(emitted) {
            self.pending_layout_event = None;
        }
    }

    /// 仅在 `window.emit("fishing-overlay-config", ...)` 实际返回 `Ok(())` 后确认已广播修订号与可见性。
    fn confirm_config_emitted(&mut self, emitted_revision: u64, emitted_visible: bool) {
        if self.shutdown {
            return;
        }
        self.emitted_options_revision = self.emitted_options_revision.max(emitted_revision);
        self.emitted_visibility = Some(emitted_visible);
    }

    fn record_create_failure(&mut self, now: Instant) -> Duration {
        self.create_failure_count = self.create_failure_count.saturating_add(1);
        let backoff = next_create_backoff(self.create_failure_count);
        self.create_retry_after = Some(now + backoff);
        backoff
    }

    fn should_coordinator_exit(&self, window_exists: bool) -> bool {
        if self.shutdown {
            return !window_exists || self.destroying_since.is_some();
        }
        if self.wakeup_requested || self.destroying_since.is_some() {
            return false;
        }
        if !self.options.enabled {
            return !window_exists;
        }
        if !self.options.visible {
            return !window_exists || (self.window_is_hidden && !self.needs_config_emit(false));
        }
        false
    }

    fn created(&mut self) -> Option<WindowId> {
        if self.shutdown {
            return None;
        }
        self.window_id = self.window_id.wrapping_add(1);
        self.lifecycle_gen = self.lifecycle_gen.wrapping_add(1);
        self.drag_session = None;
        self.create_failure_count = 0;
        self.create_retry_after = None;
        self.window_is_hidden = true;
        self.emitted_visibility = None;
        // A fresh native window needs a full placement even if the last size was acknowledged.
        self.geometry_revision = self.geometry_revision.wrapping_add(1);
        self.cursor_sync_dirty = true;
        self.wakeup_requested = true;
        Some(WindowId(self.window_id))
    }
    fn destroyed(&mut self, id: WindowId) {
        if self.window_id != id.0 {
            return;
        }
        self.lifecycle_gen = self.lifecycle_gen.wrapping_add(1);
        self.drag_session = None;
        self.destroying_since = None;
        self.window_is_hidden = true;
        self.emitted_visibility = None;
        self.wakeup_requested = true;
    }
}
pub(super) fn created() -> Option<WindowId> {
    let mut st = state_pair().0.lock().unwrap();
    st.created()
}
pub(super) fn destroyed(id: WindowId) {
    let (lock, cvar) = state_pair();
    if let Ok(mut st) = lock.lock() {
        st.destroyed(id);
    }
    cvar.notify_all();
}
pub(super) fn shutdown() {
    let (lock, cvar) = state_pair();
    {
        let mut st = lock.lock().unwrap();
        st.shutdown(Instant::now());
    }
    cvar.notify_all();
}
pub(super) fn sync(options: FishingOverlayOptions) -> Option<bool> {
    let (lock, cvar) = state_pair();
    let mut st = lock.lock().unwrap();
    if !st.apply_synced_options(options) {
        return None;
    }
    let need = st.needs_coordinator();
    cvar.notify_one();
    Some(need)
}
pub(super) fn snapshot() -> FishingOverlayOptions {
    let (lock, _) = state_pair();
    let st = lock.lock().unwrap();
    st.build_config_snapshot()
}
fn update<R>(change: impl FnOnce(&mut OverlayState) -> R) -> R {
    let (lock, cvar) = state_pair();
    let result = change(&mut lock.lock().unwrap());
    cvar.notify_one();
    result
}
pub(super) fn measure(measurement: Measurement) -> (ResolvedOverlayGeometry, bool) {
    update(|st| st.measure(measurement))
}
pub(super) fn begin_drag(anchor_state: OverlayAnchor) -> bool {
    update(|st| st.begin_drag(anchor_state))
}
pub(super) fn cancel_drag() {
    update(|st| st.cancel_drag())
}
pub(super) fn finish_drag(
    anchor_state: OverlayAnchor,
    scale: f64,
    (origin_x, origin_y): (i32, i32),
) -> (Option<FishingOverlayDragResult>, Option<OverlayLayoutEvent>) {
    update(|st| st.finish_drag(anchor_state, scale, (origin_x, origin_y)))
}
pub(super) fn may_focus_game() -> bool {
    state_pair().0.lock().unwrap().may_focus_game()
}
pub(super) fn desktop_anchor_request() -> Option<Option<(i32, i32)>> {
    state_pair().0.lock().unwrap().desktop_anchor_request()
}

/// The executor sees native work only. Keep the revisions that authorize its commit here.
pub(super) struct Plan<'a> {
    state: &'a Mutex<OverlayState>,
    action: ReconcileAction,
}

pub(super) enum Effect {
    Idle,
    Create,
    Destroy,
    Hide,
    Place {
        show: bool,
        anti_capture: bool,
        resize: Option<(u32, u32)>,
        position: Option<(i32, i32)>,
    },
}

impl Plan<'_> {
    pub(super) fn effect(&self) -> Effect {
        use Effect::{
            Create as CreateWindow, Destroy as DestroyWindow, Hide as HideWindow, Idle, Place,
        };
        match self.action {
            NoAction | WaitDestroy => Idle,
            Create => CreateWindow,
            Destroy => DestroyWindow,
            Hide { .. } => HideWindow,
            ShowAndUpdate {
                need_show,
                anti_capture,
                resize,
                position,
                ..
            } => Place {
                show: need_show,
                anti_capture,
                resize,
                position,
            },
        }
    }
    pub(super) fn is_current(&self) -> bool {
        match self.action {
            Hide { generation, .. } | ShowAndUpdate { generation, .. } => {
                self.state.lock().unwrap().is_current(generation)
            }
            _ => false,
        }
    }
    /// Commit native success before broadcasting. A callback may invalidate the window during either emit.
    pub(super) fn complete(
        self,
        send_layout: impl FnOnce(&OverlayLayoutEvent) -> bool,
        send_config: impl FnOnce(&FishingOverlayOptions) -> bool,
    ) {
        let lock = self.state;
        let (generation, layout, config) = {
            let mut state = lock.lock().unwrap();
            match self.action {
                Hide {
                    generation,
                    due_to_game_state,
                } => (
                    generation,
                    None,
                    state.commit_hide_and_prepare_emit(generation, due_to_game_state),
                ),
                ShowAndUpdate {
                    generation,
                    anchor,
                    position,
                    geometry_revision,
                    reposition_revision,
                    layout_event,
                    need_config_emit,
                    ..
                } if state.is_current(generation) => (
                    generation,
                    layout_event,
                    state.commit_show_and_prepare_emit(
                        generation,
                        anchor,
                        position,
                        geometry_revision,
                        reposition_revision,
                        need_config_emit,
                    ),
                ),
                _ => return,
            }
        };
        if let Some(event) = layout {
            if send_layout(&event) {
                let mut state = lock.lock().unwrap();
                if state.is_current(generation) {
                    state.confirm_layout_emitted(&event);
                }
            }
        }
        if let Some((cfg, rev)) = config {
            let current = lock.lock().unwrap().is_current(generation);
            if current && send_config(&cfg) {
                let mut state = lock.lock().unwrap();
                if state.is_current(generation) {
                    state.confirm_config_emitted(rev, cfg.visible);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests;
