import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readdir, copyFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { performance } from 'node:perf_hooks';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import pg from 'pg';
import WebSocket from 'ws';
import {
  CodeSessionStatusSchema, CodeSubagentStatusSchema, type CodeAttentionListDto,
} from '@nbot/shared';
import { createApp } from '../src/app.js';
import { createDbContext, type DbContext } from '../src/db/index.js';
import * as codeAttentionModule from '../src/services/codeAttention.js';
import { CodeAttentionService, reconcileAttentionForRestore, recordRunAttention } from '../src/services/codeAttention.js';
import { settleExpiredRecentEventsTx } from '../src/services/codeAttentionGroups.js';
import { withCodeSessionDispatch } from '../src/services/codeDispatchState.js';
import type { ClientHub } from '../src/ws/clientHub.js';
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
    expect(snapshot.json().data).toEqual({ revision: '0', quiet: false, counts, pending: [], recent: [], ignored: [], nextCursor: null, dataEpoch: expect.any(String), permissionGeneration: expect.any(String), watermark: expect.stringMatching(/^(0|[1-9]\d{0,18})$/), watermarkSignature: expect.any(String), watermarkSnapshotAt: expect.any(String), watermarkValidUntil: expect.any(String) });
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

/** 列表响应新增每次签发不同的签名水位/协议上下文；业务快照对比时剥离这些瞬时字段，水位字段另由协议集成测试逐项验签。 */
function businessSnapshot<T extends object>(snapshot: T): T {
  const rest = { ...(snapshot as Record<string, unknown>) };
  delete rest.watermark;
  delete rest.watermarkSignature;
  delete rest.watermarkSnapshotAt;
  delete rest.watermarkValidUntil;
  delete rest.dataEpoch;
  delete rest.permissionGeneration;
  return rest as T;
}

type AttentionTestClock = { set(iso: string): Promise<void>; read(): Promise<string> };

/** 隔离测试用数据库时钟：只在一次性测试库安装 test_clock schema，真实业务 SQL 的 NOW()/clock_timestamp() 共用该时点。 */
async function ensureTestClockSchema(db: DbContext, initialIso: string, resetValue: boolean) {
  await db.exec(`CREATE SCHEMA IF NOT EXISTS test_clock;
    CREATE TABLE IF NOT EXISTS test_clock.clock_state (
      singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
      clock_value TIMESTAMPTZ NOT NULL
    );`);
  if (resetValue) {
    await db.query('DELETE FROM test_clock.clock_state');
    await db.query('INSERT INTO test_clock.clock_state (clock_value) VALUES ($1::timestamptz)', [initialIso]);
  } else {
    await db.query('INSERT INTO test_clock.clock_state (clock_value) VALUES ($1::timestamptz) ON CONFLICT (singleton) DO NOTHING', [initialIso]);
  }
  await db.exec(`CREATE OR REPLACE FUNCTION test_clock.now() RETURNS TIMESTAMPTZ LANGUAGE sql VOLATILE
      AS $$ SELECT clock_value FROM test_clock.clock_state WHERE singleton $$;
    CREATE OR REPLACE FUNCTION test_clock.clock_timestamp() RETURNS TIMESTAMPTZ LANGUAGE sql VOLATILE
      AS $$ SELECT clock_value FROM test_clock.clock_state WHERE singleton $$;`);
}

async function installPostgresTestClock(databaseUrl: string, initialIso: string) {
  const admin = new pg.Client({ connectionString: databaseUrl });
  await admin.connect();
  try {
    const [dbRow] = (await admin.query<{ name: string }>('SELECT current_database() AS name')).rows;
    const databaseName = dbRow!.name;
    if (!/^[a-z0-9_]+$/.test(databaseName)) throw new Error(`unexpected test database name: ${databaseName}`);
    await admin.query('CREATE SCHEMA test_clock');
    await admin.query(`CREATE TABLE test_clock.clock_state (
      singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
      clock_value TIMESTAMPTZ NOT NULL
    )`);
    await admin.query('INSERT INTO test_clock.clock_state (clock_value) VALUES ($1::timestamptz)', [initialIso]);
    await admin.query(`CREATE FUNCTION test_clock.now() RETURNS TIMESTAMPTZ LANGUAGE sql VOLATILE
      AS $$ SELECT clock_value FROM test_clock.clock_state WHERE singleton $$`);
    await admin.query(`CREATE FUNCTION test_clock.clock_timestamp() RETURNS TIMESTAMPTZ LANGUAGE sql VOLATILE
      AS $$ SELECT clock_value FROM test_clock.clock_state WHERE singleton $$`);
    await admin.query(`ALTER DATABASE "${databaseName}" SET search_path = test_clock, public, pg_catalog`);
  } finally {
    await admin.end();
  }
}

function testClockFor(db: DbContext, context: { bundle?: Awaited<ReturnType<typeof createApp>> }): AttentionTestClock {
  return {
    async set(iso: string) {
      const current = context.bundle?.dbContext ?? db;
      await current.query('UPDATE test_clock.clock_state SET clock_value = $1::timestamptz WHERE singleton', [iso]);
    },
    async read() {
      const current = context.bundle?.dbContext ?? db;
      const [row] = await current.query<{ value: string }>(
        'SELECT clock_value::text AS value FROM test_clock.clock_state WHERE singleton'
      );
      return row!.value;
    },
  };
}

// 终态写入与历史夹具共用同一批次；stream_ack 不代表 onTurnTerminal 已提交，必须等到真实 terminal_processed_at。
async function waitForTerminalProcessed(db: DbContext, sessionId: string, runId: string) {
  return vi.waitFor(async () => {
    const [row] = await db.query<{ terminal_processed_at: Date | string | null }>(
      `SELECT terminal_processed_at FROM code_turn_runs WHERE code_session_id = $1 AND run_id = $2`,
      [sessionId, runId]
    );
    expect(row?.terminal_processed_at).toBeTruthy();
  }, { timeout: 5000 });
}

async function withAttentionFixture(
  run: (fixture: Awaited<ReturnType<typeof makeAttentionFixture>>) => Promise<void>,
  options: { clockIso?: string } = {}
) {
  const home = await mkdtemp(path.join(tmpdir(), 'nbot-attention-integration-'));
  vi.stubEnv('NBOT_HOME', home);
  const sockets: WebSocket[] = [];
  const bundles: Awaited<ReturnType<typeof createApp>>[] = [];
  try {
    await run(await makeAttentionFixture(home, sockets, bundles, options.clockIso));
  } finally {
    for (const ws of sockets) ws.terminate();
    for (const bundle of bundles.reverse()) await bundle.close();
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  }
}

async function makeAttentionFixture(
  home: string,
  sockets: WebSocket[],
  bundles: Awaited<ReturnType<typeof createApp>>[],
  clockIso?: string
) {
  const workerToken = randomUUID();
  const jwtSecret = randomUUID();
  const configured = await dispatchDatabaseUrl();
  const databaseUrl = configured === 'pglite://memory' ? `pglite://${path.join(home, 'db')}` : configured;
  const isPglite = databaseUrl.startsWith('pglite://');
  if (clockIso && !isPglite) await installPostgresTestClock(databaseUrl, clockIso);
  let bundle: Awaited<ReturnType<typeof createApp>>;
  let address: string;
  const clockContext: { bundle?: Awaited<ReturnType<typeof createApp>> } = {};
  let clock: AttentionTestClock | undefined;
  const start = async () => {
    bundle = await createApp({ databaseUrl, jwtSecret, workerToken, masterKey: randomUUID(), logger: false,
      enableBackupScheduler: false, workerGraceMs: 60 });
    bundles.push(bundle);
    clockContext.bundle = bundle;
    if (clockIso && isPglite) {
      await ensureTestClockSchema(bundle.dbContext, clockIso, !clock);
      await bundle.dbContext.exec('SET search_path = test_clock, public, pg_catalog');
    }
    if (clockIso && !clock) clock = testClockFor(bundle.dbContext, clockContext);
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
      const frame = JSON.parse(raw.toString()) as Frame & { params?: Record<string, unknown> };
      if (!frame.reqId) return;
      const handler = rpc.get(frame.method ?? '');
      const data = handler ? handler() : frame.method === 'projects.sync_dirs'
        ? { authorizedDirs: frame.params?.authorizedDirs ?? [], authorizationApplied: true } : {};
      void Promise.resolve(data).then((resolved) => {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'rpc.response', reqId: frame.reqId, ok: true, data: resolved }));
      });
    });
    send('worker.hello', { installId, nodeKey: 'attention-worker', agents: { codex: { ready: true } }, dispatchProtocol: 1, receiptStoreId, authorizationSync: 3 });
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
  const stream = async (payload: Record<string, unknown>, eventIdOverride?: string) => {
    const eventId = eventIdOverride ?? randomUUID();
    send('code.stream', { ...payload, eventId });
    await vi.waitFor(() => expect(worker.frames.some((frame) => frame.type === 'code.stream_ack' && frame.payload?.eventId === eventId))
      .toBe(true), { timeout: 5000 });
    return eventId;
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
  return { get db() { return bundle.dbContext; }, get bundle() { return bundle; }, databaseUrl, request, client, familyToken, ownerId, session,
    activate, send, stream, snapshot, restart, rpc, projectId, disconnectWorker, connectWorker, home, clock,
    get workerFrames() { return worker.frames; } };
}

type AttentionClient = Awaited<ReturnType<Awaited<ReturnType<typeof makeAttentionFixture>>['client']>>;

const ATTENTION_SYNC_BUDGET_MS = 5_000;
const ATTENTION_SYNC_TIMEOUT = 'ATTENTION_SYNC_TIMEOUT';

function attentionSyncError(message: string): Error & { code: string } {
  return Object.assign(new Error(`${ATTENTION_SYNC_TIMEOUT}: ${message}`), { code: ATTENTION_SYNC_TIMEOUT });
}

/** 从发起端收到写入确认的单调时点起核验五秒契约；边界等号含在时限内。 */
function assertAttentionSyncWithinBudget(
  confirmedAt: number,
  at: number,
  label: string,
  budgetMs = ATTENTION_SYNC_BUDGET_MS,
) {
  const elapsed = at - confirmedAt;
  if (!Number.isFinite(elapsed) || elapsed < 0 || elapsed > budgetMs) {
    throw attentionSyncError(`${label} elapsed ${elapsed.toFixed(1)}ms exceeds ${budgetMs}ms from write confirmation`);
  }
  return elapsed;
}

const lastAttentionRevisions = new WeakMap<AttentionClient, string>();

// 从发起端收到写入确认开始单调计时，覆盖等待广播、中间等待与三端重取一致，且版本不倒退。
async function refetchOnChange(
  clients: AttentionClient[],
  revision: string,
  confirmedAt: number,
  options: { affectedIds?: string[]; budgetMs?: number } = {},
) {
  const budgetMs = options.budgetMs ?? ATTENTION_SYNC_BUDGET_MS;
  const { affectedIds } = options;
  assertAttentionSyncWithinBudget(confirmedAt, performance.now(), 'before-notification', budgetMs);
  const snapshots = await Promise.all(clients.map(async (client, index) => {
    const label = `client#${index}`;
    let change: Frame | undefined;
    try {
      await vi.waitFor(() => {
        assertAttentionSyncWithinBudget(confirmedAt, performance.now(), `${label}:wait-notification`, budgetMs);
        change = client.frames.find(({ type, payload }) => type === 'code.attention.changed' && payload?.revision === revision);
        expect(change, `${label} missing code.attention.changed revision ${revision}`).toBeDefined();
        if (affectedIds) expect(change?.payload).toEqual({ revision, affectedIds, refetchAll: false, dataEpoch: expect.any(String), watermark: expect.any(String), watermarkSignature: expect.any(String), watermarkSnapshotAt: expect.any(String), watermarkValidUntil: expect.any(String) });
      }, { timeout: Math.max(1, Math.ceil(budgetMs - (performance.now() - confirmedAt))), interval: 5 });
    } catch (error) {
      if (error && typeof error === 'object' && (error as { code?: unknown }).code === ATTENTION_SYNC_TIMEOUT) throw error;
      assertAttentionSyncWithinBudget(confirmedAt, performance.now(), `${label}:notification-deadline`, budgetMs);
      throw attentionSyncError(`${label}:notification ${error instanceof Error ? error.message : String(error)}`);
    }
    assertAttentionSyncWithinBudget(confirmedAt, performance.now(), `${label}:after-notification`, budgetMs);
    const snapshot = await client.snapshot();
    const elapsedMs = assertAttentionSyncWithinBudget(confirmedAt, performance.now(), `${label}:after-refetch`, budgetMs);
    expect(snapshot.revision, `${label} refetch revision regressed`).toBe(revision);
    const previous = lastAttentionRevisions.get(client);
    if (previous !== undefined) expect(BigInt(snapshot.revision)).toBeGreaterThanOrEqual(BigInt(previous));
    lastAttentionRevisions.set(client, snapshot.revision);
    return { snapshot, elapsedMs };
  }));
  for (let index = 1; index < snapshots.length; index += 1) {
    expect(businessSnapshot(snapshots[index]!.snapshot), `client#${index} snapshot differs from client#0`)
      .toEqual(businessSnapshot(snapshots[0]!.snapshot));
  }
  return snapshots.map(({ snapshot }) => snapshot);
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
  expect(businessSnapshot(await f.snapshot())).toEqual(businessSnapshot(first));
  expect((await f.request('PATCH', `${attentionUrl}/events`, { action: 'ignore', ids: [a.sourceId] })).statusCode).toBe(404);
  const read = await f.request('PATCH', `${attentionUrl}/events/${a.id}/read`);
  const readConfirmedAt = performance.now();
  expect(read.json().data).toEqual({ revision: '3', changedIds: [a.id], counts: { unreadCount: 1, pendingCount: 2, ignoredPendingCount: 0 } });
  const stale = await f.request('GET', `${attentionUrl}?view=pending&cursor=${one.nextCursor}`);
  expect(stale.statusCode).toBe(409);
  expect(stale.json().error.code).toBe('ATTENTION_CURSOR_STALE');
  expect((await f.request('PATCH', `${attentionUrl}/events`, { action: 'ignore', ids: [a.id, q.id] })).json().error)
    .toEqual({ code: 'VALIDATION_ERROR', message: 'Invalid attention request', userMessage: '收件箱请求格式有误，请检查后重试' });
  for (const snapshot of await refetchOnChange([desktop, mobile, web], '3', readConfirmedAt, { affectedIds: [a.id] })) {
    expect(snapshot).toMatchObject({ revision: '3', counts: { pendingCount: 2, unreadCount: 1 } });
    expect(snapshot.pending).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: a.id, readAt: expect.any(String) }), expect.objectContaining({ id: q.id, readAt: null }),
    ]));
  }
  expect((await f.snapshot(`?sessionId=${target.sessionId}`)).pending.find(({ id }) => id === a.id)?.readAt).toBeTruthy();
  f.send('code.approval.requested', approval);
  const decisionResults = await Promise.all([1, 2].map(async () => {
    const response = await f.request('POST', `/api/v1/code/approvals/${a.sourceId}/decision`, { decision: 'approve' });
    return { response, confirmedAt: performance.now() };
  }));
  expect(decisionResults.map(({ response }) => response.statusCode).sort()).toEqual([200, 409]);
  const winningDecision = decisionResults.find(({ response }) => response.statusCode === 200)!;
  for (const snapshot of await refetchOnChange([desktop, mobile, web], '4', winningDecision.confirmedAt, { affectedIds: [a.id] })) {
    expect(snapshot.revision).toBe('4');
    expect(snapshot.pending.map(({ id }) => id)).toEqual([q.id]);
  }
  const resolved = await f.request('PATCH', `${attentionUrl}/events`, { action: 'ignore', ids: [a.id] });
  expect(resolved.statusCode).toBe(409);
  expect(resolved.json().error.code).toBe('ALREADY_RESOLVED');
  const answer = await f.request('POST', `/api/v1/code/questions/${q.sourceId}/answer`, { answers: [{ questionId: 'q1', text: 'done' }] });
  const answerConfirmedAt = performance.now();
  expect(answer.statusCode).toBe(200);
  for (const snapshot of await refetchOnChange([desktop, mobile, web], '5', answerConfirmedAt, { affectedIds: [q.id] })) {
    expect(snapshot).toMatchObject({ revision: '5', counts: { pendingCount: 0, unreadCount: 0 }, pending: [] });
  }
  f.send('code.question.requested', question);
  const settled = await f.snapshot();
  expect(settled.revision).toBe('5');
  expect(settled.counts.pendingCount).toBe(0);
  expect(family.frames.filter(({ type }) => type.startsWith('code.attention.'))).toEqual([]);
  const reconnected = await f.client();
  expect(reconnected.ws.readyState).toBe(WebSocket.OPEN);
  expect(businessSnapshot(await reconnected.snapshot())).toEqual(businessSnapshot(settled));
  await f.restart();
  f.send('code.approval.requested', approval);
  f.send('code.question.requested', question);
  expect(businessSnapshot(await (await f.client()).snapshot())).toEqual(businessSnapshot(settled));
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
  const ignoreConfirmedAt = performance.now();
  expect(ignore.statusCode).toBe(200);
  for (const resumed of await refetchOnChange([desktop, mobile, web], ignore.json().data.revision, ignoreConfirmedAt, { affectedIds: [six.event] })) {
    expect(resumed.ignored.map(({ id }) => id)).toEqual([six.event]);
    expect(resumed.recent.map(({ id, sourceCount }) => [id, sourceCount])).toEqual([[eleven.event, 1], [seven.event, 1], [nine.event, 1]]);
    expect(resumed.counts.unreadCount).toBe(3);
  }
  expect((await f.request('GET', `${groupUrl}?revision=${full.revision}&cursor=${details.json().data.cursor}`)).json().error.code)
    .toBe('ATTENTION_CURSOR_STALE');
  const restore = await f.request('PATCH', `${attentionUrl}/events`, { action: 'unignore', ids: [six.event] });
  const restoreConfirmedAt = performance.now();
  expect(restore.statusCode).toBe(200);
  for (const snapshot of await refetchOnChange([desktop, mobile, web], restore.json().data.revision, restoreConfirmedAt, { affectedIds: [six.event] })) {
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
  const recoveryResponse = await recovery;
  const recoveryConfirmedAt = performance.now();
  expect(recoveryResponse.json().data.status).toBe('recovered');
  const after = await f.snapshot();
  for (const snapshot of await refetchOnChange([desktop, mobile, web], after.revision, recoveryConfirmedAt)) {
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
  await waitForTerminalProcessed(f.db, root, old.runId);
  const rootDone = await f.activate(root, '2');
  await f.stream({ ...rootDone, kind: 'done', content: 'done' });
  await waitForTerminalProcessed(f.db, root, rootDone.runId);
  const childDone = await f.activate(child);
  await f.stream({ ...childDone, kind: 'done', content: 'done' });
  await waitForTerminalProcessed(f.db, child, childDone.runId);
  expect((await f.snapshot()).recent.map(({ kind, sessionId }) => [kind, sessionId])).toEqual([['root_completed', root]]);
  expect(await f.db.query("SELECT settled_reason FROM code_attention_events WHERE kind='failed' AND code_session_id=$1", [root]))
    .toEqual([{ settled_reason: 'newer_success' }]);

  const live = await f.session();
  const outside = await f.session();
  const ambiguous = await f.session();
  const historicalDone = await f.session();
  const historicalTarget = await f.activate(historicalDone);
  await f.stream({ ...historicalTarget, kind: 'done', content: 'historical success' });
  // 先等终态处理真实提交，再删除事件与回填历史 ended_at；否则历史回填可能晚于 DELETE 写回。
  await waitForTerminalProcessed(f.db, historicalDone, historicalTarget.runId);
  await f.db.query('DELETE FROM code_attention_events WHERE code_session_id=$1', [historicalDone]);
  await f.db.query(`UPDATE code_turn_runs SET ended_at=(SELECT forward_from FROM code_attention_meta)-INTERVAL '1 second'
    WHERE code_session_id=$1`, [historicalDone]);
  const liveTarget = await f.activate(live);
  await f.stream({ ...liveTarget, kind: 'error', content: 'live failure' });
  await waitForTerminalProcessed(f.db, live, liveTarget.runId);
  const outsideTarget = await f.activate(outside);
  await f.stream({ ...outsideTarget, kind: 'error', content: 'outside failure' });
  await waitForTerminalProcessed(f.db, outside, outsideTarget.runId);
  await f.db.query("UPDATE code_sessions SET status='failed' WHERE id=$1", [ambiguous]);
  await f.db.query('DELETE FROM code_attention_events WHERE code_session_id=$1', [live]);
  await f.db.query("UPDATE code_turn_runs SET ended_at=NOW()-INTERVAL '7 days'+INTERVAL '1 hour' WHERE code_session_id=$1", [live]);
  await f.db.query("UPDATE code_attention_events SET occurred_at=NOW()-INTERVAL '7 days' WHERE code_session_id=$1", [outside]);
  await f.db.query("UPDATE code_turn_runs SET ended_at=NOW()-INTERVAL '7 days' WHERE code_session_id=$1", [outside]);
  // 夹具直接改来源模拟旧程序绕过失效入口，读取前按新约定标脏待对账重建。
  await f.db.query('UPDATE code_attention_group_cache_meta SET dirty = TRUE');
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
  expect(businessSnapshot(await f.snapshot())).toEqual(businessSnapshot(after));
  // 项目撤权期间账户级失效通知仍只发给主人。
  const owner = await f.client();
  const family = await f.client(f.familyToken);
  expect((await f.request('DELETE', `/api/v1/code/projects/${f.projectId}`)).statusCode).toBe(200);
  const revoked = await f.snapshot();
  expect(revoked.counts).toEqual({ unreadCount: 0, pendingCount: 0, ignoredPendingCount: 0 });
  await vi.waitFor(() => expect(owner.frames).toContainEqual(expect.objectContaining({ type: 'code.attention.changed',
    payload: expect.objectContaining({ revision: revoked.revision, affectedIds: [], refetchAll: true, dataEpoch: expect.any(String), watermark: expect.any(String), watermarkSignature: expect.any(String), watermarkSnapshotAt: expect.any(String), watermarkValidUntil: expect.any(String) }) })));
  expect(family.frames.filter(({ type }) => type.startsWith('code.attention.'))).toEqual([]);
  expect(await f.db.query('SELECT id FROM code_attention_events')).toEqual([]);
}), 45_000);

it('C1 projects root_completed only after orchestration settles and keeps replays idempotent', async () => withAttentionFixture(async (f) => {
  const root = await f.session();
  const old = await f.activate(root, '1');
  await f.stream({ ...old, kind: 'error', content: 'old failure' });
  const waitProcessed = (sessionId: string, runId: string) => vi.waitFor(async () => {
    const [row] = await f.db.query<{ terminal_processed_at: Date | string | null }>(
      `SELECT terminal_processed_at FROM code_turn_runs WHERE code_session_id = $1 AND run_id = $2`, [sessionId, runId]);
    expect(row?.terminal_processed_at).toBeTruthy();
  }, { timeout: 5000 });
  await waitProcessed(root, old.runId);
  expect((await f.snapshot()).recent.map(({ kind, sessionId }) => [kind, sessionId])).toEqual([['failed', root]]);

  const child = await f.session();
  await f.db.query('UPDATE code_sessions SET parent_session_id = $1, root_session_id = $1, depth = 1 WHERE id = $2', [root, child]);
  const [subagent] = await f.db.query<{ id: string }>(`INSERT INTO code_subagent_runs
    (parent_session_id, child_session_id, parent_run_id, title, prompt, status, permission_mode, writable, awaited, idempotency_key)
    VALUES ($1, $2, $3, 'delegated', 'run child', 'running', 'readonly', FALSE, TRUE, $4) RETURNING id`,
  [root, child, old.runId, randomUUID()]);
  expect(subagent.id).toBeTruthy();

  // 根轮次 done 但 awaited 子任务仍运行：编排进入 waiting_subagent，收件箱不得提前报完成。
  const rootDone = await f.activate(root, '2');
  await f.stream({ ...rootDone, kind: 'done', content: 'delegated' });
  await waitProcessed(root, rootDone.runId);
  await vi.waitFor(async () => expect((await f.db.query<{ status: string }>(
    'SELECT status FROM code_sessions WHERE id = $1', [root]))[0]?.status).toBe('waiting_subagent'));
  expect((await f.snapshot()).recent).toEqual([]);
  expect(await f.db.query("SELECT COUNT(*)::int AS count FROM code_attention_events WHERE code_session_id = $1 AND kind = 'root_completed'", [root]))
    .toEqual([{ count: 0 }]);
  // 新一轮成功仍结清对应旧异常。
  expect(await f.db.query("SELECT settled_reason FROM code_attention_events WHERE code_session_id = $1 AND kind = 'failed'", [root]))
    .toEqual([{ settled_reason: 'newer_success' }]);

  // 子任务完成会入队 subagent-wake 汇总，但汇总尚未成功执行前仍不得报完成。
  const childDone = await f.activate(child, '1');
  await f.stream({ ...childDone, kind: 'done', content: 'child result' });
  let wakeId = '';
  let summarySeq = '';
  await vi.waitFor(async () => {
    const [run] = await f.db.query<{ status: string }>('SELECT status FROM code_subagent_runs WHERE parent_session_id = $1', [root]);
    expect(run?.status).toBe('done');
    const [session] = await f.db.query<{ wake_client_msg_id: string | null; active_dispatch_seq: string | null; status: string }>(
      `SELECT wake_client_msg_id, active_dispatch_seq::text AS active_dispatch_seq, status FROM code_sessions WHERE id = $1`, [root]);
    expect(session?.wake_client_msg_id).toMatch(/^subagent-wake:/);
    expect(session?.active_dispatch_seq).not.toBeNull();
    expect(session?.status).toBe('running');
    wakeId = session.wake_client_msg_id!;
    summarySeq = session.active_dispatch_seq!;
  }, { timeout: 5000 });
  expect((await f.snapshot()).recent).toEqual([]);
  expect(await f.db.query("SELECT COUNT(*)::int AS count FROM code_attention_events WHERE code_session_id = $1 AND kind = 'root_completed'", [root]))
    .toEqual([{ count: 0 }]);

  // 汇总轮成功后才生成恰好一条 root_completed。
  const summaryRunId = randomUUID();
  const summaryPayload = {
    sessionId: root, clientMsgId: wakeId, dispatchSeq: summarySeq, runId: summaryRunId,
    kind: 'done', content: 'summary done',
  };
  const summaryEventId = await f.stream(summaryPayload);
  await waitProcessed(root, summaryRunId);
  await vi.waitFor(async () => expect((await f.snapshot()).recent.map(({ kind, sessionId }) => [kind, sessionId]))
    .toEqual([['root_completed', root]]));
  const afterSummary = await f.snapshot();
  expect(afterSummary.counts).toEqual({ unreadCount: 1, pendingCount: 0, ignoredPendingCount: 0 });
  expect(await f.db.query("SELECT kind, source_key FROM code_attention_events WHERE code_session_id = $1 AND kind = 'root_completed'", [root]))
    .toEqual([{ kind: 'root_completed', source_key: `run:seq:${summarySeq}` }]);

  // 汇总重复帧、终态重放与重启均不重复生成，旧异常仍保持结清。
  await f.stream(summaryPayload, summaryEventId);
  await f.db.query(`UPDATE code_turn_runs SET terminal_processed_at = NULL WHERE code_session_id = $1 AND run_id = ANY($2::text[])`,
    [root, [rootDone.runId, summaryRunId]]);
  await f.bundle.workerHub.replayPendingCodeTerminals();
  expect(await f.db.query("SELECT COUNT(*)::int AS count FROM code_attention_events WHERE code_session_id = $1 AND kind = 'root_completed'", [root]))
    .toEqual([{ count: 1 }]);
  expect(await f.db.query("SELECT settled_reason FROM code_attention_events WHERE code_session_id = $1 AND kind = 'failed'", [root]))
    .toEqual([{ settled_reason: 'newer_success' }]);
  await f.restart();
  const afterRestart = await f.snapshot();
  expect(afterRestart.recent.map(({ kind, sessionId }) => [kind, sessionId])).toEqual([['root_completed', root]]);
  expect(await f.db.query("SELECT COUNT(*)::int AS count FROM code_attention_events WHERE code_session_id = $1 AND kind = 'root_completed'", [root]))
    .toEqual([{ count: 1 }]);
}), 45_000);

it('C2/E-I02 anchors recent groups without sliding, pushes filters/paging to SQL, and rejects stale cursors', async () => withAttentionFixture(async (f) => {
  const sessionA = await f.session();
  const sessionB = await f.session();
  const sessionC = await f.session();
  const pendingSession = await f.session();
  const expirySession = await f.session();
  const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const at = (time: string) => `${yesterday}T${time}:00Z`;
  const seedRecent = async (sessionId: string, kind: 'failed' | 'disconnected', occurredAt: string, id?: string) => {
    const eventId = id ?? randomUUID();
    await f.db.query(`INSERT INTO code_attention_events (id, owner_user_id, code_session_id, kind, source_key, occurred_at)
      VALUES ($1, $2, $3, $4, $5, $6)`, [eventId, f.ownerId, sessionId, kind, `seed:${eventId}`, occurredAt]);
    // 夹具直接写来源替代真实入口，按新约定标记投影失效等待重建。
    await f.db.query('UPDATE code_attention_group_cache_meta SET dirty = TRUE');
    return eventId;
  };
  const seedQuestion = async (sessionId: string, occurredAt: string, options: { id?: string; ignored?: boolean } = {}) => {
    const eventId = options.id ?? randomUUID();
    const sourceId = randomUUID();
    await f.db.query(`INSERT INTO code_questions (id, code_session_id, req_id, title, questions_json, status, created_at)
      VALUES ($1, $2, $3, 'seed', '[]'::jsonb, 'pending', $4)`, [sourceId, sessionId, randomUUID(), occurredAt]);
    await f.db.query(`INSERT INTO code_attention_events (id, owner_user_id, code_session_id, kind, source_key, source_id, occurred_at, ignored_at)
      VALUES ($1, $2, $3, 'question', $4, $5, $6, $7)`,
    [eventId, f.ownerId, sessionId, `question:${sourceId}`, sourceId, occurredAt, options.ignored ? occurredAt : null]);
    return eventId;
  };

  const a1 = await seedRecent(sessionA, 'failed', at('09:00'), '00000000-0000-4000-8000-000000000001');
  const a2 = await seedRecent(sessionA, 'failed', at('09:00'), '00000000-0000-4000-8000-000000000002');
  const a3 = await seedRecent(sessionA, 'failed', at('09:06'), '00000000-0000-4000-8000-000000000003');
  const a4 = await seedRecent(sessionA, 'failed', at('09:11'), '00000000-0000-4000-8000-000000000004');
  const b1 = await seedRecent(sessionB, 'disconnected', at('09:07'), '00000000-0000-4000-8000-000000000005');
  const c1 = await seedRecent(sessionC, 'failed', at('09:00'), '00000000-0000-4000-8000-000000000010');
  const c2 = await seedRecent(sessionC, 'failed', at('09:06'), '00000000-0000-4000-8000-000000000011');
  const c3 = await seedRecent(sessionC, 'failed', at('09:11'), '00000000-0000-4000-8000-000000000012');
  // 超出七天保留期的来源不可见。
  await seedRecent(sessionC, 'failed', new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString(),
    '00000000-0000-4000-8000-000000000013');

  expect((await f.snapshot(`?sessionId=${sessionC}`)).recent.map(({ id, sourceCount, items }) => [id, sourceCount, items.map(({ id: itemId }) => itemId)]))
    .toEqual([[c3, 1, [c3]], [c1, 2, [c1, c2]]]);
  expect((await f.snapshot(`?sessionId=${sessionA}`)).recent.map(({ id, sourceCount, items }) => [id, sourceCount, items.map(({ id: itemId }) => itemId)]))
    .toEqual([[a4, 1, [a4]], [a1, 3, [a1, a2, a3]]]);

  // 忽略组首锚后组边界按新首条重算（09:06 锚定接纳 09:11）；撤销后恢复原分组。
  const beforeIgnore = await f.snapshot(`?sessionId=${sessionC}`);
  const groupUrl = `${attentionUrl}/groups/${c1}`;
  const firstGroup = await f.request('GET', `${groupUrl}?revision=${beforeIgnore.revision}&limit=1`);
  expect(firstGroup.statusCode).toBe(200);
  expect(firstGroup.json().data).toMatchObject({ sourceCount: 2, unreadCount: 2, items: [{ id: c1 }] });
  const secondGroup = await f.request('GET', `${groupUrl}?revision=${beforeIgnore.revision}&cursor=${firstGroup.json().data.cursor}`);
  expect(secondGroup.json().data.items.map(({ id }: { id: string }) => id)).toEqual([c2]);
  expect(secondGroup.json().data.cursor).toBeNull();

  const ignored = await f.request('PATCH', `${attentionUrl}/events`, { action: 'ignore', ids: [c1] });
  expect(ignored.statusCode).toBe(200);
  expect((await f.snapshot(`?sessionId=${sessionC}`)).recent.map(({ id, sourceCount, items }) => [id, sourceCount, items.map(({ id: itemId }) => itemId)]))
    .toEqual([[c2, 2, [c2, c3]]]);
  expect((await f.request('GET', `${groupUrl}?revision=${beforeIgnore.revision}&cursor=${firstGroup.json().data.cursor}`)).json().error.code)
    .toBe('ATTENTION_CURSOR_STALE');
  const restored = await f.request('PATCH', `${attentionUrl}/events`, { action: 'unignore', ids: [c1] });
  expect(restored.statusCode).toBe(200);
  expect((await f.snapshot(`?sessionId=${sessionC}`)).recent.map(({ id, sourceCount }) => [id, sourceCount]))
    .toEqual([[c3, 1], [c1, 2]]);

  // 待办与已忽略按 (occurred_at,id) keyset 翻页；同时间戳 UUID 顺序确定且跨页无漏重。
  const baseMs = Date.now() - 60 * 60 * 1000;
  const pendingSeed = [
    { id: '00000000-0000-4000-8000-000000000103', at: new Date(baseMs - 2_000).toISOString() },
    { id: '00000000-0000-4000-8000-000000000101', at: new Date(baseMs - 1_000).toISOString() },
    { id: '00000000-0000-4000-8000-000000000102', at: new Date(baseMs - 2_000).toISOString() },
    { id: '00000000-0000-4000-8000-000000000104', at: new Date(baseMs - 3_000).toISOString() },
    { id: '00000000-0000-4000-8000-000000000105', at: new Date(baseMs - 4_000).toISOString() },
    { id: '00000000-0000-4000-8000-000000000106', at: new Date(baseMs - 5_000).toISOString() },
    { id: '00000000-0000-4000-8000-000000000107', at: new Date(baseMs - 6_000).toISOString() },
  ];
  for (const item of pendingSeed) await seedQuestion(pendingSession, item.at, { id: item.id });
  const expectedPending = pendingSeed.slice().sort((x, y) => y.at.localeCompare(x.at) || y.id.localeCompare(x.id)).map(({ id }) => id);
  const collect = async (view: 'pending' | 'ignored', sessionId: string, limit: number) => {
    const ids: string[] = [];
    let cursor: string | undefined;
    do {
      const query = `?view=${view}&limit=${limit}&sessionId=${sessionId}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
      const response = await f.request('GET', `${attentionUrl}${query}`);
      expect(response.statusCode).toBe(200);
      const data = response.json().data as CodeAttentionListDto;
      expect(data.pending.length + data.recent.length + data.ignored.length).toBeLessThanOrEqual(limit);
      const items = view === 'pending' ? data.pending : data.ignored;
      expect(items.length).toBeLessThanOrEqual(limit);
      ids.push(...items.map(({ id }) => id));
      cursor = data.nextCursor ?? undefined;
    } while (cursor);
    return ids;
  };
  expect(await collect('pending', pendingSession, 2)).toEqual(expectedPending);
  expect(new Set(expectedPending).size).toBe(7);

  const ignoredSeed: string[] = [];
  for (let index = 0; index < 5; index += 1) {
    ignoredSeed.push(await seedQuestion(pendingSession, new Date(baseMs - 20_000 - index * 1_000).toISOString(),
      { ignored: true }));
  }
  const expectedIgnored = ignoredSeed.slice();
  expect(await collect('ignored', pendingSession, 2)).toEqual(expectedIgnored);

  // 最近动态按组尾时间倒序、同尾时间按首锚 ID 倒序；跨页无漏重。
  const full = await f.snapshot();
  expect(full.recent.map(({ id }) => id)).toEqual([c3, a4, b1, c1, a1]);
  const pagedRecentIds: string[] = [];
  let recentCursor: string | undefined;
  do {
    const data = await f.snapshot(`?view=recent&limit=1${recentCursor ? `&cursor=${encodeURIComponent(recentCursor)}` : ''}`);
    expect(data.pending).toEqual([]);
    expect(data.ignored).toEqual([]);
    expect(data.recent.length).toBeLessThanOrEqual(1);
    pagedRecentIds.push(...data.recent.map(({ id }) => id));
    recentCursor = data.nextCursor ?? undefined;
  } while (recentCursor);
  expect(pagedRecentIds).toEqual(full.recent.map(({ id }) => id));
  expect(new Set(pagedRecentIds).size).toBe(pagedRecentIds.length);

  // 单会话查询只返回该会话事项，但全局计数不受会话过滤影响。
  const scopedA = await f.snapshot(`?sessionId=${sessionA}`);
  expect(scopedA.pending).toEqual([]);
  expect(scopedA.ignored).toEqual([]);
  expect(scopedA.recent.every(({ sessionId }) => sessionId === sessionA)).toBe(true);
  expect(scopedA.counts).toEqual(full.counts);

  // 失效游标：篡改、跨视图、跨会话、版本变更、all 视图与过期均返回 409。
  const firstPending = await f.request('GET', `${attentionUrl}?view=pending&limit=2&sessionId=${pendingSession}`);
  const pendingCursor: string = firstPending.json().data.nextCursor;
  expect(pendingCursor).toBeTruthy();
  const tampered = `${pendingCursor.slice(0, -1)}${pendingCursor.endsWith('A') ? 'B' : 'A'}`;
  for (const query of [
    `?view=pending&limit=2&sessionId=${pendingSession}&cursor=${encodeURIComponent(tampered)}`,
    `?view=pending&limit=2&sessionId=${sessionA}&cursor=${encodeURIComponent(pendingCursor)}`,
    `?view=ignored&limit=2&sessionId=${pendingSession}&cursor=${encodeURIComponent(pendingCursor)}`,
  ]) {
    const stale = await f.request('GET', `${attentionUrl}${query}`);
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error.code).toBe('ATTENTION_CURSOR_STALE');
  }
  const readTarget = expectedPending[0];
  expect((await f.request('PATCH', `${attentionUrl}/events/${readTarget}/read`)).statusCode).toBe(200);
  const staleAfterRevision = await f.request('GET',
    `${attentionUrl}?view=pending&limit=2&sessionId=${pendingSession}&cursor=${encodeURIComponent(pendingCursor)}`);
  expect(staleAfterRevision.statusCode).toBe(409);
  expect(staleAfterRevision.json().error.code).toBe('ATTENTION_CURSOR_STALE');
  const allWithCursor = await f.request('GET', `${attentionUrl}?view=all&cursor=${encodeURIComponent(pendingCursor)}`);
  expect(allWithCursor.statusCode).toBe(409);
  expect(allWithCursor.json().error.code).toBe('ATTENTION_CURSOR_STALE');

  // 7 天到期会同时使游标过期：临近到期来源产生的游标在界限后返回 409。
  const newerExpiring = await seedRecent(expirySession, 'failed', new Date(Date.now() - 60 * 60 * 1000).toISOString());
  await seedRecent(expirySession, 'failed', new Date(Date.now() - 7 * 24 * 60 * 60 * 1000 + 1_800).toISOString());
  const expiringPage = await f.snapshot(`?view=recent&limit=1&sessionId=${expirySession}`);
  expect(expiringPage.recent.map(({ id }) => id)).toEqual([newerExpiring]);
  expect(expiringPage.nextCursor).toBeTruthy();
  await new Promise((resolve) => setTimeout(resolve, 2_200));
  const expired = await f.request('GET',
    `${attentionUrl}?view=recent&limit=1&sessionId=${expirySession}&cursor=${encodeURIComponent(expiringPage.nextCursor!)}`);
  expect(expired.statusCode).toBe(409);
  expect(expired.json().error.code).toBe('ATTENTION_CURSOR_STALE');
  // expiring 行超过七天边界后自然不再进入任何视图。
  expect((await f.snapshot(`?sessionId=${expirySession}`)).recent.map(({ id }) => id)).toEqual([newerExpiring]);

  // 免打扰收起最近动态并按规则只计待办未读；恢复后重新呈现。
  const quietResult = await f.request('PATCH', `${attentionUrl}/preferences`, { quiet: true });
  expect(quietResult.statusCode).toBe(200);
  expect(quietResult.json().data).toMatchObject({ quiet: true, counts: { pendingCount: 12, ignoredPendingCount: 5, unreadCount: 6 } });
  expect((await f.snapshot()).recent).toEqual([]);
  await f.request('PATCH', `${attentionUrl}/preferences`, { quiet: false });
  expect((await f.snapshot()).counts).toMatchObject({ pendingCount: 12, ignoredPendingCount: 5, unreadCount: 15 });

  // 读、忽略、撤销并发：互不覆盖，版本与读态/忽略态保持一致。
  const concurrencyTargets = expectedPending.slice(1, 4);
  const ignoredTarget = expectedIgnored[0];
  const concurrent = await Promise.all([
    f.request('PATCH', `${attentionUrl}/events/${concurrencyTargets[0]}/read`),
    f.request('PATCH', `${attentionUrl}/events/${concurrencyTargets[1]}/read`),
    f.request('PATCH', `${attentionUrl}/events`, { action: 'ignore', ids: [concurrencyTargets[2]] }),
    f.request('PATCH', `${attentionUrl}/events`, { action: 'unignore', ids: [ignoredTarget] }),
  ]);
  expect(concurrent.map(({ statusCode }) => statusCode)).toEqual([200, 200, 200, 200]);
  const afterConcurrent = await f.snapshot(`?sessionId=${pendingSession}&limit=100`);
  const byId = new Map(afterConcurrent.pending.map((item) => [item.id, item]));
  expect(byId.get(concurrencyTargets[0])?.readAt).toBeTruthy();
  expect(byId.get(concurrencyTargets[1])?.readAt).toBeTruthy();
  expect(byId.has(concurrencyTargets[2])).toBe(false);
  expect(afterConcurrent.ignored.some(({ id }) => id === concurrencyTargets[2])).toBe(true);
  expect(afterConcurrent.pending.some(({ id }) => id === ignoredTarget)).toBe(true);
  expect(afterConcurrent.ignored.some(({ id }) => id === ignoredTarget)).toBe(false);
  expect(afterConcurrent.recent).toEqual([]);
}), 60_000);

it('C2/E-I02 keeps inbox and group queries pushed down, bounded and free of N+1 loading', async () => withAttentionFixture(async (f) => {
  const sessionA = await f.session();
  const sessionB = await f.session();
  await f.db.query(`INSERT INTO code_attention_events (owner_user_id, code_session_id, kind, source_key, occurred_at)
    SELECT $1, $2, 'failed', 'bulk-a:' || g::text, NOW() - (g::text || ' minutes')::interval
    FROM generate_series(1, 200) g`, [f.ownerId, sessionA]);
  await f.db.query(`INSERT INTO code_attention_events (owner_user_id, code_session_id, kind, source_key, occurred_at)
    SELECT $1, $2, 'failed', 'bulk-b:' || g::text, NOW() - (g::text || ' minutes')::interval
    FROM generate_series(1, 80) g`, [f.ownerId, sessionB]);
  await f.db.query(`INSERT INTO code_questions (code_session_id, req_id, title, questions_json, status, created_at)
    SELECT $1, 'bulk-q-' || g::text, 'bulk', '[]'::jsonb, 'pending', NOW() - (g::text || ' seconds')::interval
    FROM generate_series(1, 60) g`, [sessionA]);
  await f.db.query(`INSERT INTO code_attention_events (owner_user_id, code_session_id, kind, source_key, source_id, occurred_at)
    SELECT $1, q.code_session_id, 'question', 'question:' || q.id::text, q.id, q.created_at
    FROM code_questions q WHERE q.code_session_id = $2 AND q.req_id LIKE 'bulk-q-%'`, [f.ownerId, sessionA]);
  await f.db.query(`UPDATE code_attention_events SET ignored_at = NOW() WHERE id IN (
    SELECT id FROM code_attention_events WHERE code_session_id = $1 AND kind = 'question'
    ORDER BY occurred_at DESC LIMIT 40)`, [sessionA]);

  async function measure<T>(work: () => Promise<T>) {
    const records: Array<{ sql: string; rowCount: number; rowSessions: string[] }> = [];
    const original = f.db.withTransaction.bind(f.db);
    const spy = vi.spyOn(f.db, 'withTransaction').mockImplementation(function patched(workTx) {
      return original((tx) => workTx({
        ...tx,
        query: async <R extends Record<string, unknown>>(sql: string, params?: unknown[]) => {
          const rows = await tx.query<R>(sql, params);
          records.push({
            sql, rowCount: rows.length,
            rowSessions: rows.flatMap((row) => typeof row?.code_session_id === 'string' ? [row.code_session_id] : []),
          });
          return rows;
        },
      }));
    });
    try {
      const value = await work();
      return { value, records };
    } finally {
      spy.mockRestore();
    }
  }

  const full = await f.snapshot('?limit=5');
  const fullCounts = full.counts;
  expect(fullCounts).toEqual({ unreadCount: 300, pendingCount: 60, ignoredPendingCount: 40 });
  expect([full.pending.length, full.ignored.length, full.recent.length]).toEqual([5, 5, 5]);
  expect(full.nextCursor).toBeNull();

  const listed = await measure(() => f.request('GET', `${attentionUrl}?view=all&limit=5`));
  expect(listed.value.statusCode).toBe(200);
  // 260 条以上活跃来源只发出常数条 SQL，每条返回行严格受 limit 约束。
  expect(listed.records.length).toBeLessThanOrEqual(8);
  expect(listed.records.reduce((sum, record) => sum + record.rowCount, 0)).toBeLessThan(70);
  expect(Math.max(...listed.records.map((record) => record.rowCount))).toBeLessThanOrEqual(25);
  // 新约定：列表直接走分组缓存索引，不再每页递归全历史；预览由 LATERAL 按组限量。
  expect(listed.records.filter(({ sql }) => sql.includes('WITH RECURSIVE ordered')).length).toBe(0);
  expect(listed.records.filter(({ sql }) => sql.includes('FROM code_attention_recent_groups g')).length).toBe(1);
  expect(listed.records.filter(({ sql }) => sql.includes('CROSS JOIN LATERAL')).length).toBe(1);

  const scoped = await measure(() => f.request('GET', `${attentionUrl}?view=all&limit=5&sessionId=${sessionA}`));
  expect(scoped.value.statusCode).toBe(200);
  const scopedData = scoped.value.json().data as CodeAttentionListDto;
  expect(scopedData.counts).toEqual(fullCounts);
  expect(scoped.records.length).toBeLessThanOrEqual(9);
  expect(scoped.records.reduce((sum, record) => sum + record.rowCount, 0)).toBeLessThan(70);
  expect(scoped.records.flatMap(({ rowSessions }) => rowSessions).every((id) => id === sessionA)).toBe(true);
  expect(scopedData.recent.every(({ sessionId }) => sessionId === sessionA)).toBe(true);
  expect(scopedData.pending.every(({ sessionId }) => sessionId === sessionA)).toBe(true);
  expect(scopedData.ignored.every(({ sessionId }) => sessionId === sessionA)).toBe(true);
  const eventQueries = scoped.records.filter(({ rowSessions }) => rowSessions.length > 0);
  expect(eventQueries.length).toBeGreaterThan(0);
  expect(eventQueries.every(({ sql }) => sql.includes('code_session_id'))).toBe(true);

  // 展开组先定位归属与边界，再按组内 keyset 限页，查询数不随来源条数增长。
  const firstGroup = full.recent.reduce((best, group) => group.sourceCount > best.sourceCount ? group : best, full.recent[0]);
  expect(firstGroup.sourceCount).toBeGreaterThan(3);
  const groupUrl = `${attentionUrl}/groups/${firstGroup.id}?revision=${full.revision}&limit=3`;
  const firstPage = await measure(() => f.request('GET', groupUrl));
  expect(firstPage.value.statusCode).toBe(200);
  expect(firstPage.records.length).toBeLessThanOrEqual(6);
  expect(Math.max(...firstPage.records.map(({ rowCount }) => rowCount))).toBeLessThanOrEqual(4);
  const groupItems: Array<{ id: string; occurredAt: string }> = firstPage.value.json().data.items;
  let groupCursor: string | null = firstPage.value.json().data.cursor;
  expect(groupCursor).toBeTruthy();
  while (groupCursor) {
    const pageResult = await measure(() => f.request('GET', `${groupUrl}&cursor=${encodeURIComponent(groupCursor!)}`));
    expect(pageResult.value.statusCode).toBe(200);
    expect(pageResult.records.length).toBeLessThanOrEqual(7);
    expect(Math.max(...pageResult.records.map(({ rowCount }) => rowCount))).toBeLessThanOrEqual(4);
    const pageData = pageResult.value.json().data;
    groupItems.push(...pageData.items);
    groupCursor = pageData.cursor;
  }
  expect(groupItems).toHaveLength(firstGroup.sourceCount);
  expect(new Set(groupItems.map(({ id }) => id)).size).toBe(firstGroup.sourceCount);
  const sortedGroupItems = groupItems.slice().sort((left, right) => {
    if (left.occurredAt !== right.occurredAt) return left.occurredAt.localeCompare(right.occurredAt);
    return left.id.localeCompare(right.id);
  });
  expect(groupItems.map(({ id }) => id)).toEqual(sortedGroupItems.map(({ id }) => id));
}), 45_000);

it('C2/E-I02 reconciles legacy pending and expiry in bounded resumable batches without per-source N+1', async () => withAttentionFixture(async (f) => {
  const legacySessions: string[] = [];
  for (let index = 0; index < 45; index += 1) {
    const [session] = await f.db.query<{ id: string }>(`INSERT INTO code_sessions (project_id, agent_id, title, status)
      VALUES ($1, 'codex', $2, 'idle') RETURNING id`, [f.projectId, `legacy-pending-${index}`]);
    legacySessions.push(session.id);
    await f.db.query(`INSERT INTO code_questions (code_session_id, req_id, title, questions_json, status)
      VALUES ($1, $2, 'legacy', '[]'::jsonb, 'pending')`, [session.id, `legacy-${index}`]);
  }
  const notifications: Array<{ ownerId: string; revision: string; refetchAll: boolean }> = [];
  const service = new CodeAttentionService(f.db, {
    sendCodeAttentionChanged: (ownerId: string, payload: { revision: string; refetchAll: boolean }) => {
      notifications.push({ ownerId, revision: payload.revision, refetchAll: payload.refetchAll });
    },
  } as unknown as ClientHub, (sessionId, work) => withCodeSessionDispatch(f.db, sessionId, work));
  const sqlLog: string[] = [];
  let failOnSettle: number | null = null;
  let settleCalls = 0;
  const originalTransaction = f.db.withTransaction.bind(f.db);
  const originalQuery = f.db.query.bind(f.db);
  const transactionSpy = vi.spyOn(f.db, 'withTransaction').mockImplementation(function wrapped(workTx) {
    return originalTransaction((tx) => workTx({
      ...tx,
      query: async <R extends Record<string, unknown>>(sql: string, params?: unknown[]) => {
        sqlLog.push(sql);
        if (sql.includes('UPDATE code_attention_events e SET') && sql.includes('settled_reason')) {
          settleCalls += 1;
          if (failOnSettle !== null && settleCalls === failOnSettle) throw new Error('fixture: reconcile batch failed');
        }
        return tx.query<R>(sql, params);
      },
    }));
  });
  const querySpy = vi.spyOn(f.db, 'query').mockImplementation(function wrappedQuery(sql, params) {
    sqlLog.push(sql);
    return originalQuery(sql, params);
  });
  try {
    await service.start(() => undefined);
    await service.close();
    const pendingInserts = sqlLog.filter((sql) => sql.includes('INSERT INTO code_attention_events')
      && sql.includes('CROSS JOIN LATERAL') && sql.includes('ON CONFLICT (owner_user_id, code_session_id, source_key) DO NOTHING'));
    expect(pendingInserts.length).toBeLessThanOrEqual(3);
    expect(sqlLog.length).toBeLessThan(legacySessions.length);
    expect(notifications.length).toBeLessThanOrEqual(3);
    expect(notifications.every(({ refetchAll }) => refetchAll)).toBe(true);
    expect(await f.db.query(`SELECT COUNT(*)::int AS count FROM code_attention_events WHERE kind = 'question'`))
      .toEqual([{ count: 45 }]);
    // 已经承接的旧会话不再参与后续周期批量，避免占用预算。
    await f.db.query(`UPDATE code_questions SET status = 'closed' WHERE req_id LIKE 'legacy-%'`);
    await f.db.query(`UPDATE code_attention_events SET settled_at = NOW(), settled_reason = 'source_resolved' WHERE kind = 'question'`);

    await f.db.query(`INSERT INTO code_sessions (project_id, agent_id, title, status)
      SELECT $1, 'codex', 'old-expired-' || g::text, 'idle' FROM generate_series(1, 130) g`, [f.projectId]);
    await f.db.query(`INSERT INTO code_attention_events (owner_user_id, code_session_id, kind, source_key, occurred_at)
      SELECT $1, s.id, 'failed', 'old-expired:' || s.id::text, NOW() - INTERVAL '8 days'
      FROM code_sessions s WHERE s.project_id = $2 AND s.title LIKE 'old-expired-%'`, [f.ownerId, f.projectId]);
    const reconcile = (options?: { maxSessions?: number }) =>
      (service as unknown as { reconcile(options?: { maxSessions?: number }): Promise<void> }).reconcile(options);

    sqlLog.length = 0;
    await reconcile({ maxSessions: 100 });
    expect(await f.db.query(`SELECT COUNT(*)::int AS count FROM code_attention_events
      WHERE source_key LIKE 'old-expired:%' AND settled_at IS NOT NULL`)).toEqual([{ count: 100 }]);
    expect(await f.db.query(`SELECT COUNT(*)::int AS count FROM code_attention_events
      WHERE source_key LIKE 'old-expired:%' AND settled_at IS NULL`)).toEqual([{ count: 30 }]);
    expect(sqlLog.length).toBeLessThan(60);
    expect(sqlLog.length).toBeLessThan(100);
    expect(sqlLog.filter((sql) => sql.includes('UPDATE code_attention_events e SET')).length).toBeLessThanOrEqual(5);

    sqlLog.length = 0;
    await reconcile({ maxSessions: 100 });
    expect(await f.db.query(`SELECT COUNT(*)::int AS count FROM code_attention_events
      WHERE source_key LIKE 'old-expired:%' AND settled_reason = 'expired'`)).toEqual([{ count: 130 }]);
    expect(sqlLog.length).toBeLessThan(40);

    // 批内失败整批回滚且游标不前进；下一轮从原批续跑直至全部结清。
    await f.db.query(`INSERT INTO code_sessions (project_id, agent_id, title, status)
      SELECT $1, 'codex', 'resume-fail-' || g::text, 'idle' FROM generate_series(1, 25) g`, [f.projectId]);
    await f.db.query(`INSERT INTO code_attention_events (owner_user_id, code_session_id, kind, source_key, occurred_at)
      SELECT $1, s.id, 'failed', 'resume-fail:' || s.id::text, NOW() - INTERVAL '8 days'
      FROM code_sessions s WHERE s.project_id = $2 AND s.title LIKE 'resume-fail-%'`, [f.ownerId, f.projectId]);
    settleCalls = 0;
    failOnSettle = 2;
    await expect(reconcile({ maxSessions: 100 })).rejects.toThrow('fixture: reconcile batch failed');
    expect(await f.db.query(`SELECT COUNT(*)::int AS count FROM code_attention_events
      WHERE source_key LIKE 'resume-fail:%' AND settled_at IS NOT NULL`)).toEqual([{ count: 20 }]);
    failOnSettle = null;
    await reconcile({ maxSessions: 100 });
    expect(await f.db.query(`SELECT COUNT(*)::int AS count FROM code_attention_events
      WHERE source_key LIKE 'resume-fail:%' AND settled_at IS NOT NULL`)).toEqual([{ count: 25 }]);
  } finally {
    transactionSpy.mockRestore();
    querySpy.mockRestore();
  }
}), 60_000);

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

type AttentionFixture = Awaited<ReturnType<typeof makeAttentionFixture>>;

/** 用真实运行结局写入口造可控时点的来源记录，验证投影增量/回退与分组边界。 */
async function recordRecentEvent(
  f: AttentionFixture, sessionId: string, seq: string,
  kind: 'failed' | 'disconnected' | 'aborted' | 'root_completed', at: Date
) {
  await f.activate(sessionId, seq);
  const change = await f.db.withTransaction((tx) =>
    recordRunAttention(tx, sessionId, kind, { dispatchSeq: seq, at: at.toISOString() }));
  expect(change).toBeDefined();
  const [row] = await f.db.query<{ id: string }>(
    `SELECT id::text AS id FROM code_attention_events WHERE code_session_id = $1 AND source_key = $2`,
    [sessionId, `run:seq:${seq}`]
  );
  expect(row).toBeDefined();
  return row!.id;
}

it('S13 groups exact ten-minute inclusive anchors, same-time UUID order, late insert rebuild and stale cursors', async () => withAttentionFixture(async (f) => {
  const session = await f.session();
  await f.snapshot();
  const [meta0] = await f.db.query<{ generation: string }>(
    'SELECT generation::text AS generation FROM code_attention_group_cache_meta WHERE owner_user_id = $1', [f.ownerId]);
  expect(meta0).toBeDefined();
  const base = new Date(Math.floor((Date.now() - 2 * 60 * 60 * 1000) / 1000) * 1000);
  const at = (offsetMs: number) => new Date(base.getTime() + offsetMs);
  const tenMin = 10 * 60 * 1000;

  // 尾部普通追加走增量路径：代号不变、状态保持干净。
  const d1 = await recordRecentEvent(f, session, '1', 'failed', at(0));
  const afterFirst = await f.snapshot(`?sessionId=${session}`);
  expect(afterFirst.recent.map(({ id, sourceCount, unreadCount }) => [id, sourceCount, unreadCount])).toEqual([[d1, 1, 1]]);
  const [metaAfterFirst] = await f.db.query<{ generation: string; dirty: boolean; source_revision: string }>(
    `SELECT generation::text AS generation, dirty, source_revision::text AS source_revision
       FROM code_attention_group_cache_meta WHERE owner_user_id = $1`, [f.ownerId]);
  expect(metaAfterFirst).toEqual({ generation: meta0!.generation, dirty: false, source_revision: afterFirst.revision });

  const d2 = await recordRecentEvent(f, session, '2', 'failed', at(0));
  const d3 = await recordRecentEvent(f, session, '3', 'failed', at(tenMin));
  const d4 = await recordRecentEvent(f, session, '4', 'failed', at(tenMin + 1));
  const d5 = await recordRecentEvent(f, session, '5', 'failed', at(2 * tenMin));
  const d6 = await recordRecentEvent(f, session, '6', 'disconnected', at(0));
  const baseAnchor = d1 < d2 ? d1 : d2;
  const baseSecond = d1 < d2 ? d2 : d1;
  expect(d3).not.toBe(baseAnchor);

  const groups = await f.snapshot(`?sessionId=${session}&limit=10`);
  expect(groups.recent.map(({ id, kind, sourceCount, unreadCount, items }) =>
    [id, kind, sourceCount, unreadCount, items.map(({ id: itemId }) => itemId)])).toEqual([
    [d4, 'failed', 2, 2, [d4, d5]],
    [baseAnchor, 'failed', 3, 3, [baseAnchor, baseSecond, d3]],
    [d6, 'disconnected', 1, 1, [d6]],
  ]);
  expect(groups.counts.unreadCount).toBe(6);

  // 恰 10 分钟含在组内；展开按 (occurred_at,id) 升序分页，同刻 UUID 顺序确定。
  const detail = await f.request('GET',
    `${attentionUrl}/groups/${baseAnchor}?revision=${groups.revision}&limit=2`);
  expect(detail.statusCode).toBe(200);
  expect(detail.json().data.items.map(({ id }: { id: string }) => id)).toEqual([baseAnchor, baseSecond]);
  expect(detail.json().data.cursor).toBeTruthy();
  const detailNext = await f.request('GET',
    `${attentionUrl}/groups/${baseAnchor}?revision=${groups.revision}&limit=2&cursor=${encodeURIComponent(detail.json().data.cursor)}`);
  expect(detailNext.json().data.items.map(({ id }: { id: string }) => id)).toEqual([d3]);
  expect(detailNext.json().data.cursor).toBeNull();

  // 最近动态按尾时间倒序分页；迟到插入后从旧游标返回 409，并重新划分受影响组。
  const page = await f.snapshot(`?view=recent&sessionId=${session}&limit=1`);
  expect(page.recent.map(({ id }) => id)).toEqual([d4]);
  expect(page.nextCursor).toBeTruthy();
  const late = await recordRecentEvent(f, session, '7', 'failed', at(5 * 60 * 1000));
  const staleGroup = await f.request('GET',
    `${attentionUrl}/groups/${baseAnchor}?revision=${groups.revision}`);
  expect(staleGroup.statusCode).toBe(409);
  expect(staleGroup.json().error.code).toBe('ATTENTION_CURSOR_STALE');
  const staleRecent = await f.request('GET',
    `${attentionUrl}?view=recent&limit=1&sessionId=${session}&cursor=${encodeURIComponent(page.nextCursor!)}`);
  expect(staleRecent.statusCode).toBe(409);
  expect(staleRecent.json().error.code).toBe('ATTENTION_CURSOR_STALE');
  const regrouped = await f.snapshot(`?sessionId=${session}&limit=10`);
  expect(regrouped.recent.map(({ id, sourceCount, items }) =>
    [id, sourceCount, items.map(({ id: itemId }) => itemId)])).toEqual([
    [d4, 2, [d4, d5]],
    [baseAnchor, 4, [baseAnchor, baseSecond, late, d3]],
    [d6, 1, [d6]],
  ]);
  const [metaAfterLate] = await f.db.query<{ dirty: boolean; source_revision: string; generation: string }>(
    `SELECT dirty, source_revision::text AS source_revision, generation::text AS generation
       FROM code_attention_group_cache_meta WHERE owner_user_id = $1`, [f.ownerId]);
  expect(metaAfterLate).toMatchObject({ dirty: false, source_revision: regrouped.revision });
  // 迟到插入按受影响分区增量重算，不再触发整账号删除重插与新一代全量重建。
  expect(metaAfterLate!.generation).toBe(meta0!.generation);
}), 45_000);

it('S13 expires anchors and ignored recent items at the seven-day boundary, regroups survivors and rejects old cursors', async () => withAttentionFixture(async (f) => {
  const expirySession = await f.session();
  const otherSession = await f.session();
  const ignoredSessionA = await f.session();
  const ignoredSessionB = await f.session();
  await f.snapshot();
  const sevenDays = 7 * 24 * 60 * 60 * 1000;
  const near = new Date(Date.now() - sevenDays + 5_000);
  // 首条锚点即将到期；后两条仍在 10 分钟窗内，锚点到期后应把第二、三条重新归为一组。
  const anchor = await recordRecentEvent(f, expirySession, '1', 'failed', near);
  const second = await recordRecentEvent(f, expirySession, '2', 'failed', new Date(near.getTime() + 60_000));
  const third = await recordRecentEvent(f, expirySession, '3', 'failed', new Date(near.getTime() + 9 * 60_000));
  await recordRecentEvent(f, otherSession, '1', 'failed', new Date(Date.now() - 60 * 60 * 1000));
  const ignoredA = await recordRecentEvent(f, ignoredSessionA, '1', 'failed', near);
  const ignoredB = await recordRecentEvent(f, ignoredSessionB, '1', 'disconnected', near);
  expect((await f.request('PATCH', `${attentionUrl}/events`, { action: 'ignore', ids: [ignoredA] })).statusCode).toBe(200);
  expect((await f.request('PATCH', `${attentionUrl}/events`, { action: 'ignore', ids: [ignoredB] })).statusCode).toBe(200);

  const before = await f.snapshot('?limit=10');
  expect(before.recent.map(({ id, sourceCount }) => [id, sourceCount])).toEqual([
    [before.recent.find((group) => group.sessionId === otherSession)!.id, 1],
    [anchor, 3],
  ]);
  const recentCursor = (await f.snapshot('?view=recent&limit=1')).nextCursor;
  expect(recentCursor).toBeTruthy();
  const ignoredPage = await f.snapshot('?view=ignored&limit=1');
  expect(ignoredPage.ignored).toHaveLength(1);
  expect(ignoredPage.nextCursor).toBeTruthy();
  const revisionBefore = before.revision;

  const waitMs = near.getTime() + sevenDays - Date.now() + 300;
  if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));

  const staleRecent = await f.request('GET',
    `${attentionUrl}?view=recent&limit=1&cursor=${encodeURIComponent(recentCursor!)}`);
  expect(staleRecent.statusCode).toBe(409);
  expect(staleRecent.json().error.code).toBe('ATTENTION_CURSOR_STALE');
  const staleIgnored = await f.request('GET',
    `${attentionUrl}?view=ignored&limit=1&cursor=${encodeURIComponent(ignoredPage.nextCursor!)}`);
  expect(staleIgnored.statusCode).toBe(409);
  expect(staleIgnored.json().error.code).toBe('ATTENTION_CURSOR_STALE');

  const after = await f.snapshot(`?sessionId=${expirySession}&limit=10`);
  expect(BigInt(after.revision)).toBeGreaterThan(BigInt(revisionBefore));
  expect(after.recent.map(({ id, sourceCount, unreadCount, items }) =>
    [id, sourceCount, unreadCount, items.map(({ id: itemId }) => itemId)])).toEqual([
    [second, 2, 2, [second, third]],
  ]);
  expect(after.counts).toEqual({ unreadCount: 3, pendingCount: 0, ignoredPendingCount: 0 });
  expect((await f.snapshot('?view=ignored')).ignored).toEqual([]);
  expect(await f.db.query(`SELECT id::text AS id, settled_reason FROM code_attention_events
    WHERE id = ANY($1::uuid[]) ORDER BY id`, [[anchor, ignoredA, ignoredB]])).toEqual([
    { id: ignoredA, settled_reason: 'expired' },
    { id: ignoredB, settled_reason: 'expired' },
    { id: anchor, settled_reason: 'expired' },
  ].sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  expect((await f.db.query<{ id: string }>('SELECT id FROM code_attention_events WHERE id = ANY($1::uuid[]) AND settled_at IS NULL',
    [[second, third]])).map(({ id }) => id).sort()).toEqual([second, third].sort());
  const [metaAfter] = await f.db.query<{ source_revision: string; dirty: boolean; valid_until: string }>(
    `SELECT source_revision::text AS source_revision, dirty, valid_until::text AS valid_until
       FROM code_attention_group_cache_meta WHERE owner_user_id = $1`, [f.ownerId]);
  expect(metaAfter).toMatchObject({ source_revision: after.revision, dirty: false });
  expect(new Date(metaAfter!.valid_until).getTime()).toBeGreaterThan(Date.now());
  const stable = await f.snapshot(`?sessionId=${expirySession}&limit=10`);
  expect(stable.revision).toBe(after.revision);
  expect(stable.recent.map(({ id }) => id)).toEqual([second]);
}), 45_000);

it('S13 denies family attention reads and writes with 403, zero frames and zero database side effects', async () => withAttentionFixture(async (f) => {
  const target = await f.activate(await f.session());
  const recentSession = await f.session();
  await recordRecentEvent(f, recentSession, '1', 'failed', new Date(Date.now() - 60_000));
  const privateCommand = 'S13_PRIVATE_COMMAND_不能泄露';
  f.send('code.question.requested', { ...target, reqId: randomUUID(), title: 'S13_PRIVATE_TITLE', questions: [] });
  f.send('code.approval.requested', {
    ...target, workerReqId: randomUUID(), actionType: 'terminal_exec', commandText: privateCommand,
  });
  await vi.waitFor(async () => expect((await f.snapshot()).counts.pendingCount).toBe(2), { timeout: 5000 });
  const before = await f.snapshot();
  const groupId = before.recent[0]!.id;
  const owner = await f.client();
  const family = await f.client(f.familyToken);
  const ownerFramesBefore = owner.frames.length;
  const dbState = async () => ({
    state: await f.db.query('SELECT owner_user_id, quiet, revision::text AS revision, updated_at FROM code_attention_owner_state ORDER BY owner_user_id'),
    events: await f.db.query('SELECT id, kind, read_at, ignored_at, settled_at, settled_reason FROM code_attention_events ORDER BY id'),
    meta: await f.db.query(`SELECT owner_user_id, source_revision::text AS source_revision, generation::text AS generation,
        dirty, recent_unread_count::text AS recent_unread_count, valid_until
      FROM code_attention_group_cache_meta ORDER BY owner_user_id`),
    groups: await f.db.query(`SELECT owner_user_id, anchor_id, code_session_id, kind, first_at, last_at,
        source_count::text AS source_count, unread_count::text AS unread_count, generation::text AS generation
      FROM code_attention_recent_groups ORDER BY owner_user_id, anchor_id`),
  });
  const beforeDb = await dbState();
  const pendingApproval = before.pending.find(({ kind }) => kind === 'approval')!;
  const pendingQuestion = before.pending.find(({ kind }) => kind === 'question')!;
  const familyCalls: Array<[string, string, object | undefined]> = [
    ['GET', attentionUrl, undefined],
    ['GET', `${attentionUrl}?view=all&limit=10&sessionId=${target.sessionId}`, undefined],
    ['GET', `${attentionUrl}/counts`, undefined],
    ['GET', `${attentionUrl}/groups/${groupId}?revision=${before.revision}`, undefined],
    ['PATCH', `${attentionUrl}/events/${pendingApproval.id}/read`, undefined],
    ['PATCH', `${attentionUrl}/events/${pendingQuestion.id}/read`, undefined],
    ['PATCH', `${attentionUrl}/events`, { action: 'ignore', ids: [pendingQuestion.id] }],
    ['PATCH', `${attentionUrl}/events`, { action: 'unignore', ids: [pendingQuestion.id] }],
    ['PATCH', `${attentionUrl}/preferences`, { quiet: true }],
  ];
  for (const [method, url, payload] of familyCalls) {
    const response = await f.request(method as 'GET' | 'PATCH', url, payload, f.familyToken);
    expect(response.statusCode).toBe(403);
    expect(response.json().error.code).toBe('FORBIDDEN');
    expect(response.body).not.toContain(privateCommand);
    expect(response.body).not.toContain('S13_PRIVATE_TITLE');
    expect(response.body).not.toContain(groupId);
    expect(response.body).not.toContain(target.sessionId);
  }
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(family.frames.filter(({ type }) => type.startsWith('code.attention.'))).toEqual([]);
  expect(owner.frames.slice(ownerFramesBefore).filter(({ type }) => type.startsWith('code.attention.'))).toEqual([]);
  expect(await dbState()).toEqual(beforeDb);
  expect(businessSnapshot(await f.snapshot())).toEqual(businessSnapshot(before));
}), 30_000);

it.runIf(Boolean(process.env.NBOT_DISPATCH_TEST_POSTGRES_URL))('S13 PROVES truly overlapping concurrent patches serialize on the account revision lock without lost updates', async () => withAttentionFixture(async (f) => {
  const firstSession = await f.session();
  const secondSession = await f.session();
  const firstRun = await f.activate(firstSession, '1');
  const secondRun = await f.activate(secondSession, '1');
  f.send('code.question.requested', { ...firstRun, reqId: randomUUID(), title: 'overlap-a', questions: [] });
  f.send('code.question.requested', { ...secondRun, reqId: randomUUID(), title: 'overlap-b', questions: [] });
  await vi.waitFor(async () => expect((await f.snapshot()).counts.pendingCount).toBe(2), { timeout: 5000 });
  const before = await f.snapshot();
  const idA = before.pending.find(({ sessionId }) => sessionId === firstSession)!.id;
  const idB = before.pending.find(({ sessionId }) => sessionId === secondSession)!.id;
  const holder = new pg.Client({ connectionString: f.databaseUrl });
  await holder.connect();
  try {
    await holder.query('BEGIN');
    const locked = await holder.query('SELECT owner_user_id FROM code_attention_owner_state WHERE owner_user_id = $1 FOR UPDATE', [f.ownerId]);
    expect(locked.rowCount).toBe(1);
    const requestA = f.request('PATCH', `${attentionUrl}/events/${idA}/read`);
    const requestB = f.request('PATCH', `${attentionUrl}/events/${idB}/read`);
    let waiting: Array<{ pid: number; state: string; wait_event_type: string | null; wait_event: string | null }> = [];
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const rows = await holder.query<{ pid: number; state: string; wait_event_type: string | null; wait_event: string | null }>(
        `SELECT a.pid, a.state, a.wait_event_type, a.wait_event
           FROM pg_stat_activity a JOIN pg_locks l ON l.pid = a.pid AND NOT l.granted
          WHERE a.datname = current_database() AND a.pid <> pg_backend_pid()`
      );
      waiting = rows.rows;
      if (waiting.length >= 2) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(waiting.length).toBeGreaterThanOrEqual(2);
    expect(waiting.every((row) => row.wait_event_type === 'Lock')).toBe(true);
    await holder.query('COMMIT');
    const [resultA, resultB] = await Promise.all([requestA, requestB]);
    expect([resultA.statusCode, resultB.statusCode]).toEqual([200, 200]);
    const responseRevisions = [resultA.json().data.revision, resultB.json().data.revision].sort();
    expect(responseRevisions).toEqual(['3', '4']);
    expect(resultA.json().data.changedIds).toEqual([idA]);
    expect(resultB.json().data.changedIds).toEqual([idB]);
    const after = await f.snapshot();
    expect(after.revision).toBe('4');
    expect(after.pending.map(({ id, readAt }) => [id, Boolean(readAt)]).sort())
      .toEqual([[idA, true], [idB, true]].sort());
    expect(after.counts).toEqual({ unreadCount: 0, pendingCount: 2, ignoredPendingCount: 0 });
    expect(await f.db.query(`SELECT id::text AS id, read_at IS NOT NULL AS read
      FROM code_attention_events ORDER BY id`)).toEqual([
      { id: idA, read: true }, { id: idB, read: true },
    ].sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
    const [meta] = await f.db.query<{ source_revision: string; dirty: boolean; recent_unread_count: string }>(
      `SELECT source_revision::text AS source_revision, dirty, recent_unread_count::text AS recent_unread_count
         FROM code_attention_group_cache_meta WHERE owner_user_id = $1`, [f.ownerId]);
    expect(meta).toEqual({ source_revision: '4', dirty: false, recent_unread_count: '0' });
    console.log('[S13][OVERLAP]', JSON.stringify({
      observedWaiters: waiting.length,
      waitEvents: waiting.map(({ wait_event_type: type, wait_event: event, state }) => ({ type, event, state })),
      responseRevisions,
      finalRevision: after.revision,
      sourceRevision: meta!.source_revision,
    }));
  } finally {
    await holder.query('ROLLBACK').catch(() => undefined);
    await holder.end();
  }
  await f.restart();
  const afterRestart = await f.snapshot();
  expect(afterRestart.pending.every(({ readAt }) => Boolean(readAt))).toBe(true);
}), 45_000);

it('S13/M2-BIZ-02 start-up backfill preserves microsecond run, archive, resolved cutoff and pending source times', async () => withAttentionFixture(async (f) => {
  const [projectRow] = await f.db.query<{ worker_node_id: string }>(
    'SELECT worker_node_id::text AS worker_node_id FROM authorized_projects WHERE id = $1', [f.projectId]);
  const workerNodeId = projectRow!.worker_node_id;
  const [clock] = await f.db.query<Record<string, string>>(`SELECT
      t::text AS base,
      (t + interval '300 microseconds')::text AS plus300,
      (t + interval '1 microsecond')::text AS plus1,
      (t - interval '1 microsecond')::text AS minus1
    FROM (SELECT date_trunc('second', clock_timestamp() - interval '1 hour') + interval '0.000200 seconds' AS t) s`);
  const base = clock!.base;
  const makeSession = async () => {
    const id = await f.session();
    return id;
  };
  const setArchiveCutoff = (sessionId: string, cutoff: string) => f.db.query(
    `UPDATE code_sessions SET status = 'aborted', dispatch_seq = 1, active_dispatch_seq = NULL,
       active_run_id = NULL, recovery_status = 'none', attention_archived_through_at = $2::timestamptz
     WHERE id = $1`, [sessionId, cutoff]);
  const setResolvedCutoff = (sessionId: string, cutoff: string) => f.db.query(
    `UPDATE code_sessions SET status = 'aborted', dispatch_seq = 0, active_dispatch_seq = NULL,
       active_run_id = NULL, recovery_status = 'none', attention_resolved_through_at = $2::timestamptz
     WHERE id = $1`, [sessionId, cutoff]);
  const insertAbortedRun = (sessionId: string, runId: string, endedAt: string) => f.db.query(
    `INSERT INTO code_turn_runs
       (code_session_id, worker_node_id, run_id, status, dispatch_seq, started_at, ended_at)
     VALUES ($1, $2, $3, 'aborted', 1, $4::timestamptz - interval '1 minute', $4::timestamptz)`,
    [sessionId, workerNodeId, runId, endedAt]);
  const insertLegacyAbortedRun = (sessionId: string, runId: string, endedAt: string) => f.db.query(
    `INSERT INTO code_turn_runs
       (code_session_id, worker_node_id, run_id, status, dispatch_seq, started_at, ended_at)
     VALUES ($1, $2, $3, 'aborted', NULL, $4::timestamptz - interval '1 minute', $4::timestamptz)`,
    [sessionId, workerNodeId, runId, endedAt]);

  // 归档截止后 300 微秒与后 1 微秒的合法旧失败都应承接，且发生时间保留数据库微秒原值。
  const archiveAfter300 = await makeSession();
  await setArchiveCutoff(archiveAfter300, base);
  await insertAbortedRun(archiveAfter300, randomUUID(), clock!.plus300);
  const archiveAfter1 = await makeSession();
  await setArchiveCutoff(archiveAfter1, base);
  await insertAbortedRun(archiveAfter1, randomUUID(), clock!.plus1);
  // 恰等于或早于归档截止的旧失败不得补录。
  const archiveEqual = await makeSession();
  await setArchiveCutoff(archiveEqual, base);
  await insertAbortedRun(archiveEqual, randomUUID(), base);
  const archiveBefore = await makeSession();
  await setArchiveCutoff(archiveBefore, base);
  await insertAbortedRun(archiveBefore, randomUUID(), clock!.minus1);
  // 结清截止后 1 微秒承接，恰等于截止不承接。
  const resolvedAfter1 = await makeSession();
  await setResolvedCutoff(resolvedAfter1, base);
  await insertLegacyAbortedRun(resolvedAfter1, randomUUID(), clock!.plus1);
  const resolvedEqual = await makeSession();
  await setResolvedCutoff(resolvedEqual, base);
  await insertLegacyAbortedRun(resolvedEqual, randomUUID(), base);
  // 旧待回答来源创建时间晚于归档截止 1 微秒，启动回填仍保留微秒时间并可核实显示。
  const pendingSession = await makeSession();
  await f.db.query(`UPDATE code_sessions SET attention_archived_through_at = $2::timestamptz WHERE id = $1`,
    [pendingSession, base]);
  const pendingQuestionId = randomUUID();
  await f.db.query(`INSERT INTO code_questions
    (id, code_session_id, req_id, title, questions_json, status, created_at)
    VALUES ($1, $2, 'g2-hist-q', '历史待回答', '[]'::jsonb, 'pending', $3::timestamptz)`,
  [pendingQuestionId, pendingSession, clock!.plus1]);

  await f.restart();
  const allSessions = [archiveAfter300, archiveAfter1, archiveEqual, archiveBefore,
    resolvedAfter1, resolvedEqual, pendingSession];
  const events = await f.db.query<{
    code_session_id: string; source_key: string; kind: string; occurred_at_text: string;
  }>(`SELECT code_session_id::text AS code_session_id, source_key, kind, occurred_at::text AS occurred_at_text
      FROM code_attention_events WHERE code_session_id = ANY($1::uuid[])
      ORDER BY code_session_id, source_key`, [allSessions]);
  const eventsBySession = new Map<string, Array<{ source_key: string; kind: string; occurred_at_text: string }>>();
  for (const event of events) {
    const list = eventsBySession.get(event.code_session_id) ?? [];
    list.push({ source_key: event.source_key, kind: event.kind, occurred_at_text: event.occurred_at_text });
    eventsBySession.set(event.code_session_id, list);
  }
  expect(eventsBySession.get(archiveAfter300)).toEqual([
    { source_key: 'run:seq:1', kind: 'aborted', occurred_at_text: clock!.plus300 },
  ]);
  expect(eventsBySession.get(archiveAfter1)).toEqual([
    { source_key: 'run:seq:1', kind: 'aborted', occurred_at_text: clock!.plus1 },
  ]);
  expect(eventsBySession.get(archiveEqual)).toBeUndefined();
  expect(eventsBySession.get(archiveBefore)).toBeUndefined();
  expect(eventsBySession.get(resolvedAfter1)).toEqual([
    { source_key: expect.stringMatching(/^run:legacy:/), kind: 'aborted', occurred_at_text: clock!.plus1 },
  ]);
  expect(eventsBySession.get(resolvedEqual)).toBeUndefined();
  expect(eventsBySession.get(pendingSession)).toEqual([
    { source_key: `question:${pendingQuestionId}`, kind: 'question', occurred_at_text: clock!.plus1 },
  ]);
  const groups = await f.db.query<{ code_session_id: string; first_at_text: string; last_at_text: string }>(
    `SELECT code_session_id::text AS code_session_id, first_at::text AS first_at_text, last_at::text AS last_at_text
       FROM code_attention_recent_groups WHERE code_session_id = ANY($1::uuid[]) ORDER BY code_session_id`,
  [allSessions]);
  const groupBySession = new Map(groups.map((row) => [row.code_session_id, row]));
  expect(groupBySession.get(archiveAfter300)).toMatchObject({
    first_at_text: clock!.plus300, last_at_text: clock!.plus300,
  });
  expect(groupBySession.get(archiveAfter1)).toMatchObject({
    first_at_text: clock!.plus1, last_at_text: clock!.plus1,
  });
  expect(groupBySession.get(resolvedAfter1)).toMatchObject({
    first_at_text: clock!.plus1, last_at_text: clock!.plus1,
  });
  expect(groupBySession.has(archiveEqual)).toBe(false);
  expect(groupBySession.has(archiveBefore)).toBe(false);
  expect(groupBySession.has(resolvedEqual)).toBe(false);
  const snapshot = await f.snapshot('?limit=10');
  expect(snapshot.recent.map(({ sessionId }) => sessionId).sort()).toEqual(
    [archiveAfter300, archiveAfter1, resolvedAfter1].sort());
  expect(snapshot.pending.map(({ sessionId, sourceId }) => [sessionId, sourceId]))
    .toEqual([[pendingSession, pendingQuestionId]]);
  const sourceTime = await f.db.query<{ created_at: string }>(
    'SELECT created_at::text AS created_at FROM code_questions WHERE id = $1', [pendingQuestionId]);
  expect(sourceTime).toEqual([{ created_at: clock!.plus1 }]);
}), 45_000);

const usesPostgres = Boolean(process.env.NBOT_DISPATCH_TEST_POSTGRES_URL);

it('S13/M2-BIZ-01 partition recompute on ignore/unignore keeps unrelated partitions and reuses untouched suffix rows', async () => withAttentionFixture(async (f) => {
  const sessionA = await f.session();
  const sessionB = await f.session();
  const base = new Date(Date.now() - 2 * 60 * 60 * 1000);
  const at = (minutes: number) => new Date(base.getTime() + minutes * 60_000);
  // A 会话 failed 三组：09:00+09:05 同组，随后 20 分钟和 40 分钟各一组；另有独立类型分区。
  const a1 = await recordRecentEvent(f, sessionA, '1', 'failed', at(0));
  const a2 = await recordRecentEvent(f, sessionA, '2', 'failed', at(5));
  const a3 = await recordRecentEvent(f, sessionA, '3', 'failed', at(20));
  const a4 = await recordRecentEvent(f, sessionA, '4', 'failed', at(40));
  const aDisc = await recordRecentEvent(f, sessionA, '5', 'disconnected', at(0));
  const b1 = await recordRecentEvent(f, sessionB, '1', 'failed', at(0));
  await f.snapshot('?limit=10');
  const groupRows = async () => f.db.query<{
    anchor_id: string; code_session_id: string; kind: string; generation: string;
    xmin: string; source_count: string; unread_count: string;
  }>(`SELECT anchor_id::text AS anchor_id, code_session_id::text AS code_session_id, kind,
        generation::text AS generation, xmin::text AS xmin,
        source_count::text AS source_count, unread_count::text AS unread_count
      FROM code_attention_recent_groups WHERE owner_user_id = $1 ORDER BY anchor_id`, [f.ownerId]);
  const [metaBefore] = await f.db.query<{ generation: string; dirty: boolean }>(
    `SELECT generation::text AS generation, dirty FROM code_attention_group_cache_meta WHERE owner_user_id = $1`, [f.ownerId]);
  const before = await groupRows();
  const byAnchor = new Map(before.map((row) => [row.anchor_id, row]));
  expect(before).toHaveLength(5);
  const [ignored] = await Promise.all([
    f.request('PATCH', `${attentionUrl}/events`, { action: 'ignore', ids: [a2] }),
  ]);
  expect(ignored.statusCode).toBe(200);
  const afterIgnore = await groupRows();
  expect(afterIgnore.map(({ anchor_id, source_count }) => [anchor_id, source_count])).toEqual([
    [a1, '1'], [b1, '1'], [a3, '1'], [a4, '1'], [aDisc, '1'],
  ].sort((left, right) => left[0]! < right[0]! ? -1 : 1));
  const afterIgnoreByAnchor = new Map(afterIgnore.map((row) => [row.anchor_id, row]));
  // 无关会话、无关类型分区及同一分区中未受变化影响的后续组都保持原行（xmin 未重写，代号不变）。
  for (const kept of [b1, aDisc, a3, a4]) {
    expect(afterIgnoreByAnchor.get(kept)).toEqual(byAnchor.get(kept));
  }
  const [metaAfterIgnore] = await f.db.query<{ generation: string; dirty: boolean }>(
    `SELECT generation::text AS generation, dirty FROM code_attention_group_cache_meta WHERE owner_user_id = $1`, [f.ownerId]);
  expect(metaAfterIgnore).toEqual({ generation: metaBefore!.generation, dirty: false });

  const [restored] = await Promise.all([
    f.request('PATCH', `${attentionUrl}/events`, { action: 'unignore', ids: [a2] }),
  ]);
  expect(restored.statusCode).toBe(200);
  const afterUnignore = await groupRows();
  const afterUnignoreByAnchor = new Map(afterUnignore.map((row) => [row.anchor_id, row]));
  expect(afterUnignoreByAnchor.get(a1)).toMatchObject({ source_count: '2', unread_count: '2' });
  for (const kept of [b1, aDisc, a3, a4]) {
    expect(afterUnignoreByAnchor.get(kept)?.xmin).toBe(byAnchor.get(kept)?.xmin);
  }
  const [metaAfterUnignore] = await f.db.query<{ generation: string; dirty: boolean }>(
    `SELECT generation::text AS generation, dirty FROM code_attention_group_cache_meta WHERE owner_user_id = $1`, [f.ownerId]);
  expect(metaAfterUnignore).toEqual({ generation: metaBefore!.generation, dirty: false });
}), 45_000);

it('S13/M2-BIZ-04 partition expiry removes only affected dynamic group and keeps unrelated rows and generation', async () => withAttentionFixture(async (f) => {
  const expiringSession = await f.session();
  const otherSession = await f.session();
  const sevenDays = 7 * 24 * 60 * 60 * 1000;
  const near = new Date(Date.now() - sevenDays + 1_500);
  const expiring = await recordRecentEvent(f, expiringSession, '1', 'failed', near);
  const expiringOtherKind = await recordRecentEvent(f, expiringSession, '2', 'disconnected',
    new Date(Date.now() - 60_000));
  const other = await recordRecentEvent(f, otherSession, '1', 'failed', new Date(Date.now() - 60_000));
  await f.snapshot('?limit=10');
  const snapshotRows = async () => f.db.query<{ anchor_id: string; xmin: string }>(
    `SELECT anchor_id::text AS anchor_id, xmin::text AS xmin FROM code_attention_recent_groups
      WHERE owner_user_id = $1 ORDER BY anchor_id`, [f.ownerId]);
  const before = await snapshotRows();
  const beforeByAnchor = new Map(before.map((row) => [row.anchor_id, row]));
  const [metaBefore] = await f.db.query<{ generation: string }>(
    `SELECT generation::text AS generation FROM code_attention_group_cache_meta WHERE owner_user_id = $1`, [f.ownerId]);
  const waitMs = near.getTime() + sevenDays - Date.now() + 250;
  if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
  expect((await f.snapshot('?limit=10')).recent.map(({ id }) => id).sort()).toEqual([other, expiringOtherKind].sort());
  const after = await f.db.query<{ id: string; settled_reason: string }>(
    `SELECT id::text AS id, settled_reason FROM code_attention_events WHERE id = ANY($1::uuid[]) ORDER BY id`,
    [[expiring, expiringOtherKind, other]]);
  expect(after.find((row) => row.id === expiring)).toEqual({ id: expiring, settled_reason: 'expired' });
  const afterRows = await snapshotRows();
  const afterByAnchor = new Map(afterRows.map((row) => [row.anchor_id, row]));
  expect(afterByAnchor.has(expiring)).toBe(false);
  for (const kept of [other, expiringOtherKind]) {
    expect(afterByAnchor.get(kept)).toEqual(beforeByAnchor.get(kept));
  }
  const [metaAfter] = await f.db.query<{ generation: string; dirty: boolean; source_revision: string }>(
    `SELECT generation::text AS generation, dirty, source_revision::text AS source_revision
       FROM code_attention_group_cache_meta WHERE owner_user_id = $1`, [f.ownerId]);
  expect(metaAfter).toMatchObject({ generation: metaBefore!.generation, dirty: false });
}), 45_000);

it('S13/M2-BIZ-07 session-scoped continuation after archive returns 409 while fresh invisible read is 404 and family 403', async () => withAttentionFixture(async (f) => {
  const runSession = await f.session();
  const otherSession = await f.session();
  await recordRecentEvent(f, runSession, '1', 'failed', new Date(Date.now() - 40 * 60_000));
  await recordRecentEvent(f, runSession, '2', 'failed', new Date(Date.now() - 5 * 60_000));
  await recordRecentEvent(f, otherSession, '1', 'failed', new Date(Date.now() - 60_000));
  await f.db.query(`UPDATE code_sessions SET status='idle', active_run_id=NULL, active_dispatch_seq=NULL,
    active_dispatch_client_msg_id=NULL, dispatch_stop_epoch=0, dispatch_stop_ack_epoch=0 WHERE id=$1`, [runSession]);
  const page = await f.snapshot(`?view=recent&limit=1&sessionId=${runSession}`);
  expect(page.nextCursor).toBeTruthy();
  const [metaBefore] = await f.db.query<{ generation: string }>(
    `SELECT generation::text AS generation FROM code_attention_group_cache_meta WHERE owner_user_id = $1`, [f.ownerId]);
  const [otherBefore] = await f.db.query<{ xmin: string }>(
    `SELECT xmin::text AS xmin FROM code_attention_recent_groups WHERE owner_user_id=$1 AND code_session_id=$2`,
    [f.ownerId, otherSession]);
  expect((await f.request('POST', `/api/v1/code/sessions/${runSession}/archive`)).statusCode).toBe(200);
  const stale = await f.request('GET',
    `${attentionUrl}?view=recent&limit=1&sessionId=${runSession}&cursor=${encodeURIComponent(page.nextCursor!)}`);
  expect(stale.statusCode).toBe(409);
  expect(stale.json().error.code).toBe('ATTENTION_CURSOR_STALE');
  expect(stale.body).not.toContain(runSession);
  const fresh = await f.request('GET', `${attentionUrl}?view=all&sessionId=${runSession}`);
  expect(fresh.statusCode).toBe(404);
  expect(fresh.json().error.code).toBe('NOT_FOUND');
  for (const url of [
    `${attentionUrl}?view=recent&limit=1&sessionId=${runSession}&cursor=${encodeURIComponent(page.nextCursor!)}`,
    `${attentionUrl}?view=all&sessionId=${runSession}`,
  ]) {
    const family = await f.request('GET', url, undefined, f.familyToken);
    expect(family.statusCode).toBe(403);
    expect(family.json().error.code).toBe('FORBIDDEN');
    expect(family.body).not.toContain(runSession);
  }
  expect((await f.snapshot()).recent.every(({ sessionId }) => sessionId !== runSession)).toBe(true);
  const [metaAfter] = await f.db.query<{ generation: string }>(
    `SELECT generation::text AS generation FROM code_attention_group_cache_meta WHERE owner_user_id = $1`, [f.ownerId]);
  expect(metaAfter!.generation).toBe(metaBefore!.generation);
  const [otherAfter] = await f.db.query<{ xmin: string }>(
    `SELECT xmin::text AS xmin FROM code_attention_recent_groups WHERE owner_user_id=$1 AND code_session_id=$2`,
    [f.ownerId, otherSession]);
  expect(otherAfter!.xmin).toBe(otherBefore!.xmin);
}), 45_000);

it('S13/M2-BIZ-07 session-scoped continuation after project revocation returns 409 while fresh read is 404 and family 403', async () => withAttentionFixture(async (f) => {
  const runSession = await f.session();
  await recordRecentEvent(f, runSession, '1', 'failed', new Date(Date.now() - 40 * 60_000));
  await recordRecentEvent(f, runSession, '2', 'failed', new Date(Date.now() - 5 * 60_000));
  await f.db.query(`UPDATE code_sessions SET status='idle', active_run_id=NULL, active_dispatch_seq=NULL,
    active_dispatch_client_msg_id=NULL, dispatch_stop_epoch=0, dispatch_stop_ack_epoch=0 WHERE id=$1`, [runSession]);
  const page = await f.snapshot(`?view=recent&limit=1&sessionId=${runSession}`);
  expect(page.nextCursor).toBeTruthy();
  expect((await f.request('DELETE', `/api/v1/code/projects/${f.projectId}`)).statusCode).toBe(200);
  const stale = await f.request('GET',
    `${attentionUrl}?view=recent&limit=1&sessionId=${runSession}&cursor=${encodeURIComponent(page.nextCursor!)}`);
  expect(stale.statusCode).toBe(409);
  expect(stale.json().error.code).toBe('ATTENTION_CURSOR_STALE');
  expect(stale.body).not.toContain(runSession);
  const fresh = await f.request('GET', `${attentionUrl}?view=all&sessionId=${runSession}`);
  expect(fresh.statusCode).toBe(404);
  expect(fresh.json().error.code).toBe('NOT_FOUND');
  for (const url of [
    `${attentionUrl}?view=recent&limit=1&sessionId=${runSession}&cursor=${encodeURIComponent(page.nextCursor!)}`,
    `${attentionUrl}?view=all&sessionId=${runSession}`,
  ]) {
    const family = await f.request('GET', url, undefined, f.familyToken);
    expect(family.statusCode).toBe(403);
    expect(family.json().error.code).toBe('FORBIDDEN');
    expect(family.body).not.toContain(runSession);
  }
  expect((await f.snapshot()).counts).toEqual({ unreadCount: 0, pendingCount: 0, ignoredPendingCount: 0 });
}), 45_000);

it('S13/M2-BIZ-08 read/ignore/preference combined with expiry in one transaction sends one full invalidation frame and no frame on no-change', async () => {
  for (const action of ['read', 'ignore', 'preference'] as const) {
    await withAttentionFixture(async (f) => {
      const desktop = await f.client();
      const mobile = await f.client();
      const targetSession = await f.session();
      const expiringSession = await f.session();
      const sevenDays = 7 * 24 * 60 * 60 * 1000;
      const near = new Date(Date.now() - sevenDays + 1_000);
      const expiring = await recordRecentEvent(f, expiringSession, '1', 'failed', near);
      const live = await recordRecentEvent(f, targetSession, '1', 'failed', new Date(Date.now() - 60_000));
      const before = await f.snapshot('?limit=10');
      expect(before.recent.map(({ id }) => id).sort()).toEqual([expiring, live].sort());
      const waitMs = near.getTime() + sevenDays - Date.now() + 200;
      if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
      const desktopStart = desktop.frames.length;
      const mobileStart = mobile.frames.length;
      const response = action === 'preference'
        ? await f.request('PATCH', `${attentionUrl}/preferences`, { quiet: true })
        : action === 'read'
          ? await f.request('PATCH', `${attentionUrl}/events/${live}/read`)
          : await f.request('PATCH', `${attentionUrl}/events`, { action, ids: [live] });
      expect(response.statusCode, response.body).toBe(200);
      const expectedRevision = (BigInt(before.revision) + 1n).toString();
      expect(response.json().data.revision).toBe(expectedRevision);
      for (const [client, start] of [[desktop, desktopStart], [mobile, mobileStart]] as const) {
        await vi.waitFor(() => {
          expect(client.frames.slice(start).some((frame) => frame.type === 'code.attention.changed'
            && frame.payload?.revision === expectedRevision)).toBe(true);
        }, { timeout: 5000 });
        const frames = client.frames.slice(start).filter(({ type }) => type === 'code.attention.changed');
        expect(frames.map(({ payload }) => payload)).toEqual([
          { revision: expectedRevision, affectedIds: [], refetchAll: true, dataEpoch: expect.any(String), watermark: expect.any(String), watermarkSignature: expect.any(String), watermarkSnapshotAt: expect.any(String), watermarkValidUntil: expect.any(String) },
        ]);
      }
      const refreshed = await mobile.snapshot('?limit=10');
      expect(refreshed.revision).toBe(expectedRevision);
      if (action === 'ignore') {
        expect(refreshed.recent).toEqual([]);
        expect(refreshed.ignored.map(({ id }) => id)).toEqual([live]);
      } else if (action === 'preference') {
        expect(refreshed.quiet).toBe(true);
        expect(refreshed.recent).toEqual([]);
      } else {
        expect(refreshed.recent.map(({ id }) => id)).toEqual([live]);
        expect(refreshed.recent[0]!.items[0]?.readAt).toBeTruthy();
      }
      expect(await f.db.query(`SELECT settled_reason FROM code_attention_events WHERE id = $1`, [expiring]))
        .toEqual([{ settled_reason: 'expired' }]);

      // 无变化的重复请求不推进版本、不重复发送失效帧。
      const beforeNoChange = await f.snapshot('?limit=10');
      const desktopNoChangeStart = desktop.frames.length;
      const mobileNoChangeStart = mobile.frames.length;
      const noChange = await f.request('PATCH', `${attentionUrl}/preferences`,
        { quiet: action === 'preference' });
      expect(noChange.statusCode).toBe(200);
      expect(noChange.json().data.revision).toBe(beforeNoChange.revision);
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(desktop.frames.slice(desktopNoChangeStart).filter(({ type }) => type === 'code.attention.changed')).toEqual([]);
      expect(mobile.frames.slice(mobileNoChangeStart).filter(({ type }) => type === 'code.attention.changed')).toEqual([]);
    });
  }
}, 60_000);

it('S13/M2-BIZ-08 failed patch on expired item rolls back expiry settlement with zero frame and retry settles once', async () => withAttentionFixture(async (f) => {
  const desktop = await f.client();
  const session = await f.session();
  const sevenDays = 7 * 24 * 60 * 60 * 1000;
  const near = new Date(Date.now() - sevenDays + 700);
  const eventId = await recordRecentEvent(f, session, '1', 'failed', near);
  const before = await f.snapshot();
  expect(before.recent.map(({ id }) => id)).toEqual([eventId]);
  const waitMs = near.getTime() + sevenDays - Date.now() + 150;
  if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
  const start = desktop.frames.length;
  const rejected = await f.request('PATCH', `${attentionUrl}/events/${eventId}/read`);
  expect(rejected.statusCode).toBe(409);
  expect(rejected.json().error.code).toBe('ALREADY_RESOLVED');
  expect(await f.db.query('SELECT settled_at::text AS settled_at, read_at::text AS read_at FROM code_attention_events WHERE id=$1', [eventId]))
    .toEqual([{ settled_at: null, read_at: null }]);
  expect((await f.db.query('SELECT revision::text AS revision FROM code_attention_owner_state WHERE owner_user_id=$1', [f.ownerId]))[0])
    .toEqual({ revision: before.revision });
  await new Promise((resolve) => setTimeout(resolve, 150));
  expect(desktop.frames.slice(start).filter(({ type }) => type === 'code.attention.changed')).toEqual([]);

  // 重试读取才提交一次到期结清与一条全量失效帧。
  const after = await f.snapshot();
  expect(BigInt(after.revision)).toBe(BigInt(before.revision) + 1n);
  expect(after.recent).toEqual([]);
  await vi.waitFor(() => {
    const frames = desktop.frames.slice(start).filter(({ type }) => type === 'code.attention.changed');
    expect(frames.map(({ payload }) => payload)).toEqual([
      { revision: after.revision, affectedIds: [], refetchAll: true, dataEpoch: expect.any(String),
        watermark: expect.any(String), watermarkSignature: expect.any(String),
        watermarkSnapshotAt: expect.any(String), watermarkValidUntil: expect.any(String) },
    ]);
  }, { timeout: 5000 });
  expect(await f.db.query('SELECT settled_reason FROM code_attention_events WHERE id=$1', [eventId]))
    .toEqual([{ settled_reason: 'expired' }]);
}), 45_000);

it.runIf(!usesPostgres)('S13/M2-BIZ-04 fixed 168-hour boundary across spring/fall DST in a non-UTC PGlite session', async () => withAttentionFixture(async (f) => {
  await f.db.exec("SET TIME ZONE 'America/Los_Angeles'");
  const sessionId = await f.session();
  const phases = [
    { name: 'fall-before', occurred: '2026-10-28 09:00:00-07:00',
      expiryMs: Date.parse('2026-11-04T16:00:00Z'), nowMs: Date.parse('2026-11-04T16:00:00Z') - 1, visible: true },
    { name: 'fall-equal', occurred: '2026-10-28 09:00:00-07:00',
      expiryMs: Date.parse('2026-11-04T16:00:00Z'), nowMs: Date.parse('2026-11-04T16:00:00Z'), visible: false },
    { name: 'fall-after', occurred: '2026-10-28 09:00:00-07:00',
      expiryMs: Date.parse('2026-11-04T16:00:00Z'), nowMs: Date.parse('2026-11-04T16:30:00Z'), visible: false },
    { name: 'spring-before', occurred: '2026-03-04 09:00:00-08:00',
      expiryMs: Date.parse('2026-03-11T17:00:00Z'), nowMs: Date.parse('2026-03-11T17:00:00Z') - 1, visible: true },
    { name: 'spring-equal', occurred: '2026-03-04 09:00:00-08:00',
      expiryMs: Date.parse('2026-03-11T17:00:00Z'), nowMs: Date.parse('2026-03-11T17:00:00Z'), visible: false },
    { name: 'spring-after', occurred: '2026-03-04 09:00:00-08:00',
      expiryMs: Date.parse('2026-03-11T17:00:00Z'), nowMs: Date.parse('2026-03-11T17:30:00Z'), visible: false },
  ];
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    for (const phase of phases) {
      vi.setSystemTime(phase.nowMs);
      await f.db.query('DELETE FROM code_attention_recent_groups WHERE owner_user_id = $1', [f.ownerId]);
      await f.db.query('DELETE FROM code_attention_events WHERE owner_user_id = $1', [f.ownerId]);
      await f.db.query(`UPDATE code_attention_group_cache_meta SET dirty = TRUE WHERE owner_user_id = $1`, [f.ownerId]);
      const eventId = randomUUID();
      await f.db.query(`INSERT INTO code_attention_events
        (id, owner_user_id, code_session_id, kind, source_key, occurred_at)
        VALUES ($1, $2, $3, 'failed', $4, $5::timestamptz)`,
      [eventId, f.ownerId, sessionId, `dst:${phase.name}:${eventId}`, phase.occurred]);
      const result = await f.request('GET', `${attentionUrl}?limit=10`);
      expect(result.statusCode, `${phase.name}: ${result.body}`).toBe(200);
      const data = result.json().data as CodeAttentionListDto;
      if (phase.visible) {
        expect(data.recent.map(({ id }) => id), phase.name).toEqual([eventId]);
        expect(data.counts.unreadCount, phase.name).toBe(1);
        const [meta] = await f.db.query<{ valid_until_epoch: string }>(
          `SELECT EXTRACT(EPOCH FROM valid_until)::text AS valid_until_epoch
             FROM code_attention_group_cache_meta WHERE owner_user_id = $1`, [f.ownerId]);
        expect(Math.round(Number(meta!.valid_until_epoch) * 1000), phase.name).toBe(phase.expiryMs);
      } else {
        expect(data.recent, phase.name).toEqual([]);
        expect(data.counts.unreadCount, phase.name).toBe(0);
        const [row] = await f.db.query<{ settled_reason: string; settled_at: string | null }>(
          'SELECT settled_reason, settled_at::text AS settled_at FROM code_attention_events WHERE id = $1', [eventId]);
        expect(row, phase.name).toMatchObject({ settled_reason: 'expired', settled_at: expect.any(String) });
      }
    }
  } finally {
    vi.useRealTimers();
  }
}), 60_000);

it.runIf(usesPostgres)('S13/M2-BIZ-03/ENG-03 true PostgreSQL overlap of terminal success with other-session read and expiry completes without deadlock', async () => withAttentionFixture(async (f) => {
  const sessionA = await f.session();
  const sessionB = await f.session();
  const sevenDays = 7 * 24 * 60 * 60 * 1000;
  const near = new Date(Date.now() - sevenDays + 2_000);
  const oldFailure = await recordRecentEvent(f, sessionA, '1', 'failed', near);
  const liveB = await recordRecentEvent(f, sessionB, '1', 'failed', new Date(Date.now() - 60_000));
  const runA2 = await f.activate(sessionA, '2');
  f.send('code.question.requested', { ...runA2, reqId: randomUUID(), title: 'overlap pending', questions: [] });
  await vi.waitFor(async () => expect((await f.snapshot()).pending.some(({ sessionId }) => sessionId === sessionA)).toBe(true),
    { timeout: 5000 });
  const waitMs = near.getTime() + sevenDays - Date.now() + 150;
  if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));

  const holder = new pg.Client({ connectionString: f.databaseUrl });
  await holder.connect();
  let committed = false;
  try {
    await holder.query('BEGIN');
    const locked = await holder.query('SELECT owner_user_id FROM code_attention_owner_state WHERE owner_user_id = $1 FOR UPDATE', [f.ownerId]);
    expect(locked.rowCount).toBe(1);
    const collectWaiters = async (minimum: number) => {
      let waiters: Array<{ pid: number; state: string; wait_event_type: string | null; wait_event: string | null }> = [];
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const rows = await holder.query<{ pid: number; state: string; wait_event_type: string | null; wait_event: string | null }>(
          `SELECT a.pid, a.state, a.wait_event_type, a.wait_event
             FROM pg_stat_activity a JOIN pg_locks l ON l.pid = a.pid AND NOT l.granted
            WHERE a.datname = current_database() AND a.pid <> pg_backend_pid()`
        );
        waiters = rows.rows;
        if (waiters.length >= minimum) break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      return waiters;
    };
    const terminalPromise = f.stream({ ...runA2, kind: 'done', content: 'terminal overlap done' });
    const firstWaiters = await collectWaiters(1);
    expect(firstWaiters.length).toBeGreaterThanOrEqual(1);
    const patchPromise = f.request('PATCH', `${attentionUrl}/events/${liveB}/read`);
    const overlapWaiters = await collectWaiters(2);
    expect(overlapWaiters.length).toBeGreaterThanOrEqual(2);
    expect(overlapWaiters.every((row) => row.wait_event_type === 'Lock')).toBe(true);
    await holder.query('COMMIT');
    committed = true;
    const [terminalEventId, patchResponse] = await Promise.all([terminalPromise, patchPromise]);
    expect(terminalEventId).toBeTruthy();
    expect(patchResponse.statusCode, patchResponse.body).toBe(200);
    expect(patchResponse.json().data.changedIds).toEqual([liveB]);
    expect(await f.db.query('SELECT settled_reason FROM code_attention_events WHERE id = $1', [oldFailure]))
      .toEqual([{ settled_reason: 'newer_success' }]);
    const [readRow] = await f.db.query<{ read_at: string | null }>(
      'SELECT read_at::text AS read_at FROM code_attention_events WHERE id = $1', [liveB]);
    expect(readRow?.read_at).toBeTruthy();
    const [meta] = await f.db.query<{ source_revision: string; dirty: boolean }>(
      `SELECT source_revision::text AS source_revision, dirty FROM code_attention_group_cache_meta WHERE owner_user_id = $1`, [f.ownerId]);
    const [state] = await f.db.query<{ revision: string }>(
      'SELECT revision::text AS revision FROM code_attention_owner_state WHERE owner_user_id = $1', [f.ownerId]);
    expect(meta).toEqual({ source_revision: state!.revision, dirty: false });
    const after = await f.snapshot('?limit=10');
    expect(after.recent.find((group) => group.id === liveB)?.items[0]?.readAt).toBeTruthy();
    console.log('[S13][LOCKORDER]', JSON.stringify({
      firstWaiters,
      overlapWaiters,
      finalRevision: state!.revision,
      oldFailureSettledReason: 'newer_success',
      readApplied: true,
    }));
  } finally {
    if (!committed) await holder.query('ROLLBACK').catch(() => undefined);
    await holder.end();
  }
}), 45_000);

it.runIf(usesPostgres)('S13/M2-BIZ-04 PostgreSQL non-UTC session computes fixed 168-hour boundary before/equal/after across DST', async () => {
  const client = new pg.Client({ connectionString: await dispatchDatabaseUrl() });
  await client.connect();
  try {
    await client.query("SET TIME ZONE 'America/Los_Angeles'");
    const { rows } = await client.query<Record<string, unknown>>(`SELECT
      ('2026-10-28 16:00:00+00'::timestamptz <= '2026-11-04 16:00:00+00'::timestamptz - INTERVAL '168 hours') AS fall_equal_expired,
      ('2026-10-28 16:00:00+00'::timestamptz <= '2026-11-04 15:59:59.999999+00'::timestamptz - INTERVAL '168 hours') AS fall_before_expired,
      ('2026-10-28 16:00:00+00'::timestamptz <= '2026-11-04 16:00:00.000001+00'::timestamptz - INTERVAL '168 hours') AS fall_after_expired,
      ('2026-10-28 16:00:00+00'::timestamptz + INTERVAL '168 hours')::text AS fall_fixed_expiry,
      ('2026-10-28 16:00:00+00'::timestamptz + INTERVAL '7 days')::text AS fall_calendar_expiry,
      ('2026-03-04 17:00:00+00'::timestamptz <= '2026-03-11 17:00:00+00'::timestamptz - INTERVAL '168 hours') AS spring_equal_expired,
      ('2026-03-04 17:00:00+00'::timestamptz <= '2026-03-11 16:59:59.999999+00'::timestamptz - INTERVAL '168 hours') AS spring_before_expired,
      ('2026-03-04 17:00:00+00'::timestamptz <= '2026-03-11 17:00:00.000001+00'::timestamptz - INTERVAL '168 hours') AS spring_after_expired,
      ('2026-03-04 17:00:00+00'::timestamptz + INTERVAL '168 hours')::text AS spring_fixed_expiry,
      ('2026-03-04 17:00:00+00'::timestamptz + INTERVAL '7 days')::text AS spring_calendar_expiry,
      EXTRACT(EPOCH FROM (('2026-10-28 16:00:00+00'::timestamptz + INTERVAL '168 hours') - '2026-10-28 16:00:00+00'::timestamptz))::int AS fall_fixed_seconds,
      EXTRACT(EPOCH FROM (('2026-03-04 17:00:00+00'::timestamptz + INTERVAL '168 hours') - '2026-03-04 17:00:00+00'::timestamptz))::int AS spring_fixed_seconds`);
    expect(rows[0]).toMatchObject({
      fall_equal_expired: true, fall_before_expired: false, fall_after_expired: true,
      spring_equal_expired: true, spring_before_expired: false, spring_after_expired: true,
      fall_fixed_seconds: 168 * 3600, spring_fixed_seconds: 168 * 3600,
    });
  } finally {
    await client.end();
  }
});

it('S13/M2-BIZ-09 refetchOnChange counts from initiator confirmation and rejects late notification or snapshot', async () => withAttentionFixture(async (f) => {
  expect(() => assertAttentionSyncWithinBudget(1_000, 6_000, 'boundary')).not.toThrow();
  expect(() => assertAttentionSyncWithinBudget(1_000, 6_001, 'boundary')).toThrowError(expect.objectContaining({ code: ATTENTION_SYNC_TIMEOUT }));
  const desktop = await f.client();
  const mobile = await f.client();
  const web = await f.client();
  const target = await f.activate(await f.session());
  f.send('code.question.requested', { ...target, reqId: randomUUID(), title: 'timing probe', questions: [] });
  await vi.waitFor(async () => expect((await f.snapshot()).counts.pendingCount).toBe(1));
  const pending = (await f.snapshot()).pending[0]!;
  const readResponse = await f.request('PATCH', `${attentionUrl}/events/${pending.id}/read`);
  const readConfirmedAt = performance.now();
  expect(readResponse.statusCode).toBe(200);
  const readRevision = readResponse.json().data.revision as string;
  // 负例 1：即使通知已到，确认后窗口已超过预算（旧实现从 helper 内起计会误放行）必须检出。
  await expect(refetchOnChange([desktop, mobile, web], readRevision, performance.now() - 5_000, { affectedIds: [pending.id] }))
    .rejects.toMatchObject({ code: ATTENTION_SYNC_TIMEOUT });
  const converged = await refetchOnChange([desktop, mobile, web], readRevision, readConfirmedAt, { affectedIds: [pending.id] });
  for (const snapshot of converged) expect(snapshot.pending.find(({ id }) => id === pending.id)?.readAt).toBeTruthy();
  // 负例 2：真实连接的通知正常，但一端重取延迟超过预算，时限判断必须拒绝。
  const originalSnapshot = mobile.snapshot;
  mobile.snapshot = async (query = '') => {
    await new Promise((resolve) => setTimeout(resolve, 140));
    return originalSnapshot(query);
  };
  const ignoreResponse = await f.request('PATCH', `${attentionUrl}/events`, { action: 'ignore', ids: [pending.id] });
  const ignoreConfirmedAt = performance.now();
  expect(ignoreResponse.statusCode).toBe(200);
  await expect(refetchOnChange([desktop, mobile, web], ignoreResponse.json().data.revision, ignoreConfirmedAt, { budgetMs: 60 }))
    .rejects.toMatchObject({ code: ATTENTION_SYNC_TIMEOUT });
  mobile.snapshot = originalSnapshot;
  // 负例 3：一端没有收到广播而超过预算，等待通知必须触发时限错误。
  const originalFrames = mobile.frames;
  mobile.frames = [];
  const restoreResponse = await f.request('PATCH', `${attentionUrl}/events`, { action: 'unignore', ids: [pending.id] });
  const restoreConfirmedAt = performance.now();
  const restoreRevision = restoreResponse.json().data.revision as string;
  expect(restoreResponse.statusCode).toBe(200);
  await expect(refetchOnChange([desktop, mobile, web], restoreRevision, restoreConfirmedAt, { budgetMs: 60 }))
    .rejects.toMatchObject({ code: ATTENTION_SYNC_TIMEOUT });
  mobile.frames = originalFrames;
  const restored = await refetchOnChange([desktop, mobile, web], restoreRevision, restoreConfirmedAt);
  for (const snapshot of restored) expect(snapshot.recent).toEqual([]);
}), 45_000);

// ---------- S15：到期、归档、撤权、恢复/结清同版与固定数据库时点 ----------

type S15Fixture = AttentionFixture & { clock?: AttentionTestClock };

/** 隔离数据库时钟初始值：含微秒、略晚于本机墙钟，避免测试期间跨越真实时间边界。 */
function s15BaseIso(): string {
  const iso = new Date(Date.now() + 60_000).toISOString();
  return `${iso.slice(0, 23)}456Z`;
}

function requireAttentionClock(f: AttentionFixture): AttentionTestClock {
  const clock = (f as S15Fixture).clock;
  if (!clock) throw new Error('S15 test clock missing');
  return clock;
}

/** 用真实运行时点来源写入口造含微秒发生时刻的近期动态，供固定数据库时点边界复验。 */
async function recordRecentEventAtText(
  f: AttentionFixture, sessionId: string, seq: string, kind: 'failed' | 'disconnected' | 'aborted' | 'root_completed',
  atText: string,
) {
  await f.activate(sessionId, seq);
  const change = await f.db.withTransaction((tx) =>
    recordRunAttention(tx, sessionId, kind, { dispatchSeq: seq, at: atText }));
  expect(change).toBeDefined();
  const [row] = await f.db.query<{ id: string }>(
    `SELECT id::text AS id FROM code_attention_events WHERE code_session_id = $1 AND source_key = $2`,
    [sessionId, `run:seq:${seq}`]
  );
  expect(row).toBeDefined();
  return row!.id;
}

/** 将直接走运行结局写入口的测试会话收为不可归档前仍需停止态之外的非活动态，便于归档/撤权入口真实执行。 */
async function settleSessionIdle(f: AttentionFixture, sessionId: string) {
  await f.db.query(`UPDATE code_sessions SET status = 'failed', active_run_id = NULL, active_dispatch_seq = NULL,
    active_dispatch_client_msg_id = NULL, dispatch_stop_epoch = 0, dispatch_stop_ack_epoch = 0,
    recovery_status = 'none', updated_at = NOW() WHERE id = $1`, [sessionId]);
}

async function attentionGroupRows(f: AttentionFixture) {
  return f.db.query<{
    id: string; session_id: string; kind: string; generation: string; xmin: string;
    source_count: string; unread_count: string; first_at_text: string; last_at_text: string;
  }>(`SELECT anchor_id::text AS id, code_session_id::text AS session_id, kind,
        generation::text AS generation, xmin::text AS xmin, source_count::text AS source_count,
        unread_count::text AS unread_count, first_at::text AS first_at_text, last_at::text AS last_at_text
      FROM code_attention_recent_groups WHERE owner_user_id = $1 ORDER BY anchor_id`, [f.ownerId]);
}

async function attentionMetaRow(f: AttentionFixture) {
  const [row] = await f.db.query<{
    source_revision: string; generation: string; dirty: boolean; recent_unread_count: string;
    valid_until_text: string | null; xmin: string;
  }>(`SELECT source_revision::text AS source_revision, generation::text AS generation, dirty,
        recent_unread_count::text AS recent_unread_count, valid_until::text AS valid_until_text,
        xmin::text AS xmin
      FROM code_attention_group_cache_meta WHERE owner_user_id = $1`, [f.ownerId]);
  return row!;
}

async function attentionEventStates(f: AttentionFixture, ids: string[]) {
  const rows = await f.db.query<{
    id: string; kind: string; source_id: string | null; occurred_at_text: string;
    read_at_text: string | null; ignored_at_text: string | null; settled_at_text: string | null;
    settled_reason: string | null; xmin: string;
  }>(`SELECT id::text AS id, kind, source_id::text AS source_id, occurred_at::text AS occurred_at_text,
        read_at::text AS read_at_text, ignored_at::text AS ignored_at_text,
        settled_at::text AS settled_at_text, settled_reason, xmin::text AS xmin
      FROM code_attention_events WHERE owner_user_id = $1 AND id = ANY($2::uuid[]) ORDER BY id`, [f.ownerId, ids]);
  const byId = new Map(rows.map((row) => [row.id, row]));
  return ids.map((id) => byId.get(id)).filter((row): row is (typeof rows)[number] => Boolean(row));
}

async function eventDeadlineText(f: AttentionFixture, eventId: string) {
  const [row] = await f.db.query<{ deadline: string }>(
    `SELECT (occurred_at + INTERVAL '168 hours')::text AS deadline FROM code_attention_events WHERE id = $1`, [eventId]
  );
  return row!.deadline;
}

async function s15ClockTimes(f: AttentionFixture, clock: AttentionTestClock) {
  const base = await clock.read();
  const [times] = await f.db.query<{ a_at: string; b_at: string; c_at: string }>(
    `SELECT (($1::timestamptz - INTERVAL '168 hours') + INTERVAL '2 seconds' + INTERVAL '123456 microseconds')::text AS a_at,
      ($1::timestamptz - INTERVAL '60 seconds')::text AS b_at,
      ($1::timestamptz - INTERVAL '300 seconds')::text AS c_at`, [base]
  );
  return { base, ...times! };
}

/** 初态：A 跨 168 小时边界、B（及可选 C）为无关有效来源，旧投影尚未刷新。 */
async function setupS15ExpiringPair(f: AttentionFixture, options: { live?: boolean } = {}) {
  const clock = requireAttentionClock(f);
  const times = await s15ClockTimes(f, clock);
  const aSession = await f.session();
  const bSession = await f.session();
  const aEvent = await recordRecentEventAtText(f, aSession, '1', 'failed', times.a_at);
  const bEvent = await recordRecentEventAtText(f, bSession, '1', 'failed', times.b_at);
  await settleSessionIdle(f, aSession);
  await settleSessionIdle(f, bSession);
  let cSession: string | undefined;
  let cEvent: string | undefined;
  if (options.live) {
    cSession = await f.session();
    cEvent = await recordRecentEventAtText(f, cSession, '1', 'failed', times.c_at);
    await settleSessionIdle(f, cSession);
  }
  const initial = await f.snapshot('?limit=10');
  const meta = await attentionMetaRow(f);
  const bDeadlineText = await eventDeadlineText(f, bEvent);
  const cDeadlineText = cEvent ? await eventDeadlineText(f, cEvent) : undefined;
  expect(initial.counts).toEqual({
    unreadCount: options.live ? 3 : 2, pendingCount: 0, ignoredPendingCount: 0,
  });
  expect(initial.recent.map(({ id }) => id).sort()).toEqual(
    [aEvent, bEvent, ...(cEvent ? [cEvent] : [])].sort()
  );
  expect(meta.dirty).toBe(false);
  expect(meta.valid_until_text).toBe(await eventDeadlineText(f, aEvent));
  return {
    times, aSession, bSession, aEvent, bEvent, cSession, cEvent, initial, meta,
    deadlineText: meta.valid_until_text!, bDeadlineText, cDeadlineText,
  };
}

async function reconcileAttentionService(f: AttentionFixture, maxSessions = 100) {
  const service = new CodeAttentionService(
    f.db, f.bundle.clientHub,
    (sessionId, work) => withCodeSessionDispatch(f.db, sessionId, work),
  );
  await (service as unknown as { reconcile(options?: { maxSessions?: number }): Promise<void> }).reconcile({ maxSessions });
}

it('S15 初态一：后台定时对账先结清到期 A，HTTP 读取同版且无关 B 组行 xmin/代与来源不变', async () => {
  await withAttentionFixture(async (f) => {
    const clock = requireAttentionClock(f);
    const scenario = await setupS15ExpiringPair(f);
    const groupsBefore = await attentionGroupRows(f);
    const bGroupBefore = groupsBefore.find((row) => row.id === scenario.bEvent)!;
    const [bEventBefore] = await attentionEventStates(f, [scenario.bEvent]);
    expect(groupsBefore).toHaveLength(2);

    const owner = await f.client();
    await clock.set(scenario.deadlineText);
    await reconcileAttentionService(f);
    const expectedRevision = (BigInt(scenario.initial.revision) + 1n).toString();
    await vi.waitFor(() => {
      const frame = owner.frames.find(({ type, payload }) =>
        type === 'code.attention.changed' && payload?.revision === expectedRevision);
      expect(frame).toBeDefined();
      expect(frame!.payload).toEqual({ revision: expectedRevision, affectedIds: [], refetchAll: true, dataEpoch: expect.any(String), watermark: expect.any(String), watermarkSignature: expect.any(String), watermarkSnapshotAt: expect.any(String), watermarkValidUntil: expect.any(String) });
    }, { timeout: 5000 });

    const groupsAfterReconcile = await attentionGroupRows(f);
    expect(groupsAfterReconcile.map(({ id }) => id)).toEqual([scenario.bEvent]);
    expect(groupsAfterReconcile[0]).toEqual(bGroupBefore);
    const [bEventAfter] = await attentionEventStates(f, [scenario.bEvent]);
    expect(bEventAfter!.xmin).toBe(bEventBefore!.xmin);
    const [aEventAfter] = await attentionEventStates(f, [scenario.aEvent]);
    expect(aEventAfter).toMatchObject({ settled_reason: 'expired' });
    expect(aEventAfter!.settled_at_text).not.toBeNull();
    const metaAfterReconcile = await attentionMetaRow(f);
    expect(metaAfterReconcile).toMatchObject({
      source_revision: expectedRevision, generation: scenario.meta.generation, dirty: false,
      recent_unread_count: '1', valid_until_text: scenario.bDeadlineText,
    });

    const afterRead = await f.snapshot('?limit=10');
    expect(afterRead.revision).toBe(expectedRevision);
    expect(afterRead.counts).toEqual({ unreadCount: 1, pendingCount: 0, ignoredPendingCount: 0 });
    expect(afterRead.recent.map(({ id, sourceCount, unreadCount, items }) =>
      [id, sourceCount, unreadCount, items.map(({ id: itemId }) => itemId)])).toEqual([
      [scenario.bEvent, 1, 1, [scenario.bEvent]],
    ]);
    expect(await attentionGroupRows(f)).toEqual([bGroupBefore]);
    expect(await attentionMetaRow(f)).toEqual(metaAfterReconcile);
    expect(JSON.stringify(afterRead)).not.toContain('expiredPartitionKeys');
    const authoritative = await f.db.query<{ unread: string; active: string }>(
      `SELECT COUNT(*) FILTER (WHERE kind = 'failed' AND settled_at IS NULL AND read_at IS NULL)::text AS unread,
          COUNT(*) FILTER (WHERE kind = 'failed' AND settled_at IS NULL)::text AS active
        FROM code_attention_events WHERE owner_user_id = $1`, [f.ownerId]
    );
    expect(authoritative).toEqual([{ unread: '1', active: '1' }]);
    console.log('[S15][STATE1]', JSON.stringify({
      initialRevision: scenario.initial.revision, finalRevision: afterRead.revision,
      expiredEventId: scenario.aEvent, keptEventId: scenario.bEvent,
      keptGroupXmin: bGroupBefore.xmin, keptGeneration: bGroupBefore.generation,
      metaGeneration: metaAfterReconcile.generation, validUntil: metaAfterReconcile.valid_until_text,
      frame: { revision: expectedRevision, affectedIds: [], refetchAll: true, dataEpoch: expect.any(String), watermark: expect.any(String), watermarkSignature: expect.any(String), watermarkSnapshotAt: expect.any(String), watermarkValidUntil: expect.any(String) },
    }));
  }, { clockIso: s15BaseIso() });
}, 60_000);

it('S15/M2-BIZ-01 后台对账跨 20/21 会话批界：两条同刻到期只重算两个分区，无关组行保持且无残留脏标', async () => {
  await withAttentionFixture(async (f) => {
    const clock = requireAttentionClock(f);
    const base = await clock.read();
    const [times] = await f.db.query<{ expired_at: string; live_at: string; expires_at: string }>(
      `SELECT ($1::timestamptz - INTERVAL '168 hours' + INTERVAL '2 seconds')::text AS expired_at,
          ($1::timestamptz - INTERVAL '600 seconds')::text AS live_at,
          ($1::timestamptz + INTERVAL '2 seconds')::text AS expires_at`,
      [base]
    );
    const seeds: S15SeedEvent[] = [];
    for (let index = 1; index <= 21; index += 1) {
      const sessionId = s15SessionUuid(index);
      seeds.push({
        sessionId,
        eventId: randomUUID(),
        sourceKey: `s15-cross-batch:${index}`,
        occurredAt: index === 1 || index === 21 ? times!.expired_at : times!.live_at,
      });
    }
    await seedS15RecentEvents(f, seeds);
    const aEvent = seeds[0]!.eventId;
    const bEvent = seeds[20]!.eventId;
    const liveEvents = seeds.slice(1, 20);
    const initial = await f.snapshot('?limit=100');
    expect(initial.counts).toEqual({ unreadCount: 21, pendingCount: 0, ignoredPendingCount: 0 });
    const metaBefore = await attentionMetaRow(f);
    expect(metaBefore).toMatchObject({ dirty: false, recent_unread_count: '21' });
    const groupsBefore = await attentionGroupRows(f);
    expect(groupsBefore).toHaveLength(21);
    const unrelatedBefore = groupsBefore.filter((row) => row.id !== aEvent && row.id !== bEvent);
    expect(unrelatedBefore).toHaveLength(19);
    const liveDeadlineText = await eventDeadlineText(f, liveEvents[0]!.eventId);
    const owner = await f.client();

    // 真实后台对账按同一服务实例分次推进：每批最多 20 个会话，A 在第 1 批、B 落在第 21 个会话。
    const service = new CodeAttentionService(
      f.db, f.bundle.clientHub,
      (sessionId, work) => withCodeSessionDispatch(f.db, sessionId, work),
    );
    const reconcileBatch = () => (service as unknown as {
      reconcile(options?: { maxSessions?: number }): Promise<void>;
    }).reconcile({ maxSessions: 20 });

    await clock.set(times!.expires_at);
    await reconcileBatch();
    // 第 1 批只清 A 分区；只剩 B 窗外来源时保持脏标之外的真实过期截止点，下一次读取仍会按剩余分区收口。
    const metaMid = await attentionMetaRow(f);
    expect(metaMid).toMatchObject({
      source_revision: (BigInt(initial.revision) + 1n).toString(),
      generation: metaBefore.generation,
      dirty: false,
      recent_unread_count: '20',
      valid_until_text: times!.expires_at,
    });
    expect(metaMid.valid_until_text).toBe(times!.expires_at);
    expect(await attentionEventStates(f, [aEvent])).toEqual([
      expect.objectContaining({ settled_reason: 'expired' }),
    ]);
    expect(await attentionEventStates(f, [bEvent])).toEqual([
      expect.objectContaining({ settled_reason: null }),
    ]);

    await reconcileBatch();
    const expectedRevision = (BigInt(initial.revision) + 2n).toString();
    await vi.waitFor(() => {
      expect(owner.frames).toContainEqual(expect.objectContaining({
        type: 'code.attention.changed',
        payload: { revision: expectedRevision, affectedIds: [], refetchAll: true, dataEpoch: expect.any(String), watermark: expect.any(String), watermarkSignature: expect.any(String), watermarkSnapshotAt: expect.any(String), watermarkValidUntil: expect.any(String) },
      }));
    }, { timeout: 5000 });

    // 清理结束即应无脏标：A/B 两个到期分区被移除，19 个无关组行（含 xmin/generation）原样保留。
    const metaAfterReconcile = await attentionMetaRow(f);
    expect(metaAfterReconcile).toMatchObject({
      source_revision: expectedRevision,
      generation: metaBefore.generation,
      dirty: false,
      recent_unread_count: '19',
      valid_until_text: liveDeadlineText,
    });
    const groupsAfterReconcile = await attentionGroupRows(f);
    expect(groupsAfterReconcile).toEqual(unrelatedBefore);
    const [aState] = await attentionEventStates(f, [aEvent]);
    const [bState] = await attentionEventStates(f, [bEvent]);
    expect(aState).toMatchObject({ settled_reason: 'expired' });
    expect(aState!.settled_at_text).not.toBeNull();
    expect(bState).toMatchObject({ settled_reason: 'expired' });
    expect(bState!.settled_at_text).not.toBeNull();

    // 下一次真实读取直接复用干净投影，不触发全账号重建、不推进版本、不改写无关组。
    const afterRead = await f.snapshot('?limit=100');
    expect(afterRead.revision).toBe(expectedRevision);
    expect(afterRead.counts).toEqual({ unreadCount: 19, pendingCount: 0, ignoredPendingCount: 0 });
    expect(afterRead.recent.map(({ id }) => id).sort()).toEqual(
      liveEvents.map(({ eventId }) => eventId).sort()
    );
    expect(await attentionGroupRows(f)).toEqual(unrelatedBefore);
    expect(await attentionMetaRow(f)).toEqual(metaAfterReconcile);
    console.log('[S15][CROSS-BATCH]', JSON.stringify({
      sessions: 21, batchSize: 20, initialRevision: initial.revision,
      midRevision: metaMid.source_revision, midValidUntil: metaMid.valid_until_text,
      finalRevision: afterRead.revision, generation: metaAfterReconcile.generation,
      dirty: metaAfterReconcile.dirty, unreadBefore: 21, unreadAfter: afterRead.counts.unreadCount,
      unrelatedGroups: unrelatedBefore.length,
      unrelatedSample: unrelatedBefore[0] ? {
        generation: unrelatedBefore[0].generation, xmin: unrelatedBefore[0].xmin,
      } : null,
      expiredEventIds: [aEvent, bEvent],
    }));
  }, { clockIso: s15BaseIso() });
}, 60_000);

it('S15/M2-BIZ-01 跨批中间首读：剩余到期分区由真实读取按已知分区增量收口', async () => {
  await withAttentionFixture(async (f) => {
    const clock = requireAttentionClock(f);
    const base = await clock.read();
    const [times] = await f.db.query<{ expired_at: string; live_at: string; expires_at: string }>(
      `SELECT ($1::timestamptz - INTERVAL '168 hours' + INTERVAL '2 seconds')::text AS expired_at,
          ($1::timestamptz - INTERVAL '600 seconds')::text AS live_at,
          ($1::timestamptz + INTERVAL '2 seconds')::text AS expires_at`,
      [base]
    );
    const seeds: S15SeedEvent[] = [];
    for (let index = 1; index <= 21; index += 1) {
      seeds.push({
        sessionId: s15SessionUuid(index),
        eventId: randomUUID(),
        sourceKey: `s15-cross-mid-read:${index}`,
        occurredAt: index === 1 || index === 21 ? times!.expired_at : times!.live_at,
      });
    }
    await seedS15RecentEvents(f, seeds);
    const aEvent = seeds[0]!.eventId;
    const bEvent = seeds[20]!.eventId;
    const liveEvents = seeds.slice(1, 20);
    const initial = await f.snapshot('?limit=100');
    expect(initial.counts.unreadCount).toBe(21);
    const metaBefore = await attentionMetaRow(f);
    const groupsBefore = await attentionGroupRows(f);
    const unrelatedBefore = groupsBefore.filter((row) => row.id !== aEvent && row.id !== bEvent);
    expect(unrelatedBefore).toHaveLength(19);
    const liveDeadlineText = await eventDeadlineText(f, liveEvents[0]!.eventId);
    const service = new CodeAttentionService(
      f.db, f.bundle.clientHub,
      (sessionId, work) => withCodeSessionDispatch(f.db, sessionId, work),
    );
    await clock.set(times!.expires_at);
    await (service as unknown as {
      reconcile(options?: { maxSessions?: number }): Promise<void>;
    }).reconcile({ maxSessions: 20 });

    const metaMid = await attentionMetaRow(f);
    expect(metaMid).toMatchObject({
      source_revision: (BigInt(initial.revision) + 1n).toString(),
      generation: metaBefore.generation,
      dirty: false,
      recent_unread_count: '20',
      valid_until_text: times!.expires_at,
    });
    const groupsMid = await attentionGroupRows(f);
    expect(groupsMid).toHaveLength(20);
    expect(groupsMid.filter((row) => row.id !== bEvent)).toEqual(unrelatedBefore);

    // 真实首读看到旧过期截止点后按剩余到期分区 B 增量收口，不重建全账号、不改写无关组。
    const firstRead = await f.snapshot('?limit=100');
    const expectedRevision = (BigInt(initial.revision) + 2n).toString();
    expect(firstRead.revision).toBe(expectedRevision);
    expect(firstRead.counts).toEqual({ unreadCount: 19, pendingCount: 0, ignoredPendingCount: 0 });
    expect(firstRead.recent.map(({ id }) => id).sort()).toEqual(
      liveEvents.map(({ eventId }) => eventId).sort()
    );
    const metaAfterRead = await attentionMetaRow(f);
    expect(metaAfterRead).toMatchObject({
      source_revision: expectedRevision,
      generation: metaBefore.generation,
      dirty: false,
      recent_unread_count: '19',
      valid_until_text: liveDeadlineText,
    });
    expect(await attentionGroupRows(f)).toEqual(unrelatedBefore);
    expect(await attentionEventStates(f, [bEvent])).toEqual([
      expect.objectContaining({ settled_reason: 'expired' }),
    ]);
    const secondRead = await f.snapshot('?limit=100');
    expect(secondRead.revision).toBe(expectedRevision);
    expect(await attentionMetaRow(f)).toEqual(metaAfterRead);
    console.log('[S15][CROSS-BATCH-MID-READ]', JSON.stringify({
      sessions: 21, initialRevision: initial.revision, midRevision: metaMid.source_revision,
      midValidUntil: metaMid.valid_until_text, finalRevision: firstRead.revision,
      generation: metaAfterRead.generation, dirty: metaAfterRead.dirty,
      unreadAfter: firstRead.counts.unreadCount, unrelatedGroups: unrelatedBefore.length,
    }));
  }, { clockIso: s15BaseIso() });
}, 60_000);

it('S15/M2-BIZ-01 跨批到期 201 分区边界：按批增量清理不重写无关组且无幽灵组', async () => {
  await withAttentionFixture(async (f) => {
    const clock = requireAttentionClock(f);
    const base = await clock.read();
    const [times] = await f.db.query<{ expired_at: string; live_at: string; expires_at: string }>(
      `SELECT ($1::timestamptz - INTERVAL '168 hours' + INTERVAL '2 seconds')::text AS expired_at,
          ($1::timestamptz - INTERVAL '600 seconds')::text AS live_at,
          ($1::timestamptz + INTERVAL '2 seconds')::text AS expires_at`,
      [base]
    );
    const seeds: S15SeedEvent[] = [];
    for (let index = 1; index <= 201; index += 1) {
      seeds.push({
        sessionId: s15SessionUuid(index),
        eventId: randomUUID(),
        sourceKey: `s15-cross-boundary:${index}`,
        occurredAt: times!.expired_at,
      });
    }
    const liveSeed: S15SeedEvent = {
      sessionId: s15SessionUuid(202),
      eventId: randomUUID(),
      sourceKey: 's15-cross-boundary:live',
      occurredAt: times!.live_at,
    };
    seeds.push(liveSeed);
    await seedS15RecentEvents(f, seeds);
    const initial = await f.snapshot('?limit=10');
    expect(initial.counts).toEqual({ unreadCount: 202, pendingCount: 0, ignoredPendingCount: 0 });
    const metaBefore = await attentionMetaRow(f);
    expect(metaBefore).toMatchObject({ dirty: false, recent_unread_count: '202' });
    const relatedBefore = await attentionGroupRows(f);
    const liveGroupBefore = relatedBefore.find((row) => row.id === liveSeed.eventId)!;
    expect(relatedBefore).toHaveLength(202);
    const liveDeadlineText = await eventDeadlineText(f, liveSeed.eventId);

    await clock.set(times!.expires_at);
    await reconcileAttentionService(f, 1000);
    const metaAfterReconcile = await attentionMetaRow(f);
    expect(metaAfterReconcile).toMatchObject({
      generation: metaBefore.generation,
      dirty: false,
      recent_unread_count: '1',
      valid_until_text: liveDeadlineText,
    });
    expect(await attentionGroupRows(f)).toEqual([liveGroupBefore]);
    const states = await f.db.query<{ settled: number; uncleared: number }>(
      `SELECT COUNT(*) FILTER (WHERE settled_reason = 'expired')::int AS settled,
          COUNT(*) FILTER (WHERE settled_at IS NULL)::int AS uncleared
       FROM code_attention_events WHERE owner_user_id = $1`, [f.ownerId]
    );
    expect(states).toEqual([{ settled: 201, uncleared: 1 }]);

    const afterRead = await f.snapshot('?limit=10');
    expect(afterRead.revision).toBe(metaAfterReconcile.source_revision);
    expect(afterRead.counts).toEqual({ unreadCount: 1, pendingCount: 0, ignoredPendingCount: 0 });
    expect(afterRead.recent.map(({ id }) => id)).toEqual([liveSeed.eventId]);
    expect(await attentionMetaRow(f)).toEqual(metaAfterReconcile);
    console.log('[S15][CROSS-BATCH-201]', JSON.stringify({
      sessions: 202, expired: 201, initialRevision: initial.revision,
      finalRevision: afterRead.revision, generation: metaAfterReconcile.generation,
      dirty: metaAfterReconcile.dirty, unreadAfter: afterRead.counts.unreadCount,
      groupsAfter: 1, liveGroupXmin: liveGroupBefore.xmin,
    }));
  }, { clockIso: s15BaseIso() });
}, 120_000);

it('S15/M2-ENG-06 后台对账在 5,000/10,000 规模下只处理到期分区，无关组与代号保持且有界 SQL', async () => {
  for (const total of [5_000, 10_000]) {
    await withAttentionFixture(async (f) => {
      const clock = requireAttentionClock(f);
      const times = await s15ClockTimes(f, clock);
      const aSession = await f.session();
      const aEvent = await recordRecentEventAtText(f, aSession, '1', 'failed', times.a_at);
      await settleSessionIdle(f, aSession);
      const seedCount = total === 5_000 ? 2 : 3;
      const seedSessions: string[] = [];
      for (let index = 0; index < seedCount; index += 1) seedSessions.push(await f.session());
      const kinds = ['failed', 'disconnected', 'aborted', 'root_completed'] as const;
      const baseMs = new Date(times.base).getTime();
      const startMs = baseMs - 168 * 60 * 60 * 1000 + 60_000;
      const perPartition = Math.ceil(total / (seedSessions.length * kinds.length));
      const ids: string[] = [];
      const sessionIds: string[] = [];
      const kindList: string[] = [];
      const keys: string[] = [];
      const ats: string[] = [];
      let remaining = total;
      for (const sessionId of seedSessions) {
        for (const kind of kinds) {
          const count = Math.min(perPartition, remaining);
          for (let index = 0; index < count; index += 1) {
            ids.push(randomUUID());
            sessionIds.push(sessionId);
            kindList.push(kind);
            keys.push(`s15-seed:${sessionId}:${kind}:${index}`);
            ats.push(new Date(startMs + index * 601_000).toISOString());
          }
          remaining -= count;
        }
      }
      expect(remaining).toBe(0);
      await f.db.query(`INSERT INTO code_attention_events
        (id, owner_user_id, code_session_id, kind, source_key, occurred_at)
        SELECT * FROM unnest($1::uuid[], $2::uuid[], $3::uuid[], $4::varchar[], $5::text[], $6::timestamptz[])`,
      [ids, ids.map(() => f.ownerId), sessionIds, kindList, keys, ats]);
      await f.snapshot('?limit=100');
      const [initialMeta] = await f.db.query<{ revision: string; generation: string; unread: string }>(
        `SELECT os.revision::text AS revision, m.generation::text AS generation,
            m.recent_unread_count::text AS unread
          FROM code_attention_owner_state os JOIN code_attention_group_cache_meta m ON m.owner_user_id = os.owner_user_id
          WHERE os.owner_user_id = $1`, [f.ownerId]
      );
      expect(initialMeta!.unread).toBe(String(total + 1));
      const groupDigest = async () => {
        const [row] = await f.db.query<{ count: number; digest: string }>(
          `SELECT COUNT(*)::int AS count,
              md5(string_agg(anchor_id::text || ':' || xmin::text || ':' || generation::text, ',' ORDER BY anchor_id)) AS digest
            FROM code_attention_recent_groups
            WHERE owner_user_id = $1 AND anchor_id <> $2::uuid`, [f.ownerId, aEvent]
        );
        return row!;
      };
      const unrelatedBefore = await groupDigest();
      expect(unrelatedBefore.count).toBe(total);
      const owner = await f.client();
      const sqlLog: string[] = [];
      const originalTransaction = f.db.withTransaction.bind(f.db);
      const spy = vi.spyOn(f.db, 'withTransaction').mockImplementation(function wrapped(workTx) {
        return originalTransaction((tx) => workTx({
          ...tx,
          query: async <R extends Record<string, unknown>>(sql: string, params?: unknown[]) => {
            sqlLog.push(sql);
            return tx.query<R>(sql, params);
          },
        }));
      });
      try {
        await clock.set(await eventDeadlineText(f, aEvent));
        const startedAt = performance.now();
        await reconcileAttentionService(f);
        const reconcileMs = performance.now() - startedAt;
        const expectedRevision = (BigInt(initialMeta!.revision) + 1n).toString();
        await vi.waitFor(() => expect(owner.frames).toContainEqual(expect.objectContaining({
          type: 'code.attention.changed', payload: { revision: expectedRevision, affectedIds: [], refetchAll: true, dataEpoch: expect.any(String), watermark: expect.any(String), watermarkSignature: expect.any(String), watermarkSnapshotAt: expect.any(String), watermarkValidUntil: expect.any(String) },
        })), { timeout: 10_000 });
        const afterReconcile = await f.snapshot('?limit=100');
        expect(afterReconcile.revision).toBe(expectedRevision);
        expect(afterReconcile.counts).toEqual({ unreadCount: total, pendingCount: 0, ignoredPendingCount: 0 });
        expect(await groupDigest()).toEqual(unrelatedBefore);
        const metaAfter = await attentionMetaRow(f);
        expect(metaAfter).toMatchObject({
          source_revision: expectedRevision, generation: initialMeta!.generation, dirty: false,
          recent_unread_count: String(total),
        });
        const [aEventAfter] = await attentionEventStates(f, [aEvent]);
        expect(aEventAfter).toMatchObject({ settled_reason: 'expired' });
        expect(JSON.stringify(afterReconcile)).not.toContain('expiredPartitionKeys');
        console.log('[S15][SCALE]', JSON.stringify({
          total, seedSessions: seedSessions.length, groupsKept: unrelatedBefore.count,
          sqlStatements: sqlLog.length, reconcileMs: Math.round(reconcileMs * 100) / 100,
          revision: afterReconcile.revision, generation: metaAfter.generation,
          unrelatedDigest: unrelatedBefore.digest, validUntil: metaAfter.valid_until_text,
        }));
        expect(sqlLog.length).toBeLessThan(60);
      } finally {
        spy.mockRestore();
      }
    }, { clockIso: s15BaseIso() });
  }
}, 240_000);

it('S15 固定数据库时点：后台对账与 HTTP 到期入口在 T-1µs、T、T+1µs 各自共用同一数据库时钟', async () => {
  for (const entry of ['reconcile', 'http'] as const) {
    for (const offsetUs of [-1, 0, 1] as const) {
      await withAttentionFixture(async (f) => {
        const clock = requireAttentionClock(f);
        const scenario = await setupS15ExpiringPair(f);
        const [boundary] = await f.db.query<{ at: string }>(
          `SELECT ($1::timestamptz + ($2::int * INTERVAL '1 microsecond'))::text AS at`,
          [scenario.deadlineText, offsetUs]
        );
        await clock.set(boundary!.at);
        const expectedExpired = offsetUs >= 0;
        const owner = await f.client();
        let expectedRevision = scenario.initial.revision;
        if (entry === 'reconcile') {
          await reconcileAttentionService(f);
          if (expectedExpired) {
            expectedRevision = (BigInt(expectedRevision) + 1n).toString();
            await vi.waitFor(() => expect(owner.frames).toContainEqual(expect.objectContaining({
              type: 'code.attention.changed',
              payload: { revision: expectedRevision, affectedIds: [], refetchAll: true, dataEpoch: expect.any(String), watermark: expect.any(String), watermarkSignature: expect.any(String), watermarkSnapshotAt: expect.any(String), watermarkValidUntil: expect.any(String) },
            })), { timeout: 5000 });
          } else {
            await new Promise((resolve) => setTimeout(resolve, 120));
            expect(owner.frames.filter(({ type }) => type === 'code.attention.changed')).toEqual([]);
          }
        } else {
          const response = await f.request('GET', `${attentionUrl}?limit=10`);
          expect(response.statusCode, response.body).toBe(200);
          if (expectedExpired) expectedRevision = (BigInt(expectedRevision) + 1n).toString();
          expect(response.json().data.revision).toBe(expectedRevision);
          if (expectedExpired) {
            await vi.waitFor(() => expect(owner.frames).toContainEqual(expect.objectContaining({
              type: 'code.attention.changed',
              payload: { revision: expectedRevision, affectedIds: [], refetchAll: true, dataEpoch: expect.any(String), watermark: expect.any(String), watermarkSignature: expect.any(String), watermarkSnapshotAt: expect.any(String), watermarkValidUntil: expect.any(String) },
            })), { timeout: 5000 });
          } else {
            await new Promise((resolve) => setTimeout(resolve, 120));
            expect(owner.frames.filter(({ type }) => type === 'code.attention.changed')).toEqual([]);
          }
        }
        const finalRead = await f.snapshot('?limit=10');
        expect(finalRead.revision).toBe(expectedRevision);
        const metaAfter = await attentionMetaRow(f);
        expect(metaAfter.source_revision).toBe(expectedRevision);
        expect(metaAfter.dirty).toBe(false);
        const [aEventAfter] = await attentionEventStates(f, [scenario.aEvent]);
        if (expectedExpired) {
          expect(finalRead.recent.map(({ id }) => id)).toEqual([scenario.bEvent]);
          expect(finalRead.counts).toEqual({ unreadCount: 1, pendingCount: 0, ignoredPendingCount: 0 });
          expect(aEventAfter).toMatchObject({ settled_reason: 'expired' });
          expect(aEventAfter!.settled_at_text).not.toBeNull();
          expect(metaAfter).toMatchObject({
            recent_unread_count: '1', valid_until_text: scenario.bDeadlineText, generation: scenario.meta.generation,
          });
        } else {
          expect(finalRead.recent.map(({ id }) => id).sort()).toEqual([scenario.aEvent, scenario.bEvent].sort());
          expect(finalRead.counts).toEqual({ unreadCount: 2, pendingCount: 0, ignoredPendingCount: 0 });
          expect(aEventAfter).toMatchObject({ settled_reason: null });
          expect(aEventAfter!.settled_at_text).toBeNull();
          expect(metaAfter).toMatchObject({
            recent_unread_count: '2', valid_until_text: scenario.deadlineText, generation: scenario.meta.generation,
          });
        }
        console.log('[S15][BOUNDARY]', JSON.stringify({
          entry, offsetUs, expectedExpired, revision: finalRead.revision,
          settledReason: aEventAfter!.settled_reason, validUntil: metaAfter.valid_until_text,
          recentUnread: metaAfter.recent_unread_count,
        }));
      }, { clockIso: s15BaseIso() });
    }
  }
}, 240_000);

it('S15 初态二：A 已跨 168 小时未刷新，首个动作直接归档 B 同事务归零且旧游标 409、帧与列表同版', async () => {
  await withAttentionFixture(async (f) => {
    const clock = requireAttentionClock(f);
    const scenario = await setupS15ExpiringPair(f);
    const beforeGroups = await attentionGroupRows(f);
    const page = await f.request('GET', `${attentionUrl}?view=recent&limit=1`);
    expect(page.statusCode).toBe(200);
    const oldCursor = page.json().data.nextCursor as string | null;
    expect(oldCursor).toBeTruthy();
    const desktop = await f.client();
    const mobile = await f.client();
    await clock.set(scenario.deadlineText);

    const archive = await f.request('POST', `/api/v1/code/sessions/${scenario.bSession}/archive`);
    expect(archive.statusCode, archive.body).toBe(200);
    const expectedRevision = (BigInt(scenario.initial.revision) + 1n).toString();
    for (const client of [desktop, mobile]) {
      await vi.waitFor(() => expect(client.frames).toContainEqual(expect.objectContaining({
        type: 'code.attention.changed',
        payload: { revision: expectedRevision, affectedIds: [], refetchAll: true, dataEpoch: expect.any(String), watermark: expect.any(String), watermarkSignature: expect.any(String), watermarkSnapshotAt: expect.any(String), watermarkValidUntil: expect.any(String) },
      })), { timeout: 5000 });
      expect(client.frames.filter(({ type }) => type === 'code.attention.changed')).toEqual([
        expect.objectContaining({ payload: { revision: expectedRevision, affectedIds: [], refetchAll: true, dataEpoch: expect.any(String), watermark: expect.any(String), watermarkSignature: expect.any(String), watermarkSnapshotAt: expect.any(String), watermarkValidUntil: expect.any(String) } }),
      ]);
    }
    const metaAfter = await attentionMetaRow(f);
    expect(metaAfter).toMatchObject({
      source_revision: expectedRevision, generation: scenario.meta.generation, dirty: false,
      recent_unread_count: '0', valid_until_text: null,
    });
    expect(await attentionGroupRows(f)).toEqual([]);
    const [aAfter, bAfter] = await attentionEventStates(f, [scenario.aEvent, scenario.bEvent]);
    expect(aAfter).toMatchObject({ settled_reason: 'expired' });
    expect(bAfter).toMatchObject({ settled_reason: 'archived' });
    expect(aAfter!.settled_at_text).not.toBeNull();
    expect(bAfter!.settled_at_text).not.toBeNull();
    expect(aAfter!.xmin).toBe(bAfter!.xmin);
    const [state] = await f.db.query<{ revision: string }>(
      'SELECT revision::text AS revision FROM code_attention_owner_state WHERE owner_user_id = $1', [f.ownerId]
    );
    expect(state!.revision).toBe(expectedRevision);

    const stale = await f.request('GET',
      `${attentionUrl}?view=recent&limit=1&cursor=${encodeURIComponent(oldCursor!)}`);
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error.code).toBe('ATTENTION_CURSOR_STALE');
    const after = await f.snapshot('?limit=10');
    expect(after).toEqual({
      revision: expectedRevision, quiet: false,
      counts: { unreadCount: 0, pendingCount: 0, ignoredPendingCount: 0 },
      pending: [], recent: [], ignored: [], nextCursor: null,
      dataEpoch: expect.any(String), permissionGeneration: expect.any(String),
      watermark: expect.stringMatching(/^(0|[1-9]\d{0,18})$/), watermarkSignature: expect.any(String),
      watermarkSnapshotAt: expect.any(String), watermarkValidUntil: expect.any(String),
    });
    expect(JSON.stringify(after)).not.toContain('expiredPartitionKeys');
    expect(archive.body).not.toContain('expiredPartitionKeys');
    const metaAfterRead = await attentionMetaRow(f);
    expect(metaAfterRead).toEqual(metaAfter);
    const [xminAfterRead] = await f.db.query<{ xmin: string }>(
      'SELECT xmin::text AS xmin FROM code_attention_group_cache_meta WHERE owner_user_id = $1', [f.ownerId]
    );
    expect(xminAfterRead!.xmin).toBe(metaAfter.xmin);
    console.log('[S15][STATE2]', JSON.stringify({
      initialRevision: scenario.initial.revision, finalRevision: after.revision,
      beforeGroups: beforeGroups.map(({ id, xmin }) => [id, xmin]),
      afterGroups: [], aReason: aAfter!.settled_reason, bReason: bAfter!.settled_reason,
      sameTransactionXmin: aAfter!.xmin, validUntil: metaAfter.valid_until_text,
      counts: after.counts, oldCursorStatus: stale.statusCode,
    }));
  }, { clockIso: s15BaseIso() });
}, 60_000);

type LockWaiter = {
  pid: number; state: string; wait_event_type: string | null; wait_event: string | null; query: string;
};

async function lockWaiters(holder: pg.Client): Promise<LockWaiter[]> {
  const result = await holder.query<LockWaiter>(
    `SELECT DISTINCT a.pid, a.state, a.wait_event_type, a.wait_event, a.query
       FROM pg_stat_activity a JOIN pg_locks l ON l.pid = a.pid AND NOT l.granted
      WHERE a.datname = current_database() AND a.pid <> pg_backend_pid()`
  );
  return result.rows;
}

async function waitForLockWaiterCount(holder: pg.Client, count: number) {
  const deadline = Date.now() + 8000;
  let waiters: LockWaiter[] = [];
  while (Date.now() < deadline) {
    waiters = await lockWaiters(holder);
    if (waiters.length >= count) return waiters;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`expected ${count} lock waiters, observed ${JSON.stringify(waiters)}`);
}

it.runIf(Boolean(process.env.NBOT_DISPATCH_TEST_POSTGRES_URL))(
  'S15 初态三：真实 PostgreSQL 屏障交换先到顺序均观察到锁等待、无死锁、旧游标 409 与无幽灵组',
  async () => {
    // 顺序一：归档 B 先拿来源锁并结清 A，停在账号版本锁前；HTTP 到期读取随后等待。
    await withAttentionFixture(async (f) => {
      const clock = requireAttentionClock(f);
      const scenario = await setupS15ExpiringPair(f);
      const page = await f.request('GET', `${attentionUrl}?view=recent&limit=1`);
      const oldCursor = page.json().data.nextCursor as string;
      expect(oldCursor).toBeTruthy();
      await clock.set(scenario.deadlineText);
      const holder = new pg.Client({ connectionString: f.databaseUrl });
      await holder.connect();
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT owner_user_id FROM code_attention_owner_state WHERE owner_user_id = $1 FOR UPDATE', [f.ownerId]);
        const archivePromise = f.request('POST', `/api/v1/code/sessions/${scenario.bSession}/archive`);
        let waiters = await waitForLockWaiterCount(holder, 1);
        const readPromise = f.request('GET', `${attentionUrl}?limit=10`);
        waiters = await waitForLockWaiterCount(holder, 2);
        expect(waiters.every(({ wait_event_type }) => wait_event_type === 'Lock')).toBe(true);
        const timeline = waiters.map(({ wait_event_type, wait_event, state }) => ({ wait_event_type, wait_event, state }));
        await holder.query('COMMIT');
        const [archive, read] = await Promise.all([archivePromise, readPromise]);
        expect(archive.statusCode, archive.body).toBe(200);
        expect(read.statusCode, read.body).toBe(200);
        const expectedRevision = (BigInt(scenario.initial.revision) + 1n).toString();
        expect(read.json().data.revision).toBe(expectedRevision);
        expect(read.json().data.counts).toEqual({ unreadCount: 0, pendingCount: 0, ignoredPendingCount: 0 });
        expect(read.json().data.recent).toEqual([]);
        expect(await attentionGroupRows(f)).toEqual([]);
        const metaAfter = await attentionMetaRow(f);
        expect(metaAfter).toMatchObject({
          source_revision: expectedRevision, generation: scenario.meta.generation, dirty: false,
          recent_unread_count: '0', valid_until_text: null,
        });
        const [aAfter, bAfter] = await attentionEventStates(f, [scenario.aEvent, scenario.bEvent]);
        expect(aAfter).toMatchObject({ settled_reason: 'expired' });
        expect(bAfter).toMatchObject({ settled_reason: 'archived' });
        expect(aAfter!.xmin).toBe(bAfter!.xmin);
        const stale = await f.request('GET',
          `${attentionUrl}?view=recent&limit=1&cursor=${encodeURIComponent(oldCursor)}`);
        expect(stale.statusCode).toBe(409);
        expect(stale.json().error.code).toBe('ATTENTION_CURSOR_STALE');
        console.log('[S15][OVERLAP]', JSON.stringify({
          order: 'archive-first', observedWaiters: waiters.length, timeline,
          archiveStatus: archive.statusCode, readStatus: read.statusCode,
          readRevision: read.json().data.revision, metaRevision: metaAfter.source_revision,
          validUntil: metaAfter.valid_until_text, oldCursorStatus: stale.statusCode,
          sameTransactionXmin: aAfter!.xmin,
        }));
      } finally {
        await holder.query('ROLLBACK').catch(() => undefined);
        await holder.end();
      }
    }, { clockIso: s15BaseIso() });

    // 顺序二：HTTP 到期入口先锁到期来源并停在投影写入前；归档 B 随后等待同一来源行锁。
    await withAttentionFixture(async (f) => {
      const clock = requireAttentionClock(f);
      const scenario = await setupS15ExpiringPair(f);
      const page = await f.request('GET', `${attentionUrl}?view=recent&limit=1`);
      const oldCursor = page.json().data.nextCursor as string;
      await clock.set(scenario.deadlineText);
      const holder = new pg.Client({ connectionString: f.databaseUrl });
      await holder.connect();
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT owner_user_id FROM code_attention_group_cache_meta WHERE owner_user_id = $1 FOR UPDATE', [f.ownerId]);
        const readPromise = f.request('GET', `${attentionUrl}?limit=10`);
        let waiters = await waitForLockWaiterCount(holder, 1);
        const archivePromise = f.request('POST', `/api/v1/code/sessions/${scenario.bSession}/archive`);
        waiters = await waitForLockWaiterCount(holder, 2);
        expect(waiters.every(({ wait_event_type }) => wait_event_type === 'Lock')).toBe(true);
        const timeline = waiters.map(({ wait_event_type, wait_event, state }) => ({ wait_event_type, wait_event, state }));
        await holder.query('COMMIT');
        const [read, archive] = await Promise.all([readPromise, archivePromise]);
        expect(read.statusCode, read.body).toBe(200);
        expect(archive.statusCode, archive.body).toBe(200);
        const afterExpiryRevision = (BigInt(scenario.initial.revision) + 1n).toString();
        const finalRevision = (BigInt(scenario.initial.revision) + 2n).toString();
        const readData = read.json().data;
        expect([afterExpiryRevision, finalRevision]).toContain(readData.revision);
        if (readData.revision === afterExpiryRevision) {
          expect(readData.recent.map(({ id }: { id: string }) => id)).toEqual([scenario.bEvent]);
          expect(readData.counts.unreadCount).toBe(1);
        } else {
          expect(readData.recent).toEqual([]);
          expect(readData.counts.unreadCount).toBe(0);
        }
        const final = await f.snapshot('?limit=10');
        expect(final.revision).toBe(finalRevision);
        expect(final.counts).toEqual({ unreadCount: 0, pendingCount: 0, ignoredPendingCount: 0 });
        expect(final.recent).toEqual([]);
        expect(await attentionGroupRows(f)).toEqual([]);
        const metaAfter = await attentionMetaRow(f);
        expect(metaAfter).toMatchObject({
          source_revision: finalRevision, generation: scenario.meta.generation, dirty: false,
          recent_unread_count: '0', valid_until_text: null,
        });
        const [aAfter, bAfter] = await attentionEventStates(f, [scenario.aEvent, scenario.bEvent]);
        expect(aAfter).toMatchObject({ settled_reason: 'expired' });
        expect(bAfter).toMatchObject({ settled_reason: 'archived' });
        expect(aAfter!.xmin).not.toBe(bAfter!.xmin);
        const stale = await f.request('GET',
          `${attentionUrl}?view=recent&limit=1&cursor=${encodeURIComponent(oldCursor)}`);
        expect(stale.statusCode).toBe(409);
        expect(stale.json().error.code).toBe('ATTENTION_CURSOR_STALE');
        console.log('[S15][OVERLAP]', JSON.stringify({
          order: 'http-first', observedWaiters: waiters.length, timeline,
          readStatus: read.statusCode, archiveStatus: archive.statusCode,
          readRevision: readData.revision, finalRevision: final.revision,
          metaRevision: metaAfter.source_revision, validUntil: metaAfter.valid_until_text,
          oldCursorStatus: stale.statusCode,
        }));
      } finally {
        await holder.query('ROLLBACK').catch(() => undefined);
        await holder.end();
      }
    }, { clockIso: s15BaseIso() });
  },
  90_000
);

it('S15 入口：取消归档 B 合并已到期 A，B 旧来源不复活且无关 C 组行保持', async () => {
  await withAttentionFixture(async (f) => {
    const clock = requireAttentionClock(f);
    const times = await s15ClockTimes(f, clock);
    const aSession = await f.session();
    const bSession = await f.session();
    const cSession = await f.session();
    const aEvent = await recordRecentEventAtText(f, aSession, '1', 'failed', times.a_at);
    const bEvent = await recordRecentEventAtText(f, bSession, '1', 'failed', times.b_at);
    const cEvent = await recordRecentEventAtText(f, cSession, '1', 'failed', times.c_at);
    for (const id of [aSession, bSession, cSession]) await settleSessionIdle(f, id);
    const initial = await f.snapshot('?limit=10');
    expect(initial.counts).toEqual({ unreadCount: 3, pendingCount: 0, ignoredPendingCount: 0 });
    const oldCursor = (await f.request('GET', `${attentionUrl}?view=recent&limit=1`)).json().data.nextCursor as string;
    expect(oldCursor).toBeTruthy();
    const archived = await f.request('POST', `/api/v1/code/sessions/${bSession}/archive`);
    expect(archived.statusCode, archived.body).toBe(200);
    const afterArchive = await f.snapshot('?limit=10');
    expect(afterArchive.counts.unreadCount).toBe(2);
    expect(afterArchive.recent.map(({ id }) => id).sort()).toEqual([aEvent, cEvent].sort());
    const cGroupBefore = (await attentionGroupRows(f)).find((row) => row.id === cEvent)!;
    const archiveMeta = await attentionMetaRow(f);
    const owner = await f.client();
    await clock.set(await eventDeadlineText(f, aEvent));
    const unarchived = await f.request('POST', `/api/v1/code/sessions/${bSession}/unarchive`);
    expect(unarchived.statusCode, unarchived.body).toBe(200);
    const expectedRevision = (BigInt(afterArchive.revision) + 1n).toString();
    await vi.waitFor(() => expect(owner.frames).toContainEqual(expect.objectContaining({
      type: 'code.attention.changed', payload: { revision: expectedRevision, affectedIds: [], refetchAll: true, dataEpoch: expect.any(String), watermark: expect.any(String), watermarkSignature: expect.any(String), watermarkSnapshotAt: expect.any(String), watermarkValidUntil: expect.any(String) },
    })), { timeout: 5000 });
    const after = await f.snapshot('?limit=10');
    expect(after.revision).toBe(expectedRevision);
    expect(after.counts).toEqual({ unreadCount: 1, pendingCount: 0, ignoredPendingCount: 0 });
    expect(after.recent.map(({ id }) => id)).toEqual([cEvent]);
    expect(await attentionGroupRows(f)).toEqual([cGroupBefore]);
    const [aAfter, bAfter, cAfter] = await attentionEventStates(f, [aEvent, bEvent, cEvent]);
    expect(aAfter).toMatchObject({ settled_reason: 'expired' });
    expect(bAfter).toMatchObject({ settled_reason: 'archived' });
    expect(cAfter).toMatchObject({ settled_reason: null });
    expect(await attentionMetaRow(f)).toMatchObject({
      source_revision: expectedRevision, generation: archiveMeta.generation, dirty: false,
      recent_unread_count: '1', valid_until_text: await eventDeadlineText(f, cEvent),
    });
    const stale = await f.request('GET',
      `${attentionUrl}?view=recent&limit=1&cursor=${encodeURIComponent(oldCursor)}`);
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error.code).toBe('ATTENTION_CURSOR_STALE');
    console.log('[S15][ENTRY]', JSON.stringify({
      entry: 'unarchive', initialRevision: initial.revision, finalRevision: after.revision,
      aReason: aAfter!.settled_reason, bReason: bAfter!.settled_reason, keptGroupXmin: cGroupBefore.xmin,
      counts: after.counts, oldCursorStatus: stale.statusCode,
    }));
  }, { clockIso: s15BaseIso() });
}, 60_000);

it('S15 入口：永久删除已归档 B 合并已到期 A，无关 C 保持且无幽灵组', async () => {
  await withAttentionFixture(async (f) => {
    const clock = requireAttentionClock(f);
    const times = await s15ClockTimes(f, clock);
    const aSession = await f.session();
    const bSession = await f.session();
    const cSession = await f.session();
    const aEvent = await recordRecentEventAtText(f, aSession, '1', 'failed', times.a_at);
    const bEvent = await recordRecentEventAtText(f, bSession, '1', 'failed', times.b_at);
    const cEvent = await recordRecentEventAtText(f, cSession, '1', 'failed', times.c_at);
    for (const id of [aSession, bSession, cSession]) await settleSessionIdle(f, id);
    await f.snapshot('?limit=10');
    const oldCursor = (await f.request('GET', `${attentionUrl}?view=recent&limit=1`)).json().data.nextCursor as string;
    expect((await f.request('POST', `/api/v1/code/sessions/${bSession}/archive`)).statusCode).toBe(200);
    const afterArchive = await f.snapshot('?limit=10');
    const archiveMeta = await attentionMetaRow(f);
    const cGroupBefore = (await attentionGroupRows(f)).find((row) => row.id === cEvent)!;
    const owner = await f.client();
    await clock.set(await eventDeadlineText(f, aEvent));
    const deleted = await f.request('DELETE', `/api/v1/code/sessions/${bSession}`);
    expect(deleted.statusCode, deleted.body).toBe(200);
    const expectedRevision = (BigInt(afterArchive.revision) + 1n).toString();
    await vi.waitFor(() => expect(owner.frames).toContainEqual(expect.objectContaining({
      type: 'code.attention.changed', payload: { revision: expectedRevision, affectedIds: [], refetchAll: true, dataEpoch: expect.any(String), watermark: expect.any(String), watermarkSignature: expect.any(String), watermarkSnapshotAt: expect.any(String), watermarkValidUntil: expect.any(String) },
    })), { timeout: 5000 });
    const after = await f.snapshot('?limit=10');
    expect(after.revision).toBe(expectedRevision);
    expect(after.counts).toEqual({ unreadCount: 1, pendingCount: 0, ignoredPendingCount: 0 });
    expect(after.recent.map(({ id }) => id)).toEqual([cEvent]);
    expect(await attentionGroupRows(f)).toEqual([cGroupBefore]);
    const events = await attentionEventStates(f, [aEvent, bEvent, cEvent]);
    expect(events.find(({ id }) => id === aEvent)).toMatchObject({ settled_reason: 'expired' });
    expect(events.find(({ id }) => id === bEvent)).toBeUndefined();
    expect(events.find(({ id }) => id === cEvent)).toMatchObject({ settled_reason: null });
    expect(await f.db.query('SELECT id FROM code_sessions WHERE id = $1', [bSession])).toEqual([]);
    expect(await attentionMetaRow(f)).toMatchObject({
      source_revision: expectedRevision, generation: archiveMeta.generation, dirty: false,
      recent_unread_count: '1', valid_until_text: await eventDeadlineText(f, cEvent),
    });
    const stale = await f.request('GET',
      `${attentionUrl}?view=recent&limit=1&cursor=${encodeURIComponent(oldCursor)}`);
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error.code).toBe('ATTENTION_CURSOR_STALE');
    console.log('[S15][ENTRY]', JSON.stringify({
      entry: 'delete', initialRevision: afterArchive.revision, finalRevision: after.revision,
      aReason: 'expired', bRemoved: true, keptGroupXmin: cGroupBefore.xmin, counts: after.counts,
      oldCursorStatus: stale.statusCode,
    }));
  }, { clockIso: s15BaseIso() });
}, 60_000);

it('S15 入口：撤销另一项目权限合并已到期 A，被撤项目来源移除而无关 C 保持', async () => {
  await withAttentionFixture(async (f) => {
    const clock = requireAttentionClock(f);
    const times = await s15ClockTimes(f, clock);
    const project2Path = path.join(f.home, 's15-project-2');
    await mkdir(project2Path);
    const project2Response = await f.request('POST', '/api/v1/code/projects', {
      name: 'S15 revoke project', absPath: project2Path,
    });
    expect(project2Response.statusCode, project2Response.body).toBe(201);
    const project2Id = project2Response.json().data.id as string;
    const sessionIn = async (projectId: string) => {
      const response = await f.request('POST', '/api/v1/code/sessions', {
        projectId, agentId: 'codex', permissionMode: 'approval', runtimeKind: 'acp',
      });
      expect(response.statusCode, response.body).toBe(201);
      return response.json().data.id as string;
    };
    const aSession = await f.session();
    const cSession = await f.session();
    const bSession = await sessionIn(project2Id);
    const aEvent = await recordRecentEventAtText(f, aSession, '1', 'failed', times.a_at);
    const bEvent = await recordRecentEventAtText(f, bSession, '1', 'failed', times.b_at);
    const cEvent = await recordRecentEventAtText(f, cSession, '1', 'failed', times.c_at);
    for (const id of [aSession, bSession, cSession]) await settleSessionIdle(f, id);
    await f.snapshot('?limit=10');
    const oldCursor = (await f.request('GET', `${attentionUrl}?view=recent&limit=1`)).json().data.nextCursor as string;
    expect(oldCursor).toBeTruthy();
    const cGroupBefore = (await attentionGroupRows(f)).find((row) => row.id === cEvent)!;
    const initialMeta = await attentionMetaRow(f);
    const owner = await f.client();
    await clock.set(await eventDeadlineText(f, aEvent));
    const revoked = await f.request('DELETE', `/api/v1/code/projects/${project2Id}`);
    expect(revoked.statusCode, revoked.body).toBe(200);
    const expectedRevision = (BigInt(initialMeta.source_revision) + 1n).toString();
    await vi.waitFor(() => expect(owner.frames).toContainEqual(expect.objectContaining({
      type: 'code.attention.changed', payload: { revision: expectedRevision, affectedIds: [], refetchAll: true, dataEpoch: expect.any(String), watermark: expect.any(String), watermarkSignature: expect.any(String), watermarkSnapshotAt: expect.any(String), watermarkValidUntil: expect.any(String) },
    })), { timeout: 5000 });
    const after = await f.snapshot('?limit=10');
    expect(after.revision).toBe(expectedRevision);
    expect(after.counts).toEqual({ unreadCount: 1, pendingCount: 0, ignoredPendingCount: 0 });
    expect(after.recent.map(({ id }) => id)).toEqual([cEvent]);
    expect(await attentionGroupRows(f)).toEqual([cGroupBefore]);
    const events = await attentionEventStates(f, [aEvent, bEvent, cEvent]);
    expect(events.find(({ id }) => id === aEvent)).toMatchObject({ settled_reason: 'expired' });
    expect(events.find(({ id }) => id === bEvent)).toBeUndefined();
    expect(events.find(({ id }) => id === cEvent)).toMatchObject({ settled_reason: null });
    expect(await f.db.query('SELECT id FROM authorized_projects WHERE id = $1', [project2Id])).toEqual([]);
    expect(await attentionMetaRow(f)).toMatchObject({
      source_revision: expectedRevision, generation: initialMeta.generation, dirty: false,
      recent_unread_count: '1', valid_until_text: await eventDeadlineText(f, cEvent),
    });
    const stale = await f.request('GET',
      `${attentionUrl}?view=recent&limit=1&cursor=${encodeURIComponent(oldCursor)}`);
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error.code).toBe('ATTENTION_CURSOR_STALE');
    console.log('[S15][ENTRY]', JSON.stringify({
      entry: 'project-revoke', initialRevision: initialMeta.source_revision, finalRevision: after.revision,
      aReason: 'expired', bRemoved: true, keptGroupXmin: cGroupBefore.xmin, counts: after.counts,
      oldCursorStatus: stale.statusCode,
    }));
  }, { clockIso: s15BaseIso() });
}, 60_000);

it('S15 入口：恢复成功结清 B 旧异常时同事务合并到期 A，无关 C 保持且帧同版', async () => {
  await withAttentionFixture(async (f) => {
    const clock = requireAttentionClock(f);
    const times = await s15ClockTimes(f, clock);
    const aSession = await f.session();
    const cSession = await f.session();
    const aEvent = await recordRecentEventAtText(f, aSession, '1', 'failed', times.a_at);
    const cEvent = await recordRecentEventAtText(f, cSession, '1', 'failed', times.c_at);
    await settleSessionIdle(f, aSession);
    await settleSessionIdle(f, cSession);
    const bSession = await f.session();
    const bRun = await f.activate(bSession, '1');
    await f.stream({ ...bRun, kind: 'error', content: 'S15 recovery failure' });
    await vi.waitFor(async () => {
      const [row] = await f.db.query<{ terminal_processed_at: Date | string | null }>(
        'SELECT terminal_processed_at FROM code_turn_runs WHERE code_session_id = $1 AND run_id = $2',
        [bSession, bRun.runId]
      );
      expect(row?.terminal_processed_at).toBeTruthy();
      const [event] = await f.db.query<{ id: string }>(
        "SELECT id::text AS id FROM code_attention_events WHERE code_session_id = $1 AND kind = 'failed'", [bSession]
      );
      expect(event).toBeDefined();
    }, { timeout: 5000 });
    const [bEventRow] = await f.db.query<{ id: string }>(
      "SELECT id::text AS id FROM code_attention_events WHERE code_session_id = $1 AND kind = 'failed'", [bSession]
    );
    const bEvent = bEventRow!.id;
    await settleSessionIdle(f, bSession);
    await f.db.query(
      "UPDATE code_sessions SET external_session_ref = 'external-fixture', recovery_status = 'pending' WHERE id = $1",
      [bSession]
    );
    const initial = await f.snapshot('?limit=10');
    expect(initial.counts).toEqual({ unreadCount: 3, pendingCount: 0, ignoredPendingCount: 0 });
    const oldCursor = (await f.request('GET', `${attentionUrl}?view=recent&limit=1`)).json().data.nextCursor as string;
    const cGroupBefore = (await attentionGroupRows(f)).find((row) => row.id === cEvent)!;
    const owner = await f.client();
    await clock.set(await eventDeadlineText(f, aEvent));
    f.rpc.set('code.recovery.resume', () => ({ status: 'recovered' }));
    const recovery = await f.request('POST', `/api/v1/code/sessions/${bSession}/recovery/retry`);
    expect(recovery.statusCode, recovery.body).toBe(200);
    expect(recovery.json().data.status).toBe('recovered');
    const expectedRevision = (BigInt(initial.revision) + 1n).toString();
    await vi.waitFor(() => {
      const frame = owner.frames.find(({ type, payload }) =>
        type === 'code.attention.changed' && payload?.revision === expectedRevision);
      expect(frame).toBeDefined();
      expect(frame?.payload?.refetchAll).toBe(false);
      expect([...((frame?.payload?.affectedIds as string[] | undefined) ?? [])].sort()).toEqual([aEvent, bEvent].sort());
    }, { timeout: 5000 });
    const after = await f.snapshot('?limit=10');
    expect(after.revision).toBe(expectedRevision);
    expect(after.counts).toEqual({ unreadCount: 1, pendingCount: 0, ignoredPendingCount: 0 });
    expect(after.recent.map(({ id }) => id)).toEqual([cEvent]);
    expect(await attentionGroupRows(f)).toEqual([cGroupBefore]);
    const [aAfter, bAfter] = await attentionEventStates(f, [aEvent, bEvent]);
    expect(aAfter).toMatchObject({ settled_reason: 'expired' });
    expect(bAfter).toMatchObject({ settled_reason: 'recovered' });
    expect(aAfter!.xmin).toBe(bAfter!.xmin);
    expect(await attentionMetaRow(f)).toMatchObject({
      source_revision: expectedRevision, dirty: false, recent_unread_count: '1',
      valid_until_text: await eventDeadlineText(f, cEvent),
    });
    const stale = await f.request('GET',
      `${attentionUrl}?view=recent&limit=1&cursor=${encodeURIComponent(oldCursor)}`);
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error.code).toBe('ATTENTION_CURSOR_STALE');
    console.log('[S15][ENTRY]', JSON.stringify({
      entry: 'recovery-success', initialRevision: initial.revision, finalRevision: after.revision,
      aReason: aAfter!.settled_reason, bReason: bAfter!.settled_reason, sameTransactionXmin: aAfter!.xmin,
      keptGroupXmin: cGroupBefore.xmin, counts: after.counts, oldCursorStatus: stale.statusCode,
    }));
  }, { clockIso: s15BaseIso() });
}, 60_000);

it('S15 入口：任务成功结清 B 待办时同事务合并到期 A，无关 C 保持且帧同版', async () => {
  await withAttentionFixture(async (f) => {
    const clock = requireAttentionClock(f);
    const times = await s15ClockTimes(f, clock);
    const aSession = await f.session();
    const cSession = await f.session();
    const aEvent = await recordRecentEventAtText(f, aSession, '1', 'failed', times.a_at);
    const cEvent = await recordRecentEventAtText(f, cSession, '1', 'failed', times.c_at);
    await settleSessionIdle(f, aSession);
    await settleSessionIdle(f, cSession);
    const parentSession = await f.session();
    const bSession = await f.session();
    await f.db.query('UPDATE code_sessions SET parent_session_id = $1, root_session_id = $1, depth = 1 WHERE id = $2',
      [parentSession, bSession]);
    const bRun = await f.activate(bSession, '1');
    f.send('code.approval.requested', {
      ...bRun, workerReqId: randomUUID(), actionType: 'terminal_exec', commandText: 'S15 synthetic task success approval',
    });
    await vi.waitFor(async () => {
      const [event] = await f.db.query<{ id: string }>(
        "SELECT id::text AS id FROM code_attention_events WHERE code_session_id = $1 AND kind = 'approval'", [bSession]
      );
      expect(event).toBeDefined();
      expect((await f.snapshot()).counts.pendingCount).toBe(1);
    }, { timeout: 5000 });
    const [approvalEventRow] = await f.db.query<{ id: string }>(
      "SELECT id::text AS id FROM code_attention_events WHERE code_session_id = $1 AND kind = 'approval'", [bSession]
    );
    const approvalEvent = approvalEventRow!.id;
    const initial = await f.snapshot('?limit=10');
    expect(initial.counts).toEqual({ unreadCount: 3, pendingCount: 1, ignoredPendingCount: 0 });
    const oldCursor = (await f.request('GET', `${attentionUrl}?view=recent&limit=1`)).json().data.nextCursor as string;
    const cGroupBefore = (await attentionGroupRows(f)).find((row) => row.id === cEvent)!;
    const owner = await f.client();
    await clock.set(await eventDeadlineText(f, aEvent));
    await f.stream({ ...bRun, kind: 'done', content: 'S15 synthetic done' });
    await vi.waitFor(async () => {
      const [row] = await f.db.query<{ terminal_processed_at: Date | string | null }>(
        'SELECT terminal_processed_at FROM code_turn_runs WHERE code_session_id = $1 AND run_id = $2',
        [bSession, bRun.runId]
      );
      expect(row?.terminal_processed_at).toBeTruthy();
      const [event] = await f.db.query<{ settled_at: Date | string | null }>(
        'SELECT settled_at FROM code_attention_events WHERE id = $1', [approvalEvent]
      );
      expect(event?.settled_at).not.toBeNull();
    }, { timeout: 5000 });
    const expectedRevision = (BigInt(initial.revision) + 1n).toString();
    await vi.waitFor(() => {
      const frame = owner.frames.find(({ type, payload }) =>
        type === 'code.attention.changed' && payload?.revision === expectedRevision);
      expect(frame).toBeDefined();
      expect(frame?.payload?.refetchAll).toBe(false);
      expect([...((frame?.payload?.affectedIds as string[] | undefined) ?? [])].sort()).toEqual([aEvent, approvalEvent].sort());
    }, { timeout: 5000 });
    expect(await attentionMetaRow(f)).toMatchObject({
      source_revision: expectedRevision, dirty: false, recent_unread_count: '1',
      valid_until_text: await eventDeadlineText(f, cEvent),
    });
    expect(await attentionGroupRows(f)).toEqual([cGroupBefore]);
    const [aAfter, approvalAfter] = await attentionEventStates(f, [aEvent, approvalEvent]);
    expect(aAfter).toMatchObject({ settled_reason: 'expired' });
    expect(approvalAfter!.settled_at_text).not.toBeNull();
    expect(aAfter!.xmin).toBe(approvalAfter!.xmin);
    const after = await f.snapshot('?limit=10');
    expect(after.revision).toBe(expectedRevision);
    expect(after.counts).toEqual({ unreadCount: 1, pendingCount: 0, ignoredPendingCount: 0 });
    expect(after.recent.map(({ id }) => id)).toEqual([cEvent]);
    expect(after.pending).toEqual([]);
    const stale = await f.request('GET',
      `${attentionUrl}?view=recent&limit=1&cursor=${encodeURIComponent(oldCursor)}`);
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error.code).toBe('ATTENTION_CURSOR_STALE');
    console.log('[S15][ENTRY]', JSON.stringify({
      entry: 'task-success', initialRevision: initial.revision, finalRevision: after.revision,
      aReason: aAfter!.settled_reason, approvalSettled: true, sameTransactionXmin: aAfter!.xmin,
      keptGroupXmin: cGroupBefore.xmin, counts: after.counts, oldCursorStatus: stale.statusCode,
    }));
  }, { clockIso: s15BaseIso() });
}, 60_000);

it('S15 入口：审批决议结清 B 时同事务合并到期 A，待办与未读按来源身份核对且帧同版', async () => {
  await withAttentionFixture(async (f) => {
    const clock = requireAttentionClock(f);
    const times = await s15ClockTimes(f, clock);
    const aSession = await f.session();
    const cSession = await f.session();
    const aEvent = await recordRecentEventAtText(f, aSession, '1', 'failed', times.a_at);
    const cEvent = await recordRecentEventAtText(f, cSession, '1', 'failed', times.c_at);
    await settleSessionIdle(f, aSession);
    await settleSessionIdle(f, cSession);
    const bSession = await f.session();
    const bTarget = await f.activate(bSession, '1');
    f.send('code.approval.requested', {
      ...bTarget, workerReqId: randomUUID(), actionType: 'terminal_exec', commandText: 'S15 synthetic approval decision',
    });
    await vi.waitFor(async () => {
      const [event] = await f.db.query<{ id: string }>(
        "SELECT id::text AS id FROM code_attention_events WHERE code_session_id = $1 AND kind = 'approval'", [bSession]
      );
      expect(event).toBeDefined();
      expect((await f.snapshot()).counts.pendingCount).toBe(1);
    }, { timeout: 5000 });
    const [approvalRow] = await f.db.query<{ id: string; source_id: string }>(
      "SELECT id::text AS id, source_id::text AS source_id FROM code_attention_events WHERE code_session_id = $1 AND kind = 'approval'",
      [bSession]
    );
    const approvalEvent = approvalRow!.id;
    const initial = await f.snapshot('?limit=10');
    expect(initial.counts).toEqual({ unreadCount: 3, pendingCount: 1, ignoredPendingCount: 0 });
    const oldCursor = (await f.request('GET', `${attentionUrl}?view=recent&limit=1`)).json().data.nextCursor as string;
    const cGroupBefore = (await attentionGroupRows(f)).find((row) => row.id === cEvent)!;
    const owner = await f.client();
    await clock.set(await eventDeadlineText(f, aEvent));
    const decision = await f.request('POST', `/api/v1/code/approvals/${approvalRow!.source_id}/decision`, { decision: 'approve' });
    expect(decision.statusCode, decision.body).toBe(200);
    const expectedRevision = (BigInt(initial.revision) + 1n).toString();
    await vi.waitFor(() => {
      const frame = owner.frames.find(({ type, payload }) =>
        type === 'code.attention.changed' && payload?.revision === expectedRevision);
      expect(frame).toBeDefined();
      expect(frame?.payload?.refetchAll).toBe(false);
      expect([...((frame?.payload?.affectedIds as string[] | undefined) ?? [])].sort()).toEqual([aEvent, approvalEvent].sort());
    }, { timeout: 5000 });
    const after = await f.snapshot('?limit=10');
    expect(after.revision).toBe(expectedRevision);
    expect(after.counts).toEqual({ unreadCount: 1, pendingCount: 0, ignoredPendingCount: 0 });
    expect(after.recent.map(({ id }) => id)).toEqual([cEvent]);
    expect(after.pending).toEqual([]);
    expect(await attentionGroupRows(f)).toEqual([cGroupBefore]);
    const [aAfter, approvalAfter] = await attentionEventStates(f, [aEvent, approvalEvent]);
    expect(aAfter).toMatchObject({ settled_reason: 'expired' });
    expect(approvalAfter).toMatchObject({ settled_reason: 'source_resolved' });
    expect(aAfter!.xmin).toBe(approvalAfter!.xmin);
    expect(await attentionMetaRow(f)).toMatchObject({
      source_revision: expectedRevision, dirty: false, recent_unread_count: '1',
      valid_until_text: await eventDeadlineText(f, cEvent),
    });
    const stale = await f.request('GET',
      `${attentionUrl}?view=recent&limit=1&cursor=${encodeURIComponent(oldCursor)}`);
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error.code).toBe('ATTENTION_CURSOR_STALE');
    console.log('[S15][ENTRY]', JSON.stringify({
      entry: 'approval-decision', initialRevision: initial.revision, finalRevision: after.revision,
      aReason: aAfter!.settled_reason, approvalReason: approvalAfter!.settled_reason,
      sameTransactionXmin: aAfter!.xmin, keptGroupXmin: cGroupBefore.xmin, counts: after.counts,
      oldCursorStatus: stale.statusCode,
    }));
  }, { clockIso: s15BaseIso() });
}, 60_000);

it('S15 回滚与权限边界：家人拒绝与过期项 409 均零版本/零帧/零读态改动，随后重取才结清', async () => {
  await withAttentionFixture(async (f) => {
    const clock = requireAttentionClock(f);
    const times = await s15ClockTimes(f, clock);
    const aSession = await f.session();
    const aEvent = await recordRecentEventAtText(f, aSession, '1', 'failed', times.a_at);
    await settleSessionIdle(f, aSession);
    const initial = await f.snapshot('?limit=10');
    expect(initial.counts).toEqual({ unreadCount: 1, pendingCount: 0, ignoredPendingCount: 0 });
    const metaBefore = await attentionMetaRow(f);
    const groupBefore = await attentionGroupRows(f);
    const owner = await f.client();
    const family = await f.client(f.familyToken);
    await clock.set(await eventDeadlineText(f, aEvent));
    for (const [method, url, payload] of [
      ['GET', attentionUrl, undefined],
      ['GET', `${attentionUrl}/counts`, undefined],
      ['GET', `${attentionUrl}/groups/${aEvent}?revision=${initial.revision}`, undefined],
      ['PATCH', `${attentionUrl}/events/${aEvent}/read`, undefined],
      ['PATCH', `${attentionUrl}/events`, { action: 'ignore', ids: [aEvent] }],
      ['PATCH', `${attentionUrl}/preferences`, { quiet: true }],
    ] as const) {
      const response = await f.request(method, url, payload, f.familyToken);
      expect(response.statusCode).toBe(403);
      expect(response.json().error.code).toBe('FORBIDDEN');
      expect(response.body).not.toContain(aEvent);
    }
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(family.frames.filter(({ type }) => type.startsWith('code.attention.'))).toEqual([]);
    expect(owner.frames.filter(({ type }) => type === 'code.attention.changed')).toEqual([]);
    expect(await attentionMetaRow(f)).toEqual(metaBefore);
    expect(await attentionGroupRows(f)).toEqual(groupBefore);
    expect((await attentionEventStates(f, [aEvent]))[0]).toMatchObject({ settled_reason: null, read_at_text: null });
    expect((await f.db.query<{ revision: string }>(
      'SELECT revision::text AS revision FROM code_attention_owner_state WHERE owner_user_id = $1', [f.ownerId]
    ))[0]!.revision).toBe(initial.revision);

    const rejected = await f.request('PATCH', `${attentionUrl}/events/${aEvent}/read`);
    expect(rejected.statusCode).toBe(409);
    expect(rejected.json().error.code).toBe('ALREADY_RESOLVED');
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(owner.frames.filter(({ type }) => type === 'code.attention.changed')).toEqual([]);
    expect(await attentionMetaRow(f)).toEqual(metaBefore);
    expect(await attentionGroupRows(f)).toEqual(groupBefore);
    expect((await attentionEventStates(f, [aEvent]))[0]).toMatchObject({ settled_reason: null, read_at_text: null });
    expect((await f.db.query<{ revision: string }>(
      'SELECT revision::text AS revision FROM code_attention_owner_state WHERE owner_user_id = $1', [f.ownerId]
    ))[0]!.revision).toBe(initial.revision);

    const after = await f.snapshot('?limit=10');
    const expectedRevision = (BigInt(initial.revision) + 1n).toString();
    expect(after.revision).toBe(expectedRevision);
    expect(after.counts).toEqual({ unreadCount: 0, pendingCount: 0, ignoredPendingCount: 0 });
    expect(after.recent).toEqual([]);
    await vi.waitFor(() => expect(owner.frames).toContainEqual(expect.objectContaining({
      type: 'code.attention.changed', payload: { revision: expectedRevision, affectedIds: [], refetchAll: true, dataEpoch: expect.any(String), watermark: expect.any(String), watermarkSignature: expect.any(String), watermarkSnapshotAt: expect.any(String), watermarkValidUntil: expect.any(String) },
    })), { timeout: 5000 });
    expect((await attentionEventStates(f, [aEvent]))[0]).toMatchObject({ settled_reason: 'expired' });
    expect(await attentionGroupRows(f)).toEqual([]);
    console.log('[S15][ROLLBACK]', JSON.stringify({
      initialRevision: initial.revision, familyStatus: 403, rejectedStatus: 409,
      finalRevision: after.revision, finalReason: 'expired', counts: after.counts,
    }));
  }, { clockIso: s15BaseIso() });
}, 60_000);

// ---------- S15 第 2 次定向回修：混合到期分区截断不漏、安全回退与正常入口 ----------

function s15SessionUuid(index: number): string {
  return `00000000-0000-0000-0000-${index.toString(16).padStart(12, '0')}`;
}

type S15SeedEvent = {
  sessionId: string;
  eventId: string;
  sourceKey: string;
  occurredAt: string;
  ignoredAt?: string | null;
};

/** 以真实权威表批量夹具建立到期矩阵；业务动作仍全部经真实 HTTP/Worker/WS 入口。 */
async function seedS15RecentEvents(f: AttentionFixture, seeds: S15SeedEvent[]) {
  const sessionIds = [...new Set(seeds.map((seed) => seed.sessionId))].sort();
  await f.db.query(
    `INSERT INTO code_sessions (id, project_id, agent_id, title, status)
     SELECT t.id, $2::uuid, 'codex', 's15-' || t.id::text, 'failed'
     FROM unnest($1::uuid[]) AS t(id)`,
    [sessionIds, f.projectId]
  );
  await f.db.query(
    `INSERT INTO code_attention_events
       (id, owner_user_id, code_session_id, kind, source_key, occurred_at, ignored_at)
     SELECT t.event_id, $2::uuid, t.session_id, 'failed', t.source_key, t.occurred_at, t.ignored_at
     FROM unnest($1::uuid[], $3::uuid[], $4::text[], $5::timestamptz[], $6::timestamptz[])
       AS t(event_id, session_id, source_key, occurred_at, ignored_at)`,
    [seeds.map((seed) => seed.eventId), f.ownerId, seeds.map((seed) => seed.sessionId),
      seeds.map((seed) => seed.sourceKey), seeds.map((seed) => seed.occurredAt),
      seeds.map((seed) => seed.ignoredAt ?? null)]
  );
}

/** 业务路径夹具时点：初始均未到期；推进到 advance_at 后 early/late 到期而 B/C 仍有效。 */
async function s15BusinessTimes(f: AttentionFixture, clock: AttentionTestClock) {
  const base = await clock.read();
  const [row] = await f.db.query<{
    early_at: string; late_at: string; advance_at: string; b_at: string; c_at: string;
  }>(
    `SELECT ($1::timestamptz - INTERVAL '168 hours' + INTERVAL '2 minutes')::text AS early_at,
        ($1::timestamptz - INTERVAL '168 hours' + INTERVAL '20 minutes')::text AS late_at,
        ($1::timestamptz + INTERVAL '25 minutes')::text AS advance_at,
        ($1::timestamptz - INTERVAL '60 seconds')::text AS b_at,
        ($1::timestamptz - INTERVAL '30 seconds')::text AS c_at`,
    [base]
  );
  return { base, ...row! };
}

/** 未到期无关待办：真实 Worker 审批协议落库，只计待办与待办未读，不进入近期分组。 */
async function seedS15PendingApproval(f: AttentionFixture) {
  const sessionId = await f.session();
  const target = await f.activate(sessionId, '1');
  f.send('code.approval.requested', {
    ...target, workerReqId: randomUUID(), actionType: 'terminal_exec', commandText: 'S15 synthetic pending approval',
  });
  let row: { id: string; source_id: string } | undefined;
  await vi.waitFor(async () => {
    [row] = await f.db.query<{ id: string; source_id: string }>(
      `SELECT id::text AS id, source_id::text AS source_id FROM code_attention_events
       WHERE code_session_id = $1 AND kind = 'approval'`, [sessionId]
    );
    expect(row).toBeDefined();
  }, { timeout: 5000 });
  return { sessionId, eventId: row!.id, sourceId: row!.source_id };
}

it('S15/M2-BIZ-11 到期结清矩阵：200/201/202、混合、全忽略、末条唯一可见与同分区多来源截断不漏且越界回退', async () => {
  await withAttentionFixture(async (f) => {
    const occurred = '2026-12-10T00:00:00.000000Z';
    const now = '2026-12-17T00:00:00.000000Z';
    const reset = async () => {
      await f.db.query('DELETE FROM code_attention_events WHERE owner_user_id = $1', [f.ownerId]);
      await f.db.query('DELETE FROM code_sessions WHERE project_id = $1', [f.projectId]);
    };
    const run = async (name: string, total: number, ignoredIndexes: number[]) => {
      await reset();
      const ignored = new Set(ignoredIndexes);
      const seeds: S15SeedEvent[] = [];
      for (let index = 1; index <= total; index += 1) {
        const id = s15SessionUuid(index);
        seeds.push({
          sessionId: id, eventId: id, sourceKey: `s15-matrix:${index}`,
          occurredAt: occurred, ignoredAt: ignored.has(index) ? now : null,
        });
      }
      await seedS15RecentEvents(f, seeds);
      const result = await f.db.withTransaction((tx) => settleExpiredRecentEventsTx(tx, f.ownerId, now));
      const [dbState] = await f.db.query<{ settled: number; uncleared: number; rows: number }>(
        `SELECT COUNT(*) FILTER (WHERE settled_reason = 'expired')::int AS settled,
            COUNT(*) FILTER (WHERE settled_at IS NULL)::int AS uncleared,
            COUNT(*)::int AS rows
         FROM code_attention_events WHERE owner_user_id = $1`, [f.ownerId]
      );
      const spanKeys = new Set(result.spans.map((span) => `${span.sessionId}:${span.kind}`));
      const lastId = s15SessionUuid(total);
      console.log('[S15][MATRIX-DIRECT]', JSON.stringify({
        name, total, ignored: ignored.size, settledCount: result.settledCount,
        keys: result.expiredPartitionKeys.length, spans: result.spans.length, overflow: result.overflow,
        lastInSpan: spanKeys.has(`${lastId}:failed`),
        lastInKeys: result.expiredPartitionKeys.includes(`${lastId}:failed`),
        dbSettled: dbState!.settled, uncleared: dbState!.uncleared,
      }));
      expect(dbState).toEqual({ settled: total, uncleared: 0, rows: total });
      return { result, spanKeys, lastId };
    };

    const c200 = await run('200-all-visible', 200, []);
    expect(c200.result).toMatchObject({ settledCount: 200, overflow: false });
    expect(c200.result.expiredPartitionKeys).toHaveLength(200);
    expect(c200.result.spans).toHaveLength(200);
    expect(c200.spanKeys.has(`${c200.lastId}:failed`)).toBe(true);

    const c201 = await run('201-all-visible', 201, []);
    expect(c201.result).toMatchObject({ settledCount: 201, overflow: true, spans: [] });
    expect(c201.result.expiredPartitionKeys).toHaveLength(201);

    const c202 = await run('202-all-visible', 202, []);
    expect(c202.result).toMatchObject({ settledCount: 202, overflow: true, spans: [] });
    expect(c202.result.expiredPartitionKeys).toHaveLength(201);

    const c202FirstIgnored = await run('202-first-ignored', 202, [1]);
    expect(c202FirstIgnored.result).toMatchObject({ settledCount: 202, overflow: true, spans: [] });
    expect(c202FirstIgnored.result.expiredPartitionKeys).toHaveLength(201);
    expect(c202FirstIgnored.result.expiredPartitionKeys).toContain(`${c202FirstIgnored.lastId}:failed`);

    const c202Mixed200 = await run('202-two-first-ignored-200-visible', 202, [1, 2]);
    expect(c202Mixed200.result).toMatchObject({ settledCount: 202, overflow: false });
    expect(c202Mixed200.result.expiredPartitionKeys).toHaveLength(200);
    expect(c202Mixed200.result.spans).toHaveLength(200);
    expect(c202Mixed200.spanKeys.has(`${c202Mixed200.lastId}:failed`)).toBe(true);
    expect(c202Mixed200.spanKeys.has(`${s15SessionUuid(1)}:failed`)).toBe(false);
    expect(c202Mixed200.spanKeys.has(`${s15SessionUuid(2)}:failed`)).toBe(false);

    const c202LastUnique = await run('202-first-201-ignored-last-visible', 202,
      Array.from({ length: 201 }, (_, index) => index + 1));
    expect(c202LastUnique.result).toMatchObject({ settledCount: 202, overflow: false });
    expect(c202LastUnique.result.expiredPartitionKeys).toEqual([`${c202LastUnique.lastId}:failed`]);
    expect(c202LastUnique.result.spans).toHaveLength(1);
    expect(c202LastUnique.result.spans[0]).toMatchObject({
      sessionId: c202LastUnique.lastId, kind: 'failed',
      minId: c202LastUnique.lastId, maxId: c202LastUnique.lastId,
    });

    const c202Ignored = await run('202-all-ignored', 202,
      Array.from({ length: 202 }, (_, index) => index + 1));
    expect(c202Ignored.result).toMatchObject({ settledCount: 202, overflow: false, spans: [] });
    expect(c202Ignored.result.expiredPartitionKeys).toEqual([]);

    // 同分区多来源：199 个单条可见分区 + 1 个含两条跨十分钟可见来源与一条忽略来源的分区。
    await reset();
    const multiSession = s15SessionUuid(900);
    const earlyMultiEvent = s15SessionUuid(900);
    const lateMultiEvent = s15SessionUuid(901);
    const ignoredMultiEvent = s15SessionUuid(902);
    const seeds: S15SeedEvent[] = [];
    for (let index = 1; index <= 199; index += 1) {
      const id = s15SessionUuid(index);
      seeds.push({ sessionId: id, eventId: id, sourceKey: `s15-multi:${index}`, occurredAt: occurred });
    }
    seeds.push(
      { sessionId: multiSession, eventId: earlyMultiEvent, sourceKey: 's15-multi:early',
        occurredAt: '2026-12-09T23:30:00.000000Z' },
      { sessionId: multiSession, eventId: lateMultiEvent, sourceKey: 's15-multi:late',
        occurredAt: '2026-12-09T23:55:00.000000Z' },
      { sessionId: multiSession, eventId: ignoredMultiEvent, sourceKey: 's15-multi:ignored',
        occurredAt: '2026-12-09T23:40:00.000000Z', ignoredAt: now }
    );
    await seedS15RecentEvents(f, seeds);
    const multiResult = await f.db.withTransaction((tx) => settleExpiredRecentEventsTx(tx, f.ownerId, now));
    const multiSpan = multiResult.spans.find((span) => span.sessionId === multiSession);
    expect(multiResult).toMatchObject({ settledCount: 202, overflow: false });
    expect(multiResult.expiredPartitionKeys).toHaveLength(200);
    expect(multiResult.spans).toHaveLength(200);
    expect(multiSpan).toMatchObject({ sessionId: multiSession, kind: 'failed', minId: earlyMultiEvent, maxId: lateMultiEvent });
    expect(new Date(multiSpan!.minAt).toISOString()).toBe('2026-12-09T23:30:00.000Z');
    expect(new Date(multiSpan!.maxAt).toISOString()).toBe('2026-12-09T23:55:00.000Z');
    expect(await attentionEventStates(f, [earlyMultiEvent, lateMultiEvent, ignoredMultiEvent])).toEqual([
      expect.objectContaining({ settled_reason: 'expired' }),
      expect.objectContaining({ settled_reason: 'expired' }),
      expect.objectContaining({ settled_reason: 'expired' }),
    ]);
    console.log('[S15][MATRIX-SAME-PARTITION]', JSON.stringify({
      settledCount: multiResult.settledCount, keys: multiResult.expiredPartitionKeys.length,
      spans: multiResult.spans.length, overflow: multiResult.overflow,
      multiSpan: { minId: multiSpan!.minId, maxId: multiSpan!.maxId, minAt: multiSpan!.minAt, maxAt: multiSpan!.maxAt },
    }));
  });
}, 90_000);

it('S15/M2-BIZ-11 混合归档：200 可见分区（含同分区多来源）加已忽略来源直接归档 B 后同版且无关 C 不重写', async () => {
  await withAttentionFixture(async (f) => {
    const clock = requireAttentionClock(f);
    const times = await s15BusinessTimes(f, clock);
    const seeds: S15SeedEvent[] = [];
    for (let index = 1; index <= 2; index += 1) {
      const id = s15SessionUuid(index);
      seeds.push({ sessionId: id, eventId: id, sourceKey: `s15-archive-ignored:${index}`,
        occurredAt: times.early_at, ignoredAt: times.base });
    }
    for (let index = 3; index <= 201; index += 1) {
      const id = s15SessionUuid(index);
      seeds.push({ sessionId: id, eventId: id, sourceKey: `s15-archive-visible:${index}`,
        occurredAt: times.early_at });
    }
    const multiSession = s15SessionUuid(900);
    const multiEarlyEvent = s15SessionUuid(900);
    const multiLateEvent = s15SessionUuid(901);
    seeds.push(
      { sessionId: multiSession, eventId: multiEarlyEvent, sourceKey: 's15-archive-multi:early',
        occurredAt: times.early_at },
      { sessionId: multiSession, eventId: multiLateEvent, sourceKey: 's15-archive-multi:late',
        occurredAt: times.late_at }
    );
    await seedS15RecentEvents(f, seeds);
    const bSession = await f.session();
    const cSession = await f.session();
    const bEvent = await recordRecentEventAtText(f, bSession, '1', 'failed', times.b_at);
    const cEvent = await recordRecentEventAtText(f, cSession, '1', 'failed', times.c_at);
    await settleSessionIdle(f, bSession);
    await settleSessionIdle(f, cSession);
    const pending = await seedS15PendingApproval(f);
    const cDeadline = await eventDeadlineText(f, cEvent);
    const initial = await f.snapshot('?limit=100');
    expect(initial.counts).toEqual({ unreadCount: 204, pendingCount: 1, ignoredPendingCount: 0 });
    expect(initial.pending.map(({ id }) => id)).toEqual([pending.eventId]);
    const metaInitial = await attentionMetaRow(f);
    expect(metaInitial).toMatchObject({ dirty: false, recent_unread_count: '203' });
    const oldCursor = (await f.request('GET', `${attentionUrl}?view=recent&limit=1`)).json().data.nextCursor as string;
    expect(oldCursor).toBeTruthy();
    const groupsBefore = await attentionGroupRows(f);
    expect(groupsBefore).toHaveLength(203);
    const cGroupBefore = groupsBefore.find((row) => row.id === cEvent)!;
    const expiredAnchors = groupsBefore.filter((row) => row.id !== cEvent && row.id !== bEvent).map((row) => row.id);
    expect(expiredAnchors).toHaveLength(201);
    expect(expiredAnchors).toEqual(expect.arrayContaining([multiEarlyEvent, multiLateEvent]));
    const desktop = await f.client();
    const mobile = await f.client();

    await clock.set(times.advance_at);
    const archive = await f.request('POST', `/api/v1/code/sessions/${bSession}/archive`);
    expect(archive.statusCode, archive.body).toBe(200);
    const expectedRevision = (BigInt(initial.revision) + 1n).toString();
    for (const client of [desktop, mobile]) {
      await vi.waitFor(() => expect(client.frames).toContainEqual(expect.objectContaining({
        type: 'code.attention.changed',
        payload: { revision: expectedRevision, affectedIds: [], refetchAll: true, dataEpoch: expect.any(String), watermark: expect.any(String), watermarkSignature: expect.any(String), watermarkSnapshotAt: expect.any(String), watermarkValidUntil: expect.any(String) },
      })), { timeout: 5000 });
      expect(client.frames.filter(({ type }) => type === 'code.attention.changed')).toEqual([
        expect.objectContaining({ payload: { revision: expectedRevision, affectedIds: [], refetchAll: true, dataEpoch: expect.any(String), watermark: expect.any(String), watermarkSignature: expect.any(String), watermarkSnapshotAt: expect.any(String), watermarkValidUntil: expect.any(String) } }),
      ]);
    }
    const metaAfter = await attentionMetaRow(f);
    expect(metaAfter).toMatchObject({
      source_revision: expectedRevision, generation: metaInitial.generation, dirty: false,
      recent_unread_count: '1', valid_until_text: cDeadline,
    });
    expect(await attentionGroupRows(f)).toEqual([cGroupBefore]);
    const after = await f.snapshot('?limit=100');
    expect(after).toMatchObject({
      revision: expectedRevision, quiet: false,
      counts: { unreadCount: 2, pendingCount: 1, ignoredPendingCount: 0 },
      recent: [expect.objectContaining({
        id: cEvent, sessionId: cSession, sourceCount: 1, unreadCount: 1,
        items: [expect.objectContaining({ id: cEvent })],
      })],
      pending: [expect.objectContaining({ id: pending.eventId, title: '待审批', readAt: null })],
      ignored: [], nextCursor: null,
    });
    expect(after.recent).toHaveLength(1);
    expect(JSON.stringify(after)).not.toContain('expiredPartitionKeys');
    expect(JSON.stringify(archive.body)).not.toContain('expiredPartitionKeys');
    const countsAfter = await f.request('GET', `${attentionUrl}/counts`);
    expect(countsAfter.statusCode).toBe(200);
    expect(countsAfter.json().data).toMatchObject({
      revision: expectedRevision, counts: { unreadCount: 2, pendingCount: 1, ignoredPendingCount: 0 },
    });
    const cDetail = await f.request('GET', `${attentionUrl}/groups/${cEvent}?revision=${expectedRevision}&limit=10`);
    expect(cDetail.statusCode, cDetail.body).toBe(200);
    expect(cDetail.json().data).toMatchObject({ id: cEvent, sourceCount: 1, unreadCount: 1 });
    expect(cDetail.json().data.items.map(({ id }: { id: string }) => id)).toEqual([cEvent]);
    for (const anchor of [multiEarlyEvent, multiLateEvent, bEvent]) {
      const gone = await f.request('GET', `${attentionUrl}/groups/${anchor}?revision=${expectedRevision}&limit=10`);
      expect(gone.statusCode).toBe(404);
    }
    const stale = await f.request('GET',
      `${attentionUrl}?view=recent&limit=1&cursor=${encodeURIComponent(oldCursor)}`);
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error.code).toBe('ATTENTION_CURSOR_STALE');
    expect(await attentionEventStates(f, [multiEarlyEvent, multiLateEvent])).toEqual([
      expect.objectContaining({ settled_reason: 'expired' }),
      expect.objectContaining({ settled_reason: 'expired' }),
    ]);
    const states = await attentionEventStates(f, [bEvent, cEvent, pending.eventId]);
    expect(states[0]).toMatchObject({ settled_reason: 'archived' });
    expect(states[1]).toMatchObject({ settled_reason: null, read_at_text: null });
    expect(states[2]).toMatchObject({ settled_reason: null, read_at_text: null });
    const [settledAll] = await f.db.query<{ expired: number; pending: number }>(
      `SELECT COUNT(*) FILTER (WHERE settled_reason = 'expired')::int AS expired,
          COUNT(*) FILTER (WHERE settled_reason IS NULL)::int AS pending
       FROM code_attention_events WHERE owner_user_id = $1`, [f.ownerId]
    );
    expect(settledAll).toEqual({ expired: 203, pending: 2 });
    const [state] = await f.db.query<{ revision: string }>(
      'SELECT revision::text AS revision FROM code_attention_owner_state WHERE owner_user_id = $1', [f.ownerId]
    );
    expect(state!.revision).toBe(expectedRevision);
    console.log('[S15][MIXED-ARCHIVE]', JSON.stringify({
      initialRevision: initial.revision, finalRevision: after.revision,
      expiredEvents: 203, visibleExpiredPartitions: 200, keptGroup: cEvent,
      keptGroupXmin: cGroupBefore.xmin, keptGeneration: metaAfter.generation,
      validUntil: metaAfter.valid_until_text, counts: after.counts,
      pendingKept: pending.eventId, oldCursorStatus: stale.statusCode,
    }));
  }, { clockIso: s15BaseIso() });
}, 90_000);

it('S15/M2-BIZ-11 HTTP 首读：前 201 条已忽略、末条唯一可见时到期不漏且同版返回组明细未读待办', async () => {
  await withAttentionFixture(async (f) => {
    const clock = requireAttentionClock(f);
    const times = await s15BusinessTimes(f, clock);
    const seeds: S15SeedEvent[] = [];
    for (let index = 1; index <= 201; index += 1) {
      const id = s15SessionUuid(index);
      seeds.push({ sessionId: id, eventId: id, sourceKey: `s15-http-ignored:${index}`,
        occurredAt: times.early_at, ignoredAt: times.base });
    }
    const lastSession = s15SessionUuid(202);
    seeds.push({ sessionId: lastSession, eventId: lastSession, sourceKey: 's15-http-last',
      occurredAt: times.early_at });
    await seedS15RecentEvents(f, seeds);
    const bSession = await f.session();
    const bEvent = await recordRecentEventAtText(f, bSession, '1', 'failed', times.b_at);
    await settleSessionIdle(f, bSession);
    const pending = await seedS15PendingApproval(f);
    const bDeadline = await eventDeadlineText(f, bEvent);
    const initial = await f.snapshot('?limit=100');
    expect(initial.counts).toEqual({ unreadCount: 3, pendingCount: 1, ignoredPendingCount: 0 });
    expect(initial.recent.map(({ id }) => id).sort()).toEqual([lastSession, bEvent].sort());
    const metaInitial = await attentionMetaRow(f);
    expect(metaInitial).toMatchObject({ dirty: false, recent_unread_count: '2' });
    const oldCursor = (await f.request('GET', `${attentionUrl}?view=recent&limit=1`)).json().data.nextCursor as string;
    expect(oldCursor).toBeTruthy();
    const bGroupBefore = (await attentionGroupRows(f)).find((row) => row.id === bEvent)!;
    const desktop = await f.client();
    const mobile = await f.client();

    await clock.set(times.advance_at);
    const read = await f.request('GET', `${attentionUrl}?limit=100`);
    expect(read.statusCode, read.body).toBe(200);
    const expectedRevision = (BigInt(initial.revision) + 1n).toString();
    const data = read.json().data as CodeAttentionListDto;
    expect(data).toMatchObject({
      revision: expectedRevision, quiet: false,
      counts: { unreadCount: 2, pendingCount: 1, ignoredPendingCount: 0 },
      recent: [expect.objectContaining({
        id: bEvent, sessionId: bSession, sourceCount: 1, unreadCount: 1,
        items: [expect.objectContaining({ id: bEvent })],
      })],
      pending: [expect.objectContaining({ id: pending.eventId, title: '待审批', readAt: null })],
      ignored: [], nextCursor: null,
    });
    expect(data.recent).toHaveLength(1);
    expect(JSON.stringify(data)).not.toContain('expiredPartitionKeys');
    for (const client of [desktop, mobile]) {
      await vi.waitFor(() => expect(client.frames).toContainEqual(expect.objectContaining({
        type: 'code.attention.changed',
        payload: { revision: expectedRevision, affectedIds: [], refetchAll: true, dataEpoch: expect.any(String), watermark: expect.any(String), watermarkSignature: expect.any(String), watermarkSnapshotAt: expect.any(String), watermarkValidUntil: expect.any(String) },
      })), { timeout: 5000 });
      expect(client.frames.filter(({ type }) => type === 'code.attention.changed')).toEqual([
        expect.objectContaining({ payload: { revision: expectedRevision, affectedIds: [], refetchAll: true, dataEpoch: expect.any(String), watermark: expect.any(String), watermarkSignature: expect.any(String), watermarkSnapshotAt: expect.any(String), watermarkValidUntil: expect.any(String) } }),
      ]);
    }
    const metaAfter = await attentionMetaRow(f);
    expect(metaAfter).toMatchObject({
      source_revision: expectedRevision, generation: metaInitial.generation, dirty: false,
      recent_unread_count: '1', valid_until_text: bDeadline,
    });
    expect(await attentionGroupRows(f)).toEqual([bGroupBefore]);
    const ghost = await f.request('GET', `${attentionUrl}/groups/${lastSession}?revision=${expectedRevision}&limit=10`);
    expect(ghost.statusCode).toBe(404);
    const bDetail = await f.request('GET', `${attentionUrl}/groups/${bEvent}?revision=${expectedRevision}&limit=10`);
    expect(bDetail.statusCode, bDetail.body).toBe(200);
    expect(bDetail.json().data).toMatchObject({ id: bEvent, sourceCount: 1, unreadCount: 1 });
    expect(bDetail.json().data.items.map(({ id }: { id: string }) => id)).toEqual([bEvent]);
    const stale = await f.request('GET',
      `${attentionUrl}?view=recent&limit=1&cursor=${encodeURIComponent(oldCursor)}`);
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error.code).toBe('ATTENTION_CURSOR_STALE');
    const [settledAll] = await f.db.query<{ expired: number; pending: number }>(
      `SELECT COUNT(*) FILTER (WHERE settled_reason = 'expired')::int AS expired,
          COUNT(*) FILTER (WHERE settled_reason IS NULL)::int AS pending
       FROM code_attention_events WHERE owner_user_id = $1`, [f.ownerId]
    );
    expect(settledAll).toEqual({ expired: 202, pending: 2 });
    expect(await attentionEventStates(f, [lastSession])).toEqual([
      expect.objectContaining({ settled_reason: 'expired' }),
    ]);
    console.log('[S15][HTTP-FIRST-READ]', JSON.stringify({
      ignoredFirst: 201, uniqueLastVisible: lastSession, initialRevision: initial.revision,
      finalRevision: data.revision, counts: data.counts, keptGroup: bEvent,
      keptGroupXmin: bGroupBefore.xmin, generation: metaAfter.generation,
      validUntil: metaAfter.valid_until_text, oldCursorStatus: stale.statusCode,
    }));
  }, { clockIso: s15BaseIso() });
}, 90_000);

it('S15/M2-BIZ-11 相邻手动写 PATCH 合并到期：201 可见加 1 忽略越界安全回退且无幽灵组', async () => {
  await withAttentionFixture(async (f) => {
    const clock = requireAttentionClock(f);
    const times = await s15BusinessTimes(f, clock);
    const seeds: S15SeedEvent[] = [];
    for (let index = 1; index <= 202; index += 1) {
      const id = s15SessionUuid(index);
      seeds.push({ sessionId: id, eventId: id, sourceKey: `s15-patch:${index}`,
        occurredAt: times.early_at, ignoredAt: index === 1 ? times.base : null });
    }
    await seedS15RecentEvents(f, seeds);
    const bSession = await f.session();
    const bEvent = await recordRecentEventAtText(f, bSession, '1', 'failed', times.b_at);
    await settleSessionIdle(f, bSession);
    const pending = await seedS15PendingApproval(f);
    const bDeadline = await eventDeadlineText(f, bEvent);
    const initial = await f.snapshot('?limit=100');
    expect(initial.counts).toEqual({ unreadCount: 203, pendingCount: 1, ignoredPendingCount: 0 });
    expect(initial.recent.map(({ id }) => id)).toHaveLength(100);
    const metaInitial = await attentionMetaRow(f);
    expect(metaInitial).toMatchObject({ dirty: false, recent_unread_count: '202' });
    const oldCursor = (await f.request('GET', `${attentionUrl}?view=recent&limit=1`)).json().data.nextCursor as string;
    expect(oldCursor).toBeTruthy();
    const desktop = await f.client();
    const mobile = await f.client();

    await clock.set(times.advance_at);
    const patched = await f.request('PATCH', `${attentionUrl}/events/${bEvent}/read`);
    expect(patched.statusCode, patched.body).toBe(200);
    const expectedRevision = (BigInt(initial.revision) + 1n).toString();
    expect(patched.json().data).toEqual({
      revision: expectedRevision, changedIds: [bEvent],
      counts: { unreadCount: 1, pendingCount: 1, ignoredPendingCount: 0 },
    });
    for (const client of [desktop, mobile]) {
      await vi.waitFor(() => expect(client.frames).toContainEqual(expect.objectContaining({
        type: 'code.attention.changed',
        payload: { revision: expectedRevision, affectedIds: [], refetchAll: true, dataEpoch: expect.any(String), watermark: expect.any(String), watermarkSignature: expect.any(String), watermarkSnapshotAt: expect.any(String), watermarkValidUntil: expect.any(String) },
      })), { timeout: 5000 });
      expect(client.frames.filter(({ type }) => type === 'code.attention.changed')).toEqual([
        expect.objectContaining({ payload: { revision: expectedRevision, affectedIds: [], refetchAll: true, dataEpoch: expect.any(String), watermark: expect.any(String), watermarkSignature: expect.any(String), watermarkSnapshotAt: expect.any(String), watermarkValidUntil: expect.any(String) } }),
      ]);
    }
    const metaAfter = await attentionMetaRow(f);
    expect(metaAfter).toMatchObject({
      source_revision: expectedRevision,
      generation: (BigInt(metaInitial.generation) + 1n).toString(), dirty: false,
      recent_unread_count: '0', valid_until_text: bDeadline,
    });
    const groupsAfter = await attentionGroupRows(f);
    expect(groupsAfter).toHaveLength(1);
    expect(groupsAfter[0]).toMatchObject({
      id: bEvent, session_id: bSession, kind: 'failed', source_count: '1', unread_count: '0',
      generation: metaAfter.generation,
    });
    const after = await f.snapshot('?limit=100');
    expect(after).toMatchObject({
      revision: expectedRevision, quiet: false,
      counts: { unreadCount: 1, pendingCount: 1, ignoredPendingCount: 0 },
      recent: [expect.objectContaining({
        id: bEvent, sessionId: bSession, sourceCount: 1, unreadCount: 0,
        items: [expect.objectContaining({ id: bEvent, readAt: expect.any(String) })],
      })],
      pending: [expect.objectContaining({ id: pending.eventId, title: '待审批' })],
      ignored: [], nextCursor: null,
    });
    expect(JSON.stringify(after)).not.toContain('expiredPartitionKeys');
    expect(JSON.stringify(patched.body)).not.toContain('expiredPartitionKeys');
    const stale = await f.request('GET',
      `${attentionUrl}?view=recent&limit=1&cursor=${encodeURIComponent(oldCursor)}`);
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error.code).toBe('ATTENTION_CURSOR_STALE');
    const expiredAnchor = s15SessionUuid(202);
    const ghost = await f.request('GET', `${attentionUrl}/groups/${expiredAnchor}?revision=${expectedRevision}&limit=10`);
    expect(ghost.statusCode).toBe(404);
    const bDetail = await f.request('GET', `${attentionUrl}/groups/${bEvent}?revision=${expectedRevision}&limit=10`);
    expect(bDetail.statusCode, bDetail.body).toBe(200);
    expect(bDetail.json().data.items[0]).toMatchObject({ id: bEvent, readAt: expect.any(String) });
    const [settledAll] = await f.db.query<{ expired: number; pending: number }>(
      `SELECT COUNT(*) FILTER (WHERE settled_reason = 'expired')::int AS expired,
          COUNT(*) FILTER (WHERE settled_reason IS NULL)::int AS pending
       FROM code_attention_events WHERE owner_user_id = $1`, [f.ownerId]
    );
    expect(settledAll).toEqual({ expired: 202, pending: 2 });
    const [bState] = await attentionEventStates(f, [bEvent]);
    expect(bState).toMatchObject({ settled_reason: null, read_at_text: expect.any(String) });
    console.log('[S15][PATCH-OVERFLOW]', JSON.stringify({
      visibleExpiredPartitions: 201, ignoredPartitions: 1, initialRevision: initial.revision,
      finalRevision: after.revision, generationBefore: metaInitial.generation, generationAfter: metaAfter.generation,
      counts: after.counts, keptGroup: bEvent, validUntil: metaAfter.valid_until_text,
      oldCursorStatus: stale.statusCode,
    }));
  }, { clockIso: s15BaseIso() });
}, 90_000);

/** S17 第二次限定回修一：旧失效来源支撑的 waiting 状态在启动对账、重启、恢复与离线前纠正。 */
it('S17 回修一：仅旧失效来源支撑的 waiting 状态在启动对账、重启、恢复与离线前纠正且无虚假中断', async () => withAttentionFixture(async (f) => {
  const stateOf = async (sessionId: string) => {
    const res = await f.request('GET', `/api/v1/code/sessions/${sessionId}/state`);
    expect(res.statusCode, res.body).toBe(200);
    return res.json().data as {
      session: { status: string };
      pendingApprovals: number;
      pendingQuestions: number;
      activeRunId: string | null;
    };
  };
  const rowOf = async (sessionId: string) => {
    const [row] = await f.db.query<{
      status: string; stop: string; ack: string; recovery_status: string; active_run_id: string | null; messages: number;
    }>(
      `SELECT s.status, COALESCE(s.dispatch_stop_epoch, 0)::text AS stop,
              COALESCE(s.dispatch_stop_ack_epoch, 0)::text AS ack,
              s.recovery_status, s.active_run_id,
              (SELECT COUNT(*)::int FROM code_messages m WHERE m.code_session_id = s.id) AS messages
         FROM code_sessions s WHERE s.id = $1`, [sessionId]
    );
    expect(row).toBeDefined();
    return row!;
  };
  const makeStale = async (
    kind: 'approval' | 'question', timing: 'before' | 'equal', projection: 'none' | 'settled',
    status = 'waiting_approval'
  ) => {
    const sessionId = await f.session();
    expect((await f.request('POST', `/api/v1/code/sessions/${sessionId}/archive`)).statusCode).toBe(200);
    expect((await f.request('POST', `/api/v1/code/sessions/${sessionId}/unarchive`)).statusCode).toBe(200);
    const sourceId = randomUUID();
    const key = `s17-r2-${kind}-${randomUUID()}`;
    const at = timing === 'equal'
      ? 's.attention_archived_through_at'
      : `s.attention_archived_through_at - INTERVAL '1 hour'`;
    if (kind === 'approval') {
      await f.db.query(
        `INSERT INTO code_approvals (id, code_session_id, worker_req_id, action_type, status, scope, created_at)
         SELECT $1, s.id, $2, 'file_write', 'pending', 'inside', ${at}
           FROM code_sessions s WHERE s.id = $3`,
        [sourceId, key, sessionId]
      );
    } else {
      await f.db.query(
        `INSERT INTO code_questions (id, code_session_id, req_id, title, questions_json, status, created_at)
         SELECT $1, s.id, $2, '旧失效提问', '[]'::jsonb, 'pending', ${at}
           FROM code_sessions s WHERE s.id = $3`,
        [sourceId, key, sessionId]
      );
    }
    if (projection === 'settled') {
      await f.db.query(
        `INSERT INTO code_attention_events
           (owner_user_id, code_session_id, kind, source_key, source_id, occurred_at, settled_at, settled_reason)
         VALUES ($1, $2, $3, $4, $5, NOW(), NOW(), 'archived')`,
        [f.ownerId, sessionId, kind, `${kind}:${sourceId}`, sourceId]
      );
    }
    await f.db.query(`UPDATE code_sessions SET status = $2 WHERE id = $1`, [sessionId, status]);
    return { sessionId, kind, timing, projection, sourceId, key, status };
  };

  const stale = [
    await makeStale('approval', 'before', 'none'),
    await makeStale('question', 'equal', 'none'),
    await makeStale('approval', 'before', 'settled'),
    await makeStale('question', 'equal', 'settled'),
  ];
  const clean = await f.session();
  const owner = await f.client();
  const staleIds = stale.map((c) => c.sessionId);
  const beforeMessages = await f.db.query<{ session_id: string; count: number }>(
    `SELECT code_session_id::text AS session_id, COUNT(*)::int AS count
       FROM code_messages WHERE code_session_id = ANY($1::uuid[]) GROUP BY code_session_id`, [staleIds]
  );
  const beforeEvents = await f.db.query<{ count: number }>(
    `SELECT COUNT(*)::int AS count FROM code_attention_events WHERE code_session_id = ANY($1::uuid[])`, [staleIds]
  );
  const beforeRevision = (await f.snapshot()).revision;

  for (const c of stale) {
    const state = await stateOf(c.sessionId);
    expect(state.session.status).toBe('waiting_approval');
    expect({ pendingApprovals: state.pendingApprovals, pendingQuestions: state.pendingQuestions })
      .toEqual({ pendingApprovals: 0, pendingQuestions: 0 });
    if (c.kind === 'approval') {
      const list = await f.request('GET', `/api/v1/code/approvals?sessionId=${c.sessionId}`);
      expect(list.statusCode).toBe(200);
      expect(list.json().data.items).toEqual([expect.objectContaining({
        id: c.sourceId, status: 'pending', cardClass: 'history', inactiveReason: 'archived',
      })]);
      const exact = await f.request('GET', `/api/v1/code/approvals?sessionId=${c.sessionId}&sourceId=${c.sourceId}`);
      expect(exact.statusCode).toBe(200);
      expect(exact.json().data.items).toEqual([]);
      const active = await f.request('GET', `/api/v1/code/approvals?sessionId=${c.sessionId}&status=pending`);
      expect(active.json().data.items).toEqual([]);
    } else {
      const list = await f.request('GET', `/api/v1/code/sessions/${c.sessionId}/questions`);
      expect(list.statusCode).toBe(200);
      expect(list.json().data.items).toEqual([expect.objectContaining({
        id: c.sourceId, status: 'pending', cardClass: 'history', inactiveReason: 'archived',
      })]);
      const exact = await f.request('GET', `/api/v1/code/sessions/${c.sessionId}/questions?sourceId=${c.sourceId}`);
      expect(exact.statusCode).toBe(200);
      expect(exact.json().data.items).toEqual([]);
      const active = await f.request('GET',
        `/api/v1/code/sessions/${c.sessionId}/questions?sourceId=${c.sourceId}&status=pending`);
      expect(active.json().data.items).toEqual([]);
    }
    const inbox = await f.request('GET', `${attentionUrl}?sessionId=${c.sessionId}`);
    expect(inbox.statusCode).toBe(200);
    expect(inbox.json().data).toMatchObject({ counts: { pendingCount: 0 }, pending: [] });
  }
  expect((await f.request('GET', '/api/v1/code/status')).json().data.pendingApprovalsCount).toBe(0);

  const framesBeforeReconcile = owner.frames.length;
  await reconcileAttentionService(f);
  for (const c of stale) {
    expect(await stateOf(c.sessionId)).toMatchObject({
      session: { status: 'idle' }, pendingApprovals: 0, pendingQuestions: 0,
    });
    expect(await rowOf(c.sessionId)).toMatchObject({
      status: 'idle', stop: '0', ack: '0',
      messages: beforeMessages.find((m) => m.session_id === c.sessionId)?.count ?? 0,
    });
  }
  expect(await rowOf(clean)).toMatchObject({ status: 'idle', stop: '0', ack: '0', messages: 0 });
  expect((await f.snapshot()).revision).toBe(beforeRevision);
  expect((await f.db.query<{ count: number }>(
    `SELECT COUNT(*)::int AS count FROM code_attention_events WHERE code_session_id = ANY($1::uuid[])`, [staleIds]
  ))[0]!.count).toBe(beforeEvents[0]!.count);
  expect(owner.frames.slice(framesBeforeReconcile).filter(({ type }) =>
    type === 'code.attention.changed' || type === 'code.stream' ||
    type.startsWith('code.approval.') || type.startsWith('code.question.'))).toEqual([]);

  // 重启后仍保持 idle，且没有新增系统消息、未结清事件或虚假停止版本。
  await f.restart();
  for (const c of stale) {
    expect(await stateOf(c.sessionId)).toMatchObject({
      session: { status: 'idle' }, pendingApprovals: 0, pendingQuestions: 0,
    });
    expect(await rowOf(c.sessionId)).toMatchObject({
      status: 'idle', stop: '0', ack: '0',
      messages: beforeMessages.find((m) => m.session_id === c.sessionId)?.count ?? 0,
    });
  }
  expect((await f.db.query<{ count: number }>(
    `SELECT COUNT(*)::int AS count FROM code_attention_events WHERE code_session_id = ANY($1::uuid[])`, [staleIds]
  ))[0]!.count).toBe(beforeEvents[0]!.count);

  const directId = `s17-r2-direct-${randomUUID()}`;
  const direct = await f.request('POST', `/api/v1/code/sessions/${stale[0]!.sessionId}/messages`, {
    content: '重启后直发', clientMsgId: directId,
  });
  expect(direct.statusCode, direct.body).toBe(201);
  await vi.waitFor(() => expect(f.workerFrames.filter(({ type, payload }) =>
    type === 'code.run_turn' && payload?.clientMsgId === directId)).toHaveLength(1), { timeout: 5000 });

  const queueClientId = `s17-r2-queue-${randomUUID()}`;
  await f.db.query(
    `INSERT INTO code_send_queue (code_session_id, client_msg_id, content, workflow_skill, position)
     VALUES ($1, $2, '重启后队列派发', 'auto', 1)`,
    [stale[1]!.sessionId, queueClientId]
  );
  expect(await f.bundle.codeSendDispatcher.dispatchNext(stale[1]!.sessionId)).toBe('dispatched');
  await vi.waitFor(() => expect(f.workerFrames.filter(({ type, payload }) =>
    type === 'code.run_turn' && payload?.clientMsgId === queueClientId)).toHaveLength(1), { timeout: 5000 });

  // 恢复对账入口同样在锁内纠正旧等待，不产生版本或事件副作用。
  const restoreCase = await makeStale('question', 'equal', 'settled');
  await f.db.withTransaction((tx) => reconcileAttentionForRestore(tx));
  expect(await stateOf(restoreCase.sessionId)).toMatchObject({
    session: { status: 'idle' }, pendingApprovals: 0, pendingQuestions: 0,
  });
  expect(await rowOf(restoreCase.sessionId)).toMatchObject({ status: 'idle', stop: '0', ack: '0' });

  // 离线接管前同样纠正；只有旧失效来源的等待不得被中断、停止或写入系统消息。
  const offlineCase = await makeStale('question', 'equal', 'none');
  const offlineBefore = await rowOf(offlineCase.sessionId);
  await f.disconnectWorker();
  await vi.waitFor(async () => expect((await rowOf(offlineCase.sessionId)).status).toBe('idle'), { timeout: 5000 });
  expect(await stateOf(offlineCase.sessionId)).toMatchObject({
    session: { status: 'idle' }, pendingApprovals: 0, pendingQuestions: 0,
  });
  expect(await rowOf(offlineCase.sessionId)).toEqual({ ...offlineBefore, status: 'idle' });
  await f.connectWorker();

  // 原 CHECK 全程生效：会话状态约束不含 waiting_question，子任务约束允许它；非法会话值由数据库拒绝。
  const [sessionCheck] = await f.db.query<{ def: string; validated: boolean }>(
    `SELECT pg_get_constraintdef(oid) AS def, convalidated AS validated
       FROM pg_constraint
      WHERE conrelid = 'code_sessions'::regclass AND conname = 'code_sessions_status_check'`
  );
  expect(sessionCheck).toMatchObject({ validated: true });
  expect(sessionCheck!.def).not.toContain('waiting_question');
  expect(sessionCheck!.def).toContain('waiting_subagent');
  const [subagentCheck] = await f.db.query<{ def: string; validated: boolean }>(
    `SELECT pg_get_constraintdef(oid) AS def, convalidated AS validated
       FROM pg_constraint
      WHERE conrelid = 'code_subagent_runs'::regclass AND conname = 'code_subagent_runs_status_check'`
  );
  expect(subagentCheck).toMatchObject({ validated: true });
  expect(subagentCheck!.def).toContain('waiting_question');
  expect(CodeSessionStatusSchema.options).not.toContain('waiting_question');
  expect(CodeSubagentStatusSchema.options).toContain('waiting_question');
  const illegalSession = await f.session();
  const illegalBefore = await rowOf(illegalSession);
  await expect(f.db.withTransaction((tx) => tx.query(
    `UPDATE code_sessions SET status = 'waiting_question' WHERE id = $1`, [illegalSession]
  ))).rejects.toMatchObject({ code: '23514' });
  expect(await rowOf(illegalSession)).toEqual(illegalBefore);

  // 兼容 waiting_question 输入：纯判定只输出合法会话目标或明确无需更新，保护分支不写非法值。
  const waitingFacts = (status: string, overrides: Record<string, unknown> = {}) => ({
    id: 's17-r3-facts', status, archived: false, has_active_run: true,
    stop_pending: false, stop_recent: false, recovery_blocked: false,
    active_approval: false, active_question: true, active_subagent: false, ...overrides,
  });
  const decideWaiting = (status: string, overrides: Record<string, unknown> = {}) =>
    (codeAttentionModule as unknown as {
      nextWaitingStatus?: (status: string, facts: Record<string, unknown>) => unknown;
    }).nextWaitingStatus?.(status, waitingFacts(status, overrides));
  expect(decideWaiting('waiting_question')).toEqual({ update: true, status: 'running' });
  expect(decideWaiting('waiting_question', { has_active_run: false, active_question: false }))
    .toEqual({ update: true, status: 'idle' });
  expect(decideWaiting('waiting_question', { active_approval: true }))
    .toEqual({ update: true, status: 'waiting_approval' });
  for (const protection of [
    { stop_pending: true }, { stop_recent: true }, { recovery_blocked: true },
    { active_subagent: true }, { archived: true },
  ]) {
    expect(decideWaiting('waiting_question', protection)).toEqual({ update: false });
  }
  expect(decideWaiting('waiting_approval', { active_approval: true })).toEqual({ update: false });
  expect(decideWaiting('waiting_approval')).toEqual({ update: true, status: 'running' });
  expect(decideWaiting('waiting_approval', { has_active_run: false, active_question: false }))
    .toEqual({ update: true, status: 'idle' });
  expect(decideWaiting('running', { active_question: false })).toEqual({ update: false });

  // 合法库场景的保护分支：waiting_approval＋真实新待答＋运行指针，强保护期间保守维持等待，门解除后独立对账纠正。
  const makeProtectedWaiting = async () => {
    const id = await f.session();
    await f.db.query(
      `INSERT INTO code_questions (code_session_id, req_id, title, questions_json, status, created_at)
       VALUES ($1, $2, '保护分支待答', '[]'::jsonb, 'pending', NOW())`,
      [id, `s17-r3-protect-${randomUUID()}`]
    );
    await f.db.query(
      `UPDATE code_sessions SET status = 'waiting_approval', active_run_id = $2,
              active_dispatch_seq = '1', active_dispatch_client_msg_id = $3 WHERE id = $1`,
      [id, randomUUID(), randomUUID()]
    );
    return id;
  };
  const assertProtectedThenResolved = async (
    caseId: string, blockSql: string, unblockSql: string, params: unknown[] = []
  ) => {
    await f.db.query(blockSql, [caseId, ...params]);
    await reconcileAttentionService(f);
    expect(await stateOf(caseId)).toMatchObject({
      session: { status: 'waiting_approval' }, pendingApprovals: 0, pendingQuestions: 1,
    });
    await f.db.query(unblockSql, [caseId, ...params]);
    await reconcileAttentionService(f);
    expect(await stateOf(caseId)).toMatchObject({
      session: { status: 'running' }, pendingApprovals: 0, pendingQuestions: 1,
    });
  };
  await assertProtectedThenResolved(await makeProtectedWaiting(),
    `UPDATE code_sessions SET dispatch_stop_epoch = 1, dispatch_stop_ack_epoch = 0 WHERE id = $1`,
    `UPDATE code_sessions SET dispatch_stop_ack_epoch = dispatch_stop_epoch WHERE id = $1`);
  await assertProtectedThenResolved(await makeProtectedWaiting(),
    `UPDATE code_sessions SET stop_requested_at = NOW() WHERE id = $1`,
    `UPDATE code_sessions SET stop_requested_at = NOW() - INTERVAL '20 seconds' WHERE id = $1`);
  await assertProtectedThenResolved(await makeProtectedWaiting(),
    `UPDATE code_sessions SET recovery_status = 'pending' WHERE id = $1`,
    `UPDATE code_sessions SET recovery_status = 'none' WHERE id = $1`);
  await assertProtectedThenResolved(await makeProtectedWaiting(),
    `UPDATE code_sessions SET recovery_status = 'recovery_failed' WHERE id = $1`,
    `UPDATE code_sessions SET recovery_status = 'none' WHERE id = $1`);
  const subagentParent = await makeProtectedWaiting();
  const subagentChild = await f.session();
  const subagentKey = `s17-r3-sub-${randomUUID()}`;
  await f.db.query(
    `INSERT INTO code_subagent_runs
       (parent_session_id, child_session_id, title, prompt, status, idempotency_key)
     VALUES ($1, $2, '保护子任务', 'wait', 'running', $3)`,
    [subagentParent, subagentChild, subagentKey]
  );
  await reconcileAttentionService(f);
  expect(await stateOf(subagentParent)).toMatchObject({
    session: { status: 'waiting_approval' }, pendingApprovals: 0, pendingQuestions: 1,
  });
  await f.db.query(`UPDATE code_subagent_runs SET status = 'done' WHERE idempotency_key = $1`, [subagentKey]);
  await reconcileAttentionService(f);
  expect(await stateOf(subagentParent)).toMatchObject({
    session: { status: 'running' }, pendingApprovals: 0, pendingQuestions: 1,
  });

  // 安全门：真正有效的新待答仍拦截直发，且零外发。
  const activeSession = await f.session();
  const activeTarget = await f.activate(activeSession, '1');
  const activeQReq = `s17-r2-active-q-${randomUUID()}`;
  f.send('code.question.requested', { ...activeTarget, reqId: activeQReq, title: '有效新提问', questions: [] });
  await vi.waitFor(async () => {
    const rows = await f.db.query<{ id: string }>(
      `SELECT q.id FROM code_questions q WHERE q.code_session_id = $1 AND q.req_id = $2`, [activeSession, activeQReq]
    );
    expect(rows[0]?.id).toBeTruthy();
  }, { timeout: 5000 });
  const blockedDirectId = `s17-r2-block-${randomUUID()}`;
  const blockedDirect = await f.request('POST', `/api/v1/code/sessions/${activeSession}/messages`, {
    content: '应被拦截', clientMsgId: blockedDirectId,
  });
  expect(blockedDirect.statusCode).toBe(409);
  expect(blockedDirect.json().error.code).toBe('PENDING_QUESTION');
  expect(f.workerFrames.filter(({ type, payload }) =>
    type === 'code.run_turn' && payload?.clientMsgId === blockedDirectId)).toHaveLength(0);

  // 安全门：停止未确认与恢复未完成时不得清除等待状态或放开直发。
  const stopCase = await makeStale('approval', 'before', 'none');
  await f.db.query(
    `UPDATE code_sessions SET dispatch_stop_epoch = 1, dispatch_stop_ack_epoch = 0 WHERE id = $1`, [stopCase.sessionId]
  );
  await reconcileAttentionService(f);
  expect(await stateOf(stopCase.sessionId)).toMatchObject({ session: { status: 'waiting_approval' } });
  expect(await rowOf(stopCase.sessionId)).toMatchObject({ status: 'waiting_approval', stop: '1', ack: '0' });
  expect((await f.request('POST', `/api/v1/code/sessions/${stopCase.sessionId}/messages`, {
    content: '停止未确认', clientMsgId: `s17-r2-stop-${randomUUID()}`,
  })).statusCode).toBe(409);

  const recoveryCase = await makeStale('approval', 'before', 'none');
  await f.db.query(`UPDATE code_sessions SET recovery_status = 'pending' WHERE id = $1`, [recoveryCase.sessionId]);
  await reconcileAttentionService(f);
  expect(await stateOf(recoveryCase.sessionId)).toMatchObject({ session: { status: 'waiting_approval' } });
  expect(await rowOf(recoveryCase.sessionId)).toMatchObject({ status: 'waiting_approval', recovery_status: 'pending' });
  expect((await f.request('POST', `/api/v1/code/sessions/${recoveryCase.sessionId}/messages`, {
    content: '恢复未完成', clientMsgId: `s17-r2-rec-${randomUUID()}`,
  })).statusCode).toBe(409);

  // 安全门：有在途运行/子任务时保留真实运行事实；无主真实运行仍由既有 Worker 上线对账承接。
  const runCase = await makeStale('approval', 'before', 'none');
  await f.activate(runCase.sessionId, '1');
  await f.db.query(`UPDATE code_sessions SET status = 'waiting_approval' WHERE id = $1`, [runCase.sessionId]);
  await reconcileAttentionService(f);
  expect(await stateOf(runCase.sessionId)).toMatchObject({ session: { status: 'running' } });
  const subSession = await f.session();
  await f.db.query(`UPDATE code_sessions SET status = 'waiting_subagent' WHERE id = $1`, [subSession]);
  await reconcileAttentionService(f);
  expect(await stateOf(subSession)).toMatchObject({ session: { status: 'waiting_subagent' } });

  const ownerless = await f.session();
  const ownerlessRunId = randomUUID();
  const [workerNode] = await f.db.query<{ worker_node_id: string }>(
    `SELECT p.worker_node_id FROM code_sessions s JOIN authorized_projects p ON p.id = s.project_id WHERE s.id = $1`,
    [ownerless]
  );
  await f.db.query(
    `INSERT INTO code_turn_runs (code_session_id, worker_node_id, run_id, status, dispatch_seq)
     VALUES ($1, $2, $3, 'running', NULL)`,
    [ownerless, workerNode!.worker_node_id, ownerlessRunId]
  );
  await f.db.query(
    `UPDATE code_sessions SET status = 'running', active_run_id = $2,
            active_dispatch_client_msg_id = NULL, active_dispatch_seq = NULL WHERE id = $1`,
    [ownerless, ownerlessRunId]
  );
  await f.restart();
  expect(await rowOf(ownerless)).toMatchObject({ status: 'running', stop: '0', ack: '0' });

  // 批量对账：25 个旧等待会话在固定批次内集合化纠正，不按会话增加查询。
  const [projectRow] = await f.db.query<{ project_id: string }>(
    `SELECT project_id FROM code_sessions WHERE id = $1`, [clean]
  );
  const batchIds: string[] = [];
  for (let index = 0; index < 25; index += 1) {
    const id = randomUUID();
    batchIds.push(id);
    await f.db.query(
      `INSERT INTO code_sessions (id, project_id, agent_id, title, status, attention_archived_through_at)
       VALUES ($1, $2, 'codex', $3, 'waiting_approval', NOW())`,
      [id, projectRow!.project_id, `s17-r2-batch-${index}`]
    );
    await f.db.query(
      `INSERT INTO code_approvals (code_session_id, worker_req_id, action_type, status, created_at)
       VALUES ($1, $2, 'file_write', 'pending', NOW() - INTERVAL '1 hour')`,
      [id, `s17-r2-batch-${randomUUID()}`]
    );
  }
  const sqlLog: string[] = [];
  const originalTransaction = f.db.withTransaction.bind(f.db);
  const spy = vi.spyOn(f.db, 'withTransaction').mockImplementation(function wrapped(workTx) {
    return originalTransaction((tx) => workTx({
      ...tx,
      query: async <R extends Record<string, unknown>>(sql: string, params?: unknown[]) => {
        sqlLog.push(sql);
        return tx.query<R>(sql, params);
      },
    }));
  });
  try {
    await reconcileAttentionService(f);
  } finally {
    spy.mockRestore();
  }
  const batchRows = await f.db.query<{ status: string }>(
    `SELECT status FROM code_sessions WHERE id = ANY($1::uuid[])`, [batchIds]
  );
  expect(batchRows).toHaveLength(25);
  expect(batchRows.every((row) => row.status === 'idle')).toBe(true);
  expect(sqlLog.length).toBeLessThan(40);
  console.log('[S17-R2][STALE-WAIT]', JSON.stringify({
    staleCases: stale.length, batchSessions: batchIds.length, batchSqlStatements: sqlLog.length,
    batchStatuses: [...new Set(batchRows.map((row) => row.status))],
  }));
}), 240_000);

/** S17 第二次限定回修二：有效当轮身份持旧来源键不得复活旧原单；真实新请求与同轮合法操作照常。 */
it('S17 回修二：有效当轮身份持旧来源键的提问/撤回不复活旧原单，真实新请求与同轮合法操作照常', async () => withAttentionFixture(async (f) => {
  const sessionId = await f.session();
  const oldApprovalId = randomUUID();
  const oldQuestionId = randomUUID();
  const oldApprovalReq = `s17-r2-old-apv-${randomUUID()}`;
  const oldQuestionReq = `s17-r2-old-q-${randomUUID()}`;
  const oldQuestionTitle = '归档前旧问题内容';
  const oldApprovalCmd = 'echo old-approval';
  await f.db.query(
    `INSERT INTO code_approvals (id, code_session_id, worker_req_id, action_type, command_text, status, scope, created_at)
     VALUES ($1, $2, $3, 'terminal_exec', $4, 'pending', 'inside', NOW() - INTERVAL '2 hours')`,
    [oldApprovalId, sessionId, oldApprovalReq, oldApprovalCmd]
  );
  await f.db.query(
    `INSERT INTO code_questions (id, code_session_id, req_id, title, questions_json, status, created_at)
     VALUES ($1, $2, $3, $4, '[]'::jsonb, 'pending', NOW() - INTERVAL '2 hours')`,
    [oldQuestionId, sessionId, oldQuestionReq, oldQuestionTitle]
  );
  expect((await f.request('POST', `/api/v1/code/sessions/${sessionId}/archive`)).statusCode).toBe(200);
  expect((await f.request('POST', `/api/v1/code/sessions/${sessionId}/unarchive`)).statusCode).toBe(200);
  const current = await f.activate(sessionId, '2');
  const owner = await f.client();
  const oldRound = { sessionId, clientMsgId: randomUUID(), runId: randomUUID(), dispatchSeq: '1' };
  const oldApprovalBefore = (await f.db.query<Record<string, unknown>>(
    `SELECT status, command_text, closed_reason, delivery_status, decided_at
       FROM code_approvals WHERE id = $1`, [oldApprovalId]
  ))[0];
  const oldQuestionBefore = (await f.db.query<Record<string, unknown>>(
    `SELECT status, title, req_id, answers_json, closed_reason, answered_at
       FROM code_questions WHERE id = $1`, [oldQuestionId]
  ))[0];
  const revisionBefore = (await f.snapshot()).revision;
  const ownerStart = owner.frames.length;

  // 旧轮身份帧已被现有轮次门禁丢弃。
  f.send('code.question.requested', {
    ...oldRound, reqId: oldQuestionReq, title: '旧轮重放提问', questions: [],
  });
  f.send('code.approval.withdrawn', { ...oldRound, workerReqId: oldApprovalReq, reason: '旧轮撤回' });
  const sentinelOneReq = `s17-r2-sentinel1-${randomUUID()}`;
  f.send('code.question.requested', {
    ...current, reqId: sentinelOneReq, title: '旧轮组顺序哨兵', questions: [],
  });
  const sentinelOne = await vi.waitFor(() => {
    const frame = owner.frames.slice(ownerStart).find(({ type, payload }) =>
      type === 'code.question.requested' && payload?.reqId === sentinelOneReq);
    expect(frame).toBeDefined();
    return frame!;
  }, { timeout: 5000 });
  expect(sentinelOne.payload).toMatchObject({
    reqId: sentinelOneReq, title: '旧轮组顺序哨兵', status: 'pending', cardClass: 'active',
  });
  expect((await f.snapshot()).revision).toBe((BigInt(revisionBefore) + 1n).toString());

  // 有效当轮身份引用截止点前的旧 reqId / workerReqId：不得改写、广播、提醒或推进版本。
  f.send('code.question.requested', {
    ...current, reqId: oldQuestionReq, title: '当前轮冒充旧提问', questions: [],
  });
  f.send('code.approval.withdrawn', { ...current, workerReqId: oldApprovalReq, reason: '当前轮撤回旧审批' });
  const sentinelTwoReq = `s17-r2-sentinel2-${randomUUID()}`;
  f.send('code.question.requested', {
    ...current, reqId: sentinelTwoReq, title: '当轮组顺序哨兵', questions: [{ id: 'q1', title: '新选择', options: [] }],
  });
  const sentinelTwo = await vi.waitFor(() => {
    const frame = owner.frames.slice(ownerStart).find(({ type, payload }) =>
      type === 'code.question.requested' && payload?.reqId === sentinelTwoReq);
    expect(frame).toBeDefined();
    return frame!;
  }, { timeout: 5000 });
  expect(sentinelTwo.payload).toMatchObject({
    reqId: sentinelTwoReq, title: '当轮组顺序哨兵', status: 'pending', cardClass: 'active',
  });
  expect(sentinelTwo.payload?.inactiveReason).toBeUndefined();
  expect((await f.snapshot()).revision).toBe((BigInt(revisionBefore) + 2n).toString());

  const oldOwnerFrames = owner.frames.slice(ownerStart).filter(({ type, payload }) =>
    (type === 'code.question.requested' && (
      payload?.reqId === oldQuestionReq ||
      payload?.title === oldQuestionTitle ||
      payload?.title === '当前轮冒充旧提问' ||
      payload?.title === '旧轮重放提问'
    )) ||
    (type === 'code.approval.resolved' && payload?.approvalId === oldApprovalId));
  expect(oldOwnerFrames).toEqual([]);
  expect((await f.db.query<Record<string, unknown>>(
    `SELECT status, command_text, closed_reason, delivery_status, decided_at
       FROM code_approvals WHERE id = $1`, [oldApprovalId]
  ))[0]).toEqual(oldApprovalBefore);
  expect((await f.db.query<Record<string, unknown>>(
    `SELECT status, title, req_id, answers_json, closed_reason, answered_at
       FROM code_questions WHERE id = $1`, [oldQuestionId]
  ))[0]).toEqual(oldQuestionBefore);

  const oldQuestionRead = await f.request('GET', `/api/v1/code/sessions/${sessionId}/questions`);
  expect(oldQuestionRead.statusCode).toBe(200);
  expect(oldQuestionRead.json().data.items).toEqual(expect.arrayContaining([expect.objectContaining({
    id: oldQuestionId, reqId: oldQuestionReq, title: oldQuestionTitle,
    status: 'pending', cardClass: 'history', inactiveReason: 'archived',
  })]));
  expect((await f.request('GET',
    `/api/v1/code/sessions/${sessionId}/questions?sourceId=${oldQuestionId}`
  )).json().data.items).toEqual([]);
  expect((await f.request('GET',
    `/api/v1/code/sessions/${sessionId}/questions?sourceId=${oldQuestionId}&status=pending`
  )).json().data.items).toEqual([]);
  const oldApprovalRead = await f.request('GET', `/api/v1/code/approvals?sessionId=${sessionId}`);
  expect(oldApprovalRead.statusCode).toBe(200);
  expect(oldApprovalRead.json().data.items).toEqual(expect.arrayContaining([expect.objectContaining({
    id: oldApprovalId, status: 'pending', cardClass: 'history', inactiveReason: 'archived',
  })]));
  expect((await f.request('GET',
    `/api/v1/code/approvals?sessionId=${sessionId}&sourceId=${oldApprovalId}`
  )).json().data.items).toEqual([]);
  expect((await f.request('GET',
    `/api/v1/code/approvals?sessionId=${sessionId}&sourceId=${oldApprovalId}&status=pending`
  )).json().data.items).toEqual([]);
  const inbox = await f.snapshot();
  expect(inbox.pending.map(({ sourceId }) => sourceId).sort()).toEqual(
    [sentinelOne.payload!.id, sentinelTwo.payload!.id].map(String).sort()
  );
  expect(inbox.counts.pendingCount).toBe(2);

  // 真实新提问可回答，响应显式 history。
  f.rpc.set('code.answer_question', () => ({}));
  const answer = await f.request('POST', `/api/v1/code/questions/${String(sentinelTwo.payload!.id)}/answer`, {
    answers: [{ questionId: 'q1', text: '新回答' }],
  });
  expect(answer.statusCode, answer.body).toBe(200);
  expect(answer.json().data).toMatchObject({
    id: sentinelTwo.payload!.id, status: 'answered', cardClass: 'history',
  });

  // 同轮真实新审批可正常撤回并广播；旧审批仍保持真实 pending。
  const newApprovalReq = `s17-r2-new-apv-${randomUUID()}`;
  f.send('code.approval.requested', {
    ...current, workerReqId: newApprovalReq, actionType: 'terminal_exec', commandText: 'echo new-approval',
  });
  const newApproval = await vi.waitFor(async () => {
    const rows = await f.db.query<{ id: string; status: string }>(
      `SELECT id, status FROM code_approvals WHERE code_session_id = $1 AND worker_req_id = $2`,
      [sessionId, newApprovalReq]
    );
    expect(rows[0]).toBeDefined();
    return rows[0]!;
  }, { timeout: 5000 });
  const ownerBeforeWithdraw = owner.frames.length;
  f.send('code.approval.withdrawn', { ...current, workerReqId: newApprovalReq, reason: '同轮合法撤回' });
  await vi.waitFor(async () => {
    const [row] = await f.db.query<{ status: string }>(
      `SELECT status FROM code_approvals WHERE id = $1`, [newApproval.id]
    );
    expect(row?.status).toBe('withdrawn');
  }, { timeout: 5000 });
  await vi.waitFor(() => expect(owner.frames.slice(ownerBeforeWithdraw).filter(({ type, payload }) =>
    type === 'code.approval.resolved' &&
    payload?.approvalId === newApproval.id && payload?.status === 'withdrawn')).toHaveLength(1), { timeout: 5000 });
  expect(await f.db.query<{ status: string }>(
    `SELECT status FROM code_approvals WHERE id = $1`, [oldApprovalId]
  )).toEqual([{ status: 'pending' }]);
  console.log('[S17-R2][OLD-SOURCE-KEYS]', JSON.stringify({
    oldQuestionId, oldApprovalId, sentinelOneId: sentinelOne.payload!.id, sentinelTwoId: sentinelTwo.payload!.id,
    newApprovalId: newApproval.id, revisionBefore, revisionAfter: (await f.snapshot()).revision,
    oldOwnerFrames: oldOwnerFrames.length,
  }));
}), 120_000);

/** S17 第 3 次回修一：原 CHECK 下撤回/决议审批后待答独立拦截，会话状态与运行身份同事务一致。 */
it('S17 第3次回修一：原 CHECK 下审批撤回与决议按真实运行身份整理，待答独立拦截且零约束错误', async () => withAttentionFixture(async (f) => {
  const stateOf = async (sessionId: string) => {
    const res = await f.request('GET', `/api/v1/code/sessions/${sessionId}/state`);
    expect(res.statusCode, res.body).toBe(200);
    return res.json().data as {
      session: { status: string; activeRunId: string | null };
      pendingApprovals: number; pendingQuestions: number; lastEventSeq: number;
    };
  };
  const rowOf = async (sessionId: string) => {
    const [row] = await f.db.query<{
      status: string; active_run_id: string | null; active_dispatch_seq: string | null;
      active_dispatch_client_msg_id: string | null; dispatch_stop_epoch: string; dispatch_stop_ack_epoch: string;
      updated_at_text: string;
    }>(
      `SELECT status, active_run_id, active_dispatch_seq::text AS active_dispatch_seq,
              active_dispatch_client_msg_id, COALESCE(dispatch_stop_epoch, 0)::text AS dispatch_stop_epoch,
              COALESCE(dispatch_stop_ack_epoch, 0)::text AS dispatch_stop_ack_epoch, updated_at::text AS updated_at_text
         FROM code_sessions WHERE id = $1`, [sessionId]
    );
    expect(row).toBeDefined();
    return row!;
  };
  const startTurn = async () => {
    const sessionId = await f.session();
    const clientMsgId = `s17-r3-first-${randomUUID()}`;
    const sent = await f.request('POST', `/api/v1/code/sessions/${sessionId}/messages`, {
      content: 'manager probe', clientMsgId,
    });
    expect(sent.statusCode, sent.body).toBe(201);
    const run = await vi.waitFor(() => {
      const frame = f.workerFrames.find((x) => x.type === 'code.run_turn' && x.payload?.clientMsgId === clientMsgId);
      expect(frame).toBeDefined();
      return frame!.payload as { dispatchSeq: string };
    }, { timeout: 5000 });
    const runId = randomUUID();
    const target = { sessionId, clientMsgId, runId, dispatchSeq: run.dispatchSeq };
    await f.stream({ ...target, kind: 'text', content: 'live', seq: 1 });
    await vi.waitFor(async () => expect((await stateOf(sessionId)).session.activeRunId).toBe(runId), { timeout: 5000 });
    return { sessionId, clientMsgId, runId, target };
  };
  const sendQuestion = async (target: Record<string, unknown>, title = 'Awaiting input') => {
    const reqId = `s17-r3-q-${randomUUID()}`;
    f.send('code.question.requested', {
      ...target, reqId, title, questions: [{ id: 'q1', title: 'Choose', options: [] }],
    });
    const row = await vi.waitFor(async () => {
      const rows = await f.db.query<{ id: string }>(
        `SELECT id FROM code_questions WHERE code_session_id = $1 AND req_id = $2`,
        [String(target.sessionId), reqId]
      );
      expect(rows[0]?.id).toBeTruthy();
      return rows[0]!;
    }, { timeout: 5000 });
    return { id: row.id, reqId };
  };
  const sendApproval = async (target: Record<string, unknown>) => {
    const workerReqId = `s17-r3-apv-${randomUUID()}`;
    f.send('code.approval.requested', {
      ...target, workerReqId, actionType: 'terminal_exec', commandText: 'echo demo',
    });
    const row = await vi.waitFor(async () => {
      const rows = await f.db.query<{ id: string }>(
        `SELECT id FROM code_approvals WHERE code_session_id = $1 AND worker_req_id = $2`,
        [String(target.sessionId), workerReqId]
      );
      expect(rows[0]?.id).toBeTruthy();
      return rows[0]!;
    }, { timeout: 5000 });
    return { id: row.id, workerReqId };
  };
  const resolvedFrames = (owner: { frames: Array<{ type: string; payload?: Record<string, unknown> }> },
    from: number, approvalId: string) => owner.frames.slice(from).filter(({ type, payload }) =>
      type === 'code.approval.resolved' && payload?.approvalId === approvalId);
  const withdrawAndAssertRunning = async (
    owner: { frames: Array<{ type: string; payload?: Record<string, unknown> }> },
    target: Record<string, unknown>,
    approval: { id: string; workerReqId: string },
    expected: { status: string; questions: number }
  ) => {
    const sessionId = String(target.sessionId);
    const before = await rowOf(sessionId);
    const ownerBefore = owner.frames.length;
    f.send('code.approval.withdrawn', { ...target, workerReqId: approval.workerReqId, reason: 'test withdrawal' });
    await vi.waitFor(async () => {
      const rows = await f.db.query<{ status: string }>(
        `SELECT status FROM code_approvals WHERE id = $1`, [approval.id]
      );
      expect(rows).toEqual([{ status: 'withdrawn' }]);
    }, { timeout: 5000 });
    const after = await rowOf(sessionId);
    expect(after).toMatchObject({
      status: expected.status, active_run_id: before.active_run_id,
      active_dispatch_seq: before.active_dispatch_seq,
      active_dispatch_client_msg_id: before.active_dispatch_client_msg_id,
      dispatch_stop_epoch: before.dispatch_stop_epoch, dispatch_stop_ack_epoch: before.dispatch_stop_ack_epoch,
    });
    const state = await stateOf(sessionId);
    expect(state).toMatchObject({
      session: { status: expected.status, activeRunId: before.active_run_id },
      pendingApprovals: 0, pendingQuestions: expected.questions,
    });
    await vi.waitFor(() => expect(resolvedFrames(owner, ownerBefore, approval.id)).toHaveLength(1), { timeout: 5000 });
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(resolvedFrames(owner, ownerBefore, approval.id)).toHaveLength(1);
    return after;
  };

  // 主管复现主序：真 HTTP 直发→当前轮新提问→同轮审批→撤回，立即核对运行身份与待答独立门禁。
  const main = await startTurn();
  const owner = await f.client();
  const mainIdentity = await rowOf(main.sessionId);
  expect(mainIdentity).toMatchObject({
    status: 'running', active_run_id: main.runId,
    active_dispatch_seq: String(main.target.dispatchSeq),
    active_dispatch_client_msg_id: main.clientMsgId,
  });
  const mainQuestion = await sendQuestion(main.target);
  await vi.waitFor(async () => expect((await stateOf(main.sessionId)).pendingQuestions).toBe(1), { timeout: 5000 });
  const controlId = `s17-r3-control-${randomUUID()}`;
  const control = await f.request('POST', `/api/v1/code/sessions/${main.sessionId}/messages`, {
    content: 'control', clientMsgId: controlId,
  });
  expect(control.statusCode).toBe(409);
  expect(control.json().error.code).toBe('PENDING_QUESTION');
  const mainApproval = await sendApproval(main.target);
  await vi.waitFor(async () => expect((await stateOf(main.sessionId)).session.status).toBe('waiting_approval'), { timeout: 5000 });
  const mainAfterIdentity = await withdrawAndAssertRunning(owner, main.target, mainApproval, { status: 'running', questions: 1 });
  expect((await f.request('GET', `/api/v1/code/sessions/${main.sessionId}/questions?status=pending`))
    .json().data.items).toEqual([expect.objectContaining({
      id: mainQuestion.id, reqId: mainQuestion.reqId, cardClass: 'active', status: 'pending',
    })]);
  const inboxAfterWithdraw = await f.snapshot();
  expect(inboxAfterWithdraw.pending.map(({ sourceId }) => sourceId)).toEqual([mainQuestion.id]);
  expect(inboxAfterWithdraw.counts.pendingCount).toBe(1);
  expect(await f.db.query(
    `SELECT settled_reason, COUNT(*)::int AS count FROM code_attention_events
      WHERE code_session_id = $1 AND kind = 'approval' AND source_id = $2
      GROUP BY settled_reason`, [main.sessionId, mainApproval.id]
  )).toEqual([{ settled_reason: 'source_invalid', count: 1 }]);
  for (const tag of ['direct', 'queue']) {
    const clientMsgId = `s17-r3-${tag}-${randomUUID()}`;
    const res = tag === 'direct'
      ? await f.request('POST', `/api/v1/code/sessions/${main.sessionId}/messages`, {
          content: 'after withdrawal', clientMsgId,
        })
      : await f.request('POST', `/api/v1/code/sessions/${main.sessionId}/send-queue`, {
          content: 'queue', clientMsgId,
        });
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json().error.code).toBe('PENDING_QUESTION');
  }
  expect(await f.db.query('SELECT COUNT(*)::int AS total FROM code_send_queue WHERE code_session_id = $1',
    [main.sessionId])).toEqual([{ total: 0 }]);
  expect(f.workerFrames.filter((x) => x.type === 'code.run_turn' &&
    x.payload?.sessionId === main.sessionId && x.payload?.clientMsgId !== main.clientMsgId)).toEqual([]);
  let periodic = 'ok';
  try { await reconcileAttentionService(f); } catch (error) {
    const err = error as { code?: string; constraint?: string };
    periodic = [err.code, err.constraint].join(':');
  }
  let restored = 'ok';
  try { await f.db.withTransaction((tx) => reconcileAttentionForRestore(tx)); } catch (error) {
    const err = error as { code?: string; constraint?: string };
    restored = [err.code, err.constraint].join(':');
  }
  expect({ periodic, restored }).toEqual({ periodic: 'ok', restored: 'ok' });
  expect(await rowOf(main.sessionId)).toMatchObject({
    status: 'running', active_run_id: mainAfterIdentity.active_run_id,
    active_dispatch_seq: mainAfterIdentity.active_dispatch_seq,
    active_dispatch_client_msg_id: mainAfterIdentity.active_dispatch_client_msg_id,
  });

  // 重复撤回零副作用：用新的真实提问哨兵确认顺序处理，会话更新时间/审批独立广播均不变化。
  const revisionBeforeRepeat = (await f.snapshot()).revision;
  const ownerBeforeRepeat = owner.frames.length;
  f.send('code.approval.withdrawn', { ...main.target, workerReqId: mainApproval.workerReqId, reason: 'repeat' });
  const sentinelQuestion = await sendQuestion(main.target, 'ordering sentinel');
  await vi.waitFor(async () => expect((await f.snapshot()).revision)
    .toBe((BigInt(revisionBeforeRepeat) + 1n).toString()), { timeout: 5000 });
  expect(await rowOf(main.sessionId)).toMatchObject({
    status: 'running', updated_at_text: mainAfterIdentity.updated_at_text,
  });
  expect(resolvedFrames(owner, ownerBeforeRepeat, mainApproval.id)).toEqual([]);

  // 原轮后续真实流与回答可用，且回答只结清本行、不制造运行身份或终态。
  const lastEventBefore = (await stateOf(main.sessionId)).lastEventSeq;
  await f.stream({ ...main.target, kind: 'text', content: 'live-2', seq: 2 });
  await vi.waitFor(async () => expect((await stateOf(main.sessionId)).lastEventSeq).toBeGreaterThan(lastEventBefore), { timeout: 5000 });
  f.rpc.set('code.answer_question', () => ({}));
  const answeredMain = await f.request('POST', `/api/v1/code/questions/${mainQuestion.id}/answer`, {
    answers: [{ questionId: 'q1', text: 'done' }],
  });
  expect(answeredMain.statusCode, answeredMain.body).toBe(200);
  expect(answeredMain.json().data).toMatchObject({ id: mainQuestion.id, status: 'answered', cardClass: 'history' });
  expect(await stateOf(main.sessionId)).toMatchObject({
    session: { status: 'running', activeRunId: main.runId }, pendingApprovals: 0, pendingQuestions: 1,
  });
  const answeredSentinel = await f.request('POST', `/api/v1/code/questions/${sentinelQuestion.id}/answer`, {
    answers: [{ questionId: 'q1', text: 'done' }],
  });
  expect(answeredSentinel.statusCode, answeredSentinel.body).toBe(200);
  expect(await stateOf(main.sessionId)).toMatchObject({
    session: { status: 'running', activeRunId: main.runId }, pendingApprovals: 0, pendingQuestions: 0,
  });
  expect(await rowOf(main.sessionId)).toMatchObject({
    status: 'running', active_run_id: main.runId,
    active_dispatch_seq: String(main.target.dispatchSeq), active_dispatch_client_msg_id: main.clientMsgId,
  });

  // 互换次序：先审批后提问，撤回审批后仍按真实运行回 running，且新待答继续拦截两条发送链。
  const swapped = await startTurn();
  const swappedApproval = await sendApproval(swapped.target);
  await vi.waitFor(async () => expect((await stateOf(swapped.sessionId)).session.status).toBe('waiting_approval'), { timeout: 5000 });
  const swappedQuestion = await sendQuestion(swapped.target);
  await vi.waitFor(async () => {
    const state = await stateOf(swapped.sessionId);
    expect({ a: state.pendingApprovals, q: state.pendingQuestions }).toEqual({ a: 1, q: 1 });
  }, { timeout: 5000 });
  await withdrawAndAssertRunning(owner, swapped.target, swappedApproval, { status: 'running', questions: 1 });
  for (const tag of ['direct', 'queue']) {
    const clientMsgId = `s17-r3-swapped-${tag}-${randomUUID()}`;
    const res = tag === 'direct'
      ? await f.request('POST', `/api/v1/code/sessions/${swapped.sessionId}/messages`, { content: 'x', clientMsgId })
      : await f.request('POST', `/api/v1/code/sessions/${swapped.sessionId}/send-queue`, { content: 'x', clientMsgId });
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json().error.code).toBe('PENDING_QUESTION');
  }
  expect(f.workerFrames.filter((x) => x.type === 'code.run_turn' &&
    x.payload?.sessionId === swapped.sessionId && x.payload?.clientMsgId !== swapped.clientMsgId)).toEqual([]);
  const answerSwapped = await f.request('POST', `/api/v1/code/questions/${swappedQuestion.id}/answer`, {
    answers: [{ questionId: 'q1', text: 'done' }],
  });
  expect(answerSwapped.statusCode, answerSwapped.body).toBe(200);
  expect(await stateOf(swapped.sessionId)).toMatchObject({
    session: { status: 'running', activeRunId: swapped.runId }, pendingApprovals: 0, pendingQuestions: 0,
  });

  // 先答后撤：回答时仍有活动审批保持 waiting_approval；撤回最后一个审批后回 running。
  const answerFirst = await startTurn();
  const answerFirstQuestion = await sendQuestion(answerFirst.target);
  const answerFirstApproval = await sendApproval(answerFirst.target);
  await vi.waitFor(async () => expect((await stateOf(answerFirst.sessionId)).session.status).toBe('waiting_approval'), { timeout: 5000 });
  const answeredBeforeWithdraw = await f.request('POST', `/api/v1/code/questions/${answerFirstQuestion.id}/answer`, {
    answers: [{ questionId: 'q1', text: 'first' }],
  });
  expect(answeredBeforeWithdraw.statusCode, answeredBeforeWithdraw.body).toBe(200);
  expect(await stateOf(answerFirst.sessionId)).toMatchObject({
    session: { status: 'waiting_approval' }, pendingApprovals: 1, pendingQuestions: 0,
  });
  await withdrawAndAssertRunning(owner, answerFirst.target, answerFirstApproval, { status: 'running', questions: 0 });

  // 尚有另一活动审批：撤回第一条后保持 waiting_approval，撤回最后一条才回 running，每条只广播一次。
  const twoApprovals = await startTurn();
  const firstApproval = await sendApproval(twoApprovals.target);
  const secondApproval = await sendApproval(twoApprovals.target);
  await vi.waitFor(async () => expect((await stateOf(twoApprovals.sessionId)).pendingApprovals).toBe(2), { timeout: 5000 });
  const ownerBeforeFirst = owner.frames.length;
  f.send('code.approval.withdrawn', { ...twoApprovals.target, workerReqId: firstApproval.workerReqId, reason: 'first' });
  await vi.waitFor(async () => {
    expect(await f.db.query('SELECT status FROM code_approvals WHERE id = $1', [firstApproval.id]))
      .toEqual([{ status: 'withdrawn' }]);
  }, { timeout: 5000 });
  expect(await stateOf(twoApprovals.sessionId)).toMatchObject({
    session: { status: 'waiting_approval' }, pendingApprovals: 1, pendingQuestions: 0,
  });
  await vi.waitFor(() => expect(resolvedFrames(owner, ownerBeforeFirst, firstApproval.id)).toHaveLength(1), { timeout: 5000 });
  expect(await rowOf(twoApprovals.sessionId)).toMatchObject({ status: 'waiting_approval' });
  const afterSecond = await withdrawAndAssertRunning(owner, twoApprovals.target, secondApproval, { status: 'running', questions: 0 });
  expect(afterSecond).toMatchObject({ status: 'running', active_run_id: twoApprovals.runId });
  expect(f.workerFrames.filter((x) => x.type === 'code.run_turn' &&
    x.payload?.sessionId === twoApprovals.sessionId && x.payload?.clientMsgId !== twoApprovals.clientMsgId)).toEqual([]);

  // 真实拒绝走同一整理器；无运行指针的合法遗留行拒绝后回 idle 而非伪造 running。
  const rejectedTurn = await startTurn();
  const rejectedApproval = await sendApproval(rejectedTurn.target);
  await vi.waitFor(async () => expect((await stateOf(rejectedTurn.sessionId)).session.status).toBe('waiting_approval'), { timeout: 5000 });
  const ownerBeforeReject = owner.frames.length;
  const rejected = await f.request('POST', `/api/v1/code/approvals/${rejectedApproval.id}/decision`, { decision: 'reject' });
  expect(rejected.statusCode, rejected.body).toBe(200);
  await vi.waitFor(async () => expect((await stateOf(rejectedTurn.sessionId)).session.status).toBe('running'), { timeout: 5000 });
  expect(await rowOf(rejectedTurn.sessionId)).toMatchObject({
    status: 'running', active_run_id: rejectedTurn.runId,
    active_dispatch_seq: String(rejectedTurn.target.dispatchSeq),
    active_dispatch_client_msg_id: rejectedTurn.clientMsgId,
  });
  expect(await stateOf(rejectedTurn.sessionId)).toMatchObject({ pendingApprovals: 0, pendingQuestions: 0 });
  await vi.waitFor(() => expect(resolvedFrames(owner, ownerBeforeReject, rejectedApproval.id)).toHaveLength(1), { timeout: 5000 });
  const legacyNoRun = await f.session();
  const legacyApprovalReq = `s17-r3-legacy-reject-${randomUUID()}`;
  const [legacyApproval] = await f.db.query<{ id: string }>(
    `INSERT INTO code_approvals (code_session_id, worker_req_id, action_type, status, scope, created_at)
     VALUES ($1, $2, 'terminal_exec', 'pending', 'inside', NOW()) RETURNING id`,
    [legacyNoRun, legacyApprovalReq]
  );
  await f.db.query(`UPDATE code_sessions SET status = 'waiting_approval' WHERE id = $1`, [legacyNoRun]);
  const legacyReject = await f.request('POST', `/api/v1/code/approvals/${legacyApproval!.id}/decision`, { decision: 'reject' });
  expect(legacyReject.statusCode, legacyReject.body).toBe(200);
  expect(await rowOf(legacyNoRun)).toMatchObject({
    status: 'idle', active_run_id: null, active_dispatch_seq: null, active_dispatch_client_msg_id: null,
  });

  // 真实断线：只有一个活动审批＋待答的等待会话由离线接管收口；真正离线直发被拒且无外发，重连恢复可用。
  const disconnectCase = await startTurn();
  await sendQuestion(disconnectCase.target);
  await sendApproval(disconnectCase.target);
  await vi.waitFor(async () => {
    const state = await stateOf(disconnectCase.sessionId);
    expect({ a: state.pendingApprovals, q: state.pendingQuestions }).toEqual({ a: 1, q: 1 });
  }, { timeout: 5000 });
  await f.disconnectWorker();
  await vi.waitFor(async () => expect((await rowOf(disconnectCase.sessionId)).status).toBe('interrupted_offline'), { timeout: 5000 });
  expect(await stateOf(disconnectCase.sessionId)).toMatchObject({ pendingApprovals: 0, pendingQuestions: 0 });
  const offlineId = `s17-r3-offline-${randomUUID()}`;
  const offlineSend = await f.request('POST', `/api/v1/code/sessions/${disconnectCase.sessionId}/messages`, {
    content: 'offline', clientMsgId: offlineId,
  });
  expect(offlineSend.statusCode).toBe(409);
  expect(offlineSend.json().error.code).toBe('WORKER_OFFLINE');
  expect(f.workerFrames.filter((x) => x.type === 'code.run_turn' && x.payload?.clientMsgId === offlineId)).toHaveLength(0);
  await f.connectWorker();
  expect(await rowOf(disconnectCase.sessionId)).toMatchObject({ status: 'interrupted_offline' });
  expect(f.workerFrames.filter((x) => x.type === 'code.run_turn' && x.payload?.clientMsgId === offlineId)).toHaveLength(0);

  console.log('[S17-R3][WITHDRAW]', JSON.stringify({
    mainApprovalId: mainApproval.id, mainQuestionId: mainQuestion.id,
    mainAfterWithdrawStatus: mainAfterIdentity.status, mainAfterWithdrawQuestions: 1,
    alternateApprovalStatuses: ['swapped', 'answer-first', 'two-approvals', 'reject'].map(() => 'ok'),
    disconnectAfterStatus: (await rowOf(disconnectCase.sessionId)).status,
  }));
}), 180_000);

/** S17 第 3 次回修二：原 CHECK 下合法遗留 waiting_approval＋新待答，有无运行指针与持久对账。 */
it('S17 第3次回修二：原 CHECK 下合法遗留等待＋新待答按真实运行指针纠正，直发回滚与单行/周期/重启/恢复一致', async () => withAttentionFixture(async (f) => {
  const stateOf = async (sessionId: string) => {
    const res = await f.request('GET', `/api/v1/code/sessions/${sessionId}/state`);
    expect(res.statusCode, res.body).toBe(200);
    return res.json().data as {
      session: { status: string; activeRunId: string | null };
      pendingApprovals: number; pendingQuestions: number;
    };
  };
  const rowOf = async (sessionId: string) => {
    const [row] = await f.db.query<{
      status: string; active_run_id: string | null; active_dispatch_seq: string | null;
      active_dispatch_client_msg_id: string | null; dispatch_stop_epoch: string; dispatch_stop_ack_epoch: string;
      messages: number;
    }>(
      `SELECT s.status, s.active_run_id, s.active_dispatch_seq::text AS active_dispatch_seq,
              s.active_dispatch_client_msg_id, COALESCE(s.dispatch_stop_epoch, 0)::text AS dispatch_stop_epoch,
              COALESCE(s.dispatch_stop_ack_epoch, 0)::text AS dispatch_stop_ack_epoch,
              (SELECT COUNT(*)::int FROM code_messages m WHERE m.code_session_id = s.id) AS messages
         FROM code_sessions s WHERE s.id = $1`, [sessionId]
    );
    expect(row).toBeDefined();
    return row!;
  };
  const legacyCase = async (withRun: boolean) => {
    const sessionId = await f.session();
    const questionId = randomUUID();
    const reqId = `s17-r3-legacy-q-${randomUUID()}`;
    await f.db.query(
      `INSERT INTO code_questions (id, code_session_id, req_id, title, questions_json, status, created_at)
       VALUES ($1, $2, $3, '合法遗留待答', '[]'::jsonb, 'pending', NOW())`,
      [questionId, sessionId, reqId]
    );
    if (withRun) {
      const runId = randomUUID();
      const clientMsgId = randomUUID();
      await f.db.query(
        `UPDATE code_sessions SET status = 'waiting_approval', active_run_id = $2,
                active_dispatch_seq = '1', active_dispatch_client_msg_id = $3 WHERE id = $1`,
        [sessionId, runId, clientMsgId]
      );
      return { sessionId, questionId, reqId, runId, clientMsgId };
    }
    await f.db.query(`UPDATE code_sessions SET status = 'waiting_approval' WHERE id = $1`, [sessionId]);
    return { sessionId, questionId, reqId, runId: null, clientMsgId: null };
  };
  const expectQuestionBlocked = async (sessionId: string, questionId: string) => {
    for (const tag of ['direct', 'queue']) {
      const clientMsgId = `s17-r3-legacy-${tag}-${randomUUID()}`;
      const res = tag === 'direct'
        ? await f.request('POST', `/api/v1/code/sessions/${sessionId}/messages`, { content: 'blocked', clientMsgId })
        : await f.request('POST', `/api/v1/code/sessions/${sessionId}/send-queue`, { content: 'blocked', clientMsgId });
      expect(res.statusCode, res.body).toBe(409);
      expect(res.json().error.code).toBe('PENDING_QUESTION');
      expect(f.workerFrames.filter((x) => x.type === 'code.run_turn' && x.payload?.clientMsgId === clientMsgId)).toEqual([]);
    }
    expect(await f.db.query('SELECT COUNT(*)::int AS total FROM code_send_queue WHERE code_session_id = $1', [sessionId]))
      .toEqual([{ total: 0 }]);
    expect((await f.request('GET', `/api/v1/code/sessions/${sessionId}/questions?status=pending`))
      .json().data.items).toEqual([expect.objectContaining({
        id: questionId, status: 'pending', cardClass: 'active',
      })]);
  };

  const [check] = await f.db.query<{ def: string; validated: boolean }>(
    `SELECT pg_get_constraintdef(oid) AS def, convalidated AS validated FROM pg_constraint
      WHERE conrelid = 'code_sessions'::regclass AND conname = 'code_sessions_status_check'`
  );
  expect(check).toMatchObject({ validated: true });
  expect(check!.def).not.toContain('waiting_question');

  // 有真实运行指针：直发 409 回滚保留 waiting_approval，独立周期对账才持久纠正为 running 并保留全部身份。
  const withRun = await legacyCase(true);
  const messagesBefore = (await rowOf(withRun.sessionId)).messages;
  await expectQuestionBlocked(withRun.sessionId, withRun.questionId);
  expect(await rowOf(withRun.sessionId)).toMatchObject({
    status: 'waiting_approval', active_run_id: withRun.runId,
    active_dispatch_seq: '1', active_dispatch_client_msg_id: withRun.clientMsgId,
  });
  await reconcileAttentionService(f);
  expect(await rowOf(withRun.sessionId)).toMatchObject({
    status: 'running', active_run_id: withRun.runId, active_dispatch_seq: '1',
    active_dispatch_client_msg_id: withRun.clientMsgId,
    dispatch_stop_epoch: '0', dispatch_stop_ack_epoch: '0', messages: messagesBefore,
  });
  expect(await stateOf(withRun.sessionId)).toMatchObject({
    session: { status: 'running', activeRunId: withRun.runId }, pendingApprovals: 0, pendingQuestions: 1,
  });
  await f.db.withTransaction((tx) => reconcileAttentionForRestore(tx));
  expect(await rowOf(withRun.sessionId)).toMatchObject({
    status: 'running', active_run_id: withRun.runId, active_dispatch_seq: '1',
    active_dispatch_client_msg_id: withRun.clientMsgId, messages: messagesBefore,
  });
  await expectQuestionBlocked(withRun.sessionId, withRun.questionId);

  // 无运行指针：单行走真实领取阻断（事务提交单会话对账）纠正为 idle，队列保留待处理且仍被新待答拦截。
  const noRun = await legacyCase(false);
  const noRunMessages = (await rowOf(noRun.sessionId)).messages;
  await expectQuestionBlocked(noRun.sessionId, noRun.questionId);
  expect(await rowOf(noRun.sessionId)).toMatchObject({
    status: 'waiting_approval', active_run_id: null, active_dispatch_seq: null, active_dispatch_client_msg_id: null,
  });
  const singleQueueId = `s17-r3-single-${randomUUID()}`;
  const [queuedItem] = await f.db.query<{ id: string }>(
    `INSERT INTO code_send_queue (code_session_id, client_msg_id, content, workflow_skill, position)
     VALUES ($1, $2, '单行阻断', 'auto', 1) RETURNING id`, [noRun.sessionId, singleQueueId]
  );
  expect(await f.bundle.codeSendDispatcher.dispatchAllIdle(100)).toBe(0);
  const singleOutcome = await f.bundle.codeSendDispatcher.dispatchNext(noRun.sessionId);
  expect(singleOutcome).toBe('blocked');
  expect(await f.bundle.codeSendDispatcher.dispatchAllIdle(100)).toBe(0);
  expect(await rowOf(noRun.sessionId)).toMatchObject({
    status: 'idle', active_run_id: null, active_dispatch_seq: null,
    active_dispatch_client_msg_id: null, dispatch_stop_epoch: '0', dispatch_stop_ack_epoch: '0',
    messages: noRunMessages,
  });
  expect(await f.db.query(
    `SELECT status, attempts::int AS attempts, lease_token, lease_transport_state
       FROM code_send_queue WHERE id = $1`, [queuedItem!.id]
  )).toEqual([{ status: 'queued', attempts: 0, lease_token: null, lease_transport_state: null }]);
  expect(f.workerFrames.filter((x) => x.type === 'code.run_turn' && x.payload?.clientMsgId === singleQueueId)).toEqual([]);
  expect((await f.request('GET', `/api/v1/code/sessions/${noRun.sessionId}/questions?status=pending`))
    .json().data.items).toEqual([expect.objectContaining({ id: noRun.questionId, status: 'pending', cardClass: 'active' })]);
  const afterSingleDirectId = `s17-r3-after-single-${randomUUID()}`;
  const afterSingleDirect = await f.request('POST', `/api/v1/code/sessions/${noRun.sessionId}/messages`, {
    content: 'still blocked by question', clientMsgId: afterSingleDirectId,
  });
  expect(afterSingleDirect.statusCode).toBe(409);
  expect(afterSingleDirect.json().error.code).toBe('PENDING_QUESTION');

  // 重启/启动对账、恢复对账分别独立纠正无运行指针遗留，且保持幂等与待答原单。
  const noRunPeriodic = await legacyCase(false);
  await reconcileAttentionService(f);
  expect(await rowOf(noRunPeriodic.sessionId)).toMatchObject({ status: 'idle', active_run_id: null });
  const noRunRestore = await legacyCase(false);
  await f.db.withTransaction((tx) => reconcileAttentionForRestore(tx));
  expect(await rowOf(noRunRestore.sessionId)).toMatchObject({ status: 'idle', active_run_id: null });
  const noRunStartup = await legacyCase(false);
  await f.restart();
  expect(await rowOf(withRun.sessionId)).toMatchObject({
    status: 'running', active_run_id: withRun.runId, active_dispatch_seq: '1',
    active_dispatch_client_msg_id: withRun.clientMsgId, messages: messagesBefore,
  });
  expect(await rowOf(noRunStartup.sessionId)).toMatchObject({ status: 'idle', active_run_id: null });
  await expectQuestionBlocked(noRunStartup.sessionId, noRunStartup.questionId);
  expect(await rowOf(noRunStartup.sessionId)).toMatchObject({ status: 'idle', active_run_id: null });
  const [afterRestartCheck] = await f.db.query<{ def: string; validated: boolean }>(
    `SELECT pg_get_constraintdef(oid) AS def, convalidated AS validated FROM pg_constraint
      WHERE conrelid = 'code_sessions'::regclass AND conname = 'code_sessions_status_check'`
  );
  expect(afterRestartCheck).toEqual(check);

  console.log('[S17-R3][LEGACY-WAIT]', JSON.stringify({
    withRunStatus: (await rowOf(withRun.sessionId)).status,
    noRunStatus: (await rowOf(noRun.sessionId)).status,
    singleOutcome,
    periodicStatus: (await rowOf(noRunPeriodic.sessionId)).status,
    restoreStatus: (await rowOf(noRunRestore.sessionId)).status,
    startupStatus: (await rowOf(noRunStartup.sessionId)).status,
  }));
}), 180_000);

/** S17 第 3 次回修三：25 会话合法遗留等待＋新待答的批量纠正、批回滚、游标重跑与有界 SQL。 */
it('S17 第3次回修三：25 会话合法遗留等待批量纠正支持批回滚、游标续跑、幂等与同批补录结清', async () => withAttentionFixture(async (f) => {
  const owner = await f.client();
  const batchIds: string[] = [];
  for (let index = 1; index <= 25; index += 1) {
    const id = `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
    batchIds.push(id);
    await f.db.query(
      `INSERT INTO code_sessions (id, project_id, agent_id, title, status)
       VALUES ($1, $2, 'codex', $3, 'waiting_approval')`,
      [id, f.projectId, `s17-r3-batch-${index}`]
    );
    await f.db.query(
      `INSERT INTO code_questions (id, code_session_id, req_id, title, questions_json, status, created_at)
       VALUES ($1, $2, $3, '批量待答', '[]'::jsonb, 'pending', NOW())`,
      [randomUUID(), id, `s17-r3-batch-q-${index}`]
    );
    if (index % 2 === 0) {
      await f.db.query(
        `UPDATE code_sessions SET active_run_id = $2, active_dispatch_seq = '1',
                active_dispatch_client_msg_id = $3 WHERE id = $1`,
        [id, randomUUID(), randomUUID()]
      );
    }
  }
  // 同批补录：活动审批缺投影时正常补入事件；同批结清：截止前旧 pending 的未结清事件按归档结清但原行保持 pending。
  const backfillSession = `00000000-0000-4000-8000-000000000101`;
  const backfillApprovalId = randomUUID();
  await f.db.query(
    `INSERT INTO code_sessions (id, project_id, agent_id, title, status)
     VALUES ($1, $2, 'codex', 's17-r3-backfill', 'idle')`, [backfillSession, f.projectId]
  );
  await f.db.query(
    `INSERT INTO code_approvals (id, code_session_id, worker_req_id, action_type, status, scope, created_at)
     VALUES ($1, $2, $3, 'file_write', 'pending', 'inside', NOW())`,
    [backfillApprovalId, backfillSession, `s17-r3-backfill-apv-${randomUUID()}`]
  );
  const settleSession = `00000000-0000-4000-8000-000000000102`;
  await f.db.query(
    `INSERT INTO code_sessions (id, project_id, agent_id, title, status)
     VALUES ($1, $2, 'codex', 's17-r3-settle', 'idle')`, [settleSession, f.projectId]
  );
  expect((await f.request('POST', `/api/v1/code/sessions/${settleSession}/archive`)).statusCode).toBe(200);
  expect((await f.request('POST', `/api/v1/code/sessions/${settleSession}/unarchive`)).statusCode).toBe(200);
  const oldApprovalId = randomUUID();
  const oldApprovalReq = `s17-r3-old-apv-${randomUUID()}`;
  await f.db.query(
    `INSERT INTO code_approvals (id, code_session_id, worker_req_id, action_type, status, scope, created_at)
     SELECT $1, s.id, $2, 'file_write', 'pending', 'inside', s.attention_archived_through_at - INTERVAL '1 hour'
       FROM code_sessions s WHERE s.id = $3`, [oldApprovalId, oldApprovalReq, settleSession]
  );
  const settleEventId = randomUUID();
  await f.db.query(
    `INSERT INTO code_attention_events
       (id, owner_user_id, code_session_id, kind, source_key, source_id, occurred_at)
     SELECT $1::uuid, $2::uuid, s.id, 'approval', 'approval:' || $3::text, $3::uuid,
            s.attention_archived_through_at - INTERVAL '1 hour'
       FROM code_sessions s WHERE s.id = $4::uuid`, [settleEventId, f.ownerId, oldApprovalId, settleSession]
  );
  const framesBefore = f.workerFrames.length;
  const ownerBefore = owner.frames.length;

  // 批事务内注入失败：整批回滚，会话仍为 waiting_approval、无投影/事件落盘，游标不推进。
  const service = new CodeAttentionService(
    f.db, f.bundle.clientHub,
    (sessionId, work) => withCodeSessionDispatch(f.db, sessionId, work)
  );
  const runReconcile = () => (service as unknown as { reconcile(options?: { maxSessions?: number }): Promise<void> })
    .reconcile({ maxSessions: 100 });
  const originalTransaction = f.db.withTransaction.bind(f.db);
  let injected = false;
  const failedSql: string[] = [];
  const failSpy = vi.spyOn(f.db, 'withTransaction').mockImplementation(function wrapped(work) {
    return originalTransaction(async (tx) => work({
      ...tx,
      query: async <R extends Record<string, unknown>>(sql: string, params?: unknown[]) => {
        failedSql.push(sql);
        if (!injected && sql.includes('UPDATE code_sessions s SET status = v.next_status')) {
          injected = true;
          throw Object.assign(new Error('injected batch failure'), { code: 'XX000' });
        }
        return tx.query<R>(sql, params);
      },
    }));
  });
  try {
    await expect(runReconcile()).rejects.toThrow('injected batch failure');
  } finally {
    failSpy.mockRestore();
  }
  expect(injected).toBe(true);
  expect(await f.db.query<{ status: string }>(
    `SELECT status FROM code_sessions WHERE id = ANY($1::uuid[]) ORDER BY id`, [batchIds]
  )).toEqual(batchIds.map(() => ({ status: 'waiting_approval' })));
  expect(await f.db.query(
    `SELECT id FROM code_attention_events WHERE code_session_id = ANY($1::uuid[])`, [batchIds]
  )).toEqual([]);
  expect(await f.db.query('SELECT settled_at FROM code_attention_events WHERE id = $1', [settleEventId]))
    .toEqual([{ settled_at: null }]);
  expect(f.workerFrames.slice(framesBefore).filter(({ type }) => type === 'code.run_turn')).toEqual([]);

  // 同一服务实例重跑：游标未因失败推进，成功纠正 25 会话并补录/结清同批来源，SQL 有界。
  const retrySql: string[] = [];
  const spy = vi.spyOn(f.db, 'withTransaction').mockImplementation(function wrapped(work) {
    return originalTransaction((tx) => work({
      ...tx,
      query: async <R extends Record<string, unknown>>(sql: string, params?: unknown[]) => {
        retrySql.push(sql);
        return tx.query<R>(sql, params);
      },
    }));
  });
  try {
    await runReconcile();
  } finally {
    spy.mockRestore();
  }
  const rows = await f.db.query<{ id: string; status: string }>(
    `SELECT id::text AS id, status FROM code_sessions WHERE id = ANY($1::uuid[]) ORDER BY id`, [batchIds]
  );
  expect(rows).toEqual(batchIds.map((id, index) => ({
    id, status: (index + 1) % 2 === 0 ? 'running' : 'idle',
  })));
  for (const id of batchIds) {
    expect((await f.request('GET', `/api/v1/code/sessions/${id}/questions?status=pending`))
      .json().data.items).toHaveLength(1);
  }
  expect(await f.db.query(
    `SELECT source_id::text AS source_id FROM code_attention_events
      WHERE code_session_id = $1 AND kind = 'approval'`, [backfillSession]
  )).toEqual([{ source_id: backfillApprovalId }]);
  expect(await f.db.query(
    `SELECT settled_reason FROM code_attention_events WHERE id = $1`, [settleEventId]
  )).toEqual([{ settled_reason: 'archived' }]);
  expect(await f.db.query('SELECT status FROM code_approvals WHERE id = $1', [oldApprovalId]))
    .toEqual([{ status: 'pending' }]);
  expect(retrySql.length).toBeLessThan(40);
  expect(f.workerFrames.slice(framesBefore).filter(({ type }) => type === 'code.run_turn')).toEqual([]);

  // 重跑幂等：状态、事件数量、结算与版本不再变化，零新帧。
  const revisionBefore = (await f.snapshot()).revision;
  const eventCountBefore = (await f.db.query<{ count: number }>(
    `SELECT COUNT(*)::int AS count FROM code_attention_events WHERE code_session_id = ANY($1::uuid[])`, [batchIds]
  ))[0]!.count;
  const ownerBeforeIdempotent = owner.frames.length;
  await runReconcile();
  expect(await f.db.query<{ id: string; status: string }>(
    `SELECT id::text AS id, status FROM code_sessions WHERE id = ANY($1::uuid[]) ORDER BY id`, [batchIds]
  )).toEqual(rows);
  expect((await f.db.query<{ count: number }>(
    `SELECT COUNT(*)::int AS count FROM code_attention_events WHERE code_session_id = ANY($1::uuid[])`, [batchIds]
  ))[0]!.count).toBe(eventCountBefore);
  expect((await f.snapshot()).revision).toBe(revisionBefore);
  expect(owner.frames.slice(ownerBeforeIdempotent).filter(({ type }) =>
    type === 'code.attention.changed' || type === 'code.stream' ||
    type.startsWith('code.approval.') || type.startsWith('code.question.'))).toEqual([]);
  expect(owner.frames.slice(ownerBefore).filter(({ type }) => type === 'code.run_turn')).toEqual([]);

  console.log('[S17-R3][BATCH]', JSON.stringify({
    sessions: batchIds.length, rolledBackSql: failedSql.length,
    retrySqlStatements: retrySql.length, statuses: [...new Set(rows.map((row) => row.status))],
    eventsAfterRetry: eventCountBefore, idempotentRevision: revisionBefore,
    backfillEvents: 1, settledOldApprovalReason: 'archived',
  }));
}), 180_000);
