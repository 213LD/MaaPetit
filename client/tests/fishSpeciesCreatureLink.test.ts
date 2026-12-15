import { expect, it } from 'vitest';

import { creatureById, creatures, findFishCreatureId } from '@/utils/handbookCreatures';

const fishCreatures = creatures.filter((creature) => creature.kind === 'fish');

it('resolves every handbook fish back to its own entry', () => {
  for (const creature of fishCreatures) {
    expect(findFishCreatureId(creature.names['zh-CN']), creature.id).toBe(creature.id);
  }
});

it('keeps the resolved entry a fish of the handbook', () => {
  const id = findFishCreatureId('红纹刺鳅');

  expect(id).toBeDefined();
  expect(creatureById.get(id!)?.kind).toBe('fish');
});

it('normalizes OCR aliases before matching', () => {
  const canonical = findFishCreatureId('赤魟');

  expect(canonical).toBeDefined();
  expect(findFishCreatureId('赤红')).toBe(canonical);
});

it('ignores surrounding whitespace', () => {
  expect(findFishCreatureId('  红纹刺鳅  ')).toBe(findFishCreatureId('红纹刺鳅'));
});

it('returns nothing for unknown or empty names', () => {
  expect(findFishCreatureId('不存在的鱼')).toBeUndefined();
  expect(findFishCreatureId('')).toBeUndefined();
  expect(findFishCreatureId('   ')).toBeUndefined();
});
