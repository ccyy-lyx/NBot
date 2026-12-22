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
  timeoutMs = 8000
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('等待条件超时');
}

describe('M1 S2 会话状态快照与运行轮次落库', () => {
  const testMasterKey = 'nbot-m1s2-test-master-key-32bytes!!';
  const testJwtSecret = 'nbot-m1s2-test-jwt-secret-32bytes!!';
  const testWorkerToken = 'nbot-m1s2-worker-token-2026!';

  it('运行中返回 activeRun，终态后清空 activeRunId 并保留 run 快照', async () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'nbot-m1s2-'));
    const demoRepo = path.join(tmpBase, 'demo-repo');
    fs.mkdirSync(demoRepo, { recursive: true });

    let releaseTurn: (() => void) | null = null;
    const releaseGate = new Promise<void>((resolve) => {
      releaseTurn = resolve;
    });
    const release = () => {
      if (releaseTurn) {
        releaseTurn();
        releaseTurn = null;
      }
    };

    const capabilities = buildDefaultCapabilities({
      agentId: 'codex',
      runtimeKind: 'codex-app-server',
      implementation: 'mock-m1s2',
      providerLabel: 'Codex',
      models: [{ id: 'mock-model', name: 'Mock Model' }],
      supportsResume: true,
    });

    const mockSession = (ref: string, _options: SessionOptions): AgentSession => ({
      externalRef: ref,
      runtimeKind: 'codex-app-server',
      implementation: 'mock-m1s2',
      async *send(_input: TurnInput): AsyncIterable<AgentEvent> {
        yield normalizeAgentEvent({ kind: 'text', content: '正在处理' });
        await releaseGate;
        yield normalizeAgentEvent({ kind: 'text', content: '处理完成' });
        yield normalizeAgentEvent({ kind: 'done', content: '处理完成' });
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
      implementation: 'mock-m1s2',
      async detect() {
        return { ready: true, version: 'mock-1' };
      },
      async openSession(options) {
        return mockSession('thread-m1s2', options);
      },
      async resumeSession(ref, options) {
        return mockSession(ref, options);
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
          username: 'owner_m1s2',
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
        nbotHome: path.join(tmpBase, 'home'),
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
        payload: { content: '执行一个长任务', clientMsgId: 'm1s2-msg-1' },
      });
      expect(sendRes.statusCode).toBe(201);

      const runningState = await waitFor(async () => {
        const res = await bundle.app.inject({
          method: 'GET',
          url: `/api/v1/code/sessions/${sessionId}/state`,
          headers: auth,
        });
        const data = res.json().data;
        return data.activeRun?.lastSeq > 0 ? data : null;
      });
      expect(runningState.activeRun.runId).toBeTruthy();
      expect(runningState.activeRun.status).toBe('running');
      expect(runningState.activeRun.lastSeq).toBeGreaterThan(0);
      expect(runningState.lastEventSeq).toBeGreaterThan(0);
      expect(runningState.session.activeRunId).toBe(runningState.activeRun.runId);
      expect(runningState.worker).toMatchObject({ online: true, state: 'online' });

      release();

      await waitFor(async () => {
        const res = await bundle.app.inject({
          method: 'GET',
          url: `/api/v1/code/sessions/${sessionId}/state`,
          headers: auth,
        });
        return res.json().data.session.status === 'idle' ? true : null;
      });

      const doneState = (
        await bundle.app.inject({
          method: 'GET',
          url: `/api/v1/code/sessions/${sessionId}/state`,
          headers: auth,
        })
      ).json().data;
      expect(doneState.session.activeRunId).toBeNull();
      expect(doneState.activeRun).toBeNull();
      expect(doneState.lastEventSeq).toBeGreaterThan(runningState.lastEventSeq);
    } finally {
      release();
      await workerRuntime?.stop();
      await bundle.app.close();
      fs.rmSync(tmpBase, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  it('不存在的会话返回 404', async () => {
    const bundle = await createApp({
      databaseUrl: 'pglite://memory',
      logger: false,
      masterKey: testMasterKey,
      jwtSecret: testJwtSecret,
      workerToken: testWorkerToken,
    });
    try {
      const ownerRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/auth/setup-owner',
        payload: {
          username: 'owner_m1s2_404',
          displayName: '主人',
          password: 'Password#2026',
        },
      });
      const auth = {
        authorization: `Bearer ${ownerRes.json().data.accessToken as string}`,
      };
      const res = await bundle.app.inject({
        method: 'GET',
        url: '/api/v1/code/sessions/00000000-0000-4000-8000-000000000000/state',
        headers: auth,
      });
      expect(res.statusCode).toBe(404);
    } finally {
      await bundle.app.close();
    }
  });
});
