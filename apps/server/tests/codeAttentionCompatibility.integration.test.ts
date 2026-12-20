import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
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
  ErrorCode,
  type AttentionVisitKItem,
} from '@nbot/shared';import { createApp } from '../src/app.js';
import { createDbContext, type DbContext } from '../src/db/index.js';
import { decryptBuffer } from '../src/lib/crypto.js';
import { signAccessToken } from '../src/services/authService.js';
import {
  ATTENTION_CLIENT_PROTOCOL,
  ATTENTION_CLIENT_PROTOCOL_HEADER,
  ATTENTION_COMPAT_ERRORS,
  ATTENTION_LEGACY_CHECKPOINT_INTERVAL_MS,
  ATTENTION_REFRESH_PROTOCOL,
  CodeAttentionCompatibilityService,
  type LegacyCompatibilityDeps,
  type LegacySnapshotBuild,
} from '../src/services/codeAttentionCompatibility.js';
import { computePermissionGeneration } from '../src/services/codeAttentionProtocol.js';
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

/**
 * 真实旧 Hook：读取 apps/web 的 useCodeAttention 源文件转译后执行，由真实 React + jsdom 驱动。
 * 仅替换其网络/WS 依赖为真实回环 HTTP 与真实旧协议帧，验证合并、竞态、重试与呈现边界。
 */
async function loadLegacyAttentionHook(): Promise<(options: Record<string, unknown>) => Record<string, unknown>> {
  const source = readFileSync(
    fileURLToPath(new URL('../../../apps/web/src/hooks/useCodeAttention.ts', import.meta.url)), 'utf8'
  );
  const transformed = await transformWithEsbuild(source, 'useCodeAttention.ts', {
    loader: 'ts', format: 'cjs', target: 'node20',
  });
  const moduleObject: { exports: Record<string, unknown> } = { exports: {} };
  const React = await import('react');
  const context = {
    module: moduleObject,
    exports: moduleObject.exports,
    require: (id: string) => {
      if (id === 'react') return React;
      if (id === '@nbot/shared') return { ErrorCode: { ALREADY_RESOLVED: 'ALREADY_RESOLVED' } };
      if (id === '../lib/api') {
        return {
          ApiClientError: class ApiClientError extends Error {
            status: number; code: string | undefined;
            constructor(message: string, options?: { status?: number; code?: string }) {
              super(message); this.status = options?.status ?? 0; this.code = options?.code;
            }
          },
          getApiBaseUrl: () => '',
        };
      }
      if (id === '../lib/nativeBridge') return {};
      if (id === '../lib/wsClient') return { readCodeAttentionChange: legacyReadCodeAttentionChange };
      throw new Error(`unexpected legacy hook import: ${id}`);
    },
    console, setTimeout, clearTimeout, setInterval, clearInterval, URL, Buffer, AbortController,
    BigInt, queueMicrotask, structuredClone,
    document: (globalThis as { document?: unknown }).document,
    window: (globalThis as { window?: unknown }).window,
    navigator: (globalThis as { navigator?: unknown }).navigator,
  };
  vm.runInNewContext(transformed.code, context);
  return moduleObject.exports.useCodeAttention as
    (options: Record<string, unknown>) => Record<string, unknown>;
}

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

/**
 * 测试屏障：暂停真实 ClientHub 的顺序发送队列，让事件形成/入队与真正交接分离；
 * 队列、权限门与兼容发布仍全部走真实产品实现，仅由测试控制释放时点。
 */
function holdAttentionDeliveryChain(f: CompatFixture) {
  const hub = f.bundle.clientHub as unknown as { attentionDeliveryChain: Promise<void> };
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  hub.attentionDeliveryChain = gate;
  return {
    release: () => { release(); },
  };
}

/** 连续更新证据统一时钟校准与预算口径（与 02 §5.3 / 03 §4 S21 §6 同值，不改契约）。 */
function evidenceCalibration(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    capturedAt: new Date().toISOString(),
    wallClockMs: Date.now(),
    monotonicMs: Math.round(performance.now()),
    hrtimeNs: process.hrtime.bigint().toString(),
    node: process.version,
    platform: process.platform,
    driver: usesPostgres ? 'postgres' : 'pglite',
    budgetsMs: {
      frontendMerge: 250,
      publishIncludingOutboxAndWs: 800,
      fetchRoundIncludingInflightAndNext: 1_400,
      finalPresentation: 500,
      clockUncertaintyReserve: 650,
      legacyCheckpointInterval: ATTENTION_LEGACY_CHECKPOINT_INTERVAL_MS,
    },
    ...extra,
  };
}

/**
 * DB clock_timestamp 与 Node 时钟往返偏差校准：每样本取 Node 请求前后中点与 DB 时间差，
 * 误差界 = 往返一半 + 两侧毫秒截断余量；误差界不得超过契约预留 650ms，否则不得判通过。
 */
async function measureDbNodeClockCalibration(db: DbContext, sampleCount = 5): Promise<{
  method: string;
  sampleCount: number;
  samples: Array<{
    dbEpochMs: number; nodeBeforeMs: number; nodeAfterMs: number;
    roundTripMs: number; offsetMs: number; errorBoundMs: number;
  }>;
  maxRoundTripMs: number;
  offsetMedianMs: number;
  errorBoundMs: number;
  reserveMs: number;
}> {
  const samples: Array<{
    dbEpochMs: number; nodeBeforeMs: number; nodeAfterMs: number;
    roundTripMs: number; offsetMs: number; errorBoundMs: number;
  }> = [];
  for (let index = 0; index < sampleCount; index += 1) {
    const nodeBeforeMs = Date.now();
    const [row] = await db.query<{ db_epoch_ms: number | string }>(
      `SELECT (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::float8 AS db_epoch_ms`
    );
    const nodeAfterMs = Date.now();
    const dbEpochMs = Number(row?.db_epoch_ms ?? NaN);
    expect(Number.isFinite(dbEpochMs), 'DB clock_timestamp 校准样本无效').toBe(true);
    const roundTripMs = nodeAfterMs - nodeBeforeMs;
    const nodeMidMs = (nodeBeforeMs + nodeAfterMs) / 2;
    const offsetMs = dbEpochMs - nodeMidMs;
    // 往返一半 + 两侧各 1ms 取整/浮点余量。
    const errorBoundMs = roundTripMs / 2 + 2;
    samples.push({ dbEpochMs, nodeBeforeMs, nodeAfterMs, roundTripMs, offsetMs, errorBoundMs });
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  const sortedOffsets = samples.map((sample) => sample.offsetMs).sort((left, right) => left - right);
  const middle = Math.floor(sortedOffsets.length / 2);
  const offsetMedianMs = sortedOffsets.length % 2 === 1
    ? sortedOffsets[middle]!
    : (sortedOffsets[middle - 1]! + sortedOffsets[middle]!) / 2;
  const result = {
    method: 'db clock_timestamp round-trip vs Node Date.now midpoint (5 samples)',
    sampleCount: samples.length,
    samples,
    maxRoundTripMs: Math.max(...samples.map((sample) => sample.roundTripMs)),
    offsetMedianMs,
    errorBoundMs: Math.max(...samples.map((sample) => sample.errorBoundMs)),
    reserveMs: 650,
  };
  expect(result.errorBoundMs, 'DB/Node 时钟误差界无法落入 650ms 契约预留').toBeLessThanOrEqual(650);
  return result;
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
    // 0057 同时持久绑定会话数据代并建立有界刷新原意图表。
    const sessionEpoch = await emptyDb.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'user_sessions' AND column_name = 'data_epoch'`
    );
    expect(sessionEpoch).toHaveLength(1);
    const intentColumns = await emptyDb.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'code_attention_refresh_intents'
        ORDER BY ordinal_position`
    );
    expect(intentColumns.map((row) => row.column_name)).toEqual([
      'intent_id', 'user_id', 'session_id', 'data_epoch', 'uses', 'first_used_at', 'expires_at',
    ]);
    // Drizzle 声明与 SQL 同名的版本非负约束在真库生效。
    const [reviewUser] = await emptyDb.query<{ id: string }>(
      `INSERT INTO users (username, display_name, role, status, token_version, avatar_color)
       VALUES ('revision-check', 'Revision Check', 'owner', 'active', 1, 'slate') RETURNING id`
    );
    await expect(emptyDb.query(
      `INSERT INTO code_attention_legacy_checkpoints (owner_user_id, data_epoch, revision)
       VALUES ($1, $2::uuid, -1)`, [reviewUser!.id, randomUUID()]
    )).rejects.toThrow(/code_attention_legacy_checkpoints_revision_check/);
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

it('S21 旧端分页边界：区第 201 项、组第 101 项、组内第 51 条、较晚会话与失效会话均按真实获权同版返回', async () => {
  await withCompatFixture(async (f) => {
    const main = await f.seedSession();
    const later = await f.seedSession();
    const groupSession = await f.seedSession();
    const manyGroups = await f.seedSession();

    // 主会话 205 条待办（超过 200 缓存）：旧端必须能翻到第 201 项而不是假终点。
    await f.db.query(
      `INSERT INTO code_approvals (code_session_id, worker_req_id, action_type, status, command_text)
       SELECT $1, 'bulk-req-' || g, 'terminal_exec', 'pending', 'echo bulk'
         FROM generate_series(1, 205) AS g`, [main.sessionId]
    );
    await f.db.query(
      `INSERT INTO code_attention_events
         (owner_user_id, code_session_id, kind, source_key, source_id, occurred_at)
       SELECT $1, $2, 'approval', 'approval:' || a.id, a.id,
              NOW() - (a.seq || ' seconds')::interval
         FROM (SELECT id, row_number() OVER (ORDER BY id) AS seq
                 FROM code_approvals WHERE code_session_id = $2) a`,
      [f.ownerId, main.sessionId]
    );
    // 较晚会话独立 3 条待办：全局前 200 被主会话占满时仍必须能查到本会话清单。
    await f.db.query(
      `INSERT INTO code_approvals (code_session_id, worker_req_id, action_type, status, command_text)
       SELECT $1, 'later-req-' || g, 'terminal_exec', 'pending', 'echo later'
         FROM generate_series(1, 3) AS g`, [later.sessionId]
    );
    await f.db.query(
      `INSERT INTO code_attention_events
         (owner_user_id, code_session_id, kind, source_key, source_id, occurred_at)
       SELECT $1, $2, 'approval', 'approval:' || a.id, a.id, NOW() - INTERVAL '10 seconds'
         FROM code_approvals a WHERE a.code_session_id = $2`, [f.ownerId, later.sessionId]
    );
    // 单组 55 条近期动态（超过每组 50 条缓存）：组内第 51 条必须可续页取得。
    await f.db.query(
      `INSERT INTO code_attention_events (owner_user_id, code_session_id, kind, source_key, occurred_at)
       SELECT $1, $2, 'failed', 'run:group-bulk:' || g, NOW() - (g || ' seconds')::interval
         FROM generate_series(1, 55) AS g`, [f.ownerId, groupSession.sessionId]
    );
    // 105 个较晚分组：必须能翻到第 101 组。
    await f.db.query(
      `INSERT INTO code_sessions (project_id, agent_id, title)
       SELECT $1, 'codex', 'many-group-' || g FROM generate_series(1, 105) AS g`,
      [manyGroups.projectId]
    );
    await f.db.query(
      `INSERT INTO code_attention_events (owner_user_id, code_session_id, kind, source_key, occurred_at)
       SELECT $1, s.id, 'failed', 'run:many:' || s.id, NOW() - INTERVAL '5 seconds'
         FROM code_sessions s
        WHERE s.project_id = $2 AND s.title LIKE 'many-group-%'`, [f.ownerId, manyGroups.projectId]
    );
    // 让下一次读取按真实来源重建分组投影。
    await f.db.query(
      `UPDATE code_attention_group_cache_meta
          SET valid_until = clock_timestamp() - INTERVAL '1 second'
        WHERE owner_user_id = $1`, [f.ownerId]
    );
    await f.markLegacy();

    const first = await f.request('GET', `${attentionUrl}?view=pending&limit=20`, undefined, f.ownerToken);
    expect(first.statusCode, first.body).toBe(200);
    const revision = first.json().data.revision as string;
    expect(BigInt(revision)).toBeGreaterThanOrEqual(0);
    const pendingIds = new Set<string>([...first.json().data.pending.map((item: { id: string }) => item.id)]);
    let pendingCursor = first.json().data.nextCursor as string | null;
    let pendingPages = 1;
    while (pendingCursor && pendingPages < 30) {
      const page = await f.request(
        'GET', `${attentionUrl}?view=pending&limit=20&cursor=${encodeURIComponent(pendingCursor)}`,
        undefined, f.ownerToken
      );
      expect(page.statusCode, page.body).toBe(200);
      expect(page.json().data.revision).toBe(revision);
      for (const item of page.json().data.pending as Array<{ id: string }>) pendingIds.add(item.id);
      pendingCursor = page.json().data.nextCursor as string | null;
      pendingPages += 1;
    }
    // 205 主会话 + 3 较晚会话 = 208 条，第 201 项及其后均实际返回。
    expect(pendingIds.size).toBe(208);
    expect(pendingPages).toBeGreaterThan(10);

    // 会话筛选按真实会话先筛选再分页；较晚会话不因全局缓存占满而变成空清单。
    const laterList = await f.request(
      'GET', `${attentionUrl}?view=pending&sessionId=${later.sessionId}&limit=20`,
      undefined, f.ownerToken
    );
    expect(laterList.statusCode, laterList.body).toBe(200);
    expect(laterList.json().data.pending).toHaveLength(3);
    expect(laterList.json().data.pending.every((item: { sessionId: string }) => item.sessionId === later.sessionId))
      .toBe(true);
    // 原入口资格检查与 404 语义保留。
    const missingSession = await f.request(
      'GET', `${attentionUrl}?view=pending&sessionId=${randomUUID()}&limit=20`, undefined, f.ownerToken
    );
    expect(missingSession.statusCode).toBe(404);
    expect(missingSession.json().error.code).toBe(ErrorCode.NOT_FOUND);

    // 组第 101 项：翻页跨过 100 个首屏缓存组仍继续返回真实分组。
    const recentFirst = await f.request('GET', `${attentionUrl}?view=recent&limit=20`, undefined, f.ownerToken);
    expect(recentFirst.statusCode, recentFirst.body).toBe(200);
    const groupIds = new Set<string>(
      recentFirst.json().data.recent.map((group: { id: string }) => group.id)
    );
    let groupCursor = recentFirst.json().data.nextCursor as string | null;
    let groupPages = 1;
    while (groupCursor && groupPages < 20) {
      const page = await f.request(
        'GET', `${attentionUrl}?view=recent&limit=20&cursor=${encodeURIComponent(groupCursor)}`,
        undefined, f.ownerToken
      );
      expect(page.statusCode, page.body).toBe(200);
      expect(page.json().data.revision).toBe(revision);
      for (const group of page.json().data.recent as Array<{ id: string }>) groupIds.add(group.id);
      groupCursor = page.json().data.nextCursor as string | null;
      groupPages += 1;
    }
    expect(groupIds.size).toBeGreaterThanOrEqual(106);
    expect(groupPages).toBeGreaterThan(5);

    // 组内第 51 条：预览 50 条上限之外仍能按同版本游标续页。
    const groupTarget = recentFirst.json().data.recent.find(
      (group: { sessionId: string }) => group.sessionId === groupSession.sessionId
    ) as { id: string; sourceCount: number } | undefined;
    expect(groupTarget).toBeTruthy();
    expect(groupTarget!.sourceCount).toBe(55);
    const groupItems: string[] = [];
    let groupItemCursor: string | null = null;
    let groupItemPages = 0;
    do {
      const page = await f.request(
        'GET',
        `${attentionUrl}/groups/${groupTarget!.id}?revision=${revision}&limit=20` +
          (groupItemCursor ? `&cursor=${encodeURIComponent(groupItemCursor)}` : ''),
        undefined, f.ownerToken
      );
      expect(page.statusCode, page.body).toBe(200);
      groupItems.push(...(page.json().data.items as Array<{ id: string }>).map((item) => item.id));
      groupItemCursor = page.json().data.cursor as string | null;
      groupItemPages += 1;
    } while (groupItemCursor && groupItemPages < 10);
    expect(groupItemPages).toBe(3);
    expect(new Set(groupItems).size).toBe(55);
  });
}, 180_000);

it('S21 兼容检查点多实例单调/节拍共用、后台失败有界重试、权限变化只发空 ID 全量失效', async () => {
  await withCompatFixture(async (f) => {
    const epoch = (await f.currentEpoch()).dataEpoch;
    const emptyScope = {
      pending: [], pendingAnchors: [], ignored: [], ignoredAnchors: [], recent: [], recentAnchors: [],
      truncated: { pending: false, ignored: false, recent: false, recentItems: false },
    };
    const [permissionRow] = await f.db.query<{ generation: string; token_version: number }>(
      `SELECT p.generation::text AS generation, u.token_version
         FROM code_attention_permission_state p CROSS JOIN users u WHERE u.id = $1`, [f.ownerId]
    );
    const currentPermission = computePermissionGeneration(permissionRow!.generation, permissionRow!.token_version);
    const build = (revision: string, permissionGeneration = currentPermission): LegacySnapshotBuild => ({
      revision,
      quiet: false,
      counts: { unreadCount: 0, pendingCount: 0, ignoredPendingCount: 0 },
      dataEpoch: epoch,
      permissionGeneration,
      capturedAt: new Date().toISOString(),
      scope: { ...emptyScope },
    });
    const stamp = (revision: string) => ({
      committedAt: new Date().toISOString(), observedSourceVersion: revision,
    });
    const framesA: Array<Record<string, unknown>> = [];
    const framesB: Array<Record<string, unknown>> = [];
    const hub = (frames: Array<Record<string, unknown>>) => ({
      isDeliveryOpen: () => true,
      sendLegacyAttentionCheckpoint: (_userId: string, payload: Record<string, unknown>) => { frames.push(payload); },
    });
    const depsFor = (builder: () => Promise<LegacySnapshotBuild>): LegacyCompatibilityDeps => ({
      buildSnapshot: () => builder(),
      validateSnapshot: async () => true,
      readLiveList: async () => { throw new Error('not used'); },
      sessionAvailable: async () => true,
      readGroup: async () => { throw new Error('not used'); },
      sealListCursor: () => 'cursor',
    });
    const db2 = usesPostgres ? await createDbContext({ databaseUrl: f.databaseUrl }) : f.db;
    let aRevision = '5';
    let bRevision = '3';
    const serviceA = new CodeAttentionCompatibilityService(f.db, hub(framesA), depsFor(async () => build(aRevision)));
    const serviceB = new CodeAttentionCompatibilityService(db2, hub(framesB), depsFor(async () => build(bRevision)));
    serviceA.start(); serviceB.start();
    const drive = (service: CodeAttentionCompatibilityService) =>
      (service as unknown as { publishOwner: (ownerId: string) => Promise<void> }).publishOwner(f.ownerId);
    const resetBeat = async () => {
      await f.db.query(
        `UPDATE code_attention_legacy_checkpoints
            SET published_at = clock_timestamp() - INTERVAL '3 seconds',
                valid_until = clock_timestamp() + INTERVAL '1 second'
          WHERE owner_user_id = $1`, [f.ownerId]
      );
    };
    const revisionRow = async () => (await f.db.query<{ revision: string; snapshot: Record<string, unknown> }>(
      `SELECT revision::text AS revision, snapshot
         FROM code_attention_legacy_checkpoints
        WHERE owner_user_id = $1 AND data_epoch = $2::uuid`, [f.ownerId, epoch]
    ))[0];

    // 较新版本先发布，随后较晚完成的旧快照不能覆盖，也不能发出旧版本帧。
    serviceA.queueLegacyChange(f.ownerId, {
      revision: '5', affectedIds: ['a'], refetchAll: false, dataEpoch: epoch,
      permissionGeneration: currentPermission,
    }, stamp('5'));
    await resetBeat();
    await drive(serviceA);
    expect((await revisionRow())?.revision).toBe('5');
    expect(framesA).toHaveLength(1);
    serviceB.queueLegacyChange(f.ownerId, {
      revision: '3', affectedIds: ['b'], refetchAll: false, dataEpoch: epoch,
      permissionGeneration: currentPermission,
    }, stamp('3'));
    await resetBeat();
    await drive(serviceB);
    expect((await revisionRow())?.revision).toBe('5');
    expect(framesB).toHaveLength(0);

    // 节拍共用：另一实例刚发布后的下一拍之前不立即发送；过期后可继续发布更高版本。
    bRevision = '6';
    serviceB.queueLegacyChange(f.ownerId, {
      revision: '6', affectedIds: ['c'], refetchAll: false, dataEpoch: epoch,
      permissionGeneration: currentPermission,
    }, stamp('6'));
    await f.db.query(
      `UPDATE code_attention_legacy_checkpoints
          SET published_at = clock_timestamp(), valid_until = clock_timestamp() + INTERVAL '1 second'
        WHERE owner_user_id = $1`, [f.ownerId]
    );
    await drive(serviceB);
    expect(framesB).toHaveLength(0);
    expect((await revisionRow())?.revision).toBe('5');
    await resetBeat();
    await drive(serviceB);
    expect((await revisionRow())?.revision).toBe('6');
    expect(framesB).toHaveLength(1);

    // 权限代变化：形成帧时的旧权限代与当前快照不一致，只发空 ID 全量失效。
    aRevision = '7';
    serviceA.queueLegacyChange(f.ownerId, {
      revision: '7', affectedIds: ['secret-id'], refetchAll: false, dataEpoch: epoch, permissionGeneration: 'old',
    }, stamp('7'));
    await resetBeat();
    await drive(serviceA);
    expect(framesA.at(-1)).toMatchObject({ revision: '7', affectedIds: [], refetchAll: true });

    // 后台构建持续失败：进程存活、不发送任何帧、有界重试耗尽后检查点失效，下一次真实读取重建。
    let attempts = 0;
    const faultDb = usesPostgres ? await createDbContext({ databaseUrl: f.databaseUrl }) : f.db;
    const faultService = new CodeAttentionCompatibilityService(faultDb, hub([]), depsFor(async () => {
      attempts += 1;
      throw new Error('simulated checkpoint build failure');
    }));
    faultService.start();
    faultService.queueLegacyChange(f.ownerId, {
      revision: '9', affectedIds: ['x'], refetchAll: false, dataEpoch: epoch,
      permissionGeneration: currentPermission,
    }, stamp('9'));
    await resetBeat();
    await drive(faultService);
    await resetBeat();
    await drive(faultService);
    await resetBeat();
    await drive(faultService);
    expect(attempts).toBeGreaterThanOrEqual(3);
    const invalidated = await revisionRow();
    expect(invalidated?.revision).toBe('7');
    const [windowRow] = await f.db.query<{ stale: boolean }>(
      `SELECT valid_until <= clock_timestamp() AS stale FROM code_attention_legacy_checkpoints
        WHERE owner_user_id = $1 AND data_epoch = $2::uuid`, [f.ownerId, epoch]
    );
    expect(windowRow?.stale).toBe(true);
    // Hub 仍存活：旧端真实 HTTP 读取按权威事实重建并返回 200。
    const recovered = await f.request('GET', `${attentionUrl}?limit=10`, undefined, f.ownerToken);
    expect(recovered.statusCode, recovered.body).toBe(200);
    await faultService.close();

    // 实际交接门：旧端连接收到帧前复核当前权限代；不一致时零旧 ID 外发。
    const legacyWs = await f.connectWs();
    await f.markLegacy();
    const [permRow] = await f.db.query<{ generation: string; token_version: number }>(
      `SELECT p.generation::text AS generation, u.token_version
         FROM code_attention_permission_state p CROSS JOIN users u WHERE u.id = $1`, [f.ownerId]
    );
    const currentGatePermission = computePermissionGeneration(permRow!.generation, permRow!.token_version);
    f.bundle.clientHub.sendLegacyAttentionCheckpoint(f.ownerId, {
      revision: '11', affectedIds: ['stale-id'], refetchAll: false, dataEpoch: epoch,
      permissionGeneration: 'not-current',
    });
    await vi.waitFor(() => {
      expect(legacyWs.frames.some((frame) =>
        frame.type === 'code.attention.changed' && frame.payload?.revision === '11')).toBe(true);
    }, { timeout: 3000, interval: 20 });
    const staleFrame = legacyWs.frames.find((frame) =>
      frame.type === 'code.attention.changed' && frame.payload?.revision === '11')!;
    expect(staleFrame.payload?.affectedIds).toEqual([]);
    expect(staleFrame.payload?.refetchAll).toBe(true);
    f.bundle.clientHub.sendLegacyAttentionCheckpoint(f.ownerId, {
      revision: '12', affectedIds: ['current-id'], refetchAll: false, dataEpoch: epoch,
      permissionGeneration: currentGatePermission,
    });
    await vi.waitFor(() => {
      expect(legacyWs.frames.some((frame) =>
        frame.type === 'code.attention.changed' && frame.payload?.revision === '12')).toBe(true);
    }, { timeout: 3000, interval: 20 });
    const currentFrame = legacyWs.frames.find((frame) =>
      frame.type === 'code.attention.changed' && frame.payload?.revision === '12')!;
    expect(currentFrame.payload?.affectedIds).toEqual(['current-id']);
    await serviceA.close(); await serviceB.close();
    if (db2 !== f.db) await db2.close();
    if (faultDb !== f.db) await faultDb.close();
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
    // 请求自报旧/错误代不能换发当前代：旧代/跨代会话统一 401，不再返回可被当作重试信号的 409。
    expect(badEpoch.statusCode).toBe(401);
    expect(badEpoch.json().error.code).toBe('AUTH_REVOKED');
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
    expect(staleRefreshProtocol.statusCode).toBe(401);
    expect(staleRefreshProtocol.json().error.code).toBe('AUTH_REVOKED');

    // 未登记旧端的普通令牌同样按真实路由/签名代识别旧兼容写：旧代固定 409，不返回可自动刷新的 401。
    const staleWrite = await f.request('PATCH', `${attentionUrl}/events`, {
      action: 'ignore', ids: [approval.eventId],
    }, staleToken);
    expect(staleWrite.statusCode).toBe(409);
    expect(staleWrite.json().error.code).toBe(ATTENTION_COMPAT_ERRORS.DATA_EPOCH_STALE);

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
    const beforeLate = await f.db.query<{ count: number }>('SELECT COUNT(*)::int AS count FROM user_sessions');
    const lateOldRefresh = await f.request('POST', '/api/v1/auth/refresh', { refreshToken: f.ownerRefreshToken });
    expect(lateOldRefresh.statusCode).toBe(401);
    expect(lateOldRefresh.json().error.code).toBe('AUTH_REVOKED');
    const lateOldWrite = await f.request('PATCH', `${attentionUrl}/events`, {
      action: 'ignore', ids: [approval.eventId],
    }, staleToken);
    // 服务端固定 409 且不进入可自动续期的 401 分支：旧客户端不会因此清掉或重放新登录。
    expect(lateOldWrite.statusCode).toBe(409);
    expect(lateOldWrite.json().error.code).toBe(ATTENTION_COMPAT_ERRORS.DATA_EPOCH_STALE);
    const afterLate = await f.db.query<{ count: number }>('SELECT COUNT(*)::int AS count FROM user_sessions');
    expect(afterLate).toEqual(beforeLate);
    const newMeStill = await f.request('GET', '/api/v1/auth/me', undefined, newToken);
    expect(newMeStill.statusCode).toBe(200);
    expect(newMeStill.json().data.sid).toBe(newMe.json().data.sid);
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

    // 原意图服务端有界核验：错误绑定其他登录、超过约定次数、过期都失败，不能只凭请求自报标识签发。
    const secondLogin = await f.request('POST', '/api/v1/auth/login', {
      username: f.ownerUsername, password: f.ownerPassword,
    });
    expect(secondLogin.statusCode, secondLogin.body).toBe(200);
    const secondRefresh = secondLogin.json().data.refreshToken as string;
    const secondMe = await f.request('GET', '/api/v1/auth/me', undefined, secondLogin.json().data.accessToken);
    const secondSid = secondMe.json().data.sid as string;
    const sharedIntent = randomUUID();
    const bindIntent = async (refreshToken: string, sid: string, intentId: string) => f.request(
      'POST', '/api/v1/auth/refresh', {
        refreshToken, refreshProtocol: ATTENTION_REFRESH_PROTOCOL,
        sid, dataEpoch: epoch2, intentId,
      }
    );
    const firstIntentUse = await bindIntent(newRefresh, newSid, sharedIntent);
    expect(firstIntentUse.statusCode, firstIntentUse.body).toBe(200);
    const wrongSessionIntent = await bindIntent(secondRefresh, secondSid, sharedIntent);
    expect(wrongSessionIntent.statusCode).toBe(409);
    expect(wrongSessionIntent.json().error.code).toBe(ATTENTION_COMPAT_ERRORS.REFRESH_STALE);
    const secondIntentUse = await bindIntent(newRefresh, newSid, sharedIntent);
    expect(secondIntentUse.statusCode, secondIntentUse.body).toBe(200);
    const thirdIntentUse = await bindIntent(newRefresh, newSid, sharedIntent);
    expect(thirdIntentUse.statusCode, thirdIntentUse.body).toBe(200);
    const exhaustedIntent = await bindIntent(newRefresh, newSid, sharedIntent);
    expect(exhaustedIntent.statusCode).toBe(409);
    expect(exhaustedIntent.json().error.code).toBe(ATTENTION_COMPAT_ERRORS.REFRESH_STALE);
    // 过期原意图按约定失败：保留错误记录，不静默重绑成新意图。
    const expiredIntent = randomUUID();
    await f.db.query(
      `INSERT INTO code_attention_refresh_intents
         (intent_id, user_id, session_id, data_epoch, uses, first_used_at, expires_at)
       VALUES ($1, $2, $3, $4::uuid, 1, clock_timestamp() - INTERVAL '20 minutes',
               clock_timestamp() - INTERVAL '10 minutes')`,
      [expiredIntent, f.ownerId, newSid, epoch2]
    );
    const expiredIntentUse = await bindIntent(newRefresh, newSid, expiredIntent);
    expect(expiredIntentUse.statusCode).toBe(409);
    expect(expiredIntentUse.json().error.code).toBe(ATTENTION_COMPAT_ERRORS.REFRESH_STALE);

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
  const payload = { ...data, calibration: evidenceCalibration({ evidenceName: name }) };
  writeFileSync(path.join(dir, `${name}.json`), JSON.stringify(payload, null, 2), 'utf8');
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
      expect(lateOldWrite.statusCode).toBe(409);
      expect(lateOldWrite.json().error.code).toBe(ATTENTION_COMPAT_ERRORS.DATA_EPOCH_STALE);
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
      // 开始切换后回滚：旧登录的两种刷新协议都不能换到新代，即使请求自报新代。
      const oldNewProtoRollback = await f.request('POST', '/api/v1/auth/refresh', {
        refreshToken: f.ownerRefreshToken, refreshProtocol: ATTENTION_REFRESH_PROTOCOL,
        sid: f.ownerSid, dataEpoch: oldEpoch.dataEpoch, intentId: randomUUID(),
      });
      expect(oldNewProtoRollback.statusCode).toBe(401);
      expect(oldNewProtoRollback.json().error.code).toBe('AUTH_REVOKED');
      const oldNewProtoNewEpoch = await f.request('POST', '/api/v1/auth/refresh', {
        refreshToken: f.ownerRefreshToken, refreshProtocol: ATTENTION_REFRESH_PROTOCOL,
        sid: f.ownerSid, dataEpoch: newEpoch.dataEpoch, intentId: randomUUID(),
      });
      expect(oldNewProtoNewEpoch.statusCode).toBe(401);
      expect(oldNewProtoNewEpoch.json().error.code).toBe('AUTH_REVOKED');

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

it('S21 真实旧 Hook 跨节拍连续更新：事务到发布、最高版本合并、四路同版与呈现上限', async () => {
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
    const epochNow = await f.currentEpoch();

    // 真实旧 Hook：真实 React + jsdom 执行 apps/web 源文件，网络走真实回环 HTTP，帧走真实旧协议。
    const requireFromHere = createRequire(import.meta.url);
    const { JSDOM } = requireFromHere('jsdom') as {
      JSDOM: new (html: string, options?: Record<string, unknown>) => { window: any };
    };
    const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://127.0.0.1' });
    const globals = globalThis as unknown as Record<string, unknown>;
    const savedDescriptors: Record<string, PropertyDescriptor | undefined> = {};
    const setGlobal = (key: string, value: unknown) => {
      savedDescriptors[key] = Object.getOwnPropertyDescriptor(globalThis, key);
      Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
    };
    setGlobal('window', dom.window);
    setGlobal('document', dom.window.document);
    setGlobal('navigator', dom.window.navigator);
    setGlobal('HTMLElement', dom.window.HTMLElement);
    setGlobal('Node', dom.window.Node);
    setGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    try {
      const rtl = await import('@testing-library/react');
      const React = await import('react');
      const useLegacyHook = await loadLegacyAttentionHook();
      const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

      type RowState = { id: string; kind?: string; readAt?: string | null; ignoredAt?: string | null };
      type RowSnapshot = {
        pending: RowState[];
        recent: Array<{ id: string; items: RowState[] }>;
        ignored: RowState[];
      };
      type ApiCallSample = {
        kind: 'counts' | 'list';
        view?: string;
        startedAt: number;
        fetchStartedAt: number | null;
        endedAt: number | null;
        durationMs: number | null;
        barrierWaitMs: number;
        revision: string | null;
        counts: Record<string, number> | null;
        rows: RowSnapshot | null;
      };
      type RefreshCycle = {
        id: number;
        startedAt: number;
        endedAt: number | null;
        durationMs: number | null;
        barrierWaitMs: number;
        effectiveFetchDurationMs: number | null;
        calls: ApiCallSample[];
        triggerFrameRevision: string | null;
        triggerFrameReceivedAt: number | null;
        mergeDelayMs: number | null;
        sameRevision: boolean | null;
        revision: string | null;
        counts: Record<string, number> | null;
        rows: RowSnapshot | null;
        pauseStartedAt: number | null;
        pauseReleasedAt: number | null;
        adoptedAt: number | null;
        presentationMs: number | null;
        countsConsistent: boolean | null;
        rowsConsistent: boolean | null;
        discardedReason: string | null;
      };
      type RenderSample = {
        at: number;
        summaryRevision: string | null;
        summaryCounts: Record<string, number> | null;
        pageRevisions: Record<string, string | null> | null;
        pageCounts: Record<string, Record<string, number> | null> | null;
        rows: RowSnapshot | null;
      };
      const normalizeItem = (item: any): RowState => ({
        id: String(item.id), kind: item.kind, readAt: item.readAt ?? null, ignoredAt: item.ignoredAt ?? null,
      });
      const rowsFromView = (view: string, data: any): RowSnapshot => ({
        pending: view === 'pending' ? (data.pending ?? []).map(normalizeItem) : [],
        recent: view === 'recent'
          ? (data.recent ?? []).map((group: any) => ({
            id: String(group.id), items: (group.items ?? []).map(normalizeItem),
          }))
          : [],
        ignored: view === 'ignored' ? (data.ignored ?? []).map(normalizeItem) : [],
      });
      const rowsFromSnapshot = (snapshot: any): RowSnapshot | null => {
        if (!snapshot?.pages) return null;
        const pending = snapshot.pages.pending ?? {};
        const recent = snapshot.pages.recent ?? {};
        const ignored = snapshot.pages.ignored ?? {};
        return {
          pending: (pending.pending ?? []).map(normalizeItem),
          recent: (recent.recent ?? []).map((group: any) => ({
            id: String(group.id), items: (group.items ?? []).map(normalizeItem),
          })),
          ignored: (ignored.ignored ?? []).map(normalizeItem),
        };
      };

      const listeners = new Set<(event: unknown) => void>();
      const apiCalls = { counts: 0, lists: 0 };
      const cycles: RefreshCycle[] = [];
      const renders: RenderSample[] = [];
      const legacyReceived: Array<{
        revision: string; receivedAt: number; publishToReceiveMs?: number | null;
        publishedAt?: string | null; checkpointCommittedAt?: string | null;
        checkpointObservedSourceVersion?: string | null;
      }> = [];
      const publishLookups: Array<Promise<void>> = [];
      let lastLegacyFrame: { revision: string; receivedAt: number } | null = null;
      let activeCycle: RefreshCycle | null = null;
      let cycleSeq = 0;
      let pauseGate = {
        entered: Promise.resolve(),
        enteredResolve: () => {},
        gate: Promise.resolve(),
        release: () => {},
      };
      const makePauseGate = () => {
        let enteredResolve!: () => void;
        const entered = new Promise<void>((resolve) => { enteredResolve = resolve; });
        let releaseResolve!: () => void;
        const gate = new Promise<void>((resolve) => { releaseResolve = resolve; });
        return { entered, enteredResolve, gate, release: () => { releaseResolve(); } };
      };
      let armPauseOnNextFrame = false;
      let pauseNextCycle = false;
      let pauseUsed = false;
      let pausedCycleId: number | null = null;
      let injectedDelayMs = 0;
      let wrongVersionCalls = 0;

      const finalizeCycle = (cycle: RefreshCycle) => {
        if (cycle.calls.length < 4 || cycle.calls.some((call) => call.endedAt === null)) return;
        cycle.endedAt = Math.max(...cycle.calls.map((call) => call.endedAt!));
        cycle.durationMs = cycle.endedAt - cycle.startedAt;
        cycle.barrierWaitMs = cycle.pauseStartedAt !== null && cycle.pauseReleasedAt !== null
          ? Math.max(0, cycle.pauseReleasedAt - cycle.pauseStartedAt) : 0;
        cycle.effectiveFetchDurationMs = Math.max(0, cycle.durationMs - cycle.barrierWaitMs);
        const countsCall = cycle.calls.find((call) => call.kind === 'counts');
        const listCalls = cycle.calls.filter((call) => call.kind === 'list');
        const revisions = [countsCall?.revision, ...listCalls.map((call) => call.revision)]
          .filter((value): value is string => Boolean(value));
        cycle.revision = countsCall?.revision ?? null;
        cycle.sameRevision = revisions.length === 4 && revisions.every((value) => value === revisions[0]);
        cycle.counts = countsCall?.counts ?? null;
        cycle.rows = {
          pending: listCalls.find((call) => call.view === 'pending')?.rows?.pending ?? [],
          recent: listCalls.find((call) => call.view === 'recent')?.rows?.recent ?? [],
          ignored: listCalls.find((call) => call.view === 'ignored')?.rows?.ignored ?? [],
        };
      };
      const beginCycle = (): RefreshCycle => {
        const startedAt = Date.now();
        const cycle: RefreshCycle = {
          id: ++cycleSeq,
          startedAt,
          endedAt: null,
          durationMs: null,
          barrierWaitMs: 0,
          effectiveFetchDurationMs: null,
          calls: [],
          triggerFrameRevision: lastLegacyFrame?.revision ?? null,
          triggerFrameReceivedAt: lastLegacyFrame?.receivedAt ?? null,
          mergeDelayMs: lastLegacyFrame ? startedAt - lastLegacyFrame.receivedAt : null,
          sameRevision: null,
          revision: null,
          counts: null,
          rows: null,
          pauseStartedAt: null,
          pauseReleasedAt: null,
          adoptedAt: null,
          presentationMs: null,
          countsConsistent: null,
          rowsConsistent: null,
          discardedReason: null,
        };
        cycles.push(cycle);
        activeCycle = cycle;
        if (pauseNextCycle && !pauseUsed) {
          pauseUsed = true;
          pauseNextCycle = false;
          pausedCycleId = cycle.id;
          pauseGate.enteredResolve();
        }
        return cycle;
      };
      const callApi = async (
        cycle: RefreshCycle,
        kind: 'counts' | 'list',
        view: string | undefined,
        fetchData: () => Promise<any>
      ): Promise<any> => {
        const call: ApiCallSample = {
          kind,
          ...(view ? { view } : {}),
          startedAt: Date.now(),
          fetchStartedAt: null,
          endedAt: null,
          durationMs: null,
          barrierWaitMs: 0,
          revision: null,
          counts: null,
          rows: null,
        };
        cycle.calls.push(call);
        if (cycle.id === pausedCycleId) {
          if (cycle.pauseStartedAt === null) cycle.pauseStartedAt = Date.now();
          const waitStartedAt = Date.now();
          await pauseGate.gate;
          if (cycle.pauseReleasedAt === null) cycle.pauseReleasedAt = Date.now();
          call.barrierWaitMs = Date.now() - waitStartedAt;
        }
        call.fetchStartedAt = Date.now();
        if (injectedDelayMs > 0) await sleep(injectedDelayMs);
        const data = await fetchData();
        if (kind === 'list' && wrongVersionCalls > 0) {
          wrongVersionCalls -= 1;
          data.revision = String(BigInt(data.revision) + 1n);
        }
        call.endedAt = Date.now();
        call.durationMs = call.endedAt - call.startedAt;
        call.revision = data.revision ? String(data.revision) : null;
        call.counts = data.counts ?? null;
        call.rows = kind === 'list' ? rowsFromView(view ?? '', data) : null;
        finalizeCycle(cycle);
        return data;
      };
      const httpGet = async (path: string) => {
        const response = await fetch(`${f.baseUrl}${path}`, {
          headers: { authorization: `Bearer ${f.ownerToken}` },
        });
        expect(response.status).toBe(200);
        return (await response.json() as { data: any }).data;
      };
      const api = {
        captureRequestIdentity: () => ({ generation: 1, token: f.ownerToken, baseUrl: f.baseUrl }),
        isRequestIdentityCurrent: () => true,
        getCodeAttentionCounts: async () => {
          apiCalls.counts += 1;
          const cycle = beginCycle();
          return callApi(cycle, 'counts', undefined, () => httpGet('/api/v1/code/attention/counts'));
        },
        listCodeAttention: async (query: { view: string; sessionId?: string; limit?: number; cursor?: string }) => {
          apiCalls.lists += 1;
          const cycle = activeCycle ?? beginCycle();
          const params = new URLSearchParams({ view: query.view });
          if (query.sessionId) params.set('sessionId', query.sessionId);
          if (query.limit) params.set('limit', String(query.limit));
          if (query.cursor) params.set('cursor', query.cursor);
          return callApi(cycle, 'list', query.view, () => httpGet(`/api/v1/code/attention?${params.toString()}`));
        },
        getCodeAttentionGroup: async () => { throw new Error('group read not expected in this sample'); },
        patchCodeAttentionEvents: async () => { throw new Error('write not expected in this sample'); },
        patchCodeAttentionPreferences: async () => { throw new Error('preference write not expected in this sample'); },
      };
      legacyWs.ws.on('message', (raw) => {
        let parsed: { type?: string; payload?: any };
        try { parsed = JSON.parse(raw.toString()) as { type?: string; payload?: any }; } catch { return; }
        if (parsed.type === 'code.attention.changed') {
          const revision = String(parsed.payload?.revision ?? '');
          const receivedAt = Date.now();
          const record = {
            revision, receivedAt,
          } as {
            revision: string; receivedAt: number; publishToReceiveMs?: number | null;
            publishedAt?: string | null; checkpointCommittedAt?: string | null;
            checkpointObservedSourceVersion?: string | null;
          };
          legacyReceived.push(record);
          lastLegacyFrame = { revision, receivedAt };
          if (armPauseOnNextFrame) {
            armPauseOnNextFrame = false;
            pauseNextCycle = true;
          }
          publishLookups.push(f.db.query<{
            published_at: string; committed_at: string | null; observed_source_version: string | null;
          }>(
            `SELECT to_char(published_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS published_at,
                    snapshot->>'committedAt' AS committed_at,
                    snapshot->>'observedSourceVersion' AS observed_source_version
               FROM code_attention_legacy_checkpoints
              WHERE owner_user_id = $1 AND data_epoch = $2::uuid`, [f.ownerId, epochNow.dataEpoch]
          ).then((rows) => {
            const row = rows[0];
            record.publishedAt = row?.published_at ?? null;
            record.publishToReceiveMs = row?.published_at ? receivedAt - Date.parse(row.published_at) : null;
            record.checkpointCommittedAt = row?.committed_at ?? null;
            record.checkpointObservedSourceVersion = row?.observed_source_version ?? null;
          }).catch(() => {
            record.publishToReceiveMs = null;
            record.publishedAt = null;
            record.checkpointCommittedAt = null;
            record.checkpointObservedSourceVersion = null;
          }));
        }
        for (const listener of listeners) listener(parsed);
      });
      for (const listener of listeners) listener({ type: 'ws.connected', payload: {} });
      const subscribeWs = (listener: (event: unknown) => void) => {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      };
      const subscribeWsState = () => () => {};
      const onDenied = () => {};
      const onSessionUnavailable = () => {};
      let hookValue: any = null;
      function LegacyHookHost() {
        const value = useLegacyHook({
          api, ownerId: f.ownerId, authGeneration: 1, open: true,
          subscribeWs, subscribeWsState, onDenied, onSessionUnavailable,
        }) as any;
        hookValue = value;
        const pages = value.pages;
        renders.push({
          at: Date.now(),
          summaryRevision: value.summary?.revision ? String(value.summary.revision) : null,
          summaryCounts: value.summary?.counts ?? null,
          pageRevisions: pages ? {
            pending: pages.pending?.revision ? String(pages.pending.revision) : null,
            recent: pages.recent?.revision ? String(pages.recent.revision) : null,
            ignored: pages.ignored?.revision ? String(pages.ignored.revision) : null,
          } : null,
          pageCounts: pages ? {
            pending: pages.pending?.counts ?? null,
            recent: pages.recent?.counts ?? null,
            ignored: pages.ignored?.counts ?? null,
          } : null,
          rows: rowsFromSnapshot(value),
        });
        return null;
      }
      const root = rtl.render(React.createElement(LegacyHookHost));
      await rtl.waitFor(() => {
        expect(hookValue?.pages?.pending?.revision).toBeTruthy();
      }, { timeout: 5000, interval: 20 });

      const writes: Array<{
        label: string; revision: string; startedAt: number; respondedAt: number;
      }> = [];
      const performWrite = async (label: string, url: string, body: object) => {
        const startedAt = Date.now();
        const res = await f.request('PATCH', url, body, f.ownerToken);
        expect(res.statusCode, res.body).toBe(200);
        const respondedAt = Date.now();
        const entry = { label, revision: res.json().data.revision as string, startedAt, respondedAt };
        writes.push(entry);
        return entry;
      };
      const waitForLegacyRevision = async (revision: string, timeoutMs: number) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          if (legacyReceived.some((frame) => BigInt(frame.revision) >= BigInt(revision))) return;
          await sleep(10);
        }
        throw new Error(`legacy frame not received for revision ${revision}`);
      };
      let overlap: Record<string, unknown> | null = null;
      for (let index = 0; index < 6; index += 1) {
        if (index === 2) {
          // 在途重叠屏障：先等下一旧帧触发的读取进入并暂停，再在其在途期间真实提交下一写。
          pauseGate = makePauseGate();
          pauseNextCycle = false;
          pauseUsed = false;
          pausedCycleId = null;
          armPauseOnNextFrame = true;
          await Promise.race([
            pauseGate.entered,
            new Promise<never>((_, reject) => setTimeout(
              () => reject(new Error('旧 Hook 在途读取屏障未进入')), 8000
            )),
          ]);
          const pausedId = pausedCycleId!;
          const during = await performWrite('during-read', `${attentionUrl}/preferences`, {
            quiet: index % 2 === 0,
          });
          const writeCommittedAt = during.respondedAt;
          await waitForLegacyRevision(during.revision, 8000);
          await vi.waitFor(() => {
            expect(cycles.some((cycle) => cycle.id > pausedId && cycle.endedAt !== null)).toBe(true);
          }, { timeout: 5000, interval: 20 });
          const nextCycle = cycles.find((cycle) => cycle.id > pausedId && cycle.endedAt !== null)!;
          const pausedCycle = cycles.find((cycle) => cycle.id === pausedId)!;
          expect(pausedCycle.endedAt).toBeNull();
          expect(nextCycle.startedAt).toBeLessThan(pausedCycle.startedAt + 100000);
          const framesDuringPause = legacyReceived.filter((frame) => frame.receivedAt >= pausedCycle.startedAt);
          expect(framesDuringPause.length).toBeGreaterThanOrEqual(1);
          expect(legacyReceived.length).toBeGreaterThanOrEqual(2);
          expect(pausedCycle.triggerFrameRevision).toBeTruthy();
          expect(framesDuringPause.some((frame) => frame.revision === during.revision
            || BigInt(frame.revision) >= BigInt(during.revision))).toBe(true);
          pauseGate.release();
          await vi.waitFor(() => {
            expect(cycles.find((cycle) => cycle.id === pausedId)?.endedAt).toBeTruthy();
          }, { timeout: 5000, interval: 20 });
          overlap = {
            pausedCycleId: pausedId,
            pausedCycleStartedAt: pausedCycle.startedAt,
            pausedCycleTriggerFrameRevision: pausedCycle.triggerFrameRevision,
            pausedCycleTriggerFrameReceivedAt: pausedCycle.triggerFrameReceivedAt,
            nextCycleId: nextCycle.id,
            nextCycleStartedAt: nextCycle.startedAt,
            nextCycleEndedAt: nextCycle.endedAt,
            writeDuringReadRevision: during.revision,
            writeDuringReadCommittedAt: writeCommittedAt,
            pausedCycleEndedAt: pausedCycle.endedAt,
            legacyFramesSeenDuringPause: framesDuringPause.map((frame) => ({
              revision: frame.revision, receivedAt: frame.receivedAt,
            })),
            legacyCheckpointFramesSpanned: legacyReceived.length,
            overlapProven: pausedCycle.startedAt < writeCommittedAt
              && writeCommittedAt < pausedCycle.endedAt!
              && nextCycle.startedAt < pausedCycle.endedAt!,
          };
          expect(pausedCycle.startedAt).toBeLessThan(writeCommittedAt);
          expect(writeCommittedAt).toBeLessThan(pausedCycle.endedAt!);
          expect(nextCycle.startedAt).toBeLessThan(pausedCycle.endedAt!);
          await performWrite('events', `${attentionUrl}/events`, {
            action: index % 2 === 0 ? 'ignore' : 'unignore', ids: [approval.eventId],
          });
          await sleep(420);
          continue;
        }
        await performWrite('preferences', `${attentionUrl}/preferences`, { quiet: index % 2 === 0 });
        await performWrite('events', `${attentionUrl}/events`, {
          action: index % 2 === 0 ? 'ignore' : 'unignore', ids: [approval.eventId],
        });
        await sleep(420);
      }
      const finalRevision = writes[writes.length - 1]!.revision;
      const legacyChanged = () => legacyWs.frames.filter((frame) => frame.type === 'code.attention.changed');

      await vi.waitFor(() => {
        expect(legacyChanged().length).toBeGreaterThanOrEqual(2);
      }, { timeout: 8000, interval: 50 });
      // 旧端检查点可由固定节拍发布（WS 帧）或窗口到期后的真实旧端 GET 重建；最终版本以 DB 检查点与旧 Hook 实际呈现核对。
      await vi.waitFor(async () => {
        const [row] = await f.db.query<{ revision: string }>(
          `SELECT revision::text AS revision FROM code_attention_legacy_checkpoints
            WHERE owner_user_id = $1 AND data_epoch = $2::uuid`, [f.ownerId, epochNow.dataEpoch]
        );
        expect(row?.revision).toBeTruthy();
        expect(BigInt(row!.revision)).toBeGreaterThanOrEqual(BigInt(finalRevision));
      }, { timeout: 12000, interval: 50 });
      const legacyFrames = legacyChanged();
      const spacings = legacyFrames.slice(1).map((frame, index) =>
        frame.receivedAt - legacyFrames[index]!.receivedAt);
      for (const spacing of spacings) {
        expect(spacing).toBeGreaterThanOrEqual(ATTENTION_LEGACY_CHECKPOINT_INTERVAL_MS - 150);
      }
      await Promise.allSettled(publishLookups);

      // 当前协议：从请求开始（早于真实提交）计到实际 WS 收到的上界仍不超过 800ms。
      const currentPublication = writes.map((write) => {
        const frame = currentWs.frames.find((item) =>
          item.type === 'code.attention.changed' && item.payload?.revision === write.revision);
        expect(frame, `missing current frame ${write.revision}`).toBeDefined();
        return frame!.receivedAt - write.startedAt;
      });
      expect(Math.max(...currentPublication)).toBeLessThanOrEqual(800);

      // 真实旧 Hook 收到合并帧后自取四路；最终呈现版本与两计数来自同一版，且不早于最终写入。
      await rtl.waitFor(() => {
        expect(hookValue?.pages).toBeTruthy();
        expect(BigInt(hookValue.summary!.revision)).toBeGreaterThanOrEqual(BigInt(finalRevision));
        expect(hookValue.pages!.pending!.revision).toBe(hookValue.summary!.revision);
        expect(hookValue.pages!.recent!.revision).toBe(hookValue.summary!.revision);
        expect(hookValue.pages!.ignored!.revision).toBe(hookValue.summary!.revision);
      }, { timeout: 10000, interval: 50 });
      const rendered = hookValue as {
        summary: { revision: string; counts: Record<string, number> };
        pages: Record<string, { revision: string; counts: Record<string, number> }>;
      };
      expect(rendered.pages.pending!.counts).toEqual(rendered.summary.counts);
      expect(rendered.pages.recent!.counts).toEqual(rendered.summary.counts);
      expect(rendered.pages.ignored!.counts).toEqual(rendered.summary.counts);
      // 真实 Hook 确实发起过多轮四路请求，而不是手写一次 GET。
      expect(apiCalls.counts).toBeGreaterThanOrEqual(2);
      expect(apiCalls.lists).toBeGreaterThanOrEqual(6);
      for (const frame of legacyFrames) {
        expect(frame.payload?.dataEpoch).toBe(epochNow.dataEpoch);
        expect(legacyParserProof(frame)).not.toBeNull();
      }

      const attributeAdoptions = () => {
        const sortedRenders = [...renders].sort((left, right) => left.at - right.at);
        const endedCycles = cycles.filter((cycle) => cycle.endedAt !== null);
        for (const render of sortedRenders) {
          if (!render.summaryRevision || !render.pageRevisions) continue;
          const allPagesSame = Object.values(render.pageRevisions).every((value) => value === render.summaryRevision);
          if (!allPagesSame) continue;
          const candidates = endedCycles
            .filter((cycle) => cycle.adoptedAt === null && cycle.endedAt! <= render.at
              && cycle.revision === render.summaryRevision && cycle.sameRevision)
            .sort((left, right) => right.endedAt! - left.endedAt!);
          const target = candidates[0];
          if (!target) continue;
          target.adoptedAt = render.at;
          target.presentationMs = render.at - target.endedAt!;
          target.countsConsistent = Boolean(target.counts
            && JSON.stringify(render.summaryCounts) === JSON.stringify(target.counts)
            && render.pageCounts
            && Object.values(render.pageCounts).every((counts) => JSON.stringify(counts) === JSON.stringify(target.counts)));
          target.rowsConsistent = Boolean(target.rows
            && JSON.stringify(render.rows) === JSON.stringify(target.rows));
        }
        const adopted = endedCycles.filter((cycle) => cycle.adoptedAt !== null);
        for (const cycle of endedCycles) {
          if (cycle.adoptedAt !== null) continue;
          const superseded = adopted.some((later) => later.id > cycle.id
            && later.revision && cycle.revision && BigInt(later.revision) >= BigInt(cycle.revision));
          cycle.discardedReason = superseded ? 'superseded-by-newer-round' : 'not-adopted';
        }
      };
      attributeAdoptions();

      const collectContinuousViolations = (input: {
        writes: Array<{ revision: string; startedAt: number }>;
        currentFrames: Frame[];
        legacyFrames: Array<{ revision: string; receivedAt: number; publishToReceiveMs?: number | null }>;
        cycles: RefreshCycle[];
        requireOverlap: boolean;
      }): string[] => {
        const violations: string[] = [];
        for (const write of input.writes) {
          const frame = input.currentFrames.find((item) =>
            item.type === 'code.attention.changed' && item.payload?.revision === write.revision);
          if (!frame) { violations.push(`current-frame-missing:${write.revision}`); continue; }
          const latency = frame.receivedAt - write.startedAt;
          if (latency > 800) violations.push(`current-publish-budget:${write.revision}:${latency}`);
        }
        for (const frame of input.legacyFrames) {
          if (frame.publishToReceiveMs != null && frame.publishToReceiveMs > 250) {
            violations.push(`legacy-publish-to-receive:${frame.revision}:${frame.publishToReceiveMs}`);
          }
        }
        for (const cycle of input.cycles) {
          if (cycle.triggerFrameReceivedAt !== null && cycle.mergeDelayMs !== null && cycle.mergeDelayMs > 250) {
            violations.push(`frontend-merge-budget:${cycle.id}:${cycle.mergeDelayMs}`);
          }
          if (cycle.effectiveFetchDurationMs !== null && cycle.effectiveFetchDurationMs > 1_400) {
            violations.push(`fetch-round-budget:${cycle.id}:${cycle.effectiveFetchDurationMs}`);
          }
          if (cycle.effectiveFetchDurationMs !== null && cycle.effectiveFetchDurationMs > 800) {
            violations.push(`legacy-four-get-budget:${cycle.id}:${cycle.effectiveFetchDurationMs}`);
          }
          if (cycle.sameRevision === false) violations.push(`mixed-version-response:${cycle.id}`);
          if (cycle.adoptedAt !== null && cycle.presentationMs !== null && cycle.presentationMs > 500) {
            violations.push(`final-presentation-budget:${cycle.id}:${cycle.presentationMs}`);
          }
          if (cycle.adoptedAt !== null) {
            if (cycle.countsConsistent === false) violations.push(`counts-mismatch:${cycle.id}`);
            if (cycle.rowsConsistent === false) violations.push(`rows-mismatch:${cycle.id}`);
          }
          if (cycle.endedAt !== null && cycle.adoptedAt === null && cycle.discardedReason === 'not-adopted') {
            violations.push(`unaccounted-cycle:${cycle.id}`);
          }
        }
        if (input.requireOverlap) {
          const overlapping = input.cycles.some((left) => input.cycles.some((right) =>
            right.id > left.id && left.endedAt !== null && right.startedAt < left.endedAt
            && left.startedAt < right.startedAt));
          if (!overlapping) violations.push('missing-inflight-overlap');
        }
        if (!input.cycles.some((cycle) => cycle.adoptedAt !== null)) {
          violations.push('missing-adopted-presentation');
        }
        return violations;
      };
      const positiveViolations = collectContinuousViolations({
        writes,
        currentFrames: currentWs.frames,
        legacyFrames: legacyReceived,
        cycles,
        requireOverlap: true,
      });
      expect(positiveViolations, JSON.stringify(positiveViolations)).toEqual([]);
      expect(cycles.some((cycle) => cycle.adoptedAt !== null && cycle.presentationMs !== null
        && cycle.presentationMs <= 500)).toBe(true);
      expect(cycles.every((cycle) => cycle.effectiveFetchDurationMs === null
        || cycle.effectiveFetchDurationMs <= 800)).toBe(true);
      expect(cycles.every((cycle) => cycle.mergeDelayMs === null || cycle.mergeDelayMs <= 250)).toBe(true);
      expect(legacyReceived.every((frame) => frame.publishToReceiveMs == null || frame.publishToReceiveMs <= 250)).toBe(true);

      const serializeCycle = (cycle: RefreshCycle) => ({
        id: cycle.id,
        startedAt: cycle.startedAt,
        endedAt: cycle.endedAt,
        durationMs: cycle.durationMs,
        barrierWaitMs: cycle.barrierWaitMs,
        effectiveFetchDurationMs: cycle.effectiveFetchDurationMs,
        triggerFrameRevision: cycle.triggerFrameRevision,
        triggerFrameReceivedAt: cycle.triggerFrameReceivedAt,
        mergeDelayMs: cycle.mergeDelayMs,
        sameRevision: cycle.sameRevision,
        revision: cycle.revision,
        counts: cycle.counts,
        rows: cycle.rows,
        adoptedAt: cycle.adoptedAt,
        presentationMs: cycle.presentationMs,
        countsConsistent: cycle.countsConsistent,
        rowsConsistent: cycle.rowsConsistent,
        discardedReason: cycle.discardedReason,
        calls: cycle.calls.map((call) => ({
          kind: call.kind, view: call.view, startedAt: call.startedAt,
          fetchStartedAt: call.fetchStartedAt, endedAt: call.endedAt,
          durationMs: call.durationMs, barrierWaitMs: call.barrierWaitMs,
          revision: call.revision, counts: call.counts,
          rows: call.rows,
        })),
      });
      const clockCalibration = await measureDbNodeClockCalibration(f.db);
      recordEvidence('continuous-hook', {
        initialRevision: initial.json().data.revision,
        finalRevision,
        clockCalibration,
        writes: writes.map((write) => {
          const currentFrame = currentWs.frames.find((frame) =>
            frame.type === 'code.attention.changed' && frame.payload?.revision === write.revision);
          const coveringLegacy = legacyReceived.find((frame) => BigInt(frame.revision) >= BigInt(write.revision)) ?? null;
          return {
            ...write,
            currentFrameReceivedAt: currentFrame?.receivedAt ?? null,
            currentPublicationMs: currentFrame ? currentFrame.receivedAt - write.startedAt : null,
            legacyCheckpointCovering: coveringLegacy ? {
              revision: coveringLegacy.revision,
              receivedAt: coveringLegacy.receivedAt,
              publishedAt: coveringLegacy.publishedAt ?? null,
              publishToReceiveMs: coveringLegacy.publishToReceiveMs ?? null,
              committedAt: coveringLegacy.checkpointCommittedAt ?? null,
              observedSourceVersion: coveringLegacy.checkpointObservedSourceVersion ?? null,
            } : null,
          };
        }),
        currentMaxFromRequestStartMs: Math.max(...currentPublication),
        legacyFrames: legacyReceived,
        legacyFrameSpacingsMs: spacings,
        overlap,
        cycles: cycles.map(serializeCycle),
        hookRenderedRevision: rendered.summary.revision,
        hookCounts: rendered.summary.counts,
        hookApiCalls: apiCalls,
        budgetViolations: positiveViolations,
        budgetThresholdsMs: {
          frontendMerge: 250, publishIncludingOutboxAndWs: 800, legacyPublishToReceive: 250,
          legacyFourGet: 800, fetchRound: 1_400, finalPresentation: 500,
          clockUncertaintyReserve: 650, legacyCheckpointInterval: ATTENTION_LEGACY_CHECKPOINT_INTERVAL_MS,
        },
        clock: 'Date.now() shared process clock; DB clock_timestamp offset calibrated in clockCalibration; 650ms is contract error reserve not stacked per sub-budget',
        renderCount: renders.length,
      });

      // 负例一：故意迟到（注入 900ms 服务延迟）必须被同一取数/呈现预算断言识别。
      const lateCycleStartIndex = cycles.length;
      injectedDelayMs = 900;
      await performWrite('negative-late', `${attentionUrl}/preferences`, { quiet: true });
      await vi.waitFor(() => {
        expect(cycles.slice(lateCycleStartIndex).some((cycle) => cycle.endedAt !== null
          && (cycle.effectiveFetchDurationMs ?? 0) > 800)).toBe(true);
      }, { timeout: 12000, interval: 50 });
      injectedDelayMs = 0;
      attributeAdoptions();
      const lateCycles = cycles.slice(lateCycleStartIndex);
      const lateViolations = collectContinuousViolations({
        writes: writes.filter((write) => write.label === 'negative-late'),
        currentFrames: currentWs.frames,
        legacyFrames: legacyReceived,
        cycles: lateCycles,
        requireOverlap: false,
      });
      expect(lateViolations.some((violation) => violation.startsWith('legacy-four-get-budget:')
        || violation.startsWith('fetch-round-budget:'))).toBe(true);
      recordEvidence('continuous-hook-negative-late', {
        injectedDelayMs: 900,
        lateCycles: lateCycles.map(serializeCycle),
        violations: lateViolations,
        detected: true,
      });

      // 负例二：故意错版（两轮重试各返回一次错版本）必须被同版断言识别，且界面从不采用混版快照。
      const wrongCycleStartIndex = cycles.length;
      wrongVersionCalls = 2;
      await performWrite('negative-wrong-version', `${attentionUrl}/preferences`, { quiet: false });
      await vi.waitFor(() => {
        expect(cycles.slice(wrongCycleStartIndex).some((cycle) => cycle.endedAt !== null
          && cycle.sameRevision === false)).toBe(true);
      }, { timeout: 12000, interval: 50 });
      wrongVersionCalls = 0;
      attributeAdoptions();
      const wrongCycles = cycles.slice(wrongCycleStartIndex);
      const wrongViolations = collectContinuousViolations({
        writes: writes.filter((write) => write.label === 'negative-wrong-version'),
        currentFrames: currentWs.frames,
        legacyFrames: legacyReceived,
        cycles: wrongCycles,
        requireOverlap: false,
      });
      expect(wrongViolations.some((violation) => violation.startsWith('mixed-version-response:'))).toBe(true);
      for (const render of renders) {
        if (!render.summaryRevision || !render.pageRevisions) continue;
        expect(Object.values(render.pageRevisions).every((value) => value === render.summaryRevision)).toBe(true);
      }
      recordEvidence('continuous-hook-negative-wrong-version', {
        injectedWrongVersionCalls: 2,
        wrongCycles: wrongCycles.map(serializeCycle),
        violations: wrongViolations,
        detected: true,
        mixedVersionEverRendered: false,
      });

      await rtl.act(async () => { root.unmount(); });
    } finally {
      for (const [key, descriptor] of Object.entries(savedDescriptors)) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else delete globals[key];
      }
    }
  });
}, 240_000);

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
        expect(lateOldWrite.statusCode).toBe(409);
        expect(lateOldWrite.json().error.code).toBe(ATTENTION_COMPAT_ERRORS.DATA_EPOCH_STALE);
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
      // 隔离 Windows 主机重放约 514 条迁移 SQL 可能超过 4s；放宽本用例时限只为保留排空断言，
      // 不改变生产恢复默认 10 分钟预算或任何成功/失败判定。
      }, { restoreBudgetMs: 30_000 });
    } finally {
      await storage.close();
    }
  },
  300_000
);

it.runIf(usesPostgres)(
  'S21 真实 ClientHub 权限代两序屏障：撤权先提交只发空 ID 全量失效，未决撤权阻塞交接并失败补偿',
  async () => {
    // 序 (a)：真实事件形成并入 ClientHub 发送队列后，撤权先提交，再交接。
    await withCompatFixture(async (f) => {
      const { projectId, sessionId } = await f.seedSession();
      const approval = await f.seedApproval(sessionId, '90 seconds');
      const legacyWs = await f.connectWs();
      const currentWs = await f.connectWs(f.ownerToken, { attentionProtocol: true });
      // 家人、失权连接与无 sid 旧令牌连接：真实发送链必须保持零相关帧。
      const invite = await f.request('POST', '/api/v1/family/invites', { maxUses: 5 }, f.ownerToken);
      expect(invite.statusCode, invite.body).toBe(201);
      const joined = await f.request('POST', '/api/v1/auth/join-invite', {
        username: `compat_f_${randomUUID().slice(0, 8)}`, displayName: 'Family',
        password: `Test-Fam-${randomUUID()}`, inviteCode: invite.json().data.code,
      });
      expect(joined.statusCode, joined.body).toBe(201);
      const familyWs = await f.connectWs(joined.json().data.accessToken as string);
      const loginB = await f.request('POST', '/api/v1/auth/login', {
        username: f.ownerUsername, password: f.ownerPassword,
      });
      expect(loginB.statusCode, loginB.body).toBe(200);
      const tokenB = loginB.json().data.accessToken as string;
      const meB = await f.request('GET', '/api/v1/auth/me', undefined, tokenB);
      expect(meB.statusCode, meB.body).toBe(200);
      const revokedWs = await f.connectWs(tokenB);
      await f.db.query('UPDATE user_sessions SET revoked_at = NOW() WHERE id = $1', [meB.json().data.sid]);
      const [tvRow] = await f.db.query<{ token_version: number }>(
        'SELECT token_version FROM users WHERE id = $1', [f.ownerId]
      );
      const noSidToken = signAccessToken({ sub: f.ownerId, role: 'owner', tv: tvRow!.token_version }, f.jwtSecret);
      const noSidWs = await f.connectWs(noSidToken);

      await f.markLegacy();
      const initial = await f.request('GET', `${attentionUrl}?limit=100`, undefined, f.ownerToken);
      expect(initial.statusCode, initial.body).toBe(200);
      const epoch = await f.currentEpoch();
      const [permBefore] = await f.db.query<{ generation: string; token_version: number }>(
        `SELECT p.generation::text AS generation, u.token_version
           FROM code_attention_permission_state p CROSS JOIN users u WHERE u.id = $1`, [f.ownerId]
      );
      const permissionBefore = computePermissionGeneration(permBefore!.generation, permBefore!.token_version);
      await f.db.query(
        `UPDATE code_attention_legacy_checkpoints
            SET published_at = clock_timestamp() - INTERVAL '3 seconds',
                valid_until = clock_timestamp() + INTERVAL '10 seconds'
          WHERE owner_user_id = $1 AND data_epoch = $2::uuid`, [f.ownerId, epoch.dataEpoch]
      );
      const starts = {
        current: currentWs.frames.length, legacy: legacyWs.frames.length, family: familyWs.frames.length,
        revoked: revokedWs.frames.length, noSid: noSidWs.frames.length,
      };
      const hold = holdAttentionDeliveryChain(f);
      let released = false;
      try {
        // 事件形成时权限代仍为旧代，真实写事务提交并进入发送队列。
        const ignore = await f.request('PATCH', `${attentionUrl}/events`, {
          action: 'ignore', ids: [approval.eventId],
        }, f.ownerToken);
        expect(ignore.statusCode, ignore.body).toBe(200);
        const eventRevision = ignore.json().data.revision as string;
        const [ignoredRow] = await f.db.query<{ ignored_at: string | null }>(
          'SELECT ignored_at::text AS ignored_at FROM code_attention_events WHERE id = $1', [approval.eventId]
        );
        expect(ignoredRow?.ignored_at).toBeTruthy();
        // 撤权先提交：真实项目撤权路由推进权限代并提交。
        const revoke = await f.request('DELETE', `/api/v1/code/projects/${projectId}`, undefined, f.ownerToken);
        expect(revoke.statusCode, revoke.body).toBe(200);
        const [permAfter] = await f.db.query<{ generation: string; token_version: number }>(
          `SELECT p.generation::text AS generation, u.token_version
             FROM code_attention_permission_state p CROSS JOIN users u WHERE u.id = $1`, [f.ownerId]
        );
        const permissionAfter = computePermissionGeneration(permAfter!.generation, permAfter!.token_version);
        expect(permissionAfter).not.toBe(permissionBefore);
        await new Promise((resolve) => setTimeout(resolve, 30));
        const releaseAt = Date.now();
        released = true;
        hold.release();
        const currentFrame = await waitForFrame(currentWs.frames, (frame) =>
          frame.type === 'code.attention.changed' && frame.payload?.revision === eventRevision, 5000);
        expect(currentFrame.payload?.affectedIds).toEqual([]);
        expect(currentFrame.payload?.refetchAll).toBe(true);
        expect(currentFrame.payload?.dataEpoch).toBe(epoch.dataEpoch);
        const legacyFrame = await waitForFrame(legacyWs.frames, (frame) =>
          frame.type === 'code.attention.changed' && frame.receivedAt >= releaseAt, 8000);
        expect(legacyFrame.payload?.affectedIds).toEqual([]);
        expect(legacyFrame.payload?.refetchAll).toBe(true);
        expect(legacyFrame.payload?.dataEpoch).toBe(epoch.dataEpoch);
        expect(legacyParserProof(legacyFrame)).not.toBeNull();
        const allFrames = [
          ...currentWs.frames.slice(starts.current), ...legacyWs.frames.slice(starts.legacy),
          ...familyWs.frames.slice(starts.family), ...revokedWs.frames.slice(starts.revoked),
          ...noSidWs.frames.slice(starts.noSid),
        ];
        // 旧 affectedIds 在真实发送链与兼容队列均零外发；家人/失权/无 sid 连接零相关帧。
        expect(JSON.stringify(allFrames)).not.toContain(approval.eventId);
        for (const wsFrames of [
          familyWs.frames.slice(starts.family), revokedWs.frames.slice(starts.revoked),
          noSidWs.frames.slice(starts.noSid),
        ]) {
          expect(wsFrames.filter((frame) => frame.type.startsWith('code.attention.'))).toEqual([]);
        }
        recordEvidence('clienthub-permission-barrier-a', {
          eventRevision, permissionBefore, permissionAfter,
          currentPayload: currentFrame.payload, legacyPayload: legacyFrame.payload,
          legacyFrameRevisions: legacyWs.frames.slice(starts.legacy)
            .filter((frame) => frame.type === 'code.attention.changed')
            .map((frame) => frame.payload?.revision),
        });
      } finally {
        if (!released) hold.release();
      }
    });
    // 序 (b)：撤权事务已持有权限代行锁但未提交时，发送事务等待行锁并 fail closed 补偿（不抢先发旧 ID）；
    // 撤权先于实际交接成立，回滚后可重连取得权威状态并恢复投递。
    await withCompatFixture(async (f) => {
      const { sessionId } = await f.seedSession();
      const approval = await f.seedApproval(sessionId, '90 seconds');
      const legacyWs = await f.connectWs();
      const currentWs = await f.connectWs(f.ownerToken, { attentionProtocol: true });
      await f.markLegacy();
      const initial = await f.request('GET', `${attentionUrl}?limit=100`, undefined, f.ownerToken);
      expect(initial.statusCode, initial.body).toBe(200);
      const epoch = await f.currentEpoch();
      await f.db.query(
        `UPDATE code_attention_legacy_checkpoints
            SET published_at = clock_timestamp() - INTERVAL '3 seconds',
                valid_until = clock_timestamp() + INTERVAL '10 seconds'
          WHERE owner_user_id = $1 AND data_epoch = $2::uuid`, [f.ownerId, epoch.dataEpoch]
      );
      const starts = { current: currentWs.frames.length, legacy: legacyWs.frames.length };
      const blocker = new pg.Client({ connectionString: f.databaseUrl });
      await blocker.connect();
      let rolledBack = false;
      try {
        await blocker.query('BEGIN');
        await blocker.query(
          'UPDATE code_attention_permission_state SET generation = generation + 1, updated_at = NOW() WHERE singleton'
        );
        // 撤权事务尚未提交但已持行锁：发送事务不能越过未决撤权交付旧 ID，等待超时后按既有策略补偿关闭连接。
        let currentClose: { code: number; reason: string } | undefined;
        const currentClosed = new Promise<void>((resolve) => {
          currentWs.ws.once('close', (code, reason) => {
            currentClose = { code, reason: reason.toString() };
            resolve();
          });
        });
        const ignore = await f.request('PATCH', `${attentionUrl}/events`, {
          action: 'ignore', ids: [approval.eventId],
        }, f.ownerToken);
        expect(ignore.statusCode, ignore.body).toBe(200);
        const revision = ignore.json().data.revision as string;
        await currentClosed;
        expect(currentClose).toEqual({ code: 1011, reason: 'ATTENTION_DELIVERY_FAILED' });
        const framesDuringBlock = [
          ...currentWs.frames.slice(starts.current), ...legacyWs.frames.slice(starts.legacy),
        ].filter((frame) => frame.type.startsWith('code.attention.'));
        expect(framesDuringBlock).toEqual([]);
        expect(JSON.stringify(framesDuringBlock)).not.toContain(approval.eventId);
        await blocker.query('ROLLBACK');
        rolledBack = true;
        // 旧端检查点固定窗口到期后按权威事实重建；投递失败时不伪造已发布检查点。
        await f.db.query(
          `UPDATE code_attention_legacy_checkpoints SET valid_until = clock_timestamp()
            WHERE owner_user_id = $1`, [f.ownerId]
        );
        const reconnected = await f.connectWs(f.ownerToken, { attentionProtocol: true });
        const refetched = await f.request('GET', `${attentionUrl}?limit=10`, undefined, f.ownerToken);
        expect(refetched.statusCode, refetched.body).toBe(200);
        expect(refetched.json().data.revision).toBe(revision);
        const nextChange = await f.request('PATCH', `${attentionUrl}/preferences`, { quiet: true }, f.ownerToken);
        expect(nextChange.statusCode, nextChange.body).toBe(200);
        const nextRevision = nextChange.json().data.revision as string;
        const nextFrame = await waitForFrame(reconnected.frames, (frame) =>
          frame.type === 'code.attention.changed' && frame.payload?.revision === nextRevision, 5000);
        expect(nextFrame.payload?.affectedIds).toEqual([]);
        recordEvidence('clienthub-permission-barrier-b', {
          revision, blockedClose: currentClose, framesDuringBlock: 0,
          rolledBack: true, refetchedRevision: refetched.json().data.revision,
          nextRevision, nextFrameRevision: nextFrame.payload?.revision,
        });
      } finally {
        if (!rolledBack) await blocker.query('ROLLBACK').catch(() => {});
        await blocker.end().catch(() => {});
      }
    });
  },
  180_000
);

it.runIf(usesPostgres)(
  'S21 真实 PG16.13 ClientHub 事务行锁最终授权屏障：撤权/吊销先提交零旧 ID、锁内交接先于撤权提交、旧端检查点与失败补偿',
  async () => {
    const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
    const makeGate = () => {
      let release!: () => void;
      const promise = new Promise<void>((resolve) => { release = resolve; });
      return { promise, release };
    };
    const setupAudience = async (f: CompatFixture) => {
      const { projectId, sessionId } = await f.seedSession();
      const approval = await f.seedApproval(sessionId, '90 seconds');
      const legacyWs = await f.connectWs();
      const currentWs = await f.connectWs(f.ownerToken, { attentionProtocol: true });
      const invite = await f.request('POST', '/api/v1/family/invites', { maxUses: 5 }, f.ownerToken);
      expect(invite.statusCode, invite.body).toBe(201);
      const joined = await f.request('POST', '/api/v1/auth/join-invite', {
        username: `compat_b_${randomUUID().slice(0, 8)}`, displayName: 'Family',
        password: `Test-Fam-${randomUUID()}`, inviteCode: invite.json().data.code,
      });
      expect(joined.statusCode, joined.body).toBe(201);
      const familyWs = await f.connectWs(joined.json().data.accessToken as string);
      const loginB = await f.request('POST', '/api/v1/auth/login', {
        username: f.ownerUsername, password: f.ownerPassword,
      });
      expect(loginB.statusCode, loginB.body).toBe(200);
      const tokenB = loginB.json().data.accessToken as string;
      const meB = await f.request('GET', '/api/v1/auth/me', undefined, tokenB);
      expect(meB.statusCode, meB.body).toBe(200);
      const revokedSid = meB.json().data.sid as string;
      const revokedWs = await f.connectWs(tokenB);
      await f.db.query('UPDATE user_sessions SET revoked_at = NOW() WHERE id = $1', [revokedSid]);
      const [tvRow] = await f.db.query<{ token_version: number }>(
        'SELECT token_version FROM users WHERE id = $1', [f.ownerId]
      );
      const noSidToken = signAccessToken({ sub: f.ownerId, role: 'owner', tv: tvRow!.token_version }, f.jwtSecret);
      const noSidWs = await f.connectWs(noSidToken);
      return { projectId, sessionId, approval, legacyWs, currentWs, familyWs, revokedWs, noSidWs, revokedSid };
    };
    type Audience = Awaited<ReturnType<typeof setupAudience>>;
    const startsOf = (s: Audience) => ({
      current: s.currentWs.frames.length, legacy: s.legacyWs.frames.length,
      family: s.familyWs.frames.length, revoked: s.revokedWs.frames.length, noSid: s.noSidWs.frames.length,
    });
    const slicesOf = (s: Audience, starts: ReturnType<typeof startsOf>) => ({
      current: s.currentWs.frames.slice(starts.current), legacy: s.legacyWs.frames.slice(starts.legacy),
      family: s.familyWs.frames.slice(starts.family), revoked: s.revokedWs.frames.slice(starts.revoked),
      noSid: s.noSidWs.frames.slice(starts.noSid),
    });
    const allAttention = (slices: ReturnType<typeof slicesOf>) =>
      [...slices.current, ...slices.legacy, ...slices.family, ...slices.revoked, ...slices.noSid]
        .filter((frame) => frame.type.startsWith('code.attention.'));
    const resetBeat = async (f: CompatFixture, dataEpoch: string) => {
      await f.db.query(
        `UPDATE code_attention_legacy_checkpoints
            SET published_at = clock_timestamp() - INTERVAL '3 seconds',
                valid_until = clock_timestamp() + INTERVAL '10 seconds'
          WHERE owner_user_id = $1 AND data_epoch = $2::uuid`,
        [f.ownerId, dataEpoch]
      );
    };
    const instrumentDeliveryTx = (f: CompatFixture) => {
      const db = f.db as any;
      const originalWithTransaction = db.withTransaction.bind(db);
      const state = {
        pauseBeforeLock: false,
        pauseAfterGate: false,
        senderPid: null as number | null,
        txSettledAt: null as number | null,
        gateReadAt: null as number | null,
        beforeLockEntered: null as null | (() => void),
        beforeLockRelease: null as null | Promise<void>,
        afterGateEntered: null as null | (() => void),
        afterGateRelease: null as null | Promise<void>,
      };
      const spy = vi.spyOn(db, 'withTransaction').mockImplementation((async (fn: any) => {
        let matched = false;
        try {
          return await originalWithTransaction(async (tx: any) => {
            const originalTxQuery = tx.query.bind(tx);
            const wrappedTx = {
              ...tx,
              query: async (sqlText: string, params?: unknown[]) => {
                const isLock = sqlText.includes('backup_restore_data_epoch WHERE singleton FOR SHARE');
                const isGate = sqlText.includes("FROM users u WHERE u.id = $1 AND u.role = 'owner' AND u.status = 'active'")
                  && sqlText.includes('active_session_ids');
                if (!isLock && !isGate) return originalTxQuery(sqlText, params);
                matched = true;
                if (state.senderPid === null) {
                  const pidRows = await originalTxQuery('SELECT pg_backend_pid()::int AS pid');
                  state.senderPid = Number((pidRows as any[])[0]?.pid);
                }
                if (isLock && state.pauseBeforeLock) {
                  state.pauseBeforeLock = false;
                  state.beforeLockEntered?.();
                  if (state.beforeLockRelease) await state.beforeLockRelease;
                }
                const result = await originalTxQuery(sqlText, params);
                if (isGate) {
                  state.gateReadAt = Date.now();
                  if (state.pauseAfterGate) {
                    state.pauseAfterGate = false;
                    state.afterGateEntered?.();
                    if (state.afterGateRelease) await state.afterGateRelease;
                  }
                }
                return result;
              },
            };
            return fn(wrappedTx);
          });
        } finally {
          if (matched) state.txSettledAt = Date.now();
        }
      }) as any);
      return { state, restore: () => { spy.mockRestore(); } };
    };
    const wrapOwnerSocketSends = (f: CompatFixture) => {
      const hub = f.bundle.clientHub as unknown as { connections: Set<any> };
      const events: Array<{
        at: number; revision: string; affectedIds: string[]; refetchAll: boolean; attentionProtocol: boolean;
      }> = [];
      const originals = new Map<any, any>();
      for (const entry of hub.connections) {
        if (entry.userId !== f.ownerId || entry.role !== 'owner') continue;
        if (!entry.sid) continue;
        const socket = entry.socket;
        if (originals.has(socket)) continue;
        const original = socket.send.bind(socket);
        originals.set(socket, original);
        socket.send = (data: any, ...args: any[]) => {
          try {
            const parsed = JSON.parse(typeof data === 'string' ? data : String(data));
            if (parsed?.type === 'code.attention.changed') {
              events.push({
                at: Date.now(), revision: String(parsed.payload?.revision ?? ''),
                affectedIds: Array.isArray(parsed.payload?.affectedIds) ? parsed.payload.affectedIds : [],
                refetchAll: Boolean(parsed.payload?.refetchAll),
                attentionProtocol: Boolean(entry.attentionProtocol),
              });
            }
          } catch { /* 非 JSON 帧忽略 */ }
          return original(data, ...args);
        };
      }
      return { events, restore: () => { for (const [socket, original] of originals) socket.send = original; } };
    };

    // A. 撤权 / SID 吊销在最终锁前提交：锁内复核必须看到新代或失效登录。
    for (const scenario of ['permission-before-lock', 'sid-before-lock'] as const) {
      await withCompatFixture(async (f) => {
        const s = await setupAudience(f);
        await f.markLegacy();
        const initial = await f.request('GET', `${attentionUrl}?limit=100`, undefined, f.ownerToken);
        expect(initial.statusCode, initial.body).toBe(200);
        const epoch = await f.currentEpoch();
        await resetBeat(f, epoch.dataEpoch);
        const starts = startsOf(s);
        const direct = new pg.Client({ connectionString: f.databaseUrl });
        await direct.connect();
        const instrument = instrumentDeliveryTx(f);
        const entered = makeGate();
        instrument.state.beforeLockEntered = entered.release;
        instrument.state.pauseBeforeLock = true;
        const releaseGate = makeGate();
        instrument.state.beforeLockRelease = releaseGate.promise;
        let released = false;
        try {
          const ignore = await f.request('PATCH', `${attentionUrl}/events`, {
            action: 'ignore', ids: [s.approval.eventId],
          }, f.ownerToken);
          expect(ignore.statusCode, ignore.body).toBe(200);
          const eventRevision = ignore.json().data.revision as string;
          await Promise.race([
            entered.promise,
            new Promise<never>((_, reject) => setTimeout(
              () => reject(new Error(`最终锁前屏障未命中: ${scenario}`)), 5000
            )),
          ]);
          if (scenario === 'permission-before-lock') {
            await direct.query(
              `UPDATE code_attention_permission_state
                  SET generation = generation + 1, updated_at = NOW() WHERE singleton`
            );
          } else {
            await direct.query('UPDATE user_sessions SET revoked_at = NOW() WHERE id = $1', [f.ownerSid]);
          }
          const revokedAt = Date.now();
          released = true;
          releaseGate.release();
          if (scenario === 'permission-before-lock') {
            const currentFrame = await waitForFrame(s.currentWs.frames, (frame) =>
              frame.type === 'code.attention.changed' && frame.payload?.revision === eventRevision, 5000);
            expect(currentFrame.payload?.affectedIds).toEqual([]);
            expect(currentFrame.payload?.refetchAll).toBe(true);
            expect(currentFrame.payload?.dataEpoch).toBe(epoch.dataEpoch);
            const legacyFrame = await waitForFrame(s.legacyWs.frames, (frame) =>
              frame.type === 'code.attention.changed' && String(frame.payload?.revision) === eventRevision, 8000);
            expect(legacyFrame.payload?.affectedIds).toEqual([]);
            expect(legacyFrame.payload?.refetchAll).toBe(true);
            expect(legacyParserProof(legacyFrame)).not.toBeNull();
            const slices = slicesOf(s, starts);
            expect(JSON.stringify(slices)).not.toContain(s.approval.eventId);
            expect([...slices.family, ...slices.revoked, ...slices.noSid]
              .filter((frame) => frame.type.startsWith('code.attention.'))).toEqual([]);
            recordEvidence(`clienthub-lock-${scenario}`, evidenceCalibration({
              scenario, eventRevision, revokedAt, permissionAfterCommit: true,
              currentPayload: currentFrame.payload, legacyPayload: legacyFrame.payload,
              oldIdOutbound: 0, transport: 'real-loopback-WebSocket', database: 'postgres',
              senderPid: instrument.state.senderPid,
            }));
          } else {
            await vi.waitFor(async () => {
              const [row] = (await direct.query<{ revision: string }>(
                `SELECT revision::text AS revision FROM code_attention_legacy_checkpoints
                  WHERE owner_user_id = $1 AND data_epoch = $2::uuid`, [f.ownerId, epoch.dataEpoch]
              )).rows;
              expect(row?.revision).toBeTruthy();
              expect(BigInt(row!.revision)).toBeGreaterThanOrEqual(BigInt(eventRevision));
            }, { timeout: 8000, interval: 100 });
            await sleep(150);
            const slices = slicesOf(s, starts);
            expect(allAttention(slices)).toEqual([]);
            expect(JSON.stringify(slices)).not.toContain(s.approval.eventId);
            recordEvidence(`clienthub-lock-${scenario}`, evidenceCalibration({
              scenario, eventRevision, revokedAt, sidRevoked: f.ownerSid,
              attentionFramesAfterRevoke: 0, oldIdOutbound: 0,
              transport: 'real-loopback-WebSocket', database: 'postgres',
              senderPid: instrument.state.senderPid,
            }));
          }
        } finally {
          if (!released) releaseGate.release();
          instrument.restore();
          await direct.end().catch(() => {});
        }
      });
    }

    // B. 数据代切换在最终锁前提交：所有旧代连接零相关帧。
    await withCompatFixture(async (f) => {
      const s = await setupAudience(f);
      await f.markLegacy();
      const initial = await f.request('GET', `${attentionUrl}?limit=100`, undefined, f.ownerToken);
      expect(initial.statusCode, initial.body).toBe(200);
      const epoch = await f.currentEpoch();
      const starts = startsOf(s);
      const direct = new pg.Client({ connectionString: f.databaseUrl });
      await direct.connect();
      const instrument = instrumentDeliveryTx(f);
      const entered = makeGate();
      instrument.state.beforeLockEntered = entered.release;
      instrument.state.pauseBeforeLock = true;
      const releaseGate = makeGate();
      instrument.state.beforeLockRelease = releaseGate.promise;
      let released = false;
      try {
        const ignore = await f.request('PATCH', `${attentionUrl}/events`, {
          action: 'ignore', ids: [s.approval.eventId],
        }, f.ownerToken);
        expect(ignore.statusCode, ignore.body).toBe(200);
        const eventRevision = ignore.json().data.revision as string;
        await Promise.race([
          entered.promise,
          new Promise<never>((_, reject) => setTimeout(
            () => reject(new Error('旧代切换屏障未命中')), 5000
          )),
        ]);
        const nextEpoch = randomUUID();
        await direct.query(
          `UPDATE backup_restore_data_epoch
              SET data_epoch = $1::uuid, generation = generation + 1, updated_at = NOW() WHERE singleton`,
          [nextEpoch]
        );
        released = true;
        releaseGate.release();
        await sleep(350);
        const slices = slicesOf(s, starts);
        expect(allAttention(slices)).toEqual([]);
        expect(JSON.stringify(slices)).not.toContain(s.approval.eventId);
        recordEvidence('clienthub-lock-epoch-before-lock', evidenceCalibration({
          scenario: 'epoch-before-lock', eventRevision, previousEpoch: epoch.dataEpoch, nextEpoch,
          attentionFramesAfterEpochChange: 0, transport: 'real-loopback-WebSocket', database: 'postgres',
          senderPid: instrument.state.senderPid,
        }));
      } finally {
        if (!released) releaseGate.release();
        instrument.restore();
        await direct.end().catch(() => {});
      }
    });

    // C. 锁齐最终复核后 send 前暂停：独立连接发起撤权/吊销被 FOR SHARE 阻塞（pg_blocking_pids），
    // 放行后证明 socket.send 先于撤权提交，持锁时间与撤权延迟均有原始值。
    for (const scenario of ['permission', 'sid'] as const) {
      await withCompatFixture(async (f) => {
        const s = await setupAudience(f);
        await f.markLegacy();
        const initial = await f.request('GET', `${attentionUrl}?limit=100`, undefined, f.ownerToken);
        expect(initial.statusCode, initial.body).toBe(200);
        const epoch = await f.currentEpoch();
        await resetBeat(f, epoch.dataEpoch);
        const starts = startsOf(s);
        const socketEvents = wrapOwnerSocketSends(f);
        const direct = new pg.Client({ connectionString: f.databaseUrl });
        const observer = new pg.Client({ connectionString: f.databaseUrl });
        await direct.connect();
        await observer.connect();
        const instrument = instrumentDeliveryTx(f);
        const entered = makeGate();
        instrument.state.afterGateEntered = entered.release;
        instrument.state.pauseAfterGate = true;
        const releaseGate = makeGate();
        instrument.state.afterGateRelease = releaseGate.promise;
        let released = false;
        let directInTx = false;
        try {
          const ignore = await f.request('PATCH', `${attentionUrl}/events`, {
            action: 'ignore', ids: [s.approval.eventId],
          }, f.ownerToken);
          expect(ignore.statusCode, ignore.body).toBe(200);
          const eventRevision = ignore.json().data.revision as string;
          await Promise.race([
            entered.promise,
            new Promise<never>((_, reject) => setTimeout(
              () => reject(new Error(`锁内最终复核后屏障未命中: ${scenario}`)), 5000
            )),
          ]);
          const senderPid = instrument.state.senderPid!;
          expect(senderPid).toBeTruthy();
          const gateReadAt = instrument.state.gateReadAt!;
          const pauseStartedAt = Date.now();
          expect(socketEvents.events.filter((event) => event.revision === eventRevision)).toEqual([]);
          await direct.query('BEGIN');
          directInTx = true;
          const [revokePidRow] = (await direct.query<{ pid: number }>('SELECT pg_backend_pid()::int AS pid')).rows;
          const revokePid = Number(revokePidRow!.pid);
          const revokeStartedAt = Date.now();
          const revokeUpdate = scenario === 'permission'
            ? direct.query(
              `UPDATE code_attention_permission_state
                  SET generation = generation + 1, updated_at = NOW() WHERE singleton`
            )
            : direct.query('UPDATE user_sessions SET revoked_at = NOW() WHERE id = $1', [f.ownerSid]);
          let updateSettled = false;
          void revokeUpdate.then(() => { updateSettled = true; }, () => { updateSettled = true; });
          const blockingSamples: Array<{ at: number; pids: number[] }> = [];
          let blockedBySender = false;
          const blockDeadline = Date.now() + 3000;
          while (Date.now() < blockDeadline) {
            const [row] = (await observer.query<{ pids: number[] }>(
              'SELECT pg_blocking_pids($1::int) AS pids', [revokePid]
            )).rows;
            const pids = (row?.pids ?? []).map(Number);
            blockingSamples.push({ at: Date.now(), pids });
            if (pids.includes(senderPid)) { blockedBySender = true; break; }
            await sleep(10);
          }
          expect(blockedBySender, `pg_blocking_pids 未包含持锁发送事务 ${senderPid}`).toBe(true);
          expect(updateSettled).toBe(false);
          const blockedObservedAt = Date.now();
          releaseGate.release();
          released = true;
          const sendDeadline = Date.now() + 5000;
          while (Date.now() < sendDeadline
            && !socketEvents.events.some((event) => event.revision === eventRevision)) {
            await sleep(5);
          }
          const sendEvent = socketEvents.events.find((event) => event.revision === eventRevision);
          expect(sendEvent, '未观察到实际 socket.send 交接').toBeDefined();
          expect(sendEvent!.affectedIds).toEqual([s.approval.eventId]);
          expect(sendEvent!.refetchAll).toBe(false);
          await revokeUpdate;
          await direct.query('COMMIT');
          directInTx = false;
          const revokeCommittedAt = Date.now();
          await vi.waitFor(() => {
            expect(instrument.state.txSettledAt).toBeTruthy();
          }, { timeout: 3000, interval: 10 });
          const txSettledAt = instrument.state.txSettledAt!;
          expect(sendEvent!.at).toBeLessThanOrEqual(txSettledAt + 5);
          expect(txSettledAt).toBeLessThanOrEqual(revokeCommittedAt + 5);
          const [afterRow] = (await observer.query<{ pids: number[] }>(
            'SELECT pg_blocking_pids($1::int) AS pids', [revokePid]
          )).rows;
          expect(afterRow?.pids ?? []).toEqual([]);
          if (scenario === 'permission') {
            const currentFrame = await waitForFrame(s.currentWs.frames, (frame) =>
              frame.type === 'code.attention.changed' && frame.payload?.revision === eventRevision, 5000);
            expect(currentFrame.payload?.affectedIds).toEqual([s.approval.eventId]);
            expect(currentFrame.payload?.refetchAll).toBe(false);
            // 撤权提交后兼容检查点发布按当前权限代只发空 ID 全量失效。
            const legacyFrame = await waitForFrame(s.legacyWs.frames, (frame) =>
              frame.type === 'code.attention.changed' && String(frame.payload?.revision) === eventRevision, 8000);
            expect(legacyFrame.payload?.affectedIds).toEqual([]);
            expect(legacyFrame.payload?.refetchAll).toBe(true);
            expect(legacyParserProof(legacyFrame)).not.toBeNull();
            const slices = slicesOf(s, starts);
            expect(JSON.stringify(slices)).toContain(s.approval.eventId);
            expect([...slices.family, ...slices.revoked, ...slices.noSid]
              .filter((frame) => frame.type.startsWith('code.attention.'))).toEqual([]);
            expect(JSON.stringify([...slices.family, ...slices.revoked, ...slices.noSid]))
              .not.toContain(s.approval.eventId);
          } else {
            const legacyAttention = s.legacyWs.frames.slice(starts.legacy)
              .filter((frame) => frame.type.startsWith('code.attention.'));
            expect(legacyAttention).toEqual([]);
            const slices = slicesOf(s, starts);
            expect([...slices.family, ...slices.revoked, ...slices.noSid]
              .filter((frame) => frame.type.startsWith('code.attention.'))).toEqual([]);
          }
          const pendingLegacyFrame = scenario === 'sid' ? null : undefined;
          recordEvidence(`clienthub-lock-order-${scenario}`, evidenceCalibration({
            scenario, eventRevision, senderPid, revokePid,
            gateReadAt, pauseStartedAt, blockedObservedAt, revokeStartedAt,
            sendCalledAt: sendEvent!.at, txSettledAt, revokeCommittedAt,
            lockHoldMs: txSettledAt - gateReadAt,
            revokeBlockedMs: blockedObservedAt - revokeStartedAt,
            sendBeforeRevokeCommitMs: revokeCommittedAt - sendEvent!.at,
            blockingSamples, afterBlockingPids: afterRow?.pids ?? [],
            sentPayload: {
              revision: sendEvent!.revision, affectedIds: sendEvent!.affectedIds,
              refetchAll: sendEvent!.refetchAll,
            },
            transport: 'real-loopback-WebSocket', database: 'postgres',
            pendingLegacyFrame,
          }));
        } finally {
          if (!released) releaseGate.release();
          if (directInTx) await direct.query('ROLLBACK').catch(() => {});
          instrument.restore();
          socketEvents.restore();
          await observer.end().catch(() => {});
          await direct.end().catch(() => {});
        }
      });
    }

    // D. 旧端检查点发布出口同样在锁内最终复核并同步 send：锁齐后撤权提交被阻塞，放行后旧帧先交接。
    await withCompatFixture(async (f) => {
      const { sessionId } = await f.seedSession();
      const approval = await f.seedApproval(sessionId, '90 seconds');
      const legacyWs = await f.connectWs();
      const currentWs = await f.connectWs(f.ownerToken, { attentionProtocol: true });
      await f.markLegacy();
      const initial = await f.request('GET', `${attentionUrl}?limit=100`, undefined, f.ownerToken);
      expect(initial.statusCode, initial.body).toBe(200);
      const epoch = await f.currentEpoch();
      await resetBeat(f, epoch.dataEpoch);
      const socketEvents = wrapOwnerSocketSends(f);
      const direct = new pg.Client({ connectionString: f.databaseUrl });
      const observer = new pg.Client({ connectionString: f.databaseUrl });
      await direct.connect();
      await observer.connect();
      const instrument = instrumentDeliveryTx(f);
      let released = false;
      let directInTx = false;
      const releaseGate = makeGate();
      try {
        const ignore = await f.request('PATCH', `${attentionUrl}/events`, {
          action: 'ignore', ids: [approval.eventId],
        }, f.ownerToken);
        expect(ignore.statusCode, ignore.body).toBe(200);
        const revision = ignore.json().data.revision as string;
        const currentFrame = await waitForFrame(currentWs.frames, (frame) =>
          frame.type === 'code.attention.changed' && frame.payload?.revision === revision, 5000);
        expect(currentFrame.payload?.affectedIds).toEqual([approval.eventId]);
        // 当前协议交接已完成；旧端检查点发布在 1.5 秒节拍后进入自身锁定事务。
        instrument.state.senderPid = null;
        instrument.state.txSettledAt = null;
        const entered = makeGate();
        instrument.state.afterGateEntered = entered.release;
        instrument.state.pauseAfterGate = true;
        instrument.state.afterGateRelease = releaseGate.promise;
        await Promise.race([
          entered.promise,
          new Promise<never>((_, reject) => setTimeout(
            () => reject(new Error('旧端检查点锁内最终复核屏障未命中')), 8000
          )),
        ]);
        const senderPid = instrument.state.senderPid!;
        expect(senderPid).toBeTruthy();
        const gateReadAt = instrument.state.gateReadAt!;
        await direct.query('BEGIN');
        directInTx = true;
        const [revokePidRow] = (await direct.query<{ pid: number }>('SELECT pg_backend_pid()::int AS pid')).rows;
        const revokePid = Number(revokePidRow!.pid);
        const revokeStartedAt = Date.now();
        const revokeUpdate = direct.query(
          `UPDATE code_attention_permission_state
              SET generation = generation + 1, updated_at = NOW() WHERE singleton`
        );
        let updateSettled = false;
        void revokeUpdate.then(() => { updateSettled = true; }, () => { updateSettled = true; });
        const blockingSamples: Array<{ at: number; pids: number[] }> = [];
        let blockedBySender = false;
        const deadline = Date.now() + 3000;
        while (Date.now() < deadline) {
          const [row] = (await observer.query<{ pids: number[] }>(
            'SELECT pg_blocking_pids($1::int) AS pids', [revokePid]
          )).rows;
          const pids = (row?.pids ?? []).map(Number);
          blockingSamples.push({ at: Date.now(), pids });
          if (pids.includes(senderPid)) { blockedBySender = true; break; }
          await sleep(10);
        }
        expect(blockedBySender, `旧端检查点发送事务未被识别为阻塞者 ${senderPid}`).toBe(true);
        expect(updateSettled).toBe(false);
        expect(legacyWs.frames.filter((frame) => frame.type === 'code.attention.changed'
          && frame.payload?.revision === revision)).toEqual([]);
        const blockedObservedAt = Date.now();
        releaseGate.release();
        released = true;
        const legacyFrame = await waitForFrame(legacyWs.frames, (frame) =>
          frame.type === 'code.attention.changed' && String(frame.payload?.revision) === revision, 5000);
        expect(legacyFrame.payload?.affectedIds).toEqual([approval.eventId]);
        expect(legacyFrame.payload?.refetchAll).toBe(false);
        expect(legacyParserProof(legacyFrame)).not.toBeNull();
        await revokeUpdate;
        await direct.query('COMMIT');
        directInTx = false;
        const revokeCommittedAt = Date.now();
        await vi.waitFor(() => {
          expect(instrument.state.txSettledAt).toBeTruthy();
        }, { timeout: 3000, interval: 10 });
        const sendEvent = socketEvents.events.find((event) =>
          event.revision === revision && !event.attentionProtocol);
        expect(sendEvent).toBeDefined();
        expect(sendEvent!.affectedIds).toEqual([approval.eventId]);
        const txSettledAt = instrument.state.txSettledAt!;
        expect(sendEvent!.at).toBeLessThanOrEqual(txSettledAt + 5);
        expect(txSettledAt).toBeLessThanOrEqual(revokeCommittedAt + 5);
        recordEvidence('clienthub-lock-order-legacy-checkpoint', evidenceCalibration({
          scenario: 'legacy-checkpoint-permission', revision, senderPid, revokePid,
          gateReadAt, revokeStartedAt, blockedObservedAt, sendCalledAt: sendEvent!.at,
          txSettledAt, revokeCommittedAt,
          lockHoldMs: txSettledAt - gateReadAt,
          revokeBlockedMs: blockedObservedAt - revokeStartedAt,
          sendBeforeRevokeCommitMs: revokeCommittedAt - sendEvent!.at,
          blockingSamples, legacyPayload: legacyFrame.payload,
          legacyParserValid: legacyParserProof(legacyFrame) !== null,
          transport: 'real-loopback-WebSocket', database: 'postgres',
        }));
      } finally {
        if (!released) releaseGate.release();
        if (directInTx) await direct.query('ROLLBACK').catch(() => {});
        instrument.restore();
        socketEvents.restore();
        await observer.end().catch(() => {});
        await direct.end().catch(() => {});
      }
    });

    // E. 锁竞争超时/库错误 fail closed：外部事务持权限代行锁时投递有界等待后放弃并关闭主人连接 1011 补偿，
    // 不发送旧 ID；释放后重连重取并恢复合法投递。
    await withCompatFixture(async (f) => {
      const { sessionId } = await f.seedSession();
      const approval = await f.seedApproval(sessionId, '90 seconds');
      const ownerWs = await f.connectWs(f.ownerToken, { attentionProtocol: true });
      const direct = new pg.Client({ connectionString: f.databaseUrl });
      await direct.connect();
      let closedInfo: { code: number; reason: string } | undefined;
      const closed = new Promise<void>((resolve) => {
        ownerWs.ws.once('close', (code, reason) => {
          closedInfo = { code, reason: reason.toString() };
          resolve();
        });
      });
      let inTx = false;
      try {
        await direct.query('BEGIN');
        inTx = true;
        await direct.query(
          `UPDATE code_attention_permission_state
              SET generation = generation + 1, updated_at = NOW() WHERE singleton`
        );
        const ignore = await f.request('PATCH', `${attentionUrl}/events`, {
          action: 'ignore', ids: [approval.eventId],
        }, f.ownerToken);
        expect(ignore.statusCode, ignore.body).toBe(200);
        const eventRevision = ignore.json().data.revision as string;
        await Promise.race([
          closed,
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error('锁超时未触发 1011 补偿关闭')), 8000)),
        ]);
        expect(closedInfo).toEqual({ code: 1011, reason: 'ATTENTION_DELIVERY_FAILED' });
        expect(ownerWs.frames.filter((frame) => frame.type === 'code.attention.changed'
          && (frame.payload?.revision === eventRevision || JSON.stringify(frame.payload).includes(approval.eventId))))
          .toEqual([]);
        await direct.query('ROLLBACK');
        inTx = false;
        const reconnected = await f.connectWs(f.ownerToken, { attentionProtocol: true });
        expect(reconnected.frames.some((frame) => frame.type === 'ws.connected')).toBe(true);
        const refetched = await f.request('GET', `${attentionUrl}?limit=10`, undefined, f.ownerToken);
        expect(refetched.statusCode, refetched.body).toBe(200);
        expect(refetched.json().data.revision).toBe(eventRevision);
        const nextWrite = await f.request('PATCH', `${attentionUrl}/preferences`, { quiet: true }, f.ownerToken);
        expect(nextWrite.statusCode, nextWrite.body).toBe(200);
        const nextRevision = nextWrite.json().data.revision as string;
        const nextFrame = await waitForFrame(reconnected.frames, (frame) =>
          frame.type === 'code.attention.changed' && frame.payload?.revision === nextRevision, 5000);
        expect(nextFrame.payload?.affectedIds).toEqual([]);
        recordEvidence('clienthub-lock-timeout-compensation', evidenceCalibration({
          eventRevision, closeInfo: closedInfo, reconnected: true,
          refetchedRevision: refetched.json().data.revision, nextRevision,
          recoveredFrameRevision: nextFrame.payload?.revision,
          oldIdOutbound: 0, transport: 'real-loopback-WebSocket', database: 'postgres',
        }));
      } finally {
        if (inTx) await direct.query('ROLLBACK').catch(() => {});
        await direct.end().catch(() => {});
      }
    });
  },
  300_000
);

it('S21 访问批全量失效保留事务提交时点：积压跨节拍超 800ms 必须判超窗，不以重连或末尾四路同版掩盖', async () => {
  await withCompatFixture(async (f) => {
    const { sessionId } = await f.seedSession();
    const approval = await f.seedApproval(sessionId, '30 seconds');
    const recentId = await f.seedRecent(sessionId, '20 seconds');
    await ensureVisitEligible(f);
    const legacyWs = await f.connectWs();
    const currentWs = await f.connectWs(f.ownerToken, { attentionProtocol: true });
    await f.markLegacy();
    const epoch = await f.currentEpoch();
    const initial = await f.request('GET', `${attentionUrl}?limit=100`, undefined, f.ownerToken);
    expect(initial.statusCode, initial.body).toBe(200);
    const visit = await prepareVisitEvidence(f, sessionId, { accept: true });
    expect(visit.accepted?.commitPermit).toBeTruthy();
    // 让一个近期动态恰在访问批提交前跨过 168 小时边界，触发 commitVisitReadsTx 全量失效分支。
    await f.db.query(
      `UPDATE code_attention_events
          SET occurred_at = clock_timestamp() - INTERVAL '168 hours' + INTERVAL '250 milliseconds'
        WHERE id = $1`, [recentId]
    );
    await new Promise((resolve) => setTimeout(resolve, 350));
    const hold = holdAttentionDeliveryChain(f);
    let released = false;
    try {
      const commitStartedAt = Date.now();
      const readRes = await f.request('PATCH', `${attentionUrl}/visits/read`, {
        visitId: visit.visitId, batchNo: 1, commitPermit: visit.accepted!.commitPermit,
      }, f.ownerToken);
      expect(readRes.statusCode, readRes.body).toBe(200);
      const revision = readRes.json().data.revision as string;
      expect(readRes.json().data.changedIds).toContain(approval.eventId);
      const [expiredRow] = await f.db.query<{ settled_reason: string | null; read_at: string | null }>(
        `SELECT (SELECT settled_reason FROM code_attention_events WHERE id = $1) AS settled_reason,
                (SELECT read_at::text FROM code_attention_events WHERE id = $2) AS read_at`,
        [recentId, approval.eventId]
      );
      expect(expiredRow?.settled_reason).toBe('expired');
      expect(expiredRow?.read_at).toBeTruthy();
      // 发送队列积压超过 800ms 发布预算后才交接。
      await new Promise((resolve) => setTimeout(resolve, 950));
      const releaseAt = Date.now();
      released = true;
      hold.release();
      const currentFrame = await waitForFrame(currentWs.frames, (frame) =>
        frame.type === 'code.attention.changed' && frame.payload?.revision === revision, 5000);
      expect(currentFrame.payload?.affectedIds).toEqual([]);
      expect(currentFrame.payload?.refetchAll).toBe(true);
      const legacyFrame = await waitForFrame(legacyWs.frames, (frame) =>
        frame.type === 'code.attention.changed' && frame.receivedAt >= releaseAt, 8000);
      const [checkpoint] = await f.db.query<{
        revision: string; committed_at: string | null; observed: string | null;
      }>(
        `SELECT revision::text AS revision, snapshot->>'committedAt' AS committed_at,
                snapshot->>'observedSourceVersion' AS observed
           FROM code_attention_legacy_checkpoints
          WHERE owner_user_id = $1 AND data_epoch = $2::uuid`, [f.ownerId, epoch.dataEpoch]
      );
      expect(checkpoint?.committed_at).toBeTruthy();
      const committedMs = Date.parse(checkpoint!.committed_at!);
      expect(Number.isFinite(committedMs)).toBe(true);
      expect(committedMs).toBeGreaterThanOrEqual(commitStartedAt - 1000);
      expect(committedMs).toBeLessThanOrEqual(releaseAt - 800);
      expect(BigInt(checkpoint!.observed!)).toBeGreaterThanOrEqual(BigInt(revision));
      const legacyDelayMs = legacyFrame.receivedAt - committedMs;
      const currentDelayMs = currentFrame.receivedAt - committedMs;
      expect(legacyDelayMs).toBeGreaterThan(800);
      expect(currentDelayMs).toBeGreaterThan(800);
      const overWindow = legacyDelayMs > 800;
      // 末尾四路同版读取成功仍不得把已超窗样本改判为及时。
      const [counts, pending, recent, ignored] = await Promise.all([
        f.request('GET', `${attentionUrl}/counts`, undefined, f.ownerToken),
        f.request('GET', `${attentionUrl}?view=pending`, undefined, f.ownerToken),
        f.request('GET', `${attentionUrl}?view=recent`, undefined, f.ownerToken),
        f.request('GET', `${attentionUrl}?view=ignored`, undefined, f.ownerToken),
      ]);
      for (const res of [counts, pending, recent, ignored]) {
        expect(res.statusCode, res.body).toBe(200);
        expect(res.json().data.revision).toBe(checkpoint!.revision);
      }
      expect(pending.json().data.counts).toEqual(counts.json().data.counts);
      expect(recent.json().data.counts).toEqual(counts.json().data.counts);
      expect(ignored.json().data.counts).toEqual(counts.json().data.counts);
      // 重连成功也不清除已识别的超窗标记。
      const reconnected = await f.connectWs();
      expect(reconnected.frames.some((frame) => frame.type === 'ws.connected')).toBe(true);
      const timely = !overWindow && legacyDelayMs <= 800;
      expect(timely).toBe(false);
      const clockCalibration = await measureDbNodeClockCalibration(f.db);
      recordEvidence('visit-full-invalidation-delayed', {
        commitStartedAt, releaseAt, committedAt: checkpoint!.committed_at, revision,
        backlogMs: releaseAt - committedMs, legacyDelayMs, currentDelayMs, overWindow, timely,
        clockCalibration,
        fourWayRevision: counts.json().data.revision, counts: counts.json().data.counts,
        reconnected: true, changedIds: readRes.json().data.changedIds,
      });
    } finally {
      if (!released) hold.release();
    }
    // 正例保留：正常无积压的当前协议发布在 800ms 内实收；旧端固定节拍合并旧帧。
    const positiveAt = Date.now();
    const prefOn = await f.request('PATCH', `${attentionUrl}/preferences`, { quiet: true }, f.ownerToken);
    expect(prefOn.statusCode, prefOn.body).toBe(200);
    const prefRevision = prefOn.json().data.revision as string;
    const prefFrame = await waitForFrame(currentWs.frames, (frame) =>
      frame.type === 'code.attention.changed' && frame.payload?.revision === prefRevision, 3000);
    expect(prefFrame.receivedAt - positiveAt).toBeLessThanOrEqual(800);
    await waitForFrame(legacyWs.frames, (frame) =>
      frame.type === 'code.attention.changed' && String(frame.payload?.revision) === prefRevision, 8000);

    // 偏好与相邻忽略写入同批积压：队列按真实时间与最高版本合并，保留最老未释放提交时点。
    const extraApproval = await f.seedApproval(sessionId, '15 seconds');
    const hold2 = holdAttentionDeliveryChain(f);
    let released2 = false;
    try {
      const firstStarted = Date.now();
      const prefOff = await f.request('PATCH', `${attentionUrl}/preferences`, { quiet: false }, f.ownerToken);
      expect(prefOff.statusCode, prefOff.body).toBe(200);
      await new Promise((resolve) => setTimeout(resolve, 250));
      const secondStarted = Date.now();
      const ignored = await f.request('PATCH', `${attentionUrl}/events`, {
        action: 'ignore', ids: [extraApproval.eventId],
      }, f.ownerToken);
      expect(ignored.statusCode, ignored.body).toBe(200);
      const mergedRevision = ignored.json().data.revision as string;
      await new Promise((resolve) => setTimeout(resolve, 900));
      const releaseAt2 = Date.now();
      released2 = true;
      hold2.release();
      await waitForFrame(legacyWs.frames, (frame) =>
        frame.type === 'code.attention.changed' && String(frame.payload?.revision) === mergedRevision, 8000);
      const [mergedCheckpoint] = await f.db.query<{
        revision: string; committed_at: string | null; observed: string | null;
      }>(
        `SELECT revision::text AS revision, snapshot->>'committedAt' AS committed_at,
                snapshot->>'observedSourceVersion' AS observed
           FROM code_attention_legacy_checkpoints
          WHERE owner_user_id = $1 AND data_epoch = $2::uuid`, [f.ownerId, epoch.dataEpoch]
      );
      expect(mergedCheckpoint?.committed_at).toBeTruthy();
      const mergedCommittedMs = Date.parse(mergedCheckpoint!.committed_at!);
      expect(mergedCommittedMs).toBeGreaterThanOrEqual(firstStarted - 1000);
      expect(mergedCommittedMs).toBeLessThanOrEqual(secondStarted - 100);
      expect(mergedCommittedMs).toBeLessThanOrEqual(releaseAt2 - 800);
      expect(BigInt(mergedCheckpoint!.observed!)).toBeGreaterThanOrEqual(BigInt(mergedRevision));
      recordEvidence('queue-merge-oldest-committed-at', {
        firstStarted, secondStarted, releaseAt2, committedAt: mergedCheckpoint!.committed_at,
        revision: mergedCheckpoint!.revision, observed: mergedCheckpoint!.observed,
        mergedRevision, oldestPreserved: mergedCommittedMs <= secondStarted - 100,
      });
    } finally {
      if (!released2) hold2.release();
    }
  });
}, 180_000);

it('S21 新版协议手动标读真实头与旧写/家人/旧代零写', async () => {
  await withCompatFixture(async (f) => {
    const { sessionId } = await f.seedSession();
    const approval = await f.seedApproval(sessionId, '60 seconds');
    const invite = await f.request('POST', '/api/v1/family/invites', { maxUses: 5 }, f.ownerToken);
    expect(invite.statusCode, invite.body).toBe(201);
    const joined = await f.request('POST', '/api/v1/auth/join-invite', {
      username: `compat_m_${randomUUID().slice(0, 8)}`, displayName: 'Family',
      password: `Test-Fam-${randomUUID()}`, inviteCode: invite.json().data.code,
    });
    expect(joined.statusCode, joined.body).toBe(201);
    const familyToken = joined.json().data.accessToken as string;

    // 带真实当前协议头的新版手动标读走现版路由，返回 200 并落读态，不登记旧端模式。
    const beforeRead = await f.db.query<{ revision: string }>(
      'SELECT COALESCE(revision, 0)::text AS revision FROM code_attention_owner_state WHERE owner_user_id = $1',
      [f.ownerId]
    );
    const manual = await f.request(
      'PATCH', `${attentionUrl}/events/${approval.eventId}/read`, undefined, f.ownerToken, currentHeader
    );
    expect(manual.statusCode, manual.body).toBe(200);
    expect(manual.json().data.changedIds).toEqual([approval.eventId]);
    const manualRevision = manual.json().data.revision as string;
    expect(BigInt(manualRevision)).toBeGreaterThan(BigInt(beforeRead[0]?.revision ?? '0'));
    const [readRow] = await f.db.query<{ read_at: string | null; ignored_at: string | null }>(
      `SELECT read_at::text AS read_at, ignored_at::text AS ignored_at
         FROM code_attention_events WHERE id = $1`, [approval.eventId]
    );
    expect(readRow?.read_at).toBeTruthy();
    expect(readRow?.ignored_at).toBeNull();
    const legacyRowsAfterManual = await f.db.query<{ count: number }>(
      'SELECT COUNT(*)::int AS count FROM code_attention_legacy_checkpoints WHERE owner_user_id = $1', [f.ownerId]
    );
    expect(legacyRowsAfterManual[0]?.count).toBe(0);

    // 旧 read、家人、旧令牌/旧代写与旧兼容写都不得改目标状态或版本。
    const protectedApproval = await f.seedApproval(sessionId, '50 seconds');
    const snapshotBeforeDenied = async () => ({
      revision: (await f.db.query<{ revision: string }>(
        'SELECT revision::text AS revision FROM code_attention_owner_state WHERE owner_user_id = $1', [f.ownerId]
      ))[0]?.revision ?? '0',
      event: (await f.db.query<{ read_at: string | null; ignored_at: string | null }>(
        `SELECT read_at::text AS read_at, ignored_at::text AS ignored_at
           FROM code_attention_events WHERE id = $1`, [protectedApproval.eventId]
      ))[0],
    });
    const beforeDenied = await snapshotBeforeDenied();

    const oldRead = await f.request(
      'PATCH', `${attentionUrl}/events`, { action: 'read', ids: [protectedApproval.eventId] },
      f.ownerToken, currentHeader
    );
    expect(oldRead.statusCode).toBe(422);
    expect(oldRead.json().error.code).toBe('ATTENTION_READ_CLIENT_UPGRADE');
    expect(await snapshotBeforeDenied()).toEqual(beforeDenied);

    const familyRead = await f.request(
      'PATCH', `${attentionUrl}/events/${protectedApproval.eventId}/read`, undefined, familyToken, currentHeader
    );
    expect(familyRead.statusCode).toBe(403);
    expect(await snapshotBeforeDenied()).toEqual(beforeDenied);

    // 恢复换代后的旧令牌：新版手动标读 401、旧兼容写固定 409、旧协议刷新 401 AUTH_REVOKED，全部零写。
    const newEpoch = randomUUID();
    await f.db.query(
      `UPDATE backup_restore_data_epoch SET data_epoch = $1::uuid, generation = generation + 1, updated_at = NOW()
        WHERE singleton`, [newEpoch]
    );
    const staleToken = f.ownerToken;
    const staleManual = await f.request(
      'PATCH', `${attentionUrl}/events/${protectedApproval.eventId}/read`, undefined, staleToken, currentHeader
    );
    expect(staleManual.statusCode).toBe(401);
    const staleCompat = await f.request('PATCH', `${attentionUrl}/events`, {
      action: 'ignore', ids: [protectedApproval.eventId],
    }, staleToken);
    expect(staleCompat.statusCode).toBe(409);
    expect(staleCompat.json().error.code).toBe(ATTENTION_COMPAT_ERRORS.DATA_EPOCH_STALE);
    const staleRefresh = await f.request('POST', '/api/v1/auth/refresh', { refreshToken: f.ownerRefreshToken });
    expect(staleRefresh.statusCode).toBe(401);
    expect(staleRefresh.json().error.code).toBe('AUTH_REVOKED');
    expect(await snapshotBeforeDenied()).toEqual(beforeDenied);

    // 显式重新登录后的当前代令牌带真实协议头可正常标读，旧代令牌仍被拒。
    const login = await f.request('POST', '/api/v1/auth/login', {
      username: f.ownerUsername, password: f.ownerPassword,
    });
    expect(login.statusCode, login.body).toBe(200);
    const newToken = login.json().data.accessToken as string;
    const newManual = await f.request(
      'PATCH', `${attentionUrl}/events/${protectedApproval.eventId}/read`, undefined, newToken, currentHeader
    );
    expect(newManual.statusCode, newManual.body).toBe(200);
    expect(newManual.json().data.changedIds).toEqual([protectedApproval.eventId]);
    recordEvidence('manual-read-protocol-header', {
      manualStatus: manual.statusCode, manualRevision, manualChangedIds: manual.json().data.changedIds,
      oldReadStatus: oldRead.statusCode, oldReadCode: oldRead.json().error.code,
      familyStatus: familyRead.statusCode, staleManualStatus: staleManual.statusCode,
      staleCompatStatus: staleCompat.statusCode, staleCompatCode: staleCompat.json().error.code,
      staleRefreshCode: staleRefresh.json().error.code, newManualStatus: newManual.statusCode,
      zeroWriteVerified: true, legacyRowsAfterManual: legacyRowsAfterManual[0]?.count,
    });
  });
}, 120_000);

function objectKeyName(objectKey: string): string {
  return objectKey.split('/').pop() ?? objectKey;
}
