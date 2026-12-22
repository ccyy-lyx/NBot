import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import { describe, expect, it } from 'vitest';
import {
  buildDefaultCapabilities,
  createWorkerRuntime,
  normalizeAgentEvent,
  type AgentEvent,
  type AgentRuntime,
  type AgentSession,
  type SessionOptions,
  type TurnInput,
} from '@nbot/worker';
import { createApp } from '../src/app.js';

async function waitFor<T>(
  fn: () => Promise<T | null | undefined>,
  timeoutMs = 10000
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 60));
  }
  throw new Error('等待条件超时');
}

describe('M1 S11/S12 Worker 安装身份与授权隔离', () => {
  const testMasterKey = 'nbot-m1s11-test-master-key-32bytes!';
  const testJwtSecret = 'nbot-m1s11-test-jwt-secret-32bytes!';
  const testWorkerToken = 'nbot-m1s11-worker-token-2026!';

  it('同名重装的新安装不继承旧工作区，旧会话保留只读', async () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'nbot-m1s11-'));
    const repoA = path.join(tmpBase, 'repo-a');
    const repoB = path.join(tmpBase, 'repo-b');
    fs.mkdirSync(repoA, { recursive: true });
    fs.mkdirSync(repoB, { recursive: true });

    const capabilities = buildDefaultCapabilities({
      agentId: 'codex',
      runtimeKind: 'codex-app-server',
      implementation: 'mock-m1s11',
      providerLabel: 'Codex',
      models: [{ id: 'mock-model', name: 'Mock Model' }],
      supportsResume: true,
    });

    const mockSession = (ref: string): AgentSession => ({
      externalRef: ref,
      runtimeKind: 'codex-app-server',
      implementation: 'mock-m1s11',
      async *send(_input: TurnInput): AsyncIterable<AgentEvent> {
        yield normalizeAgentEvent({ kind: 'done', content: '完成' });
      },
      async respondApproval() {},
      async respondQuestion() {},
      async cancel() {},
      async close() {},
      async listCapabilities() {
        return capabilities;
      },
    });

    const mockRuntime: AgentRuntime = {
      id: 'codex',
      runtimeKind: 'codex-app-server',
      implementation: 'mock-m1s11',
      async detect() {
        return { ready: true, version: 'mock-1' };
      },
      async openSession(_options: SessionOptions) {
        return mockSession('thread-m1s11');
      },
      async resumeSession(ref: string) {
        return mockSession(ref);
      },
      async listCapabilities() {
        return capabilities;
      },
    };

    const bundle = await createApp({
      databaseUrl: 'pglite://memory',
      logger: false,
      masterKey: testMasterKey,
      jwtSecret: testJwtSecret,
      workerToken: testWorkerToken,
    });
    let workerA: ReturnType<typeof createWorkerRuntime> | null = null;
    let workerB: ReturnType<typeof createWorkerRuntime> | null = null;

    try {
      const ownerRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/auth/setup-owner',
        payload: {
          username: 'owner_m1s11',
          displayName: '主人',
          password: 'Password#2026',
        },
      });
      const auth = {
        authorization: `Bearer ${ownerRes.json().data.accessToken as string}`,
      };

      const addr = await bundle.app.listen({ host: '127.0.0.1', port: 0 });
      const wsBase = addr.replace(/^http/, 'ws');

      workerA = createWorkerRuntime({
        hubWsUrl: `${wsBase}/ws/worker`,
        workerToken: testWorkerToken,
        nodeKey: 'primary-pc',
        installId: '00000000-0000-4000-8000-00000000a001',
        nbotHome: path.join(tmpBase, 'home-a'),
        authorizedDirs: [repoA],
        reconnectBaseDelayMs: 60_000,
        runtimes: [mockRuntime],
      });
      await workerA.start();
      const statusA = await waitFor(async () => {
        const res = await bundle.app.inject({
          method: 'GET',
          url: '/api/v1/code/status',
          headers: auth,
        });
        return res.json().data.online ? res.json().data : null;
      });

      const projectA = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/code/projects',
        headers: auth,
        payload: { name: 'repo-a', absPath: repoA },
      });
      expect(projectA.statusCode).toBe(201);
      const projectAId = projectA.json().data.id as string;

      const sessionA = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/code/sessions',
        headers: auth,
        payload: { projectId: projectAId, agentId: 'codex', permissionMode: 'approval' },
      });
      expect(sessionA.statusCode).toBe(201);
      const sessionAId = sessionA.json().data.id as string;

      workerB = createWorkerRuntime({
        hubWsUrl: `${wsBase}/ws/worker`,
        workerToken: testWorkerToken,
        nodeKey: 'primary-pc',
        installId: '00000000-0000-4000-8000-00000000b002',
        nbotHome: path.join(tmpBase, 'home-b'),
        authorizedDirs: [repoB],
        reconnectBaseDelayMs: 60_000,
        runtimes: [mockRuntime],
      });
      await workerB.start();
      const statusB = await waitFor(async () => {
        const res = await bundle.app.inject({
          method: 'GET',
          url: '/api/v1/code/status',
          headers: auth,
        });
        const data = res.json().data;
        return data.online && data.nodeId !== statusA.nodeId ? data : null;
      });

      expect(statusB.projects).toHaveLength(0);

      const createOnA = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/code/sessions',
        headers: auth,
        payload: { projectId: projectAId, agentId: 'codex', permissionMode: 'approval' },
      });
      expect(createOnA.statusCode).toBe(409);
      expect(createOnA.json().error.userMessage).toContain('另一台安装');

      const sendOnA = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/sessions/${sessionAId}/messages`,
        headers: auth,
        payload: { content: '不该派给新安装', clientMsgId: 'm1s11-msg-1' },
      });
      expect(sendOnA.statusCode).toBe(409);
      expect(sendOnA.json().error.userMessage).toContain('另一台安装');

      const history = await bundle.app.inject({
        method: 'GET',
        url: `/api/v1/code/sessions/${sessionAId}/messages`,
        headers: auth,
      });
      expect(history.statusCode).toBe(200);

      const projectB = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/code/projects',
        headers: auth,
        payload: { name: 'repo-b', absPath: repoB },
      });
      expect(projectB.statusCode).toBe(201);
      expect(projectB.json().data.workerNodeId).toBe(statusB.nodeId);

      const statusBAfter = await bundle.app.inject({
        method: 'GET',
        url: '/api/v1/code/status',
        headers: auth,
      });
      const projects = statusBAfter.json().data.projects as Array<{ id: string }>;
      expect(projects.map((p) => p.id)).toEqual([projectB.json().data.id]);

      await workerA.stop();
      workerA = null;
      const statusBStill = await bundle.app.inject({
        method: 'GET',
        url: '/api/v1/code/status',
        headers: auth,
      });
      expect(statusBStill.json().data.online).toBe(true);
    } finally {
      await workerB?.stop();
      await workerA?.stop();
      await bundle.app.close();
      fs.rmSync(tmpBase, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  it('S2 v3 握手：CLI 缺 authorizationSync / 1 / 2 / 字符串或未知值均在登记前拒绝，不替换在线连接', async () => {
    const bundle = await createApp({
      databaseUrl: 'pglite://memory',
      logger: false,
      workerToken: 'nbot-s2-v3-worker-token',
      masterKey: randomBytes(16).toString('hex'),
      jwtSecret: randomBytes(16).toString('hex'),
      enableBackupScheduler: false,
      workerGraceMs: 120,
    });
    const sockets: WebSocket[] = [];
    try {
      const addr = await bundle.app.listen({ host: '127.0.0.1', port: 0 });
      const wsUrl = `${addr.replace(/^http/, 'ws')}/ws/worker`;
      const connectRaw = async (): Promise<{
        ws: WebSocket;
        frames: Array<Record<string, unknown>>;
        closed: Promise<{ code: number }>;
      }> => {
        const ws = new WebSocket(wsUrl, {
          headers: { 'x-worker-token': 'nbot-s2-v3-worker-token' },
        });
        sockets.push(ws);
        const frames: Array<Record<string, unknown>> = [];
        const closed = new Promise<{ code: number }>((resolve) =>
          ws.once('close', (code) => resolve({ code }))
        );
        ws.on('message', (raw) => {
          const msg = JSON.parse(String(raw)) as {
            type?: string;
            reqId?: string;
            method?: string;
            payload?: Record<string, unknown>;
          };
          frames.push(msg as unknown as Record<string, unknown>);
          if (msg.type === 'rpc.request' && msg.reqId && ws.readyState === WebSocket.OPEN) {
            ws.send(
              JSON.stringify({
                type: 'rpc.response',
                reqId: msg.reqId,
                ok: true,
                data: {
                  authorizedDirs: Array.isArray(msg.payload?.authorizedDirs)
                    ? msg.payload.authorizedDirs
                    : [],
                  authorizationApplied: true,
                  status: 'recovered',
                },
              })
            );
          }
        });
        ws.on('error', () => undefined);
        await new Promise<void>((resolve, reject) => {
          ws.once('open', () => resolve());
          ws.once('error', reject);
        });
        return { ws, frames, closed };
      };

      const validInstallId = randomUUID();
      const valid = await connectRaw();
      valid.ws.send(
        JSON.stringify({
          type: 'worker.hello',
          payload: {
            installId: validInstallId,
            nodeKey: 'v3-valid',
            hostname: 'valid-pc',
            platform: 'win32',
            agents: {},
            authorizedDirs: [],
            authorizationSync: 3,
            dispatchProtocol: 1,
            receiptStoreId: randomUUID(),
          },
        })
      );
      await waitFor(async () =>
        bundle.workerHub.isQueueDispatchReady() ? true : null
      );
      const identityBefore = bundle.workerHub.captureCodeDispatchConnection()?.identity;
      expect(identityBefore).toBeTruthy();
      const nodeRowsBefore = await bundle.dbContext.query<{ count: string }>(
        'SELECT COUNT(*)::text AS count FROM worker_nodes'
      );

      const variants: Array<{ label: string; authorizationSync?: unknown }> = [
        { label: 'missing' },
        { label: '1', authorizationSync: 1 },
        { label: '2', authorizationSync: 2 },
        { label: 'string', authorizationSync: '3' },
        { label: 'unknown', authorizationSync: 4 },
      ];
      for (const variant of variants) {
        const raw = await connectRaw();
        raw.ws.send(
          JSON.stringify({
            type: 'worker.hello',
            payload: {
              installId: randomUUID(),
              nodeKey: `v3-reject-${variant.label}`,
              hostname: 'bad-pc',
              platform: 'win32',
              agents: {},
              authorizedDirs: [],
              dispatchProtocol: 1,
              receiptStoreId: randomUUID(),
              ...(variant.authorizationSync !== undefined
                ? { authorizationSync: variant.authorizationSync }
                : {}),
            },
          })
        );
        expect((await raw.closed).code, variant.label).toBe(4003);
        expect(raw.frames).toContainEqual({
          type: 'worker.error',
          payload: expect.objectContaining({ code: 'WORKER_UPGRADE_REQUIRED' }),
        });
        expect(bundle.workerHub.isOnline()).toBe(true);
        expect(bundle.workerHub.isQueueDispatchReady()).toBe(true);
        expect(bundle.workerHub.captureCodeDispatchConnection()?.identity).toBe(identityBefore);
      }
      // CLI 通道携带正文连接票按混用协议拒绝：不登记、不替换已有在线连接。
      const mixed = await connectRaw();
      mixed.ws.send(
        JSON.stringify({
          type: 'worker.hello',
          payload: {
            installId: randomUUID(),
            nodeKey: 'v3-mixed-ticket',
            hostname: 'mixed-pc',
            platform: 'win32',
            ticket: 't'.repeat(43),
            authorizationSync: 3,
          },
        })
      );
      expect((await mixed.closed).code).toBe(4001);
      expect(mixed.frames).toContainEqual({
        type: 'worker.error',
        payload: expect.objectContaining({
          code: 'WORKER_DEVICE_TICKET_MIXED',
        }),
      });
      expect(bundle.workerHub.isOnline()).toBe(true);
      expect(bundle.workerHub.captureCodeDispatchConnection()?.identity).toBe(identityBefore);
      expect(
        await bundle.dbContext.query<{ count: string }>(
          'SELECT COUNT(*)::text AS count FROM worker_nodes'
        )
      ).toEqual(nodeRowsBefore);
      expect(valid.ws.readyState).toBe(WebSocket.OPEN);
    } finally {
      for (const ws of sockets) ws.terminate();
      await bundle.app.close();
      await bundle.dbContext.close();
    }
  });
});
