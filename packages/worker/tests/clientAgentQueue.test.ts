import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import type { AgentRuntime } from '../src/index.js';
import {
  buildDefaultCapabilities,
  createWorkerRuntime,
  normalizeAgentEvent,
} from '../src/index.js';

async function waitFor(
  check: () => boolean,
  label: string,
  timeoutMs = 8000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`等待超时：${label}`);
}

function listen(wss: WebSocketServer): Promise<number> {
  return new Promise((resolve, reject) => {
    wss.once('error', reject);
    wss.once('listening', () => {
      const addr = wss.address();
      if (typeof addr !== 'object' || !addr) {
        reject(new Error('WebSocketServer 未返回端口'));
        return;
      }
      resolve(addr.port);
    });
  });
}

interface CapturedStream {
  sessionId: string;
  kind: string;
  content?: string;
  runId?: string;
  clientMsgId?: string;
  payload?: Record<string, unknown>;
}

function buildAgyRuntime(state: {
  started: string[];
  finish: Map<string, () => void>;
}): AgentRuntime {
  return {
    id: 'agy',
    runtimeKind: 'acp',
    implementation: 'mock-agy-queue',
    async detect() {
      return { ready: true, version: 'mock-agy-queue' };
    },
    async openSession(options) {
      const sessionId = options.nbotSessionId;
      return {
        externalRef: `ref-${sessionId}`,
        runtimeKind: 'acp',
        implementation: 'mock-agy-queue',
        async *send(input) {
          state.started.push(sessionId);
          yield normalizeAgentEvent({
            kind: 'text',
            content: `${sessionId} 开始`,
          });
          if (input.signal?.aborted) return;
          await new Promise<void>((resolve) => {
            state.finish.set(sessionId, resolve);
            input.signal?.addEventListener(
              'abort',
              () => resolve(),
              { once: true }
            );
          });
          if (input.signal?.aborted) return;
          yield normalizeAgentEvent({
            kind: 'done',
            content: `${sessionId} 完成`,
          });
        },
        async respondApproval() {},
        async respondQuestion() {},
        async cancel() {},
        async close() {},
      };
    },
    async resumeSession() {
      throw new Error('本测试不应触发续接');
    },
    async listCapabilities() {
      return buildDefaultCapabilities({
        agentId: 'agy',
        runtimeKind: 'acp',
        implementation: 'mock-agy-queue',
        providerLabel: 'Mock agy',
        models: [{ id: 'mock-model', name: 'Mock Model' }],
        supportsResume: false,
        reason: '测试不探测能力目录',
      });
    },
  };
}

async function startHarness() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nbot-agy-queue-'));
  const previousNbotHome = process.env.NBOT_HOME;
  process.env.NBOT_HOME = path.join(tmpDir, 'home');
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  const connections: WebSocket[] = [];
  const streamEvents: CapturedStream[] = [];
  const queueAcks: Array<Record<string, unknown>> = [];
  const state = {
    started: [] as string[],
    finish: new Map<string, () => void>(),
  };
  const hello = { count: 0 };

  wss.on('connection', (socket) => {
    connections.push(socket);
    socket.on('message', (raw) => {
      try {
        const msg = JSON.parse(String(raw)) as {
          type?: string;
          payload?: Record<string, unknown>;
        };
        if (msg.type === 'worker.hello') hello.count += 1;
        if (msg.type === 'code.queue_ack' && msg.payload) {
          queueAcks.push(msg.payload);
        }
        if (msg.type === 'code.stream' && msg.payload) {
          streamEvents.push({
            sessionId: String(msg.payload.sessionId ?? ''),
            kind: String(msg.payload.kind ?? ''),
            content:
              typeof msg.payload.content === 'string'
                ? msg.payload.content
                : undefined,
            runId:
              typeof msg.payload.runId === 'string'
                ? msg.payload.runId
                : undefined,
            clientMsgId:
              typeof msg.payload.clientMsgId === 'string'
                ? msg.payload.clientMsgId
                : undefined,
            payload:
              msg.payload.payload &&
              typeof msg.payload.payload === 'object'
                ? (msg.payload.payload as Record<string, unknown>)
                : undefined,
          });
        }
      } catch {
        // 忽略非 JSON 帧
      }
    });
  });

  const port = await listen(wss);
  const runtime = createWorkerRuntime({
    hubWsUrl: `ws://127.0.0.1:${port}`,
    workerToken: 'agy-queue-test-token',
    nodeKey: 'agy-queue-test-worker',
    authorizedDirs: [tmpDir],
    heartbeatIntervalMs: 60_000,
    reconnectBaseDelayMs: 20,
    runtimes: [buildAgyRuntime(state)],
  });
  await runtime.start();
  await waitFor(() => connections.length === 1, 'Worker 首次连接');
  await waitFor(() => hello.count > 0, 'Worker hello');

  const send = (type: string, payload: Record<string, unknown>) => {
    connections[0]!.send(JSON.stringify({ type, payload }));
  };
  const runTurn = (
    sessionId: string,
    extra?: Record<string, unknown>
  ) => {
    send('code.run_turn', {
      sessionId,
      projectId: 'agy-queue-project',
      agentId: 'agy',
      cwd: tmpDir,
      prompt: `${sessionId} 任务`,
      workflowSkill: 'none',
      permissionMode: 'full',
      runtimeKind: 'acp',
      ...extra,
    });
  };
  const close = async () => {
    await runtime.stop();
    for (const socket of connections) socket.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    if (previousNbotHome === undefined) delete process.env.NBOT_HOME;
    else process.env.NBOT_HOME = previousNbotHome;
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5 });
  };

  return { streamEvents, state, send, runTurn, close, runtime, queueAcks };
}

function queuedEvents(events: CapturedStream[], sessionId: string) {
  return events.filter(
    (event) =>
      event.sessionId === sessionId &&
      event.payload?.code === 'AGENT_QUEUED'
  );
}

function hasCode(events: CapturedStream[], sessionId: string, code: string) {
  return events.some(
    (event) =>
      event.sessionId === sessionId && event.payload?.code === code
  );
}

describe('B2-2 S4 agy 队列安全停止', () => {
  it('A 结束后自动开始 B，并上报排队与开始状态', async () => {
    const harness = await startHarness();
    try {
      harness.runTurn('A');
      await waitFor(
        () => harness.state.started.includes('A'),
        'A 开始执行'
      );
      harness.runTurn('B');
      await waitFor(
        () => queuedEvents(harness.streamEvents, 'B').length > 0,
        'B 入队'
      );
      expect(queuedEvents(harness.streamEvents, 'B')[0]?.payload).toMatchObject({
        position: 1,
        queueLength: 1,
      });

      await waitFor(
        () => harness.state.finish.has('A'),
        'A 可完成'
      );
      harness.state.finish.get('A')?.();
      await waitFor(
        () => harness.state.started.includes('B'),
        'B 自动开始'
      );
      expect(hasCode(harness.streamEvents, 'B', 'AGENT_STARTED')).toBe(true);
      await waitFor(
        () => harness.state.finish.has('B'),
        'B 可完成'
      );
      harness.state.finish.get('B')?.();
    } finally {
      await harness.close();
    }
  });

  it('停止排队中的 B 只移除 B，A 继续且 B 不执行', async () => {
    const harness = await startHarness();
    try {
      harness.runTurn('A');
      await waitFor(
        () => harness.state.started.includes('A'),
        'A 开始执行'
      );
      harness.runTurn('B');
      await waitFor(
        () => queuedEvents(harness.streamEvents, 'B').length > 0,
        'B 入队'
      );

      harness.send('code.abort_session', { sessionId: 'B' });
      await waitFor(
        () => hasCode(harness.streamEvents, 'B', 'AGENT_QUEUE_CANCELLED'),
        'B 排队取消'
      );
      expect(harness.state.started).not.toContain('B');

      await waitFor(
        () => harness.state.finish.has('A'),
        'A 可完成'
      );
      harness.state.finish.get('A')?.();
      await waitFor(
        () => harness.streamEvents.some(
          (event) => event.sessionId === 'A' && event.kind === 'done'
        ),
        'A 完成'
      );
      expect(harness.state.started).not.toContain('B');
    } finally {
      await harness.close();
    }
  });

  it('停止活动中的 A 后 B 自动开始，A 不误清新锁', async () => {
    const harness = await startHarness();
    try {
      harness.runTurn('A');
      await waitFor(
        () => harness.state.started.includes('A'),
        'A 开始执行'
      );
      harness.runTurn('B');
      await waitFor(
        () => queuedEvents(harness.streamEvents, 'B').length > 0,
        'B 入队'
      );

      harness.send('code.abort_session', { sessionId: 'A' });
      await waitFor(
        () => harness.state.started.includes('B'),
        'B 在 A 停止后开始'
      );
      expect(hasCode(harness.streamEvents, 'B', 'AGENT_STARTED')).toBe(true);
      await waitFor(
        () => harness.state.finish.has('B'),
        'B 可完成'
      );
      harness.state.finish.get('B')?.();
    } finally {
      await harness.close();
    }
  });

  it('队满时发送带轮次标识的终态错误，不让会话一直显示运行中', async () => {
    const harness = await startHarness();
    try {
      harness.runTurn('A');
      await waitFor(
        () => harness.state.started.includes('A'),
        'A 开始执行'
      );
      for (const id of ['B', 'C', 'D', 'E', 'F']) {
        harness.runTurn(id, { clientMsgId: `msg-${id}` });
      }
      await waitFor(
        () => queuedEvents(harness.streamEvents, 'F').length > 0,
        'F 入队'
      );
      harness.runTurn('G', { clientMsgId: 'msg-G' });
      await waitFor(
        () => hasCode(harness.streamEvents, 'G', 'AGENT_QUEUE_FULL'),
        'G 收到队满终态'
      );
      const terminal = harness.streamEvents.find(
        (event) =>
          event.sessionId === 'G' &&
          event.payload?.code === 'AGENT_QUEUE_FULL'
      );
      expect(terminal?.kind).toBe('error');
      expect(terminal?.runId).toBeTruthy();
      expect(terminal?.clientMsgId).toBe('msg-G');
      const ack = harness.queueAcks.find(
        (item) => item.clientMsgId === 'msg-G'
      );
      expect(ack?.runId).toBe(terminal?.runId);
      expect(harness.state.started).not.toContain('G');
    } finally {
      await harness.close();
    }
  });

  it('队首变化后刷新剩余排队项位置', async () => {
    const harness = await startHarness();
    try {
      harness.runTurn('A');
      await waitFor(
        () => harness.state.started.includes('A'),
        'A 开始执行'
      );
      harness.runTurn('B');
      harness.runTurn('C');
      await waitFor(
        () =>
          queuedEvents(harness.streamEvents, 'C').some(
            (event) => event.payload?.position === 2
          ),
        'C 初始排第 2'
      );
      harness.send('code.abort_session', { sessionId: 'B' });
      await waitFor(
        () =>
          queuedEvents(harness.streamEvents, 'C').some(
            (event) =>
              event.payload?.position === 1 &&
              event.payload?.queueLength === 1
          ),
        'C 位置刷新为第 1'
      );
    } finally {
      await harness.close();
    }
  });

  it('同一 clientMsgId 重发只补回执，不重复执行', async () => {
    const harness = await startHarness();
    try {
      harness.runTurn('A', { clientMsgId: 'msg-A-once' });
      await waitFor(
        () => harness.state.started.includes('A'),
        'A 开始执行'
      );
      harness.runTurn('A', { clientMsgId: 'msg-A-once' });
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(
        harness.state.started.filter((sessionId) => sessionId === 'A')
      ).toHaveLength(1);
      await waitFor(
        () => harness.state.finish.has('A'),
        'A 可完成'
      );
      harness.state.finish.get('A')?.();
      await waitFor(
        () => harness.streamEvents.some((event) => event.sessionId === 'A' && event.kind === 'done'),
        'A 原生终态'
      );
      expect(harness.streamEvents.find((event) => event.sessionId === 'A' && event.kind === 'done'))
        .toMatchObject({ clientMsgId: 'msg-A-once' });
    } finally {
      await harness.close();
    }
  });

  it('排队等待过期后发送终态错误并取消该次任务', async () => {
    const harness = await startHarness();
    try {
      harness.runTurn('A');
      await waitFor(
        () => harness.state.started.includes('A'),
        'A 开始执行'
      );
      harness.runTurn('B', { clientMsgId: 'msg-B-expired' });
      await waitFor(
        () => queuedEvents(harness.streamEvents, 'B').length > 0,
        'B 入队'
      );
      const client = harness.runtime.client as unknown as {
        agentTurnQueues: Map<
          string,
          Array<{ enqueuedAt: number; clientMsgId?: string | null }>
        >;
        pruneAgentQueues(): void;
      };
      const queue = client.agentTurnQueues.get('agy');
      expect(queue).toHaveLength(1);
      queue![0].enqueuedAt = Date.now() - 11 * 60_000;
      client.pruneAgentQueues();
      await waitFor(
        () => hasCode(harness.streamEvents, 'B', 'AGENT_QUEUE_EXPIRED'),
        'B 收到过期终态'
      );
      const terminal = harness.streamEvents.find(
        (event) =>
          event.sessionId === 'B' &&
          event.payload?.code === 'AGENT_QUEUE_EXPIRED'
      );
      expect(terminal?.kind).toBe('error');
      expect(terminal?.runId).toBeTruthy();
      expect(terminal?.clientMsgId).toBe('msg-B-expired');
      expect(harness.state.started).not.toContain('B');
    } finally {
      await harness.close();
    }
  });
});
