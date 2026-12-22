/**
 * S23 真实浏览器与真实 S21 恢复闭环联测（M2-BIZ-12/M2-ENG-12 第 1 次）。
 * 使用真实 Fastify Hub、隔离 PostgreSQL 16.13、真实 HTTP/WS 与 Chrome；Worker 为协议替身。
 * 覆盖：同 UUID 审批/提问真实结清 → 产品恢复成功 / 开始切换后回滚换代 → 同页重新登录不刷新 →
 * 普通与精确原卡入口打开并真实决定/回答；只读原卡与恢复重连期间零旧 PATCH/自动访问/批次写。
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import WebSocket from 'ws';
import { createServer as createViteServer, type ProxyOptions, type ViteDevServer } from 'vite';

const DEBUG_HTTP_TIMEOUT_MS = 3_000;
const CDP_CONNECT_TIMEOUT_MS = 10_000;
const CDP_ABORT_CLOSE_WAIT_MS = 2_000;
const PG_CONNECT_TIMEOUT_MS = 3_000;
const PG_STATEMENT_TIMEOUT_MS = 5_000;
const PG_QUERY_TIMEOUT_MS = 6_000;
const PG_CLOSE_TIMEOUT_MS = 3_000;

type Frame = { id?: number; method?: string; params?: Record<string, unknown>; result?: unknown; error?: { message: string } };
type AuthData = { user: { id: string; username?: string; displayName?: string; role: string }; accessToken: string; refreshToken: string };
type AppBundle = {
  app: { listen: (options: { host: string; port: number }) => Promise<string>; inject: (options: object) => Promise<unknown> };
  workerHub: { isQueueDispatchReady: () => boolean };
  backupService: { saveConfig: (body: object) => Promise<unknown> };
  dbContext: { query: <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]> };
  close: () => Promise<void>;
};
type BrowserRequest = {
  method: string; path: string; search: string; url?: string; queryEntries?: Array<[string, string]>;
  bodyText?: string | null; status: number | null; at: number; error?: boolean;
  authTag?: string | null; service?: string; held?: boolean; holdId?: number; errorCode?: string | null;
};
type BrowserWsFrame = {
  type: string; at: number; sid?: string; dataEpoch?: string; permissionGeneration?: string;
  revision?: string; refetchAll?: boolean; affectedCount?: number; service?: string; socketIndex?: number;
};
type BrowserState = {
  marker: string; loadedAt: number; requests: BrowserRequest[]; wsFrames: BrowserWsFrame[];
  wsCloses: Array<{ code: number; reason: string; at: number; service?: string; socketIndex?: number }>;
  wsConnections: Array<{ at: number; service: string; path: string }>;
  heldRequests: Array<Record<string, unknown>>;
  injectedFrames: Array<{ at: number; type: string; socketIndex: number; source: string; service?: string }>;
  restoreResponses: Array<Record<string, unknown>>;
  phaseMarks: Record<string, number>;
  sockets: WebSocket[];
};
type Snapshot = Record<string, unknown>;

function tokenTag(token: string): string {
  let hash = 2166136261;
  for (let index = 0; index < token.length; index += 1) {
    hash ^= token.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16);
}

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function until<T>(read: () => Promise<T> | T, accept: (value: T) => boolean, label: string, timeout = 25_000): Promise<T> {
  const started = Date.now();
  do {
    const value = await read();
    if (accept(value)) return value;
    await delay(80);
  } while (Date.now() - started < timeout);
  throw new Error(`等待 ${label} 超时`);
}

function decodeTokenClaims(token: string): { sid: string | null; ep: string | null } {
  try {
    const parts = token.split('.');
    if (parts.length !== 3 || !parts[1]) return { sid: null, ep: null };
    const normalized = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const payload = JSON.parse(Buffer.from(normalized, 'base64').toString('utf8')) as { sid?: unknown; ep?: unknown };
    return {
      sid: typeof payload.sid === 'string' ? payload.sid : null,
      ep: typeof payload.ep === 'string' ? payload.ep : null,
    };
  } catch {
    return { sid: null, ep: null };
  }
}

class BrowserProtocol {
  private next = 0;
  private closed = false;
  private pending = new Map<number, {
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
    method: string;
  }>();
  private readonly commandTimeoutMs = 15_000;
  private constructor(private readonly socket: WebSocket) {
    socket.on('message', (data) => {
      let frame: Frame;
      try { frame = JSON.parse(data.toString()) as Frame; } catch { return; }
      if (!frame.id) return;
      const call = this.pending.get(frame.id);
      if (!call) return;
      this.pending.delete(frame.id);
      clearTimeout(call.timer);
      if (frame.error) call.reject(new Error(frame.error.message));
      else call.resolve(frame.result);
    });
    socket.on('close', () => {
      this.closed = true;
      this.rejectAllPending('CDP connection closed');
    });
    socket.on('error', (error: Error) => {
      this.rejectAllPending(`CDP connection error: ${error.message}`);
    });
  }
  public static async connect(
    endpoint: string,
    timeoutMs = CDP_CONNECT_TIMEOUT_MS,
    options: { abortCloseWaitMs?: number; onAbortDiagnostic?: (message: string) => void } = {},
  ) {
    const abortCloseWaitMs = options.abortCloseWaitMs ?? CDP_ABORT_CLOSE_WAIT_MS;
    const socket = new WebSocket(endpoint);
    let settled = false;
    let closeObserved = false;

    await new Promise<void>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let closeTimer: ReturnType<typeof setTimeout> | undefined;
      let finishAbort: (() => void) | undefined;

      const clearHandshakeTimers = () => {
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        if (closeTimer) {
          clearTimeout(closeTimer);
          closeTimer = undefined;
        }
      };

      // 持续有效的 error 消费者：握手期间与中止等待/超时后均保持挂载，
      // 仅在真正收到 close 事件时才在 onAbortClose 内卸除，杜绝 Unhandled 'error' event。
      const onError = (error: Error) => {
        const message = error instanceof Error ? error.message : String(error);
        if (!settled) {
          settled = true;
          clearHandshakeTimers();
          socket.off('open', onOpen);
          reject(error);
          return;
        }
        options.onAbortDiagnostic?.(`error after settle: ${message}`);
      };

      const onAbortClose = (code: number, reason: Buffer) => {
        closeObserved = true;
        if (closeTimer) {
          clearTimeout(closeTimer);
          closeTimer = undefined;
        }
        socket.off('error', onError);
        if (!settled) {
          settled = true;
          clearHandshakeTimers();
          socket.off('open', onOpen);
          reject(new Error(`CDP socket closed before open (code=${code}, reason=${reason.toString('utf8')})`));
          return;
        }
        finishAbort?.();
      };

      const onOpen = () => {
        if (settled) return;
        settled = true;
        clearHandshakeTimers();
        socket.off('error', onError);
        socket.off('close', onAbortClose);
        resolve();
      };

      socket.on('error', onError);
      socket.once('open', onOpen);
      socket.once('close', onAbortClose);

      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        timer = undefined;
        socket.off('open', onOpen);
        const timeoutError = new Error(`CDP connect timed out after ${timeoutMs}ms`);
        let finished = false;
        const done = () => {
          if (finished) return;
          finished = true;
          if (closeTimer) {
            clearTimeout(closeTimer);
            closeTimer = undefined;
          }
          // 若 closeTimer 先到期而 close 未到，绝不提前移除 onError / onAbortClose。
          reject(timeoutError);
        };
        finishAbort = done;
        if (socket.readyState === WebSocket.CLOSED) {
          closeObserved = true;
          socket.off('close', onAbortClose);
          socket.off('error', onError);
          done();
          return;
        }
        closeTimer = setTimeout(() => {
          closeTimer = undefined;
          if (!closeObserved) {
            options.onAbortDiagnostic?.(`close wait timed out after ${abortCloseWaitMs}ms; keeping error listener`);
            done();
          }
        }, abortCloseWaitMs);
        try {
          socket.terminate();
        } catch (terminateError) {
          const message = terminateError instanceof Error ? terminateError.message : String(terminateError);
          options.onAbortDiagnostic?.(`terminate threw: ${message}`);
          done();
        }
      }, timeoutMs);
    });
    return new BrowserProtocol(socket);
  }
  private rejectAllPending(message: string) {
    for (const [id, call] of this.pending) {
      clearTimeout(call.timer);
      this.pending.delete(id);
      call.reject(new Error(`${message} (${call.method})`));
    }
  }
  public send<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
    timeoutMs = this.commandTimeoutMs,
  ): Promise<T> {
    if (this.closed || this.socket.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error(`CDP socket not open for ${method}`));
    }
    const id = ++this.next;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        const call = this.pending.get(id);
        if (!call) return;
        this.pending.delete(id);
        call.reject(new Error(`CDP command ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
        method,
      });
      try {
        this.socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }
  public close() {
    this.closed = true;
    this.rejectAllPending('CDP protocol closed');
    try { this.socket.close(); } catch { /* ignore */ }
  }
}

async function startMemoryWebDav() {
  const objects = new Map<string, Buffer>();
  const server = http.createServer(async (req, res) => {
    const key = (req.url ?? '/').split('?')[0]!;
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    if (req.method === 'PUT') {
      objects.set(key, Buffer.concat(chunks));
      res.writeHead(201); res.end('Created'); return;
    }
    if (req.method === 'GET') {
      const found = objects.get(key);
      if (!found) { res.writeHead(404); res.end('Not Found'); return; }
      res.writeHead(200, { 'content-type': 'application/octet-stream' }); res.end(found); return;
    }
    res.writeHead(204); res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    endpoint: `http://127.0.0.1:${port}/dav`,
    objects,
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

async function fetchJsonWithTimeout<T = unknown>(
  url: string,
  timeoutMs = DEBUG_HTTP_TIMEOUT_MS,
): Promise<T> {
  const controller = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      const err = new Error(`HTTP request timed out after ${timeoutMs}ms: ${url}`);
      controller.abort(err);
      reject(err);
    }, timeoutMs);
  });
  const fetchPromise = (async () => {
    const response = await fetch(url, { signal: controller.signal });
    const raw = await response.text();
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} from ${url}: ${raw.slice(0, 200)}`);
    }
    return JSON.parse(raw) as T;
  })();
  try {
    return await Promise.race([fetchPromise, timeoutPromise]);
  } catch (error) {
    if (timedOut) {
      fetchPromise.catch(() => undefined);
      throw new Error(`HTTP request timed out after ${timeoutMs}ms: ${url}`);
    }
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

type BoundedPgClient = {
  client: pg.Client;
  tainted: boolean;
  asyncErrors: string[];
  destroy: () => void;
};

function makeAdminClient(
  adminUrl: string,
  options: {
    connectionTimeoutMillis?: number;
    statementTimeoutMillis?: number;
    queryTimeoutMillis?: number;
  } = {},
): pg.Client {
  return new pg.Client({
    connectionString: adminUrl,
    connectionTimeoutMillis: options.connectionTimeoutMillis ?? PG_CONNECT_TIMEOUT_MS,
    statement_timeout: options.statementTimeoutMillis ?? PG_STATEMENT_TIMEOUT_MS,
    query_timeout: options.queryTimeoutMillis ?? PG_QUERY_TIMEOUT_MS,
  });
}

function attachPgErrorGuard(client: pg.Client): BoundedPgClient {
  const handle: BoundedPgClient = {
    client,
    tainted: false,
    asyncErrors: [],
    destroy: () => {
      handle.tainted = true;
      try {
        const stream = client.connection?.stream;
        if (stream && !stream.destroyed) stream.destroy();
      } catch (error) {
        handle.asyncErrors.push(`socket destroy failed: ${String(error)}`);
      }
    },
  };
  client.on('error', (error: Error) => {
    handle.tainted = true;
    handle.asyncErrors.push(error instanceof Error ? error.message : String(error));
  });
  return handle;
}

function isPgTimeoutError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  const code = (error as { code?: unknown } | null)?.code;
  return (
    code === '57014'
    || /Query read timeout/i.test(message)
    || /statement timeout/i.test(message)
    || /timed out/i.test(message)
  );
}

async function queryPgBounded<R extends pg.QueryResultRow = pg.QueryResultRow>(
  handle: BoundedPgClient,
  sql: string,
  values?: unknown[],
  timeoutMs = PG_QUERY_TIMEOUT_MS,
): Promise<pg.QueryResult<R>> {
  if (handle.tainted) {
    throw new Error('PG client is tainted/discarded after previous timeout or error');
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let clientTimedOut = false;
  const queryPromise = values === undefined
    ? handle.client.query<R>(sql)
    : handle.client.query<R>(sql, values);
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      clientTimedOut = true;
      reject(new Error(`PG query timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  });
  try {
    return await Promise.race([queryPromise, timeoutPromise]);
  } catch (error) {
    if (clientTimedOut || isPgTimeoutError(error)) {
      handle.destroy();
    }
    if (clientTimedOut) {
      queryPromise.catch(() => undefined);
    }
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function closePgClientBounded(
  handle: BoundedPgClient,
  timeoutMs = PG_CLOSE_TIMEOUT_MS,
  failures?: string[],
  label = 'pg client',
): Promise<{ closed: boolean; timedOut: boolean; error: string | null }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  if (handle.tainted) {
    handle.destroy();
  }
  const endPromise = Promise.resolve().then(() => handle.client.end());
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      reject(new Error(`${label} end() timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  });
  try {
    await Promise.race([endPromise, timeoutPromise]);
    return { closed: true, timedOut: false, error: null };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    if (timedOut) {
      handle.destroy();
      endPromise.catch(() => undefined);
    }
    failures?.push(`${label} close failed: ${errorMessage}`);
    return { closed: false, timedOut, error: errorMessage };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function createScenarioDatabase(adminUrl: string, label: string) {
  const parsed = new URL(adminUrl);
  check(['postgres:', 'postgresql:'].includes(parsed.protocol) && ['127.0.0.1', '[::1]'].includes(parsed.hostname),
    '仅允许隔离回环 PostgreSQL 集群');
  const safeLabel = label.replace(/[^a-z0-9]/gi, '_');
  const name = `s23_${safeLabel}_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  const handle = attachPgErrorGuard(makeAdminClient(adminUrl));
  let connected = false;
  let closeWarning: string | null = null;
  try {
    await handle.client.connect();
    connected = true;
    await queryPgBounded(handle, `CREATE DATABASE ${name}`);
  } finally {
    if (connected || handle.tainted) {
      const closeResult = await closePgClientBounded(handle, PG_CLOSE_TIMEOUT_MS, undefined, `createScenarioDatabase (${name})`);
      if (!closeResult.closed) closeWarning = closeResult.error ?? 'close failed';
    } else {
      handle.destroy();
    }
  }
  if (closeWarning) {
    console.warn(`WARN: createScenarioDatabase close failed for ${name}: ${closeWarning}`);
  }
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  return { url: url.toString(), name };
}

async function dropScenarioDatabase(adminUrl: string, name: string, failures?: string[]) {
  const handle = attachPgErrorGuard(makeAdminClient(adminUrl));
  let connected = false;
  try {
    await handle.client.connect();
    connected = true;
    await queryPgBounded(handle, `DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  } catch (error) {
    failures?.push(`dropScenarioDatabase failed for ${name}: ${String(error)}`);
    throw error;
  } finally {
    if (connected || handle.tainted) {
      await closePgClientBounded(handle, PG_CLOSE_TIMEOUT_MS, failures, `dropScenarioDatabase (${name})`);
    } else {
      handle.destroy();
    }
  }
}

type TempRootCleanupResult = {
  name: string | null;
  removed: boolean;
  accessErrors: string[];
  lastError: string | null;
};

async function removeAndVerifyTempRoot(
  tempRoot: string,
  options: {
    rmFn?: (targetPath: string, rmOptions: { recursive: boolean; force: boolean }) => Promise<void>;
    accessFn?: (targetPath: string) => Promise<void>;
    maxAttempts?: number;
    retryDelayMs?: number;
  } = {},
): Promise<TempRootCleanupResult> {
  if (!tempRoot) {
    return { name: null, removed: true, accessErrors: [], lastError: null };
  }
  const rmFn = options.rmFn ?? ((targetPath, rmOptions) => rm(targetPath, rmOptions));
  const accessFn = options.accessFn ?? ((targetPath) => access(targetPath));
  const maxAttempts = options.maxAttempts ?? 12;
  const retryDelayMs = options.retryDelayMs ?? 250;
  let removed = false;
  const accessErrors: string[] = [];
  let lastError: string | null = null;
  for (let attempt = 0; attempt < maxAttempts && !removed; attempt += 1) {
    try {
      await rmFn(tempRoot, { recursive: true, force: true });
    } catch (error) {
      lastError = `rm: ${String(error)}`;
    }
    try {
      await accessFn(tempRoot);
      if (accessErrors.length === 0) {
        lastError = 'path still exists after rm';
      }
      await delay(retryDelayMs);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') {
        if (accessErrors.length === 0) {
          removed = true;
          lastError = null;
        } else {
          // 一旦发生非 ENOENT access 异常，即使后续重试返回 ENOENT 也不得抹掉 accessErrors/lastError 或标为已移除。
          removed = false;
          break;
        }
      } else {
        const message = `access ${code ?? 'unknown'}: ${String(error)}`;
        accessErrors.push(message);
        lastError = message;
        await delay(retryDelayMs);
      }
    }
  }
  return {
    name: path.basename(tempRoot),
    removed,
    accessErrors,
    lastError,
  };
}

const SELF_CHECK_MODES = [
  'cdp-handshake-timeout',
  'debug-http-slow-body',
  'pg-cleanup-timeout',
  'temp-root-access-error',
  'cleanup-only-failure',
] as const;
type SelfCheckMode = (typeof SELF_CHECK_MODES)[number];

function parseSelfCheckMode(): SelfCheckMode | null {
  const cliArg = process.argv.find((arg) => arg.startsWith('--self-check='));
  const raw = (cliArg ? cliArg.slice('--self-check='.length) : process.env.NBOT_S23_SELF_CHECK)?.trim();
  if (!raw) return null;
  if ((SELF_CHECK_MODES as readonly string[]).includes(raw)) {
    return raw as SelfCheckMode;
  }
  throw new Error(`无效的 S23 自检开关: ${raw}；可选值: ${SELF_CHECK_MODES.join(', ')}`);
}

async function startHangingPgWireServer(): Promise<{ url: string; close: () => Promise<void> }> {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    let handshakeDone = false;
    socket.on('close', () => { sockets.delete(socket); });
    socket.on('error', () => undefined);
    socket.on('data', (chunk) => {
      if (handshakeDone) return;
      // 若 pg 先发 SSLRequest (len=8, code=80877103)，回 'N' 后等待真实 StartupMessage。
      if (chunk.length === 8 && chunk.readInt32BE(4) === 80877103) {
        socket.write(Buffer.from('N'));
        return;
      }
      handshakeDone = true;
      const authOk = Buffer.from([0x52, 0x00, 0x00, 0x00, 0x08, 0x00, 0x00, 0x00, 0x00]);
      const readyForQuery = Buffer.from([0x5a, 0x00, 0x00, 0x00, 0x05, 0x49]);
      socket.write(Buffer.concat([authOk, readyForQuery]));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    url: `postgres://s23:s23@127.0.0.1:${port}/s23_hang`,
    close: async () => {
      for (const socket of sockets) {
        if (!socket.destroyed) socket.destroy();
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function finalizeBrowserCleanup(options: {
  adminUrl?: string;
  evidenceDir: string;
  protocol?: BrowserProtocol;
  chrome?: ChildProcess;
  tempRoot: string;
  tempRootAccessFn?: (targetPath: string) => Promise<void>;
  scenarioDatabases: string[];
  cleanupFailures: string[];
  selfCheck?: Record<string, unknown>;
}): Promise<Record<string, unknown>> {
  const {
    adminUrl, evidenceDir, protocol, chrome, tempRoot,
    tempRootAccessFn, scenarioDatabases, cleanupFailures, selfCheck,
  } = options;
  try {
    if (protocol) {
      await protocol.send('Browser.close', {}, undefined, 5000).catch(() => undefined);
      protocol.close();
    }
  } catch (error) {
    cleanupFailures.push(`protocol close failed: ${String(error)}`);
  }
  let chromeStop: Record<string, unknown> | null = null;
  if (chrome) {
    try {
      chromeStop = await stopOwnedChrome(chrome);
      if (!chromeStop.exited) cleanupFailures.push(`chrome still alive pid=${chrome.pid}`);
    } catch (error) {
      cleanupFailures.push(`chrome stop failed: ${String(error)}`);
    }
  }
  const tempRootCleanup = await removeAndVerifyTempRoot(tempRoot, { accessFn: tempRootAccessFn });
  if (!tempRootCleanup.removed || tempRootCleanup.accessErrors.length > 0) {
    cleanupFailures.push(
      `tempRoot not confirmed removed: ${tempRootCleanup.name ?? 'uninitialized'}${tempRootCleanup.lastError ? ` (${tempRootCleanup.lastError})` : ''}`,
    );
  }
  const databasesRemaining: string[] = [];
  for (const name of scenarioDatabases) {
    if (!adminUrl) {
      cleanupFailures.push(`database cleanup skipped (missing adminUrl) for ${name}`);
      databasesRemaining.push(name);
      continue;
    }
    const handle = attachPgErrorGuard(makeAdminClient(adminUrl));
    let connected = false;
    try {
      await handle.client.connect();
      connected = true;
      const existing = await queryPgBounded(handle, 'SELECT 1 FROM pg_database WHERE datname = $1', [name]);
      if ((existing.rowCount ?? 0) > 0) {
        await queryPgBounded(handle, `DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
        const again = await queryPgBounded(handle, 'SELECT 1 FROM pg_database WHERE datname = $1', [name]);
        if ((again.rowCount ?? 0) > 0) databasesRemaining.push(name);
      }
    } catch (error) {
      cleanupFailures.push(`database cleanup check failed for ${name}: ${String(error)}`);
      databasesRemaining.push(name);
    } finally {
      if (connected || handle.tainted) {
        await closePgClientBounded(handle, PG_CLOSE_TIMEOUT_MS, cleanupFailures, `database cleanup client (${name})`);
      } else {
        handle.destroy();
      }
      if (handle.asyncErrors.length > 0) {
        cleanupFailures.push(`database cleanup client async error (${name}): ${handle.asyncErrors.join('; ')}`);
      }
    }
  }
  if (databasesRemaining.length) cleanupFailures.push(`databases remaining: ${databasesRemaining.join(',')}`);
  let cleanupResult: Record<string, unknown> = {
    ok: cleanupFailures.length === 0,
    chrome: chromeStop,
    tempRoot: tempRootCleanup,
    databases: scenarioDatabases.map((name) => ({ name, removed: !databasesRemaining.includes(name) })),
    failures: cleanupFailures,
    recordedAt: new Date().toISOString(),
    ...(selfCheck ? { selfCheck } : {}),
  };
  try {
    await writeFile(path.join(evidenceDir, 'cleanup.json'), JSON.stringify(cleanupResult, null, 2), 'utf8');
  } catch (error) {
    cleanupFailures.push(`cleanup.json write failed: ${String(error)}`);
    cleanupResult = { ...cleanupResult, ok: false, failures: cleanupFailures };
  }
  return cleanupResult;
}

function applyExitOutcome(
  runError: unknown,
  cleanupResult: Record<string, unknown> | null,
  summary: Record<string, unknown> | null,
) {
  if (runError) {
    if (cleanupResult && cleanupResult.ok !== true) console.error('CLEANUP_FAILED', JSON.stringify(cleanupResult));
    process.exitCode = 1;
    return;
  }
  if (!cleanupResult || cleanupResult.ok !== true) {
    console.error('CLEANUP_FAILED', JSON.stringify(cleanupResult));
    process.exitCode = 2;
    return;
  }
  if (summary) console.log(JSON.stringify(summary));
}

async function runSelfCheckMain(mode: SelfCheckMode) {
  const adminUrl = process.env.NBOT_S23_ADMIN_DATABASE_URL ?? process.env.NBOT_DISPATCH_TEST_POSTGRES_URL;
  const evidenceRoot = process.env.NBOT_S23_EVIDENCE_DIR ?? path.join(
    process.env.NBOT_EVIDENCE_ROOT ?? path.resolve('tmp'), 'M2-R2', 'S23', `self-check-${mode}-${Date.now()}`,
  );
  const evidenceDir = await realpath(await mkdir(evidenceRoot, { recursive: true }).then(() => evidenceRoot));
  const cleanupFailures: string[] = [];
  const closers: Array<() => Promise<void>> = [];
  const detail: Record<string, unknown> = { mode };
  let tempRoot = '';
  let tempRootAccessFn: ((targetPath: string) => Promise<void>) | undefined;
  let runError: unknown = null;
  let summary: Record<string, unknown> | null = null;
  let cleanupResult: Record<string, unknown> | null = null;

  try {
    tempRoot = await mkdtemp(path.join(os.tmpdir(), 'nbot-s23-browser-'));
    if (mode === 'cdp-handshake-timeout') {
      const abortDiagnostics: string[] = [];
      const cdpServer = http.createServer((_req, _res) => { /* never reply */ });
      const cdpSockets = new Set<import('node:stream').Duplex>();
      cdpServer.on('upgrade', (_req, socket) => {
        cdpSockets.add(socket);
        socket.on('close', () => cdpSockets.delete(socket));
        socket.on('error', () => undefined);
        socket.resume(); /* accept TCP, never send 101 */
      });
      await new Promise<void>((resolve) => cdpServer.listen(0, '127.0.0.1', resolve));
      closers.push(() => new Promise<void>((resolve) => {
        for (const socket of cdpSockets) {
          if (!socket.destroyed) socket.destroy();
        }
        cdpServer.closeAllConnections();
        cdpServer.close(() => resolve());
      }));
      const address = cdpServer.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      const startedAt = Date.now();
      detail.abortDiagnostics = abortDiagnostics;
      try {
        await BrowserProtocol.connect(`ws://127.0.0.1:${port}/devtools/browser/hang`, 1_500, {
          abortCloseWaitMs: CDP_ABORT_CLOSE_WAIT_MS,
          onAbortDiagnostic: (message) => abortDiagnostics.push(message),
        });
        throw new Error('预期 CDP 握手超时但意外连接成功');
      } catch (error) {
        detail.elapsedMs = Date.now() - startedAt;
        detail.errorMessage = error instanceof Error ? error.message : String(error);
        throw error;
      }
    }
    if (mode === 'debug-http-slow-body') {
      const server = http.createServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.write('{"webSocketDebuggerUrl":"');
        res.flushHeaders();
        // 故意挂起响应体，验证 3s 可中止超时覆盖正文读取。
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      closers.push(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      const startedAt = Date.now();
      try {
        await fetchJsonWithTimeout(`http://127.0.0.1:${port}/json/version`, DEBUG_HTTP_TIMEOUT_MS);
        throw new Error('预期调试 HTTP 慢正文超时但意外成功');
      } catch (error) {
        detail.elapsedMs = Date.now() - startedAt;
        detail.errorMessage = error instanceof Error ? error.message : String(error);
        throw error;
      }
    }
    if (mode === 'pg-cleanup-timeout') {
      const independentDir = await mkdtemp(path.join(os.tmpdir(), 'nbot-s23-independent-'));
      if (adminUrl) {
        const realHandle = attachPgErrorGuard(makeAdminClient(adminUrl));
        const realStart = Date.now();
        let connected = false;
        try {
          await realHandle.client.connect();
          connected = true;
          await queryPgBounded(realHandle, 'SELECT pg_sleep(10)');
          cleanupFailures.push('expected real pg_sleep(10) statement_timeout but query succeeded');
        } catch (error) {
          const code = (error as { code?: unknown } | null)?.code ?? null;
          detail.serverStatementTimeout = { elapsedMs: Date.now() - realStart, code, error: String(error) };
          cleanupFailures.push(`real pg statement_timeout probe: ${String(error)}`);
        } finally {
          if (connected || realHandle.tainted) {
            await closePgClientBounded(realHandle, PG_CLOSE_TIMEOUT_MS, cleanupFailures, 'self-check-real-pg');
          } else {
            realHandle.destroy();
          }
        }
      }
      const hangServer = await startHangingPgWireServer();
      closers.push(hangServer.close);
      const mockQueryHandle = attachPgErrorGuard(makeAdminClient(hangServer.url));
      const queryStart = Date.now();
      let queryConnected = false;
      try {
        await mockQueryHandle.client.connect();
        queryConnected = true;
        await queryPgBounded(mockQueryHandle, 'SELECT 1');
        cleanupFailures.push('expected client query_timeout but query succeeded');
      } catch (error) {
        const destroyed = Boolean(mockQueryHandle.client.connection?.stream?.destroyed);
        let reuseRejected = false;
        try {
          await queryPgBounded(mockQueryHandle, 'SELECT 2');
        } catch {
          reuseRejected = true;
        }
        detail.clientQueryTimeout = {
          elapsedMs: Date.now() - queryStart,
          tainted: mockQueryHandle.tainted,
          streamDestroyed: destroyed,
          reuseRejected,
          error: String(error),
        };
        cleanupFailures.push(`pg client query_timeout probe: ${String(error)}`);
      } finally {
        if (queryConnected || mockQueryHandle.tainted) {
          await closePgClientBounded(mockQueryHandle, PG_CLOSE_TIMEOUT_MS, cleanupFailures, 'self-check-mock-query');
        } else {
          mockQueryHandle.destroy();
        }
      }
      let mockCloseDestroyed = false;
      const mockCloseClient = {
        connection: {
          stream: {
            destroyed: false,
            destroy() {
              mockCloseDestroyed = true;
              this.destroyed = true;
            },
          },
        },
        end: () => new Promise<void>(() => undefined),
        on() { return this; },
      } as unknown as pg.Client;
      const mockCloseHandle = attachPgErrorGuard(mockCloseClient);
      const closeStart = Date.now();
      const closeResult = await closePgClientBounded(mockCloseHandle, PG_CLOSE_TIMEOUT_MS, cleanupFailures, 'self-check-hang-close');
      detail.closeTimeout = {
        elapsedMs: Date.now() - closeStart,
        closed: closeResult.closed,
        timedOut: closeResult.timedOut,
        streamDestroyed: mockCloseDestroyed,
        error: closeResult.error,
      };
      const independentCleanup = await removeAndVerifyTempRoot(independentDir);
      detail.independentResourceRemoved = independentCleanup.removed;
      if (!independentCleanup.removed) cleanupFailures.push('independent resource cleanup failed');
      summary = { ok: true, selfCheck: mode };
    } else if (mode === 'temp-root-access-error') {
      let calls = 0;
      tempRootAccessFn = async (targetPath: string) => {
        calls += 1;
        if (calls === 1) {
          throw Object.assign(new Error('Injected EACCES on tempRoot access'), { code: 'EACCES' });
        }
        await access(targetPath);
      };
      detail.injectedCode = 'EACCES';
      summary = { ok: true, selfCheck: mode };
    } else if (mode === 'cleanup-only-failure') {
      cleanupFailures.push('injected pure cleanup failure (self-check)');
      summary = { ok: true, selfCheck: mode };
    }
  } catch (error) {
    runError = error;
    console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  } finally {
    for (const close of closers) {
      await close().catch((error) => cleanupFailures.push(`self-check server close failed: ${String(error)}`));
    }
    cleanupResult = await finalizeBrowserCleanup({
      adminUrl,
      evidenceDir,
      tempRoot,
      tempRootAccessFn,
      scenarioDatabases: [],
      cleanupFailures,
      selfCheck: detail,
    });
  }
  applyExitOutcome(runError, cleanupResult, summary);
}

async function stopOwnedChrome(proc: ChildProcess): Promise<{
  exited: boolean; exitCode: number | null; signal: string | null; forced: boolean; alive: boolean;
}> {
  const pid = proc.pid;
  const alive = () => {
    if (!pid) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  if (proc.exitCode !== null || proc.signalCode !== null) {
    return { exited: !alive(), exitCode: proc.exitCode, signal: proc.signalCode, forced: false, alive: alive() };
  }
  const exitPromise = new Promise<void>((resolve) => proc.once('exit', () => resolve()));
  const waitExit = async (ms: number) => {
    await Promise.race([exitPromise, delay(ms)]);
  };
  // 先等待 CDP Browser.close 的优雅退出，超时再按进程树强制清理自有 Chrome。
  await waitExit(2500);
  let forced = false;
  if (alive()) {
    forced = true;
    if (process.platform === 'win32' && pid) {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
    } else {
      try { proc.kill(); } catch { /* ignore */ }
    }
    await waitExit(5000);
  }
  const deadline = Date.now() + 5000;
  while (alive() && Date.now() < deadline) await delay(100);
  return { exited: !alive(), exitCode: proc.exitCode, signal: proc.signalCode, forced, alive: alive() };
}

const AUTH_IDB_HELPERS = `
    const __s23AuthDbName = 'nbot.auth.store';
    const __s23OpenAuthDb = () => new Promise((resolve, reject) => {
      if (typeof indexedDB === 'undefined' || !indexedDB) { reject(new Error('indexedDB unavailable')); return; }
      let req;
      try { req = indexedDB.open(__s23AuthDbName, 1); } catch (e) { reject(e); return; }
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: 'key' });
        if (!db.objectStoreNames.contains('sessions')) db.createObjectStore('sessions', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('tombstones')) db.createObjectStore('tombstones', { keyPath: 'id' });
      };
      req.onerror = () => reject(req.error || new Error('open failed'));
      req.onsuccess = () => resolve(req.result);
    });
    const __s23DecodeToken = (token) => {
      try {
        if (!token) return null;
        const part = token.split('.')[1];
        const normalized = part.replace(/-/g, '+').replace(/_/g, '/');
        const payload = JSON.parse(atob(normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=')));
        return { sid: payload.sid ?? null, ep: payload.ep ?? null };
      } catch { return null; }
    };
    window.__s23SeedSession = async (apiBase, auth, serviceGeneration = 0) => {
      const db = await __s23OpenAuthDb();
      const now = new Date().toISOString();
      const loginInstanceId = (typeof crypto !== 'undefined' && crypto.randomUUID) ? crypto.randomUUID() : 'seed-' + Math.random().toString(16).slice(2);
      const claims = __s23DecodeToken(auth.accessToken) || { sid: null, ep: null };
      const record = {
        id: JSON.stringify([apiBase, loginInstanceId]), apiBase, loginInstanceId, credentialRevision: 1,
        accessToken: auth.accessToken, refreshToken: auth.refreshToken, user: auth.user,
        sid: claims.sid, dataEpoch: claims.ep, createdAt: now, updatedAt: now,
      };
      await new Promise((resolve, reject) => {
        const tx = db.transaction(['meta', 'sessions'], 'readwrite');
        const meta = tx.objectStore('meta');
        meta.put({ key: 'selection', apiBase, serviceGeneration, updatedAt: now });
        tx.objectStore('sessions').put(record);
        meta.put({ key: 'current:' + apiBase, apiBase, loginInstanceId, updatedAt: now });
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error || new Error('seed abort'));
        tx.onerror = () => reject(tx.error || new Error('seed error'));
      });
      db.close();
      return { apiBase, loginInstanceId, credentialRevision: 1 };
    };
    window.__s23ReadCurrentSession = async (expectedBase) => {
      try {
        const base = typeof expectedBase === 'string' ? expectedBase : (localStorage.getItem('nbot.apiBaseUrl') || '').trim().replace(/\\/+$/, '');
        const db = await __s23OpenAuthDb();
        const result = await new Promise((resolve, reject) => {
          const tx = db.transaction(['meta', 'sessions', 'tombstones'], 'readonly');
          const meta = tx.objectStore('meta');
          const sessions = tx.objectStore('sessions');
          const tombstones = tx.objectStore('tombstones');
          const selReq = meta.get('selection');
          const ptrReq = meta.get('current:' + base);
          let out = { selection: null, pointer: null, tombstone: null, session: null };
          const finish = () => {
            const selection = selReq.result || null;
            const pointer = ptrReq.result || null;
            out.selection = selection; out.pointer = pointer;
            if (!selection || !pointer || !pointer.loginInstanceId) { resolve(out); return; }
            const id = JSON.stringify([base, pointer.loginInstanceId]);
            const tombReq = tombstones.get(id);
            const sesReq = sessions.get(id);
            let n = 2;
            const done = () => {
              n -= 1; if (n > 0) return;
              out.tombstone = tombReq.result || null;
              out.session = sesReq.result || null;
              resolve(out);
            };
            tombReq.onsuccess = done; sesReq.onsuccess = done;
            tombReq.onerror = () => reject(tombReq.error); sesReq.onerror = () => reject(sesReq.error);
          };
          let n = 2;
          const ready = () => { n -= 1; if (n > 0) return; finish(); };
          selReq.onsuccess = ready; ptrReq.onsuccess = ready;
          selReq.onerror = () => reject(selReq.error); ptrReq.onerror = () => reject(ptrReq.error);
        });
        db.close();
        return result;
      } catch { return null; }
    };
    window.__s23TokenClaims = async () => {
      const state = await window.__s23ReadCurrentSession();
      const token = state && state.session ? state.session.accessToken : null;
      if (!token) return null;
      return __s23DecodeToken(token);
    };
`;

function buildInjection(options: {
  marker: string;
  apiBase?: string | null;
  holdStorage?: boolean;
}): string {
  const { marker, apiBase = null, holdStorage = false } = options;
  return `(() => {
    ${holdStorage ? `
    const __s23HeldStorage = [];
    const __s23OriginalAddEventListener = window.addEventListener.bind(window);
    window.addEventListener = function(type, listener, options) {
      if (type === 'storage') {
        __s23HeldStorage.push({ listener, options });
        return;
      }
      return __s23OriginalAddEventListener(type, listener, options);
    };
    window.__s23HeldStorage = __s23HeldStorage;
    window.__s23ReleaseHeldStorage = (eventLike) => {
      const event = eventLike || { key: 'nbot.apiBaseUrl', storageArea: window.localStorage };
      for (const entry of __s23HeldStorage.slice()) {
        try {
          if (typeof entry.listener === 'function') entry.listener.call(window, event);
          else if (entry.listener && typeof entry.listener.handleEvent === 'function') entry.listener.handleEvent(event);
        } catch {}
      }
    };` : ''}
    ${apiBase ? `localStorage.setItem('nbot.apiBaseUrl', ${JSON.stringify(apiBase)});` : ''}
    ${AUTH_IDB_HELPERS}
    window.__s23 = {
      marker: ${JSON.stringify(marker)}, loadedAt: performance.timeOrigin,
      requests: [], wsFrames: [], wsCloses: [], wsConnections: [], heldRequests: [],
      injectedFrames: [], restoreResponses: [], phaseMarks: {}, sockets: [], holds: [], holdSeq: 0, queue401Mode: null,
      idbTransactions: [], loginResponseTags: [], blocker: null, __creatingBlockerTx: false, failTombstoneTx: false,
      installCommitSwitchBase: null,
    };
    const now = () => performance.timeOrigin + performance.now();
    const tokenTag = (value) => {
      if (!value) return null;
      const token = String(value).replace(/^Bearer\\s+/i, '');
      let hash = 2166136261;
      for (let i = 0; i < token.length; i += 1) {
        hash ^= token.charCodeAt(i);
        hash = Math.imul(hash, 16777619);
      }
      return (hash >>> 0).toString(16);
    };
    if (typeof IDBDatabase !== 'undefined') {
      const __s23OriginalTransaction = IDBDatabase.prototype.transaction;
      IDBDatabase.prototype.transaction = function(storeNames, mode, options) {
        const isBlocker = Boolean(window.__s23 && window.__s23.__creatingBlockerTx);
        const tx = __s23OriginalTransaction.call(this, storeNames, mode, options);
        try {
          const names = Array.from(storeNames || []);
          const shouldFailTombstone = Boolean(
            window.__s23 && window.__s23.failTombstoneTx && String(mode || 'readonly') === 'readwrite' &&
            names.includes('tombstones')
          );
          if (window.__s23 && Array.isArray(window.__s23.idbTransactions) && window.__s23.idbTransactions.length < 400) {
            window.__s23.idbTransactions.push({
              at: performance.timeOrigin + performance.now(),
              storeNames: names,
              mode: String(mode || 'readonly'),
              blocker: isBlocker,
              failed: shouldFailTombstone,
            });
          }
          if (shouldFailTombstone) {
            // 微任务里中止事务，确保调用方已挂好 onabort/onerror，模拟浏览器存储故障导致撤回墓碑失败。
            queueMicrotask(() => {
              try { tx.abort(); } catch {}
            });
          }
          if (window.__s23 && window.__s23.installCommitSwitchBase &&
              String(mode || 'readonly') === 'readwrite' && names.includes('meta') &&
              names.includes('sessions') && !names.includes('tombstones')) {
            const switchBase = window.__s23.installCommitSwitchBase;
            window.__s23.installCommitSwitchBase = null;
            // 在安装事务请求全部成功、complete 回调交给应用前同步发布目标地址，精确模拟切服卡在 selReq.onsuccess 与 tx.oncomplete 之间。
            tx.addEventListener('complete', () => {
              try { localStorage.setItem('nbot.apiBaseUrl', switchBase); } catch {}
            });
          }
        } catch {}
        return tx;
      };
      window.__s23SetTombstoneTxFailure = (value) => {
        if (window.__s23) window.__s23.failTombstoneTx = Boolean(value);
        return Boolean(window.__s23 && window.__s23.failTombstoneTx);
      };
      window.__s23ArmInstallCommitSwitch = (base) => {
        if (window.__s23) window.__s23.installCommitSwitchBase = String(base);
        return Boolean(window.__s23 && window.__s23.installCommitSwitchBase === String(base));
      };
    }
    window.__s23ReadAuthStoreSnapshot = async () => {
      try {
        const db = await __s23OpenAuthDb();
        const result = await new Promise((resolve, reject) => {
          const tx = db.transaction(['meta', 'sessions', 'tombstones'], 'readonly');
          const metaReq = tx.objectStore('meta').getAll();
          const sesReq = tx.objectStore('sessions').getAll();
          const tombReq = tx.objectStore('tombstones').getAll();
          tx.oncomplete = () => resolve({
            meta: (metaReq.result || []).map((item) => item && typeof item === 'object'
              ? { key: item.key, apiBase: item.apiBase ?? null, serviceGeneration: item.serviceGeneration ?? null, loginInstanceId: item.loginInstanceId ?? null }
              : item),
            sessions: (sesReq.result || []).map((item) => item && typeof item === 'object'
              ? {
                  id: item.id, apiBase: item.apiBase, loginInstanceId: item.loginInstanceId,
                  credentialRevision: item.credentialRevision, sid: item.sid ?? null, dataEpoch: item.dataEpoch ?? null,
                  hasAccessToken: typeof item.accessToken === 'string' && item.accessToken.length > 0,
                  hasRefreshToken: typeof item.refreshToken === 'string' && item.refreshToken.length > 0,
                }
              : item),
            tombstones: (tombReq.result || []).map((item) => item && typeof item === 'object'
              ? { id: item.id, apiBase: item.apiBase, loginInstanceId: item.loginInstanceId, reason: item.reason ?? null, revokedAt: item.revokedAt ?? null }
              : item),
          });
          tx.onerror = () => reject(tx.error || new Error('snapshot error'));
          tx.onabort = () => reject(tx.error || new Error('snapshot abort'));
        });
        db.close();
        return result;
      } catch { return null; }
    };
    window.__s23StartAuthDbBlocker = async () => {
      try {
        const db = await __s23OpenAuthDb();
        window.__s23.__creatingBlockerTx = true;
        let tx;
        try {
          tx = db.transaction(['meta', 'sessions'], 'readwrite');
        } finally {
          window.__s23.__creatingBlockerTx = false;
        }
        const state = { active: true, stopped: false, stopRequested: false, startedAt: now(), iterations: 0 };
        window.__s23.blocker = state;
        const meta = tx.objectStore('meta');
        const abort = () => { try { tx.abort(); } catch {} };
        const pump = () => {
          if (state.stopRequested) { abort(); return; }
          state.iterations += 1;
          const req = meta.get('__s23_blocker__');
          req.onsuccess = () => { if (state.stopRequested) abort(); else pump(); };
          req.onerror = () => abort();
        };
        tx.onabort = () => { state.stopped = true; state.active = false; db.close(); };
        tx.oncomplete = () => { state.stopped = true; state.active = false; db.close(); };
        pump();
        return { started: true, at: state.startedAt };
      } catch { return null; }
    };
    window.__s23StopAuthDbBlocker = () => {
      const state = window.__s23 && window.__s23.blocker;
      if (!state) return false;
      state.stopRequested = true;
      return true;
    };
    const headerAuth = (headers) => {
      try {
        if (!headers) return null;
        if (typeof Headers !== 'undefined' && headers instanceof Headers) return headers.get('Authorization');
        if (Array.isArray(headers)) {
          const found = headers.find((item) => Array.isArray(item) && String(item[0]).toLowerCase() === 'authorization');
          return found ? String(found[1]) : null;
        }
        for (const key of Object.keys(headers)) {
          if (key.toLowerCase() === 'authorization') return String(headers[key]);
        }
      } catch {}
      return null;
    };
    const serviceOf = (raw) => {
      try {
        if (String(raw).startsWith('http://127.0.0.1:1')) return 'unreachable';
        const pathname = new URL(String(raw), location.href).pathname;
        if (pathname.startsWith('/svc-a/')) return 'A';
        if (pathname.startsWith('/svc-b/')) return 'B';
        return 'hub';
      } catch { return 'unknown'; }
    };
    const recordRestoreResponse = (pathname, response) => {
      if (pathname !== '/api/v1/backups/restore' && pathname !== '/api/v1/backups/restore/status') return;
      try {
        response.clone().json().then((json) => {
          const error = json && json.ok === false && json.error ? json.error : null;
          window.__s23.restoreResponses.push({
            at: now(), path: pathname, status: response.status, ok: Boolean(json && json.ok),
            code: error ? error.code : null, userMessage: error ? error.userMessage : null,
            state: json && json.data && json.data.request ? json.data.request.state : null,
            detail: json && json.data && json.data.request && json.data.request.run ? json.data.request.run.errorDetail : null,
          });
        }).catch(() => undefined);
      } catch {}
    };
    const recordLoginResponseTag = (entry, response) => {
      const pathname = entry.path;
      if (!(pathname.endsWith('/api/v1/auth/login') || pathname.endsWith('/api/v1/auth/setup-owner') ||
            pathname.endsWith('/api/v1/auth/refresh'))) return;
      try {
        response.clone().json().then((json) => {
          const token = json && json.ok && json.data && typeof json.data.accessToken === 'string'
            ? json.data.accessToken : null;
          if (!token) return;
          const claims = __s23DecodeToken(token);
          window.__s23.loginResponseTags.push({
            at: now(), path: pathname, service: entry.service, tokenTag: tokenTag(token),
            sid: claims ? claims.sid : null, ep: claims ? claims.ep : null, status: response.status,
          });
        }).catch(() => undefined);
      } catch {}
    };
    const takeArmedHold = (method, parsed) => {
      for (const hold of window.__s23.holds) {
        if (hold.state !== 'armed' || hold.method !== method) continue;
        if (hold.pathIncludes && !parsed.pathname.includes(hold.pathIncludes)) continue;
        if (hold.queryIncludes && !parsed.search.includes(hold.queryIncludes)) continue;
        hold.state = 'taken';
        return hold;
      }
      return null;
    };
    window.__s23HoldNext = (match) => {
      const id = ++window.__s23.holdSeq;
      window.__s23.holds.push({
        id, method: String(match.method || 'GET').toUpperCase(), pathIncludes: match.path || '',
        queryIncludes: match.query || '', mode: match.before ? 'before' : 'after', state: 'armed',
      });
      return id;
    };
    window.__s23ReleaseHold = async (id) => {
      const hold = window.__s23.holds.find((item) => item.id === id);
      if (!hold || typeof hold.release !== 'function') return null;
      await hold.release();
      return { id, mode: hold.mode, releasedAt: now() };
    };
    const originalFetch = window.fetch.bind(window);
    window.fetch = async (...args) => {
      const raw = String(args[0]);
      const method = String(args[1]?.method || 'GET').toUpperCase();
      const parsed = new URL(raw, location.href);
      const authTag = tokenTag(headerAuth(args[1]?.headers));
      let bodyText = null;
      if (typeof args[1]?.body === 'string') {
        try {
          const parsedBody = JSON.parse(args[1].body);
          if (parsedBody && typeof parsedBody === 'object') {
            for (const key of ['password', 'accessToken', 'refreshToken']) {
              if (key in parsedBody) parsedBody[key] = '[REDACTED]';
            }
            bodyText = JSON.stringify(parsedBody);
          } else { bodyText = String(args[1].body); }
        } catch {
          bodyText = String(args[1].body).replace(/("(?:password|accessToken|refreshToken)"\\s*:\\s*")[^"]*(")/g, '$1[REDACTED]$2');
        }
      }
      const entry = { method, path: parsed.pathname, search: parsed.search, url: parsed.href,
        queryEntries: Array.from(parsed.searchParams.entries()), bodyText, authTag,
        status: null, at: now(), service: serviceOf(raw) };
      window.__s23.requests.push(entry);
      if (window.__s23.queue401Mode && method === 'GET' && parsed.pathname.includes('/send-queue') &&
          parsed.searchParams.getAll('clientMsgId').length === 50) {
        const mode = window.__s23.queue401Mode;
        window.__s23.queue401Mode = null;
        const code = mode === 'revoked-once' ? 'AUTH_REVOKED' : 'UNAUTHORIZED';
        entry.status = 401;
        entry.errorCode = code;
        return new Response(JSON.stringify({ ok: false, error: {
          code, message: code, userMessage: code === 'AUTH_REVOKED' ? '账号已被停用或移除，已下线' : '登录状态已过期，请重新登录',
        } }), { status: 401, headers: { 'content-type': 'application/json' } });
      }
      const hold = takeArmedHold(method, parsed);
      if (hold && hold.mode === 'before') {
        const rec = { id: hold.id, mode: 'before', method, path: parsed.pathname, search: parsed.search,
          service: entry.service, authTag, heldAt: now(), sentAt: null, releasedAt: null, status: null };
        window.__s23.heldRequests.push(rec);
        entry.held = true; entry.holdId = hold.id;
        hold.rec = rec; hold.entry = entry;
        return await new Promise((resolve, reject) => {
          hold.release = async () => {
            rec.sentAt = now();
            try {
              const response = await originalFetch(...args);
              rec.status = response.status; entry.status = response.status; rec.releasedAt = now();
              recordRestoreResponse(parsed.pathname, response);
              recordLoginResponseTag(entry, response);
              try {
                response.clone().json().then((json) => {
                  if (json && json.ok === false && json.error) {
                    entry.errorCode = json.error.code || null;
                    rec.errorCode = json.error.code || null;
                  }
                }).catch(() => undefined);
              } catch {}
              resolve(response);
            } catch (error) {
              entry.error = true; rec.error = true; rec.releasedAt = now();
              reject(error);
            }
          };
          hold.reject = reject;
        });
      }
      try {
        const response = await originalFetch(...args);
        entry.status = response.status;
        recordRestoreResponse(parsed.pathname, response);
        recordLoginResponseTag(entry, response);
        if (parsed.pathname.startsWith('/api/v1/code/attention/visits')) {
          try {
            response.clone().json().then((json) => {
              if (json && json.ok === false && json.error) entry.errorCode = json.error.code || null;
            }).catch(() => undefined);
          } catch {}
        }
        if (hold && hold.mode === 'after') {
          const rec = { id: hold.id, mode: 'after', method, path: parsed.pathname, search: parsed.search,
            service: entry.service, authTag, heldAt: now(), receivedAt: now(), releasedAt: null,
            status: response.status, errorCode: null };
          window.__s23.heldRequests.push(rec);
          entry.held = true; entry.holdId = hold.id;
          hold.rec = rec; hold.entry = entry;
          try {
            response.clone().json().then((json) => {
              if (json && json.ok === false && json.error) rec.errorCode = json.error.code || null;
            }).catch(() => undefined);
          } catch {}
          return await new Promise((resolve) => {
            hold.release = () => { rec.releasedAt = now(); resolve(response); };
          });
        }
        return response;
      } catch (error) {
        entry.error = true;
        throw error;
      }
    };
    const OriginalWebSocket = window.WebSocket;
    window.WebSocket = class extends OriginalWebSocket {
      constructor(url, protocols) {
        super(url, protocols);
        const service = serviceOf(url);
        if (String(url).includes('/ws/client')) {
          const index = window.__s23.sockets.length;
          this.__s23Index = index;
          this.__s23Service = service;
          window.__s23.sockets.push(this);
          window.__s23.wsConnections.push({ at: now(), service, path: new URL(String(url), location.href).pathname });
          this.addEventListener('message', (event) => {
            try {
              const frame = JSON.parse(String(event.data));
              const payload = frame && frame.payload && typeof frame.payload === 'object' ? frame.payload : {};
              window.__s23.wsFrames.push({
                type: String(frame.type || ''), at: now(), service, socketIndex: index,
                sid: typeof payload.sid === 'string' ? payload.sid : undefined,
                dataEpoch: typeof payload.dataEpoch === 'string' ? payload.dataEpoch : undefined,
                permissionGeneration: typeof payload.permissionGeneration === 'string' ? payload.permissionGeneration : undefined,
                revision: typeof payload.revision === 'string' ? payload.revision : undefined,
                refetchAll: typeof payload.refetchAll === 'boolean' ? payload.refetchAll : undefined,
                affectedCount: Array.isArray(payload.affectedIds) ? payload.affectedIds.length : undefined,
              });
            } catch {}
          });
          this.addEventListener('close', (event) => {
            window.__s23.wsCloses.push({ code: event.code, reason: event.reason, at: now(),
              service, socketIndex: index });
          });
        }
      }
    };
    window.__s23InjectFrame = (socketIndex, frame, source) => {
      const socket = window.__s23.sockets[socketIndex];
      if (!socket || typeof socket.onmessage !== 'function') return false;
      socket.onmessage(new MessageEvent('message', { data: JSON.stringify(frame) }));
      window.__s23.injectedFrames.push({ at: now(), type: String(frame.type || ''),
        socketIndex, source: source || 'active-socket', service: socket.__s23Service });
      return true;
    };
    window.__s23CaptureOldHandler = (socketIndex) => {
      const socket = window.__s23.sockets[socketIndex];
      window.__s23._oldHandlers = window.__s23._oldHandlers || {};
      window.__s23._oldHandlers[socketIndex] = socket && socket.onmessage ? socket.onmessage : null;
      return typeof window.__s23._oldHandlers[socketIndex] === 'function';
    };
    window.__s23InvokeOldHandler = (socketIndex, frame) => {
      const handler = window.__s23._oldHandlers && window.__s23._oldHandlers[socketIndex];
      if (typeof handler !== 'function') return false;
      handler(new MessageEvent('message', { data: JSON.stringify(frame) }));
      const socket = window.__s23.sockets[socketIndex];
      window.__s23.injectedFrames.push({ at: now(), type: String(frame.type || ''),
        socketIndex, source: 'retained-onmessage', service: socket ? socket.__s23Service : undefined });
      return true;
    };
    window.__s23SetInput = (placeholder, value) => {
      const input = document.querySelector('input[placeholder="' + placeholder + '"]');
      if (!input) return false;
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    };
    window.__s23SetByLabel = (label, value) => {
      const input = document.querySelector('[aria-label="' + label + '"]');
      if (!input) return false;
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    };
    window.__s23ClickText = (selector, pattern) => {
      const regex = new RegExp(pattern);
      const target = [...document.querySelectorAll(selector)].find((node) => regex.test(node.textContent || ''));
      if (!target) return false;
      target.click();
      return true;
    };
    window.__s23ClickInboxRow = (pattern) => {
      const regex = new RegExp(pattern);
      const dialog = document.querySelector('dialog[aria-label="需要你"]');
      if (!dialog) return false;
      const row = [...dialog.querySelectorAll('li')].find((item) => regex.test(item.textContent || ''));
      if (!row) return false;
      const button = row.querySelector('button');
      if (!button) return false;
      button.click();
      return true;
    };
    window.__s23Phase = (name) => {
      window.__s23.phaseMarks = window.__s23.phaseMarks || {};
      window.__s23.phaseMarks[name] = window.__s23.requests.length;
    };
  })()`;
}

async function main() {
  const selfCheckMode = parseSelfCheckMode();
  if (selfCheckMode) {
    await runSelfCheckMain(selfCheckMode);
    return;
  }
  const adminUrl = process.env.NBOT_S23_ADMIN_DATABASE_URL ?? process.env.NBOT_DISPATCH_TEST_POSTGRES_URL;
  check(adminUrl, '必须提供隔离 PostgreSQL 16.13 管理连接（NBOT_DISPATCH_TEST_POSTGRES_URL 或 NBOT_S23_ADMIN_DATABASE_URL）');
  const evidenceRoot = process.env.NBOT_S23_EVIDENCE_DIR ?? path.join(
    process.env.NBOT_EVIDENCE_ROOT ?? path.resolve('tmp'), 'M2-R2', 'S23', `browser-${Date.now()}`,
  );
  const evidenceDir = await realpath(await mkdir(evidenceRoot, { recursive: true }).then(() => evidenceRoot));
  const scenarioDatabases: string[] = [];
  const cleanupFailures: string[] = [];
  let tempRoot = '';
  let chromeDir = '';
  let chrome: ChildProcess | undefined;
  let protocol: BrowserProtocol | undefined;
  let runError: unknown = null;
  let summary: Record<string, unknown> | null = null;
  let cleanupResult: Record<string, unknown> | null = null;
  try {
    tempRoot = await mkdtemp(path.join(os.tmpdir(), 'nbot-s23-browser-'));
    chromeDir = path.join(tempRoot, 'chrome');
    await mkdir(chromeDir, { recursive: true });
    const serverModule = pathToFileURL(path.resolve('apps/server/src/app.ts')).href;
    const { createApp } = await import(serverModule) as {
      createApp: (options: object) => Promise<AppBundle>;
    };
    const chromePath = 'C:/Users/Administrator/AppData/Local/Google/Chrome/Application/chrome.exe';
    chrome = spawn(chromePath, [
      '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${chromeDir}`, '--no-first-run',
      '--no-default-browser-check', '--disable-background-networking', '--disable-component-update', '--disable-sync',
      '--disable-extensions', '--host-resolver-rules=MAP * ~NOTFOUND,EXCLUDE 127.0.0.1', 'about:blank',
    ], { windowsHide: true, stdio: 'ignore' });
    const active = await until(async () => {
      try { return await readFile(path.join(chromeDir, 'DevToolsActivePort'), 'utf8'); } catch { return ''; }
    }, (value) => value.includes('\n'), '隔离浏览器启动');
    const port = Number(active.split('\n')[0]);
    const version = await fetchJsonWithTimeout<{ webSocketDebuggerUrl: string }>(
      `http://127.0.0.1:${port}/json/version`,
      DEBUG_HTTP_TIMEOUT_MS,
    );
    check(
      typeof version?.webSocketDebuggerUrl === 'string' && version.webSocketDebuggerUrl.length > 0,
      '调试端点 /json/version 未返回有效的 webSocketDebuggerUrl',
    );
    protocol = await BrowserProtocol.connect(version.webSocketDebuggerUrl, CDP_CONNECT_TIMEOUT_MS);

    const runScenario = async (label: 'restore-success' | 'restore-rollback', rollback: boolean) => {
      const database = await createScenarioDatabase(adminUrl, label);
      scenarioDatabases.push(database.name);
      const webdav = await startMemoryWebDav();
      const hubOptions = {
        databaseUrl: database.url,
        jwtSecret: randomUUID(),
        workerToken: randomUUID(),
        masterKey: 'nbot-s23-master-key-32bytes-safe!!',
        backupKey: 'nbot-s23-backup-enc-key-32bytes!!',
        logger: false,
        enableBackupScheduler: false,
        workerGraceMs: 60,
        ...(rollback ? { restoreFaults: { failAttentionRebuild: true } } : {}),
      };
      let bundle: AppBundle | undefined;
      let worker: WebSocket | undefined;
      let workerClosed = false;
      let vite: ViteDevServer | undefined;
      let targetId: string | undefined;
      let browserContextId: string | undefined;
      let preSecondClickDialog: unknown = null;
      const projectPath = path.join(tempRoot, `${label}-project`);
      await mkdir(projectPath, { recursive: true });
      try {
        bundle = await createApp(hubOptions);
        const hubUrl = await bundle.app.listen({ host: '127.0.0.1', port: 0 });
        const hubCall = async <T = unknown>(method: string, url: string, body?: object, token?: string) => {
          const response = await fetch(`${hubUrl}${url}`, {
            method,
            headers: {
              ...(body ? { 'content-type': 'application/json' } : {}),
              ...(token ? { authorization: `Bearer ${token}` } : {}),
              'x-nbot-attention-protocol': '1',
            },
            ...(body ? { body: JSON.stringify(body) } : {}),
          });
          const text = await response.text();
          let json: { ok?: boolean; data?: T; error?: { code?: string; message?: string } } = {};
          try { json = JSON.parse(text) as typeof json; } catch { /* keep raw status */ }
          return { status: response.status, json, text };
        };
        const ownerPassword = `Test-Owner-${randomUUID()}`;
        const ownerUsername = `s23_owner_${randomUUID().slice(0, 8)}`;
        const setup = await hubCall<AuthData>('POST', '/api/v1/auth/setup-owner', {
          username: ownerUsername, displayName: 'S23主人', password: ownerPassword,
        });
        check(setup.status === 201 && setup.json.data, `setup-owner 失败: ${setup.status}`);
        const ownerAuth = setup.json.data;
        const ownerToken = ownerAuth.accessToken;
        const ownerId = ownerAuth.user.id;
        const initialClaims = decodeTokenClaims(ownerToken);
        check(initialClaims.sid && initialClaims.ep, '初始登录令牌缺少 sid/ep 声明');

        const workerInstallId = randomUUID();
        const workerReceiptStoreId = randomUUID();
        const connectWorker = async (): Promise<void> => {
          if (workerClosed) return;
          const socket = new WebSocket(`${hubUrl.replace(/^http/, 'ws')}/ws/worker`, {
            headers: { 'x-worker-token': hubOptions.workerToken },
          });
          worker = socket;
          await once(socket, 'open');
          socket.on('message', (raw) => {
            const frame = JSON.parse(raw.toString()) as { reqId?: string; method?: string; params?: Record<string, unknown> };
            if (frame.reqId && frame.method && socket.readyState === WebSocket.OPEN) {
              const data = frame.method === 'projects.sync_dirs'
                ? { authorizedDirs: Array.isArray(frame.params?.authorizedDirs) ? frame.params.authorizedDirs : [], authorizationApplied: true }
                : {};
              socket.send(JSON.stringify({ type: 'rpc.response', reqId: frame.reqId, ok: true, data }));
            }
          });
          socket.on('close', () => {
            if (workerClosed) return;
            setTimeout(() => { void connectWorker().catch(() => undefined); }, 250);
          });
          socket.send(JSON.stringify({
            type: 'worker.hello',
            payload: {
              installId: workerInstallId, nodeKey: 's23-worker', agents: { codex: { ready: true } },
              dispatchProtocol: 1, authorizationSync: 3, receiptStoreId: workerReceiptStoreId,
            },
          }));
        };
        await connectWorker();
        await until(() => bundle!.workerHub.isQueueDispatchReady(), Boolean, 'Worker 注册');

        const project = await hubCall<{ id: string }>('POST', '/api/v1/code/projects',
          { name: 'S23 隔离项目', absPath: projectPath }, ownerToken);
        check(project.status === 201 || project.status === 200, `创建项目失败: ${project.status}`);
        const projectId = project.json.data!.id;
        const session = await hubCall<{ id: string }>('POST', '/api/v1/code/sessions', {
          projectId, agentId: 'codex', permissionMode: 'approval', runtimeKind: 'acp',
        }, ownerToken);
        check(session.status === 201 || session.status === 200, `创建会话失败: ${session.status}`);
        const sessionId = session.json.data!.id;
        const session1Title = 'S23恢复原卡会话';
        const session2Title = 'S23回滚保留会话';
        await bundle.dbContext.query('UPDATE code_sessions SET title=$2 WHERE id=$1', [sessionId, session1Title]);
        const clientMsgId = randomUUID();
        const runId = randomUUID();
        await bundle.dbContext.query(`UPDATE code_sessions SET status='running', dispatch_seq='1', active_dispatch_seq='1',
          active_dispatch_client_msg_id=$2, active_run_id=$3 WHERE id=$1`, [sessionId, clientMsgId, runId]);
        await bundle.dbContext.query(`INSERT INTO code_messages (code_session_id,sender_type,content,client_msg_id,dispatch_seq,
          dispatch_transport_state,dispatch_run_id) VALUES ($1,'owner','S23 恢复验证',$2,'1','invoked',$3)`,
          [sessionId, clientMsgId, runId]);
        const baseFrame = { sessionId, clientMsgId, runId, dispatchSeq: '1' };
        let session2Id: string | undefined;
        let baseFrame2: typeof baseFrame | undefined;
        if (rollback) {
          const session2 = await hubCall<{ id: string }>('POST', '/api/v1/code/sessions', {
            projectId, agentId: 'codex', permissionMode: 'approval', runtimeKind: 'acp',
          }, ownerToken);
          check(session2.status === 201 || session2.status === 200, `创建回滚保留会话失败: ${session2.status}`);
          session2Id = session2.json.data!.id;
          await bundle.dbContext.query('UPDATE code_sessions SET title=$2 WHERE id=$1', [session2Id, session2Title]);
          const clientMsgId2 = randomUUID();
          const runId2 = randomUUID();
          await bundle.dbContext.query(`UPDATE code_sessions SET status='running', dispatch_seq='1', active_dispatch_seq='1',
            active_dispatch_client_msg_id=$2, active_run_id=$3 WHERE id=$1`, [session2Id, clientMsgId2, runId2]);
          await bundle.dbContext.query(`INSERT INTO code_messages (code_session_id,sender_type,content,client_msg_id,dispatch_seq,
            dispatch_transport_state,dispatch_run_id) VALUES ($1,'owner','S23 回滚保留验证',$2,'1','invoked',$3)`,
            [session2Id, clientMsgId2, runId2]);
          baseFrame2 = { sessionId: session2Id, clientMsgId: clientMsgId2, runId: runId2, dispatchSeq: '1' };
        }
        const sendApproval = (workerReqId: string, commandText: string, frame = baseFrame) => worker!.send(JSON.stringify({
          type: 'code.approval.requested', payload: { ...frame, workerReqId, actionType: 'terminal_exec', commandText },
        }));
        const sendQuestion = (reqId: string, title: string, frame = baseFrame) => worker!.send(JSON.stringify({
          type: 'code.question.requested',
          payload: {
            ...frame, reqId, title, questions: [{
              id: 'confirm', title: '是否继续执行？', required: true, multiple: false, allowCustom: false,
              options: [{ id: 'yes', label: '继续' }, { id: 'no', label: '停止' }],
            }],
          },
        }));
        const approval1 = { workerReqId: randomUUID(), commandText: 'echo s23-restore-check' };
        const question1 = { reqId: randomUUID(), title: 'S23 恢复提问' };
        sendApproval(approval1.workerReqId, approval1.commandText);
        sendQuestion(question1.reqId, question1.title);
        let approval2: { id: string; workerReqId: string; commandText: string } | undefined;
        let question2: { id: string; reqId: string; title: string } | undefined;
        if (rollback && baseFrame2) {
          const keepApproval = { workerReqId: randomUUID(), commandText: 'echo s23-rollback-keep' };
          const keepQuestion = { reqId: randomUUID(), title: 'S23 回滚保留提问' };
          sendApproval(keepApproval.workerReqId, keepApproval.commandText, baseFrame2);
          sendQuestion(keepQuestion.reqId, keepQuestion.title, baseFrame2);
          approval2 = { id: '', ...keepApproval };
          question2 = { id: '', ...keepQuestion };
        }
        const expectedPending = rollback ? 4 : 2;
        await until(async () => {
          const res = await hubCall<{ counts: { pendingCount: number }; pending: Array<{ id: string; kind: string; sourceId: string }> }>(
            'GET', '/api/v1/code/attention?limit=100', undefined, ownerToken,
          );
          return res.status === 200 && res.json.data?.counts.pendingCount === expectedPending ? res.json.data : null;
        }, Boolean, '真实待办写入');

        const approvalRows = await bundle.dbContext.query<{ id: string; worker_req_id: string }>(
          `SELECT id::text AS id, worker_req_id FROM code_approvals ORDER BY created_at, id`);
        const questionRows = await bundle.dbContext.query<{ id: string; req_id: string }>(
          `SELECT id::text AS id, req_id FROM code_questions ORDER BY created_at, id`);
        const approval1Id = approvalRows.find((row) => row.worker_req_id === approval1.workerReqId)?.id;
        const question1Id = questionRows.find((row) => row.req_id === question1.reqId)?.id;
        check(approval1Id && question1Id, '未查到真实审批/提问原单');
        if (rollback && approval2 && question2) {
          approval2.id = approvalRows.find((row) => row.worker_req_id === approval2!.workerReqId)?.id ?? '';
          question2.id = questionRows.find((row) => row.req_id === question2!.reqId)?.id ?? '';
          check(approval2.id && question2.id, '未查到回滚保留的原单');
        }
        const targetApprovalId = rollback ? approval2!.id : approval1Id;
        const targetQuestionId = rollback ? question2!.id : question1Id;
        const targetApprovalCommand = rollback ? approval2!.commandText : approval1.commandText;
        const targetQuestionTitle = rollback ? question2!.title : question1.title;
        const targetSessionTitle = rollback ? session2Title : session1Title;
        const targetSessionId = rollback ? session2Id! : sessionId;

        const snapshotDb = async (): Promise<Snapshot> => {
          const epoch = (await bundle!.dbContext.query<{ data_epoch: string; generation: string }>(
            'SELECT data_epoch::text AS data_epoch, generation::text AS generation FROM backup_restore_data_epoch WHERE singleton'))[0];
          const approvals = await bundle!.dbContext.query(
            `SELECT id::text AS id, worker_req_id, status::text AS status, decided_at::text AS decided_at
               FROM code_approvals WHERE id IN ($1::uuid, $2::uuid) ORDER BY id`,
            [approval1Id, rollback ? approval2!.id : approval1Id]);
          const questions = await bundle!.dbContext.query(
            `SELECT id::text AS id, req_id, status::text AS status, closed_reason
               FROM code_questions WHERE id IN ($1::uuid, $2::uuid) ORDER BY id`,
            [question1Id, rollback ? question2!.id : question1Id]);
          const events = await bundle!.dbContext.query(
            `SELECT id::text AS id, kind::text AS kind, source_id::text AS source_id,
                    read_at::text AS read_at, ignored_at::text AS ignored_at,
                    settled_at::text AS settled_at, settled_reason
               FROM code_attention_events
              WHERE source_id IN ($1::uuid, $2::uuid, $3::uuid, $4::uuid)
              ORDER BY kind, id`,
            [approval1Id, question1Id, rollback ? approval2!.id : approval1Id, rollback ? question2!.id : question1Id]);
          const sessions = await bundle!.dbContext.query(
            `SELECT count(*)::int AS total,
                    count(*) FILTER (WHERE revoked_at IS NULL)::int AS active,
                    count(*) FILTER (WHERE revoked_at IS NOT NULL)::int AS revoked
               FROM user_sessions WHERE user_id = $1::uuid`, [ownerId]);
          const visits = await bundle!.dbContext.query(
            `SELECT
               (SELECT COUNT(*)::int FROM code_attention_visits) AS visits,
               (SELECT COUNT(*)::int FROM code_attention_visit_k_chunks) AS chunks,
               (SELECT COUNT(*)::int FROM code_attention_visit_k_items) AS items,
               (SELECT COUNT(*)::int FROM code_attention_visit_history_refs) AS refs,
               (SELECT COUNT(*)::int FROM code_attention_visit_candidates) AS candidates,
               (SELECT COUNT(*)::int FROM code_attention_visit_batches) AS batches`);
          return {
            dataEpoch: epoch?.data_epoch ?? null, generation: epoch?.generation ?? null,
            approvals, questions, events, sessions: sessions[0] ?? null, visits: visits[0] ?? null,
          };
        };
        const initialSnapshot = await snapshotDb();

        // 配置真实 WebDAV 备份并运行真实备份（此时同 UUID 审批/提问均为待办）。
        const configRes = await hubCall('PUT', '/api/v1/settings/backup', {
          targetType: 'webdav', endpoint: webdav.endpoint, bucket: '', region: 'auto', prefix: `s23-${label}`,
          accessKey: '', secretKey: '', username: 'u', password: 'p', cronExpr: '0 3 * * *', retentionDays: 7, enabled: false,
        }, ownerToken);
        check(configRes.status === 200, `保存备份配置失败: ${configRes.status} ${configRes.text.slice(0, 200)}`);
        const backupRes = await hubCall<{ run: { status: string; objectKey?: string } }>('POST', '/api/v1/backups/run', undefined, ownerToken);
        check(backupRes.status === 200 && backupRes.json.data?.run.status === 'success' && backupRes.json.data.run.objectKey,
          `真实备份失败: ${backupRes.status} ${backupRes.text.slice(0, 200)}`);
        const objectKey = backupRes.json.data.run.objectKey!;
        const backupSnapshot = await snapshotDb();

        // 真实浏览器页面：通过 IndexedDB 预置初始会话，后续恢复后必须通过真实登录表单在同一页面重新登录。
        const marker = randomUUID();
        const injection = `(() => {
          ${AUTH_IDB_HELPERS}
          window.__s23 = {
            marker: ${JSON.stringify(marker)}, loadedAt: performance.timeOrigin,
            requests: [], wsFrames: [], wsCloses: [], wsConnections: [], heldRequests: [],
            injectedFrames: [], restoreResponses: [], phaseMarks: {}, sockets: [], holds: [], holdSeq: 0, queue401Mode: null,
          };
          const now = () => performance.timeOrigin + performance.now();
          const tokenTag = (value) => {
            if (!value) return null;
            const token = String(value).replace(/^Bearer\\s+/i, '');
            let hash = 2166136261;
            for (let i = 0; i < token.length; i += 1) {
              hash ^= token.charCodeAt(i);
              hash = Math.imul(hash, 16777619);
            }
            return (hash >>> 0).toString(16);
          };
          const headerAuth = (headers) => {
            try {
              if (!headers) return null;
              if (typeof Headers !== 'undefined' && headers instanceof Headers) return headers.get('Authorization');
              if (Array.isArray(headers)) {
                const found = headers.find((item) => Array.isArray(item) && String(item[0]).toLowerCase() === 'authorization');
                return found ? String(found[1]) : null;
              }
              for (const key of Object.keys(headers)) {
                if (key.toLowerCase() === 'authorization') return String(headers[key]);
              }
            } catch {}
            return null;
          };
          const serviceOf = (raw) => {
            try {
              if (String(raw).startsWith('http://127.0.0.1:1')) return 'unreachable';
              const pathname = new URL(String(raw), location.href).pathname;
              if (pathname.startsWith('/svc-a/')) return 'A';
              if (pathname.startsWith('/svc-b/')) return 'B';
              return 'hub';
            } catch { return 'unknown'; }
          };
          const recordRestoreResponse = (pathname, response) => {
            if (pathname !== '/api/v1/backups/restore' && pathname !== '/api/v1/backups/restore/status') return;
            try {
              response.clone().json().then((json) => {
                const error = json && json.ok === false && json.error ? json.error : null;
                window.__s23.restoreResponses.push({
                  at: now(), path: pathname, status: response.status, ok: Boolean(json && json.ok),
                  code: error ? error.code : null, userMessage: error ? error.userMessage : null,
                  state: json && json.data && json.data.request ? json.data.request.state : null,
                  detail: json && json.data && json.data.request && json.data.request.run ? json.data.request.run.errorDetail : null,
                });
              }).catch(() => undefined);
            } catch {}
          };
          const takeArmedHold = (method, parsed) => {
            for (const hold of window.__s23.holds) {
              if (hold.state !== 'armed' || hold.method !== method) continue;
              if (hold.pathIncludes && !parsed.pathname.includes(hold.pathIncludes)) continue;
              if (hold.queryIncludes && !parsed.search.includes(hold.queryIncludes)) continue;
              hold.state = 'taken';
              return hold;
            }
            return null;
          };
          window.__s23HoldNext = (match) => {
            const id = ++window.__s23.holdSeq;
            window.__s23.holds.push({
              id, method: String(match.method || 'GET').toUpperCase(), pathIncludes: match.path || '',
              queryIncludes: match.query || '', mode: match.before ? 'before' : 'after', state: 'armed',
            });
            return id;
          };
          window.__s23ReleaseHold = async (id) => {
            const hold = window.__s23.holds.find((item) => item.id === id);
            if (!hold || typeof hold.release !== 'function') return null;
            await hold.release();
            return { id, mode: hold.mode, releasedAt: now() };
          };
          const originalFetch = window.fetch.bind(window);
          window.fetch = async (...args) => {
            const raw = String(args[0]);
            const method = String(args[1]?.method || 'GET').toUpperCase();
            const parsed = new URL(raw, location.href);
            const authTag = tokenTag(headerAuth(args[1]?.headers));
            let bodyText = null;
            if (typeof args[1]?.body === 'string') {
              try {
                const parsedBody = JSON.parse(args[1].body);
                if (parsedBody && typeof parsedBody === 'object') {
                  for (const key of ['password', 'accessToken', 'refreshToken']) {
                    if (key in parsedBody) parsedBody[key] = '[REDACTED]';
                  }
                  bodyText = JSON.stringify(parsedBody);
                } else { bodyText = String(args[1].body); }
              } catch {
                bodyText = String(args[1].body).replace(/("(?:password|accessToken|refreshToken)"\\s*:\\s*")[^"]*(")/g, '$1[REDACTED]$2');
              }
            }
            const entry = { method, path: parsed.pathname, search: parsed.search, url: parsed.href,
              queryEntries: Array.from(parsed.searchParams.entries()), bodyText, authTag,
              status: null, at: now(), service: serviceOf(raw) };
            window.__s23.requests.push(entry);
            if (window.__s23.queue401Mode && method === 'GET' && parsed.pathname.includes('/send-queue') &&
                parsed.searchParams.getAll('clientMsgId').length === 50) {
              const mode = window.__s23.queue401Mode;
              window.__s23.queue401Mode = null;
              const code = mode === 'revoked-once' ? 'AUTH_REVOKED' : 'UNAUTHORIZED';
              entry.status = 401;
              entry.errorCode = code;
              return new Response(JSON.stringify({ ok: false, error: {
                code, message: code, userMessage: code === 'AUTH_REVOKED' ? '账号已被停用或移除，已下线' : '登录状态已过期，请重新登录',
              } }), { status: 401, headers: { 'content-type': 'application/json' } });
            }
            const hold = takeArmedHold(method, parsed);
            if (hold && hold.mode === 'before') {
              const rec = { id: hold.id, mode: 'before', method, path: parsed.pathname, search: parsed.search,
                service: entry.service, authTag, heldAt: now(), sentAt: null, releasedAt: null, status: null };
              window.__s23.heldRequests.push(rec);
              entry.held = true; entry.holdId = hold.id;
              hold.rec = rec; hold.entry = entry;
              return await new Promise((resolve, reject) => {
                hold.release = async () => {
                  rec.sentAt = now();
                  try {
                    const response = await originalFetch(...args);
                    rec.status = response.status; entry.status = response.status; rec.releasedAt = now();
                    recordRestoreResponse(parsed.pathname, response);
                    try {
                      response.clone().json().then((json) => {
                        if (json && json.ok === false && json.error) {
                          entry.errorCode = json.error.code || null;
                          rec.errorCode = json.error.code || null;
                        }
                      }).catch(() => undefined);
                    } catch {}
                    resolve(response);
                  } catch (error) {
                    entry.error = true; rec.error = true; rec.releasedAt = now();
                    reject(error);
                  }
                };
                hold.reject = reject;
              });
            }
            try {
              const response = await originalFetch(...args);
              entry.status = response.status;
              recordRestoreResponse(parsed.pathname, response);
              if (parsed.pathname.startsWith('/api/v1/code/attention/visits')) {
                try {
                  response.clone().json().then((json) => {
                    if (json && json.ok === false && json.error) entry.errorCode = json.error.code || null;
                  }).catch(() => undefined);
                } catch {}
              }
              if (hold && hold.mode === 'after') {
                const rec = { id: hold.id, mode: 'after', method, path: parsed.pathname, search: parsed.search,
                  service: entry.service, authTag, heldAt: now(), receivedAt: now(), releasedAt: null,
                  status: response.status, errorCode: null };
                window.__s23.heldRequests.push(rec);
                entry.held = true; entry.holdId = hold.id;
                hold.rec = rec; hold.entry = entry;
                try {
                  response.clone().json().then((json) => {
                    if (json && json.ok === false && json.error) rec.errorCode = json.error.code || null;
                  }).catch(() => undefined);
                } catch {}
                return await new Promise((resolve) => {
                  hold.release = () => { rec.releasedAt = now(); resolve(response); };
                });
              }
              return response;
            } catch (error) {
              entry.error = true;
              throw error;
            }
          };
          const OriginalWebSocket = window.WebSocket;
          window.WebSocket = class extends OriginalWebSocket {
            constructor(url, protocols) {
              super(url, protocols);
              const service = serviceOf(url);
              if (String(url).includes('/ws/client')) {
                const index = window.__s23.sockets.length;
                this.__s23Index = index;
                this.__s23Service = service;
                window.__s23.sockets.push(this);
                window.__s23.wsConnections.push({ at: now(), service, path: new URL(String(url), location.href).pathname });
                this.addEventListener('message', (event) => {
                  try {
                    const frame = JSON.parse(String(event.data));
                    const payload = frame && frame.payload && typeof frame.payload === 'object' ? frame.payload : {};
                    window.__s23.wsFrames.push({
                      type: String(frame.type || ''), at: now(), service, socketIndex: index,
                      sid: typeof payload.sid === 'string' ? payload.sid : undefined,
                      dataEpoch: typeof payload.dataEpoch === 'string' ? payload.dataEpoch : undefined,
                      permissionGeneration: typeof payload.permissionGeneration === 'string' ? payload.permissionGeneration : undefined,
                      revision: typeof payload.revision === 'string' ? payload.revision : undefined,
                      refetchAll: typeof payload.refetchAll === 'boolean' ? payload.refetchAll : undefined,
                      affectedCount: Array.isArray(payload.affectedIds) ? payload.affectedIds.length : undefined,
                    });
                  } catch {}
                });
                this.addEventListener('close', (event) => {
                  window.__s23.wsCloses.push({ code: event.code, reason: event.reason, at: now(),
                    service, socketIndex: index });
                });
              }
            }
          };
          window.__s23InjectFrame = (socketIndex, frame, source) => {
            const socket = window.__s23.sockets[socketIndex];
            if (!socket || typeof socket.onmessage !== 'function') return false;
            socket.onmessage(new MessageEvent('message', { data: JSON.stringify(frame) }));
            window.__s23.injectedFrames.push({ at: now(), type: String(frame.type || ''),
              socketIndex, source: source || 'active-socket', service: socket.__s23Service });
            return true;
          };
          window.__s23CaptureOldHandler = (socketIndex) => {
            const socket = window.__s23.sockets[socketIndex];
            window.__s23._oldHandlers = window.__s23._oldHandlers || {};
            window.__s23._oldHandlers[socketIndex] = socket && socket.onmessage ? socket.onmessage : null;
            return typeof window.__s23._oldHandlers[socketIndex] === 'function';
          };
          window.__s23InvokeOldHandler = (socketIndex, frame) => {
            const handler = window.__s23._oldHandlers && window.__s23._oldHandlers[socketIndex];
            if (typeof handler !== 'function') return false;
            handler(new MessageEvent('message', { data: JSON.stringify(frame) }));
            const socket = window.__s23.sockets[socketIndex];
            window.__s23.injectedFrames.push({ at: now(), type: String(frame.type || ''),
              socketIndex, source: 'retained-onmessage', service: socket ? socket.__s23Service : undefined });
            return true;
          };
          window.__s23SetInput = (placeholder, value) => {
            const input = document.querySelector('input[placeholder="' + placeholder + '"]');
            if (!input) return false;
            const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
            setter.call(input, value);
            input.dispatchEvent(new Event('input', { bubbles: true }));
            return true;
          };
          window.__s23SetByLabel = (label, value) => {
            const input = document.querySelector('[aria-label="' + label + '"]');
            if (!input) return false;
            const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
            setter.call(input, value);
            input.dispatchEvent(new Event('input', { bubbles: true }));
            return true;
          };
          window.__s23ClickText = (selector, pattern) => {
            const regex = new RegExp(pattern);
            const target = [...document.querySelectorAll(selector)].find((node) => regex.test(node.textContent || ''));
            if (!target) return false;
            target.click();
            return true;
          };
          window.__s23ClickInboxRow = (pattern) => {
            const regex = new RegExp(pattern);
            const dialog = document.querySelector('dialog[aria-label="需要你"]');
            if (!dialog) return false;
            const row = [...dialog.querySelectorAll('li')].find((item) => regex.test(item.textContent || ''));
            if (!row) return false;
            const button = row.querySelector('button');
            if (!button) return false;
            button.click();
            return true;
          };
          window.__s23Phase = (name) => {
            window.__s23.phaseMarks = window.__s23.phaseMarks || {};
            window.__s23.phaseMarks[name] = window.__s23.requests.length;
          };
        })();`;
        const context = await protocol!.send<{ browserContextId: string }>('Target.createBrowserContext');
        browserContextId = context.browserContextId;
        const target = await protocol!.send<{ targetId: string }>('Target.createTarget', {
          url: 'about:blank', browserContextId,
        });
        targetId = target.targetId;
        const attached = await protocol!.send<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true });
        const browser = attached.sessionId;
        await protocol!.send('Emulation.setDeviceMetricsOverride', {
          width: 1280, height: 900, deviceScaleFactor: 1, mobile: false,
        }, browser);
        await protocol!.send('Runtime.enable', {}, browser);
        await protocol!.send('Page.enable', {}, browser);
        await protocol!.send('Page.addScriptToEvaluateOnNewDocument', { source: injection }, browser);

        vite = await createViteServer({
          root: path.resolve('apps/web'), configFile: path.resolve('apps/web/vite.config.ts'), logLevel: 'silent',
          server: {
            host: '127.0.0.1', port: 0, proxy: {
              '/api': { target: hubUrl, changeOrigin: true },
              '/ws': { target: hubUrl.replace(/^http/, 'ws'), ws: true },
            },
          },
        });
        await vite.listen();
        const address = vite.httpServer?.address();
        check(address && typeof address !== 'string', '隔离 Web 未监听');
        const webUrl = `http://127.0.0.1:${address.port}`;
        await protocol!.send('Page.navigate', { url: `${webUrl}/` }, browser);
        await until(async () => {
          const probe = await protocol!.send<{ result: { value?: boolean } }>('Runtime.evaluate', {
            expression: `typeof window.__s23SeedSession === 'function'`,
            returnByValue: true, awaitPromise: true,
          }, browser);
          return Boolean(probe.result?.value);
        }, Boolean, '同源预置页加载 IndexedDB 助手');
        const seedResult = await protocol!.send<{ result: { value?: unknown }; exceptionDetails?: unknown }>(
          'Runtime.evaluate', {
            expression: `window.__s23SeedSession('', ${JSON.stringify(ownerAuth)}, 0)`,
            returnByValue: true, awaitPromise: true,
          }, browser,
        );
        check(!seedResult.exceptionDetails, `预置 IndexedDB 会话失败: ${JSON.stringify(seedResult.exceptionDetails)}`);
        await protocol!.send('Page.navigate', { url: `${webUrl}/chat` }, browser);

        const evaluate = async <T>(expression: string): Promise<T> => {
          const result = await protocol!.send<{ result: { value?: T }; exceptionDetails?: unknown }>('Runtime.evaluate',
            { expression, returnByValue: true, awaitPromise: true }, browser);
          check(!result.exceptionDetails, `浏览器脚本执行失败: ${expression.slice(0, 120)}`);
          return result.result.value as T;
        };
        const browserState = () => evaluate<BrowserState>('window.__s23');
        const bodyText = () => evaluate<string>('document.body?.textContent || ""');
        const clickBell = () => until(async () => evaluate<boolean>(
          `(() => { const b = document.querySelector('button[aria-label^="打开「需要你」"]'); if (!b) return false; b.click(); return true; })()`),
        Boolean, '点击收件箱铃铛');
        const clickInboxRow = (pattern: string) => until(
          () => evaluate<boolean>(`window.__s23ClickInboxRow(${JSON.stringify(pattern)})`), Boolean, `点击收件箱行 ${pattern}`);
        const waitInboxOpen = () => until(() => evaluate<boolean>(
          `Boolean(document.querySelector('dialog[aria-label="需要你"]'))`), Boolean, '收件箱打开');
        const waitInboxFresh = () => until(() => evaluate<boolean>(
          `(() => { const d = document.querySelector('dialog[aria-label="需要你"]'); if (!d) return false;` +
          ` const b = [...d.querySelectorAll('button')].find((x) => (x.textContent || '').trim() === '刷新');` +
          ` return Boolean(b && !b.disabled); })()`), Boolean, '收件箱刷新完成');
        const waitInboxRowRead = (pattern: string) => until(() => evaluate<boolean>(
          `(() => { const d = document.querySelector('dialog[aria-label="需要你"]'); if (!d) return false;` +
          ` const r = new RegExp(${JSON.stringify(pattern)});` +
          ` return [...d.querySelectorAll('li')].some((li) => r.test(li.textContent || '') && (li.textContent || '').includes('已读 · 仍待处理')); })()`),
        Boolean, `收件箱行显示已读 ${pattern}`);
        const waitText = (text: string, label = text) => until(() => bodyText(), (value) => value.includes(text), label);
        const waitLoginForm = () => until(() => evaluate<boolean>(
          `Boolean(document.querySelector('input[placeholder="例如：owner"]') && document.querySelector('input[placeholder="输入密码"]'))`),
        Boolean, '同页登录表单', 30_000);
        const screenshot = async (name: string) => {
          const image = await protocol!.send<{ data: string }>('Page.captureScreenshot', { format: 'png' }, browser);
          await writeFile(path.join(evidenceDir, `${label}-${name}.png`), Buffer.from(image.data, 'base64'));
        };
        const approvalStatus = async (id: string) => (await bundle!.dbContext.query<{ status: string }>(
          'SELECT status::text AS status FROM code_approvals WHERE id = $1::uuid', [id]))[0]?.status;
        const questionStatus = async (id: string) => (await bundle!.dbContext.query<{ status: string }>(
          'SELECT status::text AS status FROM code_questions WHERE id = $1::uuid', [id]))[0]?.status;
        const rowPattern = (kindLabel: string, sessionTitle: string) =>
          `(?=[\\s\\S]*${kindLabel})(?=[\\s\\S]*${sessionTitle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`;
        const clickSession = (title: string) => until(() => evaluate<boolean>(
          `(() => { const buttons = [...document.querySelectorAll('[data-nav-action="select-session"]')];` +
          ` const target = buttons.find((button) => (button.textContent || '').includes(${JSON.stringify(title)}));` +
          ' if (!target) return false; target.click(); return true; })()'), Boolean, `点击会话 ${title}`);
        const chooseContinueOption = async () => {
          for (let attempt = 0; attempt < 5; attempt += 1) {
            const target = await evaluate<{ x: number; y: number; hit: boolean } | null>(
              `(() => { const card = document.querySelector('section[aria-label="助手提问"]'); if (!card) return null;` +
              ` const label = [...card.querySelectorAll('label')].find((item) => (item.textContent || '').includes('继续'));` +
              ' if (!label) return null; label.scrollIntoView({ block: \'center\' });' +
              ' const box = label.getBoundingClientRect(); const x = box.left + box.width / 2; const y = box.top + box.height / 2;' +
              ' const hit = document.elementFromPoint(x, y);' +
              ' return { x, y, hit: Boolean(hit && label.contains(hit)) }; })()');
            if (!target) { await delay(80); continue; }
            if (target.hit) {
              await protocol!.send('Input.dispatchMouseEvent', {
                type: 'mousePressed', x: target.x, y: target.y, button: 'left', clickCount: 1,
              }, browser);
              await protocol!.send('Input.dispatchMouseEvent', {
                type: 'mouseReleased', x: target.x, y: target.y, button: 'left', clickCount: 1,
              }, browser);
            } else {
              await evaluate<boolean>(
                `(() => { const card = document.querySelector('section[aria-label="助手提问"]');` +
                ` const label = card && [...card.querySelectorAll('label')].find((item) => (item.textContent || '').includes('继续'));` +
                ' if (!label) return false; label.click(); return true; })()');
            }
            await delay(120);
            const checked = await evaluate<boolean>(
              `(() => { const card = document.querySelector('section[aria-label="助手提问"]'); if (!card) return false;` +
              ` const label = [...card.querySelectorAll('label')].find((item) => (item.textContent || '').includes('继续'));` +
              ' return Boolean(label?.querySelector(\'input\')?.checked); })()');
            if (checked) return;
          }
          const debugState = await browserState();
          await writeFile(path.join(evidenceDir, `${label}-debug-option.json`), JSON.stringify({
            questionCard: await evaluate<string | null>(`document.querySelector('section[aria-label="助手提问"]')?.outerHTML ?? null`),
            alerts: await evaluate<string[]>(`[...document.querySelectorAll('[role="alert"], [role="status"]')].map((n) => n.textContent)`),
            lastRequests: debugState.requests.slice(-15),
            body: (await bodyText()).slice(-1200),
          }, null, 2), 'utf8');
          throw new Error('继续选项点击后未选中');
        };

        await until(() => evaluate<boolean>(`Boolean(document.querySelector('button[aria-label^="打开「需要你」"]'))`),
          Boolean, '页面主界面就绪');
        await until(async () => (await browserState()).wsFrames.some((frame) => frame.type === 'ws.connected' &&
          frame.dataEpoch === initialClaims.ep), Boolean, '初始 WS 鉴权握手');

        // 1) 在真实页面里把同 UUID 审批与提问真实结清。
        await clickBell();
        await waitInboxOpen();
        await waitInboxFresh();
        await clickInboxRow(rowPattern('待审批', session1Title));
        await waitText(approval1.commandText, '审批原卡');
        // S22：主人有效点击收件箱行进入活动审批原卡触发合法访问链；收尾后核对未结清审批/提问原卡再显式批准。
        await waitVisitChainSettled(browserState, '收件箱行进入审批原卡访问链收尾');
        check(await approvalStatus(approval1Id) === 'pending' && await questionStatus(question1Id) === 'pending',
          '合法访问标读不得结清审批/提问原卡');
        await until(() => evaluate<boolean>(`window.__s23ClickText('button', '批准执行|本次同意')`), Boolean, '点击批准');
        await until(() => approvalStatus(approval1Id), (value) => value === 'approved', '审批真实落库');
        await until(() => evaluate<boolean>(`Boolean(document.querySelector('article[aria-label="历史审批（只读）"]'))`),
          Boolean, '只读历史审批卡');
        await clickBell();
        await waitInboxOpen();
        await waitInboxRowRead(rowPattern('待回答', session1Title));
        preSecondClickDialog = await evaluate<unknown>(
          `({ rows: [...document.querySelectorAll('dialog[aria-label="需要你"] li')].map((li) => (li.textContent || '').replace(/\\s+/g, ' ').slice(0, 160)),` +
          ` requests: window.__s23.requests.length, loading: (() => { const d = document.querySelector('dialog[aria-label="需要你"]');` +
          ` const b = d && [...d.querySelectorAll('button')].find((x) => (x.textContent || '').trim() === '刷新'); return b ? b.disabled : null; })() })`);
        await clickInboxRow(rowPattern('待回答', session1Title));
        await waitText(question1.title, '提问原卡');
        await waitVisitChainSettled(browserState, '收件箱行进入提问原卡访问链收尾');
        await chooseContinueOption();
        await until(() => evaluate<boolean>(`window.__s23ClickText('button', '提交回答')`), Boolean, '点击提交回答');
        await until(() => questionStatus(question1Id), (value) => value === 'answered', '提问真实落库');
        await until(() => evaluate<boolean>(`Boolean(document.querySelector('[aria-label="历史提问（只读）"]'))`),
          Boolean, '只读历史提问卡');
        const afterSettleSnapshot = await snapshotDb();
        const settledApproval1Status = await approvalStatus(approval1Id);
        const settledQuestion1Status = await questionStatus(question1Id);

        // 2) 只读历史原卡重开与观察窗：零旧 PATCH /events、零自动访问或批次写。
        await evaluate(`window.__s23Phase('readonly-history-open'); history.pushState({}, '', '/chat'); dispatchEvent(new PopStateEvent('popstate'));`);
        await delay(200);
        await evaluate(`history.pushState({}, '', '/code'); dispatchEvent(new PopStateEvent('popstate'));`);
        await until(() => evaluate<boolean>(`Boolean(document.querySelector('[data-nav-action="select-session"]'))`),
          Boolean, '普通会话入口');
        await clickSession(session1Title);
        await until(() => evaluate<boolean>(`Boolean(document.querySelector('[aria-label="历史提问（只读）"]'))`),
          Boolean, '只读历史原卡重开');
        await delay(500);
        // S22：普通路由/点击会话进入后先等合法访问链收尾，再以此刻为基线核对「只开铃铛/刷新」零新增 /visits*。
        await waitVisitChainSettled(browserState, '只读原卡阶段访问链收尾');
        const readonlyBellBaseline = (await browserState()).requests.length;
        // 切换前挂起一个旧服务真实 HTTP 回执（服务端 200 已返回，页面尚未来得及消费），供恢复换代后迟到对照。
        const oldReceiptHoldId = await evaluate<number>(
          `window.__s23HoldNext({ method: 'GET', path: '/api/v1/code/attention/counts', mode: 'after' })`);
        await clickBell();
        await waitInboxOpen();
        await until(() => evaluate<boolean>(`window.__s23ClickText('button', '刷新')`), Boolean, '点击收件箱刷新');
        await until(async () => (await browserState()).heldRequests.some((item) =>
          item.id === oldReceiptHoldId && item.status === 200), Boolean, '旧服务 HTTP 回执已真实返回并挂起');
        const oldSocketIndex = await evaluate<number>('window.__s23.sockets.length - 1');
        const oldHandlerCaptured = await evaluate<boolean>(`window.__s23CaptureOldHandler(${oldSocketIndex})`);
        check(oldHandlerCaptured, '未捕获到恢复前旧 WS 回调');
        await evaluate(`window.__s23Phase('before-restore')`);
        await screenshot('readonly-history');

        // 3) 产品恢复路由：成功或开始切换后回滚。
        const restoreRequestId = randomUUID();
        const restoreResponse = await hubCall('POST', '/api/v1/backups/restore', {
          objectKey, confirmed: true, requestId: restoreRequestId,
        }, ownerToken);
        if (rollback) {
          check(restoreResponse.status >= 400, `回滚场景应返回失败状态，实际 ${restoreResponse.status}`);
        } else {
          check(restoreResponse.status === 200, `产品恢复成功路由失败: ${restoreResponse.status} ${restoreResponse.text.slice(0, 200)}`);
        }
        await waitLoginForm();
        await evaluate(`window.__s23Phase('restore-reconnected-login-form')`);
        // 放行旧服务 HTTP 回执：真实 200 到达页面，但不得让旧内容回流或改动新身份。
        const oldReceiptRelease = await evaluate<{ id: number; mode: string; releasedAt: number } | null>(
          `window.__s23ReleaseHold(${oldReceiptHoldId})`);
        check(oldReceiptRelease?.mode === 'after', '旧服务迟到回执未按预期放行');
        await delay(200);
        const loginFormStillShown = await evaluate<boolean>(
          `Boolean(document.querySelector('input[placeholder="例如：owner"]') && document.querySelector('input[placeholder="输入密码"]'))`);
        check(loginFormStillShown, '旧服务迟到回执影响了换代登录页');
        const oldReceiptTextAbsent = !(await bodyText()).includes(approval1.commandText);
        check(oldReceiptTextAbsent, '旧服务迟到回执内容回流到登录页');
        await delay(300);
        await until(() => bundle!.workerHub.isQueueDispatchReady(), Boolean, '恢复后 Worker 重新注册');
        const afterRestoreSnapshot = await snapshotDb();
        const restoreEpoch = afterRestoreSnapshot.dataEpoch as string;
        check(typeof restoreEpoch === 'string' && restoreEpoch !== initialClaims.ep, '恢复后数据代未推进');
        await screenshot('after-restore-login');

        // 4) 同一页面不刷新，通过真实登录表单重新登录取得新 sid/数据代。
        await evaluate(`window.__s23SetInput('例如：owner', ${JSON.stringify(ownerUsername)})`);
        await evaluate(`window.__s23SetInput('输入密码', ${JSON.stringify(ownerPassword)})`);
        await evaluate(`document.querySelector('button[type="submit"]').click()`);
        await until(() => evaluate<boolean>(`Boolean(document.querySelector('button[aria-label^="打开「需要你」"]'))`),
          Boolean, '同页重新登录主界面', 30_000);
        await until(async () => (await browserState()).wsFrames.some((frame) => frame.type === 'ws.connected' &&
          frame.dataEpoch === restoreEpoch), Boolean, '换代后 WS 鉴权握手');
        const newClaims = await evaluate<{ sid: string | null; ep: string | null } | null>('window.__s23TokenClaims()');
        check(newClaims?.sid && newClaims.ep === restoreEpoch, '新登录未取得当前数据代声明');
        check(newClaims.sid !== initialClaims.sid, '恢复后重新登录应产生新 sid');
        const noReload = await evaluate<{ marker: string; loadedAt: number }>(
          '({ marker: window.__s23.marker, loadedAt: window.__s23.loadedAt })');
        check(noReload.marker === marker, '页面发生整页刷新，未保持同页恢复');
        await evaluate(`window.__s23Phase('after-login')`);

        // 5) 普通入口打开恢复/回滚后的待办原卡并真实决定。
        await evaluate(`history.pushState({}, '', '/code'); dispatchEvent(new PopStateEvent('popstate'));`);
        await until(() => evaluate<boolean>(`Boolean(document.querySelector('[data-nav-action="select-session"]'))`),
          Boolean, '普通会话入口出现');
        let rollbackPair1Readonly = null as null | Record<string, unknown>;
        if (rollback) {
          // 真实回滚保留恢复前已提交终态：第一对同 UUID 历史原卡只读且状态未改，无操作入口。
          await clickSession(session1Title);
          await until(() => evaluate<boolean>(
            `Boolean(document.querySelector('article[aria-label="历史审批（只读）"]') && document.querySelector('[aria-label="历史提问（只读）"]'))`),
          Boolean, '回滚后第一对历史只读原卡');
          const pair1Dom = await evaluate<Record<string, unknown>>(`({
            hasApproveButton: [...document.querySelectorAll('button')].some((b) => /批准执行|本次同意|提交回答/.test(b.textContent || '')),
            hasQuestionRegion: Boolean(document.querySelector('section[aria-label="助手提问"]')),
            hasApprovalCommand: (document.body.textContent || '').includes(${JSON.stringify(approval1.commandText)}),
            hasQuestionTitle: (document.body.textContent || '').includes(${JSON.stringify(question1.title)}),
          })`);
          check(pair1Dom.hasApproveButton === false && pair1Dom.hasQuestionRegion === false,
            '回滚后已结清历史原卡仍出现操作入口');
          check(pair1Dom.hasApprovalCommand === true && pair1Dom.hasQuestionTitle === true,
            '回滚后已结清历史原卡未保持只读历史显示');
          check(await approvalStatus(approval1Id) === settledApproval1Status &&
            await questionStatus(question1Id) === settledQuestion1Status,
            '回滚改动了恢复前已提交终态');
          rollbackPair1Readonly = { ...pair1Dom, approvalStatus: await approvalStatus(approval1Id),
            questionStatus: await questionStatus(question1Id) };
          await screenshot('rollback-settled-history');
          await evaluate(`history.pushState({}, '', '/code'); dispatchEvent(new PopStateEvent('popstate'));`);
          await until(() => evaluate<boolean>(`Boolean(document.querySelector('[data-nav-action="select-session"]'))`),
            Boolean, '普通会话入口重新出现');
        }
        await clickSession(targetSessionTitle);
        await waitText(targetApprovalCommand, '普通入口原卡命令');
        // S22：恢复/回滚后重新登录再普通入口进入，触发合法访问链；收尾后核对恢复出的原卡未被访问结清。
        await waitVisitChainSettled(browserState, '恢复后普通入口访问链收尾');
        check(await approvalStatus(targetApprovalId) === 'pending' && await questionStatus(targetQuestionId) === 'pending',
          '恢复后访问链标读不得结清审批/提问原卡');
        await until(() => evaluate<boolean>(`window.__s23ClickText('button', '批准执行|本次同意')`), Boolean, '普通入口批准');
        await until(() => approvalStatus(targetApprovalId), (value) => value === 'approved', '普通入口审批落库');
        await screenshot('ordinary-approval-decided');

        // 6) 精确原卡入口（收件箱直达 sourceId）打开恢复/回滚后的提问并真实回答。
        await clickBell();
        await waitInboxOpen();
        await waitInboxFresh();
        await clickInboxRow(rowPattern('待回答', targetSessionTitle));
        await waitText(targetQuestionTitle, '精确入口提问原卡');
        await waitVisitChainSettled(browserState, '恢复后精确原卡入口访问链收尾');
        await chooseContinueOption();
        await until(() => evaluate<boolean>(`window.__s23ClickText('button', '提交回答')`), Boolean, '精确入口提交回答');
        await until(() => questionStatus(targetQuestionId), (value) => value === 'answered', '精确入口提问落库');
        await screenshot('exact-question-answered');
        await evaluate(`window.__s23Phase('after-exact-answer')`);

        // 7) 普通同代 WS 重连：旧结清结果不复活，且重连期间零旧写/自动访问。
        await waitVisitChainSettled(browserState, '同代重连观察窗前访问链收尾');
        const beforeReconnect = await browserState();
        const connectedBefore = beforeReconnect.wsFrames.filter((frame) => frame.type === 'ws.connected').length;
        await evaluate(`window.__s23Phase('same-generation-reconnect'); window.__s23.sockets[window.__s23.sockets.length - 1].close(4000, 's23-same-generation-reconnect')`);
        await until(async () => {
          const state = await browserState();
          return state.wsFrames.filter((frame) => frame.type === 'ws.connected').length > connectedBefore &&
            state.wsFrames.filter((frame) => frame.type === 'ws.connected').at(-1)?.dataEpoch === restoreEpoch;
        }, Boolean, '同代重连 ws.connected', 20_000);
        await delay(300);
        const afterReconnect = await browserState();
        // 同代重连后注入旧帧：当前连接上的缺代际旧原卡帧与旧连接保留回调里的旧代帧均不得复活已结清事项。
        await evaluate(`window.__s23Phase('stale-frames')`);
        const activeSocketIndex = await evaluate<number>('window.__s23.sockets.length - 1');
        const staleApprovalDto = {
          id: targetApprovalId, cardClass: 'active', codeSessionId: targetSessionId, sessionTitle: targetSessionTitle,
          projectName: 'S23 隔离项目', agentId: 'codex', workerReqId: randomUUID(), actionType: 'terminal_exec',
          targetPath: 'src/s23-stale.ts', commandText: 'S23迟到旧帧审批', status: 'pending', scope: 'inside',
          createdAt: new Date().toISOString(),
        };
        const staleQuestionDto = {
          id: targetQuestionId, cardClass: 'active', codeSessionId: targetSessionId, reqId: randomUUID(),
          title: 'S23迟到旧帧提问', questions: [{ id: 'confirm', title: '是否继续？', required: true, multiple: false,
            allowCustom: false, options: [{ id: 'yes', label: '继续' }] }], responseMode: 'blocking', status: 'pending',
          createdAt: new Date().toISOString(), closedReason: null, answers: null,
        };
        const staleApprovalFrame = { type: 'code.approval.requested', timestamp: new Date().toISOString(),
          payload: { approval: staleApprovalDto } };
        const staleQuestionFrame = { type: 'code.question.requested', timestamp: new Date().toISOString(),
          payload: staleQuestionDto };
        const oldApprovalFrame = { type: 'code.approval.requested', timestamp: new Date().toISOString(),
          payload: { approval: { ...staleApprovalDto, id: approval1Id, codeSessionId: sessionId,
            commandText: 'S23旧连接迟到审批' } } };
        const oldQuestionFrame = { type: 'code.question.requested', timestamp: new Date().toISOString(),
          payload: { ...staleQuestionDto, id: question1Id, codeSessionId: sessionId, title: 'S23旧连接迟到提问' } };
        const injectedActive = await evaluate<{ approval: boolean; question: boolean }>(`({
          approval: window.__s23InjectFrame(${activeSocketIndex}, ${JSON.stringify(staleApprovalFrame)}, 'active-socket-after-reconnect'),
          question: window.__s23InjectFrame(${activeSocketIndex}, ${JSON.stringify(staleQuestionFrame)}, 'active-socket-after-reconnect'),
        })`);
        const injectedOld = await evaluate<{ approval: boolean; question: boolean }>(`({
          approval: window.__s23InvokeOldHandler(${oldSocketIndex}, ${JSON.stringify(oldApprovalFrame)}),
          question: window.__s23InvokeOldHandler(${oldSocketIndex}, ${JSON.stringify(oldQuestionFrame)}),
        })`);
        check(injectedActive.approval && injectedActive.question && injectedOld.approval && injectedOld.question,
          `迟到旧帧未实际注入浏览器: ${JSON.stringify({ injectedActive, injectedOld, activeSocketIndex, oldSocketIndex,
            socketCount: await evaluate<number>('window.__s23.sockets.length'),
            sockets: await evaluate<unknown>('window.__s23.sockets.map((s) => ({ rs: s.readyState, hasHandler: typeof s.onmessage === "function" }))'),
            oldHandlers: await evaluate<unknown>('Object.keys(window.__s23._oldHandlers || {}).map((k) => [k, typeof window.__s23._oldHandlers[k]])') })}`);
        await delay(500);
        const staleFrameText = await bodyText();
        check(!staleFrameText.includes('S23迟到旧帧审批') && !staleFrameText.includes('S23迟到旧帧提问'),
          '同代重连后缺代际旧帧复活了已结清原卡');
        check(!staleFrameText.includes('S23旧连接迟到审批') && !staleFrameText.includes('S23旧连接迟到提问'),
          '旧连接保留回调的迟到帧回流当前页面');
        const staleActionAbsent = await evaluate<boolean>(
          `![...document.querySelectorAll('button')].some((b) => /批准执行|本次同意|提交回答/.test(b.textContent || ''))`);
        check(staleActionAbsent, '迟到旧帧复活了已结清原卡操作入口');
        await evaluate(`window.__s23Phase('final')`);
        const finalSnapshot = await snapshotDb();

        const stateFinal = await browserState();
        const phaseRequests = (phase: string) => {
          const marks = stateFinal.phaseMarks;
          const names = Object.keys(marks).sort((a, b) => marks[a]! - marks[b]!);
          const index = names.indexOf(phase);
          check(index >= 0, `缺少阶段标记 ${phase}`);
          const start = marks[phase]!;
          const end = index + 1 < names.length ? marks[names[index + 1]!]! : stateFinal.requests.length;
          return stateFinal.requests.slice(start, end);
        };
        const isOldReadPatch = (request: BrowserRequest) =>
          request.method === 'PATCH' && (request.path.endsWith('/code/attention/events') ||
            /\/code\/attention\/events\/[^/]+\/read$/.test(request.path));
        const isLegacyBatchRead = (request: BrowserRequest) =>
          request.method === 'PATCH' && request.path === '/api/v1/code/attention/events';
        const isVisitWrite = (request: BrowserRequest) =>
          (request.method === 'POST' && request.path.startsWith('/api/v1/code/attention/visits')) ||
          (request.method === 'PATCH' && request.path.endsWith('/visits/read'));
        const readonlyPhase = phaseRequests('readonly-history-open');
        const restorePhase = phaseRequests('before-restore');
        const reconnectPhase = phaseRequests('same-generation-reconnect');
        const staleFramePhase = phaseRequests('stale-frames');
        const allRequests = stateFinal.requests;
        // 全流程严格零旧批量 PATCH /events action=read；禁止阶段零任何 read 写与 /visits* 写。
        check(!allRequests.some(isLegacyBatchRead), '整段流程出现旧批量 PATCH /events action=read');
        check(!readonlyPhase.some(isOldReadPatch), '只读原卡阶段出现旧 PATCH /events');
        check(!restorePhase.some(isOldReadPatch), '恢复重连期间出现旧 PATCH /events');
        check(!reconnectPhase.some(isOldReadPatch), '同代重连期间出现旧 PATCH /events');
        check(!staleFramePhase.some(isOldReadPatch), '迟到旧帧观察窗出现旧 PATCH /events');
        check(!restorePhase.some(isVisitWrite), '恢复重连期间出现自动访问/批次写');
        check(!reconnectPhase.some(isVisitWrite), '同代重连期间出现自动访问/批次写');
        check(!staleFramePhase.some(isVisitWrite), '迟到旧帧观察窗出现自动访问/批次写');
        // 只开铃铛/收件箱刷新（只读原卡阶段后半段）以点击铃铛前为基线：零新增 /visits* 请求。
        const readonlyBellTail = allRequests.slice(readonlyBellBaseline, stateFinal.phaseMarks['before-restore'] ?? allRequests.length);
        check(!readonlyBellTail.some(isVisitPathOf),
          `只开铃铛/收件箱刷新出现新增 /visits* 请求: ${JSON.stringify(visitRequestSummaryOf(readonlyBellTail))}`);
        // S22：主人有效进入（收件箱行/普通会话入口/恢复后重新登录）触发的访问链按真实网络与数据库核对。
        const scenarioVisitAudit = await loadVisitAudit(bundle!.dbContext);
        const scenarioVisitSummary = assertS22VisitAudit({
          label: `${label}-scenario`, requests: allRequests, audit: scenarioVisitAudit,
          allowedSessionIds: [sessionId, targetSessionId], expectVisits: true,
        });
        check((finalSnapshot.visits as { visits?: number } | undefined)?.visits === scenarioVisitAudit.visits.length,
          `数据库访问计数与审计不一致: ${JSON.stringify(finalSnapshot.visits)}`);
        check(stateFinal.marker === marker && stateFinal.loadedAt === noReload.loadedAt, '恢复过程中页面发生重载');
        const ordinaryApproval = phaseRequests('after-login').some((request) => request.method === 'GET' &&
          request.path === '/api/v1/code/approvals' && request.search.includes(`sessionId=${targetSessionId}`) &&
          !request.search.includes('sourceId='));
        const exactQuestion = allRequests.some((request) => request.method === 'GET' &&
          request.path === `/api/v1/code/sessions/${targetSessionId}/questions` &&
          request.search.includes(`sourceId=${targetQuestionId}`));
        check(ordinaryApproval, '恢复后未观察到普通入口审批读取');
        check(exactQuestion, '恢复后未观察到精确原卡提问读取');
        const reconnectConnected = afterReconnect.wsFrames.filter((frame) => frame.type === 'ws.connected').at(-1);
        check(reconnectConnected?.dataEpoch === restoreEpoch, '同代重连帧数据代不匹配');

        return {
          label,
          hubUrl,
          database: database.name,
          sessionId,
          targetSessionId,
          oldEpoch: initialClaims.ep,
          oldSid: initialClaims.sid,
          restoreEpoch,
          newSid: newClaims.sid,
          noReload,
          tokenClaims: { old: initialClaims, new: newClaims },
          approvalIds: { approval1: approval1Id, approval2: approval2?.id ?? null, target: targetApprovalId },
          questionIds: { question1: question1Id, question2: question2?.id ?? null, target: targetQuestionId },
          snapshots: {
            initial: initialSnapshot,
            afterBackup: backupSnapshot,
            afterSettle: afterSettleSnapshot,
            afterRestore: afterRestoreSnapshot,
            final: finalSnapshot,
          },
          restore: {
            status: restoreResponse.status,
            errorCode: restoreResponse.json.error?.code ?? null,
            requestId: restoreRequestId,
          },
          oldReceipt: {
            holdId: oldReceiptHoldId,
            release: oldReceiptRelease,
            loginFormStillShown,
            oldContentAbsentAfterRelease: oldReceiptTextAbsent,
          },
          rollbackPair1Readonly,
          staleFrames: {
            injectedActive,
            injectedOld,
            staleActionAbsent,
          },
          browser: {
            marker: stateFinal.marker,
            loadedAt: stateFinal.loadedAt,
            noReload: stateFinal.marker === marker && stateFinal.loadedAt === noReload.loadedAt,
            phaseMarks: stateFinal.phaseMarks,
            requests: stateFinal.requests,
            wsFrames: stateFinal.wsFrames,
            wsCloses: stateFinal.wsCloses,
            wsConnections: stateFinal.wsConnections,
            heldRequests: stateFinal.heldRequests,
            injectedFrames: stateFinal.injectedFrames,
            restoreResponses: stateFinal.restoreResponses,
            readonlyPhase,
            restorePhase,
            reconnectPhase,
            staleFramePhase,
            ordinaryApprovalObserved: ordinaryApproval,
            exactQuestionObserved: exactQuestion,
            finalText: await bodyText(),
          },
          assertions: {
            zeroOldReadPatchInReadonlyPhase: true,
            zeroVisitWritesInForbiddenPhases: true,
            s22ValidEntryVisitAudit: scenarioVisitSummary,
            ordinaryAndExactEntriesOpened: true,
            sameGenerationReconnectFrame: reconnectConnected,
            staleFramesDidNotResurrect: true,
          },
        };
      } catch (error) {
        try {
          const audit = await loadVisitAudit(bundle!.dbContext);
          await writeFile(path.join(evidenceDir, `${label}-failure-db.json`), JSON.stringify({
            message: error instanceof Error ? error.message : String(error), audit, preSecondClickDialog,
          }, null, 2), 'utf8');
        } catch { /* 诊断落盘失败不掩盖原始错误 */ }
        throw error;
      } finally {
        if (targetId && browserContextId && protocol) {
          await protocol.send('Target.closeTarget', { targetId }).catch(() => undefined);
          await protocol.send('Target.disposeBrowserContext', { browserContextId }).catch(() => undefined);
        }
        await vite?.close().catch(() => undefined);
        workerClosed = true;
        worker?.close();
        await bundle?.close().catch(() => undefined);
        await webdav.close().catch(() => undefined);
        await dropScenarioDatabase(adminUrl, database.name).catch(() => undefined);
      }
    };

    interface HubKitOptions {
      label: string;
      projectPath: string;
      sessionTitle: string;
      messageText: string;
      projectName?: string;
    }

    const startHubKit = async (options: HubKitOptions) => {
      const database = await createScenarioDatabase(adminUrl, options.label);
      scenarioDatabases.push(database.name);
      const hubOptions = {
        databaseUrl: database.url,
        jwtSecret: randomUUID(),
        workerToken: randomUUID(),
        masterKey: 'nbot-s23-master-key-32bytes-safe!!',
        backupKey: 'nbot-s23-backup-enc-key-32bytes!!',
        logger: false,
        enableBackupScheduler: false,
        workerGraceMs: 60,
      };
      let bundle: AppBundle | undefined;
      let worker: WebSocket | undefined;
      try {
        bundle = await createApp(hubOptions);
        const hubUrl = await bundle.app.listen({ host: '127.0.0.1', port: 0 });
        const hubCall = async <T = unknown>(method: string, url: string, body?: object, token?: string) => {
          const response = await fetch(`${hubUrl}${url}`, {
            method,
            headers: {
              ...(body ? { 'content-type': 'application/json' } : {}),
              ...(token ? { authorization: `Bearer ${token}` } : {}),
              'x-nbot-attention-protocol': '1',
            },
            ...(body ? { body: JSON.stringify(body) } : {}),
          });
          const text = await response.text();
          let json: { ok?: boolean; data?: T; error?: { code?: string; message?: string; userMessage?: string } } = {};
          try { json = JSON.parse(text) as typeof json; } catch { /* keep raw status */ }
          return { status: response.status, json, text };
        };
        const ownerPassword = `Test-Owner-${randomUUID()}`;
        const ownerUsername = `s23_owner_${randomUUID().slice(0, 8)}`;
        const setup = await hubCall<AuthData>('POST', '/api/v1/auth/setup-owner', {
          username: ownerUsername, displayName: 'S23主人', password: ownerPassword,
        });
        check(setup.status === 201 && setup.json.data, `${options.label} setup-owner 失败: ${setup.status}`);
        const ownerAuth = setup.json.data!;
        const ownerToken = ownerAuth.accessToken;
        const ownerId = ownerAuth.user.id;
        const initialClaims = decodeTokenClaims(ownerToken);
        check(initialClaims.sid && initialClaims.ep, `${options.label} 初始登录令牌缺少 sid/ep 声明`);

        const workerInstallId = randomUUID();
        const workerReceiptStoreId = randomUUID();
        const socket = new WebSocket(`${hubUrl.replace(/^http/, 'ws')}/ws/worker`, {
          headers: { 'x-worker-token': hubOptions.workerToken },
        });
        worker = socket;
        await once(socket, 'open');
        socket.on('message', (raw) => {
          const frame = JSON.parse(raw.toString()) as { reqId?: string; method?: string; params?: Record<string, unknown> };
          if (frame.reqId && frame.method && socket.readyState === WebSocket.OPEN) {
            const data = frame.method === 'projects.sync_dirs'
              ? { authorizedDirs: Array.isArray(frame.params?.authorizedDirs) ? frame.params.authorizedDirs : [], authorizationApplied: true }
              : {};
            socket.send(JSON.stringify({ type: 'rpc.response', reqId: frame.reqId, ok: true, data }));
          }
        });
        socket.send(JSON.stringify({
          type: 'worker.hello',
          payload: {
            installId: workerInstallId, nodeKey: 's23-worker', agents: { codex: { ready: true } },
            dispatchProtocol: 1, authorizationSync: 3, receiptStoreId: workerReceiptStoreId,
          },
        }));
        await until(() => bundle!.workerHub.isQueueDispatchReady(), Boolean, `${options.label} Worker 注册`);

        const project = await hubCall<{ id: string }>('POST', '/api/v1/code/projects',
          { name: options.projectName ?? 'S23 隔离项目', absPath: options.projectPath }, ownerToken);
        check(project.status === 201 || project.status === 200, `${options.label} 创建项目失败: ${project.status}`);
        const projectId = project.json.data!.id;
        const session = await hubCall<{ id: string }>('POST', '/api/v1/code/sessions', {
          projectId, agentId: 'codex', permissionMode: 'approval', runtimeKind: 'acp',
        }, ownerToken);
        check(session.status === 201 || session.status === 200, `${options.label} 创建会话失败: ${session.status}`);
        const sessionId = session.json.data!.id;
        await bundle.dbContext.query('UPDATE code_sessions SET title=$2 WHERE id=$1', [sessionId, options.sessionTitle]);
        const clientMsgId = randomUUID();
        const runId = randomUUID();
        await bundle.dbContext.query(`UPDATE code_sessions SET status='running', dispatch_seq='1', active_dispatch_seq='1',
          active_dispatch_client_msg_id=$2, active_run_id=$3 WHERE id=$1`, [sessionId, clientMsgId, runId]);
        await bundle.dbContext.query(`INSERT INTO code_messages (code_session_id,sender_type,content,client_msg_id,dispatch_seq,
          dispatch_transport_state,dispatch_run_id) VALUES ($1,'owner',$2,$3,'1','invoked',$4)`,
          [sessionId, options.messageText, clientMsgId, runId]);
        const baseFrame = { sessionId, clientMsgId, runId, dispatchSeq: '1' };
        const sendApproval = (workerReqId: string, commandText: string, frame = baseFrame) => socket.send(JSON.stringify({
          type: 'code.approval.requested', payload: { ...frame, workerReqId, actionType: 'terminal_exec', commandText },
        }));
        const sendQuestion = (reqId: string, title: string, frame = baseFrame) => socket.send(JSON.stringify({
          type: 'code.question.requested',
          payload: {
            ...frame, reqId, title, questions: [{
              id: 'confirm', title: '是否继续执行？', required: true, multiple: false, allowCustom: false,
              options: [{ id: 'yes', label: '继续' }, { id: 'no', label: '停止' }],
            }],
          },
        }));
        const waitPending = (count: number) => until(async () => {
          const res = await hubCall<{ counts: { pendingCount: number } }>(
            'GET', '/api/v1/code/attention?limit=100', undefined, ownerToken);
          return res.status === 200 && res.json.data?.counts.pendingCount === count ? res.json.data : null;
        }, Boolean, `${options.label} 待办数量 ${count}`);
        const approvalIdFor = async (workerReqId: string) => (await bundle!.dbContext.query<{ id: string }>(
          'SELECT id::text AS id FROM code_approvals WHERE worker_req_id = $1', [workerReqId]))[0]?.id ?? '';
        const questionIdFor = async (reqId: string) => (await bundle!.dbContext.query<{ id: string }>(
          'SELECT id::text AS id FROM code_questions WHERE req_id = $1', [reqId]))[0]?.id ?? '';
        const snapshotDb = async (approvalIds: string[], questionIds: string[], userId: string) => {
          const epoch = (await bundle!.dbContext.query<{ data_epoch: string; generation: string }>(
            'SELECT data_epoch::text AS data_epoch, generation::text AS generation FROM backup_restore_data_epoch WHERE singleton'))[0];
          const approvals = await bundle!.dbContext.query(
            `SELECT id::text AS id, worker_req_id, status::text AS status, decided_at::text AS decided_at
               FROM code_approvals WHERE id = ANY($1::uuid[]) ORDER BY id`, [approvalIds]);
          const questions = await bundle!.dbContext.query(
            `SELECT id::text AS id, req_id, status::text AS status, closed_reason
               FROM code_questions WHERE id = ANY($1::uuid[]) ORDER BY id`, [questionIds]);
          const events = await bundle!.dbContext.query(
            `SELECT id::text AS id, kind::text AS kind, source_id::text AS source_id,
                    read_at::text AS read_at, ignored_at::text AS ignored_at,
                    settled_at::text AS settled_at, settled_reason
               FROM code_attention_events
              WHERE source_id = ANY($1::uuid[])
              ORDER BY kind, id`, [[...approvalIds, ...questionIds]]);
          const sessions = await bundle!.dbContext.query(
            `SELECT count(*)::int AS total,
                    count(*) FILTER (WHERE revoked_at IS NULL)::int AS active,
                    count(*) FILTER (WHERE revoked_at IS NOT NULL)::int AS revoked
               FROM user_sessions WHERE user_id = $1::uuid`, [userId]);
          const visits = await bundle!.dbContext.query(
            `SELECT
               (SELECT COUNT(*)::int FROM code_attention_visits) AS visits,
               (SELECT COUNT(*)::int FROM code_attention_visit_k_chunks) AS chunks,
               (SELECT COUNT(*)::int FROM code_attention_visit_k_items) AS items,
               (SELECT COUNT(*)::int FROM code_attention_visit_history_refs) AS refs,
               (SELECT COUNT(*)::int FROM code_attention_visit_candidates) AS candidates,
               (SELECT COUNT(*)::int FROM code_attention_visit_batches) AS batches`);
          return {
            dataEpoch: epoch?.data_epoch ?? null, generation: epoch?.generation ?? null,
            approvals, questions, events, sessions: sessions[0] ?? null, visits: visits[0] ?? null,
          };
        };
        const close = async () => {
          socket.close();
          await bundle?.close().catch(() => undefined);
          await dropScenarioDatabase(adminUrl, database.name).catch(() => undefined);
        };
        return {
          label: options.label, database, hubUrl, hubCall, ownerAuth, ownerToken, ownerId, ownerUsername,
          ownerPassword, initialClaims, sessionId, projectId, baseFrame, sendApproval, sendQuestion, waitPending,
          approvalIdFor, questionIdFor, snapshotDb, close, bundle: bundle!,
        };
      } catch (error) {
        worker?.close();
        await bundle?.close().catch(() => undefined);
        await dropScenarioDatabase(adminUrl, database.name).catch(() => undefined);
        throw error;
      }
    };

    const startWebProxy = async (proxy: Record<string, ProxyOptions>) => {
      const vite = await createViteServer({
        root: path.resolve('apps/web'), configFile: path.resolve('apps/web/vite.config.ts'), logLevel: 'silent',
        server: { host: '127.0.0.1', port: 0, proxy },
      });
      await vite.listen();
      const address = vite.httpServer?.address();
      check(address && typeof address !== 'string', '隔离 Web 未监听');
      return { vite, webUrl: `http://127.0.0.1:${address.port}` };
    };

    const openPage = async (
      browserContextId: string,
      injection: string | null,
      url: string,
      seed?: { apiBase: string; auth: AuthData; serviceGeneration?: number },
    ) => {
      const target = await protocol!.send<{ targetId: string }>('Target.createTarget', {
        url: 'about:blank', browserContextId,
      });
      const attached = await protocol!.send<{ sessionId: string }>('Target.attachToTarget', {
        targetId: target.targetId, flatten: true,
      });
      const browser = attached.sessionId;
      await protocol!.send('Emulation.setDeviceMetricsOverride', {
        width: 1280, height: 900, deviceScaleFactor: 1, mobile: false,
      }, browser);
      await protocol!.send('Runtime.enable', {}, browser);
      await protocol!.send('Page.enable', {}, browser);
      if (injection) await protocol!.send('Page.addScriptToEvaluateOnNewDocument', { source: injection }, browser);
      const evaluate = async <T>(expression: string): Promise<T> => {
        const result = await protocol!.send<{ result: { value?: T }; exceptionDetails?: unknown }>('Runtime.evaluate',
          { expression, returnByValue: true, awaitPromise: true }, browser);
        check(!result.exceptionDetails, `浏览器脚本执行失败: ${expression.slice(0, 120)}`);
        return result.result.value as T;
      };
      if (seed) {
        const origin = new URL(url).origin;
        await protocol!.send('Page.navigate', { url: `${origin}/` }, browser);
        await until(
          () => evaluate<boolean>(`typeof window.__s23SeedSession === 'function'`),
          Boolean,
          '同源预置页加载 IndexedDB 助手',
        );
        await evaluate(`window.__s23SeedSession(${JSON.stringify(seed.apiBase)}, ${JSON.stringify(seed.auth)}, ${seed.serviceGeneration ?? 0})`);
      }
      await protocol!.send('Page.navigate', { url }, browser);
      const screenshot = async (name: string) => {
        const image = await protocol!.send<{ data: string }>('Page.captureScreenshot', { format: 'png' }, browser);
        await writeFile(path.join(evidenceDir, name), Buffer.from(image.data, 'base64'));
      };
      return {
        targetId: target.targetId, browser, evaluate, screenshot,
        browserState: () => evaluate<BrowserState>('window.__s23'),
        bodyText: () => evaluate<string>('document.body?.textContent || ""'),
      };
    };

    type OpenedPage = Awaited<ReturnType<typeof openPage>>;
    const rowPattern = (kindLabel: string, sessionTitle: string) =>
      `(?=[\\s\\S]*${kindLabel})(?=[\\s\\S]*${sessionTitle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`;
    const makeUi = (page: OpenedPage) => {
      const clickBell = () => until(async () => page.evaluate<boolean>(
        `(() => { const b = document.querySelector('button[aria-label^="打开「需要你」"]'); if (!b) return false; b.click(); return true; })()`),
      Boolean, '点击收件箱铃铛');
      const clickInboxRow = (pattern: string) => until(
        () => page.evaluate<boolean>(`window.__s23ClickInboxRow(${JSON.stringify(pattern)})`), Boolean, `点击收件箱行 ${pattern}`);
      const waitInboxOpen = () => until(() => page.evaluate<boolean>(
        `Boolean(document.querySelector('dialog[aria-label="需要你"]'))`), Boolean, '收件箱打开');
      const waitInboxFresh = () => until(() => page.evaluate<boolean>(
        `(() => { const d = document.querySelector('dialog[aria-label="需要你"]'); if (!d) return false;` +
        ` const b = [...d.querySelectorAll('button')].find((x) => (x.textContent || '').trim() === '刷新');` +
        ` return Boolean(b && !b.disabled); })()`), Boolean, '收件箱刷新完成');
      const waitInboxRowRead = (pattern: string) => until(() => page.evaluate<boolean>(
        `(() => { const d = document.querySelector('dialog[aria-label="需要你"]'); if (!d) return false;` +
        ` const r = new RegExp(${JSON.stringify(pattern)});` +
        ` return [...d.querySelectorAll('li')].some((li) => r.test(li.textContent || '') && (li.textContent || '').includes('已读 · 仍待处理')); })()`),
      Boolean, `收件箱行显示已读 ${pattern}`);
      const waitText = (text: string, label = text) => until(() => page.bodyText(), (value) => value.includes(text), label);
      const waitMain = () => until(() => page.evaluate<boolean>(
        `Boolean(document.querySelector('button[aria-label^="打开「需要你」"]'))`), Boolean, '页面主界面就绪', 30_000);
      const waitLoginForm = () => until(() => page.evaluate<boolean>(
        `Boolean(document.querySelector('input[placeholder="例如：owner"]') && document.querySelector('input[placeholder="输入密码"]'))`),
      Boolean, '同页登录表单', 30_000);
      const clickSession = (title: string) => until(() => page.evaluate<boolean>(
        `(() => { const buttons = [...document.querySelectorAll('[data-nav-action="select-session"]')];` +
        ` const target = buttons.find((button) => (button.textContent || '').includes(${JSON.stringify(title)}));` +
        ' if (!target) return false; target.click(); return true; })()'), Boolean, `点击会话 ${title}`);
      const chooseContinueOption = async () => {
        for (let attempt = 0; attempt < 5; attempt += 1) {
          const target = await page.evaluate<{ x: number; y: number; hit: boolean } | null>(
            `(() => { const card = document.querySelector('section[aria-label="助手提问"]'); if (!card) return null;` +
            ` const label = [...card.querySelectorAll('label')].find((item) => (item.textContent || '').includes('继续'));` +
            ' if (!label) return null; label.scrollIntoView({ block: \'center\' });' +
            ' const box = label.getBoundingClientRect(); const x = box.left + box.width / 2; const y = box.top + box.height / 2;' +
            ' const hit = document.elementFromPoint(x, y);' +
            ' return { x, y, hit: Boolean(hit && label.contains(hit)) }; })()');
          if (!target) { await delay(80); continue; }
          if (target.hit) {
            await protocol!.send('Input.dispatchMouseEvent', {
              type: 'mousePressed', x: target.x, y: target.y, button: 'left', clickCount: 1,
            }, page.browser);
            await protocol!.send('Input.dispatchMouseEvent', {
              type: 'mouseReleased', x: target.x, y: target.y, button: 'left', clickCount: 1,
            }, page.browser);
          } else {
            await page.evaluate<boolean>(
              `(() => { const card = document.querySelector('section[aria-label="助手提问"]');` +
              ` const label = card && [...card.querySelectorAll('label')].find((item) => (item.textContent || '').includes('继续'));` +
              ' if (!label) return false; label.click(); return true; })()');
          }
          await delay(120);
          const checked = await page.evaluate<boolean>(
            `(() => { const card = document.querySelector('section[aria-label="助手提问"]'); if (!card) return false;` +
            ` const label = [...card.querySelectorAll('label')].find((item) => (item.textContent || '').includes('继续'));` +
            ' return Boolean(label?.querySelector(\'input\')?.checked); })()');
          if (checked) return;
        }
        throw new Error('继续选项点击后未选中');
      };
      return { clickBell, clickInboxRow, waitInboxOpen, waitInboxFresh, waitInboxRowRead, waitText, waitMain, waitLoginForm, clickSession, chooseContinueOption };
    };

    // S22：主人有效进入（收件箱行/普通会话入口/恢复后重新登录）会触发合法访问链；以下辅助按真实网络与数据库核对。
    type S22VisitRow = {
      visit_id: string; entry_id: string; entry_seq: string; session_id: string; data_epoch: string;
      lower_revision: string; upper_revision: string; has_lower_watermark: boolean; queue_state: string;
      sealed_at: string | null; closed_at: string | null; candidate_digest: string; candidate_count: number;
      candidate_chunk_count: number; k_received_chunks: number; selected_ids: unknown; sid: string;
    };
    type S22BatchRow = {
      visit_id: string; batch_no: number; state: string;
      result_summary: { perItemResult?: Array<{ kind: string; sourceId?: string | null; sourceEventId: string; outcome: string; changed: boolean }> } | null;
    };
    type S22EventRow = {
      id: string; kind: string; source_id: string | null; code_session_id: string; born_revision: string | null;
      eligibility_from_revision: string | null; eligibility_changed_revision: string | null;
      read_at: string | null; ignored_at: string | null; settled_at: string | null;
    };
    type S22VisitAudit = { visits: S22VisitRow[]; batches: S22BatchRow[]; events: S22EventRow[] };
    type DbQueryLike = { query: <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]> };
    const loadVisitAudit = async (bundle: DbQueryLike): Promise<S22VisitAudit> => ({
      visits: await bundle.query<S22VisitRow>(
        `SELECT visit_id::text AS visit_id, entry_id::text AS entry_id, entry_seq::text AS entry_seq,
                session_id::text AS session_id, data_epoch::text AS data_epoch,
                lower_revision::text AS lower_revision, upper_revision::text AS upper_revision,
                has_lower_watermark, queue_state, sealed_at::text AS sealed_at, closed_at::text AS closed_at,
                candidate_digest, candidate_count, candidate_chunk_count, k_received_chunks, selected_ids, sid
           FROM code_attention_visits ORDER BY created_at, visit_id`),
      batches: await bundle.query<S22BatchRow>(
        `SELECT visit_id::text AS visit_id, batch_no, state, result_summary
           FROM code_attention_visit_batches ORDER BY visit_id, batch_no`),
      events: await bundle.query<S22EventRow>(
        `SELECT id::text AS id, kind::text AS kind, source_id::text AS source_id, code_session_id::text AS code_session_id,
                born_revision::text AS born_revision, eligibility_from_revision::text AS eligibility_from_revision,
                eligibility_changed_revision::text AS eligibility_changed_revision,
                read_at::text AS read_at, ignored_at::text AS ignored_at, settled_at::text AS settled_at
           FROM code_attention_events ORDER BY occurred_at, id`),
    });
    const visitDbStateOf = async (bundle: DbQueryLike) => (await bundle.query<{
      visits: number; batches: number; chunks: number; items: number; candidates: number; historyRefs: number;
    }>(`SELECT (SELECT COUNT(*)::int FROM code_attention_visits) AS visits,
               (SELECT COUNT(*)::int FROM code_attention_visit_batches) AS batches,
               (SELECT COUNT(*)::int FROM code_attention_visit_k_chunks) AS chunks,
               (SELECT COUNT(*)::int FROM code_attention_visit_k_items) AS items,
               (SELECT COUNT(*)::int FROM code_attention_visit_candidates) AS candidates,
               (SELECT COUNT(*)::int FROM code_attention_visit_history_refs) AS "historyRefs"`))[0]!;
    // 双服务场景的请求路径带 /svc-a、/svc-b 代理前缀，核对访问路径前先归一到真实 API 路径。
    const normalizeAttentionRequestPath = (value: string) => value.replace(/^\/svc-[ab](?=\/)/, '');
    const isVisitPathOf = (request: { path: string }) =>
      normalizeAttentionRequestPath(request.path).startsWith('/api/v1/code/attention/visits');
    const visitRequestSummaryOf = (requests: BrowserRequest[]) => requests.filter((item) => isVisitPathOf(item))
      .map((item) => ({ method: item.method, path: item.path, status: item.status, error: item.error === true }));
    const isUuidText = (value: unknown): value is string =>
      typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
    const isHexDigestText = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
    const isDottedDecimalText = (value: unknown): value is string =>
      typeof value === 'string' && /^(0|[1-9]\d{0,24})$/.test(value);
    /** 等待最近一次有效进入触发的访问链收尾：无在途 /visits*，最后一条为 close 200。 */
    const waitVisitChainSettled = (
      readState: () => Promise<BrowserState>, label: string, timeout = 25_000,
    ) => until(async () => {
      const state = await readState();
      const visits = state.requests.filter((item) => isVisitPathOf(item));
      const last = visits[visits.length - 1];
      return visits.some((item) => item.method === 'POST' &&
          normalizeAttentionRequestPath(item.path) === '/api/v1/code/attention/visits') &&
        visits.every((item) => item.status !== null || item.error === true) &&
        Boolean(last && last.method === 'POST' &&
          normalizeAttentionRequestPath(last.path) === '/api/v1/code/attention/visits/close' && last.status === 200);
    }, Boolean, label, timeout);
    const parseVisitBody = (request: BrowserRequest): Record<string, unknown> => {
      try { return JSON.parse(request.bodyText ?? '{}') as Record<string, unknown>; } catch { return {}; }
    };
    /** 按 §4 S22 第 5～7 条核对主人有效进入触发的 S20 访问链：登记证据、K 分块封存、批次归属与逐项结果。 */
    const assertS22VisitAudit = (options: {
      label: string; requests: BrowserRequest[]; audit: S22VisitAudit;
      allowedSessionIds: string[]; expectVisits: boolean;
    }) => {
      const { label, requests, audit } = options;
      const visitRequests = requests.filter((item) => isVisitPathOf(item));
      const creates = visitRequests.filter((item) => item.method === 'POST' &&
        normalizeAttentionRequestPath(item.path) === '/api/v1/code/attention/visits');
      const createBodies = creates.map((request) => ({ request, body: parseVisitBody(request) }));
      for (const { request, body } of createBodies) {
        check(body && typeof body === 'object', `${label}: 访问登记缺少正文`);
        check(isUuidText(body.entryId) && isDottedDecimalText(body.entrySeq) && body.entrySeq !== '0',
          `${label}: 访问登记 entryId/entrySeq 非法: ${JSON.stringify({ entryId: body.entryId, entrySeq: body.entrySeq })}`);
        check(options.allowedSessionIds.includes(String(body.sessionId)),
          `${label}: 访问会话不在预期范围: ${String(body.sessionId)}`);
        check(isUuidText(body.dataEpoch), `${label}: 访问登记 dataEpoch 非法`);
        check(typeof body.intake === 'string' && body.intake.length >= 32 && body.intake.length <= 4096,
          `${label}: 访问登记未携带有效 intake`);
        check(isDottedDecimalText(body.lowerWatermark), `${label}: 访问登记 lowerWatermark 非法`);
        check(typeof body.watermarkSignature === 'string' && body.watermarkSignature.length >= 16 &&
          body.watermarkSignature.length <= 4096 && typeof body.watermarkSnapshotAt === 'string' &&
          body.watermarkSnapshotAt.length >= 20 && typeof body.watermarkValidUntil === 'string' &&
          body.watermarkValidUntil.length >= 20, `${label}: 访问登记未携带点击前冻结的签名 watermark`);
        check(isHexDigestText(body.candidateDigest) && Number.isInteger(body.candidateCount) &&
          (body.candidateCount as number) >= 0 && Number.isInteger(body.candidateChunkCount) &&
          (body.candidateChunkCount as number) >= 0 && Array.isArray(body.selectedIds),
        `${label}: 访问登记候选清单字段非法`);
        if (request.status !== null) check(request.status === 200,
          `${label}: 访问登记非 200: ${request.status} ${JSON.stringify({
            at: request.at, entryId: body.entryId, entrySeq: body.entrySeq, sessionId: body.sessionId,
            lowerWatermark: body.lowerWatermark, candidateCount: body.candidateCount,
            candidateChunkCount: body.candidateChunkCount, selectedCount: Array.isArray(body.selectedIds) ? body.selectedIds.length : null,
            requests: visitRequestSummaryOf(requests),
          })}`);
      }
      const visitById = new Map(audit.visits.map((row) => [row.visit_id, row]));
      for (const row of audit.visits) {
        const matched = createBodies.find(({ body }) => body.entryId === row.entry_id &&
          String(body.entrySeq) === row.entry_seq);
        check(Boolean(matched), `${label}: 库内访问缺少对应登记请求: ${JSON.stringify({ visit: row.visit_id, entry: row.entry_id })}`);
        const body = matched!.body;
        check(row.session_id === body.sessionId && row.data_epoch === body.dataEpoch,
          `${label}: 访问会话/数据代与登记不一致: ${JSON.stringify({ row, body: { sessionId: body.sessionId, dataEpoch: body.dataEpoch } })}`);
        check(row.has_lower_watermark === true && row.lower_revision === body.lowerWatermark,
          `${label}: 访问未原样落地点击前签名水位: ${JSON.stringify({ lower: row.lower_revision, body: body.lowerWatermark })}`);
        check(BigInt(row.upper_revision) >= BigInt(row.lower_revision), `${label}: 访问 U 小于 L`);
        check(row.candidate_digest === body.candidateDigest && row.candidate_count === body.candidateCount &&
          row.candidate_chunk_count === body.candidateChunkCount, `${label}: 访问候选清单与登记不一致: ${JSON.stringify({
            row: { d: row.candidate_digest, c: row.candidate_count, ch: row.candidate_chunk_count },
            body: { d: body.candidateDigest, c: body.candidateCount, ch: body.candidateChunkCount },
          })}`);
        const chunks = visitRequests.filter((item) => item.method === 'POST' && item.path.endsWith('/visits/k-chunks') &&
          parseVisitBody(item).visitId === row.visit_id);
        if (row.candidate_chunk_count > 0) {
          check(chunks.length === row.candidate_chunk_count,
            `${label}: K 分块数量不完整: ${JSON.stringify({ need: row.candidate_chunk_count, got: chunks.length, visit: row.visit_id })}`);
          const chunkNos: number[] = [];
          let rowSum = 0;
          for (const chunk of chunks) {
            check(chunk.status === 200, `${label}: K 分块提交未成功: ${chunk.status}`);
            const chunkBody = parseVisitBody(chunk) as {
              chunkNo?: number; pageProof?: string; digest?: string; rowCount?: number; ordinalStart?: number;
              items?: Array<{ kind?: string; sourceId?: string | null; sourceEventId?: string; ordinal?: number }>;
            };
            check(typeof chunkBody.pageProof === 'string' && chunkBody.pageProof.length > 0,
              `${label}: K 分块缺少已显示页原始凭证`);
            check(isHexDigestText(chunkBody.digest), `${label}: K 分块摘要非法`);
            check(Array.isArray(chunkBody.items) && chunkBody.items.length === chunkBody.rowCount &&
              (chunkBody.rowCount ?? 0) > 0 && chunkBody.ordinalStart === chunkBody.items[0]!.ordinal,
            `${label}: K 分块行数/起始序号不一致: ${JSON.stringify({ rowCount: chunkBody.rowCount, start: chunkBody.ordinalStart, items: chunkBody.items?.length })}`);
            check(chunkBody.items!.every((item, index) => typeof item.sourceEventId === 'string' &&
              item.ordinal === (chunkBody.ordinalStart ?? 0) + index && typeof item.kind === 'string' &&
              (item.sourceId === null || typeof item.sourceId === 'string')),
            `${label}: K 分块行最小身份非法`);
            chunkNos.push(Number(chunkBody.chunkNo));
            rowSum += Number(chunkBody.rowCount);
          }
          check(JSON.stringify([...new Set(chunkNos)].sort((a, b) => a - b)) ===
            JSON.stringify(Array.from({ length: row.candidate_chunk_count }, (_, index) => index + 1)),
          `${label}: K 分块编号不连续: ${JSON.stringify(chunkNos)}`);
          check(rowSum === row.candidate_count,
            `${label}: K 分块行数合计与候选数不一致: ${JSON.stringify({ rowSum, count: row.candidate_count })}`);
          check(row.sealed_at !== null && row.k_received_chunks === row.candidate_chunk_count,
            `${label}: 候选分块未完成封存: ${JSON.stringify({ sealed: row.sealed_at, received: row.k_received_chunks, need: row.candidate_chunk_count })}`);
        } else {
          check(chunks.length === 0, `${label}: 空候选访问不应提交 K 分块`);
          check(row.sealed_at !== null, `${label}: 空候选访问未封存: ${JSON.stringify({ visit: row.visit_id, state: row.queue_state })}`);
        }
        const batchRows = audit.batches.filter((batch) => batch.visit_id === row.visit_id);
        const accepts = visitRequests.filter((item) => item.method === 'POST' &&
          item.path.endsWith('/visits/batches/accept') && parseVisitBody(item).visitId === row.visit_id);
        const reads = visitRequests.filter((item) => item.method === 'PATCH' &&
          item.path.endsWith('/visits/read') && parseVisitBody(item).visitId === row.visit_id);
        const committedRows = batchRows.filter((batch) => batch.state === 'committed');
        const committedAccepts = accepts.filter((item) => committedRows.some((batch) => batch.batch_no === Number(parseVisitBody(item).batchNo)));
        const committedReads = reads.filter((item) => committedRows.some((batch) => batch.batch_no === Number(parseVisitBody(item).batchNo)));
        const visitRequestOk = (item: BrowserRequest) => item.status === 200 || (item.status === null && item.error === true);
        check(accepts.length <= batchRows.length &&
          committedAccepts.length === committedRows.length && committedReads.length === committedRows.length &&
          accepts.every(visitRequestOk) && reads.every(visitRequestOk) &&
          committedAccepts.every((item) => item.status === 200) && committedReads.every((item) => item.status === 200),
        `${label}: 批次接纳/提交与访问归属不符: ${JSON.stringify({
          visit: row.visit_id, batches: batchRows.length, states: batchRows.map((batch) => batch.state),
          accepts: accepts.length, reads: reads.length,
        })}`);
        for (const batch of batchRows.filter((item) => item.state !== 'committed')) {
          check(batch.result_summary === null || batch.result_summary === undefined,
            `${label}: 未提交批次不应携带提交结果: ${JSON.stringify({ visit: row.visit_id, batch: batch.batch_no, state: batch.state })}`);
        }
      }
      const changedIds = new Set<string>();
      for (const batch of audit.batches) {
        const row = visitById.get(batch.visit_id);
        check(Boolean(row), `${label}: 批次不属于已登记访问 ${batch.visit_id}`);
        if (batch.state !== 'committed') continue;
        for (const item of batch.result_summary?.perItemResult ?? []) {
          const event = audit.events.find((row) => row.id === item.sourceEventId);
          check(Boolean(event), `${label}: 批次结果引用未知事项 ${item.sourceEventId}`);
          if (item.changed) {
            check(item.outcome === 'eligible', `${label}: 非 eligible 事项被标读: ${JSON.stringify(item)}`);
            check(event!.born_revision !== null && BigInt(event!.born_revision) <= BigInt(row!.lower_revision),
              `${label}: 被标读事项不是点击前已证旧项: ${JSON.stringify({ event: event!.id, born: event!.born_revision, lower: row!.lower_revision })}`);
            check(event!.read_at !== null, `${label}: 已标读事项在库中仍为未读 ${event!.id}`);
            changedIds.add(item.sourceEventId);
          } else {
            check(item.outcome !== 'eligible', `${label}: eligible 事项未落读态: ${JSON.stringify(item)}`);
          }
        }
      }
      for (const event of audit.events) {
        if (event.read_at !== null) {
          check(changedIds.has(event.id), `${label}: 出现未经 eligible 批次标读的已读事项 ${event.id}`);
        } else if (event.ignored_at === null) {
          check(!changedIds.has(event.id), `${label}: eligible 已标读事项在库中仍为未读 ${event.id}`);
        }
      }
      if (options.expectVisits) check(audit.visits.length >= 1, `${label}: 未观察到任何合法访问`);
      return {
        visits: audit.visits.length, changedIds: [...changedIds].sort(),
        visitIds: audit.visits.map((row) => row.visit_id),
        calls: visitRequestSummaryOf(requests).map((item) => `${item.method} ${item.path} ${item.status}`),
      };
    };

    const runPreflightScenario = async () => {
      const projectPath = path.join(tempRoot, 'preflight-project');
      await mkdir(projectPath, { recursive: true });
      const webdav = await startMemoryWebDav();
      let kit: Awaited<ReturnType<typeof startHubKit>> | undefined;
      let vite: ViteDevServer | undefined;
      let browserContextId: string | undefined;
      let page: OpenedPage | undefined;
      let preClickDialog: unknown = null;
      try {
        kit = await startHubKit({
          label: 'preflight', projectPath, sessionTitle: 'S23预检拒绝会话', messageText: 'S23 预检拒绝验证',
        });
        const approvalReq = randomUUID();
        const commandText = 'echo s23-preflight-check';
        const questionReq = randomUUID();
        const questionTitle = 'S23预检提问';
        kit.sendApproval(approvalReq, commandText);
        kit.sendQuestion(questionReq, questionTitle);
        await kit.waitPending(2);
        const approvalId = await kit.approvalIdFor(approvalReq);
        const questionId = await kit.questionIdFor(questionReq);
        check(approvalId && questionId, '预检场景未查到原单');
        const approvalIds = [approvalId];
        const questionIds = [questionId];

        const configRes = await kit.hubCall('PUT', '/api/v1/settings/backup', {
          targetType: 'webdav', endpoint: webdav.endpoint, bucket: '', region: 'auto', prefix: 's23-preflight',
          accessKey: '', secretKey: '', username: 'u', password: 'p', cronExpr: '0 3 * * *', retentionDays: 7, enabled: false,
        }, kit.ownerToken);
        check(configRes.status === 200, `预检场景保存备份配置失败: ${configRes.status}`);
        const backupRes = await kit.hubCall<{ run: { status: string; objectKey?: string } }>(
          'POST', '/api/v1/backups/run', undefined, kit.ownerToken);
        check(backupRes.status === 200 && backupRes.json.data?.run.status === 'success' && backupRes.json.data.run.objectKey,
          `预检场景真实备份失败: ${backupRes.status} ${backupRes.text.slice(0, 200)}`);
        const objectKey = backupRes.json.data.run.objectKey!;
        const backupSnapshot = await kit.snapshotDb(approvalIds, questionIds, kit.ownerId);
        // 真实篡改备份对象：触发推进数据代前的 SHA-256 预检拒绝。
        const objectKeys = [...webdav.objects.keys()];
        const targetKey = objectKeys.find((key) => key.endsWith(objectKey))
          ?? objectKeys.find((key) => objectKey.endsWith(key.replace(/^\/dav\//, '')))
          ?? objectKeys[0];
        check(targetKey && webdav.objects.get(targetKey), '未找到真实备份对象');
        const originalBytes = Buffer.from(webdav.objects.get(targetKey)!);
        const tampered = Buffer.from(originalBytes);
        tampered[tampered.length - 1] = (tampered[tampered.length - 1]! ^ 0xff);
        webdav.objects.set(targetKey, tampered);

        const proxy = await startWebProxy({
          '/api': { target: kit.hubUrl, changeOrigin: true },
          '/ws': { target: kit.hubUrl.replace(/^http/, 'ws'), ws: true },
        });
        vite = proxy.vite;
        const webUrl = proxy.webUrl;
        const marker = randomUUID();
        const context = await protocol!.send<{ browserContextId: string }>('Target.createBrowserContext');
        browserContextId = context.browserContextId;
        page = await openPage(browserContextId, buildInjection({ marker }), `${webUrl}/chat`, {
          apiBase: '', auth: kit.ownerAuth, serviceGeneration: 0,
        });
        const ui = makeUi(page);
        const approvalStatus = async (id: string) => (await kit!.bundle.dbContext.query<{ status: string }>(
          'SELECT status::text AS status FROM code_approvals WHERE id = $1::uuid', [id]))[0]?.status;
        const questionStatus = async (id: string) => (await kit!.bundle.dbContext.query<{ status: string }>(
          'SELECT status::text AS status FROM code_questions WHERE id = $1::uuid', [id]))[0]?.status;

        await ui.waitMain();
        await until(async () => (await page!.browserState()).wsFrames.some((frame) => frame.type === 'ws.connected' &&
          frame.dataEpoch === kit!.initialClaims.ep), Boolean, '预检初始 WS 握手');

        // 先在页面真实结清同 UUID 审批与提问。
        await ui.clickBell();
        await ui.waitInboxOpen();
        await ui.waitInboxFresh();
        await ui.clickInboxRow(rowPattern('待审批', 'S23预检拒绝会话'));
        await ui.waitText(commandText, '预检审批原卡');
        await waitVisitChainSettled(() => page!.browserState(), '预检审批原卡访问链收尾');
        await until(() => page!.evaluate<boolean>(`window.__s23ClickText('button', '批准执行|本次同意')`), Boolean, '预检点击批准');
        await until(() => approvalStatus(approvalId), (value) => value === 'approved', '预检审批真实落库');
        await ui.clickBell();
        await ui.waitInboxOpen();
        await ui.waitInboxRowRead(rowPattern('待回答', 'S23预检拒绝会话'));
        preClickDialog = await page.evaluate<unknown>(
          `({ rows: [...document.querySelectorAll('dialog[aria-label="需要你"] li')].map((li) => (li.textContent || '').replace(/\\s+/g, ' ').slice(0, 160)),` +
          ` requests: window.__s23.requests.length })`);
        await ui.clickInboxRow(rowPattern('待回答', 'S23预检拒绝会话'));
        await ui.waitText(questionTitle, '预检提问原卡');
        await ui.chooseContinueOption();
        await until(() => page!.evaluate<boolean>(`window.__s23ClickText('button', '提交回答')`), Boolean, '预检提交回答');
        await until(() => questionStatus(questionId), (value) => value === 'answered', '预检提问真实落库');
        const afterSettle = await kit.snapshotDb(approvalIds, questionIds, kit.ownerId);
        const claimsBefore = await page.evaluate<{ sid: string | null; ep: string | null } | null>('window.__s23TokenClaims()');

        // 从产品设置页恢复入口真实触发预检拒绝（非重连模拟）。
        await page.evaluate(`history.pushState({}, '', '/settings/system'); dispatchEvent(new PopStateEvent('popstate'));`);
        await until(() => page!.evaluate<boolean>(
          `[...document.querySelectorAll('button')].some((b) => (b.textContent || '').includes('从备份恢复'))`),
        Boolean, '设置页恢复入口', 30_000);
        await until(() => page!.evaluate<boolean>(`window.__s23ClickText('button', '从备份恢复')`), Boolean, '点击从备份恢复');
        await until(() => page!.evaluate<boolean>(
          `Boolean(document.querySelector('[role="dialog"][aria-label="确认从加密备份恢复"]'))`), Boolean, '恢复二次确认面板');
        await page.evaluate(`(() => { const dialog = document.querySelector('[role="dialog"][aria-label="确认从加密备份恢复"]');` +
          ` const checkbox = dialog && dialog.querySelector('input[type="checkbox"]'); if (!checkbox) return false; checkbox.click(); return true; })()`);
        await until(() => page!.evaluate<boolean>(`window.__s23ClickText('button', '确认校验并恢复')`), Boolean, '确认校验并恢复');
        await until(async () => (await page!.browserState()).restoreResponses.some((item) =>
          item.path === '/api/v1/backups/restore'), Boolean, '真实恢复 422 拒绝响应');
        await until(async () => (await page!.browserState()).restoreResponses.some((item) =>
          item.path === '/api/v1/backups/restore/status'), Boolean, '恢复拒绝后状态精确查询', 20_000);
        const restoreResponses = (await page.browserState()).restoreResponses;
        const rejectResponse = restoreResponses.find((item) => item.path === '/api/v1/backups/restore');
        check(rejectResponse?.status === 422 && rejectResponse?.code === 'VALIDATION_ERROR',
          `预检拒绝响应不符: ${JSON.stringify(rejectResponse)}`);
        await ui.waitText('备份校验未通过，已拒绝恢复，当前数据未改动', '预检拒绝界面反馈');
        await page.screenshot('restore-preflight-rejected.png');
        const snapshotAfterReject = await kit.snapshotDb(approvalIds, questionIds, kit.ownerId);
        check(snapshotAfterReject.dataEpoch === kit.initialClaims.ep, '预检拒绝推进了数据代');
        const claimsAfter = await page.evaluate<{ sid: string | null; ep: string | null } | null>('window.__s23TokenClaims()');
        check(claimsAfter?.sid === claimsBefore?.sid && claimsAfter?.ep === claimsBefore?.ep,
          '预检拒绝改变了当前会话或数据代');

        // 回到会话页观察已结清只读原卡与旧帧负例。
        await page.evaluate(`history.pushState({}, '', '/code'); dispatchEvent(new PopStateEvent('popstate'));`);
        await until(() => page!.evaluate<boolean>(`Boolean(document.querySelector('[data-nav-action="select-session"]'))`),
          Boolean, '预检普通会话入口');
        await ui.clickSession('S23预检拒绝会话');
        await until(() => page!.evaluate<boolean>(
          `Boolean(document.querySelector('article[aria-label="历史审批（只读）"]') && document.querySelector('[aria-label="历史提问（只读）"]'))`),
        Boolean, '预检后已结清只读历史卡');
        const actionAbsentBefore = await page.evaluate<boolean>(
          `![...document.querySelectorAll('button')].some((b) => /批准执行|本次同意|提交回答/.test(b.textContent || ''))`);
        check(actionAbsentBefore, '预检拒绝后已结清原卡出现操作入口');
        // S22：收件箱行/普通会话入口的合法访问链先收尾，再以此刻访问库与请求位置为禁止观察窗基线。
        await waitVisitChainSettled(() => page!.browserState(), '预检观察前合法访问链收尾');
        const beforeObsVisitState = await visitDbStateOf(kit.bundle.dbContext);
        const beforeObsRequestCount = (await page!.browserState()).requests.length;
        await page.evaluate(`window.__s23Phase('preflight-observation')`);
        const beforeObs = await page.browserState();
        const connectedBefore = beforeObs.wsFrames.filter((frame) => frame.type === 'ws.connected').length;
        await page.evaluate(`window.__s23.sockets[window.__s23.sockets.length - 1].close(4000, 's23-preflight-same-gen-reconnect')`);
        await until(async () => {
          const state = await page!.browserState();
          return state.wsFrames.filter((frame) => frame.type === 'ws.connected').length > connectedBefore &&
            state.wsFrames.filter((frame) => frame.type === 'ws.connected').at(-1)?.dataEpoch === kit!.initialClaims.ep;
        }, Boolean, '预检同代重连 ws.connected', 20_000);
        const activeIndex = await page.evaluate<number>('window.__s23.sockets.length - 1');
        const staleApproval = {
          id: approvalId, cardClass: 'active', codeSessionId: kit.sessionId, sessionTitle: 'S23预检拒绝会话',
          projectName: 'S23 隔离项目', agentId: 'codex', workerReqId: randomUUID(), actionType: 'terminal_exec',
          targetPath: 'src/s23-preflight-stale.ts', commandText: 'S23预检迟到旧审批', status: 'pending', scope: 'inside',
          createdAt: new Date().toISOString(),
        };
        const staleQuestion = {
          id: questionId, cardClass: 'active', codeSessionId: kit.sessionId, reqId: randomUUID(),
          title: 'S23预检迟到旧提问', questions: [{ id: 'confirm', title: '是否继续？', required: true, multiple: false,
            allowCustom: false, options: [{ id: 'yes', label: '继续' }] }], responseMode: 'blocking', status: 'pending',
          createdAt: new Date().toISOString(), closedReason: null, answers: null,
        };
        const injected = await page.evaluate<{ approval: boolean; question: boolean; resolved: boolean }>(`({
          approval: window.__s23InjectFrame(${activeIndex}, ${JSON.stringify({ type: 'code.approval.requested',
            timestamp: new Date().toISOString(), payload: { approval: staleApproval } })}, 'preflight-stale-frame'),
          question: window.__s23InjectFrame(${activeIndex}, ${JSON.stringify({ type: 'code.question.requested',
            timestamp: new Date().toISOString(), payload: staleQuestion })}, 'preflight-stale-frame'),
          resolved: window.__s23InjectFrame(${activeIndex}, ${JSON.stringify({ type: 'code.approval.resolved',
            timestamp: new Date().toISOString(), payload: { approvalId, codeSessionId: kit.sessionId, status: 'approved' } })}, 'preflight-stale-frame'),
        })`);
        check(injected.approval && injected.question && injected.resolved, '预检拒绝观察窗旧帧未抵达');
        await delay(500);
        const textAfterObs = await page.bodyText();
        check(!textAfterObs.includes('S23预检迟到旧审批') && !textAfterObs.includes('S23预检迟到旧提问'),
          '预检拒绝后旧帧复活原卡');
        const actionAbsentAfter = await page.evaluate<boolean>(
          `![...document.querySelectorAll('button')].some((b) => /批准执行|本次同意|提交回答/.test(b.textContent || ''))`);
        check(actionAbsentAfter, '预检拒绝后旧帧恢复原卡操作入口');
        const afterObs = await page.browserState();
        const finalSnapshot = await kit.snapshotDb(approvalIds, questionIds, kit.ownerId);
        const obsStart = afterObs.phaseMarks['preflight-observation'] ?? 0;
        const obsRequests = afterObs.requests.slice(obsStart);
        const isOldReadPatch = (request: BrowserRequest) => request.method === 'PATCH' &&
          (request.path.endsWith('/code/attention/events') || /\/code\/attention\/events\/[^/]+\/read$/.test(request.path));
        const isVisitWrite = (request: BrowserRequest) =>
          (request.method === 'POST' && request.path.startsWith('/api/v1/code/attention/visits')) ||
          (request.method === 'PATCH' && request.path.endsWith('/visits/read'));
        check(!obsRequests.some(isOldReadPatch), '预检拒绝观察窗出现旧 PATCH /events');
        check(!obsRequests.some(isVisitWrite), '预检拒绝观察窗出现自动访问/批次写');
        check(!obsRequests.some(isVisitPathOf), '预检拒绝观察窗出现 /visits* 请求: ' + JSON.stringify(visitRequestSummaryOf(obsRequests)));
        // 禁止观察窗以收尾基线比较：零新增访问/批次/临时引用，且整段流程严格零旧批量 read。
        const afterObsVisitState = await visitDbStateOf(kit.bundle.dbContext);
        check(JSON.stringify(afterObsVisitState) === JSON.stringify(beforeObsVisitState),
          `预检拒绝观察窗新增了访问/批次/临时引用: ${JSON.stringify({ before: beforeObsVisitState, after: afterObsVisitState })}`);
        check(!afterObs.requests.some((request) => request.method === 'PATCH' &&
          request.path === '/api/v1/code/attention/events'), '预检拒绝流程出现旧批量 PATCH /events action=read');
        const preflightVisitAudit = await loadVisitAudit(kit.bundle.dbContext);
        const preflightVisitSummary = assertS22VisitAudit({
          label: 'preflight', requests: afterObs.requests.slice(0, beforeObsRequestCount), audit: preflightVisitAudit,
          allowedSessionIds: [kit.sessionId], expectVisits: true,
        });
        check((finalSnapshot.visits as { visits?: number } | undefined)?.visits === preflightVisitAudit.visits.length,
          `预检流程访问计数与审计不一致: ${JSON.stringify(finalSnapshot.visits)}`);
        const approvalsFinal = finalSnapshot.approvals as Array<{ id: string; status: string }>;
        const questionsFinal = finalSnapshot.questions as Array<{ id: string; status: string }>;
        check(approvalsFinal.find((item) => item.id === approvalId)?.status === 'approved', '预检拒绝后审批状态改变');
        check(questionsFinal.find((item) => item.id === questionId)?.status === 'answered', '预检拒绝后提问状态改变');
        const sessionsAfter = finalSnapshot.sessions as { active?: number; revoked?: number };
        check((sessionsAfter?.active ?? 0) >= 1, '预检拒绝吊销了当前会话');
        const noReload = await page.evaluate<{ marker: string; loadedAt: number }>(
          '({ marker: window.__s23.marker, loadedAt: window.__s23.loadedAt })');
        check(noReload.marker === marker, '预检拒绝流程页面发生刷新');
        const wsConnectedAfter = afterObs.wsFrames.filter((frame) => frame.type === 'ws.connected').at(-1);
        return {
          label: 'restore-preflight-rejected',
          database: kit.database.name,
          sessionId: kit.sessionId,
          approvalId,
          questionId,
          oldEpoch: kit.initialClaims.ep,
          oldSid: kit.initialClaims.sid,
          claimsBefore,
          claimsAfter,
          noReload,
          rejectResponse,
          restoreResponses,
          snapshots: { backup: backupSnapshot, afterSettle, afterReject: snapshotAfterReject, final: finalSnapshot },
          injected,
          wsConnectedAfter,
          observationRequests: obsRequests,
          browser: {
            marker: noReload.marker,
            loadedAt: noReload.loadedAt,
            noReload: noReload.marker === marker,
            requests: afterObs.requests,
            wsFrames: afterObs.wsFrames,
            wsCloses: afterObs.wsCloses,
            wsConnections: afterObs.wsConnections,
            restoreResponses: afterObs.restoreResponses,
            injectedFrames: afterObs.injectedFrames,
            phaseMarks: afterObs.phaseMarks,
            finalText: await page.bodyText(),
          },
          assertions: {
            realPreflightRejected422: true,
            epochAndSidUnchanged: true,
            settledReadonlyKept: true,
            staleFramesDidNotResurrect: true,
            zeroBusinessWrites: true,
            s22ValidEntryVisitAudit: preflightVisitSummary,
          },
        };
      } catch (error) {
        try {
          const audit = await loadVisitAudit(kit!.bundle.dbContext);
          await writeFile(path.join(evidenceDir, 'restore-preflight-failure-db.json'), JSON.stringify({
            message: error instanceof Error ? error.message : String(error), audit, preClickDialog,
          }, null, 2), 'utf8');
        } catch { /* 诊断落盘失败不掩盖原始错误 */ }
        throw error;
      } finally {
        if (page && browserContextId && protocol) {
          await protocol.send('Target.closeTarget', { targetId: page.targetId }).catch(() => undefined);
          await protocol.send('Target.disposeBrowserContext', { browserContextId }).catch(() => undefined);
        }
        await vite?.close().catch(() => undefined);
        await kit?.close().catch(() => undefined);
        await webdav.close().catch(() => undefined);
      }
    };

    const runUnauthorizedScenario = async () => {
      const projectPath = path.join(tempRoot, 'unauthorized-project');
      await mkdir(projectPath, { recursive: true });
      let kit: Awaited<ReturnType<typeof startHubKit>> | undefined;
      let vite: ViteDevServer | undefined;
      let browserContextId: string | undefined;
      let page: OpenedPage | undefined;
      try {
        kit = await startHubKit({
          label: 'unauthorized', projectPath, sessionTitle: 'S23无权会话', messageText: 'S23 无权验证',
        });
        const approvalReq = randomUUID();
        const commandText = 'echo s23-unauthorized-check';
        const questionReq = randomUUID();
        const questionTitle = 'S23无权提问';
        kit.sendApproval(approvalReq, commandText);
        kit.sendQuestion(questionReq, questionTitle);
        await kit.waitPending(2);
        const approvalId = await kit.approvalIdFor(approvalReq);
        const questionId = await kit.questionIdFor(questionReq);
        const approvalIds = [approvalId];
        const questionIds = [questionId];
        const approvalStatus = async (id: string) => (await kit!.bundle.dbContext.query<{ status: string }>(
          'SELECT status::text AS status FROM code_approvals WHERE id = $1::uuid', [id]))[0]?.status;
        const questionStatus = async (id: string) => (await kit!.bundle.dbContext.query<{ status: string }>(
          'SELECT status::text AS status FROM code_questions WHERE id = $1::uuid', [id]))[0]?.status;
        const beforeHoldSnapshot = await kit.snapshotDb(approvalIds, questionIds, kit.ownerId);

        // 提前创建真实家人账号，用于撤权后的真实无权身份。
        const inviteRes = await kit.hubCall<{ code: string }>('POST', '/api/v1/family/invites', {}, kit.ownerToken);
        check(inviteRes.status === 201 && inviteRes.json.data?.code, `创建邀请码失败: ${inviteRes.status}`);
        const familyUsername = `s23_family_${randomUUID().slice(0, 8)}`;
        const testFamilyPassword = `Test-Family-${randomUUID()}`;
        const joinRes = await kit.hubCall<AuthData>('POST', '/api/v1/auth/join-invite', {
          inviteCode: inviteRes.json.data.code, username: familyUsername, password: testFamilyPassword,
          displayName: 'S23家人', deviceType: 'web', deviceLabel: 'S23 Web',
        });
        check((joinRes.status === 201 || joinRes.status === 200) && joinRes.json.data?.user?.role === 'family',
          `家人加入失败: ${joinRes.status}`);
        const familyAuth = joinRes.json.data!;

        const proxy = await startWebProxy({
          '/api': { target: kit.hubUrl, changeOrigin: true },
          '/ws': { target: kit.hubUrl.replace(/^http/, 'ws'), ws: true },
        });
        vite = proxy.vite;
        const webUrl = proxy.webUrl;
        const marker = randomUUID();
        const context = await protocol!.send<{ browserContextId: string }>('Target.createBrowserContext');
        browserContextId = context.browserContextId;
        page = await openPage(browserContextId, buildInjection({ marker }), `${webUrl}/chat`, {
          apiBase: '', auth: kit.ownerAuth, serviceGeneration: 0,
        });
        const ui = makeUi(page);
        await ui.waitMain();
        await until(async () => (await page!.browserState()).wsFrames.some((frame) => frame.type === 'ws.connected' &&
          frame.dataEpoch === kit!.initialClaims.ep), Boolean, '无权初始 WS 握手');

        await ui.clickBell();
        await ui.waitInboxOpen();
        await ui.waitInboxFresh();
        await ui.clickInboxRow(rowPattern('待审批', 'S23无权会话'));
        await ui.waitText(commandText, '无权审批原卡');
        // S22：主人有效点击收件箱行进入活动审批原卡触发合法访问链；先收尾并确认未结清原卡，再进入撤权/家人禁止流程。
        await waitVisitChainSettled(() => page!.browserState(), '无权流程前序合法访问链收尾');
        check(await approvalStatus(approvalId) === 'pending' && await questionStatus(questionId) === 'pending',
          '合法访问标读不得结清审批/提问原卡');
        const revokeVisitBaseline = await visitDbStateOf(kit.bundle.dbContext);
        const revokeRequestBaseline = (await page!.browserState()).requests.length;
        const oldSocketIndex = await page.evaluate<number>('window.__s23.sockets.length - 1');
        const oldHandlerCaptured = await page.evaluate<boolean>(`window.__s23CaptureOldHandler(${oldSocketIndex})`);
        check(oldHandlerCaptured, '未捕获旧 WS 回调');

        // 挂起原卡决定请求（尚未发送/未提交）。
        const holdId = await page.evaluate<number>(`window.__s23HoldNext({ method: 'POST', path: '/decision', before: true })`);
        await until(() => page!.evaluate<boolean>(`window.__s23ClickText('button', '批准执行|本次同意')`),
          Boolean, '点击批准触发挂起决定请求');
        await until(async () => (await page!.browserState()).heldRequests.some((item) =>
          item.id === holdId && item.mode === 'before'), Boolean, '决定请求挂起未发送');
        const heldRecord = (await page.browserState()).heldRequests.find((item) => item.id === holdId);
        check(await approvalStatus(approvalId) === 'pending', '决定请求挂起期间原卡已提交');

        // 真实撤权：通过产品登出接口吊销主人当前会话。
        const logoutAt = Date.now();
        const logoutRes = await kit.hubCall('POST', '/api/v1/auth/logout', { refreshToken: kit.ownerAuth.refreshToken });
        check(logoutRes.status === 200, `真实吊销失败: ${logoutRes.status}`);
        const snapshotAfterRevoke = await kit.snapshotDb(approvalIds, questionIds, kit.ownerId);
        const ownerSessionsAfterRevoke = snapshotAfterRevoke.sessions as { active?: number; revoked?: number };
        check((ownerSessionsAfterRevoke?.active ?? 1) === 0 && (ownerSessionsAfterRevoke?.revoked ?? 0) >= 1,
          '真实吊销后旧会话仍活跃');

        // 放行挂起决定请求，触发真实授权门 401。
        const releaseResult = await page.evaluate<{ id: number; mode: string; releasedAt: number } | null>(
          `window.__s23ReleaseHold(${holdId})`);
        await until(async () => (await page!.browserState()).requests.some((request) =>
          request.holdId === holdId && request.status === 401), Boolean, '放行决定请求真实 401', 15_000);
        await ui.waitLoginForm();
        const afterReleaseState = await page.browserState();
        const heldEntry = afterReleaseState.requests.find((request) => request.holdId === holdId);
        const heldReceipt = afterReleaseState.heldRequests.find((item) => item.id === holdId);
        check(heldEntry?.status === 401, `放行决定请求未触发真实 401: ${JSON.stringify(heldEntry)}`);
        check(Boolean(heldReceipt?.sentAt && heldReceipt?.releasedAt &&
          Number(heldReceipt.releasedAt) >= Number(heldReceipt.sentAt)), '决定请求未在撤权后发送');
        check(await approvalStatus(approvalId) === 'pending', '无权决定请求提交了原卡');
        const textAfter401 = await page.bodyText();
        check(!textAfter401.includes(commandText) && !textAfter401.includes(questionTitle), '401 后旧原卡内容仍在页面');

        const oldFrameInjected = await page.evaluate<boolean>(
          `window.__s23InvokeOldHandler(${oldSocketIndex}, ${JSON.stringify({
            type: 'code.approval.requested', timestamp: new Date().toISOString(),
            payload: { approval: { id: approvalId, cardClass: 'active', codeSessionId: kit.sessionId,
              commandText: 'S23无权迟到审批', status: 'pending', actionType: 'terminal_exec',
              createdAt: new Date().toISOString() } },
          })})`);
        check(oldFrameInjected, '旧回调迟到帧未注入');
        await delay(150);
        check(!(await page.bodyText()).includes('S23无权迟到审批'), '旧回调迟到帧进入无权身份页面');

        // 换到真实无权身份：通过登录表单以家人账号登录。
        await page.evaluate(`window.__s23SetInput('例如：owner', ${JSON.stringify(familyUsername)})`);
        await page.evaluate(`window.__s23SetInput('输入密码', ${JSON.stringify(testFamilyPassword)})`);
        await page.evaluate(`document.querySelector('button[type="submit"]').click()`);
        await until(() => page!.evaluate<boolean>(`!document.querySelector('input[placeholder="例如：owner"]')`),
          Boolean, '家人真实登录离开登录页', 30_000);
        await until(async () => (await page!.browserState()).wsFrames.some((frame) =>
          frame.type === 'ws.connected' && frame.sid), Boolean, '家人 WS 握手', 20_000);
        const familyClaims = await page.evaluate<{ sid: string | null; ep: string | null } | null>('window.__s23TokenClaims()');
        check(familyClaims?.sid && familyClaims.sid !== kit.initialClaims.sid, '家人未取得新会话 sid');
        const familyText = await page.bodyText();
        check(!familyText.includes(commandText) && !familyText.includes(questionTitle), '无权身份页面出现旧主人内容');
        const familyBell = await page.evaluate<boolean>(
          `Boolean(document.querySelector('button[aria-label^="打开「需要你」"]'))`);
        check(!familyBell, '家人身份仍显示主人收件箱入口');

        // 家人真实令牌请求主人原卡读取接口 → 真实 403。
        const family403 = await page.evaluate<{ status: number; code: string | null; hasBody: boolean }>(
          `(async () => { const state = await window.__s23ReadCurrentSession();` +
          ` const token = state && state.session ? state.session.accessToken : null;` +
          ` const res = await fetch('/api/v1/code/approvals?sessionId=${kit.sessionId}', {` +
          ` headers: { ...(token ? { Authorization: 'Bearer ' + token } : {}), 'x-nbot-attention-protocol': '1' } });` +
          ` let json = null; try { json = await res.json(); } catch {}` +
          ` return { status: res.status, code: json && json.error ? json.error.code : null, hasBody: Boolean(json && json.data) }; })()`);
        check(family403.status === 403 && family403.code === 'FORBIDDEN' && !family403.hasBody,
          `家人原卡请求未触发真实 403: ${JSON.stringify(family403)}`);
        await delay(200);
        const finalSnapshot = await kit.snapshotDb(approvalIds, questionIds, kit.ownerId);
        const finalText = await page.bodyText();
        check(!finalText.includes(commandText) && !finalText.includes(questionTitle), '403 后旧内容回流无权身份页面');
        check(await approvalStatus(approvalId) === 'pending' && await questionStatus(questionId) === 'pending',
          '无权流程改动了原卡状态');
        // S22：撤权与家人流程以合法访问收尾基线为比较：零新增访问/批次/临时引用与零新增 /visits* 请求。
        const afterRevokeVisitState = await visitDbStateOf(kit.bundle.dbContext);
        check(JSON.stringify(afterRevokeVisitState) === JSON.stringify(revokeVisitBaseline),
          `撤权/家人流程新增了访问/批次/临时引用: ${JSON.stringify({ baseline: revokeVisitBaseline, now: afterRevokeVisitState })}`);
        const finalState = await page.browserState();
        const afterRevokeRequests = finalState.requests.slice(revokeRequestBaseline);
        check(!afterRevokeRequests.some(isVisitPathOf),
          `撤权/家人流程出现 /visits* 请求: ${JSON.stringify(visitRequestSummaryOf(afterRevokeRequests))}`);
        const unauthorizedVisitAudit = await loadVisitAudit(kit.bundle.dbContext);
        const unauthorizedVisitSummary = assertS22VisitAudit({
          label: 'unauthorized', requests: finalState.requests.slice(0, revokeRequestBaseline),
          audit: unauthorizedVisitAudit, allowedSessionIds: [kit.sessionId], expectVisits: true,
        });
        const noReload = await page.evaluate<{ marker: string; loadedAt: number }>(
          '({ marker: window.__s23.marker, loadedAt: window.__s23.loadedAt })');
        check(noReload.marker === marker, '无权流程页面发生刷新');
        const familyLoginToken = await page.evaluate<string | null>(
          `window.__s23ReadCurrentSession().then((s) => s && s.session ? s.session.accessToken : null)`);
        check(Boolean(familyLoginToken), '家人登录后未取得当前会话令牌');
        const familyTag = tokenTag(familyLoginToken!);
        const familyApprovalsRequests = finalState.requests.filter((request) =>
          request.path === '/api/v1/code/approvals' && request.authTag === familyTag);
        check(familyApprovalsRequests.some((request) => request.status === 403), '未记录家人真实 403 请求');
        return {
          label: 'unauthorized',
          database: kit.database.name,
          sessionId: kit.sessionId,
          approvalId,
          questionId,
          oldEpoch: kit.initialClaims.ep,
          oldSid: kit.initialClaims.sid,
          familySid: familyClaims.sid,
          familyUserId: familyAuth.user.id,
          held: {
            ...heldRecord,
            sentAt: heldReceipt?.sentAt ?? null,
            releasedAt: heldReceipt?.releasedAt ?? null,
            status: heldEntry?.status ?? null,
            errorCode: heldReceipt?.errorCode ?? null,
            releaseResult,
          },
          revoke: { at: logoutAt, status: logoutRes.status, ownerSessions: ownerSessionsAfterRevoke },
          family403,
          noReload,
          snapshots: { beforeHold: beforeHoldSnapshot, afterRevoke: snapshotAfterRevoke, final: finalSnapshot },
          browser: {
            marker: noReload.marker,
            loadedAt: noReload.loadedAt,
            noReload: noReload.marker === marker,
            requests: finalState.requests,
            wsFrames: finalState.wsFrames,
            wsCloses: finalState.wsCloses,
            wsConnections: finalState.wsConnections,
            heldRequests: finalState.heldRequests,
            injectedFrames: finalState.injectedFrames,
            finalText,
          },
          assertions: {
            heldDecisionNotCommitted: true,
            real401OnRelease: true,
            real403ForFamily: true,
            zeroOldContentOrCounts: true,
            zeroNewVisitsAfterRevoke: true,
            s22ValidEntryVisitAudit: unauthorizedVisitSummary,
          },
        };
      } finally {
        if (page && browserContextId && protocol) {
          await protocol.send('Target.closeTarget', { targetId: page.targetId }).catch(() => undefined);
          await protocol.send('Target.disposeBrowserContext', { browserContextId }).catch(() => undefined);
        }
        await vite?.close().catch(() => undefined);
        await kit?.close().catch(() => undefined);
      }
    };

    const runDualServiceScenario = async () => {
      let preBClickDialog: unknown = null;
      const projectPathA = path.join(tempRoot, 'dual-project-a');
      const projectPathB = path.join(tempRoot, 'dual-project-b');
      await mkdir(projectPathA, { recursive: true });
      await mkdir(projectPathB, { recursive: true });
      let kitA: Awaited<ReturnType<typeof startHubKit>> | undefined;
      let kitB: Awaited<ReturnType<typeof startHubKit>> | undefined;
      let vite: ViteDevServer | undefined;
      let browserContextId: string | undefined;
      let tab1: OpenedPage | undefined;
      let tab2: OpenedPage | undefined;
      try {
        kitA = await startHubKit({
          label: 'dual-a', projectPath: projectPathA, sessionTitle: 'S23 A服务会话', messageText: 'S23 A服务消息',
        });
        kitB = await startHubKit({
          label: 'dual-b', projectPath: projectPathB, sessionTitle: 'S23 B服务会话', messageText: 'S23 B服务消息',
        });
        const aApprovalReq = randomUUID();
        const aCommand = 'echo s23-dual-a-approval';
        const aQuestionReq = randomUUID();
        const aQuestionTitle = 'S23 A服务提问';
        kitA.sendApproval(aApprovalReq, aCommand);
        kitA.sendQuestion(aQuestionReq, aQuestionTitle);
        await kitA.waitPending(2);
        const aApprovalId = await kitA.approvalIdFor(aApprovalReq);
        const aQuestionId = await kitA.questionIdFor(aQuestionReq);
        const bApprovalReq = randomUUID();
        const bCommand = 'echo s23-dual-b-approval';
        const bQuestionReq = randomUUID();
        const bQuestionTitle = 'S23 B服务提问';
        kitB.sendApproval(bApprovalReq, bCommand);
        kitB.sendQuestion(bQuestionReq, bQuestionTitle);
        await kitB.waitPending(2);
        const bApprovalId = await kitB.approvalIdFor(bApprovalReq);
        const bQuestionId = await kitB.questionIdFor(bQuestionReq);

        const proxy = await startWebProxy({
          '/svc-a': {
            target: kitA.hubUrl, changeOrigin: true,
            rewrite: (requestPath: string) => requestPath.replace(/^\/svc-a/, ''), ws: true,
          },
          '/svc-b': {
            target: kitB.hubUrl, changeOrigin: true,
            rewrite: (requestPath: string) => requestPath.replace(/^\/svc-b/, ''), ws: true,
          },
        });
        vite = proxy.vite;
        const webUrl = proxy.webUrl;
        const baseA = `${webUrl}/svc-a`;
        const baseB = `${webUrl}/svc-b`;
        const unreachableBase = 'http://127.0.0.1:1';
        const context = await protocol!.send<{ browserContextId: string }>('Target.createBrowserContext');
        browserContextId = context.browserContextId;

        // 第二标签页先打开在登录页（无会话），用于真实跨标签改地址触发 storage 事件。
        tab2 = await openPage(browserContextId, buildInjection({ marker: randomUUID() }), `${webUrl}/`);
        const ui2 = makeUi(tab2);
        await ui2.waitLoginForm();
        await until(() => tab2!.evaluate<boolean>(`window.__s23ClickText('button', '配置云端中枢地址')`),
          Boolean, 'tab2 展开中枢地址配置');

        // 第一标签页登录服务 A（同源路径代理，双服务真实隔离端点）。
        const marker = randomUUID();
        tab1 = await openPage(browserContextId, buildInjection({ marker, apiBase: baseA }), `${webUrl}/chat`, {
          apiBase: baseA, auth: kitA.ownerAuth, serviceGeneration: 0,
        });
        const ui1 = makeUi(tab1);
        await ui1.waitMain();
        await until(async () => (await tab1!.browserState()).wsFrames.some((frame) =>
          frame.type === 'ws.connected' && frame.service === 'A' && frame.dataEpoch === kitA!.initialClaims.ep),
        Boolean, 'A服务初始 WS 握手');

        // 在服务 A 真实结清审批，留下同 UUID 旧结清记忆。
        await ui1.clickBell();
        await ui1.waitInboxOpen();
        await ui1.waitInboxFresh();
        await ui1.clickInboxRow(rowPattern('待审批', 'S23 A服务会话'));
        await ui1.waitText(aCommand, 'A服务审批原卡');
        // S22：服务 A 有效点击收件箱行触发合法访问链；先收尾并以此刻为基线核对切服后 A 服务零新增访问。
        await waitVisitChainSettled(() => tab1!.browserState(), 'A服务审批原卡访问链收尾');
        const aVisitBaseline = await visitDbStateOf(kitA.bundle.dbContext);
        await until(() => tab1!.evaluate<boolean>(`window.__s23ClickText('button', '批准执行|本次同意')`), Boolean, 'A服务点击批准');
        await until(async () => (await kitA!.bundle.dbContext.query<{ status: string }>(
          'SELECT status::text AS status FROM code_approvals WHERE id = $1::uuid', [aApprovalId]))[0]?.status === 'approved',
        Boolean, 'A服务审批真实落库');
        await until(() => tab1!.evaluate<boolean>(`Boolean(document.querySelector('article[aria-label="历史审批（只读）"]'))`),
          Boolean, 'A服务历史只读卡');
        const oldAIndex = await tab1.evaluate<number>('window.__s23.sockets.length - 1');
        const oldACaptured = await tab1.evaluate<boolean>(`window.__s23CaptureOldHandler(${oldAIndex})`);
        check(oldACaptured, '未捕获A服务旧回调');
        const oldAHoldId = await tab1.evaluate<number>(
          `window.__s23HoldNext({ method: 'GET', path: '/api/v1/code/attention/counts', mode: 'after' })`);
        await ui1.clickBell();
        await ui1.waitInboxOpen();
        await until(() => tab1!.evaluate<boolean>(`window.__s23ClickText('button', '刷新')`), Boolean, 'A服务收件箱刷新');
        await until(async () => (await tab1!.browserState()).heldRequests.some((item) =>
          item.id === oldAHoldId && item.status === 200), Boolean, 'A服务旧 HTTP 回执挂起');
        await tab1.screenshot('dual-A-before-switch.png');
        const aRequestsBeforeSwitch = (await tab1.browserState()).requests.filter((request) => request.service === 'A').length;

        // 状态 1：跨标签 storage 事件从 A 切到 B（A 仍在线，B 未确认）。
        await tab2.evaluate(`window.__s23SetByLabel('云端中枢地址', ${JSON.stringify(baseB)})`);
        await until(() => tab2!.evaluate<boolean>(`window.__s23ClickText('button', '应用地址')`), Boolean, 'tab2 应用B地址');
        await ui1.waitLoginForm();
        await until(() => tab1!.evaluate<boolean>(`(async () => (await window.__s23TokenClaims()) === null)()`), Boolean, 'tab1 旧会话已清除');
        const oldARelease = await tab1.evaluate<{ id: number; mode: string; releasedAt: number } | null>(
          `window.__s23ReleaseHold(${oldAHoldId})`);
        check(oldARelease?.mode === 'after', 'A服务旧回执未按预期放行');
        const lateApprovalDto = {
          id: randomUUID(), cardClass: 'active', codeSessionId: kitA.sessionId, sessionTitle: 'S23 A服务会话',
          projectName: 'S23 隔离项目', agentId: 'codex', workerReqId: randomUUID(), actionType: 'terminal_exec',
          targetPath: 'src/s23-a-late.ts', commandText: 'S23 A服务迟到审批', status: 'pending', scope: 'inside',
          createdAt: new Date().toISOString(),
        };
        const lateQuestionDto = {
          id: randomUUID(), cardClass: 'active', codeSessionId: kitA.sessionId, reqId: randomUUID(),
          title: 'S23 A服务迟到提问', questions: [{ id: 'confirm', title: '是否继续？', required: true, multiple: false,
            allowCustom: false, options: [{ id: 'yes', label: '继续' }] }], responseMode: 'blocking', status: 'pending',
          createdAt: new Date().toISOString(), closedReason: null, answers: null,
        };
        const lateInjected = await tab1.evaluate<{ approval: boolean; question: boolean; resolved: boolean }>(`({
          approval: window.__s23InvokeOldHandler(${oldAIndex}, ${JSON.stringify({ type: 'code.approval.requested',
            timestamp: new Date().toISOString(), payload: { approval: lateApprovalDto } })}),
          question: window.__s23InvokeOldHandler(${oldAIndex}, ${JSON.stringify({ type: 'code.question.requested',
            timestamp: new Date().toISOString(), payload: lateQuestionDto })}),
          resolved: window.__s23InvokeOldHandler(${oldAIndex}, ${JSON.stringify({ type: 'code.approval.resolved',
            timestamp: new Date().toISOString(), payload: { approvalId: aApprovalId, codeSessionId: kitA.sessionId, status: 'approved' } })}),
        })`);
        check(lateInjected.approval && lateInjected.question && lateInjected.resolved, 'A服务旧回调迟到帧未注入');
        // 旧服务 A 仍在线：真实 worker 继续发出新原卡事件。
        const lateAReq = randomUUID();
        const lateAQuestionReq = randomUUID();
        kitA.sendApproval(lateAReq, 'echo s23-dual-a-late-real');
        kitA.sendQuestion(lateAQuestionReq, 'S23 A服务真实迟到提问');
        await delay(300);
        const aOnline = await kitA.hubCall<{ counts: { pendingCount: number } }>(
          'GET', '/api/v1/code/attention?limit=100', undefined, kitA.ownerToken);
        check(aOnline.status === 200 && (aOnline.json.data?.counts.pendingCount ?? 0) >= 2, 'A服务仍在线但未产生迟到待办');
        const tab1AfterLate = await tab1.browserState();
        const tab1TextLate = await tab1.bodyText();
        check(!tab1TextLate.includes('S23 A服务迟到审批') && !tab1TextLate.includes('S23 A服务迟到提问') &&
          !tab1TextLate.includes(aCommand), 'A服务迟到帧或旧内容进入切换后页面');
        check(tab1AfterLate.wsCloses.some((close) => close.service === 'A'), 'A服务旧 WS 未关闭');
        const bBeforeLoginRequests = tab1AfterLate.requests.filter((request) => request.service === 'B');
        check(bBeforeLoginRequests.length > 0 && bBeforeLoginRequests.every((request) => request.authTag === null),
          '切到B服务时携带了旧服务凭据');
        check(tab1AfterLate.requests.filter((request) => request.service === 'A').length === aRequestsBeforeSwitch,
          '切到B服务后仍向A服务发起请求');
        await tab1.screenshot('dual-login-form-B.png');

        // 状态 2：同页通过地址表单切到不可达目标，旧凭据不随新地址发送、登录失败。
        await tab1.evaluate(`window.__s23SetByLabel('云端中枢地址', ${JSON.stringify(unreachableBase)})`);
        await until(() => tab1!.evaluate<boolean>(`window.__s23ClickText('button', '应用地址')`), Boolean, 'tab1 应用不可达地址');
        await until(async () => (await tab1!.browserState()).requests.some((request) =>
          request.error && request.service === 'unreachable' && request.path === '/api/v1/auth/status'),
        Boolean, '不可达目标探测失败', 10_000);
        await tab1.evaluate(`window.__s23SetInput('例如：owner', ${JSON.stringify(kitA.ownerUsername)})`);
        await tab1.evaluate(`window.__s23SetInput('输入密码', ${JSON.stringify(kitA.ownerPassword)})`);
        await until(() => tab1!.evaluate<boolean>(`window.__s23ClickText('button', '登录 NBot')`), Boolean, '不可达目标点击登录');
        await until(async () => (await tab1!.browserState()).requests.some((request) =>
          request.error && request.service === 'unreachable' && request.path === '/api/v1/auth/login'),
        Boolean, '不可达目标登录失败', 15_000);
        await until(() => tab1!.evaluate<boolean>(
          `Boolean([...document.querySelectorAll('[role="alert"]')].find((node) => (node.textContent || '').includes('网络不太顺畅')))`),
        Boolean, '不可达目标错误提示');
        const unreachableState = await tab1.browserState();
        const unreachableRequests = unreachableState.requests.filter((request) =>
          request.service === 'unreachable' && request.error);
        check(unreachableRequests.length >= 2 && unreachableRequests.every((request) => request.authTag === null),
          `不可达目标携带了旧服务凭据: ${JSON.stringify(unreachableRequests)}`);
        check(!(await tab1.bodyText()).includes(aCommand), '不可达状态旧内容回流');
        await tab1.screenshot('dual-unreachable.png');

        // 状态 3：跨标签 storage 事件切回可达的新服务 B 并以 B 自身凭据登录确认。
        await tab2.evaluate(`window.__s23SetByLabel('云端中枢地址', ${JSON.stringify(baseB)})`);
        await until(() => tab2!.evaluate<boolean>(`window.__s23ClickText('button', '应用地址')`), Boolean, 'tab2 再次应用B地址');
        await until(async () => (await tab1!.evaluate<string>(
          `document.querySelector('[aria-label="云端中枢地址"]')?.value || ''`)) === baseB, Boolean, 'tab1 收到B地址storage事件');
        await until(async () => {
          const state = await tab1!.evaluate<{ selection: { apiBase: string } | null } | null>(
            `window.__s23ReadCurrentSession(${JSON.stringify(baseB)})`);
          return state?.selection?.apiBase === baseB;
        }, Boolean, 'tab1 持久服务选择已提交到B');
        await delay(250);
        await tab1.evaluate(`window.__s23SetInput('例如：owner', ${JSON.stringify(kitB.ownerUsername)})`);
        await tab1.evaluate(`window.__s23SetInput('输入密码', ${JSON.stringify(kitB.ownerPassword)})`);
        await until(() => tab1!.evaluate<boolean>(`window.__s23ClickText('button', '登录 NBot')`), Boolean, 'B服务点击登录');
        await ui1.waitMain();
        await until(async () => (await tab1!.browserState()).wsFrames.some((frame) =>
          frame.type === 'ws.connected' && frame.service === 'B' && frame.dataEpoch === kitB!.initialClaims.ep),
        Boolean, 'B服务确认握手', 30_000);
        const bClaims = await tab1.evaluate<{ sid: string | null; ep: string | null } | null>('window.__s23TokenClaims()');
        check(bClaims?.sid && bClaims.ep === kitB.initialClaims.ep && bClaims.sid !== kitA.initialClaims.sid,
          'B服务新会话声明不符');
        const bLoginToken = await tab1.evaluate<string | null>(
          `window.__s23ReadCurrentSession(${JSON.stringify(baseB)}).then((s) => s && s.session ? s.session.accessToken : null)`);
        check(Boolean(bLoginToken), 'B服务登录后未取得当前会话令牌');
        const tokenTagA = tokenTag(kitA.ownerToken);
        const tokenTagB = tokenTag(bLoginToken!);
        check(tokenTagA !== tokenTagB, 'A/B服务令牌指纹不应相同');
        const stateAfterBLogin = await tab1.browserState();
        const bLoginRequests = stateAfterBLogin.requests.filter((request) => request.service === 'B' &&
          (request.path.endsWith('/api/v1/auth/login') || request.path.endsWith('/api/v1/auth/status')));
        check(bLoginRequests.length > 0 && bLoginRequests.every((request) => request.authTag === null),
          `B登录前请求携带了旧凭据: ${JSON.stringify(bLoginRequests)}`);
        const bAuthedRequests = stateAfterBLogin.requests.filter((request) => request.service === 'B' &&
          request.authTag !== null && request.authTag !== undefined);
        check(bAuthedRequests.length > 0 && bAuthedRequests.every((request) => request.authTag === tokenTagB),
          'B登录后请求未使用B自身凭据');
        check(stateAfterBLogin.requests.filter((request) => request.service === 'B')
          .every((request) => request.authTag !== tokenTagA), 'A服务凭据被发往B服务');
        const aRequestsAtBLogin = stateAfterBLogin.requests.filter((request) => request.service === 'A').length;
        check(aRequestsAtBLogin === aRequestsBeforeSwitch, 'B确认前仍向A服务发起请求');
        const lateAfterB = await tab1.evaluate<boolean>(
          `window.__s23InvokeOldHandler(${oldAIndex}, ${JSON.stringify({
            type: 'code.approval.requested', timestamp: new Date().toISOString(),
            payload: { approval: lateApprovalDto },
          })})`);
        check(lateAfterB, 'B确认后旧A回调未注入');
        await delay(150);
        const bText = await tab1.bodyText();
        check(!bText.includes(aCommand) && !bText.includes(aQuestionTitle) && !bText.includes('S23 A服务迟到审批'),
          'B确认后A服务内容回流');

        // 新服务合法待办与实时事件正常呈现。
        // S22：B 登录后的默认会话自动访问先收尾，再打开收件箱，确保首屏来自提交后的新版本（避免点击落在提交前的旧页数据上）。
        await waitVisitChainSettled(() => tab1!.browserState(), 'B服务登录后自动访问链收尾');
        await ui1.clickBell();
        await ui1.waitInboxOpen();
        await until(() => tab1!.evaluate<boolean>(
          `Boolean([...document.querySelectorAll('dialog[aria-label="需要你"] li button')].find((b) => /待审批/.test(b.textContent || '')))`),
        Boolean, 'B待审批行');
        await until(() => tab1!.evaluate<boolean>(
          `Boolean([...document.querySelectorAll('dialog[aria-label="需要你"] li button')].find((b) => /待回答/.test(b.textContent || '')))`),
        Boolean, 'B待回答行');
        const inboxBText = await tab1.bodyText();
        check(inboxBText.includes('2 条待处理'), 'B收件箱待处理计数不符');
        check(!inboxBText.includes(aQuestionTitle), 'B收件箱出现A服务提问');
        await tab1.screenshot('dual-B-confirmed.png');

        // 处理 B 的普通审批与精确提问，验证写只落到当前归属 B。
        preBClickDialog = await tab1.evaluate<unknown>(
          `({ rows: [...document.querySelectorAll('dialog[aria-label="需要你"] li')].map((li) => (li.textContent || '').replace(/\\s+/g, ' ').slice(0, 160)),` +
          ` requests: window.__s23.requests.length, loading: (() => { const d = document.querySelector('dialog[aria-label="需要你"]');` +
          ` const b = d && [...d.querySelectorAll('button')].find((x) => (x.textContent || '').trim() === '刷新'); return b ? b.disabled : null; })() })`);
        await ui1.clickInboxRow(rowPattern('待审批', 'S23 B服务会话'));
        await ui1.waitText(bCommand, 'B普通入口审批命令');
        // S22：服务 B 有效点击收件箱行触发合法访问链；先收尾并核对未结清审批原卡。
        await waitVisitChainSettled(() => tab1!.browserState(), 'B服务普通入口审批原卡访问链收尾');
        check((await kitB!.bundle.dbContext.query<{ status: string }>(
          'SELECT status::text AS status FROM code_approvals WHERE id = $1::uuid', [bApprovalId]))[0]?.status === 'pending',
        'B服务合法访问标读不得结清审批原卡');
        await until(() => tab1!.evaluate<boolean>(`window.__s23ClickText('button', '批准执行|本次同意')`), Boolean, 'B普通入口批准');
        await until(async () => (await kitB!.bundle.dbContext.query<{ status: string }>(
          'SELECT status::text AS status FROM code_approvals WHERE id = $1::uuid', [bApprovalId]))[0]?.status === 'approved',
        Boolean, 'B审批真实落库');
        await ui1.clickBell();
        await ui1.waitInboxOpen();
        await ui1.waitInboxFresh();
        await ui1.clickInboxRow(`^待回答`);
        await ui1.waitText(bQuestionTitle, 'B精确入口提问');
        await waitVisitChainSettled(() => tab1!.browserState(), 'B服务精确入口提问原卡访问链收尾');
        await ui1.chooseContinueOption();
        await until(() => tab1!.evaluate<boolean>(`window.__s23ClickText('button', '提交回答')`), Boolean, 'B精确入口提交回答');
        await until(async () => (await kitB!.bundle.dbContext.query<{ status: string }>(
          'SELECT status::text AS status FROM code_questions WHERE id = $1::uuid', [bQuestionId]))[0]?.status === 'answered',
        Boolean, 'B提问真实落库');
        await tab1.screenshot('dual-B-processed.png');

        // 新服务确认后的合法实时事件（真实 worker 帧经 B Hub 广播）正常呈现并可处理。
        const bLiveQuestionReq = randomUUID();
        const bLiveQuestionTitle = 'S23 B服务实时提问';
        kitB.sendQuestion(bLiveQuestionReq, bLiveQuestionTitle);
        await until(() => tab1!.evaluate<boolean>(
          `(() => { const card = document.querySelector('section[aria-label="助手提问"]'); return Boolean(card && (card.textContent || '').includes(${JSON.stringify(bLiveQuestionTitle)})); })()`),
        Boolean, 'B服务确认后合法实时事件呈现', 15_000);
        const bLiveQuestionId = await kitB.questionIdFor(bLiveQuestionReq);
        await ui1.chooseContinueOption();
        await until(() => tab1!.evaluate<boolean>(`window.__s23ClickText('button', '提交回答')`), Boolean, 'B实时事件提交回答');
        await until(async () => (await kitB!.bundle.dbContext.query<{ status: string }>(
          'SELECT status::text AS status FROM code_questions WHERE id = $1::uuid', [bLiveQuestionId]))[0]?.status === 'answered',
        Boolean, 'B实时事件提问真实落库');
        await tab1.screenshot('dual-B-live-event.png');

        // S22：实时提问处理后再确认最近的访问链已收尾，再做最终基线与审计比较。
        await waitVisitChainSettled(() => tab1!.browserState(), '双服务最终访问链收尾');
        const finalState = await tab1.browserState();
        const finalText = await tab1.bodyText();
        check(!finalText.includes(aCommand) && !finalText.includes('S23 A服务迟到审批'), '最终页面出现A服务内容');
        const aRequestsFinal = finalState.requests.filter((request) => request.service === 'A').length;
        check(aRequestsFinal === aRequestsBeforeSwitch, '切换到B后仍向A服务发起请求');
        const decisionRequestsB = finalState.requests.filter((request) => request.service === 'B' &&
          request.method === 'POST' && request.path.endsWith('/decision'));
        check(decisionRequestsB.length >= 1 && decisionRequestsB.every((request) => request.authTag === tokenTagB),
          'B决定请求归属不符');
        check(finalState.requests.filter((request) => request.service === 'B')
          .every((request) => request.authTag !== tokenTagA), 'B服务出现A凭据');
        const lateAApprovalId = await kitA.approvalIdFor(lateAReq);
        const lateAQuestionId = await kitA.questionIdFor(lateAQuestionReq);
        const snapA = await kitA.snapshotDb([aApprovalId, lateAApprovalId], [aQuestionId, lateAQuestionId], kitA.ownerId);
        const snapB = await kitB.snapshotDb([bApprovalId], [bQuestionId, bLiveQuestionId], kitB.ownerId);
        // S22：切到 B 后 A 服务以合法访问收尾基线比较零新增；B 服务合法进入的访问链按网络与数据库逐项审计。
        const aVisitStateFinal = await visitDbStateOf(kitA.bundle.dbContext);
        check(JSON.stringify(aVisitStateFinal) === JSON.stringify(aVisitBaseline),
          `切到B服务后A服务访问库发生变化: ${JSON.stringify({ baseline: aVisitBaseline, now: aVisitStateFinal })}`);
        const aVisitAudit = await loadVisitAudit(kitA.bundle.dbContext);
        const aVisitSummary = assertS22VisitAudit({
          label: 'dual-service-A', requests: finalState.requests.filter((request) => request.service === 'A'),
          audit: aVisitAudit, allowedSessionIds: [kitA.sessionId], expectVisits: true,
        });
        const bVisitAudit = await loadVisitAudit(kitB.bundle.dbContext);
        const bVisitSummary = assertS22VisitAudit({
          label: 'dual-service-B', requests: finalState.requests.filter((request) => request.service === 'B'),
          audit: bVisitAudit, allowedSessionIds: [kitB.sessionId], expectVisits: true,
        });
        check((snapA.visits as { visits?: number } | undefined)?.visits === aVisitAudit.visits.length &&
          (snapB.visits as { visits?: number } | undefined)?.visits === bVisitAudit.visits.length,
        `双服务流程访问计数与审计不一致: ${JSON.stringify({ snapA: snapA.visits, snapB: snapB.visits })}`);
        const noReload = await tab1.evaluate<{ marker: string; loadedAt: number }>(
          '({ marker: window.__s23.marker, loadedAt: window.__s23.loadedAt })');
        check(noReload.marker === marker, '双服务切换流程页面发生刷新');
        return {
          label: 'dual-service',
          databases: { a: kitA.database.name, b: kitB.database.name },
          a: {
            base: baseA, sessionId: kitA.sessionId, approvalId: aApprovalId, questionId: aQuestionId,
            lateApprovalId: lateAApprovalId, lateQuestionId: lateAQuestionId,
            oldEpoch: kitA.initialClaims.ep, oldSid: kitA.initialClaims.sid, tokenTag: tokenTagA,
            snapshots: { final: snapA },
          },
          b: {
            base: baseB, sessionId: kitB.sessionId, approvalId: bApprovalId, questionId: bQuestionId,
            epoch: kitB.initialClaims.ep, sid: kitB.initialClaims.sid, tokenTag: tokenTagB,
            snapshots: { final: snapB },
          },
          switch: {
            crossTabStorage: true,
            samePageUnreachable: true,
            newServiceConfirmed: true,
            oldAHoldId,
            oldARelease,
            oldARequestsBeforeSwitch: aRequestsBeforeSwitch,
            aRequestsFinal,
            unreachableRequests,
            bClaims,
            noReload,
            oldLateInjected: lateInjected,
            lateAfterB,
            liveEvent: { questionId: bLiveQuestionId, title: bLiveQuestionTitle, observed: true },
          },
          browser: {
            marker: noReload.marker,
            loadedAt: noReload.loadedAt,
            noReload: noReload.marker === marker,
            requests: finalState.requests,
            wsFrames: finalState.wsFrames,
            wsCloses: finalState.wsCloses,
            wsConnections: finalState.wsConnections,
            heldRequests: finalState.heldRequests,
            injectedFrames: finalState.injectedFrames,
            finalText,
          },
          assertions: {
            oldServiceFramesAndReceiptsIsolated: true,
            oldCredentialsNotSentToNewService: true,
            unreachableTargetSafe: true,
            newServiceConfirmedAndProcessed: true,
            zeroNewVisitsOnServiceAAfterSwitch: true,
            s22ValidEntryVisitAuditA: aVisitSummary,
            s22ValidEntryVisitAuditB: bVisitSummary,
          },
        };
      } catch (error) {
        try {
          const tab1State = tab1 ? await tab1.browserState().catch(() => null) : null;
          const auditA = kitA ? await loadVisitAudit(kitA.bundle.dbContext).catch(() => null) : null;
          const auditB = kitB ? await loadVisitAudit(kitB.bundle.dbContext).catch(() => null) : null;
          await writeFile(path.join(evidenceDir, 'dual-service-failure-db.json'), JSON.stringify({
            message: error instanceof Error ? error.message : String(error), auditA, auditB, preBClickDialog,
            tab1AttentionRequests: tab1State ? tab1State.requests.filter((r) => r.path.includes('/code/attention') || r.path.includes('/code/approvals') || r.path.includes('/code/sessions')).slice(-120) : null,
            tab1PhaseMarks: tab1State ? tab1State.phaseMarks : null,
          }, null, 2), 'utf8');
        } catch { /* 诊断落盘失败不掩盖原始错误 */ }
        throw error;
      } finally {
        if (protocol) {
          if (tab1) await protocol.send('Target.closeTarget', { targetId: tab1.targetId }).catch(() => undefined);
          if (tab2) await protocol.send('Target.closeTarget', { targetId: tab2.targetId }).catch(() => undefined);
          if (browserContextId) await protocol.send('Target.disposeBrowserContext', { browserContextId }).catch(() => undefined);
        }
        await vite?.close().catch(() => undefined);
        await kitA?.close().catch(() => undefined);
        await kitB?.close().catch(() => undefined);
      }
    };

    // S23 第 19 轮新增时序负例：延迟 storage 通知下 fail closed，以及旧标签迟到切服不删除新服务已落盘登录。
    const runTimingScenario = async () => {
      const projectPathA = path.join(tempRoot, 'timing-project-a');
      const projectPathB = path.join(tempRoot, 'timing-project-b');
      await mkdir(projectPathA, { recursive: true });
      await mkdir(projectPathB, { recursive: true });
      let kitA: Awaited<ReturnType<typeof startHubKit>> | undefined;
      let kitB: Awaited<ReturnType<typeof startHubKit>> | undefined;
      let vite: ViteDevServer | undefined;
      let browserContextId: string | undefined;
      let tab1: OpenedPage | undefined;
      let tab2: OpenedPage | undefined;
      let tab3: OpenedPage | undefined;
      try {
        kitA = await startHubKit({
          label: 'timing-a', projectPath: projectPathA, sessionTitle: 'S23 A时序会话', messageText: 'S23 A时序消息',
        });
        kitB = await startHubKit({
          label: 'timing-b', projectPath: projectPathB, sessionTitle: 'S23 B时序会话', messageText: 'S23 B时序消息',
        });
        const proxy = await startWebProxy({
          '/svc-a': {
            target: kitA.hubUrl, changeOrigin: true,
            rewrite: (requestPath: string) => requestPath.replace(/^\/svc-a/, ''), ws: true,
          },
          '/svc-b': {
            target: kitB.hubUrl, changeOrigin: true,
            rewrite: (requestPath: string) => requestPath.replace(/^\/svc-b/, ''), ws: true,
          },
        });
        vite = proxy.vite;
        const webUrl = proxy.webUrl;
        const baseA = `${webUrl}/svc-a`;
        const baseB = `${webUrl}/svc-b`;
        const context = await protocol!.send<{ browserContextId: string }>('Target.createBrowserContext');
        browserContextId = context.browserContextId;
        // 第二标签页先打开在无会话登录页，稍后通过产品入口切到 B 并真实登录；第一标签页再注入 A 会话。
        tab2 = await openPage(browserContextId, buildInjection({ marker: randomUUID() }), `${webUrl}/`);
        const ui2 = makeUi(tab2);
        await ui2.waitLoginForm();
        // 旧共享键（无 apiBase，甚至同址旧记录）必须被完全忽略：仍停在登录页且旧键不被删除或改写。
        const legacyKeyValue = JSON.stringify({
          user: kitA.ownerAuth.user, accessToken: kitA.ownerToken, refreshToken: kitA.ownerAuth.refreshToken,
        });
        await tab2.evaluate(`localStorage.setItem('nbot.auth.session', ${JSON.stringify(legacyKeyValue)})`);
        await protocol!.send('Page.navigate', { url: `${webUrl}/chat` }, tab2.browser);
        await ui2.waitLoginForm();
        const legacyKeyIgnored = await tab2.evaluate<boolean>(
          `Boolean(document.querySelector('input[placeholder="例如：owner"]')) && ` +
          `!document.querySelector('button[aria-label^="打开「需要你」"]') && ` +
          `localStorage.getItem('nbot.auth.session') === ${JSON.stringify(legacyKeyValue)}`);
        check(legacyKeyIgnored, '旧共享键无 apiBase 未被忽略或旧键被改写');
        await protocol!.send('Page.navigate', { url: `${webUrl}/` }, tab2.browser);
        await ui2.waitLoginForm();
        tab1 = await openPage(browserContextId,
          buildInjection({ marker: randomUUID(), apiBase: baseA, holdStorage: true }), `${webUrl}/chat`, {
            apiBase: baseA, auth: kitA.ownerAuth, serviceGeneration: 0,
          });
        const ui1 = makeUi(tab1);
        await ui1.waitMain();
        await until(async () => (await tab1!.browserState()).wsFrames.some((frame) =>
          frame.type === 'ws.connected' && frame.service === 'A' && frame.dataEpoch === kitA!.initialClaims.ep),
        Boolean, '时序场景A服务确认握手', 30_000);
        const heldListenerCount = await tab1.evaluate<number>('window.__s23HeldStorage ? window.__s23HeldStorage.length : 0');
        check(heldListenerCount >= 1, '时序场景未挂住storage监听');
        const aQueueIds = [`a-queue-${randomUUID().slice(0, 8)}`, `a-queue-${randomUUID().slice(0, 8)}`];
        for (let index = 0; index < aQueueIds.length; index += 1) {
          await kitA.bundle.dbContext.query(
            `INSERT INTO code_send_queue (code_session_id, client_msg_id, content, workflow_skill, status, position)
             VALUES ($1, $2, $3, 'auto', 'queued', $4)`,
            [kitA.sessionId, aQueueIds[index], `S23 A旧队列 ${index}`, index + 1],
          );
        }
        const aClientMsgIds = [kitA.baseFrame.clientMsgId, ...aQueueIds];
        const oldASocketIndex = await tab1.evaluate<number>('window.__s23.sockets.length - 1');
        const oldACaptured = await tab1.evaluate<boolean>(`window.__s23CaptureOldHandler(${oldASocketIndex})`);
        check(oldACaptured, '未捕获A服务旧回调');
        // 先于 B 登录释放一次 A 旧回调（A 仍在线时作为基线）。
        await tab1.evaluate(`window.__s23InvokeOldHandler(${oldASocketIndex}, ${JSON.stringify({
          type: 'code.queue.updated', timestamp: '2026-12-20T00:00:00.000Z',
          payload: { sessionId: kitA.sessionId, clientMsgId: aQueueIds[0], status: 'sending' },
        })})`);
        await delay(120);
        const aRequestsBefore = (await tab1.browserState()).requests.filter((item) => item.service === 'A').length;
        const tokenTagA = tokenTag(kitA.ownerToken);

        // 第二标签页通过产品入口切到 B 并真实登录，B 会话先落盘；第一标签页的 storage 通知仍被挂住。
        await until(() => tab2!.evaluate<boolean>(`window.__s23ClickText('button', '配置云端中枢地址')`),
          Boolean, '时序tab2展开中枢地址');
        await tab2.evaluate(`window.__s23SetByLabel('云端中枢地址', ${JSON.stringify(baseB)})`);
        await until(() => tab2!.evaluate<boolean>(`window.__s23ClickText('button', '应用地址')`),
          Boolean, '时序tab2应用B地址');
        await until(async () => (await tab2!.browserState()).requests.some((item) =>
          item.service === 'B' && item.path.endsWith('/api/v1/auth/status')), Boolean, '时序tab2探测B服务');
        await tab2.evaluate(`window.__s23SetInput('例如：owner', ${JSON.stringify(kitB.ownerUsername)})`);
        await tab2.evaluate(`window.__s23SetInput('输入密码', ${JSON.stringify(kitB.ownerPassword)})`);
        await until(() => tab2!.evaluate<boolean>(`window.__s23ClickText('button', '登录 NBot')`),
          Boolean, '时序tab2登录B');
        await ui2.waitMain();
        await until(async () => {
          const claims = await tab2!.evaluate<{ sid: string | null; ep: string | null } | null>('window.__s23TokenClaims()');
          return Boolean(claims?.sid && claims.ep === kitB!.initialClaims.ep && claims.sid !== kitA!.initialClaims.sid);
        }, Boolean, '时序B登录落盘', 30_000);
        const bState = await tab2.evaluate<{
          selection: { apiBase: string } | null;
          pointer: { loginInstanceId: string } | null;
          tombstone: unknown;
          session: { apiBase: string; loginInstanceId: string; credentialRevision: number; accessToken: string } | null;
        } | null>(`window.__s23ReadCurrentSession(${JSON.stringify(baseB)})`);
        check(Boolean(bState?.session), '时序B登录未落盘会话');
        const bSession = bState!.session!;
        check(bSession.apiBase === baseB, '时序B会话缺少B地址归属');
        check(Boolean(bSession.loginInstanceId), '时序B会话缺少登录实例标识');
        check(bSession.credentialRevision >= 1, '时序B会话凭据版本无效');
        const bSessionAccessToken = bSession.accessToken;
        check(Boolean(bSessionAccessToken), '时序B会话缺少访问凭据');
        const tokenTagB = tokenTag(bSessionAccessToken);
        check(tokenTagA !== tokenTagB, '时序A/B令牌指纹不应相同');

        // B 完成登录后再释放一次 A 旧回调；旧身份回调不得把 A 会话/队列标识或凭据带往 B。
        await tab1.evaluate(`window.__s23InvokeOldHandler(${oldASocketIndex}, ${JSON.stringify({
          type: 'code.queue.updated', timestamp: '2026-12-20T00:00:01.000Z',
          payload: { sessionId: kitA.sessionId, clientMsgId: aQueueIds[1], status: 'sending' },
        })})`);
        await tab1.evaluate(`window.__s23InvokeOldHandler(${oldASocketIndex}, ${JSON.stringify({
          type: 'code.attention.changed', timestamp: '2026-12-20T00:00:01.000Z',
          payload: { revision: '99', affectedIds: [kitA.sessionId], refetchAll: false },
        })})`);
        await delay(120);
        const scanLeaksToB = (requests: BrowserRequest[]) => requests.filter((req) => {
          if (req.service !== 'B') return false;
          const haystack = [
            req.url ?? '', req.path, req.search, decodeURIComponent(req.search || ''), req.bodyText ?? '',
          ].join('\n');
          return req.authTag === tokenTagA || haystack.includes(kitA!.sessionId) ||
            aClientMsgIds.some((id) => haystack.includes(id));
        });

        // 第一标签页尚未处理 storage 通知：点击收件箱触发请求时必须 fail closed，不得把 A 凭据发往 B。
        await until(() => tab1!.evaluate<boolean>(
          `(() => { const b = document.querySelector('button[aria-label^="打开「需要你」"]'); if (!b) return false; b.click(); return true; })()`),
        Boolean, '时序tab1点击收件箱铃铛');
        await ui1.waitLoginForm();
        const tab1AfterFail = await tab1.browserState();
        const tab1Text = await tab1.bodyText();
        check(!tab1Text.includes('S23 A时序消息') && !tab1Text.includes(kitA.ownerUsername),
          '时序tab1 fail closed 后仍显示旧服务内容');
        const oldTokenToB = tab1AfterFail.requests.filter((item) =>
          item.service === 'B' && item.authTag === tokenTagA);
        check(oldTokenToB.length === 0, `时序tab1在延迟通知期间把A凭据发往B: ${JSON.stringify(oldTokenToB)}`);
        const aRequestsAfterFail = tab1AfterFail.requests.filter((item) => item.service === 'A').length;
        check(aRequestsAfterFail === aRequestsBefore,
          `时序tab1 fail closed 后仍向A服务发起请求: ${aRequestsBefore} -> ${aRequestsAfterFail}`);
        const afterFailState = await tab1.evaluate<{
          selection: { apiBase: string } | null;
          pointer: { loginInstanceId: string } | null;
          tombstone: unknown;
          session: { accessToken: string; credentialRevision: number } | null;
        } | null>(`window.__s23ReadCurrentSession(${JSON.stringify(baseB)})`);
        const storedAfterFailPreserved = Boolean(
          afterFailState?.selection?.apiBase === baseB &&
          afterFailState?.pointer?.loginInstanceId === bSession.loginInstanceId &&
          !afterFailState?.tombstone &&
          afterFailState?.session?.accessToken === bSession.accessToken &&
          afterFailState?.session?.credentialRevision === bSession.credentialRevision
        );
        check(storedAfterFailPreserved, '时序tab1 fail closed 删除了B已落盘会话');
        const leaksAfterFail = scanLeaksToB(tab1AfterFail.requests);
        check(leaksAfterFail.length === 0, `B服务收到A标识或凭据（含401/匿名）: ${JSON.stringify(leaksAfterFail)}`);
        await tab1.screenshot('timing-delayed-storage-fail-closed.png');

        // 放行迟到 storage 通知：旧标签切服清理只处理旧归属，必须保留 B 的持久登录。
        await tab1.evaluate(`window.__s23ReleaseHeldStorage({ key: 'nbot.apiBaseUrl', storageArea: window.localStorage })`);
        await delay(220);
        const afterReleaseState = await tab1.evaluate<{
          selection: { apiBase: string } | null;
          pointer: { loginInstanceId: string } | null;
          tombstone: unknown;
          session: { accessToken: string; credentialRevision: number } | null;
        } | null>(`window.__s23ReadCurrentSession(${JSON.stringify(baseB)})`);
        const storedAfterReleasePreserved = Boolean(
          afterReleaseState?.selection?.apiBase === baseB &&
          afterReleaseState?.pointer?.loginInstanceId === bSession.loginInstanceId &&
          !afterReleaseState?.tombstone &&
          afterReleaseState?.session?.accessToken === bSession.accessToken &&
          afterReleaseState?.session?.credentialRevision === bSession.credentialRevision
        );
        check(storedAfterReleasePreserved, '时序旧标签处理切服通知后删除了B会话');
        check(await tab1.evaluate<boolean>(`Boolean(document.querySelector('input[placeholder="例如：owner"]'))`),
          '时序旧标签切服后未停在登录页');

        // 新开标签（等价刷新/新标签）应直接恢复 B 登录并以 B 凭据向 B 确认身份。
        tab3 = await openPage(browserContextId, buildInjection({ marker: randomUUID() }), `${webUrl}/chat`);
        const ui3 = makeUi(tab3);
        await ui3.waitMain();
        const tab3Claims = await tab3.evaluate<{ sid: string | null; ep: string | null } | null>('window.__s23TokenClaims()');
        check(Boolean(tab3Claims?.sid && tab3Claims.ep === kitB.initialClaims.ep && tab3Claims.sid !== kitA.initialClaims.sid),
          '时序新标签未恢复B登录');
        await until(async () => (await tab3!.browserState()).requests.some((item) =>
          item.service === 'B' && item.path.endsWith('/api/v1/auth/me') && item.authTag === tokenTagB),
        Boolean, '时序新标签以B凭据确认身份', 30_000);
        const tab3State = await tab3.browserState();
        check(tab3State.requests.filter((item) => item.service === 'B').every((item) => item.authTag !== tokenTagA),
          '时序新标签B请求携带A凭据');
        const leaksToB = [
          ...scanLeaksToB(tab1AfterFail.requests),
          ...scanLeaksToB(tab3State.requests),
        ];
        check(leaksToB.length === 0, `B服务收到A标识或凭据（含401/匿名）: ${JSON.stringify(leaksToB)}`);
        await tab3.screenshot('timing-B-persisted-new-tab.png');

        // M2-BIZ-32：B 自有会话写入 >50 个唯一 clientMsgId，真实分批读 + 首批 401 同身份合并续期补送一次。
        const bQueueIds = Array.from({ length: 55 }, (_, index) => `b-q-${index}-${randomUUID().slice(0, 8)}`);
        for (let index = 0; index < bQueueIds.length; index += 1) {
          await kitB.bundle.dbContext.query(
            `INSERT INTO code_send_queue (code_session_id, client_msg_id, content, workflow_skill, status, position)
             VALUES ($1, $2, $3, 'auto', 'queued', $4)`,
            [kitB.sessionId, bQueueIds[index], `S23 B队列 ${index}`, index + 1],
          );
        }
        await tab3.evaluate(`window.__s23.queue401Mode = 'unauthorized-once'`);
        const queueProbe = await tab3.evaluate<{
          refreshCount: number; revokedReason: string | null; itemsCount: number;
          statusesCount: number; error: string | null; newToken: string | null; identity: unknown;
        }>(`(async () => {
          const base = ${JSON.stringify(baseB)};
          const sessionId = ${JSON.stringify(kitB.sessionId)};
          const ids = ${JSON.stringify(bQueueIds)};
          const state = await window.__s23ReadCurrentSession(base);
          const session = state && state.session;
          if (!session) return { refreshCount: 0, revokedReason: null, itemsCount: 0, statusesCount: 0, error: 'missing-session', newToken: null, identity: null };
          const mod = await import('/src/lib/api.ts');
          const serviceGeneration = mod.getApiBaseGeneration();
          let token = session.accessToken;
          let refresh = session.refreshToken;
          let generation = 1;
          let ownership = {
            apiBase: session.apiBase,
            serviceGeneration,
            sessionGeneration: generation,
            token, refreshToken: refresh,
            loginInstanceId: session.loginInstanceId,
            userId: session.user.id,
            role: session.user.role,
            sid: session.sid,
            dataEpoch: session.dataEpoch,
            credentialRevision: session.credentialRevision,
          };
          let refreshCount = 0;
          let revokedReason = null;
          const client = new mod.NBotApiClient({
            getAccessToken: () => token,
            getRefreshToken: () => refresh,
            getSessionGeneration: () => generation,
            getCredentialOwnership: () => ownership,
            onCredentialOwnershipInvalid: () => { token = null; ownership = null; },
            onTokensRefreshed: (env) => {
              refreshCount += 1;
              token = env.auth.accessToken;
              refresh = env.auth.refreshToken;
              generation += 1;
              ownership = { ...ownership, token, refreshToken: refresh, sessionGeneration: generation };
              return 'installed';
            },
            onAuthRevoked: (reason) => { revokedReason = reason; },
          });
          try {
            const identity = client.captureQueueRequestIdentity();
            const result = await client.listCodeSendQueue(sessionId, ids, identity);
            return { refreshCount, revokedReason, itemsCount: result.items.length,
              statusesCount: Object.keys(result.statuses || {}).length, error: null,
              newToken: token, identity };
          } catch (error) {
            return { refreshCount, revokedReason, itemsCount: 0, statusesCount: 0,
              error: error && error.code ? String(error.code) : String(error), newToken: null, identity: null };
          }
        })()`);
        check(queueProbe.error === null && queueProbe.refreshCount === 1 && queueProbe.statusesCount === 55 &&
          queueProbe.itemsCount === 55, `B 分批读或续期补送失败: ${JSON.stringify(queueProbe)}`);
        check(Boolean(queueProbe.newToken) && queueProbe.newToken !== bSessionAccessToken, 'B 续期未取得新访问令牌');
        const tokenTagB2 = tokenTag(queueProbe.newToken!);

        // 真实撤权对照：用真实登录取得新会话并真实登出吊销，再用旧令牌触发私有队列读取，余批不得发出。
        const revokeLogin = await kitB.hubCall<AuthData>('POST', '/api/v1/auth/login', {
          username: kitB.ownerUsername, password: kitB.ownerPassword,
          deviceType: 'web', deviceLabel: 'S23 revoke probe',
        });
        check(revokeLogin.status === 200 && revokeLogin.json.data, `撤权探针登录失败: ${revokeLogin.status}`);
        const revokeAuth = revokeLogin.json.data!;
        const revokeClaims = decodeTokenClaims(revokeAuth.accessToken);
        const revokeLogout = await kitB.hubCall('POST', '/api/v1/auth/logout', {
          refreshToken: revokeAuth.refreshToken,
        }, revokeAuth.accessToken);
        check(revokeLogout.status === 200, `撤权探针登出失败: ${revokeLogout.status}`);
        const tokenTagRevoke = tokenTag(revokeAuth.accessToken);
        const revokeProbe = await tab3.evaluate<{
          refreshCount: number; revokedReason: string | null; error: string | null; status: number | null;
        }>(`(async () => {
          const base = ${JSON.stringify(baseB)};
          const sessionId = ${JSON.stringify(kitB.sessionId)};
          const ids = ${JSON.stringify(bQueueIds)};
          const mod = await import('/src/lib/api.ts');
          const serviceGeneration = mod.getApiBaseGeneration();
          const token = ${JSON.stringify(revokeAuth.accessToken)};
          const refresh = ${JSON.stringify(revokeAuth.refreshToken)};
          const generation = 1;
          const ownership = {
            apiBase: base, serviceGeneration, sessionGeneration: generation,
            token, refreshToken: refresh, loginInstanceId: 'revoke-probe',
            userId: ${JSON.stringify(kitB.ownerId)}, role: 'owner',
            sid: ${JSON.stringify(revokeClaims.sid)}, dataEpoch: ${JSON.stringify(revokeClaims.ep)},
            credentialRevision: 1,
          };
          let refreshCount = 0;
          let revokedReason = null;
          const client = new mod.NBotApiClient({
            getAccessToken: () => token,
            getRefreshToken: () => refresh,
            getSessionGeneration: () => generation,
            getCredentialOwnership: () => ownership,
            onCredentialOwnershipInvalid: () => undefined,
            onTokensRefreshed: () => { refreshCount += 1; return 'installed'; },
            onAuthRevoked: (reason) => { revokedReason = reason; },
          });
          try {
            const identity = client.captureQueueRequestIdentity();
            await client.listCodeSendQueue(sessionId, ids, identity);
            return { refreshCount, revokedReason, error: null, status: null };
          } catch (error) {
            return { refreshCount, revokedReason,
              error: error && error.code ? String(error.code) : String(error),
              status: error && typeof error.status === 'number' ? error.status : null };
          }
        })()`);
        check(revokeProbe.error === 'AUTH_REVOKED' && revokeProbe.status === 401 && revokeProbe.refreshCount === 0 &&
          Boolean(revokeProbe.revokedReason), `真实撤权探针未按预期停止: ${JSON.stringify(revokeProbe)}`);

        // 公开探测独立返回 200 且不携带任何授权头，不受私有队列来源门影响。
        const publicStatus = await tab3.evaluate<number>(
          `fetch(${JSON.stringify(`${baseB}/api/v1/auth/status`)}).then((r) => r.status)`);
        check(publicStatus === 200, `公开探测 /auth/status 失败: ${publicStatus}`);
        const afterProbeState = await tab3.browserState();
        const bQueueRequests = afterProbeState.requests.filter((item) =>
          item.service === 'B' && item.path.includes('/send-queue'));
        const positiveBatchRequests = bQueueRequests.filter((item) =>
          (item.authTag === tokenTagB || item.authTag === tokenTagB2) &&
          (item.queryEntries ?? []).some(([key, value]) => key === 'clientMsgId' && bQueueIds.includes(value)));
        check(positiveBatchRequests.length === 3, `B 分批读取请求数不符: ${JSON.stringify(positiveBatchRequests)}`);
        const batchCounts = positiveBatchRequests.map((item) =>
          (item.queryEntries ?? []).filter(([key]) => key === 'clientMsgId').length);
        check(JSON.stringify(batchCounts) === JSON.stringify([50, 50, 5]),
          `B 分批读取数量不符: ${JSON.stringify(batchCounts)}`);
        check(positiveBatchRequests[0]!.status === 401 && positiveBatchRequests[0]!.authTag === tokenTagB,
          'B 首批未按预期返回 401');
        check(positiveBatchRequests[1]!.status === 200 && positiveBatchRequests[1]!.authTag === tokenTagB2 &&
          positiveBatchRequests[1]!.url === positiveBatchRequests[0]!.url,
          'B 首批续期后未以新令牌对同一固定 URL 补送一次');
        check(positiveBatchRequests[2]!.status === 200 && positiveBatchRequests[2]!.authTag === tokenTagB2,
          'B 第二批未直接携新令牌成功');
        check(positiveBatchRequests.every((item) =>
          item.path.endsWith(`/api/v1/code/sessions/${kitB!.sessionId}/send-queue`) &&
          (item.queryEntries ?? []).every(([key, value]) => key === 'clientMsgId' && bQueueIds.includes(value))),
          'B 分批读取出现非 B 会话或非 B 队列标识');
        const revokeBatchRequests = bQueueRequests.filter((item) => item.authTag === tokenTagRevoke);
        check(revokeBatchRequests.length === 1 && revokeBatchRequests[0]!.status === 401,
          `真实撤权后余批仍被发出: ${JSON.stringify(revokeBatchRequests)}`);
        const publicStatusRequest = afterProbeState.requests.find((item) =>
          item.service === 'B' && item.path.endsWith('/api/v1/auth/status') && item.status === 200 &&
          item.authTag === null);
        check(Boolean(publicStatusRequest), '公开探测未记录为无授权头 200');
        const leaksToBAll = [
          ...scanLeaksToB(tab3State.requests),
          ...scanLeaksToB(afterProbeState.requests),
        ];
        check(leaksToBAll.length === 0,
          `B 分批或撤权探针期间收到 A 标识或凭据: ${JSON.stringify(leaksToBAll)}`);

        return {
          label: 'timing',
          databases: { a: kitA.database.name, b: kitB.database.name },
          delayedStorage: {
            heldListenerCount,
            aRequestsBefore,
            aRequestsAfterFail,
            sessionIdA: kitA.sessionId,
            aClientMsgIdsCount: aClientMsgIds.length,
            bSessionTokenTag: tokenTagB,
            aTokenTag: tokenTagA,
            storedAfterFailPreserved,
            storedAfterReleasePreserved,
            leaksToB,
            legacyKeyIgnored,
            tab1Requests: tab1AfterFail.requests,
            tab1FinalText: tab1Text,
            newTabLoadedPersistedB: true,
            newTabRequests: tab3State.requests,
            newTabWsFrames: tab3State.wsFrames,
          },
          queueBatches: {
            bQueueIdsCount: bQueueIds.length,
            probe: { ...queueProbe, newToken: queueProbe.newToken ? '[REDACTED]' : null },
            batchCounts,
            positiveBatchRequests,
            revocationProbe: revokeProbe,
            revocationBatchRequests: revokeBatchRequests,
            publicStatus,
            publicStatusRequest,
            leaksToBAll,
          },
          assertions: {
            delayedNotificationFailClosed: true,
            oldCredentialNotSentToNewService: true,
            newServicePersistedLoginPreserved: true,
            newTabRestoresNewServiceLogin: true,
            bBatchesOver50AndRenewalReplay: true,
            realRevocationStopsRemainingBatches: true,
            publicProbeWithoutAuth: true,
            legacySharedKeyIgnored: true,
          },
        };
      } catch (error) {
        try {
          const tab1State = tab1 ? await tab1.browserState().catch(() => null) : null;
          await writeFile(path.join(evidenceDir, 'timing-failure-db.json'), JSON.stringify({
            message: error instanceof Error ? error.message : String(error),
            serviceARequests: tab1State ? tab1State.requests.filter((r) => r.service === 'A')
              .map((r, index) => ({ index, method: r.method, path: r.path, search: r.search, status: r.status, at: r.at })) : null,
            phaseMarks: tab1State ? tab1State.phaseMarks : null,
            finalText: tab1State ? (await tab1!.bodyText().catch(() => '')).slice(0, 600) : null,
          }, null, 2), 'utf8');
        } catch { /* 诊断落盘失败不掩盖原始错误 */ }
        throw error;
      } finally {
        if (protocol) {
          if (tab1) await protocol.send('Target.closeTarget', { targetId: tab1.targetId }).catch(() => undefined);
          if (tab2) await protocol.send('Target.closeTarget', { targetId: tab2.targetId }).catch(() => undefined);
          if (tab3) await protocol.send('Target.closeTarget', { targetId: tab3.targetId }).catch(() => undefined);
          if (browserContextId) await protocol.send('Target.disposeBrowserContext', { browserContextId }).catch(() => undefined);
        }
        await vite?.close().catch(() => undefined);
        await kitA?.close().catch(() => undefined);
        await kitB?.close().catch(() => undefined);
      }
    };

    // S23 第 21 轮（特批定向收口 M2-BIZ-27）：真实双标签——A 登录安装事务先提交、但 B 切服已同步改写地址并排在后面提交，
    // 页面返回登录失败后必须墓碑回滚；切回 A 完整重载绝不恢复该次失败登录，且 B 全程不收到 A 凭据。
    const runDualTabInstallSwitchScenario = async () => {
      const projectPathA = path.join(tempRoot, 'install-switch-project-a');
      const projectPathB = path.join(tempRoot, 'install-switch-project-b');
      await mkdir(projectPathA, { recursive: true });
      await mkdir(projectPathB, { recursive: true });
      let kitA: Awaited<ReturnType<typeof startHubKit>> | undefined;
      let kitB: Awaited<ReturnType<typeof startHubKit>> | undefined;
      let vite: ViteDevServer | undefined;
      let browserContextId: string | undefined;
      let tab1: OpenedPage | undefined;
      let tab2: OpenedPage | undefined;
      try {
        kitA = await startHubKit({
          label: 'install-switch-a', projectPath: projectPathA,
          sessionTitle: 'S23 A安装竞态会话', messageText: 'S23 A安装竞态消息',
        });
        kitB = await startHubKit({
          label: 'install-switch-b', projectPath: projectPathB,
          sessionTitle: 'S23 B切服会话', messageText: 'S23 B切服消息',
        });
        const proxy = await startWebProxy({
          '/svc-a': {
            target: kitA.hubUrl, changeOrigin: true,
            rewrite: (requestPath: string) => requestPath.replace(/^\/svc-a/, ''), ws: true,
          },
          '/svc-b': {
            target: kitB.hubUrl, changeOrigin: true,
            rewrite: (requestPath: string) => requestPath.replace(/^\/svc-b/, ''), ws: true,
          },
        });
        vite = proxy.vite;
        const webUrl = proxy.webUrl;
        const baseA = `${webUrl}/svc-a`;
        const baseB = `${webUrl}/svc-b`;
        const context = await protocol!.send<{ browserContextId: string }>('Target.createBrowserContext');
        browserContextId = context.browserContextId;
        const marker = randomUUID();

        tab1 = await openPage(browserContextId, buildInjection({ marker, apiBase: baseA }), `${webUrl}/`);
        const ui1 = makeUi(tab1);
        await ui1.waitLoginForm();
        await until(() => tab1!.evaluate<boolean>(
          `Boolean(document.querySelector('[aria-label="云端中枢地址"]'))`), Boolean, '安装竞态tab1地址输入就绪');
        tab2 = await openPage(browserContextId, buildInjection({ marker: randomUUID() }), `${webUrl}/`);
        const ui2 = makeUi(tab2);
        await ui2.waitLoginForm();
        await until(() => tab2!.evaluate<boolean>(
          `Boolean(document.querySelector('[aria-label="云端中枢地址"]'))`), Boolean, '安装竞态tab2地址输入就绪');
        await until(() => tab2!.evaluate<string>(`document.querySelector('[aria-label="云端中枢地址"]')?.value || ''`),
          (value) => value === baseA, '安装竞态tab2同步A地址');

        // 用长事务阻塞 meta/sessions 写锁，使 A 的安装事务先排队、B 的切服事务排在它之后。
        const blockerStart = await tab1.evaluate<{ started: boolean; at: number } | null>('window.__s23StartAuthDbBlocker()');
        check(blockerStart?.started === true, '安装竞态未启动IDB阻塞事务');
        const installSwitchArmed = await tab1.evaluate<boolean>(
          `window.__s23ArmInstallCommitSwitch(${JSON.stringify(baseB)})`);
        check(installSwitchArmed, '安装竞态未能登记提交时切服地址');

        await tab1.evaluate(`window.__s23SetInput('例如：owner', ${JSON.stringify(kitA.ownerUsername)})`);
        await tab1.evaluate(`window.__s23SetInput('输入密码', ${JSON.stringify(kitA.ownerPassword)})`);
        await until(() => tab1!.evaluate<boolean>(`window.__s23ClickText('button', '登录 NBot')`),
          Boolean, '安装竞态tab1点击A登录');

        type LoginTag = {
          at: number; path: string; service: string; tokenTag: string;
          sid: string | null; ep: string | null; status: number;
        };
        const loginTag = await until(async () => {
          const tags = await tab1!.evaluate<LoginTag[]>('window.__s23.loginResponseTags || []');
          return tags.find((tag) => tag.path.endsWith('/api/v1/auth/login') &&
            tag.service === 'A' && Boolean(tag.tokenTag)) ?? null;
        }, Boolean, 'A登录响应返回并记录令牌指纹', 30_000) as LoginTag;
        type IdbTxLog = { at: number; storeNames: string[]; mode: string; blocker: boolean };
        await until(async () => {
          const txs = await tab1!.evaluate<IdbTxLog[]>('window.__s23.idbTransactions || []');
          return txs.some((tx) => !tx.blocker && tx.mode === 'readwrite' &&
            tx.storeNames.includes('meta') && tx.storeNames.includes('sessions') && !tx.storeNames.includes('tombstones'));
        }, Boolean, 'A登录安装事务已排队等待阻塞事务', 15_000);

        // 释放阻塞事务：A 安装事务在本地仍为 A 时完成选择读取与写入，complete 回调交给应用前同步发布 B 地址。
        const blockerStop = await tab1.evaluate<boolean>('window.__s23StopAuthDbBlocker()');
        check(blockerStop, '停止IDB阻塞事务失败');
        await until(() => tab1!.evaluate<string>(`localStorage.getItem('nbot.apiBaseUrl') || ''`),
          (value) => value === baseB, 'A安装事务提交前本地已同步发布B地址');
        // tab2 再经产品入口提交 B 服务选择，验证拒绝回滚与切服提交并存时最终仍选择 B。
        await tab2.evaluate(`window.__s23SetByLabel('云端中枢地址', ${JSON.stringify(baseB)})`);
        await until(() => tab2!.evaluate<boolean>(`window.__s23ClickText('button', '应用地址')`),
          Boolean, '安装竞态tab2应用B地址');
        await until(async () => {
          const snap = await tab2!.evaluate<{ meta: Array<{ key: string; apiBase: string | null }> } | null>(
            'window.__s23ReadAuthStoreSnapshot()');
          return Boolean(snap && snap.meta.some((item) => item.key === 'selection' && item.apiBase === baseB));
        }, Boolean, 'B服务选择已提交', 10_000);

        type AuthSnapshot = {
          meta: Array<{ key: string; apiBase: string | null; serviceGeneration: number | null; loginInstanceId: string | null }>;
          sessions: Array<{
            id: string; apiBase: string; loginInstanceId: string; credentialRevision: number;
            sid: string | null; dataEpoch: string | null; hasAccessToken: boolean; hasRefreshToken: boolean;
          }>;
          tombstones: Array<{
            id: string; apiBase: string; loginInstanceId: string; reason: string | null; revokedAt: string | null;
          }>;
        };
        const snapshotAfterRollback = await until(async () => {
          const snap = await tab1!.evaluate<AuthSnapshot | null>('window.__s23ReadAuthStoreSnapshot()');
          return snap && snap.tombstones.some((item) =>
            item.apiBase === baseA && item.reason === 'install_rejected_service_changed') ? snap : null;
        }, Boolean, 'A登录安装被切服拒绝并写入回滚墓碑', 15_000) as AuthSnapshot;
        const tombstone = snapshotAfterRollback.tombstones.find((item) =>
          item.apiBase === baseA && item.reason === 'install_rejected_service_changed');
        check(Boolean(tombstone), '未找到 install_rejected_service_changed 墓碑');
        const failedLoginId = tombstone!.loginInstanceId;
        check(snapshotAfterRollback.meta.every((item) => item.key !== `current:${baseA}`),
          `回滚后仍残留A当前指针: ${JSON.stringify(snapshotAfterRollback.meta)}`);
        check(snapshotAfterRollback.sessions.every((item) => item.apiBase !== baseA),
          `回滚后仍残留失败A会话记录: ${JSON.stringify(snapshotAfterRollback.sessions)}`);
        check(snapshotAfterRollback.meta.some((item) => item.key === 'selection' && item.apiBase === baseB),
          '回滚后B服务选择未提交');
        const tab1AfterRollback = await tab1.browserState();
        const tab1TextAfterRollback = await tab1.bodyText();
        check(!tab1TextAfterRollback.includes('S23 A安装竞态会话'), '登录失败后仍进入A服务主界面');
        const claimsAfterRollback = await tab1.evaluate<{ sid: string | null; ep: string | null } | null>(
          'window.__s23TokenClaims()');
        check(claimsAfterRollback === null, '登录失败后仍留下A令牌声明');
        const failedTag = loginTag.tokenTag;
        check(tab1AfterRollback.requests.every((item) => item.authTag !== failedTag),
          '登录失败后仍以失败A凭据发起请求');
        check(tab1AfterRollback.wsConnections.length === 0, '登录失败后仍建立WS连接');
        await protocol!.send('Page.bringToFront', {}, tab1.browser).catch(() => undefined);
        await delay(100);
        await tab1.screenshot('install-switch-rolled-back.png');

        // 切回 A 并经完整页面重载冷启：失败登录不得复活，零认证请求/WS。
        await tab2.evaluate(`window.__s23SetByLabel('云端中枢地址', ${JSON.stringify(baseA)})`);
        await until(() => tab2!.evaluate<boolean>(`window.__s23ClickText('button', '应用地址')`),
          Boolean, '安装竞态tab2切回A地址');
        await until(async () => {
          const snap = await tab2!.evaluate<AuthSnapshot | null>('window.__s23ReadAuthStoreSnapshot()');
          return Boolean(snap && snap.meta.some((item) => item.key === 'selection' && item.apiBase === baseA));
        }, Boolean, '选择已提交切回A', 10_000);
        await until(() => tab1!.evaluate<string>(`localStorage.getItem('nbot.apiBaseUrl') || ''`),
          (value) => value === baseA, '共享存储已切回A地址');
        await protocol!.send('Page.navigate', { url: `${webUrl}/chat` }, tab1.browser);
        await ui1.waitLoginForm();
        await delay(350);
        const reloadedState = await tab1.browserState();
        const reloadedText = await tab1.bodyText();
        const reloadedClaims = await tab1.evaluate<{ sid: string | null; ep: string | null } | null>(
          'window.__s23TokenClaims()');
        check(reloadedClaims === null, '切回A重载后恢复了失败登录令牌');
        check(!reloadedText.includes('S23 A安装竞态会话'), '切回A重载后进入A服务主界面');
        check(reloadedState.requests.every((item) => item.authTag !== failedTag),
          '切回A重载后仍以失败A凭据发请求');
        check(reloadedState.requests.every((item) => !item.path.endsWith('/api/v1/auth/me')),
          '切回A重载后发起认证确认请求');
        check(reloadedState.wsConnections.length === 0, '切回A重载后建立WS连接');
        const snapshotAfterReload = await tab1.evaluate<AuthSnapshot | null>('window.__s23ReadAuthStoreSnapshot()');
        check(Boolean(snapshotAfterReload), '重载后无法读取持久会话快照');
        check(snapshotAfterReload!.meta.every((item) => item.key !== `current:${baseA}`), '重载后出现A当前指针');
        check(snapshotAfterReload!.sessions.every((item) => item.apiBase !== baseA), '重载后恢复A会话记录');
        check(snapshotAfterReload!.tombstones.some((item) => item.apiBase === baseA &&
          item.loginInstanceId === failedLoginId && item.reason === 'install_rejected_service_changed'), '重载后墓碑丢失');
        await protocol!.send('Page.bringToFront', {}, tab1.browser).catch(() => undefined);
        await delay(100);
        await tab1.screenshot('install-switch-reload-login.png');

        const tab2State = await tab2.browserState();
        const allRequests = [...tab1AfterRollback.requests, ...reloadedState.requests, ...tab2State.requests];
        const tokenTagOwnerA = tokenTag(kitA.ownerToken);
        const tokenTagRefreshA = tokenTag(kitA.ownerAuth.refreshToken);
        const leaksToB = allRequests.filter((item) => item.service === 'B' &&
          (item.authTag === failedTag || item.authTag === tokenTagOwnerA || item.authTag === tokenTagRefreshA));
        check(leaksToB.length === 0, `B服务收到A凭据: ${JSON.stringify(leaksToB)}`);
        check(allRequests.every((item) => item.authTag !== failedTag || item.service === 'A'),
          '失败A凭据被发往其它服务');
        return {
          label: 'dual-tab-install-switch',
          databases: { a: kitA.database.name, b: kitB.database.name },
          failedLogin: {
            loginInstanceId: failedLoginId,
            tombstoneReason: tombstone!.reason,
            tokenTag: failedTag,
            sid: loginTag.sid,
            ep: loginTag.ep,
          },
          blocker: blockerStart,
          rollback: {
            snapshot: snapshotAfterRollback,
            tab1Text: tab1TextAfterRollback,
            claims: claimsAfterRollback,
          },
          reload: {
            snapshot: snapshotAfterReload,
            text: reloadedText,
            claims: reloadedClaims,
            requests: reloadedState.requests,
            wsConnections: reloadedState.wsConnections,
            noReloadMarker: marker,
          },
          leaksToB,
          tab2Requests: tab2State.requests,
          assertions: {
            failedLoginRolledBackWithTombstone: true,
            failedLoginNotRestoredAfterSwitchBackReload: true,
            zeroReloadAuthRequestsOrWs: true,
            bNeverReceivedACredentials: true,
          },
        };
      } finally {
        if (protocol) {
          if (tab1) {
            await tab1.evaluate<boolean>('window.__s23StopAuthDbBlocker ? window.__s23StopAuthDbBlocker() : false')
              .catch(() => undefined);
            await protocol.send('Target.closeTarget', { targetId: tab1.targetId }).catch(() => undefined);
          }
          if (tab2) await protocol.send('Target.closeTarget', { targetId: tab2.targetId }).catch(() => undefined);
          if (browserContextId) await protocol.send('Target.disposeBrowserContext', { browserContextId }).catch(() => undefined);
        }
        await vite?.close().catch(() => undefined);
        await kitA?.close().catch(() => undefined);
        await kitB?.close().catch(() => undefined);
      }
    };

    // S23 第 22 轮（M2-BIZ-27 第 5 轮）：真实双标签——A 安装先提交、B 切服已同步发布后，撤回墓碑事务被注入故障中止；
    // 页面提示中文错误并保留临时拒绝标记，解除故障切回 A 完整重载 /chat 仍为登录页，冷启惰性收口写永久墓碑并清理指针/记录与标记。
    const runDualTabInstallSwitchRevokeFailScenario = async () => {
      const projectPathA = path.join(tempRoot, 'install-switch-revoke-fail-project-a');
      const projectPathB = path.join(tempRoot, 'install-switch-revoke-fail-project-b');
      await mkdir(projectPathA, { recursive: true });
      await mkdir(projectPathB, { recursive: true });
      let kitA: Awaited<ReturnType<typeof startHubKit>> | undefined;
      let kitB: Awaited<ReturnType<typeof startHubKit>> | undefined;
      let vite: ViteDevServer | undefined;
      let browserContextId: string | undefined;
      let tab1: OpenedPage | undefined;
      let tab2: OpenedPage | undefined;
      try {
        kitA = await startHubKit({
          label: 'install-switch-revoke-fail-a', projectPath: projectPathA,
          sessionTitle: 'S23 A撤回失败会话', messageText: 'S23 A撤回失败消息',
        });
        kitB = await startHubKit({
          label: 'install-switch-revoke-fail-b', projectPath: projectPathB,
          sessionTitle: 'S23 B撤回失败切服会话', messageText: 'S23 B撤回失败切服消息',
        });
        const proxy = await startWebProxy({
          '/svc-a': {
            target: kitA.hubUrl, changeOrigin: true,
            rewrite: (requestPath: string) => requestPath.replace(/^\/svc-a/, ''), ws: true,
          },
          '/svc-b': {
            target: kitB.hubUrl, changeOrigin: true,
            rewrite: (requestPath: string) => requestPath.replace(/^\/svc-b/, ''), ws: true,
          },
        });
        vite = proxy.vite;
        const webUrl = proxy.webUrl;
        const baseA = `${webUrl}/svc-a`;
        const baseB = `${webUrl}/svc-b`;
        const context = await protocol!.send<{ browserContextId: string }>('Target.createBrowserContext');
        browserContextId = context.browserContextId;
        const marker = randomUUID();

        tab1 = await openPage(browserContextId, buildInjection({ marker, apiBase: baseA }), `${webUrl}/`);
        const ui1 = makeUi(tab1);
        await ui1.waitLoginForm();
        await until(() => tab1!.evaluate<boolean>(
          `Boolean(document.querySelector('[aria-label="云端中枢地址"]'))`), Boolean, '撤回失败tab1地址输入就绪');
        tab2 = await openPage(browserContextId, buildInjection({ marker: randomUUID() }), `${webUrl}/`);
        const ui2 = makeUi(tab2);
        await ui2.waitLoginForm();
        await until(() => tab2!.evaluate<boolean>(
          `Boolean(document.querySelector('[aria-label="云端中枢地址"]'))`), Boolean, '撤回失败tab2地址输入就绪');
        await until(() => tab2!.evaluate<string>(`document.querySelector('[aria-label="云端中枢地址"]')?.value || ''`),
          (value) => value === baseA, '撤回失败tab2同步A地址');

        const failureArmed = await tab1.evaluate<boolean>('window.__s23SetTombstoneTxFailure(true)');
        check(failureArmed, '未能启用撤回墓碑事务故障注入');
        const blockerStart = await tab1.evaluate<{ started: boolean; at: number } | null>('window.__s23StartAuthDbBlocker()');
        check(blockerStart?.started === true, '撤回失败场景未启动IDB阻塞事务');
        const installSwitchArmed = await tab1.evaluate<boolean>(
          `window.__s23ArmInstallCommitSwitch(${JSON.stringify(baseB)})`);
        check(installSwitchArmed, '撤回失败场景未能登记提交时切服地址');

        await tab1.evaluate(`window.__s23SetInput('例如：owner', ${JSON.stringify(kitA.ownerUsername)})`);
        await tab1.evaluate(`window.__s23SetInput('输入密码', ${JSON.stringify(kitA.ownerPassword)})`);
        await until(() => tab1!.evaluate<boolean>(`window.__s23ClickText('button', '登录 NBot')`),
          Boolean, '撤回失败tab1点击A登录');

        type LoginTag = {
          at: number; path: string; service: string; tokenTag: string;
          sid: string | null; ep: string | null; status: number;
        };
        const loginTag = await until(async () => {
          const tags = await tab1!.evaluate<LoginTag[]>('window.__s23.loginResponseTags || []');
          return tags.find((tag) => tag.path.endsWith('/api/v1/auth/login') &&
            tag.service === 'A' && Boolean(tag.tokenTag)) ?? null;
        }, Boolean, '撤回失败A登录响应返回并记录令牌指纹', 30_000) as LoginTag;
        type IdbTxLog = { at: number; storeNames: string[]; mode: string; blocker: boolean; failed?: boolean };
        await until(async () => {
          const txs = await tab1!.evaluate<IdbTxLog[]>('window.__s23.idbTransactions || []');
          return txs.some((tx) => !tx.blocker && tx.mode === 'readwrite' &&
            tx.storeNames.includes('meta') && tx.storeNames.includes('sessions') && !tx.storeNames.includes('tombstones'));
        }, Boolean, '撤回失败A登录安装事务已排队等待阻塞事务', 15_000);

        // 释放阻塞事务：A 安装事务在本地仍为 A 时完成选择读取与写入，complete 回调交给应用前同步发布 B 地址。
        const blockerStop = await tab1.evaluate<boolean>('window.__s23StopAuthDbBlocker()');
        check(blockerStop, '停止IDB阻塞事务失败');
        await until(() => tab1!.evaluate<string>(`localStorage.getItem('nbot.apiBaseUrl') || ''`),
          (value) => value === baseB, '撤回失败A安装事务提交前本地已同步发布B地址');
        // tab2 再经产品入口提交 B 服务选择，随后 A 的撤回墓碑事务命中注入故障而中止。
        await tab2.evaluate(`window.__s23SetByLabel('云端中枢地址', ${JSON.stringify(baseB)})`);
        await until(() => tab2!.evaluate<boolean>(`window.__s23ClickText('button', '应用地址')`),
          Boolean, '撤回失败tab2应用B地址');
        await until(async () => {
          const snap = await tab2!.evaluate<{ meta: Array<{ key: string; apiBase: string | null }> } | null>(
            'window.__s23ReadAuthStoreSnapshot()');
          return Boolean(snap && snap.meta.some((item) => item.key === 'selection' && item.apiBase === baseB));
        }, Boolean, 'B服务选择已提交', 10_000);

        type AuthSnapshot = {
          meta: Array<{ key: string; apiBase: string | null; serviceGeneration: number | null; loginInstanceId: string | null }>;
          sessions: Array<{
            id: string; apiBase: string; loginInstanceId: string; credentialRevision: number;
            sid: string | null; dataEpoch: string | null; hasAccessToken: boolean; hasRefreshToken: boolean;
          }>;
          tombstones: Array<{
            id: string; apiBase: string; loginInstanceId: string; reason: string | null; revokedAt: string | null;
          }>;
        };
        const failureState = await until(async () => {
          const snap = await tab1!.evaluate<AuthSnapshot | null>('window.__s23ReadAuthStoreSnapshot()');
          const markerState = await tab1!.evaluate<{ key: string; value: string | null } | null>(
            `(() => { for (let i = 0; i < localStorage.length; i += 1) { const key = localStorage.key(i); if (key && key.startsWith('nbot.auth.rejected.')) return { key, value: localStorage.getItem(key) }; } return null; })()`);
          return snap && markerState ? { snap, markerState } : null;
        }, Boolean, 'A安装被拒绝后保留临时拒绝标记', 15_000) as {
          snap: AuthSnapshot;
          markerState: { key: string; value: string | null };
        };
        const markerKey = failureState.markerState.key;
        const failedLoginId = markerKey.slice('nbot.auth.rejected.'.length);
        check(/^[0-9a-f-]{36}$/i.test(failedLoginId), `临时拒绝标记键不是纯 UUID: ${markerKey}`);
        check(failureState.markerState.value === '1', `临时拒绝标记值不是固定 1: ${JSON.stringify(failureState.markerState)}`);
        check(failureState.snap.sessions.some((item) =>
          item.apiBase === baseA && item.loginInstanceId === failedLoginId), '撤回失败后未观察到残留的A会话记录');
        check(failureState.snap.meta.some((item) =>
          item.key === `current:${baseA}` && item.loginInstanceId === failedLoginId), '撤回失败后未观察到残留的A当前指针');
        check(failureState.snap.tombstones.every((item) =>
          !(item.apiBase === baseA && item.loginInstanceId === failedLoginId)), '撤回失败后不应存在A墓碑');
        await until(async () => {
          const txs = await tab1!.evaluate<IdbTxLog[]>('window.__s23.idbTransactions || []');
          return txs.some((tx) => tx.failed === true);
        }, Boolean, '撤回墓碑事务确实命中故障注入', 10_000);
        const tab1AfterFail = await tab1.browserState();
        const tab1TextAfterFail = await tab1.bodyText();
        check(/持久会话事务/.test(tab1TextAfterFail), `撤回失败后未显示中文存储错误: ${tab1TextAfterFail.slice(0, 400)}`);
        check(!tab1TextAfterFail.includes('S23 A撤回失败会话'), '撤回失败后仍进入A服务主界面');
        const failedTag = loginTag.tokenTag;
        check(tab1AfterFail.requests.every((item) => item.authTag !== failedTag), '撤回失败后仍以失败A凭据发起请求');
        check(tab1AfterFail.wsConnections.length === 0, '撤回失败后仍建立WS连接');
        await protocol!.send('Page.bringToFront', {}, tab1.browser).catch(() => undefined);
        await delay(100);
        await tab1.screenshot('install-switch-revoke-fail-login.png');

        const failureDisarmed = await tab1.evaluate<boolean>('window.__s23SetTombstoneTxFailure(false)');
        check(!failureDisarmed, '未能解除撤回墓碑事务故障注入');
        await tab2.evaluate(`window.__s23SetByLabel('云端中枢地址', ${JSON.stringify(baseA)})`);
        await until(() => tab2!.evaluate<boolean>(`window.__s23ClickText('button', '应用地址')`),
          Boolean, '撤回失败tab2切回A地址');
        await until(async () => {
          const snap = await tab2!.evaluate<AuthSnapshot | null>('window.__s23ReadAuthStoreSnapshot()');
          return Boolean(snap && snap.meta.some((item) => item.key === 'selection' && item.apiBase === baseA));
        }, Boolean, '选择已提交切回A', 10_000);
        await until(() => tab1!.evaluate<string>(`localStorage.getItem('nbot.apiBaseUrl') || ''`),
          (value) => value === baseA, '共享存储已切回A地址');
        await protocol!.send('Page.navigate', { url: `${webUrl}/chat` }, tab1.browser);
        await ui1.waitLoginForm();
        const snapshotAfterReload = await until(async () => {
          const snap = await tab1!.evaluate<AuthSnapshot | null>('window.__s23ReadAuthStoreSnapshot()');
          const markerValue = await tab1!.evaluate<string | null>(`localStorage.getItem(${JSON.stringify(markerKey)})`);
          return snap && markerValue === null &&
            snap.tombstones.some((item) => item.apiBase === baseA &&
              item.loginInstanceId === failedLoginId && item.reason === 'install_rejected_service_changed') &&
            snap.meta.every((item) => item.key !== `current:${baseA}`) &&
            snap.sessions.every((item) => !(item.apiBase === baseA && item.loginInstanceId === failedLoginId))
            ? snap : null;
        }, Boolean, '冷启惰性收口写入永久墓碑并清理指针/记录与临时标记', 15_000) as AuthSnapshot;
        await delay(350);
        const reloadedState = await tab1.browserState();
        const reloadedText = await tab1.bodyText();
        const reloadedClaims = await tab1.evaluate<{ sid: string | null; ep: string | null } | null>(
          'window.__s23TokenClaims()');
        check(reloadedClaims === null, '切回A重载后恢复了失败登录令牌');
        check(!reloadedText.includes('S23 A撤回失败会话'), '切回A重载后进入A服务主界面');
        check(reloadedState.requests.every((item) => item.authTag !== failedTag), '切回A重载后仍以失败A凭据发请求');
        check(reloadedState.requests.every((item) => !item.path.endsWith('/api/v1/auth/me')), '切回A重载后发起认证确认请求');
        check(reloadedState.wsConnections.length === 0, '切回A重载后建立WS连接');
        check(reloadedState.requests.length > 0 && reloadedState.requests.every((item) =>
          item.path.endsWith('/api/v1/auth/status') && item.authTag === null),
        `切回A重载后出现非匿名状态探测请求: ${JSON.stringify(reloadedState.requests)}`);
        check(snapshotAfterReload.meta.every((item) => item.key !== `current:${baseA}`), '重载后出现A当前指针');
        check(snapshotAfterReload.sessions.every((item) => item.apiBase !== baseA), '重载后恢复A会话记录');
        check(snapshotAfterReload.tombstones.some((item) => item.apiBase === baseA &&
          item.loginInstanceId === failedLoginId && item.reason === 'install_rejected_service_changed'), '重载后永久墓碑缺失');
        const markerAfterReload = await tab1.evaluate<string | null>(`localStorage.getItem(${JSON.stringify(markerKey)})`);
        check(markerAfterReload === null, '重载后临时拒绝标记未清理');
        const rejectedKeysAfterReload = await tab1.evaluate<string[]>(
          `(() => { const keys = []; for (let i = 0; i < localStorage.length; i += 1) { const key = localStorage.key(i); if (key && key.startsWith('nbot.auth.rejected.')) keys.push(key); } return keys; })()`);
        check(rejectedKeysAfterReload.length === 0, `重载后仍残留拒绝标记: ${JSON.stringify(rejectedKeysAfterReload)}`);
        await protocol!.send('Page.bringToFront', {}, tab1.browser).catch(() => undefined);
        await delay(100);
        await tab1.screenshot('install-switch-revoke-fail-reload-login.png');

        const tab2State = await tab2.browserState();
        const allRequests = [...tab1AfterFail.requests, ...reloadedState.requests, ...tab2State.requests];
        const tokenTagOwnerA = tokenTag(kitA.ownerToken);
        const tokenTagRefreshA = tokenTag(kitA.ownerAuth.refreshToken);
        const leaksToB = allRequests.filter((item) => item.service === 'B' &&
          (item.authTag === failedTag || item.authTag === tokenTagOwnerA || item.authTag === tokenTagRefreshA));
        check(leaksToB.length === 0, `B服务收到A凭据: ${JSON.stringify(leaksToB)}`);
        check(allRequests.every((item) => item.authTag !== failedTag || item.service === 'A'),
          '失败A凭据被发往其它服务');
        return {
          label: 'dual-tab-install-switch-revoke-fail',
          databases: { a: kitA.database.name, b: kitB.database.name },
          failedLogin: {
            loginInstanceId: failedLoginId,
            tombstoneReason: 'install_rejected_service_changed',
            tokenTag: failedTag,
            sid: loginTag.sid,
            ep: loginTag.ep,
            markerKey,
            markerValueAfterFailure: failureState.markerState.value,
            markerAfterReload,
          },
          blocker: blockerStart,
          failure: {
            snapshot: failureState.snap,
            text: tab1TextAfterFail,
            requests: tab1AfterFail.requests,
            wsConnections: tab1AfterFail.wsConnections,
            injectedFailedTransactions: await tab1.evaluate<IdbTxLog[]>('window.__s23.idbTransactions || []'),
          },
          reload: {
            snapshot: snapshotAfterReload,
            text: reloadedText,
            claims: reloadedClaims,
            requests: reloadedState.requests,
            wsConnections: reloadedState.wsConnections,
            rejectedKeys: rejectedKeysAfterReload,
            noReloadMarker: marker,
          },
          leaksToB,
          tab2Requests: tab2State.requests,
          assertions: {
            revokeFailureKeepsChineseErrorAndRejectedMarker: true,
            failedLoginNotRestoredAfterSwitchBackReload: true,
            lazyCleanupWritesTombstoneAndClearsPointerRecordMarker: true,
            zeroReloadAuthRequestsOrWsOnlyAnonymousStatus: true,
            bNeverReceivedACredentials: true,
          },
        };
      } finally {
        if (protocol) {
          if (tab1) {
            await tab1.evaluate<boolean>('window.__s23StopAuthDbBlocker ? window.__s23StopAuthDbBlocker() : false')
              .catch(() => undefined);
            await protocol.send('Target.closeTarget', { targetId: tab1.targetId }).catch(() => undefined);
          }
          if (tab2) await protocol.send('Target.closeTarget', { targetId: tab2.targetId }).catch(() => undefined);
          if (browserContextId) await protocol.send('Target.disposeBrowserContext', { browserContextId }).catch(() => undefined);
        }
        await vite?.close().catch(() => undefined);
        await kitA?.close().catch(() => undefined);
        await kitB?.close().catch(() => undefined);
      }
    };

    const success = await runScenario('restore-success', false);
    const rollback = await runScenario('restore-rollback', true);
    const preflight = await runPreflightScenario();
    const unauthorized = await runUnauthorizedScenario();
    const dualService = await runDualServiceScenario();
    const timing = await runTimingScenario();
    const dualTabInstallSwitch = await runDualTabInstallSwitchScenario();
    const dualTabInstallSwitchRevokeFail = await runDualTabInstallSwitchRevokeFailScenario();
    const evidence = {
      generatedAt: new Date().toISOString(),
      chain: '真实 Fastify Hub + 隔离 PostgreSQL 16.13 + 真实 HTTP/WS + Chrome；Worker 为协议替身；恢复经产品 HTTP 路由',
      success,
      rollback,
      preflight,
      unauthorized,
      dualService,
      timing,
      dualTabInstallSwitch,
      dualTabInstallSwitchRevokeFail,
    };
    await writeFile(path.join(evidenceDir, 'browser-evidence.json'), JSON.stringify(evidence, null, 2), 'utf8');
    summary = {
      ok: true, evidenceDir,
      success: { restoreStatus: success.restore.status, restoreEpoch: success.restoreEpoch, newSid: success.newSid, noReload: success.browser.noReload },
      rollback: { restoreStatus: rollback.restore.status, restoreEpoch: rollback.restoreEpoch, newSid: rollback.newSid, noReload: rollback.browser.noReload },
      preflight: { rejectStatus: preflight.rejectResponse?.status, rejectCode: preflight.rejectResponse?.code,
        oldEpoch: preflight.oldEpoch, claimsAfter: preflight.claimsAfter },
      unauthorized: { heldStatus: unauthorized.held.status, family403Status: unauthorized.family403.status,
        familySid: unauthorized.familySid },
      dualService: { oldEpoch: dualService.a.oldEpoch, newEpoch: dualService.b.epoch,
        newSid: dualService.switch.bClaims?.sid, noReload: dualService.browser.noReload },
      timing: { delayedStorageFailClosed: timing.assertions.delayedNotificationFailClosed,
        persistedLoginPreserved: timing.assertions.newServicePersistedLoginPreserved,
        newTabRestored: timing.assertions.newTabRestoresNewServiceLogin },
      dualTabInstallSwitch: {
        tombstoneReason: dualTabInstallSwitch.failedLogin.tombstoneReason,
        reloadRestoredFailedLogin: false,
        leaksToB: dualTabInstallSwitch.leaksToB.length,
      },
      dualTabInstallSwitchRevokeFail: {
        tombstoneReason: dualTabInstallSwitchRevokeFail.failedLogin.tombstoneReason,
        markerValueAfterFailure: dualTabInstallSwitchRevokeFail.failedLogin.markerValueAfterFailure,
        markerAfterReload: dualTabInstallSwitchRevokeFail.failedLogin.markerAfterReload,
        reloadRestoredFailedLogin: false,
        leaksToB: dualTabInstallSwitchRevokeFail.leaksToB.length,
      },
    };
  } catch (error) {
    runError = error;
    console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  } finally {
    cleanupResult = await finalizeBrowserCleanup({
      adminUrl,
      evidenceDir,
      protocol,
      chrome,
      tempRoot,
      scenarioDatabases,
      cleanupFailures,
    });
  }
  applyExitOutcome(runError, cleanupResult, summary);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  process.exitCode = 1;
});
