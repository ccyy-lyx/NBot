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
  type ApprovalDecisionInput,
  type CodingAgentAdapter,
  type QuestionAnswerInput,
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
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('等待条件超时');
}

describe('S3 原生事件、提问与审批端到端：Hub 落库、游标补拉与原生选项回传', () => {
  const testMasterKey = 'nbot-s3-test-master-key-32bytes!!';
  const testJwtSecret = 'nbot-s3-test-jwt-secret-32bytes!!';
  const testWorkerToken = 'nbot-s3-worker-secret-token-2026!';

  it('plan/usage/question 事件可补拉，提问答复去重 409，审批保留 provider optionId', async () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'nbot-s3-'));
    const demoRepo = path.join(tmpBase, 'demo-repo');
    fs.mkdirSync(demoRepo, { recursive: true });

    const approvals: ApprovalDecisionInput[] = [];
    const answers: QuestionAnswerInput[] = [];
    const histories = new Map<string, string[]>();

    const capabilities = buildDefaultCapabilities({
      agentId: 'codex',
      runtimeKind: 'codex-app-server',
      implementation: 'mock-codex',
      providerLabel: 'Codex',
      models: [{ id: 'mock-model', name: 'Mock Model' }],
      efforts: ['low', 'high'],
      supportsQuestions: true,
      supportsResume: true,
    });

    const mockSession = (ref: string, options: SessionOptions): AgentSession => {
      const state = histories.get(ref) ?? [];
      histories.set(ref, state);
      return {
        externalRef: ref,
        runtimeKind: 'codex-app-server',
        implementation: 'mock-codex',
        async *send(input: TurnInput): AsyncIterable<AgentEvent> {
          state.push(input.text);
          await options.onExternalRef?.(ref);
          yield normalizeAgentEvent({
            kind: 'plan',
            payload: {
              steps: [
                { id: '1', title: '读取上下文', status: 'completed' },
                { id: '2', title: '执行任务', status: 'in_progress' },
              ],
            },
          });
          yield normalizeAgentEvent({
            kind: 'usage',
            payload: { inputTokens: 10, outputTokens: 4, totalTokens: 14, cost: 0.001 },
          });
          if (input.text.includes('needs-approval')) {
            const decision = await input.requestApproval?.({
              reqId: 'provider-req-1',
              workerReqId: 'worker-req-1',
              actionType: 'file_write',
              targetPath: path.join(options.cwd, 'a.ts'),
              diffText: '+export const a = 1;',
              commandText: null,
              options: [
                { kind: 'allow_once', label: '允许本次', optionId: 'opt-allow' },
                { kind: 'reject_once', label: '拒绝', optionId: 'opt-reject' },
              ],
            });
            if (decision) approvals.push(decision);
          }
          if (input.text.includes('needs-question')) {
            const answer = await input.requestQuestion?.({
              reqId: 'provider-q-1',
              title: '请选择执行环境',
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
            if (answer) answers.push(answer);
          }
          yield normalizeAgentEvent({
            kind: 'text',
            content: `第 ${state.length} 轮完成`,
          });
          yield normalizeAgentEvent({
            kind: 'done',
            content: `第 ${state.length} 轮完成`,
          });
        },
        async respondApproval(reqId, decision) {
          approvals.push(decision);
        },
        async respondQuestion(reqId, answer) {
          answers.push(answer);
        },
        async cancel() {},
        async close() {},
        async listCapabilities() {
          return capabilities;
        },
      };
    };

    const mockRuntime: AgentRuntime = {
      id: 'codex',
      runtimeKind: 'codex-app-server',
      implementation: 'mock-codex',
      async detect() {
        return { ready: true, version: 'mock-1' };
      },
      async openSession(options) {
        return mockSession('thread-mock-1', options);
      },
      async resumeSession(ref, options) {
        if (!histories.has(ref)) throw new Error('thread-not-found');
        return mockSession(ref, options);
      },
      async forkSession(ref, options) {
        if (!histories.has(ref)) throw new Error('thread-not-found');
        histories.set('thread-fork-1', [...(histories.get(ref) ?? [])]);
        return mockSession('thread-fork-1', options);
      },
      async listCapabilities() {
        return capabilities;
      },
    };

    const mockAdapter: CodingAgentAdapter = {
      id: 'codex',
      displayName: 'Codex',
      preferredTransport: 'acp',
      async detect() {
        return {
          id: 'codex',
          name: 'Codex',
          ready: true,
          version: 'mock',
          transport: 'acp',
        };
      },
      async *runTurn() {
        yield { kind: 'error', content: '不应走旧适配器' };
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
          username: 'owner_s3',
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
      const projectId: string = projectRes.json().data.id;

      const addr = await bundle.app.listen({ host: '127.0.0.1', port: 0 });
      const wsBase = addr.replace(/^http/, 'ws');
      workerRuntime = createWorkerRuntime({
        hubWsUrl: `${wsBase}/ws/worker`,
        workerToken: testWorkerToken,
        nodeKey: 'primary-pc',
        authorizedDirs: [demoRepo],
        adapterOverrides: { codex: mockAdapter },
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

      const createRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/code/sessions',
        headers: auth,
        payload: { projectId, agentId: 'codex', permissionMode: 'approval' },
      });
      expect(createRes.statusCode).toBe(201);
      const session = createRes.json().data;
      expect(session.runtimeKind).toBe('codex-app-server');

      const send = async (content: string, clientMsgId: string) => {
        const res = await bundle.app.inject({
          method: 'POST',
          url: `/api/v1/code/sessions/${session.id}/messages`,
          headers: auth,
          payload: { content, clientMsgId },
        });
        expect(res.statusCode).toBe(201);
      };

      // 第一轮：审批请求 -> Hub 卡片 -> 同意
      await send('needs-approval 修改文件', 's3-msg-1');
      const approval = await waitFor(async () => {
        const res = await bundle.app.inject({
          method: 'GET',
          url: `/api/v1/code/approvals?sessionId=${session.id}`,
          headers: auth,
        });
        return res.json().data.items.find(
          (item: { status: string }) => item.status === 'pending'
        );
      });
      expect(approval.providerReqId).toBe('provider-req-1');
      expect(approval.options.length).toBe(2);
      expect(approval.options[1].optionId).toBe('opt-reject');

      const decisionRes = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/approvals/${approval.id}/decision`,
        headers: auth,
        payload: { decision: 'approve', optionId: 'opt-allow' },
      });
      expect(decisionRes.statusCode).toBe(200);
      await waitFor(async () => {
        const res = await bundle.app.inject({
          method: 'GET',
          url: `/api/v1/code/sessions/${session.id}/messages`,
          headers: auth,
        });
        return res.json().data.items.length >= 2 ? true : null;
      });
      expect(approvals[0]?.decision).toBe('approve');
      expect(approvals[0]?.optionId).toBeTruthy();

      // 分叉：新会话独立原生引用，父会话保持不变
      const forkRes = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/sessions/${session.id}/fork`,
        headers: auth,
      });
      expect(forkRes.statusCode).toBe(201);
      const forked = forkRes.json().data;
      expect(forked.id).not.toBe(session.id);
      expect(forked.externalSessionRef).toBe('thread-fork-1');
      expect(forked.runtimeKind).toBe('codex-app-server');

      // 第二轮：原生提问 -> Hub 提问卡 -> 回答 -> 重复回答 409
      await send('needs-question 选择环境', 's3-msg-2');
      const question = await waitFor(async () => {
        const res = await bundle.app.inject({
          method: 'GET',
          url: `/api/v1/code/sessions/${session.id}/questions?status=pending`,
          headers: auth,
        });
        return res.json().data.items[0];
      });
      expect(question.reqId).toBe('provider-q-1');
      expect(question.questions[0].options[1].id).toBe('prod');

      const answerRes = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/questions/${question.id}/answer`,
        headers: auth,
        payload: {
          answers: [{ questionId: 'env', optionIds: ['staging'] }],
        },
      });
      expect(answerRes.statusCode).toBe(200);
      expect(answers[0]?.answers[0].optionIds).toEqual(['staging']);
      const duplicate = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/questions/${question.id}/answer`,
        headers: auth,
        payload: {
          answers: [{ questionId: 'env', optionIds: ['prod'] }],
        },
      });
      expect(duplicate.statusCode).toBe(409);

      // 事件补拉：plan/usage/done 都在，seq 单调
      const events = await bundle.app.inject({
        method: 'GET',
        url: `/api/v1/code/sessions/${session.id}/events?afterSeq=0`,
        headers: auth,
      });
      const items = events.json().data.items as Array<{
        seq: number;
        kind: string;
      }>;
      expect(items.some((e) => e.kind === 'plan')).toBe(true);
      expect(items.some((e) => e.kind === 'usage')).toBe(true);
      expect(items.filter((e) => e.kind === 'done').length).toBeGreaterThanOrEqual(2);
      for (let i = 1; i < items.length; i += 1) {
        expect(items[i].seq).toBeGreaterThan(items[i - 1].seq);
      }
    } finally {
      await workerRuntime?.stop();
      await bundle.app.close();
    }
  }, 40000);
});
