import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  NBotWsClient,
  type WsConnectionState,
} from '../src/lib/wsClient';

class FakeWs {
  static instances: FakeWs[] = [];
  readyState = 0;
  sent: string[] = [];
  closedWith: number | null = null;
  onopen?: () => void;
  onmessage?: (ev: { data: string }) => void;
  onclose?: (ev: { code: number }) => void;

  constructor(public url: string) {
    FakeWs.instances.push(this);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(code = 1000): void {
    this.closedWith = code;
    this.readyState = 3;
  }

  open(): void {
    this.readyState = 1;
    this.onopen?.();
  }

  pong(payload: unknown): void {
    this.onmessage?.({ data: JSON.stringify({ type: 'pong', payload }) });
  }

  serverClose(code = 1006): void {
    this.readyState = 3;
    this.onclose?.({ code });
  }
}

describe('M1 S4 NBotWsClient 连接状态与探活', () => {
  const originalVisibility = Object.getOwnPropertyDescriptor(
    document,
    'visibilityState'
  );

  beforeEach(() => {
    FakeWs.instances = [];
    vi.useFakeTimers();
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'visible',
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    if (originalVisibility) {
      Object.defineProperty(document, 'visibilityState', originalVisibility);
    } else {
      delete (document as unknown as { visibilityState?: string })
        .visibilityState;
    }
  });

  it('connecting → online → syncing → online，并能订阅状态', () => {
    const states: WsConnectionState[] = [];
    const client = new NBotWsClient({
      token: 'test-token',
      onRevoked: vi.fn(),
      WebSocketImpl: FakeWs as unknown as typeof WebSocket,
    });
    const unsubscribe = client.subscribeState((state) => states.push(state));

    client.connect();
    expect(client.getState()).toBe('connecting');
    const socket = FakeWs.instances[0];
    expect(socket).toBeTruthy();

    socket.open();
    expect(client.getState()).toBe('online');
    expect(JSON.parse(socket.sent[0])).toEqual({
      type: 'auth',
      token: 'test-token',
    });

    client.setSyncing(true);
    expect(client.getState()).toBe('syncing');
    client.setSyncing(false);
    expect(client.getState()).toBe('online');

    socket.serverClose(1006);
    expect(client.getState()).toBe('offline');
    expect(states).toContain('connecting');
    expect(states).toContain('online');
    expect(states).toContain('syncing');

    unsubscribe();
    client.dispose();
  });

  it('回前台先 ping，pong 后不重连；无 pong 3 秒强制重连', () => {
    const client = new NBotWsClient({
      token: 'test-token',
      onRevoked: vi.fn(),
      WebSocketImpl: FakeWs as unknown as typeof WebSocket,
    });
    client.connect();
    const socket = FakeWs.instances[0];
    socket.open();

    // 第一次探活：收到匹配 nonce 的 pong，不应关闭
    document.dispatchEvent(new Event('visibilitychange'));
    const ping = JSON.parse(socket.sent[socket.sent.length - 1]) as {
      type: string;
      nonce: string;
    };
    expect(ping.type).toBe('ping');
    expect(ping.nonce).toBeTruthy();
    socket.pong({ nonce: ping.nonce });
    vi.advanceTimersByTime(3100);
    expect(socket.closedWith).toBeNull();
    expect(client.getState()).toBe('online');

    // 第二次探活：不回 pong，3 秒后应主动关闭并要求重连
    document.dispatchEvent(new Event('visibilitychange'));
    vi.advanceTimersByTime(3100);
    expect(socket.closedWith).toBe(4000);
    expect(client.getState()).toBe('offline');

    client.dispose();
  });

  it('旧服务端 pong 不带 nonce 时也视为探活成功', () => {
    const client = new NBotWsClient({
      token: 'test-token',
      onRevoked: vi.fn(),
      WebSocketImpl: FakeWs as unknown as typeof WebSocket,
    });
    client.connect();
    const socket = FakeWs.instances[0];
    socket.open();

    document.dispatchEvent(new Event('visibilitychange'));
    socket.pong({});
    vi.advanceTimersByTime(3100);
    expect(socket.closedWith).toBeNull();
    expect(client.getState()).toBe('online');

    client.dispose();
  });
});
