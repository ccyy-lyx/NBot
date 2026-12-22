/**
 * M1/S1 桌面端内置 Worker 设备配对集成测试（apps/server）
 * 覆盖真实落库链路：0058 迁移与约束、首次登记与 Ed25519 挑战、一次性凭证（DB 仅存摘要）、
 * 首次挑战丢回执后的同键找回、签发/取消共用申请锁、取消唯一后继、recoverPending/repair 换发、
 * 家人/网页/手机/异账户/同账号他机拒绝与零副作用。
 * 驱动：始终实跑 PGlite；设置 NBOT_DISPATCH_TEST_POSTGRES_URL 时同套用例与真实行锁屏障在 PG16.13 实跑。
 */
import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign as signEd25519,
  type KeyObject,
} from 'node:crypto';
import { copyFile, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import {
  buildWorkerDeviceSigningMessage,
  decodeWorkerDeviceSigningBytes,
  encodeWorkerDeviceSigningBytes,
  WORKER_DEVICE_CHALLENGE_TTL_SECONDS,
  WORKER_DEVICE_ERROR_CODES,
  WORKER_DEVICE_HUB_SERVICE,
  WORKER_DEVICE_PROTOCOL_VERSION,
  WorkerDeviceCancelDecisionSchema,
  WorkerDeviceChallengeDecisionSchema,
  WorkerDeviceChallengeGrantSchema,
  WorkerDeviceIssueRespSchema,
  WorkerDeviceListRespSchema,
  WorkerDeviceSigningContextSchema,
  WorkerDeviceStatusSchema,
  type WorkerDeviceChallengeGrant,
  type WorkerDeviceSigningContext,
} from '../../../packages/shared/src/workerDevices.js';
import { createApp, type ServerBundle } from '../src/app.js';
import { createDbContext, type DbContext, type DbTx } from '../src/db/index.js';
import { dispatchDatabaseUrl } from './dispatchDatabase.js';

const DEVICES_URL = '/api/v1/code/worker-devices';
const hasPostgres = Boolean(process.env.NBOT_DISPATCH_TEST_POSTGRES_URL);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 仅在 NBOT_S1_EVIDENCE=1 时打印脱敏观测值（长度/状态码/计数/布尔判定），供本轮证据日志留档 */
function evidence(event: string, detail: Record<string, unknown>): void {
  if (process.env.NBOT_S1_EVIDENCE === '1') {
    console.log(`[S1-EVIDENCE] ${event} ${JSON.stringify(detail)}`);
  }
}

interface InjectResponse {
  statusCode: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
  json(): any;
}

interface DatabaseMode {
  label: string;
  postgres: boolean;
  createDatabaseUrl: () => Promise<string>;
}

const MODES: DatabaseMode[] = [
  {
    label: 'PGlite',
    postgres: false,
    createDatabaseUrl: async () => 'pglite://memory',
  },
  ...(hasPostgres
    ? [
        {
          label: 'PG16.13',
          postgres: true,
          createDatabaseUrl: () => dispatchDatabaseUrl(),
        },
      ]
    : []),
];

function headerValue(res: InjectResponse, name: string): string | undefined {
  const raw = res.headers[name.toLowerCase()] ?? res.headers[name];
  return Array.isArray(raw) ? raw[0] : raw;
}

function sha256Hex(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex');
}

function uniqueHostname(prefix = '书房'): string {
  return `${prefix}-${randomUUID().slice(0, 8)}`;
}

interface InstallKey {
  privateKey: KeyObject;
  raw: Buffer;
  base64url: string;
  fingerprintHex: string;
  fingerprintB64: string;
}

function createInstallKey(): InstallKey {
  const pair = generateKeyPairSync('ed25519');
  const spki = pair.publicKey.export({ format: 'der', type: 'spki' }) as Buffer;
  const raw = Buffer.from(spki.subarray(spki.length - 32));
  return {
    privateKey: pair.privateKey,
    raw,
    base64url: raw.toString('base64url'),
    fingerprintHex: sha256Hex(raw),
    fingerprintB64: createHash('sha256').update(raw).digest('base64url'),
  };
}

function signSigningBytes(key: InstallKey, signingBytes: string): string {
  return signEd25519(
    null,
    Buffer.from(signingBytes, 'base64url'),
    key.privateKey
  ).toString('base64url');
}

/** 核对 Hub 下发的 signingBytes 与共享契约固定编码完全一致，并返回解析后的签名上下文 */
function parseSigningContext(grant: {
  signingBytes: string;
}): WorkerDeviceSigningContext {
  const text = decodeWorkerDeviceSigningBytes(grant.signingBytes);
  const parsed = WorkerDeviceSigningContextSchema.parse(JSON.parse(text));
  expect(buildWorkerDeviceSigningMessage(parsed)).toBe(text);
  expect(encodeWorkerDeviceSigningBytes(parsed)).toBe(grant.signingBytes);
  return parsed;
}

async function injectRequest(
  bundle: ServerBundle,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  url: string,
  payload?: unknown,
  token?: string
): Promise<InjectResponse> {
  const response = await bundle.app.inject({
    method,
    url,
    ...(payload === undefined ? {} : { payload: payload as object }),
    headers: token ? { authorization: `Bearer ${token}` } : undefined,
  });
  return response as unknown as InjectResponse;
}

function uniqueUsername(prefix: string): string {
  return `${prefix}_${randomUUID().replaceAll('-', '').slice(0, 8)}`;
}

async function startBundle(databaseUrl: string, jwtSecret: string): Promise<{
  bundle: ServerBundle;
  home: string;
}> {
  const home = await mkdtemp(path.join(tmpdir(), 'nbot-worker-device-home-'));
  vi.stubEnv('NBOT_HOME', home);
  const bundle = await createApp({
    databaseUrl,
    jwtSecret,
    workerToken: randomBytes(16).toString('hex'),
    masterKey: randomBytes(16).toString('hex'),
    logger: false,
    enableBackupScheduler: false,
  });
  return { bundle, home };
}

interface OwnerFixture {
  bundle: ServerBundle;
  home: string;
  databaseUrl: string;
  ownerId: string;
  ownerUsername: string;
  ownerPassword: string;
  ownerToken: string;
  webToken: string;
  desktopToken: string;
  desktopSid: string;
  androidToken: string;
  familyId: string;
  familyToken: string;
  dataEpoch: string;
  request(
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    url: string,
    payload?: unknown,
    token?: string
  ): Promise<InjectResponse>;
  loginOwner(
    deviceType: 'web' | 'desktop' | 'android',
    label?: string
  ): Promise<{ token: string; sid: string }>;
  cleanup(): Promise<void>;
}

async function createOwnerFixture(databaseUrl: string): Promise<OwnerFixture> {
  const jwtSecret = randomBytes(32).toString('hex');
  const { bundle, home } = await startBundle(databaseUrl, jwtSecret);
  const request: OwnerFixture['request'] = (method, url, payload, token) =>
    injectRequest(bundle, method, url, payload, token);
  try {
    const ownerUsername = uniqueUsername('device_owner');
    const ownerPassword = `Test-Owner-${randomUUID()}`;
    const setup = await request('POST', '/api/v1/auth/setup-owner', {
      username: ownerUsername,
      displayName: '主人',
      password: ownerPassword,
      deviceType: 'web',
    });
    expect(setup.statusCode).toBe(201);
    const setupData = setup.json().data;
    const ownerId = setupData.user.id as string;
    const ownerToken = setupData.accessToken as string;

    const loginOwner: OwnerFixture['loginOwner'] = async (deviceType, label = '设备') => {
      const login = await request('POST', '/api/v1/auth/login', {
        username: ownerUsername,
        password: ownerPassword,
        deviceType,
        deviceLabel: label,
      });
      expect(login.statusCode).toBe(200);
      const token = login.json().data.accessToken as string;
      const me = await request('GET', '/api/v1/auth/me', undefined, token);
      expect(me.statusCode).toBe(200);
      expect(me.json().data.deviceType).toBe(deviceType);
      return { token, sid: me.json().data.sid as string };
    };

    const desktop = await loginOwner('desktop', '书房桌面');
    const web = await loginOwner('web', '浏览器');
    const android = await loginOwner('android', '手机');
    const ownerMe = await request('GET', '/api/v1/auth/me', undefined, ownerToken);
    expect(ownerMe.statusCode).toBe(200);
    expect(ownerMe.json().data.deviceType).toBe('web');
    const dataEpoch = ownerMe.json().data.dataEpoch as string;
    expect(dataEpoch).toMatch(UUID_RE);

    const invite = await request(
      'POST',
      '/api/v1/family/invites',
      { maxUses: 2 },
      ownerToken
    );
    expect(invite.statusCode).toBe(201);
    const join = await request('POST', '/api/v1/auth/join-invite', {
      inviteCode: invite.json().data.code,
      username: uniqueUsername('device_family'),
      displayName: '家人',
      password: `Test-Family-${randomUUID()}`,
      deviceType: 'web',
    });
    expect(join.statusCode).toBe(201);
    const familyToken = join.json().data.accessToken as string;
    const familyId = join.json().data.user.id as string;

    let cleaned = false;
    return {
      bundle,
      home,
      databaseUrl,
      ownerId,
      ownerUsername,
      ownerPassword,
      ownerToken,
      webToken: web.token,
      desktopToken: desktop.token,
      desktopSid: desktop.sid,
      androidToken: android.token,
      familyId,
      familyToken,
      dataEpoch,
      request,
      loginOwner,
      async cleanup() {
        if (cleaned) return;
        cleaned = true;
        await bundle.close();
        vi.unstubAllEnvs();
        await rm(home, { recursive: true, force: true });
      },
    };
  } catch (error) {
    await bundle.close();
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
    throw error;
  }
}

async function startInitialChallenge(
  fx: OwnerFixture,
  key: InstallKey,
  options: {
    token?: string;
    clientRequestId?: string;
    attemptId?: string;
    hostname?: string;
    previousClientRequestId?: string;
  } = {}
): Promise<{
  res: InjectResponse;
  input: {
    purpose: 'initial';
    clientRequestId: string;
    attemptId: string;
    installationPublicKey: string;
    hostname: string;
    previousClientRequestId?: string;
  };
}> {
  const input: {
    purpose: 'initial';
    clientRequestId: string;
    attemptId: string;
    installationPublicKey: string;
    hostname: string;
    previousClientRequestId?: string;
  } = {
    purpose: 'initial',
    clientRequestId: options.clientRequestId ?? randomUUID(),
    attemptId: options.attemptId ?? randomUUID(),
    installationPublicKey: key.base64url,
    hostname: options.hostname ?? uniqueHostname(),
    ...(options.previousClientRequestId
      ? { previousClientRequestId: options.previousClientRequestId }
      : {}),
  };
  const res = await fx.request(
    'POST',
    `${DEVICES_URL}/challenges`,
    input,
    options.token ?? fx.desktopToken
  );
  return { res, input };
}

function expectGrant(res: InjectResponse): WorkerDeviceChallengeGrant {
  expect(res.statusCode).toBe(200);
  expect(res.json().ok).toBe(true);
  return WorkerDeviceChallengeGrantSchema.parse(res.json().data);
}

function buildInitialIssueBody(
  grant: WorkerDeviceChallengeGrant,
  key: InstallKey,
  hostname: string,
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    expectedRevision: 0,
    attemptId: grant.attemptId,
    intent: 'initial',
    hostname,
    installationProof: {
      challengeId: grant.challengeId,
      signature: signSigningBytes(key, grant.signingBytes),
    },
    ...overrides,
  };
}

function issueRequest(
  fx: OwnerFixture,
  installId: string,
  body: Record<string, unknown>,
  token = fx.desktopToken
): Promise<InjectResponse> {
  return fx.request(
    'POST',
    `${DEVICES_URL}/${installId}/issue`,
    body,
    token
  );
}

async function cancelRequest(
  fx: OwnerFixture,
  body: Record<string, unknown>,
  token = fx.desktopToken
): Promise<InjectResponse> {
  return fx.request('POST', `${DEVICES_URL}/challenges/cancel`, body, token);
}

interface BindingRow extends Record<string, unknown> {
  install_id: string;
  owner_id: string;
  node_id: string | null;
  bound_at: Date | string | null;
  pub_hex: string;
  hostname: string;
  revision: number;
  phase: string;
  hash_hex: string | null;
  attempt_id: string;
  changed_at: Date | string;
}

async function selectBindings(
  db: DbContext | DbTx,
  installId: string
): Promise<BindingRow[]> {
  return db.query<BindingRow>(
    `SELECT b.install_id::text AS install_id, b.owner_id::text AS owner_id,
            b.node_id::text AS node_id, b.bound_at,
            encode(b.installation_public_key, 'hex') AS pub_hex, b.hostname,
            b.revision, b.phase, encode(b.credential_hash, 'hex') AS hash_hex,
            b.attempt_id::text AS attempt_id, b.changed_at
       FROM worker_device_bindings b
      WHERE b.install_id = $1::uuid`,
    [installId]
  );
}

interface RequestDbRow extends Record<string, unknown> {
  install_id: string;
  owner_id: string;
  client_request_id: string;
  pub_hex: string;
  fp_hex: string;
  attempt_id: string;
  data_epoch: string;
  status: string;
  previous_install_id: string | null;
  decided_at: Date | string | null;
}

async function selectRequests(
  db: DbContext | DbTx,
  where: { installId?: string; clientRequestId?: string }
): Promise<RequestDbRow[]> {
  if (where.installId) {
    return db.query<RequestDbRow>(
      `SELECT r.install_id::text AS install_id, r.owner_id::text AS owner_id,
              r.client_request_id::text AS client_request_id,
              encode(r.installation_public_key, 'hex') AS pub_hex,
              encode(r.public_key_fingerprint, 'hex') AS fp_hex,
              r.attempt_id::text AS attempt_id, r.data_epoch::text AS data_epoch,
              r.status, r.previous_install_id::text AS previous_install_id, r.decided_at
         FROM worker_device_pairing_requests r
        WHERE r.install_id = $1::uuid`,
      [where.installId]
    );
  }
  return db.query<RequestDbRow>(
    `SELECT r.install_id::text AS install_id, r.owner_id::text AS owner_id,
            r.client_request_id::text AS client_request_id,
            encode(r.installation_public_key, 'hex') AS pub_hex,
            encode(r.public_key_fingerprint, 'hex') AS fp_hex,
            r.attempt_id::text AS attempt_id, r.data_epoch::text AS data_epoch,
            r.status, r.previous_install_id::text AS previous_install_id, r.decided_at
       FROM worker_device_pairing_requests r
      WHERE r.client_request_id = $1::uuid`,
    [where.clientRequestId]
  );
}

interface ChallengeDbRow extends Record<string, unknown> {
  challenge_id: string;
  install_id: string;
  owner_id: string;
  sid: string;
  purpose: string;
  fp_hex: string;
  expected_revision: number;
  attempt_id: string;
  nonce_hex: string;
  signing_hex: string;
  expires_at: Date | string;
  consumed_at: Date | string | null;
  invalidated_at: Date | string | null;
  created_at: Date | string;
}

async function selectChallenges(
  db: DbContext | DbTx,
  where: { installId?: string; challengeId?: string }
): Promise<ChallengeDbRow[]> {
  const columnFilter = where.challengeId
    ? 'c.challenge_id = $1::uuid'
    : 'c.install_id = $1::uuid';
  const value = where.challengeId ?? where.installId;
  return db.query<ChallengeDbRow>(
    `SELECT c.challenge_id::text AS challenge_id, c.install_id::text AS install_id,
            c.owner_id::text AS owner_id, c.sid::text AS sid, c.purpose,
            encode(c.public_key_fingerprint, 'hex') AS fp_hex,
            c.expected_revision, c.attempt_id::text AS attempt_id,
            encode(c.nonce, 'hex') AS nonce_hex,
            encode(c.signing_bytes, 'hex') AS signing_hex,
            c.expires_at, c.consumed_at, c.invalidated_at, c.created_at
       FROM worker_device_challenges c
      WHERE ${columnFilter}
      ORDER BY c.created_at ASC, c.challenge_id ASC`,
    [value]
  );
}

async function tableCount(
  db: DbContext,
  table:
    | 'worker_device_bindings'
    | 'worker_device_pairing_requests'
    | 'worker_device_challenges'
    | 'worker_nodes'
    | 'code_sessions'
    | 'authorized_projects'
    | 'users'
): Promise<number> {
  const [row] = await db.query<{ cnt: string }>(
    `SELECT COUNT(*)::text AS cnt FROM ${table}`
  );
  return Number(row?.cnt ?? 0);
}

async function snapshotCounts(db: DbContext): Promise<{
  bindings: number;
  requests: number;
  challenges: number;
}> {
  return {
    bindings: await tableCount(db, 'worker_device_bindings'),
    requests: await tableCount(db, 'worker_device_pairing_requests'),
    challenges: await tableCount(db, 'worker_device_challenges'),
  };
}

async function expectDbErrorCode(
  fn: () => Promise<unknown>,
  expectedCode: string
): Promise<void> {
  let caught: unknown = null;
  try {
    await fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).not.toBeNull();
  expect(String((caught as { code?: unknown }).code)).toBe(expectedCode);
}

/**
 * 测试专用：事务提交成功后再抛错，模拟“首挑战申请已落库但应答在返回路上丢失”。
 */
function dropResponseAfterCommit(db: DbContext): () => void {
  const original = db.withTransaction.bind(db);
  let armed = true;
  const wrapped = async <T>(fn: (tx: DbTx) => Promise<T>): Promise<T> => {
    let insertedRequest = false;
    const result = await original(async (tx) =>
      fn({
        query: async <R extends Record<string, unknown>>(
          sqlText: string,
          params?: unknown[]
        ): Promise<R[]> => {
          const rows = await tx.query<R>(sqlText, params);
          if (sqlText.includes('INSERT INTO worker_device_pairing_requests')) {
            insertedRequest = true;
          }
          return rows;
        },
        exec: (sqlText: string) => tx.exec(sqlText),
        ...(tx.copyFromStdin
          ? { copyFromStdin: (s: string, d: string) => tx.copyFromStdin!(s, d) }
          : {}),
      })
    );
    if (armed && insertedRequest) {
      armed = false;
      throw new Error('SIMULATED_RESPONSE_DROP_AFTER_COMMIT');
    }
    return result;
  };
  db.withTransaction = wrapped as DbContext['withTransaction'];
  return () => {
    db.withTransaction = original;
  };
}

/**
 * 测试专用真实 PG 行锁屏障：匹配到目标 SQL 后暂停事务（不超过 pauseLimit 次），
 * 用于证明两个请求确实在数据库行锁上重叠，而不是串行跑完。
 */
function armTransactionBarrier(
  db: DbContext,
  matcher: (sqlText: string) => boolean,
  pauseLimit = 1
): { reached: Promise<void>; release: () => void; restore: () => void } {
  const original = db.withTransaction.bind(db);
  let matched = 0;
  let released = false;
  const waiting: Array<() => void> = [];
  let reachedResolve: (() => void) | null = null;
  const reached = new Promise<void>((resolve) => {
    reachedResolve = resolve;
  });
  const wrapped = async <T>(fn: (tx: DbTx) => Promise<T>): Promise<T> =>
    original(async (tx) =>
      fn({
        query: async <R extends Record<string, unknown>>(
          sqlText: string,
          params?: unknown[]
        ): Promise<R[]> => {
          const rows = await tx.query<R>(sqlText, params);
          if (matcher(sqlText)) {
            matched += 1;
            if (matched <= pauseLimit) {
              if (matched >= pauseLimit) reachedResolve?.();
              if (!released) {
                await new Promise<void>((resolve) => {
                  waiting.push(resolve);
                });
              }
            }
          }
          return rows;
        },
        exec: (sqlText: string) => tx.exec(sqlText),
        ...(tx.copyFromStdin
          ? { copyFromStdin: (s: string, d: string) => tx.copyFromStdin!(s, d) }
          : {}),
      })
    );
  db.withTransaction = wrapped as DbContext['withTransaction'];
  return {
    reached,
    release: () => {
      released = true;
      for (const resolve of waiting.splice(0)) resolve();
    },
    restore: () => {
      db.withTransaction = original;
    },
  };
}

/** 轮询 pg_stat_activity 等待真实行锁阻塞出现；返回观察到的等待会话数 */
async function observePgLockWaiter(
  databaseUrl: string,
  timeoutMs = 8000
): Promise<number> {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    const deadline = Date.now() + timeoutMs;
    let last = 0;
    while (Date.now() < deadline) {
      const res = await client.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt
           FROM pg_stat_activity
          WHERE datname = current_database()
            AND wait_event_type = 'Lock'
            AND pid <> pg_backend_pid()`
      );
      last = Number(res.rows[0]?.cnt ?? 0);
      if (last > 0) return last;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return last;
  } finally {
    await client.end();
  }
}

async function isStillPending(
  promise: Promise<unknown>,
  waitMs = 150
): Promise<boolean> {
  let settled = false;
  void promise.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    }
  );
  await new Promise((resolve) => setTimeout(resolve, waitMs));
  return !settled;
}

async function createPersistentDatabase(
  mode: DatabaseMode
): Promise<{ databaseUrl: string; cleanup: () => Promise<void> }> {
  if (mode.postgres) {
    return { databaseUrl: await dispatchDatabaseUrl(), cleanup: async () => {} };
  }
  const dir = await mkdtemp(path.join(tmpdir(), 'nbot-worker-device-pglite-'));
  return {
    databaseUrl: `pglite://${dir}`,
    cleanup: async () => {
      await rm(dir, { recursive: true, force: true });
    },
  };
}

for (const mode of MODES) {
  describe(`M1/S1 Worker 设备配对（${mode.label}）`, () => {
    it(
      '0058 迁移：0057→0058 单步升级、旧 CLI 数据保留且重复迁移无变化',
      async () => {
        const fullDir = path.resolve('apps/server/drizzle');
        const partialDir = await mkdtemp(
          path.join(tmpdir(), 'nbot-worker-device-migrations-')
        );
        const db = await createDbContext({
          databaseUrl: await mode.createDatabaseUrl(),
        });
        try {
          for (const file of (await readdir(fullDir)).filter(
            (entry) => entry.endsWith('.sql') && entry < '0058'
          )) {
            await copyFile(
              path.join(fullDir, file),
              path.join(partialDir, file)
            );
          }
          const before = await db.runMigrations(partialDir);
          expect(before.at(-1)).toBe('0057_code_attention_compat.sql');
          expect(before).not.toContain('0058_worker_device_bindings.sql');

          // 旧库已有 CLI 节点、项目与会话：升级 0058 后必须原样保留
          const [owner] = await db.query<{ id: string }>(
            `INSERT INTO users (username, display_name, role, status)
             VALUES ('legacy_owner', '旧主人', 'owner', 'active')
             RETURNING id::text AS id`
          );
          const [node] = await db.query<{ id: string }>(
            `INSERT INTO worker_nodes (node_key, install_id, hostname, platform)
             VALUES ('legacy-node', 'cli-install-legacy', 'CLI-PC', 'win32')
             RETURNING id::text AS id`
          );
          const [project] = await db.query<{ id: string }>(
            `INSERT INTO authorized_projects (worker_node_id, name, abs_path)
             VALUES ($1::uuid, 'legacy-project', 'C:/legacy/project')
             RETURNING id::text AS id`,
            [node!.id]
          );
          const [session] = await db.query<{ id: string }>(
            `INSERT INTO code_sessions (project_id, agent_id, title)
             VALUES ($1::uuid, 'codex', 'legacy')
             RETURNING id::text AS id`,
            [project!.id]
          );

          const applied = await db.runMigrations(fullDir);
          expect(applied).toEqual(['0058_worker_device_bindings.sql']);
          expect(await db.runMigrations(fullDir)).toEqual([]);

          const legacyNodes = await db.query<{
            install_id: string;
            hostname: string;
          }>(
            `SELECT install_id, hostname FROM worker_nodes WHERE id = $1::uuid`,
            [node!.id]
          );
          expect(legacyNodes).toEqual([
            { install_id: 'cli-install-legacy', hostname: 'CLI-PC' },
          ]);
          expect(
            await db.query(
              `SELECT id::text AS id FROM authorized_projects WHERE id = $1::uuid`,
              [project!.id]
            )
          ).toHaveLength(1);
          expect(
            await db.query(
              `SELECT id::text AS id FROM code_sessions WHERE id = $1::uuid`,
              [session!.id]
            )
          ).toHaveLength(1);
          expect(
            await db.query(
              `SELECT id::text AS id FROM users WHERE id = $1::uuid`,
              [owner!.id]
            )
          ).toHaveLength(1);
          expect(await tableCount(db, 'worker_device_bindings')).toBe(0);

          const tables = await db.query<{ table_name: string }>(
            `SELECT table_name
               FROM information_schema.tables
              WHERE table_schema = current_schema()
                AND table_name = ANY($1::text[])
              ORDER BY table_name`,
            [
              [
                'worker_device_bindings',
                'worker_device_pairing_requests',
                'worker_device_challenges',
              ],
            ]
          );
          expect(tables.map((row) => row.table_name)).toEqual([
            'worker_device_bindings',
            'worker_device_challenges',
            'worker_device_pairing_requests',
          ]);
          const ledger = await db.query<{ filename: string }>(
            `SELECT filename FROM _nbot_migrations WHERE filename = $1`,
            ['0058_worker_device_bindings.sql']
          );
          expect(ledger).toHaveLength(1);
          // 直接重复执行 0058 正文也必须幂等（含触发器重建与 IF NOT EXISTS）
          const sqlText = await readFile(
            path.join(fullDir, '0058_worker_device_bindings.sql'),
            'utf8'
          );
          await db.exec(sqlText);
          expect(await tableCount(db, 'worker_device_bindings')).toBe(0);
          expect(
            await db.query(
              `SELECT id::text AS id FROM worker_nodes WHERE id = $1::uuid`,
              [node!.id]
            )
          ).toHaveLength(1);
        } finally {
          await db.close();
          await rm(partialDir, { recursive: true, force: true });
        }
      },
      180_000
    );

    it(
      '0058 约束与触发器：唯一性、阶段摘要约束、节点删除撤销保留 bound_at、用户删除级联',
      async () => {
        const db = await createDbContext({
          databaseUrl: await mode.createDatabaseUrl(),
        });
        try {
          await db.runMigrations();
          const [owner] = await db.query<{ id: string }>(
            `INSERT INTO users (username, display_name, role, status)
             VALUES ('constraint_owner', '约束主人', 'owner', 'active')
             RETURNING id::text AS id`
          );
          const [viewer] = await db.query<{ id: string }>(
            `INSERT INTO users (username, display_name, role, status)
             VALUES ('constraint_family', '约束家人', 'family', 'active')
             RETURNING id::text AS id`
          );
          const [node] = await db.query<{ id: string }>(
            `INSERT INTO worker_nodes (node_key, hostname, platform)
             VALUES ('constraint-node', 'Node-A', 'win32')
             RETURNING id::text AS id`
          );
          const insertBinding = (options: {
            installId?: string;
            ownerId?: string;
            nodeId?: string | null;
            boundAt?: string | null;
            pubkey?: Buffer;
            hostname?: string;
            revision?: number;
            phase?: string;
            hash?: Buffer | null;
            attemptId?: string;
          }) =>
            db.query(
              `INSERT INTO worker_device_bindings
                 (install_id, owner_id, node_id, bound_at, installation_public_key,
                  hostname, revision, phase, credential_hash, attempt_id)
               VALUES ($1::uuid, $2::uuid, $3::uuid, $4, decode($5, 'hex'), $6, $7, $8,
                       CASE WHEN $9::text IS NULL THEN NULL ELSE decode($9::text, 'hex') END,
                       $10::uuid)`,
              [
                options.installId ?? randomUUID(),
                options.ownerId ?? owner!.id,
                options.nodeId ?? null,
                options.boundAt ?? null,
                (options.pubkey ?? randomBytes(32)).toString('hex'),
                options.hostname ?? '约束主机',
                options.revision ?? 1,
                options.phase ?? 'pending',
                options.hash === undefined
                  ? randomBytes(32).toString('hex')
                  : options.hash === null
                    ? null
                    : options.hash.toString('hex'),
                options.attemptId ?? randomUUID(),
              ]
            );

          const pubA = randomBytes(32);
          const hashA = randomBytes(32);
          const installA = randomUUID();
          await insertBinding({
            installId: installA,
            pubkey: pubA,
            hash: hashA,
          });
          // 安装公钥全局唯一
          await expectDbErrorCode(
            () => insertBinding({ pubkey: pubA }),
            '23505'
          );
          // 非撤销态凭证摘要全局唯一
          await expectDbErrorCode(
            () => insertBinding({ hash: hashA }),
            '23505'
          );
          // 非撤销态必须有 32 字节摘要；撤销态必须为空
          await expectDbErrorCode(
            () => insertBinding({ hash: null }),
            '23514'
          );
          await expectDbErrorCode(
            () =>
              insertBinding({
                phase: 'revoked',
                hash: randomBytes(32),
              }),
            '23514'
          );
          await expectDbErrorCode(
            () => insertBinding({ hash: randomBytes(31) }),
            '23514'
          );
          await expectDbErrorCode(
            () => insertBinding({ revision: 0 }),
            '23514'
          );
          // 节点绑定必须同时写 bound_at
          await expectDbErrorCode(
            () => insertBinding({ nodeId: node!.id, boundAt: null }),
            '23514'
          );
          // 公钥必须 32 字节
          await expectDbErrorCode(
            () => insertBinding({ pubkey: randomBytes(31) }),
            '23514'
          );

          const activeId = randomUUID();
          const boundAt = new Date('2026-12-22T00:00:00.000Z');
          await insertBinding({
            installId: activeId,
            nodeId: node!.id,
            boundAt: boundAt.toISOString(),
            revision: 2,
            phase: 'active',
          });
          // node_id 独占
          await expectDbErrorCode(
            () =>
              insertBinding({
                nodeId: node!.id,
                boundAt: boundAt.toISOString(),
                phase: 'active',
              }),
            '23505'
          );

          // 节点删除：外键置空同一事务触发撤销、清摘要、升版，bound_at 永久保留
          await db.query(`DELETE FROM worker_nodes WHERE id = $1::uuid`, [
            node!.id,
          ]);
          const [revoked] = await selectBindings(db, activeId);
          expect(revoked).toMatchObject({
            node_id: null,
            phase: 'revoked',
            revision: 3,
            hash_hex: null,
          });
          expect(new Date(revoked!.bound_at as Date | string).toISOString()).toBe(
            boundAt.toISOString()
          );
          // 同 UUID 节点导回也不恢复引用（不会自动补绑）
          await db.query(
            `INSERT INTO worker_nodes (id, node_key, hostname, platform)
             VALUES ($1::uuid, 'reimported-node', 'Node-A', 'win32')`,
            [node!.id]
          );
          expect((await selectBindings(db, activeId))[0]!.node_id).toBeNull();

          // 申请：同键唯一、每指纹仅一笔当前申请、取消墓碑必须带决定时间
          const dataEpoch = (
            await db.query<{ data_epoch: string }>(
              `SELECT data_epoch::text AS data_epoch FROM backup_restore_data_epoch WHERE singleton`
            )
          )[0]!.data_epoch;
          const insertRequest = (options: {
            installId?: string;
            ownerId?: string;
            clientRequestId?: string;
            pubkey?: Buffer;
            attemptId?: string;
            status?: string;
            decidedAt?: string | null;
            previousInstallId?: string | null;
          }) => {
            const pub = options.pubkey ?? randomBytes(32);
            const fp = createHash('sha256').update(pub).digest();
            return db.query(
              `INSERT INTO worker_device_pairing_requests
                 (install_id, owner_id, client_request_id, installation_public_key,
                  public_key_fingerprint, attempt_id, data_epoch, status,
                  previous_install_id, decided_at)
               VALUES ($1::uuid, $2::uuid, $3::uuid, decode($4, 'hex'), decode($5, 'hex'),
                       $6::uuid, $7::uuid, $8, $9::uuid, $10)`,
              [
                options.installId ?? randomUUID(),
                options.ownerId ?? owner!.id,
                options.clientRequestId ?? randomUUID(),
                pub.toString('hex'),
                fp.toString('hex'),
                options.attemptId ?? randomUUID(),
                dataEpoch,
                options.status ?? 'pending',
                options.previousInstallId ?? null,
                options.decidedAt ?? null,
              ]
            );
          };
          const reqPub = randomBytes(32);
          const reqClientKey = randomUUID();
          await insertRequest({ pubkey: reqPub, clientRequestId: reqClientKey });
          await expectDbErrorCode(
            () => insertRequest({ clientRequestId: reqClientKey }),
            '23505'
          );
          await expectDbErrorCode(
            () => insertRequest({ pubkey: reqPub }),
            '23505'
          );
          await expectDbErrorCode(
            () => insertRequest({ status: 'cancelled', decidedAt: null }),
            '23514'
          );
          const cancelledId = randomUUID();
          await insertRequest({
            installId: cancelledId,
            status: 'cancelled',
            decidedAt: new Date().toISOString(),
          });
          await insertRequest({
            previousInstallId: cancelledId,
            status: 'pending',
          });
          await expectDbErrorCode(
            () => insertRequest({ previousInstallId: cancelledId }),
            '23505'
          );

          // 挑战：一次性列与时间窗/随机数长度约束
          const pendingReq = (
            await db.query<{ install_id: string }>(
              `SELECT install_id::text AS install_id FROM worker_device_pairing_requests WHERE status = 'pending' LIMIT 1`
            )
          )[0]!;
          const insertChallenge = (options: {
            installId?: string;
            purpose?: string;
            expectedRevision?: number;
            expiresOffset?: string;
            nonce?: Buffer;
          }) =>
            db.query(
              `INSERT INTO worker_device_challenges
                 (challenge_id, install_id, owner_id, sid, purpose, nonce,
                  public_key_fingerprint, expected_revision, attempt_id, context,
                  signing_bytes, expires_at, created_at)
               VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, decode($6, 'hex'),
                       decode($7, 'hex'), $8, $9::uuid, '{}'::jsonb, decode($10, 'hex'),
                       clock_timestamp() + $11::interval, clock_timestamp())`,
              [
                randomUUID(),
                options.installId ?? pendingReq.install_id,
                owner!.id,
                randomUUID(),
                options.purpose ?? 'initial',
                (options.nonce ?? randomBytes(32)).toString('hex'),
                randomBytes(32).toString('hex'),
                options.expectedRevision ?? 0,
                randomUUID(),
                randomBytes(16).toString('hex'),
                options.expiresOffset ?? '60 seconds',
              ]
            );
          await insertChallenge({});
          await expectDbErrorCode(
            () => insertChallenge({ expiresOffset: '-1 seconds' }),
            '23514'
          );
          await expectDbErrorCode(
            () => insertChallenge({ nonce: randomBytes(31) }),
            '23514'
          );
          await expectDbErrorCode(
            () => insertChallenge({ purpose: 'ticket' }),
            '23514'
          );

          // 用户删除级联清除绑定、申请与挑战
          await db.query(`DELETE FROM users WHERE id = $1::uuid`, [owner!.id]);
          expect(await tableCount(db, 'worker_device_bindings')).toBe(0);
          expect(await tableCount(db, 'worker_device_pairing_requests')).toBe(0);
          expect(await tableCount(db, 'worker_device_challenges')).toBe(0);
          expect(
            await db.query(
              `SELECT id::text AS id FROM users WHERE id = $1::uuid`,
              [viewer!.id]
            )
          ).toHaveLength(1);
        } finally {
          await db.close();
        }
      },
      180_000
    );

    it(
      '首次配对完整链路：固定签名原文、Ed25519 验签、凭证只返回一次、库中仅存 32 字节摘要、同键找回与重复签发不重发秘密',
      async () => {
        const fx = await createOwnerFixture(await mode.createDatabaseUrl());
        try {
          const listBefore = await fx.request(
            'GET',
            DEVICES_URL,
            undefined,
            fx.ownerToken
          );
          expect(listBefore.statusCode).toBe(200);
          expect(
            WorkerDeviceListRespSchema.parse(listBefore.json().data)
          ).toEqual({ items: [] });

          const key = createInstallKey();
          const hostname = uniqueHostname('书房');
          const a = await startInitialChallenge(fx, key, { hostname });
          const grant = expectGrant(a.res);
          expect(grant.clientRequestId).toBe(a.input.clientRequestId);
          expect(grant.attemptId).toBe(a.input.attemptId);
          expect(grant.installId).toMatch(UUID_RE);
          expect(headerValue(a.res, 'cache-control')).toContain('no-store');

          const ttlMs = Date.parse(grant.expiresAt) - Date.now();
          expect(ttlMs).toBeGreaterThan(
            (WORKER_DEVICE_CHALLENGE_TTL_SECONDS - 10) * 1000
          );
          expect(ttlMs).toBeLessThan(
            (WORKER_DEVICE_CHALLENGE_TTL_SECONDS + 10) * 1000
          );

          const requests = await selectRequests(fx.bundle.dbContext, {
            installId: grant.installId,
          });
          expect(requests).toHaveLength(1);
          expect(requests[0]).toMatchObject({
            owner_id: fx.ownerId,
            client_request_id: a.input.clientRequestId,
            status: 'pending',
            attempt_id: a.input.attemptId,
            data_epoch: fx.dataEpoch,
            fp_hex: key.fingerprintHex,
            pub_hex: key.raw.toString('hex'),
          });
          const challenges = await selectChallenges(fx.bundle.dbContext, {
            installId: grant.installId,
          });
          expect(challenges).toHaveLength(1);
          expect(challenges[0]).toMatchObject({
            challenge_id: grant.challengeId,
            purpose: 'initial',
            expected_revision: 0,
            attempt_id: a.input.attemptId,
            sid: fx.desktopSid,
            fp_hex: key.fingerprintHex,
            consumed_at: null,
            invalidated_at: null,
          });
          const dbTtlSeconds =
            (new Date(challenges[0]!.expires_at as Date | string).getTime() -
              new Date(challenges[0]!.created_at as Date | string).getTime()) /
            1000;
          expect(dbTtlSeconds).toBeGreaterThan(
            WORKER_DEVICE_CHALLENGE_TTL_SECONDS - 5
          );
          expect(dbTtlSeconds).toBeLessThan(
            WORKER_DEVICE_CHALLENGE_TTL_SECONDS + 5
          );

          const context = parseSigningContext(grant);
          expect(context).toEqual({
            version: WORKER_DEVICE_PROTOCOL_VERSION,
            purpose: 'initial',
            nonce: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
            service: WORKER_DEVICE_HUB_SERVICE,
            dataEpoch: fx.dataEpoch,
            ownerId: fx.ownerId,
            sid: fx.desktopSid,
            installId: grant.installId,
            publicKeyFingerprint: key.fingerprintB64,
            expectedRevision: 0,
            attemptId: a.input.attemptId,
            params: {
              kind: 'initial',
              clientRequestId: a.input.clientRequestId,
              previousClientRequestId: null,
              hostname,
            },
          });
          expect(Buffer.from(context.nonce, 'base64url')).toHaveLength(32);

          // 签发前没有绑定记录：按未登记返回 404
          expect(
            (
              await fx.request(
                'GET',
                `${DEVICES_URL}/${grant.installId}`,
                undefined,
                fx.ownerToken
              )
            ).statusCode
          ).toBe(404);

          // 同键重试：仍待签发时返回原有效挑战，不新建申请/挑战
          const retry = await startInitialChallenge(fx, key, {
            hostname,
            clientRequestId: a.input.clientRequestId,
            attemptId: a.input.attemptId,
          });
          expect(expectGrant(retry.res)).toEqual(grant);
          expect(
            await tableCount(fx.bundle.dbContext, 'worker_device_pairing_requests')
          ).toBe(1);
          expect(
            await tableCount(fx.bundle.dbContext, 'worker_device_challenges')
          ).toBe(1);

          // 正式签发：201 + no-store + 明文凭证仅回一次
          const issueBody = buildInitialIssueBody(grant, key, hostname);
          const issued = await issueRequest(fx, grant.installId, issueBody);
          expect(issued.statusCode).toBe(201);
          expect(headerValue(issued, 'cache-control')).toContain('no-store');
          const issueData = WorkerDeviceIssueRespSchema.parse(issued.json().data);
          expect(issueData.installId).toBe(grant.installId);
          expect(issueData.revision).toBe(1);
          expect(issueData.attemptId).toBe(grant.attemptId);
          expect(Buffer.from(issueData.credential, 'base64url')).toHaveLength(32);

          const expectedHashHex = sha256Hex(issueData.credential);
          expect(expectedHashHex).not.toBe(issueData.credential);
          const bindings = await selectBindings(
            fx.bundle.dbContext,
            grant.installId
          );
          expect(bindings).toHaveLength(1);
          expect(bindings[0]).toMatchObject({
            owner_id: fx.ownerId,
            node_id: null,
            bound_at: null,
            pub_hex: key.raw.toString('hex'),
            hostname,
            revision: 1,
            phase: 'pending',
            attempt_id: grant.attemptId,
            hash_hex: expectedHashHex,
          });
          expect(bindings[0]!.hash_hex).toHaveLength(64);
          const [requestAfter] = await selectRequests(fx.bundle.dbContext, {
            installId: grant.installId,
          });
          expect(requestAfter!.status).toBe('issued');
          expect(requestAfter!.decided_at).not.toBeNull();
          const [challengeAfter] = await selectChallenges(fx.bundle.dbContext, {
            challengeId: grant.challengeId,
          });
          expect(challengeAfter!.consumed_at).not.toBeNull();

          // 落库内容绝不含明文凭证
          const persisted = await fx.bundle.dbContext.query(
            `SELECT install_id::text || '|' || hostname || '|' || COALESCE(encode(credential_hash, 'hex'), '') AS text
               FROM worker_device_bindings
             UNION ALL
             SELECT install_id::text || '|' || status || '|' || attempt_id::text
               FROM worker_device_pairing_requests
             UNION ALL
             SELECT challenge_id::text || '|' || purpose || '|' || COALESCE(encode(signing_bytes, 'hex'), '')
               FROM worker_device_challenges`
          );
          expect(JSON.stringify(persisted)).not.toContain(issueData.credential);

          // 状态列表与详情：只给 DeviceStatus，不含凭证/摘要/attempt
          const detail = await fx.request(
            'GET',
            `${DEVICES_URL}/${grant.installId}`,
            undefined,
            fx.ownerToken
          );
          expect(detail.statusCode).toBe(200);
          const status = WorkerDeviceStatusSchema.parse(detail.json().data);
          expect(status).toEqual({
            installId: grant.installId,
            workerNodeId: null,
            hostname,
            phase: 'pending',
            revision: 1,
            online: false,
            connectionId: null,
            lastSeenAt: null,
          });
          expect(detail.body).not.toContain(issueData.credential);
          expect(detail.body).not.toContain(expectedHashHex);
          const list = await fx.request(
            'GET',
            DEVICES_URL,
            undefined,
            fx.webToken
          );
          expect(list.statusCode).toBe(200);
          expect(
            WorkerDeviceListRespSchema.parse(list.json().data).items
          ).toEqual([status]);
          expect(list.body).not.toContain(issueData.credential);

          // 已签发后同键重试：返回既有裁决（原号+版本/阶段），不返回秘密、不新增行
          const decisionRes = await startInitialChallenge(fx, key, {
            hostname,
            clientRequestId: a.input.clientRequestId,
            attemptId: a.input.attemptId,
          });
          expect(decisionRes.res.statusCode).toBe(200);
          const decision = WorkerDeviceChallengeDecisionSchema.parse(
            decisionRes.res.json().data
          );
          expect(decision).toEqual({
            status: 'issued',
            clientRequestId: a.input.clientRequestId,
            installId: grant.installId,
            attemptId: a.input.attemptId,
            revision: 1,
            phase: 'pending',
          });
          expect(decisionRes.res.body).not.toContain(issueData.credential);
          expect(
            await tableCount(fx.bundle.dbContext, 'worker_device_pairing_requests')
          ).toBe(1);
          expect(
            await tableCount(fx.bundle.dbContext, 'worker_device_challenges')
          ).toBe(1);

          // 同 attempt 重复签发：409 ALREADY_ISSUED 只回当前版本/阶段，绝不重发凭证
          const replay = await issueRequest(fx, grant.installId, issueBody);
          expect(replay.statusCode).toBe(409);
          expect(headerValue(replay, 'cache-control')).toContain('no-store');
          expect(replay.json()).toEqual({
            ok: false,
            error: {
              code: WORKER_DEVICE_ERROR_CODES.ALREADY_ISSUED,
              message: expect.any(String),
              userMessage: expect.any(String),
            },
            revision: 1,
            phase: 'pending',
          });
          expect(replay.body).not.toContain(issueData.credential);
          expect(
            await selectBindings(fx.bundle.dbContext, grant.installId)
          ).toEqual(bindings);

          // 已签发后换新 attempt 走 initial：冲突，零副作用
          const otherAttempt = await issueRequest(
            fx,
            grant.installId,
            buildInitialIssueBody(grant, key, hostname, {
              attemptId: randomUUID(),
            })
          );
          expect(otherAttempt.statusCode).toBe(409);
          expect(otherAttempt.body).not.toContain(issueData.credential);
          expect(
            await selectBindings(fx.bundle.dbContext, grant.installId)
          ).toEqual(bindings);

          // 同键不同原公钥指纹：拒绝且原申请不变
          const otherKey = createInstallKey();
          const conflict = await startInitialChallenge(fx, otherKey, {
            hostname,
            clientRequestId: a.input.clientRequestId,
            attemptId: a.input.attemptId,
          });
          expect(conflict.res.statusCode).toBe(409);
          expect(conflict.res.json().error.code).toBe(
            WORKER_DEVICE_ERROR_CODES.PAIRING_REQUEST_CONFLICT
          );
          expect(
            (await selectRequests(fx.bundle.dbContext, { installId: grant.installId }))[0]
          ).toMatchObject({
            client_request_id: a.input.clientRequestId,
            attempt_id: a.input.attemptId,
            pub_hex: key.raw.toString('hex'),
          });

          // 已登记公钥再用新请求键首次登记：拒绝且不静默领新号
          const duplicateKey = await startInitialChallenge(fx, key, {
            hostname,
          });
          expect(duplicateKey.res.statusCode).toBe(409);
          expect(duplicateKey.res.json().error.code).toBe(
            WORKER_DEVICE_ERROR_CODES.PAIRING_REQUEST_CONFLICT
          );
          expect(
            await tableCount(fx.bundle.dbContext, 'worker_device_pairing_requests')
          ).toBe(1);
          expect(
            await tableCount(fx.bundle.dbContext, 'worker_device_bindings')
          ).toBe(1);
          evidence('first-issue', {
            installId: grant.installId,
            revision: issueData.revision,
            credentialBytes: Buffer.from(issueData.credential, 'base64url').length,
            credentialHashBytes: expectedHashHex.length / 2,
            plaintextCredentialPersisted: false,
            replayStatus: replay.statusCode,
            replayCode: replay.json().error.code,
            replayContainedCredential: replay.body.includes(issueData.credential),
            requestRows: await tableCount(
              fx.bundle.dbContext,
              'worker_device_pairing_requests'
            ),
            challengeRows: await tableCount(
              fx.bundle.dbContext,
              'worker_device_challenges'
            ),
            bindingRows: await tableCount(
              fx.bundle.dbContext,
              'worker_device_bindings'
            ),
          });
        } finally {
          await fx.cleanup();
        }
      },
      120_000
    );

    it(
      '权限：未登录 401、家人与网页/手机 403、非本主人按 404 隐藏，全部零副作用',
      async () => {
        const fx = await createOwnerFixture(await mode.createDatabaseUrl());
        try {
          const countsBefore = await snapshotCounts(fx.bundle.dbContext);
          const key = createInstallKey();
          const validChallengeBody = {
            purpose: 'initial',
            clientRequestId: randomUUID(),
            attemptId: randomUUID(),
            installationPublicKey: key.base64url,
            hostname: uniqueHostname(),
          };
          const validIssueBody = {
            expectedRevision: 0,
            attemptId: randomUUID(),
            intent: 'initial',
            hostname: uniqueHostname(),
            installationProof: {
              challengeId: randomUUID(),
              signature: randomBytes(64).toString('base64url'),
            },
          };
          const validCancelBody = {
            clientRequestId: randomUUID(),
            installationPublicKey: key.base64url,
          };

          // 未登录：所有设备接口 401（先鉴权，即使目标不是 UUID 或请求体不合法）
          for (const [method, url, body] of [
            ['POST', `${DEVICES_URL}/challenges`, validChallengeBody],
            ['POST', `${DEVICES_URL}/challenges/cancel`, validCancelBody],
            ['POST', `${DEVICES_URL}/not-a-uuid/issue`, { invalid: true }],
            ['POST', `${DEVICES_URL}/${randomUUID()}/issue`, validIssueBody],
            ['GET', DEVICES_URL, undefined],
            ['GET', `${DEVICES_URL}/not-a-uuid`, undefined],
          ] as const) {
            const res = await fx.request(method, url, body);
            expect(res.statusCode).toBe(401);
          }

          // 家人：全部设备接口 403
          for (const [method, url, body] of [
            ['POST', `${DEVICES_URL}/challenges`, validChallengeBody],
            ['POST', `${DEVICES_URL}/challenges/cancel`, validCancelBody],
            ['POST', `${DEVICES_URL}/not-a-uuid/issue`, { invalid: true }],
            ['POST', `${DEVICES_URL}/${randomUUID()}/issue`, validIssueBody],
            ['GET', DEVICES_URL, undefined],
            ['GET', `${DEVICES_URL}/not-a-uuid`, undefined],
          ] as const) {
            const res = await fx.request(method, url, body, fx.familyToken);
            expect(res.statusCode).toBe(403);
          }

          // 主人网页 / 手机登录：可管理查询，但签发、取票、取消一律 403（先鉴权再解析目标）
          for (const token of [fx.webToken, fx.androidToken]) {
            expect(
              (await fx.request('GET', DEVICES_URL, undefined, token)).statusCode
            ).toBe(200);
            expect(
              (
                await fx.request(
                  'GET',
                  `${DEVICES_URL}/${randomUUID()}`,
                  undefined,
                  token
                )
              ).statusCode
            ).toBe(404);
            expect(
              (
                await fx.request(
                  'POST',
                  `${DEVICES_URL}/challenges`,
                  validChallengeBody,
                  token
                )
              ).statusCode
            ).toBe(403);
            expect(
              (
                await fx.request(
                  'POST',
                  `${DEVICES_URL}/challenges/cancel`,
                  validCancelBody,
                  token
                )
              ).statusCode
            ).toBe(403);
            expect(
              (
                await fx.request(
                  'POST',
                  `${DEVICES_URL}/not-a-uuid/issue`,
                  { invalid: true },
                  token
                )
              ).statusCode
            ).toBe(403);
            expect(
              (
                await fx.request(
                  'POST',
                  `${DEVICES_URL}/${randomUUID()}/issue`,
                  validIssueBody,
                  token
                )
              ).statusCode
            ).toBe(403);
          }

          // 客户端指定旧号走首次请求：严格 schema 拒绝 400，零副作用
          const withInstallId = await fx.request(
            'POST',
            `${DEVICES_URL}/challenges`,
            { ...validChallengeBody, installId: randomUUID() },
            fx.desktopToken
          );
          expect(withInstallId.statusCode).toBe(400);
          expect(withInstallId.json().error.code).toBe('VALIDATION_ERROR');

          // 其他主人（家人名下）的记录按 404 隐藏，不出现在本主人列表
          const foreignInstall = randomUUID();
          await fx.bundle.dbContext.query(
            `INSERT INTO worker_device_bindings
               (install_id, owner_id, node_id, bound_at, installation_public_key,
                hostname, revision, phase, credential_hash, attempt_id)
             VALUES ($1::uuid, $2::uuid, NULL, NULL, decode($3, 'hex'), '家人电脑', 1,
                     'pending', decode($4, 'hex'), $5::uuid)`,
            [
              foreignInstall,
              fx.familyId,
              randomBytes(32).toString('hex'),
              randomBytes(32).toString('hex'),
              randomUUID(),
            ]
          );
          expect(
            (
              await fx.request(
                'GET',
                `${DEVICES_URL}/${foreignInstall}`,
                undefined,
                fx.ownerToken
              )
            ).statusCode
          ).toBe(404);
          const ownerList = await fx.request(
            'GET',
            DEVICES_URL,
            undefined,
            fx.ownerToken
          );
          expect(
            WorkerDeviceListRespSchema.parse(ownerList.json().data).items
          ).toEqual([]);

          const countsAfter = await snapshotCounts(fx.bundle.dbContext);
          expect(countsAfter.requests).toBe(countsBefore.requests);
          expect(countsAfter.challenges).toBe(countsBefore.challenges);
          expect(countsAfter.bindings).toBe(countsBefore.bindings + 1);
          evidence('permission-denials', {
            unauthenticatedStatus: 401,
            familyStatus: 403,
            ownerWebWriteStatus: 403,
            ownerAndroidWriteStatus: 403,
            foreignOwnerRecordStatus: 404,
            clientSpecifiedInstallIdStatus: withInstallId.statusCode,
            pairingRequestRowsAdded:
              countsAfter.requests - countsBefore.requests,
            pairingChallengeRowsAdded:
              countsAfter.challenges - countsBefore.challenges,
            onlyForeignBindingAdded:
              countsAfter.bindings - countsBefore.bindings,
          });
        } finally {
          await fx.cleanup();
        }
      },
      120_000
    );

    it(
      '挑战与证明负例：他机私钥、篡改签名、换号、换 sid、过期均拒绝且不消费挑战、零副作用',
      async () => {
        const fx = await createOwnerFixture(await mode.createDatabaseUrl());
        try {
          const keyA = createInstallKey();
          const keyB = createInstallKey();
          const hostname = uniqueHostname('书房');
          const a = await startInitialChallenge(fx, keyA, { hostname });
          const grantA = expectGrant(a.res);
          const goodSig = signSigningBytes(keyA, grantA.signingBytes);
          const baseIssue: Record<string, unknown> = {
            expectedRevision: 0,
            attemptId: grantA.attemptId,
            intent: 'initial',
            hostname,
            installationProof: { challengeId: grantA.challengeId, signature: goodSig },
          };

          // 1) 同账号他机私钥签名 → 403 验签失败，不消费挑战
          const otherKeyIssue = await issueRequest(fx, grantA.installId, {
            ...baseIssue,
            installationProof: {
              challengeId: grantA.challengeId,
              signature: signSigningBytes(keyB, grantA.signingBytes),
            },
          });
          expect(otherKeyIssue.statusCode).toBe(403);
          expect(otherKeyIssue.json().error.code).toBe(WORKER_DEVICE_ERROR_CODES.PAIRING_PROOF_INVALID);

          // 2) 篡改签名 → 403
          const tamperedSig = `${goodSig.slice(0, 10)}${
            goodSig[10] === 'A' ? 'B' : 'A'
          }${goodSig.slice(11)}`;
          const tampered = await issueRequest(fx, grantA.installId, {
            ...baseIssue,
            installationProof: {
              challengeId: grantA.challengeId,
              signature: tamperedSig,
            },
          });
          expect(tampered.statusCode).toBe(403);
          expect(tampered.json().error.code).toBe(WORKER_DEVICE_ERROR_CODES.PAIRING_PROOF_INVALID);

          // 3) 请求 attempt 与登记不符 → 409；签名仍为原挑战
          const wrongAttempt = await issueRequest(fx, grantA.installId, {
            ...baseIssue,
            attemptId: randomUUID(),
          });
          expect(wrongAttempt.statusCode).toBe(409);

          // 4) 请求主机名与挑战上下文不符 → 409 挑战无效
          const wrongHost = await issueRequest(fx, grantA.installId, {
            ...baseIssue,
            hostname: uniqueHostname('客厅'),
          });
          expect(wrongHost.statusCode).toBe(409);
          expect(wrongHost.json().error.code).toBe(
            WORKER_DEVICE_ERROR_CODES.PAIRING_CHALLENGE_INVALID
          );

          // 5) 路径安装号不存在 → 404
          const wrongTarget = await issueRequest(
            fx,
            randomUUID(),
            baseIssue
          );
          expect(wrongTarget.statusCode).toBe(404);

          const [chA0] = await selectChallenges(fx.bundle.dbContext, {
            challengeId: grantA.challengeId,
          });
          expect(chA0).toMatchObject({
            consumed_at: null,
            invalidated_at: null,
          });
          expect(
            (await selectRequests(fx.bundle.dbContext, { installId: grantA.installId }))[0]!
              .status
          ).toBe('pending');
          expect(
            await tableCount(fx.bundle.dbContext, 'worker_device_bindings')
          ).toBe(0);

          // 6) A 的挑战拿去签 B 的安装号 → 换号被拒
          const b = await startInitialChallenge(fx, keyB, { hostname });
          const grantB = expectGrant(b.res);
          const crossInstall = await issueRequest(fx, grantB.installId, {
            ...baseIssue,
            attemptId: grantB.attemptId,
            installationProof: {
              challengeId: grantA.challengeId,
              signature: goodSig,
            },
          });
          expect(crossInstall.statusCode).toBe(409);
          expect(crossInstall.json().error.code).toBe(
            WORKER_DEVICE_ERROR_CODES.PAIRING_CHALLENGE_INVALID
          );
          expect(
            (
              await selectChallenges(fx.bundle.dbContext, {
                challengeId: grantA.challengeId,
              })
            )[0]
          ).toMatchObject({ consumed_at: null, invalidated_at: null });
          expect(
            (
              await selectChallenges(fx.bundle.dbContext, {
                challengeId: grantB.challengeId,
              })
            )[0]
          ).toMatchObject({ consumed_at: null, invalidated_at: null });

          // 7) 换登录 sid：旧 sid 挑战在新会话使用被拒；同键在新 sid 续发新挑战（同原号）
          const secondLogin = await fx.loginOwner('desktop', '书房第二次登录');
          const wrongSid = await issueRequest(
            fx,
            grantA.installId,
            baseIssue,
            secondLogin.token
          );
          expect(wrongSid.statusCode).toBe(409);
          expect(wrongSid.json().error.code).toBe(
            WORKER_DEVICE_ERROR_CODES.PAIRING_CHALLENGE_INVALID
          );
          const a2 = await startInitialChallenge(fx, keyA, {
            hostname,
            token: secondLogin.token,
            clientRequestId: a.input.clientRequestId,
            attemptId: a.input.attemptId,
          });
          const grantA2 = expectGrant(a2.res);
          expect(grantA2.installId).toBe(grantA.installId);
          expect(grantA2.attemptId).toBe(grantA.attemptId);
          expect(grantA2.challengeId).not.toBe(grantA.challengeId);
          expect(parseSigningContext(grantA2).sid).toBe(secondLogin.sid);

          const issuedA2 = await issueRequest(
            fx,
            grantA.installId,
            buildInitialIssueBody(grantA2, keyA, hostname),
            secondLogin.token
          );
          expect(issuedA2.statusCode).toBe(201);
          const credentialA = issuedA2.json().data.credential as string;
          // 旧挑战重放（签发已完成后）：ALREADY_ISSUED，不重发秘密、不改绑定
          const bindingAfterA = await selectBindings(
            fx.bundle.dbContext,
            grantA.installId
          );
          const replayOldA = await issueRequest(
            fx,
            grantA.installId,
            baseIssue
          );
          expect(replayOldA.statusCode).toBe(409);
          expect(replayOldA.json().error.code).toBe(WORKER_DEVICE_ERROR_CODES.ALREADY_ISSUED);
          expect(replayOldA.body).not.toContain(credentialA);
          expect(
            await selectBindings(fx.bundle.dbContext, grantA.installId)
          ).toEqual(bindingAfterA);

          // 8) 挑战过期：到期签发被拒且零副作用；续发只在原申请上、旧挑战失效
          const keyC = createInstallKey();
          const c = await startInitialChallenge(fx, keyC, {});
          const grantC = expectGrant(c.res);
          await fx.bundle.dbContext.query(
            `UPDATE worker_device_challenges
                SET created_at = clock_timestamp() - interval '70 seconds',
                    expires_at = clock_timestamp() - interval '10 seconds'
              WHERE challenge_id = $1::uuid`,
            [grantC.challengeId]
          );
          const expiredIssue = await issueRequest(
            fx,
            grantC.installId,
            buildInitialIssueBody(grantC, keyC, c.input.hostname)
          );
          expect(expiredIssue.statusCode).toBe(409);
          expect(expiredIssue.json().error.code).toBe(
            WORKER_DEVICE_ERROR_CODES.PAIRING_CHALLENGE_INVALID
          );
          expect(
            await selectBindings(fx.bundle.dbContext, grantC.installId)
          ).toHaveLength(0);

          const renewed = await startInitialChallenge(fx, keyC, {
            hostname: c.input.hostname,
            clientRequestId: c.input.clientRequestId,
            attemptId: c.input.attemptId,
          });
          const grantC2 = expectGrant(renewed.res);
          expect(grantC2.installId).toBe(grantC.installId);
          expect(grantC2.attemptId).toBe(grantC.attemptId);
          expect(grantC2.challengeId).not.toBe(grantC.challengeId);
          const [oldChallengeC] = await selectChallenges(fx.bundle.dbContext, {
            challengeId: grantC.challengeId,
          });
          expect(oldChallengeC!.invalidated_at).not.toBeNull();
          expect(oldChallengeC!.consumed_at).toBeNull();
          const replayOldC = await issueRequest(
            fx,
            grantC.installId,
            buildInitialIssueBody(grantC, keyC, c.input.hostname)
          );
          expect(replayOldC.statusCode).toBe(409);
          expect(replayOldC.json().error.code).toBe(
            WORKER_DEVICE_ERROR_CODES.PAIRING_CHALLENGE_INVALID
          );
          expect(
            await selectBindings(fx.bundle.dbContext, grantC.installId)
          ).toHaveLength(0);
          evidence('proof-and-challenge-negatives', {
            otherKeyStatus: otherKeyIssue.statusCode,
            tamperedSignatureStatus: tampered.statusCode,
            crossInstallStatus: crossInstall.statusCode,
            wrongSidStatus: wrongSid.statusCode,
            expiredChallengeStatus: expiredIssue.statusCode,
            oldChallengeAfterRenewalStatus: replayOldC.statusCode,
            bindingRowsAfterRejections: await tableCount(
              fx.bundle.dbContext,
              'worker_device_bindings'
            ),
            renewedChallengeUnconsumed:
              (
                await selectChallenges(fx.bundle.dbContext, {
                  challengeId: grantC2.challengeId,
                })
              )[0]!.consumed_at === null,
          });
          const issueC2 = await issueRequest(
            fx,
            grantC.installId,
            buildInitialIssueBody(grantC2, keyC, c.input.hostname)
          );
          expect(issueC2.statusCode).toBe(201);
          expect(await tableCount(fx.bundle.dbContext, 'worker_device_bindings')).toBe(2);
          expect(
            await tableCount(fx.bundle.dbContext, 'worker_device_pairing_requests')
          ).toBe(3);
        } finally {
          await fx.cleanup();
        }
      },
      120_000
    );

    it(
      '主机名去控制字符、长度边界与请求格式严格校验',
      async () => {
        const fx = await createOwnerFixture(await mode.createDatabaseUrl());
        try {
          const key = createInstallKey();
          for (const badHostname of [
            '',
            ' \t\n ',
            'a'.repeat(129),
            'x'.repeat(600),
          ]) {
            const bad = await fx.request(
              'POST',
              `${DEVICES_URL}/challenges`,
              {
                purpose: 'initial',
                clientRequestId: randomUUID(),
                attemptId: randomUUID(),
                installationPublicKey: key.base64url,
                hostname: badHostname,
              },
              fx.desktopToken
            );
            expect(bad.statusCode).toBe(400);
          }
          // 公钥长度/格式与签名格式在路由层即拒绝
          for (const badKey of [
            randomBytes(31).toString('base64url'),
            randomBytes(33).toString('base64url'),
            'not-base64url!!',
          ]) {
            const bad = await fx.request(
              'POST',
              `${DEVICES_URL}/challenges`,
              {
                purpose: 'initial',
                clientRequestId: randomUUID(),
                attemptId: randomUUID(),
                installationPublicKey: badKey,
                hostname: uniqueHostname(),
              },
              fx.desktopToken
            );
            expect(bad.statusCode).toBe(400);
          }
          expect(
            await tableCount(fx.bundle.dbContext, 'worker_device_pairing_requests')
          ).toBe(0);
          expect(
            await tableCount(fx.bundle.dbContext, 'worker_device_challenges')
          ).toBe(0);

          // 挑战与签发均把控制字符剥离后只作显示描述，签名上下文使用规范化主机名
          const rawHost = '  书房\tPC\u0007\n  ';
          const a = await startInitialChallenge(fx, key, { hostname: rawHost });
          const grant = expectGrant(a.res);
          const context = parseSigningContext(grant);
          expect(context.params.hostname).toBe('书房PC');
          const issued = await issueRequest(
            fx,
            grant.installId,
            buildInitialIssueBody(grant, key, '书房PC\n')
          );
          expect(issued.statusCode).toBe(201);
          expect(
            (await selectBindings(fx.bundle.dbContext, grant.installId))[0]!
              .hostname
          ).toBe('书房PC');

          // 严格 schema：签发请求附未声明字段 → 400
          const extraField = await issueRequest(fx, grant.installId, {
            expectedRevision: 1,
            attemptId: randomUUID(),
            intent: 'repair',
            hostname: '书房PC',
            installationProof: {
              challengeId: randomUUID(),
              signature: randomBytes(64).toString('base64url'),
            },
            installationPublicKey: key.base64url,
          });
          expect(extraField.statusCode).toBe(400);
          // 签名长度错误 → 400
          const wrongSigLen = await issueRequest(fx, grant.installId, {
            expectedRevision: 0,
            attemptId: grant.attemptId,
            intent: 'initial',
            hostname: '书房PC',
            installationProof: {
              challengeId: grant.challengeId,
              signature: randomBytes(63).toString('base64url'),
            },
          });
          expect(wrongSigLen.statusCode).toBe(400);
          // initial 带 previousAttemptId 或非 0 版本 → 400
          const initialWithPrev = await issueRequest(fx, grant.installId, {
            ...buildInitialIssueBody(grant, key, '书房PC'),
            previousAttemptId: randomUUID(),
          });
          expect(initialWithPrev.statusCode).toBe(400);
          const initialWithRevision = await issueRequest(fx, grant.installId, {
            ...buildInitialIssueBody(grant, key, '书房PC'),
            expectedRevision: 1,
          });
          expect(initialWithRevision.statusCode).toBe(400);
          // recoverPending 缺 previousAttemptId → 400
          const recoverMissingPrev = await issueRequest(fx, grant.installId, {
            expectedRevision: 1,
            attemptId: randomUUID(),
            intent: 'recoverPending',
            hostname: '书房PC',
            installationProof: {
              challengeId: randomUUID(),
              signature: randomBytes(64).toString('base64url'),
            },
          });
          expect(recoverMissingPrev.statusCode).toBe(400);
        } finally {
          await fx.cleanup();
        }
      },
      120_000
    );

    it(
      'DR-04 取消与签发裁决：签发先提交返回原号；取消先提交拒绝迟到签发并只开放唯一后继',
      async () => {
        const fx = await createOwnerFixture(await mode.createDatabaseUrl());
        try {
          // 签发先提交：取消返回已签发裁决，不写取消墓碑、不返新秘密
          const keyA = createInstallKey();
          const hostA = uniqueHostname('A');
          const a = await startInitialChallenge(fx, keyA, { hostname: hostA });
          const grantA = expectGrant(a.res);

          // 原申请尚未取消时，不能以它为前件登记后继
          const premature = await startInitialChallenge(fx, createInstallKey(), {
            hostname: hostA,
            previousClientRequestId: a.input.clientRequestId,
          });
          expect(premature.res.statusCode).toBe(409);
          expect(premature.res.json().error.code).toBe(
            WORKER_DEVICE_ERROR_CODES.PAIRING_REQUEST_CONFLICT
          );

          const issuedA = await issueRequest(
            fx,
            grantA.installId,
            buildInitialIssueBody(grantA, keyA, hostA)
          );
          expect(issuedA.statusCode).toBe(201);
          const credentialA = issuedA.json().data.credential as string;
          const bindingA = await selectBindings(
            fx.bundle.dbContext,
            grantA.installId
          );

          const cancelAfterIssue = await cancelRequest(fx, {
            clientRequestId: a.input.clientRequestId,
            installationPublicKey: keyA.base64url,
          });
          expect(cancelAfterIssue.statusCode).toBe(200);
          expect(
            WorkerDeviceCancelDecisionSchema.parse(cancelAfterIssue.json().data)
          ).toEqual({
            status: 'issued',
            clientRequestId: a.input.clientRequestId,
            installId: grantA.installId,
            attemptId: a.input.attemptId,
            revision: 1,
            phase: 'pending',
          });
          expect(cancelAfterIssue.body).not.toContain(credentialA);
          expect(
            (await selectRequests(fx.bundle.dbContext, { installId: grantA.installId }))[0]!
              .status
          ).toBe('issued');
          expect(
            await selectBindings(fx.bundle.dbContext, grantA.installId)
          ).toEqual(bindingA);
          // 原公钥指纹不符的取消被拒；不存在的请求号 404
          const wrongKeyCancel = await cancelRequest(fx, {
            clientRequestId: a.input.clientRequestId,
            installationPublicKey: createInstallKey().base64url,
          });
          expect(wrongKeyCancel.statusCode).toBe(409);
          expect(
            (
              await cancelRequest(fx, {
                clientRequestId: randomUUID(),
                installationPublicKey: keyA.base64url,
              })
            ).statusCode
          ).toBe(404);

          // 取消先提交：写取消墓碑、作废旧挑战，迟到签发被拒且零绑定
          const keyB = createInstallKey();
          const hostB = uniqueHostname('B');
          const b = await startInitialChallenge(fx, keyB, { hostname: hostB });
          const grantB = expectGrant(b.res);
          const cancelB = await cancelRequest(fx, {
            clientRequestId: b.input.clientRequestId,
            installationPublicKey: keyB.base64url,
          });
          expect(cancelB.statusCode).toBe(200);
          const decisionB = WorkerDeviceCancelDecisionSchema.parse(
            cancelB.json().data
          );
          expect(decisionB).toEqual({
            status: 'cancelled',
            clientRequestId: b.input.clientRequestId,
            installId: grantB.installId,
            attemptId: b.input.attemptId,
            successor: null,
          });
          // 重复确认取消幂等返回同一裁决
          const cancelBAgain = await cancelRequest(fx, {
            clientRequestId: b.input.clientRequestId,
            installationPublicKey: keyB.base64url,
          });
          expect(cancelBAgain.statusCode).toBe(200);
          expect(
            WorkerDeviceCancelDecisionSchema.parse(cancelBAgain.json().data)
          ).toEqual(decisionB);
          const [requestB] = await selectRequests(fx.bundle.dbContext, {
            installId: grantB.installId,
          });
          expect(requestB!.status).toBe('cancelled');
          expect(requestB!.decided_at).not.toBeNull();
          const [challengeB] = await selectChallenges(fx.bundle.dbContext, {
            challengeId: grantB.challengeId,
          });
          expect(challengeB!.invalidated_at).not.toBeNull();
          expect(challengeB!.consumed_at).toBeNull();

          const lateIssueB = await issueRequest(
            fx,
            grantB.installId,
            buildInitialIssueBody(grantB, keyB, hostB)
          );
          expect(lateIssueB.statusCode).toBe(409);
          expect(lateIssueB.json().error.code).toBe(
            WORKER_DEVICE_ERROR_CODES.PAIRING_REQUEST_CANCELLED
          );
          expect(lateIssueB.body).not.toContain('credential');
          expect(
            await selectBindings(fx.bundle.dbContext, grantB.installId)
          ).toHaveLength(0);
          expect(
            (
              await selectChallenges(fx.bundle.dbContext, {
                challengeId: grantB.challengeId,
              })
            )[0]!.consumed_at
          ).toBeNull();

          // 取消后才允许显式重配（以原申请为前件领取一个新号，换钥也经此裁决）
          const keySuccessor = createInstallKey();
          const successorHost = uniqueHostname('B-new');
          const successor = await startInitialChallenge(fx, keySuccessor, {
            hostname: successorHost,
            previousClientRequestId: b.input.clientRequestId,
          });
          const grantSuccessor = expectGrant(successor.res);
          expect(grantSuccessor.installId).not.toBe(grantB.installId);
          expect(grantSuccessor.clientRequestId).toBe(
            successor.input.clientRequestId
          );
          // 重复同一后继请求：找回同一后继，不新建
          const successorAgain = await startInitialChallenge(fx, keySuccessor, {
            hostname: successorHost,
            clientRequestId: successor.input.clientRequestId,
            attemptId: successor.input.attemptId,
            previousClientRequestId: b.input.clientRequestId,
          });
          expect(expectGrant(successorAgain.res)).toEqual(grantSuccessor);
          // 以同一已取消原申请再领第二个后继：拒绝（唯一后继）
          const secondSuccessor = await startInitialChallenge(
            fx,
            createInstallKey(),
            {
              hostname: uniqueHostname('B-other'),
              previousClientRequestId: b.input.clientRequestId,
            }
          );
          expect(secondSuccessor.res.statusCode).toBe(409);
          expect(secondSuccessor.res.json().error.code).toBe(
            WORKER_DEVICE_ERROR_CODES.PAIRING_REQUEST_CONFLICT
          );
          // 重复确认取消返回同一后继引用
          const cancelBWithSuccessor = await cancelRequest(fx, {
            clientRequestId: b.input.clientRequestId,
            installationPublicKey: keyB.base64url,
          });
          expect(
            WorkerDeviceCancelDecisionSchema.parse(
              cancelBWithSuccessor.json().data
            )
          ).toEqual({
            status: 'cancelled',
            clientRequestId: b.input.clientRequestId,
            installId: grantB.installId,
            attemptId: b.input.attemptId,
            successor: {
              installId: grantSuccessor.installId,
              clientRequestId: successor.input.clientRequestId,
              attemptId: successor.input.attemptId,
            },
          });
          const successorReqRow = (
            await selectRequests(fx.bundle.dbContext, {
              installId: grantSuccessor.installId,
            })
          )[0]!;
          expect(successorReqRow.previous_install_id).toBe(grantB.installId);
          const successorIssued = await issueRequest(
            fx,
            grantSuccessor.installId,
            buildInitialIssueBody(grantSuccessor, keySuccessor, successorHost)
          );
          expect(successorIssued.statusCode).toBe(201);
          expect(successorIssued.json().data.installId).toBe(
            grantSuccessor.installId
          );
          expect(
            await selectBindings(fx.bundle.dbContext, grantB.installId)
          ).toHaveLength(0);
          expect(
            await selectBindings(fx.bundle.dbContext, grantSuccessor.installId)
          ).toHaveLength(1);

          // 换号（同一公钥）同样必须经取消裁决：原挑战不能用于后继安装号
          const keyC = createInstallKey();
          const hostC = uniqueHostname('C');
          const c = await startInitialChallenge(fx, keyC, { hostname: hostC });
          const grantC = expectGrant(c.res);
          expect(
            (
              await cancelRequest(fx, {
                clientRequestId: c.input.clientRequestId,
                installationPublicKey: keyC.base64url,
              })
            ).statusCode
          ).toBe(200);
          const sameKeySuccessor = await startInitialChallenge(fx, keyC, {
            hostname: hostC,
            previousClientRequestId: c.input.clientRequestId,
          });
          const grantCSuccessor = expectGrant(sameKeySuccessor.res);
          expect(grantCSuccessor.installId).not.toBe(grantC.installId);
          const staleChallengeIssue = await issueRequest(
            fx,
            grantCSuccessor.installId,
            {
              ...buildInitialIssueBody(
                grantCSuccessor,
                keyC,
                hostC
              ),
              installationProof: {
                challengeId: grantC.challengeId,
                signature: signSigningBytes(keyC, grantC.signingBytes),
              },
            }
          );
          expect(staleChallengeIssue.statusCode).toBe(409);
          expect(
            await issueRequest(
              fx,
              grantCSuccessor.installId,
              buildInitialIssueBody(grantCSuccessor, keyC, hostC)
            )
          ).toMatchObject({ statusCode: 201 });

          // 前件不存在：404（不静默新建）
          const missingPredecessor = await startInitialChallenge(
            fx,
            createInstallKey(),
            {
              hostname: uniqueHostname('D'),
              previousClientRequestId: randomUUID(),
            }
          );
          expect(missingPredecessor.res.statusCode).toBe(404);

          // 重复取消同一已取消申请不新增任何行
          const requestCount = await tableCount(
            fx.bundle.dbContext,
            'worker_device_pairing_requests'
          );
          expect(requestCount).toBe(5);
          evidence('cancel-issue-adjudication', {
            issueFirstRequestStatus: (
              await selectRequests(fx.bundle.dbContext, {
                installId: grantA.installId,
              })
            )[0]!.status,
            cancelAfterIssueDecision: WorkerDeviceCancelDecisionSchema.parse(
              cancelAfterIssue.json().data
            ).status,
            cancelFirstLateIssueStatus: lateIssueB.statusCode,
            cancelFirstLateIssueCode: lateIssueB.json().error.code,
            originalBindingRowsAfterCancel: (
              await selectBindings(fx.bundle.dbContext, grantB.installId)
            ).length,
            successorIssuedStatus: successorIssued.statusCode,
            successorInstallIdDifferent:
              grantSuccessor.installId !== grantB.installId,
            requestRowsTotal: requestCount,
          });
        } finally {
          await fx.cleanup();
        }
      },
      120_000
    );

    it(
      'recoverPending 与 repair：换发增版、旧凭证摘要失效、同 attempt 幂等不重发秘密、错误版本/状态拒绝',
      async () => {
        const fx = await createOwnerFixture(await mode.createDatabaseUrl());
        try {
          const key = createInstallKey();
          const host = uniqueHostname('书房');
          const a = await startInitialChallenge(fx, key, { hostname: host });
          const grant1 = expectGrant(a.res);
          const first = await issueRequest(
            fx,
            grant1.installId,
            buildInitialIssueBody(grant1, key, host)
          );
          expect(first.statusCode).toBe(201);
          const cred1 = first.json().data.credential as string;
          const hash1 = sha256Hex(cred1);
          const [binding1] = await selectBindings(
            fx.bundle.dbContext,
            grant1.installId
          );

          // 错误版本/错误上次 attempt 的换发挑战：拒绝且不新增挑战
          const challengeCountBefore = await tableCount(
            fx.bundle.dbContext,
            'worker_device_challenges'
          );
          const wrongRevision = await fx.request(
            'POST',
            `${DEVICES_URL}/challenges`,
            {
              purpose: 'recoverPending',
              installId: grant1.installId,
              attemptId: randomUUID(),
              previousAttemptId: grant1.attemptId,
              expectedRevision: 2,
              hostname: host,
            },
            fx.desktopToken
          );
          expect(wrongRevision.statusCode).toBe(409);
          expect(wrongRevision.json().error.code).toBe(
            WORKER_DEVICE_ERROR_CODES.PAIRING_REVISION_CONFLICT
          );
          const wrongPrevious = await fx.request(
            'POST',
            `${DEVICES_URL}/challenges`,
            {
              purpose: 'recoverPending',
              installId: grant1.installId,
              attemptId: randomUUID(),
              previousAttemptId: randomUUID(),
              expectedRevision: 1,
              hostname: host,
            },
            fx.desktopToken
          );
          expect(wrongPrevious.statusCode).toBe(409);
          expect(
            await tableCount(fx.bundle.dbContext, 'worker_device_challenges')
          ).toBe(challengeCountBefore);

          // 有效 recoverPending 挑战
          const attempt2 = randomUUID();
          const recoverChallengeRes = await fx.request(
            'POST',
            `${DEVICES_URL}/challenges`,
            {
              purpose: 'recoverPending',
              installId: grant1.installId,
              attemptId: attempt2,
              previousAttemptId: grant1.attemptId,
              expectedRevision: 1,
              hostname: host,
            },
            fx.desktopToken
          );
          expect(recoverChallengeRes.statusCode).toBe(200);
          const recoverGrant = WorkerDeviceChallengeGrantSchema.parse(
            recoverChallengeRes.json().data
          );
          expect(recoverGrant).toMatchObject({
            status: 'pending',
            clientRequestId: null,
            installId: grant1.installId,
            attemptId: attempt2,
          });
          expect(parseSigningContext(recoverGrant)).toMatchObject({
            purpose: 'recoverPending',
            expectedRevision: 1,
            attemptId: attempt2,
            params: {
              kind: 'recoverPending',
              previousAttemptId: grant1.attemptId,
              hostname: host,
            },
          });
          // 同参数重复请求复用原挑战
          const recoverChallengeAgain = await fx.request(
            'POST',
            `${DEVICES_URL}/challenges`,
            {
              purpose: 'recoverPending',
              installId: grant1.installId,
              attemptId: attempt2,
              previousAttemptId: grant1.attemptId,
              expectedRevision: 1,
              hostname: host,
            },
            fx.desktopToken
          );
          expect(
            WorkerDeviceChallengeGrantSchema.parse(
              recoverChallengeAgain.json().data
            )
          ).toEqual(recoverGrant);

          const recoverBody = (overrides: Record<string, unknown> = {}) => ({
            expectedRevision: 1,
            attemptId: attempt2,
            intent: 'recoverPending',
            previousAttemptId: grant1.attemptId,
            hostname: host,
            installationProof: {
              challengeId: recoverGrant.challengeId,
              signature: signSigningBytes(key, recoverGrant.signingBytes),
            },
            ...overrides,
          });

          // 他机私钥签名 → 403 且绑定不变
          const wrongKey = await issueRequest(fx, grant1.installId, {
            ...recoverBody(),
            installationProof: {
              challengeId: recoverGrant.challengeId,
              signature: signSigningBytes(
                createInstallKey(),
                recoverGrant.signingBytes
              ),
            },
          });
          expect(wrongKey.statusCode).toBe(403);
          expect(wrongKey.json().error.code).toBe(WORKER_DEVICE_ERROR_CODES.PAIRING_PROOF_INVALID);
          expect(
            await selectBindings(fx.bundle.dbContext, grant1.installId)
          ).toEqual([binding1]);
          // 错误的 previousAttemptId → 409 且不变
          const badPrevious = await issueRequest(
            fx,
            grant1.installId,
            recoverBody({ previousAttemptId: randomUUID() })
          );
          expect(badPrevious.statusCode).toBe(409);
          expect(badPrevious.json().error.code).toBe(
            WORKER_DEVICE_ERROR_CODES.PAIRING_REVISION_CONFLICT
          );
          expect(
            await selectBindings(fx.bundle.dbContext, grant1.installId)
          ).toEqual([binding1]);

          // 有效换发：200、版本 +1、新摘要、阶段仍为 pending
          const recovered = await issueRequest(
            fx,
            grant1.installId,
            recoverBody()
          );
          expect(recovered.statusCode).toBe(200);
          const recoverData = WorkerDeviceIssueRespSchema.parse(
            recovered.json().data
          );
          expect(recoverData).toMatchObject({
            installId: grant1.installId,
            revision: 2,
            attemptId: attempt2,
          });
          expect(recoverData.credential).not.toBe(cred1);
          const hash2 = sha256Hex(recoverData.credential);
          expect(hash2).not.toBe(hash1);
          const [binding2] = await selectBindings(
            fx.bundle.dbContext,
            grant1.installId
          );
          expect(binding2).toMatchObject({
            revision: 2,
            phase: 'pending',
            attempt_id: attempt2,
            hash_hex: hash2,
          });

          // 同 attempt 重复提交 → ALREADY_ISSUED 只回版本/阶段，不重发新秘密
          const duplicateRecover = await issueRequest(
            fx,
            grant1.installId,
            recoverBody()
          );
          expect(duplicateRecover.statusCode).toBe(409);
          expect(duplicateRecover.json()).toMatchObject({
            ok: false,
            error: { code: WORKER_DEVICE_ERROR_CODES.ALREADY_ISSUED },
            revision: 2,
            phase: 'pending',
          });
          expect(duplicateRecover.body).not.toContain(recoverData.credential);
          expect(duplicateRecover.body).not.toContain(cred1);
          // 旧初始 attempt 重放 → ALREADY_ISSUED，当前版本 2，不重发任何秘密
          const replayInitial = await issueRequest(
            fx,
            grant1.installId,
            buildInitialIssueBody(grant1, key, host)
          );
          expect(replayInitial.statusCode).toBe(409);
          expect(replayInitial.json()).toMatchObject({
            error: { code: WORKER_DEVICE_ERROR_CODES.ALREADY_ISSUED },
            revision: 2,
            phase: 'pending',
          });
          expect(replayInitial.body).not.toContain(recoverData.credential);
          expect(replayInitial.body).not.toContain(cred1);

          // 已激活（active）后 recoverPending 挑战被拒
          await fx.bundle.dbContext.query(
            `UPDATE worker_device_bindings SET phase = 'active' WHERE install_id = $1::uuid`,
            [grant1.installId]
          );
          const recoverOnActive = await fx.request(
            'POST',
            `${DEVICES_URL}/challenges`,
            {
              purpose: 'recoverPending',
              installId: grant1.installId,
              attemptId: randomUUID(),
              previousAttemptId: attempt2,
              expectedRevision: 2,
              hostname: host,
            },
            fx.desktopToken
          );
          expect(recoverOnActive.statusCode).toBe(409);

          // repair 允许 active：换发版本 3、新摘要、阶段回到 pending（待再次确认落盘）
          const attempt3 = randomUUID();
          const repairChallengeRes = await fx.request(
            'POST',
            `${DEVICES_URL}/challenges`,
            {
              purpose: 'repair',
              installId: grant1.installId,
              attemptId: attempt3,
              previousAttemptId: attempt2,
              expectedRevision: 2,
              hostname: host,
            },
            fx.desktopToken
          );
          expect(repairChallengeRes.statusCode).toBe(200);
          const repairGrant = WorkerDeviceChallengeGrantSchema.parse(
            repairChallengeRes.json().data
          );
          expect(parseSigningContext(repairGrant)).toMatchObject({
            purpose: 'repair',
            expectedRevision: 2,
            attemptId: attempt3,
            params: {
              kind: 'repair',
              previousAttemptId: attempt2,
              hostname: host,
            },
          });
          const repairBody = (overrides: Record<string, unknown> = {}) => ({
            expectedRevision: 2,
            attemptId: attempt3,
            intent: 'repair',
            previousAttemptId: attempt2,
            hostname: host,
            installationProof: {
              challengeId: repairGrant.challengeId,
              signature: signSigningBytes(key, repairGrant.signingBytes),
            },
            ...overrides,
          });
          // 版本过期 → 409 且不消费挑战
          const staleRepair = await issueRequest(
            fx,
            grant1.installId,
            repairBody({ expectedRevision: 1 })
          );
          expect(staleRepair.statusCode).toBe(409);
          expect(staleRepair.json().error.code).toBe(
            WORKER_DEVICE_ERROR_CODES.PAIRING_REVISION_CONFLICT
          );
          expect(
            (
              await selectChallenges(fx.bundle.dbContext, {
                challengeId: repairGrant.challengeId,
              })
            )[0]!.consumed_at
          ).toBeNull();
          const repaired = await issueRequest(
            fx,
            grant1.installId,
            repairBody()
          );
          expect(repaired.statusCode).toBe(200);
          const repairData = WorkerDeviceIssueRespSchema.parse(
            repaired.json().data
          );
          expect(repairData).toMatchObject({
            installId: grant1.installId,
            revision: 3,
            attemptId: attempt3,
          });
          expect(repairData.credential).not.toBe(recoverData.credential);
          const hash3 = sha256Hex(repairData.credential);
          const [binding3] = await selectBindings(
            fx.bundle.dbContext,
            grant1.installId
          );
          expect(binding3).toMatchObject({
            revision: 3,
            phase: 'pending',
            attempt_id: attempt3,
            hash_hex: hash3,
          });

          // 已撤销：不能 repair / recoverPending 换发
          await fx.bundle.dbContext.query(
            `UPDATE worker_device_bindings
                SET phase = 'revoked', credential_hash = NULL, revision = revision + 1
              WHERE install_id = $1::uuid`,
            [grant1.installId]
          );
          expect(
            (
              await fx.request(
                'POST',
                `${DEVICES_URL}/challenges`,
                {
                  purpose: 'repair',
                  installId: grant1.installId,
                  attemptId: randomUUID(),
                  expectedRevision: 4,
                  hostname: host,
                },
                fx.desktopToken
              )
            ).statusCode
          ).toBe(409);
          expect(
            (
              await fx.request(
                'POST',
                `${DEVICES_URL}/challenges`,
                {
                  purpose: 'recoverPending',
                  installId: grant1.installId,
                  attemptId: randomUUID(),
                  previousAttemptId: attempt3,
                  expectedRevision: 4,
                  hostname: host,
                },
                fx.desktopToken
              )
            ).statusCode
          ).toBe(409);
          // 未登记安装号 → 404（不泄露他人记录）
          expect(
            (
              await fx.request(
                'POST',
                `${DEVICES_URL}/challenges`,
                {
                  purpose: 'repair',
                  installId: randomUUID(),
                  attemptId: randomUUID(),
                  expectedRevision: 1,
                  hostname: host,
                },
                fx.desktopToken
              )
            ).statusCode
          ).toBe(404);
          evidence('reissue-flows', {
            recoverIssueStatus: recovered.statusCode,
            recoverRevision: recoverData.revision,
            duplicateRecoverStatus: duplicateRecover.statusCode,
            duplicateRecoverCode: duplicateRecover.json().error.code,
            repairIssueStatus: repaired.statusCode,
            repairRevision: repairData.revision,
            credentialHashesDistinct: new Set([hash1, hash2, hash3]).size === 3,
            finalBindingRevision: binding3!.revision,
            finalBindingPhase: binding3!.phase,
          });
        } finally {
          await fx.cleanup();
        }
      },
      120_000
    );

    it(
      '同账号他机、异账户、网页与手机签发均拒绝且不改动原绑定',
      async () => {
        const fx = await createOwnerFixture(await mode.createDatabaseUrl());
        try {
          const keyA = createInstallKey();
          const hostA = uniqueHostname('书房A');
          const a = await startInitialChallenge(fx, keyA, { hostname: hostA });
          const grantA = expectGrant(a.res);
          const issuedA = await issueRequest(
            fx,
            grantA.installId,
            buildInitialIssueBody(grantA, keyA, hostA)
          );
          expect(issuedA.statusCode).toBe(201);
          const credentialA = issuedA.json().data.credential as string;
          const [bindingBefore] = await selectBindings(
            fx.bundle.dbContext,
            grantA.installId
          );
          expect(bindingBefore!.hash_hex).toBe(sha256Hex(credentialA));

          // 同账号他机：同一主人账号的第二次桌面登录 + 他机自己的安装密钥
          const machineB = await fx.loginOwner('desktop', '客厅桌面');
          const keyB = createInstallKey();
          const challengeForA = await fx.request(
            'POST',
            `${DEVICES_URL}/challenges`,
            {
              purpose: 'recoverPending',
              installId: grantA.installId,
              attemptId: randomUUID(),
              previousAttemptId: grantA.attemptId,
              expectedRevision: 1,
              hostname: hostA,
            },
            machineB.token
          );
          // 同主人桌面会话取得挑战是允许的，但挑战只绑定 A 的原公钥与当前 sid
          expect(challengeForA.statusCode).toBe(200);
          const grantForA = WorkerDeviceChallengeGrantSchema.parse(
            challengeForA.json().data
          );
          const ctxForA = parseSigningContext(grantForA);
          expect(ctxForA.publicKeyFingerprint).toBe(keyA.fingerprintB64);
          expect(ctxForA.sid).toBe(machineB.sid);
          // 他机用自己私钥签名 → 403，原绑定零变化
          const bSigned = await issueRequest(
            fx,
            grantA.installId,
            {
              expectedRevision: 1,
              attemptId: grantForA.attemptId,
              intent: 'recoverPending',
              previousAttemptId: grantA.attemptId,
              hostname: hostA,
              installationProof: {
                challengeId: grantForA.challengeId,
                signature: signSigningBytes(keyB, grantForA.signingBytes),
              },
            },
            machineB.token
          );
          expect(bSigned.statusCode).toBe(403);
          expect(bSigned.json().error.code).toBe(WORKER_DEVICE_ERROR_CODES.PAIRING_PROOF_INVALID);
          expect(bSigned.body).not.toContain('credential');
          expect(
            await selectBindings(fx.bundle.dbContext, grantA.installId)
          ).toEqual([bindingBefore]);

          // 他机拿 A 的请求键换成自己的公钥 → 409，不替换 A 的公钥
          const swapKey = await startInitialChallenge(fx, keyB, {
            token: machineB.token,
            hostname: hostA,
            clientRequestId: a.input.clientRequestId,
            attemptId: a.input.attemptId,
          });
          expect(swapKey.res.statusCode).toBe(409);
          expect(swapKey.res.json().error.code).toBe(
            WORKER_DEVICE_ERROR_CODES.PAIRING_REQUEST_CONFLICT
          );

          // 异账户（家人）签发：403，零副作用
          const familyIssue = await fx.request(
            'POST',
            `${DEVICES_URL}/${grantA.installId}/issue`,
            {
              expectedRevision: 1,
              attemptId: randomUUID(),
              intent: 'repair',
              hostname: hostA,
              installationProof: {
                challengeId: randomUUID(),
                signature: randomBytes(64).toString('base64url'),
              },
            },
            fx.familyToken
          );
          expect(familyIssue.statusCode).toBe(403);
          // 网页与手机主人会话签发：403，零副作用
          for (const token of [fx.webToken, fx.androidToken]) {
            const issueRes = await fx.request(
              'POST',
              `${DEVICES_URL}/${grantA.installId}/issue`,
              {
                expectedRevision: 1,
                attemptId: randomUUID(),
                intent: 'repair',
                hostname: hostA,
                installationProof: {
                  challengeId: randomUUID(),
                  signature: randomBytes(64).toString('base64url'),
                },
              },
              token
            );
            expect(issueRes.statusCode).toBe(403);
            const challengeRes = await fx.request(
              'POST',
              `${DEVICES_URL}/challenges`,
              {
                purpose: 'recoverPending',
                installId: grantA.installId,
                attemptId: randomUUID(),
                previousAttemptId: grantA.attemptId,
                expectedRevision: 1,
                hostname: hostA,
              },
              token
            );
            expect(challengeRes.statusCode).toBe(403);
          }
          expect(
            await selectBindings(fx.bundle.dbContext, grantA.installId)
          ).toEqual([bindingBefore]);
          expect(
            await tableCount(fx.bundle.dbContext, 'worker_device_bindings')
          ).toBe(1);
          evidence('cross-machine-and-session-denials', {
            otherMachineSignedStatus: bSigned.statusCode,
            otherMachineSignedCode: bSigned.json().error.code,
            swapPublicKeyStatus: swapKey.res.statusCode,
            familyIssueStatus: familyIssue.statusCode,
            bindingUnchanged:
              (await selectBindings(fx.bundle.dbContext, grantA.installId))[0]!
                .hash_hex === bindingBefore!.hash_hex,
          });
        } finally {
          await fx.cleanup();
        }
      },
      120_000
    );

    it(
      'DR-04 首挑战应答丢失：事务提交后切断应答，重启后到期前后均按 clientRequestId 找回原号',
      async () => {
        const persistent = await createPersistentDatabase(mode);
        const jwtSecret = randomBytes(32).toString('hex');
        let currentBundle: ServerBundle | null = null;
        let currentHome: string | null = null;
        const closeCurrent = async () => {
          if (currentBundle) {
            await currentBundle.close();
            currentBundle = null;
          }
          if (currentHome) {
            await rm(currentHome, { recursive: true, force: true });
            currentHome = null;
          }
          vi.unstubAllEnvs();
        };
        try {
          // 第一次启动：建立主人桌面会话并预写 pendingPairing（clientRequestId + attemptId + 公钥）
          const first = await startBundle(persistent.databaseUrl, jwtSecret);
          currentBundle = first.bundle;
          currentHome = first.home;
          const ownerUsername = uniqueUsername('restart_owner');
          const ownerPassword = `Test-Owner-${randomUUID()}`;
          const setup = await injectRequest(
            first.bundle,
            'POST',
            '/api/v1/auth/setup-owner',
            {
              username: ownerUsername,
              displayName: '重启主人',
              password: ownerPassword,
              deviceType: 'web',
            }
          );
          expect(setup.statusCode).toBe(201);
          const ownerId = setup.json().data.user.id as string;
          const login = await injectRequest(
            first.bundle,
            'POST',
            '/api/v1/auth/login',
            {
              username: ownerUsername,
              password: ownerPassword,
              deviceType: 'desktop',
              deviceLabel: '书房重启',
            }
          );
          expect(login.statusCode).toBe(200);
          const desktopToken = login.json().data.accessToken as string;
          const me = await injectRequest(
            first.bundle,
            'GET',
            '/api/v1/auth/me',
            undefined,
            desktopToken
          );
          expect(me.statusCode).toBe(200);
          const desktopSid = me.json().data.sid as string;
          const dataEpoch = me.json().data.dataEpoch as string;

          const key = createInstallKey();
          const host = uniqueHostname('书房-丢失');
          const pendingPairing = {
            clientRequestId: randomUUID(),
            attemptId: randomUUID(),
            hostname: host,
            installationPublicKey: key.base64url,
          };
          // 事务提交成功后再抛错：壳从未看到应答，也没有拿到 installId
          const restore1 = dropResponseAfterCommit(first.bundle.dbContext);
          const dropped = await injectRequest(
            first.bundle,
            'POST',
            `${DEVICES_URL}/challenges`,
            { purpose: 'initial', ...pendingPairing },
            desktopToken
          );
          restore1();
          expect(dropped.statusCode).toBeGreaterThanOrEqual(500);
          expect(dropped.body).not.toContain('signingBytes');
          const committedRequests = await selectRequests(
            first.bundle.dbContext,
            { clientRequestId: pendingPairing.clientRequestId }
          );
          expect(committedRequests).toHaveLength(1);
          const originalInstallId = committedRequests[0]!.install_id;
          const originalAttemptId = committedRequests[0]!.attempt_id;
          const committedChallenges = await selectChallenges(
            first.bundle.dbContext,
            { installId: originalInstallId }
          );
          expect(committedChallenges).toHaveLength(1);
          const originalChallengeId = committedChallenges[0]!.challenge_id;

          // 重启：使用同一持久库与同一签名密钥（同一登录令牌仍有效）
          await closeCurrent();
          const second = await startBundle(persistent.databaseUrl, jwtSecret);
          currentBundle = second.bundle;
          currentHome = second.home;

          // 到期前：仅凭预存 clientRequestId 找回原申请、原号与原挑战
          const retryBefore = await injectRequest(
            second.bundle,
            'POST',
            `${DEVICES_URL}/challenges`,
            { purpose: 'initial', ...pendingPairing },
            desktopToken
          );
          expect(retryBefore.statusCode).toBe(200);
          const grantBefore = WorkerDeviceChallengeGrantSchema.parse(
            retryBefore.json().data
          );
          expect(grantBefore.installId).toBe(originalInstallId);
          expect(grantBefore.attemptId).toBe(originalAttemptId);
          expect(grantBefore.challengeId).toBe(originalChallengeId);
          const ctxBefore = parseSigningContext(grantBefore);
          expect(ctxBefore).toMatchObject({
            dataEpoch,
            ownerId,
            sid: desktopSid,
            installId: originalInstallId,
            publicKeyFingerprint: key.fingerprintB64,
            attemptId: originalAttemptId,
          });
          const issuedBefore = await injectRequest(
            second.bundle,
            'POST',
            `${DEVICES_URL}/${grantBefore.installId}/issue`,
            buildInitialIssueBody(grantBefore, key, host),
            desktopToken
          );
          expect(issuedBefore.statusCode).toBe(201);
          expect(issuedBefore.json().data.installId).toBe(originalInstallId);
          expect(issuedBefore.json().data.revision).toBe(1);
          expect(await snapshotCounts(second.bundle.dbContext)).toEqual({
            bindings: 1,
            requests: 1,
            challenges: 1,
          });

          // 到期后：另一个全新分区再次丢失首挑战应答
          const key2 = createInstallKey();
          const host2 = uniqueHostname('客厅-过期');
          const pendingPairing2 = {
            clientRequestId: randomUUID(),
            attemptId: randomUUID(),
            hostname: host2,
            installationPublicKey: key2.base64url,
          };
          const restore2 = dropResponseAfterCommit(second.bundle.dbContext);
          const dropped2 = await injectRequest(
            second.bundle,
            'POST',
            `${DEVICES_URL}/challenges`,
            { purpose: 'initial', ...pendingPairing2 },
            desktopToken
          );
          restore2();
          expect(dropped2.statusCode).toBeGreaterThanOrEqual(500);
          const req2 = (
            await selectRequests(second.bundle.dbContext, {
              clientRequestId: pendingPairing2.clientRequestId,
            })
          )[0]!;
          const installId2 = req2.install_id;
          const attemptId2 = req2.attempt_id;
          const challenge2 = (
            await selectChallenges(second.bundle.dbContext, {
              installId: installId2,
            })
          )[0]!;
          const oldChallengeId2 = challenge2.challenge_id;
          const oldSigningBytes2 = Buffer.from(
            challenge2.signing_hex,
            'hex'
          ).toString('base64url');
          // 模拟 60 秒挑战窗口已过：旧挑战到期
          await second.bundle.dbContext.query(
            `UPDATE worker_device_challenges
                SET created_at = clock_timestamp() - interval '70 seconds',
                    expires_at = clock_timestamp() - interval '10 seconds'
              WHERE challenge_id = $1::uuid`,
            [oldChallengeId2]
          );
          await closeCurrent();
          const third = await startBundle(persistent.databaseUrl, jwtSecret);
          currentBundle = third.bundle;
          currentHome = third.home;

          const retryAfter = await injectRequest(
            third.bundle,
            'POST',
            `${DEVICES_URL}/challenges`,
            { purpose: 'initial', ...pendingPairing2 },
            desktopToken
          );
          expect(retryAfter.statusCode).toBe(200);
          const grantAfter = WorkerDeviceChallengeGrantSchema.parse(
            retryAfter.json().data
          );
          expect(grantAfter.installId).toBe(installId2);
          expect(grantAfter.attemptId).toBe(attemptId2);
          expect(grantAfter.challengeId).not.toBe(oldChallengeId2);
          const oldRow = (
            await selectChallenges(third.bundle.dbContext, {
              challengeId: oldChallengeId2,
            })
          )[0]!;
          expect(oldRow.invalidated_at).not.toBeNull();
          expect(oldRow.consumed_at).toBeNull();

          // 到期组重放旧挑战：不能签发或改变绑定
          const replayOld = await injectRequest(
            third.bundle,
            'POST',
            `${DEVICES_URL}/${installId2}/issue`,
            {
              expectedRevision: 0,
              attemptId: attemptId2,
              intent: 'initial',
              hostname: host2,
              installationProof: {
                challengeId: oldChallengeId2,
                signature: signSigningBytes(key2, oldSigningBytes2),
              },
            },
            desktopToken
          );
          expect(replayOld.statusCode).toBe(409);
          expect(replayOld.json().error.code).toBe(
            WORKER_DEVICE_ERROR_CODES.PAIRING_CHALLENGE_INVALID
          );
          expect(
            await selectBindings(third.bundle.dbContext, installId2)
          ).toHaveLength(0);

          const issuedAfter = await injectRequest(
            third.bundle,
            'POST',
            `${DEVICES_URL}/${grantAfter.installId}/issue`,
            buildInitialIssueBody(grantAfter, key2, host2),
            desktopToken
          );
          expect(issuedAfter.statusCode).toBe(201);
          expect(issuedAfter.json().data.installId).toBe(installId2);
          expect(issuedAfter.json().data.revision).toBe(1);

          // 最终：两笔申请、两份可用绑定、三条挑战（首组已消费；到期组旧挑战失效+新挑战已消费）
          expect(await snapshotCounts(third.bundle.dbContext)).toEqual({
            bindings: 2,
            requests: 2,
            challenges: 3,
          });
          expect(
            await selectBindings(third.bundle.dbContext, originalInstallId)
          ).toHaveLength(1);
          expect(
            await selectBindings(third.bundle.dbContext, installId2)
          ).toHaveLength(1);
          // 旧挑战在绑定签发后再次重放仍然被拒且不改绑定
          const bindingAfter2 = await selectBindings(
            third.bundle.dbContext,
            installId2
          );
          const replayOldAgain = await injectRequest(
            third.bundle,
            'POST',
            `${DEVICES_URL}/${installId2}/issue`,
            {
              expectedRevision: 0,
              attemptId: attemptId2,
              intent: 'initial',
              hostname: host2,
              installationProof: {
                challengeId: oldChallengeId2,
                signature: signSigningBytes(key2, oldSigningBytes2),
              },
            },
            desktopToken
          );
          expect(replayOldAgain.statusCode).toBe(409);
          expect(replayOldAgain.body).not.toContain(
            issuedAfter.json().data.credential
          );
          expect(
            await selectBindings(third.bundle.dbContext, installId2)
          ).toEqual(bindingAfter2);
          evidence('lost-first-challenge-response', {
            droppedResponseStatus: dropped.statusCode,
            beforeExpiryRecoveredSameInstallId:
              grantBefore.installId === originalInstallId,
            beforeExpiryRecoveredSameAttemptId:
              grantBefore.attemptId === originalAttemptId,
            beforeExpiryReusedOriginalChallenge:
              grantBefore.challengeId === originalChallengeId,
            afterExpiryRecoveredSameInstallId: grantAfter.installId === installId2,
            afterExpiryRecoveredSameAttemptId: grantAfter.attemptId === attemptId2,
            afterExpiryNewChallenge: grantAfter.challengeId !== oldChallengeId2,
            oldChallengeReplayStatus: replayOld.statusCode,
            oldChallengeReplayCode: replayOld.json().error.code,
            finalTableCounts: await snapshotCounts(third.bundle.dbContext),
          });
        } finally {
          await closeCurrent();
          await persistent.cleanup();
        }
      },
      180_000
    );
  });
}

if (hasPostgres) {
  describe('M1/S1 Worker 设备配对（PG16.13 真实行锁与并发屏障）', () => {
    it(
      '签发先提交时取消返回已签发裁决；取消先提交时迟到签发被拒且零绑定',
      async () => {
        const fx = await createOwnerFixture(await dispatchDatabaseUrl());
        try {
          // 顺序一：签发事务先持有申请行锁并提交，取消在真实行锁上等待后读到 issued
          const keyA = createInstallKey();
          const hostA = uniqueHostname('并发A');
          const a = await startInitialChallenge(fx, keyA, { hostname: hostA });
          const grantA = expectGrant(a.res);
          const issueBodyA = buildInitialIssueBody(grantA, keyA, hostA);
          const barrierA = armTransactionBarrier(
            fx.bundle.dbContext,
            (sql) =>
              sql.includes('FROM worker_device_pairing_requests r') &&
              sql.includes('r.install_id = $1::uuid') &&
              sql.includes('FOR UPDATE')
          );
          const issuePromiseA = issueRequest(fx, grantA.installId, issueBodyA);
          await barrierA.reached;
          const cancelPromiseA = cancelRequest(fx, {
            clientRequestId: a.input.clientRequestId,
            installationPublicKey: keyA.base64url,
          });
          const lockWaitersA = await observePgLockWaiter(fx.databaseUrl);
          expect(lockWaitersA).toBeGreaterThanOrEqual(1);
          const cancelPendingA = await isStillPending(cancelPromiseA);
          expect(cancelPendingA).toBe(true);
          barrierA.release();
          const issuedA = await issuePromiseA;
          const cancelledOrIssuedA = await cancelPromiseA;
          barrierA.restore();
          expect(issuedA.statusCode).toBe(201);
          const credentialA = issuedA.json().data.credential as string;
          expect(cancelledOrIssuedA.statusCode).toBe(200);
          expect(
            WorkerDeviceCancelDecisionSchema.parse(
              cancelledOrIssuedA.json().data
            )
          ).toEqual({
            status: 'issued',
            clientRequestId: a.input.clientRequestId,
            installId: grantA.installId,
            attemptId: a.input.attemptId,
            revision: 1,
            phase: 'pending',
          });
          expect(cancelledOrIssuedA.body).not.toContain(credentialA);
          expect(
            (await selectRequests(fx.bundle.dbContext, { installId: grantA.installId }))[0]!
              .status
          ).toBe('issued');
          const [bindingA] = await selectBindings(
            fx.bundle.dbContext,
            grantA.installId
          );
          expect(bindingA).toMatchObject({
            revision: 1,
            phase: 'pending',
            hash_hex: sha256Hex(credentialA),
          });

          // 顺序二：取消事务先持有申请行锁并提交，签发在真实行锁上等待后读到 cancelled
          const keyB = createInstallKey();
          const hostB = uniqueHostname('并发B');
          const b = await startInitialChallenge(fx, keyB, { hostname: hostB });
          const grantB = expectGrant(b.res);
          const issueBodyB = buildInitialIssueBody(grantB, keyB, hostB);
          const barrierB = armTransactionBarrier(
            fx.bundle.dbContext,
            (sql) =>
              sql.includes('FROM worker_device_pairing_requests r') &&
              sql.includes('r.client_request_id = $2::uuid') &&
              sql.includes('FOR UPDATE')
          );
          const cancelPromiseB = cancelRequest(fx, {
            clientRequestId: b.input.clientRequestId,
            installationPublicKey: keyB.base64url,
          });
          await barrierB.reached;
          const issuePromiseB = issueRequest(fx, grantB.installId, issueBodyB);
          const lockWaitersB = await observePgLockWaiter(fx.databaseUrl);
          expect(lockWaitersB).toBeGreaterThanOrEqual(1);
          const issuePendingB = await isStillPending(issuePromiseB);
          expect(issuePendingB).toBe(true);
          barrierB.release();
          const cancelResultB = await cancelPromiseB;
          const lateIssueB = await issuePromiseB;
          barrierB.restore();
          expect(cancelResultB.statusCode).toBe(200);
          expect(
            WorkerDeviceCancelDecisionSchema.parse(cancelResultB.json().data)
          ).toEqual({
            status: 'cancelled',
            clientRequestId: b.input.clientRequestId,
            installId: grantB.installId,
            attemptId: b.input.attemptId,
            successor: null,
          });
          expect(lateIssueB.statusCode).toBe(409);
          expect(lateIssueB.json().error.code).toBe(
            WORKER_DEVICE_ERROR_CODES.PAIRING_REQUEST_CANCELLED
          );
          expect(lateIssueB.body).not.toContain('credential');
          expect(
            await selectBindings(fx.bundle.dbContext, grantB.installId)
          ).toHaveLength(0);
          const [challengeB] = await selectChallenges(fx.bundle.dbContext, {
            challengeId: grantB.challengeId,
          });
          expect(challengeB!.invalidated_at).not.toBeNull();
          expect(challengeB!.consumed_at).toBeNull();
          expect(
            (await selectRequests(fx.bundle.dbContext, { installId: grantB.installId }))[0]!
              .status
          ).toBe('cancelled');

          // 取消先提交后才开放唯一后继
          const keySuccessor = createInstallKey();
          const successorHost = uniqueHostname('并发B-new');
          const successor = await startInitialChallenge(fx, keySuccessor, {
            hostname: successorHost,
            previousClientRequestId: b.input.clientRequestId,
          });
          const grantSuccessor = expectGrant(successor.res);
          expect(grantSuccessor.installId).not.toBe(grantB.installId);
          const successorIssued = await issueRequest(
            fx,
            grantSuccessor.installId,
            buildInitialIssueBody(grantSuccessor, keySuccessor, successorHost)
          );
          expect(successorIssued.statusCode).toBe(201);
          expect(
            await selectBindings(fx.bundle.dbContext, grantB.installId)
          ).toHaveLength(0);
          expect(
            await selectBindings(fx.bundle.dbContext, grantSuccessor.installId)
          ).toHaveLength(1);
          evidence('pg16-row-lock-barrier', {
            issueFirstLockWaiters: lockWaitersA,
            issueFirstCancelPendingWhileLocked: cancelPendingA,
            issueFirstIssueStatus: issuedA.statusCode,
            issueFirstCancelDecision: WorkerDeviceCancelDecisionSchema.parse(
              cancelledOrIssuedA.json().data
            ).status,
            cancelFirstLockWaiters: lockWaitersB,
            cancelFirstIssuePendingWhileLocked: issuePendingB,
            cancelFirstCancelDecision: WorkerDeviceCancelDecisionSchema.parse(
              cancelResultB.json().data
            ).status,
            cancelFirstLateIssueStatus: lateIssueB.statusCode,
            cancelFirstLateIssueCode: lateIssueB.json().error.code,
          });
        } finally {
          await fx.cleanup();
        }
      },
      180_000
    );

    it(
      '同 attempt 并发签发仅一份凭证；同键并发首挑战仅一笔申请',
      async () => {
        const fx = await createOwnerFixture(await dispatchDatabaseUrl());
        try {
          // 场景一：同 attempt 并发签发，一个 201 一份凭证，另一个 409 ALREADY_ISSUED 无秘密
          const keyA = createInstallKey();
          const hostA = uniqueHostname('并签A');
          const a = await startInitialChallenge(fx, keyA, { hostname: hostA });
          const grantA = expectGrant(a.res);
          const issueBodyA = buildInitialIssueBody(grantA, keyA, hostA);
          const barrierA = armTransactionBarrier(
            fx.bundle.dbContext,
            (sql) =>
              sql.includes('FROM worker_device_pairing_requests r') &&
              sql.includes('r.install_id = $1::uuid') &&
              sql.includes('FOR UPDATE')
          );
          const issue1 = issueRequest(fx, grantA.installId, issueBodyA);
          await barrierA.reached;
          const issue2 = issueRequest(fx, grantA.installId, issueBodyA);
          const concurrentLockWaiters = await observePgLockWaiter(fx.databaseUrl);
          expect(concurrentLockWaiters).toBeGreaterThanOrEqual(1);
          const secondIssuePending = await isStillPending(issue2);
          expect(secondIssuePending).toBe(true);
          barrierA.release();
          const [res1, res2] = await Promise.all([issue1, issue2]);
          barrierA.restore();
          const results = [res1, res2].sort(
            (left, right) => left.statusCode - right.statusCode
          );
          expect(results[0]!.statusCode).toBe(201);
          expect(results[1]!.statusCode).toBe(409);
          const issuedBody = WorkerDeviceIssueRespSchema.parse(
            results[0]!.json().data
          );
          const credential = issuedBody.credential;
          expect(results[1]!.json()).toMatchObject({
            ok: false,
            error: { code: WORKER_DEVICE_ERROR_CODES.ALREADY_ISSUED },
            revision: 1,
            phase: 'pending',
          });
          expect(results[1]!.body).not.toContain(credential);
          expect(
            results.filter((res) => res.body.includes(credential))
          ).toHaveLength(1);
          const bindingsA = await selectBindings(
            fx.bundle.dbContext,
            grantA.installId
          );
          expect(bindingsA).toHaveLength(1);
          expect(bindingsA[0]).toMatchObject({
            revision: 1,
            phase: 'pending',
            hash_hex: sha256Hex(credential),
          });
          const challengesA = await selectChallenges(fx.bundle.dbContext, {
            installId: grantA.installId,
          });
          expect(challengesA).toHaveLength(1);
          expect(challengesA[0]!.consumed_at).not.toBeNull();
          evidence('pg16-concurrent-issue', {
            lockWaiters: concurrentLockWaiters,
            secondIssuePendingWhileLocked: secondIssuePending,
            statuses: results.map((res) => res.statusCode),
            credentialReturnedInResponses: results.filter((res) =>
              res.body.includes(credential)
            ).length,
            bindingRows: bindingsA.length,
            bindingRevision: bindingsA[0]!.revision,
            consumedChallengeRows: challengesA.filter(
              (row) => row.consumed_at !== null
            ).length,
          });

          // 场景二：同键并发首次挑战，两个请求都在插入前暂停后同时竞争，只落一笔申请/一条挑战
          const keyB = createInstallKey();
          const hostB = uniqueHostname('并首B');
          const clientRequestIdB = randomUUID();
          const attemptIdB = randomUUID();
          const challengeBodyB = {
            purpose: 'initial',
            clientRequestId: clientRequestIdB,
            attemptId: attemptIdB,
            installationPublicKey: keyB.base64url,
            hostname: hostB,
          };
          const barrierB = armTransactionBarrier(
            fx.bundle.dbContext,
            (sql) =>
              sql.includes('FROM worker_device_pairing_requests r') &&
              sql.includes('r.client_request_id = $2::uuid') &&
              sql.includes('FOR UPDATE'),
            2
          );
          const firstChallenge = fx.request(
            'POST',
            `${DEVICES_URL}/challenges`,
            challengeBodyB,
            fx.desktopToken
          );
          const secondChallenge = fx.request(
            'POST',
            `${DEVICES_URL}/challenges`,
            challengeBodyB,
            fx.desktopToken
          );
          // 两个请求都命中屏障、在插入前同时暂停后，一起放行竞争唯一登记
          await barrierB.reached;
          barrierB.release();
          const [firstRes, secondRes] = await Promise.all([
            firstChallenge,
            secondChallenge,
          ]);
          barrierB.restore();
          expect(firstRes.statusCode).toBe(200);
          expect(secondRes.statusCode).toBe(200);
          const firstGrant = WorkerDeviceChallengeGrantSchema.parse(
            firstRes.json().data
          );
          const secondGrant = WorkerDeviceChallengeGrantSchema.parse(
            secondRes.json().data
          );
          expect(secondGrant.installId).toBe(firstGrant.installId);
          expect(secondGrant.attemptId).toBe(attemptIdB);
          expect(firstGrant.attemptId).toBe(attemptIdB);
          expect(secondGrant.challengeId).toBe(firstGrant.challengeId);
          expect(secondGrant.signingBytes).toBe(firstGrant.signingBytes);
          const requestsB = await selectRequests(fx.bundle.dbContext, {
            clientRequestId: clientRequestIdB,
          });
          expect(requestsB).toHaveLength(1);
          const challengesB = await selectChallenges(fx.bundle.dbContext, {
            installId: firstGrant.installId,
          });
          expect(challengesB).toHaveLength(1);
          evidence('pg16-concurrent-first-challenge', {
            firstStatus: firstRes.statusCode,
            secondStatus: secondRes.statusCode,
            sameInstallId: secondGrant.installId === firstGrant.installId,
            sameChallengeId: secondGrant.challengeId === firstGrant.challengeId,
            sameSigningBytes: secondGrant.signingBytes === firstGrant.signingBytes,
            requestRows: requestsB.length,
            challengeRows: challengesB.length,
          });
        } finally {
          await fx.cleanup();
        }
      },
      180_000
    );
  });
}
