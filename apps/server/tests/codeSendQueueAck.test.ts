import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CODE_AGENT_IDS } from '@nbot/shared';
import {
  buildDefaultCapabilities,
  createWorkerRuntime,
  normalizeAgentEvent,
  type AgentEvent,
  type AgentRuntime,
  type AgentSession,
  type CodingAgentAdapter,
  type SessionOptions,
  type TurnInput,
} from '@nbot/worker';
import type WebSocket from 'ws';
import { createApp } from '../src/app.js';
import { dispatchDatabaseUrl } from './dispatchDatabase.js';

function barrier() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

async function waitFor<T>(
  fn: () => Promise<T | null | undefined>,
  timeoutMs = 10000
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 60));
  }
  throw new Error('等待条件超时');
}

describe('M1 S14 发送队列 Worker 回执', () => {
  let tmpBase: string;
  beforeEach(() => {
    tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'nbot-m1s14-'));
    vi.stubEnv('NBOT_HOME', path.join(tmpBase, 'home'));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(tmpBase, { recursive: true, force: true, maxRetries: 5 });
  });
  it.each(['queue', 'stop', 'revoke', 'replay-revoke', 'replay-downgrade'] as const)('真实 Worker 确认队首送达并核对准备期停止或授权变化（%s）', async (scenario) => {
    expect(process.env.NBOT_HOME).toBe(path.join(tmpBase, 'home'));
    const demoRepo = path.join(tmpBase, 'demo-repo');
    const executionMarker = path.join(demoRepo, 'executed');
    fs.mkdirSync(demoRepo, { recursive: true });
    const workerToken = randomUUID();

    const capabilities = buildDefaultCapabilities({
      agentId: 'codex',
      runtimeKind: 'codex-app-server',
      implementation: 'mock-m1s14',
      providerLabel: 'Codex',
      models: [{ id: 'mock-model', name: 'Mock Model' }],
      supportsResume: true,
    });

    const preparation = barrier();
    const registering = barrier();
    const replay = barrier();
    let openCalls = 0;
    let executions = 0;
    let closed = 0;
    const mockSession = (ref: string): AgentSession => ({
      externalRef: ref,
      runtimeKind: 'codex-app-server',
      implementation: 'mock-m1s14',
      async *send(_input: TurnInput): AsyncIterable<AgentEvent> {
        executions++;
        fs.writeFileSync(executionMarker, 'started');
        yield normalizeAgentEvent({ kind: 'text', content: '开始' });
        yield normalizeAgentEvent({ kind: 'done', content: '完成' });
      },
      async respondApproval() {},
      async respondQuestion() {},
      async cancel() {},
      async close() { closed++; },
      async listCapabilities() {
        return capabilities;
      },
    });

    const mockRuntime: AgentRuntime = {
      id: 'codex',
      runtimeKind: 'codex-app-server',
      implementation: 'mock-m1s14',
      async detect() {
        return { ready: true, version: 'mock-1' };
      },
      async openSession(_options: SessionOptions) {
        openCalls++;
        if (scenario !== 'queue') await preparation.promise;
        return mockSession('thread-m1s14');
      },
      async resumeSession(ref: string) {
        return mockSession(ref);
      },
      async listCapabilities() {
        return capabilities;
      },
    };

    const bundle = await createApp({
      databaseUrl: await dispatchDatabaseUrl(),
      logger: false,
      masterKey: randomUUID(),
      jwtSecret: randomUUID(),
      workerToken,
    });
    let workerRuntime: ReturnType<typeof createWorkerRuntime> | null = null;
    const adapters = Object.fromEntries(CODE_AGENT_IDS.map((id) => [id, {
      id, displayName: id, preferredTransport: 'acp',
      async detect() { return { id, name: id, ready: false, transport: 'acp' }; },
      runTurn() { throw new Error('该场景应使用原生运行时'); },
    } satisfies CodingAgentAdapter]));

    try {
      const ownerRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/auth/setup-owner',
        payload: {
          username: 'owner_m1s14',
          displayName: '主人',
          password: `Abc-${randomUUID()}`,
        },
      });
      const auth = {
        authorization: `Bearer ${ownerRes.json().data.accessToken as string}`,
      };
      const addr = await bundle.app.listen({ host: '127.0.0.1', port: 0 });
      const wsBase = addr.replace(/^http/, 'ws');
      workerRuntime = createWorkerRuntime({
        hubWsUrl: `${wsBase}/ws/worker`,
        workerToken,
        nodeKey: 'primary-pc',
        authorizedDirs: [demoRepo],
        runtimes: [mockRuntime],
        adapterOverrides: adapters,
        reconnectBaseDelayMs: 25,
      });
      await workerRuntime.start();
      const registered = await waitFor(async () => bundle.workerHub.isRunDispatchReady()
        ? bundle.workerHub.captureCodeDispatchConnection() : null);
      const projectRes = await bundle.app.inject({ method: 'POST', url: '/api/v1/code/projects',
        headers: auth, payload: { name: 'demo', absPath: demoRepo } });
      expect(projectRes.statusCode).toBe(201);
      expect(projectRes.json().data.workerNodeId).toBe(registered.nodeId);
      const projectId = projectRes.json().data.id as string;

      const sessionRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/code/sessions',
        headers: auth,
        payload: { projectId, agentId: 'codex', permissionMode: scenario === 'replay-downgrade' ? 'full' : 'approval' },
      });
      expect(sessionRes.statusCode).toBe(201);
      const sessionId = sessionRes.json().data.id as string;
      const clientMsgId = 'm1s14-queue-1';

      const queueRes = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/sessions/${sessionId}/send-queue`,
        headers: auth,
        payload: {
          content: '排队发送',
          clientMsgId,
          workflowSkill: 'auto',
        },
      });
      expect(queueRes.statusCode).toBe(201);

      // B2-5：空闲会话入队后由 Hub 自动派发，不再依赖前端再调 /messages
      const row = await waitFor(async () => {
        const rows = await bundle.dbContext.query<{
          status: string;
          run_id: string | null;
          worker_ack_at: Date | string | null;
          attempts: number;
        }>(
          `SELECT status, run_id, worker_ack_at, attempts
             FROM code_send_queue
            WHERE code_session_id = $1 AND client_msg_id = $2`,
          [sessionId, clientMsgId]
        );
        return rows[0]?.status === 'sent' ? rows[0] : null;
      });
      expect(row.run_id).toBeTruthy();
      expect(row.worker_ack_at).toBeTruthy();
      expect(Number(row.attempts)).toBeGreaterThanOrEqual(1);
      if (scenario === 'queue') {
        await waitFor(async () => executions === 1 ? true : null);
        return;
      }

      await waitFor(async () => openCalls === 1 ? true : null);
      const workerRpc = vi.spyOn(bundle.workerHub, 'callWorkerRpc');
      const isReplay = scenario === 'replay-revoke' || scenario === 'replay-downgrade';
      if (isReplay) {
        const query = bundle.dbContext.query.bind(bundle.dbContext);
        vi.spyOn(bundle.dbContext, 'query').mockImplementation(async (sql, params) => {
          if (sql.includes('s.active_dispatch_client_msg_id IS NULL') && sql.includes('s.archived_at IS NULL')) {
            registering.release();
            await replay.promise;
          }
          return query(sql, params);
        });
        (registered.identity as WebSocket).terminate();
        await registering.promise;
        expect(bundle.workerHub.captureCodeDispatchConnection()).toBeNull();
        expect(bundle.workerHub.getActiveNodeId()).toBe(registered.nodeId);
      }

      if (scenario === 'stop') {
        const stopped = await bundle.app.inject({ method: 'POST', url: `/api/v1/code/sessions/${sessionId}/abort`, headers: auth });
        expect(stopped.statusCode).toBe(200);
        const readStop = () => bundle.dbContext.query(`SELECT dispatch_stop_epoch::text AS stop,
          COALESCE(dispatch_stop_ack_epoch, 0)::text AS ack, dispatch_stop_run_id AS target FROM code_sessions WHERE id=$1`, [sessionId]);
        expect(await readStop()).toEqual([{ stop: '1', ack: '0', target: row.run_id }]);
        preparation.release();
        await vi.waitFor(async () => expect(await readStop()).toEqual([{ stop: '1', ack: '1', target: null }]), { timeout: 5000 });
        expect(await bundle.dbContext.query(`SELECT status FROM code_turn_runs WHERE code_session_id=$1 AND run_id=$2`, [sessionId, row.run_id]))
          .toEqual([{ status: 'aborted' }]);
      } else {
        const downgrade = scenario === 'replay-downgrade';
        const changed = downgrade
          ? await bundle.app.inject({ method: 'PATCH', url: `/api/v1/code/sessions/${sessionId}/settings`, headers: auth, payload: { permissionMode: 'readonly' } })
          : await bundle.app.inject({ method: 'DELETE', url: `/api/v1/code/projects/${projectId}`, headers: auth });
        expect(changed.statusCode).toBe(200);
        if (downgrade) expect(changed.json().data.permissionMode).toBe('readonly');
        else expect(await bundle.dbContext.query('SELECT id FROM code_sessions WHERE id=$1', [sessionId])).toEqual([]);

        const sync = workerRpc.mock.calls.findIndex(([method]) => method === 'projects.sync_dirs');
        expect(sync).toBeGreaterThanOrEqual(0);
        const confirmation = await workerRpc.mock.results[sync].value;
        expect(confirmation).toMatchObject({ authorizationApplied: true, authorizedDirs: downgrade ? [demoRepo] : [] });
        preparation.release();
        await waitFor(async () => closed === 1 ? true : null);
        replay.release();
        await waitFor(async () => bundle.workerHub.isRunDispatchReady() ? true : null);
      }
      expect(closed).toBe(1);
      expect(executions).toBe(0);
      expect(fs.existsSync(executionMarker)).toBe(false);
    } finally {
      preparation.release();
      replay.release();
      vi.restoreAllMocks();
      await workerRuntime?.stop();
      await bundle.close();
    }
  });
});
