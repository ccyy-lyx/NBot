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
import { capSummaryDetail } from '../src/ws/workerHub.js';

async function waitFor<T>(
  fn: () => Promise<T | null | undefined>,
  timeoutMs = 15000
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 60));
  }
  throw new Error('等待条件超时');
}

describe('Code 思考 delta 合并为一条消息摘要', () => {
  it('按 UTF-8 字节截断摘要，中文不会膨胀到 24KB', () => {
    const capped = capSummaryDetail('中'.repeat(4000));
    expect(Buffer.byteLength(capped.text, 'utf8')).toBeLessThanOrEqual(8 * 1024);
    expect(capped.truncated).toBe(true);
  });

  it('80 个 thought delta 落库后只有 1 条 reasoning，事件表仍保留 80 条', async () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'nbot-thought-merge-'));
    const demoRepo = path.join(tmpBase, 'demo-repo');
    fs.mkdirSync(demoRepo, { recursive: true });
    fs.writeFileSync(path.join(demoRepo, 'README.md'), '# demo\n', 'utf8');

    const bundle = await createApp({
      databaseUrl: 'pglite://memory',
      logger: false,
      masterKey: 'nbot-thought-merge-master-key-32bytes!',
      jwtSecret: 'nbot-thought-merge-jwt-secret-32bytes!',
      workerToken: 'nbot-thought-merge-worker-token-2026!',
    });
    let worker: ReturnType<typeof createWorkerRuntime> | null = null;
    try {
      const owner = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/auth/setup-owner',
        payload: {
          username: 'owner_thought_merge',
          displayName: '主人',
          password: 'Password#2026',
        },
      });
      const auth = {
        authorization: `Bearer ${owner.json().data.accessToken as string}`,
      };
      const capabilities = buildDefaultCapabilities({
        agentId: 'codex',
        runtimeKind: 'codex-app-server',
        implementation: 'mock-thought-merge',
        providerLabel: 'Codex',
        models: [{ id: 'mock', name: 'Mock' }],
        supportsResume: true,
      });
      const mockSession = (ref: string, options: SessionOptions): AgentSession => ({
        externalRef: ref,
        runtimeKind: 'codex-app-server',
        implementation: 'mock-thought-merge',
        async *send(input: TurnInput): AsyncIterable<AgentEvent> {
          await options.onExternalRef?.(ref);
          for (let index = 1; index <= 80; index += 1) {
            yield normalizeAgentEvent(
              {
                kind: 'thought',
                content: `思考段落${String(index).padStart(2, '0')}`,
              },
              { runId: 'run-thought-1', providerItemId: 'part-thought-1' }
            );
          }
          yield normalizeAgentEvent(
            { kind: 'text', content: '普通正文' },
            { runId: 'run-thought-1', providerItemId: 'part-text-1' }
          );
          yield normalizeAgentEvent(
            { kind: 'text', content: ' Bearer sk-secret-123' },
            { runId: 'run-thought-1', providerItemId: 'part-text-1' }
          );
          yield normalizeAgentEvent(
            { kind: 'text', content: ' 结束' },
            { runId: 'run-thought-1', providerItemId: 'part-text-1' }
          );
          yield normalizeAgentEvent(
            { kind: 'done', content: '本轮完成' },
            { runId: 'run-thought-1' }
          );
          void input;
        },
        async respondApproval() {},
        async cancel() {},
        async close() {},
        async listCapabilities() {
          return capabilities;
        },
      });
      const mockRuntime: AgentRuntime = {
        id: 'codex',
        runtimeKind: 'codex-app-server',
        implementation: 'mock-thought-merge',
        async detect() {
          return { ready: true, version: 'mock' };
        },
        async openSession(options) {
          return mockSession('thread-thought-1', options);
        },
        async resumeSession(ref, options) {
          return mockSession(ref, options);
        },
        async listCapabilities() {
          return capabilities;
        },
      };

      const addr = await bundle.app.listen({ host: '127.0.0.1', port: 0 });
      const wsBase = addr.replace(/^http/, 'ws');
      worker = createWorkerRuntime({
        hubWsUrl: `${wsBase}/ws/worker`,
        workerToken: 'nbot-thought-merge-worker-token-2026!',
        nodeKey: 'thought-merge-pc',
        nbotHome: path.join(tmpBase, 'home'),
        authorizedDirs: [demoRepo],
        runtimes: [mockRuntime],
      });
      await worker.start();
      await waitFor(async () => {
        const status = await bundle.app.inject({
          method: 'GET',
          url: '/api/v1/code/status',
          headers: auth,
        });
        return status.json().data?.agents?.codex?.ready ? true : null;
      });

      const project = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/code/projects',
        headers: auth,
        payload: { name: 'demo', absPath: demoRepo },
      });
      const projectId = project.json().data.id as string;

      const created = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/code/sessions',
        headers: auth,
        payload: {
          projectId,
          agentId: 'codex',
          permissionMode: 'full',
          runtimeKind: 'codex-app-server',
        },
      });
      const sessionId = created.json().data.id as string;
      const sent = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/sessions/${sessionId}/messages`,
        headers: auth,
        payload: { content: '开始思考', clientMsgId: 'thought-1' },
      });
      expect(sent.statusCode).toBe(201);

      const agent = await waitFor(async () => {
        const res = await bundle.app.inject({
          method: 'GET',
          url: `/api/v1/code/sessions/${sessionId}/messages`,
          headers: auth,
        });
        const items = res.json().data.items as Array<Record<string, unknown>>;
        return (
          (items.find(
            (item) =>
              item.senderType === 'agent' &&
              Array.isArray(item.events) &&
              (item.events as unknown[]).length > 0
          ) as Record<string, unknown> | undefined) ?? null
        );
      });

      const [dispatch] = await bundle.dbContext.query<{ dispatch_run_id: string }>(
        `SELECT dispatch_run_id FROM code_messages WHERE code_session_id = $1 AND client_msg_id = $2`,
        [sessionId, 'thought-1']
      );
      const runId = dispatch.dispatch_run_id;
      expect(runId).toBeTruthy();
      expect(runId).not.toBe('run-thought-1');
      const events = agent.events as Array<Record<string, unknown>>;
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        kind: 'thought',
        itemType: 'reasoning',
        runId,
        providerItemId: 'part-thought-1',
        eventCount: 80,
      });
      expect(Array.isArray(events[0].eventIds)).toBe(true);
      expect((events[0].eventIds as string[]).length).toBeLessThanOrEqual(20);
      expect(typeof events[0].firstEventId).toBe('string');
      expect(typeof events[0].lastEventId).toBe('string');
      const detail = String(events[0].detail ?? '');
      expect(detail).toContain('思考段落01');
      expect(detail).toContain('思考段落80');
      expect(detail).not.toContain('\n');

      const replay = await bundle.app.inject({
        method: 'GET',
        url: `/api/v1/code/sessions/${sessionId}/events?kind=thought&runId=${runId}&providerItemId=part-thought-1&limit=500`,
        headers: auth,
      });
      expect(replay.statusCode).toBe(200);
      const replayItems = replay.json().data.items as Array<Record<string, unknown>>;
      expect(replayItems).toHaveLength(80);
      expect(replayItems[0].content).toBe('思考段落01');
      expect(replayItems[0].offset).toBe(0);
      expect(replayItems[0].itemId).toBe('part-thought-1');
      expect(replayItems[1].offset).toBe('思考段落01'.length);
      expect(replayItems[79].content).toBe('思考段落80');

      const textReplay = await bundle.app.inject({
        method: 'GET',
        url: `/api/v1/code/sessions/${sessionId}/events?kind=text&runId=${runId}&providerItemId=part-text-1&limit=500`,
        headers: auth,
      });
      expect(textReplay.statusCode).toBe(200);
      const textItems = textReplay.json().data.items as Array<Record<string, unknown>>;
      expect(textItems).toHaveLength(3);
      expect(textItems[0].offset).toBe(0);
      expect(textItems[1].offset).toBe(String(textItems[0].content ?? '').length);
      expect(textItems[2].offset).toBe(
        String(textItems[0].content ?? '').length +
          String(textItems[1].content ?? '').length
      );
      expect(JSON.stringify(textItems)).not.toContain('sk-secret-123');
      expect(JSON.stringify(textItems)).toContain('[REDACTED]');
    } finally {
      if (worker) await worker.stop().catch(() => undefined);
      await bundle.close().catch(() => undefined);
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  }, 30000);
});
