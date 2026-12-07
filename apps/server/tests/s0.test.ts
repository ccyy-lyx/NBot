import { describe, expect, it } from 'vitest';
import { ErrorCode, redactSensitiveText } from '@nbot/shared';
import { createApp } from '../src/app.js';
import {
  decryptBuffer,
  decryptSecret,
  encryptBuffer,
  encryptSecret,
  hashPassword,
  maskApiKey,
  verifyPassword,
} from '../src/lib/crypto.js';

describe('S0 极简脚手架后端基线验证', () => {
  const testMasterKey = 'nbot-unit-test-master-key-32bytes!';

  // 场景：健康检查、统一 404 错误格式与单连接事务回滚验证
  it('GET /api/v1/health、统一 404 中文兜底与数据库事务回滚工作正常', async () => {
    const bundle = await createApp({
      databaseUrl: 'pglite://memory',
      logger: false,
      masterKey: testMasterKey,
    });

    try {
      const res = await bundle.app.inject({
        method: 'GET',
        url: '/api/v1/health',
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.ok).toBe(true);
      expect(body.data.status).toBe('ok');
      expect(typeof body.data.timestamp).toBe('string');

      // 未知路由必须遵循统一 ApiError 与中文 userMessage
      const notFound = await bundle.app.inject({
        method: 'GET',
        url: '/api/v1/non-existent-path',
      });
      expect(notFound.statusCode).toBe(404);
      const nfBody = notFound.json();
      expect(nfBody.ok).toBe(false);
      expect(nfBody.error.code).toBe(ErrorCode.NOT_FOUND);
      expect(nfBody.error.userMessage).toBe('请求的资源不存在');

      // 验证嵌入式 PostgreSQL 事务失败完整回滚
      await bundle.dbContext.exec(
        'CREATE TEMP TABLE tx_probe (id INT PRIMARY KEY)'
      );
      await expect(
        bundle.dbContext.withTransaction(async (tx) => {
          await tx.query('INSERT INTO tx_probe (id) VALUES ($1)', [1]);
          throw new Error('forced rollback');
        })
      ).rejects.toThrow('forced rollback');
      const rows = await bundle.dbContext.query<{ cnt: string }>(
        'SELECT COUNT(*)::text AS cnt FROM tx_probe'
      );
      expect(rows[0]?.cnt).toBe('0');
    } finally {
      await bundle.close();
    }
  });

  // 场景：AES-256-GCM 加解密、篡改 1 字节必抛错与 JSON/Bearer 凭据脱敏
  it('encryptSecret / decryptSecret 防篡改且 redactSensitiveText 擦除 JSON 与 Bearer 凭据', () => {
    const rawSecret = 'sk-mock-secret-value-9f2a';
    const encrypted = encryptSecret(rawSecret, testMasterKey);
    expect(encrypted.split(':')).toHaveLength(3);
    expect(encrypted).not.toContain(rawSecret);
    expect(decryptSecret(encrypted, testMasterKey)).toBe(rawSecret);

    // 篡改密文段 1 字节，GCM 认证标签校验必须失败
    const [ivB64, tagB64, cipherB64] = encrypted.split(':');
    const buf = Buffer.from(cipherB64, 'base64');
    buf[0] = buf[0] ^ 0x01;
    const tampered = `${ivB64}:${tagB64}:${buf.toString('base64')}`;
    expect(() => decryptSecret(tampered, testMasterKey)).toThrow();

    expect(maskApiKey(rawSecret)).toBe('sk-****9f2a');
    expect(maskApiKey(rawSecret)).not.toContain('mock-secret');

    // 验证 JSON 带引号字段与 Bearer 令牌均被彻底脱敏
    const leaky =
      'Error {"apiKey": "realKey123", "webhook": "https://hook.test/abc"} Bearer eyJhbGci.payload.sig';
    const cleaned = redactSensitiveText(leaky);
    expect(cleaned).not.toContain('realKey123');
    expect(cleaned).not.toContain('https://hook.test/abc');
    expect(cleaned).not.toContain('eyJhbGci');
  });

  // 场景：二进制流加密防篡改与口令 Scrypt 校验（含畸形哈希拦截）
  it('二进制加密防篡改与 Scrypt 口令哈希校验（拒绝畸形空/短哈希）通过', async () => {
    const plainBuf = Buffer.from('NBot 家庭共享记忆：妈妈对海鲜过敏', 'utf8');
    const encBuf = encryptBuffer(plainBuf, testMasterKey);
    expect(encBuf.toString('utf8')).not.toContain('海鲜');
    expect(decryptBuffer(encBuf, testMasterKey).equals(plainBuf)).toBe(true);

    const tampered = Buffer.from(encBuf);
    tampered[tampered.length - 1] ^= 0xff;
    expect(() => decryptBuffer(tampered, testMasterKey)).toThrow();

    const hashed = await hashPassword('OwnerPass#2026');
    expect(await verifyPassword('OwnerPass#2026', hashed)).toBe(true);
    expect(await verifyPassword('WrongPass', hashed)).toBe(false);
    // 畸形空/非法十六进制哈希绝不可绕过校验
    expect(await verifyPassword('anything', 'scrypt$abcd$')).toBe(false);
    expect(await verifyPassword('anything', 'scrypt$abcd$not-hex')).toBe(false);
  });
});
