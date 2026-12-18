import { describe, expect, it } from 'vitest';
import { movementStepsSummary } from '@/utils/movementSteps';

describe('movement steps option preview summary', () => {
  it('summarizes the default custom movement steps without exposing raw JSON', () => {
    expect(movementStepsSummary('[["backward","0.7"],["right","1"]]')).toEqual({
      count: 2,
      time: 1.7,
    });
  });

  it('ignores disabled steps in total time and keeps step count', () => {
    expect(movementStepsSummary('[["forward","1.25"],["off","bad"],["wait","0.5"]]')).toEqual({
      count: 3,
      time: 1.75,
    });
  });

  it('returns null for malformed or invalid steps', () => {
    for (const value of ['invalid', '[] trailing', '[["forward","0"]]', '[["Esc","1"]]']) {
      expect(movementStepsSummary(value)).toBeNull();
    }
  });

  it('summarizes an empty list as zero steps', () => {
    expect(movementStepsSummary('[]')).toEqual({ count: 0, time: 0 });
  });
});
