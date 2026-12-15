import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readdir, copyFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import type { CodeAttentionListDto } from '@nbot/shared';
import { createApp } from '../src/app.js';
import { createDbContext } from '../src/db/index.js';
import { dispatchDatabaseUrl } from './dispatchDatabase.js';

it('exposes an empty owner snapshot and persists preference revisions', async () => {
  const bundle = await createApp({ databaseUrl: await dispatchDatabaseUrl(), logger: false, jwtSecret: randomUUID() });
  try {
    const owner = await bundle.app.inject({ method: 'POST', url: '/api/v1/auth/setup-owner', payload: {
      username: 'attention_owner', displayName: 'Owner', password: `Test-${randomUUID()}`,
    } });
    expect(owner.statusCode).toBe(201);
    const headers = { authorization: `Bearer ${owner.json().data.accessToken}` };
    const url = '/api/v1/code/attention';
    const counts = { unreadCount: 0, pendingCount: 0, ignoredPendingCount: 0 };
    const snapshot = await bundle.app.inject({ url, headers });
    expect(snapshot.statusCode).toBe(200);
    expect(snapshot.json().data).toEqual({ revision: '0', quiet: false, counts, pending: [], recent: [], ignored: [], nextCursor: null });
    for (let repeat = 0; repeat < 2; repeat += 1) {
      const result = await bundle.app.inject({ method: 'PATCH', url: `${url}/preferences`, headers, payload: { quiet: true } });
      expect(result.json().data).toEqual({ revision: '1', quiet: true, counts });
    }
  } finally {
    await bundle.close();
  }
}, 30_000);

it('upgrades a database already at 0050 and preserves existing sessions and sources', async () => {
  const old = await mkdtemp(path.join(tmpdir(), 'nbot-attention-migrations-'));
  const db = await createDbContext({ databaseUrl: await dispatchDatabaseUrl() });
  try {
    const migrations = path.resolve('apps/server/drizzle');
    await Promise.all((await readdir(migrations)).filter((file) => file.endsWith('.sql') && file < '0051').map(
      (file) => copyFile(path.join(migrations, file), path.join(old, file))));
    expect((await db.runMigrations(old)).at(-1)).toBe('0050_chat_pdf_drafts.sql');
    const [node] = await db.query<{ id: string }>("INSERT INTO worker_nodes (node_key, hostname, platform) VALUES ('old', 'local', 'win32') RETURNING id");
    const [project] = await db.query<{ id: string }>("INSERT INTO authorized_projects (worker_node_id, name, abs_path) VALUES ($1, 'old', 'C:/old') RETURNING id", [node.id]);
    const [session] = await db.query<{ id: string }>("INSERT INTO code_sessions (project_id, agent_id, title) VALUES ($1, 'codex', 'old') RETURNING id", [project.id]);
    await db.query("INSERT INTO code_questions (code_session_id, req_id, title, questions_json) VALUES ($1, 'old', 'old', '[]')", [session.id]);
    expect(await db.runMigrations()).toContain('0051_code_attention.sql');
    expect(await db.runMigrations()).toEqual([]);
    expect(await db.query('SELECT attention_resolved_through_at FROM code_sessions WHERE id = $1', [session.id]))
      .toEqual([{ attention_resolved_through_at: null }]);
    expect(await db.query('SELECT status FROM code_questions WHERE code_session_id = $1', [session.id])).toEqual([{ status: 'pending' }]);
    expect(await db.query('SELECT singleton FROM code_attention_meta')).toEqual([{ singleton: true }]);
  } finally {
    await db.close();
    await rm(old, { recursive: true, force: true });
  }
}, 30_000);

const attentionUrl = '/api/v1/code/attention';
type Frame = { type: string; reqId?: string; method?: string; payload?: Record<string, unknown> };

async function withAttentionFixture(run: (fixture: Awaited<ReturnType<typeof makeAttentionFixture>>) => Promise<void>) {
  const home = await mkdtemp(path.join(tmpdir(), 'nbot-attention-integration-'));
  vi.stubEnv('NBOT_HOME', home);
  const sockets: WebSocket[] = [];
  const bundles: Awaited<ReturnType<typeof createApp>>[] = [];
  try {
    await run(await makeAttentionFixture(home, sockets, bundles));
  } finally {
    for (const ws of sockets) ws.terminate();
    for (const bundle of bundles.reverse()) await bundle.close();
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  }
}

async function makeAttentionFixture(home: string, sockets: WebSocket[], bundles: Awaited<ReturnType<typeof createApp>>[]) {
  const workerToken = randomUUID();
  const jwtSecret = randomUUID();
  const configured = await dispatchDatabaseUrl();
  const databaseUrl = configured === 'pglite://memory' ? `pglite://${path.join(home, 'db')}` : configured;
  let bundle: Awaited<ReturnType<typeof createApp>>;
  let address: string;
  const start = async () => {
    bundle = await createApp({ databaseUrl, jwtSecret, workerToken, masterKey: randomUUID(), logger: false,
      enableBackupScheduler: false, workerGraceMs: 60 });
    bundles.push(bundle);
    address = (await bundle.app.listen({ host: '127.0.0.1', port: 0 })).replace(/^http/, 'ws');
  };
  await start();
  const owner = await bundle!.app.inject({ method: 'POST', url: '/api/v1/auth/setup-owner', payload: {
    username: 'attention_owner', displayName: 'Owner', password: `Test-${randomUUID()}`,
  } });
  expect(owner.statusCode).toBe(201);
  const ownerToken: string = owner.json().data.accessToken;
  const ownerId: string = owner.json().data.user.id;
  const request = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: object, token = ownerToken) =>
    bundle.app.inject({ method, url, payload, headers: { authorization: `Bearer ${token}` } });
  const invite = await request('POST', '/api/v1/family/invites', { maxUses: 1 });
  const family = await request('POST', '/api/v1/auth/join-invite', { username: 'attention_family', displayName: 'Family',
    password: `Test-${randomUUID()}`, inviteCode: invite.json().data.code });
  expect(family.statusCode).toBe(201);
  const familyToken: string = family.json().data.accessToken;
  async function connect(url: string, headers?: Record<string, string>) {
    const ws = new WebSocket(`${address}${url}`, { headers });
    sockets.push(ws);
    const frames: Frame[] = [];
    ws.on('message', (raw) => frames.push(JSON.parse(raw.toString()) as Frame));
    await new Promise<void>((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
    return { ws, frames };
  }
  const client = async (token = ownerToken) => {
    const connection = await connect('/ws/client');
    connection.ws.send(JSON.stringify({ type: 'auth', token }));
    // 等到服务端确认鉴权，收到失效帧后走独立 HTTP 请求对账。
    await vi.waitFor(() => expect(connection.frames).toContainEqual(expect.objectContaining({
      type: 'ws.connected',
    })), { timeout: 5000 });
    return { ...connection, snapshot: (query = '') => snapshot(query, token) };
  };
  const installId = randomUUID();
  const receiptStoreId = randomUUID();
  let worker: Awaited<ReturnType<typeof connect>>;
  const rpc = new Map<string, () => unknown>();
  async function connectWorker() {
    worker = await connect('/ws/worker', { 'x-worker-token': workerToken });
    const ws = worker.ws;
    ws.on('message', (raw) => {
      const frame = JSON.parse(raw.toString()) as Frame;
      if (!frame.reqId) return;
      void Promise.resolve(rpc.get(frame.method ?? '')?.() ?? {}).then((data) => {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'rpc.response', reqId: frame.reqId, ok: true, data }));
      });
    });
    send('worker.hello', { installId, nodeKey: 'attention-worker', agents: { codex: { ready: true } }, dispatchProtocol: 1, receiptStoreId });
    await vi.waitFor(() => expect(bundle.workerHub.isQueueDispatchReady()).toBe(true), { timeout: 5000 });
  }
  function send(type: string, payload: Record<string, unknown>) {
    worker.ws.send(JSON.stringify({ type, payload }));
  }
  await connectWorker();
  const projectPath = path.join(home, 'project');
  await mkdir(projectPath);
  const project = await request('POST', '/api/v1/code/projects', { name: 'Attention probe', absPath: projectPath });
  expect(project.statusCode).toBe(201);
  const projectId: string = project.json().data.id;
  const session = async () => {
    const result = await request('POST', '/api/v1/code/sessions', { projectId, agentId: 'codex', permissionMode: 'approval', runtimeKind: 'acp' });
    expect(result.statusCode).toBe(201);
    return result.json().data.id as string;
  };
  const activate = async (sessionId: string, dispatchSeq = '1') => {
    const clientMsgId = randomUUID();
    const runId = randomUUID();
    await bundle.dbContext.query(`UPDATE code_sessions SET status='running', dispatch_seq=$2, active_dispatch_seq=$2,
      active_dispatch_client_msg_id=$3, active_run_id=$4 WHERE id=$1`, [sessionId, dispatchSeq, clientMsgId, runId]);
    await bundle.dbContext.query(`INSERT INTO code_messages (code_session_id,sender_type,content,client_msg_id,dispatch_seq,
      dispatch_transport_state,dispatch_run_id) VALUES ($1,'owner','test',$2,$3,'invoked',$4)`, [sessionId, clientMsgId, dispatchSeq, runId]);
    return { sessionId, clientMsgId, runId, dispatchSeq };
  };
  const stream = async (payload: Record<string, unknown>) => {
    const eventId = randomUUID();
    send('code.stream', { ...payload, eventId });
    await vi.waitFor(() => expect(worker.frames.some((frame) => frame.type === 'code.stream_ack' && frame.payload?.eventId === eventId))
      .toBe(true), { timeout: 5000 });
  };
  const snapshot = async (query = '', token = ownerToken): Promise<CodeAttentionListDto> => {
    const result = await request('GET', `${attentionUrl}${query}`, undefined, token);
    expect(result.statusCode).toBe(200);
    return result.json().data;
  };
  const restart = async () => {
    for (const socket of sockets) socket.terminate();
    await bundle.close();
    bundles.pop();
    await start();
    await connectWorker();
  };
  const disconnectWorker = async () => {
    const closed = new Promise<void>((resolve) => worker.ws.once('close', resolve));
    worker.ws.close();
    await closed;
  };
  return { get db() { return bundle.dbContext; }, request, client, familyToken, ownerId, session, activate, send, stream, snapshot, restart,
    rpc, projectId, disconnectWorker, connectWorker };
}

type AttentionClient = Awaited<ReturnType<Awaited<ReturnType<typeof makeAttentionFixture>>['client']>>;

// 从服务端写入确认到所有在线端取回同版状态，统一以五秒为上限。
async function refetchOnChange(
  clients: AttentionClient[],
  revision: string,
  affectedIds?: string[],
) {
  const confirmedAt = performance.now();
  return Promise.all(clients.map(async (client) => {
    await vi.waitFor(() => {
      const change = client.frames.find(({ type, payload }) => type === 'code.attention.changed' && payload?.revision === revision);
      expect(change).toBeDefined();
      if (affectedIds) expect(change?.payload).toEqual({ revision, affectedIds, refetchAll: false });
    }, { timeout: 5000 });
    const snapshot = await client.snapshot();
    expect(performance.now() - confirmedAt).toBeLessThan(5000);
    return snapshot;
  }));
}

it('M2-A/C synchronizes exact source state over three owner sockets and excludes family', async () => withAttentionFixture(async (f) => {
  const desktop = await f.client();
  const mobile = await f.client();
  const web = await f.client();
  const family = await f.client(f.familyToken);
  const target = await f.activate(await f.session());
  const privateText = 'C:/private/synthetic test credential';
  const approval = { ...target, workerReqId: randomUUID(), actionType: 'terminal_exec', commandText: privateText };
  const question = { ...target, reqId: randomUUID(), title: privateText, questions: [] };
  f.send('code.approval.requested', approval);
  f.send('code.approval.requested', approval);
  f.send('code.question.requested', question);
  await vi.waitFor(async () => expect((await f.snapshot()).counts.pendingCount).toBe(2), { timeout: 5000 });
  const first = await f.snapshot();
  expect(first.revision).toBe('2');
  expect(JSON.stringify(first)).not.toContain(privateText);
  const a = first.pending.find(({ kind }) => kind === 'approval')!;
  const q = first.pending.find(({ kind }) => kind === 'question')!;
  expect(a.title).toBe('待审批');
  expect(q.title).toBe('待回答');
  const original = await f.request('GET', `/api/v1/code/sessions/${a.sessionId}/lineage`);
  expect(original.statusCode).toBe(200);
  expect(original.json().data.parent.id).toBe(a.sessionId);
  expect(await f.db.query('SELECT kind FROM code_attention_events ORDER BY kind')).toEqual([{ kind: 'approval' }, { kind: 'question' }]);
  const one = await f.snapshot('?view=pending&limit=1');
  expect(one.nextCursor).toBeTruthy();
  expect((await f.snapshot(`?view=pending&limit=1&cursor=${one.nextCursor}`)).pending[0].id).not.toBe(one.pending[0].id);

  for (const [method, url, payload] of [
    ['GET', attentionUrl], ['GET', `${attentionUrl}/counts`],
    ['PATCH', `${attentionUrl}/events`, { action: 'ignore', ids: [a.id] }],
    ['PATCH', `${attentionUrl}/preferences`, { quiet: true }],
  ] as const) expect((await f.request(method, url, payload, f.familyToken)).statusCode).toBe(403);
  expect(await f.snapshot()).toEqual(first);
  expect((await f.request('PATCH', `${attentionUrl}/events`, { action: 'ignore', ids: [a.sourceId] })).statusCode).toBe(404);
  const read = await f.request('PATCH', `${attentionUrl}/events`, { action: 'read', ids: [a.id] });
  expect(read.json().data).toEqual({ revision: '3', changedIds: [a.id], counts: { unreadCount: 1, pendingCount: 2, ignoredPendingCount: 0 } });
  const stale = await f.request('GET', `${attentionUrl}?view=pending&cursor=${one.nextCursor}`);
  expect(stale.statusCode).toBe(409);
  expect(stale.json().error.code).toBe('ATTENTION_CURSOR_STALE');
  expect((await f.request('PATCH', `${attentionUrl}/events`, { action: 'ignore', ids: [a.id, q.id] })).json().error)
    .toEqual({ code: 'VALIDATION_ERROR', message: 'Invalid attention request', userMessage: '收件箱请求格式有误，请检查后重试' });
  for (const snapshot of await refetchOnChange([desktop, mobile, web], '3', [a.id])) {
    expect(snapshot).toMatchObject({ revision: '3', counts: { pendingCount: 2, unreadCount: 1 } });
    expect(snapshot.pending).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: a.id, readAt: expect.any(String) }), expect.objectContaining({ id: q.id, readAt: null }),
    ]));
  }
  expect((await f.snapshot(`?sessionId=${target.sessionId}`)).pending.find(({ id }) => id === a.id)?.readAt).toBeTruthy();
  f.send('code.approval.requested', approval);
  const decisions = await Promise.all([1, 2].map(() => f.request('POST', `/api/v1/code/approvals/${a.sourceId}/decision`, { decision: 'approve' })));
  expect(decisions.map(({ statusCode }) => statusCode).sort()).toEqual([200, 409]);
  for (const snapshot of await refetchOnChange([desktop, mobile, web], '4', [a.id])) {
    expect(snapshot.revision).toBe('4');
    expect(snapshot.pending.map(({ id }) => id)).toEqual([q.id]);
  }
  const resolved = await f.request('PATCH', `${attentionUrl}/events`, { action: 'ignore', ids: [a.id] });
  expect(resolved.statusCode).toBe(409);
  expect(resolved.json().error.code).toBe('ALREADY_RESOLVED');
  const answer = await f.request('POST', `/api/v1/code/questions/${q.sourceId}/answer`, { answers: [{ questionId: 'q1', text: 'done' }] });
  expect(answer.statusCode).toBe(200);
  for (const snapshot of await refetchOnChange([desktop, mobile, web], '5', [q.id])) {
    expect(snapshot).toMatchObject({ revision: '5', counts: { pendingCount: 0, unreadCount: 0 }, pending: [] });
  }
  f.send('code.question.requested', question);
  const settled = await f.snapshot();
  expect(settled.revision).toBe('5');
  expect(settled.counts.pendingCount).toBe(0);
  expect(family.frames.filter(({ type }) => type.startsWith('code.attention.'))).toEqual([]);
  const reconnected = await f.client();
  expect(reconnected.ws.readyState).toBe(WebSocket.OPEN);
  expect(await reconnected.snapshot()).toEqual(settled);
  await f.restart();
  f.send('code.approval.requested', approval);
  f.send('code.question.requested', question);
  expect(await (await f.client()).snapshot()).toEqual(settled);
  expect(await f.db.query('SELECT kind, read_at IS NOT NULL AS read, settled_at IS NOT NULL AS settled FROM code_attention_events ORDER BY kind'))
    .toEqual([{ kind: 'approval', read: true, settled: true }, { kind: 'question', read: false, settled: true }]);
}), 45_000);

it('M2-B/C groups actual failed runs, preserves exact counts and settles only the recovered session', async () => withAttentionFixture(async (f) => {
  const desktop = await f.client();
  const mobile = await f.client();
  const web = await f.client();
  const family = await f.client(f.familyToken);
  const first = await f.session();
  const second = await f.session();
  const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const recordFailure = async (sessionId: string, seq: string, minute: string) => {
    const target = await f.activate(sessionId, seq);
    await f.stream({ ...target, kind: 'error', content: 'C:/private runtime failure' });
    const [event] = await f.db.query<{ id: string }>(`UPDATE code_attention_events SET occurred_at = $3
      WHERE code_session_id = $1 AND source_key = $2 AND kind = 'failed' RETURNING id`, [sessionId, `run:seq:${seq}`, `${yesterday}T09:${minute}:00Z`]);
    expect(event).toBeDefined();
    return { ...target, event: event.id };
  };
  const nine = await recordFailure(first, '1', '00');
  const six = await recordFailure(first, '2', '06');
  const seven = await recordFailure(second, '1', '07');
  const eleven = await recordFailure(first, '3', '11');
  const view = await f.snapshot('?view=recent&limit=1');
  expect(view.counts).toEqual({ unreadCount: 4, pendingCount: 0, ignoredPendingCount: 0 });
  expect(view.recent.map(({ id }) => id)).toEqual([eleven.event]);
  expect((await f.snapshot(`?view=recent&limit=1&cursor=${view.nextCursor}`)).recent[0].id).toBe(seven.event);
  const full = await f.snapshot();
  expect(full.recent.map(({ id, sourceCount, unreadCount }) => [id, sourceCount, unreadCount]))
    .toEqual([[eleven.event, 1, 1], [seven.event, 1, 1], [nine.event, 2, 2]]);
  expect(JSON.stringify(full)).not.toContain('C:/private');
  const groupUrl = `${attentionUrl}/groups/${nine.event}`;
  const details = await f.request('GET', `${groupUrl}?revision=${full.revision}&limit=1`);
  expect(details.statusCode).toBe(200);
  expect(details.json().data).toMatchObject({ sourceCount: 2, unreadCount: 2, items: [{ id: nine.event }] });
  const more = await f.request('GET', `${groupUrl}?revision=${full.revision}&cursor=${details.json().data.cursor}`);
  expect(more.json().data.items.map(({ id }: { id: string }) => id)).toEqual([six.event]);
  expect((await f.request('GET', `${groupUrl}?revision=${full.revision}`, undefined, f.familyToken)).statusCode).toBe(403);
  const ignore = await f.request('PATCH', `${attentionUrl}/events`, { action: 'ignore', ids: [six.event] });
  expect(ignore.statusCode).toBe(200);
  for (const resumed of await refetchOnChange([desktop, mobile, web], ignore.json().data.revision, [six.event])) {
    expect(resumed.ignored.map(({ id }) => id)).toEqual([six.event]);
    expect(resumed.recent.map(({ id, sourceCount }) => [id, sourceCount])).toEqual([[eleven.event, 1], [seven.event, 1], [nine.event, 1]]);
    expect(resumed.counts.unreadCount).toBe(3);
  }
  expect((await f.request('GET', `${groupUrl}?revision=${full.revision}&cursor=${details.json().data.cursor}`)).json().error.code)
    .toBe('ATTENTION_CURSOR_STALE');
  const restore = await f.request('PATCH', `${attentionUrl}/events`, { action: 'unignore', ids: [six.event] });
  expect(restore.statusCode).toBe(200);
  for (const snapshot of await refetchOnChange([desktop, mobile, web], restore.json().data.revision, [six.event])) {
    expect(snapshot.ignored).toEqual([]);
    expect(snapshot.recent.find(({ id }) => id === nine.event)?.sourceCount).toBe(2);
  }

  const pendingTarget = await f.activate(await f.session());
  f.send('code.question.requested', { ...pendingTarget, reqId: randomUUID(), title: 'Owner question', questions: [] });
  await vi.waitFor(async () => expect((await f.snapshot()).counts.pendingCount).toBe(1));
  const [pendingQuestion] = (await f.snapshot()).pending;
  expect((await f.request('PATCH', `${attentionUrl}/events`, { action: 'ignore', ids: [pendingQuestion.id] })).json().data.counts)
    .toEqual({ unreadCount: 4, pendingCount: 1, ignoredPendingCount: 1 });
  await f.request('PATCH', `${attentionUrl}/events`, { action: 'unignore', ids: [pendingQuestion.id] });
  expect((await f.request('PATCH', `${attentionUrl}/preferences`, { quiet: true })).json().data.counts)
    .toEqual({ unreadCount: 1, pendingCount: 1, ignoredPendingCount: 0 });
  expect((await f.snapshot()).recent).toEqual([]);
  await f.request('PATCH', `${attentionUrl}/preferences`, { quiet: false });

  await f.db.query("UPDATE code_sessions SET external_session_ref='external-fixture', recovery_status='pending' WHERE id=$1", [first]);
  let finishRecovery: (() => void) | undefined;
  f.rpc.set('code.recovery.resume', () => ({ status: 'failed', notStarted: true, reason: 'synthetic provider failure' }));
  const recover = () => f.request('POST', `/api/v1/code/sessions/${first}/recovery/retry`);
  expect((await recover()).json().data).toMatchObject({ status: 'recovery_failed', error: 'synthetic provider failure' });
  expect((await f.snapshot()).recent).toHaveLength(3);
  f.rpc.set('code.recovery.resume', () => new Promise((resolve) => { finishRecovery = () => resolve({ status: 'recovered' }); }));
  const recovery = recover();
  await vi.waitFor(async () => expect((await f.db.query<{ recovery_status: string }>('SELECT recovery_status FROM code_sessions WHERE id=$1', [first]))[0].recovery_status)
    .toBe('recovering'));
  expect((await f.snapshot()).recent).toHaveLength(3);
  await vi.waitFor(() => expect(desktop.frames.some(({ type, payload }) => type === 'code.recovery.updated' && payload?.status === 'recovering')).toBe(true));
  // 等待真实恢复 RPC 写入测试夹具，以免尚未发送便释放回复。
  await vi.waitFor(() => expect(finishRecovery).toBeDefined());
  finishRecovery!();
  expect((await recovery).json().data.status).toBe('recovered');
  const after = await f.snapshot();
  for (const snapshot of await refetchOnChange([desktop, mobile, web], after.revision)) {
    expect(snapshot.recent.map(({ id }) => id)).toEqual([seven.event]);
  }
  expect(await f.db.query('SELECT DISTINCT settled_reason FROM code_attention_events WHERE code_session_id=$1', [first]))
    .toEqual([{ settled_reason: 'recovered' }]);
  await f.stream({ ...six, kind: 'error', content: 'late' });
  expect((await f.snapshot()).recent.map(({ id }) => id)).toEqual([seven.event]);

  const archive = (id: string, state = 'archive') => f.request('POST', `/api/v1/code/sessions/${id}/${state}`);
  const archived = await archive(second);
  expect(archived.statusCode).toBe(200);
  expect((await f.snapshot()).recent).toEqual([]);
  expect((await archive(second, 'unarchive')).statusCode).toBe(200);
  await f.stream({ ...seven, kind: 'error', content: 'late after unarchive' });
  expect((await f.snapshot()).recent).toEqual([]);
  expect((await archive(second)).statusCode).toBe(200);
  expect((await f.request('DELETE', `/api/v1/code/sessions/${second}`)).statusCode).toBe(200);
  expect(await f.db.query('SELECT id FROM code_attention_events WHERE code_session_id=$1', [second])).toEqual([]);
  expect(family.frames.filter(({ type }) => type.startsWith('code.attention.'))).toEqual([]);
  await f.restart();
  await f.stream({ ...six, kind: 'error', content: 'late after restart' });
  expect((await f.snapshot()).recent).toEqual([]);
}), 45_000);

it('applies the seven-day boundary and start-up backfill using stable sources and completion evidence', async () => withAttentionFixture(async (f) => {
  const root = await f.session();
  const child = await f.session();
  await f.db.query('UPDATE code_sessions SET parent_session_id=$1 WHERE id=$2', [root, child]);
  const old = await f.activate(root);
  await f.stream({ ...old, kind: 'error', content: 'failed' });
  const rootDone = await f.activate(root, '2');
  await f.stream({ ...rootDone, kind: 'done', content: 'done' });
  await f.stream({ ...await f.activate(child), kind: 'done', content: 'done' });
  expect((await f.snapshot()).recent.map(({ kind, sessionId }) => [kind, sessionId])).toEqual([['root_completed', root]]);
  expect(await f.db.query("SELECT settled_reason FROM code_attention_events WHERE kind='failed' AND code_session_id=$1", [root]))
    .toEqual([{ settled_reason: 'newer_success' }]);

  const live = await f.session();
  const outside = await f.session();
  const ambiguous = await f.session();
  const historicalDone = await f.session();
  await f.stream({ ...await f.activate(historicalDone), kind: 'done', content: 'historical success' });
  await f.db.query('DELETE FROM code_attention_events WHERE code_session_id=$1', [historicalDone]);
  await f.db.query(`UPDATE code_turn_runs SET ended_at=(SELECT forward_from FROM code_attention_meta)-INTERVAL '1 second'
    WHERE code_session_id=$1`, [historicalDone]);
  await f.stream({ ...await f.activate(live), kind: 'error', content: 'live failure' });
  await f.stream({ ...await f.activate(outside), kind: 'error', content: 'outside failure' });
  await f.db.query("UPDATE code_sessions SET status='failed' WHERE id=$1", [ambiguous]);
  await f.db.query('DELETE FROM code_attention_events WHERE code_session_id=$1', [live]);
  await f.db.query("UPDATE code_turn_runs SET ended_at=NOW()-INTERVAL '7 days'+INTERVAL '1 hour' WHERE code_session_id=$1", [live]);
  await f.db.query("UPDATE code_attention_events SET occurred_at=NOW()-INTERVAL '7 days' WHERE code_session_id=$1", [outside]);
  await f.db.query("UPDATE code_turn_runs SET ended_at=NOW()-INTERVAL '7 days' WHERE code_session_id=$1", [outside]);
  expect((await f.snapshot()).recent.some(({ sessionId }) => sessionId === outside)).toBe(false);
  // 具备真实旧来源的待办在启动对账时承接，保留精确原事项 ID。
  const pending = await f.session();
  await f.db.query(`INSERT INTO code_questions (code_session_id,req_id,title,questions_json) VALUES ($1,'historical','private source','[]')`, [pending]);
  await f.restart();
  const after = await f.snapshot();
  expect(after.pending.map(({ sessionId }) => sessionId)).toEqual([pending]);
  expect(after.recent.map(({ sessionId }) => sessionId)).toEqual([root, live]);
  expect(await f.db.query('SELECT settled_reason FROM code_attention_events WHERE code_session_id=$1', [outside])).toEqual([{ settled_reason: 'expired' }]);
  await f.restart();
  expect(await f.snapshot()).toEqual(after);
  // 项目撤权期间账户级失效通知仍只发给主人。
  const owner = await f.client();
  const family = await f.client(f.familyToken);
  expect((await f.request('DELETE', `/api/v1/code/projects/${f.projectId}`)).statusCode).toBe(200);
  const revoked = await f.snapshot();
  expect(revoked.counts).toEqual({ unreadCount: 0, pendingCount: 0, ignoredPendingCount: 0 });
  await vi.waitFor(() => expect(owner.frames).toContainEqual(expect.objectContaining({ type: 'code.attention.changed',
    payload: { revision: revoked.revision, affectedIds: [], refetchAll: true } })));
  expect(family.frames.filter(({ type }) => type.startsWith('code.attention.'))).toEqual([]);
  expect(await f.db.query('SELECT id FROM code_attention_events')).toEqual([]);
}), 45_000);

it('projects an owned disconnect and abort once, and rejects a later result for those turns', async () => withAttentionFixture(async (f) => {
  const first = await f.activate(await f.session());
  f.send('code.question.requested', { ...first, reqId: randomUUID(), title: 'Pending', questions: [] });
  await vi.waitFor(async () => expect((await f.snapshot()).counts.pendingCount).toBe(1));
  await f.disconnectWorker();
  await vi.waitFor(async () => expect((await f.snapshot()).recent.map(({ kind }) => kind)).toEqual(['disconnected']), { timeout: 5000 });
  expect((await f.snapshot()).counts.pendingCount).toBe(0);
  await f.connectWorker();
  await f.stream({ ...first, kind: 'done', content: 'late' });
  const second = await f.activate(await f.session());
  const stop = await f.request('POST', `/api/v1/code/sessions/${second.sessionId}/abort`, { force: true });
  expect(stop.statusCode).toBe(200);
  await f.stream({ ...second, kind: 'error', content: 'late' });
  expect((await f.snapshot()).recent.map(({ kind }) => kind)).toEqual(['aborted', 'disconnected']);
  expect(await f.db.query('SELECT kind FROM code_attention_events WHERE code_session_id=$1', [second.sessionId])).toEqual([{ kind: 'aborted' }]);
}), 30_000);
