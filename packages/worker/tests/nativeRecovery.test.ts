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

interface RecoveryState {
  resumeCalls: number;
  sendCalls: number;
  closeCalls: number;
  account: string | null;
  delayMs: number;
  resumeGate?: Promise<void>;
}

function buildRecoveryRuntime(state: RecoveryState): AgentRuntime {
  return {
    id: 'agy',
    runtimeKind: 'acp',
    implementation: 'mock-recovery',
    async detect() {
      return { ready: true, version: 'mock-recovery' };
    },
    async openSession() {
      throw new Error('恢复流程不应新建会话');
    },
    async resumeSession(ref) {
      state.resumeCalls += 1;
      await state.resumeGate;
      if (state.delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, state.delayMs));
      }
      return {
        externalRef: ref,
        runtimeKind: 'acp',
        implementation: 'mock-recovery',
        async *send() {
          state.sendCalls += 1;
          yield normalizeAgentEvent({ kind: 'done', content: '不应执行' });
        },
        async respondApproval() {},
        async respondQuestion() {},
        async cancel() {},
        async close() {
          state.closeCalls += 1;
        },
      };
    },
    async getAccountFingerprint() {
      return state.account ? { fingerprint: state.account } : null;
    },
    async listCapabilities() {
      return buildDefaultCapabilities({
        agentId: 'agy',
        runtimeKind: 'acp',
        implementation: 'mock-recovery',
        providerLabel: 'Mock Recovery',
        supportsResume: true,
      });
    },
  };
}

async function startHarness(input: {
  account?: string | null;
  delayMs?: number;
  recoveryTimeoutMs?: number;
  resumeGate?: Promise<void>;
}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nbot-recovery-'));
  const previousNbotHome = process.env.NBOT_HOME;
  process.env.NBOT_HOME = path.join(tmpDir, 'home');
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  const connections: WebSocket[] = [];
  const responses: Array<{ reqId: string; ok: boolean; data?: unknown; error?: string }> = [];
  const state: RecoveryState = {
    resumeCalls: 0,
    sendCalls: 0,
    closeCalls: 0,
    account: input.account === undefined ? 'hash-a' : input.account,
    delayMs: input.delayMs ?? 0,
    resumeGate: input.resumeGate,
  };
  const worktreePath = path.join(process.env.NBOT_HOME, 'worktrees', 'session-1');
  fs.mkdirSync(worktreePath, { recursive: true });
  const hello = { count: 0 };
  wss.on('connection', (socket) => {
    connections.push(socket);
    socket.on('message', (raw) => {
      try {
        const msg = JSON.parse(String(raw)) as {
          type?: string;
          reqId?: string;
          ok?: boolean;
          data?: unknown;
          error?: string;
        };
        if (msg.type === 'worker.hello') hello.count += 1;
        if (msg.type === 'rpc.response' && msg.reqId) {
          responses.push({
            reqId: msg.reqId,
            ok: msg.ok === true,
            data: msg.data,
            error: msg.error,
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
    workerToken: 'recovery-test-token',
    nodeKey: 'recovery-test-worker',
    authorizedDirs: [tmpDir],
    heartbeatIntervalMs: 60_000,
    reconnectBaseDelayMs: 20,
    recoveryTimeoutMs: input.recoveryTimeoutMs ?? 90_000,
    runtimes: [buildRecoveryRuntime(state)],
  });
  await runtime.start();
  await waitFor(() => connections.length === 1, 'Worker 首次连接');
  await waitFor(() => hello.count > 0, 'Worker hello');

  const sendRecovery = (params: Record<string, unknown> = {}) => {
    connections[0]!.send(
      JSON.stringify({
        type: 'rpc.request',
        reqId: 'recovery-1',
        method: 'code.recovery.resume',
        params: {
          sessionId: 'session-1',
          agentId: 'agy',
          runtimeKind: 'acp',
          cwd: tmpDir,
          permissionMode: 'full',
          externalRef: 'ref-1',
          expectedAccountHash: 'hash-a',
          ...params,
        },
      })
    );
  };
  const requestRemoval = (reqId: string) => {
    connections[0]!.send(JSON.stringify({
      type: 'rpc.request',
      reqId,
      method: 'worktree.remove',
      params: {
        repoPath: tmpDir,
        worktreePath,
        branch: 'nbot/session-',
        sessionId: 'session-1',
      },
    }));
  };
  const close = async () => {
    await runtime.stop();
    for (const socket of connections) socket.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    if (previousNbotHome === undefined) delete process.env.NBOT_HOME;
    else process.env.NBOT_HOME = previousNbotHome;
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5 });
  };
  return { state, responses, sendRecovery, requestRemoval, worktreePath, close };
}

describe('B2-4 S3 原生会话恢复超时与不重放', () => {
  it('R8 恢复超时后拒绝清理，直到迟到的原生启动与回收完成', async () => {
    let releaseResume!: () => void;
    const resumeGate = new Promise<void>((resolve) => { releaseResume = resolve; });
    const harness = await startHarness({ recoveryTimeoutMs: 40, resumeGate });
    try {
      harness.sendRecovery({ cwd: harness.worktreePath });
      await waitFor(() => harness.responses.some(({ reqId }) => reqId === 'recovery-1'), '恢复超时');
      expect(harness.responses[0]).toMatchObject({
        data: { status: 'failed', reason: expect.stringContaining('恢复超时') },
      });
      expect(harness.state.resumeCalls).toBe(1);
      harness.requestRemoval('remove-busy');
      await waitFor(() => harness.responses.some(({ reqId }) => reqId === 'remove-busy'), '目录占用响应');
      expect(harness.responses.find(({ reqId }) => reqId === 'remove-busy')).toMatchObject({
        ok: false,
        error: expect.stringContaining('隔离目录仍有本机任务运行或排队'),
      });

      releaseResume();
      await waitFor(() => harness.state.closeCalls > 0, '回收迟到会话');
      harness.requestRemoval('remove-released');
      await waitFor(() => harness.responses.some(({ reqId }) => reqId === 'remove-released'), '目录占用释放');
      expect(harness.responses.find(({ reqId }) => reqId === 'remove-released')).toMatchObject({
        ok: true,
        data: { removed: false, kept: true },
      });
    } finally {
      releaseResume();
      await harness.close();
    }
  });

  it('resume 超时返回 failed，迟到会话被回收且不执行任何轮次', async () => {
    const harness = await startHarness({ delayMs: 120, recoveryTimeoutMs: 40 });
    try {
      harness.sendRecovery();
      await waitFor(
        () => harness.responses.length > 0,
        '收到恢复 RPC 响应'
      );
      expect(harness.responses[0]).toMatchObject({
        reqId: 'recovery-1',
        ok: true,
        data: { status: 'failed' },
      });
      expect(
        String((harness.responses[0].data as { reason?: string }).reason)
      ).toContain('恢复超时');
      await waitFor(
        () => harness.state.closeCalls > 0,
        '超时后迟到会话被回收',
        3000
      );
      expect(harness.state.sendCalls).toBe(0);
    } finally {
      await harness.close();
    }
  });

  it('恢复成功只 resume，不发送上一轮、不重放工具', async () => {
    const harness = await startHarness({});
    try {
      harness.sendRecovery();
      await waitFor(
        () => harness.responses.length > 0,
        '收到恢复 RPC 响应'
      );
      expect(harness.responses[0]).toMatchObject({
        ok: true,
        data: { status: 'recovered', accountHash: 'hash-a' },
      });
      expect(harness.state.resumeCalls).toBe(1);
      expect(harness.state.sendCalls).toBe(0);
    } finally {
      await harness.close();
    }
  });

  it('账号指纹不一致或无法获取时阻断恢复', async () => {
    const mismatch = await startHarness({ account: 'hash-b' });
    try {
      mismatch.sendRecovery({ expectedAccountHash: 'hash-a' });
      await waitFor(
        () => mismatch.responses.length > 0,
        '收到不一致响应'
      );
      expect(mismatch.responses[0]).toMatchObject({
        ok: true,
        data: { status: 'blocked' },
      });
      expect(mismatch.state.resumeCalls).toBe(0);
    } finally {
      await mismatch.close();
    }

    const unknown = await startHarness({ account: null });
    try {
      unknown.sendRecovery({ expectedAccountHash: 'hash-a' });
      await waitFor(
        () => unknown.responses.length > 0,
        '收到无法校验响应'
      );
      expect(unknown.responses[0]).toMatchObject({
        ok: true,
        data: { status: 'blocked' },
      });
      expect(unknown.state.resumeCalls).toBe(0);
    } finally {
      await unknown.close();
    }
  });

  it('缺少原始账号指纹或恢复目录未授权时阻断恢复', async () => {
    const missing = await startHarness({});
    try {
      missing.sendRecovery({ expectedAccountHash: null });
      await waitFor(
        () => missing.responses.length > 0,
        '收到缺少原始指纹响应'
      );
      expect(missing.responses[0]).toMatchObject({
        ok: true,
        data: { status: 'blocked' },
      });
      expect(missing.state.resumeCalls).toBe(0);
    } finally {
      await missing.close();
    }

    const outside = await startHarness({});
    try {
      outside.sendRecovery({
        cwd: path.join(os.tmpdir(), 'nbot-r1-not-authorized-dir'),
      });
      await waitFor(
        () => outside.responses.length > 0,
        '收到未授权目录响应'
      );
      expect(outside.responses[0]).toMatchObject({
        ok: true,
        data: { status: 'failed' },
      });
      expect(
        String((outside.responses[0].data as { reason?: string }).reason)
      ).toContain('已授权');
      expect(outside.state.resumeCalls).toBe(0);
    } finally {
      await outside.close();
    }
  });
});
