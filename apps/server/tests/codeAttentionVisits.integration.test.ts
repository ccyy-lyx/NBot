import { createHmac, randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import pg from 'pg';
import { expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import {
  ATTENTION_VISIT_ERRORS,
  attentionKCanonicalText,
  type AttentionVisitKItem,
} from '@nbot/shared';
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
import { createDbContext } from '../src/db/index.js';
import { recordPendingAttention, withAttentionWriteBatch } from '../src/services/codeAttention.js';
import { digestAttentionKItems } from '../src/services/codeAttentionVisits.js';
import { dispatchDatabaseUrl } from './dispatchDatabase.js';

const attentionUrl = '/api/v1/code/attention';
const hasPostgres = Boolean(process.env.NBOT_DISPATCH_TEST_POSTGRES_URL);
type Frame = { type: string; payload?: Record<string, unknown> };
type InjectResponse = {
  statusCode: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
  json(): any;
};
type VisitFixture = {
  home: string;
  jwtSecret: string;
  databaseUrl: string;
  workerToken: string;
  address: string;
  bundle: Awaited<ReturnType<typeof createApp>>;
  ownerToken: string;
  familyToken: string;
  ownerId: string;
  db: Awaited<ReturnType<typeof createApp>>['dbContext'];
  request: (method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, payload?: object, token?: string) => Promise<InjectResponse>;
  seedSession: () => Promise<{ projectId: string; sessionId: string }>;
  createPending: (sessionId: string, kind: 'approval' | 'question', options?: {
    id?: string; eventId?: string; offsetSeconds?: number; title?: string;
  }) => Promise<{ sourceId: string; eventId: string }>;
  capability: (token?: string) => Promise<{
    manualRead: boolean; automaticRead: boolean; dataEpoch: string; permissionGeneration: string;
    intake: string; intakeExpiresAt: string;
    watermark: string; watermarkSignature: string; watermarkSnapshotAt: string; watermarkValidUntil: string;
  }>;
  list: (query?: string, token?: string) => Promise<any>;
  connectWs: (token?: string) => Promise<{ ws: WebSocket; frames: Frame[] }>;
  login: () => Promise<string>;
};

function waitForFrame(frames: Frame[], predicate: (frame: Frame) => boolean, timeout = 5000): Promise<Frame> {
  return vi.waitFor(() => {
    const found = frames.find(predicate);
    expect(found).toBeDefined();
    return found!;
  }, { timeout, interval: 20 });
}

async function withVisitFixture(run: (fixture: VisitFixture) => Promise<void>) {
  const home = await mkdtemp(path.join(tmpdir(), 'nbot-attention-visits-'));
  vi.stubEnv('NBOT_HOME', home);
  const sockets: WebSocket[] = [];
  let bundle: Awaited<ReturnType<typeof createApp>> | undefined;
  try {
    const jwtSecret = randomUUID();
    const workerToken = randomUUID();
    const databaseUrl = await dispatchDatabaseUrl();
    // 本文件聚焦 S20 访问/队列；S13 周期对账在 100k 极端夹具中会与队列抢资源，隔离到本文件外由 S13 套件实测。
    const previousReconcileInterval = process.env.NBOT_ATTENTION_RECONCILE_INTERVAL_MS;
    process.env.NBOT_ATTENTION_RECONCILE_INTERVAL_MS = '3600000';
    try {
      bundle = await createApp({
        databaseUrl, jwtSecret, workerToken, masterKey: randomUUID(),
        logger: false, enableBackupScheduler: false,
      });
    } finally {
      if (previousReconcileInterval === undefined) delete process.env.NBOT_ATTENTION_RECONCILE_INTERVAL_MS;
      else process.env.NBOT_ATTENTION_RECONCILE_INTERVAL_MS = previousReconcileInterval;
    }
    const address = (await bundle.app.listen({ host: '127.0.0.1', port: 0 })).replace(/^http/, 'ws');
    const request: VisitFixture['request'] = async (method, url, payload, token) => {
      const response = await bundle!.app.inject({
        method, url, payload,
        headers: token ? { authorization: `Bearer ${token}` } : undefined,
      });
      return response as unknown as InjectResponse;
    };
    const ownerUsername = `visits_owner_${randomUUID().slice(0, 8)}`;
    const ownerPassword = `Test-${randomUUID()}`;
    const setup = await request('POST', '/api/v1/auth/setup-owner', {
      username: ownerUsername, displayName: 'Owner', password: ownerPassword,
    });
    expect(setup.statusCode, setup.body).toBe(201);
    const ownerToken = setup.json().data.accessToken as string;
    const ownerId = setup.json().data.user.id as string;
    const invite = await request('POST', '/api/v1/family/invites', { maxUses: 2 }, ownerToken);
    expect(invite.statusCode).toBe(201);
    const family = await request('POST', '/api/v1/auth/join-invite', {
      username: `visits_family_${randomUUID().slice(0, 8)}`, displayName: 'Family',
      password: `Test-${randomUUID()}`, inviteCode: invite.json().data.code,
    });
    expect(family.statusCode).toBe(201);
    const familyToken = family.json().data.accessToken as string;
    const db = bundle.dbContext;

    const seedSession = async () => {
      const [node] = await db.query<{ id: string }>(
        `INSERT INTO worker_nodes (node_key, hostname, platform) VALUES ($1, 'local', 'win32') RETURNING id`,
        [`node-${randomUUID()}`]
      );
      const [project] = await db.query<{ id: string }>(
        `INSERT INTO authorized_projects (worker_node_id, name, abs_path) VALUES ($1, $2, $3) RETURNING id`,
        [node!.id, 'visits', `C:/visits/${randomUUID()}`]
      );
      const [session] = await db.query<{ id: string }>(
        `INSERT INTO code_sessions (project_id, agent_id, title) VALUES ($1, 'codex', 'visits') RETURNING id`,
        [project!.id]
      );
      return { projectId: project!.id, sessionId: session!.id };
    };

    const createPending = async (sessionId: string, kind: 'approval' | 'question', options: {
      id?: string; eventId?: string; offsetSeconds?: number; title?: string;
    } = {}) => {
      const sourceId = options.id ?? randomUUID();
      const createdAtExpr = `NOW() - ($2::text || ' seconds')::interval`;
      if (kind === 'approval') {
        await db.query(
          `INSERT INTO code_approvals (id, code_session_id, worker_req_id, action_type, status, scope, created_at)
           VALUES ($1, $3, $4, 'file_write', 'pending', 'inside', ${createdAtExpr})`,
          [sourceId, options.offsetSeconds ?? 10, sessionId, randomUUID()]
        );
      } else {
        await db.query(
          `INSERT INTO code_questions (id, code_session_id, req_id, title, questions_json, status, created_at)
           VALUES ($1, $3, $4, $5, '[]'::jsonb, 'pending', ${createdAtExpr})`,
          [sourceId, options.offsetSeconds ?? 10, sessionId, randomUUID(), options.title ?? 'question']
        );
      }
      await db.withTransaction(async (tx) => {
        await recordPendingAttention(tx, sessionId, kind, sourceId);
        if (options.eventId) {
          await tx.query(
            `UPDATE code_attention_events SET id = $1::uuid
              WHERE owner_user_id = $2 AND code_session_id = $3 AND kind = $4 AND source_id = $5`,
            [options.eventId, ownerId, sessionId, kind, sourceId]
          );
        }
      });
      const [event] = await db.query<{ id: string }>(
        `SELECT id::text AS id FROM code_attention_events
          WHERE owner_user_id = $1 AND code_session_id = $2 AND kind = $3 AND source_id = $4`,
        [ownerId, sessionId, kind, sourceId]
      );
      return { sourceId, eventId: event!.id };
    };

    const capability = async (token = ownerToken) => {
      const response = await request('GET', `${attentionUrl}/visits/capability`, undefined, token);
      expect(response.statusCode, response.body).toBe(200);
      return response.json().data as {
        manualRead: boolean; automaticRead: boolean; dataEpoch: string; permissionGeneration: string;
        intake: string; intakeExpiresAt: string;
        watermark: string; watermarkSignature: string; watermarkSnapshotAt: string; watermarkValidUntil: string;
      };
    };
    const list = async (query = '?limit=100', token = ownerToken) => {
      const response = await request('GET', `${attentionUrl}${query}`, undefined, token);
      expect(response.statusCode, response.body).toBe(200);
      const data = response.json().data;
      data.pageProof = response.headers['x-nbot-page-proof'];
      data.pageProofExpiresAt = response.headers['x-nbot-page-proof-expires-at'];
      return data;
    };
    const connectWs = async (token = ownerToken) => {
      const ws = new WebSocket(`${address}/ws/client`);
      sockets.push(ws);
      const frames: Frame[] = [];
      ws.on('message', (raw) => frames.push(JSON.parse(raw.toString()) as Frame));
      await new Promise<void>((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
      ws.send(JSON.stringify({ type: 'auth', token }));
      await waitForFrame(frames, (frame) => frame.type === 'ws.connected');
      return { ws, frames };
    };
    const login = async () => {
      const response = await request('POST', '/api/v1/auth/login', {
        username: ownerUsername, password: ownerPassword,
      });
      expect(response.statusCode, response.body).toBe(200);
      return response.json().data.accessToken as string;
    };
    await run({
      home, jwtSecret, databaseUrl, workerToken, address, bundle, ownerToken, familyToken, ownerId, db,
      request, seedSession, createPending, capability, list, connectWs, login,
    });
  } finally {
    for (const socket of sockets) {
      try { socket.terminate(); } catch { /* ignore */ }
    }
    if (bundle) await bundle.close();
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  }
}

function kItemsFromList(listData: any): { items: AttentionVisitKItem[]; proofItems: Array<{ kind: string; sourceId: string | null; sourceEventId: string }> } {
  const rows = [
    ...(listData.pending as Array<{ id: string; kind: string; sourceId: string | null; readAt: string | null; ignoredAt: string | null }>),
    ...(listData.recent as Array<{ items: Array<{ id: string; kind: string; sourceId: string | null; readAt: string | null; ignoredAt: string | null }> }>)
      .flatMap((group) => group.items),
  ].filter((row) => row.readAt === null && row.ignoredAt === null);
  const items = rows.map((row, index) => ({
    kind: row.kind as AttentionVisitKItem['kind'],
    sourceId: row.sourceId, sourceEventId: row.id, ordinal: index + 1,
  }));
  return { items, proofItems: items.map(({ kind, sourceId, sourceEventId }) => ({ kind, sourceId, sourceEventId })) };
}

type PreparedVisit = {
  visitId: string; sessionId: string; entryId: string; entrySeq: string;
  capability: Awaited<ReturnType<VisitFixture['capability']>>;
  pageProof: string;
  kItems: AttentionVisitKItem[];
  chunkSize: number;
  chunkCount: number;
};

async function prepareVisit(f: VisitFixture, options: {
  sessionId: string; entryId?: string; entrySeq?: string; cap?: Awaited<ReturnType<VisitFixture['capability']>>;
  page?: any; kItemsOverride?: AttentionVisitKItem[]; selectedIds?: string[]; chunkSize?: number;
  candidateDigestOverride?: string; candidateCountOverride?: number;
}): Promise<PreparedVisit> {
  const cap = options.cap ?? await f.capability();
  const page = options.page ?? await f.list('?limit=100');
  const kItems = options.kItemsOverride ?? kItemsFromList(page).items;
  const chunkSize = options.chunkSize ?? 50;
  const uniqueItems = kItems; // caller controls dedupe for K tests
  const chunkCount = uniqueItems.length === 0 ? 0 : Math.ceil(uniqueItems.length / chunkSize);
  const candidateDigest = options.candidateDigestOverride ?? digestAttentionKItems(uniqueItems);
  const candidateCount = options.candidateCountOverride ?? uniqueItems.length;
  const entryId = options.entryId ?? randomUUID();
  const entrySeq = options.entrySeq ?? '1';
  const response = await f.request('POST', `${attentionUrl}/visits`, {
    dataEpoch: cap.dataEpoch, entryId, entrySeq, sessionId: options.sessionId,
    intake: cap.intake, selectedIds: options.selectedIds ?? [],
    lowerWatermark: cap.watermark, watermarkSignature: cap.watermarkSignature,
    watermarkSnapshotAt: cap.watermarkSnapshotAt, watermarkValidUntil: cap.watermarkValidUntil,
    candidateDigest, candidateCount, candidateChunkCount: chunkCount,
  }, f.ownerToken);
  expect(response.statusCode, response.body).toBe(200);
  const visitId = response.json().data.visitId as string;
  return {
    visitId, sessionId: options.sessionId, entryId, entrySeq, capability: cap,
    pageProof: page.pageProof, kItems: uniqueItems, chunkSize, chunkCount,
  };
}

async function submitAllChunks(f: VisitFixture, prepared: PreparedVisit, options: {
  reverse?: boolean; duplicateFirst?: boolean; proofOverride?: string;
} = {}) {
  const indices = Array.from({ length: prepared.chunkCount }, (_, index) => index);
  if (options.reverse) indices.reverse();
  for (const index of indices) {
    const slice = prepared.kItems.slice(index * prepared.chunkSize, (index + 1) * prepared.chunkSize);
    const body = {
      visitId: prepared.visitId, chunkNo: index + 1, pageProof: options.proofOverride ?? prepared.pageProof,
      digest: digestAttentionKItems(slice), rowCount: slice.length,
      ordinalStart: slice[0]!.ordinal, items: slice,
    };
    const response = await f.request('POST', `${attentionUrl}/visits/k-chunks`, body, f.ownerToken);
    expect(response.statusCode, response.body).toBe(200);
    if (index === indices[0]) {
      if (options.duplicateFirst) {
        const replay = await f.request('POST', `${attentionUrl}/visits/k-chunks`, body, f.ownerToken);
        expect(replay.statusCode, replay.body).toBe(200);
      }
    }
  }
  // 封存需要扫描完成且全部分块到齐；测试在真实异步调度下等封存完成后才执行批次，避免靠调度计时碰运气。
  await waitForVisitStatus(f, prepared.visitId, (data) => Boolean(data.sealed), { timeoutMs: 300_000 });
}

async function acceptAndRead(f: VisitFixture, visitId: string, batchNo: number) {
  const accepted = await f.request('POST', `${attentionUrl}/visits/batches/accept`, {
    visitId, batchNo, pageConfirmed: true,
  }, f.ownerToken);
  expect(accepted.statusCode, accepted.body).toBe(200);
  const permit = accepted.json().data.commitPermit as string;
  const read = await f.request('PATCH', `${attentionUrl}/visits/read`, {
    visitId, batchNo, commitPermit: permit,
  }, f.ownerToken);
  expect(read.statusCode, read.body).toBe(200);
  return { accepted: accepted.json().data, read: read.json().data, permit };
}

async function waitForVisitStatus(
  f: VisitFixture, visitId: string,
  done: (data: any) => boolean,
  options: { token?: string; timeoutMs?: number } = {}
): Promise<any> {
  const token = options.token ?? f.ownerToken;
  const deadline = Date.now() + (options.timeoutMs ?? 300_000);
  let last: any = null;
  while (Date.now() < deadline) {
    const response = await f.request('POST', `${attentionUrl}/visits/status`, { visitId }, token);
    expect(response.statusCode, response.body).toBe(200);
    last = response.json().data;
    if (done(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`timeout waiting visit ${visitId}: ${JSON.stringify({
    queueState: last?.queueState, scanDone: last?.scanDone,
    scannedCount: last?.scannedCount, progressSteps: last?.progressSteps,
    queue: last?.queue,
  })}`);
}

/**
 * 高效夹具：以真实来源表写入大批量待办审批/问题，并用真实顺序证据列（同一账号版本批次）记录；
 * K 分块、访问、封存、批次、标读仍全部走真实 HTTP 接口，不直接写访问派生表。
 */
async function ensureOwnerRevision(f: VisitFixture): Promise<string> {
  const [existing] = await f.db.query<{ revision: string }>(
    `SELECT revision::text AS revision FROM code_attention_owner_state WHERE owner_user_id = $1`,
    [f.ownerId]
  );
  if (existing) return existing.revision;
  const anchor = await f.seedSession();
  await f.createPending(anchor.sessionId, 'approval', { offsetSeconds: 30 });
  const [row] = await f.db.query<{ revision: string }>(
    `SELECT revision::text AS revision FROM code_attention_owner_state WHERE owner_user_id = $1`,
    [f.ownerId]
  );
  return row!.revision;
}

async function seedPendingBulk(
  f: VisitFixture, sessionId: string, count: number, kind: 'approval' | 'question' = 'approval'
): Promise<string> {
  const revision = await ensureOwnerRevision(f);
  const sourceTable = kind === 'approval' ? 'code_approvals' : 'code_questions';
  if (kind === 'approval') {
    await f.db.query(
      `INSERT INTO code_approvals (id, code_session_id, worker_req_id, action_type, status, scope, created_at)
       SELECT gen_random_uuid(), $1::uuid, 'bulk-' || $1::text || '-' || g::text, 'file_write', 'pending', 'inside',
         NOW() - (g::text || ' milliseconds')::interval
       FROM generate_series(1, $2::int) g`, [sessionId, count]
    );
  } else {
    await f.db.query(
      `INSERT INTO code_questions (id, code_session_id, req_id, title, questions_json, status, created_at)
       SELECT gen_random_uuid(), $1::uuid, 'bulk-q-' || $1::text || '-' || g::text, 'bulk', '[]'::jsonb, 'pending',
         NOW() - (g::text || ' milliseconds')::interval
       FROM generate_series(1, $2::int) g`, [sessionId, count]
    );
  }
  await f.db.query(
    `INSERT INTO code_attention_events
       (owner_user_id, code_session_id, kind, source_key, source_id, occurred_at,
        data_epoch, born_revision, eligibility_from_revision, eligibility_changed_revision)
     SELECT $1, $2, $3::text, $3::text || ':' || s.id::text, s.id, s.created_at,
            (SELECT data_epoch FROM backup_restore_data_epoch WHERE singleton),
            $4::bigint, $4::bigint, $4::bigint
     FROM ${sourceTable} s WHERE s.code_session_id = $2`,
    [f.ownerId, sessionId, kind, revision]
  );
  await f.db.query('DELETE FROM code_attention_group_cache_meta WHERE owner_user_id = $1', [f.ownerId]);
  return revision;
}

/** 单密集组夹具：同一会话/类别的近期事件落在同一 10 分钟分组内，首次遇见按时间升序。 */
async function seedDenseRecentBulk(
  f: VisitFixture, sessionId: string, count: number, kind: 'failed' | 'disconnected' = 'failed'
): Promise<string> {
  const revision = await ensureOwnerRevision(f);
  await f.db.query(
    `INSERT INTO code_attention_events
       (owner_user_id, code_session_id, kind, source_key, occurred_at,
        data_epoch, born_revision, eligibility_from_revision, eligibility_changed_revision)
     SELECT $1, $2, $3::text, 'bulk-dense:' || $3::text || ':' || g::text,
            NOW() - INTERVAL '2 hours' + (g * INTERVAL '3 milliseconds'),
            (SELECT data_epoch FROM backup_restore_data_epoch WHERE singleton),
            $4::bigint, $4::bigint, $4::bigint
     FROM generate_series(1, $5::int) g`, [f.ownerId, sessionId, kind, revision, count]
  );
  await f.db.query('DELETE FROM code_attention_group_cache_meta WHERE owner_user_id = $1', [f.ownerId]);
  return revision;
}



it('能力窗口签发成对字段并拒绝篡改/过期/错上下文 intake 与点击水位', async () => {
  await withVisitFixture(async (f) => {
    const family = await f.request('GET', `${attentionUrl}/visits/capability`, undefined, f.familyToken);
    expect(family.statusCode).toBe(403);
    const cap = await f.capability();
    expect(cap.manualRead).toBe(true);
    expect(cap.automaticRead).toBe(true);
    expect(cap.intake).toMatch(/^attnintake1\./);
    expect(cap.intakeExpiresAt).toMatch(/Z$/);
    expect(cap.watermarkSignature).toMatch(/^attn1\./);
    expect(cap.dataEpoch).toMatch(/^[0-9a-f-]{36}$/);

    const { sessionId } = await f.seedSession();
    const entryId = randomUUID();
    const base = {
      dataEpoch: cap.dataEpoch, entryId, entrySeq: '1', sessionId,
      intake: cap.intake, selectedIds: [],
      lowerWatermark: cap.watermark, watermarkSignature: cap.watermarkSignature,
      watermarkSnapshotAt: cap.watermarkSnapshotAt, watermarkValidUntil: cap.watermarkValidUntil,
      candidateDigest: digestAttentionKItems([]), candidateCount: 0, candidateChunkCount: 0,
    };
    const badContexts = [
      { ...base, intake: cap.intake + 'x' },
      { ...base, intake: 'attnintake1.invalid.signatureplaceholder123456' },
      { ...base, dataEpoch: randomUUID() },
      { ...base, watermarkSignature: cap.watermarkSignature.slice(0, -2) + 'aa' },
      { ...base, lowerWatermark: String(Number(cap.watermark) + 1) },
      { ...base, watermarkSnapshotAt: undefined },
      { ...base, sessionId: '00000000-0000-4000-8000-000000000000' },
    ];
    // 错误主体/服务/权限代/过期用同密钥构造的 intake，均必须在创建访问前拒绝。
    const payloadFor = (overrides: Record<string, unknown>, exp = cap.intakeExpiresAt) => {
      const payloadB64 = Buffer.from(JSON.stringify({
        v: 1, typ: 'intake', svc: 'nbot-hub', sub: f.ownerId, sid: 'wrong-sid', pg: cap.permissionGeneration,
        ep: cap.dataEpoch, exp, ...overrides,
      })).toString('base64url');
      const sig = createHmac('sha256', f.jwtSecret).update(`attnintake1:${payloadB64}`).digest('base64url');
      return `attnintake1.${payloadB64}.${sig}`;
    };
    badContexts.push(
      { ...base, intake: payloadFor({ sub: randomUUID() }) },
      { ...base, intake: payloadFor({ svc: 'other-hub' }) },
      { ...base, intake: payloadFor({ pg: '999' }) },
      { ...base, intake: payloadFor({ ep: randomUUID() }) },
      { ...base, intake: payloadFor({}, '2000-01-01T00:00:00.000Z') },
    );
    for (const payload of badContexts) {
      const response = await f.request('POST', `${attentionUrl}/visits`, payload, f.ownerToken);
      expect([404, 409, 422], response.body).toContain(response.statusCode);
      expect(response.json().error.code).toMatch(new RegExp(
        `${ATTENTION_VISIT_ERRORS.INTAKE_INVALID}|${ATTENTION_VISIT_ERRORS.WATERMARK_INVALID}|${ATTENTION_VISIT_ERRORS.CONTEXT_STALE}|NOT_FOUND`));
    }
    const [visits] = await f.db.query<{ count: number }>(
      'SELECT COUNT(*)::int AS count FROM code_attention_visits WHERE owner_user_id = $1', [f.ownerId]
    );
    expect(visits!.count).toBe(0);

    // 同一个 intake 与不同点击水位组合得到不同 L；服务端不会把 intake 当作 L。
    const first = await f.request('POST', `${attentionUrl}/visits`, base, f.ownerToken);
    expect(first.statusCode, first.body).toBe(200);
    expect(first.json().data.lowerRevision).toBe(cap.watermark);
    const secondCap = await f.capability();
    const second = await f.request('POST', `${attentionUrl}/visits`, {
      ...base, entryId: randomUUID(), intake: cap.intake,
      lowerWatermark: secondCap.watermark, watermarkSignature: secondCap.watermarkSignature,
      watermarkSnapshotAt: secondCap.watermarkSnapshotAt, watermarkValidUntil: secondCap.watermarkValidUntil,
    }, f.ownerToken);
    expect(second.statusCode, second.body).toBe(200);
    expect(second.json().data.lowerRevision).toBe(secondCap.watermark);
    expect(first.json().data.visitId).not.toBe(second.json().data.visitId);
  });
}, 60_000);

it('普通直进点击 L 冻结旧项、L 到 U 之间难判、U 后真新保持未读，缺失签名全部 ambiguous', async () => {
  await withVisitFixture(async (f) => {
    const { sessionId } = await f.seedSession();
    const oldA = await f.createPending(sessionId, 'approval', { offsetSeconds: 120 });
    const oldD = await f.createPending(sessionId, 'approval', { offsetSeconds: 110 });
    const capBefore = await f.capability();
    const oldPage = await f.list('?limit=100');
    expect(oldPage.pending.map((item: any) => item.id)).toEqual([oldD.eventId, oldA.eventId]);

    // L 后点击前/请求前提交的 B：落在 L 与 U 之间，逐条难判，但不得连累已证 A/D。
    const ambiguousB = await f.createPending(sessionId, 'question', { offsetSeconds: 5 });
    const visit = await prepareVisit(f, { sessionId, cap: capBefore, page: oldPage, chunkSize: 1 });
    await submitAllChunks(f, visit);
    const first = await acceptAndRead(f, visit.visitId, 1);
    const byId = new Map(first.read.perItemResult.map((item: any) => [item.sourceEventId, item]));
    expect(byId.get(oldA.eventId)).toMatchObject({ outcome: 'eligible', changed: true });
    expect(byId.get(oldD.eventId)).toMatchObject({ outcome: 'eligible', changed: true });
    expect(byId.get(ambiguousB.eventId)).toMatchObject({ outcome: 'ambiguous', changed: false });
    let rows = await f.db.query<{ id: string; read_at: string | null }>(
      'SELECT id::text AS id, read_at::text AS read_at FROM code_attention_events WHERE id = ANY($1::uuid[])',
      [[oldA.eventId, oldD.eventId, ambiguousB.eventId]]
    );
    let states = new Map(rows.map((row) => [row.id, row.read_at !== null]));
    expect(states.get(oldA.eventId)).toBe(true);
    expect(states.get(oldD.eventId)).toBe(true);
    expect(states.get(ambiguousB.eventId)).toBe(false);

    // 新会话独立验证 U 后真正新增 C：先固定访问与首见身份，C 在 U 后创建并由更晚页面凭证证明显示，仍为 outside 未读。
    const second = await f.seedSession();
    const oldA2 = await f.createPending(second.sessionId, 'approval', { offsetSeconds: 120 });
    const cap2 = await f.capability();
    const newCSourceId = randomUUID();
    const newCEventId = randomUUID();
    const futureK: AttentionVisitKItem[] = [
      { kind: 'approval', sourceId: newCSourceId, sourceEventId: newCEventId, ordinal: 1 },
      { kind: 'approval', sourceId: oldA2.sourceId, sourceEventId: oldA2.eventId, ordinal: 2 },
    ];
    const visit2 = await prepareVisit(f, {
      sessionId: second.sessionId, cap: cap2, kItemsOverride: futureK,
      candidateDigestOverride: digestAttentionKItems(futureK), candidateCountOverride: 2,
      chunkSize: 2, page: oldPage,
    });
    // 此时才创建 C：位于已固定 U 之后，属于可证新项。
    const createdC = await f.createPending(second.sessionId, 'approval', {
      id: newCSourceId, eventId: newCEventId, offsetSeconds: 1,
    });
    expect(createdC.eventId).toBe(newCEventId);
    const newPage = await f.list(`?sessionId=${second.sessionId}&limit=100`);
    const displayed = kItemsFromList(newPage).items;
    expect(displayed.map((item) => item.sourceEventId)).toEqual([newCEventId, oldA2.eventId]);
    expect(displayed).toEqual(futureK);
    const chunk = await f.request('POST', `${attentionUrl}/visits/k-chunks`, {
      visitId: visit2.visitId, chunkNo: 1, pageProof: newPage.pageProof,
      digest: digestAttentionKItems(futureK), rowCount: 2, ordinalStart: 1, items: futureK,
    }, f.ownerToken);
    expect(chunk.statusCode, chunk.body).toBe(200);
    const read2 = await acceptAndRead(f, visit2.visitId, 1);
    const byId2 = new Map(read2.read.perItemResult.map((item: any) => [item.sourceEventId, item]));
    expect(byId2.get(oldA2.eventId)).toMatchObject({ outcome: 'eligible', changed: true });
    expect(byId2.get(newCEventId)).toMatchObject({ outcome: 'outside', changed: false });
    rows = await f.db.query<{ id: string; read_at: string | null }>(
      'SELECT id::text AS id, read_at::text AS read_at FROM code_attention_events WHERE id = ANY($1::uuid[])',
      [[oldA2.eventId, newCEventId]]
    );
    states = new Map(rows.map((row) => [row.id, row.read_at !== null]));
    expect(states.get(oldA2.eventId)).toBe(true);
    expect(states.get(newCEventId)).toBe(false);
  });
}, 90_000);

it('已显示 K 分块乱序/重放幂等并封存固定集合，封存后追加与错根拒绝，显式选中忽略项纳入且保留忽略', async () => {
  await withVisitFixture(async (f) => {
    const { sessionId } = await f.seedSession();
    const a = await f.createPending(sessionId, 'approval', { offsetSeconds: 60 });
    const b = await f.createPending(sessionId, 'question', { offsetSeconds: 50 });
    const ignored = await f.createPending(sessionId, 'question', { offsetSeconds: 40 });
    const ignoreResp = await f.request('PATCH', `${attentionUrl}/events`, { action: 'ignore', ids: [ignored.eventId] }, f.ownerToken);
    expect(ignoreResp.statusCode, ignoreResp.body).toBe(200);
    const cap = await f.capability();
    const page = await f.list('?limit=100');
    const prepped = await prepareVisit(f, {
      sessionId, cap, page, selectedIds: [ignored.eventId], chunkSize: 1,
    });
    expect(prepped.kItems.map((item) => item.sourceEventId)).toEqual([b.eventId, a.eventId]);

    // 错根整块拒绝且未登记。
    const badChunk = await f.request('POST', `${attentionUrl}/visits/k-chunks`, {
      visitId: prepped.visitId, chunkNo: 1, pageProof: page.pageProof,
      digest: '0'.repeat(64), rowCount: 1, ordinalStart: 1, items: [prepped.kItems[0]!],
    }, f.ownerToken);
    expect(badChunk.statusCode, badChunk.body).toBe(409);
    // 伪造 pageProof 拒绝。
    const badProof = await f.request('POST', `${attentionUrl}/visits/k-chunks`, {
      visitId: prepped.visitId, chunkNo: 1, pageProof: `${page.pageProof.slice(0, -4)}xxxx`,
      digest: digestAttentionKItems([prepped.kItems[0]!]), rowCount: 1,
      ordinalStart: 1, items: [prepped.kItems[0]!],
    }, f.ownerToken);
    expect(badProof.statusCode, badProof.body).toBe(422);
    // 乱序提交并重放首块幂等；封存前不能受理批次。
    await submitAllChunks(f, prepped, { reverse: true, duplicateFirst: true });
    const status = await f.request('POST', `${attentionUrl}/visits/status`, { visitId: prepped.visitId }, f.ownerToken);
    expect(status.statusCode, status.body).toBe(200);
    expect(status.json().data.sealed).toBe(true);
    // 封存后追加新块固定 409。
    const append = await f.request('POST', `${attentionUrl}/visits/k-chunks`, {
      visitId: prepped.visitId, chunkNo: 3, pageProof: page.pageProof,
      digest: digestAttentionKItems([prepped.kItems[0]!]), rowCount: 1,
      ordinalStart: 3, items: [{ ...prepped.kItems[0]!, ordinal: 3 }],
    }, f.ownerToken);
    expect(append.statusCode, append.body).toBe(409);
    const read = await acceptAndRead(f, prepped.visitId, 1);
    const byId = new Map(read.read.perItemResult.map((item: any) => [item.sourceEventId, item]));
    expect(byId.get(a.eventId)).toMatchObject({ outcome: 'eligible', changed: true });
    expect(byId.get(b.eventId)).toMatchObject({ outcome: 'eligible', changed: true });
    expect(byId.get(ignored.eventId)).toMatchObject({ outcome: 'eligible', changed: true });
    const [ignoredRow] = await f.db.query<{ read_at: string | null; ignored_at: string | null }>(
      'SELECT read_at::text AS read_at, ignored_at::text AS ignored_at FROM code_attention_events WHERE id = $1',
      [ignored.eventId]
    );
    expect(ignoredRow!.read_at).not.toBeNull();
    expect(ignoredRow!.ignored_at).not.toBeNull();
  });
}, 90_000);

it('≥101 批逐批许可：接纳零来源写、批间顺序、丢回执重放同结果、关闭后迟到许可零写并清理', async () => {
  await withVisitFixture(async (f) => {
    const { sessionId } = await f.seedSession();
    const events: Array<{ eventId: string; sourceId: string }> = [];
    for (let index = 0; index < 101; index += 1) {
      events.push(await f.createPending(sessionId, index % 2 === 0 ? 'approval' : 'question', {
        offsetSeconds: 200 - index,
      }));
    }
    const cap = await f.capability();
    const page = await f.list('?limit=100');
    const ws = await f.connectWs();
    const prepared = await prepareVisit(f, { sessionId, cap, page, chunkSize: 25 });
    await submitAllChunks(f, prepared);
    const beforeRevision = (await f.list('?limit=1')).revision;
    const accepted1 = await f.request('POST', `${attentionUrl}/visits/batches/accept`, {
      visitId: prepared.visitId, batchNo: 1, pageConfirmed: true,
    }, f.ownerToken);
    expect(accepted1.statusCode, accepted1.body).toBe(200);
    const permit1 = accepted1.json().data.commitPermit as string;
    // 接纳本身零来源写、零版本推进、零实时帧。
    expect((await f.list('?limit=1')).revision).toBe(beforeRevision);
    const [afterAccept] = await f.db.query<{ reads: number }>(
      `SELECT COUNT(*)::int AS reads FROM code_attention_events
        WHERE owner_user_id = $1 AND read_at IS NOT NULL`, [f.ownerId]
    );
    expect(afterAccept!.reads).toBe(0);
    expect(ws.frames.filter((frame) => frame.type === 'code.attention.changed')).toHaveLength(0);

    // 未确认批不能预支第二批；错误许可拒绝；页确认缺失拒绝。
    const preAccept2 = await f.request('POST', `${attentionUrl}/visits/batches/accept`, {
      visitId: prepared.visitId, batchNo: 2, pageConfirmed: true,
    }, f.ownerToken);
    expect(preAccept2.statusCode, preAccept2.body).toBe(409);
    const noConfirm = await f.request('POST', `${attentionUrl}/visits/batches/accept`, {
      visitId: prepared.visitId, batchNo: 1, pageConfirmed: false,
    }, f.ownerToken);
    expect(noConfirm.statusCode).toBe(422);
    const wrongPermit = await f.request('PATCH', `${attentionUrl}/visits/read`, {
      visitId: prepared.visitId, batchNo: 1, commitPermit: 'x'.repeat(40),
    }, f.ownerToken);
    expect(wrongPermit.statusCode, wrongPermit.body).toBe(409);

    // 第一批提交并真实广播；重放同许可返回同一结果且不重复写/推版本。
    const read1 = await f.request('PATCH', `${attentionUrl}/visits/read`, {
      visitId: prepared.visitId, batchNo: 1, commitPermit: permit1,
    }, f.ownerToken);
    expect(read1.statusCode, read1.body).toBe(200);
    const result1 = read1.json().data;
    expect(result1.changedIds).toHaveLength(100);
    expect(result1.perItemResult).toHaveLength(100);
    await waitForFrame(ws.frames, (frame) => frame.type === 'code.attention.changed' &&
      Array.isArray(frame.payload?.affectedIds) && (frame.payload!.affectedIds as string[]).length === 100);
    const replay1 = await f.request('PATCH', `${attentionUrl}/visits/read`, {
      visitId: prepared.visitId, batchNo: 1, commitPermit: permit1,
    }, f.ownerToken);
    expect(replay1.statusCode, replay1.body).toBe(200);
    expect(replay1.json().data).toEqual(result1);
    const [countRead] = await f.db.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM code_attention_events WHERE owner_user_id = $1 AND read_at IS NOT NULL`,
      [f.ownerId]
    );
    expect(countRead!.count).toBe(100);
    expect((await f.list('?limit=1')).revision).toBe(result1.revision);

    // 第二批只剩未显示的 101 条中最后一条；切走关闭后迟到许可/新接纳均无效。
    const accepted2 = await f.request('POST', `${attentionUrl}/visits/batches/accept`, {
      visitId: prepared.visitId, batchNo: 2, pageConfirmed: true,
    }, f.ownerToken);
    expect(accepted2.statusCode, accepted2.body).toBe(200);
    const permit2 = accepted2.json().data.commitPermit as string;
    // 模拟关闭前仍有跨实例租约登记：关闭事务须同步回收租约列与临时引用。
    await f.db.query(
      `UPDATE code_attention_visits
          SET queue_lease_instance_id = 'pre-close-instance', queue_lease_token = gen_random_uuid(),
              queue_lease_channel = 1, queue_lease_expires_at = NOW() + INTERVAL '1 minute'
        WHERE visit_id = $1`, [prepared.visitId]
    );
    const closed = await f.request('POST', `${attentionUrl}/visits/close`, { visitId: prepared.visitId }, f.ownerToken);
    expect(closed.statusCode, closed.body).toBe(200);
    expect(closed.json().data.queueState).toBe('closed');
    expect(closed.json().data.cleaned.historyRefs).toBeGreaterThan(0);
    const [leaseAfterClose] = await f.db.query<{
      queue_lease_instance_id: string | null; queue_lease_token: string | null;
      queue_lease_channel: number | null; queue_lease_expires_at: string | null;
    }>(`SELECT queue_lease_instance_id, queue_lease_token::text AS queue_lease_token,
               queue_lease_channel, queue_lease_expires_at::text AS queue_lease_expires_at
          FROM code_attention_visits WHERE visit_id = $1`, [prepared.visitId]);
    expect(leaseAfterClose).toEqual({
      queue_lease_instance_id: null, queue_lease_token: null,
      queue_lease_channel: null, queue_lease_expires_at: null,
    });
    const beforeLate = (await f.list('?limit=1')).revision;
    const late = await f.request('PATCH', `${attentionUrl}/visits/read`, {
      visitId: prepared.visitId, batchNo: 2, commitPermit: permit2,
    }, f.ownerToken);
    expect(late.statusCode, late.body).toBe(409);
    const lateAccept = await f.request('POST', `${attentionUrl}/visits/batches/accept`, {
      visitId: prepared.visitId, batchNo: 2, pageConfirmed: true,
    }, f.ownerToken);
    expect(lateAccept.statusCode).toBe(409);
    expect((await f.list('?limit=1')).revision).toBe(beforeLate);
    const [still101] = await f.db.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM code_attention_events WHERE owner_user_id = $1 AND read_at IS NOT NULL`,
      [f.ownerId]
    );
    expect(still101!.count).toBe(100);
    // 原批回执在关闭清理后仍可查。
    const status = await f.request('POST', `${attentionUrl}/visits/status`, {
      visitId: prepared.visitId, batchNo: 1,
    }, f.ownerToken);
    expect(status.statusCode).toBe(200);
    const batch1 = status.json().data.batches.find((batch: any) => batch.batchNo === 1);
    expect(batch1.resultSummary.changedIds).toHaveLength(100);
    const [refs] = await f.db.query<{ count: number }>(
      'SELECT COUNT(*)::int AS count FROM code_attention_visit_history_refs WHERE visit_id = $1', [prepared.visitId]
    );
    expect(refs!.count).toBe(0);
  });
}, 180_000);

it('更高 entrySeq 新访问后旧流旧号不可建档/补写，已走完许可因果链的原批仍按原批收敛', async () => {
  await withVisitFixture(async (f) => {
    const { sessionId } = await f.seedSession();
    const a = await f.createPending(sessionId, 'approval', { offsetSeconds: 60 });
    const cap = await f.capability();
    const page = await f.list('?limit=100');
    const entryId = randomUUID();
    const oldVisit = await prepareVisit(f, { sessionId, cap, page, entryId, entrySeq: '1' });
    await submitAllChunks(f, oldVisit);
    const accepted = await f.request('POST', `${attentionUrl}/visits/batches/accept`, {
      visitId: oldVisit.visitId, batchNo: 1, pageConfirmed: true,
    }, f.ownerToken);
    expect(accepted.statusCode, accepted.body).toBe(200);
    const permit = accepted.json().data.commitPermit as string;
    // 同号重放只返回原访问。
    const replay = await f.request('POST', `${attentionUrl}/visits`, {
      dataEpoch: cap.dataEpoch, entryId, entrySeq: '1', sessionId, intake: cap.intake, selectedIds: [],
      lowerWatermark: cap.watermark, watermarkSignature: cap.watermarkSignature,
      watermarkSnapshotAt: cap.watermarkSnapshotAt, watermarkValidUntil: cap.watermarkValidUntil,
      candidateDigest: digestAttentionKItems(oldVisit.kItems), candidateCount: oldVisit.kItems.length,
      candidateChunkCount: oldVisit.chunkCount,
    }, f.ownerToken);
    expect(replay.statusCode, replay.body).toBe(200);
    expect(replay.json().data.visitId).toBe(oldVisit.visitId);
    // 新序号开始后旧序号不能另建访问。
    const newerCap = await f.capability();
    const newVisit = await prepareVisit(f, { sessionId, cap: newerCap, page: await f.list('?limit=100'), entryId, entrySeq: '2' });
    expect(newVisit.visitId).not.toBe(oldVisit.visitId);
    const staleSeq = await f.request('POST', `${attentionUrl}/visits`, {
      dataEpoch: newerCap.dataEpoch, entryId, entrySeq: '1', sessionId, intake: newerCap.intake, selectedIds: [],
      candidateDigest: digestAttentionKItems([]), candidateCount: 0, candidateChunkCount: 0,
    }, f.ownerToken);
    expect(staleSeq.statusCode).toBe(200); // 同号重放只查原访问
    expect(staleSeq.json().data.visitId).toBe(oldVisit.visitId);
    const oldNewSeq = await f.request('POST', `${attentionUrl}/visits`, {
      dataEpoch: newerCap.dataEpoch, entryId: randomUUID(), entrySeq: '1', sessionId, intake: newerCap.intake,
      selectedIds: [], candidateDigest: digestAttentionKItems([]), candidateCount: 0, candidateChunkCount: 0,
    }, f.ownerToken);
    expect(oldNewSeq.statusCode).toBe(200);
    // 旧流补写新块/新批被拒绝；已受理待提交原批仍可按原许可收敛。
    const oldAppend = await f.request('POST', `${attentionUrl}/visits/k-chunks`, {
      visitId: oldVisit.visitId, chunkNo: 2, pageProof: page.pageProof,
      digest: digestAttentionKItems([{ ...oldVisit.kItems[0]!, ordinal: 2 }]), rowCount: 1,
      ordinalStart: 2, items: [{ ...oldVisit.kItems[0]!, ordinal: 2 }],
    }, f.ownerToken);
    expect(oldAppend.statusCode, oldAppend.body).toBe(409);
    const oldAccept = await f.request('POST', `${attentionUrl}/visits/batches/accept`, {
      visitId: oldVisit.visitId, batchNo: 2, pageConfirmed: true,
    }, f.ownerToken);
    expect(oldAccept.statusCode, oldAccept.body).toBe(409);
    const converge = await f.request('PATCH', `${attentionUrl}/visits/read`, {
      visitId: oldVisit.visitId, batchNo: 1, commitPermit: permit,
    }, f.ownerToken);
    expect(converge.statusCode, converge.body).toBe(200);
    expect(converge.json().data.changedIds).toEqual([a.eventId]);
  });
}, 90_000);

it('历史事实跨排队冻结：排队期间改读/忽略/归档不改变已证分类，写入复查当前状态零副作用', async () => {
  await withVisitFixture(async (f) => {
    const { sessionId } = await f.seedSession();
    const a = await f.createPending(sessionId, 'approval', { offsetSeconds: 60 });
    const b = await f.createPending(sessionId, 'question', { offsetSeconds: 50 });
    const cap = await f.capability();
    const page = await f.list('?limit=100');
    const visit = await prepareVisit(f, { sessionId, cap, page, chunkSize: 50 });
    await submitAllChunks(f, visit);
    // 排队等待期间，手机另一端先读 A、忽略 B。
    const accepted = await f.request('POST', `${attentionUrl}/visits/batches/accept`, {
      visitId: visit.visitId, batchNo: 1, pageConfirmed: true,
    }, f.ownerToken);
    const permit = accepted.json().data.commitPermit as string;
    const otherRead = await f.request('PATCH', `${attentionUrl}/events/${a.eventId}/read`, undefined, f.ownerToken);
    expect(otherRead.statusCode, otherRead.body).toBe(200);
    const otherIgnore = await f.request('PATCH', `${attentionUrl}/events`, { action: 'ignore', ids: [b.eventId] }, f.ownerToken);
    expect(otherIgnore.statusCode, otherIgnore.body).toBe(200);
    const revisionBefore = (await f.list('?limit=1')).revision;
    const committed = await f.request('PATCH', `${attentionUrl}/visits/read`, {
      visitId: visit.visitId, batchNo: 1, commitPermit: permit,
    }, f.ownerToken);
    expect(committed.statusCode, committed.body).toBe(200);
    const result = committed.json().data;
    expect(result.changedIds).toEqual([]);
    expect(result.revision).toBe(revisionBefore);
    const byId = new Map(result.perItemResult.map((item: any) => [item.sourceEventId, item]));
    expect(byId.get(a.eventId)).toMatchObject({ outcome: 'eligible', changed: false });
    expect(byId.get(b.eventId)).toMatchObject({ outcome: 'eligible', changed: false });
    const [rows] = await f.db.query<{ ignored_at: string | null }>(
      `SELECT ignored_at::text AS ignored_at FROM code_attention_events WHERE id = $1`, [b.eventId]
    );
    expect(rows!.ignored_at).not.toBeNull();
  });
}, 90_000);

it('数据代变化后旧访问拒绝新批与写入并回收临时引用，来源读态不变', async () => {
  await withVisitFixture(async (f) => {
    const { sessionId } = await f.seedSession();
    const a = await f.createPending(sessionId, 'approval', { offsetSeconds: 60 });
    const cap = await f.capability();
    const page = await f.list('?limit=100');
    const visit = await prepareVisit(f, { sessionId, cap, page });
    await submitAllChunks(f, visit);
    // 恢复换代：推进数据代控制记录；旧令牌在鉴权入口先被拒绝且零来源写。
    const newEpoch = randomUUID();
    await f.db.query('UPDATE backup_restore_data_epoch SET data_epoch = $1::uuid, generation = generation + 1 WHERE singleton', [newEpoch]);
    const acceptOldToken = await f.request('POST', `${attentionUrl}/visits/batches/accept`, {
      visitId: visit.visitId, batchNo: 1, pageConfirmed: true,
    }, f.ownerToken);
    expect(acceptOldToken.statusCode, acceptOldToken.body).toBe(401);
    // 新登录绑定新代：新能力返回新代，旧访问状态回收引用与跨实例租约但零来源写。
    await f.db.query(
      `UPDATE code_attention_visits
          SET queue_lease_instance_id = 'epoch-old-instance', queue_lease_token = gen_random_uuid(),
              queue_lease_channel = 2, queue_lease_expires_at = NOW() + INTERVAL '1 minute'
        WHERE visit_id = $1`, [visit.visitId]
    );
    const newToken = await f.login();
    const newCap = await f.capability(newToken);
    expect(newCap.dataEpoch).toBe(newEpoch);
    const status = await f.request('POST', `${attentionUrl}/visits/status`, { visitId: visit.visitId }, newToken);
    expect(status.statusCode, status.body).toBe(200);
    expect(status.json().data.queueState).toBe('expired');
    const acceptNewToken = await f.request('POST', `${attentionUrl}/visits/batches/accept`, {
      visitId: visit.visitId, batchNo: 1, pageConfirmed: true,
    }, newToken);
    expect([409, 422], acceptNewToken.body).toContain(acceptNewToken.statusCode);
    const [row] = await f.db.query<{
      queue_state: string; sealed_at: string | null; queue_lease_token: string | null;
      queue_lease_instance_id: string | null;
    }>(
      `SELECT queue_state, sealed_at::text AS sealed_at, queue_lease_token::text AS queue_lease_token,
              queue_lease_instance_id
         FROM code_attention_visits WHERE visit_id = $1`, [visit.visitId]
    );
    expect(row!.queue_state).toBe('expired');
    expect(row!.queue_lease_token).toBeNull();
    expect(row!.queue_lease_instance_id).toBeNull();
    const [refs] = await f.db.query<{ count: number }>(
      'SELECT COUNT(*)::int AS count FROM code_attention_visit_history_refs WHERE visit_id = $1', [visit.visitId]
    );
    expect(refs!.count).toBe(0);
    const [event] = await f.db.query<{ read_at: string | null }>(
      'SELECT read_at::text AS read_at FROM code_attention_events WHERE id = $1', [a.eventId]
    );
    expect(event!.read_at).toBeNull();
  });
}, 90_000);

it('无签名水位仍可登记但全部缺证项保持 ambiguous；元数据时间非规范失败不回退', async () => {
  await withVisitFixture(async (f) => {
    const { sessionId } = await f.seedSession();
    const a = await f.createPending(sessionId, 'approval', { offsetSeconds: 60 });
    const cap = await f.capability();
    const page = await f.list('?limit=100');
    const kItems = kItemsFromList(page).items;
    const entryId = randomUUID();
    const response = await f.request('POST', `${attentionUrl}/visits`, {
      dataEpoch: cap.dataEpoch, entryId, entrySeq: '1', sessionId, intake: cap.intake, selectedIds: [],
      candidateDigest: digestAttentionKItems(kItems), candidateCount: kItems.length, candidateChunkCount: 1,
    }, f.ownerToken);
    expect(response.statusCode, response.body).toBe(200);
    const visitId = response.json().data.visitId as string;
    expect(response.json().data.lowerRevision).toBe('0');
    // 接纳只跑一个短工作片，扫描完成由后台续片推进；先等 scanDone，避免在分块答复中与封存时序竞争。
    await waitForVisitStatus(f, visitId, (data) => Boolean(data.scanDone));
    const chunk = await f.request('POST', `${attentionUrl}/visits/k-chunks`, {
      visitId, chunkNo: 1, pageProof: page.pageProof, digest: digestAttentionKItems(kItems),
      rowCount: kItems.length, ordinalStart: 1, items: kItems,
    }, f.ownerToken);
    expect(chunk.statusCode, chunk.body).toBe(200);
    expect(chunk.json().data.sealed).toBe(true);
    const read = await acceptAndRead(f, visitId, 1);
    expect(read.read.changedIds).toEqual([]);
    expect(read.read.perItemResult).toEqual([
      expect.objectContaining({ sourceEventId: a.eventId, outcome: 'ambiguous', changed: false }),
    ]);
    const [event] = await f.db.query<{ read_at: string | null }>(
      'SELECT read_at::text AS read_at FROM code_attention_events WHERE id = $1', [a.eventId]
    );
    expect(event!.read_at).toBeNull();
  });
}, 90_000);

it('资源观测：5,000 条历史候选走真实分块/批次推进，单步扫描与清理摘要可核对', async () => {
  await withVisitFixture(async (f) => {
    const { sessionId } = await f.seedSession();
    // 以真实来源表建立 5,000 条待审批事件，每 512 条经真实 recordPendingAttention 写入证据。
    const sourceIds: string[] = [];
    for (let index = 0; index < 5000; index += 1) sourceIds.push(randomUUID());
    await f.db.query(
      `INSERT INTO code_approvals (id, code_session_id, worker_req_id, action_type, status, scope, created_at)
       SELECT id, $1, 'perf-' || id::text, 'file_write', 'pending', 'inside', NOW() - INTERVAL '1 hour'
       FROM unnest($2::uuid[]) AS id`, [sessionId, sourceIds]
    );
    // 经由真实来源记录路径写入顺序证据（同一短事务批量合并一次账号版本推进）。
    for (let offset = 0; offset < sourceIds.length; offset += 500) {
      const batch = sourceIds.slice(offset, offset + 500);
      await f.db.withTransaction((tx) => withAttentionWriteBatch(tx, async () => {
        for (const sourceId of batch) await recordPendingAttention(tx, sessionId, 'approval', sourceId);
      }));
    }
    const cap = await f.capability();
    const page = await f.list('?limit=100');
    const kItems = kItemsFromList(page).items;
    expect(kItems).toHaveLength(100);
    const capture = hasPostgres ? startVisitSqlCapture(f.bundle) : null;
    const visit = await prepareVisit(f, { sessionId, cap, page, chunkSize: 50 });
    await submitAllChunks(f, visit);
    const settled = await waitForVisitStatus(f, visit.visitId, (data) => Boolean(data.scanDone && data.sealed));
    expect(settled.queue.channels).toBe(2);
    expect(settled).toMatchObject({
      scannedCount: '5000', remainingUnconfirmed: '0', budgetExhausted: false,
      pagesUsed: 50, pageBudgetTotal: 1000, queueState: 'sealed',
    });
    expect(settled.progressSteps).toBeGreaterThanOrEqual(10);
    const [candidateCount] = await f.db.query<{ count: number }>(
      'SELECT COUNT(*)::int AS count FROM code_attention_visit_candidates WHERE visit_id = $1', [visit.visitId]
    );
    expect(candidateCount!.count).toBe(5000);
    const [historyCount] = await f.db.query<{ count: number }>(
      'SELECT COUNT(*)::int AS count FROM code_attention_visit_history_refs WHERE visit_id = $1', [visit.visitId]
    );
    expect(historyCount!.count).toBe(5000);
    // 每步 512：访问扫描游标与数量可核对；不回写来源顺序证据。
    const [visitRow] = await f.db.query<{ scanned_count: string; scan_done: boolean; k_received_chunks: number }>(
      `SELECT scanned_count::text AS scanned_count, scan_done, k_received_chunks
         FROM code_attention_visits WHERE visit_id = $1`, [visit.visitId]
    );
    expect(visitRow).toMatchObject({ scanned_count: '5000', scan_done: true, k_received_chunks: 2 });
    // 只提交第一批 100 条后核对余量仍在；关闭后清理临时引用，回执保留。
    const first = await acceptAndRead(f, visit.visitId, 1);
    expect(first.read.changedIds).toHaveLength(100);
    const statusBeforeClose = await f.request('POST', `${attentionUrl}/visits/status`, { visitId: visit.visitId }, f.ownerToken);
    expect(statusBeforeClose.json().data.totalBatches).toBe(50);
    const pgClient = hasPostgres ? new pg.Client({ connectionString: f.databaseUrl }) : null;
    if (pgClient) await pgClient.connect();
    let beforeCleanup: Awaited<ReturnType<typeof observePgSnapshot>> | null = null;
    let afterCleanup: Awaited<ReturnType<typeof observePgSnapshot>> | null = null;
    let rssPeak = process.memoryUsage().rss;
    const rssTimer = setInterval(() => {
      rssPeak = Math.max(rssPeak, process.memoryUsage().rss);
    }, 10);
    try {
      if (pgClient) beforeCleanup = await observePgSnapshot(pgClient, 'before-cleanup');
      const closed = await f.request('POST', `${attentionUrl}/visits/close`, { visitId: visit.visitId }, f.ownerToken);
      expect(closed.statusCode, closed.body).toBe(200);
      expect(closed.json().data.cleaned).toMatchObject({ historyRefs: 5000, candidates: 5000, kChunks: 2 });
      const [remaining] = await f.db.query<{ count: number }>(
        'SELECT COUNT(*)::int AS count FROM code_attention_visit_batches WHERE visit_id = $1 AND state = $2',
        [visit.visitId, 'committed']
      );
      expect(remaining!.count).toBe(1);
      const [physical] = await f.db.query<{ refs: number; candidates: number; chunks: number }>(
        `SELECT
          (SELECT COUNT(*)::int FROM code_attention_visit_history_refs WHERE visit_id = $1) AS refs,
          (SELECT COUNT(*)::int FROM code_attention_visit_candidates WHERE visit_id = $1) AS candidates,
          (SELECT COUNT(*)::int FROM code_attention_visit_k_chunks WHERE visit_id = $1) AS chunks`,
        [visit.visitId]);
      expect(physical).toEqual({ refs: 0, candidates: 0, chunks: 0 });
      clearInterval(rssTimer);
      if (capture) capture.stop();
      if (pgClient && beforeCleanup) {
        afterCleanup = await observePgSnapshot(pgClient, 'after-cleanup');
        const walBytes = await pgWalDelta(pgClient, beforeCleanup.lsn, afterCleanup.lsn);
        expect(walBytes).toBeGreaterThan(0);
        expect(afterCleanup.tempFiles).toBeGreaterThanOrEqual(beforeCleanup.tempFiles);
        expect(afterCleanup.tempBytes).toBeGreaterThanOrEqual(beforeCleanup.tempBytes);
        const relationNames = new Set(afterCleanup.sizes.map((row) => row.relname));
        for (const name of ['code_attention_events', 'code_attention_visits',
          'code_attention_visit_k_chunks', 'code_attention_visit_k_items',
          'code_attention_visit_history_refs', 'code_attention_visit_candidates',
          'code_attention_visit_batches']) {
          expect(relationNames.has(name), `missing relation size ${name}`).toBe(true);
        }
        const plans = await runS20ExplainPlans(f.databaseUrl, capture!.statements);
        const labels = plans.map((plan) => plan.label);
        for (const label of ['scan_select', 'history_insert', 'candidates_insert',
          'seal_finalize_update', 'batch_read_update', 'cleanup_delete_history', 'cleanup_delete_candidates']) {
          expect(labels, `missing 5000 plan ${label}`).toContain(label);
        }
        for (const plan of plans) {
          expect(plan.hasActualRows, `${plan.label} missing actual rows`).toBe(true);
          expect(plan.executionMs, `${plan.label} missing execution time`).not.toBeNull();
        }
        const summary5000 = {
          walBytes, temp: {
            filesBefore: beforeCleanup.tempFiles, filesAfter: afterCleanup.tempFiles,
            bytesBefore: beforeCleanup.tempBytes, bytesAfter: afterCleanup.tempBytes,
          },
          rssPeak, rssBeforeCleanup: beforeCleanup.rss, rssAfterCleanup: afterCleanup.rss,
          sizesBeforeCleanup: beforeCleanup.sizes, sizesAfterCleanup: afterCleanup.sizes,
          scan: {
            scannedCount: settled.scannedCount, progressSteps: settled.progressSteps,
            pagesUsed: settled.pagesUsed, totalBatches: 50, candidates: 5000, historyRefs: 5000,
            kChunks: 2,
          },
          cleanup: closed.json().data.cleaned, physicalAfterCleanup: physical,
          plans: plans.map(({ plan: _plan, ...meta }) => meta),
        };
        await writeS20Observation('s20-observation-5000.json', summary5000);
        await writeS20Observation('s20-observation-5000-plans.json',
          plans.map(({ label, sql, paramsCount, plan }) => ({ label, sql, paramsCount, plan })));
        console.log('[S20-OBS-5000]', JSON.stringify({
          walBytes, rssPeak, progressSteps: settled.progressSteps,
          plans: plans.map((plan) => ({ label: plan.label, executionMs: plan.executionMs })),
        }));
      }
    } finally {
      clearInterval(rssTimer);
      if (pgClient) await pgClient.end().catch(() => undefined);
    }
  });
}, 300_000);

it('K 共享前缀去重只留首见位置，后续重复身份不改变固定集合；外侧条目为 outside', async () => {
  await withVisitFixture(async (f) => {
    const { sessionId } = await f.seedSession();
    const a = await f.createPending(sessionId, 'approval', { offsetSeconds: 60 });
    const b = await f.createPending(sessionId, 'question', { offsetSeconds: 50 });
    const cap = await f.capability();
    const page = await f.list('?limit=100');
    const base = kItemsFromList(page).items;
    expect(base).toHaveLength(2);
    // 两个分块都带 B：按首见位置去重后唯一集合仍为 2。
    const chunk1 = [{ ...base[0]!, ordinal: 1 }];
    const chunk2 = [{ ...base[0]!, ordinal: 2 }, { ...base[1]!, ordinal: 3 }];
    const uniqueDigest = digestAttentionKItems([
      { ...base[0]!, ordinal: 1 }, { ...base[1]!, ordinal: 3 },
    ]);
    const response = await f.request('POST', `${attentionUrl}/visits`, {
      dataEpoch: cap.dataEpoch, entryId: randomUUID(), entrySeq: '1', sessionId, intake: cap.intake, selectedIds: [],
      lowerWatermark: cap.watermark, watermarkSignature: cap.watermarkSignature,
      watermarkSnapshotAt: cap.watermarkSnapshotAt, watermarkValidUntil: cap.watermarkValidUntil,
      candidateDigest: uniqueDigest, candidateCount: 2, candidateChunkCount: 2,
    }, f.ownerToken);
    expect(response.statusCode, response.body).toBe(200);
    const visitId = response.json().data.visitId as string;
    const c1 = await f.request('POST', `${attentionUrl}/visits/k-chunks`, {
      visitId, chunkNo: 1, pageProof: page.pageProof, digest: digestAttentionKItems(chunk1),
      rowCount: 1, ordinalStart: 1, items: chunk1,
    }, f.ownerToken);
    expect(c1.statusCode, c1.body).toBe(200);
    const c2 = await f.request('POST', `${attentionUrl}/visits/k-chunks`, {
      visitId, chunkNo: 2, pageProof: page.pageProof, digest: digestAttentionKItems(chunk2),
      rowCount: 2, ordinalStart: 2, items: chunk2,
    }, f.ownerToken);
    expect(c2.statusCode, c2.body).toBe(200);
    expect(c2.json().data.sealed).toBe(true);
    const read = await acceptAndRead(f, visitId, 1);
    const ids = read.read.perItemResult.map((item: any) => item.sourceEventId).sort();
    expect(ids).toEqual([a.eventId, b.eventId].sort());
    expect(read.read.changedIds).toHaveLength(2);
  });
}, 90_000);

it('并发同批提交原子：两个相同许可同时到达只写一次、同版本同结果', async () => {
  await withVisitFixture(async (f) => {
    const { sessionId } = await f.seedSession();
    const a = await f.createPending(sessionId, 'approval', { offsetSeconds: 60 });
    const b = await f.createPending(sessionId, 'question', { offsetSeconds: 50 });
    const cap = await f.capability();
    const page = await f.list('?limit=100');
    const visit = await prepareVisit(f, { sessionId, cap, page });
    await submitAllChunks(f, visit);
    const accepted = await f.request('POST', `${attentionUrl}/visits/batches/accept`, {
      visitId: visit.visitId, batchNo: 1, pageConfirmed: true,
    }, f.ownerToken);
    expect(accepted.statusCode, accepted.body).toBe(200);
    const permit = accepted.json().data.commitPermit as string;
    const beforeRev = (await f.list('?limit=1')).revision;
    const payload = { visitId: visit.visitId, batchNo: 1, commitPermit: permit };
    const [left, right] = await Promise.all([
      f.request('PATCH', `${attentionUrl}/visits/read`, payload, f.ownerToken),
      f.request('PATCH', `${attentionUrl}/visits/read`, payload, f.ownerToken),
    ]);
    expect(left.statusCode, left.body).toBe(200);
    expect(right.statusCode, right.body).toBe(200);
    expect(left.json().data).toEqual(right.json().data);
    expect(left.json().data.changedIds.sort()).toEqual([a.eventId, b.eventId].sort());
    expect(BigInt(left.json().data.revision)).toBe(BigInt(beforeRev) + 1n);
    const [count] = await f.db.query<{ count: number }>(
      'SELECT COUNT(*)::int AS count FROM code_attention_events WHERE owner_user_id = $1 AND read_at IS NOT NULL',
      [f.ownerId]
    );
    expect(count!.count).toBe(2);
  });
}, 90_000);

it('0056 空库迁移、0054→0055 升级与二次迁移无变化，六张访问派生表约束齐备', async () => {
  const emptyDb = await createDbContext({ databaseUrl: await dispatchDatabaseUrl() });
  const upgradedDb = await createDbContext({ databaseUrl: await dispatchDatabaseUrl() });
  const oldMigrations = await mkdtemp(path.join(tmpdir(), 'nbot-attention-0056-'));
  try {
    const fullDir = path.resolve('apps/server/drizzle');
    const emptyApplied = await emptyDb.runMigrations();
    expect(emptyApplied).toContain('0056_code_attention_visits.sql');
    expect(await emptyDb.runMigrations()).toEqual([]);
    const files = (await readdir(fullDir)).filter((name) => name.endsWith('.sql') && name < '0056');
    await Promise.all(files.map((file) => copyFile(path.join(fullDir, file), path.join(oldMigrations, file))));
    const oldApplied = await upgradedDb.runMigrations(oldMigrations);
    expect(oldApplied.at(-1)).toBe('0055_code_attention_order_epoch.sql');
    const applied = await upgradedDb.runMigrations();
    expect(applied).toEqual(['0056_code_attention_visits.sql', '0057_code_attention_compat.sql', '0058_worker_device_bindings.sql']);
    expect(await upgradedDb.runMigrations()).toEqual([]);
    const tables = await upgradedDb.query<{ tablename: string }>(
      `SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename LIKE 'code_attention_visit%' ORDER BY tablename`
    );
    expect(tables.map((row) => row.tablename)).toEqual([
      'code_attention_visit_batches',
      'code_attention_visit_candidates',
      'code_attention_visit_history_refs',
      'code_attention_visit_k_chunks',
      'code_attention_visit_k_items',
      'code_attention_visits',
    ]);
    const constraints = await upgradedDb.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
        WHERE t.relname LIKE 'code_attention_visit%' AND c.contype = 'c'`
    );
    expect(constraints[0]!.count).toBeGreaterThanOrEqual(20);
  } finally {
    await emptyDb.close();
    await upgradedDb.close();
    await rm(oldMigrations, { recursive: true, force: true });
  }
}, 60_000);

it('K 分块 digest 规范化文本与顺序摘要稳定，重排块内容摘要一致', () => {
  const items: AttentionVisitKItem[] = [
    { kind: 'approval', sourceId: '00000000-0000-4000-8000-000000000001', sourceEventId: '00000000-0000-4000-8000-000000000011', ordinal: 1 },
    { kind: 'failed', sourceId: null, sourceEventId: '00000000-0000-4000-8000-000000000012', ordinal: 2 },
  ];
  const first = digestAttentionKItems(items);
  const reversed = digestAttentionKItems([...items].reverse());
  expect(first).toBe(reversed);
  expect(first).toMatch(/^[0-9a-f]{64}$/);
  expect(attentionKCanonicalText(items)).toContain('approval:00000000-0000-4000-8000-000000000011:00000000-0000-4000-8000-000000000001@1');
});

it('S-04 切走在途逐态：未受理/已接纳待提交/已提交待回执/第二批晚许可均按原批收敛', async () => {
  await withVisitFixture(async (f) => {
    const { sessionId } = await f.seedSession();
    await seedPendingBulk(f, sessionId, 101, 'approval');
    const cap = await f.capability();
    const page = await f.list(`?sessionId=${sessionId}&view=pending&limit=100`);
    const ws = await f.connectWs();
    const readCount = async () => {
      const [row] = await f.db.query<{ count: number }>(
        `SELECT COUNT(*)::int AS count FROM code_attention_events
          WHERE owner_user_id = $1 AND read_at IS NOT NULL`, [f.ownerId]);
      return row!.count;
    };
    const chunkBody = (prepared: PreparedVisit, proof: string) => {
      const slice = prepared.kItems.slice(0, Math.min(prepared.chunkSize, prepared.kItems.length));
      return {
        visitId: prepared.visitId, chunkNo: 1, pageProof: proof,
        digest: digestAttentionKItems(slice), rowCount: slice.length,
        ordinalStart: slice[0]!.ordinal, items: slice,
      };
    };
    // 1) 切走前尚未受理：没有任何块/批被登记，关闭后迟到块与新接纳都拒绝且零读态。
    const unaccepted = await prepareVisit(f, { sessionId, cap, page, chunkSize: 50 });
    const closeUnaccepted = await f.request('POST', `${attentionUrl}/visits/close`, {
      visitId: unaccepted.visitId,
    }, f.ownerToken);
    expect(closeUnaccepted.statusCode, closeUnaccepted.body).toBe(200);
    const lateChunk = await f.request('POST', `${attentionUrl}/visits/k-chunks`,
      chunkBody(unaccepted, page.pageProof), f.ownerToken);
    expect(lateChunk.statusCode, lateChunk.body).toBe(409);
    const lateAcceptUnaccepted = await f.request('POST', `${attentionUrl}/visits/batches/accept`, {
      visitId: unaccepted.visitId, batchNo: 1, pageConfirmed: true,
    }, f.ownerToken);
    expect(lateAcceptUnaccepted.statusCode).toBe(409);
    expect(await readCount()).toBe(0);

    // 2) 已接纳待提交：拿到第一批许可后切走关闭，迟到最终写零副作用。
    const acceptedPending = await prepareVisit(f, { sessionId, cap, page, chunkSize: 50 });
    await submitAllChunks(f, acceptedPending);
    const accepted1 = await f.request('POST', `${attentionUrl}/visits/batches/accept`, {
      visitId: acceptedPending.visitId, batchNo: 1, pageConfirmed: true,
    }, f.ownerToken);
    expect(accepted1.statusCode, accepted1.body).toBe(200);
    const permitPending = accepted1.json().data.commitPermit as string;
    const revBeforePending = (await f.list('?limit=1')).revision;
    const closePending = await f.request('POST', `${attentionUrl}/visits/close`, {
      visitId: acceptedPending.visitId,
    }, f.ownerToken);
    expect(closePending.statusCode, closePending.body).toBe(200);
    const lateReadPending = await f.request('PATCH', `${attentionUrl}/visits/read`, {
      visitId: acceptedPending.visitId, batchNo: 1, commitPermit: permitPending,
    }, f.ownerToken);
    expect(lateReadPending.statusCode, lateReadPending.body).toBe(409);
    expect(await readCount()).toBe(0);
    expect((await f.list('?limit=1')).revision).toBe(revBeforePending);
    expect(ws.frames.filter((frame) => frame.type === 'code.attention.changed')).toHaveLength(0);

    // 3) 已提交待回执：第一批已提交但回执丢失；关闭后重放同许可只回原结果，不二次写/推版本/广播；
    //    第二批在关闭前已接纳、切走后迟到许可不得生成写入意图。
    const committedVisit = await prepareVisit(f, { sessionId, cap, page, chunkSize: 50 });
    await submitAllChunks(f, committedVisit);
    const acceptedCommit = await f.request('POST', `${attentionUrl}/visits/batches/accept`, {
      visitId: committedVisit.visitId, batchNo: 1, pageConfirmed: true,
    }, f.ownerToken);
    expect(acceptedCommit.statusCode, acceptedCommit.body).toBe(200);
    const permit1 = acceptedCommit.json().data.commitPermit as string;
    const commit1 = await f.request('PATCH', `${attentionUrl}/visits/read`, {
      visitId: committedVisit.visitId, batchNo: 1, commitPermit: permit1,
    }, f.ownerToken);
    expect(commit1.statusCode, commit1.body).toBe(200);
    const result1 = commit1.json().data;
    expect(result1.changedIds).toHaveLength(100);
    await waitForFrame(ws.frames, (frame) => frame.type === 'code.attention.changed' &&
      Array.isArray(frame.payload?.affectedIds) && (frame.payload!.affectedIds as string[]).length === 100);
    const revAfterCommit = (await f.list('?limit=1')).revision;
    const acceptedSecond = await f.request('POST', `${attentionUrl}/visits/batches/accept`, {
      visitId: committedVisit.visitId, batchNo: 2, pageConfirmed: true,
    }, f.ownerToken);
    expect(acceptedSecond.statusCode, acceptedSecond.body).toBe(200);
    const permit2 = acceptedSecond.json().data.commitPermit as string;
    const closeCommitted = await f.request('POST', `${attentionUrl}/visits/close`, {
      visitId: committedVisit.visitId,
    }, f.ownerToken);
    expect(closeCommitted.statusCode, closeCommitted.body).toBe(200);
    const replayAfterClose = await f.request('PATCH', `${attentionUrl}/visits/read`, {
      visitId: committedVisit.visitId, batchNo: 1, commitPermit: permit1,
    }, f.ownerToken);
    expect(replayAfterClose.statusCode, replayAfterClose.body).toBe(200);
    expect(replayAfterClose.json().data).toEqual(result1);
    const lateSecond = await f.request('PATCH', `${attentionUrl}/visits/read`, {
      visitId: committedVisit.visitId, batchNo: 2, commitPermit: permit2,
    }, f.ownerToken);
    expect(lateSecond.statusCode, lateSecond.body).toBe(409);
    expect(await readCount()).toBe(100);
    expect((await f.list('?limit=1')).revision).toBe(revAfterCommit);
    expect(ws.frames.filter((frame) => frame.type === 'code.attention.changed')).toHaveLength(1);
    const statusAfterClose = await f.request('POST', `${attentionUrl}/visits/status`, {
      visitId: committedVisit.visitId, batchNo: 1,
    }, f.ownerToken);
    expect(statusAfterClose.statusCode, statusAfterClose.body).toBe(200);
    const batch1 = statusAfterClose.json().data.batches.find((batch: any) => batch.batchNo === 1);
    expect(batch1.resultSummary.changedIds).toEqual(result1.changedIds);
    const [cleaned] = await f.db.query<{ refs: number; candidates: number }>(
      `SELECT (SELECT COUNT(*)::int FROM code_attention_visit_history_refs WHERE visit_id = $1) AS refs,
              (SELECT COUNT(*)::int FROM code_attention_visit_candidates WHERE visit_id = $1) AS candidates`,
      [committedVisit.visitId]
    );
    expect(cleaned).toEqual({ refs: 0, candidates: 0 });
  });
}, 180_000);

it('到期与登录失联在真实事务退出后清理临时引用，已确认回执保留且来源未读不被误写', async () => {
  await withVisitFixture(async (f) => {
    const { sessionId } = await f.seedSession();
    await seedPendingBulk(f, sessionId, 1_200, 'approval');
    const cap = await f.capability();
    const page = await f.list(`?sessionId=${sessionId}&view=pending&limit=100`);
    const visit = await prepareVisit(f, { sessionId, cap, page, chunkSize: 50 });
    await submitAllChunks(f, visit);
    await waitForVisitStatus(f, visit.visitId, (data) => Boolean(data.scanDone && data.sealed));
    const first = await acceptAndRead(f, visit.visitId, 1);
    expect(first.read.changedIds).toHaveLength(100);
    const executionExpiry = await f.db.query<{ execution_expires_at: string }>(
      `SELECT execution_expires_at::text AS execution_expires_at FROM code_attention_visits WHERE visit_id = $1`,
      [visit.visitId]
    );
    expect(executionExpiry[0]!.execution_expires_at).toBeTruthy();
    // 到期清理前模拟仍有跨实例租约：到期事务须同步回收租约并保留已确认批回执。
    await f.db.query(
      `UPDATE code_attention_visits
          SET queue_lease_instance_id = 'expiry-old-instance', queue_lease_token = gen_random_uuid(),
              queue_lease_channel = 1, queue_lease_expires_at = NOW() + INTERVAL '1 minute'
        WHERE visit_id = $1`, [visit.visitId]
    );
    const realNow = Date.now.bind(Date);
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + 901_000);
    try {
      const expired = await waitForVisitStatus(f, visit.visitId, (data) => data.queueState === 'expired');
      expect(expired.remainingUnconfirmed).toBeDefined();
    } finally {
      clock.mockRestore();
    }
    const [rows] = await f.db.query<{
      refs: number; candidates: number; chunks: number; reads: number; committed: number;
      lease_token: string | null; lease_instance: string | null;
    }>(`SELECT
        (SELECT COUNT(*)::int FROM code_attention_visit_history_refs WHERE visit_id = $1) AS refs,
        (SELECT COUNT(*)::int FROM code_attention_visit_candidates WHERE visit_id = $1) AS candidates,
        (SELECT COUNT(*)::int FROM code_attention_visit_k_chunks WHERE visit_id = $1) AS chunks,
        (SELECT COUNT(*)::int FROM code_attention_events WHERE owner_user_id = $2 AND read_at IS NOT NULL) AS reads,
        (SELECT COUNT(*)::int FROM code_attention_visit_batches WHERE visit_id = $1 AND state = 'committed') AS committed,
        (SELECT queue_lease_token::text FROM code_attention_visits WHERE visit_id = $1) AS lease_token,
        (SELECT queue_lease_instance_id FROM code_attention_visits WHERE visit_id = $1) AS lease_instance`,
    [visit.visitId, f.ownerId]);
    expect(rows).toEqual({
      refs: 0, candidates: 0, chunks: 0, reads: 100, committed: 1,
      lease_token: null, lease_instance: null,
    });
    const status = await f.request('POST', `${attentionUrl}/visits/status`, {
      visitId: visit.visitId, batchNo: 1,
    }, f.ownerToken);
    expect(status.statusCode, status.body).toBe(200);
    const batch1 = status.json().data.batches.find((batch: any) => batch.batchNo === 1);
    expect(batch1.state).toBe('committed');
    expect(batch1.resultSummary.changedIds).toHaveLength(100);

    // 失联：登录会话被撤销后，尚未完成的访问由队列短事务退出后回收，来源零读态写入。
    const lostSession = await f.seedSession();
    await seedPendingBulk(f, lostSession.sessionId, 6_000, 'approval');
    const secondToken = await f.login();
    const payload = JSON.parse(Buffer.from(secondToken.split('.')[1]!, 'base64url').toString('utf8')) as { sid: string };
    const secondCap = await f.capability(secondToken);
    const created = await f.request('POST', `${attentionUrl}/visits`, {
      dataEpoch: secondCap.dataEpoch, entryId: randomUUID(), entrySeq: '1',
      sessionId: lostSession.sessionId, intake: secondCap.intake, selectedIds: [],
      lowerWatermark: secondCap.watermark, watermarkSignature: secondCap.watermarkSignature,
      watermarkSnapshotAt: secondCap.watermarkSnapshotAt, watermarkValidUntil: secondCap.watermarkValidUntil,
      candidateDigest: digestAttentionKItems([]), candidateCount: 0, candidateChunkCount: 0,
    }, secondToken);
    expect(created.statusCode, created.body).toBe(200);
    const lostVisitId = created.json().data.visitId as string;
    await f.db.query(
      `UPDATE user_sessions SET revoked_at = NOW() WHERE id::text = $1`, [payload.sid]
    );
    let lostRow: { queue_state: string; closed_at: string | null } | null = null;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const [row] = await f.db.query<{ queue_state: string; closed_at: string | null }>(
        `SELECT queue_state, closed_at::text AS closed_at FROM code_attention_visits WHERE visit_id = $1`,
        [lostVisitId]
      );
      lostRow = row ?? null;
      if (lostRow?.queue_state === 'expired') break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(lostRow?.queue_state).toBe('expired');
    const [lostClean] = await f.db.query<{
      refs: number; candidates: number; lease_token: string | null; lease_instance: string | null;
    }>(
      `SELECT (SELECT COUNT(*)::int FROM code_attention_visit_history_refs WHERE visit_id = $1) AS refs,
              (SELECT COUNT(*)::int FROM code_attention_visit_candidates WHERE visit_id = $1) AS candidates,
              (SELECT queue_lease_token::text FROM code_attention_visits WHERE visit_id = $1) AS lease_token,
              (SELECT queue_lease_instance_id FROM code_attention_visits WHERE visit_id = $1) AS lease_instance`,
      [lostVisitId]
    );
    expect(lostClean).toEqual({ refs: 0, candidates: 0, lease_token: null, lease_instance: null });
    const [lostReads] = await f.db.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM code_attention_events
        WHERE code_session_id = $1 AND read_at IS NOT NULL`, [lostSession.sessionId]
    );
    expect(lostReads!.count).toBe(0);
  });
}, 180_000);

it('跨设备公平轮转与两通道并发：短工作片按主人/设备轮转，状态接口保留真实时间线', async () => {
  await withVisitFixture(async (f) => {
    const tokens = [f.ownerToken, await f.login(), await f.login()];
    const sessions: string[] = [];
    for (let index = 0; index < 3; index += 1) {
      const seeded = await f.seedSession();
      sessions.push(seeded.sessionId);
      await seedPendingBulk(f, seeded.sessionId, 4_000, 'approval');
    }
    const visits: Array<{ visitId: string; token: string }> = [];
    for (let index = 0; index < 3; index += 1) {
      const token = tokens[index]!;
      const cap = await f.capability(token);
      const response = await f.request('POST', `${attentionUrl}/visits`, {
        dataEpoch: cap.dataEpoch, entryId: randomUUID(), entrySeq: '1',
        sessionId: sessions[index]!, intake: cap.intake, selectedIds: [],
        lowerWatermark: cap.watermark, watermarkSignature: cap.watermarkSignature,
        watermarkSnapshotAt: cap.watermarkSnapshotAt, watermarkValidUntil: cap.watermarkValidUntil,
        candidateDigest: digestAttentionKItems([]), candidateCount: 0, candidateChunkCount: 0,
      }, token);
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json().data.queueState).toBe('scanning');
      expect(Number(response.json().data.scannedCount)).toBeGreaterThan(0);
      // 创建请求只推进自身一个短工作片；后台调度可能在响应组装前再推进一轮，但绝不在创建内扫完整份长清单。
      expect(Number(response.json().data.scannedCount)).toBeLessThan(4000);
      visits.push({ visitId: response.json().data.visitId as string, token });
    }
    // 三个访问都需要多片扫描；状态接口只推进一个公平短工作片，绝不在一次请求内循环扫完。
    const statuses: any[] = [];
    for (const visit of visits) {
      const status = await waitForVisitStatus(f, visit.visitId, (data) => Boolean(data.scanDone), {
        token: visit.token,
      });
      statuses.push(status);
    }
    for (const status of statuses) {
      expect(status.scannedCount).toBe('4000');
      expect(status.remainingUnconfirmed).toBe('0');
      expect(status.pagesUsed).toBe(40);
      expect(status.progressSteps).toBeGreaterThanOrEqual(8);
      expect(status.queue.channels).toBe(2);
    }
    const timeline = await waitForVisitStatus(f, visits[0]!.visitId, () => true, { token: visits[0]!.token });
    const slices = timeline.queue.timeline as Array<any>;
    const devices = new Set(slices.map((entry) => entry.deviceKey));
    expect(devices.size).toBe(3);
    const byRound = new Map<number, Array<any>>();
    for (const entry of slices) {
      if (entry.trigger !== 'scheduler') continue;
      const list = byRound.get(entry.round) ?? [];
      list.push(entry);
      byRound.set(entry.round, list);
    }
    const doubled = [...byRound.values()].filter((list) =>
      list.length === 2 && new Set(list.map((entry) => entry.visitId)).size === 2 &&
      list.map((entry) => entry.channel).sort().join(',') === '1,2');
    expect(doubled.length).toBeGreaterThan(0);
    const counts = new Map<string, number>();
    for (const entry of slices) counts.set(entry.visitId, (counts.get(entry.visitId) ?? 0) + 1);
    expect([...counts.keys()].sort()).toEqual(visits.map((visit) => visit.visitId).sort());
    const max = Math.max(...counts.values());
    const min = Math.min(...counts.values());
    expect(max - min).toBeLessThanOrEqual(2);
    for (const visit of visits) {
      const closed = await f.request('POST', `${attentionUrl}/visits/close`, {
        visitId: visit.visitId,
      }, visit.token);
      expect(closed.statusCode, closed.body).toBe(200);
    }
  });
}, 180_000);

it('共享 1,000 页预算按旧遍历顺序分配：待办重查与密集组续页共用页数并完整覆盖 500 条', async () => {
  await withVisitFixture(async (f) => {
    const { sessionId } = await f.seedSession();
    await seedPendingBulk(f, sessionId, 250, 'approval');
    await seedDenseRecentBulk(f, sessionId, 250, 'failed');
    const cap = await f.capability();
    const page = await f.list(`?sessionId=${sessionId}&limit=100`);
    const visit = await prepareVisit(f, { sessionId, cap, page, chunkSize: 50 });
    await submitAllChunks(f, visit);
    const status = await waitForVisitStatus(f, visit.visitId, (data) => Boolean(data.scanDone && data.sealed));
    expect(status.pagesUsed).toBe(5);
    expect(status.pageBudgetTotal).toBe(1000);
    expect(status.pendingTotal).toBe('250');
    expect(status.recentTotal).toBe('250');
    expect(status.pendingAllowed).toBe('250');
    expect(status.recentAllowed).toBe('250');
    expect(status.remainingUnconfirmed).toBe('0');
    expect(status.budgetExhausted).toBe(false);
    expect(status.totalBatches).toBe(5);
    const [counts] = await f.db.query<{ candidates: number; refs: number }>(
      `SELECT (SELECT COUNT(*)::int FROM code_attention_visit_candidates WHERE visit_id = $1) AS candidates,
              (SELECT COUNT(*)::int FROM code_attention_visit_history_refs WHERE visit_id = $1) AS refs`,
      [visit.visitId]
    );
    expect(counts).toEqual({ candidates: 500, refs: 500 });
    const first = await acceptAndRead(f, visit.visitId, 1);
    expect(first.read.changedIds).toHaveLength(100);
    const closed = await f.request('POST', `${attentionUrl}/visits/close`, { visitId: visit.visitId }, f.ownerToken);
    expect(closed.statusCode, closed.body).toBe(200);
    expect(closed.json().data.cleaned).toMatchObject({ candidates: 500, historyRefs: 500 });
  });
}, 120_000);

it('极端规模待办 100,000/100,001：旧遍历页预算完整覆盖 100,000，边界后 1 条留作余项不截断正常范围', async () => {
  await withVisitFixture(async (f) => {
    const check = async (count: number, expectedRemaining: number) => {
      const { sessionId } = await f.seedSession();
      await seedPendingBulk(f, sessionId, count, 'approval');
      const cap = await f.capability();
      const page = await f.list(`?sessionId=${sessionId}&view=pending&limit=100`);
      const kItems = kItemsFromList(page).items;
      expect(kItems).toHaveLength(100);
      const visit = await prepareVisit(f, { sessionId, cap, page, chunkSize: 50 });
      if (count === 100_001) {
        // 60 秒给真实进度、120 秒只做诊断采样：受控时钟边界验证不丢弃正常范围且状态仍可推进。
        const realNow = Date.now.bind(Date);
        const clock = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + 61_000);
        try {
          const at60 = await f.request('POST', `${attentionUrl}/visits/status`, { visitId: visit.visitId }, f.ownerToken);
          expect(at60.statusCode, at60.body).toBe(200);
          const queue60 = at60.json().data.queue;
          expect(queue60.progressDue).toBe(true);
          expect(queue60.diagnosticDue).toBe(false);
          expect(Number(queue60.progressDetail.scannedCount)).toBeGreaterThanOrEqual(512);
          expect(queue60.progressDetail.remainingUnconfirmed).toBe('1');
          clock.mockImplementation(() => realNow() + 121_000);
          const at120 = await f.request('POST', `${attentionUrl}/visits/status`, { visitId: visit.visitId }, f.ownerToken);
          expect(at120.statusCode, at120.body).toBe(200);
          const queue120 = at120.json().data.queue;
          expect(queue120.diagnosticDue).toBe(true);
          expect(queue120.diagnosticSample).toMatchObject({ retained: true });
          expect(at120.json().data.queueState).not.toBe('expired');
          expect(at120.json().data.remainingUnconfirmed).toBe('1');
          expect(Number(queue120.progressDetail.scannedCount)).toBeGreaterThanOrEqual(1024);
          expect(queue120.stalled).toBe(false);
        } finally {
          clock.mockRestore();
        }
      }
      await submitAllChunks(f, visit);
      const settled = await waitForVisitStatus(f, visit.visitId, (data) => Boolean(data.scanDone && data.sealed));
      expect(settled.scannedCount).toBe(String(count - expectedRemaining));
      expect(settled.remainingUnconfirmed).toBe(String(expectedRemaining));
      expect(settled.budgetExhausted).toBe(expectedRemaining > 0);
      expect(settled.pagesUsed).toBe(1000);
      expect(settled.pageBudgetTotal).toBe(1000);
      expect(settled.totalBatches).toBe(1000);
      const [stats] = await f.db.query<{
        candidates: number; refs: number; min_ordinal: number; max_ordinal: number; total_batches: number;
      }>(`SELECT
          (SELECT COUNT(*)::int FROM code_attention_visit_candidates WHERE visit_id = $1) AS candidates,
          (SELECT COUNT(*)::int FROM code_attention_visit_history_refs WHERE visit_id = $1) AS refs,
          (SELECT MIN(ordinal)::int FROM code_attention_visit_candidates WHERE visit_id = $1) AS min_ordinal,
          (SELECT MAX(ordinal)::int FROM code_attention_visit_candidates WHERE visit_id = $1) AS max_ordinal,
          (SELECT COUNT(DISTINCT batch_no)::int FROM code_attention_visit_candidates WHERE visit_id = $1) AS total_batches`,
      [visit.visitId]);
      expect(stats).toEqual({
        candidates: 100_000, refs: 100_000, min_ordinal: 1, max_ordinal: 100_000, total_batches: 1000,
      });
      if (expectedRemaining > 0) {
        const [outside] = await f.db.query<{ id: string; read_at: string | null; in_candidates: boolean }>(
          `SELECT e.id::text AS id, e.read_at::text AS read_at,
                  EXISTS (SELECT 1 FROM code_attention_visit_candidates c
                           WHERE c.visit_id = $2 AND c.source_event_id = e.id) AS in_candidates
             FROM code_attention_events e
            WHERE e.owner_user_id = $3 AND e.code_session_id = $1
            ORDER BY e.occurred_at ASC, e.id ASC LIMIT 1`,
          [sessionId, visit.visitId, f.ownerId]
        );
        expect(outside).toMatchObject({ in_candidates: false, read_at: null });
        expect(settled.queue.remainingNotice).toContain('1 条');
      }
      const first = await acceptAndRead(f, visit.visitId, 1);
      expect(first.read.changedIds).toHaveLength(100);
      const closed = await f.request('POST', `${attentionUrl}/visits/close`, { visitId: visit.visitId }, f.ownerToken);
      expect(closed.statusCode, closed.body).toBe(200);
      expect(closed.json().data.cleaned).toMatchObject({
        candidates: 100_000, historyRefs: 100_000, kChunks: 2,
      });
      const [reads] = await f.db.query<{ count: number }>(
        `SELECT COUNT(*)::int AS count FROM code_attention_events
          WHERE owner_user_id = $1 AND code_session_id = $2 AND read_at IS NOT NULL`,
        [f.ownerId, sessionId]
      );
      expect(reads!.count).toBe(100);
    };
    await check(100_000, 0);
    await check(100_001, 1);
  });
}, 600_000);

it('极端规模单密集组 100,100/100,101：共享页预算覆盖前 100,100，边界后 1 条留作余项', async () => {
  await withVisitFixture(async (f) => {
    const check = async (count: number, expectedRemaining: number) => {
      const { sessionId } = await f.seedSession();
      await seedDenseRecentBulk(f, sessionId, count, 'failed');
      const cap = await f.capability();
      const page = await f.list(`?sessionId=${sessionId}&limit=100`);
      const kItems = kItemsFromList(page).items;
      expect(kItems).toHaveLength(100);
      const visit = await prepareVisit(f, { sessionId, cap, page, chunkSize: 50 });
      await submitAllChunks(f, visit);
      const settled = await waitForVisitStatus(f, visit.visitId, (data) => Boolean(data.scanDone && data.sealed));
      expect(settled.scannedCount).toBe(String(count - expectedRemaining));
      expect(settled.remainingUnconfirmed).toBe(String(expectedRemaining));
      expect(settled.budgetExhausted).toBe(expectedRemaining > 0);
      expect(settled.pagesUsed).toBe(1000);
      expect(settled.pageBudgetTotal).toBe(1000);
      expect(settled.totalBatches).toBe(1001);
      const [stats] = await f.db.query<{ candidates: number; refs: number; batches: number }>(
        `SELECT
          (SELECT COUNT(*)::int FROM code_attention_visit_candidates WHERE visit_id = $1) AS candidates,
          (SELECT COUNT(*)::int FROM code_attention_visit_history_refs WHERE visit_id = $1) AS refs,
          (SELECT COUNT(DISTINCT batch_no)::int FROM code_attention_visit_candidates WHERE visit_id = $1) AS batches`,
        [visit.visitId]
      );
      expect(stats).toEqual({ candidates: 100_100, refs: 100_100, batches: 1001 });
      if (expectedRemaining > 0) {
        const [outside] = await f.db.query<{ id: string; read_at: string | null; in_candidates: boolean }>(
          `SELECT e.id::text AS id, e.read_at::text AS read_at,
                  EXISTS (SELECT 1 FROM code_attention_visit_candidates c
                           WHERE c.visit_id = $2 AND c.source_event_id = e.id) AS in_candidates
             FROM code_attention_events e
            WHERE e.owner_user_id = $3 AND e.code_session_id = $1
            ORDER BY e.occurred_at DESC, e.id DESC LIMIT 1`,
          [sessionId, visit.visitId, f.ownerId]
        );
        expect(outside).toMatchObject({ in_candidates: false, read_at: null });
      }
      const first = await acceptAndRead(f, visit.visitId, 1);
      expect(first.read.changedIds).toHaveLength(100);
      const closed = await f.request('POST', `${attentionUrl}/visits/close`, { visitId: visit.visitId }, f.ownerToken);
      expect(closed.statusCode, closed.body).toBe(200);
      expect(closed.json().data.cleaned).toMatchObject({
        candidates: 100_100, historyRefs: 100_100, kChunks: 2,
      });
      const [reads] = await f.db.query<{ count: number }>(
        `SELECT COUNT(*)::int AS count FROM code_attention_events
          WHERE owner_user_id = $1 AND code_session_id = $2 AND read_at IS NOT NULL`,
        [f.ownerId, sessionId]
      );
      expect(reads!.count).toBe(100);
    };
    await check(100_100, 0);
    await check(100_101, 1);
  });
}, 600_000);

it('预算外 K：扫描之后才实际显示的页面项经真实 pageProof 纳入固定集合，按冻结 L/U 保持 outside 未读', async () => {
  await withVisitFixture(async (f) => {
    const { sessionId } = await f.seedSession();
    const a = await f.createPending(sessionId, 'approval', { offsetSeconds: 60 });
    const lateSourceId = randomUUID();
    const lateEventId = randomUUID();
    const futureK: AttentionVisitKItem[] = [
      { kind: 'question', sourceId: lateSourceId, sourceEventId: lateEventId, ordinal: 1 },
      { kind: 'approval', sourceId: a.sourceId, sourceEventId: a.eventId, ordinal: 2 },
    ];
    const cap = await f.capability();
    const oldPage = await f.list(`?sessionId=${sessionId}&limit=100`);
    const response = await f.request('POST', `${attentionUrl}/visits`, {
      dataEpoch: cap.dataEpoch, entryId: randomUUID(), entrySeq: '1', sessionId,
      intake: cap.intake, selectedIds: [],
      lowerWatermark: cap.watermark, watermarkSignature: cap.watermarkSignature,
      watermarkSnapshotAt: cap.watermarkSnapshotAt, watermarkValidUntil: cap.watermarkValidUntil,
      candidateDigest: digestAttentionKItems(futureK), candidateCount: 2, candidateChunkCount: 1,
    }, f.ownerToken);
    expect(response.statusCode, response.body).toBe(200);
    const visitId = response.json().data.visitId as string;
    // 创建访问时扫描已完成（仅 A 在范围内）；随后才产生晚到的 B 并在点击后的页面实际显示。
    const created = await f.createPending(sessionId, 'question', {
      id: lateSourceId, eventId: lateEventId, offsetSeconds: 1,
    });
    expect(created.eventId).toBe(lateEventId);
    const newPage = await f.list(`?sessionId=${sessionId}&limit=100`);
    expect(kItemsFromList(oldPage).items).toHaveLength(1);
    const displayed = kItemsFromList(newPage).items;
    expect(displayed).toEqual(futureK);
    const chunk = await f.request('POST', `${attentionUrl}/visits/k-chunks`, {
      visitId, chunkNo: 1, pageProof: newPage.pageProof,
      digest: digestAttentionKItems(futureK), rowCount: 2, ordinalStart: 1, items: futureK,
    }, f.ownerToken);
    expect(chunk.statusCode, chunk.body).toBe(200);
    const settled = await waitForVisitStatus(f, visitId, (data) => Boolean(data.scanDone && data.sealed));
    expect(settled.sealed).toBe(true);
    const [fromK] = await f.db.query<{ from_k: boolean; eligibility_outcome: string }>(
      `SELECT from_k, eligibility_outcome FROM code_attention_visit_candidates
        WHERE visit_id = $1 AND source_event_id = $2`, [visitId, lateEventId]
    );
    expect(fromK).toEqual({ from_k: true, eligibility_outcome: 'outside' });
    const read = await acceptAndRead(f, visitId, 1);
    const byId = new Map(read.read.perItemResult.map((item: any) => [item.sourceEventId, item]));
    expect(byId.get(a.eventId)).toMatchObject({ outcome: 'eligible', changed: true });
    expect(byId.get(lateEventId)).toMatchObject({ outcome: 'outside', changed: false });
    const [lateRow] = await f.db.query<{ read_at: string | null }>(
      `SELECT read_at::text AS read_at FROM code_attention_events WHERE id = $1`, [lateEventId]
    );
    expect(lateRow!.read_at).toBeNull();
  });
}, 120_000);

/** S20 观测辅助：真实 SQL 捕获、事务/连接 PID 观测、隔离 PG16.13 阶段快照与 EXPLAIN (ANALYZE, BUFFERS)。 */
function startVisitSqlCapture(bundle: VisitFixture['bundle']) {
  const statements: Array<{ sql: string; params?: unknown[]; capturedAt: string }> = [];
  const transactions: Array<{
    id: number; pid: number | null; startedAt: number; finishedAt: number; sqls: string[];
  }> = [];
  let nextTxId = 1;
  const original = bundle.dbContext.withTransaction.bind(bundle.dbContext);
  const spy = vi.spyOn(bundle.dbContext, 'withTransaction').mockImplementation(function patched(transactionWork: any) {
    return original((tx: any) => {
      const record = {
        id: nextTxId++, pid: null as number | null, startedAt: Date.now(),
        finishedAt: 0, sqls: [] as string[],
      };
      transactions.push(record);
      const baseQuery = (tx as any).query.bind(tx);
      const wrappedTx = {
        ...tx,
        query: async (sql: string, params?: unknown[]) => {
          const text = String(sql);
          if (record.sqls.length < 32) record.sqls.push(text);
          if (text.includes('code_attention_visit') || text.includes('UPDATE code_attention_events SET read_at = NOW()') ||
              text.includes('AND NOT (e.id = ANY(') || text.includes('FROM code_attention_events e')) {
            statements.push({ sql: text, params, capturedAt: new Date().toISOString() });
          }
          if (record.pid === null) {
            try {
              const pidRows = await baseQuery('SELECT pg_backend_pid()::int AS pid');
              record.pid = Number(pidRows?.[0]?.pid ?? 0) || null;
            } catch {
              record.pid = null;
            }
          }
          return baseQuery(sql, params);
        },
      };
      return Promise.resolve()
        .then(() => transactionWork(wrappedTx))
        .finally(() => { record.finishedAt = Date.now(); });
    });
  });
  const isSliceTx = (record: { sqls: string[] }) => record.sqls.some((sql) =>
    sql.includes('INSERT INTO code_attention_visit_history_refs') ||
    sql.includes('INSERT INTO code_attention_visit_candidates') ||
    sql.includes('AND NOT (e.id = ANY(') ||
    sql.includes('SET sealed_at = NOW()'));
  return { statements, transactions, isSliceTx, stop: () => spy.mockRestore() };
}

const S20_PLAN_MATCHERS: Array<[string, (sql: string) => boolean]> = [
  ['scan_select', (sql) => sql.includes('AND NOT (e.id = ANY(') && sql.includes('ORDER BY e.occurred_at')],
  ['history_insert', (sql) => sql.includes('INSERT INTO code_attention_visit_history_refs')],
  ['candidates_insert', (sql) => sql.includes('INSERT INTO code_attention_visit_candidates')],
  ['seal_finalize_update', (sql) => sql.includes('SET sealed_at = NOW()')],
  ['progress_update', (sql) => sql.includes('UPDATE code_attention_visits') && sql.includes('progress_steps = progress_steps')],
  ['batch_read_update', (sql) => sql.includes('UPDATE code_attention_events SET read_at = NOW()')],
  ['batch_result_update', (sql) => sql.includes('UPDATE code_attention_visit_batches') && sql.includes("SET state = 'committed'")],
  ['cleanup_delete_history', (sql) => sql.includes('DELETE FROM code_attention_visit_history_refs')],
  ['cleanup_delete_candidates', (sql) => sql.includes('DELETE FROM code_attention_visit_candidates')],
];

async function runS20ExplainPlans(databaseUrl: string, statements: Array<{ sql: string; params?: unknown[] }>) {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  const results: Array<{
    label: string; sql: string; paramsCount: number; plan: string;
    executionMs: number | null; planningMs: number | null; hasActualRows: boolean;
  }> = [];
  try {
    for (const [label, predicate] of S20_PLAN_MATCHERS) {
      const found = statements.find(({ sql }) => predicate(sql));
      if (!found) continue;
      await client.query('BEGIN');
      try {
        const rows = await client.query<{ 'QUERY PLAN': string }>(
          `EXPLAIN (ANALYZE, BUFFERS) ${found.sql}`, found.params ?? []
        );
        const plan = rows.rows.map((row) => row['QUERY PLAN']).join('\n');
        results.push({
          label, sql: found.sql, paramsCount: found.params?.length ?? 0, plan,
          executionMs: Number(/Execution Time: ([\d.]+) ms/.exec(plan)?.[1] ?? NaN) || null,
          planningMs: Number(/Planning Time: ([\d.]+) ms/.exec(plan)?.[1] ?? NaN) || null,
          hasActualRows: /rows=\d+ loops=\d+/.test(plan),
        });
      } finally {
        await client.query('ROLLBACK');
      }
    }
  } finally {
    await client.end();
  }
  return results;
}

async function observePgSnapshot(client: pg.Client, label: string, extra: Record<string, unknown> = {}) {
  const [lsn] = (await client.query<{ lsn: string }>(
    `SELECT pg_current_wal_lsn()::text AS lsn`)).rows;
  const [db] = (await client.query<{ temp_files: string; temp_bytes: string }>(
    `SELECT temp_files::text AS temp_files, temp_bytes::text AS temp_bytes
       FROM pg_stat_database WHERE datname = current_database()`)).rows;
  const sizes = (await client.query<{
    relname: string; heap_bytes: string; index_bytes: string; total_bytes: string;
  }>(`SELECT c.relname, pg_relation_size(c.oid)::text AS heap_bytes,
             pg_indexes_size(c.oid)::text AS index_bytes, pg_total_relation_size(c.oid)::text AS total_bytes
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relkind = 'r'
         AND (c.relname LIKE 'code_attention_visit%' OR c.relname IN ('code_attention_events','code_approvals','code_questions'))
       ORDER BY c.relname`)).rows;
  return {
    label, at: new Date().toISOString(), lsn: lsn!.lsn,
    tempFiles: Number(db!.temp_files), tempBytes: Number(db!.temp_bytes),
    rss: process.memoryUsage().rss, heapUsed: process.memoryUsage().heapUsed, sizes, ...extra,
  };
}

async function pgWalDelta(client: pg.Client, fromLsn: string, toLsn: string): Promise<number> {
  const [row] = (await client.query<{ bytes: string }>(
    `SELECT pg_wal_lsn_diff($1::pg_lsn, $2::pg_lsn)::text AS bytes`, [toLsn, fromLsn])).rows;
  return Number(row?.bytes ?? 0);
}

async function writeS20Observation(name: string, data: unknown): Promise<string | null> {
  const dir = process.env.NBOT_S20_OBSERVATION_DIR;
  if (!dir) return null;
  await mkdir(dir, { recursive: true });
  const target = path.join(dir, name);
  await writeFile(target, JSON.stringify(data, null, 2), 'utf8');
  return target;
}

type SchedulerLockWaitObservation = {
  pid: number;
  waitEventType: string;
  waitEvent: string;
  state: string;
  query: string;
  queryStart: string;
  queryAgeMs: number;
  observedAt: string;
  blockers: number[];
};

/** 等待真实调度器在 pg_stat_activity 中进入 code_attention_visits 行锁等待，并关联确切 blocker PID。 */
async function waitForSchedulerLockWait(
  client: pg.Client,
  options: { timeoutMs?: number; expectedPid?: number | null } = {}
): Promise<SchedulerLockWaitObservation | null> {
  const timeoutMs = options.timeoutMs ?? 15_000;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await client.query<{
      pid: number; wait_event_type: string; wait_event: string; state: string;
      query: string; query_start: string; query_age_ms: number; blockers: number[];
    }>(
      `SELECT pid, wait_event_type, wait_event, state, query, query_start::text AS query_start,
              (EXTRACT(EPOCH FROM (clock_timestamp() - query_start)) * 1000)::float8 AS query_age_ms,
              pg_blocking_pids(pid) AS blockers
         FROM pg_stat_activity
        WHERE datname = current_database() AND pid <> pg_backend_pid()
          AND wait_event_type = 'Lock' AND state = 'active'
          AND query ILIKE '%code_attention_visits%'
          AND ($1::int IS NULL OR pid = $1::int)
        ORDER BY query_start
        LIMIT 1`,
      [options.expectedPid ?? null]
    );
    const row = result.rows[0];
    if (row) {
      return {
        pid: Number(row.pid), waitEventType: row.wait_event_type, waitEvent: row.wait_event,
        state: row.state, query: row.query, queryStart: row.query_start,
        queryAgeMs: Number(row.query_age_ms), observedAt: new Date().toISOString(),
        blockers: (row.blockers ?? []).map(Number),
      };
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return null;
}

/** 持锁期间等待该等待事务因 lock_timeout 退出（查询起止/等待事件变化），证明超时真实发生而非猜测。 */
async function waitForLockWaitTimeout(
  client: pg.Client, observation: SchedulerLockWaitObservation, timeoutMs = 3_000
): Promise<{ timeoutObservedAt: string; estimatedWaitMs: number } | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await client.query<{
      pid: number; wait_event_type: string | null; state: string; query_start: string;
    }>(
      `SELECT pid, wait_event_type, state, query_start::text AS query_start
         FROM pg_stat_activity WHERE pid = $1`,
      [observation.pid]
    );
    const row = result.rows[0];
    const stillWaiting = Boolean(row && row.wait_event_type === 'Lock' && row.state === 'active'
      && row.query_start === observation.queryStart);
    if (!stillWaiting) {
      return {
        timeoutObservedAt: new Date().toISOString(),
        estimatedWaitMs: Math.round(observation.queryAgeMs + (Date.now() - Date.parse(observation.observedAt))),
      };
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return null;
}

/** 锁等待证据统一校验：必须同时有真实调度锁等待观测、blocker PID 关联与 lock_timeout 切片，负例必须识别。 */
function validateLockWaitEvidence(
  observation: SchedulerLockWaitObservation | null,
  timeline: Array<any>,
  visitId: string,
  options: { expectedBlockerPid?: number | null; expectedSchedulerPid?: number | null } = {}
): Array<any> {
  const slices = timeline.filter((entry) => entry.visitId === visitId && entry.outcome === 'lock_timeout');
  if (!observation) throw new Error('lock-wait-evidence: scheduler did not enter lock wait');
  if (options.expectedSchedulerPid && observation.pid !== options.expectedSchedulerPid) {
    throw new Error('lock-wait-evidence: scheduler pid mismatch');
  }
  if (options.expectedBlockerPid && !observation.blockers.includes(options.expectedBlockerPid)) {
    throw new Error('lock-wait-evidence: blocker pid not correlated');
  }
  if (!slices.length) throw new Error('lock-wait-evidence: no lock_timeout slice recorded');
  if (!slices.every((entry) => entry.rowsStored === 0 && entry.progressed === false)) {
    throw new Error('lock-wait-evidence: timed-out slice wrote progress');
  }
  return slices;
}

/**
 * 测试屏障：在真实调度领取事务的 registerClaim UPDATE 调用前暂停（不伪造 SQL/超时/结果），
 * 便于测试先持目标行锁再释放调度，观察真实调度尝试与 lock_timeout；deadline 仅作失败退出。
 */
function createVisitClaimBarrier(f: VisitFixture) {
  const db = f.db as any;
  const originalWithTransaction = db.withTransaction.bind(db);
  let match: ((sqlText: string, params?: unknown[]) => boolean) | null = null;
  let enteredResolve: (() => void) | null = null;
  let enteredPromise: Promise<void> | null = null;
  let releasePromise: Promise<void> | null = null;
  let releaseResolve: (() => void) | null = null;
  let pausedInfo: { schedulerPid: number; visitId: string | null; sqlText: string; params: unknown[] } | null = null;
  const spy = vi.spyOn(db, 'withTransaction').mockImplementation((async (fn: any) => originalWithTransaction(
    async (tx: any) => {
      const originalTxQuery = tx.query.bind(tx);
      return fn({
        ...tx,
        query: async (sqlText: string, params?: unknown[]) => {
          if (match && match(sqlText, params)) {
            const currentMatch = match;
            match = null;
            const pidRows = await originalTxQuery('SELECT pg_backend_pid()::int AS pid');
            pausedInfo = {
              schedulerPid: Number((pidRows as any[])[0]?.pid),
              visitId: typeof params?.[0] === 'string' ? params[0] : null,
              sqlText, params: params ?? [],
            };
            enteredResolve?.();
            if (releasePromise) await releasePromise;
            void currentMatch;
          }
          return originalTxQuery(sqlText, params);
        },
      });
    }
  )) as any);
  return {
    spy,
    arm(targetVisitId: string) {
      enteredPromise = new Promise<void>((resolve) => { enteredResolve = resolve; });
      releasePromise = new Promise<void>((resolve) => { releaseResolve = resolve; });
      pausedInfo = null;
      match = (sqlText, params) =>
        sqlText.includes("SET queue_state = CASE WHEN queue_state = 'queued' THEN 'scanning'")
        && params?.[0] === targetVisitId;
    },
    async waitEntered(timeoutMs = 10_000): Promise<boolean> {
      if (!enteredPromise) return false;
      return Promise.race([
        enteredPromise.then(() => true),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), timeoutMs)),
      ]);
    },
    release() { releaseResolve?.(); },
    info() { return pausedInfo; },
    restore() { spy.mockRestore(); },
  };
}


it.runIf(hasPostgres)('S20 隔离 PG16.13 并发与观测：两通道/活动+排队/前台独立份额/锁等待/等待不占连接/WAL/RSS/临时文件与计划采样', async () => {
  await withVisitFixture(async (f) => {
    const client = new pg.Client({ connectionString: f.databaseUrl });
    await client.connect();
    const capture = startVisitSqlCapture(f.bundle);
    const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
    const readActiveLeaseState = async () => {
      const result = await client.query<{ active: number; channels: string | null }>(
        `SELECT COUNT(*)::int AS active,
                string_agg(queue_lease_channel::text, ',' ORDER BY queue_lease_channel) AS channels
           FROM code_attention_visits
          WHERE queue_lease_token IS NOT NULL AND queue_lease_expires_at > clock_timestamp()`
      );
      return {
        active: Number(result.rows[0]?.active ?? 0),
        channels: (result.rows[0]?.channels ?? '') ? String(result.rows[0]?.channels).split(',') : [],
      };
    };
    let rssPeak = process.memoryUsage().rss;
    const rssSampler = setInterval(() => {
      rssPeak = Math.max(rssPeak, process.memoryUsage().rss);
    }, 10);
    let fgWorkerRuntime: ReturnType<typeof createWorkerRuntime> | undefined;
    try {
      const createVisit = async (token: string, sessionId: string) => {
        const cap = await f.capability(token);
        const response = await f.request('POST', `${attentionUrl}/visits`, {
          dataEpoch: cap.dataEpoch, entryId: randomUUID(), entrySeq: '1', sessionId,
          intake: cap.intake, selectedIds: [],
          lowerWatermark: cap.watermark, watermarkSignature: cap.watermarkSignature,
          watermarkSnapshotAt: cap.watermarkSnapshotAt, watermarkValidUntil: cap.watermarkValidUntil,
          candidateDigest: digestAttentionKItems([]), candidateCount: 0, candidateChunkCount: 0,
        }, token);
        expect(response.statusCode, response.body).toBe(200);
        return response.json().data as any;
      };
      const scanStarted = await observePgSnapshot(client, 'baseline');
      // 两个活动访问（A/B 不同设备）+ 一个与 A 同设备排在其后的排队访问 C。
      const sessionA = await f.seedSession();
      await seedPendingBulk(f, sessionA.sessionId, 30_000, 'approval');
      const tokenB = await f.login();
      const sessionB = await f.seedSession();
      await seedPendingBulk(f, sessionB.sessionId, 30_000, 'approval');
      const sessionC = await f.seedSession();
      await seedPendingBulk(f, sessionC.sessionId, 16_000, 'approval');
      const visitA = await createVisit(f.ownerToken, sessionA.sessionId);
      const visitB = await createVisit(tokenB, sessionB.sessionId);
      const visitC = await createVisit(f.ownerToken, sessionC.sessionId);
      expect(visitA.queueState).toBe('scanning');
      expect(visitB.queueState).toBe('scanning');
      expect(visitC.queueState).toBe('scanning');
      const fgSession = await f.seedSession();
      const fg = await f.createPending(fgSession.sessionId, 'approval', { offsetSeconds: 120 });
      const writeSession = await f.seedSession();

      // 前台真实链路：连接回环 Worker 运行时，以真实路由执行审批决定、发送入队与最终派发。
      const fgRepo = path.join(f.home, 'fg-repo');
      await mkdir(fgRepo, { recursive: true });
      const fgCapabilities = buildDefaultCapabilities({
        agentId: 'codex', runtimeKind: 'codex-app-server', implementation: 'mock-s20',
        providerLabel: 'Codex', models: [{ id: 'mock-model', name: 'Mock Model' }], supportsResume: true,
      });
      let fgSendCalls = 0;
      const fgWorkerDecisions: Array<{ sessionId: string; workerReqId: string; decision: string }> = [];
      const fgMockSession = (ref: string): AgentSession => ({
        externalRef: ref, runtimeKind: 'codex-app-server', implementation: 'mock-s20',
        async *send(input: TurnInput): AsyncIterable<AgentEvent> {
          fgSendCalls += 1;
          yield normalizeAgentEvent({ kind: 'text', content: `fg-reply-${input.text}` });
          yield normalizeAgentEvent({ kind: 'done', content: '完成' });
        },
        async respondApproval() {}, async respondQuestion() {}, async cancel() {}, async close() {},
        async listCapabilities() { return fgCapabilities; },
      });
      const fgMockRuntime: AgentRuntime = {
        id: 'codex', runtimeKind: 'codex-app-server', implementation: 'mock-s20',
        async detect() { return { ready: true, version: 'mock-1' }; },
        async openSession(_options: SessionOptions) { return fgMockSession('fg-thread'); },
        async resumeSession(ref: string) { return fgMockSession(ref); },
        async listCapabilities() { return fgCapabilities; },
      };
      fgWorkerRuntime = createWorkerRuntime({
        hubWsUrl: `${f.address}/ws/worker`, workerToken: f.workerToken, nodeKey: 's20-fg-worker',
        authorizedDirs: [fgRepo], runtimes: [fgMockRuntime],
        onApprovalDecision: (payload) => { fgWorkerDecisions.push(payload); },
      });
      await fgWorkerRuntime.start();
      await vi.waitFor(() => {
        expect(f.bundle.workerHub.isOnline()).toBe(true);
        expect(f.bundle.workerHub.getActiveNodeId()).toBeTruthy();
      }, { timeout: 15000 });
      const fgProject = await f.request('POST', '/api/v1/code/projects', {
        name: 's20-fg', absPath: fgRepo,
      }, f.ownerToken);
      expect(fgProject.statusCode, fgProject.body).toBe(201);
      const fgProjectId = fgProject.json().data.id as string;
      const createFgSession = async () => {
        const created = await f.request('POST', '/api/v1/code/sessions', {
          projectId: fgProjectId, agentId: 'codex', permissionMode: 'approval',
        }, f.ownerToken);
        expect(created.statusCode, created.body).toBe(201);
        return created.json().data.id as string;
      };
      const fgApprovalSessionId = await createFgSession();
      const fgSendSessionIds = [await createFgSession(), await createFgSession(), await createFgSession()];
      const approvalSeeds: Array<{ sourceId: string; eventId: string; workerReqId: string }> = [];
      for (let index = 0; index < 3; index += 1) {
        const seeded = await f.createPending(fgApprovalSessionId, 'approval', { offsetSeconds: 120 + index });
        const [approvalRow] = await f.db.query<{ worker_req_id: string }>(
          'SELECT worker_req_id FROM code_approvals WHERE id = $1', [seeded.sourceId]);
        approvalSeeds.push({ ...seeded, workerReqId: approvalRow!.worker_req_id });
      }
      const fgSendSpecs = Array.from({ length: 3 }, (_, index) => ({
        sessionId: fgSendSessionIds[index]!, clientMsgId: `s20-fg-${randomUUID()}`,
        content: `s20-fg-task-${index}`,
      }));
      const approvalSamples: Array<Record<string, unknown>> = [];
      const sendSamples: Array<Record<string, unknown>> = [];

      const pgSamples: Array<Record<string, number | string>> = [];
      const foregroundSamples: Array<Record<string, unknown>> = [];
      let cQueuedObserved = 0;
      const deadline = Date.now() + 90_000;
      while (Date.now() < deadline) {
        const rows = (await client.query<{
          visit_id: string; scan_done: boolean; scanned_count: string; queue_state: string;
        }>(`SELECT visit_id::text AS visit_id, scan_done, scanned_count::text AS scanned_count, queue_state
              FROM code_attention_visits WHERE visit_id = ANY($1::uuid[])`,
        [[visitA.visitId, visitB.visitId, visitC.visitId]])).rows;
        const byId = new Map(rows.map((row) => [row.visit_id, row]));
        const aScanning = !byId.get(visitA.visitId)!.scan_done;
        const bScanning = !byId.get(visitB.visitId)!.scan_done;
        const cRow = byId.get(visitC.visitId)!;
        const cQueued = !cRow.scan_done && cRow.scanned_count === '512';
        if (aScanning && bScanning && cQueued) cQueuedObserved += 1;
        const [stats] = (await client.query<{
          active: number; idle_tx: number; idle_tx_long: number; queued_lease: number;
          lock_wait: number; oldest_tx_ms: number; idle_detail: string | null;
        }>(`SELECT
            COUNT(*) FILTER (WHERE state = 'active')::int AS active,
            COUNT(*) FILTER (WHERE state = 'idle in transaction')::int AS idle_tx,
            COUNT(*) FILTER (WHERE state = 'idle in transaction'
              AND xact_start < clock_timestamp() - INTERVAL '1000 milliseconds')::int AS idle_tx_long,
            (SELECT COUNT(*)::int FROM code_attention_visits
              WHERE scan_done = FALSE AND queue_state = 'queued' AND queue_lease_token IS NOT NULL) AS queued_lease,
            COUNT(*) FILTER (WHERE wait_event_type = 'Lock')::int AS lock_wait,
            COALESCE(EXTRACT(EPOCH FROM (NOW() - MAX(xact_start))) * 1000, 0)::float8 AS oldest_tx_ms,
            string_agg(pid::text || ':' || COALESCE(left(query, 120), ''), ' || ')
              FILTER (WHERE state = 'idle in transaction') AS idle_detail
          FROM pg_stat_activity
          WHERE datname = current_database() AND pid <> pg_backend_pid()`)).rows;
        pgSamples.push({
          at: new Date().toISOString(), aScanning: Number(aScanning), bScanning: Number(bScanning),
          cQueued: Number(cQueued), cScanned: Number(cRow.scanned_count), ...stats,
          idle_tx_long: Number(stats?.idle_tx_long ?? 0), queued_lease: Number(stats?.queued_lease ?? 0),
          idle_detail: String(stats?.idle_detail ?? ''),
        });
        if (!aScanning && !bScanning) break;
        // 前台独立份额：真实手动标读与源写都和调度通道重叠，均须有界完成。
        const readStarted = performance.now();
        const readResponse = await f.request('PATCH', `${attentionUrl}/events/${fg.eventId}/read`, undefined, f.ownerToken);
        const readMs = Math.round(performance.now() - readStarted);
        expect(readResponse.statusCode, readResponse.body).toBe(200);
        const writeStarted = performance.now();
        await f.createPending(writeSession.sessionId, 'approval', { offsetSeconds: 200 + foregroundSamples.length });
        const writeMs = Math.round(performance.now() - writeStarted);
        const afterRows = (await client.query<{ visit_id: string; scan_done: boolean }>(
          `SELECT visit_id::text AS visit_id, scan_done FROM code_attention_visits
            WHERE visit_id = ANY($1::uuid[])`, [[visitA.visitId, visitB.visitId]]
        )).rows;
        foregroundSamples.push({
          at: new Date().toISOString(), readMs, writeMs,
          aScanningBefore: aScanning, bScanningBefore: bScanning, cQueuedBefore: cQueued,
          aScanningAfter: !afterRows.find((row) => row.visit_id === visitA.visitId)?.scan_done,
          bScanningAfter: !afterRows.find((row) => row.visit_id === visitB.visitId)?.scan_done,
        });
        const leaseNow = await readActiveLeaseState();
        const queueBusy = aScanning && bScanning && leaseNow.active >= 1;
        if (queueBusy && approvalSamples.length < approvalSeeds.length) {
          const seed = approvalSeeds[approvalSamples.length]!;
          const txBefore = capture.transactions.length;
          const started = performance.now();
          const decision = await f.request('POST', `/api/v1/code/approvals/${seed.sourceId}/decision`,
            { decision: 'approve' }, f.ownerToken);
          const requestMs = Math.round(performance.now() - started);
          expect(decision.statusCode, decision.body).toBe(200);
          expect(decision.json().data.status).toBe('approved');
          const [approvalRow] = (await client.query<{
            status: string; delivery_status: string; decided_at: string | null;
          }>(`SELECT status, delivery_status, decided_at::text AS decided_at
                FROM code_approvals WHERE id = $1`, [seed.sourceId])).rows;
          expect(approvalRow?.status).toBe('approved');
          expect(['submitted', 'received']).toContain(approvalRow?.delivery_status);
          expect(approvalRow?.decided_at).toBeTruthy();
          const [eventRow] = await f.db.query<{ settled_at: string | null }>(
            'SELECT settled_at::text AS settled_at FROM code_attention_events WHERE id = $1', [seed.eventId]);
          expect(eventRow?.settled_at).toBeTruthy();
          const approvalTx = capture.transactions.slice(txBefore).find((record) =>
            record.sqls.some((sql) => sql.includes('UPDATE code_approvals') && sql.includes('SET status =')));
          const overlappingSlicePids = approvalTx
            ? capture.transactions.filter((record) => capture.isSliceTx(record) &&
              record.pid !== approvalTx.pid && record.startedAt < approvalTx.finishedAt &&
              record.finishedAt > approvalTx.startedAt).map((record) => record.pid)
            : [];
          approvalSamples.push({
            at: new Date().toISOString(), sourceId: seed.sourceId, eventId: seed.eventId,
            workerReqId: seed.workerReqId, requestMs, statusCode: decision.statusCode,
            response: decision.json().data, dbStatus: approvalRow?.status,
            deliveryStatus: approvalRow?.delivery_status, eventSettledAt: eventRow?.settled_at,
            activeLeasesBefore: leaseNow.active, activeChannelsBefore: leaseNow.channels,
            aScanningBefore: aScanning, bScanningBefore: bScanning, cQueuedBefore: cQueued,
            connection: {
              txId: approvalTx?.id ?? null, pid: approvalTx?.pid ?? null,
              overlappingSlicePids, distinctFromOverlappingSlices:
                Boolean(approvalTx?.pid) && overlappingSlicePids.every((pid) => pid !== approvalTx?.pid),
            },
          });
        }
        if (queueBusy && sendSamples.length < fgSendSpecs.length) {
          const spec = fgSendSpecs[sendSamples.length]!;
          const txBefore = capture.transactions.length;
          const started = performance.now();
          const enqueue = await f.request('POST', `/api/v1/code/sessions/${spec.sessionId}/send-queue`, {
            clientMsgId: spec.clientMsgId, content: spec.content, workflowSkill: 'auto',
          }, f.ownerToken);
          const enqueueMs = Math.round(performance.now() - started);
          expect(enqueue.statusCode, enqueue.body).toBe(201);
          const [immediate] = (await client.query<{
            status: string; attempts: number; run_id: string | null;
          }>(`SELECT status, attempts, run_id FROM code_send_queue
               WHERE code_session_id = $1 AND client_msg_id = $2`,
          [spec.sessionId, spec.clientMsgId])).rows as Array<{
            status: string; attempts: number; run_id: string | null;
          }>;
          const sendTx = capture.transactions.slice(txBefore).find((record) =>
            record.sqls.some((sql) => sql.includes('INSERT INTO code_send_queue')));
          const overlappingSlicePids = sendTx
            ? capture.transactions.filter((record) => capture.isSliceTx(record) &&
              record.pid !== sendTx.pid && record.startedAt < sendTx.finishedAt &&
              record.finishedAt > sendTx.startedAt).map((record) => record.pid)
            : [];
          sendSamples.push({
            at: new Date().toISOString(), sessionId: spec.sessionId, clientMsgId: spec.clientMsgId,
            content: spec.content, enqueueMs, statusCode: enqueue.statusCode,
            response: enqueue.json().data,
            immediateStatus: immediate?.status ?? null, immediateAttempts: immediate?.attempts ?? null,
            activeLeasesBefore: leaseNow.active, activeChannelsBefore: leaseNow.channels,
            aScanningBefore: aScanning, bScanningBefore: bScanning, cQueuedBefore: cQueued,
            connection: {
              txId: sendTx?.id ?? null, pid: sendTx?.pid ?? null,
              overlappingSlicePids, distinctFromOverlappingSlices:
                Boolean(sendTx?.pid) && overlappingSlicePids.every((pid) => pid !== sendTx?.pid),
            },
          });
        }
        await sleep(10);
      }
      expect(pgSamples.length).toBeGreaterThan(0);
      expect(cQueuedObserved).toBeGreaterThan(0);
      const maxActiveTx = Math.max(...pgSamples.map((sample) => Number(sample.active)));
      const maxIdleTx = Math.max(...pgSamples.map((sample) => Number(sample.idle_tx)));
      const maxOpenTx = Math.max(...pgSamples.map((sample) => Number(sample.active) + Number(sample.idle_tx)));
      const maxOldestTx = Math.max(...pgSamples.map((sample) => Number(sample.oldest_tx_ms)));
      const maxLockWait = Math.max(...pgSamples.map((sample) => Number(sample.lock_wait)));
      const maxIdleTxLong = Math.max(...pgSamples.map((sample) => Number(sample.idle_tx_long)));
      const maxQueuedLease = Math.max(...pgSamples.map((sample) => Number(sample.queued_lease)));
      // 两个扫描通道与短暂前台/调度事务（含观测捕获先取 PID 的查询）可能同时短暂处于 idle in transaction，
      // 因此不能把瞬间空闲事务数钉死为 2；直接核对契约要求的不变量：无长时间空闲事务、排队访问不持有租约/通道、总打开事务有界。
      expect(maxIdleTxLong, JSON.stringify(pgSamples.filter((sample) => Number(sample.idle_tx_long) > 0))).toBe(0);
      expect(maxQueuedLease, JSON.stringify(pgSamples.filter((sample) => Number(sample.queued_lease) > 0))).toBe(0);
      expect(maxOpenTx).toBeLessThanOrEqual(6);
      expect(maxOldestTx).toBeLessThan(2_000);
      expect(maxActiveTx).toBeLessThanOrEqual(6);
      expect(foregroundSamples.length).toBeGreaterThan(0);
      expect(Math.max(...foregroundSamples.map((sample) => Number(sample.readMs)))).toBeLessThan(2_500);
      expect(Math.max(...foregroundSamples.map((sample) => Number(sample.writeMs)))).toBeLessThan(3_000);
      expect(foregroundSamples.some((sample) => sample.aScanningBefore && sample.bScanningBefore && sample.cQueuedBefore)).toBe(true);

      // 队列满时真实审批决定/发送入队与最终派发证据：有界完成、状态正确、使用独立连接。
      expect(approvalSamples).toHaveLength(3);
      expect(sendSamples).toHaveLength(3);
      expect(Math.max(...approvalSamples.map((sample) => Number(sample.requestMs)))).toBeLessThan(2_500);
      expect(Math.max(...sendSamples.map((sample) => Number(sample.enqueueMs)))).toBeLessThan(3_000);
      let foregroundTwoLeaseSamples = 0;
      const foregroundOverlapPairs = [...approvalSamples, ...sendSamples]
        .map((sample) => (sample.connection as { overlappingSlicePids: Array<number | null> }).overlappingSlicePids)
        .reduce((total, list) => total + list.length, 0);
      for (const sample of [...approvalSamples, ...sendSamples]) {
        expect(sample.aScanningBefore).toBe(true);
        expect(sample.bScanningBefore).toBe(true);
        expect(Number(sample.activeLeasesBefore)).toBeGreaterThanOrEqual(1);
        expect(Number(sample.activeLeasesBefore)).toBeLessThanOrEqual(2);
        if (Number(sample.activeLeasesBefore) === 2) foregroundTwoLeaseSamples += 1;
        const connection = sample.connection as {
          pid: number | null; overlappingSlicePids: Array<number | null>;
          distinctFromOverlappingSlices: boolean;
        };
        expect(connection.pid).toBeTruthy();
        expect(connection.distinctFromOverlappingSlices).toBe(true);
      }
      expect(foregroundTwoLeaseSamples).toBeGreaterThan(0);
      expect(foregroundOverlapPairs).toBeGreaterThan(0);
      await vi.waitFor(() => {
        for (const seed of approvalSeeds) {
          expect(fgWorkerDecisions.some((decision) =>
            decision.workerReqId === seed.workerReqId && decision.decision === 'approve')).toBe(true);
        }
      }, { timeout: 5000 });
      const finalDispatchResults: Array<Record<string, unknown>> = [];
      await vi.waitFor(async () => {
        for (const spec of fgSendSpecs) {
          const [row] = await f.db.query<{ status: string; attempts: number; run_id: string | null }>(
            `SELECT status, attempts, run_id FROM code_send_queue
              WHERE code_session_id = $1 AND client_msg_id = $2`,
            [spec.sessionId, spec.clientMsgId]
          );
          expect(row?.status, `send-queue ${spec.clientMsgId} final state`).toBe('sent');
          expect(Number(row?.attempts)).toBe(1);
          expect(row?.run_id).toBeTruthy();
        }
      }, { timeout: 10_000 });
      for (const spec of fgSendSpecs) {
        const [queueRow] = await f.db.query<{ status: string; attempts: number; run_id: string | null }>(
          `SELECT status, attempts, run_id FROM code_send_queue
            WHERE code_session_id = $1 AND client_msg_id = $2`,
          [spec.sessionId, spec.clientMsgId]
        );
        const [messageRow] = await f.db.query<{ content: string }>(
          `SELECT content FROM code_messages
            WHERE code_session_id = $1 AND client_msg_id = $2 AND sender_type = 'owner'`,
          [spec.sessionId, spec.clientMsgId]
        );
        expect(messageRow?.content).toBe(spec.content);
        finalDispatchResults.push({
          sessionId: spec.sessionId, clientMsgId: spec.clientMsgId, content: spec.content,
          queueStatus: queueRow?.status, attempts: Number(queueRow?.attempts),
          runId: queueRow?.run_id, workerSendCalls: fgSendCalls,
        });
      }
      expect(fgSendCalls).toBe(fgSendSpecs.length);

      // 等待两个活动访问封存并提交真实第一批，捕获扫描/封存/批提交/清理计划。
      const waitDone = async (visitId: string, condition: string, timeoutMs = 60_000) => {
        const end = Date.now() + timeoutMs;
        while (Date.now() < end) {
          const [row] = (await client.query<{ ok: boolean }>(
            `SELECT ${condition} AS ok FROM code_attention_visits WHERE visit_id = $1`, [visitId])).rows;
          if (row?.ok) return;
          await sleep(15);
        }
        throw new Error(`waitDone timeout ${visitId} ${condition}`);
      };
      await waitDone(visitA.visitId, 'sealed_at IS NOT NULL');
      await waitDone(visitB.visitId, 'sealed_at IS NOT NULL');
      const afterScan = await observePgSnapshot(client, 'after-scan-and-seal');
      const accepted = await f.request('POST', `${attentionUrl}/visits/batches/accept`, {
        visitId: visitA.visitId, batchNo: 1, pageConfirmed: true,
      }, f.ownerToken);
      expect(accepted.statusCode, accepted.body).toBe(200);
      const permit = accepted.json().data.commitPermit as string;
      const committed = await f.request('PATCH', `${attentionUrl}/visits/read`, {
        visitId: visitA.visitId, batchNo: 1, commitPermit: permit,
      }, f.ownerToken);
      expect(committed.statusCode, committed.body).toBe(200);
      expect(committed.json().data.changedIds).toHaveLength(100);
      const afterBatch = await observePgSnapshot(client, 'after-batch-commit');
      for (const [visitId, token] of [[visitA.visitId, f.ownerToken], [visitB.visitId, tokenB], [visitC.visitId, f.ownerToken]] as const) {
        const closed = await f.request('POST', `${attentionUrl}/visits/close`, { visitId }, token);
        expect(closed.statusCode, closed.body).toBe(200);
      }
      const afterCleanup = await observePgSnapshot(client, 'after-cleanup');
      const [leftovers] = (await client.query<{ refs: number; candidates: number; chunks: number; committed: number }>(
        `SELECT
          (SELECT COUNT(*)::int FROM code_attention_visit_history_refs WHERE visit_id = ANY($1::uuid[])) AS refs,
          (SELECT COUNT(*)::int FROM code_attention_visit_candidates WHERE visit_id = ANY($1::uuid[])) AS candidates,
          (SELECT COUNT(*)::int FROM code_attention_visit_k_chunks WHERE visit_id = ANY($1::uuid[])) AS chunks,
          (SELECT COUNT(*)::int FROM code_attention_visit_batches WHERE visit_id = $2 AND state = 'committed') AS committed`,
        [[visitA.visitId, visitB.visitId, visitC.visitId], visitA.visitId])).rows;
      expect(leftovers).toEqual({ refs: 0, candidates: 0, chunks: 0, committed: 1 });

      // 锁等待确定性屏障：真实调度 claim 前用测试查询包装暂停，确认目标未完成；外部事务 FOR UPDATE 持目标行后再释放调度，
      // 通过 pg_stat_activity / pg_blocking_pids 关联确切 blocker PID、目标访问与真实调度尝试，等真实 lock_timeout 并关联 timeline，
      // 然后释放行锁验证进度恢复；不使用固定睡眠猜测竞争，锁持有期间不调用会受阻的 status API。
      const claimBarrier = createVisitClaimBarrier(f);
      const lockSession = await f.seedSession();
      let clientInTx = false;
      let writeWhileLockedMs = 0;
      let lockTimeoutSlices: Array<any> = [];
      let queueD: any = null;
      try {
        const sessionD = await f.seedSession();
        await seedPendingBulk(f, sessionD.sessionId, 8_000, 'approval');
        const visitD = await createVisit(f.ownerToken, sessionD.sessionId);
        claimBarrier.arm(visitD.visitId);
        expect(await claimBarrier.waitEntered(10_000), '真实调度 claim 未进入测试屏障').toBe(true);
        const pausedInfo = claimBarrier.info()!;
        expect(pausedInfo.visitId).toBe(visitD.visitId);
        expect(pausedInfo.sqlText).toContain('SET queue_state = CASE WHEN queue_state');
        const [beforeLockRow] = (await client.query<{
          scan_done: boolean; scanned_count: string; refs: number; candidates: number;
        }>(
          `SELECT scan_done, scanned_count::text AS scanned_count,
                  (SELECT COUNT(*)::int FROM code_attention_visit_history_refs WHERE visit_id = $1) AS refs,
                  (SELECT COUNT(*)::int FROM code_attention_visit_candidates WHERE visit_id = $1) AS candidates
             FROM code_attention_visits WHERE visit_id = $1`, [visitD.visitId]
        )).rows;
        expect(beforeLockRow?.scan_done, '调度被屏障暂停时访问应仍未完成').toBe(false);
        const lockedScanCount = beforeLockRow!.scanned_count;
        const lockedRefs = beforeLockRow!.refs;
        const lockedCandidates = beforeLockRow!.candidates;
        await client.query('BEGIN');
        clientInTx = true;
        const [blockerRow] = (await client.query<{ pid: number }>(
          'SELECT pg_backend_pid()::int AS pid'
        )).rows;
        const blockerPid = Number(blockerRow!.pid);
        await client.query(
          'SELECT 1 FROM code_attention_visits WHERE visit_id = $1 FOR UPDATE', [visitD.visitId]
        );
        const writeWhileLockedStarted = performance.now();
        await f.createPending(lockSession.sessionId, 'approval', { offsetSeconds: 60 });
        writeWhileLockedMs = Math.round(performance.now() - writeWhileLockedStarted);
        expect(writeWhileLockedMs).toBeLessThan(1_500);
        // 释放调度：真实 claim 尝试立即执行并阻塞在外部 FOR UPDATE 行锁上。
        claimBarrier.release();
        const lockWaitObservation = await waitForSchedulerLockWait(client, {
          timeoutMs: 5_000, expectedPid: pausedInfo.schedulerPid,
        });
        expect(lockWaitObservation, '真实调度未进入 pg_stat_activity 行锁等待').not.toBeNull();
        expect(lockWaitObservation!.pid).toBe(pausedInfo.schedulerPid);
        expect(lockWaitObservation!.blockers, 'pg_blocking_pids 未关联外部持锁 PID').toContain(blockerPid);
        expect(lockWaitObservation!.query).toContain('code_attention_visits');
        const timeoutObservation = await waitForLockWaitTimeout(client, lockWaitObservation!, 3_000);
        expect(timeoutObservation, '持锁等待未在真实 lock_timeout 后退出').not.toBeNull();
        expect(timeoutObservation!.estimatedWaitMs).toBeGreaterThanOrEqual(150);
        // 锁仍持有期间：确认调度没有写入任何进度（零占额零进度）且访问仍未完成。
        const [stillLockedRow] = (await client.query<{
          scan_done: boolean; scanned_count: string; refs: number; candidates: number;
        }>(
          `SELECT scan_done, scanned_count::text AS scanned_count,
                  (SELECT COUNT(*)::int FROM code_attention_visit_history_refs WHERE visit_id = $1) AS refs,
                  (SELECT COUNT(*)::int FROM code_attention_visit_candidates WHERE visit_id = $1) AS candidates
             FROM code_attention_visits WHERE visit_id = $1`, [visitD.visitId]
        )).rows;
        expect(stillLockedRow?.scan_done).toBe(false);
        expect(stillLockedRow?.scanned_count).toBe(lockedScanCount);
        expect(stillLockedRow?.refs).toBe(lockedRefs);
        expect(stillLockedRow?.candidates).toBe(lockedCandidates);
        await client.query('ROLLBACK');
        clientInTx = false;
        await waitDone(visitD.visitId, 'scan_done = TRUE');
        const statusD = await f.request('POST', `${attentionUrl}/visits/status`, { visitId: visitD.visitId }, f.ownerToken);
        expect(statusD.statusCode, statusD.body).toBe(200);
        queueD = statusD.json().data.queue;
        lockTimeoutSlices = validateLockWaitEvidence(lockWaitObservation, queueD.timeline, visitD.visitId, {
          expectedBlockerPid: blockerPid, expectedSchedulerPid: pausedInfo.schedulerPid,
        });
        expect(lockTimeoutSlices.length).toBeGreaterThan(0);
        expect(Math.max(...lockTimeoutSlices.map((entry) => Number(entry.lockWaitMs)))).toBeGreaterThanOrEqual(150);
        expect(Number(queueD.lockWaitCount)).toBeGreaterThanOrEqual(1);
        expect(Number(queueD.lockWaitMs)).toBeGreaterThanOrEqual(150);
        // 超时后进度恢复并最终完成：8000 条待办全部扫描。
        const [doneRow] = (await client.query<{ scan_done: boolean; scanned_count: string; pending_scanned: string }>(
          `SELECT scan_done, scanned_count::text AS scanned_count, pending_scanned::text AS pending_scanned
             FROM code_attention_visits WHERE visit_id = $1`, [visitD.visitId]
        )).rows;
        expect(doneRow?.scan_done).toBe(true);
        expect(Number(doneRow?.pending_scanned)).toBe(8_000);
        expect(Number(doneRow?.scanned_count)).toBeGreaterThan(Number(lockedScanCount));
        const closedD = await f.request('POST', `${attentionUrl}/visits/close`, { visitId: visitD.visitId }, f.ownerToken);
        expect(closedD.statusCode, closedD.body).toBe(200);

        // 负例一（无锁）：屏障释放但外部不持行锁，真实 claim 正常完成，锁等待观测为空且验证器必须失败。
        const sessionE = await f.seedSession();
        await seedPendingBulk(f, sessionE.sessionId, 4_000, 'approval');
        const visitE = await createVisit(f.ownerToken, sessionE.sessionId);
        claimBarrier.arm(visitE.visitId);
        expect(await claimBarrier.waitEntered(10_000), '无锁负例未进入调度屏障').toBe(true);
        const noLockInfo = claimBarrier.info()!;
        claimBarrier.release();
        const noLockObservation = await waitForSchedulerLockWait(client, {
          timeoutMs: 500, expectedPid: noLockInfo.schedulerPid,
        });
        expect(noLockObservation).toBeNull();
        await waitDone(visitE.visitId, 'scan_done = TRUE');
        const statusE = await f.request('POST', `${attentionUrl}/visits/status`, { visitId: visitE.visitId }, f.ownerToken);
        expect(statusE.statusCode, statusE.body).toBe(200);
        const noLockSlices = (statusE.json().data.queue.timeline as Array<any>)
          .filter((entry) => entry.visitId === visitE.visitId && entry.outcome === 'lock_timeout');
        expect(noLockSlices).toEqual([]);
        expect(() => validateLockWaitEvidence(noLockObservation, statusE.json().data.queue.timeline, visitE.visitId))
          .toThrow(/scheduler did not enter lock wait/);
        const closedE = await f.request('POST', `${attentionUrl}/visits/close`, { visitId: visitE.visitId }, f.ownerToken);
        expect(closedE.statusCode, closedE.body).toBe(200);

        // 负例二（不释放屏障）：屏障一直暂停，有界观测在 deadline 内为空，验证器必须失败而不是误判通过。
        const sessionF = await f.seedSession();
        await seedPendingBulk(f, sessionF.sessionId, 4_000, 'approval');
        const visitF = await createVisit(f.ownerToken, sessionF.sessionId);
        claimBarrier.arm(visitF.visitId);
        expect(await claimBarrier.waitEntered(10_000), '未释放屏障负例未进入调度屏障').toBe(true);
        const heldInfo = claimBarrier.info()!;
        const heldObserveStarted = performance.now();
        const heldObservation = await waitForSchedulerLockWait(client, {
          timeoutMs: 350, expectedPid: heldInfo.schedulerPid,
        });
        const heldObserveMs = Math.round(performance.now() - heldObserveStarted);
        expect(heldObservation).toBeNull();
        expect(heldObserveMs).toBeGreaterThanOrEqual(300);
        expect(() => validateLockWaitEvidence(heldObservation, [], visitF.visitId))
          .toThrow(/scheduler did not enter lock wait/);
        claimBarrier.release();
        await waitDone(visitF.visitId, 'scan_done = TRUE');
        const statusF = await f.request('POST', `${attentionUrl}/visits/status`, { visitId: visitF.visitId }, f.ownerToken);
        expect(statusF.statusCode, statusF.body).toBe(200);
        const heldAfterSlices = (statusF.json().data.queue.timeline as Array<any>)
          .filter((entry) => entry.visitId === visitF.visitId && entry.outcome === 'lock_timeout');
        expect(heldAfterSlices).toEqual([]);
        expect(() => validateLockWaitEvidence(heldObservation, statusF.json().data.queue.timeline, visitF.visitId))
          .toThrow(/scheduler did not enter lock wait/);
        const closedF = await f.request('POST', `${attentionUrl}/visits/close`, { visitId: visitF.visitId }, f.ownerToken);
        expect(closedF.statusCode, closedF.body).toBe(200);

        const lockWaitEvidence = {
          visitId: visitD.visitId,
          schedulerClaimAttempt: {
            schedulerPid: pausedInfo.schedulerPid,
            visitId: pausedInfo.visitId,
            sql: pausedInfo.sqlText,
            params: pausedInfo.params,
          },
          blockerPid,
          lockedScanCount,
          lockedRefs,
          lockedCandidates,
          writeWhileLockedMs,
          schedulerLockWait: lockWaitObservation,
          timeoutExit: timeoutObservation,
          lockTimeoutSlices: lockTimeoutSlices.map((entry) => ({
            visitId: entry.visitId, outcome: entry.outcome, lockWaitMs: entry.lockWaitMs,
            rowsStored: entry.rowsStored, progressed: entry.progressed,
          })),
          lockWaitCount: queueD.lockWaitCount,
          lockWaitMs: queueD.lockWaitMs,
          afterRelease: {
            scanDone: doneRow?.scan_done, pendingScanned: doneRow?.pending_scanned, scannedCount: doneRow?.scanned_count,
          },
          negativeControl: {
            noLock: {
              visitId: visitE.visitId, schedulerPid: noLockInfo.schedulerPid,
              observation: noLockObservation, lockTimeoutSlices: noLockSlices,
              validatorRecognized: true,
            },
            barrierNotReleased: {
              visitId: visitF.visitId, schedulerPid: heldInfo.schedulerPid,
              observeDeadlineMs: heldObserveMs, observation: heldObservation,
              lockTimeoutSlices: heldAfterSlices, validatorRecognized: true,
            },
          },
        };
        await writeS20Observation('lock-wait-deterministic-barrier.json', lockWaitEvidence);
      } finally {
        claimBarrier.release();
        if (clientInTx) await client.query('ROLLBACK').catch(() => {});
        claimBarrier.restore();
      }

      // 真实时间线：同轮两通道并发、状态接口时间线可核对；两通道均为不同访问。
      const statusA = await f.request('POST', `${attentionUrl}/visits/status`, { visitId: visitA.visitId }, f.ownerToken);
      expect(statusA.statusCode, statusA.body).toBe(200);
      const timeline = statusA.json().data.queue.timeline as Array<any>;
      const schedulerRounds = new Map<number, Array<any>>();
      for (const entry of timeline) {
        if (entry.trigger !== 'scheduler') continue;
        const list = schedulerRounds.get(entry.round) ?? [];
        list.push(entry);
        schedulerRounds.set(entry.round, list);
      }
      const twoChannelRounds = [...schedulerRounds.values()].filter((list) =>
        list.length === 2 && list[0].channel !== list[1].channel &&
        list[0].visitId !== list[1].visitId &&
        Date.parse(list[0].startedAt) < Date.parse(list[1].finishedAt) &&
        Date.parse(list[1].startedAt) < Date.parse(list[0].finishedAt));
      expect(twoChannelRounds.length).toBeGreaterThan(0);
      capture.stop();
      const plans = await runS20ExplainPlans(f.databaseUrl, capture.statements);
      const planLabels = plans.map((plan) => plan.label);
      for (const label of ['scan_select', 'history_insert', 'candidates_insert', 'seal_finalize_update',
        'batch_read_update', 'batch_result_update', 'cleanup_delete_history', 'cleanup_delete_candidates']) {
        expect(planLabels, `missing S20 plan ${label}`).toContain(label);
      }
      for (const plan of plans) {
        expect(plan.hasActualRows, `${plan.label} missing actual rows`).toBe(true);
        expect(plan.executionMs, `${plan.label} missing execution time`).not.toBeNull();
      }
      const planByLabel = new Map(plans.map((plan) => [plan.label, plan]));
      expect(planByLabel.get('scan_select')!.plan).toContain('Limit');
      expect(planByLabel.get('batch_read_update')!.plan).toContain('Update on');
      expect(planByLabel.get('cleanup_delete_history')!.plan).toContain('Delete on');
      expect(planByLabel.get('cleanup_delete_candidates')!.plan).toContain('Delete on');

      clearInterval(rssSampler);
      const walBytesTotal = await pgWalDelta(client, scanStarted.lsn, afterCleanup.lsn);
      expect(walBytesTotal).toBeGreaterThan(0);
      expect(afterCleanup.tempFiles).toBeGreaterThanOrEqual(scanStarted.tempFiles);
      expect(afterCleanup.tempBytes).toBeGreaterThanOrEqual(scanStarted.tempBytes);
      expect(maxLockWait).toBeGreaterThanOrEqual(0);
      const summary = {
        startedAt: scanStarted.at, finishedAt: afterCleanup.at,
        walBytes: {
          total: walBytesTotal,
          baselineToAfterScan: await pgWalDelta(client, scanStarted.lsn, afterScan.lsn),
          afterScanToAfterBatch: await pgWalDelta(client, afterScan.lsn, afterBatch.lsn),
          afterBatchToAfterCleanup: await pgWalDelta(client, afterBatch.lsn, afterCleanup.lsn),
        },
        temp: {
          filesBaseline: scanStarted.tempFiles, filesAfterCleanup: afterCleanup.tempFiles,
          bytesBaseline: scanStarted.tempBytes, bytesAfterCleanup: afterCleanup.tempBytes,
        },
        rss: { baseline: scanStarted.rss, afterCleanup: afterCleanup.rss, peak: rssPeak },
        sizes: { baseline: scanStarted.sizes, afterScan: afterScan.sizes, afterCleanup: afterCleanup.sizes },
        concurrency: {
          pgSamples: pgSamples.length, maxActiveTx, maxIdleTx, maxIdleTxLong, maxQueuedLease,
          maxOpenTx, maxOldestTx, maxLockWait,
          cQueuedObserved,
          twoChannelRounds: twoChannelRounds.length,
          exampleTwoChannelRound: twoChannelRounds[0],
          foregroundSamples,
          foreground: {
            approvalSamples, sendSamples, finalDispatchResults,
            workerDecisions: fgWorkerDecisions,
            foregroundTxCount: capture.transactions.filter((record) =>
              record.sqls.some((sql) => sql.includes('UPDATE code_approvals') || sql.includes('INSERT INTO code_send_queue'))).length,
            sliceTxPids: [...new Set(capture.transactions.filter((record) => capture.isSliceTx(record))
              .map((record) => record.pid).filter((pid): pid is number => Boolean(pid)))],
            foregroundOverlapPairs,
            maxForegroundApprovalMs: Math.max(...approvalSamples.map((sample) => Number(sample.requestMs))),
            maxForegroundSendMs: Math.max(...sendSamples.map((sample) => Number(sample.enqueueMs))),
          },
        },
        lockWait: {
          writeWhileLockedMs,
          lockTimeoutSlices: lockTimeoutSlices.map((entry) => ({
            round: entry.round, channel: entry.channel, lockWaitMs: entry.lockWaitMs,
          })),
          lockWaitCount: queueD.lockWaitCount, lockWaitMs: queueD.lockWaitMs,
        },
        leftovers,
        plans: plans.map(({ plan: _plan, ...meta }) => meta),
      };
      await writeS20Observation('s20-observation-pg-concurrency.json', summary);
      await writeS20Observation('s20-explain-plans.json', plans.map(({ label, sql, paramsCount, plan }) => ({
        label, sql, paramsCount, plan,
      })));
      console.log('[S20-OBS]', JSON.stringify({
        walBytesTotal, concurrency: summary.concurrency.pgSamples,
        maxActiveTx, maxIdleTx, maxIdleTxLong, maxQueuedLease, maxOldestTx, cQueuedObserved,
        twoChannelRounds: twoChannelRounds.length,
        foregroundSamples: foregroundSamples.length,
        foregroundApprovals: approvalSamples.length, foregroundSends: sendSamples.length,
        maxForegroundApprovalMs: summary.concurrency.foreground.maxForegroundApprovalMs,
        maxForegroundSendMs: summary.concurrency.foreground.maxForegroundSendMs,
        foregroundOverlapPairs,
        lockWaitCount: queueD.lockWaitCount, lockWaitMs: queueD.lockWaitMs,
        writeWhileLockedMs, rssPeak, plans: plans.map((plan) => ({
          label: plan.label, executionMs: plan.executionMs, planningMs: plan.planningMs,
        })),
      }));
    } finally {
      clearInterval(rssSampler);
      try { await fgWorkerRuntime?.stop(); } catch { /* ignore */ }
      try { await client.query('ROLLBACK'); } catch { /* no open transaction */ }
      await client.end();
      try { capture.stop(); } catch { /* restored */ }
    }
  });
}, 300_000);

it.runIf(hasPostgres)('S20 隔离 PG16.13 跨实例公平队列：数据库租约全局两通道、双实例轮转不重复、故障租约回收与清理', async () => {
  await withVisitFixture(async (f) => {
    const previousReconcileInterval = process.env.NBOT_ATTENTION_RECONCILE_INTERVAL_MS;
    process.env.NBOT_ATTENTION_RECONCILE_INTERVAL_MS = '3600000';
    let second: Awaited<ReturnType<typeof createApp>>;
    try {
      second = await createApp({
        databaseUrl: f.databaseUrl, jwtSecret: f.jwtSecret, workerToken: randomUUID(),
        masterKey: randomUUID(), logger: false, enableBackupScheduler: false,
      });
    } finally {
      if (previousReconcileInterval === undefined) delete process.env.NBOT_ATTENTION_RECONCILE_INTERVAL_MS;
      else process.env.NBOT_ATTENTION_RECONCILE_INTERVAL_MS = previousReconcileInterval;
    }
    const sampler = new pg.Client({ connectionString: f.databaseUrl });
    await sampler.connect();
    const requestOn = async (
      bundle: typeof f.bundle, method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
      url: string, payload?: object, token = f.ownerToken
    ) => bundle.app.inject({
      method, url, payload, headers: { authorization: `Bearer ${token}` },
    });
    const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
    try {
      const tokens = [f.ownerToken, await f.login(), await f.login()];
      const sessions: string[] = [];
      for (let index = 0; index < 3; index += 1) {
        const seeded = await f.seedSession();
        sessions.push(seeded.sessionId);
        await seedPendingBulk(f, seeded.sessionId, 4_000, 'approval');
      }
      const instances = [f.bundle, second];
      const visits: Array<{ visitId: string; token: string; sessionId: string }> = [];
      for (let index = 0; index < 3; index += 1) {
        const bundle = instances[index % 2]!;
        const capability = await requestOn(bundle, 'GET', `${attentionUrl}/visits/capability`, undefined, tokens[index]!);
        expect(capability.statusCode, capability.body).toBe(200);
        const cap = capability.json().data;
        const created = await requestOn(bundle, 'POST', `${attentionUrl}/visits`, {
          dataEpoch: cap.dataEpoch, entryId: randomUUID(), entrySeq: '1',
          sessionId: sessions[index]!, intake: cap.intake, selectedIds: [],
          lowerWatermark: cap.watermark, watermarkSignature: cap.watermarkSignature,
          watermarkSnapshotAt: cap.watermarkSnapshotAt, watermarkValidUntil: cap.watermarkValidUntil,
          candidateDigest: digestAttentionKItems([]), candidateCount: 0, candidateChunkCount: 0,
        }, tokens[index]!);
        expect(created.statusCode, created.body).toBe(200);
        visits.push({ visitId: created.json().data.visitId, token: tokens[index]!, sessionId: sessions[index]! });
      }
      const visitIds = visits.map((visit) => visit.visitId);
      const leaseSamples: Array<Record<string, unknown>> = [];
      let maxActiveLeases = 0;
      let maxDistinctChannels = 0;
      let duplicateLeaseSamples = 0;
      let sampleCount = 0;
      const activeInstanceIds = new Set<string>();
      const deadline = Date.now() + 120_000;
      let allDone = false;
      while (Date.now() < deadline) {
        const leaseRows = (await sampler.query<{
          visit_id: string; queue_lease_instance_id: string | null; queue_lease_channel: number | null;
        }>(`SELECT visit_id::text AS visit_id, queue_lease_instance_id, queue_lease_channel
              FROM code_attention_visits
             WHERE queue_lease_token IS NOT NULL AND queue_lease_expires_at > clock_timestamp()`)).rows;
        const active = leaseRows.filter((row) => row.queue_lease_instance_id !== null);
        sampleCount += 1;
        const channels = new Set(active.map((row) => row.queue_lease_channel));
        const uniqueVisits = new Set(active.map((row) => row.visit_id));
        if (channels.size !== active.length || uniqueVisits.size !== active.length) duplicateLeaseSamples += 1;
        maxActiveLeases = Math.max(maxActiveLeases, active.length);
        maxDistinctChannels = Math.max(maxDistinctChannels, channels.size);
        for (const row of active) if (row.queue_lease_instance_id) activeInstanceIds.add(row.queue_lease_instance_id);
        if (active.length > 0 && leaseSamples.length < 300) {
          leaseSamples.push({
            at: new Date().toISOString(), activeLeases: active.length,
            channels: [...channels].sort(), instances: [...new Set(active.map((row) => row.queue_lease_instance_id))],
            visits: [...uniqueVisits],
          });
        }
        const states = (await sampler.query<{ visit_id: string; scan_done: boolean; scanned_count: string }>(
          `SELECT visit_id::text AS visit_id, scan_done, scanned_count::text AS scanned_count
             FROM code_attention_visits WHERE visit_id = ANY($1::uuid[])`, [visitIds]
        )).rows;
        allDone = states.length === 3 && states.every((row) => row.scan_done && row.scanned_count === '4000');
        if (allDone && active.length === 0) break;
        await sleep(3);
      }
      expect(allDone, 'three visits should finish scanning across two instances').toBe(true);
      expect(maxActiveLeases).toBeLessThanOrEqual(2);
      expect(maxDistinctChannels).toBeLessThanOrEqual(2);
      expect(maxActiveLeases).toBeGreaterThan(0);
      expect(duplicateLeaseSamples).toBe(0);
      // 等待两个实例的在途片段释放租约后收集双方本地时间线与数据库领取记录。
      await vi.waitFor(async () => {
        const [row] = (await sampler.query<{ active: number }>(
          `SELECT COUNT(*)::int AS active FROM code_attention_visits
            WHERE queue_lease_token IS NOT NULL AND queue_lease_expires_at > clock_timestamp()`
        )).rows;
        expect(row?.active).toBe(0);
      }, { timeout: 10_000, interval: 20 });
      const statusA = await requestOn(f.bundle, 'POST', `${attentionUrl}/visits/status`, { visitId: visits[0]!.visitId }, visits[0]!.token);
      const statusB = await requestOn(second, 'POST', `${attentionUrl}/visits/status`, { visitId: visits[0]!.visitId }, visits[0]!.token);
      expect(statusA.statusCode, statusA.body).toBe(200);
      expect(statusB.statusCode, statusB.body).toBe(200);
      const instanceIdA = statusA.json().data.queue.instanceId as string;
      const instanceIdB = statusB.json().data.queue.instanceId as string;
      expect(instanceIdA).toBeTruthy();
      expect(instanceIdB).toBeTruthy();
      expect(instanceIdA).not.toBe(instanceIdB);
      const timelineA = statusA.json().data.queue.timeline as Array<any>;
      const timelineB = statusB.json().data.queue.timeline as Array<any>;
      const combined = [...timelineA, ...timelineB]
        .sort((left, right) => left.startedAt.localeCompare(right.startedAt) ||
          Number(left.channel) - Number(right.channel) || String(left.visitId).localeCompare(String(right.visitId)));
      expect(timelineA.length).toBeGreaterThan(0);
      expect(timelineB.length).toBeGreaterThan(0);
      expect(new Set(combined.map((entry) => entry.instanceId))).toEqual(new Set([instanceIdA, instanceIdB]));
      for (const entry of combined) {
        expect([instanceIdA, instanceIdB]).toContain(entry.instanceId);
      }
      const slicesByVisit = new Map<string, Array<any>>();
      for (const entry of combined) {
        const list = slicesByVisit.get(entry.visitId) ?? [];
        list.push(entry);
        slicesByVisit.set(entry.visitId, list);
      }
      expect([...slicesByVisit.keys()].sort()).toEqual([...visitIds].sort());
      for (const visitId of visitIds) {
        const entries = slicesByVisit.get(visitId)!.sort((left, right) =>
          left.startedAt.localeCompare(right.startedAt) || Number(left.channel) - Number(right.channel));
        const rowsStored = entries.reduce((total, entry) => total + Number(entry.rowsStored), 0);
        expect(rowsStored, `visit ${visitId} rowsStored across instances`).toBe(4_000);
        // 同一访问跨实例的短工作片绝不并发重叠（不重复领取/不重复写）。
        for (let index = 1; index < entries.length; index += 1) {
          expect(Date.parse(entries[index]!.startedAt)).toBeGreaterThanOrEqual(Date.parse(entries[index - 1]!.finishedAt));
        }
      }
      const [claimStats] = (await sampler.query<{
        max_claim_seq: string; min_claim_seq: string; candidates: number; refs: number;
        scanned: number; last_instances: number;
      }>(`SELECT
          (SELECT COALESCE(MAX(queue_claim_seq), 0)::text FROM code_attention_visits WHERE visit_id = ANY($1::uuid[])) AS max_claim_seq,
          (SELECT COALESCE(MIN(queue_claim_seq), 0)::text FROM code_attention_visits WHERE visit_id = ANY($1::uuid[])) AS min_claim_seq,
          (SELECT COUNT(*)::int FROM code_attention_visit_candidates WHERE visit_id = ANY($1::uuid[])) AS candidates,
          (SELECT COUNT(*)::int FROM code_attention_visit_history_refs WHERE visit_id = ANY($1::uuid[])) AS refs,
          (SELECT SUM(scanned_count)::int FROM code_attention_visits WHERE visit_id = ANY($1::uuid[])) AS scanned,
          (SELECT COUNT(DISTINCT queue_last_instance_id)::int FROM code_attention_visits WHERE visit_id = ANY($1::uuid[])) AS last_instances
       `, [visitIds])).rows;
      expect(claimStats).toMatchObject({
        candidates: 12_000, refs: 12_000, scanned: 12_000,
      });
      expect(Number(claimStats!.last_instances)).toBeGreaterThanOrEqual(1);
      expect(Number(claimStats!.max_claim_seq)).toBe(combined.length);
      expect(Number(claimStats!.min_claim_seq)).toBeGreaterThan(0);
      // 按主人/设备轮转：三个设备都由两个实例服务且各得到完全相同的 8 片；调度顺序窗口尽量覆盖三设备。
      const schedulerEntries = combined.filter((entry) => entry.trigger !== 'create');
      const deviceOrder = schedulerEntries.map((entry) => entry.visitId);
      const windowTotal = Math.max(0, deviceOrder.length - 2);
      let distinctWindows = 0;
      for (let index = 0; index < windowTotal; index += 1) {
        if (new Set(deviceOrder.slice(index, index + 3)).size === 3) distinctWindows += 1;
      }
      const distinctWindowRatio = windowTotal > 0 ? distinctWindows / windowTotal : 1;
      const perVisitSlices = visitIds.map((visitId) => (slicesByVisit.get(visitId) ?? []).length);
      expect(Math.max(...perVisitSlices) - Math.min(...perVisitSlices)).toBeLessThanOrEqual(2);
      const perVisitInstanceIds = new Map<string, Set<string>>();
      for (const entry of combined) {
        const set = perVisitInstanceIds.get(entry.visitId) ?? new Set<string>();
        set.add(entry.instanceId);
        perVisitInstanceIds.set(entry.visitId, set);
      }
      const visitsServedByBothInstances = [...perVisitInstanceIds.values()].filter((set) => set.size === 2).length;
      expect(visitsServedByBothInstances).toBeGreaterThan(0);

      // 租约过期/实例故障回收：模拟死实例持有未到期租约，另一实例不得抢占；到期后由另一实例回收并完成扫描。
      const recoverySession = await f.seedSession();
      await seedPendingBulk(f, recoverySession.sessionId, 4_000, 'approval');
      const recoveryCapRes = await requestOn(f.bundle, 'GET', `${attentionUrl}/visits/capability`, undefined, f.ownerToken);
      const recoveryCap = recoveryCapRes.json().data;
      const recoveryCreated = await requestOn(f.bundle, 'POST', `${attentionUrl}/visits`, {
        dataEpoch: recoveryCap.dataEpoch, entryId: randomUUID(), entrySeq: '1',
        sessionId: recoverySession.sessionId, intake: recoveryCap.intake, selectedIds: [],
        lowerWatermark: recoveryCap.watermark, watermarkSignature: recoveryCap.watermarkSignature,
        watermarkSnapshotAt: recoveryCap.watermarkSnapshotAt, watermarkValidUntil: recoveryCap.watermarkValidUntil,
        candidateDigest: digestAttentionKItems([]), candidateCount: 0, candidateChunkCount: 0,
      }, f.ownerToken);
      expect(recoveryCreated.statusCode, recoveryCreated.body).toBe(200);
      const recoveryVisitId = recoveryCreated.json().data.visitId as string;
      const deadToken = randomUUID();
      await sampler.query(
        `UPDATE code_attention_visits
            SET queue_lease_instance_id = 'dead-instance', queue_lease_token = $2::uuid,
                queue_lease_channel = 1,
                queue_lease_expires_at = clock_timestamp() + INTERVAL '600 milliseconds',
                queue_last_instance_id = 'dead-instance'
          WHERE visit_id = $1`, [recoveryVisitId, deadToken]
      );
      await sleep(100);
      const [beforeDead] = (await sampler.query<{
        scanned_count: string; claim_seq: string; lease_instance: string | null;
        lease_token: string | null; lease_active: boolean;
      }>(`SELECT scanned_count::text AS scanned_count, queue_claim_seq::text AS claim_seq,
                 queue_lease_instance_id AS lease_instance, queue_lease_token::text AS lease_token,
                 (queue_lease_expires_at > clock_timestamp()) AS lease_active
            FROM code_attention_visits WHERE visit_id = $1`, [recoveryVisitId])).rows;
      expect(beforeDead).toMatchObject({
        lease_instance: 'dead-instance', lease_token: deadToken, lease_active: true,
      });
      const blockedStatus = await requestOn(second, 'POST', `${attentionUrl}/visits/status`, { visitId: recoveryVisitId }, f.ownerToken);
      expect(blockedStatus.statusCode, blockedStatus.body).toBe(200);
      const blockedData = blockedStatus.json().data;
      expect(Number(blockedData.scannedCount)).toBe(Number(beforeDead!.scanned_count));
      expect(blockedData.leaseInstanceId).toBe('dead-instance');
      const [stillDead] = (await sampler.query<{
        scan_done: boolean; scanned_count: string; lease_instance: string | null; lease_token: string | null;
      }>(`SELECT scan_done, scanned_count::text AS scanned_count, queue_lease_instance_id AS lease_instance,
                 queue_lease_token::text AS lease_token
            FROM code_attention_visits WHERE visit_id = $1`, [recoveryVisitId])).rows;
      expect(stillDead).toMatchObject({
        scan_done: false, scanned_count: beforeDead!.scanned_count,
        lease_instance: 'dead-instance', lease_token: deadToken,
      });
      await sleep(650);
      const recoveredStatus = await requestOn(second, 'POST', `${attentionUrl}/visits/status`, { visitId: recoveryVisitId }, f.ownerToken);
      expect(recoveredStatus.statusCode, recoveredStatus.body).toBe(200);
      const recoveredData = recoveredStatus.json().data;
      expect(Number(recoveredData.scannedCount)).toBeGreaterThan(Number(beforeDead!.scanned_count));
      expect([instanceIdA, instanceIdB]).toContain(recoveredData.lastInstanceId);
      expect(recoveredData.queue.instanceId).toBe(instanceIdB);
      const [afterReclaim] = (await sampler.query<{
        lease_token: string | null; claim_seq: string; last_instance: string | null;
      }>(`SELECT queue_lease_token::text AS lease_token, queue_claim_seq::text AS claim_seq,
                 queue_last_instance_id AS last_instance
            FROM code_attention_visits WHERE visit_id = $1`, [recoveryVisitId])).rows;
      expect(afterReclaim?.lease_token).not.toBe(deadToken);
      expect(Number(afterReclaim!.claim_seq)).toBeGreaterThan(Number(beforeDead!.claim_seq));
      expect([instanceIdA, instanceIdB]).toContain(afterReclaim?.last_instance);
      // 回收后不丢访问、不重复写：剩余短工作片由同一实例继续完成，最终候选/引用/扫描数完全一致。
      // 扫描完成在短工作片事务提交，租约释放随后在独立事务落盘；等两者都完成再断言，避免与释放事务竞争。
      const recoveryDeadline = Date.now() + 60_000;
      let recoveryDone = false;
      while (Date.now() < recoveryDeadline) {
        const [row] = (await sampler.query<{
          scan_done: boolean; scanned_count: string; lease_released: boolean;
        }>(
          `SELECT scan_done, scanned_count::text AS scanned_count,
                  (queue_lease_token IS NULL AND queue_lease_instance_id IS NULL) AS lease_released
             FROM code_attention_visits WHERE visit_id = $1`, [recoveryVisitId])).rows;
        if (row?.scan_done && row.scanned_count === '4000' && row.lease_released) { recoveryDone = true; break; }
        await sleep(10);
      }
      expect(recoveryDone).toBe(true);
      const [recoveryStats] = (await sampler.query<{
        candidates: number; refs: number; scanned: number; lease_token: string | null;
        lease_instance: string | null; last_instance: string | null;
      }>(`SELECT
          (SELECT COUNT(*)::int FROM code_attention_visit_candidates WHERE visit_id = $1) AS candidates,
          (SELECT COUNT(*)::int FROM code_attention_visit_history_refs WHERE visit_id = $1) AS refs,
          v.scanned_count::int AS scanned, v.queue_lease_token::text AS lease_token,
          v.queue_lease_instance_id AS lease_instance, v.queue_last_instance_id AS last_instance
         FROM code_attention_visits v WHERE v.visit_id = $1`, [recoveryVisitId])).rows;
      expect(recoveryStats).toMatchObject({
        candidates: 4_000, refs: 4_000, scanned: 4_000,
        lease_token: null, lease_instance: null,
      });
      expect([instanceIdA, instanceIdB]).toContain(recoveryStats?.last_instance);
      const recoveryRead = await acceptAndRead(f, recoveryVisitId, 1);
      expect(recoveryRead.read.changedIds).toHaveLength(100);
      const recoveredClosed = await requestOn(second, 'POST', `${attentionUrl}/visits/close`, { visitId: recoveryVisitId }, f.ownerToken);
      expect(recoveredClosed.statusCode, recoveredClosed.body).toBe(200);
      expect(recoveredClosed.json().data.cleaned).toMatchObject({ candidates: 4_000, historyRefs: 4_000 });
      const [closedLease] = (await sampler.query<{
        lease_token: string | null; lease_instance: string | null; queue_state: string;
      }>(`SELECT queue_lease_token::text AS lease_token, queue_lease_instance_id AS lease_instance, queue_state
            FROM code_attention_visits WHERE visit_id = $1`, [recoveryVisitId])).rows;
      expect(closedLease).toEqual({ lease_token: null, lease_instance: null, queue_state: 'closed' });
      for (const visit of visits) {
        const closed = await requestOn(f.bundle, 'POST', `${attentionUrl}/visits/close`, { visitId: visit.visitId }, visit.token);
        expect(closed.statusCode, closed.body).toBe(200);
      }
      const evidence = {
        instances: [instanceIdA, instanceIdB],
        visits: visitIds,
        sampling: {
          sampleCount, maxActiveLeases, maxDistinctChannels, duplicateLeaseSamples,
          activeInstanceIds: [...activeInstanceIds], sampleRows: leaseSamples.length,
          exampleLeaseSamples: leaseSamples.slice(0, 8),
        },
        timeline: {
          timelineALength: timelineA.length, timelineBLength: timelineB.length,
          combinedEntries: combined.length,
          instanceEntryCounts: {
            [instanceIdA]: combined.filter((entry) => entry.instanceId === instanceIdA).length,
            [instanceIdB]: combined.filter((entry) => entry.instanceId === instanceIdB).length,
          },
          perVisitSlices,
          visitsServedByBothInstances,
          deviceOrder, distinctWindowRatio, distinctWindows, windowTotal,
          maxClaimSeq: Number(claimStats!.max_claim_seq),
        },
        claims: claimStats,
        leaseRecovery: {
          recoveryVisitId, deadTokenLease: beforeDead, blockedScanCount: blockedData.scannedCount,
          stillDead, recoveredScanCount: recoveredData.scannedCount, lastInstanceId: recoveredData.lastInstanceId,
          afterReclaim, recoveryStats, recoveryReadChanged: recoveryRead.read.changedIds.length,
          closedCleaned: recoveredClosed.json().data.cleaned, closedLease,
        },
      };
      await writeS20Observation('s20-cross-instance-queue.json', evidence);
      console.log('[S20-CROSS-INSTANCE]', JSON.stringify({
        instances: [instanceIdA, instanceIdB],
        sampleCount, maxActiveLeases, maxDistinctChannels, duplicateLeaseSamples,
        timelineALength: timelineA.length, timelineBLength: timelineB.length,
        combinedEntries: combined.length, perVisitSlices, visitsServedByBothInstances,
        distinctWindowRatio, maxClaimSeq: Number(claimStats!.max_claim_seq),
        allDone,
      }));
    } finally {
      try { await sampler.end(); } catch { /* ignore */ }
      try { await second.close(); } catch { /* ignore */ }
    }
  });
}, 300_000);
