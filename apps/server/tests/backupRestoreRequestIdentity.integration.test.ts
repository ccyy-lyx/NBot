import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { createApp, type ServerBundle } from '../src/app.js';
import { createDbContext, type DbContext } from '../src/db/index.js';
import { encryptBuffer } from '../src/lib/crypto.js';
import { signAccessToken } from '../src/services/authService.js';
import {
  RESTORE_DB_LOCK_KEY_1,
  RESTORE_DB_LOCK_KEY_2,
  type RestoreFaultHooks,
} from '../src/db/backupRestoreConnection.js';
import {
  buildRestorePendingMarker,
  RESTORE_PENDING_MESSAGE,
  RESTORE_UNCOMMITTED_DETAIL,
  RESTORE_VALIDATION_DETAIL,
} from '../src/services/backupRestoreMaintenance.js';
import {
  RESTORE_REQUEST_BOUND_MESSAGE,
  RESTORE_REQUEST_NOT_FOUND_MESSAGE,
} from '../src/services/backupRestoreRequests.js';
import { dispatchDatabaseUrl } from './dispatchDatabase.js';

const testMasterKey = 'nbot-s11a-master-key-32bytes-safe!';
const testBackupKey = 'nbot-s11a-backup-enc-key-32bytes!!';
const testJwtSecret = 'nbot-s11a-jwt-secret-32bytes-safe!';
const migrationsDir = fileURLToPath(new URL('../drizzle/', import.meta.url));
const hasPostgres = Boolean(process.env.NBOT_DISPATCH_TEST_POSTGRES_URL);

interface HttpResult {
  status: number;
  headers: Headers;
  body: any;
  text: string;
}

async function httpJson(
  baseUrl: string,
  method: string,
  pathname: string,
  options: { token?: string; body?: unknown; rawBody?: string } = {}
): Promise<HttpResult> {
  const headers: Record<string, string> = {};
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  let body: string | undefined;
  if (options.rawBody !== undefined) {
    body = options.rawBody;
    headers['content-type'] = 'application/json';
  } else if (options.body !== undefined) {
    body = JSON.stringify(options.body);
    headers['content-type'] = 'application/json';
  }
  const res = await fetch(`${baseUrl}${pathname}`, { method, headers, body });
  const text = await res.text();
  let parsed: any = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }
  return { status: res.status, headers: res.headers, body: parsed, text };
}

async function waitFor(condition: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  if (!condition()) throw new Error('condition timeout');
}

async function startHttp(bundle: ServerBundle): Promise<{ baseUrl: string; wsBase: string }> {
  const address = await bundle.app.listen({ host: '127.0.0.1', port: 0 });
  return { baseUrl: address, wsBase: address.replace(/^http/, 'ws') };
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

async function createOwnerAndFamily(baseUrl: string, label: string) {
  const ownerUsername = `owner_${label}_${randomUUID().slice(0, 6)}`;
  const setup = await httpJson(baseUrl, 'POST', '/api/v1/auth/setup-owner', {
    body: {
      username: ownerUsername,
      displayName: '主人',
      password: 'Password#2026',
    },
  });
  expect(setup.status).toBe(201);
  const owner = {
    token: setup.body.data.accessToken as string,
    userId: setup.body.data.user.id as string,
    username: ownerUsername,
  };
  const invite = await httpJson(baseUrl, 'POST', '/api/v1/family/invites', {
    token: owner.token,
    body: { expiresHours: 24, maxUses: 1 },
  });
  expect(invite.status).toBe(201);
  const familyUsername = `family_${label}_${randomUUID().slice(0, 6)}`;
  const joined = await httpJson(baseUrl, 'POST', '/api/v1/auth/join-invite', {
    body: {
      inviteCode: invite.body.data.code,
      username: familyUsername,
      displayName: '家人',
      password: 'Family#2026',
      deviceType: 'web',
    },
  });
  expect(joined.status).toBe(201);
  const family = {
    token: joined.body.data.accessToken as string,
    userId: joined.body.data.user.id as string,
    username: familyUsername,
  };
  return { owner, family };
}

async function loginHttp(baseUrl: string, username: string, password: string): Promise<string> {
  const res = await httpJson(baseUrl, 'POST', '/api/v1/auth/login', {
    body: { username, password },
  });
  expect(res.status, res.text).toBe(200);
  return res.body.data.accessToken as string;
}

async function configureWebDavHttp(baseUrl: string, ownerToken: string, endpoint: string, prefix: string) {
  const saved = await httpJson(baseUrl, 'PUT', '/api/v1/settings/backup', {
    token: ownerToken,
    body: {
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
    },
  });
  expect(saved.status).toBe(200);
  expect(saved.body.data.configured).toBe(true);
}

async function createManualBackupHttp(baseUrl: string, ownerToken: string) {
  const res = await httpJson(baseUrl, 'POST', '/api/v1/backups/run', { token: ownerToken });
  expect(res.status).toBe(200);
  return res.body.data.run as {
    id: string;
    status: string;
    objectKey: string;
    sizeBytes: number;
    sha256Hex: string;
  };
}

async function seedBusinessState(bundle: ServerBundle, ownerId: string) {
  const db = bundle.dbContext;
  const [conv] = await db.query<{ id: string }>(
    `INSERT INTO conversations (kind, title, created_by) VALUES ('dm', '恢复身份验证会话', $1) RETURNING id`,
    [ownerId]
  );
  await db.query(
    `INSERT INTO conversation_members (conversation_id, member_type, user_id) VALUES ($1, 'user', $2)`,
    [conv!.id, ownerId]
  );
  const card = {
    kind: 'pdf', source: 'local_upload', displayName: '春游通知.pdf', sizeBytes: 240000,
    pageCount: 3, status: 'readable', truncated: false,
  };
  const [answer] = await db.query<{ id: string }>(
    `INSERT INTO chat_messages (conversation_id, sender_type, content, meta_json)
     VALUES ($1, 'bot', '东门集合，08:40。', $2::jsonb) RETURNING id`,
    [conv!.id, JSON.stringify({ pdf: card })]
  );
  await db.query(
    `INSERT INTO chat_messages (conversation_id, sender_type, content) VALUES ($1, 'user', '在哪集合，几点？')`,
    [conv!.id]
  );
  const draftId = randomUUID();
  await db.query(
    `INSERT INTO chat_pdf_drafts (id, conversation_id, uploader_user_id, display_name, state, expires_at)
     VALUES ($1, $2, $3, '恢复前草稿.pdf', 'unread', NOW() + INTERVAL '10 minutes')`,
    [draftId, conv!.id, ownerId]
  );
  await db.query(
    `INSERT INTO code_attention_owner_state (owner_user_id, quiet, revision) VALUES ($1, TRUE, 5)
     ON CONFLICT (owner_user_id) DO UPDATE SET quiet = TRUE, revision = 5`,
    [ownerId]
  );
  await db.query(`UPDATE code_attention_meta SET forward_from = '2026-02-03T04:05:06.000Z'`);
  const [node] = await db.query<{ id: string }>(
    `INSERT INTO worker_nodes (node_key, hostname, platform) VALUES ($1, 'local', 'win32') RETURNING id`,
    [`node_${randomUUID().slice(0, 8)}`]
  );
  const [project] = await db.query<{ id: string }>(
    `INSERT INTO authorized_projects (worker_node_id, name, abs_path) VALUES ($1, 'p', 'C:/s11a') RETURNING id`,
    [node!.id]
  );
  const [session] = await db.query<{ id: string }>(
    `INSERT INTO code_sessions (project_id, agent_id, title, context_session_exclusions, context_prefs_revision)
     VALUES ($1, 'codex', 's11a', $2::jsonb, 4) RETURNING id`,
    [project!.id, JSON.stringify({ paths: ['rule:AGENTS.md'] })]
  );
  await db.query(
    `INSERT INTO code_attention_events
       (owner_user_id, code_session_id, kind, source_key, occurred_at, read_at)
     VALUES ($1, $2, 'failed', 'run:seq:1', NOW(), NOW())`,
    [ownerId, session!.id]
  );
  await db.query(
    `INSERT INTO code_session_context_cache
       (code_session_id, scope_key, settings_key, worker_node_id, scan_generation, last_scanned_at, snapshot, read_evidence)
     VALUES ($1, $2, $3, $4, 3, '2026-03-04T05:06:07.000Z', '{}'::jsonb, '{"rule:AGENTS.md":{"purpose":"injection"}}'::jsonb)`,
    [session!.id, 'a'.repeat(64), 'b'.repeat(64), node!.id]
  );
  const exclusionSnapshot = { version: 1, excluded: ['skill:workflow'], objectKey: 'a'.repeat(64) };
  const deliveryEvidence = { state: 'delivered', receipt: 'receipt-1', deliveredAt: '2026-03-04T05:06:07.000Z' };
  const [codeMessage] = await db.query<{ id: string }>(
    `INSERT INTO code_messages
       (code_session_id, sender_type, content, client_msg_id, context_exclusion_snapshot, context_delivery)
     VALUES ($1, 'owner', '冻结选择证据', 'client-msg-1', $2::jsonb, $3::jsonb) RETURNING id`,
    [session!.id, JSON.stringify(exclusionSnapshot), JSON.stringify(deliveryEvidence)]
  );
  return {
    conversationId: conv!.id,
    answerId: answer!.id,
    card,
    draftId,
    nodeId: node!.id,
    projectId: project!.id,
    sessionId: session!.id,
    codeMessageId: codeMessage!.id,
  };
}

async function readBindingRow(db: DbContext, ownerId: string, requestId: string) {
  return db.query<{
    id: string;
    trigger_type: string;
    status: string;
    object_key: string | null;
    error_detail: string | null;
    request_id: string | null;
    request_owner_id: string | null;
    request_owner_token_version: number | null;
  }>(
    `SELECT id, trigger_type, status, object_key, error_detail,
            request_id, request_owner_id, request_owner_token_version
       FROM backup_runs
      WHERE request_owner_id = $1 AND request_id = $2`,
    [ownerId, requestId]
  );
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

async function makePreviousMigrationsDir(lastFile: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'nbot-s11a-migrations-'));
  for (const file of await readdir(migrationsDir)) {
    if (file.endsWith('.sql') && file <= lastFile) {
      await copyFile(path.join(migrationsDir, file), path.join(dir, file));
    }
  }
  return dir;
}

async function expectDbErrorCode(fn: () => Promise<unknown>, expectedCode: string) {
  let caught: unknown = null;
  try {
    await fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).not.toBeNull();
  expect(String((caught as { code?: unknown }).code)).toBe(expectedCode);
}

async function assertMigrationSchema(db: DbContext) {
  const columns = await db.query<{ column_name: string; is_nullable: string; column_default: string | null }>(
    `SELECT column_name, is_nullable, column_default
       FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'backup_runs'
        AND column_name = ANY($1::text[])
      ORDER BY column_name`,
    [['request_id', 'request_owner_id', 'request_owner_token_version']]
  );
  expect(columns.map((row) => row.column_name).sort()).toEqual([
    'request_id', 'request_owner_id', 'request_owner_token_version',
  ]);
  for (const column of columns) expect(column.is_nullable).toBe('YES');
  const index = await db.query<{ indexdef: string }>(
    `SELECT indexdef FROM pg_indexes
      WHERE schemaname = 'public' AND tablename = 'backup_runs' AND indexname = $1`,
    ['uq_backup_runs_request_owner_request']
  );
  expect(index).toHaveLength(1);
  expect(index[0]!.indexdef).toMatch(/UNIQUE INDEX/i);
  expect(index[0]!.indexdef).toContain('request_owner_id');
  expect(index[0]!.indexdef).toContain('request_id');
  expect(index[0]!.indexdef).toMatch(/WHERE \(request_id IS NOT NULL\)/i);
  const constraint = await db.query<{ conname: string }>(
    `SELECT conname FROM pg_constraint
      WHERE conrelid = 'public.backup_runs'::regclass AND conname = 'chk_backup_runs_request_identity'`
  );
  expect(constraint).toHaveLength(1);
}

async function assertAttentionGroupsSchema(db: DbContext) {
  const expectedColumns: Record<string, string[]> = {
    code_attention_group_cache_meta: ['owner_user_id', 'source_revision', 'generation', 'dirty', 'recent_unread_count', 'valid_until'],
    code_attention_recent_groups: ['owner_user_id', 'anchor_id', 'code_session_id', 'kind', 'first_at', 'last_at',
      'source_count', 'unread_count', 'generation'],
  };
  for (const [table, names] of Object.entries(expectedColumns)) {
    const rows = await db.query<{ column_name: string; is_nullable: string }>(
      `SELECT column_name, is_nullable FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = $1`, [table]
    );
    expect(rows.map((row) => row.column_name).sort()).toEqual(names.slice().sort());
    if (table === 'code_attention_group_cache_meta') expect(rows.find((row) => row.column_name === 'valid_until')?.is_nullable).toBe('YES');
    else expect(rows.every((row) => row.is_nullable === 'NO')).toBe(true);
  }
  const pdfColumns = await db.query<{ column_name: string; is_nullable: string; data_type: string; column_default: string | null }>(
    `SELECT column_name, is_nullable, data_type, column_default FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'chat_pdf_drafts'
        AND column_name = ANY($1::text[]) ORDER BY column_name`,
    [['attempt_id', 'publication_sealed']]
  );
  expect(pdfColumns.map(({ column_name, is_nullable, data_type }) => ({ column_name, is_nullable, data_type }))).toEqual([
    { column_name: 'attempt_id', is_nullable: 'YES', data_type: 'uuid' },
    { column_name: 'publication_sealed', is_nullable: 'YES', data_type: 'boolean' },
  ]);
  for (const column of pdfColumns) expect(column.column_default ?? '').toMatch(/^(|null.*)$/i);
  const indexes = await db.query<{ indexname: string; indexdef: string }>(
    `SELECT indexname, indexdef FROM pg_indexes
      WHERE schemaname = 'public' AND indexname = ANY($1::text[]) ORDER BY indexname`,
    [['idx_attention_recent_source', 'idx_attention_pending_owner', 'idx_attention_ignored_owner',
      'idx_attention_groups_recent', 'idx_attention_groups_session_recent', 'idx_attention_groups_search']]
  );
  expect(indexes.map((row) => row.indexname)).toEqual([
    'idx_attention_groups_recent', 'idx_attention_groups_search', 'idx_attention_groups_session_recent',
    'idx_attention_ignored_owner', 'idx_attention_pending_owner', 'idx_attention_recent_source',
  ]);
  const byName = new Map(indexes.map((row) => [row.indexname, row.indexdef]));
  expect(byName.get('idx_attention_recent_source')).toMatch(/\(owner_user_id, code_session_id, kind, occurred_at, id\)/);
  expect(byName.get('idx_attention_recent_source')).toMatch(/WHERE .*settled_at IS NULL.*ignored_at IS NULL/);
  expect(byName.get('idx_attention_pending_owner')).toContain('owner_user_id, occurred_at DESC, id DESC');
  expect(byName.get('idx_attention_pending_owner')).toMatch(/WHERE .*settled_at IS NULL.*kind.*approval.*question/);
  expect(byName.get('idx_attention_ignored_owner')).toContain('owner_user_id, occurred_at DESC, id DESC');
  expect(byName.get('idx_attention_ignored_owner')).toMatch(/WHERE .*settled_at IS NULL.*ignored_at IS NOT NULL/);
  expect(byName.get('idx_attention_groups_recent')).toContain('owner_user_id, last_at DESC, anchor_id DESC');
  expect(byName.get('idx_attention_groups_session_recent')).toContain('owner_user_id, code_session_id, last_at DESC, anchor_id DESC');
  expect(byName.get('idx_attention_groups_search')).toContain('owner_user_id, code_session_id, kind, first_at, anchor_id');
  const checks = await db.query<{ conname: string }>(
    `SELECT conname FROM pg_constraint WHERE connamespace = 'public'::regnamespace
      AND conname = ANY($1::text[]) ORDER BY conname`,
    [['code_attention_group_cache_meta_source_revision_check', 'code_attention_group_cache_meta_generation_check',
      'code_attention_group_cache_meta_recent_unread_count_check', 'code_attention_recent_groups_kind_check',
      'code_attention_recent_groups_first_at_check', 'code_attention_recent_groups_source_count_check',
      'code_attention_recent_groups_unread_count_check', 'code_attention_recent_groups_generation_check']]
  );
  expect(checks).toHaveLength(8);
}

async function snapshotRestoreState(db: DbContext) {
  const tables = ['users', 'family_invites', 'user_sessions', 'member_profiles', 'provider_configs',
    'model_routes', 'bots', 'conversations', 'conversation_members', 'conversation_pins', 'chat_messages',
    'group_collab_runs', 'bot_schedules', 'memories', 'worker_nodes', 'authorized_projects', 'code_sessions',
    'code_messages', 'code_approvals', 'code_questions', 'code_attention_meta', 'code_attention_owner_state',
    'code_attention_events', 'code_attention_group_cache_meta', 'code_attention_recent_groups',
    'chat_pdf_drafts', 'code_session_context_cache', 'notification_channels', 'workflow_bundle_state',
    '_nbot_migrations'];
  const rows: Record<string, unknown> = {};
  for (const table of tables) rows[table] = await db.query(`SELECT * FROM ${table} ORDER BY 1`);
  const columns = await db.query(`SELECT table_name, column_name, data_type, is_nullable
    FROM information_schema.columns WHERE table_schema = 'public' ORDER BY table_name, ordinal_position`);
  const constraints = await db.query(`SELECT conname, contype, conrelid::regclass::text AS table_name,
      pg_get_constraintdef(oid) AS definition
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

/** 0052 旧库先写入可读 PDF 草稿，再按 0053、0054 原序升级并核对双空、本人读取绑定、他人拒绝零副作用。 */
async function runLegacy0052PdfDraftUpgradeScenario(databaseUrl: string, label: string) {
  const previousDir = await makePreviousMigrationsDir('0052_code_context_cache.sql');
  const ownerId = randomUUID();
  const familyId = randomUUID();
  const conversationId = randomUUID();
  const draftId = randomUUID();
  const draftText = `旧版可读草稿-${label}`;
  let bundle: ServerBundle | null = null;
  const db = await createDbContext({ databaseUrl });
  try {
    expect((await db.runMigrations(previousDir)).at(-1)).toBe('0052_code_context_cache.sql');
    const draftColumnsAt0052 = await db.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'chat_pdf_drafts'
          AND column_name = ANY($1::text[])`, [['attempt_id', 'publication_sealed']]);
    expect(draftColumnsAt0052).toEqual([]);
    await db.query(`INSERT INTO users (id, username, display_name, role, status) VALUES
      ($1, $2, '旧库主人', 'owner', 'active'), ($3, $4, '旧库家人', 'family', 'active')`,
    [ownerId, `legacy_owner_${label}_${randomUUID().slice(0, 6)}`,
      familyId, `legacy_family_${label}_${randomUUID().slice(0, 6)}`]);
    await db.query(`INSERT INTO conversations (id, kind, title, created_by)
      VALUES ($1, 'group', '旧库会话', $2)`, [conversationId, ownerId]);
    await db.query(`INSERT INTO conversation_members (conversation_id, member_type, user_id) VALUES
      ($1, 'user', $2), ($1, 'user', $3)`, [conversationId, ownerId, familyId]);
    const ciphertext = encryptBuffer(Buffer.from(draftText, 'utf8'), testMasterKey,
      Buffer.from(`chat-pdf-v1:${draftId}:${conversationId}:${ownerId}`));
    await db.query(`INSERT INTO chat_pdf_drafts
      (id, conversation_id, uploader_user_id, display_name, state, size_bytes, page_count, truncated,
       text_ciphertext, expires_at)
      VALUES ($1, $2, $3, '旧版可读.pdf', 'readable', 321, 2, FALSE, $4, NOW() + INTERVAL '20 minutes')`,
    [draftId, conversationId, ownerId, ciphertext]);
    const beforeUpgrade = await db.query<{ created_at_text: string; expires_at_text: string; state: string }>(
      `SELECT created_at::text AS created_at_text, expires_at::text AS expires_at_text, state
         FROM chat_pdf_drafts WHERE id = $1`, [draftId]);

    expect(await db.runMigrations()).toEqual([
      '0053_backup_restore_request_identity.sql',
      '0054_code_attention_groups.sql',
      '0055_code_attention_order_epoch.sql',
      '0056_code_attention_visits.sql',
      '0057_code_attention_compat.sql',
      '0058_worker_device_bindings.sql',
    ]);
    expect(await db.runMigrations()).toEqual([]);
    const upgraded = await db.query<{
      attempt_id: string | null; publication_sealed: boolean | null; state: string;
      created_at_text: string; expires_at_text: string; display_name: string;
    }>(`SELECT attempt_id, publication_sealed, state, created_at::text AS created_at_text,
          expires_at::text AS expires_at_text, display_name
        FROM chat_pdf_drafts WHERE id = $1`, [draftId]);
    expect(upgraded).toEqual([{
      attempt_id: null, publication_sealed: null, state: 'readable',
      created_at_text: beforeUpgrade[0]!.created_at_text,
      expires_at_text: beforeUpgrade[0]!.expires_at_text,
      display_name: '旧版可读.pdf',
    }]);
    await db.close();

    bundle = await createApp({
      databaseUrl, logger: false, masterKey: testMasterKey, jwtSecret: testJwtSecret,
      backupKey: testBackupKey, enableBackupScheduler: false,
    });
    const ownerToken = signAccessToken({ sub: ownerId, role: 'owner', tv: 1 }, testJwtSecret);
    const familyToken = signAccessToken({ sub: familyId, role: 'family', tv: 1 }, testJwtSecret);
    const draftUrl = `/api/v1/conversations/${conversationId}/pdf-drafts/${draftId}`;
    const owned = await bundle.app.inject({ method: 'GET', url: draftUrl,
      headers: { authorization: `Bearer ${ownerToken}` } });
    expect(owned.statusCode, owned.body).toBe(200);
    expect(owned.json().data).toMatchObject({
      draftId, displayName: '旧版可读.pdf', sizeBytes: 321, pageCount: 2, status: 'readable',
      truncated: false, failure: null,
    });
    const beforeForbidden = await snapshotRestoreState(bundle.dbContext);
    const forbiddenDraft = await Promise.all([
      bundle.app.inject({ method: 'GET', url: draftUrl, headers: { authorization: `Bearer ${familyToken}` } }),
      bundle.app.inject({ method: 'DELETE', url: draftUrl, headers: { authorization: `Bearer ${familyToken}` } }),
      bundle.app.inject({ method: 'POST', url: `/api/v1/conversations/${conversationId}/messages`,
        headers: { authorization: `Bearer ${familyToken}` },
        payload: { content: '', clientMsgId: randomUUID(), pdfDraftId: draftId } }),
    ]);
    for (const response of forbiddenDraft) {
      expect(response.statusCode).toBe(403);
      expect(response.json().error.code).toBe('PDF_ATTACHMENT_FORBIDDEN');
    }
    expect(await snapshotRestoreState(bundle.dbContext)).toEqual(beforeForbidden);

    const bound = await bundle.app.inject({ method: 'POST', url: `/api/v1/conversations/${conversationId}/messages`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: { content: '', clientMsgId: randomUUID(), pdfDraftId: draftId } });
    expect(bound.statusCode, bound.body).toBe(201);
    const message = bound.json().data.userMessage as { id: string; meta: { pdf: Record<string, unknown> } };
    expect(message.meta.pdf).toMatchObject({
      kind: 'pdf', source: 'local_upload', displayName: '旧版可读.pdf', sizeBytes: 321,
      pageCount: 2, status: 'readable', truncated: false,
    });
    expect(await bundle.dbContext.query(
      `SELECT state, text_ciphertext, bound_message_id::text AS bound_message_id,
              attempt_id, publication_sealed
         FROM chat_pdf_drafts WHERE id = $1`, [draftId])).toEqual([{
      state: 'bound', text_ciphertext: null, bound_message_id: message.id,
      attempt_id: null, publication_sealed: null,
    }]);
    expect(await bundle.dbContext.query(
      'SELECT pdf_send_draft_id::text AS draft_id FROM chat_messages WHERE id = $1', [message.id]))
      .toEqual([{ draft_id: draftId }]);
  } finally {
    if (bundle) await bundle.close().catch(() => undefined);
    await db.close().catch(() => undefined);
    await rm(previousDir, { recursive: true, force: true });
  }
}

/** 核心真实 HTTP + 真库闭环：两种驱动共用，覆盖四态中的成功/未提交、并发、竞争、20 条外与旧客户端。 */
async function runCoreIdentityScenario(databaseUrl: string, label: string) {
  const storage = await startMemoryWebDav();
  const logChunks: string[] = [];
  const loggerStream = new Writable({
    write(chunk, _encoding, callback) {
      logChunks.push(chunk.toString());
      callback();
    },
  });
  const bundle = await createApp({
    databaseUrl,
    logger: true,
    loggerStream,
    masterKey: testMasterKey,
    jwtSecret: testJwtSecret,
    backupKey: testBackupKey,
    enableBackupScheduler: false,
  });
  try {
    const { baseUrl, wsBase } = await startHttp(bundle);
    const { owner, family } = await createOwnerAndFamily(baseUrl, label);
    await configureWebDavHttp(baseUrl, owner.token, storage.endpoint, `s11a-${label}`);
    const seeded = await seedBusinessState(bundle, owner.userId);
    const backup = await createManualBackupHttp(baseUrl, owner.token);
    expect(backup.status).toBe('success');

    // 备份后修改现库，恢复成功时应回到备份内容。
    await bundle.dbContext.query(`UPDATE chat_messages SET content = '备份后修改' WHERE conversation_id = $1`, [seeded.conversationId]);
    await bundle.dbContext.query('DELETE FROM code_session_context_cache');
    await bundle.dbContext.query(
      `UPDATE code_attention_owner_state SET quiet = FALSE, revision = 10 WHERE owner_user_id = $1`,
      [owner.userId]
    );
    await bundle.dbContext.query(`UPDATE code_attention_meta SET forward_from = '2026-09-09T00:00:00Z'`);
    await bundle.dbContext.query(`UPDATE code_messages SET content = '备份后修改' WHERE code_session_id = $1`, [seeded.sessionId]);
    await bundle.dbContext.query(`UPDATE code_sessions SET context_prefs_revision = 9 WHERE id = $1`, [seeded.sessionId]);

    // 列表能力字段、既有字段与鉴权边界。
    const runsOwner = await httpJson(baseUrl, 'GET', '/api/v1/backups/runs', { token: owner.token });
    expect(runsOwner.status).toBe(200);
    expect(runsOwner.body.data.restoreRequestVersion).toBe(1);
    expect(Array.isArray(runsOwner.body.data.items)).toBe(true);
    expect(runsOwner.body.data).toHaveProperty('lastFailedRun');
    expect((await httpJson(baseUrl, 'GET', '/api/v1/backups/runs', { token: family.token })).status).toBe(403);
    expect((await httpJson(baseUrl, 'GET', '/api/v1/backups/runs')).status).toBe(401);
    expect((await httpJson(baseUrl, 'POST', '/api/v1/backups/restore/status', {
      token: family.token, body: { requestId: randomUUID() },
    })).status).toBe(403);
    expect((await httpJson(baseUrl, 'POST', '/api/v1/backups/restore/status', {
      body: { requestId: randomUUID() },
    })).status).toBe(401);
    expect((await httpJson(baseUrl, 'POST', '/api/v1/backups/restore/status', {
      token: 'invalid.token.value', body: { requestId: randomUUID() },
    })).status).toBe(401);
    const badFormat = await httpJson(baseUrl, 'POST', '/api/v1/backups/restore/status', {
      token: owner.token, body: { requestId: 'not-a-uuid' },
    });
    expect(badFormat.status).toBe(400);
    expect(badFormat.body.error.code).toBe('VALIDATION_ERROR');
    expect(badFormat.text).not.toContain('not-a-uuid');
    const extraField = await httpJson(baseUrl, 'POST', '/api/v1/backups/restore/status', {
      token: owner.token, body: { requestId: randomUUID(), objectKey: backup.objectKey },
    });
    expect(extraField.status).toBe(400);
    expect(extraField.body.error.code).toBe('VALIDATION_ERROR');
    const missingField = await httpJson(baseUrl, 'POST', '/api/v1/backups/restore/status', {
      token: owner.token, body: {},
    });
    expect(missingField.status).toBe(400);
    // 接纳前拒绝（角色、请求体）不写任何恢复审计行或请求绑定。
    const rejectedFamily = await httpJson(baseUrl, 'POST', '/api/v1/backups/restore', {
      token: family.token,
      body: { objectKey: backup.objectKey, confirmed: true, requestId: randomUUID() },
    });
    expect(rejectedFamily.status).toBe(403);
    const rejectedInvalidId = await httpJson(baseUrl, 'POST', '/api/v1/backups/restore', {
      token: owner.token,
      body: { objectKey: backup.objectKey, confirmed: true, requestId: 'not-a-uuid' },
    });
    expect(rejectedInvalidId.status).toBe(400);
    expect(rejectedInvalidId.body.error.code).toBe('VALIDATION_ERROR');
    const rejectedNoConfirm = await httpJson(baseUrl, 'POST', '/api/v1/backups/restore', {
      token: owner.token,
      body: { objectKey: backup.objectKey, requestId: randomUUID() },
    });
    expect(rejectedNoConfirm.status).toBe(400);
    expect(await bundle.dbContext.query(
      `SELECT count(*)::int AS count FROM backup_runs WHERE trigger_type = 'restore'`
    )).toEqual([{ count: 0 }]);

    const unknownRequestId = randomUUID();
    const notFound = await httpJson(baseUrl, 'POST', '/api/v1/backups/restore/status', {
      token: owner.token, body: { requestId: unknownRequestId },
    });
    expect(notFound.status).toBe(404);
    expect(notFound.body.error.code).toBe('NOT_FOUND');
    expect(notFound.body.error.userMessage).toBe(RESTORE_REQUEST_NOT_FOUND_MESSAGE);
    expect(notFound.headers.get('cache-control')).toBe('no-store');
    expect(notFound.text).not.toContain(unknownRequestId);
    expect(notFound.text).not.toContain(backup.objectKey);

    // 实时连接：本片不新增恢复广播，旧连接仍按维护门关闭。
    const ownerWs = await connectWsCollector(wsBase, owner.token);
    const familyWs = await connectWsCollector(wsBase, family.token);
    await waitFor(() => ownerWs.events.some((event) => event.type === 'ws.connected'));
    await waitFor(() => familyWs.events.some((event) => event.type === 'ws.connected'));
    const ownerEventsBefore = ownerWs.events.length;
    const familyEventsBefore = familyWs.events.length;

    // 首次提交：下载被测试网关截住，期间可精确查到 accepted_running，同凭证重复只返回 BOUND 且不二次下载。
    const requestIdA = randomUUID();
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
    let gateEnteredResolve!: () => void;
    const gateEntered = new Promise<void>((resolve) => { gateEnteredResolve = resolve; });
    let gateConsumed = false;
    storage.setBeforeGet(async () => {
      if (gateConsumed) return;
      gateConsumed = true;
      gateEnteredResolve();
      await gate;
    });
    const getsBeforeA = storage.getCount();
    const restoreA = httpJson(baseUrl, 'POST', '/api/v1/backups/restore', {
      token: owner.token,
      body: { objectKey: backup.objectKey, confirmed: true, requestId: requestIdA },
    });
    await gateEntered;

    const bindingRowsA = await readBindingRow(bundle.dbContext, owner.userId, requestIdA);
    expect(bindingRowsA).toHaveLength(1);
    const bindingA = bindingRowsA[0]!;
    expect(bindingA.trigger_type).toBe('restore');
    expect(bindingA.status).toBe('running');
    expect(bindingA.object_key).toBe(backup.objectKey);
    expect(bindingA.request_id).toBe(requestIdA);
    expect(bindingA.request_owner_id).toBe(owner.userId);
    expect(bindingA.request_owner_token_version).toBe(1);
    expect(bindingA.id).toMatch(/^[0-9a-f-]{36}$/i);

    const runningStatus = await httpJson(baseUrl, 'POST', '/api/v1/backups/restore/status', {
      token: owner.token, body: { requestId: requestIdA },
    });
    expect(runningStatus.status).toBe(200);
    expect(runningStatus.headers.get('cache-control')).toBe('no-store');
    expect(runningStatus.body.data.request).toMatchObject({
      requestId: requestIdA,
      state: 'accepted_running',
      run: { id: bindingA.id, status: 'running', errorDetail: null },
    });

    const duplicateSameKey = await httpJson(baseUrl, 'POST', '/api/v1/backups/restore', {
      token: owner.token,
      body: { objectKey: backup.objectKey, confirmed: true, requestId: requestIdA },
    });
    expect(duplicateSameKey.status).toBe(409);
    expect(duplicateSameKey.body.error.code).toBe('RESTORE_REQUEST_BOUND');
    expect(duplicateSameKey.body.error.userMessage).toBe(RESTORE_REQUEST_BOUND_MESSAGE);
    expect(duplicateSameKey.text).not.toContain(requestIdA);
    expect(duplicateSameKey.text).not.toContain(bindingA.id);
    const duplicateOtherKey = await httpJson(baseUrl, 'POST', '/api/v1/backups/restore', {
      token: owner.token,
      body: { objectKey: 'other/object.enc', confirmed: true, requestId: requestIdA },
    });
    expect(duplicateOtherKey.status).toBe(409);
    expect(duplicateOtherKey.body.error.code).toBe('RESTORE_REQUEST_BOUND');
    expect((await readBindingRow(bundle.dbContext, owner.userId, requestIdA))[0]).toEqual(bindingA);
    expect(storage.getCount() - getsBeforeA).toBe(1);

    // 另一设备的恢复请求（不同凭证）遇到在途恢复：409 CONFLICT，不绑定、不返回对方审计行。
    const requestIdB = randomUUID();
    const conflictB = await httpJson(baseUrl, 'POST', '/api/v1/backups/restore', {
      token: owner.token,
      body: { objectKey: backup.objectKey, confirmed: true, requestId: requestIdB },
    });
    expect(conflictB.status).toBe(409);
    expect(conflictB.body.error.code).toBe('CONFLICT');
    expect(conflictB.text).not.toContain(requestIdB);
    expect(conflictB.text).not.toContain(bindingA.id);
    expect(await readBindingRow(bundle.dbContext, owner.userId, requestIdB)).toHaveLength(0);
    expect(storage.getCount() - getsBeforeA).toBe(1);
    const statusB = await httpJson(baseUrl, 'POST', '/api/v1/backups/restore/status', {
      token: owner.token, body: { requestId: requestIdB },
    });
    expect(statusB.status).toBe(404);
    expect(statusB.body.error.userMessage).toBe(RESTORE_REQUEST_NOT_FOUND_MESSAGE);

    // 放行下载并确认成功响应只绑定本次请求身份。
    releaseGate();
    const restoredA = await restoreA;
    expect(restoredA.status).toBe(200);
    expect(restoredA.body.data.requestId).toBe(requestIdA);
    owner.token = await loginHttp(baseUrl, owner.username, 'Password#2026');
    family.token = await loginHttp(baseUrl, family.username, 'Family#2026');
    expect(restoredA.body.data.run).toMatchObject({
      id: bindingA.id,
      status: 'success',
      errorDetail: null,
      sha256Hex: backup.sha256Hex,
      sizeBytes: backup.sizeBytes,
    });
    const bindingAfterA = (await readBindingRow(bundle.dbContext, owner.userId, requestIdA))[0]!;
    expect(bindingAfterA.id).toBe(bindingA.id);
    expect(bindingAfterA.request_id).toBe(requestIdA);
    expect(bindingAfterA.request_owner_id).toBe(owner.userId);
    expect(bindingAfterA.request_owner_token_version).toBe(1);
    expect(bindingAfterA.status).toBe('success');
    expect(bindingAfterA.error_detail).toBeNull();
    const successStatus = await httpJson(baseUrl, 'POST', '/api/v1/backups/restore/status', {
      token: owner.token, body: { requestId: requestIdA },
    });
    expect(successStatus.status).toBe(200);
    expect(successStatus.headers.get('cache-control')).toBe('no-store');
    expect(successStatus.body.data.request).toMatchObject({
      requestId: requestIdA,
      state: 'confirmed_success',
      run: { id: bindingA.id, status: 'success', errorDetail: null },
    });
    const duplicateAfterSuccess = await httpJson(baseUrl, 'POST', '/api/v1/backups/restore', {
      token: owner.token,
      body: { objectKey: 'other/after-success.enc', confirmed: true, requestId: requestIdA },
    });
    expect(duplicateAfterSuccess.status).toBe(409);
    expect(duplicateAfterSuccess.body.error.code).toBe('RESTORE_REQUEST_BOUND');

    // 同凭证真正并发：两个请求同时到达，只留一行、只下载并恢复一次，另一请求收到 BOUND。
    const requestIdC = randomUUID();
    let releaseGate2!: () => void;
    const gate2 = new Promise<void>((resolve) => { releaseGate2 = resolve; });
    let gate2EnteredResolve!: () => void;
    const gate2Entered = new Promise<void>((resolve) => { gate2EnteredResolve = resolve; });
    let gate2Consumed = false;
    storage.setBeforeGet(async () => {
      if (gate2Consumed) return;
      gate2Consumed = true;
      gate2EnteredResolve();
      await gate2;
    });
    const getsBeforeC = storage.getCount();
    const concurrentResults: HttpResult[] = [];
    const runConcurrent = (): Promise<HttpResult> => httpJson(baseUrl, 'POST', '/api/v1/backups/restore', {
      token: owner.token,
      body: { objectKey: backup.objectKey, confirmed: true, requestId: requestIdC },
    }).then((result) => {
      concurrentResults.push(result);
      return result;
    });
    const concurrentOne = runConcurrent();
    const concurrentTwo = runConcurrent();
    await gate2Entered;
    await waitFor(() => concurrentResults.some((result) => result.status === 409), 5000);
    releaseGate2();
    const [concurrentA, concurrentB] = await Promise.all([concurrentOne, concurrentTwo]);
    const concurrentSorted = [concurrentA, concurrentB].sort((left, right) => left.status - right.status);
    expect(concurrentSorted.map((result) => result.status)).toEqual([200, 409]);
    expect(concurrentSorted[0]!.body.data.requestId).toBe(requestIdC);
    expect(concurrentSorted[0]!.body.data.run.status).toBe('success');
    expect(concurrentSorted[1]!.body.error.code).toBe('RESTORE_REQUEST_BOUND');
    owner.token = await loginHttp(baseUrl, owner.username, 'Password#2026');
    family.token = await loginHttp(baseUrl, family.username, 'Family#2026');
    expect((await readBindingRow(bundle.dbContext, owner.userId, requestIdC))).toHaveLength(1);
    expect(storage.getCount() - getsBeforeC).toBe(1);
    const statusC = await httpJson(baseUrl, 'POST', '/api/v1/backups/restore/status', {
      token: owner.token, body: { requestId: requestIdC },
    });
    expect(statusC.status).toBe(200);
    expect(statusC.body.data.request.state).toBe('confirmed_success');

    // 最近二十条之外的绑定记录仍按精确索引查询得到。
    for (let index = 1; index <= 25; index += 1) {
      await bundle.dbContext.query(
        `INSERT INTO backup_runs (trigger_type, status, object_key, started_at, finished_at)
         VALUES ('manual', 'success', $1, NOW() + ($2::int * INTERVAL '1 second'), NOW() + ($2::int * INTERVAL '1 second'))`,
        [`filler/${label}-${index}.enc`, index]
      );
    }
    const runsPage = await httpJson(baseUrl, 'GET', '/api/v1/backups/runs', { token: owner.token });
    expect(runsPage.status).toBe(200);
    expect(runsPage.body.data.items).toHaveLength(20);
    expect((runsPage.body.data.items as Array<{ id: string }>).some((item) => item.id === bindingA.id)).toBe(false);
    expect(runsPage.body.data.restoreRequestVersion).toBe(1);
    const statusOutsideTwenty = await httpJson(baseUrl, 'POST', '/api/v1/backups/restore/status', {
      token: owner.token, body: { requestId: requestIdA },
    });
    expect(statusOutsideTwenty.status).toBe(200);
    expect(statusOutsideTwenty.body.data.request).toMatchObject({
      requestId: requestIdA,
      state: 'confirmed_success',
      run: { id: bindingA.id },
    });

    // 恢复成功后的 M1-A/C、M2-C 与 M3 扫描/冻结选择证据。
    const messages = await httpJson(baseUrl, 'GET', `/api/v1/conversations/${seeded.conversationId}/messages`, {
      token: owner.token,
    });
    expect(messages.status).toBe(200);
    expect(messages.text).toContain('东门集合，08:40。');
    expect(messages.text).toContain('春游通知.pdf');
    expect(messages.text).not.toContain('备份后修改');
    expect(await bundle.dbContext.query('SELECT count(*)::int AS count FROM chat_pdf_drafts')).toEqual([{ count: 0 }]);
    const staleDraft = await httpJson(
      baseUrl, 'GET', `/api/v1/conversations/${seeded.conversationId}/pdf-drafts/${seeded.draftId}`, { token: owner.token }
    );
    expect(staleDraft.status).toBe(403);
    expect(staleDraft.body.error.code).toBe('PDF_ATTACHMENT_FORBIDDEN');
    const familyInbox = await httpJson(baseUrl, 'GET', '/api/v1/code/attention', { token: family.token });
    expect(familyInbox.status).toBe(403);
    const ownerInbox = await httpJson(baseUrl, 'GET', '/api/v1/code/attention', { token: owner.token });
    expect(ownerInbox.status).toBe(200);
    const attentionRows = await bundle.dbContext.query<{ quiet: boolean; revision: string; read_at: Date | string | null }>(
      `SELECT s.quiet, s.revision::text AS revision, e.read_at
         FROM code_attention_owner_state s
         JOIN code_attention_events e ON e.owner_user_id = s.owner_user_id
        WHERE s.owner_user_id = $1`,
      [owner.userId]
    );
    expect(attentionRows[0]?.quiet).toBe(true);
    expect(BigInt(attentionRows[0]!.revision)).toBeGreaterThan(5n);
    expect(attentionRows[0]?.read_at).not.toBeNull();
    expect(await bundle.dbContext.query(`SELECT source_revision::text AS source_revision, generation::text AS generation,
        dirty, recent_unread_count::text AS recent_unread_count
      FROM code_attention_group_cache_meta WHERE owner_user_id = $1`, [owner.userId])).toEqual([{
      source_revision: String(attentionRows[0]!.revision), generation: '2', dirty: false, recent_unread_count: '0',
    }]);
    expect(await bundle.dbContext.query(`SELECT kind, source_count::text AS source_count,
        unread_count::text AS unread_count, generation::text AS generation
      FROM code_attention_recent_groups WHERE owner_user_id = $1`, [owner.userId])).toEqual([{
      kind: 'failed', source_count: '1', unread_count: '0', generation: '2',
    }]);
    const [metaRow] = await bundle.dbContext.query<{ forward_from: Date | string }>(
      'SELECT forward_from FROM code_attention_meta'
    );
    expect(new Date(metaRow!.forward_from).toISOString()).toBe('2026-02-03T04:05:06.000Z');
    expect(await bundle.dbContext.query(
      'SELECT scope_key FROM code_session_context_cache WHERE code_session_id = $1', [seeded.sessionId]
    )).toEqual([{ scope_key: 'a'.repeat(64) }]);
    const [codeMessageRow] = await bundle.dbContext.query<{
      content: string; context_exclusion_snapshot: Record<string, unknown>; context_delivery: Record<string, unknown>;
      context_prefs_revision: string;
    }>(
      `SELECT m.content, m.context_exclusion_snapshot, m.context_delivery, s.context_prefs_revision::text AS context_prefs_revision
         FROM code_messages m JOIN code_sessions s ON s.id = m.code_session_id
        WHERE m.id = $1`,
      [seeded.codeMessageId]
    );
    expect(codeMessageRow?.content).toBe('冻结选择证据');
    expect(codeMessageRow?.context_exclusion_snapshot).toMatchObject({ excluded: ['skill:workflow'] });
    expect(codeMessageRow?.context_delivery).toMatchObject({ state: 'delivered', receipt: 'receipt-1' });
    expect(Number(codeMessageRow?.context_prefs_revision)).toBe(4);

    // 零新增恢复实时帧，旧连接仍以 1012 关闭。
    await waitFor(() => ownerWs.ws.readyState === WebSocket.CLOSED);
    await waitFor(() => familyWs.ws.readyState === WebSocket.CLOSED);
    expect(ownerWs.closeCode()).toBe(1012);
    expect(familyWs.closeCode()).toBe(1012);
    expect(ownerWs.events.slice(ownerEventsBefore).filter((event) => /restore|backup/i.test(event.type))).toEqual([]);
    expect(familyWs.events.slice(familyEventsBefore).filter((event) => /restore|backup/i.test(event.type))).toEqual([]);
    await ownerWs.close();
    await familyWs.close();

    // 校验失败但已绑定：状态为 confirmed_not_committed，原数据与草稿保留，同凭证仍要求精确查询。
    const backupForFailure = await createManualBackupHttp(baseUrl, owner.token);
    const stored = Buffer.from(await storage.get(backupForFailure.objectKey));
    stored[stored.length - 3] ^= 0x5a;
    await storage.put(backupForFailure.objectKey, stored);
    const preservedDraftId = randomUUID();
    await bundle.dbContext.query(
      `INSERT INTO chat_pdf_drafts (id, conversation_id, uploader_user_id, display_name, state, expires_at)
       VALUES ($1, $2, $3, '失败保留.pdf', 'unread', NOW() + INTERVAL '10 minutes')`,
      [preservedDraftId, seeded.conversationId, owner.userId]
    );
    const requestIdD = randomUUID();
    const failedRestore = await httpJson(baseUrl, 'POST', '/api/v1/backups/restore', {
      token: owner.token,
      body: { objectKey: backupForFailure.objectKey, confirmed: true, requestId: requestIdD },
    });
    expect(failedRestore.status).toBe(422);
    const bindingD = (await readBindingRow(bundle.dbContext, owner.userId, requestIdD))[0]!;
    expect(bindingD.status).toBe('failed');
    expect(bindingD.error_detail).toBe(RESTORE_VALIDATION_DETAIL);
    expect(bindingD.request_owner_id).toBe(owner.userId);
    expect(bindingD.request_owner_token_version).toBe(1);
    const failedStatus = await httpJson(baseUrl, 'POST', '/api/v1/backups/restore/status', {
      token: owner.token, body: { requestId: requestIdD },
    });
    expect(failedStatus.status).toBe(200);
    expect(failedStatus.body.data.request).toMatchObject({
      requestId: requestIdD,
      state: 'confirmed_not_committed',
      run: { id: bindingD.id, status: 'failed', errorDetail: RESTORE_VALIDATION_DETAIL },
    });
    const duplicateFailed = await httpJson(baseUrl, 'POST', '/api/v1/backups/restore', {
      token: owner.token,
      body: { objectKey: backupForFailure.objectKey, confirmed: true, requestId: requestIdD },
    });
    expect(duplicateFailed.status).toBe(409);
    expect(duplicateFailed.body.error.code).toBe('RESTORE_REQUEST_BOUND');
    expect(await bundle.dbContext.query('SELECT id FROM chat_pdf_drafts')).toEqual([{ id: preservedDraftId }]);
    expect(await bundle.dbContext.query(
      'SELECT attempt_id, publication_sealed FROM chat_pdf_drafts WHERE id = $1', [preservedDraftId]
    )).toEqual([{ attempt_id: null, publication_sealed: null }]);
    expect((await httpJson(
      baseUrl, 'GET', `/api/v1/conversations/${seeded.conversationId}/pdf-drafts/${preservedDraftId}`,
      { token: owner.token }
    )).status).toBe(200);
    const preservedMessages = await httpJson(
      baseUrl, 'GET', `/api/v1/conversations/${seeded.conversationId}/messages`, { token: owner.token }
    );
    expect(preservedMessages.text).toContain('东门集合，08:40。');
    expect(preservedMessages.text).not.toContain('备份后修改');

    // 旧客户端不带凭证仍走原入口与旧响应，不信任请求体中的 runId/主人字段，绑定三列保持为空。
    const oldClientRes = await httpJson(baseUrl, 'POST', '/api/v1/backups/restore', {
      token: owner.token,
      body: {
        objectKey: backup.objectKey,
        confirmed: true,
        runId: randomUUID(),
        requestOwnerId: randomUUID(),
        requestId: undefined,
      },
    });
    expect(oldClientRes.status).toBe(200);
    expect(oldClientRes.body.data).toHaveProperty('run');
    expect(oldClientRes.body.data).not.toHaveProperty('requestId');
    expect(oldClientRes.body.data.run.status).toBe('success');
    owner.token = await loginHttp(baseUrl, owner.username, 'Password#2026');
    const oldRow = await bundle.dbContext.query<{
      id: string; request_id: string | null; request_owner_id: string | null; request_owner_token_version: number | null;
    }>(
      `SELECT id, request_id, request_owner_id, request_owner_token_version FROM backup_runs WHERE id = $1`,
      [oldClientRes.body.data.run.id]
    );
    expect(oldRow[0]).toMatchObject({
      id: oldClientRes.body.data.run.id,
      request_id: null,
      request_owner_id: null,
      request_owner_token_version: null,
    });

    // 查询自身无法读取审计存储时返回 503 INTERNAL_ERROR，不能折算成 404，也不泄露请求凭证或审计 UUID。
    await bundle.dbContext.query('ALTER TABLE backup_runs RENAME TO backup_runs_s11a_unavailable');
    try {
      const storageFailure = await httpJson(baseUrl, 'POST', '/api/v1/backups/restore/status', {
        token: owner.token, body: { requestId: requestIdA },
      });
      expect(storageFailure.status).toBe(503);
      expect(storageFailure.body.error.code).toBe('INTERNAL_ERROR');
      expect(storageFailure.headers.get('cache-control')).toBe('no-store');
      expect(storageFailure.text).not.toContain(requestIdA);
      expect(storageFailure.text).not.toContain(bindingA.id);
    } finally {
      await bundle.dbContext.query('ALTER TABLE backup_runs_s11a_unavailable RENAME TO backup_runs');
    }

    // 服务端日志不记录请求凭证与原始请求体。
    const logText = logChunks.join('');
    expect(logText.length).toBeGreaterThan(0);
    for (const secret of [requestIdA, requestIdB, requestIdC, requestIdD, unknownRequestId]) {
      expect(logText).not.toContain(secret);
    }
    expect(logText).not.toContain('"confirmed":true');
    expect(logText).not.toContain('"objectKey"');
  } finally {
    await bundle.close();
    await storage.close();
  }
}

describe('S11A 恢复请求身份与精确查询', () => {
  it('0053/0054 迁移文件存在且包含请求身份列、分组表索引与 PDF 预留可空列（PGlite 空库、0052 升级、单步与全量清单、约束）', async () => {
    const sql = await readFile(
      new URL('../drizzle/0053_backup_restore_request_identity.sql', import.meta.url),
      'utf8'
    );
    expect(sql).toContain('request_id');
    expect(sql).toContain('request_owner_id');
    expect(sql).toContain('request_owner_token_version');
    expect(sql).toMatch(/UNIQUE INDEX/i);
    const groupsSql = await readFile(
      new URL('../drizzle/0054_code_attention_groups.sql', import.meta.url),
      'utf8'
    );
    for (const token of ['code_attention_group_cache_meta', 'code_attention_recent_groups',
      'idx_attention_recent_source', 'idx_attention_pending_owner', 'idx_attention_ignored_owner',
      'idx_attention_groups_recent', 'idx_attention_groups_session_recent', 'idx_attention_groups_search',
      'ADD COLUMN attempt_id UUID DEFAULT NULL', 'ADD COLUMN publication_sealed BOOLEAN DEFAULT NULL']) {
      expect(groupsSql).toContain(token);
    }
    expect(groupsSql).not.toContain('DROP TABLE');

    const previousDir = await makePreviousMigrationsDir('0052_code_context_cache.sql');
    const through53Dir = await makePreviousMigrationsDir('0053_backup_restore_request_identity.sql');
    const db = await createDbContext({ databaseUrl: 'pglite://memory' });
    try {
      const previous = await db.runMigrations(previousDir);
      expect(previous.at(-1)).toBe('0052_code_context_cache.sql');
      // 单步覆盖：0052 库仅应用 0053 时精确只登记请求身份迁移。
      const singleDb = await createDbContext({ databaseUrl: 'pglite://memory' });
      try {
        expect((await singleDb.runMigrations(previousDir)).at(-1)).toBe('0052_code_context_cache.sql');
        expect(await singleDb.runMigrations(through53Dir)).toEqual(['0053_backup_restore_request_identity.sql']);
        await assertMigrationSchema(singleDb);
        expect(await singleDb.runMigrations()).toEqual([
          '0054_code_attention_groups.sql', '0055_code_attention_order_epoch.sql',
          '0056_code_attention_visits.sql', '0057_code_attention_compat.sql',
          '0058_worker_device_bindings.sql',
        ]);
        expect(await singleDb.runMigrations()).toEqual([]);
        await assertAttentionGroupsSchema(singleDb);
      } finally {
        await singleDb.close();
      }
      const [legacyRestore] = await db.query<{ id: string }>(
        `INSERT INTO backup_runs (trigger_type, status, object_key) VALUES ('restore', 'success', 'legacy.enc') RETURNING id`
      );
      const [legacyManual] = await db.query<{ id: string }>(
        `INSERT INTO backup_runs (trigger_type, status, object_key) VALUES ('manual', 'success', 'manual.enc') RETURNING id`
      );
      // 全量升级精确清单：0052 起依次只应用 0053 与 0054。
      const applied = await db.runMigrations();
      expect(applied).toEqual([
        '0053_backup_restore_request_identity.sql',
        '0054_code_attention_groups.sql',
        '0055_code_attention_order_epoch.sql',
        '0056_code_attention_visits.sql',
        '0057_code_attention_compat.sql',
        '0058_worker_device_bindings.sql',
      ]);
      expect(await db.runMigrations()).toEqual([]);
      await assertMigrationSchema(db);
      await assertAttentionGroupsSchema(db);
      // 0054 两张派生表的约束在真实引擎拒绝非法行，删除整理状态级联清理分组行。
      const [ownerUser] = await db.query<{ id: string }>(
        `INSERT INTO users (username, display_name, role, status)
         VALUES ('s13_migration_owner', 'S13', 'owner', 'active') RETURNING id`
      );
      await db.query('INSERT INTO code_attention_owner_state (owner_user_id) VALUES ($1)', [ownerUser!.id]);
      await db.query('INSERT INTO code_attention_group_cache_meta (owner_user_id) VALUES ($1)', [ownerUser!.id]);
      const insertGroup = (overrides: Partial<Record<string, unknown>> = {}) => db.query(
        `INSERT INTO code_attention_recent_groups
           (owner_user_id, anchor_id, code_session_id, kind, first_at, last_at, source_count, unread_count, generation)
         VALUES ($1, $2, $3, $4, $5::timestamptz, $6::timestamptz, $7, $8, $9)`,
        [ownerUser!.id, randomUUID(), randomUUID(), overrides.kind ?? 'failed',
          overrides.first ?? '2026-01-01T00:00:00Z', overrides.last ?? '2026-01-01T00:01:00Z',
          overrides.sourceCount ?? 2, overrides.unreadCount ?? 1, overrides.generation ?? 0]
      );
      await insertGroup();
      await expectDbErrorCode(() => insertGroup({ kind: 'approval' }), '23514');
      await expectDbErrorCode(() => insertGroup({ first: '2026-01-01T00:02:00Z', last: '2026-01-01T00:01:00Z' }), '23514');
      await expectDbErrorCode(() => insertGroup({ sourceCount: 0 }), '23514');
      await expectDbErrorCode(() => insertGroup({ sourceCount: 2, unreadCount: 3 }), '23514');
      await expectDbErrorCode(() => insertGroup({ generation: -1 }), '23514');
      await expectDbErrorCode(() => db.query('UPDATE code_attention_group_cache_meta SET source_revision = -1 WHERE owner_user_id = $1', [ownerUser!.id]), '23514');
      await db.query('DELETE FROM code_attention_owner_state WHERE owner_user_id = $1', [ownerUser!.id]);
      expect(await db.query('SELECT 1 FROM code_attention_recent_groups WHERE owner_user_id = $1', [ownerUser!.id])).toEqual([]);
      expect(await db.query('SELECT 1 FROM code_attention_group_cache_meta WHERE owner_user_id = $1', [ownerUser!.id])).toEqual([]);
      const legacyRows = await db.query(
        `SELECT id, request_id, request_owner_id, request_owner_token_version
           FROM backup_runs WHERE id = ANY($1::uuid[]) ORDER BY id`,
        [[legacyRestore!.id, legacyManual!.id]]
      );
      expect(legacyRows).toHaveLength(2);
      for (const row of legacyRows) {
        expect(row).toMatchObject({ request_id: null, request_owner_id: null, request_owner_token_version: null });
      }

      const ownerA = randomUUID();
      const ownerB = randomUUID();
      const requestId = randomUUID();
      const insertBound = (ownerId: string, request: string, trigger = 'restore', tv = 1) =>
        db.query(
          `INSERT INTO backup_runs (trigger_type, status, request_id, request_owner_id, request_owner_token_version)
           VALUES ($1, 'failed', $2, $3, $4) RETURNING id`,
          [trigger, request, ownerId, tv]
        );
      // 全空或全非空、仅 restore、正整数版本与唯一部分索引约束。
      await expectDbErrorCode(
        () => db.query(
          `INSERT INTO backup_runs (trigger_type, status, request_id) VALUES ('restore', 'failed', $1)`,
          [randomUUID()]
        ),
        '23514'
      );
      await expectDbErrorCode(
        () => db.query(
          `INSERT INTO backup_runs (trigger_type, status, request_owner_id) VALUES ('restore', 'failed', $1)`,
          [randomUUID()]
        ),
        '23514'
      );
      await expectDbErrorCode(
        () => insertBound(ownerA, randomUUID(), 'manual', 1),
        '23514'
      );
      await expectDbErrorCode(
        () => insertBound(ownerA, randomUUID(), 'restore', 0),
        '23514'
      );
      await insertBound(ownerA, requestId, 'restore', 1);
      await expectDbErrorCode(
        () => insertBound(ownerA, requestId, 'restore', 2),
        '23505'
      );
      const [otherOwner] = await insertBound(ownerB, requestId, 'restore', 1) as Array<{ id: string }>;
      expect(otherOwner?.id).toBeTruthy();
      await db.query(
        `INSERT INTO backup_runs (trigger_type, status, object_key) VALUES ('manual', 'success', 'new-manual.enc')`
      );
    } finally {
      await db.close();
      await rm(previousDir, { recursive: true, force: true });
    }
  });

  it('PGlite 核心请求身份闭环：接受运行/成功/确认未提交、并发竞争、20 条外、旧客户端与日志脱敏', async () => {
    await runCoreIdentityScenario('pglite://memory', 'pglite-core');
  }, 120_000);

  it('PGlite 持久库重启：待核验维护期精确查询、权限与绑定原值，及已绑定 running 无标记确认写前中断', async () => {
    const storage = await startMemoryWebDav();
    const dir = await mkdtemp(path.join(os.tmpdir(), 'nbot-s11a-pglite-restart-'));
    const databaseUrl = `pglite://${dir}`;
    let app1: ServerBundle | null = null;
    let app2: ServerBundle | null = null;
    let app3: ServerBundle | null = null;
    try {
      app1 = await createApp({
        databaseUrl,
        logger: false,
        masterKey: testMasterKey,
        jwtSecret: testJwtSecret,
        backupKey: testBackupKey,
        enableBackupScheduler: false,
      });
      const http1 = await startHttp(app1);
      const { owner, family } = await createOwnerAndFamily(http1.baseUrl, 'restart');
      await configureWebDavHttp(http1.baseUrl, owner.token, storage.endpoint, 'restart');
      const seeded = await seedBusinessState(app1, owner.userId);
      const backup = await createManualBackupHttp(http1.baseUrl, owner.token);

      // 真实请求凭证完成一次恢复，随后模拟提交成功但待核验标记未清除且迁移证据暂不可读。
      const requestId = randomUUID();
      const restored = await httpJson(http1.baseUrl, 'POST', '/api/v1/backups/restore', {
        token: owner.token,
        body: { objectKey: backup.objectKey, confirmed: true, requestId },
      });
      expect(restored.status).toBe(200);
      const run = restored.body.data.run as { id: string; sha256Hex: string; sizeBytes: number };
      const originalBinding = (await readBindingRow(app1.dbContext, owner.userId, requestId))[0]!;
      await app1.dbContext.query(
        `UPDATE backup_runs SET error_detail = $2 WHERE id = $1`,
        [run.id, buildRestorePendingMarker(run.sha256Hex, run.sizeBytes)]
      );
      const bindingBefore = (await readBindingRow(app1.dbContext, owner.userId, requestId))[0]!;
      expect(bindingBefore.id).toBe(originalBinding.id);
      expect(bindingBefore.request_id).toBe(originalBinding.request_id);
      expect(bindingBefore.request_owner_id).toBe(originalBinding.request_owner_id);
      expect(bindingBefore.request_owner_token_version).toBe(originalBinding.request_owner_token_version);
      await app1.dbContext.query('ALTER TABLE _nbot_migrations RENAME TO _nbot_migrations_s11a_bak');
      await app1.close();
      app1 = null;

      app2 = await createApp({
        databaseUrl,
        logger: false,
        masterKey: testMasterKey,
        jwtSecret: testJwtSecret,
        backupKey: testBackupKey,
        enableBackupScheduler: false,
      });
      expect(app2.backupService.getMaintenanceState().phase).toBe('pending-verification');
      const http2 = await startHttp(app2);

      // 维护期间：精确查询按持久绑定返回 pending_verification，业务请求仍 503，家人 403、未登录 401、错凭证 404。
      const pendingStatus = await httpJson(http2.baseUrl, 'POST', '/api/v1/backups/restore/status', {
        token: owner.token, body: { requestId },
      });
      expect(pendingStatus.status).toBe(200);
      expect(pendingStatus.headers.get('cache-control')).toBe('no-store');
      expect(pendingStatus.body.data.request).toMatchObject({
        requestId,
        state: 'pending_verification',
        run: { id: run.id, status: 'running', errorDetail: RESTORE_PENDING_MESSAGE, finishedAt: null },
      });
      expect((await httpJson(http2.baseUrl, 'POST', '/api/v1/backups/restore/status', {
        token: family.token, body: { requestId },
      })).status).toBe(403);
      expect((await httpJson(http2.baseUrl, 'POST', '/api/v1/backups/restore/status', {
        body: { requestId },
      })).status).toBe(401);
      const wrongVersionToken = signAccessToken({ sub: owner.userId, role: 'owner', tv: 99 }, testJwtSecret);
      const tvMismatch = await httpJson(http2.baseUrl, 'POST', '/api/v1/backups/restore/status', {
        token: wrongVersionToken, body: { requestId },
      });
      expect(tvMismatch.status).toBe(404);
      expect(tvMismatch.body.error.userMessage).toBe(RESTORE_REQUEST_NOT_FOUND_MESSAGE);
      const wrongSubToken = signAccessToken({ sub: randomUUID(), role: 'owner', tv: 1 }, testJwtSecret);
      const subMismatch = await httpJson(http2.baseUrl, 'POST', '/api/v1/backups/restore/status', {
        token: wrongSubToken, body: { requestId },
      });
      expect(subMismatch.status).toBe(404);
      expect(tvMismatch.text).not.toContain(requestId);
      expect(subMismatch.text).not.toContain(requestId);
      expect((await httpJson(http2.baseUrl, 'POST', '/api/v1/backups/restore/status', {
        token: owner.token, body: { requestId: randomUUID() },
      })).status).toBe(404);
      expect((await httpJson(http2.baseUrl, 'GET', '/api/v1/memories?tier=shared', {
        token: owner.token,
      })).status).toBe(503);
      expect((await httpJson(http2.baseUrl, 'GET', '/api/v1/health')).status).toBe(200);
      const runsDuringPending = await httpJson(http2.baseUrl, 'GET', '/api/v1/backups/runs', {
        token: owner.token,
      });
      expect(runsDuringPending.status).toBe(200);
      expect(runsDuringPending.body.data.restoreRequestVersion).toBe(1);
      const bindingDuringPending = (await readBindingRow(app2.dbContext, owner.userId, requestId))[0]!;
      expect(bindingDuringPending.id).toBe(bindingBefore.id);
      expect(bindingDuringPending.request_id).toBe(bindingBefore.request_id);
      expect(bindingDuringPending.request_owner_id).toBe(bindingBefore.request_owner_id);
      expect(bindingDuringPending.request_owner_token_version).toBe(bindingBefore.request_owner_token_version);
      expect(bindingDuringPending.error_detail).toMatch(/^NBOT_RESTORE_PENDING_V1:/);

      // 证据恢复可读后，仅在精确查询中按原审计 UUID 复核并投影成功，绑定三列原值不变。
      await app2.dbContext.query('ALTER TABLE _nbot_migrations_s11a_bak RENAME TO _nbot_migrations');
      const resolvedStatus = await httpJson(http2.baseUrl, 'POST', '/api/v1/backups/restore/status', {
        token: owner.token, body: { requestId },
      });
      expect(resolvedStatus.status).toBe(200);
      expect(resolvedStatus.body.data.request).toMatchObject({
        requestId,
        state: 'confirmed_success',
        run: { id: run.id, status: 'success', errorDetail: null },
      });
      expect(app2.backupService.getMaintenanceState().phase).toBe('open');
      // S21：恢复推进数据代并吊销旧会话；维护开放后通过原显式登录入口取得当前代凭据。
      owner.token = await loginHttp(http2.baseUrl, owner.username, 'Password#2026');
      family.token = await loginHttp(http2.baseUrl, family.username, 'Family#2026');
      expect((await httpJson(http2.baseUrl, 'GET', '/api/v1/memories?tier=shared', {
        token: owner.token,
      })).status).toBe(200);
      const bindingAfterResolve = (await readBindingRow(app2.dbContext, owner.userId, requestId))[0]!;
      expect(bindingAfterResolve).toMatchObject({
        id: bindingBefore.id,
        trigger_type: 'restore',
        status: 'success',
        object_key: bindingBefore.object_key,
        error_detail: null,
        request_id: bindingBefore.request_id,
        request_owner_id: bindingBefore.request_owner_id,
        request_owner_token_version: bindingBefore.request_owner_token_version,
      });

      // 已绑定但仍是 running 且没有标记：重启时取得独占引擎确认写前中断，把同一行转为 failed，不改绑定。
      const crashedRequestId = randomUUID();
      const [crashedRow] = await app2.dbContext.query<{ id: string }>(
        `INSERT INTO backup_runs
           (trigger_type, status, object_key, request_id, request_owner_id, request_owner_token_version)
         VALUES ('restore', 'running', 'crashed/prewrite.enc', $1, $2, 1) RETURNING id`,
        [crashedRequestId, owner.userId]
      );
      await app2.dbContext.query('DELETE FROM chat_pdf_drafts');
      await app2.dbContext.query(`UPDATE chat_messages SET content = '重启后原记录保留' WHERE conversation_id = $1 AND sender_type = 'user'`, [seeded.conversationId]);
      await app2.close();
      app2 = null;

      app3 = await createApp({
        databaseUrl,
        logger: false,
        masterKey: testMasterKey,
        jwtSecret: testJwtSecret,
        backupKey: testBackupKey,
        enableBackupScheduler: false,
      });
      expect(app3.backupService.getMaintenanceState().phase).toBe('open');
      const http3 = await startHttp(app3);
      const crashedRowAfter = await app3.dbContext.query<{
        id: string; status: string; error_detail: string | null;
        request_id: string | null; request_owner_id: string | null; request_owner_token_version: number | null;
      }>(
        `SELECT id, status, error_detail, request_id, request_owner_id, request_owner_token_version
           FROM backup_runs WHERE request_owner_id = $1 AND request_id = $2`,
        [owner.userId, crashedRequestId]
      );
      expect(crashedRowAfter).toEqual([{
        id: crashedRow!.id,
        status: 'failed',
        error_detail: RESTORE_UNCOMMITTED_DETAIL,
        request_id: crashedRequestId,
        request_owner_id: owner.userId,
        request_owner_token_version: 1,
      }]);
      const crashedStatus = await httpJson(http3.baseUrl, 'POST', '/api/v1/backups/restore/status', {
        token: owner.token, body: { requestId: crashedRequestId },
      });
      expect(crashedStatus.status).toBe(200);
      expect(crashedStatus.body.data.request).toMatchObject({
        requestId: crashedRequestId,
        state: 'confirmed_not_committed',
        run: { id: crashedRow!.id, status: 'failed', errorDetail: RESTORE_UNCOMMITTED_DETAIL },
      });
      expect((await httpJson(http3.baseUrl, 'GET', `/api/v1/conversations/${seeded.conversationId}/messages`, {
        token: owner.token,
      })).text).toContain('重启后原记录保留');
    } finally {
      if (app1) await app1.close().catch(() => undefined);
      if (app2) await app2.close().catch(() => undefined);
      if (app3) await app3.close().catch(() => undefined);
      await storage.close();
      await rm(dir, { recursive: true, force: true });
    }
  }, 180_000);

  it.runIf(hasPostgres)('PG 核心请求身份闭环（真 HTTP、真库与原生归档）', async () => {
    const url = await dispatchDatabaseUrl();
    await runCoreIdentityScenario(url, 'pg-core');
  }, 180_000);

  it.runIf(hasPostgres)('PG 四态与维护期权限：待核验投影、业务 503、精确查询无业务表依赖与绑定不变', async () => {
    const storage = await startMemoryWebDav();
    const dbUrl = await dispatchDatabaseUrl();
    const faults: RestoreFaultHooks = { loseCommitReceipt: true, controlUnavailable: true };
    const bundle = await createApp({
      databaseUrl: dbUrl,
      logger: false,
      masterKey: testMasterKey,
      jwtSecret: testJwtSecret,
      backupKey: testBackupKey,
      enableBackupScheduler: false,
      restoreFaults: faults,
    });
    try {
      const { baseUrl } = await startHttp(bundle);
      const { owner, family } = await createOwnerAndFamily(baseUrl, 'pgpending');
      await configureWebDavHttp(baseUrl, owner.token, storage.endpoint, 'pgpending');
      const seeded = await seedBusinessState(bundle, owner.userId);
      const backup = await createManualBackupHttp(baseUrl, owner.token);
      await bundle.dbContext.query(`UPDATE chat_messages SET content = 'pending-mutated' WHERE conversation_id = $1`, [seeded.conversationId]);

      const requestId = randomUUID();
      const pendingRestore = await httpJson(baseUrl, 'POST', '/api/v1/backups/restore', {
        token: owner.token,
        body: { objectKey: backup.objectKey, confirmed: true, requestId },
      });
      expect(pendingRestore.status).toBe(503);
      expect(pendingRestore.body.error.userMessage).toBe(RESTORE_PENDING_MESSAGE);
      const binding = (await readBindingRow(bundle.dbContext, owner.userId, requestId))[0]!;
      expect(binding.status).toBe('success');
      expect(binding.error_detail?.startsWith('NBOT_RESTORE_PENDING_V1:')).toBe(true);
      expect(bundle.backupService.getMaintenanceState().phase).toBe('pending-verification');

      const pendingStatus = await httpJson(baseUrl, 'POST', '/api/v1/backups/restore/status', {
        token: owner.token, body: { requestId },
      });
      expect(pendingStatus.status).toBe(200);
      expect(pendingStatus.headers.get('cache-control')).toBe('no-store');
      expect(pendingStatus.body.data.request).toMatchObject({
        requestId,
        state: 'pending_verification',
        run: { id: binding.id, status: 'running', errorDetail: RESTORE_PENDING_MESSAGE, finishedAt: null },
      });
      expect((await httpJson(baseUrl, 'POST', '/api/v1/backups/restore/status', {
        token: family.token, body: { requestId },
      })).status).toBe(403);
      expect((await httpJson(baseUrl, 'POST', '/api/v1/backups/restore/status', {
        body: { requestId },
      })).status).toBe(401);
      expect((await httpJson(baseUrl, 'POST', '/api/v1/backups/restore/status', {
        token: signAccessToken({ sub: owner.userId, role: 'owner', tv: 5 }, testJwtSecret),
        body: { requestId },
      })).status).toBe(404);
      expect((await httpJson(baseUrl, 'POST', '/api/v1/backups/restore/status', {
        token: owner.token, body: { requestId: randomUUID() },
      })).status).toBe(404);
      expect((await httpJson(baseUrl, 'GET', '/api/v1/memories?tier=shared', {
        token: owner.token,
      })).status).toBe(503);
      expect((await httpJson(baseUrl, 'GET', '/api/v1/health')).status).toBe(200);
      const runsPending = await httpJson(baseUrl, 'GET', '/api/v1/backups/runs', { token: owner.token });
      expect(runsPending.status).toBe(200);
      expect(runsPending.body.data.restoreRequestVersion).toBe(1);
      expect((await httpJson(baseUrl, 'GET', '/api/v1/backups/runs', { token: family.token })).status).toBe(403);
      const duplicatePending = await httpJson(baseUrl, 'POST', '/api/v1/backups/restore', {
        token: owner.token,
        body: { objectKey: backup.objectKey, confirmed: true, requestId },
      });
      expect(duplicatePending.status).toBe(409);
      expect(duplicatePending.body.error.code).toBe('RESTORE_REQUEST_BOUND');
      const otherRequestId = randomUUID();
      const conflictPending = await httpJson(baseUrl, 'POST', '/api/v1/backups/restore', {
        token: owner.token,
        body: { objectKey: backup.objectKey, confirmed: true, requestId: otherRequestId },
      });
      expect(conflictPending.status).toBe(409);
      expect(conflictPending.body.error.code).toBe('CONFLICT');
      expect(await readBindingRow(bundle.dbContext, owner.userId, otherRequestId)).toHaveLength(0);
      expect(conflictPending.text).not.toContain(binding.id);

      // 控制连接恢复后，只在精确查询中按原审计 UUID 复核并确认为成功，业务门重新开放。
      faults.controlUnavailable = false;
      faults.loseCommitReceipt = false;
      const resolved = await httpJson(baseUrl, 'POST', '/api/v1/backups/restore/status', {
        token: owner.token, body: { requestId },
      });
      expect(resolved.status).toBe(200);
      expect(resolved.body.data.request).toMatchObject({
        requestId,
        state: 'confirmed_success',
        run: { id: binding.id, status: 'success', errorDetail: null },
      });
      expect(bundle.backupService.getMaintenanceState().phase).toBe('open');
      owner.token = await loginHttp(baseUrl, owner.username, 'Password#2026');
      expect((await httpJson(baseUrl, 'GET', '/api/v1/memories?tier=shared', {
        token: owner.token,
      })).status).toBe(200);
      const bindingAfterSaved = (await readBindingRow(bundle.dbContext, owner.userId, requestId))[0]!;
      expect(bindingAfterSaved.id).toBe(binding.id);
      expect(bindingAfterSaved.request_owner_id).toBe(owner.userId);
      expect(bindingAfterSaved.request_owner_token_version).toBe(1);
      expect(bindingAfterSaved.error_detail).toBeNull();

      // 待核验后确认未提交：同一行转 failed，原数据与草稿保留，绑定三列仍不变。
      const preservedDraftId = randomUUID();
      await bundle.dbContext.query(
        `INSERT INTO chat_pdf_drafts (id, conversation_id, uploader_user_id, display_name, state, expires_at)
         VALUES ($1, $2, $3, '待核验保留.pdf', 'unread', NOW() + INTERVAL '10 minutes')`,
        [preservedDraftId, seeded.conversationId, owner.userId]
      );
      await bundle.dbContext.query(`UPDATE chat_messages SET content = 'rollback-current' WHERE conversation_id = $1 AND sender_type = 'user'`, [seeded.conversationId]);
      faults.failBeforeCommit = true;
      faults.loseRollbackReceipt = true;
      faults.controlUnavailable = true;
      const requestId2 = randomUUID();
      const pendingAgain = await httpJson(baseUrl, 'POST', '/api/v1/backups/restore', {
        token: owner.token,
        body: { objectKey: backup.objectKey, confirmed: true, requestId: requestId2 },
      });
      expect(pendingAgain.status).toBe(503);
      expect(bundle.backupService.getMaintenanceState().phase).toBe('pending-verification');
      const pendingAgainStatus = await httpJson(baseUrl, 'POST', '/api/v1/backups/restore/status', {
        token: owner.token, body: { requestId: requestId2 },
      });
      expect(pendingAgainStatus.status).toBe(200);
      expect(pendingAgainStatus.body.data.request.state).toBe('pending_verification');
      faults.controlUnavailable = false;
      const uncommittedStatus = await httpJson(baseUrl, 'POST', '/api/v1/backups/restore/status', {
        token: owner.token, body: { requestId: requestId2 },
      });
      expect(uncommittedStatus.status).toBe(200);
      expect(uncommittedStatus.body.data.request).toMatchObject({
        requestId: requestId2,
        state: 'confirmed_not_committed',
        run: { status: 'failed', errorDetail: RESTORE_UNCOMMITTED_DETAIL },
      });
      expect(bundle.backupService.getMaintenanceState().phase).toBe('open');
      owner.token = await loginHttp(baseUrl, owner.username, 'Password#2026');
      expect(await bundle.dbContext.query('SELECT id FROM chat_pdf_drafts')).toEqual([{ id: preservedDraftId }]);
      expect(await bundle.dbContext.query(
        `SELECT content FROM chat_messages WHERE conversation_id = $1 AND sender_type = 'user'`,
        [seeded.conversationId]
      )).toEqual([{ content: 'rollback-current' }]);
      const binding2 = (await readBindingRow(bundle.dbContext, owner.userId, requestId2))[0]!;
      expect(binding2.status).toBe('failed');
      expect(binding2.request_owner_id).toBe(owner.userId);
      expect(binding2.request_owner_token_version).toBe(1);
      expect((await httpJson(baseUrl, 'GET', '/api/v1/memories?tier=shared', {
        token: owner.token,
      })).status).toBe(200);
    } finally {
      await bundle.close();
      await storage.close();
    }
  }, 180_000);

  it.runIf(hasPostgres)('PG 维护期无业务表依赖：锁住 users 时精确查询与列表仍按 401/403/404 返回，竞争不绑定', async () => {
    const storage = await startMemoryWebDav();
    const dbUrl = await dispatchDatabaseUrl();
    const bundle = await createApp({
      databaseUrl: dbUrl,
      logger: false,
      masterKey: testMasterKey,
      jwtSecret: testJwtSecret,
      backupKey: testBackupKey,
      enableBackupScheduler: false,
    });
    const lockHolder = new pg.Client({ connectionString: dbUrl });
    const usersLockHolder = new pg.Client({ connectionString: dbUrl });
    try {
      const { baseUrl, wsBase } = await startHttp(bundle);
      const { owner, family } = await createOwnerAndFamily(baseUrl, 'pgmaint');
      await configureWebDavHttp(baseUrl, owner.token, storage.endpoint, 'pgmaint');
      const seeded = await seedBusinessState(bundle, owner.userId);
      const backup = await createManualBackupHttp(baseUrl, owner.token);
      await bundle.dbContext.query(`UPDATE chat_messages SET content = 'maint-current' WHERE conversation_id = $1`, [seeded.conversationId]);

      await lockHolder.connect();
      await usersLockHolder.connect();
      await lockHolder.query('SELECT pg_advisory_lock($1, $2)', [RESTORE_DB_LOCK_KEY_1, RESTORE_DB_LOCK_KEY_2]);

      const requestId = randomUUID();
      const restorePromise = httpJson(baseUrl, 'POST', '/api/v1/backups/restore', {
        token: owner.token,
        body: { objectKey: backup.objectKey, confirmed: true, requestId },
      });
      await waitFor(() => bundle.backupService.getMaintenanceState().phase === 'restoring', 20_000);
      // 锁住可能被替换的业务表 users，验证维护期精确查询与列表不读取业务表也不会被业务锁阻塞。
      await usersLockHolder.query('BEGIN');
      await usersLockHolder.query('LOCK TABLE users IN ACCESS EXCLUSIVE MODE');

      const ownerWs = await connectWsCollector(wsBase, owner.token).catch(() => null);
      const eventsBefore = ownerWs?.events.length ?? 0;
      const started = Date.now();
      const runningStatus = await httpJson(baseUrl, 'POST', '/api/v1/backups/restore/status', {
        token: owner.token, body: { requestId },
      });
      expect(runningStatus.status).toBe(200);
      expect(runningStatus.headers.get('cache-control')).toBe('no-store');
      expect(runningStatus.body.data.request).toMatchObject({
        requestId,
        state: 'accepted_running',
        run: { status: 'running', errorDetail: null },
      });
      const binding = (await readBindingRow(bundle.dbContext, owner.userId, requestId))[0]!;
      expect(binding.request_owner_id).toBe(owner.userId);
      expect(binding.request_owner_token_version).toBe(1);
      const runsDuring = await httpJson(baseUrl, 'GET', '/api/v1/backups/runs', { token: owner.token });
      expect(runsDuring.status).toBe(200);
      expect(runsDuring.body.data.restoreRequestVersion).toBe(1);
      expect((await httpJson(baseUrl, 'POST', '/api/v1/backups/restore/status', {
        body: { requestId },
      })).status).toBe(401);
      expect((await httpJson(baseUrl, 'POST', '/api/v1/backups/restore/status', {
        token: 'bad.token.value', body: { requestId },
      })).status).toBe(401);
      expect((await httpJson(baseUrl, 'POST', '/api/v1/backups/restore/status', {
        token: family.token, body: { requestId },
      })).status).toBe(403);
      expect((await httpJson(baseUrl, 'GET', '/api/v1/backups/runs', {
        token: family.token,
      })).status).toBe(403);
      expect((await httpJson(baseUrl, 'GET', '/api/v1/backups/runs')).status).toBe(401);
      expect((await httpJson(baseUrl, 'POST', '/api/v1/backups/restore/status', {
        token: signAccessToken({ sub: owner.userId, role: 'owner', tv: 7 }, testJwtSecret),
        body: { requestId },
      })).status).toBe(404);
      expect((await httpJson(baseUrl, 'POST', '/api/v1/backups/restore/status', {
        token: signAccessToken({ sub: randomUUID(), role: 'owner', tv: 1 }, testJwtSecret),
        body: { requestId },
      })).status).toBe(404);
      expect((await httpJson(baseUrl, 'GET', '/api/v1/memories?tier=shared', {
        token: owner.token,
      })).status).toBe(503);
      expect((await httpJson(baseUrl, 'GET', '/api/v1/health')).status).toBe(200);
      expect(Date.now() - started).toBeLessThan(5000);

      // 同凭证重复在维护期仍返回 BOUND；不同凭证返回 CONFLICT 且不写绑定。
      const duplicate = await httpJson(baseUrl, 'POST', '/api/v1/backups/restore', {
        token: owner.token,
        body: { objectKey: backup.objectKey, confirmed: true, requestId },
      });
      expect(duplicate.status).toBe(409);
      expect(duplicate.body.error.code).toBe('RESTORE_REQUEST_BOUND');
      const otherRequestId = randomUUID();
      const conflict = await httpJson(baseUrl, 'POST', '/api/v1/backups/restore', {
        token: owner.token,
        body: { objectKey: backup.objectKey, confirmed: true, requestId: otherRequestId },
      });
      expect(conflict.status).toBe(409);
      expect(conflict.body.error.code).toBe('CONFLICT');
      expect(await readBindingRow(bundle.dbContext, owner.userId, otherRequestId)).toHaveLength(0);
      if (ownerWs) {
        expect(ownerWs.events.slice(eventsBefore).filter((event) => /restore|backup/i.test(event.type))).toEqual([]);
        await ownerWs.close();
      }

      await usersLockHolder.query('ROLLBACK');
      await lockHolder.query('SELECT pg_advisory_unlock($1, $2)', [RESTORE_DB_LOCK_KEY_1, RESTORE_DB_LOCK_KEY_2]);
      const restored = await restorePromise;
      expect(restored.status).toBe(200);
      expect(restored.body.data.requestId).toBe(requestId);
      expect(restored.body.data.run.id).toBe(binding.id);
      expect(restored.body.data.run.status).toBe('success');
      owner.token = await loginHttp(baseUrl, owner.username, 'Password#2026');
      const finalBinding = (await readBindingRow(bundle.dbContext, owner.userId, requestId))[0]!;
      expect(finalBinding.id).toBe(binding.id);
      expect(finalBinding.request_owner_id).toBe(owner.userId);
      expect(finalBinding.request_owner_token_version).toBe(1);
      const finalStatus = await httpJson(baseUrl, 'POST', '/api/v1/backups/restore/status', {
        token: owner.token, body: { requestId },
      });
      expect(finalStatus.status).toBe(200);
      expect(finalStatus.body.data.request.state).toBe('confirmed_success');
      expect((await httpJson(baseUrl, 'GET', '/api/v1/memories?tier=shared', {
        token: owner.token,
      })).status).toBe(200);
    } finally {
      await usersLockHolder.query('ROLLBACK').catch(() => undefined);
      await usersLockHolder.end().catch(() => undefined);
      await lockHolder.end().catch(() => undefined);
      await bundle.close();
      await storage.close();
    }
  }, 180_000);

  it.runIf(hasPostgres)('PG 启动已绑定 running 无标记：恢复锁不可得保留待核验，释放后查询按原 UUID 确认写前中断', async () => {
    const dbUrl = await dispatchDatabaseUrl();
    const lockHolder = new pg.Client({ connectionString: dbUrl });
    let app1: ServerBundle | null = null;
    let app2: ServerBundle | null = null;
    try {
      app1 = await createApp({
        databaseUrl: dbUrl,
        logger: false,
        masterKey: testMasterKey,
        jwtSecret: testJwtSecret,
        backupKey: testBackupKey,
        enableBackupScheduler: false,
      });
      const http1 = await startHttp(app1);
      const { owner, family } = await createOwnerAndFamily(http1.baseUrl, 'pgstartup');
      const seeded = await seedBusinessState(app1, owner.userId);
      const requestId = randomUUID();
      const [crashedRow] = await app1.dbContext.query<{ id: string }>(
        `INSERT INTO backup_runs
           (trigger_type, status, object_key, request_id, request_owner_id, request_owner_token_version)
         VALUES ('restore', 'running', 'startup/prewrite.enc', $1, $2, 1) RETURNING id`,
        [requestId, owner.userId]
      );
      await app1.dbContext.query('DELETE FROM chat_pdf_drafts');
      await app1.dbContext.query(`UPDATE chat_messages SET content = 'startup-preserved' WHERE conversation_id = $1 AND sender_type = 'user'`, [seeded.conversationId]);
      await app1.close();
      app1 = null;

      await lockHolder.connect();
      await lockHolder.query('SELECT pg_advisory_lock($1, $2)', [RESTORE_DB_LOCK_KEY_1, RESTORE_DB_LOCK_KEY_2]);
      app2 = await createApp({
        databaseUrl: dbUrl,
        logger: false,
        masterKey: testMasterKey,
        jwtSecret: testJwtSecret,
        backupKey: testBackupKey,
        enableBackupScheduler: false,
        restoreVerifyTimeoutMs: 1200,
      });
      expect(app2.backupService.getMaintenanceState().phase).toBe('pending-verification');
      expect(app2.backupService.getMaintenanceState().pendingRunId).toBe(crashedRow!.id);
      const http2 = await startHttp(app2);
      const pendingStatus = await httpJson(http2.baseUrl, 'POST', '/api/v1/backups/restore/status', {
        token: owner.token, body: { requestId },
      });
      expect(pendingStatus.status).toBe(200);
      expect(pendingStatus.body.data.request).toMatchObject({
        requestId,
        state: 'pending_verification',
        run: { id: crashedRow!.id, status: 'running', errorDetail: RESTORE_PENDING_MESSAGE },
      });
      expect((await httpJson(http2.baseUrl, 'POST', '/api/v1/backups/restore/status', {
        token: family.token, body: { requestId },
      })).status).toBe(403);
      expect((await httpJson(http2.baseUrl, 'GET', '/api/v1/memories?tier=shared', {
        token: owner.token,
      })).status).toBe(503);
      const bindingPending = (await readBindingRow(app2.dbContext, owner.userId, requestId))[0]!;
      expect(bindingPending.status).toBe('running');
      expect(bindingPending.error_detail).toBeNull();
      expect(bindingPending.request_owner_id).toBe(owner.userId);
      expect(bindingPending.request_owner_token_version).toBe(1);

      await lockHolder.query('SELECT pg_advisory_unlock($1, $2)', [RESTORE_DB_LOCK_KEY_1, RESTORE_DB_LOCK_KEY_2]);
      const resolvedStatus = await httpJson(http2.baseUrl, 'POST', '/api/v1/backups/restore/status', {
        token: owner.token, body: { requestId },
      });
      expect(resolvedStatus.status).toBe(200);
      expect(resolvedStatus.body.data.request).toMatchObject({
        requestId,
        state: 'confirmed_not_committed',
        run: { id: crashedRow!.id, status: 'failed', errorDetail: RESTORE_UNCOMMITTED_DETAIL },
      });
      expect(app2.backupService.getMaintenanceState().phase).toBe('open');
      expect(await readBindingRow(app2.dbContext, owner.userId, requestId)).toEqual([{
        id: crashedRow!.id,
        trigger_type: 'restore',
        status: 'failed',
        object_key: 'startup/prewrite.enc',
        error_detail: RESTORE_UNCOMMITTED_DETAIL,
        request_id: requestId,
        request_owner_id: owner.userId,
        request_owner_token_version: 1,
      }]);
      expect(await app2.dbContext.query(
        `SELECT content FROM chat_messages WHERE conversation_id = $1 AND sender_type = 'user'`,
        [seeded.conversationId]
      )).toEqual([{ content: 'startup-preserved' }]);
      expect((await httpJson(http2.baseUrl, 'GET', '/api/v1/memories?tier=shared', {
        token: owner.token,
      })).status).toBe(200);
    } finally {
      await lockHolder.end().catch(() => undefined);
      if (app1) await app1.close().catch(() => undefined);
      if (app2) await app2.close().catch(() => undefined);
    }
  }, 120_000);

  it.runIf(hasPostgres)('PG 16 隔离库 0052→0053→0054 单步与全量升级、重复迁移、历史空绑定及分组结构', async () => {
    const url = await dispatchDatabaseUrl();
    const db = await createDbContext({ databaseUrl: url });
    const previousDir = await makePreviousMigrationsDir('0052_code_context_cache.sql');
    const through53Dir = await makePreviousMigrationsDir('0053_backup_restore_request_identity.sql');
    try {
      const version = await db.query<{ server_version_num: string }>('SHOW server_version_num');
      expect(Number(version[0]!.server_version_num)).toBeGreaterThanOrEqual(160000);
      expect(Number(version[0]!.server_version_num)).toBeLessThan(170000);
      // 单步覆盖：另一隔离库 0052→0053 精确只应用请求身份迁移，再 0053→0054 精确只应用分组迁移。
      const singleUrl = await dispatchDatabaseUrl();
      const singleDb = await createDbContext({ databaseUrl: singleUrl });
      try {
        expect((await singleDb.runMigrations(previousDir)).at(-1)).toBe('0052_code_context_cache.sql');
        expect(await singleDb.runMigrations(through53Dir)).toEqual(['0053_backup_restore_request_identity.sql']);
        await assertMigrationSchema(singleDb);
        expect(await singleDb.runMigrations()).toEqual([
          '0054_code_attention_groups.sql', '0055_code_attention_order_epoch.sql',
          '0056_code_attention_visits.sql', '0057_code_attention_compat.sql',
          '0058_worker_device_bindings.sql',
        ]);
        expect(await singleDb.runMigrations()).toEqual([]);
        await assertAttentionGroupsSchema(singleDb);
      } finally {
        await singleDb.close();
      }
      const previous = await db.runMigrations(previousDir);
      expect(previous.at(-1)).toBe('0052_code_context_cache.sql');
      const [legacy] = await db.query<{ id: string }>(
        `INSERT INTO backup_runs (trigger_type, status, object_key) VALUES ('restore', 'failed', 'pg-legacy.enc') RETURNING id`
      );
      const applied = await db.runMigrations();
      expect(applied).toEqual([
        '0053_backup_restore_request_identity.sql',
        '0054_code_attention_groups.sql',
        '0055_code_attention_order_epoch.sql',
        '0056_code_attention_visits.sql',
        '0057_code_attention_compat.sql',
        '0058_worker_device_bindings.sql',
      ]);
      expect(await db.runMigrations()).toEqual([]);
      await assertMigrationSchema(db);
      await assertAttentionGroupsSchema(db);
      expect(await db.query(
        `SELECT request_id, request_owner_id, request_owner_token_version FROM backup_runs WHERE id = $1`,
        [legacy!.id]
      )).toEqual([{ request_id: null, request_owner_id: null, request_owner_token_version: null }]);
      const owner = randomUUID();
      const requestId = randomUUID();
      await db.query(
        `INSERT INTO backup_runs (trigger_type, status, request_id, request_owner_id, request_owner_token_version)
         VALUES ('restore', 'running', $1, $2, 1)`,
        [requestId, owner]
      );
      await expectDbErrorCode(
        () => db.query(
          `INSERT INTO backup_runs (trigger_type, status, request_id, request_owner_id, request_owner_token_version)
           VALUES ('restore', 'running', $1, $2, 2)`,
          [requestId, owner]
        ),
        '23505'
      );
      await expectDbErrorCode(
        () => db.query(
          `INSERT INTO backup_runs (trigger_type, status, request_id, request_owner_id, request_owner_token_version)
           VALUES ('manual', 'success', $1, $2, 1)`,
          [randomUUID(), owner]
        ),
        '23514'
      );
    } finally {
      await db.close();
      await rm(previousDir, { recursive: true, force: true });
    }
  }, 60_000);

  it('S13/B4 0052 旧库可读 PDF 草稿升级到 0054 后双空、本人读取绑定、他人拒绝零副作用（PGlite）', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'nbot-s13-pdf0052-'));
    try {
      await runLegacy0052PdfDraftUpgradeScenario(`pglite://${dir}`, 'pglite');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 90_000);

  it.runIf(hasPostgres)('S13/B4 PG16 0052 旧库可读 PDF 草稿升级到 0054 后双空、本人读取绑定、他人拒绝零副作用', async () => {
    const url = await dispatchDatabaseUrl();
    await runLegacy0052PdfDraftUpgradeScenario(url, 'pg');
  }, 90_000);
});
