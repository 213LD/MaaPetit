import { describe, expect, it } from 'vitest';
import { albumKinds, filterCreatureAlbum, indexCreatureAlbum } from '@/utils/creatureAlbum';
import { creatureById, creatureKinds, creatures, createDefaultCreatureFilters, filterCreatures } from '@/utils/handbookCreatures';

describe('grouped creature album', () => {
  it('keeps the original search categories separate from game album order', () => {
    expect(creatureKinds).toEqual(['fish', 'shore', 'insect']);
    expect(albumKinds).toEqual(['fish', 'insect', 'shore']);
    expect([...new Set(indexCreatureAlbum(creatures).map((group) => group.kind))]).toEqual(albumKinds);
  });

  it('keeps all catalog entries exactly once in game order without changing the original array', () => {
    const original = creatures.map((c) => c.id);
    const groups = indexCreatureAlbum(creatures);
    expect(groups.map((g) => g.id)).toEqual([
      '94026', '94027', '94007', '94004', '94009', '94003', '94001', '94005', '94006', '94010', '94011',
      '94028', '94022', '94024', '94023', '94020', '94018', '94019', '94021', '94025',
      '94029', '94016', '94014', '94012', '94013', '94015', '94017',
    ]);
    const ids = groups.flatMap((g) => g.slots.map(({ item }) => item.id));
    expect(ids.sort()).toEqual([...original].sort());
    expect(creatures.map((c) => c.id)).toEqual(original);
    expect(groups.find((g) => g.id === '94001')?.slots[12].item.id).toBe('41260');
  });

  it('preserves the original slot and full progress across missing-only and search filters', () => {
    const owned = new Set(['43072', '43112']);
    const filters = createDefaultCreatureFilters();
    const matches = filterCreatures({ ...filters, query: '拟海螯虾', progress: 'missing' }, owned);
    const groups = filterCreatureAlbum(matches, owned);
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ id: '94029', total: 12, collected: 2, slots: [{ number: 9, item: { id: '43118' } }] });
    expect(filterCreatureAlbum(matches, new Set([...owned, '43118']))[0].collected).toBe(3);
    expect(filterCreatureAlbum([], owned)).toEqual([]);
  });

  it('places new and ungrouped entries after known sets without mixing categories', () => {
    const fish = creatureById.get('41260')!;
    const groups = indexCreatureAlbum([
      { ...fish, id: '21', set: 'new' }, { ...fish, id: '3', set: 'new' },
      { ...fish, id: '7', set: null }, creatureById.get('43118')!, fish,
    ]);
    expect(groups.map((g) => g.id)).toEqual(['94001', 'new', null, '94029']);
    expect(groups[1].slots.map(({ item }) => item.id)).toEqual(['3', '21']);
  });
});
