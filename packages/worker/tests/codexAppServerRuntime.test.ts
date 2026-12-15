import { rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type {
  AgentEvent,
  ApprovalDecisionInput,
  NativeApprovalRequest,
  NativeQuestionRequest,
  SessionOptions,
} from '../src/runtime/types.js';
import { CodexAppServerRuntime } from '../src/runtime/codexAppServerRuntime.js';
import { normalizeCodexNotification } from '../src/runtime/codexEventNormalizer.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const mockAppServer = path.join(here, 'fixtures', 'mockCodexAppServer.mjs');

function createRuntime(env?: Record<string, string>): CodexAppServerRuntime {
  return new CodexAppServerRuntime({
    spawnForTest: { command: process.execPath, args: [mockAppServer] },
    ...(env ? { env } : {}),
  });
}

function sessionOptions(extra: Partial<SessionOptions> = {}): SessionOptions {
  return {
    nbotSessionId: `test-${randomUUID()}`,
    cwd: process.cwd(),
    permissionMode: 'full',
    ...extra,
  };
}

function createSignal<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((innerResolve) => {
    resolve = innerResolve;
  });
  return { promise, resolve };
}

async function collect(events: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const list: AgentEvent[] = [];
  for await (const event of events) list.push(event);
  return list;
}

function textOf(events: AgentEvent[]): string {
  return events
    .filter((event) => event.kind === 'text')
    .map((event) => event.content ?? '')
    .join('\n');
}

describe('S2 Codex app-server 原生运行时契约', () => {
  it('detect 可用并探测模型能力；不可用命令显式返回 CODEX_APP_SERVER_UNAVAILABLE', async () => {
    const runtime = createRuntime();
    const status = await runtime.detect();
    expect(status.ready).toBe(true);

    const capabilities = await runtime.listCapabilities({ cwd: process.cwd() });
    expect(capabilities.runtimeKind).toBe('codex-app-server');
    expect(capabilities.models.map((model) => model.id)).toEqual([
      'gpt-mock-a',
      'gpt-mock-b',
    ]);
    expect(capabilities.efforts).toContain('high');
    expect(capabilities.supportsResume).toBe(true);
    expect(capabilities.source).toBe('worker');

    // 0.175.0 真实形状：按模型返回六档、默认档、服务档位与多档上下文
    const mockA = capabilities.models.find((model) => model.id === 'gpt-mock-a');
    const reasoningA = mockA?.options?.find((option) => option.role === 'reasoning');
    expect(reasoningA?.values?.map((value) => value.value)).toEqual([
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
      'ultra',
    ]);
    expect(reasoningA?.defaultValue).toBe('medium');
    const speedA = mockA?.options?.find((option) => option.role === 'speed');
    expect(speedA?.values?.map((value) => value.value)).toEqual([
      'standard',
      'fast',
      'priority',
    ]);
    expect(speedA?.defaultValue).toBe('fast');
    // Codex 0.175.0 的 model/list 可能带 context 元数据，但没有可写入的请求字段；
    // 不生成不可执行的 Context 控件，避免伪造可选项。
    expect(mockA?.options?.some((option) => option.role === 'context')).toBe(false);

    // 旧形状仍兼容：B 只有三档，且没有服务档位
    const mockB = capabilities.models.find((model) => model.id === 'gpt-mock-b');
    const reasoningB = mockB?.options?.find((option) => option.role === 'reasoning');
    expect(reasoningB?.values?.map((value) => value.value)).toEqual([
      'low',
      'medium',
      'high',
    ]);
    expect(mockB?.options?.find((option) => option.role === 'speed')).toBeUndefined();

    const unavailable = new CodexAppServerRuntime({
      command: 'nbot-codex-missing-command-xyz',
    });
    const missing = await unavailable.detect();
    expect(missing.ready).toBe(false);
    expect(missing.reason).toContain('CODEX_APP_SERVER_UNAVAILABLE');
    await expect(unavailable.openSession(sessionOptions())).rejects.toMatchObject({
      code: 'CODEX_APP_SERVER_UNAVAILABLE',
    });
  }, 10000);

  it('openSession 连续三轮保留上下文，externalRef 全程稳定', async () => {
    const runtime = createRuntime();
    const session = await runtime.openSession(
      sessionOptions({ model: 'gpt-mock-a' })
    );
    const ref = session.externalRef;
    // R1：Codex app-server 子进程必须向注册表提供真实 PID
    expect(typeof session.processId).toBe('number');
    expect(session.processId).toBeGreaterThan(0);
    try {
      let allText = '';
      for (const text of ['第一轮', '第二轮', '第三轮']) {
        const events = await collect(
          session.send({ text, workflowSkill: 'auto' })
        );
        expect(events.some((event) => event.kind === 'done')).toBe(true);
        expect(events.some((event) => event.kind === 'plan')).toBe(true);
        expect(events.some((event) => event.kind === 'usage')).toBe(true);
        allText += textOf(events);
        expect(session.externalRef).toBe(ref);
      }
      expect(allText).toContain('history=1');
      expect(allText).toContain('history=2');
      expect(allText).toContain('history=3');
      expect(allText).toContain('model=gpt-mock-a');
    } finally {
      await session.close();
    }
  }, 10000);

  it('审批 allow_once 放行；reject 经 respondApproval 收尾且命令不执行', async () => {
    const runtime = createRuntime();
    const session = await runtime.openSession(sessionOptions());
    try {
      const seen: NativeApprovalRequest[] = [];
      let events = await collect(
        session.send({
          text: 'needs-approval allow',
          workflowSkill: 'auto',
          requestApproval: async (request) => {
            seen.push(request);
            return { decision: 'approve' };
          },
        })
      );

      expect(seen).toHaveLength(1);
      expect(seen[0].workerReqId).toBe(`codex-${seen[0].reqId}`);
      expect(seen[0].commandText ?? '').toContain('approval-probe');
      expect(seen[0].actionType).toBe('terminal_exec');
      expect(seen[0].options.some((option) => option.kind === 'allow_once')).toBe(
        true
      );
      expect(events.some((event) => event.kind === 'approval_request')).toBe(true);
      let text = textOf(events);
      expect(text).toContain('command executed');
      expect(text).not.toContain('command not executed');

      // 第二轮不通过轮次回调决议，改由外部 respondApproval 拒绝
      const approvalSignal = createSignal<NativeApprovalRequest>();
      const turnPromise = collect(
        session.send({
          text: 'needs-approval reject',
          workflowSkill: 'auto',
          requestApproval: (request) => {
            approvalSignal.resolve(request);
            return new Promise<ApprovalDecisionInput>(() => {
              // 保持挂起，等待 respondApproval
            });
          },
        })
      );
      const pending = await approvalSignal.promise;
      await session.respondApproval(pending.reqId, { decision: 'reject' });

      events = await turnPromise;
      text = textOf(events);
      expect(text).toContain('command not executed');
      expect(text).toContain('rejected');
    } finally {
      await session.close();
    }
  }, 10000);

  it('ask-question 走结构化提问回调并按原生题目 ID 回传答案', async () => {
    const runtime = createRuntime();
    const session = await runtime.openSession(sessionOptions());
    try {
      let seen: NativeQuestionRequest | undefined;
      const events = await collect(
        session.send({
          text: 'ask-question',
          workflowSkill: 'auto',
          requestQuestion: async (request) => {
            seen = request;
            return {
              answers: [{ questionId: 'q1', optionIds: ['staging'] }],
            };
          },
        })
      );
      expect(seen?.questions[0]?.id).toBe('q1');
      expect(events.some((event) => event.kind === 'question')).toBe(true);
      expect(textOf(events)).toContain('staging');
    } finally {
      await session.close();
    }
  }, 10000);

  it('cancel 仅中断当前 turn，随后同一线程仍可继续', async () => {
    const runtime = createRuntime();
    const session = await runtime.openSession(sessionOptions());
    try {
      const stream = session.send({ text: 'slow-turn', workflowSkill: 'auto' });
      const iterator = stream[Symbol.asyncIterator]();

      let sawDelta = false;
      while (!sawDelta) {
        const step = await iterator.next();
        if (step.done) break;
        if (step.value.kind === 'text' && step.value.content) sawDelta = true;
      }
      expect(sawDelta).toBe(true);

      await session.cancel();

      let sawDone = false;
      while (true) {
        const step = await iterator.next();
        if (step.done) break;
        if (step.value.kind === 'done') sawDone = true;
      }
      expect(sawDone).toBe(true);

      const events = await collect(
        session.send({ text: 'after-cancel', workflowSkill: 'auto' })
      );
      expect(textOf(events)).toContain('history=2');
    } finally {
      await session.close();
    }
  }, 10000);

  it('close 后 resumeSession 保留上下文，并在恢复时切换模型与 effort', async () => {
    const stateFile = path.join(
      os.tmpdir(),
      `nbot-codex-mock-${randomUUID()}.json`
    );
    const runtime = createRuntime({ MOCK_CODEX_STATE_FILE: stateFile });
    try {
      const session = await runtime.openSession(
        sessionOptions({
          model: 'gpt-mock-a',
          reasoningEffort: 'low',
          modelOptions: [{ id: 'speed', value: 'priority' }],
        })
      );
      const ref = session.externalRef;
      let events = await collect(
        session.send({ text: '第一轮', workflowSkill: 'auto' })
      );
      let text = textOf(events);
      expect(text).toContain('history=1');
      expect(text).toContain('model=gpt-mock-a');
      expect(text).toContain('effort=low');
      expect(text).toContain('serviceTier=priority');
      await session.close();

      const resumed = await runtime.resumeSession(
        ref,
        sessionOptions({
          model: 'gpt-mock-b',
          modelOptions: [
            { id: 'reasoningEffort', value: 'ultra' },
            { id: 'speed', value: 'fast' },
          ],
        })
      );
      try {
        expect(resumed.externalRef).toBe(ref);
        events = await collect(
          resumed.send({ text: '第二轮', workflowSkill: 'auto' })
        );
        text = textOf(events);
        expect(text).toContain('history=2');
        expect(text).toContain('model=gpt-mock-b');
        expect(text).toContain('effort=ultra');
        expect(text).toContain('serviceTier=fast');
      } finally {
        await resumed.close();
      }
    } finally {
      rmSync(stateFile, { force: true });
    }
  }, 10000);

  it('setOptions 在下一轮生效，线程引用保持不变', async () => {
    const runtime = createRuntime();
    const session = await runtime.openSession(
      sessionOptions({ model: 'gpt-mock-a', reasoningEffort: 'low' })
    );
    const ref = session.externalRef;
    try {
      await session.setOptions?.({
        model: 'gpt-mock-b',
        reasoningEffort: 'ultra',
        modelOptions: [{ id: 'speed', value: 'fast' }],
      });
      const events = await collect(
        session.send({ text: '切换档位', workflowSkill: 'auto' })
      );
      const text = textOf(events);
      expect(session.externalRef).toBe(ref);
      expect(text).toContain('model=gpt-mock-b');
      expect(text).toContain('effort=ultra');
      expect(text).toContain('serviceTier=fast');
    } finally {
      await session.close();
    }
  }, 10000);

  it('从快速切回标准时显式发送 serviceTier=default，避免旧线程沿用 fast', async () => {
    const runtime = createRuntime();
    const session = await runtime.openSession(
      sessionOptions({
        model: 'gpt-mock-a',
        modelOptions: [{ id: 'speed', value: 'fast' }],
      })
    );
    try {
      let events = await collect(
        session.send({ text: '快速', workflowSkill: 'auto' })
      );
      expect(textOf(events)).toContain('serviceTier=fast');
      expect(textOf(events)).toContain('serviceTierCleared=false');
      await session.setOptions?.({
        modelOptions: [{ id: 'speed', value: 'standard' }],
      });
      events = await collect(
        session.send({ text: '标准', workflowSkill: 'auto' })
      );
      expect(textOf(events)).toContain('serviceTier=standard');
      expect(textOf(events)).toContain('serviceTierCleared=true');
    } finally {
      await session.close();
    }
  }, 10000);

  it('resumeSession 对不存在的线程显式报 CODEX_THREAD_NOT_FOUND，绝不静默新建', async () => {
    const runtime = createRuntime();
    await expect(
      runtime.resumeSession('missing-thread-id', sessionOptions())
    ).rejects.toMatchObject({ code: 'CODEX_THREAD_NOT_FOUND' });
  }, 10000);

  it('事件归一保留 item.id/父线程，覆盖 plan、usage 与未知通知降级', () => {
    const text = normalizeCodexNotification('item/completed', {
      threadId: 'thread-child',
      parentThreadId: 'thread-parent',
      item: { id: 'item-1', type: 'agentMessage', text: 'hello' },
    });
    expect(text.kind).toBe('text');
    expect(text.providerItemId).toBe('item-1');
    expect(text.parentId).toBe('thread-parent');
    expect(text.content).toBe('hello');

    const command = normalizeCodexNotification('item/started', {
      item: { id: 'cmd-1', type: 'commandExecution', command: ['echo', 'hi'] },
    });
    expect(command.kind).toBe('tool_call');
    expect(command.commandText).toBe('echo hi');
    const commandTool = command.payload?.tool as {
      kind?: string;
      name?: string;
      status?: string;
    };
    expect(commandTool.kind).toBe('command');
    expect(commandTool.name).toBe('echo hi');
    expect(commandTool.status).toBe('running');

    const userMessage = normalizeCodexNotification('item/completed', {
      item: {
        id: 'user-1',
        type: 'userMessage',
        content: '【NBot 内置编程工作流运行时指令】不应显示',
      },
    });
    expect(userMessage.kind).toBe('status');
    expect(userMessage.content).toBeUndefined();
    expect(userMessage.payload?.suppressed).toBe(true);

    const mcp = normalizeCodexNotification('item/completed', {
      item: {
        id: 'mcp-1',
        type: 'mcpToolCall',
        server: 'github',
        tool: 'search_repositories',
        status: 'completed',
        arguments: { token: 'Bearer abcdef123456' },
        output: 'ok',
      },
    });
    const mcpTool = mcp.payload?.tool as {
      kind?: string;
      server?: string;
      name?: string;
      status?: string;
      risk?: string;
      argumentsPreview?: string;
    };
    expect(mcpTool.kind).toBe('mcp');
    expect(mcpTool.server).toBe('github');
    expect(mcpTool.name).toBe('search_repositories');
    expect(mcpTool.status).toBe('completed');
    expect(mcpTool.risk).toBe('unknown');
    expect(mcpTool.argumentsPreview).not.toContain('abcdef123456');

    const search = normalizeCodexNotification('item/completed', {
      item: { id: 'search-1', type: 'webSearch', query: 'nbot', status: 'completed' },
    });
    const searchTool = search.payload?.tool as { kind?: string; name?: string };
    expect(searchTool.kind).toBe('search');
    expect(searchTool.name).toBe('nbot');

    const diff = normalizeCodexNotification('item/completed', {
      item: {
        id: 'diff-1',
        type: 'fileChange',
        changes: [{ path: 'src/a.ts', diff: '+added' }],
      },
    });
    expect(diff.kind).toBe('diff');
    expect(diff.targetPath).toBe('src/a.ts');
    expect(diff.diffText).toBe('+added');

    const plan = normalizeCodexNotification('turn/plan/updated', {
      threadId: 'thread-1',
      plan: [{ step: '读上下文', status: 'completed' }],
    });
    expect(plan.kind).toBe('plan');
    expect(Array.isArray(plan.payload?.entries)).toBe(true);

    const usage = normalizeCodexNotification('thread/tokenUsage/updated', {
      threadId: 'thread-1',
      tokenUsage: {
        total: { inputTokens: 3, outputTokens: 4, totalTokens: 7 },
      },
    });
    expect(usage.kind).toBe('usage');
    expect(usage.payload?.inputTokens).toBe(3);
    expect(usage.payload?.totalTokens).toBe(7);

    const subagent = normalizeCodexNotification('subagent/started', {
      parentThreadId: 'thread-1',
      threadId: 'thread-child-1',
      title: '子代理',
    });
    expect(subagent.kind).toBe('subagent');
    expect(subagent.parentId).toBe('thread-1');

    const unknown = normalizeCodexNotification('provider/newThing', {
      threadId: 'thread-1',
      foo: 'bar',
    });
    expect(unknown.kind).toBe('status');
    expect(unknown.payload?.method).toBe('provider/newThing');
  });

  it('工具预览脱敏并截断，diff 附带 file 元数据', () => {
    const longArgs = 'a'.repeat(3000);
    const truncated = normalizeCodexNotification('item/completed', {
      item: {
        id: 'mcp-long',
        type: 'mcpToolCall',
        server: 'github',
        tool: 'run',
        arguments: { token: 'ghp_abcdefghijklmnop', payload: longArgs },
        output: 'done',
      },
    });
    const tool = truncated.payload?.tool as {
      argumentsPreview?: string;
      truncated?: boolean;
    };
    expect(tool.argumentsPreview).toContain('[已截断]');
    expect(tool.argumentsPreview).not.toContain('ghp_abcdefghijklmnop');
    expect(tool.truncated).toBe(true);

    const secretCommand = normalizeCodexNotification('item/completed', {
      item: {
        id: 'cmd-secret',
        type: 'commandExecution',
        command: 'curl -H "Authorization: Bearer sk-abcdefgh123456"',
        output: 'ok',
      },
    });
    expect(secretCommand.commandText).not.toContain('sk-abcdefgh123456');
    expect(secretCommand.commandText).toContain('Bearer [REDACTED]');

    const diff = normalizeCodexNotification('item/completed', {
      item: {
        id: 'diff-2',
        type: 'fileChange',
        changes: [{ path: 'src/b.ts', diff: '+b' }],
      },
    });
    const diffTool = diff.payload?.tool as { kind?: string; status?: string };
    expect(diffTool.kind).toBe('file');
    expect(diffTool.status).toBe('completed');
  });

  it('能力事件后 turn/start 报错或缺失 turnId 都不确认接收，真实成功只确认一次且回调失败不重跑', async () => {
    for (const mode of ['error', 'missing_turn_id']) {
      const runtime = createRuntime({ MOCK_CODEX_TURN_MODE: mode });
      const session = await runtime.openSession(sessionOptions());
      try {
        let accepted = 0;
        const events = await collect(session.send({
          text: 'startup-rejected', workflowSkill: 'auto', onAccepted: () => { accepted += 1; },
        }));
        expect(events.some((event) => event.kind === 'error')).toBe(true);
        expect(events.some((event) => event.kind === 'done')).toBe(true);
        expect(accepted).toBe(0);
      } finally {
        await session.close();
      }
    }

    const runtime = createRuntime();
    const session = await runtime.openSession(sessionOptions());
    try {
      let accepted = 0;
      const events = await collect(session.send({
        text: 'accepted-once',
        workflowSkill: 'auto',
        onAccepted: async () => {
          accepted += 1;
          throw new Error('回执写入失败');
        },
      }));
      expect(accepted).toBe(1);
      expect(events.some((event) => event.kind === 'error')).toBe(false);
      expect(events.some((event) => event.kind === 'done')).toBe(true);
      expect(textOf(events)).toContain('history=1');
      expect(textOf(events)).toContain('accepted-once');
    } finally {
      await session.close();
    }
  }, 15000);

  it('B2-4 账号指纹只返回哈希，不暴露明文；无法确定账号返回 null', async () => {
    const runtime = createRuntime({ MOCK_CODEX_ACCOUNT: 'alice@example.com' });
    const fingerprint = await runtime.getAccountFingerprint();
    expect(fingerprint?.fingerprint).toMatch(/^[a-f0-9]{16}$/);
    expect(JSON.stringify(fingerprint)).not.toContain('alice');

    const unknown = createRuntime({ MOCK_CODEX_ACCOUNT: '' });
    expect(await unknown.getAccountFingerprint()).toBeNull();
  });
});
