import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  AgentEvent,
  AgentSession,
  ApprovalDecisionInput,
  NativeApprovalRequest,
  QuestionAnswerInput,
  SessionOptions,
  TurnInput,
} from '../src/runtime/types.js';
import { AcpRuntime } from '../src/runtime/acpRuntime.js';
import { createClaudeAcpRuntime } from '../src/runtime/claudeAcpRuntime.js';

const FIXTURE = fileURLToPath(
  new URL('./fixtures/mockAcpAgent.mjs', import.meta.url)
);

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function withTimeout<T>(promise: Promise<T>, ms = 8000): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`等待超时（${ms}ms）`)),
        ms
      );
      timer.unref?.();
    }),
  ]);
}

const tempDirs: string[] = [];
const openSessions: AgentSession[] = [];

interface MockStoreSession {
  configHistory?: Array<{ configId: string; value: string }>;
}

async function readMockStore(
  storePath: string
): Promise<{ sessions: Record<string, MockStoreSession> }> {
  const parsed = JSON.parse(await readFile(storePath, 'utf8')) as {
    sessions?: Record<string, MockStoreSession>;
  };
  return { sessions: parsed.sessions ?? {} };
}

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'nbot-acp-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const session of openSessions.splice(0)) {
    try {
      await session.close();
    } catch {
      // 清理失败不阻塞其他用例
    }
  }
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

function makeRuntime(options: {
  id?: 'agy' | 'dsh' | 'claude' | 'workbuddy';
  storePath?: string;
  env?: Record<string, string>;
} = {}): AcpRuntime {
  return new AcpRuntime({
    id: options.id ?? 'agy',
    implementation: 'mock-acp',
    providerLabel: 'Mock ACP',
    command: process.execPath,
    args: [FIXTURE],
    env: options.env ?? (options.storePath ? { MOCK_ACP_STORE: options.storePath } : {}),
  });
}

function sessionOptions(
  cwd: string,
  onExternalRef?: (ref: string) => void | Promise<void>
): SessionOptions {
  return {
    nbotSessionId: 'nbot-s1',
    cwd,
    permissionMode: 'approval',
    onExternalRef,
  };
}

async function openSession(
  runtime: AcpRuntime,
  options: SessionOptions
): Promise<AgentSession> {
  const session = await runtime.openSession(options);
  openSessions.push(session);
  return session;
}

async function collect(
  session: AgentSession,
  input: TurnInput
): Promise<{ events: AgentEvent[]; text: string }> {
  const events: AgentEvent[] = [];
  let text = '';
  for await (const event of session.send(input)) {
    events.push(event);
    if (event.kind === 'text' && event.content) text += event.content;
  }
  return { events, text };
}

async function waitForProcessExit(
  pid: number | null,
  timeoutMs = 4000
): Promise<void> {
  if (!pid) return;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
      await delay(50);
    } catch {
      return;
    }
  }
  throw new Error(`进程 ${pid} 在 ${timeoutMs}ms 内未退出`);
}

describe('S8/S16 持久 ACP 运行时', () => {
  it('detect 解析命令与版本；缺失命令与 Claude 工厂返回显式原因', async () => {
    const runtime = makeRuntime();
    const status = await runtime.detect();
    expect(status.ready).toBe(true);
    expect(status.version).toBeTruthy();

    const missing = new AcpRuntime({
      id: 'agy',
      implementation: 'mock-acp',
      providerLabel: 'Mock ACP',
      command: 'definitely-missing-xyz',
    });
    const missingStatus = await missing.detect();
    expect(missingStatus.ready).toBe(false);
    expect(missingStatus.reason).toContain('definitely-missing-xyz');

    const claude = createClaudeAcpRuntime({
      command: 'definitely-missing-xyz',
    });
    const claudeStatus = await claude.detect();
    expect(claudeStatus.ready).toBe(false);
    expect(claudeStatus.reason).toBe('CLAUDE_AGENT_ACP_UNAVAILABLE');
  });

  it('open 后连续三轮保留上下文，事件归一保留 toolCallId 与计划/用量', async () => {
    const cwd = await makeTempDir();
    const refs: string[] = [];
    const runtime = makeRuntime();
    const session = await openSession(
      runtime,
      sessionOptions(cwd, (ref) => {
        refs.push(ref);
      })
    );

    expect(session.externalRef).toMatch(/^sess-/);
    expect(refs).toEqual([session.externalRef]);

    const first = await collect(session, {
      text: '第一轮令牌 AAA',
      workflowSkill: 'auto',
    });
    const second = await collect(session, {
      text: '第二轮令牌 BBB',
      workflowSkill: 'auto',
    });
    const third = await collect(session, {
      text: '第三轮令牌 CCC',
      workflowSkill: 'auto',
    });

    expect(second.text).toContain('第 2 轮');
    expect(third.text).toContain('第 3 轮');
    expect(third.text).toContain('第一轮令牌 AAA');
    expect(third.text).toContain('第二轮令牌 BBB');

    const kinds = new Set(first.events.map((event) => event.kind));
    expect(kinds.has('thought')).toBe(true);
    expect(kinds.has('tool_call')).toBe(true);
    expect(kinds.has('plan')).toBe(true);
    expect(kinds.has('usage')).toBe(true);
    expect(kinds.has('done')).toBe(true);

    const toolEvent = first.events.find(
      (event) => event.kind === 'tool_call'
    );
    expect(toolEvent?.providerItemId).toBe('tc-mock-1');

    const capabilities = await session.listCapabilities?.();
    expect(capabilities?.models.some((model) => model.id === 'mock-model')).toBe(
      true
    );
    expect(capabilities?.modes).toContain('default');
    expect(capabilities?.efforts).toContain('high');
    const reasoning = capabilities?.models[0]?.options?.find(
      (option) => option.role === 'reasoning'
    );
    expect(reasoning?.id).toBe('reasoning_effort');
    expect(reasoning?.values?.map((value) => value.value)).toEqual([
      'low',
      'high',
    ]);
    const speed = capabilities?.models[0]?.options?.find(
      (option) => option.role === 'speed'
    );
    expect(speed?.id).toBe('fast');
    expect(speed?.values?.map((value) => value.label)).toEqual([
      '标准',
      '快速',
    ]);
    expect(capabilities?.catalog?.source).toBe('acp-session');
    expect(
      capabilities?.actions.some((action) => action.id === 'command:review')
    ).toBe(true);
    expect(capabilities?.supportsResume).toBe(true);
  });

  it('ACP 仅在 session/prompt 成功绑定本轮后确认一次，回调失败不破坏本轮完成', async () => {
    const cwd = await makeTempDir();
    const runtime = makeRuntime();
    const session = await openSession(runtime, sessionOptions(cwd));
    let accepted = 0;
    const first = await collect(session, {
      text: '确认一次',
      workflowSkill: 'auto',
      onAccepted: async () => {
        accepted += 1;
        throw new Error('回执写入失败');
      },
    });
    expect(accepted).toBe(1);
    expect(first.events.some((event) => event.kind === 'done')).toBe(true);
    expect(first.text).toContain('确认一次');
  });

  it('runtime.listCapabilities 通过 session/new 探测模型与档位，再关闭临时会话', async () => {
    const cwd = await makeTempDir();
    const runtime = makeRuntime({ id: 'agy' });
    const capabilities = await runtime.listCapabilities({ cwd });
    expect(capabilities.models.some((model) => model.id === 'mock-model')).toBe(
      true
    );
    expect(capabilities.catalog?.source).toBe('acp-session');
    const reasoning = capabilities.models[0]?.options?.find(
      (option) => option.role === 'reasoning'
    );
    expect(reasoning?.values?.map((value) => value.value)).toEqual([
      'low',
      'high',
    ]);
  });

  it('fast-model 独立模型按普通模型展示并加 Fast 标签', async () => {
    const cwd = await makeTempDir();
    const runtime = makeRuntime({
      id: 'workbuddy',
      env: { MOCK_ACP_MODEL_ID: 'fast-model' },
    });
    const capabilities = await runtime.listCapabilities({ cwd });
    expect(capabilities.models[0]?.id).toBe('fast-model');
    expect(capabilities.models[0]?.tag).toBe('Fast');
  });

  it('ACP setOptions 走 session/set_config_option，并在 config_option_update 后刷新档位', async () => {
    const cwd = await makeTempDir();
    const runtime = makeRuntime({ id: 'agy' });
    const session = await openSession(runtime, sessionOptions(cwd));

    await session.setOptions?.({
      modelOptions: [{ id: 'reasoning_effort', value: 'high' }],
    });
    await delay(30);
    const capabilities = await session.listCapabilities?.();
    const reasoning = capabilities?.models[0]?.options?.find(
      (option) => option.role === 'reasoning'
    );
    expect(reasoning?.currentValue).toBe('high');
  });

  it('fastMode 语义映射到 ACP 原生 fast：快速写 on，标准写 off', async () => {
    const cwd = await makeTempDir();
    const storePath = path.join(cwd, 'store.json');
    const runtime = makeRuntime({ id: 'agy', storePath });
    const session = await openSession(runtime, sessionOptions(cwd));

    await session.setOptions?.({
      modelOptions: [{ id: 'fastMode', value: 'fast' }],
    });
    const store = await readMockStore(storePath);
    const state = Object.values(store.sessions)[0];
    expect(state?.configHistory).toContainEqual({
      configId: 'fast',
      value: 'on',
    });

    await session.setOptions?.({
      modelOptions: [{ id: 'fastMode', value: 'standard' }],
    });
    const updated = await readMockStore(storePath);
    const updatedState = Object.values(updated.sessions)[0];
    expect(updatedState?.configHistory).toContainEqual({
      configId: 'fast',
      value: 'off',
    });
  });

  it('Claude 草稿模型 + Context 1M 在首轮前真实透传为模型后缀', async () => {
    const cwd = await makeTempDir();
    const storePath = path.join(cwd, 'store.json');
    const runtime = createClaudeAcpRuntime({
      command: process.execPath,
      args: [FIXTURE],
      env: {
        MOCK_ACP_MODEL_ID: 'claude-opus-4-6',
        MOCK_ACP_STORE: storePath,
      },
    });
    const session = await openSession(runtime, {
      ...sessionOptions(cwd),
      model: 'claude-opus-4-6',
      modelOptions: [
        { id: 'contextWindow', value: '1m' },
        { id: 'fastMode', value: 'fast' },
      ],
    });

    const store = await readMockStore(storePath);
    const state = Object.values(store.sessions)[0];
    expect(state?.configHistory).toContainEqual({
      configId: 'model',
      value: 'claude-opus-4-6[1m]',
    });
    expect(state?.configHistory).toContainEqual({
      configId: 'fast',
      value: 'on',
    });
    expect(session.externalRef).toBeTruthy();
  });

  it('Claude ACP 返回模型时合并 T3 清单的 Reasoning / Context / Fast', async () => {
    const cwd = await makeTempDir();
    const runtime = createClaudeAcpRuntime({
      command: process.execPath,
      args: [FIXTURE],
      env: { MOCK_ACP_MODEL_ID: 'claude-opus-4-6' },
    });
    const capabilities = await runtime.listCapabilities({ cwd });
    expect(capabilities.models[0]?.id).toBe('claude-opus-4-6');
    const roles = new Set(
      (capabilities.models[0]?.options ?? []).map((option) => option.role)
    );
    expect(roles.has('reasoning')).toBe(true);
    expect(roles.has('context')).toBe(true);
    expect(roles.has('speed')).toBe(true);
    expect(capabilities.catalog?.source).toBe('claude-manifest');
  });

  it('dsh 能力目录按 automation-only 标记原生模式与提问不可用', async () => {
    const cwd = await makeTempDir();
    const runtime = makeRuntime({ id: 'dsh' });
    const session = await openSession(runtime, sessionOptions(cwd));
    const capabilities = await session.listCapabilities?.();
    expect(capabilities?.reason).toBe('automation-only');
    expect(capabilities?.modes).toEqual([]);
    expect(capabilities?.supportsQuestions).toBe(false);
    expect(
      capabilities?.actions.some(
        (action) =>
          action.support === 'unavailable' &&
          action.reason === 'automation-only'
      )
    ).toBe(true);
  });

  it('session/request_permission 保留原生选项：允许执行，拒绝零执行', async () => {
    const cwd = await makeTempDir();
    const runtime = makeRuntime();
    const session = await openSession(runtime, sessionOptions(cwd));
    const seen: NativeApprovalRequest[] = [];

    const allowed = await collect(session, {
      text: 'needs-permission 允许这次操作',
      workflowSkill: 'auto',
      requestApproval: async (request): Promise<ApprovalDecisionInput> => {
        seen.push(request);
        return { decision: 'approve', optionId: 'opt-allow' };
      },
    });

    expect(seen).toHaveLength(1);
    expect(seen[0].options.map((option) => option.optionId)).toEqual([
      'opt-allow',
      'opt-reject',
    ]);
    expect(seen[0].options.map((option) => option.kind)).toEqual([
      'allow_once',
      'reject_once',
    ]);
    expect(seen[0].actionType).toBe('file_write');
    expect(seen[0].targetPath).toContain('perm.txt');
    expect(seen[0].workerReqId).toBeTruthy();
    expect(allowed.events.some((event) => event.kind === 'approval_request')).toBe(
      true
    );
    expect(allowed.text).toContain('已执行');

    const rejected = await collect(session, {
      text: 'needs-permission 拒绝这次操作',
      workflowSkill: 'auto',
      requestApproval: async () => ({
        decision: 'reject',
        optionId: 'opt-reject',
      }),
    });
    expect(rejected.text).toContain('未执行');
    expect(rejected.text).not.toContain('已执行');
  });

  it('respondApproval 按 reqId 回传 provider 原生 optionId', async () => {
    const cwd = await makeTempDir();
    const runtime = makeRuntime();
    const session = await openSession(runtime, sessionOptions(cwd));

    let resolveReqId: (reqId: string) => void = () => undefined;
    const reqIdPromise = new Promise<string>((resolve) => {
      resolveReqId = resolve;
    });
    const turnPromise = (async () => {
      const events: AgentEvent[] = [];
      let text = '';
      for await (const event of session.send({
        text: 'needs-permission 外部审批',
        workflowSkill: 'auto',
      })) {
        events.push(event);
        if (event.kind === 'approval_request') {
          resolveReqId(String(event.payload?.reqId ?? ''));
        }
        if (event.kind === 'text' && event.content) text += event.content;
      }
      return { events, text };
    })();

    const reqId = await withTimeout(reqIdPromise);
    expect(reqId).toBeTruthy();
    await session.respondApproval(reqId, {
      decision: 'reject',
      optionId: 'opt-reject',
    });
    const result = await withTimeout(turnPromise);
    expect(result.text).toContain('未执行');
    expect(result.text).not.toContain('已执行');
  });

  it('elicitation/create 转结构化提问：回答可用，无回调时显式取消', async () => {
    const cwd = await makeTempDir();
    const runtime = makeRuntime();
    const session = await openSession(runtime, sessionOptions(cwd));

    const answered = await collect(session, {
      text: 'ask 请帮我选择方案',
      workflowSkill: 'auto',
      requestQuestion: async (request): Promise<QuestionAnswerInput> => {
        expect(request.questions[0].id).toBe('choice');
        expect(request.questions[0].options.map((option) => option.id)).toEqual([
          '方案A',
          '方案B',
        ]);
        return {
          answers: [{ questionId: 'choice', optionIds: ['方案A'] }],
        };
      },
    });
    expect(answered.events.some((event) => event.kind === 'question')).toBe(true);
    expect(answered.text).toContain('收到回答：方案A');

    const cancelled = await collect(session, {
      text: 'ask 这次没有提问回调',
      workflowSkill: 'auto',
    });
    expect(cancelled.text).toContain('提问已取消');
  });

  it('cancel 只停当前轮，之后同一原生会话继续工作', async () => {
    const cwd = await makeTempDir();
    const runtime = makeRuntime();
    const session = await openSession(runtime, sessionOptions(cwd));
    const ref = session.externalRef;

    const firstTurn = (async () => {
      let text = '';
      for await (const event of session.send({
        text: 'slow-cancel 请开始长任务',
        workflowSkill: 'auto',
      })) {
        if (event.kind === 'text' && event.content) text += event.content;
      }
      return text;
    })();

    // 等到轮次已开始并收到首段流式文本
    await delay(120);
    await session.cancel();
    const firstText = await withTimeout(firstTurn);
    expect(firstText).toContain('本轮已取消');

    const next = await collect(session, {
      text: '取消之后继续',
      workflowSkill: 'auto',
    });
    expect(next.text).toContain('第 2 轮');
    expect(session.externalRef).toBe(ref);
  });

  it('close 回收进程；换实例 resume 同一 ref 保留上下文，失效引用显式报错', async () => {
    const cwd = await makeTempDir();
    const storePath = path.join(cwd, 'mock-acp-store.json');
    const runtime1 = makeRuntime({ storePath });
    const session1 = await openSession(runtime1, sessionOptions(cwd));

    await collect(session1, {
      text: '请记住暗号是番茄',
      workflowSkill: 'auto',
    });
    const ref = session1.externalRef;
    const pid = (session1 as unknown as { processId: number | null }).processId;

    await session1.close();
    await waitForProcessExit(pid);
    await expect(async () => {
      for await (const event of session1.send({
        text: '关闭后不应再执行',
        workflowSkill: 'auto',
      })) {
        void event;
      }
    }).rejects.toThrow(/已关闭/);

    const runtime2 = makeRuntime({ storePath });
    const resumed = await runtime2.resumeSession(ref, sessionOptions(cwd));
    openSessions.push(resumed);
    expect(resumed.externalRef).toBe(ref);

    const third = await collect(resumed, {
      text: '刚才的暗号是什么？',
      workflowSkill: 'auto',
    });
    expect(third.text).toContain('请记住暗号是番茄');

    const runtime3 = makeRuntime({ storePath });
    await expect(
      runtime3.resumeSession('sess-does-not-exist', sessionOptions(cwd))
    ).rejects.toMatchObject({ code: 'ACP_SESSION_NOT_FOUND' });
  });
});
