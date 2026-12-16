import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CursorSdkRuntime,
  type CursorSdkRuntimeOptions,
} from '../src/runtime/cursorSdkRuntime.js';
import type {
  AgentEvent,
  NativeApprovalRequest,
  SessionOptions,
} from '../src/runtime/types.js';

const fixturePath = fileURLToPath(
  new URL('./fixtures/mockCursorSdkWorker.mjs', import.meta.url)
);
const fakeSdkPath = fileURLToPath(
  new URL('./fixtures/mockCursorSdk.mjs', import.meta.url)
);
const realWorkerPath = fileURLToPath(
  new URL('../src/runtime/cursorSdkWorker.ts', import.meta.url)
);
const CWD = process.cwd();

let tempDir = '';
let stateFile = '';
const runtimes: CursorSdkRuntime[] = [];

beforeEach(() => {
  tempDir = mkdtempSync(path.join(tmpdir(), 'nbot-cursor-sdk-'));
  stateFile = path.join(tempDir, 'mock-cursor-state.json');
});

afterEach(async () => {
  await Promise.all(
    runtimes.splice(0).map(async (runtime) => {
      try {
        await runtime.close();
      } catch {
        // 测试清理失败不掩盖主断言
      }
    })
  );
  if (tempDir) rmSync(tempDir, { recursive: true, force: true });
});

function makeRuntime(
  options: Partial<CursorSdkRuntimeOptions> = {}
): CursorSdkRuntime {
  const runtime = new CursorSdkRuntime({
    workerScript: fixturePath,
    ...options,
    env: {
      MOCK_CURSOR_STATE_FILE: stateFile,
      ...(options.env ?? {}),
    },
  });
  runtimes.push(runtime);
  return runtime;
}

function sessionOptions(
  overrides: Partial<SessionOptions> = {}
): SessionOptions {
  return {
    nbotSessionId: `nbot-${Math.random().toString(36).slice(2)}`,
    cwd: CWD,
    permissionMode: 'full',
    ...overrides,
  };
}

async function collect(
  iterable: AsyncIterable<AgentEvent>
): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const event of iterable) events.push(event);
  return events;
}

function textOf(events: AgentEvent[]): string {
  return events
    .filter((event) => event.kind === 'text')
    .map((event) => event.content ?? '')
    .join('\n');
}

async function waitFor(
  check: () => boolean,
  timeoutMs = 5000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('等待测试条件超时');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('S6 Cursor SDK 运行时：JSONL 子进程契约', () => {
  it('detect 返回 mock 版本，能力列表来自 models.list', async () => {
    const runtime = makeRuntime();
    const status = await runtime.detect();
    expect(status.ready).toBe(true);
    expect(status.version).toBe('mock-sdk-1.0');

    const capabilities = await runtime.listCapabilities({ cwd: CWD });
    expect(capabilities.agentId).toBe('cursor');
    expect(capabilities.runtimeKind).toBe('cursor-sdk');
    expect(capabilities.implementation).toBe('cursor-sdk-worker');
    expect(capabilities.providerLabel).toBe('Cursor');
    expect(capabilities.source).toBe('worker');
    expect(capabilities.supportsResume).toBe(true);
    expect(capabilities.models.map((model) => model.id)).toEqual([
      'mock-model-a',
      'mock-model-b',
    ]);
    expect(capabilities.catalog?.source).toBe('cursor-sdk');
    const optionModel = capabilities.models.find(
      (model) => model.id === 'mock-model-b'
    );
    const contextOption = optionModel?.options?.find(
      (option) => option.role === 'context'
    );
    expect(contextOption?.id).toBe('context');
    expect(contextOption?.values?.map((value) => value.label)).toEqual([
      '272K',
      '1M',
    ]);
    expect(contextOption?.defaultValue).toBe('1m');
    const fastOption = optionModel?.options?.find(
      (option) => option.role === 'speed'
    );
    expect(fastOption?.defaultValue).toBe('fast');
    expect(
      optionModel?.options?.find((option) => option.id === 'maxMode')?.kind
    ).toBe('boolean');
  });

  it('setOptions 可原地更新模型与 params，下一轮正常完成', async () => {
    const runtime = makeRuntime();
    const session = await runtime.openSession(
      sessionOptions({ nbotSessionId: 'set-options-1', model: 'mock-model-a' })
    );
    try {
      await session.setOptions?.({
        model: 'mock-model-b',
        modelOptions: [
          { id: 'context', value: '1m' },
          { id: 'fast', value: 'fast' },
        ],
      });
      const events = await collect(
        session.send({ text: '切换档位', workflowSkill: 'auto' })
      );
      expect(events.some((event) => event.kind === 'done')).toBe(true);
    } finally {
      await session.close();
    }
  }, 15000);

  it('open 连续两轮保留上下文并透传模型，多会话互不串扰', async () => {
    const runtime = makeRuntime();
    const refs: string[] = [];
    const session = await runtime.openSession(
      sessionOptions({
        nbotSessionId: 'open-1',
        model: 'mock-model-b',
        onExternalRef: (ref) => {
          refs.push(ref);
        },
      })
    );
    expect(session.runtimeKind).toBe('cursor-sdk');
    expect(session.implementation).toBe('cursor-sdk-worker');
    expect(session.externalRef.length).toBeGreaterThan(0);
    expect(refs).toEqual([session.externalRef]);

    const first = await collect(
      session.send({
        text: 'alpha-turn-one',
        workflowSkill: 'auto',
        runId: 'run-1',
      })
    );
    expect(textOf(first)).toContain('第 1 轮');
    expect(textOf(first)).toContain('模型：mock-model-b');
    expect(first.some((event) => event.kind === 'usage')).toBe(true);
    expect(first.some((event) => event.kind === 'done')).toBe(true);

    const second = await collect(
      session.send({
        text: 'beta-turn-two',
        workflowSkill: 'auto',
        runId: 'run-2',
      })
    );
    expect(textOf(second)).toContain('第 2 轮');
    expect(textOf(second)).toContain('alpha-turn-one');
    expect(second.find((event) => event.kind === 'done')?.runId).toBe('run-2');

    const other = await runtime.openSession(
      sessionOptions({ nbotSessionId: 'open-2' })
    );
    const otherEvents = await collect(
      other.send({ text: 'other-session', workflowSkill: 'auto' })
    );
    expect(textOf(otherEvents)).toContain('第 1 轮');
    expect(textOf(otherEvents)).not.toContain('alpha-turn-one');

    await other.close();
    expect(runtime.isRunning()).toBe(true);
    await session.close();
    expect(runtime.isRunning()).toBe(false);
  });

  it('resume 同一 externalRef 跨子进程恢复三轮上下文且不新建', async () => {
    const runtime = makeRuntime();
    const session = await runtime.openSession(
      sessionOptions({ nbotSessionId: 'resume-1', model: 'mock-model-b' })
    );
    await collect(session.send({ text: 'resume-one', workflowSkill: 'auto' }));
    await collect(session.send({ text: 'resume-two', workflowSkill: 'auto' }));
    const ref = session.externalRef;
    expect(runtime.childPid).toBeTypeOf('number');

    // 模拟空闲回收/SDK 进程重启：只杀子进程，保留 externalRef
    await runtime.shutdown();
    expect(runtime.isRunning()).toBe(false);

    const resumed = await runtime.resumeSession(
      ref,
      sessionOptions({ nbotSessionId: 'resume-1', model: 'mock-model-a' })
    );
    expect(resumed.externalRef).toBe(ref);
    const events = await collect(
      resumed.send({ text: 'resume-three', workflowSkill: 'auto' })
    );
    const text = textOf(events);
    expect(text).toContain('第 3 轮');
    expect(text).toContain('模型：mock-model-a');
    expect(text).toContain('resume-one');
    expect(text).toContain('resume-two');
    expect(events.some((event) => event.kind === 'done')).toBe(true);
  });

  it('resume 未知引用显式报 CURSOR_SESSION_NOT_FOUND，绝不静默新建', async () => {
    const runtime = makeRuntime();
    await expect(
      runtime.resumeSession('missing-ref', sessionOptions())
    ).rejects.toMatchObject({ code: 'CURSOR_SESSION_NOT_FOUND' });
    // 子进程仍可用，但运行时没有偷偷创建会话
    expect(runtime.isRunning()).toBe(true);
  });

  it('审批保留 provider optionId：allow 本次可见 diff，reject 零写入', async () => {
    const runtime = makeRuntime();
    const session = await runtime.openSession(
      sessionOptions({ nbotSessionId: 'approval-1' })
    );
    const captured: {
      allow?: NativeApprovalRequest;
      reject?: NativeApprovalRequest;
    } = {};

    const allowEvents = await collect(
      session.send({
        text: 'needs-approval 写入文件',
        workflowSkill: 'auto',
        requestApproval: async (request) => {
          captured.allow = request;
          return { decision: 'approve' };
        },
      })
    );
    expect(captured.allow?.actionType).toBe('file_write');
    expect(captured.allow?.targetPath).toContain('mock-approval.txt');
    expect(captured.allow?.diffText).toContain('+++ b/mock-approval.txt');
    expect(captured.allow?.options.map((option) => option.optionId)).toEqual([
      'opt-allow-once',
      'opt-allow-always',
      'opt-reject-once',
    ]);
    const approvalEvents = allowEvents.filter(
      (event) => event.kind === 'approval_request'
    );
    expect(approvalEvents).toHaveLength(1);
    expect(allowEvents.some((event) => event.kind === 'diff')).toBe(true);
    expect(textOf(allowEvents)).toContain('已模拟写入');
    expect(textOf(allowEvents)).toContain('opt-allow-once');

    const rejectEvents = await collect(
      session.send({
        text: 'needs-approval 再次写入',
        workflowSkill: 'auto',
        requestApproval: async (request) => {
          captured.reject = request;
          return { decision: 'reject', feedback: '测试拒绝' };
        },
      })
    );
    expect(captured.reject).toBeDefined();
    expect(rejectEvents.some((event) => event.kind === 'diff')).toBe(false);
    expect(rejectEvents.some((event) => event.kind === 'tool_call')).toBe(false);
    expect(textOf(rejectEvents)).toContain('未执行任何写入');
    expect(textOf(rejectEvents)).toContain('opt-reject-once');
  });

  it('cancel 停止慢速当前轮，随后下一轮可继续', async () => {
    const runtime = makeRuntime();
    const session = await runtime.openSession(
      sessionOptions({ nbotSessionId: 'cancel-1' })
    );
    const events: AgentEvent[] = [];
    const turnTask = (async () => {
      for await (const event of session.send({
        text: 'slow 长任务',
        workflowSkill: 'auto',
      })) {
        events.push(event);
      }
    })();

    await waitFor(() => events.length > 0);
    await session.cancel();
    await turnTask;

    const done = events.find((event) => event.kind === 'done');
    expect(done).toBeDefined();
    expect(
      done?.payload?.cancelled === true ||
        (done?.content ?? '').includes('取消')
    ).toBe(true);

    const nextEvents = await collect(
      session.send({ text: '下一轮正常执行', workflowSkill: 'auto' })
    );
    const nextText = textOf(nextEvents);
    expect(nextText).toContain('第 2 轮');
    expect(nextEvents.some((event) => event.kind === 'done')).toBe(true);
  });

  it('只有思考没有正文时明确报 CURSOR_NO_ASSISTANT_TEXT，不伪造回复', async () => {
    const runtime = makeRuntime();
    const session = await runtime.openSession(
      sessionOptions({ nbotSessionId: 'no-text-1' })
    );
    const events = await collect(
      session.send({ text: 'only-thought 你好', workflowSkill: 'auto' })
    );
    const error = events.find((event) => event.kind === 'error');
    expect(error).toBeDefined();
    expect(error?.payload?.code).toBe('CURSOR_NO_ASSISTANT_TEXT');
    expect(textOf(events)).not.toContain('only-thought');
    expect(events.some((event) => event.kind === 'thought')).toBe(true);
    await session.close();
  });

  it('close 回收子进程，不残留进程树', async () => {
    const runtime = makeRuntime();
    await runtime.detect();
    expect(runtime.isRunning()).toBe(true);
    expect(runtime.childPid).toBeTypeOf('number');

    const session = await runtime.openSession(sessionOptions());
    await session.close();
    expect(runtime.isRunning()).toBe(false);
    expect(runtime.childPid).toBeNull();
  });

  it('接收回调只在本轮结构化成功且有实际事件时触发一次，拒绝/取消/空事件/错会话不误确认', async () => {
    const runtime = makeRuntime();
    const session = await runtime.openSession(sessionOptions());
    const sendWith = async (text: string, onAccepted?: () => void | Promise<void>) =>
      collect(session.send({ text, workflowSkill: 'auto', onAccepted }));

    let accepted = 0;
    await sendWith('正常确认第一轮', async () => { accepted += 1; });
    expect(accepted).toBe(1);
    accepted = 0;
    await sendWith('正常确认第二轮', async () => { accepted += 1; });
    expect(accepted).toBe(1);

    for (const mode of ['mock-ok-false', 'mock-cancel-result', 'mock-no-events', 'mock-wrong-session', 'mock-done-only', 'mock-error-only-ok']) {
      let calls = 0;
      const events = await sendWith(mode, () => { calls += 1; });
      expect(calls, mode).toBe(0);
      expect(events.some((event) => event.kind === 'done' || event.kind === 'error')).toBe(true);
    }

    let failedCalls = 0;
    await sendWith('回调失败保持未确认', async () => {
      failedCalls += 1;
      throw new Error('模拟回执持久化失败');
    });
    expect(failedCalls).toBe(1);
  });

  it('真实 cursorSdkWorker 子进程只确认有效 SDK 内容，状态/空项/错误/合成 done/wait 失败不确认且取消后可继续', async () => {
    const runtime = new CursorSdkRuntime({
      workerScript: realWorkerPath,
      env: { NODE_ENV: 'test', NBOT_CURSOR_SDK_MODULE: fakeSdkPath },
    });
    runtimes.push(runtime);
    const status = await runtime.detect();
    expect(status).toMatchObject({ ready: true, version: 'fake-sdk-1.0' });
    const session = await runtime.openSession(sessionOptions());
    const sendWith = async (text: string, onAccepted?: () => void | Promise<void>) =>
      collect(session.send({ text, workflowSkill: 'auto', onAccepted }));

    let accepted = 0;
    const okEvents = await sendWith('真实成功首轮', async () => { accepted += 1; });
    expect(accepted).toBe(1);
    expect(textOf(okEvents)).toContain('模拟 SDK 收到：真实成功首轮');

    for (const mode of [
      'fake-status-only',
      'fake-empty-items',
      'fake-error-only',
      'fake-empty-stream',
      'fake-wrong-run',
      'fake-wait-reject',
    ]) {
      let calls = 0;
      const events = await sendWith(mode, () => { calls += 1; });
      expect(calls, mode).toBe(0);
      expect(events.length, mode).toBeGreaterThan(0);
    }

    let cancelCalls = 0;
    const slowTurn = collect(session.send({
      text: 'fake-cancel-slow',
      workflowSkill: 'auto',
      onAccepted: () => { cancelCalls += 1; },
    }));
    await new Promise((resolve) => setTimeout(resolve, 40));
    await session.cancel();
    await slowTurn;
    expect(cancelCalls).toBe(0);

    accepted = 0;
    await sendWith('取消后再次成功', async () => { accepted += 1; });
    expect(accepted).toBe(1);
  }, 15000);

  it('SDK 不可用时回退 cursor-agent CLI，只列模型并说明无法读取档位', async () => {
    const runtime = new CursorSdkRuntime({
      command: process.execPath,
      args: [fixturePath, '--unavailable'],
      cliCommands: [
        {
          command: process.execPath,
          args: ['-e', 'console.log("cli-model-a\\tCLI Model A")'],
        },
      ],
    });
    runtimes.push(runtime);

    const capabilities = await runtime.listCapabilities({ cwd: CWD });
    expect(capabilities.models).toEqual([
      { id: 'cli-model-a', name: 'CLI Model A' },
    ]);
    expect(capabilities.catalog?.source).toBe('cursor-cli');
    expect(capabilities.catalog?.note).toContain('SDK 未就绪');
    expect(capabilities.reason).toContain('无法读取 Context / Fast');
  }, 15000);

  it('SDK 缺失时 fail-closed：detect/list/open/resume 均给 CURSOR_SDK_UNAVAILABLE', async () => {
    const runtime = new CursorSdkRuntime({
      command: process.execPath,
      args: [fixturePath, '--unavailable'],
      cliCommands: [{ command: 'nbot-missing-cursor-cli', args: [] }],
    });
    runtimes.push(runtime);

    const status = await runtime.detect();
    expect(status.ready).toBe(false);
    expect(status.reason).toContain('CURSOR_SDK_UNAVAILABLE');

    const capabilities = await runtime.listCapabilities({ cwd: CWD });
    expect(capabilities.source).toBe('default');
    expect(capabilities.reason).toContain('CURSOR_SDK_UNAVAILABLE');

    await expect(runtime.openSession(sessionOptions())).rejects.toMatchObject({
      code: 'CURSOR_SDK_UNAVAILABLE',
    });
    await expect(
      runtime.resumeSession('any-ref', sessionOptions())
    ).rejects.toMatchObject({ code: 'CURSOR_SDK_UNAVAILABLE' });
    expect(runtime.isRunning()).toBe(false);
  });
});
