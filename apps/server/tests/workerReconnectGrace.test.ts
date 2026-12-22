import { describe, expect, it, vi } from 'vitest';
import type { FastifyBaseLogger } from 'fastify';
import { WorkerHub } from '../src/ws/workerHub.js';

/**
 * 断线宽限状态机单测：
 * - 断开后先进入 reconnecting，不立即中断；
 * - 宽限内重连回到 online，不广播 offline；
 * - 宽限到期才走 offline 兜底。
 * 这里用最小 fake DbContext/ClientHub，避免起完整 Hub + Worker。
 */
function createFakeHub(graceMs: number) {
  const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
  const dbQuery = async (sql: string) => {
    if (sql.includes('INSERT INTO worker_nodes')) return [{ id: 'node-1', install_id: null }];
    return [];
  };
  const dbContext = {
    driver: 'pglite',
    query: dbQuery,
    withTransaction: async <T>(fn: (tx: { query: typeof dbQuery }) => Promise<T>) =>
      fn({ query: dbQuery }),
  } as unknown as ConstructorParameters<typeof WorkerHub>[0]['dbContext'];
  const clientHub = {
    broadcastToRole: (
      _role: string,
      type: string,
      payload: Record<string, unknown>
    ) => {
      events.push({ type, payload });
    },
  } as unknown as ConstructorParameters<typeof WorkerHub>[0]['clientHub'];
  const logger = {
    warn: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
  } as unknown as FastifyBaseLogger;
  const hub = new WorkerHub({
    dbContext,
    clientHub,
    logger,
    workerToken: 'test-token',
    graceMs,
  });
  // 模拟“已经在线”的初始状态，直接驱动私有状态机
  (hub as unknown as { online: boolean }).online = true;
  (hub as unknown as { connectionState: string }).connectionState = 'online';
  (hub as unknown as { nodeId: string }).nodeId = 'node-1';
  (hub as unknown as { nodeKey: string }).nodeKey = 'primary-pc';
  return { hub, events };
}

describe('WorkerHub 断线宽限', () => {
  it('断开后先 reconnecting，宽限到期才 offline', async () => {
    const { hub, events } = createFakeHub(30);
    (
      hub as unknown as { handleWorkerDisconnect: (reason: string) => void }
    ).handleWorkerDisconnect('socket_closed');

    expect(hub.getConnectionState()).toBe('reconnecting');
    expect(hub.isOnline()).toBe(false);
    expect(events[0]).toMatchObject({
      type: 'worker.status',
      payload: { state: 'reconnecting', online: false, graceRemainingMs: 30 },
    });

    await new Promise((resolve) => setTimeout(resolve, 65));

    expect(hub.getConnectionState()).toBe('offline');
    expect(
      events.some(
        (event) =>
          event.type === 'worker.status' && event.payload.state === 'offline'
      )
    ).toBe(true);
  });

  it('宽限内重连回到 online，不再广播 offline', async () => {
    const { hub, events } = createFakeHub(100);
    (
      hub as unknown as { handleWorkerDisconnect: (reason: string) => void }
    ).handleWorkerDisconnect('socket_closed');

    const sync = vi.spyOn(hub, 'callWorkerRpc').mockResolvedValue({ authorizedDirs: [] });
    const socket = { readyState: 1, close: vi.fn() };
    await (
      hub as unknown as {
        handleWorkerHello: (
          socket: unknown,
          payload: Record<string, unknown>
        ) => Promise<void>;
      }
    ).handleWorkerHello(socket, {
      nodeKey: 'primary-pc',
      hostname: 'test-pc',
      platform: 'win32',
      agents: {},
      authorizedDirs: [],
    });
    expect(sync).toHaveBeenCalledWith('projects.sync_dirs', {
      authorizedDirs: [], sessionPermissions: {}, registrationComplete: true,
      authorizationVersion: expect.any(Number),
    });
    sync.mockRestore();

    expect(hub.getConnectionState()).toBe('online');
    expect(hub.isOnline()).toBe(true);

    await new Promise((resolve) => setTimeout(resolve, 140));

    expect(hub.getConnectionState()).toBe('online');
    expect(
      events.some(
        (event) =>
          event.type === 'worker.status' && event.payload.state === 'offline'
      )
    ).toBe(false);
  });
});
