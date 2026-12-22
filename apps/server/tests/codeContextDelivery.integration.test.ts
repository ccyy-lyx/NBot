import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import type { CodeSessionContext, ContextDeliveryDto, ContextScanRequest } from '@nbot/shared';
import {
  buildDefaultCapabilities, createWorkerRuntime, normalizeAgentEvent,
  type AgentRuntime, type CodingAgentAdapter,
} from '@nbot/worker';
import { createApp } from '../src/app.js';
import { hasPendingChildFollowup } from '../src/services/codeDispatchState.js';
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
  const receiptStoreId = randomUUID();
  const hub = await createApp({ databaseUrl: await dispatchDatabaseUrl(), jwtSecret: randomUUID(), workerToken,
    masterKey: randomUUID(), logger: false, enableBackupScheduler: false, workerGraceMs: 5_000 });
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
  const connect = async (contextProtocol?: 1, identity = installId, extra: Record<string, unknown> = {}) => {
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
        ] } } : frame.method === 'projects.sync_dirs'
        ? { authorizedDirs: (req as { authorizedDirs?: unknown } | undefined)?.authorizedDirs, authorizationApplied: true } : {};
      ws.send(JSON.stringify({ type: 'rpc.response', reqId: frame.reqId, ok: true, data }));
    });
    ws.send(JSON.stringify({ type: 'worker.hello', payload: { installId: identity, contextProtocol,
      dispatchProtocol: 1, receiptStoreId, authorizationSync: 3, nodeKey: 'delivery-worker', agents: { codex: { ready: true } }, ...extra } }));
    await vi.waitFor(() => expect(hub.workerHub.isQueueDispatchReady()).toBe(true), { timeout: 5000 });
  };
  const sendFrame = (type: string, payload: Record<string, unknown>) => {
    if (!worker) throw new Error('Worker 未连接');
    worker.send(JSON.stringify({ type, payload }));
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
  const getWorkerSocket = () => worker;
  const getServerWorkerSocket = () => hub.workerHub as unknown as {
    socket: WebSocket | null;
  } & WebSocket;
  const setAuthorizationPending = (pending: boolean) => {
    const internal = hub.workerHub as unknown as {
      socket: WebSocket | null; authorizationPendingSockets: WeakSet<WebSocket>;
    };
    if (!internal.socket) return;
    if (pending) internal.authorizationPendingSockets.add(internal.socket);
    else internal.authorizationPendingSockets.delete(internal.socket);
  };
  return { hub, repo, request, scope, session, familyToken, runs, disconnect, connect, client, frames, sendFrame,
    receiptStoreId, installId, getWorkerSocket, getServerWorkerSocket, setAuthorizationPending };
}

/** 在发布事务提交返回后、调用方发帧前同步执行注入动作。 */
async function injectAfterPublish(
  f: Awaited<ReturnType<typeof makeFixture>>, clientMsgId: string, action: () => void | Promise<void>
) {
  const original = f.hub.dbContext.withTransaction.bind(f.hub.dbContext);
  let armed = true;
  let triggered = false;
  const spy = vi.spyOn(f.hub.dbContext, 'withTransaction').mockImplementation(async (work) => {
    let published = false;
    const result = await original((tx) => work({
      ...tx,
      async query<R extends Record<string, unknown> = Record<string, unknown>>(sql: string, params?: unknown[]) {
        const rows = await tx.query<R>(sql, params);
        if (armed && typeof sql === 'string' && sql.includes("dispatch_transport_state = 'call_pending'") &&
            typeof params?.[1] === 'string' && params[1] === clientMsgId) published = true;
        return rows;
      },
    }));
    if (armed && published) {
      armed = false;
      triggered = true;
      await action();
    }
    return result;
  });
  return { spy, triggered: () => triggered };
}

async function prepareSubagentRun(
  f: Awaited<ReturnType<typeof makeFixture>>, awaited = true
) {
  const parent = await f.session();
  const child = await f.session();
  const scope = await f.scope(child.base, false);
  const put = await f.request('PUT', `${child.base}/context/exclusions`, {
    scopeKey: scope.scopeKey, expectedRevision: '0', sessionExcludedIds: ['builtin.general'],
  });
  expect(put.statusCode, put.body).toBe(200);
  await f.hub.dbContext.query(
    'UPDATE code_sessions SET parent_session_id=$2,root_session_id=$2 WHERE id=$1', [child.id, parent.id]
  );
  await f.hub.dbContext.query(
    "UPDATE code_sessions SET status='waiting_subagent' WHERE id=$1", [parent.id]
  );
  const [run] = await f.hub.dbContext.query<{ id: string; title: string; prompt: string }>(
    `INSERT INTO code_subagent_runs (parent_session_id, child_session_id, title, prompt, awaited, permission_mode,
        writable, idempotency_key)
     VALUES ($1, $2, '阻断子任务', '执行前阻断', $3, 'readonly', FALSE, $4) RETURNING id, title, prompt`,
    [parent.id, child.id, awaited, randomUUID()]
  );
  const dispatched = await f.hub.subagentOrchestrator.dispatchReadyChildren(parent.id);
  expect(dispatched).toBe(1);
  const runClientMsgId = `subagent-run:${run.id}`;
  await vi.waitFor(() => expect(f.runs().filter(
    (frame) => frame.type === 'code.run_turn' && frame.payload?.sessionId === child.id
  )).toHaveLength(1));
  const frame = f.runs().find(
    (item) => item.type === 'code.run_turn' && item.payload?.sessionId === child.id
  )!;
  const payload = frame.payload!;
  const [input] = await f.hub.dbContext.query<{ context_exclusion_snapshot: { scopeKey: string } }>(
    'SELECT context_exclusion_snapshot FROM code_messages WHERE code_session_id=$1 AND client_msg_id=$2',
    [child.id, runClientMsgId]
  );
  return { parent, child, run, runClientMsgId, payload, dispatchSeq: String(payload.dispatchSeq),
    workerRunId: randomUUID(), scopeKey: input.context_exclusion_snapshot.scopeKey };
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
    // S8 门禁语义：无送达协议的旧 Worker 必须在直发前拦住带排除任务。
    await f.disconnect();
    await f.connect();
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
    // 两类有效排除都为空时等同未携带排除，不再冻结空快照。
    expect(f.runs()[0].payload?.contextExclusion).toBeUndefined();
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
    // 另一安装仅空闲时不再阻止离线偏好保存；只有确实占用同一项目才拒绝。
    const otherIdle = await f.request('PUT', `${base}/context/exclusions`, { scopeKey, expectedRevision: '0', sessionExcludedIds: [] });
    expect(otherIdle.statusCode, otherIdle.body).toBe(200);
    expect(otherIdle.json().data).toEqual({ revision: '1', sessionExcludedIds: [] });
  });
}, 30_000);

it('A7 离线偏好与版本化排队按同一项目实际占用判断，所属安装恢复后按冻结快照派发', async () => {
  await withFixture(async (f) => {
    const { id, base } = await f.session();
    const initial = await f.scope(base);
    const scopeKey = initial.scopeKey;
    await f.disconnect();

    // ① 另一安装空闲：项目所属安装离线，偏好保存与版本化离线排队均成功。
    await f.connect(1, randomUUID(), { authorizedDirs: [] });
    const pref1 = await f.request('PUT', `${base}/context/exclusions`, {
      scopeKey, expectedRevision: '0', sessionExcludedIds: ['project.hint:agents'],
    });
    expect(pref1.statusCode, pref1.body).toBe(200);
    expect(pref1.json().data).toEqual({ revision: '1', sessionExcludedIds: ['project.hint:agents'] });
    const firstMessage = {
      clientMsgId: randomUUID(), content: '离线排队一', workflowSkill: 'wf-execute',
      contextExclusion: { scopeKey, prefsRevision: '1', onceExcludedIds: ['builtin.skill:wf-execute'] },
    };
    const firstQueue = await f.request('POST', `${base}/send-queue`, firstMessage);
    expect(firstQueue.statusCode, firstQueue.body).toBe(201);
    expect(await f.hub.dbContext.query(
      'SELECT context_exclusion_snapshot FROM code_send_queue WHERE code_session_id=$1 AND client_msg_id=$2',
      [id, firstMessage.clientMsgId]
    )).toEqual([{ context_exclusion_snapshot: { v: 1, scopeKey,
      onceExcludedIds: ['builtin.skill:wf-execute'], sessionExcludedIds: ['project.hint:agents'] } }]);

    // ② 另一安装运行其他项目：仍不占用当前项目，偏好与离线排队继续成功。
    const otherRepo = path.join(f.repo, '..', `other-project-${randomUUID().slice(0, 8)}`);
    await mkdir(otherRepo);
    const otherProject = await f.request('POST', '/api/v1/code/projects', { name: 'Other project', absPath: otherRepo });
    expect(otherProject.statusCode, otherProject.body).toBe(201);
    const otherSession = await f.request('POST', '/api/v1/code/sessions', {
      projectId: otherProject.json().data.id, agentId: 'codex', workflowSkill: 'wf-execute',
    });
    expect(otherSession.statusCode, otherSession.body).toBe(201);
    await f.hub.dbContext.query("UPDATE code_sessions SET status='running', active_run_id='other-run' WHERE id=$1",
      [otherSession.json().data.id]);
    const pref2 = await f.request('PUT', `${base}/context/exclusions`, {
      scopeKey, expectedRevision: '1', sessionExcludedIds: ['builtin.general'],
    });
    expect(pref2.statusCode, pref2.body).toBe(200);
    const secondMessage = {
      clientMsgId: randomUUID(), content: '离线排队二', workflowSkill: 'wf-execute',
      contextExclusion: { scopeKey, prefsRevision: '2', onceExcludedIds: ['project.hint:agents'] },
    };
    const secondQueue = await f.request('POST', `${base}/send-queue`, secondMessage);
    expect(secondQueue.statusCode, secondQueue.body).toBe(201);
    expect(await f.hub.dbContext.query(
      'SELECT context_exclusion_snapshot FROM code_send_queue WHERE code_session_id=$1 AND client_msg_id=$2',
      [id, secondMessage.clientMsgId]
    )).toEqual([{ context_exclusion_snapshot: { v: 1, scopeKey,
      onceExcludedIds: ['project.hint:agents'], sessionExcludedIds: ['builtin.general'] } }]);

    // ③ 权威记录确实把当前在线外来安装绑定到同一项目 ID 时，仍拒绝偏好与版本化排队。
    const foreignNodeId = f.hub.workerHub.getActiveNodeId();
    expect(foreignNodeId).toBeTruthy();
    const [cacheOwner] = await f.hub.dbContext.query<{ worker_node_id: string }>(
      'SELECT worker_node_id FROM code_session_context_cache WHERE code_session_id=$1', [id]
    );
    expect(cacheOwner?.worker_node_id).toBeTruthy();
    await f.hub.dbContext.query('UPDATE code_session_context_cache SET worker_node_id=$2 WHERE code_session_id=$1',
      [id, foreignNodeId]);
    const blockedPref = await f.request('PUT', `${base}/context/exclusions`, {
      scopeKey, expectedRevision: '2', sessionExcludedIds: ['project.hint:agents'],
    });
    expect(blockedPref.statusCode).toBe(409);
    expect(blockedPref.json().error.code).toBe('WORKER_INSTALL_MISMATCH');
    const blockedQueue = await f.request('POST', `${base}/send-queue`, {
      ...firstMessage, clientMsgId: randomUUID(),
      contextExclusion: { scopeKey, prefsRevision: '2', onceExcludedIds: [] },
    });
    expect(blockedQueue.statusCode).toBe(409);
    expect(blockedQueue.json().error.code).toBe('WORKER_INSTALL_MISMATCH');
    await f.hub.dbContext.query('UPDATE code_session_context_cache SET worker_node_id=$2 WHERE code_session_id=$1',
      [id, cacheOwner!.worker_node_id]);

    // 所属安装重新上线后，队首版本化离线任务按原冻结快照正常派发。
    await f.disconnect();
    await f.connect(1);
    await vi.waitFor(() => expect(f.runs().length).toBeGreaterThanOrEqual(1), { timeout: 10_000 });
    const run = f.runs()[0]!;
    expect(run.payload?.clientMsgId).toBe(firstMessage.clientMsgId);
    expect(run.payload?.contextExclusion).toEqual({
      v: 1, scopeKey, onceExcludedIds: ['builtin.skill:wf-execute'], sessionExcludedIds: ['project.hint:agents'],
    });
  });
}, 60_000);

it('M3-B 回执状态可补证且不倒退，假回执与旧代际被拒，重复收据幂等', async () => {
  await withFixture(async (f) => {
    const { id, base } = await f.session();
    const { scopeKey } = await f.scope(base);
    expect((await f.request('PUT', `${base}/context/exclusions`, { scopeKey, expectedRevision: '0',
      sessionExcludedIds: ['project.hint:agents'] })).statusCode).toBe(200);
    const owner = await f.client();
    const clientMsgId = randomUUID();
    const input = { clientMsgId, content: '回执测试', workflowSkill: 'wf-execute',
      contextExclusion: { scopeKey, prefsRevision: '1', onceExcludedIds: ['builtin.skill:wf-execute'] } };
    expect((await f.request('POST', `${base}/send-queue`, input)).statusCode).toBe(201);
    await vi.waitFor(() => expect(f.runs()).toHaveLength(1));
    const frame = f.runs()[0];
    const dispatchSeq = String(frame.payload?.dispatchSeq);
    const leaseToken = String(frame.payload?.leaseToken);
    expect(dispatchSeq).not.toBe('undefined');
    const runId = randomUUID();
    f.sendFrame('code.queue_ack', { sessionId: id, clientMsgId, runId, dispatchSeq, leaseToken, receiptStoreId: f.receiptStoreId });
    await vi.waitFor(async () => {
      const rows = await f.hub.dbContext.query<{ status: string; run_id: string | null }>(
        'SELECT status, run_id FROM code_send_queue WHERE code_session_id=$1 AND client_msg_id=$2', [id, clientMsgId]
      );
      expect(rows).toEqual([{ status: 'sent', run_id: runId }]);
    });
    const effectiveExcludedIds = ['builtin.skill:wf-execute', 'project.hint:agents'];
    const sendDelivery = (overrides: Record<string, unknown> = {}) => f.sendFrame('code.context.delivery', {
      v: 1, sessionId: id, clientMsgId, runId, dispatchSeq, receiptStoreId: f.receiptStoreId, scopeKey,
      delivery: { clientMsgId, state: 'delivered', effectiveExcludedIds, includedIds: ['builtin.general'],
        deliveredAt: new Date().toISOString(), reason: null },
      readEvidence: [{ itemId: 'builtin.general', at: new Date().toISOString(), purpose: 'injection' }],
      ...overrides,
    });
    const current = async () => {
      const response = await f.request('GET', `${base}/context/deliveries/${clientMsgId}`);
      expect(response.statusCode, response.body).toBe(200);
      return response.json().data as ContextDeliveryDto;
    };

    sendDelivery({ delivery: { clientMsgId, state: 'unknown', effectiveExcludedIds,
      includedIds: [], deliveredAt: null, reason: null }, readEvidence: [] });
    await vi.waitFor(async () => expect((await current()).state).toBe('unknown'));
    sendDelivery();
    await vi.waitFor(async () => expect((await current()).state).toBe('delivered'));
    // 已确认送达不能被后续 unknown 或重复收据回退。
    await vi.waitFor(() => expect(owner.filter((frame) => frame.type === 'code.context.changed' &&
      frame.payload?.clientMsgId === clientMsgId).length).toBe(2));
    const changesBefore = owner.filter(({ type }) => type === 'code.context.changed').length;
    sendDelivery({ delivery: { clientMsgId, state: 'unknown', effectiveExcludedIds,
      includedIds: [], deliveredAt: null, reason: null }, readEvidence: [] });
    sendDelivery();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect((await current()).state).toBe('delivered');
    expect(owner.filter(({ type }) => type === 'code.context.changed').length).toBe(changesBefore);

    // 错节点连接、错收据存储、错代际、错 runId、错排除集合与伪造读取证据均不改变已确认结果。
    const invalidFrames: Array<Record<string, unknown>> = [
      { dispatchSeq: '99' },
      { receiptStoreId: randomUUID() },
      { runId: randomUUID() },
      { delivery: { clientMsgId, state: 'delivered', effectiveExcludedIds: ['builtin.general'],
        includedIds: [], deliveredAt: new Date().toISOString(), reason: null } },
      { readEvidence: [{ itemId: 'builtin.skill:wf-execute', at: new Date().toISOString(), purpose: 'injection' }] },
    ];
    for (const overrides of invalidFrames) sendDelivery(overrides);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect((await current()).state).toBe('delivered');
    expect((await current()).includedIds).toEqual(['builtin.general']);
    expect((await f.request('GET', `${base}/context`)).json().data.latestDelivery.state).toBe('delivered');
  });
}, 30_000);

async function withRealWorker(run: (fixture: Awaited<ReturnType<typeof makeRealWorkerFixture>>) => Promise<void>) {
  const home = await mkdtemp(path.join(tmpdir(), 'nbot-context-delivery-real-'));
  vi.stubEnv('NBOT_HOME', home);
  let fixture: Awaited<ReturnType<typeof makeRealWorkerFixture>> | undefined;
  try {
    fixture = await makeRealWorkerFixture(home);
    await run(fixture);
  } finally {
    try { await fixture?.cleanup(); } finally {
      vi.unstubAllEnvs();
      await rm(home, { recursive: true, force: true });
    }
  }
}

/** 真实 Hub + 真实 WorkerClient + 原生/旧适配器替身：断言的最终字节来自实际接收方。 */
async function makeRealWorkerFixture(home: string) {
  const repo = path.join(home, 'repo');
  await mkdir(repo);
  await writeFile(path.join(repo, 'AGENTS.md'), '# 项目自有规则\n- 提交前必须运行检查\n');
  await writeFile(path.join(repo, 'CLAUDE.md'), '# 外部助手原生规则\n- Run checks before committing\n');
  const beforeRules = {
    agents: await readFile(path.join(repo, 'AGENTS.md'), 'utf8'),
    claude: await readFile(path.join(repo, 'CLAUDE.md'), 'utf8'),
  };
  const configuredDatabaseUrl = await dispatchDatabaseUrl();
  const databaseUrl = configuredDatabaseUrl === 'pglite://memory'
    ? `pglite://${path.join(home, 'db')}` : configuredDatabaseUrl;
  const workerToken = randomUUID();
  const installId = randomUUID();
  const hub = await createApp({ databaseUrl, jwtSecret: randomUUID(), workerToken, masterKey: randomUUID(),
    logger: false, enableBackupScheduler: false, workerGraceMs: 60 });
  const address = (await hub.app.listen({ host: '127.0.0.1', port: 0 })).replace(/^http/, 'ws');
  const sockets = new Set<WebSocket>();
  const cleanup: Array<() => Promise<unknown> | void> = [];
  cleanup.push(() => hub.close());

  const setup = await hub.app.inject({ method: 'POST', url: '/api/v1/auth/setup-owner', payload: {
    username: 'delivery_real_owner', displayName: 'Owner', password: `Test-${randomUUID()}`,
  } });
  expect(setup.statusCode).toBe(201);
  const ownerToken: string = setup.json().data.accessToken;
  const request = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: object, token = ownerToken) =>
    hub.app.inject({ method, url, payload, headers: { authorization: `Bearer ${token}` } });
  const invite = await request('POST', '/api/v1/family/invites', { maxUses: 1 });
  const family = await request('POST', '/api/v1/auth/join-invite', { username: 'delivery_real_family', displayName: 'Family',
    password: `Test-${randomUUID()}`, inviteCode: invite.json().data.code });
  expect(family.statusCode).toBe(201);
  const familyToken: string = family.json().data.accessToken;

  const nativeSends: string[] = [];
  const nativeResumes: string[] = [];
  const nativeRuntime: AgentRuntime = {
    id: 'codex', runtimeKind: 'codex-app-server', implementation: 'delivery-real-native',
    async detect() { return { ready: true }; },
    async openSession() {
      return makeSession(`${installId}-native-${nativeSends.length + 1}`);
    },
    async resumeSession(ref) { nativeResumes.push(ref); return makeSession(ref); },
    async listCapabilities() {
      return buildDefaultCapabilities({ agentId: 'codex', runtimeKind: 'codex-app-server',
        implementation: 'delivery-real-native', providerLabel: 'Fixture', supportsResume: true });
    },
  };
  function makeSession(externalRef: string) {
    return {
      runtimeKind: 'codex-app-server' as const,
      implementation: 'delivery-real-native',
      externalRef,
      async *send(input: { text: string; onAccepted?: () => void }) {
        nativeSends.push(input.text);
        input.onAccepted?.();
        yield normalizeAgentEvent({ kind: 'done', content: '助手完成' });
      },
      async setOptions() {},
      async respondApproval() {},
      async cancel() {},
      async close() {},
    };
  }
  const legacySends: string[] = [];
  const legacyAdapter: CodingAgentAdapter = {
    id: 'agy', displayName: 'agy', preferredTransport: 'acp',
    async detect() { return { id: 'agy', name: 'agy', ready: true, transport: 'acp' }; },
    async *runTurn(ctx) {
      legacySends.push(ctx.prompt);
      yield { kind: 'done' as const, content: '旧适配器完成', externalSessionRef: 'legacy-ref' };
    },
  };
  const worker = createWorkerRuntime({
    hubWsUrl: `${address}/ws/worker`, workerToken, nodeKey: 'delivery-real-worker', installId,
    nbotHome: path.join(home, 'worker'), authorizedDirs: [repo], reconnectBaseDelayMs: 60_000,
    heartbeatIntervalMs: 60_000, runtimes: [nativeRuntime], adapterOverrides: { agy: legacyAdapter },
  });
  cleanup.push(() => worker.stop());
  await worker.start();
  await vi.waitFor(() => expect(hub.workerHub.captureCodeContextConnection()).not.toBeNull(), { timeout: 30_000 });

  const openClient = async (token = ownerToken) => {
    const ws = new WebSocket(`${address}/ws/client`);
    sockets.add(ws);
    const frames: Frame[] = [];
    ws.on('message', (raw) => frames.push(JSON.parse(raw.toString()) as Frame));
    await new Promise<void>((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
    ws.send(JSON.stringify({ type: 'auth', token }));
    await vi.waitFor(() => expect(frames.some(({ type }) => type === 'ws.connected')).toBe(true));
    return frames;
  };
  cleanup.push(() => { for (const socket of sockets) socket.terminate(); });
  const project = await request('POST', '/api/v1/code/projects', { name: 'Delivery real', absPath: repo });
  expect(project.statusCode).toBe(201);
  const projectId: string = project.json().data.id;
  const session = async (agentId = 'codex') => {
    const response = await request('POST', '/api/v1/code/sessions', { projectId, agentId, workflowSkill: 'wf-execute' });
    expect(response.statusCode).toBe(201);
    const id: string = response.json().data.id;
    return { id, base: `/api/v1/code/sessions/${id}` };
  };
  const scope = async (base: string): Promise<CodeSessionContext> => {
    const response = await request('POST', `${base}/context/scan`);
    expect(response.statusCode, response.body).toBe(200);
    return response.json().data;
  };
  const delivery = async (base: string, clientMsgId: string): Promise<ContextDeliveryDto> => {
    const response = await request('GET', `${base}/context/deliveries/${clientMsgId}`);
    expect(response.statusCode, response.body).toBe(200);
    return response.json().data;
  };
  const waitTurnDone = async (sessionId: string, clientMsgId: string) => {
    await vi.waitFor(async () => {
      const rows = await hub.dbContext.query<{ status: string }>(
        'SELECT status FROM code_turn_runs WHERE code_session_id=$1 AND client_msg_id=$2', [sessionId, clientMsgId]
      );
      expect(rows).toEqual([{ status: 'done' }]);
    }, { timeout: 20_000 });
  };
  return { hub, repo, beforeRules, request, familyToken, openClient, projectId, session, scope, delivery,
    nativeSends, nativeResumes, legacySends, waitTurnDone,
    cleanup: async () => { for (const dispose of cleanup.reverse()) await dispose(); } };
}

it('M3-B/C 真实 Worker 送达：首条排除技能与路径、后条恢复技能仍排路径，其他会话与原生读取互不影响', async () => {
  await withRealWorker(async (f) => {
    const owner = await f.openClient();
    const family = await f.openClient(f.familyToken);
    const first = await f.session();
    const other = await f.session();
    const scanned = await f.scope(first.base);
    const scopeKey = scanned.scopeKey;
    expect(scanned.snapshot?.files.find(({ id }) => id === 'rule:CLAUDE.md')?.read).toMatchObject({ purpose: 'scan' });
    expect(scanned.addons.map(({ id }) => id)).toContain('project.hint:agents');
    expect(scanned.addons.map(({ id }) => id)).not.toContain('project.hint:claude');
    expect((await f.request('PUT', `${first.base}/context/exclusions`, { scopeKey, expectedRevision: '0',
      sessionExcludedIds: ['project.hint:agents'] })).statusCode).toBe(200);

    const firstInput = { clientMsgId: randomUUID(), content: '第一条：核对排除', workflowSkill: 'wf-execute',
      contextExclusion: { scopeKey, prefsRevision: '1', onceExcludedIds: ['builtin.skill:wf-execute'] } };
    const queued = await f.request('POST', `${first.base}/send-queue`, firstInput);
    expect(queued.statusCode, queued.body).toBe(201);
    await vi.waitFor(() => expect(f.nativeSends).toHaveLength(1), { timeout: 30_000 });
    expect(f.nativeSends[0]).not.toContain('【指定工作流技能规范：wf-execute');
    expect(f.nativeSends[0]).not.toContain('已存在自有规则文件（AGENTS.md');
    expect(f.nativeSends[0]).toContain('【通用工程与表达底线】');
    expect(f.nativeSends[0]).toContain('第一条：核对排除');
    await vi.waitFor(async () => {
      expect((await f.delivery(first.base, firstInput.clientMsgId)).state).toBe('delivered');
    }, { timeout: 10_000 });
    const firstDelivery = await f.delivery(first.base, firstInput.clientMsgId);
    expect(firstDelivery).toMatchObject({ state: 'delivered', effectiveExcludedIds: ['builtin.skill:wf-execute', 'project.hint:agents'],
      includedIds: ['builtin.general'], deliveredAt: expect.any(String), reason: null });
    expect(JSON.stringify(firstDelivery)).not.toContain(f.repo);
    await vi.waitFor(() => expect(owner).toContainEqual(expect.objectContaining({ type: 'code.context.changed',
      payload: { sessionId: first.id, scopeKey, change: 'delivery', clientMsgId: firstInput.clientMsgId } })));
    expect(family.some(({ type }) => type === 'code.context.changed')).toBe(false);
    await f.waitTurnDone(first.id, firstInput.clientMsgId);

    const contextAfterFirst = await f.request('GET', `${first.base}/context`);
    expect(contextAfterFirst.statusCode).toBe(200);
    const afterFirst = contextAfterFirst.json().data as CodeSessionContext;
    expect(afterFirst.addons).toContainEqual(expect.objectContaining({ id: 'builtin.general',
      read: { purpose: 'injection', lastReadAt: expect.any(String) } }));
    expect(afterFirst.addons.find(({ id }) => id === 'project.hint:agents')?.read).toBeNull();
    expect(afterFirst.snapshot?.files.find(({ id }) => id === 'rule:CLAUDE.md')?.read)
      .toMatchObject({ purpose: 'scan' });

    const secondInput = { clientMsgId: randomUUID(), content: '第二条：恢复技能', workflowSkill: 'wf-execute',
      contextExclusion: { scopeKey, prefsRevision: '1', onceExcludedIds: [] } };
    const direct = await f.request('POST', `${first.base}/messages`, secondInput);
    expect(direct.statusCode, direct.body).toBe(201);
    await vi.waitFor(() => expect(f.nativeSends).toHaveLength(2), { timeout: 30_000 });
    expect(f.nativeSends[1]).toContain('【指定工作流技能规范：wf-execute');
    expect(f.nativeSends[1]).not.toContain('已存在自有规则文件（AGENTS.md');
    await vi.waitFor(async () => {
      expect((await f.delivery(first.base, secondInput.clientMsgId)).state).toBe('delivered');
    }, { timeout: 10_000 });
    const secondDelivery = await f.delivery(first.base, secondInput.clientMsgId);
    expect(secondDelivery).toMatchObject({ state: 'delivered', effectiveExcludedIds: ['project.hint:agents'],
      includedIds: ['builtin.skill:wf-execute', 'builtin.general'], reason: null });
    await f.waitTurnDone(first.id, secondInput.clientMsgId);

    const otherInput = { clientMsgId: randomUUID(), content: '另一个会话正常发送', workflowSkill: 'wf-execute' };
    expect((await f.request('POST', `${other.base}/messages`, otherInput)).statusCode).toBe(201);
    await vi.waitFor(() => expect(f.nativeSends).toHaveLength(3), { timeout: 30_000 });
    expect(f.nativeSends[2]).toContain('已存在自有规则文件（AGENTS.md');
    const noDelivery = await f.request('GET', `${other.base}/context/deliveries/${otherInput.clientMsgId}`);
    expect(noDelivery.statusCode).toBe(404);
    await f.waitTurnDone(other.id, otherInput.clientMsgId);

    for (const invalid of [['rule:CLAUDE.md'], ['project.hint:claude']]) {
      const put = await f.request('PUT', `${first.base}/context/exclusions`, { scopeKey, expectedRevision: '1', sessionExcludedIds: invalid });
      expect(put.statusCode).toBe(422);
      expect(put.json().error.code).toBe('CONTEXT_EXCLUSION_INVALID');
      const input = { clientMsgId: randomUUID(), content: '非法排除', workflowSkill: 'wf-execute',
        contextExclusion: { scopeKey, prefsRevision: '1', onceExcludedIds: invalid } };
      expect((await f.request('POST', `${first.base}/messages`, input)).statusCode).toBe(422);
      expect((await f.request('POST', `${first.base}/send-queue`, input)).statusCode).toBe(422);
    }
    expect((await f.request('GET', `${first.base}/context/deliveries/${firstInput.clientMsgId}`, undefined, f.familyToken)).statusCode).toBe(403);
    expect((await f.request('GET', `${first.base}/context`, undefined, f.familyToken)).statusCode).toBe(403);

    // 排除 NBot 路径提示不会删除仓库文件，也不会把外部助手原生读取误记为 NBot 读取。
    expect(await readFile(path.join(f.repo, 'AGENTS.md'), 'utf8')).toBe(f.beforeRules.agents);
    expect(await readFile(path.join(f.repo, 'CLAUDE.md'), 'utf8')).toBe(f.beforeRules.claude);
    expect(firstDelivery.effectiveExcludedIds).not.toContain('rule:CLAUDE.md');
    expect([...firstDelivery.includedIds, ...(secondDelivery.includedIds ?? [])]).not.toContain('rule:CLAUDE.md');
  });
}, 120_000);

it('M3-B 自动生成与恢复补派仍携带冻结选择，真实送达后才显示已送达', async () => {
  await withRealWorker(async (f) => {
    const parent = await f.session();
    const child = await f.session();
    const childContext = await f.scope(child.base);
    expect((await f.request('PUT', `${child.base}/context/exclusions`, { scopeKey: childContext.scopeKey,
      expectedRevision: '0', sessionExcludedIds: ['builtin.general'] })).statusCode).toBe(200);
    await f.hub.dbContext.query('UPDATE code_sessions SET parent_session_id=$2,root_session_id=$2 WHERE id=$1',
      [child.id, parent.id]);
    const [run] = await f.hub.dbContext.query<{ id: string }>(`INSERT INTO code_subagent_runs
      (parent_session_id,child_session_id,title,prompt,idempotency_key) VALUES ($1,$2,'fixture','自动生成任务',$3)
      RETURNING id`, [parent.id, child.id, randomUUID()]);
    expect(await f.hub.subagentOrchestrator.dispatchReadyChildren(parent.id)).toBe(1);
    await vi.waitFor(() => expect(f.nativeSends).toHaveLength(1), { timeout: 30_000 });
    expect(f.nativeSends[0]).toContain('【指定工作流技能规范：wf-execute');
    expect(f.nativeSends[0]).not.toContain('【通用工程与表达底线】');
    const runClientMsgId = `subagent-run:${run.id}`;
    await vi.waitFor(async () => {
      expect((await f.delivery(child.base, runClientMsgId)).state).toBe('delivered');
    }, { timeout: 10_000 });
    const generatedDelivery = await f.delivery(child.base, runClientMsgId);
    expect(generatedDelivery).toMatchObject({ state: 'delivered', effectiveExcludedIds: ['builtin.general'], reason: null });
    expect(generatedDelivery.includedIds).toContain('builtin.skill:wf-execute');
    expect(generatedDelivery.includedIds).not.toContain('builtin.general');
    await f.waitTurnDone(child.id, runClientMsgId);

    const recovering = await f.session();
    const recoveryContext = await f.scope(recovering.base);
    expect((await f.request('PUT', `${recovering.base}/context/exclusions`, { scopeKey: recoveryContext.scopeKey,
      expectedRevision: '0', sessionExcludedIds: ['project.hint:agents'] })).statusCode).toBe(200);
    await f.hub.dbContext.query(`UPDATE code_sessions SET status='interrupted_offline',
      external_session_ref='recovery-native-ref', recovery_status='pending', worktree_status='none' WHERE id=$1`,
    [recovering.id]);
    const recoveryTask = { clientMsgId: randomUUID(), content: '恢复后补派', workflowSkill: 'wf-execute',
      contextExclusion: { scopeKey: recoveryContext.scopeKey, prefsRevision: '1', onceExcludedIds: [] } };
    expect((await f.request('POST', `${recovering.base}/send-queue`, recoveryTask)).statusCode).toBe(201);
    const recovered = await f.request('POST', `${recovering.base}/recovery/confirm`);
    expect(recovered.statusCode, recovered.body).toBe(200);
    expect(recovered.json().data.status).toBe('recovered');
    await vi.waitFor(() => expect(f.nativeResumes).toHaveLength(1), { timeout: 20_000 });
    await vi.waitFor(() => expect(f.nativeSends.some((prompt) => prompt.includes('恢复后补派'))).toBe(true),
      { timeout: 30_000 });
    const recoveryPrompt = f.nativeSends.find((prompt) => prompt.includes('恢复后补派'))!;
    expect(recoveryPrompt).not.toContain('已存在自有规则文件（AGENTS.md');
    await vi.waitFor(async () => {
      expect((await f.delivery(recovering.base, recoveryTask.clientMsgId)).state).toBe('delivered');
    }, { timeout: 10_000 });
    expect(await f.delivery(recovering.base, recoveryTask.clientMsgId)).toMatchObject({
      state: 'delivered', effectiveExcludedIds: ['project.hint:agents'], reason: null,
    });
  });
}, 120_000);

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
    // 自动生成任务同样只能在支持送达协议的 Worker 上执行。
    await f.disconnect();
    await f.connect();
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

it('M3-B 直发预占后同安装旧协议重连，最终终检阻断且释放预占、零发帧', async () => {
  await withFixture(async (f) => {
    const { id, base } = await f.session();
    const { scopeKey } = await f.scope(base);
    const input = { clientMsgId: randomUUID(), content: '旧协议重连', workflowSkill: 'wf-execute',
      contextExclusion: { scopeKey, prefsRevision: '0', onceExcludedIds: ['builtin.skill:wf-execute'] } };
    const originalQuery = f.hub.dbContext.query.bind(f.hub.dbContext);
    let switched = false;
    (f.hub.dbContext as unknown as { query: unknown }).query = async (sql: string, params?: unknown[]) => {
      if (!switched && typeof sql === 'string' && sql.includes('code_session_handoffs')) {
        switched = true;
        await f.disconnect();
        await f.connect();
      }
      return originalQuery(sql, params);
    };
    try {
      const response = await f.request('POST', `${base}/messages`, input);
      expect(switched).toBe(true);
      expect(response.statusCode).toBe(409);
      expect(f.runs().filter((frame) => frame.payload?.clientMsgId === input.clientMsgId)).toEqual([]);
      const rows = await f.hub.dbContext.query<{ dispatch_transport_state: string; dispatch_seq: string | null;
        context_exclusion_snapshot: unknown }>(`SELECT dispatch_transport_state, dispatch_seq::text, context_exclusion_snapshot
          FROM code_messages WHERE code_session_id=$1 AND client_msg_id=$2`, [id, input.clientMsgId]);
      expect(rows[0]).toMatchObject({ dispatch_transport_state: 'unstarted', dispatch_seq: null });
      expect(rows[0]?.context_exclusion_snapshot).not.toBeNull();
    } finally {
      (f.hub.dbContext as unknown as { query: unknown }).query = originalQuery;
    }
  });
}, 60_000);

it('M3-B 队列领取后切换工作目录不发送，返还队列并保留阻断状态与重试预算', async () => {
  await withFixture(async (f) => {
    const { id, base } = await f.session();
    const { scopeKey } = await f.scope(base);
    const switchedDir = path.join(f.repo, 'switched-tree');
    await mkdir(switchedDir);
    const input = { clientMsgId: randomUUID(), content: '领取后换目录', workflowSkill: 'wf-execute',
      contextExclusion: { scopeKey, prefsRevision: '0', onceExcludedIds: ['builtin.skill:wf-execute'] } };
    const originalQuery = f.hub.dbContext.query.bind(f.hub.dbContext);
    let switched = false;
    (f.hub.dbContext as unknown as { query: unknown }).query = async (sql: string, params?: unknown[]) => {
      if (!switched && typeof sql === 'string' && sql.includes('code_session_handoffs')) {
        switched = true;
        await originalQuery("UPDATE code_sessions SET worktree_path=$2, worktree_status='ready' WHERE id=$1", [id, switchedDir]);
      }
      return originalQuery(sql, params);
    };
    try {
      const response = await f.request('POST', `${base}/send-queue`, input);
      expect(switched).toBe(true);
      expect(response.statusCode).toBe(201);
      expect(f.runs().filter((frame) => frame.payload?.clientMsgId === input.clientMsgId)).toEqual([]);
      const [row] = await f.hub.dbContext.query<{ status: string; attempts: number; context_delivery: unknown }>(
        'SELECT status, attempts, context_delivery FROM code_send_queue WHERE code_session_id=$1 AND client_msg_id=$2',
        [id, input.clientMsgId]);
      expect(row).toMatchObject({ status: 'queued', attempts: 0 });
      expect(row?.context_delivery).toMatchObject({ state: 'blocked', reason: 'CONTEXT_SCOPE_CHANGED' });
      const active = await f.request('GET', `${base}/send-queue`);
      expect(active.json().data.items).toContainEqual(expect.objectContaining({
        clientMsgId: input.clientMsgId, status: 'queued',
        contextDelivery: expect.objectContaining({ state: 'blocked', reason: 'CONTEXT_SCOPE_CHANGED' }),
      }));
    } finally {
      (f.hub.dbContext as unknown as { query: unknown }).query = originalQuery;
    }
  });
}, 60_000);

it('M3-B 运输回执后未交助手证明保留活动队列、可取消墓碑并拒绝未知/伪造/迟到帧', async () => {
  await withFixture(async (f) => {
    const { id, base } = await f.session();
    const { scopeKey } = await f.scope(base);
    expect((await f.request('PUT', `${base}/context/exclusions`, { scopeKey, expectedRevision: '0',
      sessionExcludedIds: ['project.hint:agents'] })).statusCode).toBe(200);
    const input = { clientMsgId: randomUUID(), content: '阻断取消重提', workflowSkill: 'wf-execute',
      contextExclusion: { scopeKey, prefsRevision: '1', onceExcludedIds: ['builtin.skill:wf-execute'] } };
    const queued = await f.request('POST', `${base}/send-queue`, input);
    expect(queued.statusCode).toBe(201);
    const item = queued.json().data as { id: string };
    await vi.waitFor(() => expect(f.runs()).toHaveLength(1));
    const frame = f.runs()[0]!;
    const dispatchSeq = String(frame.payload?.dispatchSeq);
    const leaseToken = String(frame.payload?.leaseToken);
    const runId = randomUUID();
    f.sendFrame('code.queue_ack', { sessionId: id, clientMsgId: input.clientMsgId, runId, dispatchSeq, leaseToken,
      receiptStoreId: f.receiptStoreId });
    const queueRow = async () => (await f.hub.dbContext.query<{ status: string; context_delivery: unknown }>(
      'SELECT status, context_delivery FROM code_send_queue WHERE id=$1', [item.id]))[0];
    await vi.waitFor(async () => expect((await queueRow())?.status).toBe('sent'));
    const basePayload = { v: 1, sessionId: id, clientMsgId: input.clientMsgId, runId, dispatchSeq,
      receiptStoreId: f.receiptStoreId, scopeKey };
    const blockedDelivery = { clientMsgId: input.clientMsgId, state: 'blocked',
      effectiveExcludedIds: ['builtin.skill:wf-execute', 'project.hint:agents'], includedIds: [],
      deliveredAt: null, reason: 'CONTEXT_EXCLUSION_UNSUPPORTED' };
    const proof = { v: 1, notSubmittedToAssistant: true, reason: 'CONTEXT_EXCLUSION_UNSUPPORTED' };
    const deliveryState = async () => (await f.request('GET', `${base}/context/deliveries/${input.clientMsgId}`)).json().data.state;

    f.sendFrame('code.context.delivery', { ...basePayload, delivery: {
      clientMsgId: input.clientMsgId, state: 'unknown',
      effectiveExcludedIds: ['builtin.skill:wf-execute', 'project.hint:agents'], includedIds: [],
      deliveredAt: null, reason: null }, readEvidence: [] });
    await vi.waitFor(async () => expect(await deliveryState()).toBe('unknown'));
    expect((await f.request('DELETE', `${base}/send-queue/${item.id}`)).json().data.deleted).toBe(false);

    f.sendFrame('code.context.delivery', { ...basePayload, delivery: blockedDelivery, readEvidence: [] });
    await vi.waitFor(async () => expect(await deliveryState()).toBe('blocked'));
    expect((await queueRow())?.status).toBe('sent');
    expect((await f.request('DELETE', `${base}/send-queue/${item.id}`)).json().data.deleted).toBe(false);

    for (const forged of [
      { dispatchSeq: '999' },
      { runId: randomUUID() },
      { receiptStoreId: randomUUID() },
      { notSubmittedToAssistant: { ...proof, v: 2 } },
      { notSubmittedToAssistant: { ...proof, reason: 'CONTEXT_SCOPE_CHANGED' } },
    ]) {
      f.sendFrame('code.context.delivery', { ...basePayload, delivery: blockedDelivery, readEvidence: [],
        notSubmittedToAssistant: proof, ...forged });
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect((await queueRow())?.status).toBe('sent');

    f.sendFrame('code.context.delivery', { ...basePayload, delivery: blockedDelivery, readEvidence: [],
      notSubmittedToAssistant: proof });
    await vi.waitFor(async () => {
      const row = await queueRow();
      expect(row?.status).toBe('queued');
      expect(row?.context_delivery).toMatchObject({ state: 'blocked', reason: 'CONTEXT_EXCLUSION_UNSUPPORTED' });
    });
    const active = await f.request('GET', `${base}/send-queue`);
    expect(active.json().data.items).toContainEqual(expect.objectContaining({
      id: item.id, status: 'queued',
      contextDelivery: expect.objectContaining({ state: 'blocked', reason: 'CONTEXT_EXCLUSION_UNSUPPORTED' }),
    }));
    expect(await f.hub.codeSendDispatcher.dispatchNext(id)).toBe('blocked');
    expect(f.runs()).toHaveLength(1);

    const canceled = await f.request('DELETE', `${base}/send-queue/${item.id}`);
    expect(canceled.json().data).toMatchObject({ deletedId: item.id, deleted: true, status: 'deleted' });
    const replay = await f.request('POST', `${base}/send-queue`, input);
    expect(replay.statusCode).toBe(200);
    expect(replay.json().data).toMatchObject({ id: item.id, status: 'canceled', contextDelivery: { state: 'cancelled' } });
    expect((await f.request('DELETE', `${base}/send-queue/${item.id}`)).json().data).toMatchObject({
      deleted: false, status: 'canceled',
    });

    // 取消后原代际的运输回执、阻断证明和迟到终态/送达都不得再复活为 sent。
    f.sendFrame('code.queue_ack', { sessionId: id, clientMsgId: input.clientMsgId, runId, dispatchSeq, leaseToken,
      receiptStoreId: f.receiptStoreId });
    f.sendFrame('code.context.delivery', { ...basePayload, delivery: blockedDelivery, readEvidence: [],
      notSubmittedToAssistant: proof });
    f.sendFrame('code.stream', { sessionId: id, runId, clientMsgId: input.clientMsgId, dispatchSeq,
      eventId: 'late-canceled-done', kind: 'done', content: '迟到终态' });
    f.sendFrame('code.context.delivery', { ...basePayload, delivery: {
      clientMsgId: input.clientMsgId, state: 'delivered',
      effectiveExcludedIds: ['builtin.skill:wf-execute', 'project.hint:agents'], includedIds: ['builtin.general'],
      deliveredAt: new Date().toISOString(), reason: null }, readEvidence: [] });
    await new Promise((resolve) => setTimeout(resolve, 120));
    const tombstone = await queueRow();
    expect(tombstone?.status).toBe('canceled');
    expect(tombstone?.context_delivery).toMatchObject({ state: 'cancelled' });

    const nextInput = { ...input, clientMsgId: randomUUID(), content: '新 ID 重提' };
    const next = await f.request('POST', `${base}/send-queue`, nextInput);
    expect(next.statusCode).toBe(201);
    expect(next.json().data.id).not.toBe(item.id);
    await vi.waitFor(() => expect(f.runs()).toHaveLength(2));
  });
}, 60_000);

it('M3-B 阻断证明先于运输回执乱序到达仍闭锁，迟到回执与重复补报幂等', async () => {
  await withFixture(async (f) => {
    const { id, base } = await f.session();
    const { scopeKey } = await f.scope(base);
    const input = { clientMsgId: randomUUID(), content: '乱序阻断', workflowSkill: 'wf-execute',
      contextExclusion: { scopeKey, prefsRevision: '0', onceExcludedIds: ['builtin.skill:wf-execute'] } };
    const queued = await f.request('POST', `${base}/send-queue`, input);
    expect(queued.statusCode).toBe(201);
    const item = queued.json().data as { id: string };
    await vi.waitFor(() => expect(f.runs()).toHaveLength(1));
    const frame = f.runs()[0]!;
    const dispatchSeq = String(frame.payload?.dispatchSeq);
    const leaseToken = String(frame.payload?.leaseToken);
    const runId = randomUUID();
    const proof = { v: 1, notSubmittedToAssistant: true, reason: 'CONTEXT_EXCLUSION_UNSUPPORTED' };
    const delivery = { clientMsgId: input.clientMsgId, state: 'blocked',
      effectiveExcludedIds: ['builtin.skill:wf-execute'], includedIds: [], deliveredAt: null,
      reason: 'CONTEXT_EXCLUSION_UNSUPPORTED' };
    const payload = { v: 1, sessionId: id, clientMsgId: input.clientMsgId, runId, dispatchSeq,
      receiptStoreId: f.receiptStoreId, scopeKey, delivery, readEvidence: [], notSubmittedToAssistant: proof };
    const row = async () => (await f.hub.dbContext.query<{ status: string; context_delivery: unknown }>(
      'SELECT status, context_delivery FROM code_send_queue WHERE id=$1', [item.id]))[0];

    // 阻断证明先到（此时尚无 queue_ack/run 记录）也要闭锁并恢复队列。
    f.sendFrame('code.context.delivery', payload);
    await vi.waitFor(async () => {
      expect((await row())?.status).toBe('queued');
      expect((await row())?.context_delivery).toMatchObject({ state: 'blocked' });
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    // 迟到的运输回执不得重新标 sent。
    f.sendFrame('code.queue_ack', { sessionId: id, clientMsgId: input.clientMsgId, runId, dispatchSeq,
      leaseToken, receiptStoreId: f.receiptStoreId });
    // 重复补报证明保持幂等，不重复广播或改动队列内容。
    const owner = await f.client();
    f.sendFrame('code.context.delivery', payload);
    await new Promise((resolve) => setTimeout(resolve, 120));
    const current = await row();
    expect(current?.status).toBe('queued');
    expect(current?.context_delivery).toMatchObject({ state: 'blocked', reason: 'CONTEXT_EXCLUSION_UNSUPPORTED' });
    expect(owner.filter((frame) => frame.type === 'code.context.changed').length).toBe(0);
    const canceled = await f.request('DELETE', `${base}/send-queue/${item.id}`);
    expect(canceled.json().data).toMatchObject({ deletedId: item.id, deleted: true });
  });
}, 60_000);

it('M3-B 真实 Worker 运输回执后阻断证明可取消原条目并以新 ID 重提', async () => {
  await withRealWorker(async (f) => {
    const session = await f.session();
    const scanned = await f.scope(session.base);
    await f.hub.dbContext.query(
      `INSERT INTO code_session_handoffs (code_session_id, from_agent_id, to_agent_id, summary_text, created_at)
       VALUES ($1, 'codex', 'codex', '旧 NBot 交接摘要', NOW() + INTERVAL '10 seconds')`, [session.id]);
    const input = { clientMsgId: randomUUID(), content: '真实阻断取消重提', workflowSkill: 'wf-execute',
      contextExclusion: { scopeKey: scanned.scopeKey, prefsRevision: '0', onceExcludedIds: ['builtin.skill:wf-execute'] } };
    const queued = await f.request('POST', `${session.base}/send-queue`, input);
    expect(queued.statusCode, queued.body).toBe(201);
    const item = queued.json().data as { id: string };
    await vi.waitFor(async () => {
      const [row] = await f.hub.dbContext.query<{ status: string; context_delivery: Record<string, unknown> }>(
        'SELECT status, context_delivery FROM code_send_queue WHERE id=$1', [item.id]);
      expect(row?.status).toBe('queued');
      expect(row?.context_delivery).toMatchObject({ state: 'blocked', reason: 'CONTEXT_EXCLUSION_UNSUPPORTED' });
    }, { timeout: 20_000 });
    const active = await f.request('GET', `${session.base}/send-queue`);
    expect(active.json().data.items).toContainEqual(expect.objectContaining({
      id: item.id, status: 'queued',
      contextDelivery: expect.objectContaining({ state: 'blocked', reason: 'CONTEXT_EXCLUSION_UNSUPPORTED' }),
    }));
    expect(f.nativeSends).toEqual([]);
    const canceled = await f.request('DELETE', `${session.base}/send-queue/${item.id}`);
    expect(canceled.json().data).toMatchObject({ deletedId: item.id, deleted: true });
    const replay = await f.request('POST', `${session.base}/send-queue`, input);
    expect(replay.statusCode).toBe(200);
    expect(replay.json().data).toMatchObject({ id: item.id, status: 'canceled', contextDelivery: { state: 'cancelled' } });
    await f.hub.dbContext.query('DELETE FROM code_session_handoffs WHERE code_session_id=$1', [session.id]);
    const replacement = { ...input, clientMsgId: randomUUID(), content: '取消后新 ID 重提' };
    const next = await f.request('POST', `${session.base}/send-queue`, replacement);
    expect(next.statusCode, next.body).toBe(201);
    expect(next.json().data.id).not.toBe(item.id);
    await vi.waitFor(() => expect(f.nativeSends.some((prompt) => prompt.includes('取消后新 ID 重提'))).toBe(true),
      { timeout: 30_000 });
  });
}, 120_000);

it('M3-B/C 现代 Web 空请求返回空快照，非空与损坏存量仍双入口拦截', async () => {
  await withFixture(async (f) => {
    const { id, base } = await f.session();
    const { scopeKey } = await f.scope(base);
    const emptyInput = { content: '现代 Web 空排除', clientMsgId: randomUUID(), workflowSkill: 'wf-execute',
      contextExclusion: { scopeKey, prefsRevision: '0', onceExcludedIds: [] } };
    const direct = await f.request('POST', `${base}/messages`, emptyInput);
    expect(direct.statusCode, direct.body).toBe(201);
    expect(direct.json().data.contextDelivery).toBeUndefined();
    await vi.waitFor(() => expect(f.runs()).toHaveLength(1));
    expect(f.runs()[0]!.payload?.contextExclusion).toBeUndefined();
    const [stored] = await f.hub.dbContext.query<{ context_exclusion_snapshot: unknown; context_delivery: unknown }>(
      'SELECT context_exclusion_snapshot, context_delivery FROM code_messages WHERE code_session_id=$1 AND client_msg_id=$2',
      [id, emptyInput.clientMsgId]);
    expect(stored).toEqual({ context_exclusion_snapshot: null, context_delivery: null });

    // 非空排除走旧协议时直发被拒、队列保留阻断；损坏存量在直发和队列两面均被拦截。
    await f.disconnect();
    await f.connect();
    const nonEmpty = { ...emptyInput, clientMsgId: randomUUID(), content: '非空旧协议',
      contextExclusion: { scopeKey, prefsRevision: '0', onceExcludedIds: ['builtin.skill:wf-execute'] } };
    const blockedDirect = await f.request('POST', `${base}/messages`, nonEmpty);
    expect(blockedDirect.statusCode).toBe(409);
    expect(blockedDirect.json().error.code).toBe('CONTEXT_EXCLUSION_UNSUPPORTED');
    const blockedQueue = await f.request('POST', `${base}/send-queue`, nonEmpty);
    expect(blockedQueue.statusCode).toBe(201);
    expect(blockedQueue.json().data.contextDelivery).toMatchObject({ state: 'blocked', reason: 'CONTEXT_EXCLUSION_UNSUPPORTED' });

    const corruptDirectId = randomUUID();
    await f.hub.dbContext.query(`INSERT INTO code_messages (code_session_id, sender_type, workflow_skill, workflow_mode,
        content, client_msg_id, dispatch_transport_state, dispatch_changed_at, context_exclusion_snapshot)
      VALUES ($1, 'owner', 'wf-execute', 'nbot', '损坏直发', $2, 'unstarted', NOW(), '{"v":1,"scopeKey":"broken"}'::jsonb)`,
    [id, corruptDirectId]);
    const corruptDirect = await f.request('POST', `${base}/messages`, { content: '损坏直发', clientMsgId: corruptDirectId,
      workflowSkill: 'wf-execute' });
    expect(corruptDirect.statusCode).toBe(409);
    expect(corruptDirect.json().error.code).toBe('CONTEXT_EXCLUSION_UNSUPPORTED');

    const corruptQueueId = randomUUID();
    await f.hub.dbContext.query(`INSERT INTO code_send_queue (code_session_id, client_msg_id, content, workflow_skill,
        status, position, context_exclusion_snapshot)
      VALUES ($1, $2, '损坏队列', 'wf-execute', 'queued', 99, '{"v":1,"scopeKey":"broken"}'::jsonb)`, [id, corruptQueueId]);
    const beforeRuns = f.runs().length;
    expect(await f.hub.codeSendDispatcher.dispatchNext(id)).toBe('blocked');
    expect(f.runs().length).toBe(beforeRuns);
  });
}, 60_000);

it('M3-B 空 JSON 历史快照不拦截父子追问，非空与损坏快照仍拦截', async () => {
  await withFixture(async (f) => {
    const parent = await f.session();
    const child = await f.session();
    const { scopeKey } = await f.scope(child.base);
    await f.hub.dbContext.query(`INSERT INTO code_subagent_runs
      (parent_session_id, child_session_id, title, prompt, idempotency_key)
      VALUES ($1, $2, '追问', '任务', $3)`, [parent.id, child.id, randomUUID()]);
    await f.hub.dbContext.query(`INSERT INTO code_send_queue
      (code_session_id, client_msg_id, content, workflow_skill, status, position, context_exclusion_snapshot)
      VALUES ($1, 'legacy-follow', '旧追问', 'auto', 'queued', 1, $2::jsonb)`,
    [child.id, JSON.stringify({ v: 1, scopeKey, onceExcludedIds: [], sessionExcludedIds: [] })]);
    expect(await hasPendingChildFollowup(f.hub.dbContext, parent.id)).toBe(false);
    await f.hub.dbContext.query(`UPDATE code_send_queue SET context_exclusion_snapshot=$1::jsonb WHERE client_msg_id='legacy-follow'`,
      [JSON.stringify({ v: 1, scopeKey, onceExcludedIds: ['builtin.skill:wf-execute'], sessionExcludedIds: [] })]);
    expect(await hasPendingChildFollowup(f.hub.dbContext, parent.id)).toBe(true);
    await f.hub.dbContext.query(`UPDATE code_send_queue SET context_exclusion_snapshot='{"v":1,"scopeKey":"bad"}'::jsonb
      WHERE client_msg_id='legacy-follow'`);
    expect(await hasPendingChildFollowup(f.hub.dbContext, parent.id)).toBe(true);
  });
}, 30_000);

it('R2-1 同步授权屏障覆盖直发、队列与自动子任务，零运行帧且不扣重试', async () => {
  await withFixture(async (f) => {
    // ① 直发：发布事务提交后同一 socket 进入授权待同步，send 门禁同步复核失败。
    const direct = await f.session();
    const directMsgId = randomUUID();
    let directHit = false;
    const directInject = await injectAfterPublish(f, directMsgId, () => {
      directHit = true;
      f.setAuthorizationPending(true);
    });
    let directResponse: Awaited<ReturnType<typeof f.request>>;
    try {
      directResponse = await f.request('POST', `${direct.base}/messages`, {
        content: '直发授权屏障', clientMsgId: directMsgId,
      });
    } finally {
      directInject.spy.mockRestore();
    }
    expect(directHit).toBe(true);
    expect(directResponse.statusCode).toBe(409);
    expect(f.runs().filter((frame) => frame.payload?.clientMsgId === directMsgId)).toEqual([]);
    expect(await f.hub.dbContext.query(
      `SELECT dispatch_transport_state, dispatch_close_reason, dispatch_seq IS NOT NULL AS has_seq
         FROM code_messages WHERE code_session_id=$1 AND client_msg_id=$2`, [direct.id, directMsgId]
    )).toEqual([{ dispatch_transport_state: 'not_called', dispatch_close_reason: 'canceled', has_seq: true }]);
    f.setAuthorizationPending(false);

    // ② 队列：同 socket 待同步时返还租约与重试额度，不发送运行帧。
    const queued = await f.session();
    const scanned = await f.scope(queued.base);
    const queueMsgId = randomUUID();
    const queueInput = { clientMsgId: queueMsgId, content: '队列授权屏障', workflowSkill: 'wf-execute',
      contextExclusion: { scopeKey: scanned.scopeKey, prefsRevision: '0', onceExcludedIds: ['builtin.skill:wf-execute'] } };
    let queueHit = false;
    const queueInject = await injectAfterPublish(f, queueMsgId, () => {
      queueHit = true;
      f.setAuthorizationPending(true);
    });
    let queueResponse: Awaited<ReturnType<typeof f.request>>;
    try {
      queueResponse = await f.request('POST', `${queued.base}/send-queue`, queueInput);
    } finally {
      queueInject.spy.mockRestore();
    }
    expect(queueHit).toBe(true);
    expect(queueResponse.statusCode, queueResponse.body).toBe(201);
    expect(f.runs().filter((frame) => frame.payload?.clientMsgId === queueMsgId)).toEqual([]);
    expect(await f.hub.dbContext.query(
      `SELECT status, attempts, lease_token, lease_mode FROM code_send_queue
        WHERE code_session_id=$1 AND client_msg_id=$2`, [queued.id, queueMsgId]
    )).toEqual([{ status: 'queued', attempts: 0, lease_token: null, lease_mode: null }]);
    expect(await f.hub.dbContext.query(
      `SELECT dispatch_transport_state, dispatch_close_reason, dispatch_seq IS NOT NULL AS has_seq,
              context_exclusion_snapshot->'onceExcludedIds' AS once_ids
         FROM code_messages WHERE code_session_id=$1 AND client_msg_id=$2`, [queued.id, queueMsgId]
    )).toEqual([{ dispatch_transport_state: 'not_called', dispatch_close_reason: null, has_seq: true,
      once_ids: ['builtin.skill:wf-execute'] }]);
    f.setAuthorizationPending(false);

    // ③ 自动子任务：同 socket 待同步时保留原输入与冻结快照，不扣发运行帧。
    const parent = await f.session();
    const child = await f.session();
    const childScope = await f.scope(child.base, false);
    expect((await f.request('PUT', `${child.base}/context/exclusions`, {
      scopeKey: childScope.scopeKey, expectedRevision: '0', sessionExcludedIds: ['builtin.general'],
    })).statusCode).toBe(200);
    await f.hub.dbContext.query(
      'UPDATE code_sessions SET parent_session_id=$2,root_session_id=$2 WHERE id=$1', [child.id, parent.id]
    );
    const [run] = await f.hub.dbContext.query<{ id: string }>(
      `INSERT INTO code_subagent_runs (parent_session_id, child_session_id, title, prompt, idempotency_key)
       VALUES ($1, $2, '授权屏障子任务', '子任务授权屏障', $3) RETURNING id`,
      [parent.id, child.id, randomUUID()]
    );
    const runClientMsgId = `subagent-run:${run.id}`;
    let subHit = false;
    const subInject = await injectAfterPublish(f, runClientMsgId, () => {
      subHit = true;
      f.setAuthorizationPending(true);
    });
    let dispatched = -1;
    try {
      dispatched = await f.hub.subagentOrchestrator.dispatchReadyChildren(parent.id);
    } finally {
      subInject.spy.mockRestore();
    }
    expect(subHit).toBe(true);
    expect(dispatched).toBe(0);
    expect(f.runs().filter((frame) => frame.payload?.sessionId === child.id)).toEqual([]);
    expect(await f.hub.dbContext.query(
      `SELECT content, dispatch_transport_state, dispatch_close_reason, context_exclusion_snapshot
         FROM code_messages WHERE code_session_id=$1 AND client_msg_id=$2`, [child.id, runClientMsgId]
    )).toEqual([{ content: '子任务授权屏障', dispatch_transport_state: 'not_called', dispatch_close_reason: null,
      context_exclusion_snapshot: { v: 1, scopeKey: childScope.scopeKey, onceExcludedIds: [],
        sessionExcludedIds: ['builtin.general'] } }]);
    expect(await f.hub.dbContext.query(
      'SELECT status, error_reason FROM code_subagent_runs WHERE id=$1', [run.id]
    )).toEqual([{ status: 'queued', error_reason: 'WORKER_OFFLINE_BEFORE_SEND' }]);
    f.setAuthorizationPending(false);
  });
}, 60_000);

it('R2-1 已调用丢回执并换目录后保持未知与零新运行帧，迟到原身份回执和流可对账', async () => {
  await withFixture(async (f) => {
    const prepareQueue = async (label: string) => {
      const session = await f.session();
      const scanned = await f.scope(session.base);
      const msgId = randomUUID();
      const input = { clientMsgId: msgId, content: `${label}任务`, workflowSkill: 'wf-execute',
        contextExclusion: { scopeKey: scanned.scopeKey, prefsRevision: '0', onceExcludedIds: ['builtin.skill:wf-execute'] } };
      const queued = await f.request('POST', `${session.base}/send-queue`, input);
      expect(queued.statusCode, queued.body).toBe(201);
      await vi.waitFor(() => expect(f.runs().filter(
        (frame) => frame.type === 'code.run_turn' && frame.payload?.clientMsgId === msgId
      )).toHaveLength(1));
      const frame = f.runs().find(
        (item) => item.type === 'code.run_turn' && item.payload?.clientMsgId === msgId
      )!;
      const switched = path.join(f.repo, `switched-${label}`);
      await mkdir(switched, { recursive: true });
      await f.hub.dbContext.query(
        "UPDATE code_sessions SET worktree_path=$2, worktree_status='ready' WHERE id=$1", [session.id, switched]
      );
      await f.hub.codeSendDispatcher.reconcileSweep(Date.now() + 120_000);
      expect(f.runs().filter((frame) => frame.type === 'code.run_turn' && frame.payload?.clientMsgId === msgId))
        .toHaveLength(1);
      await vi.waitFor(() => expect(f.frames.some((frame) => frame.type === 'code.queue_receipt_probe' &&
        frame.payload?.clientMsgId === msgId)).toBe(true));
      const [queue] = await f.hub.dbContext.query<{
        status: string; lease_mode: string | null; attempts: number; context_delivery: { state: string; reason: string | null };
      }>(
        `SELECT status, lease_mode, attempts, context_delivery FROM code_send_queue
          WHERE code_session_id=$1 AND client_msg_id=$2`, [session.id, msgId]
      );
      expect(queue).toMatchObject({ status: 'sending', lease_mode: 'receipt', context_delivery: { state: 'unknown', reason: null } });
      expect(queue?.context_delivery.state).not.toBe('blocked');
      const [message] = await f.hub.dbContext.query<{ context_delivery: { state: string } }>(
        'SELECT context_delivery FROM code_messages WHERE code_session_id=$1 AND client_msg_id=$2',
        [session.id, msgId]
      );
      expect(message?.context_delivery.state).toBe('unknown');
      return { session, msgId, input, frame };
    };

    // 同身份原收据迟到可对账；错收据/错代际不得消费租约。
    const first = await prepareQueue('ack');
    const payload = first.frame.payload!;
    const wrongStore = randomUUID();
    f.sendFrame('code.queue_ack', { sessionId: first.session.id, clientMsgId: first.msgId, runId: randomUUID(),
      dispatchSeq: String(payload.dispatchSeq), leaseToken: String(payload.leaseToken), receiptStoreId: wrongStore });
    f.sendFrame('code.queue_ack', { sessionId: first.session.id, clientMsgId: first.msgId, runId: randomUUID(),
      dispatchSeq: '999', leaseToken: String(payload.leaseToken), receiptStoreId: f.receiptStoreId });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await f.hub.dbContext.query(
      'SELECT status, run_id FROM code_send_queue WHERE code_session_id=$1 AND client_msg_id=$2',
      [first.session.id, first.msgId]
    )).toEqual([{ status: 'sending', run_id: null }]);
    const lateRunId = randomUUID();
    f.sendFrame('code.queue_ack', { sessionId: first.session.id, clientMsgId: first.msgId, runId: lateRunId,
      dispatchSeq: String(payload.dispatchSeq), leaseToken: String(payload.leaseToken), receiptStoreId: f.receiptStoreId });
    await vi.waitFor(async () => {
      expect(await f.hub.dbContext.query(
        'SELECT status, run_id FROM code_send_queue WHERE code_session_id=$1 AND client_msg_id=$2',
        [first.session.id, first.msgId]
      )).toEqual([{ status: 'sent', run_id: lateRunId }]);
    });
    expect(await f.request('GET', `${first.session.base}/context/deliveries/${first.msgId}`).then((r) => r.json().data.state))
      .toBe('unknown');

    // 原代际流式终态迟到可结清，不产生新运行帧，也不把未知改写成已送达。
    const second = await prepareQueue('stream');
    const streamPayload = second.frame.payload!;
    const streamRunId = randomUUID();
    const streamResponse = await f.request('GET', `${second.session.base}/context/deliveries/${second.msgId}`);
    expect(streamResponse.statusCode).toBe(200);
    f.sendFrame('code.stream', { sessionId: second.session.id, clientMsgId: second.msgId,
      dispatchSeq: String(streamPayload.dispatchSeq), runId: streamRunId, eventId: 'late-original-done',
      kind: 'done', content: '原代际迟到正文' });
    await vi.waitFor(async () => {
      expect(await f.hub.dbContext.query(
        `SELECT q.status AS queue_status, r.status AS run_status, s.status AS session_status
           FROM code_send_queue q JOIN code_sessions s ON s.id=q.code_session_id
           JOIN code_turn_runs r ON r.code_session_id=s.id AND r.run_id=$3
          WHERE q.code_session_id=$1 AND q.client_msg_id=$2`, [second.session.id, second.msgId, streamRunId]
      )).toEqual([{ queue_status: 'sent', run_status: 'done', session_status: 'idle' }]);
    });
    expect(f.runs().filter((frame) => frame.type === 'code.run_turn' && frame.payload?.clientMsgId === second.msgId))
      .toHaveLength(1);
    expect((await f.request('GET', `${second.session.base}/context/deliveries/${second.msgId}`)).json().data.state)
      .toBe('unknown');

    // 已用证明取消的条目绝不因迟到回执或原代际流复活。
    const third = await prepareQueue('canceled');
    const thirdPayload = third.frame.payload!;
    const thirdRunId = randomUUID();
    const [thirdInput] = await f.hub.dbContext.query<{ context_exclusion_snapshot: { scopeKey: string } }>(
      'SELECT context_exclusion_snapshot FROM code_messages WHERE code_session_id=$1 AND client_msg_id=$2',
      [third.session.id, third.msgId]
    );
    f.sendFrame('code.context.delivery', {
      v: 1, sessionId: third.session.id, clientMsgId: third.msgId, runId: thirdRunId,
      dispatchSeq: String(thirdPayload.dispatchSeq), receiptStoreId: f.receiptStoreId,
      scopeKey: thirdInput.context_exclusion_snapshot.scopeKey,
      delivery: { clientMsgId: third.msgId, state: 'blocked', effectiveExcludedIds: ['builtin.skill:wf-execute'],
        includedIds: [], deliveredAt: null, reason: 'CONTEXT_EXCLUSION_UNSUPPORTED' },
      readEvidence: [], notSubmittedToAssistant: { v: 1, notSubmittedToAssistant: true,
        reason: 'CONTEXT_EXCLUSION_UNSUPPORTED' },
    });
    await vi.waitFor(async () => expect(await f.hub.dbContext.query(
      "SELECT status FROM code_send_queue WHERE code_session_id=$1 AND client_msg_id=$2", [third.session.id, third.msgId]
    )).toEqual([{ status: 'queued' }]));
    const [item] = await f.hub.dbContext.query<{ id: string }>(
      'SELECT id FROM code_send_queue WHERE code_session_id=$1 AND client_msg_id=$2', [third.session.id, third.msgId]
    );
    expect((await f.request('DELETE', `${third.session.base}/send-queue/${item.id}`)).json().data.deleted).toBe(true);
    f.sendFrame('code.queue_ack', { sessionId: third.session.id, clientMsgId: third.msgId, runId: randomUUID(),
      dispatchSeq: String(thirdPayload.dispatchSeq), leaseToken: String(thirdPayload.leaseToken),
      receiptStoreId: f.receiptStoreId });
    f.sendFrame('code.stream', { sessionId: third.session.id, clientMsgId: third.msgId,
      dispatchSeq: String(thirdPayload.dispatchSeq), runId: randomUUID(), eventId: 'canceled-late-done',
      kind: 'done', content: '取消后迟到正文' });
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(await f.hub.dbContext.query(
      `SELECT q.status AS queue_status, q.context_delivery->>'state' AS delivery_state
         FROM code_send_queue q WHERE q.code_session_id=$1 AND q.client_msg_id=$2`, [third.session.id, third.msgId]
    )).toEqual([{ queue_status: 'canceled', delivery_state: 'cancelled' }]);
  });
}, 120_000);

it('R2-1 传输发送抛错保持 call_pending 待对账，不进入 not_called', async () => {
  await withFixture(async (f) => {
    const session = await f.session();
    const serverSocket = f.getServerWorkerSocket();
    expect(serverSocket.socket).toBeTruthy();
    const ws = serverSocket.socket!;
    const originalSend = ws.send.bind(ws);
    (ws as unknown as { send: (data: unknown, ...args: unknown[]) => void }).send = (data, ...args) => {
      if (String(data).includes('"type":"code.run_turn"')) throw new Error('fixture transport failed');
      return (originalSend as (...inner: unknown[]) => void)(data, ...args);
    };
    try {
      const directMsgId = randomUUID();
      const direct = await f.request('POST', `${session.base}/messages`, {
        content: '直发抛错', clientMsgId: directMsgId,
      });
      expect(direct.statusCode).toBe(500);
      expect(f.runs().filter((frame) => frame.payload?.clientMsgId === directMsgId)).toEqual([]);
      expect(await f.hub.dbContext.query(
        `SELECT dispatch_transport_state, dispatch_close_reason, dispatch_seq::text AS seq
           FROM code_messages WHERE code_session_id=$1 AND client_msg_id=$2`, [session.id, directMsgId]
      )).toEqual([{ dispatch_transport_state: 'call_pending', dispatch_close_reason: null, seq: '1' }]);

      const queueSession = await f.session();
      const queueMsgId = randomUUID();
      const queued = await f.request('POST', `${queueSession.base}/send-queue`, {
        content: '队列抛错', clientMsgId: queueMsgId, workflowSkill: 'auto',
      });
      expect(queued.statusCode, queued.body).toBe(201);
      expect(f.runs().filter((frame) => frame.payload?.clientMsgId === queueMsgId)).toEqual([]);
      expect(await f.hub.dbContext.query(
        `SELECT status, attempts, lease_transport_state FROM code_send_queue
          WHERE code_session_id=$1 AND client_msg_id=$2`, [queueSession.id, queueMsgId]
      )).toEqual([{ status: 'sending', attempts: 1, lease_transport_state: 'call_pending' }]);
      expect(await f.hub.dbContext.query(
        `SELECT dispatch_transport_state, dispatch_close_reason FROM code_messages
          WHERE code_session_id=$1 AND client_msg_id=$2`, [queueSession.id, queueMsgId]
      )).toEqual([{ dispatch_transport_state: 'call_pending', dispatch_close_reason: null }]);
    } finally {
      (ws as unknown as { send: typeof originalSend }).send = originalSend;
    }
  });
}, 60_000);

it('R2-2 首次发帧门禁失败保留原输入与冻结快照，清空偏好后补派仍携带原快照', async () => {
  await withFixture(async (f) => {
    const parent = await f.session();
    const child = await f.session();
    const childScope = await f.scope(child.base, false);
    expect((await f.request('PUT', `${child.base}/context/exclusions`, {
      scopeKey: childScope.scopeKey, expectedRevision: '0', sessionExcludedIds: ['builtin.general'],
    })).statusCode).toBe(200);
    await f.hub.dbContext.query(
      'UPDATE code_sessions SET parent_session_id=$2,root_session_id=$2 WHERE id=$1', [child.id, parent.id]
    );
    const [run] = await f.hub.dbContext.query<{ id: string; prompt: string }>(
      `INSERT INTO code_subagent_runs (parent_session_id, child_session_id, title, prompt, status, awaited,
          permission_mode, writable, idempotency_key)
       VALUES ($1, $2, '冻结快照', '保留冻结选择的任务', 'queued', TRUE, 'readonly', FALSE, $3)
       RETURNING id, prompt`, [parent.id, child.id, randomUUID()]
    );
    const runClientMsgId = `subagent-run:${run.id}`;
    let hit = false;
    const inject = await injectAfterPublish(f, runClientMsgId, () => {
      hit = true;
      f.setAuthorizationPending(true);
    });
    let dispatched = -1;
    try {
      dispatched = await f.hub.subagentOrchestrator.dispatchReadyChildren(parent.id);
    } finally {
      inject.spy.mockRestore();
    }
    expect(hit).toBe(true);
    expect(dispatched).toBe(0);
    expect(f.runs().filter((frame) => frame.payload?.sessionId === child.id)).toEqual([]);
    const frozen = { v: 1, scopeKey: childScope.scopeKey, onceExcludedIds: [], sessionExcludedIds: ['builtin.general'] };
    const selectMessage = () => f.hub.dbContext.query<{
      id: string; content: string; dispatch_transport_state: string; dispatch_close_reason: string | null;
      dispatch_seq: string | null; dispatch_stop_epoch: string | null; context_exclusion_snapshot: unknown;
    }>(
      `SELECT id, content, dispatch_transport_state, dispatch_close_reason, dispatch_seq::text,
              dispatch_stop_epoch::text, context_exclusion_snapshot
         FROM code_messages WHERE code_session_id=$1 AND client_msg_id=$2`, [child.id, runClientMsgId]
    );
    const [before] = await selectMessage();
    expect(before).toMatchObject({ content: run.prompt, dispatch_transport_state: 'not_called',
      dispatch_close_reason: null, context_exclusion_snapshot: frozen });
    expect(before?.dispatch_seq).not.toBeNull();
    expect(await f.hub.dbContext.query(
      'SELECT status, error_reason FROM code_subagent_runs WHERE id=$1', [run.id]
    )).toEqual([{ status: 'queued', error_reason: 'WORKER_OFFLINE_BEFORE_SEND' }]);
    f.setAuthorizationPending(false);

    // 正常设置入口清空会话偏好；补派必须复用原消息行的冻结快照与停发水位。
    const cleared = await f.request('PUT', `${child.base}/context/exclusions`, {
      scopeKey: childScope.scopeKey, expectedRevision: '1', sessionExcludedIds: [],
    });
    expect(cleared.statusCode, cleared.body).toBe(200);
    expect(await f.hub.subagentOrchestrator.dispatchReadyChildren(parent.id)).toBe(1);
    await vi.waitFor(() => expect(f.runs().filter(
      (frame) => frame.type === 'code.run_turn' && frame.payload?.sessionId === child.id
    )).toHaveLength(1));
    const sent = f.runs().find((frame) => frame.type === 'code.run_turn' && frame.payload?.sessionId === child.id)!;
    expect(sent.payload?.clientMsgId).toBe(runClientMsgId);
    expect(sent.payload?.contextExclusion).toEqual(frozen);
    const after = await selectMessage();
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ id: before!.id, content: run.prompt, dispatch_seq: before!.dispatch_seq,
      context_exclusion_snapshot: frozen });
    expect(await f.hub.dbContext.query(
      'SELECT status FROM code_subagent_runs WHERE id=$1', [run.id]
    )).toEqual([{ status: 'running' }]);
  });
}, 60_000);

it.each(['cwd', 'stop-epoch', 'watermark'] as const)(
  'R2-2 自动子任务补派遇停止版本/水位或工作目录变化时零外部调用并明确阻断（%s）',
  async (scenario) => {
    await withFixture(async (f) => {
      const parent = await f.session();
      const child = await f.session();
      const childScope = await f.scope(child.base, false);
      expect((await f.request('PUT', `${child.base}/context/exclusions`, {
        scopeKey: childScope.scopeKey, expectedRevision: '0', sessionExcludedIds: ['builtin.general'],
      })).statusCode).toBe(200);
      await f.hub.dbContext.query(
        'UPDATE code_sessions SET parent_session_id=$2,root_session_id=$2 WHERE id=$1', [child.id, parent.id]
      );
      const [run] = await f.hub.dbContext.query<{ id: string; prompt: string }>(
        `INSERT INTO code_subagent_runs (parent_session_id, child_session_id, title, prompt, status, awaited,
            permission_mode, writable, idempotency_key)
         VALUES ($1, $2, '阻断补派', '阻断测试任务', 'queued', TRUE, 'readonly', FALSE, $3)
         RETURNING id, prompt`, [parent.id, child.id, randomUUID()]
      );
      const runClientMsgId = `subagent-run:${run.id}`;
      const inject = await injectAfterPublish(f, runClientMsgId, () => { f.setAuthorizationPending(true); });
      try {
        expect(await f.hub.subagentOrchestrator.dispatchReadyChildren(parent.id)).toBe(0);
      } finally {
        inject.spy.mockRestore();
      }
      expect(f.runs().filter((frame) => frame.payload?.sessionId === child.id)).toEqual([]);
      f.setAuthorizationPending(false);
      if (scenario === 'cwd') {
        const switched = path.join(f.repo, 'subagent-switched-dir');
        await mkdir(switched, { recursive: true });
        await f.hub.dbContext.query(
          "UPDATE code_sessions SET worktree_path=$2, worktree_status='ready' WHERE id=$1", [child.id, switched]
        );
      } else if (scenario === 'stop-epoch') {
        await f.hub.dbContext.query(
          `UPDATE code_sessions SET dispatch_stop_epoch=COALESCE(dispatch_stop_epoch,0)+1,
             dispatch_stop_ack_epoch=COALESCE(dispatch_stop_epoch,0)+1 WHERE id=$1`, [child.id]
        );
      } else {
        await f.hub.dbContext.query('UPDATE code_sessions SET dispatch_seq=dispatch_seq+1 WHERE id=$1', [child.id]);
      }
      expect(await f.hub.subagentOrchestrator.dispatchReadyChildren(parent.id)).toBe(0);
      expect(f.runs().filter((frame) => frame.payload?.sessionId === child.id)).toEqual([]);
      const frozen = { v: 1, scopeKey: childScope.scopeKey, onceExcludedIds: [], sessionExcludedIds: ['builtin.general'] };
      expect(await f.hub.dbContext.query(
        `SELECT content, context_exclusion_snapshot, context_delivery
           FROM code_messages WHERE code_session_id=$1 AND client_msg_id=$2`, [child.id, runClientMsgId]
      )).toEqual([{ content: run.prompt, context_exclusion_snapshot: frozen,
        context_delivery: expect.objectContaining({ state: 'blocked', reason: 'CONTEXT_SCOPE_CHANGED' }) }]);
      expect(await f.hub.dbContext.query(
        'SELECT status, error_reason FROM code_subagent_runs WHERE id=$1', [run.id]
      )).toEqual([{ status: 'queued', error_reason: 'CONTEXT_SCOPE_CHANGED' }]);
    });
  }
);

const blockedProofFrame = (
  f: Awaited<ReturnType<typeof makeFixture>>,
  ctx: Awaited<ReturnType<typeof prepareSubagentRun>>,
  overrides: Record<string, unknown> = {}
) => ({
  v: 1, sessionId: ctx.child.id, clientMsgId: ctx.runClientMsgId, runId: ctx.workerRunId,
  dispatchSeq: ctx.dispatchSeq, receiptStoreId: f.receiptStoreId, scopeKey: ctx.scopeKey,
  delivery: { clientMsgId: ctx.runClientMsgId, state: 'blocked', effectiveExcludedIds: ['builtin.general'],
    includedIds: [], deliveredAt: null, reason: 'CONTEXT_EXCLUSION_UNSUPPORTED' },
  readEvidence: [],
  notSubmittedToAssistant: { v: 1, notSubmittedToAssistant: true, reason: 'CONTEXT_EXCLUSION_UNSUPPORTED' },
  ...overrides,
});

const sendSubagentAck = (
  f: Awaited<ReturnType<typeof makeFixture>>, ctx: Awaited<ReturnType<typeof prepareSubagentRun>>
) => f.sendFrame('code.queue_ack', {
  sessionId: ctx.child.id, clientMsgId: ctx.runClientMsgId, runId: ctx.workerRunId,
  dispatchSeq: ctx.dispatchSeq, ...(ctx.payload.leaseToken !== undefined ? { leaseToken: ctx.payload.leaseToken } : {}),
  receiptStoreId: f.receiptStoreId,
});

const sendSubagentErrorStream = (
  f: Awaited<ReturnType<typeof makeFixture>>, ctx: Awaited<ReturnType<typeof prepareSubagentRun>>
) => f.sendFrame('code.stream', {
  sessionId: ctx.child.id, clientMsgId: ctx.runClientMsgId, dispatchSeq: ctx.dispatchSeq,
  runId: ctx.workerRunId, eventId: `blocked-error-${randomUUID()}`, kind: 'error', content: '执行前阻断错误',
});

const wakeRows = async (f: Awaited<ReturnType<typeof makeFixture>>, parentId: string) =>
  f.hub.dbContext.query<{ content: string; status: string }>(
    `SELECT content, status FROM code_send_queue
      WHERE code_session_id=$1 AND client_msg_id LIKE 'subagent-wake:%'`, [parentId]
  );

it('R2-3 阻断证明终结 awaited 自动子任务并仅唤醒父会话一次，乱序与重放幂等', async () => {
  await withFixture(async (f) => {
    const ctx = await prepareSubagentRun(f);
    sendSubagentAck(f, ctx);
    await vi.waitFor(async () => expect(await f.hub.dbContext.query(
      'SELECT status FROM code_turn_runs WHERE code_session_id=$1 AND run_id=$2', [ctx.child.id, ctx.workerRunId]
    )).toHaveLength(1));
    const proof = blockedProofFrame(f, ctx);
    f.sendFrame('code.context.delivery', proof);
    await vi.waitFor(async () => expect(await f.hub.dbContext.query(
      'SELECT status, error_reason, ended_at IS NOT NULL AS ended FROM code_subagent_runs WHERE id=$1', [ctx.run.id]
    )).toEqual([{ status: 'failed', error_reason: 'CONTEXT_EXCLUSION_UNSUPPORTED', ended: true }]));
    await vi.waitFor(async () => expect(await wakeRows(f, ctx.parent.id)).toHaveLength(1));
    // 证明之后迟到的 error 流不能改写终态，重复证明不重复唤醒。
    sendSubagentErrorStream(f, ctx);
    f.sendFrame('code.context.delivery', proof);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(await wakeRows(f, ctx.parent.id)).toHaveLength(1);
    expect(await f.hub.dbContext.query(
      'SELECT status, error_reason FROM code_subagent_runs WHERE id=$1', [ctx.run.id]
    )).toEqual([{ status: 'failed', error_reason: 'CONTEXT_EXCLUSION_UNSUPPORTED' }]);
    expect(await f.hub.dbContext.query(
      `SELECT dispatch_close_reason, context_exclusion_snapshot, context_delivery->>'state' AS delivery_state
         FROM code_messages WHERE code_session_id=$1 AND client_msg_id=$2`, [ctx.child.id, ctx.runClientMsgId]
    )).toEqual([{ dispatch_close_reason: 'blocked',
      context_exclusion_snapshot: { v: 1, scopeKey: ctx.scopeKey, onceExcludedIds: [], sessionExcludedIds: ['builtin.general'] },
      delivery_state: 'blocked' }]);
    expect(await f.hub.dbContext.query(
      'SELECT status FROM code_sessions WHERE id=$1', [ctx.parent.id]
    )).not.toEqual([{ status: 'waiting_subagent' }]);
    expect(f.runs().filter((frame) => frame.type === 'code.run_turn' && frame.payload?.sessionId === ctx.child.id))
      .toHaveLength(1);
    expect(f.runs().filter((frame) => frame.type === 'code.run_turn' && frame.payload?.sessionId === ctx.parent.id))
      .toHaveLength(1);
  });
}, 60_000);

it('R2-3 普通 error 先到后被同代际阻断证明精确更正原因并只汇总一次', async () => {
  await withFixture(async (f) => {
    const ctx = await prepareSubagentRun(f);
    sendSubagentAck(f, ctx);
    await vi.waitFor(async () => expect(await f.hub.dbContext.query(
      'SELECT status FROM code_turn_runs WHERE code_session_id=$1 AND run_id=$2', [ctx.child.id, ctx.workerRunId]
    )).toHaveLength(1));
    sendSubagentErrorStream(f, ctx);
    await vi.waitFor(async () => expect(await f.hub.dbContext.query(
      'SELECT status, error_reason FROM code_subagent_runs WHERE id=$1', [ctx.run.id]
    )).toMatchObject([{ status: 'failed' }]));
    f.sendFrame('code.context.delivery', blockedProofFrame(f, ctx));
    await vi.waitFor(async () => expect(await f.hub.dbContext.query(
      'SELECT status, error_reason FROM code_subagent_runs WHERE id=$1', [ctx.run.id]
    )).toEqual([{ status: 'failed', error_reason: 'CONTEXT_EXCLUSION_UNSUPPORTED' }]));
    await vi.waitFor(async () => expect(await wakeRows(f, ctx.parent.id)).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(await wakeRows(f, ctx.parent.id)).toHaveLength(1);
    expect(await f.hub.dbContext.query(
      `SELECT dispatch_close_reason, context_delivery->>'state' AS delivery_state
         FROM code_messages WHERE code_session_id=$1 AND client_msg_id=$2`, [ctx.child.id, ctx.runClientMsgId]
    )).toEqual([{ dispatch_close_reason: 'blocked', delivery_state: 'blocked' }]);
    expect(await f.hub.dbContext.query(
      'SELECT status FROM code_sessions WHERE id=$1', [ctx.parent.id]
    )).not.toEqual([{ status: 'waiting_subagent' }]);
  });
}, 60_000);

it('R2-3 非 awaited 子任务受阻只释放记录不提前唤醒父会话', async () => {
  await withFixture(async (f) => {
    const ctx = await prepareSubagentRun(f, false);
    sendSubagentAck(f, ctx);
    await vi.waitFor(async () => expect(await f.hub.dbContext.query(
      'SELECT status FROM code_turn_runs WHERE code_session_id=$1 AND run_id=$2', [ctx.child.id, ctx.workerRunId]
    )).toHaveLength(1));
    f.sendFrame('code.context.delivery', blockedProofFrame(f, ctx));
    await vi.waitFor(async () => expect(await f.hub.dbContext.query(
      'SELECT status, error_reason, awaited FROM code_subagent_runs WHERE id=$1', [ctx.run.id]
    )).toEqual([{ status: 'failed', error_reason: 'CONTEXT_EXCLUSION_UNSUPPORTED', awaited: false }]));
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(await wakeRows(f, ctx.parent.id)).toEqual([]);
    expect(await f.hub.dbContext.query(
      `SELECT status, active_dispatch_seq IS NULL AS no_active, active_run_id IS NULL AS no_run
         FROM code_sessions WHERE id=$1`, [ctx.child.id]
    )).toEqual([{ status: 'idle', no_active: true, no_run: true }]);
  });
}, 60_000);

it.each(['delivered-first', 'forged-proof', 'new-generation', 'parent-stop'] as const)(
  'R2-3 阻断证明不得覆盖送达、伪造证明、新代际或已停止父会话（%s）',
  async (scenario) => {
    await withFixture(async (f) => {
      const ctx = await prepareSubagentRun(f);
      sendSubagentAck(f, ctx);
      await vi.waitFor(async () => expect(await f.hub.dbContext.query(
        'SELECT status FROM code_turn_runs WHERE code_session_id=$1 AND run_id=$2', [ctx.child.id, ctx.workerRunId]
      )).toHaveLength(1));
      if (scenario === 'delivered-first') {
        f.sendFrame('code.context.delivery', {
          v: 1, sessionId: ctx.child.id, clientMsgId: ctx.runClientMsgId, runId: ctx.workerRunId,
          dispatchSeq: ctx.dispatchSeq, receiptStoreId: f.receiptStoreId, scopeKey: ctx.scopeKey,
          delivery: { clientMsgId: ctx.runClientMsgId, state: 'delivered', effectiveExcludedIds: ['builtin.general'],
            includedIds: ['builtin.skill:wf-execute'], deliveredAt: new Date().toISOString(), reason: null },
          readEvidence: [],
        });
        await vi.waitFor(async () => expect((await f.request(
          'GET', `${ctx.child.base}/context/deliveries/${ctx.runClientMsgId}`
        )).json().data.state).toBe('delivered'));
        f.sendFrame('code.context.delivery', blockedProofFrame(f, ctx));
        await new Promise((resolve) => setTimeout(resolve, 120));
        expect((await f.request('GET', `${ctx.child.base}/context/deliveries/${ctx.runClientMsgId}`)).json().data.state)
          .toBe('delivered');
        expect(await f.hub.dbContext.query(
          'SELECT status FROM code_subagent_runs WHERE id=$1', [ctx.run.id]
        )).toEqual([{ status: 'running' }]);
        expect(await wakeRows(f, ctx.parent.id)).toEqual([]);
      } else if (scenario === 'forged-proof') {
        const valid = blockedProofFrame(f, ctx);
        const forged: Array<Record<string, unknown>> = [
          { receiptStoreId: randomUUID() },
          { dispatchSeq: '999' },
          { runId: randomUUID() },
          { scopeKey: 'a'.repeat(64) },
          { notSubmittedToAssistant: { v: 2, notSubmittedToAssistant: true, reason: 'CONTEXT_EXCLUSION_UNSUPPORTED' } },
          { notSubmittedToAssistant: { ...(valid.notSubmittedToAssistant as object), reason: 'CONTEXT_SCOPE_CHANGED' } },
          { delivery: { ...(valid.delivery as object), effectiveExcludedIds: ['builtin.skill:wf-execute'] } },
        ];
        for (const override of forged) {
          f.sendFrame('code.context.delivery', blockedProofFrame(f, ctx, override));
        }
        await new Promise((resolve) => setTimeout(resolve, 150));
        expect(await f.hub.dbContext.query(
          'SELECT status FROM code_subagent_runs WHERE id=$1', [ctx.run.id]
        )).toEqual([{ status: 'running' }]);
        expect((await f.request('GET', `${ctx.child.base}/context/deliveries/${ctx.runClientMsgId}`)).json().data.state)
          .toBe('pending');
        expect(await wakeRows(f, ctx.parent.id)).toEqual([]);
      } else if (scenario === 'new-generation') {
        await f.hub.dbContext.query(
          'UPDATE code_sessions SET dispatch_seq=dispatch_seq+1 WHERE id=$1', [ctx.child.id]
        );
        f.sendFrame('code.context.delivery', blockedProofFrame(f, ctx));
        await new Promise((resolve) => setTimeout(resolve, 120));
        expect(await f.hub.dbContext.query(
          'SELECT status FROM code_subagent_runs WHERE id=$1', [ctx.run.id]
        )).toEqual([{ status: 'running' }]);
        expect((await f.request('GET', `${ctx.child.base}/context/deliveries/${ctx.runClientMsgId}`)).json().data.state)
          .toBe('pending');
        expect(await wakeRows(f, ctx.parent.id)).toEqual([]);
      } else {
        const aborted = await f.request('POST', `${ctx.parent.base}/abort`, { force: true });
        expect(aborted.statusCode, aborted.body).toBe(200);
        await vi.waitFor(async () => expect(await f.hub.dbContext.query(
          'SELECT status FROM code_subagent_runs WHERE id=$1', [ctx.run.id]
        )).not.toEqual([{ status: 'running' }]));
        f.sendFrame('code.context.delivery', blockedProofFrame(f, ctx));
        await new Promise((resolve) => setTimeout(resolve, 120));
        expect(await f.hub.dbContext.query(
          'SELECT status, error_reason FROM code_subagent_runs WHERE id=$1', [ctx.run.id]
        )).not.toEqual([{ status: 'failed', error_reason: 'CONTEXT_EXCLUSION_UNSUPPORTED' }]);
        expect(await wakeRows(f, ctx.parent.id)).toEqual([]);
      }
    });
  }
);

it.each([
  ['win32', 'C:\\work\\nbot-shared-demo'],
  ['posix', '/srv/work/nbot-shared-demo'],
] as const)('R2-6 独立安装同名本地路径允许离线偏好与入队且不向非归属安装发帧（%s）', async (_, localPath) => {
  await withFixture(async (f) => {
    const project = await f.request('POST', '/api/v1/code/projects', { name: 'shared-local', absPath: localPath });
    expect(project.statusCode, project.body).toBe(201);
    const projectId: string = project.json().data.id;
    const created = await f.request('POST', '/api/v1/code/sessions', {
      projectId, agentId: 'codex', workflowSkill: 'wf-execute',
    });
    expect(created.statusCode, created.body).toBe(201);
    const id: string = created.json().data.id;
    const base = `/api/v1/code/sessions/${id}`;
    const scanned = await f.scope(base);
    const scopeKey = scanned.scopeKey;
    await f.disconnect();
    await f.connect(1, randomUUID(), { authorizedDirs: [localPath] });
    const alias = localPath.includes('\\') ? `${localPath}\\` : `${localPath}/`;
    const foreignProject = await f.request('POST', '/api/v1/code/projects', {
      name: 'shared-local-other', absPath: alias,
    });
    expect(foreignProject.statusCode, foreignProject.body).toBe(201);
    const put = await f.request('PUT', `${base}/context/exclusions`, {
      scopeKey, expectedRevision: '0', sessionExcludedIds: ['project.hint:agents'],
    });
    expect(put.statusCode, put.body).toBe(200);
    const msgId = randomUUID();
    const queued = await f.request('POST', `${base}/send-queue`, {
      clientMsgId: msgId, content: '离线同路径排队', workflowSkill: 'wf-execute',
      contextExclusion: { scopeKey, prefsRevision: '1', onceExcludedIds: ['builtin.skill:wf-execute'] },
    });
    expect(queued.statusCode, queued.body).toBe(201);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(f.runs().filter((frame) => frame.payload?.sessionId === id)).toEqual([]);
    expect(await f.hub.dbContext.query(
      'SELECT status, attempts FROM code_send_queue WHERE code_session_id=$1 AND client_msg_id=$2', [id, msgId]
    )).toEqual([{ status: 'queued', attempts: 0 }]);
    await f.disconnect();
    await f.connect(1);
    await vi.waitFor(() => expect(f.runs().filter(
      (frame) => frame.type === 'code.run_turn' && frame.payload?.sessionId === id && frame.payload?.clientMsgId === msgId
    )).toHaveLength(1));
    const run = f.runs().find(
      (frame) => frame.type === 'code.run_turn' && frame.payload?.sessionId === id && frame.payload?.clientMsgId === msgId
    )!;
    expect(run.payload?.contextExclusion).toEqual({ v: 1, scopeKey, onceExcludedIds: ['builtin.skill:wf-execute'],
      sessionExcludedIds: ['project.hint:agents'] });
  });
}, 60_000);

it('R2-6 await 期间切回原安装或外来安装断开，占用判定不拼接旧节点与新目录', async () => {
  // 场景一：空闲外来安装在线时发出偏好保存，await 中切回原安装。
  await withFixture(async (f) => {
    const originalNodeId = f.hub.workerHub.getActiveNodeId();
    expect(originalNodeId).toBeTruthy();
    const session = await f.session();
    const scanned = await f.scope(session.base);
    await f.disconnect();
    await f.connect(1, randomUUID(), { authorizedDirs: [f.repo] });
    expect(f.hub.workerHub.getActiveNodeId()).not.toBe(originalNodeId);
    const originalTx = f.hub.dbContext.withTransaction.bind(f.hub.dbContext);
    let reached!: () => void;
    const reachedPromise = new Promise<void>((resolve) => { reached = resolve; });
    let release!: () => void;
    const releasePromise = new Promise<void>((resolve) => { release = resolve; });
    let paused = false;
    const spy = vi.spyOn(f.hub.dbContext, 'withTransaction').mockImplementation((work) => originalTx((tx) => work({
      ...tx,
      async query<R extends Record<string, unknown> = Record<string, unknown>>(sql: string, args?: unknown[]) {
        if (!paused && typeof sql === 'string' &&
            sql.includes('SELECT s.project_id, p.worker_node_id, p.abs_path') && args?.[0] === session.id) {
          paused = true;
          reached();
          await releasePromise;
        }
        return tx.query<R>(sql, args);
      },
    })));
    try {
      const pending = f.request('PUT', `${session.base}/context/exclusions`, {
        scopeKey: scanned.scopeKey, expectedRevision: '0', sessionExcludedIds: ['project.hint:agents'],
      });
      await reachedPromise;
      const internal = f.hub.workerHub as unknown as {
        socket: WebSocket; nodeId: string; workerInstallId: string | null;
        activeAuthorizedDirs: string[]; authorizationGeneration: number;
        contextInstalls: WeakMap<WebSocket, string>;
      };
      internal.nodeId = originalNodeId!;
      internal.workerInstallId = f.installId;
      internal.contextInstalls.set(internal.socket, f.installId);
      internal.activeAuthorizedDirs = [f.repo];
      internal.authorizationGeneration += 1;
      release();
      const saved = await pending;
      expect(saved.statusCode, saved.body).toBe(200);
    } finally {
      if (!paused) release();
      spy.mockRestore();
    }
  });

  // 场景二：外来安装已在线并登记同名路径别名，await 中真实断开连接。
  await withFixture(async (f) => {
    const session = await f.session();
    const scanned = await f.scope(session.base);
    await f.disconnect();
    await f.connect(1, randomUUID(), { authorizedDirs: [f.repo] });
    const alias = `${f.repo}${path.sep}`;
    const foreignProject = await f.request('POST', '/api/v1/code/projects', {
      name: 'alias-on-foreign', absPath: alias,
    });
    expect(foreignProject.statusCode, foreignProject.body).toBe(201);
    const originalTx = f.hub.dbContext.withTransaction.bind(f.hub.dbContext);
    let reached!: () => void;
    const reachedPromise = new Promise<void>((resolve) => { reached = resolve; });
    let release!: () => void;
    const releasePromise = new Promise<void>((resolve) => { release = resolve; });
    let paused = false;
    const spy = vi.spyOn(f.hub.dbContext, 'withTransaction').mockImplementation((work) => originalTx((tx) => work({
      ...tx,
      async query<R extends Record<string, unknown> = Record<string, unknown>>(sql: string, args?: unknown[]) {
        if (!paused && typeof sql === 'string' &&
            sql.includes('SELECT s.project_id, p.worker_node_id, p.abs_path') && args?.[0] === session.id) {
          paused = true;
          reached();
          await releasePromise;
        }
        return tx.query<R>(sql, args);
      },
    })));
    try {
      const pending = f.request('PUT', `${session.base}/context/exclusions`, {
        scopeKey: scanned.scopeKey, expectedRevision: '0', sessionExcludedIds: ['project.hint:agents'],
      });
      await reachedPromise;
      await f.disconnect();
      release();
      const saved = await pending;
      expect(saved.statusCode, saved.body).toBe(200);
    } finally {
      if (!paused) release();
      spy.mockRestore();
    }
  });
}, 60_000);
