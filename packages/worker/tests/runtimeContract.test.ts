import { describe, expect, it } from 'vitest';
import type { CodeAgentCapabilitiesDto } from '@nbot/shared';
import {
  SessionManager,
  buildDefaultCapabilities,
  createEventId,
  normalizeAgentEvent,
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
      const ref = `thread-${sessions.length + 1}`;
      await options.onExternalRef?.(ref);
      return new MockSession(ref);
    },
    async resumeSession(ref: string) {
      const existing = sessions.find((s) => s.externalRef === ref);
      if (!existing) throw new Error('THREAD_NOT_FOUND');
      return new MockSession(ref, existing);
    },
    async listCapabilities() {
      return capabilities;
    },
  };

  return { runtime, sessions, capabilities };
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
