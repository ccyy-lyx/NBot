import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import type { CodeSessionContext, ContextScanRequest } from '@nbot/shared';
import { createApp } from '../src/app.js';
import { dispatchDatabaseUrl } from './dispatchDatabase.js';

type Frame = { type: string; method?: string; reqId?: string; payload?: Record<string, unknown>; params?: ContextScanRequest };

async function withFixture(run: (fixture: Awaited<ReturnType<typeof makeFixture>>) => Promise<void>) {
  const home = await mkdtemp(path.join(tmpdir(), 'nbot-context-delivery-'));
  const cleanup: Array<() => Promise<unknown> | void> = [];
  vi.stubEnv('NBOT_HOME', home);
  try {
    await run(await makeFixture(home, cleanup));
  } finally {
    try { for (const dispose of cleanup.reverse()) await dispose(); }
    finally { vi.unstubAllEnvs(); await rm(home, { recursive: true, force: true }); }
  }
}

async function makeFixture(home: string, cleanup: Array<() => Promise<unknown> | void>) {
  const repo = path.join(home, 'repo');
  await mkdir(repo);
  const workerToken = randomUUID();
  const installId = randomUUID();
  const hub = await createApp({ databaseUrl: await dispatchDatabaseUrl(), jwtSecret: randomUUID(), workerToken,
    masterKey: randomUUID(), logger: false, enableBackupScheduler: false, workerGraceMs: 60 });
  cleanup.push(() => hub.close());
  const address = (await hub.app.listen({ host: '127.0.0.1', port: 0 })).replace(/^http/, 'ws');
  const owner = await hub.app.inject({ method: 'POST', url: '/api/v1/auth/setup-owner', payload: {
    username: 'delivery_owner', displayName: 'Owner', password: `Test-${randomUUID()}`,
  } });
  expect(owner.statusCode).toBe(201);
  const ownerToken: string = owner.json().data.accessToken;
  const request = (method: 'GET' | 'PUT' | 'POST' | 'DELETE', url: string, payload?: object, token = ownerToken) =>
    hub.app.inject({ method, url, payload, headers: { authorization: `Bearer ${token}` } });
  const invite = await request('POST', '/api/v1/family/invites', { maxUses: 1 });
  const family = await request('POST', '/api/v1/auth/join-invite', { username: 'delivery_family', displayName: 'Family',
    password: `Test-${randomUUID()}`, inviteCode: invite.json().data.code });
  expect(family.statusCode).toBe(201);
  const familyToken: string = family.json().data.accessToken;

  let worker: WebSocket | undefined;
  const frames: Frame[] = [];
  const open = async (endpoint: string, headers?: Record<string, string>) => {
    const ws = new WebSocket(`${address}${endpoint}`, { headers });
    cleanup.push(() => ws.terminate());
    await new Promise<void>((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
    return ws;
  };
  const connect = async (contextProtocol?: 1, identity = installId) => {
    const ws = await open('/ws/worker', { 'x-worker-token': workerToken });
    worker = ws;
    ws.on('message', (raw) => {
      const frame = JSON.parse(raw.toString()) as Frame;
      frames.push(frame);
      if (!frame.reqId) return;
      const req = frame.params;
      const data = frame.method === 'code.context_scan' && req ? { v: 1, scopeKey: req.scopeKey, scanGeneration: req.scanGeneration,
        summary: { lastScannedAt: new Date().toISOString(), files: [], checked: [], skipped: [], relations: [], coverage: 'complete', addons: [
          { id: 'project.hint:agents', available: true, read: null },
          { id: 'builtin.skill:wf-execute', available: true, read: null },
          { id: 'builtin.general', available: true, read: null },
        ] } } : {};
      ws.send(JSON.stringify({ type: 'rpc.response', reqId: frame.reqId, ok: true, data }));
    });
    ws.send(JSON.stringify({ type: 'worker.hello', payload: { installId: identity, contextProtocol, nodeKey: 'delivery-worker', agents: { codex: { ready: true } } } }));
    await vi.waitFor(() => expect(hub.workerHub.isQueueDispatchReady()).toBe(true), { timeout: 5000 });
  };
  const disconnect = async () => {
    worker?.terminate();
    worker = undefined;
    await vi.waitFor(() => expect(hub.workerHub.isOnline()).toBe(false));
  };
  const client = async (token = ownerToken) => {
    const ws = await open('/ws/client');
    const received: Frame[] = [];
    ws.on('message', (raw) => received.push(JSON.parse(raw.toString()) as Frame));
    ws.send(JSON.stringify({ type: 'auth', token }));
    await vi.waitFor(() => expect(received.some(({ type }) => type === 'ws.connected')).toBe(true));
    return received;
  };
  await connect(1);
  const project = await request('POST', '/api/v1/code/projects', { name: 'Delivery probe', absPath: repo });
  expect(project.statusCode).toBe(201);
  const projectId: string = project.json().data.id;
  const session = async (workflowMode = 'nbot') => {
    const response = await request('POST', '/api/v1/code/sessions', { projectId, agentId: 'codex', workflowSkill: 'wf-execute', workflowMode });
    expect(response.statusCode).toBe(201);
    const id: string = response.json().data.id;
    return { id, base: `/api/v1/code/sessions/${id}` };
  };
  const scope = async (base: string, scan = true): Promise<CodeSessionContext> => {
    const response = await request(scan ? 'POST' : 'GET', `${base}/context${scan ? '/scan' : ''}`);
    expect(response.statusCode, response.body).toBe(200);
    return response.json().data;
  };
  const runs = () => frames.filter(({ type, method }) => type === 'code.run_turn' || method === 'code.recovery.resume');
  return { hub, repo, request, scope, session, familyToken, runs, disconnect, connect, client };
}

it('M3-B 在会话锁内替换偏好，两个相同版本的请求只有一个成功', async () => {
  await withFixture(async (f) => {
    const { base } = await f.session();
    const { scopeKey } = await f.scope(base);
    const owner = await f.client();
    const family = await f.client(f.familyToken);
    const draft = { scopeKey, expectedRevision: '0', sessionExcludedIds: ['project.hint:agents'] };
    await f.disconnect();
    const racing = await Promise.all([0, 1].map(() => f.request('PUT', `${base}/context/exclusions`, draft)));
    expect(racing.map(({ statusCode }) => statusCode).sort()).toEqual([200, 409]);
    expect(racing.find(({ statusCode }) => statusCode === 409)?.json().error.code).toBe('CONTEXT_PREFS_STALE');
    expect((await f.scope(base, false)).prefs).toEqual({ revision: '1', sessionExcludedIds: ['project.hint:agents'] });
    await vi.waitFor(() => expect(owner).toContainEqual(expect.objectContaining({ type: 'code.context.changed',
      payload: { sessionId: base.split('/').at(-1), scopeKey, change: 'prefs' } })));
    expect(family.some(({ type }) => type === 'code.context.changed')).toBe(false);
  });
}, 30_000);

it('M3-B 冻结两种选择，跨端重试、换范围和取消重提保持原任务身份', async () => {
  await withFixture(async (f) => {
    const { id, base } = await f.session();
    const other = await f.session();
    const { scopeKey } = await f.scope(base);
    const preference = (expectedRevision: string, sessionExcludedIds: string[], key = scopeKey) =>
      f.request('PUT', `${base}/context/exclusions`, { scopeKey: key, expectedRevision, sessionExcludedIds });
    expect((await preference('0', ['project.hint:agents'])).statusCode).toBe(200);
    expect((await f.scope(other.base, false)).prefs).toEqual({ revision: '0', sessionExcludedIds: [] });
    const input = { clientMsgId: randomUUID(), content: 'first request', workflowSkill: 'wf-execute',
      contextExclusion: { scopeKey, prefsRevision: '1', onceExcludedIds: ['builtin.skill:wf-execute'] } };
    const blockedDirect = await f.request('POST', `${base}/messages`, input);
    expect(blockedDirect.statusCode).toBe(409);
    expect(blockedDirect.json().error.code).toBe('CONTEXT_EXCLUSION_UNSUPPORTED');
    expect(await f.hub.dbContext.query('SELECT id FROM code_messages WHERE code_session_id=$1', [id])).toEqual([]);
    const queued = await f.request('POST', `${base}/send-queue`, input);
    expect(queued.statusCode, queued.body).toBe(201);
    const item = queued.json().data;
    expect(item.contextDelivery).toMatchObject({ state: 'blocked', reason: 'CONTEXT_EXCLUSION_UNSUPPORTED',
      effectiveExcludedIds: ['builtin.skill:wf-execute', 'project.hint:agents'], includedIds: [], deliveredAt: null });
    const inspect = () => f.hub.dbContext.query(`SELECT context_exclusion_snapshot, status, attempts FROM code_send_queue
      WHERE code_session_id=$1 AND client_msg_id=$2`, [id, input.clientMsgId]);
    const frozen = { v: 1, scopeKey, onceExcludedIds: ['builtin.skill:wf-execute'], sessionExcludedIds: ['project.hint:agents'] };
    expect(await inspect()).toEqual([{ status: 'queued', attempts: 0, context_exclusion_snapshot: frozen }]);

    expect((await preference('1', ['builtin.general'])).statusCode).toBe(200);
    const stale = await f.request('POST', `${base}/send-queue`, { ...input, clientMsgId: randomUUID() });
    expect(stale.json().error.code).toBe('CONTEXT_PREFS_STALE');
    const legacy = { content: 'older client', clientMsgId: randomUUID(), workflowSkill: 'wf-execute' };
    for (const endpoint of ['send-queue', 'messages']) {
      expect((await f.request('POST', `${base}/${endpoint}`, legacy)).json().error.code).toBe('CONTEXT_EXCLUSION_UNSUPPORTED');
    }
    await f.disconnect();
    await f.connect();
    const replay = await f.request('POST', `${base}/send-queue`, { ...input, content: 'replacement', contextExclusion: {
      scopeKey, prefsRevision: '2', onceExcludedIds: [],
    } });
    expect(replay.statusCode).toBe(200);
    expect(replay.json().data).toMatchObject({ id: item.id, content: 'first request', contextDelivery: item.contextDelivery });
    expect((await f.request('POST', `${base}/messages`, input)).json().data.contextDelivery).toEqual(item.contextDelivery);
    expect(await inspect()).toEqual([{ status: 'queued', attempts: 0, context_exclusion_snapshot: frozen }]);
    expect(f.runs()).toEqual([]);

    const worktree = path.join(f.repo, 'tree');
    await mkdir(worktree);
    await f.hub.dbContext.query("UPDATE code_sessions SET worktree_path=$2,worktree_status='ready' WHERE id=$1", [id, worktree]);
    const current = await f.scope(base, false);
    expect(current.scopeKey).not.toBe(scopeKey);
    expect(current.latestDelivery).toBeNull();
    expect((await preference('2', [])).json().error.code).toBe('CONTEXT_SCOPE_CHANGED');
    expect((await f.request('POST', `${base}/messages`, { ...input, clientMsgId: randomUUID(), contextExclusion: {
      ...input.contextExclusion, prefsRevision: '2',
    } })).json().error.code).toBe('CONTEXT_SCOPE_CHANGED');
    expect((await f.request('POST', `${base}/send-queue`, input)).json().data.id).toBe(item.id);
    expect((await f.request('GET', `${base}/send-queue`)).json().data.items[0].contextDelivery.reason).toBe('CONTEXT_SCOPE_CHANGED');
    const cancellation = await f.request('DELETE', `${base}/send-queue/${item.id}`);
    expect(cancellation.json().data).toMatchObject({ deleted: true });
    expect((await f.request('POST', `${base}/send-queue`, input)).json().data).toMatchObject({ id: item.id, status: 'canceled',
      contextDelivery: { state: 'cancelled', deliveredAt: null } });
    expect((await preference('2', [], current.scopeKey)).statusCode).toBe(200);
    const replacement = { clientMsgId: randomUUID(), content: 'explicit resubmission', workflowSkill: 'wf-execute',
      contextExclusion: { scopeKey: current.scopeKey, prefsRevision: '3', onceExcludedIds: [] } };
    expect((await f.request('POST', `${base}/send-queue`, replacement)).statusCode).toBe(201);
    await vi.waitFor(() => expect(f.runs()).toHaveLength(1));
    expect(f.runs()[0].payload?.clientMsgId).toBe(replacement.clientMsgId);
    expect(f.runs()[0].payload?.contextExclusion).toEqual({ v: 1, scopeKey: current.scopeKey, onceExcludedIds: [], sessionExcludedIds: [] });
  });
}, 30_000);

it('M3-B 旧队列不套用现有偏好，恢复未完成时直发和队列派发均被挡住', async () => {
  await withFixture(async (f) => {
    const { id, base } = await f.session();
    const { scopeKey } = await f.scope(base);
    await f.disconnect();
    await f.hub.dbContext.query("UPDATE code_sessions SET recovery_status='recovering' WHERE id=$1", [id]);
    const legacy = { content: 'previous client task', clientMsgId: randomUUID(), workflowSkill: 'wf-execute' };
    expect((await f.request('POST', `${base}/send-queue`, legacy)).statusCode).toBe(201);
    expect((await f.request('PUT', `${base}/context/exclusions`, { scopeKey, expectedRevision: '0',
      sessionExcludedIds: ['project.hint:agents'] })).statusCode).toBe(200);
    await f.connect();
    for (const state of ['pending', 'recovering', 'recovery_blocked', 'recovery_failed', 'reset_required']) {
      await f.hub.dbContext.query('UPDATE code_sessions SET recovery_status=$2 WHERE id=$1', [id, state]);
      const response = await f.request('POST', `${base}/messages`, { content: 'blocked', clientMsgId: randomUUID(),
        contextExclusion: { scopeKey, prefsRevision: '1', onceExcludedIds: [] } });
      expect(response.statusCode).toBe(409);
      expect(response.json().error.code).toBe('SESSION_BUSY');
      expect((await f.request('POST', `${base}/send-queue`, legacy)).statusCode).toBe(200);
      expect(f.runs()).toEqual([]);
    }
    expect(await f.hub.dbContext.query('SELECT context_exclusion_snapshot,status,attempts FROM code_send_queue WHERE code_session_id=$1', [id]))
      .toEqual([{ context_exclusion_snapshot: null, status: 'queued', attempts: 0 }]);
    await f.hub.dbContext.query("UPDATE code_sessions SET recovery_status='none' WHERE id=$1", [id]);
    expect((await f.request('POST', `${base}/send-queue`, legacy)).statusCode).toBe(200);
    await vi.waitFor(() => expect(f.runs()).toHaveLength(1));
    expect(f.runs()[0].payload?.clientMsgId).toBe(legacy.clientMsgId);
    expect(f.runs()[0].payload?.contextExclusion).toBeUndefined();
  });
}, 30_000);

it('M3-C 原生行、域外路径、超过上限和家人请求均不写偏好或任务', async () => {
  await withFixture(async (f) => {
    const { id, base } = await f.session();
    const { scopeKey } = await f.scope(base);
    for (const invalid of [['rule:CLAUDE.md'], ['project.hint:claude'], ['unknown'], Array<string>(17).fill('builtin.general')]) {
      const put = await f.request('PUT', `${base}/context/exclusions`, { scopeKey, expectedRevision: '0', sessionExcludedIds: invalid });
      expect(put.statusCode).toBe(422);
      expect(put.json().error.code).toBe('CONTEXT_EXCLUSION_INVALID');
      const input = { content: 'task', clientMsgId: randomUUID(), workflowSkill: 'wf-execute',
        contextExclusion: { scopeKey, prefsRevision: '0', onceExcludedIds: invalid } };
      for (const endpoint of ['send-queue', 'messages']) {
        const response = await f.request('POST', `${base}/${endpoint}`, input);
        expect(response.statusCode).toBe(422);
        expect(response.json().error.code).toBe('CONTEXT_EXCLUSION_INVALID');
      }
    }
    expect((await f.request('PUT', `${base}/context/exclusions`, { scopeKey, expectedRevision: '0',
      sessionExcludedIds: ['project.hint:agents'] }, f.familyToken)).statusCode).toBe(403);
    for (const endpoint of ['send-queue', 'messages']) {
      expect((await f.request('POST', `${base}/${endpoint}`, { content: 'family input', clientMsgId: randomUUID() }, f.familyToken)).statusCode).toBe(403);
    }
    expect((await f.scope(base, false)).prefs).toEqual({ revision: '0', sessionExcludedIds: [] });
    expect(await f.hub.dbContext.query('SELECT id FROM code_messages WHERE code_session_id=$1 UNION ALL SELECT id FROM code_send_queue WHERE code_session_id=$1', [id])).toEqual([]);
    expect(f.runs()).toEqual([]);
    await f.disconnect();
    await f.connect(1, randomUUID());
    const mismatched = await f.request('PUT', `${base}/context/exclusions`, { scopeKey, expectedRevision: '0', sessionExcludedIds: [] });
    expect(mismatched.json().error.code).toBe('WORKER_INSTALL_MISMATCH');
  });
}, 30_000);

it('子任务的选择挡住自动派发，待结清的追问同时挡住父会话直发和队列', async () => {
  await withFixture(async (f) => {
    const parent = await f.session();
    const child = await f.session();
    const { scopeKey } = await f.scope(child.base);
    expect((await f.request('PUT', `${child.base}/context/exclusions`, { scopeKey, expectedRevision: '0',
      sessionExcludedIds: ['builtin.general'] })).statusCode).toBe(200);
    await f.hub.dbContext.query('UPDATE code_sessions SET parent_session_id=$2,root_session_id=$2 WHERE id=$1', [child.id, parent.id]);
    const [run] = await f.hub.dbContext.query<{ id: string }>(`INSERT INTO code_subagent_runs
      (parent_session_id,child_session_id,title,prompt,idempotency_key) VALUES ($1,$2,'fixture','task',$3) RETURNING id`,
    [parent.id, child.id, randomUUID()]);
    expect(await f.hub.subagentOrchestrator.dispatchReadyChildren(parent.id)).toBe(0);
    expect(await f.hub.dbContext.query('SELECT status,error_reason FROM code_subagent_runs WHERE id=$1', [run.id]))
      .toEqual([{ status: 'queued', error_reason: 'CONTEXT_EXCLUSION_UNSUPPORTED' }]);
    expect(await f.hub.dbContext.query('SELECT context_exclusion_snapshot FROM code_messages WHERE code_session_id=$1', [child.id]))
      .toEqual([{ context_exclusion_snapshot: { v: 1, scopeKey, onceExcludedIds: [], sessionExcludedIds: ['builtin.general'] } }]);
    const followup = { content: 'child followup', clientMsgId: randomUUID(), workflowSkill: 'wf-execute',
      contextExclusion: { scopeKey, prefsRevision: '1', onceExcludedIds: [] } };
    expect((await f.request('POST', `${child.base}/send-queue`, followup)).statusCode).toBe(201);
    const task = { content: 'parent request', clientMsgId: randomUUID() };
    expect((await f.request('POST', `${parent.base}/messages`, task)).json().error.code).toBe('SESSION_BUSY');
    expect((await f.request('POST', `${parent.base}/send-queue`, task)).statusCode).toBe(201);
    expect(await f.hub.codeSendDispatcher.dispatchNext(parent.id)).toBe('blocked');
    expect(f.runs()).toEqual([]);
  });
}, 30_000);
