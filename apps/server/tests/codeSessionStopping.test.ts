import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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

describe('M1 S15/S16 停止请求与确认窗口', () => {
  const testMasterKey = 'nbot-m1s15-test-master-key-32bytes!';
  const testJwtSecret = 'nbot-m1s15-test-jwt-secret-32bytes!';
  const testWorkerToken = 'nbot-m1s15-worker-token-2026!';

  it('停止请求返回 stopping 与 stopRequestedAt，15 秒内发送返回 409，强制结束清空', async () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'nbot-m1s15-'));
    const demoRepo = path.join(tmpBase, 'demo-repo');
    fs.mkdirSync(demoRepo, { recursive: true });

    let release: (() => void) | null = null;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const releaseGate = () => {
      if (release) {
        release();
        release = null;
      }
    };

    const capabilities = buildDefaultCapabilities({
      agentId: 'codex',
      runtimeKind: 'codex-app-server',
      implementation: 'mock-m1s15',
      providerLabel: 'Codex',
      models: [{ id: 'mock-model', name: 'Mock Model' }],
      supportsResume: true,
    });

    const mockSession = (ref: string): AgentSession => ({
      externalRef: ref,
      runtimeKind: 'codex-app-server',
      implementation: 'mock-m1s15',
      async *send(_input: TurnInput): AsyncIterable<AgentEvent> {
        yield normalizeAgentEvent({ kind: 'text', content: '正在执行' });
        await gate;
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
      implementation: 'mock-m1s15',
      async detect() {
        return { ready: true, version: 'mock-1' };
      },
      async openSession(_options: SessionOptions) {
        return mockSession('thread-m1s15');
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
    let workerRuntime: ReturnType<typeof createWorkerRuntime> | null = null;

    try {
      const ownerRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/auth/setup-owner',
        payload: {
          username: 'owner_m1s15',
          displayName: '主人',
          password: 'Password#2026',
        },
      });
      const auth = {
        authorization: `Bearer ${ownerRes.json().data.accessToken as string}`,
      };
      const projectRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/code/projects',
        headers: auth,
        payload: { name: 'demo', absPath: demoRepo },
      });
      const projectId = projectRes.json().data.id as string;

      const addr = await bundle.app.listen({ host: '127.0.0.1', port: 0 });
      const wsBase = addr.replace(/^http/, 'ws');
      workerRuntime = createWorkerRuntime({
        hubWsUrl: `${wsBase}/ws/worker`,
        workerToken: testWorkerToken,
        nodeKey: 'primary-pc',
        authorizedDirs: [demoRepo],
        runtimes: [mockRuntime],
      });
      await workerRuntime.start();
      await waitFor(async () => {
        const res = await bundle.app.inject({
          method: 'GET',
          url: '/api/v1/code/status',
          headers: auth,
        });
        return res.json().data.online ? true : null;
      });

      const sessionRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/code/sessions',
        headers: auth,
        payload: { projectId, agentId: 'codex', permissionMode: 'approval' },
      });
      const sessionId = sessionRes.json().data.id as string;

      const sendRes = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/sessions/${sessionId}/messages`,
        headers: auth,
        payload: { content: '长任务', clientMsgId: 'm1s15-msg-1' },
      });
      expect(sendRes.statusCode).toBe(201);

      const abortRes = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/sessions/${sessionId}/abort`,
        headers: auth,
        payload: {},
      });
      expect(abortRes.statusCode).toBe(200);
      const abortData = abortRes.json().data;
      expect(abortData.stopping).toBe(true);
      expect(abortData.stopRequestedAt).toBeTruthy();

      const blocked = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/sessions/${sessionId}/messages`,
        headers: auth,
        payload: { content: '停止中不许发', clientMsgId: 'm1s15-msg-2' },
      });
      expect(blocked.statusCode).toBe(409);
      expect(blocked.json().error.code).toBe('SESSION_BUSY');

      const forceRes = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/sessions/${sessionId}/abort`,
        headers: auth,
        payload: { force: true },
      });
      expect(forceRes.statusCode).toBe(200);
      expect(forceRes.json().data.stopping).toBe(false);
      expect(forceRes.json().data.stopRequestedAt).toBeNull();

      releaseGate();
    } finally {
      await workerRuntime?.stop();
      await bundle.app.close();
    }
  });
});
