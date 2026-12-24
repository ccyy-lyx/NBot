import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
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
import { listProjectRevocations, recordProjectRevocation } from '../src/services/codeProjectRevocations.js';
import { createSessionWorktree } from '../src/services/codeWorktree.js';
import * as dispatchState from '../src/services/codeDispatchState.js';
import * as worktreeManager from '../../../packages/worker/src/runtime/worktreeManager.js';
import * as llmClient from '../src/services/llmClient.js';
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
  it.each(['queue', 'stop', 'revoke', 'replay-revoke', 'replay-revoke-disconnected', 'replay-downgrade',
    'online-isolation', 'offline-recovery-stop', 'legacy-queue', 'revoke-alias', 'retain-alias', 'retain-local-read',
    'permission-race', 'slow-worktree-revocation', 'grant-retry', 'lost-worktree-reply', 'worktree-disconnect',
    'revocation-batches'] as const)('真实 Worker 核对队首、停止与授权交错（%s）', async (scenario) => {
    expect(process.env.NBOT_HOME).toBe(path.join(tmpBase, 'home'));
    const demoRepo = path.join(tmpBase, 'demo-repo');
    const readOnlyDir = path.join(tmpBase, 'read-only');
    const readOnlyFile = path.join(readOnlyDir, 'notes.txt');
    const executionMarker = path.join(demoRepo, 'executed');
    const projectFile = path.join(demoRepo, 'project.txt');
    const aliasScenarios = ['revoke-alias', 'retain-alias', 'retain-local-read'];
    const projectPath = aliasScenarios.includes(scenario) ? path.join(tmpBase, 'project-link') : demoRepo;
    fs.mkdirSync(demoRepo, { recursive: true });
    fs.mkdirSync(readOnlyDir, { recursive: true });
    if (projectPath !== demoRepo) fs.symlinkSync(demoRepo, projectPath, process.platform === 'win32' ? 'junction' : 'dir');
    fs.writeFileSync(readOnlyFile, 'fixture read-only notes');
    fs.writeFileSync(projectFile, 'fixture project notes');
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
    const control = barrier();
    let openCalls = 0;
    const openedDirectories: string[] = [];
    let executions = 0;
    let closed = 0;
    let resumes = 0;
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
      async openSession(options: SessionOptions) {
        openCalls++;
        openedDirectories.push(options.cwd);
        if (!['queue', 'legacy-queue'].includes(scenario)) await preparation.promise;
        return mockSession('thread-m1s14');
      },
      async resumeSession(ref: string) {
        resumes++;
        return mockSession(ref);
      },
      async getAccountFingerprint() { return { fingerprint: 'fixture-account' }; },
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
        authorizedDirs: [],
        readOnlyDirs: scenario === 'retain-local-read' ? [readOnlyDir, demoRepo] : [readOnlyDir],
        runtimes: [mockRuntime],
        adapterOverrides: adapters,
        reconnectBaseDelayMs: 25,
      });
      await workerRuntime.start();
      const registered = await waitFor(async () => bundle.workerHub.isRunDispatchReady()
        ? bundle.workerHub.captureCodeDispatchConnection() : null);
      let readInChat: (() => Promise<void>) | undefined;
      if (scenario === 'revoke') {
        const modelName = 'fixture-model';
        const provider = await bundle.app.inject({ method: 'POST', url: '/api/v1/settings/providers', headers: auth,
          payload: { name: 'fixture', kind: 'openai_compat', baseUrl: 'https://fixture.example.invalid',
            apiKey: randomUUID(), models: [modelName] } });
        expect(provider.statusCode).toBe(201);
        const conversation = await bundle.app.inject({ method: 'POST', url: '/api/v1/conversations', headers: auth,
          payload: { kind: 'dm', title: 'fixture', providerId: provider.json().data.id, modelName } });
        expect(conversation.statusCode).toBe(201);
        const conversationId = conversation.json().data.id as string;
        const model = vi.spyOn(llmClient, 'streamLlmReply').mockResolvedValue({ text: 'fixture reply', aborted: false, usage: null, toolCalls: [] });
        readInChat = async () => {
          const next = model.mock.calls.length + 1;
          const response = await bundle.app.inject({ method: 'POST', url: `/api/v1/conversations/${conversationId}/messages`, headers: auth,
            payload: { content: `/read ${readOnlyFile}`, clientMsgId: randomUUID() } });
          expect(response.statusCode).toBe(201);
          await vi.waitFor(() => expect(model.mock.calls[next - 1]?.[0].messages).toContainEqual(
            expect.objectContaining({ role: 'system', content: expect.stringContaining('fixture read-only notes') })));
          await vi.waitFor(async () => expect(await bundle.dbContext.query(
            `SELECT content FROM chat_messages WHERE conversation_id=$1 AND sender_type='bot'`, [conversationId])).toHaveLength(next));
        };
      }
      const readLocalNotes = async () => expect(await bundle.workerHub.callWorkerRpc('chat.read_file', { path: readOnlyFile }))
        .toMatchObject({ content: 'fixture read-only notes' });
      await readLocalNotes();
      await readInChat?.();
      expect(workerRuntime.client.pathGuard.isPathAuthorized(readOnlyFile)).toBe(false);
      const addProject = (absPath: string) => bundle.app.inject({ method: 'POST', url: '/api/v1/code/projects',
        headers: auth, payload: { name: 'demo', absPath } });
      if (scenario === 'grant-retry') {
        const call = bundle.workerHub.callWorkerRpc.bind(bundle.workerHub);
        const failed = vi.spyOn(bundle.workerHub, 'callWorkerRpc').mockImplementationOnce(async (method) => {
          expect(method).toBe('projects.add_dir');
          throw new Error('fixture: directory not applied');
        });
        expect((await addProject(demoRepo)).statusCode).toBe(201);
        expect(failed).toHaveBeenCalledTimes(1);
        failed.mockImplementation(call);
        await waitFor(async () => bundle.workerHub.isRunDispatchReady() &&
          bundle.workerHub.captureCodeDispatchConnection()?.identity !== registered.identity ? true : null);
        expect(bundle.workerHub.captureCodeDispatchConnection()?.nodeId).toBe(registered.nodeId);
        expect(workerRuntime.client.pathGuard.isPathAuthorized(projectFile)).toBe(true);
        expect(await bundle.workerHub.callWorkerRpc('chat.read_file', { path: projectFile })).toMatchObject({ content: 'fixture project notes' });
        return;
      }
      const projectRes = await addProject(projectPath);
      expect(projectRes.statusCode).toBe(201);
      expect(projectRes.json().data.workerNodeId).toBe(registered.nodeId);
      expect(await bundle.workerHub.callWorkerRpc('chat.read_file', { path: projectFile })).toMatchObject({ content: 'fixture project notes' });
      const projectId = projectRes.json().data.id as string;
      await readInChat?.();
      const revokeProject = (id = projectId) => bundle.app.inject({ method: 'DELETE', url: `/api/v1/code/projects/${id}`, headers: auth });
      const readRevocation = () => bundle.app.inject({ method: 'GET', url: `/api/v1/code/projects/${projectId}/revocation`, headers: auth });

      if (aliasScenarios.includes(scenario)) {
        if (scenario === 'retain-alias') {
          const otherAlias = path.join(tmpBase, 'retained-link');
          fs.symlinkSync(demoRepo, otherAlias, process.platform === 'win32' ? 'junction' : 'dir');
          expect((await addProject(otherAlias)).statusCode).toBe(201);
        } else if (scenario === 'revoke-alias') {
          // 链接先消失时，按撤权时解析旧路径同样找不到已经授权的真实根。
          fs.unlinkSync(projectPath);
        }
        expect((await revokeProject()).json().data).toEqual({ deletedId: projectId });
        expect(workerRuntime.client.pathGuard.isPathAuthorized(projectFile)).toBe(scenario === 'retain-alias');
        if (scenario === 'revoke-alias') {
          await expect(bundle.workerHub.callWorkerRpc('chat.read_file', { path: projectFile })).rejects.toThrow(/路径安全拦截/);
        } else {
          expect(await bundle.workerHub.callWorkerRpc('chat.read_file', { path: projectFile })).toMatchObject({ content: 'fixture project notes' });
        }
        expect((await readRevocation()).json().data).toEqual({ deleted: true, workerCleanupPending: false });
        expect(executions).toBe(0);
        return;
      }

      const sessionRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/code/sessions',
        headers: auth,
        payload: { projectId, agentId: 'codex', permissionMode: scenario === 'replay-downgrade' ? 'full' : 'approval' },
      });
      expect(sessionRes.statusCode).toBe(201);
      const sessionId = sessionRes.json().data.id as string;
      const clientMsgId = 'm1s14-queue-1';
      const submit = (id = sessionId) => bundle.app.inject({ method: 'POST', url: `/api/v1/code/sessions/${id}/send-queue`, headers: auth,
        payload: { content: '排队发送', clientMsgId, workflowSkill: 'auto' } });
      const reconnect = async (previous: object) => waitFor(async () => {
        const current = bundle.workerHub.captureCodeDispatchConnection();
        return current && current.identity !== previous && bundle.workerHub.isRunDispatchReady() ? current : null;
      });

      if (scenario === 'permission-race') {
        const childRes = await bundle.app.inject({ method: 'POST', url: '/api/v1/code/sessions', headers: auth,
          payload: { projectId, agentId: 'codex', permissionMode: 'approval' } });
        const child = childRes.json().data.id as string;
        await bundle.dbContext.query('UPDATE code_sessions SET parent_session_id=$1 WHERE id=$2', [sessionId, child]);
        const reached = barrier();
        const enter = dispatchState.withCodeNodeAuthorization;
        vi.spyOn(dispatchState, 'withCodeNodeAuthorization').mockImplementationOnce(async (db, node, work) => {
          reached.release();
          await control.promise;
          return enter(db, node, work);
        });
        const frames = vi.spyOn(bundle.workerHub, 'sendToWorker');
        const patch = (id: string, permissionMode: string) => bundle.app.inject({ method: 'PATCH',
          url: `/api/v1/code/sessions/${id}/settings`, headers: auth, payload: { permissionMode } });
        const childPatch = patch(child, 'approval');
        await reached.promise;
        expect((await patch(sessionId, 'readonly')).statusCode).toBe(200);
        control.release();
        expect((await childPatch).statusCode).toBe(409);
        expect(await bundle.dbContext.query('SELECT effective_permission_mode AS mode FROM code_sessions WHERE id=$1', [child]))
          .toEqual([{ mode: 'readonly' }]);
        const modes = (workerRuntime.client as unknown as { sessionPermissionModes: Map<string, string> }).sessionPermissionModes;
        await vi.waitFor(() => expect(modes.get(child)).toBe('readonly'));
        expect(frames.mock.calls.filter(([type, payload]) => type === 'code.session_settings' && payload.sessionId === child)
          .map(([, payload]) => payload.permissionMode)).toEqual(['readonly']);
        expect((await patch(child, 'readonly')).json().data.permissionMode).toBe('readonly');
        return;
      }

      if (scenario === 'revocation-batches') {
        const call = bundle.workerHub.callWorkerRpc.bind(bundle.workerHub);
        const paused = barrier();
        const ids = Array.from({ length: 5 }, () => randomUUID()).sort();
        const stops = Array.from({ length: 18 }, () => ({ sessionId: randomUUID(), stopEpoch: '1', runId: null, needsAck: true }));
        for (const [index, id] of ids.entries()) await recordProjectRevocation(bundle.dbContext, registered.nodeId, {
          projectId: id, stops: index === 0 ? stops : [],
        });
        const sent: Array<{ projectId: string; stops: unknown[] }> = [];
        const writes = vi.spyOn(fs.promises, 'rename');
        vi.spyOn(bundle.workerHub, 'callWorkerRpc').mockImplementation(async (method, params, timeout) => {
          if (method === 'projects.revoke') {
            sent.push({ projectId: params.projectId as string, stops: params.stops as unknown[] });
            if (sent.length === 2) {
              paused.release();
              await control.promise;
            }
          }
          return call(method, params, timeout);
        });
        (registered.identity as WebSocket).terminate();
        await paused.promise;
        const pending = await listProjectRevocations(bundle.dbContext, registered.nodeId);
        expect(pending.find((item) => item.projectId === ids[0])?.stops).toHaveLength(2);
        expect(bundle.workerHub.isRunDispatchReady()).toBe(false);
        control.release();
        await reconnect(registered.identity);
        expect(await listProjectRevocations(bundle.dbContext, registered.nodeId)).toEqual([]);
        expect(sent.filter((item) => item.projectId === ids[0]).map((item) => item.stops.length)).toEqual([16, 2]);
        expect(new Set(sent.map((item) => item.projectId))).toEqual(new Set(ids));
        expect(writes.mock.calls.filter(([, destination]) => String(destination).endsWith('dispatch-receipts.json'))).toHaveLength(4);
        return;
      }

      if (['slow-worktree-revocation', 'lost-worktree-reply', 'worktree-disconnect'].includes(scenario)) {
        execFileSync('git', ['init', '-q', '-b', 'fixture', demoRepo], { windowsHide: true });
        execFileSync('git', ['-C', demoRepo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
          '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', 'fixture'], { windowsHide: true });
        const prepared = barrier();
        const other = path.join(tmpBase, 'unrelated');
        fs.mkdirSync(other);
        const otherProject = (await addProject(other)).json().data.id as string;
        const call = bundle.workerHub.callWorkerRpc.bind(bundle.workerHub);
        const create = worktreeManager.createWorktree;
        let directory = '';
        let branch = '';
        const open = vi.spyOn(worktreeManager, 'createWorktree').mockImplementationOnce(async (input) => {
          const result = await create(input);
          expect(result.ok).toBe(true);
          directory = result.path!;
          branch = result.branch!;
          if (scenario === 'worktree-disconnect') {
            prepared.release();
            await control.promise;
          }
          return result;
        });
        const intercept = vi.spyOn(bundle.workerHub, 'callWorkerRpc').mockImplementation(async (method, params, timeout) => {
          if (method === 'worktree.create' && scenario === 'slow-worktree-revocation') {
            prepared.release();
            await control.promise;
          }
          const response = await call(method, params, timeout);
          if (method === 'worktree.create' && scenario === 'lost-worktree-reply') throw new Error('fixture: lost creation reply');
          return response;
        });
        const request = () => createSessionWorktree({ db: bundle.dbContext, workerHub: bundle.workerHub, sessionId, repoPath: demoRepo });
        if (scenario === 'slow-worktree-revocation') {
          const creating = bundle.app.inject({ method: 'POST', url: '/api/v1/code/sessions', headers: auth,
            payload: { projectId, agentId: 'codex', worktree: true } });
          await prepared.promise;
          const before = Date.now();
          try {
            expect((await revokeProject(otherProject)).json().data).toEqual({ deletedId: otherProject });
            expect(Date.now() - before).toBeLessThan(5000);
            expect(open).not.toHaveBeenCalled();
          } finally { control.release(); }
          const created = await creating;
          expect(created.statusCode).toBe(201);
          expect(created.json().data.worktreeStatus).toBe('ready');
        } else {
          const creating = request();
          if (scenario === 'worktree-disconnect') {
            await prepared.promise;
            (registered.identity as WebSocket).terminate();
            await reconnect(registered.identity);
            control.release();
            await vi.waitFor(() => {
              expect(fs.existsSync(directory)).toBe(false);
              expect(execFileSync('git', ['-C', demoRepo, 'branch', '--list', branch], { encoding: 'utf8' }).trim()).toBe('');
            }, { timeout: 5000 });
          }
          expect(await creating).toMatchObject({ status: 'failed' });
          expect(await bundle.dbContext.query('SELECT worktree_base_path AS repo FROM code_sessions WHERE id=$1', [sessionId]))
            .toEqual([{ repo: demoRepo }]);
          intercept.mockRestore();
          const retried = await request();
          expect(retried).toMatchObject({ status: 'ready', path: directory, created: scenario === 'worktree-disconnect' });
          expect(workerRuntime.client.pathGuard.isPathAuthorized(directory)).toBe(true);
          expect(open).toHaveBeenCalledTimes(2);
        }
        return;
      }

      if (scenario === 'legacy-queue') {
        await bundle.dbContext.query(`UPDATE code_sessions SET status='interrupted_offline' WHERE id=$1`, [sessionId]);
        expect((await submit()).statusCode).toBe(201);
        (registered.identity as WebSocket).terminate();
        await reconnect(registered.identity);
        await waitFor(async () => executions === 1 ? true : null);
        await vi.waitFor(async () => expect(await bundle.dbContext.query(`SELECT status, dispatch_stop_epoch::text AS stop,
          dispatch_stop_ack_epoch::text AS ack FROM code_sessions WHERE id=$1`, [sessionId]))
          .toEqual([{ status: 'idle', stop: '1', ack: '1' }]));
        expect(await bundle.dbContext.query(`SELECT attempts,status FROM code_send_queue WHERE code_session_id=$1`, [sessionId]))
          .toEqual([{ attempts: 1, status: 'sent' }]);
        return;
      }

      if (scenario === 'offline-recovery-stop') {
        await bundle.dbContext.query(`UPDATE code_sessions SET status='interrupted_offline',recovery_status='pending',
          external_session_ref='old-thread',recovery_account_hash='fixture-account' WHERE id=$1`, [sessionId]);
        const query = bundle.dbContext.query.bind(bundle.dbContext);
        const preparing = barrier();
        const online = barrier();
        const resumeOnline = barrier();
        const originalOnline = bundle.workerHub.hooks.onWorkerOnline;
        const spoke = vi.spyOn(bundle.workerHub, 'callWorkerRpc');
        const read = vi.spyOn(bundle.dbContext, 'query').mockImplementation(async (sql, params) => {
          if (params?.[0] === sessionId && sql.includes('s.active_workflow_skill') && sql.includes('s.project_id')) {
            preparing.release();
            await preparation.promise;
          }
          return query(sql, params);
        });
        const recover = () => bundle.app.inject({ method: 'POST', url: `/api/v1/code/sessions/${sessionId}/recovery/retry`, headers: auth });
        const pending = recover();
        await Promise.race([preparing.promise, pending.then(() => { throw new Error('恢复未停在载荷准备阶段'); })]);
        const actualSocket = (workerRuntime.client as unknown as { ws: WebSocket }).ws;
        // 暂扣同一客户端的重连，确保停止按离线分支提交，账本仍为旧版本。
        const controls = workerRuntime.client as unknown as { scheduleReconnect(): void };
        const scheduleReconnect = controls.scheduleReconnect.bind(controls);
        const delayReconnect = vi.spyOn(controls, 'scheduleReconnect').mockImplementation(() => undefined);
        actualSocket.terminate();
        await waitFor(async () => !bundle.workerHub.isOnline() && delayReconnect.mock.calls.length === 1 ? true : null);
        expect((await bundle.app.inject({ method: 'POST', url: `/api/v1/code/sessions/${sessionId}/abort`,
          headers: auth, payload: { force: true } })).statusCode).toBe(200);
        expect(await bundle.dbContext.query(`SELECT dispatch_stop_epoch::text AS stop, dispatch_stop_ack_epoch::text AS ack
          FROM code_sessions WHERE id=$1`, [sessionId])).toEqual([{ stop: '1', ack: '1' }]);
        preparation.release();
        await pending;
        read.mockRestore();
        expect(spoke.mock.calls.filter(([method]) => method === 'code.recovery.resume')).toHaveLength(0);
        expect(resumes).toBe(0);
        expect((await submit()).statusCode).toBe(201);
        bundle.workerHub.hooks.onWorkerOnline = async () => {
          online.release();
          await resumeOnline.promise;
          await originalOnline?.();
        };
        delayReconnect.mockRestore();
        scheduleReconnect();
        try {
          await online.promise;
          const retry = (await recover()).json().data;
          expect(retry).toMatchObject({ status: 'recovered', error: null });
        } finally {
          resumeOnline.release();
        }
        expect(resumes).toBe(1);
        expect(spoke.mock.calls.filter(([method]) => method === 'code.recovery.resume')).toHaveLength(1);
        const ledger = JSON.parse(fs.readFileSync(path.join(process.env.NBOT_HOME!, 'dispatch-receipts.json'), 'utf8'));
        expect(ledger.sessions).toContainEqual(expect.objectContaining({ sessionId, stopEpoch: '1', stopAckEpoch: '1' }));
        await reconnect(registered.identity);
        await waitFor(async () => executions === 1 ? true : null);
        await vi.waitFor(async () => expect(await bundle.dbContext.query(
          `SELECT attempts,status FROM code_send_queue WHERE code_session_id=$1`, [sessionId]))
          .toEqual([{ attempts: 1, status: 'sent' }]), { timeout: 3000 });
        return;
      }

      if (scenario === 'online-isolation') {
        execFileSync('git', ['init', '-q', '-b', 'fixture', demoRepo], { windowsHide: true });
        execFileSync('git', ['-C', demoRepo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
          '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', 'fixture'], { windowsHide: true });
        const newSession = await bundle.app.inject({ method: 'POST', url: '/api/v1/code/sessions', headers: auth,
          payload: { projectId, agentId: 'codex', worktree: true } });
        expect(newSession.statusCode).toBe(201);
        const worktreeId = newSession.json().data.id as string;
        const [worktree] = await bundle.dbContext.query<{ worktree_path: string; worktree_status: string }>(
          'SELECT worktree_path,worktree_status FROM code_sessions WHERE id=$1', [worktreeId]);
        expect(worktree.worktree_status).toBe('ready');
        const rpc = vi.spyOn(bundle.workerHub, 'callWorkerRpc');
        expect((await submit(worktreeId)).statusCode).toBe(201);
        await waitFor(async () => openCalls === 1 ? true : null);
        const another = path.join(tmpBase, 'another-project');
        fs.mkdirSync(another);
        const [settings, granted] = await Promise.all([
          bundle.app.inject({ method: 'PATCH', url: `/api/v1/code/sessions/${sessionId}/settings`, headers: auth, payload: { permissionMode: 'readonly' } }),
          bundle.app.inject({ method: 'POST', url: '/api/v1/code/projects', headers: auth, payload: { name: 'another', absPath: another } }),
        ]);
        expect(settings.statusCode).toBe(200);
        expect(granted.statusCode).toBe(201);
        expect(rpc.mock.calls.map(([method]) => method)).toEqual(['projects.add_dir']);
        expect(workerRuntime.client.pathGuard.isPathAuthorized(worktree.worktree_path)).toBe(true);
        preparation.release();
        await waitFor(async () => executions === 1 ? true : null);
        expect(openedDirectories).toEqual([fs.realpathSync(worktree.worktree_path)]);
        await vi.waitFor(async () => expect(await bundle.dbContext.query('SELECT status FROM code_sessions WHERE id=$1', [worktreeId]))
          .toEqual([{ status: 'idle' }]), { timeout: 3000 });
        expect(closed).toBe(0);
        return;
      }

      const queueRes = await submit();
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
      const rawCallWorkerRpc = bundle.workerHub.callWorkerRpc.bind(bundle.workerHub);
      const workerRpc = vi.spyOn(bundle.workerHub, 'callWorkerRpc');
      const isReplay = scenario.startsWith('replay-');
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
        if (downgrade) {
          const changed = await bundle.app.inject({ method: 'PATCH', url: `/api/v1/code/sessions/${sessionId}/settings`, headers: auth,
            payload: { permissionMode: 'readonly' } });
          expect(changed.statusCode).toBe(200);
          expect(changed.json().data.permissionMode).toBe('readonly');
          const modes = (workerRuntime.client as unknown as { sessionPermissionModes: Map<string, string> }).sessionPermissionModes;
          await vi.waitFor(() => expect(modes.get(sessionId)).toBe('readonly'));
          expect(workerRpc.mock.calls).toEqual([]);
          preparation.release();
        } else {
          await bundle.dbContext.query(`INSERT INTO code_sessions (project_id,agent_id,title,status)
            SELECT $1,'codex','history ' || n,'idle' FROM generate_series(1, 24) n`, [projectId]);
          const revoke = revokeProject();
          await vi.waitFor(() => expect(workerRuntime!.client.pathGuard.isPathAuthorized(demoRepo)).toBe(false));
          expect(await listProjectRevocations(bundle.dbContext, registered.nodeId)).toMatchObject([{ projectId,
            stops: [{ sessionId, stopEpoch: '1', runId: row.run_id, needsAck: true }] }]);
          expect(await bundle.dbContext.query('SELECT id FROM code_sessions WHERE id=$1', [sessionId])).toEqual([]);
          if (scenario === 'replay-revoke-disconnected') {
            const current = bundle.workerHub.captureCodeControlConnection()!.identity;
            (current as WebSocket).terminate();
            const changed = await revoke;
            expect(changed.statusCode).toBe(200);
            expect(changed.json().data).toEqual({ deletedId: projectId, workerCleanupPending: true });
            expect((await readRevocation()).json().data).toEqual({ deleted: true, workerCleanupPending: true });
            expect(await listProjectRevocations(bundle.dbContext, registered.nodeId)).toHaveLength(1);
            // 登记期重放必须在连接尚不可派发时发出 projects.revoke：在重放调用瞬间记录就绪态，
            // 避免同步完成后再采样造成的竞态（保留原断言“重放撤权发生在派发就绪之前”的语义）。
            let replayRevokeReady: boolean | null = null;
            workerRpc.mockImplementation(((method: string, params: Record<string, unknown>, timeoutMs?: number, expectedConnection?: object) => {
              if (method === 'projects.revoke' && replayRevokeReady === null) {
                replayRevokeReady = bundle.workerHub.isRunDispatchReady();
              }
              return rawCallWorkerRpc(method, params, timeoutMs, expectedConnection);
            }) as typeof bundle.workerHub.callWorkerRpc);
            replay.release();
            await vi.waitFor(() => expect(workerRpc.mock.calls.filter(([method]) => method === 'projects.revoke')).toHaveLength(2));
            expect(replayRevokeReady).toBe(false);
            preparation.release();
            await reconnect(current);
          } else {
            preparation.release();
            const changed = await revoke;
            expect(changed.statusCode).toBe(200);
            if (scenario === 'replay-revoke') {
              // 批 C 两阶段契约：目录收紧证明先返，停止经精确 stopEpoch ACK 异步收口；
              // replay 屏障刻意卡住登记期帧，此时待办保留且目录已收紧。
              expect(changed.json().data).toEqual({ deletedId: projectId, workerCleanupPending: true });
              expect(await listProjectRevocations(bundle.dbContext, registered.nodeId)).toMatchObject([{ projectId,
                directoriesApplied: true, stops: [expect.objectContaining({ sessionId, stopEpoch: '1', needsAck: true })] }]);
            } else {
              expect(changed.json().data).toEqual({ deletedId: projectId });
            }
            const sync = workerRpc.mock.calls.findIndex(([method]) => method === 'projects.revoke');
            expect(sync).toBeGreaterThanOrEqual(0);
            expect(await workerRpc.mock.results[sync].value).toMatchObject({ authorizationApplied: true, projectId });
          }
          if (scenario !== 'replay-revoke') {
            // 精确 stopEpoch ACK 由 Worker 后台清理后异步到达（重连场景在派发就绪后仍可能在途）；
            // 与 replay-revoke 分支同样等待持久待办被真实结清，再断言列表为空。
            await vi.waitFor(async () => {
              expect(await listProjectRevocations(bundle.dbContext, registered.nodeId)).toEqual([]);
            }, { timeout: 5000 });
          }
          await readLocalNotes();
          await readInChat?.();
          expect(workerRuntime.client.pathGuard.isPathAuthorized(readOnlyFile)).toBe(false);
          await expect(bundle.workerHub.callWorkerRpc('chat.read_file', { path: projectFile })).rejects.toThrow(/路径安全拦截/);
        }
        await waitFor(async () => closed === 1 ? true : null);
        replay.release();
        await waitFor(async () => bundle.workerHub.isRunDispatchReady() ? true : null);
        if (scenario === 'replay-revoke') {
          // 放行登记期重放后，精确 stopEpoch ACK 到达并结清持久撤权待办。
          await vi.waitFor(async () => expect(await listProjectRevocations(bundle.dbContext, registered.nodeId)).toEqual([]), { timeout: 5000 });
          expect(closed).toBe(1);
        }
      }
      expect(closed).toBe(1);
      expect(executions).toBe(0);
      expect(fs.existsSync(executionMarker)).toBe(false);
    } finally {
      control.release();
      preparation.release();
      replay.release();
      vi.restoreAllMocks();
      await workerRuntime?.stop();
      await bundle.close();
    }
  });
});
