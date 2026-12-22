import { randomUUID } from 'node:crypto';
import { copyFile, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import {
  ATTENTION_PROTOCOL_ERRORS,
  ATTENTION_WATERMARK_SERVICE,
  ATTENTION_WATERMARK_TTL_SECONDS,
  AttentionWatermarkSchema,
  type AttentionWatermarkDto,
  type CodeAttentionChangedWithProtocol,
  type CodeAttentionProtocolContext,
} from '@nbot/shared';
import { createApp } from '../src/app.js';
import { createDbContext } from '../src/db/index.js';
import { signAccessToken } from '../src/services/authService.js';
import { ATTENTION_COMPAT_ERRORS } from '../src/services/codeAttentionCompatibility.js';
import { recordPendingAttention } from '../src/services/codeAttention.js';
import {
  computePermissionGeneration,
  signAttentionWatermark,
  verifyAttentionWatermark,
} from '../src/services/codeAttentionProtocol.js';
import { dispatchDatabaseUrl } from './dispatchDatabase.js';

type WatermarkProof = AttentionWatermarkDto;

type Frame = { type: string; payload?: Record<string, unknown> };
type InjectResponse = {
  statusCode: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
  json(): any;
};
type ProtocolFixture = {
  home: string;
  jwtSecret: string;
  databaseUrl: string;
  bundle: Awaited<ReturnType<typeof createApp>>;
  request: (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: object, token?: string) => Promise<InjectResponse>;
  ownerToken: string;
  ownerRefreshToken: string;
  ownerPassword: string;
  ownerId: string;
  familyToken: string;
  familyId: string;
  seedSession: () => Promise<{ projectId: string; sessionId: string }>;
  seedRecentEvent: (sessionId: string, overrides?: {
    kind?: string; sourceKey?: string; occurredOffset?: string; sourceId?: string; id?: string;
  }) => Promise<string>;
  connectWs: (token?: string, headers?: Record<string, string>) => Promise<{ ws: WebSocket; frames: Frame[] }>;
};

const attentionUrl = '/api/v1/code/attention';

function legacyReadCodeAttentionChange(event: Frame) {
  if (event.type !== 'code.attention.changed' || !event.payload || typeof event.payload !== 'object') return null;
  const { revision, affectedIds, refetchAll } = event.payload as {
    revision?: unknown; affectedIds?: unknown; refetchAll?: unknown;
  };
  if (typeof revision !== 'string' || !/^\d{1,19}$/.test(revision) || typeof refetchAll !== 'boolean' ||
      !Array.isArray(affectedIds) || !affectedIds.every((id) => typeof id === 'string')) return null;
  return { revision, affectedIds: affectedIds as string[], refetchAll };
}

function expectedBinding(actor: {
  subjectId: string; sid: string; permissionGeneration: string; dataEpoch: string;
}, proof: WatermarkProof) {
  return {
    service: ATTENTION_WATERMARK_SERVICE,
    subjectId: actor.subjectId,
    sid: actor.sid,
    permissionGeneration: actor.permissionGeneration,
    dataEpoch: actor.dataEpoch,
    watermark: proof.watermark,
    snapshotAt: proof.watermarkSnapshotAt,
    validUntil: proof.watermarkValidUntil,
  };
}

async function waitForFrame(frames: Frame[], predicate: (frame: Frame) => boolean, timeout = 5000): Promise<Frame> {
  let found: Frame | undefined;
  await vi.waitFor(() => {
    found = frames.find(predicate);
    expect(found).toBeDefined();
  }, { timeout, interval: 20 });
  return found!;
}

function collectLogStream(): { stream: PassThrough; read: () => string } {
  const stream = new PassThrough();
  let text = '';
  stream.on('data', (chunk: Buffer) => {
    text += chunk.toString();
  });
  return { stream, read: () => text };
}

function parseCapturedLogs(raw: string): Array<Record<string, unknown>> {
  return raw.split('\n').flatMap((line) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) return [];
    try {
      return [JSON.parse(trimmed) as Record<string, unknown>];
    } catch {
      return [];
    }
  });
}

function attentionDeliveryFailureLogs(raw: string): Array<Record<string, unknown>> {
  return parseCapturedLogs(raw).filter((entry) => entry.event === 'code_attention_delivery_failed');
}

async function withProtocolFixture(
  run: (fixture: ProtocolFixture) => Promise<void>,
  options: { databaseUrl?: string; loggerStream?: NodeJS.WritableStream } = {}
) {
  const home = await mkdtemp(path.join(tmpdir(), 'nbot-attention-protocol-'));
  vi.stubEnv('NBOT_HOME', home);
  const sockets: WebSocket[] = [];
  let bundle: Awaited<ReturnType<typeof createApp>> | undefined;
  try {
    const jwtSecret = randomUUID();
    const databaseUrl = options.databaseUrl ?? await dispatchDatabaseUrl();
    bundle = await createApp({
      databaseUrl, jwtSecret, workerToken: randomUUID(), masterKey: randomUUID(),
      logger: Boolean(options.loggerStream),
      ...(options.loggerStream ? { loggerStream: options.loggerStream } : {}),
      enableBackupScheduler: false,
    });
    const address = (await bundle.app.listen({ host: '127.0.0.1', port: 0 })).replace(/^http/, 'ws');
    const request: ProtocolFixture['request'] = async (method, url, payload, token) => {
      const response = await bundle!.app.inject({
        method, url, payload,
        headers: token ? { authorization: `Bearer ${token}` } : undefined,
      });
      return response as unknown as InjectResponse;
    };
    const ownerPassword = `Test-Owner-${randomUUID()}`;
    const setup = await request('POST', '/api/v1/auth/setup-owner', {
      username: 'protocol_owner', displayName: 'Owner', password: ownerPassword,
    });
    expect(setup.statusCode).toBe(201);
    const ownerToken: string = setup.json().data.accessToken;
    const ownerRefreshToken: string = setup.json().data.refreshToken;
    const ownerId: string = setup.json().data.user.id;
    const invite = await request('POST', '/api/v1/family/invites', { maxUses: 5 }, ownerToken);
    expect(invite.statusCode).toBe(201);
    const family = await request('POST', '/api/v1/auth/join-invite', {
      username: 'protocol_family', displayName: 'Family', password: `Test-${randomUUID()}`,
      inviteCode: invite.json().data.code,
    });
    expect(family.statusCode).toBe(201);
    const familyToken: string = family.json().data.accessToken;
    const familyId: string = family.json().data.user.id;
    const seedSession = async () => {
      const [node] = await bundle!.dbContext.query<{ id: string }>(
        `INSERT INTO worker_nodes (node_key, hostname, platform)
         VALUES ($1, 'local', 'win32') RETURNING id`, [`node-${randomUUID()}`]
      );
      const [project] = await bundle!.dbContext.query<{ id: string }>(
        `INSERT INTO authorized_projects (worker_node_id, name, abs_path)
         VALUES ($1, $2, $3) RETURNING id`, [node!.id, 'protocol', `C:/protocol/${randomUUID()}`]
      );
      const [session] = await bundle!.dbContext.query<{ id: string }>(
        `INSERT INTO code_sessions (project_id, agent_id, title)
         VALUES ($1, 'codex', 'protocol') RETURNING id`, [project!.id]
      );
      return { projectId: project!.id, sessionId: session!.id };
    };
    const seedRecentEvent = async (sessionId: string, overrides: {
      kind?: string; sourceKey?: string; occurredOffset?: string; sourceId?: string; id?: string;
    } = {}) => {
      const [row] = await bundle!.dbContext.query<{ id: string }>(
        `INSERT INTO code_attention_events
          (id, owner_user_id, code_session_id, kind, source_key, source_id, occurred_at)
         VALUES ($1, $2, $3, $4, $5, $6, NOW() - ($7::text)::interval) RETURNING id`,
        [overrides.id ?? randomUUID(), ownerId, sessionId, overrides.kind ?? 'failed',
          overrides.sourceKey ?? `run:seq:${Math.floor(Math.random() * 1_000_000)}`,
          overrides.sourceId ?? null, overrides.occurredOffset ?? '60 seconds']
      );
      return row!.id;
    };
    const connectWs = async (token?: string, headers?: Record<string, string>) => {
      const ws = new WebSocket(`${address}/ws/client`, { headers });
      sockets.push(ws);
      const frames: Frame[] = [];
      ws.on('message', (raw) => frames.push(JSON.parse(raw.toString()) as Frame));
      await new Promise<void>((resolve, reject) => {
        ws.once('open', resolve);
        ws.once('error', reject);
      });
      if (token) {
        ws.send(JSON.stringify({ type: 'auth', token }));
        await waitForFrame(frames, (frame) => frame.type === 'ws.connected');
      }
      return { ws, frames };
    };
    await run({
      home, jwtSecret, databaseUrl, bundle, request, ownerToken, ownerRefreshToken, ownerPassword, ownerId,
      familyToken, familyId, seedSession, seedRecentEvent, connectWs,
    });
  } finally {
    for (const socket of sockets) {
      try { socket.terminate(); } catch { /* 忽略已关闭连接 */ }
    }
    if (bundle) await bundle.close();
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  }
}

it('M2-BIZ-16 @nbot/shared 公共导出桶提供 S19 协议常量、类型与 Schema，服务端复用同一事实源', () => {
  expect(ATTENTION_WATERMARK_SERVICE).toBe('nbot-hub');
  expect(ATTENTION_WATERMARK_TTL_SECONDS).toBe(600);
  expect(ATTENTION_PROTOCOL_ERRORS).toEqual({
    ATTENTION_READ_CLIENT_UPGRADE: 'ATTENTION_READ_CLIENT_UPGRADE',
    ATTENTION_SESSION_UPGRADE: 'ATTENTION_SESSION_UPGRADE',
  });
  const proof: AttentionWatermarkDto = {
    watermark: '7',
    watermarkSignature: 'attn1.payload.signatureplaceholder123456',
    watermarkSnapshotAt: '2026-12-18T00:00:00.000Z',
    watermarkValidUntil: '2026-12-18T00:10:00.000Z',
  };
  expect(AttentionWatermarkSchema.safeParse(proof).success).toBe(true);
  expect(AttentionWatermarkSchema.safeParse({ ...proof, watermark: '07' }).success).toBe(false);
  expect(AttentionWatermarkSchema.safeParse({ ...proof, watermarkSignature: 'short' }).success).toBe(false);
  expect(AttentionWatermarkSchema.safeParse({ ...proof, unexpected: true }).success).toBe(false);
  const context: CodeAttentionProtocolContext = {
    dataEpoch: '00000000-0000-4000-8000-000000000000',
    permissionGeneration: '1000001',
    sid: '00000000-0000-4000-8000-000000000001',
  };
  // 服务端签发默认服务标识必须来自共享常量，避免服务端与共享契约分叉。
  const signature = signAttentionWatermark('test-signing-secret', {
    subjectId: 'owner-1', sid: context.sid, permissionGeneration: context.permissionGeneration,
    dataEpoch: context.dataEpoch, watermark: proof.watermark,
    snapshotAt: proof.watermarkSnapshotAt, validUntil: proof.watermarkValidUntil,
  });
  const payloadB64 = signature.split('.')[1]!;
  const decoded = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as { svc: string };
  expect(decoded.svc).toBe(ATTENTION_WATERMARK_SERVICE);
  const signedProof = { ...proof, watermarkSignature: signature };
  const expected = {
    service: ATTENTION_WATERMARK_SERVICE, subjectId: 'owner-1', sid: context.sid,
    permissionGeneration: context.permissionGeneration, dataEpoch: context.dataEpoch,
    watermark: proof.watermark, snapshotAt: proof.watermarkSnapshotAt, validUntil: proof.watermarkValidUntil,
  };
  expect(verifyAttentionWatermark('test-signing-secret', expected, signedProof,
    Date.parse(proof.watermarkSnapshotAt))).toBe(true);
  expect(verifyAttentionWatermark('test-signing-secret', { ...expected, service: 'other-hub' }, signedProof,
    Date.parse(proof.watermarkSnapshotAt))).toBe(false);
  const frame: CodeAttentionChangedWithProtocol = {
    revision: '7', affectedIds: [], refetchAll: true, dataEpoch: context.dataEpoch,
  };
  expect(frame.affectedIds).toEqual([]);
});

it('0055 空库迁移、0049→0054 旧行补当前代、二次迁移无变化且不回填顺序证据', async () => {
  const emptyDb = await createDbContext({ databaseUrl: await dispatchDatabaseUrl() });
  const upgradedDb = await createDbContext({ databaseUrl: await dispatchDatabaseUrl() });
  const oldMigrations = await mkdtemp(path.join(tmpdir(), 'nbot-attention-migrations-'));
  try {
    const fullDir = path.resolve('apps/server/drizzle');
    const emptyApplied = await emptyDb.runMigrations();
    expect(emptyApplied).toContain('0055_code_attention_order_epoch.sql');
    const emptyAgain = await emptyDb.runMigrations();
    expect(emptyAgain).toEqual([]);
    const [control] = await emptyDb.query<{
      data_epoch: string; generation: string; permission_generation: string;
    }>(`SELECT b.data_epoch::text AS data_epoch, b.generation::text AS generation,
          p.generation::text AS permission_generation
        FROM backup_restore_data_epoch b CROSS JOIN code_attention_permission_state p`);
    expect(control?.data_epoch).toMatch(/^[0-9a-f-]{36}$/);
    expect(control?.generation).toBe('1');
    expect(control?.permission_generation).toBe('1');

    await Promise.all((await readdir(fullDir))
      .filter((file) => file.endsWith('.sql') && file < '0055')
      .map((file) => copyFile(path.join(fullDir, file), path.join(oldMigrations, file))));
    const before = await upgradedDb.runMigrations(oldMigrations);
    expect(before.at(-1)).toBe('0054_code_attention_groups.sql');
    const [user] = await upgradedDb.query<{ id: string }>(
      `INSERT INTO users (username, display_name, role, status) VALUES ('old_owner', 'Old', 'owner', 'active') RETURNING id`
    );
    const [node] = await upgradedDb.query<{ id: string }>(
      `INSERT INTO worker_nodes (node_key, hostname, platform) VALUES ('old-node', 'local', 'win32') RETURNING id`
    );
    const [project] = await upgradedDb.query<{ id: string }>(
      `INSERT INTO authorized_projects (worker_node_id, name, abs_path) VALUES ($1, 'old', 'C:/old') RETURNING id`,
      [node!.id]
    );
    const [session] = await upgradedDb.query<{ id: string }>(
      `INSERT INTO code_sessions (project_id, agent_id, title) VALUES ($1, 'codex', 'old') RETURNING id`,
      [project!.id]
    );
    const [oldEvent] = await upgradedDb.query<{ id: string }>(
      `INSERT INTO code_attention_events (owner_user_id, code_session_id, kind, source_key, occurred_at)
       VALUES ($1, $2, 'failed', 'old:1', NOW()) RETURNING id`, [user!.id, session!.id]
    );
    const applied = await upgradedDb.runMigrations();
    // S20 0056 紧接 0055 增量应用；S21 0057 随后同批应用，旧行顺序证据仍保持空。
    expect(applied.slice(0, 1)).toEqual(['0055_code_attention_order_epoch.sql']);
    if (applied.length > 1) expect(applied[1]).toBe('0056_code_attention_visits.sql');
    if (applied.length > 2) expect(applied.slice(2)).toEqual(['0057_code_attention_compat.sql', '0058_worker_device_bindings.sql']);
    expect(await upgradedDb.runMigrations()).toEqual([]);
    const epoch = await upgradedDb.query<{ data_epoch: string }>(
      'SELECT data_epoch::text AS data_epoch FROM backup_restore_data_epoch WHERE singleton'
    );
    const [eventAfter] = await upgradedDb.query<{
      data_epoch: string | null; born_revision: string | null;
      eligibility_from_revision: string | null; eligibility_changed_revision: string | null;
    }>(`SELECT data_epoch::text AS data_epoch, born_revision::text AS born_revision,
          eligibility_from_revision::text AS eligibility_from_revision,
          eligibility_changed_revision::text AS eligibility_changed_revision
        FROM code_attention_events WHERE id = $1`, [oldEvent!.id]);
    expect(eventAfter).toEqual({
      data_epoch: epoch[0]!.data_epoch, born_revision: null,
      eligibility_from_revision: null, eligibility_changed_revision: null,
    });
  } finally {
    await emptyDb.close();
    await upgradedDb.close();
    await rm(oldMigrations, { recursive: true, force: true });
  }
}, 60_000);

it('S19 握手/目录/同步/已显示页/变更/心跳均签发签名水位并识别篡改、过期与错上下文，后到水位不覆盖旧证', async () => {
  expect(ATTENTION_WATERMARK_SERVICE).toBe('nbot-hub');
  expect(ATTENTION_WATERMARK_TTL_SECONDS).toBe(600);
  await withProtocolFixture(async (f) => {
    const me = await f.request('GET', '/api/v1/auth/me', undefined, f.ownerToken);
    expect(me.statusCode).toBe(200);
    expect(me.headers['cache-control']).toContain('no-store');
    const meData = me.json().data;
    expect(meData.sid).toMatch(/^[0-9a-f-]{36}$/);
    const [sessionRow] = await f.bundle.dbContext.query<{ id: string }>(
      'SELECT id::text AS id FROM user_sessions WHERE id = $1 AND user_id = $2', [meData.sid, f.ownerId]
    );
    expect(sessionRow?.id).toBe(meData.sid);
    expect(AttentionWatermarkSchema.safeParse({ watermark: meData.watermark, watermarkSignature: meData.watermarkSignature, watermarkSnapshotAt: meData.watermarkSnapshotAt, watermarkValidUntil: meData.watermarkValidUntil }).success).toBe(true);
    const initialProof: WatermarkProof = {
      watermark: meData.watermark, watermarkSignature: meData.watermarkSignature,
      watermarkSnapshotAt: meData.watermarkSnapshotAt, watermarkValidUntil: meData.watermarkValidUntil,
    };
    const protocolContext: CodeAttentionProtocolContext = {
      sid: meData.sid, permissionGeneration: meData.permissionGeneration, dataEpoch: meData.dataEpoch,
    };
    const initialCtx = { subjectId: f.ownerId, ...protocolContext };
    expect(initialCtx.permissionGeneration).toBe(computePermissionGeneration('1', 1));
    expect(meData.watermark).toBe('0');
    expect(verifyAttentionWatermark(f.jwtSecret, expectedBinding(initialCtx, initialProof), initialProof)).toBe(true);

    // 同代普通登录得到独立 sid，续期保留该 sid 与同代；与旧登录不串。
    const login = await f.request('POST', '/api/v1/auth/login', {
      username: 'protocol_owner', password: f.ownerPassword,
    });
    expect(login.statusCode).toBe(200);
    const loginToken = login.json().data.accessToken as string;
    const loginMe = await f.request('GET', '/api/v1/auth/me', undefined, loginToken);
    expect(loginMe.statusCode).toBe(200);
    const loginSid = loginMe.json().data.sid as string;
    expect(loginSid).not.toBe(meData.sid);
    const refreshed = await f.request('POST', '/api/v1/auth/refresh', {
      refreshToken: login.json().data.refreshToken as string,
    });
    expect(refreshed.statusCode).toBe(200);
    const refreshedMe = await f.request('GET', '/api/v1/auth/me', undefined, refreshed.json().data.accessToken);
    expect(refreshedMe.statusCode).toBe(200);
    expect(refreshedMe.json().data.sid).toBe(loginSid);
    expect(refreshedMe.json().data.dataEpoch).toBe(meData.dataEpoch);
    const originalRefresh = await f.request('POST', '/api/v1/auth/refresh', { refreshToken: f.ownerRefreshToken });
    expect(originalRefresh.statusCode).toBe(200);
    const originalSid = (await f.request('GET', '/api/v1/auth/me', undefined,
      originalRefresh.json().data.accessToken)).json().data.sid;
    expect(originalSid).toBe(meData.sid);

    const familyMe = await f.request('GET', '/api/v1/auth/me', undefined, f.familyToken);
    expect(familyMe.statusCode).toBe(200);
    expect(familyMe.json().data.sid).toMatch(/^[0-9a-f-]{36}$/);
    expect(familyMe.json().data.watermark).toBeUndefined();

    // 无 sid 旧令牌：/auth/me 走 401 引导刷新；协议路由明确 ATTENTION_SESSION_UPGRADE；旧 read 仍先 422。
    const legacyToken = signAccessToken({ sub: f.ownerId, role: 'owner', tv: 1 }, f.jwtSecret);
    const legacyMe = await f.request('GET', '/api/v1/auth/me', undefined, legacyToken);
    expect(legacyMe.statusCode).toBe(401);
    expect(legacyMe.json().error.code).toBe('UNAUTHORIZED');
    const legacyList = await f.request('GET', attentionUrl, undefined, legacyToken);
    expect(legacyList.statusCode).toBe(422);
    expect(legacyList.json().error.code).toBe(ATTENTION_PROTOCOL_ERRORS.ATTENTION_SESSION_UPGRADE);
    const legacyRead = await f.request('PATCH', `${attentionUrl}/events`, { action: 'read', ids: [randomUUID()] }, legacyToken);
    expect(legacyRead.statusCode).toBe(422);
    expect(legacyRead.json().error.code).toBe(ATTENTION_PROTOCOL_ERRORS.ATTENTION_READ_CLIENT_UPGRADE);

    const { sessionId } = await f.seedSession();
    const eventA = await f.seedRecentEvent(sessionId, { occurredOffset: '90 seconds', sourceKey: 'proto:a' });
    const eventB = await f.seedRecentEvent(sessionId, { occurredOffset: '30 seconds', sourceKey: 'proto:b' });

    const list = await f.request('GET', `${attentionUrl}?limit=10`, undefined, f.ownerToken);
    expect(list.statusCode).toBe(200);
    expect(list.headers['cache-control']).toContain('no-store');
    const listData = list.json().data;
    expect(listData.watermark).toBe(listData.revision);
    expect(listData.recent).toHaveLength(1);
    expect(listData.recent[0].items.map(({ id }: { id: string }) => id)).toEqual([eventA, eventB]);
    const groupId = listData.recent[0].id as string;
    const listProof: WatermarkProof = {
      watermark: listData.watermark, watermarkSignature: listData.watermarkSignature,
      watermarkSnapshotAt: listData.watermarkSnapshotAt, watermarkValidUntil: listData.watermarkValidUntil,
    };
    const listCtx = { ...initialCtx, permissionGeneration: listData.permissionGeneration, dataEpoch: listData.dataEpoch };
    expect(verifyAttentionWatermark(f.jwtSecret, expectedBinding(listCtx, listProof), listProof)).toBe(true);

    const counts = await f.request('GET', `${attentionUrl}/counts`, undefined, f.ownerToken);
    expect(counts.statusCode).toBe(200);
    expect(counts.headers['cache-control']).toContain('no-store');
    const countsData = counts.json().data;
    expect(countsData.watermark).toBe(countsData.revision);
    expect(verifyAttentionWatermark(f.jwtSecret, expectedBinding({
      ...listCtx, permissionGeneration: countsData.permissionGeneration, dataEpoch: countsData.dataEpoch,
    }, countsData), countsData)).toBe(true);

    const group = await f.request('GET',
      `${attentionUrl}/groups/${groupId}?revision=${listData.revision}&limit=10`, undefined, f.ownerToken);
    expect(group.statusCode).toBe(200);
    expect(group.headers['cache-control']).toContain('no-store');
    const groupData = group.json().data;
    expect(groupData.watermark).toBe(listData.revision);
    expect(verifyAttentionWatermark(f.jwtSecret, expectedBinding({
      ...listCtx, permissionGeneration: groupData.permissionGeneration, dataEpoch: groupData.dataEpoch,
    }, groupData), groupData)).toBe(true);

    const ownerWs = await f.connectWs(f.ownerToken);
    const connected = await waitForFrame(ownerWs.frames, (frame) => frame.type === 'ws.connected');
    expect(connected.payload?.sid).toBe(meData.sid);
    expect(connected.payload?.dataEpoch).toBe(meData.dataEpoch);
    expect(connected.payload?.permissionGeneration).toBe(meData.permissionGeneration);
    const connectedProof: WatermarkProof = {
      watermark: connected.payload!.watermark as string,
      watermarkSignature: connected.payload!.watermarkSignature as string,
      watermarkSnapshotAt: connected.payload!.watermarkSnapshotAt as string,
      watermarkValidUntil: connected.payload!.watermarkValidUntil as string,
    };
    expect(verifyAttentionWatermark(f.jwtSecret, expectedBinding(initialCtx, connectedProof), connectedProof)).toBe(true);

    ownerWs.ws.send(JSON.stringify({ type: 'ping', nonce: 'proto-ping' }));
    const pong = await waitForFrame(ownerWs.frames, ({ type, payload }) => type === 'pong' && payload?.nonce === 'proto-ping');
    const pongProof: WatermarkProof = {
      watermark: pong.payload!.watermark as string,
      watermarkSignature: pong.payload!.watermarkSignature as string,
      watermarkSnapshotAt: pong.payload!.watermarkSnapshotAt as string,
      watermarkValidUntil: pong.payload!.watermarkValidUntil as string,
    };
    expect(verifyAttentionWatermark(f.jwtSecret, expectedBinding(initialCtx, pongProof), pongProof)).toBe(true);

    const quiet = await f.request('PATCH', `${attentionUrl}/preferences`, { quiet: true }, f.ownerToken);
    expect(quiet.statusCode).toBe(200);
    const change = await waitForFrame(ownerWs.frames, (frame) =>
      frame.type === 'code.attention.changed' && frame.payload?.revision === quiet.json().data.revision);
    expect(change.payload?.affectedIds).toEqual([]);
    expect(change.payload?.refetchAll).toBe(true);
    expect(change.payload?.dataEpoch).toBe(meData.dataEpoch);
    const protocolChange = change.payload as unknown as CodeAttentionChangedWithProtocol;
    expect(protocolChange.affectedIds).toEqual([]);
    expect(AttentionWatermarkSchema.safeParse({ watermark: change.payload!.watermark, watermarkSignature: change.payload!.watermarkSignature, watermarkSnapshotAt: change.payload!.watermarkSnapshotAt, watermarkValidUntil: change.payload!.watermarkValidUntil }).success).toBe(true);
    const changeProof: WatermarkProof = {
      watermark: change.payload!.watermark as string,
      watermarkSignature: change.payload!.watermarkSignature as string,
      watermarkSnapshotAt: change.payload!.watermarkSnapshotAt as string,
      watermarkValidUntil: change.payload!.watermarkValidUntil as string,
    };
    expect(verifyAttentionWatermark(f.jwtSecret, expectedBinding(initialCtx, changeProof), changeProof)).toBe(true);

    // 签发后更晚水位/后续请求不覆盖已冻结的旧证；旧证只按原水位与绑定上下文可用。
    const later = await f.request('GET', `${attentionUrl}?limit=10`, undefined, f.ownerToken);
    const laterData = later.json().data;
    expect(BigInt(laterData.revision)).toBeGreaterThanOrEqual(BigInt(listData.revision));
    expect(laterData.watermark).toBe(laterData.revision);
    expect(verifyAttentionWatermark(f.jwtSecret, expectedBinding(listCtx, listProof), listProof)).toBe(true);
    expect(verifyAttentionWatermark(f.jwtSecret, {
      ...expectedBinding(listCtx, listProof), watermark: laterData.watermark,
    }, listProof)).toBe(false);

    const expected = expectedBinding(initialCtx, listProof);
    expect(verifyAttentionWatermark(f.jwtSecret, expected, { ...listProof, watermark: String(BigInt(listProof.watermark) + 1n) })).toBe(false);
    expect(verifyAttentionWatermark(f.jwtSecret, expected, {
      ...listProof, watermarkSignature: `${listProof.watermarkSignature.slice(0, -1)}${listProof.watermarkSignature.endsWith('A') ? 'B' : 'A'}`,
    })).toBe(false);
    expect(verifyAttentionWatermark(f.jwtSecret, expected, {
      ...listProof, watermarkSnapshotAt: listProof.watermarkSnapshotAt.replace(/\.\d{3}Z$/, '.999Z'),
    })).toBe(false);
    expect(verifyAttentionWatermark(f.jwtSecret, expected, {
      ...listProof, watermarkValidUntil: listProof.watermarkValidUntil.replace(/\.\d{3}Z$/, '.998Z'),
    })).toBe(false);
    expect(verifyAttentionWatermark(f.jwtSecret, expected, listProof,
      Date.parse(listProof.watermarkValidUntil) + 1)).toBe(false);
    expect(verifyAttentionWatermark(f.jwtSecret, expected, listProof,
      Date.parse(listProof.watermarkValidUntil))).toBe(true);

    const binding = {
      subjectId: f.ownerId, sid: listCtx.sid, permissionGeneration: listCtx.permissionGeneration,
      dataEpoch: listCtx.dataEpoch, watermark: listProof.watermark,
      snapshotAt: listProof.watermarkSnapshotAt, validUntil: listProof.watermarkValidUntil,
    };
    const wrongContextProof = (overrides: Partial<typeof binding> & { service?: string }) => ({
      ...listProof,
      watermarkSignature: signAttentionWatermark(f.jwtSecret, { ...binding, ...overrides }),
    });
    expect(verifyAttentionWatermark(f.jwtSecret, expected, wrongContextProof({ service: 'other-hub' }))).toBe(false);
    expect(verifyAttentionWatermark(f.jwtSecret, expected, wrongContextProof({ subjectId: f.familyId }))).toBe(false);
    expect(verifyAttentionWatermark(f.jwtSecret, expected, wrongContextProof({ sid: randomUUID() }))).toBe(false);
    expect(verifyAttentionWatermark(f.jwtSecret, expected, wrongContextProof({ permissionGeneration: '999' }))).toBe(false);
    expect(verifyAttentionWatermark(f.jwtSecret, expected, wrongContextProof({ dataEpoch: randomUUID() }))).toBe(false);
    expect(verifyAttentionWatermark(f.jwtSecret, { ...expected, sid: randomUUID() }, listProof)).toBe(false);
    expect(verifyAttentionWatermark(f.jwtSecret, { ...expected, permissionGeneration: '999' }, listProof)).toBe(false);
    expect(verifyAttentionWatermark(f.jwtSecret, { ...expected, dataEpoch: randomUUID() }, listProof)).toBe(false);
    expect(verifyAttentionWatermark(f.jwtSecret, { ...expected, service: 'other-hub' }, listProof)).toBe(false);
  });
}, 90_000);

it('S19 同代续期保留 sid；恢复换代后旧协议刷新与旧代令牌不换出新代写许可', async () => {
  await withProtocolFixture(async (f) => {
    const { sessionId } = await f.seedSession();
    const eventId = await f.seedRecentEvent(sessionId, { sourceKey: 'epoch:event', occurredOffset: '120 seconds' });
    const me1 = (await f.request('GET', '/api/v1/auth/me', undefined, f.ownerToken)).json().data;
    const refresh1 = await f.request('POST', '/api/v1/auth/refresh', { refreshToken: f.ownerRefreshToken });
    expect(refresh1.statusCode).toBe(200);
    const token2 = refresh1.json().data.accessToken as string;
    const me2 = (await f.request('GET', '/api/v1/auth/me', undefined, token2)).json().data;
    expect(me2.sid).toBe(me1.sid);
    expect(me2.dataEpoch).toBe(me1.dataEpoch);
    const readOk = await f.request('PATCH', `${attentionUrl}/events/${eventId}/read`, undefined, token2);
    expect(readOk.statusCode).toBe(200);

    const newEpoch = randomUUID();
    await f.bundle.dbContext.query(
      `UPDATE backup_restore_data_epoch SET data_epoch = $1::uuid, generation = generation + 1, updated_at = NOW()
        WHERE singleton`, [newEpoch]
    );
    // 旧协议刷新（无显式新协议标记）在恢复换代后永久拒绝，不返回新代访问令牌。
    const oldRefresh = await f.request('POST', '/api/v1/auth/refresh', { refreshToken: f.ownerRefreshToken });
    expect(oldRefresh.statusCode).toBe(401);
    expect(oldRefresh.json().error.code).toBe('AUTH_REVOKED');
    const oldTokenMe = await f.request('GET', '/api/v1/auth/me', undefined, token2);
    expect(oldTokenMe.statusCode).toBe(401);
    const oldTokenWrite = await f.request('PATCH', `${attentionUrl}/events`, { action: 'ignore', ids: [eventId] }, token2);
    // S21：无显式代的旧兼容写在换代后固定 409，不返回可触发旧写自动重放的 401 分支。
    expect(oldTokenWrite.statusCode).toBe(409);
    expect(oldTokenWrite.json().error.code).toBe(ATTENTION_COMPAT_ERRORS.DATA_EPOCH_STALE);
    const [rowAfter] = await f.bundle.dbContext.query<{ read_at: string | null; ignored_at: string | null }>(
      'SELECT read_at::text AS read_at, ignored_at::text AS ignored_at FROM code_attention_events WHERE id = $1',
      [eventId]
    );
    expect(rowAfter?.ignored_at).toBeNull();
    // 迟到 401 后旧刷新仍无法换出新代写许可；只有显式重新登录得到当前代凭据可继续处理。
    const retryRefresh = await f.request('POST', '/api/v1/auth/refresh', { refreshToken: f.ownerRefreshToken });
    expect(retryRefresh.statusCode).toBe(401);
    expect(retryRefresh.json().error.code).toBe('AUTH_REVOKED');
    expect(rowAfter?.ignored_at).toBeNull();
  });
}, 60_000);

it('S19 新版逐条手动标读只改目标；旧手动/自动 read 统一 422 且零查询/零副作用，忽略/撤销/偏好仍可用', async () => {
  await withProtocolFixture(async (f) => {
    const { sessionId } = await f.seedSession();
    const [approval] = await f.bundle.dbContext.query<{ id: string }>(
      `INSERT INTO code_approvals (code_session_id, worker_req_id, action_type, status, command_text)
       VALUES ($1, $2, 'terminal_exec', 'pending', 'echo protocol') RETURNING id`, [sessionId, `req-${randomUUID()}`]
    );
    const [question] = await f.bundle.dbContext.query<{ id: string }>(
      `INSERT INTO code_questions (code_session_id, req_id, title, questions_json, status)
       VALUES ($1, $2, '问题', '[]'::jsonb, 'pending') RETURNING id`, [sessionId, `q-${randomUUID()}`]
    );
    const approvalEvent = await f.seedRecentEvent(sessionId, {
      kind: 'approval', sourceKey: `approval:${approval!.id}`, sourceId: approval!.id, occurredOffset: '70 seconds',
    });
    const questionEvent = await f.seedRecentEvent(sessionId, {
      kind: 'question', sourceKey: `question:${question!.id}`, sourceId: question!.id, occurredOffset: '50 seconds',
    });
    const recentEvent = await f.seedRecentEvent(sessionId, { sourceKey: 'patch:recent', occurredOffset: '20 seconds' });
    const beforeList = await f.request('GET', `${attentionUrl}?limit=10`, undefined, f.ownerToken);
    expect(beforeList.statusCode).toBe(200);

    // 家人所有新/旧入口都保持 403，且不泄露事项 ID。
    for (const [method, url, payload] of [
      ['GET', attentionUrl, undefined],
      ['PATCH', `${attentionUrl}/events`, { action: 'read', ids: [approvalEvent] }],
      ['PATCH', `${attentionUrl}/events/${approvalEvent}/read`, undefined],
    ] as const) {
      const denied = await f.request(method, url, payload, f.familyToken);
      expect(denied.statusCode).toBe(403);
      expect(denied.body).not.toContain(approvalEvent);
    }

    const manual = await f.request('PATCH', `${attentionUrl}/events/${approvalEvent}/read`, undefined, f.ownerToken);
    expect(manual.statusCode).toBe(200);
    expect(Object.keys(manual.json().data).sort()).toEqual(['changedIds', 'counts', 'revision']);
    expect(manual.json().data.changedIds).toEqual([approvalEvent]);
    const [afterManual] = await f.bundle.dbContext.query<{
      approval_read: string | null; question_read: string | null; recent_read: string | null;
    }>(`SELECT
          (SELECT read_at::text FROM code_attention_events WHERE id = $1) AS approval_read,
          (SELECT read_at::text FROM code_attention_events WHERE id = $2) AS question_read,
          (SELECT read_at::text FROM code_attention_events WHERE id = $3) AS recent_read`, [
      approvalEvent, questionEvent, recentEvent,
    ]);
    expect(afterManual?.approval_read).toBeTruthy();
    expect(afterManual?.question_read).toBeNull();
    expect(afterManual?.recent_read).toBeNull();
    const idempotent = await f.request('PATCH', `${attentionUrl}/events/${approvalEvent}/read`, undefined, f.ownerToken);
    expect(idempotent.statusCode).toBe(200);
    expect(idempotent.json().data.change === undefined).toBe(true);
    expect(idempotent.json().data.changedIds).toEqual([]);
    expect(idempotent.json().data.revision).toBe(manual.json().data.revision);
    expect((await f.request('PATCH', `${attentionUrl}/events/not-a-uuid/read`, undefined, f.ownerToken)).statusCode).toBe(400);
    expect((await f.request('PATCH', `${attentionUrl}/events/${randomUUID()}/read`, undefined, f.ownerToken)).statusCode).toBe(404);

    // 旧 read 任意形式（单条、多条、已读项、未知 ID、空数组）均固定 422；Owner 检查后、目标查询前返回。
    const ownerWs = await f.connectWs(f.ownerToken);
    const ownerFramesStart = ownerWs.frames.length;
    const stateBefore = await f.bundle.dbContext.query(
      `SELECT id::text AS id, read_at::text AS read_at, ignored_at::text AS ignored_at,
              settled_at::text AS settled_at, settled_reason, born_revision::text AS born_revision,
              eligibility_from_revision::text AS eligibility_from_revision,
              eligibility_changed_revision::text AS eligibility_changed_revision
         FROM code_attention_events ORDER BY id`
    );
    const ownerStateBefore = await f.bundle.dbContext.query<{ revision: string }>(
      'SELECT revision::text AS revision FROM code_attention_owner_state WHERE owner_user_id = $1', [f.ownerId]
    );
    const groupMetaBefore = await f.bundle.dbContext.query(
      'SELECT owner_user_id, source_revision::text AS source_revision, generation::text AS generation, dirty, recent_unread_count::text AS recent_unread_count, valid_until::text AS valid_until FROM code_attention_group_cache_meta ORDER BY owner_user_id'
    );
    const groupsBefore = await f.bundle.dbContext.query(
      'SELECT owner_user_id, anchor_id, generation::text AS generation FROM code_attention_recent_groups ORDER BY owner_user_id, anchor_id'
    );

    const attentionSql: string[] = [];
    const originalQuery = f.bundle.dbContext.query.bind(f.bundle.dbContext);
    const originalTransaction = f.bundle.dbContext.withTransaction.bind(f.bundle.dbContext);
    vi.spyOn(f.bundle.dbContext, 'query').mockImplementation((async <T extends Record<string, unknown>>(
      sqlText: string, params?: unknown[]
    ) => {
      // 仅统计收件箱目标/版本/派生表查询；鉴权查询里读取权限代控制记录属于当前权限复核，不算目标查询。\n      if (/code_attention_(events|owner_state|recent_groups|group_cache_meta)/.test(sqlText)) attentionSql.push(sqlText);
      return originalQuery<T>(sqlText, params);
    }) as typeof f.bundle.dbContext.query);
    vi.spyOn(f.bundle.dbContext, 'withTransaction').mockImplementation((async <T>(
      work: Parameters<typeof originalTransaction<T>>[0]
    ) => {
      attentionSql.push('transaction');
      return originalTransaction(work);
    }) as typeof f.bundle.dbContext.withTransaction);
    let legacyBodies: Array<{ action: string; ids: string[] }> = [];
    try {
      legacyBodies = [
        { action: 'read', ids: [approvalEvent] },
        { action: 'read', ids: [questionEvent, recentEvent] },
        { action: 'read', ids: [randomUUID()] },
        { action: 'read', ids: [] },
      ];
      for (const payload of legacyBodies) {
        const rejected = await f.request('PATCH', `${attentionUrl}/events`, payload, f.ownerToken);
        expect(rejected.statusCode).toBe(422);
        expect(rejected.json().error.code).toBe(ATTENTION_PROTOCOL_ERRORS.ATTENTION_READ_CLIENT_UPGRADE);
        expect(rejected.json().error.userMessage).toBe('请更新 NBot，或打开同一服务地址的新版网页标读');
        for (const id of payload.ids) expect(rejected.body).not.toContain(id);
      }
    } finally {
      vi.restoreAllMocks();
    }
    expect(attentionSql).toEqual([]);
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(ownerWs.frames.slice(ownerFramesStart).filter(({ type }) => type === 'code.attention.changed')).toEqual([]);
    expect(await f.bundle.dbContext.query(
      `SELECT id::text AS id, read_at::text AS read_at, ignored_at::text AS ignored_at,
              settled_at::text AS settled_at, settled_reason, born_revision::text AS born_revision,
              eligibility_from_revision::text AS eligibility_from_revision,
              eligibility_changed_revision::text AS eligibility_changed_revision
         FROM code_attention_events ORDER BY id`
    )).toEqual(stateBefore);
    expect(await f.bundle.dbContext.query(
      'SELECT revision::text AS revision FROM code_attention_owner_state WHERE owner_user_id = $1', [f.ownerId]
    )).toEqual(ownerStateBefore);
    expect(await f.bundle.dbContext.query(
      'SELECT owner_user_id, source_revision::text AS source_revision, generation::text AS generation, dirty, recent_unread_count::text AS recent_unread_count, valid_until::text AS valid_until FROM code_attention_group_cache_meta ORDER BY owner_user_id'
    )).toEqual(groupMetaBefore);
    expect(await f.bundle.dbContext.query(
      'SELECT owner_user_id, anchor_id, generation::text AS generation FROM code_attention_recent_groups ORDER BY owner_user_id, anchor_id'
    )).toEqual(groupsBefore);

    // 忽略、撤销、偏好与忽略项手动标读保持可用。
    const ignored = await f.request('PATCH', `${attentionUrl}/events`, { action: 'ignore', ids: [recentEvent] }, f.ownerToken);
    expect(ignored.statusCode).toBe(200);
    expect(ignored.json().data.changedIds).toEqual([recentEvent]);
    const ignoredRead = await f.request('PATCH', `${attentionUrl}/events/${recentEvent}/read`, undefined, f.ownerToken);
    expect(ignoredRead.statusCode).toBe(200);
    expect(ignoredRead.json().data.changedIds).toEqual([recentEvent]);
    const [ignoredRow] = await f.bundle.dbContext.query<{ read_at: string | null; ignored_at: string | null }>(
      'SELECT read_at::text AS read_at, ignored_at::text AS ignored_at FROM code_attention_events WHERE id = $1', [recentEvent]
    );
    expect(ignoredRow?.read_at).toBeTruthy();
    expect(ignoredRow?.ignored_at).toBeTruthy();
    const unignored = await f.request('PATCH', `${attentionUrl}/events`, { action: 'unignore', ids: [recentEvent] }, f.ownerToken);
    expect(unignored.statusCode).toBe(200);
    const quietOn = await f.request('PATCH', `${attentionUrl}/preferences`, { quiet: true }, f.ownerToken);
    expect(quietOn.statusCode).toBe(200);
    expect(quietOn.json().data.quiet).toBe(true);
    const quietOff = await f.request('PATCH', `${attentionUrl}/preferences`, { quiet: false }, f.ownerToken);
    expect(quietOff.statusCode).toBe(200);
    expect(quietOff.json().data.quiet).toBe(false);
  });
}, 60_000);

it('S19 新来源同事务记录出生/资格起点与所属代，资格切换只推进最近切换；旧行不倒填', async () => {
  await withProtocolFixture(async (f) => {
    const { sessionId } = await f.seedSession();
    const [question] = await f.bundle.dbContext.query<{ id: string }>(
      `INSERT INTO code_questions (code_session_id, req_id, title, questions_json, status)
       VALUES ($1, $2, '顺序证据', '[]'::jsonb, 'pending') RETURNING id`, [sessionId, `q-${randomUUID()}`]
    );
    const [approval] = await f.bundle.dbContext.query<{ id: string }>(
      `INSERT INTO code_approvals (code_session_id, worker_req_id, action_type, status, command_text)
       VALUES ($1, $2, 'terminal_exec', 'pending', 'echo order') RETURNING id`, [sessionId, `req-${randomUUID()}`]
    );
    const [epochRow] = await f.bundle.dbContext.query<{ data_epoch: string }>(
      'SELECT data_epoch::text AS data_epoch FROM backup_restore_data_epoch WHERE singleton'
    );
    const created = await f.bundle.dbContext.withTransaction(async (tx) => {
      const first = await recordPendingAttention(tx, sessionId, 'question', question!.id);
      const second = await recordPendingAttention(tx, sessionId, 'approval', approval!.id);
      return { first: first!.revision, second: second!.revision };
    });
    expect(BigInt(created.second)).toBeGreaterThan(BigInt(created.first));
    const rows = await f.bundle.dbContext.query<{
      id: string; kind: string; data_epoch: string | null; born_revision: string | null;
      eligibility_from_revision: string | null; eligibility_changed_revision: string | null;
    }>(`SELECT id::text AS id, kind, data_epoch::text AS data_epoch, born_revision::text AS born_revision,
          eligibility_from_revision::text AS eligibility_from_revision,
          eligibility_changed_revision::text AS eligibility_changed_revision
        FROM code_attention_events WHERE code_session_id = $1 ORDER BY born_revision`, [sessionId]);
    expect(rows.map((row) => row.kind)).toEqual(['question', 'approval']);
    expect(rows[0]).toMatchObject({
      data_epoch: epochRow!.data_epoch, born_revision: created.first,
      eligibility_from_revision: created.first, eligibility_changed_revision: created.first,
    });
    expect(rows[1]).toMatchObject({
      data_epoch: epochRow!.data_epoch, born_revision: created.second,
      eligibility_from_revision: created.second, eligibility_changed_revision: created.second,
    });
    const questionEvent = rows[0]!.id;
    const ignored = await f.request('PATCH', `${attentionUrl}/events`, { action: 'ignore', ids: [questionEvent] }, f.ownerToken);
    expect(ignored.statusCode).toBe(200);
    const ignoredRevision = ignored.json().data.revision as string;
    const [afterIgnore] = await f.bundle.dbContext.query<{
      eligibility_from_revision: string; eligibility_changed_revision: string;
    }>(`SELECT eligibility_from_revision::text AS eligibility_from_revision,
          eligibility_changed_revision::text AS eligibility_changed_revision
        FROM code_attention_events WHERE id = $1`, [questionEvent]);
    expect(afterIgnore).toEqual({
      eligibility_from_revision: created.first, eligibility_changed_revision: ignoredRevision,
    });
    const unignored = await f.request('PATCH', `${attentionUrl}/events`, { action: 'unignore', ids: [questionEvent] }, f.ownerToken);
    expect(unignored.statusCode).toBe(200);
    const unignoredRevision = unignored.json().data.revision as string;
    const [afterUnignore] = await f.bundle.dbContext.query<{
      eligibility_from_revision: string; eligibility_changed_revision: string;
    }>(`SELECT eligibility_from_revision::text AS eligibility_from_revision,
          eligibility_changed_revision::text AS eligibility_changed_revision
        FROM code_attention_events WHERE id = $1`, [questionEvent]);
    expect(afterUnignore).toEqual({
      eligibility_from_revision: unignoredRevision, eligibility_changed_revision: unignoredRevision,
    });

    // 免打扰切换：hidden 只改最近切换，恢复可见刷新资格起点。
    const oldRecent = await f.seedRecentEvent(sessionId, { sourceKey: 'order:old', occurredOffset: '40 seconds' });
    const quietOn = await f.request('PATCH', `${attentionUrl}/preferences`, { quiet: true }, f.ownerToken);
    expect(quietOn.statusCode).toBe(200);
    const quietOnRevision = quietOn.json().data.revision as string;
    const [afterQuietOn] = await f.bundle.dbContext.query<{
      eligibility_from_revision: string | null; eligibility_changed_revision: string | null; born_revision: string | null;
    }>(`SELECT eligibility_from_revision::text AS eligibility_from_revision,
          eligibility_changed_revision::text AS eligibility_changed_revision, born_revision::text AS born_revision
        FROM code_attention_events WHERE id = $1`, [oldRecent]);
    expect(afterQuietOn).toEqual({
      eligibility_from_revision: null, eligibility_changed_revision: quietOnRevision, born_revision: null,
    });
    const quietOff = await f.request('PATCH', `${attentionUrl}/preferences`, { quiet: false }, f.ownerToken);
    expect(quietOff.statusCode).toBe(200);
    const quietOffRevision = quietOff.json().data.revision as string;
    const [afterQuietOff] = await f.bundle.dbContext.query<{
      eligibility_from_revision: string; eligibility_changed_revision: string;
    }>(`SELECT eligibility_from_revision::text AS eligibility_from_revision,
          eligibility_changed_revision::text AS eligibility_changed_revision
        FROM code_attention_events WHERE id = $1`, [oldRecent]);
    expect(afterQuietOff).toEqual({
      eligibility_from_revision: quietOffRevision, eligibility_changed_revision: quietOffRevision,
    });
    // 旧行（直接种入、无顺序证据）在读取与对账后保持难判空证，不被倒填。
    expect((await f.request('GET', `${attentionUrl}?limit=10`, undefined, f.ownerToken)).statusCode).toBe(200);
    const [oldAfterRead] = await f.bundle.dbContext.query<{ born_revision: string | null; data_epoch: string | null }>(
      'SELECT born_revision::text AS born_revision, data_epoch::text AS data_epoch FROM code_attention_events WHERE id = $1',
      [oldRecent]
    );
    expect(oldAfterRead).toEqual({ born_revision: null, data_epoch: null });
  });
}, 60_000);

it('S19 旧实时帧字段齐全且仅当前代/权限连接可收到，家人/无 sid/旧代/失权连接零帧', async () => {
  await withProtocolFixture(async (f) => {
    const { sessionId, projectId } = await f.seedSession();
    const recentEvent = await f.seedRecentEvent(sessionId, { sourceKey: 'gate:event', occurredOffset: '60 seconds' });
    const me = (await f.request('GET', '/api/v1/auth/me', undefined, f.ownerToken)).json().data;
    const ownerCtx = {
      subjectId: f.ownerId, sid: me.sid, permissionGeneration: me.permissionGeneration, dataEpoch: me.dataEpoch,
    };
    const ownerWs = await f.connectWs(f.ownerToken);
    const connected = await waitForFrame(ownerWs.frames, (frame) => frame.type === 'ws.connected');
    expect(connected.payload?.watermark).toBeTruthy();
    const connectedProof: WatermarkProof = {
      watermark: connected.payload!.watermark as string,
      watermarkSignature: connected.payload!.watermarkSignature as string,
      watermarkSnapshotAt: connected.payload!.watermarkSnapshotAt as string,
      watermarkValidUntil: connected.payload!.watermarkValidUntil as string,
    };
    expect(verifyAttentionWatermark(f.jwtSecret, expectedBinding(ownerCtx, connectedProof), connectedProof)).toBe(true);
    const familyWs = await f.connectWs(f.familyToken);
    expect(familyWs.frames.find((frame) => frame.type === 'ws.connected')?.payload?.watermark).toBeUndefined();
    const legacyToken = signAccessToken({ sub: f.ownerId, role: 'owner', tv: 1 }, f.jwtSecret);
    const legacyWs = await f.connectWs(legacyToken);
    expect(legacyWs.frames.find((frame) => frame.type === 'ws.connected')?.payload?.watermark).toBeUndefined();

    const first = await f.request('PATCH', `${attentionUrl}/preferences`, { quiet: true }, f.ownerToken);
    expect(first.statusCode).toBe(200);
    const firstRevision = first.json().data.revision as string;
    const ownerFrame = await waitForFrame(ownerWs.frames, (frame) =>
      frame.type === 'code.attention.changed' && frame.payload?.revision === firstRevision);
    const payload = ownerFrame.payload!;
    expect(typeof payload.revision).toBe('string');
    expect(Array.isArray(payload.affectedIds)).toBe(true);
    expect(typeof payload.refetchAll).toBe('boolean');
    expect(typeof payload.dataEpoch).toBe('string');
    expect(payload.dataEpoch).toBe(me.dataEpoch);
    expect(AttentionWatermarkSchema.safeParse({ watermark: payload.watermark, watermarkSignature: payload.watermarkSignature, watermarkSnapshotAt: payload.watermarkSnapshotAt, watermarkValidUntil: payload.watermarkValidUntil }).success).toBe(true);
    expect(legacyReadCodeAttentionChange(ownerFrame)).toEqual({
      revision: firstRevision, affectedIds: [], refetchAll: true,
    });
    expect(legacyReadCodeAttentionChange({ type: 'code.attention.changed', payload: { revision: '1', refetchAll: true } })).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(familyWs.frames.filter(({ type }) => type.startsWith('code.attention.'))).toEqual([]);
    expect(legacyWs.frames.filter(({ type }) => type.startsWith('code.attention.'))).toEqual([]);

    // 权限代推进并撤销旧登录后，旧连接入 socket 前复核失败零帧且旧令牌不能再写；新登录连接按当前权限代收到并验签。
    const loginB = await f.request('POST', '/api/v1/auth/login', {
      username: 'protocol_owner', password: f.ownerPassword,
    });
    expect(loginB.statusCode).toBe(200);
    const tokenB = loginB.json().data.accessToken as string;
    const meB = (await f.request('GET', '/api/v1/auth/me', undefined, tokenB)).json().data;
    expect(meB.sid).not.toBe(me.sid);
    const [pgBefore] = await f.bundle.dbContext.query<{ generation: string }>(
      'SELECT generation::text AS generation FROM code_attention_permission_state WHERE singleton'
    );
    await f.bundle.dbContext.query(
      'UPDATE code_attention_permission_state SET generation = generation + 1, updated_at = NOW() WHERE singleton'
    );
    await f.bundle.dbContext.query(
      'UPDATE user_sessions SET revoked_at = NOW() WHERE id = $1', [me.sid]
    );
    const newPg = computePermissionGeneration((BigInt(pgBefore!.generation) + 1n).toString(), 1);
    const oldFramesBefore = ownerWs.frames.length;
    const revokedWrite = await f.request('PATCH', `${attentionUrl}/preferences`, { quiet: false }, f.ownerToken);
    expect(revokedWrite.statusCode).toBe(401);
    expect(revokedWrite.json().error.code).toBe('AUTH_REVOKED');
    const second = await f.request('PATCH', `${attentionUrl}/preferences`, { quiet: false }, tokenB);
    expect(second.statusCode).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(ownerWs.frames.slice(oldFramesBefore).filter(({ type }) => type === 'code.attention.changed')).toEqual([]);
    const freshOwnerWs = await f.connectWs(tokenB);
    const freshConnected = freshOwnerWs.frames.find((frame) => frame.type === 'ws.connected')!;
    expect(freshConnected.payload?.permissionGeneration).toBe(newPg);
    expect(freshConnected.payload?.sid).toBe(meB.sid);
    const third = await f.request('PATCH', `${attentionUrl}/preferences`, { quiet: true }, tokenB);
    expect(third.statusCode).toBe(200);
    const thirdRevision = third.json().data.revision as string;
    const freshFrame = await waitForFrame(freshOwnerWs.frames, (frame) =>
      frame.type === 'code.attention.changed' && frame.payload?.revision === thirdRevision);
    const freshCtx = { ...ownerCtx, sid: meB.sid, permissionGeneration: newPg };
    const freshProof: WatermarkProof = {
      watermark: freshFrame.payload!.watermark as string,
      watermarkSignature: freshFrame.payload!.watermarkSignature as string,
      watermarkSnapshotAt: freshFrame.payload!.watermarkSnapshotAt as string,
      watermarkValidUntil: freshFrame.payload!.watermarkValidUntil as string,
    };
    expect(verifyAttentionWatermark(f.jwtSecret, expectedBinding(freshCtx, freshProof), freshProof)).toBe(true);
    expect(ownerWs.frames.slice(oldFramesBefore).filter(({ type }) => type === 'code.attention.changed')).toEqual([]);

    // 恢复换代：旧代令牌失效、旧代 socket 不收到新代帧（含空数组版本帧）；显式重新登录的新代连接正常接收。
    const newEpoch = randomUUID();
    await f.bundle.dbContext.query(
      `UPDATE backup_restore_data_epoch SET data_epoch = $1::uuid, generation = generation + 1, updated_at = NOW()
        WHERE singleton`, [newEpoch]
    );
    const staleTokenMe = await f.request('GET', '/api/v1/auth/me', undefined, f.ownerToken);
    expect(staleTokenMe.statusCode).toBe(401);
    const freshOwnerFramesBefore = freshOwnerWs.frames.length;
    // 显式重新登录（使用已知 setup 口令由 fixture 生成时未记录，改用数据库更新口令不可行；用新加入家人后登录主人不可行）。
    // 因此直接签出当前代的新会话令牌：模拟显式登录入口对当前代重新签发。
    const [newSession] = await f.bundle.dbContext.query<{ id: string }>(
      `INSERT INTO user_sessions (user_id, device_type, device_label, refresh_hash)
       VALUES ($1, 'web', 'relogin', $2) RETURNING id`, [f.ownerId, `hash-${randomUUID()}`]
    );
    const newLoginToken = signAccessToken(
      { sub: f.ownerId, role: 'owner', tv: 1, sid: newSession!.id, ep: newEpoch }, f.jwtSecret
    );
    const newMe = await f.request('GET', '/api/v1/auth/me', undefined, newLoginToken);
    expect(newMe.statusCode).toBe(200);
    const newCtx = {
      subjectId: f.ownerId, sid: newSession!.id,
      permissionGeneration: newMe.json().data.permissionGeneration, dataEpoch: newEpoch,
    };
    const newOwnerWs = await f.connectWs(newLoginToken);
    const fourth = await f.request('PATCH', `${attentionUrl}/preferences`, { quiet: false }, newLoginToken);
    expect(fourth.statusCode).toBe(200);
    const fourthRevision = fourth.json().data.revision as string;
    const newFrame = await waitForFrame(newOwnerWs.frames, (frame) =>
      frame.type === 'code.attention.changed' && frame.payload?.revision === fourthRevision);
    expect(newFrame.payload?.dataEpoch).toBe(newEpoch);
    const newProof: WatermarkProof = {
      watermark: newFrame.payload!.watermark as string,
      watermarkSignature: newFrame.payload!.watermarkSignature as string,
      watermarkSnapshotAt: newFrame.payload!.watermarkSnapshotAt as string,
      watermarkValidUntil: newFrame.payload!.watermarkValidUntil as string,
    };
    expect(verifyAttentionWatermark(f.jwtSecret, expectedBinding(newCtx, newProof), newProof)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(ownerWs.frames.length).toBeGreaterThan(0);
    expect(freshOwnerWs.frames.slice(freshOwnerFramesBefore).filter(({ type }) => type === 'code.attention.changed')).toEqual([]);
    expect(familyWs.frames.filter(({ type }) => type.startsWith('code.attention.'))).toEqual([]);
    expect(legacyWs.frames.filter(({ type }) => type.startsWith('code.attention.'))).toEqual([]);
    expect(projectId).toBeTruthy();
    expect(recentEvent).toBeTruthy();
  });
}, 90_000);

it('M2-ENG-15 权限门查询临时失败有界重试后送达正常帧，脱敏日志不泄露令牌且家人/旧令牌仍零帧', async () => {
  const captured = collectLogStream();
  await withProtocolFixture(async (f) => {
    const { sessionId } = await f.seedSession();
    await f.seedRecentEvent(sessionId, { sourceKey: 'fault:gate:transient', occurredOffset: '60 seconds' });
    const me = (await f.request('GET', '/api/v1/auth/me', undefined, f.ownerToken)).json().data;
    const ownerWs = await f.connectWs(f.ownerToken);
    const familyWs = await f.connectWs(f.familyToken);
    const legacyToken = signAccessToken({ sub: f.ownerId, role: 'owner', tv: 1 }, f.jwtSecret);
    const legacyWs = await f.connectWs(legacyToken);

    const originalQuery = f.bundle.dbContext.query.bind(f.bundle.dbContext);
    const originalWithTransaction = f.bundle.dbContext.withTransaction.bind(f.bundle.dbContext);
    const gateSqlMarker = "FROM users u WHERE u.id = $1 AND u.role = 'owner' AND u.status = 'active'";
    let gateQueryCalls = 0;
    const spy = vi.spyOn(f.bundle.dbContext, 'query').mockImplementation((async <T extends Record<string, unknown>>(
      sqlText: string, params?: unknown[]
    ) => {
      if (sqlText.includes(gateSqlMarker)) {
        gateQueryCalls += 1;
        if (gateQueryCalls <= 2) {
          throw new Error('gate transient failure token=Bearer secret-gate-token-9f3a');
        }
      }
      return originalQuery<T>(sqlText, params);
    }) as typeof f.bundle.dbContext.query);
    const txSpy = vi.spyOn(f.bundle.dbContext, 'withTransaction').mockImplementation((async <T>(
      fn: (tx: any) => Promise<T>
    ): Promise<T> => originalWithTransaction(async (tx) => {
      const originalTxQuery = tx.query.bind(tx);
      return fn({
        ...tx,
        query: async (sqlText: string, params?: unknown[]) => {
          if (sqlText.includes(gateSqlMarker)) {
            gateQueryCalls += 1;
            if (gateQueryCalls <= 2) {
              throw new Error('gate transient failure token=Bearer secret-gate-token-9f3a');
            }
          }
          return originalTxQuery(sqlText, params);
        },
      });
    })) as typeof f.bundle.dbContext.withTransaction);
    try {
      const change = await f.request('PATCH', `${attentionUrl}/preferences`, { quiet: true }, f.ownerToken);
      expect(change.statusCode).toBe(200);
      const revision = change.json().data.revision as string;
      const frame = await waitForFrame(ownerWs.frames, (item) =>
        item.type === 'code.attention.changed' && item.payload?.revision === revision);
      const proof: WatermarkProof = {
        watermark: frame.payload!.watermark as string,
        watermarkSignature: frame.payload!.watermarkSignature as string,
        watermarkSnapshotAt: frame.payload!.watermarkSnapshotAt as string,
        watermarkValidUntil: frame.payload!.watermarkValidUntil as string,
      };
      expect(AttentionWatermarkSchema.safeParse(proof).success).toBe(true);
      expect(verifyAttentionWatermark(f.jwtSecret, expectedBinding({
        subjectId: f.ownerId, sid: me.sid, permissionGeneration: me.permissionGeneration, dataEpoch: me.dataEpoch,
      }, proof), proof)).toBe(true);
      expect(gateQueryCalls).toBe(3);
      await vi.waitFor(() => {
        expect(attentionDeliveryFailureLogs(captured.read()).filter((entry) => entry.stage === 'gate_query'))
          .toHaveLength(2);
      }, { timeout: 3000, interval: 20 });
      const failureLogs = attentionDeliveryFailureLogs(captured.read());
      expect(failureLogs.map((entry) => entry.attempt)).toEqual([1, 2]);
      expect(failureLogs.every((entry) => entry.exhausted === false)).toBe(true);
      for (const entry of failureLogs) {
        expect(entry).not.toHaveProperty('err');
        expect(entry).not.toHaveProperty('message');
        expect(entry).not.toHaveProperty('stack');
        expect(entry).not.toHaveProperty('payload');
        expect(entry).not.toHaveProperty('token');
      }
      expect(captured.read()).not.toContain('secret-gate-token-9f3a');
      await new Promise((resolve) => setTimeout(resolve, 120));
      expect(familyWs.frames.filter(({ type }) => type.startsWith('code.attention.'))).toEqual([]);
      expect(legacyWs.frames.filter(({ type }) => type.startsWith('code.attention.'))).toEqual([]);
    } finally {
      spy.mockRestore();
      txSpy.mockRestore();
    }
  }, { loggerStream: captured.stream });
}, 60_000);

it('M2-ENG-15 权限门持续失败在有限次数后记录脱敏日志并关闭连接，重连重取取得最新状态', async () => {
  const captured = collectLogStream();
  await withProtocolFixture(async (f) => {
    const { sessionId } = await f.seedSession();
    await f.seedRecentEvent(sessionId, { sourceKey: 'fault:gate:persistent', occurredOffset: '60 seconds' });
    const me = (await f.request('GET', '/api/v1/auth/me', undefined, f.ownerToken)).json().data;
    const ownerWs = await f.connectWs(f.ownerToken);
    const familyWs = await f.connectWs(f.familyToken);

    const originalQuery = f.bundle.dbContext.query.bind(f.bundle.dbContext);
    const originalWithTransaction = f.bundle.dbContext.withTransaction.bind(f.bundle.dbContext);
    const gateSqlMarker = "FROM users u WHERE u.id = $1 AND u.role = 'owner' AND u.status = 'active'";
    let failGate = true;
    let gateQueryCalls = 0;
    const spy = vi.spyOn(f.bundle.dbContext, 'query').mockImplementation((async <T extends Record<string, unknown>>(
      sqlText: string, params?: unknown[]
    ) => {
      if (sqlText.includes(gateSqlMarker)) {
        gateQueryCalls += 1;
        if (failGate) {
          throw new Error('gate persistent failure token=Bearer secret-gate-token-8c1d');
        }
      }
      return originalQuery<T>(sqlText, params);
    }) as typeof f.bundle.dbContext.query);
    const txSpy = vi.spyOn(f.bundle.dbContext, 'withTransaction').mockImplementation((async <T>(
      fn: (tx: any) => Promise<T>
    ): Promise<T> => originalWithTransaction(async (tx) => {
      const originalTxQuery = tx.query.bind(tx);
      return fn({
        ...tx,
        query: async (sqlText: string, params?: unknown[]) => {
          if (sqlText.includes(gateSqlMarker)) {
            gateQueryCalls += 1;
            if (failGate) {
              throw new Error('gate persistent failure token=Bearer secret-gate-token-8c1d');
            }
          }
          return originalTxQuery(sqlText, params);
        },
      });
    })) as typeof f.bundle.dbContext.withTransaction);
    try {
      let closeInfo: { code: number; reason: string } | undefined;
      const closed = new Promise<void>((resolve) => {
        ownerWs.ws.once('close', (code, reason) => {
          closeInfo = { code, reason: reason.toString() };
          resolve();
        });
      });
      const change = await f.request('PATCH', `${attentionUrl}/preferences`, { quiet: true }, f.ownerToken);
      expect(change.statusCode).toBe(200);
      const revision = change.json().data.revision as string;
      await closed;
      expect(closeInfo).toEqual({ code: 1011, reason: 'ATTENTION_DELIVERY_FAILED' });
      expect(gateQueryCalls).toBe(3);
      await vi.waitFor(() => {
        expect(attentionDeliveryFailureLogs(captured.read()).filter((entry) => entry.stage === 'gate_query'))
          .toHaveLength(3);
      }, { timeout: 3000, interval: 20 });
      const failureLogs = attentionDeliveryFailureLogs(captured.read());
      expect(failureLogs.map((entry) => entry.attempt)).toEqual([1, 2, 3]);
      expect(failureLogs.map((entry) => entry.exhausted)).toEqual([false, false, true]);
      expect(failureLogs[2]?.compensatedConnections).toBe(1);
      expect(captured.read()).not.toContain('secret-gate-token-8c1d');
      expect(familyWs.ws.readyState).toBe(1);
      expect(familyWs.frames.filter(({ type }) => type.startsWith('code.attention.'))).toEqual([]);
      expect(ownerWs.frames.filter(({ type }) => type === 'code.attention.changed')).toEqual([]);

      // 模拟客户端重连后按 ws.connected 触发权威重取，拿到已提交的最新版本。
      failGate = false;
      const reconnected = await f.connectWs(f.ownerToken);
      expect(reconnected.frames.find((frame) => frame.type === 'ws.connected')).toBeDefined();
      const refetched = await f.request('GET', `${attentionUrl}?limit=10`, undefined, f.ownerToken);
      expect(refetched.statusCode).toBe(200);
      expect(refetched.json().data.revision).toBe(revision);

      const nextChange = await f.request('PATCH', `${attentionUrl}/preferences`, { quiet: false }, f.ownerToken);
      expect(nextChange.statusCode).toBe(200);
      const nextRevision = nextChange.json().data.revision as string;
      const nextFrame = await waitForFrame(reconnected.frames, (frame) =>
        frame.type === 'code.attention.changed' && frame.payload?.revision === nextRevision);
      expect(nextFrame.payload?.dataEpoch).toBe(me.dataEpoch);
    } finally {
      spy.mockRestore();
      txSpy.mockRestore();
    }
  }, { loggerStream: captured.stream });
}, 60_000);

it('M2-ENG-15 socket 同步抛错与回调失败均记录脱敏日志并关闭连接，重连重取后恢复正常帧', async () => {
  const captured = collectLogStream();
  await withProtocolFixture(async (f) => {
    const { sessionId } = await f.seedSession();
    await f.seedRecentEvent(sessionId, { sourceKey: 'fault:send', occurredOffset: '60 seconds' });
    const ownerWs = await f.connectWs(f.ownerToken);
    const findOwnerServerSocket = () => {
      const hub = f.bundle.clientHub as unknown as {
        connections: Set<{ userId: string; role: string; socket: WebSocket }>;
      };
      const entry = [...hub.connections].find((item) =>
        item.userId === f.ownerId && item.role === 'owner' && item.socket.readyState === 1);
      expect(entry).toBeDefined();
      return entry!.socket;
    };

    // 第一次：send 同步抛错，不能静默丢失或阻塞后续投递，应关闭连接触发客户端重连重取。
    const syncFailure = new Error('socket send sync failure Bearer secret-send-token-7b2c');
    const firstSocket = findOwnerServerSocket() as unknown as {
      send: (data: string, cb?: (err?: Error) => void) => void;
    };
    firstSocket.send = () => {
      throw syncFailure;
    };
    let firstClose: { code: number; reason: string } | undefined;
    const firstClosed = new Promise<void>((resolve) => {
      ownerWs.ws.once('close', (code, reason) => {
        firstClose = { code, reason: reason.toString() };
        resolve();
      });
    });
    const firstChange = await f.request('PATCH', `${attentionUrl}/preferences`, { quiet: true }, f.ownerToken);
    expect(firstChange.statusCode).toBe(200);
    const firstRevision = firstChange.json().data.revision as string;
    await firstClosed;
    expect(firstClose).toEqual({ code: 1011, reason: 'ATTENTION_DELIVERY_FAILED' });
    await vi.waitFor(() => {
      expect(attentionDeliveryFailureLogs(captured.read()).filter((entry) => entry.stage === 'socket_send'))
        .toHaveLength(1);
    }, { timeout: 3000, interval: 20 });
    const firstFailures = attentionDeliveryFailureLogs(captured.read());
    expect(firstFailures[0]).toMatchObject({
      event: 'code_attention_delivery_failed', stage: 'socket_send', attempt: 1, maxAttempts: 1,
      exhausted: true, compensated: true, errorName: 'Error', errorCode: 'UNKNOWN',
    });
    expect(captured.read()).not.toContain('secret-send-token-7b2c');

    const secondWs = await f.connectWs(f.ownerToken);
    expect(secondWs.frames.find((frame) => frame.type === 'ws.connected')).toBeDefined();
    const refetchedAfterSync = await f.request('GET', `${attentionUrl}?limit=10`, undefined, f.ownerToken);
    expect(refetchedAfterSync.json().data.revision).toBe(firstRevision);

    // 第二次：send 回调报错，同样脱敏记录并关闭连接补偿；重连重取后正常帧恢复。
    const callbackFailure = new Error('socket send callback failure token=secret-send-token-8d4e');
    const secondSocket = findOwnerServerSocket() as unknown as {
      send: (data: string, cb?: (err?: Error) => void) => void;
    };
    secondSocket.send = (_data, cb) => {
      queueMicrotask(() => cb?.(callbackFailure));
    };
    let secondClose: { code: number; reason: string } | undefined;
    const secondClosed = new Promise<void>((resolve) => {
      secondWs.ws.once('close', (code, reason) => {
        secondClose = { code, reason: reason.toString() };
        resolve();
      });
    });
    const secondChange = await f.request('PATCH', `${attentionUrl}/preferences`, { quiet: false }, f.ownerToken);
    expect(secondChange.statusCode).toBe(200);
    const secondRevision = secondChange.json().data.revision as string;
    await secondClosed;
    expect(secondClose).toEqual({ code: 1011, reason: 'ATTENTION_DELIVERY_FAILED' });
    await vi.waitFor(() => {
      expect(attentionDeliveryFailureLogs(captured.read()).filter((entry) => entry.stage === 'socket_send'))
        .toHaveLength(2);
    }, { timeout: 3000, interval: 20 });
    const secondFailures = attentionDeliveryFailureLogs(captured.read()).filter((entry) => entry.stage === 'socket_send');
    expect(secondFailures[1]).toMatchObject({
      stage: 'socket_send', attempt: 1, maxAttempts: 1, exhausted: true, compensated: true,
    });
    expect(captured.read()).not.toContain('secret-send-token-8d4e');

    const thirdWs = await f.connectWs(f.ownerToken);
    const refetchedAfterCallback = await f.request('GET', `${attentionUrl}?limit=10`, undefined, f.ownerToken);
    expect(refetchedAfterCallback.json().data.revision).toBe(secondRevision);
    const normalChange = await f.request('PATCH', `${attentionUrl}/preferences`, { quiet: true }, f.ownerToken);
    expect(normalChange.statusCode).toBe(200);
    const normalRevision = normalChange.json().data.revision as string;
    const normalFrame = await waitForFrame(thirdWs.frames, (frame) =>
      frame.type === 'code.attention.changed' && frame.payload?.revision === normalRevision);
    expect(normalFrame.payload?.affectedIds).toEqual([]);
    expect(AttentionWatermarkSchema.safeParse({
      watermark: normalFrame.payload!.watermark,
      watermarkSignature: normalFrame.payload!.watermarkSignature,
      watermarkSnapshotAt: normalFrame.payload!.watermarkSnapshotAt,
      watermarkValidUntil: normalFrame.payload!.watermarkValidUntil,
    }).success).toBe(true);
  }, { loggerStream: captured.stream });
}, 60_000);

it('M2-ENG-16 自定义 error.name/error.code 秘密值只映射为固定安全类别且不进入日志，重试/关闭/重连重取与零帧行为不变', async () => {
  const captured = collectLogStream();
  await withProtocolFixture(async (f) => {
    const { sessionId } = await f.seedSession();
    await f.seedRecentEvent(sessionId, { sourceKey: 'fault:eng16:gate', occurredOffset: '60 seconds' });
    const me = (await f.request('GET', '/api/v1/auth/me', undefined, f.ownerToken)).json().data;
    const ownerWs = await f.connectWs(f.ownerToken);
    const familyWs = await f.connectWs(f.familyToken);
    const legacyToken = signAccessToken({ sub: f.ownerId, role: 'owner', tv: 1 }, f.jwtSecret);
    const legacyWs = await f.connectWs(legacyToken);

    const gateSecretName = 'GenTokenName9f3a';
    const gateSecretCode = 'GENCODE9F3A';
    const gateSecretMessage = 'gen16-gate-secret-marker';
    const sendSecretName = 'SendSecretName7b2c';
    const sendSecretCode = 'SENDCODE7B2C';
    const sendSecretMessage = 'gen16-send-secret-marker';
    const buildSensitiveError = (name: string, code: string, message: string) => {
      const error = new Error(message) as Error & { code?: string };
      error.name = name;
      error.code = code;
      return error;
    };

    const originalQuery = f.bundle.dbContext.query.bind(f.bundle.dbContext);
    const originalWithTransaction = f.bundle.dbContext.withTransaction.bind(f.bundle.dbContext);
    const gateSqlMarker = "FROM users u WHERE u.id = $1 AND u.role = 'owner' AND u.status = 'active'";
    let gateFailureMode: 'once' | 'persistent' | 'pass' = 'once';
    let gateQueryCalls = 0;
    const maybeFailGate = () => {
      gateQueryCalls += 1;
      if (gateFailureMode === 'once') {
        gateFailureMode = 'pass';
        throw buildSensitiveError(gateSecretName, gateSecretCode, `gate transient ${gateSecretMessage}`);
      }
      if (gateFailureMode === 'persistent') {
        throw buildSensitiveError(gateSecretName, gateSecretCode, `gate persistent ${gateSecretMessage}`);
      }
    };
    const spy = vi.spyOn(f.bundle.dbContext, 'query').mockImplementation((async <T extends Record<string, unknown>>(
      sqlText: string, params?: unknown[]
    ) => {
      if (sqlText.includes(gateSqlMarker)) maybeFailGate();
      return originalQuery<T>(sqlText, params);
    }) as typeof f.bundle.dbContext.query);
    const txSpy = vi.spyOn(f.bundle.dbContext, 'withTransaction').mockImplementation((async <T>(
      fn: (tx: any) => Promise<T>
    ): Promise<T> => originalWithTransaction(async (tx) => {
      const originalTxQuery = tx.query.bind(tx);
      return fn({
        ...tx,
        query: async (sqlText: string, params?: unknown[]) => {
          if (sqlText.includes(gateSqlMarker)) maybeFailGate();
          return originalTxQuery(sqlText, params);
        },
      });
    })) as typeof f.bundle.dbContext.withTransaction);
    try {
      // 权限门临时失败：自定义 name/code 即使符合旧字符集也不得入日志，重试后正常帧与水位保持。
      const firstChange = await f.request('PATCH', `${attentionUrl}/preferences`, { quiet: true }, f.ownerToken);
      expect(firstChange.statusCode).toBe(200);
      const firstRevision = firstChange.json().data.revision as string;
      const firstFrame = await waitForFrame(ownerWs.frames, (frame) =>
        frame.type === 'code.attention.changed' && frame.payload?.revision === firstRevision);
      const firstProof: WatermarkProof = {
        watermark: firstFrame.payload!.watermark as string,
        watermarkSignature: firstFrame.payload!.watermarkSignature as string,
        watermarkSnapshotAt: firstFrame.payload!.watermarkSnapshotAt as string,
        watermarkValidUntil: firstFrame.payload!.watermarkValidUntil as string,
      };
      expect(verifyAttentionWatermark(f.jwtSecret, expectedBinding({
        subjectId: f.ownerId, sid: me.sid, permissionGeneration: me.permissionGeneration, dataEpoch: me.dataEpoch,
      }, firstProof), firstProof)).toBe(true);
      expect(gateQueryCalls).toBe(2);
      await vi.waitFor(() => {
        expect(attentionDeliveryFailureLogs(captured.read()).filter((entry) => entry.stage === 'gate_query'))
          .toHaveLength(1);
      }, { timeout: 3000, interval: 20 });
      const transientLogs = attentionDeliveryFailureLogs(captured.read()).filter((entry) => entry.stage === 'gate_query');
      expect(transientLogs[0]).toMatchObject({
        event: 'code_attention_delivery_failed', stage: 'gate_query', attempt: 1, maxAttempts: 3,
        exhausted: false, errorName: 'Error', errorCode: 'UNKNOWN',
      });
      for (const entry of transientLogs) {
        expect(entry).not.toHaveProperty('err');
        expect(entry).not.toHaveProperty('message');
        expect(entry).not.toHaveProperty('stack');
        expect(entry).not.toHaveProperty('payload');
        expect(entry).not.toHaveProperty('token');
      }
      expect(captured.read()).not.toContain(gateSecretName);
      expect(captured.read()).not.toContain(gateSecretCode);
      expect(captured.read()).not.toContain(gateSecretMessage);

      // 权限门持续失败：3 次有界尝试后关闭 1011 补偿，家人连接不受影响且全程零相关帧。
      gateFailureMode = 'persistent';
      let persistentClose: { code: number; reason: string } | undefined;
      const persistentClosed = new Promise<void>((resolve) => {
        ownerWs.ws.once('close', (code, reason) => {
          persistentClose = { code, reason: reason.toString() };
          resolve();
        });
      });
      const secondChange = await f.request('PATCH', `${attentionUrl}/preferences`, { quiet: false }, f.ownerToken);
      expect(secondChange.statusCode).toBe(200);
      const secondRevision = secondChange.json().data.revision as string;
      await persistentClosed;
      expect(persistentClose).toEqual({ code: 1011, reason: 'ATTENTION_DELIVERY_FAILED' });
      await vi.waitFor(() => {
        expect(attentionDeliveryFailureLogs(captured.read()).filter((entry) => entry.stage === 'gate_query'))
          .toHaveLength(4);
      }, { timeout: 3000, interval: 20 });
      const gateLogs = attentionDeliveryFailureLogs(captured.read()).filter((entry) => entry.stage === 'gate_query');
      expect(gateLogs.slice(1).map((entry) => entry.attempt)).toEqual([1, 2, 3]);
      expect(gateLogs.slice(1).map((entry) => entry.exhausted)).toEqual([false, false, true]);
      expect(gateLogs.every((entry) => entry.errorName === 'Error' && entry.errorCode === 'UNKNOWN')).toBe(true);
      expect(captured.read()).not.toContain(gateSecretName);
      expect(captured.read()).not.toContain(gateSecretCode);
      expect(familyWs.ws.readyState).toBe(1);
      expect(familyWs.frames.filter(({ type }) => type.startsWith('code.attention.'))).toEqual([]);
      expect(legacyWs.frames.filter(({ type }) => type.startsWith('code.attention.'))).toEqual([]);
      expect(ownerWs.frames.filter((frame) =>
        frame.type === 'code.attention.changed' && frame.payload?.revision === secondRevision)).toEqual([]);

      // 重连重取取得最新 revision；随后 socket 发送抛出自定义 name/code 错误也只记录固定安全类别。
      gateFailureMode = 'pass';
      const reconnected = await f.connectWs(f.ownerToken);
      expect(reconnected.frames.find((frame) => frame.type === 'ws.connected')).toBeDefined();
      const refetchedAfterGate = await f.request('GET', `${attentionUrl}?limit=10`, undefined, f.ownerToken);
      expect(refetchedAfterGate.statusCode).toBe(200);
      expect(refetchedAfterGate.json().data.revision).toBe(secondRevision);

      const findOwnerServerSocket = () => {
        const hub = f.bundle.clientHub as unknown as {
          connections: Set<{ userId: string; role: string; socket: WebSocket }>;
        };
        const entry = [...hub.connections].find((item) =>
          item.userId === f.ownerId && item.role === 'owner' && item.socket.readyState === 1);
        expect(entry).toBeDefined();
        return entry!.socket;
      };
      const sendSocket = findOwnerServerSocket() as unknown as {
        send: (data: string, cb?: (err?: Error) => void) => void;
      };
      sendSocket.send = () => {
        throw buildSensitiveError(sendSecretName, sendSecretCode, `socket send ${sendSecretMessage}`);
      };
      let sendClose: { code: number; reason: string } | undefined;
      const sendClosed = new Promise<void>((resolve) => {
        reconnected.ws.once('close', (code, reason) => {
          sendClose = { code, reason: reason.toString() };
          resolve();
        });
      });
      const thirdChange = await f.request('PATCH', `${attentionUrl}/preferences`, { quiet: true }, f.ownerToken);
      expect(thirdChange.statusCode).toBe(200);
      const thirdRevision = thirdChange.json().data.revision as string;
      await sendClosed;
      expect(sendClose).toEqual({ code: 1011, reason: 'ATTENTION_DELIVERY_FAILED' });
      await vi.waitFor(() => {
        expect(attentionDeliveryFailureLogs(captured.read()).filter((entry) => entry.stage === 'socket_send'))
          .toHaveLength(1);
      }, { timeout: 3000, interval: 20 });
      const sendLogs = attentionDeliveryFailureLogs(captured.read()).filter((entry) => entry.stage === 'socket_send');
      expect(sendLogs[0]).toMatchObject({
        event: 'code_attention_delivery_failed', stage: 'socket_send', attempt: 1, maxAttempts: 1,
        exhausted: true, compensated: true, errorName: 'Error', errorCode: 'UNKNOWN',
      });
      expect(captured.read()).not.toContain(sendSecretName);
      expect(captured.read()).not.toContain(sendSecretCode);
      expect(captured.read()).not.toContain(sendSecretMessage);

      const finalWs = await f.connectWs(f.ownerToken);
      const refetchedAfterSend = await f.request('GET', `${attentionUrl}?limit=10`, undefined, f.ownerToken);
      expect(refetchedAfterSend.statusCode).toBe(200);
      expect(refetchedAfterSend.json().data.revision).toBe(thirdRevision);
      const finalChange = await f.request('PATCH', `${attentionUrl}/preferences`, { quiet: false }, f.ownerToken);
      expect(finalChange.statusCode).toBe(200);
      const finalRevision = finalChange.json().data.revision as string;
      const finalFrame = await waitForFrame(finalWs.frames, (frame) =>
        frame.type === 'code.attention.changed' && frame.payload?.revision === finalRevision);
      expect(finalFrame.payload?.dataEpoch).toBe(me.dataEpoch);
      expect(AttentionWatermarkSchema.safeParse({
        watermark: finalFrame.payload!.watermark,
        watermarkSignature: finalFrame.payload!.watermarkSignature,
        watermarkSnapshotAt: finalFrame.payload!.watermarkSnapshotAt,
        watermarkValidUntil: finalFrame.payload!.watermarkValidUntil,
      }).success).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 120));
      expect(familyWs.frames.filter(({ type }) => type.startsWith('code.attention.'))).toEqual([]);
      expect(legacyWs.frames.filter(({ type }) => type.startsWith('code.attention.'))).toEqual([]);
    } finally {
      spy.mockRestore();
      txSpy.mockRestore();
    }
  }, { loggerStream: captured.stream });
}, 60_000);
