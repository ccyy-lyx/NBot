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

async function waitFor<T>(
  fn: () => Promise<T | null | undefined>,
  timeoutMs = 15000
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 60));
  }
  throw new Error('等待条件超时');
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('B2-5 轮次终态后自动推进队列', () => {
  let tmpBase: string;
  beforeEach(() => {
    tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'nbot-b25-'));
    vi.stubEnv('NBOT_HOME', path.join(tmpBase, 'home'));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(tmpBase, { recursive: true, force: true, maxRetries: 5 });
  });
  const testMasterKey = 'nbot-b25-auto-master-key-32bytes!';
  const testJwtSecret = 'nbot-b25-auto-jwt-secret-32bytes!';
  const testWorkerToken = 'nbot-b25-auto-worker-token-2026!';

  it('A 运行中入队 B，A 结束后 Hub 自动派发 B 且只执行一次', async () => {
    expect(process.env.NBOT_HOME).toBe(path.join(tmpBase, 'home'));
    const demoRepo = path.join(tmpBase, 'demo-repo');
    fs.mkdirSync(demoRepo, { recursive: true });

    const capabilities = buildDefaultCapabilities({
      agentId: 'codex',
      runtimeKind: 'codex-app-server',
      implementation: 'mock-b25',
      providerLabel: 'Codex',
      models: [{ id: 'mock-model', name: 'Mock Model' }],
      supportsResume: true,
    });

    const startedA = deferred();
    const releaseA = deferred();
    let sendCalls = 0;
    const mockSession = (ref: string): AgentSession => ({
      externalRef: ref,
      runtimeKind: 'codex-app-server',
      implementation: 'mock-b25',
      async *send(input: TurnInput): AsyncIterable<AgentEvent> {
        sendCalls += 1;
        if (sendCalls === 1) {
          startedA.resolve();
          await releaseA.promise;
        }
        yield normalizeAgentEvent({
          kind: 'text',
          content: `回复-${input.text}`,
        });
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
      implementation: 'mock-b25',
      async detect() {
        return { ready: true, version: 'mock-1' };
      },
      async openSession(_options: SessionOptions) {
        return mockSession('thread-b25');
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
          username: 'owner_b25',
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

      const sendA = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/sessions/${sessionId}/messages`,
        headers: auth,
        payload: { content: 'A 任务', clientMsgId: 'b25-a' },
      });
      expect(sendA.statusCode).toBe(201);
      await startedA.promise;

      const queueB = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/sessions/${sessionId}/send-queue`,
        headers: auth,
        payload: { content: 'B 任务', clientMsgId: 'b25-b', workflowSkill: 'auto' },
      });
      expect(queueB.statusCode).toBe(201);
      const queuedBefore = await bundle.dbContext.query<{ status: string }>(
        `SELECT status FROM code_send_queue
          WHERE code_session_id = $1 AND client_msg_id = 'b25-b'`,
        [sessionId]
      );
      expect(queuedBefore[0]?.status).toBe('queued');

      releaseA.resolve();
      const finishedB = await waitFor(async () => {
        const rows = await bundle.dbContext.query<{
          status: string;
          attempts: number | string;
        }>(
          `SELECT status, attempts FROM code_send_queue
            WHERE code_session_id = $1 AND client_msg_id = 'b25-b'`,
          [sessionId]
        );
        return rows[0]?.status === 'sent' ? rows[0] : null;
      });
      expect(Number(finishedB.attempts)).toBe(1);

      const ownerMessages = await bundle.dbContext.query<{
        content: string;
      }>(
        `SELECT content FROM code_messages
          WHERE code_session_id = $1 AND sender_type = 'owner'
          ORDER BY created_at ASC`,
        [sessionId]
      );
      expect(ownerMessages.map((row) => row.content)).toEqual([
        'A 任务',
        'B 任务',
      ]);
      expect(sendCalls).toBe(2);
    } finally {
      releaseA.resolve();
      await workerRuntime?.stop();
      await bundle.close();
    }
  });
});
