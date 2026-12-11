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

describe('M1 S21–S23 长输出完整 artifact', () => {
  const testMasterKey = 'nbot-m1s21-test-master-key-32bytes!';
  const testJwtSecret = 'nbot-m1s21-test-jwt-secret-32bytes!';
  const testWorkerToken = 'nbot-m1s21-worker-token-2026!';

  it('超过 64KB 的工具输出落 Worker artifact，单事件读取返回完整内容', async () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'nbot-m1s21-'));
    const demoRepo = path.join(tmpBase, 'demo-repo');
    fs.mkdirSync(demoRepo, { recursive: true });
    const previousHome = process.env.NBOT_HOME;
    process.env.NBOT_HOME = path.join(tmpBase, 'nbot-home');

    const bigContent = 'x'.repeat(70 * 1024);
    const capabilities = buildDefaultCapabilities({
      agentId: 'codex',
      runtimeKind: 'codex-app-server',
      implementation: 'mock-m1s21',
      providerLabel: 'Codex',
      models: [{ id: 'mock-model', name: 'Mock Model' }],
      supportsResume: true,
    });

    const mockSession = (ref: string): AgentSession => ({
      externalRef: ref,
      runtimeKind: 'codex-app-server',
      implementation: 'mock-m1s21',
      async *send(_input: TurnInput): AsyncIterable<AgentEvent> {
        yield normalizeAgentEvent({
          kind: 'tool_call',
          content: bigContent,
          title: 'big-output',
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
      implementation: 'mock-m1s21',
      async detect() {
        return { ready: true, version: 'mock-1' };
      },
      async openSession(_options: SessionOptions) {
        return mockSession('thread-m1s21');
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
          username: 'owner_m1s21',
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
        payload: { content: '输出大内容', clientMsgId: 'm1s21-msg-1' },
      });
      expect(sendRes.statusCode).toBe(201);

      const event = await waitFor(async () => {
        const res = await bundle.app.inject({
          method: 'GET',
          url: `/api/v1/code/sessions/${sessionId}/events?afterSeq=0&limit=200`,
          headers: auth,
        });
        const items = res.json().data.items as Array<{
          eventId: string;
          kind: string;
        }>;
        return items.find((item) => item.kind === 'tool_call') ?? null;
      });

      const preview = await bundle.app.inject({
        method: 'GET',
        url: `/api/v1/code/sessions/${sessionId}/events?afterSeq=0&limit=200`,
        headers: auth,
      });
      const previewItem = (
        preview.json().data.items as Array<{
          eventId: string;
          content?: string;
        }>
      ).find((item) => item.eventId === event.eventId);
      expect(previewItem?.content?.length).toBeLessThanOrEqual(64 * 1024);

      const full = await bundle.app.inject({
        method: 'GET',
        url: `/api/v1/code/sessions/${sessionId}/events?eventId=${event.eventId}`,
        headers: auth,
      });
      expect(full.statusCode).toBe(200);
      const fullItem = full.json().data.items[0] as { content?: string };
      expect(fullItem.content?.length).toBe(bigContent.length);

      const artifactRows = await bundle.dbContext.query<{
        byte_size: number;
        sha256: string;
      }>(
        `SELECT byte_size, sha256 FROM code_event_artifacts
          WHERE code_session_id = $1 AND event_id = $2`,
        [sessionId, event.eventId]
      );
      expect(artifactRows[0]?.byte_size).toBeGreaterThan(64 * 1024);
      expect(artifactRows[0]?.sha256).toMatch(/^[a-f0-9]{64}$/);
    } finally {
      await workerRuntime?.stop();
      await bundle.app.close();
      if (previousHome === undefined) {
        delete process.env.NBOT_HOME;
      } else {
        process.env.NBOT_HOME = previousHome;
      }
      fs.rmSync(tmpBase, { recursive: true, force: true, maxRetries: 5 });
    }
  });
});
