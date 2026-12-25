import { describe, expect, it } from 'vitest';
import path from 'node:path';
import type { CodeAgentCapabilitiesDto } from '@nbot/shared';
import {
  SessionManager,
  buildDefaultCapabilities,
  createEventId,
  normalizeAgentEvent,
  RuntimeError,
  type AgentEvent,
  type AgentRuntime,
  type AgentSession,
  type ApprovalDecisionInput,
  type QuestionAnswerInput,
  type SessionOptions,
  type TurnInput,
} from '../src/index.js';

/** 模拟持久运行时：保留 externalRef 与上下文，记录审批/提问/取消 */
function makeMockRuntime() {
  const workflowDirectories: Array<string | undefined> = [];
  const sessions: Array<{
    externalRef: string;
    history: string[];
    approvals: Array<{ reqId: string; decision: ApprovalDecisionInput }>;
    questions: Array<{ reqId: string; answer: QuestionAnswerInput }>;
    closed: boolean;
    cancelled: number;
  }> = [];

  const capabilities: CodeAgentCapabilitiesDto = buildDefaultCapabilities({
    agentId: 'codex',
    runtimeKind: 'codex-app-server',
    implementation: 'mock-app-server',
    providerLabel: 'Codex',
    models: [{ id: 'gpt-mock', name: 'GPT Mock' }],
    efforts: ['low', 'high'],
    supportsQuestions: true,
    supportsResume: true,
  });

  class MockSession implements AgentSession {
    public readonly runtimeKind = 'codex-app-server' as const;
    public readonly implementation = 'mock-app-server';
    private state: (typeof sessions)[number];
    constructor(public readonly externalRef: string, existing?: (typeof sessions)[number]) {
      if (existing) {
        this.state = existing;
        this.state.closed = false;
      } else {
        this.state = {
          externalRef,
          history: [],
          approvals: [],
          questions: [],
          closed: false,
          cancelled: 0,
        };
        sessions.push(this.state);
      }
    }

    async *send(input: TurnInput): AsyncIterable<AgentEvent> {
      if (this.state.closed) throw new Error('session closed');
      this.state.history.push(input.text);
      const runId = input.runId ?? 'run-1';
      yield normalizeAgentEvent(
        { kind: 'text', content: `第 ${this.state.history.length} 轮收到：${input.text}` },
        { runId }
      );
      if (input.requestApproval) {
        const decision = await input.requestApproval({
          reqId: 'req-1',
          workerReqId: 'worker-req-1',
          actionType: 'file_write',
          targetPath: 'a.ts',
          diffText: null,
          commandText: null,
          options: [{ kind: 'allow_once', label: '允许', optionId: 'opt-allow' }],
        });
        this.state.approvals.push({ reqId: 'req-1', decision });
      }
      if (input.requestQuestion) {
        const answer = await input.requestQuestion({
          reqId: 'q-1',
          title: '请选择',
          responseMode: 'blocking',
          questions: [
            {
              id: 'q-item-1',
              title: '选哪个？',
              required: true,
              multiple: false,
              allowCustom: false,
              options: [{ id: 'a', label: 'A' }],
            },
          ],
        });
        this.state.questions.push({ reqId: 'q-1', answer });
      }
      yield normalizeAgentEvent({
        kind: 'done',
        content: `完成第 ${this.state.history.length} 轮`,
        providerItemId: `item-${this.state.history.length}`,
      });
    }

    async respondApproval(
      reqId: string,
      decision: ApprovalDecisionInput
    ): Promise<void> {
      this.state.approvals.push({ reqId, decision });
    }

    async respondQuestion(
      reqId: string,
      answer: QuestionAnswerInput
    ): Promise<void> {
      this.state.questions.push({ reqId, answer });
    }

    async cancel(): Promise<void> {
      this.state.cancelled += 1;
    }

    async close(): Promise<void> {
      this.state.closed = true;
    }

    async listCapabilities(): Promise<CodeAgentCapabilitiesDto> {
      return capabilities;
    }
  }

  const runtime: AgentRuntime = {
    id: 'codex',
    runtimeKind: 'codex-app-server',
    implementation: 'mock-app-server',
    async detect() {
      return { ready: true, version: 'mock-1' };
    },
    async openSession(options: SessionOptions) {
      workflowDirectories.push(options.workflowBundleDir);
      const ref = `thread-${sessions.length + 1}`;
      await options.onExternalRef?.(ref);
      return new MockSession(ref);
    },
    async resumeSession(ref: string, options: SessionOptions) {
      workflowDirectories.push(options.workflowBundleDir);
      const existing = sessions.find((s) => s.externalRef === ref);
      if (!existing) throw new Error('THREAD_NOT_FOUND');
      return new MockSession(ref, existing);
    },
    async listCapabilities() {
      return capabilities;
    },
  };

  return { runtime, sessions, capabilities, workflowDirectories };
}

const optionsFor = (id: string, extra: Partial<SessionOptions> = {}): SessionOptions => ({
  nbotSessionId: id,
  cwd: process.cwd(),
  permissionMode: 'full',
  ...extra,
});

describe('S1 运行时契约：三轮上下文、恢复、单轮并发、审批/提问与空闲回收', () => {
  it('open -> 三轮 send -> close -> resume -> 第四轮仍保留上下文', async () => {
    const { runtime, sessions } = makeMockRuntime();
    const manager = new SessionManager();
    const session = await manager.open(runtime, optionsFor('s1'));
    expect(session.externalRef).toBe('thread-1');

    const texts: string[] = [];
    for (const text of ['一', '二', '三']) {
      for await (const ev of manager.runTurn('s1', { text, workflowSkill: 'auto' })) {
        if (ev.kind === 'text' && ev.content) texts.push(ev.content);
      }
    }
    expect(texts[0]).toContain('第 1 轮');
    expect(texts[2]).toContain('第 3 轮');

    await manager.close('s1');
    expect(sessions[0].closed).toBe(true);
    const resumed = await manager.resume(runtime, 'thread-1', optionsFor('s1'));
    expect(resumed.externalRef).toBe('thread-1');
    for await (const ev of manager.runTurn('s1', { text: '四', workflowSkill: 'auto' })) {
      if (ev.kind === 'done') expect(ev.content).toContain('第 4 轮');
    }
    await manager.closeAll('test');
  });

  it('ensure 在模型/档位变化时优先原地切，不支持才续接，续接失败才重建', async () => {
    const opened: Array<{
      ref: string;
      model?: string | null;
      closed: boolean;
      setOptionsCalls: number;
      unsupported: boolean;
    }> = [];
    let nextRef = 1;
    let failResume = false;
    const makeSession = (state: (typeof opened)[number]): AgentSession => ({
      externalRef: state.ref,
      runtimeKind: 'codex-app-server',
      implementation: 'mock-options',
      async *send(): AsyncIterable<AgentEvent> {
        yield normalizeAgentEvent({ kind: 'done', content: state.model ?? '' });
      },
      async setOptions(input): Promise<void> {
        state.setOptionsCalls += 1;
        if (state.unsupported) {
          throw new RuntimeError('OPTIONS_UNSUPPORTED', '该通道不支持原地切换');
        }
        state.model = input.model ?? state.model;
      },
      async respondApproval(): Promise<void> {
        // 本测试不涉及审批
      },
      async cancel(): Promise<void> {
        // 本测试不涉及取消
      },
      async close(): Promise<void> {
        state.closed = true;
      },
    });
    const runtime: AgentRuntime = {
      id: 'codex',
      runtimeKind: 'codex-app-server',
      implementation: 'mock-options',
      async detect() {
        return { ready: true };
      },
      async openSession(options: SessionOptions) {
        const state = {
          ref: `ref-${nextRef++}`,
          model: options.model,
          closed: false,
          setOptionsCalls: 0,
          unsupported: false,
        };
        opened.push(state);
        return makeSession(state);
      },
      async resumeSession(ref: string, options: SessionOptions) {
        if (failResume) throw new Error('THREAD_NOT_FOUND');
        const state = opened.find((entry) => entry.ref === ref);
        if (!state) throw new Error('THREAD_NOT_FOUND');
        state.closed = false;
        state.model = options.model;
        return makeSession(state);
      },
      async listCapabilities() {
        return buildDefaultCapabilities({
          agentId: 'codex',
          runtimeKind: 'codex-app-server',
          implementation: 'mock-options',
          providerLabel: 'Codex',
        });
      },
    };

    const manager = new SessionManager();
    const first = await manager.ensure(
      runtime,
      optionsFor('s3', { model: 'a' })
    );
    expect(first.rebuilt).toBe(false);
    expect(first.session.externalRef).toBe('ref-1');

    // 原地切：不换线程，只调用 setOptions
    const applied = await manager.ensure(
      runtime,
      optionsFor('s3', { model: 'b' })
    );
    expect(applied.rebuilt).toBe(false);
    expect(applied.session.externalRef).toBe('ref-1');
    expect(opened[0].setOptionsCalls).toBe(1);
    expect(opened[0].model).toBe('b');

    // 不支持原地切：关闭并按引用续接，引用不变
    opened[0].unsupported = true;
    const resumed = await manager.ensure(
      runtime,
      optionsFor('s3', { model: 'c' })
    );
    expect(resumed.rebuilt).toBe(false);
    expect(resumed.session.externalRef).toBe('ref-1');
    expect(opened[0].model).toBe('c');

    // 续接也失败：才新建，并用 rebuilt 标记提示 UI
    failResume = true;
    const rebuilt = await manager.ensure(
      runtime,
      optionsFor('s3', { model: 'd' })
    );
    expect(rebuilt.rebuilt).toBe(true);
    expect(rebuilt.session.externalRef).toBe('ref-2');
    await manager.closeAll('test');
  });

  it('workflowBundleDir 变化时关闭旧会话并建立新会话', async () => {
    const { runtime, sessions, workflowDirectories } = makeMockRuntime();
    const manager = new SessionManager();
    const firstOptions = optionsFor('workflow-change', {
      workflowMode: 'nbot', workflowBundleDir: path.resolve('workflow-v1'),
    });
    const first = await manager.ensure(runtime, firstOptions);
    const second = await manager.ensure(runtime, {
      ...firstOptions, workflowMode: 'off', workflowBundleDir: undefined,
    });
    expect(second.session).not.toBe(first.session);
    expect(sessions).toHaveLength(1);
    expect(workflowDirectories).toEqual([firstOptions.workflowBundleDir, undefined]);
    expect(sessions[0].closed).toBe(false);
    expect(manager.get('workflow-change')).toBe(second.session);
    await manager.closeAll('test');
  });

  it('ensure 跨 Agent 切换不复用旧会话（同 runtimeKind 也必须重建）', async () => {
    let refSeq = 0;
    const closed: string[] = [];
    const makeRuntime = (id: 'claude' | 'agy'): AgentRuntime => ({
      id,
      runtimeKind: 'acp',
      implementation: `mock-${id}`,
      async detect() {
        return { ready: true };
      },
      async openSession() {
        const ref = `ref-${++refSeq}`;
        const session: AgentSession = {
          externalRef: ref,
          runtimeKind: 'acp',
          implementation: `mock-${id}`,
          async *send(): AsyncIterable<AgentEvent> {
            yield normalizeAgentEvent({ kind: 'done' });
          },
          async respondApproval(): Promise<void> {},
          async cancel(): Promise<void> {},
          async close(): Promise<void> {
            closed.push(ref);
          },
        };
        return session;
      },
      async resumeSession() {
        throw new Error('跨 Agent 切换不应续接旧引用');
      },
      async listCapabilities() {
        return buildDefaultCapabilities({
          agentId: id,
          runtimeKind: 'acp',
          implementation: `mock-${id}`,
          providerLabel: id,
        });
      },
    });
    const manager = new SessionManager();
    const first = await manager.ensure(makeRuntime('claude'), optionsFor('s4'));
    const second = await manager.ensure(makeRuntime('agy'), optionsFor('s4'));
    expect(second.session.externalRef).not.toBe(first.session.externalRef);
    expect(closed).toContain(first.session.externalRef);
    await manager.closeAll('test');
  });

  it('同一会话禁止并行轮次；审批与提问挂起时保留运行时，完成后才允许空闲回收', async () => {
    const { runtime, sessions } = makeMockRuntime();
    let now = 1_000;
    const idleClosed: string[] = [];
    const manager = new SessionManager({
      idleTimeoutMs: 30 * 60 * 1000,
      now: () => now,
      onIdleClose: (id) => idleClosed.push(id),
    });
    await manager.open(runtime, optionsFor('s2'));

    const approvalDeferred: { release: () => void } = {
      release: () => undefined,
    };
    const approvalPromise = new Promise<void>((resolve) => {
      approvalDeferred.release = resolve;
    });
    let approvalStarted = false;

    const firstTurn = (async () => {
      for await (const ev of manager.runTurn('s2', {
        text: '需要审批',
        workflowSkill: 'auto',
        requestApproval: async () => {
          approvalStarted = true;
          manager.markApprovalPending('s2', 'req-1');
          await approvalPromise;
          return { decision: 'approve', optionId: 'opt-allow' };
        },
      })) {
        void ev;
      }
    })();

    // 等待审批挂起
    const deadline = Date.now() + 2000;
    while (!approvalStarted && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(approvalStarted).toBe(true);

    // 并行第二轮必须被拒绝
    await expect(async () => {
      for await (const ev of manager.runTurn('s2', {
        text: '并行',
        workflowSkill: 'auto',
      })) {
        void ev;
      }
    }).rejects.toThrow(/已有任务在运行/);

    // 审批挂起时即使是 30 分钟后也不能回收
    now += 31 * 60 * 1000;
    expect(await manager.sweepIdle()).toEqual([]);
    expect(sessions[0].closed).toBe(false);

    manager.markApprovalPending('s2', 'req-1');
    approvalDeferred.release();
    await firstTurn;
    manager.clearApprovalPending('s2', 'req-1');
    expect(sessions[0].approvals.some((a) => a.decision.decision === 'approve')).toBe(
      true
    );

    // 真正空闲后回收
    now += 31 * 60 * 1000;
    const closed = await manager.sweepIdle();
    expect(closed).toEqual(['s2']);
    expect(sessions[0].closed).toBe(true);
    expect(idleClosed).toEqual(['s2']);
  });

  it('断线清理关闭全部运行时；事件 ID 稳定且可去重', async () => {
    const { runtime, sessions } = makeMockRuntime();
    const manager = new SessionManager();
    await manager.open(runtime, optionsFor('s3'));
    await manager.closeAll('worker offline');
    expect(sessions[0].closed).toBe(true);
    expect(manager.size()).toBe(0);

    const id1 = createEventId('x');
    const id2 = createEventId('x');
    expect(id1).not.toBe(id2);
    const normalized = normalizeAgentEvent({
      eventId: id1,
      kind: 'unknown-kind',
      content: 'x',
    });
    expect(normalized.eventId).toBe(id1);
    expect(normalized.kind).toBe('tool_call');
  });

  it('瞬时断线后 reopen 可继续开会话；未 reopen 时仍报永久关闭', async () => {
    const { runtime } = makeMockRuntime();
    const manager = new SessionManager();
    await manager.open(runtime, optionsFor('s5'));
    await manager.closeAll('worker disconnected');

    await expect(manager.open(runtime, optionsFor('s5'))).rejects.toMatchObject({
      code: 'SESSION_MANAGER_CLOSED',
    });

    manager.reopen();
    const reopened = await manager.open(runtime, optionsFor('s5'));
    expect(reopened.externalRef).toBeTruthy();

    // 永久停机语义不变：closeAll 后不 reopen 仍拒绝派活
    await manager.closeAll('worker stopped');
    await expect(
      (async () => {
        for await (const _ev of manager.runTurn('s5', {
          text: '停机后不应执行',
          workflowSkill: 'none',
        })) {
          // 不应产生任何事件
        }
      })()
    ).rejects.toMatchObject({ code: 'SESSION_MANAGER_CLOSED' });
  });

  it('旧轮次慢收尾晚于 reopen 时，不会误关同 ID 的重连后新会话', async () => {
    const idleTimeoutMs = 40;
    let releaseOldSend: () => void = () => undefined;
    let releaseNewSend: () => void = () => undefined;
    const oldGate = new Promise<void>((resolve) => {
      releaseOldSend = resolve;
    });
    const newGate = new Promise<void>((resolve) => {
      releaseNewSend = resolve;
    });
    const sessionStates: Array<{ closed: boolean; id: number }> = [];
    const capabilities = buildDefaultCapabilities({
      agentId: 'codex',
      runtimeKind: 'codex-app-server',
      implementation: 'mock-slow-cancel',
      providerLabel: 'Mock Slow Cancel',
    });

    const runtime: AgentRuntime = {
      id: 'codex',
      runtimeKind: 'codex-app-server',
      implementation: 'mock-slow-cancel',
      async detect() {
        return { ready: true };
      },
      async openSession() {
        const state = { closed: false, id: sessionStates.length + 1 };
        sessionStates.push(state);
        const isOld = state.id === 1;
        return {
          externalRef: `slow-ref-${state.id}`,
          runtimeKind: 'codex-app-server',
          implementation: 'mock-slow-cancel',
          async *send(): AsyncIterable<AgentEvent> {
            // 模拟 provider 取消耗时较长：取消后旧轮次仍会晚些收尾
            await (isOld ? oldGate : newGate);
            yield normalizeAgentEvent({
              kind: 'done',
              content: `会话 ${state.id} 结束`,
            });
          },
          async respondApproval() {
            // 本测试不涉及审批
          },
          async cancel() {
            // 刻意不中断旧 generator，模拟慢取消
          },
          async close() {
            state.closed = true;
          },
          async listCapabilities() {
            return capabilities;
          },
        };
      },
      async resumeSession() {
        throw new Error('本测试不应触发续接');
      },
      async listCapabilities() {
        return capabilities;
      },
    };

    const manager = new SessionManager({ idleTimeoutMs });
    await manager.open(runtime, optionsFor('s6'));

    const oldTurnDone = (async () => {
      for await (const _ev of manager.runTurn('s6', {
        text: '旧轮次',
        workflowSkill: 'none',
      })) {
        // 消费旧轮次事件
      }
    })();
    await new Promise((r) => setTimeout(r, 5));

    // 断线清理后立刻重连，并在同一个会话 ID 上开始新轮次
    await manager.closeAll('worker disconnected');
    manager.reopen();
    const newSession = await manager.open(runtime, optionsFor('s6'));
    const newTurnDone = (async () => {
      for await (const _ev of manager.runTurn('s6', {
        text: '新轮次',
        workflowSkill: 'none',
      })) {
        // 消费新轮次事件
      }
    })();
    await new Promise((r) => setTimeout(r, 5));

    // 旧轮次此时才收尾；若无归属保护，会给作废 entry 重挂空闲定时器
    releaseOldSend();
    await oldTurnDone;
    await new Promise((r) => setTimeout(r, idleTimeoutMs * 2.5));

    expect(sessionStates[0].closed).toBe(true);
    expect(sessionStates[1].closed).toBe(false);
    expect(manager.get('s6')).toBe(newSession);

    releaseNewSend();
    await newTurnDone;
    await manager.closeAll('done');
  });

  it('resumeSession 引用失效时显式报错，不静默新建', async () => {
    const { runtime } = makeMockRuntime();
    const manager = new SessionManager();
    await expect(
      manager.resume(runtime, 'missing-thread', optionsFor('s4'))
    ).rejects.toThrow('THREAD_NOT_FOUND');
    expect(manager.size()).toBe(0);
    await manager.closeAll('done');
  });
});
