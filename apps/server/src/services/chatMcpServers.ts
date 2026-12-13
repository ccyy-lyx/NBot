/**
 * B1-4：Chat MCP 服务器配置与探测（apps/server）
 * 职责：CRUD、令牌加密与掩码、出站地址校验、工具目录缓存。
 * 探测失败保留上一次成功工具缓存；令牌与完整响应不进入日志或接口回显。
 */
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { isPrivateAddress } from './outboundGuard.js';
import {
  ErrorCode,
  redactSensitiveText,
  type ChatMcpServerDto,
  type ChatMcpServerPatch,
  type ChatMcpServerUpsert,
  type ChatMcpToolDto,
} from '@nbot/shared';
import type { DbContext } from '../db/index.js';
import { decryptSecret, encryptSecret } from '../lib/crypto.js';
import { AppError } from '../lib/errors.js';
import { listMcpTools, openMcpHttpSession } from './mcpClient.js';

const MAX_PROBE_ERROR_CHARS = 300;

interface McpServerRow {
  [key: string]: unknown;
  id: string;
  name: string;
  url: string;
  token_enc: string | null;
  token_mask: string | null;
  enabled: boolean;
  owner_only: boolean;
  allowed_tools: unknown;
  allow_private_network: boolean;
  tools_json: unknown;
  last_probe_at: Date | string | null;
  last_probe_status: string;
  last_probe_error: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function isoOrNull(value: Date | string | null): string | null {
  return value ? iso(value) : null;
}

function validationError(message: string): AppError {
  return new AppError({
    statusCode: 400,
    code: ErrorCode.VALIDATION_ERROR,
    message,
    userMessage: message,
  });
}

function conflictError(message: string): AppError {
  return new AppError({
    statusCode: 409,
    code: ErrorCode.CONFLICT,
    message,
    userMessage: message,
  });
}

/** 只显示末 4 位；短令牌整体隐藏，避免掩码本身泄露过多 */
export function maskMcpToken(token: string): string {
  const clean = token.trim();
  if (clean.length <= 4) return '••••';
  return `••••${clean.slice(-4)}`;
}

function parseJsonArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

function parseAllowedTools(value: unknown): string[] {
  return parseJsonArray(value)
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim())
    .filter(Boolean)
    .slice(0, 100);
}

function parseTools(value: unknown): ChatMcpToolDto[] {
  const tools: ChatMcpToolDto[] = [];
  for (const item of parseJsonArray(value)) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    if (typeof row.name !== 'string' || !row.name.trim()) continue;
    tools.push({
      name: row.name,
      description:
        typeof row.description === 'string' ? row.description : '',
      inputSchema:
        row.inputSchema && typeof row.inputSchema === 'object'
          ? (row.inputSchema as Record<string, unknown>)
          : {},
      readOnly: row.readOnly === true,
    });
  }
  return tools;
}

function toDto(row: McpServerRow): ChatMcpServerDto {
  const status =
    row.last_probe_status === 'ok' || row.last_probe_status === 'error'
      ? row.last_probe_status
      : 'never';
  return {
    id: row.id,
    name: row.name,
    url: row.url,
    tokenMask: row.token_mask,
    enabled: row.enabled,
    ownerOnly: row.owner_only,
    allowedTools: parseAllowedTools(row.allowed_tools),
    allowPrivateNetwork: row.allow_private_network,
    tools: parseTools(row.tools_json),
    lastProbeAt: isoOrNull(row.last_probe_at),
    lastProbeStatus: status,
    lastProbeError: row.last_probe_error,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

const METADATA_HOSTNAMES = new Set([
  'metadata.google.internal',
  'metadata',
  'instance-data',
  'metadata.tencentyun.com',
]);

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const nums = parts.map((part) => Number(part));
  if (nums.some((num) => !Number.isInteger(num) || num < 0 || num > 255)) {
    return null;
  }
  return (
    ((nums[0]! << 24) | (nums[1]! << 16) | (nums[2]! << 8) | nums[3]!) >>> 0
  );
}

function inIpv4Range(ip: number, base: string, bits: number): boolean {
  const baseInt = ipv4ToInt(base);
  if (baseInt === null) return false;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (ip & mask) === (baseInt & mask);
}

/** 无论是否允许内网都必须拒绝的地址：链路本地、CGNAT、云元数据、保留/组播 */
function isAlwaysBlockedIpv4(ip: number): boolean {
  return (
    inIpv4Range(ip, '0.0.0.0', 8) ||
    inIpv4Range(ip, '169.254.0.0', 16) ||
    inIpv4Range(ip, '100.64.0.0', 10) ||
    inIpv4Range(ip, '169.254.169.254', 32) ||
    inIpv4Range(ip, '224.0.0.0', 4) ||
    inIpv4Range(ip, '240.0.0.0', 4)
  );
}

/** 默认拒绝、主人显式允许后可作为 MCP 服务的内网地址 */
function isPrivateIpv4(ip: number): boolean {
  return (
    inIpv4Range(ip, '10.0.0.0', 8) ||
    inIpv4Range(ip, '127.0.0.0', 8) ||
    inIpv4Range(ip, '172.16.0.0', 12) ||
    inIpv4Range(ip, '192.168.0.0', 16) ||
    inIpv4Range(ip, '192.0.0.0', 24) ||
    inIpv4Range(ip, '192.0.2.0', 24) ||
    inIpv4Range(ip, '198.18.0.0', 15) ||
    inIpv4Range(ip, '198.51.100.0', 24) ||
    inIpv4Range(ip, '203.0.113.0', 24)
  );
}

function stripIpv6Brackets(host: string): string {
  return host.startsWith('[') && host.endsWith(']')
    ? host.slice(1, -1)
    : host;
}

function ipv4FromMappedIpv6(address: string): string | null {
  const lower = address.toLowerCase();
  if (!lower.startsWith('::ffff:')) return null;
  const tail = lower.slice('::ffff:'.length);
  if (isIP(tail) === 4) return tail;
  // 兼容 ::ffff:7f00:1 这类十六进制映射写法，避免私网绕过
  const parts = tail.split(':');
  if (parts.length === 2) {
    const hi = Number.parseInt(parts[0]!, 16);
    const lo = Number.parseInt(parts[1]!, 16);
    if (
      Number.isInteger(hi) &&
      Number.isInteger(lo) &&
      hi >= 0 &&
      hi <= 0xffff &&
      lo >= 0 &&
      lo <= 0xffff
    ) {
      return `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
    }
  }
  return null;
}

function isAlwaysBlockedIpv6(address: string): boolean {
  const lower = address.toLowerCase();
  if (lower === '::' || lower === '::1') return true;
  if (lower.startsWith('fe80:')) return true;
  if (lower.startsWith('ff')) return true;
  if (lower === 'fd00:ec2::254' || lower.startsWith('fd00:ec2::254%')) {
    return true;
  }
  if (lower.startsWith('2001:db8:')) return true;
  const mapped = ipv4FromMappedIpv6(lower);
  if (mapped) {
    const num = ipv4ToInt(mapped);
    return num !== null && isAlwaysBlockedIpv4(num);
  }
  return false;
}

function isPrivateIpv6(address: string): boolean {
  // 统一使用 outboundGuard 的完整 IPv6 分类（链路本地/ULA/映射/组播/保留）
  return isPrivateAddress(address);
}

/**
 * 校验 MCP 出站地址：只允许 http(s)；默认拒绝 loopback、私网与云元数据。
 * 即使允许内网，也始终拒绝链路本地、CGNAT、组播、保留与云元数据地址。
 */
export async function assertMcpUrlAllowed(
  rawUrl: string,
  allowPrivateNetwork: boolean
): Promise<void> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw validationError('MCP 地址格式不正确');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw validationError('MCP 地址必须是 http(s)');
  }
  if (url.username || url.password) {
    throw validationError('MCP 地址不要包含用户名或密码，请使用令牌字段');
  }
  const host = stripIpv6Brackets(url.hostname).toLowerCase();
  if (METADATA_HOSTNAMES.has(host)) {
    throw validationError('MCP 地址不允许指向云元数据服务');
  }

  let addresses: string[];
  const literal = isIP(host);
  if (literal) {
    addresses = [host];
  } else {
    try {
      const rows = await lookup(host, { all: true, verbatim: true });
      addresses = rows.map((row) => row.address);
    } catch {
      throw validationError('无法解析 MCP 地址，请检查域名');
    }
  }
  if (addresses.length === 0) {
    throw validationError('无法解析 MCP 地址，请检查域名');
  }

  for (const address of addresses) {
    const version = isIP(address);
    if (version === 4) {
      const num = ipv4ToInt(address);
      if (num === null) throw validationError('MCP 地址包含无效 IP');
      if (isAlwaysBlockedIpv4(num)) {
        throw validationError('MCP 地址不允许指向链路本地、CGNAT 或云元数据地址');
      }
      if (!allowPrivateNetwork && isPrivateIpv4(num)) {
        throw validationError(
          'MCP 地址指向本机或内网；如确需使用，请打开「允许内网地址」'
        );
      }
    } else if (version === 6) {
      if (isAlwaysBlockedIpv6(address)) {
        throw validationError('MCP 地址不允许指向链路本地或云元数据地址');
      }
      if (!allowPrivateNetwork && isPrivateIpv6(address)) {
        throw validationError(
          'MCP 地址指向本机或内网；如确需使用，请打开「允许内网地址」'
        );
      }
    } else {
      throw validationError('MCP 地址解析结果无效');
    }
  }
}

async function getServerRow(
  db: DbContext,
  id: string
): Promise<McpServerRow | null> {
  const rows = await db.query<McpServerRow>(
    `SELECT * FROM chat_mcp_servers WHERE id = $1`,
    [id]
  );
  return rows[0] ?? null;
}

const RETURNING_COLUMNS = `id, name, url, token_enc, token_mask, enabled, owner_only,
  allowed_tools, allow_private_network, tools_json, last_probe_at,
  last_probe_status, last_probe_error, created_at, updated_at`;

/** 工具循环执行时需要的最小配置；令牌仅在服务端内存中使用，不返回前端 */
export interface ChatMcpServerExecutionConfig {
  id: string;
  name: string;
  url: string;
  token: string | null;
  allowPrivateNetwork: boolean;
}

export async function getChatMcpServerExecutionConfig(
  db: DbContext,
  id: string,
  masterKey?: string
): Promise<ChatMcpServerExecutionConfig | null> {
  const row = await getServerRow(db, id);
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    url: row.url,
    token: row.token_enc ? decryptSecret(row.token_enc, masterKey) : null,
    allowPrivateNetwork: row.allow_private_network,
  };
}

export async function listChatMcpServers(
  db: DbContext
): Promise<ChatMcpServerDto[]> {
  const rows = await db.query<McpServerRow>(
    `SELECT ${RETURNING_COLUMNS} FROM chat_mcp_servers ORDER BY updated_at DESC`
  );
  return rows.map(toDto);
}

export async function createChatMcpServer(
  db: DbContext,
  createdBy: string,
  body: ChatMcpServerUpsert,
  masterKey?: string
): Promise<ChatMcpServerDto> {
  await assertMcpUrlAllowed(body.url, body.allowPrivateNetwork ?? false);
  const token = body.token?.trim() ? body.token.trim() : null;
  const tokenEnc = token ? encryptSecret(token, masterKey) : null;
  const tokenMask = token ? maskMcpToken(token) : null;
  try {
    const rows = await db.query<McpServerRow>(
      `INSERT INTO chat_mcp_servers
         (name, url, token_enc, token_mask, enabled, owner_only,
          allowed_tools, allow_private_network, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9)
       RETURNING ${RETURNING_COLUMNS}`,
      [
        body.name,
        body.url,
        tokenEnc,
        tokenMask,
        body.enabled ?? true,
        body.ownerOnly ?? true,
        JSON.stringify(body.allowedTools ?? []),
        body.allowPrivateNetwork ?? false,
        createdBy,
      ]
    );
    return toDto(rows[0]!);
  } catch (error) {
    if ((error as { code?: string }).code === '23505') {
      throw conflictError('已存在同名 MCP 服务器');
    }
    throw error;
  }
}

export async function updateChatMcpServer(
  db: DbContext,
  id: string,
  body: ChatMcpServerPatch,
  masterKey?: string
): Promise<ChatMcpServerDto | null> {
  const existing = await getServerRow(db, id);
  if (!existing) return null;

  const nextName = body.name ?? existing.name;
  const nextUrl = body.url ?? existing.url;
  const nextAllowPrivate =
    body.allowPrivateNetwork ?? existing.allow_private_network;
  if (body.url !== undefined || body.allowPrivateNetwork !== undefined) {
    await assertMcpUrlAllowed(nextUrl, nextAllowPrivate);
  }

  let tokenEnc = existing.token_enc;
  let tokenMask = existing.token_mask;
  let tokenChanged = false;
  if (body.clearToken) {
    tokenEnc = null;
    tokenMask = null;
    tokenChanged = true;
  } else if (body.token !== undefined && body.token.trim()) {
    const token = body.token.trim();
    tokenEnc = encryptSecret(token, masterKey);
    tokenMask = maskMcpToken(token);
    tokenChanged = true;
  }

  const urlChanged = body.url !== undefined && body.url !== existing.url;
  const resetTools = urlChanged || tokenChanged || body.clearToken === true;

  try {
    const rows = await db.query<McpServerRow>(
      `UPDATE chat_mcp_servers
       SET name = $2,
           url = $3,
           token_enc = $4,
           token_mask = $5,
           enabled = $6,
           owner_only = $7,
           allowed_tools = $8::jsonb,
           allow_private_network = $9,
           tools_json = CASE WHEN $10::boolean THEN '[]'::jsonb ELSE tools_json END,
           last_probe_at = CASE WHEN $10::boolean THEN NULL ELSE last_probe_at END,
           last_probe_status = CASE WHEN $10::boolean THEN 'never' ELSE last_probe_status END,
           last_probe_error = CASE WHEN $10::boolean THEN NULL ELSE last_probe_error END,
           updated_at = NOW()
       WHERE id = $1
       RETURNING ${RETURNING_COLUMNS}`,
      [
        id,
        nextName,
        nextUrl,
        tokenEnc,
        tokenMask,
        body.enabled ?? existing.enabled,
        body.ownerOnly ?? existing.owner_only,
        JSON.stringify(body.allowedTools ?? parseAllowedTools(existing.allowed_tools)),
        nextAllowPrivate,
        Boolean(resetTools),
      ]
    );
    return rows[0] ? toDto(rows[0]) : null;
  } catch (error) {
    if ((error as { code?: string }).code === '23505') {
      throw conflictError('已存在同名 MCP 服务器');
    }
    throw error;
  }
}

export async function deleteChatMcpServer(
  db: DbContext,
  id: string
): Promise<boolean> {
  const rows = await db.query<{ id: string }>(
    `DELETE FROM chat_mcp_servers WHERE id = $1 RETURNING id`,
    [id]
  );
  return Boolean(rows[0]);
}

/**
 * 探测服务器并缓存工具目录。
 * 失败时保留旧工具缓存与旧成功状态，只记录脱敏后的错误原因。
 */
export async function probeChatMcpServer(
  db: DbContext,
  id: string,
  masterKey?: string,
  requestImpl?: Parameters<typeof openMcpHttpSession>[4]
): Promise<ChatMcpServerDto | null> {
  const existing = await getServerRow(db, id);
  if (!existing) return null;

  try {
    await assertMcpUrlAllowed(existing.url, existing.allow_private_network);
    const token = existing.token_enc
      ? decryptSecret(existing.token_enc, masterKey)
      : undefined;
    const session = await openMcpHttpSession(
      existing.url,
      token,
      undefined,
      existing.allow_private_network,
      requestImpl
    );
    const tools = await listMcpTools(session);
    const rows = await db.query<McpServerRow>(
      `UPDATE chat_mcp_servers
       SET tools_json = $2::jsonb,
           last_probe_at = NOW(),
           last_probe_status = 'ok',
           last_probe_error = NULL
       WHERE id = $1
       RETURNING ${RETURNING_COLUMNS}`,
      [id, JSON.stringify(tools)]
    );
    return rows[0] ? toDto(rows[0]) : null;
  } catch (error) {
    const raw =
      error instanceof AppError
        ? error.userMessage
        : error instanceof Error
          ? error.message
          : String(error);
    const message = redactSensitiveText(raw).slice(0, MAX_PROBE_ERROR_CHARS);
    const rows = await db.query<McpServerRow>(
      `UPDATE chat_mcp_servers
       SET last_probe_at = NOW(),
           last_probe_status = 'error',
           last_probe_error = $2
       WHERE id = $1
       RETURNING ${RETURNING_COLUMNS}`,
      [id, message]
    );
    return rows[0] ? toDto(rows[0]) : null;
  }
}
