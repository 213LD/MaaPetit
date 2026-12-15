import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

class MockWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances: MockWebSocket[] = [];

  readyState = MockWebSocket.CONNECTING;
  url: string;
  private listeners = new Map<string, Set<(event: unknown) => void>>();

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
  }

  addEventListener(type: string, cb: (event: unknown) => void) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(cb);
  }

  removeEventListener(type: string, cb: (event: unknown) => void) {
    this.listeners.get(type)?.delete(cb);
  }

  emit(type: string, extra: Record<string, unknown> = {}) {
    const event = { currentTarget: this, ...extra };
    for (const cb of [...(this.listeners.get(type) ?? [])]) {
      cb(event);
    }
  }

  close() {
    this.readyState = MockWebSocket.CLOSED;
  }
}

vi.mock('@/utils/logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

describe('wsService (Issue #208)', () => {
  const reloadMock = vi.fn();

  beforeEach(() => {
    vi.useFakeTimers();
    MockWebSocket.instances = [];
    reloadMock.mockReset();
    vi.stubGlobal('WebSocket', MockWebSocket);
    vi.stubGlobal('window', {
      location: {
        protocol: 'http:',
        hostname: '127.0.0.1',
        host: '127.0.0.1:12701',
        reload: reloadMock,
      },
    });
  });

  afterEach(async () => {
    const wsService = await import('@/services/wsService');
    wsService.disconnect();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.resetModules();
  });

  it('keeps the browser origin and stops reconnecting after logout', async () => {
    const wsService = await import('@/services/wsService');
    vi.stubGlobal('window', { location: { protocol: 'https:', host: 'host.local:8443', reload: reloadMock } });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 401 })));
    wsService.connect();
    const socket = MockWebSocket.instances[0];
    expect(socket.url).toBe('wss://host.local:8443/api/ws');
    socket.emit('open');
    socket.emit('close', { code: 1006 });
    wsService.disconnect();
    await vi.advanceTimersByTimeAsync(5000);
    expect(reloadMock).not.toHaveBeenCalled();
    expect(MockWebSocket.instances).toHaveLength(1);
  });

  it('ignores stale socket events and resets state on disconnect so reconnect does not reload', async () => {
    const wsService = await import('@/services/wsService');
    wsService.connect();
    const first = MockWebSocket.instances[0];
    first.readyState = MockWebSocket.OPEN;
    first.emit('open');
    expect(wsService.isConnected()).toBe(true);

    // Explicit disconnect resets hasEverConnected & unbinds first socket
    wsService.disconnect();
    expect(wsService.isConnected()).toBe(false);

    // Reconnect should NOT trigger window.location.reload()
    wsService.connect();
    const second = MockWebSocket.instances[1];
    second.readyState = MockWebSocket.OPEN;
    second.emit('open');
    expect(reloadMock).not.toHaveBeenCalled();

    // Delayed close from stale first socket must not tear down second socket
    first.emit('close', { code: 1006 });
    expect(wsService.isConnected()).toBe(true);
  });

  it('forwards structured agent events to every subscriber', async () => {
    const wsService = await import('@/services/wsService');
    const received: unknown[] = [];
    const unsubscribe = wsService.onAgentEvent((payload) => received.push(payload));

    wsService.connect();
    const sock = MockWebSocket.instances[0];
    sock.readyState = MockWebSocket.OPEN;
    sock.emit('open');
    const payload = { v: 1, kind: 'fishing.radiant_catch' };
    sock.emit('message', {
      data: JSON.stringify({ type: 'maa-agent-event', payload }),
    });

    expect(received).toEqual([payload]);
    unsubscribe();
  });

  it('isolates subscriber errors in message dispatch, onClose, and onConnectionStatus replay', async () => {
    const wsService = await import('@/services/wsService');
    const received: string[] = [];

    const unsubBadMsg = wsService.onStateChanged(() => {
      throw new Error('boom');
    });
    const unsubGoodMsg = wsService.onStateChanged((id, kind) => {
      received.push(`${id}:${kind}`);
    });

    wsService.connect();
    const sock = MockWebSocket.instances[0];
    sock.readyState = MockWebSocket.OPEN;
    sock.emit('open');

    sock.emit('message', {
      data: JSON.stringify({ type: 'state-changed', payload: { instance_id: 'i1', kind: 'task' } }),
    });
    expect(received).toEqual(['i1:task']);

    // Late subscriber that throws during immediate replay must still return unsub function
    const unsubThrowingStatus = wsService.onConnectionStatus(() => {
      throw new Error('replay boom');
    });
    expect(typeof unsubThrowingStatus).toBe('function');

    // Unexpected close must still schedule reconnect despite throwing status handler
    const statusEvents: boolean[] = [];
    const unsubGoodStatus = wsService.onConnectionStatus((c) => statusEvents.push(c));
    sock.emit('close', { code: 1006 });
    expect(statusEvents).toContain(false);

    await vi.advanceTimersByTimeAsync(1100);
    expect(MockWebSocket.instances.length).toBe(2);

    unsubBadMsg();
    unsubGoodMsg();
    unsubThrowingStatus();
    unsubGoodStatus();
  });
});
