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

describe('M1 S3 Worker 断线事件缓冲与重连补发', () => {
  const testMasterKey = 'nbot-m1s3-test-master-key-32bytes!!';
  const testJwtSecret = 'nbot-m1s3-test-jwt-secret-32bytes!!';
  const testWorkerToken = 'nbot-m1s3-worker-token-2026!';

  it('断线期间的持久事件重连后补发一次，会话不被立即中断', async () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'nbot-m1s3-'));
    const demoRepo = path.join(tmpBase, 'demo-repo');
    fs.mkdirSync(demoRepo, { recursive: true });

    let releaseDuring: (() => void) | null = null;
    const duringGate = new Promise<void>((resolve) => {
      releaseDuring = resolve;
    });
    let releaseDone: (() => void) | null = null;
    const doneGate = new Promise<void>((resolve) => {
      releaseDone = resolve;
    });
    const release = (fn: (() => void) | null) => {
      if (fn) fn();
    };

    const capabilities = buildDefaultCapabilities({
      agentId: 'codex',
      runtimeKind: 'codex-app-server',
      implementation: 'mock-m1s3',
      providerLabel: 'Codex',
      models: [{ id: 'mock-model', name: 'Mock Model' }],
      supportsResume: true,
    });

    const mockSession = (ref: string, _options: SessionOptions): AgentSession => ({
      externalRef: ref,
      runtimeKind: 'codex-app-server',
      implementation: 'mock-m1s3',
      async *send(_input: TurnInput): AsyncIterable<AgentEvent> {
        yield normalizeAgentEvent({ kind: 'text', content: '开始' });
        await duringGate;
        yield normalizeAgentEvent({ kind: 'text', content: '断线期间' });
        await doneGate;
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
      implementation: 'mock-m1s3',
      async detect() {
        return { ready: true, version: 'mock-1' };
      },
      async openSession(options) {
        return mockSession('thread-m1s3', options);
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
          username: 'owner_m1s3',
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
        payload: { content: '执行断线测试任务', clientMsgId: 'm1s3-msg-1' },
      });
      expect(sendRes.statusCode).toBe(201);

      const listContents = async () => {
        const res = await bundle.app.inject({
          method: 'GET',
          url: `/api/v1/code/sessions/${sessionId}/events?afterSeq=0&limit=200`,
          headers: auth,
        });
        return (res.json().data.items as Array<{ kind: string; payload?: { content?: string } }>)
          .map((item) => item.payload?.content ?? '')
          .filter(Boolean);
      };

      await waitFor(async () => ((await listContents()).includes('开始') ? true : null));

      workerRuntime.client.simulateUnexpectedDisconnectForTest();
      await waitFor(async () => {
        const res = await bundle.app.inject({
          method: 'GET',
          url: '/api/v1/code/status',
          headers: auth,
        });
        return res.json().data.online === false ? true : null;
      });

      release(releaseDuring);

      await waitFor(async () => {
        const res = await bundle.app.inject({
          method: 'GET',
          url: '/api/v1/code/status',
          headers: auth,
        });
        return res.json().data.online === true ? true : null;
      });

      const replayed = await waitFor(async () => {
        const contents = await listContents();
        return contents.includes('断线期间') ? contents : null;
      });
      expect(replayed.filter((text) => text === '开始')).toHaveLength(1);
      expect(replayed.filter((text) => text === '断线期间')).toHaveLength(1);

      const stateRes = await bundle.app.inject({
        method: 'GET',
        url: `/api/v1/code/sessions/${sessionId}/state`,
        headers: auth,
      });
      expect(stateRes.json().data.session.status).toBe('running');
      expect(stateRes.json().data.worker.state).toBe('online');

      release(releaseDone);

      await waitFor(async () => {
        const res = await bundle.app.inject({
          method: 'GET',
          url: `/api/v1/code/sessions/${sessionId}/state`,
          headers: auth,
        });
        return res.json().data.session.status === 'idle' ? true : null;
      });
    } finally {
      await workerRuntime?.stop();
      await bundle.app.close();
    }
  });
});
