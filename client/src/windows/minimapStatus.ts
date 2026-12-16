/** 悬浮小地图状态栏文案解析（纯函数，便于回归空闲态与无缓存态的判定）。 */
import type { MinimapSnapshot } from './minimapTypes';

export interface MinimapStatusLabels {
  idle: string;
  noCache: string;
}

export function resolveMinimapStatus(
  snapshot: Pick<MinimapSnapshot, 'active' | 'status_text' | 'phase' | 'planet_name' | 'island_id'> | null,
  activeIslandId: string,
  cachedPlanetName: string | undefined,
  captureNotice: string,
  labels: MinimapStatusLabels,
): string {
  if (captureNotice) return captureNotice;
  if (snapshot?.active) return snapshot.status_text || snapshot.phase;
  // 悬浮窗可能在岛屿初始化之前就打开：岛屿列表是启动快照，此时以快照自带的岛名/摘要兜底。
  // 多岛预览时必须先确认快照与当前选中岛一致，否则会拿岛 A 的完成摘要顶替岛 B 的空闲态。
  const sameIsland = !activeIslandId || !snapshot?.island_id || snapshot.island_id === activeIslandId;
  if (sameIsland && snapshot?.island_id && snapshot.status_text) return snapshot.status_text;
  const planet = cachedPlanetName || (sameIsland && snapshot?.island_id ? snapshot.planet_name : '');
  return planet ? `${planet} (${labels.idle})` : labels.noCache;
}
