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
        ] } } : {};
      ws.send(JSON.stringify({ type: 'rpc.response', reqId: frame.reqId, ok: true, data }));
    });
    ws.send(JSON.stringify({ type: 'worker.hello', payload: { installId: identity, contextProtocol,
      dispatchProtocol: 1, receiptStoreId, nodeKey: 'delivery-worker', agents: { codex: { ready: true } }, ...extra } }));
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
  return { hub, repo, request, scope, session, familyToken, runs, disconnect, connect, client, frames, sendFrame, receiptStoreId };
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

    // ③ 另一安装登记了指向同一物理目录的项目（路径别名）并确认持有该工作区：拒绝偏好与排队。
    const occupied = await f.request('POST', '/api/v1/code/projects', {
      name: 'Occupied alias', absPath: `${f.repo}${path.sep}`,
    });
    expect(occupied.statusCode, occupied.body).toBe(201);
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
