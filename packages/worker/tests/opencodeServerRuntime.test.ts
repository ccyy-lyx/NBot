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

describe('OpenCode 真实接收证据', () => {
  function promptFetch(
    baseFetch: typeof fetch,
    handler: (body: Record<string, unknown>, sessionRef: string) => Response
  ): typeof fetch {
    let sessionRef = '';
    const wrapped = (async (...args: Parameters<typeof fetch>) => {
      const [input, init] = args;
      const url = String(input);
      if (init?.method === 'POST' && (url.endsWith('/prompt') || url.endsWith('/message'))) {
        const body = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>;
        return handler(body, sessionRef);
      }
      return baseFetch(input, init);
    }) as typeof fetch;
    // 会话 ID 在 open 之后由测试写入，供响应绑定校验使用。
    (wrapped as unknown as { setSessionRef(value: string): void }).setSessionRef = (value: string) => {
      sessionRef = value;
    };
    return wrapped;
  }

  function requestIdOf(body: Record<string, unknown>): string {
    const metadata = body.metadata as Record<string, unknown> | undefined;
    return String(metadata?.nbotRequestId ?? '');
  }

  async function runPrompt(
    mock: MockServer,
    handler: (body: Record<string, unknown>, sessionRef: string) => Response,
    text: string,
    onAccepted?: () => void | Promise<void>
  ): Promise<AgentEvent[]> {
    const fetchImpl = promptFetch(fetch, handler) as typeof fetch & { setSessionRef(value: string): void };
    const runtime = makeRuntime(mock.url, { fetchImpl });
    const session = await runtime.openSession(sessionOptions(`nbot-${Math.random().toString(36).slice(2)}`));
    fetchImpl.setSessionRef(session.externalRef);
    return collectEvents(session, { text, workflowSkill: 'auto', onAccepted });
  }

  const jsonResponse = (data: unknown) => new Response(JSON.stringify(data), {
    status: 200, headers: { 'content-type': 'application/json' },
  });
  const sseResponse = (frames: string[]) => new Response(frames.join(''), {
    status: 200, headers: { 'content-type': 'text/event-stream' },
  });

  it('只有绑定本轮会话与消息的结果/事件才确认一次，空 JSON、伪造会话、后续拒绝与断流不确认', async () => {
    const mock = await startMock();
    const direct = makeRuntime(mock.url);
    expect(direct.isPromptResultAccepted({ sessionID: 'here', parts: [null] }, 'here', 'current')).toBe(false);
    expect(direct.isPromptResultAccepted({ sessionID: 'here', parts: [{}] }, 'here', 'current')).toBe(false);
    expect(direct.isPromptResultAccepted({
      sessionID: 'here',
      parts: [{ type: 'text', text: 'old', metadata: { nbotRequestId: 'other' } }],
    }, 'here', 'current')).toBe(false);
    let accepts = 0;
    await runPrompt(mock, (body, ref) => jsonResponse({
      info: { id: 'msg-1', sessionID: ref, role: 'assistant',
        metadata: { nbotRequestId: requestIdOf(body) } },
      parts: [{ type: 'text', text: '同步成功' }],
    }), '同步确认', () => { accepts += 1; });
    expect(accepts).toBe(1);

    const negatives: Array<[(body: Record<string, unknown>, ref: string) => Response, string]> = [
      [() => jsonResponse({}), '空 JSON'],
      [(_body, ref) => jsonResponse({ sessionID: ref, parts: [null] }), 'JSON 空 part'],
      [(_body, ref) => jsonResponse({ sessionID: ref, parts: [{}] }), 'JSON 无类型 part'],
      [(_body, ref) => jsonResponse({ sessionID: ref, parts: [{ type: 'text' }] }), 'JSON 无内容无标识 part'],
      [(_body, ref) => jsonResponse({ sessionID: ref, parts: [{ type: 'text', text: '' }] }), 'JSON 空文本 part'],
      [(_body, ref) => jsonResponse({
        sessionID: ref,
        parts: [{ type: 'text', text: 'old', metadata: { nbotRequestId: 'other' } }],
      }), 'JSON part 跨轮请求标识'],
      [(_body, ref) => jsonResponse({
        sessionID: ref,
        parts: [{ type: 'text', text: '冲突', sessionID: `${ref}-other` }],
      }), 'JSON part 会话冲突'],
      [(_body, ref) => jsonResponse({
        info: { id: 'msg-x', sessionID: `${ref}-forged`, role: 'assistant' },
        parts: [{ type: 'text', text: '伪造会话' }],
      }), '伪造会话'],
      [(body, ref) => jsonResponse({
        info: { id: 'msg-w', sessionID: ref, metadata: { nbotRequestId: `${requestIdOf(body)}-wrong` } },
        parts: [{ type: 'text', text: '错请求标识' }],
      }), '请求标识不匹配'],
      [(_body, ref) => jsonResponse({
        info: { id: 'msg-e', sessionID: ref, error: { message: '后续拒绝' } }, parts: [],
      }), '后续拒绝'],
      [(_body, ref) => sseResponse([
        'event: server.connected\ndata: {"type":"server.connected"}\n\n',
        `event: session.status\ndata: {"type":"session.status","properties":{"sessionID":"${ref}"}}\n\n`,
      ]), '普通 SSE 状态'],
      [() => sseResponse([
        'event: message.part.updated\ndata: {"type":"message.part.updated","properties":{"sessionID":"other","part":{"id":"p1","sessionID":"other","type":"text","text":"越权"}}}\n\n',
      ]), '伪造事件会话'],
      [(_body, ref) => sseResponse([
        `event: message.part.updated\ndata: {"type":"message.part.updated","properties":{"sessionID":"other","part":{"id":"p1","sessionID":"${ref}","type":"text","text":"冲突"}}}\n\n`,
      ]), 'SSE 会话字段冲突'],
      [(_body, ref) => sseResponse([
        `event: message.part.updated\ndata: {"type":"message.part.updated","properties":{"sessionID":"${ref}","part":{"id":"p1","sessionID":"${ref}","type":"text","text":"old","metadata":{"nbotRequestId":"other"}}}}\n\n`,
      ]), 'SSE 跨轮请求标识'],
      [(_body, ref) => sseResponse([
        `event: message.part.updated\ndata: {"type":"message.part.updated","properties":{"sessionID":"${ref}","part":{"sessionID":"${ref}","type":"text"}}}\n\n`,
      ]), 'SSE 无内容无标识 part'],
      [(_body, ref) => sseResponse([
        `event: message.updated\ndata: {"type":"message.updated","properties":{"info":{"sessionID":"${ref}","role":"assistant"}}}\n\n`,
      ]), 'SSE 消息无标识'],
      [(_body, ref) => sseResponse([
        `event: session.error\ndata: {"type":"session.error","properties":{"sessionID":"${ref}","error":{"message":"拒绝"}}}\n\n`,
      ]), 'SSE 拒绝'],
    ];
    for (const [handler, label] of negatives) {
      let called = 0;
      const events = await runPrompt(mock, handler, label, () => { called += 1; });
      expect(called, label).toBe(0);
      expect(events.some((event) => event.kind === 'done' || event.kind === 'error')).toBe(true);
    }

    let cutCalled = 0;
    await runPrompt(mock, () => new Response(new ReadableStream({
      start(controller) { controller.error(new Error('模拟断流')); },
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } }), '断流', () => {
      cutCalled += 1;
    });
    expect(cutCalled).toBe(0);

    let sseCalled = 0;
    const sseFrames = [
      `event: message.part.updated\ndata: {"type":"message.part.updated","properties":{"sessionID":"REF","part":{"id":"p1","sessionID":"REF","type":"text","text":"首事件"}}}\n\n`,
      `event: message.part.updated\ndata: {"type":"message.part.updated","properties":{"sessionID":"REF","part":{"id":"p2","sessionID":"REF","type":"text","text":"第二事件"}}}\n\n`,
    ];
    const sseEvents = await runPrompt(mock, (_body, ref) => sseResponse(sseFrames.map((frame) => frame.replaceAll('REF', ref))),
      'SSE 多次事件', () => { sseCalled += 1; });
    expect(sseCalled).toBe(1);
    expect(textOf(sseEvents)).toContain('首事件');
    expect(textOf(sseEvents)).toContain('第二事件');

    let messageUpdatedCalled = 0;
    await runPrompt(mock, (_body, ref) => sseResponse([
      `event: message.updated\ndata: {"type":"message.updated","properties":{"info":{"id":"msg-u1","sessionID":"${ref}","role":"assistant"}}}\n\n`,
      `event: session.idle\ndata: {"type":"session.idle","properties":{"sessionID":"${ref}"}}\n\n`,
    ]), '消息更新确认', () => { messageUpdatedCalled += 1; });
    expect(messageUpdatedCalled).toBe(1);

    let failedCalls = 0;
    await runPrompt(mock, (_body, ref) => jsonResponse({
      info: { id: 'msg-f', sessionID: ref, role: 'assistant' },
      parts: [{ type: 'text', text: '回调异常' }],
    }), '回调异常保持未知', () => {
      failedCalls += 1;
      throw new Error('模拟回执持久化失败');
    });
    expect(failedCalls).toBe(1);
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
