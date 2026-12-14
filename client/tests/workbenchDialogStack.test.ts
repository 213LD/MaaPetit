import { describe, expect, it } from 'vitest';
import { workbenchDialogStackReducer } from '@/utils/workbenchDialogStack';

describe('workbench dialog navigation stack', () => {
  it('returns to the exact previous route entry and clears the flow on close', () => {
    const first = { type: 'neighbor', id: 'friend-1', selectedTab: 'gifts' };
    const second = { type: 'cooking', id: 'recipe-1' };
    const third = { type: 'starsea', id: 'islet-1', highlight: 'creature-1' };

    const stack = workbenchDialogStackReducer(
      workbenchDialogStackReducer(
        workbenchDialogStackReducer([], { type: 'push', entry: first }),
        { type: 'push', entry: second },
      ),
      { type: 'push', entry: third },
    );

    const returned = workbenchDialogStackReducer(stack, { type: 'back' });
    expect(returned).toEqual([first, second]);
    expect(returned[0]).toBe(first);
    expect(returned[1]).toBe(second);
    expect(workbenchDialogStackReducer(returned, { type: 'close' })).toEqual([]);
  });

  it('keeps the root entry when backing out of a single workbench', () => {
    const root = { type: 'crop', tab: 'market' };
    expect(workbenchDialogStackReducer([root], { type: 'back' })).toEqual([root]);
  });
});
