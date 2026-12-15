import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { redactSensitiveText } from '@nbot/shared';
import { createApp } from '../src/app.js';
import { decryptBuffer, sha256Hex } from '../src/lib/crypto.js';
import { matchesFiveFieldCron } from '../src/services/backupService.js';
import { dispatchDatabaseUrl } from './dispatchDatabase.js';
import { makeChatPdf, pdfUpload } from './chatPdfFixture.js';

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
});
