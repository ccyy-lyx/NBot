import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { redactSensitiveText } from '@nbot/shared';
import { createApp } from '../src/app.js';
import { createDbContext, type DbContext } from '../src/db/index.js';
import { decryptBuffer, encryptBuffer, sha256Hex } from '../src/lib/crypto.js';
import { BackupService } from '../src/services/backupService.js';
import { matchesFiveFieldCron } from '../src/services/backupService.js';
import { RESTORE_UNCOMMITTED_DETAIL } from '../src/services/backupRestoreMaintenance.js';
import { dispatchDatabaseUrl } from './dispatchDatabase.js';
import { makeChatPdf, pdfUpload } from './chatPdfFixture.js';

const testMasterKey = 'nbot-s12-master-key-32bytes-safe!';
const testBackupKey = 'nbot-s12-backup-enc-key-32bytes!!';
const migrationsDir = fileURLToPath(new URL('../drizzle/', import.meta.url));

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
  return { rows, columns, constraints };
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
        const preflight = await bundle.app.inject({
          method: 'OPTIONS',
          url: '/api/v1/auth/login',
          headers: {
            origin: allowedOrigin,
            'access-control-request-method': 'POST',
            'access-control-request-headers': 'content-type,authorization',
          },
        });
        expect(preflight.headers['access-control-allow-origin']).toBe(
          allowedOrigin
        );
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
      const ownerToken: string = ownerRes.json().data.accessToken;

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
      const partnerToken: string = partnerRes.json().data.accessToken;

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
      const setup = await bundle.app.inject({ method: 'POST', url: '/api/v1/auth/setup-owner',
        payload: { username: 'b4_owner', displayName: 'B4', password: `Test-${randomUUID()}` } });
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
      const [readEvent] = await bundle.dbContext.query<{ id: string }>(`INSERT INTO code_attention_events
        (owner_user_id, code_session_id, kind, source_key, occurred_at)
        VALUES ($1, $2, 'failed', 'run:seq:1', NOW()) RETURNING id`, [ownerId, session.id]);
      const [ignoredEvent] = await bundle.dbContext.query<{ id: string }>(`INSERT INTO code_attention_events
        (owner_user_id, code_session_id, kind, source_key, occurred_at)
        VALUES ($1, $2, 'disconnected', 'run:seq:2', NOW()) RETURNING id`, [ownerId, session.id]);
      expect((await bundle.app.inject({ method: 'PATCH', url: '/api/v1/code/attention/preferences', headers: auth,
        payload: { quiet: true } })).statusCode).toBe(200);
      expect((await bundle.app.inject({ method: 'PATCH', url: '/api/v1/code/attention/events', headers: auth,
        payload: { action: 'read', ids: [readEvent.id] } })).statusCode).toBe(200);
      expect((await bundle.app.inject({ method: 'PATCH', url: '/api/v1/code/attention/events', headers: auth,
        payload: { action: 'ignore', ids: [ignoredEvent.id] } })).statusCode).toBe(200);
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
      const restored = await bundle.backupService.restoreBackup(run.objectKey!);
      expect(restored.status).toBe('success');
      const attentionAfter = (await bundle.app.inject({ url: '/api/v1/code/attention', headers: auth })).json().data;
      expect(BigInt(attentionAfter.revision)).toBeGreaterThan(BigInt(attentionBefore.revision));
      expect({ ...attentionAfter, revision: attentionBefore.revision }).toEqual(attentionBefore);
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
      expect(BigInt(stateAfter.revision)).toBe(BigInt(stateBefore.revision) + 1n);
      expect(await bundle.dbContext.query(`SELECT source_revision::text AS source_revision, generation::text AS generation,
          dirty, recent_unread_count::text AS recent_unread_count
        FROM code_attention_group_cache_meta WHERE owner_user_id = $1`, [ownerId])).toEqual([{
        source_revision: String(stateAfter.revision), generation: '8', dirty: false, recent_unread_count: '0',
      }]);
      expect(await bundle.dbContext.query(`SELECT anchor_id::text AS anchor_id, kind, source_count::text AS source_count,
          unread_count::text AS unread_count, generation::text AS generation
        FROM code_attention_recent_groups WHERE owner_user_id = $1`, [ownerId])).toEqual([{
        anchor_id: readEvent.id, kind: 'failed', source_count: '1', unread_count: '0', generation: '8',
      }]);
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
      const setup = await bundle.app.inject({ method: 'POST', url: '/api/v1/auth/setup-owner',
        payload: { username: 'legacy_owner', displayName: 'Legacy', password: `Test-${randomUUID()}` } });
      expect(setup.statusCode).toBe(201);
      const ownerId = setup.json().data.user.id as string;
      const token = setup.json().data.accessToken as string;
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

      // 通过 HTTP 再确认接口可见的收件箱与元数据一致。
      expect((await bundle.app.inject({ url: '/api/v1/code/attention',
        headers: { authorization: `Bearer ${token}` } })).statusCode).toBe(200);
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

        // 同一数据库升级到 0054 并写入“现库新数据”和一份临时草稿（允许同批应用后续合法迁移）。
        expect((await db.runMigrations()).slice(-5)).toEqual([
          '0050_chat_pdf_drafts.sql', '0051_code_attention.sql', '0052_code_context_cache.sql',
          '0053_backup_restore_request_identity.sql', '0054_code_attention_groups.sql',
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
          'code_session_context_cache'];
        expect(await db.query(`SELECT tablename FROM pg_tables WHERE schemaname = 'public'
          AND tablename = ANY($1::text[]) ORDER BY tablename`, [newTables])).toHaveLength(7);
        expect(await db.query(`SELECT indexname FROM pg_indexes WHERE schemaname = 'public'
          AND indexname = ANY($1::text[]) ORDER BY indexname`,
        [['idx_chat_pdf_expiry', 'idx_chat_pdf_scope', 'uq_chat_pdf_bound', 'idx_attention_active',
          'idx_attention_active_session', 'idx_attention_session', 'idx_attention_recent_source',
          'idx_attention_pending_owner', 'idx_attention_ignored_owner',
          'idx_attention_groups_recent', 'idx_attention_groups_session_recent', 'idx_attention_groups_search',
          'idx_context_worker']])).toHaveLength(13);
        expect(await db.query(`SELECT count(*)::int AS count FROM pg_constraint
          WHERE conrelid = 'public.chat_pdf_drafts'::regclass AND contype = 'f'
            AND pg_get_constraintdef(oid) LIKE '%REFERENCES chat_messages%'`)).toEqual([{ count: 1 }]);
        expect(await db.query(`SELECT count(*)::int AS count FROM code_attention_meta`)).toEqual([{ count: 1 }]);
        const migrations = await db.query<{ filename: string }>(
          'SELECT filename FROM _nbot_migrations ORDER BY filename');
        expect(migrations.slice(-5).map((row) => row.filename)).toEqual([
          '0050_chat_pdf_drafts.sql', '0051_code_attention.sql', '0052_code_context_cache.sql',
          '0053_backup_restore_request_identity.sql', '0054_code_attention_groups.sql',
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
      try {
        await sourceDb.runMigrations();
        await targetDb.runMigrations();
        const source = await seedPostgresBase(sourceDb, 's13-source', ownerId);
        const target = await seedPostgresBase(targetDb, 's13-target', ownerId);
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

        const requestId = randomUUID();
        const service = createBackupService(targetDb, targetUrl);
        const restored = await restoreArchiveViaService(service, oldAppArchive, {
          requestId, owner: { sub: ownerId, tokenVersion: 1 },
        });
        expect(restored.status).toBe('success');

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
        expect(await targetDb.query(`SELECT source_revision::text AS source_revision, generation::text AS generation,
            dirty, recent_unread_count::text AS recent_unread_count
          FROM code_attention_group_cache_meta WHERE owner_user_id = $1`, [ownerId])).toEqual([{
          source_revision: '8', generation: '6', dirty: false, recent_unread_count: '1',
        }]);
        const expectedAnchor = eUnread;
        expect(await targetDb.query(`SELECT anchor_id::text AS anchor_id, code_session_id::text AS code_session_id,
            kind, source_count::text AS source_count, unread_count::text AS unread_count, generation::text AS generation
          FROM code_attention_recent_groups WHERE owner_user_id = $1`, [ownerId])).toEqual([{
          anchor_id: expectedAnchor, code_session_id: source.sessionId, kind: 'failed',
          source_count: '2', unread_count: '1', generation: '6',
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
});
