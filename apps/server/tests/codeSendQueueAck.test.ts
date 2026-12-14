import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
import { dispatchDatabaseUrl } from './dispatchDatabase.js';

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

describe('M1 S14 发送队列 Worker 回执', () => {
  let tmpBase: string;
  beforeEach(() => {
    tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'nbot-m1s14-'));
    vi.stubEnv('NBOT_HOME', path.join(tmpBase, 'home'));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(tmpBase, { recursive: true, force: true, maxRetries: 5 });
  });
  const testMasterKey = 'nbot-m1s14-test-master-key-32bytes!';
  const testJwtSecret = 'nbot-m1s14-test-jwt-secret-32bytes!';
  const testWorkerToken = 'nbot-m1s14-worker-token-2026!';

  it.each(['queue', 'revoke'] as const)('真实 Worker 确认队首送达，准备期撤权后不启动（%s）', async (scenario) => {
    expect(process.env.NBOT_HOME).toBe(path.join(tmpBase, 'home'));
    const demoRepo = path.join(tmpBase, 'demo-repo');
    fs.mkdirSync(demoRepo, { recursive: true });

    const capabilities = buildDefaultCapabilities({
      agentId: 'codex',
      runtimeKind: 'codex-app-server',
      implementation: 'mock-m1s14',
      providerLabel: 'Codex',
      models: [{ id: 'mock-model', name: 'Mock Model' }],
      supportsResume: true,
    });

    let releasePreparation!: () => void;
    const preparation = new Promise<void>((resolve) => { releasePreparation = resolve; });
    let openCalls = 0;
    let executions = 0;
    let closed = 0;
    const mockSession = (ref: string): AgentSession => ({
      externalRef: ref,
      runtimeKind: 'codex-app-server',
      implementation: 'mock-m1s14',
      async *send(_input: TurnInput): AsyncIterable<AgentEvent> {
        executions++;
        yield normalizeAgentEvent({ kind: 'text', content: '开始' });
        yield normalizeAgentEvent({ kind: 'done', content: '完成' });
      },
      async respondApproval() {},
      async respondQuestion() {},
      async cancel() {},
      async close() { closed++; },
      async listCapabilities() {
        return capabilities;
      },
    });

    const mockRuntime: AgentRuntime = {
      id: 'codex',
      runtimeKind: 'codex-app-server',
      implementation: 'mock-m1s14',
      async detect() {
        return { ready: true, version: 'mock-1' };
      },
      async openSession(_options: SessionOptions) {
        openCalls++;
        if (scenario === 'revoke') await preparation;
        return mockSession('thread-m1s14');
      },
      async resumeSession(ref: string) {
        return mockSession(ref);
      },
      async listCapabilities() {
        return capabilities;
      },
    };

    const bundle = await createApp({
      databaseUrl: await dispatchDatabaseUrl(),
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
          username: 'owner_m1s14',
          displayName: '主人',
          password: 'Password#2026',
        },
      });
      const auth = {
        authorization: `Bearer ${ownerRes.json().data.accessToken as string}`,
      };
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
      const registered = await waitFor(async () => bundle.workerHub.isRunDispatchReady()
        ? bundle.workerHub.captureCodeDispatchConnection() : null);
      const projectRes = await bundle.app.inject({ method: 'POST', url: '/api/v1/code/projects',
        headers: auth, payload: { name: 'demo', absPath: demoRepo } });
      expect(projectRes.statusCode).toBe(201);
      expect(projectRes.json().data.workerNodeId).toBe(registered.nodeId);
      const projectId = projectRes.json().data.id as string;

      const sessionRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/code/sessions',
        headers: auth,
        payload: { projectId, agentId: 'codex', permissionMode: 'approval' },
      });
      expect(sessionRes.statusCode).toBe(201);
      const sessionId = sessionRes.json().data.id as string;
      const clientMsgId = 'm1s14-queue-1';

      const queueRes = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/sessions/${sessionId}/send-queue`,
        headers: auth,
        payload: {
          content: '排队发送',
          clientMsgId,
          workflowSkill: 'auto',
        },
      });
      expect(queueRes.statusCode).toBe(201);

      // B2-5：空闲会话入队后由 Hub 自动派发，不再依赖前端再调 /messages
      const row = await waitFor(async () => {
        const rows = await bundle.dbContext.query<{
          status: string;
          run_id: string | null;
          worker_ack_at: Date | string | null;
          attempts: number;
        }>(
          `SELECT status, run_id, worker_ack_at, attempts
             FROM code_send_queue
            WHERE code_session_id = $1 AND client_msg_id = $2`,
          [sessionId, clientMsgId]
        );
        return rows[0]?.status === 'sent' ? rows[0] : null;
      });
      expect(row.run_id).toBeTruthy();
      expect(row.worker_ack_at).toBeTruthy();
      expect(Number(row.attempts)).toBeGreaterThanOrEqual(1);
      if (scenario === 'revoke') {
        await waitFor(async () => openCalls === 1 ? true : null);
        const revoked = await bundle.app.inject({ method: 'DELETE', url: `/api/v1/code/projects/${projectId}`, headers: auth });
        expect(revoked.statusCode).toBe(200);
        releasePreparation();
        await waitFor(async () => closed === 1 ? true : null);
        expect(executions).toBe(0);
        expect(await bundle.dbContext.query('SELECT id FROM code_sessions WHERE id=$1', [sessionId])).toEqual([]);
      } else {
        await waitFor(async () => executions === 1 ? true : null);
      }
    } finally {
      releasePreparation();
      await workerRuntime?.stop();
      await bundle.close();
    }
  });
});
