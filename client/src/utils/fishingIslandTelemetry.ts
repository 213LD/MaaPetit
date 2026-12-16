import {
  buildTimeoutProgress,
  classifyReelLineBadge,
  formatFishingModeLabel,
  formatFishShadowState,
  formatOutcomeLabel,
  type DebugTelemetryState,
} from '@/utils/debugOverlayModel';
import type { FishingOverlayViewModel } from '@/utils/fishingOverlayStats';

export type IslandPhaseKind =
  | 'reel_danger'
  | 'reel_safe'
  | 'bite'
  | 'aiming'
  | 'recovery'
  | 'patrol'
  | 'idle';

export interface IslandLiveActivityView {
  kind: IslandPhaseKind;
  badge: string;
  detail: string;
  meta: string;
  accentHex: string;
  progressPct: number;
  danger: boolean;
  active: boolean;
}

export function isSameIslandLiveActivity(
  a: IslandLiveActivityView,
  b: IslandLiveActivityView,
): boolean {
  return (
    a.kind === b.kind &&
    a.badge === b.badge &&
    a.detail === b.detail &&
    a.meta === b.meta &&
    a.accentHex === b.accentHex &&
    a.progressPct === b.progressPct &&
    a.danger === b.danger &&
    a.active === b.active
  );
}

function buildFallbackWithoutTelemetry(
  vm: FishingOverlayViewModel,
  fishingActive: boolean,
  preview: boolean,
): IslandLiveActivityView {
  if (preview) {
    return {
      kind: 'reel_safe',
      badge: '安全收线',
      detail: '预览态 · 挂机时自动实时轮显收线/瞄准/巡逻/抛竿',
      meta: vm.totalCasts > 0 ? `第${vm.totalCasts}竿` : '预览中',
      accentHex: '#34d399',
      progressPct: 68,
      danger: false,
      active: true,
    };
  }
  if (fishingActive) {
    return {
      kind: 'patrol',
      badge: '钓鱼运行中',
      detail: `${vm.primaryModeLabel}挂机中 · 等待下一帧实时遥测`,
      meta: vm.totalCasts > 0 ? `第${vm.totalCasts}竿` : '连接中',
      accentHex: '#38bdf8',
      progressPct: 35,
      danger: false,
      active: true,
    };
  }
  return {
    kind: 'idle',
    badge: '待机中',
    detail: vm.lastCatch
      ? `最近上鱼 ${vm.lastCatch.timeLabel} · ${vm.lastCatch.name}`
      : '开始自动钓鱼后将实时展示抛竿、瞄准、收线与巡逻状态',
    meta: `${vm.totalCatches}条`,
    accentHex: '#94a3b8',
    progressPct: 0,
    danger: false,
    active: false,
  };
}

/**
 * 将调试浮窗同源的 `DebugTelemetryState` 映射为灵动岛下层实时过程条。
 * Python 侧 `update_fishing()` 为增量合并，旧阶段的 `bite` / `fish_shadow` / `patrol` / `reel`
 * 子对象会保留在载荷中，因此必须严格以 `telemetry.phase` 为主路由，避免被残留字段劫持。
 */
export function buildIslandLiveActivity(
  telemetry: DebugTelemetryState | null,
  vm: FishingOverlayViewModel,
  fishingActive: boolean,
  preview: boolean,
): IslandLiveActivityView {
  // 忽略非钓鱼任务（日常/砍树/做菜等）的调试遥测，防止常驻模式串台
  if (!telemetry || (telemetry.category && telemetry.category !== 'fishing')) {
    return buildFallbackWithoutTelemetry(vm, fishingActive, preview);
  }

  const phase = telemetry.phase ?? '';
  const fishing = telemetry.fishing ?? null;
  const reel = fishing?.reel ?? null;
  const shadow = fishing?.fish_shadow ?? null;
  const patrol = fishing?.patrol ?? null;
  const bite = fishing?.bite ?? null;
  const timer = buildTimeoutProgress(telemetry.timer);
  const castMeta = fishing?.cast_no ? `第${fishing.cast_no}竿` : formatFishingModeLabel(telemetry.mode);
  const isRunning = Boolean(telemetry.running);

  // 1. 收线阶段（区分进行中 vs 结束结算帧，避免收线超时/失焦误报闪烁红线预警）
  if (phase === 'reeling') {
    if (reel?.line_state === 'done') {
      const outcome = reel.outcome || telemetry.outcome;
      const caught = outcome === 'caught';
      const outcomeText = outcome ? formatOutcomeLabel(outcome) : '收线结束';
      return {
        kind: caught ? 'reel_safe' : 'recovery',
        badge: caught ? '已上鱼' : '收线结束',
        detail: telemetry.detail || `${outcomeText} · 红线:${reel.red_pauses ?? 0}`,
        meta: castMeta,
        accentHex: caught ? '#34d399' : '#fbbf24',
        progressPct: caught ? 100 : 0,
        danger: false,
        active: isRunning,
      };
    }

    const reelBadge = classifyReelLineBadge(reel);
    const isDanger = reelBadge.tone === 'danger';
    const isWarn = reelBadge.tone === 'warn';
    const lmbText = reel ? (reel.lmb_down ? '按住收线' : '松手泄压') : '';
    const extraParts = [
      reelBadge.label,
      lmbText,
      `红线:${reel?.red_pauses ?? 0}`,
      reel?.line_locked ? '线锁:已锁' : null,
      reel?.hdr_guard ? 'HDR' : null,
    ].filter(Boolean);

    const pct =
      reel?.elapsed_s !== undefined && reel?.timeout_s && reel.timeout_s > 0
        ? Math.min(100, Math.round((reel.elapsed_s / reel.timeout_s) * 100))
        : timer?.pct ?? 64;

    return {
      kind: isDanger ? 'reel_danger' : 'reel_safe',
      badge: isDanger ? '红线预警' : isWarn ? '收线缓冲' : '安全收线',
      detail: extraParts.join(' · '),
      meta: timer ? `${timer.elapsedText}/${timer.timeoutText}` : castMeta,
      accentHex: isDanger ? '#fb7185' : isWarn ? '#fbbf24' : '#34d399',
      progressPct: pct,
      danger: isDanger,
      active: isRunning,
    };
  }

  // 2. 已咬钩提竿
  if (phase === 'bite_detected') {
    const ccText =
      typeof bite?.cc_score === 'number' ? ` · cc=${bite.cc_score.toFixed(2)}` : '';
    return {
      kind: 'bite',
      badge: '已咬钩!',
      detail: telemetry.detail || `已咬钩提竿${ccText}`,
      meta: castMeta,
      accentHex: '#34d399',
      progressPct: 100,
      danger: false,
      active: isRunning,
    };
  }

  // 3. 抛竿 / 等待咬钩阶段
  if (phase === 'waiting_bite' || phase === 'casting') {
    const hit = Boolean(bite?.hit);
    const elapsed = bite?.elapsed_s ?? telemetry.timer?.elapsed_s ?? 0;
    const timeout = bite?.timeout_s ?? telemetry.timer?.timeout_s ?? 25;
    const pct = timeout > 0 ? Math.min(100, Math.round((elapsed / timeout) * 100)) : 45;
    const streakText =
      typeof bite?.tab_streak === 'number' && bite.tab_streak > 0
        ? `界面中断:${bite.tab_streak}`
        : typeof bite?.miss_streak === 'number' && bite.miss_streak > 0
          ? `丢失:${bite.miss_streak}/3`
          : null;
    const detail = hit
      ? `已咬钩提竿 · cc=${(bite?.cc_score ?? 0).toFixed(2)}`
      : bite
        ? [
            bite.fish_present === false ? '鱼影远离' : '鱼影监控中',
            `${elapsed.toFixed(1)}s / ${timeout}s`,
            streakText,
          ]
            .filter(Boolean)
            .join(' · ')
        : telemetry.detail || '抛竿落水中...';

    return {
      kind: 'bite',
      badge: hit ? '已咬钩!' : phase === 'casting' ? '抛竿中' : '等咬钩',
      detail,
      meta: castMeta,
      accentHex: hit ? '#34d399' : '#22d3ee',
      progressPct: hit ? 100 : pct,
      danger: false,
      active: isRunning,
    };
  }

  // 4. 咬钩超时 / 鱼影回退 / 卡路脱困 / 失海重寻 / 绕栈桥
  if (
    phase === 'bite_timeout' ||
    phase === 'retreating' ||
    phase === 'stall_recovery' ||
    phase === 'lost_coast' ||
    phase === 'pier_bypass'
  ) {
    const badge =
      phase === 'bite_timeout'
        ? '咬钩超时'
        : phase === 'stall_recovery'
          ? '卡路脱困'
          : phase === 'lost_coast'
            ? '重寻海岸'
            : phase === 'pier_bypass'
              ? '绕过栈桥'
              : '回收/回退';
    const detail =
      phase === 'stall_recovery' && patrol?.recovery
        ? `卡路脱困 · ${patrol.recovery}`
        : (phase === 'retreating' || phase === 'bite_timeout') && shadow?.retreat_reason
          ? `鱼影回退 · ${shadow.retreat_reason}${shadow.cooldown_s ? ` (${shadow.cooldown_s}s)` : ''}`
          : telemetry.detail || formatFishShadowState(shadow?.state);
    return {
      kind: 'recovery',
      badge,
      detail,
      meta: patrol?.stall_streak ? `卡路阶:${patrol.stall_streak}` : castMeta,
      accentHex: '#fbbf24',
      progressPct: timer?.pct ?? 50,
      danger: false,
      active: isRunning,
    };
  }

  // 5. 发现鱼影 / 确认 / 闭环瞄准
  if (phase === 'aiming' || phase === 'fish_spotted' || phase === 'verifying_fish') {
    const posText =
      shadow?.x !== undefined && shadow?.y !== undefined
        ? `(${shadow.x},${shadow.y})${shadow.dist_px ? ` · ${Math.round(shadow.dist_px)}px` : ''}`
        : '';
    const detail = [
      formatFishShadowState(shadow?.state),
      shadow?.is_gold ? '金影' : null,
      posText || null,
      shadow?.reticle_state ? `落点:${shadow.reticle_state}` : null,
    ]
      .filter(Boolean)
      .join(' · ');

    const badge =
      shadow?.state === 'locked'
        ? '已锁定'
        : phase === 'fish_spotted'
          ? '发现鱼影'
          : phase === 'verifying_fish'
            ? '确认鱼影'
            : '闭环瞄准';

    return {
      kind: 'aiming',
      badge,
      detail: detail || telemetry.detail || '瞄准鱼影中',
      meta: shadow?.is_gold ? '金影' : castMeta,
      accentHex: '#a78bfa',
      progressPct: shadow?.state === 'locked' ? 90 : timer?.pct ?? 58,
      danger: false,
      active: isRunning,
    };
  }

  // 6. 巡逻阶段（Python 实际发送 'patrolling'，同时兼容 'patrol'）
  if (phase === 'patrolling' || phase === 'patrol') {
    let detail = telemetry.detail || '搜索鱼影中';
    if (patrol) {
      const sideText =
        patrol.ocean_side === 'left'
          ? '左海'
          : patrol.ocean_side === 'right'
            ? '右海'
            : '沿岸';
      const speedText = patrol.sprinting ? '疾跑' : '步行';
      const oceanPct =
        typeof patrol.ocean_ratio === 'number'
          ? `海面 ${Math.round(patrol.ocean_ratio * 100)}%`
          : null;
      detail = [`${sideText}${speedText}`, oceanPct, `停滞:${patrol.stall_ticks ?? 0}/5`]
        .filter(Boolean)
        .join(' · ');
    }

    return {
      kind: 'patrol',
      badge: patrol ? '沿岸巡逻' : '巡逻找鱼',
      detail,
      meta: formatFishingModeLabel(telemetry.mode),
      accentHex: '#38bdf8',
      progressPct: timer?.pct ?? 35,
      danger: false,
      active: isRunning,
    };
  }

  // 7. 兜底：其它阶段或结束冻结帧
  const phaseLabel = telemetry.phase_label || phase || (isRunning ? '执行中' : '已结束');
  const outcomeSuffix =
    !isRunning && telemetry.outcome ? ` · ${formatOutcomeLabel(telemetry.outcome)}` : '';
  return {
    kind: isRunning ? 'patrol' : 'idle',
    badge: phaseLabel,
    detail: telemetry.detail || `${formatFishingModeLabel(telemetry.mode)}${outcomeSuffix}`,
    meta: castMeta,
    accentHex: isRunning ? '#38bdf8' : '#94a3b8',
    progressPct: timer?.pct ?? (isRunning ? 45 : 0),
    danger: false,
    active: isRunning,
  };
}
