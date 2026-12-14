import type { PresetItem } from '@/types/interface';

const STARTER_PRESET_ORDER = ['DailyClaims', 'InlandLakeFishing', 'CoastalFishing', 'AutoCook'] as const;

export function getStarterPresets(all: readonly PresetItem[]) {
  const byName = new Map(all.map((preset) => [preset.name, preset]));
  const starter = STARTER_PRESET_ORDER.map((name) => byName.get(name)).filter(
    (preset): preset is PresetItem => Boolean(preset),
  );
  return starter.length ? starter : all;
}

export function buildInitialPresetSelection(presets: readonly PresetItem[]): Record<string, boolean> {
  const selection: Record<string, boolean> = {};
  const recommendedName = presets.find((p) => p.name === 'DailyClaims')?.name ?? presets[0]?.name;
  for (const preset of presets) {
    selection[preset.name] = preset.name === recommendedName;
  }
  return selection;
}
