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
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import WebSocket from 'ws';
import { createServer as createViteServer, type ProxyOptions, type ViteDevServer } from 'vite';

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
  method: string; path: string; search: string; status: number | null; at: number; error?: boolean;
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
  public static async connect(endpoint: string, timeoutMs = 10_000) {
    const socket = new WebSocket(endpoint);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup();
        try { socket.terminate(); } catch { /* ignore */ }
        reject(new Error(`CDP connect timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      const onOpen = () => { cleanup(); resolve(); };
      const onError = (error: Error) => { cleanup(); reject(error); };
      const cleanup = () => {
        clearTimeout(timer);
        socket.off('open', onOpen);
        socket.off('error', onError);
      };
      socket.once('open', onOpen);
      socket.once('error', onError);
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

function makeAdminClient(adminUrl: string) {
  return new pg.Client({ connectionString: adminUrl, connectionTimeoutMillis: 5000 });
}

async function createScenarioDatabase(adminUrl: string, label: string) {
  const parsed = new URL(adminUrl);
  check(['postgres:', 'postgresql:'].includes(parsed.protocol) && ['127.0.0.1', '[::1]'].includes(parsed.hostname),
    '仅允许隔离回环 PostgreSQL 集群');
  const safeLabel = label.replace(/[^a-z0-9]/gi, '_');
  const name = `s23_${safeLabel}_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  const client = makeAdminClient(adminUrl);
  await client.connect();
  try { await client.query(`CREATE DATABASE ${name}`); } finally { await client.end(); }
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  return { url: url.toString(), name };
}

async function dropScenarioDatabase(adminUrl: string, name: string) {
  const client = makeAdminClient(adminUrl);
  try {
    await client.connect();
    await client.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  } finally {
    await client.end().catch(() => undefined);
  }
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

function buildInjection(options: {
  stored?: string | null;
  marker: string;
  apiBase?: string | null;
  holdStorage?: boolean;
}): string {
  const { stored = null, marker, apiBase = null, holdStorage = false } = options;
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
    ${stored ? `localStorage.setItem('nbot.auth.session', ${JSON.stringify(stored)});` : ''}
    window.__s23 = {
      marker: ${JSON.stringify(marker)}, loadedAt: performance.timeOrigin,
      requests: [], wsFrames: [], wsCloses: [], wsConnections: [], heldRequests: [],
      injectedFrames: [], restoreResponses: [], phaseMarks: {}, sockets: [], holds: [], holdSeq: 0,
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
      const entry = { method, path: parsed.pathname, search: parsed.search, authTag,
        status: null, at: now(), service: serviceOf(raw) };
      window.__s23.requests.push(entry);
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
    window.__s23TokenClaims = () => {
      try {
        const raw = localStorage.getItem('nbot.auth.session');
        if (!raw) return null;
        const token = JSON.parse(raw).accessToken;
        const part = token.split('.')[1];
        const normalized = part.replace(/-/g, '+').replace(/_/g, '/');
        const payload = JSON.parse(atob(normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=')));
        return { sid: payload.sid ?? null, ep: payload.ep ?? null };
      } catch { return null; }
    };
  })();`;
}

async function main() {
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
    const version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json() as { webSocketDebuggerUrl: string };
    protocol = await BrowserProtocol.connect(version.webSocketDebuggerUrl);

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
            const frame = JSON.parse(raw.toString()) as { reqId?: string; method?: string };
            if (frame.reqId && frame.method && socket.readyState === WebSocket.OPEN) {
              socket.send(JSON.stringify({ type: 'rpc.response', reqId: frame.reqId, ok: true, data: {} }));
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
              dispatchProtocol: 1, receiptStoreId: workerReceiptStoreId,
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

        // 真实浏览器页面：初始会话直接注入 localStorage，后续恢复后必须通过真实登录表单在同一页面重新登录。
        const stored = JSON.stringify({
          user: ownerAuth.user, accessToken: ownerAuth.accessToken, refreshToken: ownerAuth.refreshToken,
        });
        const marker = randomUUID();
        const injection = `(() => {
          localStorage.setItem('nbot.auth.session', ${JSON.stringify(stored)});
          window.__s23 = {
            marker: ${JSON.stringify(marker)}, loadedAt: performance.timeOrigin,
            requests: [], wsFrames: [], wsCloses: [], wsConnections: [], heldRequests: [],
            injectedFrames: [], restoreResponses: [], phaseMarks: {}, sockets: [], holds: [], holdSeq: 0,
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
            const entry = { method, path: parsed.pathname, search: parsed.search, authTag,
              status: null, at: now(), service: serviceOf(raw) };
            window.__s23.requests.push(entry);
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
          window.__s23TokenClaims = () => {
            try {
              const raw = localStorage.getItem('nbot.auth.session');
              if (!raw) return null;
              const token = JSON.parse(raw).accessToken;
              const part = token.split('.')[1];
              const normalized = part.replace(/-/g, '+').replace(/_/g, '/');
              const payload = JSON.parse(atob(normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=')));
              return { sid: payload.sid ?? null, ep: payload.ep ?? null };
            } catch { return null; }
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
        await clickInboxRow(rowPattern('待审批', session1Title));
        await waitText(approval1.commandText, '审批原卡');
        await until(() => evaluate<boolean>(`window.__s23ClickText('button', '批准执行|本次同意')`), Boolean, '点击批准');
        await until(() => approvalStatus(approval1Id), (value) => value === 'approved', '审批真实落库');
        await until(() => evaluate<boolean>(`Boolean(document.querySelector('article[aria-label="历史审批（只读）"]'))`),
          Boolean, '只读历史审批卡');
        await clickBell();
        await waitInboxOpen();
        await clickInboxRow(rowPattern('待回答', session1Title));
        await waitText(question1.title, '提问原卡');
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
        await until(() => evaluate<boolean>(`window.__s23ClickText('button', '批准执行|本次同意')`), Boolean, '普通入口批准');
        await until(() => approvalStatus(targetApprovalId), (value) => value === 'approved', '普通入口审批落库');
        await screenshot('ordinary-approval-decided');

        // 6) 精确原卡入口（收件箱直达 sourceId）打开恢复/回滚后的提问并真实回答。
        await clickBell();
        await waitInboxOpen();
        await clickInboxRow(rowPattern('待回答', targetSessionTitle));
        await waitText(targetQuestionTitle, '精确入口提问原卡');
        await chooseContinueOption();
        await until(() => evaluate<boolean>(`window.__s23ClickText('button', '提交回答')`), Boolean, '精确入口提交回答');
        await until(() => questionStatus(targetQuestionId), (value) => value === 'answered', '精确入口提问落库');
        await screenshot('exact-question-answered');
        await evaluate(`window.__s23Phase('after-exact-answer')`);

        // 7) 普通同代 WS 重连：旧结清结果不复活，且重连期间零旧写/自动访问。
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
          '迟到旧帧未实际注入浏览器');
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
        const isVisitWrite = (request: BrowserRequest) =>
          (request.method === 'POST' && request.path.startsWith('/api/v1/code/attention/visits')) ||
          (request.method === 'PATCH' && request.path.endsWith('/visits/read'));
        const readonlyPhase = phaseRequests('readonly-history-open');
        const restorePhase = phaseRequests('before-restore');
        const reconnectPhase = phaseRequests('same-generation-reconnect');
        const staleFramePhase = phaseRequests('stale-frames');
        const allRequests = stateFinal.requests;
        check(!readonlyPhase.some(isOldReadPatch), '只读原卡阶段出现旧 PATCH /events');
        check(!readonlyPhase.some(isVisitWrite), '只读原卡阶段出现自动访问/批次写');
        check(!restorePhase.some(isOldReadPatch), '恢复重连期间出现旧 PATCH /events');
        check(!restorePhase.some(isVisitWrite), '恢复重连期间出现自动访问/批次写');
        check(!reconnectPhase.some(isOldReadPatch), '同代重连期间出现旧 PATCH /events');
        check(!reconnectPhase.some(isVisitWrite), '同代重连期间出现自动访问/批次写');
        check(!staleFramePhase.some(isOldReadPatch), '迟到旧帧观察窗出现旧 PATCH /events');
        check(!staleFramePhase.some(isVisitWrite), '迟到旧帧观察窗出现自动访问/批次写');
        check(!allRequests.some(isVisitWrite), '整段流程出现自动访问或批次写');
        check((finalSnapshot.visits as { visits?: number; batches?: number } | undefined)?.visits === 0 &&
          (finalSnapshot.visits as { batches?: number } | undefined)?.batches === 0, '数据库存在访问或批次写记录');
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
            zeroAutoVisitOrBatchWrites: true,
            ordinaryAndExactEntriesOpened: true,
            sameGenerationReconnectFrame: reconnectConnected,
            staleFramesDidNotResurrect: true,
          },
        };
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
          const frame = JSON.parse(raw.toString()) as { reqId?: string; method?: string };
          if (frame.reqId && frame.method && socket.readyState === WebSocket.OPEN) {
            socket.send(JSON.stringify({ type: 'rpc.response', reqId: frame.reqId, ok: true, data: {} }));
          }
        });
        socket.send(JSON.stringify({
          type: 'worker.hello',
          payload: {
            installId: workerInstallId, nodeKey: 's23-worker', agents: { codex: { ready: true } },
            dispatchProtocol: 1, receiptStoreId: workerReceiptStoreId,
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
      await protocol!.send('Page.navigate', { url }, browser);
      const evaluate = async <T>(expression: string): Promise<T> => {
        const result = await protocol!.send<{ result: { value?: T }; exceptionDetails?: unknown }>('Runtime.evaluate',
          { expression, returnByValue: true, awaitPromise: true }, browser);
        check(!result.exceptionDetails, `浏览器脚本执行失败: ${expression.slice(0, 120)}`);
        return result.result.value as T;
      };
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
      return { clickBell, clickInboxRow, waitInboxOpen, waitText, waitMain, waitLoginForm, clickSession, chooseContinueOption };
    };

    const runPreflightScenario = async () => {
      const projectPath = path.join(tempRoot, 'preflight-project');
      await mkdir(projectPath, { recursive: true });
      const webdav = await startMemoryWebDav();
      let kit: Awaited<ReturnType<typeof startHubKit>> | undefined;
      let vite: ViteDevServer | undefined;
      let browserContextId: string | undefined;
      let page: OpenedPage | undefined;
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
        const testOwnerAccessToken = kit.ownerToken;
        const stored = JSON.stringify({
          user: kit.ownerAuth.user, accessToken: testOwnerAccessToken, refreshToken: kit.ownerAuth.refreshToken,
        });
        const marker = randomUUID();
        const context = await protocol!.send<{ browserContextId: string }>('Target.createBrowserContext');
        browserContextId = context.browserContextId;
        page = await openPage(browserContextId, buildInjection({ stored, marker }), `${webUrl}/chat`);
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
        await ui.clickInboxRow(rowPattern('待审批', 'S23预检拒绝会话'));
        await ui.waitText(commandText, '预检审批原卡');
        await until(() => page!.evaluate<boolean>(`window.__s23ClickText('button', '批准执行|本次同意')`), Boolean, '预检点击批准');
        await until(() => approvalStatus(approvalId), (value) => value === 'approved', '预检审批真实落库');
        await ui.clickBell();
        await ui.waitInboxOpen();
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
        check((finalSnapshot.visits as { visits?: number; batches?: number } | undefined)?.visits === 0 &&
          (finalSnapshot.visits as { batches?: number } | undefined)?.batches === 0, '预检拒绝后出现访问/批次写');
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
          },
        };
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
        const testOwnerAccessToken = kit.ownerToken;
        const stored = JSON.stringify({
          user: kit.ownerAuth.user, accessToken: testOwnerAccessToken, refreshToken: kit.ownerAuth.refreshToken,
        });
        const marker = randomUUID();
        const context = await protocol!.send<{ browserContextId: string }>('Target.createBrowserContext');
        browserContextId = context.browserContextId;
        page = await openPage(browserContextId, buildInjection({ stored, marker }), `${webUrl}/chat`);
        const ui = makeUi(page);
        await ui.waitMain();
        await until(async () => (await page!.browserState()).wsFrames.some((frame) => frame.type === 'ws.connected' &&
          frame.dataEpoch === kit!.initialClaims.ep), Boolean, '无权初始 WS 握手');

        await ui.clickBell();
        await ui.waitInboxOpen();
        await ui.clickInboxRow(rowPattern('待审批', 'S23无权会话'));
        await ui.waitText(commandText, '无权审批原卡');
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
          `(async () => { const raw = localStorage.getItem('nbot.auth.session');` +
          ` const token = raw ? JSON.parse(raw).accessToken : null;` +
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
        check((finalSnapshot.visits as { visits?: number; batches?: number } | undefined)?.visits === 0 &&
          (finalSnapshot.visits as { batches?: number } | undefined)?.batches === 0, '无权流程出现访问/批次写');
        const finalState = await page.browserState();
        const noReload = await page.evaluate<{ marker: string; loadedAt: number }>(
          '({ marker: window.__s23.marker, loadedAt: window.__s23.loadedAt })');
        check(noReload.marker === marker, '无权流程页面发生刷新');
        const familyLoginToken = await page.evaluate<string | null>(
          `(() => { const raw = localStorage.getItem('nbot.auth.session'); return raw ? JSON.parse(raw).accessToken : null; })()`);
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
            zeroWritesAndVisits: true,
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
        const testOwnerAccessTokenA = kitA.ownerToken;
        const storedA = JSON.stringify({
          user: kitA.ownerAuth.user, accessToken: testOwnerAccessTokenA, refreshToken: kitA.ownerAuth.refreshToken,
        });
        const marker = randomUUID();
        tab1 = await openPage(browserContextId, buildInjection({ stored: storedA, marker, apiBase: baseA }), `${webUrl}/chat`);
        const ui1 = makeUi(tab1);
        await ui1.waitMain();
        await until(async () => (await tab1!.browserState()).wsFrames.some((frame) =>
          frame.type === 'ws.connected' && frame.service === 'A' && frame.dataEpoch === kitA!.initialClaims.ep),
        Boolean, 'A服务初始 WS 握手');

        // 在服务 A 真实结清审批，留下同 UUID 旧结清记忆。
        await ui1.clickBell();
        await ui1.waitInboxOpen();
        await ui1.clickInboxRow(rowPattern('待审批', 'S23 A服务会话'));
        await ui1.waitText(aCommand, 'A服务审批原卡');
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
        await until(() => tab1!.evaluate<boolean>(`window.__s23TokenClaims() === null`), Boolean, 'tab1 旧会话已清除');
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
          `(() => { const raw = localStorage.getItem('nbot.auth.session'); return raw ? JSON.parse(raw).accessToken : null; })()`);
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
        await ui1.clickInboxRow(rowPattern('待审批', 'S23 B服务会话'));
        await ui1.waitText(bCommand, 'B普通入口审批命令');
        await until(() => tab1!.evaluate<boolean>(`window.__s23ClickText('button', '批准执行|本次同意')`), Boolean, 'B普通入口批准');
        await until(async () => (await kitB!.bundle.dbContext.query<{ status: string }>(
          'SELECT status::text AS status FROM code_approvals WHERE id = $1::uuid', [bApprovalId]))[0]?.status === 'approved',
        Boolean, 'B审批真实落库');
        await ui1.clickBell();
        await ui1.waitInboxOpen();
        await ui1.clickInboxRow(`^待回答`);
        await ui1.waitText(bQuestionTitle, 'B精确入口提问');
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
        check((snapB.visits as { visits?: number; batches?: number } | undefined)?.visits === 0 &&
          (snapB.visits as { batches?: number } | undefined)?.batches === 0 &&
          (snapA.visits as { visits?: number } | undefined)?.visits === 0, '双服务流程出现访问/批次写');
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
            zeroAutoVisits: true,
          },
        };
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
        const testOwnerAccessTokenA = kitA.ownerToken;
        const storedA = JSON.stringify({
          user: kitA.ownerAuth.user, accessToken: testOwnerAccessTokenA, refreshToken: kitA.ownerAuth.refreshToken,
        });
        tab1 = await openPage(browserContextId,
          buildInjection({ stored: storedA, marker: randomUUID(), apiBase: baseA, holdStorage: true }), `${webUrl}/chat`);
        const ui1 = makeUi(tab1);
        await ui1.waitMain();
        await until(async () => (await tab1!.browserState()).wsFrames.some((frame) =>
          frame.type === 'ws.connected' && frame.service === 'A' && frame.dataEpoch === kitA!.initialClaims.ep),
        Boolean, '时序场景A服务确认握手', 30_000);
        const heldListenerCount = await tab1.evaluate<number>('window.__s23HeldStorage ? window.__s23HeldStorage.length : 0');
        check(heldListenerCount >= 1, '时序场景未挂住storage监听');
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
        const bSessionRaw = await tab2.evaluate<string | null>(`localStorage.getItem('nbot.auth.session')`);
        check(Boolean(bSessionRaw), '时序B登录未落盘会话');
        const bSession = JSON.parse(bSessionRaw!) as Record<string, unknown>;
        check(bSession.apiBase === baseB, '时序B会话缺少B地址归属');
        const bSessionAccessToken = String(bSession['accessToken'] ?? '');
        check(Boolean(bSessionAccessToken), '时序B会话缺少访问凭据');
        const tokenTagB = tokenTag(bSessionAccessToken);
        check(tokenTagA !== tokenTagB, '时序A/B令牌指纹不应相同');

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
        const storedAfterFail = await tab1.evaluate<string | null>(`localStorage.getItem('nbot.auth.session')`);
        check(storedAfterFail === bSessionRaw, '时序tab1 fail closed 删除了B已落盘会话');
        await tab1.screenshot('timing-delayed-storage-fail-closed.png');

        // 放行迟到 storage 通知：旧标签切服清理只处理旧归属，必须保留 B 的持久登录。
        await tab1.evaluate(`window.__s23ReleaseHeldStorage({ key: 'nbot.apiBaseUrl', storageArea: window.localStorage })`);
        await delay(220);
        const storedAfterRelease = await tab1.evaluate<string | null>(`localStorage.getItem('nbot.auth.session')`);
        check(storedAfterRelease === bSessionRaw, '时序旧标签处理切服通知后删除了B会话');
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
        await tab3.screenshot('timing-B-persisted-new-tab.png');
        return {
          label: 'timing',
          databases: { a: kitA.database.name, b: kitB.database.name },
          delayedStorage: {
            heldListenerCount,
            aRequestsBefore,
            aRequestsAfterFail,
            bSessionTokenTag: tokenTagB,
            aTokenTag: tokenTagA,
            storedAfterFailPreserved: storedAfterFail === bSessionRaw,
            storedAfterReleasePreserved: storedAfterRelease === bSessionRaw,
            tab1Requests: tab1AfterFail.requests,
            tab1FinalText: tab1Text,
            newTabLoadedPersistedB: true,
            newTabRequests: tab3State.requests,
            newTabWsFrames: tab3State.wsFrames,
          },
          assertions: {
            delayedNotificationFailClosed: true,
            oldCredentialNotSentToNewService: true,
            newServicePersistedLoginPreserved: true,
            newTabRestoresNewServiceLogin: true,
          },
        };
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

    const success = await runScenario('restore-success', false);
    const rollback = await runScenario('restore-rollback', true);
    const preflight = await runPreflightScenario();
    const unauthorized = await runUnauthorizedScenario();
    const dualService = await runDualServiceScenario();
    const timing = await runTimingScenario();
    const evidence = {
      generatedAt: new Date().toISOString(),
      chain: '真实 Fastify Hub + 隔离 PostgreSQL 16.13 + 真实 HTTP/WS + Chrome；Worker 为协议替身；恢复经产品 HTTP 路由',
      success,
      rollback,
      preflight,
      unauthorized,
      dualService,
      timing,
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
    };
  } catch (error) {
    runError = error;
    console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  } finally {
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
    let tempRootRemoved = !tempRoot;
    const tempRootAccessErrors: string[] = [];
    let tempRootLastError: string | null = null;
    if (tempRoot) {
      for (let attempt = 0; attempt < 12 && !tempRootRemoved; attempt += 1) {
        try {
          await rm(tempRoot, { recursive: true, force: true });
        } catch (error) {
          tempRootLastError = `rm: ${String(error)}`;
        }
        try {
          await access(tempRoot);
          tempRootLastError = 'path still exists after rm';
          await delay(250);
        } catch (error) {
          const code = (error as NodeJS.ErrnoException)?.code;
          if (code === 'ENOENT') {
            tempRootRemoved = true;
            tempRootLastError = null;
          } else {
            const message = `access ${code ?? 'unknown'}: ${String(error)}`;
            tempRootAccessErrors.push(message);
            tempRootLastError = message;
            await delay(250);
          }
        }
      }
    }
    if (!tempRootRemoved) {
      cleanupFailures.push(
        `tempRoot not removed: ${tempRoot ? path.basename(tempRoot) : 'uninitialized'}${tempRootLastError ? ` (${tempRootLastError})` : ''}`,
      );
    }
    const databasesRemaining: string[] = [];
    for (const name of scenarioDatabases) {
      try {
        const client = makeAdminClient(adminUrl);
        await client.connect();
        try {
          const existing = await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [name]);
          if ((existing.rowCount ?? 0) > 0) {
            await client.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
            const again = await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [name]);
            if ((again.rowCount ?? 0) > 0) databasesRemaining.push(name);
          }
        } finally {
          await client.end().catch(() => undefined);
        }
      } catch (error) {
        cleanupFailures.push(`database cleanup check failed for ${name}: ${String(error)}`);
        databasesRemaining.push(name);
      }
    }
    if (databasesRemaining.length) cleanupFailures.push(`databases remaining: ${databasesRemaining.join(',')}`);
    cleanupResult = {
      ok: cleanupFailures.length === 0,
      chrome: chromeStop,
      tempRoot: {
        name: tempRoot ? path.basename(tempRoot) : null,
        removed: tempRootRemoved,
        accessErrors: tempRootAccessErrors,
        lastError: tempRootLastError,
      },
      databases: scenarioDatabases.map((name) => ({ name, removed: !databasesRemaining.includes(name) })),
      failures: cleanupFailures,
      recordedAt: new Date().toISOString(),
    };
    try {
      await writeFile(path.join(evidenceDir, 'cleanup.json'), JSON.stringify(cleanupResult, null, 2), 'utf8');
    } catch (error) {
      cleanupFailures.push(`cleanup.json write failed: ${String(error)}`);
      cleanupResult = { ...cleanupResult, ok: false, failures: cleanupFailures };
    }
  }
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

main().catch((error) => {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  process.exitCode = 1;
});
