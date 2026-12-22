import fs from 'node:fs/promises';
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import { CODE_AGENT_IDS } from '@nbot/shared';
import { WorkerClient } from '../src/client.js';
import { withStateFileLock } from '../src/runtime/stateFileLock.js';
import { DispatchReceiptStore } from '../src/runtime/dispatchReceiptStore.js';
import * as worktreeManager from '../src/runtime/worktreeManager.js';
import { buildDefaultCapabilities, normalizeAgentEvent, type AgentRuntime, type CodingAgentAdapter } from '../src/index.js';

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
  let closeCalls = 0;
  const references: Array<(ref: string) => void> = [];
  const sendCalls: string[] = [];
  const runtime: AgentRuntime = {
    id: 'agy', runtimeKind: 'acp', implementation: 'test-dispatch-state',
    async detect() { return { ready: true }; },
    async openSession(options) {
      openCalls += 1;
      const externalRef = `test-ref-${openCalls}`;
      references.push((ref) => options.onExternalRef?.(ref));
      await openGate;
      return {
        runtimeKind: 'acp', implementation: 'test-dispatch-state',
        externalRef,
        async *send(input) {
          sendCalls.push(input.text);
          yield normalizeAgentEvent({ kind: 'done', content: input.text, runId: 'provider-internal-id' });
        },
        async cancel() {},
        async close() {
          closeCalls += 1;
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
    socket.on('message', (raw) => {
      const frame = JSON.parse(String(raw)) as Frame & { reqId?: string; method?: string; params?: Record<string, unknown> };
      received.push(frame);
      if (frame.type === 'rpc.response' && frame.reqId?.startsWith('fixture-auth-')) return;
      if (frame.type === 'rpc.request' && frame.reqId) {
        socket.send(JSON.stringify({ type: 'rpc.response', reqId: frame.reqId, ok: true,
          data: { authorizedDirs: [workspace], authorizationApplied: true } }));
      }
    });
  });
  let worker: WorkerClient;
  // WS 与接收账本走真实实现，外部 CLI 探测由夹具提供，重连时间无需等待本机 CLI。
  const adapters = Object.fromEntries(CODE_AGENT_IDS.map((id) => [id, {
    id, displayName: id, preferredTransport: 'acp',
    async detect() { return { id, name: id, ready: false, transport: 'acp' }; },
    runTurn() { throw new Error('该场景应使用原生运行时'); },
  } satisfies CodingAgentAdapter]));
  async function start() {
    const prior = received.length;
    worker = new WorkerClient({
      hubWsUrl: `ws://127.0.0.1:${port}`, workerToken: 'dispatch-fixture', nodeKey: 'dispatch-fixture',
      nbotHome: home, authorizedDirs: [workspace], runtimes: [runtime], adapterOverrides: adapters,
    });
    await worker.start();
    const hello = await waitForFrame('worker.hello', () => true, prior);
    sockets.at(-1)!.send(JSON.stringify({ type: 'rpc.request', reqId: `fixture-auth-${prior}`, method: 'projects.sync_dirs',
      params: { authorizedDirs: [workspace], sessionPermissions: {} } }));
    await vi.waitFor(() => expect(received.some((frame) => frame.type === 'rpc.response' &&
      (frame as Frame & { reqId?: string }).reqId === `fixture-auth-${prior}`)).toBe(true), { timeout: 10_000 });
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
  function sendRpc(reqId: string, method: string, params: Record<string, unknown>) {
    sockets.at(-1)!.send(JSON.stringify({ type: 'rpc.request', reqId, method, params }));
  }
  async function waitForRpc(reqId: string) {
    return vi.waitFor(() => {
      const frame = received.find((candidate) => (candidate as Frame & { reqId?: string; method?: string }).reqId === reqId &&
        (candidate as Frame & { method?: string }).method === undefined);
      if (!frame) throw new Error(`等待 RPC 响应 ${reqId}`);
      return frame as unknown as { type: string; reqId: string; ok: boolean; data?: unknown; error?: string };
    }, { timeout: 10_000 });
  }
  function run(clientMsgId: string, dispatchSeq: string, receiptStoreId: unknown, stopEpoch = '0', leaseToken = `lease-${clientMsgId}`) {
    send('code.run_turn', {
      sessionId: 'session-1', clientMsgId, dispatchSeq, stopEpoch, receiptStoreId, leaseToken,
      agentId: 'agy', cwd: workspace, runtimeKind: 'acp', workflowSkill: 'none', prompt: clientMsgId, permissionMode: 'full',
    });
  }
  async function close() {
    await worker?.stop();
    for (const socket of sockets) socket.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await fs.rm(workspace, { recursive: true, force: true, maxRetries: 5 });
  }
  return { close, start, send, sendRpc, waitForRpc, run, received, waitForFrame, sendCalls, home, references,
    openCalls: () => openCalls, closeCalls: () => closeCalls, stop: async () => worker.stop(),
    pathGuard: () => worker.pathGuard };
}

afterEach(() => vi.unstubAllEnvs());

describe('Worker 派发接收账本与停止门', () => {
  it('旧版空锁和半写锁即使超龄也保留，只有识别出持有者才可能自动回收', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'nbot-lock-'));
    const file = path.join(home, 'dispatch-receipts.json');
    const lock = `${file}.lock`;
    const options = { timeoutMs: 150, timeoutMessage: '锁正被占用', isAlive: () => true };
    try {
      for (const raw of ['', '{"pid":']) {
        await fs.writeFile(lock, raw);
        await fs.utimes(lock, new Date(0), new Date(0));
        await expect(withStateFileLock(file, options, async () => 'unexpected'))
          .rejects.toThrow(/确认旧 Worker 已停机.*state|确认旧 Worker 已停机.*dispatch-receipts\.json\.lock/);
        expect(await fs.readFile(lock, 'utf8')).toBe(raw);
      }
      const holder = JSON.stringify({ pid: process.pid + 1, at: 0, token: 'active' });
      await fs.writeFile(lock, holder);
      await expect(withStateFileLock(file, options, async () => 'unreachable')).rejects.toThrow(options.timeoutMessage);
      expect(await fs.readFile(lock, 'utf8')).toBe(holder);
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('锁持有进程异常退出后两个接收账本并发重开，仍只保存一个接收身份和原子文件', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'nbot-receipt-'));
    const file = path.join(home, 'dispatch-receipts.json');
    try {
      const child = spawn(process.execPath, ['-e', `
        const fs = require('node:fs');
        fs.writeFileSync(process.argv[1], JSON.stringify({ pid: process.pid, at: Date.now(), token: 'probe' }), { flag: 'wx' });
        process.exit(42);
      `, `${file}.lock`], { windowsHide: true, stdio: 'ignore' });
      const exit = await new Promise<number | null>((resolve, reject) => { child.once('exit', resolve); child.once('error', reject); });
      expect(exit).toBe(42);
      const first = new DispatchReceiptStore(home, 'test-install');
      const second = new DispatchReceiptStore(home, 'test-install');
      await Promise.all([first.load(), second.load()]);
      expect(first.id).toBe(second.id);
      const input = { sessionId: 'session', dispatchSeq: '1', stopEpoch: '0', clientMsgId: 'one' };
      const results = await Promise.all([first.accept({ ...input, runId: 'first' }, first.id!),
        second.accept({ ...input, runId: 'second' }, second.id!)]);
      expect(results.filter((r) => r?.first)).toHaveLength(1);
      expect(results[0]?.receipt).toEqual(results[1]?.receipt);
      expect(JSON.parse(await fs.readFile(file, 'utf8')).receipts).toEqual([results[0]?.receipt]);
      expect((await fs.readdir(home)).sort()).toEqual(['dispatch-receipts.json', 'dispatch-receipts.json.lock.recovery']);
      if (process.platform !== 'win32') {
        expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
        expect((await fs.stat(home)).mode & 0o777).toBe(0o700);
      }
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('相同 PID 的旧启动身份可回收，活跃硬链接在另一回收者等待时仍受保护', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'nbot-lock-reclaim-'));
    const file = path.join(home, 'state.json');
    const lock = `${file}.lock`;
    const options = { timeoutMs: 1000, timeoutMessage: '锁正被占用', isAlive: (pid: number) => pid === process.pid,
      getStartTime: async () => 'owner-start' };
    const held = barrier();
    let first: Promise<string> | undefined;
    try {
      await fs.writeFile(lock, JSON.stringify({ pid: process.pid, at: 0, startTime: 'old-start', token: 'old' }));
      first = withStateFileLock(file, options, async () => { await held.promise; return 'first'; });
      await vi.waitFor(async () => expect(await fs.readFile(lock, 'utf8')).toContain('owner-start'));
      const owner = await fs.readFile(lock, 'utf8');
      const second = withStateFileLock(file, options, async () => 'second');
      await expect(second).rejects.toThrow(options.timeoutMessage);
      expect(await fs.readFile(lock, 'utf8')).toBe(owner);
      held.release();
      await expect(first).resolves.toBe('first');
      expect(await fs.access(lock).then(() => true, () => false)).toBe(false);
      expect(await fs.access(`${lock}.recovery`).then(() => true, () => false)).toBe(true);
    } finally {
      held.release();
      await first?.catch(() => undefined);
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('同进程回收者持有 SQLite 护栏时，其他连接不能进入独占区', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'nbot-lock-guard-'));
    const file = path.join(home, 'state.json');
    const lock = `${file}.lock`;
    const guardHeld = barrier();
    const release = barrier();
    const contenderReached = barrier();
    const lockOwner = process.pid + 1;
    const options = { timeoutMs: 2500, timeoutMessage: '锁正被占用', isAlive: () => true };
    let identityRead = 0;
    let first: Promise<string> | undefined;
    let second: Promise<string> | undefined;
    let observer: ReturnType<typeof spawn> | undefined;
    try {
      await fs.writeFile(lock, JSON.stringify({ pid: lockOwner, at: 0, startTime: 'previous-start', token: 'old' }));
      first = withStateFileLock(file, { ...options, async getStartTime(pid) {
        if (pid !== lockOwner) return 'current';
        if (++identityRead === 2) {
          guardHeld.release();
          await release.promise;
        }
        return 'reused';
      } }, async () => 'first');
      await guardHeld.promise;
      second = withStateFileLock(file, { ...options, async getStartTime(pid) {
        if (pid === lockOwner) contenderReached.release();
        return pid === lockOwner ? 'reused' : 'current';
      } }, async () => 'second');
      await contenderReached.promise;
      observer = spawn(process.execPath, ['-e', `
        const { DatabaseSync } = require('node:sqlite');
        const db = new DatabaseSync(process.argv[1]);
        try { db.exec('BEGIN EXCLUSIVE'); process.exitCode = 42; }
        catch (error) { process.exitCode = error.errcode === 5 ? 0 : 1; }
        finally { db.close(); }
      `, `${lock}.recovery`], { windowsHide: true, stdio: 'ignore' });
      const exit = await new Promise<number | null>((resolve, reject) => {
        observer!.once('exit', resolve);
        observer!.once('error', reject);
      });
      expect(exit).toBe(0);
      release.release();
      await expect(Promise.all([first, second])).resolves.toEqual(['first', 'second']);
    } finally {
      release.release();
      observer?.kill();
      await Promise.allSettled([first, second]);
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('P-05 接收落盘期间降为只读，之前的准备不能按旧权限启动', async () => {
    const h = await fixture();
    const blocked = barrier();
    const release = barrier();
    try {
      const { receiptStoreId } = await h.start();
      const rename = fs.rename.bind(fs);
      const spy = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
        if (to === path.join(h.home, 'dispatch-receipts.json')) {
          blocked.release();
          await release.promise;
        }
        await rename(from, to);
      });
      try {
        h.run('before-change', '1', receiptStoreId);
        await blocked.promise;
        h.send('code.session_settings', { sessionId: 'session-1', permissionMode: 'readonly' });
        // 后续独立帧回执证明设置已经到达本机。
        h.send('code.approval_decision', { sessionId: 'session-1', workerReqId: 'barrier', decision: 'deny' });
        await h.waitForFrame('code.approval_ack', (p) => p.workerReqId === 'barrier');
      } finally {
        release.release();
        spy.mockRestore();
      }
      const ack = await h.waitForFrame('code.queue_ack', (p) => p.clientMsgId === 'before-change');
      const end = await h.waitForFrame('code.stream', (p) => p.runId === ack.payload.runId && ['done', 'error'].includes(String(p.kind)));
      expect(end.payload.kind).toBe('error');
      expect(h.openCalls()).toBe(0);
        expect(h.sendCalls).toEqual([]);
    } finally {
      release.release();
      await h.close();
    }
  });

  it('接替时丢弃旧准备回调，复用会话时由本轮上报已核实的引用', async () => {
    const gate = barrier();
    const h = await fixture(gate.promise);
    try {
      const { receiptStoreId } = await h.start();
      h.run('old', '1', receiptStoreId);
      await vi.waitFor(() => expect(h.openCalls()).toBe(1));
      h.run('new', '2', receiptStoreId);
      const next = await h.waitForFrame('code.queue_ack', (p) => p.clientMsgId === 'new');
      h.references[0]('retired-ref');
      gate.release();
      await h.waitForFrame('code.stream', (p) => p.runId === next.payload.runId && p.kind === 'done');
      h.run('reuse', '3', receiptStoreId);
      await h.waitForFrame('code.stream', (p) => p.clientMsgId === 'reuse' && p.kind === 'done');
      expect(h.received.filter((frame) => frame.type === 'code.session_ref').map((frame) => frame.payload))
        .toEqual([expect.objectContaining({ clientMsgId: 'new', externalSessionRef: 'test-ref-2', runId: next.payload.runId }),
          expect.objectContaining({ clientMsgId: 'reuse', externalSessionRef: 'test-ref-2' })]);
      expect(h.sendCalls).toEqual(['new', 'reuse']);
    } finally {
      gate.release();
      await h.close();
    }
  });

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
      expect(h.closeCalls()).toBe(1);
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

  it('projects.revoke 先独立回报目录收紧证明，挂起停止清理完成后逐个回精确 stopEpoch ACK', async () => {
    const gate = barrier();
    const h = await fixture(gate.promise);
    try {
      const { receiptStoreId } = await h.start();
      h.run('old', '1', receiptStoreId);
      const old = await h.waitForFrame('code.queue_ack', (p) => p.clientMsgId === 'old');
      await vi.waitFor(() => expect(h.openCalls()).toBe(1));
      const stops = [{ sessionId: 'session-1', stopEpoch: '1', runId: old.payload.runId }];
      h.sendRpc('revoke-1', 'projects.revoke', { projectId: 'proj-1', authorizedDirs: [], stops });
      // 单个停止仍被在途准备阻塞时，目录收紧证明必须先独立返回，且此时尚未确认停止。
      const first = await h.waitForRpc('revoke-1');
      expect(first).toMatchObject({ ok: true, data: {
        projectId: 'proj-1', authorizationApplied: true, directoriesApplied: true,
        stoppedSessionIds: [], authorizedDirs: [],
      } });
      expect(h.received.some((frame) => frame.type === 'code.abort_ack')).toBe(false);
      // 放行在途准备后，后台清理完成才回带精确 stopEpoch/runId 的停止确认。
      gate.release();
      await h.waitForFrame('code.stream', (p) => p.kind === 'error' && p.runId === old.payload.runId);
      const ack = await h.waitForFrame('code.abort_ack', (p) => p.sessionId === 'session-1' && p.stopEpoch === '1');
      expect(ack.payload).toMatchObject({ sessionId: 'session-1', stopEpoch: '1', runId: old.payload.runId, receiptStoreId });
      // 重放同一撤销请求：已确认目标直接回报，不重复清理。
      h.sendRpc('revoke-2', 'projects.revoke', { projectId: 'proj-1', authorizedDirs: [], stops });
      const replay = await h.waitForRpc('revoke-2');
      expect(replay).toMatchObject({ ok: true, data: expect.objectContaining({ stoppedSessionIds: ['session-1'] }) });
      // 被撤项目的迟到派活一律拒绝，不再起跑。
      const before = h.received.length;
      h.send('code.run_turn', { sessionId: 'session-2', projectId: 'proj-1', clientMsgId: 'blocked-project',
        dispatchSeq: '1', stopEpoch: '0', receiptStoreId, leaseToken: 'lease-x', agentId: 'agy', cwd: path.dirname(h.home),
        runtimeKind: 'acp', workflowSkill: 'none', prompt: 'x', permissionMode: 'full' });
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(h.received.slice(before).some((frame) => frame.type === 'code.queue_ack')).toBe(false);
      expect(h.openCalls()).toBe(1);
    } finally {
      gate.release();
      await h.close();
    }
  });
});

describe('R8-ENG-6 隔离清理与授权快照门控', () => {
  it('隔离清理按规范路径剔除授权，旧版本/迟到快照与路径别名不得复装', async () => {
    const h = await fixture();
    let aliasRoot = '';
    const removeSpy = vi.spyOn(worktreeManager, 'removeWorktree').mockResolvedValue({
      ok: true, removed: true, kept: false, reasons: [],
    });
    try {
      await h.start();
      const sessionId = '12345678-1234-4123-8123-1234567890ab';
      const repoDir = path.join(path.dirname(h.home), 'repo');
      await fs.mkdir(repoDir, { recursive: true });
      const realPath = path.join(h.home, 'worktrees', 'repo', sessionId);
      await fs.mkdir(realPath, { recursive: true });
      aliasRoot = path.join(path.dirname(h.home), 'alias-home');
      await fs.symlink(h.home, aliasRoot, process.platform === 'win32' ? 'junction' : 'dir');
      const aliasPath = path.join(aliasRoot, 'worktrees', 'repo', sessionId);
      h.sendRpc('sync-1', 'projects.sync_dirs', {
        authorizedDirs: [repoDir, realPath], sessionPermissions: {},
      });
      expect(await h.waitForRpc('sync-1')).toMatchObject({ ok: true, data: { authorizationApplied: true } });
      expect(h.pathGuard().isPathAuthorized(realPath)).toBe(true);
      const branch = `nbot/${sessionId.slice(0, 8)}`;
      h.sendRpc('remove-1', 'worktree.remove', {
        repoPath: repoDir, worktreePath: aliasPath, branch, sessionId,
        baseRef: 'a'.repeat(40), baseBranch: 'main', authorizationVersion: 7,
      });
      expect(await h.waitForRpc('remove-1')).toMatchObject({ ok: true, data: { removed: true } });
      expect(removeSpy).toHaveBeenCalledTimes(1);
      expect(h.pathGuard().isPathAuthorized(realPath)).toBe(false);
      expect(h.pathGuard().getAuthorizedDirs()).not.toContain(realPath);
      // 清理前计算、低版本到达的旧快照被拒绝，不得复装已清理隔离目录。
      h.sendRpc('sync-2', 'projects.sync_dirs', {
        authorizedDirs: [repoDir, realPath], sessionPermissions: {}, authorizationVersion: 6,
      });
      expect(await h.waitForRpc('sync-2')).toMatchObject({
        ok: true, data: { stale: true, authorizationApplied: false },
      });
      expect(h.pathGuard().isPathAuthorized(realPath)).toBe(false);
      // 无版本旧目录清单（含别名）同样不得复装刚清理的隔离目录。
      h.sendRpc('sync-3', 'projects.sync_dirs', {
        authorizedDirs: [repoDir, realPath, aliasPath], sessionPermissions: {},
      });
      const legacy = await h.waitForRpc('sync-3');
      expect(legacy).toMatchObject({ ok: true, data: { authorizationApplied: true } });
      expect((legacy.data as { authorizedDirs: string[] }).authorizedDirs).not.toContain(realPath);
      expect(h.pathGuard().isPathAuthorized(realPath)).toBe(false);
      expect(h.pathGuard().isPathAuthorized(repoDir)).toBe(true);
    } finally {
      removeSpy.mockRestore();
      if (aliasRoot) await fs.rm(aliasRoot, { recursive: true, force: true }).catch(() => undefined);
      await h.close();
    }
  });

  it('较低授权版本的迟到全量快照被拒绝，新版本快照正常生效', async () => {
    const h = await fixture();
    try {
      await h.start();
      const extra = path.join(path.dirname(h.home), 'extra-project');
      await fs.mkdir(extra, { recursive: true });
      h.sendRpc('v-1', 'projects.sync_dirs', {
        authorizedDirs: [h.home], sessionPermissions: {}, authorizationVersion: 5,
      });
      expect(await h.waitForRpc('v-1')).toMatchObject({ ok: true, data: { authorizationApplied: true } });
      h.sendRpc('v-2', 'projects.sync_dirs', {
        authorizedDirs: [h.home, extra], sessionPermissions: {}, authorizationVersion: 4,
      });
      expect(await h.waitForRpc('v-2')).toMatchObject({
        ok: true, data: { stale: true, authorizationApplied: false },
      });
      expect(h.pathGuard().isPathAuthorized(extra)).toBe(false);
      h.sendRpc('v-3', 'projects.sync_dirs', {
        authorizedDirs: [h.home, extra], sessionPermissions: {}, authorizationVersion: 6,
      });
      expect(await h.waitForRpc('v-3')).toMatchObject({ ok: true, data: { authorizationApplied: true } });
      expect(h.pathGuard().isPathAuthorized(extra)).toBe(true);
    } finally {
      await h.close();
    }
  });

  it('无主准备目录回收需严格准备身份与受管根，未知目录只保留待人工处理', async () => {
    const h = await fixture();
    const removeSpy = vi.spyOn(worktreeManager, 'removeWorktree').mockResolvedValue({
      ok: true, removed: true, kept: false, reasons: [],
    });
    try {
      await h.start();
      const sessionId = '87654321-4321-4321-8321-ba0987654321';
      const repo = path.join(h.home, 'repo');
      const gitDir = path.join(repo, '.git', 'worktrees', sessionId);
      const wtPath = path.join(h.home, 'worktrees', 'repo', sessionId);
      await fs.mkdir(wtPath, { recursive: true });
      await fs.mkdir(gitDir, { recursive: true });
      await fs.writeFile(path.join(wtPath, '.git'), `gitdir: ${gitDir}\n`);
      const baseRef = 'b'.repeat(40);
      await fs.writeFile(path.join(gitDir, 'nbot-preparation.json'),
        JSON.stringify({ sessionId, baseRef, baseBranch: 'main' }));
      const branch = `nbot/${sessionId.slice(0, 8)}`;
      h.sendRpc('prep-sync', 'projects.sync_dirs', {
        authorizedDirs: [repo], sessionPermissions: {},
      });
      expect(await h.waitForRpc('prep-sync')).toMatchObject({ ok: true, data: { authorizationApplied: true } });
      expect(h.pathGuard().isPathAuthorized(wtPath)).toBe(false);
      h.sendRpc('prep-1', 'worktree.remove', {
        repoPath: repo, worktreePath: wtPath, branch, sessionId, baseRef, baseBranch: 'main', preparedOnly: true,
      });
      expect(await h.waitForRpc('prep-1')).toMatchObject({ ok: true, data: { removed: true } });
      expect(removeSpy).toHaveBeenCalledWith(expect.objectContaining({ preparedOnly: true }));
      const unknownSession = '99999999-9999-4999-8999-999999999999';
      const unknownPath = path.join(h.home, 'worktrees', 'repo', unknownSession);
      await fs.mkdir(unknownPath, { recursive: true });
      await fs.writeFile(path.join(unknownPath, 'user-file.txt'), 'keep');
      h.sendRpc('prep-2', 'worktree.remove', {
        repoPath: repo, worktreePath: unknownPath, branch: `nbot/${unknownSession.slice(0, 8)}`,
        sessionId: unknownSession, baseRef, baseBranch: 'main', preparedOnly: true,
      });
      const kept = await h.waitForRpc('prep-2');
      expect(kept).toMatchObject({ ok: true, data: { removed: false, kept: true } });
      expect((kept.data as { reasons: string[] }).reasons.join('')).toContain('身份未知');
      expect(removeSpy).toHaveBeenCalledTimes(1);
      expect(await fs.readFile(path.join(unknownPath, 'user-file.txt'), 'utf8')).toBe('keep');
    } finally {
      removeSpy.mockRestore();
      await h.close();
    }
  });
});
