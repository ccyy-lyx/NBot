/**
 * M2/S7 审批、停止和恢复都指向同一电脑（apps/server，真实 WebSocket 与数据库）
 * 覆盖：双桌面设备 A/B 的目录目标选择与 abs_path 冲突保留归属；审批、RPC、停止、恢复只送达原电脑；
 * A 离线时旧审批/旧 RPC 不写且不落到 B，B 正常递交；离线偏好可保存、真实占用拒绝；
 * 设备目录授权只发目标连接、换线后重放待办并忽略迟到旧回包；工作流全局目标选择。
 */
import { generateKeyPairSync, randomUUID, sign as signEd25519, type KeyObject } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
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
} from '../../../packages/shared/src/workerDevices.js';
import { createApp, type ServerBundle } from '../src/app.js';
import { dispatchDatabaseUrl } from './dispatchDatabase.js';

interface DeviceKey { privateKey: KeyObject; base64url: string }
interface PairedDevice { installId: string; credential: string; revision: number; key: DeviceKey; hostname: string }
type WireFrame = {
  type?: string; payload?: Record<string, unknown>; reqId?: string; method?: string;
  params?: Record<string, unknown>; ok?: boolean; data?: unknown;
};
interface DeviceSocket {
  ws: WebSocket;
  frames: WireFrame[];
  send(type: string, payload: Record<string, unknown>): void;
  sendRpcResponse(reqId: string, data: unknown): void;
  waitFrame(type: string, predicate?: (frame: WireFrame) => boolean, timeoutMs?: number): Promise<WireFrame>;
  waitRpc(method: string, predicate?: (params: Record<string, unknown>) => boolean, timeoutMs?: number): Promise<WireFrame>;
}

function sleep(ms: number): Promise<void> { return new Promise((resolve) => setTimeout(resolve, ms)); }

/** 执行许可协议帧（挑战/授予/请求/确认）属于连接门，不属于业务/控制帧。 */
function isDevicePermitProtocolFrame(frame: WireFrame): boolean {
  return typeof frame.type === 'string' && frame.type.startsWith('worker.permit_');
}

function createDeviceKey(): DeviceKey {
  const pair = generateKeyPairSync('ed25519');
  const spki = pair.publicKey.export({ format: 'der', type: 'spki' }) as Buffer;
  return { privateKey: pair.privateKey, base64url: Buffer.from(spki.subarray(spki.length - 32)).toString('base64url') };
}

function signSigningBytes(key: DeviceKey, signingBytes: string): string {
  return signEd25519(null, Buffer.from(signingBytes, 'base64url'), key.privateKey).toString('base64url');
}

interface RpcFixture {
  bundle: ServerBundle;
  db: ServerBundle['dbContext'];
  home: string;
  ownerId: string;
  ownerToken: string;
  desktopToken: string;
  pairDevice(hostname?: string): Promise<PairedDevice>;
  issueTicket(device: PairedDevice): Promise<string>;
  connectDevice(device: PairedDevice, ticket: string, receiptStoreId?: string, options?: { autoAddDir?: boolean }): Promise<{ socket: DeviceSocket; nodeId: string }>;
  request(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: unknown, token?: string): Promise<any>;
  createProject(device: PairedDevice, socket: DeviceSocket, nodeId: string, name: string): Promise<{ id: string; absPath: string }>;
  createSession(projectId: string): Promise<string>;
  cleanup(): Promise<void>;
}

async function createRpcFixture(): Promise<RpcFixture> {
  const databaseUrl = await dispatchDatabaseUrl();
  const home = await mkdtemp(path.join(tmpdir(), 'nbot-s7-device-'));
  vi.stubEnv('NBOT_HOME', home);
  const bundle = await createApp({
    databaseUrl, logger: false,
    masterKey: randomUUID(), jwtSecret: randomUUID(), workerToken: randomUUID(),
    enableBackupScheduler: false, workerGraceMs: 120,
  });
  const { dbContext: db, workerHub } = bundle;
  // V3：显式指定隔离 PG16.13 时必须确实跑在真实 PostgreSQL 驱动与事务上。
  if (process.env.NBOT_DISPATCH_TEST_POSTGRES_URL) expect(db.driver).toBe('postgres');
  const sockets: DeviceSocket[] = [];
  const request: RpcFixture['request'] = async (method, url, payload, token) => {
    const res = await bundle.app.inject({
      method, url,
      ...(payload === undefined ? {} : { payload: payload as object }),
      headers: token ? { authorization: `Bearer ${token}` } : undefined,
    });
    return { statusCode: res.statusCode, headers: res.headers, json: () => res.json(), body: res.body };
  };
  try {
    const username = `s7_${randomUUID().slice(0, 8)}`;
    const password = `Test-S7-${randomUUID()}`;
    const setup = await request('POST', '/api/v1/auth/setup-owner', { username, displayName: '主人', password, deviceType: 'web' });
    expect(setup.statusCode).toBe(201);
    const ownerId = setup.json().data.user.id as string;
    const ownerToken = setup.json().data.accessToken as string;
    const login = await request('POST', '/api/v1/auth/login', { username, password, deviceType: 'desktop', deviceLabel: '书房桌面' });
    expect(login.statusCode).toBe(200);
    const desktopToken = login.json().data.accessToken as string;

    const pairDevice: RpcFixture['pairDevice'] = async (hostnameInput) => {
      const key = createDeviceKey();
      const hostname = hostnameInput ?? `书房-${randomUUID().slice(0, 8)}`;
      const challenge = await request('POST', '/api/v1/code/worker-devices/challenges', {
        purpose: 'initial', clientRequestId: randomUUID(), attemptId: randomUUID(),
        installationPublicKey: key.base64url, hostname,
      }, desktopToken);
      expect(challenge.statusCode).toBe(200);
      const grant = WorkerDeviceChallengeGrantSchema.parse(challenge.json().data);
      expect(buildWorkerDeviceSigningMessage(WorkerDeviceSigningContextSchema.parse(JSON.parse(decodeWorkerDeviceSigningBytes(grant.signingBytes))))).toBeTruthy();
      const issue = await request('POST', `/api/v1/code/worker-devices/${grant.installId}/issue`, {
        expectedRevision: 0, attemptId: grant.attemptId, intent: 'initial', hostname,
        installationProof: { challengeId: grant.challengeId, signature: signSigningBytes(key, grant.signingBytes) },
      }, desktopToken);
      expect(issue.statusCode).toBe(201);
      const issued = WorkerDeviceIssueRespSchema.parse(issue.json().data);
      return { installId: issued.installId, credential: issued.credential, revision: issued.revision, key, hostname };
    };
    const issueTicket: RpcFixture['issueTicket'] = async (device) => {
      const res = await request('POST', `/api/v1/code/worker-devices/${device.installId}/ticket`, {
        expectedRevision: device.revision, credential: device.credential,
      }, desktopToken);
      expect(res.statusCode).toBe(200);
      return WorkerDeviceTicketRespSchema.parse(res.json().data).ticket;
    };

    const address = await bundle.app.listen({ host: '127.0.0.1', port: 0 });
    const connectDevice: RpcFixture['connectDevice'] = async (device, ticket, receiptStoreId = randomUUID(), options = {}) => {
      const ws = new WebSocket(`${address.replace(/^http/, 'ws')}/ws/worker`, { headers: { [WORKER_DEVICE_TICKET_HEADER]: ticket } });
      const frames: WireFrame[] = [];
      ws.on('message', (raw) => {
        try {
          const parsed = JSON.parse(String(raw)) as WireFrame;
          frames.push(parsed);
          // 设备票连接声明执行许可后完成真实挑战/授予/确认，才进入可派发/可执行 RPC 状态。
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
          if (
            options.autoAddDir &&
            parsed.type === 'rpc.request' &&
            parsed.method === 'projects.add_dir' &&
            typeof parsed.reqId === 'string' &&
            ws.readyState === WebSocket.OPEN
          ) {
            const absPath = typeof parsed.params?.absPath === 'string' ? parsed.params.absPath : '';
            ws.send(JSON.stringify({
              type: 'rpc.response',
              reqId: parsed.reqId,
              ok: true,
              data: { authorizedDirs: absPath ? [absPath] : [] },
            }));
          }
        } catch { /* 忽略非 JSON */ }
      });
      ws.on('error', () => undefined);
      await new Promise<void>((resolve, reject) => { ws.once('open', () => resolve()); ws.once('error', reject); });
      const waitFrame: DeviceSocket['waitFrame'] = async (type, predicate, timeoutMs = 5000) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          const found = frames.find((frame) => frame.type === type && (!predicate || predicate(frame)));
          if (found) return found;
          await sleep(15);
        }
        throw new Error(`等待 ${type} 超时；已收到 ${JSON.stringify(frames.map((frame) => frame.type))}`);
      };
      const waitRpc: DeviceSocket['waitRpc'] = async (method, predicate, timeoutMs = 5000) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          const found = frames.find((frame) => frame.type === 'rpc.request' && frame.method === method &&
            (!predicate || predicate(frame.params ?? {})));
          if (found) return found;
          await sleep(15);
        }
        throw new Error(`等待 rpc ${method} 超时；已收到 ${JSON.stringify(frames.filter((f) => f.type === 'rpc.request').map((f) => f.method))}`);
      };
      const socket: DeviceSocket = {
        ws, frames, waitFrame, waitRpc,
        send(type, payload) { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type, payload })); },
        sendRpcResponse(reqId, data) {
          if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'rpc.response', reqId, ok: true, data }));
        },
      };
      sockets.push(socket);
      socket.send('worker.hello', {
        installId: device.installId, nodeKey: `device-${device.installId.slice(0, 8)}`, hostname: device.hostname,
        platform: 'win32', agents: { codex: { ready: true, version: 'mock-s7' } }, authorizedDirs: [],
        authorizationSync: 3, dispatchProtocol: 1, receiptStoreId, contextProtocol: 1,
        executionPermit: WORKER_DEVICE_EXECUTION_PERMIT_PROTOCOL,
      });
      const registered = WorkerDeviceRegisteredSchema.parse((await waitFrame('worker.registered')).payload);
      const nodeId = String((registered as { workerNodeId?: string }).workerNodeId ?? '');
      await vi.waitFor(() => {
        expect(
          workerHub.captureCodeDispatchConnectionForNode(nodeId),
          `设备连接未就绪 frames=${JSON.stringify(frames.map((frame) => frame.type ?? frame.method))}`
        ).not.toBeNull();
      }, { timeout: 5000, interval: 20 });
      return { socket, nodeId };
    };

    const createSession: RpcFixture['createSession'] = async (projectId) => {
      const res = await request('POST', '/api/v1/code/sessions', { projectId, agentId: 'codex', permissionMode: 'approval' }, ownerToken);
      expect(res.statusCode).toBe(201);
      return res.json().data.id as string;
    };
    const createProject: RpcFixture['createProject'] = async (device, socket, nodeId, name) => {
      const absPath = path.join(home, name);
      const res = await request('POST', '/api/v1/code/projects', { name, absPath, installId: device.installId }, ownerToken);
      expect(res.statusCode).toBe(201);
      const rpc = await socket.waitRpc('projects.add_dir', (params) => params.absPath === absPath);
      socket.sendRpcResponse(rpc.reqId!, { authorizedDirs: [absPath] });
      await vi.waitFor(() => {
        expect(workerHub.captureCodeControlConnectionForNode(nodeId)?.authorizedDirs).toContain(absPath);
      }, { timeout: 5000, interval: 20 });
      return { id: res.json().data.id as string, absPath };
    };

    return {
      bundle, db, home, ownerId, ownerToken, desktopToken, pairDevice, issueTicket, connectDevice, request,
      createProject, createSession,
      async cleanup() {
        for (const socket of sockets) { try { socket.ws.terminate(); } catch { /* 忽略 */ } }
        await bundle.close();
        vi.unstubAllEnvs();
        await rm(home, { recursive: true, force: true, maxRetries: 5 });
      },
    };
  } catch (error) {
    for (const socket of sockets) { try { socket.ws.terminate(); } catch { /* 忽略 */ } }
    await bundle.close();
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

const cleanups: RpcFixture[] = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!.cleanup(); });
async function makeFixture(): Promise<RpcFixture> {
  const fixture = await createRpcFixture();
  cleanups.push(fixture);
  return fixture;
}

async function connectPair(f: RpcFixture): Promise<{
  a: PairedDevice; b: PairedDevice; aSocket: DeviceSocket; bSocket: DeviceSocket;
  nodeA: string; nodeB: string; rA: string; rB: string;
}> {
  const a = await f.pairDevice('书房-A');
  const b = await f.pairDevice('书房-B');
  const rA = randomUUID();
  const rB = randomUUID();
  const connA = await f.connectDevice(a, await f.issueTicket(a), rA);
  const connB = await f.connectDevice(b, await f.issueTicket(b), rB);
  expect(connA.nodeId).not.toBe(connB.nodeId);
  return { a, b, aSocket: connA.socket, bSocket: connB.socket, nodeA: connA.nodeId, nodeB: connB.nodeId, rA, rB };
}

describe('M2/S7 审批、停止和恢复都指向同一电脑', () => {
  it('双机目录目标：多候选缺目标 409，显式目标授权只发原电脑，同路径冲突保留原归属', async () => {
    const f = await makeFixture();
    const { a, b, aSocket, bSocket, nodeA, nodeB } = await connectPair(f);

    // 两台在线安装：无法从项目解析目标的建目录请求缺 installId 必须拒绝，且不发任何 RPC。
    const ambiguous = await f.request('POST', '/api/v1/code/projects', {
      name: 'ambiguous', absPath: path.join(f.home, 'ambiguous'),
    }, f.ownerToken);
    expect(ambiguous.statusCode).toBe(409);
    expect(ambiguous.json().error?.code).toBe('TARGET_REQUIRED');
    expect(aSocket.frames.some((frame) => frame.type === 'rpc.request')).toBe(false);
    expect(bSocket.frames.some((frame) => frame.type === 'rpc.request')).toBe(false);

    const projectA = await f.createProject(a, aSocket, nodeA, 'project-a');
    // 授权仅发给 A；B 收到零个 projects.add_dir / rpc.request。
    expect(aSocket.frames.some((frame) => frame.method === 'projects.add_dir' && frame.params?.absPath === projectA.absPath)).toBe(true);
    expect(bSocket.frames.filter((frame) => frame.type === 'rpc.request')).toHaveLength(0);

    // 同一绝对路径指定另一台安装：409 冲突，原项目仍归 A，不下发授权给 B。
    const conflict = await f.request('POST', '/api/v1/code/projects', {
      name: 'project-a-on-b', absPath: projectA.absPath, installId: b.installId,
    }, f.ownerToken);
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json().error?.code).toBe('CONFLICT');
    const [ownerRow] = await f.db.query<{ worker_node_id: string }>(
      'SELECT worker_node_id FROM authorized_projects WHERE id = $1::uuid', [projectA.id]
    );
    expect(ownerRow?.worker_node_id).toBe(nodeA);
    expect(bSocket.frames.some((frame) => frame.method === 'projects.add_dir')).toBe(false);

    // 双机可各授权不同路径：B 的授权只发给 B。
    const projectB = await f.createProject(b, bSocket, nodeB, 'project-b');
    expect(projectB.id).not.toBe(projectA.id);
    expect(aSocket.frames.filter((frame) => frame.method === 'projects.add_dir')).toHaveLength(1);
    expect(bSocket.frames.filter((frame) => frame.method === 'projects.add_dir')).toHaveLength(1);
  });

  it('审批与 RPC 按原电脑路由：A 离线旧审批/旧 RPC 不写且 B 零请求，B 正常递交', async () => {
    const f = await makeFixture();
    const { a, b, aSocket, bSocket, nodeA } = await connectPair(f);
    const projectA = await f.createProject(a, aSocket, nodeA, 'approval-a');
    const projectB = await f.createProject(b, bSocket, (await f.db.query<{ node_id: string }>(
      'SELECT node_id::text AS node_id FROM worker_device_bindings WHERE install_id = $1::uuid', [b.installId]
    ))[0]!.node_id, 'approval-b');
    const sessionA = await f.createSession(projectA.id);
    const sessionB = await f.createSession(projectB.id);

    const insertApproval = async (sessionId: string, suffix: string): Promise<string> => {
      const id = randomUUID();
      await f.db.query(
        `INSERT INTO code_approvals (id, code_session_id, worker_req_id, action_type, target_path, status, scope, options_json)
         VALUES ($1::uuid, $2::uuid, $3, 'file_write', 'notes.txt', 'pending', 'inside', '[]'::jsonb)`,
        [id, sessionId, `req-${suffix}-${randomUUID().slice(0, 8)}`]
      );
      await f.db.query("UPDATE code_sessions SET status = 'waiting_approval' WHERE id = $1::uuid", [sessionId]);
      return id;
    };
    const approvalA = await insertApproval(sessionA, 'a');
    const approvalB = await insertApproval(sessionB, 'b');

    // B 在线：决议只送达 B，A 零帧，数据库已决。
    const decidedB = await f.request('POST', `/api/v1/code/approvals/${approvalB}/decision`, { decision: 'reject' }, f.ownerToken);
    expect(decidedB.statusCode).toBe(200);
    await bSocket.waitFrame('code.approval_decision', (frame) => frame.payload?.sessionId === sessionB);
    expect(aSocket.frames.some((frame) => frame.type === 'code.approval_decision')).toBe(false);
    const [rowB] = await f.db.query<{ status: string }>('SELECT status FROM code_approvals WHERE id = $1::uuid', [approvalB]);
    expect(rowB?.status).toBe('rejected');

    // 准备 A 的分叉能力后断开 A：旧审批与旧 RPC 必须拒绝且零写入，绝不落到在线的 B。
    await f.db.query(
      "UPDATE code_sessions SET status = 'idle', external_session_ref = 'ref-a' WHERE id = $1::uuid", [sessionA]
    );
    await f.db.query(
      "UPDATE code_sessions SET status = 'idle', external_session_ref = 'ref-b' WHERE id = $1::uuid", [sessionB]
    );
    const bFramesBefore = bSocket.frames.length;
    aSocket.ws.close();
    await vi.waitFor(() => {
      expect(f.bundle.workerHub.captureCodeControlConnectionForNode(nodeA)).toBeNull();
    }, { timeout: 5000, interval: 20 });

    const offlineDecision = await f.request('POST', `/api/v1/code/approvals/${approvalA}/decision`, { decision: 'approve' }, f.ownerToken);
    expect(offlineDecision.statusCode).toBe(409);
    expect(offlineDecision.json().error?.code).toBe('WORKER_OFFLINE');
    const [rowA] = await f.db.query<{ status: string }>('SELECT status FROM code_approvals WHERE id = $1::uuid', [approvalA]);
    expect(rowA?.status).toBe('pending');

    const offlineFork = await f.request('POST', `/api/v1/code/sessions/${sessionA}/fork`, {}, f.ownerToken);
    expect(offlineFork.statusCode).toBe(409);
    expect(offlineFork.json().error?.code).toBe('WORKER_OFFLINE');
    const forksA = await f.db.query('SELECT id FROM code_sessions WHERE project_id = $1::uuid', [projectA.id]);
    expect(forksA).toHaveLength(1);
    // B 未收到旧审批决议、旧 RPC 或任何替代请求。
    expect(bSocket.frames.slice(bFramesBefore).filter((frame) =>
      frame.type === 'code.approval_decision' || frame.type === 'rpc.request' || frame.type === 'code.abort_session'
    )).toHaveLength(0);

    // B 正常递交 RPC：只向 B 发 code.fork_session，回包后写入新会话。
    const forkB = f.request('POST', `/api/v1/code/sessions/${sessionB}/fork`, {}, f.ownerToken);
    const rpcB = await bSocket.waitRpc('code.fork_session', (params) => params.sessionId === sessionB);
    bSocket.sendRpcResponse(rpcB.reqId!, { externalRef: 'ref-fork-b' });
    const forkedB = await forkB;
    expect(forkedB.statusCode).toBe(201);
    expect(forkedB.json().data.externalSessionRef).toBe('ref-fork-b');
    expect(aSocket.frames.filter((frame) => frame.type === 'rpc.request' && frame.method === 'code.fork_session')).toHaveLength(0);

    // 再次验证审批属于 A 且 A 仍离线：B 未残留 A 的审批决议，重连后的原连接代仍只属于 A。
    expect(bSocket.frames.some((frame) => frame.type === 'code.approval_decision' && frame.payload?.sessionId === sessionA)).toBe(false);
  });

  it('停止与恢复按原电脑：在线直达原机，离线保留待确认并在原机重连后补送；恢复不顺带落到 B', async () => {
    const f = await makeFixture();
    const { a, b, aSocket, bSocket, nodeA, nodeB, rB } = await connectPair(f);
    const projectA = await f.createProject(a, aSocket, nodeA, 'stop-a');
    const projectB = await f.createProject(b, bSocket, nodeB, 'stop-b');
    const sessionA = await f.createSession(projectA.id);
    const sessionB = await f.createSession(projectB.id);
    const sessionRecoverA = await f.createSession(projectA.id);

    // B 在线停止：只发 B 并精确 ACK 结清。
    await f.db.query(
      "UPDATE code_sessions SET status = 'running', active_run_id = 'run-b', active_dispatch_seq = '1' WHERE id = $1::uuid",
      [sessionB]
    );
    const abortB = await f.request('POST', `/api/v1/code/sessions/${sessionB}/abort`, {}, f.ownerToken);
    expect(abortB.statusCode).toBe(200);
    await bSocket.waitFrame('code.abort_session', (frame) =>
      frame.payload?.sessionId === sessionB && frame.payload?.stopEpoch === '1');
    expect(aSocket.frames.some((frame) => frame.type === 'code.abort_session')).toBe(false);
    bSocket.send('code.abort_ack', { sessionId: sessionB, stopEpoch: '1', runId: 'run-b', receiptStoreId: rB });
    await vi.waitFor(async () => {
      const [row] = await f.db.query<{ ack: string; target: string | null }>(
        `SELECT dispatch_stop_ack_epoch::text AS ack, dispatch_stop_run_id AS target FROM code_sessions WHERE id = $1::uuid`, [sessionB]
      );
      expect(row).toEqual({ ack: '1', target: null });
    }, { timeout: 5000, interval: 25 });

    // A 离线：停止版本落库但保留待确认，绝不把停止帧发给在线的 B。
    await f.db.query(
      "UPDATE code_sessions SET status = 'running', active_run_id = 'run-a', active_dispatch_seq = '1' WHERE id = $1::uuid",
      [sessionA]
    );
    await f.db.query(
      `UPDATE code_sessions SET status = 'interrupted_offline', recovery_status = 'pending',
              external_session_ref = 'ref-recover-a' WHERE id = $1::uuid`,
      [sessionRecoverA]
    );
    aSocket.ws.close();
    await vi.waitFor(() => {
      expect(f.bundle.workerHub.captureCodeControlConnectionForNode(nodeA)).toBeNull();
    }, { timeout: 5000, interval: 20 });
    const bBefore = bSocket.frames.length;
    const abortA = await f.request('POST', `/api/v1/code/sessions/${sessionA}/abort`, {}, f.ownerToken);
    expect(abortA.statusCode).toBe(200);
    const [stopA] = await f.db.query<{ stop: string; ack: string; target: string | null }>(
      `SELECT dispatch_stop_epoch::text AS stop, COALESCE(dispatch_stop_ack_epoch, 0)::text AS ack,
              dispatch_stop_run_id AS target FROM code_sessions WHERE id = $1::uuid`, [sessionA]
    );
    expect(stopA).toEqual({ stop: '1', ack: '0', target: 'run-a' });

    // 恢复请求遇到 A 离线：只返回离线说明，不写恢复状态，也不向 B 发起恢复 RPC。
    const offlineRecovery = await f.request('POST', `/api/v1/code/sessions/${sessionRecoverA}/recovery/retry`, {}, f.ownerToken);
    expect(offlineRecovery.statusCode).toBe(200);
    expect(String(offlineRecovery.json().data.error ?? '')).toContain('目标电脑离线');
    const [recoverRow] = await f.db.query<{ recovery_status: string }>(
      'SELECT recovery_status FROM code_sessions WHERE id = $1::uuid', [sessionRecoverA]
    );
    expect(recoverRow?.recovery_status).toBe('pending');
    expect(bSocket.frames.slice(bBefore).filter((frame) =>
      frame.type === 'rpc.request' || frame.type === 'code.abort_session'
    )).toHaveLength(0);

    // 原电脑 A 重连：登记后补送原停止版本；A 精确 ACK 后结清。
    const rA2 = randomUUID();
    const reconnectedA = await f.connectDevice(a, await f.issueTicket(a), rA2);
    expect(reconnectedA.nodeId).toBe(nodeA);
    const stopReplay = await reconnectedA.socket.waitFrame('code.abort_session', (frame) =>
      frame.payload?.sessionId === sessionA && frame.payload?.stopEpoch === '1');
    expect(stopReplay.payload?.runId).toBe('run-a');
    expect(bSocket.frames.some((frame) => frame.type === 'code.abort_session' && frame.payload?.sessionId === sessionA)).toBe(false);
    reconnectedA.socket.send('code.abort_ack', { sessionId: sessionA, stopEpoch: '1', runId: 'run-a', receiptStoreId: rA2 });
    await vi.waitFor(async () => {
      const [row] = await f.db.query<{ ack: string; target: string | null }>(
        `SELECT dispatch_stop_ack_epoch::text AS ack, dispatch_stop_run_id AS target FROM code_sessions WHERE id = $1::uuid`, [sessionA]
      );
      expect(row).toEqual({ ack: '1', target: null });
    }, { timeout: 5000, interval: 25 });

    // A 在线恢复：只向 A 发 code.recovery.resume，B 零请求；恢复成功写回原节点会话。
    const recovery = f.request('POST', `/api/v1/code/sessions/${sessionRecoverA}/recovery/retry`, {}, f.ownerToken);
    const resumeRpc = await reconnectedA.socket.waitRpc('code.recovery.resume', (params) => params.sessionId === sessionRecoverA);
    reconnectedA.socket.sendRpcResponse(resumeRpc.reqId!, { status: 'recovered', accountHash: 'acct-a' });
    const recovered = await recovery;
    expect(recovered.statusCode).toBe(200);
    expect(recovered.json().data.status).toBe('recovered');
    expect(bSocket.frames.filter((frame) => frame.method === 'code.recovery.resume')).toHaveLength(0);
  });

  it('离线偏好可保存但真实占用拒绝；设备目录授权换线后重放且迟到旧回包被忽略', async () => {
    const f = await makeFixture();
    const { a, b, aSocket, bSocket, nodeA, nodeB, rA } = await connectPair(f);
    const projectA = await f.createProject(a, aSocket, nodeA, 'prefs-a');
    await f.createProject(b, bSocket, nodeB, 'prefs-b');
    const sessionA = await f.createSession(projectA.id);

    // A 离线、B 在线但未占用项目 A：允许保存离线偏好，B 零帧。
    aSocket.ws.close();
    await vi.waitFor(() => {
      expect(f.bundle.workerHub.captureCodeControlConnectionForNode(nodeA)).toBeNull();
    }, { timeout: 5000, interval: 20 });
    const bBefore = bSocket.frames.length;
    const offlinePref = await f.request('PATCH', `/api/v1/code/sessions/${sessionA}/settings`, { permissionMode: 'readonly' }, f.ownerToken);
    expect(offlinePref.statusCode).toBe(200);
    expect(offlinePref.json().data.permissionMode).toBe('readonly');
    expect(bSocket.frames.slice(bBefore).filter((frame) => !isDevicePermitProtocolFrame(frame))).toHaveLength(0);

    // 外来在线安装 B 对项目 A 有真实占用记录：拒绝修改，不写库。
    await f.db.query(
      `INSERT INTO code_permission_rules (worker_node_id, project_id, action_type, match_key, created_by)
       VALUES ($1::uuid, $2::uuid, 'file_write', 'occupied-by-b', $3::uuid)`,
      [nodeB, projectA.id, f.ownerId]
    );
    const occupied = await f.request('PATCH', `/api/v1/code/sessions/${sessionA}/settings`, { permissionMode: 'full' }, f.ownerToken);
    expect(occupied.statusCode).toBe(409);
    expect(occupied.json().error?.code).toBe('WORKER_INSTALL_MISMATCH');
    const [stillReadonly] = await f.db.query<{ permission_mode: string }>(
      'SELECT permission_mode FROM code_sessions WHERE id = $1::uuid', [sessionA]
    );
    expect(stillReadonly?.permission_mode).toBe('readonly');
    expect(bSocket.frames.slice(bBefore).filter((frame) => !isDevicePermitProtocolFrame(frame))).toHaveLength(0);

    // 清除真实占用后可再次保存离线偏好。
    await f.db.query('UPDATE code_permission_rules SET revoked_at = NOW() WHERE project_id = $1::uuid', [projectA.id]);
    const prefAgain = await f.request('PATCH', `/api/v1/code/sessions/${sessionA}/settings`, { permissionMode: 'full' }, f.ownerToken);
    expect(prefAgain.statusCode).toBe(200);
    expect(prefAgain.json().data.permissionMode).toBe('full');
    expect(bSocket.frames.slice(bBefore).filter((frame) => !isDevicePermitProtocolFrame(frame))).toHaveLength(0);

    // A 重新上线后对新目录发起授权：旧连接到达 RPC 前换线，待办在新连接重放并推进授权代。
    const connA1 = await f.connectDevice(a, await f.issueTicket(a), rA);
    const latePath = path.join(f.home, 'late-grant');
    const lateProject = await f.request('POST', '/api/v1/code/projects', { name: 'late-grant', absPath: latePath, installId: a.installId }, f.ownerToken);
    expect(lateProject.statusCode).toBe(201);
    const oldRpc = await connA1.socket.waitRpc('projects.add_dir', (params) => params.absPath === latePath);
    const oldRpcId = oldRpc.reqId!;

    const rA2 = randomUUID();
    // 新连接登记后重放未确认的目录授权；B 仍零 projects.add_dir。
    // 新连接自动确认目录授予以完成许可对账（旧连接仍保留未答，验证换线重放与旧回包忽略）。
    const connA2 = await f.connectDevice(a, await f.issueTicket(a), rA2, { autoAddDir: true });
    expect(connA2.nodeId).toBe(nodeA);
    // 新连接登记后重放未确认的目录授权；B 仍零 projects.add_dir。
    const replayed = await connA2.socket.waitRpc('projects.add_dir', (params) => params.absPath === latePath);
    expect(replayed.reqId).not.toBe(oldRpcId);
    connA2.socket.sendRpcResponse(replayed.reqId!, { authorizedDirs: [projectA.absPath, latePath] });
    await vi.waitFor(() => {
      const connection = f.bundle.workerHub.captureCodeControlConnectionForNode(nodeA);
      expect(connection?.authorizedDirs).toContain(latePath);
    }, { timeout: 5000, interval: 20 });
    // 旧连接的迟到回包（旧 reqId）即使从新连接发来也已被丢弃，不覆写当前目录快照。
    connA2.socket.sendRpcResponse(oldRpcId, { authorizedDirs: ['/stale-from-old-connection'] });
    await sleep(120);
    const afterLate = f.bundle.workerHub.captureCodeControlConnectionForNode(nodeA);
    expect(afterLate?.authorizedDirs).toContain(latePath);
    expect(afterLate?.authorizedDirs).not.toContain('/stale-from-old-connection');
    expect(bSocket.frames.some((frame) => frame.method === 'projects.add_dir' && frame.params?.absPath === latePath)).toBe(false);
  });

  it('工作流全局目标：双在线缺选择器 409 TARGET_REQUIRED，显式选择按节点路由，离线目标报离线不落到他机', async () => {
    const f = await makeFixture();
    const { a, b, aSocket, bSocket, nodeA } = await connectPair(f);

    const ambiguous = await f.request('POST', '/api/v1/code/workflows/refresh', {}, f.ownerToken);
    expect(ambiguous.statusCode).toBe(409);
    expect(ambiguous.json().error?.code).toBe('TARGET_REQUIRED');
    expect(aSocket.frames.some((frame) => frame.method === 'workflow.refresh')).toBe(false);
    expect(bSocket.frames.some((frame) => frame.method === 'workflow.refresh')).toBe(false);

    const refreshB = f.request('POST', '/api/v1/code/workflows/refresh', { installId: b.installId }, f.ownerToken);
    const rpcB = await bSocket.waitRpc('workflow.refresh');
    bSocket.sendRpcResponse(rpcB.reqId!, { sourcePath: path.join(f.home, 'wf'), bundleVersion: 'v-s7', skills: [] });
    const refreshed = await refreshB;
    expect(refreshed.statusCode).toBe(200);
    expect(refreshed.json().data.bundleVersion).toBe('v-s7');
    expect(aSocket.frames.some((frame) => frame.method === 'workflow.refresh')).toBe(false);

    // A 离线时显式选择 A：直接报离线，绝不落到仍在线的 B。
    aSocket.ws.close();
    await vi.waitFor(() => {
      expect(f.bundle.workerHub.captureCodeControlConnectionForNode(nodeA)).toBeNull();
    }, { timeout: 5000, interval: 20 });
    const bCountBefore = bSocket.frames.filter((frame) => frame.method === 'workflow.refresh').length;
    const offlineA = await f.request('POST', '/api/v1/code/workflows/refresh', { installId: a.installId }, f.ownerToken);
    expect(offlineA.statusCode).toBe(409);
    expect(offlineA.json().error?.code).toBe('WORKER_OFFLINE');
    expect(bSocket.frames.filter((frame) => frame.method === 'workflow.refresh')).toHaveLength(bCountBefore);
  });
});
