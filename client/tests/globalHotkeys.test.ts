import { afterEach, describe, expect, it, vi } from 'vitest';
import { bindGlobalHotkeys, isGlobalHotkeyActive } from '@/services/globalHotkeys';

const native = vi.hoisted(() => ({
  register: vi.fn(),
  unregister: vi.fn().mockResolvedValue(undefined),
  invoke: vi.fn().mockResolvedValue(undefined),
  listen: vi.fn(),
}));
vi.mock('@tauri-apps/plugin-global-shortcut', () => native);
vi.mock('@tauri-apps/api/core', () => native);
vi.mock('@tauri-apps/api/event', () => native);
vi.mock('@/utils/logger', () => ({ loggers: { app: { info: vi.fn(), error: vi.fn() } } }));

const defaults = { start: 'F10', stop: 'F11', toggleDialogue: 'F9' };
let dispose: (() => void) | undefined;

afterEach(async () => {
  if (dispose) {
    const count = native.unregister.mock.calls.length;
    dispose();
    await vi.waitFor(() => expect(native.unregister.mock.calls.length).toBeGreaterThan(count));
  }
  vi.clearAllMocks();
});

describe('global hotkeys', () => {
  it('keeps stop and assist active when start is taken, leaving start for local handling', async () => {
    native.register.mockRejectedValueOnce(new Error('HotKey already registered: F10'));
    const trigger = vi.fn();
    const report = vi.fn();
    dispose = bindGlobalHotkeys(defaults, trigger, report);
    await vi.waitFor(() =>
      expect(report).toHaveBeenCalledWith(expect.objectContaining({ combo: 'F10', conflict: true })),
    );
    expect(native.register.mock.calls.map(([key]) => key)).toEqual(['F10', 'F11', 'F9']);
    expect(isGlobalHotkeyActive('F10')).toBe(false);
    expect(isGlobalHotkeyActive('F11')).toBe(true);
    expect(isGlobalHotkeyActive('F9')).toBe(true);
    for (const [, handler] of native.register.mock.calls.slice(1)) {
      handler({ state: 'Pressed' });
      handler({ state: 'Released' });
    }
    expect(trigger.mock.calls).toEqual([['stop'], ['toggleDialogue']]);
  });

  it('waits for pending registration and cleanup before rebinding, ignoring stale events', async () => {
    let finish!: () => void;
    native.register.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    );
    const stale = vi.fn();
    dispose = bindGlobalHotkeys(defaults, stale, stale);
    await vi.waitFor(() => expect(native.register).toHaveBeenCalledOnce());
    dispose();
    const report = vi.fn();
    dispose = bindGlobalHotkeys({ ...defaults, start: 'Ctrl+F8' }, vi.fn(), report);
    finish();
    await vi.waitFor(() => expect(report).toHaveBeenCalledWith(null));
    expect(native.unregister).toHaveBeenCalledWith('F10');
    expect(native.unregister.mock.invocationCallOrder[0]).toBeLessThan(
      native.register.mock.invocationCallOrder[1],
    );
    expect(native.register.mock.calls.map(([key]) => key)).toEqual([
      'F10', 'CommandOrControl+F8', 'F11', 'F9',
    ]);
    native.register.mock.calls[0][1]({ state: 'Pressed' });
    expect(stale).not.toHaveBeenCalled();
    expect(isGlobalHotkeyActive('F10')).toBe(false);
    expect(isGlobalHotkeyActive('Ctrl+F8')).toBe(true);
  });

  it('binds mouse buttons despite keyboard errors and clears them on disable', async () => {
    native.register.mockRejectedValueOnce('invalid key');
    const unlisten = vi.fn();
    native.listen.mockResolvedValueOnce(unlisten);
    const trigger = vi.fn();
    const report = vi.fn();
    dispose = bindGlobalHotkeys({ ...defaults, toggleDialogue: 'MouseX1' }, trigger, report);
    await vi.waitFor(() => expect(report).toHaveBeenCalledOnce());
    expect(native.invoke).toHaveBeenCalledWith('set_mouse_hotkeys', {
      bindings: [{ action: 'toggleDialogue', vk: 5 }],
    });
    const handler = native.listen.mock.calls[0][1];
    handler({ payload: 'toggleDialogue' });
    dispose();
    dispose = undefined;
    handler({ payload: 'toggleDialogue' });
    expect(trigger.mock.calls).toEqual([['toggleDialogue']]);
    await vi.waitFor(() => expect(native.unregister).toHaveBeenCalledWith('F11'));
    expect(unlisten).toHaveBeenCalledOnce();
    expect(native.invoke).toHaveBeenLastCalledWith('set_mouse_hotkeys', { bindings: [] });
  });

  it('still releases other keys if one unregister fails', async () => {
    const report = vi.fn();
    native.unregister.mockRejectedValueOnce(new Error('already removed'));
    dispose = bindGlobalHotkeys(defaults, vi.fn(), report);
    await vi.waitFor(() => expect(report).toHaveBeenCalledWith(null));
    dispose();
    dispose = undefined;
    expect(isGlobalHotkeyActive('F11')).toBe(false);
    await vi.waitFor(() =>
      expect(native.unregister.mock.calls).toEqual([['F10'], ['F11'], ['F9']]),
    );
  });

  it('preserves start priority for duplicate keys', async () => {
    const trigger = vi.fn();
    const report = vi.fn();
    dispose = bindGlobalHotkeys({ ...defaults, stop: 'F10' }, trigger, report);
    await vi.waitFor(() => expect(report).toHaveBeenCalledWith(null));
    expect(native.register.mock.calls.map(([key]) => key)).toEqual(['F10', 'F9']);
    native.register.mock.calls[0][1]({ state: 'Pressed' });
    expect(trigger).toHaveBeenCalledWith('start');
  });

  it('registers the independent minimap edit shortcut without enabling task hotkeys', async () => {
    const trigger = vi.fn();
    const report = vi.fn();
    dispose = bindGlobalHotkeys({ minimapEdit: 'Alt+Shift+M' }, trigger, report);
    await vi.waitFor(() => expect(report).toHaveBeenCalledWith(null));
    expect(native.register).toHaveBeenCalledOnce();
    const [combo, handler] = native.register.mock.calls[0];
    expect(combo).toBe('Alt+Shift+M');
    handler({ state: 'Pressed' });
    handler({ state: 'Released' });
    expect(trigger.mock.calls).toEqual([['minimapEdit']]);
  });

  it('keeps a conflicting task shortcut ahead of the minimap binding', async () => {
    const trigger = vi.fn();
    const report = vi.fn();
    dispose = bindGlobalHotkeys({ ...defaults, minimapEdit: 'f11' }, trigger, report);
    await vi.waitFor(() => expect(report).toHaveBeenCalledWith(null));
    expect(native.register.mock.calls.map(([combo]) => combo)).toEqual(['F10', 'F11', 'F9']);
    native.register.mock.calls[1][1]({ state: 'Pressed' });
    expect(trigger).toHaveBeenCalledWith('stop');
  });
});
