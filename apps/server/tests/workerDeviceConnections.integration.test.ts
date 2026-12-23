/**
 * M1/S2 确认本机连接集成测试（apps/server）
 * 覆盖：设备短票签发/激活、专用 WS 请求头与 v3 hello 精确校验、真实 WebSocket 注册与 worker.registered、
 * 单次消费/60 秒过期/新票序列/旧票与旧 close 隔离、邻机隔离、CLI 同号与匿名节点碰撞、
 * DR-04 首次未 hello/脱节/同 UUID 导回/恢复删行、按安装状态查询与权限隐藏、独立连接不进入派发通道。
 * 驱动：始终实跑 PGlite；设置 NBOT_DISPATCH_TEST_POSTGRES_URL 时同套用例与 PG16.13 真实安装锁屏障实跑。
 */
import {
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign as signEd25519,
  type KeyObject,
} from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import pg from 'pg';
import WebSocket from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildWorkerDeviceSigningMessage,
  decodeWorkerDeviceSigningBytes,
  encodeWorkerDeviceSigningBytes,
  WORKER_DEVICE_TICKET_TTL_SECONDS,
  WORKER_DEVICE_ERROR_CODES,
  WORKER_DEVICE_EXECUTION_PERMIT_PROTOCOL,
  WORKER_DEVICE_TICKET_HEADER,
  WORKER_PERMIT_FRAMES,
  WorkerDeviceChallengeGrantSchema,
  WorkerDeviceIssueRespSchema,
  WorkerDeviceRegisteredSchema,
  WorkerDeviceSigningContextSchema,
  WorkerDeviceStatusSchema,
  WorkerDeviceTicketRespSchema,
  type WorkerDeviceRegistered,
  type WorkerDeviceSigningContext,
  type WorkerDeviceTicketResp,
} from '../../../packages/shared/src/workerDevices.js';
import { createWorkerRuntime, type AgentRuntime, type WorkerRuntime } from '@nbot/worker';
import { createApp, type ServerBundle } from '../src/app.js';
import { dispatchDatabaseUrl } from './dispatchDatabase.js';

const DEVICES_URL = '/api/v1/code/worker-devices';
const hasPostgres = Boolean(process.env.NBOT_DISPATCH_TEST_POSTGRES_URL);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TICKET_RE = /^[A-Za-z0-9_-]{43}$/;

/** 仅在 NBOT_S2_EVIDENCE=1 时打印脱敏观测值（状态码/计数/布尔/长度），绝不打印票、凭证、签名。 */
function evidence(event: string, detail: Record<string, unknown>): void {
  if (process.env.NBOT_S2_EVIDENCE === '1') {
    console.log(`[S2-EVIDENCE] ${event} ${JSON.stringify(detail)}`);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface InjectResponse {
  statusCode: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
  json(): any;
}

interface InstallKey {
  privateKey: KeyObject;
  raw: Buffer;
  base64url: string;
}

function createInstallKey(): InstallKey {
  const pair = generateKeyPairSync('ed25519');
  const spki = pair.publicKey.export({ format: 'der', type: 'spki' }) as Buffer;
  const raw = Buffer.from(spki.subarray(spki.length - 32));
  return { privateKey: pair.privateKey, raw, base64url: raw.toString('base64url') };
}

function signSigningBytes(key: InstallKey, signingBytes: string): string {
  return signEd25519(null, Buffer.from(signingBytes, 'base64url'), key.privateKey).toString(
    'base64url'
  );
}

function parseSigningContext(grant: { signingBytes: string }): WorkerDeviceSigningContext {
  const text = decodeWorkerDeviceSigningBytes(grant.signingBytes);
  const parsed = WorkerDeviceSigningContextSchema.parse(JSON.parse(text));
  expect(buildWorkerDeviceSigningMessage(parsed)).toBe(text);
  expect(encodeWorkerDeviceSigningBytes(parsed)).toBe(grant.signingBytes);
  return parsed;
}

function uniqueHostname(prefix = '书房'): string {
  return `${prefix}-${randomUUID().slice(0, 8)}`;
}

function uniqueUsername(prefix: string): string {
  return `${prefix}_${randomUUID().replaceAll('-', '').slice(0, 8)}`;
}

async function tableCount(db: { query: ServerBundle['dbContext']['query'] }, table: string): Promise<number> {
  const rows = await db.query<{ count: string | number }>(`SELECT COUNT(*) AS count FROM ${table}`);
  return Number(rows[0]?.count ?? 0);
}

interface PairedDevice {
  installId: string;
  credential: string;
  revision: number;
  key: InstallKey;
  hostname: string;
}

interface DeviceFixture {
  bundle: ServerBundle;
  home: string;
  databaseUrl: string;
  wsUrl: string;
  ownerId: string;
  ownerToken: string;
  desktopToken: string;
  desktopSid: string;
  webToken: string;
  familyId: string;
  familyToken: string;
  dataEpoch: string;
  request(
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    url: string,
    payload?: unknown,
    token?: string
  ): Promise<InjectResponse>;
  pairDevice(hostname?: string): Promise<PairedDevice>;
  issueTicket(
    device: PairedDevice,
    overrides?: { credential?: string; expectedRevision?: number; token?: string }
  ): Promise<InjectResponse>;
  issueTicketOk(device: PairedDevice): Promise<WorkerDeviceTicketResp>;
  getDevice(installId: string, token?: string): Promise<InjectResponse>;
  codeStatus(installId?: string, token?: string): Promise<InjectResponse>;
  setRequestHandler(handler: ((frame: any, ws: WebSocket) => void) | null): void;
  openSocket(headers?: Record<string, string | string[]>): Promise<WorkerSocket>;
  connectDevice(
    device: PairedDevice,
    ticket: string,
    hello?: Record<string, unknown>
  ): Promise<{ socket: WorkerSocket; registered: WorkerDeviceRegistered }>;
  connectCli(
    installId: string,
    options?: { nodeKey?: string; autoRespond?: boolean }
  ): Promise<{ socket: WorkerSocket; nodeId: string }>;
  cleanup(): Promise<void>;
}

interface WorkerSocket {
  ws: WebSocket;
  frames: Array<{ type?: string; payload?: Record<string, unknown>; method?: string; reqId?: string; [key: string]: unknown }>;
  closed: Promise<{ code: number; reason: string }>;
  sendJson(value: unknown): void;
}

async function createDeviceFixture(options: {
  databaseUrl?: string;
  clock?: () => number;
} = {}): Promise<DeviceFixture> {
  const databaseUrl = options.databaseUrl ?? (await dispatchDatabaseUrl());
  const home = await mkdtemp(path.join(tmpdir(), 'nbot-s2-connections-'));
  vi.stubEnv('NBOT_HOME', home);
  const jwtSecret = randomBytes(32).toString('hex');
  const workerToken = randomBytes(16).toString('hex');
  const bundle = await createApp({
    databaseUrl,
    jwtSecret,
    workerToken,
    masterKey: randomBytes(16).toString('hex'),
    logger: false,
    enableBackupScheduler: false,
    workerGraceMs: 120,
    ...(options.clock ? { workerDeviceClock: options.clock } : {}),
  });
  const sockets: WorkerSocket[] = [];
  let rpcHandler: ((frame: any, ws: WebSocket) => void) | null = null;

  const request: DeviceFixture['request'] = async (method, url, payload, token) => {
    const res = await bundle.app.inject({
      method,
      url,
      ...(payload === undefined ? {} : { payload: payload as object }),
      headers: token ? { authorization: `Bearer ${token}` } : undefined,
    });
    return res as unknown as InjectResponse;
  };

  try {
    const address = await bundle.app.listen({ host: '127.0.0.1', port: 0 });
    const wsUrl = `${address.replace(/^http/, 'ws')}/ws/worker`;
    const ownerUsername = uniqueUsername('s2_owner');
    const ownerPassword = `Test-Owner-${randomUUID()}`;
    const setup = await request('POST', '/api/v1/auth/setup-owner', {
      username: ownerUsername,
      displayName: '主人',
      password: ownerPassword,
      deviceType: 'web',
    });
    expect(setup.statusCode).toBe(201);
    const ownerId = setup.json().data.user.id as string;
    const ownerToken = setup.json().data.accessToken as string;

    const login = async (deviceType: 'desktop' | 'web', label: string) => {
      const res = await request('POST', '/api/v1/auth/login', {
        username: ownerUsername,
        password: ownerPassword,
        deviceType,
        deviceLabel: label,
      });
      expect(res.statusCode).toBe(200);
      const token = res.json().data.accessToken as string;
      const me = await request('GET', '/api/v1/auth/me', undefined, token);
      expect(me.statusCode).toBe(200);
      expect(me.json().data.deviceType).toBe(deviceType);
      return { token, sid: me.json().data.sid as string };
    };
    const desktop = await login('desktop', '书房桌面');
    const web = await login('web', '浏览器');
    const me = await request('GET', '/api/v1/auth/me', undefined, desktop.token);
    const dataEpoch = me.json().data.dataEpoch as string;
    expect(dataEpoch).toMatch(UUID_RE);

    const invite = await request('POST', '/api/v1/family/invites', { maxUses: 1 }, ownerToken);
    expect(invite.statusCode).toBe(201);
    const join = await request('POST', '/api/v1/auth/join-invite', {
      inviteCode: invite.json().data.code,
      username: uniqueUsername('s2_family'),
      displayName: '家人',
      password: `Test-Family-${randomUUID()}`,
      deviceType: 'web',
    });
    expect(join.statusCode).toBe(201);
    const familyId = join.json().data.user.id as string;
    const familyToken = join.json().data.accessToken as string;

    const pairDevice: DeviceFixture['pairDevice'] = async (hostnameInput) => {
      const key = createInstallKey();
      const hostname = hostnameInput ?? uniqueHostname();
      const challenge = await request(
        'POST',
        `${DEVICES_URL}/challenges`,
        {
          purpose: 'initial',
          clientRequestId: randomUUID(),
          attemptId: randomUUID(),
          installationPublicKey: key.base64url,
          hostname,
        },
        desktop.token
      );
      expect(challenge.statusCode).toBe(200);
      const grant = WorkerDeviceChallengeGrantSchema.parse(challenge.json().data);
      parseSigningContext(grant);
      const issue = await request(
        'POST',
        `${DEVICES_URL}/${grant.installId}/issue`,
        {
          expectedRevision: 0,
          attemptId: grant.attemptId,
          intent: 'initial',
          hostname,
          installationProof: {
            challengeId: grant.challengeId,
            signature: signSigningBytes(key, grant.signingBytes),
          },
        },
        desktop.token
      );
      expect(issue.statusCode).toBe(201);
      const issued = WorkerDeviceIssueRespSchema.parse(issue.json().data);
      return {
        installId: issued.installId,
        credential: issued.credential,
        revision: issued.revision,
        key,
        hostname,
      };
    };

    const issueTicket: DeviceFixture['issueTicket'] = (device, overrides = {}) =>
      request(
        'POST',
        `${DEVICES_URL}/${device.installId}/ticket`,
        {
          expectedRevision: overrides.expectedRevision ?? device.revision,
          credential: overrides.credential ?? device.credential,
        },
        overrides.token ?? desktop.token
      );

    const issueTicketOk: DeviceFixture['issueTicketOk'] = async (device) => {
      const res = await issueTicket(device);
      expect(res.statusCode).toBe(200);
      expect(res.headers['cache-control']).toContain('no-store');
      return WorkerDeviceTicketRespSchema.parse(res.json().data);
    };

    const openSocket: DeviceFixture['openSocket'] = async (headers = {}) => {
      const ws = new WebSocket(wsUrl, { headers: headers as Record<string, string> });
      const frames: WorkerSocket['frames'] = [];
      let resolveClosed!: (value: { code: number; reason: string }) => void;
      const closed = new Promise<{ code: number; reason: string }>((resolve) => {
        resolveClosed = resolve;
      });
      ws.on('message', (raw) => {
        let msg: WorkerSocket['frames'][number];
        try {
          msg = JSON.parse(String(raw));
        } catch {
          return;
        }
        frames.push(msg);
        // 仅当连接声明执行许可协议时 Hub 才发送挑战；自动完成真实请求/确认以便可派发断言。
        if (msg.type === WORKER_PERMIT_FRAMES.challenge && msg.payload && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({
            type: WORKER_PERMIT_FRAMES.request,
            payload: {
              connectionId: msg.payload.connectionId,
              sequence: msg.payload.sequence,
              challengeId: msg.payload.challengeId,
            },
          }));
        } else if (msg.type === WORKER_PERMIT_FRAMES.granted && msg.payload && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({
            type: WORKER_PERMIT_FRAMES.confirm,
            payload: {
              connectionId: msg.payload.connectionId,
              sequence: msg.payload.sequence,
              challengeId: msg.payload.challengeId,
            },
          }));
        }
        if (msg.method && msg.reqId && rpcHandler) rpcHandler(msg, ws);
      });
      ws.on('close', (code, reason) => resolveClosed({ code, reason: reason.toString() }));
      ws.on('error', () => undefined);
      await new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve());
        ws.once('error', (error) => reject(error));
      });
      const socket: WorkerSocket = {
        ws,
        frames,
        closed,
        sendJson(value) {
          if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(value));
        },
      };
      sockets.push(socket);
      return socket;
    };

    const helloPayload = (device: PairedDevice, hello: Record<string, unknown> = {}) => ({
      installId: device.installId,
      nodeKey: 'desktop-test-node',
      hostname: device.hostname,
      platform: 'win32',
      agents: { codex: { ready: true, version: 'mock-s2' } },
      authorizedDirs: [],
      authorizationSync: 3,
      ...hello,
    });

    const waitingFrame = async (
      socket: WorkerSocket,
      type: string,
      timeoutMs = 5000
    ): Promise<WorkerSocket['frames'][number]> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const frame = socket.frames.find((item) => item.type === type);
        if (frame) return frame;
        if (socket.ws.readyState === WebSocket.CLOSED) break;
        await sleep(15);
      }
      throw new Error(`等待 ${type} 帧超时；已收到 ${JSON.stringify(socket.frames.map((f) => f.type))}`);
    };

    const connectDevice: DeviceFixture['connectDevice'] = async (device, ticket, hello = {}) => {
      const socket = await openSocket({ [WORKER_DEVICE_TICKET_HEADER]: ticket });
      socket.sendJson({ type: 'worker.hello', payload: helloPayload(device, hello) });
      const frame = await waitingFrame(socket, 'worker.registered');
      return { socket, registered: WorkerDeviceRegisteredSchema.parse(frame.payload) };
    };

    const connectCli: DeviceFixture['connectCli'] = async (installId, opts = {}) => {
      if (opts.autoRespond !== false) {
        rpcHandler = (frame, ws) => {
          if (frame.method && frame.reqId && ws.readyState === WebSocket.OPEN) {
            ws.send(
              JSON.stringify({
                type: 'rpc.response',
                reqId: frame.reqId,
                ok: true,
                data: {
                  authorizedDirs: Array.isArray(frame.payload?.authorizedDirs)
                    ? frame.payload.authorizedDirs
                    : [],
                  authorizationApplied: true,
                  status: 'recovered',
                },
              })
            );
          }
        };
      }
      const socket = await openSocket({ 'x-worker-token': workerToken });
      socket.sendJson({
        type: 'worker.hello',
        payload: {
          installId,
          nodeKey: opts.nodeKey ?? `cli-${installId.slice(0, 8)}`,
          hostname: `cli-pc-${installId.slice(0, 6)}`,
          platform: 'win32',
          agents: { codex: { ready: true } },
          authorizedDirs: [],
          authorizationSync: 3,
          dispatchProtocol: 1,
          receiptStoreId: randomUUID(),
        },
      });
      await vi.waitFor(
        () => {
          const connection = bundle.workerHub.captureCodeDispatchConnection();
          expect(connection).not.toBeNull();
          expect(bundle.workerHub.isOnline()).toBe(true);
        },
        { timeout: 5000, interval: 20 }
      );
      return { socket, nodeId: bundle.workerHub.captureCodeDispatchConnection()!.nodeId };
    };

    const getDevice: DeviceFixture['getDevice'] = (installId, token = ownerToken) =>
      request('GET', `${DEVICES_URL}/${installId}`, undefined, token);

    const codeStatus: DeviceFixture['codeStatus'] = (installId, token = ownerToken) =>
      request(
        'GET',
        installId ? `/api/v1/code/status?installId=${encodeURIComponent(installId)}` : '/api/v1/code/status',
        undefined,
        token
      );

    let cleaned = false;
    return {
      bundle,
      home,
      databaseUrl,
      wsUrl,
      ownerId,
      ownerToken,
      desktopToken: desktop.token,
      desktopSid: desktop.sid,
      webToken: web.token,
      familyId,
      familyToken,
      dataEpoch,
      request,
      pairDevice,
      issueTicket,
      issueTicketOk,
      getDevice,
      codeStatus,
      setRequestHandler(handler) {
        rpcHandler = handler;
      },
      openSocket,
      connectDevice,
      connectCli,
      async cleanup() {
        if (cleaned) return;
        cleaned = true;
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

function idleAdapters(): Record<string, unknown> {
  const overrides: Record<string, unknown> = {};
  for (const id of ['codex', 'claude', 'cursor', 'workbuddy', 'agy', 'dsh', 'opencode']) {
    overrides[id] = {
      id,
      displayName: id,
      preferredTransport: 'acp',
      async detect() {
        return { id, name: id, ready: false, reason: '测试占位', transport: 'acp' };
      },
      async *runTurn() {
        yield { kind: 'done', content: 'noop' };
      },
    };
  }
  return overrides;
}

function mockNativeRuntime(): AgentRuntime {
  return {
    id: 'codex',
    runtimeKind: 'codex-app-server',
    implementation: 'mock-s2-device',
    async detect() {
      return { ready: false, reason: '测试占位' };
    },
    async openSession() {
      throw new Error('S2 设备连接不应触发原生会话');
    },
    async resumeSession() {
      throw new Error('S2 设备连接不应触发原生会话');
    },
    async listCapabilities() {
      throw new Error('S2 设备连接不应触发行能力列表');
    },
  };
}

const fixtureCleanups: DeviceFixture[] = [];
const runtimesToStop: WorkerRuntime[] = [];

afterEach(async () => {
  while (runtimesToStop.length) {
    const runtime = runtimesToStop.pop();
    await runtime?.stop().catch(() => undefined);
  }
  while (fixtureCleanups.length) {
    await fixtureCleanups.pop()?.cleanup();
  }
});

async function makeFixture(options: { databaseUrl?: string; clock?: () => number } = {}) {
  const fixture = await createDeviceFixture(options);
  fixtureCleanups.push(fixture);
  return fixture;
}

type DatabaseMode = { label: string; createDatabaseUrl: () => Promise<string> };
const MODES: DatabaseMode[] = [
  { label: 'PGlite', createDatabaseUrl: async () => 'pglite://memory' },
  ...(hasPostgres
    ? [{ label: 'PG16.13', createDatabaseUrl: () => dispatchDatabaseUrl() }]
    : []),
];

describe.each(MODES)('M1/S2 确认本机连接（$label）', (mode) => {
  it('S2 取票激活与真实 WebSocket 注册：worker.registered、活连接在线、节点绑定、心跳刷新与免派发隔离', async () => {
    const fixture = await makeFixture({ databaseUrl: await mode.createDatabaseUrl() });
    const device = await fixture.pairDevice();
    const beforeTicket = await fixture.getDevice(device.installId);
    expect(WorkerDeviceStatusSchema.parse(beforeTicket.json().data)).toMatchObject({
      installId: device.installId,
      workerNodeId: null,
      phase: 'pending',
      revision: 1,
      online: false,
      connectionId: null,
      lastSeenAt: null,
    });

    const issuedAtMs = Date.now();
    const ticketRes = await fixture.issueTicket(device);
    expect(ticketRes.statusCode).toBe(200);
    expect(ticketRes.headers['cache-control']).toContain('no-store');
    const ticketData = WorkerDeviceTicketRespSchema.parse(ticketRes.json().data);
    expect(ticketData.ticket).toMatch(TICKET_RE);
    expect(ticketData.connectionId).toMatch(UUID_RE);
    const ttlMs = new Date(ticketData.expiresAt).getTime() - issuedAtMs;
    expect(ttlMs).toBeGreaterThan(58_000);
    expect(ttlMs).toBeLessThanOrEqual(61_000);
    expect(ticketRes.body).not.toContain(device.credential);
    expect(ticketRes.json().data).toEqual({
      ticket: ticketData.ticket,
      expiresAt: ticketData.expiresAt,
      connectionId: ticketData.connectionId,
    });

    const afterTicket = await fixture.getDevice(device.installId);
    expect(WorkerDeviceStatusSchema.parse(afterTicket.json().data)).toMatchObject({
      phase: 'active',
      revision: 1,
      workerNodeId: null,
      online: false,
      connectionId: null,
      lastSeenAt: null,
    });

    const emptyStatus = await fixture.codeStatus(device.installId);
    expect(emptyStatus.statusCode).toBe(200);
    expect(emptyStatus.json().data).toMatchObject({
      online: false,
      nodeId: null,
      hostname: '未连接主力电脑',
      projects: [],
    });
    expect(
      Object.values(emptyStatus.json().data.agents as Record<string, { ready: boolean }>).every(
        (agent) => agent.ready === false
      )
    ).toBe(true);

    const { socket, registered } = await fixture.connectDevice(device, ticketData.ticket, {
      nodeKey: 'desktop-m1',
      hostname: `  已核对-${device.hostname}\u0007  `,
    });
    expect(registered).toEqual({
      installId: device.installId,
      workerNodeId: expect.stringMatching(UUID_RE),
      revision: 1,
      connectionId: ticketData.connectionId,
    });
    const postHello = await fixture.getDevice(device.installId);
    const postHelloStatus = WorkerDeviceStatusSchema.parse(postHello.json().data);
    expect(postHelloStatus).toMatchObject({
      installId: device.installId,
      workerNodeId: registered.workerNodeId,
      hostname: `已核对-${device.hostname}`,
      phase: 'active',
      revision: 1,
      online: true,
      connectionId: ticketData.connectionId,
    });
    expect(postHelloStatus.lastSeenAt).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z$/);

    const bindingRow = await fixture.bundle.dbContext.query<{
      node_id: string | null;
      bound_at: Date | string | null;
      phase: string;
      revision: number;
    }>(
      `SELECT node_id::text AS node_id, bound_at, phase, revision FROM worker_device_bindings WHERE install_id=$1::uuid`,
      [device.installId]
    );
    expect(bindingRow[0]).toMatchObject({
      node_id: registered.workerNodeId,
      phase: 'active',
      revision: 1,
    });
    expect(bindingRow[0]!.bound_at).not.toBeNull();
    const nodeRow = await fixture.bundle.dbContext.query<{
      id: string;
      install_id: string;
      node_key: string;
      hostname: string;
      online: boolean;
      agents_status: Record<string, { ready?: boolean }>;
    }>(
      `SELECT id::text AS id, install_id, node_key, hostname, online, agents_status FROM worker_nodes WHERE id=$1::uuid`,
      [registered.workerNodeId]
    );
    expect(nodeRow[0]).toMatchObject({
      id: registered.workerNodeId,
      install_id: device.installId,
      node_key: 'desktop-m1',
      hostname: `已核对-${device.hostname}`,
      online: false,
    });
    expect(nodeRow[0]!.agents_status.codex?.ready).toBe(true);

    const scoped = await fixture.codeStatus(device.installId);
    expect(scoped.statusCode).toBe(200);
    expect(scoped.json().data).toMatchObject({
      online: true,
      nodeId: registered.workerNodeId,
      nodeKey: 'desktop-m1',
      hostname: `已核对-${device.hostname}`,
      projects: [],
    });
    expect(scoped.json().data.agents.codex).toMatchObject({ ready: true, version: 'mock-s2' });

    // 独立设备连接只登记和查询：不占旧 CLI 通道，旧全局状态不得因设备在线代报在线。
    expect(fixture.bundle.workerHub.isOnline()).toBe(false);
    expect(fixture.bundle.workerHub.getActiveNodeId()).toBeNull();
    expect(fixture.bundle.workerHub.captureCodeDispatchConnection()).toBeNull();
    const legacy = await fixture.codeStatus();
    expect(legacy.statusCode).toBe(200);
    expect(legacy.json().data.online).toBe(false);

    // 心跳刷新当前连接 lastSeenAt；不改变在线结论。
    await sleep(25);
    const beforeHeartbeat = WorkerDeviceStatusSchema.parse(
      (await fixture.getDevice(device.installId)).json().data
    ).lastSeenAt!;
    socket.sendJson({
      type: 'worker.heartbeat',
      payload: { agents: { codex: { ready: true, version: 'heartbeat-s2' } } },
    });
    await vi.waitFor(async () => {
      const status = WorkerDeviceStatusSchema.parse(
        (await fixture.getDevice(device.installId)).json().data
      );
      expect(status.online).toBe(true);
      expect(new Date(status.lastSeenAt!).getTime()).toBeGreaterThan(
        new Date(beforeHeartbeat).getTime()
      );
    });
    // 设备心跳同时刷新节点助手快照，按安装查询立即可见且不改变旧通道在线态。
    await vi.waitFor(async () => {
      const status = await fixture.codeStatus(device.installId);
      expect(status.json().data.agents.codex).toMatchObject({
        ready: true,
        version: 'heartbeat-s2',
      });
    });
    expect(fixture.bundle.workerHub.isOnline()).toBe(false);

    // 票明文不落库：绑定/申请/挑战三张表拼接文本都不含票串。
    const persisted = await fixture.bundle.dbContext.query(
      `SELECT install_id::text || '|' || COALESCE(hostname,'') || '|' || COALESCE(encode(credential_hash,'hex'),'') AS text
         FROM worker_device_bindings
       UNION ALL
       SELECT install_id::text || '|' || status || '|' || attempt_id::text FROM worker_device_pairing_requests
       UNION ALL
       SELECT challenge_id::text || '|' || purpose || '|' || COALESCE(encode(signing_bytes,'hex'),'') FROM worker_device_challenges`
    );
    expect(JSON.stringify(persisted)).not.toContain(ticketData.ticket);
    expect(JSON.stringify(persisted)).not.toContain(device.credential);
    evidence('ticket-register', {
      ticketLength: ticketData.ticket.length,
      ttlSeconds: Math.round(ttlMs / 1000),
      registeredRevision: registered.revision,
      online: true,
      legacyOnline: legacy.json().data.online,
      connectionIdMatches: registered.connectionId === ticketData.connectionId,
    });
  });

  it('S2 hello authorizationSync 精确为 3：缺失/1/2/字符串/未知全部先拒绝，不替换已有连接、不消费票、无派发副作用', async () => {
    const fixture = await makeFixture({ databaseUrl: await mode.createDatabaseUrl() });
    const device = await fixture.pairDevice();
    const firstTicket = await fixture.issueTicketOk(device);
    const { socket: firstSocket, registered: firstRegistered } = await fixture.connectDevice(
      device,
      firstTicket.ticket
    );
    const identityBefore = fixture.bundle.workerHub.captureCodeDispatchConnection();
    expect(identityBefore).toBeNull();
    const secondTicket = await fixture.issueTicketOk(device);
    const nodesBefore = await tableCount(fixture.bundle.dbContext, 'worker_nodes');
    const bindingBefore = await fixture.bundle.dbContext.query(
      `SELECT node_id::text, bound_at, hostname, revision, phase FROM worker_device_bindings WHERE install_id=$1::uuid`,
      [device.installId]
    );

    const invalidValues: Array<{ label: string; payload: Record<string, unknown> }> = [
      { label: 'missing', payload: (() => { const p: Record<string, unknown> = { installId: device.installId, nodeKey: 'bad', hostname: device.hostname, platform: 'win32' }; return p; })() },
      { label: '1', payload: { installId: device.installId, nodeKey: 'bad', hostname: device.hostname, platform: 'win32', authorizationSync: 1 } },
      { label: '2', payload: { installId: device.installId, nodeKey: 'bad', hostname: device.hostname, platform: 'win32', authorizationSync: 2 } },
      { label: 'string3', payload: { installId: device.installId, nodeKey: 'bad', hostname: device.hostname, platform: 'win32', authorizationSync: '3' } },
      { label: 'unknown', payload: { installId: device.installId, nodeKey: 'bad', hostname: device.hostname, platform: 'win32', authorizationSync: 4 } },
      { label: 'null', payload: { installId: device.installId, nodeKey: 'bad', hostname: device.hostname, platform: 'win32', authorizationSync: null } },
    ];
    for (const variant of invalidValues) {
      const socket = await fixture.openSocket({ [WORKER_DEVICE_TICKET_HEADER]: secondTicket.ticket });
      socket.sendJson({ type: 'worker.hello', payload: variant.payload });
      const closed = await socket.closed;
      expect(closed.code, variant.label).toBe(4003);
      expect(socket.frames).toContainEqual({
        type: 'worker.error',
        payload: expect.objectContaining({ code: 'WORKER_UPGRADE_REQUIRED' }),
      });
      expect(socket.frames.some((frame) => frame.type === 'worker.registered')).toBe(false);
      const status = WorkerDeviceStatusSchema.parse(
        (await fixture.getDevice(device.installId)).json().data
      );
      expect(status).toMatchObject({
        online: true,
        connectionId: firstTicket.connectionId,
        workerNodeId: firstRegistered.workerNodeId,
      });
      expect(await tableCount(fixture.bundle.dbContext, 'worker_nodes')).toBe(nodesBefore);
    }
    const bindingAfter = await fixture.bundle.dbContext.query(
      `SELECT node_id::text, bound_at, hostname, revision, phase FROM worker_device_bindings WHERE install_id=$1::uuid`,
      [device.installId]
    );
    expect(bindingAfter).toEqual(bindingBefore);
    expect(firstSocket.ws.readyState).toBe(WebSocket.OPEN);

    // 同一张票在多次非法协议 hello 后仍未被消费：合规 hello 可用它完成注册并替换旧连接。
    const { socket: replacedSocket, registered } = await fixture.connectDevice(
      device,
      secondTicket.ticket
    );
    expect(registered.connectionId).toBe(secondTicket.connectionId);
    expect(registered.workerNodeId).toBe(firstRegistered.workerNodeId);
    expect(await firstSocket.closed).toMatchObject({ code: 4009 });
    expect(replacedSocket.ws.readyState).toBe(WebSocket.OPEN);
    expect(await tableCount(fixture.bundle.dbContext, 'worker_nodes')).toBe(nodesBefore);
    evidence('auth-sync-rejections', {
      variants: invalidValues.map((v) => v.label),
      closeCode: 4003,
      ticketConsumedOnValidHello: true,
      replacementCode: 4009,
    });
  });

  it('S2 票校验矩阵：错误/缺失/重复票头/混用旧 token/正文传票/跨安装号均拒绝且不消费票、不替换在线连接', async () => {
    const fixture = await makeFixture({ databaseUrl: await mode.createDatabaseUrl() });
    const deviceA = await fixture.pairDevice();
    const deviceB = await fixture.pairDevice();
    const ticketA = await fixture.issueTicketOk(deviceA);
    const { socket: socketA } = await fixture.connectDevice(deviceA, ticketA.ticket);
    const ticketB = await fixture.issueTicketOk(deviceB);
    const workerToken = fixture.bundle.config.workerToken!;
    const expectedA = WorkerDeviceStatusSchema.parse(
      (await fixture.getDevice(deviceA.installId)).json().data
    );
    const nodesBefore = await tableCount(fixture.bundle.dbContext, 'worker_nodes');

    const rejectWith = async (
      label: string,
      headers: Record<string, string | string[]>,
      helloPayload: Record<string, unknown>
    ) => {
      const socket = await fixture.openSocket(headers);
      if (helloPayload) {
        socket.sendJson({ type: 'worker.hello', payload: helloPayload });
      }
      const closed = await socket.closed;
      expect(closed.code, label).toBe(4001);
      expect(socket.frames.some((frame) => frame.type === 'worker.registered'), label).toBe(false);
      expect(socket.ws.readyState).not.toBe(WebSocket.OPEN);
      const current = WorkerDeviceStatusSchema.parse(
        (await fixture.getDevice(deviceA.installId)).json().data
      );
      expect(current).toMatchObject({
        online: true,
        connectionId: expectedA.connectionId,
        workerNodeId: expectedA.workerNodeId,
      });
      expect(socketA.ws.readyState).toBe(WebSocket.OPEN);
    };

    const helloB = (overrides: Record<string, unknown> = {}) => ({
      installId: deviceB.installId,
      nodeKey: 'device-b',
      hostname: deviceB.hostname,
      platform: 'win32',
      authorizationSync: 3,
      ...overrides,
    });

    await rejectWith('wrongTicket', { [WORKER_DEVICE_TICKET_HEADER]: 'z'.repeat(43) }, helloB());
    await rejectWith('malformedTicket', { [WORKER_DEVICE_TICKET_HEADER]: 'short' }, helloB());
    await rejectWith('missingTicket', {}, helloB());
    await rejectWith(
      'duplicateTicketHeader',
      { [WORKER_DEVICE_TICKET_HEADER]: [ticketB.ticket, ticketB.ticket] },
      helloB()
    );
    await rejectWith(
      'mixedCliHeader',
      { [WORKER_DEVICE_TICKET_HEADER]: ticketB.ticket, 'x-worker-token': workerToken },
      helloB()
    );
    await rejectWith(
      'mixedCliBody',
      { [WORKER_DEVICE_TICKET_HEADER]: ticketB.ticket },
      helloB({ token: workerToken })
    );
    await rejectWith(
      'ticketInBody',
      { [WORKER_DEVICE_TICKET_HEADER]: ticketB.ticket },
      helloB({ ticket: ticketB.ticket })
    );
    await rejectWith(
      'installMismatch',
      { [WORKER_DEVICE_TICKET_HEADER]: ticketB.ticket },
      helloB({ installId: deviceA.installId })
    );
    await rejectWith(
      'ticketInBodyWithoutHeader',
      {},
      helloB({ ticket: ticketB.ticket })
    );

    expect(await tableCount(fixture.bundle.dbContext, 'worker_nodes')).toBe(nodesBefore);
    expect(
      WorkerDeviceStatusSchema.parse((await fixture.getDevice(deviceB.installId)).json().data)
    ).toMatchObject({ online: false, connectionId: null, workerNodeId: null });

    // 所有拒绝都未消费 B 的票：用原票完成 B 的合规注册，A 在线不受影响（邻机隔离）。
    const { socket: socketB, registered: registeredB } = await fixture.connectDevice(
      deviceB,
      ticketB.ticket
    );
    expect(registeredB.connectionId).toBe(ticketB.connectionId);
    expect(socketB.ws.readyState).toBe(WebSocket.OPEN);
    expect(socketA.ws.readyState).toBe(WebSocket.OPEN);
    const statuses = await Promise.all([
      fixture.getDevice(deviceA.installId),
      fixture.getDevice(deviceB.installId),
    ]);
    expect(WorkerDeviceStatusSchema.parse(statuses[0]!.json().data)).toMatchObject({
      online: true,
      connectionId: ticketA.connectionId,
    });
    expect(WorkerDeviceStatusSchema.parse(statuses[1]!.json().data)).toMatchObject({
      online: true,
      connectionId: ticketB.connectionId,
      workerNodeId: registeredB.workerNodeId,
    });
    expect(registeredB.workerNodeId).not.toBe(expectedA.workerNodeId);
    evidence('ticket-rejections', {
      cases: 9,
      closeCode: 4001,
      ticketBReusable: true,
      neighborStillOnline: true,
    });
  });

  it('S2 票 60 秒过期/单次消费/重复重连：过期与重用拒绝，新票重连沿用同一节点且不新增节点', async () => {
    let now = Date.now();
    const fixture = await makeFixture({
      databaseUrl: await mode.createDatabaseUrl(),
      clock: () => now,
    });
    const device = await fixture.pairDevice();
    const ticket1 = await fixture.issueTicketOk(device);
    now += (WORKER_DEVICE_TICKET_TTL_SECONDS + 1) * 1000;
    const expiredSocket = await fixture.openSocket({
      [WORKER_DEVICE_TICKET_HEADER]: ticket1.ticket,
    });
    expiredSocket.sendJson({
      type: 'worker.hello',
      payload: {
        installId: device.installId,
        nodeKey: 'desktop-expire',
        hostname: device.hostname,
        platform: 'win32',
        authorizationSync: 3,
      },
    });
    expect(await expiredSocket.closed).toMatchObject({ code: 4001 });
    expect(expiredSocket.frames.some((frame) => frame.type === 'worker.registered')).toBe(false);
    expect(
      WorkerDeviceStatusSchema.parse((await fixture.getDevice(device.installId)).json().data)
    ).toMatchObject({ online: false, workerNodeId: null, phase: 'active' });

    const ticket2 = await fixture.issueTicketOk(device);
    const { socket: socket2, registered: registered2 } = await fixture.connectDevice(
      device,
      ticket2.ticket
    );
    expect(registered2.workerNodeId).toMatch(UUID_RE);
    const nodeCountAfterBind = await tableCount(fixture.bundle.dbContext, 'worker_nodes');
    expect(nodeCountAfterBind).toBe(1);

    // 已消费票重放拒绝；断开后同票也不能重连。
    const replay = await fixture.openSocket({ [WORKER_DEVICE_TICKET_HEADER]: ticket2.ticket });
    replay.sendJson({
      type: 'worker.hello',
      payload: {
        installId: device.installId,
        nodeKey: 'desktop-expire',
        hostname: device.hostname,
        platform: 'win32',
        authorizationSync: 3,
      },
    });
    expect(await replay.closed).toMatchObject({ code: 4001 });
    socket2.ws.close(1000, 'test close');
    await socket2.closed;
    await vi.waitFor(async () => {
      expect(
        WorkerDeviceStatusSchema.parse((await fixture.getDevice(device.installId)).json().data)
      ).toMatchObject({ online: false, connectionId: null, workerNodeId: registered2.workerNodeId });
    });

    const ticket3 = await fixture.issueTicketOk(device);
    const { registered: registered3 } = await fixture.connectDevice(device, ticket3.ticket);
    expect(registered3.workerNodeId).toBe(registered2.workerNodeId);
    expect(registered3.connectionId).toBe(ticket3.connectionId);
    expect(await tableCount(fixture.bundle.dbContext, 'worker_nodes')).toBe(nodeCountAfterBind);
    expect(
      WorkerDeviceStatusSchema.parse((await fixture.getDevice(device.installId)).json().data)
    ).toMatchObject({
      online: true,
      workerNodeId: registered2.workerNodeId,
      connectionId: ticket3.connectionId,
      revision: 1,
    });
    evidence('ticket-ttl-reuse', {
      ttlSeconds: WORKER_DEVICE_TICKET_TTL_SECONDS,
      expiredCloseCode: 4001,
      consumedReplayRejected: true,
      nodeReused: true,
      nodeRows: nodeCountAfterBind,
    });
  });

  it('S2 取票鉴权与 hello 发布前复核：会话/凭证/版本门禁不发票，权限/会话/版本变化拒绝发布且不消费票', async () => {
    const fixture = await makeFixture({ databaseUrl: await mode.createDatabaseUrl() });
    const device = await fixture.pairDevice();
    const ticketUrl = `${DEVICES_URL}/${device.installId}/ticket`;
    const ticketBody = { expectedRevision: device.revision, credential: device.credential };

    // 取票仅限当前主人桌面会话：未登录 / 家人 / 主人网页会话均拒绝。
    const unauth = await fixture.request('POST', ticketUrl, ticketBody);
    expect(unauth.statusCode).toBe(401);
    const family = await fixture.issueTicket(device, { token: fixture.familyToken });
    expect(family.statusCode).toBe(403);
    const web = await fixture.issueTicket(device, { token: fixture.webToken });
    expect(web.statusCode).toBe(403);

    // 凭证不符与版本不符拒绝且发票响应不回显凭证；绑定保持 pending 未激活。
    const wrongCredential = await fixture.issueTicket(device, {
      credential: randomBytes(32).toString('base64url'),
    });
    expect(wrongCredential.statusCode).toBe(403);
    expect(wrongCredential.json().error.code).toBe(
      WORKER_DEVICE_ERROR_CODES.WORKER_DEVICE_CREDENTIAL_INVALID
    );
    expect(wrongCredential.body).not.toContain(device.credential);
    const wrongRevision = await fixture.issueTicket(device, {
      expectedRevision: device.revision + 1,
    });
    expect(wrongRevision.statusCode).toBe(409);
    expect(wrongRevision.json().error.code).toBe(
      WORKER_DEVICE_ERROR_CODES.PAIRING_REVISION_CONFLICT
    );
    expect(wrongRevision.body).not.toContain(device.credential);
    expect(
      WorkerDeviceStatusSchema.parse((await fixture.getDevice(device.installId)).json().data)
    ).toMatchObject({ phase: 'pending', revision: device.revision, workerNodeId: null, online: false });
    expect(await tableCount(fixture.bundle.dbContext, 'worker_nodes')).toBe(0);

    const sendHello = async (ticket: string) => {
      const socket = await fixture.openSocket({ [WORKER_DEVICE_TICKET_HEADER]: ticket });
      socket.sendJson({
        type: 'worker.hello',
        payload: {
          installId: device.installId,
          nodeKey: 'desktop-recheck',
          hostname: device.hostname,
          platform: 'win32',
          authorizationSync: 3,
        },
      });
      return socket;
    };

    // 取票激活 pending -> active；hello 前权限代变化必须拒绝发布，且失败不消费票。
    const ticket1 = await fixture.issueTicketOk(device);
    await fixture.bundle.dbContext.query(
      `UPDATE code_attention_permission_state SET generation = generation + 1`
    );
    const permissionAttempt = await sendHello(ticket1.ticket);
    expect(await permissionAttempt.closed).toMatchObject({ code: 4001 });
    expect(permissionAttempt.frames).toContainEqual({
      type: 'worker.error',
      payload: expect.objectContaining({
        code: WORKER_DEVICE_ERROR_CODES.WORKER_DEVICE_SESSION_INVALID,
      }),
    });
    expect(permissionAttempt.frames.some((frame) => frame.type === 'worker.registered')).toBe(false);
    expect(await tableCount(fixture.bundle.dbContext, 'worker_nodes')).toBe(0);
    expect(
      WorkerDeviceStatusSchema.parse((await fixture.getDevice(device.installId)).json().data)
    ).toMatchObject({ phase: 'active', workerNodeId: null, online: false });
    await fixture.bundle.dbContext.query(
      `UPDATE code_attention_permission_state SET generation = generation - 1`
    );
    const { registered: firstRegistered } = await fixture.connectDevice(device, ticket1.ticket);
    expect(firstRegistered.workerNodeId).toMatch(UUID_RE);
    expect(await tableCount(fixture.bundle.dbContext, 'worker_nodes')).toBe(1);

    // 取票后绑定版本变化：hello 在发布前复验 revision 拒绝，不替换/新建节点；恢复版本后原票仍可用。
    const ticket2 = await fixture.issueTicketOk(device);
    await fixture.bundle.dbContext.query(
      `UPDATE worker_device_bindings SET revision = revision + 1 WHERE install_id = $1::uuid`,
      [device.installId]
    );
    const revisionAttempt = await sendHello(ticket2.ticket);
    expect(await revisionAttempt.closed).toMatchObject({ code: 4001 });
    expect(revisionAttempt.frames).toContainEqual({
      type: 'worker.error',
      payload: expect.objectContaining({
        code: WORKER_DEVICE_ERROR_CODES.PAIRING_REVISION_CONFLICT,
      }),
    });
    expect(revisionAttempt.frames.some((frame) => frame.type === 'worker.registered')).toBe(false);
    expect(await tableCount(fixture.bundle.dbContext, 'worker_nodes')).toBe(1);
    await fixture.bundle.dbContext.query(
      `UPDATE worker_device_bindings SET revision = revision - 1 WHERE install_id = $1::uuid`,
      [device.installId]
    );
    const { registered: secondRegistered } = await fixture.connectDevice(device, ticket2.ticket);
    expect(secondRegistered.workerNodeId).toBe(firstRegistered.workerNodeId);

    // 取票后桌面会话被吊销：hello 复验会话失败且不发布连接；恢复会话后原票仍可完成注册。
    const ticket3 = await fixture.issueTicketOk(device);
    await fixture.bundle.dbContext.query(
      `UPDATE user_sessions SET revoked_at = NOW() WHERE id = $1::uuid`,
      [fixture.desktopSid]
    );
    const sessionAttempt = await sendHello(ticket3.ticket);
    expect(await sessionAttempt.closed).toMatchObject({ code: 4001 });
    expect(sessionAttempt.frames).toContainEqual({
      type: 'worker.error',
      payload: expect.objectContaining({
        code: WORKER_DEVICE_ERROR_CODES.WORKER_DEVICE_SESSION_INVALID,
      }),
    });
    expect(sessionAttempt.frames.some((frame) => frame.type === 'worker.registered')).toBe(false);
    await fixture.bundle.dbContext.query(
      `UPDATE user_sessions SET revoked_at = NULL WHERE id = $1::uuid`,
      [fixture.desktopSid]
    );
    const { registered: thirdRegistered } = await fixture.connectDevice(device, ticket3.ticket);
    expect(thirdRegistered.workerNodeId).toBe(firstRegistered.workerNodeId);
    expect(await tableCount(fixture.bundle.dbContext, 'worker_nodes')).toBe(1);
    evidence('ticket-recheck', {
      unauthStatus: unauth.statusCode,
      familyStatus: family.statusCode,
      webStatus: web.statusCode,
      wrongCredentialCode: wrongCredential.json().error.code,
      wrongRevisionCode: wrongRevision.json().error.code,
      preHelloPermissionRejected: true,
      preHelloRevisionRejected: true,
      preHelloSessionRejected: true,
      ticketsReusableAfterFailure: true,
      nodeRows: 1,
    });
  });

  it('S2 连接序列与旧 close 隔离：新票替换旧连接，旧票/迟到旧 close 不得驱逐或清掉当前连接，邻机不受影响', async () => {
    const fixture = await makeFixture({ databaseUrl: await mode.createDatabaseUrl() });
    const deviceA = await fixture.pairDevice('书房');
    const deviceB = await fixture.pairDevice('客厅');
    const ticketA1 = await fixture.issueTicketOk(deviceA);
    const { socket: a1Sock, registered: a1 } = await fixture.connectDevice(deviceA, ticketA1.ticket);
    const ticketA2 = await fixture.issueTicketOk(deviceA);
    const { socket: a2Sock, registered: a2 } = await fixture.connectDevice(deviceA, ticketA2.ticket);
    expect(a2.workerNodeId).toBe(a1.workerNodeId);
    expect(a2.connectionId).toBe(ticketA2.connectionId);
    expect(await a1Sock.closed).toMatchObject({ code: 4009 });
    await vi.waitFor(async () => {
      expect(
        WorkerDeviceStatusSchema.parse((await fixture.getDevice(deviceA.installId)).json().data)
      ).toMatchObject({
        online: true,
        connectionId: ticketA2.connectionId,
        workerNodeId: a1.workerNodeId,
      });
    });

    // 旧票（已被更新的授权序列取代）迟到连接必须拒绝且不能驱逐当前新连接。
    const staleTicketA3 = await fixture.issueTicketOk(deviceA);
    const ticketA4 = await fixture.issueTicketOk(deviceA);
    const staleSocket = await fixture.openSocket({
      [WORKER_DEVICE_TICKET_HEADER]: staleTicketA3.ticket,
    });
    staleSocket.sendJson({
      type: 'worker.hello',
      payload: {
        installId: deviceA.installId,
        nodeKey: 'desktop-a-stale',
        hostname: deviceA.hostname,
        platform: 'win32',
        authorizationSync: 3,
      },
    });
    const staleClose = await staleSocket.closed;
    expect(staleClose.code).toBe(4001);
    expect(staleSocket.frames.some((frame) => frame.type === 'worker.registered')).toBe(false);
    expect(a2Sock.ws.readyState).toBe(WebSocket.OPEN);
    expect(
      WorkerDeviceStatusSchema.parse((await fixture.getDevice(deviceA.installId)).json().data)
    ).toMatchObject({ online: true, connectionId: ticketA2.connectionId });

    // 新票（最新授权序列）可替换当前连接。
    const { socket: a4Sock, registered: a4 } = await fixture.connectDevice(
      deviceA,
      ticketA4.ticket
    );
    expect(a4).toMatchObject({
      installId: deviceA.installId,
      workerNodeId: a1.workerNodeId,
      connectionId: ticketA4.connectionId,
    });
    expect(await a2Sock.closed).toMatchObject({ code: 4009 });
    await vi.waitFor(async () => {
      expect(
        WorkerDeviceStatusSchema.parse((await fixture.getDevice(deviceA.installId)).json().data)
      ).toMatchObject({ online: true, connectionId: ticketA4.connectionId });
    });

    // 邻机 B 上线；关闭 A 当前连接，只让 A 下线，B 保持在线；A 再上线也不影响 B。
    const ticketB = await fixture.issueTicketOk(deviceB);
    const { socket: bSock, registered: bReg } = await fixture.connectDevice(deviceB, ticketB.ticket);
    a4Sock.ws.close(1000, 'intentional close');
    await a4Sock.closed;
    await vi.waitFor(async () => {
      expect(
        WorkerDeviceStatusSchema.parse((await fixture.getDevice(deviceA.installId)).json().data)
      ).toMatchObject({ online: false, connectionId: null, workerNodeId: a1.workerNodeId });
    });
    await sleep(40);
    expect(bSock.ws.readyState).toBe(WebSocket.OPEN);
    expect(
      WorkerDeviceStatusSchema.parse((await fixture.getDevice(deviceB.installId)).json().data)
    ).toMatchObject({
      online: true,
      connectionId: ticketB.connectionId,
      workerNodeId: bReg.workerNodeId,
    });

    const ticketA5 = await fixture.issueTicketOk(deviceA);
    const { socket: a5Sock, registered: a5 } = await fixture.connectDevice(deviceA, ticketA5.ticket);
    expect(a5.workerNodeId).toBe(a1.workerNodeId);
    expect(a5Sock.ws.readyState).toBe(WebSocket.OPEN);
    expect(
      WorkerDeviceStatusSchema.parse((await fixture.getDevice(deviceB.installId)).json().data)
    ).toMatchObject({ online: true, connectionId: ticketB.connectionId });
    evidence('connection-sequence', {
      staleTicketRejected: true,
      replacedCloseCode: 4009,
      neighborOnlineAfterClose: true,
      deviceAConnectionId: ticketA5.connectionId,
      deviceBConnectionId: ticketB.connectionId,
    });
  });

  it('S2 安装号碰撞：CLI 不得占用设备保留号，设备不得认领 CLI 已占节点或匿名历史节点，且不替换既有 CLI 连接', async () => {
    const fixture = await makeFixture({ databaseUrl: await mode.createDatabaseUrl() });
    const cliInstallId = randomUUID();
    await fixture.connectCli(cliInstallId, { nodeKey: 'existing-cli' });
    const cliIdentity = fixture.bundle.workerHub.captureCodeDispatchConnection()!.identity;
    const nodeCountBefore = await tableCount(fixture.bundle.dbContext, 'worker_nodes');

    const deviceA = await fixture.pairDevice();
    // 旧 CLI 用设备保留号连接：在登记前拒绝，且不替换既有 CLI 连接、不新增节点。
    const cliConflict = await fixture.openSocket({ 'x-worker-token': fixture.bundle.config.workerToken! });
    cliConflict.sendJson({
      type: 'worker.hello',
      payload: {
        installId: deviceA.installId,
        nodeKey: 'reserved-cli',
        hostname: 'reserved-pc',
        platform: 'win32',
        agents: {},
        authorizationSync: 3,
        dispatchProtocol: 1,
        receiptStoreId: randomUUID(),
      },
    });
    const cliConflictClose = await cliConflict.closed;
    expect(cliConflictClose.code).toBe(4001);
    expect(cliConflict.frames).toContainEqual({
      type: 'worker.error',
      payload: expect.objectContaining({ code: WORKER_DEVICE_ERROR_CODES.WORKER_DEVICE_INSTALL_RESERVED }),
    });
    expect(fixture.bundle.workerHub.captureCodeDispatchConnection()?.identity).toBe(cliIdentity);
    expect(fixture.bundle.workerHub.isOnline()).toBe(true);
    expect(await tableCount(fixture.bundle.dbContext, 'worker_nodes')).toBe(nodeCountBefore);

    // CLI 已占同号节点（历史数据）：设备 hello 不得认领或覆盖该节点；票不消费，移除冲突后同票可用。
    const deviceB = await fixture.pairDevice();
    const [occupiedNode] = await fixture.bundle.dbContext.query<{ id: string }>(
      `INSERT INTO worker_nodes (node_key, install_id, hostname, platform, online, agents_status, last_seen_at, updated_at)
       VALUES ('occupied-cli', $1, 'occupied-host', 'win32', FALSE, '{}'::jsonb, NOW(), NOW()) RETURNING id::text AS id`,
      [deviceB.installId]
    );
    const occupiedBefore = (
      await fixture.bundle.dbContext.query(
        `SELECT id::text, node_key, install_id, hostname, platform, online FROM worker_nodes WHERE id=$1::uuid`,
        [occupiedNode!.id]
      )
    )[0];
    const ticketB1 = await fixture.issueTicketOk(deviceB);
    const occupiedAttempt = await fixture.openSocket({
      [WORKER_DEVICE_TICKET_HEADER]: ticketB1.ticket,
    });
    occupiedAttempt.sendJson({
      type: 'worker.hello',
      payload: {
        installId: deviceB.installId,
        nodeKey: 'desktop-b',
        hostname: deviceB.hostname,
        platform: 'win32',
        authorizationSync: 3,
      },
    });
    expect(await occupiedAttempt.closed).toMatchObject({ code: 4001 });
    expect(
      await fixture.bundle.dbContext.query(
        `SELECT id::text, node_key, install_id, hostname, platform, online FROM worker_nodes WHERE id=$1::uuid`,
        [occupiedNode!.id]
      )
    ).toEqual([occupiedBefore]);
    expect(
      WorkerDeviceStatusSchema.parse((await fixture.getDevice(deviceB.installId)).json().data)
    ).toMatchObject({ online: false, workerNodeId: null, phase: 'active' });

    // 删除模拟冲突节点后，同一张未消费票可直接完成首次绑定。
    await fixture.bundle.dbContext.query(`DELETE FROM worker_nodes WHERE id=$1::uuid`, [
      occupiedNode!.id,
    ]);
    const { registered: bRegistered } = await fixture.connectDevice(
      deviceB,
      ticketB1.ticket,
      { nodeKey: 'desktop-b' }
    );
    expect(bRegistered.workerNodeId).not.toBe(occupiedNode!.id);

    // 匿名历史节点同节点标签：设备首次 hello 不得认领；同票改用新标签可成功建自己的新节点。
    const deviceC = await fixture.pairDevice();
    const [anonymousNode] = await fixture.bundle.dbContext.query<{ id: string }>(
      `INSERT INTO worker_nodes (node_key, install_id, hostname, platform, online, agents_status, last_seen_at, updated_at)
       VALUES ('dup-label', NULL, 'legacy-anon', 'win32', FALSE, '{}'::jsonb, NOW(), NOW()) RETURNING id::text AS id`
    );
    const ticketC = await fixture.issueTicketOk(deviceC);
    const anonAttempt = await fixture.openSocket({ [WORKER_DEVICE_TICKET_HEADER]: ticketC.ticket });
    anonAttempt.sendJson({
      type: 'worker.hello',
      payload: {
        installId: deviceC.installId,
        nodeKey: 'dup-label',
        hostname: deviceC.hostname,
        platform: 'win32',
        authorizationSync: 3,
      },
    });
    expect(await anonAttempt.closed).toMatchObject({ code: 4001 });
    expect(
      await fixture.bundle.dbContext.query(
        `SELECT install_id, hostname FROM worker_nodes WHERE id=$1::uuid`,
        [anonymousNode!.id]
      )
    ).toEqual([{ install_id: null, hostname: 'legacy-anon' }]);
    const { registered: cRegistered } = await fixture.connectDevice(deviceC, ticketC.ticket, {
      nodeKey: 'device-c-fresh',
    });
    expect(cRegistered.installId).toBe(deviceC.installId);
    expect(cRegistered.workerNodeId).not.toBe(anonymousNode!.id);
    const anonAfter = await fixture.bundle.dbContext.query(
      `SELECT install_id, hostname FROM worker_nodes WHERE id=$1::uuid`,
      [anonymousNode!.id]
    );
    expect(anonAfter).toEqual([{ install_id: null, hostname: 'legacy-anon' }]);

    // 设备已绑定节点后，旧 CLI 连接同号仍被拒绝且设备保持在线。
    const cliAfterBind = await fixture.openSocket({ 'x-worker-token': fixture.bundle.config.workerToken! });
    cliAfterBind.sendJson({
      type: 'worker.hello',
      payload: {
        installId: deviceB.installId,
        nodeKey: 'reserved-cli-2',
        hostname: 'reserved-pc',
        platform: 'win32',
        agents: {},
        authorizationSync: 3,
      },
    });
    expect(await cliAfterBind.closed).toMatchObject({ code: 4001 });
    expect(
      WorkerDeviceStatusSchema.parse((await fixture.getDevice(deviceB.installId)).json().data)
    ).toMatchObject({ online: true, workerNodeId: bRegistered.workerNodeId });
    // 既有 CLI 连接在整轮碰撞后仍可用。
    expect(fixture.bundle.workerHub.captureCodeDispatchConnection()?.identity).toBe(cliIdentity);
    expect(fixture.bundle.workerHub.isOnline()).toBe(true);
    evidence('install-collisions', {
      cliReservedRejected: true,
      occupiedNodeNotClaimed: true,
      anonymousNodeNotClaimed: true,
      existingCliUnchanged: true,
    });
  });

  it('S2 DR-04：首次取票未 hello、节点删除脱节、同 UUID 导回与恢复删行后旧票均不能启动', async () => {
    const fixture = await makeFixture({ databaseUrl: await mode.createDatabaseUrl() });
    const deviceA = await fixture.pairDevice();
    const ticketA1 = await fixture.issueTicketOk(deviceA);
    expect(
      WorkerDeviceStatusSchema.parse((await fixture.getDevice(deviceA.installId)).json().data)
    ).toMatchObject({ phase: 'active', workerNodeId: null, online: false, lastSeenAt: null });
    const ticketA2 = await fixture.issueTicketOk(deviceA);
    const staleA1 = await fixture.openSocket({ [WORKER_DEVICE_TICKET_HEADER]: ticketA1.ticket });
    staleA1.sendJson({
      type: 'worker.hello',
      payload: {
        installId: deviceA.installId,
        nodeKey: 'desktop-a',
        hostname: deviceA.hostname,
        platform: 'win32',
        authorizationSync: 3,
      },
    });
    expect(await staleA1.closed).toMatchObject({ code: 4001 });
    const { socket: socketA, registered: regA } = await fixture.connectDevice(
      deviceA,
      ticketA2.ticket
    );
    const nodeAId = regA.workerNodeId;
    const ticketA3 = await fixture.issueTicketOk(deviceA);

    // 删除节点：触发器清摘要、增版、写 revoked 墓碑并保留 bound_at。
    await fixture.bundle.dbContext.query(`DELETE FROM worker_nodes WHERE id=$1::uuid`, [nodeAId]);
    const detached = await fixture.bundle.dbContext.query<{
      node_id: string | null;
      bound_at: Date | string | null;
      phase: string;
      revision: number;
      hash_hex: string | null;
    }>(
      `SELECT node_id::text AS node_id, bound_at, phase, revision, encode(credential_hash,'hex') AS hash_hex
         FROM worker_device_bindings WHERE install_id=$1::uuid`,
      [deviceA.installId]
    );
    expect(detached[0]).toMatchObject({
      node_id: null,
      phase: 'revoked',
      revision: 2,
      hash_hex: null,
    });
    expect(detached[0]!.bound_at).not.toBeNull();
    expect(
      WorkerDeviceStatusSchema.parse((await fixture.getDevice(deviceA.installId)).json().data)
    ).toMatchObject({
      installId: deviceA.installId,
      workerNodeId: null,
      phase: 'revoked',
      revision: 2,
      online: false,
      connectionId: null,
      lastSeenAt: null,
    });
    // 已绑定的旧连接因节点/版本变化立即不再算在线。
    await vi.waitFor(async () => {
      expect(
        WorkerDeviceStatusSchema.parse((await fixture.getDevice(deviceA.installId)).json().data)
      ).toMatchObject({ online: false, connectionId: null });
    });

    // 同 UUID 节点导回：旧票与旧绑定不能恢复引用或重建绑定。
    await fixture.bundle.dbContext.query(
      `INSERT INTO worker_nodes (id, node_key, install_id, hostname, platform, online, agents_status, last_seen_at, updated_at)
       VALUES ($1::uuid, 'reimported-a', $2, 'reimported-host', 'win32', FALSE, '{}'::jsonb, NOW(), NOW())`,
      [nodeAId, deviceA.installId]
    );
    const oldTicketAttempt = await fixture.openSocket({
      [WORKER_DEVICE_TICKET_HEADER]: ticketA3.ticket,
    });
    oldTicketAttempt.sendJson({
      type: 'worker.hello',
      payload: {
        installId: deviceA.installId,
        nodeKey: 'desktop-a',
        hostname: deviceA.hostname,
        platform: 'win32',
        authorizationSync: 3,
      },
    });
    expect(await oldTicketAttempt.closed).toMatchObject({ code: 4001 });
    expect(
      WorkerDeviceStatusSchema.parse((await fixture.getDevice(deviceA.installId)).json().data)
    ).toMatchObject({ workerNodeId: null, phase: 'revoked', revision: 2 });
    const bindingAfterReimport = await fixture.bundle.dbContext.query(
      `SELECT node_id, phase FROM worker_device_bindings WHERE install_id=$1::uuid`,
      [deviceA.installId]
    );
    expect(bindingAfterReimport).toEqual([{ node_id: null, phase: 'revoked' }]);
    const ticketAfterRevoke = await fixture.issueTicket(deviceA, { expectedRevision: 2 });
    expect(ticketAfterRevoke.statusCode).toBe(403);
    expect(ticketAfterRevoke.json().error.code).toBe(WORKER_DEVICE_ERROR_CODES.WORKER_DEVICE_REVOKED);
    // 断开旧 socket，以免影响后续删行场景。
    socketA.ws.close(1000, 'detached');
    await socketA.closed;

    // 数据恢复删除绑定行后，内存里残留的旧票同样不能启动新连接或创建节点。
    const deviceB = await fixture.pairDevice();
    const ticketB = await fixture.issueTicketOk(deviceB);
    await fixture.bundle.dbContext.query(
      `DELETE FROM worker_device_bindings WHERE install_id=$1::uuid`,
      [deviceB.installId]
    );
    const nodesBeforeB = await tableCount(fixture.bundle.dbContext, 'worker_nodes');
    const missingBindingAttempt = await fixture.openSocket({
      [WORKER_DEVICE_TICKET_HEADER]: ticketB.ticket,
    });
    missingBindingAttempt.sendJson({
      type: 'worker.hello',
      payload: {
        installId: deviceB.installId,
        nodeKey: 'desktop-b',
        hostname: deviceB.hostname,
        platform: 'win32',
        authorizationSync: 3,
      },
    });
    expect(await missingBindingAttempt.closed).toMatchObject({ code: 4001 });
    expect(await tableCount(fixture.bundle.dbContext, 'worker_nodes')).toBe(nodesBeforeB);
    expect((await fixture.getDevice(deviceB.installId)).statusCode).toBe(404);

    // 恢复删除主人（级联绑定与会话）：已签发但未连接的票立刻失效，不产生节点。
    const deviceC = await fixture.pairDevice();
    const ticketC = await fixture.issueTicketOk(deviceC);
    // 夹具建过家庭邀请，其 created_by 外键未级联，先清理再验证用户删除级联。
    await fixture.bundle.dbContext.query(
      `DELETE FROM family_invites WHERE created_by = $1::uuid`,
      [fixture.ownerId]
    );
    await fixture.bundle.dbContext.query(`DELETE FROM users WHERE id=$1::uuid`, [
      fixture.ownerId,
    ]);
    const nodesBeforeC = await tableCount(fixture.bundle.dbContext, 'worker_nodes');
    const deletedOwnerAttempt = await fixture.openSocket({
      [WORKER_DEVICE_TICKET_HEADER]: ticketC.ticket,
    });
    deletedOwnerAttempt.sendJson({
      type: 'worker.hello',
      payload: {
        installId: deviceC.installId,
        nodeKey: 'desktop-c',
        hostname: deviceC.hostname,
        platform: 'win32',
        authorizationSync: 3,
      },
    });
    expect(await deletedOwnerAttempt.closed).toMatchObject({ code: 4001 });
    expect(await tableCount(fixture.bundle.dbContext, 'worker_nodes')).toBe(nodesBeforeC);
    evidence('dr04-detach-reimport-recovery', {
      detachedRevision: detached[0]!.revision,
      oldTicketRejectedAfterReimport: true,
      revokeTicketStatus: ticketAfterRevoke.statusCode,
      deletedBindingRejected: true,
      deletedOwnerRejected: true,
    });
  });

  it('S2 按安装状态查询与权限隔离：缺节点为空、家人/未登录拒绝、他人设备隐藏，环境旧全局状态不被设备代报', async () => {
    const fixture = await makeFixture({ databaseUrl: await mode.createDatabaseUrl() });
    const deviceA = await fixture.pairDevice();
    const deviceB = await fixture.pairDevice();
    const ticketA = await fixture.issueTicketOk(deviceA);
    const { registered: regA } = await fixture.connectDevice(deviceA, ticketA.ticket, {
      nodeKey: 'desktop-a',
    });

    const ownA = await fixture.codeStatus(deviceA.installId);
    expect(ownA.statusCode).toBe(200);
    expect(ownA.json().data).toMatchObject({ online: true, nodeId: regA.workerNodeId });
    const offlineB = await fixture.codeStatus(deviceB.installId);
    expect(offlineB.statusCode).toBe(200);
    expect(offlineB.json().data).toMatchObject({
      online: false,
      nodeId: null,
      nodeKey: 'primary-pc',
      hostname: '未连接主力电脑',
      platform: 'unknown',
      lastSeenAt: null,
      projects: [],
    });
    expect(Object.values(offlineB.json().data.agents as Record<string, { ready: boolean }>).some((a) => a.ready)).toBe(false);

    const unknown = await fixture.codeStatus(randomUUID());
    expect(unknown.statusCode).toBe(200);
    expect(unknown.json().data).toMatchObject({ online: false, nodeId: null, projects: [] });

    expect((await fixture.codeStatus('not-a-uuid')).statusCode).toBe(400);
    expect((await fixture.codeStatus(deviceA.installId, fixture.familyToken)).statusCode).toBe(403);
    expect(
      (
        await fixture.request(
          'GET',
          `/api/v1/code/status?installId=${encodeURIComponent(deviceA.installId)}`
        )
      ).statusCode
    ).toBe(401);

    // 他人设备记录：状态查询按 404 隐藏，列表不出现，不泄露主机名。
    const familyKey = createInstallKey();
    const familyInstallId = randomUUID();
    await fixture.bundle.dbContext.query(
      `INSERT INTO worker_device_bindings
         (install_id, owner_id, node_id, bound_at, installation_public_key, hostname, revision, phase, credential_hash, attempt_id)
       VALUES ($1::uuid, $2::uuid, NULL, NULL, decode($3,'hex'), '家人的电脑', 1, 'pending', decode($4,'hex'), $5::uuid)`,
      [familyInstallId, fixture.familyId, familyKey.raw.toString('hex'), randomBytes(32).toString('hex'), randomUUID()]
    );
    const hidden = await fixture.codeStatus(familyInstallId);
    expect(hidden.statusCode).toBe(404);
    expect(hidden.body).not.toContain('家人的电脑');
    expect((await fixture.getDevice(familyInstallId)).statusCode).toBe(404);
    const list = await fixture.request('GET', DEVICES_URL, undefined, fixture.ownerToken);
    expect(list.statusCode).toBe(200);
    const listedIds = (list.json().data.items as Array<{ installId: string }>).map((item) => item.installId);
    expect(listedIds).not.toContain(familyInstallId);
    expect(listedIds).toEqual(expect.arrayContaining([deviceA.installId, deviceB.installId]));

    // 主人经桌面/网页会话均可查询；家人/未登录对设备接口同样拒绝。
    expect((await fixture.codeStatus(deviceA.installId, fixture.webToken)).json().data.online).toBe(true);
    expect((await fixture.request('GET', DEVICES_URL, undefined, fixture.familyToken)).statusCode).toBe(403);
    expect((await fixture.request('GET', DEVICES_URL)).statusCode).toBe(401);

    // 全局旧状态只按 CLI 通道判断在线，设备 A 在线也不得代报。
    const legacy = await fixture.codeStatus();
    expect(legacy.json().data.online).toBe(false);
    evidence('status-isolation', {
      ownOnline: ownA.json().data.online,
      offlineOnline: offlineB.json().data.online,
      hiddenOtherOwner: hidden.statusCode,
      legacyOnline: legacy.json().data.online,
    });
  });

  it('S2 独立设备连接不进入既有派发通道：CLI 保持原通道与资格，设备帧与注册均不触发派发或业务写入', async () => {
    const fixture = await makeFixture({ databaseUrl: await mode.createDatabaseUrl() });
    const cliInstallId = randomUUID();
    const cli = await fixture.connectCli(cliInstallId, { nodeKey: 'primary-cli' });
    const cliIdentity = fixture.bundle.workerHub.captureCodeDispatchConnection()!.identity;
    const cliNodeId = cli.nodeId;
    const device = await fixture.pairDevice();
    const ticket = await fixture.issueTicketOk(device);
    const broadcastSpy = vi.spyOn(fixture.bundle.clientHub, 'broadcastToRole');
    broadcastSpy.mockClear();

    const { socket: deviceSocket, registered } = await fixture.connectDevice(
      device,
      ticket.ticket,
      { nodeKey: 'desktop-secondary' }
    );
    expect(fixture.bundle.workerHub.captureCodeDispatchConnection()?.identity).toBe(cliIdentity);
    expect(fixture.bundle.workerHub.isQueueDispatchReady()).toBe(true);
    expect(fixture.bundle.workerHub.getActiveNodeId()).toBe(cliNodeId);
    expect(registered.workerNodeId).not.toBe(cliNodeId);

    // 设备连接不广播旧通道 worker.status，且不向设备下发 CLI 指令帧。
    expect(
      broadcastSpy.mock.calls.filter(([, type]) => type === 'worker.status')
    ).toEqual([]);
    expect(deviceSocket.frames.filter((frame) => frame.type === 'worker.registered')).toHaveLength(1);
    expect(deviceSocket.frames.filter((frame) => frame.type === 'rpc.request')).toEqual([]);

    const sessionsBefore = await tableCount(fixture.bundle.dbContext, 'code_sessions');
    const messagesBefore = await tableCount(fixture.bundle.dbContext, 'code_messages');
    const approvalsBefore = await tableCount(fixture.bundle.dbContext, 'code_approvals');
    broadcastSpy.mockClear();
    deviceSocket.sendJson({
      type: 'code.stream',
      payload: {
        sessionId: randomUUID(),
        eventId: 'device-injected',
        kind: 'text',
        content: '设备连接不得写入业务消息',
      },
    });
    deviceSocket.sendJson({
      type: 'code.approval.requested',
      payload: {
        sessionId: randomUUID(),
        workerReqId: 'device-injected-approval',
        actionType: 'file_write',
        targetPath: 'C:/should-not-write',
      },
    });
    deviceSocket.sendJson({ type: 'worker.heartbeat', payload: { agents: { codex: { ready: true } } } });
    await sleep(120);
    expect(await tableCount(fixture.bundle.dbContext, 'code_sessions')).toBe(sessionsBefore);
    expect(await tableCount(fixture.bundle.dbContext, 'code_messages')).toBe(messagesBefore);
    expect(await tableCount(fixture.bundle.dbContext, 'code_approvals')).toBe(approvalsBefore);
    expect(broadcastSpy.mock.calls.filter(([, type]) => type === 'worker.status')).toEqual([]);
    expect(broadcastSpy.mock.calls.filter(([, type]) => type === 'code.stream')).toEqual([]);
    expect(broadcastSpy.mock.calls.filter(([, type]) => type === 'code.approval.requested')).toEqual([]);
    expect(fixture.bundle.workerHub.captureCodeDispatchConnection()?.identity).toBe(cliIdentity);
    expect(cli.socket.frames.filter((frame) => frame.method === 'code.run_turn')).toEqual([]);

    // 同一时刻可按安装号分别查询 CLI 节点与设备节点，互不代报。
    const cliScoped = await fixture.codeStatus(cliInstallId);
    expect(cliScoped.statusCode).toBe(200);
    expect(cliScoped.json().data).toMatchObject({ online: true, nodeId: cliNodeId });
    const deviceScoped = await fixture.codeStatus(device.installId);
    expect(deviceScoped.statusCode).toBe(200);
    expect(deviceScoped.json().data).toMatchObject({
      online: true,
      nodeId: registered.workerNodeId,
      hostname: device.hostname,
    });
    // 未声明执行许可协议的旧设备连接只允许连接/查询：在线但不可派发、无许可序号。
    expect(
      WorkerDeviceStatusSchema.parse((await fixture.getDevice(device.installId)).json().data)
    ).toMatchObject({ online: true, canDispatch: false, permitSequence: null });
    expect(deviceSocket.frames.some((frame) => frame.type === 'worker.permit_challenge')).toBe(false);
    const globalStatus = await fixture.codeStatus();
    expect(globalStatus.json().data).toMatchObject({ online: true, nodeId: cliNodeId });
    evidence('channel-isolation', {
      cliOnline: true,
      deviceOnline: true,
      deviceNodeIdMatches: deviceScoped.json().data.nodeId === registered.workerNodeId,
      cliIdentityUnchanged: true,
      deviceFramesIgnored: true,
    });
  });

  it('S2 真实 Worker 运行时设备票模式：注册确认后可查询在线，断线后重新取票重连并沿用同一节点', async () => {
    const fixture = await makeFixture({ databaseUrl: await mode.createDatabaseUrl() });
    const device = await fixture.pairDevice('真实运行时');
    const workerHome = path.join(fixture.home, 'worker-home');
    const repoDir = path.join(fixture.home, 'repo');
    await mkdir(repoDir, { recursive: true });
    const provider = vi.fn(async () => {
      const res = await fixture.issueTicket(device);
      expect(res.statusCode).toBe(200);
      return WorkerDeviceTicketRespSchema.parse(res.json().data).ticket;
    });
    const registeredEvents: WorkerDeviceRegistered[] = [];
    const runtime = createWorkerRuntime({
      hubWsUrl: fixture.wsUrl,
      nodeKey: 'desktop-real-worker',
      installId: device.installId,
      nbotHome: workerHome,
      authorizedDirs: [repoDir],
      deviceTicketProvider: provider,
      onDeviceRegistered: (registration) => registeredEvents.push(registration),
      adapterOverrides: idleAdapters() as never,
      runtimes: [mockNativeRuntime()],
      heartbeatIntervalMs: 60_000,
      reconnectBaseDelayMs: 40,
    });
    runtimesToStop.push(runtime);
    await runtime.start();
    await vi.waitFor(() => expect(registeredEvents.length).toBe(1), { timeout: 8000 });
    const first = registeredEvents[0]!;
    expect(first.installId).toBe(device.installId);
    expect(first.revision).toBe(1);
    expect(provider).toHaveBeenCalledTimes(1);
    await vi.waitFor(async () => {
      const status = WorkerDeviceStatusSchema.parse(
        (await fixture.getDevice(device.installId)).json().data
      );
      expect(status).toMatchObject({
        online: true,
        workerNodeId: first.workerNodeId,
        connectionId: first.connectionId,
      });
    });

    runtime.client.simulateUnexpectedDisconnectForTest();
    await vi.waitFor(() => expect(registeredEvents.length).toBe(2), { timeout: 10000 });
    const second = registeredEvents[1]!;
    expect(second.workerNodeId).toBe(first.workerNodeId);
    expect(second.connectionId).not.toBe(first.connectionId);
    expect(provider).toHaveBeenCalledTimes(2);
    await vi.waitFor(async () => {
      const status = WorkerDeviceStatusSchema.parse(
        (await fixture.getDevice(device.installId)).json().data
      );
      expect(status).toMatchObject({
        online: true,
        workerNodeId: first.workerNodeId,
        connectionId: second.connectionId,
      });
    });
    expect(await tableCount(fixture.bundle.dbContext, 'worker_nodes')).toBe(1);
  });
  it('S9 单机撤销与 canDispatch 观察口：A 撤销后 B 仍在线可派，旧凭证拒绝且同撤幂等/过期 409', async () => {
    const fixture = await makeFixture({ databaseUrl: await mode.createDatabaseUrl() });
    const deviceA = await fixture.pairDevice();
    const deviceB = await fixture.pairDevice();
    const ticketA = await fixture.issueTicketOk(deviceA);
    const ticketB = await fixture.issueTicketOk(deviceB);
    const { socket: socketA } = await fixture.connectDevice(deviceA, ticketA.ticket, {
      executionPermit: WORKER_DEVICE_EXECUTION_PERMIT_PROTOCOL,
    });
    const { socket: socketB } = await fixture.connectDevice(deviceB, ticketB.ticket, {
      executionPermit: WORKER_DEVICE_EXECUTION_PERMIT_PROTOCOL,
    });
    // 声明许可协议的设备经真实挑战/请求/确认后取得有效执行许可才可派发。
    await vi.waitFor(async () => {
      const activeA = WorkerDeviceStatusSchema.parse(
        (await fixture.getDevice(deviceA.installId)).json().data
      );
      expect(activeA).toMatchObject({
        phase: 'active',
        online: true,
        canDispatch: true,
      });
      expect(activeA.permitSequence).toBeGreaterThanOrEqual(1);
    });
    await vi.waitFor(async () => {
      expect(
        WorkerDeviceStatusSchema.parse((await fixture.getDevice(deviceB.installId)).json().data)
      ).toMatchObject({
        phase: 'active',
        online: true,
        canDispatch: true,
        permitSequence: expect.any(Number),
      });
    });

    const revoke = await fixture.request(
      'POST',
      `${DEVICES_URL}/${deviceA.installId}/revoke`,
      { expectedRevision: deviceA.revision },
      fixture.ownerToken
    );
    expect(revoke.statusCode).toBe(200);
    expect(WorkerDeviceStatusSchema.parse(revoke.json().data)).toMatchObject({
      phase: 'revoked',
      revision: 2,
      online: false,
      canDispatch: false,
      permitSequence: null,
    });
    await expect(socketA.closed).resolves.toMatchObject({ code: 4001 });
    // B 与派发通道保持在线，未被 A 的撤销波及。
    expect(
      WorkerDeviceStatusSchema.parse((await fixture.getDevice(deviceB.installId)).json().data)
    ).toMatchObject({
      phase: 'active',
      online: true,
      connectionId: ticketB.connectionId,
      canDispatch: true,
    });
    expect(socketB.ws.readyState).toBe(WebSocket.OPEN);
    // 同已撤代幂等；其他过期版本拒绝；家人不能撤销；旧凭证不能重新取票。
    const repeat = await fixture.request(
      'POST',
      `${DEVICES_URL}/${deviceA.installId}/revoke`,
      { expectedRevision: 1 },
      fixture.ownerToken
    );
    expect(repeat.statusCode).toBe(200);
    expect(repeat.json().data).toMatchObject({ phase: 'revoked', revision: 2 });
    const stale = await fixture.request(
      'POST',
      `${DEVICES_URL}/${deviceA.installId}/revoke`,
      { expectedRevision: 0 },
      fixture.ownerToken
    );
    expect(stale.statusCode).toBe(409);
    const family = await fixture.request(
      'POST',
      `${DEVICES_URL}/${deviceA.installId}/revoke`,
      { expectedRevision: 2 },
      fixture.familyToken
    );
    expect(family.statusCode).toBe(403);
    const oldTicket = await fixture.issueTicket(deviceA);
    expect(oldTicket.statusCode).toBe(403);
    expect(oldTicket.json().error.code).toBe(WORKER_DEVICE_ERROR_CODES.WORKER_DEVICE_REVOKED);
  });
});

describe.skipIf(!hasPostgres)('M1/S2 PG16.13 安装号事务锁', () => {
  it('设备 hello 与旧 CLI 注册在同一规范化 installId 锁上串行判定：释放锁后只有设备登记，CLI 被拒且节点唯一', async () => {
    const fixture = await makeFixture({ databaseUrl: await dispatchDatabaseUrl() });
    const device = await fixture.pairDevice();
    const ticket = await fixture.issueTicketOk(device);
    const locker = new pg.Client({ connectionString: fixture.databaseUrl });
    const observer = new pg.Client({ connectionString: fixture.databaseUrl });
    await locker.connect();
    await observer.connect();
    try {
      await locker.query('BEGIN');
      await locker.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        device.installId,
      ]);

      const deviceSocket = await fixture.openSocket({
        [WORKER_DEVICE_TICKET_HEADER]: ticket.ticket,
      });
      deviceSocket.sendJson({
        type: 'worker.hello',
        payload: {
          installId: device.installId,
          nodeKey: 'desktop-lock',
          hostname: device.hostname,
          platform: 'win32',
          authorizationSync: 3,
        },
      });
      const cliSocket = await fixture.openSocket({
        'x-worker-token': fixture.bundle.config.workerToken!,
      });
      cliSocket.sendJson({
        type: 'worker.hello',
        payload: {
          installId: device.installId,
          nodeKey: 'cli-lock',
          hostname: 'cli-lock-pc',
          platform: 'win32',
          agents: {},
          authorizationSync: 3,
        },
      });

      await vi.waitFor(
        async () => {
          const waiters = await observer.query<{ count: string }>(
            `SELECT COUNT(*)::text AS count
               FROM pg_stat_activity
              WHERE datname = current_database()
                AND pid <> pg_backend_pid()
                AND wait_event_type = 'Lock'
                AND query ILIKE '%pg_advisory_xact_lock%'`
          );
          expect(Number(waiters.rows[0]?.count ?? 0)).toBeGreaterThanOrEqual(2);
        },
        { timeout: 5000, interval: 50 }
      );
      expect(deviceSocket.frames.some((frame) => frame.type === 'worker.registered')).toBe(false);
      expect(cliSocket.frames.some((frame) => frame.type === 'worker.registered')).toBe(false);
      expect(
        WorkerDeviceStatusSchema.parse((await fixture.getDevice(device.installId)).json().data)
      ).toMatchObject({ online: false, workerNodeId: null });

      await locker.query('COMMIT');
      const registeredFrame = await vi.waitFor(
        async () => {
          const frame = deviceSocket.frames.find((item) => item.type === 'worker.registered');
          expect(frame).toBeDefined();
          return frame!;
        },
        { timeout: 5000, interval: 30 }
      );
      const registered = WorkerDeviceRegisteredSchema.parse(registeredFrame.payload);
      expect(await cliSocket.closed).toMatchObject({ code: 4001 });
      expect(cliSocket.frames).toContainEqual({
        type: 'worker.error',
        payload: expect.objectContaining({
          code: WORKER_DEVICE_ERROR_CODES.WORKER_DEVICE_INSTALL_RESERVED,
        }),
      });
      const nodes = await fixture.bundle.dbContext.query<{
        id: string;
        install_id: string;
      }>(`SELECT id::text AS id, install_id FROM worker_nodes WHERE install_id=$1`, [
        device.installId,
      ]);
      expect(nodes).toEqual([{ id: registered.workerNodeId, install_id: device.installId }]);
      const binding = await fixture.bundle.dbContext.query<{ node_id: string | null }>(
        `SELECT node_id::text AS node_id FROM worker_device_bindings WHERE install_id=$1::uuid`,
        [device.installId]
      );
      expect(binding).toEqual([{ node_id: registered.workerNodeId }]);
      expect(
        WorkerDeviceStatusSchema.parse((await fixture.getDevice(device.installId)).json().data)
      ).toMatchObject({
        online: true,
        connectionId: ticket.connectionId,
        workerNodeId: registered.workerNodeId,
      });
      evidence('pg-advisory-lock', {
        lockWaitersObserved: 2,
        registeredAfterRelease: true,
        cliRejectedCode: WORKER_DEVICE_ERROR_CODES.WORKER_DEVICE_INSTALL_RESERVED,
        nodeRows: nodes.length,
      });
    } finally {
      await locker.query('ROLLBACK').catch(() => undefined);
      await locker.end().catch(() => undefined);
      await observer.end().catch(() => undefined);
    }
  });

});
