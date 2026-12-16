import { describe, expect, it } from 'vitest';
import { resolveMinimapStatus } from '@/windows/minimapStatus';
import type { MinimapSnapshot } from '@/windows/minimapTypes';

const labels = { idle: '空闲', noCache: '暂无岛屿地图缓存，请先运行自动化任务「岛屿地图初始化」' };

function snapshot(patch: Partial<MinimapSnapshot> = {}): MinimapSnapshot {
  return {
    schema_version: 1,
    updated_at_ms: 1,
    active: false,
    task_name: '',
    phase: 'idle',
    status_text: '',
    island_id: '',
    planet_name: '',
    pano_w: 0,
    pano_h: 0,
    tile_px: 0,
    pose: null,
    current_path: [],
    remaining_route_ids: [],
    current_target_id: null,
    progress: { done: 0, total: 0, plain_done: 0, fruit_done: 0, shaken: 0, skipped: 0 },
    trees: [],
    overrides_revision: 0,
    ...patch,
  };
}

describe('resolveMinimapStatus', () => {
  it('tells the user to run the automated task when no cache exists', () => {
    expect(resolveMinimapStatus(null, '', undefined, '', labels)).toBe(labels.noCache);
    expect(resolveMinimapStatus(snapshot({ phase: 'ready' }), '', undefined, '', labels)).toBe(labels.noCache);
  });

  it('falls back to the snapshot planet after an island was initialised', () => {
    const fresh = snapshot({ island_id: 'home_abc', planet_name: '禾夏', phase: 'ready' });
    // 悬浮窗在初始化前打开时，岛屿列表仍是空的，但快照已带出新岛名。
    expect(resolveMinimapStatus(fresh, '', undefined, '', labels)).toBe('禾夏 (空闲)');
    expect(resolveMinimapStatus(fresh, '', '梨子', '', labels)).toBe('梨子 (空闲)');
    // 初始化完成发布的摘要（如「梨子 (136)」）比通用「空闲」更有信息量。
    expect(resolveMinimapStatus({ ...fresh, status_text: '梨子 (136)' }, '', undefined, '', labels)).toBe('梨子 (136)');
  });

  it('shows the live task status while active and gives notices priority', () => {
    const active = snapshot({ active: true, phase: 'navigating', status_text: '前往 (12,34)', planet_name: '禾夏' });
    expect(resolveMinimapStatus(active, '', undefined, '', labels)).toBe('前往 (12,34)');
    expect(resolveMinimapStatus(active, '', undefined, '截图已保存', labels)).toBe('截图已保存');
    expect(resolveMinimapStatus(snapshot({ active: true, phase: 'navigating' }), '', undefined, '', labels)).toBe('navigating');
  });

  it('does not bleed island A status into island B preview', () => {
    const islandA = snapshot({
      island_id: 'home_a', planet_name: '禾夏', phase: 'ready', status_text: '禾夏 (136)',
    });
    // 用户切换到岛 B，但岛屿列表尚未刷新出 B 的元数据：宁可显示无缓存，也不借用 A 的摘要。
    expect(resolveMinimapStatus(islandA, 'home_b', undefined, '', labels)).toBe(labels.noCache);
    // 岛屿列表刷新后则显示当前选中岛的空闲态。
    expect(resolveMinimapStatus(islandA, 'home_b', '梨子', '', labels)).toBe('梨子 (空闲)');
    // 预览岛与快照同岛时仍可使用快照摘要。
    expect(resolveMinimapStatus(islandA, 'home_a', '禾夏', '', labels)).toBe('禾夏 (136)');
  });

  it('does not treat a planet name without an island id as a cached island', () => {
    expect(resolveMinimapStatus(snapshot({ planet_name: '禾夏' }), '', undefined, '', labels)).toBe(labels.noCache);
  });
});
