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
});
