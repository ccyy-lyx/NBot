/**
 * 凭据与备份加解密工具（apps/server）
 * 职责：提供 AES-256-GCM 字符串/二进制加解密、凭据脱敏掩码、Scrypt 口令哈希与 SHA-256 校验。
 * 说明：全部使用 Node.js 内置 node:crypto，原生 100% 兼容 linux/arm64，无外部 C++ 原生依赖。
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  scrypt,
  timingSafeEqual,
  type CipherGCM,
  type DecipherGCM,
} from 'node:crypto';
import { promisify } from 'node:util';

const scryptAsync = promisify(scrypt);

const AES_ALGO = 'aes-256-gcm';
const IV_BYTES = 12;
const TAG_BYTES = 16;

/** 由外部密钥材料派生固定 32 字节 AES-256 密钥 */
function deriveAesKey(rawKey?: string): Buffer {
  const material = rawKey ?? process.env.APP_MASTER_KEY;
  if (!material || material.trim().length < 8) {
    throw new Error('缺少有效的主加密密钥 APP_MASTER_KEY（至少 8 字符）');
  }
  return createHash('sha256').update(material, 'utf8').digest();
}

/**
 * 加密敏感文本（API Key、Webhook、备份凭据等），输出格式为 iv_b64:tag_b64:ciphertext_b64。
 */
export function encryptSecret(plaintext: string, masterKey?: string): string {
  const key = deriveAesKey(masterKey);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(AES_ALGO, key, iv);
  const encrypted = Buffer.concat([
    cipher.update(plaintext, 'utf8'),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('base64')}:${tag.toString('base64')}:${encrypted.toString('base64')}`;
}

/**
 * 解密由 encryptSecret 生成的密文；若格式损坏、密钥不匹配或密文/认证标签任一字节被篡改则抛出异常。
 */
export function decryptSecret(payload: string, masterKey?: string): string {
  const parts = payload.split(':');
  if (parts.length !== 3) {
    throw new Error('密文格式无效');
  }
  const [ivB64, tagB64, cipherB64] = parts;
  const key = deriveAesKey(masterKey);
  const iv = Buffer.from(ivB64, 'base64');
  const tag = Buffer.from(tagB64, 'base64');
  const ciphertext = Buffer.from(cipherB64, 'base64');

  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) {
    throw new Error('密文初始化向量或认证标签长度无效');
  }

  const decipher = createDecipheriv(AES_ALGO, key, iv);
  decipher.setAuthTag(tag);
  const decrypted = Buffer.concat([
    decipher.update(ciphertext),
    decipher.final(),
  ]);
  return decrypted.toString('utf8');
}

/**
 * 二进制流加密（用于 PostgreSQL 异地备份文件）：输出头 12 字节 IV + 16 字节 GCM Tag + 密文。
 */
export function encryptBuffer(data: Buffer, keyMaterial?: string, aad?: Buffer): Buffer {
  const key = deriveAesKey(keyMaterial);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(AES_ALGO, key, iv);
  if (aad) cipher.setAAD(aad);
  const encrypted = Buffer.concat([cipher.update(data), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, encrypted]);
}

/**
 * 二进制流解密并校验 GCM 认证标签；任一字节篡改立即抛错拒绝恢复。
 */
export function decryptBuffer(encryptedBlob: Buffer, keyMaterial?: string, aad?: Buffer): Buffer {
  if (encryptedBlob.length < IV_BYTES + TAG_BYTES) {
    throw new Error('加密数据长度不足，无法校验完整性');
  }
  const key = deriveAesKey(keyMaterial);
  const iv = encryptedBlob.subarray(0, IV_BYTES);
  const tag = encryptedBlob.subarray(IV_BYTES, IV_BYTES + TAG_BYTES);
  const ciphertext = encryptedBlob.subarray(IV_BYTES + TAG_BYTES);

  const decipher = createDecipheriv(AES_ALGO, key, iv);
  if (aad) decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

/**
 * 创建流式 AES-256-GCM 解密器：调用方须先核对认证标签并在 final() 校验通过后才消费输出，
 * 用于大备份外层按块解密，避免把整包密文或明文压缩内容一次读入内存。
 */
export function createAesGcmStreamDecipher(
  keyMaterial: string | undefined,
  iv: Buffer,
  authTag: Buffer,
  aad?: Buffer
): DecipherGCM {
  if (iv.length !== IV_BYTES || authTag.length !== TAG_BYTES) {
    throw new Error('密文初始化向量或认证标签长度无效');
  }
  const decipher = createDecipheriv(AES_ALGO, deriveAesKey(keyMaterial), iv);
  if (aad) decipher.setAAD(aad);
  decipher.setAuthTag(authTag);
  return decipher as DecipherGCM;
}

/**
 * 创建流式 AES-256-GCM 加密器（返回随机 IV），用于私有临时暂存分块加密。
 * 调用方需自行维护每条消息唯一 IV 与附加认证数据，并在 final() 写入认证标签。
 */
export function createAesGcmStreamCipher(
  keyMaterial: string | undefined,
  aad?: Buffer
): { cipher: CipherGCM; iv: Buffer } {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(AES_ALGO, deriveAesKey(keyMaterial), iv);
  if (aad) cipher.setAAD(aad);
  return { cipher: cipher as CipherGCM, iv };
}

/**
 * 生成前端安全展示用的密钥脱敏掩码（如 sk-****9f2a），绝不回显完整明文。
 */
export function maskApiKey(rawKey: string): string {
  const trimmed = rawKey.trim();
  if (trimmed.length <= 6) {
    return '****';
  }
  const prefix = trimmed.slice(0, 3);
  const suffix = trimmed.slice(-4);
  return `${prefix}****${suffix}`;
}

/**
 * 使用 Node 原生 Scrypt 生成带随机盐的口令哈希（存储格式：scrypt$salt_hex$hash_hex）。
 */
export async function hashPassword(plain: string): Promise<string> {
  const salt = randomBytes(16).toString('hex');
  const derived = (await scryptAsync(plain, salt, 64)) as Buffer;
  return `scrypt$${salt}$${derived.toString('hex')}`;
}

/**
 * 常量时间比对口令哈希，防止时序侧信道攻击与畸形短哈希绕过。
 */
export async function verifyPassword(
  plain: string,
  storedHash: string
): Promise<boolean> {
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') {
    return false;
  }
  const [, salt, hashHex] = parts;
  // 严格校验盐值非空且哈希为 64 字节（128 位十六进制），杜绝畸形值导致的空/短 Buffer 绕过
  if (!salt || !/^[0-9a-f]{128}$/i.test(hashHex)) {
    return false;
  }
  const expected = Buffer.from(hashHex, 'hex');
  if (expected.length !== 64) {
    return false;
  }
  const actual = (await scryptAsync(plain, salt, 64)) as Buffer;
  return timingSafeEqual(actual, expected);
}

/** 计算 UTF-8 字符串或二进制 Buffer 的 SHA-256 十六进制摘要 */
export function sha256Hex(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex');
}
