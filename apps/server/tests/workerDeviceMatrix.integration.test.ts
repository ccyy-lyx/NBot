/**
 * M2/S12 用候选包双机联调：双机 + CLI 组合矩阵（apps/server，真实 Fastify Hub、真实 WebSocket、隔离数据库）
 * 覆盖：
 * - G1 全新隔离环境配对上线：真实 Worker 运行时经设备票注册（无 CLI 令牌/共享凭证），指定目录任务在托盘前后连续执行；
 * - G2 同名 A/B 独立在线、A 退出不转 B、A 重上线后定向撤销 A，B 与独立 CLI 连续接活；
 * - G3 旧配对迟到回执、B 家人登录受拒且零 A 凭证/详情泄露、两端零新派发；
 * - DR-06 一期收件箱双机组合回归：A 撤销与 B 实际工作时间窗重叠，核验原卡、水位、来源行、组计数、订阅与通知引用。
 * 驱动：始终实跑 PGlite；设置 NBOT_DISPATCH_TEST_POSTGRES_URL 时同套用例与真实 PostgreSQL 16.13 实跑。
 */
import {
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign as signEd25519,
  type KeyObject,
} from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import WebSocket from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ATTENTION_WATERMARK_SERVICE,
  WORKER_EXECUTION_PERMIT_TTL_MS,
  type AttentionVisitKItem,
  type CodeAttentionListDto,
} from '@nbot/shared';
import {
  createWorkerRuntime,
  type AgentRuntime,
  type AgentTurnContext,
  type CodingAgentAdapter,
  type WorkerRuntime,
  type WorkerTurnEvent,
} from '@nbot/worker';
import {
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
  WorkerPermitChallengeSchema,
  WorkerPermitGrantSchema,
  buildWorkerDeviceSigningMessage,
  decodeWorkerDeviceSigningBytes,
  encodeWorkerDeviceSigningBytes,
  type WorkerDeviceSigningContext,
  type WorkerDeviceStatus,
} from '../../../packages/shared/src/workerDevices.js';
import { createApp, type ServerBundle } from '../src/app.js';
import { ATTENTION_CLIENT_PROTOCOL } from '../src/services/codeAttentionCompatibility.js';
import { verifyAttentionWatermark } from '../src/services/codeAttentionProtocol.js';
import { digestAttentionKItems } from '../src/services/codeAttentionVisits.js';
import { withCodeNodeAuthorization } from '../src/services/codeDispatchState.js';
import { dispatchDatabaseUrl } from './dispatchDatabase.js';

const DEVICES_URL = '/api/v1/code/worker-devices';
const ATTENTION_URL = '/api/v1/code/attention';
const TICKET_RE = /^[A-Za-z0-9_-]{43}$/;
const hasPostgres = Boolean(process.env.NBOT_DISPATCH_TEST_POSTGRES_URL);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 仅在 NBOT_S12_EVIDENCE=1 时打印脱敏观测值（状态码/计数/布尔/顺序），绝不打印票、凭证、签名或正文。 */
function evidence(event: string, detail: Record<string, unknown>): void {
  if (process.env.NBOT_S12_EVIDENCE === '1') {
    console.log(`[S12-EVIDENCE] ${event} ${JSON.stringify(detail)}`);
  }
}

interface InjectResponse {
  statusCode: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
  json(): any;
}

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

interface DesktopSession {
  token: string;
  refreshToken: string;
  sid: string;
}

interface Frame {
  type?: string;
  payload?: Record<string, unknown>;
  reqId?: string;
  method?: string;
  params?: Record<string, unknown>;
  ok?: boolean;
  data?: unknown;
  error?: string;
  [key: string]: unknown;
}

type FramePredicate = (payload: Record<string, unknown>, frame: Frame) => boolean;

interface SocketHandle {
  ws: WebSocket;
  frames: Frame[];
  closed: Promise<{ code: number; reason: string }>;
  receiptStoreId: string;
  dirs: string[];
  behavior: { autoPermit: boolean; autoRpc: boolean };
  send(type: string, payload: Record<string, unknown>): void;
  close(): Promise<{ code: number; reason: string }>;
  waitFrame(type: string, predicate?: FramePredicate, timeoutMs?: number): Promise<Frame>;
}

interface ClientHandle {
  ws: WebSocket;
  frames: Frame[];
  waitFrame(type: string, predicate?: FramePredicate, timeoutMs?: number): Promise<Frame>;
}

interface RunHandle {
  sessionId: string;
  clientMsgId: string;
  runId: string;
  dispatchSeq: string;
  receiptStoreId: string;
  frame: Frame;
}

interface MatrixFixture {
  home: string;
  jwtSecret: string;
  workerToken: string;
  databaseUrl: string;
  username: string;
  password: string;
  desktop: DesktopSession;
  bundle: ServerBundle;
  db: ServerBundle['dbContext'];
  address: string;
  wsUrl: string;
  clientUrl: string;
  ownerId: string;
  ownerToken: string;
  ownerRefresh: string;
  ownerSid: string;
  dataEpoch: string;
  familyId: string | null;
  familyToken: string | null;
  familySid: string | null;
  request(
    method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
    url: string,
    payload?: unknown,
    token?: string
  ): Promise<InjectResponse>;
  pairDevice(hostname?: string, token?: string): Promise<PairedDevice>;
  issueTicketRaw(
    device: PairedDevice,
    overrides?: { token?: string; expectedRevision?: number; credential?: string }
  ): Promise<InjectResponse>;
  issueTicketOk(
    device: PairedDevice,
    token?: string
  ): Promise<{ ticket: string; expiresAt: string; connectionId: string }>;
  getDevice(installId: string, token?: string): Promise<InjectResponse>;
  getStatus(installId: string, token?: string): Promise<WorkerDeviceStatus>;
  openSocket(
    headers?: Record<string, string>,
    behavior?: Partial<{ autoPermit: boolean; autoRpc: boolean }>
  ): Promise<SocketHandle>;
  connectDevice(
    device: PairedDevice,
    ticket: string,
    options?: {
      receiptStoreId?: string;
      nodeKey?: string;
      hostname?: string;
      permit?: boolean;
      expectCanDispatch?: boolean;
    }
  ): Promise<{ socket: SocketHandle; nodeId: string; registered: Record<string, unknown>; receiptStoreId: string }>;
  connectCli(nodeKey?: string): Promise<{ socket: SocketHandle; nodeId: string; receiptStoreId: string }>;
  createProject(input: {
    device?: PairedDevice;
    absPath?: string;
    name?: string;
    socket?: SocketHandle;
    waitDir?: boolean;
  }): Promise<{ id: string; absPath: string; workerNodeId: string }>;
  createSession(
    projectId: string,
    options?: { title?: string; permissionMode?: string; runtimeKind?: string }
  ): Promise<string>;
  sendMessage(sessionId: string, content: string, clientMsgId: string, token?: string): Promise<InjectResponse>;
  sendQueue(sessionId: string, content: string, clientMsgId: string, token?: string): Promise<InjectResponse>;
  connectClient(token: string, attentionProtocol?: boolean): Promise<ClientHandle>;
  getAttention(query?: string, token?: string): Promise<any>;
  capability(): Promise<any>;
  cleanup(): Promise<void>;
}

function createDeviceKey(): DeviceKey {
  const pair = generateKeyPairSync('ed25519');
  const spki = pair.publicKey.export({ format: 'der', type: 'spki' }) as Buffer;
  const raw = Buffer.from(spki.subarray(spki.length - 32));
  return { privateKey: pair.privateKey, base64url: raw.toString('base64url') };
}

function signSigningBytes(key: DeviceKey, signingBytes: string): string {
  return signEd25519(null, Buffer.from(signingBytes, 'base64url'), key.privateKey).toString('base64url');
}

function parseSigningContext(grant: { signingBytes: string }): WorkerDeviceSigningContext {
  const text = decodeWorkerDeviceSigningBytes(grant.signingBytes);
  const parsed = WorkerDeviceSigningContextSchema.parse(JSON.parse(text));
  expect(buildWorkerDeviceSigningMessage(parsed)).toBe(text);
  expect(encodeWorkerDeviceSigningBytes(parsed)).toBe(grant.signingBytes);
  return parsed;
}

function idleAdapters(): Record<string, CodingAgentAdapter> {
  const overrides: Record<string, CodingAgentAdapter> = {};
  for (const id of ['codex', 'claude', 'cursor', 'workbuddy', 'agy', 'dsh', 'opencode']) {
    overrides[id] = {
      id: id as CodingAgentAdapter['id'],
      displayName: id,
      preferredTransport: 'acp',
      async detect() {
        return { id: id as CodingAgentAdapter['id'], name: id, ready: false, reason: '测试占位', transport: 'acp' as const };
      },
      async *runTurn() {
        yield { kind: 'done', content: 'noop' } as WorkerTurnEvent;
      },
    };
  }
  return overrides;
}

function mockNativeRuntime(): AgentRuntime {
  return {
    id: 'codex',
    runtimeKind: 'codex-app-server',
    implementation: 'mock-s12-native',
    async detect() {
      return { ready: false, reason: '测试占位' };
    },
    async openSession() {
      throw new Error('S12 设备连接不应触发原生会话');
    },
    async resumeSession() {
      throw new Error('S12 设备连接不应触发原生会话');
    },
    async listCapabilities() {
      throw new Error('S12 设备连接不应触发行能力列表');
    },
  };
}

/** 模拟桌面壳私有管道：自动完成执行许可请求/武装与 Job 登记，用于 G1 真实 Worker 运行时。 */
class FakeShell {
  readonly input = new PassThrough();
  readonly output = new PassThrough();
  readonly lines: Array<Record<string, unknown>> = [];
  private buffer = '';

  constructor() {
    this.output.on('data', (chunk: Buffer) => {
      this.buffer += chunk.toString('utf8');
      for (;;) {
        const index = this.buffer.indexOf('\n');
        if (index < 0) break;
        const line = this.buffer.slice(0, index).trim();
        this.buffer = this.buffer.slice(index + 1);
        if (!line) continue;
        let msg: Record<string, unknown>;
        try {
          const parsed = JSON.parse(line) as unknown;
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
          msg = parsed as Record<string, unknown>;
        } catch {
          continue;
        }
        this.lines.push(msg);
        this.handleUpstream(msg);
      }
    });
  }

  send(msg: Record<string, unknown>): void {
    this.input.write(`${JSON.stringify(msg)}\n`);
  }

  count(type: string): number {
    return this.lines.filter((msg) => msg.type === type).length;
  }

  private handleUpstream(msg: Record<string, unknown>): void {
    if (msg.type === 'job.accepted') {
      this.send({ type: 'job.ack', runId: msg.runId, ok: true });
      return;
    }
    if (msg.type === 'permit.challenge') {
      this.send({
        type: 'permit.request',
        connectionId: msg.connectionId,
        sequence: msg.sequence,
        challengeId: msg.challengeId,
      });
    } else if (msg.type === 'permit.granted') {
      this.send({
        type: 'permit.arm',
        connectionId: msg.connectionId,
        sequence: msg.sequence,
        challengeId: msg.challengeId,
        remainingMs: 15_000,
      });
    }
  }
}

const fixtureCleanups: MatrixFixture[] = [];
const runtimeCleanups: WorkerRuntime[] = [];

afterEach(async () => {
  while (runtimeCleanups.length) {
    await runtimeCleanups.pop()?.stop().catch(() => undefined);
  }
  while (fixtureCleanups.length) {
    await fixtureCleanups.pop()?.cleanup();
  }
});

async function createMatrixFixture(options: { desktop?: boolean; family?: boolean; clock?: () => number } = {}): Promise<MatrixFixture> {
  const home = await mkdtemp(path.join(tmpdir(), 'nbot-s12-matrix-'));
  vi.stubEnv('NBOT_HOME', home);
  const jwtSecret = randomBytes(32).toString('hex');
  const workerToken = randomBytes(16).toString('hex');
  const databaseUrl = await dispatchDatabaseUrl();
  const previousReconcile = process.env.NBOT_ATTENTION_RECONCILE_INTERVAL_MS;
  process.env.NBOT_ATTENTION_RECONCILE_INTERVAL_MS = '3600000';
  let bundle: ServerBundle;
  try {
    bundle = await createApp({
      databaseUrl,
      jwtSecret,
      workerToken,
      masterKey: randomBytes(16).toString('hex'),
      logger: false,
      enableBackupScheduler: false,
      workerGraceMs: 120,
      ...(options.clock ? { workerDeviceClock: options.clock } : {}),
    });
  } finally {
    if (previousReconcile === undefined) delete process.env.NBOT_ATTENTION_RECONCILE_INTERVAL_MS;
    else process.env.NBOT_ATTENTION_RECONCILE_INTERVAL_MS = previousReconcile;
  }
  const db = bundle.dbContext;
  const sockets: WebSocket[] = [];

  let ownerToken = '';
  let ownerId = '';
  let ownerSid = '';
  let dataEpoch = '';
  const username = `s12_owner_${randomUUID().slice(0, 8)}`;
  const password = `Test-S12-${randomUUID()}`;
  const request: MatrixFixture['request'] = async (method, url, payload, token = ownerToken) => {
    const res = await bundle.app.inject({
      method,
      url,
      ...(payload === undefined ? {} : { payload: payload as object }),
      headers: token ? { authorization: `Bearer ${token}` } : undefined,
    });
    return res as unknown as InjectResponse;
  };

  const setup = await request('POST', '/api/v1/auth/setup-owner', {
    username,
    displayName: '主人',
    password,
    deviceType: 'web',
  });
  expect(setup.statusCode, setup.body).toBe(201);
  ownerToken = setup.json().data.accessToken as string;
  const ownerRefresh = setup.json().data.refreshToken as string;
  ownerId = setup.json().data.user.id as string;
  const ownerMe = await request('GET', '/api/v1/auth/me', undefined, ownerToken);
  expect(ownerMe.statusCode, ownerMe.body).toBe(200);
  ownerSid = ownerMe.json().data.sid as string;
  dataEpoch = ownerMe.json().data.dataEpoch as string;

  let desktop: DesktopSession = { token: '', refreshToken: '', sid: '' };
  if (options.desktop !== false) {
    const login = await request('POST', '/api/v1/auth/login', {
      username,
      password,
      deviceType: 'desktop',
      deviceLabel: '书房桌面',
    });
    expect(login.statusCode, login.body).toBe(200);
    const token = login.json().data.accessToken as string;
    const refreshToken = login.json().data.refreshToken as string;
    const me = await request('GET', '/api/v1/auth/me', undefined, token);
    expect(me.statusCode, me.body).toBe(200);
    desktop = { token, refreshToken, sid: me.json().data.sid as string };
  }

  let familyId: string | null = null;
  let familyToken: string | null = null;
  let familySid: string | null = null;
  if (options.family) {
    const invite = await request('POST', '/api/v1/family/invites', { maxUses: 5 });
    expect(invite.statusCode, invite.body).toBe(201);
    const join = await request('POST', '/api/v1/auth/join-invite', {
      inviteCode: invite.json().data.code,
      username: `s12_family_${randomUUID().slice(0, 8)}`,
      displayName: '家人',
      password: `Test-Family-${randomUUID()}`,
      deviceType: 'web',
    });
    expect(join.statusCode, join.body).toBe(201);
    familyToken = join.json().data.accessToken as string;
    familyId = join.json().data.user.id as string;
    const familyMe = await request('GET', '/api/v1/auth/me', undefined, familyToken);
    expect(familyMe.statusCode, familyMe.body).toBe(200);
    familySid = familyMe.json().data.sid as string;
  }

  const address = await bundle.app.listen({ host: '127.0.0.1', port: 0 });
  const wsBase = address.replace(/^http/, 'ws');
  const wsUrl = `${wsBase}/ws/worker`;
  const clientUrl = `${wsBase}/ws/client`;

  const pairDevice: MatrixFixture['pairDevice'] = async (hostnameInput, token = desktop.token || ownerToken) => {
    const key = createDeviceKey();
    const hostname = hostnameInput ?? `书房-${randomUUID().slice(0, 8)}`;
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
      token
    );
    expect(challenge.statusCode, challenge.body).toBe(200);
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
        installationProof: { challengeId: grant.challengeId, signature: signSigningBytes(key, grant.signingBytes) },
      },
      token
    );
    expect(issue.statusCode, issue.body).toBe(201);
    const issued = WorkerDeviceIssueRespSchema.parse(issue.json().data);
    return { installId: issued.installId, credential: issued.credential, revision: issued.revision, key, hostname };
  };

  const issueTicketRaw: MatrixFixture['issueTicketRaw'] = (device, overrides = {}) =>
    request(
      'POST',
      `${DEVICES_URL}/${device.installId}/ticket`,
      {
        expectedRevision: overrides.expectedRevision ?? device.revision,
        credential: overrides.credential ?? device.credential,
      },
      overrides.token ?? desktop.token
    );

  const issueTicketOk: MatrixFixture['issueTicketOk'] = async (device, token = desktop.token) => {
    const res = await issueTicketRaw(device, { token });
    expect(res.statusCode, res.body).toBe(200);
    return WorkerDeviceTicketRespSchema.parse(res.json().data);
  };

  const getDevice: MatrixFixture['getDevice'] = (installId, token = ownerToken) =>
    request('GET', `${DEVICES_URL}/${installId}`, undefined, token);

  const getStatus: MatrixFixture['getStatus'] = async (installId, token = ownerToken) => {
    const res = await getDevice(installId, token);
    expect(res.statusCode, res.body).toBe(200);
    return WorkerDeviceStatusSchema.parse(res.json().data);
  };

  const openSocket: MatrixFixture['openSocket'] = async (headers = {}, behaviorInput = {}) => {
    const ws = new WebSocket(wsUrl, { headers });
    sockets.push(ws);
    const frames: Frame[] = [];
    const dirs: string[] = [];
    let resolveClosed!: (value: { code: number; reason: string }) => void;
    const closed = new Promise<{ code: number; reason: string }>((resolve) => {
      resolveClosed = resolve;
    });
    const handle: SocketHandle = {
      ws,
      frames,
      closed,
      receiptStoreId: '',
      dirs,
      behavior: { autoPermit: behaviorInput.autoPermit ?? true, autoRpc: behaviorInput.autoRpc ?? true },
      send(type, payload) {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type, payload }));
      },
      async close() {
        ws.close();
        return closed;
      },
      async waitFrame(type, predicate, timeoutMs = 8000) {
        let found: Frame | undefined;
        await vi.waitFor(
          () => {
            found = frames.find(
              (frame) => frame.type === type && (!predicate || predicate(frame.payload ?? {}, frame))
            );
            expect(found, `等待 ${type} 帧；已收到 ${JSON.stringify(frames.map((frame) => frame.type))}`).toBeDefined();
          },
          { timeout: timeoutMs, interval: 15 }
        );
        return found!;
      },
    };
    ws.on('message', (raw) => {
      let parsed: Frame;
      try {
        parsed = JSON.parse(String(raw)) as Frame;
      } catch {
        return;
      }
      frames.push(parsed);
      if (parsed.type === 'rpc.request' && typeof parsed.reqId === 'string' && parsed.method && handle.behavior.autoRpc) {
        const params = (parsed.params ?? parsed.payload ?? {}) as Record<string, unknown>;
        let data: Record<string, unknown> = {};
        if (parsed.method === 'projects.add_dir' || parsed.method === 'projects.sync_dirs') {
          if (parsed.method === 'projects.sync_dirs' && Array.isArray(params.authorizedDirs)) {
            for (const dir of params.authorizedDirs) {
              if (typeof dir === 'string' && !dirs.includes(dir)) dirs.push(dir);
            }
          }
          if (parsed.method === 'projects.add_dir' && typeof params.absPath === 'string' && !dirs.includes(params.absPath)) {
            dirs.push(params.absPath);
          }
          data = { authorizedDirs: [...dirs], authorizationApplied: true };
        } else if (parsed.method === 'projects.revoke') {
          data = { authorizedDirs: [...dirs] };
        }
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'rpc.response', reqId: parsed.reqId, ok: true, data }));
        }
        return;
      }
      const payload = parsed.payload ?? {};
      if (handle.behavior.autoPermit && parsed.type === WORKER_PERMIT_FRAMES.challenge) {
        const challenge = WorkerPermitChallengeSchema.safeParse(payload);
        if (challenge.success) {
          handle.send(WORKER_PERMIT_FRAMES.request, {
            connectionId: challenge.data.connectionId,
            sequence: challenge.data.sequence,
            challengeId: challenge.data.challengeId,
          });
        }
      } else if (handle.behavior.autoPermit && parsed.type === WORKER_PERMIT_FRAMES.granted) {
        const grant = WorkerPermitGrantSchema.safeParse(payload);
        if (grant.success) {
          handle.send(WORKER_PERMIT_FRAMES.confirm, {
            connectionId: grant.data.connectionId,
            sequence: grant.data.sequence,
            challengeId: grant.data.challengeId,
          });
        }
      }
    });
    ws.on('close', (code, reason) => resolveClosed({ code, reason: reason.toString() }));
    ws.on('error', () => undefined);
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', (error) => reject(error));
    });
    return handle;
  };

  const connectDevice: MatrixFixture['connectDevice'] = async (device, ticket, connectOptions = {}) => {
    const receiptStoreId = connectOptions.receiptStoreId ?? randomUUID();
    const socket = await openSocket({ [WORKER_DEVICE_TICKET_HEADER]: ticket });
    socket.receiptStoreId = receiptStoreId;
    const permit = connectOptions.permit !== false;
    socket.send('worker.hello', {
      installId: device.installId,
      nodeKey: connectOptions.nodeKey ?? `device-${device.installId.slice(0, 8)}`,
      hostname: connectOptions.hostname ?? device.hostname,
      platform: 'win32',
      agents: { codex: { ready: true, version: 'matrix-s12' } },
      authorizedDirs: [],
      authorizationSync: 3,
      dispatchProtocol: 1,
      receiptStoreId,
      contextProtocol: 1,
      ...(permit ? { executionPermit: WORKER_DEVICE_EXECUTION_PERMIT_PROTOCOL } : {}),
    });
    const frame = await socket.waitFrame('worker.registered');
    const registered = WorkerDeviceRegisteredSchema.parse(frame.payload);
    let nodeId = '';
    await vi.waitFor(
      async () => {
        const rows = await db.query<{ node_id: string | null }>(
          'SELECT node_id::text AS node_id FROM worker_device_bindings WHERE install_id = $1::uuid',
          [device.installId]
        );
        expect(rows[0]?.node_id).toBeTruthy();
        nodeId = rows[0]!.node_id!;
        const captured = permit
          ? bundle.workerHub.captureCodeDispatchConnectionForNode(nodeId)
          : bundle.workerHub.captureCodeControlConnectionForNode(nodeId);
        expect(captured).not.toBeNull();
      },
      { timeout: 8000, interval: 20 }
    );
    if (connectOptions.expectCanDispatch !== false) {
      await vi.waitFor(
        async () => {
          const status = await getStatus(device.installId);
          expect(status).toMatchObject({ phase: 'active', online: true, canDispatch: true });
        },
        { timeout: 8000, interval: 30 }
      );
    }
    return {
      socket,
      nodeId,
      registered: registered as unknown as Record<string, unknown>,
      receiptStoreId,
    };
  };

  const connectCli: MatrixFixture['connectCli'] = async (nodeKey = `cli-${randomUUID().slice(0, 8)}`) => {
    const receiptStoreId = randomUUID();
    const socket = await openSocket({ 'x-worker-token': workerToken }, { autoPermit: false });
    socket.receiptStoreId = receiptStoreId;
    socket.send('worker.hello', {
      installId: randomUUID(),
      nodeKey,
      hostname: 'cli-matrix-pc',
      platform: 'win32',
      agents: { codex: { ready: true } },
      authorizedDirs: [],
      authorizationSync: 3,
      dispatchProtocol: 1,
      receiptStoreId,
      contextProtocol: 1,
    });
    let nodeId = '';
    await vi.waitFor(
      () => {
        const connection = bundle.workerHub.captureCodeDispatchConnection();
        expect(connection).not.toBeNull();
        expect(bundle.workerHub.isQueueDispatchReady()).toBe(true);
        nodeId = connection!.nodeId;
      },
      { timeout: 8000, interval: 20 }
    );
    return { socket, nodeId, receiptStoreId };
  };

  const createProject: MatrixFixture['createProject'] = async (input) => {
    const absPath = input.absPath ?? path.join(home, `project-${randomUUID().slice(0, 8)}`);
    const payload: Record<string, unknown> = {
      name: input.name ?? `矩阵项目-${randomUUID().slice(0, 6)}`,
      absPath,
    };
    if (input.device) payload.installId = input.device.installId;
    const res = await request('POST', '/api/v1/code/projects', payload, ownerToken);
    expect(res.statusCode, res.body).toBe(201);
    if (input.socket && input.waitDir !== false) {
      await vi.waitFor(() => expect(input.socket!.dirs).toContain(absPath), { timeout: 6000, interval: 20 });
    }
    return {
      id: res.json().data.id as string,
      absPath,
      workerNodeId: res.json().data.workerNodeId as string,
    };
  };

  const createSession: MatrixFixture['createSession'] = async (projectId, sessionOptions = {}) => {
    const res = await request(
      'POST',
      '/api/v1/code/sessions',
      {
        projectId,
        agentId: 'codex',
        permissionMode: sessionOptions.permissionMode ?? 'full',
        runtimeKind: sessionOptions.runtimeKind ?? 'acp',
        ...(sessionOptions.title ? { title: sessionOptions.title } : {}),
      },
      ownerToken
    );
    expect(res.statusCode, res.body).toBe(201);
    return res.json().data.id as string;
  };

  const sendMessage: MatrixFixture['sendMessage'] = (sessionId, content, clientMsgId, token = ownerToken) =>
    request('POST', `/api/v1/code/sessions/${sessionId}/messages`, { content, clientMsgId }, token);

  const sendQueue: MatrixFixture['sendQueue'] = (sessionId, content, clientMsgId, token = ownerToken) =>
    request(
      'POST',
      `/api/v1/code/sessions/${sessionId}/send-queue`,
      { content, clientMsgId, workflowSkill: 'auto' },
      token
    );

  const connectClient: MatrixFixture['connectClient'] = async (token, attentionProtocol = false) => {
    const ws = new WebSocket(clientUrl);
    sockets.push(ws);
    const frames: Frame[] = [];
    ws.on('message', (raw) => {
      try {
        frames.push(JSON.parse(String(raw)) as Frame);
      } catch {
        // 忽略非 JSON
      }
    });
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', (error) => reject(error));
    });
    ws.send(JSON.stringify({ type: 'auth', token, ...(attentionProtocol ? { attentionProtocol: ATTENTION_CLIENT_PROTOCOL } : {}) }));
    const client: ClientHandle = {
      ws,
      frames,
      async waitFrame(type, predicate, timeoutMs = 8000) {
        let found: Frame | undefined;
        await vi.waitFor(
          () => {
            found = frames.find(
              (frame) => frame.type === type && (!predicate || predicate(frame.payload ?? {}, frame))
            );
            expect(found, `等待客户端帧 ${type}；已收到 ${JSON.stringify(frames.map((frame) => frame.type))}`).toBeDefined();
          },
          { timeout: timeoutMs, interval: 15 }
        );
        return found!;
      },
    };
    await client.waitFrame('ws.connected', undefined, 5000);
    return client;
  };

  const getAttention: MatrixFixture['getAttention'] = async (query = '', token = ownerToken) => {
    const res = await request('GET', `${ATTENTION_URL}${query}`, undefined, token);
    expect(res.statusCode, res.body).toBe(200);
    return res.json().data;
  };

  const capability: MatrixFixture['capability'] = async () => {
    const res = await request('GET', `${ATTENTION_URL}/visits/capability`, undefined, ownerToken);
    expect(res.statusCode, res.body).toBe(200);
    return res.json().data;
  };

  let cleaned = false;
  return {
    home,
    jwtSecret,
    workerToken,
    databaseUrl,
    username,
    password,
    desktop,
    bundle,
    db,
    address,
    wsUrl,
    clientUrl,
    ownerId,
    ownerToken,
    ownerRefresh,
    ownerSid,
    dataEpoch,
    familyId,
    familyToken,
    familySid,
    request,
    pairDevice,
    issueTicketRaw,
    issueTicketOk,
    getDevice,
    getStatus,
    openSocket,
    connectDevice,
    connectCli,
    createProject,
    createSession,
    sendMessage,
    sendQueue,
    connectClient,
    getAttention,
    capability,
    async cleanup() {
      if (cleaned) return;
      cleaned = true;
      for (const socket of sockets) {
        try {
          socket.terminate();
        } catch {
          // 忽略
        }
      }
      await bundle.close();
      vi.unstubAllEnvs();
      await rm(home, { recursive: true, force: true, maxRetries: 5 });
    },
  };
}

async function makeFixture(options?: { desktop?: boolean; family?: boolean; clock?: () => number }): Promise<MatrixFixture> {
  const fixture = await createMatrixFixture(options);
  fixtureCleanups.push(fixture);
  return fixture;
}

/** 真实分派帧身份：审批/提问帧必须匹配当前活动运行的 clientMsgId/runId/dispatchSeq/收据存储。 */
function runDispatchFrame(run: RunHandle): Record<string, unknown> {
  return {
    sessionId: run.sessionId,
    clientMsgId: run.clientMsgId,
    runId: run.runId,
    dispatchSeq: run.dispatchSeq,
    receiptStoreId: run.receiptStoreId,
  };
}

async function expectFrozenSessionBroadcasts(
  client: ClientHandle,
  f: MatrixFixture,
  input: {
    sessionId: string;
    approvalId: string;
    questionId: string;
    listData: Record<string, any>;
  }
): Promise<{ attentionFrame: Frame; resolvedFrame: Frame; closedFrame: Frame; statusFrame: Frame }> {
  const attentionFrame = await client.waitFrame(
    'code.attention.changed',
    (payload) => String(payload.revision) === String(input.listData.revision),
    8000
  );
  expect(attentionFrame.payload?.dataEpoch).toBe(f.dataEpoch);
  expect(verifyPayloadWatermark(f, attentionFrame.payload ?? {}, input.listData.permissionGeneration)).toBe(true);
  const resolvedFrame = await client.waitFrame(
    'code.approval.resolved',
    (payload) => payload.approvalId === input.approvalId,
    6000
  );
  expect(resolvedFrame.payload).toMatchObject({
    approvalId: input.approvalId,
    codeSessionId: input.sessionId,
    status: 'interrupted_offline',
  });
  const closedFrame = await client.waitFrame(
    'code.question.closed',
    (payload) => payload.questionId === input.questionId,
    6000
  );
  expect(closedFrame.payload).toMatchObject({
    questionId: input.questionId,
    codeSessionId: input.sessionId,
    status: 'closed',
    closedReason: '设备授权已失效，提问失效',
  });
  const statusFrame = await client.waitFrame(
    'code.session.status',
    (payload) => payload.sessionId === input.sessionId,
    6000
  );
  expect(statusFrame.payload).toMatchObject({ sessionId: input.sessionId, status: 'interrupted_offline' });
  expect(
    client.frames.filter((frame) => frame.type === 'code.approval.resolved' && frame.payload?.approvalId === input.approvalId)
  ).toHaveLength(1);
  expect(
    client.frames.filter((frame) => frame.type === 'code.question.closed' && frame.payload?.questionId === input.questionId)
  ).toHaveLength(1);
  expect(
    client.frames.filter((frame) => frame.type === 'code.session.status' && frame.payload?.sessionId === input.sessionId)
  ).toHaveLength(1);
  return { attentionFrame, resolvedFrame, closedFrame, statusFrame };
}

/** 启动会话轮次并等待真实运行记录进入 active；返回原帧与运行身份。 */
async function startRun(
  f: MatrixFixture,
  socket: SocketHandle,
  sessionId: string,
  content: string,
  clientMsgId: string,
  token = f.ownerToken
): Promise<RunHandle> {
  const res = await f.sendMessage(sessionId, content, clientMsgId, token);
  expect(res.statusCode, res.body).toBe(201);
  const frame = await socket.waitFrame('code.run_turn', (payload) => payload.clientMsgId === clientMsgId);
  const payload = frame.payload ?? {};
  const dispatchSeq = String(payload.dispatchSeq ?? '');
  const receiptStoreId = String(payload.receiptStoreId ?? socket.receiptStoreId);
  const leaseToken = typeof payload.leaseToken === 'string' ? payload.leaseToken : undefined;
  const runId = randomUUID();
  socket.send('code.queue_ack', {
    sessionId,
    clientMsgId,
    runId,
    dispatchSeq,
    receiptStoreId,
    ...(leaseToken ? { leaseToken } : {}),
  });
  await vi.waitFor(
    async () => {
      const [session] = await f.db.query<{ active_run_id: string | null }>(
        'SELECT active_run_id FROM code_sessions WHERE id = $1::uuid',
        [sessionId]
      );
      expect(session?.active_run_id).toBe(runId);
      const [run] = await f.db.query<{ status: string }>(
        'SELECT status FROM code_turn_runs WHERE code_session_id = $1::uuid AND run_id = $2',
        [sessionId, runId]
      );
      expect(run?.status).toBe('running');
    },
    { timeout: 6000, interval: 25 }
  );
  return { sessionId, clientMsgId, runId, dispatchSeq, receiptStoreId, frame };
}

async function sendStreamEvent(
  f: MatrixFixture,
  socket: SocketHandle,
  run: RunHandle,
  input: { kind: string; content: string; eventId?: string; waitForEvent?: boolean }
): Promise<string> {
  const eventId = input.eventId ?? randomUUID();
  socket.send('code.stream', {
    sessionId: run.sessionId,
    clientMsgId: run.clientMsgId,
    runId: run.runId,
    dispatchSeq: run.dispatchSeq,
    receiptStoreId: run.receiptStoreId,
    eventId,
    kind: input.kind,
    content: input.content,
  });
  if (input.waitForEvent !== false) {
    await vi.waitFor(
      async () => {
        const rows = await f.db.query<{ seq: string }>(
          'SELECT seq::text AS seq FROM code_session_events WHERE code_session_id = $1::uuid AND event_id = $2',
          [run.sessionId, eventId]
        );
        expect(rows[0]?.seq).toBeTruthy();
      },
      { timeout: 6000, interval: 25 }
    );
  }
  return eventId;
}

/** 完成一轮并等待会话回到 idle，供连续任务与退出/撤销场景使用。 */
async function finishRun(f: MatrixFixture, socket: SocketHandle, run: RunHandle, kind: 'done' | 'error' = 'done'): Promise<string> {
  const eventId = await sendStreamEvent(f, socket, run, {
    kind,
    content: kind === 'done' ? 'S12 合成任务完成' : 'S12 合成失败',
  });
  await vi.waitFor(
    async () => {
      const res = await f.request('GET', `/api/v1/code/sessions/${run.sessionId}/state`, undefined, f.ownerToken);
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().data.session.status).toBe(kind === 'done' ? 'idle' : 'failed');
    },
    { timeout: 8000, interval: 30 }
  );
  return eventId;
}

async function runDirect(
  f: MatrixFixture,
  socket: SocketHandle,
  sessionId: string,
  content: string,
  clientMsgId: string
): Promise<RunHandle> {
  const run = await startRun(f, socket, sessionId, content, clientMsgId);
  await finishRun(f, socket, run, 'done');
  return run;
}

async function waitForAttentionCounts(
  f: MatrixFixture,
  expected: { pendingCount?: number; ignoredPendingCount?: number; unreadCount?: number } = {}
): Promise<{ data: CodeAttentionListDto & Record<string, any>; db: Awaited<ReturnType<typeof dbAttentionCounts>> }> {
  let data: any;
  let counts: Awaited<ReturnType<typeof dbAttentionCounts>> | undefined;
  await vi.waitFor(
    async () => {
      data = await f.getAttention('?limit=100');
      counts = await dbAttentionCounts(f);
      expect(data.counts.pendingCount).toBe(counts.pending);
      expect(data.counts.ignoredPendingCount).toBe(counts.ignoredPending);
      expect(data.counts.unreadCount).toBe(counts.pendingUnread + counts.recentUnread);
      if (expected.pendingCount !== undefined) expect(data.counts.pendingCount).toBe(expected.pendingCount);
      if (expected.ignoredPendingCount !== undefined) expect(data.counts.ignoredPendingCount).toBe(expected.ignoredPendingCount);
      if (expected.unreadCount !== undefined) expect(data.counts.unreadCount).toBe(expected.unreadCount);
    },
    { timeout: 8000, interval: 40 }
  );
  return { data, db: counts! };
}

async function dbAttentionCounts(f: MatrixFixture): Promise<{
  pendingUnread: number;
  pending: number;
  ignoredPending: number;
  recentUnread: number;
}> {
  const [pending] = await f.db.query<{ pending_unread: string; pending: string; ignored_pending: string }>(
    `SELECT COUNT(*) FILTER (WHERE e.ignored_at IS NULL AND e.read_at IS NULL)::text AS pending_unread,
            COUNT(*)::text AS pending,
            COUNT(*) FILTER (WHERE e.ignored_at IS NOT NULL)::text AS ignored_pending
       FROM code_attention_events e
       JOIN code_sessions s ON s.id = e.code_session_id
       LEFT JOIN code_approvals a ON e.kind = 'approval' AND a.id = e.source_id AND a.code_session_id = s.id
       LEFT JOIN code_questions q ON e.kind = 'question' AND q.id = e.source_id AND q.code_session_id = s.id
      WHERE e.owner_user_id = $1::uuid AND e.kind IN ('approval', 'question')
        AND e.settled_at IS NULL
        AND s.archived_at IS NULL
        AND (s.attention_archived_through_at IS NULL OR e.occurred_at > s.attention_archived_through_at)
        AND s.status NOT IN ('aborted', 'interrupted_offline', 'failed')
        AND CASE e.kind
              WHEN 'approval' THEN COALESCE(a.status = 'pending', FALSE)
              ELSE COALESCE(q.status = 'pending', FALSE)
            END`,
    [f.ownerId]
  );
  const [recent] = await f.db.query<{ recent_unread: string }>(
    `SELECT COUNT(*)::text AS recent_unread
       FROM code_attention_events e
       JOIN code_sessions s ON s.id = e.code_session_id
       JOIN authorized_projects p ON p.id = s.project_id
      WHERE e.owner_user_id = $1::uuid
        AND e.kind IN ('failed', 'disconnected', 'aborted', 'root_completed')
        AND e.settled_at IS NULL AND e.read_at IS NULL AND e.ignored_at IS NULL
        AND s.archived_at IS NULL
        AND (s.attention_archived_through_at IS NULL OR e.occurred_at > s.attention_archived_through_at)
        AND e.occurred_at > NOW() - INTERVAL '168 hours'`,
    [f.ownerId]
  );
  return {
    pendingUnread: Number(pending!.pending_unread),
    pending: Number(pending!.pending),
    ignoredPending: Number(pending!.ignored_pending),
    recentUnread: Number(recent!.recent_unread),
  };
}

function verifyListWatermark(f: MatrixFixture, data: Record<string, any>): boolean {
  const proof = {
    watermark: String(data.watermark),
    watermarkSignature: String(data.watermarkSignature),
    watermarkSnapshotAt: String(data.watermarkSnapshotAt),
    watermarkValidUntil: String(data.watermarkValidUntil),
  };
  return verifyAttentionWatermark(
    f.jwtSecret,
    {
      service: ATTENTION_WATERMARK_SERVICE,
      subjectId: f.ownerId,
      sid: f.ownerSid,
      permissionGeneration: String(data.permissionGeneration),
      dataEpoch: String(data.dataEpoch),
      watermark: proof.watermark,
      snapshotAt: proof.watermarkSnapshotAt,
      validUntil: proof.watermarkValidUntil,
    },
    proof
  );
}

function kItemsFromPage(data: CodeAttentionListDto): AttentionVisitKItem[] {
  const rows = [
    ...data.pending,
    ...data.recent.flatMap((group) => group.items),
  ].filter((row) => row.readAt === null && row.ignoredAt === null);
  return rows.map((row, index) => ({
    kind: row.kind as AttentionVisitKItem['kind'],
    sourceId: row.sourceId,
    sourceEventId: row.id,
    ordinal: index + 1,
  }));
}

async function waitVisitStatus(
  f: MatrixFixture,
  visitId: string,
  done: (data: any) => boolean,
  timeoutMs = 120_000
): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  let last: any = null;
  while (Date.now() < deadline) {
    const res = await f.request('POST', `${ATTENTION_URL}/visits/status`, { visitId }, f.ownerToken);
    expect(res.statusCode, res.body).toBe(200);
    last = res.json().data;
    if (done(last)) return last;
    await sleep(20);
  }
  throw new Error(`等待访问状态超时：${JSON.stringify({ queueState: last?.queueState, scanDone: last?.scanDone })}`);
}

interface PreparedVisit {
  visitId: string;
  lowerRevision: string;
  pageProof: string;
  kItems: AttentionVisitKItem[];
  chunkSize: number;
  chunkCount: number;
}

async function prepareVisit(
  f: MatrixFixture,
  options: {
    sessionId: string;
    cap: any;
    page: any;
    kItems: AttentionVisitKItem[];
    chunkSize?: number;
  }
): Promise<PreparedVisit> {
  const chunkSize = options.chunkSize ?? 50;
  const chunkCount = options.kItems.length === 0 ? 0 : Math.ceil(options.kItems.length / chunkSize);
  const entryId = randomUUID();
  const entrySeq = '1';
  const res = await f.request(
    'POST',
    `${ATTENTION_URL}/visits`,
    {
      dataEpoch: options.cap.dataEpoch,
      entryId,
      entrySeq,
      sessionId: options.sessionId,
      intake: options.cap.intake,
      selectedIds: [],
      lowerWatermark: options.cap.watermark,
      watermarkSignature: options.cap.watermarkSignature,
      watermarkSnapshotAt: options.cap.watermarkSnapshotAt,
      watermarkValidUntil: options.cap.watermarkValidUntil,
      candidateDigest: digestAttentionKItems(options.kItems),
      candidateCount: options.kItems.length,
      candidateChunkCount: chunkCount,
    },
    f.ownerToken
  );
  expect(res.statusCode, res.body).toBe(200);
  return {
    visitId: res.json().data.visitId as string,
    lowerRevision: res.json().data.lowerRevision as string,
    pageProof: options.page.pageProof as string,
    kItems: options.kItems,
    chunkSize,
    chunkCount,
  };
}

async function submitVisitChunksAndSeal(f: MatrixFixture, prepared: PreparedVisit): Promise<void> {
  for (let index = 0; index < prepared.chunkCount; index += 1) {
    const slice = prepared.kItems.slice(index * prepared.chunkSize, (index + 1) * prepared.chunkSize);
    const res = await f.request(
      'POST',
      `${ATTENTION_URL}/visits/k-chunks`,
      {
        visitId: prepared.visitId,
        chunkNo: index + 1,
        pageProof: prepared.pageProof,
        digest: digestAttentionKItems(slice),
        rowCount: slice.length,
        ordinalStart: slice[0]!.ordinal,
        items: slice,
      },
      f.ownerToken
    );
    expect(res.statusCode, res.body).toBe(200);
  }
  await waitVisitStatus(f, prepared.visitId, (data) => Boolean(data.sealed));
}

async function acceptAndReadVisit(f: MatrixFixture, visitId: string, batchNo = 1): Promise<{
  permit: string;
  read: any;
}> {
  const accepted = await f.request(
    'POST',
    `${ATTENTION_URL}/visits/batches/accept`,
    { visitId, batchNo, pageConfirmed: true },
    f.ownerToken
  );
  expect(accepted.statusCode, accepted.body).toBe(200);
  const permit = accepted.json().data.commitPermit as string;
  const read = await f.request(
    'PATCH',
    `${ATTENTION_URL}/visits/read`,
    { visitId, batchNo, commitPermit: permit },
    f.ownerToken
  );
  expect(read.statusCode, read.body).toBe(200);
  return { permit, read: read.json().data };
}

async function getAttentionPage(f: MatrixFixture, query = '?limit=100'): Promise<{ data: any; pageProof: string }> {
  const res = await f.request('GET', `${ATTENTION_URL}${query}`, undefined, f.ownerToken);
  expect(res.statusCode, res.body).toBe(200);
  const proof = res.headers['x-nbot-page-proof'];
  return { data: res.json().data, pageProof: Array.isArray(proof) ? proof[0]! : String(proof ?? '') };
}

/** 轮询直到 marker 文件出现全部期望执行记录（单行 JSON，避免包装提示换行干扰）。 */
async function waitForMarkerEntries(
  markerPath: string,
  expected: Array<{ cwd: string; marker: string }>
): Promise<Array<{ cwd: string; prompt: string }>> {
  let entries: Array<{ cwd: string; prompt: string }> = [];
  await vi.waitFor(
    () => {
      try {
        entries = readFileSync(markerPath, 'utf8')
          .split(/\r?\n/)
          .filter(Boolean)
          .map((line) => JSON.parse(line) as { cwd: string; prompt: string });
      } catch {
        entries = [];
      }
      expect(entries).toHaveLength(expected.length);
      expected.forEach((item, index) => {
        expect(entries[index]?.cwd).toBe(item.cwd);
        expect(entries[index]?.prompt).toContain(item.marker);
      });
    },
    { timeout: 20_000, interval: 50 }
  );
  return entries;
}

interface NotificationReceiver {
  port: number;
  received: Array<{ path: string; method: string; headers: http.IncomingHttpHeaders; body: string }>;
  close(): Promise<void>;
}

async function startNotificationReceiver(): Promise<NotificationReceiver> {
  const received: NotificationReceiver['received'] = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    received.push({
      path: req.url ?? '',
      method: req.method ?? '',
      headers: req.headers,
      body: Buffer.concat(chunks).toString('utf8'),
    });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve(typeof addr === 'object' && addr ? addr.port : 0);
    });
  });
  return {
    port,
    received,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function notificationsFor(
  receiver: NotificationReceiver,
  ref: string
): NotificationReceiver['received'] {
  return receiver.received.filter((item) => item.body.includes(ref));
}

async function waitForApprovalNotifications(
  f: MatrixFixture,
  receiver: NotificationReceiver,
  approvalId: string
): Promise<NotificationReceiver['received']> {
  await vi.waitFor(() => expect(notificationsFor(receiver, approvalId).length).toBeGreaterThanOrEqual(4), {
    timeout: 8000,
    interval: 40,
  });
  await f.bundle.backupNotifier.waitForIdle();
  return notificationsFor(receiver, approvalId);
}

async function waitForPendingApproval(
  f: MatrixFixture,
  sessionId: string,
  workerReqId: string
): Promise<{ id: string }> {
  let approvalId = '';
  await vi.waitFor(
    async () => {
      const [row] = await f.db.query<{ id: string }>(
        'SELECT id::text AS id FROM code_approvals WHERE code_session_id = $1::uuid AND worker_req_id = $2',
        [sessionId, workerReqId]
      );
      expect(row?.id).toBeTruthy();
      approvalId = row!.id;
    },
    { timeout: 6000, interval: 25 }
  );
  return { id: approvalId };
}

async function waitForPendingQuestion(
  f: MatrixFixture,
  sessionId: string,
  reqId: string
): Promise<{ id: string }> {
  let questionId = '';
  await vi.waitFor(
    async () => {
      const [row] = await f.db.query<{ id: string }>(
        'SELECT id::text AS id FROM code_questions WHERE code_session_id = $1::uuid AND req_id = $2',
        [sessionId, reqId]
      );
      expect(row?.id).toBeTruthy();
      questionId = row!.id;
    },
    { timeout: 6000, interval: 25 }
  );
  return { id: questionId };
}

function verifyPayloadWatermark(
  f: MatrixFixture,
  payload: Record<string, unknown>,
  permissionGeneration: string
): boolean {
  const proof = {
    watermark: String(payload.watermark ?? ''),
    watermarkSignature: String(payload.watermarkSignature ?? ''),
    watermarkSnapshotAt: String(payload.watermarkSnapshotAt ?? ''),
    watermarkValidUntil: String(payload.watermarkValidUntil ?? ''),
  };
  if (!proof.watermark || !proof.watermarkSignature) return false;
  return verifyAttentionWatermark(
    f.jwtSecret,
    {
      service: ATTENTION_WATERMARK_SERVICE,
      subjectId: f.ownerId,
      sid: f.ownerSid,
      permissionGeneration,
      dataEpoch: String(payload.dataEpoch ?? ''),
      watermark: proof.watermark,
      snapshotAt: proof.watermarkSnapshotAt,
      validUntil: proof.watermarkValidUntil,
    },
    proof
  );
}

function findRecentGroup(
  data: { recent: Array<Record<string, any>> },
  sessionId: string,
  kind: string
): Record<string, any> | undefined {
  return data.recent.find((group) => group.sessionId === sessionId && group.kind === kind);
}

type AttentionSourceRow = {
  id: string;
  code_session_id: string;
  kind: string;
  source_key: string;
  source_id: string | null;
  occurred_at: string;
  settled_at: string | null;
  settled_reason: string | null;
  read_at: string | null;
  ignored_at: string | null;
};

async function loadAttentionSourceRows(f: MatrixFixture): Promise<Map<string, AttentionSourceRow>> {
  const rows = await f.db.query<AttentionSourceRow>(
    `SELECT id::text AS id, code_session_id::text AS code_session_id, kind, source_key,
            source_id::text AS source_id, occurred_at::text AS occurred_at,
            settled_at::text AS settled_at, settled_reason, read_at::text AS read_at, ignored_at::text AS ignored_at
       FROM code_attention_events WHERE owner_user_id = $1::uuid ORDER BY id`,
    [f.ownerId]
  );
  return new Map(rows.map((row) => [row.id, row]));
}

function findSourceEvent(
  rows: Map<string, AttentionSourceRow>,
  sessionId: string,
  sourceId: string
): AttentionSourceRow {
  const found = [...rows.values()].find(
    (row) => row.code_session_id === sessionId && row.source_id === sourceId
  );
  if (!found) throw new Error(`未找到来源事件：${sessionId}/${sourceId}`);
  return found;
}

function assertNotificationsRedacted(
  receiver: NotificationReceiver,
  expectedApprovalIds: string[],
  forbiddenMarkers: string[]
): void {
  const allowedPaths = new Set(['/ntfy', '/feishu', '/wecom', '/generic']);
  for (const approvalId of expectedApprovalIds) {
    const matched = notificationsFor(receiver, approvalId);
    expect(matched.length, `notifications for ${approvalId}`).toBeGreaterThanOrEqual(4);
    expect(new Set(matched.map((item) => item.path))).toEqual(allowedPaths);
  }
  for (const item of receiver.received) {
    expect(allowedPaths.has(item.path), `unexpected notification path ${item.path}`).toBe(true);
    expect(item.method).toBe('POST');
    const surface = `${item.path}\n${item.body}`;
    for (const marker of forbiddenMarkers) {
      expect(surface, `notification ${item.path} leaked marker`).not.toContain(marker);
    }
    if (item.path === '/ntfy') {
      expect(item.headers.title).toBe('NBot Code Approval');
    } else if (item.path === '/generic') {
      const parsed = JSON.parse(item.body) as Record<string, unknown>;
      expect(parsed.event).toBe('code.approval.requested');
      expect(parsed.title).toBe('NBot Code Approval');
      expect(expectedApprovalIds).toContain(parsed.approvalId);
    } else if (item.path === '/feishu' || item.path === '/wecom') {
      const parsed = JSON.parse(item.body) as Record<string, any>;
      const text = item.path === '/feishu' ? parsed.content?.text : parsed.text?.content;
      expect(String(text)).toContain('NBot Code Approval');
      expect(expectedApprovalIds.some((approvalId) => String(text).includes(approvalId))).toBe(true);
    }
  }
  expect(receiver.received.length).toBeGreaterThanOrEqual(expectedApprovalIds.length * 4);
}

function assertNotificationChannelSecrets(
  receiver: NotificationReceiver,
  ntfySecret: string,
  webhookSecret: string
): void {
  for (const item of receiver.received) {
    expect(item.body).not.toContain(ntfySecret);
    expect(item.body).not.toContain(webhookSecret);
    if (item.path === '/ntfy') {
      expect(item.headers.authorization).toBe(`Bearer ${ntfySecret}`);
    } else if (item.path === '/generic') {
      expect(item.headers['x-nbot-webhook-secret']).toBe(webhookSecret);
    }
  }
}

describe('M2/S12 双机 + CLI 组合矩阵', () => {
  it('G1 全新隔离环境配对上线：真实 Worker 运行时经设备票注册，指定目录托盘前后连续执行', async () => {
    const hostnameSpy = vi.spyOn(os, 'hostname').mockReturnValue('matrix-study-pc');
    try {
      vi.stubEnv('NBOT_WORKER_TOKEN', '');
      vi.stubEnv('NBOT_HUB_WS_URL', '');
      vi.stubEnv('NBOT_NODE_BIN', '');
      vi.stubEnv('NBOT_WORKER_ENTRY', '');
      const f = await makeFixture({ desktop: true });
      const dirA = path.join(f.home, 'study-authorized');
      await mkdir(dirA, { recursive: true });
      const device = await f.pairDevice('书房电脑');
      const beforeTicket = await f.getStatus(device.installId);
      expect(beforeTicket).toMatchObject({
        installId: device.installId,
        workerNodeId: null,
        phase: 'pending',
        online: false,
        connectionId: null,
      });

      const provider = vi.fn(async () => {
        const res = await f.issueTicketRaw(device);
        expect(res.statusCode, res.body).toBe(200);
        return WorkerDeviceTicketRespSchema.parse(res.json().data).ticket;
      });
      const shell = new FakeShell();
      const markerPath = path.join(dirA, 'matrix-tray-markers.log');
      const executedPrompts: string[] = [];
      const workerHome = path.join(f.home, 'worker-g1-home');
      await mkdir(workerHome, { recursive: true });
      const adapters = idleAdapters();
      adapters.codex = {
        id: 'codex',
        displayName: 'Matrix Marker',
        preferredTransport: 'acp',
        async detect() {
          return { id: 'codex', name: 'Matrix Marker', ready: true, transport: 'acp' as const };
        },
        async *runTurn(ctx: AgentTurnContext) {
          appendFileSync(markerPath, `${JSON.stringify({ cwd: ctx.cwd, prompt: ctx.prompt })}\n`);
          executedPrompts.push(ctx.prompt);
          yield { kind: 'text', content: `已收到：${ctx.prompt}` };
        },
      };
      const runtime = createWorkerRuntime({
        hubWsUrl: f.wsUrl,
        nodeKey: 'matrix-study',
        installId: device.installId,
        nbotHome: workerHome,
        authorizedDirs: [dirA],
        deviceTicketProvider: provider,
        deviceExecutionPipe: { input: shell.input, output: shell.output },
        adapterOverrides: adapters,
        runtimes: [mockNativeRuntime()],
        heartbeatIntervalMs: 60_000,
        reconnectBaseDelayMs: 40,
      });
      runtimeCleanups.push(runtime);
      await runtime.start();
      await vi.waitFor(
        async () => {
          const status = await f.getStatus(device.installId);
          expect(status).toMatchObject({ phase: 'active', online: true, canDispatch: true });
          expect(status.workerNodeId).toBeTruthy();
          expect(status.connectionId).toBeTruthy();
        },
        { timeout: 10_000, interval: 40 }
      );
      const firstStatus = await f.getStatus(device.installId);
      expect(firstStatus.permitSequence).toBeGreaterThanOrEqual(1);
      expect(provider).toHaveBeenCalledTimes(1);
      expect(hostnameSpy).toHaveBeenCalled();
      const nodeRows = await f.db.query<{ count: string }>(
        'SELECT COUNT(*)::text AS count FROM worker_nodes WHERE install_id = $1::text',
        [device.installId]
      );
      expect(nodeRows[0]?.count).toBe('1');

      const project = await f.createProject({ device, absPath: dirA, name: '书房项目' });
      expect(project.workerNodeId).toBe(firstStatus.workerNodeId);
      const sessionId = await f.createSession(project.id, { title: '托盘连续会话', permissionMode: 'full' });

      const beforePrompt = `G1-TRAY-BEFORE-MARKER-${randomUUID()}`;
      const before = await f.sendMessage(sessionId, beforePrompt, 'g1-before');
      expect(before.statusCode, before.body).toBe(201);
      await waitForMarkerEntries(markerPath, [{ cwd: dirA, marker: beforePrompt }]);
      await vi.waitFor(
        async () => {
          const res = await f.request('GET', `/api/v1/code/sessions/${sessionId}/state`, undefined, f.ownerToken);
          expect(res.statusCode, res.body).toBe(200);
          expect(res.json().data.session.status).toBe('idle');
        },
        { timeout: 10_000, interval: 40 }
      );
      const beforeTray = await f.getStatus(device.installId);
      expect(beforeTray.connectionId).toBe(firstStatus.connectionId);
      expect(shell.count('job.accepted')).toBe(1);

      // 模拟主窗口收起到托盘：连接不重建、票不重取；等待同一连接完成一次许可续期（5 秒续期口径）。
      await vi.waitFor(
        async () => {
          const status = await f.getStatus(device.installId);
          expect(status.online).toBe(true);
          expect(status.connectionId).toBe(beforeTray.connectionId);
          expect(status.permitSequence ?? 0).toBeGreaterThan(beforeTray.permitSequence ?? 0);
        },
        { timeout: 10_000, interval: 100 }
      );
      const duringTray = await f.getStatus(device.installId);
      expect(duringTray.workerNodeId).toBe(firstStatus.workerNodeId);

      const afterPrompt = `G1-TRAY-AFTER-MARKER-${randomUUID()}`;
      const after = await f.sendMessage(sessionId, afterPrompt, 'g1-after');
      expect(after.statusCode, after.body).toBe(201);
      await waitForMarkerEntries(markerPath, [
        { cwd: dirA, marker: beforePrompt },
        { cwd: dirA, marker: afterPrompt },
      ]);
      await vi.waitFor(
        async () => {
          const res = await f.request('GET', `/api/v1/code/sessions/${sessionId}/state`, undefined, f.ownerToken);
          expect(res.statusCode, res.body).toBe(200);
          expect(res.json().data.session.status).toBe('idle');
        },
        { timeout: 10_000, interval: 40 }
      );
      const afterTray = await f.getStatus(device.installId);
      expect(afterTray).toMatchObject({
        installId: device.installId,
        workerNodeId: firstStatus.workerNodeId,
        connectionId: firstStatus.connectionId,
        phase: 'active',
        online: true,
        canDispatch: true,
      });
      expect(provider).toHaveBeenCalledTimes(1);
      expect(executedPrompts).toHaveLength(2);
      expect(executedPrompts[0]).toContain(beforePrompt);
      expect(executedPrompts[1]).toContain(afterPrompt);
      expect(shell.count('job.accepted')).toBe(2);
      expect(shell.count('permit.challenge')).toBeGreaterThanOrEqual(2);
      const nodeRowsAfter = await f.db.query<{ count: string }>(
        'SELECT COUNT(*)::text AS count FROM worker_nodes WHERE install_id = $1::text',
        [device.installId]
      );
      expect(nodeRowsAfter[0]?.count).toBe('1');

      const ownershipRows = await f.db.query<Record<string, unknown>>(
        `SELECT client_msg_id, content, target_channel, target_node_id::text AS target_node_id,
                target_install_id::text AS target_install_id, target_revision, target_desktop_sid::text AS target_desktop_sid,
                target_login_generation::text AS target_login_generation, dispatch_seq::text AS dispatch_seq
           FROM code_messages
          WHERE code_session_id = $1::uuid AND client_msg_id IN ('g1-before', 'g1-after')
          ORDER BY client_msg_id`,
        [sessionId]
      );
      expect(ownershipRows).toHaveLength(2);
      for (const row of ownershipRows) {
        expect(row).toMatchObject({
          target_channel: 'desktop',
          target_node_id: firstStatus.workerNodeId,
          target_install_id: device.installId,
          target_revision: device.revision,
          target_desktop_sid: f.desktop.sid,
          target_login_generation: '1',
        });
        expect(row.dispatch_seq).toBeTruthy();
      }
      const byClientMsgId = new Map(ownershipRows.map((row) => [String(row.client_msg_id), row]));
      expect(byClientMsgId.get('g1-before')?.content).toBe(beforePrompt);
      expect(byClientMsgId.get('g1-after')?.content).toBe(afterPrompt);
      evidence('G1', {
        installCount: nodeRowsAfter[0]?.count,
        providerCalls: provider.mock.calls.length,
        jobAccepted: shell.count('job.accepted'),
        permitChallenges: shell.count('permit.challenge'),
        sameConnection: afterTray.connectionId === firstStatus.connectionId,
        trayBeforeAndAfterMarkers: 2,
      });
    } finally {
      hostnameSpy.mockRestore();
    }
  }, 90_000);

  it('G2 同名 A/B 独立在线、A 退出不转 B、A 重上线后定向撤销 A，B 与独立 CLI 连续接活', async () => {
    const f = await makeFixture({ desktop: true });
    const sharedHostname = '同名家庭电脑';
    const cli = await f.connectCli('matrix-cli-pc');
    const cliProject = await f.createProject({
      socket: cli.socket,
      absPath: path.join(f.home, 'cli-project'),
      name: 'CLI 项目',
    });
    const cliSession = await f.createSession(cliProject.id, { title: 'CLI 会话' });

    const deviceA = await f.pairDevice(sharedHostname);
    const deviceB = await f.pairDevice(sharedHostname);
    const ticketA = await f.issueTicketOk(deviceA);
    const ticketB = await f.issueTicketOk(deviceB);
    const connA = await f.connectDevice(deviceA, ticketA.ticket, { nodeKey: 'study-pc' });
    const connB = await f.connectDevice(deviceB, ticketB.ticket, { nodeKey: 'living-pc' });
    expect(connA.nodeId).not.toBe(connB.nodeId);
    expect(connA.nodeId).not.toBe(cli.nodeId);
    expect(connB.nodeId).not.toBe(cli.nodeId);

    const statusA = await f.getStatus(deviceA.installId);
    const statusB = await f.getStatus(deviceB.installId);
    expect(statusA).toMatchObject({ installId: deviceA.installId, hostname: sharedHostname, online: true, canDispatch: true });
    expect(statusB).toMatchObject({ installId: deviceB.installId, hostname: sharedHostname, online: true, canDispatch: true });
    expect(statusA.workerNodeId).not.toBe(statusB.workerNodeId);
    expect(statusA.connectionId).not.toBe(statusB.connectionId);
    const codeStatusA = await f.request('GET', `/api/v1/code/status?installId=${deviceA.installId}`);
    const codeStatusB = await f.request('GET', `/api/v1/code/status?installId=${deviceB.installId}`);
    expect(codeStatusA.statusCode).toBe(200);
    expect(codeStatusB.statusCode).toBe(200);
    expect(codeStatusA.json().data).toMatchObject({ online: true, nodeId: connA.nodeId, hostname: sharedHostname });
    expect(codeStatusB.json().data).toMatchObject({ online: true, nodeId: connB.nodeId, hostname: sharedHostname });

    const projectA = await f.createProject({ device: deviceA, socket: connA.socket, absPath: path.join(f.home, 'study-dir'), name: '书房目录' });
    const projectB = await f.createProject({ device: deviceB, socket: connB.socket, absPath: path.join(f.home, 'living-dir'), name: '客厅目录' });
    expect(projectA.workerNodeId).toBe(connA.nodeId);
    expect(projectB.workerNodeId).toBe(connB.nodeId);
    const sessionA = await f.createSession(projectA.id, { title: '书房会话' });
    const sessionB = await f.createSession(projectB.id, { title: '客厅会话' });

    const a1 = await runDirect(f, connA.socket, sessionA, `G2-A-TASK-1-${randomUUID()}`, 'g2-a-1');
    const b1 = await runDirect(f, connB.socket, sessionB, `G2-B-TASK-1-${randomUUID()}`, 'g2-b-1');
    const c1 = await runDirect(f, cli.socket, cliSession, `G2-CLI-TASK-1-${randomUUID()}`, 'g2-cli-1');
    expect(a1.frame.payload?.prompt).toContain('G2-A-TASK-1-');
    expect(b1.frame.payload?.prompt).toContain('G2-B-TASK-1-');
    expect(c1.frame.payload?.prompt).toContain('G2-CLI-TASK-1-');
    expect(connB.socket.frames.some((frame) => frame.type === 'code.run_turn' && frame.payload?.clientMsgId === 'g2-a-1')).toBe(false);
    expect(cli.socket.frames.some((frame) => frame.type === 'code.run_turn' && frame.payload?.clientMsgId === 'g2-a-1')).toBe(false);
    expect(connA.socket.frames.some((frame) => frame.type === 'code.run_turn' && frame.payload?.clientMsgId === 'g2-b-1')).toBe(false);
    expect(connA.socket.frames.some((frame) => frame.type === 'code.run_turn' && frame.payload?.clientMsgId === 'g2-cli-1')).toBe(false);

    // A 完全退出：托管连接关闭，A 离线；B 与 CLI 保持在线。
    const aFramesAtExit = connA.socket.frames.length;
    await connA.socket.close();
    await vi.waitFor(
      async () => {
        const status = await f.getStatus(deviceA.installId);
        expect(status).toMatchObject({ online: false, connectionId: null });
        expect(status.phase).toBe('active');
      },
      { timeout: 6000, interval: 30 }
    );
    expect(await f.getStatus(deviceB.installId)).toMatchObject({ online: true, canDispatch: true, connectionId: ticketB.connectionId });
    expect(f.bundle.workerHub.captureCodeDispatchConnectionForNode(connB.nodeId)).not.toBeNull();
    expect(f.bundle.workerHub.captureCodeDispatchConnectionForNode(cli.nodeId)).not.toBeNull();

    // A 离线时派给 A 的直发被拒，排队项等待原目标；B 与 CLI 均不受影响且不接 A 的活。
    const offlineDirect = await f.sendMessage(sessionA, `G2-A-OFFLINE-${randomUUID()}`, 'g2-a-offline');
    expect(offlineDirect.statusCode).toBe(409);
    expect(offlineDirect.json().error.code).toBe('WORKER_OFFLINE');
    const offlineRows = await f.db.query<{ count: string }>(
      "SELECT COUNT(*)::text AS count FROM code_messages WHERE code_session_id = $1::uuid AND client_msg_id = 'g2-a-offline'",
      [sessionA]
    );
    expect(offlineRows[0]?.count).toBe('0');
    const queuedOffline = await f.sendQueue(sessionA, 'G2-A-OFFLINE-QUEUED', 'g2-a-queued-1');
    expect(queuedOffline.statusCode, queuedOffline.body).toBe(201);
    await vi.waitFor(
      async () => {
        const [row] = await f.db.query<{ status: string }>(
          "SELECT status FROM code_send_queue WHERE code_session_id = $1::uuid AND client_msg_id = 'g2-a-queued-1'",
          [sessionA]
        );
        expect(row?.status).toBe('queued');
      },
      { timeout: 5000, interval: 25 }
    );
    const bFramesBefore = connB.socket.frames.length;
    const cliFramesBefore = cli.socket.frames.length;
    await sleep(180);
    expect(connB.socket.frames.slice(bFramesBefore).filter((frame) => frame.type === 'code.run_turn')).toEqual([]);
    expect(cli.socket.frames.slice(cliFramesBefore).filter((frame) => frame.type === 'code.run_turn')).toEqual([]);
    expect(connA.socket.frames.length).toBe(aFramesAtExit);
    await runDirect(f, connB.socket, sessionB, `G2-B-TASK-2-${randomUUID()}`, 'g2-b-2');
    await runDirect(f, cli.socket, cliSession, `G2-CLI-TASK-2-${randomUUID()}`, 'g2-cli-2');

    // A 重新上线：沿用原节点与登录代，仅向 A 补派原排队项。
    const ticketA2 = await f.issueTicketOk(deviceA);
    const connA2 = await f.connectDevice(deviceA, ticketA2.ticket, { nodeKey: 'study-pc' });
    expect(connA2.nodeId).toBe(connA.nodeId);
    const queuedFrame = await connA2.socket.waitFrame('code.run_turn', (payload) => payload.clientMsgId === 'g2-a-queued-1');
    const queuedPayload = queuedFrame.payload ?? {};
    const queuedRunId = randomUUID();
    const queuedLeaseToken = typeof queuedPayload.leaseToken === 'string' ? queuedPayload.leaseToken : undefined;
    connA2.socket.send('code.queue_ack', {
      sessionId: sessionA,
      clientMsgId: 'g2-a-queued-1',
      runId: queuedRunId,
      dispatchSeq: String(queuedPayload.dispatchSeq ?? ''),
      receiptStoreId: String(queuedPayload.receiptStoreId ?? connA2.receiptStoreId),
      ...(queuedLeaseToken ? { leaseToken: queuedLeaseToken } : {}),
    });
    await vi.waitFor(
      async () => {
        const [session] = await f.db.query<{ active_run_id: string | null }>(
          'SELECT active_run_id FROM code_sessions WHERE id = $1::uuid',
          [sessionA]
        );
        expect(session?.active_run_id).toBe(queuedRunId);
      },
      { timeout: 5000, interval: 25 }
    );
    await finishRun(
      f,
      connA2.socket,
      {
        sessionId: sessionA,
        clientMsgId: 'g2-a-queued-1',
        runId: queuedRunId,
        dispatchSeq: String(queuedPayload.dispatchSeq ?? ''),
        receiptStoreId: String(queuedPayload.receiptStoreId ?? connA2.receiptStoreId),
        frame: queuedFrame,
      },
      'done'
    );
    expect(connB.socket.frames.some((frame) => frame.type === 'code.run_turn' && frame.payload?.clientMsgId === 'g2-a-queued-1')).toBe(false);
    expect(cli.socket.frames.some((frame) => frame.type === 'code.run_turn' && frame.payload?.clientMsgId === 'g2-a-queued-1')).toBe(false);

    // 定向撤销 A：先取得一份未用票用于事后普通重试；撤销后 B 与 CLI 连续接活。
    const retryTicketA = await f.issueTicketOk(deviceA);
    const revoked = await f.request('POST', `${DEVICES_URL}/${deviceA.installId}/revoke`, { expectedRevision: deviceA.revision });
    expect(revoked.statusCode, revoked.body).toBe(200);
    expect(WorkerDeviceStatusSchema.parse(revoked.json().data)).toMatchObject({
      installId: deviceA.installId,
      phase: 'revoked',
      revision: deviceA.revision + 1,
      online: false,
      canDispatch: false,
      permitSequence: null,
    });
    await expect(connA2.socket.closed).resolves.toMatchObject({ code: 4001 });
    const oldCredentialTicket = await f.issueTicketRaw(deviceA);
    expect(oldCredentialTicket.statusCode).toBe(403);
    expect(oldCredentialTicket.json().error.code).toBe(WORKER_DEVICE_ERROR_CODES.WORKER_DEVICE_REVOKED);
    const retrySocket = await f.openSocket({ [WORKER_DEVICE_TICKET_HEADER]: retryTicketA.ticket });
    retrySocket.send('worker.hello', {
      installId: deviceA.installId,
      nodeKey: 'study-pc',
      hostname: sharedHostname,
      platform: 'win32',
      agents: { codex: { ready: true } },
      authorizedDirs: [],
      authorizationSync: 3,
      dispatchProtocol: 1,
      receiptStoreId: randomUUID(),
      contextProtocol: 1,
      executionPermit: WORKER_DEVICE_EXECUTION_PERMIT_PROTOCOL,
    });
    const retryError = await retrySocket.waitFrame('worker.error');
    expect(retryError.payload?.code).toBe(WORKER_DEVICE_ERROR_CODES.WORKER_DEVICE_REVOKED);
    await expect(retrySocket.closed).resolves.toMatchObject({ code: 4001 });
    const repeatRevoke = await f.request('POST', `${DEVICES_URL}/${deviceA.installId}/revoke`, { expectedRevision: deviceA.revision });
    expect(repeatRevoke.statusCode).toBe(200);
    const staleRevoke = await f.request('POST', `${DEVICES_URL}/${deviceA.installId}/revoke`, { expectedRevision: 0 });
    expect(staleRevoke.statusCode).toBe(409);
    expect(await f.getStatus(deviceB.installId)).toMatchObject({
      installId: deviceB.installId,
      phase: 'active',
      revision: deviceB.revision,
      online: true,
      connectionId: ticketB.connectionId,
      canDispatch: true,
    });
    await runDirect(f, connB.socket, sessionB, `G2-B-TASK-3-${randomUUID()}`, 'g2-b-3');
    await runDirect(f, cli.socket, cliSession, `G2-CLI-TASK-3-${randomUUID()}`, 'g2-cli-3');
    expect(connB.socket.frames.filter((frame) => frame.type === 'code.run_turn').every((frame) =>
      String(frame.payload?.prompt ?? '').includes('G2-B-TASK-'))).toBe(true);
    expect(cli.socket.frames.filter((frame) => frame.type === 'code.run_turn').every((frame) =>
      String(frame.payload?.prompt ?? '').includes('G2-CLI-TASK-'))).toBe(true);
    expect(connA2.socket.frames.some((frame) => frame.type === 'code.run_turn' &&
      ['g2-b-2', 'g2-b-3', 'g2-cli-2', 'g2-cli-3'].includes(String(frame.payload?.clientMsgId ?? '')))).toBe(false);
    evidence('G2', {
      sameHostname: statusA.hostname === statusB.hostname,
      distinctNodes: statusA.workerNodeId !== statusB.workerNodeId,
      offlineDirectStatus: offlineDirect.statusCode,
      queuedDeliveredToOriginalA: true,
      revokedStatus: 200,
      retryRejected: retryError.payload?.code,
      bTasksAfterRevoke: 3,
      cliTasksAfterRevoke: 3,
    });
  }, 90_000);

  it('G3 旧配对迟到回执送达、B 家人登录受拒且零 A 凭证/详情泄露、两端零新派发', async () => {
    const hubA = await makeFixture({ desktop: true, family: true });
    const hubB = await makeFixture({ desktop: true, family: true });
    const hostname = '书房迟到电脑';
    const controlPrompt = `G3-CONTROL-BEFORE-LOGOUT-${randomUUID()}`;
    const newDispatchPrompt = `G3-NEW-DISPATCH-AFTER-LOGOUT-${randomUUID()}`;

    // 中枢 A：书房电脑已完成配对上线并实际收到一次定向任务（正对照）。
    const deviceA = await hubA.pairDevice(hostname);
    const firstTicket = await hubA.issueTicketOk(deviceA);
    const connA = await hubA.connectDevice(deviceA, firstTicket.ticket, { nodeKey: 'study-late' });
    const projectA = await hubA.createProject({
      device: deviceA,
      socket: connA.socket,
      absPath: path.join(hubA.home, 'g3-study'),
      name: 'G3 书房项目',
    });
    const sessionA = await hubA.createSession(projectA.id, { title: 'G3 书房会话' });
    const controlRun = await runDirect(hubA, connA.socket, sessionA, controlPrompt, 'g3-control-1');
    expect(controlRun.frame.payload?.prompt).toContain(controlPrompt);
    const eventsBeforeLogout = await hubA.db.query<{ count: string }>(
      'SELECT COUNT(*)::text AS count FROM code_session_events WHERE code_session_id = $1::uuid',
      [sessionA]
    );
    const runsBeforeLogout = await hubA.db.query<{ count: string }>(
      'SELECT COUNT(*)::text AS count FROM code_turn_runs WHERE code_session_id = $1::uuid',
      [sessionA]
    );
    expect(runsBeforeLogout[0]?.count).toBe('1');

    // 另一台尚未完成首次握手的安装：签发的绑定与取票回执同样在退出后才送达。
    const pendingDevice = await hubA.pairDevice('书房待确认电脑');
    const lateTicketA = await hubA.issueTicketOk(deviceA);
    const lateTicketPending = await hubA.issueTicketOk(pendingDevice);
    expect(lateTicketA.ticket).toMatch(TICKET_RE);
    expect(lateTicketPending.ticket).toMatch(TICKET_RE);

    // 主人退出桌面登录：旧桌面会话吊销，旧设备连接立即关闭；主入口网页令牌仍有效（合法正对照）。
    const oldDesktopToken = hubA.desktop.token;
    const logout = await hubA.request('POST', '/api/v1/auth/logout', { refreshToken: hubA.desktop.refreshToken });
    expect(logout.statusCode, logout.body).toBe(200);
    await expect(connA.socket.closed).resolves.toMatchObject({ code: 4001 });
    const oldDesktopMe = await hubA.request('GET', '/api/v1/auth/me', undefined, oldDesktopToken);
    expect(oldDesktopMe.statusCode).toBe(401);
    expect(oldDesktopMe.json().error.code).toBe('AUTH_REVOKED');
    expect((await hubA.request('GET', '/api/v1/auth/me', undefined, hubA.ownerToken)).statusCode).toBe(200);
    await vi.waitFor(
      async () => {
        expect(await hubA.getStatus(deviceA.installId)).toMatchObject({
          phase: 'active',
          revision: deviceA.revision,
          online: false,
          connectionId: null,
          workerNodeId: connA.nodeId,
        });
      },
      { timeout: 6000, interval: 30 }
    );
    expect(await hubA.getStatus(pendingDevice.installId)).toMatchObject({
      phase: 'active',
      online: false,
      connectionId: null,
      workerNodeId: null,
    });

    const lateHello = (device: PairedDevice, nodeKey: string): Record<string, unknown> => ({
      installId: device.installId,
      nodeKey,
      hostname: device.hostname,
      platform: 'win32',
      agents: { codex: { ready: true, version: 'matrix-s12' } },
      authorizedDirs: [],
      authorizationSync: 3,
      dispatchProtocol: 1,
      receiptStoreId: randomUUID(),
      contextProtocol: 1,
      executionPermit: WORKER_DEVICE_EXECUTION_PERMIT_PROTOCOL,
    });
    const releaseLateReceipt = async (
      fixture: MatrixFixture,
      device: PairedDevice,
      ticket: string,
      nodeKey: string
    ): Promise<Frame> => {
      const socket = await fixture.openSocket({ [WORKER_DEVICE_TICKET_HEADER]: ticket }, { autoPermit: false });
      socket.send('worker.hello', lateHello(device, nodeKey));
      const error = await socket.waitFrame('worker.error', undefined, 6000);
      await expect(socket.closed).resolves.toMatchObject({ code: 4001 });
      expect(socket.frames.some((frame) => frame.type === 'worker.registered')).toBe(false);
      expect(socket.frames.some((frame) => frame.type === 'code.run_turn')).toBe(false);
      return error;
    };

    // 迟到回执真实送达中枢 A：绑定会话已吊销，连接校验点拒绝，不发布连接、不创建节点。
    const lateAError = await releaseLateReceipt(hubA, deviceA, lateTicketA.ticket, 'study-late');
    expect(lateAError.payload?.code).toBe(WORKER_DEVICE_ERROR_CODES.WORKER_DEVICE_SESSION_INVALID);
    expect(String(lateAError.payload?.message ?? '')).not.toContain(hostname);
    const latePendingError = await releaseLateReceipt(hubA, pendingDevice, lateTicketPending.ticket, 'pending-late');
    expect(latePendingError.payload?.code).toBe(WORKER_DEVICE_ERROR_CODES.WORKER_DEVICE_SESSION_INVALID);
    expect(String(latePendingError.payload?.message ?? '')).not.toContain(hostname);
    expect(await hubA.getStatus(deviceA.installId)).toMatchObject({
      phase: 'active',
      online: false,
      connectionId: null,
      workerNodeId: connA.nodeId,
    });
    expect(await hubA.getStatus(pendingDevice.installId)).toMatchObject({
      phase: 'active',
      online: false,
      connectionId: null,
      workerNodeId: null,
    });
    const nodeCountA = await hubA.db.query<{ count: string }>('SELECT COUNT(*)::text AS count FROM worker_nodes');
    expect(nodeCountA[0]?.count).toBe('1');

    // 旧凭证/旧桌面令牌/网页主人令牌/家人令牌都不能借旧配对继续取票；响应不泄露凭证与设备详情。
    const oldTokenTicket = await hubA.issueTicketRaw(deviceA, { token: oldDesktopToken });
    expect(oldTokenTicket.statusCode).toBe(401);
    const webOwnerTicket = await hubA.issueTicketRaw(deviceA, { token: hubA.ownerToken });
    expect(webOwnerTicket.statusCode).toBe(403);
    const familyATicket = await hubA.issueTicketRaw(deviceA, { token: hubA.familyToken! });
    expect(familyATicket.statusCode).toBe(403);
    for (const res of [oldTokenTicket, webOwnerTicket, familyATicket]) {
      expect(res.body).not.toContain(deviceA.credential);
      expect(res.body).not.toContain(hostname);
    }

    type EndpointTry = ['GET' | 'POST' | 'PATCH', string, unknown?];
    const familyOnATries: EndpointTry[] = [
      ['GET', DEVICES_URL],
      ['GET', `${DEVICES_URL}/${deviceA.installId}`],
      [
        'POST',
        `${DEVICES_URL}/challenges`,
        {
          purpose: 'initial',
          clientRequestId: randomUUID(),
          attemptId: randomUUID(),
          installationPublicKey: randomBytes(32).toString('base64url'),
          hostname: 'family-attempt',
        },
      ],
      ['POST', `${DEVICES_URL}/${deviceA.installId}/issue`, {}],
      [
        'POST',
        `${DEVICES_URL}/${deviceA.installId}/ticket`,
        { expectedRevision: deviceA.revision, credential: deviceA.credential },
      ],
      ['POST', `${DEVICES_URL}/${deviceA.installId}/revoke`, { expectedRevision: deviceA.revision }],
      ['GET', `/api/v1/code/status?installId=${deviceA.installId}`],
      ['GET', ATTENTION_URL],
      ['GET', `/api/v1/code/approvals?sessionId=${sessionA}`],
    ];
    for (const [method, url, payload] of familyOnATries) {
      const res = await hubA.request(method, url, payload, hubA.familyToken!);
      expect(res.statusCode, `${method} ${url} ${res.body}`).toBe(403);
      expect(res.body).not.toContain(deviceA.credential);
      expect(res.body).not.toContain(hostname);
      expect(res.body).not.toContain(controlPrompt);
    }
    expect(await hubA.getStatus(deviceA.installId)).toMatchObject({
      phase: 'active',
      revision: deviceA.revision,
    });

    // 退出后即使持有有效主人网页会话，向书房派新活仍被拒且零落库、零新运行/事件帧。
    const newDispatch = await hubA.sendMessage(sessionA, newDispatchPrompt, 'g3-after-logout-1');
    expect(newDispatch.statusCode).toBe(409);
    expect(newDispatch.json().error.code).toBe('WORKER_OFFLINE');
    const newMessageRows = await hubA.db.query<{ count: string }>(
      "SELECT COUNT(*)::text AS count FROM code_messages WHERE code_session_id = $1::uuid AND client_msg_id = 'g3-after-logout-1'",
      [sessionA]
    );
    expect(newMessageRows[0]?.count).toBe('0');
    const newQueueRows = await hubA.db.query<{ count: string }>(
      "SELECT COUNT(*)::text AS count FROM code_send_queue WHERE code_session_id = $1::uuid AND client_msg_id = 'g3-after-logout-1'",
      [sessionA]
    );
    expect(newQueueRows[0]?.count).toBe('0');
    expect(
      await hubA.db.query<{ count: string }>(
        'SELECT COUNT(*)::text AS count FROM code_session_events WHERE code_session_id = $1::uuid',
        [sessionA]
      )
    ).toEqual(eventsBeforeLogout);
    expect(
      await hubA.db.query<{ count: string }>(
        'SELECT COUNT(*)::text AS count FROM code_turn_runs WHERE code_session_id = $1::uuid',
        [sessionA]
      )
    ).toEqual(runsBeforeLogout);
    const sessionAAfter = await hubA.request('GET', `/api/v1/code/sessions/${sessionA}/state`, undefined, hubA.ownerToken);
    expect(sessionAAfter.statusCode).toBe(200);
    expect(sessionAAfter.json().data.session.status).toBe('idle');
    const runsAfterAttempts = await hubA.db.query<{ count: string }>(
      'SELECT COUNT(*)::text AS count FROM code_turn_runs WHERE code_session_id = $1::uuid',
      [sessionA]
    );
    expect(runsAfterAttempts).toEqual(runsBeforeLogout);

    // 中枢 B：家人登录后全部设备控制入口 403，零 A 凭证/详情泄露，零派发与零本地登记副作用。
    const familyB = hubB.familyToken!;
    const familyBMe = await hubB.request('GET', '/api/v1/auth/me', undefined, familyB);
    expect(familyBMe.statusCode).toBe(200);
    expect(familyBMe.json().data.user.role).toBe('family');
    expect(familyBMe.body).not.toContain(deviceA.credential);
    expect(familyBMe.body).not.toContain(hostname);
    const familyOnBTries: EndpointTry[] = [
      ['GET', DEVICES_URL],
      ['GET', `${DEVICES_URL}/${deviceA.installId}`],
      [
        'POST',
        `${DEVICES_URL}/challenges`,
        {
          purpose: 'initial',
          clientRequestId: randomUUID(),
          attemptId: randomUUID(),
          installationPublicKey: randomBytes(32).toString('base64url'),
          hostname: 'b-family-attempt',
        },
      ],
      ['POST', `${DEVICES_URL}/${deviceA.installId}/issue`, {}],
      [
        'POST',
        `${DEVICES_URL}/${deviceA.installId}/ticket`,
        { expectedRevision: deviceA.revision, credential: deviceA.credential },
      ],
      ['POST', `${DEVICES_URL}/${deviceA.installId}/revoke`, { expectedRevision: deviceA.revision }],
      ['GET', `/api/v1/code/status?installId=${deviceA.installId}`],
      ['GET', ATTENTION_URL],
      ['GET', `/api/v1/code/approvals?sessionId=${sessionA}`],
      ['POST', `/api/v1/code/sessions/${sessionA}/messages`, { content: newDispatchPrompt, clientMsgId: 'g3-b-family-1' }],
    ];
    for (const [method, url, payload] of familyOnBTries) {
      const res = await hubB.request(method, url, payload, familyB);
      expect(res.statusCode, `${method} ${url} ${res.body}`).toBe(403);
      expect(res.body).not.toContain(deviceA.credential);
      expect(res.body).not.toContain(hostname);
      expect(res.body).not.toContain(controlPrompt);
      expect(res.body).not.toContain(newDispatchPrompt);
    }
    // 即使中枢 B 自己的主人尝试用 A 的凭证/安装号，也找不到绑定且不返回凭证。
    const crossHubTicket = await hubB.issueTicketRaw(deviceA, { token: hubB.desktop.token });
    expect(crossHubTicket.statusCode).toBe(404);
    expect(crossHubTicket.body).not.toContain(deviceA.credential);
    expect(crossHubTicket.body).not.toContain(hostname);
    const crossHubDevice = await hubB.getDevice(deviceA.installId, hubB.ownerToken);
    expect(crossHubDevice.statusCode).toBe(404);
    const hubBDevices = await hubB.request('GET', DEVICES_URL, undefined, hubB.ownerToken);
    expect(hubBDevices.statusCode).toBe(200);
    expect(hubBDevices.json().data.items).toEqual([]);
    const crossHubLateTicket = await releaseLateReceipt(hubB, deviceA, lateTicketA.ticket, 'study-late');
    expect(crossHubLateTicket.payload?.code).toBe(WORKER_DEVICE_ERROR_CODES.WORKER_DEVICE_TICKET_INVALID);
    for (const table of [
      'worker_device_bindings',
      'worker_nodes',
      'authorized_projects',
      'code_sessions',
      'code_messages',
      'code_turn_runs',
    ]) {
      const rows = await hubB.db.query<{ count: string }>(`SELECT COUNT(*)::text AS count FROM ${table}`);
      expect(rows[0]?.count, `hub B table ${table}`).toBe('0');
    }

    evidence('G3', {
      lateTicketARejected: lateAError.payload?.code,
      lateTicketPendingRejected: latePendingError.payload?.code,
      crossHubLateTicketRejected: crossHubLateTicket.payload?.code,
      oldDesktopTokenStatus: oldDesktopMe.statusCode,
      oldDesktopTicketStatus: oldTokenTicket.statusCode,
      webOwnerTicketStatus: webOwnerTicket.statusCode,
      familyATicketStatus: familyATicket.statusCode,
      familyAEndpointsRejected: familyOnATries.length,
      familyBEndpointsRejected: familyOnBTries.length,
      hubANodes: nodeCountA[0]?.count,
      hubANewDispatchStatus: newDispatch.statusCode,
      hubARunsBeforeLogout: runsBeforeLogout[0]?.count,
      hubARunsAfterAttempts: runsAfterAttempts[0]?.count,
      hubBDevicesListed: hubBDevices.json().data.items.length,
      crossHubTicketStatus: crossHubTicket.statusCode,
    });
  }, 120_000);

  it('DR-06 双机收件箱回归：A 撤销与 B 实际工作时间窗重叠，核验原卡/水位/来源行/组计数/订阅/通知引用', async () => {
    const f = await makeFixture({ desktop: true, family: true });
    const receiver = await startNotificationReceiver();
    try {
      const suffix = randomUUID().slice(0, 8);
      const ntfySecret = `S12_NTFY_SECRET_${randomUUID()}`;
      const webhookSecret = `S12_WEBHOOK_SECRET_${randomUUID()}`;
      const channels = [
        { channelType: 'ntfy', name: 'matrix-ntfy', endpoint: `http://127.0.0.1:${receiver.port}/ntfy`, secret: ntfySecret },
        { channelType: 'feishu_webhook', name: 'matrix-feishu', endpoint: `http://127.0.0.1:${receiver.port}/feishu` },
        { channelType: 'wecom_webhook', name: 'matrix-wecom', endpoint: `http://127.0.0.1:${receiver.port}/wecom` },
        { channelType: 'generic_webhook', name: 'matrix-generic', endpoint: `http://127.0.0.1:${receiver.port}/generic`, secret: webhookSecret },
      ];
      for (const channel of channels) {
        const res = await f.request('PUT', '/api/v1/settings/notifications', { ...channel, enabled: true });
        expect(res.statusCode, res.body).toBe(201);
        expect(res.body).not.toContain(ntfySecret);
        expect(res.body).not.toContain(webhookSecret);
      }
      const configured = await f.request('GET', '/api/v1/settings/notifications', undefined, f.ownerToken);
      expect(configured.statusCode, configured.body).toBe(200);
      expect(configured.json().data.items).toHaveLength(4);
      expect(JSON.stringify(configured.json())).not.toContain(ntfySecret);
      expect(JSON.stringify(configured.json())).not.toContain(webhookSecret);
      expect((await f.request('GET', '/api/v1/settings/notifications', undefined, f.familyToken!)).statusCode).toBe(403);

      // 主人与家人订阅：主人带当前协议取得可验签水位，家人不取得水位也不得收到任何业务帧。
      const ownerClient = await f.connectClient(f.ownerToken, true);
      const connected = await ownerClient.waitFrame('ws.connected');
      expect(connected.payload?.sid).toBe(f.ownerSid);
      expect(connected.payload?.dataEpoch).toBe(f.dataEpoch);
      expect(typeof connected.payload?.permissionGeneration).toBe('string');
      expect(connected.payload?.watermark).toBeTruthy();
      expect(verifyPayloadWatermark(f, connected.payload ?? {}, String(connected.payload?.permissionGeneration ?? ''))).toBe(true);
      const familyClient = await f.connectClient(f.familyToken!);
      expect(familyClient.frames.find((frame) => frame.type === 'ws.connected')?.payload?.watermark).toBeUndefined();

      // 两台桌面节点 + 各自项目/会话；会话标题、命令、路径与提问都带独立合成敏感标记。
      const aSessionTitle = `S12_DR06_A_TITLE_${suffix}`;
      const bSessionTitle = `S12_DR06_B_TITLE_${suffix}`;
      const bFailTitle = `S12_DR06_BFAIL_TITLE_${suffix}`;
      const aProjectName = `S12_DR06_A_PROJECT_${suffix}`;
      const bProjectName = `S12_DR06_B_PROJECT_${suffix}`;
      const aCmd = `cmd /c S12_DR06_A_CMD_${suffix}`;
      const aPath = `C:/S12_MATRIX/S12_DR06_A_PATH_${suffix}`;
      const aQTitle = `S12_DR06_A_QTITLE_${suffix}`;
      const bCmd = `cmd /c S12_DR06_B_CMD_${suffix}`;
      const bPath = `C:/S12_MATRIX/S12_DR06_B_PATH_${suffix}`;
      const bQTitle = `S12_DR06_B_QTITLE_${suffix}`;
      const b2Cmd = `cmd /c S12_DR06_B2_CMD_${suffix}`;
      const b2Path = `C:/S12_MATRIX/S12_DR06_B2_PATH_${suffix}`;
      const b3Cmd = `cmd /c S12_DR06_B3_CMD_${suffix}`;
      const b3Path = `C:/S12_MATRIX/S12_DR06_B3_PATH_${suffix}`;
      const bFailPrompt = `S12_DR06_BFAIL_PROMPT_${suffix}`;
      const bRunPrompt = `S12_DR06_B_RUN_PROMPT_${suffix}`;
      const aRunPrompt = `S12_DR06_A_RUN_PROMPT_${suffix}`;
      const b2StreamText = `S12_DR06_B2_STREAM_${suffix}`;
      const forbiddenMarkers = [
        aSessionTitle, bSessionTitle, bFailTitle, aProjectName, bProjectName,
        aCmd, aPath, aQTitle, bCmd, bPath, bQTitle, b2Cmd, b2Path, b3Cmd, b3Path,
        bFailPrompt, bRunPrompt, aRunPrompt, b2StreamText,
        'commandText', 'targetPath', 'sessionTitle', 'projectName',
        ntfySecret, webhookSecret,
      ];

      const deviceA = await f.pairDevice('书房A机');
      const deviceB = await f.pairDevice('客厅B机');
      const ticketA = await f.issueTicketOk(deviceA);
      const ticketB = await f.issueTicketOk(deviceB);
      const connA = await f.connectDevice(deviceA, ticketA.ticket, { nodeKey: 'study-a' });
      const connB = await f.connectDevice(deviceB, ticketB.ticket, { nodeKey: 'living-b' });
      const nodeA = connA.nodeId;
      const nodeB = connB.nodeId;
      expect(nodeA).not.toBe(nodeB);
      expect(await f.getStatus(deviceA.installId)).toMatchObject({ phase: 'active', online: true, canDispatch: true });
      expect(await f.getStatus(deviceB.installId)).toMatchObject({ phase: 'active', online: true, canDispatch: true });
      const projectA = await f.createProject({
        device: deviceA,
        socket: connA.socket,
        absPath: path.join(f.home, `dr06-study-${suffix}`),
        name: aProjectName,
      });
      const projectB = await f.createProject({
        device: deviceB,
        socket: connB.socket,
        absPath: path.join(f.home, `dr06-living-${suffix}`),
        name: bProjectName,
      });
      expect(projectA.workerNodeId).toBe(nodeA);
      expect(projectB.workerNodeId).toBe(nodeB);
      const sessionA = await f.createSession(projectA.id, { title: aSessionTitle, permissionMode: 'approval' });
      const sessionB = await f.createSession(projectB.id, { title: bSessionTitle, permissionMode: 'approval' });
      const sessionBFail = await f.createSession(projectB.id, { title: bFailTitle, permissionMode: 'approval' });

      // B 真实失败轮次产生 recent failed 组（原未读 1），之后 B 正常轮次保持活动等待审批/提问。
      const bFailRun = await startRun(f, connB.socket, sessionBFail, bFailPrompt, `dr06-bfail-${suffix}`);
      await finishRun(f, connB.socket, bFailRun, 'error');
      let bFailEventId = '';
      await vi.waitFor(
        async () => {
          const rows = await f.db.query<{ id: string }>(
            "SELECT id::text AS id FROM code_attention_events WHERE code_session_id = $1::uuid AND kind = 'failed'",
            [sessionBFail]
          );
          expect(rows[0]?.id).toBeTruthy();
          bFailEventId = rows[0]!.id;
        },
        { timeout: 6000, interval: 30 }
      );

      const dispatchFrame = (run: RunHandle): Record<string, unknown> => ({
        sessionId: run.sessionId,
        clientMsgId: run.clientMsgId,
        runId: run.runId,
        dispatchSeq: run.dispatchSeq,
        receiptStoreId: run.receiptStoreId,
      });
      const runB = await startRun(f, connB.socket, sessionB, bRunPrompt, `dr06-b-run-${suffix}`);
      expect(runB.receiptStoreId).toBe(connB.socket.receiptStoreId);
      const reqBApv = `dr06-b-apv-${randomUUID()}`;
      const reqBQ = `dr06-b-q-${randomUUID()}`;
      connB.socket.send('code.approval.requested', {
        ...dispatchFrame(runB),
        workerReqId: reqBApv,
        actionType: 'terminal_exec',
        commandText: bCmd,
        targetPath: bPath,
        scope: 'inside',
      });
      const bApproval = await waitForPendingApproval(f, sessionB, reqBApv);
      connB.socket.send('code.question.requested', {
        ...dispatchFrame(runB),
        reqId: reqBQ,
        title: bQTitle,
        questions: [{ id: 'q1', title: '选择', options: [] }],
      });
      const bQuestion = await waitForPendingQuestion(f, sessionB, reqBQ);

      const runA = await startRun(f, connA.socket, sessionA, aRunPrompt, `dr06-a-run-${suffix}`);
      expect(runA.receiptStoreId).toBe(connA.socket.receiptStoreId);
      const reqAApv = `dr06-a-apv-${randomUUID()}`;
      const reqAQ = `dr06-a-q-${randomUUID()}`;
      connA.socket.send('code.approval.requested', {
        ...dispatchFrame(runA),
        workerReqId: reqAApv,
        actionType: 'terminal_exec',
        commandText: aCmd,
        targetPath: aPath,
        scope: 'inside',
      });
      const aApproval = await waitForPendingApproval(f, sessionA, reqAApv);
      connA.socket.send('code.question.requested', {
        ...dispatchFrame(runA),
        reqId: reqAQ,
        title: aQTitle,
        questions: [{ id: 'q1', title: '选择', options: [] }],
      });
      const aQuestion = await waitForPendingQuestion(f, sessionA, reqAQ);

      await waitForApprovalNotifications(f, receiver, aApproval.id);
      await waitForApprovalNotifications(f, receiver, bApproval.id);
      await f.bundle.backupNotifier.waitForIdle();
      assertNotificationsRedacted(receiver, [aApproval.id, bApproval.id], forbiddenMarkers);
      assertNotificationChannelSecrets(receiver, ntfySecret, webhookSecret);
      expect(notificationsFor(receiver, aApproval.id)).toHaveLength(4);
      expect(notificationsFor(receiver, bApproval.id)).toHaveLength(4);

      // 基线：4 活动卡（A/B 各审批+提问）+ 1 最近失败未读；全部水位可验签、来源行未读未结。
      const baseline = await waitForAttentionCounts(f, { pendingCount: 4, unreadCount: 5, ignoredPendingCount: 0 });
      expect(baseline.db).toEqual({ pendingUnread: 4, pending: 4, ignoredPending: 0, recentUnread: 1 });
      expect(baseline.data.watermark).toBe(baseline.data.revision);
      expect(verifyListWatermark(f, baseline.data)).toBe(true);
      expect(new Set(baseline.data.pending.map((row: any) => row.id)).size).toBe(4);
      const baselineRows = await loadAttentionSourceRows(f);
      expect(baselineRows.size).toBe(5);
      const aApvEvent = findSourceEvent(baselineRows, sessionA, aApproval.id);
      const aQEvent = findSourceEvent(baselineRows, sessionA, aQuestion.id);
      const bApvEvent = findSourceEvent(baselineRows, sessionB, bApproval.id);
      const bQEvent = findSourceEvent(baselineRows, sessionB, bQuestion.id);
      const bFailEvent = baselineRows.get(bFailEventId);
      expect(bFailEvent).toMatchObject({ code_session_id: sessionBFail, kind: 'failed', source_id: null });
      for (const row of baselineRows.values()) {
        expect(row.settled_at).toBeNull();
        expect(row.read_at).toBeNull();
        expect(row.ignored_at).toBeNull();
      }
      const baselineRecent = await f.getAttention('?view=recent&limit=100');
      expect(findRecentGroup(baselineRecent, sessionBFail, 'failed')).toMatchObject({
        sourceCount: 1,
        unreadCount: 1,
        items: [expect.objectContaining({ id: bFailEventId })],
      });

      // 有效点击基线：精确命中 B 审批/提问原卡，错会话/未知引用零结果且零写。
      const clickB = await f.request('GET', `/api/v1/code/approvals?sessionId=${sessionB}&sourceId=${bApproval.id}`, undefined, f.ownerToken);
      expect(clickB.statusCode, clickB.body).toBe(200);
      expect(clickB.json().data.items).toEqual([
        expect.objectContaining({ id: bApproval.id, status: 'pending', cardClass: 'active', commandText: bCmd, targetPath: bPath }),
      ]);
      const clickBPending = await f.request('GET', `/api/v1/code/approvals?sessionId=${sessionB}&sourceId=${bApproval.id}&status=pending`, undefined, f.ownerToken);
      expect(clickBPending.json().data.items).toHaveLength(1);
      const clickBQ = await f.request('GET', `/api/v1/code/sessions/${sessionB}/questions?sourceId=${bQuestion.id}`, undefined, f.ownerToken);
      expect(clickBQ.statusCode, clickBQ.body).toBe(200);
      expect(clickBQ.json().data.items).toEqual([
        expect.objectContaining({ id: bQuestion.id, title: bQTitle, status: 'pending', cardClass: 'active' }),
      ]);
      const wrongSessionClick = await f.request('GET', `/api/v1/code/approvals?sessionId=${sessionA}&sourceId=${bApproval.id}`, undefined, f.ownerToken);
      expect(wrongSessionClick.statusCode).toBe(200);
      expect(wrongSessionClick.json().data.items).toEqual([]);
      const unknownClick = await f.request('GET', `/api/v1/code/approvals?sessionId=${sessionA}&sourceId=${randomUUID()}`, undefined, f.ownerToken);
      expect(unknownClick.json().data.items).toEqual([]);
      expect((await f.getAttention('?limit=100')).revision).toBe(baseline.data.revision);

      // 关键重叠窗：持有 A 节点授权门期间发起定向撤销（等待提交），B 在同一时间窗真实处理文本流+新审批+通知。
      const reqB2 = `dr06-b2-apv-${randomUUID()}`;
      let b2ApprovalId = '';
      let revokePromise: Promise<InjectResponse> | undefined;
      const overlapOrder: string[] = [];
      let revokeRequestedAt = 0;
      let revokeSettledAt = 0;
      let bStreamAt = 0;
      let b2RecordedAt = 0;
      let b2NotifyAt = 0;
      let revokeSettled = false;
      let bFramesAtOverlapEnd = 0;
      await withCodeNodeAuthorization(f.db, nodeA, async () => {
        overlapOrder.push('revoke_requested');
        revokeRequestedAt = Date.now();
        revokePromise = f
          .request('POST', `${DEVICES_URL}/${deviceA.installId}/revoke`, { expectedRevision: deviceA.revision }, f.ownerToken)
          .then((res) => {
            revokeSettled = true;
            revokeSettledAt = Date.now();
            overlapOrder.push('revoke_committed');
            return res;
          });
        await sleep(60);
        expect(revokeSettled).toBe(false);
        expect(overlapOrder).toEqual(['revoke_requested']);
        expect(connA.socket.ws.readyState).toBe(WebSocket.OPEN);
        expect(await f.getStatus(deviceA.installId)).toMatchObject({
          phase: 'active',
          revision: deviceA.revision,
          online: true,
          canDispatch: true,
        });
        expect(await f.getStatus(deviceB.installId)).toMatchObject({
          phase: 'active',
          online: true,
          canDispatch: true,
        });

        await sendStreamEvent(f, connB.socket, runB, { kind: 'text', content: b2StreamText });
        bStreamAt = Date.now();
        overlapOrder.push('b_stream_recorded');
        expect(revokeSettled).toBe(false);

        connB.socket.send('code.approval.requested', {
          ...dispatchFrame(runB),
          workerReqId: reqB2,
          actionType: 'terminal_exec',
          commandText: b2Cmd,
          targetPath: b2Path,
          scope: 'inside',
        });
        const b2Row = await waitForPendingApproval(f, sessionB, reqB2);
        b2ApprovalId = b2Row.id;
        b2RecordedAt = Date.now();
        overlapOrder.push('b2_approval_recorded');
        expect(revokeSettled).toBe(false);

        await waitForApprovalNotifications(f, receiver, b2ApprovalId);
        b2NotifyAt = Date.now();
        overlapOrder.push('b2_notify_sent');
        expect(revokeSettled).toBe(false);
        expect(overlapOrder).toEqual([
          'revoke_requested',
          'b_stream_recorded',
          'b2_approval_recorded',
          'b2_notify_sent',
        ]);
        expect(connA.socket.ws.readyState).toBe(WebSocket.OPEN);
        expect(await f.getStatus(deviceA.installId)).toMatchObject({
          phase: 'active',
          online: true,
          canDispatch: true,
        });
        expect(await f.getStatus(deviceB.installId)).toMatchObject({
          phase: 'active',
          online: true,
          canDispatch: true,
        });
        bFramesAtOverlapEnd = connB.socket.frames.length;
      });
      expect(revokePromise).toBeDefined();
      const revoked = await revokePromise!;
      expect(revokeSettled).toBe(true);
      expect(overlapOrder).toEqual([
        'revoke_requested',
        'b_stream_recorded',
        'b2_approval_recorded',
        'b2_notify_sent',
        'revoke_committed',
      ]);
      expect(revoked.statusCode, revoked.body).toBe(200);
      expect(revokeSettledAt).toBeGreaterThanOrEqual(b2NotifyAt);
      expect(bStreamAt).toBeGreaterThanOrEqual(revokeRequestedAt);
      expect(b2RecordedAt).toBeGreaterThanOrEqual(bStreamAt);
      expect(b2NotifyAt).toBeGreaterThanOrEqual(b2RecordedAt);
      expect(WorkerDeviceStatusSchema.parse(revoked.json().data)).toMatchObject({
        installId: deviceA.installId,
        phase: 'revoked',
        revision: deviceA.revision + 1,
        online: false,
        canDispatch: false,
        permitSequence: null,
      });
      await expect(connA.socket.closed).resolves.toMatchObject({ code: 4001 });
      expect(await f.getStatus(deviceB.installId)).toMatchObject({
        installId: deviceB.installId,
        phase: 'active',
        online: true,
        canDispatch: true,
      });

      // 撤销后计数：A 两卡结算出活动（pending 3/4->3），新增 A disconnected 与 Bfail 两条未读 recent。
      const afterRevoke = await waitForAttentionCounts(f, { pendingCount: 3, unreadCount: 5, ignoredPendingCount: 0 });
      expect(afterRevoke.db).toEqual({ pendingUnread: 3, pending: 3, ignoredPending: 0, recentUnread: 2 });
      expect(BigInt(afterRevoke.data.revision)).toBeGreaterThan(BigInt(baseline.data.revision));
      expect(afterRevoke.data.watermark).toBe(afterRevoke.data.revision);
      expect(verifyListWatermark(f, afterRevoke.data)).toBe(true);
      const revokeBroadcasts = await expectFrozenSessionBroadcasts(ownerClient, f, {
        sessionId: sessionA,
        approvalId: aApproval.id,
        questionId: aQuestion.id,
        listData: afterRevoke.data,
      });
      expect(revokeBroadcasts.attentionFrame.payload?.revision).toBe(afterRevoke.data.revision);
      expect(
        ownerClient.frames.filter((frame) =>
          (frame.type === 'code.approval.resolved' &&
            [bApproval.id, b2ApprovalId].includes(String(frame.payload?.approvalId ?? ''))) ||
          (frame.type === 'code.question.closed' && frame.payload?.questionId === bQuestion.id) ||
          (frame.type === 'code.session.status' && frame.payload?.sessionId === sessionB)
        )
      ).toEqual([]);
      expect(connB.socket.frames.slice(bFramesAtOverlapEnd)).toEqual([]);

      const afterRevokeRows = await loadAttentionSourceRows(f);
      for (const [id, before] of baselineRows) {
        const after = afterRevokeRows.get(id);
        expect(after, `事件行 ${id} 不得被删除`).toBeDefined();
        expect(after).toMatchObject({
          id: before.id,
          code_session_id: before.code_session_id,
          kind: before.kind,
          source_key: before.source_key,
          source_id: before.source_id,
          occurred_at: before.occurred_at,
        });
      }
      expect(afterRevokeRows.get(aApvEvent.id)).toMatchObject({
        settled_reason: 'source_invalid',
        read_at: null,
        ignored_at: null,
      });
      expect(afterRevokeRows.get(aApvEvent.id)?.settled_at).toBeTruthy();
      expect(afterRevokeRows.get(aQEvent.id)).toMatchObject({
        settled_reason: 'source_invalid',
        read_at: null,
        ignored_at: null,
      });
      expect(afterRevokeRows.get(aQEvent.id)?.settled_at).toBeTruthy();
      expect(afterRevokeRows.get(bApvEvent.id)).toMatchObject({ settled_at: null, read_at: null, ignored_at: null });
      expect(afterRevokeRows.get(bQEvent.id)).toMatchObject({ settled_at: null, read_at: null, ignored_at: null });
      expect(afterRevokeRows.get(bFailEventId)).toMatchObject({ settled_at: null, read_at: null, ignored_at: null });
      const b2Event = findSourceEvent(afterRevokeRows, sessionB, b2ApprovalId);
      expect(b2Event).toMatchObject({ settled_at: null, read_at: null, ignored_at: null });
      const aDisconnectedEvent = [...afterRevokeRows.values()].find(
        (row) => row.code_session_id === sessionA && row.kind === 'disconnected'
      );
      expect(aDisconnectedEvent, '撤销须记录 A disconnected 事件').toBeDefined();
      expect(aDisconnectedEvent).toMatchObject({ settled_at: null, read_at: null, ignored_at: null });
      const afterRevokeEventIds = [...afterRevokeRows.keys()].filter((id) => !baselineRows.has(id)).sort();
      expect(afterRevokeEventIds).toEqual([b2Event.id, aDisconnectedEvent!.id].sort());

      const groupsAfterRevoke = await f.getAttention('?view=recent&limit=100');
      expect(findRecentGroup(groupsAfterRevoke, sessionBFail, 'failed')).toMatchObject({
        sourceCount: 1,
        unreadCount: 1,
        items: [expect.objectContaining({ id: bFailEventId })],
      });
      expect(findRecentGroup(groupsAfterRevoke, sessionA, 'disconnected')).toMatchObject({
        sourceCount: 1,
        unreadCount: 1,
        items: [expect.objectContaining({ id: aDisconnectedEvent!.id })],
      });
      expect(groupsAfterRevoke.recent.filter((group: any) => group.sessionId === sessionA && group.kind === 'disconnected')).toHaveLength(1);

      // A 原卡回落只读历史但详情保留；B 原卡与 B2 新卡保持活动可操作。
      const aApvCard = await f.request('GET', `/api/v1/code/approvals?sessionId=${sessionA}&sourceId=${aApproval.id}`, undefined, f.ownerToken);
      expect(aApvCard.statusCode, aApvCard.body).toBe(200);
      expect(aApvCard.json().data.items).toEqual([
        expect.objectContaining({ id: aApproval.id, status: 'interrupted_offline', cardClass: 'history', commandText: aCmd, targetPath: aPath }),
      ]);
      const aApvPending = await f.request('GET', `/api/v1/code/approvals?sessionId=${sessionA}&sourceId=${aApproval.id}&status=pending`, undefined, f.ownerToken);
      expect(aApvPending.statusCode).toBe(200);
      expect(aApvPending.json().data.items).toEqual([]);
      const aQuestionCard = await f.request('GET', `/api/v1/code/sessions/${sessionA}/questions?sourceId=${aQuestion.id}`, undefined, f.ownerToken);
      expect(aQuestionCard.statusCode, aQuestionCard.body).toBe(200);
      expect(aQuestionCard.json().data.items).toEqual([
        expect.objectContaining({ id: aQuestion.id, title: aQTitle, status: 'closed', cardClass: 'history' }),
      ]);
      const aQuestionPending = await f.request('GET', `/api/v1/code/sessions/${sessionA}/questions?sourceId=${aQuestion.id}&status=pending`, undefined, f.ownerToken);
      expect(aQuestionPending.statusCode).toBe(200);
      expect(aQuestionPending.json().data.items).toEqual([]);
      const bApvCardAgain = await f.request('GET', `/api/v1/code/approvals?sessionId=${sessionB}&sourceId=${bApproval.id}`, undefined, f.ownerToken);
      expect(bApvCardAgain.json().data.items).toEqual([
        expect.objectContaining({ id: bApproval.id, status: 'pending', cardClass: 'active', commandText: bCmd, targetPath: bPath }),
      ]);
      const bQCardAgain = await f.request('GET', `/api/v1/code/sessions/${sessionB}/questions?sourceId=${bQuestion.id}`, undefined, f.ownerToken);
      expect(bQCardAgain.json().data.items).toEqual([
        expect.objectContaining({ id: bQuestion.id, title: bQTitle, status: 'pending', cardClass: 'active' }),
      ]);
      const b2Card = await f.request('GET', `/api/v1/code/approvals?sessionId=${sessionB}&sourceId=${b2ApprovalId}`, undefined, f.ownerToken);
      expect(b2Card.json().data.items).toEqual([
        expect.objectContaining({ id: b2ApprovalId, status: 'pending', cardClass: 'active', commandText: b2Cmd, targetPath: b2Path }),
      ]);

      // 旧通知/旧卡失败点击零写：A 审批与提问均已不可操作，家人依旧 403 且无正文泄露，无新帧/新版本/新行。
      const ownerFramesBeforeFailed = ownerClient.frames.length;
      const bFramesBeforeFailed = connB.socket.frames.length;
      const aFramesBeforeFailed = connA.socket.frames.length;
      const failedAApproval = await f.request('GET', `/api/v1/code/approvals?sessionId=${sessionA}&sourceId=${aApproval.id}&status=pending`, undefined, f.ownerToken);
      expect(failedAApproval.statusCode).toBe(200);
      expect(failedAApproval.json().data.items).toEqual([]);
      const failedAQ = await f.request('GET', `/api/v1/code/sessions/${sessionA}/questions?sourceId=${aQuestion.id}&status=pending`, undefined, f.ownerToken);
      expect(failedAQ.statusCode).toBe(200);
      expect(failedAQ.json().data.items).toEqual([]);
      const failedDecision = await f.request('POST', `/api/v1/code/approvals/${aApproval.id}/decision`, { decision: 'approve' }, f.ownerToken);
      expect(failedDecision.statusCode, failedDecision.body).toBe(409);
      for (const secret of [aCmd, aPath, aQTitle, bCmd, bPath, bQTitle]) {
        expect(failedDecision.body).not.toContain(secret);
      }
      const failedAnswer = await f.request('POST', `/api/v1/code/questions/${aQuestion.id}/answer`, { answers: [{ questionId: 'q1', text: 'late' }] }, f.ownerToken);
      expect(failedAnswer.statusCode, failedAnswer.body).toBe(409);
      expect(failedAnswer.body).not.toContain(aQTitle);
      expect(failedAnswer.body).not.toContain(aCmd);
      expect(failedAnswer.body).not.toContain(aPath);
      const failedWrongSessionRef = await f.request('GET', `/api/v1/code/approvals?sessionId=${sessionB}&sourceId=${aApproval.id}`, undefined, f.ownerToken);
      expect(failedWrongSessionRef.statusCode).toBe(200);
      expect(failedWrongSessionRef.json().data.items).toEqual([]);
      const failedUnknownRef = await f.request('GET', `/api/v1/code/approvals?sessionId=${sessionA}&sourceId=${randomUUID()}`, undefined, f.ownerToken);
      expect(failedUnknownRef.json().data.items).toEqual([]);
      const familyFetchApprovals = await f.request('GET', `/api/v1/code/approvals?sessionId=${sessionA}&sourceId=${aApproval.id}`, undefined, f.familyToken!);
      expect(familyFetchApprovals.statusCode).toBe(403);
      expect(familyFetchApprovals.body).not.toContain(aCmd);
      expect(familyFetchApprovals.body).not.toContain(aPath);
      expect(familyFetchApprovals.body).not.toContain(aQTitle);
      const familyFetchQuestions = await f.request('GET', `/api/v1/code/sessions/${sessionA}/questions?sourceId=${aQuestion.id}`, undefined, f.familyToken!);
      expect(familyFetchQuestions.statusCode).toBe(403);
      expect(familyFetchQuestions.body).not.toContain(aQTitle);
      const familyDecision = await f.request('POST', `/api/v1/code/approvals/${bApproval.id}/decision`, { decision: 'approve' }, f.familyToken!);
      expect(familyDecision.statusCode).toBe(403);
      expect(familyDecision.body).not.toContain(bCmd);
      expect(familyDecision.body).not.toContain(bPath);
      const familyAnswer = await f.request('POST', `/api/v1/code/questions/${bQuestion.id}/answer`, { answers: [{ questionId: 'q1', text: 'x' }] }, f.familyToken!);
      expect(familyAnswer.statusCode).toBe(403);
      expect(familyAnswer.body).not.toContain(bQTitle);

      await sleep(220);
      const failedOwnerFrames = ownerClient.frames.slice(ownerFramesBeforeFailed);
      expect(
        failedOwnerFrames.filter((frame) =>
          ['code.attention.changed', 'code.approval.resolved', 'code.approval.delivery', 'code.approval.requested', 'code.question.requested'].includes(frame.type ?? '')
        )
      ).toEqual([]);
      expect(connB.socket.frames.slice(bFramesBeforeFailed).filter((frame) => frame.type === 'code.approval_decision')).toEqual([]);
      expect(connB.socket.frames.filter((frame) => frame.type === 'code.approval_decision')).toEqual([]);
      expect(connA.socket.frames.length).toBe(aFramesBeforeFailed);
      expect((await f.getAttention('?limit=100')).revision).toBe(afterRevoke.data.revision);
      const afterFailedRows = await loadAttentionSourceRows(f);
      expect([...afterFailedRows.entries()]).toEqual([...afterRevokeRows.entries()]);
      const [aStatusAfterFailed] = await f.db.query<{ status: string }>('SELECT status FROM code_approvals WHERE id = $1::uuid', [aApproval.id]);
      expect(aStatusAfterFailed?.status).toBe('interrupted_offline');
      const [aQStatusAfterFailed] = await f.db.query<{ status: string }>('SELECT status FROM code_questions WHERE id = $1::uuid', [aQuestion.id]);
      expect(aQStatusAfterFailed?.status).toBe('closed');
      const [b2StatusAfterFailed] = await f.db.query<{ status: string }>('SELECT status FROM code_approvals WHERE id = $1::uuid', [b2ApprovalId]);
      expect(b2StatusAfterFailed?.status).toBe('pending');

      // 有效点击 B2 新卡：精确命中活动卡与敏感详情原文，错会话零结果且无写入。
      const clickB2 = await f.request('GET', `/api/v1/code/approvals?sessionId=${sessionB}&sourceId=${b2ApprovalId}`, undefined, f.ownerToken);
      expect(clickB2.statusCode, clickB2.body).toBe(200);
      expect(clickB2.json().data.items).toEqual([
        expect.objectContaining({ id: b2ApprovalId, status: 'pending', cardClass: 'active', commandText: b2Cmd, targetPath: b2Path }),
      ]);
      const clickB2Pending = await f.request('GET', `/api/v1/code/approvals?sessionId=${sessionB}&sourceId=${b2ApprovalId}&status=pending`, undefined, f.ownerToken);
      expect(clickB2Pending.json().data.items).toHaveLength(1);
      const wrongSessionB2 = await f.request('GET', `/api/v1/code/approvals?sessionId=${sessionA}&sourceId=${b2ApprovalId}`, undefined, f.ownerToken);
      expect(wrongSessionB2.json().data.items).toEqual([]);
      expect((await f.getAttention('?limit=100')).revision).toBe(afterRevoke.data.revision);

      // 来源行归属：A 会话事件仍归 A 节点、B/失败会话事件归 B 节点。
      const nodeRows = await f.db.query<{ code_session_id: string; node_id: string }>(
        `SELECT DISTINCT e.code_session_id::text AS code_session_id, p.worker_node_id::text AS node_id
           FROM code_attention_events e
           JOIN code_sessions s ON s.id = e.code_session_id
           JOIN authorized_projects p ON p.id = s.project_id
          WHERE e.owner_user_id = $1::uuid`,
        [f.ownerId]
      );
      for (const row of nodeRows) {
        expect(row.node_id, `会话 ${row.code_session_id} 来源节点归属`).toBe(row.code_session_id === sessionA ? nodeA : nodeB);
      }
      expect(new Set(nodeRows.map((row) => row.code_session_id))).toEqual(new Set([sessionA, sessionB, sessionBFail]));

      // 普通直进点击访问：固定 L=cap.watermark 与旧页 K（B_APV/B_Q/B2）；L 后新增 B3 难判不读。
      const cap = await f.capability();
      expect(cap.manualRead).toBe(true);
      expect(cap.automaticRead).toBe(true);
      expect(cap.dataEpoch).toBe(f.dataEpoch);
      expect(cap.watermark).toBe(afterRevoke.data.revision);
      expect(verifyListWatermark(f, cap)).toBe(true);
      const oldPage = await getAttentionPage(f, `?sessionId=${sessionB}&limit=100`);
      expect(oldPage.data.revision).toBe(cap.watermark);
      expect(oldPage.data.pending).toHaveLength(3);
      expect(oldPage.data.recent).toEqual([]);
      const visitKItems = kItemsFromPage(oldPage.data);
      expect(visitKItems).toHaveLength(3);
      expect(new Set(visitKItems.map((item) => item.sourceId))).toEqual(new Set([bApproval.id, bQuestion.id, b2ApprovalId]));
      expect(visitKItems.every((item) => oldPage.data.pending.some((row: any) => row.id === item.sourceEventId))).toBe(true);

      const reqB3 = `dr06-b3-apv-${randomUUID()}`;
      connB.socket.send('code.approval.requested', {
        ...dispatchFrame(runB),
        workerReqId: reqB3,
        actionType: 'terminal_exec',
        commandText: b3Cmd,
        targetPath: b3Path,
        scope: 'inside',
      });
      const b3Approval = await waitForPendingApproval(f, sessionB, reqB3);
      const afterB3 = await waitForAttentionCounts(f, { pendingCount: 4, unreadCount: 6, ignoredPendingCount: 0 });
      expect(afterB3.db).toEqual({ pendingUnread: 4, pending: 4, ignoredPending: 0, recentUnread: 2 });
      expect(BigInt(afterB3.data.revision)).toBeGreaterThan(BigInt(cap.watermark));
      const b3Event = findSourceEvent(await loadAttentionSourceRows(f), sessionB, b3Approval.id);
      expect(b3Event).toMatchObject({ read_at: null, ignored_at: null, settled_at: null });

      const prepared = await prepareVisit(f, {
        sessionId: sessionB,
        cap,
        page: oldPage,
        kItems: visitKItems,
        chunkSize: 2,
      });
      expect(prepared.lowerRevision).toBe(cap.watermark);
      expect(prepared.chunkCount).toBe(2);
      await submitVisitChunksAndSeal(f, prepared);
      const { permit, read } = await acceptAndReadVisit(f, prepared.visitId, 1);
      const outcomeByEvent = new Map<string, any>(read.perItemResult.map((item: any) => [item.sourceEventId, item]));
      const bVisitedEvents = [bApvEvent, bQEvent, b2Event];
      for (const ev of bVisitedEvents) {
        expect(outcomeByEvent.get(ev.id), `事件 ${ev.id} 可证旧项`).toMatchObject({ outcome: 'eligible', changed: true });
      }
      expect(outcomeByEvent.get(b3Event.id), 'L 后新项难判不读').toMatchObject({ outcome: 'ambiguous', changed: false });
      expect([...read.changedIds].sort()).toEqual(bVisitedEvents.map((ev) => ev.id).sort());
      const afterVisit = await waitForAttentionCounts(f, { pendingCount: 4, unreadCount: 3, ignoredPendingCount: 0 });
      expect(afterVisit.db).toEqual({ pendingUnread: 1, pending: 4, ignoredPending: 0, recentUnread: 2 });
      expect(afterVisit.data.revision).toBe(read.revision);
      expect(afterVisit.data.watermark).toBe(afterVisit.data.revision);
      expect(verifyListWatermark(f, afterVisit.data)).toBe(true);

      const afterVisitRows = await loadAttentionSourceRows(f);
      for (const ev of bVisitedEvents) {
        expect(afterVisitRows.get(ev.id)).toMatchObject({
          id: ev.id,
          code_session_id: ev.code_session_id,
          kind: ev.kind,
          source_key: ev.source_key,
          source_id: ev.source_id,
          occurred_at: ev.occurred_at,
          settled_at: null,
          ignored_at: null,
        });
        expect(afterVisitRows.get(ev.id)?.read_at, `事件 ${ev.id} 须写入 read_at`).toBeTruthy();
      }
      expect(afterVisitRows.get(b3Event.id)).toEqual(b3Event);
      expect(afterVisitRows.get(aApvEvent.id)).toMatchObject({ read_at: null, settled_reason: 'source_invalid' });
      expect(afterVisitRows.get(aQEvent.id)).toMatchObject({ read_at: null, settled_reason: 'source_invalid' });
      expect(afterVisitRows.get(aDisconnectedEvent!.id)).toMatchObject({ read_at: null, settled_at: null });
      expect(afterVisitRows.get(bFailEventId)).toMatchObject({ read_at: null, settled_at: null });
      for (const [id, before] of afterRevokeRows) {
        if (bVisitedEvents.some((ev) => ev.id === id)) continue;
        expect(afterVisitRows.get(id), `读批不得改动无关事件 ${id}`).toEqual(before);
      }

      // 读批只标已读不改卡状态：B 三卡仍活动，A 历史卡仍只读。
      const bApvAfterVisit = await f.request('GET', `/api/v1/code/approvals?sessionId=${sessionB}&sourceId=${bApproval.id}`, undefined, f.ownerToken);
      expect(bApvAfterVisit.json().data.items).toEqual([
        expect.objectContaining({ id: bApproval.id, status: 'pending', cardClass: 'active' }),
      ]);
      const b2AfterVisit = await f.request('GET', `/api/v1/code/approvals?sessionId=${sessionB}&sourceId=${b2ApprovalId}`, undefined, f.ownerToken);
      expect(b2AfterVisit.json().data.items).toEqual([
        expect.objectContaining({ id: b2ApprovalId, status: 'pending', cardClass: 'active', commandText: b2Cmd, targetPath: b2Path }),
      ]);
      const b3AfterVisit = await f.request('GET', `/api/v1/code/approvals?sessionId=${sessionB}&sourceId=${b3Approval.id}`, undefined, f.ownerToken);
      expect(b3AfterVisit.json().data.items).toEqual([
        expect.objectContaining({ id: b3Approval.id, status: 'pending', cardClass: 'active', commandText: b3Cmd, targetPath: b3Path }),
      ]);
      const bQAfterVisit = await f.request('GET', `/api/v1/code/sessions/${sessionB}/questions?sourceId=${bQuestion.id}`, undefined, f.ownerToken);
      expect(bQAfterVisit.json().data.items).toEqual([
        expect.objectContaining({ id: bQuestion.id, status: 'pending', cardClass: 'active' }),
      ]);

      // 同许可重放：返回完全相同的冻结摘要，不改行、不推进水位。
      const beforeReplayRows = await loadAttentionSourceRows(f);
      const replayRead = await f.request(
        'PATCH',
        `${ATTENTION_URL}/visits/read`,
        { visitId: prepared.visitId, batchNo: 1, commitPermit: permit },
        f.ownerToken
      );
      expect(replayRead.statusCode, replayRead.body).toBe(200);
      expect(replayRead.json().data).toEqual(read);
      const afterReplayRows = await loadAttentionSourceRows(f);
      expect([...afterReplayRows.entries()]).toEqual([...beforeReplayRows.entries()]);
      expect((await f.getAttention('?limit=100')).revision).toBe(read.revision);

      const groupsAfterVisit = await f.getAttention('?view=recent&limit=100');
      expect(findRecentGroup(groupsAfterVisit, sessionBFail, 'failed')).toMatchObject({
        sourceCount: 1,
        unreadCount: 1,
        items: [expect.objectContaining({ id: bFailEventId })],
      });
      expect(findRecentGroup(groupsAfterVisit, sessionA, 'disconnected')).toMatchObject({
        sourceCount: 1,
        unreadCount: 1,
        items: [expect.objectContaining({ id: aDisconnectedEvent!.id })],
      });

      // 决议 B2：仅向 B 节点发一条批准帧；水位/订阅帧推进，事件行 source_resolved，其余卡与组计数不变。
      const bFramesBeforeDecision = connB.socket.frames.length;
      const decided = await f.request('POST', `/api/v1/code/approvals/${b2ApprovalId}/decision`, { decision: 'approve' }, f.ownerToken);
      expect(decided.statusCode, decided.body).toBe(200);
      expect(decided.json().data).toMatchObject({ approvalId: b2ApprovalId, status: 'approved' });
      await vi.waitFor(
        () => {
          const decisions = connB.socket.frames.slice(bFramesBeforeDecision).filter(
            (frame) => frame.type === 'code.approval_decision' && frame.payload?.workerReqId === reqB2
          );
          expect(decisions).toHaveLength(1);
          expect(decisions[0]!.payload?.decision).toBe('approve');
          expect(decisions[0]!.payload?.sessionId).toBe(sessionB);
          expect(connB.socket.frames.filter((frame) => frame.type === 'code.approval_decision')).toHaveLength(1);
        },
        { timeout: 6000, interval: 25 }
      );
      expect(connA.socket.frames.filter((frame) => frame.type === 'code.approval_decision')).toEqual([]);
      const afterDecision = await waitForAttentionCounts(f, { pendingCount: 3, unreadCount: 3, ignoredPendingCount: 0 });
      expect(afterDecision.db).toEqual({ pendingUnread: 1, pending: 3, ignoredPending: 0, recentUnread: 2 });
      expect(BigInt(afterDecision.data.revision)).toBeGreaterThan(BigInt(read.revision));
      expect(afterDecision.data.watermark).toBe(afterDecision.data.revision);
      expect(verifyListWatermark(f, afterDecision.data)).toBe(true);
      const decisionFrame = await ownerClient.waitFrame(
        'code.attention.changed',
        (payload) => String(payload.revision) === afterDecision.data.revision,
        8000
      );
      expect(decisionFrame.payload?.dataEpoch).toBe(f.dataEpoch);
      expect(decisionFrame.payload?.affectedIds).toContain(b2Event.id);
      expect(verifyPayloadWatermark(f, decisionFrame.payload ?? {}, afterDecision.data.permissionGeneration)).toBe(true);

      const afterDecisionRows = await loadAttentionSourceRows(f);
      for (const [id, before] of beforeReplayRows) {
        if (id === b2Event.id) continue;
        expect(afterDecisionRows.get(id), `决议不得改动无关事件 ${id}`).toEqual(before);
      }
      expect(afterDecisionRows.get(b2Event.id)).toMatchObject({
        id: b2Event.id,
        code_session_id: b2Event.code_session_id,
        kind: b2Event.kind,
        source_key: b2Event.source_key,
        source_id: b2Event.source_id,
        occurred_at: b2Event.occurred_at,
        settled_reason: 'source_resolved',
        read_at: beforeReplayRows.get(b2Event.id)?.read_at,
        ignored_at: null,
      });
      expect(afterDecisionRows.get(b2Event.id)?.settled_at).toBeTruthy();
      expect(afterDecisionRows.get(b3Event.id)?.read_at).toBeNull();

      const b2ResolvedCard = await f.request('GET', `/api/v1/code/approvals?sessionId=${sessionB}&sourceId=${b2ApprovalId}`, undefined, f.ownerToken);
      expect(b2ResolvedCard.json().data.items).toEqual([
        expect.objectContaining({ id: b2ApprovalId, status: 'approved', cardClass: 'history' }),
      ]);
      const b2ResolvedPending = await f.request('GET', `/api/v1/code/approvals?sessionId=${sessionB}&sourceId=${b2ApprovalId}&status=pending`, undefined, f.ownerToken);
      expect(b2ResolvedPending.json().data.items).toEqual([]);
      for (const [id, cmd, pathValue] of [
        [bApproval.id, bCmd, bPath],
        [b3Approval.id, b3Cmd, b3Path],
      ] as Array<[string, string, string]>) {
        const res = await f.request('GET', `/api/v1/code/approvals?sessionId=${sessionB}&sourceId=${id}`, undefined, f.ownerToken);
        expect(res.json().data.items).toEqual([
          expect.objectContaining({ id, status: 'pending', cardClass: 'active', commandText: cmd, targetPath: pathValue }),
        ]);
      }
      const bQFinalCard = await f.request('GET', `/api/v1/code/sessions/${sessionB}/questions?sourceId=${bQuestion.id}`, undefined, f.ownerToken);
      expect(bQFinalCard.json().data.items).toEqual([
        expect.objectContaining({ id: bQuestion.id, status: 'pending', cardClass: 'active', title: bQTitle }),
      ]);

      const finalGroups = await f.getAttention('?view=recent&limit=100');
      expect(findRecentGroup(finalGroups, sessionBFail, 'failed')).toMatchObject({
        sourceCount: 1,
        unreadCount: 1,
        items: [expect.objectContaining({ id: bFailEventId })],
      });
      expect(findRecentGroup(finalGroups, sessionA, 'disconnected')).toMatchObject({
        sourceCount: 1,
        unreadCount: 1,
        items: [expect.objectContaining({ id: aDisconnectedEvent!.id })],
      });
      expect(finalGroups.recent.filter((group: any) => group.sessionId === sessionA)).toHaveLength(1);

      // 旧通知重放（已批准 B2）仍只读失败零写；最终通知 16 条全为脱敏固定摘要。
      const revisionAfterDecision = afterDecision.data.revision;
      const b2RepeatDecision = await f.request('POST', `/api/v1/code/approvals/${b2ApprovalId}/decision`, { decision: 'approve' }, f.ownerToken);
      expect(b2RepeatDecision.statusCode, b2RepeatDecision.body).toBe(409);
      await sleep(120);
      expect((await f.getAttention('?limit=100')).revision).toBe(revisionAfterDecision);
      expect([...(await loadAttentionSourceRows(f)).entries()]).toEqual([...afterDecisionRows.entries()]);

      await waitForApprovalNotifications(f, receiver, b3Approval.id);
      await f.bundle.backupNotifier.waitForIdle();
      assertNotificationsRedacted(receiver, [aApproval.id, bApproval.id, b2ApprovalId, b3Approval.id], forbiddenMarkers);
      assertNotificationChannelSecrets(receiver, ntfySecret, webhookSecret);
      expect(notificationsFor(receiver, aApproval.id)).toHaveLength(4);
      expect(notificationsFor(receiver, bApproval.id)).toHaveLength(4);
      expect(notificationsFor(receiver, b2ApprovalId)).toHaveLength(4);
      expect(notificationsFor(receiver, b3Approval.id)).toHaveLength(4);
      expect(receiver.received).toHaveLength(16);

      const familyBusinessFrames = familyClient.frames.filter((frame) =>
        ['code.attention', 'code.approval', 'code.question', 'code.session'].some((prefix) => (frame.type ?? '').startsWith(prefix))
      );
      expect(familyBusinessFrames).toEqual([]);
      const familySurface = JSON.stringify(familyClient.frames);
      for (const secret of forbiddenMarkers) {
        expect(familySurface).not.toContain(secret);
      }

      const ownerAttentionFrames = ownerClient.frames.filter((frame) => frame.type === 'code.attention.changed');
      expect(ownerAttentionFrames.length).toBeGreaterThanOrEqual(4);
      const observedRevisions = ownerAttentionFrames.map((frame) => String(frame.payload?.revision));
      expect(observedRevisions).toContain(afterRevoke.data.revision);
      expect(observedRevisions).toContain(afterDecision.data.revision);

      evidence('DR-06', {
        overlapOrder,
        overlapWindowMs: revokeSettledAt - revokeRequestedAt,
        revokeSettledAfterBWork: revokeSettledAt >= b2NotifyAt,
        baselineCounts: baseline.data.counts,
        baselineDb: baseline.db,
        baselineRevision: baseline.data.revision,
        afterRevokeCounts: afterRevoke.data.counts,
        afterRevokeDb: afterRevoke.db,
        afterRevokeRevision: afterRevoke.data.revision,
        afterVisitCounts: afterVisit.data.counts,
        afterVisitDb: afterVisit.db,
        afterVisitRevision: afterVisit.data.revision,
        afterDecisionCounts: afterDecision.data.counts,
        afterDecisionDb: afterDecision.db,
        afterDecisionRevision: afterDecision.data.revision,
        watermarksVerified: [baseline, afterRevoke, afterVisit, afterDecision].every((entry) => verifyListWatermark(f, entry.data)),
        visitLowerRevision: prepared.lowerRevision,
        visitChangedCount: read.changedIds.length,
        visitAmbiguousB3: outcomeByEvent.get(b3Event.id)?.outcome,
        sourceRowsBaseline: baselineRows.size,
        sourceRowsAfterRevoke: afterRevokeRows.size,
        sourceRowsAfterVisit: afterVisitRows.size,
        sourceRowsAfterDecision: afterDecisionRows.size,
        notificationsRedacted: receiver.received.length,
        notificationPaths: [...new Set(receiver.received.map((item) => item.path))].sort(),
        familyWsBusinessFrames: familyBusinessFrames.length,
        ownerAttentionFrames: ownerAttentionFrames.length,
      });
    } finally {
      await receiver.close();
    }
  }, 150_000);

  it('S12-SUB-logout 桌面退出登录后冻结原 sid 会话：有效主人端收到订阅/原卡/会话广播，已注销端/家人/B 不串', async () => {
    const f = await makeFixture({ desktop: true, family: true });
    const ownerWebClient = await f.connectClient(f.ownerToken, true);
    const desktopOwnerClient = await f.connectClient(f.desktop.token, true);
    const familyClient = await f.connectClient(f.familyToken!);

    // 另一桌面登录会话用于 B，确保退出仅作用于原桌面登录 sid。
    const loginB = await f.request('POST', '/api/v1/auth/login', {
      username: f.username,
      password: f.password,
      deviceType: 'desktop',
      deviceLabel: 'S12 独立 B 桌面登录',
    });
    expect(loginB.statusCode, loginB.body).toBe(200);
    const desktopBToken = loginB.json().data.accessToken as string;
    const meB = await f.request('GET', '/api/v1/auth/me', undefined, desktopBToken);
    expect(meB.statusCode).toBe(200);
    const desktopBSid = meB.json().data.sid as string;
    expect(desktopBSid).not.toBe(f.desktop.sid);

    const deviceA = await f.pairDevice('书房退出A', f.desktop.token);
    const deviceB = await f.pairDevice('客厅独立B', desktopBToken);
    const ticketA = await f.issueTicketOk(deviceA, f.desktop.token);
    const ticketB = await f.issueTicketOk(deviceB, desktopBToken);
    const connA = await f.connectDevice(deviceA, ticketA.ticket, { nodeKey: 'logout-a' });
    const connB = await f.connectDevice(deviceB, ticketB.ticket, { nodeKey: 'logout-b' });
    const projectA = await f.createProject({
      device: deviceA,
      socket: connA.socket,
      absPath: path.join(f.home, `sub-logout-a-${randomUUID().slice(0, 6)}`),
      name: 'S12 退出 A 项目',
    });
    const projectB = await f.createProject({
      device: deviceB,
      socket: connB.socket,
      absPath: path.join(f.home, `sub-logout-b-${randomUUID().slice(0, 6)}`),
      name: 'S12 退出 B 项目',
    });
    const sessionA = await f.createSession(projectA.id, { title: 'S12 退出 A 会话', permissionMode: 'approval' });
    const sessionB = await f.createSession(projectB.id, { title: 'S12 退出 B 会话', permissionMode: 'approval' });

    // A 的当前输入由网页 sid 提交、目标为 A 的桌面登录代（退出时按目标桌面 SID+登录代冻结，而非按原提交者）。
    const runA = await startRun(f, connA.socket, sessionA, 'S12-SUB-LOGOUT-A-RUN', 'sub-logout-a-run');
    const reqAApv = `sub-logout-a-apv-${randomUUID()}`;
    const reqAQ = `sub-logout-a-q-${randomUUID()}`;
    connA.socket.send('code.approval.requested', {
      ...runDispatchFrame(runA),
      workerReqId: reqAApv,
      actionType: 'terminal_exec',
      commandText: 'cmd /c S12_SUB_LOGOUT_A_CMD',
      targetPath: 'C:/S12_MATRIX/SUB_LOGOUT_A',
      scope: 'inside',
    });
    const aApproval = await waitForPendingApproval(f, sessionA, reqAApv);
    connA.socket.send('code.question.requested', {
      ...runDispatchFrame(runA),
      reqId: reqAQ,
      title: 'S12_SUB_LOGOUT_A_Q',
      questions: [{ id: 'q1', title: '选择', options: [] }],
    });
    const aQuestion = await waitForPendingQuestion(f, sessionA, reqAQ);

    const runB = await startRun(f, connB.socket, sessionB, 'S12-SUB-LOGOUT-B-RUN', 'sub-logout-b-run');
    const reqBApv = `sub-logout-b-apv-${randomUUID()}`;
    const reqBQ = `sub-logout-b-q-${randomUUID()}`;
    connB.socket.send('code.approval.requested', {
      ...runDispatchFrame(runB),
      workerReqId: reqBApv,
      actionType: 'terminal_exec',
      commandText: 'cmd /c S12_SUB_LOGOUT_B_CMD',
      targetPath: 'C:/S12_MATRIX/SUB_LOGOUT_B',
      scope: 'inside',
    });
    const bApproval = await waitForPendingApproval(f, sessionB, reqBApv);
    connB.socket.send('code.question.requested', {
      ...runDispatchFrame(runB),
      reqId: reqBQ,
      title: 'S12_SUB_LOGOUT_B_Q',
      questions: [{ id: 'q1', title: '选择', options: [] }],
    });
    const bQuestion = await waitForPendingQuestion(f, sessionB, reqBQ);
    const baseline = await waitForAttentionCounts(f, { pendingCount: 4, unreadCount: 4, ignoredPendingCount: 0 });
    expect(baseline.db).toEqual({ pendingUnread: 4, pending: 4, ignoredPending: 0, recentUnread: 0 });
    await ownerWebClient.waitFrame(
      'code.attention.changed',
      (payload) => String(payload.revision) === baseline.data.revision,
      8000
    );

    const desktopFramesBeforeLogout = desktopOwnerClient.frames.length;
    const familyFramesBeforeLogout = familyClient.frames.length;
    const bFramesBeforeLogout = connB.socket.frames.length;
    const logout = await f.request('POST', '/api/v1/auth/logout', { refreshToken: f.desktop.refreshToken });
    expect(logout.statusCode, logout.body).toBe(200);

    await expect(connA.socket.closed).resolves.toMatchObject({ code: 4001 });
    expect(await f.getStatus(deviceA.installId)).toMatchObject({ phase: 'active', online: false, connectionId: null });
    expect(await f.getStatus(deviceB.installId)).toMatchObject({ phase: 'active', online: true, canDispatch: true });
    expect((await f.request('GET', '/api/v1/auth/me', undefined, f.desktop.token)).statusCode).toBe(401);
    expect((await f.request('GET', '/api/v1/auth/me', undefined, f.ownerToken)).statusCode).toBe(200);

    const afterLogout = await waitForAttentionCounts(f, { pendingCount: 2, unreadCount: 3, ignoredPendingCount: 0 });
    expect(afterLogout.db).toEqual({ pendingUnread: 2, pending: 2, ignoredPending: 0, recentUnread: 1 });
    expect(BigInt(afterLogout.data.revision)).toBeGreaterThan(BigInt(baseline.data.revision));
    expect(afterLogout.data.watermark).toBe(afterLogout.data.revision);
    expect(verifyListWatermark(f, afterLogout.data)).toBe(true);
    await expectFrozenSessionBroadcasts(ownerWebClient, f, {
      sessionId: sessionA,
      approvalId: aApproval.id,
      questionId: aQuestion.id,
      listData: afterLogout.data,
    });
    expect(
      ownerWebClient.frames.filter((frame) =>
        (frame.type === 'code.approval.resolved' && frame.payload?.approvalId === bApproval.id) ||
        (frame.type === 'code.question.closed' && frame.payload?.questionId === bQuestion.id) ||
        (frame.type === 'code.session.status' && frame.payload?.sessionId === sessionB)
      )
    ).toEqual([]);

    // 已注销桌面连接先收 session.revoked 后被摘除，不能再收到冻结相关业务帧。
    await desktopOwnerClient.waitFrame('session.revoked', undefined, 4000);
    await vi.waitFor(() => expect(desktopOwnerClient.ws.readyState).toBeGreaterThanOrEqual(2), {
      timeout: 4000,
      interval: 20,
    });
    expect(desktopOwnerClient.frames.slice(desktopFramesBeforeLogout).map((frame) => frame.type)).toEqual(['session.revoked']);
    expect(familyClient.frames.slice(familyFramesBeforeLogout)).toEqual([]);
    expect(connB.socket.frames.slice(bFramesBeforeLogout)).toEqual([]);

    const aApvCard = await f.request('GET', `/api/v1/code/approvals?sessionId=${sessionA}&sourceId=${aApproval.id}`, undefined, f.ownerToken);
    expect(aApvCard.json().data.items).toEqual([
      expect.objectContaining({ id: aApproval.id, status: 'interrupted_offline', cardClass: 'history' }),
    ]);
    const aQCard = await f.request('GET', `/api/v1/code/sessions/${sessionA}/questions?sourceId=${aQuestion.id}`, undefined, f.ownerToken);
    expect(aQCard.json().data.items).toEqual([
      expect.objectContaining({ id: aQuestion.id, status: 'closed', cardClass: 'history' }),
    ]);
    const bApvCard = await f.request('GET', `/api/v1/code/approvals?sessionId=${sessionB}&sourceId=${bApproval.id}`, undefined, f.ownerToken);
    expect(bApvCard.json().data.items).toEqual([
      expect.objectContaining({ id: bApproval.id, status: 'pending', cardClass: 'active' }),
    ]);
    const bQCard = await f.request('GET', `/api/v1/code/sessions/${sessionB}/questions?sourceId=${bQuestion.id}`, undefined, f.ownerToken);
    expect(bQCard.json().data.items).toEqual([
      expect.objectContaining({ id: bQuestion.id, status: 'pending', cardClass: 'active' }),
    ]);
    const rows = await loadAttentionSourceRows(f);
    expect(findSourceEvent(rows, sessionA, aApproval.id)).toMatchObject({ settled_reason: 'source_invalid', read_at: null });
    expect(findSourceEvent(rows, sessionA, aQuestion.id)).toMatchObject({ settled_reason: 'source_invalid', read_at: null });
    const aDisconnected = [...rows.values()].filter((row) => row.code_session_id === sessionA && row.kind === 'disconnected');
    expect(aDisconnected).toHaveLength(1);
    expect(aDisconnected[0]).toMatchObject({ settled_at: null, read_at: null });
    expect(findSourceEvent(rows, sessionB, bApproval.id)).toMatchObject({ settled_at: null, read_at: null });
    expect(findSourceEvent(rows, sessionB, bQuestion.id)).toMatchObject({ settled_at: null, read_at: null });
    const groups = await f.getAttention('?view=recent&limit=100');
    expect(findRecentGroup(groups, sessionA, 'disconnected')).toMatchObject({ sourceCount: 1, unreadCount: 1 });
    expect(groups.recent.filter((group: any) => group.sessionId === sessionB)).toEqual([]);
    evidence('S12-SUB-logout', {
      afterLogoutCounts: afterLogout.data.counts,
      afterLogoutDb: afterLogout.db,
      ownerWebBroadcasts: ['code.attention.changed', 'code.approval.resolved', 'code.question.closed', 'code.session.status'],
      desktopFramesAfterLogout: desktopOwnerClient.frames.slice(desktopFramesBeforeLogout).map((frame) => frame.type),
      familyFramesAfterLogout: familyClient.frames.slice(familyFramesBeforeLogout).length,
      bFramesAfterLogout: connB.socket.frames.slice(bFramesBeforeLogout).length,
      bStillOnline: true,
      desktopBSidDistinct: desktopBSid !== f.desktop.sid,
    });
  }, 90_000);

  it('S12-SUB-permit 执行许可到期冻结原 sid 会话：有效主人端收到订阅/原卡/会话广播，家人/B 不串', async () => {
    // 错开 4 秒（短于 5 秒续期窗口，避免推进时钟时 A 被提前续期），B 的本代许可到期晚于 A。
    const PERMIT_STAGGER_MS = 4000;
    let now = Date.now();
    const f = await makeFixture({ desktop: true, family: true, clock: () => now });
    const ownerClient = await f.connectClient(f.ownerToken, true);
    const familyClient = await f.connectClient(f.familyToken!);

    const deviceA = await f.pairDevice('书房许可A');
    const ticketA = await f.issueTicketOk(deviceA, f.desktop.token);
    const connA = await f.connectDevice(deviceA, ticketA.ticket, { nodeKey: 'permit-a' });
    const projectA = await f.createProject({
      device: deviceA,
      socket: connA.socket,
      absPath: path.join(f.home, `sub-permit-a-${randomUUID().slice(0, 6)}`),
      name: 'S12 许可 A 项目',
    });
    const sessionA = await f.createSession(projectA.id, { title: 'S12 许可 A 会话', permissionMode: 'approval' });
    // A 的任务由网页主人 sid 提交、目标为 A 的桌面登录代（到期时按目标桌面 SID+登录代冻结，而非按原提交者）。
    const runA = await startRun(f, connA.socket, sessionA, 'S12-SUB-PERMIT-A-RUN', 'sub-permit-a-run');
    const reqAApv = `sub-permit-a-apv-${randomUUID()}`;
    const reqAQ = `sub-permit-a-q-${randomUUID()}`;
    connA.socket.send('code.approval.requested', {
      ...runDispatchFrame(runA),
      workerReqId: reqAApv,
      actionType: 'terminal_exec',
      commandText: 'cmd /c S12_SUB_PERMIT_A_CMD',
      targetPath: 'C:/S12_MATRIX/SUB_PERMIT_A',
      scope: 'inside',
    });
    const aApproval = await waitForPendingApproval(f, sessionA, reqAApv);
    connA.socket.send('code.question.requested', {
      ...runDispatchFrame(runA),
      reqId: reqAQ,
      title: 'S12_SUB_PERMIT_A_Q',
      questions: [{ id: 'q1', title: '选择', options: [] }],
    });
    const aQuestion = await waitForPendingQuestion(f, sessionA, reqAQ);

    // B 使用独立桌面登录并真实完成本代许可确认；错开时钟，使 A 到期时 B 仍在本代许可有效期内。
    const loginB = await f.request('POST', '/api/v1/auth/login', {
      username: f.username,
      password: f.password,
      deviceType: 'desktop',
      deviceLabel: 'S12 许可独立 B 桌面登录',
    });
    expect(loginB.statusCode, loginB.body).toBe(200);
    const desktopBToken = loginB.json().data.accessToken as string;
    const meB = await f.request('GET', '/api/v1/auth/me', undefined, desktopBToken);
    expect(meB.statusCode, meB.body).toBe(200);
    const desktopBSid = meB.json().data.sid as string;
    expect(desktopBSid).not.toBe(f.desktop.sid);
    now += PERMIT_STAGGER_MS;
    const deviceB = await f.pairDevice('客厅许可B', desktopBToken);
    const ticketB = await f.issueTicketOk(deviceB, desktopBToken);
    const connB = await f.connectDevice(deviceB, ticketB.ticket, { nodeKey: 'permit-b' });
    const projectB = await f.createProject({
      device: deviceB,
      socket: connB.socket,
      absPath: path.join(f.home, `sub-permit-b-${randomUUID().slice(0, 6)}`),
      name: 'S12 许可 B 项目',
    });
    const sessionB = await f.createSession(projectB.id, { title: 'S12 许可 B 会话', permissionMode: 'approval' });
    // B 的任务同样由网页主人 sid 提交到 B 的独立桌面登录代，不受 A 的许可失效影响。
    const runB = await startRun(f, connB.socket, sessionB, 'S12-SUB-PERMIT-B-RUN', 'sub-permit-b-run');
    const reqBApv = `sub-permit-b-apv-${randomUUID()}`;
    const reqBQ = `sub-permit-b-q-${randomUUID()}`;
    connB.socket.send('code.approval.requested', {
      ...runDispatchFrame(runB),
      workerReqId: reqBApv,
      actionType: 'terminal_exec',
      commandText: 'cmd /c S12_SUB_PERMIT_B_CMD',
      targetPath: 'C:/S12_MATRIX/SUB_PERMIT_B',
      scope: 'inside',
    });
    const bApproval = await waitForPendingApproval(f, sessionB, reqBApv);
    connB.socket.send('code.question.requested', {
      ...runDispatchFrame(runB),
      reqId: reqBQ,
      title: 'S12_SUB_PERMIT_B_Q',
      questions: [{ id: 'q1', title: '选择', options: [] }],
    });
    const bQuestion = await waitForPendingQuestion(f, sessionB, reqBQ);
    const baseline = await waitForAttentionCounts(f, { pendingCount: 4, unreadCount: 4, ignoredPendingCount: 0 });
    expect(baseline.db).toEqual({ pendingUnread: 4, pending: 4, ignoredPending: 0, recentUnread: 0 });
    await ownerClient.waitFrame(
      'code.attention.changed',
      (payload) => String(payload.revision) === baseline.data.revision,
      8000
    );

    const familyFramesBeforeExpiry = familyClient.frames.length;
    const bFramesBeforeExpiry = connB.socket.frames.length;
    // 仅推进到 A 到期之后（t0+TTL+1）；B 在 t0+4s 确认，仍处于本代许可有效期内。
    now += WORKER_EXECUTION_PERMIT_TTL_MS + 1 - PERMIT_STAGGER_MS;
    expect(await f.getStatus(deviceA.installId)).toMatchObject({
      phase: 'active',
      online: false,
      canDispatch: false,
      permitSequence: null,
    });
    await expect(connA.socket.closed).resolves.toMatchObject({ code: 4001 });
    const statusBAfterExpiry = await f.getStatus(deviceB.installId);
    expect(statusBAfterExpiry).toMatchObject({
      phase: 'active',
      online: true,
      canDispatch: true,
    });
    expect(statusBAfterExpiry.permitSequence).toBeGreaterThanOrEqual(1);

    const afterPermit = await waitForAttentionCounts(f, { pendingCount: 2, unreadCount: 3, ignoredPendingCount: 0 });
    expect(afterPermit.db).toEqual({ pendingUnread: 2, pending: 2, ignoredPending: 0, recentUnread: 1 });
    expect(BigInt(afterPermit.data.revision)).toBeGreaterThan(BigInt(baseline.data.revision));
    expect(afterPermit.data.watermark).toBe(afterPermit.data.revision);
    expect(verifyListWatermark(f, afterPermit.data)).toBe(true);
    await expectFrozenSessionBroadcasts(ownerClient, f, {
      sessionId: sessionA,
      approvalId: aApproval.id,
      questionId: aQuestion.id,
      listData: afterPermit.data,
    });
    expect(
      ownerClient.frames.filter((frame) =>
        (frame.type === 'code.approval.resolved' && frame.payload?.approvalId === bApproval.id) ||
        (frame.type === 'code.question.closed' && frame.payload?.questionId === bQuestion.id) ||
        (frame.type === 'code.session.status' && frame.payload?.sessionId === sessionB)
      )
    ).toEqual([]);
    expect(familyClient.frames.slice(familyFramesBeforeExpiry)).toEqual([]);
    // B 的许可续期挑战属于协议帧；到期隔离不得向 B 发送任何业务/派发帧。
    const bBusinessFramesAfterExpiry = connB.socket.frames
      .slice(bFramesBeforeExpiry)
      .filter((frame) => !String(frame.type ?? '').startsWith('worker.permit_'));
    expect(bBusinessFramesAfterExpiry).toEqual([]);

    const aApvCard = await f.request('GET', `/api/v1/code/approvals?sessionId=${sessionA}&sourceId=${aApproval.id}`, undefined, f.ownerToken);
    expect(aApvCard.json().data.items).toEqual([
      expect.objectContaining({ id: aApproval.id, status: 'interrupted_offline', cardClass: 'history' }),
    ]);
    const aQCard = await f.request('GET', `/api/v1/code/sessions/${sessionA}/questions?sourceId=${aQuestion.id}`, undefined, f.ownerToken);
    expect(aQCard.json().data.items).toEqual([
      expect.objectContaining({ id: aQuestion.id, status: 'closed', cardClass: 'history' }),
    ]);
    const bApvCard = await f.request('GET', `/api/v1/code/approvals?sessionId=${sessionB}&sourceId=${bApproval.id}`, undefined, f.ownerToken);
    expect(bApvCard.json().data.items).toEqual([
      expect.objectContaining({ id: bApproval.id, status: 'pending', cardClass: 'active' }),
    ]);
    const bQCard = await f.request('GET', `/api/v1/code/sessions/${sessionB}/questions?sourceId=${bQuestion.id}`, undefined, f.ownerToken);
    expect(bQCard.json().data.items).toEqual([
      expect.objectContaining({ id: bQuestion.id, status: 'pending', cardClass: 'active' }),
    ]);
    const rows = await loadAttentionSourceRows(f);
    expect(findSourceEvent(rows, sessionA, aApproval.id)).toMatchObject({ settled_reason: 'source_invalid', read_at: null });
    expect(findSourceEvent(rows, sessionA, aQuestion.id)).toMatchObject({ settled_reason: 'source_invalid', read_at: null });
    const aDisconnected = [...rows.values()].filter((row) => row.code_session_id === sessionA && row.kind === 'disconnected');
    expect(aDisconnected).toHaveLength(1);
    expect(findSourceEvent(rows, sessionB, bApproval.id)).toMatchObject({ settled_at: null, read_at: null });
    expect(findSourceEvent(rows, sessionB, bQuestion.id)).toMatchObject({ settled_at: null, read_at: null });
    const groups = await f.getAttention('?view=recent&limit=100');
    expect(findRecentGroup(groups, sessionA, 'disconnected')).toMatchObject({ sourceCount: 1, unreadCount: 1 });
    expect(groups.recent.filter((group: any) => group.sessionId === sessionB)).toEqual([]);
    evidence('S12-SUB-permit', {
      afterPermitCounts: afterPermit.data.counts,
      afterPermitDb: afterPermit.db,
      aPermitTtlMs: WORKER_EXECUTION_PERMIT_TTL_MS,
      permitStaggerMs: PERMIT_STAGGER_MS,
      bPermitCapable: true,
      bPermitSequenceAfterExpiry: statusBAfterExpiry.permitSequence,
      bDesktopSidDistinct: desktopBSid !== f.desktop.sid,
      ownerBroadcasts: ['code.attention.changed', 'code.approval.resolved', 'code.question.closed', 'code.session.status'],
      familyFramesAfterExpiry: familyClient.frames.slice(familyFramesBeforeExpiry).length,
      bBusinessFramesAfterExpiry: bBusinessFramesAfterExpiry.length,
      bPermitProtocolFramesAfterExpiry: connB.socket.frames
        .slice(bFramesBeforeExpiry)
        .filter((frame) => String(frame.type ?? '').startsWith('worker.permit_')).length,
      bStillOnline: true,
    });
  }, 90_000);

  it('S12-SUB-legacy 未声明执行许可的桌面票连接仅允许连接/查询：零派发/零可执行 RPC 帧，独立 CLI 正对照，错误协议版本拒绝', async () => {
    const f = await makeFixture({ desktop: true });
    const cli = await f.connectCli('legacy-cli-pc');
    // 独立 CLI 正对照的项目/会话在仅有 CLI 目标时先行登记（多目标并存后缺 installId 必须选择目标）。
    const cliProject = await f.createProject({
      socket: cli.socket,
      absPath: path.join(f.home, `legacy-cli-${randomUUID().slice(0, 6)}`),
      name: 'CLI 兼容项目',
    });
    const cliSession = await f.createSession(cliProject.id, { title: 'CLI 兼容会话' });
    const device = await f.pairDevice('旧桌面只查询');
    // 先用真实许可连接建好项目/会话并落一次登录代，再断开并以未声明执行许可的旧桌面连接重连。
    const setupTicket = await f.issueTicketOk(device);
    const setupConn = await f.connectDevice(device, setupTicket.ticket, { nodeKey: 'legacy-desktop' });
    const project = await f.createProject({
      device,
      socket: setupConn.socket,
      absPath: path.join(f.home, `legacy-${randomUUID().slice(0, 6)}`),
      name: '旧桌面项目',
    });
    const session = await f.createSession(project.id, { title: '旧桌面会话', permissionMode: 'approval' });
    await runDirect(f, setupConn.socket, session, 'LEGACY-PERMIT-SETUP-RUN', 'legacy-setup-1');
    await setupConn.socket.close();
    await vi.waitFor(
      () => expect(f.bundle.workerHub.captureCodeDispatchConnectionForNode(setupConn.nodeId)).toBeNull(),
      { timeout: 6000, interval: 20 }
    );

    const ticket = await f.issueTicketOk(device);
    const conn = await f.connectDevice(device, ticket.ticket, {
      nodeKey: 'legacy-desktop',
      permit: false,
      expectCanDispatch: false,
    });
    expect(conn.nodeId).toBe(setupConn.nodeId);
    const legacyStatus = await f.getStatus(device.installId);
    expect(legacyStatus).toMatchObject({
      phase: 'active',
      online: true,
      canDispatch: false,
      permitSequence: null,
    });
    // 登记后旧桌面不得收到许可挑战、派发或目录授予帧。
    expect(conn.socket.frames.filter((frame) => frame.type !== 'worker.registered')).toEqual([]);
    expect(f.bundle.workerHub.captureCodeDispatchConnectionForNode(conn.nodeId)).toBeNull();
    expect(f.bundle.workerHub.captureCodeControlConnectionForNode(conn.nodeId)).not.toBeNull();
    expect(f.bundle.workerHub.isRunDispatchReadyForNode(conn.nodeId)).toBe(false);

    // 只读查询 RPC 仍可用（连接/查询兼容），但不产生任何派发帧。
    const legacyFramesBeforeQuery = conn.socket.frames.length;
    await f.bundle.workerHub.callWorkerRpcForNode(conn.nodeId, 'workflow.state', {});
    const queryFrames = conn.socket.frames.slice(legacyFramesBeforeQuery);
    expect(
      queryFrames.filter((frame) => frame.type === 'rpc.request' && frame.method === 'workflow.state')
    ).toHaveLength(1);
    const framesAfterQuery = conn.socket.frames.length;

    // 旧桌面新建项目也不得收到目录授予 RPC；直发/队列/可执行 RPC 全部拒绝且零出帧。
    await f.createProject({
      device,
      socket: conn.socket,
      absPath: path.join(f.home, `legacy-extra-${randomUUID().slice(0, 6)}`),
      name: '旧桌面追加项目',
      waitDir: false,
    });
    const direct = await f.sendMessage(session, 'LEGACY-DIRECT-REFUSED', 'legacy-direct-1');
    expect(direct.statusCode, direct.body).toBe(409);
    const queued = await f.sendQueue(session, 'LEGACY-QUEUED-NOT-DISPATCHED', 'legacy-queue-1');
    expect(queued.statusCode, queued.body).toBe(201);
    await expect(
      f.bundle.workerHub.callWorkerRpcForNode(conn.nodeId, 'code.fork_session', {})
    ).rejects.toMatchObject({
      statusCode: 409,
      code: WORKER_DEVICE_ERROR_CODES.WORKER_DEVICE_PERMIT_REQUIRED,
    });
    // 即使触发队列补派扫描也不得向旧桌面发送任何业务/可执行帧或目录授予。
    await f.bundle.workerHub.hooks.onWorkerDispatchReady?.();
    await sleep(200);
    const afterQueryFrames = conn.socket.frames.slice(framesAfterQuery);
    expect(afterQueryFrames).toEqual([]);
    expect(conn.socket.dirs).toEqual([]);
    expect(conn.socket.frames.some((frame) => String(frame.type ?? '').startsWith('worker.permit_'))).toBe(false);
    expect(conn.socket.frames.filter((frame) => frame.type === 'code.run_turn')).toEqual([]);
    const queueRow = await f.db.query<{ status: string }>(
      `SELECT status FROM code_send_queue WHERE code_session_id = $1::uuid AND client_msg_id = $2`,
      [session, 'legacy-queue-1']
    );
    expect(queueRow[0]?.status).toBe('queued');

    // 独立 CLI 通道保持兼容正对照：同一时间同 Hub 正常接活并执行。
    const cliRun = await runDirect(
      f,
      cli.socket,
      cliSession,
      `LEGACY-CLI-POSITIVE-${randomUUID()}`,
      'legacy-cli-1'
    );
    expect(cliRun.frame.payload?.prompt).toContain('LEGACY-CLI-POSITIVE-');

    // 声明但不受支持的执行许可协议版本仍须在登记前明确拒绝并关闭。
    const badDevice = await f.pairDevice('错误协议桌面');
    const badTicket = await f.issueTicketOk(badDevice);
    const badSocket = await f.openSocket(
      { [WORKER_DEVICE_TICKET_HEADER]: badTicket.ticket },
      { autoPermit: false }
    );
    badSocket.send('worker.hello', {
      installId: badDevice.installId,
      nodeKey: 'bad-protocol-desktop',
      hostname: badDevice.hostname,
      platform: 'win32',
      agents: { codex: { ready: true } },
      authorizedDirs: [],
      authorizationSync: 3,
      dispatchProtocol: 1,
      receiptStoreId: randomUUID(),
      contextProtocol: 1,
      executionPermit: WORKER_DEVICE_EXECUTION_PERMIT_PROTOCOL + 1,
    });
    const badError = await badSocket.waitFrame('worker.error');
    expect(badError.payload?.code).toBe(WORKER_DEVICE_ERROR_CODES.WORKER_DEVICE_PERMIT_UNSUPPORTED);
    await expect(badSocket.closed).resolves.toMatchObject({ code: 4001 });
    expect(badSocket.frames.some((frame) => frame.type === 'worker.registered')).toBe(false);
    expect(await f.getStatus(badDevice.installId)).toMatchObject({ online: false });
    evidence('S12-SUB-legacy', {
      legacyOnline: legacyStatus.online,
      legacyCanDispatch: legacyStatus.canDispatch,
      legacyPermitSequence: legacyStatus.permitSequence,
      legacyQueryRpcFrames: 1,
      legacyAfterQueryFrames: afterQueryFrames.length,
      legacyQueuedStatus: queued.statusCode,
      legacyQueueRowStatus: queueRow[0]?.status,
      legacyDirectStatus: direct.statusCode,
      cliPositiveExecuted: true,
      unsupportedProtocolCode: badError.payload?.code,
    });
  }, 90_000);

  it.runIf(hasPostgres)('S12-ENG03 同节点两会话冻结部分失败：第一笔提交后第二笔回滚仍发布第一笔通知，失效 SID 零业务帧', async () => {
    const f = await makeFixture({ desktop: true, family: true });
    const ownerClient = await f.connectClient(f.ownerToken, true);
    const desktopOwnerClient = await f.connectClient(f.desktop.token, true);
    const familyClient = await f.connectClient(f.familyToken!);
    const deviceA = await f.pairDevice('书房部分失败A');
    const ticketA = await f.issueTicketOk(deviceA, f.desktop.token);
    const connA = await f.connectDevice(deviceA, ticketA.ticket, { nodeKey: 'eng03-a' });
    const projectA = await f.createProject({
      device: deviceA,
      socket: connA.socket,
      absPath: path.join(f.home, `eng03-${randomUUID().slice(0, 6)}`),
      name: 'S12 ENG03 项目',
    });
    const session1 = await f.createSession(projectA.id, { title: 'S12 ENG03 会话1', permissionMode: 'approval' });
    const session2 = await f.createSession(projectA.id, { title: 'S12 ENG03 会话2', permissionMode: 'approval' });
    const [firstSession, secondSession] = [session1, session2].sort() as [string, string];
    const startFor = async (sessionId: string, tag: string) => {
      // 两会话均由原桌面 sid 提交：旧实现会先提交第一笔再在第二笔失败时丢失首笔已提交快照。
      const run = await startRun(
        f,
        connA.socket,
        sessionId,
        `S12-ENG03-${tag}`,
        `eng03-${tag}`,
        f.desktop.token
      );
      const apvReq = `eng03-apv-${tag}-${randomUUID()}`;
      const qReq = `eng03-q-${tag}-${randomUUID()}`;
      connA.socket.send('code.approval.requested', {
        ...runDispatchFrame(run),
        workerReqId: apvReq,
        actionType: 'terminal_exec',
        commandText: `cmd /c S12_ENG03_${tag}`,
        targetPath: `C:/S12_ENG03/${tag}`,
        scope: 'inside',
      });
      const approval = await waitForPendingApproval(f, sessionId, apvReq);
      connA.socket.send('code.question.requested', {
        ...runDispatchFrame(run),
        reqId: qReq,
        title: `S12_ENG03_${tag}`,
        questions: [{ id: 'q1', title: '选择', options: [] }],
      });
      const question = await waitForPendingQuestion(f, sessionId, qReq);
      return { run, approval, question };
    };
    const first = await startFor(firstSession, 'FIRST');
    const second = await startFor(secondSession, 'SECOND');
    const baseline = await waitForAttentionCounts(f, { pendingCount: 4, unreadCount: 4, ignoredPendingCount: 0 });
    expect(baseline.db).toEqual({ pendingUnread: 4, pending: 4, ignoredPending: 0, recentUnread: 0 });
    await ownerClient.waitFrame(
      'code.attention.changed',
      (payload) => String(payload.revision) === baseline.data.revision,
      8000
    );

    const secondId = secondSession.toLowerCase();
    const desktopFramesBeforeLogout = desktopOwnerClient.frames.length;
    const familyFramesBeforeLogout = familyClient.frames.length;
    try {
      await f.db.query(
        `CREATE OR REPLACE FUNCTION s12_eng03_fail_second_freeze() RETURNS trigger AS $$
         BEGIN
           IF NEW.id::text = '${secondId}' THEN
             RAISE EXCEPTION 'S12_ENG03_INJECTED_FREEZE_FAILURE';
           END IF;
           RETURN NEW;
         END
         $$ LANGUAGE plpgsql`
      );
      await f.db.query(
        `CREATE TRIGGER s12_eng03_fail_second_freeze_trg
           BEFORE UPDATE OF status ON code_sessions
           FOR EACH ROW EXECUTE FUNCTION s12_eng03_fail_second_freeze()`
      );
      const logout = await f.request('POST', '/api/v1/auth/logout', { refreshToken: f.desktop.refreshToken });
      expect(logout.statusCode, logout.body).toBe(200);
      await expect(connA.socket.closed).resolves.toMatchObject({ code: 4001 });
      expect(await f.getStatus(deviceA.installId)).toMatchObject({
        phase: 'active',
        online: false,
        connectionId: null,
      });
      expect((await f.request('GET', '/api/v1/auth/me', undefined, f.desktop.token)).statusCode).toBe(401);

      const afterFailure = await waitForAttentionCounts(f, { pendingCount: 2, unreadCount: 3, ignoredPendingCount: 0 });
      expect(afterFailure.db).toEqual({ pendingUnread: 2, pending: 2, ignoredPending: 0, recentUnread: 1 });
      await expectFrozenSessionBroadcasts(ownerClient, f, {
        sessionId: firstSession,
        approvalId: first.approval.id,
        questionId: first.question.id,
        listData: afterFailure.data,
      });
      expect(
        ownerClient.frames.filter(
          (frame) =>
            (frame.type === 'code.approval.resolved' && frame.payload?.approvalId === second.approval.id) ||
            (frame.type === 'code.question.closed' && frame.payload?.questionId === second.question.id) ||
            (frame.type === 'code.session.status' && frame.payload?.sessionId === secondSession)
        )
      ).toEqual([]);

      await desktopOwnerClient.waitFrame('session.revoked', undefined, 4000);
      await vi.waitFor(() => expect(desktopOwnerClient.ws.readyState).toBeGreaterThanOrEqual(2), {
        timeout: 4000,
        interval: 20,
      });
      expect(desktopOwnerClient.frames.slice(desktopFramesBeforeLogout).map((frame) => frame.type)).toEqual(['session.revoked']);
      expect(familyClient.frames.slice(familyFramesBeforeLogout)).toEqual([]);

      const firstState = await f.db.query<Record<string, unknown>>(
        `SELECT status, dispatch_stop_epoch::text AS dispatch_stop_epoch,
                active_dispatch_client_msg_id, active_run_id, dispatch_stop_run_id
           FROM code_sessions WHERE id = $1::uuid`,
        [firstSession]
      );
      expect(firstState[0]).toMatchObject({
        status: 'interrupted_offline',
        dispatch_stop_epoch: '1',
        active_dispatch_client_msg_id: null,
        active_run_id: null,
        dispatch_stop_run_id: first.run.runId,
      });
      const firstMsg = await f.db.query<Record<string, unknown>>(
        `SELECT dispatch_close_reason FROM code_messages WHERE code_session_id = $1::uuid AND client_msg_id = $2`,
        [firstSession, first.run.clientMsgId]
      );
      expect(firstMsg[0]).toMatchObject({ dispatch_close_reason: 'interrupted' });
      expect((await f.db.query('SELECT status FROM code_approvals WHERE id = $1::uuid', [first.approval.id]))[0]).toMatchObject({
        status: 'interrupted_offline',
      });
      expect((await f.db.query('SELECT status, closed_reason FROM code_questions WHERE id = $1::uuid', [first.question.id]))[0]).toMatchObject({
        status: 'closed',
        closed_reason: '设备授权已失效，提问失效',
      });

      // 第二笔事务失败已整体回滚：会话仍运行、审批/提问仍待处理、消息未关闭。
      const secondState = await f.db.query<Record<string, unknown>>(
        `SELECT status, dispatch_stop_epoch::text AS dispatch_stop_epoch,
                active_dispatch_client_msg_id, active_run_id, dispatch_stop_run_id
           FROM code_sessions WHERE id = $1::uuid`,
        [secondSession]
      );
      expect(secondState[0]).toMatchObject({
        status: 'waiting_approval',
        active_dispatch_client_msg_id: second.run.clientMsgId,
        active_run_id: second.run.runId,
      });
      expect(secondState[0]?.dispatch_stop_run_id ?? null).toBeNull();
      const secondMsg = await f.db.query<Record<string, unknown>>(
        `SELECT dispatch_close_reason FROM code_messages WHERE code_session_id = $1::uuid AND client_msg_id = $2`,
        [secondSession, second.run.clientMsgId]
      );
      expect(secondMsg[0]).toMatchObject({ dispatch_close_reason: null });
      expect((await f.db.query('SELECT status FROM code_approvals WHERE id = $1::uuid', [second.approval.id]))[0]).toMatchObject({
        status: 'pending',
      });
      expect((await f.db.query('SELECT status FROM code_questions WHERE id = $1::uuid', [second.question.id]))[0]).toMatchObject({
        status: 'pending',
      });
      evidence('S12-ENG03', {
        firstSessionStatus: firstState[0]?.status,
        firstBroadcasts: ['code.attention.changed', 'code.approval.resolved', 'code.question.closed', 'code.session.status'],
        secondSessionStatus: secondState[0]?.status,
        secondApprovalStillPending: true,
        desktopFramesAfterLogout: ['session.revoked'],
        familyFramesAfterLogout: 0,
        ownerAttentionAfterFailure: afterFailure.db,
      });
    } finally {
      await f.db.query('DROP TRIGGER IF EXISTS s12_eng03_fail_second_freeze_trg ON code_sessions');
      await f.db.query('DROP FUNCTION IF EXISTS s12_eng03_fail_second_freeze()');
    }
  }, 90_000);
});
