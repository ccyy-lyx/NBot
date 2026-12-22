/**
 * S25 真实浏览器与真实刷新/忽略撤销路由联测（M2-ENG-13）。
 * 使用真实 Fastify Hub、隔离 PostgreSQL 16.13、真实 HTTP/WS、真实签名过期/短时令牌与 Chrome；
 * 覆盖计数/分页/新版单条手动标读/忽略/撤销遇自然到期只合并续期一次并原意图补送一次、
 * WS 4002 重连、409 不续期、双向换号/退出/撤权/换代竞态与零自动访问/批次写。
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import WebSocket from 'ws';
import { createServer as createViteServer, type Plugin, type ViteDevServer } from 'vite';

const DEBUG_HTTP_TIMEOUT_MS = 3_000;
const CDP_CONNECT_TIMEOUT_MS = 10_000;
const CDP_ABORT_CLOSE_WAIT_MS = 2_000;
const PG_CONNECT_TIMEOUT_MS = 3_000;
const PG_STATEMENT_TIMEOUT_MS = 5_000;
const PG_QUERY_TIMEOUT_MS = 6_000;
const PG_CLOSE_TIMEOUT_MS = 3_000;
const DEFAULT_LIST_LIMIT = 30;
const RESOURCE_CLOSE_TIMEOUT_MS = 5_000;
const CHROME_GRACEFUL_EXIT_WAIT_MS = 5_000;
const JWT_PATTERN = /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g;
const SENSITIVE_JSON_FIELD_PATTERN = /"(?:accessToken|refreshToken|password|token|authorization|Authorization)"\s*:\s*"([^"]+)"/g;

/** 失败诊断/日志中的字符串统一抹掉 JWT 与双引号凭据字段；白名单外字段绝不写盘。 */
function redactDiagnosticText(value: string): string {
  return value
    .replace(JWT_PATTERN, '[REDACTED]')
    .replace(SENSITIVE_JSON_FIELD_PATTERN, (_match, captured: string) =>
      captured === '[REDACTED]' ? `"token":"[REDACTED]"` : '"token":"[REDACTED]"')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]');
}

type Frame = { id?: number; sessionId?: string; method?: string; params?: Record<string, unknown>; result?: unknown; error?: { message: string } };
type AuthData = { user: { id: string; username?: string; displayName?: string; role: string }; accessToken: string; refreshToken: string };
type AppBundle = {
  app: { listen: (options: { host: string; port: number }) => Promise<string> };
  workerHub: { isQueueDispatchReady: () => boolean };
  dbContext: { query: <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]> };
  close: () => Promise<void>;
};
type BrowserRequest = {
  method: string; path: string; search: string; bodyText: string | null; authTag: string | null;
  attentionProtocol: string | null; dropped: string | null;
  status: number | null; errorCode: string | null; held: boolean; at: number;
};
type BrowserAttentionResponse = {
  at: number; path: string; search: string; status: number; revision: string | null;
  pendingCount: number | null; ignoredCount: number | null; leadPendingId: string | null;
  dataEpoch: string | null; permissionGeneration: string | null; attentionProtocol: string | null;
};
type BrowserWsFrame = { type: string; at: number; sid?: string; dataEpoch?: string; permissionGeneration?: string; revision?: string; refetchAll?: boolean; affectedCount?: number };
type BrowserState = {
  phase: string; requests: BrowserRequest[];
  attentionResponses: BrowserAttentionResponse[];
  wsConnections: Array<{ at: number; url: string; socketIndex: number }>;
  wsAuth: Array<{ at: number; socketIndex: number; tokenTag: string | null; attentionProtocol: unknown }>;
  wsCloses: Array<{ at: number; code: number; reason: string; socketIndex: number }>;
  wsEvents: BrowserWsFrame[];
  wsHold: boolean;
  heldWs: Array<{ socketIndex: number; at: number; type: string; data: string; from: string }>;
  releasedWs: Array<{ socketIndex: number; at: number; type: string; delivered: boolean; from: string }>;
  wsRawFrames: Array<{ at: number; socketIndex: number; type: string }>;
  failNextWrite: string | null;
  holds: Array<{ id: number; state: string; mode: string; method: string; pathIncludes: string; searchIncludes?: string; takenAt?: number; releasedAt?: number }>;
  holdSeq: number;
};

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

function decodeTokenClaims(token: string): { sid: string | null; ep: string | null; exp: number | null } {
  try {
    const parts = token.split('.');
    if (parts.length !== 3 || !parts[1]) return { sid: null, ep: null, exp: null };
    const normalized = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const payload = JSON.parse(Buffer.from(normalized, 'base64').toString('utf8')) as { sid?: unknown; ep?: unknown; exp?: unknown };
    return {
      sid: typeof payload.sid === 'string' ? payload.sid : null,
      ep: typeof payload.ep === 'string' ? payload.ep : null,
      exp: typeof payload.exp === 'number' ? payload.exp : null,
    };
  } catch {
    return { sid: null, ep: null, exp: null };
  }
}

class BrowserProtocol {
  private next = 0;
  private closed = false;
  private pending = new Map<number, {
    resolve: (value: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout>; method: string;
  }>();
  private readonly commandTimeoutMs = 15_000;
  public onEvent?: (frame: Frame) => void;
  private constructor(private readonly socket: WebSocket) {
    socket.on('message', (data) => {
      let frame: Frame;
      try { frame = JSON.parse(data.toString()) as Frame; } catch { return; }
      if (!frame.id) { this.onEvent?.(frame); return; }
      const call = this.pending.get(frame.id);
      if (!call) return;
      this.pending.delete(frame.id);
      clearTimeout(call.timer);
      if (frame.error) call.reject(new Error(frame.error.message));
      else call.resolve(frame.result);
    });
    socket.on('close', () => { this.closed = true; this.rejectAllPending('CDP connection closed'); });
    socket.on('error', (error: Error) => { this.rejectAllPending(`CDP connection error: ${error.message}`); });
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
        if (timer) { clearTimeout(timer); timer = undefined; }
        if (closeTimer) { clearTimeout(closeTimer); closeTimer = undefined; }
      };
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
        if (closeTimer) { clearTimeout(closeTimer); closeTimer = undefined; }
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
          if (closeTimer) { clearTimeout(closeTimer); closeTimer = undefined; }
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
        try { socket.terminate(); } catch (terminateError) {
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
    method: string, params: Record<string, unknown> = {}, sessionId?: string, timeoutMs = this.commandTimeoutMs,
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
      this.pending.set(id, { resolve: (value) => resolve(value as T), reject, timer, method });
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

async function fetchJsonWithTimeout<T = unknown>(url: string, timeoutMs = DEBUG_HTTP_TIMEOUT_MS): Promise<T> {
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
    if (!response.ok) throw new Error(`HTTP ${response.status} from ${url}: ${raw.slice(0, 200)}`);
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

type BoundedPgClient = { client: pg.Client; tainted: boolean; asyncErrors: string[]; destroy: () => void };

function makeAdminClient(adminUrl: string): pg.Client {
  return new pg.Client({
    connectionString: adminUrl,
    connectionTimeoutMillis: PG_CONNECT_TIMEOUT_MS,
    statement_timeout: PG_STATEMENT_TIMEOUT_MS,
    query_timeout: PG_QUERY_TIMEOUT_MS,
  });
}

function attachPgErrorGuard(client: pg.Client): BoundedPgClient {
  const handle: BoundedPgClient = {
    client, tainted: false, asyncErrors: [],
    destroy: () => {
      handle.tainted = true;
      try {
        const stream = client.connection?.stream;
        if (stream && !stream.destroyed) stream.destroy();
      } catch (error) { handle.asyncErrors.push(`socket destroy failed: ${String(error)}`); }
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
  return code === '57014' || /Query read timeout/i.test(message) || /statement timeout/i.test(message) || /timed out/i.test(message);
}

async function queryPgBounded<R extends pg.QueryResultRow = pg.QueryResultRow>(
  handle: BoundedPgClient, sql: string, values?: unknown[], timeoutMs = PG_QUERY_TIMEOUT_MS,
): Promise<pg.QueryResult<R>> {
  if (handle.tainted) throw new Error('PG client is tainted/discarded after previous timeout or error');
  let timer: ReturnType<typeof setTimeout> | undefined;
  let clientTimedOut = false;
  const queryPromise = values === undefined ? handle.client.query<R>(sql) : handle.client.query<R>(sql, values);
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => { clientTimedOut = true; reject(new Error(`PG query timed out after ${timeoutMs}ms`)); }, timeoutMs);
  });
  try {
    return await Promise.race([queryPromise, timeoutPromise]);
  } catch (error) {
    if (clientTimedOut || isPgTimeoutError(error)) handle.destroy();
    if (clientTimedOut) queryPromise.catch(() => undefined);
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function closePgClientBounded(
  handle: BoundedPgClient, timeoutMs = PG_CLOSE_TIMEOUT_MS, failures?: string[], label = 'pg client',
): Promise<{ closed: boolean; timedOut: boolean; error: string | null }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  if (handle.tainted) handle.destroy();
  const endPromise = Promise.resolve().then(() => handle.client.end());
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => { timedOut = true; reject(new Error(`${label} end() timed out after ${timeoutMs}ms`)); }, timeoutMs);
  });
  try {
    await Promise.race([endPromise, timeoutPromise]);
    return { closed: true, timedOut: false, error: null };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    if (timedOut) { handle.destroy(); endPromise.catch(() => undefined); }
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
  const name = `s25_${safeLabel}_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  const handle = attachPgErrorGuard(makeAdminClient(adminUrl));
  let connected = false;
  try {
    await handle.client.connect();
    connected = true;
    await queryPgBounded(handle, `CREATE DATABASE ${name}`);
  } finally {
    if (connected || handle.tainted) await closePgClientBounded(handle, PG_CLOSE_TIMEOUT_MS, undefined, `createScenarioDatabase (${name})`);
    else handle.destroy();
  }
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  return { url: url.toString(), name };
}

async function removeAndVerifyTempRoot(tempRoot: string): Promise<{ name: string | null; removed: boolean; accessErrors: string[]; lastError: string | null }> {
  if (!tempRoot) return { name: null, removed: true, accessErrors: [], lastError: null };
  let removed = false;
  const accessErrors: string[] = [];
  let lastError: string | null = null;
  for (let attempt = 0; attempt < 12 && !removed; attempt += 1) {
    try { await rm(tempRoot, { recursive: true, force: true }); } catch (error) { lastError = `rm: ${String(error)}`; }
    try {
      await access(tempRoot);
      if (accessErrors.length === 0) lastError = 'path still exists after rm';
      await delay(250);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') {
        if (accessErrors.length === 0) { removed = true; lastError = null; }
        else { removed = false; break; }
      } else {
        const message = `access ${code ?? 'unknown'}: ${String(error)}`;
        accessErrors.push(message);
        lastError = message;
        await delay(250);
      }
    }
  }
  return { name: path.basename(tempRoot), removed, accessErrors, lastError };
}

type TimedCloseResult = { ok: boolean; timedOut: boolean; error: string | null; durationMs: number };

/** 独立限时执行某个关闭步骤；超时或异常只记录结果，绝不阻塞后续资源清理。 */
async function runBoundedClose(
  label: string, work: () => unknown, timeoutMs = RESOURCE_CLOSE_TIMEOUT_MS,
): Promise<TimedCloseResult> {
  const started = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  try {
    const settled = Promise.resolve().then(work).then(
      () => ({ kind: 'ok' as const }),
      (error) => ({ kind: 'error' as const, error }),
    );
    const result = await Promise.race([
      settled,
      new Promise<{ kind: 'timeout' }>((resolve) => {
        timer = setTimeout(() => { timedOut = true; resolve({ kind: 'timeout' }); }, timeoutMs);
      }),
    ]);
    if (result.kind === 'timeout') {
      return { ok: false, timedOut: true, error: `${label} close timed out after ${timeoutMs}ms`, durationMs: Date.now() - started };
    }
    if (result.kind === 'error') {
      return {
        ok: false, timedOut: false,
        error: `${label} close failed: ${result.error instanceof Error ? result.error.message : String(result.error)}`,
        durationMs: Date.now() - started,
      };
    }
    return { ok: true, timedOut: false, error: null, durationMs: Date.now() - started };
  } finally {
    if (timer) clearTimeout(timer);
    void timedOut;
  }
}

async function stopOwnedChrome(proc: ChildProcess, gracefulWaitMs = CHROME_GRACEFUL_EXIT_WAIT_MS): Promise<{
  pid: number | null; exited: boolean; code: number | null; signal: string | null;
  forced: boolean; gracefulExited: boolean; gracefulWaitExpired: boolean; forcedSignal: string | null;
}> {
  const pid = proc.pid ?? null;
  const exitedNow = () => proc.exitCode !== null || proc.signalCode !== null;
  let forced = false;
  let gracefulWaitExpired = false;
  if (!exitedNow()) {
    const exited = once(proc, 'exit').then(() => true);
    let natural = await Promise.race([exited, delay(gracefulWaitMs).then(() => false)]);
    if (!natural && !exitedNow()) {
      // 先给足 Browser.close 后的自然/优雅退出等待窗口，逾期才强制回收并如实标记 forced。
      gracefulWaitExpired = true;
      forced = true;
      try { proc.kill(); } catch { /* ignore */ }
      natural = await Promise.race([exited, delay(2_000).then(() => false)]);
      if (!natural && !exitedNow()) {
        try { proc.kill('SIGKILL'); } catch { /* ignore */ }
        await Promise.race([exited, delay(2_000).then(() => false)]);
      }
    }
  }
  const exited = exitedNow();
  const code = proc.exitCode;
  const signal = proc.signalCode;
  const gracefulExited = exited && !forced && code === 0 && signal === null;
  return {
    pid, exited, code, signal, forced, gracefulExited, gracefulWaitExpired,
    forcedSignal: forced ? 'SIGTERM' : null,
  };
}

async function finalizeBrowserCleanup(options: {
  adminUrl?: string; evidenceDir: string; protocol?: BrowserProtocol; chrome?: ChildProcess;
  tempRoot: string; scenarioDatabases: string[]; cleanupFailures: string[];
  cleanupWarnings?: string[]; serviceClose?: Record<string, TimedCloseResult>;
  injectedCloseStall?: string | null;
}): Promise<Record<string, unknown>> {
  const {
    adminUrl, evidenceDir, protocol, chrome, tempRoot, scenarioDatabases, cleanupFailures,
    cleanupWarnings = [], serviceClose = null, injectedCloseStall = null,
  } = options;
  let browserClose: TimedCloseResult | null = null;
  try {
    if (protocol) {
      browserClose = await runBoundedClose('browser.Browser.close',
        () => protocol.send('Browser.close', {}, undefined, 3_000), 3_500);
      if (!browserClose.ok) cleanupWarnings.push(browserClose.error ?? 'browser close warning');
      try { protocol.close(); } catch { /* ignore */ }
    }
  } catch (error) { cleanupWarnings.push(`protocol close warning: ${String(error)}`); }
  let chromeStop: Record<string, unknown> | null = null;
  if (chrome) {
    try {
      chromeStop = await stopOwnedChrome(chrome);
      if (!chromeStop.exited) cleanupFailures.push(`chrome still alive pid=${chrome.pid}`);
      else if (chromeStop.forced) cleanupWarnings.push(`chrome forced after graceful wait pid=${chrome.pid} signal=${String(chromeStop.signal)}`);
    } catch (error) { cleanupFailures.push(`chrome stop failed: ${String(error)}`); }
  }
  const tempRootCleanup = await removeAndVerifyTempRoot(tempRoot);
  if (!tempRootCleanup.removed || tempRootCleanup.accessErrors.length > 0) {
    cleanupFailures.push(`tempRoot not confirmed removed: ${tempRootCleanup.name ?? 'uninitialized'}${tempRootCleanup.lastError ? ` (${tempRootCleanup.lastError})` : ''}`);
  }
  const databasesRemaining: string[] = [];
  for (const name of scenarioDatabases) {
    if (!adminUrl) { cleanupFailures.push(`database cleanup skipped (missing adminUrl) for ${name}`); databasesRemaining.push(name); continue; }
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
      if (connected || handle.tainted) await closePgClientBounded(handle, PG_CLOSE_TIMEOUT_MS, cleanupFailures, `database cleanup client (${name})`);
      else handle.destroy();
      if (handle.asyncErrors.length > 0) cleanupFailures.push(`database cleanup client async error (${name}): ${handle.asyncErrors.join('; ')}`);
    }
  }
  if (databasesRemaining.length) cleanupFailures.push(`databases remaining: ${databasesRemaining.join(',')}`);
  const cleanupResult: Record<string, unknown> = {
    ok: cleanupFailures.length === 0, chrome: chromeStop, tempRoot: tempRootCleanup,
    databases: scenarioDatabases.map((name) => ({ name, removed: !databasesRemaining.includes(name) })),
    serviceClose, browserClose, injectedCloseStall, warnings: cleanupWarnings, failures: cleanupFailures,
    recordedAt: new Date().toISOString(),
  };
  try {
    await writeFile(path.join(evidenceDir, 'cleanup.json'), JSON.stringify(cleanupResult, null, 2), 'utf8');
  } catch (error) {
    cleanupFailures.push(`cleanup.json write failed: ${String(error)}`);
    return { ...cleanupResult, ok: false, failures: cleanupFailures };
  }
  return cleanupResult;
}

/* ------------------------------ 注入脚本：网络/WS 观测与 IndexedDB 预置 ------------------------------ */

const INJECTION = `(() => {
  const authDbName = 'nbot.auth.store';
  const openAuthDb = () => new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined' || !indexedDB) { reject(new Error('indexedDB unavailable')); return; }
    let req;
    try { req = indexedDB.open(authDbName, 1); } catch (e) { reject(e); return; }
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: 'key' });
      if (!db.objectStoreNames.contains('sessions')) db.createObjectStore('sessions', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('tombstones')) db.createObjectStore('tombstones', { keyPath: 'id' });
    };
    req.onerror = () => reject(req.error || new Error('open failed'));
    req.onsuccess = () => resolve(req.result);
  });
  const decodeToken = (token) => {
    try {
      if (!token) return null;
      const part = token.split('.')[1];
      const normalized = part.replace(/-/g, '+').replace(/_/g, '/');
      const payload = JSON.parse(atob(normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=')));
      return { sid: payload.sid ?? null, ep: payload.ep ?? null };
    } catch { return null; }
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
      for (const key of Object.keys(headers)) if (key.toLowerCase() === 'authorization') return String(headers[key]);
    } catch {}
    return null;
  };
  const headerNamed = (headers, wanted) => {
    try {
      if (!headers) return null;
      const target = wanted.toLowerCase();
      if (typeof Headers !== 'undefined' && headers instanceof Headers) return headers.get(wanted);
      if (Array.isArray(headers)) {
        const found = headers.find((item) => Array.isArray(item) && String(item[0]).toLowerCase() === target);
        return found ? String(found[1]) : null;
      }
      for (const key of Object.keys(headers)) if (key.toLowerCase() === target) return String(headers[key]);
    } catch {}
    return null;
  };
  const params = new URLSearchParams(location.search);
  const state = {
    phase: params.get('phase') || 'default',
    requests: [], attentionResponses: [], wsConnections: [], wsAuth: [], wsCloses: [], wsEvents: [],
    wsHold: false, heldWs: [], releasedWs: [], wsRawFrames: [], failNextWrite: null, failNextAttentionGet: null,
    holds: [], holdSeq: 0,
  };
  window.__s25 = state;
  window.__s25Errors = [];
  window.addEventListener('error', (event) => {
    try { window.__s25Errors.push(String(event.message || event.error || 'error').slice(0, 200)); } catch {}
  }, true);
  window.addEventListener('unhandledrejection', (event) => {
    try { window.__s25Errors.push('unhandled:' + String(event.reason && event.reason.message || event.reason || '').slice(0, 200)); } catch {}
  });
  window.__s25Sockets = [];
  window.__s25SetWsHold = (value) => { state.wsHold = Boolean(value); return state.wsHold; };
  window.__s25FailNextWrite = (mode) => {
    state.failNextWrite = mode === 'after-commit' || mode === 'before-send' || mode === 'truncate-after-headers' ? mode : null;
    return state.failNextWrite;
  };
  window.__s25FailNextAttentionGet = (mode = 'network') => {
    state.failNextAttentionGet = mode === '403' ? '403' : (mode ? 'network' : null);
    return state.failNextAttentionGet;
  };
  window.__s25ReleaseHeldWs = () => {
    state.wsHold = false;
    const queued = state.heldWs.splice(0);
    for (const item of queued) {
      const socket = window.__s25Sockets[item.socketIndex];
      const handler = typeof item.handler === 'function' ? item.handler : socket && socket.onmessage;
      let delivered = false;
      if (typeof handler === 'function') {
        try { handler.call(socket, { data: item.data }); delivered = true; } catch {}
      }
      state.releasedWs.push({ socketIndex: item.socketIndex, at: now(), type: item.type, delivered, from: item.from });
    }
    return state.releasedWs.slice(-queued.length);
  };
  window.__s25InjectOldFrame = (socketIndex, frame) => {
    const socket = window.__s25Sockets[socketIndex];
    if (!socket) return false;
    const data = JSON.stringify(frame);
    socket.dispatchEvent(new MessageEvent('message', { data }));
    return true;
  };
  if (params.get('holdRefresh') === '1') {
    state.holds.push({ id: ++state.holdSeq, method: 'POST', pathIncludes: '/api/v1/auth/refresh', mode: 'before', state: 'armed' });
  }
  window.__s25HoldNext = (match) => {
    const id = ++state.holdSeq;
    state.holds.push({
      id, method: String(match && match.method || 'GET').toUpperCase(),
      pathIncludes: match && match.path ? String(match.path) : '',
      searchIncludes: match && match.searchIncludes ? String(match.searchIncludes) : '',
      mode: match && match.mode === 'after' ? 'after' : 'before', state: 'armed',
    });
    return id;
  };
  const takeArmedHold = (method, parsed) => {
    for (const hold of state.holds) {
      if (hold.state !== 'armed' || hold.method !== method) continue;
      if (hold.pathIncludes && !parsed.pathname.includes(hold.pathIncludes)) continue;
      if (hold.searchIncludes && !parsed.search.includes(hold.searchIncludes)) continue;
      hold.state = 'taken';
      hold.takenAt = now();
      return hold;
    }
    return null;
  };
  window.__s25ReleaseHold = async (id) => {
    const hold = state.holds.find((item) => item.id === id);
    if (!hold || typeof hold.release !== 'function') return null;
    await hold.release();
    return { id, mode: hold.mode, releasedAt: hold.releasedAt };
  };
  const originalFetch = window.fetch.bind(window);
  window.fetch = async (...args) => {
    const raw = String(args[0]);
    const method = String(args[1]?.method || 'GET').toUpperCase();
    const parsed = new URL(raw, location.href);
    const authTag = tokenTag(headerAuth(args[1]?.headers));
    const attentionProtocol = headerNamed(args[1]?.headers, 'x-nbot-attention-protocol');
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
      } catch { bodyText = String(args[1].body).replace(/("(?:password|accessToken|refreshToken)"\\s*:\\s*")[^"]*(")/g, '$1[REDACTED]$2'); }
    }
    const entry = {
      method, path: parsed.pathname, search: parsed.search, bodyText, authTag, attentionProtocol,
      dropped: null, status: null, errorCode: null, held: false, at: now(),
    };
    state.requests.push(entry);
    const isAttentionGet = method === 'GET' && (
      parsed.pathname === '/api/v1/code/attention' || parsed.pathname === '/api/v1/code/attention/counts' ||
      parsed.pathname.startsWith('/api/v1/code/attention/groups/'));
    if (isAttentionGet && state.failNextAttentionGet) {
      const failure = state.failNextAttentionGet;
      state.failNextAttentionGet = null;
      if (failure === '403') {
        entry.status = 403;
        entry.errorCode = 'FORBIDDEN';
        return new Response(JSON.stringify({ ok: false, error: {
          code: 'FORBIDDEN', message: 'forbidden', userMessage: '无权查看收件箱',
        } }), { status: 403, headers: { 'content-type': 'application/json' } });
      }
      entry.errorCode = 'NETWORK_ERROR_ATTENTION_GET';
      throw new TypeError('attention verification read offline');
    }
    const recordResponse = (response) => {
      entry.status = response.status;
      try {
        response.clone().json().then((json) => {
          if (json && json.ok === false && json.error) entry.errorCode = json.error.code || null;
          if (isAttentionGet) {
            const data = json && json.ok === true && json.data && typeof json.data === 'object' ? json.data : null;
            state.attentionResponses.push({
              at: now(), path: parsed.pathname, search: parsed.search, status: response.status,
              revision: data && typeof data.revision === 'string' ? data.revision : null,
              pendingCount: data && data.counts && typeof data.counts.pendingCount === 'number' ? data.counts.pendingCount : null,
              ignoredCount: data && data.counts && typeof data.counts.ignoredPendingCount === 'number' ? data.counts.ignoredPendingCount : null,
              leadPendingId: data && Array.isArray(data.pending) && data.pending[0] && typeof data.pending[0].id === 'string' ? data.pending[0].id : null,
              dataEpoch: data && typeof data.dataEpoch === 'string' ? data.dataEpoch : null,
              permissionGeneration: data && typeof data.permissionGeneration === 'string' ? data.permissionGeneration : null,
              attentionProtocol,
            });
          }
        }).catch(() => undefined);
      } catch {}
    };
    const hold = takeArmedHold(method, parsed);
    if (hold && hold.mode === 'before') {
      entry.held = true;
      return await new Promise((resolve, reject) => {
        hold.release = async () => {
          try {
            const response = await originalFetch(...args);
            recordResponse(response);
            hold.releasedAt = now();
            resolve(response);
          } catch (error) {
            entry.errorCode = 'NETWORK_ERROR';
            hold.releasedAt = now();
            reject(error);
          }
        };
      });
    }
    const isAttentionWrite = method === 'PATCH' && (parsed.pathname === '/api/v1/code/attention/events' ||
      (parsed.pathname.startsWith('/api/v1/code/attention/events/') && parsed.pathname.endsWith('/read')));
    let failureMode = null;
    if (isAttentionWrite && state.failNextWrite) {
      failureMode = state.failNextWrite;
      state.failNextWrite = null;
      entry.dropped = failureMode;
    }
    if (failureMode === 'before-send') {
      entry.errorCode = 'NETWORK_ERROR_BEFORE_SEND';
      throw new TypeError('network down before send');
    }
    const response = await originalFetch(...args);
    recordResponse(response);
    if (hold && hold.mode === 'after') {
      entry.held = true;
      await new Promise((resolve) => {
        hold.release = async () => {
          hold.releasedAt = now();
          resolve();
        };
      });
      return response;
    }
    if (failureMode === 'after-commit') {
      entry.errorCode = 'RECEIPT_LOST_AFTER_COMMIT';
      throw new TypeError('receipt lost after commit');
    }
    if (failureMode === 'truncate-after-headers') {
      entry.errorCode = 'RESPONSE_BODY_TRUNCATED';
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"ok":true,"data":'));
          controller.error(new TypeError('response body stream truncated'));
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return response;
  };
  const OriginalWebSocket = window.WebSocket;
  window.WebSocket = class extends OriginalWebSocket {
    constructor(url, protocols) {
      super(url, protocols);
      const socketIndex = state.wsConnections.push({ at: now(), url: String(url), socketIndex: state.wsConnections.length }) - 1;
      this.__s25Index = socketIndex;
      window.__s25Sockets.push(this);
      let messageHandler = null;
      Object.defineProperty(this, 'onmessage', {
        configurable: true,
        get() { return messageHandler; },
        set(fn) { messageHandler = fn; },
      });
      this.addEventListener('message', (event) => {
        let type = '';
        try { const parsed = JSON.parse(String(event.data)); type = String(parsed && parsed.type || ''); } catch {}
        state.wsRawFrames.push({ at: now(), socketIndex, type });
        if (state.wsHold) {
          state.heldWs.push({ socketIndex, at: now(), type, data: String(event.data), handler: messageHandler, from: 'real-ws' });
          return;
        }
        if (typeof messageHandler === 'function') {
          try { messageHandler.call(this, event); } catch {}
        }
      });
      this.addEventListener('close', (event) => {
        state.wsCloses.push({ at: now(), code: event.code, reason: event.reason || '', socketIndex });
      });
    }
    send(data) {
      try {
        const parsed = JSON.parse(String(data));
        if (parsed && parsed.type === 'auth') {
          state.wsAuth.push({ at: now(), socketIndex: this.__s25Index, tokenTag: tokenTag(parsed.token), attentionProtocol: parsed.attentionProtocol ?? null });
        }
      } catch {}
      return super.send(data);
    }
  };
  window.__s25RecordWsEvent = (frame) => {
    const payload = frame && frame.payload && typeof frame.payload === 'object' ? frame.payload : {};
    state.wsEvents.push({
      type: String(frame && frame.type || ''), at: now(),
      sid: typeof payload.sid === 'string' ? payload.sid : undefined,
      dataEpoch: typeof payload.dataEpoch === 'string' ? payload.dataEpoch : undefined,
      permissionGeneration: typeof payload.permissionGeneration === 'string' ? payload.permissionGeneration : undefined,
      revision: typeof payload.revision === 'string' ? payload.revision : undefined,
      refetchAll: typeof payload.refetchAll === 'boolean' ? payload.refetchAll : undefined,
      affectedCount: Array.isArray(payload.affectedIds) ? payload.affectedIds.length : undefined,
    });
  };
  window.__s25SeedSession = async (apiBase, auth, serviceGeneration = 0, loginInstanceId) => {
    const db = await openAuthDb();
    const iso = new Date().toISOString();
    const instance = typeof loginInstanceId === 'string' && loginInstanceId
      ? loginInstanceId
      : ((typeof crypto !== 'undefined' && crypto.randomUUID) ? crypto.randomUUID() : 'seed-' + Math.random().toString(16).slice(2));
    const claims = decodeToken(auth.accessToken) || { sid: null, ep: null };
    const record = {
      id: JSON.stringify([apiBase, instance]), apiBase, loginInstanceId: instance, credentialRevision: 1,
      accessToken: auth.accessToken, refreshToken: auth.refreshToken, user: auth.user,
      sid: claims.sid, dataEpoch: claims.ep, createdAt: iso, updatedAt: iso,
    };
    await new Promise((resolve, reject) => {
      const tx = db.transaction(['meta', 'sessions'], 'readwrite');
      const meta = tx.objectStore('meta');
      meta.put({ key: 'selection', apiBase, serviceGeneration, updatedAt: iso });
      tx.objectStore('sessions').put(record);
      meta.put({ key: 'current:' + apiBase, apiBase, loginInstanceId: instance, updatedAt: iso });
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error || new Error('seed abort'));
      tx.onerror = () => reject(tx.error || new Error('seed error'));
    });
    db.close();
    return { apiBase, loginInstanceId: instance, credentialRevision: 1 };
  };
  window.__s25UpdateSessionToken = async (apiBase, accessToken) => {
    const db = await openAuthDb();
    const iso = new Date().toISOString();
    let out = null;
    await new Promise((resolve, reject) => {
      const tx = db.transaction(['meta', 'sessions'], 'readwrite');
      const meta = tx.objectStore('meta');
      const sessions = tx.objectStore('sessions');
      const selReq = meta.get('selection');
      const ptrReq = meta.get('current:' + apiBase);
      let sel = null; let ptr = null; let n = 2;
      const ready = () => {
        n -= 1; if (n > 0) return;
        sel = selReq.result || null; ptr = ptrReq.result || null;
        if (!sel || !ptr || !ptr.loginInstanceId) { resolve(); return; }
        const id = JSON.stringify([apiBase, ptr.loginInstanceId]);
        const getReq = sessions.get(id);
        getReq.onsuccess = () => {
          const existing = getReq.result;
          if (!existing) { resolve(); return; }
          const claims = decodeToken(accessToken) || { sid: existing.sid, ep: existing.dataEpoch };
          out = { loginInstanceId: existing.loginInstanceId, credentialRevision: existing.credentialRevision };
          sessions.put({ ...existing, accessToken, sid: claims.sid ?? existing.sid, dataEpoch: claims.ep ?? existing.dataEpoch, updatedAt: iso });
        };
        getReq.onerror = () => reject(getReq.error);
      };
      selReq.onsuccess = ready; ptrReq.onsuccess = ready;
      selReq.onerror = () => reject(selReq.error); ptrReq.onerror = () => reject(ptrReq.error);
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error || new Error('update abort'));
      tx.onerror = () => reject(tx.error || new Error('update error'));
    });
    db.close();
    return out;
  };
  window.__s25ReadSession = async (apiBase) => {
    const db = await openAuthDb();
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(['meta', 'sessions', 'tombstones'], 'readonly');
        const meta = tx.objectStore('meta');
        const sessions = tx.objectStore('sessions');
        const tombstones = tx.objectStore('tombstones');
        const selReq = meta.get('selection');
        const ptrReq = meta.get('current:' + apiBase);
        let sel = null; let ptr = null; let n = 2;
        const finish = () => {
          sel = selReq.result || null; ptr = ptrReq.result || null;
          if (!sel || !ptr || !ptr.loginInstanceId) { resolve({ selection: sel, pointer: ptr, session: null, tombstone: null }); return; }
          const id = JSON.stringify([apiBase, ptr.loginInstanceId]);
          const sesReq = sessions.get(id);
          const tombReq = tombstones.get(id);
          let m = 2;
          const done = () => {
            m -= 1; if (m > 0) return;
            resolve({ selection: sel, pointer: ptr, session: sesReq.result || null, tombstone: tombReq.result || null });
          };
          sesReq.onsuccess = done; tombReq.onsuccess = done;
          sesReq.onerror = () => reject(sesReq.error); tombReq.onerror = () => reject(tombReq.error);
        };
        const ready = () => { n -= 1; if (n > 0) return; finish(); };
        selReq.onsuccess = ready; ptrReq.onsuccess = ready;
        selReq.onerror = () => reject(selReq.error); ptrReq.onerror = () => reject(ptrReq.error);
      });
    } finally { db.close(); }
  };
})();`;

const HARNESS_SOURCE = `
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { AuthProvider, useAuth } from '/src/context/AuthContext.tsx';
import { buildAttentionOwnershipKey, useCodeAttention } from '/src/hooks/useCodeAttention.ts';
import {
  attentionGenerationKey,
  readAccessTokenContext,
  readAttentionContextMetadata,
  type AttentionContextMetadata,
} from '/src/lib/wsClient.ts';

const noop = () => undefined;

function Harness() {
  const auth = useAuth();
  const tokenCtx = readAccessTokenContext(auth.accessToken);
  const tokenKey = JSON.stringify([
    auth.apiBase, auth.user?.id ?? '', auth.authGeneration, tokenCtx.sid ?? '', tokenCtx.dataEpoch ?? '',
  ]);
  const [observed, setObserved] = useState<{ key: string; meta: AttentionContextMetadata }>({ key: tokenKey, meta: {} });
  const activeMeta = observed.key === tokenKey ? observed.meta : {};
  const sid = activeMeta.sid ?? tokenCtx.sid ?? undefined;
  const dataEpoch = activeMeta.dataEpoch ?? tokenCtx.dataEpoch ?? undefined;
  const permissionGeneration = activeMeta.permissionGeneration ?? undefined;
  const attentionContext = useMemo<AttentionContextMetadata>(
    () => ({ sid, dataEpoch, permissionGeneration }), [sid, dataEpoch, permissionGeneration]
  );
  const contextKey = attentionGenerationKey({
    apiBase: auth.apiBase, userId: auth.user?.id ?? null, authGeneration: auth.authGeneration,
    serviceGeneration: auth.serviceGeneration, sid: sid ?? null, dataEpoch: dataEpoch ?? null,
    permissionGeneration: permissionGeneration ?? null,
  });
  const ownershipKey = buildAttentionOwnershipKey({
    apiBase: auth.apiBase, serviceGeneration: auth.serviceGeneration, loginInstanceId: auth.loginInstanceId,
    authGeneration: auth.authGeneration, userId: auth.user?.id, role: auth.user?.role,
    sid, dataEpoch,
  });
  const onObserve = useCallback((meta: AttentionContextMetadata) => {
    setObserved((prev) => {
      const base = prev.key === tokenKey ? prev.meta : {};
      return { key: tokenKey, meta: { ...base, ...meta } };
    });
  }, [tokenKey]);
  useEffect(() => auth.subscribeWs((event) => {
    if (event.type === 'ws.connected') {
      const meta = readAttentionContextMetadata((event.payload ?? {}) as Record<string, unknown>);
      if (Object.keys(meta).length) onObserve(meta);
    }
    try { (window as any).__s25RecordWsEvent?.(event); } catch {}
  }), [auth, onObserve]);
  const [open, setOpen] = useState(true);
  const attention = useCodeAttention({
    api: auth.api,
    ownerId: auth.user?.role === 'owner' ? auth.user.id : null,
    authGeneration: auth.authGeneration,
    open,
    contextKey,
    ownershipKey,
    attentionContext,
    onObserveAttentionContext: onObserve,
    subscribeWs: auth.subscribeWs,
    subscribeWsState: auth.subscribeWsState,
    onDenied: noop,
    onSessionUnavailable: noop,
  });
  const state = {
    user: auth.user?.id ?? null,
    role: auth.user?.role ?? null,
    accessToken: auth.accessToken,
    revokedReason: auth.revokedReason,
    authGeneration: auth.authGeneration,
    loginInstanceId: auth.loginInstanceId,
    wsState: auth.wsConnectionState,
    counts: attention.summary ? attention.summary.counts : null,
    revision: attention.summary?.revision ?? null,
    loading: attention.loading,
    busy: attention.busy,
    error: attention.error,
    unknownWrite: attention.unknownWrite?.message ?? null,
    unknownWriteId: attention.unknownWrite?.id ?? null,
    unknownWriteAction: attention.unknownWrite?.action ?? null,
    unknownWriteOperationId: attention.unknownWrite?.operationId ?? null,
    denied: attention.denied,
    open,
    authStorageError: auth.authStorageError,
    pending: attention.pages?.pending.pending.map((item) => ({
      id: item.id, readAt: item.readAt, ignoredAt: item.ignoredAt,
    })) ?? [],
    ignored: attention.pages?.ignored.ignored.map((item) => ({
      id: item.id, readAt: item.readAt, ignoredAt: item.ignoredAt,
    })) ?? [],
    recent: attention.pages?.recent.recent.flatMap((group) => group.items.map((item) => ({
      id: item.id, readAt: item.readAt, ignoredAt: item.ignoredAt, groupId: group.id,
    }))) ?? [],
    pendingNextCursor: attention.pages?.pending.nextCursor ?? null,
    pendingRevision: attention.pages?.pending.revision ?? null,
    dataEpoch,
    sid: sid ?? null,
    permissionGeneration: permissionGeneration ?? null,
  };
  useEffect(() => {
    const api = window as any;
    const pendingLength = attention.pages?.pending.pending.length ?? 0;
    if (pendingLength > (api.__s25MaxPending ?? 0)) api.__s25MaxPending = pendingLength;
    api.__s25State = state;
    api.__s25Actions = {
      loginAs: async (authData: any) => auth.setSession({
        kind: 'login', auth: authData,
        origin: { apiBase: auth.apiBase, serviceGeneration: auth.serviceGeneration },
      }),
      logout: () => auth.logout(),
      staleWrite: async (action: string, id: string, epoch: string) => {
        try {
          const identity = auth.api.captureRequestIdentity();
          await auth.api.patchCodeAttentionEvents(action as any, [id], undefined, identity, epoch);
          return { ok: true };
        } catch (error: any) {
          return { ok: false, status: error?.status ?? null, code: error?.code ?? null };
        }
      },
      refresh: () => attention.refresh(),
      setOpen: async (value: boolean) => setOpen(Boolean(value)),
      loadPage: () => attention.loadPage('pending'),
      read: (id: string) => attention.update({ id, action: 'read' }),
      ignore: (id: string) => attention.update({ id, action: 'ignore' }),
      unignore: (id: string) => attention.update({ id, action: 'unignore' }),
      checkMe: () => auth.api.getMe().then((res: any) => ({ ok: true, userId: res?.user?.id ?? null }))
        .catch((error: any) => ({ ok: false, status: error?.status ?? null, code: error?.code ?? null })),
    };
    api.__s25Ready = true;
  });
  const renderRow = (item: any) => (
    <li key={item.id} data-testid={'row-' + item.id}>
      <span>{item.id}|{item.readAt ? 'read' : 'unread'}|{item.ignoredAt ? 'ignored' : 'visible'}</span>
      <button type="button" data-testid={'read-' + item.id} onClick={() => void attention.update({ id: item.id, action: 'read' })}>read</button>
      <button type="button" data-testid={'ignore-' + item.id}
        onClick={() => void attention.update({ id: item.id, action: item.ignoredAt ? 'unignore' : 'ignore' })}>
        {item.ignoredAt ? 'unignore' : 'ignore'}
      </button>
    </li>
  );
  return (
    <div>
      <div data-testid="user">{auth.user?.id ?? 'none'}</div>
      <div data-testid="sid">{sid ?? ''}</div>
      <div data-testid="revoked">{auth.revokedReason ?? ''}</div>
      <div data-testid="counts">{attention.summary ? String(attention.summary.counts.pendingCount) : 'none'}</div>
      <div data-testid="loading">{attention.loading ? '1' : '0'}</div>
      <div data-testid="busy">{attention.busy ?? ''}</div>
      <div data-testid="error">{attention.error ?? ''}</div>
      <button type="button" data-testid="refresh" onClick={() => void attention.refresh()}>refresh</button>
      <button type="button" data-testid="load-page" onClick={() => void attention.loadPage('pending')}>load-page</button>
      <ul data-testid="pending-list">{attention.pages?.pending.pending.map(renderRow)}</ul>
      <ul data-testid="ignored-list">{attention.pages?.ignored.ignored.map(renderRow)}</ul>
      <ul data-testid="recent-list">
        {attention.pages?.recent.recent.map((group) => (
          <li key={group.id} data-testid={'group-' + group.id}>{group.items.map(renderRow)}</li>
        ))}
      </ul>
    </div>
  );
}

createRoot(document.getElementById('root')!).render(
  <AuthProvider><Harness /></AuthProvider>
);
`;

const HARNESS_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>S25 harness</title></head>
<body><div id="root"></div><script type="module" src="/__s25_harness.tsx"></script></body></html>`;

/** 失败诊断仅回传白名单字段并脱敏；绝不读取/落盘原始会话状态、令牌、表达式或自由异常正文。 */
const SAFE_FAILURE_DEBUG_EXPRESSION = `(function () {
  function tag(value) {
    if (!value) return null;
    var token = String(value).replace(/^Bearer\\s+/i, '');
    var hash = 2166136261;
    for (var index = 0; index < token.length; index += 1) {
      hash ^= token.charCodeAt(index);
      hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0).toString(16);
  }
  function safeText(value) {
    if (typeof value !== 'string') return null;
    return value.replace(/eyJ[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+/g, '[REDACTED]')
      .replace(/("(?:accessToken|refreshToken|password|token|authorization)"\\s*:\\s*")[^"]*(")/gi, '$1[REDACTED]$2')
      .replace(/Bearer\\s+[A-Za-z0-9._~+\\/-]+/gi, 'Bearer [REDACTED]').slice(0, 400);
  }
  var st = window.__s25State || null;
  var s = window.__s25 || null;
  var state = st ? {
    user: st.user || null, role: st.role || null, sid: typeof st.sid === 'string' ? st.sid : null,
    dataEpoch: typeof st.dataEpoch === 'string' ? st.dataEpoch : null,
    permissionGeneration: typeof st.permissionGeneration === 'string' ? st.permissionGeneration : null,
    loading: Boolean(st.loading), busy: typeof st.busy === 'string' ? safeText(st.busy) : null,
    error: typeof st.error === 'string' ? safeText(st.error) : null,
    unknownWrite: typeof st.unknownWrite === 'string' ? safeText(st.unknownWrite) : null,
    revokedReason: typeof st.revokedReason === 'string' ? safeText(st.revokedReason) : null,
    authStorageError: typeof st.authStorageError === 'string' ? safeText(st.authStorageError) : null,
    counts: st.counts || null,
    tokenTag: tag(st.accessToken),
    pendingIds: Array.isArray(st.pending) ? st.pending.map(function (item) { return item && item.id; }) : [],
    ignoredIds: Array.isArray(st.ignored) ? st.ignored.map(function (item) { return item && item.id; }) : [],
    recentIds: Array.isArray(st.recent) ? st.recent.map(function (item) { return item && item.id; }) : [],
    unknownWriteId: typeof st.unknownWriteId === 'string' ? st.unknownWriteId : null,
    unknownWriteAction: typeof st.unknownWriteAction === 'string' ? st.unknownWriteAction : null,
    open: Boolean(st.open)
  } : null;
  var browser = s ? {
    phase: typeof s.phase === 'string' ? s.phase : null,
    requests: (s.requests || []).slice(-80).map(function (r) {
      return {
        method: r.method, path: r.path, search: r.search, status: r.status, errorCode: r.errorCode,
        authTag: r.authTag, attentionProtocol: r.attentionProtocol, dropped: r.dropped, held: r.held,
        at: r.at, bodyText: safeText(r.bodyText)
      };
    }),
    attentionResponses: (s.attentionResponses || []).slice(-30),
    wsCloses: (s.wsCloses || []).slice(-20),
    wsAuth: (s.wsAuth || []).slice(-20),
    wsEvents: (s.wsEvents || []).slice(-30),
    heldWs: (s.heldWs || []).slice(-20).map(function (item) {
      return { socketIndex: item.socketIndex, at: item.at, type: item.type, from: item.from };
    }),
    releasedWs: (s.releasedWs || []).slice(-20)
  } : null;
  return JSON.stringify({
    href: location.pathname + location.search, title: document.title,
    bodyPreview: safeText((document.body && document.body.innerText || '').slice(0, 300)),
    errors: Array.isArray(window.__s25Errors) ? window.__s25Errors.slice(-10).map(function (item) { return safeText(item); }) : [],
    bellLabel: (function () {
      var el = document.querySelector('button[aria-label^="打开「需要你」"]');
      return el ? el.getAttribute('aria-label') : null;
    })(),
    dialogPresent: Boolean(document.querySelector('dialog[aria-label="需要你"]')),
    state: state, browser: browser
  });
})()`;

/* ------------------------------ 主流程 ------------------------------ */

type SessionInfo = {
  label: string; auth: AuthData; username: string; password: string; sid: string; dataEpoch: string;
  userId: string; role: 'owner' | 'family'; tv: number;
};

async function main() {
  const adminUrl = process.env.NBOT_S25_ADMIN_DATABASE_URL ?? process.env.NBOT_DISPATCH_TEST_POSTGRES_URL;
  check(adminUrl, '必须提供隔离 PostgreSQL 16.13 管理连接（NBOT_DISPATCH_TEST_POSTGRES_URL 或 NBOT_S25_ADMIN_DATABASE_URL）');
  const evidenceRoot = process.env.NBOT_S25_EVIDENCE_DIR ?? path.join(
    process.env.NBOT_EVIDENCE_ROOT ?? path.resolve('tmp'), 'M2-R2', 'S25', `browser-${Date.now()}`,
  );
  const evidenceDir = await realpath(await mkdir(evidenceRoot, { recursive: true }).then(() => evidenceRoot));
  const scenarioDatabases: string[] = [];
  const cleanupFailures: string[] = [];
  const cleanupWarnings: string[] = [];
  const injectedCloseStall = process.env.NBOT_S25_STUCK_CLEANUP === 'vite' ? 'vite.close' : null;
  const negativeFailureMode = process.env.NBOT_S25_NEGATIVE_FAILURE === '1';
  let tempRoot = '';
  let chromeDir = '';
  let chrome: ChildProcess | undefined;
  let protocol: BrowserProtocol | undefined;
  let vite: ViteDevServer | undefined;
  let bundle: AppBundle | undefined;
  let worker: WebSocket | undefined;
  let workerClosed = false;
  let workerHeartbeatTimer: ReturnType<typeof setInterval> | undefined;
  let runError: unknown = null;
  let summary: Record<string, unknown> | null = null;
  let cleanupResult: Record<string, unknown> | null = null;
  let appDebugSession: string | null = null;

  try {
    tempRoot = await mkdtemp(path.join(os.tmpdir(), 'nbot-s25-browser-'));
    chromeDir = path.join(tempRoot, 'chrome');
    await mkdir(chromeDir, { recursive: true });
    const serverModule = pathToFileURL(path.resolve('apps/server/src/app.ts')).href;
    const { createApp } = await import(serverModule) as { createApp: (options: object) => Promise<AppBundle> };
    const authModule = await import(pathToFileURL(path.resolve('apps/server/src/services/authService.ts')).href) as {
      signAccessToken: (payload: { sub: string; role: string; tv: number; sid?: string; ep?: string }, secret: string, ttlSeconds?: number) => string;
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
      `http://127.0.0.1:${port}/json/version`, DEBUG_HTTP_TIMEOUT_MS,
    );
    check(typeof version?.webSocketDebuggerUrl === 'string' && version.webSocketDebuggerUrl.length > 0,
      '调试端点 /json/version 未返回有效的 webSocketDebuggerUrl');
    protocol = await BrowserProtocol.connect(version.webSocketDebuggerUrl, CDP_CONNECT_TIMEOUT_MS);

    const database = await createScenarioDatabase(adminUrl, 'renewal');
    scenarioDatabases.push(database.name);
    const jwtSecret = randomUUID();
    const hubOptions = {
      databaseUrl: database.url, jwtSecret, workerToken: randomUUID(),
      masterKey: 'nbot-s25-master-key-32bytes-safe!!', backupKey: 'nbot-s25-backup-enc-key-32bytes!!',
      logger: false, enableBackupScheduler: false, workerGraceMs: 60,
    };
    bundle = await createApp(hubOptions);
    // 收尾可能因服务关闭超时后立即 DROP DATABASE (FORCE)；挂上 pg Pool 错误监听避免空闲连接被终止时触发未处理 error 事件。
    const bundlePool = ((bundle.dbContext as unknown as {
      db?: { $client?: { on?: (event: string, listener: (...args: unknown[]) => void) => unknown } };
    }).db)?.$client;
    if (bundlePool?.on) bundlePool.on('error', () => undefined);
    const hubUrl = await bundle.app.listen({ host: '127.0.0.1', port: 0 });
    const hubCallWithHeaders = async <T = unknown>(method: string, url: string, body?: object, token?: string, withProtocol = true) => {
      const response = await fetch(`${hubUrl}${url}`, {
        method,
        headers: {
          ...(body ? { 'content-type': 'application/json' } : {}),
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(withProtocol ? { 'x-nbot-attention-protocol': '1' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      const text = await response.text();
      let json: { ok?: boolean; data?: T; error?: { code?: string; message?: string } } = {};
      try { json = JSON.parse(text) as typeof json; } catch { /* keep raw status */ }
      return { status: response.status, json, text };
    };
    const hubCall = <T = unknown>(method: string, url: string, body?: object, token?: string) =>
      hubCallWithHeaders<T>(method, url, body, token, true);
    // 旧客户端探针：真实无协议头的请求，用于建立旧端模式/旧检查点对照。
    const hubCallNoProtocol = <T = unknown>(method: string, url: string, body?: object, token?: string) =>
      hubCallWithHeaders<T>(method, url, body, token, false);
    const ownerPassword = `Test-Owner-${randomUUID()}`;
    const ownerUsername = `s25_owner_${randomUUID().slice(0, 8)}`;
    const setup = await hubCall<AuthData>('POST', '/api/v1/auth/setup-owner', {
      username: ownerUsername, displayName: 'S25主人', password: ownerPassword,
    });
    check(setup.status === 201 && setup.json.data, `setup-owner 失败: ${setup.status}`);
    const setupAuth = setup.json.data;
    const ownerId = setupAuth.user.id;
    const epochRow = (await bundle.dbContext.query<{ data_epoch: string }>(
      'SELECT data_epoch::text AS data_epoch FROM backup_restore_data_epoch WHERE singleton'))[0];
    check(epochRow?.data_epoch, '缺少数据代控制记录');
    const dataEpoch = epochRow.data_epoch;
    const userRow = (await bundle.dbContext.query<{ token_version: number }>(
      'SELECT token_version FROM users WHERE id = $1::uuid', [ownerId]))[0];
    check(userRow, '缺少主人账号');
    const tokenVersion = Number(userRow.token_version);
    const setupClaims = decodeTokenClaims(setupAuth.accessToken);
    check(setupClaims.sid && setupClaims.ep === dataEpoch, '初始登录令牌缺少 sid/dataEpoch 声明');

    const signToken = (session: SessionInfo, ttlSeconds: number): string => {
      const token = authModule.signAccessToken(
        { sub: session.userId, role: session.role, tv: session.tv, sid: session.sid, ep: session.dataEpoch }, jwtSecret, ttlSeconds,
      );
      const claims = decodeTokenClaims(token);
      check(claims.sid === session.sid && claims.ep === session.dataEpoch, '签名令牌声明与登录不匹配');
      return token;
    };
    const userTokenVersion = async (userId: string): Promise<number> => {
      const [row] = await bundle!.dbContext.query<{ token_version: number }>(
        'SELECT token_version FROM users WHERE id = $1::uuid', [userId]);
      check(row, '缺少目标账号');
      return Number(row.token_version);
    };
    const loginSession = async (label: string): Promise<SessionInfo> => {
      const res = await hubCall<AuthData>('POST', '/api/v1/auth/login', {
        username: ownerUsername, password: ownerPassword, deviceType: 'web', deviceLabel: `S25 ${label}`,
      });
      check(res.status === 200 && res.json.data, `登录 ${label} 失败: ${res.status}`);
      const claims = decodeTokenClaims(res.json.data.accessToken);
      check(claims.sid && claims.ep, `登录 ${label} 缺少 sid/ep`);
      return {
        label, auth: res.json.data, username: ownerUsername, password: ownerPassword, sid: claims.sid, dataEpoch: claims.ep,
        userId: ownerId, role: 'owner', tv: tokenVersion,
      };
    };
    const sessionA: SessionInfo = {
      label: 'A', auth: setupAuth, username: ownerUsername, password: ownerPassword, sid: setupClaims.sid, dataEpoch: setupClaims.ep!,
      userId: ownerId, role: 'owner', tv: tokenVersion,
    };
    const sessionB = await loginSession('B');
    const sessionC = await loginSession('C');
    const sessionD = await loginSession('D');
    const sessionE = await loginSession('E');
    const sessionRaceOwner = await loginSession('raceOwner');
    const sessionApp = await loginSession('app-real');
    // 家人账户走真实邀请与加入入口，用于真实主人↔家人双向换主体竞态。
    const familyUsername = `s25_family_${randomUUID().slice(0, 8)}`;
    const familyPassword = `Test-Family-${randomUUID()}`;
    const invite = await hubCall<{ code: string }>('POST', '/api/v1/family/invites', { maxUses: 1 }, sessionA.auth.accessToken);
    check((invite.status === 201 || invite.status === 200) && invite.json.data?.code, `创建家庭邀请失败: ${invite.status}`);
    const joined = await hubCall<AuthData>('POST', '/api/v1/auth/join-invite', {
      username: familyUsername, displayName: 'S25家人', password: familyPassword, inviteCode: invite.json.data!.code,
    });
    check((joined.status === 201 || joined.status === 200) && joined.json.data, `家人加入失败: ${joined.status} ${joined.text.slice(0, 160)}`);
    const familyAuth = joined.json.data!;
    const familyClaims = decodeTokenClaims(familyAuth.accessToken);
    check(familyClaims.sid && familyClaims.ep, '家人登录缺少 sid/ep 声明');
    const familyUserId = familyAuth.user.id;
    const familySession: SessionInfo = {
      label: 'F', auth: familyAuth, username: familyUsername, password: familyPassword, sid: familyClaims.sid,
      dataEpoch: familyClaims.ep!, userId: familyUserId, role: 'family', tv: await userTokenVersion(familyUserId),
    };
    const familyDirectStatus = await hubCall('GET', '/api/v1/code/attention/counts', undefined, familyAuth.accessToken);
    check(familyDirectStatus.status === 403, `家人直接读取主人收件箱应 403，实际 ${familyDirectStatus.status}`);

    /* ---------- Worker 替身：创建真实审批/提问事项 ---------- */
    const workerInstallId = randomUUID();
    const workerReceiptStoreId = randomUUID();
    const connectWorker = async (): Promise<void> => {
      if (workerClosed) return;
      const socket = new WebSocket(`${hubUrl.replace(/^http/, 'ws')}/ws/worker`, {
        headers: { 'x-worker-token': hubOptions.workerToken },
      });
      worker = socket;
      await once(socket, 'open');
      const sendHeartbeat = () => {
        if (workerClosed || socket.readyState !== WebSocket.OPEN) return;
        try {
          socket.send(JSON.stringify({
            type: 'worker.heartbeat',
            payload: { agents: { codex: { ready: true } }, lastHeartbeatAt: new Date().toISOString() },
          }));
        } catch { /* ignore */ }
      };
      const heartbeatTimer = setInterval(sendHeartbeat, 5_000);
      heartbeatTimer.unref?.();
      workerHeartbeatTimer = heartbeatTimer;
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
        clearInterval(heartbeatTimer);
        if (workerHeartbeatTimer === heartbeatTimer) workerHeartbeatTimer = undefined;
        if (!workerClosed) setTimeout(() => { void connectWorker().catch(() => undefined); }, 250);
      });
      socket.send(JSON.stringify({
        type: 'worker.hello',
        payload: { installId: workerInstallId, nodeKey: 's25-worker', agents: { codex: { ready: true } }, dispatchProtocol: 1,
          authorizationSync: 3, receiptStoreId: workerReceiptStoreId },
      }));
      sendHeartbeat();
    };
    await connectWorker();
    await until(() => bundle!.workerHub.isQueueDispatchReady(), Boolean, 'Worker 注册');
    const projectPath = path.join(tempRoot, 'project');
    await mkdir(projectPath, { recursive: true });
    const project = await hubCall<{ id: string }>('POST', '/api/v1/code/projects', { name: 'S25 隔离项目', absPath: projectPath }, sessionA.auth.accessToken);
    check(project.status === 201 || project.status === 200, `创建项目失败: ${project.status}`);
    const session = await hubCall<{ id: string }>('POST', '/api/v1/code/sessions', {
      projectId: project.json.data!.id, agentId: 'codex', permissionMode: 'approval', runtimeKind: 'acp',
    }, sessionA.auth.accessToken);
    check(session.status === 201 || session.status === 200, `创建会话失败: ${session.status}`);
    const codeSessionId = session.json.data!.id;
    const clientMsgId = randomUUID();
    const runId = randomUUID();
    await bundle.dbContext.query(`UPDATE code_sessions SET status='running', dispatch_seq='1', active_dispatch_seq='1',
      active_dispatch_client_msg_id=$2, active_run_id=$3 WHERE id=$1::uuid`, [codeSessionId, clientMsgId, runId]);
    await bundle.dbContext.query(`INSERT INTO code_messages (code_session_id,sender_type,content,client_msg_id,dispatch_seq,
      dispatch_transport_state,dispatch_run_id) VALUES ($1::uuid,'owner','S25 续期验证',$2,'1','invoked',$3)`,
      [codeSessionId, clientMsgId, runId]);
    const baseFrame = { sessionId: codeSessionId, clientMsgId, runId, dispatchSeq: '1' };
    const sendApproval = (workerReqId: string, commandText: string) => worker!.send(JSON.stringify({
      type: 'code.approval.requested', payload: { ...baseFrame, workerReqId, actionType: 'terminal_exec', commandText },
    }));
    const createPendingApprovalEvent = async (commandText: string): Promise<string> => {
      sendApproval(randomUUID(), commandText);
      return await until(async () => {
        const [row] = await bundle!.dbContext.query<{ id: string }>(
          `SELECT e.id::text AS id FROM code_attention_events e
             JOIN code_approvals a ON a.id = e.source_id
            WHERE e.owner_user_id = $1::uuid AND a.command_text = $2
            ORDER BY e.occurred_at DESC LIMIT 1`, [ownerId, commandText]);
        return row?.id ?? null;
      }, Boolean, `新审批事项落库 ${commandText}`, 15_000) as string;
    };
    const sendQuestion = (reqId: string, title: string) => worker!.send(JSON.stringify({
      type: 'code.question.requested',
      payload: {
        ...baseFrame, reqId, title, questions: [{
          id: 'confirm', title: '是否继续执行？', required: true, multiple: false, allowCustom: false,
          options: [{ id: 'yes', label: '继续' }, { id: 'no', label: '停止' }],
        }],
      },
    }));
    const initialApprovalCount = DEFAULT_LIST_LIMIT + 2;
    for (let index = 0; index < initialApprovalCount; index += 1) {
      sendApproval(randomUUID(), `echo s25-renewal-${index}`);
    }
    sendQuestion(randomUUID(), 'S25 续期提问');
    const initialPendingTotal = initialApprovalCount + 1;
    const pendingTotalAfterLive = initialPendingTotal + 1;
    await until(async () => {
      const res = await hubCall<{ counts: { pendingCount: number } }>('GET', '/api/v1/code/attention/counts', undefined, sessionA.auth.accessToken);
      return res.status === 200 && res.json.data?.counts.pendingCount === initialPendingTotal;
    }, Boolean, '真实待办写入', 30_000);
    const page1 = await hubCall<{ pending: Array<{ id: string }>; nextCursor: string | null; revision: string; dataEpoch?: string }>(
      'GET', `/api/v1/code/attention?view=pending&limit=${DEFAULT_LIST_LIMIT}`, undefined, sessionA.auth.accessToken,
    );
    check(page1.status === 200 && page1.json.data?.pending.length === DEFAULT_LIST_LIMIT && page1.json.data.nextCursor,
      `真实待办首页或游标不符合预期: ${page1.status} ${page1.text.slice(0, 200)}`);
    const page2 = await hubCall<{ pending: Array<{ id: string }> }>(
      'GET', `/api/v1/code/attention?view=pending&limit=${DEFAULT_LIST_LIMIT}&cursor=${encodeURIComponent(page1.json.data.nextCursor)}`,
      undefined, sessionA.auth.accessToken,
    );
    check(page2.status === 200 && page2.json.data?.pending.length === initialPendingTotal - DEFAULT_LIST_LIMIT,
      `真实待办第二页数量不符合预期: ${page2.status} ${JSON.stringify(page2.json.data?.pending?.length)}`);
    const readId = page1.json.data.pending[0]!.id;
    const ignoreId = page1.json.data.pending[1]!.id;
    const raceId = page1.json.data.pending[2]!.id;
    const page2FirstId = page2.json.data.pending[0]!.id;
    const allIds = [...page1.json.data.pending.map((item) => item.id), ...page2.json.data.pending.map((item) => item.id)];

    /* ---------- 隔离 Vite 页面：虚拟 S25 harness + API/WS 代理 ---------- */
    const harnessVirtualPath = path.resolve('apps/web', '__s25_harness.tsx').replace(/\\/g, '/');
    const s25Plugin: Plugin = {
      name: 's25-browser-harness',
      resolveId(id) {
        const normalized = id.replace(/\\/g, '/');
        if (normalized === '/__s25_harness.tsx' || normalized === harnessVirtualPath) return harnessVirtualPath;
        return null;
      },
      load(id) {
        if (id.replace(/\\/g, '/') === harnessVirtualPath) return HARNESS_SOURCE;
        return null;
      },
      configureServer(server) {
        server.middlewares.use((req, res, next) => {
          if (req.url && req.url.startsWith('/__s25.html')) {
            void server.transformIndexHtml(req.url, HARNESS_HTML).then((html) => {
              res.setHeader('content-type', 'text/html; charset=utf-8');
              res.end(html);
            }).catch(next);
            return;
          }
          next();
        });
      },
    };
    vite = await createViteServer({
      root: path.resolve('apps/web'), configFile: path.resolve('apps/web/vite.config.ts'), logLevel: 'silent',
      plugins: [s25Plugin],
      server: {
        host: '127.0.0.1', port: 0,
        proxy: {
          '/api': { target: hubUrl, changeOrigin: true },
          '/ws': { target: hubUrl.replace(/^http/, 'ws'), ws: true },
        },
      },
    });
    await vite.listen();
    if (injectedCloseStall === 'vite.close') {
      // 收尾卡住负例：替换真实 vite.close 为永不完成，验证独立限时且不阻塞后续资源清理。
      (vite as unknown as { close: () => Promise<void> }).close = () => new Promise<void>(() => undefined);
    }
    const viteAddress = vite.httpServer?.address();
    check(viteAddress && typeof viteAddress !== 'string', '隔离 Web 未监听');
    const webUrl = `http://127.0.0.1:${viteAddress.port}`;

    const browserContext = await protocol.send<{ browserContextId: string }>('Target.createBrowserContext', {});
    const browserContextId = browserContext.browserContextId;
    const target = await protocol.send<{ targetId: string }>('Target.createTarget', { url: 'about:blank', browserContextId });
    const attached = await protocol.send<{ sessionId: string }>('Target.attachToTarget', { targetId: target.targetId, flatten: true });
    const browser = attached.sessionId;
    await protocol.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false }, browser);
    await protocol.send('Runtime.enable', {}, browser);
    await protocol.send('Page.enable', {}, browser);
    await protocol.send('Page.addScriptToEvaluateOnNewDocument', { source: INJECTION }, browser);

    // 失败诊断严禁回显表达式、登录参数或异常原文（旧实现曾把含运行时 JWT 的表达式与原始状态写入日志）。
    const evaluateIn = async <T>(sessionId: string, expression: string, label = 'browser-eval'): Promise<T> => {
      const result = await protocol!.send<{
        result: { value?: T };
        exceptionDetails?: { text?: unknown; lineNumber?: unknown; columnNumber?: unknown };
      }>('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId);
      if (result.exceptionDetails) {
        const ex = result.exceptionDetails;
        const safe = {
          stage: label.slice(0, 80),
          line: typeof ex.lineNumber === 'number' ? ex.lineNumber : null,
          column: typeof ex.columnNumber === 'number' ? ex.columnNumber : null,
          kind: typeof ex.text === 'string' ? redactDiagnosticText(ex.text).slice(0, 80) : 'exception',
        };
        throw new Error(`浏览器脚本执行失败: ${JSON.stringify(safe)}`);
      }
      return result.result.value as T;
    };
    const evaluate = <T>(expression: string, label?: string): Promise<T> => evaluateIn<T>(browser, expression, label);
    const browserState = (sessionId = browser) => evaluateIn<BrowserState>(sessionId, 'window.__s25');
    const harnessState = (sessionId = browser) => evaluateIn<Record<string, any>>(sessionId, 'window.__s25State || null');
    const screenshot = async (name: string) => {
      const image = await protocol!.send<{ data: string }>('Page.captureScreenshot', { format: 'png' }, browser);
      await writeFile(path.join(evidenceDir, `${name}.png`), Buffer.from(image.data, 'base64'));
    };
    const openPhase = async (phase: string, holdRefresh: boolean) => {
      await protocol!.send('Page.navigate', {
        url: `${webUrl}/__s25.html?phase=${encodeURIComponent(phase)}${holdRefresh ? '&holdRefresh=1' : ''}`,
      }, browser);
      try {
        await until(async () => {
          try { return await evaluate<boolean>('Boolean(window.__s25 && window.__s25Ready && window.__s25State)'); } catch { return false; }
        }, Boolean, `harness 就绪 ${phase}`, 30_000);
      } catch (error) {
        const debug = await evaluate<string>(`(async () => {
          let mod = '';
          try {
            const res = await fetch('/__s25_harness.tsx');
            mod = res.status + ' ' + res.headers.get('content-type') + ' ' + (await res.text()).slice(0, 200);
          } catch (e) { mod = 'fetch failed'; }
          return JSON.stringify({ href: location.pathname, ready: Boolean(window.__s25Ready), bodyLength: document.body?.innerHTML?.length ?? 0, mod });
        })()`).catch(() => 'debug unavailable');
        throw new Error(`${redactDiagnosticText(error instanceof Error ? error.message : String(error))} debug=${redactDiagnosticText(debug)}`);
      }
    };
    const waitLoaded = (phase: string) => until(async () => {
      const st = await harnessState();
      return st && st.loading === false && st.counts && st.pending.length > 0 ? st : null;
    }, Boolean, `收件箱加载 ${phase}`, 30_000);
    const waitTokenExpired = async (token: string) => {
      const claims = decodeTokenClaims(token);
      check(claims.exp, '短时令牌缺少 exp');
      const remaining = claims.exp * 1000 - Date.now() + 350;
      if (remaining > 0) await delay(remaining);
    };
    const eventRow = async (id: string) => (await bundle!.dbContext.query<{
      read_at: string | null; ignored_at: string | null; data_epoch: string;
    }>(`SELECT read_at::text AS read_at, ignored_at::text AS ignored_at, data_epoch::text AS data_epoch
        FROM code_attention_events WHERE id = $1::uuid`, [id]))[0];
    // S22：真实 App 冷启 /code 的合法自动访问收尾后，后续禁止场景改为与此基线比较（不得新增）。
    let autoVisitBaseline: { visits: number; batches: number; visitsRead: number } | null = null;
    const visitCounts = async () => (await bundle!.dbContext.query<{
      visits: number; batches: number; visitsRead: number;
    }>(`SELECT (SELECT COUNT(*)::int FROM code_attention_visits) AS visits,
               (SELECT COUNT(*)::int FROM code_attention_visit_batches) AS batches,
               (SELECT COUNT(*)::int FROM code_attention_visit_k_items) AS "visitsRead"`))[0]!;
    const intentRow = async (intentId: string) => (await bundle!.dbContext.query<{
      intent_id: string; session_id: string; data_epoch: string; uses: number;
    }>(`SELECT intent_id::text AS intent_id, session_id::text AS session_id, data_epoch::text AS data_epoch, uses
        FROM code_attention_refresh_intents WHERE intent_id = $1::uuid`, [intentId]))[0];
    const assertZeroAutoVisits = async (label: string) => {
      const counts = await visitCounts();
      if (autoVisitBaseline === null) {
        check(counts.visits === 0 && counts.batches === 0 && counts.visitsRead === 0,
          `${label}: 不应产生自动访问/批次/标读项: ${JSON.stringify(counts)}`);
        return;
      }
      check(counts.visits === autoVisitBaseline.visits && counts.batches === autoVisitBaseline.batches &&
        counts.visitsRead === autoVisitBaseline.visitsRead,
      `${label}: 真实 App 冷启合法访问之后又新增了自动访问/批次/标读项: ${JSON.stringify({ baseline: autoVisitBaseline, now: counts })}`);
    };
    // S22：真实 App 冷启 /code 会发起合法自动访问；按真实网络与数据库核对访问链与库内结果。
    type S22VisitRow = {
      visit_id: string; entry_id: string; entry_seq: string; session_id: string; data_epoch: string;
      lower_revision: string; upper_revision: string; has_lower_watermark: boolean; queue_state: string;
      sealed_at: string | null; closed_at: string | null; candidate_digest: string; candidate_count: number;
      candidate_chunk_count: number; k_received_chunks: number; selected_ids: unknown; sid: string;
    };
    type S22BatchRow = {
      visit_id: string; batch_no: number; state: string;
      result_summary: {
        counts?: { unreadCount?: number; pendingCount?: number; ignoredPendingCount?: number };
        revision?: string;
        perItemResult?: Array<{ kind: string; sourceId?: string | null; sourceEventId: string; outcome: string; changed: boolean }>;
      } | null;
    };
    type S22EventRow = {
      id: string; kind: string; source_id: string | null; code_session_id: string; born_revision: string | null;
      eligibility_from_revision: string | null; eligibility_changed_revision: string | null;
      read_at: string | null; ignored_at: string | null; settled_at: string | null;
    };
    const loadVisitAudit = async () => ({
      visits: await bundle!.dbContext.query<S22VisitRow>(
        `SELECT visit_id::text AS visit_id, entry_id::text AS entry_id, entry_seq::text AS entry_seq,
                session_id::text AS session_id, data_epoch::text AS data_epoch,
                lower_revision::text AS lower_revision, upper_revision::text AS upper_revision,
                has_lower_watermark, queue_state, sealed_at::text AS sealed_at, closed_at::text AS closed_at,
                candidate_digest, candidate_count, candidate_chunk_count, k_received_chunks, selected_ids, sid
           FROM code_attention_visits ORDER BY created_at, visit_id`),
      batches: await bundle!.dbContext.query<S22BatchRow>(
        `SELECT visit_id::text AS visit_id, batch_no, state, result_summary
           FROM code_attention_visit_batches ORDER BY visit_id, batch_no`),
      events: await bundle!.dbContext.query<S22EventRow>(
        `SELECT id::text AS id, kind::text AS kind, source_id::text AS source_id, code_session_id::text AS code_session_id,
                born_revision::text AS born_revision, eligibility_from_revision::text AS eligibility_from_revision,
                eligibility_changed_revision::text AS eligibility_changed_revision,
                read_at::text AS read_at, ignored_at::text AS ignored_at, settled_at::text AS settled_at
           FROM code_attention_events ORDER BY occurred_at, id`),
    });
    const visitDbState = async () => (await bundle!.dbContext.query<{
      visits: number; batches: number; chunks: number; items: number; candidates: number; historyRefs: number;
    }>(`SELECT (SELECT COUNT(*)::int FROM code_attention_visits) AS visits,
               (SELECT COUNT(*)::int FROM code_attention_visit_batches) AS batches,
               (SELECT COUNT(*)::int FROM code_attention_visit_k_chunks) AS chunks,
               (SELECT COUNT(*)::int FROM code_attention_visit_k_items) AS items,
               (SELECT COUNT(*)::int FROM code_attention_visit_candidates) AS candidates,
               (SELECT COUNT(*)::int FROM code_attention_visit_history_refs) AS "historyRefs"`))[0]!;
    const waitRealAppVisitSettled = async (browser: string, label: string) => until(async () => {
      const state = await browserState(browser);
      const visits = state.requests.filter((item) => item.path.startsWith('/api/v1/code/attention/visits'));
      const last = visits[visits.length - 1];
      return visits.some((item) => item.method === 'POST' && item.path === '/api/v1/code/attention/visits') &&
        visits.every((item) => item.status !== null) &&
        Boolean(last && last.method === 'POST' && last.path === '/api/v1/code/attention/visits/close' && last.status === 200);
    }, Boolean, label, 25_000);
    const isUuidText = (value: unknown): value is string =>
      typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
    const isHexDigestText = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
    const isDottedDecimalText = (value: unknown): value is string =>
      typeof value === 'string' && /^(0|[1-9]\d{0,24})$/.test(value);
    const visitRequestSummary = (requests: BrowserRequest[]) => requests
      .filter((item) => item.path.startsWith('/api/v1/code/attention/visits'))
      .map(summarizeRequest);
    const assertNoLegacyRead = (requests: BrowserRequest[], label: string) => {
      const legacy = requests.filter((item) => item.method === 'PATCH' && item.path === '/api/v1/code/attention/events'
        && item.bodyText?.includes('"action":"read"'));
      check(legacy.length === 0, `${label}: 出现旧版批量 read 请求: ${JSON.stringify(legacy)}`);
    };
    const refreshRequests = (requests: BrowserRequest[]) => requests.filter((item) =>
      item.method === 'POST' && item.path === '/api/v1/auth/refresh');
    const refreshBody = (request: BrowserRequest): Record<string, unknown> => {
      check(request.bodyText, '续期请求缺少正文');
      return JSON.parse(request.bodyText) as Record<string, unknown>;
    };
    const assertProtocolRefresh = (request: BrowserRequest, expectedSid: string, expectedEpoch: string) => {
      const body = refreshBody(request);
      check(body.refreshProtocol === 1, `续期协议标识错误: ${JSON.stringify(body)}`);
      check(body.sid === expectedSid, `续期 sid 不匹配: ${JSON.stringify(body)}`);
      check(body.dataEpoch === expectedEpoch, `续期 dataEpoch 不匹配: ${JSON.stringify(body)}`);
      check(typeof body.intentId === 'string' && /^[0-9a-f-]{36}$/i.test(body.intentId), `续期缺少 intentId: ${JSON.stringify(body)}`);
      check(body.refreshToken === '[REDACTED]', `续期正文脱敏失败: ${JSON.stringify(body)}`);
      return String(body.intentId);
    };
    const waitRefreshEntry = async (label: string) => {
      const state = await until(async () => {
        const s = await browserState();
        const held = s.holds.find((item) => item.method === 'POST' && item.state === 'taken');
        return held ? s : null;
      }, Boolean, `续期请求被拦截 ${label}`, 20_000) as BrowserState;
      const held = state.holds.find((item) => item.state === 'taken')!;
      return { state, holdId: held.id };
    };
    const permissionGenerationNow = async (): Promise<string> => {
      const [row] = await bundle!.dbContext.query<{ permission_generation: string }>(
        `SELECT (p.generation * 1000000 + u.token_version)::text AS permission_generation
           FROM code_attention_permission_state p CROSS JOIN users u WHERE u.id = $1::uuid`, [ownerId]);
      check(row?.permission_generation, '缺少权限控制行');
      return row.permission_generation;
    };
    const attentionSnapshot = async (eventId: string) => {
      const [row] = await bundle!.dbContext.query<Record<string, unknown>>(
        `SELECT e.id::text AS event_id, e.read_at::text AS read_at, e.ignored_at::text AS ignored_at,
                e.settled_at::text AS settled_at, e.data_epoch::text AS data_epoch,
                (SELECT o.revision::text FROM code_attention_owner_state o WHERE o.owner_user_id = e.owner_user_id) AS owner_revision,
                (SELECT o.quiet FROM code_attention_owner_state o WHERE o.owner_user_id = e.owner_user_id) AS owner_quiet,
                (SELECT g.source_revision::text FROM code_attention_group_cache_meta g WHERE g.owner_user_id = e.owner_user_id) AS group_source_revision,
                (SELECT g.generation::text FROM code_attention_group_cache_meta g WHERE g.owner_user_id = e.owner_user_id) AS group_generation
           FROM code_attention_events e WHERE e.id = $1::uuid`, [eventId]);
      check(row, '缺少目标事项');
      return row;
    };
    const createIdleCodeSession = async (label: string): Promise<string> => {
      const created = await hubCall<{ id: string }>('POST', '/api/v1/code/sessions', {
        projectId: project.json.data!.id, agentId: 'codex', permissionMode: 'approval', runtimeKind: 'acp',
      }, sessionA.auth.accessToken);
      check((created.status === 201 || created.status === 200) && created.json.data?.id,
        `创建归档用会话失败 ${label}: ${created.status} ${created.text.slice(0, 160)}`);
      return created.json.data!.id;
    };
    const archiveCodeSession = async (sessionId: string, label: string) => {
      const archived = await hubCall('POST', `/api/v1/code/sessions/${sessionId}/archive`, undefined, sessionA.auth.accessToken);
      check(archived.status === 200, `归档会话失败 ${label}: ${archived.status} ${archived.text.slice(0, 200)}`);
    };
    // 真实产品归档入口：在独立牺牲会话上提交，推进主人账号权限代，同时保持目标会话与事项仍可见。
    const archiveSacrificialSession = async (label: string): Promise<string> => {
      const sacrificialId = await createIdleCodeSession(label);
      await archiveCodeSession(sacrificialId, label);
      return sacrificialId;
    };
    // 真实近期动态失败来源：直接建立 failed 事件并推进账号版本，触发投影重建（与真实失败会话投影同形）。
    // 复用原工作台会话，避免新建最新会话改变真实 App 的默认选中会话；需要独立归档目标时可显式指定 sessionId。
    const seedRecentAttentionEvent = async (label: string, options: { ignored?: boolean; offset?: string; sessionId?: string } = {}) => {
      const sessionId = options.sessionId ?? codeSessionId;
      const id = randomUUID();
      const offset = options.offset ?? '5 seconds';
      await bundle!.dbContext.query(
        `INSERT INTO code_attention_events
           (id, owner_user_id, code_session_id, kind, source_key, source_id, occurred_at, ignored_at)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'failed', $4, NULL, NOW() - ($5::text)::interval,
           ${options.ignored ? 'NOW()' : 'NULL'})`,
        [id, ownerId, sessionId, `run:s25-recent:${label}:${id}`, offset],
      );
      await bundle!.dbContext.query(
        'UPDATE code_attention_owner_state SET revision = revision + 1, updated_at = NOW() WHERE owner_user_id = $1::uuid',
        [ownerId],
      );
      return { id, sessionId };
    };
    const openSessionPhase = async (phase: string, session: SessionInfo, ttlSeconds: number,
      holdRefresh = false): Promise<string> => {
      const token = signToken(session, ttlSeconds);
      await openPhase(`${phase}-seed`, false);
      const seeded = await evaluate<{ loginInstanceId: string }>(
        `window.__s25SeedSession('', ${JSON.stringify({ ...session.auth, accessToken: token })}, 0)`,
      );
      check(seeded?.loginInstanceId, `预置会话失败 ${phase}`);
      await openPhase(phase, holdRefresh);
      return token;
    };
    const waitHarness = (predicate: (st: Record<string, any>, state: BrowserState) => boolean | Promise<boolean>,
      label: string, timeout = 25_000) => until(async () => {
      const state = await browserState();
      const st = await harnessState();
      if (!st || !state) return null;
      return (await predicate(st, state)) ? { st, state } : null;
    }, Boolean, label, timeout) as Promise<{ st: Record<string, any>; state: BrowserState }>;
    const assertAttentionGetProtocol = (requests: BrowserRequest[], label: string) => {
      const gets = requests.filter((item) => item.method === 'GET' &&
        (item.path === '/api/v1/code/attention' || item.path === '/api/v1/code/attention/counts' ||
          item.path.startsWith('/api/v1/code/attention/groups/')));
      check(gets.length > 0, `${label}: 未观察到收件箱 GET`);
      const missing = gets.filter((item) => item.attentionProtocol !== '1');
      check(missing.length === 0, `${label}: 收件箱 GET 缺少 x-nbot-attention-protocol: 1: ${JSON.stringify(missing.map(summarizeRequest))}`);
      return gets;
    };
    const summarizeRequest = (r: BrowserRequest) => ({
      method: r.method, path: r.path, search: r.search, status: r.status, errorCode: r.errorCode,
      authTag: r.authTag, attentionProtocol: r.attentionProtocol, dropped: r.dropped, held: r.held, at: r.at,
      ...(r.method === 'PATCH' && r.path.startsWith('/api/v1/code/attention/') && r.bodyText
        ? { bodyText: r.bodyText } : {}),
    });
    const assertNoAutoVisitRequests = (requests: BrowserRequest[], label: string) => {
      const visits = requests.filter((item) => item.path.startsWith('/api/v1/code/attention/visits') ||
        item.path.includes('/batches/accept') || item.path.includes('/k-chunks'));
      check(visits.length === 0, `${label}: 出现自动访问/批次请求: ${JSON.stringify(visits.map(summarizeRequest))}`);
    };
    const domSnapshot = async (sessionId = browser) => evaluateIn<Record<string, unknown>>(sessionId, `(() => {
      const text = (sel) => { const el = document.querySelector(sel); return el ? (el.textContent || '').trim().slice(0, 200) : null; };
      const bell = document.querySelector('button[aria-label^="打开「需要你」"]');
      const dialog = document.querySelector('dialog[aria-label="需要你"]');
      return {
        href: location.pathname + location.search, title: document.title,
        bodyTextLength: (document.body && document.body.textContent || '').length,
        bellLabel: bell ? bell.getAttribute('aria-label') : null,
        dialogPresent: Boolean(dialog), dialogText: dialog ? (dialog.textContent || '').trim().slice(0, 240) : null,
        userTestId: text('[data-testid="user"]'), countsTestId: text('[data-testid="counts"]'),
        busyTestId: text('[data-testid="busy"]'), errorTestId: text('[data-testid="error"]'),
        pendingRows: document.querySelectorAll('[data-testid^="row-"]').length,
        pendingListText: text('[data-testid="pending-list"]'),
        ignoredListText: text('[data-testid="ignored-list"]'),
        recentListText: text('[data-testid="recent-list"]'),
        readButtons: [...document.querySelectorAll('button')].filter((b) => (b.textContent || '').trim() === '标为已读').length,
        approvalCommandVisible: Boolean(document.body && (document.body.textContent || '').includes('echo s25-renewal-0')),
      };
    })()`, 'dom-snapshot');

    const evidence: Record<string, any> = {
      startedAt: new Date().toISOString(), database: database.name, ownerId, dataEpoch, familyUserId,
      eventIds: { readId, ignoreId, raceId, page2FirstId, allCount: allIds.length },
      phases: {}, db: {}, checks: [],
    };
    const recordCheck = (name: string, detail?: unknown) => {
      evidence.checks.push({ name, ok: true, ...(detail === undefined ? {} : { detail }) });
    };
    const unconfirmedWriteMessage = '操作结果未确认，请先刷新核对。';
    const confirmedWriteMessage = '操作结果已确认，页面已同步';
    const captureSessionScreenshot = async (sessionId: string, name: string) => {
      const image = await protocol!.send<{ data: string }>('Page.captureScreenshot', { format: 'png' }, sessionId);
      await writeFile(path.join(evidenceDir, `${name}.png`), Buffer.from(image.data, 'base64'));
    };
    const dialogReadButtonCount = (sessionId: string) => evaluateIn<number>(sessionId, `(() => {
      const dialog = document.querySelector('dialog[aria-label="需要你"]');
      if (!dialog) return -1;
      return [...dialog.querySelectorAll('button')].filter((b) => (b.textContent || '').trim() === '标为已读').length;
    })()`, 'dialog-read-buttons');

    /* ---------- S25 第 24 轮：同代 200 对照 + 真实归档权限代 409 不续期/零副作用 ---------- */
    const runSameGenControl = async (id: string) => {
      const shortToken = signToken(sessionA, 3);
      await evaluate(`window.__s25UpdateSessionToken('', ${JSON.stringify(shortToken)})`);
      await openPhase('perm-control', false);
      const loaded = await waitLoaded('perm-control');
      check(loaded, 'perm-control 首屏未加载');
      const state0 = await browserState();
      const frozen = String(loaded.permissionGeneration ?? '');
      check(/^(0|[1-9]\d{0,24})$/.test(frozen), `同代对照缺少已证权限代: ${JSON.stringify(loaded)}`);
      check((await permissionGenerationNow()) === frozen, '同代对照页面权限代与库不一致');
      assertAttentionGetProtocol(state0.requests, 'perm-control');
      check((await eventRow(id))?.ignored_at === null, '同代对照前置 ignored_at 应为空');
      await evaluate(`window.__s25HoldNext({ method: 'POST', path: '/api/v1/auth/refresh' })`);
      await waitTokenExpired(shortToken);
      await evaluate(`(window.__s25Actions.ignore(${JSON.stringify(id)}), true)`);
      await until(async () => {
        const s = await browserState();
        return s.requests.some((item) => item.method === 'PATCH' && item.path === '/api/v1/code/attention/events'
          && item.status === 401 && item.authTag === tokenTag(shortToken));
      }, Boolean, 'perm-control 旧写 401', 20_000);
      const heldInfo = await waitRefreshEntry('perm-control');
      await evaluate(`window.__s25ReleaseHold(${heldInfo.holdId})`);
      await until(async () => {
        const row = await eventRow(id);
        const s = await browserState();
        return Boolean(row?.ignored_at) && s.requests.some((item) => item.method === 'PATCH'
          && item.path === '/api/v1/code/attention/events' && item.status === 200);
      }, Boolean, 'perm-control 补送 200', 20_000);
      await delay(200);
      const state = await browserState();
      const st = await harnessState();
      const refreshList = refreshRequests(state.requests);
      check(refreshList.length === 1 && refreshList[0]!.status === 200,
        `同代对照续期次数错误: ${JSON.stringify(refreshList)}`);
      assertProtocolRefresh(refreshList[0]!, sessionA.sid, dataEpoch);
      const writes = state.requests.filter((item) => item.method === 'PATCH' && item.path === '/api/v1/code/attention/events');
      const expectedBody = JSON.stringify({ action: 'ignore', ids: [id], dataEpoch, permissionGeneration: frozen });
      check(writes.length === 2 && writes[0]!.status === 401 && writes[1]!.status === 200,
        `同代对照补送应为 401→200: ${JSON.stringify(writes)}`);
      check(writes[0]!.bodyText === expectedBody && writes[1]!.bodyText === expectedBody,
        `同代对照补送未保留冻结权限代或正文: ${JSON.stringify(writes)}`);
      check((await eventRow(id))?.ignored_at !== null, '同代对照 ignored_at 未落库');
      check(String(st.permissionGeneration) === frozen, '同代对照权限代不应变化');
      await assertZeroAutoVisits('perm-control');
      evidence.phases.permControl = {
        frozenPermissionGeneration: frozen, refreshRequests: refreshList, writes: writes.map(summarizeRequest),
      };
      recordCheck('same-generation-200-control');
    };
    const runPermissionConflict = async (phase: string, action: 'ignore' | 'unignore' | 'read', id: string) => {
      const shortToken = signToken(sessionA, 3);
      await evaluate(`window.__s25UpdateSessionToken('', ${JSON.stringify(shortToken)})`);
      await openPhase(phase, false);
      const loaded = await waitLoaded(phase);
      check(loaded, `${phase} 首屏未加载`);
      const initial = await browserState();
      const frozen = String(loaded.permissionGeneration ?? '');
      check(/^(0|[1-9]\d{0,24})$/.test(frozen), `${phase} 缺少已证权限代: ${JSON.stringify(loaded)}`);
      check((await permissionGenerationNow()) === frozen, `${phase} 页面权限代与库不一致`);
      assertAttentionGetProtocol(initial.requests, phase);
      const frozenEvent = await eventRow(id);
      check(frozenEvent, `${phase} 缺少目标事项`);
      // WS 暂断：归档产生的新权限代帧先被拦住，页面仍只观察旧代。
      await evaluate(`window.__s25SetWsHold(true)`);
      await evaluate(`window.__s25HoldNext({ method: 'POST', path: '/api/v1/auth/refresh' })`);
      await waitTokenExpired(shortToken);
      await evaluate(`(window.__s25Actions.${action}(${JSON.stringify(id)}), true)`);
      const isWriteReq = (item: BrowserRequest) => item.method === 'PATCH' &&
        (action === 'read' ? item.path === `/api/v1/code/attention/events/${id}/read` : item.path === '/api/v1/code/attention/events');
      await until(async () => {
        const s = await browserState();
        return s.requests.some((item) => isWriteReq(item) && item.status === 401 && item.authTag === tokenTag(shortToken));
      }, Boolean, `${phase} 旧写 401`, 20_000);
      const heldInfo = await waitRefreshEntry(phase);
      // 真实产品归档入口推进权限代；WS 帧被拦住，页面尚未观察新代。
      await archiveSacrificialSession(`${phase}-sacrifice`);
      const advanced = await permissionGenerationNow();
      check(advanced !== frozen, `${phase} 归档未推进权限代: ${advanced}`);
      const postArchive = await attentionSnapshot(id);
      await evaluate(`window.__s25ReleaseHold(${heldInfo.holdId})`);
      await until(async () => {
        const s = await browserState();
        return s.requests.some((item) => isWriteReq(item) && item.status === 409
          && item.errorCode === 'ATTENTION_PERMISSION_GENERATION_STALE');
      }, Boolean, `${phase} 补送 409`, 25_000);
      // 409 后只安全重取当前授权状态（GET），页面观察到新代并清 busy；不得自动追加续期。
      await waitHarness((st, s) => String(st.permissionGeneration ?? '') === advanced && !st.busy &&
        Boolean(st.counts) && s.attentionResponses.some((item) => item.permissionGeneration === advanced),
      `${phase} 409 后观察新代`, 25_000);
      await delay(200);
      const state = await browserState();
      const refreshList = refreshRequests(state.requests);
      check(refreshList.length === 1 && refreshList[0]!.status === 200,
        `${phase} 409 不应追加续期: ${JSON.stringify(refreshList)}`);
      const writes = state.requests.filter(isWriteReq);
      check(writes.length === 2 && writes[0]!.status === 401 && writes[1]!.status === 409,
        `${phase} 应 401 后补送一次并收到 409: ${JSON.stringify(writes)}`);
      const expectedBody = JSON.stringify(action === 'read'
        ? { permissionGeneration: frozen }
        : { action, ids: [id], dataEpoch, permissionGeneration: frozen });
      check(writes[0]!.bodyText === expectedBody && writes[1]!.bodyText === expectedBody,
        `${phase} 补送未保留冻结权限代或夹带其它字段: ${JSON.stringify(writes)}`);
      assertNoLegacyRead(state.requests, phase);
      const after409 = await attentionSnapshot(id);
      check(JSON.stringify(after409) === JSON.stringify(postArchive),
        `${phase} 409 不得改动目标事项/版本/投影: ${JSON.stringify({ postArchive, after409 })}`);
      const afterEvent = await eventRow(id);
      check(JSON.stringify(afterEvent) === JSON.stringify(frozenEvent), `${phase} 409 不得改动事项状态`);
      check((await permissionGenerationNow()) === advanced, `${phase} 409 后权限代不应回退`);
      await assertZeroAutoVisits(phase);
      // 放行被拦住的 WS 帧后页面仍观察新代且稳定。
      await evaluate(`window.__s25ReleaseHeldWs()`);
      await waitHarness((st2) => String(st2.permissionGeneration ?? '') === advanced && Boolean(st2.counts) &&
        !st2.loading, `${phase} 放行 WS 后稳定`, 20_000);
      await delay(150);
      const stateAfterWs = await browserState();
      evidence.phases[phase] = {
        frozenPermissionGeneration: frozen, advancedPermissionGeneration: advanced,
        refreshRequests: refreshList, writes: writes.map(summarizeRequest), postArchive, after409,
        releasedWs: stateAfterWs.releasedWs, wsRawFrames: stateAfterWs.wsRawFrames,
        final: { permissionGeneration: (await harnessState()).permissionGeneration, counts: (await harnessState()).counts },
      };
      recordCheck(`${phase}-409-stale-zero-side-effect`);
    };

    /* ---------- S25 第 24 轮：未知回执两阶段（服务端已提交丢回执 / 写前断网） ---------- */
    const runUnknownReceiptPhase = async () => {
      const validToken = signToken(sessionA, 120);
      await evaluate(`window.__s25UpdateSessionToken('', ${JSON.stringify(validToken)})`);
      await openPhase('unknown-receipt', false);
      await waitHarness((st) => st.loading === false && Boolean(st.counts) && st.pending.length > 0 && !st.busy,
        'unknown-receipt 就绪');
      const afterCommitId = allIds[6]!;
      const beforeSendId = allIds[7]!;
      check((await eventRow(afterCommitId))?.ignored_at === null, '丢回执前置 after-commit ignored_at 应为空');
      check((await eventRow(beforeSendId))?.ignored_at === null, '丢回执前置 before-send ignored_at 应为空');
      // 服务端已提交但回执丢失：只读核对确认生效，页面同步并提示已确认，不自动重写。
      await evaluate(`window.__s25FailNextWrite('after-commit')`);
      await evaluate(`(window.__s25Actions.ignore(${JSON.stringify(afterCommitId)}), true)`);
      await waitHarness((st) => st.error === '操作结果已确认，页面已同步' && !st.busy && !st.unknownWrite &&
        Boolean(st.counts) && !st.loading, 'after-commit 确认并同步', 25_000);
      await delay(150);
      const afterCommitState = await browserState();
      const afterCommitWrites = afterCommitState.requests.filter((item) => item.method === 'PATCH'
        && item.path === '/api/v1/code/attention/events');
      check(afterCommitWrites.length === 1 && afterCommitWrites[0]!.dropped === 'after-commit'
        && afterCommitWrites[0]!.status === 200,
      `after-commit 应只发送一次原写: ${JSON.stringify(afterCommitWrites)}`);
      check((await eventRow(afterCommitId))?.ignored_at !== null, 'after-commit 已提交事项未生效');
      check(!(await browserState()).requests.some((item) => item.method === 'PATCH'
        && item.path === '/api/v1/code/attention/events' && item.status === 200 && item.bodyText && item.at > afterCommitWrites[0]!.at),
      'after-commit 不得自动重写');
      await assertZeroAutoVisits('unknown-after-commit');
      evidence.phases.unknownAfterCommit = {
        eventId: afterCommitId, writes: afterCommitWrites.map(summarizeRequest),
        state: { error: (await harnessState()).error, busy: (await harnessState()).busy },
      };
      recordCheck('unknown-receipt-after-commit-confirmed');
      // 写前断网未执行：只读核对未生效 → 保持 busy 与未确认提示，不自动重写。
      await evaluate(`window.__s25FailNextWrite('before-send')`);
      await evaluate(`(window.__s25Actions.ignore(${JSON.stringify(beforeSendId)}), true)`);
      await waitHarness((st) => st.error === '操作结果未确认，请先刷新核对。' &&
        st.unknownWrite === '操作结果未确认，请先刷新核对。' && st.busy === beforeSendId &&
        st.unknownWriteId === beforeSendId && st.unknownWriteAction === 'ignore',
      'before-send 未确认提示', 25_000);
      await delay(150);
      const beforeSendState = await browserState();
      const beforeSendWrites = beforeSendState.requests.filter((item) => item.method === 'PATCH'
        && item.path === '/api/v1/code/attention/events');
      check(beforeSendWrites.length === 2 && beforeSendWrites[1]!.dropped === 'before-send'
        && beforeSendWrites[1]!.status === null,
      `before-send 应只记录一次未送达原写: ${JSON.stringify(beforeSendWrites)}`);
      check((await eventRow(beforeSendId))?.ignored_at === null, 'before-send 不应被服务端执行');
      const assertStillUnconfirmed = async (label: string) => {
        const current = await harnessState();
        check(current.busy === beforeSendId && current.unknownWriteId === beforeSendId &&
          current.unknownWriteAction === 'ignore' && current.error === '操作结果未确认，请先刷新核对。',
        `${label} 不得解除未知写阻挡: ${JSON.stringify({
          busy: current.busy, unknownWriteId: current.unknownWriteId,
          unknownWriteAction: current.unknownWriteAction, error: current.error,
        })}`);
        return {
          busy: current.busy, unknownWriteId: current.unknownWriteId,
          unknownWriteAction: current.unknownWriteAction, error: current.error,
        };
      };
      const backgroundSnapshots: Record<string, unknown> = {};
      // 1) 窗口重新可见触发后台刷新：只更新视图，不解锁未知写。
      const beforeVisibility = await browserState();
      await evaluate(`(() => {
        try { Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' }); } catch {}
        document.dispatchEvent(new Event('visibilitychange'));
        return document.visibilityState;
      })()`);
      await until(async () => {
        const s = await browserState();
        return s.requests.length > beforeVisibility.requests.length &&
          s.requests.slice(beforeVisibility.requests.length).some((item) => item.method === 'GET' &&
            item.path === '/api/v1/code/attention/counts' && item.status === 200);
      }, Boolean, 'before-send 可见性后台刷新', 20_000);
      backgroundSnapshots.visibility = await assertStillUnconfirmed('before-send 可见性后台刷新');
      // 2) 真实 WS 断线重连触发后台刷新：重连成功并重取计数，同样不得解锁。
      const beforeReconnect = await browserState();
      const beforeSocketCount = beforeReconnect.wsConnections.length;
      const beforeConnectedCount = beforeReconnect.wsEvents.filter((item) => item.type === 'ws.connected').length;
      await evaluate(`(window.__s25Sockets.at(-1).close(), true)`);
      await until(async () => {
        const s = await browserState();
        return s.wsConnections.length > beforeSocketCount &&
          s.wsEvents.filter((item) => item.type === 'ws.connected').length > beforeConnectedCount &&
          s.requests.length > beforeReconnect.requests.length &&
          s.requests.slice(beforeReconnect.requests.length).some((item) => item.method === 'GET' &&
            item.path === '/api/v1/code/attention/counts' && item.status === 200);
      }, Boolean, 'before-send WS 重连后台刷新', 35_000);
      backgroundSnapshots.wsReconnect = await assertStillUnconfirmed('before-send WS 重连后台刷新');
      // 3) 收件箱关闭后的仅计数后台刷新：无列表请求且不得解锁。
      const beforeClose = await browserState();
      await evaluate(`window.__s25Actions.setOpen(false)`);
      await until(async () => {
        const s = await browserState();
        return s.requests.length > beforeClose.requests.length &&
          s.requests.slice(beforeClose.requests.length).some((item) => item.method === 'GET' &&
            item.path === '/api/v1/code/attention/counts' && item.status === 200);
      }, Boolean, 'before-send 关闭收件箱仅计数刷新', 20_000);
      const closedDelta = (await browserState()).requests.slice(beforeClose.requests.length);
      check(!closedDelta.some((item) => item.method === 'GET' && item.path === '/api/v1/code/attention'),
        `仅计数后台刷新不应请求收件箱列表: ${JSON.stringify(closedDelta.map(summarizeRequest))}`);
      backgroundSnapshots.countsOnly = await assertStillUnconfirmed('before-send 仅计数后台刷新');
      // 4) 重新打开收件箱的后台刷新仍保持阻挡；只有用户显式刷新才做原事项只读核对。
      await evaluate(`window.__s25Actions.setOpen(true)`);
      await delay(250);
      backgroundSnapshots.reopen = await assertStillUnconfirmed('before-send 重新打开收件箱后台刷新');
      const beforeExplicitRefresh = await browserState();
      await evaluate(`window.__s25Actions.refresh()`);
      await until(async () => {
        const s = await browserState();
        return s.requests.length > beforeExplicitRefresh.requests.length &&
          s.requests.slice(beforeExplicitRefresh.requests.length).some((item) => item.method === 'GET' &&
            item.path === '/api/v1/code/attention' && item.status === 200);
      }, Boolean, 'before-send 显式刷新只读核对', 20_000);
      await delay(250);
      const afterRefreshState = await browserState();
      const afterRefreshHarness = await assertStillUnconfirmed('before-send 显式刷新核对未生效');
      const allWrites = afterRefreshState.requests.filter((item) => item.method === 'PATCH'
        && item.path === '/api/v1/code/attention/events');
      check(allWrites.length === 2, `显式刷新不得自动重写未知回执: ${JSON.stringify(allWrites)}`);
      check((await eventRow(beforeSendId))?.ignored_at === null, '显式刷新后未确认写不应生效');
      await assertZeroAutoVisits('unknown-before-send');
      assertAttentionGetProtocol(afterRefreshState.requests, 'unknown-before-send');
      evidence.phases.unknownBeforeSend = {
        eventId: beforeSendId, writes: allWrites.map(summarizeRequest),
        background: backgroundSnapshots,
        state: { error: afterRefreshHarness.error, busy: afterRefreshHarness.busy,
          unknownWriteId: afterRefreshHarness.unknownWriteId },
      };
      recordCheck('unknown-receipt-before-send-background-and-explicit-kept-blocked');
    };

    /* ---------- S25 第 25 轮：近期动态丢回执核对 / HTTP 200 正文截断归未知写 ---------- */
    const runUnknownRecentPhase = async () => {
      const recentRead = await seedRecentAttentionEvent('recent-read');
      await openSessionPhase('unknown-recent-read', sessionA, 120);
      await waitHarness((st) => st.loading === false && Boolean(st.counts) &&
        st.pending.length > 0 && st.recent.some((item: { id: string }) => item.id === recentRead.id) &&
        /^(0|[1-9]\d{0,24})$/.test(String(st.permissionGeneration ?? '')),
      'unknown-recent-read 近期分组含目标事项', 30_000);
      check((await eventRow(recentRead.id))?.read_at === null, 'recent-read 前置 read_at 应为空');
      await evaluate(`window.__s25FailNextWrite('after-commit')`);
      await evaluate(`(window.__s25Actions.read(${JSON.stringify(recentRead.id)}), true)`);
      await waitHarness((st) => st.error === '操作结果已确认，页面已同步' && !st.busy && !st.unknownWrite &&
        st.unknownWriteId === null && !st.loading && Boolean(st.counts),
      'recent-read 丢回执后只读核对确认', 25_000);
      await delay(200);
      const readState = await browserState();
      const readWrites = readState.requests.filter((item) => item.method === 'PATCH'
        && item.path === `/api/v1/code/attention/events/${recentRead.id}/read`);
      check(readWrites.length === 1 && readWrites[0]!.status === 200 && readWrites[0]!.dropped === 'after-commit',
        `recent-read 应只发送一次新版单条写且丢回执: ${JSON.stringify(readWrites.map(summarizeRequest))}`);
      check((await eventRow(recentRead.id))?.read_at !== null, 'recent-read 服务端已提交 read_at 未落库');
      const recentReadVerification = readState.requests.filter((item) => item.method === 'GET'
        && item.path === '/api/v1/code/attention' && item.search.includes('view=recent') &&
        item.status === 200 && item.at >= readWrites[0]!.at);
      check(recentReadVerification.length >= 1,
        `recent-read 丢回执后未查 recent 视图核对原事项: ${JSON.stringify(readState.requests.map(summarizeRequest))}`);
      check(!readState.requests.some((item) => item.method === 'PATCH' && item.path === '/api/v1/code/attention/events'),
        'recent-read 不得走旧批量写入口');
      assertAttentionGetProtocol(readState.requests, 'unknown-recent-read');
      await assertZeroAutoVisits('unknown-recent-read');
      evidence.phases.unknownRecentRead = {
        eventId: recentRead.id, groupEvidence: recentRead.sessionId, writes: readWrites.map(summarizeRequest),
        recentVerification: recentReadVerification.map(summarizeRequest),
        state: { error: (await harnessState()).error, busy: (await harnessState()).busy },
      };
      recordCheck('unknown-recent-read-confirmed-via-recent-view');

      // 近期动态撤销忽略成功后丢回执，且首次只读核对失败：后台刷新不解锁，用户显式刷新从 recent 确认。
      const recentUnignore = await seedRecentAttentionEvent('recent-unignore', { ignored: true });
      await openSessionPhase('unknown-recent-unignore', sessionA, 120);
      await waitHarness((st) => st.loading === false && Boolean(st.counts) &&
        st.ignored.some((item: { id: string }) => item.id === recentUnignore.id) &&
        /^(0|[1-9]\d{0,24})$/.test(String(st.permissionGeneration ?? '')),
      'unknown-recent-unignore 已忽略事项就绪', 30_000);
      check((await eventRow(recentUnignore.id))?.ignored_at !== null, 'recent-unignore 前置 ignored_at 应为非空');
      await evaluate(`window.__s25FailNextWrite('after-commit'); window.__s25FailNextAttentionGet(true); true`);
      await evaluate(`(window.__s25Actions.unignore(${JSON.stringify(recentUnignore.id)}), true)`);
      await waitHarness((st) => st.error === '操作结果未确认，请先刷新核对。' &&
        st.unknownWriteId === recentUnignore.id && st.unknownWriteAction === 'unignore' &&
        st.busy === recentUnignore.id, 'recent-unignore 丢回执且核对失败保持未确认', 25_000);
      await delay(150);
      check((await eventRow(recentUnignore.id))?.ignored_at === null, 'recent-unignore 服务端已提交但 ignored_at 未清空');
      const unignoreState = await browserState();
      const unignoreWrites = unignoreState.requests.filter((item) => item.method === 'PATCH'
        && item.path === '/api/v1/code/attention/events' && item.bodyText?.includes(recentUnignore.id));
      check(unignoreWrites.length === 1 && unignoreWrites[0]!.status === 200 && unignoreWrites[0]!.dropped === 'after-commit',
        `recent-unignore 应只发送一次撤销忽略且丢回执: ${JSON.stringify(unignoreWrites.map(summarizeRequest))}`);
      const failedVerifyRead = unignoreState.requests.filter((item) => item.method === 'GET'
        && item.path.startsWith('/api/v1/code/attention') && item.errorCode === 'NETWORK_ERROR_ATTENTION_GET');
      check(failedVerifyRead.length >= 1,
        `recent-unignore 首次核对应真实失败: ${JSON.stringify(unignoreState.requests.map(summarizeRequest))}`);
      // 后台可见性刷新只更新计数，仍不得解除未知写阻挡。
      const beforeVisibility = await browserState();
      await evaluate(`(() => {
        try { Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' }); } catch {}
        document.dispatchEvent(new Event('visibilitychange'));
        return document.visibilityState;
      })()`);
      await until(async () => {
        const s = await browserState();
        return s.requests.length > beforeVisibility.requests.length &&
          s.requests.slice(beforeVisibility.requests.length).some((item) => item.method === 'GET' &&
            item.path === '/api/v1/code/attention/counts' && item.status === 200);
      }, Boolean, 'recent-unignore 可见性后台刷新', 20_000);
      const backgroundHarness = await harnessState();
      check(backgroundHarness.busy === recentUnignore.id &&
        backgroundHarness.unknownWriteId === recentUnignore.id &&
        backgroundHarness.unknownWriteAction === 'unignore' &&
        backgroundHarness.error === '操作结果未确认，请先刷新核对。',
      `recent-unignore 后台刷新不得解锁: ${JSON.stringify({
        busy: backgroundHarness.busy, unknownWriteId: backgroundHarness.unknownWriteId, error: backgroundHarness.error,
      })}`);
      // 用户显式刷新：从 recent 视图/分组核对到 ignoredAt 已清空，确认生效并同步页面，零二次写。
      const beforeExplicitRefresh = await browserState();
      await evaluate(`window.__s25Actions.refresh()`);
      await waitHarness((st) => st.error === '操作结果已确认，页面已同步' && !st.busy && !st.unknownWrite &&
        st.unknownWriteId === null && !st.loading &&
        st.recent.some((item: { id: string }) => item.id === recentUnignore.id),
      'recent-unignore 显式刷新从 recent 确认并同步', 25_000);
      await delay(200);
      const afterRefreshState = await browserState();
      const unignoreWritesAfter = afterRefreshState.requests.filter((item) => item.method === 'PATCH'
        && item.path === '/api/v1/code/attention/events');
      check(unignoreWritesAfter.length === 1,
        `recent-unignore 显式核对不得自动重写: ${JSON.stringify(unignoreWritesAfter.map(summarizeRequest))}`);
      const explicitVerify = afterRefreshState.requests.slice(beforeExplicitRefresh.requests.length).filter((item) =>
        item.method === 'GET' && item.path === '/api/v1/code/attention' &&
        item.search.includes('view=recent') && item.status === 200);
      check(explicitVerify.length >= 1,
        `recent-unignore 显式刷新未核对 recent: ${JSON.stringify(afterRefreshState.requests.slice(beforeExplicitRefresh.requests.length).map(summarizeRequest))}`);
      check((await eventRow(recentUnignore.id))?.ignored_at === null, 'recent-unignore 确认后事项应保持未忽略');
      assertAttentionGetProtocol(afterRefreshState.requests, 'unknown-recent-unignore');
      await assertZeroAutoVisits('unknown-recent-unignore');
      evidence.phases.unknownRecentUnignore = {
        eventId: recentUnignore.id, writes: unignoreWrites.map(summarizeRequest),
        failedVerifyRead: failedVerifyRead.map(summarizeRequest),
        background: { busy: backgroundHarness.busy, unknownWriteId: backgroundHarness.unknownWriteId,
          error: backgroundHarness.error },
        explicitVerify: explicitVerify.map(summarizeRequest),
        final: { error: (await harnessState()).error, busy: (await harnessState()).busy,
          ignoredAt: (await eventRow(recentUnignore.id))?.ignored_at ?? null },
      };
      recordCheck('unknown-recent-unignore-background-kept-and-explicit-refresh-confirmed');
    };

    const runUnknownTruncatedPhase = async () => {
      const truncatedId = allIds[8]!;
      await openSessionPhase('unknown-truncate', sessionA, 120);
      await waitHarness((st) => st.loading === false && Boolean(st.counts) &&
        st.pending.some((item: { id: string }) => item.id === truncatedId) &&
        /^(0|[1-9]\d{0,24})$/.test(String(st.permissionGeneration ?? '')),
      'unknown-truncate 就绪', 30_000);
      check((await eventRow(truncatedId))?.ignored_at === null, 'unknown-truncate 前置 ignored_at 应为空');
      await evaluate(`window.__s25FailNextWrite('truncate-after-headers')`);
      await evaluate(`(window.__s25Actions.ignore(${JSON.stringify(truncatedId)}), true)`);
      await waitHarness((st) => st.error === '操作结果已确认，页面已同步' && !st.busy && !st.unknownWrite &&
        st.unknownWriteId === null && !st.loading && Boolean(st.counts),
      'unknown-truncate HTTP 200 正文截断归未知并确认生效', 25_000);
      await delay(200);
      const state = await browserState();
      const st = await harnessState();
      const writes = state.requests.filter((item) => item.method === 'PATCH'
        && item.path === '/api/v1/code/attention/events' && item.bodyText?.includes(truncatedId));
      check(writes.length === 1 && writes[0]!.status === 200 && writes[0]!.dropped === 'truncate-after-headers' &&
        writes[0]!.errorCode === 'RESPONSE_BODY_TRUNCATED',
      `unknown-truncate 应只发送一次写并登记正文截断: ${JSON.stringify(writes.map(summarizeRequest))}`);
      check((await eventRow(truncatedId))?.ignored_at !== null, 'unknown-truncate 服务端已提交 ignored_at 未落库');
      check(!st.busy && st.unknownWriteId === null && st.error === '操作结果已确认，页面已同步',
        `unknown-truncate 不应停在通用重试或未确认: ${JSON.stringify({ busy: st.busy, error: st.error, unknown: st.unknownWriteId })}`);
      check(state.requests.some((item) => item.method === 'GET' && item.path === '/api/v1/code/attention' &&
        item.status === 200 && item.at >= writes[0]!.at),
      'unknown-truncate 丢回执后应只读核对原事项');
      assertAttentionGetProtocol(state.requests, 'unknown-truncate');
      await assertZeroAutoVisits('unknown-truncate');
      evidence.phases.unknownTruncated = {
        eventId: truncatedId, writes: writes.map(summarizeRequest),
        state: { error: st.error, busy: st.busy, unknownWriteId: st.unknownWriteId },
      };
      recordCheck('unknown-truncate-http200-body-confirmed-read-only');
    };

    /* ---------- S25 第 24 轮：真实主人↔真实家人双向切换竞态 ---------- */
    const runOwnerToFamilyRace = async () => {
      const phase = 'raceOwnerToFamily';
      const ownerSession = sessionRaceOwner;
      const shortToken = signToken(ownerSession, 3);
      const seedAuth: AuthData = { ...ownerSession.auth, accessToken: shortToken };
      await openPhase(`${phase}-seed`, false);
      await evaluate(`window.__s25SeedSession('', ${JSON.stringify(seedAuth)}, 0)`);
      await openPhase(phase, false);
      const loaded = await waitHarness((st, state) => st.loading === false && st.user === ownerId &&
        st.role === 'owner' && Boolean(st.counts) && st.pending.length > 0 && !st.busy &&
        state.wsConnections.length >= 1 && /^(0|[1-9]\d{0,24})$/.test(String(st.permissionGeneration ?? '')),
      `${phase} 主人初始就绪`);
      const beforeEvent = await eventRow(raceId);
      const ownerSocketIndex = loaded.state.wsConnections.at(-1)!.socketIndex;
      // 暂断主人 WS 并冻结原续期回执在途；同时制造一条真实新事项帧被拦住（页面未见到）。
      await evaluate(`window.__s25SetWsHold(true)`);
      await evaluate(`window.__s25HoldNext({ method: 'POST', path: '/api/v1/auth/refresh' })`);
      await waitTokenExpired(shortToken);
      await evaluate(`(window.__s25Actions.ignore(${JSON.stringify(raceId)}), true)`);
      await until(async () => {
        const s = await browserState();
        return s.requests.some((item) => item.method === 'PATCH' && item.path === '/api/v1/code/attention/events'
          && item.status === 401 && item.authTag === tokenTag(shortToken));
      }, Boolean, `${phase} 旧写 401`, 20_000);
      sendApproval(randomUUID(), 'echo s25-owner-held-frame');
      const heldBeforeRelease = await until(async () => {
        const held = (await browserState()).heldWs.filter((item) => item.type === 'code.attention.changed');
        return held.length > 0 ? held.map((item) => ({
          socketIndex: item.socketIndex, type: item.type, from: item.from, at: item.at,
        })) : null;
      }, Boolean, `${phase} 拦住旧主人帧`, 10_000) as Array<Record<string, unknown>>;
      const heldInfo = await waitRefreshEntry(phase);
      // 切换边界：换到真实家人账号（不同 user/role、新 loginInstanceId）。
      await evaluate(`window.__s25Actions.loginAs(${JSON.stringify(familySession.auth)})`);
      await waitHarness((st) => st.user === familyUserId && st.role === 'family' &&
        st.accessToken === familySession.auth.accessToken, `${phase} 切换家人生效`, 15_000);
      const afterSwitch = await browserState();
      // 在切换边界向旧主人连接注入一条带当前版本的旧帧，随后放行旧连接帧与旧续期回执。
      await evaluate(`window.__s25InjectOldFrame(${ownerSocketIndex}, ${JSON.stringify({
        type: 'code.attention.changed',
        payload: {
          sid: ownerSession.sid, dataEpoch, permissionGeneration: String(loaded.st.permissionGeneration),
          revision: String(loaded.st.revision ?? '0'), affectedIds: [raceId], refetchAll: false,
        },
      })})`);
      await evaluate(`window.__s25ReleaseHeldWs()`);
      await evaluate(`window.__s25ReleaseHold(${heldInfo.holdId})`);
      await delay(600);
      const state = await browserState();
      const st = await harnessState();
      const dom = await domSnapshot();
      check(st.user === familyUserId && st.role === 'family', `${phase} 未保持家人身份`);
      check(st.counts === null && st.pending.length === 0 && st.ignored.length === 0, `${phase} 旧主人数据进入家人页: ${JSON.stringify({ counts: st.counts, pending: st.pending.length })}`);
      check(st.error === null && !st.loading && !st.busy, `${phase} 家人页不应出现主人收件箱状态`);
      check(dom.countsTestId === 'none' && dom.pendingRows === 0, `${phase} 家人页 DOM 不应显示旧主人计数/行`);
      const newWsEvents = state.wsEvents.slice(afterSwitch.wsEvents.length);
      check(!newWsEvents.some((item) => item.type === 'code.attention.changed'),
        `${phase} 旧主人连接帧进入家人页: ${JSON.stringify(newWsEvents)}`);
      const familyTokenTag = tokenTag(familySession.auth.accessToken);
      const familyAttentionRequests = state.requests.filter((item) => item.authTag === familyTokenTag &&
        (item.path.startsWith('/api/v1/code/attention') || item.path.includes('/__s25')));
      check(!familyAttentionRequests.some((item) => item.path.startsWith('/api/v1/code/attention')),
        `${phase} 家人页不应拉取主人收件箱: ${JSON.stringify(familyAttentionRequests.map(summarizeRequest))}`);
      const familyDenied = await hubCall('GET', '/api/v1/code/attention/counts', undefined, familySession.auth.accessToken);
      check(familyDenied.status === 403, `${phase} 家人直接读取主人收件箱应 403: ${familyDenied.status}`);
      check(JSON.stringify(await eventRow(raceId)) === JSON.stringify(beforeEvent),
        `${phase} 旧主人写不得修改事项`);
      await assertZeroAutoVisits(phase);
      evidence.phases[phase] = {
        ownerCountsBefore: loaded.st.counts,
        heldWs: heldBeforeRelease,
        releasedWs: state.releasedWs, injectedIntoOwnerSocket: ownerSocketIndex,
        refreshAfterSwitch: state.requests.filter((item) => item.method === 'POST' && item.path === '/api/v1/auth/refresh').map(summarizeRequest),
        newWsEvents, familyAttentionRequests: familyAttentionRequests.map(summarizeRequest),
        familyDenied: { status: familyDenied.status, code: familyDenied.json.error?.code },
        familyFinal: { user: st.user, role: st.role, counts: st.counts, pending: st.pending.length, error: st.error },
        familyDom: dom,
      };
      recordCheck(`${phase}-zero-owner-leak`);
    };
    const runFamilyToOwnerRace = async () => {
      const phase = 'raceFamilyToOwner';
      const ownerSession = sessionApp;
      const familyToken = signToken(familySession, 3);
      await openPhase(`${phase}-seed`, false);
      const seedAuth: AuthData = { ...familySession.auth, accessToken: familyToken };
      await evaluate(`window.__s25SeedSession('', ${JSON.stringify(seedAuth)}, 0)`);
      await openPhase(phase, false);
      const loaded = await waitHarness((st, state) => st.user === familyUserId && st.role === 'family' &&
        st.loading === false && state.wsConnections.length >= 1, `${phase} 家人页就绪`);
      const familySocketIndex = loaded.state.wsConnections.at(-1)!.socketIndex;
      // 挂起家人 getMe→refresh 原回执；注入一条旧家人连接帧并拦住。
      await evaluate(`window.__s25SetWsHold(true)`);
      await evaluate(`window.__s25HoldNext({ method: 'POST', path: '/api/v1/auth/refresh' })`);
      await waitTokenExpired(familyToken);
      await evaluate(`(window.__s25Actions.checkMe(), true)`);
      await until(async () => {
        const s = await browserState();
        return s.requests.some((item) => item.method === 'GET' && item.path === '/api/v1/auth/me'
          && item.status === 401 && item.authTag === tokenTag(familyToken));
      }, Boolean, `${phase} 家人 getMe 401`, 20_000);
      const heldInfo = await waitRefreshEntry(phase);
      const injectedFrame = {
        type: 'code.attention.changed',
        payload: {
          sid: familySession.sid, dataEpoch, permissionGeneration: String(await permissionGenerationNow()),
          revision: '999999', affectedIds: [readId], refetchAll: true,
        },
      };
      await evaluate(`window.__s25InjectOldFrame(${familySocketIndex}, ${JSON.stringify(injectedFrame)})`);
      // 切换边界：换回真实主人登录；放行旧连接帧与旧续期回执。
      await evaluate(`window.__s25Actions.loginAs(${JSON.stringify(ownerSession.auth)})`);
      const ownerLoaded = await waitHarness((st) => st.user === ownerId && st.role === 'owner' &&
        st.accessToken === ownerSession.auth.accessToken && st.loading === false && Boolean(st.counts) &&
        st.pending.length > 0, `${phase} 切回主人并加载收件箱`, 25_000);
      const ownerCountsBefore = ownerLoaded.st.counts;
      await evaluate(`window.__s25ReleaseHeldWs()`);
      await evaluate(`window.__s25ReleaseHold(${heldInfo.holdId})`);
      await delay(700);
      const stateAfterRelease = await browserState();
      const stAfterRelease = await harnessState();
      check(stAfterRelease.user === ownerId && stAfterRelease.role === 'owner' &&
        stAfterRelease.accessToken === ownerSession.auth.accessToken,
      `${phase} 旧家人续期覆盖了主人登录: ${JSON.stringify({ user: stAfterRelease.user, role: stAfterRelease.role })}`);
      check(stAfterRelease.sid === ownerSession.sid, `${phase} 主人 sid 被旧回执改写`);
      check(JSON.stringify(stAfterRelease.counts) === JSON.stringify(ownerCountsBefore),
        `${phase} 旧家人帧污染主人计数: ${JSON.stringify({ ownerCountsBefore, now: stAfterRelease.counts })}`);
      check(stateAfterRelease.releasedWs.some((item) => item.socketIndex === familySocketIndex),
        `${phase} 未放行旧家人连接帧`);
      check(!stateAfterRelease.wsEvents.some((item) => item.type === 'code.attention.changed'),
        `${phase} 旧家人帧进入主人页: ${JSON.stringify(stateAfterRelease.wsEvents.slice(-4))}`);
      // 主人获权后正常收帧并更新计数。
      const ownerCountsBeforeNew = await hubCall<{ counts: { pendingCount: number } }>(
        'GET', '/api/v1/code/attention/counts', undefined, ownerSession.auth.accessToken);
      check(ownerCountsBeforeNew.status === 200 && ownerCountsBeforeNew.json.data,
        `${phase} 读取主人计数失败: ${ownerCountsBeforeNew.status}`);
      const pendingBefore = ownerCountsBeforeNew.json.data!.counts.pendingCount;
      sendApproval(randomUUID(), 'echo s25-after-family-race');
      await waitHarness((st, s) => st.counts?.pendingCount === pendingBefore + 1 &&
        s.wsEvents.some((item) => item.type === 'code.attention.changed'), `${phase} 主人收帧并更新计数`, 20_000);
      const liveCounts = await hubCall<{ revision: string; counts: { pendingCount: number } }>(
        'GET', '/api/v1/code/attention/counts', undefined, ownerSession.auth.accessToken);
      check(liveCounts.status === 200 && liveCounts.json.data?.counts.pendingCount === pendingBefore + 1,
        `${phase} 服务端计数未按新审批推进`);
      const stateAfterLive = await browserState();
      check(stateAfterLive.wsEvents.some((item) => item.type === 'code.attention.changed' &&
        item.revision === liveCounts.json.data!.revision),
      `${phase} 主人页未收到真实新版本 WS 帧: ${JSON.stringify(stateAfterLive.wsEvents.slice(-4))}`);
      await assertZeroAutoVisits(phase);
      evidence.phases[phase] = {
        familySocketIndex, releasedWs: stateAfterRelease.releasedWs,
        refreshRequests: stateAfterRelease.requests.filter((item) => item.method === 'POST' && item.path === '/api/v1/auth/refresh').map(summarizeRequest),
        ownerBefore: { user: ownerId, counts: ownerCountsBefore, sidTag: tokenTag(ownerSession.auth.accessToken) },
        afterRelease: { user: stAfterRelease.user, role: stAfterRelease.role, counts: stAfterRelease.counts, error: stAfterRelease.error },
        liveFrame: stateAfterLive.wsEvents.filter((item) => item.type === 'code.attention.changed').slice(-2),
        liveRevision: liveCounts.json.data!.revision,
      };
      recordCheck(`${phase}-owner-recovers-after-old-family-frames`);
    };

    /* ---------- S25 第 24 轮：旧端探针/旧检查点 + 新版本对照 + 真实 App 挂载标读 ---------- */
    const runRealAppPhase = async () => {
      const appSession = sessionApp;
      // 1) 真实旧端探针：无协议头旧批量 read 固定 422 并登记 legacy_mode。
      const legacyProbe = await hubCallNoProtocol<{ code?: string }>('PATCH', '/api/v1/code/attention/events',
        { action: 'read', ids: [raceId] }, appSession.auth.accessToken);
      check(legacyProbe.status === 422 && legacyProbe.json.error?.code === 'ATTENTION_READ_CLIENT_UPGRADE',
        `旧端 read 探针应 422: ${legacyProbe.status} ${legacyProbe.text.slice(0, 200)}`);
      const [legacyRow] = await bundle!.dbContext.query<{ legacy_mode: boolean }>(
        `SELECT legacy_mode FROM code_attention_legacy_checkpoints
          WHERE owner_user_id = $1::uuid AND data_epoch = (SELECT data_epoch FROM backup_restore_data_epoch WHERE singleton)`,
        [ownerId]);
      check(legacyRow?.legacy_mode === true, `旧端探针未登记 legacy_mode: ${JSON.stringify(legacyRow)}`);
      // 2) 旧端无头 GET 建检查点 R0 并记录旧计数。
      const legacyCounts0 = await hubCallNoProtocol<{ revision: string; counts: { pendingCount: number; unreadCount: number; ignoredPendingCount: number } }>(
        'GET', '/api/v1/code/attention/counts', undefined, appSession.auth.accessToken);
      check(legacyCounts0.status === 200 && legacyCounts0.json.data,
        `旧端检查点计数失败: ${legacyCounts0.status} ${legacyCounts0.text.slice(0, 200)}`);
      const R0 = legacyCounts0.json.data!.revision;
      const legacyCountsSnapshot = legacyCounts0.json.data!.counts;
      const legacyList0 = await hubCallNoProtocol<{ revision: string; counts: { pendingCount: number }; pending: Array<{ id: string }> }>(
        'GET', `/api/v1/code/attention?view=pending&limit=${DEFAULT_LIST_LIMIT}`, undefined, appSession.auth.accessToken);
      check(legacyList0.status === 200 && legacyList0.json.data?.revision === R0 &&
        JSON.stringify(legacyList0.json.data.counts) === JSON.stringify(legacyCountsSnapshot),
      `旧端检查点首屏与计数不一致: ${JSON.stringify({ listRevision: legacyList0.json.data?.revision, R0 })}`);
      const legacyRecent0 = await hubCallNoProtocol<{
        revision: string;
        recent: Array<{
          id: string; sessionId: string; kind: string; firstAt: string; lastAt: string;
          sourceCount: number; unreadCount: number; items: Array<{ id: string }>;
        }>;
      }>('GET', `/api/v1/code/attention?view=recent&limit=${DEFAULT_LIST_LIMIT}`, undefined, appSession.auth.accessToken);
      check(legacyRecent0.status === 200 && legacyRecent0.json.data?.revision === R0,
        `旧端检查点近期基线失败: ${legacyRecent0.status} ${JSON.stringify({
          R0, revision: legacyRecent0.json.data?.revision, body: legacyRecent0.text.slice(0, 200),
        })}`);
      // 3) 制造 R1 新版本（新审批事项），窗口内旧端无头 GET 仍读检查点 R0/旧计数。
      const newCommand = 'echo s25-app-authority-current';
      sendApproval(randomUUID(), newCommand);
      const newEventId = await until(async () => {
        const [row] = await bundle!.dbContext.query<{ id: string }>(
          `SELECT e.id::text AS id FROM code_attention_events e
             JOIN code_approvals a ON a.id = e.source_id
            WHERE e.owner_user_id = $1::uuid AND a.command_text = $2
            ORDER BY e.occurred_at DESC LIMIT 1`, [ownerId, newCommand]);
        return row?.id ?? null;
      }, Boolean, '真实 App 新版本事项落库', 10_000) as string;
      const legacyCounts1 = await hubCallNoProtocol<{ revision: string; counts: { pendingCount: number } }>(
        'GET', '/api/v1/code/attention/counts', undefined, appSession.auth.accessToken);
      const legacyList1 = await hubCallNoProtocol<{ revision: string; counts: { pendingCount: number }; pending: Array<{ id: string }> }>(
        'GET', `/api/v1/code/attention?view=pending&limit=${DEFAULT_LIST_LIMIT}`, undefined, appSession.auth.accessToken);
      check(legacyCounts1.status === 200 && legacyCounts1.json.data?.revision === R0 && legacyCounts1.json.data.counts.pendingCount === legacyCountsSnapshot.pendingCount,
        `旧端检查点窗口内计数应仍为 R0/旧计数: ${JSON.stringify({ R0, revision: legacyCounts1.json.data?.revision, counts: legacyCounts1.json.data?.counts })}`);
      check(legacyList1.status === 200 && legacyList1.json.data?.revision === R0 &&
        !legacyList1.json.data.pending.some((item) => item.id === newEventId),
      `旧端检查点列表仍应为 R0 且不含新事项: ${JSON.stringify({ R0, revision: legacyList1.json.data?.revision })}`);
      // 3b) 制造真实近期失败事项并推进版本到 R1，旧端无头近期视图仍读 R0 检查点。
      const naturalRecentId = randomUUID();
      await bundle!.dbContext.query(
        `INSERT INTO code_attention_events
           (id, owner_user_id, code_session_id, kind, source_key, source_id, occurred_at)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'failed', $4, NULL, NOW() - INTERVAL '3 seconds')`,
        [naturalRecentId, ownerId, codeSessionId, `run:s25-real-app:${naturalRecentId}`],
      );
      await bundle!.dbContext.query(
        'UPDATE code_attention_owner_state SET revision = revision + 1, updated_at = NOW() WHERE owner_user_id = $1::uuid',
        [ownerId],
      );
      const legacyRecent1 = await hubCallNoProtocol<{ revision: string; recent: Array<{ items: Array<{ id: string }> }> }>(
        'GET', `/api/v1/code/attention?view=recent&limit=${DEFAULT_LIST_LIMIT}`, undefined, appSession.auth.accessToken);
      const legacyRecentIncludes = (legacyRecent1.json.data?.recent ?? [])
        .some((group) => group.items.some((item) => item.id === naturalRecentId));
      check(legacyRecent1.status === 200 && legacyRecent1.json.data?.revision === R0 && !legacyRecentIncludes,
        `旧端检查点近期视图应仍为 R0 且不含新近期事项: ${JSON.stringify({
          status: legacyRecent1.status, R0, revision: legacyRecent1.json.data?.revision, legacyRecentIncludes,
        })}`);
      // 4) 对照：新版带协议头 Node GET 读当前权威视图 R1（不被旧端检查点/legacy 模式影响）。
      const currentCounts = await hubCall<{ revision: string; counts: { pendingCount: number; unreadCount: number; ignoredPendingCount: number }; dataEpoch?: string; permissionGeneration?: string }>(
        'GET', '/api/v1/code/attention/counts', undefined, appSession.auth.accessToken);
      const currentList = await hubCall<{ revision: string; counts: { pendingCount: number }; pending: Array<{ id: string }> }>(
        'GET', `/api/v1/code/attention?view=pending&limit=${DEFAULT_LIST_LIMIT}`, undefined, appSession.auth.accessToken);
      check(currentCounts.status === 200 && currentCounts.json.data && currentList.status === 200 && currentList.json.data,
        `新版带头对照 GET 失败: ${currentCounts.status}/${currentList.status}`);
      const R1 = currentCounts.json.data!.revision;
      check(BigInt(R1) > BigInt(R0), `新版对照版本未推进: R0=${R0} R1=${R1}`);
      check(currentList.json.data!.revision === R1 && currentList.json.data.pending[0]?.id === newEventId,
        `新版对照列表首项应为新事项 R1: ${JSON.stringify({ R1, listRevision: currentList.json.data!.revision, lead: currentList.json.data!.pending[0]?.id })}`);
      // 4b) 三路 GET 中的分组详情：新版带头 R1 返回当前分组与新事项；旧端无头 R0 明确 409，R1 才读当前组。
      const currentRecent = await hubCall<{
        revision: string; recent: Array<{ id: string; sessionId: string; kind: string; sourceCount: number; items: Array<{ id: string }> }>;
      }>('GET', `/api/v1/code/attention?view=recent&limit=${DEFAULT_LIST_LIMIT}`, undefined, appSession.auth.accessToken);
      const recentGroupForEvent = currentRecent.json.data?.recent
        .find((group) => group.items.some((item) => item.id === naturalRecentId));
      check(currentRecent.status === 200 && currentRecent.json.data?.revision === R1 && Boolean(recentGroupForEvent),
        `新版带头近期视图应返回 R1 且含新近期事项: ${JSON.stringify({
          status: currentRecent.status, R1, revision: currentRecent.json.data?.revision,
          groups: currentRecent.json.data?.recent?.map((group) => ({ id: group.id, itemIds: group.items.map((item) => item.id) })),
        })}`);
      const recentGroupId = recentGroupForEvent!.id;
      const currentGroup = await hubCall<{ id: string; sessionId: string; sourceCount: number; items: Array<{ id: string }> }>(
        'GET', `/api/v1/code/attention/groups/${recentGroupId}?revision=${R1}&limit=20`, undefined, appSession.auth.accessToken);
      check(currentGroup.status === 200 && currentGroup.json.data?.id === recentGroupId &&
        currentGroup.json.data.items.some((item) => item.id === naturalRecentId),
      `新版带头分组详情 R1 应返回当前组与新事项: ${JSON.stringify({
        status: currentGroup.status, body: currentGroup.text.slice(0, 300),
      })}`);
      const legacyGroupR0Baseline = legacyRecent0.json.data!.recent.find((group) => group.id === recentGroupId);
      check(legacyGroupR0Baseline, `旧端 R0 近期基线缺少目标分组: ${JSON.stringify({
        recentGroupId, baselineGroupIds: legacyRecent0.json.data!.recent.map((group) => group.id),
      })}`);
      const legacyGroupR0 = await hubCallNoProtocol<{
        id: string; sessionId: string; kind: string; firstAt: string; lastAt: string;
        sourceCount: number; unreadCount: number; items: Array<{ id: string }>;
      }>(
        'GET', `/api/v1/code/attention/groups/${recentGroupId}?revision=${R0}&limit=20`, undefined, appSession.auth.accessToken);
      const legacyGroupR0Data = legacyGroupR0.json.data;
      const legacyGroupR0ItemIds = legacyGroupR0Data?.items?.map((item) => item.id) ?? [];
      const legacyGroupR0BaselineItemIds = legacyGroupR0Baseline.items.map((item) => item.id);
      check(legacyGroupR0.status === 200 && Boolean(legacyGroupR0Data) &&
        legacyGroupR0Data!.id === recentGroupId &&
        legacyGroupR0Data!.sessionId === legacyGroupR0Baseline.sessionId &&
        legacyGroupR0Data!.kind === legacyGroupR0Baseline.kind &&
        legacyGroupR0Data!.firstAt === legacyGroupR0Baseline.firstAt &&
        legacyGroupR0Data!.lastAt === legacyGroupR0Baseline.lastAt &&
        legacyGroupR0Data!.sourceCount === legacyGroupR0Baseline.sourceCount &&
        legacyGroupR0Data!.unreadCount === legacyGroupR0Baseline.unreadCount &&
        JSON.stringify(legacyGroupR0ItemIds) === JSON.stringify(legacyGroupR0BaselineItemIds) &&
        !legacyGroupR0ItemIds.includes(naturalRecentId),
      `旧端无头分组详情 R0 应返回同版 R0 元数据与逐条顺序且不含新项: ${JSON.stringify({
        status: legacyGroupR0.status, code: legacyGroupR0.json.error?.code ?? null,
        baseline: { ...legacyGroupR0Baseline, items: legacyGroupR0BaselineItemIds },
        actual: {
          id: legacyGroupR0Data?.id, sessionId: legacyGroupR0Data?.sessionId, kind: legacyGroupR0Data?.kind,
          firstAt: legacyGroupR0Data?.firstAt, lastAt: legacyGroupR0Data?.lastAt,
          sourceCount: legacyGroupR0Data?.sourceCount, unreadCount: legacyGroupR0Data?.unreadCount,
          itemIds: legacyGroupR0ItemIds,
        },
        naturalRecentId, body: legacyGroupR0.text.slice(0, 300),
      })}`);
      const legacyGroupR1 = await hubCallNoProtocol<Record<string, never>>(
        'GET', `/api/v1/code/attention/groups/${recentGroupId}?revision=${R1}&limit=20`, undefined, appSession.auth.accessToken);
      check(legacyGroupR1.status === 409 && legacyGroupR1.json.error?.code === 'ATTENTION_CURSOR_STALE',
        `旧端无头分组详情 R1 应明确 409 并提示升级端: ${JSON.stringify({
          status: legacyGroupR1.status, code: legacyGroupR1.json.error?.code, body: legacyGroupR1.text.slice(0, 300),
        })}`);
      // S22 第 31 轮 M2-BIZ-47：预置侧栏独立目标会话（较早时间戳，不改变真实 App 冷启默认选中会话）。
      const biz47TargetSessionId = await createIdleCodeSession('biz47-target');
      await bundle!.dbContext.query(
        `UPDATE code_sessions SET title = 'S22-BIZ-47 目标会话', created_at = NOW() - INTERVAL '2 hours',
           updated_at = NOW() - INTERVAL '2 hours' WHERE id = $1::uuid`, [biz47TargetSessionId]);
      // 5) 新 browser context 预置真实登录后导航真实 /code App。
      const appContext = await protocol!.send<{ browserContextId: string }>('Target.createBrowserContext', {});
      const appTarget = await protocol!.send<{ targetId: string }>('Target.createTarget', { url: 'about:blank', browserContextId: appContext.browserContextId });
      const appAttach = await protocol!.send<{ sessionId: string }>('Target.attachToTarget', { targetId: appTarget.targetId, flatten: true });
      const appBrowser = appAttach.sessionId;
      appDebugSession = appBrowser;
      try {
        await protocol!.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false }, appBrowser);
        await protocol!.send('Runtime.enable', {}, appBrowser);
        await protocol!.send('Page.enable', {}, appBrowser);
        await protocol!.send('Page.addScriptToEvaluateOnNewDocument', { source: INJECTION }, appBrowser);
        await protocol!.send('Page.navigate', { url: `${webUrl}/__s25.html?phase=app-seed` }, appBrowser);
        await until(async () => {
          try { return await evaluateIn<boolean>(appBrowser, 'typeof window.__s25SeedSession === "function"'); } catch { return false; }
        }, Boolean, '真实 App 预置助手加载', 20_000);
        await evaluateIn(appBrowser, `window.__s25SeedSession('', ${JSON.stringify(appSession.auth)}, 0)`);
        await protocol!.send('Page.navigate', { url: `${webUrl}/code` }, appBrowser);
        await until(async () => {
          const snap = await domSnapshot(appBrowser);
          return Boolean(snap.bellLabel && String(snap.bellLabel).startsWith('打开「需要你」') && snap.approvalCommandVisible === true);
        }, Boolean, '真实 App 首屏铃铛与审批卡', 40_000);
        const appInitial = await browserState(appBrowser);
        const appInitialDom = await domSnapshot(appBrowser);
        assertAttentionGetProtocol(appInitial.requests, 'real-app-initial');
        check(appInitial.attentionResponses.some((item) => item.status === 200 && item.revision === R1 &&
          item.pendingCount === currentCounts.json.data!.counts.pendingCount && item.attentionProtocol === '1'),
        `真实 App 首屏 GET 未观察到 R1/当前计数: ${JSON.stringify(appInitial.attentionResponses)}`);
        assertNoLegacyRead(appInitial.requests, 'real-app-initial');
        // S22：真实 App 冷启 /code 会发起合法自动访问（无已显示收件箱行，K 为空）；等访问链收尾后按真实网络与数据库逐项核对。
        await waitRealAppVisitSettled(appBrowser, '真实 App 冷启合法访问链收尾');
        const appLoaded = await browserState(appBrowser);
        const coldVisitReqs = appLoaded.requests.filter((item) => item.path.startsWith('/api/v1/code/attention/visits'));
        const coldVisitCreates = coldVisitReqs.filter((item) => item.method === 'POST' && item.path === '/api/v1/code/attention/visits');
        check(coldVisitCreates.length === 1 && coldVisitCreates[0]!.status === 200,
          `真实 App 冷启应恰登记 1 次合法访问: ${JSON.stringify(visitRequestSummary(appLoaded.requests))}`);
        const coldVisitBody = JSON.parse(coldVisitCreates[0]!.bodyText ?? '{}') as Record<string, unknown>;
        check(isUuidText(coldVisitBody.entryId) && isDottedDecimalText(coldVisitBody.entrySeq) && coldVisitBody.entrySeq !== '0',
          `真实 App 冷启访问 entryId/entrySeq 非法: ${JSON.stringify({ entryId: coldVisitBody.entryId, entrySeq: coldVisitBody.entrySeq })}`);
        check(coldVisitBody.sessionId === codeSessionId, `真实 App 冷启访问会话不符: ${String(coldVisitBody.sessionId)}`);
        check(isUuidText(coldVisitBody.dataEpoch), `真实 App 冷启访问 dataEpoch 非法: ${String(coldVisitBody.dataEpoch)}`);
        check(typeof coldVisitBody.intake === 'string' && coldVisitBody.intake.length >= 32 && coldVisitBody.intake.length <= 4096,
          '真实 App 冷启访问缺少有效 intake');
        check(isDottedDecimalText(coldVisitBody.lowerWatermark) && typeof coldVisitBody.watermarkSignature === 'string' &&
          coldVisitBody.watermarkSignature.length >= 16 && typeof coldVisitBody.watermarkSnapshotAt === 'string' &&
          coldVisitBody.watermarkSnapshotAt.length >= 20 && typeof coldVisitBody.watermarkValidUntil === 'string' &&
          coldVisitBody.watermarkValidUntil.length >= 20, '真实 App 冷启访问缺少点击前冻结的签名水位');
        check(isHexDigestText(coldVisitBody.candidateDigest) && coldVisitBody.candidateCount === 0 &&
          coldVisitBody.candidateChunkCount === 0 && Array.isArray(coldVisitBody.selectedIds) &&
          coldVisitBody.selectedIds.length === 0,
        `真实 App 冷启无已显示收件箱行，候选清单应为空: ${JSON.stringify({
          digest: coldVisitBody.candidateDigest, count: coldVisitBody.candidateCount,
          chunks: coldVisitBody.candidateChunkCount, selected: coldVisitBody.selectedIds,
        })}`);
        check(!coldVisitReqs.some((item) => item.path.endsWith('/visits/k-chunks')),
          `真实 App 冷启空候选访问不应提交 K 分块: ${JSON.stringify(visitRequestSummary(appLoaded.requests))}`);
        check(coldVisitReqs.some((item) => item.method === 'POST' && item.path === '/api/v1/code/attention/visits/status' &&
          item.status === 200) && coldVisitReqs[coldVisitReqs.length - 1]!.path === '/api/v1/code/attention/visits/close' &&
          coldVisitReqs[coldVisitReqs.length - 1]!.status === 200,
        `真实 App 冷启访问链缺少状态查询或正常关闭: ${JSON.stringify(visitRequestSummary(appLoaded.requests))}`);
        const coldVisitAudit = await loadVisitAudit();
        const coldVisitRow = coldVisitAudit.visits.find((row) =>
          row.entry_id === coldVisitBody.entryId && row.entry_seq === String(coldVisitBody.entrySeq));
        check(Boolean(coldVisitRow), `真实 App 冷启访问未落库: ${JSON.stringify(coldVisitAudit.visits)}`);
        const coldVisit = coldVisitRow!;
        check(coldVisit.session_id === codeSessionId && coldVisit.data_epoch === coldVisitBody.dataEpoch &&
          coldVisit.has_lower_watermark === true && coldVisit.lower_revision === coldVisitBody.lowerWatermark &&
          coldVisit.candidate_digest === coldVisitBody.candidateDigest && coldVisit.candidate_count === 0 &&
          coldVisit.candidate_chunk_count === 0 && coldVisit.k_received_chunks === 0 &&
          coldVisit.sealed_at !== null && coldVisit.queue_state === 'closed' && coldVisit.closed_at !== null,
        `真实 App 冷启访问落库字段不符: ${JSON.stringify(coldVisitRow)}`);
        check(BigInt(coldVisit.upper_revision) >= BigInt(coldVisit.lower_revision),
          `真实 App 冷启访问 U 小于 L: ${JSON.stringify({ lower: coldVisit.lower_revision, upper: coldVisit.upper_revision })}`);
        // S22（03 L1549 勘误，02 §5.3 / AC-017）：K 空仅表示无已显示收件箱行；服务端按固定 L/U 扫描该会话未读项并出批。
        const coldVisitBatches = coldVisitAudit.batches.filter((batch) => batch.visit_id === coldVisit.visit_id);
        check(coldVisitBatches.length === 1 && coldVisitBatches[0]!.state === 'committed',
          `真实 App 冷启访问应对应恰 1 个 committed 扫描批次: ${JSON.stringify(coldVisitBatches.map((batch) => ({ batchNo: batch.batch_no, state: batch.state })))}`);
        const coldBatch = coldVisitBatches[0]!;
        const coldBatchBody = (item: BrowserRequest): Record<string, unknown> => {
          try { return JSON.parse(item.bodyText ?? '{}') as Record<string, unknown>; } catch { return {}; }
        };
        const coldAccepts = coldVisitReqs.filter((item) => item.method === 'POST' && item.path.endsWith('/visits/batches/accept') &&
          Number(coldBatchBody(item).batchNo) === coldBatch.batch_no);
        const coldReads = coldVisitReqs.filter((item) => item.method === 'PATCH' && item.path.endsWith('/visits/read') &&
          Number(coldBatchBody(item).batchNo) === coldBatch.batch_no);
        check(coldAccepts.length === 1 && coldAccepts[0]!.status === 200 && coldReads.length === 1 && coldReads[0]!.status === 200,
          `真实 App 冷启扫描批次应恰 1 次接纳与 1 次提交且均 200: ${JSON.stringify(visitRequestSummary(appLoaded.requests))}`);
        const coldPerItem = coldBatch.result_summary?.perItemResult ?? [];
        const coldChanged = coldPerItem.filter((item) => item.changed);
        const coldAmbiguous = coldPerItem.filter((item) => !item.changed && item.outcome === 'ambiguous');
        const coldEventById = new Map(coldVisitAudit.events.map((event) => [event.id, event]));
        check(coldChanged.length === 33 && coldAmbiguous.length === 2 && coldPerItem.length === 35,
          `真实 App 冷启扫描批次逐项结果数量不符: ${JSON.stringify({ changed: coldChanged.length, ambiguous: coldAmbiguous.length, total: coldPerItem.length })}`);
        for (const item of coldPerItem) {
          const event = coldEventById.get(item.sourceEventId);
          check(Boolean(event), `真实 App 冷启批次引用未知事项 ${item.sourceEventId}`);
          if (item.changed) {
            check(item.outcome === 'eligible', `真实 App 冷启非 eligible 事项被标读: ${JSON.stringify(item)}`);
            check(event!.born_revision !== null && BigInt(event!.born_revision) <= BigInt(coldVisit.lower_revision),
              `真实 App 冷启被标读事项不是点击前已证旧项: ${JSON.stringify({ event: event!.id, born: event!.born_revision, lower: coldVisit.lower_revision })}`);
            check(event!.read_at !== null, `真实 App 冷启已标读事项在库中仍为未读: ${event!.id}`);
          } else {
            check(item.outcome === 'ambiguous' && event!.born_revision === null && event!.read_at === null,
              `真实 App 冷启难判事项应保持未读: ${JSON.stringify({ item, born: event!.born_revision, readAt: event!.read_at })}`);
          }
        }
        const coldChangedIds = new Set(coldChanged.map((item) => item.sourceEventId));
        check(coldChangedIds.has(newEventId),
          `真实 App 冷启自动标读应含已证旧的 newEventId: ${JSON.stringify({ newEventId, lower: coldVisit.lower_revision })}`);
        const [newEventAfterCold] = await bundle!.dbContext.query<{ id: string; read_at: string | null; born_revision: string | null }>(
          `SELECT id::text AS id, read_at::text AS read_at, born_revision::text AS born_revision
             FROM code_attention_events WHERE id = $1::uuid`, [newEventId]);
        check(Boolean(newEventAfterCold) && newEventAfterCold!.read_at !== null && newEventAfterCold!.born_revision !== null &&
          BigInt(newEventAfterCold!.born_revision) <= BigInt(coldVisit.lower_revision),
        `真实 App 冷启已证旧 newEventId 应由自动访问标读: ${JSON.stringify({ row: newEventAfterCold, lower: coldVisit.lower_revision })}`);
        const coldAmbiguousIds = coldAmbiguous.map((item) => item.sourceEventId);
        check(coldAmbiguousIds.includes(naturalRecentId),
          `真实 App 冷启难判未读项应含 born_revision 缺失的近期失败事项: ${JSON.stringify(coldAmbiguousIds)}`);
        const coldUnreadEvents = coldVisitAudit.events.filter((event) =>
          event.read_at === null && event.ignored_at === null && event.settled_at === null);
        check(coldUnreadEvents.length === 2 && coldUnreadEvents.every((event) => coldAmbiguousIds.includes(event.id)),
          `真实 App 冷启后未读应为 2 条 ambiguous 事项: ${JSON.stringify(coldUnreadEvents.map((event) => ({ id: event.id, kind: event.kind, born: event.born_revision })))}`);
        const coldIgnoredEvents = coldVisitAudit.events.filter((event) => event.ignored_at !== null);
        check(coldIgnoredEvents.length === 3 && coldIgnoredEvents.every((event) => event.read_at === null && !coldChangedIds.has(event.id)),
          `真实 App 冷启后 3 条 ignored 事项应保持原状: ${JSON.stringify(coldIgnoredEvents.map((event) => ({ id: event.id, readAt: event.read_at })))}`);
        check(coldBatch.result_summary?.counts?.unreadCount === 2,
          `真实 App 冷启批次结果 unreadCount 应为 2: ${JSON.stringify(coldBatch.result_summary?.counts)}`);
        // S22：冷启访问的扫描批次提交后版本由 R1 推进；弹窗列表响应应带提交后的当前版本、计数与新 lead id。
        const coldRevision = coldBatch.result_summary?.revision ?? null;
        check(typeof coldRevision === 'string' && isDottedDecimalText(coldRevision) && BigInt(coldRevision) > BigInt(R1),
          `真实 App 冷启批次提交应推进版本: ${JSON.stringify({ R1, coldRevision })}`);
        const realAppVisitBaseline = await visitDbState();
        const appLoadedRequestCount = appLoaded.requests.length;
        const coldStartVisitSummary = {
          visitId: coldVisit.visit_id, lowerWatermark: coldVisit.lower_revision, upperRevision: coldVisit.upper_revision,
          candidateCount: coldVisit.candidate_count,
          batch: {
            batchNo: coldBatch.batch_no, state: coldBatch.state, changed: coldChanged.length, ambiguous: coldAmbiguous.length,
            unreadCount: coldBatch.result_summary?.counts?.unreadCount ?? null, ambiguousIds: coldAmbiguousIds,
          },
          calls: visitRequestSummary(appLoaded.requests).map((item) => `${item.method} ${item.path} ${item.status}`),
        };
        await captureSessionScreenshot(appBrowser, 'real-app-workbench');
        // 打开真实「需要你」弹窗，断言窗口内有待处理行且三类列表响应带当前版本/计数/新 lead id。
        await evaluateIn(appBrowser, `document.querySelector('button[aria-label^="打开「需要你」"]').click()`);
        // S22（03 L1549 勘误）：冷启后仍未读的 ambiguous 失败事项位于「最近动态」分组；先展开含「运行失败」的分组，直到「标为已读」按钮可见。
        await until(async () => evaluateIn<boolean>(appBrowser, `(() => {
          const dialog = document.querySelector('dialog[aria-label="需要你"]');
          if (!dialog) return false;
          if ([...dialog.querySelectorAll('button')].some((b) => (b.textContent || '').trim() === '标为已读')) return true;
          const header = [...dialog.querySelectorAll('button[aria-expanded="false"]')].find((b) => /运行失败/.test(b.textContent || ''));
          if (!header) return false;
          header.click();
          return false;
        })()`, 'real-app-expand-ambiguous-group'), Boolean, '真实 App 收件箱弹窗与待处理标读按钮', 15_000);
        const appDialog = await browserState(appBrowser);
        const dialogDom = await domSnapshot(appBrowser);
        const dialogButtonsBefore = await dialogReadButtonCount(appBrowser);
        assertAttentionGetProtocol(appDialog.requests, 'real-app-dialog');
        check(appDialog.attentionResponses.some((item) => item.status === 200 && item.revision === coldRevision &&
          item.pendingCount === currentCounts.json.data!.counts.pendingCount && item.leadPendingId === newEventId),
        `真实 App 收件箱响应缺少当前版本/计数/新 lead id: ${JSON.stringify({ coldRevision, responses: appDialog.attentionResponses.map((item) => ({
          path: item.path, revision: item.revision, pendingCount: item.pendingCount, leadPendingId: item.leadPendingId,
        })) })}`);
        assertNoLegacyRead(appDialog.requests, 'real-app-dialog');
        // 仅打开铃铛（收件箱弹窗）这段保持零新增 /visits* 与零新增访问库记录：以冷启合法访问收尾为基线。
        assertNoAutoVisitRequests(appDialog.requests.slice(appLoadedRequestCount), 'real-app-dialog');
        check(!appDialog.requests.slice(appLoadedRequestCount).some((item) => item.path.startsWith('/api/v1/code/attention/visits')),
          `仅打开铃铛出现 /visits* 请求: ${JSON.stringify(visitRequestSummary(appDialog.requests.slice(appLoadedRequestCount)))}`);
        const dialogVisitState = await visitDbState();
        check(JSON.stringify(dialogVisitState) === JSON.stringify(realAppVisitBaseline),
          `仅打开铃铛新增了访问库记录: ${JSON.stringify({ baseline: realAppVisitBaseline, now: dialogVisitState })}`);
        // S22（03 L1549 勘误）：手动标读目标改为冷启访问后仍未读的 ambiguous 事项（born_revision IS NULL 的 failed 行）。
        const beforeUnreadRows = await bundle!.dbContext.query<{ id: string; born_revision: string | null; kind: string }>(
          `SELECT id::text AS id, born_revision::text AS born_revision, kind::text AS kind FROM code_attention_events
            WHERE owner_user_id = $1::uuid AND read_at IS NULL AND ignored_at IS NULL AND settled_at IS NULL`, [ownerId]);
        const beforeUnreadIds = new Set(beforeUnreadRows.map((row) => row.id));
        check(beforeUnreadRows.length === 2 && beforeUnreadRows.every((row) => row.born_revision === null &&
          row.kind === 'failed' && coldAmbiguousIds.includes(row.id)),
        `真实 App 弹窗待手动标读集合应为 2 条 ambiguous 未读: ${JSON.stringify(beforeUnreadRows)}`);
        const manualRequestBaseline = (await browserState(appBrowser)).requests.length;
        const clicked = await evaluateIn<Record<string, unknown>>(appBrowser, `(() => {
          const dialog = document.querySelector('dialog[aria-label="需要你"]');
          if (!dialog) return { ok: false };
          const button = [...dialog.querySelectorAll('button')].find((b) => (b.textContent || '').trim() === '标为已读');
          if (!button) return { ok: false };
          const li = button.closest('li');
          const title = li ? li.querySelector('span span') : null;
          button.click();
          return { ok: true, rowTitle: title ? (title.textContent || '').slice(0, 80) : null };
        })()`, 'real-app-click-first-read');
        check(clicked.ok === true, '真实 App 未找到收件箱首个「标为已读」按钮');
        const newlyRead = await until(async () => {
          const rows = await bundle!.dbContext.query<{ id: string }>(
            `SELECT id::text AS id FROM code_attention_events WHERE id = ANY($1::uuid[]) AND read_at IS NOT NULL`,
            [[...beforeUnreadIds]]);
          const changed = rows.map((row) => row.id);
          return changed.length === 1 ? changed : null;
        }, Boolean, '真实 App 标读恰 1 条落库', 20_000) as string[];
        const manualTargetId = newlyRead[0]!;
        check(beforeUnreadIds.has(manualTargetId) && coldAmbiguousIds.includes(manualTargetId),
          `真实 App 首个标读应命中冷启后仍未读的 ambiguous 事项: ${manualTargetId} vs ${JSON.stringify(coldAmbiguousIds)}`);
        check(String(clicked.rowTitle ?? '').includes('运行失败'),
          `真实 App 首个「标为已读」应位于 ambiguous 运行失败行: ${JSON.stringify(clicked)}`);
        await until(async () => {
          const count = await dialogReadButtonCount(appBrowser);
          return count === dialogButtonsBefore - 1;
        }, Boolean, '真实 App 行已读同步', 10_000);
        await delay(350);
        const readAfter = await bundle!.dbContext.query<{ id: string }>(
          `SELECT id::text AS id FROM code_attention_events WHERE id = ANY($1::uuid[]) AND read_at IS NOT NULL`,
          [[...beforeUnreadIds]]);
        check(readAfter.length === 1 && readAfter[0]!.id === manualTargetId,
          `真实 App 标读应恰 1 条且不重复写: ${JSON.stringify({ readAfter, manualTargetId })}`);
        const appFinal = await browserState(appBrowser);
        const appFinalDom = await domSnapshot(appBrowser);
        assertAttentionGetProtocol(appFinal.requests, 'real-app-final');
        const readWrites = appFinal.requests.filter((item) => item.method === 'PATCH'
          && item.path.startsWith('/api/v1/code/attention/events/'));
        check(readWrites.length === 1,
          `真实 App 标读应只发 1 次新版单条写: ${JSON.stringify(readWrites.map(summarizeRequest))}`);
        check(readWrites[0]!.path === `/api/v1/code/attention/events/${manualTargetId}/read`
          && readWrites[0]!.status === 200, `真实 App 标读路径或状态不符: ${JSON.stringify({ manualTargetId, writes: readWrites.map(summarizeRequest) })}`);
        const readBody = JSON.parse(readWrites[0]!.bodyText ?? '{}') as Record<string, unknown>;
        check(Object.keys(readBody).length === 1 && typeof readBody.permissionGeneration === 'string' &&
          readBody.permissionGeneration === await permissionGenerationNow() && !('dataEpoch' in readBody),
        `真实 App 单条标读正文应仅含当前 permissionGeneration: ${JSON.stringify(readBody)}`);
        const legacyBatchWrites = appFinal.requests.filter((item) => item.method === 'PATCH' && item.path === '/api/v1/code/attention/events');
        check(legacyBatchWrites.length === 0, `真实 App 不得发旧批量 PATCH: ${JSON.stringify(legacyBatchWrites.map(summarizeRequest))}`);
        const legacyActionRead = appFinal.requests.filter((item) => item.method === 'PATCH' && item.bodyText?.includes('"action":"read"'));
        check(legacyActionRead.length === 0, '真实 App 不得发旧 action=read');
        // 手动标读这段保持零新增 /visits* 与零新增访问库记录（冷启合法访问基线之上）。
        const manualDelta = appFinal.requests.slice(manualRequestBaseline);
        assertNoAutoVisitRequests(manualDelta, 'real-app-manual-read');
        check(!manualDelta.some((item) => item.path.startsWith('/api/v1/code/attention/visits')),
          `手动标读出现 /visits* 请求: ${JSON.stringify(visitRequestSummary(manualDelta))}`);
        const finalVisitState = await visitDbState();
        check(JSON.stringify(finalVisitState) === JSON.stringify(realAppVisitBaseline),
          `真实 App 手动标读新增了访问库记录: ${JSON.stringify({ baseline: realAppVisitBaseline, now: finalVisitState })}`);
        const finalVisits = await visitCounts();
        check(finalVisits.visits === realAppVisitBaseline.visits && finalVisits.batches === realAppVisitBaseline.batches &&
          finalVisits.visitsRead === realAppVisitBaseline.items,
        `真实 App 最终访问计数与冷启基线不符: ${JSON.stringify({ baseline: realAppVisitBaseline, final: finalVisits })}`);
        autoVisitBaseline = { visits: realAppVisitBaseline.visits, batches: realAppVisitBaseline.batches,
          visitsRead: realAppVisitBaseline.items };
        await captureSessionScreenshot(appBrowser, 'real-app-inbox-read');
        evidence.phases.realApp = {
          legacyProbe: { status: legacyProbe.status, code: legacyProbe.json.error?.code, legacyMode: legacyRow?.legacy_mode },
          R0, R1,
          legacyCounts0: legacyCountsSnapshot,
          legacyWindow: {
            countsRevision: legacyCounts1.json.data?.revision,
            listRevision: legacyList1.json.data?.revision,
            pendingCount: legacyList1.json.data?.counts.pendingCount,
            includesNewEvent: Boolean(legacyList1.json.data?.pending.some((item) => item.id === newEventId)),
            recentRevision: legacyRecent1.json.data?.revision,
            recentIncludesNewEvent: legacyRecentIncludes,
          },
          recentGroup: {
            eventId: naturalRecentId, sessionId: codeSessionId, groupId: recentGroupId,
            currentRecent: {
              status: currentRecent.status, revision: currentRecent.json.data?.revision,
              includesEvent: Boolean(recentGroupForEvent),
              groupCount: currentRecent.json.data?.recent?.length ?? 0,
            },
            currentGroup: {
              status: currentGroup.status, revisionQuery: R1, itemIds: currentGroup.json.data?.items?.map((item) => item.id) ?? [],
              sourceCount: currentGroup.json.data?.sourceCount ?? null,
            },
            legacyGroupR0: {
              status: legacyGroupR0.status, revisionQuery: R0,
              metadata: {
                id: legacyGroupR0Data?.id ?? null, sessionId: legacyGroupR0Data?.sessionId ?? null,
                kind: legacyGroupR0Data?.kind ?? null, firstAt: legacyGroupR0Data?.firstAt ?? null,
                lastAt: legacyGroupR0Data?.lastAt ?? null, sourceCount: legacyGroupR0Data?.sourceCount ?? null,
                unreadCount: legacyGroupR0Data?.unreadCount ?? null,
              },
              itemIds: legacyGroupR0ItemIds,
              baselineItemIds: legacyGroupR0BaselineItemIds,
              excludesNewEvent: !legacyGroupR0ItemIds.includes(naturalRecentId),
            },
            legacyGroupR1: {
              status: legacyGroupR1.status, revisionQuery: R1,
              code: legacyGroupR1.json.error?.code ?? null,
            },
          },
          protocolHead: {
            countsRevision: currentCounts.json.data.revision,
            listRevision: currentList.json.data.revision,
            leadPendingId: currentList.json.data.pending[0]?.id,
            counts: currentCounts.json.data.counts,
          },
          newEventId, newCommand, manualTargetId, coldAmbiguousIds,
          appInitialDom, dialogDom, dialogButtonsBefore, clicked,
          newReadIds: newlyRead, finalVisits,
          coldVisit: coldStartVisitSummary,
          dialogVisitState, finalVisitState,
          readWrite: summarizeRequest(readWrites[0]!),
          readBodyKeys: Object.keys(readBody),
          appRequests: appFinal.requests.map(summarizeRequest),
          attentionResponses: appFinal.attentionResponses.map((item) => ({
            at: item.at, path: item.path, search: item.search, status: item.status, revision: item.revision,
            pendingCount: item.pendingCount, ignoredCount: item.ignoredCount, leadPendingId: item.leadPendingId,
            dataEpoch: item.dataEpoch, permissionGeneration: item.permissionGeneration, attentionProtocol: item.attentionProtocol,
          })),
          appFinalDom,
        };
        recordCheck('real-app-protocol-header-legacy-checkpoint-and-single-read');

        // S22 第 31 轮 M2-BIZ-47：真实 App 未确认写阻挡期侧栏点击零 /visits*、零写、零访问库记录；显式确认后独立点击恢复。
        // 1) 为目标会话种入一条已证旧未读审批（born/eligibility 归零，任意点击 L 均可判 eligible）。
        const biz47ApprovalId = randomUUID();
        const biz47EventId = randomUUID();
        await bundle!.dbContext.query(
          `INSERT INTO code_approvals (id, code_session_id, worker_req_id, action_type, command_text, status, created_at)
           VALUES ($1::uuid, $2::uuid, $3, 'terminal_exec', 'S22-BIZ-47 目标审批', 'pending', NOW() - INTERVAL '30 seconds')`,
          [biz47ApprovalId, biz47TargetSessionId, `s22-biz47-${biz47ApprovalId}`]);
        await bundle!.dbContext.query(
          `INSERT INTO code_attention_events
             (id, owner_user_id, code_session_id, kind, source_key, source_id, occurred_at, data_epoch,
              born_revision, eligibility_from_revision, eligibility_changed_revision)
           SELECT $1::uuid, $2::uuid, $3::uuid, 'approval', $4, $5::uuid, NOW() - INTERVAL '30 seconds',
                  data_epoch, 0, 0, 0 FROM backup_restore_data_epoch WHERE singleton`,
          [biz47EventId, ownerId, biz47TargetSessionId, `approval:${biz47ApprovalId}`, biz47ApprovalId]);
        // 2) 在当前会话制造真实未确认写：忽略已提交但回执丢失且自动核对 GET 断网，保留 unknownWrite 阻挡。
        const biz47BlockCommand = `echo s22-biz47-block-${randomUUID().slice(0, 8)}`;
        await createPendingApprovalEvent(biz47BlockCommand);
        await evaluateIn(appBrowser, `(() => {
          if (!document.querySelector('dialog[aria-label="需要你"]')) {
            document.querySelector('button[aria-label^="打开「需要你」"]')?.click();
          }
          return true;
        })()`);
        await until(() => evaluateIn<boolean>(appBrowser, `Boolean(document.querySelector('dialog[aria-label="需要你"]'))`),
          Boolean, 'M2-BIZ-47 收件箱打开', 10_000);
        const biz47FindUnreadRow = `(() => {
          const dialog = document.querySelector('dialog[aria-label="需要你"]');
          if (!dialog) return null;
          return [...dialog.querySelectorAll('li')].find((item) =>
            item.textContent.includes('待审批') && item.textContent.includes('未读') &&
            [...item.querySelectorAll('button')].some((b) => (b.textContent || '').trim() === '忽略')) || null;
        })()`;
        await until(async () => evaluateIn<boolean>(appBrowser, `Boolean(${biz47FindUnreadRow})`),
          Boolean, 'M2-BIZ-47 收件箱新审批行就绪', 20_000);
        await evaluateIn(appBrowser, `window.__s25FailNextWrite('after-commit'); window.__s25FailNextAttentionGet('network'); true`);
        await evaluateIn(appBrowser, `(() => {
          const row = ${biz47FindUnreadRow};
          [...row.querySelectorAll('button')].find((b) => (b.textContent || '').trim() === '忽略').click();
          return true;
        })()`);
        await until(() => evaluateIn<boolean>(appBrowser, `Boolean(document.body.textContent.includes('操作结果未确认，请先刷新核对。'))`),
          Boolean, 'M2-BIZ-47 未确认写阻挡提示', 20_000);
        const [biz47BlockRow] = await bundle!.dbContext.query<{ ignored_at: string | null }>(
          `SELECT e.ignored_at::text AS ignored_at FROM code_attention_events e JOIN code_approvals a ON a.id = e.source_id
            WHERE e.owner_user_id = $1::uuid AND e.code_session_id = $2::uuid AND a.command_text = $3
            ORDER BY e.occurred_at DESC LIMIT 1`, [ownerId, codeSessionId, biz47BlockCommand]);
        check(Boolean(biz47BlockRow?.ignored_at), 'M2-BIZ-47 原忽略写应已在服务端提交');
        await evaluateIn(appBrowser, `(() => { const b = document.querySelector('button[aria-label="关闭收件箱"]'); if (b) b.click(); return true; })()`);
        await until(() => evaluateIn<boolean>(appBrowser, `!document.querySelector('dialog[aria-label="需要你"]')`), Boolean,
          'M2-BIZ-47 关闭收件箱', 10_000);
        const biz47VisitBaseline = await visitDbState();
        const biz47RequestBaseline = (await browserState(appBrowser)).requests.length;
        // 3) 阻挡期点击侧栏目标会话：零新增 /visits*、零写、零访问库记录。
        const biz47Clicked = await evaluateIn<boolean>(appBrowser, `(() => {
          const button = [...document.querySelectorAll('button[data-nav-action="select-session"]')]
            .find((b) => (b.getAttribute('title') || '').includes('S22-BIZ-47 目标会话'));
          if (!button) return false;
          button.click();
          return true;
        })()`);
        check(biz47Clicked, 'M2-BIZ-47 侧栏未找到目标会话按钮');
        await delay(700);
        const biz47BlockedState = await browserState(appBrowser);
        const biz47BlockedDelta = biz47BlockedState.requests.slice(biz47RequestBaseline);
        check(!biz47BlockedDelta.some((item) => item.path.startsWith('/api/v1/code/attention/visits')),
          `M2-BIZ-47 阻挡期出现 /visits* 请求: ${JSON.stringify(visitRequestSummary(biz47BlockedDelta))}`);
        check(!biz47BlockedDelta.some((item) => (item.method === 'PATCH' || item.method === 'POST') &&
          (item.path.startsWith('/api/v1/code/attention/') || item.path.includes('/visits'))),
        `M2-BIZ-47 阻挡期出现写请求: ${JSON.stringify(biz47BlockedDelta.filter((item) => item.method !== 'GET').map(summarizeRequest))}`);
        const biz47BlockedVisitState = await visitDbState();
        check(JSON.stringify(biz47BlockedVisitState) === JSON.stringify(biz47VisitBaseline),
          `M2-BIZ-47 阻挡期新增访问库记录: ${JSON.stringify({ before: biz47VisitBaseline, after: biz47BlockedVisitState })}`);
        const [biz47TargetBefore] = await bundle!.dbContext.query<{ read_at: string | null }>(
          `SELECT read_at::text AS read_at FROM code_attention_events WHERE id = $1::uuid`, [biz47EventId]);
        check(!biz47TargetBefore?.read_at, 'M2-BIZ-47 阻挡期目标事项被误标已读');
        // 4) 显式打开收件箱点「刷新」核对原写生效，解除阻挡并提示已确认。
        await evaluateIn(appBrowser, `document.querySelector('button[aria-label^="打开「需要你」"]').click()`);
        await until(() => evaluateIn<boolean>(appBrowser, `(() => {
          const dialog = document.querySelector('dialog[aria-label="需要你"]');
          if (!dialog) return false;
          const button = [...dialog.querySelectorAll('button')].find((b) => (b.textContent || '').trim() === '刷新');
          return Boolean(button && !button.disabled);
        })()`), Boolean, 'M2-BIZ-47 收件箱刷新可用', 15_000);
        await evaluateIn(appBrowser, `(() => {
          const dialog = document.querySelector('dialog[aria-label="需要你"]');
          [...dialog.querySelectorAll('button')].find((b) => (b.textContent || '').trim() === '刷新').click();
          return true;
        })()`);
        await until(() => evaluateIn<boolean>(appBrowser, `Boolean(document.body.textContent.includes('操作结果已确认，页面已同步'))`),
          Boolean, 'M2-BIZ-47 显式确认解除阻挡', 20_000);
        await evaluateIn(appBrowser, `(() => { const b = document.querySelector('button[aria-label="关闭收件箱"]'); if (b) b.click(); return true; })()`);
        await until(() => evaluateIn<boolean>(appBrowser, `!document.querySelector('dialog[aria-label="需要你"]')`), Boolean,
          'M2-BIZ-47 再次关闭收件箱', 10_000);
        // 5) 解除阻挡后独立点击同一侧栏会话：登记新访问并自动标读目标已证旧项。
        const biz47RecoveryBaseline = (await browserState(appBrowser)).requests.length;
        const biz47RecoveryVisits = await visitDbState();
        await evaluateIn(appBrowser, `(() => {
          const button = [...document.querySelectorAll('button[data-nav-action="select-session"]')]
            .find((b) => (b.getAttribute('title') || '').includes('S22-BIZ-47 目标会话'));
          button.click();
          return true;
        })()`);
        const biz47Recovered = await until(async () => {
          const state = await browserState(appBrowser);
          const delta = state.requests.slice(biz47RecoveryBaseline);
          const create = delta.find((item) => item.method === 'POST' && item.path === '/api/v1/code/attention/visits' && item.status === 200);
          const close = delta.find((item) => item.method === 'POST' && item.path === '/api/v1/code/attention/visits/close' && item.status === 200);
          return create && close ? { create, close, delta } : null;
        }, Boolean, 'M2-BIZ-47 确认后侧栏独立点击访问收尾', 30_000) as { create: BrowserRequest; close: BrowserRequest; delta: BrowserRequest[] };
        const biz47Read = await until(async () => {
          const [row] = await bundle!.dbContext.query<{ read_at: string | null }>(
            `SELECT read_at::text AS read_at FROM code_attention_events WHERE id = $1::uuid`, [biz47EventId]);
          return row?.read_at ? row.read_at : null;
        }, Boolean, 'M2-BIZ-47 目标已证旧项真实标读', 20_000) as string;
        const biz47RecoveryState = await visitDbState();
        check(biz47RecoveryState.visits === biz47RecoveryVisits.visits + 1,
          `M2-BIZ-47 确认后独立点击应恰新增 1 条访问: ${JSON.stringify({ before: biz47RecoveryVisits, after: biz47RecoveryState })}`);
        check(!biz47Recovered.delta.some((item) => item.method === 'PATCH' && item.path === '/api/v1/code/attention/events'),
          `M2-BIZ-47 恢复点击不得回退旧批量 read: ${JSON.stringify(biz47Recovered.delta.filter((i) => i.method !== 'GET').map(summarizeRequest))}`);
        check(!biz47Recovered.delta.some((item) => item.method === 'PATCH' && item.path.startsWith('/api/v1/code/attention/events/')),
          'M2-BIZ-47 恢复点击不得走手动单条写');
        // 恢复点击产生 1 次合法访问，更新后续阶段零自动访问基线。
        autoVisitBaseline = { visits: biz47RecoveryState.visits, batches: biz47RecoveryState.batches,
          visitsRead: biz47RecoveryState.items };
        recordCheck('biz47-unknown-write-sidebar-block-and-recovery');
        evidence.phases.biz47UnknownWriteSidebar = {
          targetSessionId: biz47TargetSessionId, targetEventId: biz47EventId,
          blockedRequests: biz47BlockedDelta.length, blockedVisitState: biz47BlockedVisitState,
          targetReadAfterBlocked: false,
          confirmedMessageVisible: true,
          recovery: { visitDelta: biz47RecoveryState.visits - biz47RecoveryVisits.visits, targetReadAt: biz47Read,
            create: summarizeRequest(biz47Recovered.create), close: summarizeRequest(biz47Recovered.close) },
        };
      } catch (error) {
        try {
          const diag = await evaluateIn<string>(appBrowser, `JSON.stringify({
            href: location.href, title: document.title,
            body: (document.body && document.body.innerText || '').slice(0, 800),
            errors: (window.__s25Errors || []).slice(-10),
            ready: Boolean(window.__s25Ready)
          })`, 'app-failure-diag');
          const snap = await domSnapshot(appBrowser);
          const state = await browserState(appBrowser);
          await writeFile(path.join(evidenceDir, 'app-failure-debug.json'), redactDiagnosticText(JSON.stringify({
            capturedAt: new Date().toISOString(), diag: JSON.parse(diag), snap, state,
          }, null, 2)), 'utf8');
        } catch { /* ignore app diagnostic */ }
        try {
          const audit = await loadVisitAudit();
          const visitState = await visitDbState();
          const newEventLookup = await bundle!.dbContext.query<{ id: string; read_at: string | null; born_revision: string | null }>(
            `SELECT e.id::text AS id, e.read_at::text AS read_at, e.born_revision::text AS born_revision
               FROM code_attention_events e JOIN code_approvals a ON a.id = e.source_id
              WHERE a.command_text = 'echo s25-app-authority-current' ORDER BY e.occurred_at DESC LIMIT 1`);
          await writeFile(path.join(evidenceDir, 'app-failure-db.json'), JSON.stringify({
            capturedAt: new Date().toISOString(), visitState,
            newEventLookup, visits: audit.visits, batches: audit.batches,
            events: audit.events.map((event) => ({ id: event.id, kind: event.kind, sourceId: event.source_id,
              born: event.born_revision, from: event.eligibility_from_revision,
              changed: event.eligibility_changed_revision, readAt: event.read_at, ignoredAt: event.ignored_at,
              settledAt: event.settled_at, sessionId: event.code_session_id })),
          }, null, 2), 'utf8');
        } catch { /* ignore db diagnostic */ }
        throw error;
      } finally {
        appDebugSession = null;
        try { await protocol!.send('Target.closeTarget', { targetId: appTarget.targetId }); } catch { /* ignore */ }
        try { await protocol!.send('Target.disposeBrowserContext', { browserContextId: appContext.browserContextId }); } catch { /* ignore */ }
      }
    };

    /* ---------- S25 第 26 轮：权限代推进后未确认写跨代迁移与显式新代核对（M2-BIZ-36） ---------- */
    const runBiz36BeforeSendPhase = async () => {
      const phase = 'biz36-before-send';
      const targetSessionId = await createIdleCodeSession(`${phase}-target`);
      const target = await seedRecentAttentionEvent(`${phase}-event`, { sessionId: targetSessionId });
      await openSessionPhase(phase, sessionA, 120);
      await waitHarness((st) => st.loading === false && Boolean(st.counts) &&
        st.pending.length > 0 && st.recent.some((item: { id: string }) => item.id === target.id) &&
        /^(0|[1-9]\d{0,24})$/.test(String(st.permissionGeneration ?? '')),
      `${phase} 归档目标近期事项就绪`, 30_000);
      const frozen = String((await harnessState()).permissionGeneration);
      check((await permissionGenerationNow()) === frozen, `${phase} 页面权限代与库不一致`);
      check((await eventRow(target.id))?.ignored_at === null, `${phase} 前置 ignored_at 应为空`);
      await evaluate(`window.__s25FailNextWrite('before-send')`);
      await evaluate(`(window.__s25Actions.ignore(${JSON.stringify(target.id)}), true)`);
      await waitHarness((st) => st.error === unconfirmedWriteMessage && st.busy === target.id &&
        st.unknownWriteId === target.id && st.unknownWriteAction === 'ignore' &&
        Boolean(st.unknownWriteOperationId) && !st.loading,
      `${phase} 写前断网未确认`, 25_000);
      const opId = String((await harnessState()).unknownWriteOperationId);
      const writesBeforeArchive = (await browserState()).requests.filter((item) => item.method === 'PATCH'
        && item.path === '/api/v1/code/attention/events');
      check(writesBeforeArchive.length === 1 && writesBeforeArchive[0]!.dropped === 'before-send' &&
        writesBeforeArchive[0]!.status === null,
      `${phase} 应只记录一次未送达原写: ${JSON.stringify(writesBeforeArchive.map(summarizeRequest))}`);
      // 归档目标所在独立会话：推进权限代，同时使目标事项从所有可见视图缺席。
      await archiveCodeSession(targetSessionId, `${phase}-target-archive`);
      const advanced = await permissionGenerationNow();
      check(advanced !== frozen, `${phase} 归档未推进权限代: ${advanced}`);
      const [settled] = await bundle!.dbContext.query<{ settled_at: string | null; settled_reason: string | null }>(
        `SELECT settled_at::text AS settled_at, settled_reason FROM code_attention_events WHERE id = $1::uuid`,
        [target.id]);
      check(Boolean(settled?.settled_at) && settled?.settled_reason === 'archived',
        `${phase} 归档目标事项未结清隐藏: ${JSON.stringify(settled)}`);
      await waitHarness((st) => String(st.permissionGeneration ?? '') === advanced && st.busy === target.id &&
        st.unknownWriteId === target.id && st.unknownWriteAction === 'ignore' &&
        st.unknownWriteOperationId === opId && st.error === unconfirmedWriteMessage && !st.loading &&
        Boolean(st.counts), `${phase} 跨权限代迁移仍锁`, 25_000);
      // 后台可见性重取只更新视图，不得解除迁移后的未确认阻挡。
      const beforeVisibility = await browserState();
      await evaluate(`(() => {
        try { Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' }); } catch {}
        document.dispatchEvent(new Event('visibilitychange'));
        return document.visibilityState;
      })()`);
      await until(async () => {
        const s = await browserState();
        return s.requests.slice(beforeVisibility.requests.length).some((item) => item.method === 'GET' &&
          item.path === '/api/v1/code/attention/counts' && item.status === 200);
      }, Boolean, `${phase} 可见性后台刷新`, 20_000);
      const afterVisibility = await harnessState();
      check(afterVisibility.busy === target.id && afterVisibility.unknownWriteId === target.id &&
        afterVisibility.unknownWriteOperationId === opId && afterVisibility.error === unconfirmedWriteMessage,
      `${phase} 后台刷新不得解除迁移阻挡: ${JSON.stringify({
        busy: afterVisibility.busy, unknownWriteId: afterVisibility.unknownWriteId,
        operationId: afterVisibility.unknownWriteOperationId, error: afterVisibility.error,
      })}`);
      // 显式新代核对：目标已归档缺席，缺席不是生效证据，仍保持阻挡且零重写。
      const beforeExplicit = await browserState();
      await evaluate(`window.__s25Actions.refresh()`);
      await until(async () => {
        const s = await browserState();
        const delta = s.requests.slice(beforeExplicit.requests.length);
        const verified = delta.some((item) => item.method === 'GET' && item.path === '/api/v1/code/attention' &&
          item.search.includes('limit=100') && item.status === 200);
        const refreshed = delta.some((item) => item.method === 'GET' && item.path === '/api/v1/code/attention/counts' &&
          item.status === 200);
        return verified && refreshed;
      }, Boolean, `${phase} 显式新代核对目标缺席`, 25_000);
      await delay(150);
      const afterExplicit = await harnessState();
      check(afterExplicit.busy === target.id && afterExplicit.unknownWriteId === target.id &&
        afterExplicit.unknownWriteOperationId === opId && afterExplicit.error === unconfirmedWriteMessage &&
        afterExplicit.denied === false,
      `${phase} 目标缺席不得确认生效或解锁: ${JSON.stringify({
        busy: afterExplicit.busy, unknownWriteId: afterExplicit.unknownWriteId,
        operationId: afterExplicit.unknownWriteOperationId, error: afterExplicit.error, denied: afterExplicit.denied,
      })}`);
      const stateAfterExplicit = await browserState();
      const writesAfterExplicit = stateAfterExplicit.requests.filter((item) => item.method === 'PATCH'
        && item.path === '/api/v1/code/attention/events');
      check(writesAfterExplicit.length === 1 && writesAfterExplicit[0]!.dropped === 'before-send',
        `${phase} 核对不得重写未知写: ${JSON.stringify(writesAfterExplicit.map(summarizeRequest))}`);
      // 显式核对整体 403：走 handleFailure 清退未确认状态与 busy，仍零重写。
      const beforeForbidden = await browserState();
      await evaluate(`(window.__s25FailNextAttentionGet('403'), window.__s25Actions.refresh())`);
      await waitHarness((st) => st.denied === true && st.busy === null && st.unknownWriteId === null &&
        st.unknownWriteOperationId === null && !String(st.error ?? '').includes('操作结果未确认') &&
        !st.loading, `${phase} 显式核对 403 清退`, 25_000);
      const stateForbidden = await browserState();
      const forbiddenGet = stateForbidden.requests.slice(beforeForbidden.requests.length).find((item) =>
        item.method === 'GET' && item.path === '/api/v1/code/attention' && item.status === 403);
      check(Boolean(forbiddenGet) && forbiddenGet!.errorCode === 'FORBIDDEN',
        `${phase} 未观察到显式核对 GET 403: ${JSON.stringify(stateForbidden.requests.slice(beforeForbidden.requests.length).map(summarizeRequest))}`);
      const writesFinal = stateForbidden.requests.filter((item) => item.method === 'PATCH'
        && item.path === '/api/v1/code/attention/events');
      check(writesFinal.length === 1 && writesFinal[0]!.dropped === 'before-send',
        `${phase} 403 清退不得重写: ${JSON.stringify(writesFinal.map(summarizeRequest))}`);
      check((await eventRow(target.id))?.ignored_at === null, `${phase} 未确认写不应生效`);
      assertAttentionGetProtocol(stateForbidden.requests, phase);
      await assertZeroAutoVisits(phase);
      const finalHarness = await harnessState();
      evidence.phases.biz36BeforeSend = {
        eventId: target.id, targetSessionId, frozenPermissionGeneration: frozen,
        advancedPermissionGeneration: advanced, operationId: opId, settled,
        writes: writesFinal.map(summarizeRequest),
        background: {
          busy: afterVisibility.busy, unknownWriteId: afterVisibility.unknownWriteId,
          operationId: afterVisibility.unknownWriteOperationId, error: afterVisibility.error,
        },
        explicitAbsent: {
          busy: afterExplicit.busy, unknownWriteId: afterExplicit.unknownWriteId,
          operationId: afterExplicit.unknownWriteOperationId, error: afterExplicit.error, denied: afterExplicit.denied,
        },
        forbiddenGet: summarizeRequest(forbiddenGet!),
        final: {
          denied: finalHarness.denied, busy: finalHarness.busy,
          unknownWriteId: finalHarness.unknownWriteId, error: finalHarness.error,
        },
      };
      recordCheck('biz36-permission-advance-before-send-migrates-and-403-clears');
    };

    const runBiz36InflightPhase = async () => {
      const phase = 'biz36-inflight';
      await openSessionPhase(phase, sessionA, 120);
      await waitHarness((st) => st.loading === false && Boolean(st.counts) && st.pending.length > 0 &&
        /^(0|[1-9]\d{0,24})$/.test(String(st.permissionGeneration ?? '')),
      `${phase} 首屏就绪`, 30_000);
      const frozen = String((await harnessState()).permissionGeneration);
      check((await permissionGenerationNow()) === frozen, `${phase} 页面权限代与库不一致`);
      const targetId = await createPendingApprovalEvent(`echo s25-${phase}-${randomUUID()}`);
      await waitHarness((st) => st.pending.some((item: { id: string }) => item.id === targetId) &&
        !st.loading && !st.busy, `${phase} 新审批进入列表`, 25_000);
      const holdId = await evaluate<number>(
        `window.__s25HoldNext({ method: 'PATCH', path: '/api/v1/code/attention/events', mode: 'after' })`);
      await evaluate(`(window.__s25Actions.ignore(${JSON.stringify(targetId)}), true)`);
      await until(async () => {
        const s = await browserState();
        const hold = s.holds.find((item) => item.id === holdId);
        return hold?.state === 'taken' && s.requests.some((item) => item.method === 'PATCH' &&
          item.path === '/api/v1/code/attention/events' && item.status === 200 && item.held === true);
      }, Boolean, `${phase} 在途 PATCH 已提交并持响应`, 25_000);
      check((await eventRow(targetId))?.ignored_at !== null, `${phase} 在途写应已服务端提交`);
      await archiveSacrificialSession(`${phase}-sacrifice`);
      const advanced = await permissionGenerationNow();
      check(advanced !== frozen, `${phase} 归档未推进权限代: ${advanced}`);
      await waitHarness((st) => String(st.permissionGeneration ?? '') === advanced && st.busy === targetId &&
        st.unknownWriteId === targetId && st.unknownWriteAction === 'ignore' &&
        Boolean(st.unknownWriteOperationId) && st.error === unconfirmedWriteMessage && !st.loading &&
        Boolean(st.counts), `${phase} 在途写跨代迁移仍锁`, 25_000);
      const opId = String((await harnessState()).unknownWriteOperationId);
      await evaluate(`window.__s25ReleaseHold(${holdId})`);
      await delay(350);
      const afterReleaseHarness = await harnessState();
      check(afterReleaseHarness.busy === targetId && afterReleaseHarness.unknownWriteId === targetId &&
        afterReleaseHarness.unknownWriteOperationId === opId &&
        afterReleaseHarness.error === unconfirmedWriteMessage,
      `${phase} 释放旧 PATCH 响应不得解除新代阻挡: ${JSON.stringify({
        busy: afterReleaseHarness.busy, unknownWriteId: afterReleaseHarness.unknownWriteId,
        operationId: afterReleaseHarness.unknownWriteOperationId, error: afterReleaseHarness.error,
      })}`);
      const beforeExplicit = await browserState();
      await evaluate(`window.__s25Actions.refresh()`);
      await waitHarness((st) => st.error === confirmedWriteMessage && !st.busy &&
        st.unknownWriteId === null && st.unknownWriteOperationId === null && !st.loading &&
        Boolean(st.counts), `${phase} 显式新代核对确认解除`, 25_000);
      await delay(200);
      const stateFinal = await browserState();
      const writes = stateFinal.requests.filter((item) => item.method === 'PATCH'
        && item.path === '/api/v1/code/attention/events');
      check(writes.length === 1 && writes[0]!.status === 200 && writes[0]!.held === true,
        `${phase} 应恰 1 次写且无自动重写: ${JSON.stringify(writes.map(summarizeRequest))}`);
      check(stateFinal.requests.slice(beforeExplicit.requests.length).some((item) => item.method === 'GET' &&
        item.path === '/api/v1/code/attention' && item.search.includes('limit=100') && item.status === 200),
      `${phase} 显式核对未读取权威列表: ${JSON.stringify(stateFinal.requests.slice(beforeExplicit.requests.length).map(summarizeRequest))}`);
      check((await eventRow(targetId))?.ignored_at !== null, `${phase} 确认后事项应保持已忽略`);
      assertAttentionGetProtocol(stateFinal.requests, phase);
      await assertZeroAutoVisits(phase);
      const finalHarness = await harnessState();
      evidence.phases.biz36Inflight = {
        eventId: targetId, frozenPermissionGeneration: frozen, advancedPermissionGeneration: advanced,
        operationId: opId, holdId, writes: writes.map(summarizeRequest),
        afterRelease: {
          busy: afterReleaseHarness.busy, unknownWriteId: afterReleaseHarness.unknownWriteId,
          operationId: afterReleaseHarness.unknownWriteOperationId, error: afterReleaseHarness.error,
        },
        final: {
          busy: finalHarness.busy, unknownWriteId: finalHarness.unknownWriteId,
          error: finalHarness.error,
        },
      };
      recordCheck('biz36-permission-advance-inflight-migrates-and-explicit-confirms-once');
    };

    const runBiz36AutoVerifyPhase = async () => {
      const phase = 'biz36-autoverify';
      await openSessionPhase(phase, sessionA, 120);
      await waitHarness((st) => st.loading === false && Boolean(st.counts) && st.pending.length > 0 &&
        /^(0|[1-9]\d{0,24})$/.test(String(st.permissionGeneration ?? '')),
      `${phase} 首屏就绪`, 30_000);
      const frozen = String((await harnessState()).permissionGeneration);
      check((await permissionGenerationNow()) === frozen, `${phase} 页面权限代与库不一致`);
      const targetId = await createPendingApprovalEvent(`echo s25-${phase}-${randomUUID()}`);
      await waitHarness((st) => st.pending.some((item: { id: string }) => item.id === targetId) &&
        !st.loading && !st.busy, `${phase} 新审批进入列表`, 25_000);
      await evaluate(`window.__s25FailNextWrite('after-commit')`);
      const holdId = await evaluate<number>(
        `window.__s25HoldNext({ method: 'GET', path: '/api/v1/code/attention', searchIncludes: 'limit=100' })`);
      await evaluate(`(window.__s25Actions.ignore(${JSON.stringify(targetId)}), true)`);
      await until(async () => {
        const s = await browserState();
        const hold = s.holds.find((item) => item.id === holdId);
        return hold?.state === 'taken' && s.requests.some((item) => item.method === 'GET' &&
          item.path === '/api/v1/code/attention' && item.search.includes('limit=100') && item.held === true) &&
          s.requests.some((item) => item.method === 'PATCH' && item.path === '/api/v1/code/attention/events' &&
            item.status === 200 && item.dropped === 'after-commit');
      }, Boolean, `${phase} 自动核对 GET 已挂起`, 25_000);
      check((await eventRow(targetId))?.ignored_at !== null, `${phase} 写应已服务端提交`);
      const duringHold = await harnessState();
      check(duringHold.busy === targetId, `${phase} 自动核对挂起期间应保持 busy: ${JSON.stringify({ busy: duringHold.busy })}`);
      await archiveSacrificialSession(`${phase}-sacrifice`);
      const advanced = await permissionGenerationNow();
      check(advanced !== frozen, `${phase} 归档未推进权限代: ${advanced}`);
      await waitHarness((st) => String(st.permissionGeneration ?? '') === advanced && st.busy === targetId &&
        st.unknownWriteId === targetId && st.unknownWriteAction === 'ignore' &&
        Boolean(st.unknownWriteOperationId) && st.error === unconfirmedWriteMessage && !st.loading &&
        Boolean(st.counts), `${phase} 自动核对挂起跨代迁移仍锁`, 25_000);
      const opId = String((await harnessState()).unknownWriteOperationId);
      await evaluate(`window.__s25ReleaseHold(${holdId})`);
      await delay(400);
      const afterReleaseHarness = await harnessState();
      check(afterReleaseHarness.busy === targetId && afterReleaseHarness.unknownWriteId === targetId &&
        afterReleaseHarness.unknownWriteOperationId === opId &&
        afterReleaseHarness.error === unconfirmedWriteMessage,
      `${phase} 释放旧自动核对 GET 不得解除新代阻挡: ${JSON.stringify({
        busy: afterReleaseHarness.busy, unknownWriteId: afterReleaseHarness.unknownWriteId,
        operationId: afterReleaseHarness.unknownWriteOperationId, error: afterReleaseHarness.error,
      })}`);
      const beforeExplicit = await browserState();
      await evaluate(`window.__s25Actions.refresh()`);
      await waitHarness((st) => st.error === confirmedWriteMessage && !st.busy &&
        st.unknownWriteId === null && st.unknownWriteOperationId === null && !st.loading &&
        Boolean(st.counts), `${phase} 显式新代核对确认解除`, 25_000);
      await delay(200);
      const stateFinal = await browserState();
      const writes = stateFinal.requests.filter((item) => item.method === 'PATCH'
        && item.path === '/api/v1/code/attention/events');
      check(writes.length === 1 && writes[0]!.status === 200 && writes[0]!.dropped === 'after-commit',
        `${phase} 应恰 1 次写且无自动重写: ${JSON.stringify(writes.map(summarizeRequest))}`);
      check(stateFinal.requests.slice(beforeExplicit.requests.length).some((item) => item.method === 'GET' &&
        item.path === '/api/v1/code/attention' && item.search.includes('limit=100') && item.status === 200),
      `${phase} 显式核对未读取权威列表: ${JSON.stringify(stateFinal.requests.slice(beforeExplicit.requests.length).map(summarizeRequest))}`);
      check((await eventRow(targetId))?.ignored_at !== null, `${phase} 确认后事项应保持已忽略`);
      assertAttentionGetProtocol(stateFinal.requests, phase);
      await assertZeroAutoVisits(phase);
      const finalHarness = await harnessState();
      evidence.phases.biz36AutoVerify = {
        eventId: targetId, frozenPermissionGeneration: frozen, advancedPermissionGeneration: advanced,
        operationId: opId, holdId, writes: writes.map(summarizeRequest),
        afterRelease: {
          busy: afterReleaseHarness.busy, unknownWriteId: afterReleaseHarness.unknownWriteId,
          operationId: afterReleaseHarness.unknownWriteOperationId, error: afterReleaseHarness.error,
        },
        final: {
          busy: finalHarness.busy, unknownWriteId: finalHarness.unknownWriteId,
          error: finalHarness.error,
        },
      };
      recordCheck('biz36-permission-advance-auto-verification-migrates-and-explicit-confirms-once');
    };

    // 负例模式：加载真实 harness 持运行时签名测试 JWT，再用含该 JWT 的表达式触发失败诊断与脱敏日志，退出 1。
    if (negativeFailureMode) {
      const negativeToken = await openSessionPhase('negative-failure', sessionA, 120);
      await waitHarness((st) => st.accessToken === negativeToken && st.loading === false,
        '负例 harness 持有运行时测试 JWT', 25_000);
      await evaluate<string>(
        `(() => { const held = ${JSON.stringify(negativeToken)}; throw new Error('s25-negative-failure ' + held); })()`,
        'negative-failure-runtime-jwt',
      );
    }

    /* ============================== Phase 0：WS 4002 + 计数/首屏 401 合并续期一次 ============================== */
    {
      const shortToken = signToken(sessionA, 5);
      await protocol.send('Page.navigate', { url: `${webUrl}/__s25.html?phase=seed` }, browser);
      await until(async () => {
        try { return await evaluate<boolean>('typeof window.__s25SeedSession === "function"'); } catch { return false; }
      }, Boolean, 'IndexedDB 助手加载');
      const seedAuth: AuthData = { ...sessionA.auth, accessToken: shortToken };
      const seeded = await evaluate<{ loginInstanceId: string }>(
        `window.__s25SeedSession('', ${JSON.stringify(seedAuth)}, 0)`,
      );
      check(seeded?.loginInstanceId, '预置初始会话失败');
      const beforeEvents = { read: await eventRow(readId), ignore: await eventRow(ignoreId), race: await eventRow(raceId) };

      await openPhase('phase0', false);
      const initial = await until(async () => {
        const st = await harnessState();
        const state = await browserState();
        if (!st || st.loading || !st.counts || st.counts.pendingCount !== initialPendingTotal) return null;
        if (!state.wsEvents.some((item) => item.type === 'ws.connected')) return null;
        if (!state.wsAuth.some((item) => item.tokenTag === tokenTag(shortToken))) return null;
        return { st, state };
      }, Boolean, 'phase0 初始加载与 WS 连接', 30_000) as { st: Record<string, any>; state: BrowserState };
      check(initial.state.wsCloses.length === 0, `phase0 初始连接不应关闭: ${JSON.stringify(initial.state.wsCloses)}`);
      await waitTokenExpired(shortToken);

      // 令牌自然过期后：刷新请求被拦截在途，同时计数/首屏 401，并强制 WS 用过期令牌重连得到真实 4002。
      await evaluate(`window.__s25HoldNext({ method: 'POST', path: '/api/v1/auth/refresh' })`);
      await evaluate(`document.querySelector('[data-testid="refresh"]').click()`);
      const heldInfo = await waitRefreshEntry('phase0');
      await until(async () => {
        const s = await browserState();
        const counts401 = s.requests.filter((item) => item.path === '/api/v1/code/attention/counts' && item.status === 401);
        const lists401 = s.requests.filter((item) => item.method === 'GET' && item.path === '/api/v1/code/attention' && item.status === 401);
        return counts401.length >= 1 && lists401.length >= 3;
      }, Boolean, 'phase0 计数/首屏 401 到达', 10_000);
      const preRelease = await browserState();
      const preCounts401 = preRelease.requests.filter((item) => item.path === '/api/v1/code/attention/counts' && item.status === 401);
      check(preCounts401.length >= 1, `未观察到计数 401: ${JSON.stringify(preRelease.requests)}`);
      const preLists401 = preRelease.requests.filter((item) => item.method === 'GET' && item.path === '/api/v1/code/attention' && item.status === 401);
      check(preLists401.length >= 3, `未观察到三类列表 401: ${JSON.stringify(preRelease.requests)}`);
      await evaluate(`window.__s25Sockets.at(-1).close()`);
      const withExpiredReconnect = await until(async () => {
        const state = await browserState();
        const saw4002 = state.wsCloses.some((item) => item.code === 4002);
        const reauthExpired = state.wsAuth.some((item) => item.tokenTag === tokenTag(shortToken)
          && state.wsCloses.some((close) => close.socketIndex === item.socketIndex && close.code === 4002));
        if (!saw4002 || !reauthExpired) return null;
        const refresh = refreshRequests(state.requests);
        if (refresh.length !== 1 || refresh[0]!.held !== true || refresh[0]!.status !== null) return null;
        return state;
      }, Boolean, 'phase0 WS 过期重连 4002', 25_000) as BrowserState;
      check(withExpiredReconnect.wsConnections.length >= 2, '未观察到 WS 真实重连连接');

      await evaluate(`window.__s25ReleaseHold(${heldInfo.holdId})`);
      const loaded = await until(async () => {
        const st = await harnessState();
        const state = await browserState();
        if (!st || st.loading || !st.counts || st.counts.pendingCount !== initialPendingTotal) return null;
        const connected = state.wsEvents.filter((item) => item.type === 'ws.connected');
        if (connected.length < 2) return null;
        if (!state.wsAuth.some((item) => item.tokenTag === tokenTag(String(st.accessToken)) && item.attentionProtocol === 1)) return null;
        return { st, state };
      }, Boolean, 'phase0 续期完成并重连', 30_000) as { st: Record<string, any>; state: BrowserState };
      const { st, state } = loaded;
      assertAttentionGetProtocol(state.requests, 'phase0');
      const refreshList = refreshRequests(state.requests);
      check(refreshList.length === 1 && refreshList[0]!.status === 200,
        `phase0 应只有一次真实续期且成功: ${JSON.stringify(refreshList)}`);
      const intentId = assertProtocolRefresh(refreshList[0]!, sessionA.sid, dataEpoch);
      const newToken = String(st.accessToken);
      check(newToken !== shortToken && decodeTokenClaims(newToken).sid === sessionA.sid, '续期后访问令牌未切换或 sid 改变');
      const newTag = tokenTag(newToken);
      const oldTag = tokenTag(shortToken);
      const countsList = state.requests.filter((item) => item.path === '/api/v1/code/attention/counts');
      const oldCounts401 = countsList.filter((item) => item.status === 401 && item.authTag === oldTag);
      const newCounts200 = countsList.filter((item) => item.status === 200 && item.authTag === newTag);
      check(oldCounts401.length >= 1 && oldCounts401.some((item) => item.errorCode === 'UNAUTHORIZED'),
        `计数应出现真实 401: ${JSON.stringify(countsList)}`);
      check(newCounts200.length >= oldCounts401.length,
        `计数 401 后未用续期令牌补送: ${JSON.stringify(countsList)}`);
      const listRequests = state.requests.filter((item) => item.method === 'GET' && item.path === '/api/v1/code/attention');
      const oldLists401 = listRequests.filter((item) => item.status === 401 && item.authTag === oldTag);
      const newLists200 = listRequests.filter((item) => item.status === 200 && item.authTag === newTag);
      check(oldLists401.length >= 3, `三类列表应出现真实 401: ${JSON.stringify(listRequests)}`);
      check(newLists200.length >= oldLists401.length, `三类列表 401 后未用续期令牌补送: ${JSON.stringify(listRequests)}`);
      for (const failed of oldLists401) {
        check(newLists200.some((item) => item.search === failed.search),
          `列表补送未保留原查询 ${failed.search}: ${JSON.stringify(listRequests)}`);
      }
      check(state.wsAuth.some((item) => item.tokenTag === newTag && item.attentionProtocol === 1),
        `续期后 WS 未使用新令牌重连: ${JSON.stringify(state.wsAuth)}`);
      const connected = state.wsEvents.filter((item) => item.type === 'ws.connected');
      check(connected.length >= 2 && connected.some((item) => item.sid === sessionA.sid && item.dataEpoch === dataEpoch
        && typeof item.permissionGeneration === 'string'),
      `续期后 WS 未确认当前 sid/dataEpoch/permissionGeneration: ${JSON.stringify(connected)}`);
      const intent = await intentRow(intentId);
      check(intent && intent.uses === 1 && intent.session_id === sessionA.sid && intent.data_epoch === dataEpoch,
        `刷新原意图落库不符合预期: ${JSON.stringify(intent)}`);
      const afterEvents = { read: await eventRow(readId), ignore: await eventRow(ignoreId), race: await eventRow(raceId) };
      check(JSON.stringify(beforeEvents) === JSON.stringify(afterEvents), 'phase0 只读续期不应修改事项状态');
      await assertZeroAutoVisits('phase0');
      assertNoLegacyRead(state.requests, 'phase0');
      const idb = await evaluate<Record<string, any>>(`window.__s25ReadSession('')`);
      check(idb?.session?.accessToken === newToken && idb.session.sid === sessionA.sid && idb.session.dataEpoch === dataEpoch,
        `IndexedDB 会话未更新为续期后凭据: ${JSON.stringify(idb)}`);
      await screenshot('phase0-renewed');
      evidence.phases.phase0 = {
        refreshRequests: refreshList, countsList, listRequests, wsAuth: state.wsAuth, wsCloses: state.wsCloses,
        connected, intent, final: { sid: st.sid, dataEpoch: st.dataEpoch, permissionGeneration: st.permissionGeneration, tokenTag: newTag },
      };
      recordCheck('phase0-ws4002-merged-refresh-replay');

      // 真实 WS 变更帧：新增一条真实审批事项，页面收到 code.attention.changed 并更新计数。
      sendApproval(randomUUID(), 'echo s25-live-frame');
      const live = await until(async () => {
        const state2 = await browserState();
        const st2 = await harnessState();
        const frame = state2.wsEvents.find((item) => item.type === 'code.attention.changed');
        if (!frame || !st2 || st2.counts?.pendingCount !== initialPendingTotal + 1) return null;
        return { frame, state: state2, st: st2 };
      }, Boolean, '真实 WS 变更帧与计数更新', 20_000) as { frame: BrowserWsFrame; state: BrowserState; st: Record<string, any> };
      check(live.frame.dataEpoch === dataEpoch && live.frame.revision === String(pendingTotalAfterLive),
        `WS 变更帧缺少协议上下文或版本不符: ${JSON.stringify(live.frame)}`);
      await assertZeroAutoVisits('phase0-live-frame');
      evidence.phases.liveFrame = { frame: live.frame, counts: live.st.counts };
      recordCheck('phase0-live-ws-frame');
    }

    /* ============================== Phase 1：分页自然到期 ============================== */
    {
      const shortToken = signToken(sessionA, 3);
      await evaluate(`window.__s25UpdateSessionToken('', ${JSON.stringify(shortToken)})`);
      await openPhase('phase1', false);
      const initial = await waitLoaded('phase1');
      check(initial, 'phase1 首屏未加载');
      check(initial.pending.length === DEFAULT_LIST_LIMIT && initial.pendingNextCursor, 'phase1 首屏分页游标缺失');
      await waitTokenExpired(shortToken);
      await evaluate(`document.querySelector('[data-testid="load-page"]').click()`);
      await until(async () => {
        const state = await browserState();
        const maxPending = await evaluate<number>('window.__s25MaxPending || 0');
        const pageReq = state.requests.filter((item) => item.method === 'GET' && item.path === '/api/v1/code/attention'
          && item.search.includes('cursor='));
        const refresh = refreshRequests(state.requests);
        return maxPending > DEFAULT_LIST_LIMIT && pageReq.some((item) => item.status === 200)
          && refresh.some((item) => item.status === 200);
      }, Boolean, 'phase1 第二页加载', 20_000);
      await delay(150);
      const state = await browserState();
      const st = await harnessState();
      const maxPending = await evaluate<number>('window.__s25MaxPending || 0');
      assertAttentionGetProtocol(state.requests, 'phase1');
      const refreshList = refreshRequests(state.requests);
      check(refreshList.length === 1 && refreshList[0]!.status === 200, `phase1 续期次数错误: ${JSON.stringify(refreshList)}`);
      const intentId = assertProtocolRefresh(refreshList[0]!, sessionA.sid, dataEpoch);
      const pageRequests = state.requests.filter((item) => item.method === 'GET' && item.path === '/api/v1/code/attention'
        && item.search.includes('cursor='));
      check(pageRequests.length === 2 && pageRequests[0]!.status === 401 && pageRequests[1]!.status === 200,
        `分页请求应 401 后原游标补送一次: ${JSON.stringify(pageRequests)}`);
      check(pageRequests[0]!.search === pageRequests[1]!.search, '分页补送改变了原 cursor 查询');
      check(maxPending >= pendingTotalAfterLive, `第二页未进入呈现列表: maxPending=${maxPending} expected=${pendingTotalAfterLive}`);
      check((await intentRow(intentId))?.uses === 1, 'phase1 原意图未落库');
      await assertZeroAutoVisits('phase1');
      assertNoLegacyRead(state.requests, 'phase1');
      evidence.phases.phase1 = {
        refreshRequests: refreshList, pageRequests, maxPending,
        final: { sid: st.sid, dataEpoch: st.dataEpoch, permissionGeneration: st.permissionGeneration },
      };
      recordCheck('phase1-pagination-refresh-replay');
    }

    /* ============================== Phase 2：新版单条手动标读自然到期 ============================== */
    {
      const shortToken = signToken(sessionA, 3);
      await evaluate(`window.__s25UpdateSessionToken('', ${JSON.stringify(shortToken)})`);
      await openPhase('phase2', false);
      await waitLoaded('phase2');
      await waitTokenExpired(shortToken);
      const before = await eventRow(readId);
      check(before?.read_at === null, 'phase2 前置 read_at 应为空');
      await evaluate(`(window.__s25Actions.read(${JSON.stringify(readId)}), true)`);
      await until(async () => {
        const s = await browserState();
        const readRequests = s.requests.filter((item) => item.method === 'PATCH'
          && item.path === `/api/v1/code/attention/events/${readId}/read`);
        const dbRow = await eventRow(readId);
        return Boolean(dbRow?.read_at) && readRequests.length >= 2 && readRequests.some((item) => item.status === 200);
      }, Boolean, 'phase2 单条标读落库', 20_000);
      await delay(150);
      const state = await browserState();
      const st = await harnessState();
      const permissionGeneration = String(st.permissionGeneration ?? '');
      check(/^(0|[1-9]\d{0,24})$/.test(permissionGeneration), `phase2 缺少已证权限代: ${JSON.stringify(st)}`);
      assertAttentionGetProtocol(state.requests, 'phase2');
      const refreshList = refreshRequests(state.requests);
      check(refreshList.length === 1 && refreshList[0]!.status === 200, `phase2 续期次数错误: ${JSON.stringify(refreshList)}`);
      const intentId = assertProtocolRefresh(refreshList[0]!, sessionA.sid, dataEpoch);
      const readRequests = state.requests.filter((item) => item.method === 'PATCH'
        && item.path === `/api/v1/code/attention/events/${readId}/read`);
      check(readRequests.length === 2 && readRequests[0]!.status === 401 && readRequests[1]!.status === 200,
        `单条标读应 401 后原路径补送一次: ${JSON.stringify(readRequests)}`);
      const readBody = JSON.stringify({ permissionGeneration });
      check(readRequests[0]!.bodyText === readBody && readRequests[1]!.bodyText === readBody,
        `单条标读补送未保留冻结权限代或误传其它字段: ${JSON.stringify(readRequests)}`);
      const patchEvents = state.requests.filter((item) => item.method === 'PATCH' && item.path === '/api/v1/code/attention/events');
      check(patchEvents.length === 0, `单条标读不应走旧批量入口: ${JSON.stringify(patchEvents)}`);
      check((await eventRow(readId))?.read_at !== null, 'phase2 read_at 未落库');
      check((await intentRow(intentId))?.uses === 1, 'phase2 原意图未落库');
      await assertZeroAutoVisits('phase2');
      assertNoLegacyRead(state.requests, 'phase2');
      evidence.phases.phase2 = { refreshRequests: refreshList, readRequests, final: { sid: st.sid, dataEpoch: st.dataEpoch } };
      recordCheck('phase2-single-read-refresh-replay');
    }

    /* ============================== Phase 3：忽略（携带 dataEpoch）自然到期 ============================== */
    {
      const shortToken = signToken(sessionA, 3);
      await evaluate(`window.__s25UpdateSessionToken('', ${JSON.stringify(shortToken)})`);
      await openPhase('phase3', false);
      await waitLoaded('phase3');
      await waitTokenExpired(shortToken);
      check((await eventRow(ignoreId))?.ignored_at === null, 'phase3 前置 ignored_at 应为空');
      await evaluate(`(window.__s25Actions.ignore(${JSON.stringify(ignoreId)}), true)`);
      await until(async () => {
        const s = await browserState();
        const writes = s.requests.filter((item) => item.method === 'PATCH' && item.path === '/api/v1/code/attention/events');
        const dbRow = await eventRow(ignoreId);
        return Boolean(dbRow?.ignored_at) && writes.length >= 2 && writes.some((item) => item.status === 200);
      }, Boolean, 'phase3 忽略落库', 20_000);
      await delay(150);
      const state = await browserState();
      const st = await harnessState();
      const permissionGeneration = String(st.permissionGeneration ?? '');
      check(/^(0|[1-9]\d{0,24})$/.test(permissionGeneration), `phase3 缺少已证权限代: ${JSON.stringify(st)}`);
      assertAttentionGetProtocol(state.requests, 'phase3');
      const refreshList = refreshRequests(state.requests);
      check(refreshList.length === 1 && refreshList[0]!.status === 200, `phase3 续期次数错误: ${JSON.stringify(refreshList)}`);
      const intentId = assertProtocolRefresh(refreshList[0]!, sessionA.sid, dataEpoch);
      const writes = state.requests.filter((item) => item.method === 'PATCH' && item.path === '/api/v1/code/attention/events');
      check(writes.length === 2 && writes[0]!.status === 401 && writes[1]!.status === 200,
        `忽略应 401 后补送一次: ${JSON.stringify(writes)}`);
      const expectedBody = { action: 'ignore', ids: [ignoreId], dataEpoch, permissionGeneration };
      check(writes[0]!.bodyText === JSON.stringify(expectedBody) && writes[1]!.bodyText === JSON.stringify(expectedBody),
        `忽略补送未保留原正文、dataEpoch 与冻结权限代: ${JSON.stringify(writes)}`);
      check((await eventRow(ignoreId))?.ignored_at !== null, 'phase3 ignored_at 未落库');
      check((await intentRow(intentId))?.uses === 1, 'phase3 原意图未落库');
      await assertZeroAutoVisits('phase3');
      evidence.phases.phase3 = { refreshRequests: refreshList, writes, final: { sid: st.sid, dataEpoch: st.dataEpoch } };
      recordCheck('phase3-ignore-dataEpoch-refresh-replay');
    }

    /* ============================== Phase 4：撤销忽略（携带 dataEpoch）自然到期 ============================== */
    {
      const shortToken = signToken(sessionA, 3);
      await evaluate(`window.__s25UpdateSessionToken('', ${JSON.stringify(shortToken)})`);
      await openPhase('phase4', false);
      const initial = await waitLoaded('phase4');
      check(initial, 'phase4 首屏未加载');
      check(initial.ignored.some((item: { id: string }) => item.id === ignoreId), 'phase4 已忽略行未出现');
      await waitTokenExpired(shortToken);
      await evaluate(`(window.__s25Actions.unignore(${JSON.stringify(ignoreId)}), true)`);
      await until(async () => {
        const s = await browserState();
        const writes = s.requests.filter((item) => item.method === 'PATCH' && item.path === '/api/v1/code/attention/events');
        const dbRow = await eventRow(ignoreId);
        return dbRow?.ignored_at === null && writes.length >= 2 && writes.some((item) => item.status === 200);
      }, Boolean, 'phase4 撤销忽略落库', 20_000);
      await delay(150);
      const state = await browserState();
      const st = await harnessState();
      const permissionGeneration = String(st.permissionGeneration ?? '');
      check(/^(0|[1-9]\d{0,24})$/.test(permissionGeneration), `phase4 缺少已证权限代: ${JSON.stringify(st)}`);
      assertAttentionGetProtocol(state.requests, 'phase4');
      const refreshList = refreshRequests(state.requests);
      check(refreshList.length === 1 && refreshList[0]!.status === 200, `phase4 续期次数错误: ${JSON.stringify(refreshList)}`);
      const intentId = assertProtocolRefresh(refreshList[0]!, sessionA.sid, dataEpoch);
      const writes = state.requests.filter((item) => item.method === 'PATCH' && item.path === '/api/v1/code/attention/events');
      check(writes.length === 2 && writes[0]!.status === 401 && writes[1]!.status === 200,
        `撤销忽略应 401 后补送一次: ${JSON.stringify(writes)}`);
      const expectedBody = { action: 'unignore', ids: [ignoreId], dataEpoch, permissionGeneration };
      check(writes[0]!.bodyText === JSON.stringify(expectedBody) && writes[1]!.bodyText === JSON.stringify(expectedBody),
        `撤销忽略补送未保留原正文、dataEpoch 与冻结权限代: ${JSON.stringify(writes)}`);
      check((await eventRow(ignoreId))?.ignored_at === null, 'phase4 ignored_at 未清空');
      check((await intentRow(intentId))?.uses === 1, 'phase4 原意图未落库');
      await assertZeroAutoVisits('phase4');
      evidence.phases.phase4 = { refreshRequests: refreshList, writes, final: { sid: st.sid, dataEpoch: st.dataEpoch } };
      recordCheck('phase4-unignore-dataEpoch-refresh-replay');
    }

    /* ============================== Phase 5：409 ATTENTION_DATA_EPOCH_STALE 不续期零写 ============================== */
    {
      const stateBefore = await browserState();
      const refreshBefore = refreshRequests(stateBefore.requests).length;
      const wrongEpoch = randomUUID();
      const before = await eventRow(raceId);
      const result = await evaluate<{ ok: boolean; status: number | null; code: string | null }>(
        `window.__s25Actions.staleWrite('ignore', ${JSON.stringify(raceId)}, ${JSON.stringify(wrongEpoch)})`,
      );
      check(result.ok === false && result.status === 409 && result.code === 'ATTENTION_DATA_EPOCH_STALE',
        `旧代忽略未返回 409: ${JSON.stringify(result)}`);
      await delay(150);
      const stateAfter = await browserState();
      check(refreshRequests(stateAfter.requests).length === refreshBefore, '409 旧代请求不应触发续期');
      const staleWrites = stateAfter.requests.filter((item) => item.method === 'PATCH' && item.path === '/api/v1/code/attention/events'
        && item.bodyText?.includes(wrongEpoch));
      check(staleWrites.length === 1 && staleWrites[0]!.status === 409, `旧代写应只发送一次并 409: ${JSON.stringify(staleWrites)}`);
      check(JSON.stringify(await eventRow(raceId)) === JSON.stringify(before), '409 旧代写不应修改事项');
      await assertZeroAutoVisits('phase5');
      evidence.phases.phase5 = { result, staleWrites };
      recordCheck('phase5-409-stale-no-refresh');
    }

    /* ============================== S25 第 24 轮：同代 200 对照 / 真实归档 409 / 未知回执 / 双向主体竞态 / 真实 App ============================== */
    await runSameGenControl(allIds[3]!);
    await runPermissionConflict('perm409Ignore', 'ignore', allIds[4]!);
    await runPermissionConflict('perm409Unignore', 'unignore', allIds[3]!);
    await runPermissionConflict('perm409Read', 'read', allIds[5]!);
    await runUnknownReceiptPhase();
    await runUnknownRecentPhase();
    await runUnknownTruncatedPhase();
    await runOwnerToFamilyRace();
    await runFamilyToOwnerRace();
    await runRealAppPhase();
    await runBiz36BeforeSendPhase();
    await runBiz36InflightPhase();
    await runBiz36AutoVerifyPhase();

    /* ============================== Phase 6：双向换号/退出/撤权/换代竞态 ============================== */
    const runHeldRace = async (options: {
      phase: string; expiredSession: SessionInfo; switchTo?: SessionInfo;
      logout?: boolean; revoke?: boolean; advanceEpoch?: boolean;
    }) => {
      const shortToken = signToken(options.expiredSession, 3);
      const seedAuth: AuthData = { ...options.expiredSession.auth, accessToken: shortToken };
      // 先用新页加载注入助手并预置目标登录（每次新 loginInstanceId，避免历史墓碑影响）。
      await openPhase(`${options.phase}-seed`, false);
      await evaluate(`window.__s25SeedSession('', ${JSON.stringify(seedAuth)}, 0)`);
      await openPhase(options.phase, false);
      await waitHarness((st) => st.loading === false && st.pending.length > 0 && Boolean(st.counts) &&
        /^(0|[1-9]\d{0,24})$/.test(String(st.permissionGeneration ?? '')), `${options.phase} 初始权限代就绪`);
      await evaluate(`window.__s25HoldNext({ method: 'POST', path: '/api/v1/auth/refresh' })`);
      await waitTokenExpired(shortToken);
      const before = await eventRow(raceId);
      // 旧登录的忽略写：401 后等待同一个被拦截的续期（不等待动作 Promise 完成，避免阻塞评估）。
      await evaluate(`(window.__s25Actions.ignore(${JSON.stringify(raceId)}), true)`);
      const heldInfo = await waitRefreshEntry(options.phase);
      await until(async () => {
        const s = await browserState();
        return s.requests.some((item) => item.method === 'PATCH' && item.path === '/api/v1/code/attention/events'
          && item.status === 401 && item.authTag === tokenTag(shortToken));
      }, Boolean, `${options.phase} 旧写 401`, 20_000);
      let switchedAuth: AuthData | null = null;
      if (options.switchTo) {
        switchedAuth = options.switchTo.auth;
        const ok = await evaluate<boolean>(`window.__s25Actions.loginAs(${JSON.stringify(switchedAuth)})`);
        check(ok === true, `${options.phase} 切换登录失败`);
        await until(async () => {
          const st = await harnessState();
          return st && st.accessToken === switchedAuth!.accessToken;
        }, Boolean, `${options.phase} 切换登录生效`, 15_000);
      } else if (options.logout) {
        await evaluate(`window.__s25Actions.logout()`);
        await until(async () => {
          const st = await harnessState();
          const idb = await evaluate<Record<string, any>>(`window.__s25ReadSession('')`);
          const s = await browserState();
          const logoutDone = s.requests.some((item) => item.method === 'POST' && item.path === '/api/v1/auth/logout'
            && item.status === 200);
          return Boolean(st && st.user === null && idb && idb.session === null && logoutDone);
        }, Boolean, `${options.phase} 退出登录生效`, 15_000);
      } else if (options.revoke) {
        await bundle!.dbContext.query('UPDATE user_sessions SET revoked_at = NOW() WHERE id = $1::uuid', [options.expiredSession.sid]);
      } else if (options.advanceEpoch) {
        const nextEpoch = randomUUID();
        await bundle!.dbContext.query(`UPDATE backup_restore_data_epoch
          SET data_epoch = $1::uuid, generation = generation + 1, updated_at = NOW() WHERE singleton`, [nextEpoch]);
      }
      await evaluate(`window.__s25ReleaseHold(${heldInfo.holdId})`);
      await delay(500);
      const state = await browserState();
      const st = await harnessState();
      const refreshList = refreshRequests(state.requests);
      check(refreshList.length === 1 && refreshList[0]!.held === true,
        `${options.phase} 应只有一次被拦截的续期请求: ${JSON.stringify(refreshList)}`);
      if (options.switchTo) {
        check(refreshList[0]!.status === 200 || refreshList[0]!.status === 401,
          `${options.phase} 迟到续期结果异常: ${JSON.stringify(refreshList)}`);
      } else {
        check(refreshList[0]!.status === 401, `${options.phase} 退出/撤权/换代续期应被拒绝: ${JSON.stringify(refreshList)}`);
      }
      const writes = state.requests.filter((item) => item.method === 'PATCH' && item.path === '/api/v1/code/attention/events');
      check(writes.length === 1 && writes[0]!.status === 401,
        `${options.phase} 旧写不得补送或再次发送: ${JSON.stringify(writes)}`);
      check(JSON.stringify(await eventRow(raceId)) === JSON.stringify(before),
        `${options.phase} 竞态旧写不得修改事项`);
      if (options.switchTo) {
        check(st.accessToken === options.switchTo.auth.accessToken, `${options.phase} 切换后的新登录被旧续期覆盖`);
        check(st.sid === options.switchTo.sid, `${options.phase} 页面未保持新登录 sid`);
      } else if (options.logout) {
        check(st.user === null, `${options.phase} 退出后不应恢复旧用户`);
      } else if (options.revoke || options.advanceEpoch) {
        check(st.user === null && Boolean(st.revokedReason), `${options.phase} 撤权/换代后应立即下线: ${JSON.stringify(st)}`);
      }
      await assertZeroAutoVisits(options.phase);
      evidence.phases[options.phase] = {
        refreshRequests: refreshList, writes,
        final: { user: st.user, sid: st.sid, dataEpoch: st.dataEpoch, revokedReason: st.revokedReason },
      };
      recordCheck(options.phase);
    };

    // A → B：A 续期在途时切换到同一主人的另一真实登录 B。
    await runHeldRace({ phase: 'raceAtoB', expiredSession: sessionA, switchTo: sessionB });
    // B → A：B 续期在途时切回 A 的真实登录。
    await runHeldRace({ phase: 'raceBtoA', expiredSession: sessionB, switchTo: sessionA });
    // 退出：续期在途时主动退出，旧刷新不得写回。
    await runHeldRace({ phase: 'raceLogout', expiredSession: sessionC, logout: true });
    // 撤权：续期在途时服务端吊销登录行，刷新 401 立即下线且旧写不补送。
    await runHeldRace({ phase: 'raceRevoke', expiredSession: sessionD, revoke: true });
    // 恢复换代：续期在途时数据代推进，旧登录刷新 401 立即下线且旧写不补送。
    await runHeldRace({ phase: 'raceEpoch', expiredSession: sessionE, advanceEpoch: true });

    // 真实旧批量 read 拒绝（最后执行，避免标记旧端模式影响此前读请求）。
    {
      const loginRes = await hubCall<AuthData>('POST', '/api/v1/auth/login', {
        username: ownerUsername, password: ownerPassword, deviceType: 'web', deviceLabel: 'S25 legacy probe',
      });
      check(loginRes.status === 200 && loginRes.json.data, '旧 read 探针登录失败');
      const legacyRes = await hubCall('PATCH', '/api/v1/code/attention/events', { action: 'read', ids: [raceId] }, loginRes.json.data.accessToken);
      check(legacyRes.status === 422 && legacyRes.json.error?.code === 'ATTENTION_READ_CLIENT_UPGRADE',
        `旧批量 read 未固定拒绝: ${legacyRes.status} ${legacyRes.text.slice(0, 200)}`);
      evidence.phases.legacyRead = { status: legacyRes.status, code: legacyRes.json.error?.code };
      recordCheck('legacy-read-422');
    }

    await assertZeroAutoVisits('final');
    const finalVisits = await visitCounts();
    const eventsFinal = await bundle.dbContext.query(
      `SELECT id::text AS id, read_at::text AS read_at, ignored_at::text AS ignored_at, data_epoch::text AS data_epoch
         FROM code_attention_events WHERE id = ANY($1::uuid[]) ORDER BY id`, [allIds]);
    evidence.db = { finalVisits, eventsFinal, refreshIntents: await bundle.dbContext.query(
      `SELECT intent_id::text AS intent_id, session_id::text AS session_id, data_epoch::text AS data_epoch, uses
         FROM code_attention_refresh_intents ORDER BY first_used_at`),
      epoch: await bundle.dbContext.query('SELECT data_epoch::text AS data_epoch, generation::text AS generation FROM backup_restore_data_epoch WHERE singleton') };
    evidence.endedAt = new Date().toISOString();
    summary = evidence;
    await writeFile(path.join(evidenceDir, 'browser-evidence.json'), JSON.stringify(evidence, null, 2), 'utf8');
    console.log('S25_BROWSER_INTEGRATION_OK', JSON.stringify({
      checks: evidence.checks.length, phases: Object.keys(evidence.phases), finalVisits,
    }));
  } catch (error) {
    runError = error;
    try {
      if (protocol) {
        const debugTarget = await protocol.send<{ targetInfos: Array<{ targetId: string; url: string }> }>('Target.getTargets', {});
        const pageTarget = debugTarget.targetInfos.find((item) => item.url.includes('/code'))
          ?? debugTarget.targetInfos.find((item) => item.url.includes('__s25.html'));
        let debugSessionId: string | null = appDebugSession;
        let debugTargetUrl: string | null = appDebugSession ? 'active-app-session' : null;
        if (!debugSessionId && pageTarget) {
          const attached = await protocol.send<{ sessionId: string }>('Target.attachToTarget', { targetId: pageTarget.targetId, flatten: true });
          debugSessionId = attached.sessionId;
          debugTargetUrl = pageTarget.url;
        }
        if (debugSessionId) {
          const debugResult = await protocol.send<{ result: { value?: unknown } }>('Runtime.evaluate', {
            expression: SAFE_FAILURE_DEBUG_EXPRESSION, returnByValue: true, awaitPromise: true,
          }, debugSessionId, 5000);
          let page: unknown = null;
          try { page = JSON.parse(String(debugResult.result?.value ?? '{}')); } catch { page = { parseFailed: true }; }
          const safeError = redactDiagnosticText(error instanceof Error ? error.message : String(error)).slice(0, 300);
          await writeFile(path.join(evidenceDir, 'failure-debug.json'), JSON.stringify({
            capturedAt: new Date().toISOString(), error: safeError, targetUrl: debugTargetUrl,
            targetUrls: debugTarget.targetInfos.map((item) => item.url), page,
          }, null, 2), 'utf8');
        }
      }
    } catch { /* ignore debug capture */ }
    console.error('S25_BROWSER_INTEGRATION_FAILED',
      redactDiagnosticText(error instanceof Error ? error.stack ?? error.message : String(error)));
  } finally {
    if (workerHeartbeatTimer) { clearInterval(workerHeartbeatTimer); workerHeartbeatTimer = undefined; }
    workerClosed = true;
    // 各自独立限时、异常隔离且按 worker→vite→hub 顺序关闭；任一步超时只记警告并继续 finalize 资源清理。
    const workerClose = await runBoundedClose('worker.close', () => {
      try { worker?.close(); } catch { /* ignore */ }
      try { worker?.terminate(); } catch { /* ignore */ }
    });
    const viteClose = await runBoundedClose('vite.close', () => vite?.close());
    const hubClose = await runBoundedClose('hub.close', () => bundle?.close());
    const serviceClose: Record<string, TimedCloseResult> = { worker: workerClose, vite: viteClose, hub: hubClose };
    for (const result of Object.values(serviceClose)) {
      if (!result.ok) cleanupWarnings.push(result.error ?? 'service close warning');
    }
    cleanupResult = await finalizeBrowserCleanup({
      adminUrl, evidenceDir, protocol, chrome, tempRoot, scenarioDatabases, cleanupFailures,
      cleanupWarnings, serviceClose, injectedCloseStall,
    });
    if (summary) {
      try {
        await writeFile(path.join(evidenceDir, 'run-summary.json'), JSON.stringify({
          ok: !runError && cleanupResult.ok === true, cleanupOk: cleanupResult.ok, summary, cleanup: cleanupResult,
        }, null, 2), 'utf8');
      } catch { /* cleanup.json remains source */ }
    }
  }
  if (runError) {
    if (cleanupResult && cleanupResult.ok !== true) console.error('CLEANUP_FAILED', JSON.stringify(cleanupResult));
    process.exit(1);
  }
  if (!cleanupResult || cleanupResult.ok !== true) {
    console.error('CLEANUP_FAILED', JSON.stringify(cleanupResult));
    process.exit(2);
  }
  process.exit(0);
}

main().catch((error) => {
  console.error('S25_BROWSER_INTEGRATION_FATAL',
    redactDiagnosticText(error instanceof Error ? error.stack ?? error.message : String(error)));
  process.exit(1);
});
