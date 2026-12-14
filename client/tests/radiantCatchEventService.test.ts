import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const backendHandler = vi.fn();
vi.mock('@/utils/backendEvent', () => ({
  subscribeBackendEvent: vi.fn((_name, handler) => {
    backendHandler.mockImplementation(handler);
    return vi.fn();
  }),
}));
vi.mock('@/services/wsService', () => ({
  onAgentEvent: vi.fn(() => vi.fn()),
}));
vi.mock('@/utils/logger', () => ({
  loggers: {
    app: {
      debug: vi.fn(),
      warn: vi.fn(),
    },
  },
}));

const event = {
  v: 1,
  event_id: '1d8ee7b79ce34f92bbf2281c64ec93ab',
  kind: 'fishing.radiant_catch',
  occurred_at: '2026-12-12T16:08:01.284+08:00',
  instance_id: 'maapetit',
  data: { mode: 'coastal', fish_name: '青鱼', cast_index: 12 },
};

describe('radiant catch event service', () => {
  beforeEach(() => {
    backendHandler.mockReset();
  });

  afterEach(async () => {
    const service = await import('@/services/radiantCatchEventService');
    service.resetRadiantCatchEventServiceForTests();
    vi.resetModules();
  });

  it('fans out a valid event once and ignores a repeated event id', async () => {
    const service = await import('@/services/radiantCatchEventService');
    const listener = vi.fn();
    service.subscribeRadiantCatch(listener);
    service.subscribeRadiantCatch(listener);

    backendHandler(event);
    backendHandler(event);

    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith(event);
  });

  it('drops malformed events and isolates throwing listeners', async () => {
    const service = await import('@/services/radiantCatchEventService');
    const good = vi.fn();
    service.subscribeRadiantCatch(() => {
      throw new Error('listener failed');
    });
    service.subscribeRadiantCatch(good);

    backendHandler({ ...event, data: { ...event.data, mode: 'spot' } });
    expect(good).not.toHaveBeenCalled();

    backendHandler(event);
    expect(good).toHaveBeenCalledOnce();
  });
});
