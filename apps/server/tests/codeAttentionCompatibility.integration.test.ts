import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { copyFile, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { gunzipSync } from 'node:zlib';
import { expect, it, vi } from 'vitest';
import { transformWithEsbuild } from 'vite';
import WebSocket from 'ws';
import pg from 'pg';
import {
  ATTENTION_CLIENT_PROTOCOL,
  ATTENTION_CLIENT_PROTOCOL_HEADER,
  ATTENTION_COMPAT_ERRORS,
  ATTENTION_LEGACY_CHECKPOINT_INTERVAL_MS,
  ATTENTION_REFRESH_PROTOCOL,
  ErrorCode,
  type AttentionVisitKItem,
} from '@nbot/shared';
import { createApp } from '../src/app.js';
import { createDbContext, type DbContext } from '../src/db/index.js';
import { decryptBuffer } from '../src/lib/crypto.js';
import { signAccessToken } from '../src/services/authService.js';
import { digestAttentionKItems } from '../src/services/codeAttentionVisits.js';
import { dispatchDatabaseUrl } from './dispatchDatabase.js';

/** 真实旧包 wsClient 解析器：读取前端旧源文件经 esbuild 转译后执行，验证旧端实际可解析的帧形状。 */
async function loadLegacyWsParser(): Promise<
  (event: { type: string; payload?: unknown }) => { revision: string; affectedIds: string[]; refetchAll: boolean } | null
> {
  const source = readFileSync(
    fileURLToPath(new URL('../../../apps/web/src/lib/wsClient.ts', import.meta.url)), 'utf8'
  );
  const transformed = await transformWithEsbuild(source, 'wsClient.ts', {
    loader: 'ts', format: 'cjs', target: 'node20',
  });
  const moduleObject: { exports: Record<string, unknown> } = { exports: {} };
  const context = {
    module: moduleObject,
    exports: moduleObject.exports,
    require: (id: string) => {
      if (id === './api') return { getApiBaseUrl: () => '' };
      if (id === '@nbot/shared') return { ContextScopeKeySchema: { safeParse: () => true } };
      throw new Error(`unexpected legacy wsClient import: ${id}`);
    },
    console, setTimeout, clearTimeout, setInterval, clearInterval, URL, Buffer,
    window: undefined, document: undefined, crypto: globalThis.crypto,
  };
  vm.runInNewContext(transformed.code, context);
  return moduleObject.exports.readCodeAttentionChange as
    (event: { type: string; payload?: unknown }) => { revision: string; affectedIds: string[]; refetchAll: boolean } | null;
}
const legacyReadCodeAttentionChange = await loadLegacyWsParser();

const migrationsDir = fileURLToPath(new URL('../drizzle/', import.meta.url));
const testMasterKey = 'nbot-s21-master-key-32bytes-safe!!';
const testBackupKey = 'nbot-s21-backup-enc-key-32bytes!!';
const attentionUrl = '/api/v1/code/attention';
const currentHeader = { [ATTENTION_CLIENT_PROTOCOL_HEADER]: String(ATTENTION_CLIENT_PROTOCOL) };

type InjectResponse = {
  statusCode: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
  json(): any;
};
type Frame = { type: string; payload?: Record<string, unknown>; receivedAt: number; raw: string };

interface CompatFixture {
  bundle: Awaited<ReturnType<typeof createApp>>;
  db: DbContext;
  jwtSecret: string;
  databaseUrl: string;
  ownerId: string;
  ownerToken: string;
  ownerRefreshToken: string;
  ownerPassword: string;
  ownerUsername: string;
  ownerSid: string;
  request: (
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    url: string,
    payload?: object,
    token?: string,
    headers?: Record<string, string>
  ) => Promise<InjectResponse>;
  seedSession: () => Promise<{ projectId: string; sessionId: string }>;
  seedApproval: (sessionId: string, offset?: string) => Promise<{ approvalId: string; eventId: string }>;
  seedQuestion: (sessionId: string, offset?: string) => Promise<{ questionId: string; eventId: string }>;
  seedRecent: (sessionId: string, offset?: string, id?: string) => Promise<string>;
  connectWs: (token?: string, options?: { attentionProtocol?: boolean }) => Promise<{ ws: WebSocket; frames: Frame[]; closed: Promise<{ code: number; reason: string }> }>;
  currentEpoch: () => Promise<{ dataEpoch: string; generation: string }>;
  markLegacy: (token?: string) => Promise<void>;
  baseUrl: string;
}
const usesPostgres = Boolean(process.env.NBOT_DISPATCH_TEST_POSTGRES_URL);

async function currentEpochOf(db: DbContext): Promise<{ dataEpoch: string; generation: string }> {
  const [row] = await db.query<{ data_epoch: string; generation: string }>(
    'SELECT data_epoch::text AS data_epoch, generation::text AS generation FROM backup_restore_data_epoch WHERE singleton'
  );
  return { dataEpoch: row!.data_epoch, generation: row!.generation };
}

async function withCompatFixture(
  run: (f: CompatFixture) => Promise<void>,
  options: {
    databaseUrl?: string;
    restoreFaults?: Record<string, unknown>;
    restoreBudgetMs?: number;
    restoreVerifyTimeoutMs?: number;
  } = {}
) {
  const home = await mkdtemp(path.join(tmpdir(), 'nbot-attention-compat-'));
  vi.stubEnv('NBOT_HOME', home);
  const sockets: WebSocket[] = [];
  let bundle: Awaited<ReturnType<typeof createApp>> | undefined;
  try {
    const jwtSecret = randomUUID();
    const databaseUrl = options.databaseUrl ?? await dispatchDatabaseUrl();
    bundle = await createApp({
      databaseUrl,
      jwtSecret,
      workerToken: randomUUID(),
      masterKey: testMasterKey,
      backupKey: testBackupKey,
      logger: false,
      enableBackupScheduler: false,
      ...(options.restoreFaults ? { restoreFaults: options.restoreFaults as never } : {}),
      ...(options.restoreBudgetMs ? { restoreBudgetMs: options.restoreBudgetMs } : {}),
      ...(options.restoreVerifyTimeoutMs ? { restoreVerifyTimeoutMs: options.restoreVerifyTimeoutMs } : {}),
    });
    const baseUrl = await bundle.app.listen({ host: '127.0.0.1', port: 0 });
    const address = baseUrl.replace(/^http/, 'ws');
    const request: CompatFixture['request'] = async (method, url, payload, token, headers = {}) => {
      const response = await bundle!.app.inject({
        method, url, payload,
        headers: {
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...headers,
        },
      });
      return response as unknown as InjectResponse;
    };
    const ownerPassword = `Test-Owner-${randomUUID()}`;
    const ownerUsername = `compat_owner_${randomUUID().slice(0, 8)}`;
    const setup = await request('POST', '/api/v1/auth/setup-owner', {
      username: ownerUsername, displayName: 'Owner', password: ownerPassword,
    });
    expect(setup.statusCode).toBe(201);
    const ownerToken: string = setup.json().data.accessToken;
    const ownerRefreshToken: string = setup.json().data.refreshToken;
    const ownerId: string = setup.json().data.user.id;
    const me = await request('GET', '/api/v1/auth/me', undefined, ownerToken);
    expect(me.statusCode).toBe(200);
    const ownerSid = me.json().data.sid as string;
    const seedSession = async () => {
      const [node] = await bundle!.dbContext.query<{ id: string }>(
        `INSERT INTO worker_nodes (node_key, hostname, platform)
         VALUES ($1, 'local', 'win32') RETURNING id`, [`s21-node-${randomUUID()}`]
      );
      const [project] = await bundle!.dbContext.query<{ id: string }>(
        `INSERT INTO authorized_projects (worker_node_id, name, abs_path)
         VALUES ($1, $2, $3) RETURNING id`, [node!.id, 's21', `C:/s21/${randomUUID()}`]
      );
      const [session] = await bundle!.dbContext.query<{ id: string }>(
        `INSERT INTO code_sessions (project_id, agent_id, title)
         VALUES ($1, 'codex', 's21') RETURNING id`, [project!.id]
      );
      return { projectId: project!.id, sessionId: session!.id };
    };
    const seedApproval = async (sessionId: string, offset = '90 seconds') => {
      const [approval] = await bundle!.dbContext.query<{ id: string }>(
        `INSERT INTO code_approvals (code_session_id, worker_req_id, action_type, status, command_text)
         VALUES ($1, $2, 'terminal_exec', 'pending', 'echo compat-secret') RETURNING id`,
        [sessionId, `req-${randomUUID()}`]
      );
      const [event] = await bundle!.dbContext.query<{ id: string }>(
        `INSERT INTO code_attention_events
           (owner_user_id, code_session_id, kind, source_key, source_id, occurred_at)
         VALUES ($1, $2, 'approval', $3, $4, NOW() - ($5::text)::interval) RETURNING id`,
        [ownerId, sessionId, `approval:${approval!.id}`, approval!.id, offset]
      );
      return { approvalId: approval!.id, eventId: event!.id };
    };
    const seedQuestion = async (sessionId: string, offset = '80 seconds') => {
      const [question] = await bundle!.dbContext.query<{ id: string }>(
        `INSERT INTO code_questions (code_session_id, req_id, title, questions_json, status)
         VALUES ($1, $2, '原始问题', '[]'::jsonb, 'pending') RETURNING id`,
        [sessionId, `q-${randomUUID()}`]
      );
      const [event] = await bundle!.dbContext.query<{ id: string }>(
        `INSERT INTO code_attention_events
           (owner_user_id, code_session_id, kind, source_key, source_id, occurred_at)
         VALUES ($1, $2, 'question', $3, $4, NOW() - ($5::text)::interval) RETURNING id`,
        [ownerId, sessionId, `question:${question!.id}`, question!.id, offset]
      );
      return { questionId: question!.id, eventId: event!.id };
    };
    const seedRecent = async (sessionId: string, offset = '40 seconds', id: string = randomUUID()) => {
      await bundle!.dbContext.query(
        `INSERT INTO code_attention_events
           (id, owner_user_id, code_session_id, kind, source_key, source_id, occurred_at)
         VALUES ($1, $2, $3, 'failed', $4, NULL, NOW() - ($5::text)::interval)`,
        [id, ownerId, sessionId, `run:seq:${Math.floor(Math.random() * 1_000_000)}`, offset]
      );
      return id;
    };
    const connectWs = async (token = ownerToken, wsOptions: { attentionProtocol?: boolean } = {}) => {
      const ws = new WebSocket(`${address}/ws/client`);
      sockets.push(ws);
      const frames: Frame[] = [];
      ws.on('message', (raw) => {
        const text = raw.toString();
        let parsed: { type?: string; payload?: Record<string, unknown> };
        try { parsed = JSON.parse(text) as { type?: string; payload?: Record<string, unknown> }; } catch { return; }
        frames.push({ type: parsed.type ?? '', payload: parsed.payload, receivedAt: Date.now(), raw: text });
      });
      const closed = new Promise<{ code: number; reason: string }>((resolve) => {
        ws.once('close', (code, reason) => resolve({ code, reason: reason.toString() }));
      });
      await new Promise<void>((resolve, reject) => {
        ws.once('open', resolve);
        ws.once('error', reject);
      });
      ws.send(JSON.stringify({
        type: 'auth',
        token,
        ...(wsOptions.attentionProtocol ? { attentionProtocol: ATTENTION_CLIENT_PROTOCOL } : {}),
      }));
      await vi.waitFor(() => {
        expect(frames.some((frame) => frame.type === 'ws.connected')).toBe(true);
      }, { timeout: 5000, interval: 20 });
      return { ws, frames, closed };
    };
    const markLegacy = async (token = ownerToken) => {
      const res = await request('PATCH', `${attentionUrl}/events`, { action: 'read', ids: [randomUUID()] }, token);
      expect(res.statusCode).toBe(422);
      expect(res.json().error.code).toBe('ATTENTION_READ_CLIENT_UPGRADE');
    };
    await run({
      bundle: bundle!, get db() { return bundle!.dbContext; }, jwtSecret, databaseUrl, ownerId, ownerToken,
      ownerRefreshToken, ownerPassword, ownerUsername, ownerSid, request, seedSession, seedApproval, seedQuestion, seedRecent,
      connectWs, currentEpoch: () => currentEpochOf(bundle!.dbContext), markLegacy, baseUrl,
    });
  } finally {
    for (const socket of sockets) {
      try { socket.terminate(); } catch { /* 忽略已关闭连接 */ }
    }
    if (bundle) await bundle.close();
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  }
}

async function waitForFrame(
  frames: Frame[], predicate: (frame: Frame) => boolean, timeout = 5000
): Promise<Frame> {
  let found: Frame | undefined;
  await vi.waitFor(() => {
    found = frames.find(predicate);
    expect(found, 'expected frame not received').toBeDefined();
  }, { timeout, interval: 20 });
  return found!;
}

function legacyParserProof(frame: Frame) {
  return legacyReadCodeAttentionChange({ type: frame.type, payload: frame.payload } as never);
}

it('S21 0057 迁移：空库/0054/0055/0056 旧库升级与二次执行幂等，检查点表结构与约束齐备', async () => {
  const emptyDb = await createDbContext({ databaseUrl: await dispatchDatabaseUrl() });
  try {
    const applied = await emptyDb.runMigrations();
    expect(applied).toContain('0057_code_attention_compat.sql');
    expect(await emptyDb.runMigrations()).toEqual([]);
    const columns = await emptyDb.query<{ column_name: string; data_type: string }>(
      `SELECT column_name, data_type FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'code_attention_legacy_checkpoints'
        ORDER BY ordinal_position`
    );
    expect(columns.map((row) => row.column_name)).toEqual([
      'owner_user_id', 'data_epoch', 'legacy_mode', 'revision', 'published_at', 'valid_until',
      'snapshot', 'snapshot_digest', 'updated_at',
    ]);
    const constraints = await emptyDb.query<{ contype: string }>(
      `SELECT contype FROM pg_constraint WHERE conrelid = 'public.code_attention_legacy_checkpoints'::regclass
        ORDER BY contype`
    );
    expect(constraints.map((row) => row.contype).sort()).toEqual(['c', 'c', 'c', 'f', 'p']);
    const indexes = await emptyDb.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes WHERE schemaname = 'public'
        AND tablename = 'code_attention_legacy_checkpoints' ORDER BY indexname`
    );
    expect(indexes.map((row) => row.indexname).sort()).toEqual([
      'code_attention_legacy_checkpoints_pkey', 'idx_attention_legacy_checkpoints_epoch',
    ]);
    // 直接重复执行 0057 SQL 不报错且不改变结构。
    const sql = await (await import('node:fs/promises')).readFile(
      path.join(migrationsDir, '0057_code_attention_compat.sql'), 'utf8'
    );
    await emptyDb.exec(sql);
  } finally {
    await emptyDb.close();
  }
  for (const base of ['0054', '0055', '0056'] as const) {
    const db = await createDbContext({ databaseUrl: await dispatchDatabaseUrl() });
    const oldDir = await mkdtemp(path.join(tmpdir(), `nbot-s21-mig-${base}-`));
    try {
      for (const file of (await readdir(migrationsDir)).filter((name) =>
        name.endsWith('.sql') && name.slice(0, 4) <= base)) {
        await copyFile(path.join(migrationsDir, file), path.join(oldDir, file));
      }
      const oldApplied = await db.runMigrations(oldDir);
      expect(oldApplied.at(-1)!.startsWith(base)).toBe(true);
      const applied = await db.runMigrations();
      expect(applied).toContain('0057_code_attention_compat.sql');
      expect(applied[applied.length - 1]).toBe('0057_code_attention_compat.sql');
      expect(applied.filter((file) => file >= '0057')).toEqual(['0057_code_attention_compat.sql']);
      expect(await db.runMigrations()).toEqual([]);
      const table = await db.query<{ present: string | null }>(
        `SELECT to_regclass('public.code_attention_legacy_checkpoints')::text AS present`
      );
      expect(table[0]?.present).toBe('code_attention_legacy_checkpoints');
    } finally {
      await db.close();
      await rm(oldDir, { recursive: true, force: true });
    }
  }
}, 120_000);

it('S21 旧端固定检查点：窗口内同一清单/计数、能力头读当前、写后合并发布旧帧并可被旧解析器解析', async () => {
  await withCompatFixture(async (f) => {
    const { sessionId } = await f.seedSession();
    const approval = await f.seedApproval(sessionId, '90 seconds');
    const question = await f.seedQuestion(sessionId, '70 seconds');
    const recentEvent = await f.seedRecent(sessionId, '30 seconds');
    const legacyWs = await f.connectWs();
    const currentWs = await f.connectWs(f.ownerToken, { attentionProtocol: true });

    await f.markLegacy();

    const legacyList0 = await f.request('GET', `${attentionUrl}?limit=10`, undefined, f.ownerToken);
    expect(legacyList0.statusCode, legacyList0.body).toBe(200);
    const oldData = legacyList0.json().data;
    expect(oldData.revision).toBe('0');
    expect(oldData.counts.pendingCount).toBe(2);
    expect(oldData.pending.map((item: { id: string }) => item.id).sort()).toEqual(
      [approval.eventId, question.eventId].sort()
    );
    expect(oldData.recent.flatMap((group: { items: Array<{ id: string }> }) => group.items.map((item) => item.id)))
      .toContain(recentEvent);
    const legacyCounts0 = await f.request('GET', `${attentionUrl}/counts`, undefined, f.ownerToken);
    expect(legacyCounts0.statusCode).toBe(200);
    expect(legacyCounts0.json().data.revision).toBe(oldData.revision);
    expect(legacyCounts0.json().data.counts).toEqual(oldData.counts);
    expect(legacyList0.headers['cache-control']).toContain('no-store');
    expect(legacyList0.headers['x-nbot-page-proof']).toBeTruthy();

    const checkpoint0 = await f.db.query<{
      revision: string; snapshot_digest: string; legacy_mode: boolean;
      window_ms: string; snapshot: Record<string, unknown>;
    }>(
      `SELECT revision::text AS revision, snapshot_digest, legacy_mode,
              (EXTRACT(EPOCH FROM (valid_until - published_at)) * 1000)::text AS window_ms, snapshot
         FROM code_attention_legacy_checkpoints WHERE owner_user_id = $1 AND data_epoch = $2::uuid`,
      [f.ownerId, (await f.currentEpoch()).dataEpoch]
    );
    expect(checkpoint0).toHaveLength(1);
    expect(checkpoint0[0]!.legacy_mode).toBe(true);
    expect(checkpoint0[0]!.revision).toBe('0');
    expect(Number(checkpoint0[0]!.window_ms)).toBeCloseTo(ATTENTION_LEGACY_CHECKPOINT_INTERVAL_MS, 0);
    expect(checkpoint0[0]!.snapshot_digest).toMatch(/^[0-9a-f]{64}$/);
    const snapshotText = JSON.stringify(checkpoint0[0]!.snapshot);
    expect(snapshotText).not.toContain('sourceKey');
    expect(snapshotText).not.toContain('source_key');
    expect(snapshotText).not.toContain('echo compat-secret');
    expect(snapshotText).not.toContain('command');

    // 旧端兼容写连续两次：当前协议连接逐条立即收帧，旧端在固定节拍合并为最高版本。
    const ignored = await f.request('PATCH', `${attentionUrl}/events`, { action: 'ignore', ids: [recentEvent] }, f.ownerToken);
    expect(ignored.statusCode).toBe(200);
    const ignoredRevision = ignored.json().data.revision as string;
    const unignored = await f.request('PATCH', `${attentionUrl}/events`, { action: 'unignore', ids: [recentEvent] }, f.ownerToken);
    expect(unignored.statusCode).toBe(200);
    const finalRevision = unignored.json().data.revision as string;
    expect(BigInt(finalRevision)).toBeGreaterThan(BigInt(ignoredRevision));

    // 固定检查点窗口内旧端读取仍是同一旧版本/旧视图；新协议能力头立即读当前版本。
    const stillOld = await f.request('GET', `${attentionUrl}?limit=10`, undefined, f.ownerToken);
    expect(stillOld.statusCode).toBe(200);
    expect(stillOld.json().data.revision).toBe(oldData.revision);
    expect(stillOld.json().data.counts).toEqual(oldData.counts);
    const currentNow = await f.request('GET', `${attentionUrl}?limit=10`, undefined, f.ownerToken, currentHeader);
    expect(currentNow.statusCode).toBe(200);
    expect(currentNow.json().data.revision).toBe(finalRevision);
    expect(currentNow.json().data.counts.unreadCount).toBe(oldData.counts.unreadCount);

    const currentFrames = await vi.waitFor(() => {
      const matched = currentWs.frames.filter((frame) =>
        frame.type === 'code.attention.changed' && frame.payload?.revision === ignoredRevision);
      expect(matched).toHaveLength(1);
      return matched;
    }, { timeout: 2000, interval: 20 });
    expect(Date.now() - currentFrames[0]!.receivedAt).toBeLessThan(800);
    await vi.waitFor(() => {
      expect(currentWs.frames.some((frame) =>
        frame.type === 'code.attention.changed' && frame.payload?.revision === finalRevision)).toBe(true);
    }, { timeout: 2000, interval: 20 });

    const legacyFrame = await waitForFrame(legacyWs.frames, (frame) =>
      frame.type === 'code.attention.changed' && frame.payload?.revision === finalRevision, 4500);
    const parsed = legacyParserProof(legacyFrame);
    expect(parsed).toEqual({
      revision: finalRevision, affectedIds: [recentEvent], refetchAll: false,
    });
    // 旧连接没有收到中间版本逐一帧；只按检查点合并版本收到。
    expect(legacyWs.frames.some((frame) =>
      frame.type === 'code.attention.changed' && frame.payload?.revision === ignoredRevision)).toBe(false);
    expect(typeof legacyFrame.payload?.dataEpoch).toBe('string');
    expect(Array.isArray(legacyFrame.payload?.affectedIds)).toBe(true);

    const legacyAfter = await f.request('GET', `${attentionUrl}?limit=10`, undefined, f.ownerToken);
    expect(legacyAfter.statusCode).toBe(200);
    expect(legacyAfter.json().data.revision).toBe(finalRevision);
    expect(legacyAfter.json().data.recent.flatMap((group: { items: Array<{ id: string }> }) =>
      group.items.map((item) => item.id))).toContain(recentEvent);

    // 旧 Hook 四路并行读取在固定检查点内取得同一版本和同版两类计数。
    const [counts, pending, recent, ignoredView] = await Promise.all([
      f.request('GET', `${attentionUrl}/counts`, undefined, f.ownerToken),
      f.request('GET', `${attentionUrl}?view=pending`, undefined, f.ownerToken),
      f.request('GET', `${attentionUrl}?view=recent`, undefined, f.ownerToken),
      f.request('GET', `${attentionUrl}?view=ignored`, undefined, f.ownerToken),
    ]);
    for (const res of [counts, pending, recent, ignoredView]) {
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().data.revision).toBe(finalRevision);
    }
    expect(pending.json().data.counts).toEqual(counts.json().data.counts);
    expect(recent.json().data.counts).toEqual(counts.json().data.counts);
    expect(ignoredView.json().data.counts).toEqual(counts.json().data.counts);

    const finalRow = await f.db.query<{
      revision: string; snapshot: Record<string, unknown>; published_ms: string;
    }>(
      `SELECT revision::text AS revision, snapshot,
              (EXTRACT(EPOCH FROM published_at) * 1000)::bigint::text AS published_ms
         FROM code_attention_legacy_checkpoints WHERE owner_user_id = $1 AND data_epoch = $2::uuid`,
      [f.ownerId, (await f.currentEpoch()).dataEpoch]
    );
    expect(finalRow[0]!.revision).toBe(finalRevision);
    expect(typeof finalRow[0]!.snapshot.committedAt).toBe('string');
    expect(typeof finalRow[0]!.snapshot.observedSourceVersion).toBe('string');
    expect(BigInt(String(finalRow[0]!.snapshot.observedSourceVersion))).toBe(BigInt(finalRevision));

    // 归档立即废弃旧视图：下一次旧端读取立刻重建，不再返回归档会话事项与计数。
    const archive = await f.request('POST', `/api/v1/code/sessions/${sessionId}/archive`, undefined, f.ownerToken);
    expect(archive.statusCode, archive.body).toBe(200);
    const afterArchive = await f.request('GET', `${attentionUrl}?limit=10`, undefined, f.ownerToken);
    expect(afterArchive.statusCode, afterArchive.body).toBe(200);
    expect(BigInt(afterArchive.json().data.revision)).toBeGreaterThan(BigInt(finalRevision));
    expect(afterArchive.json().data.pending).toEqual([]);
    expect(afterArchive.json().data.recent).toEqual([]);
    expect(afterArchive.json().data.counts).toEqual({ unreadCount: 0, pendingCount: 0, ignoredPendingCount: 0 });
    // 旧解析器仍能解析归档触发的后续旧帧（若已发布），且家人连接零相关帧。
    await new Promise((resolve) => setTimeout(resolve, 100));
    for (const frame of legacyWs.frames.filter((item) => item.type === 'code.attention.changed')) {
      expect(legacyParserProof(frame)).not.toBeNull();
    }
  });
}, 120_000);

it('S21 旧端快照到期每读复核、撤权后立即失效，固定检查点不长期保留旧态', async () => {
  await withCompatFixture(async (f) => {
    const { projectId, sessionId } = await f.seedSession();
    const approval = await f.seedApproval(sessionId, '30 seconds');
    // 一个即将在 500ms 后跨过 168 小时边界的近期动态。
    const [near] = await f.db.query<{ id: string }>(
      `INSERT INTO code_attention_events
         (owner_user_id, code_session_id, kind, source_key, occurred_at)
       VALUES ($1, $2, 'failed', 's21:near-expiry',
         clock_timestamp() - INTERVAL '168 hours' + INTERVAL '500 milliseconds')
       RETURNING id`,
      [f.ownerId, sessionId]
    );
    await f.markLegacy();
    const before = await f.request('GET', `${attentionUrl}?limit=10`, undefined, f.ownerToken);
    expect(before.statusCode, before.body).toBe(200);
    expect(before.json().data.revision).toBe('0');
    expect(before.json().data.pending.map((item: { id: string }) => item.id)).toEqual([approval.eventId]);
    expect(JSON.stringify(before.json().data)).toContain(near!.id);
    const beforeRevision = before.json().data.revision as string;

    await new Promise((resolve) => setTimeout(resolve, 700));
    const afterExpiry = await f.request('GET', `${attentionUrl}?limit=10`, undefined, f.ownerToken);
    expect(afterExpiry.statusCode, afterExpiry.body).toBe(200);
    expect(BigInt(afterExpiry.json().data.revision)).toBeGreaterThan(BigInt(beforeRevision));
    expect(JSON.stringify(afterExpiry.json().data)).not.toContain(near!.id);
    const [nearRow] = await f.db.query<{ settled_reason: string | null }>(
      'SELECT settled_reason FROM code_attention_events WHERE id = $1', [near!.id]
    );
    expect(nearRow?.settled_reason).toBe('expired');

    // 项目撤权：下一次旧端读取立即失效旧视图，不返回任何旧事项/计数。
    const beforeRevokeRevision = afterExpiry.json().data.revision as string;
    const revoked = await f.request('DELETE', `/api/v1/code/projects/${projectId}`, undefined, f.ownerToken);
    expect(revoked.statusCode, revoked.body).toBe(200);
    const afterRevoke = await f.request('GET', `${attentionUrl}?limit=10`, undefined, f.ownerToken);
    expect(afterRevoke.statusCode, afterRevoke.body).toBe(200);
    expect(BigInt(afterRevoke.json().data.revision)).toBeGreaterThan(BigInt(beforeRevokeRevision));
    expect(afterRevoke.json().data.pending).toEqual([]);
    expect(afterRevoke.json().data.recent).toEqual([]);
    expect(afterRevoke.json().data.counts).toEqual({ unreadCount: 0, pendingCount: 0, ignoredPendingCount: 0 });
    const [row] = await f.db.query<{ legacy_mode: boolean }>(
      `SELECT legacy_mode FROM code_attention_legacy_checkpoints WHERE owner_user_id = $1`, [f.ownerId]
    );
    expect(row?.legacy_mode).toBe(true);
  });
}, 90_000);

it('S21 新协议刷新与旧登录反重放：同代同登录有界续期、旧协议换代 AUTH_REVOKED、迟到 401 不重放', async () => {
  await withCompatFixture(async (f) => {
    const { sessionId } = await f.seedSession();
    const approval = await f.seedApproval(sessionId, '60 seconds');
    const epoch1 = await f.currentEpoch();
    const intentId = randomUUID();
    const refreshed = await f.request('POST', '/api/v1/auth/refresh', {
      refreshToken: f.ownerRefreshToken,
      refreshProtocol: ATTENTION_REFRESH_PROTOCOL,
      sid: f.ownerSid,
      dataEpoch: epoch1.dataEpoch,
      intentId,
    });
    expect(refreshed.statusCode, refreshed.body).toBe(200);
    const refreshedData = refreshed.json().data;
    expect(refreshedData).toMatchObject({
      refreshProtocol: ATTENTION_REFRESH_PROTOCOL,
      sid: f.ownerSid,
      dataEpoch: epoch1.dataEpoch,
      intentId,
      refreshToken: f.ownerRefreshToken,
    });
    const me = await f.request('GET', '/api/v1/auth/me', undefined, refreshedData.accessToken);
    expect(me.statusCode).toBe(200);
    expect(me.json().data.sid).toBe(f.ownerSid);
    expect(me.json().data.dataEpoch).toBe(epoch1.dataEpoch);

    // 同登录但错误数据代/错误 sid/缺字段负例。
    const badEpoch = await f.request('POST', '/api/v1/auth/refresh', {
      refreshToken: f.ownerRefreshToken,
      refreshProtocol: ATTENTION_REFRESH_PROTOCOL,
      sid: f.ownerSid,
      dataEpoch: randomUUID(),
      intentId: randomUUID(),
    });
    expect(badEpoch.statusCode).toBe(409);
    expect(badEpoch.json().error.code).toBe(ATTENTION_COMPAT_ERRORS.DATA_EPOCH_STALE);
    const badSid = await f.request('POST', '/api/v1/auth/refresh', {
      refreshToken: f.ownerRefreshToken,
      refreshProtocol: ATTENTION_REFRESH_PROTOCOL,
      sid: randomUUID(),
      dataEpoch: epoch1.dataEpoch,
      intentId,
    });
    expect(badSid.statusCode).toBe(401);
    expect(badSid.json().error.code).toBe('AUTH_REVOKED');
    const partial = await f.request('POST', '/api/v1/auth/refresh', {
      refreshToken: f.ownerRefreshToken,
      refreshProtocol: ATTENTION_REFRESH_PROTOCOL,
      sid: f.ownerSid,
    });
    expect(partial.statusCode).toBe(400);
    expect(partial.json().error.code).toBe(ErrorCode.VALIDATION_ERROR);

    // 直接推进到换代：旧协议刷新永久 AUTH_REVOKED，旧代令牌/旧写固定拒绝且零副作用。
    const epoch2 = randomUUID();
    await f.db.query(
      `UPDATE backup_restore_data_epoch SET data_epoch = $1::uuid, generation = generation + 1, updated_at = NOW()
        WHERE singleton`, [epoch2]
    );
    const oldRefresh = await f.request('POST', '/api/v1/auth/refresh', { refreshToken: f.ownerRefreshToken });
    expect(oldRefresh.statusCode).toBe(401);
    expect(oldRefresh.json().error.code).toBe('AUTH_REVOKED');
    const staleToken = refreshedData.accessToken as string;
    const staleMe = await f.request('GET', '/api/v1/auth/me', undefined, staleToken);
    expect(staleMe.statusCode).toBe(401);
    const staleRefreshProtocol = await f.request('POST', '/api/v1/auth/refresh', {
      refreshToken: f.ownerRefreshToken,
      refreshProtocol: ATTENTION_REFRESH_PROTOCOL,
      sid: f.ownerSid,
      dataEpoch: epoch1.dataEpoch,
      intentId: randomUUID(),
    });
    expect(staleRefreshProtocol.statusCode).toBe(409);
    expect(staleRefreshProtocol.json().error.code).toBe(ATTENTION_COMPAT_ERRORS.DATA_EPOCH_STALE);

    // 未登记旧端的普通令牌保持 S19 既有 401 语义。
    const staleWrite = await f.request('PATCH', `${attentionUrl}/events`, {
      action: 'ignore', ids: [approval.eventId],
    }, staleToken);
    expect(staleWrite.statusCode).toBe(401);
    expect(staleWrite.json().error.code).toBe(ErrorCode.UNAUTHORIZED);

    // 显式重新登录取得当前代凭据，旧协议刷新与迟到 401 仍无法重放旧写；新代可正常处理原事项。
    const login = await f.request('POST', '/api/v1/auth/login', {
      username: f.ownerUsername,
      password: f.ownerPassword,
    });
    expect(login.statusCode, login.body).toBe(200);
    const newToken = login.json().data.accessToken as string;
    const newRefresh = login.json().data.refreshToken as string;
    const newMe = await f.request('GET', '/api/v1/auth/me', undefined, newToken);
    expect(newMe.statusCode).toBe(200);
    expect(newMe.json().data.dataEpoch).toBe(epoch2);
    expect(newMe.json().data.sid).not.toBe(f.ownerSid);
    // 迟到的旧刷新（旧会话）晚于新登录到达仍被拒，且旧写请求不会重放。
    const lateOldRefresh = await f.request('POST', '/api/v1/auth/refresh', { refreshToken: f.ownerRefreshToken });
    expect(lateOldRefresh.statusCode).toBe(401);
    expect(lateOldRefresh.json().error.code).toBe('AUTH_REVOKED');
    const lateOldWrite = await f.request('PATCH', `${attentionUrl}/events`, {
      action: 'ignore', ids: [approval.eventId],
    }, staleToken);
    expect(lateOldWrite.statusCode).toBe(401);
    const [unchanged] = await f.db.query<{ ignored_at: string | null; read_at: string | null }>(
      'SELECT ignored_at::text AS ignored_at, read_at::text AS read_at FROM code_attention_events WHERE id = $1',
      [approval.eventId]
    );
    expect(unchanged).toEqual({ ignored_at: null, read_at: null });
    // 新代新登录的原事项读取与新版手动标读正常。
    const currentList = await f.request('GET', `${attentionUrl}?limit=10`, undefined, newToken);
    expect(currentList.statusCode).toBe(200);
    expect(currentList.json().data.dataEpoch).toBe(epoch2);
    expect(currentList.json().data.pending.map((item: { id: string }) => item.id)).toEqual([approval.eventId]);
    const manual = await f.request('PATCH', `${attentionUrl}/events/${approval.eventId}/read`, undefined, newToken);
    expect(manual.statusCode).toBe(200);
    expect(manual.json().data.changedIds).toEqual([approval.eventId]);
    // 新代同登录可继续用新协议刷新。
    const newSid = newMe.json().data.sid as string;
    const newRefreshed = await f.request('POST', '/api/v1/auth/refresh', {
      refreshToken: newRefresh,
      refreshProtocol: ATTENTION_REFRESH_PROTOCOL,
      sid: newSid,
      dataEpoch: epoch2,
      intentId: randomUUID(),
    });
    expect(newRefreshed.statusCode, newRefreshed.body).toBe(200);
    expect(newRefreshed.json().data.sid).toBe(newSid);
    expect(newRefreshed.json().data.dataEpoch).toBe(epoch2);

    // 旧端兼容写绑定令牌数据代：登记旧端后旧代令牌/不明代在通用续期前固定 409，不返回 401。
    await f.markLegacy(newToken);
    const legacyOwnerStale = await f.request('PATCH', `${attentionUrl}/events`, {
      action: 'ignore', ids: [approval.eventId],
    }, staleToken);
    expect(legacyOwnerStale.statusCode).toBe(409);
    expect(legacyOwnerStale.json().error.code).toBe(ATTENTION_COMPAT_ERRORS.DATA_EPOCH_STALE);
    const noEpochToken = signAccessToken({ sub: f.ownerId, role: 'owner', tv: 1 }, f.jwtSecret);
    const unknownEpoch = await f.request('PATCH', `${attentionUrl}/events`, {
      action: 'ignore', ids: [approval.eventId],
    }, noEpochToken);
    expect(unknownEpoch.statusCode).toBe(409);
    expect(unknownEpoch.json().error.code).toBe(ATTENTION_COMPAT_ERRORS.DATA_EPOCH_STALE);
    const [stillUnchanged] = await f.db.query<{ ignored_at: string | null }>(
      'SELECT ignored_at::text AS ignored_at FROM code_attention_events WHERE id = $1', [approval.eventId]
    );
    expect(stillUnchanged?.ignored_at).toBeNull();
  });
}, 90_000);

async function startMemoryWebDav() {
  const objects = new Map<string, Buffer>();
  const server = http.createServer(async (req, res) => {
    const key = (req.url ?? '/').split('?')[0]!;
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    if (req.method === 'PUT') {
      objects.set(key, Buffer.concat(chunks));
      res.writeHead(201); res.end('Created'); return;
    }
    if (req.method === 'GET') {
      const found = objects.get(key);
      if (!found) { res.writeHead(404); res.end('Not Found'); return; }
      res.writeHead(200, { 'content-type': 'application/octet-stream' }); res.end(found); return;
    }
    res.writeHead(204); res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    endpoint: `http://127.0.0.1:${port}/dav`,
    objects,
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

async function configureWebDavBackup(bundle: Awaited<ReturnType<typeof createApp>>, endpoint: string, prefix = 's21') {
  await bundle.backupService.saveConfig({
    targetType: 'webdav', endpoint, bucket: '', region: 'auto', prefix, accessKey: '', secretKey: '',
    username: 'u', password: 'p', cronExpr: '0 3 * * *', retentionDays: 7, enabled: false,
  });
}

/** 原生归档 TOC 校验：控制表整表排除；派生/旧端表保留定义但不得携带 TABLE DATA 数据项。 */
function assertNativeArchiveExclusions(archive: Buffer): string {
  const result = spawnSync('pg_restore', ['--list'], { input: archive, encoding: 'utf8', timeout: 20_000 });
  expect(result.status, result.stderr).toBe(0);
  const toc = result.stdout;
  for (const table of ['backup_restore_data_epoch', 'code_attention_permission_state']) {
    expect(toc.includes(` ${table} `), `control table present: ${table}`).toBe(false);
  }
  for (const table of ['code_attention_legacy_checkpoints', 'code_attention_visits',
    'code_attention_visit_k_chunks', 'code_attention_visit_history_refs']) {
    expect(toc.includes(`TABLE DATA public ${table} `), `derived TABLE DATA present: ${table}`).toBe(false);
  }
  expect(toc.includes('code_attention_legacy_checkpoints')).toBe(true);
  return toc;
}

type EvidenceBag = Record<string, unknown>;
function recordEvidence(name: string, data: EvidenceBag): void {
  const dir = process.env.NBOT_S21_EVIDENCE_DIR;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, `${name}.json`), JSON.stringify(data, null, 2), 'utf8');
}

/** 为访问链路准备真实顺序证据：事件出生/资格起点覆盖点击前水位 L，使已证旧项可被固定批标读。 */
async function ensureVisitEligible(f: CompatFixture): Promise<string> {
  const [state] = await f.db.query<{ revision: string }>(
    `INSERT INTO code_attention_owner_state (owner_user_id, revision)
     VALUES ($1, 1)
     ON CONFLICT (owner_user_id) DO UPDATE SET revision = code_attention_owner_state.revision + 1, updated_at = NOW()
     RETURNING revision::text AS revision`,
    [f.ownerId]
  );
  const revision = state!.revision;
  const epoch = await f.currentEpoch();
  await f.db.query(
    `UPDATE code_attention_events
        SET data_epoch = $2::uuid,
            born_revision = COALESCE(born_revision, $3::bigint),
            eligibility_from_revision = COALESCE(eligibility_from_revision, $3::bigint),
            eligibility_changed_revision = $3::bigint
      WHERE owner_user_id = $1`,
    [f.ownerId, epoch.dataEpoch, revision]
  );
  return revision;
}

async function prepareVisitEvidence(
  f: CompatFixture,
  sessionId: string,
  options: { commitRead?: boolean; accept?: boolean; makeChunk?: boolean } = {}
) {
  const capRes = await f.request('GET', `${attentionUrl}/visits/capability`, undefined, f.ownerToken);
  expect(capRes.statusCode, capRes.body).toBe(200);
  const cap = capRes.json().data as {
    dataEpoch: string; intake: string; intakeExpiresAt: string; watermark: string;
    watermarkSignature: string; watermarkSnapshotAt: string; watermarkValidUntil: string;
    permissionGeneration: string;
  };
  const listRes = await f.request('GET', `${attentionUrl}?limit=100`, undefined, f.ownerToken, currentHeader);
  expect(listRes.statusCode, listRes.body).toBe(200);
  const data = listRes.json().data;
  const pageProof = listRes.headers['x-nbot-page-proof'] as string;
  expect(pageProof).toBeTruthy();
  const kItems = [
    ...data.pending.filter((item: { readAt: string | null; ignoredAt: string | null }) =>
      !item.readAt && !item.ignoredAt),
    ...data.recent.flatMap((group: { items: Array<{ readAt: string | null; ignoredAt: string | null }> }) =>
      group.items.filter((item) => !item.readAt && !item.ignoredAt)),
  ].map((item: { kind: string; sourceId: string | null; id: string }, index: number): AttentionVisitKItem => ({
    kind: item.kind as AttentionVisitKItem['kind'], sourceId: item.sourceId,
    sourceEventId: item.id, ordinal: index + 1,
  }));
  const entryId = randomUUID();
  const candidateDigest = digestAttentionKItems(kItems);
  const chunkCount = kItems.length ? 1 : 0;
  const visitRes = await f.request('POST', `${attentionUrl}/visits`, {
    dataEpoch: cap.dataEpoch, entryId, entrySeq: '1', sessionId, intake: cap.intake,
    selectedIds: [], lowerWatermark: cap.watermark, watermarkSignature: cap.watermarkSignature,
    watermarkSnapshotAt: cap.watermarkSnapshotAt, watermarkValidUntil: cap.watermarkValidUntil,
    candidateDigest, candidateCount: kItems.length, candidateChunkCount: chunkCount,
  }, f.ownerToken);
  expect(visitRes.statusCode, visitRes.body).toBe(200);
  const visitId = visitRes.json().data.visitId as string;
  if (options.makeChunk !== false && kItems.length) {
    const chunkRes = await f.request('POST', `${attentionUrl}/visits/k-chunks`, {
      visitId, chunkNo: 1, pageProof, digest: digestAttentionKItems(kItems), rowCount: kItems.length,
      ordinalStart: kItems[0]!.ordinal, items: kItems,
    }, f.ownerToken);
    expect(chunkRes.statusCode, chunkRes.body).toBe(200);
    await vi.waitFor(async () => {
      const status = await f.request('POST', `${attentionUrl}/visits/status`, { visitId }, f.ownerToken);
      expect(status.statusCode, status.body).toBe(200);
      expect(status.json().data.sealed).toBe(true);
    }, { timeout: 15_000, interval: 50 });
  }
  let accepted: { commitPermit?: string } | undefined;
  if (options.commitRead || options.accept) {
    const acceptRes = await f.request('POST', `${attentionUrl}/visits/batches/accept`, {
      visitId, batchNo: 1, pageConfirmed: true,
    }, f.ownerToken);
    expect(acceptRes.statusCode, acceptRes.body).toBe(200);
    accepted = acceptRes.json().data;
    if (options.commitRead) {
      const readRes = await f.request('PATCH', `${attentionUrl}/visits/read`, {
        visitId, batchNo: 1, commitPermit: accepted!.commitPermit,
      }, f.ownerToken);
      expect(readRes.statusCode, readRes.body).toBe(200);
    }
  }
  return { cap, visitId, entryId, pageProof, kItems, candidateDigest, candidateCount: kItems.length, accepted };
}

it('S21 恢复换代成功（逻辑恢复）：维护切换前持久推进数据代，旧端/旧刷新/旧 401/旧代访问零接纳，新代原事项可处理', async () => {
  const storage = await startMemoryWebDav();
  try {
    await withCompatFixture(async (f) => {
      const { sessionId } = await f.seedSession();
      const approval = await f.seedApproval(sessionId, '90 seconds');
      const approval2 = await f.seedApproval(sessionId, '80 seconds');
      const question = await f.seedQuestion(sessionId, '70 seconds');
      await f.seedRecent(sessionId, '30 seconds');
      const legacyWs = await f.connectWs();
      await f.markLegacy();
      const oldList = await f.request('GET', `${attentionUrl}?limit=100`, undefined, f.ownerToken);
      expect(oldList.statusCode, oldList.body).toBe(200);
      const oldData = oldList.json().data;
      expect(oldData.pending.map((item: { id: string }) => item.id).sort()).toEqual(
        [approval.eventId, approval2.eventId, question.eventId].sort()
      );
      const oldEpoch = await f.currentEpoch();
      const oldCheckpoint = await f.db.query<{ revision: string; snapshot_digest: string }>(
        `SELECT revision::text AS revision, snapshot_digest FROM code_attention_legacy_checkpoints
          WHERE owner_user_id = $1 AND data_epoch = $2::uuid`, [f.ownerId, oldEpoch.dataEpoch]
      );
      expect(oldCheckpoint).toHaveLength(1);

      await configureWebDavBackup(f.bundle, storage.endpoint);
      const backupRun = await f.bundle.backupService.runBackup('manual');
      expect(backupRun.status).toBe('success');
      const objectKey = backupRun.objectKey!;
      const uploaded = storage.objects.get([...storage.objects.keys()].find((key) => key.endsWith(
        objectKey.split('/').pop() ?? objectKey
      )) ?? [...storage.objects.keys()][0]!)!;
      expect(uploaded).toBeTruthy();
      const snapshotPayload = JSON.parse(
        gunzipSync(decryptBuffer(uploaded.subarray(8), testBackupKey)).toString('utf8')
      );
      if (snapshotPayload.format === 'nbot_logical_v1') {
        expect(snapshotPayload.tables).not.toHaveProperty('backup_restore_data_epoch');
        expect(snapshotPayload.tables).not.toHaveProperty('code_attention_permission_state');
        expect(snapshotPayload.tables).not.toHaveProperty('code_attention_legacy_checkpoints');
        expect(snapshotPayload.tables).not.toHaveProperty('code_attention_visits');
        expect(snapshotPayload.tables.code_attention_events.length).toBeGreaterThanOrEqual(4);
      } else {
        expect(snapshotPayload.format).toBe('pg_custom');
        const native = Buffer.from(snapshotPayload.pgDumpBase64 as string, 'base64');
        const nativeText = native.toString('latin1');
        expect(nativeText).not.toContain('backup_restore_data_epoch');
        expect(nativeText).not.toContain('code_attention_permission_state');
        assertNativeArchiveExclusions(native);
      }

      // 备份后操作：真实访问 A 提交读态；新来源访问 B 已接纳未提交；形成可重放的旧代证据。
      await ensureVisitEligible(f);
      const visitA = await prepareVisitEvidence(f, sessionId, { commitRead: true });
      const seededB = await f.seedApproval(sessionId, '50 seconds');
      const visitB = await prepareVisitEvidence(f, sessionId, { commitRead: false, accept: true });
      expect(visitB.accepted?.commitPermit).toBeTruthy();
      // 预置排队历史引用：未提交 K 的访问 C。
      const seededC = await f.seedRecent(sessionId, '20 seconds');
      const visitC = await prepareVisitEvidence(f, sessionId, { makeChunk: false });
      const visitCountsBefore = await f.db.query<{
        visits: number; chunks: number; items: number; refs: number; candidates: number; batches: number;
      }>(
        `SELECT
          (SELECT COUNT(*)::int FROM code_attention_visits) AS visits,
          (SELECT COUNT(*)::int FROM code_attention_visit_k_chunks) AS chunks,
          (SELECT COUNT(*)::int FROM code_attention_visit_k_items) AS items,
          (SELECT COUNT(*)::int FROM code_attention_visit_history_refs) AS refs,
          (SELECT COUNT(*)::int FROM code_attention_visit_candidates) AS candidates,
          (SELECT COUNT(*)::int FROM code_attention_visit_batches) AS batches`
      );
      expect(visitCountsBefore[0]!.visits).toBeGreaterThanOrEqual(3);
      expect(visitCountsBefore[0]!.chunks).toBeGreaterThanOrEqual(2);
      expect(visitCountsBefore[0]!.items).toBeGreaterThan(0);
      expect(visitCountsBefore[0]!.refs).toBeGreaterThan(0);
      expect(visitCountsBefore[0]!.candidates).toBeGreaterThan(0);
      expect(visitCountsBefore[0]!.batches).toBeGreaterThanOrEqual(2);
      const sourceBefore = await f.db.query<{
        id: string; read_at: string | null; ignored_at: string | null;
      }>(`SELECT id::text AS id, read_at::text AS read_at, ignored_at::text AS ignored_at
           FROM code_attention_events ORDER BY id`);

      // 旧协议刷新在换代前正常；换代后永久 AUTH_REVOKED。
      const preRestoreRefresh = await f.request('POST', '/api/v1/auth/refresh', { refreshToken: f.ownerRefreshToken });
      expect(preRestoreRefresh.statusCode).toBe(200);
      const preRestoreToken = preRestoreRefresh.json().data.accessToken as string;

      const restored = await f.bundle.backupService.restoreBackup(objectKey);
      expect(restored.status).toBe('success');
      const newEpoch = await f.currentEpoch();
      expect(newEpoch.generation).toBe(String(Number(oldEpoch.generation) + 1));
      expect(newEpoch.dataEpoch).not.toBe(oldEpoch.dataEpoch);

      // 维护关闭旧连接：旧 WS 1012 关闭；不存在带新代/跨代的旧帧。
      const closeInfo = await legacyWs.closed;
      expect(closeInfo.code).toBe(1012);
      expect(legacyWs.frames.every((frame) =>
        frame.type !== 'code.attention.changed' || frame.payload?.dataEpoch === oldEpoch.dataEpoch)).toBe(true);

      // 同 UUID/SID 会话仍在库中但已随恢复吊销，旧代令牌、旧协议刷新、旧代/新代旧刷新均被拒。
      const sessionRow = await f.db.query<{ id: string; revoked_at: string | null }>(
        'SELECT id::text AS id, revoked_at::text AS revoked_at FROM user_sessions WHERE id = $1', [f.ownerSid]
      );
      expect(sessionRow).toHaveLength(1);
      expect(sessionRow[0]!.id).toBe(f.ownerSid);
      expect(sessionRow[0]!.revoked_at).toBeTruthy();
      const restoredEventRow = await f.db.query<{ id: string; read_at: string | null }>(
        'SELECT id::text AS id, read_at::text AS read_at FROM code_attention_events WHERE id = $1',
        [approval.eventId]
      );
      expect(restoredEventRow).toEqual([{ id: approval.eventId, read_at: null }]);
      expect((await f.db.query('SELECT id FROM code_attention_events WHERE id = $1', [seededB.eventId]))).toEqual([]);
      expect(await f.db.query('SELECT id FROM code_attention_events WHERE id = $1', [seededC])).toEqual([]);

      const oldTokenMe = await f.request('GET', '/api/v1/auth/me', undefined, preRestoreToken);
      expect(oldTokenMe.statusCode).toBe(401);
      const oldRefreshAfter = await f.request('POST', '/api/v1/auth/refresh', { refreshToken: f.ownerRefreshToken });
      expect(oldRefreshAfter.statusCode).toBe(401);
      expect(oldRefreshAfter.json().error.code).toBe('AUTH_REVOKED');
      const oldRefreshNewProto = await f.request('POST', '/api/v1/auth/refresh', {
        refreshToken: f.ownerRefreshToken, refreshProtocol: ATTENTION_REFRESH_PROTOCOL,
        sid: f.ownerSid, dataEpoch: oldEpoch.dataEpoch, intentId: randomUUID(),
      });
      expect(oldRefreshNewProto.statusCode).toBe(401);
      expect(oldRefreshNewProto.json().error.code).toBe('AUTH_REVOKED');
      // 即使旧页/回放方知道新代，恢复前 refresh_hash/sid 已被吊销，不能换取新代访问令牌。
      const oldRefreshWithNewEpoch = await f.request('POST', '/api/v1/auth/refresh', {
        refreshToken: f.ownerRefreshToken, refreshProtocol: ATTENTION_REFRESH_PROTOCOL,
        sid: f.ownerSid, dataEpoch: newEpoch.dataEpoch, intentId: randomUUID(),
      });
      expect(oldRefreshWithNewEpoch.statusCode).toBe(401);
      expect(oldRefreshWithNewEpoch.json().error.code).toBe('AUTH_REVOKED');

      // 旧检查点/访问派生/批次/K/历史全部清空；旧代遗留不进入新代。
      const cleared = await f.db.query<{
        checkpoints: number; visits: number; chunks: number; items: number; refs: number; candidates: number; batches: number;
      }>(
        `SELECT
          (SELECT COUNT(*)::int FROM code_attention_legacy_checkpoints) AS checkpoints,
          (SELECT COUNT(*)::int FROM code_attention_visits) AS visits,
          (SELECT COUNT(*)::int FROM code_attention_visit_k_chunks) AS chunks,
          (SELECT COUNT(*)::int FROM code_attention_visit_k_items) AS items,
          (SELECT COUNT(*)::int FROM code_attention_visit_history_refs) AS refs,
          (SELECT COUNT(*)::int FROM code_attention_visit_candidates) AS candidates,
          (SELECT COUNT(*)::int FROM code_attention_visit_batches) AS batches`
      );
      expect(cleared[0]).toEqual({ checkpoints: 0, visits: 0, chunks: 0, items: 0, refs: 0, candidates: 0, batches: 0 });

      // 显式重新登录取得当前代新凭据（新登录会建立新 sid；旧登录仍拒绝）。
      const login = await f.request('POST', '/api/v1/auth/login', {
        username: f.ownerUsername, password: f.ownerPassword,
      });
      expect(login.statusCode, login.body).toBe(200);
      const newToken = login.json().data.accessToken as string;
      const newRefresh = login.json().data.refreshToken as string;
      const newMe = await f.request('GET', '/api/v1/auth/me', undefined, newToken);
      expect(newMe.statusCode).toBe(200);
      expect(newMe.json().data.dataEpoch).toBe(newEpoch.dataEpoch);
      const newSid = newMe.json().data.sid as string;
      expect(newSid).not.toBe(f.ownerSid);

      // 迟到旧 401/旧刷新晚于新登录仍不能换出可重放令牌或改写恢复后来源。
      const lateOldRefresh = await f.request('POST', '/api/v1/auth/refresh', { refreshToken: f.ownerRefreshToken });
      expect(lateOldRefresh.statusCode).toBe(401);
      expect(lateOldRefresh.json().error.code).toBe('AUTH_REVOKED');
      const lateOldWrite = await f.request('PATCH', `${attentionUrl}/events`, {
        action: 'ignore', ids: [approval.eventId],
      }, preRestoreToken);
      expect(lateOldWrite.statusCode).toBe(401);
      const afterLate = await f.db.query<{ read_at: string | null; ignored_at: string | null }>(
        'SELECT read_at::text AS read_at, ignored_at::text AS ignored_at FROM code_attention_events WHERE id = $1',
        [approval.eventId]
      );
      expect(afterLate).toEqual([{ read_at: null, ignored_at: null }]);

      // 逐项重放旧代证据：旧 intake/旧水位签名/旧 K 分块/旧已接纳批/旧访问状态均零接纳、零新增候选、零来源写。
      const replayOldEpoch = await f.request('POST', `${attentionUrl}/visits`, {
        dataEpoch: visitA.cap.dataEpoch, entryId: randomUUID(), entrySeq: '1', sessionId,
        intake: visitA.cap.intake, selectedIds: [],
        lowerWatermark: visitA.cap.watermark, watermarkSignature: visitA.cap.watermarkSignature,
        watermarkSnapshotAt: visitA.cap.watermarkSnapshotAt, watermarkValidUntil: visitA.cap.watermarkValidUntil,
        candidateDigest: visitA.candidateDigest, candidateCount: visitA.candidateCount, candidateChunkCount: 1,
      }, newToken);
      expect([409, 422]).toContain(replayOldEpoch.statusCode);
      const newCapRes = await f.request('GET', `${attentionUrl}/visits/capability`, undefined, newToken);
      expect(newCapRes.statusCode, newCapRes.body).toBe(200);
      const newCap = newCapRes.json().data;
      const replayOldIntakeNewEpoch = await f.request('POST', `${attentionUrl}/visits`, {
        dataEpoch: newEpoch.dataEpoch, entryId: randomUUID(), entrySeq: '1', sessionId,
        intake: visitA.cap.intake, selectedIds: [],
        lowerWatermark: newCap.watermark, watermarkSignature: newCap.watermarkSignature,
        watermarkSnapshotAt: newCap.watermarkSnapshotAt, watermarkValidUntil: newCap.watermarkValidUntil,
        candidateDigest: visitA.candidateDigest, candidateCount: visitA.candidateCount, candidateChunkCount: 1,
      }, newToken);
      expect(replayOldIntakeNewEpoch.statusCode).toBe(422);
      expect(replayOldIntakeNewEpoch.json().error.code).toBe('ATTENTION_VISIT_INTAKE_INVALID');
      const replayOldWatermark = await f.request('POST', `${attentionUrl}/visits`, {
        dataEpoch: newEpoch.dataEpoch, entryId: randomUUID(), entrySeq: '1', sessionId,
        intake: newCap.intake, selectedIds: [],
        lowerWatermark: visitA.cap.watermark, watermarkSignature: visitA.cap.watermarkSignature,
        watermarkSnapshotAt: visitA.cap.watermarkSnapshotAt, watermarkValidUntil: visitA.cap.watermarkValidUntil,
        candidateDigest: visitA.candidateDigest, candidateCount: visitA.candidateCount, candidateChunkCount: 1,
      }, newToken);
      expect(replayOldWatermark.statusCode).toBe(422);
      expect(replayOldWatermark.json().error.code).toBe('ATTENTION_VISIT_WATERMARK_INVALID');
      const replayChunk = await f.request('POST', `${attentionUrl}/visits/k-chunks`, {
        visitId: visitB.visitId, chunkNo: 1, pageProof: visitB.pageProof,
        digest: digestAttentionKItems(visitB.kItems), rowCount: visitB.kItems.length,
        ordinalStart: visitB.kItems[0]!.ordinal, items: visitB.kItems,
      }, newToken);
      expect(replayChunk.statusCode).toBe(404);
      const replayCommitOld = await f.request('PATCH', `${attentionUrl}/visits/read`, {
        visitId: visitB.visitId, batchNo: 1, commitPermit: visitB.accepted!.commitPermit,
      }, newToken);
      expect(replayCommitOld.statusCode).toBe(404);
      const replayAcceptOld = await f.request('POST', `${attentionUrl}/visits/batches/accept`, {
        visitId: visitB.visitId, batchNo: 1, pageConfirmed: true,
      }, newToken);
      expect(replayAcceptOld.statusCode).toBe(404);
      const replayStatusOld = await f.request('POST', `${attentionUrl}/visits/status`, {
        visitId: visitC.visitId, batchNo: 1,
      }, newToken);
      expect(replayStatusOld.statusCode).toBe(404);
      const replayCloseOld = await f.request('POST', `${attentionUrl}/visits/close`, {
        visitId: visitB.visitId,
      }, newToken);
      expect(replayCloseOld.statusCode).toBe(404);
      const afterReplayCounts = await f.db.query<{
        visits: number; chunks: number; items: number; refs: number; candidates: number; batches: number;
      }>(
        `SELECT
          (SELECT COUNT(*)::int FROM code_attention_visits) AS visits,
          (SELECT COUNT(*)::int FROM code_attention_visit_k_chunks) AS chunks,
          (SELECT COUNT(*)::int FROM code_attention_visit_k_items) AS items,
          (SELECT COUNT(*)::int FROM code_attention_visit_history_refs) AS refs,
          (SELECT COUNT(*)::int FROM code_attention_visit_candidates) AS candidates,
          (SELECT COUNT(*)::int FROM code_attention_visit_batches) AS batches`
      );
      expect(afterReplayCounts[0]).toEqual({ visits: 0, chunks: 0, items: 0, refs: 0, candidates: 0, batches: 0 });
      const sourceAfterReplay = await f.db.query<{ id: string; read_at: string | null; ignored_at: string | null }>(
        `SELECT id::text AS id, read_at::text AS read_at, ignored_at::text AS ignored_at
           FROM code_attention_events ORDER BY id`
      );
      // 恢复后来源仅恢复为归档备份基线（不再受旧证据重放影响）。
      expect(sourceAfterReplay.find((row) => row.id === approval.eventId)?.read_at).toBeNull();

      // 旧包重新登录后仍能查看/处理原事项；旧 read 仍固定 422，新版手动读可用；新协议同代续期正常。
      const oldPackageList = await f.request('GET', `${attentionUrl}?limit=100`, undefined, newToken);
      expect(oldPackageList.statusCode, oldPackageList.body).toBe(200);
      expect(oldPackageList.json().data.epoch ?? oldPackageList.json().data.dataEpoch).toBe(newEpoch.dataEpoch);
      expect(oldPackageList.json().data.pending.map((item: { id: string }) => item.id)).toEqual(
        expect.arrayContaining([approval.eventId])
      );
      const oldReadRetry = await f.request('PATCH', `${attentionUrl}/events`, {
        action: 'read', ids: [approval.eventId],
      }, newToken);
      expect(oldReadRetry.statusCode).toBe(422);
      expect(oldReadRetry.json().error.code).toBe('ATTENTION_READ_CLIENT_UPGRADE');
      const newManualRead = await f.request('PATCH', `${attentionUrl}/events/${approval.eventId}/read`, undefined, newToken);
      expect(newManualRead.statusCode, newManualRead.body).toBe(200);
      expect(newManualRead.json().data.changedIds).toEqual([approval.eventId]);
      const newRefreshProto = await f.request('POST', '/api/v1/auth/refresh', {
        refreshToken: newRefresh, refreshProtocol: ATTENTION_REFRESH_PROTOCOL,
        sid: newSid, dataEpoch: newEpoch.dataEpoch, intentId: randomUUID(),
      });
      expect(newRefreshProto.statusCode, newRefreshProto.body).toBe(200);
      expect(newRefreshProto.json().data.sid).toBe(newSid);
      expect(newRefreshProto.json().data.dataEpoch).toBe(newEpoch.dataEpoch);

      // 新代重连（当前协议 WebSocket）收敛并收到当前代帧；旧代帧不外泄。
      const newWs = await f.connectWs(newToken, { attentionProtocol: true });
      expect(newWs.frames[0]?.payload?.dataEpoch).toBe(newEpoch.dataEpoch);
      const pref = await f.request('PATCH', `${attentionUrl}/preferences`, { quiet: true }, newToken, currentHeader);
      expect(pref.statusCode).toBe(200);
      const newFrame = await waitForFrame(newWs.frames, (frame) =>
        frame.type === 'code.attention.changed' && frame.payload?.revision === pref.json().data.revision, 3000);
      expect(newFrame.payload?.dataEpoch).toBe(newEpoch.dataEpoch);
      expect(newFrame.raw).not.toContain(oldEpoch.dataEpoch);

      recordEvidence('restore-success-frames', {
        oldEpoch, newEpoch, oldOwnerId: f.ownerId, oldSid: f.ownerSid, newSid,
        oldCheckpoint: oldCheckpoint[0], visitCountsBefore: visitCountsBefore[0],
        cleared: cleared[0], afterReplay: afterReplayCounts[0],
        oldPackageListRevision: oldPackageList.json().data.revision,
        newFramePayload: newFrame.payload,
        sourceDiffs: {
          beforeRestore: sourceBefore,
          restoredVisible: sourceAfterReplay.filter((row) => row.id === approval.eventId),
        },
      });
    }, { databaseUrl: undefined });
  } finally {
    await storage.close();
  }
}, 180_000);

it('S21 恢复开始切换后回滚仍以新代开放：旧令牌/旧刷新不重放，旧已发批只查旧代真实结果，旧证据零接纳', async () => {
  const storage = await startMemoryWebDav();
  try {
    await withCompatFixture(async (f) => {
      const { sessionId } = await f.seedSession();
      const approval = await f.seedApproval(sessionId, '90 seconds');
      const question = await f.seedQuestion(sessionId, '70 seconds');
      await f.seedRecent(sessionId, '30 seconds');
      const legacyWs = await f.connectWs();
      await f.markLegacy();
      const oldList = await f.request('GET', `${attentionUrl}?limit=100`, undefined, f.ownerToken);
      expect(oldList.statusCode).toBe(200);
      const oldEpoch = await f.currentEpoch();

      await configureWebDavBackup(f.bundle, storage.endpoint, 's21-rollback');
      const backupRun = await f.bundle.backupService.runBackup('manual');
      expect(backupRun.status).toBe('success');
      const objectKey = backupRun.objectKey!;

      // 备份后：访问 A 提交读态（形成旧代真实已提交结果）；新来源访问 B 已接纳未提交（切换后应作废）。
      await ensureVisitEligible(f);
      const visitA = await prepareVisitEvidence(f, sessionId, { commitRead: true });
      const committedBatchA = await f.db.query<{ state: string; result_revision: string | null; result_summary: unknown }>(
        `SELECT state, result_revision::text AS result_revision, result_summary
           FROM code_attention_visit_batches WHERE visit_id = $1 AND batch_no = 1`, [visitA.visitId]
      );
      expect(committedBatchA[0]?.state).toBe('committed');
      const seededB = await f.seedApproval(sessionId, '50 seconds');
      const visitB = await prepareVisitEvidence(f, sessionId, { accept: true });
      const [readBefore] = await f.db.query<{ read_at: string | null }>(
        'SELECT read_at::text AS read_at FROM code_attention_events WHERE id = $1', [approval.eventId]
      );
      expect(readBefore?.read_at).toBeTruthy();

      let restoreError: unknown;
      try {
        await f.bundle.backupService.restoreBackup(objectKey);
      } catch (error) {
        restoreError = error;
      }
      expect(restoreError).toMatchObject({ statusCode: 500 });
      const newEpoch = await f.currentEpoch();
      expect(newEpoch.generation).toBe(String(Number(oldEpoch.generation) + 1));
      expect(newEpoch.dataEpoch).not.toBe(oldEpoch.dataEpoch);
      // 回滚保留权威来源（含访问 A 已提交读态）与旧代访问行，但数据代已推进。
      const [readAfterRollback] = await f.db.query<{ read_at: string | null }>(
        'SELECT read_at::text AS read_at FROM code_attention_events WHERE id = $1', [approval.eventId]
      );
      expect(readAfterRollback?.read_at).toBe(readBefore?.read_at);
      const [questionAfter] = await f.db.query<{ read_at: string | null }>(
        'SELECT read_at::text AS read_at FROM code_attention_events WHERE id = $1', [question.eventId]
      );
      expect(questionAfter?.read_at).toBeTruthy();
      const oldCheckpointCount = await f.db.query<{ count: number }>(
        'SELECT COUNT(*)::int AS count FROM code_attention_legacy_checkpoints'
      );
      expect(oldCheckpointCount[0]?.count).toBe(0);
      const legacyClose = await legacyWs.closed;
      expect(legacyClose.code).toBe(1012);
      const oldTokenMe = await f.request('GET', '/api/v1/auth/me', undefined, f.ownerToken);
      expect(oldTokenMe.statusCode).toBe(401);
      const oldRefresh = await f.request('POST', '/api/v1/auth/refresh', { refreshToken: f.ownerRefreshToken });
      expect(oldRefresh.statusCode).toBe(401);
      expect(oldRefresh.json().error.code).toBe('AUTH_REVOKED');

      const login = await f.request('POST', '/api/v1/auth/login', {
        username: f.ownerUsername, password: f.ownerPassword,
      });
      expect(login.statusCode, login.body).toBe(200);
      const newToken = login.json().data.accessToken as string;
      const newMe = await f.request('GET', '/api/v1/auth/me', undefined, newToken);
      expect(newMe.statusCode).toBe(200);
      expect(newMe.json().data.dataEpoch).toBe(newEpoch.dataEpoch);

      // 旧代已提交批 A 仍可查到真实旧结果；待提交批 B 已过期为 expired，旧代 K/历史/候选已回收。
      const statusA = await f.request('POST', `${attentionUrl}/visits/status`, {
        visitId: visitA.visitId, batchNo: 1,
      }, newToken);
      expect(statusA.statusCode, statusA.body).toBe(200);
      const batchA = statusA.json().data.batches.find((batch: { batchNo: number }) => batch.batchNo === 1);
      expect(batchA.state).toBe('committed');
      expect(batchA.resultSummary).toMatchObject({
        visitId: visitA.visitId, batchNo: 1, dataEpoch: oldEpoch.dataEpoch,
      });
      const statusB = await f.request('POST', `${attentionUrl}/visits/status`, {
        visitId: visitB.visitId, batchNo: 1,
      }, newToken);
      expect(statusB.statusCode, statusB.body).toBe(200);
      const batchB = statusB.json().data.batches.find((batch: { batchNo: number }) => batch.batchNo === 1);
      expect(batchB.state).toBe('expired');
      const refsAfter = await f.db.query<{
        chunks: number; items: number; refs: number; candidates: number;
      }>(
        `SELECT
          (SELECT COUNT(*)::int FROM code_attention_visit_k_chunks WHERE visit_id = $1) AS chunks,
          (SELECT COUNT(*)::int FROM code_attention_visit_k_items WHERE visit_id = $1) AS items,
          (SELECT COUNT(*)::int FROM code_attention_visit_history_refs WHERE visit_id = $1) AS refs,
          (SELECT COUNT(*)::int FROM code_attention_visit_candidates WHERE visit_id = $1) AS candidates`,
        [visitB.visitId]
      );
      expect(refsAfter[0]).toEqual({ chunks: 0, items: 0, refs: 0, candidates: 0 });

      // 旧代访问 B 的原批许可/接纳、旧代 intake/签名/K 分块重放均零接纳、零读写态变化。
      const revisionBeforeReplay = (await f.db.query<{ revision: string }>(
        'SELECT revision::text AS revision FROM code_attention_owner_state WHERE owner_user_id = $1', [f.ownerId]
      ))[0]?.revision;
      const readSnapshotBefore = await f.db.query(
        `SELECT id::text AS id, read_at::text AS read_at, ignored_at::text AS ignored_at,
                settled_at::text AS settled_at, settled_reason
           FROM code_attention_events ORDER BY id`
      );
      const replayCommit = await f.request('PATCH', `${attentionUrl}/visits/read`, {
        visitId: visitB.visitId, batchNo: 1, commitPermit: visitB.accepted!.commitPermit,
      }, newToken);
      expect(replayCommit.statusCode).toBeGreaterThanOrEqual(400);
      const replayAccept = await f.request('POST', `${attentionUrl}/visits/batches/accept`, {
        visitId: visitB.visitId, batchNo: 1, pageConfirmed: true,
      }, newToken);
      expect(replayAccept.statusCode).toBeGreaterThanOrEqual(400);
      const replayChunk = await f.request('POST', `${attentionUrl}/visits/k-chunks`, {
        visitId: visitB.visitId, chunkNo: 1, pageProof: visitB.pageProof,
        digest: digestAttentionKItems(visitB.kItems), rowCount: visitB.kItems.length,
        ordinalStart: visitB.kItems[0]!.ordinal, items: visitB.kItems,
      }, newToken);
      expect(replayChunk.statusCode).toBeGreaterThanOrEqual(400);
      const replayOldEpochVisit = await f.request('POST', `${attentionUrl}/visits`, {
        dataEpoch: visitB.cap.dataEpoch, entryId: randomUUID(), entrySeq: '1', sessionId,
        intake: visitB.cap.intake, selectedIds: [],
        lowerWatermark: visitB.cap.watermark, watermarkSignature: visitB.cap.watermarkSignature,
        watermarkSnapshotAt: visitB.cap.watermarkSnapshotAt, watermarkValidUntil: visitB.cap.watermarkValidUntil,
        candidateDigest: visitB.candidateDigest, candidateCount: visitB.candidateCount, candidateChunkCount: 1,
      }, newToken);
      expect([409, 422]).toContain(replayOldEpochVisit.statusCode);

      const revisionAfterReplay = (await f.db.query<{ revision: string }>(
        'SELECT revision::text AS revision FROM code_attention_owner_state WHERE owner_user_id = $1', [f.ownerId]
      ))[0]?.revision;
      expect(revisionAfterReplay).toBe(revisionBeforeReplay);
      const readSnapshotAfter = await f.db.query(
        `SELECT id::text AS id, read_at::text AS read_at, ignored_at::text AS ignored_at,
                settled_at::text AS settled_at, settled_reason
           FROM code_attention_events ORDER BY id`
      );
      expect(readSnapshotAfter).toEqual(readSnapshotBefore);

      // 新代可继续打开与处理原事项（含回滚后仍有效的新来源 B）。
      const newList = await f.request('GET', `${attentionUrl}?limit=100`, undefined, newToken, currentHeader);
      expect(newList.statusCode, newList.body).toBe(200);
      expect(newList.json().data.dataEpoch).toBe(newEpoch.dataEpoch);
      const restoredPending = newList.json().data.pending as Array<{ id: string; readAt: string | null }>;
      expect(restoredPending.map((item) => item.id)).toEqual(
        expect.arrayContaining([seededB.eventId, approval.eventId])
      );
      expect(restoredPending.find((item) => item.id === seededB.eventId)?.readAt).toBeNull();
      expect(restoredPending.find((item) => item.id === approval.eventId)?.readAt).toBeTruthy();
      const manualRead = await f.request('PATCH', `${attentionUrl}/events/${seededB.eventId}/read`, undefined, newToken);
      expect(manualRead.statusCode, manualRead.body).toBe(200);
      expect(manualRead.json().data.changedIds).toEqual([seededB.eventId]);
      expect(manualRead.json().data.counts.unreadCount).toBe(0);

      recordEvidence('restore-rollback', {
        oldEpoch, newEpoch, committedBatchA: committedBatchA[0], batchBState: batchB.state,
        oldCheckpointCount: oldCheckpointCount[0]?.count,
        refsAfter: refsAfter[0], replayStatuses: {
          commit: replayCommit.statusCode, accept: replayAccept.statusCode,
          chunk: replayChunk.statusCode, create: replayOldEpochVisit.statusCode,
        },
        revisionBeforeReplay, revisionAfterReplay,
      });
    }, { restoreFaults: { failAttentionRebuild: true } });
  } finally {
    await storage.close();
  }
}, 180_000);

it('S21 连续更新：新协议立即发布不超 800ms，旧端固定节拍合并最高版本且四路读取同版同计数', async () => {
  await withCompatFixture(async (f) => {
    const { sessionId } = await f.seedSession();
    const approval = await f.seedApproval(sessionId, '90 seconds');
    await f.seedQuestion(sessionId, '70 seconds');
    await f.seedRecent(sessionId, '40 seconds');
    const legacyWs = await f.connectWs();
    const currentWs = await f.connectWs(f.ownerToken, { attentionProtocol: true });
    await f.markLegacy();
    const initial = await f.request('GET', `${attentionUrl}?limit=30`, undefined, f.ownerToken);
    expect(initial.statusCode).toBe(200);
    const initialRevision = initial.json().data.revision as string;
    const epochNow = await f.currentEpoch();

    // 连续 12 次写（免打扰切换及忽略/撤销），不等待节拍；观测当前协议逐条帧与旧端合并帧。
    const writeTimes: Array<{ revision: string; confirmedAt: number; kind: string }> = [];
    for (let index = 0; index < 6; index += 1) {
      const quiet = index % 2 === 0;
      const res = await f.request('PATCH', `${attentionUrl}/preferences`, { quiet }, f.ownerToken);
      expect(res.statusCode, res.body).toBe(200);
      writeTimes.push({ revision: res.json().data.revision, confirmedAt: Date.now(), kind: `quiet:${quiet}` });
      const ignoreRes = await f.request('PATCH', `${attentionUrl}/events`, {
        action: index % 2 === 0 ? 'ignore' : 'unignore', ids: [approval.eventId],
      }, f.ownerToken);
      expect(ignoreRes.statusCode, ignoreRes.body).toBe(200);
      writeTimes.push({
        revision: ignoreRes.json().data.revision, confirmedAt: Date.now(),
        kind: index % 2 === 0 ? 'ignore' : 'unignore',
      });
    }
    const finalRevision = writeTimes[writeTimes.length - 1]!.revision;

    // 当前协议连接：每次写入对应帧在最迟 800ms 内实际收到（实测多批合并也不丢最高版本）。
    await vi.waitFor(() => {
      const revisions = currentWs.frames.filter((frame) => frame.type === 'code.attention.changed')
        .map((frame) => String(frame.payload?.revision));
      expect(revisions).toContain(finalRevision);
    }, { timeout: 3000, interval: 20 });
    for (const write of writeTimes) {
      const frame = currentWs.frames.find((item) =>
        item.type === 'code.attention.changed' && item.payload?.revision === write.revision);
      expect(frame, `missing current frame ${write.revision}`).toBeDefined();
      expect(frame!.receivedAt - write.confirmedAt).toBeLessThanOrEqual(800);
    }
    const currentRevisions = currentWs.frames.filter((frame) => frame.type === 'code.attention.changed')
      .map((frame) => BigInt(String(frame.payload?.revision)));
    for (let index = 1; index < currentRevisions.length; index += 1) {
      expect(currentRevisions[index]!).toBeGreaterThanOrEqual(currentRevisions[index - 1]!);
    }
    for (const frame of currentWs.frames.filter((item) => item.type === 'code.attention.changed')) {
      expect(frame.payload?.dataEpoch).toBe(epochNow.dataEpoch);
      expect(Array.isArray(frame.payload?.affectedIds)).toBe(true);
    }

    // 旧端固定节拍合并发布：帧数远少于写入数，版本单调且最终收到最高版本。
    await waitForFrame(legacyWs.frames, (frame) =>
      frame.type === 'code.attention.changed' && frame.payload?.revision === finalRevision, 8000);
    const legacyFrames = legacyWs.frames.filter((frame) => frame.type === 'code.attention.changed');
    expect(legacyFrames.length).toBeGreaterThan(0);
    expect(legacyFrames.length).toBeLessThan(writeTimes.length);
    const legacyRevisions = legacyFrames.map((frame) => BigInt(String(frame.payload?.revision)));
    for (let index = 1; index < legacyRevisions.length; index += 1) {
      expect(legacyRevisions[index]!).toBeGreaterThan(legacyRevisions[index - 1]!);
    }
    for (const frame of legacyFrames) {
      const parsed = legacyParserProof(frame);
      expect(parsed).not.toBeNull();
      expect(parsed!.revision).toMatch(/^\d{1,19}$/);
      expect(Array.isArray(parsed!.affectedIds)).toBe(true);
      expect(typeof parsed!.refetchAll).toBe('boolean');
    }
    const firstLegacyAt = legacyFrames[0]!.receivedAt;
    const lastLegacyAt = legacyFrames[legacyFrames.length - 1]!.receivedAt;
    const expectedMinInterval = ATTENTION_LEGACY_CHECKPOINT_INTERVAL_MS - 150;
    if (legacyFrames.length > 1) {
      expect(lastLegacyAt - firstLegacyAt).toBeGreaterThanOrEqual(expectedMinInterval * (legacyFrames.length - 1));
    }

    // 旧 Hook 语义：收到旧帧后固定目标合并并行读取四路，必须同版同计数，且该版与旧帧版本一致。
    const hookSnapshots: Array<{ revision: string; counts: Record<string, number>; frameRevision: string }> = [];
    for (const frame of legacyFrames.slice(-2)) {
      const parsed = legacyParserProof(frame)!;
      const [counts, pending, recent, ignored] = await Promise.all([
        f.request('GET', `${attentionUrl}/counts`, undefined, f.ownerToken),
        f.request('GET', `${attentionUrl}?view=pending`, undefined, f.ownerToken),
        f.request('GET', `${attentionUrl}?view=recent`, undefined, f.ownerToken),
        f.request('GET', `${attentionUrl}?view=ignored`, undefined, f.ownerToken),
      ]);
      for (const res of [counts, pending, recent, ignored]) {
        expect(res.statusCode, res.body).toBe(200);
        expect(res.json().data.revision).toBe(parsed.revision);
      }
      expect(pending.json().data.counts).toEqual(counts.json().data.counts);
      expect(recent.json().data.counts).toEqual(counts.json().data.counts);
      expect(ignored.json().data.counts).toEqual(counts.json().data.counts);
      hookSnapshots.push({
        revision: parsed.revision, counts: counts.json().data.counts, frameRevision: parsed.revision,
      });
    }
    expect(hookSnapshots.length).toBeGreaterThan(0);
    // 新版读要求当前协议头（或新版入口）：任意时刻取数均为合法一致快照且版本不倒退。
    const freshAfter = await f.request('GET', `${attentionUrl}/counts`, undefined, f.ownerToken, currentHeader);
    expect(freshAfter.statusCode).toBe(200);
    expect(BigInt(freshAfter.json().data.revision)).toBeGreaterThanOrEqual(BigInt(finalRevision));
    const finalCheckpoint = await f.db.query<{
      revision: string; committed_at: string | null; observed: string | null;
    }>(
      `SELECT revision::text AS revision, snapshot->>'committedAt' AS committed_at,
              snapshot->>'observedSourceVersion' AS observed
         FROM code_attention_legacy_checkpoints WHERE owner_user_id = $1 AND data_epoch = $2::uuid`,
      [f.ownerId, epochNow.dataEpoch]
    );
    expect(finalCheckpoint[0]?.revision).toBe(finalRevision);
    expect(BigInt(finalCheckpoint[0]!.observed!)).toBe(BigInt(finalRevision));
    expect(finalCheckpoint[0]?.committed_at).toBeTruthy();
    recordEvidence('continuous-update', {
      initialRevision, finalRevision, writes: writeTimes.length,
      currentFrameCount: currentWs.frames.filter((frame) => frame.type === 'code.attention.changed').length,
      legacyFrameRevisions: legacyFrames.map((frame) => frame.payload?.revision),
      legacyFrameSpacingMs: legacyFrames.slice(1).map((frame, index) =>
        frame.receivedAt - legacyFrames[index]!.receivedAt),
      hookSnapshots, finalCheckpoint: finalCheckpoint[0],
      currentMaxPublicationMs: Math.max(...writeTimes.map((write) => {
        const frame = currentWs.frames.find((item) =>
          item.type === 'code.attention.changed' && item.payload?.revision === write.revision);
        return frame ? frame.receivedAt - write.confirmedAt : Number.MAX_SAFE_INTEGER;
      })),
    });
  });
}, 120_000);

it.runIf(usesPostgres)(
  'S21 隔离 PG16.13 真实 pg_dump/pg_restore 原生恢复成功：持久代推进、派生清空、重启保持同代、同代重连与旧登录反重放',
  async () => {
    const storage = await startMemoryWebDav();
    try {
      await withCompatFixture(async (f) => {
        const { sessionId } = await f.seedSession();
        const approval = await f.seedApproval(sessionId, '90 seconds');
        const question = await f.seedQuestion(sessionId, '70 seconds');
        await ensureVisitEligible(f);
        const legacyWs = await f.connectWs();
        await f.markLegacy();
        const oldList = await f.request('GET', `${attentionUrl}?limit=100`, undefined, f.ownerToken);
        expect(oldList.statusCode, oldList.body).toBe(200);
        const oldEpoch = await f.currentEpoch();

        await configureWebDavBackup(f.bundle, storage.endpoint, 's21-pg-native');
        const backupRun = await f.bundle.backupService.runBackup('manual');
        expect(backupRun.status, backupRun.errorDetail ?? '').toBe('success');
        const storedKey = [...storage.objects.keys()].find((key) => key.endsWith(objectKeyName(backupRun.objectKey!)))!;
        const uploaded = storage.objects.get(storedKey)!;
        const envelope = JSON.parse(
          gunzipSync(decryptBuffer(uploaded.subarray(8), testBackupKey)).toString('utf8')
        );
        expect(envelope.format).toBe('pg_custom');
        expect(typeof envelope.pgDumpBase64).toBe('string');
        const nativeArchive = Buffer.from(envelope.pgDumpBase64 as string, 'base64');
        const archiveText = nativeArchive.toString('latin1');
        expect(archiveText).not.toContain('backup_restore_data_epoch');
        expect(archiveText).not.toContain('code_attention_permission_state');
        assertNativeArchiveExclusions(nativeArchive);

        // 备份后真实访问（已接纳批）、检查点与读态变化，供恢复清空/覆盖验证。
        const visit = await prepareVisitEvidence(f, sessionId, { accept: true });
        expect(visit.visitId).toBeTruthy();
        const preCheckpointCount = await f.db.query<{ count: number }>(
          'SELECT COUNT(*)::int AS count FROM code_attention_legacy_checkpoints'
        );
        expect(preCheckpointCount[0]?.count).toBe(1);

        const restored = await f.bundle.backupService.restoreBackup(backupRun.objectKey!);
        expect(restored.status).toBe('success');
        const newEpoch = await f.currentEpoch();
        expect(newEpoch.generation).toBe(String(Number(oldEpoch.generation) + 1));
        expect(newEpoch.dataEpoch).not.toBe(oldEpoch.dataEpoch);
        expect((await legacyWs.closed).code).toBe(1012);
        const clearedCounts = await f.db.query<{
          checkpoints: number; visits: number; events: number; approval_read: string | null; same_question: number;
        }>(
          `SELECT
            (SELECT COUNT(*)::int FROM code_attention_legacy_checkpoints) AS checkpoints,
            (SELECT COUNT(*)::int FROM code_attention_visits) AS visits,
            (SELECT COUNT(*)::int FROM code_attention_events) AS events,
            (SELECT read_at::text FROM code_attention_events WHERE id = $1) AS approval_read,
            (SELECT COUNT(*)::int FROM code_attention_events WHERE id = $2) AS same_question`,
          [approval.eventId, question.eventId]
        );
        expect(clearedCounts[0]).toEqual({
          checkpoints: 0, visits: 0, events: 2, approval_read: null, same_question: 1,
        });

        const oldTokenMe = await f.request('GET', '/api/v1/auth/me', undefined, f.ownerToken);
        expect(oldTokenMe.statusCode).toBe(401);
        const oldRefresh = await f.request('POST', '/api/v1/auth/refresh', { refreshToken: f.ownerRefreshToken });
        expect(oldRefresh.statusCode).toBe(401);
        expect(oldRefresh.json().error.code).toBe('AUTH_REVOKED');
        const oldNewProto = await f.request('POST', '/api/v1/auth/refresh', {
          refreshToken: f.ownerRefreshToken, refreshProtocol: ATTENTION_REFRESH_PROTOCOL,
          sid: f.ownerSid, dataEpoch: oldEpoch.dataEpoch, intentId: randomUUID(),
        });
        expect(oldNewProto.statusCode).toBe(401);
        expect(oldNewProto.json().error.code).toBe('AUTH_REVOKED');
        const oldNewProtoCurrentEpoch = await f.request('POST', '/api/v1/auth/refresh', {
          refreshToken: f.ownerRefreshToken, refreshProtocol: ATTENTION_REFRESH_PROTOCOL,
          sid: f.ownerSid, dataEpoch: newEpoch.dataEpoch, intentId: randomUUID(),
        });
        expect(oldNewProtoCurrentEpoch.statusCode).toBe(401);
        expect(oldNewProtoCurrentEpoch.json().error.code).toBe('AUTH_REVOKED');

        const login = await f.request('POST', '/api/v1/auth/login', {
          username: f.ownerUsername, password: f.ownerPassword,
        });
        expect(login.statusCode, login.body).toBe(200);
        const newToken = login.json().data.accessToken as string;
        const newRefresh = login.json().data.refreshToken as string;
        const newMe = await f.request('GET', '/api/v1/auth/me', undefined, newToken);
        expect(newMe.statusCode).toBe(200);
        expect(newMe.json().data.dataEpoch).toBe(newEpoch.dataEpoch);
        const newSid = newMe.json().data.sid as string;
        const newRefreshOk = await f.request('POST', '/api/v1/auth/refresh', {
          refreshToken: newRefresh, refreshProtocol: ATTENTION_REFRESH_PROTOCOL,
          sid: newSid, dataEpoch: newEpoch.dataEpoch, intentId: randomUUID(),
        });
        expect(newRefreshOk.statusCode, newRefreshOk.body).toBe(200);

        // 同代重连（当前协议 WS）收到当前代握手与更新帧；旧代令牌/刷新晚到不重放。
        const ws = await f.connectWs(newToken, { attentionProtocol: true });
        expect(ws.frames[0]?.payload?.dataEpoch).toBe(newEpoch.dataEpoch);
        const pref = await f.request('PATCH', `${attentionUrl}/preferences`, { quiet: true }, newToken, currentHeader);
        expect(pref.statusCode).toBe(200);
        const frame = await waitForFrame(ws.frames, (item) =>
          item.type === 'code.attention.changed' && item.payload?.revision === pref.json().data.revision, 3000);
        expect(frame.payload?.dataEpoch).toBe(newEpoch.dataEpoch);
        const lateOldRefresh = await f.request('POST', '/api/v1/auth/refresh', { refreshToken: f.ownerRefreshToken });
        expect(lateOldRefresh.statusCode).toBe(401);
        expect(lateOldRefresh.json().error.code).toBe('AUTH_REVOKED');
        const lateOldWrite = await f.request('PATCH', `${attentionUrl}/events`, {
          action: 'ignore', ids: [approval.eventId],
        }, f.ownerToken);
        expect(lateOldWrite.statusCode).toBe(401);
        const [rowAfter] = await f.db.query<{ ignored_at: string | null }>(
          'SELECT ignored_at::text AS ignored_at FROM code_attention_events WHERE id = $1', [approval.eventId]
        );
        expect(rowAfter?.ignored_at).toBeNull();

        // 单独重启（同库新应用实例）保持同一数据代与代数，不推进也不回退；旧代令牌仍拒。
        const restarted = await createApp({
          databaseUrl: f.databaseUrl, jwtSecret: f.jwtSecret, workerToken: randomUUID(),
          masterKey: testMasterKey, backupKey: testBackupKey, logger: false, enableBackupScheduler: false,
        });
        try {
          const restartedEpoch = await currentEpochOf(restarted.dbContext);
          expect(restartedEpoch).toEqual(newEpoch);
          const restartedMe = await restarted.app.inject({
            method: 'GET', url: '/api/v1/auth/me', headers: { authorization: `Bearer ${newToken}` },
          });
          expect(restartedMe.statusCode, restartedMe.body).toBe(200);
          expect(restartedMe.json().data.dataEpoch).toBe(newEpoch.dataEpoch);
          const restartedOld = await restarted.app.inject({
            method: 'GET', url: '/api/v1/auth/me', headers: { authorization: `Bearer ${f.ownerToken}` },
          });
          expect(restartedOld.statusCode).toBe(401);
        } finally {
          await restarted.close();
        }

        recordEvidence('pg-native-restore', {
          oldEpoch, newEpoch, archiveFormat: envelope.format, clearedCounts: clearedCounts[0],
          newFramePayload: frame.payload, restartedEpoch: newEpoch,
          oldRefreshStatus: oldRefresh.statusCode, oldNewProtoStatus: oldNewProto.statusCode,
        });
      });
    } finally {
      await storage.close();
    }
  },
  300_000
);

it.runIf(usesPostgres)(
  'S21 隔离 PG16.13 提交回执丢失：原生恢复按原凭证核验成功，数据代只推进一代且旧代访问/令牌不复活',
  async () => {
    const storage = await startMemoryWebDav();
    try {
      await withCompatFixture(async (f) => {
        const { sessionId } = await f.seedSession();
        const approval = await f.seedApproval(sessionId, '60 seconds');
        await ensureVisitEligible(f);
        await f.markLegacy();
        const oldList = await f.request('GET', `${attentionUrl}?limit=100`, undefined, f.ownerToken);
        expect(oldList.statusCode).toBe(200);
        const oldEpoch = await f.currentEpoch();
        await configureWebDavBackup(f.bundle, storage.endpoint, 's21-pg-commit-loss');
        const backupRun = await f.bundle.backupService.runBackup('manual');
        expect(backupRun.status).toBe('success');
        const visit = await prepareVisitEvidence(f, sessionId, { accept: true });
        expect(visit.visitId).toBeTruthy();
        const restored = await f.bundle.backupService.restoreBackup(backupRun.objectKey!);
        expect(restored.status).toBe('success');
        const newEpoch = await f.currentEpoch();
        expect(newEpoch.generation).toBe(String(Number(oldEpoch.generation) + 1));
        expect(newEpoch.dataEpoch).not.toBe(oldEpoch.dataEpoch);
        expect((await f.db.query<{ count: number }>(
          'SELECT COUNT(*)::int AS count FROM code_attention_legacy_checkpoints'
        ))[0]?.count).toBe(0);
        expect((await f.db.query<{ count: number }>(
          'SELECT COUNT(*)::int AS count FROM code_attention_visits'
        ))[0]?.count).toBe(0);
        expect((await f.db.query<{ read_at: string | null }>(
          'SELECT read_at::text AS read_at FROM code_attention_events WHERE id = $1', [approval.eventId]
        ))[0]?.read_at).toBeNull();
        const oldTokenMe = await f.request('GET', '/api/v1/auth/me', undefined, f.ownerToken);
        expect(oldTokenMe.statusCode).toBe(401);
        const oldRefresh = await f.request('POST', '/api/v1/auth/refresh', { refreshToken: f.ownerRefreshToken });
        expect(oldRefresh.statusCode).toBe(401);
        expect(oldRefresh.json().error.code).toBe('AUTH_REVOKED');
        recordEvidence('pg-commit-receipt-loss', { oldEpoch, newEpoch, restoredStatus: restored.status });
      }, { restoreFaults: { loseCommitReceipt: true } });
    } finally {
      await storage.close();
    }
  },
  300_000
);

it.runIf(usesPostgres)(
  'S21 隔离 PG16.13 真实逻辑恢复开始切换后回滚：新数据代持久、原数据保留、旧令牌/刷新拒绝',
  async () => {
    const storage = await startMemoryWebDav();
    try {
      await withCompatFixture(async (f) => {
        const { sessionId } = await f.seedSession();
        const approval = await f.seedApproval(sessionId, '60 seconds');
        await ensureVisitEligible(f);
        await f.markLegacy();
        const oldList = await f.request('GET', `${attentionUrl}?limit=100`, undefined, f.ownerToken);
        expect(oldList.statusCode, oldList.body).toBe(200);
        const oldEpoch = await f.currentEpoch();
        // 让备份走真实逻辑导出（非 pg_custom），随后以产品逻辑恢复事务回放并触发投影重建故障回滚。
        const exportMock = vi.spyOn(f.bundle.backupService as unknown as { hasBinary: (bin: string) => Promise<boolean> }, 'hasBinary')
          .mockResolvedValue(false);
        await configureWebDavBackup(f.bundle, storage.endpoint, 's21-pg-logical-rollback');
        const backupRun = await f.bundle.backupService.runBackup('manual');
        exportMock.mockRestore();
        expect(backupRun.status, backupRun.errorDetail ?? '').toBe('success');
        const storedKey = [...storage.objects.keys()].find((key) => key.endsWith(objectKeyName(backupRun.objectKey!)))!;
        const uploaded = storage.objects.get(storedKey)!;
        const envelope = JSON.parse(
          gunzipSync(decryptBuffer(uploaded.subarray(8), testBackupKey)).toString('utf8')
        );
        expect(envelope.format).toBe('nbot_logical_v1');
        // 备份后改变读态，再以故障恢复回滚，确认原权威数据保持改变后的真实状态。
        const manualRead = await f.request('PATCH', `${attentionUrl}/events/${approval.eventId}/read`, undefined, f.ownerToken);
        expect(manualRead.statusCode).toBe(200);
        const beforeRollback = await f.db.query<{ read_at: string | null }>(
          'SELECT read_at::text AS read_at FROM code_attention_events WHERE id = $1', [approval.eventId]
        );
        let error: unknown;
        try {
          await f.bundle.backupService.restoreBackup(backupRun.objectKey!);
        } catch (caught) {
          error = caught;
        }
        expect(error).toMatchObject({ statusCode: 500 });
        const newEpoch = await f.currentEpoch();
        expect(newEpoch.generation).toBe(String(Number(oldEpoch.generation) + 1));
        expect(newEpoch.dataEpoch).not.toBe(oldEpoch.dataEpoch);
        const afterRollback = await f.db.query<{ read_at: string | null }>(
          'SELECT read_at::text AS read_at FROM code_attention_events WHERE id = $1', [approval.eventId]
        );
        expect(afterRollback).toEqual(beforeRollback);
        const oldTokenMe = await f.request('GET', '/api/v1/auth/me', undefined, f.ownerToken);
        expect(oldTokenMe.statusCode).toBe(401);
        const oldRefresh = await f.request('POST', '/api/v1/auth/refresh', { refreshToken: f.ownerRefreshToken });
        expect(oldRefresh.statusCode).toBe(401);
        expect(oldRefresh.json().error.code).toBe('AUTH_REVOKED');
        const login = await f.request('POST', '/api/v1/auth/login', {
          username: f.ownerUsername, password: f.ownerPassword,
        });
        expect(login.statusCode, login.body).toBe(200);
        const newToken = login.json().data.accessToken as string;
        const newList = await f.request('GET', `${attentionUrl}?limit=10`, undefined, newToken, currentHeader);
        expect(newList.statusCode).toBe(200);
        expect(newList.json().data.dataEpoch).toBe(newEpoch.dataEpoch);
        recordEvidence('pg-logical-rollback', {
          oldEpoch, newEpoch, envelopeFormat: envelope.format,
          beforeRollback: beforeRollback[0], afterRollback: afterRollback[0],
        });
      }, { restoreFaults: { failAttentionRebuild: true } });
    } finally {
      await storage.close();
    }
  },
  300_000
);

it.runIf(usesPostgres)(
  'S21 隔离 PG16.13 排空：HTTP 已断但数据库事务仍活跃不算排空，恢复失败且不推进数据代，事务退出后才换代',
  async () => {
    const storage = await startMemoryWebDav();
    try {
      await withCompatFixture(async (f) => {
        const { sessionId } = await f.seedSession();
        const approval = await f.seedApproval(sessionId, '60 seconds');
        await ensureVisitEligible(f);
        await configureWebDavBackup(f.bundle, storage.endpoint, 's21-pg-drain');
        const backupRun = await f.bundle.backupService.runBackup('manual');
        expect(backupRun.status).toBe('success');
        const oldEpoch = await f.currentEpoch();

        const lockClient = new pg.Client({ connectionString: f.databaseUrl });
        await lockClient.connect();
        await lockClient.query('BEGIN');
        await lockClient.query(
          'SELECT owner_user_id FROM code_attention_owner_state WHERE owner_user_id = $1 FOR UPDATE', [f.ownerId]
        );
        let aborted = false;
        const controller = new AbortController();
        const pendingRequest = fetch(`${f.baseUrl}${attentionUrl}/events/${approval.eventId}/read`, {
          method: 'PATCH', headers: { authorization: `Bearer ${f.ownerToken}` }, signal: controller.signal,
        }).catch(() => { aborted = true; return undefined; });
        await vi.waitFor(() => {
          expect(f.db.getActiveTransactionCount()).toBeGreaterThanOrEqual(1);
          expect(f.bundle.backupService.getMaintenanceState().activeHttpRequests).toBeGreaterThanOrEqual(1);
        }, { timeout: 4000, interval: 20 });
        controller.abort();
        await new Promise((resolve) => setTimeout(resolve, 150));
        // HTTP 已断开，但事务和 HTTP 业务登记都未排空。
        expect(aborted).toBe(true);
        expect(f.db.getActiveTransactionCount()).toBeGreaterThanOrEqual(1);
        expect(f.bundle.backupService.getMaintenanceState().activeHttpRequests).toBeGreaterThanOrEqual(1);

        let restoreFailure: unknown;
        try {
          await f.bundle.backupService.restoreBackup(backupRun.objectKey!);
        } catch (error) {
          restoreFailure = error;
        }
        expect(restoreFailure).toBeTruthy();
        const epochAfterFailedDrain = await f.currentEpoch();
        expect(epochAfterFailedDrain).toEqual(oldEpoch);
        expect(f.bundle.backupService.getMaintenanceState().phase).toBe('open');

        // 释放锁后旧事务真正提交，HTTP 登记与事务追踪才归零；随后重试恢复成功并推进一代。
        await lockClient.query('COMMIT');
        await lockClient.end();
        await vi.waitFor(() => {
          expect(f.db.getActiveTransactionCount()).toBe(0);
          expect(f.bundle.backupService.getMaintenanceState().activeHttpRequests).toBe(0);
        }, { timeout: 6000, interval: 30 });
        await pendingRequest;
        const [readAfterCommit] = await f.db.query<{ read_at: string | null }>(
          'SELECT read_at::text AS read_at FROM code_attention_events WHERE id = $1', [approval.eventId]
        );
        expect(readAfterCommit?.read_at).toBeTruthy();
        const restored = await f.bundle.backupService.restoreBackup(backupRun.objectKey!);
        expect(restored.status).toBe('success');
        const newEpoch = await f.currentEpoch();
        expect(newEpoch.generation).toBe(String(Number(oldEpoch.generation) + 1));
        expect(newEpoch.dataEpoch).not.toBe(oldEpoch.dataEpoch);
        const [readAfterRestore] = await f.db.query<{ read_at: string | null }>(
          'SELECT read_at::text AS read_at FROM code_attention_events WHERE id = $1', [approval.eventId]
        );
        expect(readAfterRestore?.read_at).toBeNull();
        recordEvidence('pg-drain-http-abort', {
          oldEpoch, epochAfterFailedDrain, newEpoch,
          drainFailureStatus: (restoreFailure as { statusCode?: number }).statusCode ?? null,
          aborted, activeTransactionBeforeCommit: 1,
        });
      }, { restoreBudgetMs: 4000 });
    } finally {
      await storage.close();
    }
  },
  300_000
);

function objectKeyName(objectKey: string): string {
  return objectKey.split('/').pop() ?? objectKey;
}
