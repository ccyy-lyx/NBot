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
  send(type: string, payload: Record<string, unknown>): void;
  sendRpcResponse(reqId: string, data: unknown): void;
}

interface DeviceConn {
  socket: DeviceSocket;
  nodeId: string;
}

interface CliConn {
  ws: WebSocket;
  frames: WireFrame[];
  nodeId: string;
}

interface ClaimFixture {
  bundle: ServerBundle;
  db: ServerBundle['dbContext'];
  home: string;
  ownerId: string;
  ownerToken: string;
  desktopToken: string;
  request(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: unknown, token?: string): Promise<any>;
  createFamily(): Promise<{ id: string; token: string }>;
  pairDevice(hostname?: string): Promise<PairedDevice>;
  issueTicket(device: PairedDevice): Promise<{ ticket: string; connectionId: string }>;
  connectDevice(device: PairedDevice, ticket: string, receiptStoreId?: string): Promise<DeviceConn>;
  connectCli(installId: string, hostname?: string): Promise<CliConn>;
  waitCliOffline(): Promise<void>;
  waitDeviceOffline(nodeId: string): Promise<void>;
  cleanup(): Promise<void>;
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

    const connectDevice: ClaimFixture['connectDevice'] = async (device, ticket, receiptStoreId = randomUUID()) => {
      const ws = new WebSocket(wsUrl, { headers: { [WORKER_DEVICE_TICKET_HEADER]: ticket } });
      const frames: WireFrame[] = [];
      const authorizedDirs: string[] = [];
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
          // 目录授权 RPC 是真实 Worker 必答项：自动确认并回传当前已知目录，保证接管后目录同步可验证。
          if (parsed.type === 'rpc.request' && typeof parsed.reqId === 'string') {
            const params = parsed.params ?? {};
            if (parsed.method === 'projects.add_dir' && typeof params.absPath === 'string' &&
                !authorizedDirs.includes(params.absPath)) {
              authorizedDirs.push(params.absPath);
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
        authorizedDirs: [],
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
            const dirs = params.authorizedDirs.filter((dir): dir is string => typeof dir === 'string');
            for (const dir of dirs) if (!cliDirs.includes(dir)) cliDirs.push(dir);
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
      return { ws, frames, nodeId: workerHub.captureCodeDispatchConnection()!.nodeId };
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
      ownerId,
      ownerToken,
      desktopToken,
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
