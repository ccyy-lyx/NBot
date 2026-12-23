import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import pg from 'pg';
import { describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { createApp } from '../src/app.js';
import type { DbContext } from '../src/db/index.js';
import { decryptBuffer, encryptBuffer, sha256Hex } from '../src/lib/crypto.js';
import {
  buildRestorePendingMarker,
  RESTORE_PENDING_MESSAGE,
  RESTORE_UNCOMMITTED_DETAIL,
  RESTORE_VALIDATION_DETAIL,
} from '../src/services/backupRestoreMaintenance.js';
import {
  RESTORE_DB_LOCK_KEY_1,
  RESTORE_DB_LOCK_KEY_2,
  type RestoreFaultHooks,
} from '../src/db/backupRestoreConnection.js';
import { dispatchDatabaseUrl } from './dispatchDatabase.js';
import { makeChatPdf, pdfUpload } from './chatPdfFixture.js';

const testMasterKey = 'nbot-s11-master-key-32bytes-safe!';
const testBackupKey = 'nbot-s11-backup-enc-key-32bytes!!';
const testJwtSecret = 'nbot-s11-jwt-secret-32bytes-safe!';

const LOGICAL_TABLES = [
  'users', 'family_invites', 'user_sessions', 'member_profiles', 'provider_configs',
  'model_routes', 'bots', 'conversations', 'conversation_members', 'conversation_pins',
  'chat_messages', 'group_collab_runs', 'bot_schedules', 'memories', 'worker_nodes',
  'authorized_projects', 'code_sessions', 'code_messages', 'code_approvals',
  'code_attention_owner_state', 'code_attention_events', 'code_session_context_cache',
  'code_attention_meta', 'workflow_bundle_state', 'notification_channels',
] as const;

const hasPostgres = Boolean(process.env.NBOT_DISPATCH_TEST_POSTGRES_URL);

async function waitFor(condition: () => boolean, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  if (!condition()) throw new Error('condition timeout');
}

async function startMemoryWebDav() {
  const objects = new Map<string, Buffer>();
  let getCount = 0;
  let beforeGet: ((key: string) => Promise<void> | void) | null = null;
  const server = http.createServer(async (req, res) => {
    const key = (req.url ?? '/').split('?')[0]!;
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    if (req.method === 'MKCOL') {
      res.writeHead(201);
      res.end();
      return;
    }
    if (req.method === 'PUT') {
      objects.set(key, Buffer.concat(chunks));
      res.writeHead(201);
      res.end('Created');
      return;
    }
    if (req.method === 'GET') {
      getCount += 1;
      if (beforeGet) await beforeGet(key);
      const found = objects.get(key);
      if (!found) {
        res.writeHead(404);
        res.end('Not Found');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(found.byteLength) });
      res.end(found);
      return;
    }
    res.writeHead(204);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const endpoint = `http://127.0.0.1:${port}/dav`;
  return {
    endpoint,
    objects,
    getCount: () => getCount,
    setBeforeGet(fn: ((key: string) => Promise<void> | void) | null) {
      beforeGet = fn;
    },
    async put(objectKey: string, body: Buffer) {
      const res = await fetch(`${endpoint}/${objectKey}`, { method: 'PUT', body });
      if (!res.ok) throw new Error('dav put failed');
    },
    async get(objectKey: string): Promise<Buffer> {
      const res = await fetch(`${endpoint}/${objectKey}`);
      if (!res.ok) throw new Error('dav get failed');
      return Buffer.from(await res.arrayBuffer());
    },
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

async function setupOwner(
  bundle: Awaited<ReturnType<typeof createApp>>, label = 's11'
): Promise<{ token: string; userId: string; username: string }> {
  const res = await bundle.app.inject({
    method: 'POST',
    url: '/api/v1/auth/setup-owner',
    payload: { username: `owner_${label}_${randomUUID().slice(0, 6)}`, displayName: '主人', password: 'Password#2026' },
  });
  expect(res.statusCode).toBe(201);
  return {
    token: res.json().data.accessToken as string,
    userId: res.json().data.user.id as string,
    username: res.json().data.user.username as string,
  };
}

async function loginToken(
  bundle: Awaited<ReturnType<typeof createApp>>, username: string, password: string
): Promise<string> {
  const res = await bundle.app.inject({
    method: 'POST', url: '/api/v1/auth/login', payload: { username, password },
  });
  expect(res.statusCode, res.body).toBe(200);
  return res.json().data.accessToken as string;
}

async function addFamily(
  bundle: Awaited<ReturnType<typeof createApp>>, ownerToken: string, label = 'family'
): Promise<{ token: string; userId: string; username: string }> {
  const invite = await bundle.app.inject({
    method: 'POST',
    url: '/api/v1/family/invites',
    headers: { authorization: `Bearer ${ownerToken}` },
    payload: { expiresHours: 24, maxUses: 1 },
  });
  expect(invite.statusCode).toBe(201);
  const username = `${label}_${randomUUID().slice(0, 6)}`;
  const joined = await bundle.app.inject({
    method: 'POST',
    url: '/api/v1/auth/join-invite',
    payload: {
      inviteCode: invite.json().data.code,
      username,
      displayName: '家人',
      password: 'Family#2026',
      deviceType: 'web',
    },
  });
  expect(joined.statusCode).toBe(201);
  return {
    token: joined.json().data.accessToken as string,
    userId: joined.json().data.user.id as string,
    username,
  };
}

async function configureWebDav(bundle: Awaited<ReturnType<typeof createApp>>, endpoint: string, prefix: string): Promise<void> {
  const saved = await bundle.backupService.saveConfig({
    targetType: 'webdav',
    endpoint,
    bucket: '',
    region: 'auto',
    prefix,
    accessKey: '',
    secretKey: '',
    username: 'u',
    password: 'p',
    cronExpr: '0 3 * * *',
    retentionDays: 7,
    enabled: false,
  });
  expect(saved.configured).toBe(true);
}

async function createManualBackup(bundle: Awaited<ReturnType<typeof createApp>>, ownerToken: string) {
  const res = await bundle.app.inject({
    method: 'POST',
    url: '/api/v1/backups/run',
    headers: { authorization: `Bearer ${ownerToken}` },
  });
  expect(res.statusCode).toBe(200);
  return res.json().data.run as {
    id: string; status: string; objectKey: string; sizeBytes: number; sha256Hex: string;
  };
}

async function addConversation(bundle: Awaited<ReturnType<typeof createApp>>, ownerId: string): Promise<string> {
  const [conv] = await bundle.dbContext.query<{ id: string }>(
    `INSERT INTO conversations (kind, title, created_by) VALUES ('dm', '恢复验证会话', $1) RETURNING id`,
    [ownerId]
  );
  await bundle.dbContext.query(
    `INSERT INTO conversation_members (conversation_id, member_type, user_id) VALUES ($1, 'user', $2)`,
    [conv!.id, ownerId]
  );
  return conv!.id;
}

async function seedMessages(bundle: Awaited<ReturnType<typeof createApp>>, convId: string) {
  const card = {
    kind: 'pdf', source: 'local_upload', displayName: '春游通知.pdf', sizeBytes: 240000,
    pageCount: 3, status: 'readable', truncated: false,
  };
  const [answer] = await bundle.dbContext.query<{ id: string }>(
    `INSERT INTO chat_messages (conversation_id, sender_type, content, meta_json)
     VALUES ($1, 'bot', '东门集合，08:40。', $2::jsonb) RETURNING id`,
    [convId, JSON.stringify({ pdf: card })]
  );
  await bundle.dbContext.query(
    `INSERT INTO chat_messages (conversation_id, sender_type, content)
     VALUES ($1, 'user', '在哪集合，几点？')`,
    [convId]
  );
  return { answerId: answer!.id, card };
}

async function seedAttentionAndCache(bundle: Awaited<ReturnType<typeof createApp>>, ownerId: string) {
  await bundle.dbContext.query(
    `INSERT INTO code_attention_owner_state (owner_user_id, quiet, revision) VALUES ($1, TRUE, 5)
     ON CONFLICT (owner_user_id) DO UPDATE SET quiet = TRUE, revision = 5`,
    [ownerId]
  );
  await bundle.dbContext.query(
    `UPDATE code_attention_meta SET forward_from = '2026-02-03T04:05:06.000Z'`
  );
  const [node] = await bundle.dbContext.query<{ id: string }>(
    `INSERT INTO worker_nodes (node_key, hostname, platform) VALUES ($1, 'local', 'win32') RETURNING id`,
    [`node_${randomUUID().slice(0, 8)}`]
  );
  const [project] = await bundle.dbContext.query<{ id: string }>(
    `INSERT INTO authorized_projects (worker_node_id, name, abs_path) VALUES ($1, 'p', 'C:/p') RETURNING id`,
    [node!.id]
  );
  const [session] = await bundle.dbContext.query<{ id: string }>(
    `INSERT INTO code_sessions (project_id, agent_id, title) VALUES ($1, 'codex', 's') RETURNING id`,
    [project!.id]
  );
  await bundle.dbContext.query(
    `INSERT INTO code_session_context_cache
       (code_session_id, scope_key, settings_key, worker_node_id, scan_generation, last_scanned_at, snapshot, read_evidence)
     VALUES ($1, $2, $3, $4, 2, '2026-03-04T05:06:07Z', '{}'::jsonb, '{}'::jsonb)`,
    [session!.id, 'a'.repeat(64), 'b'.repeat(64), node!.id]
  );
  return { nodeId: node!.id, projectId: project!.id, sessionId: session!.id };
}

async function connectWsCollector(wsBase: string, token: string) {
  const events: Array<{ type: string; payload?: Record<string, unknown> }> = [];
  const ws = new WebSocket(`${wsBase}/ws/client?token=${encodeURIComponent(token)}`);
  let closeCode: number | null = null;
  ws.on('message', (raw) => {
    try {
      events.push(JSON.parse(raw.toString('utf8')) as { type: string; payload?: Record<string, unknown> });
    } catch {
      // ignore non-json
    }
  });
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  ws.on('close', (code) => { closeCode = code; });
  return {
    ws,
    events,
    closeCode: () => closeCode,
    close: () => new Promise<void>((resolve) => {
      if (ws.readyState === WebSocket.CLOSED) return resolve();
      ws.once('close', () => resolve());
      ws.close();
    }),
  };
}

function encryptedLogicalBlob(tables: Record<string, Array<Record<string, unknown>>>): Buffer {
  const envelope = { format: 'nbot_logical_v1', exportedAt: new Date().toISOString(), tables };
  return Buffer.concat([
    Buffer.from('NBOTBK01', 'ascii'),
    encryptBuffer(gzipSync(Buffer.from(JSON.stringify(envelope), 'utf8')), testBackupKey),
  ]);
}

async function exportLogicalTables(db: DbContext): Promise<Record<string, Array<Record<string, unknown>>>> {
  const tables: Record<string, Array<Record<string, unknown>>> = {};
  for (const table of LOGICAL_TABLES) {
    const rows = await db.query<Record<string, unknown>>(`SELECT * FROM ${table}`);
    tables[table] = rows.map((row) => {
      const clean: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(row)) {
        clean[key] = value instanceof Date ? value.toISOString() : typeof value === 'bigint' ? value.toString() : value;
      }
      return clean;
    });
  }
  return tables;
}

async function readPoolIdentity(db: DbContext) {
  return db.withTransaction(async (tx) => {
    const [row] = await tx.query<{
      pid: number; statement_timeout: string; lock_timeout: string; row_security: string; search_path: string;
    }>(`SELECT pg_backend_pid()::int AS pid,
                current_setting('statement_timeout') AS statement_timeout,
                current_setting('lock_timeout') AS lock_timeout,
                current_setting('row_security') AS row_security,
                current_setting('search_path') AS search_path`);
    return row!;
  });
}

async function readPoolIdentities(db: DbContext): Promise<Map<number, Awaited<ReturnType<typeof readPoolIdentity>>>> {
  const rows = await Promise.all(Array.from({ length: 6 }, () => readPoolIdentity(db)));
  const map = new Map<number, (typeof rows)[number]>();
  for (const row of rows) map.set(row.pid, row);
  return map;
}

function baseAppOptions(databaseUrl: string, extra: Record<string, unknown> = {}) {
  return {
    databaseUrl,
    logger: false,
    masterKey: testMasterKey,
    jwtSecret: testJwtSecret,
    backupKey: testBackupKey,
    enableBackupScheduler: false,
    ...extra,
  };
}

describe('S11 恢复维护门、专用连接与提交凭证', () => {
  it('PGlite 逻辑恢复：成功、草稿门禁、历史卡片、版本推进、家人拒绝与旧实时连接关闭', async () => {
    const storage = await startMemoryWebDav();
    const bundle = await createApp(baseAppOptions('pglite://memory'));
    try {
      const owner = await setupOwner(bundle);
      const family = await addFamily(bundle, owner.token);
      await configureWebDav(bundle, storage.endpoint, 's11');
      const convId = await addConversation(bundle, owner.userId);
      await seedMessages(bundle, convId);
      const seeded = await seedAttentionAndCache(bundle, owner.userId);
      const draftId = randomUUID();
      const fixture = pdfUpload(makeChatPdf(['临时附件正文']));
      const draftRes = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${convId}/pdf-drafts/${draftId}`,
        payload: fixture.payload,
        headers: { ...fixture.headers, authorization: `Bearer ${owner.token}` },
      });
      expect(draftRes.statusCode).toBe(201);
      const backup = await createManualBackup(bundle, owner.token);
      expect(backup.status).toBe('success');

      // 备份后修改权威数据与版本，恢复后应回到备份内容并作废旧版本。
      await bundle.dbContext.query(`UPDATE chat_messages SET content = '备份后修改' WHERE conversation_id = $1`, [convId]);
      await bundle.dbContext.query('DELETE FROM code_session_context_cache');
      await bundle.dbContext.query(
        `UPDATE code_attention_owner_state SET quiet = FALSE, revision = 10 WHERE owner_user_id = $1`,
        [owner.userId]
      );
      await bundle.dbContext.query(`UPDATE code_attention_meta SET forward_from = '2026-09-09T00:00:00Z'`);

      const address = await bundle.app.inject({ method: 'GET', url: '/api/v1/health' });
      expect(address.statusCode).toBe(200);
      const wsToken = owner.token;
      const started = await bundle.app.listen({ host: '127.0.0.1', port: 0 });
      const wsBase = started.replace(/^http/, 'ws');
      const ownerWs = await connectWsCollector(wsBase, wsToken);
      const familyWs = await connectWsCollector(wsBase, family.token);
      const ownerEventsBefore = ownerWs.events.length;
      const familyEventsBefore = familyWs.events.length;

      const restoreRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/backups/restore',
        headers: { authorization: `Bearer ${owner.token}` },
        payload: { objectKey: backup.objectKey, confirmed: true },
      });
      expect(restoreRes.statusCode).toBe(200);
      expect(restoreRes.json().data.run.status).toBe('success');
      expect(restoreRes.json().data.run.errorDetail).toBeNull();
      expect(restoreRes.json().data.run.sha256Hex).toBe(backup.sha256Hex);
      expect(restoreRes.json().data.run.sizeBytes).toBe(backup.sizeBytes);
      // S21：恢复推进数据代且吊销旧会话；主人与家人通过原显式登录入口取得当前代凭据。
      owner.token = await loginToken(bundle, owner.username, 'Password#2026');
      family.token = await loginToken(bundle, family.username, 'Family#2026');

      // 旧实时连接被维护门关闭且不再收到旧回调帧。
      await waitFor(() => ownerWs.ws.readyState === WebSocket.CLOSED);
      await waitFor(() => familyWs.ws.readyState === WebSocket.CLOSED);
      expect(ownerWs.closeCode()).toBe(1012);
      expect(familyWs.closeCode()).toBe(1012);
      expect(ownerWs.events.slice(ownerEventsBefore).filter((e) => e.type.startsWith('chat.') || e.type.startsWith('code.'))).toEqual([]);
      expect(familyWs.events.slice(familyEventsBefore).filter((e) => e.type.startsWith('code.attention.'))).toEqual([]);

      // 历史消息与 PDF 卡片保留；旧草稿行在恢复事务内清空，读取按统一 403 拒绝且不泄露内容。
      const messagesRes = await bundle.app.inject({
        method: 'GET',
        url: `/api/v1/conversations/${convId}/messages`,
        headers: { authorization: `Bearer ${owner.token}` },
      });
      expect(messagesRes.statusCode).toBe(200);
      const messagesText = JSON.stringify(messagesRes.json());
      expect(messagesText).toContain('东门集合，08:40。');
      expect(messagesText).toContain('春游通知.pdf');
      expect(messagesText).not.toContain('备份后修改');
      expect(await bundle.dbContext.query('SELECT count(*)::int AS count FROM chat_pdf_drafts')).toEqual([{ count: 0 }]);
      const draftAfter = await bundle.app.inject({
        method: 'GET',
        url: `/api/v1/conversations/${convId}/pdf-drafts/${draftId}`,
        headers: { authorization: `Bearer ${owner.token}` },
      });
      expect(draftAfter.statusCode).toBe(403);
      expect(draftAfter.json().error.code).toBe('PDF_ATTACHMENT_FORBIDDEN');
      expect(JSON.stringify(draftAfter.json())).not.toContain('临时.pdf');

      // 收件箱版本推进到替换前(10)与归档(5)较大值 + 1；元数据与扫描证据按备份恢复。
      expect(await bundle.dbContext.query(
        'SELECT quiet, revision::text AS revision FROM code_attention_owner_state WHERE owner_user_id = $1',
        [owner.userId]
      )).toEqual([{ quiet: true, revision: '11' }]);
      expect(await bundle.dbContext.query('SELECT scope_key FROM code_session_context_cache WHERE code_session_id = $1', [seeded.sessionId]))
        .toEqual([{ scope_key: 'a'.repeat(64) }]);
      const [meta] = await bundle.dbContext.query<{ forward_from: Date | string }>('SELECT forward_from FROM code_attention_meta');
      expect(new Date(meta!.forward_from).toISOString()).toBe('2026-02-03T04:05:06.000Z');

      // M2-C：家人取备份记录与收件箱均 403。
      const familyRuns = await bundle.app.inject({
        method: 'GET', url: '/api/v1/backups/runs', headers: { authorization: `Bearer ${family.token}` },
      });
      expect(familyRuns.statusCode).toBe(403);
      const familyInbox = await bundle.app.inject({
        method: 'GET', url: '/api/v1/code/attention', headers: { authorization: `Bearer ${family.token}` },
      });
      expect(familyInbox.statusCode).toBe(403);

      // 恢复后重新建立实时连接并重新鉴权成功。
      const freshOwnerWs = await connectWsCollector(wsBase, owner.token);
      await waitFor(() => freshOwnerWs.events.some((e) => e.type === 'ws.connected'));
      await freshOwnerWs.close();
      await ownerWs.close();
      await familyWs.close();

      const diag = bundle.backupService.getRestoreDiagnostics();
      expect(diag.active).toBe(false);
      expect(diag.dedicatedConnectionOpen).toBe(false);
      expect(diag.lockHeld).toBe(false);
      expect(diag.lockReleased).toBe(true);
      expect(diag.maintenance.phase).toBe('open');
      expect(diag.maintenance.accepting).toBe(true);
    } finally {
      await bundle.close();
      await storage.close();
    }
  }, 60_000);

  it('PGlite 校验失败返回 422 且不进入维护；数据与草稿保留，失败记录使用受控提示', async () => {
    const storage = await startMemoryWebDav();
    const bundle = await createApp(baseAppOptions('pglite://memory'));
    try {
      const owner = await setupOwner(bundle);
      await configureWebDav(bundle, storage.endpoint, 's11');
      const convId = await addConversation(bundle, owner.userId);
      await seedMessages(bundle, convId);
      const draftId = randomUUID();
      await bundle.dbContext.query(
        `INSERT INTO chat_pdf_drafts (id, conversation_id, uploader_user_id, display_name, state, expires_at)
         VALUES ($1, $2, $3, '保留.pdf', 'unread', NOW() + INTERVAL '10 minutes')`,
        [draftId, convId, owner.userId]
      );
      const backup = await createManualBackup(bundle, owner.token);
      const stored = Buffer.from(await storage.get(backup.objectKey));
      stored[stored.length - 3] ^= 0x5a;
      await storage.put(backup.objectKey, stored);

      const bad = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/backups/restore',
        headers: { authorization: `Bearer ${owner.token}` },
        payload: { objectKey: backup.objectKey, confirmed: true },
      });
      expect(bad.statusCode).toBe(422);
      expect(bad.json().ok).toBe(false);
      expect(await bundle.dbContext.query('SELECT id FROM chat_pdf_drafts')).toEqual([{ id: draftId }]);
      expect(await bundle.dbContext.query('SELECT content FROM chat_messages WHERE conversation_id = $1 AND sender_type = $2', [convId, 'user']))
        .toEqual([{ content: '在哪集合，几点？' }]);
      const runs = await bundle.app.inject({
        method: 'GET', url: '/api/v1/backups/runs', headers: { authorization: `Bearer ${owner.token}` },
      });
      const failedRestore = (runs.json().data.items as Array<{ triggerType: string; status: string; errorDetail: string | null }>)
        .find((item) => item.triggerType === 'restore');
      expect(failedRestore?.status).toBe('failed');
      expect(failedRestore?.errorDetail).toBe(RESTORE_VALIDATION_DETAIL);
      expect(bundle.backupService.getMaintenanceState().phase).toBe('open');
      expect((await bundle.app.inject({ method: 'GET', url: '/api/v1/health' })).statusCode).toBe(200);
    } finally {
      await bundle.close();
      await storage.close();
    }
  }, 60_000);

  it('PGlite S13 逻辑清单结构不匹配在切换前 422 拒绝：缺 0058 设备表或含未知表不进入维护，原库原代保留', async () => {
    const storage = await startMemoryWebDav();
    const bundle = await createApp(baseAppOptions('pglite://memory'));
    try {
      const owner = await setupOwner(bundle, 's13gate');
      await configureWebDav(bundle, storage.endpoint, 's13gate');
      const convId = await addConversation(bundle, owner.userId);
      await seedMessages(bundle, convId);
      const [epochBefore] = await bundle.dbContext.query<{ data_epoch: string }>(
        'SELECT data_epoch::text AS data_epoch FROM backup_restore_data_epoch WHERE singleton'
      );
      const envelope = await bundle.backupService['exportDatabaseEnvelope']();
      expect(envelope.format).toBe('nbot_logical_v1');
      const tables = envelope.tables!;
      const makePayload = (mutate: (copy: Record<string, unknown>) => void) => {
        const copy = structuredClone(tables) as Record<string, unknown>;
        mutate(copy);
        return { format: 'nbot_logical_v1', archiveVersion: 2, exportedAt: new Date().toISOString(), tables: copy };
      };
      const cases: Array<{ name: string; payload: Record<string, unknown>; message: string }> = [
        {
          name: 'missing-0058-device-table',
          payload: makePayload((copy) => { delete copy.worker_device_bindings; }),
          message: '备份清单不完整或与版本不匹配',
        },
        {
          name: 'unknown-future-table',
          payload: makePayload((copy) => { copy._unknown_future_table = []; }),
          message: '不支持的逻辑表',
        },
      ];
      for (const item of cases) {
        const objectKey = `s13gate/${item.name}-${randomUUID()}.nbotbk.enc`;
        const blob = Buffer.concat([
          Buffer.from('NBOTBK01', 'ascii'),
          encryptBuffer(gzipSync(Buffer.from(JSON.stringify(item.payload), 'utf8')), testBackupKey),
        ]);
        await storage.put(objectKey, blob);
        const res = await bundle.app.inject({
          method: 'POST',
          url: '/api/v1/backups/restore',
          headers: { authorization: `Bearer ${owner.token}` },
          payload: { objectKey, confirmed: true },
        });
        expect(res.statusCode, `${item.name}: ${res.body}`).toBe(422);
        expect(res.json().ok).toBe(false);
        expect(res.json().error.userMessage).toContain(item.message);
        expect(bundle.backupService.getMaintenanceState().phase).toBe('open');
        expect(bundle.backupService.getMaintenanceState().accepting).toBe(true);
        const [epochAfter] = await bundle.dbContext.query<{ data_epoch: string }>(
          'SELECT data_epoch::text AS data_epoch FROM backup_restore_data_epoch WHERE singleton'
        );
        expect(epochAfter!.data_epoch, item.name).toBe(epochBefore!.data_epoch);
        expect(await bundle.dbContext.query(
          'SELECT content FROM chat_messages WHERE conversation_id = $1 AND sender_type = $2', [convId, 'user']
        )).toEqual([{ content: '在哪集合，几点？' }]);
        expect((await bundle.app.inject({ method: 'GET', url: '/api/v1/health' })).statusCode).toBe(200);
      }
    } finally {
      await bundle.close();
      await storage.close();
    }
  }, 60_000);

  it('PGlite 持久库重启：启动先核验待核验的成功与未提交凭证再运行迁移与业务', async () => {
    const storage = await startMemoryWebDav();
    const dir = await mkdtemp(path.join(os.tmpdir(), 'nbot-s11-pglite-'));
    const databaseUrl = `pglite://${dir}`;
    let app1: Awaited<ReturnType<typeof createApp>> | null = null;
    let app2: Awaited<ReturnType<typeof createApp>> | null = null;
    let app3: Awaited<ReturnType<typeof createApp>> | null = null;
    try {
      app1 = await createApp(baseAppOptions(databaseUrl));
      const owner = await setupOwner(app1);
      await configureWebDav(app1, storage.endpoint, 'restart');
      const convId = await addConversation(app1, owner.userId);
      await seedMessages(app1, convId);
      const backup = await createManualBackup(app1, owner.token);
      await app1.dbContext.query(`UPDATE chat_messages SET content = 'changed' WHERE conversation_id = $1 AND sender_type = 'user'`, [convId]);
      const restored = await app1.backupService.restoreBackup(backup.objectKey);
      expect(restored.status).toBe('success');
      // 写入待核验标记模拟提交成功但尚未清除标记时重启。
      const marker = buildRestorePendingMarker(restored.sha256Hex!, restored.sizeBytes!);
      await app1.dbContext.query(
        `UPDATE backup_runs SET error_detail = $2 WHERE id = $1`,
        [restored.id, marker]
      );
      await app1.close();
      app1 = null;

      app2 = await createApp(baseAppOptions(databaseUrl));
      owner.token = await loginToken(app2, owner.username, 'Password#2026');
      const runs2 = await app2.app.inject({
        method: 'GET', url: '/api/v1/backups/runs', headers: { authorization: `Bearer ${owner.token}` },
      });
      expect(runs2.statusCode).toBe(200);
      const item2 = (runs2.json().data.items as Array<{ id: string; status: string; errorDetail: string | null }>)
        .find((item) => item.id === restored.id);
      expect(item2).toMatchObject({ status: 'success', errorDetail: null });
      expect(await app2.dbContext.query('SELECT error_detail FROM backup_runs WHERE id = $1', [restored.id]))
        .toEqual([{ error_detail: null }]);
      expect(await app2.dbContext.query('SELECT content FROM chat_messages WHERE conversation_id = $1 AND sender_type = $2', [convId, 'user']))
        .toEqual([{ content: '在哪集合，几点？' }]);
      expect((await app2.app.inject({ method: 'GET', url: '/api/v1/code/attention', headers: { authorization: `Bearer ${owner.token}` } })).statusCode).toBe(200);

      // 模拟提交未发生但保留 running 待核验标记后重启：确认未提交并开放原有记录。
      const pendingId = randomUUID();
      const digest = 'c'.repeat(64);
      await app2.dbContext.query(
        `INSERT INTO backup_runs (id, trigger_type, status, object_key, size_bytes, sha256_hex, error_detail)
         VALUES ($1, 'restore', 'running', 'restart/uncommitted.enc', 321, $2, $3)`,
        [pendingId, digest, buildRestorePendingMarker(digest, 321)]
      );
      await app2.close();
      app2 = null;

      app3 = await createApp(baseAppOptions(databaseUrl));
      const runs3 = await app3.app.inject({
        method: 'GET', url: '/api/v1/backups/runs', headers: { authorization: `Bearer ${owner.token}` },
      });
      expect(runs3.statusCode).toBe(200);
      const pendingItem = (runs3.json().data.items as Array<{ id: string; status: string; errorDetail: string | null }>)
        .find((item) => item.id === pendingId);
      expect(pendingItem).toMatchObject({ status: 'failed', errorDetail: RESTORE_UNCOMMITTED_DETAIL });
      expect(await app3.dbContext.query('SELECT content FROM chat_messages WHERE conversation_id = $1 AND sender_type = $2', [convId, 'user']))
        .toEqual([{ content: '在哪集合，几点？' }]);
      expect((await app3.app.inject({
        method: 'GET', url: `/api/v1/conversations/${convId}/messages`, headers: { authorization: `Bearer ${owner.token}` },
      })).statusCode).toBe(200);
      await app3.close();
      app3 = null;
    } finally {
      if (app1) await app1.close();
      if (app2) await app2.close();
      if (app3) await app3.close();
      await storage.close();
      await rm(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it.runIf(hasPostgres)('PG 原生 0052 恢复经专用连接，共享池同 PID 四项设置不变且锁释放', async () => {
    const storage = await startMemoryWebDav();
    const dbUrl = await dispatchDatabaseUrl();
    const bundle = await createApp(baseAppOptions(dbUrl));
    try {
      const owner = await setupOwner(bundle, 'pgn');
      await configureWebDav(bundle, storage.endpoint, 'pgn');
      const convId = await addConversation(bundle, owner.userId);
      await seedMessages(bundle, convId);
      const draftId = randomUUID();
      await bundle.dbContext.query(
        `INSERT INTO chat_pdf_drafts (id, conversation_id, uploader_user_id, display_name, state, expires_at)
         VALUES ($1, $2, $3, '恢复前.pdf', 'unread', NOW() + INTERVAL '10 minutes')`,
        [draftId, convId, owner.userId]
      );
      const backup = await createManualBackup(bundle, owner.token);
      expect(backup.status).toBe('success');
      // 原生格式确认：存储密文解包后是 pg_custom。
      const raw = await storage.get(backup.objectKey);
      const envelope = JSON.parse(
        (await import('node:zlib')).gunzipSync(decryptBuffer(raw.subarray(8), testBackupKey)).toString('utf8')
      ) as { format: string };
      expect(envelope.format).toBe('pg_custom');

      await bundle.dbContext.query(`UPDATE chat_messages SET content = 'native-mutated' WHERE conversation_id = $1`, [convId]);
      const poolBefore = await readPoolIdentities(bundle.dbContext);
      const started = await bundle.app.listen({ host: '127.0.0.1', port: 0 });
      const ownerWs = await connectWsCollector(started.replace(/^http/, 'ws'), owner.token);
      const restoreRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/backups/restore',
        headers: { authorization: `Bearer ${owner.token}` },
        payload: { objectKey: backup.objectKey, confirmed: true },
      });
      expect(restoreRes.statusCode).toBe(200);
      expect(restoreRes.json().data.run.status).toBe('success');
      await waitFor(() => ownerWs.ws.readyState === WebSocket.CLOSED);
      expect(ownerWs.closeCode()).toBe(1012);
      await ownerWs.close();

      const poolAfter = await readPoolIdentities(bundle.dbContext);
      const sharedPids = [...poolAfter.keys()].filter((pid) => poolBefore.has(pid));
      expect(sharedPids.length).toBeGreaterThan(0);
      for (const pid of sharedPids) {
        const before = poolBefore.get(pid)!;
        const after = poolAfter.get(pid)!;
        expect({
          statement_timeout: before.statement_timeout,
          lock_timeout: before.lock_timeout,
          row_security: before.row_security,
          search_path: before.search_path,
        }).toEqual({
          statement_timeout: '0',
          lock_timeout: '0',
          row_security: 'on',
          search_path: '"$user", public',
        });
        expect({ ...after, pid: 0 }).toEqual({ ...before, pid: 0 });
      }
      expect(await bundle.dbContext.query('SELECT content FROM chat_messages WHERE conversation_id = $1 AND sender_type = $2', [convId, 'user']))
        .toEqual([{ content: '在哪集合，几点？' }]);
      expect(await bundle.dbContext.query('SELECT count(*)::int AS count FROM chat_pdf_drafts')).toEqual([{ count: 0 }]);

      const diag = bundle.backupService.getRestoreDiagnostics();
      expect(diag.active).toBe(false);
      expect(diag.restoreBackendPid).not.toBeNull();
      expect(poolBefore.has(diag.restoreBackendPid!)).toBe(false);
      expect(diag.dedicatedConnectionOpen).toBe(false);
      expect(diag.lockHeld).toBe(false);
      expect(diag.lockReleased).toBe(true);
      expect(bundle.backupService.getMaintenanceState().accepting).toBe(true);

      // 数据库级会话锁已经释放。
      const probe = new pg.Client({ connectionString: dbUrl });
      await probe.connect();
      try {
        const lock = await probe.query<{ ok: boolean }>('SELECT pg_try_advisory_lock($1, $2) AS ok', [
          RESTORE_DB_LOCK_KEY_1, RESTORE_DB_LOCK_KEY_2,
        ]);
        expect(lock.rows[0]?.ok).toBe(true);
        await probe.query('SELECT pg_advisory_unlock($1, $2)', [RESTORE_DB_LOCK_KEY_1, RESTORE_DB_LOCK_KEY_2]);
      } finally {
        await probe.end();
      }
    } finally {
      await bundle.close();
      await storage.close();
    }
  }, 90_000);

  it.runIf(hasPostgres)('PG 逻辑恢复切到专用连接、清空草稿并保持共享池设置隔离', async () => {
    const storage = await startMemoryWebDav();
    const dbUrl = await dispatchDatabaseUrl();
    const bundle = await createApp(baseAppOptions(dbUrl));
    try {
      const owner = await setupOwner(bundle, 'pgl');
      await configureWebDav(bundle, storage.endpoint, 'pgl');
      const convId = await addConversation(bundle, owner.userId);
      await seedMessages(bundle, convId);
      const tables = await exportLogicalTables(bundle.dbContext);
      const objectKey = 'pgl/logical-backup.enc';
      await storage.put(objectKey, encryptedLogicalBlob(tables));
      const blob = await storage.get(objectKey);
      const expectedSha = sha256Hex(blob);
      await bundle.dbContext.query(`UPDATE chat_messages SET content = 'logical-mutated' WHERE conversation_id = $1`, [convId]);
      const draftId = randomUUID();
      await bundle.dbContext.query(
        `INSERT INTO chat_pdf_drafts (id, conversation_id, uploader_user_id, display_name, state, expires_at)
         VALUES ($1, $2, $3, '草稿.pdf', 'unread', NOW() + INTERVAL '10 minutes')`,
        [draftId, convId, owner.userId]
      );
      const poolBefore = await readPoolIdentities(bundle.dbContext);
      const restoreRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/backups/restore',
        headers: { authorization: `Bearer ${owner.token}` },
        payload: { objectKey, confirmed: true },
      });
      expect(restoreRes.statusCode).toBe(200);
      expect(restoreRes.json().data.run.status).toBe('success');
      expect(restoreRes.json().data.run.sha256Hex).toBe(expectedSha);
      expect(await bundle.dbContext.query('SELECT content FROM chat_messages WHERE conversation_id = $1 AND sender_type = $2', [convId, 'user']))
        .toEqual([{ content: '在哪集合，几点？' }]);
      expect(await bundle.dbContext.query('SELECT count(*)::int AS count FROM chat_pdf_drafts')).toEqual([{ count: 0 }]);
      const poolAfter = await readPoolIdentities(bundle.dbContext);
      const sharedPids = [...poolAfter.keys()].filter((pid) => poolBefore.has(pid));
      expect(sharedPids.length).toBeGreaterThan(0);
      for (const pid of sharedPids) {
        expect({ ...poolAfter.get(pid)!, pid: 0 }).toEqual({ ...poolBefore.get(pid)!, pid: 0 });
      }
      const diag = bundle.backupService.getRestoreDiagnostics();
      expect(diag.restoreBackendPid).not.toBeNull();
      expect(poolBefore.has(diag.restoreBackendPid!)).toBe(false);
      expect(diag.dedicatedConnectionOpen).toBe(false);
      expect(diag.lockHeld).toBe(false);
      expect(diag.lockReleased).toBe(true);
      expect(bundle.backupService.getMaintenanceState().accepting).toBe(true);
    } finally {
      await bundle.close();
      await storage.close();
    }
  }, 90_000);

  it.runIf(hasPostgres)('PG 锁等待超时、提交前失败与回滚回执丢失均保全原数据与草稿，随后可正常恢复', async () => {
    const storage = await startMemoryWebDav();
    const dbUrl = await dispatchDatabaseUrl();
    const faults: RestoreFaultHooks = {};
    const bundle = await createApp(baseAppOptions(dbUrl, { restoreFaults: faults }));
    try {
      const owner = await setupOwner(bundle, 'pgf');
      await configureWebDav(bundle, storage.endpoint, 'pgf');
      const convId = await addConversation(bundle, owner.userId);
      await seedMessages(bundle, convId);
      const backup = await createManualBackup(bundle, owner.token);
      await bundle.dbContext.query(`UPDATE chat_messages SET content = 'keep-current' WHERE conversation_id = $1 AND sender_type = 'user'`, [convId]);
      const draftId = randomUUID();
      await bundle.dbContext.query(
        `INSERT INTO chat_pdf_drafts (id, conversation_id, uploader_user_id, display_name, state, expires_at)
         VALUES ($1, $2, $3, '保全.pdf', 'unread', NOW() + INTERVAL '10 minutes')`,
        [draftId, convId, owner.userId]
      );

      const assertPreserved = async () => {
        expect(await bundle.dbContext.query('SELECT id FROM chat_pdf_drafts')).toEqual([{ id: draftId }]);
        expect(await bundle.dbContext.query('SELECT content FROM chat_messages WHERE conversation_id = $1 AND sender_type = $2', [convId, 'user']))
          .toEqual([{ content: 'keep-current' }]);
        // S21：进入维护即推进数据代，旧令牌失效；重新显式登录取得当前代凭据后核对失败记录。
        owner.token = await loginToken(bundle, owner.username, 'Password#2026');
        const runs = await bundle.app.inject({
          method: 'GET', url: '/api/v1/backups/runs', headers: { authorization: `Bearer ${owner.token}` },
        });
        const latestRestore = (runs.json().data.items as Array<{ triggerType: string; status: string; errorDetail: string | null }>)
          .find((item) => item.triggerType === 'restore');
        expect(latestRestore?.status).toBe('failed');
        expect(latestRestore?.errorDetail).toBe(RESTORE_UNCOMMITTED_DETAIL);
        expect(bundle.backupService.getMaintenanceState().accepting).toBe(true);
      };

      // 1) 另一连接持有数据库级会话独占锁：维护门保持关闭，单次等待不超过 5 秒后安全退出。
      const holder = new pg.Client({ connectionString: dbUrl });
      await holder.connect();
      await holder.query('SELECT pg_advisory_lock($1, $2)', [RESTORE_DB_LOCK_KEY_1, RESTORE_DB_LOCK_KEY_2]);
      const lockStart = Date.now();
      const lockedPromise = bundle.app.inject({
        method: 'POST', url: '/api/v1/backups/restore',
        headers: { authorization: `Bearer ${owner.token}` }, payload: { objectKey: backup.objectKey, confirmed: true },
      });
      await waitFor(() => bundle.backupService.getMaintenanceState().phase === 'restoring');
      // 恢复进行中：健康检查可访问，业务与配置请求被维护门挡住，重复恢复 409。
      expect((await bundle.app.inject({ method: 'GET', url: '/api/v1/health' })).statusCode).toBe(200);
      const blockedBusiness = await bundle.app.inject({
        method: 'GET', url: '/api/v1/memories?tier=shared', headers: { authorization: `Bearer ${owner.token}` },
      });
      expect(blockedBusiness.statusCode).toBe(503);
      expect((await bundle.app.inject({
        method: 'PUT', url: '/api/v1/settings/backup', headers: { authorization: `Bearer ${owner.token}` }, payload: {},
      })).statusCode).toBe(503);
      expect((await bundle.app.inject({
        method: 'POST', url: '/api/v1/backups/restore', headers: { authorization: `Bearer ${owner.token}` },
        payload: { objectKey: backup.objectKey, confirmed: true },
      })).statusCode).toBe(409);
      const runsDuringRestore = await bundle.app.inject({
        method: 'GET', url: '/api/v1/backups/runs', headers: { authorization: `Bearer ${owner.token}` },
      });
      expect(runsDuringRestore.statusCode).toBe(200);
      const locked = await lockedPromise;
      const lockElapsed = Date.now() - lockStart;
      expect(locked.statusCode).toBe(500);
      expect(lockElapsed).toBeGreaterThanOrEqual(4000);
      expect(lockElapsed).toBeLessThan(12000);
      await holder.query('SELECT pg_advisory_unlock($1, $2)', [RESTORE_DB_LOCK_KEY_1, RESTORE_DB_LOCK_KEY_2]);
      await holder.end();
      await assertPreserved();
      let diag = bundle.backupService.getRestoreDiagnostics();
      expect(diag.dedicatedConnectionOpen).toBe(false);
      expect(diag.lockHeld).toBe(false);
      expect(diag.lockReleased).toBe(true);

      // 2) COMMIT 发送前失败：确认回滚并保留原数据与草稿。
      faults.failBeforeCommit = true;
      const failBefore = await bundle.app.inject({
        method: 'POST', url: '/api/v1/backups/restore',
        headers: { authorization: `Bearer ${owner.token}` }, payload: { objectKey: backup.objectKey, confirmed: true },
      });
      expect(failBefore.statusCode).toBe(500);
      expect(failBefore.json().error.userMessage).toBe(RESTORE_UNCOMMITTED_DETAIL);
      await assertPreserved();
      diag = bundle.backupService.getRestoreDiagnostics();
      expect(diag.rollbackConfirmed).toBe(true);
      expect(diag.lockReleased).toBe(true);

      // 3) 回滚回执丢失：控制连接取得锁后确认原事务未提交。
      faults.failBeforeCommit = true;
      faults.loseRollbackReceipt = true;
      const lostRollback = await bundle.app.inject({
        method: 'POST', url: '/api/v1/backups/restore',
        headers: { authorization: `Bearer ${owner.token}` }, payload: { objectKey: backup.objectKey, confirmed: true },
      });
      expect(lostRollback.statusCode).toBe(500);
      await assertPreserved();
      diag = bundle.backupService.getRestoreDiagnostics();
      expect(diag.rollbackConfirmed).toBe(true);
      expect(diag.dedicatedConnectionOpen).toBe(false);
      expect(diag.lockReleased).toBe(true);

      // 4) 清除故障后正常恢复成功。
      delete faults.failBeforeCommit;
      delete faults.loseRollbackReceipt;
      const ok = await bundle.app.inject({
        method: 'POST', url: '/api/v1/backups/restore',
        headers: { authorization: `Bearer ${owner.token}` }, payload: { objectKey: backup.objectKey, confirmed: true },
      });
      expect(ok.statusCode).toBe(200);
      expect(ok.json().data.run.status).toBe('success');
      expect(await bundle.dbContext.query('SELECT count(*)::int AS count FROM chat_pdf_drafts')).toEqual([{ count: 0 }]);
      expect(await bundle.dbContext.query('SELECT content FROM chat_messages WHERE conversation_id = $1 AND sender_type = $2', [convId, 'user']))
        .toEqual([{ content: '在哪集合，几点？' }]);
    } finally {
      await bundle.close();
      await storage.close();
    }
  }, 120_000);

  it.runIf(hasPostgres)('PG 提交成功但回执丢失：控制连接按原 UUID 确认保存且不重复还原', async () => {
    const storage = await startMemoryWebDav();
    const dbUrl = await dispatchDatabaseUrl();
    const faults: RestoreFaultHooks = { loseCommitReceipt: true };
    const bundle = await createApp(baseAppOptions(dbUrl, { restoreFaults: faults }));
    try {
      const owner = await setupOwner(bundle, 'pgc');
      await configureWebDav(bundle, storage.endpoint, 'pgc');
      const convId = await addConversation(bundle, owner.userId);
      await seedMessages(bundle, convId);
      const backup = await createManualBackup(bundle, owner.token);
      await bundle.dbContext.query(`UPDATE chat_messages SET content = 'commit-lost' WHERE conversation_id = $1 AND sender_type = 'user'`, [convId]);
      const getsBefore = storage.getCount();
      const restoreRes = await bundle.app.inject({
        method: 'POST', url: '/api/v1/backups/restore',
        headers: { authorization: `Bearer ${owner.token}` },
        payload: { objectKey: backup.objectKey, confirmed: true },
      });
      expect(restoreRes.statusCode).toBe(200);
      expect(restoreRes.json().data.run.status).toBe('success');
      expect(restoreRes.json().data.run.errorDetail).toBeNull();
      expect(storage.getCount() - getsBefore).toBe(1);
      expect(await bundle.dbContext.query('SELECT content FROM chat_messages WHERE conversation_id = $1 AND sender_type = $2', [convId, 'user']))
        .toEqual([{ content: '在哪集合，几点？' }]);
      expect(await bundle.dbContext.query(
        `SELECT count(*)::int AS count FROM backup_runs WHERE trigger_type = 'restore'`
      )).toEqual([{ count: 1 }]);
      expect(await bundle.dbContext.query(
        `SELECT status, error_detail FROM backup_runs WHERE trigger_type = 'restore'`
      )).toEqual([{ status: 'success', error_detail: null }]);
      const diag = bundle.backupService.getRestoreDiagnostics();
      expect(diag.active).toBe(false);
      expect(diag.rollbackConfirmed).toBe(false);
      expect(diag.dedicatedConnectionOpen).toBe(false);
      expect(diag.lockHeld).toBe(false);
      expect(diag.lockReleased).toBe(true);
      expect(bundle.backupService.getMaintenanceState().accepting).toBe(true);
      expect((await bundle.app.inject({ method: 'GET', url: '/api/v1/health' })).statusCode).toBe(200);
    } finally {
      await bundle.close();
      await storage.close();
    }
  }, 90_000);

  it.runIf(hasPostgres)('PG 控制连接不可用：503 待核验、维护门与权限矩阵，重启续查确认已保存', async () => {
    const storage = await startMemoryWebDav();
    const dbUrl = await dispatchDatabaseUrl();
    const faults: RestoreFaultHooks = { loseCommitReceipt: true, controlUnavailable: true };
    const app1 = await createApp(baseAppOptions(dbUrl, { restoreFaults: faults }));
    let app2: Awaited<ReturnType<typeof createApp>> | null = null;
    try {
      const owner = await setupOwner(app1, 'pgp');
      const family = await addFamily(app1, owner.token);
      await configureWebDav(app1, storage.endpoint, 'pgp');
      const convId = await addConversation(app1, owner.userId);
      await seedMessages(app1, convId);
      const backup = await createManualBackup(app1, owner.token);
      await app1.dbContext.query(`UPDATE chat_messages SET content = 'pending-mutated' WHERE conversation_id = $1`, [convId]);

      const pending = await app1.app.inject({
        method: 'POST', url: '/api/v1/backups/restore',
        headers: { authorization: `Bearer ${owner.token}` },
        payload: { objectKey: backup.objectKey, confirmed: true },
      });
      expect(pending.statusCode).toBe(503);
      expect(pending.json().error.userMessage).toBe(RESTORE_PENDING_MESSAGE);
      const snapshot = app1.backupService.getMaintenanceState();
      expect(snapshot.phase).toBe('pending-verification');
      expect(snapshot.accepting).toBe(false);
      expect(snapshot.pendingRunId).toBeTruthy();

      // 待核验期间：健康检查与主人记录查询可用，其余业务/配置请求 503，重复恢复 409，家人仍 403。
      expect((await app1.app.inject({ method: 'GET', url: '/api/v1/health' })).statusCode).toBe(200);
      const runsOwner = await app1.app.inject({
        method: 'GET', url: '/api/v1/backups/runs', headers: { authorization: `Bearer ${owner.token}` },
      });
      expect(runsOwner.statusCode).toBe(200);
      const projected = (runsOwner.json().data.items as Array<{ triggerType: string; status: string; errorDetail: string | null }>)
        .find((item) => item.triggerType === 'restore');
      expect(projected).toMatchObject({ status: 'running', errorDetail: RESTORE_PENDING_MESSAGE });
      const business = await app1.app.inject({
        method: 'GET', url: '/api/v1/memories?tier=shared', headers: { authorization: `Bearer ${owner.token}` },
      });
      expect(business.statusCode).toBe(503);
      expect(business.json().error.userMessage).toBe(RESTORE_PENDING_MESSAGE);
      const configGet = await app1.app.inject({
        method: 'PUT', url: '/api/v1/settings/backup', headers: { authorization: `Bearer ${owner.token}` }, payload: {},
      });
      expect(configGet.statusCode).toBe(503);
      const duplicate = await app1.app.inject({
        method: 'POST', url: '/api/v1/backups/restore', headers: { authorization: `Bearer ${owner.token}` },
        payload: { objectKey: backup.objectKey, confirmed: true },
      });
      expect(duplicate.statusCode).toBe(409);
      expect((await app1.app.inject({
        method: 'GET', url: '/api/v1/backups/runs', headers: { authorization: `Bearer ${family.token}` },
      })).statusCode).toBe(403);
      expect((await app1.app.inject({
        method: 'POST', url: '/api/v1/backups/restore', headers: { authorization: `Bearer ${family.token}` },
        payload: { objectKey: backup.objectKey, confirmed: true },
      })).statusCode).toBe(403);
      expect((await app1.app.inject({
        method: 'GET', url: '/api/v1/code/attention', headers: { authorization: `Bearer ${family.token}` },
      })).statusCode).toBe(403);

      // 数据库实际已提交，审计行仍带内部待核验标记。
      const rawRow = await app1.dbContext.query<{ status: string; error_detail: string | null; sha256_hex: string }>(
        `SELECT status, error_detail, sha256_hex FROM backup_runs WHERE id = $1`, [snapshot.pendingRunId]
      );
      expect(rawRow[0]?.status).toBe('success');
      expect(rawRow[0]?.error_detail?.startsWith('NBOT_RESTORE_PENDING_V1:')).toBe(true);
      expect(rawRow[0]?.sha256_hex).toBe(backup.sha256Hex);
      await app1.close();

      // 重启时控制连接可用：启动核验确认保存、清除标记，再开放业务；恢复已推进数据代需重新登录。
      app2 = await createApp(baseAppOptions(dbUrl));
      const token = await loginToken(app2, owner.username, 'Password#2026');
      const runsAfter = await app2.app.inject({
        method: 'GET', url: '/api/v1/backups/runs', headers: { authorization: `Bearer ${token}` },
      });
      expect(runsAfter.statusCode).toBe(200);
      const finalItem = (runsAfter.json().data.items as Array<{ triggerType: string; status: string; errorDetail: string | null }>)
        .find((item) => item.triggerType === 'restore');
      expect(finalItem).toMatchObject({ status: 'success', errorDetail: null });
      expect(await app2.dbContext.query('SELECT content FROM chat_messages WHERE conversation_id = $1 AND sender_type = $2', [convId, 'user']))
        .toEqual([{ content: '在哪集合，几点？' }]);
      expect(await app2.dbContext.query('SELECT error_detail FROM backup_runs WHERE trigger_type = $1', ['restore']))
        .toEqual([{ error_detail: null }]);
      expect((await app2.app.inject({
        method: 'GET', url: '/api/v1/memories?tier=shared', headers: { authorization: `Bearer ${token}` },
      })).statusCode).toBe(200);
      expect(app2.backupService.getMaintenanceState().accepting).toBe(true);
    } finally {
      await app1.close().catch(() => undefined);
      if (app2) await app2.close();
      await storage.close();
    }
  }, 120_000);

  it.runIf(hasPostgres)('PG 回滚不明且控制不可用：待核验保持关门；查询复验与重启均确认未提交并保留原数据与草稿', async () => {
    const storage = await startMemoryWebDav();
    const dbUrl = await dispatchDatabaseUrl();
    const faults: RestoreFaultHooks = {
      failBeforeCommit: true,
      loseRollbackReceipt: true,
      controlUnavailable: true,
    };
    const app1 = await createApp(baseAppOptions(dbUrl, { restoreFaults: faults }));
    let app2: Awaited<ReturnType<typeof createApp>> | null = null;
    try {
      const owner = await setupOwner(app1, 'pgr');
      await configureWebDav(app1, storage.endpoint, 'pgr');
      const convId = await addConversation(app1, owner.userId);
      await seedMessages(app1, convId);
      const backup = await createManualBackup(app1, owner.token);
      await app1.dbContext.query(`UPDATE chat_messages SET content = 'rollback-current' WHERE conversation_id = $1 AND sender_type = 'user'`, [convId]);
      const draftId = randomUUID();
      await app1.dbContext.query(
        `INSERT INTO chat_pdf_drafts (id, conversation_id, uploader_user_id, display_name, state, expires_at)
         VALUES ($1, $2, $3, '回滚保留.pdf', 'unread', NOW() + INTERVAL '10 minutes')`,
        [draftId, convId, owner.userId]
      );

      const pending = await app1.app.inject({
        method: 'POST', url: '/api/v1/backups/restore',
        headers: { authorization: `Bearer ${owner.token}` },
        payload: { objectKey: backup.objectKey, confirmed: true },
      });
      expect(pending.statusCode).toBe(503);
      expect(app1.backupService.getMaintenanceState().phase).toBe('pending-verification');
      // 控制连接恢复后，查询原记录触发复验：确认未提交，记录失败并开放业务。
      faults.controlUnavailable = false;
      const runsResolved = await app1.app.inject({
        method: 'GET', url: '/api/v1/backups/runs', headers: { authorization: `Bearer ${owner.token}` },
      });
      expect(runsResolved.statusCode).toBe(200);
      const failedItem = (runsResolved.json().data.items as Array<{ triggerType: string; status: string; errorDetail: string | null }>)
        .find((item) => item.triggerType === 'restore');
      expect(failedItem).toMatchObject({ status: 'failed', errorDetail: RESTORE_UNCOMMITTED_DETAIL });
      expect(app1.backupService.getMaintenanceState().accepting).toBe(true);
      expect(await app1.dbContext.query('SELECT id FROM chat_pdf_drafts')).toEqual([{ id: draftId }]);
      expect(await app1.dbContext.query('SELECT content FROM chat_messages WHERE conversation_id = $1 AND sender_type = $2', [convId, 'user']))
        .toEqual([{ content: 'rollback-current' }]);
      owner.token = await loginToken(app1, owner.username, 'Password#2026');
      expect((await app1.app.inject({
        method: 'GET', url: '/api/v1/memories?tier=shared', headers: { authorization: `Bearer ${owner.token}` },
      })).statusCode).toBe(200);

      // 再制造一次回滚不明且控制不可用并直接重启：启动核验确认未提交后开放原有记录。
      faults.controlUnavailable = true;
      const pendingAgain = await app1.app.inject({
        method: 'POST', url: '/api/v1/backups/restore',
        headers: { authorization: `Bearer ${owner.token}` },
        payload: { objectKey: backup.objectKey, confirmed: true },
      });
      expect(pendingAgain.statusCode).toBe(503);
      await app1.close();

      app2 = await createApp(baseAppOptions(dbUrl));
      const token = await loginToken(app2, owner.username, 'Password#2026');
      const runsAfterRestart = await app2.app.inject({
        method: 'GET', url: '/api/v1/backups/runs', headers: { authorization: `Bearer ${token}` },
      });
      expect(runsAfterRestart.statusCode).toBe(200);
      const failedAfterRestart = (runsAfterRestart.json().data.items as Array<{ triggerType: string; status: string; errorDetail: string | null }>)
        .find((item) => item.triggerType === 'restore');
      expect(failedAfterRestart).toMatchObject({ status: 'failed', errorDetail: RESTORE_UNCOMMITTED_DETAIL });
      expect(await app2.dbContext.query('SELECT id FROM chat_pdf_drafts')).toEqual([{ id: draftId }]);
      expect(await app2.dbContext.query('SELECT content FROM chat_messages WHERE conversation_id = $1 AND sender_type = $2', [convId, 'user']))
        .toEqual([{ content: 'rollback-current' }]);
      expect((await app2.app.inject({
        method: 'GET', url: `/api/v1/conversations/${convId}/messages`, headers: { authorization: `Bearer ${token}` },
      })).statusCode).toBe(200);
      expect(app2.backupService.getMaintenanceState().accepting).toBe(true);
    } finally {
      await app1.close().catch(() => undefined);
      if (app2) await app2.close();
      await storage.close();
    }
  }, 120_000);
});
