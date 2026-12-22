import http from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import pg from 'pg';
import { redactSensitiveText } from '@nbot/shared';
import { createApp } from '../src/app.js';
import { createDbContext, type DbContext } from '../src/db/index.js';
import { decryptBuffer, encryptBuffer, sha256Hex } from '../src/lib/crypto.js';
import { BackupService } from '../src/services/backupService.js';
import { matchesFiveFieldCron } from '../src/services/backupService.js';
import { CodeAttentionService } from '../src/services/codeAttention.js';
import { signAccessToken } from '../src/services/authService.js';
import { RESTORE_UNCOMMITTED_DETAIL } from '../src/services/backupRestoreMaintenance.js';
import { dispatchDatabaseUrl, isolatedDispatchDatabase } from './dispatchDatabase.js';
import { makeChatPdf, pdfUpload } from './chatPdfFixture.js';

const testMasterKey = 'nbot-s12-master-key-32bytes-safe!';
const testBackupKey = 'nbot-s12-backup-enc-key-32bytes!!';
const migrationsDir = fileURLToPath(new URL('../drizzle/', import.meta.url));

/** S19 起新协议要求 sid/数据代绑定；测试夹具在指定库插入真实登录会话行并读取当前代。 */
async function insertBoundTestSession(db: DbContext, userId: string, prefix: string): Promise<string> {
  const [session] = await db.query<{ id: string }>(
    `INSERT INTO user_sessions (user_id, device_type, device_label, refresh_hash)
     VALUES ($1, 'web', $2, $3) RETURNING id`,
    [userId, prefix.slice(0, 64), `hash-${randomUUID()}`]
  );
  return session!.id;
}

async function currentTestDataEpoch(db: DbContext): Promise<string> {
  const [row] = await db.query<{ data_epoch: string }>(
    'SELECT data_epoch::text AS data_epoch FROM backup_restore_data_epoch WHERE singleton'
  );
  return row!.data_epoch;
}

/** S21 起恢复先推进数据代：旧访问令牌按契约失效，后续 HTTP/WS 验证必须用当前代新登录或新签名令牌。 */
async function loginAuth(
  bundle: Awaited<ReturnType<typeof createApp>>,
  username: string,
  password: string
): Promise<{ token: string; auth: { authorization: string } }> {
  const res = await bundle.app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { username, password } });
  expect(res.statusCode, res.body).toBe(200);
  const token = res.json().data.accessToken as string;
  return { token, auth: { authorization: `Bearer ${token}` } };
}

function createBackupService(
  dbContext: DbContext,
  databaseUrl: string,
  extra: Partial<ConstructorParameters<typeof BackupService>[0]> = {}
): BackupService {
  return new BackupService({
    dbContext,
    clientHub: { broadcastToRole: () => undefined } as never,
    logger: { warn: () => undefined, info: () => undefined, error: () => undefined } as never,
    masterKey: testMasterKey,
    backupKey: testBackupKey,
    databaseUrl,
    enableScheduler: false,
    ...extra,
  });
}

async function restoreArchiveViaService(
  service: BackupService,
  archive: Buffer,
  options: { requestId?: string; owner?: { sub: string; tokenVersion: number } } = {}
) {
  await service.saveConfig({
    targetType: 'webdav',
    endpoint: 'http://127.0.0.1:9/dav',
    bucket: '',
    region: 'auto',
    prefix: 'b3',
    accessKey: '',
    secretKey: '',
    username: 'fixture',
    password: 'fixture-password',
    cronExpr: '0 3 * * *',
    retentionDays: 7,
    enabled: false,
  });
  const envelope = {
    format: 'pg_custom',
    exportedAt: new Date().toISOString(),
    pgDumpBase64: archive.toString('base64'),
  };
  const blob = Buffer.concat([
    Buffer.from('NBOTBK01', 'ascii'),
    encryptBuffer(gzipSync(Buffer.from(JSON.stringify(envelope), 'utf8')), testBackupKey),
  ]);
  (service as unknown as {
    downloadObjectToFile: (
      targetType: unknown,
      target: unknown,
      objectKey: string,
      destPath: string
    ) => Promise<{ sizeBytes: number; digest: string }>;
  }).downloadObjectToFile = async (_targetType, _target, _objectKey, destPath) => {
    await writeFile(destPath, blob);
    return { sizeBytes: blob.byteLength, digest: sha256Hex(blob) };
  };
  return service.restoreBackup(`b3/${randomUUID()}.nbotbk.enc`, options);
}

async function snapshotBusinessDb(db: DbContext, options: { includeDrafts?: boolean } = {}) {
  const tables = ['users', 'conversations', 'chat_messages',
    ...(options.includeDrafts === false ? [] : ['chat_pdf_drafts']),
    'worker_nodes', 'authorized_projects', 'code_sessions', 'code_messages', 'code_approvals', 'code_questions',
    'code_attention_meta', 'code_attention_owner_state', 'code_attention_events',
    'code_attention_group_cache_meta', 'code_attention_recent_groups',
    'code_session_context_cache', '_nbot_migrations'];
  const rows: Record<string, unknown> = {};
  for (const table of tables) rows[table] = await db.query(`SELECT * FROM ${table} ORDER BY 1`);
  const columns = await db.query(`SELECT table_name, column_name, data_type FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = ANY($1::text[]) ORDER BY table_name, ordinal_position`,
  [tables.filter((table) => table !== '_nbot_migrations')]);
  const constraints = await db.query(`SELECT conname, contype, conrelid::regclass::text AS table_name
    FROM pg_constraint WHERE connamespace = 'public'::regnamespace ORDER BY conname`);
  const indexes = await db.query(`SELECT indexname, indexdef FROM pg_indexes
    WHERE schemaname = 'public' ORDER BY indexname`);
  let sequence: unknown[] = [];
  const seqPresent = await db.query<{ present: string | null }>(
    `SELECT to_regclass('public.s13_restore_seq')::text AS present`);
  if (seqPresent[0]?.present) {
    sequence = await db.query(`SELECT last_value::text AS last_value, is_called FROM public.s13_restore_seq`);
  }
  return { rows, columns, constraints, indexes, sequence };
}

async function startMemoryWebDav() {
  const objects = new Map<string, Buffer>();
  const server = http.createServer(async (req, res) => {
    const key = (req.url ?? '/').split('?')[0]!;
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    if (req.method === 'PUT') {
      objects.set(key, Buffer.concat(chunks));
      res.writeHead(201);
      res.end('Created');
      return;
    }
    if (req.method === 'GET') {
      const found = objects.get(key);
      if (!found) {
        res.writeHead(404);
        res.end('Not Found');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(found);
      return;
    }
    res.writeHead(204);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    endpoint: `http://127.0.0.1:${port}/dav`,
    objects,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

/** 连接 /ws/client 并收集下行事件（用于验证 backup.failed 严格仅推主人、对家人 0 泄露） */
async function connectWsCollector(
  wsBase: string,
  token: string
): Promise<{
  ws: WebSocket;
  events: Array<{ type: string; payload?: Record<string, unknown> }>;
  close: () => Promise<void>;
}> {
  const events: Array<{ type: string; payload?: Record<string, unknown> }> = [];
  const ws = new WebSocket(`${wsBase}/ws/client?token=${encodeURIComponent(token)}`);
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  ws.on('message', (raw) => {
    try {
      events.push(
        JSON.parse(raw.toString('utf8')) as {
          type: string;
          payload?: Record<string, unknown>;
        }
      );
    } catch {
      // 忽略非 JSON 帧
    }
  });
  return {
    ws,
    events,
    close: () =>
      new Promise<void>((resolve) => {
        if (ws.readyState === WebSocket.CLOSED) return resolve();
        ws.once('close', () => resolve());
        ws.close();
      }),
  };
}

describe('S12 异地加密备份、篡改拦截恢复、WebDAV 适配与主人独占失败告警验证', () => {
  const testMasterKey = 'nbot-s12-master-key-32bytes-safe!';
  const testJwtSecret = 'nbot-s12-jwt-secret-32bytes-safe!';
  const testBackupKey = 'nbot-s12-backup-enc-key-32bytes!!';

  // 实际 PostgreSQL 工具生成的 TOC 保留临时表结构，排除了它的数据。
  it.runIf(Boolean(process.env.NBOT_DISPATCH_TEST_POSTGRES_URL))('原生 pg_dump 保留 PDF 表定义而排除数据', async () => {
    const bundle = await createApp({ databaseUrl: await dispatchDatabaseUrl(), logger: false,
      masterKey: testMasterKey, jwtSecret: testJwtSecret, enableBackupScheduler: false });
    try {
      const envelope = await bundle.backupService['exportDatabaseEnvelope']();
      expect(envelope.format).toBe('pg_custom');
      const toc = spawnSync('pg_restore', ['--list'], { input: Buffer.from(envelope.pgDumpBase64!, 'base64'), encoding: 'utf8' });
      expect(toc.status, toc.stderr).toBe(0);
      expect(toc.stdout).toMatch(/TABLE public chat_pdf_drafts\b/);
      expect(toc.stdout).not.toMatch(/TABLE DATA public chat_pdf_drafts\b/);
      for (const table of ['code_attention_group_cache_meta', 'code_attention_recent_groups']) {
        expect(toc.stdout).toMatch(new RegExp(`TABLE public ${table}\\b`));
        expect(toc.stdout).not.toMatch(new RegExp(`TABLE DATA public ${table}\\b`));
      }
    } finally {
      await bundle.close();
    }
  });

  it('Cron 匹配准确、S3/WebDAV 端到端加密零明文、1 字节篡改拒恢复零改动、失败仅推主人 WS 对家人 0 泄露', async () => {
    // 1. 校验 5 段 Cron 表达式匹配精度及数据库连接串凭据脱敏
    expect(matchesFiveFieldCron('0 3 * * *', new Date(2026, 11, 7, 3, 0))).toBe(true);
    expect(matchesFiveFieldCron('0 3 * * *', new Date(2026, 11, 7, 3, 1))).toBe(false);
    expect(matchesFiveFieldCron('*/15 * * * *', new Date(2026, 11, 7, 10, 30))).toBe(true);
    expect(
      redactSensitiveText('pg_dump postgres://nbot:SuperDbPass99!@pg:5432/nbot failed')
    ).not.toContain('SuperDbPass99!');

    // 2. 启动内存 Mock S3/R2 与 Mock WebDAV 存储服务端
    const s3Objects = new Map<string, Buffer>();
    const s3AuthHeaders: string[] = [];
    let s3FailMode = false;

    const s3Server = http.createServer(async (req, res) => {
      const key = (req.url ?? '/').replace(/^\/+/, '');
      const chunks: Buffer[] = [];
      for await (const c of req) {
        chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      }
      const body = Buffer.concat(chunks);
      if (req.headers.authorization) {
        s3AuthHeaders.push(String(req.headers.authorization));
      }
      if (s3FailMode && req.method === 'PUT') {
        res.writeHead(503, { 'Content-Type': 'text/plain' });
        res.end('Simulated S3 outage with key AKIA_TEST_SECRET_S12');
        return;
      }
      if (req.method === 'PUT') {
        s3Objects.set(key, body);
        res.writeHead(200);
        res.end('OK');
        return;
      }
      if (req.method === 'GET') {
        const found = s3Objects.get(key);
        if (!found) {
          res.writeHead(404);
          res.end('Not Found');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        res.end(found);
        return;
      }
      if (req.method === 'DELETE') {
        s3Objects.delete(key);
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(405);
      res.end();
    });

    const davObjects = new Map<string, Buffer>();
    const davAuthHeaders: string[] = [];
    const davMkcolPaths: string[] = [];
    const davServer = http.createServer(async (req, res) => {
      const key = (req.url ?? '/').replace(/^\/+/, '');
      const chunks: Buffer[] = [];
      for await (const c of req) {
        chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      }
      if (req.headers.authorization) {
        davAuthHeaders.push(String(req.headers.authorization));
      }
      if (req.method === 'MKCOL') {
        davMkcolPaths.push(key);
        res.writeHead(201);
        res.end();
        return;
      }
      if (req.method === 'PUT') {
        davObjects.set(key, Buffer.concat(chunks));
        res.writeHead(201);
        res.end('Created');
        return;
      }
      if (req.method === 'GET') {
        const found = davObjects.get(key);
        if (!found) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200);
        res.end(found);
        return;
      }
      res.writeHead(204);
      res.end();
    });

    const s3Url = await new Promise<string>((resolve) => {
      s3Server.listen(0, '127.0.0.1', () => {
        const addr = s3Server.address();
        const port = typeof addr === 'object' && addr ? addr.port : 0;
        resolve(`http://127.0.0.1:${port}`);
      });
    });
    const davUrl = await new Promise<string>((resolve) => {
      davServer.listen(0, '127.0.0.1', () => {
        const addr = davServer.address();
        const port = typeof addr === 'object' && addr ? addr.port : 0;
        resolve(`http://127.0.0.1:${port}/davroot`);
      });
    });

    const bundle = await createApp({
      databaseUrl: 'pglite://memory',
      logger: false,
      masterKey: testMasterKey,
      jwtSecret: testJwtSecret,
      backupKey: testBackupKey,
      backupStorageTimeoutMs: 5000,
      enableBackupScheduler: false,
      corsOrigin: 'https://nbot.example.com',
    });

    let ownerWs: Awaited<ReturnType<typeof connectWsCollector>> | null = null;
    let partnerWs: Awaited<ReturnType<typeof connectWsCollector>> | null = null;

    try {
      // 校验配置单域名 CORS_ORIGIN 时仍自动放行安卓 APK（https://localhost）与 Tauri 桌面端（http://tauri.localhost）预检，同时拒绝未知外域
      for (const allowedOrigin of [
        'https://nbot.example.com',
        'https://localhost',
        'http://tauri.localhost',
        'tauri://localhost',
      ]) {
        for (const method of ['POST', 'PATCH', 'PUT', 'DELETE']) {
          const preflight = await bundle.app.inject({
            method: 'OPTIONS',
            url: '/api/v1/auth/login',
            headers: {
              origin: allowedOrigin,
              'access-control-request-method': method,
              'access-control-request-headers': 'content-type,authorization',
            },
          });
          expect(preflight.headers['access-control-allow-origin']).toBe(
            allowedOrigin
          );
          expect(
            String(preflight.headers['access-control-allow-methods'] ?? '')
              .split(',')
              .map((allowed) => allowed.trim())
          ).toContain(method);
        }
      }
      const blockedPreflight = await bundle.app.inject({
        method: 'OPTIONS',
        url: '/api/v1/auth/login',
        headers: {
          origin: 'https://evil.example.com',
          'access-control-request-method': 'POST',
        },
      });
      expect(blockedPreflight.headers['access-control-allow-origin']).not.toBe(
        'https://evil.example.com'
      );

      const addr = await bundle.app.listen({ host: '127.0.0.1', port: 0 });
      const wsBase = addr.replace(/^http/, 'ws');

      // 初始化主人与伴侣（普通家人）
      const ownerRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/auth/setup-owner',
        payload: {
          username: 'owner_s12',
          displayName: '主人',
          password: 'Password#2026',
        },
      });
      let ownerToken: string = ownerRes.json().data.accessToken;

      const invRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/family/invites',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { expiresHours: 24, maxUses: 1 },
      });
      const partnerRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/auth/join-invite',
        payload: {
          inviteCode: invRes.json().data.code,
          displayName: '伴侣',
          username: 'partner',
          password: 'Family#2026',
          deviceType: 'android',
        },
      });
      let partnerToken: string = partnerRes.json().data.accessToken;

      ownerWs = await connectWsCollector(wsBase, ownerToken);
      partnerWs = await connectWsCollector(wsBase, partnerToken);

      // 写入含敏感语义的业务数据，供后续核验上传密文绝不含明文与恢复一致性
      const memSharedRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/memories',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { tier: 'shared', content: '妈妈对海鲜过敏-备份验证' },
      });
      expect(memSharedRes.statusCode).toBe(201);
      const sharedMemId: string = memSharedRes.json().data.id;

      const privMemRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/memories',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { tier: 'private', content: '伴侣生日惊喜藏在书房抽屉' },
      });
      expect(privMemRes.statusCode).toBe(201);

      const providerRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/settings/providers',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: {
          name: 'BackupTestProvider',
          kind: 'openai_compat',
          baseUrl: 'https://api.example.com/v1',
          apiKey: 'sk-super-secret-backup-key-9999',
        },
      });
      expect(providerRes.statusCode).toBe(201);
      const providerId: string = providerRes.json().data.id;

      // 3. 普通家人访问全部 5 条备份接口一律 403
      for (const req of [
        { method: 'GET' as const, url: '/api/v1/settings/backup' },
        {
          method: 'PUT' as const,
          url: '/api/v1/settings/backup',
          payload: {
            targetType: 's3_r2',
            endpoint: s3Url,
            bucket: 'nbot-vault',
          },
        },
        { method: 'GET' as const, url: '/api/v1/backups/runs' },
        { method: 'POST' as const, url: '/api/v1/backups/run' },
        {
          method: 'POST' as const,
          url: '/api/v1/backups/restore',
          payload: { objectKey: 'daily/test.enc', confirmed: true },
        },
      ]) {
        const denied = await bundle.app.inject({
          method: req.method,
          url: req.url,
          headers: { authorization: `Bearer ${partnerToken}` },
          payload: req.payload,
        });
        expect(denied.statusCode).toBe(403);
      }

      // 4. 配置 Mock S3/R2（断言响应脱敏不回显 AK/SK）
      const saveCfgRes = await bundle.app.inject({
        method: 'PUT',
        url: '/api/v1/settings/backup',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: {
          targetType: 's3_r2',
          endpoint: s3Url,
          bucket: 'nbot-vault',
          region: 'auto',
          prefix: 'daily',
          accessKey: 'AKIA_TEST_ACCESS_S12',
          secretKey: 'AKIA_TEST_SECRET_S12',
          cronExpr: '0 3 * * *',
          retentionDays: 14,
          enabled: true,
        },
      });
      expect(saveCfgRes.statusCode).toBe(200);
      const cfgJsonStr = JSON.stringify(saveCfgRes.json());
      expect(cfgJsonStr).not.toContain('AKIA_TEST_ACCESS_S12');
      expect(cfgJsonStr).not.toContain('AKIA_TEST_SECRET_S12');
      expect(saveCfgRes.json().data.hasCredentials).toBe(true);

      // 留空地址与密钥更新 retentionDays -> 保留原有加密地址与凭据
      const editCfgRes = await bundle.app.inject({
        method: 'PUT',
        url: '/api/v1/settings/backup',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: {
          targetType: 's3_r2',
          endpoint: '',
          bucket: 'nbot-vault',
          region: 'auto',
          prefix: 'daily',
          cronExpr: '0 3 * * *',
          retentionDays: 30,
          enabled: true,
        },
      });
      expect(editCfgRes.statusCode).toBe(200);
      expect(editCfgRes.json().data.retentionDays).toBe(30);
      expect(editCfgRes.json().data.endpointMask).toContain('127.0.0.1');

      const [owner] = await bundle.dbContext.query<{ id: string }>(`SELECT id FROM users WHERE role = 'owner'`);
      const [conversation] = await bundle.dbContext.query<{ id: string }>(`INSERT INTO conversations (kind, title, created_by)
        VALUES ('dm', '备份附件验证', $1) RETURNING id`, [owner.id]);
      await bundle.dbContext.query(`INSERT INTO conversation_members (conversation_id, member_type, user_id)
        VALUES ($1, 'user', $2)`, [conversation.id, owner.id]);
      const draftId = randomUUID();
      const fixturePdf = pdfUpload(makeChatPdf(['临时附件正文']));
      const pdfResponse = await bundle.app.inject({ method: 'POST',
        url: `/api/v1/conversations/${conversation.id}/pdf-drafts/${draftId}`,
        payload: fixturePdf.payload, headers: { ...fixturePdf.headers, authorization: `Bearer ${ownerToken}` } });
      expect(pdfResponse.statusCode).toBe(201);

      // 5. 触发手动立即加密备份 -> 断言零明文、SigV4 签名与 SHA-256 严格吻合
      const runRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/backups/run',
        headers: { authorization: `Bearer ${ownerToken}` },
      });
      expect(runRes.statusCode).toBe(200);
      const run = runRes.json().data.run as {
        id: string;
        status: string;
        objectKey: string;
        sizeBytes: number;
        sha256Hex: string;
      };
      expect(run.status).toBe('success');
      expect(s3AuthHeaders.some((h) => h.startsWith('AWS4-HMAC-SHA256 '))).toBe(
        true
      );

      const storedKey = `nbot-vault/${run.objectKey}`;
      const uploadedBuf = s3Objects.get(storedKey);
      expect(uploadedBuf).toBeDefined();
      expect(uploadedBuf!.byteLength).toBe(run.sizeBytes);
      expect(sha256Hex(uploadedBuf!)).toBe(run.sha256Hex);
      expect(uploadedBuf!.subarray(0, 8).toString('ascii')).toBe('NBOTBK01');
      const snapshot = JSON.parse(gunzipSync(decryptBuffer(uploadedBuf!.subarray(8), testBackupKey)).toString('utf8'));
      expect(snapshot.tables).not.toHaveProperty('chat_pdf_drafts');
      expect(JSON.stringify(snapshot)).not.toContain(draftId);

      // 严禁在远端上传密文中检索到任何明文记忆、用户名或 API Key
      const rawTextUtf8 = uploadedBuf!.toString('utf8');
      const rawTextLatin = uploadedBuf!.toString('latin1');
      for (const secretText of [
        '妈妈对海鲜过敏-备份验证',
        '伴侣生日惊喜藏在书房抽屉',
        'sk-super-secret-backup-key-9999',
        'owner_s12',
      ]) {
        expect(rawTextUtf8).not.toContain(secretText);
        expect(rawTextLatin).not.toContain(secretText);
      }

      // 6. 删除共享记忆与模型源后先做「篡改密文 1 字节」恢复测试 -> 必须校验失败且当前库 0 改动
      await bundle.app.inject({
        method: 'DELETE',
        url: `/api/v1/memories/${sharedMemId}`,
        headers: { authorization: `Bearer ${ownerToken}` },
      });
      await bundle.app.inject({
        method: 'DELETE',
        url: `/api/v1/settings/providers/${providerId}`,
        headers: { authorization: `Bearer ${ownerToken}` },
      });
      const tampered = Buffer.from(uploadedBuf!);
      tampered[tampered.length - 5] ^= 0xff;
      s3Objects.set(storedKey, tampered);

      const badRestoreRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/backups/restore',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { objectKey: run.objectKey, confirmed: true },
      });
      expect(badRestoreRes.statusCode).toBe(422);
      expect(await bundle.dbContext.query('SELECT id FROM chat_pdf_drafts')).toEqual([{ id: draftId }]);

      // 确认被篡改备份拒绝恢复后，当前库仍维持现状（未破坏或写入半截数据）
      const memAfterBadRestore = await bundle.app.inject({
        method: 'GET',
        url: '/api/v1/memories?tier=shared',
        headers: { authorization: `Bearer ${ownerToken}` },
      });
      expect(memAfterBadRestore.json().data.items).toHaveLength(0);

      // 7. 还原未篡改密文 -> 执行二次确认恢复 -> 被删共享记忆完整复活
      s3Objects.set(storedKey, uploadedBuf!);
      const okRestoreRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/backups/restore',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { objectKey: run.objectKey, confirmed: true },
      });
      expect(okRestoreRes.statusCode).toBe(200);
      expect(okRestoreRes.json().data.run.status).toBe('success');
      expect(await bundle.dbContext.query('SELECT id FROM chat_pdf_drafts')).toEqual([]);
      // S21：恢复推进数据代后旧令牌失效；主人与家人均通过原显式登录入口重新取得当前代凭据。
      ownerToken = (await loginAuth(bundle, 'owner_s12', 'Password#2026')).token;
      partnerToken = (await loginAuth(bundle, 'partner', 'Family#2026')).token;

      const memRestored = await bundle.app.inject({
        method: 'GET',
        url: '/api/v1/memories?tier=shared',
        headers: { authorization: `Bearer ${ownerToken}` },
      });
      expect(
        memRestored
          .json()
          .data.items.some(
            (m: { content: string }) => m.content === '妈妈对海鲜过敏-备份验证'
          )
      ).toBe(true);
      const provRestored = await bundle.app.inject({
        method: 'GET',
        url: '/api/v1/settings/providers',
        headers: { authorization: `Bearer ${ownerToken}` },
      });
      expect(
        provRestored
          .json()
          .data.items.some(
            (p: { name: string }) => p.name === 'BackupTestProvider'
          )
      ).toBe(true);

      // 恢复维护关闭了旧实时连接；主人在恢复后重新建立连接并重新鉴权。
      await ownerWs.close();
      await partnerWs.close();
      ownerWs = await connectWsCollector(wsBase, ownerToken);
      partnerWs = await connectWsCollector(wsBase, partnerToken);

      // 8. 模拟 S3 上传 503 故障 -> 记失败日志、擦除明文密钥、本地数据完好、仅主人 WS 收 backup.failed，伴侣 WS 0 条
      s3FailMode = true;
      const failRunRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/backups/run',
        headers: { authorization: `Bearer ${ownerToken}` },
      });
      expect(failRunRes.statusCode).toBe(502);

      await new Promise((r) => setTimeout(r, 120));
      const ownerAlerts = ownerWs.events.filter((e) => e.type === 'backup.failed');
      const partnerAlerts = partnerWs.events.filter(
        (e) => e.type === 'backup.failed'
      );
      expect(ownerAlerts.length).toBeGreaterThanOrEqual(1);
      expect(partnerAlerts).toHaveLength(0);

      const runsAfterFail = await bundle.app.inject({
        method: 'GET',
        url: '/api/v1/backups/runs',
        headers: { authorization: `Bearer ${ownerToken}` },
      });
      const lastFailed = runsAfterFail.json().data.lastFailedRun as {
        status: string;
        errorDetail: string;
      } | null;
      expect(lastFailed?.status).toBe('failed');
      expect(lastFailed?.errorDetail ?? '').not.toContain('AKIA_TEST_SECRET_S12');

      // 9. 切换 WebDAV 目标并验证定时巡检触发上传（携带 Basic 鉴权）
      const davSave = await bundle.app.inject({
        method: 'PUT',
        url: '/api/v1/settings/backup',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: {
          targetType: 'webdav',
          endpoint: davUrl,
          prefix: 'family',
          username: 'dav_user',
          password: 'dav_secret_password',
          cronExpr: '0 3 * * *',
          retentionDays: 7,
          enabled: true,
        },
      });
      expect(davSave.statusCode).toBe(200);
      expect(JSON.stringify(davSave.json())).not.toContain('dav_secret_password');

      const triggered = await bundle.backupService.tickScheduler(
        new Date(2026, 11, 7, 3, 0)
      );
      expect(triggered).toBe(true);
      expect(davMkcolPaths.length).toBeGreaterThanOrEqual(1);
      expect(davObjects.size).toBe(1);
      expect(davAuthHeaders.some((h) => h.startsWith('Basic '))).toBe(true);
    } finally {
      if (ownerWs) await ownerWs.close();
      if (partnerWs) await partnerWs.close();
      await bundle.close();
      await new Promise<void>((r) => {
        s3Server.closeAllConnections();
        s3Server.close(() => r());
      });
      await new Promise<void>((r) => {
        davServer.closeAllConnections();
        davServer.close(() => r());
      });
    }
  });

  it('E-I01 逻辑备份往返恢复收件箱已读/忽略/免打扰与扫描证据', async () => {
    const storage = await startMemoryWebDav();
    const bundle = await createApp({
      databaseUrl: 'pglite://memory',
      logger: false,
      masterKey: testMasterKey,
      jwtSecret: testJwtSecret,
      backupKey: testBackupKey,
      enableBackupScheduler: false,
    });
    try {
      const ownerPassword = `Test-${randomUUID()}`;
      const setup = await bundle.app.inject({ method: 'POST', url: '/api/v1/auth/setup-owner',
        payload: { username: 'b4_owner', displayName: 'B4', password: ownerPassword } });
      expect(setup.statusCode).toBe(201);
      const token = setup.json().data.accessToken as string;
      const ownerId = setup.json().data.user.id as string;
      const auth = { authorization: `Bearer ${token}` };
      const [node] = await bundle.dbContext.query<{ id: string }>(
        "INSERT INTO worker_nodes (node_key, hostname, platform) VALUES ('b4-node','local','win32') RETURNING id");
      const [project] = await bundle.dbContext.query<{ id: string }>(
        "INSERT INTO authorized_projects (worker_node_id, name, abs_path) VALUES ($1,'b4','C:/b4') RETURNING id", [node.id]);
      const [session] = await bundle.dbContext.query<{ id: string }>(
        "INSERT INTO code_sessions (project_id, agent_id, title) VALUES ($1,'codex','B4') RETURNING id", [project.id]);
      const [conversation] = await bundle.dbContext.query<{ id: string }>(
        "INSERT INTO conversations (kind, title, created_by) VALUES ('dm','B4', $1) RETURNING id", [ownerId]);
      await bundle.dbContext.query(`INSERT INTO conversation_members (conversation_id, member_type, user_id)
        VALUES ($1, 'user', $2)`, [conversation.id, ownerId]);
      await bundle.dbContext.query(`INSERT INTO chat_messages (conversation_id, sender_type, content)
        VALUES ($1, 'user', 'B4 历史消息')`, [conversation.id]);
      const [readEvent, peerEvent] = await bundle.dbContext.query<{ id: string }>(`INSERT INTO code_attention_events
        (id, owner_user_id, code_session_id, kind, source_key, occurred_at)
        VALUES ($1, $3, $4, 'failed', 'run:seq:1', NOW() - INTERVAL '1 minute'),
               ($2, $3, $4, 'failed', 'run:seq:3', NOW() - INTERVAL '1 minute')
        RETURNING id`, [randomUUID(), randomUUID(), ownerId, session.id]);
      const [earlierEvent] = await bundle.dbContext.query<{ id: string }>(`INSERT INTO code_attention_events
        (id, owner_user_id, code_session_id, kind, source_key, occurred_at)
        VALUES ($1, $2, $3, 'failed', 'run:seq:4', NOW() - INTERVAL '30 minutes') RETURNING id`,
      [randomUUID(), ownerId, session.id]);
      const [ignoredEvent] = await bundle.dbContext.query<{ id: string }>(`INSERT INTO code_attention_events
        (id, owner_user_id, code_session_id, kind, source_key, occurred_at)
        VALUES ($1, $2, $3, 'disconnected', 'run:seq:2', NOW()) RETURNING id`, [randomUUID(), ownerId, session.id]);
      expect((await bundle.app.inject({ method: 'PATCH', url: '/api/v1/code/attention/preferences', headers: auth,
        payload: { quiet: true } })).statusCode).toBe(200);
      // S19：旧 read 已停用，既有业务读态改用新版逐条手动标读入口。
      for (const eventId of [readEvent!.id, peerEvent!.id, earlierEvent!.id]) {
        expect((await bundle.app.inject({ method: 'PATCH', url: `/api/v1/code/attention/events/${eventId}/read`,
          headers: auth })).statusCode).toBe(200);
      }
      expect((await bundle.app.inject({ method: 'PATCH', url: '/api/v1/code/attention/events', headers: auth,
        payload: { action: 'ignore', ids: [ignoredEvent!.id] } })).statusCode).toBe(200);
      const scannedAt = '2026-03-04T05:06:07.000Z';
      const customForwardFrom = '2026-02-03T04:05:06.000Z';
      await bundle.dbContext.query(`UPDATE code_attention_meta SET forward_from = $1::timestamptz`, [customForwardFrom]);
      await bundle.dbContext.query(`INSERT INTO code_session_context_cache
        (code_session_id, scope_key, settings_key, worker_node_id, scan_generation, last_scanned_at, snapshot, read_evidence)
        VALUES ($1, $2, $3, $4, 2, $5::timestamptz, $6::jsonb, $7::jsonb)`, [session.id,
        'a'.repeat(64), 'b'.repeat(64), node.id, scannedAt,
        JSON.stringify({ lastScannedAt: scannedAt, coverage: 'complete', files: [], checked: [], skipped: [],
          relations: [], addons: [] }),
        JSON.stringify({ 'rule:AGENTS.md': { lastReadAt: scannedAt, purpose: 'injection' } })]);
      const draftId = randomUUID();
      await bundle.dbContext.query(`INSERT INTO chat_pdf_drafts
        (id, conversation_id, uploader_user_id, display_name, state, expires_at)
        VALUES ($1, $2, $3, '临时.pdf', 'unread', NOW() + INTERVAL '10 minutes')`, [draftId, conversation.id, ownerId]);

      const attentionBefore = (await bundle.app.inject({ url: '/api/v1/code/attention', headers: auth })).json().data;
      const rowsBefore = await snapshotBusinessDb(bundle.dbContext, { includeDrafts: false });
      await bundle.backupService.saveConfig({ targetType: 'webdav', endpoint: storage.endpoint, bucket: '',
        region: 'auto', prefix: 'b4', accessKey: '', secretKey: '', username: 'u', password: 'p',
        cronExpr: '0 3 * * *', retentionDays: 7, enabled: false });
      const run = await bundle.backupService.runBackup('manual');
      expect(run.status).toBe('success');
      const uploaded = [...storage.objects.values()][0]!;
      const snapshot = JSON.parse(gunzipSync(decryptBuffer(uploaded.subarray(8), testBackupKey)).toString('utf8'));
      expect(snapshot.tables).toHaveProperty('code_attention_meta');
      expect(snapshot.tables).toHaveProperty('code_attention_owner_state');
      expect(snapshot.tables).toHaveProperty('code_attention_events');
      expect(snapshot.tables).toHaveProperty('code_session_context_cache');
      expect(snapshot.tables).not.toHaveProperty('chat_pdf_drafts');
      expect(snapshot.tables).not.toHaveProperty('code_attention_group_cache_meta');
      expect(snapshot.tables).not.toHaveProperty('code_attention_recent_groups');
      expect(JSON.stringify(snapshot)).not.toContain(draftId);

      // 备份后临时关闭免打扰以取得恢复前的真实列表与组详情游标；备份中的免打扰原值仍为 true。
      expect((await bundle.app.inject({ method: 'PATCH', url: '/api/v1/code/attention/preferences', headers: auth,
        payload: { quiet: false } })).statusCode).toBe(200);
      const attentionPageBefore = await bundle.app.inject({ url: '/api/v1/code/attention?view=recent&limit=1', headers: auth });
      expect(attentionPageBefore.statusCode).toBe(200);
      const oldListCursor = attentionPageBefore.json().data.nextCursor as string;
      const oldRevision = attentionPageBefore.json().data.revision as string;
      expect(oldListCursor).toBeTruthy();
      const oldGroup = attentionPageBefore.json().data.recent[0] as { id: string; sourceCount: number };
      expect(oldGroup.sourceCount).toBe(2);
      const groupPageBefore = await bundle.app.inject({
        url: `/api/v1/code/attention/groups/${oldGroup.id}?revision=${oldRevision}&limit=1`, headers: auth });
      expect(groupPageBefore.statusCode).toBe(200);
      const oldGroupCursor = groupPageBefore.json().data.cursor as string;
      expect(oldGroupCursor).toBeTruthy();

      // 修改现库后恢复，接口与数据库逐项回到备份时刻。
      await bundle.dbContext.query('DELETE FROM code_attention_events');
      await bundle.dbContext.query('DELETE FROM code_attention_owner_state');
      await bundle.dbContext.query('DELETE FROM code_session_context_cache');
      await bundle.dbContext.query("UPDATE code_attention_meta SET forward_from = '2000-01-01T00:00:00Z'");
      await bundle.dbContext.query("UPDATE chat_messages SET content = '已修改'");
      const changedSnapshot = (await bundle.app.inject({ url: '/api/v1/code/attention', headers: auth })).json().data;
      expect(changedSnapshot).not.toEqual(attentionBefore);
      // 现库派生缓存放入伪造分组与更高代号：恢复必须忽略/清空派生行，并按替换前代号生成新一代重建。
      await bundle.dbContext.query(`UPDATE code_attention_group_cache_meta
        SET generation = 7, dirty = FALSE, recent_unread_count = 9, source_revision = 0, valid_until = NULL
        WHERE owner_user_id = $1`, [ownerId]);
      const bogusAnchor = randomUUID();
      await bundle.dbContext.query(`INSERT INTO code_attention_recent_groups
        (owner_user_id, anchor_id, code_session_id, kind, first_at, last_at, source_count, unread_count, generation)
        VALUES ($1, $2, $3, 'failed', NOW(), NOW(), 1, 1, 7)`, [ownerId, bogusAnchor, session.id]);
      // S19 起旧 read 迁移为逐条手动标读会多推进账号版本，这里显式取高于旧游标的值，保持“恢复必须再推进一代”的验证意图。
      await bundle.dbContext.query(`INSERT INTO code_attention_owner_state (owner_user_id, quiet, revision)
        VALUES ($1, FALSE, 50) ON CONFLICT (owner_user_id) DO UPDATE SET quiet = FALSE, revision = 50`, [ownerId]);
      const [preRestoreState] = await bundle.dbContext.query<{ revision: string }>(
        'SELECT revision::text AS revision FROM code_attention_owner_state WHERE owner_user_id = $1', [ownerId]);
      const restored = await bundle.backupService.restoreBackup(run.objectKey!);
      expect(restored.status).toBe('success');
      auth.authorization = (await loginAuth(bundle, 'b4_owner', ownerPassword)).auth.authorization;
      const staleList = await bundle.app.inject({
        url: `/api/v1/code/attention?view=recent&limit=1&cursor=${encodeURIComponent(oldListCursor)}`, headers: auth });
      expect(staleList.statusCode).toBe(409);
      expect(staleList.json().error.code).toBe('ATTENTION_CURSOR_STALE');
      const staleGroup = await bundle.app.inject({
        url: `/api/v1/code/attention/groups/${oldGroup.id}?revision=${oldRevision}&limit=1&cursor=${encodeURIComponent(oldGroupCursor)}`,
        headers: auth });
      expect(staleGroup.statusCode).toBe(409);
      expect(staleGroup.json().error.code).toBe('ATTENTION_CURSOR_STALE');
      const attentionAfter = (await bundle.app.inject({ url: '/api/v1/code/attention', headers: auth })).json().data;
      expect(BigInt(attentionAfter.revision)).toBeGreaterThan(BigInt(attentionBefore.revision));
      // 列表响应每次签发独立水位与当前协议代；此处只还原业务快照对比，水位另由 S19 协议集成测试核验。
      const { watermark: _wAfter, watermarkSignature: _sAfter, watermarkSnapshotAt: _tAfter,
        watermarkValidUntil: _vAfter, dataEpoch: _eAfter, permissionGeneration: _pgAfter, ...afterBusiness } = attentionAfter;
      const { watermark: _wBefore, watermarkSignature: _sBefore, watermarkSnapshotAt: _tBefore,
        watermarkValidUntil: _vBefore, dataEpoch: _eBefore, permissionGeneration: _pgBefore, ...beforeBusiness } = attentionBefore;
      expect({ ...afterBusiness, revision: attentionBefore.revision }).toEqual(beforeBusiness);
      expect(attentionAfter.recent.map((group: any) => [group.id, group.sourceCount])).toEqual(
        attentionBefore.recent.map((group: any) => [group.id, group.sourceCount]));
      expect(await bundle.dbContext.query('SELECT id FROM chat_pdf_drafts')).toEqual([]);
      const rowsAfter = await snapshotBusinessDb(bundle.dbContext, { includeDrafts: false });
      expect(rowsAfter.rows.users).toEqual(rowsBefore.rows.users);
      expect(rowsAfter.rows.conversations).toEqual(rowsBefore.rows.conversations);
      expect(rowsAfter.rows.chat_messages).toEqual(rowsBefore.rows.chat_messages);
      expect(rowsAfter.rows.code_attention_meta).toEqual(rowsBefore.rows.code_attention_meta);
      expect(rowsAfter.rows.code_attention_events).toEqual(rowsBefore.rows.code_attention_events);
      expect(rowsAfter.rows.code_session_context_cache).toEqual(rowsBefore.rows.code_session_context_cache);
      expect(rowsAfter.rows._nbot_migrations).toEqual(rowsBefore.rows._nbot_migrations);
      const stateBefore = (rowsBefore.rows.code_attention_owner_state as Array<{ revision: string; quiet: boolean }>)[0]!;
      const stateAfter = (rowsAfter.rows.code_attention_owner_state as Array<{ revision: string; quiet: boolean }>)[0]!;
      expect(stateAfter.quiet).toBe(stateBefore.quiet);
      expect(BigInt(stateAfter.revision)).toBe(BigInt(preRestoreState!.revision) + 1n);
      expect(await bundle.dbContext.query(`SELECT source_revision::text AS source_revision, generation::text AS generation,
          dirty, recent_unread_count::text AS recent_unread_count
        FROM code_attention_group_cache_meta WHERE owner_user_id = $1`, [ownerId])).toEqual([{
        source_revision: String(stateAfter.revision), generation: '8', dirty: false, recent_unread_count: '0',
      }]);
      const pairAnchor = readEvent!.id < peerEvent!.id ? readEvent!.id : peerEvent!.id;
      expect(await bundle.dbContext.query(`SELECT anchor_id::text AS anchor_id, kind, source_count::text AS source_count,
          unread_count::text AS unread_count, generation::text AS generation
        FROM code_attention_recent_groups WHERE owner_user_id = $1
        ORDER BY last_at DESC, anchor_id DESC`, [ownerId])).toEqual([
        { anchor_id: pairAnchor, kind: 'failed', source_count: '2', unread_count: '0', generation: '8' },
        { anchor_id: earlierEvent!.id, kind: 'failed', source_count: '1', unread_count: '0', generation: '8' },
      ]);
      expect(await bundle.dbContext.query('SELECT 1 FROM code_attention_recent_groups WHERE anchor_id = $1', [bogusAnchor])).toEqual([]);
      expect(rowsAfter.columns).toEqual(rowsBefore.columns);
      expect(rowsAfter.constraints).toEqual(rowsBefore.constraints);
    } finally {
      await bundle.close();
      await storage.close();
    }
  }, 60_000);

  it('E-I01 旧逻辑快照缺新键补默认行、重复恢复幂等与失败回滚', async () => {
    const bundle = await createApp({
      databaseUrl: 'pglite://memory',
      logger: false,
      masterKey: testMasterKey,
      jwtSecret: testJwtSecret,
      backupKey: testBackupKey,
      enableBackupScheduler: false,
    });
    try {
      const ownerPassword = `Test-${randomUUID()}`;
      const setup = await bundle.app.inject({ method: 'POST', url: '/api/v1/auth/setup-owner',
        payload: { username: 'legacy_owner', displayName: 'Legacy', password: ownerPassword } });
      expect(setup.statusCode).toBe(201);
      const ownerId = setup.json().data.user.id as string;
      const [node] = await bundle.dbContext.query<{ id: string }>(
        "INSERT INTO worker_nodes (node_key, hostname, platform) VALUES ('legacy-node','local','win32') RETURNING id");
      const [project] = await bundle.dbContext.query<{ id: string }>(
        "INSERT INTO authorized_projects (worker_node_id, name, abs_path) VALUES ($1,'legacy','C:/legacy') RETURNING id", [node.id]);
      const [session] = await bundle.dbContext.query<{ id: string }>(
        "INSERT INTO code_sessions (project_id, agent_id, title) VALUES ($1,'codex','Legacy') RETURNING id", [project.id]);
      await bundle.dbContext.query(`INSERT INTO code_attention_events
        (owner_user_id, code_session_id, kind, source_key, occurred_at)
        VALUES ($1, $2, 'failed', 'run:seq:1', NOW())`, [ownerId, session.id]);
      const envelope = await bundle.backupService['exportDatabaseEnvelope']();
      expect(envelope.format).toBe('nbot_logical_v1');
      expect(envelope.tables).toHaveProperty('code_attention_events');
      expect(envelope.tables).not.toHaveProperty('chat_pdf_drafts');
      expect(envelope.tables).not.toHaveProperty('code_attention_group_cache_meta');
      expect(envelope.tables).not.toHaveProperty('code_attention_recent_groups');

      await bundle.backupService.saveConfig({ targetType: 'webdav', endpoint: 'http://127.0.0.1:9/dav', bucket: '',
        region: 'auto', prefix: 'legacy', accessKey: '', secretKey: '', username: 'u', password: 'p',
        cronExpr: '0 3 * * *', retentionDays: 7, enabled: false });
      const restore = async (tables: Record<string, Array<Record<string, unknown>>>) => {
        const payload = {
          format: 'nbot_logical_v1',
          exportedAt: new Date().toISOString(),
          tables,
        };
        const blob = Buffer.concat([
          Buffer.from('NBOTBK01', 'ascii'),
          encryptBuffer(gzipSync(Buffer.from(JSON.stringify(payload), 'utf8')), testBackupKey),
        ]);
        (bundle.backupService as unknown as {
          downloadObjectToFile: (
            targetType: unknown,
            target: unknown,
            objectKey: string,
            destPath: string
          ) => Promise<{ sizeBytes: number; digest: string }>;
        }).downloadObjectToFile = async (_targetType, _target, _objectKey, destPath) => {
          await writeFile(destPath, blob);
          return { sizeBytes: blob.byteLength, digest: sha256Hex(blob) };
        };
        return bundle.backupService.restoreBackup(`legacy/${randomUUID()}.nbotbk.enc`);
      };

      // 缺全部新增键：新表视为空，同一事务补 code_attention_meta 默认 singleton。
      const oldAll = structuredClone(envelope);
      for (const key of ['code_attention_meta', 'code_attention_owner_state',
        'code_attention_events', 'code_session_context_cache']) delete oldAll.tables![key];
      await restore(oldAll.tables!);
      expect(await bundle.dbContext.query('SELECT singleton FROM code_attention_meta')).toEqual([{ singleton: true }]);
      // 恢复后账号版本至少推进到替换前与归档较大值 + 1，旧游标作废。
      expect(await bundle.dbContext.query('SELECT owner_user_id, quiet, revision::text AS revision FROM code_attention_owner_state'))
        .toEqual([{ owner_user_id: ownerId, quiet: false, revision: '1' }]);
      for (const table of ['code_attention_events', 'code_session_context_cache']) {
        expect(await bundle.dbContext.query(`SELECT 1 FROM ${table}`)).toEqual([]);
      }
      expect(await bundle.dbContext.query(`SELECT source_revision::text AS source_revision, generation::text AS generation,
          dirty, recent_unread_count::text AS recent_unread_count, valid_until
        FROM code_attention_group_cache_meta WHERE owner_user_id = $1`, [ownerId])).toEqual([{
        source_revision: '1', generation: '1', dirty: false, recent_unread_count: '0', valid_until: null,
      }]);
      expect(await bundle.dbContext.query('SELECT 1 FROM code_attention_recent_groups')).toEqual([]);

      // 部分缺键且新快照自带 meta 原值：不覆盖 forward_from，重复恢复仍幂等。
      const partial = structuredClone(envelope);
      partial.tables!.code_attention_meta = [{ singleton: true, forward_from: '2024-05-06T07:08:09.000Z' }];
      delete partial.tables!.code_attention_owner_state;
      delete partial.tables!.code_attention_events;
      delete partial.tables!.code_session_context_cache;
      await restore(partial.tables!);
      await restore(partial.tables!);
      const metaRows = await bundle.dbContext.query<{ singleton: boolean; forward_from: Date | string }>(
        'SELECT singleton, forward_from FROM code_attention_meta');
      expect(metaRows).toHaveLength(1);
      expect(new Date(metaRows[0]!.forward_from).toISOString()).toBe('2024-05-06T07:08:09.000Z');

      // 旧应用归档若夹带 0054 派生行数据，读取时忽略并按权威来源重建新一代分组。
      const withDerived = structuredClone(envelope);
      const bogusAnchor = randomUUID();
      withDerived.tables!.code_attention_group_cache_meta = [{
        owner_user_id: ownerId, source_revision: 1, generation: 99, dirty: false,
        recent_unread_count: 99, valid_until: null,
      }];
      withDerived.tables!.code_attention_recent_groups = [{
        owner_user_id: ownerId, anchor_id: bogusAnchor, code_session_id: session.id, kind: 'failed',
        first_at: new Date().toISOString(), last_at: new Date().toISOString(),
        source_count: 9, unread_count: 9, generation: 99,
      }];
      await restore(withDerived.tables!);
      const rebuiltMeta = await bundle.dbContext.query<{ source_revision: string; generation: string; dirty: boolean;
        recent_unread_count: string }>(`SELECT source_revision::text AS source_revision, generation::text AS generation,
          dirty, recent_unread_count::text AS recent_unread_count
        FROM code_attention_group_cache_meta WHERE owner_user_id = $1`, [ownerId]);
      expect(rebuiltMeta).toHaveLength(1);
      expect(rebuiltMeta[0]!.dirty).toBe(false);
      expect(rebuiltMeta[0]!.recent_unread_count).toBe('1');
      expect(BigInt(rebuiltMeta[0]!.generation)).toBeGreaterThan(2n);
      expect(BigInt(rebuiltMeta[0]!.generation)).toBeLessThan(99n);
      const restoredState = await bundle.dbContext.query<{ revision: string }>(
        'SELECT revision::text AS revision FROM code_attention_owner_state WHERE owner_user_id = $1', [ownerId]);
      expect(rebuiltMeta[0]!.source_revision).toBe(restoredState[0]!.revision);
      expect(await bundle.dbContext.query(`SELECT anchor_id::text AS anchor_id, source_count::text AS source_count,
          unread_count::text AS unread_count
        FROM code_attention_recent_groups WHERE owner_user_id = $1`, [ownerId])).toHaveLength(1);
      expect(await bundle.dbContext.query('SELECT 1 FROM code_attention_recent_groups WHERE anchor_id = $1', [bogusAnchor]))
        .toEqual([]);

      // 失败回滚：引用不存在会话的事件写入失败后，现库权威表、派生投影与迁移登记保持原样。
      const before = await snapshotBusinessDb(bundle.dbContext);
      const bad = structuredClone(envelope);
      bad.tables!.code_attention_events = [{
        id: randomUUID(), owner_user_id: ownerId, code_session_id: randomUUID(),
        kind: 'failed', source_key: 'bad:1', source_id: null, occurred_at: new Date().toISOString(),
        created_at: new Date().toISOString(), read_at: null, ignored_at: null, settled_at: null, settled_reason: null,
      }];
      await expect(restore(bad.tables!)).rejects.toThrow();
      expect(await snapshotBusinessDb(bundle.dbContext)).toEqual(before);

      // 通过 HTTP 再确认接口可见的收件箱与元数据一致；恢复（含失败回滚）已推进数据代，需重新登录。
      const currentAuth = await loginAuth(bundle, 'legacy_owner', ownerPassword);
      expect((await bundle.app.inject({ url: '/api/v1/code/attention',
        headers: currentAuth.auth })).statusCode).toBe(200);
    } finally {
      await bundle.close();
    }
  }, 60_000);
});

describe('B3 原生归档恢复兼容与失败回滚（隔离 PostgreSQL 16.13）', () => {
  const seedPostgresBase = async (db: DbContext, label: string, ownerId = randomUUID()) => {
    const [user] = await db.query<{ id: string }>(`INSERT INTO users (id, username, display_name, role, status)
      VALUES ($1, $2, $2, 'owner', 'active') RETURNING id`, [ownerId, `b3_${label}`]);
    const [conversation] = await db.query<{ id: string }>(`INSERT INTO conversations (kind, title, created_by)
      VALUES ('dm', $1, $2) RETURNING id`, [`conv-${label}`, user.id]);
    await db.query(`INSERT INTO conversation_members (conversation_id, member_type, user_id)
      VALUES ($1, 'user', $2)`, [conversation.id, user.id]);
    await db.query(`INSERT INTO chat_messages (conversation_id, sender_type, content)
      VALUES ($1, 'user', $2)`, [conversation.id, `msg-${label}`]);
    const [node] = await db.query<{ id: string }>(`INSERT INTO worker_nodes (node_key, hostname, platform)
      VALUES ($1, 'local', 'win32') RETURNING id`, [`node-${label}`]);
    const [project] = await db.query<{ id: string }>(`INSERT INTO authorized_projects (worker_node_id, name, abs_path)
      VALUES ($1, $2, $3) RETURNING id`, [node.id, label, `C:/b3/${label}`]);
    const [session] = await db.query<{ id: string }>(`INSERT INTO code_sessions (project_id, agent_id, title)
      VALUES ($1, 'codex', $2) RETURNING id`, [project.id, label]);
    return { userId: user.id, conversationId: conversation.id, nodeId: node.id, projectId: project.id, sessionId: session.id };
  };

  const exportArchive = async (db: DbContext, dbUrl: string): Promise<Buffer> => {
    const service = createBackupService(db, dbUrl);
    const envelope = await service['exportDatabaseEnvelope']();
    expect(envelope.format).toBe('pg_custom');
    return Buffer.from(envelope.pgDumpBase64!, 'base64');
  };

  const createArchiveAt0049 = async (): Promise<Buffer> => {
    const url = await dispatchDatabaseUrl();
    const db = await createDbContext({ databaseUrl: url });
    const previous = await mkdtemp(path.join(os.tmpdir(), 'nbot-b3-0049-'));
    try {
      for (const file of (await readdir(migrationsDir)).filter((name) =>
        name.endsWith('.sql') && name <= '0049_code_dispatch_state_machine.sql')) {
        await copyFile(path.join(migrationsDir, file), path.join(previous, file));
      }
      await db.runMigrations(previous);
      await seedPostgresBase(db, '0049');
      return await exportArchive(db, url);
    } finally {
      await db.close();
      await rm(previous, { recursive: true, force: true });
    }
  };

  it.runIf(Boolean(process.env.NBOT_DISPATCH_TEST_POSTGRES_URL))(
    'E-B04/I05 真实 0049 pg_dump 归档经应用恢复路径回到 0054，历史聊天还原、草稿为空且新表/约束/迁移登记齐备',
    async () => {
      const url = await dispatchDatabaseUrl();
      const db = await createDbContext({ databaseUrl: url });
      const previous = await mkdtemp(path.join(os.tmpdir(), 'nbot-b3-0049-'));
      try {
        for (const file of (await readdir(migrationsDir)).filter((name) =>
          name.endsWith('.sql') && name <= '0049_code_dispatch_state_machine.sql')) {
          await copyFile(path.join(migrationsDir, file), path.join(previous, file));
        }
        expect((await db.runMigrations(previous)).at(-1)).toBe('0049_code_dispatch_state_machine.sql');
        const ids = await seedPostgresBase(db, '0049-history');
        const archive = await exportArchive(db, url);

        // 同一数据库升级到 0057 并写入“现库新数据”和一份临时草稿（允许同批应用后续合法迁移）。
        expect((await db.runMigrations()).slice(-9)).toEqual([
          '0050_chat_pdf_drafts.sql', '0051_code_attention.sql', '0052_code_context_cache.sql',
          '0053_backup_restore_request_identity.sql', '0054_code_attention_groups.sql',
          '0055_code_attention_order_epoch.sql', '0056_code_attention_visits.sql',
          '0057_code_attention_compat.sql', '0058_worker_device_bindings.sql',
        ]);
        await db.query(`INSERT INTO chat_messages (conversation_id, sender_type, content)
          VALUES ($1, 'user', 'current-only-0052')`, [ids.conversationId]);
        await db.query(`INSERT INTO chat_pdf_drafts (id, conversation_id, uploader_user_id, display_name, state, expires_at)
          VALUES ($1, $2, $3, 'old.pdf', 'unread', NOW() + INTERVAL '10 minutes')`,
        [randomUUID(), ids.conversationId, ids.userId]);
        await db.query(`UPDATE code_attention_meta SET forward_from = '2026-01-02T03:04:05Z'`);

        const service = createBackupService(db, url);
        const run = await restoreArchiveViaService(service, archive);
        expect(run.status).toBe('success');

        expect(await db.query(`SELECT content FROM chat_messages ORDER BY content`)).toEqual([
          { content: 'msg-0049-history' },
        ]);
        expect(await db.query('SELECT count(*)::int AS count FROM chat_pdf_drafts')).toEqual([{ count: 0 }]);
        const newTables = ['chat_pdf_drafts', 'code_attention_meta', 'code_attention_events',
          'code_attention_owner_state', 'code_attention_group_cache_meta', 'code_attention_recent_groups',
          'code_attention_visits', 'code_attention_visit_k_chunks', 'code_attention_visit_k_items',
          'code_attention_visit_history_refs', 'code_attention_visit_candidates',
          'code_attention_visit_batches', 'code_attention_legacy_checkpoints',
          'code_session_context_cache', 'backup_restore_data_epoch', 'code_attention_permission_state'];
        expect(await db.query(`SELECT tablename FROM pg_tables WHERE schemaname = 'public'
          AND tablename = ANY($1::text[]) ORDER BY tablename`, [newTables])).toHaveLength(16);
        expect(await db.query(`SELECT indexname FROM pg_indexes WHERE schemaname = 'public'
          AND indexname = ANY($1::text[]) ORDER BY indexname`,
        [['idx_chat_pdf_expiry', 'idx_chat_pdf_scope', 'uq_chat_pdf_bound', 'idx_attention_active',
          'idx_attention_active_session', 'idx_attention_session', 'idx_attention_recent_source',
          'idx_attention_pending_owner', 'idx_attention_ignored_owner',
          'idx_attention_groups_recent', 'idx_attention_groups_session_recent', 'idx_attention_groups_search',
          'idx_attention_legacy_checkpoints_epoch', 'idx_context_worker']])).toHaveLength(14);
        expect(await db.query(`SELECT count(*)::int AS count FROM pg_constraint
          WHERE conrelid = 'public.chat_pdf_drafts'::regclass AND contype = 'f'
            AND pg_get_constraintdef(oid) LIKE '%REFERENCES chat_messages%'`)).toEqual([{ count: 1 }]);
        expect(await db.query(`SELECT count(*)::int AS count FROM code_attention_meta`)).toEqual([{ count: 1 }]);
        const migrations = await db.query<{ filename: string }>(
          'SELECT filename FROM _nbot_migrations ORDER BY filename');
        expect(migrations.slice(-9).map((row) => row.filename)).toEqual([
          '0050_chat_pdf_drafts.sql', '0051_code_attention.sql', '0052_code_context_cache.sql',
          '0053_backup_restore_request_identity.sql', '0054_code_attention_groups.sql',
          '0055_code_attention_order_epoch.sql', '0056_code_attention_visits.sql',
          '0057_code_attention_compat.sql', '0058_worker_device_bindings.sql',
        ]);
        expect(await db.runMigrations()).toEqual([]);
      } finally {
        await db.close();
        await rm(previous, { recursive: true, force: true });
      }
    }, 90_000);

  it.runIf(Boolean(process.env.NBOT_DISPATCH_TEST_POSTGRES_URL))(
    '同版 0052 原生归档恢复保留收件箱/扫描/元数据并排除临时草稿数据',
    async () => {
      const url = await dispatchDatabaseUrl();
      const db = await createDbContext({ databaseUrl: url });
      try {
        await db.runMigrations();
        const ids = await seedPostgresBase(db, '0052');
        const scannedAt = '2026-03-04T05:06:07.000Z';
        const customForwardFrom = '2026-02-03T04:05:06.000Z';
        await db.query(`UPDATE code_attention_meta SET forward_from = $1::timestamptz`, [customForwardFrom]);
        const [event] = await db.query<{ id: string }>(`INSERT INTO code_attention_events
          (owner_user_id, code_session_id, kind, source_key, occurred_at, read_at)
          VALUES ($1, $2, 'failed', 'run:seq:1', NOW(), NOW()) RETURNING id`, [ids.userId, ids.sessionId]);
        await db.query(`INSERT INTO code_attention_owner_state (owner_user_id, quiet, revision)
          VALUES ($1, TRUE, 4)`, [ids.userId]);
        await db.query(`INSERT INTO code_session_context_cache
          (code_session_id, scope_key, settings_key, worker_node_id, scan_generation, last_scanned_at, snapshot, read_evidence)
          VALUES ($1,$2,$3,$4,3,$5::timestamptz,$6::jsonb,$7::jsonb)`,
        [ids.sessionId, 'c'.repeat(64), 'd'.repeat(64), ids.nodeId, scannedAt,
          JSON.stringify({ lastScannedAt: scannedAt, coverage: 'complete', files: [], checked: [], skipped: [],
            relations: [], addons: [] }),
          JSON.stringify({ 'rule:AGENTS.md': { lastReadAt: scannedAt, purpose: 'injection' } })]);
        const draftId = randomUUID();
        await db.query(`INSERT INTO chat_pdf_drafts (id, conversation_id, uploader_user_id, display_name, state, expires_at)
          VALUES ($1, $2, $3, 'archive.pdf', 'unread', NOW() + INTERVAL '10 minutes')`,
        [draftId, ids.conversationId, ids.userId]);
        const archive = await exportArchive(db, url);

        // 修改现库：删除收件箱与缓存、改元数据与聊天内容，并写入另一份草稿。
        await db.query('DELETE FROM code_attention_events');
        await db.query('DELETE FROM code_attention_owner_state');
        await db.query('DELETE FROM code_session_context_cache');
        await db.query("UPDATE code_attention_meta SET forward_from = '2000-01-01T00:00:00Z'");
        await db.query("UPDATE chat_messages SET content = 'changed'");
        await db.query(`INSERT INTO chat_pdf_drafts (id, conversation_id, uploader_user_id, display_name, state, expires_at)
          VALUES ($1, $2, $3, 'current.pdf', 'unread', NOW() + INTERVAL '10 minutes')`,
        [randomUUID(), ids.conversationId, ids.userId]);

        const service = createBackupService(db, url);
        expect((await restoreArchiveViaService(service, archive)).status).toBe('success');

        expect(await db.query(`SELECT content FROM chat_messages ORDER BY content`)).toEqual([{ content: 'msg-0052' }]);
        expect(await db.query(`SELECT count(*)::int AS count FROM chat_pdf_drafts`)).toEqual([{ count: 0 }]);
        expect(await db.query('SELECT id, read_at IS NOT NULL AS read FROM code_attention_events'))
          .toEqual([{ id: event.id, read: true }]);
        // S11 契约：恢复后账号版本推进到替换前与归档较大值 + 1，旧游标作废。
        expect(await db.query('SELECT owner_user_id, quiet, revision::text FROM code_attention_owner_state'))
          .toEqual([{ owner_user_id: ids.userId, quiet: true, revision: '5' }]);
        expect(await db.query(`SELECT scope_key, settings_key, scan_generation::text AS scan_generation
          FROM code_session_context_cache`))
          .toEqual([{ scope_key: 'c'.repeat(64), settings_key: 'd'.repeat(64), scan_generation: '3' }]);
        const [meta] = await db.query<{ forward_from: Date | string }>('SELECT forward_from FROM code_attention_meta');
        expect(new Date(meta!.forward_from).toISOString()).toBe(customForwardFrom);
        expect(await db.runMigrations()).toEqual([]);
      } finally {
        await db.close();
      }
    }, 90_000);

  it.runIf(Boolean(process.env.NBOT_DISPATCH_TEST_POSTGRES_URL))(
    '截断/损坏/未知不一致归档、恢复中途与迁移中途故障均拒绝且现库数据、DDL 与迁移登记不变',
    async () => {
      const url = await dispatchDatabaseUrl();
      const db = await createDbContext({ databaseUrl: url });
      const brokenDir = await mkdtemp(path.join(os.tmpdir(), 'nbot-b3-migrations-'));
      try {
        await db.runMigrations();
        const ids = await seedPostgresBase(db, 'rollback');
        await db.query(`UPDATE code_attention_meta SET forward_from = '2026-07-08T09:10:11Z'`);
        await db.query(`INSERT INTO code_attention_events (owner_user_id, code_session_id, kind, source_key, occurred_at)
          VALUES ($1, $2, 'failed', 'run:seq:1', NOW())`, [ids.userId, ids.sessionId]);
        const valid52 = await exportArchive(db, url);
        const archive49 = await createArchiveAt0049();

        // 现库切到可识别的“当前状态”并写入草稿；所有失败尝试都必须保持它不变。
        await db.query("UPDATE chat_messages SET content = 'current-state'");
        await db.query(`INSERT INTO chat_messages (conversation_id, sender_type, content)
          VALUES ($1, 'user', 'current-extra')`, [ids.conversationId]);
        await db.query(`INSERT INTO code_attention_owner_state (owner_user_id, quiet, revision)
          VALUES ($1, TRUE, 7)`, [ids.userId]);
        await db.query(`INSERT INTO code_session_context_cache
          (code_session_id, scope_key, settings_key, worker_node_id, scan_generation, last_scanned_at, snapshot, read_evidence)
          VALUES ($1,$2,$3,$4,5,$5::timestamptz,$6::jsonb,'{}'::jsonb)`,
        [ids.sessionId, 'e'.repeat(64), 'f'.repeat(64), ids.nodeId, '2026-01-01T00:00:00.000Z',
          JSON.stringify({ lastScannedAt: '2026-01-01T00:00:00.000Z', coverage: 'complete', files: [],
            checked: [], skipped: [], relations: [], addons: [] })]);
        await db.query(`INSERT INTO chat_pdf_drafts (id, conversation_id, uploader_user_id, display_name, state, expires_at)
          VALUES ($1, $2, $3, 'keep.pdf', 'unread', NOW() + INTERVAL '10 minutes')`,
        [randomUUID(), ids.conversationId, ids.userId]);
        const stateBefore = await snapshotBusinessDb(db);
        const service = createBackupService(db, url);

        const assertUnchangedAfterReject = async (attempt: () => Promise<unknown>) => {
          await expect(attempt()).rejects.toThrow();
          expect(await snapshotBusinessDb(db)).toEqual(stateBefore);
        };

        // 截断与损坏归档。
        await assertUnchangedAfterReject(() => restoreArchiveViaService(service, valid52.subarray(0, Math.floor(valid52.length / 2))));
        const corrupt = Buffer.from(valid52);
        corrupt.fill(0xff, 20, 40);
        await assertUnchangedAfterReject(() => restoreArchiveViaService(service, corrupt));

        // 未知迁移记录归档。
        const unknownUrl = await dispatchDatabaseUrl();
        const unknownDb = await createDbContext({ databaseUrl: unknownUrl });
        try {
          await unknownDb.runMigrations();
          await unknownDb.query(`INSERT INTO _nbot_migrations (filename) VALUES ('0099_future.sql')`);
          const unknownArchive = await exportArchive(unknownDb, unknownUrl);
          await assertUnchangedAfterReject(() => restoreArchiveViaService(service, unknownArchive));
        } finally {
          await unknownDb.close();
        }

        // 归档目录与迁移登记不一致（0052 登记存在但归档缺少对应表）。
        const mismatchUrl = await dispatchDatabaseUrl();
        const mismatchDb = await createDbContext({ databaseUrl: mismatchUrl });
        try {
          await mismatchDb.runMigrations();
          await mismatchDb.query('DROP TABLE code_session_context_cache');
          const mismatchArchive = await exportArchive(mismatchDb, mismatchUrl);
          await assertUnchangedAfterReject(() => restoreArchiveViaService(service, mismatchArchive));
        } finally {
          await mismatchDb.close();
        }

        // 恢复 SQL 中途故障：真实事件触发器阻断 CREATE TABLE，整笔事务回滚。
        await db.exec(`CREATE OR REPLACE FUNCTION public.nbot_b3_fail_ddl() RETURNS event_trigger LANGUAGE plpgsql AS $$
          BEGIN
            IF tg_tag = 'CREATE TABLE' THEN RAISE EXCEPTION 'injected mid-restore failure'; END IF;
          END; $$`);
        await db.exec(`CREATE EVENT TRIGGER nbot_b3_fail_mid_restore ON ddl_command_start
          WHEN TAG IN ('CREATE TABLE') EXECUTE FUNCTION public.nbot_b3_fail_ddl()`);
        try {
          await assertUnchangedAfterReject(() => restoreArchiveViaService(service, valid52));
        } finally {
          await db.exec('DROP EVENT TRIGGER IF EXISTS nbot_b3_fail_mid_restore');
          await db.exec('DROP FUNCTION IF EXISTS public.nbot_b3_fail_ddl()');
        }

        // 迁移中途故障：0051 损坏，归档恢复与 0050 之后在单事务内整体回滚。
        for (const file of await readdir(migrationsDir)) {
          if (file.endsWith('.sql')) await copyFile(path.join(migrationsDir, file), path.join(brokenDir, file));
        }
        await writeFile(path.join(brokenDir, '0051_code_attention.sql'),
          'ALTER TABLE code_attention_meta ADD COLUMN broken ;', 'utf8');
        const brokenService = createBackupService(db, url, { migrationsDir: brokenDir });
        await assertUnchangedAfterReject(() => restoreArchiveViaService(brokenService, archive49));
      } finally {
        await db.close();
        await rm(brokenDir, { recursive: true, force: true });
      }
    }, 120_000);

  it.runIf(Boolean(process.env.NBOT_DISPATCH_TEST_POSTGRES_URL))(
    'S13 真实 0054 原生归档同版、旧应用夹带派生行归档恢复、请求身份保留与投影重建',
    async () => {
      const sourceUrl = await dispatchDatabaseUrl();
      const targetUrl = await dispatchDatabaseUrl();
      const sourceDb = await createDbContext({ databaseUrl: sourceUrl });
      const targetDb = await createDbContext({ databaseUrl: targetUrl });
      const ownerId = randomUUID();
      let targetBundle: Awaited<ReturnType<typeof createApp>> | null = null;
      try {
        await sourceDb.runMigrations();
        await targetDb.runMigrations();
        const source = await seedPostgresBase(sourceDb, 's13-source', ownerId);
        const target = await seedPostgresBase(targetDb, 's13-target', ownerId);
        // S19：源/目标携带同一真实登录 sid；目标当前数据代由恢复控制记录保留，令牌按目标当前代签发。
        const ownerSid = randomUUID();
        for (const sessionDb of [sourceDb, targetDb]) {
          await sessionDb.query(
            `INSERT INTO user_sessions (id, user_id, device_type, device_label, refresh_hash)
             VALUES ($1, $2, 'web', 's13-test', $3)`, [ownerSid, ownerId, `hash-${randomUUID()}`]
          );
        }
        const sourceCustomForward = '2026-04-05T06:07:08.000Z';
        await sourceDb.query('UPDATE code_attention_meta SET forward_from = $1::timestamptz', [sourceCustomForward]);
        await sourceDb.query(`INSERT INTO code_attention_owner_state (owner_user_id, quiet, revision)
          VALUES ($1, TRUE, 3)`, [ownerId]);
        const eRead = randomUUID();
        const eIgnored = randomUUID();
        const eUnread = randomUUID();
        const qSource = randomUUID();
        const eQuestion = randomUUID();
        await sourceDb.query(`INSERT INTO code_questions (id, code_session_id, req_id, title, questions_json, status)
          VALUES ($1, $2, $3, 'S13 保留提问', '[]'::jsonb, 'pending')`,
        [qSource, source.sessionId, randomUUID()]);
        await sourceDb.query(`INSERT INTO code_attention_events
          (id, owner_user_id, code_session_id, kind, source_key, source_id, occurred_at, read_at, ignored_at) VALUES
          ($1, $5, $6, 'failed', 'run:seq:1', NULL, NOW(), NOW(), NULL),
          ($2, $5, $6, 'disconnected', 'run:seq:2', NULL, NOW(), NULL, NOW()),
          ($3, $5, $6, 'failed', 'run:seq:3', NULL, NOW() - INTERVAL '1 minute', NULL, NULL),
          ($4, $5, $6, 'question', $7, $8, NOW(), NULL, NULL)`,
        [eRead, eIgnored, eUnread, eQuestion, ownerId, source.sessionId, `question:${qSource}`, qSource]);
        await sourceDb.query(`INSERT INTO chat_pdf_drafts
          (id, conversation_id, uploader_user_id, display_name, state, expires_at)
          VALUES ($1, $2, $3, '源端草稿.pdf', 'unread', NOW() + INTERVAL '10 minutes')`,
        [randomUUID(), source.conversationId, ownerId]);
        // 旧应用回退后生成的归档会夹带 0054 派生行的 TABLE DATA；在源库放入伪造派生行以验证恢复忽略并重建。
        const sourceBogusAnchor = randomUUID();
        await sourceDb.query(`INSERT INTO code_attention_group_cache_meta
          (owner_user_id, source_revision, generation, dirty, recent_unread_count, valid_until)
          VALUES ($1, 3, 4, FALSE, 9, NULL)`, [ownerId]);
        await sourceDb.query(`INSERT INTO code_attention_recent_groups
          (owner_user_id, anchor_id, code_session_id, kind, first_at, last_at, source_count, unread_count, generation)
          VALUES ($1, $2, $3, 'failed', NOW(), NOW(), 9, 9, 4)`, [ownerId, sourceBogusAnchor, source.sessionId]);

        // 现版导出保留两张派生表定义但排除其数据，同时排除草稿数据。
        const currentArchive = await exportArchive(sourceDb, sourceUrl);
        const currentToc = spawnSync('pg_restore', ['--list'], { input: currentArchive, encoding: 'utf8' });
        expect(currentToc.status).toBe(0);
        for (const table of ['code_attention_group_cache_meta', 'code_attention_recent_groups']) {
          expect(currentToc.stdout).toMatch(new RegExp(`TABLE public ${table}\\b`));
          expect(currentToc.stdout).not.toMatch(new RegExp(`TABLE DATA public ${table}\\b`));
        }
        expect(currentToc.stdout).not.toMatch(/TABLE DATA public chat_pdf_drafts\b/);
        // 按旧版 pg_dump 参数生成归档（不排除派生表数据）验证前向兼容读取。
        const oldDump = spawnSync('pg_dump', [
          '--format=custom', '--no-owner', '--no-acl',
          '--exclude-table=backup_configs', '--exclude-table=backup_runs',
          '--exclude-table=backup_restore_data_epoch', '--exclude-table=code_attention_permission_state',
          '--exclude-table-data=public.chat_pdf_drafts', sourceUrl,
        ], { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 });
        expect(oldDump.status, String(oldDump.stderr)).toBe(0);
        const oldAppArchive = oldDump.stdout as Buffer;
        const oldToc = spawnSync('pg_restore', ['--list'], { input: oldAppArchive, encoding: 'utf8' });
        expect(oldToc.status).toBe(0);
        for (const table of ['code_attention_group_cache_meta', 'code_attention_recent_groups']) {
          expect(oldToc.stdout).toMatch(new RegExp(`TABLE DATA public ${table}\\b`));
        }

        // 恢复前目标库放入可识别状态、派生行与临时草稿，并准备新请求凭证。
        await targetDb.query(`INSERT INTO chat_messages (conversation_id, sender_type, content)
          VALUES ($1, 'user', '目标端待替换消息')`, [target.conversationId]);
        await targetDb.query(`INSERT INTO chat_pdf_drafts
          (id, conversation_id, uploader_user_id, display_name, state, expires_at)
          VALUES ($1, $2, $3, '目标端草稿.pdf', 'unread', NOW() + INTERVAL '10 minutes')`,
        [randomUUID(), target.conversationId, ownerId]);
        await targetDb.query(`INSERT INTO code_attention_owner_state (owner_user_id, quiet, revision)
          VALUES ($1, FALSE, 7) ON CONFLICT (owner_user_id) DO UPDATE SET quiet = FALSE, revision = 7`, [ownerId]);
        await targetDb.query(`INSERT INTO code_attention_group_cache_meta
          (owner_user_id, source_revision, generation, dirty, recent_unread_count, valid_until)
          VALUES ($1, 7, 5, FALSE, 0, NULL)`, [ownerId]);
        const targetBogusAnchor = randomUUID();
        await targetDb.query(`INSERT INTO code_attention_recent_groups
          (owner_user_id, anchor_id, code_session_id, kind, first_at, last_at, source_count, unread_count, generation)
          VALUES ($1, $2, $3, 'failed', NOW(), NOW(), 1, 1, 5)`, [ownerId, targetBogusAnchor, target.sessionId]);
        const targetOlder = randomUUID();
        const targetNewA = randomUUID();
        const targetNewB = randomUUID();
        await targetDb.query(`INSERT INTO code_attention_events
          (id, owner_user_id, code_session_id, kind, source_key, occurred_at, read_at) VALUES
          ($1, $4, $5, 'failed', 'run:seq:1', NOW() - INTERVAL '30 minutes', NOW()),
          ($2, $4, $5, 'failed', 'run:seq:2', NOW() - INTERVAL '1 minute', NOW()),
          ($3, $4, $5, 'failed', 'run:seq:3', NOW() - INTERVAL '1 minute', NOW())`,
        [targetOlder, targetNewA, targetNewB, ownerId, target.sessionId]);
        const cursorJwtSecret = randomUUID();
        targetBundle = await createApp({
          dbContext: targetDb, databaseUrl: targetUrl, logger: false, masterKey: testMasterKey,
          jwtSecret: cursorJwtSecret, backupKey: testBackupKey,
          enableBackupScheduler: false,
        });
        const [targetEpochRow] = await targetDb.query<{ data_epoch: string }>(
          'SELECT data_epoch::text AS data_epoch FROM backup_restore_data_epoch WHERE singleton'
        );
        const ownerToken = signAccessToken({
          sub: ownerId, role: 'owner', tv: 1, sid: ownerSid, ep: targetEpochRow!.data_epoch,
        }, cursorJwtSecret);
        const ownerAuth = { authorization: `Bearer ${ownerToken}` };
        const beforePage = await targetBundle.app.inject({
          method: 'GET', url: '/api/v1/code/attention?view=recent&limit=1', headers: ownerAuth,
        });
        expect(beforePage.statusCode, beforePage.body).toBe(200);
        const oldListCursor = beforePage.json().data.nextCursor as string;
        const oldRevision = beforePage.json().data.revision as string;
        const oldGroup = beforePage.json().data.recent[0] as { id: string; sourceCount: number };
        expect(oldListCursor).toBeTruthy();
        expect(oldGroup.sourceCount).toBe(2);
        const beforeDetail = await targetBundle.app.inject({
          method: 'GET',
          url: `/api/v1/code/attention/groups/${oldGroup.id}?revision=${oldRevision}&limit=1`,
          headers: ownerAuth,
        });
        expect(beforeDetail.statusCode, beforeDetail.body).toBe(200);
        const oldGroupCursor = beforeDetail.json().data.cursor as string;
        expect(oldGroupCursor).toBeTruthy();
        const [preMeta] = await targetDb.query<{ generation: string }>(
          `SELECT generation::text AS generation FROM code_attention_group_cache_meta WHERE owner_user_id = $1`, [ownerId]);

        const requestId = randomUUID();
        const restored = await restoreArchiveViaService(targetBundle.backupService, oldAppArchive, {
          requestId, owner: { sub: ownerId, tokenVersion: 1 },
        });
        expect(restored.status).toBe('success');
        // S21：恢复吊销归档保留的活跃会话；测试以新会话执行恢复后当前代令牌验证。
        const [refreshedSidRow] = await targetDb.query<{ id: string }>(
          `INSERT INTO user_sessions (user_id, device_type, device_label, refresh_hash)
           VALUES ($1, 'web', 's13-post-restore', $2) RETURNING id::text AS id`,
          [ownerId, `post-restore-${randomUUID()}`]
        );
        const refreshedOwnerToken = signAccessToken({
          sub: ownerId, role: 'owner', tv: 1, sid: refreshedSidRow!.id, ep: await currentTestDataEpoch(targetDb),
        }, cursorJwtSecret);
        ownerAuth.authorization = `Bearer ${refreshedOwnerToken}`;
        const staleList = await targetBundle.app.inject({
          method: 'GET', url: `/api/v1/code/attention?view=recent&limit=1&cursor=${encodeURIComponent(oldListCursor)}`,
          headers: ownerAuth,
        });
        expect(staleList.statusCode).toBe(409);
        expect(staleList.json().error.code).toBe('ATTENTION_CURSOR_STALE');
        const staleDetail = await targetBundle.app.inject({
          method: 'GET',
          url: `/api/v1/code/attention/groups/${oldGroup.id}?revision=${oldRevision}&limit=1&cursor=${encodeURIComponent(oldGroupCursor)}`,
          headers: ownerAuth,
        });
        expect(staleDetail.statusCode).toBe(409);
        expect(staleDetail.json().error.code).toBe('ATTENTION_CURSOR_STALE');
        const currentFirstScreen = await targetBundle.app.inject({
          method: 'GET', url: '/api/v1/code/attention?limit=10', headers: ownerAuth,
        });
        expect(currentFirstScreen.statusCode, currentFirstScreen.body).toBe(200);
        expect(currentFirstScreen.json().data).toMatchObject({
          revision: '8', quiet: true, counts: { unreadCount: 1, pendingCount: 1, ignoredPendingCount: 0 },
        });
        expect(currentFirstScreen.json().data.pending.map(({ id }: { id: string }) => id)).toEqual([eQuestion]);
        expect(currentFirstScreen.json().data.recent).toEqual([]);

        expect(await targetDb.query('SELECT content FROM chat_messages ORDER BY content'))
          .toEqual([{ content: 'msg-s13-source' }]);
        expect(await targetDb.query('SELECT count(*)::int AS count FROM chat_pdf_drafts')).toEqual([{ count: 0 }]);
        expect(await targetDb.query(`SELECT id::text AS id, kind, read_at IS NOT NULL AS read,
            ignored_at IS NOT NULL AS ignored, settled_at IS NULL AS active
          FROM code_attention_events ORDER BY kind, occurred_at, id`)).toEqual([
          { id: eIgnored, kind: 'disconnected', read: false, ignored: true, active: true },
          { id: eUnread, kind: 'failed', read: false, ignored: false, active: true },
          { id: eRead, kind: 'failed', read: true, ignored: false, active: true },
          { id: eQuestion, kind: 'question', read: false, ignored: false, active: true },
        ]);
        expect(await targetDb.query('SELECT id FROM code_questions WHERE id = $1', [qSource])).toEqual([{ id: qSource }]);
        expect(await targetDb.query(`SELECT quiet, revision::text AS revision
          FROM code_attention_owner_state WHERE owner_user_id = $1`, [ownerId]))
          .toEqual([{ quiet: true, revision: '8' }]);
        const restoredGeneration = String(BigInt(preMeta!.generation) + 1n);
        expect(await targetDb.query(`SELECT source_revision::text AS source_revision, generation::text AS generation,
            dirty, recent_unread_count::text AS recent_unread_count
          FROM code_attention_group_cache_meta WHERE owner_user_id = $1`, [ownerId])).toEqual([{
          source_revision: '8', generation: restoredGeneration, dirty: false, recent_unread_count: '1',
        }]);
        const expectedAnchor = eUnread;
        expect(await targetDb.query(`SELECT anchor_id::text AS anchor_id, code_session_id::text AS code_session_id,
            kind, source_count::text AS source_count, unread_count::text AS unread_count, generation::text AS generation
          FROM code_attention_recent_groups WHERE owner_user_id = $1`, [ownerId])).toEqual([{
          anchor_id: expectedAnchor, code_session_id: source.sessionId, kind: 'failed',
          source_count: '2', unread_count: '1', generation: restoredGeneration,
        }]);
        expect(await targetDb.query('SELECT 1 FROM code_attention_recent_groups WHERE anchor_id = ANY($1::uuid[])',
          [[sourceBogusAnchor, targetBogusAnchor]])).toEqual([]);
        const [metaRow] = await targetDb.query<{ forward_from: Date | string }>(
          'SELECT forward_from FROM code_attention_meta');
        expect(new Date(metaRow!.forward_from).toISOString()).toBe(sourceCustomForward);
        // 0053 请求身份绑定保留原值且审计行转为成功。
        expect(await targetDb.query(`SELECT id::text AS id, trigger_type, status, request_id::text AS request_id,
            request_owner_id::text AS request_owner_id, request_owner_token_version, error_detail
          FROM backup_runs WHERE request_id = $1`, [requestId])).toEqual([{
          id: restored.id, trigger_type: 'restore', status: 'success', request_id: requestId,
          request_owner_id: ownerId, request_owner_token_version: 1, error_detail: null,
        }]);
        const expectedMigrations = (await readdir(migrationsDir)).filter((name) => name.endsWith('.sql')).sort();
        expect((await targetDb.query<{ filename: string }>(
          'SELECT filename FROM _nbot_migrations ORDER BY filename')).map(({ filename }) => filename))
          .toEqual(expectedMigrations);
        expect(await targetDb.runMigrations()).toEqual([]);
      } finally {
        if (targetBundle) await targetBundle.close().catch(() => undefined);
        await sourceDb.close();
        await targetDb.close();
      }
    }, 180_000
  );

  it.runIf(Boolean(process.env.NBOT_DISPATCH_TEST_POSTGRES_URL))(
    'S13 恢复事务投影重建故障整体回滚：权威数据、派生分组、草稿、迁移登记与 0053 绑定原值保全',
    async () => {
      const sourceUrl = await dispatchDatabaseUrl();
      const targetUrl = await dispatchDatabaseUrl();
      const sourceDb = await createDbContext({ databaseUrl: sourceUrl });
      const targetDb = await createDbContext({ databaseUrl: targetUrl });
      const ownerId = randomUUID();
      try {
        await sourceDb.runMigrations();
        await targetDb.runMigrations();
        const source = await seedPostgresBase(sourceDb, 's13-rfsource');
        await sourceDb.query(`INSERT INTO code_attention_events
          (owner_user_id, code_session_id, kind, source_key, occurred_at, read_at)
          VALUES ($1, $2, 'failed', 'run:seq:1', NOW(), NOW())`, [source.userId, source.sessionId]);
        const archive = await exportArchive(sourceDb, sourceUrl);

        const target = await seedPostgresBase(targetDb, 's13-rftarget', ownerId);
        const targetEventId = randomUUID();
        await targetDb.query(`INSERT INTO code_attention_events
          (id, owner_user_id, code_session_id, kind, source_key, occurred_at, ignored_at)
          VALUES ($1, $2, $3, 'failed', 'run:seq:1', NOW(), NOW())`, [targetEventId, ownerId, target.sessionId]);
        await targetDb.query(`INSERT INTO code_attention_owner_state (owner_user_id, quiet, revision)
          VALUES ($1, TRUE, 7)`, [ownerId]);
        await targetDb.query(`INSERT INTO code_attention_group_cache_meta
          (owner_user_id, source_revision, generation, dirty, recent_unread_count, valid_until)
          VALUES ($1, 7, 5, FALSE, 0, NOW() + INTERVAL '7 days')`, [ownerId]);
        const targetAnchor = randomUUID();
        await targetDb.query(`INSERT INTO code_attention_recent_groups
          (owner_user_id, anchor_id, code_session_id, kind, first_at, last_at, source_count, unread_count, generation)
          VALUES ($1, $2, $3, 'disconnected', NOW(), NOW(), 1, 1, 5)`, [ownerId, targetAnchor, target.sessionId]);
        const draftId = randomUUID();
        await targetDb.query(`INSERT INTO chat_pdf_drafts
          (id, conversation_id, uploader_user_id, display_name, state, expires_at)
          VALUES ($1, $2, $3, '失败保留.pdf', 'unread', NOW() + INTERVAL '10 minutes')`,
        [draftId, target.conversationId, ownerId]);
        await targetDb.query(`INSERT INTO chat_messages (conversation_id, sender_type, content)
          VALUES ($1, 'user', '失败保留消息')`, [target.conversationId]);

        const before = await snapshotBusinessDb(targetDb);
        const requestId = randomUUID();
        const service = createBackupService(targetDb, targetUrl, {
          restoreFaults: { failAttentionRebuild: true },
        });
        await expect(restoreArchiveViaService(service, archive, {
          requestId, owner: { sub: ownerId, tokenVersion: 1 },
        })).rejects.toThrow();
        expect(await snapshotBusinessDb(targetDb)).toEqual(before);
        expect(await targetDb.query('SELECT id FROM chat_pdf_drafts WHERE id = $1', [draftId])).toEqual([{ id: draftId }]);
        expect(await targetDb.query('SELECT id, ignored_at IS NOT NULL AS ignored FROM code_attention_events'))
          .toEqual([{ id: targetEventId, ignored: true }]);
        expect(await targetDb.query(`SELECT quiet, revision::text AS revision
          FROM code_attention_owner_state WHERE owner_user_id = $1`, [ownerId]))
          .toEqual([{ quiet: true, revision: '7' }]);
        expect(await targetDb.query(`SELECT generation::text AS generation, source_revision::text AS source_revision
          FROM code_attention_group_cache_meta WHERE owner_user_id = $1`, [ownerId]))
          .toEqual([{ generation: '5', source_revision: '7' }]);
        expect(await targetDb.query('SELECT anchor_id::text AS anchor_id FROM code_attention_recent_groups WHERE owner_user_id = $1',
          [ownerId])).toEqual([{ anchor_id: targetAnchor }]);
        const diag = service.getRestoreDiagnostics();
        expect(diag.active).toBe(false);
        expect(diag.errorCode).toBe('RESTORE_ATTENTION_REBUILD_FAILED');
        expect(service.getMaintenanceState().phase).toBe('open');
        const binding = await targetDb.query<{
          id: string; status: string; error_detail: string | null;
          request_id: string; request_owner_id: string; request_owner_token_version: number;
        }>(`SELECT id, status, error_detail, request_id::text AS request_id,
              request_owner_id::text AS request_owner_id, request_owner_token_version
            FROM backup_runs WHERE request_id = $1`, [requestId]);
        expect(binding).toHaveLength(1);
        expect(binding[0]).toMatchObject({
          status: 'failed', error_detail: RESTORE_UNCOMMITTED_DETAIL,
          request_id: requestId, request_owner_id: ownerId, request_owner_token_version: 1,
        });
      } finally {
        await sourceDb.close();
        await targetDb.close();
      }
    }, 120_000
  );

  it.runIf(Boolean(process.env.NBOT_DISPATCH_TEST_POSTGRES_URL))(
    'S13 原生恢复在派生分组已写一批后注入故障整体回滚，核实已写触发点、序列、草稿、约束迁移、版本与 0053 绑定',
    async () => {
      const sourceUrl = await dispatchDatabaseUrl();
      const targetUrl = await dispatchDatabaseUrl();
      const sourceDb = await createDbContext({ databaseUrl: sourceUrl });
      const targetDb = await createDbContext({ databaseUrl: targetUrl });
      try {
        await sourceDb.runMigrations();
        await targetDb.runMigrations();
        const source = await seedPostgresBase(sourceDb, 's13-ab-source');
        const sourceEvents = await sourceDb.query<{ id: string; at: string }>(`SELECT gen_random_uuid()::text AS id,
            (date_trunc('second', NOW() - INTERVAL '1 hour') + INTERVAL '0.000200 seconds'
              + (g - 1) * INTERVAL '20 minutes')::text AS at
          FROM generate_series(1, 2) g`);
        for (const [index, row] of sourceEvents.entries()) {
          await sourceDb.query(`INSERT INTO code_attention_events
            (id, owner_user_id, code_session_id, kind, source_key, occurred_at, read_at)
            VALUES ($1, $2, $3, 'failed', $4, $5::timestamptz, $6::timestamptz)`,
          [row.id, source.userId, source.sessionId, `run:seq:${index + 1}`, row.at, row.at]);
        }
        await sourceDb.query(`INSERT INTO code_questions (id, code_session_id, req_id, title, questions_json, status)
          VALUES ($1, $2, 'ab-q', '归档来源提问', '[]'::jsonb, 'pending')`, [randomUUID(), source.sessionId]);
        await sourceDb.query('CREATE SEQUENCE public.s13_restore_seq');
        await sourceDb.query("SELECT setval('public.s13_restore_seq', 42, true)");
        const archive = await exportArchive(sourceDb, sourceUrl);

        const ownerId = randomUUID();
        const target = await seedPostgresBase(targetDb, 's13-ab-target', ownerId);
        const targetQuestion = randomUUID();
        await targetDb.query(`INSERT INTO code_questions (id, code_session_id, req_id, title, questions_json, status)
          VALUES ($1, $2, 'ab-target-q', '现库提问', '[]'::jsonb, 'pending')`, [targetQuestion, target.sessionId]);
        const targetEventId = randomUUID();
        await targetDb.query(`INSERT INTO code_attention_events
          (id, owner_user_id, code_session_id, kind, source_key, occurred_at, ignored_at)
          VALUES ($1, $2, $3, 'failed', 'run:seq:1', NOW(), NOW())`, [targetEventId, ownerId, target.sessionId]);
        await targetDb.query(`INSERT INTO code_attention_owner_state (owner_user_id, quiet, revision)
          VALUES ($1, TRUE, 7)`, [ownerId]);
        await targetDb.query(`INSERT INTO code_attention_group_cache_meta
          (owner_user_id, source_revision, generation, dirty, recent_unread_count, valid_until)
          VALUES ($1, 7, 5, FALSE, 0, NOW() + INTERVAL '7 days')`, [ownerId]);
        const targetAnchor = randomUUID();
        await targetDb.query(`INSERT INTO code_attention_recent_groups
          (owner_user_id, anchor_id, code_session_id, kind, first_at, last_at, source_count, unread_count, generation)
          VALUES ($1, $2, $3, 'disconnected', NOW(), NOW(), 1, 1, 5)`, [ownerId, targetAnchor, target.sessionId]);
        const draftId = randomUUID();
        await targetDb.query(`INSERT INTO chat_pdf_drafts
          (id, conversation_id, uploader_user_id, display_name, state, expires_at)
          VALUES ($1, $2, $3, '失败保留.pdf', 'unread', NOW() + INTERVAL '10 minutes')`,
        [draftId, target.conversationId, ownerId]);
        await targetDb.query(`INSERT INTO chat_messages (conversation_id, sender_type, content)
          VALUES ($1, 'user', '失败保留消息')`, [target.conversationId]);
        await targetDb.query('CREATE SEQUENCE public.s13_restore_seq');
        await targetDb.query("SELECT setval('public.s13_restore_seq', 77, true)");

        const before = await snapshotBusinessDb(targetDb);
        const batchEvidence: Array<{
          ownerId: string; batchIndex: number; batchGroups: number; totalGroups: number; persistedRows: number;
        }> = [];
        const requestId = randomUUID();
        const service = createBackupService(targetDb, targetUrl, {
          restoreFaults: {
            failAttentionRebuildAfterBatch: true,
            onAttentionRebuildBatch: (evidence) => { batchEvidence.push(evidence); },
          },
        });
        await expect(restoreArchiveViaService(service, archive, {
          requestId, owner: { sub: ownerId, tokenVersion: 1 },
        })).rejects.toThrow();
        expect(batchEvidence.length).toBeGreaterThan(0);
        expect(batchEvidence[0]).toMatchObject({
          ownerId: source.userId, batchIndex: 1, persistedRows: expect.any(Number),
        });
        expect(batchEvidence[0]!.batchGroups).toBeGreaterThanOrEqual(2);
        expect(batchEvidence[0]!.totalGroups).toBeGreaterThanOrEqual(2);
        expect(batchEvidence[0]!.persistedRows).toBeGreaterThanOrEqual(batchEvidence[0]!.batchGroups);
        expect(await snapshotBusinessDb(targetDb)).toEqual(before);
        expect(await targetDb.query('SELECT last_value::text AS last_value, is_called FROM public.s13_restore_seq'))
          .toEqual([{ last_value: '77', is_called: true }]);
        expect(await targetDb.query('SELECT id::text AS id FROM chat_pdf_drafts WHERE id = $1', [draftId]))
          .toEqual([{ id: draftId }]);
        expect(await targetDb.query('SELECT id::text AS id FROM code_questions WHERE id = $1', [targetQuestion]))
          .toEqual([{ id: targetQuestion }]);
        expect(await targetDb.query(`SELECT quiet, revision::text AS revision
          FROM code_attention_owner_state WHERE owner_user_id = $1`, [ownerId]))
          .toEqual([{ quiet: true, revision: '7' }]);
        expect(await targetDb.query(`SELECT generation::text AS generation, source_revision::text AS source_revision
          FROM code_attention_group_cache_meta WHERE owner_user_id = $1`, [ownerId]))
          .toEqual([{ generation: '5', source_revision: '7' }]);
        expect(await targetDb.query('SELECT anchor_id::text AS anchor_id FROM code_attention_recent_groups WHERE owner_user_id = $1',
          [ownerId])).toEqual([{ anchor_id: targetAnchor }]);
        const diag = service.getRestoreDiagnostics();
        expect(diag.active).toBe(false);
        expect(diag.errorCode).toBe('RESTORE_ATTENTION_REBUILD_FAILED');
        expect(service.getMaintenanceState().phase).toBe('open');
        const binding = await targetDb.query<{
          id: string; status: string; error_detail: string | null;
          request_id: string; request_owner_id: string; request_owner_token_version: number;
        }>(`SELECT id::text AS id, status, error_detail, request_id::text AS request_id,
              request_owner_id::text AS request_owner_id, request_owner_token_version
            FROM backup_runs WHERE request_id = $1`, [requestId]);
        expect(binding).toHaveLength(1);
        expect(binding[0]).toMatchObject({
          status: 'failed', error_detail: RESTORE_UNCOMMITTED_DETAIL,
          request_id: requestId, request_owner_id: ownerId, request_owner_token_version: 1,
        });
        expect(await targetDb.query(`SELECT count(*)::int AS count FROM backup_runs
          WHERE trigger_type = 'restore' AND request_id = $1`, [requestId])).toEqual([{ count: 1 }]);
      } finally {
        await sourceDb.close();
        await targetDb.close();
      }
    }, 120_000
  );
});

describe('S13 第1轮回修第2组：逻辑承接、微秒精度与恢复中途回滚', () => {
  const jwtSecret = 'nbot-m2-g2-jwt-secret-32bytes-safe!';
  const masterKey = testMasterKey;
  const backupKey = testBackupKey;

  async function waitUntil(check: () => boolean | Promise<boolean>, timeoutMs = 6000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (await check()) return;
      if (Date.now() >= deadline) throw new Error('等待测试条件超时');
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  it('M2-ENG-01 逻辑导出恢复保留原问题 UUID、待回答原卡、读态忽略态与继续回答，缺键旧备份不伪造原单', async () => {
    const workerToken = randomUUID();
    const storage = await startMemoryWebDav();
    const bundle = await createApp({
      databaseUrl: 'pglite://memory', logger: false, masterKey, jwtSecret, backupKey,
      workerToken, enableBackupScheduler: false,
    });
    let workerWs: WebSocket | null = null;
    try {
      const address = await bundle.app.listen({ host: '127.0.0.1', port: 0 });
      const ownerPassword = `Test-${randomUUID()}`;
      const setup = await bundle.app.inject({ method: 'POST', url: '/api/v1/auth/setup-owner',
        payload: { username: 'g2_owner', displayName: 'G2', password: ownerPassword } });
      expect(setup.statusCode).toBe(201);
      const token = setup.json().data.accessToken as string;
      const ownerId = setup.json().data.user.id as string;
      const auth = { authorization: `Bearer ${token}` };
      const [node] = await bundle.dbContext.query<{ id: string }>(
        "INSERT INTO worker_nodes (node_key, hostname, platform) VALUES ('g2-node','local','win32') RETURNING id");
      const [project] = await bundle.dbContext.query<{ id: string }>(
        "INSERT INTO authorized_projects (worker_node_id, name, abs_path) VALUES ($1,'g2','C:/g2') RETURNING id", [node!.id]);
      const [session] = await bundle.dbContext.query<{ id: string }>(
        "INSERT INTO code_sessions (project_id, agent_id, title) VALUES ($1,'codex','G2') RETURNING id", [project!.id]);
      const q1 = randomUUID();
      const q2 = randomUUID();
      const [clock] = await bundle.dbContext.query<{
        occurred1: string; occurred2: string; read_at: string; ignored_at: string;
      }>(`SELECT t::text AS occurred1,
            (t + interval '1 minute')::text AS occurred2,
            (t + interval '5 microseconds')::text AS read_at,
            (t + interval '1 minute 7 microseconds')::text AS ignored_at
          FROM (SELECT date_trunc('second', NOW() - interval '30 minutes') + interval '0.000200 seconds' AS t) s`);
      const questionsJson1 = JSON.stringify([{ questionId: 'q1', prompt: '确认旧问题？', options: [] }]);
      await bundle.dbContext.query(`INSERT INTO code_questions
        (id, code_session_id, req_id, title, questions_json, status, created_at) VALUES
        ($1, $3, 'g2-q1', '原问题一', $4::jsonb, 'pending', $5::timestamptz),
        ($2, $3, 'g2-q2', '原问题二', $4::jsonb, 'pending', $6::timestamptz)`,
      [q1, q2, session!.id, questionsJson1, clock!.occurred1, clock!.occurred2]);
      const e1 = randomUUID();
      const e2 = randomUUID();
      await bundle.dbContext.query(`INSERT INTO code_attention_events
        (id, owner_user_id, code_session_id, kind, source_key, source_id, occurred_at, read_at, ignored_at) VALUES
        ($1, $3, $4, 'question', $5, $6, $7::timestamptz, $8::timestamptz, NULL),
        ($2, $3, $4, 'question', $9, $10, $11::timestamptz, NULL, $12::timestamptz)`,
      [e1, e2, ownerId, session!.id, `question:${q1}`, q1, clock!.occurred1, clock!.read_at,
        `question:${q2}`, q2, clock!.occurred2, clock!.ignored_at]);
      const before = await bundle.app.inject({ url: '/api/v1/code/attention?limit=10', headers: auth });
      expect(before.statusCode).toBe(200);
      expect(before.json().data.pending.map(({ id }: { id: string }) => id)).toEqual([e1]);
      expect(before.json().data.ignored.map(({ id }: { id: string }) => id)).toEqual([e2]);

      await bundle.backupService.saveConfig({ targetType: 'webdav', endpoint: storage.endpoint, bucket: '',
        region: 'auto', prefix: 'g2', accessKey: '', secretKey: '', username: 'u', password: 'p',
        cronExpr: '0 3 * * *', retentionDays: 7, enabled: false });
      const run = await bundle.backupService.runBackup('manual');
      expect(run.status).toBe('success');
      const uploaded = [...storage.objects.values()][0]!;
      const snapshot = JSON.parse(gunzipSync(decryptBuffer(uploaded.subarray(8), backupKey)).toString('utf8'));
      expect(snapshot.tables.code_questions).toHaveLength(2);
      expect(snapshot.tables.code_questions.map(({ id }: { id: string }) => id).sort()).toEqual([q1, q2].sort());

      await bundle.dbContext.query('DELETE FROM code_questions');
      await bundle.dbContext.query('UPDATE code_attention_events SET settled_at = NOW(), settled_reason = $1', ['source_invalid']);
      await bundle.dbContext.query('UPDATE code_attention_events SET read_at = NULL, ignored_at = NULL');
      const restored = await bundle.backupService.restoreBackup(run.objectKey!);
      expect(restored.status).toBe('success');
      auth.authorization = (await loginAuth(bundle, 'g2_owner', ownerPassword)).auth.authorization;

      const questionRows = await bundle.dbContext.query<{ id: string; title: string; status: string; questions_json: unknown }>(
        'SELECT id::text AS id, title, status, questions_json FROM code_questions WHERE id = ANY($1::uuid[]) ORDER BY req_id',
        [[q1, q2]]);
      expect(questionRows).toEqual([
        { id: q1, title: '原问题一', status: 'pending', questions_json: JSON.parse(questionsJson1) },
        { id: q2, title: '原问题二', status: 'pending', questions_json: JSON.parse(questionsJson1) },
      ]);
      const eventRows = await bundle.dbContext.query<{
        id: string; source_id: string; read_at_text: string | null; ignored_at_text: string | null;
        settled_at: string | null; settled_reason: string | null;
      }>(`SELECT id::text AS id, source_id::text AS source_id, read_at::text AS read_at_text,
            ignored_at::text AS ignored_at_text, settled_at::text AS settled_at, settled_reason
          FROM code_attention_events WHERE id = ANY($1::uuid[]) ORDER BY id`, [[e1, e2]]);
      const byId = new Map(eventRows.map((row) => [row.id, row]));
      expect(byId.get(e1)).toMatchObject({ source_id: q1, read_at_text: clock!.read_at, ignored_at_text: null,
        settled_at: null, settled_reason: null });
      expect(byId.get(e2)).toMatchObject({ source_id: q2, read_at_text: null, ignored_at_text: clock!.ignored_at,
        settled_at: null, settled_reason: null });

      const after = await bundle.app.inject({ url: '/api/v1/code/attention?limit=10', headers: auth });
      expect(after.statusCode).toBe(200);
      expect(after.json().data.pending).toHaveLength(1);
      expect(after.json().data.pending[0]).toMatchObject({ id: e1, sourceId: q1, readAt: expect.any(String) });
      expect(after.json().data.ignored).toHaveLength(1);
      expect(after.json().data.ignored[0]).toMatchObject({ id: e2, sourceId: q2, ignoredAt: expect.any(String) });
      const cards = await bundle.app.inject({ url: `/api/v1/code/sessions/${session!.id}/questions?status=pending`, headers: auth });
      expect(cards.statusCode).toBe(200);
      expect(cards.json().data.items.map(({ id, title }: { id: string; title: string }) => [id, title]).sort())
        .toEqual([[q1, '原问题一'], [q2, '原问题二']].sort());

      // 接续能力：恢复后原安装 Worker 重连，可用原问题 UUID 回答并结清对应收件箱行。
      const installId = randomUUID();
      workerWs = new WebSocket(`${address.replace(/^http/, 'ws')}/ws/worker`, { headers: { 'x-worker-token': workerToken } });
      await new Promise<void>((resolve, reject) => { workerWs!.once('open', resolve); workerWs!.once('error', reject); });
      workerWs.on('message', (raw) => {
        const frame = JSON.parse(raw.toString()) as { type: string; reqId?: string; method?: string;
          params?: { authorizedDirs?: unknown } };
        if (frame.type === 'rpc.request' && frame.reqId) {
          const data = frame.method === 'projects.sync_dirs'
            ? { authorizedDirs: frame.params?.authorizedDirs, authorizationApplied: true } : {};
          workerWs!.send(JSON.stringify({ type: 'rpc.response', reqId: frame.reqId, ok: true, data }));
        }
      });
      workerWs.send(JSON.stringify({ type: 'worker.hello', payload: {
        installId, nodeKey: 'g2-online-node', agents: { codex: { ready: true } },
        dispatchProtocol: 1, receiptStoreId: randomUUID(), authorizationSync: 3,
      } }));
      let onlineNodeId = '';
      await waitUntil(async () => {
        const rows = await bundle.dbContext.query<{ id: string }>('SELECT id::text AS id FROM worker_nodes WHERE install_id = $1', [installId]);
        onlineNodeId = rows[0]?.id ?? '';
        return Boolean(onlineNodeId) && bundle.workerHub.isQueueDispatchReady();
      });
      await bundle.dbContext.query('UPDATE authorized_projects SET worker_node_id = $1 WHERE id = $2', [onlineNodeId, project!.id]);
      const answered = await bundle.app.inject({ method: 'POST', url: `/api/v1/code/questions/${q1}/answer`, headers: auth,
        payload: { answers: [{ questionId: 'q1', text: '继续处理' }] } });
      expect(answered.statusCode, answered.body).toBe(200);
      expect(answered.json().data).toMatchObject({ id: q1, status: 'answered' });
      expect(await bundle.dbContext.query(`SELECT status FROM code_questions WHERE id = $1`, [q1]))
        .toEqual([{ status: 'answered' }]);
      expect(await bundle.dbContext.query(`SELECT settled_reason FROM code_attention_events WHERE id = $1`, [e1]))
        .toEqual([{ settled_reason: 'source_resolved' }]);

      // 旧逻辑快照缺 code_questions 键：按可核实来源结清原提问事件，禁止凭提醒伪造原单。
      const legacyTables = structuredClone(snapshot.tables) as Record<string, Array<Record<string, unknown>>>;
      delete legacyTables.code_questions;
      const legacyPayload = { format: 'nbot_logical_v1', exportedAt: new Date().toISOString(), tables: legacyTables };
      const legacyBlob = Buffer.concat([
        Buffer.from('NBOTBK01', 'ascii'),
        encryptBuffer(gzipSync(Buffer.from(JSON.stringify(legacyPayload), 'utf8')), backupKey),
      ]);
      (bundle.backupService as unknown as {
        downloadObjectToFile: (targetType: unknown, target: unknown, objectKey: string, destPath: string)
          => Promise<{ sizeBytes: number; digest: string }>;
      }).downloadObjectToFile = async (_targetType, _target, _objectKey, destPath) => {
        await writeFile(destPath, legacyBlob);
        return { sizeBytes: legacyBlob.byteLength, digest: sha256Hex(legacyBlob) };
      };
      const legacyRestored = await bundle.backupService.restoreBackup(`legacy/${randomUUID()}.nbotbk.enc`);
      expect(legacyRestored.status).toBe('success');
      auth.authorization = (await loginAuth(bundle, 'g2_owner', ownerPassword)).auth.authorization;
      expect(await bundle.dbContext.query('SELECT count(*)::int AS count FROM code_questions')).toEqual([{ count: 0 }]);
      const legacyEvents = await bundle.dbContext.query<{ id: string; settled_reason: string | null }>(
        'SELECT id::text AS id, settled_reason FROM code_attention_events WHERE id = ANY($1::uuid[]) ORDER BY id',
        [[e1, e2]]);
      expect(legacyEvents).toEqual([
        { id: e1, settled_reason: 'source_invalid' },
        { id: e2, settled_reason: 'source_invalid' },
      ].sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
      const legacyList = await bundle.app.inject({ url: '/api/v1/code/attention?limit=10', headers: auth });
      expect(legacyList.statusCode).toBe(200);
      expect(legacyList.json().data.pending).toEqual([]);
      expect(legacyList.json().data.ignored).toEqual([]);
      expect(legacyList.json().data.counts.pendingCount).toBe(0);
    } finally {
      workerWs?.terminate();
      await bundle.close();
      await storage.close();
    }
  }, 60_000);

  it('M2-ENG-02/M2-BIZ-02 逻辑导出恢复保留微秒时间、恰十分钟与越界一微秒分组及取消归档截止前后可见性', async () => {
    const storage = await startMemoryWebDav();
    const bundle = await createApp({
      databaseUrl: 'pglite://memory', logger: false, masterKey, jwtSecret, backupKey, enableBackupScheduler: false,
    });
    try {
      const ownerPassword = `Test-${randomUUID()}`;
      const setup = await bundle.app.inject({ method: 'POST', url: '/api/v1/auth/setup-owner',
        payload: { username: 'g2_precision', displayName: 'Precision', password: ownerPassword } });
      expect(setup.statusCode).toBe(201);
      const token = setup.json().data.accessToken as string;
      const ownerId = setup.json().data.user.id as string;
      const auth = { authorization: `Bearer ${token}` };
      const [node] = await bundle.dbContext.query<{ id: string }>(
        "INSERT INTO worker_nodes (node_key, hostname, platform) VALUES ('g2-prec-node','local','win32') RETURNING id");
      const [project] = await bundle.dbContext.query<{ id: string }>(
        "INSERT INTO authorized_projects (worker_node_id, name, abs_path) VALUES ($1,'g2p','C:/g2p') RETURNING id", [node!.id]);
      const [sessionSplit] = await bundle.dbContext.query<{ id: string }>(
        "INSERT INTO code_sessions (project_id, agent_id, title) VALUES ($1,'codex','split') RETURNING id", [project!.id]);
      const [sessionCut] = await bundle.dbContext.query<{ id: string }>(
        "INSERT INTO code_sessions (project_id, agent_id, title) VALUES ($1,'codex','cut') RETURNING id", [project!.id]);
      const [clock] = await bundle.dbContext.query<Record<string, string>>(`SELECT
          t::text AS base,
          (t + interval '300 microseconds')::text AS same_ms_later,
          (t + interval '10 minutes')::text AS ten_min,
          (t + interval '10 minutes 1 microsecond')::text AS ten_min_plus1,
          (t + interval '5 microseconds')::text AS read_at,
          (t + interval '7 microseconds')::text AS ignored_at,
          (t - interval '30 minutes')::text AS cutoff,
          (t - interval '30 minutes' - interval '5 microseconds')::text AS before_cutoff,
          (t - interval '30 minutes' + interval '5 microseconds')::text AS after_cutoff,
          (t + interval '2 microseconds')::text AS resolved_cutoff,
          (t + interval '3 microseconds')::text AS forward_from
        FROM (SELECT date_trunc('second', clock_timestamp() - interval '1 hour') + interval '0.000200 seconds' AS t) s`);
      expect(clock).toBeTruthy();
      await bundle.dbContext.query('UPDATE code_attention_meta SET forward_from = $1::timestamptz', [clock!.forward_from]);
      await bundle.dbContext.query(`UPDATE code_sessions SET
          attention_archived_through_at = $2::timestamptz,
          attention_resolved_through_at = $3::timestamptz
        WHERE id = $1`, [sessionCut!.id, clock!.cutoff, clock!.resolved_cutoff]);
      const e1 = '00000000-0000-4000-8000-0000000000a2';
      const e2 = '00000000-0000-4000-8000-0000000000a1';
      const e3 = randomUUID();
      const e4 = randomUUID();
      const eIgnored = randomUUID();
      const cBefore = randomUUID();
      const cAt = randomUUID();
      const cAfter = randomUUID();
      const seedEvent = (id: string, sessionId: string, kind: string, sourceKey: string, occurredAt: string,
        extra: { readAt?: string; ignoredAt?: string } = {}) => bundle.dbContext.query(
        `INSERT INTO code_attention_events
           (id, owner_user_id, code_session_id, kind, source_key, occurred_at, read_at, ignored_at)
         VALUES ($1, $2, $3, $4, $5, $6::timestamptz, $7::timestamptz, $8::timestamptz)`,
        [id, ownerId, sessionId, kind, sourceKey, occurredAt, extra.readAt ?? null, extra.ignoredAt ?? null]);
      // 同一毫秒内 200/500 微秒差且 UUID 顺序与时间顺序相反；09:10:00.000200 恰在组内，+.000201 越界一微秒。
      await seedEvent(e1, sessionSplit!.id, 'failed', 'run:seq:1', clock!.base);
      await seedEvent(e2, sessionSplit!.id, 'failed', 'run:seq:2', clock!.same_ms_later, { readAt: clock!.read_at });
      await seedEvent(e3, sessionSplit!.id, 'failed', 'run:seq:3', clock!.ten_min);
      await seedEvent(e4, sessionSplit!.id, 'failed', 'run:seq:4', clock!.ten_min_plus1);
      await seedEvent(eIgnored, sessionSplit!.id, 'disconnected', 'run:seq:5', clock!.base, { ignoredAt: clock!.ignored_at });
      await seedEvent(cBefore, sessionCut!.id, 'failed', 'run:seq:1', clock!.before_cutoff);
      await seedEvent(cAt, sessionCut!.id, 'failed', 'run:seq:2', clock!.cutoff);
      await seedEvent(cAfter, sessionCut!.id, 'failed', 'run:seq:3', clock!.after_cutoff);
      const before = await bundle.app.inject({ url: '/api/v1/code/attention?limit=10', headers: auth });
      expect(before.statusCode).toBe(200);
      const beforeData = before.json().data;
      const recentSummary = (data: any) => data.recent.map((group: any) => ({
        id: group.id, kind: group.kind, sourceCount: group.sourceCount, unreadCount: group.unreadCount,
        items: group.items.map((item: any) => item.id),
      }));
      expect(recentSummary(beforeData)).toEqual([
        { id: e4, kind: 'failed', sourceCount: 1, unreadCount: 1, items: [e4] },
        { id: e1, kind: 'failed', sourceCount: 3, unreadCount: 2, items: [e1, e2, e3] },
        { id: cAfter, kind: 'failed', sourceCount: 1, unreadCount: 1, items: [cAfter] },
      ]);
      expect(beforeData.ignored.map(({ id }: { id: string }) => id)).toEqual([eIgnored]);
      expect(beforeData.counts).toEqual({ unreadCount: 4, pendingCount: 0, ignoredPendingCount: 0 });

      await bundle.backupService.saveConfig({ targetType: 'webdav', endpoint: storage.endpoint, bucket: '',
        region: 'auto', prefix: 'g2p', accessKey: '', secretKey: '', username: 'u', password: 'p',
        cronExpr: '0 3 * * *', retentionDays: 7, enabled: false });
      const run = await bundle.backupService.runBackup('manual');
      expect(run.status).toBe('success');
      // 导出后篡改现库，再恢复回导出快照。
      await bundle.dbContext.query(`UPDATE code_attention_events SET occurred_at = occurred_at + interval '1 millisecond',
        read_at = NULL, ignored_at = NULL WHERE id = ANY($1::uuid[])`, [[e1, e2, eIgnored]]);
      await bundle.dbContext.query('UPDATE code_sessions SET attention_archived_through_at = NULL, attention_resolved_through_at = NULL WHERE id = $1',
        [sessionCut!.id]);
      await bundle.dbContext.query("UPDATE code_attention_meta SET forward_from = '2000-01-01T00:00:00Z'");
      // 正常恢复未配置故障/观察钩子时，取证查询不得执行：不逐批对全账号派生分组做 count 扫描。
      const originalWithTransaction = bundle.dbContext.withTransaction.bind(bundle.dbContext);
      const restoreSql: string[] = [];
      bundle.dbContext.withTransaction = (work) => originalWithTransaction((tx) => work({
        ...tx,
        query: async <R extends Record<string, unknown>>(sql: string, params?: unknown[]) => {
          restoreSql.push(sql);
          return tx.query<R>(sql, params);
        },
      }));
      let restored;
      try {
        restored = await bundle.backupService.restoreBackup(run.objectKey!);
      } finally {
        bundle.dbContext.withTransaction = originalWithTransaction;
      }
      expect(restored.status).toBe('success');
      expect(restoreSql.some((sql) => sql.includes('INSERT INTO code_attention_recent_groups'))).toBe(true);
      auth.authorization = (await loginAuth(bundle, 'g2_precision', ownerPassword)).auth.authorization;
      expect(restoreSql.filter((sql) => sql.includes('SELECT count(*)::int AS count FROM code_attention_recent_groups WHERE owner_user_id = $1')))
        .toEqual([]);

      const rawEvents = await bundle.dbContext.query<{
        id: string; occurred_at: string; read_at: string | null; ignored_at: string | null;
      }>(`SELECT id::text AS id, occurred_at::text AS occurred_at, read_at::text AS read_at, ignored_at::text AS ignored_at
          FROM code_attention_events WHERE id = ANY($1::uuid[]) ORDER BY id`,
      [[e1, e2, e3, e4, eIgnored, cBefore, cAt, cAfter]]);
      const rawById = new Map(rawEvents.map((row) => [row.id, row]));
      expect(rawById.get(e1)?.occurred_at).toBe(clock!.base);
      expect(rawById.get(e2)?.occurred_at).toBe(clock!.same_ms_later);
      expect(rawById.get(e2)?.read_at).toBe(clock!.read_at);
      expect(rawById.get(e3)?.occurred_at).toBe(clock!.ten_min);
      expect(rawById.get(e4)?.occurred_at).toBe(clock!.ten_min_plus1);
      expect(rawById.get(eIgnored)?.ignored_at).toBe(clock!.ignored_at);
      expect(rawById.get(cBefore)?.occurred_at).toBe(clock!.before_cutoff);
      expect(rawById.get(cAt)?.occurred_at).toBe(clock!.cutoff);
      expect(rawById.get(cAfter)?.occurred_at).toBe(clock!.after_cutoff);
      expect(await bundle.dbContext.query(
        `SELECT attention_archived_through_at::text AS archived, attention_resolved_through_at::text AS resolved
           FROM code_sessions WHERE id = $1`, [sessionCut!.id])).toEqual([
        { archived: clock!.cutoff, resolved: clock!.resolved_cutoff },
      ]);
      expect(await bundle.dbContext.query('SELECT forward_from::text AS forward_from FROM code_attention_meta'))
        .toEqual([{ forward_from: clock!.forward_from }]);

      const after = await bundle.app.inject({ url: '/api/v1/code/attention?limit=10', headers: auth });
      expect(after.statusCode).toBe(200);
      const afterData = after.json().data;
      expect(recentSummary(afterData)).toEqual(recentSummary(beforeData));
      expect(afterData.ignored.map(({ id }: { id: string }) => id)).toEqual([eIgnored]);
      expect(afterData.counts).toEqual(beforeData.counts);
      const { watermark: _wAfter, watermarkSignature: _sAfter, watermarkSnapshotAt: _tAfter,
        watermarkValidUntil: _vAfter, dataEpoch: _eAfter, permissionGeneration: _pgAfter,
        ...afterBusiness } = afterData;
      const { watermark: _wBefore, watermarkSignature: _sBefore, watermarkSnapshotAt: _tBefore,
        watermarkValidUntil: _vBefore, dataEpoch: _eBefore, permissionGeneration: _pgBefore,
        ...beforeBusiness } = beforeData;
      expect({ ...afterBusiness, revision: beforeData.revision }).toEqual(beforeBusiness);
      // 组内展开顺序按微秒发生时间而非截断后的毫秒或 UUID。
      const detailFirst = await bundle.app.inject({
        url: `/api/v1/code/attention/groups/${e1}?revision=${afterData.revision}&limit=2`, headers: auth });
      expect(detailFirst.statusCode).toBe(200);
      expect(detailFirst.json().data.items.map(({ id }: { id: string }) => id)).toEqual([e1, e2]);
      expect(detailFirst.json().data.cursor).toBeTruthy();
      const detailNext = await bundle.app.inject({
        url: `/api/v1/code/attention/groups/${e1}?revision=${afterData.revision}&limit=2&cursor=${encodeURIComponent(detailFirst.json().data.cursor)}`,
        headers: auth });
      expect(detailNext.json().data.items.map(({ id }: { id: string }) => id)).toEqual([e3]);
      expect(detailNext.json().data.cursor).toBeNull();
    } finally {
      await bundle.close();
      await storage.close();
    }
  }, 60_000);

  it('M2-ENG-09/M2-BIZ-10 逻辑恢复在派生分组已写一批后注入故障整体回滚并保全权威、草稿、序列、迁移、绑定与维护门', async () => {
    const storage = await startMemoryWebDav();
    const batchEvidence: Array<{
      ownerId: string; batchIndex: number; batchGroups: number; totalGroups: number; persistedRows: number;
    }> = [];
    const bundle = await createApp({
      databaseUrl: 'pglite://memory', logger: false, masterKey, jwtSecret, backupKey, enableBackupScheduler: false,
      restoreFaults: {
        failAttentionRebuildAfterBatch: true,
        onAttentionRebuildBatch: (evidence) => { batchEvidence.push(evidence); },
      },
    });
    try {
      const ownerPassword = `Test-${randomUUID()}`;
      const setup = await bundle.app.inject({ method: 'POST', url: '/api/v1/auth/setup-owner',
        payload: { username: 'g2_rb_owner', displayName: 'Rollback', password: ownerPassword } });
      expect(setup.statusCode).toBe(201);
      const token = setup.json().data.accessToken as string;
      const ownerId = setup.json().data.user.id as string;
      const auth = { authorization: `Bearer ${token}` };
      const [node] = await bundle.dbContext.query<{ id: string }>(
        "INSERT INTO worker_nodes (node_key, hostname, platform) VALUES ('g2-rb-node','local','win32') RETURNING id");
      const [project] = await bundle.dbContext.query<{ id: string }>(
        "INSERT INTO authorized_projects (worker_node_id, name, abs_path) VALUES ($1,'g2rb','C:/g2rb') RETURNING id", [node!.id]);
      const [session] = await bundle.dbContext.query<{ id: string }>(
        "INSERT INTO code_sessions (project_id, agent_id, title) VALUES ($1,'codex','rb') RETURNING id", [project!.id]);
      const [conv] = await bundle.dbContext.query<{ id: string }>(
        "INSERT INTO conversations (kind, title, created_by) VALUES ('dm','RB',$1) RETURNING id", [ownerId]);
      await bundle.dbContext.query("INSERT INTO conversation_members (conversation_id, member_type, user_id) VALUES ($1,'user',$2)",
        [conv!.id, ownerId]);
      await bundle.dbContext.query("INSERT INTO chat_messages (conversation_id, sender_type, content) VALUES ($1,'user','备份来源消息')",
        [conv!.id]);
      const sourceQuestion = randomUUID();
      await bundle.dbContext.query(`INSERT INTO code_questions (id, code_session_id, req_id, title, questions_json, status)
        VALUES ($1, $2, 'rb-q', '恢复来源提问', '[]'::jsonb, 'pending')`, [sourceQuestion, session!.id]);
      const sourceEvents = await bundle.dbContext.query<{ id: string; at: string }>(
        `SELECT gen_random_uuid()::text AS id,
           (date_trunc('second', clock_timestamp() - interval '1 hour') + interval '0.000200 seconds'
             + (g - 1) * interval '20 minutes')::text AS at
         FROM generate_series(1, 2) g`);
      for (const [index, row] of sourceEvents.entries()) {
        await bundle.dbContext.query(`INSERT INTO code_attention_events
          (id, owner_user_id, code_session_id, kind, source_key, occurred_at)
          VALUES ($1, $2, $3, 'failed', $4, $5::timestamptz)`,
        [row.id, ownerId, session!.id, `run:seq:${index + 1}`, row.at]);
      }
      await bundle.backupService.saveConfig({ targetType: 'webdav', endpoint: storage.endpoint, bucket: '',
        region: 'auto', prefix: 'g2rb', accessKey: '', secretKey: '', username: 'u', password: 'p',
        cronExpr: '0 3 * * *', retentionDays: 7, enabled: false });
      const run = await bundle.backupService.runBackup('manual');
      expect(run.status).toBe('success');

      // 恢复前目标现场：不同权威消息/事件/问题、派生分组、草稿、整理版本与代表序列值。
      await bundle.dbContext.query("UPDATE chat_messages SET content = '失败前现库消息'");
      await bundle.dbContext.query('DELETE FROM code_attention_events');
      await bundle.dbContext.query('DELETE FROM code_questions');
      const targetQuestion = randomUUID();
      await bundle.dbContext.query(`INSERT INTO code_questions (id, code_session_id, req_id, title, questions_json, status)
        VALUES ($1, $2, 'rb-target-q', '现库提问', '[]'::jsonb, 'pending')`, [targetQuestion, session!.id]);
      const targetEvent = randomUUID();
      await bundle.dbContext.query(`INSERT INTO code_attention_events
        (id, owner_user_id, code_session_id, kind, source_key, occurred_at, ignored_at)
        VALUES ($1, $2, $3, 'failed', 'run:seq:9', NOW(), NOW())`, [targetEvent, ownerId, session!.id]);
      const draftId = randomUUID();
      await bundle.dbContext.query(`INSERT INTO chat_pdf_drafts
        (id, conversation_id, uploader_user_id, display_name, state, expires_at)
        VALUES ($1, $2, $3, '失败保留.pdf', 'unread', NOW() + INTERVAL '20 minutes')`,
      [draftId, conv!.id, ownerId]);
      await bundle.dbContext.query(`INSERT INTO code_attention_owner_state (owner_user_id, quiet, revision)
        VALUES ($1, TRUE, 7) ON CONFLICT (owner_user_id) DO UPDATE SET quiet = TRUE, revision = 7`, [ownerId]);
      await bundle.dbContext.query(`INSERT INTO code_attention_group_cache_meta
        (owner_user_id, source_revision, generation, dirty, recent_unread_count, valid_until)
        VALUES ($1, 7, 5, FALSE, 1, NOW() + INTERVAL '7 days')
        ON CONFLICT (owner_user_id) DO UPDATE SET
          source_revision = 7, generation = 5, dirty = FALSE, recent_unread_count = 1,
          valid_until = NOW() + INTERVAL '7 days'`, [ownerId]);
      const targetAnchor = randomUUID();
      await bundle.dbContext.query('DELETE FROM code_attention_recent_groups WHERE owner_user_id = $1', [ownerId]);
      await bundle.dbContext.query(`INSERT INTO code_attention_recent_groups
        (owner_user_id, anchor_id, code_session_id, kind, first_at, last_at, source_count, unread_count, generation)
        VALUES ($1, $2, $3, 'failed', NOW(), NOW(), 1, 1, 5)`, [ownerId, targetAnchor, session!.id]);
      await bundle.dbContext.query('CREATE SEQUENCE public.s13_restore_seq');
      await bundle.dbContext.query("SELECT setval('public.s13_restore_seq', 77, true)");

      const snapshot = async () => {
        const tables = ['users', 'conversations', 'conversation_members', 'chat_messages', 'chat_pdf_drafts',
          'code_sessions', 'code_messages', 'code_approvals', 'code_questions', 'code_attention_meta',
          'code_attention_owner_state', 'code_attention_events', 'code_attention_group_cache_meta',
          'code_attention_recent_groups', 'code_session_context_cache', '_nbot_migrations'];
        const rows: Record<string, unknown> = {};
        for (const table of tables) rows[table] = await bundle.dbContext.query(`SELECT * FROM ${table} ORDER BY 1`);
        const structure = {
          columns: await bundle.dbContext.query(`SELECT table_name, column_name, data_type
            FROM information_schema.columns WHERE table_schema = 'public' ORDER BY table_name, ordinal_position`),
          constraints: await bundle.dbContext.query(`SELECT conname, contype, conrelid::regclass::text AS table_name
            FROM pg_constraint WHERE connamespace = 'public'::regnamespace ORDER BY conname`),
          indexes: await bundle.dbContext.query(`SELECT indexname, indexdef FROM pg_indexes
            WHERE schemaname = 'public' ORDER BY indexname`),
          sequence: await bundle.dbContext.query(`SELECT last_value::text AS last_value, is_called FROM public.s13_restore_seq`),
        };
        return { rows, structure };
      };
      const before = await snapshot();
      const requestId = randomUUID();
      await expect(bundle.backupService.restoreBackup(run.objectKey!, {
        requestId, owner: { sub: ownerId, tokenVersion: 1 },
      })).rejects.toThrow();
      expect(batchEvidence.length).toBeGreaterThan(0);
      expect(batchEvidence[0]).toMatchObject({
        ownerId, batchIndex: 1, batchGroups: expect.any(Number), totalGroups: expect.any(Number),
        persistedRows: expect.any(Number),
      });
      expect(batchEvidence[0]!.batchGroups).toBeGreaterThan(0);
      expect(batchEvidence[0]!.persistedRows).toBeGreaterThanOrEqual(batchEvidence[0]!.batchGroups);
      expect(await snapshot()).toEqual(before);
      expect(await bundle.dbContext.query('SELECT id::text AS id FROM chat_pdf_drafts WHERE id = $1', [draftId]))
        .toEqual([{ id: draftId }]);
      expect(await bundle.dbContext.query(`SELECT quiet, revision::text AS revision FROM code_attention_owner_state WHERE owner_user_id = $1`, [ownerId]))
        .toEqual([{ quiet: true, revision: '7' }]);
      expect(await bundle.dbContext.query(`SELECT generation::text AS generation, source_revision::text AS source_revision
        FROM code_attention_group_cache_meta WHERE owner_user_id = $1`, [ownerId]))
        .toEqual([{ generation: '5', source_revision: '7' }]);
      expect(await bundle.dbContext.query('SELECT anchor_id::text AS anchor_id FROM code_attention_recent_groups WHERE owner_user_id = $1',
        [ownerId])).toEqual([{ anchor_id: targetAnchor }]);
      expect(await bundle.dbContext.query('SELECT last_value::text AS last_value, is_called FROM public.s13_restore_seq'))
        .toEqual([{ last_value: '77', is_called: true }]);
      const diag = bundle.backupService.getRestoreDiagnostics();
      expect(diag.active).toBe(false);
      expect(diag.errorCode).toBe('RESTORE_ATTENTION_REBUILD_FAILED');
      expect(bundle.backupService.getMaintenanceState().phase).toBe('open');
      const binding = await bundle.dbContext.query<{
        id: string; status: string; error_detail: string | null;
        request_id: string; request_owner_id: string; request_owner_token_version: number;
      }>(`SELECT id::text AS id, status, error_detail, request_id::text AS request_id,
            request_owner_id::text AS request_owner_id, request_owner_token_version
          FROM backup_runs WHERE request_id = $1`, [requestId]);
      expect(binding).toHaveLength(1);
      expect(binding[0]).toMatchObject({
        status: 'failed', error_detail: RESTORE_UNCOMMITTED_DETAIL,
        request_id: requestId, request_owner_id: ownerId, request_owner_token_version: 1,
      });
      // S21：开始切换后的回滚仍以新代开放，旧访问令牌失效；重新登录取得当前代凭据后读取收件箱。
      auth.authorization = (await loginAuth(bundle, 'g2_rb_owner', ownerPassword)).auth.authorization;
      const list = await bundle.app.inject({ url: '/api/v1/code/attention?limit=10', headers: auth });
      expect(list.statusCode).toBe(200);
      expect(list.json().data.pending.map(({ id }: { id: string }) => id)).toEqual([]);
    } finally {
      await bundle.close();
      await storage.close();
    }
  }, 60_000);

  it.runIf(Boolean(process.env.NBOT_DISPATCH_TEST_POSTGRES_URL))(
    'S13/M2-ENG-01/02 PG16 逻辑导出恢复保留问题原单与微秒时间，并兼容缺键旧快照',
    async () => {
      const storage = await startMemoryWebDav();
      const bundle = await createApp({
        databaseUrl: await dispatchDatabaseUrl(), logger: false, masterKey, jwtSecret, backupKey,
        enableBackupScheduler: false,
      });
      try {
        const ownerPassword = `Test-${randomUUID()}`;
        const setup = await bundle.app.inject({ method: 'POST', url: '/api/v1/auth/setup-owner',
          payload: { username: 'g2_pg_logical', displayName: 'PGLogical', password: ownerPassword } });
        expect(setup.statusCode).toBe(201);
        const token = setup.json().data.accessToken as string;
        const ownerId = setup.json().data.user.id as string;
        const auth = { authorization: `Bearer ${token}` };
        const [node] = await bundle.dbContext.query<{ id: string }>(
          "INSERT INTO worker_nodes (node_key, hostname, platform) VALUES ('g2-pgl-node','local','win32') RETURNING id");
        const [project] = await bundle.dbContext.query<{ id: string }>(
          "INSERT INTO authorized_projects (worker_node_id, name, abs_path) VALUES ($1,'g2pgl','C:/g2pgl') RETURNING id", [node!.id]);
        const [session] = await bundle.dbContext.query<{ id: string }>(
          "INSERT INTO code_sessions (project_id, agent_id, title) VALUES ($1,'codex','PG Logical') RETURNING id", [project!.id]);
        const [clock] = await bundle.dbContext.query<Record<string, string>>(`SELECT
            t::text AS base,
            to_char(t AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS base_canonical,
            (t + interval '10 minutes')::text AS ten_min,
            (t + interval '10 minutes 1 microsecond')::text AS ten_min_plus1,
            (t + interval '5 microseconds')::text AS read_at
          FROM (SELECT date_trunc('second', clock_timestamp() - interval '1 hour') + interval '0.000200 seconds' AS t) s`);
        const questionId = randomUUID();
        const eQuestion = randomUUID();
        const eBase = randomUUID();
        const eTen = randomUUID();
        const ePlus = randomUUID();
        await bundle.dbContext.query(`INSERT INTO code_questions
          (id, code_session_id, req_id, title, questions_json, status, created_at)
          VALUES ($1, $2, 'pg-logical-q', 'PG 逻辑原问题', '[{"questionId":"q1"}]'::jsonb, 'pending', $3::timestamptz)`,
        [questionId, session!.id, clock!.base]);
        await bundle.dbContext.query(`INSERT INTO code_attention_events
          (id, owner_user_id, code_session_id, kind, source_key, source_id, occurred_at, read_at) VALUES
          ($1, $5, $6, 'question', $7, $8, $9::timestamptz, $10::timestamptz),
          ($2, $5, $6, 'failed', 'run:seq:1', NULL, $9::timestamptz, NULL),
          ($3, $5, $6, 'failed', 'run:seq:2', NULL, $11::timestamptz, NULL),
          ($4, $5, $6, 'failed', 'run:seq:3', NULL, $12::timestamptz, NULL)`,
        [eQuestion, eBase, eTen, ePlus, ownerId, session!.id, `question:${questionId}`, questionId,
          clock!.base, clock!.read_at, clock!.ten_min, clock!.ten_min_plus1]);
        await bundle.backupService.saveConfig({ targetType: 'webdav', endpoint: storage.endpoint, bucket: '',
          region: 'auto', prefix: 'g2pgl', accessKey: '', secretKey: '', username: 'u', password: 'p',
          cronExpr: '0 3 * * *', retentionDays: 7, enabled: false });
        (bundle.backupService as unknown as { hasBinary: (bin: string) => Promise<boolean> }).hasBinary =
          async () => false;
        const run = await bundle.backupService.runBackup('manual');
        expect(run.status).toBe('success');
        const uploaded = [...storage.objects.values()][0]!;
        const snapshot = JSON.parse(gunzipSync(decryptBuffer(uploaded.subarray(8), backupKey)).toString('utf8'));
        expect(snapshot.format).toBe('nbot_logical_v1');
        expect(snapshot.archiveVersion).toBe(2);
        expect(snapshot.tables.code_questions).toHaveLength(1);
        expect(snapshot.tables.code_attention_events.find(({ id }: { id: string }) => id === eBase).occurred_at)
          .toBe(clock!.base_canonical);

        await bundle.dbContext.query('DELETE FROM code_questions');
        await bundle.dbContext.query('UPDATE code_attention_events SET occurred_at = NOW(), read_at = NULL');
        const restored = await bundle.backupService.restoreBackup(run.objectKey!);
        expect(restored.status).toBe('success');
        auth.authorization = (await loginAuth(bundle, 'g2_pg_logical', ownerPassword)).auth.authorization;
        expect(await bundle.dbContext.query('SELECT id::text AS id, title, status FROM code_questions WHERE id = $1',
          [questionId])).toEqual([{ id: questionId, title: 'PG 逻辑原问题', status: 'pending' }]);
        const raw = await bundle.dbContext.query<{ id: string; occurred_at: string; read_at: string | null }>(
          `SELECT id::text AS id, occurred_at::text AS occurred_at, read_at::text AS read_at
             FROM code_attention_events WHERE id = ANY($1::uuid[]) ORDER BY id`,
          [[eQuestion, eBase, eTen, ePlus]]);
        const rawById = new Map(raw.map((row) => [row.id, row]));
        expect(rawById.get(eQuestion)).toMatchObject({ occurred_at: clock!.base, read_at: clock!.read_at });
        expect(rawById.get(eBase)?.occurred_at).toBe(clock!.base);
        expect(rawById.get(eTen)?.occurred_at).toBe(clock!.ten_min);
        expect(rawById.get(ePlus)?.occurred_at).toBe(clock!.ten_min_plus1);
        const list = await bundle.app.inject({ url: '/api/v1/code/attention?limit=10', headers: auth });
        expect(list.statusCode).toBe(200);
        expect(list.json().data.pending).toContainEqual(expect.objectContaining({ id: eQuestion, sourceId: questionId }));

        const legacyPayload = structuredClone(snapshot);
        delete legacyPayload.tables.code_questions;
        const legacyBlob = Buffer.concat([
          Buffer.from('NBOTBK01', 'ascii'),
          encryptBuffer(gzipSync(Buffer.from(JSON.stringify(legacyPayload), 'utf8')), backupKey),
        ]);
        (bundle.backupService as unknown as {
          downloadObjectToFile: (targetType: unknown, target: unknown, objectKey: string, destPath: string)
            => Promise<{ sizeBytes: number; digest: string }>;
        }).downloadObjectToFile = async (_targetType, _target, _objectKey, destPath) => {
          await writeFile(destPath, legacyBlob);
          return { sizeBytes: legacyBlob.byteLength, digest: sha256Hex(legacyBlob) };
        };
        const legacyRestored = await bundle.backupService.restoreBackup(`legacy/${randomUUID()}.nbotbk.enc`);
        expect(legacyRestored.status).toBe('success');
        expect(await bundle.dbContext.query('SELECT count(*)::int AS count FROM code_questions')).toEqual([{ count: 0 }]);
        expect(await bundle.dbContext.query('SELECT settled_reason FROM code_attention_events WHERE id = $1', [eQuestion]))
          .toEqual([{ settled_reason: 'source_invalid' }]);
      } finally {
        await bundle.close();
        await storage.close();
      }
    }, 120_000
  );
});

describe('S16 逻辑备份跨日期设置保留原时点', () => {
  const S16_JWT_SECRET = 'nbot-s16-jwt-secret-32bytes-safe!!';
  const ISO_MDY = 'ISO, MDY';
  const SQL_DMY = 'SQL, DMY';
  const FIXED = {
    occurred: '2026-12-11T09:00:00.000123Z',
    sameMsLater: '2026-12-11T09:00:00.000223Z',
    tenMin: '2026-12-11T09:10:00.000123Z',
    tenMinPlus1: '2026-12-11T09:10:00.000124Z',
    readAt: '2026-12-11T09:00:00.000128Z',
    ignoredAt: '2026-12-11T09:00:00.000133Z',
    cutoff: '2026-12-11T09:05:00.000456Z',
    resolvedCutoff: '2026-12-11T09:05:00.000789Z',
    beforeCutoff: '2026-12-11T09:05:00.000451Z',
    afterCutoff: '2026-12-11T09:05:00.000461Z',
    settledOccurred: '2026-12-11T09:02:00.000111Z',
    settledAt: '2026-12-11T09:03:00.000222Z',
    archivedSettledAt: '2026-12-11T09:06:00.000111Z',
    forwardFrom: '2026-12-10T00:00:00.000321Z',
    questionOccurred: '2026-12-11T09:00:00.000500Z',
    questionReadAt: '2026-12-11T09:04:00.000321Z',
    questionCreatedAt: '2026-12-11T09:00:00.000123Z',
    messageCreatedAt: '2026-12-11T09:02:30.000654Z',
    validUntil: '2026-12-18T09:00:00.000123Z',
  } as const;
  const CANONICAL_TS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
  const FIXED_VALIDATION_MESSAGE = '备份内容格式损坏，已拒绝恢复，当前数据完好未动';
  const eventIds = {
    e1: '00000000-0000-4000-8000-0000000000a2',
    e2: '00000000-0000-4000-8000-0000000000a1',
    e3: '00000000-0000-4000-8000-0000000000a3',
    e4: '00000000-0000-4000-8000-0000000000a4',
    eIgnored: '00000000-0000-4000-8000-0000000000a5',
    eQuestion: '00000000-0000-4000-8000-0000000000a6',
    eSettled: '00000000-0000-4000-8000-0000000000a7',
    cBefore: '00000000-0000-4000-8000-0000000000b1',
    cAfter: '00000000-0000-4000-8000-0000000000b2',
  };

  function canonicalTz(column: string): string {
    return `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
  }

  // PGlite 仅有单引擎，可用仅控 Date 的假钟把数据库时钟固定在固定样例有效期内；真实 PG 使用真实库时点推导近期组。
  const PGLITE_FIXED_CLOCK = '2026-12-12T00:00:00.000Z';
  const S16_SOURCE_TZ = 'Asia/Kathmandu';
  const S16_TARGET_TZ = 'America/Los_Angeles';
  const ISO_MICRO_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.(\d{6})Z$/;

  function isoToMicros(iso: string): bigint {
    const match = ISO_MICRO_RE.exec(iso);
    if (!match) throw new Error(`测试时间不是规范微秒文本: ${iso}`);
    const millis = Date.UTC(
      Number(match[1]), Number(match[2]) - 1, Number(match[3]),
      Number(match[4]), Number(match[5]), Number(match[6])
    );
    return BigInt(millis) * 1000n + BigInt(match[7]!);
  }

  function microsToIso(us: bigint): string {
    const millis = Number(us / 1000n);
    const micro = Number(us % 1000n);
    return `${new Date(millis).toISOString().slice(0, 23)}${String(micro).padStart(3, '0')}Z`;
  }

  const FIXED_BASE_US = isoToMicros(FIXED.occurred);

  /** 测试侧独立以微秒偏移推导近期组全部期望时点；固定基准时结果与原 FIXED 常量逐值一致。 */
  function activeTimesForBase(baseUs: bigint) {
    const at = (iso: string) => microsToIso(baseUs + isoToMicros(iso) - FIXED_BASE_US);
    return {
      occurred: microsToIso(baseUs),
      sameMsLater: at(FIXED.sameMsLater),
      tenMin: at(FIXED.tenMin),
      tenMinPlus1: at(FIXED.tenMinPlus1),
      readAt: at(FIXED.readAt),
      ignoredAt: at(FIXED.ignoredAt),
      afterCutoff: at(FIXED.afterCutoff),
      validUntil: at(FIXED.validUntil),
    };
  }

  function legacyIsoAnchor(canonicalUtc: string): string {
    return `${canonicalUtc.slice(0, 10)} ${canonicalUtc.slice(11, 23)}${canonicalUtc.slice(23, -1)}+00`;
  }

  async function createS16PgDatabase(adminAddress: string, dateStyle: string, timeZone: string) {
    const adminUrl = isolatedDispatchDatabase(adminAddress);
    const admin = new pg.Client({ connectionString: adminUrl.toString() });
    await admin.connect();
    const name = `s16_${randomUUID().replaceAll('-', '')}`;
    try {
      await admin.query(`CREATE DATABASE ${name}`);
      await admin.query(`ALTER DATABASE ${name} SET datestyle TO '${dateStyle}'`);
      await admin.query(`ALTER DATABASE ${name} SET timezone TO '${timeZone}'`);
    } finally {
      await admin.end();
    }
    const target = new URL(adminUrl.toString());
    target.pathname = `/${name}`;
    return {
      url: target.toString(),
      drop: async () => {
        const client = new pg.Client({ connectionString: adminUrl.toString() });
        await client.connect();
        try {
          await client.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
        } finally {
          await client.end();
        }
      },
    };
  }

  async function createS16App(
    dateStyle: string,
    label: string,
    options: { timeZone?: string } = {}
  ) {
    const timeZone = options.timeZone ?? S16_TARGET_TZ;
    const sourceAdmin = process.env.NBOT_S16_SOURCE_POSTGRES_URL;
    const targetAdmin = process.env.NBOT_DISPATCH_TEST_POSTGRES_URL;
    let created: Awaited<ReturnType<typeof createS16PgDatabase>> | null = null;
    let databaseUrl = 'pglite://memory';
    if (targetAdmin) {
      const admin = label.startsWith('source') && sourceAdmin ? sourceAdmin : targetAdmin;
      created = await createS16PgDatabase(admin, dateStyle, timeZone);
      databaseUrl = created.url;
    }
    let bundle: Awaited<ReturnType<typeof createApp>> | null = null;
    try {
      bundle = await createApp({
        databaseUrl,
        logger: false,
        masterKey: testMasterKey,
        jwtSecret: S16_JWT_SECRET,
        backupKey: testBackupKey,
        enableBackupScheduler: false,
      });
      if (bundle.dbContext.driver === 'pglite') {
        await bundle.dbContext.query(`SET DateStyle TO '${dateStyle}'`);
        await bundle.dbContext.query(`SET TimeZone TO '${timeZone}'`);
      } else {
        // S16 专测逻辑备份：即使隔离 PostgreSQL 机器装有 pg_dump，也固定走 nbot_logical_v1 分支。
        (bundle.backupService as unknown as { hasBinary: (bin: string) => Promise<boolean> }).hasBinary =
          async () => false;
      }
      const [ident] = await bundle.dbContext.query<{
        version: string; db: string; style: string; tz: string; pid: string;
        now_us: string; now_utc: string;
      }>(`SELECT version() AS version, current_database() AS db,
            current_setting('DateStyle') AS style, current_setting('TimeZone') AS tz,
            pg_backend_pid()::text AS pid,
            (FLOOR(EXTRACT(EPOCH FROM t.now) * 1000000))::bigint::text AS now_us,
            ${canonicalTz('t.now')} AS now_utc
          FROM (SELECT clock_timestamp() AS now) t`);
      expect(ident!.style, `${label} DateStyle`).toBe(dateStyle);
      expect(ident!.tz, `${label} TimeZone`).toBe(timeZone);
      const clock = { nowUs: ident!.now_us, nowUtc: ident!.now_utc, pid: ident!.pid };
      const connectionLabel = created
        ? (() => {
          const parsedUrl = new URL(created.url);
          return `${parsedUrl.hostname}:${parsedUrl.port}/${parsedUrl.pathname.slice(1)} user=${parsedUrl.username}`;
        })()
        : 'pglite://memory';
      console.log(
        `[S16][DB] label=${label} driver=${bundle.dbContext.driver} connection=${connectionLabel} ` +
        `DateStyle=${JSON.stringify(ident!.style)} ` +
        `TimeZone=${JSON.stringify(ident!.tz)} version=${ident!.version.split(' ')[0]} database=${ident!.db} ` +
        `backendPid=${clock.pid} clockUs=${clock.nowUs} clockUtc=${clock.nowUtc}`
      );
      const appToClose = bundle;
      return {
        bundle,
        dateStyleShown: ident!.style,
        timeZoneShown: ident!.tz,
        clock,
        close: async () => {
          try {
            await appToClose.close();
          } finally {
            if (created) await created.drop();
          }
        },
      };
    } catch (error) {
      if (bundle) await bundle.close().catch(() => undefined);
      if (created) await created.drop().catch(() => undefined);
      throw error;
    }
  }

  async function canonicalEvents(db: DbContext, ids: string[]) {
    return db.query<{
      id: string; kind: string; source_key: string; source_id: string | null;
      occurred_at: string; created_at: string; read_at: string | null;
      ignored_at: string | null; settled_at: string | null; settled_reason: string | null;
    }>(`SELECT id::text AS id, kind, source_key, source_id::text AS source_id,
            ${canonicalTz('occurred_at')} AS occurred_at, ${canonicalTz('created_at')} AS created_at,
            ${canonicalTz('read_at')} AS read_at, ${canonicalTz('ignored_at')} AS ignored_at,
            ${canonicalTz('settled_at')} AS settled_at, settled_reason
          FROM code_attention_events WHERE id = ANY($1::uuid[]) ORDER BY id`, [ids]);
  }

  async function canonicalSessions(db: DbContext) {
    return db.query<{
      id: string; attention_archived_through_at: string | null;
      attention_resolved_through_at: string | null; created_at: string; updated_at: string;
    }>(`SELECT id::text AS id,
            ${canonicalTz('attention_archived_through_at')} AS attention_archived_through_at,
            ${canonicalTz('attention_resolved_through_at')} AS attention_resolved_through_at,
            ${canonicalTz('created_at')} AS created_at, ${canonicalTz('updated_at')} AS updated_at
          FROM code_sessions ORDER BY id`);
  }

  async function canonicalMeta(db: DbContext) {
    return db.query<{ forward_from: string }>(
      `SELECT ${canonicalTz('forward_from')} AS forward_from FROM code_attention_meta`
    );
  }

  async function canonicalQuestion(db: DbContext, questionId: string) {
    return db.query<{
      id: string; title: string; status: string; created_at: string; answered_at: string | null;
    }>(`SELECT id::text AS id, title, status, ${canonicalTz('created_at')} AS created_at,
            ${canonicalTz('answered_at')} AS answered_at
          FROM code_questions WHERE id = $1`, [questionId]);
  }

  async function canonicalConversation(db: DbContext, conversationId: string) {
    return db.query<{ id: string; title: string; created_at: string; updated_at: string }>(
      `SELECT id::text AS id, title, ${canonicalTz('created_at')} AS created_at,
            ${canonicalTz('updated_at')} AS updated_at
          FROM conversations WHERE id = $1`, [conversationId]
    );
  }

  async function canonicalChatMessages(db: DbContext, conversationId: string) {
    return db.query<{ content: string; created_at: string }>(
      `SELECT content, ${canonicalTz('created_at')} AS created_at
          FROM chat_messages WHERE conversation_id = $1 ORDER BY id`, [conversationId]
    );
  }

  async function canonicalDerivedAttention(db: DbContext, ownerId: string) {
    const groups = await db.query<{
      anchor_id: string; kind: string; first_at: string; last_at: string;
      source_count: string; unread_count: string;
    }>(`SELECT anchor_id::text AS anchor_id, kind,
            ${canonicalTz('first_at')} AS first_at, ${canonicalTz('last_at')} AS last_at,
            source_count::text AS source_count, unread_count::text AS unread_count
          FROM code_attention_recent_groups WHERE owner_user_id = $1
          ORDER BY last_at DESC, anchor_id DESC`, [ownerId]);
    const [cache] = await db.query<{
      valid_until: string | null; dirty: boolean; recent_unread_count: string;
      source_revision: string; generation: string; revision: string;
    }>(`SELECT ${canonicalTz('c.valid_until')} AS valid_until, c.dirty,
            c.recent_unread_count::text AS recent_unread_count,
            c.source_revision::text AS source_revision, c.generation::text AS generation,
            s.revision::text AS revision
          FROM code_attention_group_cache_meta c
          JOIN code_attention_owner_state s ON s.owner_user_id = c.owner_user_id
          WHERE c.owner_user_id = $1`, [ownerId]);
    return { groups, cache: cache ?? null };
  }

  type S16ActiveTimes = ReturnType<typeof activeTimesForBase>;

  async function seedS16Source(
    bundle: Awaited<ReturnType<typeof createApp>>,
    activeTimes: S16ActiveTimes
  ) {
    const ownerId = randomUUID();
    const familyId = randomUUID();
    const db = bundle.dbContext;
    const username = `s16_owner_${randomUUID().slice(0, 8)}`;
    await db.query(
      `INSERT INTO users
         (id, username, display_name, password_hash, role, status, token_version, avatar_color, created_at, updated_at)
       VALUES ($1, $2, 'S16 主人', 'test-hash', 'owner', 'active', 1, 'slate', $3::timestamptz, $3::timestamptz)`,
      [ownerId, username, FIXED.forwardFrom]
    );
    await db.query(
      `INSERT INTO users
         (id, username, display_name, password_hash, role, status, token_version, avatar_color, created_at, updated_at)
       VALUES ($1, $2, 'S16 家人', 'test-hash', 'family', 'active', 1, 'slate', $3::timestamptz, $3::timestamptz)`,
      [familyId, `s16_family_${randomUUID().slice(0, 8)}`, FIXED.forwardFrom]
    );
    await db.query(
      `INSERT INTO member_profiles (user_id, nickname, updated_at) VALUES ($1, 'S16 主人', $2::timestamptz)`,
      [ownerId, FIXED.forwardFrom]
    );
    const ownerSid = await insertBoundTestSession(db, ownerId, 's16-owner');
    const familySid = await insertBoundTestSession(db, familyId, 's16-family');
    const sourceEpoch = await currentTestDataEpoch(db);
    const token = signAccessToken({ sub: ownerId, role: 'owner', tv: 1, sid: ownerSid, ep: sourceEpoch }, S16_JWT_SECRET);
    const familyToken = signAccessToken({ sub: familyId, role: 'family', tv: 1, sid: familySid, ep: sourceEpoch }, S16_JWT_SECRET);
    const [node] = await db.query<{ id: string }>(
      `INSERT INTO worker_nodes (node_key, hostname, platform, last_seen_at, updated_at)
       VALUES ($1, 'local', 'win32', $2::timestamptz, $2::timestamptz) RETURNING id`,
      [`s16-node-${randomUUID().slice(0, 8)}`, FIXED.forwardFrom]
    );
    const [project] = await db.query<{ id: string }>(
      `INSERT INTO authorized_projects (worker_node_id, name, abs_path, created_at)
       VALUES ($1, 's16', 'C:/s16', $2::timestamptz) RETURNING id`,
      [node!.id, FIXED.forwardFrom]
    );
    const [sessionSplit] = await db.query<{ id: string }>(
      `INSERT INTO code_sessions (project_id, agent_id, title, created_at, updated_at)
       VALUES ($1, 'codex', 'S16 split', $2::timestamptz, $2::timestamptz) RETURNING id`,
      [project!.id, FIXED.forwardFrom]
    );
    const [sessionCut] = await db.query<{ id: string }>(
      `INSERT INTO code_sessions
         (project_id, agent_id, title, attention_archived_through_at, attention_resolved_through_at,
          created_at, updated_at)
       VALUES ($1, 'codex', 'S16 cut', $2::timestamptz, $3::timestamptz, $4::timestamptz, $4::timestamptz) RETURNING id`,
      [project!.id, FIXED.cutoff, FIXED.resolvedCutoff, FIXED.forwardFrom]
    );
    const [conversation] = await db.query<{ id: string }>(
      `INSERT INTO conversations (kind, title, created_by, created_at, updated_at)
       VALUES ('dm', 'S16 会话', $1, $2::timestamptz, $2::timestamptz) RETURNING id`,
      [ownerId, FIXED.forwardFrom]
    );
    await db.query(
      `INSERT INTO conversation_members (conversation_id, member_type, user_id, joined_at)
       VALUES ($1, 'user', $2, $3::timestamptz)`,
      [conversation!.id, ownerId, FIXED.forwardFrom]
    );
    await db.query(
      `INSERT INTO chat_messages (conversation_id, sender_type, content, created_at)
       VALUES ($1, 'user', 'S16 原始消息', $2::timestamptz)`,
      [conversation!.id, FIXED.messageCreatedAt]
    );
    await db.query(`UPDATE code_attention_meta SET forward_from = $1::timestamptz`, [FIXED.forwardFrom]);
    await db.query(
      `INSERT INTO code_attention_owner_state (owner_user_id, quiet, revision, updated_at)
       VALUES ($1, FALSE, 5, $2::timestamptz)`,
      [ownerId, FIXED.forwardFrom]
    );
    const questionId = randomUUID();
    await db.query(
      `INSERT INTO code_questions
         (id, code_session_id, req_id, title, questions_json, status, created_at)
       VALUES ($1, $2, $3, 'S16 原问题', '[]'::jsonb, 'pending', $4::timestamptz)`,
      [questionId, sessionSplit!.id, `s16-q-${randomUUID().slice(0, 8)}`, FIXED.questionCreatedAt]
    );
    const insertEvent = async (
      id: string, sessionId: string, kind: string, sourceKey: string, sourceId: string | null,
      occurredAt: string,
      extra: { readAt?: string; ignoredAt?: string; settledAt?: string; settledReason?: string } = {}
    ) => {
      await db.query(
        `INSERT INTO code_attention_events
           (id, owner_user_id, code_session_id, kind, source_key, source_id,
            occurred_at, created_at, read_at, ignored_at, settled_at, settled_reason)
         VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz, $12::timestamptz, $8::timestamptz, $9::timestamptz,
                 $10::timestamptz, $11)`,
        [id, ownerId, sessionId, kind, sourceKey, sourceId, occurredAt,
          extra.readAt ?? null, extra.ignoredAt ?? null, extra.settledAt ?? null, extra.settledReason ?? null,
          FIXED.occurred]
      );
    };
    await insertEvent(eventIds.e1, sessionSplit!.id, 'failed', 'run:seq:1', null, activeTimes.occurred);
    await insertEvent(eventIds.e2, sessionSplit!.id, 'failed', 'run:seq:2', null, activeTimes.sameMsLater,
      { readAt: activeTimes.readAt });
    await insertEvent(eventIds.e3, sessionSplit!.id, 'failed', 'run:seq:3', null, activeTimes.tenMin);
    await insertEvent(eventIds.e4, sessionSplit!.id, 'failed', 'run:seq:4', null, activeTimes.tenMinPlus1);
    await insertEvent(eventIds.eIgnored, sessionSplit!.id, 'disconnected', 'run:seq:5', null, activeTimes.occurred,
      { ignoredAt: activeTimes.ignoredAt });
    await insertEvent(eventIds.eQuestion, sessionSplit!.id, 'question', `question:${questionId}`, questionId,
      FIXED.questionOccurred, { readAt: FIXED.questionReadAt });
    await insertEvent(eventIds.eSettled, sessionSplit!.id, 'failed', 'run:seq:9', null, FIXED.settledOccurred,
      { settledAt: FIXED.settledAt, settledReason: 'source_resolved' });
    await insertEvent(eventIds.cBefore, sessionCut!.id, 'failed', 'run:seq:1', null, FIXED.beforeCutoff,
      { settledAt: FIXED.archivedSettledAt, settledReason: 'archived' });
    await insertEvent(eventIds.cAfter, sessionCut!.id, 'failed', 'run:seq:2', null, activeTimes.afterCutoff);
    return {
      token, ownerId, familyId, familyToken, ownerSid, familySid,
      sessionSplitId: sessionSplit!.id, sessionCutId: sessionCut!.id,
      conversationId: conversation!.id, questionId,
    };
  }

  async function runS16RoundTrip(
    sourceStyle: string,
    targetStyle: string,
    label: string,
    sharedStorage?: {
      endpoint: string; objects: Map<string, Buffer>; close: () => Promise<void>;
    }
  ) {
    const storage = sharedStorage ?? await startMemoryWebDav();
    const source = await createS16App(sourceStyle, `source-${label}`, { timeZone: S16_SOURCE_TZ });
    const target = await createS16App(targetStyle, `target-${label}`, { timeZone: S16_TARGET_TZ });
    try {
      const isPglite = source.bundle.dbContext.driver === 'pglite';
      expect(target.bundle.dbContext.driver).toBe(source.bundle.dbContext.driver);
      let baseUs: bigint;
      if (isPglite) {
        // 独立 PGlite 仅通过测试假 Date 控制库钟，并核验源/目标库内实际时点等于受控 Date。
        expect(BigInt(source.clock.nowUs)).toBe(BigInt(Date.parse(PGLITE_FIXED_CLOCK)) * 1000n);
        expect(BigInt(target.clock.nowUs)).toBe(BigInt(Date.parse(PGLITE_FIXED_CLOCK)) * 1000n);
        baseUs = FIXED_BASE_US;
      } else {
        // 真实 PG：从真实库当前时点（向下取整秒）减 1 小时并保留同款 .000123 微秒结构，推导等价的近期组基准；
        // 恢复专连 search_path=public 使用真实库时钟，不依赖业务池伪时钟或恢复期注入。
        const nowUs = BigInt(source.clock.nowUs);
        baseUs = (nowUs / 1_000_000n) * 1_000_000n - 3_600_000_000n + 123n;
        const derivedDelta = nowUs - baseUs;
        expect(derivedDelta).toBeGreaterThan(3_599_000_000n);
        expect(derivedDelta).toBeLessThan(3_601_000_000n);
      }
      const activeTimes = activeTimesForBase(baseUs);
      // 同毫秒不同微秒且 UUID 逆序：e1(a2,.000123) 必须排在 e2(a1,.000223) 前。
      expect(activeTimes.occurred.slice(0, 23)).toBe(activeTimes.sameMsLater.slice(0, 23));
      expect(eventIds.e1 > eventIds.e2).toBe(true);
      if (isPglite) {
        expect(activeTimes).toEqual({
          occurred: FIXED.occurred, sameMsLater: FIXED.sameMsLater, tenMin: FIXED.tenMin,
          tenMinPlus1: FIXED.tenMinPlus1, readAt: FIXED.readAt, ignoredAt: FIXED.ignoredAt,
          afterCutoff: FIXED.afterCutoff, validUntil: FIXED.validUntil,
        });
      }
      console.log(
        `[S16][TIMES] case=${label} driver=${source.bundle.dbContext.driver} ` +
        `baseSource=${isPglite ? 'pglite-controlled-Date-fixed' : 'real-db-clock-floor-second-minus-1h'} ` +
        `sourceClockUs=${source.clock.nowUs} targetClockUs=${target.clock.nowUs} baseUs=${baseUs.toString()} ` +
        `offsetUs=${(baseUs - BigInt(source.clock.nowUs)).toString()} occurred=${activeTimes.occurred} ` +
        `validUntil=${activeTimes.validUntil}`
      );
      const seeded = await seedS16Source(source.bundle, activeTimes);
      const sourceDb = source.bundle.dbContext;
      const ids = Object.values(eventIds);
      const eventsBefore = await canonicalEvents(sourceDb, ids);
      const sessionsBefore = await canonicalSessions(sourceDb);
      const metaBefore = await canonicalMeta(sourceDb);
      const questionBefore = await canonicalQuestion(sourceDb, seeded.questionId);
      const conversationBefore = await canonicalConversation(sourceDb, seeded.conversationId);
      const messagesBefore = await canonicalChatMessages(sourceDb, seeded.conversationId);

      await source.bundle.backupService.saveConfig({
        targetType: 'webdav', endpoint: storage.endpoint, bucket: '', region: 'auto',
        prefix: `s16-src-${label}`, accessKey: '', secretKey: '', username: 'u', password: 'p',
        cronExpr: '0 3 * * *', retentionDays: 7, enabled: false,
      });
      const run = await source.bundle.backupService.runBackup('manual');
      expect(run.status).toBe('success');
      const objectKey = run.objectKey!;
      const uploadedEntry = [...storage.objects.entries()].find(([key]) => key.endsWith(objectKey));
      expect(uploadedEntry, `uploaded object ${objectKey}`).toBeTruthy();
      const uploadedBlob = uploadedEntry![1];
      const snapshot = JSON.parse(
        gunzipSync(decryptBuffer(uploadedBlob.subarray(8), testBackupKey)).toString('utf8')
      ) as { format: string; archiveVersion?: number; tables: Record<string, Array<Record<string, any>>> };
      const exportedEvents = snapshot.tables.code_attention_events ?? [];
      const exportedE1 = exportedEvents.find((row) => row.id === eventIds.e1);
      console.log(
        `[S16][EXPORT] case=${label} sourceDateStyle=${JSON.stringify(source.dateStyleShown)} ` +
        `sourceTimeZone=${JSON.stringify(source.timeZoneShown)} targetDateStyle=${JSON.stringify(targetStyle)} ` +
        `targetTimeZone=${JSON.stringify(target.timeZoneShown)} archiveVersion=${JSON.stringify(snapshot.archiveVersion)} ` +
        `e1.occurred_at=${JSON.stringify(exportedE1?.occurred_at)} e2.read_at=${JSON.stringify(exportedEvents.find((row) => row.id === eventIds.e2)?.read_at)} ` +
        `cAfter.occurred_at=${JSON.stringify(exportedEvents.find((row) => row.id === eventIds.cAfter)?.occurred_at)} ` +
        `eQuestion.occurred_at=${JSON.stringify(exportedEvents.find((row) => row.id === eventIds.eQuestion)?.occurred_at)}`
      );

      const targetDb = target.bundle.dbContext;
      const targetOwnerId = randomUUID();
      const targetUsername = `s16_target_${randomUUID().slice(0, 8)}`;
      await targetDb.query(
        `INSERT INTO users
           (id, username, display_name, password_hash, role, status, token_version, avatar_color)
         VALUES ($1, $2, 'S16 目标旧主人', 'test-hash', 'owner', 'active', 1, 'slate')`,
        [targetOwnerId, targetUsername]
      );
      const [targetOldConversation] = await targetDb.query<{ id: string }>(
        `INSERT INTO conversations (kind, title, created_by) VALUES ('dm', '目标旧会话', $1) RETURNING id`,
        [targetOwnerId]
      );
      await targetDb.query(
        `INSERT INTO chat_messages (conversation_id, sender_type, content) VALUES ($1, 'user', '目标旧消息')`,
        [targetOldConversation!.id]
      );
      await target.bundle.backupService.saveConfig({
        targetType: 'webdav', endpoint: storage.endpoint, bucket: '', region: 'auto',
        prefix: `s16-target-${label}`, accessKey: '', secretKey: '', username: 'u', password: 'p',
        cronExpr: '0 3 * * *', retentionDays: 7, enabled: false,
      });
      const requestId = randomUUID();
      let restored;
      try {
        restored = await target.bundle.backupService.restoreBackup(objectKey, {
          requestId, owner: { sub: targetOwnerId, tokenVersion: 1 },
        });
      } catch (error) {
        console.log('[S16][RESTORE-ERROR]', String(error), JSON.stringify(target.bundle.backupService.getRestoreDiagnostics()));
        throw error;
      }
      expect(restored.status, JSON.stringify(restored)).toBe('success');
      expect(restored.triggerType).toBe('restore');

      const [styleAfter] = await targetDb.query<Record<string, string>>('SHOW DateStyle');
      const styleAfterValue = Object.values(styleAfter!)[0];
      expect(styleAfterValue).toBe(targetStyle);
      const [tzAfter] = await targetDb.query<Record<string, string>>('SHOW TimeZone');
      const tzAfterValue = Object.values(tzAfter!)[0];
      expect(tzAfterValue).toBe(S16_TARGET_TZ);
      const [targetClockAfter] = await targetDb.query<{ now_us: string; now_utc: string; pid: string }>(
        `SELECT (FLOOR(EXTRACT(EPOCH FROM t.now) * 1000000))::bigint::text AS now_us,
                ${canonicalTz('t.now')} AS now_utc, pg_backend_pid()::text AS pid
           FROM (SELECT clock_timestamp() AS now) t`
      );
      const diagnostics = target.bundle.backupService.getRestoreDiagnostics();
      console.log(
        `[S16][CLOCK-AFTER] case=${label} driver=${target.bundle.dbContext.driver} targetClockUs=${targetClockAfter!.now_us} ` +
        `targetClockUtc=${targetClockAfter!.now_utc} businessBackendPid=${targetClockAfter!.pid} ` +
        `restoreBackendPid=${String(diagnostics.restoreBackendPid)} restoreConnectionTls=${String(diagnostics.restoreConnectionTls)}`
      );
      if (isPglite) {
        expect(BigInt(targetClockAfter!.now_us)).toBe(BigInt(Date.parse(PGLITE_FIXED_CLOCK)) * 1000n);
      } else {
        const deltaUs = BigInt(targetClockAfter!.now_us) - baseUs;
        expect(deltaUs).toBeGreaterThanOrEqual(3_500_000_000n);
        expect(deltaUs).toBeLessThan(4_000_000_000n);
        // 真实 PG 使用独立恢复连接且恢复完连接已销毁；业务连接不安装伪时钟 schema，使用真实库当前时点。
        expect(diagnostics.restoreBackendPid).toBeTruthy();
        expect(String(diagnostics.restoreBackendPid)).not.toBe(targetClockAfter!.pid);
        const [searchPathRow] = await targetDb.query<{ search_path: string }>(
          `SELECT current_setting('search_path') AS search_path`);
        expect(searchPathRow?.search_path).not.toContain('test_clock');
      }
      const eventsAfter = await canonicalEvents(targetDb, ids);
      const derived = await canonicalDerivedAttention(targetDb, seeded.ownerId);
      console.log(
        `[S16][AFTER] case=${label} targetDateStyle=${JSON.stringify(styleAfterValue)} targetTimeZone=${JSON.stringify(tzAfterValue)} ` +
        `e1=${JSON.stringify(eventsAfter.find((row) => row.id === eventIds.e1))} ` +
        `eQuestion=${JSON.stringify(eventsAfter.find((row) => row.id === eventIds.eQuestion))} ` +
        `valid_until=${JSON.stringify(derived.cache?.valid_until)} groups=${JSON.stringify(derived.groups)}`
      );

      // 先断言权威时点与微秒、结清和归档截止，确保修前能直接看到日期被改写的真实失败。
      const afterById = new Map(eventsAfter.map((row) => [row.id, row]));
      expect(afterById.get(eventIds.e1)?.occurred_at).toBe(activeTimes.occurred);
      expect(afterById.get(eventIds.e2)?.occurred_at).toBe(activeTimes.sameMsLater);
      expect(afterById.get(eventIds.e2)?.read_at).toBe(activeTimes.readAt);
      expect(afterById.get(eventIds.e3)?.occurred_at).toBe(activeTimes.tenMin);
      expect(afterById.get(eventIds.e4)?.occurred_at).toBe(activeTimes.tenMinPlus1);
      expect(afterById.get(eventIds.eIgnored)?.ignored_at).toBe(activeTimes.ignoredAt);
      expect(afterById.get(eventIds.eQuestion)?.occurred_at).toBe(FIXED.questionOccurred);
      expect(afterById.get(eventIds.eQuestion)?.read_at).toBe(FIXED.questionReadAt);
      expect(afterById.get(eventIds.cAfter)?.occurred_at).toBe(activeTimes.afterCutoff);
      for (const id of [eventIds.e1, eventIds.e2, eventIds.e3, eventIds.e4, eventIds.eIgnored,
        eventIds.eQuestion, eventIds.cAfter]) {
        expect(afterById.get(id)?.settled_at, `settled_at ${id}`).toBeNull();
        expect(afterById.get(id)?.settled_reason, `settled_reason ${id}`).toBeNull();
      }
      // 固定日期历史/待办来源在真实 PG 上也持续保持 12 月 11 日原值。
      expect(afterById.get(eventIds.eSettled)?.occurred_at).toBe(FIXED.settledOccurred);
      expect(afterById.get(eventIds.eSettled)?.settled_at).toBe(FIXED.settledAt);
      expect(afterById.get(eventIds.eSettled)?.settled_reason).toBe('source_resolved');
      expect(afterById.get(eventIds.cBefore)?.occurred_at).toBe(FIXED.beforeCutoff);
      expect(afterById.get(eventIds.cBefore)?.settled_at).toBe(FIXED.archivedSettledAt);
      expect(afterById.get(eventIds.cBefore)?.settled_reason).toBe('archived');
      expect(eventsAfter).toEqual(eventsBefore);
      const sessionsAfter = await canonicalSessions(targetDb);
      expect(sessionsAfter).toEqual(sessionsBefore);
      expect(sessionsAfter.find((row) => row.id === seeded.sessionCutId)).toMatchObject({
        attention_archived_through_at: FIXED.cutoff,
        attention_resolved_through_at: FIXED.resolvedCutoff,
      });
      expect(await canonicalMeta(targetDb)).toEqual(metaBefore);
      expect((await canonicalMeta(targetDb))[0]?.forward_from).toBe(FIXED.forwardFrom);
      expect(await canonicalQuestion(targetDb, seeded.questionId)).toEqual(questionBefore);
      expect((await canonicalQuestion(targetDb, seeded.questionId))[0]?.created_at).toBe(FIXED.questionCreatedAt);
      expect(await canonicalConversation(targetDb, seeded.conversationId)).toEqual(conversationBefore);
      expect(await canonicalChatMessages(targetDb, seeded.conversationId)).toEqual(messagesBefore);
      expect(await canonicalChatMessages(targetDb, seeded.conversationId)).toEqual([
        { content: 'S16 原始消息', created_at: FIXED.messageCreatedAt },
      ]);
      expect(await targetDb.query('SELECT id FROM conversations WHERE id = $1', [targetOldConversation!.id]))
        .toEqual([]);

      // 组首、成员、未读、忽略、结清与到期时点在目标库 DateStyle 下直接核对派生投影。
      expect(derived.groups).toEqual([
        { anchor_id: eventIds.e4, kind: 'failed', first_at: activeTimes.tenMinPlus1,
          last_at: activeTimes.tenMinPlus1, source_count: '1', unread_count: '1' },
        { anchor_id: eventIds.e1, kind: 'failed', first_at: activeTimes.occurred,
          last_at: activeTimes.tenMin, source_count: '3', unread_count: '2' },
        { anchor_id: eventIds.cAfter, kind: 'failed', first_at: activeTimes.afterCutoff,
          last_at: activeTimes.afterCutoff, source_count: '1', unread_count: '1' },
      ]);
      expect(derived.cache).toMatchObject({
        valid_until: activeTimes.validUntil, dirty: false, recent_unread_count: '4', generation: '1',
      });
      expect(derived.cache?.source_revision).toBe(derived.cache?.revision);
      expect(derived.cache?.revision).toBe('6');
      const ignoredRows = await targetDb.query<{ id: string; ignored_at: string }>(
        `SELECT id::text AS id, ${canonicalTz('ignored_at')} AS ignored_at
           FROM code_attention_events
          WHERE owner_user_id = $1 AND ignored_at IS NOT NULL AND settled_at IS NULL`,
        [seeded.ownerId]
      );
      expect(ignoredRows).toEqual([{ id: eventIds.eIgnored, ignored_at: activeTimes.ignoredAt }]);
      const pendingQuestionRows = await targetDb.query<{ id: string; source_id: string; read_at: string }>(
        `SELECT id::text AS id, source_id::text AS source_id, ${canonicalTz('read_at')} AS read_at
           FROM code_attention_events
          WHERE owner_user_id = $1 AND kind = 'question' AND settled_at IS NULL`,
        [seeded.ownerId]
      );
      expect(pendingQuestionRows).toEqual([
        { id: eventIds.eQuestion, source_id: seeded.questionId, read_at: FIXED.questionReadAt },
      ]);
      const [questionState] = await targetDb.query<{ status: string }>(
        'SELECT status FROM code_questions WHERE id = $1', [seeded.questionId]
      );
      expect(questionState).toEqual({ status: 'pending' });

      // 所有目标 DateStyle 都走真实 HTTP 响应，逐值核对收件箱 DTO、微秒原文转三位毫秒与版本推进。
      const clientTime = (value: string) => `${value.slice(0, 23)}Z`;
      const expectedRecentGroups = [
        { id: eventIds.e4, kind: 'failed', firstAt: clientTime(activeTimes.tenMinPlus1),
          lastAt: clientTime(activeTimes.tenMinPlus1), sourceCount: 1, unreadCount: 1,
          items: [{ id: eventIds.e4, occurredAt: clientTime(activeTimes.tenMinPlus1), readAt: null, ignoredAt: null }] },
        { id: eventIds.e1, kind: 'failed', firstAt: clientTime(activeTimes.occurred),
          lastAt: clientTime(activeTimes.tenMin), sourceCount: 3, unreadCount: 2,
          items: [
            { id: eventIds.e1, occurredAt: clientTime(activeTimes.occurred), readAt: null, ignoredAt: null },
            { id: eventIds.e2, occurredAt: clientTime(activeTimes.sameMsLater),
              readAt: clientTime(activeTimes.readAt), ignoredAt: null },
            { id: eventIds.e3, occurredAt: clientTime(activeTimes.tenMin), readAt: null, ignoredAt: null },
          ] },
        { id: eventIds.cAfter, kind: 'failed', firstAt: clientTime(activeTimes.afterCutoff),
          lastAt: clientTime(activeTimes.afterCutoff), sourceCount: 1, unreadCount: 1,
          items: [{ id: eventIds.cAfter, occurredAt: clientTime(activeTimes.afterCutoff), readAt: null, ignoredAt: null }] },
      ];
      const mapGroupHttp = (group: any) => ({
        id: group.id, kind: group.kind, firstAt: group.firstAt, lastAt: group.lastAt,
        sourceCount: group.sourceCount, unreadCount: group.unreadCount,
        items: group.items.map((item: any) => ({
          id: item.id, occurredAt: item.occurredAt, readAt: item.readAt, ignoredAt: item.ignoredAt,
        })),
      });
      const expectStaleAttention = (error: unknown) => {
        const appError = error as { statusCode?: number; code?: string };
        expect(appError?.statusCode).toBe(409);
        expect(appError?.code).toBe('ATTENTION_CURSOR_STALE');
      };
      // 逻辑恢复推进数据代并吊销归档内旧会话；使用恢复后新登录 sid 按目标当前代签出测试访问令牌。
      const targetEpoch = await currentTestDataEpoch(targetDb);
      const [s16PostRestoreSession] = await targetDb.query<{ id: string }>(
        `INSERT INTO user_sessions (user_id, device_type, device_label, refresh_hash)
         VALUES ($1, 'web', 's16-roundtrip-post', $2) RETURNING id::text AS id`,
        [seeded.ownerId, `s16-rt-${randomUUID()}`]
      );
      const targetOwnerToken = signAccessToken(
        { sub: seeded.ownerId, role: 'owner', tv: 1, sid: s16PostRestoreSession!.id, ep: targetEpoch }, S16_JWT_SECRET
      );
      const auth = { authorization: `Bearer ${targetOwnerToken}` };
      const res = await target.bundle.app.inject({ url: '/api/v1/code/attention?limit=10', headers: auth });
      expect(res.statusCode, res.body).toBe(200);
      const data = res.json().data;
      expect(data.recent.map(mapGroupHttp)).toEqual(expectedRecentGroups);
      expect(data.ignored.map((item: any) => ({
        id: item.id, occurredAt: item.occurredAt, readAt: item.readAt, ignoredAt: item.ignoredAt,
      }))).toEqual([{
        id: eventIds.eIgnored, occurredAt: clientTime(activeTimes.occurred), readAt: null,
        ignoredAt: clientTime(activeTimes.ignoredAt),
      }]);
      expect(data.pending.map((item: any) => ({
        id: item.id, sourceId: item.sourceId, occurredAt: item.occurredAt,
        readAt: item.readAt, ignoredAt: item.ignoredAt,
      }))).toEqual([{
        id: eventIds.eQuestion, sourceId: seeded.questionId, occurredAt: clientTime(FIXED.questionOccurred),
        readAt: clientTime(FIXED.questionReadAt), ignoredAt: null,
      }]);
      expect(data.counts).toEqual({ unreadCount: 4, pendingCount: 1, ignoredPendingCount: 0 });
      expect(data.revision).toBe(derived.cache?.revision);
      console.log(
        `[S16][HTTP] case=${label} targetDateStyle=${JSON.stringify(styleAfterValue)} ` +
        `targetTimeZone=${JSON.stringify(tzAfterValue)} status=${res.statusCode} ` +
        `counts=${JSON.stringify(data.counts)} firstAt=${JSON.stringify(data.recent[0]?.firstAt)} ` +
        `lastAt=${JSON.stringify(data.recent[0]?.lastAt)} occurredAt=${JSON.stringify(data.recent[0]?.items[0]?.occurredAt)} ` +
        `readAt=${JSON.stringify(data.recent[1]?.items[1]?.readAt)} ignoredAt=${JSON.stringify(data.ignored[0]?.ignoredAt)} ` +
        `pendingOccurredAt=${JSON.stringify(data.pending[0]?.occurredAt)} pendingReadAt=${JSON.stringify(data.pending[0]?.readAt)}`
      );

      // limit=1 首屏、近期分区续页与组内续页：逐页核对不漏不重、微秒顺序优先于 UUID 逆序。
      const allOne = await target.bundle.app.inject({ url: '/api/v1/code/attention?limit=1', headers: auth });
      expect(allOne.statusCode, allOne.body).toBe(200);
      const allOneData = allOne.json().data;
      expect(allOneData.pending.map((item: any) => item.id)).toEqual([eventIds.eQuestion]);
      expect(allOneData.recent.map(mapGroupHttp)).toEqual([expectedRecentGroups[0]]);
      expect(allOneData.ignored.map((item: any) => item.id)).toEqual([eventIds.eIgnored]);
      expect(allOneData.nextCursor).toBeNull();
      expect(allOneData.counts).toEqual({ unreadCount: 4, pendingCount: 1, ignoredPendingCount: 0 });

      const recentPagedGroups: any[] = [];
      let recentCursor: string | undefined;
      for (let page = 0; page < 5; page += 1) {
        const url = `/api/v1/code/attention?view=recent&limit=1${
          recentCursor ? `&cursor=${encodeURIComponent(recentCursor)}` : ''
        }`;
        const pageRes = await target.bundle.app.inject({ url, headers: auth });
        expect(pageRes.statusCode, pageRes.body).toBe(200);
        const pageData = pageRes.json().data;
        expect(pageData.recent).toHaveLength(1);
        recentPagedGroups.push(mapGroupHttp(pageData.recent[0]));
        expect(pageData.revision).toBe(data.revision);
        recentCursor = pageData.nextCursor ?? undefined;
        if (!recentCursor) break;
      }
      // limit=1 列表中的每组预览只取前 1 条；完整三条由下方组内续页核对。
      expect(recentPagedGroups).toEqual(expectedRecentGroups.map((group) => ({
        ...group, items: group.items.slice(0, 1),
      })));
      expect(recentPagedGroups.map((group) => group.id)).toEqual([eventIds.e4, eventIds.e1, eventIds.cAfter]);
      expect(new Set(recentPagedGroups.map((group) => group.id)).size).toBe(3);

      const groupPages: any[] = [];
      let groupCursor: string | undefined;
      for (let page = 0; page < 5; page += 1) {
        const url = `/api/v1/code/attention/groups/${eventIds.e1}?revision=${data.revision}&limit=1${
          groupCursor ? `&cursor=${encodeURIComponent(groupCursor)}` : ''
        }`;
        const pageRes = await target.bundle.app.inject({ url, headers: auth });
        expect(pageRes.statusCode, pageRes.body).toBe(200);
        const groupData = pageRes.json().data;
        expect(groupData.items).toHaveLength(1);
        groupPages.push(groupData);
        groupCursor = groupData.cursor ?? undefined;
        if (!groupCursor) break;
      }
      expect(groupPages.flatMap((group) => group.items.map((item: any) => item.id)))
        .toEqual([eventIds.e1, eventIds.e2, eventIds.e3]);
      expect(new Set(groupPages.flatMap((group) => group.items.map((item: any) => item.id))).size).toBe(3);
      for (const groupData of groupPages) {
        expect(groupData).toMatchObject({
          id: eventIds.e1, kind: 'failed', firstAt: clientTime(activeTimes.occurred),
          lastAt: clientTime(activeTimes.tenMin), sourceCount: 3, unreadCount: 2,
        });
      }
      expect(groupPages.flatMap((group) => group.items.map((item: any) => ({
        id: item.id, occurredAt: item.occurredAt, readAt: item.readAt, ignoredAt: item.ignoredAt,
      })))).toEqual(expectedRecentGroups[1]!.items);
      expect(groupPages[0]!.cursor).toBeTruthy();
      expect(groupPages[1]!.cursor).toBeTruthy();
      expect(groupPages[2]!.cursor).toBeNull();
      console.log(
        `[S16][PAGING] case=${label} limit1All={pending:${allOneData.pending[0]?.id},recent:${allOneData.recent[0]?.id},` +
        `ignored:${allOneData.ignored[0]?.id}} recentPages=${JSON.stringify(recentPagedGroups.map((group) => group.id))} ` +
        `groupItems=${JSON.stringify(groupPages.flatMap((group) => group.items.map((item: any) => item.id)))} ` +
        `groupCursors=${JSON.stringify(groupPages.map((group) => Boolean(group.cursor)))}`
      );

      // 跨格式同进程续页：游标锚点保持规范 UTC，切到另一 DateStyle/非 UTC 时区仍能准确续页。
      const crossFirst = await target.bundle.app.inject({
        url: '/api/v1/code/attention?view=recent&limit=1', headers: auth,
      });
      expect(crossFirst.statusCode, crossFirst.body).toBe(200);
      const crossFirstData = crossFirst.json().data;
      expect(crossFirstData.recent.map(mapGroupHttp)).toEqual([expectedRecentGroups[0]]);
      const crossCursor = crossFirstData.nextCursor as string;
      expect(crossCursor).toBeTruthy();
      const altStyle = targetStyle === ISO_MDY ? SQL_DMY : ISO_MDY;
      const altTimeZone = S16_SOURCE_TZ;
      await targetDb.query(`SET DateStyle TO '${altStyle}'`);
      await targetDb.query(`SET TimeZone TO '${altTimeZone}'`);
      const [settingsAlt] = await targetDb.query<{ style: string; tz: string }>(
        `SELECT current_setting('DateStyle') AS style, current_setting('TimeZone') AS tz`);
      expect(settingsAlt).toEqual({ style: altStyle, tz: altTimeZone });
      const [legacyCast] = await targetDb.query<{ same: boolean }>(
        'SELECT ($1::timestamptz = $2::timestamptz) AS same',
        [legacyIsoAnchor(activeTimes.tenMinPlus1), activeTimes.tenMinPlus1]
      );
      expect(legacyCast?.same).toBe(true);
      const crossSecond = await target.bundle.app.inject({
        url: `/api/v1/code/attention?view=recent&limit=1&cursor=${encodeURIComponent(crossCursor)}`, headers: auth,
      });
      expect(crossSecond.statusCode, crossSecond.body).toBe(200);
      const crossSecondData = crossSecond.json().data;
      expect(crossSecondData.recent.map(mapGroupHttp)).toEqual([{
        ...expectedRecentGroups[1]!, items: expectedRecentGroups[1]!.items.slice(0, 1),
      }]);
      expect(crossSecondData.recent[0]?.cursor).toBeTruthy();
      expect(crossSecondData.nextCursor).toBeTruthy();
      await targetDb.query(`SET DateStyle TO '${targetStyle}'`);
      await targetDb.query(`SET TimeZone TO '${S16_TARGET_TZ}'`);
      const [settingsBack] = await targetDb.query<{ style: string; tz: string }>(
        `SELECT current_setting('DateStyle') AS style, current_setting('TimeZone') AS tz`);
      expect(settingsBack).toEqual({ style: targetStyle, tz: S16_TARGET_TZ });
      console.log(
        `[S16][CROSS-FORMAT] case=${label} beforeDateStyle=${JSON.stringify(targetStyle)} ` +
        `beforeTimeZone=${JSON.stringify(S16_TARGET_TZ)} afterDateStyle=${JSON.stringify(altStyle)} ` +
        `afterTimeZone=${JSON.stringify(altTimeZone)} page1=${eventIds.e4} page2=${crossSecondData.recent[0]?.id} ` +
        `legacyAnchorCast=${legacyCast?.same} restoredDateStyle=${JSON.stringify(settingsBack?.style)}`
      );

      // 旧无歧义 ISO 锚点保留微秒原文精度；畸形/歧义/过期游标沿用既有 409。
      const serviceProbe = Object.create(CodeAttentionService.prototype) as {
        cursorKey: Buffer;
        seal(cursor: Record<string, unknown>): string;
        anchor(
          token: string | undefined, ownerId: string, scope: string, revision: string, nowMs: number
        ): { id: string; at: string };
      };
      serviceProbe.cursorKey = randomBytes(32);
      const probeNow = Date.parse(PGLITE_FIXED_CLOCK);
      const legacyAnchorAt = legacyIsoAnchor(activeTimes.tenMinPlus1);
      const probeCursor = (overrides: Record<string, unknown> = {}) => serviceProbe.seal({
        ownerId: seeded.ownerId, scope: 'recent:', revision: data.revision,
        anchor: eventIds.e4, anchorAt: legacyAnchorAt, expires: probeNow + 600_000,
        ...overrides,
      });
      const parsedLegacy = serviceProbe.anchor(
        probeCursor(), seeded.ownerId, 'recent:', data.revision, probeNow
      );
      expect(parsedLegacy).toEqual({ id: eventIds.e4, at: legacyAnchorAt });
      let ambiguousError: unknown;
      try {
        serviceProbe.anchor(probeCursor({ anchorAt: '11/12/2026 09:10:00.000124 GMT' }),
          seeded.ownerId, 'recent:', data.revision, probeNow);
      } catch (error) { ambiguousError = error; }
      expectStaleAttention(ambiguousError);
      let missingTimezoneError: unknown;
      try {
        serviceProbe.anchor(probeCursor({ anchorAt: legacyAnchorAt.replace('+00', '') }),
          seeded.ownerId, 'recent:', data.revision, probeNow);
      } catch (error) { missingTimezoneError = error; }
      expectStaleAttention(missingTimezoneError);
      let expiredError: unknown;
      try {
        serviceProbe.anchor(probeCursor({ expires: probeNow - 1 }),
          seeded.ownerId, 'recent:', data.revision, probeNow);
      } catch (error) { expiredError = error; }
      expectStaleAttention(expiredError);
      let invalidAnchorIdError: unknown;
      try {
        serviceProbe.anchor(probeCursor({ anchor: 'not-a-uuid' }),
          seeded.ownerId, 'recent:', data.revision, probeNow);
      } catch (error) { invalidAnchorIdError = error; }
      expectStaleAttention(invalidAnchorIdError);
      console.log(
        `[S16][LEGACY-CURSOR] case=${label} legacyAnchorAt=${legacyAnchorAt} parsedAt=${parsedLegacy.at} ` +
        `ambiguous=409 missingTimezone=409 expired=409`
      );

      // 无权家人访问与旧标记写入均 403 且整库零副作用。
      const [s16PostRestoreFamilySession] = await targetDb.query<{ id: string }>(
        `INSERT INTO user_sessions (user_id, device_type, device_label, refresh_hash)
         VALUES ($1, 'web', 's16-roundtrip-family-post', $2) RETURNING id::text AS id`,
        [seeded.familyId, `s16-rt-fam-${randomUUID()}`]
      );
      const targetFamilyToken = signAccessToken(
        { sub: seeded.familyId, role: 'family', tv: 1, sid: s16PostRestoreFamilySession!.id, ep: targetEpoch }, S16_JWT_SECRET
      );
      const familyAuth = { authorization: `Bearer ${targetFamilyToken}` };
      const snapshotBeforeFamily = await snapshotBusinessDb(targetDb);
      for (const [method, url, payload] of [
        ['GET', '/api/v1/code/attention?limit=10', undefined],
        ['GET', '/api/v1/code/attention/counts', undefined],
        ['GET', `/api/v1/code/attention/groups/${eventIds.e1}?revision=${data.revision}`, undefined],
        ['PATCH', '/api/v1/code/attention/preferences', { quiet: true }],
      ] as const) {
        const response = await target.bundle.app.inject({
          method, url, headers: familyAuth, ...(payload ? { payload } : {}),
        });
        expect(response.statusCode, `${method} ${url}`).toBe(403);
        expect(response.body).not.toContain(eventIds.e1);
        expect(response.body).not.toContain(eventIds.eQuestion);
        expect(response.body).not.toContain(seeded.questionId);
      }
      expect(await snapshotBusinessDb(targetDb)).toEqual(snapshotBeforeFamily);
      console.log(
        `[S16][FAMILY] case=${label} requests=4 allStatus=403 databaseUnchanged=true`
      );

      // 有效游标经修订推进后失效 409；免打扰开关仅动偏好与版本，不改变原时点。
      const staleListCursor = crossCursor;
      const staleGroupCursor = groupPages[0]!.cursor as string;
      const quietOn = await target.bundle.app.inject({
        method: 'PATCH', url: '/api/v1/code/attention/preferences', headers: auth, payload: { quiet: true },
      });
      expect(quietOn.statusCode, quietOn.body).toBe(200);
      expect(BigInt(quietOn.json().data.revision)).toBeGreaterThan(BigInt(data.revision));
      const staleList = await target.bundle.app.inject({
        url: `/api/v1/code/attention?view=recent&limit=1&cursor=${encodeURIComponent(staleListCursor)}`,
        headers: auth,
      });
      expect(staleList.statusCode, staleList.body).toBe(409);
      expect(staleList.json().error.code).toBe('ATTENTION_CURSOR_STALE');
      const staleGroup = await target.bundle.app.inject({
        url: `/api/v1/code/attention/groups/${eventIds.e1}?revision=${data.revision}&limit=1&cursor=${
          encodeURIComponent(staleGroupCursor)
        }`,
        headers: auth,
      });
      expect(staleGroup.statusCode, staleGroup.body).toBe(409);
      expect(staleGroup.json().error.code).toBe('ATTENTION_CURSOR_STALE');
      const tampered = `${crossCursor.slice(0, 8)}${crossCursor.slice(8, 9) === 'A' ? 'B' : 'A'}${crossCursor.slice(9)}`;
      const tamperedRes = await target.bundle.app.inject({
        url: `/api/v1/code/attention?view=recent&limit=1&cursor=${encodeURIComponent(tampered)}`, headers: auth,
      });
      expect(tamperedRes.statusCode, tamperedRes.body).toBe(409);
      expect(tamperedRes.json().error.code).toBe('ATTENTION_CURSOR_STALE');
      const quietOff = await target.bundle.app.inject({
        method: 'PATCH', url: '/api/v1/code/attention/preferences', headers: auth, payload: { quiet: false },
      });
      expect(quietOff.statusCode, quietOff.body).toBe(200);
      expect(quietOff.json().data.quiet).toBe(false);
      const freshAfterQuiet = await target.bundle.app.inject({
        url: '/api/v1/code/attention?limit=10', headers: auth,
      });
      expect(freshAfterQuiet.statusCode, freshAfterQuiet.body).toBe(200);
      expect(freshAfterQuiet.json().data.recent.map(mapGroupHttp)).toEqual(expectedRecentGroups);
      expect(freshAfterQuiet.json().data.counts).toEqual({ unreadCount: 4, pendingCount: 1, ignoredPendingCount: 0 });
      console.log(
        `[S16][STALE] case=${label} revision=${data.revision}->${quietOn.json().data.revision}->` +
        `${quietOff.json().data.revision} staleList=409 staleGroup=409 tampered=409 quietRestored=true`
      );

      expect(snapshot.format).toBe('nbot_logical_v1');
      expect(snapshot.archiveVersion).toBe(2);
      expect(exportedE1?.occurred_at).toBe(activeTimes.occurred);
      for (const table of ['code_attention_events', 'code_sessions', 'code_attention_meta',
        'code_questions', 'chat_messages']) {
        for (const row of snapshot.tables[table] ?? []) {
          for (const column of ['occurred_at', 'created_at', 'updated_at', 'read_at', 'ignored_at',
            'settled_at', 'attention_archived_through_at', 'attention_resolved_through_at',
            'forward_from', 'answered_at']) {
            if (!(column in row)) continue;
            const value = row[column];
            if (value !== null) expect(value, `${table}.${column}`).toMatch(CANONICAL_TS);
          }
        }
      }
      const [binding] = await targetDb.query<{
        id: string; status: string; error_detail: string | null; request_id: string;
        request_owner_id: string; request_owner_token_version: number;
      }>(`SELECT id::text AS id, status, error_detail, request_id::text AS request_id,
                request_owner_id::text AS request_owner_id, request_owner_token_version
          FROM backup_runs WHERE request_id = $1`, [requestId]);
      expect(binding).toMatchObject({
        status: 'success', error_detail: null, request_id: requestId,
        request_owner_id: targetOwnerId, request_owner_token_version: 1,
      });
      console.log(`[S16][CASE-RESULT] case=${label} source=${sourceStyle} target=${targetStyle} ok=true`);
    } finally {
      await target.close();
      await source.close();
      if (!sharedStorage) await storage.close();
    }
  }

  function encryptLogicalEnvelope(
    tables: Record<string, Array<Record<string, unknown>>>,
    archiveVersion?: number
  ): Buffer {
    const envelope: Record<string, unknown> = {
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

  function installBlobDownload(bundle: Awaited<ReturnType<typeof createApp>>, setBlob: () => Buffer) {
    (bundle.backupService as unknown as {
      downloadObjectToFile: (
        targetType: unknown, target: unknown, objectKey: string, destPath: string
      ) => Promise<{ sizeBytes: number; digest: string }>;
    }).downloadObjectToFile = async (_targetType, _target, _objectKey, destPath) => {
      const blob = setBlob();
      await writeFile(destPath, blob);
      return { sizeBytes: blob.byteLength, digest: sha256Hex(blob) };
    };
  }

  function convertCanonicalTimesToLegacyIso(value: unknown): unknown {
    if (typeof value === 'string') {
      return value.replace(/^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2}\.\d{6})Z$/, '$1 $2+00');
    }
    if (Array.isArray(value)) return value.map(convertCanonicalTimesToLegacyIso);
    if (value && typeof value === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        out[k] = convertCanonicalTimesToLegacyIso(v);
      }
      return out;
    }
    return value;
  }

  const s16IsPostgres = Boolean(process.env.NBOT_DISPATCH_TEST_POSTGRES_URL);

  async function withS16Clock<T>(work: () => Promise<T>): Promise<T> {
    if (s16IsPostgres) return work();
    // 仅控制 Date：PGlite 内嵌数据库的 clock_timestamp()/NOW() 与 JS Date 共用该受控时间。
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(PGLITE_FIXED_CLOCK));
    try {
      return await work();
    } finally {
      vi.useRealTimers();
    }
  }

  it('S16 逻辑备份跨 DateStyle 保留原时点（独立源 SQL,DMY → 目标 ISO,MDY）', async () => {
    await withS16Clock(() => runS16RoundTrip(SQL_DMY, ISO_MDY, 'sqldmy-to-isomdy'));
  }, 180_000);

  it('S16 反向 DateStyle 与默认 ISO 对照保留原时点', async () => {
    await withS16Clock(async () => {
      const storage = await startMemoryWebDav();
      try {
        await runS16RoundTrip(ISO_MDY, SQL_DMY, 'isomdy-to-sqldmy', storage);
        await runS16RoundTrip(ISO_MDY, ISO_MDY, 'isomdy-to-isomdy', storage);
      } finally {
        await storage.close();
      }
    });
  }, 300_000);

  it('S16 旧归档无歧义兼容，缺字段/歧义格式/篡改与未来版本固定 422 且不写半份数据', async () => {
    for (const targetStyle of [ISO_MDY, SQL_DMY]) {
    const target = await createS16App(targetStyle, `target-legacy-${targetStyle.replace(/[^A-Za-z]/g, '').toLowerCase()}`);
    try {
      const db = target.bundle.dbContext;
      const ownerId = randomUUID();
      // 直接建主人与固定日 10 的创建时间：避免与本片无关的 setup-owner 用户时间序列化在 SQL,DMY 下先于恢复失败。
      await db.query(
        `INSERT INTO users
           (id, username, display_name, password_hash, role, status, token_version, avatar_color, created_at, updated_at)
         VALUES ($1, $2, 'S16 Legacy', 'test-hash', 'owner', 'active', 1, 'slate', $3::timestamptz, $3::timestamptz)`,
        [ownerId, `s16_legacy_${randomUUID().slice(0, 8)}`, FIXED.forwardFrom]
      );
      await db.query(
        `INSERT INTO member_profiles (user_id, nickname, updated_at) VALUES ($1, 'S16 Legacy', $2::timestamptz)`,
        [ownerId, FIXED.forwardFrom]
      );
      const ownerSid = await insertBoundTestSession(db, ownerId, 's16-legacy-fail');
      const token = signAccessToken(
        { sub: ownerId, role: 'owner', tv: 1, sid: ownerSid, ep: await currentTestDataEpoch(db) }, S16_JWT_SECRET
      );
      const auth = { authorization: `Bearer ${token}` };
      const [userRow] = await db.query<{ token_version: number }>(
        'SELECT token_version FROM users WHERE id = $1', [ownerId]
      );
      const [node] = await db.query<{ id: string }>(
        `INSERT INTO worker_nodes (node_key, hostname, platform) VALUES ($1, 'local', 'win32') RETURNING id`,
        [`s16-fail-node-${randomUUID().slice(0, 8)}`]
      );
      const [project] = await db.query<{ id: string }>(
        `INSERT INTO authorized_projects (worker_node_id, name, abs_path) VALUES ($1, 's16fail', 'C:/s16fail') RETURNING id`,
        [node!.id]
      );
      const [session] = await db.query<{ id: string }>(
        `INSERT INTO code_sessions
           (project_id, agent_id, title, attention_archived_through_at)
         VALUES ($1, 'codex', 'S16 fail', $2::timestamptz) RETURNING id`,
        [project!.id, FIXED.cutoff]
      );
      const [conv] = await db.query<{ id: string }>(
        `INSERT INTO conversations (kind, title, created_by, created_at)
         VALUES ('dm', 'S16 失败保留', $1, $2::timestamptz) RETURNING id`,
        [ownerId, FIXED.forwardFrom]
      );
      await db.query(
        `INSERT INTO conversation_members (conversation_id, member_type, user_id, joined_at)
         VALUES ($1, 'user', $2, $3::timestamptz)`,
        [conv!.id, ownerId, FIXED.forwardFrom]
      );
      await db.query(
        `INSERT INTO chat_messages (conversation_id, sender_type, content, created_at)
         VALUES ($1, 'user', '原库保留消息', $2::timestamptz)`,
        [conv!.id, FIXED.messageCreatedAt]
      );
      await db.query(
        `INSERT INTO code_attention_meta (singleton, forward_from) VALUES (TRUE, $1::timestamptz)
         ON CONFLICT (singleton) DO UPDATE SET forward_from = EXCLUDED.forward_from`,
        [FIXED.forwardFrom]
      );
      await db.query(
        `INSERT INTO code_attention_events
           (id, owner_user_id, code_session_id, kind, source_key, occurred_at, read_at, ignored_at)
         VALUES ($1, $2, $3, 'failed', 'run:seq:1', $4::timestamptz, $5::timestamptz, NULL)`,
        [eventIds.e1, ownerId, session!.id, FIXED.occurred, FIXED.readAt]
      );
      const listBefore = await target.bundle.app.inject({ url: '/api/v1/code/attention?limit=10', headers: auth });
      expect(listBefore.statusCode, listBefore.body).toBe(200);
      await target.bundle.backupService.saveConfig({
        targetType: 'webdav', endpoint: 'http://127.0.0.1:9/dav', bucket: '', region: 'auto',
        prefix: 's16-fail', accessKey: '', secretKey: '', username: 'u', password: 'p',
        cronExpr: '0 3 * * *', retentionDays: 7, enabled: false,
      });
      let currentBlob: Buffer = Buffer.alloc(0);
      installBlobDownload(target.bundle, () => currentBlob);
      const httpRestore = (requestId: string) => target.bundle.app.inject({
        method: 'POST', url: '/api/v1/backups/restore', headers: auth,
        payload: { objectKey: `s16-fail/${requestId}.nbotbk.enc`, confirmed: true, requestId },
      });
      const baseEnvelope = await target.bundle.backupService['exportDatabaseEnvelope']();
      const baseTables = structuredClone(baseEnvelope.tables!) as Record<string, Array<Record<string, any>>>;

      // 1. 旧逻辑版本（无 archiveVersion）且时间为无歧义 ISO 文本：继续接收并保持原时点。
      const legacyTables = convertCanonicalTimesToLegacyIso(structuredClone(baseTables)) as
        Record<string, Array<Record<string, any>>>;
      const legacyMessage = legacyTables.chat_messages?.find((row) => row.content === '原库保留消息');
      expect(legacyMessage).toBeTruthy();
      legacyMessage!.content = '旧归档无歧义恢复标记';
      currentBlob = encryptLogicalEnvelope(legacyTables, undefined);
      const legacyRequestId = randomUUID();
      const legacyRes = await httpRestore(legacyRequestId);
      expect(legacyRes.statusCode, legacyRes.body).toBe(200);
      expect(legacyRes.json().data.run.status).toBe('success');
      // S21：恢复后数据代推进且归档活跃会话被吊销；创建新会话并以当前代重新签名验证后续失败请求仍返回 422。
      const refreshedEpoch = await currentTestDataEpoch(db);
      const [postRestoreSession] = await db.query<{ id: string }>(
        `INSERT INTO user_sessions (user_id, device_type, device_label, refresh_hash)
         VALUES ($1, 'web', 's16-legacy-post-restore', $2) RETURNING id::text AS id`,
        [ownerId, `s16-post-${randomUUID()}`]
      );
      const refreshedToken = signAccessToken(
        { sub: ownerId, role: 'owner', tv: userRow!.token_version, sid: postRestoreSession!.id, ep: refreshedEpoch }, S16_JWT_SECRET
      );
      auth.authorization = `Bearer ${refreshedToken}`;
      expect(await canonicalEvents(db, [eventIds.e1])).toMatchObject([
        { id: eventIds.e1, occurred_at: FIXED.occurred, read_at: FIXED.readAt },
      ]);
      expect(await db.query('SELECT content FROM chat_messages WHERE conversation_id = $1', [conv!.id]))
        .toEqual([{ content: '旧归档无歧义恢复标记' }]);

      const freshEnvelope = await target.bundle.backupService['exportDatabaseEnvelope']();
      const freshTables = structuredClone(freshEnvelope.tables!) as Record<string, Array<Record<string, any>>>;
      const snapshotBeforeFailures = await snapshotBusinessDb(db);
      const canonicalBeforeFailures = await canonicalEvents(db, [eventIds.e1]);
      const [beforeState] = await db.query<{ revision: string }>(
        'SELECT revision::text AS revision FROM code_attention_owner_state WHERE owner_user_id = $1', [ownerId]
      );
      const requests: Array<{ name: string; blob: Buffer }> = [];
      const makeLegacyBase = () => convertCanonicalTimesToLegacyIso(structuredClone(freshTables)) as
        Record<string, Array<Record<string, any>>>;
      {
        const tables = makeLegacyBase();
        tables.code_attention_events!.find((row) => row.id === eventIds.e1)!.occurred_at =
          '11/12/2026 09:00:00.000123 GMT';
        requests.push({ name: 'legacy-slash-ambiguous', blob: encryptLogicalEnvelope(tables, undefined) });
      }
      {
        const tables = makeLegacyBase();
        tables.code_attention_events!.find((row) => row.id === eventIds.e1)!.occurred_at =
          '2026-12-11 09:00:00.000123';
        requests.push({ name: 'legacy-missing-timezone', blob: encryptLogicalEnvelope(tables, undefined) });
      }
      {
        const tables = makeLegacyBase();
        delete tables.code_attention_events!.find((row) => row.id === eventIds.e1)!.read_at;
        requests.push({ name: 'legacy-missing-read_at', blob: encryptLogicalEnvelope(tables, undefined) });
      }
      {
        const tables = makeLegacyBase();
        delete tables.code_attention_events!.find((row) => row.id === eventIds.e1)!.occurred_at;
        requests.push({ name: 'legacy-missing-occurred_at', blob: encryptLogicalEnvelope(tables, undefined) });
      }
      {
        const tables = structuredClone(freshTables);
        tables.code_attention_events!.find((row) => row.id === eventIds.e1)!.occurred_at =
          '2026-12-11 09:00:00.000123+00';
        requests.push({ name: 'v2-non-canonical-time', blob: encryptLogicalEnvelope(tables, 2) });
      }
      {
        const tables = structuredClone(freshTables);
        requests.push({ name: 'future-archive-version', blob: encryptLogicalEnvelope(tables, 99) });
      }
      for (const request of requests) {
        currentBlob = request.blob;
        const requestId = randomUUID();
        const res = await httpRestore(requestId);
        expect(res.statusCode, `${request.name}: ${JSON.stringify(res.body)}`).toBe(422);
        expect(res.json().error.code, request.name).toBe('VALIDATION_ERROR');
        expect(res.json().error.userMessage, request.name).toBe(FIXED_VALIDATION_MESSAGE);
        expect(await snapshotBusinessDb(db), request.name).toEqual(snapshotBeforeFailures);
        expect(await canonicalEvents(db, [eventIds.e1]), request.name).toEqual(canonicalBeforeFailures);
        const [binding] = await db.query<{
          status: string; error_detail: string | null; request_id: string;
          request_owner_id: string; request_owner_token_version: number;
        }>(`SELECT status, error_detail, request_id::text AS request_id,
                  request_owner_id::text AS request_owner_id, request_owner_token_version
            FROM backup_runs WHERE request_id = $1`, [requestId]);
        expect(binding, request.name).toMatchObject({
          status: 'failed', error_detail: '备份校验未通过，已拒绝恢复，当前数据未改动',
          request_id: requestId, request_owner_id: ownerId,
          request_owner_token_version: userRow!.token_version,
        });
        expect(target.bundle.backupService.getMaintenanceState().phase, request.name).toBe('open');
      }
      expect(await snapshotBusinessDb(db)).toEqual(snapshotBeforeFailures);
      const [afterState] = await db.query<{ revision: string }>(
        'SELECT revision::text AS revision FROM code_attention_owner_state WHERE owner_user_id = $1', [ownerId]
      );
      expect(afterState?.revision).toBe(beforeState?.revision);
      expect(beforeState?.revision).toBeTruthy();

      // 2. 校验通过但事务内失败：原库摘要、版本、迁移、派生与请求绑定完整保留。
      const rollbackTables = structuredClone(freshTables);
      rollbackTables.code_attention_events!.find((row) => row.id === eventIds.e1)!.code_session_id = randomUUID();
      currentBlob = encryptLogicalEnvelope(rollbackTables, 2);
      const rollbackRequestId = randomUUID();
      const rollbackRes = await httpRestore(rollbackRequestId);
      expect(rollbackRes.statusCode, rollbackRes.body).toBe(500);
      expect(rollbackRes.json().error.code).toBe('INTERNAL_ERROR');
      expect(await snapshotBusinessDb(db)).toEqual(snapshotBeforeFailures);
      expect(await canonicalEvents(db, [eventIds.e1])).toEqual(canonicalBeforeFailures);
      const migrations = await db.query<{ filename: string }>(
        'SELECT filename FROM _nbot_migrations ORDER BY filename'
      );
      expect(migrations.length).toBeGreaterThan(0);
      const [rollbackBinding] = await db.query<{
        status: string; error_detail: string | null; request_id: string;
        request_owner_id: string; request_owner_token_version: number;
      }>(`SELECT status, error_detail, request_id::text AS request_id,
                request_owner_id::text AS request_owner_id, request_owner_token_version
          FROM backup_runs WHERE request_id = $1`, [rollbackRequestId]);
      expect(rollbackBinding).toMatchObject({
        status: 'failed', error_detail: RESTORE_UNCOMMITTED_DETAIL,
        request_id: rollbackRequestId, request_owner_id: ownerId,
        request_owner_token_version: userRow!.token_version,
      });
      expect(target.bundle.backupService.getMaintenanceState().phase).toBe('open');
      const [legacyBinding] = await db.query<{ status: string; request_id: string; error_detail: string | null }>(
        `SELECT status, request_id::text AS request_id, error_detail
          FROM backup_runs WHERE request_id = $1`, [legacyRequestId]
      );
      expect(legacyBinding).toEqual({ status: 'success', request_id: legacyRequestId, error_detail: null });
    } finally {
      await target.close();
    }
    }
  }, 300_000);

  it('S16 日>12 与非UTC 的固定待办时间经逻辑恢复与收件箱保持', async () => {
    const source = await createS16App(ISO_MDY, 'source-day25', { timeZone: S16_SOURCE_TZ });
    const target = await createS16App(SQL_DMY, 'target-day25', { timeZone: S16_TARGET_TZ });
    const storage = await startMemoryWebDav();
    try {
      const sourceDb = source.bundle.dbContext;
      const ownerId = randomUUID();
      await sourceDb.query(
        `INSERT INTO users
           (id, username, display_name, password_hash, role, status, token_version, avatar_color, created_at, updated_at)
         VALUES ($1, $2, 'S16 日25主人', 'test-hash', 'owner', 'active', 1, 'slate', $3::timestamptz, $3::timestamptz)`,
        [ownerId, `s16_day25_${randomUUID().slice(0, 8)}`, FIXED.forwardFrom]
      );
      await insertBoundTestSession(sourceDb, ownerId, 's16-day25-owner');
      const [node] = await sourceDb.query<{ id: string }>(
        `INSERT INTO worker_nodes (node_key, hostname, platform) VALUES ($1, 'local', 'win32') RETURNING id`,
        [`s16-day25-node-${randomUUID().slice(0, 8)}`]
      );
      const [project] = await sourceDb.query<{ id: string }>(
        `INSERT INTO authorized_projects (worker_node_id, name, abs_path)
         VALUES ($1, 'day25', 'C:/day25') RETURNING id`,
        [node!.id]
      );
      const [session] = await sourceDb.query<{ id: string }>(
        `INSERT INTO code_sessions (project_id, agent_id, title)
         VALUES ($1, 'codex', 'S16 day25') RETURNING id`,
        [project!.id]
      );
      const day25 = '2025-12-25T08:30:00.001456Z';
      const day26 = '2025-12-26T09:31:00.002789Z';
      const questionId = '00000000-0000-4000-8000-0000000000d1';
      const questionEventId = '00000000-0000-4000-8000-0000000000d2';
      await sourceDb.query(
        `INSERT INTO code_attention_owner_state (owner_user_id, quiet, revision)
         VALUES ($1, FALSE, 1)`,
        [ownerId]
      );
      await sourceDb.query(
        `INSERT INTO code_questions
           (id, code_session_id, req_id, title, questions_json, status, created_at)
         VALUES ($1, $2, 's16-day25-q', 'S16 日25问题', '[]'::jsonb, 'pending', $3::timestamptz)`,
        [questionId, session!.id, '2025-12-25T08:30:00.001111Z']
      );
      await sourceDb.query(
        `INSERT INTO code_attention_events
           (id, owner_user_id, code_session_id, kind, source_key, source_id, occurred_at, read_at)
         VALUES ($1, $2, $3, 'question', $4, $5, $6::timestamptz, $7::timestamptz)`,
        [questionEventId, ownerId, session!.id, `question:${questionId}`, questionId, day25, day26]
      );
      await source.bundle.backupService.saveConfig({
        targetType: 'webdav', endpoint: storage.endpoint, bucket: '', region: 'auto',
        prefix: 's16-day25-src', accessKey: '', secretKey: '', username: 'u', password: 'p',
        cronExpr: '0 3 * * *', retentionDays: 7, enabled: false,
      });
      const run = await source.bundle.backupService.runBackup('manual');
      expect(run.status).toBe('success');
      const targetDb = target.bundle.dbContext;
      const targetOwnerId = randomUUID();
      await targetDb.query(
        `INSERT INTO users
           (id, username, display_name, password_hash, role, status, token_version, avatar_color)
         VALUES ($1, $2, 'S16 日25旧主人', 'test-hash', 'owner', 'active', 1, 'slate')`,
        [targetOwnerId, `s16_day25_old_${randomUUID().slice(0, 8)}`]
      );
      await target.bundle.backupService.saveConfig({
        targetType: 'webdav', endpoint: storage.endpoint, bucket: '', region: 'auto',
        prefix: 's16-day25-target', accessKey: '', secretKey: '', username: 'u', password: 'p',
        cronExpr: '0 3 * * *', retentionDays: 7, enabled: false,
      });
      const restored = await target.bundle.backupService.restoreBackup(run.objectKey!, {
        requestId: randomUUID(), owner: { sub: targetOwnerId, tokenVersion: 1 },
      });
      expect(restored.status).toBe('success');
      const [row] = await targetDb.query<{ occurred_at: string; read_at: string }>(
        `SELECT ${canonicalTz('occurred_at')} AS occurred_at, ${canonicalTz('read_at')} AS read_at
           FROM code_attention_events WHERE id = $1`, [questionEventId]
      );
      expect(row).toEqual({ occurred_at: day25, read_at: day26 });
      // 恢复保留目标当前数据代；按同一恢复 sid 与目标当前代签出测试令牌。
      // S21 恢复推进数据代并吊销归档会话；使用恢复后新建会话按目标当前代签出测试令牌。
      const [day25PostRestoreSession] = await targetDb.query<{ id: string }>(
        `INSERT INTO user_sessions (user_id, device_type, device_label, refresh_hash)
         VALUES ($1, 'web', 's16-day25-post', $2) RETURNING id::text AS id`,
        [ownerId, `s16-day25-post-${randomUUID()}`]
      );
      const day25TargetToken = signAccessToken({
        sub: ownerId, role: 'owner', tv: 1, sid: day25PostRestoreSession!.id, ep: await currentTestDataEpoch(targetDb),
      }, S16_JWT_SECRET);
      const res = await target.bundle.app.inject({
        url: '/api/v1/code/attention?limit=10',
        headers: { authorization: `Bearer ${day25TargetToken}` },
      });
      expect(res.statusCode, res.body).toBe(200);
      const data = res.json().data;
      expect(data.pending.map((item: any) => ({
        id: item.id, occurredAt: item.occurredAt, readAt: item.readAt, ignoredAt: item.ignoredAt,
      }))).toEqual([{
        id: questionEventId, occurredAt: '2025-12-25T08:30:00.001Z',
        readAt: '2025-12-26T09:31:00.002Z', ignoredAt: null,
      }]);
      expect(data.counts).toEqual({ unreadCount: 0, pendingCount: 1, ignoredPendingCount: 0 });
      console.log(
        `[S16][DAY25] case=day25 source=${JSON.stringify(source.dateStyleShown)}/${JSON.stringify(source.timeZoneShown)} ` +
        `target=${JSON.stringify(target.dateStyleShown)}/${JSON.stringify(target.timeZoneShown)} ` +
        `dbOccurredAt=${row!.occurred_at} dbReadAt=${row!.read_at} httpStatus=${res.statusCode} ` +
        `httpOccurredAt=${data.pending[0]?.occurredAt} httpReadAt=${data.pending[0]?.readAt}`
      );
    } finally {
      await target.close();
      await source.close();
      await storage.close();
    }
  }, 180_000);
});

it('S19 逻辑备份排除数据代/权限控制记录，恢复保留当前控制记录且忽略旧代注入', async () => {
  const storage = await startMemoryWebDav();
  const jwtSecret = randomUUID();
  const bundle = await createApp({
    databaseUrl: 'pglite://memory', logger: false, masterKey: testMasterKey,
    jwtSecret, backupKey: testBackupKey, enableBackupScheduler: false,
  });
  try {
    const setup = await bundle.app.inject({ method: 'POST', url: '/api/v1/auth/setup-owner',
      payload: { username: 's19_logical_owner', displayName: 'S19', password: `Test-${randomUUID()}` } });
    expect(setup.statusCode).toBe(201);
    const token = setup.json().data.accessToken as string;
    const ownerId = setup.json().data.user.id as string;
    const auth = { authorization: `Bearer ${token}` };
    const [node] = await bundle.dbContext.query<{ id: string }>(
      "INSERT INTO worker_nodes (node_key, hostname, platform) VALUES ('s19-node','local','win32') RETURNING id");
    const [project] = await bundle.dbContext.query<{ id: string }>(
      "INSERT INTO authorized_projects (worker_node_id, name, abs_path) VALUES ($1,'s19','C:/s19') RETURNING id", [node.id]);
    const [session] = await bundle.dbContext.query<{ id: string }>(
      "INSERT INTO code_sessions (project_id, agent_id, title) VALUES ($1,'codex','S19') RETURNING id", [project.id]);
    const [event] = await bundle.dbContext.query<{ id: string }>(
      `INSERT INTO code_attention_events (owner_user_id, code_session_id, kind, source_key, occurred_at)
       VALUES ($1, $2, 'failed', 's19:logical', NOW() - INTERVAL '1 minute') RETURNING id`, [ownerId, session.id]);
    const [initialEpoch] = await bundle.dbContext.query<{ data_epoch: string }>(
      'SELECT data_epoch::text AS data_epoch FROM backup_restore_data_epoch WHERE singleton'
    );
    const epochOne = initialEpoch!.data_epoch;
    const epochTwo = randomUUID();
    await bundle.dbContext.query(
      'UPDATE backup_restore_data_epoch SET generation = 3, updated_at = NOW() WHERE singleton');
    await bundle.dbContext.query(
      'UPDATE code_attention_permission_state SET generation = 4, updated_at = NOW() WHERE singleton');
    await bundle.backupService.saveConfig({ targetType: 'webdav', endpoint: storage.endpoint, bucket: '',
      region: 'auto', prefix: 's19-logical', accessKey: '', secretKey: '', username: 'u', password: 'p',
      cronExpr: '0 3 * * *', retentionDays: 7, enabled: false });
    const backupRun = await bundle.backupService.runBackup('manual');
    expect(backupRun.status).toBe('success');
    const objectKey = backupRun.objectKey!;
    const uploaded = storage.objects.get([...storage.objects.keys()][0]!)!;
    const snapshot = JSON.parse(gunzipSync(decryptBuffer(uploaded.subarray(8), testBackupKey)).toString('utf8'));
    expect(snapshot.tables).not.toHaveProperty('backup_restore_data_epoch');
    expect(snapshot.tables).not.toHaveProperty('code_attention_permission_state');
    expect(snapshot.tables.code_attention_events[0]).toHaveProperty('data_epoch');
    expect(snapshot.tables.code_attention_events[0]).toHaveProperty('born_revision');
    expect(snapshot.tables.code_attention_events[0]).toHaveProperty('eligibility_from_revision');
    expect(snapshot.tables.code_attention_events[0]).toHaveProperty('eligibility_changed_revision');

    // 备份后先标读，再把当前控制记录推进到另一代；恢复旧备份不得回退当前控制记录。
    expect((await bundle.app.inject({ method: 'PATCH', url: `/api/v1/code/attention/events/${event!.id}/read`,
      headers: auth })).statusCode).toBe(200);
    await bundle.dbContext.query(
      "UPDATE backup_restore_data_epoch SET data_epoch = $1::uuid, generation = 5, updated_at = NOW() WHERE singleton", [epochTwo]);
    await bundle.dbContext.query(
      'UPDATE code_attention_permission_state SET generation = 6, updated_at = NOW() WHERE singleton');
    const restored = await bundle.backupService.restoreBackup(objectKey);
    expect(restored.status).toBe('success');
    const [controlAfter] = await bundle.dbContext.query<{ data_epoch: string; generation: string }>(
      'SELECT data_epoch::text AS data_epoch, generation::text AS generation FROM backup_restore_data_epoch WHERE singleton');
    // S21：恢复进入维护后先持久推进下一数据代再替换/回滚；旧控制记录值不被归档回退。
    expect(controlAfter!.generation).toBe('6');
    expect(controlAfter!.data_epoch).not.toBe(epochTwo);
    expect(controlAfter!.data_epoch).toMatch(/^[0-9a-f-]{36}$/);
    const epochThree = controlAfter!.data_epoch;
    const [permAfter] = await bundle.dbContext.query<{ generation: string }>(
      'SELECT generation::text AS generation FROM code_attention_permission_state WHERE singleton');
    expect(permAfter!.generation).toBe('6');
    expect(await bundle.dbContext.query('SELECT read_at FROM code_attention_events WHERE id = $1', [event!.id]))
      .toEqual([{ read_at: null }]);

    // 即使归档被夹带控制记录旧值，恢复也只忽略，不把旧数据代或旧权限代写回当前控制记录。
    const tampered = JSON.parse(JSON.stringify(snapshot));
    tampered.tables.backup_restore_data_epoch = [{
      singleton: true, data_epoch: epochOne, generation: 1, updated_at: new Date().toISOString(),
    }];
    tampered.tables.code_attention_permission_state = [{
      singleton: true, generation: 1, updated_at: new Date().toISOString(),
    }];
    const tamperedBlob = Buffer.concat([
      Buffer.from('NBOTBK01', 'ascii'),
      encryptBuffer(gzipSync(Buffer.from(JSON.stringify(tampered), 'utf8')), testBackupKey),
    ]);
    const tamperedKey = `s19-tampered-${randomUUID()}.nbotbk.enc`;
    const tamperedObjectKey = objectKey.replace(/[^/]+$/, tamperedKey);
    const originalStorageKey = [...storage.objects.keys()][0]!;
    storage.objects.set(originalStorageKey.replace(/[^/]+$/, tamperedKey), tamperedBlob);
    const restoredTampered = await bundle.backupService.restoreBackup(tamperedObjectKey);
    expect(restoredTampered.status).toBe('success');
    const [controlAfterTampered] = await bundle.dbContext.query<{ data_epoch: string; generation: string }>(
      'SELECT data_epoch::text AS data_epoch, generation::text AS generation FROM backup_restore_data_epoch WHERE singleton');
    expect(controlAfterTampered!.generation).toBe('7');
    expect(controlAfterTampered!.data_epoch).not.toBe(epochThree);
    expect(controlAfterTampered!.data_epoch).not.toBe(epochTwo);
    const [permAfterTampered] = await bundle.dbContext.query<{ generation: string }>(
      'SELECT generation::text AS generation FROM code_attention_permission_state WHERE singleton');
    expect(permAfterTampered!.generation).toBe('6');
  } finally {
    await bundle.close();
    await storage.close();
  }
}, 120_000);

it('S20 逻辑备份排除临时访问/批次/K分块数据，恢复清空派生表并忽略旧归档夹带', async () => {
  const storage = await startMemoryWebDav();
  const jwtSecret = randomUUID();
  const bundle = await createApp({
    databaseUrl: 'pglite://memory', logger: false, masterKey: testMasterKey,
    jwtSecret, backupKey: testBackupKey, enableBackupScheduler: false,
  });
  try {
    const setup = await bundle.app.inject({ method: 'POST', url: '/api/v1/auth/setup-owner',
      payload: { username: 's20_backup_owner', displayName: 'S20', password: `Test-${randomUUID()}` } });
    expect(setup.statusCode).toBe(201);
    const ownerId = setup.json().data.user.id as string;
    const [node] = await bundle.dbContext.query<{ id: string }>(
      "INSERT INTO worker_nodes (node_key, hostname, platform) VALUES ('s20-node','local','win32') RETURNING id");
    const [project] = await bundle.dbContext.query<{ id: string }>(
      "INSERT INTO authorized_projects (worker_node_id, name, abs_path) VALUES ($1,'s20','C:/s20') RETURNING id", [node.id]);
    const [session] = await bundle.dbContext.query<{ id: string }>(
      "INSERT INTO code_sessions (project_id, agent_id, title) VALUES ($1,'codex','S20') RETURNING id", [project.id]);
    const visitId = randomUUID();
    const entryId = randomUUID();
    const eventId = randomUUID();
    await bundle.dbContext.query(
      `INSERT INTO code_attention_visits
        (visit_id, owner_user_id, sid, permission_generation, data_epoch, entry_id, entry_seq, session_id,
         lower_revision, upper_revision, queue_state, intake_expires_at, execution_expires_at,
         candidate_digest, candidate_count, candidate_chunk_count,
         queue_lease_instance_id, queue_lease_token, queue_lease_channel, queue_lease_expires_at,
         queue_claim_seq, queue_last_instance_id, queue_last_claimed_at)
       SELECT $1, $2, 'sid', 1, b.data_epoch, $3, 1, $4, 0, 0, 'sealed', NOW() + INTERVAL '1 minute',
         NOW() + INTERVAL '10 minutes', $5, 1, 1,
         's20-lease-instance', gen_random_uuid(), 1, NOW() + INTERVAL '1 minute',
         7, 's20-last-instance', NOW() FROM backup_restore_data_epoch b WHERE singleton`,
      [visitId, ownerId, entryId, session.id, 'a'.repeat(64)]
    );
    await bundle.dbContext.query(
      `INSERT INTO code_attention_visit_k_chunks (visit_id, chunk_no, page_proof, digest, row_count, ordinal_start)
       VALUES ($1, 1, 's20-page-proof-marker', $2, 1, 1)`, [visitId, 'b'.repeat(64)]
    );
    await bundle.dbContext.query(
      `INSERT INTO code_attention_visit_k_items (visit_id, chunk_no, kind, source_id, source_event_id, ordinal)
       VALUES ($1, 1, 'approval', $2, $3, 1)`, [visitId, randomUUID(), eventId]
    );
    await bundle.dbContext.query(
      `INSERT INTO code_attention_visit_history_refs
        (visit_id, kind, source_event_id, sort_at, sort_tie_id, session_id, permission_generation, reference_revision)
       VALUES ($1, 'approval', $2, NOW(), $2, $3, 1, 0)`, [visitId, eventId, session.id]
    );
    await bundle.dbContext.query(
      `INSERT INTO code_attention_visit_candidates
        (visit_id, ordinal, kind, source_event_id, batch_no, eligibility_outcome)
       VALUES ($1, 1, 'approval', $2, 1, 'eligible')`, [visitId, eventId]
    );
    await bundle.dbContext.query(
      `INSERT INTO code_attention_visit_batches (visit_id, batch_no, state)
       VALUES ($1, 1, 'committed')`, [visitId]
    );
    await bundle.backupService.saveConfig({ targetType: 'webdav', endpoint: storage.endpoint, bucket: '',
      region: 'auto', prefix: 's20-logical', accessKey: '', secretKey: '', username: 'u', password: 'p',
      cronExpr: '0 3 * * *', retentionDays: 7, enabled: false });
    const backupRun = await bundle.backupService.runBackup('manual');
    expect(backupRun.status).toBe('success');
    const uploaded = storage.objects.get([...storage.objects.keys()][0]!)!;
    const snapshot = JSON.parse(gunzipSync(decryptBuffer(uploaded.subarray(8), testBackupKey)).toString('utf8'));
    const visitTables = Object.keys(snapshot.tables).filter((table) => table.startsWith('code_attention_visit'));
    expect(visitTables).toEqual([]);
    // 归档夹带旧应用可能写入的访问派生行：恢复忽略并清空当前临时表，不进入权威数据。
    const tampered = JSON.parse(JSON.stringify(snapshot));
    tampered.tables.code_attention_visits = [{
      visit_id: visitId, owner_user_id: ownerId, sid: 'sid', permission_generation: 1,
      data_epoch: randomUUID(), entry_id: entryId, entry_seq: 1, session_id: session.id,
      lower_revision: 0, upper_revision: 0, queue_state: 'sealed',
      intake_expires_at: new Date().toISOString(), execution_expires_at: new Date().toISOString(),
      candidate_digest: 'a'.repeat(64), candidate_count: 1, candidate_chunk_count: 1,
    }];
    const tamperedBlob = Buffer.concat([
      Buffer.from('NBOTBK01', 'ascii'),
      encryptBuffer(gzipSync(Buffer.from(JSON.stringify(tampered), 'utf8')), testBackupKey),
    ]);
    const tamperedObjectKey = backupRun.objectKey!.replace(/[^/]+$/, `s20-tampered-${randomUUID()}.nbotbk.enc`);
    storage.objects.set([...storage.objects.keys()][0]!.replace(/[^/]+$/, tamperedObjectKey.split('/').pop()!), tamperedBlob);
    const restored = await bundle.backupService.restoreBackup(tamperedObjectKey);
    expect(restored.status).toBe('success');
    for (const table of ['code_attention_visits', 'code_attention_visit_k_chunks',
      'code_attention_visit_k_items', 'code_attention_visit_history_refs',
      'code_attention_visit_candidates', 'code_attention_visit_batches']) {
      const [row] = await bundle.dbContext.query<{ count: number }>(
        `SELECT COUNT(*)::int AS count FROM ${table}`);
      expect(row!.count, table).toBe(0);
    }
  } finally {
    await bundle.close();
    await storage.close();
  }
}, 120_000);

it('S21 逻辑备份排除旧端检查点与控制记录，恢复先推进数据代再清空检查点并忽略旧归档夹带', async () => {
  const storage = await startMemoryWebDav();
  const jwtSecret = randomUUID();
  const bundle = await createApp({
    databaseUrl: 'pglite://memory', logger: false, masterKey: testMasterKey,
    jwtSecret, backupKey: testBackupKey, enableBackupScheduler: false,
  });
  try {
    const setup = await bundle.app.inject({ method: 'POST', url: '/api/v1/auth/setup-owner',
      payload: { username: 's21_backup_owner', displayName: 'S21', password: `Test-${randomUUID()}` } });
    expect(setup.statusCode).toBe(201);
    const ownerId = setup.json().data.user.id as string;
    const [node] = await bundle.dbContext.query<{ id: string }>(
      "INSERT INTO worker_nodes (node_key, hostname, platform) VALUES ('s21-node','local','win32') RETURNING id");
    const [project] = await bundle.dbContext.query<{ id: string }>(
      "INSERT INTO authorized_projects (worker_node_id, name, abs_path) VALUES ($1,'s21','C:/s21') RETURNING id", [node.id]);
    const [session] = await bundle.dbContext.query<{ id: string }>(
      "INSERT INTO code_sessions (project_id, agent_id, title) VALUES ($1,'codex','S21') RETURNING id", [project.id]);
    const [event] = await bundle.dbContext.query<{ id: string }>(
      `INSERT INTO code_attention_events (owner_user_id, code_session_id, kind, source_key, occurred_at)
       VALUES ($1, $2, 'failed', 's21:backup', NOW() - INTERVAL '1 minute') RETURNING id`, [ownerId, session.id]);
    const [beforeEpoch] = await bundle.dbContext.query<{ data_epoch: string; generation: string }>(
      'SELECT data_epoch::text AS data_epoch, generation::text AS generation FROM backup_restore_data_epoch WHERE singleton'
    );
    const snapshotMarker = {
      v: 1, revision: '3', quiet: false,
      counts: { unreadCount: 0, pendingCount: 0, ignoredPendingCount: 0 },
      pending: [], recent: [], ignored: [],
      dataEpoch: beforeEpoch!.data_epoch, permissionGeneration: '1000001',
      capturedAt: new Date().toISOString(),
      truncated: { pending: false, ignored: false, recent: false, recentItems: false },
    };
    await bundle.dbContext.query(
      `INSERT INTO code_attention_legacy_checkpoints
         (owner_user_id, data_epoch, legacy_mode, revision, published_at, valid_until, snapshot, snapshot_digest)
       VALUES ($1, $2::uuid, TRUE, 3, NOW(), NOW() + INTERVAL '1500 milliseconds', $3::jsonb, $4)`,
      [ownerId, beforeEpoch!.data_epoch, JSON.stringify(snapshotMarker), 'c'.repeat(64)]
    );
    await bundle.backupService.saveConfig({ targetType: 'webdav', endpoint: storage.endpoint, bucket: '',
      region: 'auto', prefix: 's21-logical', accessKey: '', secretKey: '', username: 'u', password: 'p',
      cronExpr: '0 3 * * *', retentionDays: 7, enabled: false });
    const backupRun = await bundle.backupService.runBackup('manual');
    expect(backupRun.status).toBe('success');
    const uploaded = storage.objects.get([...storage.objects.keys()][0]!)!;
    const snapshot = JSON.parse(gunzipSync(decryptBuffer(uploaded.subarray(8), testBackupKey)).toString('utf8'));
    expect(snapshot.tables).not.toHaveProperty('code_attention_legacy_checkpoints');
    expect(snapshot.tables).not.toHaveProperty('backup_restore_data_epoch');
    expect(snapshot.tables).not.toHaveProperty('code_attention_permission_state');
    expect(snapshot.tables).not.toHaveProperty('code_attention_visits');
    expect(snapshot.tables.code_attention_events).toHaveLength(1);

    // 归档夹带旧应用可能写出的检查点/控制行：忽略并清空当前检查点，数据代从当前值单调推进。
    const tampered = JSON.parse(JSON.stringify(snapshot));
    tampered.tables.code_attention_legacy_checkpoints = [{
      owner_user_id: ownerId, data_epoch: beforeEpoch!.data_epoch, legacy_mode: true, revision: 9,
      published_at: new Date().toISOString(), valid_until: new Date(Date.now() + 1500).toISOString(),
      snapshot: snapshotMarker, snapshot_digest: 'c'.repeat(64), updated_at: new Date().toISOString(),
    }];
    tampered.tables.backup_restore_data_epoch = [{
      singleton: true, data_epoch: randomUUID(), generation: 1, updated_at: new Date().toISOString(),
    }];
    const tamperedBlob = Buffer.concat([
      Buffer.from('NBOTBK01', 'ascii'),
      encryptBuffer(gzipSync(Buffer.from(JSON.stringify(tampered), 'utf8')), testBackupKey),
    ]);
    const tamperedObjectKey = backupRun.objectKey!.replace(/[^/]+$/, `s21-tampered-${randomUUID()}.nbotbk.enc`);
    storage.objects.set([...storage.objects.keys()][0]!.replace(/[^/]+$/, tamperedObjectKey.split('/').pop()!), tamperedBlob);
    const restored = await bundle.backupService.restoreBackup(tamperedObjectKey);
    expect(restored.status).toBe('success');
    const [afterEpoch] = await bundle.dbContext.query<{ data_epoch: string; generation: string }>(
      'SELECT data_epoch::text AS data_epoch, generation::text AS generation FROM backup_restore_data_epoch WHERE singleton'
    );
    expect(Number(afterEpoch!.generation)).toBe(Number(beforeEpoch!.generation) + 1);
    expect(afterEpoch!.data_epoch).not.toBe(beforeEpoch!.data_epoch);
    const [checkpoints] = await bundle.dbContext.query<{ count: number }>(
      'SELECT COUNT(*)::int AS count FROM code_attention_legacy_checkpoints'
    );
    expect(checkpoints!.count).toBe(0);
    expect(await bundle.dbContext.query('SELECT id FROM code_attention_events WHERE id = $1', [event!.id]))
      .toHaveLength(1);
  } finally {
    await bundle.close();
    await storage.close();
  }
}, 120_000);

it.runIf(Boolean(process.env.NBOT_DISPATCH_TEST_POSTGRES_URL))(
  'S19 原生归档排除数据代/权限控制表且恢复保留当前控制记录', async () => {
    const storage = await startMemoryWebDav();
    const databaseUrl = await dispatchDatabaseUrl();
    const jwtSecret = randomUUID();
    const bundle = await createApp({
      databaseUrl, logger: false, masterKey: testMasterKey,
      jwtSecret, backupKey: testBackupKey, enableBackupScheduler: false,
    });
    try {
      const setup = await bundle.app.inject({ method: 'POST', url: '/api/v1/auth/setup-owner',
        payload: { username: 's19_native_owner', displayName: 'S19N', password: `Test-${randomUUID()}` } });
      expect(setup.statusCode).toBe(201);
      const ownerId = setup.json().data.user.id as string;
      const [node] = await bundle.dbContext.query<{ id: string }>(
        "INSERT INTO worker_nodes (node_key, hostname, platform) VALUES ('s19n-node','local','win32') RETURNING id");
      const [project] = await bundle.dbContext.query<{ id: string }>(
        "INSERT INTO authorized_projects (worker_node_id, name, abs_path) VALUES ($1,'s19n','C:/s19n') RETURNING id", [node.id]);
      const [session] = await bundle.dbContext.query<{ id: string }>(
        "INSERT INTO code_sessions (project_id, agent_id, title) VALUES ($1,'codex','S19N') RETURNING id", [project.id]);
      const [event] = await bundle.dbContext.query<{ id: string }>(
        `INSERT INTO code_attention_events (owner_user_id, code_session_id, kind, source_key, occurred_at)
         VALUES ($1, $2, 'failed', 's19:native', NOW() - INTERVAL '1 minute') RETURNING id`, [ownerId, session.id]);
      const epochOne = randomUUID();
      const epochTwo = randomUUID();
      await bundle.dbContext.query(
        "UPDATE backup_restore_data_epoch SET data_epoch = $1::uuid, generation = 3, updated_at = NOW() WHERE singleton", [epochOne]);
      await bundle.dbContext.query(
        'UPDATE code_attention_permission_state SET generation = 4, updated_at = NOW() WHERE singleton');
      await bundle.backupService.saveConfig({ targetType: 'webdav', endpoint: storage.endpoint, bucket: '',
        region: 'auto', prefix: 's19-native', accessKey: '', secretKey: '', username: 'u', password: 'p',
        cronExpr: '0 3 * * *', retentionDays: 7, enabled: false });
      const run = await bundle.backupService.runBackup('manual');
      expect(run.status).toBe('success');
      const uploaded = storage.objects.get([...storage.objects.keys()][0]!)!;
      const envelope = JSON.parse(gunzipSync(decryptBuffer(uploaded.subarray(8), testBackupKey)).toString('utf8'));
      expect(envelope.format).toBe('pg_custom');
      const pgArchiveText = Buffer.from(envelope.pgDumpBase64 as string, 'base64').toString('latin1');
      expect(pgArchiveText).toContain('code_attention_events');
      expect(pgArchiveText).not.toContain('backup_restore_data_epoch');
      expect(pgArchiveText).not.toContain('code_attention_permission_state');
      await bundle.dbContext.query(
        "UPDATE backup_restore_data_epoch SET data_epoch = $1::uuid, generation = 5, updated_at = NOW() WHERE singleton", [epochTwo]);
      await bundle.dbContext.query(
        'UPDATE code_attention_permission_state SET generation = 6, updated_at = NOW() WHERE singleton');
      const restored = await bundle.backupService.restoreBackup(run.objectKey!);
      expect(restored.status).toBe('success');
      const [controlAfter] = await bundle.dbContext.query<{ data_epoch: string; generation: string }>(
        'SELECT data_epoch::text AS data_epoch, generation::text AS generation FROM backup_restore_data_epoch WHERE singleton');
      // S21：逻辑/原生恢复都在维护切换前推进下一数据代，旧控制记录不被归档回退。
      expect(controlAfter!.generation).toBe('6');
      expect(controlAfter!.data_epoch).not.toBe(epochTwo);
      const [permAfter] = await bundle.dbContext.query<{ generation: string }>(
        'SELECT generation::text AS generation FROM code_attention_permission_state WHERE singleton');
      expect(permAfter!.generation).toBe('6');
      expect(await bundle.dbContext.query('SELECT id FROM code_attention_events WHERE id = $1', [event!.id]))
        .toHaveLength(1);
    } finally {
      await bundle.close();
      await storage.close();
    }
  }, 180_000);