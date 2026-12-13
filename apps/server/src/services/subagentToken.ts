/**
 * B2-1：delegate_task MCP 短时签名 token。
 * 只包含父会话与父消息标识；不落库，Hub 重启后仍可校验。
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

export interface SubagentTokenPayload {
  /** 父会话 ID */
  sid: string;
  /** 父轮次 clientMsgId；旧调用可为空 */
  cid: string | null;
  /** 过期时间（毫秒时间戳） */
  exp: number;
}

function base64UrlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

function sign(secret: string, payloadB64: string): string {
  return createHmac('sha256', secret).update(payloadB64).digest('base64url');
}

export function signSubagentToken(
  secret: string,
  payload: Omit<SubagentTokenPayload, 'exp'> & { expiresAt: number }
): string {
  const body: SubagentTokenPayload = {
    sid: payload.sid,
    cid: payload.cid,
    exp: payload.expiresAt,
  };
  const payloadB64 = base64UrlJson(body);
  return `${payloadB64}.${sign(secret, payloadB64)}`;
}

export function verifySubagentToken(
  secret: string,
  token: string,
  now = Date.now()
): SubagentTokenPayload | null {
  if (!secret || !token) return null;
  const [payloadB64, signature] = token.split('.');
  if (!payloadB64 || !signature) return null;
  const expected = sign(secret, payloadB64);
  const actualBuf = Buffer.from(signature);
  const expectedBuf = Buffer.from(expected);
  if (
    actualBuf.length !== expectedBuf.length ||
    !timingSafeEqual(actualBuf, expectedBuf)
  ) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }
  const record = parsed as Record<string, unknown>;
  if (typeof record.sid !== 'string' || !record.sid) return null;
  if (typeof record.exp !== 'number' || !Number.isFinite(record.exp)) {
    return null;
  }
  if (record.exp <= now) return null;
  return {
    sid: record.sid,
    cid: typeof record.cid === 'string' ? record.cid : null,
    exp: record.exp,
  };
}
