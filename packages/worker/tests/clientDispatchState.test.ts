import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import { WorkerClient } from '../src/client.js';
import { buildDefaultCapabilities, normalizeAgentEvent, type AgentRuntime } from '../src/index.js';

interface Frame {
  type: string;
  payload: Record<string, unknown>;
}

function barrier() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

async function fixture(openGate?: Promise<void>, closeFailure = false) {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'nbot-dispatch-state-'));
  const home = path.join(workspace, 'home');
  vi.stubEnv('NBOT_HOME', home);
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.once('listening', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') reject(new Error('测试监听端口不可用'));
      else resolve(address.port);
    });
  });
  const received: Frame[] = [];
  const sockets: WebSocket[] = [];
  let openCalls = 0;
  const sendCalls: string[] = [];
  const runtime: AgentRuntime = {
    id: 'agy', runtimeKind: 'acp', implementation: 'test-dispatch-state',
    async detect() { return { ready: true }; },
    async openSession(options) {
      openCalls += 1;
      await openGate;
      return {
        runtimeKind: 'acp', implementation: 'test-dispatch-state',
        externalRef: `test-ref-${options.nbotSessionId}`,
        async *send(input) {
          sendCalls.push(input.text);
          yield normalizeAgentEvent({ kind: 'done', content: input.text, runId: 'provider-internal-id' });
        },
        async cancel() {},
        async close() {
          if (closeFailure) throw new Error('测试运行时无法确认关闭');
        },
        async respondApproval() {},
      };
    },
    async resumeSession() { throw new Error('测试不应恢复已有原生会话'); },
    async listCapabilities() {
      return buildDefaultCapabilities({ agentId: 'agy', runtimeKind: 'acp',
        implementation: 'test-dispatch-state', providerLabel: 'Dispatch fixture', supportsResume: false });
    },
  };
  server.on('connection', (socket) => {
    sockets.push(socket);
    socket.on('message', (raw) => received.push(JSON.parse(String(raw)) as Frame));
  });
  let worker: WorkerClient;
  async function start() {
    const prior = received.length;
    worker = new WorkerClient({
      hubWsUrl: `ws://127.0.0.1:${port}`, workerToken: 'dispatch-fixture', nodeKey: 'dispatch-fixture',
      nbotHome: home, authorizedDirs: [workspace], runtimes: [runtime],
    });
    await worker.start();
    const hello = await waitForFrame('worker.hello', () => true, prior);
    return hello.payload;
  }
  async function waitForFrame(type: string, match: (payload: Frame['payload']) => boolean, startAt = 0) {
    return vi.waitFor(() => {
      const frame = received.slice(startAt).find((candidate) => candidate.type === type && match(candidate.payload));
      if (!frame) throw new Error(`等待帧 ${type}: ${JSON.stringify(received.filter((item) => item.type === type))}`);
      return frame;
    }, { timeout: 10_000 });
  }
  function send(type: string, payload: Record<string, unknown>) {
    sockets.at(-1)!.send(JSON.stringify({ type, payload }));
  }
  function run(clientMsgId: string, dispatchSeq: string, receiptStoreId: unknown, stopEpoch = '0', leaseToken = `lease-${clientMsgId}`) {
    send('code.run_turn', {
      sessionId: 'session-1', clientMsgId, dispatchSeq, stopEpoch, receiptStoreId, leaseToken,
      agentId: 'agy', cwd: workspace, runtimeKind: 'acp', workflowSkill: 'none', prompt: clientMsgId,
    });
  }
  async function close() {
    await worker?.stop();
    for (const socket of sockets) socket.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await fs.rm(workspace, { recursive: true, force: true, maxRetries: 5 });
  }
  return { close, start, send, run, received, waitForFrame, sendCalls, home,
    openCalls: () => openCalls, stop: async () => worker.stop() };
}

afterEach(() => vi.unstubAllEnvs());

describe('Worker 派发接收账本与停止门', () => {
  it('旧审批 abort 重放只确认回执，不取消新轮异步启动', async () => {
    const gate = barrier();
    const h = await fixture(gate.promise);
    try {
      const { receiptStoreId } = await h.start();
      h.run('next', '1', receiptStoreId);
      const accepted = await h.waitForFrame('code.queue_ack', (p) => p.clientMsgId === 'next');
      await vi.waitFor(() => expect(h.openCalls()).toBe(1));
      h.send('code.approval_decision', {
        sessionId: 'session-1', workerReqId: 'old-approval', decision: 'abort',
      });
      await h.waitForFrame('code.approval_ack', (p) => p.workerReqId === 'old-approval');
      gate.release();
      const done = await h.waitForFrame('code.stream', (p) => p.clientMsgId === 'next' && p.kind === 'done');
      expect(done.payload.runId).toBe(accepted.payload.runId);
      expect(h.sendCalls).toEqual(['next']);
    } finally {
      gate.release();
      await h.close();
    }
  });

  it('P-02 用新租约查询旧轮，重启后仍回原世代及原 runId 且零重跑', async () => {
    const h = await fixture();
    try {
      const { receiptStoreId } = await h.start();
      expect(receiptStoreId).toEqual(expect.any(String));
      h.run('a', '1', receiptStoreId);
      const a = await h.waitForFrame('code.queue_ack', (p) => p.clientMsgId === 'a');
      await h.waitForFrame('code.stream', (p) => p.clientMsgId === 'a' && p.kind === 'done');
      h.run('b', '2', receiptStoreId);
      await h.waitForFrame('code.stream', (p) => p.clientMsgId === 'b' && p.kind === 'done');
      await h.stop();
      expect((await h.start()).receiptStoreId).toBe(receiptStoreId);

      const probe = { sessionId: 'session-1', clientMsgId: 'a', dispatchSeq: '1', receiptStoreId };
      h.send('code.queue_receipt_probe', { ...probe, leaseToken: 'new-probe' });
      const recovered = await h.waitForFrame('code.queue_ack', (p) => p.leaseToken === 'new-probe');
      expect(recovered.payload).toMatchObject({ ...probe, runId: a.payload.runId, interrupted: true });

      h.run('a', '1', receiptStoreId, '0', 'new-run-lease');
      const duplicate = await h.waitForFrame('code.queue_ack', (p) => p.leaseToken === 'new-run-lease');
      expect(duplicate.payload).toMatchObject({ dispatchSeq: '1', runId: a.payload.runId });
      h.send('code.queue_receipt_probe', { ...probe, dispatchSeq: '2', leaseToken: 'wrong-generation' });
      const conflict = await h.waitForFrame('code.queue_receipt_result', (p) => p.leaseToken === 'wrong-generation');
      expect(conflict.payload).toMatchObject({ found: false, dispatchSeq: '2' });
      h.send('code.queue_receipt_probe', { ...probe, clientMsgId: 'never-seen', leaseToken: 'absent' });
      await h.waitForFrame('code.queue_receipt_result', (p) => p.leaseToken === 'absent');
      expect(h.sendCalls).toEqual(['a', 'b']);
    } finally {
      await h.close();
    }
  });

  it('P-05 停止在 ensure 期间先登记，迟到启动被拦且清理后才回停止确认', async () => {
    const gate = barrier();
    const h = await fixture(gate.promise);
    try {
      const { receiptStoreId } = await h.start();
      h.run('old', '1', receiptStoreId);
      const old = await h.waitForFrame('code.queue_ack', (p) => p.clientMsgId === 'old');
      await vi.waitFor(() => expect(h.openCalls()).toBe(1));
      const stop = { sessionId: 'session-1', stopEpoch: '1', runId: old.payload.runId };
      const ledger = path.join(h.home, 'dispatch-receipts.json');
      const rename = fs.rename.bind(fs);
      const commit = barrier();
      const finishWrite = barrier();
      const spy = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
        await rename(from, to);
        if (to === ledger) {
          commit.release();
          await finishWrite.promise;
        }
      });
      try {
        h.send('code.abort_session', stop);
        // 模拟磁盘替换已提交但持久化调用尚未返回时，旧 ensure 刚好返回。
        await commit.promise;
        expect(await fs.readFile(ledger, 'utf8')).toContain('"stopEpoch":"1"');
        expect(h.received.some((frame) => frame.type === 'code.abort_ack')).toBe(false);
        gate.release();
        await h.waitForFrame('code.stream', (p) => p.kind === 'error' && p.runId === old.payload.runId);
      } finally {
        finishWrite.release();
        spy.mockRestore();
      }
      await h.waitForFrame('code.abort_ack', (p) => p.stopEpoch === '1');
      expect(JSON.parse(await fs.readFile(path.join(h.home, 'dispatch-receipts.json'), 'utf8'))
        .sessions.find((session: { sessionId: string }) => session.sessionId === 'session-1').stopRunId)
        .toBe(old.payload.runId);
      expect(h.sendCalls).toEqual([]);
      const terminal = h.received.findIndex((frame) => frame.type === 'code.stream' &&
        frame.payload.kind === 'error' && frame.payload.runId === old.payload.runId);
      const ack = h.received.findIndex((frame) => frame.type === 'code.abort_ack');
      expect(terminal).toBeGreaterThanOrEqual(0);
      expect(terminal).toBeLessThan(ack);

      h.run('stale', '2', receiptStoreId, '0');
      h.run('next', '3', receiptStoreId, '1');
      h.send('code.abort_session', stop);
      const fresh = await h.waitForFrame('code.queue_ack', (p) => p.clientMsgId === 'next');
      const done = await h.waitForFrame('code.stream', (p) => p.kind === 'done' && p.clientMsgId === 'next');
      expect(done.payload).toMatchObject({ runId: fresh.payload.runId, dispatchSeq: '3' });
      expect(h.sendCalls).toEqual(['next']);

      await h.stop();
      expect((await h.start()).receiptStoreId).toBe(receiptStoreId);
      const afterRestart = h.received.length;
      h.send('code.abort_session', { ...stop, runId: fresh.payload.runId });
      const duplicate = await h.waitForFrame('code.abort_ack', (p) => p.stopEpoch === '1', afterRestart);
      expect(duplicate.payload.runId).toBe(old.payload.runId);
      h.run('after-restart', '4', receiptStoreId, '1');
      await h.waitForFrame('code.stream', (p) => p.kind === 'done' && p.clientMsgId === 'after-restart');
      expect(h.sendCalls).toEqual(['next', 'after-restart']);
    } finally {
      gate.release();
      await h.close();
    }
  });

  it('无法关闭迟到的原生会话时，重启后仍保留停止阻断', async () => {
    const gate = barrier();
    const h = await fixture(gate.promise, true);
    try {
      const { receiptStoreId } = await h.start();
      h.run('old', '1', receiptStoreId);
      const old = await h.waitForFrame('code.queue_ack', (p) => p.clientMsgId === 'old');
      await vi.waitFor(() => expect(h.openCalls()).toBe(1));
      const stop = { sessionId: 'session-1', stopEpoch: '1', runId: old.payload.runId };
      h.send('code.abort_session', stop);
      const ledger = path.join(h.home, 'dispatch-receipts.json');
      await vi.waitFor(async () => expect(await fs.readFile(ledger, 'utf8')).toContain('"stopEpoch":"1"'));
      gate.release();
      await h.waitForFrame('code.stream', (p) => p.kind === 'error' && p.runId === old.payload.runId);
      expect(JSON.parse(await fs.readFile(ledger, 'utf8')).sessions)
        .toContainEqual(expect.objectContaining({ sessionId: 'session-1', cleanupBlocked: { pid: null, registered: false } }));
      await h.stop();
      expect(await h.start()).toMatchObject({ receiptStoreId, blockedSessions: ['session-1'] });
      h.send('code.abort_session', stop);
      h.send('code.queue_receipt_probe', { ...stop, clientMsgId: 'old', dispatchSeq: '1', leaseToken: 'read-after-stop', receiptStoreId });
      await h.waitForFrame('code.queue_ack', (p) => p.leaseToken === 'read-after-stop');
      expect(h.received.some((frame) => frame.type === 'code.abort_ack')).toBe(false);
      expect(await fs.readFile(ledger, 'utf8')).toContain('"stopAckEpoch":"0"');
      expect(h.sendCalls).toEqual([]);
    } finally {
      gate.release();
      await h.close();
    }
  });
});
