/**
 * M3/S13 遗留输入迁移与旧键隔离集成测试（apps/server，真实 Fastify Hub + 真实 WebSocket + 隔离库）
 * 覆盖：
 * - 0057→0058 迁移把遗留无归属队列/直发输入按证据分流并对 0057 可识别终态封口；
 * - 旧键经真实直发、send-queue 与 CLI 重连扫描零执行，正文/去重键/证据保留；
 * - 相邻合规 CLI 新输入可直发与排队执行；回退期间旧格式再升级补分类，合规新格式不受影响。
 * 驱动：默认 PGlite；设置 NBOT_DISPATCH_TEST_POSTGRES_URL 时同套用例真实 PG16.13。
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { describe, expect, it, vi } from 'vitest';
import { createApp, type ServerBundle } from '../src/app.js';
import {
  LEGACY_UNBOUND_UNCONFIRMED_REASON,
  LEGACY_UNBOUND_UNSENT_REASON,
  runWorkerDeviceLegacyMigration,
} from '../src/services/workerDeviceMigration.js';
import { dispatchDatabaseUrl } from './dispatchDatabase.js';

interface Frame {
  type?: string;
  payload?: Record<string, unknown>;
  reqId?: string;
  method?: string;
  params?: Record<string, unknown>;
  [key: string]: unknown;
}

interface CliSocket {
  ws: WebSocket;
  frames: Frame[];
  closed: Promise<{ code: number; reason: string }>;
  send(type: string, payload: Record<string, unknown>): void;
  waitFrame(type: string, predicate?: (payload: Record<string, unknown>) => boolean, timeoutMs?: number): Promise<Frame>;
}

async function openCliWorker(
  wsUrl: string,
  workerToken: string,
  nodeKey: string,
  receiptStoreId: string
): Promise<CliSocket> {
  const ws = new WebSocket(wsUrl, { headers: { 'x-worker-token': workerToken } });
  const frames: Frame[] = [];
  let resolveClosed!: (value: { code: number; reason: string }) => void;
  const closed = new Promise<{ code: number; reason: string }>((resolve) => {
    resolveClosed = resolve;
  });
  ws.on('message', (raw) => {
    let parsed: Frame;
    try {
      parsed = JSON.parse(String(raw)) as Frame;
    } catch {
      return;
    }
    frames.push(parsed);
    if (parsed.type === 'rpc.request' && typeof parsed.reqId === 'string' && parsed.method) {
      const params = (parsed.params ?? parsed.payload ?? {}) as Record<string, unknown>;
      const data: Record<string, unknown> =
        parsed.method === 'projects.add_dir' || parsed.method === 'projects.sync_dirs'
          ? { authorizedDirs: Array.isArray(params.authorizedDirs) ? params.authorizedDirs : [], authorizationApplied: true }
          : {};
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'rpc.response', reqId: parsed.reqId, ok: true, data }));
      }
    }
  });
  ws.on('close', (code, reason) => resolveClosed({ code, reason: reason.toString() }));
  ws.on('error', () => undefined);
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', (error) => reject(error));
  });
  const socket: CliSocket = {
    ws,
    frames,
    closed,
    send(type, payload) {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type, payload }));
    },
    async waitFrame(type, predicate, timeoutMs = 8000) {
      let found: Frame | undefined;
      await vi.waitFor(
        () => {
          found = frames.find(
            (frame) => frame.type === type && (!predicate || predicate(frame.payload ?? {}))
          );
          expect(found, `等待 CLI 帧 ${type}；收到 ${JSON.stringify(frames.map((frame) => frame.type))}`).toBeDefined();
        },
        { timeout: timeoutMs, interval: 20 }
      );
      return found!;
    },
  };
  socket.send('worker.hello', {
    nodeKey,
    hostname: 's13-cli-host',
    platform: 'win32',
    agents: { codex: { ready: true, version: 's13-cli' } },
    authorizedDirs: [],
    authorizationSync: 3,
    dispatchProtocol: 1,
    receiptStoreId,
    contextProtocol: 1,
  });
  return socket;
}

async function finishCliRun(
  bundle: ServerBundle,
  socket: CliSocket,
  input: { sessionId: string; clientMsgId: string; dispatchSeq: string; receiptStoreId: string; leaseToken?: string }
): Promise<void> {
  const runId = randomUUID();
  socket.send('code.queue_ack', {
    sessionId: input.sessionId,
    clientMsgId: input.clientMsgId,
    runId,
    dispatchSeq: input.dispatchSeq,
    receiptStoreId: input.receiptStoreId,
    ...(input.leaseToken ? { leaseToken: input.leaseToken } : {}),
  });
  await vi.waitFor(
    async () => {
      const [session] = await bundle.dbContext.query<{ active_run_id: string | null }>(
        'SELECT active_run_id FROM code_sessions WHERE id = $1::uuid',
        [input.sessionId]
      );
      expect(session?.active_run_id).toBe(runId);
    },
    { timeout: 6000, interval: 25 }
  );
  socket.send('code.stream', {
    sessionId: input.sessionId,
    clientMsgId: input.clientMsgId,
    runId,
    dispatchSeq: input.dispatchSeq,
    receiptStoreId: input.receiptStoreId,
    eventId: randomUUID(),
    kind: 'done',
    content: 'S13 CLI 合成完成',
  });
  await vi.waitFor(
    async () => {
      const [session] = await bundle.dbContext.query<{ status: string }>(
        'SELECT status FROM code_sessions WHERE id = $1::uuid',
        [input.sessionId]
      );
      expect(session?.status).toBe('idle');
    },
    { timeout: 8000, interval: 30 }
  );
}

export interface MigrationIntegrationContext {
  bundle: ServerBundle;
  home: string;
  ownerToken: string;
  ownerId: string;
  nodeId: string;
  projectId: string;
  sessionId: string;
  wsUrl: string;
  workerToken: string;
  cleanup(): Promise<void>;
}

export async function createMigrationIntegrationContext(
  options: { databaseUrl?: string; websocket?: boolean } = {}
): Promise<MigrationIntegrationContext> {
  const home = await mkdtemp(path.join(os.tmpdir(), 'nbot-s13-migration-'));
  vi.stubEnv('NBOT_HOME', home);
  const jwtSecret = randomBytes(32).toString('hex');
  const workerToken = randomBytes(16).toString('hex');
  const databaseUrl = options.databaseUrl ?? (await dispatchDatabaseUrl());
  const bundle = await createApp({
    databaseUrl,
    jwtSecret,
    workerToken,
    masterKey: randomBytes(16).toString('hex'),
    logger: false,
    enableBackupScheduler: false,
  });
  const username = `s13_owner_${randomUUID().slice(0, 8)}`;
  const password = `Test-S13-${randomUUID()}`;
  const setup = await bundle.app.inject({
    method: 'POST',
    url: '/api/v1/auth/setup-owner',
    payload: { username, displayName: 'S13主人', password, deviceType: 'web' },
  });
  expect(setup.statusCode, setup.body).toBe(201);
  const ownerToken = setup.json().data.accessToken as string;
  const ownerId = setup.json().data.user.id as string;
  const nodeId = randomUUID();
  const projectId = randomUUID();
  const sessionId = randomUUID();
  await bundle.dbContext.query(
    `INSERT INTO worker_nodes (id, node_key, hostname, platform, online, agents_status)
     VALUES ($1, $2, 's13-cli-host', 'win32', FALSE, '{}'::jsonb)`,
    [nodeId, `s13-cli-${nodeId.slice(0, 8)}`]
  );
  await bundle.dbContext.query(
    `INSERT INTO authorized_projects (id, worker_node_id, name, abs_path)
     VALUES ($1, $2, 'S13项目', $3)`,
    [projectId, nodeId, path.join(home, 's13-project')]
  );
  await bundle.dbContext.query(
    `INSERT INTO code_sessions (id, project_id, agent_id, title, status)
     VALUES ($1, $2, 'codex', 'S13 旧会话', 'idle')`,
    [sessionId, projectId]
  );
  let wsUrl = '';
  if (options.websocket) {
    const address = await bundle.app.listen({ host: '127.0.0.1', port: 0 });
    wsUrl = `${address.replace(/^http/, 'ws')}/ws/worker`;
  }
  return {
    bundle,
    home,
    ownerToken,
    ownerId,
    nodeId,
    projectId,
    sessionId,
    wsUrl,
    workerToken,
    async cleanup() {
      await bundle.close();
      await rm(home, { recursive: true, force: true });
    },
  };
}

describe('M3/S13 遗留输入迁移集成', () => {
  it('旧键直发、send-queue、CLI 重连零执行；相邻合规 CLI 新输入可执行；回退旧格式再升级补分类', async () => {
    const ctx = await createMigrationIntegrationContext({ websocket: true });
    const { bundle, sessionId, ownerToken, nodeId } = ctx;
    let socket: CliSocket | null = null;
    try {
      const db = bundle.dbContext;
      const session2 = randomUUID();
      await db.query(
        `INSERT INTO code_sessions (id, project_id, agent_id, title, status)
         VALUES ($1, $2, 'codex', 'S13 相邻合规会话', 'idle')`,
        [session2, ctx.projectId]
      );
      const addLegacy = async (
        key: string,
        kind: 'trusted-queue' | 'unconfirmed-queue' | 'queue-only' | 'direct-only',
        content: string
      ) => {
        if (kind !== 'direct-only') {
          await db.query(
            `INSERT INTO code_send_queue
               (code_session_id, client_msg_id, content, workflow_skill, position, status, attempts,
                lease_version, last_attempt_at, lease_token, error)
             VALUES ($1, $2, $3, 'auto', 1, 'queued', $4, $5, $6, $7, $8)`,
            [
              sessionId,
              key,
              content,
              kind === 'unconfirmed-queue' ? 1 : 0,
              kind === 'unconfirmed-queue' ? 1 : 0,
              kind === 'unconfirmed-queue' ? new Date() : null,
              kind === 'unconfirmed-queue' ? 'legacy-lease-secret' : null,
              null,
            ]
          );
        }
        if (kind !== 'queue-only') {
          await db.query(
            `INSERT INTO code_messages
               (code_session_id, sender_type, content, client_msg_id, dispatch_transport_state, dispatch_seq)
             VALUES ($1, 'owner', $2, $3, $4, $5)`,
            [
              sessionId,
              content,
              key,
              kind === 'direct-only' ? 'unstarted' : null,
              kind === 'unconfirmed-queue' ? 1 : null,
            ]
          );
        }
      };
      await addLegacy('k-legacy-trusted', 'trusted-queue', '旧未发正文');
      await addLegacy('k-legacy-unconfirmed', 'unconfirmed-queue', '旧未确认正文');
      await addLegacy('k-legacy-queue-only', 'queue-only', '仅队列旧正文');
      await addLegacy('k-legacy-direct-only', 'direct-only', '仅直发旧正文');

      const migrated = await runWorkerDeviceLegacyMigration(db);
      expect(migrated).toMatchObject({
        skipped: false,
        scanned: 4,
        confirmedUnsent: 2,
        unconfirmed: 2,
        alreadyStopped: 0,
        sealedQueues: 3,
      });
      expect(await db.query(
        `SELECT client_msg_id, classification, disposition FROM worker_device_input_migration_ledger ORDER BY client_msg_id`
      )).toEqual([
        { client_msg_id: 'k-legacy-direct-only', classification: 'unconfirmed', disposition: 'sealed_unconfirmed' },
        { client_msg_id: 'k-legacy-queue-only', classification: 'confirmed_unsent', disposition: 'sealed_canceled' },
        { client_msg_id: 'k-legacy-trusted', classification: 'confirmed_unsent', disposition: 'sealed_canceled' },
        { client_msg_id: 'k-legacy-unconfirmed', classification: 'unconfirmed', disposition: 'sealed_unconfirmed' },
      ]);

      const nodeKey = `s13-cli-${nodeId.slice(0, 8)}`;
      const receiptStoreId = randomUUID();
      socket = await openCliWorker(ctx.wsUrl, ctx.workerToken, nodeKey, receiptStoreId);
      await vi.waitFor(
        async () => {
          expect(bundle.workerHub.isQueueDispatchReady()).toBe(true);
          const connection = bundle.workerHub.captureCodeDispatchConnectionForNode(nodeId);
          expect(connection).not.toBeNull();
        },
        { timeout: 8000, interval: 20 }
      );
      // 等待首轮重连扫描/派发轮询完成，确认旧键零派发。
      await new Promise((resolve) => setTimeout(resolve, 250));
      const legacyKeys = ['k-legacy-trusted', 'k-legacy-unconfirmed', 'k-legacy-queue-only', 'k-legacy-direct-only'];
      const dispatchedKeys = (frames: Frame[]) =>
        frames
          .filter((frame) => frame.type === 'code.run_turn')
          .map((frame) => String(frame.payload?.clientMsgId ?? ''));
      expect(dispatchedKeys(socket.frames).filter((key) => legacyKeys.includes(key))).toEqual([]);
      expect(await db.query(
        `SELECT client_msg_id FROM code_turn_runs WHERE code_session_id = $1::uuid AND client_msg_id = ANY($2::varchar[])`,
        [sessionId, legacyKeys]
      )).toEqual([]);

      // 真实直发端点：原键只查回封口记录或明确拒绝，绝不新派发/改写。
      const directOn = (sid: string, clientMsgId: string, content: string) =>
        bundle.app.inject({
          method: 'POST',
          url: `/api/v1/code/sessions/${sid}/messages`,
          headers: { authorization: `Bearer ${ownerToken}` },
          payload: { content, clientMsgId },
        });
      const direct = (clientMsgId: string, content: string) => directOn(sessionId, clientMsgId, content);
      for (const [key, originalContent] of [
        ['k-legacy-trusted', '旧未发正文'],
        ['k-legacy-unconfirmed', '旧未确认正文'],
        ['k-legacy-direct-only', '仅直发旧正文'],
      ] as const) {
        const res = await direct(key, '同键重提正文');
        expect(res.statusCode, res.body).toBe(200);
        expect(res.json().data).toMatchObject({
          deduplicated: true,
          message: { clientMsgId: key, content: originalContent },
        });
      }
      const queueOnlyRes = await direct('k-legacy-queue-only', '同键重提正文');
      expect(queueOnlyRes.statusCode, queueOnlyRes.body).toBe(409);
      expect(queueOnlyRes.json().error.userMessage).toBe(LEGACY_UNBOUND_UNSENT_REASON);
      const unconfirmedMsg = await db.query(
        `SELECT dispatch_close_reason FROM code_messages WHERE code_session_id = $1::uuid AND client_msg_id = 'k-legacy-unconfirmed'`,
        [sessionId]
      );
      expect(unconfirmedMsg).toEqual([{ dispatch_close_reason: 'canceled' }]);
      expect(await db.query(
        `SELECT client_msg_id, status, error FROM code_send_queue
          WHERE code_session_id = $1::uuid AND client_msg_id = ANY($2::varchar[]) ORDER BY client_msg_id`,
        [sessionId, legacyKeys]
      )).toEqual([
        { client_msg_id: 'k-legacy-queue-only', status: 'canceled', error: LEGACY_UNBOUND_UNSENT_REASON },
        { client_msg_id: 'k-legacy-trusted', status: 'canceled', error: LEGACY_UNBOUND_UNSENT_REASON },
        { client_msg_id: 'k-legacy-unconfirmed', status: 'canceled', error: LEGACY_UNBOUND_UNCONFIRMED_REASON },
      ]);
      // send-queue 同键返回原封口行，不新建记录。
      const queueRetry = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/sessions/${sessionId}/send-queue`,
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { content: '同键重提正文', clientMsgId: 'k-legacy-trusted', workflowSkill: 'auto' },
      });
      expect(queueRetry.statusCode, queueRetry.body).toBe(200);
      expect(queueRetry.json().data).toMatchObject({
        clientMsgId: 'k-legacy-trusted', status: 'canceled', content: '旧未发正文',
        error: LEGACY_UNBOUND_UNSENT_REASON,
      });
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(dispatchedKeys(socket.frames).filter((key) => legacyKeys.includes(key))).toEqual([]);
      expect(await db.query(
        `SELECT client_msg_id FROM code_turn_runs WHERE code_session_id = $1::uuid AND client_msg_id = ANY($2::varchar[])`,
        [sessionId, legacyKeys]
      )).toEqual([]);
      expect(await db.query(
        `SELECT client_msg_id, content FROM code_messages WHERE code_session_id = $1::uuid AND client_msg_id = ANY($2::varchar[]) ORDER BY client_msg_id`,
        [sessionId, legacyKeys]
      )).toEqual([
        { client_msg_id: 'k-legacy-direct-only', content: '仅直发旧正文' },
        { client_msg_id: 'k-legacy-trusted', content: '旧未发正文' },
        { client_msg_id: 'k-legacy-unconfirmed', content: '旧未确认正文' },
      ]);

      // 遗留未确认输入保留原会话防重跑门：原会话的新键也被拦；相邻合规会话可正常派发。
      const fencedNew = await direct('k-new-on-fenced-session', '原会话新键');
      expect(fencedNew.statusCode, fencedNew.body).toBe(409);
      expect(fencedNew.json().error.code).toBe('SESSION_BUSY');
      // 相邻合规 CLI 新输入（直发）可正常执行。
      const newDirect = await directOn(session2, 'k-new-direct', '合规直发正文');
      expect(newDirect.statusCode, newDirect.body).toBe(201);
      const directFrame = await socket.waitFrame('code.run_turn', (payload) => payload.clientMsgId === 'k-new-direct');
      await finishCliRun(bundle, socket, {
        sessionId: session2,
        clientMsgId: 'k-new-direct',
        dispatchSeq: String(directFrame.payload?.dispatchSeq ?? ''),
        receiptStoreId: String(directFrame.payload?.receiptStoreId ?? receiptStoreId),
      });
      // 相邻合规 CLI 新输入（队列）可正常执行。
      const queuedNew = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/sessions/${session2}/send-queue`,
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { content: '合规排队正文', clientMsgId: 'k-new-queue', workflowSkill: 'auto' },
      });
      expect(queuedNew.statusCode, queuedNew.body).toBe(201);
      const queueFrame = await socket.waitFrame('code.run_turn', (payload) => payload.clientMsgId === 'k-new-queue');
      await finishCliRun(bundle, socket, {
        sessionId: session2,
        clientMsgId: 'k-new-queue',
        dispatchSeq: String(queueFrame.payload?.dispatchSeq ?? ''),
        receiptStoreId: String(queueFrame.payload?.receiptStoreId ?? receiptStoreId),
        ...(typeof queueFrame.payload?.leaseToken === 'string' ? { leaseToken: queueFrame.payload.leaseToken } : {}),
      });
      expect(await db.query(
        `SELECT client_msg_id, status FROM code_send_queue WHERE code_session_id = $1::uuid AND client_msg_id = 'k-new-queue'`,
        [session2]
      )).toEqual([{ client_msg_id: 'k-new-queue', status: 'sent' }]);

      // 重连旧键零执行：断开并重连同一 CLI，重连扫描不重新派发任何旧键，新键仍能执行。
      const beforeReconnect = socket.frames.length;
      socket.ws.close(1000, 's13-reconnect');
      await socket.closed;
      socket = await openCliWorker(ctx.wsUrl, ctx.workerToken, nodeKey, receiptStoreId);
      await vi.waitFor(
        async () => {
          const connection = bundle.workerHub.captureCodeDispatchConnectionForNode(nodeId);
          expect(connection).not.toBeNull();
          expect(connection?.receiptStoreId).toBe(receiptStoreId);
        },
        { timeout: 8000, interval: 20 }
      );
      await new Promise((resolve) => setTimeout(resolve, 250));
      const reconnectFrames = socket.frames;
      expect(dispatchedKeys(reconnectFrames).filter((key) => legacyKeys.includes(key) || key === 'k-new-direct' || key === 'k-new-queue'))
        .toEqual([]);
      const afterReconnect = await directOn(session2, 'k-new-after-reconnect', '重连后合规正文');
      expect(afterReconnect.statusCode, afterReconnect.body).toBe(201);
      const afterFrame = await socket.waitFrame('code.run_turn', (payload) => payload.clientMsgId === 'k-new-after-reconnect');
      await finishCliRun(bundle, socket, {
        sessionId: session2,
        clientMsgId: 'k-new-after-reconnect',
        dispatchSeq: String(afterFrame.payload?.dispatchSeq ?? ''),
        receiptStoreId: String(afterFrame.payload?.receiptStoreId ?? receiptStoreId),
      });
      expect(beforeReconnect).toBeGreaterThan(0);

      // 回退期间 0057 旧格式写回行，再次升级按证据补分类；已合规新格式行保持不受影响。
      // 放在离线节点会话，模拟旧应用停机前写入且不触发在线派发器抢先领取。
      const offlineNodeId = randomUUID();
      const offlineProjectId = randomUUID();
      const sessionRollback = randomUUID();
      await db.query(
        `INSERT INTO worker_nodes (id, node_key, hostname, platform, online, agents_status)
         VALUES ($1, $2, 's13-offline-host', 'win32', FALSE, '{}'::jsonb)`,
        [offlineNodeId, `s13-offline-${offlineNodeId.slice(0, 8)}`]
      );
      await db.query(
        `INSERT INTO authorized_projects (id, worker_node_id, name, abs_path)
         VALUES ($1, $2, 'S13离线项目', $3)`,
        [offlineProjectId, offlineNodeId, path.join(ctx.home, 'offline-project')]
      );
      await db.query(
        `INSERT INTO code_sessions (id, project_id, agent_id, title, status)
         VALUES ($1, $2, 'codex', 'S13离线旧格式会话', 'idle')`,
        [sessionRollback, offlineProjectId]
      );
      await db.query(
        `INSERT INTO code_send_queue (code_session_id, client_msg_id, content, workflow_skill, position, status, attempts, lease_version)
         VALUES ($1, 'k-rollback-legacy', '回退旧格式正文', 'auto', 1, 'queued', 0, 0)`,
        [sessionRollback]
      );
      await db.query(
        `INSERT INTO code_messages (code_session_id, sender_type, content, client_msg_id)
         VALUES ($1, 'owner', '回退旧格式正文', 'k-rollback-legacy')`,
        [sessionRollback]
      );
      const second = await runWorkerDeviceLegacyMigration(db);
      expect(second).toMatchObject({ skipped: false, scanned: 1, confirmedUnsent: 1, sealedQueues: 1 });
      expect(await db.query(
        `SELECT client_msg_id, status, error, content FROM code_send_queue WHERE code_session_id = $1::uuid AND client_msg_id = 'k-rollback-legacy'`,
        [sessionRollback]
      )).toEqual([{
        client_msg_id: 'k-rollback-legacy', status: 'canceled', error: LEGACY_UNBOUND_UNSENT_REASON, content: '回退旧格式正文',
      }]);
      expect(await db.query(
        `SELECT status FROM code_send_queue WHERE code_session_id = $1::uuid AND client_msg_id = 'k-new-queue'`,
        [session2]
      )).toEqual([{ status: 'sent' }]);
      expect(await db.query(
        `SELECT client_msg_id FROM worker_device_input_migration_ledger
          WHERE code_session_id = $1::uuid AND client_msg_id IN ('k-new-direct','k-new-queue','k-new-after-reconnect')`,
        [session2]
      )).toEqual([]);
      // 已合规新直发行再次同键重提仍是去重而非新建或隔离。
      const compliantDedup = await directOn(session2, 'k-new-direct', '合规直发正文');
      expect(compliantDedup.statusCode, compliantDedup.body).toBe(200);
      expect(compliantDedup.json().data).toMatchObject({
        deduplicated: true,
        message: { clientMsgId: 'k-new-direct', content: '合规直发正文' },
      });
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(dispatchedKeys(socket.frames).filter((key) => legacyKeys.includes(key))).toEqual([]);
    } finally {
      try {
        socket?.ws.close();
      } catch {
        // 忽略
      }
      await ctx.cleanup();
    }
  }, 120_000);
});
