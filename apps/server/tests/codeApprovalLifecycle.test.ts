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

describe('M1 S6/S7/S8 审批回执、撤回与待回答分流', () => {
  const testMasterKey = 'nbot-m1s6-test-master-key-32bytes!!';
  const testJwtSecret = 'nbot-m1s6-test-jwt-secret-32bytes!!';
  const testWorkerToken = 'nbot-m1s6-worker-token-2026!';

  it('审批卡带 MCP 来源，决议后收到 Worker ack；工具撤回关闭审批', async () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'nbot-m1s6-'));
    const demoRepo = path.join(tmpBase, 'demo-repo');
    fs.mkdirSync(demoRepo, { recursive: true });

    const capabilities = buildDefaultCapabilities({
      agentId: 'codex',
      runtimeKind: 'codex-app-server',
      implementation: 'mock-m1s6',
      providerLabel: 'Codex',
      models: [{ id: 'mock-model', name: 'Mock Model' }],
      supportsResume: true,
    });

    const mockSession = (ref: string, options: SessionOptions): AgentSession => ({
      externalRef: ref,
      runtimeKind: 'codex-app-server',
      implementation: 'mock-m1s6',
      async *send(input: TurnInput): AsyncIterable<AgentEvent> {
        if (input.text.includes('approval-withdraw')) {
          const req = {
            reqId: 'provider-withdraw-1',
            workerReqId: 'worker-withdraw-1',
            actionType: 'file_write' as const,
            targetPath: path.join(options.cwd, 'withdraw.ts'),
            diffText: '+withdraw',
            commandText: null,
            options: [
              { kind: 'allow_once', label: '允许', optionId: 'allow-1' },
              { kind: 'reject_once', label: '拒绝', optionId: 'reject-1' },
            ],
            mcpServer: 'filesystem',
            mcpTool: 'write_file',
          };
          const pending = input.requestApproval?.(req);
          // Provider 在发出审批后立即撤回，终态紧随撤回帧。
          input.withdrawApproval?.(req.workerReqId, '工具调用已撤回');
          await pending;
          yield normalizeAgentEvent({ kind: 'done', content: '撤回后结束' });
          return;
        }

        const req = {
          reqId: 'provider-approval-1',
          workerReqId: 'worker-approval-1',
          actionType: 'file_write' as const,
          targetPath: path.join(options.cwd, 'approve.ts'),
          diffText: '+approve',
          commandText: null,
          options: [
            { kind: 'allow_once', label: '允许', optionId: 'allow-1' },
            { kind: 'reject_once', label: '拒绝', optionId: 'reject-1' },
          ],
          mcpServer: 'filesystem',
          mcpTool: 'write_file',
        };
        await input.requestApproval?.(req);
        yield normalizeAgentEvent({ kind: 'done', content: '审批后完成' });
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
      implementation: 'mock-m1s6',
      async detect() {
        return { ready: true, version: 'mock-1' };
      },
      async openSession(options) {
        return mockSession('thread-m1s6', options);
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
          username: 'owner_m1s6',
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

      const listApprovals = async () => {
        const res = await bundle.app.inject({
          method: 'GET',
          url: `/api/v1/code/approvals?sessionId=${sessionId}`,
          headers: auth,
        });
        return res.json().data.items as Array<{
          id: string;
          status: string;
          deliveryStatus?: string;
          mcpServer?: string | null;
          mcpTool?: string | null;
        }>;
      };

      const send = async (content: string, clientMsgId: string) => {
        const res = await bundle.app.inject({
          method: 'POST',
          url: `/api/v1/code/sessions/${sessionId}/messages`,
          headers: auth,
          payload: { content, clientMsgId },
        });
        expect(res.statusCode).toBe(201);
      };

      // 1) 正常审批：MCP 来源入库，决议后收到 ack
      await send('approval-approve', 'm1s6-msg-1');
      const approval = await waitFor(async () => {
        const list = await listApprovals();
        return list.find((item) => item.status === 'pending') ?? null;
      });
      expect(approval.mcpServer).toBe('filesystem');
      expect(approval.mcpTool).toBe('write_file');

      const decisionRes = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/approvals/${approval.id}/decision`,
        headers: auth,
        payload: { decision: 'approve', optionId: 'allow-1' },
      });
      expect(decisionRes.statusCode).toBe(200);

      const acknowledged = await waitFor(async () => {
        const list = await listApprovals();
        const hit = list.find((item) => item.id === approval.id);
        return hit?.deliveryStatus === 'received' ? hit : null;
      });
      expect(acknowledged.status).toBe('approved');

      // 2) 工具撤回：审批自动关闭为 withdrawn
      await send('approval-withdraw', 'm1s6-msg-2');
      const withdrawn = await waitFor(async () => {
        const list = await listApprovals();
        return list.find((item) => item.status === 'withdrawn') ?? null;
      });
      expect(withdrawn.mcpServer).toBe('filesystem');
    } finally {
      await workerRuntime?.stop();
      await bundle.app.close();
      fs.rmSync(tmpBase, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  it('存在待回答提问时普通消息返回 409 PENDING_QUESTION', async () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'nbot-m1s8-'));
    const demoRepo = path.join(tmpBase, 'demo-repo');
    fs.mkdirSync(demoRepo, { recursive: true });

    const capabilities = buildDefaultCapabilities({
      agentId: 'codex',
      runtimeKind: 'codex-app-server',
      implementation: 'mock-m1s8',
      providerLabel: 'Codex',
      models: [{ id: 'mock-model', name: 'Mock Model' }],
      supportsQuestions: true,
      supportsResume: true,
    });

    let releaseQuestion: (() => void) | null = null;
    const questionGate = new Promise<void>((resolve) => {
      releaseQuestion = resolve;
    });
    const release = () => {
      if (releaseQuestion) {
        releaseQuestion();
        releaseQuestion = null;
      }
    };

    const mockSession = (ref: string, _options: SessionOptions): AgentSession => ({
      externalRef: ref,
      runtimeKind: 'codex-app-server',
      implementation: 'mock-m1s8',
      async *send(input: TurnInput): AsyncIterable<AgentEvent> {
        if (input.text.includes('needs-question')) {
          const answer = await input.requestQuestion?.({
            reqId: 'provider-question-1',
            title: '请选择环境',
            responseMode: 'blocking',
            questions: [
              {
                id: 'env',
                title: '目标环境',
                required: true,
                multiple: false,
                allowCustom: false,
                options: [
                  { id: 'staging', label: '预发布' },
                  { id: 'prod', label: '生产' },
                ],
              },
            ],
          });
          if (answer) release();
          yield normalizeAgentEvent({ kind: 'done', content: '回答后完成' });
          return;
        }
        await questionGate;
        yield normalizeAgentEvent({ kind: 'done', content: '普通消息完成' });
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
      implementation: 'mock-m1s8',
      async detect() {
        return { ready: true, version: 'mock-1' };
      },
      async openSession(options) {
        return mockSession('thread-m1s8', options);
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
          username: 'owner_m1s8',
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

      const firstSend = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/sessions/${sessionId}/messages`,
        headers: auth,
        payload: { content: 'needs-question', clientMsgId: 'm1s8-msg-1' },
      });
      expect(firstSend.statusCode).toBe(201);

      const question = await waitFor(async () => {
        const res = await bundle.app.inject({
          method: 'GET',
          url: `/api/v1/code/sessions/${sessionId}/questions?status=pending`,
          headers: auth,
        });
        return res.json().data.items[0] ?? null;
      });

      const blocked = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/sessions/${sessionId}/messages`,
        headers: auth,
        payload: { content: '普通跟进', clientMsgId: 'm1s8-msg-2' },
      });
      expect(blocked.statusCode).toBe(409);
      expect(blocked.json().error.code).toBe('PENDING_QUESTION');

      const answerRes = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/questions/${question.id}/answer`,
        headers: auth,
        payload: {
          answers: [{ questionId: 'env', optionIds: ['staging'] }],
        },
      });
      expect(answerRes.statusCode).toBe(200);

      release();
    } finally {
      release();
      await workerRuntime?.stop();
      await bundle.app.close();
      fs.rmSync(tmpBase, { recursive: true, force: true, maxRetries: 5 });
    }
  });
});
