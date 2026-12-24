/**
 * V5-WIN-02 后端切片集成测试（apps/server，真实 WebSocket 与数据库）
 * 覆盖：
 * 1) 主人接管离线旧命令行遗留工作区：同路径先 409 LEGACY_PROJECT_CLAIMABLE，claimLegacy 或 /claim 原子改绑，
 *    保留原项目 id 与历史会话，接管后新旧会话消息均走目标桌面设备连接；
 * 2) 跨已配对桌面设备硬拒 409、旧 CLI 仍在线拒 409、目标设备未激活/离线/已撤销拒接管、家人 403/未登录 401、
 *    他人设备 404 隐藏、双设备并发接管仅一台成功；
 * 3) 纯桌面设备在线（无 CLI）时，浏览器/手机远程端经 worker-devices + status 汇总/定向查询完成
 *    授权目录、新建会话、发消息全链路，并保持无 installId 的旧全局 online 仅由 CLI 通道决定。
 */
import { generateKeyPairSync, randomBytes, randomUUID, sign as signEd25519, type KeyObject } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import pg from 'pg';
import WebSocket from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  WORKER_DEVICE_EXECUTION_PERMIT_PROTOCOL,
  WORKER_DEVICE_TICKET_HEADER,
  WORKER_PERMIT_FRAMES,
  WorkerDeviceChallengeGrantSchema,
  WorkerDeviceIssueRespSchema,
  WorkerDeviceRegisteredSchema,
  WorkerDeviceTicketRespSchema,
} from '../../../packages/shared/src/workerDevices.js';
import { createApp, type ServerBundle } from '../src/app.js';
import { dispatchDatabaseUrl } from './dispatchDatabase.js';

interface DeviceKey {
  privateKey: KeyObject;
  base64url: string;
}

interface PairedDevice {
  installId: string;
  credential: string;
  revision: number;
  key: DeviceKey;
  hostname: string;
}

type WireFrame = {
  type?: string;
  payload?: Record<string, unknown>;
  reqId?: string;
  method?: string;
  params?: Record<string, unknown>;
  ok?: boolean;
  data?: unknown;
};

interface DeviceSocket {
  ws: WebSocket;
  frames: WireFrame[];
  /** 本次连接已在本地应用的授权目录（模拟 Worker PathGuard）；未成功回执前不加入。 */
  authorizedDirs: string[];
  send(type: string, payload: Record<string, unknown>): void;
  sendRpcResponse(reqId: string, data: unknown): void;
}

interface DeviceConnectOptions {
  receiptStoreId?: string;
  helloAuthorizedDirs?: string[];
  /** 模拟设备端对 projects.add_dir 的处理：apply=应用并回执，ignore=收到不回执，fail=回执授权失败且不应用。 */
  addDirPolicy?: (absPath: string, context: { reqId: string; attempt: number }) => 'apply' | 'ignore' | 'fail';
}

interface DeviceConn {
  socket: DeviceSocket;
  nodeId: string;
}

interface CliConn {
  ws: WebSocket;
  frames: WireFrame[];
  nodeId: string;
  /** 旧命令行 Worker 当前生效的授权目录（sync_dirs 以权威快照整体替换，add_dir 增量追加）。 */
  dirs: string[];
}

interface ClaimFixture {
  bundle: ServerBundle;
  db: ServerBundle['dbContext'];
  home: string;
  databaseUrl: string;
  ownerId: string;
  ownerToken: string;
  desktopToken: string;
  desktopRefreshToken: string;
  request(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: unknown, token?: string): Promise<any>;
  createFamily(): Promise<{ id: string; token: string }>;
  pairDevice(hostname?: string): Promise<PairedDevice>;
  issueTicket(device: PairedDevice): Promise<{ ticket: string; connectionId: string }>;
  connectDevice(device: PairedDevice, ticket: string, receiptStoreId?: string, options?: DeviceConnectOptions): Promise<DeviceConn>;
  connectCli(installId: string, hostname?: string): Promise<CliConn>;
  waitCliOffline(): Promise<void>;
  waitDeviceOffline(nodeId: string): Promise<void>;
  cleanup(): Promise<void>;
}

type ClaimEntry = 'claim' | 'claimLegacy';

interface PgBarrier {
  client: pg.Client;
  pid: number;
  released: boolean;
  release(): Promise<void>;
  close(): Promise<void>;
}

interface LockWaiterSample {
  pid: number;
  query: string;
  queryStart: string | null;
  blockers: number[];
  waitEvent: string | null;
  locks: Array<{ locktype: string; relation: string | null; mode: string; granted: boolean }>;
}

interface ClaimHubInternals {
  pendingDeviceDirectoryGrants: Map<string, Set<string>>;
  pendingRpcs: Map<string, unknown>;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createDeviceKey(): DeviceKey {
  const pair = generateKeyPairSync('ed25519');
  const spki = pair.publicKey.export({ format: 'der', type: 'spki' }) as Buffer;
  return { privateKey: pair.privateKey, base64url: Buffer.from(spki.subarray(spki.length - 32)).toString('base64url') };
}

function signSigningBytes(key: DeviceKey, signingBytes: string): string {
  return signEd25519(null, Buffer.from(signingBytes, 'base64url'), key.privateKey).toString('base64url');
}

async function waitForFrame(
  frames: WireFrame[],
  type: string,
  predicate?: (frame: WireFrame) => boolean,
  timeoutMs = 5000
): Promise<WireFrame> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = frames.find((frame) => frame.type === type && (!predicate || predicate(frame)));
    if (found) return found;
    await sleep(15);
  }
  throw new Error(`等待 ${type} 帧超时；已收到 ${JSON.stringify(frames.map((frame) => frame.type ?? frame.method ?? 'unknown'))}`);
}

async function waitForRpc(
  frames: WireFrame[],
  method: string,
  predicate?: (params: Record<string, unknown>) => boolean,
  timeoutMs = 5000
): Promise<WireFrame> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = frames.find(
      (frame) => frame.type === 'rpc.request' && frame.method === method && (!predicate || predicate(frame.params ?? {}))
    );
    if (found) return found;
    await sleep(15);
  }
  throw new Error(
    `等待 rpc ${method} 超时；已收到 ${JSON.stringify(frames.filter((f) => f.type === 'rpc.request').map((f) => f.method))}`
  );
}

async function createClaimFixture(): Promise<ClaimFixture> {
  const databaseUrl = await dispatchDatabaseUrl();
  const home = await mkdtemp(path.join(tmpdir(), 'nbot-claim-'));
  vi.stubEnv('NBOT_HOME', home);
  const workerToken = randomUUID();
  const bundle = await createApp({
    databaseUrl,
    logger: false,
    masterKey: randomUUID(),
    jwtSecret: randomUUID(),
    workerToken,
    enableBackupScheduler: false,
    workerGraceMs: 120,
  });
  const { dbContext: db, workerHub } = bundle;
  if (process.env.NBOT_DISPATCH_TEST_POSTGRES_URL) expect(db.driver).toBe('postgres');
  const sockets: Array<{ ws: WebSocket }> = [];

  const request: ClaimFixture['request'] = async (method, url, payload, token) => {
    const res = await bundle.app.inject({
      method,
      url,
      ...(payload === undefined ? {} : { payload: payload as object }),
      headers: token ? { authorization: `Bearer ${token}` } : undefined,
    });
    return { statusCode: res.statusCode, headers: res.headers, json: () => res.json(), body: res.body };
  };

  try {
    const username = `claim_${randomUUID().slice(0, 8)}`;
    const password = `Test-Claim-${randomUUID()}`;
    const setup = await request('POST', '/api/v1/auth/setup-owner', {
      username,
      displayName: '主人',
      password,
      deviceType: 'web',
    });
    expect(setup.statusCode).toBe(201);
    const ownerId = setup.json().data.user.id as string;
    const ownerToken = setup.json().data.accessToken as string;
    const login = await request('POST', '/api/v1/auth/login', {
      username,
      password,
      deviceType: 'desktop',
      deviceLabel: '书房桌面',
    });
    expect(login.statusCode).toBe(200);
    const desktopToken = login.json().data.accessToken as string;
    const desktopRefreshToken = login.json().data.refreshToken as string;

    const createFamily: ClaimFixture['createFamily'] = async () => {
      const invite = await request('POST', '/api/v1/family/invites', { expiresHours: 24, maxUses: 1 }, ownerToken);
      expect(invite.statusCode).toBe(201);
      const join = await request('POST', '/api/v1/auth/join-invite', {
        inviteCode: invite.json().data.code as string,
        displayName: '家人',
        username: `fam_${randomUUID().slice(0, 8)}`,
        password: `Test-Fam-${randomUUID()}`,
        deviceType: 'android',
      });
      expect(join.statusCode).toBe(201);
      const token = join.json().data.accessToken as string;
      const me = await request('GET', '/api/v1/auth/me', undefined, token);
      expect(me.statusCode).toBe(200);
      return { id: me.json().data.user.id as string, token };
    };

    const pairDevice: ClaimFixture['pairDevice'] = async (hostnameInput) => {
      const key = createDeviceKey();
      const hostname = hostnameInput ?? `书房-${randomUUID().slice(0, 8)}`;
      const challenge = await request(
        'POST',
        '/api/v1/code/worker-devices/challenges',
        { purpose: 'initial', clientRequestId: randomUUID(), attemptId: randomUUID(), installationPublicKey: key.base64url, hostname },
        desktopToken
      );
      expect(challenge.statusCode).toBe(200);
      const grant = WorkerDeviceChallengeGrantSchema.parse(challenge.json().data);
      const issue = await request(
        'POST',
        `/api/v1/code/worker-devices/${grant.installId}/issue`,
        {
          expectedRevision: 0,
          attemptId: grant.attemptId,
          intent: 'initial',
          hostname,
          installationProof: { challengeId: grant.challengeId, signature: signSigningBytes(key, grant.signingBytes) },
        },
        desktopToken
      );
      expect(issue.statusCode).toBe(201);
      const issued = WorkerDeviceIssueRespSchema.parse(issue.json().data);
      return { installId: issued.installId, credential: issued.credential, revision: issued.revision, key, hostname };
    };

    const issueTicket: ClaimFixture['issueTicket'] = async (device) => {
      const res = await request(
        'POST',
        `/api/v1/code/worker-devices/${device.installId}/ticket`,
        { expectedRevision: device.revision, credential: device.credential },
        desktopToken
      );
      expect(res.statusCode).toBe(200);
      const resp = WorkerDeviceTicketRespSchema.parse(res.json().data);
      return { ticket: resp.ticket, connectionId: resp.connectionId };
    };

    const address = await bundle.app.listen({ host: '127.0.0.1', port: 0 });
    const wsUrl = `${address.replace(/^http/, 'ws')}/ws/worker`;

    const connectDevice: ClaimFixture['connectDevice'] = async (device, ticket, receiptStoreIdOrOptions, maybeOptions) => {
      const options: DeviceConnectOptions =
        typeof receiptStoreIdOrOptions === 'string'
          ? { ...(maybeOptions ?? {}), receiptStoreId: receiptStoreIdOrOptions }
          : { ...(receiptStoreIdOrOptions ?? maybeOptions ?? {}) };
      const receiptStoreId = options.receiptStoreId ?? randomUUID();
      const ws = new WebSocket(wsUrl, { headers: { [WORKER_DEVICE_TICKET_HEADER]: ticket } });
      const frames: WireFrame[] = [];
      const authorizedDirs: string[] = [...(options.helloAuthorizedDirs ?? [])];
      const addDirAttempts = new Map<string, number>();
      sockets.push({ ws });
      ws.on('message', (raw) => {
        try {
          const parsed = JSON.parse(String(raw)) as WireFrame;
          frames.push(parsed);
          if (ws.readyState !== WebSocket.OPEN) return;
          // 设备票连接声明执行许可后完成真实挑战/授予/确认，才进入可派发/可执行 RPC 状态。
          if (parsed.type === WORKER_PERMIT_FRAMES.challenge && parsed.payload) {
            ws.send(JSON.stringify({
              type: WORKER_PERMIT_FRAMES.request,
              payload: {
                connectionId: parsed.payload.connectionId,
                sequence: parsed.payload.sequence,
                challengeId: parsed.payload.challengeId,
              },
            }));
          } else if (parsed.type === WORKER_PERMIT_FRAMES.granted && parsed.payload) {
            ws.send(JSON.stringify({
              type: WORKER_PERMIT_FRAMES.confirm,
              payload: {
                connectionId: parsed.payload.connectionId,
                sequence: parsed.payload.sequence,
                challengeId: parsed.payload.challengeId,
              },
            }));
          }
          // 目录授权 RPC 是真实 Worker 必答项：按策略应用并回执当前已知目录，保证接管后目录同步可验证。
          if (parsed.type === 'rpc.request' && typeof parsed.reqId === 'string') {
            const params = parsed.params ?? {};
            if (parsed.method === 'projects.add_dir' && typeof params.absPath === 'string') {
              const absPath = params.absPath;
              const attempt = (addDirAttempts.get(absPath) ?? 0) + 1;
              addDirAttempts.set(absPath, attempt);
              const policy = options.addDirPolicy?.(absPath, { reqId: parsed.reqId, attempt }) ?? 'apply';
              if (policy === 'ignore') return;
              if (policy === 'fail') {
                ws.send(JSON.stringify({
                  type: 'rpc.response',
                  reqId: parsed.reqId,
                  ok: false,
                  error: 'authorization_failed',
                  data: { authorizedDirs: [...authorizedDirs] },
                }));
                return;
              }
              if (!authorizedDirs.includes(absPath)) authorizedDirs.push(absPath);
            }
            const dirs = parsed.method === 'projects.sync_dirs' && Array.isArray(params.authorizedDirs)
              ? params.authorizedDirs.filter((dir): dir is string => typeof dir === 'string')
              : [...authorizedDirs];
            ws.send(JSON.stringify({
              type: 'rpc.response',
              reqId: parsed.reqId,
              ok: true,
              data: { authorizedDirs: dirs, authorizationApplied: true, status: 'recovered' },
            }));
          }
        } catch {
          // 忽略非 JSON 帧
        }
      });
      ws.on('error', () => undefined);
      await new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve());
        ws.once('error', (error) => reject(error));
      });
      const socket: DeviceSocket = {
        ws,
        frames,
        authorizedDirs,
        send(type, payload) {
          if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type, payload }));
        },
        sendRpcResponse(reqId, data) {
          if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'rpc.response', reqId, ok: true, data }));
        },
      };
      socket.send('worker.hello', {
        installId: device.installId,
        nodeKey: `device-${device.installId.slice(0, 8)}`,
        hostname: device.hostname,
        platform: 'win32',
        agents: { codex: { ready: true, version: 'mock-claim' } },
        authorizedDirs: [...authorizedDirs],
        authorizationSync: 3,
        dispatchProtocol: 1,
        receiptStoreId,
        contextProtocol: 1,
        executionPermit: WORKER_DEVICE_EXECUTION_PERMIT_PROTOCOL,
      });
      const registeredFrame = await waitForFrame(frames, 'worker.registered');
      const registered = WorkerDeviceRegisteredSchema.parse(registeredFrame.payload);
      const nodeId = String((registered as { workerNodeId?: string }).workerNodeId ?? '');
      expect(nodeId).toBeTruthy();
      await vi.waitFor(() => {
        expect(
          workerHub.captureCodeDispatchConnectionForNode(nodeId),
          `设备连接未就绪 frames=${JSON.stringify(frames.map((frame) => frame.type ?? frame.method))}`
        ).not.toBeNull();
      }, { timeout: 5000, interval: 20 });
      return { socket, nodeId };
    };

    const connectCli: ClaimFixture['connectCli'] = async (installId, hostnameInput) => {
      const ws = new WebSocket(wsUrl, { headers: { 'x-worker-token': workerToken } });
      const frames: WireFrame[] = [];
      const cliDirs: string[] = [];
      sockets.push({ ws });
      ws.on('message', (raw) => {
        try {
          const parsed = JSON.parse(String(raw)) as WireFrame;
          frames.push(parsed);
          if (ws.readyState !== WebSocket.OPEN || !parsed.method || !parsed.reqId) return;
          const params = parsed.params ?? {};
          if (parsed.method === 'projects.sync_dirs' && Array.isArray(params.authorizedDirs)) {
            // 全量授权快照与真实 Worker 一致：整体替换当前授权目录，不保留已清理目录。
            const dirs = params.authorizedDirs.filter((dir): dir is string => typeof dir === 'string');
            cliDirs.splice(0, cliDirs.length, ...dirs);
          } else if (parsed.method === 'projects.add_dir' && typeof params.absPath === 'string' &&
              !cliDirs.includes(params.absPath)) {
            cliDirs.push(params.absPath);
          }
          ws.send(JSON.stringify({
            type: 'rpc.response',
            reqId: parsed.reqId,
            ok: true,
            data: { authorizedDirs: [...cliDirs], authorizationApplied: true, status: 'recovered' },
          }));
        } catch {
          // 忽略非 JSON 帧
        }
      });
      ws.on('error', () => undefined);
      await new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve());
        ws.once('error', (error) => reject(error));
      });
      ws.send(JSON.stringify({
        type: 'worker.hello',
        payload: {
          installId,
          nodeKey: `cli-${installId.slice(0, 8)}`,
          hostname: hostnameInput ?? `旧命令行-${installId.slice(0, 6)}`,
          platform: 'win32',
          agents: { codex: { ready: true, version: 'mock-cli' } },
          authorizedDirs: [],
          authorizationSync: 3,
          dispatchProtocol: 1,
          receiptStoreId: randomUUID(),
        },
      }));
      await vi.waitFor(() => {
        expect(workerHub.isOnline()).toBe(true);
        expect(workerHub.captureCodeDispatchConnection()).not.toBeNull();
      }, { timeout: 5000, interval: 20 });
      return { ws, frames, nodeId: workerHub.captureCodeDispatchConnection()!.nodeId, dirs: cliDirs };
    };

    const waitCliOffline: ClaimFixture['waitCliOffline'] = async () => {
      await vi.waitFor(() => {
        expect(workerHub.isOnline()).toBe(false);
        expect(workerHub.captureCodeDispatchConnection()).toBeNull();
        expect(workerHub.getConnectionState()).toBe('offline');
      }, { timeout: 6000, interval: 20 });
    };

    const waitDeviceOffline: ClaimFixture['waitDeviceOffline'] = async (nodeId) => {
      await vi.waitFor(() => {
        expect(workerHub.captureCodeControlConnectionForNode(nodeId)).toBeNull();
      }, { timeout: 6000, interval: 20 });
    };

    return {
      bundle,
      db,
      home,
      databaseUrl,
      ownerId,
      ownerToken,
      desktopToken,
      desktopRefreshToken,
      request,
      createFamily,
      pairDevice,
      issueTicket,
      connectDevice,
      connectCli,
      waitCliOffline,
      waitDeviceOffline,
      async cleanup() {
        for (const socket of sockets) {
          try {
            socket.ws.terminate();
          } catch {
            // 忽略
          }
        }
        await bundle.close();
        vi.unstubAllEnvs();
        await rm(home, { recursive: true, force: true, maxRetries: 5 });
      },
    };
  } catch (error) {
    for (const socket of sockets) {
      try {
        socket.ws.terminate();
      } catch {
        // 忽略
      }
    }
    await bundle.close();
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

const cleanups: ClaimFixture[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!.cleanup();
});

async function makeFixture(): Promise<ClaimFixture> {
  const fixture = await createClaimFixture();
  cleanups.push(fixture);
  return fixture;
}

async function projectNode(f: ClaimFixture, projectId: string): Promise<string> {
  const [row] = await f.db.query<{ worker_node_id: string }>(
    'SELECT worker_node_id::text AS worker_node_id FROM authorized_projects WHERE id = $1::uuid',
    [projectId]
  );
  return row!.worker_node_id;
}

async function sessionNode(f: ClaimFixture, sessionId: string): Promise<string> {
  const [row] = await f.db.query<{ worker_node_id: string }>(
    `SELECT p.worker_node_id::text AS worker_node_id
       FROM code_sessions s JOIN authorized_projects p ON p.id = s.project_id
      WHERE s.id = $1::uuid`,
    [sessionId]
  );
  return row!.worker_node_id;
}

async function createLegacyProject(
  f: ClaimFixture,
  cli: CliConn,
  absPath: string,
  name = 'legacy-repo'
): Promise<{ id: string; workerNodeId: string }> {
  const res = await f.request('POST', '/api/v1/code/projects', { name, absPath }, f.ownerToken);
  expect(res.statusCode, res.body).toBe(201);
  expect(res.json().data.workerNodeId).toBe(cli.nodeId);
  return res.json().data as { id: string; workerNodeId: string };
}

function addDirFrames(socket: DeviceSocket, absPath: string): WireFrame[] {
  return socket.frames.filter(
    (frame) => frame.type === 'rpc.request' && frame.method === 'projects.add_dir' && frame.params?.absPath === absPath
  );
}

function hubInternals(f: ClaimFixture): ClaimHubInternals {
  return f.bundle.workerHub as unknown as ClaimHubInternals;
}

function pendingDirectoryGrants(f: ClaimFixture, nodeId: string): string[] {
  return [...(hubInternals(f).pendingDeviceDirectoryGrants.get(nodeId) ?? [])];
}

/** 为隔离 PG16 用例打开独立阻塞连接；不读取/打印凭据，仅使用测试夹具库地址。 */
async function openPgBarrier(databaseUrl: string): Promise<PgBarrier> {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  const pidResult = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
  const barrier: PgBarrier = {
    client,
    pid: Number(pidResult.rows[0]!.pid),
    released: false,
    async release() {
      if (barrier.released) return;
      barrier.released = true;
      await client.query('ROLLBACK');
    },
    async close() {
      if (!barrier.released) {
        try {
          await client.query('ROLLBACK');
        } catch {
          // 连接已关闭时忽略
        }
      }
      await client.end().catch(() => undefined);
    },
  };
  return barrier;
}

async function lockProjectRowForBarrier(barrier: PgBarrier, projectId: string): Promise<void> {
  await barrier.client.query('BEGIN');
  await barrier.client.query('SELECT id FROM authorized_projects WHERE id = $1::uuid FOR UPDATE', [projectId]);
}

/** 锁住目标节点行：接管 UPDATE 的外键检查需要目标节点 KEY SHARE，从而在提交前形成可控窗口。 */
async function lockNodeRowForBarrier(barrier: PgBarrier, nodeId: string): Promise<void> {
  await barrier.client.query('BEGIN');
  await barrier.client.query('SELECT id FROM worker_nodes WHERE id = $1::uuid FOR UPDATE', [nodeId]);
}

async function sampleLockWaiters(client: pg.Client): Promise<LockWaiterSample[]> {
  const { rows } = await client.query<{
    pid: number;
    query: string | null;
    query_start: string | null;
    blockers: number[] | null;
    wait_event: string | null;
    locks: Array<{ locktype: string; relation: string | null; mode: string; granted: boolean }> | null;
  }>(
    `SELECT a.pid, a.query, a.query_start::text AS query_start,
            pg_blocking_pids(a.pid) AS blockers, a.wait_event,
            (
              SELECT json_agg(json_build_object(
                       'locktype', l.locktype, 'relation', c.relname, 'mode', l.mode, 'granted', l.granted))
                FROM pg_locks l
                LEFT JOIN pg_class c ON c.oid = l.relation
               WHERE l.pid = a.pid
            ) AS locks
       FROM pg_stat_activity a
      WHERE a.datname = current_database() AND a.pid <> pg_backend_pid()
        AND a.wait_event_type = 'Lock'
      ORDER BY a.pid`
  );
  return rows.map((row) => ({
    pid: Number(row.pid),
    query: row.query ?? '',
    queryStart: row.query_start,
    blockers: (row.blockers ?? []).map((value) => Number(value)),
    waitEvent: row.wait_event,
    locks: row.locks ?? [],
  }));
}

/** 项目行 FOR UPDATE 等待：被屏障事务阻塞且已对 authorized_projects 取得 RowShareLock（或元组锁）。 */
function isProjectRowLockWaiter(waiter: LockWaiterSample, blockerPid: number): boolean {
  return (
    waiter.blockers.includes(blockerPid) &&
    waiter.locks.some(
      (lock) =>
        lock.relation === 'authorized_projects' &&
        ((lock.locktype === 'relation' && lock.mode === 'RowShareLock') ||
          (lock.locktype === 'tuple' && lock.mode === 'AccessExclusiveLock'))
    )
  );
}

/** 接管 UPDATE 外键等待：被屏障事务阻塞且 UPDATE 已对 authorized_projects 取得 RowExclusiveLock。 */
function isProjectUpdateLockWaiter(waiter: LockWaiterSample, blockerPid: number): boolean {
  return (
    waiter.blockers.includes(blockerPid) &&
    waiter.locks.some(
      (lock) => lock.locktype === 'relation' && lock.relation === 'authorized_projects' && lock.mode === 'RowExclusiveLock'
    )
  );
}

/** 旧 CLI 握手等待：UPDATE worker_nodes 被接管事务（claimPid）的 FOR SHARE 行锁阻塞。 */
function isWorkerNodesUpdateWaiter(waiter: LockWaiterSample, claimPid: number): boolean {
  return (
    waiter.blockers.includes(claimPid) &&
    waiter.locks.some(
      (lock) => lock.locktype === 'relation' && lock.relation === 'worker_nodes' && lock.mode === 'RowExclusiveLock'
    )
  );
}

/** 退登写会话等待：UPDATE user_sessions 被接管事务的 FOR SHARE 行锁阻塞。 */
function isUserSessionsUpdateWaiter(waiter: LockWaiterSample, blockerPid: number): boolean {
  return (
    waiter.blockers.includes(blockerPid) &&
    waiter.locks.some(
      (lock) => lock.locktype === 'relation' && lock.relation === 'user_sessions' && lock.mode === 'RowExclusiveLock'
    )
  );
}

/** 锁等待证据摘要：pg_stat_activity.query 在扩展协议等待时可能是上一条语句，因此只以等待事件与 pg_locks 为准。 */
function lockEvidence(waiter: LockWaiterSample): Record<string, unknown> {
  return {
    pid: waiter.pid,
    waitEvent: waiter.waitEvent,
    blockers: waiter.blockers,
    queryStart: waiter.queryStart,
    relationLocks: waiter.locks.filter(
      (lock) =>
        (lock.locktype === 'relation' || lock.locktype === 'tuple') &&
        (lock.relation === 'authorized_projects' ||
          lock.relation === 'worker_nodes' ||
          lock.relation === 'user_sessions')
    ),
    pendingLock: waiter.locks.find((lock) => !lock.granted) ?? null,
  };
}

async function describeWaiterLocks(client: pg.Client, last: LockWaiterSample[]): Promise<string> {
  const details: Array<Record<string, unknown>> = [];
  for (const waiter of last) {
    const locks = await client.query<Record<string, unknown>>(
      `SELECT locktype, relation::regclass::text AS relation, mode, granted, page, tuple
         FROM pg_locks WHERE pid = $1 AND NOT granted`,
      [waiter.pid]
    );
    details.push({ pid: waiter.pid, locks: locks.rows });
  }
  return JSON.stringify(details);
}

async function waitForLockWaiter(
  client: pg.Client,
  match: (waiter: LockWaiterSample) => boolean,
  description: string,
  timeoutMs = 5000
): Promise<LockWaiterSample> {
  const deadline = Date.now() + timeoutMs;
  let last: LockWaiterSample[] = [];
  while (Date.now() < deadline) {
    last = await sampleLockWaiters(client);
    const found = last.find(match);
    if (found) return found;
    await sleep(25);
  }
  const activity = await client.query<Record<string, unknown>>(
    `SELECT pid, state, wait_event_type, wait_event, left(query, 120) AS q, pg_blocking_pids(pid) AS blockers,
            xact_start::text AS xact_start, query_start::text AS query_start
       FROM pg_stat_activity WHERE datname = current_database() ORDER BY pid`
  );
  throw new Error(
    `等待锁等待者超时（${description}）；当前采样=${JSON.stringify(last)}；未授予锁=${await describeWaiterLocks(client, last)}；活动=${JSON.stringify(activity.rows)}`
  );
}

/** 混合入口并发时，后来的行锁等待者会排在先到的等待者后面（blockers 指向先到者），按阻塞链归集同一项目行的全部等待者。 */
async function projectRowLockWaiters(client: pg.Client, blockerPid: number): Promise<LockWaiterSample[]> {
  const waiters = (await sampleLockWaiters(client)).filter((waiter) =>
    waiter.locks.some(
      (lock) =>
        lock.locktype === 'tuple' &&
        lock.relation === 'authorized_projects' &&
        lock.mode === 'AccessExclusiveLock'
    )
  );
  const reachable = new Set<number>([blockerPid]);
  const collected: LockWaiterSample[] = [];
  for (let round = 0; round < 4; round += 1) {
    for (const waiter of waiters) {
      if (collected.includes(waiter)) continue;
      if (waiter.blockers.some((pid) => reachable.has(pid))) {
        collected.push(waiter);
        reachable.add(waiter.pid);
      }
    }
  }
  return collected;
}

async function waitForProjectRowWaiters(
  client: pg.Client,
  blockerPid: number,
  expectedCount: number,
  description: string,
  timeoutMs = 5000
): Promise<LockWaiterSample[]> {
  const deadline = Date.now() + timeoutMs;
  let last: LockWaiterSample[] = [];
  while (Date.now() < deadline) {
    last = await projectRowLockWaiters(client, blockerPid);
    if (last.length >= expectedCount) return last;
    await sleep(25);
  }
  const activity = await client.query<Record<string, unknown>>(
    `SELECT pid, wait_event_type, wait_event, pg_blocking_pids(pid) AS blockers, left(query, 120) AS q
       FROM pg_stat_activity WHERE datname = current_database() ORDER BY pid`
  );
  throw new Error(
    `等待 ${expectedCount} 个项目行锁等待者超时（${description}）；当前采样=${JSON.stringify(last)}；活动=${JSON.stringify(activity.rows)}`
  );
}

interface LegacyOfflineProject {
  legacyInstallId: string;
  legacyPath: string;
  projectId: string;
  cliNodeId: string;
}

/** 建好旧命令行项目并断开 CLI，供接管窗口用例在干净起点上注入竞争。 */
async function setupLegacyOfflineProject(f: ClaimFixture, name: string): Promise<LegacyOfflineProject> {
  const legacyInstallId = randomUUID();
  const cli = await f.connectCli(legacyInstallId, '旧命令行主机');
  const legacyPath = path.join(f.home, `${name}-dir`);
  const project = await createLegacyProject(f, cli, legacyPath, name);
  cli.ws.close();
  await f.waitCliOffline();
  return { legacyInstallId, legacyPath, projectId: project.id, cliNodeId: project.workerNodeId };
}

function sendClaimEntry(
  f: ClaimFixture,
  entry: ClaimEntry,
  device: PairedDevice,
  legacy: LegacyOfflineProject,
  name: string
): Promise<any> {
  return entry === 'claim'
    ? f.request('POST', `/api/v1/code/projects/${legacy.projectId}/claim`, { installId: device.installId }, f.ownerToken)
    : f.request(
        'POST',
        '/api/v1/code/projects',
        { name, absPath: legacy.legacyPath, installId: device.installId, claimLegacy: true },
        f.ownerToken
      );
}

/**
 * 场景 1：在接管已读到目标登录/绑定状态、仍未提交时，通过项目行锁屏障注入目标登录会话撤销或设备换代/停用。
 * 断言接管按实拒绝（409 WORKER_OFFLINE），原归属不变，且目标连接零 projects.add_dir；
 * 修复前 /claim 路径会提交并下发授权帧，本用例将因 200 或多余授权帧失败。
 */
async function runPreCommitTargetMutationScenario(options: {
  entry: ClaimEntry;
  mutation: 'logout' | 'revokeBinding' | 'rotateBinding';
}): Promise<void> {
  const f = await makeFixture();
  const legacy = await setupLegacyOfflineProject(f, `legacy-precommit-${options.entry}`);
  const device = await f.pairDevice('目标桌面');
  const conn = await f.connectDevice(device, (await f.issueTicket(device)).ticket);
  const barrier = await openPgBarrier(f.databaseUrl);
  try {
    await lockProjectRowForBarrier(barrier, legacy.projectId);
    const claimPromise = sendClaimEntry(f, options.entry, device, legacy, `legacy-precommit-${options.entry}`);
    const waiter = await waitForLockWaiter(
      barrier.client,
      (w) => isProjectRowLockWaiter(w, barrier.pid),
      '接管事务等待项目行锁'
    );
    let logoutPromise: Promise<any> | null = null;
    if (options.mutation === 'logout') {
      logoutPromise = f.request('POST', '/api/v1/auth/logout', { refreshToken: f.desktopRefreshToken });
      const deadline = Date.now() + 3000;
      let revoked = 0;
      for (;;) {
        const rows = await f.db.query<{ cnt: string | number }>(
          'SELECT COUNT(*) AS cnt FROM user_sessions WHERE user_id = $1::uuid AND revoked_at IS NOT NULL',
          [f.ownerId]
        );
        revoked = Number(rows[0]?.cnt ?? 0);
        if (revoked > 0) break;
        if (Date.now() > deadline) throw new Error('logout 未在锁等待窗口内提交会话撤销');
        await sleep(20);
      }
      // 注入完成时接管仍在锁上排队、目标连接尚未被退出回调摘除。
      expect(conn.socket.ws.readyState).toBe(WebSocket.OPEN);
    } else if (options.mutation === 'revokeBinding') {
      await f.db.query(
        `UPDATE worker_device_bindings
            SET phase = 'revoked', revision = revision + 1, credential_hash = NULL, changed_at = clock_timestamp()
          WHERE install_id = $1::uuid`,
        [device.installId]
      );
    } else {
      await f.db.query(
        `UPDATE worker_device_bindings SET revision = revision + 1, changed_at = clock_timestamp()
          WHERE install_id = $1::uuid`,
        [device.installId]
      );
    }
    console.log(
      '[M3-ENG-11] precommit-injection',
      JSON.stringify({
        entry: options.entry,
        mutation: options.mutation,
        blockerPid: barrier.pid,
        waiter: lockEvidence(waiter),
        deviceSocketOpen: conn.socket.ws.readyState === WebSocket.OPEN,
      })
    );
    await barrier.release();
    const claimRes = await claimPromise;
    if (logoutPromise) await logoutPromise;
    expect(claimRes.statusCode, claimRes.body).toBe(409);
    expect(claimRes.json().error.code).toBe('WORKER_OFFLINE');
    expect(await projectNode(f, legacy.projectId)).toBe(legacy.cliNodeId);
    expect(addDirFrames(conn.socket, legacy.legacyPath)).toHaveLength(0);
    if (options.mutation === 'logout') {
      await f.waitDeviceOffline(conn.nodeId);
      expect(conn.socket.ws.readyState).not.toBe(WebSocket.OPEN);
    }
    console.log(
      '[M3-ENG-11] precommit-result',
      JSON.stringify({
        entry: options.entry,
        mutation: options.mutation,
        claimStatus: claimRes.statusCode,
        errorCode: claimRes.json().error.code,
        projectNode: await projectNode(f, legacy.projectId),
        addDirFrames: addDirFrames(conn.socket, legacy.legacyPath).length,
      })
    );
  } finally {
    await barrier.close();
  }
}

/** 读取旧 CLI 收到的全部 projects.sync_dirs 快照（每次均为整份授权目录）。 */
function cliSyncSnapshots(cli: CliConn): string[][] {
  return cli.frames
    .filter((frame) => frame.type === 'rpc.request' && frame.method === 'projects.sync_dirs')
    .map((frame) => {
      const dirs = frame.params?.authorizedDirs;
      return Array.isArray(dirs) ? dirs.filter((dir): dir is string => typeof dir === 'string') : [];
    });
}

/**
 * 场景 2a：接管读到项目后、提交前旧 CLI 完整重连上线（项目行锁窗口内）。
 * 断言接管因旧 CLI 在线返回 409 CONFLICT，不改归属、不向目标桌面下发目录授权。
 */
async function runOldCliReconnectRejectScenario(): Promise<void> {
  const f = await makeFixture();
  const legacy = await setupLegacyOfflineProject(f, 'legacy-cli-reject');
  const device = await f.pairDevice('目标桌面');
  const conn = await f.connectDevice(device, (await f.issueTicket(device)).ticket);
  const barrier = await openPgBarrier(f.databaseUrl);
  try {
    await lockProjectRowForBarrier(barrier, legacy.projectId);
    const claimPromise = sendClaimEntry(f, 'claim', device, legacy, 'legacy-cli-reject');
    const waiter = await waitForLockWaiter(
      barrier.client,
      (w) => isProjectRowLockWaiter(w, barrier.pid),
      '接管事务等待项目行锁'
    );
    const cli = await f.connectCli(legacy.legacyInstallId, '重连旧命令行');
    await waitForRpc(cli.frames, 'projects.sync_dirs', undefined, 5000).catch(() => null);
    expect(f.bundle.workerHub.isOnline()).toBe(true);
    console.log(
      '[M3-ENG-11] old-cli-online-before-release',
      JSON.stringify({
        blockerPid: barrier.pid,
        waiter: lockEvidence(waiter),
        cliOnline: f.bundle.workerHub.isOnline(),
        cliSyncSnapshots: cliSyncSnapshots(cli),
      })
    );
    await barrier.release();
    const claimRes = await claimPromise;
    expect(claimRes.statusCode, claimRes.body).toBe(409);
    expect(claimRes.json().error.code).toBe('CONFLICT');
    expect(await projectNode(f, legacy.projectId)).toBe(legacy.cliNodeId);
    expect(addDirFrames(conn.socket, legacy.legacyPath)).toHaveLength(0);
    console.log(
      '[M3-ENG-11] old-cli-reject-result',
      JSON.stringify({
        claimStatus: claimRes.statusCode,
        errorCode: claimRes.json().error.code,
        projectNode: await projectNode(f, legacy.projectId),
        desktopAddDirFrames: addDirFrames(conn.socket, legacy.legacyPath).length,
        cliStillHasLegacyDir: cli.dirs.includes(legacy.legacyPath),
      })
    );
  } finally {
    await barrier.close();
  }
}

/**
 * 场景 2b：接管已通过旧 CLI 在线检查、在 UPDATE 外键检查处等待时，旧 CLI 重连上线。
 * 断言接管提交成功，但旧 CLI 的重连握手/授权快照必须等到提交后读取权威归属，
 * 重连快照、当前目录与增帧均不含已改绑给桌面设备的目录（零旧 CLI 目录授权残留）。
 */
async function runOldCliReconnectDuringUpdateScenario(entry: ClaimEntry): Promise<void> {
  const f = await makeFixture();
  const name = `legacy-cli-win-${entry}`;
  const legacy = await setupLegacyOfflineProject(f, name);
  const device = await f.pairDevice('目标桌面');
  const conn = await f.connectDevice(device, (await f.issueTicket(device)).ticket);
  const barrier = await openPgBarrier(f.databaseUrl);
  let cli: CliConn | null = null;
  try {
    await lockNodeRowForBarrier(barrier, conn.nodeId);
    const claimPromise = sendClaimEntry(f, entry, device, legacy, name);
    const claimWaiter = await waitForLockWaiter(
      barrier.client,
      (w) => isProjectUpdateLockWaiter(w, barrier.pid),
      '接管 UPDATE 等待目标节点外键行锁'
    );
    let cliResolvedBeforeCommit = false;
    const cliPromise = f.connectCli(legacy.legacyInstallId, '重连旧命令行').then((value) => {
      cliResolvedBeforeCommit = true;
      return value;
    });
    cliPromise.catch(() => undefined);
    let workerNodesLockObserved: LockWaiterSample | null = null;
    const observeDeadline = Date.now() + 2500;
    while (Date.now() < observeDeadline && !cliResolvedBeforeCommit) {
      try {
        workerNodesLockObserved = await waitForLockWaiter(
          barrier.client,
          (w) => isWorkerNodesUpdateWaiter(w, claimWaiter.pid),
          '旧 CLI 握手等待 worker_nodes 行锁',
          200
        );
        break;
      } catch {
        await sleep(20);
      }
    }
    let preCommitSyncSeen = false;
    if (cliResolvedBeforeCommit) {
      cli = await cliPromise;
      preCommitSyncSeen = Boolean(await waitForRpc(cli.frames, 'projects.sync_dirs', undefined, 1500).catch(() => null));
    }
    console.log(
      '[M3-ENG-11] old-cli-reconnect-window',
      JSON.stringify({
        entry,
        blockerPid: barrier.pid,
        claimPid: claimWaiter.pid,
        claimWaiter: lockEvidence(claimWaiter),
        cliResolvedBeforeCommit,
        workerNodesLockObserved: workerNodesLockObserved ? lockEvidence(workerNodesLockObserved) : null,
        preCommitSyncSnapshotSeen: preCommitSyncSeen,
      })
    );
    await barrier.release();
    const claimRes = await claimPromise;
    if (!cli) cli = await cliPromise;
    await waitForRpc(cli.frames, 'projects.sync_dirs', undefined, 5000).catch(() => null);
    await vi.waitFor(() => {
      expect(f.bundle.workerHub.isQueueDispatchReady()).toBe(true);
    }, { timeout: 5000, interval: 20 }).catch(() => undefined);
    const syncSnapshots = cliSyncSnapshots(cli);
    const cliAddDirPaths = cli.frames
      .filter((frame) => frame.type === 'rpc.request' && frame.method === 'projects.add_dir')
      .map((frame) => String(frame.params?.absPath ?? ''));
    expect(claimRes.statusCode, claimRes.body).toBe(200);
    expect(claimRes.json().data.workerNodeId).toBe(conn.nodeId);
    expect(await projectNode(f, legacy.projectId)).toBe(conn.nodeId);
    const winnerAddDirs = addDirFrames(conn.socket, legacy.legacyPath);
    await waitForRpc(conn.socket.frames, 'projects.add_dir', (params) => params.absPath === legacy.legacyPath);
    expect(winnerAddDirs.length).toBeGreaterThanOrEqual(1);
    expect(syncSnapshots.length).toBeGreaterThan(0);
    expect(syncSnapshots.every((dirs) => !dirs.includes(legacy.legacyPath))).toBe(true);
    expect(cli.dirs).not.toContain(legacy.legacyPath);
    expect(cliAddDirPaths).not.toContain(legacy.legacyPath);
    console.log(
      '[M3-ENG-11] old-cli-residue',
      JSON.stringify({
        entry,
        claimStatus: claimRes.statusCode,
        syncSnapshotCount: syncSnapshots.length,
        syncSnapshotsContainingLegacyPath: syncSnapshots.filter((dirs) => dirs.includes(legacy.legacyPath)).length,
        cliDirsContainingLegacyPath: cli.dirs.includes(legacy.legacyPath),
        cliAddDirCountForLegacyPath: cliAddDirPaths.filter((p) => p === legacy.legacyPath).length,
        winnerAddDirFrames: winnerAddDirs.length,
        projectNode: await projectNode(f, legacy.projectId),
      })
    );
  } finally {
    await barrier.close();
  }
}

/**
 * 场景 1b：接管已完成目标复核并在 UPDATE 外键检查处等待时注入退登。
 * 接管事务已持有目标会话 FOR SHARE，退登写必须等提交；提交后补发目录授权前再次锁内复核，
 * 退登写入先于复核生效时跳过补发，绝不向已撤销连接下发 projects.add_dir。
 */
async function runPostValidationRevocationScenario(entry: ClaimEntry): Promise<void> {
  const f = await makeFixture();
  const name = `legacy-post-validation-${entry}`;
  const legacy = await setupLegacyOfflineProject(f, name);
  const device = await f.pairDevice('目标桌面');
  const conn = await f.connectDevice(device, (await f.issueTicket(device)).ticket);
  const barrier = await openPgBarrier(f.databaseUrl);
  try {
    await lockNodeRowForBarrier(barrier, conn.nodeId);
    const claimPromise = sendClaimEntry(f, entry, device, legacy, name);
    const claimWaiter = await waitForLockWaiter(
      barrier.client,
      (w) => isProjectUpdateLockWaiter(w, barrier.pid),
      '接管 UPDATE 等待目标节点外键行锁'
    );
    const logoutPromise = f.request('POST', '/api/v1/auth/logout', { refreshToken: f.desktopRefreshToken });
    // 修复后接管事务持有登录会话 FOR SHARE，退登写必须排队等待；未加锁时观察不到该等待，放行后仍会暴露向已撤销连接下发授权帧的禁止结果。
    const logoutWaiter = await waitForLockWaiter(
      barrier.client,
      (w) => isUserSessionsUpdateWaiter(w, claimWaiter.pid),
      '退登写等待接管事务的登录会话 FOR SHARE 锁',
      1500
    ).catch(() => null);
    console.log(
      '[M3-ENG-11] post-validation-revocation-window',
      JSON.stringify({
        entry,
        blockerPid: barrier.pid,
        claimWaiter: lockEvidence(claimWaiter),
        logoutWaiter: logoutWaiter ? lockEvidence(logoutWaiter) : null,
        logoutWriteBlockedByClaim: Boolean(logoutWaiter),
        deviceSocketOpen: conn.socket.ws.readyState === WebSocket.OPEN,
      })
    );
    await barrier.release();
    const claimRes = await claimPromise;
    await logoutPromise;
    expect(claimRes.statusCode, claimRes.body).toBe(200);
    expect(await projectNode(f, legacy.projectId)).toBe(conn.nodeId);
    await f.waitDeviceOffline(conn.nodeId);
    const addDirs = addDirFrames(conn.socket, legacy.legacyPath);
    expect(addDirs).toHaveLength(0);
    expect(pendingDirectoryGrants(f, conn.nodeId)).toHaveLength(0);
    expect(conn.socket.ws.readyState).not.toBe(WebSocket.OPEN);
    console.log(
      '[M3-ENG-11] post-validation-revocation-result',
      JSON.stringify({
        entry,
        claimStatus: claimRes.statusCode,
        projectNode: await projectNode(f, legacy.projectId),
        addDirFramesToRevokedConnection: addDirs.length,
        pendingGrantsAfter: pendingDirectoryGrants(f, conn.nodeId).length,
        deviceSocketClosed: conn.socket.ws.readyState !== WebSocket.OPEN,
      })
    );
  } finally {
    await barrier.close();
  }
}

describe('V5-WIN-02 旧命令行工作区接管与纯桌面远程链路', () => {
  it('离线旧 CLI 同路径先 409 LEGACY_PROJECT_CLAIMABLE，claimLegacy 原子接管保留历史会话，新老会话消息均走桌面设备', async () => {
    const f = await makeFixture();
    const legacyInstallId = randomUUID();
    const cli = await f.connectCli(legacyInstallId, '旧命令行主机');
    const legacyPath = path.join(f.home, 'legacy-repo');
    const legacyProject = await createLegacyProject(f, cli, legacyPath);
    // 旧命令行时期创建的历史会话与消息，用于核对接管后保留。
    const legacySessionRes = await f.request(
      'POST',
      '/api/v1/code/sessions',
      { projectId: legacyProject.id, agentId: 'codex' },
      f.ownerToken
    );
    expect(legacySessionRes.statusCode, legacySessionRes.body).toBe(201);
    const legacySessionId = legacySessionRes.json().data.id as string;
    await f.db.query(
      "INSERT INTO code_messages (code_session_id, sender_type, content) VALUES ($1::uuid, 'owner', '旧命令行历史任务')",
      [legacySessionId]
    );
    // 仅旧 CLI 在线时：全局 online=true（CLI 通道），但没有任何在线桌面设备汇总。
    const cliOnlySummary = await f.request('GET', '/api/v1/code/status', undefined, f.ownerToken);
    expect(cliOnlySummary.statusCode, cliOnlySummary.body).toBe(200);
    expect(cliOnlySummary.json().data).toMatchObject({
      online: true,
      nodeId: cli.nodeId,
      onlineDeviceInstallIds: [],
      preferredInstallId: null,
    });

    // 旧命令行离线后方可被桌面设备接管。
    cli.ws.close();
    await f.waitCliOffline();

    const desktop = await f.pairDevice('书房新电脑');
    const conn = await f.connectDevice(desktop, (await f.issueTicket(desktop)).ticket);

    // 无 installId 的旧调用方仍只按 CLI 通道报 online=false；但只读汇总能确定性指出在线桌面设备。
    const summaryBefore = await f.request('GET', '/api/v1/code/status', undefined, f.ownerToken);
    expect(summaryBefore.statusCode).toBe(200);
    expect(summaryBefore.json().data).toMatchObject({
      online: false,
      onlineDeviceInstallIds: [desktop.installId],
      preferredInstallId: desktop.installId,
    });
    expect(summaryBefore.json().data.nodeId).toBe(cli.nodeId);
    const desktopScopedBefore = await f.request(
      'GET',
      `/api/v1/code/status?installId=${encodeURIComponent(desktop.installId)}`,
      undefined,
      f.ownerToken
    );
    expect(desktopScopedBefore.statusCode).toBe(200);
    expect(desktopScopedBefore.json().data).toMatchObject({
      online: true,
      nodeId: conn.nodeId,
      hostname: desktop.hostname,
      projects: [],
    });

    // 默认与显式 claimLegacy=false 都只返回可读标记，不改归属、不发目录授权。
    for (const body of [
      { name: 'legacy-repo', absPath: legacyPath, installId: desktop.installId },
      { name: 'legacy-repo', absPath: legacyPath, installId: desktop.installId, claimLegacy: false },
    ]) {
      const marker = await f.request('POST', '/api/v1/code/projects', body, f.ownerToken);
      expect(marker.statusCode, marker.body).toBe(409);
      expect(marker.json().error.code).toBe('LEGACY_PROJECT_CLAIMABLE');
      expect(marker.json().projectId).toBe(legacyProject.id);
      expect(marker.body).not.toContain('主力电脑');
    }
    expect(await projectNode(f, legacyProject.id)).toBe(cli.nodeId);
    expect(conn.socket.frames.some((frame) => frame.method === 'projects.add_dir' && frame.params?.absPath === legacyPath)).toBe(false);

    // 显式 claimLegacy=true 原子接管：保留原项目 id 与历史会话，归属改到目标桌面节点并下发目录授权。
    const claimRes = await f.request(
      'POST',
      '/api/v1/code/projects',
      { name: 'legacy-repo', absPath: legacyPath, installId: desktop.installId, claimLegacy: true },
      f.ownerToken
    );
    expect(claimRes.statusCode, claimRes.body).toBe(200);
    expect(claimRes.json().data).toMatchObject({
      id: legacyProject.id,
      workerNodeId: conn.nodeId,
      name: 'legacy-repo',
      absPath: legacyPath,
    });
    const addDir = await waitForRpc(conn.socket.frames, 'projects.add_dir', (params) => params.absPath === legacyPath);
    expect(addDir.reqId).toBeTruthy();
    expect(await projectNode(f, legacyProject.id)).toBe(conn.nodeId);
    const historical = await f.db.query<{ id: string }>(
      'SELECT id FROM code_sessions WHERE project_id = $1::uuid ORDER BY created_at ASC',
      [legacyProject.id]
    );
    expect(historical.map((row) => row.id)).toContain(legacySessionId);
    expect(conn.socket.frames.some((frame) => frame.type === 'code.run_turn')).toBe(false);

    // 状态接口按节点反映接管结果：目标设备可见该项目，旧 CLI 节点不再拥有。
    const desktopScoped = await f.request(
      'GET',
      `/api/v1/code/status?installId=${encodeURIComponent(desktop.installId)}`,
      undefined,
      f.ownerToken
    );
    expect(desktopScoped.json().data.projects.map((p: { id: string }) => p.id)).toContain(legacyProject.id);
    const cliScoped = await f.request(
      'GET',
      `/api/v1/code/status?installId=${encodeURIComponent(legacyInstallId)}`,
      undefined,
      f.ownerToken
    );
    expect(cliScoped.statusCode).toBe(200);
    expect(cliScoped.json().data.projects).toEqual([]);

    // 接管后新建会话：走目标桌面设备派发。
    const newSessionRes = await f.request(
      'POST',
      '/api/v1/code/sessions',
      { projectId: legacyProject.id, agentId: 'codex', permissionMode: 'full' },
      f.ownerToken
    );
    expect(newSessionRes.statusCode, newSessionRes.body).toBe(201);
    const newSessionId = newSessionRes.json().data.id as string;
    expect(await sessionNode(f, newSessionId)).toBe(conn.nodeId);
    const sendNew = await f.request(
      'POST',
      `/api/v1/code/sessions/${newSessionId}/messages`,
      { content: '接管后新会话任务', clientMsgId: 'claim-new-1' },
      f.ownerToken
    );
    expect(sendNew.statusCode, sendNew.body).toBe(201);
    const frameNew = await waitForFrame(
      conn.socket.frames,
      'code.run_turn',
      (frame) => frame.payload?.clientMsgId === 'claim-new-1'
    );
    expect(frameNew.payload?.sessionId).toBe(newSessionId);
    expect(frameNew.payload?.prompt).toContain('接管后新会话任务');

    // 接管后对历史会话发消息：同样走目标桌面设备的 deviceConnection 派发。
    const sendOld = await f.request(
      'POST',
      `/api/v1/code/sessions/${legacySessionId}/messages`,
      { content: '接管后历史会话任务', clientMsgId: 'claim-old-1' },
      f.ownerToken
    );
    expect(sendOld.statusCode, sendOld.body).toBe(201);
    const frameOld = await waitForFrame(
      conn.socket.frames,
      'code.run_turn',
      (frame) => frame.payload?.clientMsgId === 'claim-old-1'
    );
    expect(frameOld.payload?.sessionId).toBe(legacySessionId);

    const [ownedRow] = await f.db.query<Record<string, unknown>>(
      `SELECT target_channel, target_node_id::text AS target_node_id, target_install_id::text AS target_install_id
         FROM code_messages WHERE code_session_id = $1::uuid AND client_msg_id = 'claim-new-1'`,
      [newSessionId]
    );
    expect(ownedRow).toMatchObject({
      target_channel: 'desktop',
      target_node_id: conn.nodeId,
      target_install_id: desktop.installId,
    });
    expect(cli.frames.some((frame) => frame.type === 'code.run_turn')).toBe(false);

    // 已归属目标设备的项目再次显式 /claim：幂等 200，不再改行。
    const idem = await f.request(
      'POST',
      `/api/v1/code/projects/${legacyProject.id}/claim`,
      { installId: desktop.installId },
      f.ownerToken
    );
    expect(idem.statusCode, idem.body).toBe(200);
    expect(idem.json().data).toMatchObject({ id: legacyProject.id, workerNodeId: conn.nodeId });
    expect(await projectNode(f, legacyProject.id)).toBe(conn.nodeId);
  }, 60_000);

  it('跨已配对桌面设备硬拒 409（对方离线也不接管），家人 403/未登录 401', async () => {
    const f = await makeFixture();
    const deviceA = await f.pairDevice('书房-A');
    const deviceB = await f.pairDevice('书房-B');
    const connA = await f.connectDevice(deviceA, (await f.issueTicket(deviceA)).ticket);
    const connB = await f.connectDevice(deviceB, (await f.issueTicket(deviceB)).ticket);
    const pathA = path.join(f.home, 'desktop-a-repo');
    const createA = await f.request(
      'POST',
      '/api/v1/code/projects',
      { name: 'desktop-a-repo', absPath: pathA, installId: deviceA.installId },
      f.ownerToken
    );
    expect(createA.statusCode, createA.body).toBe(201);
    const projectId = createA.json().data.id as string;
    await waitForRpc(connA.socket.frames, 'projects.add_dir', (params) => params.absPath === pathA);

    // B 显式接管 A 的工作区：409 拒绝且零改动、零授权帧。
    const claimB = await f.request(
      'POST',
      `/api/v1/code/projects/${projectId}/claim`,
      { installId: deviceB.installId },
      f.ownerToken
    );
    expect(claimB.statusCode, claimB.body).toBe(409);
    expect(claimB.json().error.code).toBe('CONFLICT');
    expect(await projectNode(f, projectId)).toBe(connA.nodeId);
    // 同名路径经 create + claimLegacy=true 同样拒绝，不泄露 B 上的目录细节。
    const createClaimB = await f.request(
      'POST',
      '/api/v1/code/projects',
      { name: 'desktop-a-repo', absPath: pathA, installId: deviceB.installId, claimLegacy: true },
      f.ownerToken
    );
    expect(createClaimB.statusCode, createClaimB.body).toBe(409);
    expect(createClaimB.json().error.code).toBe('CONFLICT');
    expect(await projectNode(f, projectId)).toBe(connA.nodeId);
    expect(connB.socket.frames.some((frame) => frame.method === 'projects.add_dir' && frame.params?.absPath === pathA)).toBe(false);

    // A 离线后 B 仍不得接管已配对桌面设备的工作区（与遗留 CLI 严格区分）。
    connA.socket.ws.close();
    await f.waitDeviceOffline(connA.nodeId);
    const claimBWhenAOffline = await f.request(
      'POST',
      `/api/v1/code/projects/${projectId}/claim`,
      { installId: deviceB.installId },
      f.ownerToken
    );
    expect(claimBWhenAOffline.statusCode, claimBWhenAOffline.body).toBe(409);
    expect(claimBWhenAOffline.json().error.code).toBe('CONFLICT');
    expect(await projectNode(f, projectId)).toBe(connA.nodeId);
    expect(connB.socket.frames.some((frame) => frame.method === 'projects.add_dir' && frame.params?.absPath === pathA)).toBe(false);

    // 家人与未登录不得调用接管接口或 claimLegacy 建目录。
    const family = await f.createFamily();
    for (const [method, url, body] of [
      ['POST', `/api/v1/code/projects/${projectId}/claim`, { installId: deviceB.installId }],
      ['POST', '/api/v1/code/projects', { name: 'x', absPath: path.join(f.home, 'x-repo'), installId: deviceB.installId, claimLegacy: true }],
    ] as const) {
      const familyRes = await f.request(method, url, body, family.token);
      expect(familyRes.statusCode, familyRes.body).toBe(403);
      const anonymous = await f.request(method, url, body);
      expect(anonymous.statusCode, anonymous.body).toBe(401);
    }
    expect(connB.socket.frames.some((frame) => frame.method === 'projects.add_dir' && frame.params?.absPath === path.join(f.home, 'x-repo'))).toBe(false);
  }, 60_000);

  it('旧 CLI 仍在线、目标未激活/离线/已撤销与未知/他人设备均拒接管，且不改动原归属', async () => {
    const f = await makeFixture();
    const cli = await f.connectCli(randomUUID(), '仍在线旧命令行');
    const legacyPath = path.join(f.home, 'legacy-online-repo');
    const legacyProject = await createLegacyProject(f, cli, legacyPath, 'legacy-online-repo');

    const desktop = await f.pairDevice('目标桌面');
    // 1) 目标设备刚签发凭证、尚未取票激活（phase=pending）→ 409，零改动。
    const pendingClaim = await f.request(
      'POST',
      `/api/v1/code/projects/${legacyProject.id}/claim`,
      { installId: desktop.installId },
      f.ownerToken
    );
    expect(pendingClaim.statusCode, pendingClaim.body).toBe(409);
    expect(pendingClaim.json().error.code).toBe('WORKER_OFFLINE');
    expect(await projectNode(f, legacyProject.id)).toBe(cli.nodeId);

    // 2) 取票激活但未连接（离线）→ 409，零改动。
    const ticket = await f.issueTicket(desktop);
    const offlineClaim = await f.request(
      'POST',
      `/api/v1/code/projects/${legacyProject.id}/claim`,
      { installId: desktop.installId },
      f.ownerToken
    );
    expect(offlineClaim.statusCode, offlineClaim.body).toBe(409);
    expect(offlineClaim.json().error.code).toBe('WORKER_OFFLINE');
    expect(await projectNode(f, legacyProject.id)).toBe(cli.nodeId);

    // 3) 目标设备在线但旧 CLI 仍在线 → 409，两种入口都拒绝且不发目录授权。
    const conn = await f.connectDevice(desktop, ticket.ticket);
    const onlineLegacyClaim = await f.request(
      'POST',
      `/api/v1/code/projects/${legacyProject.id}/claim`,
      { installId: desktop.installId },
      f.ownerToken
    );
    expect(onlineLegacyClaim.statusCode, onlineLegacyClaim.body).toBe(409);
    expect(onlineLegacyClaim.json().error.code).toBe('CONFLICT');
    const onlineLegacyCreate = await f.request(
      'POST',
      '/api/v1/code/projects',
      { name: 'legacy-online-repo', absPath: legacyPath, installId: desktop.installId, claimLegacy: true },
      f.ownerToken
    );
    expect(onlineLegacyCreate.statusCode, onlineLegacyCreate.body).toBe(409);
    expect(onlineLegacyCreate.json().error.code).toBe('CONFLICT');
    expect(await projectNode(f, legacyProject.id)).toBe(cli.nodeId);
    expect(conn.socket.frames.some((frame) => frame.method === 'projects.add_dir' && frame.params?.absPath === legacyPath)).toBe(false);

    // 4) 目标设备已撤销 → 409（先按绑定阶段拒绝，不会触碰项目）。
    const deviceStatus = await f.request(
      'GET',
      `/api/v1/code/worker-devices/${desktop.installId}`,
      undefined,
      f.ownerToken
    );
    const revoked = await f.request(
      'POST',
      `/api/v1/code/worker-devices/${desktop.installId}/revoke`,
      { expectedRevision: deviceStatus.json().data.revision },
      f.ownerToken
    );
    expect(revoked.statusCode, revoked.body).toBe(200);
    const revokedClaim = await f.request(
      'POST',
      `/api/v1/code/projects/${legacyProject.id}/claim`,
      { installId: desktop.installId },
      f.ownerToken
    );
    expect(revokedClaim.statusCode, revokedClaim.body).toBe(409);
    expect(revokedClaim.json().error.code).toBe('WORKER_OFFLINE');
    expect(await projectNode(f, legacyProject.id)).toBe(cli.nodeId);

    // 5) 未知项目 / 非法入参 / 他人设备隐藏 404。
    expect(
      await f.request('POST', `/api/v1/code/projects/${randomUUID()}/claim`, { installId: desktop.installId }, f.ownerToken)
    ).toMatchObject({ statusCode: 404 });
    expect(
      await f.request('POST', `/api/v1/code/projects/${legacyProject.id}/claim`, { installId: 'not-a-uuid' }, f.ownerToken)
    ).toMatchObject({ statusCode: 400 });
    expect(
      await f.request(
        'POST',
        '/api/v1/code/projects',
        { name: 'no-target', absPath: path.join(f.home, 'no-target'), claimLegacy: true },
        f.ownerToken
      )
    ).toMatchObject({ statusCode: 400 });

    const family = await f.createFamily();
    const familyInstallId = randomUUID();
    await f.db.query(
      `INSERT INTO worker_device_bindings
         (install_id, owner_id, node_id, bound_at, installation_public_key, hostname, revision, phase, credential_hash, attempt_id)
       VALUES ($1::uuid, $2::uuid, NULL, NULL, decode($3,'hex'), '家人的电脑', 1, 'pending', decode($4,'hex'), $5::uuid)`,
      [familyInstallId, family.id, randomBytes(32).toString('hex'), randomBytes(32).toString('hex'), randomUUID()]
    );
    const hidden = await f.request(
      'POST',
      `/api/v1/code/projects/${legacyProject.id}/claim`,
      { installId: familyInstallId },
      f.ownerToken
    );
    expect(hidden.statusCode, hidden.body).toBe(404);
    expect(hidden.body).not.toContain('家人的电脑');
    expect(await projectNode(f, legacyProject.id)).toBe(cli.nodeId);
  }, 60_000);

  it('两台在线桌面设备并发接管同一旧 CLI 工作区：恰好一台 200、一台 409，仅胜者收到目录授权', async () => {
    const f = await makeFixture();
    const cli = await f.connectCli(randomUUID(), '并发旧命令行');
    const legacyPath = path.join(f.home, 'legacy-race-repo');
    const legacyProject = await createLegacyProject(f, cli, legacyPath, 'legacy-race-repo');
    cli.ws.close();
    await f.waitCliOffline();

    const device1 = await f.pairDevice('并发桌面-1');
    const device2 = await f.pairDevice('并发桌面-2');
    const conn1 = await f.connectDevice(device1, (await f.issueTicket(device1)).ticket);
    const conn2 = await f.connectDevice(device2, (await f.issueTicket(device2)).ticket);

    const [first, second] = await Promise.all([
      f.request('POST', `/api/v1/code/projects/${legacyProject.id}/claim`, { installId: device1.installId }, f.ownerToken),
      f.request('POST', `/api/v1/code/projects/${legacyProject.id}/claim`, { installId: device2.installId }, f.ownerToken),
    ]);
    const statuses = [first.statusCode, second.statusCode].sort((a, b) => a - b);
    expect(statuses, `${first.body} | ${second.body}`).toEqual([200, 409]);
    const winner = first.statusCode === 200 ? { device: device1, conn: conn1, res: first } : { device: device2, conn: conn2, res: second };
    const loser = first.statusCode === 200 ? { device: device2, conn: conn2, res: second } : { device: device1, conn: conn1, res: first };
    expect(loser.res.json().error.code).toBe('CONFLICT');
    expect(winner.res.json().data).toMatchObject({ id: legacyProject.id, workerNodeId: winner.conn.nodeId });
    expect(await projectNode(f, legacyProject.id)).toBe(winner.conn.nodeId);
    await waitForRpc(winner.conn.socket.frames, 'projects.add_dir', (params) => params.absPath === legacyPath);
    await sleep(120);
    expect(winner.conn.socket.frames.some((frame) => frame.method === 'projects.add_dir' && frame.params?.absPath === legacyPath)).toBe(true);
    expect(loser.conn.socket.frames.some((frame) => frame.method === 'projects.add_dir' && frame.params?.absPath === legacyPath)).toBe(false);
    const rows = await f.db.query<{ id: string }>('SELECT id FROM authorized_projects WHERE abs_path = $1', [legacyPath]);
    expect(rows).toHaveLength(1);
  }, 60_000);

  it('纯桌面设备在线（无 CLI）：远程端用 worker-devices + status 汇总/定向查询完成授权、建会话与发消息，多候选仍 409 TARGET_REQUIRED', async () => {
    const f = await makeFixture();
    const desktop = await f.pairDevice('客厅桌面');
    const conn = await f.connectDevice(desktop, (await f.issueTicket(desktop)).ticket);

    // 远程（网页/手机主人的 web 会话）读设备列表：在线且可派发。
    const devices = await f.request('GET', '/api/v1/code/worker-devices', undefined, f.ownerToken);
    expect(devices.statusCode, devices.body).toBe(200);
    const listed = (devices.json().data.items as Array<Record<string, unknown>>).find(
      (item) => item.installId === desktop.installId
    );
    expect(listed).toMatchObject({
      installId: desktop.installId,
      workerNodeId: conn.nodeId,
      hostname: desktop.hostname,
      phase: 'active',
      online: true,
      canDispatch: true,
    });

    // 无 installId 的旧查询：全局 online 仅 CLI 通道=false，但汇总字段确定性给出在线设备。
    const summary = await f.request('GET', '/api/v1/code/status', undefined, f.ownerToken);
    expect(summary.statusCode, summary.body).toBe(200);
    expect(summary.json().data).toMatchObject({
      online: false,
      nodeId: conn.nodeId,
      hostname: desktop.hostname,
      onlineDeviceInstallIds: [desktop.installId],
      preferredInstallId: desktop.installId,
      projects: [],
    });
    const scoped = await f.request(
      'GET',
      `/api/v1/code/status?installId=${encodeURIComponent(desktop.installId)}`,
      undefined,
      f.ownerToken
    );
    expect(scoped.statusCode, scoped.body).toBe(200);
    expect(scoped.json().data).toMatchObject({ online: true, nodeId: conn.nodeId, hostname: desktop.hostname });
    expect(scoped.json().data.agents.codex.ready).toBe(true);
    expect(scoped.json().data.projects).toEqual([]);

    // 仅一台已激活桌面设备：无选择器建目录也能确定唯一目标；带 installId 的常规路径同样畅通。
    const repo = path.join(f.home, 'remote-repo');
    const projectRes = await f.request('POST', '/api/v1/code/projects', { name: 'remote-repo', absPath: repo }, f.ownerToken);
    expect(projectRes.statusCode, projectRes.body).toBe(201);
    expect(projectRes.json().data.workerNodeId).toBe(conn.nodeId);
    const projectId = projectRes.json().data.id as string;
    await waitForRpc(conn.socket.frames, 'projects.add_dir', (params) => params.absPath === repo);
    const scopedAfterProject = await f.request(
      'GET',
      `/api/v1/code/status?installId=${encodeURIComponent(desktop.installId)}`,
      undefined,
      f.ownerToken
    );
    expect(scopedAfterProject.json().data.projects).toEqual([
      expect.objectContaining({ id: projectId, workerNodeId: conn.nodeId, absPath: repo }),
    ]);

    const sessionsBefore = await f.request('GET', '/api/v1/code/sessions', undefined, f.ownerToken);
    expect(sessionsBefore.statusCode, sessionsBefore.body).toBe(200);
    expect(sessionsBefore.json().data.items).toEqual([]);

    const sessionRes = await f.request(
      'POST',
      '/api/v1/code/sessions',
      { projectId, agentId: 'codex', permissionMode: 'full' },
      f.ownerToken
    );
    expect(sessionRes.statusCode, sessionRes.body).toBe(201);
    const sessionId = sessionRes.json().data.id as string;
    expect(await sessionNode(f, sessionId)).toBe(conn.nodeId);

    const sessionsAfter = await f.request('GET', '/api/v1/code/sessions', undefined, f.ownerToken);
    expect(sessionsAfter.statusCode, sessionsAfter.body).toBe(200);
    expect((sessionsAfter.json().data.items as Array<{ id: string }>).map((item) => item.id)).toContain(sessionId);

    const sent = await f.request(
      'POST',
      `/api/v1/code/sessions/${sessionId}/messages`,
      { content: '纯桌面远程任务', clientMsgId: 'remote-desktop-1' },
      f.ownerToken
    );
    expect(sent.statusCode, sent.body).toBe(201);
    const runFrame = await waitForFrame(
      conn.socket.frames,
      'code.run_turn',
      (frame) => frame.payload?.clientMsgId === 'remote-desktop-1'
    );
    expect(runFrame.payload?.sessionId).toBe(sessionId);
    expect(runFrame.payload?.prompt).toContain('纯桌面远程任务');
    const [ownedRow] = await f.db.query<Record<string, unknown>>(
      `SELECT target_channel, target_node_id::text AS target_node_id, target_install_id::text AS target_install_id
         FROM code_messages WHERE code_session_id = $1::uuid AND client_msg_id = 'remote-desktop-1'`,
      [sessionId]
    );
    expect(ownedRow).toMatchObject({
      target_channel: 'desktop',
      target_node_id: conn.nodeId,
      target_install_id: desktop.installId,
    });

    // 第二台设备激活并在线后：无选择器建目录出现多候选必须 409 TARGET_REQUIRED；显式指定目标正常。
    const desktop2 = await f.pairDevice('卧室桌面');
    const pendingSummary = await f.request('GET', '/api/v1/code/status', undefined, f.ownerToken);
    expect(pendingSummary.json().data.onlineDeviceInstallIds).toEqual([desktop.installId]);
    const conn2 = await f.connectDevice(desktop2, (await f.issueTicket(desktop2)).ticket);
    const twoSummary = await f.request('GET', '/api/v1/code/status', undefined, f.ownerToken);
    const onlineIds = twoSummary.json().data.onlineDeviceInstallIds as string[];
    expect([...onlineIds].sort()).toEqual([desktop.installId, desktop2.installId].sort());
    expect(twoSummary.json().data.preferredInstallId).toBe(onlineIds[0]);
    const ambiguousPath = path.join(f.home, 'ambiguous-repo');
    const ambiguous = await f.request(
      'POST',
      '/api/v1/code/projects',
      { name: 'ambiguous-repo', absPath: ambiguousPath },
      f.ownerToken
    );
    expect(ambiguous.statusCode, ambiguous.body).toBe(409);
    expect(ambiguous.json().error.code).toBe('TARGET_REQUIRED');
    expect(conn.socket.frames.some((frame) => frame.method === 'projects.add_dir' && frame.params?.absPath === ambiguousPath)).toBe(false);
    expect(conn2.socket.frames.some((frame) => frame.method === 'projects.add_dir' && frame.params?.absPath === ambiguousPath)).toBe(false);
    const explicit2 = await f.request(
      'POST',
      '/api/v1/code/projects',
      { name: 'ambiguous-repo', absPath: ambiguousPath, installId: desktop2.installId },
      f.ownerToken
    );
    expect(explicit2.statusCode, explicit2.body).toBe(201);
    expect(explicit2.json().data.workerNodeId).toBe(conn2.nodeId);
    await waitForRpc(conn2.socket.frames, 'projects.add_dir', (params) => params.absPath === ambiguousPath);

    // 桌面端只认 ?installId=<本机>：第一台离线后其定向查询在线=false，绝不由第二台或汇总字段代报。
    conn.socket.ws.close();
    await f.waitDeviceOffline(conn.nodeId);
    const strictOffline = await f.request(
      'GET',
      `/api/v1/code/status?installId=${encodeURIComponent(desktop.installId)}`,
      undefined,
      f.ownerToken
    );
    expect(strictOffline.statusCode, strictOffline.body).toBe(200);
    expect(strictOffline.json().data).toMatchObject({ online: false, nodeId: conn.nodeId });
    const summaryOneOnline = await f.request('GET', '/api/v1/code/status', undefined, f.ownerToken);
    expect(summaryOneOnline.json().data.onlineDeviceInstallIds).toEqual([desktop2.installId]);
    expect(summaryOneOnline.json().data.preferredInstallId).toBe(desktop2.installId);
    expect(summaryOneOnline.json().data.online).toBe(false);

    // 全部桌面离线后汇总为空，不再给出可用选择。
    conn2.socket.ws.close();
    await f.waitDeviceOffline(conn2.nodeId);
    const summaryNone = await f.request('GET', '/api/v1/code/status', undefined, f.ownerToken);
    expect(summaryNone.json().data).toMatchObject({ online: false, onlineDeviceInstallIds: [], preferredInstallId: null });
  }, 90_000);
});

describe.skipIf(!process.env.NBOT_DISPATCH_TEST_POSTGRES_URL)(
  'M3-ENG-11 可控屏障：提交前撤销/换代与旧 CLI 重连（隔离 PG16）',
  () => {
    it('提交前目标登录会话撤销：/claim 与 claimLegacy 在锁内复核拒绝，不改归属且零目录授权帧', async () => {
      for (const entry of ['claim', 'claimLegacy'] as const) {
        await runPreCommitTargetMutationScenario({ entry, mutation: 'logout' });
      }
    }, 120_000);

    it('提交前目标设备换代/停用：/claim 与 claimLegacy 均按实拒绝，不改归属且零目录授权帧', async () => {
      await runPreCommitTargetMutationScenario({ entry: 'claim', mutation: 'revokeBinding' });
      await runPreCommitTargetMutationScenario({ entry: 'claimLegacy', mutation: 'rotateBinding' });
    }, 120_000);

    it('旧 CLI 在项目行锁窗口内重连上线：接管按 409 CONFLICT 拒绝，原归属与目标连接零副作用', async () => {
      await runOldCliReconnectRejectScenario();
    }, 90_000);

    it('提交后才注入退登：接管提交成功但不向已撤销连接下发 projects.add_dir', async () => {
      for (const entry of ['claim', 'claimLegacy'] as const) {
        await runPostValidationRevocationScenario(entry);
      }
    }, 120_000);

    it('旧 CLI 在接管 UPDATE 前重连：worker_nodes 行锁令重连等到提交后，重连授权快照零残留', async () => {
      for (const entry of ['claim', 'claimLegacy'] as const) {
        await runOldCliReconnectDuringUpdateScenario(entry);
      }
    }, 120_000);
  }
);

describe('M3-ENG-11 接管关键窗口：提交后断线/首次授权失败与混合入口并发（PG16 屏障 + PGlite 同套件）', () => {
  it('提交后、目录授权回执前断线：新连接重连后经权威授权收敛且仅一次有效授权，可正常建会话发消息', async () => {
    const f = await makeFixture();
    const legacy = await setupLegacyOfflineProject(f, 'legacy-disconnect');
    const device = await f.pairDevice('目标桌面');
    const firstTicket = await f.issueTicket(device);
    // 首次连接收到 projects.add_dir 后不回执，模拟目录授权回执前断线。
    const conn1 = await f.connectDevice(device, firstTicket.ticket, undefined, {
      addDirPolicy: () => 'ignore',
    });
    const claimRes = await f.request(
      'POST',
      `/api/v1/code/projects/${legacy.projectId}/claim`,
      { installId: device.installId },
      f.ownerToken
    );
    expect(claimRes.statusCode, claimRes.body).toBe(200);
    expect(await projectNode(f, legacy.projectId)).toBe(conn1.nodeId);
    const firstAddDir = await waitForRpc(
      conn1.socket.frames,
      'projects.add_dir',
      (params) => params.absPath === legacy.legacyPath
    );
    expect(firstAddDir.reqId).toBeTruthy();
    // 事务已提交、目录授权请求已到旧连接，但回执未确认前不得视为已应用，待补偿必须保留。
    expect(conn1.socket.authorizedDirs).not.toContain(legacy.legacyPath);
    expect(pendingDirectoryGrants(f, conn1.nodeId)).toContain(legacy.legacyPath);
    const firstConnectionId = f.bundle.workerHub.getLiveDeviceConnection(device.installId)?.connectionId;
    expect(firstConnectionId).toBeTruthy();

    conn1.socket.ws.close();
    await f.waitDeviceOffline(conn1.nodeId);
    expect(pendingDirectoryGrants(f, conn1.nodeId)).toContain(legacy.legacyPath);

    const secondTicket = await f.issueTicket(device);
    const conn2 = await f.connectDevice(device, secondTicket.ticket);
    const secondConnectionId = f.bundle.workerHub.getLiveDeviceConnection(device.installId)?.connectionId;
    expect(secondConnectionId).toBeTruthy();
    expect(secondConnectionId).not.toBe(firstConnectionId);
    const secondAddDir = await waitForRpc(
      conn2.socket.frames,
      'projects.add_dir',
      (params) => params.absPath === legacy.legacyPath
    );
    expect(secondAddDir.reqId).toBeTruthy();
    await vi.waitFor(() => {
      expect(pendingDirectoryGrants(f, conn2.nodeId)).toHaveLength(0);
      expect(conn2.socket.authorizedDirs).toContain(legacy.legacyPath);
    }, { timeout: 5000, interval: 20 });
    await sleep(350);

    const newAddDirs = addDirFrames(conn2.socket, legacy.legacyPath);
    expect(newAddDirs).toHaveLength(1);
    expect(addDirFrames(conn1.socket, legacy.legacyPath)).toHaveLength(1);
    expect(conn1.socket.authorizedDirs).not.toContain(legacy.legacyPath);
    expect(conn1.socket.ws.readyState).not.toBe(WebSocket.OPEN);
    expect(await projectNode(f, legacy.projectId)).toBe(conn2.nodeId);
    expect(pendingDirectoryGrants(f, conn2.nodeId)).toHaveLength(0);

    const sessionRes = await f.request(
      'POST',
      '/api/v1/code/sessions',
      { projectId: legacy.projectId, agentId: 'codex', permissionMode: 'full' },
      f.ownerToken
    );
    expect(sessionRes.statusCode, sessionRes.body).toBe(201);
    const sessionId = sessionRes.json().data.id as string;
    expect(await sessionNode(f, sessionId)).toBe(conn2.nodeId);
    const sendRes = await f.request(
      'POST',
      `/api/v1/code/sessions/${sessionId}/messages`,
      { content: '断线重连后继续任务', clientMsgId: 'claim-reconnect-disconnect-1' },
      f.ownerToken
    );
    expect(sendRes.statusCode, sendRes.body).toBe(201);
    const runFrame = await waitForFrame(
      conn2.socket.frames,
      'code.run_turn',
      (frame) => frame.payload?.clientMsgId === 'claim-reconnect-disconnect-1'
    );
    expect(runFrame.payload?.sessionId).toBe(sessionId);
    expect(conn1.socket.frames.some((frame) => frame.type === 'code.run_turn')).toBe(false);
    console.log(
      '[M3-ENG-11] reconnect-converge-disconnect',
      JSON.stringify({
        firstConnectionId,
        secondConnectionId,
        oldAddDirFrames: addDirFrames(conn1.socket, legacy.legacyPath).length,
        newAddDirFrames: newAddDirs.length,
        oldAppliedLegacyDir: conn1.socket.authorizedDirs.includes(legacy.legacyPath),
        newAuthorizedDirs: [...conn2.socket.authorizedDirs],
        pendingAfterReconnectAck: pendingDirectoryGrants(f, conn2.nodeId).length,
        projectNode: await projectNode(f, legacy.projectId),
        runTurnOnNewConnection: runFrame.payload?.clientMsgId,
      })
    );
  }, 90_000);

  it('提交后首次目录授权失败：保留待补偿，新连接重连仅补发一次成功，旧连接零副作用', async () => {
    const f = await makeFixture();
    const legacy = await setupLegacyOfflineProject(f, 'legacy-auth-fail');
    const device = await f.pairDevice('目标桌面');
    const firstTicket = await f.issueTicket(device);
    // 首次连接收到 projects.add_dir 后回执授权失败（不应用目录）。
    const conn1 = await f.connectDevice(device, firstTicket.ticket, undefined, {
      addDirPolicy: () => 'fail',
    });
    const claimRes = await f.request(
      'POST',
      `/api/v1/code/projects/${legacy.projectId}/claim`,
      { installId: device.installId },
      f.ownerToken
    );
    expect(claimRes.statusCode, claimRes.body).toBe(200);
    const firstAddDir = await waitForRpc(
      conn1.socket.frames,
      'projects.add_dir',
      (params) => params.absPath === legacy.legacyPath
    );
    const firstReqId = String(firstAddDir.reqId);
    await vi.waitFor(() => {
      expect(hubInternals(f).pendingRpcs.has(firstReqId)).toBe(false);
    }, { timeout: 3000, interval: 20 });
    // 首次授权失败已被处理：待补偿保留，旧连接没有应用该目录。
    expect(pendingDirectoryGrants(f, conn1.nodeId)).toContain(legacy.legacyPath);
    expect(conn1.socket.authorizedDirs).not.toContain(legacy.legacyPath);
    const oldConnectionId = f.bundle.workerHub.getLiveDeviceConnection(device.installId)?.connectionId;

    const oldClosed = new Promise<void>((resolve) => {
      if (conn1.socket.ws.readyState === WebSocket.CLOSED) resolve();
      else conn1.socket.ws.once('close', () => resolve());
    });
    const newTicket = await f.issueTicket(device);
    const conn2 = await f.connectDevice(device, newTicket.ticket);
    const newConnectionId = f.bundle.workerHub.getLiveDeviceConnection(device.installId)?.connectionId;
    expect(newConnectionId).toBeTruthy();
    expect(newConnectionId).not.toBe(oldConnectionId);
    await oldClosed;
    expect(conn1.socket.ws.readyState).toBe(WebSocket.CLOSED);

    const secondAddDir = await waitForRpc(
      conn2.socket.frames,
      'projects.add_dir',
      (params) => params.absPath === legacy.legacyPath
    );
    expect(secondAddDir.reqId).toBeTruthy();
    await vi.waitFor(() => {
      expect(pendingDirectoryGrants(f, conn2.nodeId)).toHaveLength(0);
      expect(conn2.socket.authorizedDirs).toContain(legacy.legacyPath);
    }, { timeout: 5000, interval: 20 });
    await sleep(350);

    const newAddDirs = addDirFrames(conn2.socket, legacy.legacyPath);
    expect(newAddDirs).toHaveLength(1);
    expect(addDirFrames(conn1.socket, legacy.legacyPath)).toHaveLength(1);
    expect(conn1.socket.authorizedDirs).not.toContain(legacy.legacyPath);
    expect(pendingDirectoryGrants(f, conn2.nodeId)).toHaveLength(0);
    expect(await projectNode(f, legacy.projectId)).toBe(conn2.nodeId);

    const sessionRes = await f.request(
      'POST',
      '/api/v1/code/sessions',
      { projectId: legacy.projectId, agentId: 'codex', permissionMode: 'full' },
      f.ownerToken
    );
    expect(sessionRes.statusCode, sessionRes.body).toBe(201);
    const sessionId = sessionRes.json().data.id as string;
    expect(await sessionNode(f, sessionId)).toBe(conn2.nodeId);
    const sendRes = await f.request(
      'POST',
      `/api/v1/code/sessions/${sessionId}/messages`,
      { content: '首次授权失败重连后任务', clientMsgId: 'claim-reconnect-fail-1' },
      f.ownerToken
    );
    expect(sendRes.statusCode, sendRes.body).toBe(201);
    const runFrame = await waitForFrame(
      conn2.socket.frames,
      'code.run_turn',
      (frame) => frame.payload?.clientMsgId === 'claim-reconnect-fail-1'
    );
    expect(runFrame.payload?.sessionId).toBe(sessionId);
    expect(conn1.socket.frames.some((frame) => frame.type === 'code.run_turn')).toBe(false);
    console.log(
      '[M3-ENG-11] reconnect-converge-first-failure',
      JSON.stringify({
        oldConnectionId,
        newConnectionId,
        oldAddDirFrames: addDirFrames(conn1.socket, legacy.legacyPath).length,
        newAddDirFrames: newAddDirs.length,
        oldAppliedLegacyDir: conn1.socket.authorizedDirs.includes(legacy.legacyPath),
        newAuthorizedDirs: [...conn2.socket.authorizedDirs],
        pendingAfterReconnectAck: pendingDirectoryGrants(f, conn2.nodeId).length,
        projectNode: await projectNode(f, legacy.projectId),
        runTurnOnNewConnection: runFrame.payload?.clientMsgId,
      })
    );
  }, 90_000);

  it('混合入口并发接管同一旧 CLI 工作区：显式锁等待窗口重叠，恰好一胜一败、败方零授权帧、DB 仅胜者一条记录', async () => {
    const f = await makeFixture();
    const name = 'legacy-mixed-race';
    const legacy = await setupLegacyOfflineProject(f, name);
    const device1 = await f.pairDevice('混合并发桌面-1');
    const device2 = await f.pairDevice('混合并发桌面-2');
    const conn1 = await f.connectDevice(device1, (await f.issueTicket(device1)).ticket);
    const conn2 = await f.connectDevice(device2, (await f.issueTicket(device2)).ticket);
    const isPg16 = f.db.driver === 'postgres';
    let barrier: PgBarrier | null = null;
    try {
      let req1: Promise<any>;
      let req2: Promise<any>;
      let lockWindow: Record<string, unknown> | null = null;
      let releasedAtMs = 0;
      if (isPg16) {
        barrier = await openPgBarrier(f.databaseUrl);
        const blocker = barrier;
        await lockProjectRowForBarrier(blocker, legacy.projectId);
        req1 = sendClaimEntry(f, 'claim', device1, legacy, name);
        req2 = sendClaimEntry(f, 'claimLegacy', device2, legacy, name);
        const firstWaiters = await waitForProjectRowWaiters(blocker.client, blocker.pid, 2, '混合入口双请求等待项目行锁');
        const firstSampleAt = new Date().toISOString();
        await sleep(120);
        const secondWaiters = await waitForProjectRowWaiters(blocker.client, blocker.pid, 2, '混合入口双请求持续等待项目行锁');
        const secondSampleAt = new Date().toISOString();
        const firstPids = firstWaiters.map((waiter) => waiter.pid).sort((a, b) => a - b);
        const secondPids = secondWaiters.map((waiter) => waiter.pid).sort((a, b) => a - b);
        expect(firstPids).toHaveLength(2);
        expect(new Set(firstPids).size).toBe(2);
        expect(secondPids).toEqual(firstPids);
        for (const waiter of secondWaiters) {
          expect(waiter.queryStart).toBeTruthy();
          expect(new Date(waiter.queryStart!).getTime()).toBeLessThanOrEqual(new Date(secondSampleAt).getTime());
        }
        releasedAtMs = Date.now();
        const releasedAt = new Date(releasedAtMs).toISOString();
        lockWindow = {
          blockerPid: blocker.pid,
          waiterPids: firstPids,
          firstSampleAt,
          secondSampleAt,
          releasedAt,
          waiters: secondWaiters.map((waiter) => lockEvidence(waiter)),
        };
        await blocker.release();
      } else {
        req1 = sendClaimEntry(f, 'claim', device1, legacy, name);
        req2 = sendClaimEntry(f, 'claimLegacy', device2, legacy, name);
      }
      const [first, second] = await Promise.all([req1, req2]);
      if (isPg16) expect(Date.now()).toBeGreaterThanOrEqual(releasedAtMs);
      const statuses = [first.statusCode, second.statusCode].sort((a, b) => a - b);
      expect(statuses, `${first.body} | ${second.body}`).toEqual([200, 409]);
      const firstWon = first.statusCode === 200;
      const winner = firstWon
        ? { device: device1, conn: conn1, res: first }
        : { device: device2, conn: conn2, res: second };
      const loser = firstWon
        ? { device: device2, conn: conn2, res: second }
        : { device: device1, conn: conn1, res: first };
      expect(loser.res.json().error.code).toBe('CONFLICT');
      expect(winner.res.json().data).toMatchObject({ id: legacy.projectId, workerNodeId: winner.conn.nodeId });
      expect(await projectNode(f, legacy.projectId)).toBe(winner.conn.nodeId);
      const rows = await f.db.query<{ id: string; worker_node_id: string }>(
        'SELECT id, worker_node_id::text AS worker_node_id FROM authorized_projects WHERE abs_path = $1',
        [legacy.legacyPath]
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ id: legacy.projectId, worker_node_id: winner.conn.nodeId });
      await waitForRpc(
        winner.conn.socket.frames,
        'projects.add_dir',
        (params) => params.absPath === legacy.legacyPath
      );
      await sleep(180);
      const winnerAddDirs = addDirFrames(winner.conn.socket, legacy.legacyPath);
      const loserAddDirs = addDirFrames(loser.conn.socket, legacy.legacyPath);
      expect(winnerAddDirs).toHaveLength(1);
      expect(loserAddDirs).toHaveLength(0);
      console.log(
        '[M3-ENG-11] mixed-entry-lock-window',
        JSON.stringify({
          driver: f.db.driver,
          lockWindow,
          winnerEntry: firstWon ? 'claim' : 'claimLegacy',
          statuses,
          winnerAddDirFrames: winnerAddDirs.length,
          loserAddDirFrames: loserAddDirs.length,
          authorizedProjectRows: rows,
        })
      );
    } finally {
      if (barrier) await barrier.close();
    }
  }, 90_000);
});
