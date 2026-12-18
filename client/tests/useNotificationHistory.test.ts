import { afterEach, expect, it, vi } from 'vitest';
import { useNotificationHistory } from '@/components/settings/notification/useNotificationHistory';

const harness = vi.hoisted(() => ({
  cleanup: undefined as (() => void) | undefined,
  value: undefined as unknown,
  query: vi.fn(),
}));
vi.mock('react', () => ({
  useEffect: (setup: () => () => void) => { harness.cleanup = setup(); },
  useState: (initial: unknown) => {
    harness.value = initial;
    return [initial, (value: unknown) => {
      harness.value = typeof value === 'function' ? value(harness.value) : value;
    }];
  },
}));
vi.mock('@/services/hostClient', () => ({ query: harness.query }));
vi.mock('@/services/wsService', () => ({ onConnectionStatus: () => () => {} }));

function setup(visibilityState = 'visible') {
  const page = new EventTarget();
  vi.stubGlobal('window', Object.assign(page, { setInterval: vi.fn(), clearInterval: vi.fn() }));
  vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState }));
  useNotificationHistory();
  return page;
}

async function flush() {
  await Promise.resolve();
  await Promise.resolve();
}

afterEach(() => {
  harness.cleanup?.();
  harness.cleanup = undefined;
  harness.query.mockReset();
  vi.unstubAllGlobals();
});

it.each(['API GET /notifications/history failed (404)', 'Command notification_delivery_history not found'])(
  'falls back for an older host: %s', async error => {
    harness.query.mockRejectedValueOnce(error);
    setup();
    await flush();
    expect(harness.value).toEqual({ status: 'legacy' });
  },
);

it('keeps the newest snapshot on a late reply and a temporary error, then clears it on authorization loss', async () => {
  let finishOld!: (value: unknown) => void;
  const snapshot = { automatic: [], tests: [] };
  harness.query
    .mockReturnValueOnce(new Promise(resolve => { finishOld = resolve; }))
    .mockResolvedValueOnce(snapshot)
    .mockRejectedValueOnce(new Error('connection interrupted'))
    .mockRejectedValueOnce(new Error('API GET /notifications/history failed (401)'));
  const page = setup();
  page.dispatchEvent(new Event('focus'));
  await flush();
  finishOld({ automatic: [{}], tests: [] });
  await flush();
  expect(harness.value).toEqual({ status: 'ready', snapshot });
  page.dispatchEvent(new Event('focus'));
  await flush();
  expect(harness.value).toEqual({ status: 'ready', snapshot });
  page.dispatchEvent(new Event('focus'));
  await flush();
  expect(harness.value).toEqual({ status: 'unavailable' });
});

it('does not query while the page is hidden', () => {
  const page = setup('hidden');
  page.dispatchEvent(new Event('focus'));
  expect(harness.query).not.toHaveBeenCalled();
});
