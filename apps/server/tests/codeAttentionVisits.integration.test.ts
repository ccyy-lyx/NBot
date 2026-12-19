import { createHmac, randomUUID } from 'node:crypto';
import { copyFile, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import {
  ATTENTION_VISIT_ERRORS,
  attentionKCanonicalText,
  type AttentionVisitKItem,
} from '@nbot/shared';
import { createApp } from '../src/app.js';
import { createDbContext } from '../src/db/index.js';
import { recordPendingAttention, withAttentionWriteBatch } from '../src/services/codeAttention.js';
import { digestAttentionKItems } from '../src/services/codeAttentionVisits.js';
import { dispatchDatabaseUrl } from './dispatchDatabase.js';

const attentionUrl = '/api/v1/code/attention';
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
    const databaseUrl = await dispatchDatabaseUrl();
    bundle = await createApp({
      databaseUrl, jwtSecret, workerToken: randomUUID(), masterKey: randomUUID(),
      logger: false, enableBackupScheduler: false,
    });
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
      home, jwtSecret, databaseUrl, bundle, ownerToken, familyToken, ownerId, db,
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
    const closed = await f.request('POST', `${attentionUrl}/visits/close`, { visitId: prepared.visitId }, f.ownerToken);
    expect(closed.statusCode, closed.body).toBe(200);
    expect(closed.json().data.queueState).toBe('closed');
    expect(closed.json().data.cleaned.historyRefs).toBeGreaterThan(0);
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
    // 新登录绑定新代：新能力返回新代，旧访问状态回收引用但零来源写。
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
    const [row] = await f.db.query<{ queue_state: string; sealed_at: string | null }>(
      'SELECT queue_state, sealed_at::text AS sealed_at FROM code_attention_visits WHERE visit_id = $1', [visit.visitId]
    );
    expect(row!.queue_state).toBe('expired');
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
    const visit = await prepareVisit(f, { sessionId, cap, page, chunkSize: 50 });
    await submitAllChunks(f, visit);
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
    const closed = await f.request('POST', `${attentionUrl}/visits/close`, { visitId: visit.visitId }, f.ownerToken);
    expect(closed.statusCode, closed.body).toBe(200);
    expect(closed.json().data.cleaned).toMatchObject({ historyRefs: 5000, candidates: 5000, kChunks: 2 });
    const [remaining] = await f.db.query<{ count: number }>(
      'SELECT COUNT(*)::int AS count FROM code_attention_visit_batches WHERE visit_id = $1 AND state = $2',
      [visit.visitId, 'committed']
    );
    expect(remaining!.count).toBe(1);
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
    expect(applied).toEqual(['0056_code_attention_visits.sql']);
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
