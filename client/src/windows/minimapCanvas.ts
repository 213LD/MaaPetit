/** High-DPI Canvas 渲染器与屏幕 ↔ 世界坐标换算（纯函数，无 React 状态耦合）。 */
import type {
  MinimapOverrides,
  MinimapPose,
  MinimapTreeItem,
  MinimapViewMode,
  MinimapWaypoint,
  RectTuple,
  ViewportTransform,
} from './minimapTypes';

export interface MinimapRenderInput {
  ctx: CanvasRenderingContext2D;
  cssW: number;
  cssH: number;
  dpr: number;
  panoImg: HTMLImageElement | null;
  worldW: number;
  worldH: number;
  viewMode: MinimapViewMode;
  zoom: number;
  displayPose: MinimapPose | null;
  trees: MinimapTreeItem[];
  overrides: MinimapOverrides;
  currentPath: MinimapWaypoint[];
  remainingRouteIds: string[];
  currentTargetId: string | null;
  targetPoint?: [number, number] | null;
  draftRect: { kind: 'include' | 'exclude'; rect: RectTuple } | null;
  pulsePhase: number;
}

/** 计算正北局部跟随或全岛自适应总览的仿射视口参数。 */
export function computeViewportTransform(
  cssW: number,
  cssH: number,
  worldW: number,
  worldH: number,
  viewMode: MinimapViewMode,
  zoom: number,
  pose: MinimapPose | null,
): ViewportTransform {
  const safeW = Math.max(1, worldW);
  const safeH = Math.max(1, worldH);
  const fitScale = Math.min((cssW - 12) / safeW, (cssH - 12) / safeH);
  const baseFit = Math.max(0.05, fitScale);

  if (viewMode === 'overview' || !pose) {
    return {
      scale: baseFit,
      offsetX: (cssW - safeW * baseFit) * 0.5,
      offsetY: (cssH - safeH * baseFit) * 0.5,
      worldW: safeW,
      worldH: safeH,
    };
  }

  const clampedZoom = Math.max(0.75, Math.min(3.0, zoom));
  const scale = Math.max(baseFit, baseFit * clampedZoom * 1.45);
  return {
    scale,
    offsetX: cssW * 0.5 - pose.x * scale,
    offsetY: cssH * 0.5 - pose.y * scale,
    worldW: safeW,
    worldH: safeH,
  };
}

export function worldToScreen(x: number, y: number, vp: ViewportTransform): [number, number] {
  return [vp.offsetX + x * vp.scale, vp.offsetY + y * vp.scale];
}

export function screenToWorld(sx: number, sy: number, vp: ViewportTransform): [number, number] {
  const inv = 1 / Math.max(1e-4, vp.scale);
  return [(sx - vp.offsetX) * inv, (sy - vp.offsetY) * inv];
}

/** 查找距离屏幕点击位置最近且在命中半径内的树点。 */
export function pickTreeAtScreen(
  sx: number,
  sy: number,
  trees: MinimapTreeItem[],
  vp: ViewportTransform,
  hitRadiusPx = 12,
): MinimapTreeItem | null {
  let best: MinimapTreeItem | null = null;
  let bestDist = hitRadiusPx;
  for (const t of trees) {
    const [tx, ty] = worldToScreen(t.x, t.y, vp);
    const d = Math.hypot(tx - sx, ty - sy);
    if (d <= bestDist) {
      bestDist = d;
      best = t;
    }
  }
  return best;
}

function drawHatchRect(
  ctx: CanvasRenderingContext2D,
  rect: RectTuple,
  vp: ViewportTransform,
  kind: 'include' | 'exclude',
  isDraft = false,
): void {
  const [x, y, rw, rh] = rect;
  const [sx, sy] = worldToScreen(x, y, vp);
  const sw = rw * vp.scale;
  const sh = rh * vp.scale;
  if (sw < 1 || sh < 1) return;

  ctx.save();
  ctx.fillStyle =
    kind === 'include'
      ? isDraft ? 'rgba(52, 211, 153, 0.24)' : 'rgba(52, 211, 153, 0.12)'
      : isDraft ? 'rgba(248, 113, 113, 0.24)' : 'rgba(248, 113, 113, 0.13)';
  ctx.fillRect(sx, sy, sw, sh);

  if (kind === 'exclude') {
    ctx.beginPath();
    ctx.rect(sx, sy, sw, sh);
    ctx.clip();
    ctx.strokeStyle = 'rgba(248, 113, 113, 0.32)';
    ctx.lineWidth = 1;
    const step = 10;
    for (let d = -sh; d < sw + sh; d += step) {
      ctx.moveTo(sx + d, sy);
      ctx.lineTo(sx + d - sh, sy + sh);
    }
    ctx.stroke();
  }

  ctx.setLineDash([5, 4]);
  ctx.strokeStyle = kind === 'include' ? 'rgba(52, 211, 153, 0.92)' : 'rgba(248, 113, 113, 0.92)';
  ctx.lineWidth = isDraft ? 2 : 1.5;
  ctx.strokeRect(sx, sy, sw, sh);
  ctx.restore();
}

function resolveEffectiveState(
  tree: MinimapTreeItem,
  currentTargetId: string | null,
  excludedSet: Set<string>,
  forcedSet: Set<string>,
  fpSet: Set<string>,
): string {
  if (tree.id === currentTargetId) return 'target';
  if (tree.state === 'done') return 'done';
  if (tree.state === 'unreachable') return 'unreachable';
  if (!forcedSet.has(tree.id)) {
    if (fpSet.has(tree.id) || tree.state === 'false_positive') return 'false_positive';
    if (excludedSet.has(tree.id) || tree.state === 'excluded') return 'excluded';
  }
  return 'pending';
}

function drawTreeMarker(
  ctx: CanvasRenderingContext2D,
  tree: MinimapTreeItem,
  state: string,
  vp: ViewportTransform,
  pulsePhase: number,
): void {
  const [sx, sy] = worldToScreen(tree.x, tree.y, vp);
  const r = Math.max(3.5, Math.min(7.5, 4.2 + vp.scale * 2.2));

  ctx.save();
  if (state === 'target') {
    const pr = r + 3.5 + Math.sin(pulsePhase) * 2.4;
    ctx.beginPath();
    ctx.arc(sx, sy, pr, 0, Math.PI * 2);
    ctx.strokeStyle = 'rgba(250, 204, 21, 0.95)';
    ctx.lineWidth = 2;
    ctx.stroke();
  }

  if (state === 'excluded' || state === 'false_positive') {
    const col = state === 'false_positive' ? '#f87171' : '#9ca3af';
    ctx.strokeStyle = 'rgba(15, 23, 42, 0.85)';
    ctx.lineWidth = 3.2;
    ctx.beginPath();
    ctx.moveTo(sx - r * 0.75, sy - r * 0.75);
    ctx.lineTo(sx + r * 0.75, sy + r * 0.75);
    ctx.moveTo(sx + r * 0.75, sy - r * 0.75);
    ctx.lineTo(sx - r * 0.75, sy + r * 0.75);
    ctx.stroke();
    ctx.strokeStyle = col;
    ctx.lineWidth = 1.7;
    ctx.stroke();
    ctx.restore();
    return;
  }

  if (state === 'done') {
    ctx.beginPath();
    ctx.arc(sx, sy, r * 0.85, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(71, 85, 105, 0.72)';
    ctx.fill();
    ctx.strokeStyle = '#cbd5e1';
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.moveTo(sx - r * 0.4, sy);
    ctx.lineTo(sx - r * 0.08, sy + r * 0.35);
    ctx.lineTo(sx + r * 0.45, sy - r * 0.32);
    ctx.stroke();
    ctx.restore();
    return;
  }

  if (state === 'unreachable') {
    ctx.beginPath();
    ctx.arc(sx, sy, r, 0, Math.PI * 2);
    ctx.strokeStyle = '#fb923c';
    ctx.lineWidth = 1.8;
    ctx.stroke();
    ctx.fillStyle = '#fb923c';
    ctx.font = `bold ${Math.max(8, Math.round(r * 1.5))}px sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('!', sx, sy + 0.5);
    ctx.restore();
    return;
  }

  // 待砍树：plain 绿圈 / fruit 橙黄双圈带点（暗描边确保雪地与夜滩均清晰可读）。
  ctx.beginPath();
  ctx.arc(sx, sy, r + 1, 0, Math.PI * 2);
  ctx.fillStyle = 'rgba(15, 23, 42, 0.65)';
  ctx.fill();

  if (tree.species === 'fruit') {
    ctx.beginPath();
    ctx.arc(sx, sy, r, 0, Math.PI * 2);
    ctx.fillStyle = tree.has_fruit_now ? 'rgba(249, 115, 22, 0.90)' : 'rgba(249, 115, 22, 0.42)';
    ctx.fill();
    ctx.strokeStyle = '#fde047';
    ctx.lineWidth = 1.5;
    ctx.stroke();
    if (tree.has_fruit_now) {
      ctx.beginPath();
      ctx.arc(sx, sy, Math.max(1.4, r * 0.32), 0, Math.PI * 2);
      ctx.fillStyle = '#fef9c3';
      ctx.fill();
    }
  } else {
    ctx.beginPath();
    ctx.arc(sx, sy, r * 0.88, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(34, 197, 94, 0.88)';
    ctx.fill();
    ctx.strokeStyle = '#dcfce7';
    ctx.lineWidth = 1.1;
    ctx.stroke();
  }
  ctx.restore();
}

function drawPlayerPose(ctx: CanvasRenderingContext2D, pose: MinimapPose, vp: ViewportTransform): void {
  const [sx, sy] = worldToScreen(pose.x, pose.y, vp);
  const sigmaR = Math.max(6, Math.min(90, pose.sigma_xy * vp.scale));

  ctx.save();
  // 半透明 sigma 误差圆。
  ctx.beginPath();
  ctx.arc(sx, sy, sigmaR, 0, Math.PI * 2);
  ctx.fillStyle = 'rgba(251, 146, 60, 0.16)';
  ctx.fill();
  ctx.strokeStyle = 'rgba(251, 146, 60, 0.65)';
  ctx.lineWidth = 1.2;
  ctx.stroke();

  // 航向未知时只画中性点位，避免把初始 0° 画成“朝北”误导操作。
  if (pose.yaw_known === false) {
    ctx.beginPath();
    ctx.arc(sx, sy, 4.8, 0, Math.PI * 2);
    ctx.fillStyle = '#ff7a18';
    ctx.fill();
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 1.6;
    ctx.stroke();
    ctx.restore();
    return;
  }

  // 按罗盘航向旋转亮橙等腰朝向箭头（0°=北 -y, 顺时针正）。
  ctx.translate(sx, sy);
  ctx.rotate((pose.yaw_deg * Math.PI) / 180);
  ctx.beginPath();
  ctx.moveTo(0, -9.5);
  ctx.lineTo(6.5, 6.5);
  ctx.lineTo(0, 3.2);
  ctx.lineTo(-6.5, 6.5);
  ctx.closePath();
  ctx.fillStyle = '#ff7a18';
  ctx.fill();
  ctx.strokeStyle = '#ffffff';
  ctx.lineWidth = 1.6;
  ctx.stroke();
  ctx.restore();
}

function drawTargetPin(
  ctx: CanvasRenderingContext2D,
  pt: [number, number],
  vp: ViewportTransform,
  pulsePhase: number,
): void {
  const [sx, sy] = worldToScreen(pt[0], pt[1], vp);
  const pulse = 7.5 + Math.sin(pulsePhase * 1.4) * 2.8;
  ctx.save();
  ctx.beginPath();
  ctx.arc(sx, sy, pulse + 3.0, 0, Math.PI * 2);
  ctx.strokeStyle = 'rgba(16, 185, 129, 0.45)';
  ctx.lineWidth = 1.6;
  ctx.stroke();

  ctx.beginPath();
  ctx.arc(sx, sy, pulse, 0, Math.PI * 2);
  ctx.strokeStyle = 'rgba(56, 189, 248, 0.96)';
  ctx.lineWidth = 2.0;
  ctx.stroke();

  // 准星十字线
  ctx.strokeStyle = 'rgba(15, 23, 42, 0.88)';
  ctx.lineWidth = 3.0;
  ctx.beginPath();
  ctx.moveTo(sx - 9, sy);
  ctx.lineTo(sx + 9, sy);
  ctx.moveTo(sx, sy - 9);
  ctx.lineTo(sx, sy + 9);
  ctx.stroke();

  ctx.strokeStyle = '#38bdf8';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(sx - 9, sy);
  ctx.lineTo(sx + 9, sy);
  ctx.moveTo(sx, sy - 9);
  ctx.lineTo(sx, sy + 9);
  ctx.stroke();

  ctx.beginPath();
  ctx.arc(sx, sy, 3.2, 0, Math.PI * 2);
  ctx.fillStyle = '#34d399';
  ctx.fill();
  ctx.strokeStyle = '#0f172a';
  ctx.lineWidth = 1.1;
  ctx.stroke();
  ctx.restore();
}

/** 渲染单帧悬浮小地图并返回当前视口变换（供点击/框选命中测试复用）。 */
export function renderMinimapCanvas(input: MinimapRenderInput): ViewportTransform {
  const {
    ctx, cssW, cssH, dpr, panoImg, worldW, worldH, viewMode, zoom,
    displayPose, trees, overrides, currentPath, remainingRouteIds,
    currentTargetId, targetPoint, draftRect, pulsePhase,
  } = input;

  ctx.save();
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cssW, cssH);

  const vp = computeViewportTransform(cssW, cssH, worldW, worldH, viewMode, zoom, displayPose);

  if (panoImg && panoImg.complete && panoImg.naturalWidth > 0) {
    ctx.drawImage(panoImg, vp.offsetX, vp.offsetY, vp.worldW * vp.scale, vp.worldH * vp.scale);
  } else {
    ctx.fillStyle = 'rgba(30, 41, 59, 0.55)';
    ctx.fillRect(vp.offsetX, vp.offsetY, vp.worldW * vp.scale, vp.worldH * vp.scale);
  }

  for (const r of overrides.include_rects) drawHatchRect(ctx, r, vp, 'include');
  for (const r of overrides.exclude_rects) drawHatchRect(ctx, r, vp, 'exclude');
  if (draftRect) drawHatchRect(ctx, draftRect.rect, vp, draftRect.kind, true);

  // 剩余 TSP 访问序虚线预览。
  if (remainingRouteIds.length >= 2) {
    const byId = new Map(trees.map((t) => [t.id, t]));
    ctx.save();
    ctx.setLineDash([4, 4]);
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.65)';
    ctx.lineWidth = 1.3;
    ctx.beginPath();
    let started = false;
    for (const id of remainingRouteIds) {
      const t = byId.get(id);
      if (!t) continue;
      const [sx, sy] = worldToScreen(t.x, t.y, vp);
      if (!started) {
        ctx.moveTo(sx, sy);
        started = true;
      } else {
        ctx.lineTo(sx, sy);
      }
    }
    if (started) ctx.stroke();
    ctx.restore();
  }

  // 当前 A* 实线路径与 jump=true 黄色菱形跳跃点。
  if (currentPath.length >= 2) {
    ctx.save();
    ctx.strokeStyle = 'rgba(56, 189, 248, 0.95)';
    ctx.lineWidth = 2.2;
    ctx.lineJoin = 'round';
    ctx.beginPath();
    currentPath.forEach((wp, idx) => {
      const [sx, sy] = worldToScreen(wp.x, wp.y, vp);
      if (idx === 0) ctx.moveTo(sx, sy);
      else ctx.lineTo(sx, sy);
    });
    ctx.stroke();
    for (const wp of currentPath) {
      if (!wp.jump) continue;
      const [sx, sy] = worldToScreen(wp.x, wp.y, vp);
      ctx.beginPath();
      ctx.moveTo(sx, sy - 4.8);
      ctx.lineTo(sx + 4.8, sy);
      ctx.lineTo(sx, sy + 4.8);
      ctx.lineTo(sx - 4.8, sy);
      ctx.closePath();
      ctx.fillStyle = '#facc15';
      ctx.fill();
      ctx.strokeStyle = '#0f172a';
      ctx.lineWidth = 1.1;
      ctx.stroke();
    }
    ctx.restore();
  }

  const excludedSet = new Set(overrides.excluded_ids);
  const forcedSet = new Set(overrides.forced_ids);
  const fpSet = new Set(overrides.runtime_false_positives);
  for (const t of trees) {
    const eff = resolveEffectiveState(t, currentTargetId, excludedSet, forcedSet, fpSet);
    drawTreeMarker(ctx, t, eff, vp, pulsePhase);
  }

  if (targetPoint) {
    drawTargetPin(ctx, targetPoint, vp, pulsePhase);
  }

  if (displayPose) {
    drawPlayerPose(ctx, displayPose, vp);
  }

  // 右上角正北指北徽章。
  ctx.fillStyle = 'rgba(15, 23, 42, 0.65)';
  ctx.beginPath();
  ctx.arc(cssW - 14, 14, 9, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = '#f8fafc';
  ctx.font = 'bold 10px sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('N', cssW - 14, 14.5);

  ctx.restore();
  return vp;
}
