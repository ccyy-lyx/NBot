import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { copyFile, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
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

/** S25：读取当前真实权限代，与写事务内持久基数 + 活动主人 token_version 的组合同源。 */
async function currentPermissionGenerationOf(f: CompatFixture): Promise<string> {
  const [row] = await f.db.query<{ permission_generation: string }>(
    `SELECT (p.generation * 1000000 + u.token_version)::text AS permission_generation
       FROM code_attention_permission_state p CROSS JOIN users u WHERE u.id = $1`, [f.ownerId]
  );
  return row!.permission_generation;
}

async function withCompatFixture(
  run: (f: CompatFixture) => Promise<void>,
  options: {
    databaseUrl?: string;
    restoreFaults?: Record<string, unknown>;
    restoreBudgetMs?: number;
    restoreVerifyTimeoutMs?: number;
    loggerStream?: NodeJS.WritableStream;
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
      logger: Boolean(options.loggerStream),
      ...(options.loggerStream ? { loggerStream: options.loggerStream } : {}),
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
    if (bundle) {
      // 多夹具用例结束时 afterEach 会逐个 DROP DATABASE；先主动 CHECKPOINT 刷盘，避免 Windows 上
      // 每个 DROP 触发的强制检查点 fsync 累加超过 Vitest 默认 10s 钩子上限（不改变任何断言或业务行为）。
      await bundle.dbContext.query('CHECKPOINT').catch(() => undefined);
      await bundle.close();
    }
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** S25：抓取忽略/撤销前后的事件、账号版本、分组投影与控制元数据，用于验证拒绝路径零业务写。 */
async function snapshotAttentionBusiness(f: CompatFixture) {
  const events = await f.db.query<Record<string, unknown>>(
    `SELECT id::text AS id, read_at::text AS read_at, ignored_at::text AS ignored_at,
            settled_at::text AS settled_at, settled_reason,
            born_revision::text AS born_revision,
            eligibility_from_revision::text AS eligibility_from_revision,
            eligibility_changed_revision::text AS eligibility_changed_revision
       FROM code_attention_events WHERE owner_user_id = $1 ORDER BY id`, [f.ownerId]
  );
  const ownerState = await f.db.query<Record<string, unknown>>(
    `SELECT revision::text AS revision, quiet, updated_at::text AS updated_at
       FROM code_attention_owner_state WHERE owner_user_id = $1`, [f.ownerId]
  );
  const meta = await f.db.query<Record<string, unknown>>(
    `SELECT source_revision::text AS source_revision, generation::text AS generation, dirty,
            recent_unread_count::text AS recent_unread_count, valid_until::text AS valid_until
       FROM code_attention_group_cache_meta WHERE owner_user_id = $1`, [f.ownerId]
  );
  const groups = await f.db.query<Record<string, unknown>>(
    `SELECT anchor_id::text AS anchor_id, code_session_id::text AS code_session_id, kind,
            first_at::text AS first_at, last_at::text AS last_at,
            source_count::text AS source_count, unread_count::text AS unread_count,
            generation::text AS generation
       FROM code_attention_recent_groups WHERE owner_user_id = $1 ORDER BY anchor_id`, [f.ownerId]
  );
  return { events, ownerState, meta, groups };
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

/** 捕获 Fastify 结构化日志流，供故障重试/补偿证据核对固定安全字段。 */
function collectLogStream(): { stream: PassThrough; read: () => string } {
  const stream = new PassThrough();
  let text = '';
  stream.on('data', (chunk: Buffer) => { text += chunk.toString(); });
  return { stream, read: () => text };
}

function parseCapturedLogs(raw: string): Array<Record<string, unknown>> {
  return raw.split('\n').flatMap((line) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) return [];
    try { return [JSON.parse(trimmed) as Record<string, unknown>]; } catch { return []; }
  });
}

function attentionDeliveryFailureLogs(raw: string): Array<Record<string, unknown>> {
  return parseCapturedLogs(raw).filter((entry) => entry.event === 'code_attention_delivery_failed');
}

/** 检查点能力探测 SQL 的唯一标记：故障注入只拦截真实 to_regclass 探测，其余查询原样透传。 */
const LEGACY_CHECKPOINT_PROBE_MARKER = "to_regclass('public.code_attention_legacy_checkpoints')";

type ProbeFaultMode =
  | 'pass'
  | 'fail-once'
  | 'fail-persistent'
  | 'empty-once'
  | 'empty-persistent'
  | 'malformed-once'
  | 'malformed-persistent'
  | 'null-present';

type ProbeFaultHit = {
  seq: number;
  path: 'db.query' | 'poolClient.query';
  atMono: number;
  atWallMs: number;
  configuredMode: ProbeFaultMode;
  action: 'pass' | 'fail' | 'empty' | 'malformed' | 'null';
};

/**
 * 在真实查询路径注入检查点能力探测故障：
 * - PGlite 与修前旧实现走 DbContext.query；
 * - 修后 PG 有界探测走同一连接池的独立客户端 query（statement_timeout + query_timeout）。
 * 仅拦截含 to_regclass 标记的探测 SQL，首次/持续失败、空结果、格式错误或明确 null 均可单变量切换。
 */
function installLegacyCheckpointProbeFault(f: CompatFixture, initialMode: ProbeFaultMode) {
  let mode: ProbeFaultMode = initialMode;
  let onceConsumed = false;
  let seq = 0;
  const hits: ProbeFaultHit[] = [];
  const decide = (path: ProbeFaultHit['path'], configuredMode: ProbeFaultMode) => {
    let action: ProbeFaultHit['action'];
    if (configuredMode === 'fail-once' || configuredMode === 'empty-once' || configuredMode === 'malformed-once') {
      if (onceConsumed) {
        action = 'pass';
      } else {
        onceConsumed = true;
        mode = 'pass';
        action = configuredMode === 'fail-once' ? 'fail' : configuredMode === 'empty-once' ? 'empty' : 'malformed';
      }
    } else if (configuredMode === 'fail-persistent') action = 'fail';
    else if (configuredMode === 'empty-persistent') action = 'empty';
    else if (configuredMode === 'malformed-persistent') action = 'malformed';
    else if (configuredMode === 'null-present') action = 'null';
    else action = 'pass';
    hits.push({
      seq: ++seq, path, atMono: performance.now(), atWallMs: Date.now(),
      configuredMode, action,
    });
    return action;
  };
  const resolveProbeAction = (path: ProbeFaultHit['path'], sqlText: string): ProbeFaultHit['action'] | null => {
    if (!sqlText.includes(LEGACY_CHECKPOINT_PROBE_MARKER)) return null;
    return decide(path, mode);
  };
  const originalDbQuery = f.db.query.bind(f.db);
  const dbSpy = vi.spyOn(f.db, 'query').mockImplementation((async <T extends Record<string, unknown>>(
    sqlText: unknown, params?: unknown[]
  ) => {
    const text = typeof sqlText === 'string' ? sqlText : String((sqlText as { text?: unknown } | null)?.text ?? '');
    const action = resolveProbeAction('db.query', text);
    if (action === 'fail') throw new Error('simulated to_regclass probe failure');
    if (action === 'empty') return [] as T[];
    if (action === 'malformed') return [{ present: 123 }] as unknown as T[];
    if (action === 'null') return [{ present: null }] as unknown as T[];
    return originalDbQuery<T>(sqlText as string, params);
  }) as typeof f.db.query);
  const drizzleClient = (f.db.db as unknown as { $client?: { connect?: (...args: unknown[]) => unknown } }).$client;
  let poolSpy: ReturnType<typeof vi.spyOn> | null = null;
  if (f.db.driver === 'postgres' && drizzleClient && typeof drizzleClient.connect === 'function') {
    const originalConnect = drizzleClient.connect.bind(drizzleClient) as (...args: unknown[]) => any;
    poolSpy = vi.spyOn(drizzleClient as unknown as { connect: (...args: unknown[]) => unknown }, 'connect')
      .mockImplementation((...args: unknown[]) => {
        // pg-pool 内部 pool.query 走回调式 connect；仅包装无回调的独立连接借用（本探测路径）。
        if (typeof args[0] === 'function') return originalConnect(...args);
        return (async () => {
          const client = await originalConnect();
          const originalClientQuery = client.query.bind(client);
          return new Proxy(client, {
            get(target, prop) {
              if (prop === 'query') {
                return (config: unknown, values?: unknown) => {
                  const text = typeof config === 'string'
                    ? config : String((config as { text?: unknown } | null)?.text ?? '');
                  const action = resolveProbeAction('poolClient.query', text);
                  if (action === 'fail') return Promise.reject(new Error('simulated to_regclass probe failure'));
                  if (action === 'empty') return Promise.resolve({ rows: [] });
                  if (action === 'malformed') return Promise.resolve({ rows: [{ present: 123 }] });
                  if (action === 'null') return Promise.resolve({ rows: [{ present: null }] });
                  return originalClientQuery(config, values);
                };
              }
              const value = Reflect.get(target, prop, target);
              return typeof value === 'function' ? value.bind(target) : value;
            },
          });
        })();
      });
  }
  return {
    hits,
    setMode(next: ProbeFaultMode) { mode = next; if (next !== 'pass') onceConsumed = false; },
    restore() { dbSpy.mockRestore(); poolSpy?.mockRestore(); },
  };
}

/** 让旧端检查点下一拍立即可发：仅调整已存在检查点行的 published_at/valid_until，不改快照内容或版本。 */
async function resetLegacyBeat(f: CompatFixture): Promise<{ dataEpoch: string; generation: string }> {
  const epoch = await f.currentEpoch();
  await f.db.query(
    `UPDATE code_attention_legacy_checkpoints
        SET published_at = clock_timestamp() - INTERVAL '3 seconds',
            valid_until = clock_timestamp() + INTERVAL '10 seconds'
      WHERE owner_user_id = $1 AND data_epoch = $2::uuid`,
    [f.ownerId, epoch.dataEpoch]
  );
  return epoch;
}

/** 等待连接关闭；超时返回 null 供修前红例先落盘再断言。 */
function waitForCloseWithTimeout(
  ws: WebSocket,
  timeoutMs: number
): Promise<{ code: number; reason: string } | null> {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => { if (!settled) { settled = true; resolve(null); } }, timeoutMs);
    timer.unref?.();
    ws.once('close', (code: number, reason: Buffer) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, reason: reason.toString() });
    });
  });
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
      expect(applied[applied.length - 1]).toBe('0058_worker_device_bindings.sql');
      expect(applied.filter((file) => file >= '0057')).toEqual(['0057_code_attention_compat.sql', '0058_worker_device_bindings.sql']);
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
    // S23 起旧解析器会原样保留追加的 dataEpoch；S21 起旧协议帧再追加 4 个签名水位字段，此处仍严格核对完整返回形状，不接受缺失或额外字段。
    expect(parsed).toEqual({
      revision: finalRevision, affectedIds: [recentEvent], refetchAll: false,
      dataEpoch: legacyFrame.payload?.dataEpoch,
      watermark: finalRevision,
      watermarkSignature: expect.stringMatching(/^attn1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/),
      watermarkSnapshotAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
      watermarkValidUntil: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
    });
    // 旧连接没有收到中间版本逐一帧；只按检查点合并版本收到。
    expect(legacyWs.frames.some((frame) =>
      frame.type === 'code.attention.changed' && frame.payload?.revision === ignoredRevision)).toBe(false);
    expect(typeof legacyFrame.payload?.dataEpoch).toBe('string');
    expect(Array.isArray(legacyFrame.payload?.affectedIds)).toBe(true);
    const watermarkSnapshotAt = legacyFrame.payload?.watermarkSnapshotAt as string;
    const watermarkValidUntil = legacyFrame.payload?.watermarkValidUntil as string;
    expect(Number.isFinite(Date.parse(watermarkSnapshotAt))).toBe(true);
    expect(Number.isFinite(Date.parse(watermarkValidUntil))).toBe(true);
    expect(Date.parse(watermarkValidUntil)).toBeGreaterThanOrEqual(Date.parse(watermarkSnapshotAt));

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
      validateSnapshotAuthority: async () => true,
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

it('S21 真实旧 Hook 跨节拍连续更新：真实响应固定后重叠、同进程提交事件链、逐目标同版与单变量负例', async () => {
  await withCompatFixture(async (f) => {
    const { sessionId } = await f.seedSession();
    const approval = await f.seedApproval(sessionId, '30 minutes');
    await f.seedQuestion(sessionId, '30 minutes');
    await f.seedRecent(sessionId, '40 seconds');
    const legacyWs = await f.connectWs();
    const currentWs = await f.connectWs(f.ownerToken, { attentionProtocol: true });
    await f.markLegacy();
    const initial = await f.request('GET', `${attentionUrl}?limit=30`, undefined, f.ownerToken);
    expect(initial.statusCode, initial.body).toBe(200);
    const epochNow = await f.currentEpoch();
    const clockCalibration = await measureDbNodeClockCalibration(f.db);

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
    const barrierCleanup: { current: { released: boolean; release: () => void } | null } = { current: null };
    try {
      const rtl = await import('@testing-library/react');
      const React = await import('react');
      const useLegacyHook = await loadLegacyAttentionHook();
      const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
      const mono = () => performance.now();
      const wall = () => Date.now();
      const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
      const STRICT_ORDER_BASIS = 'same-process-performance.now-monotonic';
      const PREFERENCE_WRITE_SQL = /INSERT\s+INTO\s+code_attention_owner_state/i;
      const EVENTS_WRITE_SQL = /UPDATE\s+code_attention_events\s+SET\s+ignored_at/i;
      const timeoutReject = (message: string, ms: number) => new Promise<never>((_, reject) => {
        const timer = setTimeout(() => reject(new Error(message)), ms);
        timer.unref?.();
      });

      type RowState = { id: string; kind?: string; readAt?: string | null; ignoredAt?: string | null };
      type RowSnapshot = {
        pending: RowState[];
        recent: Array<{ id: string; items: RowState[] }>;
        ignored: RowState[];
      };
      type ProbeRequestSample = {
        requestId: string; roundId: number; kind: 'counts' | 'list'; view?: string;
        fetchStartedMono: number | null; fetchStartedWallMs: number | null;
        responseFirstByteMono: number | null; responseFixedMono: number | null; fetchEndedMono: number | null;
        httpStatus: number | null; rawBody: string | null; bodySha256: string | null;
        rawRevision: string | null; revision: string | null; dataEpoch: string | null;
        counts: Record<string, number> | null; rows: RowSnapshot | null;
        wrongVersionInjected: boolean; injectedDelayMs: number;
        pausedByBarrier: boolean; barrierWaitMs: number; barrierReleasedMono: number | null;
      };
      type EvictionEvidence = {
        basis: 'request-sequence' | 'newer-frame' | 'mixed-version' | 'epoch-or-permission' | 'mixed-version-watermark';
        evidence: Record<string, unknown>;
        rendersWithResponseIdentity: number;
      };
      type RoundSample = {
        id: number; roundId: string; startedMono: number; startedWallMs: number;
        triggerFrameId: string | null; triggerFrameRevision: string | null; triggerFrameReceivedMono: number | null;
        mergeDelayMs: number | null; calls: ProbeRequestSample[];
        endedMono: number | null; durationMs: number | null;
        sameRevision: boolean | null; revision: string | null;
        counts: Record<string, number> | null; rows: RowSnapshot | null; routeCountsConsistent: boolean | null;
        pausedByBarrier: boolean;
        adoptedAtMono: number | null; presentationMs: number | null; adoptedRenderId: number | null;
        countsConsistent: boolean | null; rowsConsistent: boolean | null;
        discardedReason: string | null; eviction: EvictionEvidence | null;
      };
      type LegacyFrameSample = {
        frameId: string; revision: string; receivedMono: number; receivedWallMs: number; raw: string;
        dataEpoch: string | null; parserValid: boolean;
        publish: null | {
          queryRevision: string; rowRevision: string | null; rowRevisionMatched: boolean;
          publishedAtWall: string | null; publishedAtMs: number | null; committedAt: string | null;
          observedSourceVersion: string | null; publishToReceiveMs: number | null;
        };
      };
      type CurrentFrameSample = {
        revision: string; receivedMono: number; receivedWallMs: number; dataEpoch: string | null; raw: string;
      };
      type WriteSample = {
        id: string; label: string; url: string; expectedWriteSql: string; revision: string;
        startedMono: number; startedWallMs: number; respondedMono: number; respondedWallMs: number;
        commitObservedMono: number | null; commitEvent: string; matchedWriteSql: boolean;
        commitUpperBoundMono: number; commitUpperBoundWallMs: number;
      };
      type RenderSample = {
        renderId: number; atMono: number; atWallMs: number;
        summaryRevision: string | null; summaryCounts: Record<string, number> | null;
        pageRevisions: Record<string, string | null> | null;
        pageCounts: Record<string, Record<string, number> | null> | null;
        rows: RowSnapshot | null;
        summaryObjectId: string | null; pageObjectIds: Record<string, string | null> | null;
        resolvedRoundId: number | null; identityError: string | null;
      };
      type OverlapBinding = {
        pausedRoundId: number; writeId: string; allFixedMono: number | null; releaseMono: number | null;
      };
      type ValidatorInput = {
        writes: WriteSample[];
        currentFrames: CurrentFrameSample[];
        legacyFrames: LegacyFrameSample[];
        rounds: RoundSample[];
        renders: RenderSample[];
        expectedEpoch: string;
        clockCalibration: typeof clockCalibration;
        strictOrderBasis: string;
        overlap: OverlapBinding | null;
        requireTwoLegacyFrames?: boolean;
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
      const readProbeId = (value: any): string | null => {
        const id = value && typeof value === 'object'
          ? (value as Record<string, unknown>).__s21ProbeRequestId : undefined;
        return typeof id === 'string' ? id : null;
      };

      const listeners = new Set<(event: unknown) => void>();
      const apiCalls = { counts: 0, lists: 0 };
      const rounds: RoundSample[] = [];
      const renders: RenderSample[] = [];
      const legacyReceived: LegacyFrameSample[] = [];
      const currentFramesMono: CurrentFrameSample[] = [];
      const writes: WriteSample[] = [];
      const publishLookups: Array<Promise<void>> = [];
      const requestIdIndex = new Map<string, { round: RoundSample; call: ProbeRequestSample }>();
      let lastLegacyFrame: LegacyFrameSample | null = null;
      let pendingBatch: RoundSample | null = null;
      let roundSeq = 0;
      let frameSeq = 0;
      let renderSeq = 0;
      let requestSeq = 0;
      let injectedDelayMs = 0;
      let wrongVersionCalls = 0;
      let armPauseOnNextLegacyFrame = false;
      let pauseNextRound = false;
      let barrier: null | {
        roundId: number; fixedCalls: ProbeRequestSample[];
        allFixed: Promise<void>; allFixedResolve: () => void; allFixedAtMono: number | null;
        releaseGate: Promise<void>; release: () => void; released: boolean; releaseMono: number | null;
      } = null;
      let currentOverlap: OverlapBinding | null = null;

      // 同进程 COMMIT 完成事件：包装真实 DbContext.withTransaction，只记录实际执行目标写 SQL 的事务在 COMMIT 查询完成后的时点。
      type PendingWriteTracker = {
        write: WriteSample; expectedSql: RegExp; transactionStartedMono: number | null; matched: boolean;
      };
      let pendingWrite: PendingWriteTracker | null = null;
      const originalWithTransaction = f.db.withTransaction.bind(f.db);
      const txSpy = vi.spyOn(f.db, 'withTransaction').mockImplementation((async <T>(
        fn: (tx: any) => Promise<T>
      ): Promise<T> => {
        const tracker = pendingWrite;
        const transactionStartedMono = mono();
        let matched = false;
        const result = await originalWithTransaction(async (tx) => {
          const originalTxQuery = tx.query.bind(tx);
          return fn({
            ...tx,
            query: async (sqlText: string, params?: unknown[]) => {
              if (tracker && tracker.expectedSql.test(sqlText)) {
                matched = true;
                tracker.matched = true;
                if (tracker.transactionStartedMono === null) tracker.transactionStartedMono = transactionStartedMono;
              }
              return originalTxQuery(sqlText, params);
            },
          });
        });
        if (matched && tracker) {
          tracker.write.matchedWriteSql = true;
          tracker.write.commitObservedMono = mono();
          tracker.write.commitEvent = 'withTransaction_resolved_after_COMMIT_query';
        }
        return result;
      }) as typeof f.db.withTransaction);

      const performWrite = async (
        label: string, url: string, body: object, expectedSql: RegExp
      ): Promise<WriteSample> => {
        const write: WriteSample = {
          id: `write-${writes.length + 1}`, label, url, expectedWriteSql: expectedSql.source, revision: '',
          startedMono: mono(), startedWallMs: wall(), respondedMono: 0, respondedWallMs: 0,
          commitObservedMono: null, commitEvent: 'not-observed', matchedWriteSql: false,
          commitUpperBoundMono: 0, commitUpperBoundWallMs: 0,
        };
        const tracker: PendingWriteTracker = {
          write, expectedSql, transactionStartedMono: null, matched: false,
        };
        pendingWrite = tracker;
        try {
          const res = await f.request('PATCH', url, body, f.ownerToken);
          expect(res.statusCode, res.body).toBe(200);
          write.respondedMono = mono();
          write.respondedWallMs = wall();
          write.commitUpperBoundMono = write.respondedMono;
          write.commitUpperBoundWallMs = write.respondedWallMs;
          write.revision = res.json().data.revision as string;
          const previousRevision = writes.length > 0 ? BigInt(writes[writes.length - 1]!.revision) : null;
          if (previousRevision !== null) {
            expect(BigInt(write.revision), `写 ${label} 未推进版本`).toBeGreaterThan(previousRevision);
          }
          writes.push(write);
          return write;
        } finally {
          pendingWrite = null;
        }
      };

      const createBarrier = (roundId: number) => {
        let allFixedResolve!: () => void;
        const allFixed = new Promise<void>((resolve) => { allFixedResolve = resolve; });
        let releaseResolve!: () => void;
        const releaseGate = new Promise<void>((resolve) => { releaseResolve = resolve; });
        const state = {
          roundId, fixedCalls: [] as ProbeRequestSample[],
          allFixed, allFixedResolve, allFixedAtMono: null as number | null,
          releaseGate, release: () => {
            if (!state.released) {
              state.released = true;
              releaseResolve();
            }
          },
          released: false, releaseMono: null as number | null,
        };
        return state;
      };

      const beginRound = (): RoundSample => {
        const startedMono = mono();
        const round: RoundSample = {
          id: ++roundSeq, roundId: `round-${roundSeq}`, startedMono, startedWallMs: wall(),
          triggerFrameId: lastLegacyFrame?.frameId ?? null,
          triggerFrameRevision: lastLegacyFrame?.revision ?? null,
          triggerFrameReceivedMono: lastLegacyFrame?.receivedMono ?? null,
          mergeDelayMs: lastLegacyFrame ? startedMono - lastLegacyFrame.receivedMono : null,
          calls: [], endedMono: null, durationMs: null,
          sameRevision: null, revision: null, counts: null, rows: null, routeCountsConsistent: null,
          pausedByBarrier: false,
          adoptedAtMono: null, presentationMs: null, adoptedRenderId: null,
          countsConsistent: null, rowsConsistent: null, discardedReason: null, eviction: null,
        };
        if (pauseNextRound) {
          pauseNextRound = false;
          round.pausedByBarrier = true;
          barrier = createBarrier(round.id);
          barrierCleanup.current = barrier;
        }
        rounds.push(round);
        return round;
      };

      const finalizeRound = (round: RoundSample) => {
        if (round.calls.length !== 4 || round.calls.some((call) => call.fetchEndedMono === null)) return;
        round.endedMono = Math.max(...round.calls.map((call) => call.fetchEndedMono!));
        round.durationMs = round.endedMono - round.startedMono;
        const countsCall = round.calls.find((call) => call.kind === 'counts');
        const listCalls = round.calls.filter((call) => call.kind === 'list');
        const revisions = round.calls.map((call) => call.revision)
          .filter((value): value is string => Boolean(value));
        round.revision = countsCall?.revision ?? null;
        round.sameRevision = revisions.length === 4 && revisions.every((value) => value === revisions[0]);
        round.counts = countsCall?.counts ?? null;
        round.rows = {
          pending: listCalls.find((call) => call.view === 'pending')?.rows?.pending ?? [],
          recent: listCalls.find((call) => call.view === 'recent')?.rows?.recent ?? [],
          ignored: listCalls.find((call) => call.view === 'ignored')?.rows?.ignored ?? [],
        };
        const routeCounts = round.calls.map((call) => call.counts);
        round.routeCountsConsistent = routeCounts.every((counts) => counts !== null)
          && routeCounts.every((counts) => JSON.stringify(counts) === JSON.stringify(routeCounts[0]));
      };

      const httpGetRaw = (
        path: string, call: ProbeRequestSample
      ): Promise<void> => new Promise((resolve, reject) => {
        const url = new URL(`${f.baseUrl}${path}`);
        const req = http.request({
          hostname: url.hostname,
          port: url.port,
          path: `${url.pathname}${url.search}`,
          method: 'GET',
          headers: {
            authorization: `Bearer ${f.ownerToken}`,
            'x-s21-probe-request-id': call.requestId,
          },
        }, (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => {
            if (call.responseFirstByteMono === null) call.responseFirstByteMono = mono();
            chunks.push(chunk);
          });
          res.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8');
            call.httpStatus = res.statusCode ?? null;
            call.rawBody = raw;
            call.bodySha256 = sha256(raw);
            // 真实响应体已完整固定：旧快照此刻才允许进入交回/暂停屏障。
            call.responseFixedMono = mono();
            resolve();
          });
          res.on('error', reject);
        });
        req.on('error', reject);
        call.fetchStartedMono = mono();
        call.fetchStartedWallMs = wall();
        req.end();
      });

      const callApi = async (
        round: RoundSample,
        kind: 'counts' | 'list',
        view: string | undefined,
        path: string
      ): Promise<any> => {
        const requestId = `req-${round.id}-${kind}-${view ?? 'counts'}-${++requestSeq}`;
        const call: ProbeRequestSample = {
          requestId, roundId: round.id, kind, ...(view ? { view } : {}),
          fetchStartedMono: null, fetchStartedWallMs: null,
          responseFirstByteMono: null, responseFixedMono: null, fetchEndedMono: null,
          httpStatus: null, rawBody: null, bodySha256: null,
          rawRevision: null, revision: null, dataEpoch: null, counts: null, rows: null,
          wrongVersionInjected: false, injectedDelayMs: 0,
          pausedByBarrier: false, barrierWaitMs: 0, barrierReleasedMono: null,
        };
        round.calls.push(call);
        requestIdIndex.set(requestId, { round, call });
        await httpGetRaw(path, call);
        if (call.httpStatus !== 200) {
          throw new Error(`旧 Hook 请求失败 ${call.requestId}: ${call.httpStatus} ${call.rawBody ?? ''}`);
        }
        const envelope = JSON.parse(call.rawBody!) as { data: any };
        const data = envelope.data;
        call.rawRevision = data.revision ? String(data.revision) : null;
        call.revision = call.rawRevision;
        call.dataEpoch = typeof data.dataEpoch === 'string' ? data.dataEpoch : null;
        call.counts = data.counts ?? null;
        call.rows = kind === 'list' ? rowsFromView(view ?? '', data) : null;
        if (kind === 'list' && wrongVersionCalls > 0) {
          wrongVersionCalls -= 1;
          call.wrongVersionInjected = true;
          data.revision = String(BigInt(data.revision) + 1n);
          call.revision = String(data.revision);
        }
        Object.defineProperty(data, '__s21ProbeRequestId', {
          value: requestId, enumerable: false, configurable: true,
        });
        if (injectedDelayMs > 0) {
          call.injectedDelayMs = injectedDelayMs;
          await sleep(injectedDelayMs);
        }
        if (barrier && barrier.roundId === round.id) {
          call.pausedByBarrier = true;
          barrier.fixedCalls.push(call);
          if (barrier.fixedCalls.length === 4) {
            barrier.allFixedAtMono = mono();
            barrier.allFixedResolve();
          }
          await barrier.releaseGate;
          call.barrierReleasedMono = mono();
          barrier.releaseMono = barrier.releaseMono ?? call.barrierReleasedMono;
          call.barrierWaitMs = call.barrierReleasedMono - call.responseFixedMono!;
          call.fetchEndedMono = mono();
        } else {
          call.fetchEndedMono = mono();
        }
        finalizeRound(round);
        return data;
      };

      // S22 起真实旧 Hook 改读同源页面凭证的 *Page 包装；取数仍委托原计数/列表实现，页面凭证按 AttentionPageResult 形状返回空值。
      const getCounts = async () => {
        apiCalls.counts += 1;
        const round = beginRound();
        pendingBatch = round;
        queueMicrotask(() => { if (pendingBatch === round) pendingBatch = null; });
        return callApi(round, 'counts', undefined, '/api/v1/code/attention/counts');
      };
      const listAttention = async (query: { view: string; sessionId?: string; limit?: number; cursor?: string }) => {
        apiCalls.lists += 1;
        const round = pendingBatch ?? beginRound();
        const params = new URLSearchParams({ view: query.view });
        if (query.sessionId) params.set('sessionId', query.sessionId);
        if (query.limit) params.set('limit', String(query.limit));
        if (query.cursor) params.set('cursor', query.cursor);
        return callApi(round, 'list', query.view, `/api/v1/code/attention?${params.toString()}`);
      };
      const api = {
        captureRequestIdentity: () => ({ generation: 1, token: f.ownerToken, baseUrl: f.baseUrl }),
        isRequestIdentityCurrent: () => true,
        getCodeAttentionCounts: getCounts,
        listCodeAttention: listAttention,
        getCodeAttentionCountsPage: async (_signal?: unknown, _identity?: unknown) => ({
          data: await getCounts(), pageProof: null, pageProofExpiresAt: null,
        }),
        listCodeAttentionPage: async (
          query: { view: string; sessionId?: string; limit?: number; cursor?: string },
          _signal?: unknown, _identity?: unknown,
        ) => ({
          data: await listAttention(query), pageProof: null, pageProofExpiresAt: null,
        }),
        getCodeAttentionGroup: async () => { throw new Error('group read not expected in this sample'); },
        patchCodeAttentionEvents: async () => { throw new Error('write not expected in this sample'); },
        patchCodeAttentionPreferences: async () => { throw new Error('write not expected in this sample'); },
      };

      currentWs.ws.on('message', (raw) => {
        let parsed: { type?: string; payload?: any };
        try { parsed = JSON.parse(raw.toString()) as { type?: string; payload?: any }; } catch { return; }
        if (parsed.type === 'code.attention.changed') {
          currentFramesMono.push({
            revision: String(parsed.payload?.revision ?? ''),
            receivedMono: mono(), receivedWallMs: wall(),
            dataEpoch: typeof parsed.payload?.dataEpoch === 'string' ? parsed.payload.dataEpoch : null,
            raw: raw.toString(),
          });
        }
      });

      legacyWs.ws.on('message', (raw) => {
        let parsed: { type?: string; payload?: any };
        try { parsed = JSON.parse(raw.toString()) as { type?: string; payload?: any }; } catch { return; }
        if (parsed.type === 'code.attention.changed') {
          const revision = String(parsed.payload?.revision ?? '');
          const frame: LegacyFrameSample = {
            frameId: `frame-${++frameSeq}`, revision,
            receivedMono: mono(), receivedWallMs: wall(), raw: raw.toString(),
            dataEpoch: typeof parsed.payload?.dataEpoch === 'string' ? parsed.payload.dataEpoch : null,
            parserValid: legacyParserProof({
              type: parsed.type, payload: parsed.payload, receivedAt: Date.now(), raw: raw.toString(),
            }) !== null,
            publish: null,
          };
          legacyReceived.push(frame);
          lastLegacyFrame = frame;
          if (armPauseOnNextLegacyFrame) {
            armPauseOnNextLegacyFrame = false;
            pauseNextRound = true;
          }
          // 回查可变检查点表必须带 revision 条件，确保读到的是该帧同版行；已变化则无法证明同版。
          const lookup = f.db.query<{
            revision: string; published_at: string; published_at_ms: number | string;
            committed_at: string | null; observed_source_version: string | null;
          }>(
            `SELECT revision::text AS revision,
                    to_char(published_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS published_at,
                    (EXTRACT(EPOCH FROM published_at) * 1000)::float8 AS published_at_ms,
                    snapshot->>'committedAt' AS committed_at,
                    snapshot->>'observedSourceVersion' AS observed_source_version
               FROM code_attention_legacy_checkpoints
              WHERE owner_user_id = $1 AND data_epoch = $2::uuid AND revision = $3::bigint`,
            [f.ownerId, epochNow.dataEpoch, revision]
          ).then((rows) => {
            const row = rows[0];
            frame.publish = {
              queryRevision: revision,
              rowRevision: row?.revision ?? null,
              rowRevisionMatched: row?.revision === revision,
              publishedAtWall: row?.published_at ?? null,
              publishedAtMs: row ? Number(row.published_at_ms) : null,
              committedAt: row?.committed_at ?? null,
              observedSourceVersion: row?.observed_source_version ?? null,
              publishToReceiveMs: row && Number.isFinite(Number(row.published_at_ms))
                ? frame.receivedWallMs - Number(row.published_at_ms) : null,
            };
          }).catch(() => {
            frame.publish = {
              queryRevision: revision, rowRevision: null, rowRevisionMatched: false,
              publishedAtWall: null, publishedAtMs: null, committedAt: null,
              observedSourceVersion: null, publishToReceiveMs: null,
            };
          });
          publishLookups.push(lookup.then(() => undefined));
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
        const summaryObjectId = readProbeId(value.summary);
        const pageObjectIds = pages ? {
          pending: readProbeId(pages.pending),
          recent: readProbeId(pages.recent),
          ignored: readProbeId(pages.ignored),
        } : null;
        renders.push({
          renderId: ++renderSeq, atMono: mono(), atWallMs: wall(),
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
          summaryObjectId, pageObjectIds, resolvedRoundId: null, identityError: null,
        });
        return null;
      }
      const root = rtl.render(React.createElement(LegacyHookHost));
      await rtl.waitFor(() => {
        expect(hookValue?.pages?.pending?.revision).toBeTruthy();
      }, { timeout: 5000, interval: 20 });
      await sleep(80);

      const waitForLegacyFrameAtLeast = async (revision: string, timeoutMs = 9000) => {
        let found: LegacyFrameSample | undefined;
        await vi.waitFor(() => {
          found = legacyReceived.find((frame) => BigInt(frame.revision) >= BigInt(revision));
          expect(found, `missing legacy frame covering ${revision}`).toBeDefined();
        }, { timeout: timeoutMs, interval: 20 });
        await Promise.allSettled([...publishLookups]);
        return found!;
      };
      const waitForHookRevision = async (minRevision: string, timeoutMs = 9000) => {
        await rtl.waitFor(() => {
          expect(hookValue?.pages).toBeTruthy();
          expect(BigInt(hookValue.summary!.revision)).toBeGreaterThanOrEqual(BigInt(minRevision));
          expect(hookValue.pages!.pending!.revision).toBe(hookValue.summary!.revision);
          expect(hookValue.pages!.recent!.revision).toBe(hookValue.summary!.revision);
          expect(hookValue.pages!.ignored!.revision).toBe(hookValue.summary!.revision);
        }, { timeout: timeoutMs, interval: 20 });
        await sleep(40);
      };
      const waitForAllRoundsEnded = async () => {
        await vi.waitFor(() => {
          expect(rounds.length).toBeGreaterThan(0);
          expect(rounds.every((round) => round.endedMono !== null)).toBe(true);
        }, { timeout: 9000, interval: 20 });
      };

      const attributeAdoptions = () => {
        for (const render of [...renders].sort((left, right) => left.atMono - right.atMono)) {
          render.identityError = null;
          render.resolvedRoundId = null;
          const pageIds = render.pageObjectIds;
          const hasAnyPageId = Boolean(pageIds && Object.values(pageIds).some((id) => id !== null));
          if (render.summaryObjectId === null) {
            if (render.summaryRevision !== null) render.identityError = 'summary-object-id-missing';
            else if (hasAnyPageId) render.identityError = 'page-object-id-without-summary';
            continue;
          }
          const summaryEntry = requestIdIndex.get(render.summaryObjectId);
          if (!summaryEntry || summaryEntry.call.kind !== 'counts') {
            render.identityError = `summary-request-not-found:${render.summaryObjectId}`;
            continue;
          }
          const round = summaryEntry.round;
          if (!pageIds) {
            render.identityError = 'page-object-ids-missing';
            continue;
          }
          let pageError: string | null = null;
          for (const view of ['pending', 'recent', 'ignored'] as const) {
            const id = pageIds[view];
            if (!id) { pageError = `page-object-id-missing:${view}`; break; }
            const entry = requestIdIndex.get(id);
            if (!entry || entry.round.id !== round.id || entry.call.kind !== 'list' || entry.call.view !== view) {
              pageError = `page-request-mismatch:${view}:${id}`;
              break;
            }
          }
          if (pageError) {
            render.identityError = pageError;
            continue;
          }
          render.resolvedRoundId = round.id;
        }
        const sortedRenders = [...renders].sort((left, right) => left.atMono - right.atMono);
        for (const render of sortedRenders) {
          if (render.identityError || render.resolvedRoundId === null) continue;
          const round = rounds.find((item) => item.id === render.resolvedRoundId);
          if (!round || round.adoptedAtMono !== null || round.endedMono === null) continue;
          round.adoptedAtMono = render.atMono;
          round.presentationMs = render.atMono - round.endedMono;
          round.adoptedRenderId = render.renderId;
          round.countsConsistent = Boolean(round.counts
            && JSON.stringify(render.summaryCounts) === JSON.stringify(round.counts)
            && render.pageCounts
            && Object.values(render.pageCounts).every((counts) =>
              JSON.stringify(counts) === JSON.stringify(round.counts)));
          round.rowsConsistent = Boolean(round.rows
            && JSON.stringify(render.rows) === JSON.stringify(round.rows));
        }
        for (const round of rounds) {
          if (round.endedMono === null) continue;
          if (round.adoptedAtMono !== null) {
            round.discardedReason = null;
            round.eviction = null;
            continue;
          }
          const rendersWithResponseIdentity = renders.filter((render) => render.resolvedRoundId === round.id).length;
          if (round.sameRevision === false) {
            round.discardedReason = 'mixed-version-response';
            round.eviction = null;
            continue;
          }
          const newerRound = rounds.find((other) => other.id > round.id
            && other.startedMono > round.startedMono
            && other.startedMono < round.endedMono!);
          if (newerRound) {
            round.discardedReason = 'superseded-by-request-sequence-change';
            round.eviction = {
              basis: 'request-sequence',
              evidence: {
                newerRoundId: newerRound.id,
                newerRoundStartedMono: newerRound.startedMono,
                oldRoundEndedMono: round.endedMono,
                oldResponseDeliveredMono: Math.max(...round.calls.map((call) => call.fetchEndedMono ?? 0)),
                rendersWithResponseIdentity,
              },
              rendersWithResponseIdentity,
            };
            continue;
          }
          const newerFrame = legacyReceived.find((frame) => frame.receivedMono >= round.startedMono
            && frame.receivedMono < round.endedMono!
            && round.revision !== null && BigInt(frame.revision) > BigInt(round.revision));
          if (newerFrame) {
            round.discardedReason = 'superseded-by-newer-frame-revision';
            round.eviction = {
              basis: 'newer-frame',
              evidence: {
                frameId: newerFrame.frameId,
                frameRevision: newerFrame.revision,
                frameReceivedMono: newerFrame.receivedMono,
                roundRevision: round.revision,
                oldRoundEndedMono: round.endedMono,
                rendersWithResponseIdentity,
              },
              rendersWithResponseIdentity,
            };
            continue;
          }
          // 混版轮把旧 Hook 本地水位抬高后，紧随的干净重试轮可能因 revision < 本地水位被客户端丢弃。
          const mixedWatermarkRound = round.revision === null ? undefined : rounds.find((other) =>
            other.id < round.id && other.sameRevision === false
            && other.calls.some((call) => call.revision !== null
              && BigInt(call.revision) > BigInt(round.revision!)));
          if (mixedWatermarkRound) {
            const bumpedRevision = mixedWatermarkRound.calls
              .map((call) => call.revision)
              .filter((value): value is string => value !== null)
              .sort((left, right) => (BigInt(left) > BigInt(right) ? -1 : 1))[0] ?? null;
            round.discardedReason = 'superseded-by-mixed-version-watermark';
            round.eviction = {
              basis: 'mixed-version-watermark',
              evidence: {
                mixedRoundId: mixedWatermarkRound.id,
                mixedRevisionSeen: bumpedRevision,
                roundRevision: round.revision,
                oldRoundEndedMono: round.endedMono,
                rendersWithResponseIdentity,
              },
              rendersWithResponseIdentity,
            };
            continue;
          }
          round.discardedReason = 'not-adopted';
          round.eviction = null;
        }
      };

      const collectContinuousViolations = (input: ValidatorInput): string[] => {
        const violations: string[] = [];
        const requestIds = new Set<string>();
        const callIndex = new Map<string, { roundId: number; kind: string; view?: string }>();
        for (const round of input.rounds) {
          for (const call of round.calls) {
            if (!call.requestId || requestIds.has(call.requestId)) {
              violations.push(`request-id-duplicate:${round.id}:${call.requestId}`);
            }
            requestIds.add(call.requestId);
            callIndex.set(call.requestId, { roundId: round.id, kind: call.kind, ...(call.view ? { view: call.view } : {}) });
          }
        }
        for (const render of input.renders) {
          let identityError: string | null = render.identityError;
          const pageIds = render.pageObjectIds;
          const hasAnyPageId = Boolean(pageIds && Object.values(pageIds).some((id) => id !== null));
          if (!identityError) {
            if (render.summaryObjectId === null) {
              if (render.summaryRevision !== null) identityError = 'summary-object-id-missing';
              else if (hasAnyPageId) identityError = 'page-object-id-without-summary';
            } else {
              const summary = callIndex.get(render.summaryObjectId);
              if (!summary || summary.kind !== 'counts') {
                identityError = `summary-request-not-found:${render.summaryObjectId}`;
              } else if (!pageIds) {
                identityError = 'page-object-ids-missing';
              } else {
                if (render.resolvedRoundId !== null && render.resolvedRoundId !== summary.roundId) {
                  identityError = `resolved-round-mismatch:${render.resolvedRoundId}:${summary.roundId}`;
                }
                for (const view of ['pending', 'recent', 'ignored'] as const) {
                  if (identityError) break;
                  const id = pageIds[view];
                  if (!id) { identityError = `page-object-id-missing:${view}`; break; }
                  const entry = callIndex.get(id);
                  if (!entry || entry.roundId !== summary.roundId || entry.kind !== 'list' || entry.view !== view) {
                    identityError = `page-request-mismatch:${view}:${id}`;
                  }
                }
              }
            }
          }
          if (identityError) {
            violations.push(`render-identity-unmatched:${render.renderId}:${identityError}`);
          }
        }
        if (!input.clockCalibration || input.clockCalibration.sampleCount < 5
            || !(input.clockCalibration.errorBoundMs <= 650)) {
          violations.push(`clock-error-bound-exceeds-reserve:${input.clockCalibration?.errorBoundMs}`);
        }
        if (input.strictOrderBasis !== STRICT_ORDER_BASIS) {
          violations.push('clock-error-does-not-support-strict-order');
        }
        if (input.requireTwoLegacyFrames && input.legacyFrames.length < 2) {
          violations.push('insufficient-legacy-frames');
        }
        for (let index = 1; index < input.legacyFrames.length; index += 1) {
          const gap = input.legacyFrames[index]!.receivedMono - input.legacyFrames[index - 1]!.receivedMono;
          if (gap < ATTENTION_LEGACY_CHECKPOINT_INTERVAL_MS - 150) {
            violations.push(`legacy-checkpoint-interval-violation:${gap.toFixed(2)}`);
          }
        }
        const firstFrameAt = input.legacyFrames.reduce(
          (min, frame) => Math.min(min, frame.receivedMono), Number.POSITIVE_INFINITY);
        for (const round of input.rounds) {
          const counts = round.calls.filter((call) => call.kind === 'counts');
          const lists = round.calls.filter((call) => call.kind === 'list');
          const views = lists.map((call) => call.view).sort();
          if (counts.length !== 1 || lists.length !== 3
              || JSON.stringify(views) !== JSON.stringify(['ignored', 'pending', 'recent'])) {
            violations.push(`round-route-set-invalid:${round.id}`);
          }
          for (const call of round.calls) {
            if (call.fetchStartedMono === null) violations.push(`key-time-missing:${round.id}:${call.requestId}:fetchStarted`);
            if (call.responseFixedMono === null) violations.push(`response-not-fixed:${round.id}:${call.requestId}`);
            if (call.fetchEndedMono === null) violations.push(`fetch-not-ended:${round.id}:${call.requestId}`);
            if (call.revision === null) violations.push(`key-time-missing:${round.id}:${call.requestId}:revision`);
            if (call.dataEpoch && call.dataEpoch !== input.expectedEpoch) {
              violations.push(`wrong-data-epoch:${round.id}:${call.requestId}`);
            }
            if (call.fetchStartedMono !== null && call.responseFixedMono !== null
                && call.responseFixedMono < call.fetchStartedMono) {
              violations.push(`fetch-response-order-invalid:${round.id}:${call.requestId}`);
            }
            if (call.responseFixedMono !== null && call.fetchEndedMono !== null
                && call.fetchEndedMono < call.responseFixedMono) {
              violations.push(`fetch-end-before-fixed:${round.id}:${call.requestId}`);
            }
          }
          if (round.endedMono === null || round.durationMs === null) {
            violations.push(`round-not-ended:${round.id}`);
            continue;
          }
          const countsCall = round.calls.find((call) => call.kind === 'counts');
          const callRevisions = round.calls.map((call) => call.revision)
            .filter((value): value is string => Boolean(value));
          const computedSameRevision = callRevisions.length === 4
            && callRevisions.every((value) => value === callRevisions[0]);
          if (!computedSameRevision || round.sameRevision === false) {
            violations.push(`mixed-version-response:${round.id}`);
          }
          if (round.revision !== (countsCall?.revision ?? null)) {
            violations.push(`round-revision-mismatch:${round.id}`);
          }
          const callCounts = round.calls.map((call) => call.counts);
          const computedCountsConsistent = callCounts.length === 4
            && callCounts.every((counts) => counts !== null)
            && callCounts.every((counts) => JSON.stringify(counts) === JSON.stringify(callCounts[0]));
          if (!computedCountsConsistent || round.routeCountsConsistent === false) {
            violations.push(`route-counts-mismatch:${round.id}`);
          }
          if (round.durationMs > 1_400) violations.push(`fetch-round-budget:${round.id}:${round.durationMs.toFixed(2)}`);
          if (round.durationMs > 800) violations.push(`legacy-four-get-budget:${round.id}:${round.durationMs.toFixed(2)}`);
          if (round.triggerFrameId !== null) {
            const frame = input.legacyFrames.find((item) => item.frameId === round.triggerFrameId);
            if (!frame) {
              violations.push(`trigger-frame-missing:${round.id}:${round.triggerFrameId}`);
            } else {
              if (frame.revision !== round.triggerFrameRevision) {
                violations.push(`trigger-frame-revision-mismatch:${round.id}`);
              }
              if (round.triggerFrameReceivedMono === null || round.triggerFrameReceivedMono > round.startedMono) {
                violations.push(`trigger-frame-not-in-window:${round.id}`);
              }
              if (round.mergeDelayMs === null || round.mergeDelayMs < 0 || round.mergeDelayMs > 250) {
                violations.push(`frontend-merge-budget:${round.id}:${round.mergeDelayMs}`);
              }
              // 旧 GET 窗口内四路同版即可；若窗口复核发现 quiet/到期等变化，会按权威事实重建到更新版本。
              if (round.triggerFrameRevision === null || round.revision === null
                  || !(BigInt(round.revision) >= BigInt(round.triggerFrameRevision))) {
                violations.push(`round-revision-behind-frame:${round.id}`);
              }
            }
          } else if (round.startedMono > firstFrameAt) {
            violations.push(`trigger-frame-missing:${round.id}`);
          }
          if (round.adoptedAtMono === null) {
            if (round.sameRevision !== false) {
              if (!round.eviction) {
                violations.push(`unaccounted-cycle:${round.id}`);
              } else {
                if (round.eviction.rendersWithResponseIdentity !== 0) {
                  violations.push(`evicted-round-rendered:${round.id}`);
                }
                if (!round.eviction.evidence || Object.keys(round.eviction.evidence).length === 0) {
                  violations.push(`eviction-evidence-missing:${round.id}`);
                }
              }
            }
          } else {
            if (round.presentationMs === null || round.presentationMs < 0 || round.presentationMs > 500) {
              violations.push(`final-presentation-budget:${round.id}:${round.presentationMs}`);
            }
            if (round.countsConsistent !== true) violations.push(`counts-mismatch:${round.id}`);
            if (round.rowsConsistent !== true) violations.push(`rows-mismatch:${round.id}`);
            if (round.adoptedRenderId === null) violations.push(`render-identity-missing:${round.id}`);
          }
        }
        for (const frame of input.legacyFrames) {
          if (!frame.parserValid) violations.push(`legacy-frame-unparseable:${frame.frameId}`);
          if (frame.dataEpoch !== input.expectedEpoch) {
            violations.push(`legacy-frame-epoch-mismatch:${frame.frameId}`);
          }
          if (!frame.publish) {
            violations.push(`legacy-frame-publish-evidence-missing:${frame.frameId}`);
          } else {
            if (!frame.publish.rowRevisionMatched) {
              violations.push(`legacy-frame-row-mutated:${frame.frameId}:${frame.revision}`);
            }
            if (frame.publish.publishToReceiveMs === null) {
              violations.push(`legacy-frame-publish-time-missing:${frame.frameId}`);
            } else if (frame.publish.publishToReceiveMs > 250) {
              violations.push(`legacy-publish-to-receive:${frame.revision}:${frame.publish.publishToReceiveMs.toFixed(2)}`);
            }
            if (frame.publish.observedSourceVersion === null) {
              violations.push(`legacy-frame-observed-missing:${frame.frameId}`);
            }
          }
        }
        for (const write of input.writes) {
          if (write.commitObservedMono === null) {
            violations.push(`missing-commit-evidence:${write.id}`);
          } else {
            if (write.commitObservedMono < write.startedMono) {
              violations.push(`commit-before-request:${write.id}`);
            }
            if (write.commitUpperBoundMono < write.commitObservedMono) {
              violations.push(`commit-upper-bound-invalid:${write.id}`);
            }
          }
          const current = input.currentFrames.find((frame) => frame.revision === write.revision);
          if (!current) {
            violations.push(`current-frame-missing:${write.revision}`);
          } else {
            if (current.dataEpoch !== input.expectedEpoch) {
              violations.push(`current-frame-epoch-mismatch:${write.revision}`);
            }
            const latency = current.receivedMono - write.startedMono;
            if (latency > 800) {
              violations.push(`current-publish-budget:${write.revision}:${latency.toFixed(2)}`);
            }
          }
          const covering = input.legacyFrames
            .filter((frame) => frame.parserValid && frame.dataEpoch === input.expectedEpoch
              && BigInt(frame.revision) >= BigInt(write.revision)
              && frame.publish?.rowRevisionMatched === true
              && frame.publish.observedSourceVersion !== null
              && BigInt(frame.publish.observedSourceVersion) >= BigInt(write.revision))
            .sort((left, right) => (BigInt(left.revision) < BigInt(right.revision) ? -1 : 1))[0];
          if (!covering) {
            violations.push(`legacy-target-frame-missing:${write.revision}`);
          } else {
            if (covering.publish === null || covering.publish.publishToReceiveMs === null) {
              violations.push(`legacy-frame-publish-evidence-missing:${covering.frameId}`);
            } else if (covering.publish.publishToReceiveMs > 250) {
              violations.push(`legacy-publish-to-receive:${covering.revision}:${covering.publish.publishToReceiveMs.toFixed(2)}`);
            }
            if (write.commitObservedMono !== null && covering.receivedMono < write.commitObservedMono) {
              violations.push(`legacy-frame-before-commit:${write.revision}:${covering.frameId}`);
            }
          }
        }
        if (input.overlap) {
          const round = input.rounds.find((item) => item.id === input.overlap!.pausedRoundId);
          const write = input.writes.find((item) => item.id === input.overlap!.writeId);
          if (!round || !write) {
            violations.push(`overlap-binding-missing:${input.overlap.pausedRoundId}:${input.overlap.writeId}`);
          } else {
            if (!round.pausedByBarrier) violations.push(`barrier-bypassed:${round.id}`);
            const pausedCalls = round.calls.filter((call) => call.pausedByBarrier);
            if (pausedCalls.length !== 4
                || pausedCalls.some((call) => call.fetchStartedMono === null
                  || call.responseFixedMono === null || call.fetchEndedMono === null)) {
              violations.push(`overlap-response-not-fixed:${round.id}`);
            } else {
              const fixedTimes = pausedCalls.map((call) => call.responseFixedMono!);
              const maxFixed = Math.max(...fixedTimes);
              const minFixed = Math.min(...fixedTimes);
              const minEnded = Math.min(...pausedCalls.map((call) => call.fetchEndedMono!));
              if (round.endedMono === null || round.endedMono <= maxFixed) {
                violations.push(`barrier-not-released:${round.id}`);
              }
              if (write.commitObservedMono === null) {
                violations.push(`overlap-missing-commit-event:${write.id}`);
              } else {
                if (!(minFixed < write.commitObservedMono)) {
                  violations.push(`write-before-old-snapshot-fixed:${write.id}`);
                }
                if (!(write.commitObservedMono < minEnded)) {
                  violations.push(`overlap-commit-after-fetch-end:${round.id}`);
                }
                if (!(write.startedMono > maxFixed)) {
                  violations.push(`write-before-all-four-fixed:${write.id}`);
                }
              }
              if (round.revision === null || !(BigInt(round.revision) < BigInt(write.revision))) {
                violations.push(`overlap-old-not-older:${round.id}`);
              }
              const callIds = new Set(pausedCalls.map((call) => call.requestId));
              if (callIds.size !== 4 || round.calls.filter((call) => callIds.has(call.requestId)).length !== 4) {
                violations.push(`overlap-request-id-binding-invalid:${round.id}`);
              }
            }
          }
        }
        if (!input.rounds.some((round) => round.adoptedAtMono !== null)) {
          violations.push('missing-adopted-presentation');
        }
        return violations;
      };

      const cloneState = (): ValidatorInput => JSON.parse(JSON.stringify({
        writes, currentFrames: currentFramesMono, legacyFrames: legacyReceived,
        rounds, renders, expectedEpoch: epochNow.dataEpoch, clockCalibration,
        strictOrderBasis: STRICT_ORDER_BASIS, overlap: currentOverlap,
      })) as ValidatorInput;

      const budgetThresholdsMs = {
        frontendMerge: 250, publishIncludingOutboxAndWs: 800, legacyPublishToReceive: 250,
        legacyFourGet: 800, fetchRound: 1_400, finalPresentation: 500,
        clockUncertaintyReserve: 650, legacyCheckpointInterval: ATTENTION_LEGACY_CHECKPOINT_INTERVAL_MS,
      };
      const buildCoverageEvidence = (input: ValidatorInput) => {
        const writeCoverage = input.writes.map((write) => {
          const covering = input.legacyFrames
            .filter((frame) => frame.parserValid && frame.dataEpoch === input.expectedEpoch
              && BigInt(frame.revision) >= BigInt(write.revision)
              && frame.publish?.rowRevisionMatched === true
              && frame.publish.observedSourceVersion !== null
              && BigInt(frame.publish.observedSourceVersion) >= BigInt(write.revision))
            .sort((left, right) => (BigInt(left.revision) < BigInt(right.revision) ? -1 : 1))[0] ?? null;
          return {
            writeId: write.id, label: write.label, revision: write.revision,
            commitObservedMono: write.commitObservedMono, commitEvent: write.commitEvent,
            commitUpperBoundMono: write.commitUpperBoundMono,
            coveringLegacyFrameId: covering?.frameId ?? null,
            coveringLegacyRevision: covering?.revision ?? null,
            coveringObservedSourceVersion: covering?.publish?.observedSourceVersion ?? null,
            coveringRowRevisionMatched: covering?.publish?.rowRevisionMatched ?? false,
            coveringPublishedAtWall: covering?.publish?.publishedAtWall ?? null,
            coveringPublishToReceiveMs: covering?.publish?.publishToReceiveMs ?? null,
            coverageBasis: covering
              ? 'frame.revision>=write.revision && frame.publish.observedSourceVersion>=write.revision && frame.dataEpoch==expectedEpoch && rowRevisionMatched'
              : 'missing',
          };
        });
        const frameCoverage = input.legacyFrames.map((frame) => {
          const observedSourceVersion = frame.publish?.observedSourceVersion ?? null;
          const coveredWriteRevisions = input.writes
            .filter((write) => BigInt(frame.revision) >= BigInt(write.revision)
              && observedSourceVersion !== null
              && BigInt(observedSourceVersion) >= BigInt(write.revision))
            .map((write) => write.revision);
          return {
            frameId: frame.frameId, revision: frame.revision, dataEpoch: frame.dataEpoch,
            receivedMono: frame.receivedMono, receivedWallMs: frame.receivedWallMs,
            observedSourceVersion: frame.publish?.observedSourceVersion ?? null,
            committedAt: frame.publish?.committedAt ?? null,
            publishedAtWall: frame.publish?.publishedAtWall ?? null,
            publishToReceiveMs: frame.publish?.publishToReceiveMs ?? null,
            rowRevisionMatched: frame.publish?.rowRevisionMatched ?? false,
            parserValid: frame.parserValid,
            coveredWriteRevisions,
            merged: coveredWriteRevisions.length > 1,
          };
        });
        const adoptions = input.rounds.map((round) => ({
          roundId: round.id, revision: round.revision, triggerFrameId: round.triggerFrameId,
          triggerFrameRevision: round.triggerFrameRevision, mergeDelayMs: round.mergeDelayMs,
          durationMs: round.durationMs, adoptedAtMono: round.adoptedAtMono, adoptedRenderId: round.adoptedRenderId,
          presentationMs: round.presentationMs, countsConsistent: round.countsConsistent,
          rowsConsistent: round.rowsConsistent, discardedReason: round.discardedReason,
          eviction: round.eviction, callRequestIds: round.calls.map((call) => call.requestId),
          pausedByBarrier: round.pausedByBarrier, rows: round.rows, counts: round.counts,
        }));
        return { writeCoverage, frameCoverage, adoptions };
      };
      const baseEvidence = () => ({
        clockCalibration,
        budgetThresholdsMs,
        strictOrderBasis: STRICT_ORDER_BASIS,
        commitEvidenceSemantics: 'commitObservedMono = same-process performance.now() when real DbContext.withTransaction resolves after PostgreSQL COMMIT query completion (PGlite client.transaction commit); commitUpperBoundMono = HTTP response time recorded separately and never used as strict commit point',
        expectedEpoch: epochNow.dataEpoch,
        transport: 'real-loopback-HTTP + real-loopback-WebSocket + real React/jsdom legacy Hook',
        database: usesPostgres ? 'postgres' : 'pglite',
      });
      const legacyFrameSpacings = (frames: LegacyFrameSample[]) => frames.slice(1).map((frame, index) =>
        frame.receivedMono - frames[index]!.receivedMono);
      const currentMaxFromRequestStart = (writesSlice: WriteSample[]) => Math.max(...writesSlice.map((write) => {
        const frame = currentFramesMono.find((item) => item.revision === write.revision);
        return frame ? frame.receivedMono - write.startedMono : Number.MAX_SAFE_INTEGER;
      }));

      // ===== 阶段 1：无注入性能样本（真实旧 Hook、连续写入、无屏障，完整耗时预算） =====
      for (let index = 0; index < 6; index += 1) {
        await performWrite(`perf-pref-${index}`, `${attentionUrl}/preferences`, { quiet: index % 2 === 0 }, PREFERENCE_WRITE_SQL);
        await performWrite(`perf-events-${index}`, `${attentionUrl}/events`, {
          action: index % 2 === 0 ? 'ignore' : 'unignore', ids: [approval.eventId],
        }, EVENTS_WRITE_SQL);
        await sleep(420);
      }
      const perfFinalRevision = writes[writes.length - 1]!.revision;
      await waitForLegacyFrameAtLeast(perfFinalRevision, 9000);
      await waitForHookRevision(perfFinalRevision, 9000);
      await waitForAllRoundsEnded();
      attributeAdoptions();
      const perfState = cloneState();
      perfState.requireTwoLegacyFrames = true;
      const perfViolations = collectContinuousViolations(perfState);
      expect(perfViolations, JSON.stringify(perfViolations)).toEqual([]);
      expect(rounds.every((round) => round.durationMs !== null && round.durationMs <= 800)).toBe(true);
      expect(rounds.filter((round) => round.adoptedAtMono !== null).every((round) =>
        round.presentationMs !== null && round.presentationMs <= 500)).toBe(true);
      expect(legacyReceived.length).toBeGreaterThanOrEqual(2);
      recordEvidence('continuous-hook-performance', {
        ...baseEvidence(),
        ...buildCoverageEvidence(perfState),
        phase: 'no-injection-performance',
        initialRevision: initial.json().data.revision,
        finalRevision: perfFinalRevision,
        writes: writes.map((write) => ({ ...write })),
        legacyFrames: legacyReceived,
        legacyFrameSpacingsMs: legacyFrameSpacings(legacyReceived),
        currentFrames: currentFramesMono,
        currentMaxFromRequestStartMs: currentMaxFromRequestStart(writes),
        cycles: rounds,
        renders,
        hookRenderedRevision: hookValue.summary.revision,
        hookCounts: hookValue.summary.counts,
        hookApiCalls: apiCalls,
        budgetViolations: perfViolations,
        renderCount: renders.length,
      });

      // ===== 阶段 2：强制重叠因果样本（四路旧响应固定后暂停交回，真实写入提交后释放；不扣等待） =====
      await waitForAllRoundsEnded();
      await sleep(150);
      currentOverlap = null;
      barrier = null;
      armPauseOnNextLegacyFrame = true;
      const forcedPre = await performWrite('forced-pre', `${attentionUrl}/preferences`, { quiet: true }, PREFERENCE_WRITE_SQL);
      await waitForLegacyFrameAtLeast(forcedPre.revision, 9000);
      await vi.waitFor(() => { expect(barrier).not.toBeNull(); }, { timeout: 5000, interval: 10 });
      const forcedBarrier = barrier!;
      await Promise.race([forcedBarrier.allFixed, timeoutReject('强制重叠样本四路旧响应未全部固定', 8000)]);
      expect(forcedBarrier.fixedCalls).toHaveLength(4);
      expect(new Set(forcedBarrier.fixedCalls.map((call) => call.requestId)).size).toBe(4);
      const forcedAllFixedMono = Math.max(...forcedBarrier.fixedCalls.map((call) => call.responseFixedMono!));
      const duringRead = await performWrite('during-read', `${attentionUrl}/preferences`, { quiet: false }, PREFERENCE_WRITE_SQL);
      expect(duringRead.commitObservedMono, '写事务必须取得真实 COMMIT 完成事件').not.toBeNull();
      expect(duringRead.startedMono).toBeGreaterThan(forcedAllFixedMono);
      expect(duringRead.commitObservedMono!).toBeGreaterThan(forcedAllFixedMono);
      forcedBarrier.release();
      const forcedPausedRound = rounds.find((round) => round.id === forcedBarrier.roundId)!;
      await vi.waitFor(() => { expect(forcedPausedRound.endedMono).not.toBeNull(); }, { timeout: 5000, interval: 10 });
      currentOverlap = {
        pausedRoundId: forcedBarrier.roundId,
        writeId: duringRead.id,
        allFixedMono: forcedBarrier.allFixedAtMono,
        releaseMono: forcedBarrier.releaseMono,
      };
      for (const call of forcedPausedRound.calls) {
        expect(call.pausedByBarrier).toBe(true);
        expect(call.fetchStartedMono!).toBeLessThan(call.responseFixedMono!);
        expect(call.responseFixedMono!).toBeLessThan(duringRead.commitObservedMono!);
        expect(duringRead.commitObservedMono!).toBeLessThan(call.fetchEndedMono!);
      }
      expect(BigInt(forcedPausedRound.revision!)).toBeLessThan(BigInt(duringRead.revision));
      await performWrite('forced-after-1', `${attentionUrl}/events`, {
        action: 'ignore', ids: [approval.eventId],
      }, EVENTS_WRITE_SQL);
      await performWrite('forced-after-2', `${attentionUrl}/preferences`, { quiet: true }, PREFERENCE_WRITE_SQL);
      await sleep(420);
      const forcedFinalRevision = writes[writes.length - 1]!.revision;
      await waitForLegacyFrameAtLeast(forcedFinalRevision, 9000);
      await waitForHookRevision(forcedFinalRevision, 9000);
      await waitForAllRoundsEnded();
      attributeAdoptions();
      const forcedState = cloneState();
      forcedState.requireTwoLegacyFrames = true;
      const forcedViolations = collectContinuousViolations(forcedState);
      expect(forcedViolations, JSON.stringify(forcedViolations)).toEqual([]);
      recordEvidence('continuous-hook-forced-overlap', {
        ...baseEvidence(),
        ...buildCoverageEvidence(forcedState),
        phase: 'forced-overlap-causal',
        initialRevision: initial.json().data.revision,
        finalRevision: forcedFinalRevision,
        writes: writes.map((write) => ({ ...write })),
        legacyFrames: legacyReceived,
        legacyFrameSpacingsMs: legacyFrameSpacings(legacyReceived),
        currentFrames: currentFramesMono,
        currentMaxFromRequestStartMs: currentMaxFromRequestStart(writes),
        overlap: {
          ...currentOverlap,
          pausedRoundId: forcedBarrier.roundId,
          pausedRoundRevision: forcedPausedRound.revision,
          pausedRoundDurationMs: forcedPausedRound.durationMs,
          pausedRoundCalls: forcedPausedRound.calls,
          writeRevision: duringRead.revision,
          writeCommitObservedMono: duringRead.commitObservedMono,
          writeCommitUpperBoundMono: duringRead.commitUpperBoundMono,
          pausedRoundAdopted: forcedPausedRound.adoptedAtMono !== null,
          pausedRoundEviction: forcedPausedRound.eviction,
        },
        cycles: rounds,
        renders,
        hookRenderedRevision: hookValue.summary.revision,
        hookCounts: hookValue.summary.counts,
        hookApiCalls: apiCalls,
        budgetViolations: forcedViolations,
        renderCount: renders.length,
      });

      // ===== 阶段 3：强制跨帧淘汰对照（旧响应阻塞到后一轮启动，旧响应实际未采纳；报告完整耗时超窗） =====
      await waitForAllRoundsEnded();
      await sleep(150);
      currentOverlap = null;
      barrier = null;
      armPauseOnNextLegacyFrame = true;
      const evictPre = await performWrite('evict-pre', `${attentionUrl}/preferences`, { quiet: false }, PREFERENCE_WRITE_SQL);
      await waitForLegacyFrameAtLeast(evictPre.revision, 9000);
      await vi.waitFor(() => { expect(barrier).not.toBeNull(); }, { timeout: 5000, interval: 10 });
      const evictBarrier = barrier!;
      await Promise.race([evictBarrier.allFixed, timeoutReject('淘汰对照四路旧响应未全部固定', 8000)]);
      const evictPausedRoundId = evictBarrier.roundId;
      const evictWrite = await performWrite('evict-write', `${attentionUrl}/preferences`, { quiet: true }, PREFERENCE_WRITE_SQL);
      expect(evictWrite.commitObservedMono).not.toBeNull();
      await waitForLegacyFrameAtLeast(evictWrite.revision, 9000);
      await waitForHookRevision(evictWrite.revision, 9000);
      await vi.waitFor(() => {
        const newer = rounds.find((round) => round.id > evictPausedRoundId
          && round.endedMono !== null && round.revision !== null
          && BigInt(round.revision) >= BigInt(evictWrite.revision));
        expect(newer, '淘汰对照未出现后一轮').toBeDefined();
      }, { timeout: 8000, interval: 20 });
      evictBarrier.release();
      const evictPausedRound = rounds.find((round) => round.id === evictPausedRoundId)!;
      await vi.waitFor(() => { expect(evictPausedRound.endedMono).not.toBeNull(); }, { timeout: 5000, interval: 10 });
      await sleep(80);
      attributeAdoptions();
      currentOverlap = {
        pausedRoundId: evictPausedRoundId,
        writeId: evictWrite.id,
        allFixedMono: evictBarrier.allFixedAtMono,
        releaseMono: evictBarrier.releaseMono,
      };
      const evictionState = cloneState();
      const evictionViolations = collectContinuousViolations(evictionState);
      const expectedEvictionViolations = [
        `fetch-round-budget:${evictPausedRoundId}:${evictPausedRound.durationMs!.toFixed(2)}`,
        `legacy-four-get-budget:${evictPausedRoundId}:${evictPausedRound.durationMs!.toFixed(2)}`,
      ].sort();
      expect([...evictionViolations].sort()).toEqual(expectedEvictionViolations);
      expect(evictPausedRound.adoptedAtMono).toBeNull();
      expect(evictPausedRound.eviction?.basis).toBe('request-sequence');
      expect(evictPausedRound.eviction?.rendersWithResponseIdentity).toBe(0);
      expect(evictPausedRound.eviction?.evidence.newerRoundStartedMono as number).toBeLessThan(evictPausedRound.endedMono!);
      expect(evictPausedRound.durationMs!).toBeGreaterThan(1400);
      const newerEvictRound = rounds.find((round) => round.id > evictPausedRoundId
        && round.revision === evictWrite.revision)!;
      expect(newerEvictRound.adoptedAtMono).not.toBeNull();
      expect(newerEvictRound.durationMs!).toBeLessThanOrEqual(800);
      expect(newerEvictRound.presentationMs!).toBeLessThanOrEqual(500);
      recordEvidence('continuous-hook-forced-eviction', {
        ...baseEvidence(),
        ...buildCoverageEvidence(evictionState),
        phase: 'forced-eviction-over-window-control',
        evictWriteRevision: evictWrite.revision,
        pausedRoundId: evictPausedRoundId,
        pausedRoundRevision: evictPausedRound.revision,
        pausedRoundDurationMs: evictPausedRound.durationMs,
        pausedRoundAdopted: false,
        evictionEvidence: evictPausedRound.eviction,
        newerRoundId: newerEvictRound.id,
        newerRoundDurationMs: newerEvictRound.durationMs,
        newerRoundPresentationMs: newerEvictRound.presentationMs,
        rendersWithPausedResponseIdentity: renders.filter((render) => render.resolvedRoundId === evictPausedRoundId).length,
        overlap: currentOverlap,
        budgetViolations: evictionViolations,
        expectedViolations: expectedEvictionViolations,
        note: 'held old response intentionally blocks past 800/1400ms and is not adopted; report full duration honestly, not counted as positive budget pass',
      });

      // ===== 阶段 4：迟到负例 >800ms（注入 900ms，记录实际测得完整耗时） =====
      await waitForAllRoundsEnded();
      await sleep(120);
      currentOverlap = null;
      barrier = null;
      injectedDelayMs = 900;
      const late900Write = await performWrite('negative-late-900', `${attentionUrl}/preferences`, { quiet: false }, PREFERENCE_WRITE_SQL);
      const late900Frame = await waitForLegacyFrameAtLeast(late900Write.revision, 9000);
      let late900Round: RoundSample | undefined;
      await vi.waitFor(() => {
        late900Round = rounds.find((round) => round.triggerFrameId === late900Frame.frameId && round.endedMono !== null);
        expect(late900Round, '迟到 900ms 样本未产生取数轮').toBeDefined();
      }, { timeout: 12000, interval: 20 });
      injectedDelayMs = 0;
      await sleep(100);
      await waitForHookRevision(late900Write.revision, 9000);
      attributeAdoptions();
      const late900Violations = collectContinuousViolations(cloneState());
      const expectedLate900 = [`legacy-four-get-budget:${late900Round!.id}:${late900Round!.durationMs!.toFixed(2)}`];
      expect(late900Round!.durationMs!).toBeGreaterThan(800);
      expect(late900Round!.durationMs!).toBeLessThan(1400);
      expect(late900Violations.filter((violation) => violation.includes(`:${late900Round!.id}:`)))
        .toEqual(expectedLate900);
      expect(late900Violations.length).toBe(expectedEvictionViolations.length + 1);
      recordEvidence('continuous-hook-negative-late', {
        ...baseEvidence(),
        phase: 'negative-late-over-800',
        injectedDelayMs: 900,
        measuredDurationMs: late900Round!.durationMs,
        roundId: late900Round!.id,
        lateCycles: [late900Round],
        violations: late900Violations,
        expectedViolations: expectedLate900,
        detected: true,
      });

      // ===== 阶段 5：迟到负例 >1400ms（注入 1500ms，区分实际注入值与实测值） =====
      await waitForAllRoundsEnded();
      await sleep(120);
      injectedDelayMs = 1500;
      const late1500Write = await performWrite('negative-late-1500', `${attentionUrl}/preferences`, { quiet: true }, PREFERENCE_WRITE_SQL);
      const late1500Frame = await waitForLegacyFrameAtLeast(late1500Write.revision, 9000);
      let late1500Round: RoundSample | undefined;
      await vi.waitFor(() => {
        late1500Round = rounds.find((round) => round.triggerFrameId === late1500Frame.frameId && round.endedMono !== null);
        expect(late1500Round, '迟到 1500ms 样本未产生取数轮').toBeDefined();
      }, { timeout: 14000, interval: 20 });
      injectedDelayMs = 0;
      await sleep(100);
      await waitForHookRevision(late1500Write.revision, 9000);
      attributeAdoptions();
      const late1500Violations = collectContinuousViolations(cloneState());
      const expectedLate1500 = [
        `fetch-round-budget:${late1500Round!.id}:${late1500Round!.durationMs!.toFixed(2)}`,
        `legacy-four-get-budget:${late1500Round!.id}:${late1500Round!.durationMs!.toFixed(2)}`,
      ].sort();
      expect(late1500Round!.durationMs!).toBeGreaterThan(1400);
      expect(late1500Violations.filter((violation) => violation.includes(`:${late1500Round!.id}:`)).sort())
        .toEqual(expectedLate1500);
      expect(late1500Violations.length).toBe(expectedEvictionViolations.length + expectedLate900.length + expectedLate1500.length);
      recordEvidence('continuous-hook-negative-over1400', {
        ...baseEvidence(),
        phase: 'negative-late-over-1400',
        injectedDelayMs: 1500,
        measuredDurationMs: late1500Round!.durationMs,
        roundId: late1500Round!.id,
        lateCycles: [late1500Round],
        violations: late1500Violations,
        expectedViolations: expectedLate1500,
        detected: true,
      });

      // ===== 阶段 6：错版负例（两路列表各返回一次错版；同一验证器识别，界面从不采纳混版） =====
      await waitForAllRoundsEnded();
      await sleep(120);
      wrongVersionCalls = 2;
      const wrongWrite = await performWrite('negative-wrong-version', `${attentionUrl}/preferences`, { quiet: false }, PREFERENCE_WRITE_SQL);
      const wrongFrame = await waitForLegacyFrameAtLeast(wrongWrite.revision, 9000);
      let wrongRound: RoundSample | undefined;
      await vi.waitFor(() => {
        wrongRound = rounds.find((round) => round.triggerFrameId === wrongFrame.frameId
          && round.sameRevision === false && round.endedMono !== null);
        expect(wrongRound, '错版样本未产生混版取数轮').toBeDefined();
      }, { timeout: 12000, interval: 20 });
      wrongVersionCalls = 0;
      // 错版轮把 Hook 的水位抬高后触发重试；错版轮与重试轮都结束后才进入下一阶段，期间界面不得采纳混版。
      await waitForAllRoundsEnded();
      await sleep(120);
      attributeAdoptions();
      const wrongViolations = collectContinuousViolations(cloneState());
      const expectedWrong = [`mixed-version-response:${wrongRound!.id}`];
      if (wrongViolations.length !== expectedEvictionViolations.length + expectedLate900.length
          + expectedLate1500.length + expectedWrong.length) {
        recordEvidence('debug-hook-wrong', { wrongViolations, wrongRoundId: wrongRound!.id, rounds: rounds.slice(-5) });
      }
      expect(wrongViolations.filter((violation) => violation === expectedWrong[0])).toEqual(expectedWrong);
      expect(wrongViolations.length, JSON.stringify(wrongViolations)).toBe(expectedEvictionViolations.length + expectedLate900.length
        + expectedLate1500.length + expectedWrong.length);
      const mixedVersionEverRendered = renders.some((render) => {
        if (!render.summaryRevision || !render.pageRevisions) return false;
        return !Object.values(render.pageRevisions).every((value) => value === render.summaryRevision);
      });
      expect(mixedVersionEverRendered).toBe(false);
      for (const render of renders) {
        if (!render.summaryRevision || !render.pageRevisions || render.resolvedRoundId === null) continue;
        const round = rounds.find((item) => item.id === render.resolvedRoundId);
        expect(round?.revision).toBe(render.summaryRevision);
      }
      recordEvidence('continuous-hook-negative-wrong-version', {
        ...baseEvidence(),
        phase: 'negative-wrong-version',
        injectedWrongVersionCalls: 2,
        wrongRoundId: wrongRound!.id,
        wrongCycles: [wrongRound],
        violations: wrongViolations,
        expectedViolations: expectedWrong,
        detected: true,
        mixedVersionEverRendered: false,
      });

      // ===== 阶段 7：旧 GET 重建与恢复对照（窗口过期后真实旧 GET 重建；再写一笔旧 Hook 恢复呈现） =====
      const lastWriteRevision = writes[writes.length - 1]!.revision;
      const readCheckpointRow = async () => {
        const [row] = await f.db.query<{
          revision: string; published_at: string; valid_until: string;
          published_at_ms: number | string; valid_until_ms: number | string; expired: boolean;
        }>(
          `SELECT revision::text AS revision,
                  to_char(published_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS published_at,
                  to_char(valid_until AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS valid_until,
                  (EXTRACT(EPOCH FROM published_at) * 1000)::float8 AS published_at_ms,
                  (EXTRACT(EPOCH FROM valid_until) * 1000)::float8 AS valid_until_ms,
                  (valid_until <= clock_timestamp()) AS expired
             FROM code_attention_legacy_checkpoints
            WHERE owner_user_id = $1 AND data_epoch = $2::uuid`,
          [f.ownerId, epochNow.dataEpoch]
        );
        return row ?? null;
      };
      const beforeRebuild = await readCheckpointRow();
      await vi.waitFor(async () => {
        const row = await readCheckpointRow();
        expect(row?.expired).toBe(true);
      }, { timeout: 5000, interval: 100 });
      const expiredRow = await readCheckpointRow();
      const rebuildAtWallMs = wall();
      const rebuiltResponses = await Promise.all([
        f.request('GET', `${attentionUrl}/counts`, undefined, f.ownerToken),
        f.request('GET', `${attentionUrl}?view=pending`, undefined, f.ownerToken),
        f.request('GET', `${attentionUrl}?view=recent`, undefined, f.ownerToken),
        f.request('GET', `${attentionUrl}?view=ignored`, undefined, f.ownerToken),
      ]);
      for (const response of rebuiltResponses) {
        expect(response.statusCode, response.body).toBe(200);
      }
      const rebuiltRevisions = rebuiltResponses.map((response) => String(response.json().data.revision));
      expect(new Set(rebuiltRevisions).size).toBe(1);
      expect(BigInt(rebuiltRevisions[0]!)).toBeGreaterThanOrEqual(BigInt(lastWriteRevision));
      for (const response of rebuiltResponses.slice(1)) {
        expect(response.json().data.counts).toEqual(rebuiltResponses[0]!.json().data.counts);
      }
      const afterRebuild = await readCheckpointRow();
      expect(afterRebuild?.expired).toBe(false);
      expect(afterRebuild?.revision).toBe(rebuiltRevisions[0]);
      const recoveryWrite = await performWrite('recovery-write', `${attentionUrl}/preferences`, { quiet: true }, PREFERENCE_WRITE_SQL);
      const recoveryFrame = await waitForLegacyFrameAtLeast(recoveryWrite.revision, 9000);
      await waitForHookRevision(recoveryWrite.revision, 9000);
      await waitForAllRoundsEnded();
      attributeAdoptions();
      const recoveryState = cloneState();
      const recoveryViolations = collectContinuousViolations(recoveryState);
      expect([...recoveryViolations].sort()).toEqual([
        ...expectedEvictionViolations, ...expectedLate900, ...expectedLate1500, ...expectedWrong,
      ].sort());
      recordEvidence('continuous-hook-legacy-get-rebuild', {
        ...baseEvidence(),
        ...buildCoverageEvidence(recoveryState),
        phase: 'legacy-get-rebuild-and-recovery-control',
        beforeRebuild, expiredRow, rebuildAtWallMs,
        rebuiltRevisions, rebuiltCounts: rebuiltResponses[0]!.json().data.counts,
        rebuiltPendingCount: rebuiltResponses[1]!.json().data.pending?.length ?? null,
        rebuiltRecentCount: rebuiltResponses[2]!.json().data.recent?.length ?? null,
        rebuiltIgnoredCount: rebuiltResponses[3]!.json().data.ignored?.length ?? null,
        afterRebuild,
        recoveryWrite: { ...recoveryWrite },
        recoveryFrame,
        hookRenderedRevision: hookValue.summary.revision,
        hookCounts: hookValue.summary.counts,
        budgetViolations: recoveryViolations,
        newViolationsAfterRecovery: [],
      });

      // ===== 阶段 8：同一验证器单变量反例（从干净强制重叠正例克隆，每项仅改一个变量） =====
      const cleanBase = JSON.parse(JSON.stringify(forcedState)) as ValidatorInput;
      const counterexampleResults: Array<{
        name: string; mutation: string; expectedPrefix: string; matched: boolean; violations: string[];
      }> = [];
      const runCounterexample = (name: string, mutation: string, expectedPrefix: string, mutate: (copy: ValidatorInput) => void) => {
        const copy = JSON.parse(JSON.stringify(cleanBase)) as ValidatorInput;
        mutate(copy);
        const violations = collectContinuousViolations(copy);
        const matched = violations.some((violation) => violation.startsWith(expectedPrefix));
        counterexampleResults.push({ name, mutation, expectedPrefix, matched, violations });
        expect(matched, `反例 ${name} 未被同一验证器识别：${JSON.stringify(violations)}`).toBe(true);
      };
      runCounterexample('missing-target-frame', '移除最高版本旧端帧', 'legacy-target-frame-missing', (copy) => {
        copy.legacyFrames = copy.legacyFrames.filter((_, index, all) => index !== all.length - 1);
      });
      runCounterexample('target-not-rendered', '清除一个已采纳轮的渲染关联', 'unaccounted-cycle', (copy) => {
        const adopted = [...copy.rounds].reverse().find((round) => round.adoptedAtMono !== null)!;
        adopted.adoptedAtMono = null;
        adopted.adoptedRenderId = null;
        adopted.presentationMs = null;
        adopted.eviction = null;
      });
      runCounterexample('wrong-request-id', '暂停轮调用请求 ID 与另一调用重复', 'request-id-duplicate', (copy) => {
        const paused = copy.rounds.find((round) => round.id === copy.overlap!.pausedRoundId)!;
        paused.calls[1]!.requestId = paused.calls[0]!.requestId;
      });
      runCounterexample('wrong-revision', '四路之一返回错版', 'mixed-version-response', (copy) => {
        const adopted = copy.rounds.find((round) => round.adoptedAtMono !== null)!;
        const target = adopted.calls.find((call) => call.kind === 'list')!;
        target.revision = String(BigInt(target.revision!) + 1n);
      });
      runCounterexample('wrong-epoch', '旧端帧数据代错版', 'legacy-frame-epoch-mismatch', (copy) => {
        copy.legacyFrames[0]!.dataEpoch = randomUUID();
      });
      runCounterexample('write-before-old-snapshot', '写入提交事件早于旧快照固定', 'write-before-old-snapshot-fixed', (copy) => {
        const paused = copy.rounds.find((round) => round.id === copy.overlap!.pausedRoundId)!;
        const minFixed = Math.min(...paused.calls.map((call) => call.responseFixedMono!));
        const write = copy.writes.find((item) => item.id === copy.overlap!.writeId)!;
        write.commitObservedMono = minFixed - 1;
      });
      runCounterexample('no-real-overlap', '旧响应在写提交前已结束', 'overlap-commit-after-fetch-end', (copy) => {
        const paused = copy.rounds.find((round) => round.id === copy.overlap!.pausedRoundId)!;
        const write = copy.writes.find((item) => item.id === copy.overlap!.writeId)!;
        for (const call of paused.calls) call.fetchEndedMono = write.commitObservedMono! - 1;
        paused.endedMono = Math.max(...paused.calls.map((call) => call.fetchEndedMono!));
        paused.durationMs = paused.endedMono - paused.startedMono;
      });
      runCounterexample('frame-not-in-window', '触发帧接收时点晚于轮次启动', 'trigger-frame-not-in-window', (copy) => {
        const round = copy.rounds.find((item) => item.triggerFrameId !== null && item.adoptedAtMono !== null)!;
        round.triggerFrameReceivedMono = round.startedMono + 1;
      });
      runCounterexample('over-window', '取数轮完整耗时超过 1400ms', 'fetch-round-budget', (copy) => {
        const round = copy.rounds.find((item) => item.adoptedAtMono !== null)!;
        round.durationMs = 1600;
      });
      runCounterexample('clock-error-bound', '时钟误差界超过 650ms 预留', 'clock-error-bound-exceeds-reserve', (copy) => {
        copy.clockCalibration.errorBoundMs = 700;
      });
      runCounterexample('clock-order-basis', '跨时钟未校准排序', 'clock-error-does-not-support-strict-order', (copy) => {
        copy.strictOrderBasis = 'cross-clock-uncalibrated';
      });
      runCounterexample('covering-frame-null', '最高版本帧 observedSourceVersion 缺失', 'legacy-target-frame-missing', (copy) => {
        const last = copy.legacyFrames[copy.legacyFrames.length - 1]!;
        last.publish!.observedSourceVersion = null;
      });
      runCounterexample('barrier-bypassed', '暂停轮未经过真实响应固定屏障', 'barrier-bypassed', (copy) => {
        const paused = copy.rounds.find((round) => round.id === copy.overlap!.pausedRoundId)!;
        paused.pausedByBarrier = false;
      });
      runCounterexample('barrier-not-released', '旧响应未释放导致 fetch 未结束', 'fetch-not-ended', (copy) => {
        const paused = copy.rounds.find((round) => round.id === copy.overlap!.pausedRoundId)!;
        paused.calls[0]!.fetchEndedMono = null;
      });
      runCounterexample('missing-commit-event', '写提交事件缺失', 'missing-commit-evidence', (copy) => {
        copy.writes[0]!.commitObservedMono = null;
      });
      runCounterexample('key-time-missing', '关键 fetchStarted 为 null', 'key-time-missing', (copy) => {
        copy.rounds[0]!.calls[0]!.fetchStartedMono = null;
      });
      runCounterexample('render-identity-mismatch', '渲染对象身份指向另一轮请求', 'render-identity-unmatched', (copy) => {
        const adopted = copy.renders.find((render) => render.resolvedRoundId !== null && render.summaryObjectId !== null)!;
        const otherRound = copy.rounds.find((round) => round.id !== adopted.resolvedRoundId)!;
        const otherCounts = otherRound.calls.find((call) => call.kind === 'counts')!;
        adopted.summaryObjectId = otherCounts.requestId;
      });
      runCounterexample('publish-row-mutated', '回查检查点行版本已变化', 'legacy-frame-row-mutated', (copy) => {
        copy.legacyFrames[0]!.publish!.rowRevisionMatched = false;
      });
      recordEvidence('continuous-hook-validator-counterexamples', {
        ...baseEvidence(),
        phase: 'single-variable-counterexamples',
        validator: 'collectContinuousViolations',
        allDetected: counterexampleResults.every((item) => item.matched),
        counterexamples: counterexampleResults,
      });

      await rtl.act(async () => { root.unmount(); });
      txSpy.mockRestore();
    } finally {
      if (barrierCleanup.current && !barrierCleanup.current.released) barrierCleanup.current.release();
      for (const [key, descriptor] of Object.entries(savedDescriptors)) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else delete globals[key];
      }
    }
  });
}, 300_000);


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

it('S21 旧端迁移能力探测瞬态失败（普通出口）：不直发旧连接、恢复后入队按节拍送达', async () => {
  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  // A. 普通出口：探测首轮失败后重试成功，旧连接零直发并进入兼容队列，按合法节拍送达一次。
  await withCompatFixture(async (f) => {
    const { sessionId } = await f.seedSession();
    await f.seedApproval(sessionId, '90 seconds');
    const legacyWs = await f.connectWs();
    const currentWs = await f.connectWs(f.ownerToken, { attentionProtocol: true });
    await f.markLegacy();
    const initial = await f.request('GET', `${attentionUrl}?limit=30`, undefined, f.ownerToken);
    expect(initial.statusCode, initial.body).toBe(200);
    const epoch = await resetLegacyBeat(f);
    const legacyStart = legacyWs.frames.length;
    const fault = installLegacyCheckpointProbeFault(f, 'fail-once');
    try {
      const writeAt = Date.now();
      const res = await f.request('PATCH', `${attentionUrl}/preferences`, { quiet: true }, f.ownerToken);
      expect(res.statusCode, res.body).toBe(200);
      const revision = res.json().data.revision as string;
      const currentFrame = await waitForFrame(currentWs.frames, (frame) =>
        frame.type === 'code.attention.changed' && frame.payload?.revision === revision, 3000);
      await sleep(350);
      const directFrames = legacyWs.frames.slice(legacyStart).filter((frame) => frame.type === 'code.attention.changed');
      recordEvidence('legacy-probe-normal-transient', {
        phase: 'before-beat', revision, probeHits: fault.hits.map((hit) => ({ ...hit })), writeAt,
        elapsedMs: Date.now() - writeAt,
        legacyDirectFramesBeforeBeat: directFrames.map((frame) => ({
          revision: frame.payload?.revision, receivedAt: frame.receivedAt,
        })),
        currentFrameReceivedAt: currentFrame.receivedAt, currentLatencyMs: currentFrame.receivedAt - writeAt,
        transport: 'real-loopback-WebSocket', database: usesPostgres ? 'postgres' : 'pglite',
      });
      expect(directFrames, `普通出口不得在检查点节拍前向旧连接直发：${JSON.stringify(directFrames.map((frame) => frame.payload?.revision))}`).toEqual([]);
      const legacyFrame = await waitForFrame(legacyWs.frames, (frame) =>
        frame.type === 'code.attention.changed' && frame.payload?.revision === revision, 5000);
      expect(legacyParserProof(legacyFrame)).not.toBeNull();
      await sleep(200);
      const legacyFrames = legacyWs.frames.slice(legacyStart).filter((frame) => frame.type === 'code.attention.changed');
      const matching = legacyFrames.filter((frame) => frame.payload?.revision === revision);
      expect(matching).toHaveLength(1);
      // 普通出口首次探测失败后 25ms 重试成功；随后检查点出口发布时的探测均直接成功。
      expect(fault.hits.slice(0, 2).map((hit) => hit.action)).toEqual(['fail', 'pass']);
      expect(fault.hits.slice(2).every((hit) => hit.action === 'pass')).toBe(true);
      expect(fault.hits[1]!.atMono - fault.hits[0]!.atMono).toBeGreaterThanOrEqual(15);
      const [checkpoint] = await f.db.query<{ revision: string }>(
        `SELECT revision::text AS revision FROM code_attention_legacy_checkpoints
          WHERE owner_user_id = $1 AND data_epoch = $2::uuid`, [f.ownerId, epoch.dataEpoch]
      );
      expect(checkpoint?.revision).toBe(revision);
      recordEvidence('legacy-probe-normal-transient', {
        phase: 'after-beat', revision, probeHits: fault.hits.map((hit) => ({ ...hit })), writeAt,
        legacyDirectFramesBeforeBeat: 0,
        legacyFrameRevision: legacyFrame.payload?.revision,
        legacyFrameReceivedAt: legacyFrame.receivedAt,
        legacyFrameDelayMs: legacyFrame.receivedAt - writeAt,
        legacyMatchingFrameCount: matching.length,
        checkpointRevision: checkpoint?.revision,
        currentFrameReceivedAt: currentFrame.receivedAt, currentLatencyMs: currentFrame.receivedAt - writeAt,
        transport: 'real-loopback-WebSocket', database: usesPostgres ? 'postgres' : 'pglite',
      });
    } finally {
      fault.restore();
    }
  });
}, 60_000);

it('S21 旧端迁移能力探测瞬态失败（检查点出口）：首轮失败重试后合法帧恰好一次送达', async () => {
  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  // B. 检查点出口：普通出口成功后，检查点发布探测首轮失败，重试后该合法帧恰好送达一次。
  await withCompatFixture(async (f) => {
    const { sessionId } = await f.seedSession();
    await f.seedApproval(sessionId, '90 seconds');
    const legacyWs = await f.connectWs();
    const currentWs = await f.connectWs(f.ownerToken, { attentionProtocol: true });
    await f.markLegacy();
    const initial = await f.request('GET', `${attentionUrl}?limit=30`, undefined, f.ownerToken);
    expect(initial.statusCode, initial.body).toBe(200);
    const epoch = await resetLegacyBeat(f);
    const legacyStart = legacyWs.frames.length;
    const writeAt = Date.now();
    const res = await f.request('PATCH', `${attentionUrl}/preferences`, { quiet: true }, f.ownerToken);
    expect(res.statusCode, res.body).toBe(200);
    const revision = res.json().data.revision as string;
    await waitForFrame(currentWs.frames, (frame) =>
      frame.type === 'code.attention.changed' && frame.payload?.revision === revision, 3000);
    const fault = installLegacyCheckpointProbeFault(f, 'fail-once');
    try {
      let legacyFrame: Frame | undefined;
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        legacyFrame = legacyWs.frames.slice(legacyStart).find((frame) =>
          frame.type === 'code.attention.changed' && frame.payload?.revision === revision);
        if (legacyFrame) break;
        await sleep(20);
      }
      const frames = legacyWs.frames.slice(legacyStart).filter((frame) => frame.type === 'code.attention.changed');
      const [checkpoint] = await f.db.query<{ revision: string }>(
        `SELECT revision::text AS revision FROM code_attention_legacy_checkpoints
          WHERE owner_user_id = $1 AND data_epoch = $2::uuid`, [f.ownerId, epoch.dataEpoch]
      );
      recordEvidence('legacy-probe-checkpoint-transient', {
        revision, probeHits: fault.hits.map((hit) => ({ ...hit })),
        legacyFrames: frames.map((frame) => ({ revision: frame.payload?.revision, receivedAt: frame.receivedAt })),
        legacyMatchingFrameCount: frames.filter((frame) => frame.payload?.revision === revision).length,
        delivered: Boolean(legacyFrame), writeAt,
        delayMs: legacyFrame ? legacyFrame.receivedAt - writeAt : null,
        checkpointRevision: checkpoint?.revision ?? null,
        transport: 'real-loopback-WebSocket', database: usesPostgres ? 'postgres' : 'pglite',
      });
      expect(legacyFrame, '检查点出口探测首轮失败后应重试并送达合法帧').toBeDefined();
      expect(legacyParserProof(legacyFrame!)).not.toBeNull();
      expect(frames.filter((frame) => frame.payload?.revision === revision)).toHaveLength(1);
      expect(fault.hits.map((hit) => hit.action)).toEqual(['fail', 'pass']);
      expect(fault.hits[1]!.atMono - fault.hits[0]!.atMono).toBeGreaterThanOrEqual(15);
      expect(legacyFrame!.receivedAt - writeAt).toBeGreaterThanOrEqual(1200);
      expect(legacyFrame!.payload?.dataEpoch).toBe(epoch.dataEpoch);
    } finally {
      fault.restore();
    }
  });
}, 60_000);

it('S21 旧端能力探测持续失败与非法结果：两出口各 3 次尝试与退避、零相关帧、真实 1011，恢复后重连 GET 重建', async () => {
  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  const assertAttemptBackoff = (hits: ProbeFaultHit[], expectedAction: ProbeFaultHit['action']) => {
    expect(hits.map((hit) => hit.action)).toEqual([expectedAction, expectedAction, expectedAction]);
    expect(hits[1]!.atMono - hits[0]!.atMono).toBeGreaterThanOrEqual(15);
    expect(hits[2]!.atMono - hits[1]!.atMono).toBeGreaterThanOrEqual(40);
  };
  // A. 普通出口持续查询异常：3 次尝试/退避 → 零相关帧 → 真实 1011；恢复后重连、旧 GET 重建与下一写恢复。
  const capturedNormal = collectLogStream();
  await withCompatFixture(async (f) => {
    const { sessionId } = await f.seedSession();
    await f.seedApproval(sessionId, '90 seconds');
    const legacyWs = await f.connectWs();
    const currentWs = await f.connectWs(f.ownerToken, { attentionProtocol: true });
    await f.markLegacy();
    const initial = await f.request('GET', `${attentionUrl}?limit=30`, undefined, f.ownerToken);
    expect(initial.statusCode, initial.body).toBe(200);
    const epoch = await resetLegacyBeat(f);
    const starts = { legacy: legacyWs.frames.length, current: currentWs.frames.length };
    const fault = installLegacyCheckpointProbeFault(f, 'fail-persistent');
    try {
      const legacyClosed = waitForCloseWithTimeout(legacyWs.ws, 2500);
      const currentClosed = waitForCloseWithTimeout(currentWs.ws, 2500);
      const writeAt = Date.now();
      const res = await f.request('PATCH', `${attentionUrl}/preferences`, { quiet: true }, f.ownerToken);
      expect(res.statusCode, res.body).toBe(200);
      const revision = res.json().data.revision as string;
      const [legacyClose, currentClose] = await Promise.all([legacyClosed, currentClosed]);
      await sleep(80);
      const legacyFrames = legacyWs.frames.slice(starts.legacy).filter((frame) => frame.type.startsWith('code.attention.'));
      const currentFrames = currentWs.frames.slice(starts.current).filter((frame) => frame.type.startsWith('code.attention.'));
      const failureLogs = attentionDeliveryFailureLogs(capturedNormal.read()).filter((entry) => entry.stage === 'gate_query');
      const faultEvidence = {
        phase: 'fault', revision, writeAt, probeHits: fault.hits.map((hit) => ({ ...hit })),
        legacyClose, currentClose,
        legacyAttentionFrames: legacyFrames.map((frame) => ({ type: frame.type, revision: frame.payload?.revision })),
        currentAttentionFrames: currentFrames.map((frame) => ({ type: frame.type, revision: frame.payload?.revision })),
        failureLogs, transport: 'real-loopback-WebSocket', database: usesPostgres ? 'postgres' : 'pglite',
      };
      expect(legacyClose).toEqual({ code: 1011, reason: 'ATTENTION_DELIVERY_FAILED' });
      expect(currentClose).toEqual({ code: 1011, reason: 'ATTENTION_DELIVERY_FAILED' });
      assertAttemptBackoff(fault.hits, 'fail');
      expect(legacyFrames).toEqual([]);
      expect(currentFrames.filter((frame) => frame.payload?.revision === revision)).toEqual([]);
      expect(failureLogs.map((entry) => entry.attempt)).toEqual([1, 2, 3]);
      expect(failureLogs.map((entry) => entry.exhausted)).toEqual([false, false, true]);
      expect(failureLogs[2]?.compensatedConnections).toBe(2);
      expect(failureLogs.every((entry) => entry.stage === 'gate_query' && entry.maxAttempts === 3)).toBe(true);
      // 恢复：停止故障 → 重连 → 旧 GET 窗口失效后重建权威同版 → 下一写恢复实时帧。
      fault.setMode('pass');
      const reconnectedLegacy = await f.connectWs();
      const reconnectedCurrent = await f.connectWs(f.ownerToken, { attentionProtocol: true });
      await f.db.query(
        `UPDATE code_attention_legacy_checkpoints SET valid_until = clock_timestamp()
          WHERE owner_user_id = $1 AND data_epoch = $2::uuid`, [f.ownerId, epoch.dataEpoch]
      );
      const rebuilt = await Promise.all([
        f.request('GET', `${attentionUrl}/counts`, undefined, f.ownerToken),
        f.request('GET', `${attentionUrl}?view=pending`, undefined, f.ownerToken),
        f.request('GET', `${attentionUrl}?view=recent`, undefined, f.ownerToken),
        f.request('GET', `${attentionUrl}?view=ignored`, undefined, f.ownerToken),
      ]);
      for (const response of rebuilt) {
        expect(response.statusCode, response.body).toBe(200);
        expect(response.json().data.revision).toBe(revision);
      }
      expect(rebuilt[1]!.json().data.counts).toEqual(rebuilt[0]!.json().data.counts);
      expect(rebuilt[2]!.json().data.counts).toEqual(rebuilt[0]!.json().data.counts);
      expect(rebuilt[3]!.json().data.counts).toEqual(rebuilt[0]!.json().data.counts);
      const nextWrite = await f.request('PATCH', `${attentionUrl}/preferences`, { quiet: false }, f.ownerToken);
      expect(nextWrite.statusCode, nextWrite.body).toBe(200);
      const nextRevision = nextWrite.json().data.revision as string;
      const nextCurrent = await waitForFrame(reconnectedCurrent.frames, (frame) =>
        frame.type === 'code.attention.changed' && frame.payload?.revision === nextRevision, 3000);
      const nextLegacy = await waitForFrame(reconnectedLegacy.frames, (frame) =>
        frame.type === 'code.attention.changed' && frame.payload?.revision === nextRevision, 5000);
      expect(nextCurrent.payload?.dataEpoch).toBe(epoch.dataEpoch);
      expect(legacyParserProof(nextLegacy)).not.toBeNull();
      recordEvidence('legacy-probe-normal-persistent', {
        ...faultEvidence,
        phase: 'fault-and-recovered',
        fault: faultEvidence,
        recovery: {
          nextRevision, rebuiltRevisions: rebuilt.map((response) => response.json().data.revision),
          rebuiltCounts: rebuilt[0]!.json().data.counts,
          reconnected: true, recoveredCurrentFrameRevision: nextCurrent.payload?.revision,
          recoveredLegacyFrameRevision: nextLegacy.payload?.revision,
          recoveryProbeHits: fault.hits.map((hit) => ({ ...hit })),
        },
      });
    } finally {
      fault.restore();
    }
  }, { loggerStream: capturedNormal.stream });

  // B. 检查点出口持续查询异常：正常写先完成；发布探测 3 次失败后 1011，旧端零该版本帧；恢复后重连 GET 重建。
  const capturedCheckpoint = collectLogStream();
  await withCompatFixture(async (f) => {
    const { sessionId } = await f.seedSession();
    await f.seedApproval(sessionId, '90 seconds');
    const legacyWs = await f.connectWs();
    const currentWs = await f.connectWs(f.ownerToken, { attentionProtocol: true });
    await f.markLegacy();
    const initial = await f.request('GET', `${attentionUrl}?limit=30`, undefined, f.ownerToken);
    expect(initial.statusCode, initial.body).toBe(200);
    const epoch = await resetLegacyBeat(f);
    const writeAt = Date.now();
    const res = await f.request('PATCH', `${attentionUrl}/preferences`, { quiet: true }, f.ownerToken);
    expect(res.statusCode, res.body).toBe(200);
    const revision = res.json().data.revision as string;
    const currentFrame = await waitForFrame(currentWs.frames, (frame) =>
      frame.type === 'code.attention.changed' && frame.payload?.revision === revision, 3000);
    const starts = { legacy: legacyWs.frames.length, current: currentWs.frames.length };
    const fault = installLegacyCheckpointProbeFault(f, 'fail-persistent');
    try {
      const legacyClosed = waitForCloseWithTimeout(legacyWs.ws, 5000);
      const currentClosed = waitForCloseWithTimeout(currentWs.ws, 5000);
      const [legacyClose, currentClose] = await Promise.all([legacyClosed, currentClosed]);
      await sleep(80);
      const legacyFrames = legacyWs.frames.slice(starts.legacy).filter((frame) => frame.type.startsWith('code.attention.'));
      const currentFrames = currentWs.frames.slice(starts.current).filter((frame) => frame.type.startsWith('code.attention.'));
      const failureLogs = attentionDeliveryFailureLogs(capturedCheckpoint.read()).filter((entry) => entry.stage === 'gate_query');
      const faultEvidence = {
        phase: 'fault', revision, writeAt, currentNormalFrameReceivedAt: currentFrame.receivedAt,
        probeHits: fault.hits.map((hit) => ({ ...hit })), legacyClose, currentClose,
        legacyAttentionFrames: legacyFrames.map((frame) => ({ type: frame.type, revision: frame.payload?.revision })),
        currentAttentionFramesAfterNormal: currentFrames.map((frame) => ({ type: frame.type, revision: frame.payload?.revision })),
        failureLogs, transport: 'real-loopback-WebSocket', database: usesPostgres ? 'postgres' : 'pglite',
      };
      expect(legacyClose).toEqual({ code: 1011, reason: 'ATTENTION_DELIVERY_FAILED' });
      expect(currentClose).toEqual({ code: 1011, reason: 'ATTENTION_DELIVERY_FAILED' });
      assertAttemptBackoff(fault.hits, 'fail');
      expect(legacyFrames).toEqual([]);
      expect(currentFrames.filter((frame) => frame.payload?.revision === revision)).toEqual([]);
      expect(failureLogs.map((entry) => entry.attempt)).toEqual([1, 2, 3]);
      expect(failureLogs.map((entry) => entry.exhausted)).toEqual([false, false, true]);
      expect(failureLogs[2]?.compensatedConnections).toBe(2);
      fault.setMode('pass');
      const reconnectedLegacy = await f.connectWs();
      const reconnectedCurrent = await f.connectWs(f.ownerToken, { attentionProtocol: true });
      await f.db.query(
        `UPDATE code_attention_legacy_checkpoints SET valid_until = clock_timestamp()
          WHERE owner_user_id = $1 AND data_epoch = $2::uuid`, [f.ownerId, epoch.dataEpoch]
      );
      const rebuilt = await Promise.all([
        f.request('GET', `${attentionUrl}/counts`, undefined, f.ownerToken),
        f.request('GET', `${attentionUrl}?view=pending`, undefined, f.ownerToken),
        f.request('GET', `${attentionUrl}?view=recent`, undefined, f.ownerToken),
        f.request('GET', `${attentionUrl}?view=ignored`, undefined, f.ownerToken),
      ]);
      for (const response of rebuilt) {
        expect(response.statusCode, response.body).toBe(200);
        expect(response.json().data.revision).toBe(revision);
      }
      const nextWrite = await f.request('PATCH', `${attentionUrl}/preferences`, { quiet: false }, f.ownerToken);
      expect(nextWrite.statusCode, nextWrite.body).toBe(200);
      const nextRevision = nextWrite.json().data.revision as string;
      const nextCurrent = await waitForFrame(reconnectedCurrent.frames, (frame) =>
        frame.type === 'code.attention.changed' && frame.payload?.revision === nextRevision, 3000);
      const nextLegacy = await waitForFrame(reconnectedLegacy.frames, (frame) =>
        frame.type === 'code.attention.changed' && frame.payload?.revision === nextRevision, 5000);
      expect(nextCurrent.payload?.dataEpoch).toBe(epoch.dataEpoch);
      expect(legacyParserProof(nextLegacy)).not.toBeNull();
      recordEvidence('legacy-probe-checkpoint-persistent', {
        ...faultEvidence,
        phase: 'fault-and-recovered',
        fault: faultEvidence,
        recovery: {
          nextRevision, rebuiltRevisions: rebuilt.map((response) => response.json().data.revision),
          rebuiltCounts: rebuilt[0]!.json().data.counts,
          reconnected: true, recoveredCurrentFrameRevision: nextCurrent.payload?.revision,
          recoveredLegacyFrameRevision: nextLegacy.payload?.revision,
          recoveryProbeHits: fault.hits.map((hit) => ({ ...hit })),
        },
      });
    } finally {
      fault.restore();
    }
  }, { loggerStream: capturedCheckpoint.stream });

  // C. 空结果与格式错误：均按能力未知 fail closed，各 3 次尝试/退避 → 1011 → 零相关帧。
  for (const mode of ['empty-persistent', 'malformed-persistent'] as const) {
    const captured = collectLogStream();
    await withCompatFixture(async (f) => {
      const { sessionId } = await f.seedSession();
      await f.seedApproval(sessionId, '90 seconds');
      const legacyWs = await f.connectWs();
      const currentWs = await f.connectWs(f.ownerToken, { attentionProtocol: true });
      await f.markLegacy();
      const initial = await f.request('GET', `${attentionUrl}?limit=30`, undefined, f.ownerToken);
      expect(initial.statusCode, initial.body).toBe(200);
      await resetLegacyBeat(f);
      const starts = { legacy: legacyWs.frames.length, current: currentWs.frames.length };
      const fault = installLegacyCheckpointProbeFault(f, mode);
      try {
        const legacyClosed = waitForCloseWithTimeout(legacyWs.ws, 2500);
        const currentClosed = waitForCloseWithTimeout(currentWs.ws, 2500);
        const res = await f.request('PATCH', `${attentionUrl}/preferences`, { quiet: true }, f.ownerToken);
        expect(res.statusCode, res.body).toBe(200);
        const revision = res.json().data.revision as string;
        const [legacyClose, currentClose] = await Promise.all([legacyClosed, currentClosed]);
        await sleep(80);
        const legacyFrames = legacyWs.frames.slice(starts.legacy).filter((frame) => frame.type.startsWith('code.attention.'));
        const currentFrames = currentWs.frames.slice(starts.current).filter((frame) => frame.type.startsWith('code.attention.'));
        const failureLogs = attentionDeliveryFailureLogs(captured.read()).filter((entry) => entry.stage === 'gate_query');
        const expectedAction = mode === 'empty-persistent' ? 'empty' : 'malformed';
        recordEvidence(`legacy-probe-${expectedAction}-persistent`, {
          mode, revision, probeHits: fault.hits.map((hit) => ({ ...hit })),
          legacyClose, currentClose,
          legacyAttentionFrames: legacyFrames.map((frame) => ({ type: frame.type, revision: frame.payload?.revision })),
          currentAttentionFrames: currentFrames.map((frame) => ({ type: frame.type, revision: frame.payload?.revision })),
          failureLogs, transport: 'real-loopback-WebSocket', database: usesPostgres ? 'postgres' : 'pglite',
        });
        expect(legacyClose).toEqual({ code: 1011, reason: 'ATTENTION_DELIVERY_FAILED' });
        expect(currentClose).toEqual({ code: 1011, reason: 'ATTENTION_DELIVERY_FAILED' });
        assertAttemptBackoff(fault.hits, expectedAction);
        expect(legacyFrames).toEqual([]);
        expect(currentFrames.filter((frame) => frame.payload?.revision === revision)).toEqual([]);
        expect(failureLogs.map((entry) => entry.exhausted)).toEqual([false, false, true]);
        expect(failureLogs[2]?.compensatedConnections).toBe(2);
      } finally {
        fault.restore();
      }
    }, { loggerStream: captured.stream });
  }
}, 240_000);

it('S21 旧端能力探测边界回归：gate SQL 失败重试、交接后事务失败不重发且 1011、成功查无表、权限变化与队列并发', async () => {
  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  const gateSqlMarker = "FROM users u WHERE u.id = $1 AND u.role = 'owner' AND u.status = 'active'";
  const installGateSqlFaultOnce = (f: CompatFixture) => {
    const originalWithTransaction = f.db.withTransaction.bind(f.db);
    const state = { gateCalls: 0, failed: 0 };
    const spy = vi.spyOn(f.db, 'withTransaction').mockImplementation((async <T>(
      fn: (tx: any) => Promise<T>
    ): Promise<T> => originalWithTransaction(async (tx) => {
      const originalTxQuery = tx.query.bind(tx);
      return fn({
        ...tx,
        query: async (sqlText: string, params?: unknown[]) => {
          if (sqlText.includes(gateSqlMarker)) {
            state.gateCalls += 1;
            if (state.failed === 0) {
              state.failed += 1;
              throw new Error('simulated gate SQL transient failure');
            }
          }
          return originalTxQuery(sqlText, params);
        },
      });
    })) as typeof f.db.withTransaction);
    return { state, restore: () => spy.mockRestore() };
  };
  const installPostHandoffTransactionFailure = (f: CompatFixture) => {
    const originalWithTransaction = f.db.withTransaction.bind(f.db);
    const state = { matchedTransactions: 0, failedTransactions: 0 };
    const spy = vi.spyOn(f.db, 'withTransaction').mockImplementation((async <T>(
      fn: (tx: any) => Promise<T>
    ): Promise<T> => originalWithTransaction(async (tx) => {
      const originalTxQuery = tx.query.bind(tx);
      let matched = false;
      const result = await fn({
        ...tx,
        query: async (sqlText: string, params?: unknown[]) => {
          if (sqlText.includes(gateSqlMarker)) matched = true;
          return originalTxQuery(sqlText, params);
        },
      });
      if (matched) {
        state.matchedTransactions += 1;
        state.failedTransactions += 1;
        // 交接区已同步送出帧后让事务失败：客户端必须 1011 补偿且不得重试/重发该帧。
        throw new Error('simulated post-handoff transaction failure');
      }
      return result;
    })) as typeof f.db.withTransaction);
    return { state, restore: () => spy.mockRestore() };
  };

  // A. 普通出口 gate SQL 首轮失败：每次尝试都重新探测能力，重试后正常送达并入队。
  await withCompatFixture(async (f) => {
    const { sessionId } = await f.seedSession();
    await f.seedApproval(sessionId, '90 seconds');
    const legacyWs = await f.connectWs();
    const currentWs = await f.connectWs(f.ownerToken, { attentionProtocol: true });
    await f.markLegacy();
    const initial = await f.request('GET', `${attentionUrl}?limit=30`, undefined, f.ownerToken);
    expect(initial.statusCode, initial.body).toBe(200);
    await resetLegacyBeat(f);
    const probe = installLegacyCheckpointProbeFault(f, 'pass');
    const gate = installGateSqlFaultOnce(f);
    try {
      const res = await f.request('PATCH', `${attentionUrl}/preferences`, { quiet: true }, f.ownerToken);
      expect(res.statusCode, res.body).toBe(200);
      const revision = res.json().data.revision as string;
      const currentFrame = await waitForFrame(currentWs.frames, (frame) =>
        frame.type === 'code.attention.changed' && frame.payload?.revision === revision, 3000);
      const legacyFrame = await waitForFrame(legacyWs.frames, (frame) =>
        frame.type === 'code.attention.changed' && frame.payload?.revision === revision, 5000);
      expect(currentFrame.payload?.dataEpoch).toBeTruthy();
      expect(legacyParserProof(legacyFrame)).not.toBeNull();
      // 普通出口 gate 首轮失败重试成功（2 次）+ 旧端检查点出口发布 gate 成功（1 次）。
      expect(gate.state.gateCalls).toBe(3);
      expect(probe.hits.length).toBeGreaterThanOrEqual(3);
      recordEvidence('legacy-probe-gate-sql-retry', {
        revision, gateCalls: gate.state.gateCalls, probeHits: probe.hits.map((hit) => ({ ...hit })),
        currentFrameRevision: currentFrame.payload?.revision,
        legacyFrameRevision: legacyFrame.payload?.revision,
        transport: 'real-loopback-WebSocket', database: usesPostgres ? 'postgres' : 'pglite',
      });
    } finally {
      gate.restore();
      probe.restore();
    }
  });

  // B. 检查点出口 gate SQL 首轮失败：发布重试并重新探测能力，合法旧帧恰好送达一次。
  await withCompatFixture(async (f) => {
    const { sessionId } = await f.seedSession();
    await f.seedApproval(sessionId, '90 seconds');
    const legacyWs = await f.connectWs();
    const currentWs = await f.connectWs(f.ownerToken, { attentionProtocol: true });
    await f.markLegacy();
    const initial = await f.request('GET', `${attentionUrl}?limit=30`, undefined, f.ownerToken);
    expect(initial.statusCode, initial.body).toBe(200);
    await resetLegacyBeat(f);
    const res = await f.request('PATCH', `${attentionUrl}/preferences`, { quiet: true }, f.ownerToken);
    expect(res.statusCode, res.body).toBe(200);
    const revision = res.json().data.revision as string;
    await waitForFrame(currentWs.frames, (frame) =>
      frame.type === 'code.attention.changed' && frame.payload?.revision === revision, 3000);
    const legacyStart = legacyWs.frames.length;
    const probe = installLegacyCheckpointProbeFault(f, 'pass');
    const gate = installGateSqlFaultOnce(f);
    try {
      const legacyFrame = await waitForFrame(legacyWs.frames, (frame) =>
        frame.type === 'code.attention.changed' && frame.payload?.revision === revision, 5000);
      expect(legacyParserProof(legacyFrame)).not.toBeNull();
      await sleep(200);
      const matching = legacyWs.frames.slice(legacyStart).filter((frame) =>
        frame.type === 'code.attention.changed' && frame.payload?.revision === revision);
      expect(matching).toHaveLength(1);
      expect(gate.state.gateCalls).toBe(2);
      expect(probe.hits.length).toBeGreaterThanOrEqual(2);
      recordEvidence('legacy-probe-checkpoint-gate-sql-retry', {
        revision, gateCalls: gate.state.gateCalls, probeHits: probe.hits.map((hit) => ({ ...hit })),
        legacyFrameRevision: legacyFrame.payload?.revision, matchingFrameCount: matching.length,
        transport: 'real-loopback-WebSocket', database: usesPostgres ? 'postgres' : 'pglite',
      });
    } finally {
      gate.restore();
      probe.restore();
    }
  });

  // C. 交接后事务失败：普通出口（非旧端模式）已同步送出的当前协议帧只送一次，1011 补偿不重发；重连后无重复。
  await withCompatFixture(async (f) => {
    const { sessionId } = await f.seedSession();
    await f.seedApproval(sessionId, '90 seconds');
    const currentWs = await f.connectWs(f.ownerToken, { attentionProtocol: true });
    const fail = installPostHandoffTransactionFailure(f);
    try {
      const closed = waitForCloseWithTimeout(currentWs.ws, 2500);
      const res = await f.request('PATCH', `${attentionUrl}/preferences`, { quiet: true }, f.ownerToken);
      expect(res.statusCode, res.body).toBe(200);
      const revision = res.json().data.revision as string;
      const closeInfo = await closed;
      const sentFrames = currentWs.frames.filter((frame) =>
        frame.type === 'code.attention.changed' && frame.payload?.revision === revision);
      recordEvidence('legacy-probe-post-handoff-tx-failure-normal', {
        revision, closeInfo, sentFrameCount: sentFrames.length,
        failedTransactions: fail.state.failedTransactions,
        transport: 'real-loopback-WebSocket', database: usesPostgres ? 'postgres' : 'pglite',
      });
      expect(closeInfo).toEqual({ code: 1011, reason: 'ATTENTION_DELIVERY_FAILED' });
      expect(sentFrames).toHaveLength(1);
      expect(fail.state.failedTransactions).toBe(1);
      fail.restore();
      const reconnected = await f.connectWs(f.ownerToken, { attentionProtocol: true });
      await sleep(600);
      expect(reconnected.frames.filter((frame) =>
        frame.type === 'code.attention.changed' && frame.payload?.revision === revision)).toEqual([]);
      const next = await f.request('PATCH', `${attentionUrl}/preferences`, { quiet: false }, f.ownerToken);
      expect(next.statusCode, next.body).toBe(200);
      const nextRevision = next.json().data.revision as string;
      const nextFrame = await waitForFrame(reconnected.frames, (frame) =>
        frame.type === 'code.attention.changed' && frame.payload?.revision === nextRevision, 3000);
      expect(nextFrame.payload?.revision).toBe(nextRevision);
    } finally {
      fail.restore();
    }
  });

  // D. 交接后事务失败（旧端检查点出口）：旧帧只送一次，1011 补偿不重试不重发；重连后无重复。
  await withCompatFixture(async (f) => {
    const { sessionId } = await f.seedSession();
    await f.seedApproval(sessionId, '90 seconds');
    const legacyWs = await f.connectWs();
    const currentWs = await f.connectWs(f.ownerToken, { attentionProtocol: true });
    await f.markLegacy();
    const initial = await f.request('GET', `${attentionUrl}?limit=30`, undefined, f.ownerToken);
    expect(initial.statusCode, initial.body).toBe(200);
    await resetLegacyBeat(f);
    const res = await f.request('PATCH', `${attentionUrl}/preferences`, { quiet: true }, f.ownerToken);
    expect(res.statusCode, res.body).toBe(200);
    const revision = res.json().data.revision as string;
    await waitForFrame(currentWs.frames, (frame) =>
      frame.type === 'code.attention.changed' && frame.payload?.revision === revision, 3000);
    const legacyStart = legacyWs.frames.length;
    const fail = installPostHandoffTransactionFailure(f);
    const probe = installLegacyCheckpointProbeFault(f, 'pass');
    try {
      const legacyClosed = waitForCloseWithTimeout(legacyWs.ws, 5000);
      const currentClosed = waitForCloseWithTimeout(currentWs.ws, 5000);
      const legacyFrame = await waitForFrame(legacyWs.frames, (frame) =>
        frame.type === 'code.attention.changed' && frame.payload?.revision === revision, 5000);
      const [legacyClose, currentClose] = await Promise.all([legacyClosed, currentClosed]);
      expect(legacyClose).toEqual({ code: 1011, reason: 'ATTENTION_DELIVERY_FAILED' });
      expect(currentClose).toEqual({ code: 1011, reason: 'ATTENTION_DELIVERY_FAILED' });
      await sleep(200);
      const matching = legacyWs.frames.slice(legacyStart).filter((frame) =>
        frame.type === 'code.attention.changed' && frame.payload?.revision === revision);
      expect(matching).toHaveLength(1);
      expect(legacyFrame.payload?.revision).toBe(revision);
      expect(fail.state.failedTransactions).toBe(1);
      expect(probe.hits.filter((hit) => hit.action === 'pass').length).toBe(1);
      recordEvidence('legacy-probe-post-handoff-tx-failure-checkpoint', {
        revision, legacyClose, currentClose, legacyMatchingFrameCount: matching.length,
        failedTransactions: fail.state.failedTransactions,
        probeHits: probe.hits.map((hit) => ({ ...hit })),
        transport: 'real-loopback-WebSocket', database: usesPostgres ? 'postgres' : 'pglite',
      });
      fail.restore();
      const reconnectedLegacy = await f.connectWs();
      await sleep(700);
      expect(reconnectedLegacy.frames.filter((frame) =>
        frame.type === 'code.attention.changed' && frame.payload?.revision === revision)).toEqual([]);
    } finally {
      fail.restore();
      probe.restore();
    }
  });

  // E. 成功查询且明确无表：视为未迁移，不重试不补偿，直接按当前行为送达。
  await withCompatFixture(async (f) => {
    const { sessionId } = await f.seedSession();
    await f.seedApproval(sessionId, '90 seconds');
    const legacyWs = await f.connectWs();
    const currentWs = await f.connectWs(f.ownerToken, { attentionProtocol: true });
    await f.db.query('DROP TABLE code_attention_legacy_checkpoints');
    const probe = installLegacyCheckpointProbeFault(f, 'pass');
    try {
      const res = await f.request('PATCH', `${attentionUrl}/preferences`, { quiet: true }, f.ownerToken);
      expect(res.statusCode, res.body).toBe(200);
      const revision = res.json().data.revision as string;
      const currentFrame = await waitForFrame(currentWs.frames, (frame) =>
        frame.type === 'code.attention.changed' && frame.payload?.revision === revision, 3000);
      const legacyFrame = await waitForFrame(legacyWs.frames, (frame) =>
        frame.type === 'code.attention.changed' && frame.payload?.revision === revision, 3000);
      expect(currentFrame.payload?.revision).toBe(revision);
      expect(legacyFrame.payload?.revision).toBe(revision);
      expect(probe.hits.map((hit) => hit.action)).toEqual(['pass']);
      expect(legacyWs.ws.readyState).toBe(1);
      expect(currentWs.ws.readyState).toBe(1);
      recordEvidence('legacy-probe-no-table-success', {
        revision, probeHits: probe.hits.map((hit) => ({ ...hit })),
        currentFrameRevision: currentFrame.payload?.revision,
        legacyFrameRevision: legacyFrame.payload?.revision,
        connectionsOpen: true, transport: 'real-loopback-WebSocket',
        database: usesPostgres ? 'postgres' : 'pglite',
      });
    } finally {
      probe.restore();
    }
  });

  // F. 队列并发回归：首个写探测失败重试成功后入队，连续第二写合并发布，版本单调且节拍合法。
  await withCompatFixture(async (f) => {
    const { sessionId } = await f.seedSession();
    const approval = await f.seedApproval(sessionId, '90 seconds');
    const legacyWs = await f.connectWs();
    const currentWs = await f.connectWs(f.ownerToken, { attentionProtocol: true });
    await f.markLegacy();
    const initial = await f.request('GET', `${attentionUrl}?limit=30`, undefined, f.ownerToken);
    expect(initial.statusCode, initial.body).toBe(200);
    const epoch = await resetLegacyBeat(f);
    const legacyStart = legacyWs.frames.length;
    const probe = installLegacyCheckpointProbeFault(f, 'fail-once');
    try {
      const first = await f.request('PATCH', `${attentionUrl}/preferences`, { quiet: true }, f.ownerToken);
      expect(first.statusCode, first.body).toBe(200);
      const firstRevision = first.json().data.revision as string;
      const second = await f.request('PATCH', `${attentionUrl}/events`, {
        action: 'ignore', ids: [approval.eventId],
      }, f.ownerToken);
      expect(second.statusCode, second.body).toBe(200);
      const secondRevision = second.json().data.revision as string;
      await waitForFrame(currentWs.frames, (frame) =>
        frame.type === 'code.attention.changed' && frame.payload?.revision === secondRevision, 3000);
      const legacyFrame = await waitForFrame(legacyWs.frames, (frame) =>
        frame.type === 'code.attention.changed' && BigInt(String(frame.payload?.revision ?? '0')) >= BigInt(secondRevision), 6000);
      await sleep(200);
      const frames = legacyWs.frames.slice(legacyStart).filter((frame) => frame.type === 'code.attention.changed');
      const revisions = frames.map((frame) => String(frame.payload?.revision));
      expect(new Set(revisions).size).toBe(revisions.length);
      for (let index = 1; index < frames.length; index += 1) {
        expect(frames[index]!.receivedAt - frames[index - 1]!.receivedAt)
          .toBeGreaterThanOrEqual(ATTENTION_LEGACY_CHECKPOINT_INTERVAL_MS - 150);
      }
      expect(probe.hits[0]!.action).toBe('fail');
      expect(probe.hits.slice(1).every((hit) => hit.action === 'pass')).toBe(true);
      expect(BigInt(String(legacyFrame.payload?.revision))).toBeGreaterThanOrEqual(BigInt(secondRevision));
      recordEvidence('legacy-probe-queue-concurrency', {
        firstRevision, secondRevision, legacyRevisions: revisions,
        legacyFrameSpacingsMs: frames.slice(1).map((frame, index) => frame.receivedAt - frames[index]!.receivedAt),
        probeHits: probe.hits.map((hit) => ({ ...hit })),
        checkpointRevision: (await f.db.query<{ revision: string }>(
          `SELECT revision::text AS revision FROM code_attention_legacy_checkpoints
            WHERE owner_user_id = $1 AND data_epoch = $2::uuid`, [f.ownerId, epoch.dataEpoch]
        ))[0]?.revision ?? null,
        transport: 'real-loopback-WebSocket', database: usesPostgres ? 'postgres' : 'pglite',
      });
    } finally {
      probe.restore();
    }
  });

  // G. 权限变化回归：权限代推进后，当前与旧端均只收空 ID 全量失效，不泄露旧事项标识。
  await withCompatFixture(async (f) => {
    const { sessionId } = await f.seedSession();
    const approval = await f.seedApproval(sessionId, '90 seconds');
    const legacyWs = await f.connectWs();
    const currentWs = await f.connectWs(f.ownerToken, { attentionProtocol: true });
    await f.markLegacy();
    const initial = await f.request('GET', `${attentionUrl}?limit=30`, undefined, f.ownerToken);
    expect(initial.statusCode, initial.body).toBe(200);
    const epoch = await resetLegacyBeat(f);
    // 先暂停投递队列：写事务按旧权限代形成信号，随后推进权限代并提交，再交接发送。
    const hold = holdAttentionDeliveryChain(f);
    let released = false;
    try {
      const res = await f.request('PATCH', `${attentionUrl}/events`, {
        action: 'ignore', ids: [approval.eventId],
      }, f.ownerToken);
      expect(res.statusCode, res.body).toBe(200);
      const revision = res.json().data.revision as string;
      await f.db.query(
        `UPDATE code_attention_permission_state SET generation = generation + 1, updated_at = NOW() WHERE singleton`
      );
      await sleep(30);
      released = true;
      hold.release();
      const currentFrame = await waitForFrame(currentWs.frames, (frame) =>
        frame.type === 'code.attention.changed' && frame.payload?.revision === revision, 3000);
      const legacyFrame = await waitForFrame(legacyWs.frames, (frame) =>
        frame.type === 'code.attention.changed' && frame.payload?.revision === revision, 5000);
      expect(currentFrame.payload?.affectedIds).toEqual([]);
      expect(currentFrame.payload?.refetchAll).toBe(true);
      expect(legacyFrame.payload?.affectedIds).toEqual([]);
      expect(legacyFrame.payload?.refetchAll).toBe(true);
      expect(JSON.stringify([currentFrame.payload, legacyFrame.payload])).not.toContain(approval.eventId);
      expect(currentFrame.payload?.dataEpoch).toBe(epoch.dataEpoch);
      expect(legacyFrame.payload?.dataEpoch).toBe(epoch.dataEpoch);
      recordEvidence('legacy-probe-permission-change', {
        revision, currentPayload: currentFrame.payload, legacyPayload: legacyFrame.payload,
        transport: 'real-loopback-WebSocket', database: usesPostgres ? 'postgres' : 'pglite',
      });
    } finally {
      if (!released) hold.release();
    }
  });
}, 300_000);

function objectKeyName(objectKey: string): string {
  return objectKey.split('/').pop() ?? objectKey;
}

for (const action of ['ignore', 'unignore'] as const) {
  it(`S25 ${action} 可选 dataEpoch 契约：过期令牌 401/旧兼容 409、错代零写、匹配 200 与空白校验/旧 read 422`, async () => {
    await withCompatFixture(async (f) => {
      const { sessionId } = await f.seedSession();
      // 先真实推进一次数据代，取得一个曾有效的旧代值；再用同账号登录取得当前代有效令牌。
      const oldEpoch = await f.currentEpoch();
      const rotatedEpoch = randomUUID();
      await f.db.query(
        `UPDATE backup_restore_data_epoch SET data_epoch = $1::uuid, generation = generation + 1, updated_at = NOW()
          WHERE singleton`, [rotatedEpoch]
      );
      const login = await f.request('POST', '/api/v1/auth/login', {
        username: f.ownerUsername, password: f.ownerPassword,
      });
      expect(login.statusCode, login.body).toBe(200);
      const token = login.json().data.accessToken as string;
      const refreshToken = login.json().data.refreshToken as string;
      const me = await f.request('GET', '/api/v1/auth/me', undefined, token);
      expect(me.statusCode, me.body).toBe(200);
      const sid = me.json().data.sid as string;
      const epoch = await f.currentEpoch();
      expect(epoch.dataEpoch).toBe(rotatedEpoch);
      expect(epoch.generation).toBe(String(Number(oldEpoch.generation) + 1));
      const [userRow] = await f.db.query<{ token_version: number }>(
        'SELECT token_version::int AS token_version FROM users WHERE id = $1', [f.ownerId]
      );
      // 自然过期令牌：同账号、同登录、同数据代、签名有效，仅 exp 已过。
      const expiredToken = signAccessToken(
        { sub: f.ownerId, role: 'owner', tv: userRow!.token_version, sid, ep: epoch.dataEpoch },
        f.jwtSecret, -60
      );
      const expiredMe = await f.request('GET', '/api/v1/auth/me', undefined, expiredToken);
      expect(expiredMe.statusCode).toBe(401);

      const events = {
        expiredNoEpoch: await f.seedApproval(sessionId, '90 seconds'),
        expiredWithEpoch: await f.seedApproval(sessionId, '80 seconds'),
        wrongEpoch: await f.seedApproval(sessionId, '70 seconds'),
        matchEpoch: await f.seedApproval(sessionId, '60 seconds'),
        legacyNoEpoch: await f.seedApproval(sessionId, '50 seconds'),
      };
      if (action === 'unignore') {
        await f.db.query(
          `UPDATE code_attention_events SET ignored_at = NOW() WHERE owner_user_id = $1 AND id = ANY($2::uuid[])`,
          [f.ownerId, Object.values(events).map(({ eventId }) => eventId)]
        );
      }
      const ws = await f.connectWs(token, { attentionProtocol: true });
      const baseline = await f.request('GET', `${attentionUrl}?limit=100`, undefined, token, currentHeader);
      expect(baseline.statusCode, baseline.body).toBe(200);
      expect(baseline.json().data.counts).toEqual(action === 'ignore'
        ? { unreadCount: 5, pendingCount: 5, ignoredPendingCount: 0 }
        : { unreadCount: 0, pendingCount: 5, ignoredPendingCount: 5 });
      const snapshot = () => snapshotAttentionBusiness(f);
      const assertZeroAttentionFrames = async (start: number) => {
        await sleep(120);
        expect(ws.frames.slice(start).filter((frame) => frame.type.startsWith('code.attention.'))).toEqual([]);
      };
      const assertActionState = async (eventId: string, ignored: boolean) => {
        const [row] = await f.db.query<{ ignored_at: string | null }>(
          'SELECT ignored_at::text AS ignored_at FROM code_attention_events WHERE id = $1', [eventId]
        );
        if (ignored) expect(row?.ignored_at).toBeTruthy();
        else expect(row?.ignored_at).toBeNull();
      };
      const observations: Record<string, unknown> = {
        action, oldEpoch: oldEpoch.dataEpoch, currentEpoch: epoch.dataEpoch,
        expiredTokenExpired: true, zeroWriteVerified: true,
      };

      // ① 无 dataEpoch + 过期令牌：旧兼容门固定 409，零业务写、零 WS。
      {
        const before = await snapshot();
        const wsStart = ws.frames.length;
        const res = await f.request('PATCH', `${attentionUrl}/events`, {
          action, ids: [events.expiredNoEpoch.eventId],
        }, expiredToken);
        expect(res.statusCode, res.body).toBe(409);
        expect(res.json().error.code).toBe(ATTENTION_COMPAT_ERRORS.DATA_EPOCH_STALE);
        expect(await snapshot()).toEqual(before);
        await assertZeroAttentionFrames(wsStart);
        observations.noEpochExpiredStatus = res.statusCode;
        observations.noEpochExpiredCode = res.json().error.code;
      }

      // ② 带当前 dataEpoch + 过期令牌：进入真实鉴权返回 401，零业务写；真实刷新后凭原代补送一次成功。
      let refreshedToken = token;
      {
        const before = await snapshot();
        const wsStart = ws.frames.length;
        const res = await f.request('PATCH', `${attentionUrl}/events`, {
          action, ids: [events.expiredWithEpoch.eventId], dataEpoch: epoch.dataEpoch,
        }, expiredToken);
        expect(res.statusCode, res.body).toBe(401);
        expect(res.json().error.code).toBe(ErrorCode.UNAUTHORIZED);
        expect(await snapshot()).toEqual(before);
        await assertZeroAttentionFrames(wsStart);
        observations.currentEpochExpiredStatus = res.statusCode;
        observations.currentEpochExpiredCode = res.json().error.code;

        const intentId = randomUUID();
        const refreshed = await f.request('POST', '/api/v1/auth/refresh', {
          refreshToken, refreshProtocol: ATTENTION_REFRESH_PROTOCOL,
          sid, dataEpoch: epoch.dataEpoch, intentId,
        });
        expect(refreshed.statusCode, refreshed.body).toBe(200);
        expect(refreshed.json().data).toMatchObject({
          refreshProtocol: ATTENTION_REFRESH_PROTOCOL, sid, dataEpoch: epoch.dataEpoch,
          intentId, refreshToken,
        });
        refreshedToken = refreshed.json().data.accessToken as string;
        const replay = await f.request('PATCH', `${attentionUrl}/events`, {
          action, ids: [events.expiredWithEpoch.eventId], dataEpoch: epoch.dataEpoch,
        }, refreshedToken);
        expect(replay.statusCode, replay.body).toBe(200);
        const replayData = replay.json().data;
        expect(replayData.changedIds).toEqual([events.expiredWithEpoch.eventId]);
        await assertActionState(events.expiredWithEpoch.eventId, action === 'ignore');
        expect(replayData.counts).toEqual(action === 'ignore'
          ? { unreadCount: 4, pendingCount: 5, ignoredPendingCount: 1 }
          : { unreadCount: 1, pendingCount: 5, ignoredPendingCount: 4 });
        const afterGet = await f.request('GET', `${attentionUrl}?limit=100`, undefined, refreshedToken, currentHeader);
        expect(afterGet.statusCode).toBe(200);
        expect(afterGet.json().data.revision).toBe(replayData.revision);
        expect(afterGet.json().data.counts).toEqual(replayData.counts);
        await waitForFrame(ws.frames, (frame) =>
          frame.type === 'code.attention.changed' && frame.payload?.revision === replayData.revision, 5000);
        observations.refreshStatus = refreshed.statusCode;
        observations.refreshSid = refreshed.json().data.sid;
        observations.refreshDataEpoch = refreshed.json().data.dataEpoch;
        observations.refreshIntentId = refreshed.json().data.intentId;
        observations.refreshedReplayStatus = replay.statusCode;
        observations.refreshedReplayRevision = replayData.revision;
        observations.refreshedReplayCounts = replayData.counts;
      }

      // ③ 旧代/随机错代/首尾空白错代 + 有效当前代令牌：固定 409，事件、投影、版本与 WS 零变更。
      {
        const before = await snapshot();
        const wrongEpochs = [
          oldEpoch.dataEpoch,
          randomUUID(),
          `${epoch.dataEpoch} `,
          ` ${epoch.dataEpoch}`,
        ];
        const wrongStatuses: number[] = [];
        for (const wrongEpoch of wrongEpochs) {
          const wsStart = ws.frames.length;
          const res = await f.request('PATCH', `${attentionUrl}/events`, {
            action, ids: [events.wrongEpoch.eventId], dataEpoch: wrongEpoch,
          }, refreshedToken);
          expect(res.statusCode, res.body).toBe(409);
          expect(res.json().error.code).toBe(ATTENTION_COMPAT_ERRORS.DATA_EPOCH_STALE);
          expect(await snapshot()).toEqual(before);
          await assertZeroAttentionFrames(wsStart);
          wrongStatuses.push(res.statusCode);
        }
        await assertActionState(events.wrongEpoch.eventId, action === 'unignore');
        observations.wrongEpochVariants = wrongEpochs.map((value) => (
          value === oldEpoch.dataEpoch ? 'old-epoch' : value.includes(epoch.dataEpoch) ? 'padded-current' : 'random'
        ));
        observations.wrongEpochStatuses = wrongStatuses;
      }

      // ⑥ 有效令牌下空串/纯空白 dataEpoch：路由校验固定 400，零业务写。
      {
        const before = await snapshot();
        const invalidEpochs = ['', '   ', '\t\n '];
        const invalidStatuses: number[] = [];
        for (const invalidEpoch of invalidEpochs) {
          const wsStart = ws.frames.length;
          const res = await f.request('PATCH', `${attentionUrl}/events`, {
            action, ids: [events.matchEpoch.eventId], dataEpoch: invalidEpoch,
          }, refreshedToken);
          expect(res.statusCode, res.body).toBe(400);
          expect(res.json().error.code).toBe(ErrorCode.VALIDATION_ERROR);
          expect(await snapshot()).toEqual(before);
          await assertZeroAttentionFrames(wsStart);
          invalidStatuses.push(res.statusCode);
        }
        await assertActionState(events.matchEpoch.eventId, action === 'unignore');
        observations.invalidEpochStatuses = invalidStatuses;
      }

      // ④ 带匹配当前 dataEpoch + 有效令牌：200，正确更新 ignored_at、推进版本并返回同版计数。
      {
        const before = await snapshot();
        const res = await f.request('PATCH', `${attentionUrl}/events`, {
          action, ids: [events.matchEpoch.eventId], dataEpoch: epoch.dataEpoch,
        }, refreshedToken);
        expect(res.statusCode, res.body).toBe(200);
        const data = res.json().data;
        expect(data.changedIds).toEqual([events.matchEpoch.eventId]);
        expect(BigInt(data.revision)).toBeGreaterThan(BigInt(String(before.ownerState[0]?.revision ?? '0')));
        await assertActionState(events.matchEpoch.eventId, action === 'ignore');
        expect(data.counts).toEqual(action === 'ignore'
          ? { unreadCount: 3, pendingCount: 5, ignoredPendingCount: 2 }
          : { unreadCount: 2, pendingCount: 5, ignoredPendingCount: 3 });
        const afterGet = await f.request('GET', `${attentionUrl}?limit=100`, undefined, refreshedToken, currentHeader);
        expect(afterGet.statusCode).toBe(200);
        expect(afterGet.json().data.revision).toBe(data.revision);
        expect(afterGet.json().data.counts).toEqual(data.counts);
        const frame = await waitForFrame(ws.frames, (item) =>
          item.type === 'code.attention.changed' && item.payload?.revision === data.revision, 5000);
        expect(frame.payload?.affectedIds).toEqual([events.matchEpoch.eventId]);
        expect(frame.payload?.refetchAll).toBe(false);
        expect(frame.payload?.dataEpoch).toBe(epoch.dataEpoch);
        const after = await snapshot();
        expect(after.ownerState[0]?.revision).toBe(data.revision);
        expect(after.meta[0]?.source_revision).toBe(data.revision);
        observations.matchedEpochStatus = res.statusCode;
        observations.matchedEpochRevision = data.revision;
        observations.matchedEpochCounts = data.counts;
        observations.matchedEpochWsPayload = {
          revision: frame.payload?.revision, affectedIds: frame.payload?.affectedIds,
          refetchAll: frame.payload?.refetchAll, dataEpoch: frame.payload?.dataEpoch,
        };
      }

      // ⑤ 有效同代旧写（无 dataEpoch）：照常 200，状态与版本对应推进。
      {
        const before = await snapshot();
        const res = await f.request('PATCH', `${attentionUrl}/events`, {
          action, ids: [events.legacyNoEpoch.eventId],
        }, refreshedToken);
        expect(res.statusCode, res.body).toBe(200);
        const data = res.json().data;
        expect(data.changedIds).toEqual([events.legacyNoEpoch.eventId]);
        expect(BigInt(data.revision)).toBeGreaterThan(BigInt(String(before.ownerState[0]?.revision ?? '0')));
        await assertActionState(events.legacyNoEpoch.eventId, action === 'ignore');
        expect(data.counts).toEqual(action === 'ignore'
          ? { unreadCount: 2, pendingCount: 5, ignoredPendingCount: 3 }
          : { unreadCount: 3, pendingCount: 5, ignoredPendingCount: 2 });
        const afterGet = await f.request('GET', `${attentionUrl}?limit=100`, undefined, refreshedToken, currentHeader);
        expect(afterGet.statusCode).toBe(200);
        expect(afterGet.json().data.revision).toBe(data.revision);
        expect(afterGet.json().data.counts).toEqual(data.counts);
        await waitForFrame(ws.frames, (item) =>
          item.type === 'code.attention.changed' && item.payload?.revision === data.revision, 5000);
        observations.legacyNoEpochStatus = res.statusCode;
        observations.legacyNoEpochRevision = data.revision;
        observations.legacyNoEpochCounts = data.counts;
      }

      // ⑦ 旧 action=read 仍固定 422，业务状态、版本、投影与 WS 零变更。
      {
        const before = await snapshot();
        const wsStart = ws.frames.length;
        const res = await f.request('PATCH', `${attentionUrl}/events`, {
          action: 'read', ids: [events.wrongEpoch.eventId], dataEpoch: epoch.dataEpoch,
        }, refreshedToken, currentHeader);
        expect(res.statusCode, res.body).toBe(422);
        expect(res.json().error.code).toBe('ATTENTION_READ_CLIENT_UPGRADE');
        expect(await snapshot()).toEqual(before);
        await assertZeroAttentionFrames(wsStart);
        observations.oldReadStatus = res.statusCode;
        observations.oldReadCode = res.json().error.code;
      }

      recordEvidence(`s25-epoch-contracts-${action}`, observations);
    });
  }, 120_000);
}

it.runIf(usesPostgres)(
  'S25 隔离 PG16.13 显式数据代写与换代更新串行：FOR SHARE 持有至提交，换代先完成时旧意图写前 409',
  async () => {
    await withCompatFixture(async (f) => {
      const { sessionId } = await f.seedSession();
      const epoch = await f.currentEpoch();
      const target = await f.seedApproval(sessionId, '60 seconds');
      const blocker = new pg.Client({ connectionString: f.databaseUrl });
      const updater = new pg.Client({ connectionString: f.databaseUrl });
      const observer = new pg.Client({ connectionString: f.databaseUrl });
      await Promise.all([blocker.connect(), updater.connect(), observer.connect()]);
      let blockerInTx = false;
      let updaterInTx = false;
      try {
        const [blockerPidRow] = (await blocker.query<{ pid: number }>(
          'SELECT pg_backend_pid()::int AS pid'
        )).rows;
        const blockerPid = Number(blockerPidRow!.pid);
        const [updaterPidRow] = (await updater.query<{ pid: number }>(
          'SELECT pg_backend_pid()::int AS pid'
        )).rows;
        const updaterPid = Number(updaterPidRow!.pid);

        // A. 写事务先取得数据代 FOR SHARE 并持有到提交：外部会话行锁让其暂停在后续锁上，
        // 此时真实换代 UPDATE 必须被该写事务阻塞；释放后写先 200，换代随后完成。
        await blocker.query('BEGIN');
        blockerInTx = true;
        await blocker.query('SELECT id FROM code_sessions WHERE id = $1 FOR UPDATE', [sessionId]);
        const patchStartedAt = Date.now();
        const patchPromise = f.request('PATCH', `${attentionUrl}/events`, {
          action: 'ignore', ids: [target.eventId], dataEpoch: epoch.dataEpoch,
        }, f.ownerToken);
        let patchPid: number | null = null;
        const findDeadline = Date.now() + 5000;
        while (Date.now() < findDeadline) {
          const { rows } = await observer.query<{ pid: number; pids: number[]; query: string }>(
            `SELECT a.pid::int AS pid, pg_blocking_pids(a.pid) AS pids, a.query
               FROM pg_stat_activity a
              WHERE a.datname = current_database()
                AND a.wait_event_type = 'Lock'
                AND pg_blocking_pids(a.pid) @> ARRAY[$1::int]
                AND a.query ILIKE '%code_sessions%'`,
            [blockerPid]
          );
          const found = rows.find((row) => row.query.includes('FOR UPDATE'));
          if (found) { patchPid = Number(found.pid); break; }
          await sleep(10);
        }
        expect(patchPid, '未观察到显式数据代写等待会话行锁').toBeTruthy();
        const [beforeWriteRow] = (await observer.query<{ ignored_at: string | null }>(
          'SELECT ignored_at::text AS ignored_at FROM code_attention_events WHERE id = $1', [target.eventId]
        )).rows;
        expect(beforeWriteRow?.ignored_at).toBeNull();
        const nextEpoch = randomUUID();
        const epochUpdateStartedAt = Date.now();
        let epochUpdateSettled = false;
        const epochUpdate = updater.query<{ data_epoch: string; generation: string }>(
          `UPDATE backup_restore_data_epoch
              SET data_epoch = $1::uuid, generation = generation + 1, updated_at = NOW()
            WHERE singleton
            RETURNING data_epoch::text AS data_epoch, generation::text AS generation`,
          [nextEpoch]
        );
        void epochUpdate.then(() => { epochUpdateSettled = true; }, () => { epochUpdateSettled = true; });
        const blockingSamples: Array<{ at: number; pids: number[] }> = [];
        let blockedByPatch = false;
        const blockDeadline = Date.now() + 3000;
        while (Date.now() < blockDeadline) {
          const [row] = (await observer.query<{ pids: number[] }>(
            'SELECT pg_blocking_pids($1::int) AS pids', [updaterPid]
          )).rows;
          const pids = (row?.pids ?? []).map(Number);
          blockingSamples.push({ at: Date.now(), pids });
          if (pids.includes(patchPid!)) { blockedByPatch = true; break; }
          await sleep(10);
        }
        expect(blockedByPatch, '换代更新未被显式数据代写的 FOR SHARE 阻塞').toBe(true);
        expect(epochUpdateSettled).toBe(false);
        const blockedObservedAt = Date.now();
        await blocker.query('ROLLBACK');
        blockerInTx = false;
        const patchRes = await patchPromise;
        expect(patchRes.statusCode, patchRes.body).toBe(200);
        expect(patchRes.json().data.changedIds).toEqual([target.eventId]);
        const [afterWriteRow] = (await observer.query<{ ignored_at: string | null }>(
          'SELECT ignored_at::text AS ignored_at FROM code_attention_events WHERE id = $1', [target.eventId]
        )).rows;
        expect(afterWriteRow?.ignored_at).toBeTruthy();
        const [updated] = (await epochUpdate).rows;
        expect(updated?.data_epoch).toBe(nextEpoch);
        expect(updated?.generation).toBe(String(Number(epoch.generation) + 1));
        const epochUpdateSettledAt = Date.now();
        recordEvidence('s25-pg-epoch-write-first-serializes', evidenceCalibration({
          scenario: 'write-first', blockerPid, updaterPid, patchPid,
          blockingSamples, blockedByPatch, epochUpdateSettledBeforeRelease: false,
          patchStartedAt, blockedObservedAt, epochUpdateStartedAt, epochUpdateSettledAt,
          patchStatus: patchRes.statusCode, patchRevision: patchRes.json().data.revision,
          epochBefore: epoch.dataEpoch, epochAfter: updated?.data_epoch,
          ignoredAtAfterWrite: afterWriteRow?.ignored_at,
          transport: 'real-loopback-WebSocket', database: 'postgres',
        }));

        // B. 换代先提交：旧意图在数据代行锁释放后读到新代并固定 409，业务行、版本、投影与 WS 零变更。
        const login = await f.request('POST', '/api/v1/auth/login', {
          username: f.ownerUsername, password: f.ownerPassword,
        });
        expect(login.statusCode, login.body).toBe(200);
        const currentToken = login.json().data.accessToken as string;
        const currentMe = await f.request('GET', '/api/v1/auth/me', undefined, currentToken);
        expect(currentMe.statusCode).toBe(200);
        expect(currentMe.json().data.dataEpoch).toBe(nextEpoch);
        const target2 = await f.seedApproval(sessionId, '50 seconds');
        const currentWs = await f.connectWs(currentToken, { attentionProtocol: true });
        const baseline = await f.request('GET', `${attentionUrl}?limit=100`, undefined, currentToken, currentHeader);
        expect(baseline.statusCode, baseline.body).toBe(200);
        const before = await snapshotAttentionBusiness(f);
        const wsStart = currentWs.frames.length;
        await updater.query('BEGIN');
        updaterInTx = true;
        const epoch3 = randomUUID();
        await updater.query(
          `UPDATE backup_restore_data_epoch
              SET data_epoch = $1::uuid, generation = generation + 1, updated_at = NOW()
            WHERE singleton`, [epoch3]
        );
        const oldIntentStartedAt = Date.now();
        const oldIntentPromise = f.request('PATCH', `${attentionUrl}/events`, {
          action: 'ignore', ids: [target2.eventId], dataEpoch: nextEpoch,
        }, currentToken);
        let oldIntentPid: number | null = null;
        const waitDeadline = Date.now() + 5000;
        while (Date.now() < waitDeadline) {
          const { rows } = await observer.query<{ pid: number; pids: number[]; query: string }>(
            `SELECT a.pid::int AS pid, pg_blocking_pids(a.pid) AS pids, a.query
               FROM pg_stat_activity a
              WHERE a.datname = current_database()
                AND a.wait_event_type = 'Lock'
                AND pg_blocking_pids(a.pid) @> ARRAY[$1::int]
                AND a.query ILIKE '%backup_restore_data_epoch%'`,
            [updaterPid]
          );
          const found = rows.find((row) => row.query.includes('FOR SHARE'));
          if (found) { oldIntentPid = Number(found.pid); break; }
          await sleep(10);
        }
        expect(oldIntentPid, '未观察到旧意图写等待数据代 FOR SHARE').toBeTruthy();
        expect(await snapshotAttentionBusiness(f)).toEqual(before);
        await sleep(120);
        expect(currentWs.frames.slice(wsStart)
          .filter((frame) => frame.type.startsWith('code.attention.'))).toEqual([]);
        const blockedObservedAt2 = Date.now();
        await updater.query('COMMIT');
        updaterInTx = false;
        const oldIntentRes = await oldIntentPromise;
        expect(oldIntentRes.statusCode, oldIntentRes.body).toBe(409);
        expect(oldIntentRes.json().error.code).toBe(ATTENTION_COMPAT_ERRORS.DATA_EPOCH_STALE);
        const after = await snapshotAttentionBusiness(f);
        expect(after).toEqual(before);
        await sleep(120);
        expect(currentWs.frames.slice(wsStart)
          .filter((frame) => frame.type.startsWith('code.attention.'))).toEqual([]);
        const [eventAfter] = await f.db.query<{ ignored_at: string | null }>(
          'SELECT ignored_at::text AS ignored_at FROM code_attention_events WHERE id = $1', [target2.eventId]
        );
        expect(eventAfter?.ignored_at).toBeNull();
        recordEvidence('s25-pg-epoch-change-first-rejects', evidenceCalibration({
          scenario: 'epoch-change-first', updaterPid, oldIntentPid,
          oldIntentStartedAt, blockedObservedAt: blockedObservedAt2,
          oldIntentStatus: oldIntentRes.statusCode, oldIntentCode: oldIntentRes.json().error.code,
          revisionBefore: before.ownerState[0]?.revision, revisionAfter: after.ownerState[0]?.revision,
          eventIgnoredAtAfter: eventAfter?.ignored_at,
          attentionFrames: 0, epochBefore: nextEpoch, epochAfter: epoch3,
          transport: 'real-loopback-WebSocket', database: 'postgres',
        }));
      } finally {
        if (blockerInTx) await blocker.query('ROLLBACK').catch(() => {});
        if (updaterInTx) await updater.query('ROLLBACK').catch(() => {});
        await Promise.all([
          blocker.end().catch(() => {}), updater.end().catch(() => {}), observer.end().catch(() => {}),
        ]);
      }
    });
  },
  120_000
);

for (const action of ['ignore', 'unignore', 'read'] as const) {
  it(`S25 ${action} 权限代写契约：畸形 400、错代/产品归档后旧代 409 零写、匹配 200 与省略兼容`, async () => {
    await withCompatFixture(async (f) => {
      const archived = await f.seedSession();
      const { sessionId } = await f.seedSession();
      const epoch = await f.currentEpoch();
      const permission = await currentPermissionGenerationOf(f);
      const malformedTarget = await f.seedApproval(sessionId, '95 seconds');
      const wrongEpochTarget = await f.seedApproval(sessionId, '85 seconds');
      const wrongPermTarget = await f.seedApproval(sessionId, '75 seconds');
      const matchTarget = await f.seedApproval(sessionId, '65 seconds');
      const legacyTarget = await f.seedApproval(sessionId, '55 seconds');
      const archiveStaleTarget = await f.seedApproval(sessionId, '45 seconds');
      const archiveFreshTarget = await f.seedApproval(sessionId, '35 seconds');
      const missingControlTarget = await f.seedApproval(sessionId, '25 seconds');
      const archiveSource = await f.seedApproval(archived.sessionId, '15 seconds');
      if (action === 'unignore') {
        await f.db.query(
          `UPDATE code_attention_events SET ignored_at = NOW() WHERE owner_user_id = $1 AND id = ANY($2::uuid[])`,
          [f.ownerId, [malformedTarget, wrongEpochTarget, wrongPermTarget, matchTarget,
            legacyTarget, archiveStaleTarget, archiveFreshTarget, missingControlTarget, archiveSource]
            .map(({ eventId }) => eventId)]
        );
      }
      const ws = await f.connectWs(f.ownerToken, { attentionProtocol: true });
      const baseline = await f.request('GET', `${attentionUrl}?limit=100`, undefined, f.ownerToken, currentHeader);
      expect(baseline.statusCode, baseline.body).toBe(200);
      const snapshot = () => snapshotAttentionBusiness(f);
      const assertZeroAttentionFrames = async (start: number) => {
        await sleep(120);
        expect(ws.frames.slice(start).filter((frame) => frame.type.startsWith('code.attention.'))).toEqual([]);
      };
      const assertTargetActionState = async (eventId: string, changed: boolean) => {
        const [row] = await f.db.query<{ read_at: string | null; ignored_at: string | null }>(
          `SELECT read_at::text AS read_at, ignored_at::text AS ignored_at
             FROM code_attention_events WHERE id = $1`, [eventId]
        );
        if (action === 'ignore') expect(Boolean(row?.ignored_at)).toBe(changed);
        else if (action === 'unignore') expect(Boolean(row?.ignored_at)).toBe(!changed);
        else expect(Boolean(row?.read_at)).toBe(changed);
      };
      const send = async (
        eventId: string,
        options: {
          token?: string; dataEpoch?: string; permissionGeneration?: unknown; omitPermission?: boolean;
          extraBody?: Record<string, unknown>;
        } = {}
      ) => {
        const token = options.token ?? f.ownerToken;
        if (action === 'read') {
          const body: Record<string, unknown> = { ...(options.extraBody ?? {}) };
          if (!options.omitPermission) body.permissionGeneration = options.permissionGeneration;
          return f.request('PATCH', `${attentionUrl}/events/${eventId}/read`,
            Object.keys(body).length ? body : undefined, token);
        }
        const body: Record<string, unknown> = { action, ids: [eventId], ...(options.extraBody ?? {}) };
        if (options.dataEpoch !== undefined) body.dataEpoch = options.dataEpoch;
        if (!options.omitPermission) body.permissionGeneration = options.permissionGeneration;
        return f.request('PATCH', `${attentionUrl}/events`, body, token);
      };
      const observations: Record<string, unknown> = {
        action, dataEpoch: epoch.dataEpoch, permissionGeneration: permission, zeroWriteVerified: true,
      };

      // ① 畸形权限代：规范十进制字符串正则逐类拒绝 400，零事件/投影/版本与 WS 变更。
      {
        const before = await snapshot();
        const wsStart = ws.frames.length;
        const malformed = ['', ' 1', '01', '-1', '1.0', 1, '12345678901234567890123456'];
        for (const value of malformed) {
          const res = await send(malformedTarget.eventId, {
            dataEpoch: epoch.dataEpoch, permissionGeneration: value,
          });
          expect(res.statusCode, `${String(value)}: ${res.body}`).toBe(400);
          expect(res.json().error.code).toBe(ErrorCode.VALIDATION_ERROR);
          expect(await snapshot()).toEqual(before);
        }
        await assertTargetActionState(malformedTarget.eventId, false);
        await assertZeroAttentionFrames(wsStart);
        observations.malformedValues = malformed;
        observations.malformedStatuses = malformed.map(() => 400);
      }

      // ② 数据代冲突仍固定 409 DATA_EPOCH_STALE，零业务写；单条标读不新增数据代正文字段。
      if (action === 'read') {
        const before = await snapshot();
        const wsStart = ws.frames.length;
        const rejected = await send(wrongEpochTarget.eventId, {
          permissionGeneration: permission, extraBody: { dataEpoch: epoch.dataEpoch },
        });
        expect(rejected.statusCode, rejected.body).toBe(400);
        expect(rejected.json().error.code).toBe(ErrorCode.VALIDATION_ERROR);
        expect(await snapshot()).toEqual(before);
        await assertZeroAttentionFrames(wsStart);
        observations.readDataEpochBodyStatus = rejected.statusCode;
      } else {
        const before = await snapshot();
        const wsStart = ws.frames.length;
        const wrongEpoch = await send(wrongEpochTarget.eventId, {
          dataEpoch: randomUUID(), permissionGeneration: permission,
        });
        expect(wrongEpoch.statusCode, wrongEpoch.body).toBe(409);
        expect(wrongEpoch.json().error.code).toBe(ATTENTION_COMPAT_ERRORS.DATA_EPOCH_STALE);
        expect(await snapshot()).toEqual(before);
        await assertTargetActionState(wrongEpochTarget.eventId, false);
        await assertZeroAttentionFrames(wsStart);
        observations.dataEpochConflictStatus = wrongEpoch.statusCode;
        observations.dataEpochConflictCode = wrongEpoch.json().error.code;
      }

      // ③ 有效格式但错代：固定 409 ATTENTION_PERMISSION_GENERATION_STALE，事件/投影/版本/WS 零变更。
      {
        const before = await snapshot();
        const wsStart = ws.frames.length;
        const wrongPermission = (BigInt(permission) + 1n).toString();
        const res = await send(wrongPermTarget.eventId, {
          dataEpoch: epoch.dataEpoch, permissionGeneration: wrongPermission,
        });
        expect(res.statusCode, res.body).toBe(409);
        expect(res.json().error.code).toBe('ATTENTION_PERMISSION_GENERATION_STALE');
        expect(await snapshot()).toEqual(before);
        await assertTargetActionState(wrongPermTarget.eventId, false);
        await assertZeroAttentionFrames(wsStart);
        observations.wrongPermissionStatus = res.statusCode;
        observations.wrongPermissionCode = res.json().error.code;
      }

      // ④ 匹配当前权限代与数据代：200 正常更新、推进版本、返回同版计数并发送对应事项帧。
      {
        const before = await snapshot();
        const beforeRevision = String(before.ownerState[0]?.revision ?? '0');
        const res = await send(matchTarget.eventId, {
          dataEpoch: epoch.dataEpoch, permissionGeneration: permission,
        });
        expect(res.statusCode, res.body).toBe(200);
        const data = res.json().data;
        expect(data.changedIds).toEqual([matchTarget.eventId]);
        expect(BigInt(data.revision)).toBeGreaterThan(BigInt(beforeRevision));
        await assertTargetActionState(matchTarget.eventId, true);
        const afterGet = await f.request('GET', `${attentionUrl}?limit=100`, undefined, f.ownerToken, currentHeader);
        expect(afterGet.statusCode, afterGet.body).toBe(200);
        expect(afterGet.json().data.revision).toBe(data.revision);
        expect(afterGet.json().data.counts).toEqual(data.counts);
        const frame = await waitForFrame(ws.frames, (item) =>
          item.type === 'code.attention.changed' && item.payload?.revision === data.revision, 5000);
        expect(frame.payload?.affectedIds).toEqual([matchTarget.eventId]);
        expect(frame.payload?.dataEpoch).toBe(epoch.dataEpoch);
        observations.matchStatus = res.statusCode;
        observations.matchRevision = data.revision;
        observations.matchCounts = data.counts;
        observations.matchWsAffectedIds = frame.payload?.affectedIds;
      }

      // ⑤ 省略 permissionGeneration 的既有调用保持原语义（旧忽略/撤销无代与单条无正文）。
      {
        const res = await send(legacyTarget.eventId, { omitPermission: true });
        expect(res.statusCode, res.body).toBe(200);
        const data = res.json().data;
        expect(data.changedIds).toEqual([legacyTarget.eventId]);
        await assertTargetActionState(legacyTarget.eventId, true);
        const afterGet = await f.request('GET', `${attentionUrl}?limit=100`, undefined, f.ownerToken, currentHeader);
        expect(afterGet.statusCode, afterGet.body).toBe(200);
        expect(afterGet.json().data.counts).toEqual(data.counts);
        await waitForFrame(ws.frames, (item) =>
          item.type === 'code.attention.changed' && item.payload?.revision === data.revision, 5000);
        observations.legacyOmittedStatus = res.statusCode;
        observations.legacyOmittedRevision = data.revision;
      }

      // ⑥ 真实产品归档另一会话推进权限代：原权限代旧点击固定 409 且在该请求内零写/零帧，新代可正常写。
      {
        const archiveStart = ws.frames.length;
        const archiveRes = await f.request('POST', `/api/v1/code/sessions/${archived.sessionId}/archive`,
          undefined, f.ownerToken);
        expect(archiveRes.statusCode, archiveRes.body).toBe(200);
        const afterPermission = await currentPermissionGenerationOf(f);
        expect(afterPermission).not.toBe(permission);
        expect(BigInt(afterPermission)).toBeGreaterThan(BigInt(permission));
        await vi.waitFor(() => {
          expect(ws.frames.slice(archiveStart).some((frame) =>
            frame.type === 'code.attention.changed')).toBe(true);
        }, { timeout: 5000, interval: 20 });
        await sleep(120);
        const beforeOldClick = await snapshot();
        const wsStart = ws.frames.length;
        const staleClick = await send(archiveStaleTarget.eventId, {
          dataEpoch: epoch.dataEpoch, permissionGeneration: permission,
        });
        expect(staleClick.statusCode, staleClick.body).toBe(409);
        expect(staleClick.json().error.code).toBe('ATTENTION_PERMISSION_GENERATION_STALE');
        expect(await snapshot()).toEqual(beforeOldClick);
        await assertTargetActionState(archiveStaleTarget.eventId, false);
        await assertZeroAttentionFrames(wsStart);
        const freshClick = await send(archiveFreshTarget.eventId, {
          dataEpoch: epoch.dataEpoch, permissionGeneration: afterPermission,
        });
        expect(freshClick.statusCode, freshClick.body).toBe(200);
        await assertTargetActionState(archiveFreshTarget.eventId, true);
        expect(freshClick.json().data.changedIds).toEqual([archiveFreshTarget.eventId]);
        observations.archivePermissionBefore = permission;
        observations.archivePermissionAfter = afterPermission;
        observations.archiveSourceEventId = archiveSource.eventId;
        observations.archiveOldClickStatus = staleClick.statusCode;
        observations.archiveOldClickCode = staleClick.json().error.code;
        observations.archiveFreshClickStatus = freshClick.statusCode;
      }

      // ⑦ 家人携带权限代仍由真实主人门禁 403 拒绝，零业务写。
      {
        const invite = await f.request('POST', '/api/v1/family/invites', { maxUses: 5 }, f.ownerToken);
        expect(invite.statusCode, invite.body).toBe(201);
        const joined = await f.request('POST', '/api/v1/auth/join-invite', {
          username: `compat_perm_${randomUUID().slice(0, 8)}`, displayName: 'Family',
          password: `Test-Fam-${randomUUID()}`, inviteCode: invite.json().data.code,
        });
        expect(joined.statusCode, joined.body).toBe(201);
        const familyToken = joined.json().data.accessToken as string;
        const before = await snapshot();
        const wsStart = ws.frames.length;
        const res = await send(archiveFreshTarget.eventId, {
          token: familyToken, dataEpoch: epoch.dataEpoch,
          permissionGeneration: await currentPermissionGenerationOf(f),
        });
        expect(res.statusCode, res.body).toBe(403);
        expect(await snapshot()).toEqual(before);
        await assertZeroAttentionFrames(wsStart);
        observations.familyStatus = res.statusCode;
      }

      // ⑧ 权限控制行缺失：固定 409 ATTENTION_PERMISSION_GENERATION_STALE，零业务写/零帧。
      {
        const before = await snapshot();
        const wsStart = ws.frames.length;
        const current = await currentPermissionGenerationOf(f);
        await f.db.query('DELETE FROM code_attention_permission_state');
        const res = await send(missingControlTarget.eventId, {
          dataEpoch: epoch.dataEpoch, permissionGeneration: current,
        });
        expect(res.statusCode, res.body).toBe(409);
        expect(res.json().error.code).toBe('ATTENTION_PERMISSION_GENERATION_STALE');
        expect(await snapshot()).toEqual(before);
        await assertTargetActionState(missingControlTarget.eventId, false);
        await assertZeroAttentionFrames(wsStart);
        observations.missingControlStatus = res.statusCode;
        observations.missingControlCode = res.json().error.code;
      }

      recordEvidence(`s25-permission-contracts-${action}`, observations);
    });
  }, 120_000);
}

it.runIf(usesPostgres)(
  'S25 隔离 PG16.13 权限代写先行：patch 持权限共享锁与来源锁时真实归档先等待到期来源锁再推进权限代，释放后串行完成且无死锁',
  async () => {
    await withCompatFixture(async (f) => {
      const { sessionId } = await f.seedSession();
      const archiveSession = await f.seedSession();
      const expiredSession = await f.seedSession();
      const target = await f.seedApproval(sessionId, '90 seconds');
      const archivedSource = await f.seedApproval(archiveSession.sessionId, '80 seconds');
      const epoch = await f.currentEpoch();
      const permission = await currentPermissionGenerationOf(f);
      await f.db.query(
        `INSERT INTO code_attention_owner_state (owner_user_id, revision)
         VALUES ($1, 1) ON CONFLICT (owner_user_id) DO NOTHING`, [f.ownerId]
      );
      const expiredId = randomUUID();
      await f.db.query(
        `INSERT INTO code_attention_events
           (id, owner_user_id, code_session_id, kind, source_key, source_id, occurred_at)
         VALUES ($1, $2, $3, 'failed', $4, NULL, NOW() - INTERVAL '200 hours')`,
        [expiredId, f.ownerId, expiredSession.sessionId, `run:seq:${randomUUID()}`]
      );
      const blocker = new pg.Client({ connectionString: f.databaseUrl });
      const observer = new pg.Client({ connectionString: f.databaseUrl });
      await Promise.all([blocker.connect(), observer.connect()]);
      let blockerInTx = false;
      try {
        const [blockerPidRow] = (await blocker.query<{ pid: number }>(
          'SELECT pg_backend_pid()::int AS pid'
        )).rows;
        const blockerPid = Number(blockerPidRow!.pid);
        await blocker.query('BEGIN');
        blockerInTx = true;
        await blocker.query(
          'SELECT owner_user_id FROM code_attention_owner_state WHERE owner_user_id = $1 FOR UPDATE',
          [f.ownerId]
        );
        const patchStartedAt = Date.now();
        const patchPromise = f.request('PATCH', `${attentionUrl}/events`, {
          action: 'ignore', ids: [target.eventId],
          dataEpoch: epoch.dataEpoch, permissionGeneration: permission,
        }, f.ownerToken);
        let patchPid: number | null = null;
        const patchDeadline = Date.now() + 5000;
        while (Date.now() < patchDeadline) {
          const { rows } = await observer.query<{ pid: number; pids: number[]; query: string }>(
            `SELECT a.pid::int AS pid, pg_blocking_pids(a.pid) AS pids, a.query
               FROM pg_stat_activity a
              WHERE a.datname = current_database()
                AND a.wait_event_type = 'Lock'
                AND pg_blocking_pids(a.pid) @> ARRAY[$1::int]
                AND a.query ILIKE '%code_attention_owner_state%'`,
            [blockerPid]
          );
          const found = rows.find((row) => row.query.includes('INSERT INTO code_attention_owner_state'));
          if (found) { patchPid = Number(found.pid); break; }
          await sleep(10);
        }
        expect(patchPid, '未观察到持权限代锁的写事务等待账号版本行锁').toBeTruthy();
        const permissionLocks = (await observer.query<{ count: string }>(
          `SELECT COUNT(*)::text AS count FROM pg_locks
            WHERE pid = $1 AND relation = 'code_attention_permission_state'::regclass AND granted`,
          [patchPid]
        )).rows[0];
        expect(Number(permissionLocks?.count ?? 0)).toBeGreaterThan(0);
        const archiveStartedAt = Date.now();
        const archivePromise = f.request('POST', `/api/v1/code/sessions/${archiveSession.sessionId}/archive`,
          undefined, f.ownerToken);
        let archivePromiseSettled = false;
        void archivePromise.then(() => { archivePromiseSettled = true; }, () => { archivePromiseSettled = true; });
        let archivePid: number | null = null;
        const archiveWaitSamples: Array<{ at: number; pid: number; pids: number[]; query: string }> = [];
        const archiveDeadline = Date.now() + 5000;
        while (Date.now() < archiveDeadline) {
          const { rows } = await observer.query<{ pid: number; pids: number[]; query: string }>(
            `SELECT a.pid::int AS pid, pg_blocking_pids(a.pid) AS pids, a.query
               FROM pg_stat_activity a
              WHERE a.datname = current_database()
                AND a.wait_event_type = 'Lock'
                AND pg_blocking_pids(a.pid) @> ARRAY[$1::int]
                AND a.query ILIKE '%code_attention_events%'
                AND a.query ILIKE '%FOR UPDATE%'`,
            [patchPid]
          );
          const found = rows.find((row) =>
            row.query.includes('ORDER BY e.id') && row.query.includes('FOR UPDATE'));
          if (found) {
            archivePid = Number(found.pid);
            archiveWaitSamples.push({ at: Date.now(), pid: archivePid, pids: found.pids.map(Number), query: found.query });
            break;
          }
          await sleep(10);
        }
        expect(archivePid, '未观察到归档先按 ORDER BY e.id 等待 patch 持有的到期来源锁').toBeTruthy();
        expect(archivePromiseSettled).toBe(false);
        const permissionLocksBeforeRelease = await observer.query<{ count: string }>(
          `SELECT COUNT(*)::text AS count FROM pg_locks
            WHERE pid = $1 AND relation = 'code_attention_permission_state'::regclass`,
          [archivePid]
        );
        expect(Number(permissionLocksBeforeRelease.rows[0]?.count ?? -1)).toBe(0);
        const [permissionBeforeRelease] = (await observer.query<{ permission_generation: string }>(
          `SELECT (p.generation * 1000000 + u.token_version)::text AS permission_generation
             FROM code_attention_permission_state p CROSS JOIN users u WHERE u.id = $1`, [f.ownerId]
        )).rows;
        expect(permissionBeforeRelease?.permission_generation).toBe(permission);
        const blockedObservedAt = Date.now();
        await blocker.query('ROLLBACK');
        blockerInTx = false;
        const patchRes = await patchPromise;
        expect(patchRes.statusCode, patchRes.body).toBe(200);
        expect(patchRes.json().data.changedIds).toEqual([target.eventId]);
        const archiveRes = await archivePromise;
        expect(archiveRes.statusCode, archiveRes.body).toBe(200);
        const afterPermission = await currentPermissionGenerationOf(f);
        expect(BigInt(afterPermission)).toBeGreaterThan(BigInt(permission));
        const [targetRow] = (await observer.query<{ ignored_at: string | null }>(
          'SELECT ignored_at::text AS ignored_at FROM code_attention_events WHERE id = $1', [target.eventId]
        )).rows;
        expect(targetRow?.ignored_at).toBeTruthy();
        const [expiredRow] = (await observer.query<{ settled_reason: string | null }>(
          'SELECT settled_reason FROM code_attention_events WHERE id = $1', [expiredId]
        )).rows;
        expect(expiredRow?.settled_reason).toBe('expired');
        const [archivedEventRow] = (await observer.query<{ settled_reason: string | null }>(
          'SELECT settled_reason FROM code_attention_events WHERE id = $1', [archivedSource.eventId]
        )).rows;
        expect(archivedEventRow?.settled_reason).toBe('archived');
        const [archivedSessionRow] = (await observer.query<{ archived: boolean }>(
          'SELECT archived_at IS NOT NULL AS archived FROM code_sessions WHERE id = $1',
          [archiveSession.sessionId]
        )).rows;
        expect(archivedSessionRow?.archived).toBe(true);
        recordEvidence('s25-pg-permission-write-first-serializes', evidenceCalibration({
          blockerPid, patchPid, archivePid,
          permissionRelationLocks: Number(permissionLocks?.count ?? 0),
          archiveWaitSamples, archivePromiseSettledBeforeRelease: false,
          archivePermissionLocksBeforeRelease: Number(permissionLocksBeforeRelease.rows[0]?.count ?? -1),
          permissionBeforeRelease: permissionBeforeRelease?.permission_generation,
          patchStartedAt, archiveStartedAt, blockedObservedAt,
          patchStatus: patchRes.statusCode, patchRevision: patchRes.json().data.revision,
          archiveStatus: archiveRes.statusCode,
          permissionBefore: permission, permissionAfter: afterPermission,
          expiredSettledReason: expiredRow?.settled_reason,
          archivedSourceSettledReason: archivedEventRow?.settled_reason,
          targetIgnoredAt: targetRow?.ignored_at,
          transport: 'real-loopback-HTTP', database: 'postgres',
        }));
      } finally {
        if (blockerInTx) await blocker.query('ROLLBACK').catch(() => {});
        await Promise.all([blocker.end().catch(() => {}), observer.end().catch(() => {})]);
      }
    });
  },
  120_000
);

it.runIf(usesPostgres)(
  'S25 隔离 PG16.13 归档先推进权限代：patch 先等归档已锁的外部到期来源，不持权限锁等待，归档提交后旧代固定 409',
  async () => {
    await withCompatFixture(async (f) => {
      const { sessionId } = await f.seedSession();
      const archiveSession = await f.seedSession();
      const target = await f.seedApproval(sessionId, '90 seconds');
      const archivedSource = await f.seedApproval(archiveSession.sessionId, '80 seconds');
      const epoch = await f.currentEpoch();
      const permission = await currentPermissionGenerationOf(f);
      await f.db.query(
        `INSERT INTO code_attention_owner_state (owner_user_id, revision)
         VALUES ($1, 1) ON CONFLICT (owner_user_id) DO NOTHING`, [f.ownerId]
      );
      const expiredId = randomUUID();
      await f.db.query(
        `INSERT INTO code_attention_events
           (id, owner_user_id, code_session_id, kind, source_key, source_id, occurred_at)
         VALUES ($1, $2, $3, 'failed', $4, NULL, NOW() - INTERVAL '200 hours')`,
        [expiredId, f.ownerId, archiveSession.sessionId, `run:seq:${randomUUID()}`]
      );
      const ws = await f.connectWs(f.ownerToken, { attentionProtocol: true });
      const blocker = new pg.Client({ connectionString: f.databaseUrl });
      const observer = new pg.Client({ connectionString: f.databaseUrl });
      await Promise.all([blocker.connect(), observer.connect()]);
      let blockerInTx = false;
      try {
        const [blockerPidRow] = (await blocker.query<{ pid: number }>(
          'SELECT pg_backend_pid()::int AS pid'
        )).rows;
        const blockerPid = Number(blockerPidRow!.pid);
        await blocker.query('BEGIN');
        blockerInTx = true;
        await blocker.query(
          'SELECT owner_user_id FROM code_attention_owner_state WHERE owner_user_id = $1 FOR UPDATE',
          [f.ownerId]
        );
        const archiveStartedAt = Date.now();
        const archivePromise = f.request('POST', `/api/v1/code/sessions/${archiveSession.sessionId}/archive`,
          undefined, f.ownerToken);
        let archivePid: number | null = null;
        const archiveDeadline = Date.now() + 5000;
        while (Date.now() < archiveDeadline) {
          const { rows } = await observer.query<{ pid: number; pids: number[]; query: string }>(
            `SELECT a.pid::int AS pid, pg_blocking_pids(a.pid) AS pids, a.query
               FROM pg_stat_activity a
              WHERE a.datname = current_database()
                AND a.wait_event_type = 'Lock'
                AND pg_blocking_pids(a.pid) @> ARRAY[$1::int]
                AND a.query ILIKE '%code_attention_owner_state%'`,
            [blockerPid]
          );
          const found = rows.find((row) => row.query.includes('INSERT INTO code_attention_owner_state'));
          if (found) { archivePid = Number(found.pid); break; }
          await sleep(10);
        }
        expect(archivePid, '未观察到归档事务持权限锁后等待账号版本行锁').toBeTruthy();
        const patchStartedAt = Date.now();
        const patchPromise = f.request('PATCH', `${attentionUrl}/events`, {
          action: 'ignore', ids: [target.eventId],
          dataEpoch: epoch.dataEpoch, permissionGeneration: permission,
        }, f.ownerToken);
        let patchPid: number | null = null;
        let patchWait: { pid: number; pids: number[]; query: string } | null = null;
        const patchDeadline = Date.now() + 5000;
        while (Date.now() < patchDeadline) {
          const { rows } = await observer.query<{ pid: number; pids: number[]; query: string }>(
            `SELECT a.pid::int AS pid, pg_blocking_pids(a.pid) AS pids, a.query
               FROM pg_stat_activity a
              WHERE a.datname = current_database()
                AND a.wait_event_type = 'Lock'
                AND pg_blocking_pids(a.pid) @> ARRAY[$1::int]
                AND a.query ILIKE '%code_attention_events%'
                AND a.query ILIKE '%FOR UPDATE%'`,
            [archivePid]
          );
          const found = rows.find((row) => row.query.includes('ORDER BY e.id'));
          if (found) {
            patchPid = Number(found.pid);
            patchWait = { pid: patchPid, pids: found.pids.map(Number), query: found.query };
            break;
          }
          await sleep(10);
        }
        expect(patchPid, '未观察到旧点击写事务先等待归档已锁的外部到期来源行').toBeTruthy();
        const blockedObservedAt = Date.now();
        await blocker.query('ROLLBACK');
        blockerInTx = false;
        const archiveRes = await archivePromise;
        expect(archiveRes.statusCode, archiveRes.body).toBe(200);
        await waitForFrame(ws.frames, (frame) => frame.type === 'code.attention.changed', 5000);
        await sleep(120);
        const afterArchive = await snapshotAttentionBusiness(f);
        const wsStart = ws.frames.length;
        const patchRes = await patchPromise;
        expect(patchRes.statusCode, patchRes.body).toBe(409);
        expect(patchRes.json().error.code).toBe('ATTENTION_PERMISSION_GENERATION_STALE');
        expect(await snapshotAttentionBusiness(f)).toEqual(afterArchive);
        await sleep(120);
        expect(ws.frames.slice(wsStart).filter((frame) => frame.type.startsWith('code.attention.'))).toEqual([]);
        const afterPermission = await currentPermissionGenerationOf(f);
        expect(BigInt(afterPermission)).toBeGreaterThan(BigInt(permission));
        const [targetRow] = (await observer.query<{ read_at: string | null; ignored_at: string | null }>(
          'SELECT read_at::text AS read_at, ignored_at::text AS ignored_at FROM code_attention_events WHERE id = $1',
          [target.eventId]
        )).rows;
        expect(targetRow?.ignored_at).toBeNull();
        expect(targetRow?.read_at).toBeNull();
        const [expiredRow] = (await observer.query<{ settled_reason: string | null }>(
          'SELECT settled_reason FROM code_attention_events WHERE id = $1', [expiredId]
        )).rows;
        expect(expiredRow?.settled_reason).toBe('archived');
        const [archivedEventRow] = (await observer.query<{ settled_reason: string | null }>(
          'SELECT settled_reason FROM code_attention_events WHERE id = $1', [archivedSource.eventId]
        )).rows;
        expect(archivedEventRow?.settled_reason).toBe('archived');
        recordEvidence('s25-pg-permission-archive-first-rejects', evidenceCalibration({
          blockerPid, archivePid, patchPid, patchWait,
          archiveStartedAt, patchStartedAt, blockedObservedAt,
          archiveStatus: archiveRes.statusCode, patchStatus: patchRes.statusCode,
          patchCode: patchRes.json().error.code,
          permissionBefore: permission, permissionAfter: afterPermission,
          targetIgnoredAt: targetRow?.ignored_at,
          expiredSettledReason: expiredRow?.settled_reason,
          archivedSourceSettledReason: archivedEventRow?.settled_reason,
          attentionFramesAfterPatch: 0,
          transport: 'real-loopback-HTTP', database: 'postgres',
        }));
      } finally {
        if (blockerInTx) await blocker.query('ROLLBACK').catch(() => {});
        await Promise.all([blocker.end().catch(() => {}), observer.end().catch(() => {})]);
      }
    });
  },
  120_000
);

it.runIf(usesPostgres)(
  'S25 隔离 PG16.13 单条手动标读数据代换代竞争：令牌鉴权后数据代先行提交，写事务仍固定 409 DATA_EPOCH_STALE 零写',
  async () => {
    await withCompatFixture(async (f) => {
      const { sessionId } = await f.seedSession();
      const target = await f.seedApproval(sessionId, '90 seconds');
      const permission = await currentPermissionGenerationOf(f);
      const ws = await f.connectWs(f.ownerToken, { attentionProtocol: true });
      const blocker = new pg.Client({ connectionString: f.databaseUrl });
      const observer = new pg.Client({ connectionString: f.databaseUrl });
      await Promise.all([blocker.connect(), observer.connect()]);
      let blockerInTx = false;
      try {
        const [blockerPidRow] = (await blocker.query<{ pid: number }>(
          'SELECT pg_backend_pid()::int AS pid'
        )).rows;
        const blockerPid = Number(blockerPidRow!.pid);
        const before = await snapshotAttentionBusiness(f);
        const wsStart = ws.frames.length;
        await blocker.query('BEGIN');
        blockerInTx = true;
        await blocker.query(
          `UPDATE backup_restore_data_epoch
              SET data_epoch = $1::uuid, generation = generation + 1, updated_at = NOW()
            WHERE singleton`, [randomUUID()]
        );
        const readStartedAt = Date.now();
        const readPromise = f.request('PATCH', `${attentionUrl}/events/${target.eventId}/read`, {
          permissionGeneration: permission,
        }, f.ownerToken);
        let readPid: number | null = null;
        let readWait: { pid: number; pids: number[]; query: string } | null = null;
        const deadline = Date.now() + 5000;
        while (Date.now() < deadline) {
          const { rows } = await observer.query<{ pid: number; pids: number[]; query: string }>(
            `SELECT a.pid::int AS pid, pg_blocking_pids(a.pid) AS pids, a.query
               FROM pg_stat_activity a
              WHERE a.datname = current_database()
                AND a.wait_event_type = 'Lock'
                AND pg_blocking_pids(a.pid) @> ARRAY[$1::int]
                AND a.query ILIKE '%backup_restore_data_epoch%'
                AND a.query ILIKE '%FOR SHARE%'`,
            [blockerPid]
          );
          const found = rows[0];
          if (found) {
            readPid = Number(found.pid);
            readWait = { pid: readPid, pids: found.pids.map(Number), query: found.query };
            break;
          }
          await sleep(10);
        }
        expect(readPid, '未观察到单条标读写事务等待数据代 FOR SHARE').toBeTruthy();
        expect(await snapshotAttentionBusiness(f)).toEqual(before);
        await blocker.query('COMMIT');
        blockerInTx = false;
        const res = await readPromise;
        expect(res.statusCode, res.body).toBe(409);
        expect(res.json().error.code).toBe(ATTENTION_COMPAT_ERRORS.DATA_EPOCH_STALE);
        expect(await snapshotAttentionBusiness(f)).toEqual(before);
        await sleep(120);
        expect(ws.frames.slice(wsStart).filter((frame) => frame.type.startsWith('code.attention.'))).toEqual([]);
        const [targetRow] = (await observer.query<{ read_at: string | null }>(
          'SELECT read_at::text AS read_at FROM code_attention_events WHERE id = $1', [target.eventId]
        )).rows;
        expect(targetRow?.read_at).toBeNull();
        recordEvidence('s25-pg-read-data-epoch-change-first-rejects', evidenceCalibration({
          blockerPid, readPid, readWait, readStartedAt,
          status: res.statusCode, code: res.json().error.code,
          readAtAfter: targetRow?.read_at, attentionFrames: 0,
          transport: 'real-loopback-HTTP', database: 'postgres',
        }));
      } finally {
        if (blockerInTx) await blocker.query('ROLLBACK').catch(() => {});
        await Promise.all([blocker.end().catch(() => {}), observer.end().catch(() => {})]);
      }
    });
  },
  120_000
);

for (const action of ['ignore', 'unignore', 'read'] as const) {
  // S25 M2-ENG-42：归档 A 与 patch B 争用独立到期来源 C 时，两侧按统一锁序串行收口且无死锁。
  it.runIf(usesPostgres)(
    `S25 隔离 PG16.13 归档与 patch 独立到期来源 C 锁环：${action} 统一锁序无死锁且串行完成`,
    async () => {
      await withCompatFixture(async (f) => {
        const targetSession = await f.seedSession();
        const archiveSession = await f.seedSession();
        const expiredSession = await f.seedSession();
        const target = await f.seedApproval(targetSession.sessionId, '90 seconds');
        const archivedSource = await f.seedApproval(archiveSession.sessionId, '80 seconds');
        const epoch = await f.currentEpoch();
        const permission = await currentPermissionGenerationOf(f);
        await f.db.query(
          `INSERT INTO code_attention_owner_state (owner_user_id, revision)
           VALUES ($1, 1) ON CONFLICT (owner_user_id) DO NOTHING`, [f.ownerId]
        );
        if (action === 'unignore') {
          await f.db.query(
            `UPDATE code_attention_events SET ignored_at = NOW() WHERE id = $1`, [target.eventId]
          );
        }
        // C 先于 D 的 UUID 顺序使 patch 按 e.id 排序时先持有 C，再等待外部阻塞的 D。
        const expiredCId = randomUUID();
        let expiredDId = randomUUID();
        while (expiredDId <= expiredCId) expiredDId = randomUUID();
        const ws = await f.connectWs(f.ownerToken, { attentionProtocol: true });
        const baseline = await f.request('GET', `${attentionUrl}?limit=100`, undefined, f.ownerToken, currentHeader);
        expect(baseline.statusCode, baseline.body).toBe(200);
        // 基准读取之后再放入独立到期来源，确保它们保持未结清并进入本次交错。
        await f.db.query(
          `INSERT INTO code_attention_events
             (id, owner_user_id, code_session_id, kind, source_key, source_id, occurred_at)
           VALUES ($1, $2, $3, 'failed', $4, NULL, NOW() - INTERVAL '200 hours'),
                  ($5, $2, $3, 'failed', $6, NULL, NOW() - INTERVAL '201 hours')`,
          [expiredCId, f.ownerId, expiredSession.sessionId, `run:seq:${randomUUID()}`,
            expiredDId, `run:seq:${randomUUID()}`]
        );
        const before = await snapshotAttentionBusiness(f);
        const beforeRevision = String(before.ownerState[0]?.revision ?? '0');
        const blocker = new pg.Client({ connectionString: f.databaseUrl });
        const observer = new pg.Client({ connectionString: f.databaseUrl });
        await Promise.all([blocker.connect(), observer.connect()]);
        let blockerInTx = false;
        try {
          const [blockerPidRow] = (await blocker.query<{ pid: number }>(
            'SELECT pg_backend_pid()::int AS pid'
          )).rows;
          const blockerPid = Number(blockerPidRow!.pid);
          const [deadlocksBeforeRow] = (await observer.query<{ deadlocks: string }>(
            `SELECT deadlocks::text AS deadlocks FROM pg_stat_database WHERE datname = current_database()`
          )).rows;
          const deadlocksBefore = Number(deadlocksBeforeRow?.deadlocks ?? 0);
          await blocker.query('BEGIN');
          blockerInTx = true;
          await blocker.query('SELECT id FROM code_attention_events WHERE id = $1 FOR UPDATE', [expiredDId]);
          const patchStartedAt = Date.now();
          const patchPromise = action === 'read'
            ? f.request('PATCH', `${attentionUrl}/events/${target.eventId}/read`, {
                permissionGeneration: permission,
              }, f.ownerToken)
            : f.request('PATCH', `${attentionUrl}/events`, {
                action, ids: [target.eventId],
                dataEpoch: epoch.dataEpoch, permissionGeneration: permission,
              }, f.ownerToken);
          let patchPid: number | null = null;
          let patchWait: { pid: number; pids: number[]; query: string } | null = null;
          const patchDeadline = Date.now() + 5000;
          while (Date.now() < patchDeadline) {
            const { rows } = await observer.query<{ pid: number; pids: number[]; query: string }>(
              `SELECT a.pid::int AS pid, pg_blocking_pids(a.pid) AS pids, a.query
                 FROM pg_stat_activity a
                WHERE a.datname = current_database()
                  AND a.wait_event_type = 'Lock'
                  AND pg_blocking_pids(a.pid) @> ARRAY[$1::int]
                  AND a.query ILIKE '%code_attention_events%'
                  AND a.query ILIKE '%FOR UPDATE%'`,
              [blockerPid]
            );
            const found = rows.find((row) =>
              row.query.includes('ORDER BY e.id') && row.query.includes('FOR UPDATE'));
            if (found) {
              patchPid = Number(found.pid);
              patchWait = { pid: patchPid, pids: found.pids.map(Number), query: found.query };
              break;
            }
            await sleep(10);
          }
          expect(patchPid, '未观察到 patch 先锁 C 后按 ORDER BY e.id 等待外部阻塞的 D').toBeTruthy();
          const archiveStartedAt = Date.now();
          const archivePromise = f.request('POST', `/api/v1/code/sessions/${archiveSession.sessionId}/archive`,
            undefined, f.ownerToken);
          let archiveSettledBeforeRelease = false;
          void archivePromise.then(
            () => { archiveSettledBeforeRelease = true; },
            () => { archiveSettledBeforeRelease = true; }
          );
          let archivePid: number | null = null;
          const archiveWaitSamples: Array<{ at: number; pid: number; pids: number[]; query: string }> = [];
          const archiveDeadline = Date.now() + 5000;
          while (Date.now() < archiveDeadline) {
            const { rows } = await observer.query<{ pid: number; pids: number[]; query: string }>(
              `SELECT a.pid::int AS pid, pg_blocking_pids(a.pid) AS pids, a.query
                 FROM pg_stat_activity a
                WHERE a.datname = current_database()
                  AND a.wait_event_type = 'Lock'
                  AND cardinality(pg_blocking_pids(a.pid)) > 0
                  AND a.query ILIKE '%code_attention_events%'`
            );
            const found = rows.find((row) => {
              const pid = Number(row.pid);
              const pids = row.pids.map(Number);
              return pid !== blockerPid && pid !== patchPid && pids.length > 0;
            });
            if (found) {
              archivePid = Number(found.pid);
              archiveWaitSamples.push({
                at: Date.now(), pid: archivePid, pids: found.pids.map(Number), query: found.query,
              });
              break;
            }
            await sleep(10);
          }
          expect(archivePid, '未观察到归档事务在来源锁上真实等待').toBeTruthy();
          const archiveSettledBeforeReleaseObserved = archiveSettledBeforeRelease;
          expect(archiveSettledBeforeReleaseObserved).toBe(false);
          const blockedObservedAt = Date.now();
          await blocker.query('ROLLBACK');
          blockerInTx = false;
          const [patchRes, archiveRes] = await Promise.all([patchPromise, archivePromise]);
          expect(patchRes.statusCode, patchRes.body).toBe(200);
          expect(archiveRes.statusCode, archiveRes.body).toBe(200);
          expect(archiveWaitSamples.some((sample) => sample.pids.includes(patchPid!))).toBe(true);
          await observer.query('SELECT pg_stat_force_next_flush()');
          const [deadlocksAfterRow] = (await observer.query<{ deadlocks: string }>(
            `SELECT deadlocks::text AS deadlocks FROM pg_stat_database WHERE datname = current_database()`
          )).rows;
          const deadlocksAfter = Number(deadlocksAfterRow?.deadlocks ?? 0);
          expect(deadlocksAfter - deadlocksBefore).toBe(0);
          const finalGet = await f.request('GET', `${attentionUrl}?limit=100`, undefined, f.ownerToken, currentHeader);
          expect(finalGet.statusCode, finalGet.body).toBe(200);
          const finalData = finalGet.json().data;
          const countsGet = await f.request('GET', `${attentionUrl}/counts`, undefined, f.ownerToken, currentHeader);
          expect(countsGet.statusCode, countsGet.body).toBe(200);
          expect(countsGet.json().data.revision).toBe(finalData.revision);
          expect(countsGet.json().data.counts).toEqual(finalData.counts);
          const after = await snapshotAttentionBusiness(f);
          const afterRevision = String(after.ownerState[0]?.revision ?? '0');
          expect(BigInt(afterRevision)).toBeGreaterThan(BigInt(beforeRevision));
          expect(finalData.revision).toBe(afterRevision);
          expect(String(after.meta[0]?.source_revision ?? '')).toBe(afterRevision);
          const eventRows = await observer.query<{
            id: string; read_at: string | null; ignored_at: string | null;
            settled_at: string | null; settled_reason: string | null;
          }>(
            `SELECT id::text AS id, read_at::text AS read_at, ignored_at::text AS ignored_at,
                    settled_at::text AS settled_at, settled_reason
               FROM code_attention_events WHERE id = ANY($1::uuid[]) ORDER BY id`,
            [[target.eventId, archivedSource.eventId, expiredCId, expiredDId]]
          );
          const rowsById = new Map(eventRows.rows.map((row) => [row.id, row]));
          const targetRow = rowsById.get(target.eventId);
          if (action === 'ignore') {
            expect(targetRow?.ignored_at).toBeTruthy();
            expect(targetRow?.read_at).toBeNull();
          } else if (action === 'unignore') {
            expect(targetRow?.ignored_at).toBeNull();
            expect(targetRow?.read_at).toBeNull();
          } else {
            expect(targetRow?.read_at).toBeTruthy();
            expect(targetRow?.ignored_at).toBeNull();
          }
          for (const expiredId of [expiredCId, expiredDId]) {
            const row = rowsById.get(expiredId);
            expect(row?.settled_at).toBeTruthy();
            expect(row?.settled_reason).toBe('expired');
          }
          const archivedRow = rowsById.get(archivedSource.eventId);
          expect(archivedRow?.settled_at).toBeTruthy();
          expect(archivedRow?.settled_reason).toBe('archived');
          const [archivedSessionRow] = (await observer.query<{ archived: boolean }>(
            'SELECT archived_at IS NOT NULL AS archived FROM code_sessions WHERE id = $1',
            [archiveSession.sessionId]
          )).rows;
          expect(archivedSessionRow?.archived).toBe(true);
          const afterPermission = await currentPermissionGenerationOf(f);
          expect(BigInt(afterPermission)).toBeGreaterThan(BigInt(permission));
          const finalFrame = await waitForFrame(ws.frames, (frame) =>
            frame.type === 'code.attention.changed' && frame.payload?.revision === finalData.revision, 5000);
          recordEvidence(`s25-pg-archive-expired-source-lock-${action}`, evidenceCalibration({
            action, blockerPid, patchPid, archivePid,
            patchWait, archiveWaitSamples, blockedObservedAt,
            archiveSettledBeforeRelease: archiveSettledBeforeReleaseObserved,
            patchStartedAt, archiveStartedAt,
            patchStatus: patchRes.statusCode, archiveStatus: archiveRes.statusCode,
            deadlocksBefore, deadlocksAfter, deadlockDelta: deadlocksAfter - deadlocksBefore,
            permissionBefore: permission, permissionAfter: afterPermission,
            revisionBefore: beforeRevision, revisionAfter: afterRevision,
            finalGetRevision: finalData.revision, countsRevision: countsGet.json().data.revision,
            metaSourceRevision: after.meta[0]?.source_revision,
            targetReadAt: targetRow?.read_at, targetIgnoredAt: targetRow?.ignored_at,
            expiredCSettledReason: rowsById.get(expiredCId)?.settled_reason,
            expiredDSettledReason: rowsById.get(expiredDId)?.settled_reason,
            archivedSourceSettledReason: archivedRow?.settled_reason,
            archived: archivedSessionRow?.archived,
            wsFinalFrameRevision: finalFrame.payload?.revision,
            transport: 'real-loopback-HTTP', database: 'postgres',
          }));
        } finally {
          if (blockerInTx) await blocker.query('ROLLBACK').catch(() => {});
          await Promise.all([blocker.end().catch(() => {}), observer.end().catch(() => {})]);
        }
      });
    },
    120_000
  );
}

/** S25 第 26 轮：延长既有检查点有效窗，不改快照内容、摘要或版本，避免测试跨 1.5 秒节拍抖动。 */
async function extendLegacyCheckpointWindow(f: CompatFixture, seconds = 60): Promise<void> {
  const epoch = await f.currentEpoch();
  await f.db.query(
    `UPDATE code_attention_legacy_checkpoints
        SET valid_until = clock_timestamp() + make_interval(secs => $3::double precision)
      WHERE owner_user_id = $1 AND data_epoch = $2::uuid`,
    [f.ownerId, epoch.dataEpoch, seconds]
  );
}

function jsonErrorCode(res: InjectResponse): string | undefined {
  try {
    return (res.json() as { error?: { code?: string } }).error?.code;
  } catch {
    return undefined;
  }
}

async function expectedSessionRecentIds(f: CompatFixture, sessionId: string): Promise<string[]> {
  const rows = await f.db.query<{ id: string }>(
    `SELECT id::text AS id FROM code_attention_events
      WHERE owner_user_id = $1 AND code_session_id = $2
        AND settled_at IS NULL AND ignored_at IS NULL
      ORDER BY occurred_at ASC, id ASC`,
    [f.ownerId, sessionId]
  );
  return rows.map((row) => row.id);
}

/** S25 第 26 轮 M2-BIZ-35：旧端分组检查点同版读取主场景。 */
it('S25R26 M2-BIZ-35 旧端分组检查点同版读取：R0 既有组遇 R1 新项仍返 200 同版、带头读 R1 含新项', async () => {
  await withCompatFixture(async (f) => {
    const groupSession = await f.seedSession();
    const otherSession = await f.seedSession();
    const r0Event1 = await f.seedRecent(groupSession.sessionId, '90 seconds');
    const r0Event2 = await f.seedRecent(groupSession.sessionId, '80 seconds');
    const r0Event3 = await f.seedRecent(groupSession.sessionId, '70 seconds');
    await f.seedRecent(otherSession.sessionId, '20 seconds');
    await f.markLegacy();
    const list0 = await f.request('GET', `${attentionUrl}?view=recent&limit=30`, undefined, f.ownerToken);
    expect(list0.statusCode, list0.body).toBe(200);
    const r0Data = list0.json().data;
    const r0Revision = r0Data.revision as string;
    const r0Group = r0Data.recent.find(
      (group: { sessionId: string }) => group.sessionId === groupSession.sessionId
    ) as {
      id: string; firstAt: string; lastAt: string; sourceCount: number; unreadCount: number;
      items: Array<{ id: string }>;
    } | undefined;
    expect(r0Group).toBeTruthy();
    const r0Ids = r0Group!.items.map((item) => item.id);
    expect(r0Ids).toEqual([r0Event1, r0Event2, r0Event3]);
    await extendLegacyCheckpointWindow(f);

    // R0 检查点窗口仍有效时同组追加新项并推进实时版本到 R1（不触发旧端检查点发布）。
    const newEvent = await f.seedRecent(groupSession.sessionId, '10 seconds');
    const [advanced] = await f.db.query<{ revision: string }>(
      `UPDATE code_attention_owner_state
          SET revision = revision + 1, updated_at = NOW()
        WHERE owner_user_id = $1 RETURNING revision::text AS revision`,
      [f.ownerId]
    );
    const r1Revision = advanced!.revision;
    expect(BigInt(r1Revision)).toBe(BigInt(r0Revision) + 1n);

    const legacyR0 = await f.request(
      'GET', `${attentionUrl}/groups/${r0Group!.id}?revision=${r0Revision}&limit=30`,
      undefined, f.ownerToken
    );
    const legacyData = legacyR0.statusCode === 200 ? legacyR0.json().data : null;
    const legacyIds = legacyData?.items?.map((item: { id: string }) => item.id) ?? null;
    recordEvidence('s25-r26-pg-legacy-group-r0-r1', evidenceCalibration({
      groupId: r0Group!.id, r0Revision, r1Revision, r0Ids,
      newEventId: newEvent,
      oldClientStatus: legacyR0.statusCode,
      oldClientCode: legacyR0.statusCode === 200 ? null : jsonErrorCode(legacyR0),
      oldClientIds: legacyIds,
      oldClientCursor: legacyData?.cursor ?? null,
      oldClientWatermark: legacyData?.watermark ?? null,
      oldClientPageProofPresent: Boolean(legacyR0.headers['x-nbot-page-proof']),
      currentProtocolHeader: currentHeader[ATTENTION_CLIENT_PROTOCOL_HEADER],
      transport: 'real-inject-HTTP',
      database: usesPostgres ? 'postgres' : 'pglite',
    }));

    expect(legacyR0.statusCode, legacyR0.body).toBe(200);
    expect(legacyData).toMatchObject({
      id: r0Group!.id,
      sessionId: groupSession.sessionId,
      firstAt: r0Group!.firstAt,
      lastAt: r0Group!.lastAt,
      sourceCount: 3,
      unreadCount: r0Group!.unreadCount,
      cursor: null,
    });
    expect(legacyData.items.map((item: { id: string }) => item.id)).toEqual(r0Ids);
    expect(legacyData.items.map((item: { id: string }) => item.id)).not.toContain(newEvent);
    expect(legacyData.watermark).toBe(r0Revision);
    expect(legacyR0.headers['x-nbot-page-proof']).toBeTruthy();
    expect(legacyR0.headers['cache-control']).toContain('no-store');

    const headR1 = await f.request(
      'GET', `${attentionUrl}/groups/${r0Group!.id}?revision=${r1Revision}&limit=30`,
      undefined, f.ownerToken, currentHeader
    );
    expect(headR1.statusCode, headR1.body).toBe(200);
    const headData = headR1.json().data;
    expect(headData.items.map((item: { id: string }) => item.id)).toEqual([...r0Ids, newEvent]);
    expect(headData.sourceCount).toBe(4);
    expect(headData.cursor).toBeNull();
    recordEvidence('s25-r26-pg-legacy-group-head-r1', evidenceCalibration({
      groupId: r0Group!.id, r0Revision, r1Revision,
      headStatus: headR1.statusCode,
      headIds: headData.items.map((item: { id: string }) => item.id),
      headSourceCount: headData.sourceCount,
      headCursor: headData.cursor,
      transport: 'real-inject-HTTP',
      database: usesPostgres ? 'postgres' : 'pglite',
    }));
  });
}, 120_000);

/** S25R26 M2-BIZ-35 group checkpoint pagination boundaries. */
it('S25R26 M2-BIZ-35 legacy group checkpoint pagination: 50/51/100, microsecond cursor, advanced 409', async () => {
  await withCompatFixture(async (f) => {
    const exact = await f.seedSession();
    const many = await f.seedSession();
    const small = await f.seedSession();
    const bulkInsert = async (sessionId: string, count: number, prefix: string) => {
      await f.db.query(
        `INSERT INTO code_attention_events (owner_user_id, code_session_id, kind, source_key, occurred_at)
         SELECT $1, $2, 'failed', $4 || ':' || g, NOW() - (g || ' seconds')::interval
           FROM generate_series(1, $3::int) AS g`,
        [f.ownerId, sessionId, count, prefix]
      );
    };
    await bulkInsert(exact.sessionId, 50, 's25r26-exact');
    await bulkInsert(many.sessionId, 55, 's25r26-many');
    await bulkInsert(small.sessionId, 3, 's25r26-small');
    const expectedExact = await expectedSessionRecentIds(f, exact.sessionId);
    const expectedMany = await expectedSessionRecentIds(f, many.sessionId);
    const expectedSmall = await expectedSessionRecentIds(f, small.sessionId);
    expect(expectedExact).toHaveLength(50);
    expect(expectedMany).toHaveLength(55);
    expect(expectedSmall).toHaveLength(3);
    await f.markLegacy();
    const list0 = await f.request('GET', `${attentionUrl}?view=recent&limit=100`, undefined, f.ownerToken);
    expect(list0.statusCode, list0.body).toBe(200);
    const r0Data = list0.json().data;
    const r0Revision = r0Data.revision as string;
    const findGroup = (sessionId: string) => r0Data.recent.find(
      (group: { sessionId: string }) => group.sessionId === sessionId
    ) as { id: string; sourceCount: number } | undefined;
    const exactGroup = findGroup(exact.sessionId);
    const manyGroup = findGroup(many.sessionId);
    const smallGroup = findGroup(small.sessionId);
    expect(exactGroup?.sourceCount).toBe(50);
    expect(manyGroup?.sourceCount).toBe(55);
    expect(smallGroup?.sourceCount).toBe(3);
    await extendLegacyCheckpointWindow(f);

    const groupUrl = (id: string, suffix: string) => `${attentionUrl}/groups/${id}?${suffix}`;
    const itemsOf = (res: InjectResponse): string[] | null => res.statusCode === 200
      ? (res.json().data.items as Array<{ id: string }>).map((item) => item.id)
      : null;
    const rev = `revision=${r0Revision}`;
    const ex50 = await f.request('GET', groupUrl(exactGroup!.id, `${rev}&limit=50`), undefined, f.ownerToken);
    const ex100 = await f.request('GET', groupUrl(exactGroup!.id, `${rev}&limit=100`), undefined, f.ownerToken);
    const ex30 = await f.request('GET', groupUrl(exactGroup!.id, `${rev}&limit=30`), undefined, f.ownerToken);
    const ex30Cursor = ex30.statusCode === 200 ? ex30.json().data.cursor as string | null : null;
    const exNext = ex30Cursor
      ? await f.request('GET', groupUrl(exactGroup!.id, `${rev}&limit=30&cursor=${encodeURIComponent(ex30Cursor)}`), undefined, f.ownerToken)
      : null;
    const many100 = await f.request('GET', groupUrl(manyGroup!.id, `${rev}&limit=100`), undefined, f.ownerToken);
    const many30 = await f.request('GET', groupUrl(manyGroup!.id, `${rev}&limit=30`), undefined, f.ownerToken);
    const many30Cursor = many30.statusCode === 200 ? many30.json().data.cursor as string | null : null;
    const manyNext = many30Cursor
      ? await f.request('GET', groupUrl(manyGroup!.id, `${rev}&limit=30&cursor=${encodeURIComponent(many30Cursor)}`), undefined, f.ownerToken)
      : null;
    const many50 = await f.request('GET', groupUrl(manyGroup!.id, `${rev}&limit=50`), undefined, f.ownerToken);
    const many50Cursor = many50.statusCode === 200 ? many50.json().data.cursor as string | null : null;
    const many50Next = many50Cursor
      ? await f.request('GET', groupUrl(manyGroup!.id, `${rev}&limit=50&cursor=${encodeURIComponent(many50Cursor)}`), undefined, f.ownerToken)
      : null;

    const tampered = many30Cursor
      ? `${many30Cursor.slice(0, -1)}${many30Cursor.endsWith('A') ? 'B' : 'A'}`
      : 'invalid';
    const tamperedRes = await f.request(
      'GET', groupUrl(manyGroup!.id, `${rev}&limit=30&cursor=${encodeURIComponent(tampered)}`),
      undefined, f.ownerToken
    );
    const wrongScopeCursor = ex30Cursor ?? many30Cursor ?? 'invalid';
    const wrongScopeRes = await f.request(
      'GET', groupUrl(manyGroup!.id, `${rev}&limit=30&cursor=${encodeURIComponent(wrongScopeCursor)}`),
      undefined, f.ownerToken
    );
    const [advanced] = await f.db.query<{ revision: string }>(
      `UPDATE code_attention_owner_state
          SET revision = revision + 1, updated_at = NOW()
        WHERE owner_user_id = $1 RETURNING revision::text AS revision`,
      [f.ownerId]
    );
    const r1Revision = advanced!.revision;
    expect(BigInt(r1Revision)).toBe(BigInt(r0Revision) + 1n);
    const many100After = await f.request('GET', groupUrl(manyGroup!.id, `${rev}&limit=100`), undefined, f.ownerToken);
    const many50After = await f.request('GET', groupUrl(manyGroup!.id, `${rev}&limit=50`), undefined, f.ownerToken);
    const manyCursorAfter = many30Cursor
      ? await f.request('GET', groupUrl(manyGroup!.id, `${rev}&limit=30&cursor=${encodeURIComponent(many30Cursor)}`), undefined, f.ownerToken)
      : null;
    const smallAfter = await f.request('GET', groupUrl(smallGroup!.id, `${rev}&limit=30`), undefined, f.ownerToken);

    recordEvidence('s25-r26-pg-legacy-group-pagination', evidenceCalibration({
      r0Revision, r1Revision,
      exactGroupId: exactGroup!.id, manyGroupId: manyGroup!.id, smallGroupId: smallGroup!.id,
      statuses: {
        ex50: ex50.statusCode, ex100: ex100.statusCode, ex30: ex30.statusCode,
        exNext: exNext?.statusCode ?? null, many100: many100.statusCode,
        many30: many30.statusCode, manyNext: manyNext?.statusCode ?? null,
        many50: many50.statusCode, many50Next: many50Next?.statusCode ?? null,
        tampered: tamperedRes.statusCode, wrongScope: wrongScopeRes.statusCode,
        many100After: many100After.statusCode, many50After: many50After.statusCode,
        manyCursorAfter: manyCursorAfter?.statusCode ?? null, smallAfter: smallAfter.statusCode,
      },
      cursors: {
        ex30: Boolean(ex30Cursor), many30: Boolean(many30Cursor), many50: Boolean(many50Cursor),
        ex30CursorTail: ex30Cursor?.slice(-12) ?? null,
        many30CursorTail: many30Cursor?.slice(-12) ?? null,
        many50CursorTail: many50Cursor?.slice(-12) ?? null,
      },
      itemCounts: {
        ex50: itemsOf(ex50)?.length ?? null, ex100: itemsOf(ex100)?.length ?? null,
        ex30: itemsOf(ex30)?.length ?? null, exNext: exNext ? itemsOf(exNext)?.length ?? null : null,
        many100: itemsOf(many100)?.length ?? null,
        many30: itemsOf(many30)?.length ?? null, manyNext: manyNext ? itemsOf(manyNext)?.length ?? null : null,
        many50: itemsOf(many50)?.length ?? null, many50Next: many50Next ? itemsOf(many50Next)?.length ?? null : null,
        many100After: itemsOf(many100After)?.length ?? null,
        many50After: itemsOf(many50After)?.length ?? null,
        smallAfter: itemsOf(smallAfter)?.length ?? null,
      },
      errorCodes: {
        tampered: jsonErrorCode(tamperedRes), wrongScope: jsonErrorCode(wrongScopeRes),
        many100After: jsonErrorCode(many100After),
        manyCursorAfter: manyCursorAfter ? jsonErrorCode(manyCursorAfter) : null,
      },
      transport: 'real-inject-HTTP',
      database: usesPostgres ? 'postgres' : 'pglite',
    }));

    expect(ex50.statusCode, ex50.body).toBe(200);
    expect(itemsOf(ex50)).toEqual(expectedExact);
    expect(ex50.json().data.cursor).toBeNull();
    expect(ex100.statusCode, ex100.body).toBe(200);
    expect(itemsOf(ex100)).toEqual(expectedExact);
    expect(ex100.json().data.cursor).toBeNull();
    expect(ex30.statusCode, ex30.body).toBe(200);
    expect(itemsOf(ex30)).toEqual(expectedExact.slice(0, 30));
    expect(ex30Cursor).toBeTruthy();
    expect(exNext?.statusCode, exNext?.body).toBe(200);
    expect(itemsOf(exNext!)).toEqual(expectedExact.slice(30));
    expect(exNext!.json().data.cursor).toBeNull();
    expect(new Set([...(itemsOf(ex30) ?? []), ...(itemsOf(exNext!) ?? [])]).size).toBe(50);
    expect(many100.statusCode, many100.body).toBe(200);
    expect(itemsOf(many100)).toEqual(expectedMany);
    expect(many100.json().data.cursor).toBeNull();
    expect(many30.statusCode, many30.body).toBe(200);
    expect(itemsOf(many30)).toEqual(expectedMany.slice(0, 30));
    expect(many30Cursor).toBeTruthy();
    expect(manyNext?.statusCode, manyNext?.body).toBe(200);
    expect(itemsOf(manyNext!)).toEqual(expectedMany.slice(30));
    expect(manyNext!.json().data.cursor).toBeNull();
    expect(new Set([...(itemsOf(many30) ?? []), ...(itemsOf(manyNext!) ?? [])]).size).toBe(55);

    expect(many50.statusCode, many50.body).toBe(200);
    expect(itemsOf(many50)).toEqual(expectedMany.slice(0, 50));
    expect(many50Cursor).toBeTruthy();
    expect(many50Next?.statusCode, many50Next?.body).toBe(200);
    expect(itemsOf(many50Next!)).toEqual(expectedMany.slice(50));
    expect(many50Next!.json().data.cursor).toBeNull();
    expect(new Set([...(itemsOf(many50) ?? []), ...(itemsOf(many50Next!) ?? [])]).size).toBe(55);
    for (const [name, res] of [['tampered', tamperedRes], ['wrong-scope', wrongScopeRes]] as const) {
      expect(res.statusCode, `${name}: ${res.body}`).toBe(409);
      expect(jsonErrorCode(res), name).toBe('ATTENTION_CURSOR_STALE');
    }
    expect(many100After.statusCode, many100After.body).toBe(409);
    expect(jsonErrorCode(many100After)).toBe('ATTENTION_CURSOR_STALE');
    expect(manyCursorAfter?.statusCode, manyCursorAfter?.body).toBe(409);
    expect(manyCursorAfter ? jsonErrorCode(manyCursorAfter) : null).toBe('ATTENTION_CURSOR_STALE');
    expect(many50After.statusCode, many50After.body).toBe(200);
    expect(itemsOf(many50After)).toEqual(expectedMany.slice(0, 50));
    expect(many50After.json().data.cursor).toBeTruthy();
    expect(smallAfter.statusCode, smallAfter.body).toBe(200);
    expect(itemsOf(smallAfter)).toEqual(expectedSmall);
    expect(smallAfter.json().data.cursor).toBeNull();
  });
}, 180_000);

it('S25R26 M2-BIZ-35 legacy group scope/session filter and checkpoint eviction', async () => {
  await withCompatFixture(async (f) => {
    const sessionA = await f.seedSession();
    const sessionB = await f.seedSession();
    await f.seedRecent(sessionA.sessionId, '90 seconds');
    await f.seedRecent(sessionA.sessionId, '80 seconds');
    const b1 = await f.seedRecent(sessionB.sessionId, '60 seconds');
    await f.markLegacy();
    const listPath = `${attentionUrl}?view=recent&sessionId=${sessionA.sessionId}&limit=30`;
    const listA = await f.request('GET', listPath, undefined, f.ownerToken);
    expect(listA.statusCode, listA.body).toBe(200);
    const r0Data = listA.json().data;
    const r0Revision = r0Data.revision as string;
    const groupA = r0Data.recent.find(
      (group: { sessionId: string }) => group.sessionId === sessionA.sessionId
    ) as { id: string } | undefined;
    const groupB = r0Data.recent.find(
      (group: { sessionId: string }) => group.sessionId === sessionB.sessionId
    ) as { id: string } | undefined;
    expect(groupA).toBeTruthy();
    expect(groupB).toBeUndefined();
    await extendLegacyCheckpointWindow(f);

    const headBList = await f.request(
      'GET', `${attentionUrl}?view=recent&sessionId=${sessionB.sessionId}&limit=30`,
      undefined, f.ownerToken, currentHeader
    );
    expect(headBList.statusCode, headBList.body).toBe(200);
    const groupBFromLive = headBList.json().data.recent.find(
      (group: { sessionId: string }) => group.sessionId === sessionB.sessionId
    ) as { id: string } | undefined;
    expect(groupBFromLive).toBeTruthy();
    const groupBId = groupBFromLive!.id;
    const expectedA = await expectedSessionRecentIds(f, sessionA.sessionId);
    const rev = `revision=${r0Revision}`;
    const groupAFromCheckpoint = await f.request(
      'GET', `${attentionUrl}/groups/${groupA!.id}?${rev}&limit=30`, undefined, f.ownerToken
    );
    const groupBInScopeLive = await f.request(
      'GET', `${attentionUrl}/groups/${groupBId}?${rev}&limit=30`, undefined, f.ownerToken
    );
    const mismatchRevision = (BigInt(r0Revision) + 99n).toString();
    const revisionMismatch = await f.request(
      'GET', `${attentionUrl}/groups/${groupA!.id}?revision=${mismatchRevision}&limit=30`,
      undefined, f.ownerToken
    );

    const [advanced] = await f.db.query<{ revision: string }>(
      `UPDATE code_attention_owner_state
          SET revision = revision + 1, updated_at = NOW()
        WHERE owner_user_id = $1 RETURNING revision::text AS revision`,
      [f.ownerId]
    );
    const r1Revision = advanced!.revision;
    const groupAAfterAdvance = await f.request(
      'GET', `${attentionUrl}/groups/${groupA!.id}?${rev}&limit=30`, undefined, f.ownerToken
    );
    const groupBAfterAdvance = await f.request(
      'GET', `${attentionUrl}/groups/${groupBId}?${rev}&limit=30`, undefined, f.ownerToken
    );
    const epoch = await f.currentEpoch();
    await f.db.query(
      `UPDATE code_attention_legacy_checkpoints
          SET published_at = clock_timestamp() - INTERVAL '2 seconds',
              valid_until = clock_timestamp() - INTERVAL '1 second'
        WHERE owner_user_id = $1 AND data_epoch = $2::uuid`,
      [f.ownerId, epoch.dataEpoch]
    );
    const groupAAfterEvict = await f.request(
      'GET', `${attentionUrl}/groups/${groupA!.id}?${rev}&limit=30`, undefined, f.ownerToken
    );

    const listRecovered = await f.request('GET', listPath, undefined, f.ownerToken);
    const recoveredData = listRecovered.statusCode === 200 ? listRecovered.json().data : null;
    const recoveredRevision = recoveredData?.revision as string | undefined;
    const recoveredGroupA = recoveredData?.recent.find(
      (group: { sessionId: string }) => group.sessionId === sessionA.sessionId
    ) as { id: string } | undefined;
    const recoveredGroupRes = recoveredRevision && recoveredGroupA
      ? await f.request(
        'GET', `${attentionUrl}/groups/${recoveredGroupA.id}?revision=${recoveredRevision}&limit=30`,
        undefined, f.ownerToken
      )
      : null;
    const observation = {
      r0Revision, r1Revision, recoveredRevision,
      groupAId: groupA!.id, groupBId,
      statuses: {
        groupAFromCheckpoint: groupAFromCheckpoint.statusCode,
        groupBInScopeLive: groupBInScopeLive.statusCode,
        revisionMismatch: revisionMismatch.statusCode,
        groupAAfterAdvance: groupAAfterAdvance.statusCode,
        groupBAfterAdvance: groupBAfterAdvance.statusCode,
        groupAAfterEvict: groupAAfterEvict.statusCode,
        listRecovered: listRecovered.statusCode,
        recoveredGroup: recoveredGroupRes?.statusCode ?? null,
      },
    };

    expect(groupAFromCheckpoint.statusCode, groupAFromCheckpoint.body).toBe(200);
    expect(groupAFromCheckpoint.json().data.items.map((i: { id: string }) => i.id)).toEqual(expectedA);
    expect(groupBInScopeLive.statusCode, groupBInScopeLive.body).toBe(200);
    expect(groupBInScopeLive.json().data.items.map((i: { id: string }) => i.id)).toEqual([b1]);
    expect(revisionMismatch.statusCode, revisionMismatch.body).toBe(409);
    expect(jsonErrorCode(revisionMismatch)).toBe('ATTENTION_CURSOR_STALE');
    recordEvidence('s25-r26-pg-legacy-group-scope-eviction', evidenceCalibration({
      ...observation,
      errorCodes: {
        revisionMismatch: jsonErrorCode(revisionMismatch),
        groupBAfterAdvance: jsonErrorCode(groupBAfterAdvance),
        groupAAfterEvict: jsonErrorCode(groupAAfterEvict),
      },
      transport: 'real-inject-HTTP',
      database: usesPostgres ? 'postgres' : 'pglite',
    }));
    expect(groupAAfterAdvance.statusCode, groupAAfterAdvance.body).toBe(200);
    expect(groupBAfterAdvance.statusCode, groupBAfterAdvance.body).toBe(409);
    expect(jsonErrorCode(groupBAfterAdvance)).toBe('ATTENTION_CURSOR_STALE');
    expect(groupAAfterEvict.statusCode, groupAAfterEvict.body).toBe(409);
    expect(jsonErrorCode(groupAAfterEvict)).toBe('ATTENTION_CURSOR_STALE');
    expect(listRecovered.statusCode, listRecovered.body).toBe(200);
    expect(BigInt(recoveredRevision!)).toBeGreaterThan(BigInt(r0Revision));
    expect(recoveredGroupRes?.statusCode, recoveredGroupRes?.body).toBe(200);
    expect(recoveredGroupRes?.json().data.items.map((i: { id: string }) => i.id)).toEqual(expectedA);
  });
}, 180_000);

it('S25R26 M2-BIZ-35 legacy group checkpoint archive, publish boundary and revoke', async () => {
  await withCompatFixture(async (f) => {
    const sessionA = await f.seedSession();
    const sessionB = await f.seedSession();
    const a1 = await f.seedRecent(sessionA.sessionId, '90 seconds');
    const a2 = await f.seedRecent(sessionA.sessionId, '80 seconds');
    const b1 = await f.seedRecent(sessionB.sessionId, '60 seconds');
    const b2 = await f.seedRecent(sessionB.sessionId, '50 seconds');
    await f.markLegacy();
    const legacyWs = await f.connectWs();
    const list0 = await f.request('GET', `${attentionUrl}?view=recent&limit=30`, undefined, f.ownerToken);
    expect(list0.statusCode, list0.body).toBe(200);
    const r0Data = list0.json().data;
    const r0Revision = r0Data.revision as string;
    const groupOf = (data: any, sessionId: string) => data.recent.find(
      (group: { sessionId: string }) => group.sessionId === sessionId
    ) as { id: string } | undefined;
    const groupA = groupOf(r0Data, sessionA.sessionId);
    const groupB = groupOf(r0Data, sessionB.sessionId);
    expect(groupA).toBeTruthy();
    expect(groupB).toBeTruthy();
    const groupBId = groupB!.id;
    await extendLegacyCheckpointWindow(f);
    const rev0 = `revision=${r0Revision}`;

    const baselineA = await f.request('GET', `${attentionUrl}/groups/${groupA!.id}?${rev0}&limit=30`, undefined, f.ownerToken);
    expect(baselineA.statusCode, baselineA.body).toBe(200);
    const archive = await f.request('POST', `/api/v1/code/sessions/${sessionA.sessionId}/archive`, undefined, f.ownerToken);
    expect(archive.statusCode, archive.body).toBe(200);
    const archivedGroupA = await f.request('GET', `${attentionUrl}/groups/${groupA!.id}?${rev0}&limit=30`, undefined, f.ownerToken);
    const list1 = await f.request('GET', `${attentionUrl}?view=recent&limit=30`, undefined, f.ownerToken);
    expect(list1.statusCode, list1.body).toBe(200);
    const r1Data = list1.json().data;
    const r1Revision = r1Data.revision as string;
    expect(BigInt(r1Revision)).toBeGreaterThan(BigInt(r0Revision));
    expect(r1Data.recent.some((g: { sessionId: string }) => g.sessionId === sessionA.sessionId)).toBe(false);
    expect(r1Data.recent.some((g: { sessionId: string }) => g.sessionId === sessionB.sessionId)).toBe(true);
    await extendLegacyCheckpointWindow(f);
    const rev1 = `revision=${r1Revision}`;
    const groupBAtR1 = await f.request('GET', `${attentionUrl}/groups/${groupBId}?${rev1}&limit=30`, undefined, f.ownerToken);
    expect(groupBAtR1.statusCode, groupBAtR1.body).toBe(200);
    expect(groupBAtR1.json().data.items.map((i: { id: string }) => i.id)).toEqual([b1, b2]);

    await resetLegacyBeat(f);
    const permission = await currentPermissionGenerationOf(f);
    const readB2 = await f.request(
      'PATCH', `${attentionUrl}/events/${b2}/read`, { permissionGeneration: permission },
      f.ownerToken, currentHeader
    );
    expect(readB2.statusCode, readB2.body).toBe(200);
    const r2Revision = readB2.json().data.revision as string;
    expect(BigInt(r2Revision)).toBeGreaterThan(BigInt(r1Revision));
    const legacyFrame = await waitForFrame(legacyWs.frames, (frame) =>
      frame.type === 'code.attention.changed' && frame.payload?.revision === r2Revision, 6000);
    await vi.waitFor(async () => {
      const [row] = await f.db.query<{ revision: string }>(
        `SELECT revision::text AS revision FROM code_attention_legacy_checkpoints
          WHERE owner_user_id = $1 AND data_epoch = $2::uuid`,
        [f.ownerId, (await f.currentEpoch()).dataEpoch]
      );
      expect(row?.revision).toBe(r2Revision);
    }, { timeout: 3000, interval: 20 });
    const oldR1AfterPublish = await f.request(
      'GET', `${attentionUrl}/groups/${groupBId}?revision=${r1Revision}&limit=30`, undefined, f.ownerToken
    );
    const publishedR2 = await f.request(
      'GET', `${attentionUrl}/groups/${groupBId}?revision=${r2Revision}&limit=30`, undefined, f.ownerToken
    );
    const headR2 = await f.request(
      'GET', `${attentionUrl}/groups/${groupBId}?revision=${r2Revision}&limit=30`,
      undefined, f.ownerToken, currentHeader
    );

    const revoke = await f.request('DELETE', `/api/v1/code/projects/${sessionB.projectId}`, undefined, f.ownerToken);
    expect(revoke.statusCode, revoke.body).toBe(200);
    const revokedGroupB = await f.request(
      'GET', `${attentionUrl}/groups/${groupBId}?revision=${r2Revision}&limit=30`, undefined, f.ownerToken
    );
    const oldIds = [a1, a2, b1, b2];
    const leakChecks = {
      archivedBodyHasOldIds: oldIds.some((id) => archivedGroupA.body.includes(id)),
      revokedBodyHasOldIds: oldIds.some((id) => revokedGroupB.body.includes(id)),
      oldR1BodyHasOldIds: oldIds.some((id) => oldR1AfterPublish.body.includes(id)),
    };
    recordEvidence('s25-r26-pg-legacy-group-archive-publish-revoke', evidenceCalibration({
      r0Revision, r1Revision, r2Revision,
      statuses: {
        baselineA: baselineA.statusCode,
        archivedGroupA: archivedGroupA.statusCode,
        groupBAtR1: groupBAtR1.statusCode,
        oldR1AfterPublish: oldR1AfterPublish.statusCode,
        publishedR2: publishedR2.statusCode,
        headR2: headR2.statusCode,
        revokedGroupB: revokedGroupB.statusCode,
      },
      errorCodes: {
        archivedGroupA: jsonErrorCode(archivedGroupA),
        oldR1AfterPublish: jsonErrorCode(oldR1AfterPublish),
        revokedGroupB: jsonErrorCode(revokedGroupB),
      },
      leakChecks,
      legacyFrameRevision: legacyFrame.payload?.revision,
      publishedR2Items: publishedR2.statusCode === 200
        ? publishedR2.json().data.items.map((i: { id: string }) => i.id) : null,
      publishedR2UnreadCount: publishedR2.statusCode === 200 ? publishedR2.json().data.unreadCount : null,
      transport: 'real-inject-HTTP',
      database: usesPostgres ? 'postgres' : 'pglite',
    }));

    expect(archivedGroupA.statusCode, archivedGroupA.body).toBe(409);
    expect(jsonErrorCode(archivedGroupA)).toBe('ATTENTION_CURSOR_STALE');
    expect(oldR1AfterPublish.statusCode, oldR1AfterPublish.body).toBe(409);
    expect(jsonErrorCode(oldR1AfterPublish)).toBe('ATTENTION_CURSOR_STALE');
    expect(publishedR2.statusCode, publishedR2.body).toBe(200);
    expect(publishedR2.json().data.items.map((i: { id: string }) => i.id)).toEqual([b1, b2]);
    expect(publishedR2.json().data.unreadCount).toBe(1);
    expect(publishedR2.json().data.cursor).toBeNull();
    expect(headR2.statusCode, headR2.body).toBe(200);
    expect(headR2.json().data.items.map((i: { id: string }) => i.id)).toEqual([b1, b2]);
    expect(headR2.json().data.items.find((i: { id: string }) => i.id === b2).readAt).toBeTruthy();
    expect(revokedGroupB.statusCode, revokedGroupB.body).toBe(409);
    expect(jsonErrorCode(revokedGroupB)).toBe('ATTENTION_CURSOR_STALE');
    expect(leakChecks).toEqual({
      archivedBodyHasOldIds: false,
      revokedBodyHasOldIds: false,
      oldR1BodyHasOldIds: false,
    });
  });
}, 180_000);

it('S25R26 M2-BIZ-35 legacy group checkpoint generation change rejects old snapshot', async () => {
  await withCompatFixture(async (f) => {
    const session = await f.seedSession();
    const e1 = await f.seedRecent(session.sessionId, '90 seconds');
    const e2 = await f.seedRecent(session.sessionId, '80 seconds');
    await f.markLegacy();
    const list0 = await f.request('GET', `${attentionUrl}?view=recent&limit=30`, undefined, f.ownerToken);
    expect(list0.statusCode, list0.body).toBe(200);
    const r0Data = list0.json().data;
    const r0Revision = r0Data.revision as string;
    const group = r0Data.recent.find(
      (g: { sessionId: string }) => g.sessionId === session.sessionId
    ) as { id: string } | undefined;
    expect(group).toBeTruthy();
    await extendLegacyCheckpointWindow(f);

    const baseline = await f.request(
      'GET', `${attentionUrl}/groups/${group!.id}?revision=${r0Revision}&limit=30`, undefined, f.ownerToken
    );
    expect(baseline.statusCode, baseline.body).toBe(200);
    const epoch2 = randomUUID();
    await f.db.query(
      `UPDATE backup_restore_data_epoch
          SET data_epoch = $1::uuid, generation = generation + 1, updated_at = NOW()
        WHERE singleton`, [epoch2]
    );
    const [advanced] = await f.db.query<{ revision: string }>(
      `UPDATE code_attention_owner_state
          SET revision = revision + 1, updated_at = NOW()
        WHERE owner_user_id = $1 RETURNING revision::text AS revision`,
      [f.ownerId]
    );
    const r1Revision = advanced!.revision;
    const oldTokenRes = await f.request(
      'GET', `${attentionUrl}/groups/${group!.id}?revision=${r0Revision}&limit=30`, undefined, f.ownerToken
    );
    const login = await f.request('POST', '/api/v1/auth/login', {
      username: f.ownerUsername, password: f.ownerPassword,
    });
    expect(login.statusCode, login.body).toBe(200);
    const newToken = login.json().data.accessToken as string;
    await f.markLegacy(newToken);

    const newTokenOldRevision = await f.request(
      'GET', `${attentionUrl}/groups/${group!.id}?revision=${r0Revision}&limit=30`, undefined, newToken
    );
    const listNew = await f.request('GET', `${attentionUrl}?view=recent&limit=30`, undefined, newToken);
    expect(listNew.statusCode, listNew.body).toBe(200);
    const newData = listNew.json().data;
    const newRevision = newData.revision as string;
    const newGroup = newData.recent.find(
      (g: { sessionId: string }) => g.sessionId === session.sessionId
    ) as { id: string } | undefined;
    const newGroupRes = newGroup
      ? await f.request(
        'GET', `${attentionUrl}/groups/${newGroup.id}?revision=${newRevision}&limit=30`, undefined, newToken
      )
      : null;
    const oldIds = [e1, e2];
    recordEvidence('s25-r26-pg-legacy-group-epoch-change', evidenceCalibration({
      r0Revision, r1Revision, newRevision,
      statuses: {
        baseline: baseline.statusCode,
        oldToken: oldTokenRes.statusCode,
        newTokenOldRevision: newTokenOldRevision.statusCode,
        listNew: listNew.statusCode,
        newGroup: newGroupRes?.statusCode ?? null,
      },
      errorCodes: {
        oldToken: jsonErrorCode(oldTokenRes),
        newTokenOldRevision: jsonErrorCode(newTokenOldRevision),
      },
      leaks: {
        oldTokenHasOldIds: oldIds.some((id) => oldTokenRes.body.includes(id)),
        newTokenOldRevisionHasOldIds: oldIds.some((id) => newTokenOldRevision.body.includes(id)),
      },
      transport: 'real-inject-HTTP',
      database: usesPostgres ? 'postgres' : 'pglite',
    }));

    expect(oldTokenRes.statusCode, oldTokenRes.body).toBe(401);
    expect(newTokenOldRevision.statusCode, newTokenOldRevision.body).toBe(409);
    expect(jsonErrorCode(newTokenOldRevision)).toBe('ATTENTION_CURSOR_STALE');
    expect(newData.recent.some((g: { sessionId: string }) => g.sessionId === session.sessionId)).toBe(true);
    expect(newGroupRes?.statusCode, newGroupRes?.body).toBe(200);
    expect(newGroupRes?.json().data.items.map((i: { id: string }) => i.id)).toEqual([e1, e2]);
    expect(oldTokenRes.body).not.toContain(e1);
    expect(newTokenOldRevision.body).not.toContain(e1);
  });
}, 120_000);

it('S25R26 M2-BIZ-35 legacy group checkpoint near-expiry event invalidates checkpoint and old cursor', async () => {
  await withCompatFixture(async (f) => {
    const session = await f.seedSession();
    const first = (await f.db.query<{ id: string }>(
      `INSERT INTO code_attention_events
         (owner_user_id, code_session_id, kind, source_key, occurred_at)
       VALUES ($1, $2, 'failed', 'r26-expiry-1',
         clock_timestamp() - INTERVAL '168 hours' + INTERVAL '3200 milliseconds')
       RETURNING id::text AS id`,
      [f.ownerId, session.sessionId]
    ))[0]!.id;
    const second = (await f.db.query<{ id: string }>(
      `INSERT INTO code_attention_events
         (owner_user_id, code_session_id, kind, source_key, occurred_at)
       VALUES ($1, $2, 'failed', 'r26-expiry-2',
         clock_timestamp() - INTERVAL '168 hours' + INTERVAL '4200 milliseconds')
       RETURNING id::text AS id`,
      [f.ownerId, session.sessionId]
    ))[0]!.id;
    await f.markLegacy();
    const list0 = await f.request('GET', `${attentionUrl}?view=recent&limit=30`, undefined, f.ownerToken);
    expect(list0.statusCode, list0.body).toBe(200);
    const r0Data = list0.json().data;
    const r0Revision = r0Data.revision as string;
    const group = r0Data.recent.find(
      (g: { sessionId: string }) => g.sessionId === session.sessionId
    ) as { id: string } | undefined;
    expect(group).toBeTruthy();

    await extendLegacyCheckpointWindow(f);
    const firstPage = await f.request(
      'GET', `${attentionUrl}/groups/${group!.id}?revision=${r0Revision}&limit=1`, undefined, f.ownerToken
    );
    expect(firstPage.statusCode, firstPage.body).toBe(200);
    expect(firstPage.json().data.items.map((i: { id: string }) => i.id)).toEqual([first]);
    const cursor = firstPage.json().data.cursor as string | null;
    expect(cursor).toBeTruthy();
    await vi.waitFor(async () => {
      const [row] = await f.db.query<{ expired: boolean }>(
        `SELECT clock_timestamp() > occurred_at + INTERVAL '168 hours' + INTERVAL '200 milliseconds' AS expired
           FROM code_attention_events WHERE id = $1`, [first]
      );
      expect(row?.expired).toBe(true);
    }, { timeout: 8000, interval: 50 });
    const expiredCursor = await f.request(
      'GET', `${attentionUrl}/groups/${group!.id}?revision=${r0Revision}&limit=1&cursor=${encodeURIComponent(cursor!)}`,
      undefined, f.ownerToken
    );
    const expiredFirst = await f.request(
      'GET', `${attentionUrl}/groups/${group!.id}?revision=${r0Revision}&limit=10`, undefined, f.ownerToken
    );

    recordEvidence('s25-r26-pg-legacy-group-expiry', evidenceCalibration({
      r0Revision, groupId: group!.id, firstId: first, secondId: second,
      firstPageStatus: firstPage.statusCode,
      cursorPresent: Boolean(cursor),
      expiredCursorStatus: expiredCursor.statusCode,
      expiredCursorCode: jsonErrorCode(expiredCursor),
      expiredFirstStatus: expiredFirst.statusCode,
      expiredFirstCode: jsonErrorCode(expiredFirst),
      leaks: {
        cursorHasFirst: expiredCursor.body.includes(first),
        firstHasFirst: expiredFirst.body.includes(first),
      },
      transport: 'real-inject-HTTP',
      database: usesPostgres ? 'postgres' : 'pglite',
    }));
    expect(expiredCursor.statusCode, expiredCursor.body).toBe(409);
    expect(jsonErrorCode(expiredCursor)).toBe('ATTENTION_CURSOR_STALE');
    expect(expiredFirst.statusCode, expiredFirst.body).toBe(409);
    expect(jsonErrorCode(expiredFirst)).toBe('ATTENTION_CURSOR_STALE');
    expect(expiredCursor.body).not.toContain(first);
    expect(expiredFirst.body).not.toContain(first);
  });
}, 120_000);

/**
 * S25R26 M2-ENG-42: preference and adjacent patch/archive overlap on A.id < C.id.
 * The external blocker holds A, both requests queue behind it, then release exposes the lock cycle before fix.
 */
it.runIf(usesPostgres)('S25R26 M2-ENG-42 preference 与 patch/归档在 A.id<C.id 下真实重叠双 200 且 deadlockDelta=0', async () => {
  const scenarios = [
    { name: 'patch-ignore-pref-first', mode: 'patch', action: 'ignore', first: 'preference' },
    { name: 'patch-unignore-patch-first', mode: 'patch', action: 'unignore', first: 'patch' },
    { name: 'patch-read-pref-first', mode: 'patch', action: 'read', first: 'preference' },
    { name: 'archive-pref-first', mode: 'archive', action: 'archive', first: 'preference' },
    { name: 'archive-patch-first', mode: 'archive', action: 'archive', first: 'archive' },
  ] as const;
  const failures: Array<Record<string, unknown>> = [];
  for (const scenario of scenarios) {
    await withCompatFixture(async (f) => {
      const targetSession = await f.seedSession();
      const expiredSession = await f.seedSession();
      let idA = randomUUID();
      let idC = randomUUID();
      let idD = randomUUID();
      while (!(idA < idC && idC < idD)) {
        idA = randomUUID();
        idC = randomUUID();
        idD = randomUUID();
      }
      await f.db.query(
        `INSERT INTO code_attention_events
           (id, owner_user_id, code_session_id, kind, source_key, occurred_at)
         VALUES ($1, $2, $3, 'failed', $4, NOW() - INTERVAL '30 seconds')`,
        [idA, f.ownerId, targetSession.sessionId, `r26-a-${scenario.name}`]
      );
      if (scenario.action === 'unignore') {
        await f.db.query(`UPDATE code_attention_events SET ignored_at = NOW() WHERE id = $1`, [idA]);
      }
      const ws = await f.connectWs(f.ownerToken, { attentionProtocol: true });
      const baseline = await f.request('GET', `${attentionUrl}?limit=100`, undefined, f.ownerToken, currentHeader);
      expect(baseline.statusCode, baseline.body).toBe(200);
      await f.db.query(
        `INSERT INTO code_attention_events
           (id, owner_user_id, code_session_id, kind, source_key, occurred_at)
         VALUES ($1, $3, $4, 'failed', $5, NOW() - INTERVAL '200 hours'),
                ($2, $3, $4, 'failed', $6, NOW() - INTERVAL '201 hours')`,
        [idC, idD, f.ownerId, expiredSession.sessionId, `r26-c-${scenario.name}`, `r26-d-${scenario.name}`]
      );

      const epoch = await f.currentEpoch();
      const permission = await currentPermissionGenerationOf(f);
      const blocker = new pg.Client({ connectionString: f.databaseUrl });
      const observer = new pg.Client({ connectionString: f.databaseUrl });
      await Promise.all([blocker.connect(), observer.connect()]);
      let blockerInTx = false;
      try {
        const [blockerPidRow] = (await blocker.query<{ pid: number }>(
          'SELECT pg_backend_pid()::int AS pid'
        )).rows;
        const blockerPid = Number(blockerPidRow!.pid);
        const [deadRow] = (await observer.query<{ deadlocks: string }>(
          `SELECT deadlocks::text AS deadlocks FROM pg_stat_database WHERE datname = current_database()`
        )).rows;
        const deadlocksBefore = Number(deadRow?.deadlocks ?? 0);
        await blocker.query('BEGIN');
        blockerInTx = true;
        await blocker.query('SELECT id FROM code_attention_events WHERE id = $1 FOR UPDATE', [idA]);
        const preferenceRequest = () => f.request(
          'PATCH', `${attentionUrl}/preferences`, { quiet: true }, f.ownerToken
        );
        const otherRequest = () => scenario.mode === 'archive'
          ? f.request('POST', `/api/v1/code/sessions/${targetSession.sessionId}/archive`, undefined, f.ownerToken)
          : scenario.action === 'read'
            ? f.request('PATCH', `${attentionUrl}/events/${idA}/read`, { permissionGeneration: permission }, f.ownerToken)
            : f.request('PATCH', `${attentionUrl}/events`, {
              action: scenario.action, ids: [idA], dataEpoch: epoch.dataEpoch, permissionGeneration: permission,
            }, f.ownerToken);

        const readWaitRows = async () => (await observer.query<{
          pid: number; pids: number[]; query: string;
        }>(
          `SELECT a.pid::int AS pid, pg_blocking_pids(a.pid) AS pids, a.query
             FROM pg_stat_activity a
            WHERE a.datname = current_database()
              AND a.wait_event_type = 'Lock'
              AND a.query ILIKE '%code_attention_events%'
              AND a.query ILIKE '%FOR UPDATE%'`,
          []
        )).rows;
        const waitBlocked = async (minPids: number) => {
          let rows: Array<{ pid: number; pids: number[]; query: string }> = [];
          await vi.waitFor(async () => {
            rows = await readWaitRows();
            const distinct = new Set(rows.map((row) => Number(row.pid)));
            expect(distinct.size, JSON.stringify(rows)).toBeGreaterThanOrEqual(minPids);
          }, { timeout: 6000, interval: 20 });
          return rows;
        };

        let prefPromise: Promise<InjectResponse>;
        let otherPromise: Promise<InjectResponse>;
        if (scenario.first === 'preference') {
          prefPromise = preferenceRequest();
          await waitBlocked(1);
          otherPromise = otherRequest();
          await waitBlocked(2);
        } else {
          otherPromise = otherRequest();
          await waitBlocked(1);
          prefPromise = preferenceRequest();
          await waitBlocked(2);
        }
        let prefSettled = false;
        let otherSettled = false;
        void prefPromise.then(() => { prefSettled = true; }, () => { prefSettled = true; });
        void otherPromise.then(() => { otherSettled = true; }, () => { otherSettled = true; });
        await sleep(50);
        const overlapRows = await readWaitRows();
        const waitSamples = overlapRows.map((row) => ({
          at: Date.now(), pid: Number(row.pid), pids: row.pids.map(Number), query: row.query,
        }));
        const bothPendingBeforeRelease = !prefSettled && !otherSettled;
        await blocker.query('ROLLBACK');
        blockerInTx = false;
        const [prefRes, otherRes] = await Promise.all([prefPromise, otherPromise]);
        await observer.query('SELECT pg_stat_force_next_flush()');
        const [deadAfter] = (await observer.query<{ deadlocks: string }>(
          `SELECT deadlocks::text AS deadlocks FROM pg_stat_database WHERE datname = current_database()`
        )).rows;
        const deadlocksAfter = Number(deadAfter?.deadlocks ?? 0);
        const deadlockDelta = deadlocksAfter - deadlocksBefore;

        recordEvidence(`s25-r26-pg-preference-overlap-${scenario.name}`, evidenceCalibration({
          scenario: scenario.name, mode: scenario.mode, action: scenario.action, startOrder: scenario.first,
          idA, idC, idD, blockerPid,
          waitSamples, bothPendingBeforeRelease,
          preferenceStatus: prefRes.statusCode, otherStatus: otherRes.statusCode,
          preferenceCode: prefRes.statusCode === 200 ? null : jsonErrorCode(prefRes),
          otherCode: otherRes.statusCode === 200 ? null : jsonErrorCode(otherRes),
          preferenceBodyHead: prefRes.statusCode === 200 ? null : prefRes.body.slice(0, 300),
          otherBodyHead: otherRes.statusCode === 200 ? null : otherRes.body.slice(0, 300),
          deadlocksBefore, deadlocksAfter, deadlockDelta,
          transport: 'real-loopback-HTTP', database: 'postgres',
        }));
        if (!bothPendingBeforeRelease || prefRes.statusCode !== 200 || otherRes.statusCode !== 200 || deadlockDelta !== 0) {
          failures.push({
            scenario: scenario.name,
            bothPendingBeforeRelease,
            preferenceStatus: prefRes.statusCode,
            otherStatus: otherRes.statusCode,
            deadlockDelta,
          });
          return;
        }

        const prefData = prefRes.json().data;
        const prefRevision = String(prefData.revision);
        const patchRevision = scenario.mode === 'patch' ? String(otherRes.json().data.revision) : null;
        const finalGet = await f.request('GET', `${attentionUrl}?limit=100`, undefined, f.ownerToken, currentHeader);
        const finalCounts = await f.request('GET', `${attentionUrl}/counts`, undefined, f.ownerToken, currentHeader);
        expect(finalGet.statusCode, finalGet.body).toBe(200);
        expect(finalCounts.statusCode, finalCounts.body).toBe(200);
        const finalData = finalGet.json().data;
        const finalRevision = String(finalData.revision);
        const wsFinalFrame = await waitForFrame(ws.frames, (frame) =>
          frame.type === 'code.attention.changed' && frame.payload?.revision === finalRevision, 5000);
        const eventRows = await observer.query<{
          id: string; read_at: string | null; ignored_at: string | null; settled_at: string | null;
          settled_reason: string | null; eligibility_from_revision: string | null;
          eligibility_changed_revision: string | null;
        }>(
          `SELECT id::text AS id, read_at::text AS read_at, ignored_at::text AS ignored_at,
                  settled_at::text AS settled_at, settled_reason,
                  eligibility_from_revision::text AS eligibility_from_revision,
                  eligibility_changed_revision::text AS eligibility_changed_revision
             FROM code_attention_events WHERE id = ANY($1::uuid[]) ORDER BY id`,
          [[idA, idC, idD]]
        );
        const rowsById = new Map(eventRows.rows.map((row) => [row.id, row]));
        const [ownerRow] = (await observer.query<{ revision: string; quiet: boolean }>(
          `SELECT revision::text AS revision, quiet FROM code_attention_owner_state WHERE owner_user_id = $1`,
          [f.ownerId]
        )).rows;
        const retry = await f.request(
          'PATCH', `${attentionUrl}/preferences`, { quiet: Boolean(prefData.quiet) }, f.ownerToken
        );
        const afterRetryRows = (await observer.query<{
          id: string; settled_at: string | null;
        }>(
          `SELECT id::text AS id, settled_at::text AS settled_at
             FROM code_attention_events WHERE id = ANY($1::uuid[]) ORDER BY id`, [[idC, idD]]
        )).rows;
        const afterRetryById = new Map(afterRetryRows.map((row) => [row.id, row]));

        const [targetSessionRow] = (await observer.query<{ archived: boolean }>(
          'SELECT archived_at IS NOT NULL AS archived FROM code_sessions WHERE id = $1',
          [targetSession.sessionId]
        )).rows;
        const eligibilityChanged = rowsById.get(idA)?.eligibility_changed_revision ?? null;
        const prefIsFirst = BigInt(prefRevision) < BigInt(finalRevision);
        const expectedEligibilityChanged = scenario.mode === 'patch' && scenario.action === 'read'
          ? prefRevision
          : scenario.mode === 'archive'
            ? (prefIsFirst ? finalRevision : (BigInt(prefRevision) - 1n).toString())
            : finalRevision;
        const cRow = rowsById.get(idC);
        const dRow = rowsById.get(idD);
        recordEvidence(`s25-r26-pg-preference-deep-${scenario.name}`, evidenceCalibration({
          scenario: scenario.name, prefRevision, patchRevision, finalRevision,
          prefQuiet: prefData.quiet, finalDataQuiet: finalData.quiet,
          ownerRevision: ownerRow?.revision, ownerQuiet: ownerRow?.quiet,
          finalCountsData: finalCounts.json().data.counts, finalDataCounts: finalData.counts,
          wsFinalFrameRevision: wsFinalFrame.payload?.revision,
          eligibilityChanged, expectedEligibilityChanged,
          retryStatus: retry.statusCode, retryRevision: retry.statusCode === 200 ? retry.json().data.revision : null,
          cSettledAt: cRow?.settled_at, cSettledReason: cRow?.settled_reason,
          dSettledAt: dRow?.settled_at, dSettledReason: dRow?.settled_reason,
          cSettledAtAfterRetry: afterRetryById.get(idC)?.settled_at ?? null,
          dSettledAtAfterRetry: afterRetryById.get(idD)?.settled_at ?? null,
          targetEvent: rowsById.get(idA) ?? null,
          targetSessionArchived: Boolean(targetSessionRow?.archived),
          transport: 'real-loopback-HTTP', database: 'postgres',
        }));

        expect(prefData.quiet).toBe(true);
        expect(finalData.quiet).toBe(true);
        expect(finalData.revision).toBe(ownerRow?.revision);
        expect(finalCounts.json().data.revision).toBe(finalRevision);
        expect(finalCounts.json().data.counts).toEqual(finalData.counts);
        expect(wsFinalFrame.payload?.revision).toBe(finalRevision);
        expect(eligibilityChanged).toBe(expectedEligibilityChanged);
        expect(retry.statusCode, retry.body).toBe(200);
        expect(String(retry.json().data.revision)).toBe(finalRevision);
        for (const expiredId of [idC, idD]) {
          const row = rowsById.get(expiredId);
          expect(row?.settled_at).toBeTruthy();
          expect(row?.settled_reason).toBe('expired');
          expect(afterRetryById.get(expiredId)?.settled_at).toBe(row?.settled_at);
        }
        const targetRow = rowsById.get(idA);
        if (scenario.mode === 'archive') {
          expect(targetRow?.settled_reason).toBe('archived');
          expect(targetRow?.ignored_at).toBeNull();
          expect(targetRow?.read_at).toBeNull();
          expect(targetSessionRow?.archived).toBe(true);
        } else if (scenario.action === 'ignore') {
          expect(targetRow?.ignored_at).toBeTruthy();
          expect(targetRow?.read_at).toBeNull();
          expect(targetRow?.settled_at).toBeNull();
        } else if (scenario.action === 'unignore') {
          expect(targetRow?.ignored_at).toBeNull();
          expect(targetRow?.read_at).toBeNull();
          expect(targetRow?.settled_at).toBeNull();
        } else {
          expect(targetRow?.read_at).toBeTruthy();
          expect(targetRow?.ignored_at).toBeNull();
          expect(targetRow?.settled_at).toBeNull();
        }
      } finally {
        if (blockerInTx) await blocker.query('ROLLBACK').catch(() => {});
        await Promise.all([blocker.end().catch(() => {}), observer.end().catch(() => {})]);
      }
    });
  }
  expect(failures, JSON.stringify(failures)).toEqual([]);
}, 240_000);

it('S25R26 M2-ENG-42 preference 单段有序来源锁 SQL 序列：账号版本锁前一次锁齐、锁后无未预锁来源锁', async () => {
  await withCompatFixture(async (f) => {
    const session = await f.seedSession();
    const validId = randomUUID();
    const expiredId = randomUUID();
    await f.db.query(
      `INSERT INTO code_attention_events
         (id, owner_user_id, code_session_id, kind, source_key, occurred_at)
       VALUES ($1, $3, $4, 'failed', 'r26-seq-valid', NOW() - INTERVAL '30 seconds'),
              ($2, $3, $4, 'failed', 'r26-seq-expired', NOW() - INTERVAL '200 hours')`,
      [validId, expiredId, f.ownerId, session.sessionId]
    );
    const sqlLog: string[] = [];
    const originalWithTransaction = f.db.withTransaction.bind(f.db);
    const spy = vi.spyOn(f.db, 'withTransaction').mockImplementation((async <T>(
      fn: (tx: any) => Promise<T>
    ): Promise<T> => originalWithTransaction(async (tx: any) => fn({
      ...tx,
      query: async (sqlText: string, params?: unknown[]) => {
        sqlLog.push(sqlText);
        return tx.query(sqlText, params);
      },
    }))) as typeof f.db.withTransaction);
    let res: InjectResponse;
    try {
      res = await f.request('PATCH', `${attentionUrl}/preferences`, { quiet: true }, f.ownerToken);
    } finally {
      spy.mockRestore();
    }

    const ownerLockIdx = sqlLog.findIndex((sql) =>
      sql.includes('INSERT INTO code_attention_owner_state (owner_user_id, revision, quiet)'));
    const sourceLocksBefore = sqlLog
      .map((sql, idx) => ({ idx, sql }))
      .filter(({ sql }) => /FROM\s+code_attention_events[\s\S]*FOR UPDATE/i.test(sql));
    const locksAfterOwner = sqlLog
      .map((sql, idx) => ({ idx, sql }))
      .filter(({ idx, sql }) => ownerLockIdx >= 0 && idx > ownerLockIdx
        && /FROM\s+code_attention_events[\s\S]*FOR UPDATE/i.test(sql));
    const lockBefore = sourceLocksBefore.filter(({ idx }) => ownerLockIdx < 0 || idx < ownerLockIdx);
    const singleLock = lockBefore.length === 1 ? lockBefore[0]!.sql : null;
    const settledBeforeOwner = sqlLog.some((sql, idx) =>
      (ownerLockIdx < 0 || idx < ownerLockIdx) && sql.includes('SET settled_at'));
    const eligibilityAfterOwner = sqlLog.some((sql, idx) =>
      ownerLockIdx >= 0 && idx > ownerLockIdx && sql.includes('SET eligibility_changed_revision'));
    recordEvidence('s25-r26-sql-preference-single-source-lock', evidenceCalibration({
      statusCode: res.statusCode,
      ownerLockIdx,
      sourceLockCount: sourceLocksBefore.length,
      sourceLocksBeforeOwnerCount: lockBefore.length,
      locksAfterOwnerCount: locksAfterOwner.length,
      singleLockCoversRecent: singleLock !== null
        && singleLock.includes('settled_at IS NULL')
        && singleLock.includes('kind IN')
        && singleLock.includes('ORDER BY e.id'),
      singleLockHead: singleLock?.slice(0, 220) ?? null,
      settledBeforeOwner,
      eligibilityAfterOwner,
      database: usesPostgres ? 'postgres' : 'pglite',
      transport: 'real-inject-HTTP',
    }));
    expect(res.statusCode, res.body).toBe(200);
    expect(ownerLockIdx).toBeGreaterThanOrEqual(0);
    expect(sourceLocksBefore).toHaveLength(1);
    expect(lockBefore).toHaveLength(1);
    expect(locksAfterOwner).toHaveLength(0);
    expect(singleLock).toBeTruthy();
    expect(singleLock).toContain('settled_at IS NULL');
    expect(singleLock).toContain('kind IN');
    expect(singleLock).toContain('ORDER BY e.id');
    expect(settledBeforeOwner).toBe(true);
    expect(eligibilityAfterOwner).toBe(true);
  });
}, 120_000);

it.runIf(usesPostgres)('S25R26 M2-ENG-42 concurrent opposite/same quiet over one ordered source lock set', async () => {
  for (const mode of ['opposite', 'same'] as const) {
    await withCompatFixture(async (f) => {
      const session = await f.seedSession();
      const idA = randomUUID();
      await f.db.query(
        `INSERT INTO code_attention_events
           (id, owner_user_id, code_session_id, kind, source_key, occurred_at)
         VALUES ($1, $2, $3, 'failed', $4, NOW() - INTERVAL '30 seconds')`,
        [idA, f.ownerId, session.sessionId, `r26-quiet-${mode}`]
      );
      const ws = await f.connectWs(f.ownerToken, { attentionProtocol: true });
      const baseline = await f.request('GET', `${attentionUrl}?limit=100`, undefined, f.ownerToken, currentHeader);
      expect(baseline.statusCode, baseline.body).toBe(200);
      const beforeRevision = String(baseline.json().data.revision);
      const blocker = new pg.Client({ connectionString: f.databaseUrl });
      const observer = new pg.Client({ connectionString: f.databaseUrl });
      await Promise.all([blocker.connect(), observer.connect()]);
      let blockerInTx = false;
      try {
        const [pidRow] = (await blocker.query<{ pid: number }>('SELECT pg_backend_pid()::int AS pid')).rows;
        const blockerPid = Number(pidRow!.pid);
        const [deadRow] = (await observer.query<{ deadlocks: string }>(
          `SELECT deadlocks::text AS deadlocks FROM pg_stat_database WHERE datname = current_database()`
        )).rows;
        const deadlocksBefore = Number(deadRow?.deadlocks ?? 0);
        await blocker.query('BEGIN');
        blockerInTx = true;
        await blocker.query('SELECT id FROM code_attention_events WHERE id = $1 FOR UPDATE', [idA]);

        const readLocks = async () => (await observer.query<{ pid: number; pids: number[]; query: string }>(
          `SELECT a.pid::int AS pid, pg_blocking_pids(a.pid) AS pids, a.query
             FROM pg_stat_activity a
            WHERE a.datname = current_database() AND a.wait_event_type = 'Lock'
              AND a.query ILIKE '%code_attention_events%' AND a.query ILIKE '%FOR UPDATE%'`
        )).rows;
        const q1 = f.request('PATCH', `${attentionUrl}/preferences`, { quiet: true }, f.ownerToken);
        await vi.waitFor(async () => {
          const rows = await readLocks();
          expect(new Set(rows.map((row) => Number(row.pid))).size).toBeGreaterThanOrEqual(1);
        }, { timeout: 5000, interval: 20 });
        const q2 = f.request(
          'PATCH', `${attentionUrl}/preferences`, { quiet: mode === 'same' }, f.ownerToken
        );
        await vi.waitFor(async () => {
          const rows = await readLocks();
          expect(new Set(rows.map((row) => Number(row.pid))).size).toBeGreaterThanOrEqual(2);
        }, { timeout: 5000, interval: 20 });
        const waitRows = await readLocks();
        await blocker.query('ROLLBACK');
        blockerInTx = false;
        const [q1Res, q2Res] = await Promise.all([q1, q2]);
        await observer.query('SELECT pg_stat_force_next_flush()');
        const [deadAfter] = (await observer.query<{ deadlocks: string }>(
          `SELECT deadlocks::text AS deadlocks FROM pg_stat_database WHERE datname = current_database()`
        )).rows;
        const deadlocksAfter = Number(deadAfter?.deadlocks ?? 0);

        recordEvidence(`s25-r26-pg-preference-concurrent-${mode}`, evidenceCalibration({
          mode, idA, blockerPid, beforeRevision,
          waitSamples: waitRows.map((row) => ({
            at: Date.now(), pid: Number(row.pid), pids: row.pids.map(Number), query: row.query,
          })),
          q1Status: q1Res.statusCode, q2Status: q2Res.statusCode,
          deadlocksBefore, deadlocksAfter, deadlockDelta: deadlocksAfter - deadlocksBefore,
          transport: 'real-loopback-HTTP', database: 'postgres',
        }));
        expect(q1Res.statusCode, q1Res.body).toBe(200);
        expect(q2Res.statusCode, q2Res.body).toBe(200);
        expect(deadlocksAfter - deadlocksBefore).toBe(0);
        const r1 = String(q1Res.json().data.revision);
        const r2 = String(q2Res.json().data.revision);
        const finalRevision = BigInt(r1) > BigInt(r2) ? r1 : r2;
        const finalGet = await f.request('GET', `${attentionUrl}?limit=100`, undefined, f.ownerToken, currentHeader);
        const finalCounts = await f.request('GET', `${attentionUrl}/counts`, undefined, f.ownerToken, currentHeader);
        expect(finalGet.statusCode, finalGet.body).toBe(200);
        expect(finalCounts.statusCode, finalCounts.body).toBe(200);
        const finalData = finalGet.json().data;
        const wsFinal = await waitForFrame(ws.frames, (frame) =>
          frame.type === 'code.attention.changed' && frame.payload?.revision === finalRevision, 5000);
        const [ownerRow] = (await observer.query<{ revision: string; quiet: boolean }>(
          `SELECT revision::text AS revision, quiet FROM code_attention_owner_state WHERE owner_user_id = $1`,
          [f.ownerId]
        )).rows;
        const [eventRow] = (await observer.query<{
          settled_at: string | null; eligibility_changed_revision: string | null;
        }>(
          `SELECT settled_at::text AS settled_at,
                  eligibility_changed_revision::text AS eligibility_changed_revision
             FROM code_attention_events WHERE id = $1`, [idA]
        )).rows;

        recordEvidence(`s25-r26-pg-preference-concurrent-deep-${mode}`, evidenceCalibration({
          mode, r1, r2, finalRevision,
          q1Quiet: q1Res.json().data.quiet, q2Quiet: q2Res.json().data.quiet,
          finalQuiet: finalData.quiet,
          ownerRevision: ownerRow?.revision, ownerQuiet: ownerRow?.quiet,
          finalCounts: finalData.counts, countsEndpoint: finalCounts.json().data.counts,
          wsFinalRevision: wsFinal.payload?.revision,
          eventSettledAt: eventRow?.settled_at,
          eligibilityChangedRevision: eventRow?.eligibility_changed_revision,
          transport: 'real-loopback-HTTP', database: 'postgres',
        }));
        expect(finalData.revision).toBe(finalRevision);
        expect(ownerRow?.revision).toBe(finalRevision);
        expect(finalCounts.json().data.revision).toBe(finalRevision);
        expect(finalCounts.json().data.counts).toEqual(finalData.counts);
        expect(wsFinal.payload?.revision).toBe(finalRevision);
        expect(ownerRow?.quiet).toBe(finalData.quiet);
        expect(ownerRow?.quiet).toBe(mode === 'same' ? true : finalData.quiet);
        if (mode === 'same') {
          expect(BigInt(finalRevision)).toBe(BigInt(beforeRevision) + 1n);
        } else {
          expect(BigInt(finalRevision)).toBeGreaterThan(BigInt(beforeRevision));
        }
        expect(eventRow?.settled_at).toBeNull();
        expect(eventRow?.eligibility_changed_revision).toBe(finalRevision);
      } finally {
        if (blockerInTx) await blocker.query('ROLLBACK').catch(() => {});
        await Promise.all([blocker.end().catch(() => {}), observer.end().catch(() => {})]);
      }
    });
  }
}, 180_000);

it.runIf(usesPostgres)('S25R26 M2-ENG-42 preference with concurrent new source keeps visibility and counts consistent', async () => {
  await withCompatFixture(async (f) => {
    const targetSession = await f.seedSession();
    const newSession = await f.seedSession();
    const idA = randomUUID();
    await f.db.query(
      `INSERT INTO code_attention_events
         (id, owner_user_id, code_session_id, kind, source_key, occurred_at)
       VALUES ($1, $2, $3, 'failed', 'r26-new-target', NOW() - INTERVAL '30 seconds')`,
      [idA, f.ownerId, targetSession.sessionId]
    );
    const ws = await f.connectWs(f.ownerToken, { attentionProtocol: true });
    const baseline = await f.request('GET', `${attentionUrl}?limit=100`, undefined, f.ownerToken, currentHeader);
    expect(baseline.statusCode, baseline.body).toBe(200);
    const beforeRevision = String(baseline.json().data.revision);
    const blocker = new pg.Client({ connectionString: f.databaseUrl });
    const observer = new pg.Client({ connectionString: f.databaseUrl });
    await Promise.all([blocker.connect(), observer.connect()]);
    let blockerInTx = false;
    try {
      const [pidRow] = (await blocker.query<{ pid: number }>('SELECT pg_backend_pid()::int AS pid')).rows;
      const blockerPid = Number(pidRow!.pid);
      const [deadRow] = (await observer.query<{ deadlocks: string }>(
        `SELECT deadlocks::text AS deadlocks FROM pg_stat_database WHERE datname = current_database()`
      )).rows;
      const deadlocksBefore = Number(deadRow?.deadlocks ?? 0);
      await blocker.query('BEGIN');
      blockerInTx = true;
      await blocker.query('SELECT id FROM code_attention_events WHERE id = $1 FOR UPDATE', [idA]);

      const preferencePromise = f.request('PATCH', `${attentionUrl}/preferences`, { quiet: true }, f.ownerToken);
      await vi.waitFor(async () => {
        const { rows } = await observer.query<{ pid: number }>(
          `SELECT a.pid::int AS pid FROM pg_stat_activity a
            WHERE a.datname = current_database() AND a.wait_event_type = 'Lock'
              AND pg_blocking_pids(a.pid) @> ARRAY[$1::int]
              AND a.query ILIKE '%code_attention_events%' AND a.query ILIKE '%FOR UPDATE%'`,
          [blockerPid]
        );
        expect(new Set(rows.map((row) => Number(row.pid))).size).toBeGreaterThanOrEqual(1);
      }, { timeout: 5000, interval: 20 });
      const newId = randomUUID();
      const newRevision = await f.db.withTransaction(async (tx) => {
        await tx.query(
          `INSERT INTO code_attention_events
             (id, owner_user_id, code_session_id, kind, source_key, occurred_at)
           VALUES ($1, $2, $3, 'failed', 'r26-concurrent-new', NOW() - INTERVAL '20 seconds')`,
          [newId, f.ownerId, newSession.sessionId]
        );
        const [bumped] = await tx.query<{ revision: string }>(
          `UPDATE code_attention_owner_state
              SET revision = revision + 1, updated_at = NOW()
            WHERE owner_user_id = $1 RETURNING revision::text AS revision`,
          [f.ownerId]
        );
        await tx.query(
          `UPDATE code_attention_group_cache_meta
              SET dirty = TRUE, source_revision = $2::bigint WHERE owner_user_id = $1`,
          [f.ownerId, bumped!.revision]
        );
        return bumped!.revision;
      });
      await blocker.query('ROLLBACK');
      blockerInTx = false;
      const prefRes = await preferencePromise;
      await observer.query('SELECT pg_stat_force_next_flush()');
      const [deadAfter] = (await observer.query<{ deadlocks: string }>(
        `SELECT deadlocks::text AS deadlocks FROM pg_stat_database WHERE datname = current_database()`
      )).rows;
      const deadlocksAfter = Number(deadAfter?.deadlocks ?? 0);

      recordEvidence('s25-r26-pg-preference-concurrent-new', evidenceCalibration({
        idA, newId, newRevision, blockerPid, beforeRevision,
        preferenceStatus: prefRes.statusCode,
        deadlocksBefore, deadlocksAfter, deadlockDelta: deadlocksAfter - deadlocksBefore,
        transport: 'real-loopback-HTTP', database: 'postgres',
      }));
      expect(prefRes.statusCode, prefRes.body).toBe(200);
      expect(deadlocksAfter - deadlocksBefore).toBe(0);
      const prefData = prefRes.json().data;
      const prefRevision = String(prefData.revision);
      expect(prefData.quiet).toBe(true);
      expect(BigInt(prefRevision)).toBeGreaterThan(BigInt(newRevision));
      const quietGet = await f.request('GET', `${attentionUrl}?view=recent&limit=100`, undefined, f.ownerToken, currentHeader);
      const quietCounts = await f.request('GET', `${attentionUrl}/counts`, undefined, f.ownerToken, currentHeader);
      expect(quietGet.statusCode, quietGet.body).toBe(200);
      expect(quietCounts.statusCode, quietCounts.body).toBe(200);
      expect(quietGet.json().data.recent).toEqual([]);

      const off = await f.request('PATCH', `${attentionUrl}/preferences`, { quiet: false }, f.ownerToken);
      expect(off.statusCode, off.body).toBe(200);
      const offRevision = String(off.json().data.revision);
      const visible = await f.request('GET', `${attentionUrl}?view=recent&limit=100`, undefined, f.ownerToken, currentHeader);
      const visibleCounts = await f.request('GET', `${attentionUrl}/counts`, undefined, f.ownerToken, currentHeader);
      expect(visible.statusCode, visible.body).toBe(200);
      expect(visibleCounts.statusCode, visibleCounts.body).toBe(200);
      const visibleData = visible.json().data;
      const visibleIds = visibleData.recent.flatMap(
        (group: { items: Array<{ id: string }> }) => group.items.map((item) => item.id)
      );
      const wsOff = await waitForFrame(ws.frames, (frame) =>
        frame.type === 'code.attention.changed' && frame.payload?.revision === offRevision, 5000);
      const [newRow] = (await observer.query<{
        settled_at: string | null; ignored_at: string | null;
      }>(
        `SELECT settled_at::text AS settled_at, ignored_at::text AS ignored_at
           FROM code_attention_events WHERE id = $1`, [newId]
      )).rows;
      recordEvidence('s25-r26-pg-preference-concurrent-new-deep', evidenceCalibration({
        newRevision, prefRevision, offRevision,
        prefQuiet: prefData.quiet,
        quietRevision: quietGet.json().data.revision,
        quietCounts: quietCounts.json().data.counts,
        offQuiet: off.json().data.quiet,
        visibleRevision: visibleData.revision,
        visibleIds,
        visibleCounts: visibleData.counts,
        visibleCountsEndpoint: visibleCounts.json().data.counts,
        wsOffRevision: wsOff.payload?.revision,
        newEventRow: newRow ?? null,
        transport: 'real-loopback-HTTP', database: 'postgres',
      }));
      expect(off.json().data.quiet).toBe(false);
      expect(visibleData.revision).toBe(offRevision);
      expect(BigInt(offRevision)).toBeGreaterThan(BigInt(prefRevision));
      expect(visibleIds).toContain(newId);
      expect(visibleIds).toEqual(expect.arrayContaining([idA, newId]));
      expect(visibleData.counts).toEqual(visibleCounts.json().data.counts);
      expect(visibleCounts.json().data.revision).toBe(offRevision);
      expect(wsOff.payload?.revision).toBe(offRevision);
      expect(newRow?.settled_at).toBeNull();
      expect(newRow?.ignored_at).toBeNull();
    } finally {
      if (blockerInTx) await blocker.query('ROLLBACK').catch(() => {});
      await Promise.all([blocker.end().catch(() => {}), observer.end().catch(() => {})]);
    }
  });
}, 120_000);

it.runIf(usesPostgres)('S25R26 M2-ENG-42 preference failure rolls back locks/writes and retry settles once', async () => {
  await withCompatFixture(async (f) => {
    const session = await f.seedSession();
    const idA = randomUUID();
    const idC = randomUUID();
    await f.db.query(
      `INSERT INTO code_attention_events
         (id, owner_user_id, code_session_id, kind, source_key, occurred_at)
       VALUES ($1, $2, $3, 'failed', 'r26-rb-valid', NOW() - INTERVAL '30 seconds')`,
      [idA, f.ownerId, session.sessionId]
    );
    const baseline = await f.request('GET', `${attentionUrl}?limit=100`, undefined, f.ownerToken, currentHeader);
    expect(baseline.statusCode, baseline.body).toBe(200);
    const beforeRevision = String(baseline.json().data.revision);
    await f.db.query(
      `INSERT INTO code_attention_events
         (id, owner_user_id, code_session_id, kind, source_key, occurred_at)
       VALUES ($1, $2, $3, 'failed', 'r26-rb-expired', NOW() - INTERVAL '200 hours')`,
      [idC, f.ownerId, session.sessionId]
    );
    let injected = false;
    const originalWithTransaction = f.db.withTransaction.bind(f.db);
    const spy = vi.spyOn(f.db, 'withTransaction').mockImplementation((async <T>(
      fn: (tx: any) => Promise<T>
    ): Promise<T> => originalWithTransaction(async (tx: any) => fn({
      ...tx,
      query: async (sqlText: string, params?: unknown[]) => {
        if (!injected && sqlText.includes('SET eligibility_changed_revision')) {
          injected = true;
          throw new Error('simulated preference transaction failure');
        }
        return tx.query(sqlText, params);
      },
    }))) as typeof f.db.withTransaction);
    let failedRes: InjectResponse;
    try {
      failedRes = await f.request('PATCH', `${attentionUrl}/preferences`, { quiet: true }, f.ownerToken);
    } finally {
      spy.mockRestore();
    }

    expect(failedRes.statusCode, failedRes.body).toBe(500);
    expect(injected).toBe(true);
    const [afterFailOwner] = (await f.db.query<{ revision: string; quiet: boolean }>(
      `SELECT revision::text AS revision, quiet FROM code_attention_owner_state WHERE owner_user_id = $1`,
      [f.ownerId]
    ));
    const afterFailEvents = await f.db.query<{
      id: string; settled_at: string | null; eligibility_changed_revision: string | null;
    }>(
      `SELECT id::text AS id, settled_at::text AS settled_at,
              eligibility_changed_revision::text AS eligibility_changed_revision
         FROM code_attention_events WHERE id = ANY($1::uuid[]) ORDER BY id`, [[idA, idC]]
    );
    const failById = new Map(afterFailEvents.map((row) => [row.id, row]));
    expect(afterFailOwner?.quiet).toBe(false);
    expect(afterFailOwner?.revision).toBe(beforeRevision);
    expect(failById.get(idC)?.settled_at).toBeNull();
    expect(failById.get(idA)?.eligibility_changed_revision).toBeNull();
    const retry = await f.request('PATCH', `${attentionUrl}/preferences`, { quiet: true }, f.ownerToken);
    expect(retry.statusCode, retry.body).toBe(200);
    const retryRevision = String(retry.json().data.revision);
    expect(retry.json().data.quiet).toBe(true);
    expect(BigInt(retryRevision)).toBeGreaterThan(BigInt(beforeRevision));
    const afterRetryEvents = await f.db.query<{
      id: string; settled_at: string | null; settled_reason: string | null;
      eligibility_changed_revision: string | null;
    }>(
      `SELECT id::text AS id, settled_at::text AS settled_at, settled_reason,
              eligibility_changed_revision::text AS eligibility_changed_revision
         FROM code_attention_events WHERE id = ANY($1::uuid[]) ORDER BY id`, [[idA, idC]]
    );
    const retryById = new Map(afterRetryEvents.map((row) => [row.id, row]));
    recordEvidence('s25-r26-pg-preference-failure-rollback-retry', evidenceCalibration({
      beforeRevision, retryRevision,
      failedStatus: failedRes.statusCode,
      afterFailOwner: afterFailOwner ?? null,
      afterFailC: failById.get(idC) ?? null,
      afterFailA: failById.get(idA) ?? null,
      retryRevisionValue: retryRevision,
      afterRetryA: retryById.get(idA) ?? null,
      afterRetryC: retryById.get(idC) ?? null,
      transport: 'real-loopback-HTTP', database: 'postgres',
    }));
    expect(retryById.get(idC)?.settled_reason).toBe('expired');
    expect(retryById.get(idC)?.settled_at).toBeTruthy();
    expect(retryById.get(idA)?.eligibility_changed_revision).toBe(retryRevision);
  });
}, 120_000);
