import { describe, expect, it } from 'vitest';

import { buildBreedRecommendations } from '../src/utils/flowerBoard';
import { flowerKey } from '../src/utils/flowerHybrid';

describe('buildBreedRecommendations', () => {
  it('空库存没有任何推荐', () => {
    expect(buildBreedRecommendations({})).toEqual([]);
  });

  it('只填一个父本时不推荐', () => {
    const list = buildBreedRecommendations({ [flowerKey('daisy', 'white')]: 3 });
    expect(list).toEqual([]);
  });

  it('两个父本都有货时给出对应组合', () => {
    const list = buildBreedRecommendations({
      [flowerKey('daisy', 'white')]: 1,
      [flowerKey('daisy', 'yellow')]: 1,
    });
    const hit = list.find((item) => item.id === 'daisy:white+yellow->pastel_pink');
    expect(hit).toBeDefined();
    expect(hit?.result).toBe('pastel_pink');
    expect(hit?.selfCross).toBe(false);
  });

  it('自交需要两朵，只有一朵时不推荐', () => {
    const key = flowerKey('daisy', 'teal');
    expect(buildBreedRecommendations({ [key]: 1 })).toEqual([]);
    const list = buildBreedRecommendations({ [key]: 2 });
    const hit = list.find((item) => item.id === 'daisy:teal+teal->lime');
    expect(hit).toBeDefined();
    expect(hit?.selfCross).toBe(true);
  });

  it('推荐列表按家庭:父本+母本->子代去重', () => {
    const list = buildBreedRecommendations({
      [flowerKey('moon_rose', 'mauve')]: 4,
      [flowerKey('moon_rose', 'pink')]: 1,
      [flowerKey('moon_rose', 'blue')]: 1,
    });
    const ids = list.map((item) => item.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});
