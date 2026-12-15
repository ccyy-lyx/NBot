import { randomUUID } from 'node:crypto';
import { copyFile, mkdtemp, readdir, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { createDbContext } from '../src/db/index.js';
import { ChatPdfDraftService } from '../src/services/chatPdfDrafts.js';
import { readChatPdf } from '../src/services/chatPdfReader.js';
import { dispatchDatabaseUrl } from './dispatchDatabase.js';
import { makeChatPdf, pdfUpload } from './chatPdfFixture.js';

const migrationName = '0050_chat_pdf_drafts.sql';
const migrationDir = fileURLToPath(new URL('../drizzle/', import.meta.url));

/** 构造带 FlateDecode 流的最小合法 PDF，用于小压缩高展开资源上界回归。 */
function makeFlatePdf(streams: Buffer[]): Buffer {
  const objects: Buffer[] = [
    Buffer.from('<< /Type /Catalog /Pages 2 0 R >>'),
    Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>'),
    Buffer.from('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents 4 0 R >>'),
  ];
  for (const stream of streams) {
    const compressed = deflateSync(stream);
    objects.push(Buffer.concat([
      Buffer.from(`<< /Length ${compressed.length} /Filter /FlateDecode >>\nstream\n`),
      compressed,
      Buffer.from('\nendstream'),
    ]));
  }
  let pdf = Buffer.from('%PDF-1.7\n', 'ascii');
  const offsets: number[] = [];
  for (const [index, object] of objects.entries()) {
    offsets.push(pdf.length);
    pdf = Buffer.concat([pdf, Buffer.from(`${index + 1} 0 obj\n`, 'ascii'), object, Buffer.from('\nendobj\n', 'ascii')]);
  }
  const startxref = pdf.length;
  const xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
    + offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')
    + `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${startxref}\n%%EOF\n`;
  return Buffer.concat([pdf, Buffer.from(xref, 'ascii')]);
}

describe('0050 PDF 草稿迁移', () => {
  // 空库和 0049 增量路径都落到同一结构，旧消息保持可读。
  it.each(['空库', '0049'])('%s', async (start) => {
    const db = await createDbContext({ databaseUrl: await dispatchDatabaseUrl() });
    const previous = start === '0049' ? await mkdtemp(path.join(os.tmpdir(), 'pdf-migration-')) : null;
    try {
      if (previous) {
        const files = (await readdir(migrationDir)).filter((name) => /^00[0-4]\d_.*\.sql$/.test(name));
        await Promise.all(files.map((name) => copyFile(path.join(migrationDir, name), path.join(previous, name))));
        await db.runMigrations(previous);
        const [user] = await db.query(`INSERT INTO users (username, display_name, role, status)
          VALUES ('fixture', '迁移账号', 'owner', 'active') RETURNING id`);
        const [conv] = await db.query(`INSERT INTO conversations (kind, title, created_by)
          VALUES ('dm', '旧会话', $1) RETURNING id`, [user.id]);
        await db.query(`INSERT INTO chat_messages (conversation_id, sender_type, content)
          VALUES ($1, 'user', '旧记录')`, [conv.id]);
      }
      const applied = await db.runMigrations();
      // 完整迁移目录也会应用 0050 之后的增量。此处核验 PDF 草稿迁移及其数据和结构。
      expect(applied).toContain(migrationName);
      if (previous) {
        expect(await db.query(`SELECT content, pdf_send_draft_id FROM chat_messages`))
          .toEqual([{ content: '旧记录', pdf_send_draft_id: null }]);
      }
      expect(await db.runMigrations()).toEqual([]);
      expect(await db.query('SELECT * FROM chat_pdf_drafts')).toEqual([]);
      expect(await db.query(`SELECT indexname FROM pg_indexes WHERE indexname IN
        ('idx_chat_pdf_expiry', 'idx_chat_pdf_scope', 'uq_chat_pdf_bound')`)).toHaveLength(3);
    } finally {
      await db.close();
      if (previous) await rm(previous, { recursive: true, force: true });
    }
  });
});

describe('聊天 PDF 草稿 HTTP 契约', () => {
  let bundle: Awaited<ReturnType<typeof createApp>>;
  let owner: { id: string; token: string };
  let other: { id: string; token: string };
  let cid: string;
  let otherCid: string;
  let dropDb: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    bundle = await createApp({ databaseUrl: await dispatchDatabaseUrl((cleanup) => { dropDb = cleanup; }), logger: false,
      masterKey: randomUUID(), jwtSecret: randomUUID(), enableBackupScheduler: false });
    const password = randomUUID();
    const setup = await bundle.app.inject({ method: 'POST', url: '/api/v1/auth/setup-owner',
      payload: { username: 'owner', displayName: '主人', password } });
    expect(setup.statusCode).toBe(201);
    owner = { id: setup.json().data.user.id, token: setup.json().data.accessToken };
    const invite = await bundle.app.inject({ method: 'POST', url: '/api/v1/family/invites',
      headers: { authorization: `Bearer ${owner.token}` }, payload: { maxUses: 1, expiresHours: 1 } });
    expect(invite.statusCode).toBe(201);
    const join = await bundle.app.inject({ method: 'POST', url: '/api/v1/auth/join-invite',
      payload: { inviteCode: invite.json().data.code, username: 'family', displayName: '家人', password } });
    expect(join.statusCode).toBe(201);
    other = { id: join.json().data.user.id, token: join.json().data.accessToken };
    cid = await createConversation();
    otherCid = await createConversation();
  });

  afterAll(async () => {
    try {
      await bundle?.close();
    } finally {
      await dropDb?.();
    }
  });

  async function createConversation() {
    const [conv] = await bundle.dbContext.query<{ id: string }>(`INSERT INTO conversations (kind, title, created_by)
      VALUES ('group', 'PDF测试群', $1) RETURNING id`, [owner.id]);
    await bundle.dbContext.query(`INSERT INTO conversation_members (conversation_id, member_type, user_id)
      VALUES ($1, 'user', $2), ($1, 'user', $3)`, [conv.id, owner.id, other.id]);
    return conv.id;
  }

  function draft(method: 'GET' | 'DELETE' | 'POST', id: string, options: {
    actor?: typeof owner; conversation?: string; upload?: ReturnType<typeof pdfUpload>;
  } = {}) {
    return bundle.app.inject({ method,
      url: `/api/v1/conversations/${options.conversation ?? cid}/pdf-drafts/${id}`,
      payload: options.upload?.payload,
      headers: { authorization: `Bearer ${(options.actor ?? owner).token}`, ...options.upload?.headers } });
  }

  // M1-C：同群、跨群和未知 ID 均使用同一份固定响应。
  it('保留草稿归属并加密，越权查询/替换不泄露信息', async () => {
    const id = randomUUID();
    const upload = pdfUpload(makeChatPdf(['东门 08:40']), 'C:\\private\\春游通知.pdf');
    const created = await draft('POST', id, { upload });
    expect(created.statusCode).toBe(201);
    expect(created.json().data).toEqual({ draftId: id, displayName: '春游通知.pdf',
      sizeBytes: expect.any(Number), pageCount: 1, status: 'readable', truncated: false,
      expiresAt: expect.any(String), failure: null });
    expect((await draft('GET', id)).json()).toEqual(created.json());
    const reused = await draft('POST', id, { upload });
    expect(reused.statusCode).toBe(200);
    expect(reused.json()).toEqual(created.json());
    const forbidden = await Promise.all([
      draft('GET', id, { actor: other }), draft('GET', id, { conversation: otherCid }),
      draft('GET', randomUUID()), draft('POST', id, { actor: other, upload }),
      draft('DELETE', id, { actor: other }),
    ]);
    for (const response of forbidden) {
      expect(response.statusCode).toBe(403);
      expect(response.json()).toEqual({ ok: false, error: {
        code: 'PDF_ATTACHMENT_FORBIDDEN', message: '你无权在此会话中使用这个附件',
        userMessage: '你无权在此会话中使用这个附件',
      } });
    }
    const [row] = await bundle.dbContext.query<{ text_ciphertext: Uint8Array }>(
      'SELECT text_ciphertext FROM chat_pdf_drafts WHERE id = $1', [id]);
    expect(Buffer.from(row.text_ciphertext).length).toBeGreaterThan(28);
    expect(Buffer.from(row.text_ciphertext).includes(Buffer.from('东门 08:40'))).toBe(false);
  });

  // 上传大文件时采用实际流字节数，PDF 页数在取文字前验证。
  it('放行 5,000,000 字节和 50 页，拒绝上限后一字节与第 51 页', async () => {
    const pdf = makeChatPdf(Array.from({ length: 50 }, (_, i) => i === 0 ? '开头' : ''));
    const exact = Buffer.concat([pdf, Buffer.alloc(5_000_000 - pdf.length, 32)]);
    const ok = await draft('POST', randomUUID(), { upload: pdfUpload(exact) });
    expect(ok.statusCode, ok.body).toBe(201);
    expect(ok.json().data).toMatchObject({ sizeBytes: 5_000_000, pageCount: 50, status: 'readable' });
    const tooLarge = await draft('POST', randomUUID(), { upload: pdfUpload(Buffer.concat([exact, Buffer.from(' ')])) });
    expect(tooLarge.statusCode).toBe(413);
    expect(tooLarge.json().error.code).toBe('PDF_TOO_LARGE');
    const tooMany = await draft('POST', randomUUID(), { upload: pdfUpload(makeChatPdf(Array(51).fill('一'))) });
    expect(tooMany.statusCode).toBe(422);
    expect(tooMany.json().error.code).toBe('PDF_TOO_MANY_PAGES');
  });

  // 真实 Unicode 字体映射覆盖容量恰满、多一字节与边界上的汉字。
  it('按 UTF-8 字节精确截取并保留完整汉字', async () => {
    const exactText = `${'中'.repeat(5333)}A`;
    const fits = await readChatPdf(new Uint8Array(makeChatPdf([exactText, ''])));
    expect(Buffer.byteLength(fits.text)).toBe(16_000);
    expect(fits).toMatchObject({ text: exactText, truncated: false });
    const overflow = await readChatPdf(new Uint8Array(makeChatPdf([`${exactText}B`])));
    expect(overflow).toMatchObject({ text: exactText, truncated: true });
    const split = await readChatPdf(new Uint8Array(makeChatPdf(['中'.repeat(5334)])));
    expect(split).toMatchObject({ text: '中'.repeat(5333), truncated: true });
  });

  it('识别无文本、损坏、加密和额外的 multipart part', async () => {
    const blank = await draft('POST', randomUUID(), { upload: pdfUpload(makeChatPdf([''])) });
    expect(blank.statusCode).toBe(201);
    expect(blank.json().data).toMatchObject({ status: 'no_text', pageCount: 1, failure: null });
    for (const file of [makeChatPdf(['秘密'], { password: 'fixture-key' }), makeChatPdf(['秘密'], { password: '' }), Buffer.from('%PDF-1.7\nbroken')]) {
      const id = randomUUID();
      const response = await draft('POST', id, { upload: pdfUpload(file) });
      const failure = file.toString('latin1').includes('/Encrypt ') ? 'PDF_ENCRYPTED' : 'PDF_INVALID';
      expect(response.statusCode).toBe(422);
      expect(response.json().error.code).toBe(failure);
      expect((await draft('GET', id)).json().data).toMatchObject({ status: 'unread', failure });
    }
    const extra = await draft('POST', randomUUID(), { upload: pdfUpload(makeChatPdf(['一']), 'doc.pdf', true) });
    expect(extra.statusCode).toBe(400);
  });

  // 缩短定时器仍使用真实线程，验证超时/取消返回前工作线程已退出并释放解析名额。
  it('实际停止超时和中断的解析线程', async () => {
    const buffer = new Uint8Array(makeChatPdf(['测试']));
    await expect(readChatPdf(buffer, undefined, 10)).rejects.toMatchObject({ code: 'PDF_TIMEOUT' });
    expect(buffer.byteLength).toBe(0);
    const controller = new AbortController();
    const nextBuffer = new Uint8Array(makeChatPdf(['测试']));
    const cancelled = readChatPdf(nextBuffer, controller.signal);
    controller.abort();
    await expect(cancelled).rejects.toMatchObject({ code: 'PDF_INTERRUPTED' });
    expect(nextBuffer.byteLength).toBe(0);
    await expect(readChatPdf(new Uint8Array(makeChatPdf(['测试'])))).resolves.toMatchObject({ text: '测试' });
  });

  // 真 HTTP 上传连接中断后，已登记草稿变成固定错误且可查询。
  it('请求断开标中断，同 ID 在上传中返回 409，取消不会被回写复活', async () => {
    const address = bundle.app.server.listening ? bundle.app.listeningOrigin : await bundle.app.listen({ host: '127.0.0.1', port: 0 });
    for (const cancel of [false, true]) {
      const id = randomUUID();
      const url = `${address}/api/v1/conversations/${cid}/pdf-drafts/${id}`;
      const connection = http.request(url, { method: 'POST', headers: {
        authorization: `Bearer ${owner.token}`, 'content-type': 'multipart/form-data; boundary=fixture',
      } });
      connection.on('error', () => {});
      connection.on('response', (response) => response.resume());
      connection.write('--fixture\r\nContent-Disposition: form-data; name="file"; filename="sample.pdf"\r\n\r\n%PDF-1.7');
      try {
        await vi.waitFor(async () => expect((await draft('GET', id)).json().data?.status).toBe('uploading'));
        const duplicate = await draft('POST', id, { upload: pdfUpload(makeChatPdf(['一'])) });
        expect(duplicate.statusCode).toBe(409);
        if (cancel) {
          expect((await draft('DELETE', id)).json().data).toEqual({ cancelled: true });
          expect((await draft('DELETE', id)).statusCode).toBe(200);
          expect((await draft('GET', id)).statusCode).toBe(403);
        }
      } finally {
        connection.destroy();
      }
      await vi.waitFor(async () => {
        const [row] = await bundle.dbContext.query(`SELECT state, failure_code FROM chat_pdf_drafts WHERE id = $1`, [id]);
        expect(row).toEqual(cancel ? { state: 'cancelled', failure_code: null }
          : { state: 'unread', failure_code: 'PDF_INTERRUPTED' });
      });
    }
  });

  it('本人已过期读 410，启动清理后变 403，悬空读取标记中断', async () => {
    const ids = [randomUUID(), randomUUID()];
    for (const [index, id] of ids.entries()) {
      await bundle.dbContext.query(`INSERT INTO chat_pdf_drafts
        (id, conversation_id, uploader_user_id, display_name, state, created_at, expires_at)
        VALUES ($1, $2, $3, '测试.pdf', 'reading', NOW() + ($4::int - 20) * INTERVAL '1 minute',
          NOW() + $4::int * INTERVAL '1 minute')`, [id, cid, owner.id, index === 0 ? -1 : 1]);
    }
    expect((await draft('GET', ids[0])).statusCode).toBe(410);
    expect((await draft('GET', ids[0], { actor: other })).statusCode).toBe(403);
    const service = new ChatPdfDraftService(bundle.dbContext);
    try {
      await service.start(() => undefined);
      expect((await draft('GET', ids[0])).statusCode).toBe(403);
      expect((await draft('GET', ids[1])).json().data).toMatchObject({ failure: 'PDF_INTERRUPTED', status: 'unread' });
    } finally {
      await service.close();
    }
  });

  it('解析结果落库前归档时丢弃结果，归档后禁止上传与读取', async () => {
    const conversation = await createConversation();
    const id = randomUUID();
    const reading = draft('POST', id, { conversation, upload: pdfUpload(makeChatPdf(['当轮临时文字'])) });
    const request = reading.then((value) => value);
    await vi.waitFor(async () => expect((await draft('GET', id, { conversation })).json().data?.status).toBe('reading'));
    const archived = await bundle.app.inject({ method: 'DELETE', url: `/api/v1/conversations/${conversation}`,
      headers: { authorization: `Bearer ${owner.token}` } });
    expect(archived.statusCode).toBe(200);
    expect((await request).statusCode).toBe(408);
    expect(await bundle.dbContext.query('SELECT id FROM chat_pdf_drafts WHERE id = $1', [id])).toEqual([]);
    expect((await draft('GET', id, { conversation })).statusCode).toBe(403);
    expect((await draft('POST', randomUUID(), { conversation, upload: pdfUpload(makeChatPdf(['新附件'])) })).statusCode).toBe(403);
  });

  it('停用成员时删除该账号的草稿', async () => {
    const id = randomUUID();
    const created = await draft('POST', id, { actor: other, upload: pdfUpload(makeChatPdf(['家人的附件'])) });
    expect(created.statusCode).toBe(201);
    const disabled = await bundle.app.inject({ method: 'POST', url: `/api/v1/family/members/${other.id}/disable`,
      headers: { authorization: `Bearer ${owner.token}` } });
    expect(disabled.statusCode).toBe(200);
    expect(await bundle.dbContext.query('SELECT id FROM chat_pdf_drafts WHERE id = $1', [id])).toEqual([]);
    expect((await draft('GET', id, { actor: other })).statusCode).toBe(401);
  });

  it('高压缩展开超限安全终止且并发解析正常', async () => {
    const bomb = makeFlatePdf([Buffer.from(' '.repeat(9 * 1024 * 1024))]);
    expect(bomb.length).toBeLessThan(100_000);
    const before = process.memoryUsage().arrayBuffers;
    const bombRead = readChatPdf(new Uint8Array(bomb));
    const normalRead = readChatPdf(new Uint8Array(makeChatPdf(['并发正常'])));
    await expect(bombRead).rejects.toMatchObject({ code: 'PDF_INVALID' });
    await expect(normalRead).resolves.toMatchObject({ text: expect.stringContaining('并发正常') });
    expect(process.memoryUsage().arrayBuffers - before).toBeLessThan(64 * 1024 * 1024);

    // 单流均低于单次上限，但累计展开超过总预算时仍拒绝。
    const cumulative = makeFlatePdf(Array.from({ length: 4 }, () => Buffer.from(' '.repeat(7 * 1024 * 1024))));
    expect(cumulative.length).toBeLessThan(500_000);
    await expect(readChatPdf(new Uint8Array(cumulative))).rejects.toMatchObject({ code: 'PDF_INVALID' });

    const response = await draft('POST', randomUUID(), { upload: pdfUpload(bomb) });
    expect(response.statusCode).toBe(422);
    expect(response.json().error.code).toBe('PDF_INVALID');
  });

  it('超量 multipart 尾部流立即拒绝并终止解析', async () => {
    const address = bundle.app.server.listening ? bundle.app.listeningOrigin : await bundle.app.listen({ host: '127.0.0.1', port: 0 });
    const id = randomUUID();
    const connection = http.request(`${address}/api/v1/conversations/${cid}/pdf-drafts/${id}`, {
      method: 'POST', headers: {
        authorization: `Bearer ${owner.token}`, 'content-type': 'multipart/form-data; boundary=fixture',
      },
    });
    let clientSocket: import('node:net').Socket | undefined;
    connection.on('socket', (socket) => { clientSocket = socket; });
    connection.on('error', () => undefined);
    const responsePromise = new Promise<{ status: number; body: string }>((resolve) => {
      connection.on('response', (response) => {
        let body = '';
        response.setEncoding('utf8');
        response.on('data', (chunk) => { body += chunk; });
        response.on('end', () => resolve({ status: response.statusCode ?? 0, body }));
      });
    });
    const started = performance.now();
    const chunk = Buffer.alloc(64 * 1024, 0x78);
    const pumpTail = async () => {
      for (let sent = 0; sent < 6_200_000 && !connection.destroyed; sent += chunk.byteLength) {
        if (!connection.write(chunk)) {
          await new Promise<void>((resolve) => {
            const done = () => { connection.off('drain', done); connection.off('close', done); resolve(); };
            connection.once('drain', done);
            connection.once('close', done);
          });
        }
      }
    };
    try {
      connection.write(`--fixture\r\nContent-Disposition: form-data; name="file"; filename="sample.pdf"\r\n`
        + 'Content-Type: application/pdf\r\n\r\n');
      connection.write(makeChatPdf(['尾部流测试']));
      connection.write('\r\n--fixture--\r\n');
      void pumpTail();
      const response = await Promise.race([
        responsePromise,
        new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error('tail timeout')), 8000)),
      ]);
      expect(performance.now() - started).toBeLessThan(5000);
      expect(response.status).toBe(400);
      expect(JSON.parse(response.body).error.code).toBe('VALIDATION_ERROR');
    } finally {
      connection.destroy();
      clientSocket?.destroy();
    }
    await vi.waitFor(async () => {
      const [row] = await bundle.dbContext.query(`SELECT state, failure_code FROM chat_pdf_drafts WHERE id = $1`, [id]);
      expect(row).toEqual({ state: 'unread', failure_code: 'PDF_INVALID' });
    }, { timeout: 5000 });
  }, 30_000);

  it('收齐后慢 DB 状态写按单一 10 秒期限返回 504，名额占用到真实退出且解除后不复活', async () => {
    const originalQuery = bundle.dbContext.query;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let hits = 0;
    let bothHit: () => void = () => undefined;
    const hitPromise = new Promise<void>((resolve) => { bothHit = resolve; });
    (bundle.dbContext as { query: typeof bundle.dbContext.query }).query = async function (sql, params) {
      if (typeof sql === 'string' && sql.includes("SET state = 'reading'")) {
        hits += 1;
        if (hits === 2) bothHit();
        await gate;
      }
      return originalQuery.call(bundle.dbContext, sql, params);
    } as typeof bundle.dbContext.query;
    const ids = [randomUUID(), randomUUID()];
    const thirdId = randomUUID();
    const started = performance.now();
    try {
      const pending = Promise.all(ids.map((id, index) =>
        draft('POST', id, { upload: pdfUpload(makeChatPdf([`慢状态${index}`])) })));
      await hitPromise;
      const responses = await pending;
      const elapsed = performance.now() - started;
      expect(elapsed).toBeGreaterThanOrEqual(9_700);
      expect(elapsed).toBeLessThan(15_000);
      for (const response of responses) {
        expect(response.statusCode).toBe(504);
        expect(response.json().error.code).toBe('PDF_TIMEOUT');
      }
      const busy = await draft('POST', thirdId, { upload: pdfUpload(makeChatPdf(['继续占用名额'])) });
      expect(busy.statusCode).toBe(429);
      expect(busy.json().error.code).toBe('PDF_BUSY');
      release();
      await vi.waitFor(async () => {
        for (const id of ids) {
          const [row] = await bundle.dbContext.query(`SELECT state, failure_code FROM chat_pdf_drafts WHERE id = $1`, [id]);
          expect(row).toEqual({ state: 'unread', failure_code: 'PDF_TIMEOUT' });
        }
      }, { timeout: 5000 });
      await vi.waitFor(async () => {
        const retry = await draft('POST', thirdId, { upload: pdfUpload(makeChatPdf(['继续占用名额'])) });
        expect(retry.statusCode).toBe(201);
      }, { timeout: 5000 });
    } finally {
      release();
      (bundle.dbContext as { query: typeof bundle.dbContext.query }).query = originalQuery;
    }
  }, 40_000);

  it('收齐后慢最终落库按单一 10 秒期限返回 504，解除阻塞后不复活', async () => {
    const originalWithTransaction = bundle.dbContext.withTransaction;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let hit: () => void = () => undefined;
    const hitPromise = new Promise<void>((resolve) => { hit = resolve; });
    let intercepted = false;
    (bundle.dbContext as { withTransaction: typeof bundle.dbContext.withTransaction }).withTransaction = function (fn) {
      return originalWithTransaction.call(bundle.dbContext, async (tx) => {
        const originalQuery = tx.query;
        tx.query = async function (sql, params) {
          if (!intercepted && typeof sql === 'string' && sql.includes('page_count = $3')) {
            intercepted = true;
            hit();
            await gate;
          }
          return originalQuery.call(tx, sql, params);
        } as typeof tx.query;
        return fn(tx);
      });
    } as typeof bundle.dbContext.withTransaction;
    const id = randomUUID();
    const started = performance.now();
    try {
      const pending = draft('POST', id, { upload: pdfUpload(makeChatPdf(['慢最终落库'])) });
      await hitPromise;
      const response = await pending;
      const elapsed = performance.now() - started;
      expect(response.statusCode).toBe(504);
      expect(response.json().error.code).toBe('PDF_TIMEOUT');
      expect(elapsed).toBeGreaterThanOrEqual(9_700);
      expect(elapsed).toBeLessThan(15_000);
      release();
      await vi.waitFor(async () => {
        const [row] = await bundle.dbContext.query(
          `SELECT state, failure_code, text_ciphertext FROM chat_pdf_drafts WHERE id = $1`, [id]);
        expect(row).toEqual({ state: 'unread', failure_code: 'PDF_TIMEOUT', text_ciphertext: null });
      }, { timeout: 5000 });
    } finally {
      release();
      (bundle.dbContext as { withTransaction: typeof bundle.dbContext.withTransaction }).withTransaction = originalWithTransaction;
    }
  }, 30_000);

  it('解析中取消与撤权保持终态，不会被迟到写入复活', async () => {
    const manyPages = Array.from({ length: 50 }, (_, index) => `解析中竞态第${index + 1}页`);
    {
      const id = randomUUID();
      const request = draft('POST', id, { upload: pdfUpload(makeChatPdf(manyPages)) });
      await vi.waitFor(async () => {
        const response = await draft('GET', id);
        expect(response.json().data?.status).toBe('reading');
      }, { timeout: 5000 });
      expect((await draft('DELETE', id)).json().data).toEqual({ cancelled: true });
      const response = await request;
      expect(response.statusCode).toBe(408);
      await vi.waitFor(async () => {
        const [row] = await bundle.dbContext.query(
          `SELECT state, failure_code, text_ciphertext FROM chat_pdf_drafts WHERE id = $1`, [id]);
        expect(row).toEqual({ state: 'cancelled', failure_code: null, text_ciphertext: null });
      }, { timeout: 5000 });
    }
    {
      const password = randomUUID();
      const invite = await bundle.app.inject({ method: 'POST', url: '/api/v1/family/invites',
        headers: { authorization: `Bearer ${owner.token}` }, payload: { maxUses: 1, expiresHours: 1 } });
      expect(invite.statusCode).toBe(201);
      const join = await bundle.app.inject({ method: 'POST', url: '/api/v1/auth/join-invite',
        payload: { inviteCode: invite.json().data.code, username: `race_${randomUUID().slice(0, 8)}`,
          displayName: '竞态家人', password } });
      expect(join.statusCode).toBe(201);
      const family = { id: join.json().data.user.id as string, token: join.json().data.accessToken as string };
      const [conv] = await bundle.dbContext.query<{ id: string }>(`INSERT INTO conversations (kind, title, created_by)
        VALUES ('group', '撤权竞态群', $1) RETURNING id`, [owner.id]);
      await bundle.dbContext.query(`INSERT INTO conversation_members (conversation_id, member_type, user_id)
        VALUES ($1, 'user', $2), ($1, 'user', $3)`, [conv.id, owner.id, family.id]);
      const id = randomUUID();
      const request = draft('POST', id, { actor: family, conversation: conv.id, upload: pdfUpload(makeChatPdf(manyPages)) });
      await vi.waitFor(async () => {
        const response = await draft('GET', id, { actor: family, conversation: conv.id });
        expect(response.json().data?.status).toBe('reading');
      }, { timeout: 5000 });
      const disabled = await bundle.app.inject({ method: 'POST', url: `/api/v1/family/members/${family.id}/disable`,
        headers: { authorization: `Bearer ${owner.token}` } });
      expect(disabled.statusCode).toBe(200);
      const response = await request;
      expect(response.statusCode).toBe(408);
      await vi.waitFor(async () => {
        expect(await bundle.dbContext.query('SELECT id FROM chat_pdf_drafts WHERE id = $1', [id])).toEqual([]);
      }, { timeout: 5000 });
    }
  });
});
