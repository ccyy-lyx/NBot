/**
 * R1 真实 WebSocket 拼接：Worker 断线 → 重连 → 先恢复门禁对账，再派发队列。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildDefaultCapabilities,
  createWorkerRuntime,
  normalizeAgentEvent,
  type AgentEvent,
  type AgentRuntime,
  type AgentSession,
  type SessionOptions,
  type TurnInput,
} from '@nbot/worker';
import { createApp } from '../src/app.js';

async function waitFor<T>(
  fn: () => Promise<T | null | undefined>,
  timeoutMs = 10000
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error('等待条件超时');
}

describe('R1 Worker 重连恢复优先于队列派发（真实 WS + PGlite）', () => {
  it('恢复 RPC 未完成前不派发队列，完成后才执行', async () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'nbot-r1-ws-'));
    const demoRepo = path.join(tmpBase, 'demo-repo');
    const nbotHome = path.join(tmpBase, 'home');
    fs.mkdirSync(demoRepo, { recursive: true });
    const capabilities = buildDefaultCapabilities({
      agentId: 'codex',
      runtimeKind: 'codex-app-server',
      implementation: 'mock-r1-ws',
      providerLabel: 'Codex',
      models: [{ id: 'mock-model', name: 'Mock Model' }],
      supportsResume: true,
    });
    const state = {
      resumeStarted: 0,
      started: 0,
      releaseResume: null as (() => void) | null,
    };
    const resumeGate = new Promise<void>((resolve) => {
      state.releaseResume = resolve;
    });

    const mockSession = (ref: string): AgentSession => ({
      externalRef: ref,
      runtimeKind: 'codex-app-server',
      implementation: 'mock-r1-ws',
      processId: null,
      async *send(_input: TurnInput): AsyncIterable<AgentEvent> {
        state.started += 1;
        yield normalizeAgentEvent({ kind: 'text', content: '重连后开始执行' });
        yield normalizeAgentEvent({ kind: 'done', content: '重连后完成' });
      },
      async respondApproval() {},
      async respondQuestion() {},
      async cancel() {},
      async close() {},
      async listCapabilities() {
        return capabilities;
      },
    });

    const mockRuntime: AgentRuntime = {
      id: 'codex',
      runtimeKind: 'codex-app-server',
      implementation: 'mock-r1-ws',
      async detect() {
        return { ready: true, version: 'mock-1' };
      },
      async openSession(_options: SessionOptions) {
        return mockSession('thread-r1-ws');
      },
      async resumeSession(ref: string) {
        state.resumeStarted += 1;
        await resumeGate;
        return mockSession(ref);
      },
      async getAccountFingerprint() {
        return { fingerprint: 'hash-a', label: 'mock' };
      },
      async listCapabilities() {
        return capabilities;
      },
    };

    const bundle = await createApp({
      databaseUrl: 'pglite://memory',
      logger: false,
      masterKey: 'nbot-r1-ws-master-key-32bytes!!',
      jwtSecret: 'nbot-r1-ws-jwt-secret-32bytes!!',
      workerToken: 'nbot-r1-ws-worker-token-2026!',
      workerGraceMs: 60,
    });
    let workerRuntime: ReturnType<typeof createWorkerRuntime> | null = null;
    try {
      const ownerRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/auth/setup-owner',
        payload: {
          username: `owner_r1_ws_${Math.random().toString(36).slice(2, 8)}`,
          displayName: '主人',
          password: 'Password#2026',
        },
      });
      const auth = {
        authorization: `Bearer ${ownerRes.json().data.accessToken as string}`,
      };
      const addr = await bundle.app.listen({ host: '127.0.0.1', port: 0 });
      const wsBase = addr.replace(/^http/, 'ws');
      workerRuntime = createWorkerRuntime({
        hubWsUrl: `${wsBase}/ws/worker`,
        workerToken: 'nbot-r1-ws-worker-token-2026!',
        nodeKey: 'primary-pc',
        nbotHome,
        authorizedDirs: [demoRepo],
        reconnectBaseDelayMs: 300,
        runtimes: [mockRuntime],
      });
      await workerRuntime.start();
      await waitFor(async () => {
        const res = await bundle.app.inject({
          method: 'GET',
          url: '/api/v1/code/status',
          headers: auth,
        });
        return res.json().data.online ? true : null;
      });

      const projectRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/code/projects',
        headers: auth,
        payload: { name: 'demo', absPath: demoRepo },
      });
      const projectId = projectRes.json().data.id as string;
      const sessionRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/code/sessions',
        headers: auth,
        payload: {
          projectId,
          agentId: 'codex',
          permissionMode: 'approval',
        },
      });
      const sessionId = sessionRes.json().data.id as string;
      // 模拟断线前仍在跑的原生轮次与排队消息
      await bundle.dbContext.query(
        `UPDATE code_sessions
            SET status = 'running', active_run_id = 'run-old',
                external_session_ref = 'thread-r1-ws',
                recovery_status = 'none', recovery_account_hash = 'hash-a'
          WHERE id = $1`,
        [sessionId]
      );
      await bundle.dbContext.query(
        `INSERT INTO code_send_queue
           (code_session_id, client_msg_id, content, workflow_skill, position)
         VALUES ($1, 'r1-ws-queue-1', '重连后应执行的排队任务', 'auto', 1)`,
        [sessionId]
      );

      workerRuntime.client.simulateUnexpectedDisconnectForTest();
      await waitFor(async () => {
        const rows = await bundle.dbContext.query<{
          status: string;
          recovery_status: string;
        }>(
          `SELECT status, recovery_status FROM code_sessions WHERE id = $1`,
          [sessionId]
        );
        return rows[0]?.recovery_status === 'pending' ? rows[0] : null;
      });

      // 等待 Worker 自动重连并开始恢复；恢复未放行前不得派发
      await waitFor(async () => {
        const res = await bundle.app.inject({
          method: 'GET',
          url: '/api/v1/code/status',
          headers: auth,
        });
        return res.json().data.online ? true : null;
      }, 15000);
      const afterReconnect = await bundle.dbContext.query<{
        status: string;
        recovery_status: string;
        recovery_error: string | null;
      }>(
        `SELECT status, recovery_status, recovery_error
           FROM code_sessions WHERE id = $1`,
        [sessionId]
      );
      expect(afterReconnect[0]).toMatchObject({
        status: 'interrupted_offline',
      });
      expect(['pending', 'recovering']).toContain(
        afterReconnect[0].recovery_status
      );
      await waitFor(
        async () => (state.resumeStarted > 0 ? true : null),
        15000
      );
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(state.started).toBe(0);
      const queueWhileRecovering = await bundle.dbContext.query<{
        status: string;
      }>(
        `SELECT status FROM code_send_queue
          WHERE code_session_id = $1 AND client_msg_id = 'r1-ws-queue-1'`,
        [sessionId]
      );
      expect(queueWhileRecovering[0].status).toBe('queued');

      state.releaseResume?.();
      await waitFor(async () => (state.started > 0 ? true : null), 15000);
      const recovered = await bundle.dbContext.query<{
        recovery_status: string;
      }>(`SELECT recovery_status FROM code_sessions WHERE id = $1`, [
        sessionId,
      ]);
      expect(recovered[0].recovery_status).toBe('recovered');
      const queueAfter = await bundle.dbContext.query<{ status: string }>(
        `SELECT status FROM code_send_queue
          WHERE code_session_id = $1 AND client_msg_id = 'r1-ws-queue-1'`,
        [sessionId]
      );
      expect(['sending', 'sent']).toContain(queueAfter[0].status);
    } finally {
      await workerRuntime?.stop();
      await bundle.close();
      fs.rmSync(tmpBase, { recursive: true, force: true, maxRetries: 5 });
    }
  }, 60000);
});
