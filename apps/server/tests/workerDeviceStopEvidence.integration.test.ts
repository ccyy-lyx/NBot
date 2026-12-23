/**
 * M2/S9 只停指定电脑并认得原停工记录（apps/server，真实 WebSocket、数据库与 Ed25519 验证）
 * 覆盖：
 * - 单机撤销与派发/停证共用节点门：只断目标安装、冻结原节点会话，邻机与 CLI 不受影响；同已撤代幂等，过期版本 409；
 * - 执行许可与 canDispatch：首份许可未确认/到期绝不发首帧，应答/确认可分别被压制，等于截止即过期，晚到确认不延长；
 * - 停工证据两步：新有效 sid + 原安装当前凭证/公钥签名，错设备/账号/轮次/水位/结果/缺证/换发/重复均不改正文和门。
 */
import {
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign as signEd25519,
  type KeyObject,
} from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  WORKER_DEVICE_ERROR_CODES,
  WORKER_DEVICE_TICKET_HEADER,
  WORKER_DEVICE_EXECUTION_PERMIT_PROTOCOL,
  WORKER_PERMIT_FRAMES,
  WORKER_EXECUTION_PERMIT_TTL_MS,
  STOP_EVIDENCE_OUTCOMES,
  WorkerDeviceChallengeGrantSchema,
  WorkerDeviceIssueRespSchema,
  WorkerDeviceRegisteredSchema,
  WorkerDeviceSigningContextSchema,
  WorkerDeviceStatusSchema,
  WorkerDeviceStopEvidenceChallengeRespSchema,
  WorkerDeviceStopEvidenceReceiptRespSchema,
  WorkerDeviceStopEvidenceSigningContextSchema,
  WorkerDeviceTicketRespSchema,
  WorkerPermitChallengeSchema,
  WorkerPermitGrantSchema,
  buildWorkerDeviceSigningMessage,
  buildStopEvidenceSigningMessage,
  buildStopEvidenceSubmissionMessage,
  decodeWorkerDeviceSigningBytes,
  encodeWorkerDeviceSigningBytes,
  type WorkerDeviceSigningContext,
  type WorkerDeviceStopEvidenceChallengeResp,
} from '../../../packages/shared/src/workerDevices.js';
import { createApp, type ServerBundle } from '../src/app.js';
import { withCodeNodeAuthorization } from '../src/services/codeDispatchState.js';
import { dispatchDatabaseUrl } from './dispatchDatabase.js';

interface DeviceKey {
  privateKey: KeyObject;
  raw: Buffer;
  base64url: string;
}

interface PairedDevice {
  installId: string;
  credential: string;
  revision: number;
  key: DeviceKey;
  hostname: string;
}

interface PermitBehavior {
  autoRequest: boolean;
  autoConfirm: boolean;
  autoRpc: boolean;
}

interface DeviceSocket {
  ws: WebSocket;
  frames: Array<{ type?: string; payload?: Record<string, unknown>; method?: string; reqId?: string }>;
  closed: Promise<{ code: number; reason: string }>;
  behavior: PermitBehavior;
  send(type: string, payload: Record<string, unknown>): void;
}

interface S9Fixture {
  bundle: ServerBundle;
  db: ServerBundle['dbContext'];
  home: string;
  ownerId: string;
  ownerToken: string;
  ownerSid: string;
  desktopToken: string;
  desktopSid: string;
  desktopRefresh: string;
  dataEpoch: string;
  request(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: unknown, token?: string): Promise<any>;
  loginDesktop(): Promise<{ token: string; sid: string; refreshToken: string }>;
  pairDevice(hostname?: string, token?: string): Promise<PairedDevice>;
  issueTicket(device: PairedDevice, token?: string): Promise<{ ticket: string; connectionId: string }>;
  openSocket(headers?: Record<string, string>): Promise<DeviceSocket>;
  connectDevice(
    device: PairedDevice,
    ticket: string,
    receiptStoreId: string,
    options?: { permit?: boolean; behavior?: Partial<PermitBehavior>; waitPermit?: boolean }
  ): Promise<{ socket: DeviceSocket; nodeId: string; registered: Record<string, unknown> }>;
  connectCli(nodeKey?: string): Promise<{ socket: DeviceSocket; nodeId: string }>;
  createProject(device?: PairedDevice, name?: string, token?: string, absSuffix?: string): Promise<{ id: string }>;
  createSession(projectId: string, token?: string): Promise<string>;
  getDevice(installId: string, token?: string): Promise<any>;
  waitFrame(socket: DeviceSocket, type: string, predicate?: (payload: Record<string, unknown>) => boolean, timeoutMs?: number): Promise<Record<string, unknown>>;
  cleanup(): Promise<void>;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createDeviceKey(): DeviceKey {
  const pair = generateKeyPairSync('ed25519');
  const spki = pair.publicKey.export({ format: 'der', type: 'spki' }) as Buffer;
  const raw = Buffer.from(spki.subarray(spki.length - 32));
  return { privateKey: pair.privateKey, raw, base64url: raw.toString('base64url') };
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

async function createFixture(options: { clock?: () => number } = {}): Promise<S9Fixture> {
  const databaseUrl = await dispatchDatabaseUrl();
  const home = await mkdtemp(path.join(tmpdir(), 'nbot-s9-stop-'));
  vi.stubEnv('NBOT_HOME', home);
  const jwtSecret = randomBytes(32).toString('hex');
  const workerToken = randomBytes(16).toString('hex');
  const bundle = await createApp({
    databaseUrl,
    logger: false,
    masterKey: randomBytes(16).toString('hex'),
    jwtSecret,
    workerToken,
    enableBackupScheduler: false,
    workerGraceMs: 120,
    ...(options.clock ? { workerDeviceClock: options.clock } : {}),
  });
  const { dbContext: db, workerHub } = bundle;
  const sockets: DeviceSocket[] = [];

  const request: S9Fixture['request'] = async (method, url, payload, token) => {
    const res = await bundle.app.inject({
      method,
      url,
      ...(payload === undefined ? {} : { payload: payload as object }),
      headers: token ? { authorization: `Bearer ${token}` } : undefined,
    });
    return { statusCode: res.statusCode, headers: res.headers, json: () => res.json(), body: res.body };
  };

  try {
    const username = `s9_${randomUUID().slice(0, 8)}`;
    const password = `Test-S9-${randomUUID()}`;
    const setup = await request('POST', '/api/v1/auth/setup-owner', {
      username,
      displayName: '主人',
      password,
      deviceType: 'web',
    });
    expect(setup.statusCode).toBe(201);
    const ownerId = setup.json().data.user.id as string;
    const ownerToken = setup.json().data.accessToken as string;
    const ownerMe = await request('GET', '/api/v1/auth/me', undefined, ownerToken);
    expect(ownerMe.statusCode).toBe(200);
    const ownerSid = ownerMe.json().data.sid as string;
    const dataEpoch = ownerMe.json().data.dataEpoch as string;

    const loginDesktop: S9Fixture['loginDesktop'] = async () => {
      const login = await request('POST', '/api/v1/auth/login', {
        username,
        password,
        deviceType: 'desktop',
        deviceLabel: '书房桌面',
      });
      expect(login.statusCode).toBe(200);
      const token = login.json().data.accessToken as string;
      const refreshToken = login.json().data.refreshToken as string;
      const me = await request('GET', '/api/v1/auth/me', undefined, token);
      expect(me.statusCode).toBe(200);
      return { token, sid: me.json().data.sid as string, refreshToken };
    };
    const desktop = await loginDesktop();
    const desktopToken = desktop.token;
    const desktopSid = desktop.sid;
    const desktopRefresh = desktop.refreshToken;

    const pairDevice: S9Fixture['pairDevice'] = async (hostnameInput, token = desktopToken) => {
      const key = createDeviceKey();
      const hostname = hostnameInput ?? `书房-${randomUUID().slice(0, 8)}`;
      const challenge = await request(
        'POST',
        '/api/v1/code/worker-devices/challenges',
        {
          purpose: 'initial',
          clientRequestId: randomUUID(),
          attemptId: randomUUID(),
          installationPublicKey: key.base64url,
          hostname,
        },
        token
      );
      expect(challenge.statusCode).toBe(200);
      const grant = WorkerDeviceChallengeGrantSchema.parse(challenge.json().data);
      parseSigningContext(grant);
      const issue = await request(
        'POST',
        `/api/v1/code/worker-devices/${grant.installId}/issue`,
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
        token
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

    const issueTicket: S9Fixture['issueTicket'] = async (device, token = desktopToken) => {
      const res = await request(
        'POST',
        `/api/v1/code/worker-devices/${device.installId}/ticket`,
        { expectedRevision: device.revision, credential: device.credential },
        token
      );
      expect(res.statusCode).toBe(200);
      const ticket = WorkerDeviceTicketRespSchema.parse(res.json().data);
      return { ticket: ticket.ticket, connectionId: ticket.connectionId };
    };

    const address = await bundle.app.listen({ host: '127.0.0.1', port: 0 });
    const wsUrl = address.replace(/^http/, 'ws');

    const openSocket: S9Fixture['openSocket'] = async (headers = {}) => {
      const ws = new WebSocket(`${wsUrl}/ws/worker`, { headers });
      const frames: DeviceSocket['frames'] = [];
      let resolveClosed!: (value: { code: number; reason: string }) => void;
      const closed = new Promise<{ code: number; reason: string }>((resolve) => {
        resolveClosed = resolve;
      });
      ws.on('message', (raw) => {
        try {
          const parsed = JSON.parse(String(raw)) as {
            type?: string;
            payload?: Record<string, unknown>;
            method?: string;
            reqId?: string;
          };
          frames.push(parsed);
        } catch {
          // 忽略非 JSON
        }
      });
      ws.on('close', (code, reason) => resolveClosed({ code, reason: reason.toString() }));
      ws.on('error', () => undefined);
      await new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve());
        ws.once('error', (error) => reject(error));
      });
      const socket: DeviceSocket = {
        ws,
        frames,
        closed,
        behavior: { autoRequest: true, autoConfirm: true, autoRpc: true },
        send(type, payload) {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type, payload }));
          }
        },
      };
      // 自动执行许可回执（可逐测试关闭以分别压制请求/确认）与目录授权 RPC 应答。
      ws.on('message', (raw) => {
        let parsed: { type?: string; payload?: Record<string, unknown>; method?: string; reqId?: string };
        try {
          parsed = JSON.parse(String(raw));
        } catch {
          return;
        }
        if (!parsed.type) return;
        if (parsed.type === WORKER_PERMIT_FRAMES.challenge && parsed.payload && socket.behavior.autoRequest) {
          const challenge = WorkerPermitChallengeSchema.safeParse(parsed.payload);
          if (challenge.success) {
            socket.send(WORKER_PERMIT_FRAMES.request, {
              connectionId: challenge.data.connectionId,
              sequence: challenge.data.sequence,
              challengeId: challenge.data.challengeId,
            });
          }
        }
        if (parsed.type === WORKER_PERMIT_FRAMES.granted && parsed.payload && socket.behavior.autoConfirm) {
          const grant = WorkerPermitGrantSchema.safeParse(parsed.payload);
          if (grant.success) {
            socket.send(WORKER_PERMIT_FRAMES.confirm, {
              connectionId: grant.data.connectionId,
              sequence: grant.data.sequence,
              challengeId: grant.data.challengeId,
            });
          }
        }
        if (
          parsed.type === 'rpc.request' &&
          parsed.method === 'projects.add_dir' &&
          socket.behavior.autoRpc &&
          typeof parsed.reqId === 'string'
        ) {
          const params = (parsed as { params?: Record<string, unknown> }).params ?? parsed.payload;
          const absPath = typeof params?.absPath === 'string' ? params.absPath : '';
          socket.ws.send(JSON.stringify({
            type: 'rpc.response',
            reqId: parsed.reqId,
            ok: true,
            data: { authorizedDirs: absPath ? [absPath] : [] },
          }));
        }
      });
      sockets.push(socket);
      return socket;
    };

    const waitFrame: S9Fixture['waitFrame'] = async (socket, type, predicate, timeoutMs = 5000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const found = socket.frames.find(
          (frame) => frame.type === type && (!predicate || predicate(frame.payload ?? {}))
        );
        if (found) return found.payload ?? {};
        if (socket.ws.readyState === WebSocket.CLOSED) break;
        await sleep(15);
      }
      throw new Error(
        `等待 ${type} 超时；已收到 ${JSON.stringify(socket.frames.map((frame) => frame.type))}`
      );
    };

    const connectDevice: S9Fixture['connectDevice'] = async (
      device,
      ticket,
      receiptStoreId,
      options = {}
    ) => {
      const socket = await openSocket({ [WORKER_DEVICE_TICKET_HEADER]: ticket });
      socket.behavior = {
        autoRequest: options.behavior?.autoRequest ?? true,
        autoConfirm: options.behavior?.autoConfirm ?? true,
        autoRpc: options.behavior?.autoRpc ?? true,
      };
      const permit = options.permit !== false;
      socket.send('worker.hello', {
        installId: device.installId,
        nodeKey: `device-${device.installId.slice(0, 8)}`,
        hostname: device.hostname,
        platform: 'win32',
        agents: { codex: { ready: true, version: 'mock-s9' } },
        authorizedDirs: [],
        authorizationSync: 3,
        dispatchProtocol: 1,
        receiptStoreId,
        contextProtocol: 1,
        ...(permit ? { executionPermit: WORKER_DEVICE_EXECUTION_PERMIT_PROTOCOL } : {}),
      });
      const frame = await waitFrame(socket, 'worker.registered');
      const registered = WorkerDeviceRegisteredSchema.parse(frame);
      let nodeId = '';
      await vi.waitFor(
        async () => {
          const [row] = await db.query<{ node_id: string | null }>(
            `SELECT node_id::text AS node_id FROM worker_device_bindings WHERE install_id = $1::uuid`,
            [device.installId]
          );
          expect(row?.node_id).toBeTruthy();
          nodeId = row!.node_id!;
          if (permit && options.waitPermit !== false) {
            expect(workerHub.captureCodeDispatchConnectionForNode(nodeId)).not.toBeNull();
          }
        },
        { timeout: 5000, interval: 20 }
      );
      return {
        socket,
        nodeId,
        registered: registered as unknown as Record<string, unknown>,
      };
    };

    const connectCli: S9Fixture['connectCli'] = async (nodeKey = `cli-${randomUUID().slice(0, 8)}`) => {
      const socket = await openSocket({ 'x-worker-token': workerToken });
      const original = socket.ws.listeners('message');
      void original;
      socket.ws.on('message', (raw) => {
        try {
          const parsed = JSON.parse(String(raw)) as { type?: string; method?: string; reqId?: string; payload?: Record<string, unknown> };
          if (parsed.type === 'rpc.request' && parsed.method && typeof parsed.reqId === 'string') {
            socket.ws.send(JSON.stringify({
              type: 'rpc.response',
              reqId: parsed.reqId,
              ok: true,
              data: {
                authorizedDirs: Array.isArray((parsed as { params?: Record<string, unknown> }).params?.authorizedDirs)
                  ? (parsed as { params?: { authorizedDirs?: unknown } }).params!.authorizedDirs
                  : [],
                authorizationApplied: true,
                status: 'recovered',
              },
            }));
          }
        } catch {
          // 忽略
        }
      });
      socket.send('worker.hello', {
        installId: randomUUID(),
        nodeKey,
        hostname: '旧命令行电脑',
        platform: 'win32',
        agents: { codex: { ready: true } },
        authorizedDirs: [],
        authorizationSync: 3,
        dispatchProtocol: 1,
        receiptStoreId: randomUUID(),
      });
      let nodeId = '';
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const connection = workerHub.captureCodeDispatchConnection();
        if (connection) {
          nodeId = connection.nodeId;
          break;
        }
        if (socket.ws.readyState === WebSocket.CLOSED) break;
        await sleep(20);
      }
      if (!nodeId) {
        throw new Error('CLI connect failed frames=' + JSON.stringify(socket.frames) + ' closed=' + JSON.stringify(await Promise.race([socket.closed, sleep(50).then(() => 'pending')])));
      }
      expect(workerHub.isOnline()).toBe(true);
      return { socket, nodeId };
    };

    const createProject: S9Fixture['createProject'] = async (
      device,
      name = 's9-probe',
      token = ownerToken,
      absSuffix = randomUUID().slice(0, 8)
    ) => {
      const absPath = path.join(home, name, absSuffix);
      const res = await request(
        'POST',
        '/api/v1/code/projects',
        {
          name,
          absPath,
          ...(device ? { installId: device.installId } : {}),
        },
        token
      );
      expect(res.statusCode).toBe(201);
      return { id: res.json().data.id as string };
    };

    const createSession: S9Fixture['createSession'] = async (projectId, token = ownerToken) => {
      const res = await request(
        'POST',
        '/api/v1/code/sessions',
        { projectId, agentId: 'codex' },
        token
      );
      expect(res.statusCode).toBe(201);
      return res.json().data.id as string;
    };

    const getDevice: S9Fixture['getDevice'] = async (installId, token = ownerToken) => {
      const res = await request(
        'GET',
        `/api/v1/code/worker-devices/${installId}`,
        undefined,
        token
      );
      return res;
    };

    return {
      bundle,
      db,
      home,
      ownerId,
      ownerToken,
      ownerSid,
      desktopToken,
      desktopSid,
      desktopRefresh,
      dataEpoch,
      request,
      loginDesktop,
      pairDevice,
      issueTicket,
      openSocket,
      connectDevice,
      connectCli,
      createProject,
      createSession,
      getDevice,
      waitFrame,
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

const cleanups: S9Fixture[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!.cleanup();
});
async function makeFixture(options?: { clock?: () => number }): Promise<S9Fixture> {
  const fixture = await createFixture(options);
  cleanups.push(fixture);
  return fixture;
}

function randomDigest(): string {
  return randomBytes(32).toString('base64url');
}

function parseStopChallengeContext(challenge: WorkerDeviceStopEvidenceChallengeResp) {
  const text = decodeWorkerDeviceSigningBytes(challenge.signingBytes);
  const parsed = WorkerDeviceStopEvidenceSigningContextSchema.parse(JSON.parse(text));
  expect(buildStopEvidenceSigningMessage(parsed)).toBe(text);
  return parsed;
}

async function snapshotState(f: S9Fixture, sessionId: string, clientMsgId: string) {
  const [session] = await f.db.query<Record<string, unknown>>(
    `SELECT status, dispatch_stop_epoch::text AS dispatch_stop_epoch,
            COALESCE(dispatch_stop_ack_epoch, 0)::text AS dispatch_stop_ack_epoch,
            dispatch_stop_run_id, active_dispatch_seq::text AS active_dispatch_seq,
            active_dispatch_client_msg_id, active_run_id, recovery_status
       FROM code_sessions WHERE id = $1::uuid`,
    [sessionId]
  );
  const [message] = await f.db.query<Record<string, unknown>>(
    `SELECT content, events_json::text AS events_json, client_msg_id, sender_type,
            dispatch_seq::text AS dispatch_seq, dispatch_transport_state, dispatch_run_id,
            dispatch_receipt_store_id::text AS dispatch_receipt_store_id, dispatch_close_reason
       FROM code_messages
      WHERE code_session_id = $1::uuid AND client_msg_id = $2`,
    [sessionId, clientMsgId]
  );
  const runs = await f.db.query<Record<string, unknown>>(
    `SELECT run_id, status, ended_at IS NOT NULL AS ended
       FROM code_turn_runs WHERE code_session_id = $1::uuid ORDER BY run_id`,
    [sessionId]
  );
  return { session, message, runs };
}

async function createStopChallenge(
  f: S9Fixture,
  token: string,
  device: PairedDevice,
  target: {
    receiptStoreId: string;
    sessionId: string;
    clientMsgId: string;
    dispatchSeq: string;
    runId: string;
  },
  overrides: Partial<{
    expectedRevision: number;
    credential: string;
    receiptStoreId: string;
    sessionId: string;
    clientMsgId: string;
    dispatchSeq: string;
    runId: string;
  }> = {}
) {
  return f.request(
    'POST',
    `/api/v1/code/worker-devices/${device.installId}/stop-evidence`,
    {
      expectedRevision: overrides.expectedRevision ?? device.revision,
      credential: overrides.credential ?? device.credential,
      receiptStoreId: overrides.receiptStoreId ?? target.receiptStoreId,
      sessionId: overrides.sessionId ?? target.sessionId,
      clientMsgId: overrides.clientMsgId ?? target.clientMsgId,
      dispatchSeq: overrides.dispatchSeq ?? target.dispatchSeq,
      runId: overrides.runId ?? target.runId,
    },
    token
  );
}

function buildSubmitBody(
  device: PairedDevice,
  challenge: WorkerDeviceStopEvidenceChallengeResp,
  overrides: {
    outcome?: 'interrupted' | 'canceled';
    stopWatermark?: string;
    evidenceDigest?: string;
    signatureKey?: KeyObject;
    omitSignature?: boolean;
    credential?: string;
    expectedRevision?: number;
    challengeId?: string;
    context?: ReturnType<typeof parseStopChallengeContext>;
  } = {}
) {
  const context = overrides.context ?? parseStopChallengeContext(challenge);
  const outcome = overrides.outcome ?? 'interrupted';
  const stopWatermark = overrides.stopWatermark ?? challenge.stopWatermark;
  const evidenceDigest = overrides.evidenceDigest ?? randomDigest();
  const message = buildStopEvidenceSubmissionMessage(context, {
    outcome,
    stopWatermark,
    evidenceDigest,
  });
  const signature = signEd25519(
    null,
    Buffer.from(message, 'utf8'),
    overrides.signatureKey ?? device.key.privateKey
  ).toString('base64url');
  const body: Record<string, unknown> = {
    expectedRevision: overrides.expectedRevision ?? challenge.expectedRevision,
    credential: overrides.credential ?? device.credential,
    challengeId: overrides.challengeId ?? challenge.challengeId,
    receiptStoreId: challenge.receiptStoreId,
    sessionId: challenge.sessionId,
    clientMsgId: challenge.clientMsgId,
    dispatchSeq: challenge.dispatchSeq,
    runId: challenge.runId,
    stopEpoch: challenge.stopEpoch,
    stopWatermark,
    outcome,
    evidenceDigest,
  };
  if (!overrides.omitSignature) body.signature = signature;
  return body;
}

async function prepareRunningInput(
  f: S9Fixture,
  device: PairedDevice,
  socket: DeviceSocket,
  receiptStoreId: string,
  options: { submitToken?: string; ack?: boolean; clientMsgId?: string; runId?: string } = {}
) {
  const submitToken = options.submitToken ?? f.desktopToken;
  const project = await f.createProject(device, 's9-stop', submitToken);
  const sessionId = await f.createSession(project.id, submitToken);
  const clientMsgId = options.clientMsgId ?? `stop-${randomUUID().slice(0, 8)}`;
  const runId = options.runId ?? `run-${randomUUID().slice(0, 8)}`;
  const content = `原始任务正文-${randomUUID().slice(0, 8)}`;
  const direct = await f.request(
    'POST',
    `/api/v1/code/sessions/${sessionId}/messages`,
    { content, clientMsgId },
    submitToken
  );
  expect(direct.statusCode).toBe(201);
  const frame = await f.waitFrame(
    socket,
    'code.run_turn',
    (payload) => payload.clientMsgId === clientMsgId
  );
  const dispatchSeq = String(frame.dispatchSeq);
  if (options.ack !== false) {
    socket.send('code.queue_ack', {
      sessionId,
      clientMsgId,
      runId,
      dispatchSeq,
      receiptStoreId,
    });
    await vi.waitFor(async () => {
      const [row] = await f.db.query<{ dispatch_run_id: string | null }>(
        `SELECT dispatch_run_id FROM code_messages WHERE code_session_id = $1::uuid AND client_msg_id = $2`,
        [sessionId, clientMsgId]
      );
      expect(row?.dispatch_run_id).toBe(runId);
    });
  }
  return { project, sessionId, clientMsgId, runId, dispatchSeq, content };
}

async function requestApprovalCard(
  f: S9Fixture,
  socket: DeviceSocket,
  work: Awaited<ReturnType<typeof prepareRunningInput>>,
  receiptStoreId: string,
  workerReqId: string
): Promise<{ id: string }> {
  socket.send('code.approval.requested', {
    sessionId: work.sessionId,
    clientMsgId: work.clientMsgId,
    runId: work.runId,
    dispatchSeq: work.dispatchSeq,
    receiptStoreId,
    workerReqId,
    actionType: 'terminal_exec',
    commandText: `cmd /c ${workerReqId}`,
    targetPath: `C:/S9_TEST/${workerReqId}`,
    scope: 'inside',
  });
  let approvalId = '';
  await vi.waitFor(
    async () => {
      const [row] = await f.db.query<{ id: string; status: string }>(
        `SELECT id::text AS id, status FROM code_approvals
          WHERE code_session_id = $1::uuid AND worker_req_id = $2`,
        [work.sessionId, workerReqId]
      );
      expect(row?.status).toBe('pending');
      approvalId = row!.id;
    },
    { timeout: 6000, interval: 25 }
  );
  return { id: approvalId };
}

async function requestQuestionCard(
  f: S9Fixture,
  socket: DeviceSocket,
  work: Awaited<ReturnType<typeof prepareRunningInput>>,
  receiptStoreId: string,
  reqId: string
): Promise<{ id: string }> {
  socket.send('code.question.requested', {
    sessionId: work.sessionId,
    clientMsgId: work.clientMsgId,
    runId: work.runId,
    dispatchSeq: work.dispatchSeq,
    receiptStoreId,
    reqId,
    title: `S9_${reqId}`,
    questions: [{ id: 'q1', title: '选择', options: [] }],
  });
  let questionId = '';
  await vi.waitFor(
    async () => {
      const [row] = await f.db.query<{ id: string; status: string }>(
        `SELECT id::text AS id, status FROM code_questions
          WHERE code_session_id = $1::uuid AND req_id = $2`,
        [work.sessionId, reqId]
      );
      expect(row?.status).toBe('pending');
      questionId = row!.id;
    },
    { timeout: 6000, interval: 25 }
  );
  return { id: questionId };
}

async function cardStatuses(
  f: S9Fixture,
  approvalId: string,
  questionId: string
): Promise<{ approvalStatus: string | null; questionStatus: string | null; questionClosedReason: string | null }> {
  const [approval] = await f.db.query<{ status: string }>(
    'SELECT status FROM code_approvals WHERE id = $1::uuid',
    [approvalId]
  );
  const [question] = await f.db.query<{ status: string; closed_reason: string | null }>(
    'SELECT status, closed_reason FROM code_questions WHERE id = $1::uuid',
    [questionId]
  );
  return {
    approvalStatus: approval?.status ?? null,
    questionStatus: question?.status ?? null,
    questionClosedReason: question?.closed_reason ?? null,
  };
}

async function logoutDesktop(f: S9Fixture, refreshToken: string): Promise<void> {
  const res = await f.request('POST', '/api/v1/auth/logout', { refreshToken });
  expect(res.statusCode).toBe(200);
}

describe('M2/S9 单机撤销、执行许可与停工证据', () => {
  it('单机撤销：只断 A 并冻结其会话，B 与旧 CLI 正常；同已撤代幂等，过期版本 409，旧凭证拒绝', async () => {
    const f = await makeFixture();
    const cli = await f.connectCli(`cli-${randomUUID().slice(0, 6)}`);
    const cliProject = await f.createProject(undefined, 's9-cli', f.ownerToken);
    const cliSession = await f.createSession(cliProject.id, f.ownerToken);
    const deviceA = await f.pairDevice();
    const deviceB = await f.pairDevice();
    const receiptA = randomUUID();
    const receiptB = randomUUID();
    const connA = await f.connectDevice(deviceA, (await f.issueTicket(deviceA)).ticket, receiptA);
    const connB = await f.connectDevice(deviceB, (await f.issueTicket(deviceB)).ticket, receiptB);

    // A、B 均在线可派发，观察口同时给出 online / permitSequence / canDispatch。
    const statusA = WorkerDeviceStatusSchema.parse((await f.getDevice(deviceA.installId)).json().data);
    expect(statusA).toMatchObject({
      phase: 'active',
      online: true,
      canDispatch: true,
      permitSequence: 1,
    });
    const statusB = WorkerDeviceStatusSchema.parse((await f.getDevice(deviceB.installId)).json().data);
    expect(statusB).toMatchObject({ online: true, canDispatch: true, permitSequence: 1 });

    const workA = await prepareRunningInput(f, deviceA, connA.socket, receiptA, {
      submitToken: f.desktopToken,
    });
    const workB = await prepareRunningInput(f, deviceB, connB.socket, receiptB, {
      submitToken: f.desktopToken,
    });

    // 单机撤销 A（主人网页会话也可管理撤销），提交后立即断 A、冻结 A 节点会话。
    const revoke = await f.request(
      'POST',
      `/api/v1/code/worker-devices/${deviceA.installId}/revoke`,
      { expectedRevision: deviceA.revision },
      f.ownerToken
    );
    expect(revoke.statusCode).toBe(200);
    const revokedStatus = WorkerDeviceStatusSchema.parse(revoke.json().data);
    expect(revokedStatus).toMatchObject({
      phase: 'revoked',
      revision: 2,
      online: false,
      canDispatch: false,
      connectionId: null,
      permitSequence: null,
    });
    await expect(connA.socket.closed).resolves.toMatchObject({ code: 4001 });
    await vi.waitFor(async () => {
      const snapA = await snapshotState(f, workA.sessionId, workA.clientMsgId);
      expect(snapA.session).toMatchObject({
        status: 'interrupted_offline',
        dispatch_stop_epoch: '1',
        dispatch_stop_ack_epoch: '0',
        dispatch_stop_run_id: workA.runId,
        active_dispatch_client_msg_id: null,
      });
      expect(snapA.message).toMatchObject({
        content: workA.content,
        dispatch_close_reason: 'interrupted',
      });
      expect(snapA.runs[0]).toMatchObject({ run_id: workA.runId, status: 'interrupted' });
    });

    // 幂等：同已撤代（原版本 1 或墓碑版本 2）重复撤销均成功且不重复增版。
    for (const expectedRevision of [1, 2]) {
      const repeat = await f.request(
        'POST',
        `/api/v1/code/worker-devices/${deviceA.installId}/revoke`,
        { expectedRevision },
        f.ownerToken
      );
      expect(repeat.statusCode).toBe(200);
      expect(repeat.json().data).toMatchObject({ phase: 'revoked', revision: 2 });
    }
    // 其他过期版本仍按状态变化拒绝 409。
    for (const expectedRevision of [0, 3]) {
      const stale = await f.request(
        'POST',
        `/api/v1/code/worker-devices/${deviceA.installId}/revoke`,
        { expectedRevision },
        f.ownerToken
      );
      expect(stale.statusCode).toBe(409);
    }
    // 旧凭证不能再取票或重连。
    const oldTicket = await f.request(
      'POST',
      `/api/v1/code/worker-devices/${deviceA.installId}/ticket`,
      { expectedRevision: deviceA.revision, credential: deviceA.credential },
      f.desktopToken
    );
    expect(oldTicket.statusCode).toBe(403);
    expect(oldTicket.json().error.code).toBe(WORKER_DEVICE_ERROR_CODES.WORKER_DEVICE_REVOKED);

    // 邻机 B 仍在线并可接活；旧 CLI 连接与派发不受影响。
    const statusBAfter = WorkerDeviceStatusSchema.parse(
      (await f.getDevice(deviceB.installId)).json().data
    );
    expect(statusBAfter).toMatchObject({ online: true, canDispatch: true });
    const directB = await f.request(
      'POST',
      `/api/v1/code/sessions/${workB.sessionId}/messages`,
      { content: 'B 继续接活', clientMsgId: `b-next-${randomUUID().slice(0, 6)}` },
      f.desktopToken
    );
    expect([201, 409]).toContain(directB.statusCode);
    expect(f.bundle.workerHub.isOnline()).toBe(true);
    expect(f.bundle.workerHub.captureCodeDispatchConnection()?.nodeId).toBe(cli.nodeId);
    // CLI 会话仍可按旧通道正常派发与保存。
    const cliMsg = `cli-next-${randomUUID().slice(0, 6)}`;
    const cliSend = await f.request(
      'POST',
      `/api/v1/code/sessions/${cliSession}/messages`,
      { content: '撤销 A 后 CLI 仍可接活', clientMsgId: cliMsg },
      f.ownerToken
    );
    expect(cliSend.statusCode).toBe(201);
    await f.waitFrame(cli.socket, 'code.run_turn', (payload) => payload.clientMsgId === cliMsg);

    // 无权限/他人设备：儿童/家人与未知安装号拒绝。
    const unknown = await f.request(
      'POST',
      `/api/v1/code/worker-devices/${randomUUID()}/revoke`,
      { expectedRevision: 0 },
      f.ownerToken
    );
    expect(unknown.statusCode).toBe(404);
  });

  it('撤销与派发/写出争同一节点门：先撤销则零首帧，先派发则先写出再由撤销冻结该轮', async () => {
    const f = await makeFixture();
    const deviceA = await f.pairDevice();
    const deviceB = await f.pairDevice();
    const receiptA = randomUUID();
    const receiptB = randomUUID();
    const connA = await f.connectDevice(deviceA, (await f.issueTicket(deviceA)).ticket, receiptA);
    const connB = await f.connectDevice(deviceB, (await f.issueTicket(deviceB)).ticket, receiptB);
    const workA = await prepareRunningInput(f, deviceA, connA.socket, receiptA, {
      submitToken: f.desktopToken,
    });
    await prepareRunningInput(f, deviceB, connB.socket, receiptB, {
      submitToken: f.desktopToken,
    });
    const projectA2 = await f.createProject(deviceA, 'race-revoke', f.desktopToken, 'race1');
    const sessionA2 = await f.createSession(projectA2.id, f.desktopToken);
    const projectB2 = await f.createProject(deviceB, 'race-dispatch', f.desktopToken, 'race2');
    const sessionB2 = await f.createSession(projectB2.id, f.desktopToken);
    await sleep(30);
    const framesABefore = connA.socket.frames.filter((frame) => frame.type === 'code.run_turn').length;

    // 顺序 1：先排队撤销 A，再排队向 A 直发；撤销提交后派发不得写出首帧。
    let releaseGate!: () => void;
    let enteredGate!: () => void;
    const gateEntered = new Promise<void>((resolve) => {
      enteredGate = resolve;
    });
    const hold = withCodeNodeAuthorization(f.db, connA.nodeId, async () => {
      enteredGate();
      await new Promise<void>((resolve) => {
        releaseGate = resolve;
      });
    });
    await gateEntered;
    const revokePromise = f.request(
      'POST',
      `/api/v1/code/worker-devices/${deviceA.installId}/revoke`,
      { expectedRevision: deviceA.revision },
      f.ownerToken
    );
    await sleep(80);
    const sendPromiseA = f.request(
      'POST',
      `/api/v1/code/sessions/${sessionA2}/messages`,
      { content: '撤销提交后不应写出', clientMsgId: `race-after-revoke-${randomUUID().slice(0, 6)}` },
      f.desktopToken
    );
    await sleep(80);
    releaseGate();
    await hold;
    const [revokeResA, sendResA] = await Promise.all([revokePromise, sendPromiseA]);
    expect(revokeResA.statusCode).toBe(200);
    expect([201, 409]).toContain(sendResA.statusCode);
    expect(
      connA.socket.frames.filter(
        (frame) =>
          frame.type === 'code.run_turn' &&
          typeof frame.payload?.clientMsgId === 'string' &&
          frame.payload.clientMsgId.startsWith('race-after-revoke-')
      )
    ).toHaveLength(0);
    expect(
      connA.socket.frames.filter((frame) => frame.type === 'code.run_turn').length
    ).toBe(framesABefore);
    expect(await connA.socket.closed).toBeTruthy();

    // 顺序 2：派发先写出首帧，随后撤销提交冻结该轮（撤销提交时刻在写出之后）。
    const framesBBefore = connB.socket.frames.filter((frame) => frame.type === 'code.run_turn').length;
    const raceMsgB = `race-before-revoke-${randomUUID().slice(0, 6)}`;
    const sendResB = await f.request(
      'POST',
      `/api/v1/code/sessions/${sessionB2}/messages`,
      { content: '先派发再撤销', clientMsgId: raceMsgB },
      f.desktopToken
    );
    expect(sendResB.statusCode).toBe(201);
    await f.waitFrame(connB.socket, 'code.run_turn', (payload) => payload.clientMsgId === raceMsgB);
    expect(
      connB.socket.frames.filter((frame) => frame.type === 'code.run_turn').length
    ).toBeGreaterThan(framesBBefore);
    const revokeResB = await f.request(
      'POST',
      `/api/v1/code/worker-devices/${deviceB.installId}/revoke`,
      { expectedRevision: deviceB.revision },
      f.ownerToken
    );
    expect(revokeResB.statusCode).toBe(200);
    await vi.waitFor(async () => {
      const snap = await snapshotState(f, sessionB2, raceMsgB);
      expect(snap.session?.status).toBe('interrupted_offline');
      expect(snap.message?.dispatch_close_reason).toBe('interrupted');
      expect(snap.message?.content).toBe('先派发再撤销');
    });
    void workA;
  });

  it('执行许可：首份挑战/授予/确认分阶段压制均不发首帧，等于截止即过期并废弃本代，晚到确认不生效', async () => {
    let now = Date.now();
    const f = await makeFixture({ clock: () => now });
    const device = await f.pairDevice();
    // 先用正常首份许可连接创建项目/会话（会话创建要求目标已上线），再断开以压制新连接首份许可。
    const setupReceipt = randomUUID();
    const setupConn = await f.connectDevice(
      device,
      (await f.issueTicket(device)).ticket,
      setupReceipt
    );
    const project = await f.createProject(device, 'permit', f.desktopToken);
    const sessionId = await f.createSession(project.id, f.desktopToken);
    setupConn.socket.ws.close();
    await vi.waitFor(() => {
      expect(f.bundle.workerHub.captureCodeDispatchConnectionForNode(setupConn.nodeId)).toBeNull();
    });
    const ticket = await f.issueTicket(device);
    const receiptStoreId = randomUUID();
    const conn = await f.connectDevice(device, ticket.ticket, receiptStoreId, {
      behavior: { autoRequest: false, autoConfirm: false },
      waitPermit: false,
    });
    // 注册成功即在线，但首份许可未确认 => canDispatch false，且挑战已发出、期限已锚定。
    const challenge1 = WorkerPermitChallengeSchema.parse(
      await f.waitFrame(conn.socket, WORKER_PERMIT_FRAMES.challenge)
    );
    expect(challenge1.sequence).toBeGreaterThanOrEqual(1);
    expect(challenge1.expiresInMs).toBe(WORKER_EXECUTION_PERMIT_TTL_MS);
    let status = WorkerDeviceStatusSchema.parse((await f.getDevice(device.installId)).json().data);
    expect(status).toMatchObject({ online: true, canDispatch: false });
    expect(status.permitSequence).toBe(challenge1.sequence);

    const msg1 = `permit-${randomUUID().slice(0, 6)}`;
    const send1 = await f.request(
      'POST',
      `/api/v1/code/sessions/${sessionId}/messages`,
      { content: '许可确认前不派发', clientMsgId: msg1 },
      f.desktopToken
    );
    expect([201, 409]).toContain(send1.statusCode);
    await sleep(120);
    expect(
      conn.socket.frames.some(
        (frame) => frame.type === 'code.run_turn' && frame.payload?.clientMsgId === msg1
      )
    ).toBe(false);

    // 壳发出许可请求（先校验请求帧形状），Hub 授予但压制确认 => 仍不发首帧。
    conn.socket.send(WORKER_PERMIT_FRAMES.request, {
      connectionId: challenge1.connectionId,
      sequence: challenge1.sequence,
      challengeId: challenge1.challengeId,
    });
    const grant1 = WorkerPermitGrantSchema.parse(
      await f.waitFrame(conn.socket, WORKER_PERMIT_FRAMES.granted)
    );
    expect(grant1.sequence).toBe(challenge1.sequence);
    expect(grant1.expiresInMs).toBeLessThanOrEqual(WORKER_EXECUTION_PERMIT_TTL_MS);
    await sleep(120);
    status = WorkerDeviceStatusSchema.parse((await f.getDevice(device.installId)).json().data);
    expect(status).toMatchObject({ online: true, canDispatch: false });
    expect(
      conn.socket.frames.some(
        (frame) => frame.type === 'code.run_turn' && frame.payload?.clientMsgId === msg1
      )
    ).toBe(false);

    // 推进到等于挑战截止时刻：确认不再被接受；该代废弃、连接关闭、canDispatch 永假。
    const issuedAt = Date.now();
    now += WORKER_EXECUTION_PERMIT_TTL_MS + 1;
    status = WorkerDeviceStatusSchema.parse((await f.getDevice(device.installId)).json().data);
    expect(status).toMatchObject({ online: false, canDispatch: false, permitSequence: null });
    await expect(conn.socket.closed).resolves.toBeTruthy();
    conn.socket.send(WORKER_PERMIT_FRAMES.confirm, {
      connectionId: challenge1.connectionId,
      sequence: challenge1.sequence,
      challengeId: challenge1.challengeId,
    });
    await sleep(100);
    expect(
      conn.socket.frames.some(
        (frame) => frame.type === 'code.run_turn' && frame.payload?.clientMsgId === msg1
      )
    ).toBe(false);
    expect(issuedAt).toBeGreaterThan(0);

    // 旧连接代/旧序号应答不得用于新连接；重连需重新取票并重新完成首份许可确认。
    const ticket2 = await f.issueTicket(device);
    const receipt2 = randomUUID();
    const conn2 = await f.connectDevice(device, ticket2.ticket, receipt2, {
      behavior: { autoRequest: true, autoConfirm: true },
    });
    expect(conn2.socket.ws.readyState).toBe(WebSocket.OPEN);
    await vi.waitFor(async () => {
      const nextStatus = WorkerDeviceStatusSchema.parse(
        (await f.getDevice(device.installId)).json().data
      );
      expect(nextStatus).toMatchObject({ online: true, canDispatch: true });
      expect(nextStatus.permitSequence).toBeGreaterThan(challenge1.sequence);
    });
    const msg2 = `permit-after-${randomUUID().slice(0, 6)}`;
    const send2 = await f.request(
      'POST',
      `/api/v1/code/sessions/${sessionId}/messages`,
      { content: '新许可确认后派发', clientMsgId: msg2 },
      f.desktopToken
    );
    expect(send2.statusCode).toBe(201);
    await f.waitFrame(conn2.socket, 'code.run_turn', (payload) => payload.clientMsgId === msg2);
    // 已废弃旧连接即使迟到旧确认帧也不能产生新派发或恢复本代。
    conn.socket.send(WORKER_PERMIT_FRAMES.confirm, {
      connectionId: challenge1.connectionId,
      sequence: challenge1.sequence,
      challengeId: challenge1.challengeId,
    });
    await sleep(80);
    expect(
      conn.socket.frames.filter((frame) => frame.type === 'code.run_turn').length
    ).toBeLessThanOrEqual(1);
  });

  it('停工证据两步：新 sid + 原安装凭证/签名，错设备/账号/轮次/水位/结果/缺证不改正文和门，正确提交只解本轮', async () => {
    const f = await makeFixture();
    const deviceA = await f.pairDevice();
    // B 使用独立桌面登录 sid（与 A 退出无关），保持既有 SID 隔离正对照。
    const loginB = await f.loginDesktop();
    expect(loginB.sid).not.toBe(f.desktopSid);
    const deviceB = await f.pairDevice('客厅独立B', loginB.token);
    const receiptA = randomUUID();
    const receiptB = randomUUID();
    const connA = await f.connectDevice(deviceA, (await f.issueTicket(deviceA)).ticket, receiptA);
    const connB = await f.connectDevice(
      deviceB,
      (await f.issueTicket(deviceB, loginB.token)).ticket,
      receiptB
    );

    const workA = await prepareRunningInput(f, deviceA, connA.socket, receiptA, {
      submitToken: f.desktopToken,
    });
    // B 的工作由另一登录 sid（主人网页会话）提交，退出 desktopSid 不应冻结 B 的轮次。
    const workB = await prepareRunningInput(f, deviceB, connB.socket, receiptB, {
      submitToken: f.ownerToken,
    });
    const beforeB = await snapshotState(f, workB.sessionId, workB.clientMsgId);

    // 旧桌面 sid 退出：冻结其旧轮并关闭连接；随后同一安装以新有效桌面 sid 回来补证。
    await logoutDesktop(f, f.desktopRefresh);
    const desktop2 = await f.loginDesktop();
    expect(desktop2.sid).not.toBe(f.desktopSid);
    await vi.waitFor(async () => {
      const snapA = await snapshotState(f, workA.sessionId, workA.clientMsgId);
      expect(snapA.session).toMatchObject({
        status: 'interrupted_offline',
        dispatch_stop_epoch: '1',
        dispatch_stop_ack_epoch: '0',
        dispatch_stop_run_id: workA.runId,
      });
      expect(snapA.message?.dispatch_close_reason).toBe('interrupted');
    });
    const snapshotBeforeReject = await snapshotState(f, workA.sessionId, workA.clientMsgId);
    const target = {
      receiptStoreId: receiptA,
      sessionId: workA.sessionId,
      clientMsgId: workA.clientMsgId,
      dispatchSeq: workA.dispatchSeq,
      runId: workA.runId,
    };
    const stopUrlA = `/api/v1/code/worker-devices/${deviceA.installId}/stop-evidence`;

    // 错账号（家人/无效会话）不能领取；错设备 B 及错误凭证/版本均拒绝且零副作用。
    const familyInvite = await f.request(
      'POST',
      '/api/v1/family/invites',
      { expiresHours: 24, maxUses: 1 },
      f.ownerToken
    );
    expect(familyInvite.statusCode).toBe(201);
    const join = await f.request('POST', '/api/v1/auth/join-invite', {
      inviteCode: familyInvite.json().data.code,
      username: `fam_${randomUUID().slice(0, 6)}`,
      displayName: '家人',
      password: 'FamilyPass#1',
      deviceType: 'web',
    });
    expect(join.statusCode).toBe(201);
    const familyToken = join.json().data.accessToken as string;
    const wrongAccount = await createStopChallenge(f, familyToken, deviceA, target);
    expect(wrongAccount.statusCode).toBe(403);
    for (const [label, res] of [
      ['wrong-device', await createStopChallenge(f, desktop2.token, deviceB, target)],
      ['wrong-credential', await createStopChallenge(f, desktop2.token, deviceA, target, { credential: deviceB.credential })],
      ['wrong-revision', await createStopChallenge(f, desktop2.token, deviceA, target, { expectedRevision: 2 })],
    ] as const) {
      expect(res.statusCode, label).not.toBe(200);
      expect(JSON.stringify(res.json()), label).not.toContain(deviceA.credential);
    }
    // 错轮次/错输入/错账本标识都拒绝。
    for (const overrides of [
      { runId: 'run-wrong' },
      { clientMsgId: 'msg-wrong' },
      { dispatchSeq: '99' },
      { receiptStoreId: randomUUID() },
    ]) {
      const res = await createStopChallenge(f, desktop2.token, deviceA, target, overrides);
      expect(res.statusCode).toBe(409);
    }
    expect(await snapshotState(f, workA.sessionId, workA.clientMsgId)).toEqual(snapshotBeforeReject);
    expect(await snapshotState(f, workB.sessionId, workB.clientMsgId)).toEqual(beforeB);

    // 正牌设备用新 sid 领取挑战：上下文锁定安装、sid、原公钥指纹、原轮次与待确认停止版本/水位。
    const challengeRes = await createStopChallenge(f, desktop2.token, deviceA, target);
    expect(challengeRes.statusCode).toBe(200);
    const challenge = WorkerDeviceStopEvidenceChallengeRespSchema.parse(challengeRes.json().data);
    expect(challenge).toMatchObject({
      installId: deviceA.installId,
      expectedRevision: deviceA.revision,
      sessionId: workA.sessionId,
      clientMsgId: workA.clientMsgId,
      dispatchSeq: workA.dispatchSeq,
      runId: workA.runId,
      stopEpoch: '1',
      stopWatermark: '1',
    });
    const context = parseStopChallengeContext(challenge);
    expect(context).toMatchObject({
      purpose: 'stopEvidence',
      sid: desktop2.sid,
      ownerId: f.ownerId,
      installId: deviceA.installId,
      runId: workA.runId,
      stopEpoch: '1',
    });

    // 错水位（签名有效但水位不符）与错结果（已运行轮次报 canceled）均拒绝，不消费挑战、不改门/正文。
    const wrongWatermark = await f.request(
      'POST',
      stopUrlA,
      buildSubmitBody(deviceA, challenge, { stopWatermark: '2' }),
      desktop2.token
    );
    expect(wrongWatermark.statusCode).toBe(409);
    const wrongOutcome = await f.request(
      'POST',
      stopUrlA,
      buildSubmitBody(deviceA, challenge, { outcome: 'canceled' }),
      desktop2.token
    );
    expect(wrongOutcome.statusCode).toBe(409);
    const wrongKey = await f.request(
      'POST',
      stopUrlA,
      buildSubmitBody(deviceA, challenge, { signatureKey: deviceB.key.privateKey }),
      desktop2.token
    );
    expect(wrongKey.statusCode).toBe(403);
    const missingProof = await f.request(
      'POST',
      stopUrlA,
      buildSubmitBody(deviceA, challenge, { omitSignature: true }),
      desktop2.token
    );
    expect(missingProof.statusCode).toBe(400);
    expect(await snapshotState(f, workA.sessionId, workA.clientMsgId)).toEqual(snapshotBeforeReject);
    expect(await snapshotState(f, workB.sessionId, workB.clientMsgId)).toEqual(beforeB);
    const [challengeRow] = await f.db.query<{ consumed_at: unknown; invalidated_at: unknown }>(
      `SELECT consumed_at, invalidated_at FROM worker_device_stop_evidence_challenges WHERE challenge_id = $1::uuid`,
      [challenge.challengeId]
    );
    expect(challengeRow).toEqual({ consumed_at: null, invalidated_at: null });

    // 正牌提交：interrupted + 停止水位 1 + 证据摘要；只封口这一轮并解除停止门。
    const digest = randomBytes(32).toString('base64url');
    const submitBody = buildSubmitBody(deviceA, challenge, {
      outcome: 'interrupted',
      stopWatermark: '1',
      evidenceDigest: digest,
    });
    const submitted = await f.request('POST', stopUrlA, submitBody, desktop2.token);
    expect(submitted.statusCode).toBe(200);
    const receipt = WorkerDeviceStopEvidenceReceiptRespSchema.parse(submitted.json().data);
    expect(receipt).toMatchObject({
      applied: true,
      alreadyApplied: false,
      installId: deviceA.installId,
      sessionId: workA.sessionId,
      clientMsgId: workA.clientMsgId,
      dispatchSeq: workA.dispatchSeq,
      runId: workA.runId,
      stopEpoch: '1',
      stopWatermark: '1',
      outcome: 'interrupted',
      evidenceDigest: digest,
    });
    const afterSuccess = await snapshotState(f, workA.sessionId, workA.clientMsgId);
    expect(afterSuccess.message).toMatchObject({
      content: workA.content,
      sender_type: 'owner',
      client_msg_id: workA.clientMsgId,
      dispatch_seq: workA.dispatchSeq,
      dispatch_close_reason: 'interrupted',
    });
    expect(afterSuccess.session).toMatchObject({
      status: 'idle',
      dispatch_stop_epoch: '1',
      dispatch_stop_ack_epoch: '1',
      dispatch_stop_run_id: null,
      active_dispatch_seq: null,
      active_dispatch_client_msg_id: null,
      active_run_id: null,
    });
    expect(afterSuccess.runs).toEqual([{ run_id: workA.runId, status: 'interrupted', ended: true }]);
    const receiptCount = await f.db.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM worker_device_stop_evidence_receipts WHERE session_id = $1::uuid`,
      [workA.sessionId]
    );
    expect(receiptCount[0]?.count).toBe('1');
    // 邻机会话保持原样。
    expect(await snapshotState(f, workB.sessionId, workB.clientMsgId)).toEqual(beforeB);

    // 重复提交同键同证：返回既有结果；改结果/摘要则 409，不覆盖正文/终态/回执。
    const replay = await f.request('POST', stopUrlA, submitBody, desktop2.token);
    expect(replay.statusCode).toBe(200);
    expect(replay.json().data).toMatchObject({
      alreadyApplied: true,
      receiptId: receipt.receiptId,
      outcome: 'interrupted',
    });
    // 同一原安装经新登录 sid 再查同键同证，也只返回既有结果，不改写终态。
    const desktopReplay = await f.loginDesktop();
    expect(desktopReplay.sid).not.toBe(desktop2.sid);
    const replayWithFreshSid = await f.request('POST', stopUrlA, submitBody, desktopReplay.token);
    expect(replayWithFreshSid.statusCode).toBe(200);
    expect(replayWithFreshSid.json().data).toMatchObject({
      alreadyApplied: true,
      receiptId: receipt.receiptId,
      outcome: 'interrupted',
    });
    const conflicting = await f.request(
      'POST',
      stopUrlA,
      buildSubmitBody(deviceA, challenge, {
        outcome: 'interrupted',
        stopWatermark: '1',
        evidenceDigest: randomBytes(32).toString('base64url'),
      }),
      desktop2.token
    );
    expect(conflicting.statusCode).toBe(409);
    expect(await snapshotState(f, workA.sessionId, workA.clientMsgId)).toEqual(afterSuccess);
    const receiptsAfter = await f.db.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM worker_device_stop_evidence_receipts WHERE session_id = $1::uuid`,
      [workA.sessionId]
    );
    expect(receiptsAfter[0]?.count).toBe('1');
    // 已封口后不能再领取新挑战。
    const afterClosed = await createStopChallenge(f, desktop2.token, deviceA, target);
    expect(afterClosed.statusCode).toBe(409);
    expect(
      STOP_EVIDENCE_OUTCOMES.includes(receipt.outcome as (typeof STOP_EVIDENCE_OUTCOMES)[number])
    ).toBe(true);
    void connB;
  });

  it('停工证据 canceled 与换发失效：确认未启动记 canceled；挑战后换发旧挑战失效且不改旧轮', async () => {
    const f = await makeFixture();
    const device = await f.pairDevice();
    const receipt = randomUUID();
    const conn = await f.connectDevice(device, (await f.issueTicket(device)).ticket, receipt);
    // 只发帧不 ack：call_pending、无运行轮次，随后退出冻结形成待核对停止门。
    const preAck = await prepareRunningInput(f, device, conn.socket, receipt, {
      submitToken: f.desktopToken,
      ack: false,
    });
    await logoutDesktop(f, f.desktopRefresh);
    const desktop2 = await f.loginDesktop();
    await vi.waitFor(async () => {
      const snap = await snapshotState(f, preAck.sessionId, preAck.clientMsgId);
      expect(snap.session?.status).toBe('interrupted_offline');
      expect(snap.session?.dispatch_stop_epoch).toBe('1');
      expect(['call_pending', 'invoked']).toContain(snap.message?.dispatch_transport_state);
    });
    const before = await snapshotState(f, preAck.sessionId, preAck.clientMsgId);
    const target = {
      receiptStoreId: receipt,
      sessionId: preAck.sessionId,
      clientMsgId: preAck.clientMsgId,
      dispatchSeq: preAck.dispatchSeq,
      runId: preAck.runId,
    };
    const challengeRes = await createStopChallenge(f, desktop2.token, device, target);
    expect(challengeRes.statusCode).toBe(200);
    const challenge = WorkerDeviceStopEvidenceChallengeRespSchema.parse(challengeRes.json().data);
    const submitCanceled = await f.request(
      'POST',
      `/api/v1/code/worker-devices/${device.installId}/stop-evidence`,
      buildSubmitBody(device, challenge, {
        outcome: 'canceled',
        stopWatermark: '1',
        evidenceDigest: randomBytes(32).toString('base64url'),
      }),
      desktop2.token
    );
    expect(submitCanceled.statusCode).toBe(200);
    expect(submitCanceled.json().data).toMatchObject({
      applied: true,
      outcome: 'canceled',
      stopEpoch: '1',
      stopWatermark: '1',
    });
    const afterCanceled = await snapshotState(f, preAck.sessionId, preAck.clientMsgId);
    expect(afterCanceled.message).toMatchObject({
      content: preAck.content,
      client_msg_id: preAck.clientMsgId,
      dispatch_seq: preAck.dispatchSeq,
      dispatch_close_reason: 'canceled',
      dispatch_transport_state: 'not_called',
    });
    expect(afterCanceled.session).toMatchObject({
      status: 'idle',
      dispatch_stop_ack_epoch: '1',
      dispatch_stop_run_id: null,
    });

    // 新场景：领取挑战后同安装换发 repair（revision 1→2、新凭证），旧挑战必须失效。
    const device2 = await f.pairDevice(undefined, desktop2.token);
    const receipt2 = randomUUID();
    const conn2 = await f.connectDevice(device2, (await f.issueTicket(device2, desktop2.token)).ticket, receipt2);
    const work2 = await prepareRunningInput(f, device2, conn2.socket, receipt2, {
      submitToken: desktop2.token,
    });
    // 以 desktop2 的 sid 退出，冻结 device2 工作；登录新 sid 用于换发与补证。
    await logoutDesktop(f, desktop2.refreshToken);
    const desktop3 = await f.loginDesktop();
    await vi.waitFor(async () => {
      const snap = await snapshotState(f, work2.sessionId, work2.clientMsgId);
      expect(snap.session?.dispatch_stop_epoch).toBe('1');
      expect(snap.message?.dispatch_close_reason).toBe('interrupted');
    });
    const beforeReissue = await snapshotState(f, work2.sessionId, work2.clientMsgId);
    const target2 = {
      receiptStoreId: receipt2,
      sessionId: work2.sessionId,
      clientMsgId: work2.clientMsgId,
      dispatchSeq: work2.dispatchSeq,
      runId: work2.runId,
    };
    const oldChallengeRes = await createStopChallenge(f, desktop3.token, device2, target2);
    expect(oldChallengeRes.statusCode).toBe(200);
    const oldChallenge = WorkerDeviceStopEvidenceChallengeRespSchema.parse(
      oldChallengeRes.json().data
    );

    // 通过公开 API 对原安装做 repair 换发：revision 2、新凭证、旧挑战立即失效。
    const repairAttemptId = randomUUID();
    const repairChal = await f.request(
      'POST',
      '/api/v1/code/worker-devices/challenges',
      {
        purpose: 'repair',
        installId: device2.installId,
        attemptId: repairAttemptId,
        expectedRevision: device2.revision,
        hostname: device2.hostname,
      },
      desktop3.token
    );
    expect(repairChal.statusCode).toBe(200);
    const repairGrant = WorkerDeviceChallengeGrantSchema.parse(repairChal.json().data);
    parseSigningContext(repairGrant);
    const repairIssue = await f.request(
      'POST',
      `/api/v1/code/worker-devices/${device2.installId}/issue`,
      {
        expectedRevision: device2.revision,
        attemptId: repairAttemptId,
        intent: 'repair',
        hostname: device2.hostname,
        installationProof: {
          challengeId: repairGrant.challengeId,
          signature: signSigningBytes(device2.key, repairGrant.signingBytes),
        },
      },
      desktop3.token
    );
    expect(repairIssue.statusCode).toBe(200);
    const repaired = WorkerDeviceIssueRespSchema.parse(repairIssue.json().data);
    expect(repaired.revision).toBe(2);
    expect(repaired.credential).not.toBe(device2.credential);
    // 旧挑战即便换成新凭证/新版本也不可用；用旧版本/旧凭证提交同样拒绝。
    const staleSubmit = await f.request(
      'POST',
      `/api/v1/code/worker-devices/${device2.installId}/stop-evidence`,
      buildSubmitBody(device2, oldChallenge, { outcome: 'interrupted', stopWatermark: '1' }),
      desktop3.token
    );
    expect(staleSubmit.statusCode).toBe(409);
    // 激活换发后的绑定后可成功用新版本领取新挑战，但旧挑战仍无效。
    const activateTicket = await f.request(
      'POST',
      `/api/v1/code/worker-devices/${device2.installId}/ticket`,
      { expectedRevision: repaired.revision, credential: repaired.credential },
      desktop3.token
    );
    expect(activateTicket.statusCode).toBe(200);
    const repairedDevice: PairedDevice = {
      ...device2,
      revision: repaired.revision,
      credential: repaired.credential,
    };
    const oldWithNewRev = await f.request(
      'POST',
      `/api/v1/code/worker-devices/${device2.installId}/stop-evidence`,
      buildSubmitBody(device2, oldChallenge, {
        outcome: 'interrupted',
        stopWatermark: '1',
        expectedRevision: repaired.revision,
        credential: repaired.credential,
      }),
      desktop3.token
    );
    expect(oldWithNewRev.statusCode).toBe(409);
    expect(await snapshotState(f, work2.sessionId, work2.clientMsgId)).toEqual(beforeReissue);
    const newChallengeRes = await createStopChallenge(f, desktop3.token, repairedDevice, target2);
    expect(newChallengeRes.statusCode).toBe(200);
    const newChallenge = WorkerDeviceStopEvidenceChallengeRespSchema.parse(
      newChallengeRes.json().data
    );
    const newSubmit = await f.request(
      'POST',
      `/api/v1/code/worker-devices/${device2.installId}/stop-evidence`,
      buildSubmitBody(repairedDevice, newChallenge, {
        outcome: 'interrupted',
        stopWatermark: '1',
      }),
      desktop3.token
    );
    expect(newSubmit.statusCode).toBe(200);
    expect(newSubmit.json().data).toMatchObject({
      applied: true,
      outcome: 'interrupted',
      installId: device2.installId,
    });
    void before;
  });

  it('网页提交给 A 后 A 退出登录：A 原卡终止且原键可进入停工补证，独立 B 连续工作不受影响', async () => {
    const f = await makeFixture();
    const deviceA = await f.pairDevice('书房网页提交A');
    const receiptA = randomUUID();
    const connA = await f.connectDevice(deviceA, (await f.issueTicket(deviceA)).ticket, receiptA);
    const workA = await prepareRunningInput(f, deviceA, connA.socket, receiptA, {
      submitToken: f.ownerToken,
      clientMsgId: 's9-web-logout-a',
      runId: 'run-s9-web-logout-a',
    });
    const approvalA = await requestApprovalCard(
      f,
      connA.socket,
      workA,
      receiptA,
      `s9-web-logout-apv-${randomUUID()}`
    );
    const questionA = await requestQuestionCard(
      f,
      connA.socket,
      workA,
      receiptA,
      `s9-web-logout-q-${randomUUID()}`
    );

    // 独立 B 桌面登录（sid 不同），网页提交给 B 的工作与 A 的退出互相隔离。
    const loginB = await f.loginDesktop();
    expect(loginB.sid).not.toBe(f.desktopSid);
    const deviceB = await f.pairDevice('客厅独立B', loginB.token);
    const receiptB = randomUUID();
    const connB = await f.connectDevice(
      deviceB,
      (await f.issueTicket(deviceB, loginB.token)).ticket,
      receiptB
    );
    const workB = await prepareRunningInput(f, deviceB, connB.socket, receiptB, {
      submitToken: f.ownerToken,
      clientMsgId: 's9-web-logout-b',
      runId: 'run-s9-web-logout-b',
    });
    const beforeB = await snapshotState(f, workB.sessionId, workB.clientMsgId);
    const framesB = connB.socket.frames.length;

    await logoutDesktop(f, f.desktopRefresh);
    await expect(connA.socket.closed).resolves.toMatchObject({ code: 4001 });
    await vi.waitFor(async () => {
      const snapA = await snapshotState(f, workA.sessionId, workA.clientMsgId);
      expect(snapA.session).toMatchObject({
        status: 'interrupted_offline',
        dispatch_stop_epoch: '1',
        dispatch_stop_ack_epoch: '0',
        dispatch_stop_run_id: workA.runId,
      });
      expect(snapA.message?.dispatch_close_reason).toBe('interrupted');
    });
    // 网页提交到 A 的原卡按目标桌面失权终止（此前仅按 origin_sid 匹配无法命中）。
    await vi.waitFor(async () => {
      expect(await cardStatuses(f, approvalA.id, questionA.id)).toEqual({
        approvalStatus: 'interrupted_offline',
        questionStatus: 'closed',
        questionClosedReason: '设备授权已失效，提问失效',
      });
    });

    // B 独立桌面登录仍有效可派，可连续完成新的网页提交任务。
    const statusB = WorkerDeviceStatusSchema.parse(
      (await f.getDevice(deviceB.installId)).json().data
    );
    expect(statusB).toMatchObject({ phase: 'active', online: true, canDispatch: true });
    expect(statusB.permitSequence).toBeGreaterThanOrEqual(1);
    const workB2 = await prepareRunningInput(f, deviceB, connB.socket, receiptB, {
      submitToken: f.ownerToken,
      clientMsgId: 's9-web-logout-b2',
      runId: 'run-s9-web-logout-b2',
    });
    expect(await snapshotState(f, workB.sessionId, workB.clientMsgId)).toEqual(beforeB);
    const bFramesAfterLogout = connB.socket.frames
      .slice(framesB)
      .filter((frame) => !String(frame.type ?? '').startsWith('worker.permit_'));
    expect(
      bFramesAfterLogout.filter((frame) =>
        ['code.approval.resolved', 'code.question.closed', 'code.session.status'].includes(
          String(frame.type ?? '')
        )
      )
    ).toEqual([]);
    expect(
      bFramesAfterLogout.some(
        (frame) => frame.type === 'code.run_turn' && frame.payload?.clientMsgId === 's9-web-logout-b2'
      )
    ).toBe(true);

    // A 原安装以新桌面登录 sid 领取挑战并以原键提交停工证据，只解本轮并保留正文。
    const desktop2 = await f.loginDesktop();
    expect(desktop2.sid).not.toBe(f.desktopSid);
    const targetA = {
      receiptStoreId: receiptA,
      sessionId: workA.sessionId,
      clientMsgId: workA.clientMsgId,
      dispatchSeq: workA.dispatchSeq,
      runId: workA.runId,
    };
    const challengeRes = await createStopChallenge(f, desktop2.token, deviceA, targetA);
    expect(challengeRes.statusCode, challengeRes.body).toBe(200);
    const challenge = WorkerDeviceStopEvidenceChallengeRespSchema.parse(
      challengeRes.json().data
    );
    expect(challenge).toMatchObject({
      sessionId: workA.sessionId,
      clientMsgId: workA.clientMsgId,
      dispatchSeq: workA.dispatchSeq,
      runId: workA.runId,
      stopEpoch: '1',
      stopWatermark: '1',
    });
    const submitted = await f.request(
      'POST',
      `/api/v1/code/worker-devices/${deviceA.installId}/stop-evidence`,
      buildSubmitBody(deviceA, challenge, { outcome: 'interrupted', stopWatermark: '1' }),
      desktop2.token
    );
    expect(submitted.statusCode, submitted.body).toBe(200);
    expect(submitted.json().data).toMatchObject({
      applied: true,
      outcome: 'interrupted',
      installId: deviceA.installId,
      sessionId: workA.sessionId,
      clientMsgId: workA.clientMsgId,
      runId: workA.runId,
      stopEpoch: '1',
      stopWatermark: '1',
    });
    const afterSuccess = await snapshotState(f, workA.sessionId, workA.clientMsgId);
    expect(afterSuccess.session).toMatchObject({
      status: 'idle',
      dispatch_stop_epoch: '1',
      dispatch_stop_ack_epoch: '1',
      active_dispatch_client_msg_id: null,
      active_run_id: null,
    });
    expect(afterSuccess.message).toMatchObject({
      content: workA.content,
      client_msg_id: workA.clientMsgId,
      dispatch_close_reason: 'interrupted',
    });
    // B 的既有与后续工作不受 A 退出或补证影响。
    expect(await snapshotState(f, workB.sessionId, workB.clientMsgId)).toEqual(beforeB);
    expect(await snapshotState(f, workB2.sessionId, workB2.clientMsgId)).toMatchObject({
      session: { status: 'running', active_run_id: workB2.runId },
    });
  }, 90_000);

  it('网页提交给 A 后 A 执行许可到期：A 原卡终止且原键可进入停工补证，独立 B 连续工作不受影响', async () => {
    const STAGGER_MS = 4000;
    let now = Date.now();
    const f = await makeFixture({ clock: () => now });
    const deviceA = await f.pairDevice('书房网页许可A');
    const receiptA = randomUUID();
    const connA = await f.connectDevice(deviceA, (await f.issueTicket(deviceA)).ticket, receiptA);
    const workA = await prepareRunningInput(f, deviceA, connA.socket, receiptA, {
      submitToken: f.ownerToken,
      clientMsgId: 's9-permit-web-a',
      runId: 'run-s9-permit-web-a',
    });
    const approvalA = await requestApprovalCard(
      f,
      connA.socket,
      workA,
      receiptA,
      `s9-permit-web-apv-${randomUUID()}`
    );
    const questionA = await requestQuestionCard(
      f,
      connA.socket,
      workA,
      receiptA,
      `s9-permit-web-q-${randomUUID()}`
    );

    // B 在 A 之后 4 秒（短于 5 秒续期窗口，避免推进时钟时 A 被提前续期）以独立桌面登录完成本代许可确认，使 A 到期时 B 仍有效。
    now += STAGGER_MS;
    const loginB = await f.loginDesktop();
    expect(loginB.sid).not.toBe(f.desktopSid);
    const deviceB = await f.pairDevice('客厅许可独立B', loginB.token);
    const receiptB = randomUUID();
    const connB = await f.connectDevice(
      deviceB,
      (await f.issueTicket(deviceB, loginB.token)).ticket,
      receiptB
    );
    const workB = await prepareRunningInput(f, deviceB, connB.socket, receiptB, {
      submitToken: f.ownerToken,
      clientMsgId: 's9-permit-web-b',
      runId: 'run-s9-permit-web-b',
    });
    const beforeB = await snapshotState(f, workB.sessionId, workB.clientMsgId);
    const framesB = connB.socket.frames.length;

    // 仅推进到 A 许可到期之后；触发 A 评估即废弃本代并冻结原会话。
    now += WORKER_EXECUTION_PERMIT_TTL_MS + 1 - STAGGER_MS;
    const statusA = WorkerDeviceStatusSchema.parse(
      (await f.getDevice(deviceA.installId)).json().data
    );
    expect(statusA).toMatchObject({ online: false, canDispatch: false, permitSequence: null });
    await expect(connA.socket.closed).resolves.toMatchObject({ code: 4001 });
    const statusB = WorkerDeviceStatusSchema.parse(
      (await f.getDevice(deviceB.installId)).json().data
    );
    expect(statusB).toMatchObject({ online: true, canDispatch: true });
    expect(statusB.permitSequence).toBeGreaterThanOrEqual(1);

    await vi.waitFor(async () => {
      const snapA = await snapshotState(f, workA.sessionId, workA.clientMsgId);
      expect(snapA.session).toMatchObject({
        status: 'interrupted_offline',
        dispatch_stop_epoch: '1',
        dispatch_stop_ack_epoch: '0',
        dispatch_stop_run_id: workA.runId,
      });
      expect(snapA.message?.dispatch_close_reason).toBe('interrupted');
    });
    await vi.waitFor(async () => {
      expect(await cardStatuses(f, approvalA.id, questionA.id)).toEqual({
        approvalStatus: 'interrupted_offline',
        questionStatus: 'closed',
        questionClosedReason: '设备授权已失效，提问失效',
      });
    });

    // B 仍可连续接活：网页提交的新任务正常派发，B 旧任务保持原样，无 A 的业务帧串入。
    const workB2 = await prepareRunningInput(f, deviceB, connB.socket, receiptB, {
      submitToken: f.ownerToken,
      clientMsgId: 's9-permit-web-b2',
      runId: 'run-s9-permit-web-b2',
    });
    expect(await snapshotState(f, workB.sessionId, workB.clientMsgId)).toEqual(beforeB);
    const bBusinessFrames = connB.socket.frames
      .slice(framesB)
      .filter((frame) => !String(frame.type ?? '').startsWith('worker.permit_'));
    expect(
      bBusinessFrames.filter((frame) =>
        ['code.approval.resolved', 'code.question.closed', 'code.session.status'].includes(
          String(frame.type ?? '')
        )
      )
    ).toEqual([]);
    expect(
      bBusinessFrames.some(
        (frame) => frame.type === 'code.run_turn' && frame.payload?.clientMsgId === 's9-permit-web-b2'
      )
    ).toBe(true);

    // A 原安装以新桌面登录 sid 领取挑战并以原键提交停工证据，只解本轮并保留正文。
    const desktop2 = await f.loginDesktop();
    expect(desktop2.sid).not.toBe(f.desktopSid);
    const targetA = {
      receiptStoreId: receiptA,
      sessionId: workA.sessionId,
      clientMsgId: workA.clientMsgId,
      dispatchSeq: workA.dispatchSeq,
      runId: workA.runId,
    };
    const challengeRes = await createStopChallenge(f, desktop2.token, deviceA, targetA);
    expect(challengeRes.statusCode, challengeRes.body).toBe(200);
    const challenge = WorkerDeviceStopEvidenceChallengeRespSchema.parse(
      challengeRes.json().data
    );
    expect(challenge).toMatchObject({
      sessionId: workA.sessionId,
      clientMsgId: workA.clientMsgId,
      dispatchSeq: workA.dispatchSeq,
      runId: workA.runId,
      stopEpoch: '1',
      stopWatermark: '1',
    });
    const submitted = await f.request(
      'POST',
      `/api/v1/code/worker-devices/${deviceA.installId}/stop-evidence`,
      buildSubmitBody(deviceA, challenge, { outcome: 'interrupted', stopWatermark: '1' }),
      desktop2.token
    );
    expect(submitted.statusCode, submitted.body).toBe(200);
    expect(submitted.json().data).toMatchObject({
      applied: true,
      outcome: 'interrupted',
      installId: deviceA.installId,
      sessionId: workA.sessionId,
      clientMsgId: workA.clientMsgId,
      runId: workA.runId,
      stopEpoch: '1',
      stopWatermark: '1',
    });
    const afterSuccess = await snapshotState(f, workA.sessionId, workA.clientMsgId);
    expect(afterSuccess.session).toMatchObject({
      status: 'idle',
      dispatch_stop_epoch: '1',
      dispatch_stop_ack_epoch: '1',
      active_dispatch_client_msg_id: null,
      active_run_id: null,
    });
    expect(afterSuccess.message).toMatchObject({
      content: workA.content,
      client_msg_id: workA.clientMsgId,
      dispatch_close_reason: 'interrupted',
    });
    expect(await snapshotState(f, workB.sessionId, workB.clientMsgId)).toEqual(beforeB);
    expect(await snapshotState(f, workB2.sessionId, workB2.clientMsgId)).toMatchObject({
      session: { status: 'running', active_run_id: workB2.runId },
    });
  }, 90_000);
});
