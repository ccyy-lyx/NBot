/**
 * M2/S6 任务锁定原电脑和原登录（apps/server，真实 WebSocket 与数据库）
 * 覆盖：先注册桌面设备再建项目/会话；直发与队列入队冻结服务端提交身份、目标项目/节点/设备与登录代；
 * 最终 socket 写出与设备落盘归属核对；同 sid 重连沿用登录代与离线队列；新登录退休旧代并拒绝旧单；
 * 旧权限代、跨节点入站、迟到成功、发前崩溃/可能已发保留正文和原键；CLI 原通道兼容。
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
  WORKER_DEVICE_EXECUTION_PERMIT_PROTOCOL,
  WORKER_DEVICE_TICKET_HEADER,
  WORKER_PERMIT_FRAMES,
  WorkerDeviceChallengeGrantSchema,
  WorkerDeviceIssueRespSchema,
  WorkerDeviceRegisteredSchema,
  WorkerDeviceSigningContextSchema,
  WorkerDeviceTicketRespSchema,
  buildWorkerDeviceSigningMessage,
  decodeWorkerDeviceSigningBytes,
  encodeWorkerDeviceSigningBytes,
  type WorkerDeviceSigningContext,
} from '../../../packages/shared/src/workerDevices.js';
import { createApp, type ServerBundle } from '../src/app.js';
import { computePermissionGeneration } from '../src/services/codeAttentionProtocol.js';
import { OWNERSHIP_INVALID_CANCEL_REASON, OWNERSHIP_POSSIBLY_SENT_REASON } from '../src/services/workerDeviceDispatch.js';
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

interface DeviceSocket {
  ws: WebSocket;
  frames: Array<{ type?: string; payload?: Record<string, unknown> }>;
  closed: Promise<{ code: number; reason: string }>;
  send(type: string, payload: Record<string, unknown>): void;
}

interface DispatchFixture {
  bundle: ServerBundle;
  db: ServerBundle['dbContext'];
  home: string;
  ownerId: string;
  ownerToken: string;
  ownerSid: string;
  desktopToken: string;
  desktopSid: string;
  dataEpoch: string;
  permissionBase: string;
  pairDevice(hostname?: string, token?: string): Promise<PairedDevice>;
  issueTicket(device: PairedDevice, token?: string): Promise<{ ticket: string; connectionId: string }>;
  connectDevice(device: PairedDevice, ticket: string, receiptStoreId?: string): Promise<{ socket: DeviceSocket; nodeId: string; registered: Record<string, unknown> }>;
  openRawSocket(headers: Record<string, string>): Promise<DeviceSocket>;
  sendHello(socket: DeviceSocket, device: PairedDevice, receiptStoreId?: string): void;
  waitFrame(socket: DeviceSocket, type: string, predicate?: (payload: Record<string, unknown>) => boolean, timeoutMs?: number): Promise<Record<string, unknown>>;
  loginDesktop(): Promise<{ token: string; sid: string }>;
  request(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: unknown, token?: string): Promise<any>;
  createProject(device: PairedDevice, name?: string): Promise<{ id: string }>;
  createSession(projectId: string, token?: string): Promise<string>;
  cleanup(): Promise<void>;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

async function createDispatchFixture(): Promise<DispatchFixture> {
  const databaseUrl = await dispatchDatabaseUrl();
  const home = await mkdtemp(path.join(tmpdir(), 'nbot-s6-device-'));
  vi.stubEnv('NBOT_HOME', home);
  const bundle = await createApp({
    databaseUrl,
    logger: false,
    masterKey: randomBytes(16).toString('hex'),
    jwtSecret: randomBytes(32).toString('hex'),
    workerToken: randomBytes(16).toString('hex'),
    enableBackupScheduler: false,
    workerGraceMs: 120,
  });
  const { dbContext: db, workerHub } = bundle;
  const sockets: DeviceSocket[] = [];
  const pendingAuthPayloads = new WeakMap<WebSocket, { device: PairedDevice; receiptStoreId: string }>();

  const request: DispatchFixture['request'] = async (method, url, payload, token) => {
    const res = await bundle.app.inject({
      method,
      url,
      ...(payload === undefined ? {} : { payload: payload as object }),
      headers: token ? { authorization: `Bearer ${token}` } : undefined,
    });
    return { statusCode: res.statusCode, headers: res.headers, json: () => res.json(), body: res.body };
  };

  try {
    const username = `s6_${randomUUID().slice(0, 8)}`;
    const password = `Test-S6-${randomUUID()}`;
    const setup = await request('POST', '/api/v1/auth/setup-owner', {
      username, displayName: '主人', password, deviceType: 'web',
    });
    expect(setup.statusCode).toBe(201);
    const ownerId = setup.json().data.user.id as string;
    const ownerToken = setup.json().data.accessToken as string;
    const ownerMe = await request('GET', '/api/v1/auth/me', undefined, ownerToken);
    expect(ownerMe.statusCode).toBe(200);
    const ownerSid = ownerMe.json().data.sid as string;

    const loginDesktop = async () => {
      const login = await request('POST', '/api/v1/auth/login', {
        username, password, deviceType: 'desktop', deviceLabel: '书房桌面',
      });
      expect(login.statusCode).toBe(200);
      const token = login.json().data.accessToken as string;
      const meLogin = await request('GET', '/api/v1/auth/me', undefined, token);
      expect(meLogin.statusCode).toBe(200);
      return { token, sid: meLogin.json().data.sid as string };
    };
    const desktop = await loginDesktop();
    const desktopToken = desktop.token;
    const desktopSid = desktop.sid;
    const me = await request('GET', '/api/v1/auth/me', undefined, ownerToken);
    const dataEpoch = me.json().data.dataEpoch as string;
    const [permRow] = await db.query<{ generation: string }>(
      'SELECT generation::text AS generation FROM code_attention_permission_state WHERE singleton'
    );
    const permissionBase = permRow!.generation;

    const pairDevice: DispatchFixture['pairDevice'] = async (hostnameInput, token = desktopToken) => {
      const key = createDeviceKey();
      const hostname = hostnameInput ?? `书房-${randomUUID().slice(0, 8)}`;
      const challenge = await request('POST', '/api/v1/code/worker-devices/challenges', {
        purpose: 'initial', clientRequestId: randomUUID(), attemptId: randomUUID(),
        installationPublicKey: key.base64url, hostname,
      }, token);
      expect(challenge.statusCode).toBe(200);
      const grant = WorkerDeviceChallengeGrantSchema.parse(challenge.json().data);
      parseSigningContext(grant);
      const issue = await request('POST', `/api/v1/code/worker-devices/${grant.installId}/issue`, {
        expectedRevision: 0, attemptId: grant.attemptId, intent: 'initial', hostname,
        installationProof: { challengeId: grant.challengeId, signature: signSigningBytes(key, grant.signingBytes) },
      }, token);
      expect(issue.statusCode).toBe(201);
      const issued = WorkerDeviceIssueRespSchema.parse(issue.json().data);
      return { installId: issued.installId, credential: issued.credential, revision: issued.revision, key, hostname };
    };

    const issueTicket: DispatchFixture['issueTicket'] = async (device, token = desktopToken) => {
      const res = await request('POST', `/api/v1/code/worker-devices/${device.installId}/ticket`, {
        expectedRevision: device.revision, credential: device.credential,
      }, token);
      expect(res.statusCode).toBe(200);
      const ticket = WorkerDeviceTicketRespSchema.parse(res.json().data);
      return { ticket: ticket.ticket, connectionId: ticket.connectionId };
    };

    const address = await bundle.app.listen({ host: '127.0.0.1', port: 0 });
    const openRawSocket: DispatchFixture['openRawSocket'] = async (headers) => {
      const ws = new WebSocket(`${address.replace(/^http/, 'ws')}/ws/worker`, { headers });
      const frames: DeviceSocket['frames'] = [];
      let resolveClosed!: (value: { code: number; reason: string }) => void;
      const closed = new Promise<{ code: number; reason: string }>((resolve) => { resolveClosed = resolve; });
      ws.on('message', (raw) => {
        try {
          const parsed = JSON.parse(String(raw)) as {
            type?: string;
            payload?: Record<string, unknown>;
            method?: string;
            reqId?: string;
            params?: Record<string, unknown>;
          };
          frames.push(parsed);
          // 设备票连接声明执行许可后完成真实挑战/授予/确认，才进入可派发状态。
          if (parsed.type === WORKER_PERMIT_FRAMES.challenge && parsed.payload && ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({
              type: WORKER_PERMIT_FRAMES.request,
              payload: {
                connectionId: parsed.payload.connectionId,
                sequence: parsed.payload.sequence,
                challengeId: parsed.payload.challengeId,
              },
            }));
          } else if (parsed.type === WORKER_PERMIT_FRAMES.granted && parsed.payload && ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({
              type: WORKER_PERMIT_FRAMES.confirm,
              payload: {
                connectionId: parsed.payload.connectionId,
                sequence: parsed.payload.sequence,
                challengeId: parsed.payload.challengeId,
              },
            }));
          }
          if (parsed.type === 'worker.registered' && parsed.payload) {
            const pending = pendingAuthPayloads.get(ws);
            if (pending) {
              // 注册确认发出后，连接元数据 ready 置真，与 Hub 实际发送顺序一致。
            }
          }
          // 目录授予 RPC 是真实 Worker 必答项：自动确认以便重连/换登录时许可对账可继续。
          if (
            parsed.type === 'rpc.request' &&
            parsed.method === 'projects.add_dir' &&
            typeof (parsed as { reqId?: string }).reqId === 'string' &&
            ws.readyState === WebSocket.OPEN
          ) {
            const reqId = (parsed as { reqId: string }).reqId;
            const params = (parsed as { params?: Record<string, unknown> }).params ?? {};
            const absPath = typeof params.absPath === 'string' ? params.absPath : '';
            ws.send(JSON.stringify({
              type: 'rpc.response',
              reqId,
              ok: true,
              data: { authorizedDirs: absPath ? [absPath] : [] },
            }));
          }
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
        send(type, payload) {
          if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type, payload }));
        },
      };
      sockets.push(socket);
      return socket;
    };

    const helloFor = (device: PairedDevice, receiptStoreId: string) => ({
      installId: device.installId,
      nodeKey: `device-${device.installId.slice(0, 8)}`,
      hostname: device.hostname,
      platform: 'win32',
      agents: { codex: { ready: true, version: 'mock-s6' } },
      authorizedDirs: [],
      authorizationSync: 3,
      dispatchProtocol: 1,
      receiptStoreId,
      contextProtocol: 1,
      executionPermit: WORKER_DEVICE_EXECUTION_PERMIT_PROTOCOL,
    });

    const waitFrame: DispatchFixture['waitFrame'] = async (socket, type, predicate, timeoutMs = 5000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const found = socket.frames.find((frame) => frame.type === type &&
          (!predicate || predicate(frame.payload ?? {})));
        if (found) return found.payload ?? {};
        if (socket.ws.readyState === WebSocket.CLOSED) break;
        await sleep(15);
      }
      throw new Error(`等待 ${type} 超时；已收到 ${JSON.stringify(socket.frames.map((frame) => frame.type))}`);
    };

    const sendHello: DispatchFixture['sendHello'] = (socket, device, receiptStoreId = randomUUID()) => {
      pendingAuthPayloads.set(socket.ws, { device, receiptStoreId });
      socket.send('worker.hello', helloFor(device, receiptStoreId));
    };

    const waitNodeForInstall = async (installId: string): Promise<string> => {
      let nodeId = '';
      await vi.waitFor(async () => {
        const [row] = await db.query<{ node_id: string | null }>(
          'SELECT node_id::text AS node_id FROM worker_device_bindings WHERE install_id = $1::uuid', [installId]
        );
        expect(row?.node_id).toBeTruthy();
        nodeId = row!.node_id!;
        expect(workerHub.captureCodeDispatchConnectionForNode(nodeId)).not.toBeNull();
      }, { timeout: 5000, interval: 20 });
      return nodeId;
    };

    const connectDevice: DispatchFixture['connectDevice'] = async (device, ticket, receiptStoreId = randomUUID()) => {
      const socket = await openRawSocket({ [WORKER_DEVICE_TICKET_HEADER]: ticket });
      sendHello(socket, device, receiptStoreId);
      const frame = await waitFrame(socket, 'worker.registered');
      const registered = WorkerDeviceRegisteredSchema.parse(frame);
      const nodeId = await waitNodeForInstall(device.installId);
      expect((registered as { workerNodeId?: string }).workerNodeId ?? nodeId).toBe(nodeId);
      return { socket, nodeId, registered: registered as Record<string, unknown> };
    };

    const createProject: DispatchFixture['createProject'] = async (device, name = 's6-probe') => {
      const res = await request('POST', '/api/v1/code/projects', {
        name, absPath: path.join(home, name, device.installId.slice(0, 8)), installId: device.installId,
      }, ownerToken);
      expect(res.statusCode).toBe(201);
      return { id: res.json().data.id as string };
    };

    const createSession: DispatchFixture['createSession'] = async (projectId, token = ownerToken) => {
      const res = await request('POST', '/api/v1/code/sessions', { projectId, agentId: 'codex' }, token);
      expect(res.statusCode).toBe(201);
      return res.json().data.id as string;
    };

    return {
      bundle, db, home, ownerId, ownerToken, ownerSid, desktopToken, desktopSid, dataEpoch, permissionBase,
      pairDevice, issueTicket, connectDevice, openRawSocket, sendHello, waitFrame, loginDesktop,
      request, createProject, createSession,
      async cleanup() {
        for (const socket of sockets) {
          try { socket.ws.terminate(); } catch { /* 忽略 */ }
        }
        await bundle.close();
        vi.unstubAllEnvs();
        await rm(home, { recursive: true, force: true, maxRetries: 5 });
      },
    };
  } catch (error) {
    for (const socket of sockets) {
      try { socket.ws.terminate(); } catch { /* 忽略 */ }
    }
    await bundle.close();
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

const cleanups: DispatchFixture[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!.cleanup();
});

async function makeFixture(): Promise<DispatchFixture> {
  const fixture = await createDispatchFixture();
  cleanups.push(fixture);
  return fixture;
}

/** 与登录令牌同一串行身份：测试侧复算权限代便于核对冻结值。 */
async function expectOwnershipColumns(
  fixture: DispatchFixture,
  table: 'code_messages' | 'code_send_queue',
  where: { sessionId: string; clientMsgId: string },
  expected: {
    submitterSid: string;
    nodeId: string;
    installId: string;
    revision: number;
    desktopSid: string;
    loginGeneration: string;
  }
): Promise<void> {
  const [row] = await fixture.db.query<Record<string, unknown>>(
    `SELECT origin_data_epoch::text AS origin_data_epoch, origin_owner_id::text AS origin_owner_id,
            origin_sid::text AS origin_sid, origin_permission_generation,
            target_project_id::text AS target_project_id, target_node_id::text AS target_node_id,
            target_channel, target_install_id::text AS target_install_id, target_revision,
            target_desktop_sid::text AS target_desktop_sid, target_login_generation::text AS target_login_generation
       FROM ${table} WHERE code_session_id = $1::uuid AND client_msg_id = $2`,
    [where.sessionId, where.clientMsgId]
  );
  expect(row).toBeTruthy();
  expect(row!.origin_data_epoch).toBe(fixture.dataEpoch);
  expect(row!.origin_owner_id).toBe(fixture.ownerId);
  expect(row!.origin_sid).toBe(expected.submitterSid);
  expect(row!.origin_permission_generation).toBe(computePermissionGeneration(fixture.permissionBase, 1));
  expect(row!.target_node_id).toBe(expected.nodeId);
  expect(row!.target_channel).toBe('desktop');
  expect(row!.target_install_id).toBe(expected.installId);
  expect(Number(row!.target_revision)).toBe(expected.revision);
  expect(row!.target_desktop_sid).toBe(expected.desktopSid);
  expect(row!.target_login_generation).toBe(expected.loginGeneration);
}

describe('M2/S6 任务锁定原电脑和原登录', () => {
  it('先注册桌面设备再建项目；直发与队列冻结原归属并派发到设备连接', async () => {
    const f = await makeFixture();
    const device = await f.pairDevice();
    const ticket = await f.issueTicket(device);
    const receiptStoreId = randomUUID();
    const { socket, nodeId } = await f.connectDevice(device, ticket.ticket, receiptStoreId);
    expect(f.bundle.workerHub.isOnline()).toBe(false);
    const project = await f.createProject(device);
    const sessionId = await f.createSession(project.id);

    const direct = await f.request('POST', `/api/v1/code/sessions/${sessionId}/messages`, {
      content: '直发到书房电脑', clientMsgId: 's6-direct-1',
    }, f.ownerToken);
    expect(direct.statusCode).toBe(201);
    const directFrame = await f.waitFrame(socket, 'code.run_turn', (payload) => payload.clientMsgId === 's6-direct-1');
    expect(directFrame.prompt).toBe('直发到书房电脑');
    expect(String(directFrame.dispatchSeq)).toBe('1');
    await expectOwnershipColumns(f, 'code_messages', { sessionId, clientMsgId: 's6-direct-1' }, {
      submitterSid: f.ownerSid, nodeId, installId: device.installId, revision: device.revision,
      desktopSid: f.desktopSid, loginGeneration: '1',
    });
    // 提交者 sid 与目标桌面 sid 分离：冻结的是服务端提交身份，不是目标电脑登录
    expect(f.ownerSid).not.toBe(f.desktopSid);

    // 直发未结束时同会话排队会被忙碌挡住，但归属已在入队事务冻结；终态后再派发到同一设备连接
    socket.send('code.queue_ack', {
      sessionId, clientMsgId: 's6-direct-1', runId: 'run-direct-1', dispatchSeq: '1',
      receiptStoreId,
    });
    await vi.waitFor(async () => {
      const [row] = await f.db.query<{ status: string }>(
        "SELECT status FROM code_turn_runs WHERE code_session_id = $1::uuid AND run_id = 'run-direct-1'", [sessionId]
      );
      expect(row?.status).toBe('running');
    });
    socket.send('code.stream', {
      sessionId, runId: 'run-direct-1', clientMsgId: 's6-direct-1', dispatchSeq: '1',
      receiptStoreId, eventId: randomUUID(), kind: 'done', content: '完成',
    });
    await vi.waitFor(async () => {
      const [row] = await f.db.query<{ status: string }>(
        'SELECT status FROM code_sessions WHERE id = $1::uuid', [sessionId]
      );
      expect(row?.status).toBe('idle');
    });

    const queued = await f.request('POST', `/api/v1/code/sessions/${sessionId}/send-queue`, {
      content: '排队到书房电脑', clientMsgId: 's6-queue-1', workflowSkill: 'auto',
    }, f.ownerToken);
    expect(queued.statusCode).toBe(201);
    const queueFrame = await f.waitFrame(socket, 'code.run_turn', (payload) => payload.clientMsgId === 's6-queue-1');
    expect(queueFrame.prompt).toBe('排队到书房电脑');
    await expectOwnershipColumns(f, 'code_send_queue', { sessionId, clientMsgId: 's6-queue-1' }, {
      submitterSid: f.ownerSid, nodeId, installId: device.installId, revision: device.revision,
      desktopSid: f.desktopSid, loginGeneration: '1',
    });
    await expectOwnershipColumns(f, 'code_messages', { sessionId, clientMsgId: 's6-queue-1' }, {
      submitterSid: f.ownerSid, nodeId, installId: device.installId, revision: device.revision,
      desktopSid: f.desktopSid, loginGeneration: '1',
    });
  });

  it('同 sid 重连沿用登录代；离线入队沿用未退休归属并在重连后派发', async () => {
    const f = await makeFixture();
    const device = await f.pairDevice();
    const firstTicket = await f.issueTicket(device);
    const first = await f.connectDevice(device, firstTicket.ticket);
    const project = await f.createProject(device);
    const sessionId = await f.createSession(project.id);
    first.socket.ws.close();
    await vi.waitFor(() => {
      expect(f.bundle.workerHub.captureCodeDispatchConnectionForNode(first.nodeId)).toBeNull();
    });
    const queued = await f.request('POST', `/api/v1/code/sessions/${sessionId}/send-queue`, {
      content: '离线入队等待原电脑', clientMsgId: 's6-offline-1',
    }, f.ownerToken);
    expect(queued.statusCode).toBe(201);
    await expectOwnershipColumns(f, 'code_send_queue', { sessionId, clientMsgId: 's6-offline-1' }, {
      submitterSid: f.ownerSid, nodeId: first.nodeId, installId: device.installId,
      revision: device.revision, desktopSid: f.desktopSid, loginGeneration: '1',
    });
    // 同 sid 取新票重连：普通重连保持登录代；离线队列项按原归属派发到新连接
    const secondTicket = await f.issueTicket(device);
    const second = await f.connectDevice(device, secondTicket.ticket);
    expect(second.nodeId).toBe(first.nodeId);
    const frame = await f.waitFrame(second.socket, 'code.run_turn', (payload) => payload.clientMsgId === 's6-offline-1');
    expect(frame.prompt).toBe('离线入队等待原电脑');
    const generations = await f.db.query<{ generation: string; sid: string; retired_at: unknown }>(
      `SELECT generation::text AS generation, sid::text AS sid, retired_at
         FROM worker_device_login_generations WHERE install_id = $1::uuid ORDER BY generation`,
      [device.installId]
    );
    expect(generations).toEqual([{ generation: '1', sid: f.desktopSid, retired_at: null }]);
    await expectOwnershipColumns(f, 'code_send_queue', { sessionId, clientMsgId: 's6-offline-1' }, {
      submitterSid: f.ownerSid, nodeId: first.nodeId, installId: device.installId,
      revision: device.revision, desktopSid: f.desktopSid, loginGeneration: '1',
    });
  });

  it('新登录退休旧登录代：旧队列单条件取消保留正文原键，新登录可继续派发，旧 sid 重连被拒', async () => {
    const f = await makeFixture();
    const device = await f.pairDevice();
    const firstTicket = await f.issueTicket(device);
    const first = await f.connectDevice(device, firstTicket.ticket);
    const project = await f.createProject(device);
    const sessionId = await f.createSession(project.id);
    first.socket.ws.close();
    await vi.waitFor(() => {
      expect(f.bundle.workerHub.captureCodeDispatchConnectionForNode(first.nodeId)).toBeNull();
    });
    const oldQueue = await f.request('POST', `/api/v1/code/sessions/${sessionId}/send-queue`, {
      content: '旧登录待发正文', clientMsgId: 's6-old-gen-1',
    }, f.ownerToken);
    expect(oldQueue.statusCode).toBe(201);
    const oldRowBefore = await f.db.query<Record<string, unknown>>(
      "SELECT id::text AS id, content, client_msg_id, origin_sid::text AS origin_sid, target_login_generation::text AS target_login_generation FROM code_send_queue WHERE code_session_id=$1::uuid AND client_msg_id='s6-old-gen-1'",
      [sessionId]
    );
    expect(oldRowBefore[0]!.target_login_generation).toBe('1');

    // 另一次桌面登录（新 sid 晚于旧登录创建）
    await sleep(25);
    const secondLogin = await f.loginDesktop();
    const secondTicket = await f.issueTicket(device, secondLogin.token);
    const second = await f.connectDevice(device, secondTicket.ticket);
    expect(second.nodeId).toBe(first.nodeId);
    // 登录代持久登记：旧代退休，新代激活
    await vi.waitFor(async () => {
      const rows = await f.db.query<Record<string, unknown>>(
        `SELECT generation::text AS generation, sid::text AS sid, retired_at, retired_reason
           FROM worker_device_login_generations WHERE install_id = $1::uuid ORDER BY generation`,
        [device.installId]
      );
      expect(rows).toHaveLength(2);
      expect(rows[0]).toMatchObject({ generation: '1', sid: f.desktopSid, retired_reason: 'replaced_by_login' });
      expect(rows[0]!.retired_at).not.toBeNull();
      expect(rows[1]).toMatchObject({ generation: '2', sid: secondLogin.sid, retired_at: null, retired_reason: null });
    });
    // 旧归属队列项被条件取消一次：保留正文与原键，旧登录代绝不派发到新连接
    await vi.waitFor(async () => {
      const [row] = await f.db.query<Record<string, unknown>>(
        "SELECT status, error, content, client_msg_id FROM code_send_queue WHERE code_session_id=$1::uuid AND client_msg_id='s6-old-gen-1'",
        [sessionId]
      );
      expect(row?.status).toBe('canceled');
      expect(row?.error).toBe(OWNERSHIP_INVALID_CANCEL_REASON);
      expect(row?.content).toBe('旧登录待发正文');
      expect(row?.client_msg_id).toBe('s6-old-gen-1');
    });
    expect(second.socket.frames.some((fr) => fr.type === 'code.run_turn' &&
      fr.payload?.clientMsgId === 's6-old-gen-1')).toBe(false);
    // 取消墓碑不删除原行；再次用旧键入队仍按原键返回旧记录，不重新派发
    const duplicateOld = await f.request('POST', `/api/v1/code/sessions/${sessionId}/send-queue`, {
      content: '旧登录待发正文', clientMsgId: 's6-old-gen-1',
    }, f.ownerToken);
    expect(duplicateOld.statusCode).toBe(200);
    expect(duplicateOld.json().data.status).toBe('canceled');

    // 新键在新登录代下冻结 generation=2 并派发成功
    const fresh = await f.request('POST', `/api/v1/code/sessions/${sessionId}/send-queue`, {
      content: '新登录新键任务', clientMsgId: 's6-new-gen-2',
    }, f.ownerToken);
    expect(fresh.statusCode).toBe(201);
    const frame = await f.waitFrame(second.socket, 'code.run_turn', (payload) => payload.clientMsgId === 's6-new-gen-2');
    expect(frame.prompt).toBe('新登录新键任务');
    await expectOwnershipColumns(f, 'code_send_queue', { sessionId, clientMsgId: 's6-new-gen-2' }, {
      submitterSid: f.ownerSid, nodeId: first.nodeId, installId: device.installId,
      revision: device.revision, desktopSid: secondLogin.sid, loginGeneration: '2',
    });

    // 旧 sid 尝试重新登记：退休登录代不可重新 hello，现有新连接不被替换
    const staleTicket = await f.issueTicket(device, f.desktopToken).catch(() => null);
    if (staleTicket) {
      const staleSocket = await f.openRawSocket({ [WORKER_DEVICE_TICKET_HEADER]: staleTicket.ticket });
      f.sendHello(staleSocket, device, randomUUID());
      const error = await f.waitFrame(staleSocket, 'worker.error');
      expect(error.code).toBe(WORKER_DEVICE_ERROR_CODES.WORKER_DEVICE_LOGIN_GENERATION_RETIRED);
      expect(second.socket.ws.readyState).toBe(WebSocket.OPEN);
    }
  });

  it('旧权限代：失效归属从未交接触发条件取消，正文和原键保留且零运行帧', async () => {
    const f = await makeFixture();
    const device = await f.pairDevice();
    const ticket = await f.issueTicket(device);
    const { socket, nodeId } = await f.connectDevice(device, ticket.ticket);
    const project = await f.createProject(device);
    const sessionId = await f.createSession(project.id);
    // 先用一次直发占住会话活动槽，使随后入队停在 queued，便于在领取前改变权限代
    const direct = await f.request('POST', `/api/v1/code/sessions/${sessionId}/messages`, {
      content: '占位运行', clientMsgId: 's6-perm-hold',
    }, f.ownerToken);
    expect(direct.statusCode).toBe(201);
    await f.waitFrame(socket, 'code.run_turn', (payload) => payload.clientMsgId === 's6-perm-hold');
    const queued = await f.request('POST', `/api/v1/code/sessions/${sessionId}/send-queue`, {
      content: '旧权限代正文', clientMsgId: 's6-perm-old-1',
    }, f.ownerToken);
    expect(queued.statusCode).toBe(201);
    await expectOwnershipColumns(f, 'code_send_queue', { sessionId, clientMsgId: 's6-perm-old-1' }, {
      submitterSid: f.ownerSid, nodeId, installId: device.installId, revision: device.revision,
      desktopSid: f.desktopSid, loginGeneration: '1',
    });
    // 推进权限代：冻结的提交者/目标登录权限代不再等于当前值
    await f.db.query('UPDATE code_attention_permission_state SET generation = generation + 1 WHERE singleton');
    await f.bundle.codeSendDispatcher.dispatchNext(sessionId);
    await vi.waitFor(async () => {
      const [row] = await f.db.query<Record<string, unknown>>(
        "SELECT status, error, content, client_msg_id, origin_permission_generation FROM code_send_queue WHERE code_session_id=$1::uuid AND client_msg_id='s6-perm-old-1'",
        [sessionId]
      );
      expect(row?.status).toBe('canceled');
      expect(row?.error).toBe(OWNERSHIP_INVALID_CANCEL_REASON);
      expect(row?.content).toBe('旧权限代正文');
      expect(row?.client_msg_id).toBe('s6-perm-old-1');
      expect(row?.origin_permission_generation).toBe(computePermissionGeneration(f.permissionBase, 1));
    });
    expect(socket.frames.some((fr) => fr.type === 'code.run_turn' &&
      fr.payload?.clientMsgId === 's6-perm-old-1')).toBe(false);
  });

  it('发前崩溃/可能已发：已落 dispatchSeq 与 call_pending 标记的失效归属禁止重派并保留正文原键证据', async () => {
    const f = await makeFixture();
    const device = await f.pairDevice();
    const ticket = await f.issueTicket(device);
    const { socket, nodeId } = await f.connectDevice(device, ticket.ticket);
    const project = await f.createProject(device);
    const sessionId = await f.createSession(project.id);
    const permissionGeneration = computePermissionGeneration(f.permissionBase, 1);
    const ownership = [
      f.dataEpoch, f.ownerId, f.ownerSid, permissionGeneration, project.id, nodeId,
      'desktop', device.installId, device.revision, f.desktopSid, '1',
    ];
    // 首帧写出前先落 dispatchSeq 与可能已发标记后崩溃：队列 sending/call_pending，消息 call_pending 有序号
    const [queueRow] = await f.db.query<{ id: string }>(
      `INSERT INTO code_send_queue (code_session_id, client_msg_id, content, workflow_skill, position, status,
              attempts, lease_token, lease_version, lease_mode, lease_transport_state, last_attempt_at,
              origin_data_epoch, origin_owner_id, origin_sid, origin_permission_generation, target_project_id,
              target_node_id, target_channel, target_install_id, target_revision, target_desktop_sid, target_login_generation)
       VALUES ($1::uuid, 's6-possible-2', '可能已发正文', 'auto', 1, 'sending', 1, 'lease-crash', 1, 'run',
               'call_pending', NOW() - INTERVAL '600 seconds',
               $2::uuid, $3::uuid, $4::uuid, $5::text, $6::uuid, $7::uuid, $8::text, $9::uuid, $10::integer, $11::uuid, $12::bigint)
       RETURNING id`,
      [sessionId, ...ownership]
    );
    expect(queueRow?.id).toBeTruthy();
    await f.db.query(
      `INSERT INTO code_messages (code_session_id, sender_type, workflow_skill, workflow_mode, content, attachments,
              client_msg_id, dispatch_stop_epoch, dispatch_transport_state, dispatch_changed_at, dispatch_seq,
              origin_data_epoch, origin_owner_id, origin_sid, origin_permission_generation, target_project_id,
              target_node_id, target_channel, target_install_id, target_revision, target_desktop_sid, target_login_generation)
       VALUES ($1::uuid, 'owner', 'auto', 'nbot', '可能已发正文', '[]'::jsonb,
               's6-possible-2', '0', 'call_pending', NOW() - INTERVAL '600 seconds', 1,
               $2::uuid, $3::uuid, $4::uuid, $5::text, $6::uuid, $7::uuid, $8::text, $9::uuid, $10::integer, $11::uuid, $12::bigint)`,
      [sessionId, ...ownership]
    );
    // 原归属失效（权限代变化）：可能已发项不得重派或标成功
    await f.db.query('UPDATE code_attention_permission_state SET generation = generation + 1 WHERE singleton');
    await f.bundle.codeSendDispatcher.reconcileSweep(Date.now() + 120_000);
    await vi.waitFor(async () => {
      const [row] = await f.db.query<Record<string, unknown>>(
        "SELECT status, error, content, client_msg_id FROM code_send_queue WHERE code_session_id=$1::uuid AND client_msg_id='s6-possible-2'",
        [sessionId]
      );
      expect(row?.status).toBe('canceled');
      expect(row?.error).toBe(OWNERSHIP_POSSIBLY_SENT_REASON);
      expect(row?.content).toBe('可能已发正文');
      expect(row?.client_msg_id).toBe('s6-possible-2');
    });
    const [message] = await f.db.query<Record<string, unknown>>(
      "SELECT dispatch_transport_state, dispatch_seq::text AS dispatch_seq, content, client_msg_id FROM code_messages WHERE code_session_id=$1::uuid AND client_msg_id='s6-possible-2'",
      [sessionId]
    );
    expect(message).toMatchObject({
      dispatch_transport_state: 'call_pending', content: '可能已发正文', client_msg_id: 's6-possible-2',
    });
    expect(message!.dispatch_seq).toBe('1');
    // 可能已发的输入绝不能被再次派发或标成功
    expect(socket.frames.filter((fr) => fr.type === 'code.run_turn' &&
      fr.payload?.clientMsgId === 's6-possible-2')).toHaveLength(0);
  });

  it('跨节点入站与迟到成功不写当前状态；新登录代可正常继续原节点新任务', async () => {
    const f = await makeFixture();
    const deviceA = await f.pairDevice('书房A');
    const deviceB = await f.pairDevice('书房B');
    const connA = await f.connectDevice(deviceA, (await f.issueTicket(deviceA)).ticket);
    const connB = await f.connectDevice(deviceB, (await f.issueTicket(deviceB)).ticket);
    expect(connA.nodeId).not.toBe(connB.nodeId);
    const projectB = await f.createProject(deviceB, 's6-b-probe');
    const sessionB = await f.createSession(projectB.id);
    const direct = await f.request('POST', `/api/v1/code/sessions/${sessionB}/messages`, {
      content: 'B电脑任务', clientMsgId: 's6-cross-1',
    }, f.ownerToken);
    expect(direct.statusCode).toBe(201);
    const frame = await f.waitFrame(connB.socket, 'code.run_turn', (payload) => payload.clientMsgId === 's6-cross-1');
    const dispatchSeq = String(frame.dispatchSeq);
    connB.socket.send('code.queue_ack', {
      sessionId: sessionB, clientMsgId: 's6-cross-1', runId: 'run-b-1', dispatchSeq, receiptStoreId: String(frame.receiptStoreId ?? ''),
    });
    await vi.waitFor(async () => {
      const [run] = await f.db.query<{ status: string }>(
        "SELECT status FROM code_turn_runs WHERE code_session_id=$1::uuid AND run_id='run-b-1'", [sessionB]
      );
      expect(run?.status).toBe('running');
    });
    // A 节点连接冒充向 B 会话发终态/成功帧：按连接节点校验拒绝，零写入
    connA.socket.send('code.stream', {
      sessionId: sessionB, runId: 'run-b-1', clientMsgId: 's6-cross-1', dispatchSeq,
      receiptStoreId: randomUUID(), eventId: randomUUID(), kind: 'done', content: 'A冒充成功',
    });
    connA.socket.send('code.queue_ack', {
      sessionId: sessionB, clientMsgId: 's6-cross-1', runId: 'run-b-1', dispatchSeq, receiptStoreId: randomUUID(),
    });
    await sleep(120);
    const [runAfterCross] = await f.db.query<{ status: string }>(
      "SELECT status FROM code_turn_runs WHERE code_session_id=$1::uuid AND run_id='run-b-1'", [sessionB]
    );
    expect(runAfterCross?.status).toBe('running');
    const events = await f.db.query<{ count: string }>(
      'SELECT COUNT(*)::text AS count FROM code_session_events WHERE code_session_id=$1::uuid', [sessionB]
    );
    expect(events[0]?.count).toBe('0');

    // 新登录退休 B 旧登录代：旧输入所有权失效，新连接迟到成功不能写旧轮或旧输入
    await sleep(25);
    const newLogin = await f.loginDesktop();
    const connB2 = await f.connectDevice(deviceB, (await f.issueTicket(deviceB, newLogin.token)).ticket);
    expect(connB2.nodeId).toBe(connB.nodeId);
    connB2.socket.send('code.queue_ack', {
      sessionId: sessionB, clientMsgId: 's6-cross-1', runId: 'run-b-1', dispatchSeq, receiptStoreId: String(frame.receiptStoreId ?? ''),
    });
    connB2.socket.send('code.stream', {
      sessionId: sessionB, runId: 'run-b-1', clientMsgId: 's6-cross-1', dispatchSeq,
      receiptStoreId: String(frame.receiptStoreId ?? ''), eventId: randomUUID(), kind: 'done',
      content: '旧登录迟到成功',
    });
    await sleep(160);
    const [runAfterLate] = await f.db.query<{ status: string }>(
      "SELECT status FROM code_turn_runs WHERE code_session_id=$1::uuid AND run_id='run-b-1'", [sessionB]
    );
    expect(runAfterLate?.status).toBe('running');
    const [inputAfterLate] = await f.db.query<{ dispatch_transport_state: string; dispatch_run_id: string }>(
      "SELECT dispatch_transport_state, dispatch_run_id FROM code_messages WHERE code_session_id=$1::uuid AND client_msg_id='s6-cross-1'",
      [sessionB]
    );
    expect(inputAfterLate?.dispatch_run_id).toBe('run-b-1');
    const eventsAfterLate = await f.db.query<{ count: string }>(
      'SELECT COUNT(*)::text AS count FROM code_session_events WHERE code_session_id=$1::uuid', [sessionB]
    );
    expect(eventsAfterLate[0]?.count).toBe('0');
    // 新登录代可正常接新任务：同节点新会话新键新归属，仍只派发到原节点新连接
    const sessionBNew = await f.createSession(projectB.id);
    const fresh = await f.request('POST', `/api/v1/code/sessions/${sessionBNew}/send-queue`, {
      content: '新登录代新任务', clientMsgId: 's6-cross-new-1',
    }, f.ownerToken);
    expect(fresh.statusCode).toBe(201);
    const newFrame = await f.waitFrame(connB2.socket, 'code.run_turn',
      (payload) => payload.clientMsgId === 's6-cross-new-1');
    expect(newFrame.prompt).toBe('新登录代新任务');
    await expectOwnershipColumns(f, 'code_send_queue', { sessionId: sessionBNew, clientMsgId: 's6-cross-new-1' }, {
      submitterSid: f.ownerSid, nodeId: connB.nodeId, installId: deviceB.installId,
      revision: deviceB.revision, desktopSid: newLogin.sid, loginGeneration: '2',
    });
  });
});
