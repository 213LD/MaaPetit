import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { buildInitialPresetSelection, getStarterPresets } from '@/utils/starterPresets';
import type { PresetItem } from '@/types/interface';

it('offers pond fishing second in onboarding and selects only Daily Claims', () => {
  const source = readFileSync(new URL('../../tasks/Presets.json', import.meta.url), 'utf8');
  const presets = getStarterPresets(JSON.parse(source).preset as PresetItem[]);
  expect(presets.map((p) => p.name)).toEqual(['DailyClaims', 'InlandLakeFishing', 'CoastalFishing', 'AutoCook']);
  expect(buildInitialPresetSelection(presets)).toEqual({
    DailyClaims: true, InlandLakeFishing: false, CoastalFishing: false, AutoCook: false,
  });
  expect(presets[1].task).toEqual([
    { name: 'fishing_inland_lake', enabled: true }, { name: 'close_game', enabled: false },
  ]);
});
