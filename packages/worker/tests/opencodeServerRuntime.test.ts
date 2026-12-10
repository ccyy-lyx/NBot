import { afterEach, describe, expect, it } from 'vitest';
// @ts-expect-error 测试夹具是无类型声明的 .mjs 文件，仅测试进程内使用
import { startMockOpenCodeServer } from './fixtures/mockOpenCodeServer.mjs';
import { OpenCodeServerRuntime } from '../src/runtime/opencodeServerRuntime.js';
import type { OpenCodeServerRuntimeOptions } from '../src/runtime/opencodeServerRuntime.js';
import { parseOpenCodeSse } from '../src/runtime/opencodeSse.js';
import type {
  AgentEvent,
  AgentSession,
  NativeApprovalRequest,
  SessionOptions,
  TurnInput,
} from '../src/runtime/types.js';

interface MockSessionState {
  id: string;
  parentID: string | null;
  cwd: string | null;
  title: string;
  history: string[];
  writes: Array<{ path: string; turn: number }>;
  permissionReplies: Array<{
    permissionId: string;
    sessionID: string | null;
    response: string;
    allow: boolean;
    at: string;
  }>;
  interrupts: number;
  lastPrompt?: { model?: unknown; reasoningEffort?: unknown } | null;
  lastModelSwitch?: Record<string, unknown> | null;
  children: string[];
}

interface MockState {
  version: string;
  sessions: MockSessionState[];
}

interface MockServer {
  url: string;
  port: number;
  version: string;
  getState(): MockState;
  close(): Promise<void>;
}

const servers: MockServer[] = [];
const runtimes: OpenCodeServerRuntime[] = [];

afterEach(async () => {
  await Promise.all(
    runtimes.splice(0).map((runtime) => runtime.close().catch(() => undefined))
  );
  await Promise.all(
    servers.splice(0).map((server) => server.close().catch(() => undefined))
  );
});

async function startMock(options: { version?: string } = {}): Promise<MockServer> {
  const server = (await startMockOpenCodeServer(options)) as MockServer;
  servers.push(server);
  return server;
}

function makeRuntime(
  baseUrl: string,
  extra: Partial<OpenCodeServerRuntimeOptions> = {}
): OpenCodeServerRuntime {
  const runtime = new OpenCodeServerRuntime({ baseUrl, ...extra });
  runtimes.push(runtime);
  return runtime;
}

function sessionOptions(
  id: string,
  extra: Partial<SessionOptions> = {}
): SessionOptions {
  return {
    nbotSessionId: id,
    cwd: 'D:/mock-workspace',
    permissionMode: 'full',
    ...extra,
  };
}

async function collectEvents(
  session: AgentSession,
  input: TurnInput
): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const event of session.send(input)) events.push(event);
  return events;
}

function textOf(events: AgentEvent[]): string {
  return events
    .filter((event) => event.kind === 'text' && event.content)
    .map((event) => event.content)
    .join('\n');
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('OpenCode SSE 解析', () => {
  it('支持分块、多行 data、注释与 keepalive', async () => {
    async function* chunks(): AsyncGenerator<string> {
      yield 'event: patch\r\ndata: {"a":\r\n';
      yield 'data: 1}\r\n\r\n: keepalive\r\n\r\n';
      yield 'data: 纯文本\n\n';
    }
    const messages: Array<{ event?: string; payload: unknown }> = [];
    for await (const message of parseOpenCodeSse(chunks())) {
      messages.push(message);
    }
    expect(messages).toHaveLength(2);
    expect(messages[0]).toEqual({ event: 'patch', payload: { a: 1 } });
    expect(messages[1].payload).toBe('纯文本');
  });
});

describe('OpenCode server 原生运行时（mock HTTP/SSE）', () => {
  it('detect 读取 health 并通过 >=2.0.0 版本门禁', async () => {
    const mock = await startMock({ version: '2.4.5' });
    const runtime = makeRuntime(mock.url);

    await expect(runtime.detect()).resolves.toEqual({
      ready: true,
      version: '2.4.5',
    });
  });

  it('open 后连续 3 轮 prompt 保留上下文，externalRef 即原生 session id', async () => {
    const mock = await startMock();
    const runtime = makeRuntime(mock.url);
    const refs: string[] = [];
    const session = await runtime.openSession(
      sessionOptions('nbot-open', {
        onExternalRef: (ref) => {
          refs.push(ref);
        },
      })
    );

    expect(session.runtimeKind).toBe('opencode-server');
    expect(session.implementation).toBe('opencode-server');
    expect(refs).toEqual([session.externalRef]);

    const texts: string[] = [];
    for (const text of ['第一轮', '第二轮', '第三轮']) {
      const events = await collectEvents(session, {
        text,
        workflowSkill: 'auto',
      });
      expect(events[events.length - 1]?.kind).toBe('done');
      texts.push(textOf(events));
    }

    expect(texts[2]).toContain('第一轮');
    expect(texts[2]).toContain('第二轮');
    expect(texts[2]).toContain('第三轮');
    const state = mock.getState();
    const native = state.sessions.find(
      (item) => item.id === session.externalRef
    );
    expect(native?.history).toEqual(['第一轮', '第二轮', '第三轮']);
    expect(native?.cwd).toBe('D:/mock-workspace');
  });

  it('session close 后 resume 复用同一原生 session 并延续历史；缺失 ref 显式报错', async () => {
    const mock = await startMock();
    const runtime = makeRuntime(mock.url);
    const opened = await runtime.openSession(sessionOptions('nbot-resume'));
    await collectEvents(opened, { text: '甲轮', workflowSkill: 'auto' });
    const ref = opened.externalRef;
    await opened.close();

    const resumed = await runtime.resumeSession(
      ref,
      sessionOptions('nbot-resume-2')
    );
    expect(resumed.externalRef).toBe(ref);
    const events = await collectEvents(resumed, {
      text: '乙轮',
      workflowSkill: 'auto',
    });
    expect(textOf(events)).toContain('甲轮');

    const state = mock.getState();
    const native = state.sessions.find((item) => item.id === ref);
    expect(native?.history).toEqual(['甲轮', '乙轮']);

    await expect(
      runtime.resumeSession('ses_missing', sessionOptions('nbot-missing'))
    ).rejects.toMatchObject({ code: 'OPENCODE_SESSION_NOT_FOUND' });
  });

  it('fork 返回独立新 session，父会话历史不受子会话影响', async () => {
    const mock = await startMock();
    const runtime = makeRuntime(mock.url);
    const parent = await runtime.openSession(sessionOptions('nbot-fork-parent'));
    await collectEvents(parent, { text: '父一', workflowSkill: 'auto' });
    await collectEvents(parent, { text: '父二', workflowSkill: 'auto' });

    const fork = await runtime.forkSession(
      parent.externalRef,
      sessionOptions('nbot-fork-child')
    );
    expect(fork.externalRef).not.toBe(parent.externalRef);

    const forkEvents = await collectEvents(fork, {
      text: '子一',
      workflowSkill: 'auto',
    });
    expect(textOf(forkEvents)).toContain('父一');
    expect(textOf(forkEvents)).toContain('子一');

    const state = mock.getState();
    const parentState = state.sessions.find(
      (item) => item.id === parent.externalRef
    );
    const forkState = state.sessions.find(
      (item) => item.id === fork.externalRef
    );
    expect(parentState?.history).toEqual(['父一', '父二']);
    expect(forkState?.history).toEqual(['父一', '父二', '子一']);
    expect(forkState?.parentID).toBe(parent.externalRef);
  });

  it('permission.asked 调用审批回调：allow 仅执行一次，reject 零写入且保留原生选项', async () => {
    const mock = await startMock();
    const runtime = makeRuntime(mock.url);
    const session = await runtime.openSession(sessionOptions('nbot-permission'));
    const approvals: NativeApprovalRequest[] = [];

    const allowEvents = await collectEvents(session, {
      text: 'needs-approval 第一次',
      workflowSkill: 'auto',
      requestApproval: async (request) => {
        approvals.push(request);
        return { decision: 'approve', optionId: 'allow_once' };
      },
    });
    expect(allowEvents.some((event) => event.kind === 'approval_request')).toBe(
      true
    );
    expect(allowEvents[allowEvents.length - 1]?.kind).toBe('done');
    expect(approvals).toHaveLength(1);
    expect(approvals[0].actionType).toBe('file_write');
    expect(approvals[0].targetPath).toBe('src/mock-approval.ts');
    expect(approvals[0].diffText).toContain('+// NBot mock permission');
    expect(approvals[0].options.map((option) => option.kind)).toEqual([
      'allow_once',
      'reject_once',
    ]);

    let state = mock.getState();
    let native = state.sessions.find(
      (item) => item.id === session.externalRef
    );
    expect(native?.writes).toHaveLength(1);
    expect(native?.permissionReplies[0]?.allow).toBe(true);
    expect(native?.permissionReplies[0]?.response).toBe('allow_once');

    const rejectEvents = await collectEvents(session, {
      text: 'needs-approval 第二次',
      workflowSkill: 'auto',
      requestApproval: async () => ({ decision: 'reject' }),
    });
    expect(textOf(rejectEvents)).toContain('审批已拒绝');

    state = mock.getState();
    native = state.sessions.find((item) => item.id === session.externalRef);
    expect(native?.writes).toHaveLength(1);
    expect(native?.permissionReplies[1]?.allow).toBe(false);
    expect(native?.permissionReplies[1]?.response).toBe('reject');
  });

  it('审批挂起时 cancel 以拒绝收尾，不执行写入且会话可继续', async () => {
    const mock = await startMock();
    const runtime = makeRuntime(mock.url);
    const session = await runtime.openSession(sessionOptions('nbot-cancel-approval'));
    const seen: AgentEvent[] = [];

    const turn = (async () => {
      for await (const event of session.send({
        text: 'needs-approval 挂起等待',
        workflowSkill: 'auto',
        requestApproval: () => new Promise(() => undefined),
      })) {
        seen.push(event);
      }
    })();

    const deadline = Date.now() + 3000;
    while (
      !seen.some((event) => event.kind === 'approval_request') &&
      Date.now() < deadline
    ) {
      await sleep(10);
    }
    expect(
      seen.some((event) => event.kind === 'approval_request')
    ).toBe(true);

    await session.cancel();
    await Promise.race([
      turn,
      sleep(3000).then(() => {
        throw new Error('审批挂起时取消未结束当前轮次');
      }),
    ]);

    const state = mock.getState();
    const native = state.sessions.find(
      (item) => item.id === session.externalRef
    );
    expect(native?.writes).toHaveLength(0);
    expect(native?.permissionReplies[0]?.allow).toBe(false);

    const after = await collectEvents(session, {
      text: '取消审批后继续',
      workflowSkill: 'auto',
    });
    expect(textOf(after)).toContain('取消审批后继续');
  });

  it('usage 事件归一为统一 usage payload；mock 省略时不伪造 0', async () => {
    const mock = await startMock();
    const runtime = makeRuntime(mock.url);
    const session = await runtime.openSession(sessionOptions('nbot-usage'));

    const usageEvents = await collectEvents(session, {
      text: '统计本轮用量',
      workflowSkill: 'auto',
    });
    const usage = usageEvents.find((event) => event.kind === 'usage');
    expect(usage?.payload).toMatchObject({
      event: 'usage',
      inputTokens: 12,
      outputTokens: 34,
      totalTokens: 46,
      reasoningTokens: 3,
      cacheReadTokens: 2,
    });

    const noUsageEvents = await collectEvents(session, {
      text: 'no-usage 本轮不提供用量',
      workflowSkill: 'auto',
    });
    expect(noUsageEvents.some((event) => event.kind === 'usage')).toBe(false);
  });

  it('compaction 与 subagent 事件按类型归一并保留父子关系', async () => {
    const mock = await startMock();
    const runtime = makeRuntime(mock.url);
    const session = await runtime.openSession(sessionOptions('nbot-events'));

    const events = await collectEvents(session, {
      text: 'compaction subagent 事件',
      workflowSkill: 'auto',
    });
    const compaction = events.find(
      (event) =>
        event.kind === 'status' && event.payload?.event === 'compaction'
    );
    expect(compaction?.content).toContain('mock 上下文已压缩');

    const subagent = events.find((event) => event.kind === 'subagent');
    expect(subagent?.parentId).toBe(session.externalRef);
    expect(subagent?.payload?.childSessionId).toBe('ses_child_1');
  });

  it('cancel 只中断当前轮次，随后同一会话可继续发送', async () => {
    const mock = await startMock();
    const runtime = makeRuntime(mock.url);
    const session = await runtime.openSession(sessionOptions('nbot-interrupt'));
    const seen: AgentEvent[] = [];

    const turn = (async () => {
      for await (const event of session.send({
        text: 'slow-turn 长任务',
        workflowSkill: 'auto',
      })) {
        seen.push(event);
      }
    })();

    const deadline = Date.now() + 3000;
    while (
      !seen.some((event) => event.kind === 'text') &&
      Date.now() < deadline
    ) {
      await sleep(10);
    }
    expect(seen.some((event) => event.kind === 'text')).toBe(true);

    await session.cancel();
    await Promise.race([
      turn,
      sleep(3000).then(() => {
        throw new Error('取消后当前轮次未结束');
      }),
    ]);
    expect(seen[seen.length - 1]?.kind).toBe('done');
    expect(seen[seen.length - 1]?.content).toContain('中断');

    const state = mock.getState();
    const native = state.sessions.find(
      (item) => item.id === session.externalRef
    );
    expect(native?.interrupts).toBeGreaterThanOrEqual(1);

    const after = await collectEvents(session, {
      text: '中断后继续',
      workflowSkill: 'auto',
    });
    expect(textOf(after)).toContain('中断后继续');
    expect(after[after.length - 1]?.kind).toBe('done');
  });

  it('listCapabilities 从 mock 的 models/agents/commands/skills 映射，不伪造', async () => {
    const mock = await startMock();
    const runtime = makeRuntime(mock.url);

    const capabilities = await runtime.listCapabilities();
    expect(capabilities.source).toBe('worker');
    expect(capabilities.models.map((model) => model.id)).toContain(
      'mock/mock-large'
    );
    expect(capabilities.modes).toEqual(
      expect.arrayContaining(['build', 'plan'])
    );
    expect(
      capabilities.actions.find((action) => action.id === 'review')?.kind
    ).toBe('command');
    expect(
      capabilities.actions.find((action) => action.id === 'coding-flow')?.kind
    ).toBe('skill');
    expect(
      capabilities.actions.find((action) => action.kind === 'fork')?.support
    ).toBe('supported');
    expect(capabilities.supportsFork).toBe(true);
    expect(capabilities.supportsResume).toBe(true);
    const large = capabilities.models.find(
      (model) => model.id === 'mock/mock-large'
    );
    const context = large?.options?.find((option) => option.role === 'context');
    expect(context?.values).toEqual([{ value: '200000', label: '200K' }]);
    expect(context?.note).toContain('limit.context');
    const reasoning = large?.options?.find(
      (option) => option.role === 'reasoning'
    );
    expect(reasoning?.id).toBe('reasoningEffort');
    expect(reasoning?.values?.map((value) => value.value)).toEqual([
      'low',
      'medium',
      'high',
      'xhigh',
    ]);
    expect(reasoning?.defaultValue).toBe('medium');
    expect(
      reasoning?.values?.find((value) => value.value === 'xhigh')?.label
    ).toBe('Extra High');
    const small = capabilities.models.find(
      (model) => model.id === 'mock/mock-small'
    );
    const smallReasoning = small?.options?.find(
      (option) => option.role === 'reasoning'
    );
    expect(smallReasoning?.values?.map((value) => value.value)).toEqual([
      'none',
      'thinking',
    ]);
    expect(smallReasoning?.defaultValue).toBe('none');
    expect(capabilities.catalog?.source).toBe('opencode-server');
  });

  it('provider 元数据失败时回退 opencode models：只列 ID，不伪造档位', async () => {
    const runtime = makeRuntime('http://127.0.0.1:1', {
      fetchImpl: async () =>
        new Response('provider metadata unavailable', { status: 503 }),
      listModelsCli: async () =>
        'cli/model-a\ncli/model-b\nopencode/cli-c\n',
    });
    const capabilities = await runtime.listCapabilities();
    expect(capabilities.models.map((model) => model.id)).toEqual([
      'cli/model-a',
      'cli/model-b',
      'opencode/cli-c',
    ]);
    expect(
      capabilities.models.every((model) => (model.options?.length ?? 0) === 0)
    ).toBe(true);
    expect(capabilities.catalog?.source).toBe('opencode-cli');
    expect(capabilities.catalog?.note).toContain('仅模型 ID');
    expect(capabilities.source).toBe('worker');
    expect(capabilities.reason).toContain('OPENCODE_CAPABILITIES_PARTIAL');
  });

  it('会话内 setOptions 原地更新下一轮 prompt 的模型与思考强度', async () => {
    const mock = await startMock();
    const runtime = makeRuntime(mock.url);
    const session = await runtime.openSession(sessionOptions('set-options'));
    await session.setOptions?.({
      model: 'mock/mock-small',
      reasoningEffort: 'high',
    });
    const events = await collectEvents(session, {
      text: '切模型后继续',
      workflowSkill: 'auto',
    });
    expect(textOf(events)).toContain('切模型后继续');
    const state = mock.getState();
    expect(state.sessions[0].lastPrompt?.model).toEqual({
      providerID: 'mock',
      modelID: 'mock-small',
      variant: 'high',
    });
    expect(state.sessions[0].lastPrompt?.reasoningEffort).toBe('high');
    expect(state.sessions[0].lastModelSwitch).toEqual({
      id: 'mock-small',
      providerID: 'mock',
      variant: 'high',
    });
  });

  it('OpenCode variant 走 v2 切模型；thinking 不冒充 reasoningEffort', async () => {
    const mock = await startMock();
    const runtime = makeRuntime(mock.url);
    const session = await runtime.openSession(sessionOptions('variant-switch'));
    await session.setOptions?.({
      model: 'mock/mock-small',
      modelOptions: [{ id: 'reasoningEffort', value: 'thinking' }],
    });
    const events = await collectEvents(session, {
      text: '切到 thinking 后继续',
      workflowSkill: 'auto',
    });
    expect(textOf(events)).toContain('切到 thinking 后继续');
    const state = mock.getState();
    expect(state.sessions[0].lastModelSwitch).toEqual({
      id: 'mock-small',
      providerID: 'mock',
      variant: 'thinking',
    });
    expect(state.sessions[0].lastPrompt?.model).toEqual({
      providerID: 'mock',
      modelID: 'mock-small',
      variant: 'thinking',
    });
    expect(state.sessions[0].lastPrompt?.reasoningEffort).toBeNull();
  });

  it('版本低于 2.0.0 时 detect 返回 OPENCODE_VERSION_UNSUPPORTED', async () => {
    const mock = await startMock({ version: '1.0.0' });
    const runtime = makeRuntime(mock.url);

    const status = await runtime.detect();
    expect(status.ready).toBe(false);
    expect(status.version).toBe('1.0.0');
    expect(status.reason).toContain('OPENCODE_VERSION_UNSUPPORTED');
  });
});
