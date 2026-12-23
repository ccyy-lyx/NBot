/**
 * M2/S8 普通聊天从选定电脑读文件（apps/server，真实 WebSocket 与数据库）
 * 覆盖 DR-03：双桌面设备各自授权目录放同名不同标记文件，聊天 `/read` 只按锁定目标读取；
 * 回包与送入模型前复核目标、连接代与目录授权；A 离线、多候选、零候选、既有绑定失效均零回退；
 * 同路径项目冲突 409 保留原归属；单 CLI 无选择器旧调用保持正对照。
 */
import {
  generateKeyPairSync,
  randomUUID,
  sign as signEd25519,
  type KeyObject,
} from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
  buildWorkerDeviceSigningMessage,
  decodeWorkerDeviceSigningBytes,
  WorkerDeviceSigningContextSchema,
} from '../../../packages/shared/src/workerDevices.js';
import { createApp, type ServerBundle } from '../src/app.js';
import * as llmClient from '../src/services/llmClient.js';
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
  waitRpc(
    method: string,
    predicate?: (params: Record<string, unknown>) => boolean,
    timeoutMs?: number
  ): Promise<WireFrame>;
  chatReadRpcs(): WireFrame[];
}

interface CliSocket {
  ws: WebSocket;
  frames: WireFrame[];
  chatReadRpcs(): WireFrame[];
  sendRpcResponse(reqId: string, data: unknown): void;
}

interface ChatReadFixture {
  bundle: ServerBundle;
  db: ServerBundle['dbContext'];
  home: string;
  ownerId: string;
  ownerToken: string;
  desktopToken: string;
  modelCalls: Array<{
    conversationId: string | null;
    purpose: string | undefined;
    system: string;
    aborted: boolean;
  }>;
  pairDevice(hostname?: string): Promise<PairedDevice>;
  issueTicket(device: PairedDevice): Promise<string>;
  connectDevice(
    device: PairedDevice,
    ticket: string,
    receiptStoreId?: string
  ): Promise<{ socket: DeviceSocket; nodeId: string }>;
  connectCli(installId?: string): Promise<{ socket: CliSocket; nodeId: string }>;
  connectDeviceAndAuthorize(
    device: PairedDevice,
    dir: string,
    names: { project: string; file: string; marker: string }
  ): Promise<{
    socket: DeviceSocket;
    nodeId: string;
    filePath: string;
    projectId: string;
  }>;
  request(
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    url: string,
    payload?: unknown,
    token?: string
  ): Promise<any>;
  createConversation(title?: string): Promise<string>;
  sendRead(
    conversationId: string,
    filePath: string,
    extra?: Record<string, unknown>
  ): Promise<any>;
  chatPrompts(conversationId: string): string[];
  latestReadTarget(conversationId: string): Promise<unknown>;
  userMessages(
    conversationId: string
  ): Promise<Array<{ content: string; meta: Record<string, unknown> }>>;
  cleanup(): Promise<void>;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function barrier(): { promise: Promise<void>; release: () => void } {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

function createDeviceKey(): DeviceKey {
  const pair = generateKeyPairSync('ed25519');
  const spki = pair.publicKey.export({ format: 'der', type: 'spki' }) as Buffer;
  return {
    privateKey: pair.privateKey,
    base64url: Buffer.from(spki.subarray(spki.length - 32)).toString('base64url'),
  };
}

function signSigningBytes(key: DeviceKey, signingBytes: string): string {
  return signEd25519(
    null,
    Buffer.from(signingBytes, 'base64url'),
    key.privateKey
  ).toString('base64url');
}

/** 等待某路径第 occurrence+1 次 chat.read_file RPC（从 0 计数），用于按到达顺序核对。 */
async function waitChatReadRpc(
  socket: DeviceSocket | CliSocket,
  occurrence: number,
  filePath: string,
  timeoutMs = 5000
): Promise<WireFrame> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const matches = socket.frames.filter(
      (frame) =>
        frame.type === 'rpc.request' &&
        frame.method === 'chat.read_file' &&
        frame.params?.path === filePath
    );
    if (matches.length > occurrence) return matches[occurrence]!;
    await sleep(15);
  }
  throw new Error(`等待第 ${occurrence + 1} 次 chat.read_file 超时`);
}

async function createChatReadFixture(): Promise<ChatReadFixture> {
  const databaseUrl = await dispatchDatabaseUrl();
  const home = mkdtempSync(path.join(tmpdir(), 'nbot-s8-chat-read-'));
  vi.stubEnv('NBOT_HOME', home);
  const bundle = await createApp({
    databaseUrl,
    logger: false,
    masterKey: randomUUID(),
    jwtSecret: randomUUID(),
    workerToken: randomUUID(),
    enableBackupScheduler: false,
    workerGraceMs: 120,
  });
  const { dbContext: db, workerHub } = bundle;
  // V3：指定隔离 PG16.13 时必须确实运行在真实 PostgreSQL 驱动与事务上。
  if (process.env.NBOT_DISPATCH_TEST_POSTGRES_URL) {
    expect(db.driver).toBe('postgres');
  }

  const modelCalls: ChatReadFixture['modelCalls'] = [];
  const modelMock = vi
    .spyOn(llmClient, 'streamLlmReply')
    .mockImplementation(async (options) => {
      const aborted = options.signal?.aborted ?? false;
      modelCalls.push({
        conversationId: options.usageContext?.conversationId ?? null,
        purpose: options.usageContext?.purpose,
        system: options.messages
          .filter((message) => message.role === 'system')
          .map((message) => String(message.content))
          .join('\n'),
        aborted,
      });
      return aborted
        ? { text: '', aborted: true, usage: null, toolCalls: [] }
        : { text: 'fixture reply', aborted: false, usage: null, toolCalls: [] };
    });

  const sockets: WebSocket[] = [];
  const request: ChatReadFixture['request'] = async (
    method,
    url,
    payload,
    token
  ) => {
    const res = await bundle.app.inject({
      method,
      url,
      ...(payload === undefined ? {} : { payload: payload as object }),
      headers: token ? { authorization: `Bearer ${token}` } : undefined,
    });
    return {
      statusCode: res.statusCode,
      headers: res.headers,
      json: () => res.json(),
      body: res.body,
    };
  };

  try {
    const username = `s8_${randomUUID().slice(0, 8)}`;
    const password = `Test-S8-${randomUUID()}`;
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

    const pairDevice: ChatReadFixture['pairDevice'] = async (hostnameInput) => {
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
        desktopToken
      );
      expect(challenge.statusCode).toBe(200);
      const grant = WorkerDeviceChallengeGrantSchema.parse(challenge.json().data);
      expect(
        buildWorkerDeviceSigningMessage(
          WorkerDeviceSigningContextSchema.parse(
            JSON.parse(decodeWorkerDeviceSigningBytes(grant.signingBytes))
          )
        )
      ).toBeTruthy();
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
        desktopToken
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

    const issueTicket: ChatReadFixture['issueTicket'] = async (device) => {
      const res = await request(
        'POST',
        `/api/v1/code/worker-devices/${device.installId}/ticket`,
        { expectedRevision: device.revision, credential: device.credential },
        desktopToken
      );
      expect(res.statusCode).toBe(200);
      return WorkerDeviceTicketRespSchema.parse(res.json().data).ticket;
    };

    const address = await bundle.app.listen({ host: '127.0.0.1', port: 0 });
    const wsUrl = `${address.replace(/^http/, 'ws')}/ws/worker`;

    const connectDevice: ChatReadFixture['connectDevice'] = async (
      device,
      ticket,
      receiptStoreId = randomUUID()
    ) => {
      const ws = new WebSocket(wsUrl, {
        headers: { [WORKER_DEVICE_TICKET_HEADER]: ticket },
      });
      const frames: WireFrame[] = [];
      ws.on('message', (raw) => {
        try {
          const frame = JSON.parse(String(raw)) as WireFrame;
          frames.push(frame);
          // 设备票连接完成真实执行许可确认后才可执行 chat.read_file 等可执行 RPC。
          if (frame.type === WORKER_PERMIT_FRAMES.challenge && frame.payload && ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({
              type: WORKER_PERMIT_FRAMES.request,
              payload: {
                connectionId: frame.payload.connectionId,
                sequence: frame.payload.sequence,
                challengeId: frame.payload.challengeId,
              },
            }));
          } else if (frame.type === WORKER_PERMIT_FRAMES.granted && frame.payload && ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({
              type: WORKER_PERMIT_FRAMES.confirm,
              payload: {
                connectionId: frame.payload.connectionId,
                sequence: frame.payload.sequence,
                challengeId: frame.payload.challengeId,
              },
            }));
          }
        } catch {
          /* 忽略非 JSON */
        }
      });
      ws.on('error', () => undefined);
      await new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve());
        ws.once('error', reject);
      });
      const waitFrame = async (
        type: string,
        predicate?: (frame: WireFrame) => boolean,
        timeoutMs = 5000
      ): Promise<WireFrame> => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          const found = frames.find(
            (frame) => frame.type === type && (!predicate || predicate(frame))
          );
          if (found) return found;
          await sleep(15);
        }
        throw new Error(
          `等待 ${type} 超时；已收到 ${JSON.stringify(frames.map((frame) => frame.type))}`
        );
      };
      const socket: DeviceSocket = {
        ws,
        frames,
        send(type, payload) {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type, payload }));
          }
        },
        sendRpcResponse(reqId, data) {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'rpc.response', reqId, ok: true, data }));
          }
        },
        waitRpc: async (method, predicate, timeoutMs = 5000) => {
          const deadline = Date.now() + timeoutMs;
          while (Date.now() < deadline) {
            const found = frames.find(
              (frame) =>
                frame.type === 'rpc.request' &&
                frame.method === method &&
                (!predicate || predicate(frame.params ?? {}))
            );
            if (found) return found;
            await sleep(15);
          }
          throw new Error(
            `等待 rpc ${method} 超时；已收到 ${JSON.stringify(
              frames
                .filter((frame) => frame.type === 'rpc.request')
                .map((frame) => frame.method)
            )}`
          );
        },
        chatReadRpcs: () =>
          frames.filter(
            (frame) =>
              frame.type === 'rpc.request' && frame.method === 'chat.read_file'
          ),
      };
      sockets.push(ws);
      socket.send('worker.hello', {
        installId: device.installId,
        nodeKey: `device-${device.installId.slice(0, 8)}`,
        hostname: device.hostname,
        platform: 'win32',
        agents: { codex: { ready: true, version: 'mock-s8' } },
        authorizedDirs: [],
        authorizationSync: 3,
        dispatchProtocol: 1,
        receiptStoreId,
        contextProtocol: 1,
        executionPermit: WORKER_DEVICE_EXECUTION_PERMIT_PROTOCOL,
      });
      const registered = WorkerDeviceRegisteredSchema.parse(
        (await waitFrame('worker.registered')).payload
      );
      const nodeId = registered.workerNodeId;
      await vi.waitFor(
        () => {
          expect(workerHub.captureCodeControlConnectionForNode(nodeId)).not.toBeNull();
          expect(workerHub.captureCodeDispatchConnectionForNode(nodeId)).not.toBeNull();
        },
        { timeout: 5000, interval: 20 }
      );
      return { socket, nodeId };
    };

    const connectCli: ChatReadFixture['connectCli'] = async (installIdInput) => {
      const ws = new WebSocket(wsUrl, {
        headers: { 'x-worker-token': bundle.workerHub.getExpectedToken() },
      });
      const frames: WireFrame[] = [];
      ws.on('message', (raw) => {
        let frame: WireFrame;
        try {
          frame = JSON.parse(String(raw)) as WireFrame;
        } catch {
          return;
        }
        frames.push(frame);
        if (frame.type === 'rpc.request' && frame.reqId) {
          // 目录快照必须确认；读取 RPC 留给用例手动控制时序。
          if (frame.method === 'projects.sync_dirs') {
            ws.send(
              JSON.stringify({
                type: 'rpc.response',
                reqId: frame.reqId,
                ok: true,
                data: {
                  authorizedDirs: frame.params?.authorizedDirs ?? [],
                  authorizationApplied: true,
                },
              })
            );
          } else if (frame.method !== 'chat.read_file') {
            ws.send(
              JSON.stringify({
                type: 'rpc.response',
                reqId: frame.reqId,
                ok: true,
                data: {},
              })
            );
          }
        }
      });
      ws.on('error', () => undefined);
      await new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve());
        ws.once('error', reject);
      });
      sockets.push(ws);
      ws.send(
        JSON.stringify({
          type: 'worker.hello',
          payload: {
            installId: installIdInput ?? randomUUID(),
            nodeKey: `cli-${randomUUID().slice(0, 8)}`,
            hostname: '命令行电脑',
            platform: 'win32',
            agents: { codex: { ready: true, version: 'mock-cli-s8' } },
            authorizedDirs: [],
            authorizationSync: 3,
            dispatchProtocol: 1,
            receiptStoreId: randomUUID(),
          },
        })
      );
      await vi.waitFor(
        () => {
          expect(workerHub.isQueueDispatchReady()).toBe(true);
        },
        { timeout: 5000, interval: 20 }
      );
      const nodeId = workerHub.captureCodeDispatchConnection()!.nodeId;
      const socket: CliSocket = {
        ws,
        frames,
        chatReadRpcs: () =>
          frames.filter(
            (frame) =>
              frame.type === 'rpc.request' && frame.method === 'chat.read_file'
          ),
        sendRpcResponse(reqId, data) {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'rpc.response', reqId, ok: true, data }));
          }
        },
      };
      return { socket, nodeId };
    };

    const connectDeviceAndAuthorize: ChatReadFixture['connectDeviceAndAuthorize'] =
      async (device, dir, names) => {
        mkdirSync(dir, { recursive: true });
        writeFileSync(path.join(dir, names.file), names.marker, 'utf8');
        const { socket, nodeId } = await connectDevice(
          device,
          await issueTicket(device)
        );
        const created = await request(
          'POST',
          '/api/v1/code/projects',
          { name: names.project, absPath: dir, installId: device.installId },
          ownerToken
        );
        expect(created.statusCode).toBe(201);
        const rpc = await socket.waitRpc(
          'projects.add_dir',
          (params) => params.absPath === dir
        );
        socket.sendRpcResponse(rpc.reqId!, { authorizedDirs: [dir] });
        await vi.waitFor(
          () => {
            expect(
              workerHub.captureCodeControlConnectionForNode(nodeId)?.authorizedDirs
            ).toContain(dir);
          },
          { timeout: 5000, interval: 20 }
        );
        return {
          socket,
          nodeId,
          filePath: path.join(dir, names.file),
          projectId: created.json().data.id as string,
        };
      };

    const createConversation: ChatReadFixture['createConversation'] = async (
      title = 'chat-read'
    ) => {
      const modelName = 'fixture-chat-model';
      const provider = await request(
        'POST',
        '/api/v1/settings/providers',
        {
          name: `fixture-${randomUUID().slice(0, 6)}`,
          kind: 'openai_compat',
          baseUrl: 'https://fixture.example.invalid',
          apiKey: randomUUID(),
          models: [modelName],
        },
        ownerToken
      );
      expect(provider.statusCode).toBe(201);
      const conv = await request(
        'POST',
        '/api/v1/conversations',
        {
          kind: 'dm',
          title,
          providerId: provider.json().data.id,
          modelName,
        },
        ownerToken
      );
      expect(conv.statusCode).toBe(201);
      return conv.json().data.id as string;
    };

    const sendRead: ChatReadFixture['sendRead'] = async (
      conversationId,
      filePath,
      extra = {}
    ) =>
      request(
        'POST',
        `/api/v1/conversations/${conversationId}/messages`,
        {
          content: `/read ${filePath}`,
          clientMsgId: randomUUID(),
          ...extra,
        },
        ownerToken
      );

    const chatPrompts: ChatReadFixture['chatPrompts'] = (conversationId) =>
      modelCalls
        .filter(
          (call) =>
            call.purpose === 'chat' && call.conversationId === conversationId
        )
        .map((call) => call.system);

    const latestReadTarget: ChatReadFixture['latestReadTarget'] = async (
      conversationId
    ) => {
      const [row] = await db.query<{ read_target: unknown }>(
        `SELECT meta_json->'readTarget' AS read_target
           FROM chat_messages
          WHERE conversation_id = $1::uuid
            AND sender_type = 'user'
            AND jsonb_typeof(meta_json->'readTarget') = 'object'
          ORDER BY created_at DESC, id DESC
          LIMIT 1`,
        [conversationId]
      );
      return row?.read_target ?? null;
    };

    const userMessages: ChatReadFixture['userMessages'] = async (
      conversationId
    ) => {
      const rows = await db.query<{
        content: string;
        meta_json: Record<string, unknown>;
      }>(
        `SELECT content, meta_json FROM chat_messages
          WHERE conversation_id = $1::uuid AND sender_type = 'user'
          ORDER BY created_at ASC, id ASC`,
        [conversationId]
      );
      return rows.map((row) => ({ content: row.content, meta: row.meta_json }));
    };

    return {
      bundle,
      db,
      home,
      ownerId,
      ownerToken,
      desktopToken,
      modelCalls,
      pairDevice,
      issueTicket,
      connectDevice,
      connectCli,
      connectDeviceAndAuthorize,
      request,
      createConversation,
      sendRead,
      chatPrompts,
      latestReadTarget,
      userMessages,
      async cleanup() {
        for (const socket of sockets) {
          try {
            socket.terminate();
          } catch {
            /* 忽略 */
          }
        }
        await bundle.close();
        modelMock.mockRestore();
        vi.unstubAllEnvs();
        rmSync(home, { recursive: true, force: true, maxRetries: 5 });
      },
    };
  } catch (error) {
    for (const socket of sockets) {
      try {
        socket.terminate();
      } catch {
        /* 忽略 */
      }
    }
    await bundle.close();
    modelMock.mockRestore();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
    throw error;
  }
}

const cleanups: ChatReadFixture[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length) await cleanups.pop()!.cleanup();
});
async function makeFixture(): Promise<ChatReadFixture> {
  const fixture = await createChatReadFixture();
  cleanups.push(fixture);
  return fixture;
}

async function waitForChatTurn(
  f: ChatReadFixture,
  conversationId: string,
  expectedCalls: number
): Promise<string[]> {
  await f.bundle.activeDmStreams.waitForIdle(conversationId);
  await vi.waitFor(
    () => {
      expect(f.chatPrompts(conversationId)).toHaveLength(expectedCalls);
    },
    { timeout: 5000, interval: 20 }
  );
  return f.chatPrompts(conversationId);
}

describe('M2/S8 普通聊天从选定电脑读文件（DR-03）', () => {
  it('双机同名文件按选定目标定向读取；切 B 后原请求仍锁 A，迟到回包不送模型，聊天确认绑定沿用', async () => {
    const f = await makeFixture();
    const a = await f.pairDevice('书房-A');
    const b = await f.pairDevice('书房-B');
    const devA = await f.connectDeviceAndAuthorize(
      a,
      path.join(f.home, 'authorized-a'),
      { project: 'proj-a', file: 'same-name.txt', marker: 'MARKER-FROM-STUDY-A' }
    );
    const devB = await f.connectDeviceAndAuthorize(
      b,
      path.join(f.home, 'authorized-b'),
      { project: 'proj-b', file: 'same-name.txt', marker: 'MARKER-FROM-LIVING-B' }
    );
    const conv = await f.createConversation();

    // 1) 选定 A 读取：RPC 只发 A，模型只收到 A 的标记内容，B 零读取请求。
    const first = await f.sendRead(conv, devA.filePath, {
      targetNodeId: devA.nodeId,
      installId: a.installId,
    });
    expect(first.statusCode).toBe(201);
    const rpcA0 = await waitChatReadRpc(devA.socket, 0, devA.filePath);
    expect(devB.socket.chatReadRpcs()).toHaveLength(0);
    devA.socket.sendRpcResponse(rpcA0.reqId!, {
      path: devA.filePath,
      content: 'MARKER-FROM-STUDY-A',
      truncated: false,
    });
    let prompts = await waitForChatTurn(f, conv, 1);
    expect(prompts[0]).toContain('MARKER-FROM-STUDY-A');
    expect(prompts[0]).not.toContain('MARKER-FROM-LIVING-B');
    expect(devA.socket.chatReadRpcs()).toHaveLength(1);
    expect(devB.socket.chatReadRpcs()).toHaveLength(0);

    // 2) 再次选定 A 并真实暂停回包；期间用户切到 B 发新消息（新流严格等待旧流收尾）。
    const second = await f.sendRead(conv, devA.filePath, {
      targetNodeId: devA.nodeId,
      installId: a.installId,
    });
    expect(second.statusCode).toBe(201);
    const rpcA1 = await waitChatReadRpc(devA.socket, 1, devA.filePath);
    const third = await f.sendRead(conv, devB.filePath, {
      targetNodeId: devB.nodeId,
      installId: b.installId,
    });
    expect(third.statusCode).toBe(201);
    await sleep(80);
    // 新消息已切到 B，但旧请求仍锁 A：在旧流收尾前不会再向 B 发出 A 的读取。
    expect(devB.socket.chatReadRpcs()).toHaveLength(0);

    // 放回 A 的迟到回包：旧流已被新消息中止，A 内容不得送入模型，新流随后才向 B 发起读取。
    devA.socket.sendRpcResponse(rpcA1.reqId!, {
      path: devA.filePath,
      content: 'MARKER-FROM-STUDY-A',
      truncated: false,
    });
    const rpcB = await waitChatReadRpc(devB.socket, 0, devB.filePath);
    expect(devB.socket.chatReadRpcs()).toHaveLength(1);
    expect(devA.socket.chatReadRpcs()).toHaveLength(2);
    devB.socket.sendRpcResponse(rpcB.reqId!, {
      path: devB.filePath,
      content: 'MARKER-FROM-LIVING-B',
      truncated: false,
    });
    prompts = await waitForChatTurn(f, conv, 2);
    expect(prompts[1]).toContain('MARKER-FROM-LIVING-B');
    expect(prompts[1]).not.toContain('MARKER-FROM-STUDY-A');
    // 被中止的旧轮不得另外调用模型携带 A 内容。
    expect(f.chatPrompts(conv)).toHaveLength(2);

    // 3) 该聊天已确认绑定 B：后续不带选择器的 /read 沿用 B，不再多候选报错，也不落到 A。
    const fourth = await f.sendRead(conv, devB.filePath);
    expect(fourth.statusCode).toBe(201);
    const rpcB2 = await waitChatReadRpc(devB.socket, 1, devB.filePath);
    devB.socket.sendRpcResponse(rpcB2.reqId!, {
      path: devB.filePath,
      content: 'MARKER-FROM-LIVING-B',
      truncated: false,
    });
    prompts = await waitForChatTurn(f, conv, 3);
    expect(prompts[2]).toContain('MARKER-FROM-LIVING-B');
    expect(prompts[2]).not.toContain('MARKER-FROM-STUDY-A');
    expect(devB.socket.chatReadRpcs()).toHaveLength(2);
    expect(devA.socket.chatReadRpcs()).toHaveLength(2);

    expect(await f.latestReadTarget(conv)).toEqual({
      targetNodeId: devB.nodeId,
      installId: b.installId,
    });
    const messages = await f.userMessages(conv);
    // 四条用户消息依次为：A 显式、A 显式、B 显式、沿用确认绑定 B。
    expect(messages).toHaveLength(4);
    expect(messages[0]?.meta.readTarget).toEqual({
      targetNodeId: devA.nodeId,
      installId: a.installId,
    });
    expect(messages[1]?.meta.readTarget).toEqual({
      targetNodeId: devA.nodeId,
      installId: a.installId,
    });
    expect(messages[2]?.meta.readTarget).toEqual({
      targetNodeId: devB.nodeId,
      installId: b.installId,
    });
    expect(messages[3]?.meta.readTarget).toEqual({
      targetNodeId: devB.nodeId,
      installId: b.installId,
    });
  });

  it('回包前断开 A：待决读取被拒，重连新代的迟到旧代回包不送模型，模型只留失败提示，B 零请求', async () => {
    const f = await makeFixture();
    const a = await f.pairDevice('书房-A');
    const b = await f.pairDevice('书房-B');
    const devA = await f.connectDeviceAndAuthorize(
      a,
      path.join(f.home, 'a'),
      { project: 'proj-a', file: 'same-name.txt', marker: 'MARKER-FROM-STUDY-A' }
    );
    const devB = await f.connectDeviceAndAuthorize(
      b,
      path.join(f.home, 'b'),
      { project: 'proj-b', file: 'same-name.txt', marker: 'MARKER-FROM-LIVING-B' }
    );
    const conv = await f.createConversation();

    const res = await f.sendRead(conv, devA.filePath, {
      targetNodeId: devA.nodeId,
      installId: a.installId,
    });
    expect(res.statusCode).toBe(201);
    const rpcA = await waitChatReadRpc(devA.socket, 0, devA.filePath);
    // 真实断开 A：挂起读取立即按连接中断拒绝，绝不等待超时或改投 B。
    devA.socket.ws.close();
    await vi.waitFor(
      () => {
        expect(
          f.bundle.workerHub.captureCodeControlConnectionForNode(devA.nodeId)
        ).toBeNull();
      },
      { timeout: 5000, interval: 20 }
    );

    // A 以新连接代重连；即使把旧请求的回包（含旧 reqId）从新连接发回也不得生效。
    const reconnectA = await f.connectDevice(
      a,
      await f.issueTicket(a),
      randomUUID()
    );
    expect(reconnectA.nodeId).toBe(devA.nodeId);
    reconnectA.socket.sendRpcResponse(rpcA.reqId!, {
      path: devA.filePath,
      content: 'MARKER-FROM-STUDY-A',
      truncated: false,
    });
    await sleep(80);

    const prompts = await waitForChatTurn(f, conv, 1);
    expect(prompts[0]).toContain('本机文件读取失败');
    expect(prompts[0]).not.toContain('MARKER-FROM-STUDY-A');
    expect(prompts[0]).not.toContain('MARKER-FROM-LIVING-B');
    expect(devB.socket.chatReadRpcs()).toHaveLength(0);
    expect(reconnectA.socket.chatReadRpcs()).toHaveLength(0);
    const notices = await f.db.query<{ content: string }>(
      `SELECT content FROM chat_messages
        WHERE conversation_id = $1::uuid AND sender_type = 'system'`,
      [conv]
    );
    expect(notices.some((row) => row.content.includes('本机文件读取失败'))).toBe(
      true
    );
  });

  it('回包前撤目录权：授权代变化立即拒绝待决读取，迟到回包不送模型，B 零请求', async () => {
    const f = await makeFixture();
    const a = await f.pairDevice('书房-A');
    const b = await f.pairDevice('书房-B');
    const devA = await f.connectDeviceAndAuthorize(
      a,
      path.join(f.home, 'a'),
      { project: 'proj-a', file: 'same-name.txt', marker: 'MARKER-FROM-STUDY-A' }
    );
    const devB = await f.connectDeviceAndAuthorize(
      b,
      path.join(f.home, 'b'),
      { project: 'proj-b', file: 'same-name.txt', marker: 'MARKER-FROM-LIVING-B' }
    );
    const conv = await f.createConversation();

    const res = await f.sendRead(conv, devA.filePath, {
      targetNodeId: devA.nodeId,
      installId: a.installId,
    });
    expect(res.statusCode).toBe(201);
    const rpcA = await waitChatReadRpc(devA.socket, 0, devA.filePath);

    // 真实撤权入口：删除 A 已授权的项目目录，设备确认目录收紧后推进授权代。
    const removing = f.request(
      'DELETE',
      `/api/v1/code/projects/${devA.projectId}`,
      undefined,
      f.ownerToken
    );
    const revokeRpc = await devA.socket.waitRpc(
      'projects.revoke',
      (params) => params.projectId === devA.projectId
    );
    devA.socket.sendRpcResponse(revokeRpc.reqId!, {
      projectId: devA.projectId,
      authorizationApplied: true,
      directoriesApplied: true,
      stoppedSessionIds: [],
      authorizedDirs: [],
    });
    const removed = await removing;
    expect(removed.statusCode).toBe(200);
    expect(removed.json().data.deletedId).toBe(devA.projectId);
    expect(
      f.bundle.workerHub.captureCodeControlConnectionForNode(devA.nodeId)
        ?.authorizedDirs
    ).toEqual([]);

    // 放回撤权前已发出的迟到回包：授权代已变化，内容不得送入模型。
    devA.socket.sendRpcResponse(rpcA.reqId!, {
      path: devA.filePath,
      content: 'MARKER-FROM-STUDY-A',
      truncated: false,
    });
    const prompts = await waitForChatTurn(f, conv, 1);
    expect(prompts[0]).toContain('本机文件读取失败');
    expect(prompts[0]).not.toContain('MARKER-FROM-STUDY-A');
    expect(prompts[0]).not.toContain('MARKER-FROM-LIVING-B');
    expect(devB.socket.chatReadRpcs()).toHaveLength(0);
  });

  it('回包通过即时校验后、送入模型前撤目录权：二次复验拒绝，A 内容不入模，B 零请求', async () => {
    const f = await makeFixture();
    const a = await f.pairDevice('书房-A');
    const b = await f.pairDevice('书房-B');
    const devA = await f.connectDeviceAndAuthorize(
      a,
      path.join(f.home, 'a'),
      { project: 'proj-a', file: 'same-name.txt', marker: 'MARKER-FROM-STUDY-A' }
    );
    const devB = await f.connectDeviceAndAuthorize(
      b,
      path.join(f.home, 'b'),
      { project: 'proj-b', file: 'same-name.txt', marker: 'MARKER-FROM-LIVING-B' }
    );
    const conv = await f.createConversation();

    // 在读取回包返回后真实暂停，模拟回包到送入模型之间的授权变化窗口。
    const originalRead = f.bundle.chatHooks.readLocalFile!;
    const afterReply = barrier();
    const reached = barrier();
    f.bundle.chatHooks.readLocalFile = async (params) => {
      const result = await originalRead(params);
      reached.release();
      await afterReply.promise;
      return result;
    };

    const res = await f.sendRead(conv, devA.filePath, {
      targetNodeId: devA.nodeId,
      installId: a.installId,
    });
    expect(res.statusCode).toBe(201);
    const rpcA = await waitChatReadRpc(devA.socket, 0, devA.filePath);
    devA.socket.sendRpcResponse(rpcA.reqId!, {
      path: devA.filePath,
      content: 'MARKER-FROM-STUDY-A',
      truncated: false,
    });
    await reached.promise;

    // 回包已通过即时校验；在送入模型前完成撤目录权（推进授权代）。
    const removing = f.request(
      'DELETE',
      `/api/v1/code/projects/${devA.projectId}`,
      undefined,
      f.ownerToken
    );
    const revokeRpc = await devA.socket.waitRpc(
      'projects.revoke',
      (params) => params.projectId === devA.projectId
    );
    devA.socket.sendRpcResponse(revokeRpc.reqId!, {
      projectId: devA.projectId,
      authorizationApplied: true,
      directoriesApplied: true,
      stoppedSessionIds: [],
      authorizedDirs: [],
    });
    expect((await removing).statusCode).toBe(200);
    afterReply.release();

    const prompts = await waitForChatTurn(f, conv, 1);
    expect(prompts[0]).toContain('本机文件读取失败');
    expect(prompts[0]).not.toContain('MARKER-FROM-STUDY-A');
    expect(prompts[0]).not.toContain('MARKER-FROM-LIVING-B');
    expect(devB.socket.chatReadRpcs()).toHaveLength(0);
  });

  it('零候选提示未配置；未知/待确认目标 409/404 且零 RPC；双候选缺目标 409 TARGET_REQUIRED，离线目标绝不回退', async () => {
    const f = await makeFixture();
    const conv = await f.createConversation();

    // 零候选：没有任何登记电脑时提示未配置，不落消息、不发 RPC。
    const zero = await f.sendRead(conv, path.join(f.home, 'none.txt'));
    expect(zero.statusCode).toBe(409);
    expect(zero.json().error?.code).toBe('CHAT_READ_TARGET_NOT_CONFIGURED');
    expect(String(zero.json().error?.userMessage ?? '')).toContain('电脑');
    expect(await f.userMessages(conv)).toHaveLength(0);

    // 仅签发待确认绑定（未取票激活、无节点）：仍不算有效目标。
    const pendingDevice = await f.pairDevice('待确认的书房');
    const pendingExplicit = await f.sendRead(
      conv,
      path.join(f.home, 'pending.txt'),
      { installId: pendingDevice.installId }
    );
    expect(pendingExplicit.statusCode).toBe(409);
    expect(String(pendingExplicit.json().error?.userMessage ?? '')).toContain(
      '配对'
    );
    // 未知安装号按 404 隐藏，不泄露是否存在。
    const unknownInstall = await f.sendRead(conv, path.join(f.home, 'x.txt'), {
      installId: randomUUID(),
    });
    expect(unknownInstall.statusCode).toBe(404);
    expect(unknownInstall.json().error?.code).toBe('NOT_FOUND');
    // 非法 UUID 格式直接 400。
    const malformed = await f.sendRead(conv, path.join(f.home, 'x.txt'), {
      targetNodeId: 'not-a-uuid',
    });
    expect(malformed.statusCode).toBe(400);
    expect(await f.userMessages(conv)).toHaveLength(0);

    // 双机在线：无选择器多候选 409 TARGET_REQUIRED，零 RPC。
    const a = await f.pairDevice('书房-A');
    const b = await f.pairDevice('客厅-B');
    const devA = await f.connectDeviceAndAuthorize(
      a,
      path.join(f.home, 'a'),
      { project: 'proj-a', file: 'same-name.txt', marker: 'MARKER-FROM-STUDY-A' }
    );
    const devB = await f.connectDeviceAndAuthorize(
      b,
      path.join(f.home, 'b'),
      { project: 'proj-b', file: 'same-name.txt', marker: 'MARKER-FROM-LIVING-B' }
    );
    const ambiguous = await f.sendRead(conv, devA.filePath);
    expect(ambiguous.statusCode).toBe(409);
    expect(ambiguous.json().error?.code).toBe('TARGET_REQUIRED');
    expect(String(ambiguous.json().error?.userMessage ?? '')).toContain('选择');
    expect(devA.socket.chatReadRpcs()).toHaveLength(0);
    expect(devB.socket.chatReadRpcs()).toHaveLength(0);

    // 显式选择两机但节点与安装号不一致：409，零 RPC。
    const mismatch = await f.sendRead(conv, devA.filePath, {
      targetNodeId: devA.nodeId,
      installId: b.installId,
    });
    expect(mismatch.statusCode).toBe(409);
    expect(mismatch.json().error?.code).toBe('CHAT_READ_TARGET_INVALID');
    const foreignNode = await f.sendRead(conv, devA.filePath, {
      targetNodeId: randomUUID(),
    });
    expect(foreignNode.statusCode).toBe(409);
    expect(foreignNode.json().error?.code).toBe('CHAT_READ_TARGET_INVALID');
    expect(devA.socket.chatReadRpcs()).toHaveLength(0);
    expect(devB.socket.chatReadRpcs()).toHaveLength(0);
    expect(await f.userMessages(conv)).toHaveLength(0);

    // A 离线、B 在线：无目标仍是多候选 409 TARGET_REQUIRED，绝不悄悄选在线的 B。
    devA.socket.ws.close();
    await vi.waitFor(
      () => {
        expect(
          f.bundle.workerHub.captureCodeControlConnectionForNode(devA.nodeId)
        ).toBeNull();
      },
      { timeout: 5000, interval: 20 }
    );
    const twoWithOffline = await f.sendRead(conv, devA.filePath);
    expect(twoWithOffline.statusCode).toBe(409);
    expect(twoWithOffline.json().error?.code).toBe('TARGET_REQUIRED');
    expect(devB.socket.chatReadRpcs()).toHaveLength(0);

    // 显式选定离线的 A：提示该机离线、零 RPC，绝不落到在线的 B。
    const offlineA = await f.sendRead(conv, devA.filePath, {
      targetNodeId: devA.nodeId,
      installId: a.installId,
    });
    expect(offlineA.statusCode).toBe(409);
    expect(offlineA.json().error?.code).toBe('WORKER_OFFLINE');
    expect(String(offlineA.json().error?.userMessage ?? '')).toContain('离线');
    expect(String(offlineA.json().error?.userMessage ?? '')).toContain('书房-A');
    expect(devB.socket.chatReadRpcs()).toHaveLength(0);
    expect(await f.userMessages(conv)).toHaveLength(0);
  });

  it('聊天已确认绑定失效（A 明确重配换版）不降级为单机推断，绝不落到在线的 B', async () => {
    const f = await makeFixture();
    const a = await f.pairDevice('书房-A');
    const b = await f.pairDevice('客厅-B');
    const devA = await f.connectDeviceAndAuthorize(
      a,
      path.join(f.home, 'a'),
      { project: 'proj-a', file: 'same-name.txt', marker: 'MARKER-FROM-STUDY-A' }
    );
    const devB = await f.connectDeviceAndAuthorize(
      b,
      path.join(f.home, 'b'),
      { project: 'proj-b', file: 'same-name.txt', marker: 'MARKER-FROM-LIVING-B' }
    );
    const conv = await f.createConversation();

    // 1) 先建立该聊天的确认绑定 A（真实读取成功并落 meta）。
    const first = await f.sendRead(conv, devA.filePath, {
      targetNodeId: devA.nodeId,
      installId: a.installId,
    });
    expect(first.statusCode).toBe(201);
    const rpcA = await waitChatReadRpc(devA.socket, 0, devA.filePath);
    devA.socket.sendRpcResponse(rpcA.reqId!, {
      path: devA.filePath,
      content: 'MARKER-FROM-STUDY-A',
      truncated: false,
    });
    const prompts = await waitForChatTurn(f, conv, 1);
    expect(prompts[0]).toContain('MARKER-FROM-STUDY-A');
    expect(await f.latestReadTarget(conv)).toEqual({
      targetNodeId: devA.nodeId,
      installId: a.installId,
    });

    // 2) A 通过真实 repair 流程换发新版本：绑定进入 pending，旧版本身份失效。
    const attemptId = randomUUID();
    const challenge = await f.request(
      'POST',
      '/api/v1/code/worker-devices/challenges',
      {
        purpose: 'repair',
        installId: a.installId,
        attemptId,
        expectedRevision: a.revision,
        hostname: a.hostname,
      },
      f.desktopToken
    );
    expect(challenge.statusCode).toBe(200);
    const grant = WorkerDeviceChallengeGrantSchema.parse(challenge.json().data);
    const issue = await f.request(
      'POST',
      `/api/v1/code/worker-devices/${a.installId}/issue`,
      {
        expectedRevision: a.revision,
        attemptId,
        intent: 'repair',
        hostname: a.hostname,
        installationProof: {
          challengeId: grant.challengeId,
          signature: signSigningBytes(a.key, grant.signingBytes),
        },
      },
      f.desktopToken
    );
    expect(issue.statusCode).toBe(200);
    expect(WorkerDeviceIssueRespSchema.parse(issue.json().data).revision).toBe(
      a.revision + 1
    );

    // 3) 无显式目标：聊天既有绑定 A 已失效 → 409 且提示重新选择，不得降级为单机推断或落到在线 B。
    const staleBinding = await f.sendRead(conv, devA.filePath);
    expect(staleBinding.statusCode).toBe(409);
    expect(staleBinding.json().error?.code).toBe('WORKER_OFFLINE');
    expect(String(staleBinding.json().error?.userMessage ?? '')).toContain(
      '重新选择'
    );
    // 4) 显式指定 A 的安装号或节点号：同样拒绝，B 全程零读取 RPC。
    const staleInstall = await f.sendRead(conv, devA.filePath, {
      installId: a.installId,
    });
    expect(staleInstall.statusCode).toBe(409);
    expect(String(staleInstall.json().error?.userMessage ?? '')).toContain('配对');
    const staleNode = await f.sendRead(conv, devA.filePath, {
      targetNodeId: devA.nodeId,
    });
    expect(staleNode.statusCode).toBe(409);
    expect(staleNode.json().error?.code).toBe('CHAT_READ_TARGET_INVALID');
    // 5) 绑定进入已停用（revoked）墓碑后（S9 真实撤销入口落地前的等价库内状态）：
    //    既有绑定与显式目标继续拒绝，B 仍零请求，不降级单机推断。
    await f.db.query(
      `UPDATE worker_device_bindings SET phase = 'revoked', credential_hash = NULL
        WHERE install_id = $1::uuid`,
      [a.installId]
    );
    const revokedBinding = await f.sendRead(conv, devA.filePath);
    expect(revokedBinding.statusCode).toBe(409);
    expect(revokedBinding.json().error?.code).toBe('WORKER_DEVICE_REVOKED');
    expect(String(revokedBinding.json().error?.userMessage ?? '')).toContain(
      '停用'
    );
    const revokedInstall = await f.sendRead(conv, devA.filePath, {
      installId: a.installId,
    });
    expect(revokedInstall.statusCode).toBe(409);
    expect(revokedInstall.json().error?.code).toBe('WORKER_DEVICE_REVOKED');
    expect(devB.socket.chatReadRpcs()).toHaveLength(0);
    // 失效请求均未新增消息与模型调用。
    expect(await f.userMessages(conv)).toHaveLength(1);
    expect(f.chatPrompts(conv)).toHaveLength(1);
  });

  it('同路径项目冲突仍 409 并保留原归属；目标设备的授权与读取不串到另一台', async () => {
    const f = await makeFixture();
    const a = await f.pairDevice('书房-A');
    const b = await f.pairDevice('客厅-B');
    const devA = await f.connectDeviceAndAuthorize(
      a,
      path.join(f.home, 'shared-path'),
      { project: 'proj-a', file: 'same-name.txt', marker: 'MARKER-FROM-STUDY-A' }
    );
    const connB = await f.connectDevice(b, await f.issueTicket(b));

    const conflict = await f.request(
      'POST',
      '/api/v1/code/projects',
      {
        name: 'proj-b-conflict',
        absPath: path.dirname(devA.filePath),
        installId: b.installId,
      },
      f.ownerToken
    );
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json().error?.code).toBe('CONFLICT');
    const [ownerRow] = await f.db.query<{ worker_node_id: string }>(
      'SELECT worker_node_id::text AS worker_node_id FROM authorized_projects WHERE id = $1::uuid',
      [devA.projectId]
    );
    expect(ownerRow?.worker_node_id).toBe(devA.nodeId);
    expect(
      connB.socket.frames.some(
        (frame) =>
          frame.type === 'rpc.request' &&
          (frame.method === 'projects.add_dir' || frame.method === 'chat.read_file')
      )
    ).toBe(false);

    // 原归属仍可正常按 A 读取。
    const conv = await f.createConversation();
    const res = await f.sendRead(conv, devA.filePath, {
      targetNodeId: devA.nodeId,
      installId: a.installId,
    });
    expect(res.statusCode).toBe(201);
    const rpcA = await waitChatReadRpc(devA.socket, 0, devA.filePath);
    devA.socket.sendRpcResponse(rpcA.reqId!, {
      path: devA.filePath,
      content: 'MARKER-FROM-STUDY-A',
      truncated: false,
    });
    const prompts = await waitForChatTurn(f, conv, 1);
    expect(prompts[0]).toContain('MARKER-FROM-STUDY-A');
    expect(connB.socket.chatReadRpcs()).toHaveLength(0);
  });

  it('单 CLI 无选择器保持正对照兼容；与桌面并存时无目标仍要求选择，显式节点可定向', async () => {
    const f = await makeFixture();
    const cli = await f.connectCli();
    const conv = await f.createConversation('cli-chat');
    const cliFile = path.join(f.home, 'cli-only', 'notes.txt');

    // 1) 仅单 CLI 在线：无选择器 /read 沿用单机入口，正对照读取成功并写入确认绑定。
    const single = await f.sendRead(conv, cliFile);
    expect(single.statusCode).toBe(201);
    const cliRpc = await waitChatReadRpc(cli.socket, 0, cliFile);
    cli.socket.sendRpcResponse(cliRpc.reqId!, {
      path: cliFile,
      content: 'MARKER-FROM-CLI',
      truncated: false,
    });
    const prompts = await waitForChatTurn(f, conv, 1);
    expect(prompts[0]).toContain('MARKER-FROM-CLI');
    expect(await f.latestReadTarget(conv)).toEqual({
      targetNodeId: cli.nodeId,
      installId: null,
    });

    // 2) 加入在线桌面设备：新会话无目标变成多候选 409，CLI 与桌面均零读取 RPC。
    const b = await f.pairDevice('客厅-B');
    const devB = await f.connectDeviceAndAuthorize(
      b,
      path.join(f.home, 'b'),
      { project: 'proj-b', file: 'same-name.txt', marker: 'MARKER-FROM-LIVING-B' }
    );
    const other = await f.createConversation('multi-chat');
    const ambiguous = await f.sendRead(other, cliFile);
    expect(ambiguous.statusCode).toBe(409);
    expect(ambiguous.json().error?.code).toBe('TARGET_REQUIRED');
    expect(cli.socket.chatReadRpcs()).toHaveLength(1);
    expect(devB.socket.chatReadRpcs()).toHaveLength(0);

    // 3) 原聊天已有确认绑定 CLI：仍沿用 CLI 节点，不因多目标改为报错或落到桌面。
    const follow = await f.sendRead(conv, cliFile);
    expect(follow.statusCode).toBe(201);
    const cliRpc2 = await waitChatReadRpc(cli.socket, 1, cliFile);
    cli.socket.sendRpcResponse(cliRpc2.reqId!, {
      path: cliFile,
      content: 'MARKER-FROM-CLI',
      truncated: false,
    });
    await waitForChatTurn(f, conv, 2);
    expect(devB.socket.chatReadRpcs()).toHaveLength(0);

    // 4) 新会话显式按 targetNodeId 选 CLI：只发 CLI，桌面零请求。
    const explicitCli = await f.sendRead(other, cliFile, {
      targetNodeId: cli.nodeId,
    });
    expect(explicitCli.statusCode).toBe(201);
    const cliRpc3 = await waitChatReadRpc(cli.socket, 2, cliFile);
    cli.socket.sendRpcResponse(cliRpc3.reqId!, {
      path: cliFile,
      content: 'MARKER-FROM-CLI',
      truncated: false,
    });
    const otherPrompts = await waitForChatTurn(f, other, 1);
    expect(otherPrompts[0]).toContain('MARKER-FROM-CLI');
    expect(devB.socket.chatReadRpcs()).toHaveLength(0);
  });
});
