/**
 * M1/S2 Worker 侧设备连接票测试（packages/worker）
 * 覆盖：桌面设备票模式的专用请求头与 v3 hello（绝不混用 CLI 长期 token）、worker.registered 确认门槛、
 * 重连每次向壳申请新票、错误/伪造注册确认拒绝、CLI 长期 token 模式回归，以及私有继承管道的取票桥接。
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, type Readable, type Writable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import type { IncomingHttpHeaders } from 'node:http';
import {
  WORKER_DEVICE_TICKET_HEADER,
  WorkerDeviceRegisteredSchema,
  type CodeAgentId,
} from '@nbot/shared';
import {
  createWorkerRuntime,
  type CodingAgentAdapter,
  type WorkerRuntime,
} from '../src/index.js';
import {
  CLI_AUTH_MODE_ENV,
  DEVICE_TICKET_AUTH_MODE,
  createDeviceTicketPipeBridge,
  isDirectWorkerExecution,
  resolveWorkerCliConfig,
  stripWindowsVerbatimPrefix,
} from '../src/cli.js';

const AGENT_IDS: CodeAgentId[] = [
  'codex',
  'claude',
  'cursor',
  'workbuddy',
  'agy',
  'dsh',
  'opencode',
];

function makeIdleAdapters(): Partial<Record<CodeAgentId, CodingAgentAdapter>> {
  const overrides: Partial<Record<CodeAgentId, CodingAgentAdapter>> = {};
  for (const id of AGENT_IDS) {
    overrides[id] = {
      id,
      displayName: id,
      preferredTransport: 'acp',
      async detect() {
        return {
          id,
          name: id,
          ready: false,
          reason: '测试替身：未安装外部助手',
          transport: 'acp',
        };
      },
      async *runTurn() {
        yield { kind: 'done', content: 'noop' };
      },
    };
  }
  return overrides;
}

interface CapturedConnection {
  socket: WebSocket;
  headers: IncomingHttpHeaders;
  frames: Array<{ type?: string; payload?: Record<string, unknown> }>;
  connectionId: string;
  workerNodeId: string;
}

interface StubHub {
  port: number;
  connections: CapturedConnection[];
  url: string;
  close(): Promise<void>;
}

async function startStubHub(
  onHello?: (connection: CapturedConnection, payload: Record<string, unknown>) => void
): Promise<StubHub> {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((resolve, reject) => {
    wss.once('error', reject);
    wss.once('listening', () => resolve());
  });
  const connections: CapturedConnection[] = [];
  wss.on('connection', (socket, req) => {
    const entry: CapturedConnection = {
      socket,
      headers: req.headers,
      frames: [],
      connectionId: randomUUID(),
      workerNodeId: randomUUID(),
    };
    connections.push(entry);
    socket.on('message', (raw) => {
      try {
        const msg = JSON.parse(String(raw)) as {
          type?: string;
          payload?: Record<string, unknown>;
        };
        entry.frames.push(msg);
        if (msg.type === 'worker.hello' && msg.payload) {
          onHello?.(entry, msg.payload);
        }
      } catch {
        // 忽略非 JSON 帧
      }
    });
    socket.on('error', () => undefined);
  });
  const address = wss.address();
  if (typeof address !== 'object' || !address) throw new Error('stub hub 未监听');
  return {
    port: address.port,
    connections,
    url: `ws://127.0.0.1:${address.port}`,
    async close() {
      for (const connection of connections) connection.socket.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    },
  };
}

function sendRegistered(
  connection: CapturedConnection,
  overrides: Record<string, unknown> = {},
  installIdOverride?: string
): void {
  const registered = WorkerDeviceRegisteredSchema.parse({
    installId:
      installIdOverride ??
      String(
        (connection.frames.find((frame) => frame.type === 'worker.hello')?.payload
          ?.installId as string | undefined) ?? ''
      ),
    workerNodeId: connection.workerNodeId,
    revision: 1,
    connectionId: connection.connectionId,
    ...overrides,
  });
  connection.socket.send(JSON.stringify({ type: 'worker.registered', payload: registered }));
}

// 首次启动 Worker 运行时需要做一次较重的模块初始化，超时留足余量避免与后续用例争抢。
function waitFor(check: () => boolean, label: string, timeoutMs = 15000): Promise<void> {
  return vi.waitFor(
    () => {
      expect(check(), label).toBe(true);
    },
    { timeout: timeoutMs, interval: 20 }
  );
}

const cleanupRuntimes: WorkerRuntime[] = [];
const cleanupHubs: StubHub[] = [];
const cleanupDirs: string[] = [];

afterEach(async () => {
  while (cleanupRuntimes.length) {
    const runtime = cleanupRuntimes.pop();
    await runtime?.stop().catch(() => undefined);
  }
  while (cleanupHubs.length) {
    await cleanupHubs.pop()?.close();
  }
  while (cleanupDirs.length) {
    const dir = cleanupDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

function makeHome(): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'nbot-worker-device-'));
  cleanupDirs.push(home);
  return home;
}

describe('Worker 设备连接票模式（M1/S2）', () => {
  it('设备模式只在专用 header 发送一次性票，hello 声明 authorizationSync=3 且不含 CLI token，收到 worker.registered 后才就绪', async () => {
    const home = makeHome();
    let helloPayload: Record<string, unknown> | null = null;
    let firstConnection: CapturedConnection | null = null;
    const hub = await startStubHub((connection, payload) => {
      helloPayload = payload;
      if (!firstConnection) firstConnection = connection;
    });
    cleanupHubs.push(hub);
    const ticket = 't'.repeat(43);
    const installId = randomUUID();
    const provider = vi.fn(async () => ticket);
    const onRegistered = vi.fn();
    const onUnregistered = vi.fn();
    const runtime = createWorkerRuntime({
      hubWsUrl: hub.url,
      nodeKey: 'desktop-study',
      installId,
      nbotHome: home,
      authorizedDirs: [home],
      deviceTicketProvider: provider,
      onDeviceRegistered: onRegistered,
      onDeviceUnregistered: onUnregistered,
      adapterOverrides: makeIdleAdapters(),
      heartbeatIntervalMs: 60_000,
      reconnectBaseDelayMs: 30,
    });
    cleanupRuntimes.push(runtime);

    const starting = runtime.start();
    await waitFor(() => Boolean(helloPayload), '等待 hello');
    const connection = firstConnection!;
    expect(provider).toHaveBeenCalledTimes(1);
    expect(connection.headers[WORKER_DEVICE_TICKET_HEADER]).toBe(ticket);
    expect(connection.headers['x-worker-token']).toBeUndefined();
    expect(helloPayload).toMatchObject({
      installId,
      nodeKey: 'desktop-study',
      authorizationSync: 3,
    });
    expect(helloPayload).not.toHaveProperty('token');
    // 未收到注册确认前不得视为就绪。
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(runtime.client.getDeviceRegistration()).toBeNull();
    expect(onRegistered).not.toHaveBeenCalled();

    sendRegistered(connection);
    await starting;
    expect(onRegistered).toHaveBeenCalledTimes(1);
    expect(onRegistered.mock.calls[0]![0]).toEqual({
      installId,
      workerNodeId: connection.workerNodeId,
      revision: 1,
      connectionId: connection.connectionId,
    });
    expect(runtime.client.getDeviceRegistration()).toEqual(
      onRegistered.mock.calls[0]![0]
    );
    expect(runtime.client.isDeviceRegistered()).toBe(true);
    // 设备连接绝不发送任何 CLI 令牌帧，仅注册后心跳等常规帧允许后续声明。
    expect(
      connection.frames.some(
        (frame) =>
          frame.type === 'worker.hello' &&
          typeof frame.payload?.token === 'string' &&
          frame.payload.token.length > 0
      )
    ).toBe(false);
    expect(onUnregistered).not.toHaveBeenCalled();
  });

  it('断线重连每次向壳申请新票，旧连接 close 不会覆盖新连接的注册确认', async () => {
    const home = makeHome();
    const hub = await startStubHub((connection) => {
      sendRegistered(connection);
    });
    cleanupHubs.push(hub);
    const installId = randomUUID();
    const tickets = ['a'.repeat(43), 'b'.repeat(43), 'c'.repeat(43)];
    let ticketIndex = 0;
    const provider = vi.fn(async () => tickets[Math.min(ticketIndex++, tickets.length - 1)]!);
    const onRegistered = vi.fn();
    const onUnregistered = vi.fn();
    const runtime = createWorkerRuntime({
      hubWsUrl: hub.url,
      nodeKey: 'desktop-reconnect',
      installId,
      nbotHome: home,
      authorizedDirs: [home],
      deviceTicketProvider: provider,
      onDeviceRegistered: onRegistered,
      onDeviceUnregistered: onUnregistered,
      adapterOverrides: makeIdleAdapters(),
      heartbeatIntervalMs: 60_000,
      reconnectBaseDelayMs: 25,
    });
    cleanupRuntimes.push(runtime);

    await runtime.start();
    await waitFor(() => hub.connections.length === 1 && Boolean(runtime.client.getDeviceRegistration()), '首次注册');
    const first = hub.connections[0]!;
    expect(first.headers[WORKER_DEVICE_TICKET_HEADER]).toBe(tickets[0]);
    const firstRegistration = runtime.client.getDeviceRegistration()!;

    first.socket.terminate();
    await waitFor(() => hub.connections.length === 2, '重连建立');
    const second = hub.connections[1]!;
    await waitFor(() => runtime.client.getDeviceRegistration()?.connectionId === second.connectionId, '第二次注册确认');

    expect(provider).toHaveBeenCalledTimes(2);
    expect(second.headers[WORKER_DEVICE_TICKET_HEADER]).toBe(tickets[1]);
    expect(second.headers['x-worker-token']).toBeUndefined();
    expect(onUnregistered).toHaveBeenCalledTimes(1);
    expect(onRegistered).toHaveBeenCalledTimes(2);
    expect(runtime.client.getDeviceRegistration()).toMatchObject({
      installId,
      workerNodeId: second.workerNodeId,
      connectionId: second.connectionId,
    });
    expect(runtime.client.getDeviceRegistration()!.connectionId).not.toBe(
      firstRegistration.connectionId
    );
  });

  it('拒绝伪造或安装号不匹配的 worker.registered，不把连接标为就绪', async () => {
    const home = makeHome();
    const hub = await startStubHub();
    cleanupHubs.push(hub);
    const installId = randomUUID();
    const onRegistered = vi.fn();
    const runtime = createWorkerRuntime({
      hubWsUrl: hub.url,
      nodeKey: 'desktop-bad-register',
      installId,
      nbotHome: home,
      authorizedDirs: [home],
      deviceTicketProvider: async () => 'r'.repeat(43),
      onDeviceRegistered: onRegistered,
      adapterOverrides: makeIdleAdapters(),
      heartbeatIntervalMs: 60_000,
      reconnectBaseDelayMs: 60_000,
    });
    cleanupRuntimes.push(runtime);
    const starting = runtime.start();
    await waitFor(() => hub.connections.length === 1 && hub.connections[0]!.frames.some((f) => f.type === 'worker.hello'), '等待 hello');
    sendRegistered(hub.connections[0]!, {}, randomUUID());
    await expect(starting).rejects.toThrow(/注册确认/);
    expect(onRegistered).not.toHaveBeenCalled();
    expect(runtime.client.getDeviceRegistration()).toBeNull();
    expect(runtime.client.isDeviceRegistered()).toBe(false);
  });

  it('注册确认前连接被 Hub 关闭时启动失败并保持未注册；空票或取票失败不建立连接、不回退 CLI token', async () => {
    const home = makeHome();
    const hub = await startStubHub((connection) => {
      connection.socket.close(4001, 'ticket rejected');
    });
    cleanupHubs.push(hub);
    const installId = randomUUID();
    const runtime = createWorkerRuntime({
      hubWsUrl: hub.url,
      nodeKey: 'desktop-rejected',
      installId,
      nbotHome: home,
      authorizedDirs: [home],
      deviceTicketProvider: async () => 'r'.repeat(43),
      adapterOverrides: makeIdleAdapters(),
      heartbeatIntervalMs: 60_000,
      reconnectBaseDelayMs: 60_000,
    });
    cleanupRuntimes.push(runtime);
    await expect(runtime.start()).rejects.toThrow(/注册前关闭/);
    expect(runtime.client.getDeviceRegistration()).toBeNull();

    const emptyHome = makeHome();
    const emptyProvider = vi.fn(async () => '   ');
    const emptyRuntime = createWorkerRuntime({
      hubWsUrl: hub.url,
      nodeKey: 'desktop-empty-ticket',
      installId: randomUUID(),
      nbotHome: emptyHome,
      authorizedDirs: [emptyHome],
      deviceTicketProvider: emptyProvider,
      adapterOverrides: makeIdleAdapters(),
      heartbeatIntervalMs: 60_000,
      reconnectBaseDelayMs: 60_000,
    });
    cleanupRuntimes.push(emptyRuntime);
    const connectionsBefore = hub.connections.length;
    await expect(emptyRuntime.start()).rejects.toThrow(/连接票/);
    expect(hub.connections.length).toBe(connectionsBefore);
    expect(emptyProvider).toHaveBeenCalledTimes(1);
  });

  it('设备模式参数门禁：必须显式提供 installId，且不得同时携带 CLI 长期 token', () => {
    const home = makeHome();
    expect(() =>
      createWorkerRuntime({
        hubWsUrl: 'ws://127.0.0.1:1',
        nodeKey: 'desktop-guard',
        nbotHome: home,
        authorizedDirs: [home],
        deviceTicketProvider: async () => 'x'.repeat(43),
      })
    ).toThrow(/installId/);
    expect(() =>
      createWorkerRuntime({
        hubWsUrl: 'ws://127.0.0.1:1',
        nodeKey: 'desktop-guard',
        installId: randomUUID(),
        workerToken: 'legacy-token',
        nbotHome: home,
        authorizedDirs: [home],
        deviceTicketProvider: async () => 'x'.repeat(43),
      })
    ).toThrow(/不得同时/);
  });

  it('CLI 长期 token 模式保持原行为：x-worker-token + hello.token + authorizationSync=3，open 即可启动', async () => {
    const home = makeHome();
    const hub = await startStubHub();
    cleanupHubs.push(hub);
    const runtime = createWorkerRuntime({
      hubWsUrl: hub.url,
      workerToken: 'legacy-cli-token',
      nodeKey: 'cli-worker',
      installId: randomUUID(),
      nbotHome: home,
      authorizedDirs: [home],
      adapterOverrides: makeIdleAdapters(),
      heartbeatIntervalMs: 60_000,
      reconnectBaseDelayMs: 60_000,
    });
    cleanupRuntimes.push(runtime);
    await runtime.start();
    await waitFor(() => hub.connections.length === 1 && hub.connections[0]!.frames.some((f) => f.type === 'worker.hello'), '等待 CLI hello');
    const connection = hub.connections[0]!;
    expect(connection.headers['x-worker-token']).toBe('legacy-cli-token');
    expect(connection.headers[WORKER_DEVICE_TICKET_HEADER]).toBeUndefined();
    const hello = connection.frames.find((f) => f.type === 'worker.hello')!;
    expect(hello.payload).toMatchObject({
      token: 'legacy-cli-token',
      authorizationSync: 3,
    });
    expect(runtime.client.isDeviceRegistered()).toBe(false);
  });
});

describe('Worker CLI 设备票模式配置与私有管道桥接（M1/S2）', () => {
  it('配置解析：设备票模式只接受安装号并忽略环境里的 CLI token；未知模式与缺失必填项拒绝', () => {
    const installId = randomUUID();
    const deviceConfig = resolveWorkerCliConfig({
      NBOT_HUB_WS_URL: 'ws://127.0.0.1:9999/ws/worker',
      [CLI_AUTH_MODE_ENV]: DEVICE_TICKET_AUTH_MODE,
      NBOT_WORKER_INSTALL_ID: installId,
      NBOT_WORKER_TOKEN: 'must-not-be-used',
      WORKER_TOKEN: 'must-not-be-used',
    });
    expect(deviceConfig).toMatchObject({
      mode: 'device-ticket',
      hubWsUrl: 'ws://127.0.0.1:9999/ws/worker',
      installId,
    });
    expect(deviceConfig).not.toHaveProperty('workerToken');

    const cliConfig = resolveWorkerCliConfig({
      NBOT_HUB_WS_URL: 'ws://127.0.0.1:9999/ws/worker',
      WORKER_TOKEN: 'cli-token',
    });
    expect(cliConfig).toMatchObject({
      mode: 'cli-token',
      workerToken: 'cli-token',
    });
    expect(() =>
      resolveWorkerCliConfig({
        NBOT_HUB_WS_URL: 'ws://127.0.0.1:9999/ws/worker',
        [CLI_AUTH_MODE_ENV]: DEVICE_TICKET_AUTH_MODE,
      })
    ).toThrow(/INSTALL_ID/);
    expect(() =>
      resolveWorkerCliConfig({ NBOT_HUB_WS_URL: 'ws://127.0.0.1:9999/ws/worker' })
    ).toThrow(/缺少/);
    expect(() =>
      resolveWorkerCliConfig({
        NBOT_HUB_WS_URL: 'ws://127.0.0.1:9999/ws/worker',
        [CLI_AUTH_MODE_ENV]: 'unknown-mode',
      })
    ).toThrow(/模式/);
  });

  it('私有继承管道桥：按请求取票、错误与超时拒绝、注册确认/失联上报均为单行 JSON', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const lines: Array<Record<string, unknown>> = [];
    let outputBuffer = '';
    output.on('data', (chunk: Buffer) => {
      outputBuffer += chunk.toString('utf8');
      for (;;) {
        const index = outputBuffer.indexOf('\n');
        if (index < 0) break;
        const line = outputBuffer.slice(0, index).trim();
        outputBuffer = outputBuffer.slice(index + 1);
        if (line) lines.push(JSON.parse(line) as Record<string, unknown>);
      }
    });
    const bridge = createDeviceTicketPipeBridge(input as unknown as Readable, output as unknown as Writable, {
      requestTimeoutMs: 200,
    });
    const waiting = bridge.requestTicket();
    await waitFor(() => lines.length === 1, '等待 ticket.request');
    expect(lines[0]).toMatchObject({ type: 'ticket.request' });
    const requestId = lines[0]!.requestId as string;
    expect(requestId).toMatch(/^[0-9a-f-]{36}$/i);
    const ticket = 'p'.repeat(43);
    input.write(`${JSON.stringify({ type: 'ticket.response', requestId, ticket })}\n`);
    await expect(waiting).resolves.toBe(ticket);
    expect(output.readableLength).toBe(0);

    const failing = bridge.requestTicket();
    await waitFor(() => lines.length === 2, '等待第二次 ticket.request');
    const failId = lines[1]!.requestId as string;
    input.write(`${JSON.stringify({ type: 'ticket.error', requestId: failId, error: '待确认' })}\n`);
    await expect(failing).rejects.toThrow(/待确认/);

    const timedOut = bridge.requestTicket();
    await expect(timedOut).rejects.toThrow(/超时/);

    const registered = {
      installId: randomUUID(),
      workerNodeId: randomUUID(),
      revision: 2,
      connectionId: randomUUID(),
    };
    bridge.notifyRegistered(registered);
    bridge.notifyUnregistered();
    await waitFor(() => lines.length >= 5, '等待注册结果上报');
    expect(lines.some((line) => line.type === 'worker.registered' && JSON.stringify(line.payload) === JSON.stringify(registered))).toBe(true);
    expect(lines.some((line) => line.type === 'worker.unregistered')).toBe(true);

    const pendingClose = bridge.requestTicket();
    bridge.close();
    await expect(pendingClose).rejects.toThrow(/关闭/);
  });
});

/** 回归 V5-WIN-01：Windows 逐字（`\\?\`）路径作为入口时，CLI 仍能识别自己并进入 main()。 */
describe('Windows 逐字路径入口识别（V5-WIN-01）', () => {
  it('盘符与 UNC 逐字前缀归一化后与标准路径一致，Windows 忽略大小写', () => {
    const modulePath = 'C:\\Program Files\\NBot\\worker\\worker.mjs';
    expect(isDirectWorkerExecution(modulePath, modulePath, 'win32')).toBe(true);
    expect(isDirectWorkerExecution('\\\\?\\C:\\Program Files\\NBot\\worker\\worker.mjs', modulePath, 'win32')).toBe(true);
    expect(
      isDirectWorkerExecution('\\\\?\\c:\\program files\\nbot\\worker\\WORKER.MJS', modulePath, 'win32')
    ).toBe(true);
    expect(
      isDirectWorkerExecution(
        '\\\\?\\C:\\Program Files\\NBot\\worker\\..\\worker\\worker.mjs',
        modulePath,
        'win32'
      )
    ).toBe(true);
    expect(stripWindowsVerbatimPrefix('\\\\?\\UNC\\fileserver\\share\\worker\\worker.mjs')).toBe(
      '\\\\fileserver\\share\\worker\\worker.mjs'
    );
    expect(
      isDirectWorkerExecution(
        '\\\\?\\UNC\\fileserver\\share\\worker\\worker.mjs',
        '\\\\fileserver\\share\\worker\\worker.mjs',
        'win32'
      )
    ).toBe(true);
  });

  it('其他入口、缺失 argv 与非 Windows 的大小写差异不会误判为直接执行', () => {
    const modulePath = 'C:\\Program Files\\NBot\\worker\\worker.mjs';
    expect(isDirectWorkerExecution(undefined, modulePath, 'win32')).toBe(false);
    expect(isDirectWorkerExecution('C:\\Program Files\\NBot\\worker\\other.mjs', modulePath, 'win32')).toBe(false);
    expect(isDirectWorkerExecution('/opt/nbot/worker/worker.mjs', '/opt/nbot/worker/worker.mjs', 'linux')).toBe(true);
    expect(isDirectWorkerExecution('/opt/nbot/worker/WORKER.MJS', '/opt/nbot/worker/worker.mjs', 'linux')).toBe(false);
  });
});
