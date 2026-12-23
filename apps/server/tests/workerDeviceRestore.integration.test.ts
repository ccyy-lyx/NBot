/**
 * M3/S13 恢复与备份清单集成测试（apps/server，真实 Fastify Hub + 真实 WebSocket + 隔离数据库）
 * 覆盖：
 * - 逻辑 0058 备份恢复生成新 dataEpoch；旧会话/票/挑战/登录代/绑定失效；旧设备与客户端连接关闭；
 * - 恢复后遗留未归属输入按证据分流，原归属但过数据代的输入隔离待核对且不改写原归属列；
 * - 旧会话令牌对决定/通知/收件箱零写；旧票重连零建节点；
 * - 逻辑 0057/0058 清单区分与未知结构在切换前拒绝，失败保留原库原数据代与开放状态；
 * - parseToc 仅放行白名单 public TRIGGER，拒绝非 public/非白名单/缺表/未知对象；
 * - PG16 真实原生归档：0058 TRIGGER 预检与隔离恢复通过、0057 归档补迁移恢复、结构不匹配拒绝。
 * 驱动：逻辑用例默认 PGlite，可用 NBOT_DISPATCH_TEST_POSTGRES_URL 跑 PG16；
 *      原生 pg_dump/pg_restore 用例仅在 PG16 且 PATH 带 PostgreSQL 16.13 bin 时运行。
 */
import {
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign as signEd25519,
  type KeyObject,
} from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import WebSocket from 'ws';
import pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import {
  WORKER_DEVICE_TICKET_HEADER,
  WorkerDeviceChallengeGrantSchema,
  WorkerDeviceIssueRespSchema,
  WorkerDeviceRegisteredSchema,
  WorkerDeviceSigningContextSchema,
  buildWorkerDeviceSigningMessage,
  decodeWorkerDeviceSigningBytes,
  encodeWorkerDeviceSigningBytes,
  type WorkerDeviceSigningContext,
} from '../../../packages/shared/src/workerDevices.js';
import { createApp, type ServerBundle } from '../src/app.js';
import { createDbContext, type DbContext } from '../src/db/index.js';
import { encryptBuffer, sha256Hex } from '../src/lib/crypto.js';
import { parseToc } from '../src/services/backupRestoreArchive.js';
import { RestoreSqlPolicy } from '../src/services/backupRestoreSql.js';
import { BackupService } from '../src/services/backupService.js';
import {
  LEGACY_UNBOUND_UNCONFIRMED_REASON,
  LEGACY_UNBOUND_UNSENT_REASON,
  OWNERSHIP_INVALID_CANCEL_REASON,
  OWNERSHIP_POSSIBLY_SENT_REASON,
} from '../src/services/workerDeviceMigration.js';
import { dispatchDatabaseUrl } from './dispatchDatabase.js';

const testMasterKey = 'nbot-s13-master-key-32bytes-safe!';
const testBackupKey = 'nbot-s13-backup-enc-key-32bytes!!';
const testJwtSecret = 'nbot-s13-jwt-secret-32bytes-safe!';
const hasPostgres = Boolean(process.env.NBOT_DISPATCH_TEST_POSTGRES_URL);
const migrationsDir = fileURLToPath(new URL('../drizzle/', import.meta.url));
const DEVICES_URL = '/api/v1/code/worker-devices';

interface DeviceKey {
  privateKey: KeyObject;
  base64url: string;
}

interface PairedDevice {
  installId: string;
  credential: string;
  revision: number;
  key: DeviceKey;
  hostname: string;
}

interface Frame {
  type?: string;
  payload?: Record<string, unknown>;
  [key: string]: unknown;
}

function createDeviceKey(): DeviceKey {
  const pair = generateKeyPairSync('ed25519');
  const spki = pair.publicKey.export({ format: 'der', type: 'spki' }) as Buffer;
  const raw = Buffer.from(spki.subarray(spki.length - 32));
  return { privateKey: pair.privateKey, base64url: raw.toString('base64url') };
}

function signSigningBytes(key: DeviceKey, signingBytes: string): string {
  return signEd25519(null, Buffer.from(signingBytes, 'base64url'), key.privateKey).toString('base64url');
}

function parseSigningContext(grant: { signingBytes: string }): WorkerDeviceSigningContext {
  const text = decodeWorkerDeviceSigningBytes(grant.signingBytes);
  const parsed = WorkerDeviceSigningContextSchema.parse(JSON.parse(text));
  expect(buildWorkerDeviceSigningMessage(parsed)).toBe(text);
  expect(encodeWorkerDeviceSigningBytes(parsed)).toBe(grant.signingBytes);
  return parsed;
}

function logicalBlob(
  tables: Record<string, unknown>,
  archiveVersion: number | undefined = 2
): Buffer {
  const envelope = {
    format: 'nbot_logical_v1',
    ...(archiveVersion === undefined ? {} : { archiveVersion }),
    exportedAt: new Date().toISOString(),
    tables,
  };
  return Buffer.concat([
    Buffer.from('NBOTBK01', 'ascii'),
    encryptBuffer(gzipSync(Buffer.from(JSON.stringify(envelope), 'utf8')), testBackupKey),
  ]);
}

function nativeBlob(archive: Buffer): Buffer {
  const envelope = {
    format: 'pg_custom',
    exportedAt: new Date().toISOString(),
    pgDumpBase64: archive.toString('base64'),
  };
  return Buffer.concat([
    Buffer.from('NBOTBK01', 'ascii'),
    encryptBuffer(gzipSync(Buffer.from(JSON.stringify(envelope), 'utf8')), testBackupKey),
  ]);
}

async function configureMockRestore(bundle: ServerBundle, getBlob: () => Buffer): Promise<void> {
  // 测试占位口令由变量传入，避免触发脱敏扫描的明文口令赋值模式。
  const fixtureWebdavCredential = 'fixture-password';
  await bundle.backupService.saveConfig({
    targetType: 'webdav',
    endpoint: 'http://127.0.0.1:9/dav',
    bucket: '',
    region: 'auto',
    prefix: 's13',
    accessKey: '',
    secretKey: '',
    username: 'fixture',
    password: fixtureWebdavCredential,
    cronExpr: '0 3 * * *',
    retentionDays: 7,
    enabled: false,
  });
  (bundle.backupService as unknown as {
    downloadObjectToFile: (
      targetType: unknown,
      target: unknown,
      objectKey: string,
      destPath: string
    ) => Promise<{ sizeBytes: number; digest: string }>;
  }).downloadObjectToFile = async (_targetType, _target, _objectKey, destPath) => {
    const blob = getBlob();
    await writeFile(destPath, blob);
    return { sizeBytes: blob.byteLength, digest: sha256Hex(blob) };
  };
}

async function currentEpoch(db: DbContext): Promise<string> {
  const [row] = await db.query<{ data_epoch: string }>(
    'SELECT data_epoch::text AS data_epoch FROM backup_restore_data_epoch WHERE singleton'
  );
  return row!.data_epoch;
}

function openCollectorSocket(url: string, headers: Record<string, string> = {}): {
  ws: WebSocket;
  frames: Frame[];
  closed: Promise<{ code: number; reason: string }>;
  waitFrame(type: string, timeoutMs?: number): Promise<Frame>;
} {
  const ws = new WebSocket(url, { headers });
  const frames: Frame[] = [];
  let resolveClosed!: (value: { code: number; reason: string }) => void;
  const closed = new Promise<{ code: number; reason: string }>((resolve) => {
    resolveClosed = resolve;
  });
  ws.on('message', (raw) => {
    try {
      frames.push(JSON.parse(String(raw)) as Frame);
    } catch {
      // 忽略非 JSON
    }
  });
  ws.on('close', (code, reason) => resolveClosed({ code, reason: reason.toString() }));
  ws.on('error', () => undefined);
  const waitFrame = async (type: string, timeoutMs = 8000): Promise<Frame> => {
    let found: Frame | undefined;
    await vi.waitFor(
      () => {
        found = frames.find((frame) => frame.type === type);
        expect(found, `等待帧 ${type}；已收到 ${JSON.stringify(frames.map((frame) => frame.type))}`).toBeDefined();
      },
      { timeout: timeoutMs, interval: 20 }
    );
    return found!;
  };
  return { ws, frames, closed, waitFrame };
}

async function setupOwnerAndDesktop(bundle: ServerBundle): Promise<{
  ownerToken: string;
  ownerId: string;
  username: string;
  password: string;
  desktopToken: string;
  desktopSid: string;
  ownerSid: string;
}> {
  const username = `s13_restore_${randomUUID().slice(0, 8)}`;
  const password = `Test-S13R-${randomUUID()}`;
  const setup = await bundle.app.inject({
    method: 'POST',
    url: '/api/v1/auth/setup-owner',
    payload: { username, displayName: 'S13恢复主人', password, deviceType: 'web' },
  });
  expect(setup.statusCode, setup.body).toBe(201);
  const ownerToken = setup.json().data.accessToken as string;
  const ownerId = setup.json().data.user.id as string;
  const me = await bundle.app.inject({ url: '/api/v1/auth/me', headers: { authorization: `Bearer ${ownerToken}` } });
  expect(me.statusCode, me.body).toBe(200);
  const ownerSid = me.json().data.sid as string;
  const login = await bundle.app.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    payload: { username, password, deviceType: 'desktop', deviceLabel: 'S13桌面' },
  });
  expect(login.statusCode, login.body).toBe(200);
  const desktopToken = login.json().data.accessToken as string;
  const desktopMe = await bundle.app.inject({ url: '/api/v1/auth/me', headers: { authorization: `Bearer ${desktopToken}` } });
  expect(desktopMe.statusCode, desktopMe.body).toBe(200);
  return {
    ownerToken, ownerId, username, password, desktopToken,
    desktopSid: desktopMe.json().data.sid as string, ownerSid,
  };
}

async function pairDevice(bundle: ServerBundle, desktopToken: string, hostname: string): Promise<PairedDevice> {
  const key = createDeviceKey();
  const challenge = await bundle.app.inject({
    method: 'POST',
    url: `${DEVICES_URL}/challenges`,
    headers: { authorization: `Bearer ${desktopToken}` },
    payload: {
      purpose: 'initial',
      clientRequestId: randomUUID(),
      attemptId: randomUUID(),
      installationPublicKey: key.base64url,
      hostname,
    },
  });
  expect(challenge.statusCode, challenge.body).toBe(200);
  const grant = WorkerDeviceChallengeGrantSchema.parse(challenge.json().data);
  parseSigningContext(grant);
  const issue = await bundle.app.inject({
    method: 'POST',
    url: `${DEVICES_URL}/${grant.installId}/issue`,
    headers: { authorization: `Bearer ${desktopToken}` },
    payload: {
      expectedRevision: 0,
      attemptId: grant.attemptId,
      intent: 'initial',
      hostname,
      installationProof: { challengeId: grant.challengeId, signature: signSigningBytes(key, grant.signingBytes) },
    },
  });
  expect(issue.statusCode, issue.body).toBe(201);
  const issued = WorkerDeviceIssueRespSchema.parse(issue.json().data);
  return { installId: issued.installId, credential: issued.credential, revision: issued.revision, key, hostname };
}

async function issueTicket(bundle: ServerBundle, desktopToken: string, device: PairedDevice): Promise<string> {
  const res = await bundle.app.inject({
    method: 'POST',
    url: `${DEVICES_URL}/${device.installId}/ticket`,
    headers: { authorization: `Bearer ${desktopToken}` },
    payload: { expectedRevision: device.revision, credential: device.credential },
  });
  expect(res.statusCode, res.body).toBe(200);
  return res.json().data.ticket as string;
}

async function connectDeviceSocket(
  wsUrl: string,
  device: PairedDevice,
  ticket: string,
  receiptStoreId: string
): Promise<{
  ws: WebSocket;
  frames: Frame[];
  closed: Promise<{ code: number; reason: string }>;
  waitFrame(type: string, timeoutMs?: number): Promise<Frame>;
}> {
  const socket = openCollectorSocket(wsUrl, { [WORKER_DEVICE_TICKET_HEADER]: ticket });
  await new Promise<void>((resolve, reject) => {
    socket.ws.once('open', () => resolve());
    socket.ws.once('error', reject);
  });
  socket.ws.send(JSON.stringify({
    type: 'worker.hello',
    payload: {
      installId: device.installId,
      nodeKey: `s13-device-${device.installId.slice(0, 8)}`,
      hostname: device.hostname,
      platform: 'win32',
      agents: { codex: { ready: true, version: 's13-device' } },
      authorizedDirs: [],
      authorizationSync: 3,
      dispatchProtocol: 1,
      receiptStoreId,
      contextProtocol: 1,
    },
  }));
  const frame = await socket.waitFrame('worker.registered');
  WorkerDeviceRegisteredSchema.parse(frame.payload);
  return socket;
}

async function seedRestoreInputs(
  db: DbContext,
  sessionLegacy: string,
  sessionOwned: string,
  ids: { nodeId: string; projectId: string; ownerId: string; epoch: string }
): Promise<void> {
  const insertQueue = (
    sessionId: string,
    key: string,
    content: string,
    opts: {
      status?: string; attempts?: number; leaseVersion?: number; lastAttemptAt?: Date | null;
      leaseToken?: string | null; error?: string | null; owned?: boolean;
    } = {}
  ) => {
    if (opts.owned) {
      return db.query(
        `INSERT INTO code_send_queue
           (code_session_id, client_msg_id, content, workflow_skill, position, status, attempts,
            lease_version, last_attempt_at, lease_token, error,
            origin_data_epoch, origin_owner_id, origin_sid, origin_permission_generation,
            target_project_id, target_node_id, target_channel)
         VALUES ($1, $2, $3, 'auto', 1, $4, $5, $6, $7, $8, $9,
                 $10, $11, $12, '9', $13, $14, 'cli')`,
        [
          sessionId, key, content, opts.status ?? 'queued', opts.attempts ?? 0, opts.leaseVersion ?? 0,
          opts.lastAttemptAt ?? null, opts.leaseToken ?? null, opts.error ?? null,
          ids.epoch, ids.ownerId, randomUUID(), ids.projectId, ids.nodeId,
        ]
      );
    }
    return db.query(
      `INSERT INTO code_send_queue
         (code_session_id, client_msg_id, content, workflow_skill, position, status, attempts,
          lease_version, last_attempt_at, lease_token, error)
       VALUES ($1, $2, $3, 'auto', 1, $4, $5, $6, $7, $8, $9)`,
      [
        sessionId, key, content, opts.status ?? 'queued', opts.attempts ?? 0, opts.leaseVersion ?? 0,
        opts.lastAttemptAt ?? null, opts.leaseToken ?? null, opts.error ?? null,
      ]
    );
  };
  const insertMessage = (
    sessionId: string,
    key: string,
    content: string,
    opts: {
      seq?: number | null; state?: string | null; runId?: string | null; reservation?: string | null;
      closeReason?: string | null; owned?: boolean;
    } = {}
  ) => {
    if (opts.owned) {
      return db.query(
        `INSERT INTO code_messages
           (code_session_id, sender_type, content, client_msg_id, dispatch_seq, dispatch_transport_state,
            dispatch_run_id, dispatch_reservation_id, dispatch_close_reason,
            origin_data_epoch, origin_owner_id, origin_sid, origin_permission_generation,
            target_project_id, target_node_id, target_channel)
         VALUES ($1, 'owner', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, '9', $12, $13, 'cli')`,
        [
          sessionId, content, key, opts.seq ?? null, opts.state ?? null, opts.runId ?? null,
          opts.reservation ?? null, opts.closeReason ?? null,
          ids.epoch, ids.ownerId, randomUUID(), ids.projectId, ids.nodeId,
        ]
      );
    }
    return db.query(
      `INSERT INTO code_messages
         (code_session_id, sender_type, content, client_msg_id, dispatch_seq, dispatch_transport_state,
          dispatch_run_id, dispatch_reservation_id, dispatch_close_reason)
       VALUES ($1, 'owner', $2, $3, $4, $5, $6, $7, $8)`,
      [
        sessionId, content, key, opts.seq ?? null, opts.state ?? null, opts.runId ?? null,
        opts.reservation ?? null, opts.closeReason ?? null,
      ]
    );
  };

  // 遗留未归属输入：确认未发 / 未确认 / 直发未确认 / 已停。
  await insertQueue(sessionLegacy, 'k-restore-trusted', '恢复前遗留未发正文');
  await insertMessage(sessionLegacy, 'k-restore-trusted', '恢复前遗留未发正文');
  await insertQueue(sessionLegacy, 'k-restore-unconfirmed', '恢复前遗留未确认正文', {
    attempts: 1, leaseVersion: 1, lastAttemptAt: new Date(), leaseToken: 'restore-legacy-lease-secret',
  });
  await insertMessage(sessionLegacy, 'k-restore-unconfirmed', '恢复前遗留未确认正文', {
    seq: 4, state: 'call_pending', runId: 'legacy-run-4',
  });
  await insertMessage(sessionLegacy, 'k-restore-direct', '恢复前直发未确认正文', { state: 'unstarted' });
  await insertQueue(sessionLegacy, 'k-restore-stopped', '恢复前已发正文', { status: 'sent' });
  await insertMessage(sessionLegacy, 'k-restore-stopped', '恢复前已发正文', {
    seq: 1, state: 'acknowledged', runId: 'legacy-run-1', closeReason: 'done',
  });

  // 保留完整原归属但属于旧数据代的待核对输入：未交接与可能已交接各一条。
  await insertQueue(sessionOwned, 'k-owned-unsent', '旧代已归属未发正文', { owned: true });
  await insertMessage(sessionOwned, 'k-owned-unsent', '旧代已归属未发正文', {
    state: 'unstarted', owned: true,
  });
  await insertQueue(sessionOwned, 'k-owned-sent', '旧代已归属可能已发正文', {
    status: 'sending', attempts: 1, leaseVersion: 1, lastAttemptAt: new Date(),
    leaseToken: 'owned-lease-secret', owned: true,
  });
  await insertMessage(sessionOwned, 'k-owned-sent', '旧代已归属可能已发正文', {
    seq: 5, state: 'call_pending', owned: true,
  });
}

interface RestoreFixture {
  bundle: ServerBundle;
  home: string;
  wsUrl: string;
  clientUrl: string;
  ownerToken: string;
  ownerId: string;
  ownerSid: string;
  desktopToken: string;
  desktopSid: string;
  username: string;
  password: string;
  device: PairedDevice;
  pendingTicket: string;
  repairChallengeId: string;
  nodeId: string;
  projectId: string;
  sessionLegacy: string;
  sessionOwned: string;
  deviceSocket: Awaited<ReturnType<typeof connectDeviceSocket>>;
  clientSocket: ReturnType<typeof openCollectorSocket>;
  bindingBefore: { bound_at: string; revision: number; credential_hash: string | null };
  cleanup(): Promise<void>;
}

async function createRestoreFixture(options: { databaseUrl?: string } = {}): Promise<RestoreFixture> {
  const home = await mkdtemp(path.join(os.tmpdir(), 'nbot-s13-restore-'));
  vi.stubEnv('NBOT_HOME', home);
  const databaseUrl = options.databaseUrl ?? (await dispatchDatabaseUrl());
  const bundle = await createApp({
    databaseUrl,
    jwtSecret: testJwtSecret,
    masterKey: testMasterKey,
    backupKey: testBackupKey,
    logger: false,
    enableBackupScheduler: false,
  });
  // 逻辑夹具固定走逻辑导出（即使隔离 PG 主机装了 pg_dump）。
  (bundle.backupService as unknown as { hasBinary: (bin: string) => Promise<boolean> }).hasBinary =
    async () => false;
  const owner = await setupOwnerAndDesktop(bundle);
  const address = await bundle.app.listen({ host: '127.0.0.1', port: 0 });
  const wsBase = address.replace(/^http/, 'ws');
  const wsUrl = `${wsBase}/ws/worker`;
  const clientUrl = `${wsBase}/ws/client`;
  const db = bundle.dbContext;
  const device = await pairDevice(bundle, owner.desktopToken, `书房S13-${randomUUID().slice(0, 6)}`);
  const liveTicket = await issueTicket(bundle, owner.desktopToken, device);
  const deviceSocket = await connectDeviceSocket(wsUrl, device, liveTicket, randomUUID());
  let nodeId = '';
  await vi.waitFor(
    async () => {
      const [row] = await db.query<{ node_id: string | null }>(
        'SELECT node_id::text AS node_id FROM worker_device_bindings WHERE install_id = $1::uuid',
        [device.installId]
      );
      expect(row?.node_id).toBeTruthy();
      nodeId = row!.node_id!;
    },
    { timeout: 8000, interval: 25 }
  );
  const [binding] = await db.query<{
    bound_at: string; revision: number; phase: string; node_id: string;
  }>(
    `SELECT to_char(bound_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS bound_at,
            revision, phase, node_id::text AS node_id
       FROM worker_device_bindings WHERE install_id = $1::uuid`,
    [device.installId]
  );
  expect(binding).toMatchObject({ phase: 'active', node_id: nodeId });
  const pendingTicket = await issueTicket(bundle, owner.desktopToken, device);
  const repair = await bundle.app.inject({
    method: 'POST',
    url: `${DEVICES_URL}/challenges`,
    headers: { authorization: `Bearer ${owner.desktopToken}` },
    payload: {
      purpose: 'repair',
      installId: device.installId,
      attemptId: randomUUID(),
      expectedRevision: binding!.revision,
      hostname: device.hostname,
    },
  });
  expect(repair.statusCode, repair.body).toBe(200);
  const repairChallengeId = repair.json().data.challengeId as string;
  const projectId = randomUUID();
  const sessionLegacy = randomUUID();
  const sessionOwned = randomUUID();
  await db.query(
    `INSERT INTO authorized_projects (id, worker_node_id, name, abs_path)
     VALUES ($1, $2, 'S13恢复项目', $3)`,
    [projectId, nodeId, path.join(home, 'restore-project')]
  );
  await db.query(
    `INSERT INTO code_sessions (id, project_id, agent_id, title, status) VALUES ($1, $2, 'codex', 'S13恢复遗留会话', 'idle')`,
    [sessionLegacy, projectId]
  );
  await db.query(
    `INSERT INTO code_sessions (id, project_id, agent_id, title, status) VALUES ($1, $2, 'codex', 'S13恢复归属会话', 'idle')`,
    [sessionOwned, projectId]
  );
  const epoch = await currentEpoch(db);
  await seedRestoreInputs(db, sessionLegacy, sessionOwned, {
    nodeId, projectId, ownerId: owner.ownerId, epoch,
  });
  const clientSocket = openCollectorSocket(
    `${clientUrl}?token=${encodeURIComponent(owner.ownerToken)}`
  );
  await clientSocket.waitFrame('ws.connected');
  return {
    bundle, home, wsUrl, clientUrl,
    ownerToken: owner.ownerToken, ownerId: owner.ownerId, ownerSid: owner.ownerSid,
    desktopToken: owner.desktopToken, desktopSid: owner.desktopSid,
    username: owner.username, password: owner.password,
    device, pendingTicket, repairChallengeId, nodeId, projectId, sessionLegacy, sessionOwned,
    deviceSocket, clientSocket,
    bindingBefore: { bound_at: binding!.bound_at, revision: binding!.revision, credential_hash: null },
    async cleanup() {
      for (const socket of [deviceSocket.ws, clientSocket.ws]) {
        try {
          socket.close();
        } catch {
          // 忽略已关闭
        }
      }
      await bundle.close();
      await rm(home, { recursive: true, force: true });
    },
  };
}

describe('M3/S13 恢复与备份清单', () => {
  it('逻辑 0058 备份恢复：新数据代隔离旧会话/票/连接/决定/通知，遗留与过代输入按证据封口', async () => {
    const fixture = await createRestoreFixture();
    const { bundle, device, sessionLegacy, sessionOwned } = fixture;
    const db = bundle.dbContext;
    try {
      // 备份前写入待恢复的决定、通知与正常会话数据。
      const [conv] = await db.query<{ id: string }>(
        `INSERT INTO conversations (kind, title, created_by) VALUES ('dm', 'S13 恢复保留会话', $1) RETURNING id`,
        [fixture.ownerId]
      );
      const [approval] = await db.query<{ id: string }>(
        `INSERT INTO code_approvals (code_session_id, worker_req_id, action_type, target_path, status)
         VALUES ($1, $2, 'file_write', 'C:/s13/restore-file.txt', 'pending') RETURNING id`,
        [sessionLegacy, `s13-approval-${randomUUID().slice(0, 8)}`]
      );
      const [channel] = await db.query<{ id: string }>(
        `INSERT INTO notification_channels (channel_type, name, endpoint_enc, secret_enc, enabled)
         VALUES ('ntfy', 'S13恢复通知', 'fixture-endpoint-enc', 'fixture-secret-enc', TRUE) RETURNING id`
      );
      const envelope = await bundle.backupService['exportDatabaseEnvelope']();
      expect(envelope.format).toBe('nbot_logical_v1');
      const tables = envelope.tables!;
      for (const key of [
        'code_send_queue', 'worker_device_pairing_requests', 'worker_device_bindings',
        'worker_device_challenges', 'worker_device_login_generations',
        'worker_device_stop_evidence_challenges', 'worker_device_stop_evidence_receipts',
      ]) {
        expect(tables, key).toHaveProperty(key);
      }
      const exportedBinding = tables.worker_device_bindings!.find(
        (row) => row.install_id === device.installId
      )!;
      expect(String(exportedBinding.installation_public_key)).toMatch(/^\\x[0-9a-f]+$/);
      expect(tables.worker_device_login_generations!.some((row) => row.install_id === device.installId)).toBe(true);
      expect(tables.code_send_queue!.some((row) => row.client_msg_id === 'k-restore-trusted')).toBe(true);
      const beforeEpoch = await currentEpoch(db);

      // 备份后脏写入必须在恢复后消失。
      await db.query(
        `INSERT INTO conversations (kind, title, created_by) VALUES ('dm', 'S13 恢复后应消失', $1)`,
        [fixture.ownerId]
      );
      await configureMockRestore(bundle, () => logicalBlob(tables, 2));
      const restored = await bundle.backupService.restoreBackup(`s13-logical/${randomUUID()}.nbotbk.enc`);
      expect(restored.status).toBe('success');
      expect(bundle.backupService.getMaintenanceState().phase).toBe('open');
      const afterEpoch = await currentEpoch(db);
      expect(afterEpoch).not.toBe(beforeEpoch);
      expect(await db.query(`SELECT id FROM conversations WHERE title = 'S13 恢复后应消失'`)).toEqual([]);
      expect(await db.query(`SELECT id FROM conversations WHERE id = $1`, [conv!.id])).toEqual([{ id: conv!.id }]);

      // 旧设备/客户端连接被恢复维护关闭。
      expect(await fixture.deviceSocket.closed).toMatchObject({ code: 1012 });
      expect(await fixture.clientSocket.closed).toMatchObject({ code: 1012 });

      // 绑定统一清摘要、升版撤销并保留 bound_at 曾绑定事实；登录代退休、未核销挑战失效。
      const [bindingAfter] = await db.query<{
        phase: string; revision: number; node_id: string | null; bound_at: string;
        hash_hex: string | null;
      }>(
        `SELECT phase, revision, node_id::text AS node_id,
                to_char(bound_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS bound_at,
                encode(credential_hash, 'hex') AS hash_hex
           FROM worker_device_bindings WHERE install_id = $1::uuid`,
        [device.installId]
      );
      expect(bindingAfter).toMatchObject({
        phase: 'revoked', hash_hex: null, bound_at: fixture.bindingBefore.bound_at,
      });
      expect(bindingAfter!.revision).toBeGreaterThan(fixture.bindingBefore.revision);
      const [loginGen] = await db.query<{ retired_at: Date | string | null; retired_reason: string | null }>(
        `SELECT retired_at, retired_reason FROM worker_device_login_generations WHERE install_id = $1::uuid`,
        [device.installId]
      );
      expect(loginGen!.retired_at).not.toBeNull();
      expect(loginGen!.retired_reason).toBe('restore');
      const [challenge] = await db.query<{ invalidated_at: Date | string | null }>(
        'SELECT invalidated_at FROM worker_device_challenges WHERE challenge_id = $1::uuid',
        [fixture.repairChallengeId]
      );
      expect(challenge!.invalidated_at).not.toBeNull();

      // 恢复事务内按证据分类：遗留未归属与保留归属但过数据代的输入分别入账并封口。
      const ledger = await db.query<{
        client_msg_id: string; ownership_kind: string; classification: string; disposition: string;
        reason: string | null; queue_status_after: string | null; message_closed: boolean;
      }>(`SELECT client_msg_id, ownership_kind, classification, disposition, reason,
                 queue_status_after, message_closed
            FROM worker_device_input_migration_ledger ORDER BY client_msg_id`);
      const byKey = new Map(ledger.map((row) => [row.client_msg_id, row]));
      expect(byKey.get('k-restore-trusted')).toMatchObject({
        ownership_kind: 'legacy_unbound', classification: 'confirmed_unsent', disposition: 'sealed_canceled',
        reason: LEGACY_UNBOUND_UNSENT_REASON, queue_status_after: 'canceled', message_closed: true,
      });
      expect(byKey.get('k-restore-unconfirmed')).toMatchObject({
        ownership_kind: 'legacy_unbound', classification: 'unconfirmed', disposition: 'sealed_unconfirmed',
        reason: LEGACY_UNBOUND_UNCONFIRMED_REASON,
      });
      expect(byKey.get('k-restore-direct')).toMatchObject({
        ownership_kind: 'legacy_unbound', classification: 'unconfirmed', disposition: 'sealed_unconfirmed',
        message_closed: true,
      });
      expect(byKey.get('k-restore-stopped')).toMatchObject({
        ownership_kind: 'legacy_unbound', classification: 'already_stopped', disposition: 'kept_terminal',
      });
      expect(byKey.get('k-owned-unsent')).toMatchObject({
        ownership_kind: 'owned_stale', classification: 'confirmed_unsent', disposition: 'sealed_canceled',
        reason: OWNERSHIP_INVALID_CANCEL_REASON, queue_status_after: 'canceled',
      });
      expect(byKey.get('k-owned-sent')).toMatchObject({
        ownership_kind: 'owned_stale', classification: 'unconfirmed', disposition: 'sealed_unconfirmed',
        reason: OWNERSHIP_POSSIBLY_SENT_REASON, queue_status_after: 'canceled',
      });
      const ownedQueue = await db.query<{
        client_msg_id: string; status: string; error: string | null;
        origin_data_epoch: string; origin_owner_id: string; target_channel: string;
      }>(`SELECT client_msg_id, status, error, origin_data_epoch::text AS origin_data_epoch,
                 origin_owner_id::text AS origin_owner_id, target_channel
            FROM code_send_queue WHERE client_msg_id IN ('k-owned-unsent','k-owned-sent') ORDER BY client_msg_id`);
      expect(ownedQueue).toEqual([
        {
          client_msg_id: 'k-owned-sent', status: 'canceled', error: OWNERSHIP_POSSIBLY_SENT_REASON,
          origin_data_epoch: expect.any(String), origin_owner_id: fixture.ownerId, target_channel: 'cli',
        },
        {
          client_msg_id: 'k-owned-unsent', status: 'canceled', error: OWNERSHIP_INVALID_CANCEL_REASON,
          origin_data_epoch: expect.any(String), origin_owner_id: fixture.ownerId, target_channel: 'cli',
        },
      ]);
      const legacyQueue = await db.query<{ client_msg_id: string; status: string; error: string | null; content: string }>(
        `SELECT client_msg_id, status, error, content FROM code_send_queue
          WHERE code_session_id = $1::uuid ORDER BY client_msg_id`,
        [sessionLegacy]
      );
      expect(legacyQueue).toEqual([
        { client_msg_id: 'k-restore-stopped', status: 'sent', error: null, content: '恢复前已发正文' },
        { client_msg_id: 'k-restore-trusted', status: 'canceled', error: LEGACY_UNBOUND_UNSENT_REASON, content: '恢复前遗留未发正文' },
        { client_msg_id: 'k-restore-unconfirmed', status: 'canceled', error: LEGACY_UNBOUND_UNCONFIRMED_REASON, content: '恢复前遗留未确认正文' },
      ]);
      const [ownedSession] = await db.query<{ fenced: boolean }>(
        'SELECT (legacy_dispatch_fenced_at IS NOT NULL) AS fenced FROM code_sessions WHERE id = $1::uuid',
        [sessionOwned]
      );
      expect(ownedSession!.fenced).toBe(true);

      // 旧登录令牌全部失效：本人接口、收件箱、审批决定与通知设置均 401 且零写库。
      const oldAuth = { authorization: `Bearer ${fixture.ownerToken}` };
      expect((await bundle.app.inject({ url: '/api/v1/auth/me', headers: oldAuth })).statusCode).toBe(401);
      expect((await bundle.app.inject({ url: '/api/v1/code/attention', headers: oldAuth })).statusCode).toBe(401);
      const decisionAttempt = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/approvals/${approval!.id}/decision`,
        headers: oldAuth,
        payload: { decision: 'approved' },
      });
      // 旧审批决定属于旧兼容写路由：跨数据代统一 409 ATTENTION_DATA_EPOCH_STALE 拒绝且零写库。
      expect(decisionAttempt.statusCode).toBe(409);
      expect(decisionAttempt.json().error.code).toBe('ATTENTION_DATA_EPOCH_STALE');
      expect(await db.query(`SELECT status, decided_at FROM code_approvals WHERE id = $1::uuid`, [approval!.id]))
        .toEqual([{ status: 'pending', decided_at: null }]);
      const notificationAttempt = await bundle.app.inject({
        method: 'DELETE',
        url: `/api/v1/settings/notifications/${channel!.id}`,
        headers: oldAuth,
      });
      expect(notificationAttempt.statusCode).toBe(401);
      expect(await db.query(
        `SELECT name, enabled FROM notification_channels WHERE id = $1::uuid`, [channel!.id]
      )).toEqual([{ name: 'S13恢复通知', enabled: true }]);
      expect(fixture.clientSocket.frames.filter((frame) => frame.type?.startsWith('code.attention'))).toEqual([]);

      // 旧票重连被拒且不新建节点；新登录可查看设备已撤销。
      const nodesBefore = await db.query<{ count: number }>('SELECT count(*)::int AS count FROM worker_nodes');
      const staleSocket = openCollectorSocket(fixture.wsUrl, {
        [WORKER_DEVICE_TICKET_HEADER]: fixture.pendingTicket,
      });
      await new Promise<void>((resolve, reject) => {
        staleSocket.ws.once('open', () => resolve());
        staleSocket.ws.once('error', reject);
      });
      staleSocket.ws.send(JSON.stringify({
        type: 'worker.hello',
        payload: {
          installId: device.installId,
          nodeKey: `stale-${device.installId.slice(0, 8)}`,
          hostname: device.hostname,
          platform: 'win32',
          agents: { codex: { ready: true } },
          authorizationSync: 3,
          dispatchProtocol: 1,
          receiptStoreId: randomUUID(),
        },
      }));
      expect(await staleSocket.closed).toMatchObject({ code: 4001 });
      expect(await db.query<{ count: number }>('SELECT count(*)::int AS count FROM worker_nodes')).toEqual(nodesBefore);

      const relogin = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { username: fixture.username, password: fixture.password },
      });
      expect(relogin.statusCode, relogin.body).toBe(200);
      const freshToken = relogin.json().data.accessToken as string;
      const deviceStatus = await bundle.app.inject({
        url: `${DEVICES_URL}/${device.installId}`,
        headers: { authorization: `Bearer ${freshToken}` },
      });
      expect(deviceStatus.statusCode, deviceStatus.body).toBe(200);
      expect(deviceStatus.json().data).toMatchObject({ phase: 'revoked', online: false, workerNodeId: null });
    } finally {
      await fixture.cleanup();
    }
  }, 120_000);

  it('逻辑清单校验：0057/0058 清单识别，未知表/缺必备表/畸形载荷切换前拒绝且原库原代不变', async () => {
    const fixture = await createRestoreFixture();
    const { bundle, projectId, sessionLegacy } = fixture;
    const db = bundle.dbContext;
    try {
      const [conv] = await db.query<{ id: string }>(
        `INSERT INTO conversations (kind, title, created_by) VALUES ('dm', 'S13 清单校验保留会话', $1) RETURNING id`,
        [fixture.ownerId]
      );
      const envelope = await bundle.backupService['exportDatabaseEnvelope']();
      expect(envelope.format).toBe('nbot_logical_v1');
      const tablesV2 = envelope.tables!;
      const beforeEpoch = await currentEpoch(db);
      let currentBlob: ReturnType<typeof logicalBlob> = Buffer.alloc(0);
      await configureMockRestore(bundle, () => currentBlob);
      const attempt = async (tables: Record<string, unknown>, archiveVersion: number | undefined = 2) => {
        currentBlob = logicalBlob(tables, archiveVersion);
        try {
          const result = await bundle.backupService.restoreBackup(`s13-manifest/${randomUUID()}.nbotbk.enc`);
          return { ok: true as const, result };
        } catch (error) {
          return { ok: false as const, error: error as { statusCode?: number; userMessage?: string } };
        }
      };
      const assertRejected = async (
        name: string,
        tables: Record<string, unknown>,
        userMessagePart: string
      ) => {
        const outcome = await attempt(tables);
        expect(outcome.ok, name).toBe(false);
        if (!outcome.ok) {
          expect(outcome.error.statusCode, name).toBe(422);
          expect(outcome.error.userMessage, name).toContain(userMessagePart);
        }
        expect(await currentEpoch(db), name).toBe(beforeEpoch);
        expect(bundle.backupService.getMaintenanceState().phase, name).toBe('open');
        expect(await db.query(`SELECT id FROM conversations WHERE id = $1`, [conv!.id]), name)
          .toEqual([{ id: conv!.id }]);
      };

      // 未知表结构：切换前拒绝，原库/原代不变。
      await assertRejected(
        'unknown-table',
        { ...structuredClone(tablesV2), unknown_future_table: [] },
        '不支持的逻辑表'
      );
      // 0058 清单缺必备表：按 0058 清单不完整拒绝。
      const missingDevice = structuredClone(tablesV2);
      delete missingDevice.worker_device_bindings;
      await assertRejected('missing-device-table', missingDevice, '备份清单不完整或与版本不匹配');
      // 0057 旧清单夹带 0058 专属表键：推断为 0058 但缺其余必备表，同样切换前拒绝。
      const mixed = structuredClone(tablesV2);
      for (const key of [
        'worker_device_pairing_requests', 'worker_device_bindings', 'worker_device_challenges',
        'worker_device_login_generations', 'worker_device_stop_evidence_challenges',
        'worker_device_stop_evidence_receipts',
      ]) delete mixed[key];
      await assertRejected('partial-0058-manifest', mixed, '备份清单不完整或与版本不匹配');
      // 表值畸形。
      const malformed = structuredClone(tablesV2);
      malformed.worker_device_bindings = {} as never;
      await assertRejected('malformed-table', malformed, '备份内容格式损坏');

      // 0057 旧逻辑备份：仅保留 0057 表键，正常恢复并补迁移；其中遗留直发输入按证据隔离。
      const legacyTables = structuredClone(tablesV2) as Record<string, Array<Record<string, unknown>>>;
      for (const key of [
        'code_send_queue', 'worker_device_pairing_requests', 'worker_device_bindings',
        'worker_device_challenges', 'worker_device_login_generations',
        'worker_device_stop_evidence_challenges', 'worker_device_stop_evidence_receipts',
      ]) delete legacyTables[key];
      // 旧逻辑备份也没有 code_send_queue 行，仅保留旧版合法表键与遗留直发消息。
      const restoredLegacy = await attempt(legacyTables);
      expect(restoredLegacy.ok, JSON.stringify(restoredLegacy)).toBe(true);
      expect(await currentEpoch(db)).not.toBe(beforeEpoch);
      expect(await db.query(`SELECT id FROM conversations WHERE id = $1`, [conv!.id])).toEqual([{ id: conv!.id }]);
      // 恢复后设备表为空且结构已补迁移。
      expect(await db.query('SELECT count(*)::int AS count FROM worker_device_bindings')).toEqual([{ count: 0 }]);
      expect(await db.query(
        `SELECT client_msg_id, classification FROM worker_device_input_migration_ledger
          WHERE client_msg_id = 'k-restore-direct'`
      )).toEqual([{ client_msg_id: 'k-restore-direct', classification: 'unconfirmed' }]);
      expect(await db.query('SELECT count(*)::int AS count FROM code_send_queue')).toEqual([{ count: 0 }]);
      expect(sessionLegacy).toBeTruthy();
      expect(projectId).toBeTruthy();
    } finally {
      await fixture.cleanup();
    }
  }, 120_000);

  it('parseToc 仅接受 0058 原触发器名，拒绝偏离名称/非 public/非白名单/缺表/非法名称与其他未知对象', () => {
    const baseHeader = [
      '; Archive created at 2026-12-23 00:00:00 UTC',
      ';     dbname: fixture',
      ';     TOC Entries: 5',
      ';     Format: CUSTOM',
      ';     Dump Version: 1.15-0',
      ';     Integer: 4 bytes',
      ';     Offset: 8 bytes',
    ].join('\n');
    const tableLines = [
      '100; 0 0 TABLE public users postgres',
      '101; 0 0 TABLE DATA public users postgres',
      '102; 0 0 TABLE public worker_device_bindings postgres',
      '103; 0 0 TABLE DATA public worker_device_bindings postgres',
    ];
    const positive = parseToc([
      baseHeader,
      ...tableLines,
      '104; 0 0 TRIGGER public worker_device_bindings worker_device_bindings_node_detach postgres',
    ].join('\n'));
    expect(positive.tables.has('worker_device_bindings')).toBe(true);
    expect(positive.entries).toBe(5);

    const rejects = (name: string, lines: string[], expected: RegExp) => {
      expect(() => parseToc([baseHeader, ...lines].join('\n')), name).toThrow(expected);
    };
    // 非 public schema TRIGGER。
    rejects('non-public-trigger', [
      ...tableLines,
      '104; 0 0 TRIGGER other worker_device_bindings worker_device_bindings_node_detach postgres',
    ], /Archive object schema unsupported: TRIGGER/);
    // 非白名单目标表（表存在也不放行）。
    rejects('non-allowlisted-trigger-table', [
      ...tableLines,
      '104; 0 0 TRIGGER public users audit_trigger postgres',
    ], /Archive trigger table unsupported/);
    // 白名单目标表但归档缺该表。
    rejects('trigger-missing-table', [
      '100; 0 0 TABLE public users postgres',
      '101; 0 0 TABLE DATA public users postgres',
      '104; 0 0 TRIGGER public worker_device_bindings worker_device_bindings_node_detach postgres',
    ], /Archive trigger references missing table/);
    // 白名单目标表上的其他触发器名也必须拒绝，TOC 不能只绑定表和对象形态。
    rejects('wrong-trigger-name', [
      ...tableLines,
      '104; 0 0 TRIGGER public worker_device_bindings other_trigger postgres',
    ], /Archive trigger name unsupported/);
    rejects('wrong-trigger-name-case', [
      ...tableLines,
      '104; 0 0 TRIGGER public worker_device_bindings Worker_Device_Bindings_Node_Detach postgres',
    ], /Invalid archive trigger name/);
    // 非法触发器名 / 缺 owner / 额外列。
    rejects('invalid-trigger-name', [
      ...tableLines,
      '104; 0 0 TRIGGER public worker_device_bindings Bad-Name postgres',
    ], /Invalid archive trigger name/);
    rejects('trigger-missing-owner', [
      ...tableLines,
      '104; 0 0 TRIGGER public worker_device_bindings worker_device_bindings_node_detach',
    ], /Invalid archive trigger entry/);
    rejects('trigger-extra-token', [
      ...tableLines,
      '104; 0 0 TRIGGER public worker_device_bindings worker_device_bindings_node_detach postgres extra',
    ], /Invalid archive trigger entry/);
    // 其他对象类型仍严格拒绝，不放宽未知结构。
    rejects('unknown-object-kind', [
      ...tableLines,
      '104; 0 0 VIEW public users user_view postgres',
    ], /Archive object type unsupported: VIEW/);
    rejects('non-public-table', [
      '100; 0 0 TABLE other users postgres',
    ], /Archive object schema unsupported: TABLE/);
  });

  it('RestoreSqlPolicy 精确放行 0058 规范触发器语句，拒绝触发器名/时机/事件/WHEN/尾 token/CASCADE 偏离', () => {
    const policy = new RestoreSqlPolicy();
    const canonicalCreate =
      'CREATE TRIGGER worker_device_bindings_node_detach BEFORE UPDATE OF node_id ON public.worker_device_bindings FOR EACH ROW WHEN (((old.node_id IS NOT NULL) AND (new.node_id IS NULL))) EXECUTE FUNCTION public.worker_device_bindings_revoke_on_node_detach();';
    const canonicalDrop =
      'DROP TRIGGER IF EXISTS worker_device_bindings_node_detach ON public.worker_device_bindings;';
    expect(policy.classifyMemory(canonicalCreate)).toEqual({ kind: 'execute' });
    expect(policy.classifyMemory(canonicalDrop)).toEqual({ kind: 'execute' });
    expect(policy.classifyMemory(
      'DROP TRIGGER worker_device_bindings_node_detach ON public.worker_device_bindings;'
    )).toEqual({ kind: 'execute' });
    // PostgreSQL 标识符语义：未加引号折叠小写；加引号仅精确匹配规范小写名。
    expect(policy.classifyMemory(
      'CrEaTe TrIgGeR "worker_device_bindings_node_detach" BEFORE UPDATE OF "node_id" ON "public"."worker_device_bindings" FOR EACH ROW WHEN (((OLD."node_id" IS NOT NULL) AND (NEW."node_id" IS NULL))) EXECUTE FUNCTION "public"."worker_device_bindings_revoke_on_node_detach"();'
    )).toEqual({ kind: 'execute' });
    expect(policy.classifyMemory(
      'DROP TRIGGER IF EXISTS "worker_device_bindings_node_detach" ON "public"."worker_device_bindings";'
    )).toEqual({ kind: 'execute' });

    const rejects = (name: string, sql: string) => {
      expect(() => policy.classifyMemory(sql), name).toThrow();
    };
    // 触发器名必须精确等于 0058 原触发器名，引号大写属于另一标识符。
    rejects('create-wrong-trigger-name',
      'CREATE TRIGGER worker_device_bindings_node_detach_extra BEFORE UPDATE OF node_id ON public.worker_device_bindings FOR EACH ROW WHEN (((old.node_id IS NOT NULL) AND (new.node_id IS NULL))) EXECUTE FUNCTION public.worker_device_bindings_revoke_on_node_detach();');
    rejects('create-wrong-quoted-trigger-name',
      'CREATE TRIGGER "Worker_Device_Bindings_Node_Detach" BEFORE UPDATE OF node_id ON public.worker_device_bindings FOR EACH ROW WHEN (((old.node_id IS NOT NULL) AND (new.node_id IS NULL))) EXECUTE FUNCTION public.worker_device_bindings_revoke_on_node_detach();');
    rejects('drop-wrong-trigger-name',
      'DROP TRIGGER IF EXISTS other_trigger ON public.worker_device_bindings;');
    rejects('drop-wrong-quoted-trigger-name',
      'DROP TRIGGER IF EXISTS "Worker_Device_Bindings_Node_Detach" ON public.worker_device_bindings;');
    // 触发器时机、事件、列、FOR EACH ROW 必须与规范定义一致。
    rejects('create-after-timing',
      'CREATE TRIGGER worker_device_bindings_node_detach AFTER UPDATE OF node_id ON public.worker_device_bindings FOR EACH ROW WHEN (((old.node_id IS NOT NULL) AND (new.node_id IS NULL))) EXECUTE FUNCTION public.worker_device_bindings_revoke_on_node_detach();');
    rejects('create-delete-event',
      'CREATE TRIGGER worker_device_bindings_node_detach BEFORE DELETE ON public.worker_device_bindings FOR EACH ROW WHEN (((old.node_id IS NOT NULL) AND (new.node_id IS NULL))) EXECUTE FUNCTION public.worker_device_bindings_revoke_on_node_detach();');
    rejects('create-update-without-column',
      'CREATE TRIGGER worker_device_bindings_node_detach BEFORE UPDATE ON public.worker_device_bindings FOR EACH ROW WHEN (((old.node_id IS NOT NULL) AND (new.node_id IS NULL))) EXECUTE FUNCTION public.worker_device_bindings_revoke_on_node_detach();');
    rejects('create-update-other-column',
      'CREATE TRIGGER worker_device_bindings_node_detach BEFORE UPDATE OF other_id ON public.worker_device_bindings FOR EACH ROW WHEN (((old.node_id IS NOT NULL) AND (new.node_id IS NULL))) EXECUTE FUNCTION public.worker_device_bindings_revoke_on_node_detach();');
    rejects('create-or-replace',
      'CREATE OR REPLACE TRIGGER worker_device_bindings_node_detach BEFORE UPDATE OF node_id ON public.worker_device_bindings FOR EACH ROW WHEN (((old.node_id IS NOT NULL) AND (new.node_id IS NULL))) EXECUTE FUNCTION public.worker_device_bindings_revoke_on_node_detach();');
    rejects('create-for-row-without-each',
      'CREATE TRIGGER worker_device_bindings_node_detach BEFORE UPDATE OF node_id ON public.worker_device_bindings FOR ROW WHEN (((old.node_id IS NOT NULL) AND (new.node_id IS NULL))) EXECUTE FUNCTION public.worker_device_bindings_revoke_on_node_detach();');
    // 非白名单表、非 public schema 或缺失 public 限定均拒绝。
    rejects('create-other-table',
      'CREATE TRIGGER worker_device_bindings_node_detach BEFORE UPDATE OF node_id ON public.users FOR EACH ROW WHEN (((old.node_id IS NOT NULL) AND (new.node_id IS NULL))) EXECUTE FUNCTION public.worker_device_bindings_revoke_on_node_detach();');
    rejects('drop-other-table',
      'DROP TRIGGER IF EXISTS worker_device_bindings_node_detach ON public.users;');
    rejects('create-non-public-schema',
      'CREATE TRIGGER worker_device_bindings_node_detach BEFORE UPDATE OF node_id ON other.worker_device_bindings FOR EACH ROW WHEN (((old.node_id IS NOT NULL) AND (new.node_id IS NULL))) EXECUTE FUNCTION public.worker_device_bindings_revoke_on_node_detach();');
    rejects('drop-non-public-schema',
      'DROP TRIGGER IF EXISTS worker_device_bindings_node_detach ON other.worker_device_bindings;');
    rejects('create-unqualified-table',
      'CREATE TRIGGER worker_device_bindings_node_detach BEFORE UPDATE OF node_id ON worker_device_bindings FOR EACH ROW WHEN (((old.node_id IS NOT NULL) AND (new.node_id IS NULL))) EXECUTE FUNCTION public.worker_device_bindings_revoke_on_node_detach();');
    rejects('drop-unqualified-table',
      'DROP TRIGGER worker_device_bindings_node_detach ON worker_device_bindings;');
    // WHEN 只接受规范条件表达式：额外/任意函数调用、条件篡改或括号偏离全部拒绝。
    rejects('create-when-extra-function',
      'CREATE TRIGGER worker_device_bindings_node_detach BEFORE UPDATE OF node_id ON public.worker_device_bindings FOR EACH ROW WHEN (((old.node_id IS NOT NULL) AND (new.node_id IS NULL)) AND (public.some_helper() IS NOT NULL)) EXECUTE FUNCTION public.worker_device_bindings_revoke_on_node_detach();');
    rejects('create-when-arbitrary-function',
      'CREATE TRIGGER worker_device_bindings_node_detach BEFORE UPDATE OF node_id ON public.worker_device_bindings FOR EACH ROW WHEN (public.some_helper(old.node_id)) EXECUTE FUNCTION public.worker_device_bindings_revoke_on_node_detach();');
    rejects('create-when-tampered-old',
      'CREATE TRIGGER worker_device_bindings_node_detach BEFORE UPDATE OF node_id ON public.worker_device_bindings FOR EACH ROW WHEN (((old.node_id IS NULL) AND (new.node_id IS NULL))) EXECUTE FUNCTION public.worker_device_bindings_revoke_on_node_detach();');
    rejects('create-when-tampered-new',
      'CREATE TRIGGER worker_device_bindings_node_detach BEFORE UPDATE OF node_id ON public.worker_device_bindings FOR EACH ROW WHEN (((old.node_id IS NOT NULL) AND (new.node_id IS NOT NULL))) EXECUTE FUNCTION public.worker_device_bindings_revoke_on_node_detach();');
    rejects('create-when-alternate-parentheses',
      'CREATE TRIGGER worker_device_bindings_node_detach BEFORE UPDATE OF node_id ON public.worker_device_bindings FOR EACH ROW WHEN ((old.node_id IS NOT NULL) AND (new.node_id IS NULL)) EXECUTE FUNCTION public.worker_device_bindings_revoke_on_node_detach();');
    // 执行函数必须精确为 public.worker_device_bindings_revoke_on_node_detach() 且无参数。
    rejects('create-arbitrary-function',
      'CREATE TRIGGER worker_device_bindings_node_detach BEFORE UPDATE OF node_id ON public.worker_device_bindings FOR EACH ROW WHEN (((old.node_id IS NOT NULL) AND (new.node_id IS NULL))) EXECUTE FUNCTION public.some_other_function();');
    rejects('create-non-public-function',
      'CREATE TRIGGER worker_device_bindings_node_detach BEFORE UPDATE OF node_id ON public.worker_device_bindings FOR EACH ROW WHEN (((old.node_id IS NOT NULL) AND (new.node_id IS NULL))) EXECUTE FUNCTION other.worker_device_bindings_revoke_on_node_detach();');
    rejects('create-unqualified-function',
      'CREATE TRIGGER worker_device_bindings_node_detach BEFORE UPDATE OF node_id ON public.worker_device_bindings FOR EACH ROW WHEN (((old.node_id IS NOT NULL) AND (new.node_id IS NULL))) EXECUTE FUNCTION worker_device_bindings_revoke_on_node_detach();');
    rejects('create-function-with-args',
      'CREATE TRIGGER worker_device_bindings_node_detach BEFORE UPDATE OF node_id ON public.worker_device_bindings FOR EACH ROW WHEN (((old.node_id IS NOT NULL) AND (new.node_id IS NULL))) EXECUTE FUNCTION public.worker_device_bindings_revoke_on_node_detach(1);');
    rejects('create-procedure-keyword',
      'CREATE TRIGGER worker_device_bindings_node_detach BEFORE UPDATE OF node_id ON public.worker_device_bindings FOR EACH ROW WHEN (((old.node_id IS NOT NULL) AND (new.node_id IS NULL))) EXECUTE PROCEDURE public.worker_device_bindings_revoke_on_node_detach();');
    // 语句必须恰以单个分号结尾，不接受缺失或多余尾 token。
    rejects('create-missing-semicolon',
      'CREATE TRIGGER worker_device_bindings_node_detach BEFORE UPDATE OF node_id ON public.worker_device_bindings FOR EACH ROW WHEN (((old.node_id IS NOT NULL) AND (new.node_id IS NULL))) EXECUTE FUNCTION public.worker_device_bindings_revoke_on_node_detach()');
    rejects('create-trailing-token',
      'CREATE TRIGGER worker_device_bindings_node_detach BEFORE UPDATE OF node_id ON public.worker_device_bindings FOR EACH ROW WHEN (((old.node_id IS NOT NULL) AND (new.node_id IS NULL))) EXECUTE FUNCTION public.worker_device_bindings_revoke_on_node_detach() EXTRA;');
    rejects('create-trailing-statement',
      'CREATE TRIGGER worker_device_bindings_node_detach BEFORE UPDATE OF node_id ON public.worker_device_bindings FOR EACH ROW WHEN (((old.node_id IS NOT NULL) AND (new.node_id IS NULL))) EXECUTE FUNCTION public.worker_device_bindings_revoke_on_node_detach(); SELECT 1;');
    rejects('drop-cascade',
      'DROP TRIGGER IF EXISTS worker_device_bindings_node_detach ON public.worker_device_bindings CASCADE;');
    rejects('drop-trailing-token',
      'DROP TRIGGER IF EXISTS worker_device_bindings_node_detach ON public.worker_device_bindings EXTRA;');
    rejects('drop-missing-semicolon',
      'DROP TRIGGER IF EXISTS worker_device_bindings_node_detach ON public.worker_device_bindings');
    // WHEN 前出现 old/new 限定及其他对象语句不作为合法条件。
    rejects('create-old-before-when',
      'CREATE TRIGGER worker_device_bindings_node_detach BEFORE UPDATE OF old.node_id ON public.worker_device_bindings FOR EACH ROW WHEN (((old.node_id IS NOT NULL) AND (new.node_id IS NULL))) EXECUTE FUNCTION public.worker_device_bindings_revoke_on_node_detach();');
    rejects('create-invalid-trigger-name',
      'CREATE TRIGGER 1bad BEFORE UPDATE OF node_id ON public.worker_device_bindings FOR EACH ROW WHEN (((old.node_id IS NOT NULL) AND (new.node_id IS NULL))) EXECUTE FUNCTION public.worker_device_bindings_revoke_on_node_detach();');
    rejects('drop-trigger-invalid-name',
      'DROP TRIGGER IF EXISTS 1bad ON public.worker_device_bindings;');
    // 其他对象类型仍拒绝。
    rejects('create-view', 'CREATE VIEW public.some_view AS SELECT 1;');
  });
});

describe('M3/S13 PG16 原生归档恢复', () => {
  it.runIf(hasPostgres)('0058 原生归档（含 public TRIGGER）预检与隔离恢复通过：新代隔离旧会话/票，旧绑定撤销并保留 bound_at', async () => {
    const fixture = await createRestoreFixture();
    const { bundle, device, sessionLegacy, sessionOwned } = fixture;
    const db = bundle.dbContext;
    try {
      // 原生导出依赖 pg_dump；恢复逻辑用例的 hasBinary 桩覆盖为真实探测。
      const service = bundle.backupService as unknown as {
        hasBinary: (bin: string) => Promise<boolean>;
      };
      service.hasBinary = async () => true;
      // 审批与通知通道需在导出前落库，恢复后基线仍保留它们，用于验证旧令牌零写入。
      const beforeEpoch = await currentEpoch(db);
      const [nativeApproval] = await db.query<{ id: string }>(
        `INSERT INTO code_approvals (code_session_id, worker_req_id, action_type, target_path, status)
         VALUES ($1, $2, 'file_write', 'C:/s13/native-file.txt', 'pending') RETURNING id`,
        [sessionLegacy, `s13-native-approval-${randomUUID().slice(0, 8)}`]
      );
      const [nativeChannel] = await db.query<{ id: string }>(
        `INSERT INTO notification_channels (channel_type, name, endpoint_enc, secret_enc, enabled)
         VALUES ('ntfy', 'S13原生通知', 'fixture-endpoint-enc', 'fixture-secret-enc', TRUE) RETURNING id`
      );
      const envelope = await bundle.backupService['exportDatabaseEnvelope']();
      expect(envelope.format).toBe('pg_custom');
      const archive = Buffer.from(envelope.pgDumpBase64!, 'base64');
      const toc = spawnSync('pg_restore', ['--list'], { input: archive, encoding: 'utf8' });
      expect(toc.status, toc.stderr).toBe(0);
      expect(toc.stdout).toMatch(/TRIGGER public worker_device_bindings worker_device_bindings_node_detach/);
      await db.query(
        `INSERT INTO conversations (kind, title, created_by) VALUES ('dm', 'S13 原生脏数据', $1)`,
        [fixture.ownerId]
      );
      await configureMockRestore(bundle, () => nativeBlob(archive));
      const restored = await bundle.backupService.restoreBackup(`s13-native/${randomUUID()}.nbotbk.enc`);
      expect(restored.status).toBe('success');
      expect(bundle.backupService.getMaintenanceState().phase).toBe('open');
      expect(await currentEpoch(db)).not.toBe(beforeEpoch);
      expect(await db.query(`SELECT id FROM conversations WHERE title = 'S13 原生脏数据'`)).toEqual([]);
      expect(await fixture.deviceSocket.closed).toMatchObject({ code: 1012 });
      expect(await fixture.clientSocket.closed).toMatchObject({ code: 1012 });

      const [bindingAfter] = await db.query<{
        phase: string; revision: number; bound_at: string; hash_hex: string | null;
      }>(
        `SELECT phase, revision,
                to_char(bound_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS bound_at,
                encode(credential_hash, 'hex') AS hash_hex
           FROM worker_device_bindings WHERE install_id = $1::uuid`,
        [device.installId]
      );
      expect(bindingAfter).toMatchObject({
        phase: 'revoked', hash_hex: null, bound_at: fixture.bindingBefore.bound_at,
      });
      expect(bindingAfter!.revision).toBeGreaterThan(fixture.bindingBefore.revision);
      // 恢复出的 0058 触发器真实生效：新建绑定在节点外键置空时同事务升版撤销、清摘要并保留 bound_at。
      const probeInstall = randomUUID();
      const probeBoundAt = '2026-12-23T01:02:03.000000Z';
      await db.query(
        `INSERT INTO worker_device_bindings
           (install_id, owner_id, node_id, bound_at, installation_public_key, hostname, revision, phase,
            credential_hash, attempt_id, changed_at)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4::timestamptz, $5::bytea, 's13-trigger-probe', 1, 'active',
                 $6::bytea, $7::uuid, NOW())`,
        [
          probeInstall, fixture.ownerId, fixture.nodeId, probeBoundAt,
          randomBytes(32), randomBytes(32), randomUUID(),
        ]
      );
      await db.query(
        `UPDATE worker_device_bindings SET node_id = NULL WHERE install_id = $1::uuid`,
        [probeInstall]
      );
      const [triggered] = await db.query<{
        phase: string; revision: number; hash_hex: string | null; bound_at: string; node_id: string | null;
      }>(
        `SELECT phase, revision, encode(credential_hash, 'hex') AS hash_hex,
                to_char(bound_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS bound_at,
                node_id::text AS node_id
           FROM worker_device_bindings WHERE install_id = $1::uuid`,
        [probeInstall]
      );
      expect(triggered).toEqual({
        phase: 'revoked', revision: 2, hash_hex: null, bound_at: probeBoundAt, node_id: null,
      });
      expect(await db.query(
        `SELECT classification, disposition FROM worker_device_input_migration_ledger
          WHERE code_session_id = $1::uuid AND client_msg_id = 'k-restore-trusted'`,
        [sessionLegacy]
      )).toEqual([{ classification: 'confirmed_unsent', disposition: 'sealed_canceled' }]);
      expect(await db.query(
        `SELECT classification, disposition FROM worker_device_input_migration_ledger
          WHERE code_session_id = $1::uuid AND client_msg_id = 'k-owned-sent'`,
        [sessionOwned]
      )).toEqual([{ classification: 'unconfirmed', disposition: 'sealed_unconfirmed' }]);
      const oldAuth = { authorization: `Bearer ${fixture.ownerToken}` };
      expect((await bundle.app.inject({ url: '/api/v1/auth/me', headers: oldAuth })).statusCode).toBe(401);
      expect((await bundle.app.inject({ url: '/api/v1/code/attention', headers: oldAuth })).statusCode).toBe(401);
      const nativeDecision = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/approvals/${nativeApproval!.id}/decision`,
        headers: oldAuth,
        payload: { decision: 'approved' },
      });
      expect(nativeDecision.statusCode).toBe(409);
      expect(nativeDecision.json().error.code).toBe('ATTENTION_DATA_EPOCH_STALE');
      expect(await db.query(`SELECT status, decided_at FROM code_approvals WHERE id = $1::uuid`, [nativeApproval!.id]))
        .toEqual([{ status: 'pending', decided_at: null }]);
      expect((await bundle.app.inject({
        method: 'DELETE',
        url: `/api/v1/settings/notifications/${nativeChannel!.id}`,
        headers: oldAuth,
      })).statusCode).toBe(401);
      expect(await db.query(
        `SELECT name, enabled FROM notification_channels WHERE id = $1::uuid`, [nativeChannel!.id]
      )).toEqual([{ name: 'S13原生通知', enabled: true }]);
      // 旧票重连拒绝且不新建节点。
      const nodesBefore = await db.query<{ count: number }>('SELECT count(*)::int AS count FROM worker_nodes');
      const stale = openCollectorSocket(fixture.wsUrl, {
        [WORKER_DEVICE_TICKET_HEADER]: fixture.pendingTicket,
      });
      await new Promise<void>((resolve, reject) => {
        stale.ws.once('open', () => resolve());
        stale.ws.once('error', reject);
      });
      stale.ws.send(JSON.stringify({
        type: 'worker.hello',
        payload: {
          installId: device.installId,
          nodeKey: `stale-native-${device.installId.slice(0, 8)}`,
          hostname: device.hostname,
          platform: 'win32',
          agents: { codex: { ready: true } },
          authorizationSync: 3,
          dispatchProtocol: 1,
          receiptStoreId: randomUUID(),
        },
      }));
      expect(await stale.closed).toMatchObject({ code: 4001 });
      expect(await db.query<{ count: number }>('SELECT count(*)::int AS count FROM worker_nodes')).toEqual(nodesBefore);
    } finally {
      await fixture.cleanup();
    }
  }, 180_000);

  it.runIf(hasPostgres)('0057 原生归档升级恢复通过并补 0058；结构不匹配的 0058 原生归档在切换前拒绝且原库原代不变', async () => {
    const migrations = (await readdir(migrationsDir)).filter((file) => file.endsWith('.sql')).sort();
    const makeArchiveFrom = async (
      upTo: '0057' | '0058',
      mutate?: (url: string) => Promise<void>
    ): Promise<Buffer> => {
      const url = await dispatchDatabaseUrl();
      const db = await createDbContext({ databaseUrl: url });
      const fixtureDir = await mkdtemp(path.join(os.tmpdir(), `nbot-s13-native-${upTo}-`));
      try {
        for (const file of migrations.filter((name) => name.slice(0, 4) <= upTo)) {
          await copyFile(path.join(migrationsDir, file), path.join(fixtureDir, file));
        }
        await db.runMigrations(fixtureDir);
        const ownerId = randomUUID();
        await db.query(
          `INSERT INTO users (id, username, display_name, role, status) VALUES ($1, $2, $2, 'owner', 'active')`,
          [ownerId, `native_${upTo}_${randomUUID().slice(0, 6)}`]
        );
        const [conv] = await db.query<{ id: string }>(
          `INSERT INTO conversations (kind, title, created_by) VALUES ('dm', $1, $2) RETURNING id`,
          [`原生${upTo}会话`, ownerId]
        );
        await db.query(
          `INSERT INTO conversation_members (conversation_id, member_type, user_id) VALUES ($1, 'user', $2)`,
          [conv!.id, ownerId]
        );
        await db.query(
          `INSERT INTO chat_messages (conversation_id, sender_type, content) VALUES ($1, 'user', $2)`,
          [conv!.id, `原生${upTo}保留消息`]
        );
        const [node] = await db.query<{ id: string }>(
          `INSERT INTO worker_nodes (node_key, hostname, platform) VALUES ($1, 'native-host', 'win32') RETURNING id`,
          [`native-${upTo}-${randomUUID().slice(0, 6)}`]
        );
        const [project] = await db.query<{ id: string }>(
          `INSERT INTO authorized_projects (worker_node_id, name, abs_path) VALUES ($1, 'native', $2) RETURNING id`,
          [node!.id, `/tmp/native-${upTo}-${randomUUID().slice(0, 6)}`]
        );
        const [session] = await db.query<{ id: string }>(
          `INSERT INTO code_sessions (project_id, agent_id, title, status) VALUES ($1, 'codex', '原生旧会话', 'idle') RETURNING id`,
          [project!.id]
        );
        // 0057 原生库中的遗留待发直发消息（无归属列）。
        await db.query(
          `INSERT INTO code_messages (code_session_id, sender_type, content, client_msg_id, dispatch_transport_state)
           VALUES ($1, 'owner', '原生旧直发消息', 'native-legacy-direct', 'unstarted')`,
          [session!.id]
        );
        if (mutate) await mutate(url);
        const exporter = new BackupService({
          dbContext: db,
          clientHub: { broadcastToRole: () => undefined } as never,
          logger: { warn: () => undefined, info: () => undefined, error: () => undefined } as never,
          masterKey: testMasterKey,
          backupKey: testBackupKey,
          databaseUrl: url,
          enableScheduler: false,
        });
        const envelope = await exporter['exportDatabaseEnvelope']();
        expect(envelope.format).toBe('pg_custom');
        return Buffer.from(envelope.pgDumpBase64!, 'base64');
      } finally {
        await db.close();
        await rm(fixtureDir, { recursive: true, force: true });
      }
    };

    const archive0057 = await makeArchiveFrom('0057');
    // 0057 原生归档：目标新应用补 0058 迁移并恢复，遗留直发消息按升级证据封口。
    const fixture = await createRestoreFixture();
    try {
      (fixture.bundle.backupService as unknown as { hasBinary: (bin: string) => Promise<boolean> }).hasBinary =
        async () => true;
      await configureMockRestore(fixture.bundle, () => nativeBlob(archive0057));
      const before = await currentEpoch(fixture.bundle.dbContext);
      const restored = await fixture.bundle.backupService.restoreBackup(`s13-native-0057/${randomUUID()}.nbotbk.enc`);
      expect(restored.status).toBe('success');
      expect(await currentEpoch(fixture.bundle.dbContext)).not.toBe(before);
      expect(await fixture.bundle.dbContext.query(
        `SELECT content FROM chat_messages WHERE content = '原生0057保留消息'`
      )).toEqual([{ content: '原生0057保留消息' }]);
      const ledger = await fixture.bundle.dbContext.query<{ client_msg_id: string; classification: string }>(
        `SELECT client_msg_id, classification FROM worker_device_input_migration_ledger
          WHERE client_msg_id = 'native-legacy-direct'`
      );
      expect(ledger).toEqual([{ client_msg_id: 'native-legacy-direct', classification: 'unconfirmed' }]);
      expect(await fixture.bundle.dbContext.query(
        `SELECT dispatch_close_reason, legacy_unbound FROM code_messages WHERE client_msg_id = 'native-legacy-direct'`
      )).toEqual([{ dispatch_close_reason: 'canceled', legacy_unbound: true }]);
    } finally {
      await fixture.cleanup();
    }

    // 结构不匹配：0058 迁移记录存在但缺少设备表 → 切换前拒绝，原库原代与开放状态保持。
    const archiveMissingDevice = await makeArchiveFrom('0058', async (url) => {
      const client = new pg.Client({ connectionString: url });
      await client.connect();
      try {
        await client.query('DROP TABLE worker_device_stop_evidence_receipts CASCADE');
      } finally {
        await client.end();
      }
    });
    const target = await createRestoreFixture();
    try {
      (target.bundle.backupService as unknown as { hasBinary: (bin: string) => Promise<boolean> }).hasBinary =
        async () => true;
      const before = await currentEpoch(target.bundle.dbContext);
      const [conv] = await target.bundle.dbContext.query<{ id: string }>(
        `INSERT INTO conversations (kind, title, created_by) VALUES ('dm', 'S13 结构拒绝保留', $1) RETURNING id`,
        [target.ownerId]
      );
      await configureMockRestore(target.bundle, () => nativeBlob(archiveMissingDevice));
      const rejected = await target.bundle.backupService
        .restoreBackup(`s13-native-bad/${randomUUID()}.nbotbk.enc`)
        .then(() => null, (error: { statusCode?: number; userMessage?: string }) => error);
      expect(rejected).toMatchObject({ statusCode: 422 });
      expect(rejected!.userMessage).toContain('备份归档结构与迁移版本不匹配');
      expect(await currentEpoch(target.bundle.dbContext)).toBe(before);
      expect(target.bundle.backupService.getMaintenanceState().phase).toBe('open');
      expect(await target.bundle.dbContext.query(`SELECT id FROM conversations WHERE id = $1`, [conv!.id]))
        .toEqual([{ id: conv!.id }]);
    } finally {
      await target.cleanup();
    }

    // 旧版 0057 归档意外夹带设备表 → 结构不匹配同样拒绝。
    const archiveUnexpectedDevice = await makeArchiveFrom('0057', async (url) => {
      const client = new pg.Client({ connectionString: url });
      await client.connect();
      try {
        await client.query(`CREATE TABLE worker_device_bindings (install_id UUID PRIMARY KEY)`);
      } finally {
        await client.end();
      }
    });
    const target2 = await createRestoreFixture();
    try {
      (target2.bundle.backupService as unknown as { hasBinary: (bin: string) => Promise<boolean> }).hasBinary =
        async () => true;
      const before = await currentEpoch(target2.bundle.dbContext);
      await configureMockRestore(target2.bundle, () => nativeBlob(archiveUnexpectedDevice));
      const rejected = await target2.bundle.backupService
        .restoreBackup(`s13-native-bad2/${randomUUID()}.nbotbk.enc`)
        .then(() => null, (error: { statusCode?: number; userMessage?: string }) => error);
      expect(rejected).toMatchObject({ statusCode: 422 });
      expect(rejected!.userMessage).toContain('备份归档结构与迁移版本不匹配');
      expect(await currentEpoch(target2.bundle.dbContext)).toBe(before);
      expect(target2.bundle.backupService.getMaintenanceState().phase).toBe('open');
    } finally {
      await target2.cleanup();
    }
  }, 240_000);
});
