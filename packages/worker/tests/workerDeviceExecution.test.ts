/**
 * M2/S10 桌面端执行许可、断网/到期停工、停工账本登记与待补证会话（packages/worker）
 * 覆盖：
 * 1. 首份许可确认前零执行；完整握手（challenge → request → granted → arm → confirm）后才允许本机启动；
 * 2. 从本机请求发出起 15 秒（等于截止即过期）：到期封代并停止在途任务，晚到许可/任务不能解冻；
 * 3. 故意丢确认：任务不启动；截止前恢复可无中断续行；截止后恢复（晚到武装）被忽略；
 * 4. 真实 close：立即中止在途任务、清空排队与旧终态；重连新连接首许可前零执行、旧队列不串；
 * 5. 执行前持久关联 S9 原键（job.accepted → 壳落盘 ack）与开始执行证明（startedAt → job.started），
 *    落盘失败或壳拒绝登记时绝不启动；
 * 6. 待补证会话（stop.pending）拒绝普通 abort_ack 与新派发，stop.confirmed 后解除阻塞。
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import type { CodeAgentId } from '@nbot/shared';
import {
  createWorkerRuntime,
  type CodingAgentAdapter,
  type WorkerRuntime,
} from '../src/index.js';
import type { AgentTurnContext, WorkerTurnEvent } from '../src/adapters/acpBase.js';

const AGENT_IDS: CodeAgentId[] = ['codex', 'claude', 'cursor', 'workbuddy', 'agy', 'dsh', 'opencode'];
const TICKET = 't'.repeat(43);

interface CapturedConnection {
  socket: WebSocket;
  frames: Array<{ type?: string; payload?: Record<string, unknown>; reqId?: string; ok?: boolean }>;
  connectionId: string;
  workerNodeId: string;
}

interface StubHub {
  url: string;
  connections: CapturedConnection[];
  close(): Promise<void>;
}

async function startStubHub(autoRegister = true): Promise<StubHub> {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((resolve, reject) => {
    wss.once('error', reject);
    wss.once('listening', () => resolve());
  });
  const connections: CapturedConnection[] = [];
  const hub: StubHub = {
    url: '',
    connections,
    async close() {
      for (const connection of connections) connection.socket.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    },
  };
  wss.on('connection', (socket) => {
    const entry: CapturedConnection = {
      socket,
      frames: [],
      connectionId: randomUUID(),
      workerNodeId: randomUUID(),
    };
    connections.push(entry);
    socket.on('message', (raw) => {
      try {
        const msg = JSON.parse(String(raw)) as {
          type?: string;
          payload?: Record<string, unknown>;
          reqId?: string;
          ok?: boolean;
        };
        entry.frames.push(msg);
        if (autoRegister && msg.type === 'worker.hello') {
          const installId = String(msg.payload?.installId ?? '');
          socket.send(
            JSON.stringify({
              type: 'worker.registered',
              payload: {
                installId,
                workerNodeId: entry.workerNodeId,
                revision: 1,
                connectionId: entry.connectionId,
              },
            })
          );
        }
      } catch {
        // 忽略非 JSON 帧
      }
    });
    socket.on('error', () => undefined);
  });
  const address = wss.address();
  if (typeof address !== 'object' || !address) throw new Error('stub hub 未监听');
  hub.url = `ws://127.0.0.1:${address.port}`;
  return hub;
}

function sendFrame(connection: CapturedConnection, type: string, payload: Record<string, unknown>): void {
  connection.socket.send(JSON.stringify({ type, payload }));
}

function waitFor(check: () => boolean, label: string, timeoutMs = 10_000): Promise<void> {
  return vi.waitFor(
    () => {
      expect(check(), label).toBe(true);
    },
    { timeout: timeoutMs, interval: 10 }
  );
}

/** 模拟桌面壳：经私有管道接收 Worker 上行帧并按配置回发指令（可关闭自动应答精确控制时序）。 */
class FakeShell {
  readonly input = new PassThrough();
  readonly output = new PassThrough();
  readonly lines: Array<Record<string, unknown>> = [];
  autoRespond = true;
  armRemainingMs: number | (() => number) = 15_000;
  onArm: ((msg: Record<string, unknown>) => void) | null = null;
  beforeJobAck: ((msg: Record<string, unknown>) => void) | null = null;
  jobAckOk = true;
  private buffer = '';

  constructor() {
    this.output.on('data', (chunk: Buffer) => {
      this.buffer += chunk.toString('utf8');
      for (;;) {
        const index = this.buffer.indexOf('\n');
        if (index < 0) break;
        const line = this.buffer.slice(0, index).trim();
        this.buffer = this.buffer.slice(index + 1);
        if (!line) continue;
        let msg: Record<string, unknown>;
        try {
          const parsed = JSON.parse(line) as unknown;
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
          msg = parsed as Record<string, unknown>;
        } catch {
          continue;
        }
        this.lines.push(msg);
        this.handleUpstream(msg);
      }
    });
  }

  send(msg: Record<string, unknown>): void {
    this.input.write(`${JSON.stringify(msg)}\n`);
  }

  private handleUpstream(msg: Record<string, unknown>): void {
    // job.accepted 始终应答（由 jobAckOk/beforeJobAck 精确控制）；autoRespond 只控制许可类自动应答。
    if (msg.type === 'job.accepted') {
      this.beforeJobAck?.(msg);
      this.send({ type: 'job.ack', runId: msg.runId, ok: this.jobAckOk });
      return;
    }
    if (!this.autoRespond) return;
    if (msg.type === 'permit.challenge') {
      this.send({
        type: 'permit.request',
        connectionId: msg.connectionId,
        sequence: msg.sequence,
        challengeId: msg.challengeId,
      });
    } else if (msg.type === 'permit.granted') {
      const remaining = typeof this.armRemainingMs === 'function' ? this.armRemainingMs() : this.armRemainingMs;
      const arm = {
        type: 'permit.arm',
        connectionId: msg.connectionId,
        sequence: msg.sequence,
        challengeId: msg.challengeId,
        remainingMs: remaining,
      };
      this.onArm?.(arm);
      this.send(arm);
    }
  }

  find(predicate: (msg: Record<string, unknown>) => boolean): Record<string, unknown> | undefined {
    return this.lines.find(predicate);
  }

  count(predicate: (msg: Record<string, unknown>) => boolean): number {
    return this.lines.filter(predicate).length;
  }

  has(predicate: (msg: Record<string, unknown>) => boolean): boolean {
    return this.lines.some(predicate);
  }

  async waitFor(predicate: (msg: Record<string, unknown>) => boolean, label: string, timeoutMs = 10_000): Promise<void> {
    await waitFor(() => this.has(predicate), label, timeoutMs);
  }
}

interface MarkerState {
  started: number;
  aborted: number;
  running: number;
}

function makeMarkerAdapter(
  agentId: CodeAgentId,
  markerPath: string,
  state: MarkerState,
  ticksBeforeIdle?: number
): CodingAgentAdapter {
  return {
    id: agentId,
    displayName: agentId,
    preferredTransport: 'acp',
    async detect() {
      return { id: agentId, name: agentId, ready: true, transport: 'acp' as const };
    },
    async *runTurn(ctx: AgentTurnContext): AsyncIterable<WorkerTurnEvent> {
      state.started += 1;
      state.running += 1;
      let tick = 0;
      try {
        while (!ctx.signal.aborted) {
          tick += 1;
          fs.appendFileSync(markerPath, `${ctx.sessionId}:${tick}\n`);
          yield { kind: 'text', content: `tick-${tick}` };
          if (ticksBeforeIdle !== undefined && tick >= ticksBeforeIdle) {
            return;
          }
          await new Promise((resolve) => setTimeout(resolve, 15));
        }
      } finally {
        state.running -= 1;
        if (ctx.signal.aborted) state.aborted += 1;
      }
    },
  };
}

function markerLines(markerPath: string): string[] {
  try {
    return fs
      .readFileSync(markerPath, 'utf8')
      .split(/\r?\n/)
      .filter(Boolean);
  } catch {
    return [];
  }
}

function readReceiptStore(home: string): {
  id: string;
  receipts: Array<Record<string, unknown>>;
  sessions: Array<Record<string, unknown>>;
  pendingStopEvidence?: string[];
} {
  return JSON.parse(fs.readFileSync(path.join(home, 'dispatch-receipts.json'), 'utf8')) as {
    id: string;
    receipts: Array<Record<string, unknown>>;
    sessions: Array<Record<string, unknown>>;
    pendingStopEvidence?: string[];
  };
}

interface Fixture {
  hub: StubHub;
  shell: FakeShell;
  runtime: WorkerRuntime;
  home: string;
  workdir: string;
  markerA: string;
  markerB: string;
  markerC: string;
  stateA: MarkerState;
  stateB: MarkerState;
  stateC: MarkerState;
  mono: { now: number };
  installId: string;
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.useRealTimers();
  while (cleanups.length) {
    const fn = cleanups.pop();
    try {
      await fn?.();
    } catch {
      // 清理失败不影响其他用例
    }
  }
});

function makeHome(): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'nbot-worker-exec-'));
  cleanups.push(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return home;
}

async function startFixture(options: { autoRegister?: boolean } = {}): Promise<Fixture> {
  const hub = await startStubHub(options.autoRegister !== false);
  cleanups.push(() => hub.close());
  const home = makeHome();
  const workdir = path.join(home, 'work');
  fs.mkdirSync(workdir, { recursive: true });
  const markerA = path.join(home, 'marker-a.log');
  const markerB = path.join(home, 'marker-b.log');
  const markerC = path.join(home, 'marker-c.log');
  const stateA: MarkerState = { started: 0, aborted: 0, running: 0 };
  const stateB: MarkerState = { started: 0, aborted: 0, running: 0 };
  const stateC: MarkerState = { started: 0, aborted: 0, running: 0 };
  const shell = new FakeShell();
  const mono = { now: 1000 };
  const installId = randomUUID();
  const overrides = makeIdleAdapters();
  overrides.codex = makeMarkerAdapter('codex', markerA, stateA);
  overrides.agy = makeMarkerAdapter('agy', markerA, stateA);
  overrides.claude = makeMarkerAdapter('claude', markerB, stateB);
  overrides.cursor = makeMarkerAdapter('cursor', markerC, stateC);
  const runtime = createWorkerRuntime({
    hubWsUrl: hub.url,
    nodeKey: 'desktop-exec',
    installId,
    nbotHome: home,
    authorizedDirs: [workdir],
    deviceTicketProvider: async () => TICKET,
    deviceExecutionPipe: { input: shell.input, output: shell.output },
    monotonicNow: () => mono.now,
    executionAckTimeoutMs: 2000,
    adapterOverrides: overrides,
    heartbeatIntervalMs: 60_000,
    reconnectBaseDelayMs: 40,
  });
  cleanups.push(() => runtime.stop());
  await runtime.start();
  await waitFor(() => hub.connections.length === 1, '等待首个连接');
  return {
    hub,
    shell,
    runtime,
    home,
    workdir,
    markerA,
    markerB,
    markerC,
    stateA,
    stateB,
    stateC,
    mono,
    installId,
  };
}

function makeIdleAdapters(): Partial<Record<CodeAgentId, CodingAgentAdapter>> {
  const overrides: Partial<Record<CodeAgentId, CodingAgentAdapter>> = {};
  for (const id of AGENT_IDS) {
    overrides[id] = {
      id,
      displayName: id,
      preferredTransport: 'acp',
      async detect() {
        return { id, name: id, ready: false, reason: '测试替身：未安装外部助手', transport: 'acp' };
      },
      async *runTurn() {
        yield { kind: 'done', content: 'noop' };
      },
    };
  }
  return overrides;
}

interface RunTurnInput {
  sessionId?: string;
  clientMsgId: string;
  dispatchSeq: string;
  stopEpoch?: string;
  receiptStoreId: string;
  agentId?: CodeAgentId;
  prompt?: string;
}

function runTurnFrame(fixture: Fixture, input: RunTurnInput): Record<string, unknown> {
  return {
    sessionId: input.sessionId ?? '11111111-1111-4111-8111-111111111111',
    projectId: '22222222-2222-4222-8222-222222222222',
    agentId: input.agentId ?? 'codex',
    cwd: fixture.workdir,
    prompt: input.prompt ?? '生成运行标记',
    clientMsgId: input.clientMsgId,
    dispatchSeq: input.dispatchSeq,
    stopEpoch: input.stopEpoch ?? '1',
    receiptStoreId: input.receiptStoreId,
    permissionMode: 'full',
    workflowMode: 'off',
    workflowSkill: 'none',
  };
}

interface HandshakeOptions {
  sequence: number;
  challengeId?: string;
  remainingMs?: number;
}

/** 驱动一次完整首/续许可握手：challenge → 壳发 permit.request → Hub 收 request → granted → 壳 arm → Hub 收 confirm。 */
async function completePermitHandshake(
  fixture: Fixture,
  connection: CapturedConnection,
  options: HandshakeOptions
): Promise<{ challengeId: string; requestFrameIndex: number; confirmFrameIndex: number }> {
  const challengeId = options.challengeId ?? randomUUID();
  fixture.shell.armRemainingMs = options.remainingMs ?? 15_000;
  const requestBefore = connection.frames.filter((f) => f.type === 'worker.permit_request').length;
  const confirmBefore = connection.frames.filter((f) => f.type === 'worker.permit_confirm').length;
  sendFrame(connection, 'worker.permit_challenge', {
    connectionId: connection.connectionId,
    sequence: options.sequence,
    challengeId,
    expiresInMs: 15_000,
  });
  await waitFor(
    () =>
      connection.frames.filter((f) => f.type === 'worker.permit_request').length === requestBefore + 1,
    '等待 worker.permit_request'
  );
  const requestFrame = connection.frames.filter((f) => f.type === 'worker.permit_request').at(-1)!;
  expect(requestFrame.payload).toEqual({
    connectionId: connection.connectionId,
    sequence: options.sequence,
    challengeId,
  });
  sendFrame(connection, 'worker.permit_granted', {
    connectionId: connection.connectionId,
    sequence: options.sequence,
    challengeId,
    expiresInMs: options.remainingMs ?? 15_000,
  });
  await waitFor(
    () =>
      connection.frames.filter((f) => f.type === 'worker.permit_confirm').length === confirmBefore + 1,
    '等待 worker.permit_confirm'
  );
  const confirmFrame = connection.frames.filter((f) => f.type === 'worker.permit_confirm').at(-1)!;
  expect(confirmFrame.payload).toEqual({
    connectionId: connection.connectionId,
    sequence: options.sequence,
    challengeId,
  });
  return {
    challengeId,
    requestFrameIndex: connection.frames.indexOf(requestFrame),
    confirmFrameIndex: connection.frames.indexOf(confirmFrame),
  };
}

describe('M2/S10 桌面执行许可与断网停工（packages/worker）', () => {
  it('首份许可确认前零执行；完整握手后执行；等于本机截止即过期，晚到授予与任务不能解冻', async () => {
    const fixture = await startFixture();
    const conn = fixture.hub.connections[0]!;
    const receiptStoreId = readReceiptStore(fixture.home).id;
    // hello 必须声明执行许可协议 1（与 S9 后端 executionPermit: 1 契约对齐）。
    const hello = conn.frames.find((f) => f.type === 'worker.hello');
    expect(hello?.payload?.executionPermit).toBe(1);

    // 1) 首份许可确认前：Hub 发来的任务帧零执行、零回执、零收据写入。
    const beforeId = 'before-permit-1';
    sendFrame(conn, 'code.run_turn', runTurnFrame(fixture, {
      clientMsgId: beforeId,
      dispatchSeq: '1',
      receiptStoreId,
    }));
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(markerLines(fixture.markerA)).toHaveLength(0);
    expect(conn.frames.some((f) => f.type === 'code.queue_ack')).toBe(false);
    expect(readReceiptStore(fixture.home).receipts).toHaveLength(0);
    expect(fixture.shell.count((m) => m.type === 'job.accepted')).toBe(0);

    // 2) 完整握手：challenge → permit.request → granted → permit.arm → permit.confirm。
    const startMono = fixture.mono.now;
    const first = await completePermitHandshake(fixture, conn, { sequence: 1, remainingMs: 15_000 });
    // 首许可时间点：请求发出（壳写 request 时）即记录；确认帧必须晚于请求帧。
    expect(first.confirmFrameIndex).toBeGreaterThan(first.requestFrameIndex);
    expect(fixture.mono.now).toBe(startMono);

    // 3) 许可确认后：任务开始执行并持续写出运行标记。
    const firstMsg = 'exec-1';
    sendFrame(conn, 'code.run_turn', runTurnFrame(fixture, {
      clientMsgId: firstMsg,
      dispatchSeq: '1',
      receiptStoreId,
    }));
    await fixture.shell.waitFor((m) => m.type === 'job.accepted', '等待 job.accepted');
    await fixture.shell.waitFor((m) => m.type === 'job.started', '等待 job.started');
    await waitFor(() => markerLines(fixture.markerA).length >= 3, '等待运行标记增长');
    const receiptAfterStarted = readReceiptStore(fixture.home).receipts.find((r) => r.clientMsgId === firstMsg);
    expect(receiptAfterStarted).toMatchObject({
      sessionId: '11111111-1111-4111-8111-111111111111',
      dispatchSeq: '1',
      stopEpoch: '1',
    });
    expect(typeof receiptAfterStarted?.startedAt).toBe('string');
    // 执行前登记先于开始执行证明（壳落盘关联后才放行）。
    const acceptedIndex = fixture.shell.lines.findIndex((m) => m.type === 'job.accepted');
    const startedIndex = fixture.shell.lines.findIndex((m) => m.type === 'job.started');
    expect(startedIndex).toBeGreaterThan(acceptedIndex);
    expect(fixture.shell.find((m) => m.type === 'job.accepted')).toMatchObject({
      receiptStoreId,
      sessionId: '11111111-1111-4111-8111-111111111111',
      clientMsgId: firstMsg,
      dispatchSeq: '1',
      stopEpoch: '1',
    });

    // 4) 续期至新序号：再次挑战成功，截止仍从最后一次获准请求发出时刻起算。
    await completePermitHandshake(fixture, conn, { sequence: 2, remainingMs: 4000 });
    const armMono = fixture.mono.now; // 1000；本地截止 = 1000 + 4000 = 5000
    const deadline = armMono + 4000;
    fixture.mono.now = deadline - 1;
    const justBefore = 'exec-before-deadline';
    sendFrame(conn, 'code.run_turn', runTurnFrame(fixture, {
      sessionId: '33333333-3333-4333-8333-333333333333',
      clientMsgId: justBefore,
      dispatchSeq: '1',
      receiptStoreId,
      agentId: 'claude',
    }));
    await fixture.shell.waitFor(
      (m) => m.type === 'job.started' && fixture.shell.lines.indexOf(m) > startedIndex,
      '截止前一刻仍可执行'
    );
    await waitFor(() => fixture.stateB.running === 1, '截止前启动的任务在运行');

    // 5) 恰逢本机截止（等于截止即过期）：新任务零执行。
    fixture.mono.now = deadline;
    const atDeadline = 'exec-at-deadline';
    sendFrame(conn, 'code.run_turn', runTurnFrame(fixture, {
      sessionId: '44444444-4444-4444-8444-444444444444',
      clientMsgId: atDeadline,
      dispatchSeq: '1',
      receiptStoreId,
    }));
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(fixture.stateC.started).toBe(0);
    expect(markerLines(fixture.markerC)).toHaveLength(0);
    expect(fixture.stateB.started).toBe(1);

    // 6) 晚到授予 / 旧序号武装 / 新任务：已过截止不能解冻。
    sendFrame(conn, 'worker.permit_granted', {
      connectionId: conn.connectionId,
      sequence: 2,
      challengeId: first.challengeId,
      expiresInMs: 15_000,
    });
    const confirmCountBefore = conn.frames.filter((f) => f.type === 'worker.permit_confirm').length;
    fixture.shell.send({
      type: 'permit.arm',
      connectionId: conn.connectionId,
      sequence: 2,
      challengeId: first.challengeId,
      remainingMs: 500,
    });
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(conn.frames.filter((f) => f.type === 'worker.permit_confirm').length).toBe(confirmCountBefore);
    sendFrame(conn, 'code.run_turn', runTurnFrame(fixture, {
      sessionId: '55555555-5555-4555-8555-555555555555',
      clientMsgId: 'late-after-deadline',
      dispatchSeq: '1',
      receiptStoreId,
      agentId: 'cursor',
    }));
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(fixture.stateC.started).toBe(0);
    expect(markerLines(fixture.markerC)).toHaveLength(0);
  });

  it('故意丢确认不启动、截止前恢复可续行；到期后封代并停止在途任务，晚到武装与任务被忽略', async () => {
    const fixture = await startFixture();
    const conn = fixture.hub.connections[0]!;
    const receiptStoreId = readReceiptStore(fixture.home).id;

    // 1) 故意丢确认：Hub 已发首挑战，壳不发出 permit.request（模拟确认丢失），任务不启动。
    fixture.shell.autoRespond = false;
    const challengeId = randomUUID();
    sendFrame(conn, 'worker.permit_challenge', {
      connectionId: conn.connectionId,
      sequence: 1,
      challengeId,
      expiresInMs: 15_000,
    });
    await fixture.shell.waitFor((m) => m.type === 'permit.challenge', '壳收到挑战');
    const droppedMsg = 'dropped-confirm-run';
    sendFrame(conn, 'code.run_turn', runTurnFrame(fixture, {
      clientMsgId: droppedMsg,
      dispatchSeq: '1',
      receiptStoreId,
    }));
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(markerLines(fixture.markerA)).toHaveLength(0);
    expect(conn.frames.some((f) => f.type === 'worker.permit_request')).toBe(false);

    // 2) 截止前恢复：壳补发 request → Hub 授予 → 壳在截止前武装 → 续行且任务可启动。
    fixture.mono.now = 1000;
    fixture.shell.send({
      type: 'permit.request',
      connectionId: conn.connectionId,
      sequence: 1,
      challengeId,
    });
    await waitFor(() => conn.frames.some((f) => f.type === 'worker.permit_request'), '恢复后发出请求');
    sendFrame(conn, 'worker.permit_granted', {
      connectionId: conn.connectionId,
      sequence: 1,
      challengeId,
      expiresInMs: 15_000,
    });
    await fixture.shell.waitFor((m) => m.type === 'permit.granted', '壳收到授予');
    fixture.shell.send({
      type: 'permit.arm',
      connectionId: conn.connectionId,
      sequence: 1,
      challengeId,
      remainingMs: 5000,
    });
    await waitFor(() => conn.frames.some((f) => f.type === 'worker.permit_confirm'), '恢复后确认');
    fixture.mono.now += 2000; // 仍在 5000ms 本地截止内
    const resumeMsg = 'resume-before-deadline';
    sendFrame(conn, 'code.run_turn', runTurnFrame(fixture, {
      clientMsgId: resumeMsg,
      dispatchSeq: '1',
      receiptStoreId,
    }));
    await waitFor(() => markerLines(fixture.markerA).length >= 3, '截止前恢复的任务启动');
    expect(fixture.stateA.running).toBe(1);
    fixture.shell.autoRespond = true;

    // 3) 续期武装为很短剩余时间：到期（等于截止）后封代并立即中止在途任务。
    fixture.shell.armRemainingMs = 120;
    const renewalChallenge = randomUUID();
    const requestsBefore = conn.frames.filter((f) => f.type === 'worker.permit_request').length;
    const confirmsBeforeRenewal = conn.frames.filter((f) => f.type === 'worker.permit_confirm').length;
    sendFrame(conn, 'worker.permit_challenge', {
      connectionId: conn.connectionId,
      sequence: 2,
      challengeId: renewalChallenge,
      expiresInMs: 15_000,
    });
    await waitFor(
      () => conn.frames.filter((f) => f.type === 'worker.permit_request').length === requestsBefore + 1,
      '续期请求发出'
    );
    sendFrame(conn, 'worker.permit_granted', {
      connectionId: conn.connectionId,
      sequence: 2,
      challengeId: renewalChallenge,
      expiresInMs: 120,
    });
    await waitFor(
      () => conn.frames.filter((f) => f.type === 'worker.permit_confirm').length === confirmsBeforeRenewal + 1,
      '第二次许可确认'
    );
    await waitFor(() => fixture.stateA.running === 0 && fixture.stateA.aborted === 1, '到期后中止在途任务');
    // 运行标记先增长再停止：停止后不再出现新的标记行。
    const afterStop = markerLines(fixture.markerA).length;
    await new Promise((resolve) => setTimeout(resolve, 160));
    expect(markerLines(fixture.markerA).length).toBe(afterStop);
    // 到期封代：旧代不发出成功终态（done），只向壳上报 job.finished aborted。
    expect(conn.frames.some((f) => f.type === 'code.stream' && f.payload?.kind === 'done')).toBe(false);
    await fixture.shell.waitFor(
      (m) => m.type === 'job.finished' && m.outcome === 'aborted',
      '壳收到 job.finished aborted'
    );

    // 4) 截止后恢复（晚到武装 + 晚到任务）：旧代已封，不再确认、不再执行。
    const confirmsBeforeLate = conn.frames.filter((f) => f.type === 'worker.permit_confirm').length;
    sendFrame(conn, 'worker.permit_challenge', {
      connectionId: conn.connectionId,
      sequence: 3,
      challengeId: randomUUID(),
      expiresInMs: 15_000,
    });
    fixture.shell.send({
      type: 'permit.arm',
      connectionId: conn.connectionId,
      sequence: 2,
      challengeId: renewalChallenge,
      remainingMs: 4000,
    });
    sendFrame(conn, 'code.run_turn', runTurnFrame(fixture, {
      clientMsgId: 'late-after-expiry',
      dispatchSeq: '2',
      receiptStoreId,
    }));
    await new Promise((resolve) => setTimeout(resolve, 160));
    expect(conn.frames.filter((f) => f.type === 'worker.permit_confirm').length).toBe(confirmsBeforeLate);
    expect(fixture.stateA.started).toBe(1);
    expect(markerLines(fixture.markerA).length).toBe(afterStop);
  });

  it('真实 close 立即停工并清空排队与旧终态；重连新连接首许可前零执行、旧队列不串', async () => {
    const fixture = await startFixture();
    const first = fixture.hub.connections[0]!;
    const receiptStoreId = readReceiptStore(fixture.home).id;
    await completePermitHandshake(fixture, first, { sequence: 1, remainingMs: 15_000 });

    // 会话 A 占用 agy 单活动轮次（运行中并增长标记）；会话 B 的旧任务进入本机排队。
    const sessionA = '66666666-6666-4666-8666-666666666666';
    const sessionB = '77777777-7777-4777-8777-777777777777';
    sendFrame(first, 'code.run_turn', runTurnFrame(fixture, {
      sessionId: sessionA,
      clientMsgId: 'agy-running',
      dispatchSeq: '1',
      receiptStoreId,
      agentId: 'agy',
    }));
    await waitFor(() => markerLines(fixture.markerA).length >= 2, '会话 A 运行标记增长');
    sendFrame(first, 'code.run_turn', runTurnFrame(fixture, {
      sessionId: sessionB,
      clientMsgId: 'agy-queued',
      dispatchSeq: '1',
      receiptStoreId,
      agentId: 'agy',
    }));
    await waitFor(
      () => first.frames.some((f) => f.type === 'code.queue_ack' && f.payload?.clientMsgId === 'agy-queued'),
      '会话 B 进入排队'
    );
    expect(fixture.stateA.started).toBe(1);

    // 真实 close：底层连接被切断 → 立即封代停工（不等 15 秒到期），旧排队与旧任务均停止。
    const beforeCloseLines = markerLines(fixture.markerA).length;
    first.socket.terminate();
    await waitFor(() => fixture.stateA.running === 0 && fixture.stateA.aborted === 1, 'close 后立即中止在途任务');
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(markerLines(fixture.markerA).length).toBeLessThanOrEqual(beforeCloseLines + 1);
    await fixture.shell.waitFor(
      (m) => m.type === 'job.finished' && m.outcome === 'aborted',
      'close 后上报 job.finished aborted'
    );
    // 旧排队任务（会话 B）从未启动。
    expect(fixture.stateA.started).toBe(1);

    // 重连：建立新连接，收到 worker.registered；不重放旧代帧（旧终态/旧队列不串）。
    await waitFor(() => fixture.hub.connections.length === 2, '等待重连');
    const second = fixture.hub.connections[1]!;
    expect(second.connectionId).not.toBe(first.connectionId);
    await waitFor(
      () => second.frames.some((f) => f.type === 'worker.hello'),
      '新连接发送 hello'
    );
    await waitFor(() => fixture.runtime.client.getDeviceRegistration()?.connectionId === second.connectionId, '新连接注册完成');
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(second.frames.some((f) => f.type === 'code.stream')).toBe(false);
    expect(conn1ClosedFrames(first)).toBe(true);

    // 新连接首许可确认前：旧排队/新任务均零执行。
    const freshMsg = 'new-connection-before-arm';
    sendFrame(second, 'code.run_turn', runTurnFrame(fixture, {
      sessionId: sessionA,
      clientMsgId: freshMsg,
      dispatchSeq: '2',
      receiptStoreId,
      agentId: 'agy',
    }));
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(fixture.stateA.started).toBe(1);
    expect(second.frames.some((f) => f.type === 'code.queue_ack' && f.payload?.clientMsgId === freshMsg)).toBe(false);

    // 新连接完成新序号握手后才可继续执行新任务（旧队列项 agy-queued 不会被泵出）。
    await completePermitHandshake(fixture, second, { sequence: 3, remainingMs: 15_000 });
    sendFrame(second, 'code.run_turn', runTurnFrame(fixture, {
      sessionId: sessionA,
      clientMsgId: 'new-after-arm',
      dispatchSeq: '2',
      receiptStoreId,
      agentId: 'agy',
    }));
    await waitFor(
      () => second.frames.some((f) => f.type === 'code.queue_ack' && f.payload?.clientMsgId === 'new-after-arm'),
      '新连接许可确认后接单'
    );
    await waitFor(() => fixture.stateA.started === 2 && fixture.stateA.running === 1, '新任务运行');
    // 旧排队项 agy-queued 从未被派发执行。
    expect(
      second.frames.some((f) => f.type === 'code.stream' && f.payload?.clientMsgId === 'agy-queued')
    ).toBe(false);
    expect(fixture.stateA.started).toBe(2);
  });

  it('待补证会话拒绝普通 abort_ack 与新派发；补证确认后解除阻塞并恢复接单', async () => {
    const fixture = await startFixture();
    const conn = fixture.hub.connections[0]!;
    const receiptStoreId = readReceiptStore(fixture.home).id;
    await completePermitHandshake(fixture, conn, { sequence: 1, remainingMs: 15_000 });
    const sessionId = '88888888-8888-4888-8888-888888888888';
    sendFrame(conn, 'code.run_turn', runTurnFrame(fixture, {
      sessionId,
      clientMsgId: 'pending-stop-run',
      dispatchSeq: '1',
      stopEpoch: '1',
      receiptStoreId,
    }));
    await fixture.shell.waitFor((m) => m.type === 'job.started', '任务已开始');

    // 壳告知该会话等待原安装补交停工证据。
    fixture.shell.send({ type: 'stop.pending', sessions: [sessionId] });
    await waitFor(
      () => readReceiptStore(fixture.home).pendingStopEvidence?.includes(sessionId) === true,
      '待补证会话写入收据账本'
    );

    // 1) 普通 code.abort_session 重放：不得用 abort_ack 代替停工证据。
    sendFrame(conn, 'code.abort_session', { sessionId, stopEpoch: '2', runId: 'ignored-run' });
    await new Promise((resolve) => setTimeout(resolve, 160));
    expect(conn.frames.some((f) => f.type === 'code.abort_ack')).toBe(false);

    // 2) 待补证未解除：新派发被拒绝（不写收据、不回 queue_ack）。
    sendFrame(conn, 'code.run_turn', runTurnFrame(fixture, {
      sessionId,
      clientMsgId: 'blocked-by-stop-evidence',
      dispatchSeq: '2',
      stopEpoch: '2',
      receiptStoreId,
    }));
    await new Promise((resolve) => setTimeout(resolve, 160));
    expect(
      conn.frames.some((f) => f.type === 'code.queue_ack' && f.payload?.clientMsgId === 'blocked-by-stop-evidence')
    ).toBe(false);
    expect(readReceiptStore(fixture.home).receipts.some((r) => r.clientMsgId === 'blocked-by-stop-evidence')).toBe(false);

    // 3) 补证获中枢确认：解除阻塞并推进本地停止水位到已确认版本。
    fixture.shell.send({ type: 'stop.confirmed', sessionId, stopEpoch: '2', outcome: 'interrupted' });
    await waitFor(
      () => {
        const store = readReceiptStore(fixture.home);
        const session = store.sessions.find((s) => s.sessionId === sessionId);
        return (
          store.pendingStopEvidence?.includes(sessionId) !== true &&
          session?.stopEpoch === '2' &&
          session?.stopAckEpoch === '2'
        );
      },
      '补证确认后解除阻塞并推进水位'
    );
    // 但旧运行仍在执行：先经正常停止版本收口（新停止版本 3）验证可再次接单。
    sendFrame(conn, 'code.abort_session', { sessionId, stopEpoch: '3' });
    await waitFor(() => conn.frames.some((f) => f.type === 'code.abort_ack' && f.payload?.stopEpoch === '3'), '正常停止确认');
    await waitFor(() => fixture.stateA.running === 0, '旧运行已停止');

    // 4) 新派发（新 clientMsgId + 新派发序号）可被接受并执行。
    sendFrame(conn, 'code.run_turn', runTurnFrame(fixture, {
      sessionId,
      clientMsgId: 'accepted-after-evidence',
      dispatchSeq: '3',
      stopEpoch: '3',
      receiptStoreId,
    }));
    await waitFor(
      () => conn.frames.some((f) => f.type === 'code.queue_ack' && f.payload?.clientMsgId === 'accepted-after-evidence'),
      '补证确认后恢复接单'
    );
    await waitFor(() => fixture.stateA.started === 2, '新任务开始执行');
  });

  it('开始执行证明落盘失败（真实只读文件）时拒绝启动，不写 startedAt、不产生运行标记', async () => {
    const fixture = await startFixture();
    const conn = fixture.hub.connections[0]!;
    const receiptStoreId = readReceiptStore(fixture.home).id;
    await completePermitHandshake(fixture, conn, { sequence: 1, remainingMs: 15_000 });
    const receiptFile = path.join(fixture.home, 'dispatch-receipts.json');
    // 壳在回执 job.accepted 之前把收据账本改为只读：accept() 已落盘，markStarted 写入必失败。
    fixture.shell.beforeJobAck = () => {
      fs.chmodSync(receiptFile, 0o444);
    };
    cleanups.push(() => {
      try {
        fs.chmodSync(receiptFile, 0o666);
      } catch {
        // 忽略
      }
    });
    sendFrame(conn, 'code.run_turn', runTurnFrame(fixture, {
      clientMsgId: 'started-persist-fails',
      dispatchSeq: '1',
      receiptStoreId,
    }));
    await waitFor(
      () =>
        conn.frames.some(
          (f) =>
            f.type === 'code.stream' &&
            f.payload?.kind === 'error' &&
            (f.payload?.payload as Record<string, unknown> | undefined)?.code === 'EXECUTION_NOT_STARTED'
        ),
      '开始执行证明落盘失败时回显式终态'
    );
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(fixture.stateA.started).toBe(0);
    expect(markerLines(fixture.markerA)).toHaveLength(0);
    expect(fixture.shell.has((m) => m.type === 'job.started')).toBe(false);
    expect(readReceiptStore(fixture.home).receipts.find((r) => r.clientMsgId === 'started-persist-fails')?.startedAt).toBeUndefined();
  });

  it('壳拒绝执行前登记（job.ack ok=false）时不启动执行并回显式终态', async () => {
    const fixture = await startFixture();
    const conn = fixture.hub.connections[0]!;
    const receiptStoreId = readReceiptStore(fixture.home).id;
    await completePermitHandshake(fixture, conn, { sequence: 1, remainingMs: 15_000 });
    fixture.shell.jobAckOk = false;
    sendFrame(conn, 'code.run_turn', runTurnFrame(fixture, {
      clientMsgId: 'ledger-rejected',
      dispatchSeq: '1',
      receiptStoreId,
    }));
    await waitFor(
      () =>
        conn.frames.some(
          (f) =>
            f.type === 'code.stream' &&
            f.payload?.kind === 'error' &&
            (f.payload?.payload as Record<string, unknown> | undefined)?.code === 'EXECUTION_LEDGER_FAILED'
        ),
      '壳拒绝登记时回显式终态'
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(fixture.stateA.started).toBe(0);
    expect(markerLines(fixture.markerA)).toHaveLength(0);
    expect(fixture.shell.has((m) => m.type === 'job.started')).toBe(false);
    expect(conn.frames.some((f) => f.type === 'code.queue_ack')).toBe(false);
  });
});

function conn1ClosedFrames(connection: CapturedConnection): boolean {
  // ws readyState：CLOSING=2、CLOSED=3
  return connection.socket.readyState === 2 || connection.socket.readyState === 3;
}
