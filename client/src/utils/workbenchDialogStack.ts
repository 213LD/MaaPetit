export type WorkbenchDialogStackAction<T> =
  | { type: 'push'; entry: T }
  | { type: 'back' }
  | { type: 'close' };

export function workbenchDialogStackReducer<T>(
  stack: readonly T[],
  action: WorkbenchDialogStackAction<T>,
): T[] {
  switch (action.type) {
    case 'push':
      return [...stack, action.entry];
    case 'back':
      return stack.length > 1 ? stack.slice(0, -1) : [...stack];
    case 'close':
      return [];
  }
}
