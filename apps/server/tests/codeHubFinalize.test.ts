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

describe('S2/S5 Hub 终态落库与归档级联集成', () => {
  it('done 状态文案不覆盖正文；无正文保留工具事件；命令脱敏；归档后发消息 409', async () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'nbot-hub-final-'));
    const demoRepo = path.join(tmpBase, 'demo-repo');
    fs.mkdirSync(demoRepo, { recursive: true });
    fs.writeFileSync(path.join(demoRepo, 'README.md'), '# demo\n', 'utf8');

    const bundle = await createApp({
      databaseUrl: 'pglite://memory',
      logger: false,
      masterKey: 'nbot-hub-final-master-key-32bytes!',
      jwtSecret: 'nbot-hub-final-jwt-secret-32bytes!',
      workerToken: 'nbot-hub-final-worker-token-2026!',
    });
    let worker: ReturnType<typeof createWorkerRuntime> | null = null;
    try {
      const owner = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/auth/setup-owner',
        payload: {
          username: 'owner_hub_final',
          displayName: '主人',
          password: 'Password#2026',
        },
      });
      const auth = {
        authorization: `Bearer ${owner.json().data.accessToken as string}`,
      };
      const project = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/code/projects',
        headers: auth,
        payload: { name: 'demo', absPath: demoRepo },
      });
      const projectId = project.json().data.id as string;

      const capabilities = buildDefaultCapabilities({
        agentId: 'codex',
        runtimeKind: 'codex-app-server',
        implementation: 'mock-final',
        providerLabel: 'Codex',
        models: [{ id: 'mock', name: 'Mock' }],
        supportsResume: true,
      });
      let turn = 0;
      const mockSession = (ref: string, options: SessionOptions): AgentSession => ({
        externalRef: ref,
        runtimeKind: 'codex-app-server',
        implementation: 'mock-final',
        async *send(input: TurnInput): AsyncIterable<AgentEvent> {
          turn += 1;
          await options.onExternalRef?.(ref);
          if (turn === 1) {
            yield normalizeAgentEvent({
              kind: 'tool_call',
              commandText: 'curl -H "Authorization: Bearer sk-secret-123456"',
              payload: {
                tool: {
                  kind: 'command',
                  name: 'curl',
                  status: 'completed',
                },
              },
            });
            yield normalizeAgentEvent({ kind: 'text', content: '真实回复' });
          } else {
            yield normalizeAgentEvent({
              kind: 'tool_call',
              commandText: 'npm test',
              payload: {
                tool: { kind: 'command', name: 'npm test', status: 'completed' },
              },
            });
          }
          yield normalizeAgentEvent({ kind: 'done', content: '本轮完成' });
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
        implementation: 'mock-final',
        async detect() {
          return { ready: true, version: 'mock' };
        },
        async openSession(options) {
          return mockSession('thread-final-1', options);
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
        workerToken: 'nbot-hub-final-worker-token-2026!',
        nodeKey: 'hub-final-pc',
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
      const send = async (content: string, clientMsgId: string) => {
        const res = await bundle.app.inject({
          method: 'POST',
          url: `/api/v1/code/sessions/${sessionId}/messages`,
          headers: auth,
          payload: { content, clientMsgId },
        });
        expect(res.statusCode).toBe(201);
      };

      await send('第一轮', 'final-1');
      const first = await waitFor(async () => {
        const res = await bundle.app.inject({
          method: 'GET',
          url: `/api/v1/code/sessions/${sessionId}/messages`,
          headers: auth,
        });
        const items = res.json().data.items as Array<Record<string, unknown>>;
        const agent = items.find((item) => item.senderType === 'agent');
        return agent ? items : null;
      });
      const firstAgent = first.find((item) => item.senderType === 'agent') as {
        content: string;
        events: Array<Record<string, unknown>>;
      };
      expect(firstAgent.content).toBe('真实回复');
      const firstEvents = JSON.stringify(firstAgent.events);
      expect(firstEvents).not.toContain('sk-secret-123456');
      expect(firstEvents).toContain('Bearer [REDACTED]');

      await send('第二轮只有工具', 'final-2');
      const second = await waitFor(async () => {
        const res = await bundle.app.inject({
          method: 'GET',
          url: `/api/v1/code/sessions/${sessionId}/messages`,
          headers: auth,
        });
        const items = res.json().data.items as Array<Record<string, unknown>>;
        const agents = items.filter((item) => item.senderType === 'agent');
        return agents.length >= 2 ? agents : null;
      });
      const secondAgent = second[second.length - 1] as {
        content: string;
        events: Array<Record<string, unknown>>;
      };
      expect(secondAgent.content).toBe('');
      expect(secondAgent.content).not.toContain('任务已完成');
      expect(secondAgent.events.length).toBeGreaterThan(0);

      const archive = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/sessions/${sessionId}/archive`,
        headers: auth,
      });
      expect(archive.statusCode).toBe(200);
      const sendArchived = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/sessions/${sessionId}/messages`,
        headers: auth,
        payload: { content: '归档后还能发吗', clientMsgId: 'final-3' },
      });
      expect(sendArchived.statusCode).toBe(409);
      expect(sendArchived.json().error.userMessage).toContain('已归档');
    } finally {
      if (worker) await worker.stop().catch(() => undefined);
      await bundle.close().catch(() => undefined);
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  }, 30000);
});
