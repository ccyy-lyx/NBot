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
    expect(await db.runMigrations()).toEqual(['0051_code_attention.sql']);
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
  const client = (token = ownerToken) => connect(`/ws/client?token=${encodeURIComponent(token)}`);
  const installId = randomUUID();
  const receiptStoreId = randomUUID();
  let worker: Awaited<ReturnType<typeof connect>>;
  const rpc = new Map<string, () => unknown>();
  async function connectWorker() {
    worker = await connect('/ws/worker', { 'x-worker-token': workerToken });
    const ws = worker.ws;
    ws.on('message', (raw) => {
      const frame = JSON.parse(raw.toString()) as Frame;
      if (!frame.reqId || ws.readyState !== WebSocket.OPEN) return;
      ws.send(JSON.stringify({ type: 'rpc.response', reqId: frame.reqId, ok: true, data: rpc.get(frame.method ?? '')?.() ?? {} }));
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
  const snapshot = async (query = ''): Promise<CodeAttentionListDto> => {
    const result = await request('GET', `${attentionUrl}${query}`);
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
  return { get db() { return bundle.dbContext; }, request, client, familyToken, ownerId, session, activate, send, stream, snapshot, restart, rpc, projectId };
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
  for (const client of [desktop, mobile, web]) await vi.waitFor(() => expect(client.frames).toContainEqual(expect.objectContaining({
    type: 'code.attention.changed', payload: { revision: '3', affectedIds: [a.id], refetchAll: false },
  })), { timeout: 5000 });
  expect((await f.snapshot(`?sessionId=${target.sessionId}`)).pending.find(({ id }) => id === a.id)?.readAt).toBeTruthy();
  f.send('code.approval.requested', approval);
  const decisions = await Promise.all([1, 2].map(() => f.request('POST', `/api/v1/code/approvals/${a.sourceId}/decision`, { decision: 'approve' })));
  expect(decisions.map(({ statusCode }) => statusCode).sort()).toEqual([200, 409]);
  expect((await f.snapshot()).pending.map(({ id }) => id)).toEqual([q.id]);
  const resolved = await f.request('PATCH', `${attentionUrl}/events`, { action: 'ignore', ids: [a.id] });
  expect(resolved.statusCode).toBe(409);
  expect(resolved.json().error.code).toBe('ALREADY_RESOLVED');
  const answer = await f.request('POST', `/api/v1/code/questions/${q.sourceId}/answer`, { answers: [{ questionId: 'q1', text: 'done' }] });
  expect(answer.statusCode).toBe(200);
  f.send('code.question.requested', question);
  const settled = await f.snapshot();
  expect(settled.revision).toBe('5');
  expect(settled.counts.pendingCount).toBe(0);
  expect(family.frames.filter(({ type }) => type.startsWith('code.attention.'))).toEqual([]);
  const reconnected = await f.client();
  expect(reconnected.ws.readyState).toBe(WebSocket.OPEN);
  expect(await f.snapshot()).toEqual(settled);
  await f.restart();
  f.send('code.approval.requested', approval);
  f.send('code.question.requested', question);
  expect(await f.snapshot()).toEqual(settled);
  expect(await f.db.query('SELECT kind, read_at IS NOT NULL AS read, settled_at IS NOT NULL AS settled FROM code_attention_events ORDER BY kind'))
    .toEqual([{ kind: 'approval', read: true, settled: true }, { kind: 'question', read: false, settled: true }]);
}), 45_000);
