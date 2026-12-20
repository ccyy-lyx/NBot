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

type Frame = { id?: number; method?: string; params?: Record<string, unknown>; result?: unknown; error?: { message: string } };
type AuthData = { user: { id: string; username?: string; displayName?: string; role: string }; accessToken: string; refreshToken: string };
type AppBundle = {
  app: { listen: (options: { host: string; port: number }) => Promise<string> };
  workerHub: { isQueueDispatchReady: () => boolean };
  dbContext: { query: <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]> };
  close: () => Promise<void>;
};
type BrowserRequest = {
  method: string; path: string; search: string; bodyText: string | null; authTag: string | null;
  status: number | null; errorCode: string | null; held: boolean; at: number;
};
type BrowserWsFrame = { type: string; at: number; sid?: string; dataEpoch?: string; permissionGeneration?: string; revision?: string; refetchAll?: boolean; affectedCount?: number };
type BrowserState = {
  phase: string; requests: BrowserRequest[];
  wsConnections: Array<{ at: number; url: string; socketIndex: number }>;
  wsAuth: Array<{ at: number; socketIndex: number; tokenTag: string | null; attentionProtocol: unknown }>;
  wsCloses: Array<{ at: number; code: number; reason: string; socketIndex: number }>;
  wsEvents: BrowserWsFrame[];
  holds: Array<{ id: number; state: string; mode: string; method: string; pathIncludes: string; takenAt?: number; releasedAt?: number }>;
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

async function stopOwnedChrome(proc: ChildProcess): Promise<{ pid: number | null; exited: boolean; code: number | null; signal: string | null }> {
  const pid = proc.pid ?? null;
  if (proc.exitCode !== null || proc.signalCode !== null) {
    return { pid, exited: true, code: proc.exitCode, signal: proc.signalCode };
  }
  const exited = once(proc, 'exit').then(() => true);
  try { proc.kill(); } catch { /* ignore */ }
  const result = await Promise.race([exited, delay(4_000).then(() => false)]);
  if (!result) {
    try { proc.kill('SIGKILL'); } catch { /* ignore */ }
    await Promise.race([exited, delay(2_000)]);
  }
  return { pid, exited: proc.exitCode !== null || proc.signalCode !== null, code: proc.exitCode, signal: proc.signalCode };
}

async function finalizeBrowserCleanup(options: {
  adminUrl?: string; evidenceDir: string; protocol?: BrowserProtocol; chrome?: ChildProcess;
  tempRoot: string; scenarioDatabases: string[]; cleanupFailures: string[];
}): Promise<Record<string, unknown>> {
  const { adminUrl, evidenceDir, protocol, chrome, tempRoot, scenarioDatabases, cleanupFailures } = options;
  try {
    if (protocol) {
      await protocol.send('Browser.close', {}, undefined, 5000).catch(() => undefined);
      protocol.close();
    }
  } catch (error) { cleanupFailures.push(`protocol close failed: ${String(error)}`); }
  let chromeStop: Record<string, unknown> | null = null;
  if (chrome) {
    try {
      chromeStop = await stopOwnedChrome(chrome);
      if (!chromeStop.exited) cleanupFailures.push(`chrome still alive pid=${chrome.pid}`);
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
    failures: cleanupFailures, recordedAt: new Date().toISOString(),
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
  const params = new URLSearchParams(location.search);
  const state = {
    phase: params.get('phase') || 'default',
    requests: [], wsConnections: [], wsAuth: [], wsCloses: [], wsEvents: [],
    holds: [], holdSeq: 0,
  };
  window.__s25 = state;
  window.__s25Sockets = [];
  if (params.get('holdRefresh') === '1') {
    state.holds.push({ id: ++state.holdSeq, method: 'POST', pathIncludes: '/api/v1/auth/refresh', mode: 'before', state: 'armed' });
  }
  window.__s25HoldNext = (match) => {
    const id = ++state.holdSeq;
    state.holds.push({
      id, method: String(match && match.method || 'GET').toUpperCase(),
      pathIncludes: match && match.path ? String(match.path) : '', mode: 'before', state: 'armed',
    });
    return id;
  };
  const takeArmedHold = (method, parsed) => {
    for (const hold of state.holds) {
      if (hold.state !== 'armed' || hold.method !== method) continue;
      if (hold.pathIncludes && !parsed.pathname.includes(hold.pathIncludes)) continue;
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
    const entry = { method, path: parsed.pathname, search: parsed.search, bodyText, authTag,
      status: null, errorCode: null, held: false, at: now() };
    state.requests.push(entry);
    const recordResponse = (response) => {
      entry.status = response.status;
      try {
        response.clone().json().then((json) => {
          if (json && json.ok === false && json.error) entry.errorCode = json.error.code || null;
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
    const response = await originalFetch(...args);
    recordResponse(response);
    return response;
  };
  const OriginalWebSocket = window.WebSocket;
  window.WebSocket = class extends OriginalWebSocket {
    constructor(url, protocols) {
      super(url, protocols);
      const socketIndex = state.wsConnections.push({ at: now(), url: String(url), socketIndex: state.wsConnections.length }) - 1;
      this.__s25Index = socketIndex;
      window.__s25Sockets.push(this);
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
import { useCodeAttention } from '/src/hooks/useCodeAttention.ts';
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
  const attention = useCodeAttention({
    api: auth.api,
    ownerId: auth.user?.role === 'owner' ? auth.user.id : null,
    authGeneration: auth.authGeneration,
    open: true,
    contextKey,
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
    pending: attention.pages?.pending.pending.map((item) => ({
      id: item.id, readAt: item.readAt, ignoredAt: item.ignoredAt,
    })) ?? [],
    ignored: attention.pages?.ignored.ignored.map((item) => ({
      id: item.id, readAt: item.readAt, ignoredAt: item.ignoredAt,
    })) ?? [],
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
      loadPage: () => attention.loadPage('pending'),
      read: (id: string) => attention.update({ id, action: 'read' }),
      ignore: (id: string) => attention.update({ id, action: 'ignore' }),
      unignore: (id: string) => attention.update({ id, action: 'unignore' }),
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
    </div>
  );
}

createRoot(document.getElementById('root')!).render(
  <AuthProvider><Harness /></AuthProvider>
);
`;

const HARNESS_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>S25 harness</title></head>
<body><div id="root"></div><script type="module" src="/__s25_harness.tsx"></script></body></html>`;

/* ------------------------------ 主流程 ------------------------------ */

type SessionInfo = {
  label: string; auth: AuthData; username: string; password: string; sid: string; dataEpoch: string;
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
  let tempRoot = '';
  let chromeDir = '';
  let chrome: ChildProcess | undefined;
  let protocol: BrowserProtocol | undefined;
  let vite: ViteDevServer | undefined;
  let bundle: AppBundle | undefined;
  let worker: WebSocket | undefined;
  let workerClosed = false;
  let runError: unknown = null;
  let summary: Record<string, unknown> | null = null;
  let cleanupResult: Record<string, unknown> | null = null;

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
        { sub: ownerId, role: 'owner', tv: tokenVersion, sid: session.sid, ep: session.dataEpoch }, jwtSecret, ttlSeconds,
      );
      const claims = decodeTokenClaims(token);
      check(claims.sid === session.sid && claims.ep === session.dataEpoch, '签名令牌声明与登录不匹配');
      return token;
    };
    const loginSession = async (label: string): Promise<SessionInfo> => {
      const res = await hubCall<AuthData>('POST', '/api/v1/auth/login', {
        username: ownerUsername, password: ownerPassword, deviceType: 'web', deviceLabel: `S25 ${label}`,
      });
      check(res.status === 200 && res.json.data, `登录 ${label} 失败: ${res.status}`);
      const claims = decodeTokenClaims(res.json.data.accessToken);
      check(claims.sid && claims.ep, `登录 ${label} 缺少 sid/ep`);
      return { label, auth: res.json.data, username: ownerUsername, password: ownerPassword, sid: claims.sid, dataEpoch: claims.ep };
    };
    const sessionA: SessionInfo = {
      label: 'A', auth: setupAuth, username: ownerUsername, password: ownerPassword, sid: setupClaims.sid, dataEpoch: setupClaims.ep!,
    };
    const sessionB = await loginSession('B');
    const sessionC = await loginSession('C');
    const sessionD = await loginSession('D');
    const sessionE = await loginSession('E');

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
      socket.on('message', (raw) => {
        const frame = JSON.parse(raw.toString()) as { reqId?: string; method?: string };
        if (frame.reqId && frame.method && socket.readyState === WebSocket.OPEN) {
          socket.send(JSON.stringify({ type: 'rpc.response', reqId: frame.reqId, ok: true, data: {} }));
        }
      });
      socket.on('close', () => { if (!workerClosed) setTimeout(() => { void connectWorker().catch(() => undefined); }, 250); });
      socket.send(JSON.stringify({
        type: 'worker.hello',
        payload: { installId: workerInstallId, nodeKey: 's25-worker', agents: { codex: { ready: true } }, dispatchProtocol: 1, receiptStoreId: workerReceiptStoreId },
      }));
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

    const evaluate = async <T>(expression: string): Promise<T> => {
      const result = await protocol!.send<{ result: { value?: T }; exceptionDetails?: unknown }>(
        'Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, browser,
      );
      check(!result.exceptionDetails, `浏览器脚本执行失败: ${expression.slice(0, 160)} ${JSON.stringify(result.exceptionDetails)}`);
      return result.result.value as T;
    };
    const browserState = () => evaluate<BrowserState>('window.__s25');
    const harnessState = () => evaluate<Record<string, any>>('window.__s25State || null');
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
            mod = res.status + ' ' + res.headers.get('content-type') + ' ' + (await res.text()).slice(0, 400);
          } catch (e) { mod = 'fetch failed: ' + String(e); }
          return JSON.stringify({ href: location.href, ready: Boolean(window.__s25Ready), body: document.body?.innerHTML?.slice(0, 500), mod });
        })()`).catch((e) => `debug failed ${String(e)}`);
        throw new Error(`${error instanceof Error ? error.message : String(error)} debug=${debug}`);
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
      check(counts.visits === 0 && counts.batches === 0 && counts.visitsRead === 0,
        `${label}: 不应产生自动访问/批次/标读项: ${JSON.stringify(counts)}`);
    };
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

    const evidence: Record<string, any> = {
      startedAt: new Date().toISOString(), database: database.name, ownerId, dataEpoch,
      eventIds: { readId, ignoreId, raceId, page2FirstId, allCount: allIds.length },
      phases: {}, db: {}, checks: [],
    };
    const recordCheck = (name: string, detail?: unknown) => {
      evidence.checks.push({ name, ok: true, ...(detail === undefined ? {} : { detail }) });
    };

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
      const refreshList = refreshRequests(state.requests);
      check(refreshList.length === 1 && refreshList[0]!.status === 200, `phase2 续期次数错误: ${JSON.stringify(refreshList)}`);
      const intentId = assertProtocolRefresh(refreshList[0]!, sessionA.sid, dataEpoch);
      const readRequests = state.requests.filter((item) => item.method === 'PATCH'
        && item.path === `/api/v1/code/attention/events/${readId}/read`);
      check(readRequests.length === 2 && readRequests[0]!.status === 401 && readRequests[1]!.status === 200,
        `单条标读应 401 后原路径补送一次: ${JSON.stringify(readRequests)}`);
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
      const refreshList = refreshRequests(state.requests);
      check(refreshList.length === 1 && refreshList[0]!.status === 200, `phase3 续期次数错误: ${JSON.stringify(refreshList)}`);
      const intentId = assertProtocolRefresh(refreshList[0]!, sessionA.sid, dataEpoch);
      const writes = state.requests.filter((item) => item.method === 'PATCH' && item.path === '/api/v1/code/attention/events');
      check(writes.length === 2 && writes[0]!.status === 401 && writes[1]!.status === 200,
        `忽略应 401 后补送一次: ${JSON.stringify(writes)}`);
      const expectedBody = { action: 'ignore', ids: [ignoreId], dataEpoch };
      check(writes[0]!.bodyText === JSON.stringify(expectedBody) && writes[1]!.bodyText === JSON.stringify(expectedBody),
        `忽略补送未保留原正文与 dataEpoch: ${JSON.stringify(writes)}`);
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
      const refreshList = refreshRequests(state.requests);
      check(refreshList.length === 1 && refreshList[0]!.status === 200, `phase4 续期次数错误: ${JSON.stringify(refreshList)}`);
      const intentId = assertProtocolRefresh(refreshList[0]!, sessionA.sid, dataEpoch);
      const writes = state.requests.filter((item) => item.method === 'PATCH' && item.path === '/api/v1/code/attention/events');
      check(writes.length === 2 && writes[0]!.status === 401 && writes[1]!.status === 200,
        `撤销忽略应 401 后补送一次: ${JSON.stringify(writes)}`);
      const expectedBody = { action: 'unignore', ids: [ignoreId], dataEpoch };
      check(writes[0]!.bodyText === JSON.stringify(expectedBody) && writes[1]!.bodyText === JSON.stringify(expectedBody),
        `撤销忽略补送未保留原正文与 dataEpoch: ${JSON.stringify(writes)}`);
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

    /* ============================== Phase 6：双向换号/退出/撤权/换代竞态 ============================== */
    const runHeldRace = async (options: {
      phase: string; expiredSession: SessionInfo; switchTo?: SessionInfo;
      logout?: boolean; revoke?: boolean; advanceEpoch?: boolean;
    }) => {
      const expiredToken = signToken(options.expiredSession, -30);
      const seedAuth: AuthData = { ...options.expiredSession.auth, accessToken: expiredToken };
      // 先用新页加载注入助手并预置目标登录（每次新 loginInstanceId，避免历史墓碑影响）。
      await openPhase(`${options.phase}-seed`, false);
      await evaluate(`window.__s25SeedSession('', ${JSON.stringify(seedAuth)}, 0)`);
      await openPhase(options.phase, true);
      const heldInfo = await waitRefreshEntry(options.phase);
      const before = await eventRow(raceId);
      // 旧登录的忽略写：401 后等待同一个被拦截的续期（不等待动作 Promise 完成，避免阻塞评估）。
      await evaluate(`(window.__s25Actions.ignore(${JSON.stringify(raceId)}), true)`);
      await until(async () => {
        const s = await browserState();
        return s.requests.some((item) => item.method === 'PATCH' && item.path === '/api/v1/code/attention/events'
          && item.status === 401 && item.authTag === tokenTag(expiredToken));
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
        const pageTarget = debugTarget.targetInfos.find((item) => item.url.includes('__s25.html'));
        if (pageTarget) {
          const attached = await protocol.send<{ sessionId: string }>('Target.attachToTarget', { targetId: pageTarget.targetId, flatten: true });
          const debugResult = await protocol.send<{ result: { value?: unknown } }>('Runtime.evaluate', {
            expression: 'JSON.stringify({ state: window.__s25State || null, requests: (window.__s25 && window.__s25.requests) || [], wsAuth: (window.__s25 && window.__s25.wsAuth) || [], wsCloses: (window.__s25 && window.__s25.wsCloses) || [], wsEvents: (window.__s25 && window.__s25.wsEvents) || [] })',
            returnByValue: true, awaitPromise: true,
          }, attached.sessionId, 5000);
          await writeFile(path.join(evidenceDir, 'failure-debug.json'), String(debugResult.result?.value ?? ''), 'utf8');
        }
      }
    } catch { /* ignore debug capture */ }
    console.error('S25_BROWSER_INTEGRATION_FAILED', error instanceof Error ? error.stack ?? error.message : String(error));
  } finally {
    try { workerClosed = true; worker?.close(); } catch { /* ignore */ }
    try { await vite?.close(); } catch (error) { cleanupFailures.push(`vite close failed: ${String(error)}`); }
    try { await bundle?.close(); } catch (error) { cleanupFailures.push(`hub close failed: ${String(error)}`); }
    cleanupResult = await finalizeBrowserCleanup({
      adminUrl, evidenceDir, protocol, chrome, tempRoot, scenarioDatabases, cleanupFailures,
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
  console.error('S25_BROWSER_INTEGRATION_FATAL', error instanceof Error ? error.stack ?? error.message : String(error));
  process.exit(1);
});
