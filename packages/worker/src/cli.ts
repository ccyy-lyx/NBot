/**
 * 本地 Worker 边车进程 CLI 启动入口（packages/worker，供 Tauri 2 桌面端 WorkerSupervisor 或命令行独立运行）
 * 职责：解析启动配置并启动反向出站连接至云端 Hub；支持两种互斥模式：
 * 1) 命令行模式（默认）：NBOT_HUB_WS_URL + NBOT_WORKER_TOKEN / WORKER_TOKEN，沿用原启动参数；
 * 2) 桌面设备票模式（NBOT_WORKER_AUTH_MODE=device-ticket）：安装号来自 NBOT_WORKER_INSTALL_ID，
 *    一次性连接票只经私有继承管道（stdin/stdout 单行 JSON 协议）按请求交付，注册确认与失联也经该管道上报；
 *    连接票绝不进入 argv、环境变量、URL 或日志。
 */
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Readable, Writable } from 'node:stream';
import type { WorkerDeviceRegistered } from '@nbot/shared';
import { createWorkerRuntime, type WorkerRuntime } from './index.js';
import { CURSOR_SDK_WORKER_SUBMODE } from './runtime/cursorSdkRuntime.js';

export const CLI_AUTH_MODE_ENV = 'NBOT_WORKER_AUTH_MODE';
export const DEVICE_TICKET_AUTH_MODE = 'device-ticket';
/** 随包单文件 worker.mjs 的只读自检模式：验证 node:sqlite、内联 Claude 清单与内置工作流，不连接中枢 */
export const WORKER_SELF_CHECK_SUBMODE = '--nbot-self-check';
export { CURSOR_SDK_WORKER_SUBMODE };

export type WorkerCliConfig =
  | {
      mode: 'cli-token';
      hubWsUrl: string;
      workerToken: string;
      nodeKey: string;
      readOnlyDirs: string[];
      codingFlowSourcePath?: string;
    }
  | {
      mode: 'device-ticket';
      hubWsUrl: string;
      installId: string;
      nodeKey: string;
      readOnlyDirs: string[];
      codingFlowSourcePath?: string;
    };

function parseAuthorizedDirs(raw: string | undefined): string[] {
  if (!raw) return [];
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed)) {
        return parsed.map((v) => String(v).trim()).filter(Boolean);
      }
    } catch {
      // 回退按分隔符拆解
    }
  }
  const sep = process.platform === 'win32' ? ';' : ':';
  return trimmed
    .split(sep)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** 解析 CLI 启动配置；设备票模式不读取任何 CLI 长期令牌，未知模式直接拒绝。 */
export function resolveWorkerCliConfig(env: NodeJS.ProcessEnv = process.env): WorkerCliConfig {
  const hubWsUrl = env.NBOT_HUB_WS_URL?.trim();
  const rawMode = env[CLI_AUTH_MODE_ENV]?.trim().toLowerCase();
  const mode = rawMode || 'cli-token';
  const readOnlyDirs = parseAuthorizedDirs(env.NBOT_AUTHORIZED_DIRS);
  const codingFlowSourcePath = env.CODING_FLOW_SOURCE_PATH?.trim() || undefined;
  const common = {
    hubWsUrl: hubWsUrl ?? '',
    readOnlyDirs,
    ...(codingFlowSourcePath ? { codingFlowSourcePath } : {}),
  };
  if (mode === DEVICE_TICKET_AUTH_MODE) {
    if (!hubWsUrl) {
      throw new Error('[NBot Worker] 缺少必填环境变量 NBOT_HUB_WS_URL，无法连接云端中枢。');
    }
    const installId = env.NBOT_WORKER_INSTALL_ID?.trim();
    if (!installId) {
      throw new Error('[NBot Worker] 设备票模式必须显式提供 NBOT_WORKER_INSTALL_ID。');
    }
    return {
      mode: DEVICE_TICKET_AUTH_MODE,
      ...common,
      hubWsUrl,
      installId,
      nodeKey: env.NBOT_NODE_KEY?.trim() || 'desktop-worker',
    };
  }
  if (mode !== 'cli-token') {
    throw new Error(`[NBot Worker] 未知认证模式：${mode}`);
  }
  const workerToken =
    env.NBOT_WORKER_TOKEN?.trim() || env.WORKER_TOKEN?.trim();
  if (!hubWsUrl || !workerToken) {
    throw new Error(
      '[NBot Worker] 缺少必填环境变量 NBOT_HUB_WS_URL 或 NBOT_WORKER_TOKEN，无法连接云端中枢。'
    );
  }
  return {
    mode: 'cli-token',
    ...common,
    hubWsUrl,
    workerToken,
    nodeKey: env.NBOT_NODE_KEY?.trim() || 'primary-pc',
  };
}

export interface DeviceTicketPipeBridge {
  /** 向壳申请一张新的一次性连接票（每次连接/重连都重新申请，旧票不复用） */
  requestTicket(): Promise<string>;
  /** 向壳上报 Hub 的 worker.registered 确认 */
  notifyRegistered(registration: WorkerDeviceRegistered): void;
  /** 向壳上报已注册连接断开/被替换 */
  notifyUnregistered(): void;
  /** 关闭桥并拒绝所有未完成请求 */
  close(): void;
}

interface PendingTicketRequest {
  resolve: (ticket: string) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const MAX_PIPE_LINE_CHARS = 16 * 1024;
const DEFAULT_TICKET_REQUEST_TIMEOUT_MS = 15_000;

/**
 * 私有继承管道桥（shell → worker 为输入流，worker → shell 为输出流）：
 * 每条消息一行 JSON；worker 发送 ticket.request，shell 回复 ticket.response 或 ticket.error。
 * 票只存在于本次请求应答，不写日志、不进环境变量或命令行。
 */
export function createDeviceTicketPipeBridge(
  input: Readable,
  output: Writable,
  options: { requestTimeoutMs?: number; onClosed?: () => void } = {}
): DeviceTicketPipeBridge {
  const requestTimeoutMs =
    typeof options.requestTimeoutMs === 'number' && Number.isFinite(options.requestTimeoutMs)
      ? Math.max(1, Math.floor(options.requestTimeoutMs))
      : DEFAULT_TICKET_REQUEST_TIMEOUT_MS;
  const pending = new Map<string, PendingTicketRequest>();
  let buffer = '';
  let closed = false;
  let closedNotified = false;

  function detach(): void {
    input.removeListener('data', onData);
    input.removeListener('end', handleChannelClosed);
    input.removeListener('close', handleChannelClosed);
    input.removeListener('error', handleChannelClosed);
  }

  function handleChannelClosed(): void {
    if (closed) return;
    closed = true;
    detach();
    rejectAll(new Error('设备票私有管道已关闭'));
    if (!closedNotified) {
      closedNotified = true;
      try {
        // 私有管道消失即视为桌面壳断开，触发调用方安全停止；回调异常不得阻止清理。
        options.onClosed?.();
      } catch {
        // 忽略回调异常
      }
    }
  }

  const writeLine = (value: Record<string, unknown>): void => {
    if (closed) return;
    output.write(`${JSON.stringify(value)}\n`);
  };

  const rejectAll = (error: Error): void => {
    for (const [requestId, waiter] of pending) {
      clearTimeout(waiter.timer);
      pending.delete(requestId);
      waiter.reject(error);
    }
  };

  const handleLine = (rawLine: string): void => {
    const line = rawLine.trim();
    if (!line) return;
    let message: Record<string, unknown>;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
      message = parsed as Record<string, unknown>;
    } catch {
      return;
    }
    if (message.type !== 'ticket.response' && message.type !== 'ticket.error') return;
    const requestId = typeof message.requestId === 'string' ? message.requestId : '';
    const waiter = pending.get(requestId);
    if (!waiter) return;
    pending.delete(requestId);
    clearTimeout(waiter.timer);
    if (message.type === 'ticket.response') {
      const ticket = typeof message.ticket === 'string' ? message.ticket.trim() : '';
      if (ticket) waiter.resolve(ticket);
      else waiter.reject(new Error('桌面壳返回了空的连接票'));
      return;
    }
    const reason =
      typeof message.error === 'string' && message.error.trim()
        ? message.error.trim()
        : '桌面壳未能提供连接票';
    waiter.reject(new Error(reason));
  };

  const onData = (chunk: Buffer | string): void => {
    buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    if (buffer.length > MAX_PIPE_LINE_CHARS) {
      buffer = '';
      rejectAll(new Error('设备票私有管道消息过长，已拒绝'));
      return;
    }
    for (;;) {
      const index = buffer.indexOf('\n');
      if (index < 0) break;
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      handleLine(line);
    }
  };
  input.on('data', onData);
  input.on('end', handleChannelClosed);
  input.on('close', handleChannelClosed);
  input.on('error', handleChannelClosed);
  input.resume?.();

  return {
    requestTicket(): Promise<string> {
      if (closed) return Promise.reject(new Error('设备票私有管道已关闭'));
      const requestId = randomUUID();
      return new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => {
          if (!pending.has(requestId)) return;
          pending.delete(requestId);
          reject(new Error('向桌面壳请求连接票超时'));
        }, requestTimeoutMs);
        pending.set(requestId, { resolve, reject, timer });
        try {
          writeLine({ type: 'ticket.request', requestId });
        } catch (error) {
          clearTimeout(timer);
          pending.delete(requestId);
          reject(error instanceof Error ? error : new Error('写入连接票请求失败'));
        }
      });
    },
    notifyRegistered(registration: WorkerDeviceRegistered): void {
      writeLine({ type: 'worker.registered', payload: registration });
    },
    notifyUnregistered(): void {
      writeLine({ type: 'worker.unregistered' });
    },
    close(): void {
      if (closed) return;
      closed = true;
      closedNotified = true;
      detach();
      rejectAll(new Error('设备票私有管道已关闭'));
    },
  };
}

async function main(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const config = resolveWorkerCliConfig(env);

  if (config.mode === 'device-ticket') {
    if (process.stdin.isTTY) {
      throw new Error(
        '[NBot Worker] 设备票模式必须由桌面壳通过私有继承管道启动，禁止从交互终端取票。'
      );
    }
    let stopping = false;
    const refs: { runtime?: WorkerRuntime; bridge?: DeviceTicketPipeBridge } = {};
    const shutdown = async (signal: string) => {
      if (stopping) return;
      stopping = true;
      console.warn(`[NBot Worker] 收到退出信号 ${signal}，正在安全停止在途任务与设备连接...`);
      try {
        await refs.runtime?.stop();
      } finally {
        refs.bridge?.close();
        process.exit(0);
      }
    };
    // 私有管道关闭（桌面壳退出/回收或通道断裂）时安全停止本进程，不残留后台连接。
    const bridge = createDeviceTicketPipeBridge(process.stdin, process.stdout, {
      onClosed: () => {
        void shutdown('私有管道关闭');
      },
    });
    const runtime = createWorkerRuntime({
      hubWsUrl: config.hubWsUrl,
      nodeKey: config.nodeKey,
      installId: config.installId,
      authorizedDirs: [],
      readOnlyDirs: config.readOnlyDirs,
      ...(config.codingFlowSourcePath
        ? { codingFlowSourcePath: config.codingFlowSourcePath }
        : {}),
      deviceTicketProvider: () => bridge.requestTicket(),
      onDeviceRegistered: (registration) => bridge.notifyRegistered(registration),
      onDeviceUnregistered: () => bridge.notifyUnregistered(),
    });
    refs.bridge = bridge;
    refs.runtime = runtime;
    process.on('SIGINT', () => void shutdown('SIGINT'));
    process.on('SIGTERM', () => void shutdown('SIGTERM'));

    await runtime.start();
    console.warn(`[NBot Worker] 已按设备连接票模式连接云端中枢（nodeKey=${config.nodeKey}）。`);
    return;
  }

  const runtime = createWorkerRuntime({
    hubWsUrl: config.hubWsUrl,
    workerToken: config.workerToken,
    nodeKey: config.nodeKey,
    authorizedDirs: [],
    readOnlyDirs: config.readOnlyDirs,
    ...(config.codingFlowSourcePath
      ? { codingFlowSourcePath: config.codingFlowSourcePath }
      : {}),
  });

  const shutdown = async (signal: string) => {
    console.warn(`[NBot Worker] 收到退出信号 ${signal}，正在安全停止在途任务...`);
    try {
      await runtime.stop();
    } finally {
      process.exit(0);
    }
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  await runtime.start();
  console.warn(`[NBot Worker] 已主动反向连接云端中枢（nodeKey=${config.nodeKey}）。`);
}

/**
 * 随包自检：只读验证当前 Worker 入口（随包单文件 worker.mjs 或开发态 dist/cli.js）能否：
 * 1) 使用 `node:sqlite` 建内存库并读写；2) 读取内联/随包的 Claude 模型清单；3) 按清单或开发路径定位并校验内置工作流。
 * 输出单行脱敏 JSON（不打印凭据、环境变量与绝对用户目录），供 `verify-worker-bundle.mjs --self-test` 断言。
 */
async function runWorkerSelfCheck(): Promise<void> {
  const { loadClaudeManifest } = await import('./runtime/claudeManifest.js');
  const { resolveBundledCodingFlowDir } = await import('./runtime/workflowBundle.js');
  const { validateAndLoadWorkflowBundle } = await import('./workflowEngine.js');
  const sqlite = await import('node:sqlite');

  let sqliteOk = false;
  const db = new sqlite.DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE bundle_check (id INTEGER PRIMARY KEY, value TEXT NOT NULL)');
    db.prepare('INSERT INTO bundle_check (value) VALUES (?)').run('ok');
    const row = db.prepare('SELECT value FROM bundle_check WHERE id = 1').get() as
      | { value?: unknown }
      | undefined;
    sqliteOk = row?.value === 'ok';
  } finally {
    db.close();
  }

  const manifest = loadClaudeManifest();
  const selfPath = fileURLToPath(import.meta.url);
  const bundleDir = path.dirname(selfPath);
  const bundled = path.basename(selfPath).toLowerCase() === 'worker.mjs';
  const workflowDir = resolveBundledCodingFlowDir();
  const workflowRelative = bundled
    ? path.relative(path.dirname(bundleDir), workflowDir).split(path.sep).join('/')
    : `dev/${path.basename(workflowDir)}`;
  const workflow = validateAndLoadWorkflowBundle(workflowDir);
  const result = sqliteOk && manifest.models.length > 0 && workflow.ok;
  const payload = {
    ok: result,
    bundled,
    entry: bundled ? 'worker/worker.mjs' : path.basename(selfPath),
    node: { version: process.version, platform: process.platform, arch: process.arch },
    sqlite: { ok: sqliteOk },
    claudeManifest: {
      source: manifest.source,
      version: manifest.version,
      updatedAt: manifest.updatedAt,
      modelCount: manifest.models.length,
    },
    workflow: workflow.ok
      ? {
          ok: true,
          dir: workflowRelative,
          bundleVersion: workflow.bundle.bundleVersion,
          skillCount: workflow.bundle.skills.length,
          agentsMdBytes: Buffer.byteLength(workflow.bundle.agentsMd, 'utf8'),
        }
      : { ok: false, dir: workflowRelative, reason: workflow.reason },
    cursorSubMode: CURSOR_SDK_WORKER_SUBMODE,
  };
  process.stdout.write(`${JSON.stringify(payload)}\n`);
  if (!result) process.exitCode = 1;
}

/**
 * 去掉 Windows 逐字（`\\?\`）路径前缀，便于与 `import.meta.url` 规范化后的路径比较：
 * - `\\?\UNC\server\share\...` → `\\server\share\...`；
 * - `\\?\C:\...` → `C:\...`；
 * 其他形态原样返回。作为纵深防御：即使超长路径保留逐字前缀，或外部调用方直接以 `\\?\` 拉起
 * `worker.mjs`，入口仍能与模块自身路径对齐并进入 main()，绝不静默退出。
 */
export function stripWindowsVerbatimPrefix(value: string): string {
  if (value.length > 8 && value.slice(0, 8).toLowerCase() === '\\\\?\\unc\\') {
    return `\\\\${value.slice(8)}`;
  }
  if (value.startsWith('\\\\?\\')) {
    return value.slice(4);
  }
  return value;
}

/**
 * 判断模块是否被直接执行为 CLI 入口：先归一化两端 Windows 逐字前缀，再按目标平台规则 resolve；
 * Windows 下忽略大小写。导出为纯函数便于单测覆盖 `\\?\` 盘符/UNC/大小写与缺失 argv 场景。
 */
export function isDirectWorkerExecution(
  entry: string | undefined,
  moduleFilePath: string,
  platform: NodeJS.Platform = process.platform
): boolean {
  if (!entry) return false;
  try {
    const resolver = platform === 'win32' ? path.win32 : path.posix;
    const normalize = (value: string) =>
      resolver.resolve(platform === 'win32' ? stripWindowsVerbatimPrefix(value) : value);
    const current = normalize(moduleFilePath);
    const invoked = normalize(entry);
    return platform === 'win32'
      ? current.toLowerCase() === invoked.toLowerCase()
      : current === invoked;
  } catch {
    return false;
  }
}

function isDirectExecution(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return isDirectWorkerExecution(entry, fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  const subMode = process.argv[2];
  if (subMode === CURSOR_SDK_WORKER_SUBMODE) {
    // 随包固定 Cursor 子入口：独立于配对/CLI 配置，直接进入 JSON-RPC 子进程，不读取 NBOT_HUB_WS_URL 等环境变量。
    void import('./runtime/cursorSdkWorker.js').catch((err) => {
      console.error(
        '[NBot Worker] Cursor SDK 子进程启动失败：',
        err instanceof Error ? err.message : String(err)
      );
      process.exit(1);
    });
  } else if (subMode === WORKER_SELF_CHECK_SUBMODE) {
    void runWorkerSelfCheck().catch((err) => {
      console.error(
        '[NBot Worker] 随包自检失败：',
        err instanceof Error ? err.message : String(err)
      );
      process.exit(1);
    });
  } else {
    main().catch((err) => {
      console.error(
        '[NBot Worker] 启动失败：',
        err instanceof Error ? err.message : String(err)
      );
      process.exit(1);
    });
  }
}
