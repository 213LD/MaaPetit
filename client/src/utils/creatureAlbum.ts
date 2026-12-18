import { creatureSets, creatures, type Creature, type CreatureKind } from './handbookCreatures';

// Snowfall, grouped / default / ascending. Set IDs do not follow the in-game order.
const setOrder: Record<CreatureKind, readonly string[]> = {
  fish: ['94026', '94027', '94007', '94004', '94009', '94003', '94001', '94005', '94006', '94010', '94011'],
  insect: ['94028', '94022', '94024', '94023', '94020', '94018', '94019', '94021', '94025'],
  shore: ['94029', '94016', '94014', '94012', '94013', '94015', '94017'],
};

export const albumKinds: readonly CreatureKind[] = ['fish', 'insect', 'shore'];
export const albumKindLabel = { fish: 'album.fish', insect: 'album.land', shore: 'album.star' } as const;

// Numeric IDs follow the observed slot order; the source array can put additions out of order.
export function compareAlbumSlots(a: Creature, b: Creature) {
  return Number(a.id) - Number(b.id);
}

// Build slots from the complete catalog. New sets follow the known sets in their category.
export function indexCreatureAlbum(catalog: readonly Creature[]) {
  return albumKinds.flatMap((kind) => {
    const groups = new Map<string | null, Creature[]>(setOrder[kind].map((id) => [id, []]));
    for (const item of catalog) {
      if (item.kind !== kind) continue;
      const members = groups.get(item.set);
      if (members) members.push(item);
      else groups.set(item.set, [item]);
    }
    return [...groups].filter(([, members]) => members.length).map(([id, members]) => ({
      kind,
      id,
      names: id ? creatureSets.get(id)?.names : undefined,
      slots: members.sort(compareAlbumSlots).map((item, index) => ({ item, number: index + 1 })),
    }));
  });
}

const album = indexCreatureAlbum(creatures);

export function filterCreatureAlbum(visible: readonly Creature[], owned: ReadonlySet<string>) {
  const ids = new Set(visible.map((item) => item.id));
  return album.map((group) => ({
    ...group,
    total: group.slots.length,
    collected: group.slots.filter(({ item }) => owned.has(item.id)).length,
    slots: group.slots.filter(({ item }) => ids.has(item.id)),
  })).filter((group) => group.slots.length > 0);
}
