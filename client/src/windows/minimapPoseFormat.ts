/** 悬浮小地图三维世界坐标（X/Y/Z）与诊断悬浮提示格式化（纯函数，兼容缺字段旧快照）。 */
import type { MinimapPose } from './minimapTypes';

export interface MinimapPoseLabels {
  grid: string;
  worldGrid: string;
  tier: string;
  zSource: string;
  calibrationMode: string;
  modeImageRecognition: string;
  modeAxisIntersection: string;
  zSourceNavmesh: string;
  zSourceInferredTier: string;
  zSourceNone: string;
}

export interface MinimapPoseDisplay {
  /** 紧凑单行等宽坐标，例如 `X 12.3  Y -4.5  Z 0.6` 或 `X 12.3  Y -4.5  Z --` */
  text: string;
  /** 悬浮提示详情（含网格坐标、层高、高程来源与校准方式） */
  tooltip: string;
  /** 紧凑层高徽标（如 `T2`），无层高信息时为 null */
  tierBadge: string | null;
}

const DEFAULT_LABELS: MinimapPoseLabels = {
  grid: 'Grid',
  worldGrid: 'World grid',
  tier: 'Tier',
  zSource: 'Z source',
  calibrationMode: 'Calibration',
  modeImageRecognition: 'Image recognition',
  modeAxisIntersection: 'Two-line intersection',
  zSourceNavmesh: 'NavMesh',
  zSourceInferredTier: 'Inferred tier',
  zSourceNone: 'Unknown',
};

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isFinitePair(value: unknown): value is [number, number] {
  return Array.isArray(value) && value.length >= 2 && isFiniteNumber(value[0]) && isFiniteNumber(value[1]);
}

function formatMeter(value: number): string {
  // 避免微小数四舍五入后出现 `-0.0` 造成界面抖动。
  const normalized = Math.abs(value) < 0.05 ? 0 : value;
  return normalized.toFixed(1);
}

function resolveZSourceLabel(raw: string, labels: MinimapPoseLabels): string {
  switch (raw) {
    case 'navmesh':
      return labels.zSourceNavmesh;
    case 'inferred_tier':
      return labels.zSourceInferredTier;
    case 'none':
      return labels.zSourceNone;
    default:
      return raw;
  }
}

function resolveCalibrationModeLabel(raw: string, labels: MinimapPoseLabels): string {
  switch (raw) {
    case 'image_recognition':
      return labels.modeImageRecognition;
    case 'axis_intersection':
      return labels.modeAxisIntersection;
    default:
      return raw;
  }
}

/**
 * 将 `MinimapPose` 格式化为紧凑的三维坐标显示与 tooltip。
 *
 * 当快照缺少有效 `world_xyz`（例如旧版快照或无岛屿缓存）时返回 `null`，
 * 调用方据此平滑回退至原有底栏布局。
 */
export function formatMinimapPoseDisplay(
  pose: MinimapPose | null | undefined,
  labels?: Partial<MinimapPoseLabels>,
): MinimapPoseDisplay | null {
  const xyz = pose?.world_xyz;
  if (!Array.isArray(xyz) || xyz.length < 2 || !isFiniteNumber(xyz[0]) || !isFiniteNumber(xyz[1])) {
    return null;
  }

  const merged: MinimapPoseLabels = { ...DEFAULT_LABELS, ...labels };
  const zValue = isFiniteNumber(xyz[2]) ? xyz[2] : isFiniteNumber(pose?.z) ? pose.z : null;
  const text = `X ${formatMeter(xyz[0])}  Y ${formatMeter(xyz[1])}  Z ${zValue !== null ? formatMeter(zValue) : '--'}`;

  const tier = isFiniteNumber(pose?.elevation_tier) ? Math.trunc(pose.elevation_tier) : null;
  const tierBadge = tier !== null ? `T${tier}` : null;

  const details: string[] = [text];
  if (isFinitePair(pose?.grid_cell)) {
    details.push(`${merged.grid}: (${Math.trunc(pose.grid_cell[0])}, ${Math.trunc(pose.grid_cell[1])})`);
  }
  if (isFinitePair(pose?.world_grid_xy)) {
    details.push(`${merged.worldGrid}: (${Math.trunc(pose.world_grid_xy[0])}, ${Math.trunc(pose.world_grid_xy[1])})`);
  }
  if (tier !== null) {
    details.push(`${merged.tier}: ${tier}`);
  }
  const zSource = typeof pose?.z_source === 'string' ? pose.z_source.trim() : '';
  if (zSource) {
    details.push(`${merged.zSource}: ${resolveZSourceLabel(zSource, merged)}`);
  }
  const calibrationMode = typeof pose?.calibration_mode === 'string' ? pose.calibration_mode.trim() : '';
  if (calibrationMode) {
    details.push(`${merged.calibrationMode}: ${resolveCalibrationModeLabel(calibrationMode, merged)}`);
  }

  return {
    text,
    tooltip: details.join(' · '),
    tierBadge,
  };
}
