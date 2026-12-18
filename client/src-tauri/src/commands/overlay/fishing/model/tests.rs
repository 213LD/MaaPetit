use super::super::super::OverlayGeometryRequest;
use super::*;
use Effect::Place;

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
        compute_fishing_anchor_position(anchor, 400, 200, 1.0, &opts, None, None, None),
        (968, 62)
    );

    opts.position = "top-left".into();
    assert_eq!(
        compute_fishing_anchor_position(anchor, 400, 200, 1.0, &opts, None, None, None),
        (112, 62)
    );

    opts.position = "bottom-right".into();
    assert_eq!(
        compute_fishing_anchor_position(anchor, 400, 200, 1.0, &opts, None, None, None),
        (968, 558)
    );

    opts.position = "bottom-left".into();
    assert_eq!(
        compute_fishing_anchor_position(anchor, 400, 200, 1.0, &opts, None, None, None),
        (112, 558)
    );

    opts.position = "top-center".into();
    assert_eq!(
        compute_fishing_anchor_position(anchor, 400, 200, 1.0, &opts, None, None, None),
        (540, 62)
    );

    opts.position = "bottom-center".into();
    assert_eq!(
        compute_fishing_anchor_position(anchor, 400, 200, 1.0, &opts, None, None, None),
        (540, 558)
    );

    opts.position = "custom".into();
    opts.custom_x = Some(2000.0);
    opts.custom_y = Some(-50.0);
    assert_eq!(
        compute_fishing_anchor_position(anchor, 400, 200, 1.0, &opts, None, None, None),
        (980, 50)
    );

    opts.preview = true;
    assert_eq!(
        compute_fishing_anchor_position(
            anchor,
            400,
            200,
            1.0,
            &opts,
            Some((20.0, 30.0)),
            None,
            None
        ),
        (120, 80)
    );
    opts.preview = false;
    assert_eq!(
        compute_fishing_anchor_position(
            anchor,
            400,
            200,
            1.0,
            &opts,
            Some((20.0, 30.0)),
            None,
            None
        ),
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

    assert!(st.apply_synced_options(FishingOverlayOptions {
        enabled: true,
        visible: true,
        header_height: 36.0,
        sync_session: Some(1),
        sync_seq: Some(1),
        ..Default::default()
    },));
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

    assert!(should_display_for_anchor(&opts, GameActive(rect), true));
    assert!(!should_display_for_anchor(&opts, GameMinimized(rect), true));
    assert!(!should_display_for_anchor(&opts, GameNotReady(rect), true));
    assert!(!should_display_for_anchor(&opts, NoGameWindow(rect), true));

    let preview_opts = FishingOverlayOptions {
        preview: true,
        ..opts.clone()
    };
    assert!(should_display_for_anchor(
        &preview_opts,
        NoGameWindow(rect),
        true
    ));
    assert!(should_display_for_anchor(
        &preview_opts,
        GameMinimized(rect),
        true
    ));
    assert!(should_display_for_anchor(
        &preview_opts,
        GameNotReady(rect),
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
    assert!(st.apply_synced_options(FishingOverlayOptions {
        enabled: true,
        visible: true,
        opacity: 0.8,
        sync_session: Some(1),
        sync_seq: Some(1),
        ..Default::default()
    },));

    st.window_is_hidden = false;
    let gen_a = st.lifecycle_gen;

    let (geom_rev, repo_rev) = match st.plan_reconcile_step(
        true,
        Some(true),
        GameActive(game),
        1.0,
        true,
        Instant::now(),
    ) {
        ShowAndUpdate {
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
    let (cfg_a, rev_a) = st
        .commit_show_and_prepare_emit(gen_a, game, None, geom_rev, repo_rev, true)
        .unwrap();
    assert_eq!(cfg_a.opacity, 0.8);

    // 3. 模拟锁外广播配置 A 期间收到同代次配置 B（opacity=0.9）
    assert!(st.apply_synced_options(FishingOverlayOptions {
        enabled: true,
        visible: true,
        opacity: 0.9,
        sync_session: Some(1),
        sync_seq: Some(2),
        ..Default::default()
    },));
    assert_eq!(st.lifecycle_gen, gen_a);
    assert!(st.options_revision > rev_a);

    // 4. 配置 A 广播完成并确认 rev_a：因为 emitted_options_revision == rev_a < options_revision，下一轮必须继续广播配置 B
    st.confirm_config_emitted(rev_a, true);
    match st.plan_reconcile_step(
        true,
        Some(true),
        GameActive(game),
        1.0,
        true,
        Instant::now(),
    ) {
        ShowAndUpdate {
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

    assert!(st.apply_synced_options(FishingOverlayOptions {
        enabled: true,
        visible: true,
        preview: false,
        sync_session: Some(1),
        sync_seq: Some(1),
        ..Default::default()
    },));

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
    let (planned_resize, planned_layout) = match st.plan_reconcile_step(
        true,
        Some(true),
        GameActive(tiny_game),
        1.25,
        true,
        Instant::now(),
    ) {
        ShowAndUpdate {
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
    assert!(st.apply_synced_options(FishingOverlayOptions {
        enabled: true,
        visible: true,
        preview: true,
        sync_session: Some(1),
        sync_seq: Some(2),
        ..Default::default()
    },));

    // 2. 下一轮面对同一个缩小后的游戏客户区，即使 geometry.resolved 未再变化，也必须继续给出 resize 与 layout_event
    match st.plan_reconcile_step(
        true,
        Some(true),
        GameActive(tiny_game),
        1.25,
        true,
        Instant::now(),
    ) {
        ShowAndUpdate {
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
            st.commit_show_and_prepare_emit(
                generation,
                anchor,
                position,
                geometry_revision,
                reposition_revision,
                false,
            );
            st.confirm_layout_emitted(&evt);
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

    assert!(st.apply_synced_options(FishingOverlayOptions {
        enabled: true,
        visible: true,
        sync_session: Some(1),
        sync_seq: Some(1),
        ..Default::default()
    },));

    st.window_is_hidden = true;

    // 规划 ShowAndUpdate 消费掉 wakeup_requested；若 show_no_activate 返回 false 则不提交且不置 wakeup_requested
    assert!(matches!(
        st.plan_reconcile_step(
            true,
            Some(false),
            GameActive(game),
            1.0,
            true,
            Instant::now(),
        ),
        ShowAndUpdate {
            need_show: true,
            ..
        }
    ));
    assert!(!st.wakeup_requested);
    assert!(st.window_is_hidden);
}

#[test]
fn concurrent_measurement_during_show_is_not_cleared_by_old_commit() {
    let mut st = OverlayState::default();
    let game = test_rect();

    assert!(st.apply_synced_options(FishingOverlayOptions {
        enabled: true,
        visible: true,
        sync_session: Some(1),
        sync_seq: Some(1),
        ..Default::default()
    },));

    st.window_is_hidden = false;
    let gen = st.lifecycle_gen;

    // 1. 规划旧尺寸动作（geometry_revision = 0）
    let (old_geom_rev, old_repo_rev) = match st.plan_reconcile_step(
        true,
        Some(true),
        GameActive(game),
        1.0,
        true,
        Instant::now(),
    ) {
        ShowAndUpdate {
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
    st.commit_show_and_prepare_emit(gen, game, None, old_geom_rev, old_repo_rev, false);
    assert!(st.applied_geometry_revision < st.geometry_revision);

    // 4. 下一轮即使 geometry.resolved 已经是新尺寸（outcome.size_changed=false），也必须产生 resize
    match st.plan_reconcile_step(
        true,
        Some(true),
        GameActive(game),
        1.0,
        true,
        Instant::now(),
    ) {
        ShowAndUpdate { resize, .. } => {
            assert_eq!(resize, Some((548, 520)));
        }
        other => panic!("expected ShowAndUpdate with resize, got {other:?}"),
    }
}

#[test]
fn commit_before_emit_guarantees_snapshot_sees_effective_state_and_seq_even_if_event_missed() {
    let mut st = OverlayState::default();
    let game = test_rect();

    assert!(st.apply_synced_options(FishingOverlayOptions {
        enabled: true,
        visible: true,
        sync_session: Some(1),
        sync_seq: Some(1),
        ..Default::default()
    },));

    st.window_is_hidden = true;
    let gen = st.lifecycle_gen;

    // 1. 原生 show 成功后先调用 commit_show_and_prepare_emit（尚未调用 window.emit）
    let (emitted_cfg, rev) = st
        .commit_show_and_prepare_emit(gen, game, Some((10, 20)), 0, 1, true)
        .unwrap();
    assert!(emitted_cfg.visible);
    assert!(emitted_cfg.config_seq >= 1);

    // 2. 即使前端错过事件、紧接着读取 get_fishing_overlay_config 快照，也必然看到一致的 visible 与序号
    let snapshot = st.build_config_snapshot();
    assert!(snapshot.visible);
    assert_eq!(snapshot.config_seq, emitted_cfg.config_seq);

    // 3. 若广播失败（不调用 confirm_config_emitted），仍保持待重试；广播成功后才确认
    assert!(st.needs_config_emit(true));
    st.confirm_config_emitted(rev, true);
    assert!(!st.needs_config_emit(true));
}

#[test]
fn bidirectional_native_visibility_heals_stuck_visible_window_when_cache_says_hidden() {
    let mut st = OverlayState::default();
    let work = work_rect();

    assert!(st.apply_synced_options(FishingOverlayOptions {
        enabled: true,
        visible: true,
        sync_session: Some(1),
        sync_seq: Some(1),
        ..Default::default()
    },));
    // 内存缓存误以为已隐藏且已广播，但原生窗口实际仍可见（native_visible = Some(true)）

    st.window_is_hidden = true;
    st.hidden_by_game_state = true;
    st.emitted_visibility = Some(false);
    st.emitted_options_revision = st.options_revision;

    assert!(matches!(
        st.plan_reconcile_step(
            true,
            Some(true),
            GameMinimized(work),
            1.0,
            true,
            Instant::now(),
        ),
        Hide {
            due_to_game_state: true,
            ..
        }
    ));
}

#[test]
fn wait_destroy_blocks_recreate_until_destroyed_or_timeout() {
    let mut st = OverlayState::default();
    let work = work_rect();

    assert!(st.apply_synced_options(FishingOverlayOptions {
        enabled: false,
        visible: false,
        sync_session: Some(1),
        sync_seq: Some(1),
        ..Default::default()
    },));
    assert_eq!(
        st.plan_reconcile_step(
            true,
            Some(true),
            NoGameWindow(work),
            1.0,
            true,
            Instant::now(),
        ),
        Destroy
    );

    // 异步销毁中重新开启预览：旧窗口仍在，必须 WaitDestroy
    assert!(st.apply_synced_options(FishingOverlayOptions {
        enabled: true,
        visible: true,
        preview: true,
        sync_session: Some(1),
        sync_seq: Some(2),
        ..Default::default()
    },));
    assert_eq!(
        st.plan_reconcile_step(
            true,
            Some(false),
            NoGameWindow(work),
            1.0,
            true,
            Instant::now(),
        ),
        WaitDestroy
    );

    // 收到 Destroyed（window_exists=false）后立即建窗
    assert!(matches!(
        st.plan_reconcile_step(false, None, NoGameWindow(work), 1.0, true, Instant::now(),),
        Create
    ));

    // 2s 超时兜底分支：即使 window_exists 仍为 true，超时后也能解除 WaitDestroy
    let now = Instant::now();
    st.destroying_since = Some(now);
    assert!(matches!(
        st.plan_reconcile_step(
            true,
            Some(false),
            NoGameWindow(work),
            1.0,
            true,
            now + DESTROY_WAIT_TIMEOUT,
        ),
        ShowAndUpdate {
            need_show: true,
            ..
        }
    ));
    assert!(st.destroying_since.is_none());
}

#[test]
fn cancelled_show_does_not_mark_window_visible_and_retries_show_next_round() {
    let mut st = OverlayState::default();
    let game = test_rect();

    assert!(st.apply_synced_options(FishingOverlayOptions {
        enabled: true,
        visible: true,
        preview: false,
        sync_session: Some(1),
        sync_seq: Some(1),
        ..Default::default()
    },));

    st.window_is_hidden = true;
    st.hidden_by_game_state = true;

    let first_gen = match st.plan_reconcile_step(
        true,
        Some(false),
        GameActive(game),
        1.0,
        true,
        Instant::now(),
    ) {
        ShowAndUpdate {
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

    assert!(st.apply_synced_options(FishingOverlayOptions {
        enabled: true,
        visible: true,
        preview: true,
        sync_session: Some(1),
        sync_seq: Some(2),
        ..Default::default()
    },));
    assert_ne!(st.lifecycle_gen, first_gen);
    assert!(st
        .commit_show_and_prepare_emit(first_gen, game, Some((10, 10)), 0, 1, true)
        .is_none());
    assert!(st.window_is_hidden);

    match st.plan_reconcile_step(
        true,
        Some(false),
        GameActive(game),
        1.0,
        true,
        Instant::now(),
    ) {
        ShowAndUpdate {
            generation,
            need_show,
            geometry_revision,
            reposition_revision,
            ..
        } => {
            assert_eq!(generation, st.lifecycle_gen);
            assert!(need_show);
            let (cfg, rev) = st
                .commit_show_and_prepare_emit(
                    generation,
                    game,
                    Some((10, 10)),
                    geometry_revision,
                    reposition_revision,
                    true,
                )
                .expect("must prepare visible=true config");
            assert!(cfg.visible);
            st.confirm_config_emitted(rev, true);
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

    assert!(st.apply_synced_options(FishingOverlayOptions {
        enabled: true,
        visible: true,
        preview: false,
        sync_session: Some(1),
        sync_seq: Some(1),
        ..Default::default()
    },));

    // 1. 游戏未启动：不建窗
    assert_eq!(
        st.plan_reconcile_step(false, None, NoGameWindow(work), 1.0, true, Instant::now(),),
        NoAction
    );
    assert!(st.hidden_by_game_state);

    // 2. 游戏窗口出现但客户区尚未就绪：仍不建窗
    assert_eq!(
        st.plan_reconcile_step(false, None, GameNotReady(work), 1.0, true, Instant::now(),),
        NoAction
    );

    // 3. 游戏窗口就绪：按需建窗
    assert!(matches!(
        st.plan_reconcile_step(false, None, GameActive(game), 1.0, true, Instant::now(),),
        Create
    ));

    st.window_is_hidden = false;
    st.hidden_by_game_state = false;
    st.emitted_visibility = Some(true);
    st.emitted_options_revision = st.options_revision;

    // 4. 游戏最小化：隐藏、先提交后广播，确认后不再重复 Hide
    let hide_seq = match st.plan_reconcile_step(
        true,
        Some(true),
        GameMinimized(work),
        1.0,
        true,
        Instant::now(),
    ) {
        Hide {
            generation,
            due_to_game_state,
        } => {
            assert!(due_to_game_state);
            let (cfg, rev) = st
                .commit_hide_and_prepare_emit(generation, due_to_game_state)
                .unwrap();
            assert!(!cfg.visible);
            st.confirm_config_emitted(rev, false);
            cfg.config_seq
        }
        other => panic!("expected Hide, got {other:?}"),
    };
    assert_eq!(
        st.plan_reconcile_step(
            true,
            Some(false),
            GameMinimized(work),
            1.0,
            true,
            Instant::now(),
        ),
        NoAction
    );

    // 5. 游戏恢复：重新显示并携带更高 config_seq
    match st.plan_reconcile_step(
        true,
        Some(false),
        GameActive(game),
        1.0,
        true,
        Instant::now(),
    ) {
        ShowAndUpdate {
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
            let (cfg, rev) = st
                .commit_show_and_prepare_emit(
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
            st.confirm_config_emitted(rev, true);
        }
        other => panic!("expected ShowAndUpdate, got {other:?}"),
    }

    // 6. 游戏退出：再次隐藏
    assert!(matches!(
        st.plan_reconcile_step(
            true,
            Some(true),
            NoGameWindow(work),
            1.0,
            true,
            Instant::now(),
        ),
        Hide {
            due_to_game_state: true,
            ..
        }
    ));
}

#[test]
fn sync_session_resets_seq_on_remount_and_rejects_old_session_in_flight() {
    let mut st = OverlayState::default();

    assert!(st.apply_synced_options(FishingOverlayOptions {
        enabled: true,
        visible: true,
        preview: true,
        sync_session: Some(1),
        sync_seq: Some(30),
        ..Default::default()
    },));

    assert!(st.apply_synced_options(FishingOverlayOptions {
        enabled: false,
        visible: false,
        preview: false,
        sync_session: Some(2),
        sync_seq: Some(1),
        ..Default::default()
    },));
    assert!(!st.options.enabled);
    assert!(!st.options.preview);

    assert!(!st.apply_synced_options(FishingOverlayOptions {
        enabled: true,
        visible: true,
        preview: true,
        sync_session: Some(1),
        sync_seq: Some(31),
        ..Default::default()
    },));
    assert!(!st.options.enabled);

    assert!(!st.apply_synced_options(FishingOverlayOptions {
        enabled: true,
        visible: true,
        sync_session: Some(2),
        sync_seq: Some(0),
        ..Default::default()
    },));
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
    let preview_kind = classify_drag_start(&preview_opts, NoGameWindow(work)).unwrap();
    assert_eq!(preview_kind, DesktopPreview);
    assert_eq!(
        decide_drag_finish(
            Some(ActiveDragSession {
                kind: preview_kind,
                generation: 5,
            }),
            5,
            true,
            false,
            GameActive(game),
        ),
        StoreTransientPreview
    );

    let game_opts = FishingOverlayOptions {
        enabled: true,
        visible: true,
        preview: false,
        ..Default::default()
    };
    let game_kind = classify_drag_start(&game_opts, GameActive(game)).unwrap();
    assert_eq!(game_kind, GameWindow);
    assert_eq!(
        decide_drag_finish(
            Some(ActiveDragSession {
                kind: game_kind,
                generation: 7,
            }),
            7,
            false,
            false,
            NoGameWindow(work),
        ),
        Discard
    );
    assert_eq!(
        decide_drag_finish(
            Some(ActiveDragSession {
                kind: game_kind,
                generation: 7,
            }),
            7,
            false,
            false,
            GameMinimized(work),
        ),
        Discard
    );
    assert_eq!(
        decide_drag_finish(
            Some(ActiveDragSession {
                kind: game_kind,
                generation: 7,
            }),
            7,
            false,
            false,
            GameActive(game),
        ),
        PersistGameOffset
    );
    assert_eq!(
        decide_drag_finish(
            Some(ActiveDragSession {
                kind: DesktopPreview,
                generation: 5,
            }),
            6,
            false,
            false,
            GameActive(game),
        ),
        Discard
    );
}

#[test]
fn create_failure_applies_bounded_backoff_and_prevents_busy_retry_loop() {
    let mut st = OverlayState::default();
    let work = work_rect();

    assert!(st.apply_synced_options(FishingOverlayOptions {
        enabled: true,
        visible: true,
        preview: true,
        sync_session: Some(1),
        sync_seq: Some(1),
        ..Default::default()
    },));
    assert!(st.wakeup_requested);

    assert!(matches!(
        st.plan_reconcile_step(false, None, NoGameWindow(work), 1.0, true, Instant::now(),),
        Create
    ));
    assert!(!st.wakeup_requested);

    let t0 = Instant::now();
    assert_eq!(st.record_create_failure(t0), Duration::from_millis(250));
    assert_eq!(
        st.plan_reconcile_step(false, None, NoGameWindow(work), 1.0, true, t0,),
        NoAction
    );
    assert!(!st.wakeup_requested);

    assert_eq!(st.record_create_failure(t0), Duration::from_millis(500));
    assert_eq!(st.record_create_failure(t0), Duration::from_millis(1000));
    assert_eq!(st.record_create_failure(t0), Duration::from_millis(2000));
    assert_eq!(st.record_create_failure(t0), Duration::from_millis(4000));
    assert_eq!(st.record_create_failure(t0), Duration::from_millis(5000));
    assert_eq!(st.record_create_failure(t0), Duration::from_millis(5000));
}

#[test]
fn preview_reset_nonce_clears_transient_preview_offset_even_when_position_unchanged() {
    let mut st = OverlayState::default();
    assert!(st.apply_synced_options(FishingOverlayOptions {
        enabled: true,
        visible: true,
        position: "top-right".into(),
        preview: true,
        preview_reset_nonce: Some(0),
        sync_session: Some(1),
        sync_seq: Some(1),
        ..Default::default()
    },));
    st.preview_custom_pos = Some((300.0, 400.0));

    assert!(st.apply_synced_options(FishingOverlayOptions {
        enabled: true,
        visible: true,
        position: "top-right".into(),
        preview: true,
        preview_reset_nonce: Some(1),
        sync_session: Some(1),
        sync_seq: Some(2),
        ..Default::default()
    },));
    assert_eq!(st.preview_custom_pos, None);
}

#[test]
fn destroyed_callback_only_invalidates_its_own_window() {
    let mut st = OverlayState::default();
    let old = st.created().unwrap();
    let current = st.created().unwrap();
    let generation = st.lifecycle_gen;
    st.window_is_hidden = false;
    st.destroyed(old);
    assert!(!st.window_is_hidden);
    assert_eq!(generation, st.lifecycle_gen);
    st.destroyed(current);
    assert!(st
        .commit_show_and_prepare_emit(generation, test_rect(), None, 0, 0, true)
        .is_none());
    assert!(st.window_is_hidden);
}

#[test]
fn first_placement_commits_before_emit_and_cannot_acknowledge_a_replacement() {
    let mut state = OverlayState::default();
    state.apply_synced_options(FishingOverlayOptions {
        enabled: true,
        visible: true,
        ..Default::default()
    });
    let id = state.created().unwrap();
    let action = state.plan_reconcile_step(
        true,
        Some(false),
        GameActive(test_rect()),
        1.0,
        true,
        Instant::now(),
    );
    let state = Mutex::new(state);
    let plan = Plan {
        state: &state,
        action,
    };
    assert!(matches!(
        plan.effect(),
        Place {
            show: true,
            anti_capture: true,
            resize: Some(_),
            position: Some(_)
        }
    ));
    let mut sent = false;
    plan.complete(
        |_| true,
        |cfg| {
            let mut st = state
                .try_lock()
                .expect("broadcast must not hold the overlay lock");
            assert!(cfg.visible);
            assert_eq!(&st.build_config_snapshot(), cfg);
            st.destroyed(id);
            st.created().unwrap();
            sent = true;
            true
        },
    );
    assert!(sent);
    let st = state.lock().unwrap();
    assert_eq!(st.emitted_visibility, None);
    assert!(!st.build_config_snapshot().visible);
    assert!(st.geometry_revision > st.applied_geometry_revision);
}

#[test]
fn capture_protection_defaults_on_and_can_change_while_visible() {
    let mut state = OverlayState::default();
    let mut payload = serde_json::json!({"enabled": true, "visible": true});
    for expected in [true, false, true] {
        let options = serde_json::from_value(payload.clone()).unwrap();
        assert!(state.apply_synced_options(options));
        let action = state.plan_reconcile_step(
            true,
            Some(true),
            GameActive(test_rect()),
            1.0,
            true,
            Instant::now(),
        );
        assert!(matches!(action, ShowAndUpdate {
            need_show: false,
            need_config_emit: true,
            anti_capture,
            ..
        } if anti_capture == expected));
        payload["antiCapture"] = (!expected).into();
    }
}

#[test]
fn dynamic_island_custom_position_preserves_horizontal_center_across_syncs_and_dpi() {
    let mut state = OverlayState::default();
    let anchor = work_rect();
    let opts = FishingOverlayOptions {
        enabled: true,
        visible: true,
        ui_mode: "dynamic-island".to_string(),
        position: "custom".to_string(),
        custom_x: Some(718.0),
        custom_y: Some(24.0),
        ..Default::default()
    };
    assert!(state.apply_synced_options(opts.clone()));

    // Initial pill measurement at 125% display scale + 120% text scale (pixel_ratio=1.5):
    // pill width_px = ceil(484 * 1.5) = 726; custom_x * 1.25 = 897.5 -> 898; center_px = 898 + 363 = 1261
    let (pill_geo, _) = state.measure(Measurement {
        scale: 1.25,
        anchor,
        width: 484.0,
        height: 88.0,
        header: Some(88.0),
        ratio: Some(1.5),
    });
    assert_eq!(state.options.custom_x, Some(718.0));
    let pill_pos = compute_fishing_anchor_position(
        anchor,
        pill_geo.width_px as i32,
        pill_geo.height_px as i32,
        1.25,
        &state.options,
        state.preview_custom_pos,
        state.custom_anchor_width_px,
        state.preview_anchor_width_px,
    );
    let pill_center_x = pill_pos.0 as f64 + pill_geo.width_px as f64 / 2.0;

    // Shrink to dot wrapper (width_px = 240): persisted custom_x stays untouched, rendered center stays locked.
    let (dot_geo, _) = state.measure(Measurement {
        scale: 1.25,
        anchor,
        width: 160.0,
        height: 44.0,
        header: Some(44.0),
        ratio: Some(1.5),
    });
    assert_eq!(state.options.custom_x, Some(718.0));
    let dot_pos = compute_fishing_anchor_position(
        anchor,
        dot_geo.width_px as i32,
        dot_geo.height_px as i32,
        1.25,
        &state.options,
        state.preview_custom_pos,
        state.custom_anchor_width_px,
        state.preview_anchor_width_px,
    );
    let dot_center_x = dot_pos.0 as f64 + dot_geo.width_px as f64 / 2.0;
    assert!((dot_center_x - pill_center_x).abs() <= 1.0);

    // Mid-dot config sync with original custom_x must NOT drift or jump!
    assert!(state.apply_synced_options(FishingOverlayOptions {
        fishing_active: true,
        ..opts
    }));
    let dot_pos_after_sync = compute_fishing_anchor_position(
        anchor,
        dot_geo.width_px as i32,
        dot_geo.height_px as i32,
        1.25,
        &state.options,
        state.preview_custom_pos,
        state.custom_anchor_width_px,
        state.preview_anchor_width_px,
    );
    assert_eq!(dot_pos_after_sync, dot_pos);

    // Expand back to pill: returns to the exact original position with zero drift.
    let (pill2_geo, _) = state.measure(Measurement {
        scale: 1.25,
        anchor,
        width: 484.0,
        height: 88.0,
        header: Some(88.0),
        ratio: Some(1.5),
    });
    let pill2_pos = compute_fishing_anchor_position(
        anchor,
        pill2_geo.width_px as i32,
        pill2_geo.height_px as i32,
        1.25,
        &state.options,
        state.preview_custom_pos,
        state.custom_anchor_width_px,
        state.preview_anchor_width_px,
    );
    assert_eq!(pill2_pos, pill_pos);
}

#[test]
fn dynamic_island_poll_reports_telemetry_and_orb_hit_only_when_visible() {
    let mut state = OverlayState::default();
    let anchor = work_rect();
    assert!(state.apply_synced_options(FishingOverlayOptions {
        enabled: true,
        visible: true,
        ui_mode: "dynamic-island".to_string(),
        position: "top-right".to_string(),
        ..Default::default()
    }));
    state.measure(Measurement {
        scale: 1.0,
        anchor,
        width: 160.0,
        height: 44.0,
        header: Some(44.0),
        ratio: Some(1.0),
    });

    // Hidden window must not activate shared telemetry consumer.
    state.window_is_hidden = true;
    let hidden_poll = state.poll(true, Instant::now());
    assert!(!hidden_poll.island_telemetry_active);

    // Visible window activates telemetry and reports right-aligned orb hit area.
    state.window_is_hidden = false;
    let visible_poll = state.poll(true, Instant::now());
    assert!(visible_poll.island_telemetry_active);
    assert_eq!(visible_poll.island_orb_hit, Some((48, 160, OrbAlign::Right)));

    // Preview custom drag forces center-aligned orb matching horizontal center compensation.
    state.options.preview = true;
    state.preview_custom_pos = Some((400.0, 40.0));
    let preview_drag_poll = state.poll(true, Instant::now());
    assert_eq!(
        preview_drag_poll.island_orb_hit,
        Some((48, 160, OrbAlign::Center))
    );
}

#[test]
fn desktop_mode_persists_multi_monitor_coords_and_preserves_island_center() {
    let mut state = OverlayState::default();
    let monitor2 = ScreenRect {
        left: 1920,
        top: 0,
        right: 3840,
        bottom: 1040,
    };
    assert!(state.apply_synced_options(FishingOverlayOptions {
        enabled: true,
        visible: true,
        preview: true,
        ui_mode: "dynamic-island".to_string(),
        placement_mode: "desktop".to_string(),
        position: "top-center".to_string(),
        custom_x: Some(80.0),
        custom_y: Some(40.0),
        ..Default::default()
    }));
    assert!(!state.may_focus_game());

    let (pill_geo, _) = state.measure(Measurement {
        scale: 1.0,
        anchor: monitor2,
        width: 484.0,
        height: 106.0,
        header: Some(106.0),
        ratio: Some(1.0),
    });
    assert_eq!(pill_geo.width_px, 484);

    // Drag onto Monitor 2 at (2300, 120): persists exact physical screen coordinates even while previewing,
    // without touching game-mode custom_x / custom_y!
    let desktop_anchor = DesktopFree {
        work_area: monitor2,
        game_foreground_rect: None,
    };
    assert!(state.begin_drag(desktop_anchor));
    let (drag_result, _) = state.finish_drag(desktop_anchor, 1.0, (2300, 120));
    let saved = drag_result.expect("desktop drag must persist");
    assert_eq!(saved.placement_mode, "desktop");
    assert_eq!(saved.position, "custom");
    assert_eq!(saved.custom_x, 2300.0);
    assert_eq!(saved.custom_y, 120.0);
    assert_eq!(state.options.custom_x, Some(80.0));
    assert_eq!(state.options.custom_y, Some(40.0));
    assert_eq!(state.desktop_anchor_request(), Some(Some((2300, 120))));

    // Collapse to 160px dot: horizontal center must stay at 2300 + 242 = 2542 -> left = 2542 - 80 = 2462.
    let (dot_geo, _) = state.measure(Measurement {
        scale: 1.0,
        anchor: monitor2,
        width: 160.0,
        height: 44.0,
        header: Some(44.0),
        ratio: Some(1.0),
    });
    let dot_pos = compute_fishing_anchor_position(
        monitor2,
        dot_geo.width_px as i32,
        dot_geo.height_px as i32,
        1.0,
        &state.options,
        None,
        state.custom_anchor_width_px,
        None,
    );
    assert_eq!(dot_pos, (2462, 120));
}

#[test]
fn desktop_mode_hides_when_overlapping_foreground_game_and_shows_when_clear() {
    let mut state = OverlayState::default();
    let monitor1 = work_rect();
    let monitor2 = ScreenRect {
        left: 1920,
        top: 0,
        right: 3840,
        bottom: 1040,
    };
    let windowed_game = ScreenRect {
        left: 320,
        top: 200,
        right: 1600,
        bottom: 920,
    };
    let fullscreen_game = ScreenRect {
        left: 0,
        top: 0,
        right: 1920,
        bottom: 1080,
    };

    assert!(state.apply_synced_options(FishingOverlayOptions {
        enabled: true,
        visible: true,
        preview: false,
        ui_mode: "dynamic-island".to_string(),
        placement_mode: "desktop".to_string(),
        position: "custom".to_string(),
        desktop_custom_x: Some(718.0),
        desktop_custom_y: Some(12.0),
        ..Default::default()
    }));
    state.measure(Measurement {
        scale: 1.0,
        anchor: monitor1,
        width: 484.0,
        height: 106.0,
        header: Some(106.0),
        ratio: Some(1.0),
    });

    // Placed at y=12..118, above windowed game (y=200..920) -> does NOT overlap -> stays visible!
    let action_clear = state.plan_reconcile_step(
        true,
        Some(false),
        DesktopFree {
            work_area: monitor1,
            game_foreground_rect: Some(windowed_game),
        },
        1.0,
        true,
        Instant::now(),
    );
    assert!(matches!(action_clear, ShowAndUpdate { position: Some((718, 12)), .. }));

    // Fullscreen game comes to foreground on Monitor 1 -> overlaps (718, 12) -> auto-hides!
    let action_overlap = state.plan_reconcile_step(
        true,
        Some(true),
        DesktopFree {
            work_area: monitor1,
            game_foreground_rect: Some(fullscreen_game),
        },
        1.0,
        true,
        Instant::now(),
    );
    assert!(matches!(action_overlap, Hide { due_to_game_state: true, .. }));

    // Game minimizes / loses foreground -> game_foreground_rect is None -> reappears on desktop!
    let action_bg = state.plan_reconcile_step(
        true,
        Some(false),
        DesktopFree {
            work_area: monitor1,
            game_foreground_rect: None,
        },
        1.0,
        true,
        Instant::now(),
    );
    assert!(matches!(action_bg, ShowAndUpdate { position: Some((718, 12)), .. }));

    // Placed on Monitor 2 while fullscreen game is foreground on Monitor 1 -> zero overlap -> stays visible!
    assert!(state.apply_synced_options(FishingOverlayOptions {
        enabled: true,
        visible: true,
        preview: false,
        ui_mode: "dynamic-island".to_string(),
        placement_mode: "desktop".to_string(),
        position: "custom".to_string(),
        desktop_custom_x: Some(2200.0),
        desktop_custom_y: Some(24.0),
        ..Default::default()
    }));
    let action_mon2 = state.plan_reconcile_step(
        true,
        Some(false),
        DesktopFree {
            work_area: monitor2,
            game_foreground_rect: Some(fullscreen_game),
        },
        1.0,
        true,
        Instant::now(),
    );
    assert!(matches!(action_mon2, ShowAndUpdate { position: Some((2200, 24)), .. }));
}

#[test]
fn desktop_restore_keeps_resize_and_layout_after_hidden_work_area_and_dpi_change() {
    let mut state = OverlayState::default();
    let monitor1 = work_rect();
    assert!(state.apply_synced_options(FishingOverlayOptions {
        enabled: true,
        visible: true,
        preview: false,
        ui_mode: "dynamic-island".to_string(),
        placement_mode: "desktop".to_string(),
        position: "custom".to_string(),
        desktop_custom_x: Some(718.0),
        desktop_custom_y: Some(12.0),
        ..Default::default()
    }));
    state.measure(Measurement {
        scale: 1.0,
        anchor: monitor1,
        width: 484.0,
        height: 106.0,
        header: Some(106.0),
        ratio: Some(1.0),
    });

    // A DPI change on the hide path must still reach the window on restore.
    state.applied_geometry_revision = state.geometry_revision;
    let smaller = ScreenRect {
        right: 400,
        ..monitor1
    };
    let blocked = DesktopFree {
        work_area: smaller,
        game_foreground_rect: Some(monitor1),
    };
    assert!(matches!(
        state.plan_reconcile_step(true, Some(true), blocked, 1.5, true, Instant::now()),
        Hide { .. }
    ));
    let clear = DesktopFree {
        work_area: smaller,
        game_foreground_rect: None,
    };
    match state.plan_reconcile_step(true, Some(false), clear, 1.5, true, Instant::now()) {
        ShowAndUpdate {
            resize: Some(size),
            layout_event: Some(event),
            ..
        } => {
            assert_eq!(size, (event.applied_width_px, event.applied_height_px));
            assert!(size.0 <= 400);
            assert!(event.resync_requested);
        }
        _ => panic!("missing resize or layout after DPI change while hidden"),
    }
}
