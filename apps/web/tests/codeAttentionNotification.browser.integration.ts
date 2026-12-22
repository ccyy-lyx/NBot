/**
 * S24 真实浏览器通知联测（M2-BIZ-38/39/40/41/42、M2-ENG-11/14/45/46 第 28 轮）。
 * 使用真实 Fastify Hub、隔离 PostgreSQL 16.13、真实 HTTP/WS、真实 Chrome 与浏览器通知替身：
 * - 权限前判断（禁用时 8 条突发事件 0 附加计数请求）、启用时 8 条突发事件合并为 1 个在途计数请求；
 * - 三端共用固定白名单摘要与不透明引用，有效点击后精确原卡在 DOM 实际渲染才提示成功；
 * - 真实冷启重载：同一登录 IndexedDB 恢复期间保留 nt_ 映射，点击已持久引用仍打开精确原卡；
 * - 同会话另有可见活动卡时，被点中的失效旧卡精确查询为空必须退回 /code/attention 并提示「通知已失效」；
 * - 无映射旧引用点击零读取零写；Vite/Hub 关闭显式记录成功/timeout/failed，超时或失败令命令非零退出
 *   （受控卡住负例经 NBOT_S24_STUCK_CLEANUP=vite|hub|both 注入，其余资源仍各自清理）。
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

const CHROME_PATH = 'C:/Users/Administrator/AppData/Local/Google/Chrome/Application/chrome.exe';
const PG_CONNECT_TIMEOUT_MS = 5_000;
const RESOURCE_CLOSE_TIMEOUT_MS = 5_000;

type Frame = { id?: number; sessionId?: string; method?: string; params?: Record<string, unknown>; result?: unknown; error?: { message: string } };
type AuthData = { user: { id: string; username?: string; displayName?: string; role: string }; accessToken: string; refreshToken: string };
type AppBundle = {
  app: { listen: (options: { host: string; port: number }) => Promise<string> };
  workerHub: { isQueueDispatchReady: () => boolean };
  dbContext: { query: <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]> };
  close: () => Promise<void>;
};
type NotificationSnapshot = {
  title: string;
  body: string;
  tag: string;
  data: { kind: string; targetRef: string } | null;
};
type TargetRecord = {
  ref: string;
  kind: string;
  sessionId: string;
  itemId: string;
  revision: string | null;
  binding: { userId: string; role: string; loginInstanceId: string; dataEpoch: string; permissionGeneration: string };
};
type CloseStatus = 'closed' | 'timeout' | 'failed';
type TimedCloseResult = { status: CloseStatus; ok: boolean; error: string | null; durationMs: number };

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function until<T>(
  read: () => Promise<T> | T,
  accept: (value: T) => boolean,
  label: string,
  timeout = 25_000,
): Promise<T> {
  const started = Date.now();
  do {
    const value = await read();
    if (accept(value)) return value;
    await delay(80);
  } while (Date.now() - started < timeout);
  throw new Error(`等待 ${label} 超时`);
}

/** 独立限时执行单个关闭动作：显式记录 closed / timeout / failed，超时或失败绝不阻塞后续资源清理。 */
async function runBoundedClose(
  label: string,
  work: () => unknown,
  timeoutMs = RESOURCE_CLOSE_TIMEOUT_MS,
): Promise<TimedCloseResult> {
  const started = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const settled = Promise.resolve().then(work).then(
      () => ({ kind: 'closed' as const }),
      (error: unknown) => ({ kind: 'failed' as const, error }),
    );
    const result = await Promise.race([
      settled,
      new Promise<{ kind: 'timeout' }>((resolve) => {
        timer = setTimeout(() => resolve({ kind: 'timeout' }), timeoutMs);
      }),
    ]);
    if (result.kind === 'timeout') {
      return { status: 'timeout', ok: false, error: `${label} close timed out after ${timeoutMs}ms`, durationMs: Date.now() - started };
    }
    if (result.kind === 'failed') {
      return {
        status: 'failed', ok: false,
        error: `${label} close failed: ${result.error instanceof Error ? result.error.message : String(result.error)}`,
        durationMs: Date.now() - started,
      };
    }
    return { status: 'closed', ok: true, error: null, durationMs: Date.now() - started };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

class BrowserProtocol {
  private next = 0;
  private pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  public readonly exceptions: Array<{ at: number; text: string }> = [];
  private constructor(private readonly socket: WebSocket) {
    socket.on('message', (data) => {
      let frame: Frame;
      try { frame = JSON.parse(data.toString()) as Frame; } catch { return; }
      if (frame.id) {
        const call = this.pending.get(frame.id);
        if (!call) return;
        this.pending.delete(frame.id);
        if (frame.error) call.reject(new Error(frame.error.message));
        else call.resolve(frame.result);
        return;
      }
      if (frame.method === 'Runtime.exceptionThrown') {
        const details = frame.params?.exceptionDetails as { text?: unknown; exception?: { description?: unknown } } | undefined;
        const text = String(details?.exception?.description ?? details?.text ?? 'unknown');
        this.exceptions.push({ at: Date.now(), text });
      }
    });
    socket.on('close', () => this.rejectAll('CDP connection closed'));
    socket.on('error', (error: Error) => this.rejectAll(`CDP connection error: ${error.message}`));
  }

  public static async connect(endpoint: string): Promise<BrowserProtocol> {
    const socket = new WebSocket(endpoint);
    await once(socket, 'open');
    return new BrowserProtocol(socket);
  }

  private rejectAll(message: string) {
    for (const call of this.pending.values()) call.reject(new Error(message));
    this.pending.clear();
  }

  public send<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
  ): Promise<T> {
    const id = ++this.next;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: (value) => resolve(value as T), reject });
      try {
        this.socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      } catch (error) {
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  public close() {
    try { this.socket.close(); } catch { /* already closed */ }
  }
}

function buildInjection(storedAuth: string): string {
  return `(() => {
    window.__s24Auth = ${storedAuth};
    window.__s24LoadNonce = Math.random().toString(36).slice(2) + Date.now().toString(36);
    const authDbName = 'nbot.auth.store';
    const openAuthDb = () => new Promise((resolve, reject) => {
      if (typeof indexedDB === 'undefined' || !indexedDB) { reject(new Error('indexedDB unavailable')); return; }
      let req;
      try { req = indexedDB.open(authDbName, 1); } catch (error) { reject(error); return; }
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
    window.__s24SeedAuth = async (auth) => {
      const db = await openAuthDb();
      const iso = new Date().toISOString();
      const instance = (typeof crypto !== 'undefined' && crypto.randomUUID)
        ? crypto.randomUUID()
        : 'seed-' + Math.random().toString(16).slice(2);
      const claims = decodeToken(auth.accessToken) || { sid: null, ep: null };
      const apiBase = '';
      const record = {
        id: JSON.stringify([apiBase, instance]), apiBase, loginInstanceId: instance, credentialRevision: 1,
        accessToken: auth.accessToken, refreshToken: auth.refreshToken, user: auth.user,
        sid: claims.sid, dataEpoch: claims.ep, createdAt: iso, updatedAt: iso,
      };
      await new Promise((resolve, reject) => {
        const tx = db.transaction(['meta', 'sessions'], 'readwrite');
        const meta = tx.objectStore('meta');
        meta.put({ key: 'selection', apiBase, serviceGeneration: 0, updatedAt: iso });
        tx.objectStore('sessions').put(record);
        meta.put({ key: 'current:' + apiBase, apiBase, loginInstanceId: instance, updatedAt: iso });
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error || new Error('seed abort'));
        tx.onerror = () => reject(tx.error || new Error('seed error'));
      });
      db.close();
      return { apiBase, loginInstanceId: instance };
    };
    window.__notifPermission = 'denied';
    window.__notifications = [];
    window.__countsRequests = 0;
    window.__notificationCountsRequests = 0;
    window.__countsGate = false;
    window.__countsWaiters = [];
    window.__writes = [];
    window.__requests = [];
    window.__visitCalls = [];
    window.__requestedFrames = 0;
    window.__wsConnected = false;
    // S22 第 31 轮 M2-BIZ-44/46 受控屏障：记录响应水位四字段，挂起 lineage / 第二次精确原卡查询并按模式改写响应。
    window.__s24WatermarkEvidence = [];
    window.__s24LastCapability = null;
    window.__s24HoldLineage = false;
    window.__s24HeldLineage = [];
    window.__s24ExactApprovalQueries = 0;
    window.__s24HoldExactApprovalFrom = 0;
    window.__s24HeldExactApproval = [];
    window.__s24ExactApprovalMode = 'passthrough';
    class FakeNotification {
      static get permission() { return window.__notifPermission; }
      static requestPermission() { return Promise.resolve(window.__notifPermission); }
      constructor(title, options) {
        this.title = title;
        this.body = options && options.body ? options.body : '';
        this.tag = options && options.tag ? options.tag : '';
        this.data = options && options.data ? options.data : null;
        this.onclick = null;
        this.closed = false;
        window.__notifications.push(this);
      }
      close() { this.closed = true; }
    }
    window.Notification = FakeNotification;
    const OriginalWebSocket = window.WebSocket;
    window.WebSocket = class extends OriginalWebSocket {
      constructor(url, protocols) {
        super(url, protocols);
        this.addEventListener('message', (event) => {
          try {
            const frame = JSON.parse(String(event.data));
            if (frame && (frame.type === 'code.approval.requested' || frame.type === 'code.question.requested')) {
              window.__requestedFrames += 1;
            }
            if (frame && frame.type === 'ws.connected') window.__wsConnected = true;
          } catch {}
        });
      }
    };
    const originalFetch = window.fetch.bind(window);
    window.fetch = async (...args) => {
      const url = String(args[0]);
      const method = String((args[1] && args[1].method) || 'GET').toUpperCase();
      window.__requests.push(method + ' ' + url);
      let parsedQueryUrl = null;
      try { parsedQueryUrl = new URL(url, location.href); } catch {}
      if (method === 'GET' && parsedQueryUrl && parsedQueryUrl.pathname.endsWith('/lineage') && window.__s24HoldLineage) {
        await new Promise((resolve) => { window.__s24HeldLineage.push({ url, release: resolve }); });
      }
      let heldExactApproval = null;
      if (method === 'GET' && parsedQueryUrl && parsedQueryUrl.pathname === '/api/v1/code/approvals' &&
          parsedQueryUrl.searchParams.get('sourceId')) {
        window.__s24ExactApprovalQueries += 1;
        if (window.__s24HoldExactApprovalFrom > 0 && window.__s24ExactApprovalQueries >= window.__s24HoldExactApprovalFrom) {
          heldExactApproval = { url, queryNo: window.__s24ExactApprovalQueries };
          window.__s24HeldExactApproval.push(heldExactApproval);
          await new Promise((resolve) => { heldExactApproval.release = resolve; });
        }
      }
      if (url.indexOf('/api/v1/code/attention/counts') !== -1) {
        window.__countsRequests += 1;
        const stack = String(new Error().stack || '');
        const fromNotification = stack.indexOf('notifyCodeAttention') !== -1 || stack.indexOf('/src/App.tsx') !== -1;
        if (fromNotification) {
          window.__notificationCountsRequests += 1;
          if (window.__countsGate) await new Promise((resolve) => { window.__countsWaiters.push(resolve); });
        }
      }
      if (method === 'PATCH' || method === 'POST') {
        if (url.indexOf('/api/v1/code/attention/') !== -1 || url.indexOf('/visits') !== -1) {
          window.__writes.push(method + ' ' + url);
        }
      }
      let visitRecord = null;
      try {
        const parsedUrl = new URL(url, location.href);
        if (parsedUrl.pathname.indexOf('/api/v1/code/attention/visits') === 0) {
          let parsedBody = null;
          const rawBody = args[1] && typeof args[1].body === 'string' ? args[1].body : null;
          if (rawBody) { try { parsedBody = JSON.parse(rawBody); } catch { parsedBody = null; } }
          visitRecord = { method, path: parsedUrl.pathname, body: parsedBody, status: null, error: false };
          window.__visitCalls.push(visitRecord);
        }
      } catch {}
      try {
        const response = await originalFetch(...args);
        if (visitRecord) visitRecord.status = response.status;
        let finalResponse = response;
        if (method === 'GET' && parsedQueryUrl &&
            (parsedQueryUrl.pathname === '/api/v1/code/attention/counts' || parsedQueryUrl.pathname === '/api/v1/code/attention')) {
          try {
            response.clone().json().then((body) => {
              const data = body && body.data ? body.data : null;
              if (data && typeof data.watermark === 'string') {
                window.__s24WatermarkEvidence.push({
                  url, watermark: data.watermark, watermarkSignature: data.watermarkSignature,
                  watermarkSnapshotAt: data.watermarkSnapshotAt, watermarkValidUntil: data.watermarkValidUntil,
                  permissionGeneration: data.permissionGeneration, dataEpoch: data.dataEpoch,
                });
              }
            }).catch(() => undefined);
          } catch { /* 观测失败不影响真实响应 */ }
        }
        if (method === 'GET' && parsedQueryUrl && parsedQueryUrl.pathname === '/api/v1/code/attention/visits/capability' && response.ok) {
          try {
            response.clone().json().then((body) => {
              const data = body && body.data ? body.data : null;
              if (data && typeof data.intakeExpiresAt === 'string') {
                window.__s24LastCapability = { intakeExpiresAt: data.intakeExpiresAt };
              }
            }).catch(() => undefined);
          } catch { /* 观测失败不影响真实响应 */ }
        }
        if (heldExactApproval && (window.__s24ExactApprovalMode === 'empty' || window.__s24ExactApprovalMode === 'history')) {
          try {
            const body = await response.clone().json();
            const items = Array.isArray(body && body.data && body.data.items) ? body.data.items : [];
            const nextItems = window.__s24ExactApprovalMode === 'empty'
              ? [] : items.map((item) => ({ ...item, cardClass: 'history' }));
            const headers = new Headers(response.headers);
            headers.delete('content-length');
            finalResponse = new Response(JSON.stringify({ ...body, data: { ...(body.data || {}), items: nextItems } }),
              { status: response.status, statusText: response.statusText, headers });
          } catch { finalResponse = response; }
        }
        return finalResponse;
      } catch (error) {
        if (visitRecord) visitRecord.error = true;
        throw error;
      }
    };
  })();`;
}

async function createScenarioDatabase(adminUrl: string, label: string): Promise<{ url: string; name: string }> {
  const parsed = new URL(adminUrl);
  check(['postgres:', 'postgresql:'].includes(parsed.protocol) && ['127.0.0.1', '[::1]'].includes(parsed.hostname),
    '场景数据库只允许连接本机隔离 PostgreSQL');
  const name = `s24_${label}_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  const client = new pg.Client({ connectionString: adminUrl, connectionTimeoutMillis: PG_CONNECT_TIMEOUT_MS });
  try {
    await client.connect();
    await client.query(`CREATE DATABASE ${name}`);
  } finally {
    await client.end().catch(() => undefined);
  }
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  return { url: url.toString(), name };
}

async function dropScenarioDatabase(adminUrl: string, name: string): Promise<void> {
  const client = new pg.Client({ connectionString: adminUrl, connectionTimeoutMillis: PG_CONNECT_TIMEOUT_MS });
  try {
    await client.connect();
    await client.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  } finally {
    await client.end().catch(() => undefined);
  }
}

async function waitProcessExit(proc: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (proc.exitCode !== null || proc.signalCode !== null) return true;
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => { proc.off('exit', onExit); resolve(false); }, timeoutMs);
    const onExit = () => { clearTimeout(timer); resolve(true); };
    proc.once('exit', onExit);
  });
}

async function stopChrome(chrome: ChildProcess | undefined): Promise<boolean> {
  if (!chrome) return true;
  if (chrome.exitCode !== null || chrome.signalCode !== null) return true;
  const exitPromise = waitProcessExit(chrome, 3_000);
  chrome.kill();
  let stopped = await exitPromise;
  if (!stopped && chrome.exitCode === null) {
    try {
      const killer = spawn('taskkill', ['/PID', String(chrome.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      await once(killer, 'exit').catch(() => undefined);
    } catch { /* best effort */ }
    stopped = await waitProcessExit(chrome, 3_000);
  }
  return stopped;
}

async function removeTempRoot(tempRoot: string): Promise<{ removed: boolean; error: string | null }> {
  if (!tempRoot) return { removed: true, error: null };
  let lastError: string | null = null;
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      await rm(tempRoot, { recursive: true, force: true });
      await access(tempRoot);
      lastError = 'path still exists after rm';
      await delay(250);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return { removed: true, error: null };
      lastError = String(error);
      await delay(250);
    }
  }
  return { removed: false, error: lastError };
}

async function main() {
  const adminUrl = process.env.NBOT_S24_ADMIN_DATABASE_URL ?? process.env.NBOT_DISPATCH_TEST_POSTGRES_URL;
  check(adminUrl, '必须提供隔离 PostgreSQL 16.13 管理连接（NBOT_S24_ADMIN_DATABASE_URL 或 NBOT_DISPATCH_TEST_POSTGRES_URL）');
  const requestedEvidenceDir = process.env.NBOT_S24_EVIDENCE_DIR ??
    path.join(process.env.NBOT_EVIDENCE_ROOT ?? path.resolve('tmp'), 'M2-R2', 'S24', `browser-${Date.now()}`);
  await mkdir(requestedEvidenceDir, { recursive: true });
  const evidenceDir = await realpath(requestedEvidenceDir);
  // 受控清理负例：分别或同时把 vite / hub 的 close 替换为永不完成，验证超时被记录且其余资源仍清理、命令非零退出。
  const requestedStuck = (process.env.NBOT_S24_STUCK_CLEANUP ?? '').split(',').map((item) => item.trim()).filter(Boolean);
  const stuckClose = new Set(requestedStuck);
  if (stuckClose.has('both')) {
    stuckClose.add('vite');
    stuckClose.add('hub');
  }

  let tempRoot = '';
  let chrome: ChildProcess | undefined;
  let protocol: BrowserProtocol | undefined;
  let vite: ViteDevServer | undefined;
  let bundle: AppBundle | undefined;
  let worker: WebSocket | undefined;
  let databaseName = '';
  let chromeStopped = false;
  const cleanupErrors: string[] = [];
  const results: Record<string, unknown> = {};
  let failure: unknown = null;

  try {
    tempRoot = await mkdtemp(path.join(os.tmpdir(), 'nbot-s24-browser-'));
    const chromeDir = path.join(tempRoot, 'chrome');
    const homeDir = path.join(tempRoot, 'home');
    const projectPath = path.join(tempRoot, 'project');
    await Promise.all([mkdir(chromeDir, { recursive: true }), mkdir(homeDir, { recursive: true }), mkdir(projectPath, { recursive: true })]);
    process.env.NBOT_HOME = homeDir;

    const serverModule = pathToFileURL(path.resolve('apps/server/src/app.ts')).href;
    const { createApp } = await import(serverModule) as { createApp: (options: object) => Promise<AppBundle> };
    const database = await createScenarioDatabase(adminUrl, 'notification');
    databaseName = database.name;
    const jwtSecret = randomUUID();
    const workerToken = randomUUID();
    bundle = await createApp({
      databaseUrl: database.url,
      jwtSecret,
      workerToken,
      masterKey: 'nbot-s24-master-key-32bytes-safe!!',
      backupKey: 'nbot-s24-backup-enc-key-32bytes!!',
      logger: false,
      enableBackupScheduler: false,
      workerGraceMs: 60,
    });
    if (stuckClose.has('hub')) {
      (bundle as unknown as { close: () => Promise<void> }).close = () => new Promise<void>(() => undefined);
    }
    const bundlePool = ((bundle.dbContext as unknown as {
      db?: { $client?: { on?: (event: string, listener: (...args: unknown[]) => void) => unknown } };
    }).db)?.$client;
    if (bundlePool?.on) bundlePool.on('error', () => undefined);
    const hubUrl = await bundle.app.listen({ host: '127.0.0.1', port: 0 });
    const call = async <T = unknown>(method: string, url: string, body?: object, token?: string): Promise<T> => {
      const response = await fetch(`${hubUrl}${url}`, {
        method,
        headers: {
          ...(body ? { 'content-type': 'application/json' } : {}),
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      const text = await response.text();
      let parsed: { ok?: boolean; data?: T } = {};
      try { parsed = JSON.parse(text) as typeof parsed; } catch { /* keep raw status */ }
      check(response.ok && parsed.ok, `隔离 Hub ${method} ${url.split('?')[0]} 返回 ${response.status}`);
      return parsed.data as T;
    };
    const owner = await call<AuthData>('POST', '/api/v1/auth/setup-owner', {
      username: `s24_owner_${randomUUID().slice(0, 8)}`,
      displayName: 'S24主人',
      password: `Test-${randomUUID()}`,
    });
    const token = owner.accessToken;

    worker = new WebSocket(`${hubUrl.replace(/^http/, 'ws')}/ws/worker`, { headers: { 'x-worker-token': workerToken } });
    await once(worker, 'open');
    worker.on('message', (raw) => {
      const frame = JSON.parse(raw.toString()) as { reqId?: string; method?: string; params?: Record<string, unknown> };
      if (frame.reqId && frame.method && worker?.readyState === WebSocket.OPEN) {
        const data = frame.method === 'projects.sync_dirs'
          ? { authorizedDirs: Array.isArray(frame.params?.authorizedDirs) ? frame.params.authorizedDirs : [], authorizationApplied: true }
          : {};
        worker.send(JSON.stringify({ type: 'rpc.response', reqId: frame.reqId, ok: true, data }));
      }
    });
    worker.send(JSON.stringify({
      type: 'worker.hello',
      payload: {
        installId: randomUUID(),
        nodeKey: 's24-test-worker',
        agents: { codex: { ready: true } },
        dispatchProtocol: 1,
        authorizationSync: 3,
        receiptStoreId: randomUUID(),
      },
    }));
    await until(() => bundle!.workerHub.isQueueDispatchReady(), Boolean, 'Worker 注册');

    const project = await call<{ id: string }>('POST', '/api/v1/code/projects', { name: 'SENS_PROJECT_P4', absPath: projectPath }, token);
    const session = await call<{ id: string }>('POST', '/api/v1/code/sessions', {
      projectId: project.id,
      agentId: 'codex',
      permissionMode: 'approval',
      runtimeKind: 'acp',
    }, token);
    const clientMsgId = randomUUID();
    const runId = randomUUID();
    await bundle.dbContext.query(
      `UPDATE code_sessions SET status='running', title=$2, dispatch_seq='1', active_dispatch_seq='1',
        active_dispatch_client_msg_id=$3, active_run_id=$4 WHERE id=$1`,
      [session.id, 'SENS_SESSION_TITLE_9f2', clientMsgId, runId],
    );
    await bundle.dbContext.query(
      `INSERT INTO code_messages (code_session_id,sender_type,content,client_msg_id,dispatch_seq,
        dispatch_transport_state,dispatch_run_id) VALUES ($1,'owner','浏览器测试',$2,'1','invoked',$3)`,
      [session.id, clientMsgId, runId],
    );
    const base = { sessionId: session.id, clientMsgId, runId, dispatchSeq: '1' };

    const seedPlugin: Plugin = {
      name: 's24-seed-page',
      configureServer(server) {
        server.middlewares.use((req, res, next) => {
          if ((req.url ?? '').split('?')[0] === '/__s24_seed.html') {
            res.setHeader('content-type', 'text/html; charset=utf-8');
            res.end('<!doctype html><html><body>seed</body></html>');
            return;
          }
          next();
        });
      },
    };
    vite = await createViteServer({
      root: path.resolve('apps/web'),
      configFile: path.resolve('apps/web/vite.config.ts'),
      logLevel: 'silent',
      plugins: [seedPlugin],
      server: {
        host: '127.0.0.1',
        port: 0,
        proxy: {
          '/api': { target: hubUrl, changeOrigin: true },
          '/ws': { target: hubUrl.replace(/^http/, 'ws'), ws: true },
        },
      },
    });
    await vite.listen();
    if (stuckClose.has('vite')) {
      // 受控清理负例：vite.close 永不完成，验证独立限时且不阻塞后续资源清理。
      (vite as unknown as { close: () => Promise<void> }).close = () => new Promise<void>(() => undefined);
    }
    const viteAddress = vite.httpServer?.address();
    check(viteAddress && typeof viteAddress !== 'string', '隔离 Web 未监听');
    const webUrl = `http://127.0.0.1:${viteAddress.port}`;

    chrome = spawn(CHROME_PATH, [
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

    const context = await protocol.send<{ browserContextId: string }>('Target.createBrowserContext');
    const target = await protocol.send<{ targetId: string }>('Target.createTarget', { url: 'about:blank', browserContextId: context.browserContextId });
    const attached = await protocol.send<{ sessionId: string }>('Target.attachToTarget', { targetId: target.targetId, flatten: true });
    const page = attached.sessionId;
    await protocol.send('Runtime.enable', {}, page);
    await protocol.send('Page.enable', {}, page);
    const storedAuth = JSON.stringify({ user: owner.user, accessToken: owner.accessToken, refreshToken: owner.refreshToken });
    await protocol.send('Page.addScriptToEvaluateOnNewDocument', { source: buildInjection(storedAuth) }, page);
    await protocol.send('Page.navigate', { url: `${webUrl}/__s24_seed.html` }, page);
    await until(() => protocol!.send<{ result: { value?: unknown } }>('Runtime.evaluate',
      { expression: 'typeof window.__s24SeedAuth', returnByValue: true }, page).then((value) => value.result.value),
      (value) => value === 'function', '认证存储预置页');
    const seeded = await protocol.send<{ result: { value?: unknown }; exceptionDetails?: unknown }>('Runtime.evaluate',
      { expression: 'window.__s24SeedAuth(window.__s24Auth)', returnByValue: true, awaitPromise: true }, page);
    check(!seeded.exceptionDetails, 'IndexedDB 认证会话预置失败');
    await protocol.send('Page.navigate', { url: `${webUrl}/chat` }, page);

    const evaluate = async <T>(expression: string): Promise<T> => {
      const result = await protocol!.send<{ result: { value?: T }; exceptionDetails?: { text?: string } }>(
        'Runtime.evaluate',
        { expression, returnByValue: true, awaitPromise: true },
        page,
      );
      if (result.exceptionDetails) throw new Error(`浏览器脚本执行失败: ${result.exceptionDetails.text ?? 'unknown'}`);
      return result.result.value as T;
    };
    await until(() => evaluate<boolean>('Boolean(window.__wsConnected)'), Boolean, '页面 WebSocket 鉴权连接');
    await delay(250);

    const pendingCount = async () => (await call<{ counts: { pendingCount: number } }>('GET', '/api/v1/code/attention', undefined, token)).counts.pendingCount;
    const resetCounters = async (permission: 'denied' | 'granted', gate = false) => {
      await evaluate(`(() => {
        window.__notifPermission = ${JSON.stringify(permission)};
        window.__notifications = [];
        window.__countsRequests = 0;
        window.__notificationCountsRequests = 0;
        window.__writes = [];
        window.__requests = [];
        window.__requestedFrames = 0;
        window.__countsGate = ${gate ? 'true' : 'false'};
        window.__countsWaiters = [];
      })()`);
    };
    const sendBatch = (label: string) => {
      check(worker && worker.readyState === WebSocket.OPEN, 'Worker 连接未就绪');
      for (let index = 0; index < 8; index += 1) {
        const suffix = `${label}-${index}`;
        if (index % 2 === 0) {
          worker.send(JSON.stringify({
            type: 'code.approval.requested',
            payload: {
              ...base,
              workerReqId: randomUUID(),
              actionType: 'terminal_exec',
              commandText: `SENS_TITLE_CMD_9f1-${suffix}`,
              targetPath: `C:/SENS_PATH_C3/${suffix}.ts`,
              scope: 'inside',
            },
          }));
        } else {
          worker.send(JSON.stringify({
            type: 'code.question.requested',
            payload: {
              ...base,
              reqId: randomUUID(),
              title: `SENS_QUESTION_Q2-${suffix}`,
              questions: [],
              responseMode: 'blocking',
            },
          }));
        }
      }
    };
    const readMappings = () => evaluate<TargetRecord[]>(
      `JSON.parse(localStorage.getItem('nbot.codeAttention.notificationTargets') || '[]')`,
    );
    const waitExactCardInDom = async (kind: string, itemId: string) => {
      const attribute = kind === 'approval' ? 'data-code-approval-id' : 'data-code-question-id';
      await until(() => evaluate<boolean>(`Boolean(Array.from(document.querySelectorAll('[${attribute}]'))
        .find((element) => element.getAttribute('${attribute}') === ${JSON.stringify(itemId)}))`),
        Boolean, `精确原卡 ${kind}:${itemId} DOM 渲染`);
    };
    const waitToastDetail = (text: string) => until(() => evaluate<boolean>(
      `document.body.textContent.includes(${JSON.stringify(text)})`), Boolean, `提示文案 ${text}`, 25_000);

    // S22：有效通知点击（热态/冷启）进入真实 /code 后会触发合法访问链；以下辅助核对 S20 访问链与库内结果。
    type VisitCallLog = {
      method: string; path: string; status: number | null; error?: boolean; body: Record<string, unknown> | null;
    };
    type VisitAuditRows = {
      visits: Array<{
        visit_id: string; entry_id: string; entry_seq: string; session_id: string; data_epoch: string;
        lower_revision: string; upper_revision: string; has_lower_watermark: boolean; queue_state: string;
        sealed_at: string | null; closed_at: string | null; candidate_digest: string; candidate_count: number;
        candidate_chunk_count: number; k_received_chunks: number; selected_ids: unknown; sid: string;
      }>;
      batches: Array<{
        visit_id: string; batch_no: number; state: string;
        result_summary: { perItemResult?: Array<{ kind: string; sourceId?: string | null; sourceEventId: string; outcome: string; changed: boolean }> } | null;
      }>;
      events: Array<{
        id: string; kind: string; source_id: string | null; code_session_id: string; born_revision: string;
        eligibility_from_revision: string; eligibility_changed_revision: string;
        read_at: string | null; ignored_at: string | null; settled_at: string | null;
      }>;
    };
    const readVisitCalls = () => evaluate<VisitCallLog[]>('window.__visitCalls.slice()');
    const waitVisitSettled = (label: string, expectedCloses = 1) => until(async () => {
      const calls = await readVisitCalls();
      const closes = calls.filter((item) => item.method === 'POST' && item.path.endsWith('/visits/close') && item.status === 200);
      const last = calls[calls.length - 1];
      return closes.length >= expectedCloses && calls.every((item) => item.status !== null || item.error === true) &&
        Boolean(last && last.method === 'POST' && last.path.endsWith('/visits/close') && last.status === 200);
    }, Boolean, label, 25_000);
    const loadVisitAuditRows = async (): Promise<VisitAuditRows> => ({
      visits: await bundle!.dbContext.query<VisitAuditRows['visits'][number]>(
        `SELECT visit_id::text AS visit_id, entry_id::text AS entry_id, entry_seq::text AS entry_seq,
                session_id::text AS session_id, data_epoch::text AS data_epoch,
                lower_revision::text AS lower_revision, upper_revision::text AS upper_revision,
                has_lower_watermark, queue_state, sealed_at::text AS sealed_at, closed_at::text AS closed_at,
                candidate_digest, candidate_count, candidate_chunk_count, k_received_chunks, selected_ids, sid
           FROM code_attention_visits ORDER BY created_at, visit_id`),
      batches: await bundle!.dbContext.query<VisitAuditRows['batches'][number]>(
        `SELECT visit_id::text AS visit_id, batch_no, state, result_summary
           FROM code_attention_visit_batches ORDER BY visit_id, batch_no`),
      events: await bundle!.dbContext.query<VisitAuditRows['events'][number]>(
        `SELECT id::text AS id, kind::text AS kind, source_id::text AS source_id, code_session_id::text AS code_session_id,
                born_revision::text AS born_revision, eligibility_from_revision::text AS eligibility_from_revision,
                eligibility_changed_revision::text AS eligibility_changed_revision,
                read_at::text AS read_at, ignored_at::text AS ignored_at, settled_at::text AS settled_at
           FROM code_attention_events ORDER BY occurred_at, id`),
    });
    const visitDbCounts = async () => (await bundle!.dbContext.query<{
      visits: number; batches: number; chunks: number; items: number; candidates: number; historyRefs: number;
    }>(`SELECT (SELECT COUNT(*)::int FROM code_attention_visits) AS visits,
               (SELECT COUNT(*)::int FROM code_attention_visit_batches) AS batches,
               (SELECT COUNT(*)::int FROM code_attention_visit_k_chunks) AS chunks,
               (SELECT COUNT(*)::int FROM code_attention_visit_k_items) AS items,
               (SELECT COUNT(*)::int FROM code_attention_visit_candidates) AS candidates,
               (SELECT COUNT(*)::int FROM code_attention_visit_history_refs) AS "historyRefs"`))[0]!;
    const pendingCardCounts = async () => (await bundle!.dbContext.query<{
      approvalsPending: number; questionsPending: number; approvalsTotal: number; questionsTotal: number;
    }>(`SELECT (SELECT COUNT(*)::int FROM code_approvals WHERE code_session_id = $1) AS "approvalsTotal",
               (SELECT COUNT(*)::int FROM code_approvals WHERE code_session_id = $1 AND status = 'pending') AS "approvalsPending",
               (SELECT COUNT(*)::int FROM code_questions WHERE code_session_id = $1) AS "questionsTotal",
               (SELECT COUNT(*)::int FROM code_questions WHERE code_session_id = $1 AND status = 'pending') AS "questionsPending"`,
      [session.id]))[0]!;
    const isUuidText = (value: unknown): value is string =>
      typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
    const isHexDigest = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
    const isDottedDecimal = (value: unknown): value is string =>
      typeof value === 'string' && /^(0|[1-9]\d{0,24})$/.test(value);
    const assertVisitCreateBody = (label: string, call: VisitCallLog) => {
      const body = call.body;
      check(body && typeof body === 'object', `${label}: 访问登记缺少正文`);
      check(isUuidText(body!.entryId), `${label}: entryId 非 UUID`);
      check(isDottedDecimal(body!.entrySeq) && body!.entrySeq !== '0', `${label}: entrySeq 非正十进制`);
      check(body!.sessionId === session.id, `${label}: 访问会话不符: ${JSON.stringify(body!.sessionId)}`);
      check(isUuidText(body!.dataEpoch), `${label}: dataEpoch 非 UUID`);
      check(typeof body!.intake === 'string' && body!.intake.length >= 32 && body!.intake.length <= 4096,
        `${label}: 访问登记未携带有效 intake`);
      check(isDottedDecimal(body!.lowerWatermark), `${label}: lowerWatermark 非十进制`);
      check(typeof body!.watermarkSignature === 'string' && body!.watermarkSignature.length >= 16 &&
        body!.watermarkSignature.length <= 4096, `${label}: 未携带点击前冻结的签名 watermark`);
      check(typeof body!.watermarkSnapshotAt === 'string' && body!.watermarkSnapshotAt.length >= 20 &&
        typeof body!.watermarkValidUntil === 'string' && body!.watermarkValidUntil.length >= 20,
        `${label}: 签名水位缺少快照或有效期`);
      check(isHexDigest(body!.candidateDigest), `${label}: candidateDigest 非 64 位摘要`);
      check(Number.isInteger(body!.candidateCount) && (body!.candidateCount as number) >= 0,
        `${label}: candidateCount 非法`);
      check(Number.isInteger(body!.candidateChunkCount) && (body!.candidateChunkCount as number) >= 0,
        `${label}: candidateChunkCount 非法`);
      check(Array.isArray(body!.selectedIds), `${label}: selectedIds 非法`);
      return body!;
    };
    /** 核对一次有效通知点击触发的完整 S22 访问链：网络请求链 + 数据库访问/批次/逐项结果一致。 */
    const auditValidNotificationVisit = async (options: {
      label: string; expectedBatchItems: number; verifyGlobalReadState?: boolean;
    }) => {
      const label = options.label;
      const calls = await readVisitCalls();
      const creates = calls.filter((item) => item.method === 'POST' && item.path === '/api/v1/code/attention/visits');
      check(creates.length === 1, `${label}: 应恰登记 1 次访问，实际 ${creates.length}: ${JSON.stringify(calls.map((c) => c.method + ' ' + c.path))}`);
      check(creates[0]!.status === 200, `${label}: 访问登记未成功: ${creates[0]!.status}`);
      const createBody = assertVisitCreateBody(label, creates[0]!);
      check(calls.filter((item) => item.path.endsWith('/visits/k-chunks')).length === 0,
        `${label}: 通知点击没有已显示收件箱行，不得提交 K 分块`);
      check(createBody.candidateCount === 0 && createBody.candidateChunkCount === 0,
        `${label}: 通知点击无已显示 K，候选清单应为空: ${JSON.stringify({
          count: createBody.candidateCount, chunks: createBody.candidateChunkCount,
        })}`);
      const statusCalls = calls.filter((item) => item.method === 'POST' && item.path.endsWith('/visits/status'));
      check(statusCalls.length >= 1 && statusCalls.every((item) => item.status === 200),
        `${label}: 缺少封存状态查询或状态异常`);
      const closeCalls = calls.filter((item) => item.method === 'POST' && item.path.endsWith('/visits/close'));
      check(closeCalls.length >= 1 && closeCalls[closeCalls.length - 1]!.status === 200,
        `${label}: 访问未正常关闭`);
      const audit = await loadVisitAuditRows();
      const visit = audit.visits.find((row) => row.entry_id === createBody.entryId && row.entry_seq === createBody.entrySeq);
      check(Boolean(visit), `${label}: 数据库缺少与登记正文对应的访问: ${JSON.stringify(audit.visits)}`);
      const row = visit!;
      check(row.session_id === session.id, `${label}: 访问会话与通知目标不符`);
      check(row.has_lower_watermark === true && row.lower_revision === createBody.lowerWatermark,
        `${label}: 点击前签名水位未原样落地: ${JSON.stringify({ lower: row.lower_revision, body: createBody.lowerWatermark })}`);
      check(BigInt(row.upper_revision) >= BigInt(row.lower_revision), `${label}: 访问 U 小于 L`);
      check(row.candidate_digest === createBody.candidateDigest && row.candidate_count === createBody.candidateCount &&
        row.candidate_chunk_count === createBody.candidateChunkCount, `${label}: 访问候选清单与登记正文不一致`);
      check(row.sealed_at !== null && row.k_received_chunks === row.candidate_chunk_count,
        `${label}: 访问未完成封存或分块不完整: ${JSON.stringify({ sealed: row.sealed_at, received: row.k_received_chunks })}`);
      check(row.queue_state === 'closed' && row.closed_at !== null, `${label}: 访问未关闭: ${row.queue_state}`);
      check(Array.isArray(row.selected_ids) && row.selected_ids.length === 0,
        `${label}: 通知点击无显式选中项: ${JSON.stringify(row.selected_ids)}`);
      const visitBatches = audit.batches.filter((batch) => batch.visit_id === row.visit_id);
      if (options.expectedBatchItems === 0) {
        check(visitBatches.length === 0, `${label}: 无未读旧项时不应产生批次: ${JSON.stringify(visitBatches)}`);
      } else {
        check(visitBatches.length >= 1 && visitBatches.every((batch) => batch.state === 'committed'),
          `${label}: 访问批次未全部提交: ${JSON.stringify(visitBatches)}`);
      }
      const acceptCalls = calls.filter((item) => item.method === 'POST' && item.path.endsWith('/visits/batches/accept'));
      const readCalls = calls.filter((item) => item.method === 'PATCH' && item.path.endsWith('/visits/read'));
      check(acceptCalls.length === visitBatches.length && readCalls.length === visitBatches.length &&
        acceptCalls.every((item) => item.status === 200 && item.body?.visitId === row.visit_id) &&
        readCalls.every((item) => item.status === 200 && item.body?.visitId === row.visit_id),
        `${label}: 接纳/提交请求与访问批次归属不符: ${JSON.stringify({
          batches: visitBatches.length, accepts: acceptCalls.map((c) => ({ s: c.status, v: c.body?.visitId })),
          reads: readCalls.map((c) => ({ s: c.status, v: c.body?.visitId })),
        })}`);
      const perItem = visitBatches.flatMap((batch) => batch.result_summary?.perItemResult ?? []);
      check(perItem.length === options.expectedBatchItems,
        `${label}: 批次逐项结果数量不符: ${JSON.stringify({ expected: options.expectedBatchItems, actual: perItem.length })}`);
      const changedIds = new Set<string>();
      for (const item of perItem) {
        const event = audit.events.find((row) => row.id === item.sourceEventId);
        check(Boolean(event), `${label}: 批次结果引用未知事项 ${item.sourceEventId}`);
        if (item.changed) {
          check(item.outcome === 'eligible', `${label}: 非 eligible 事项被标读: ${JSON.stringify(item)}`);
          check(BigInt(event!.born_revision) <= BigInt(row.lower_revision),
            `${label}: 被标读事项不是点击前旧项: ${JSON.stringify({ sourceEventId: item.sourceEventId, born: event!.born_revision, lower: row.lower_revision })}`);
          check(event!.read_at !== null, `${label}: 批次已改变但事项仍为未读: ${item.sourceEventId}`);
          changedIds.add(item.sourceEventId);
        } else {
          check(item.outcome !== 'eligible', `${label}: eligible 事项未落读态: ${JSON.stringify(item)}`);
        }
      }
      for (const event of audit.events) {
        if (BigInt(event.born_revision) > BigInt(row.lower_revision)) {
          check(event.read_at === null, `${label}: 点击后新项被误标已读 ${event.id}`);
        }
      }
      if (options.verifyGlobalReadState) {
        for (const event of audit.events) {
          if (event.read_at !== null) {
            check(changedIds.has(event.id), `${label}: 出现未经 eligible 批次标读的已读事项 ${event.id}`);
          } else {
            check(!changedIds.has(event.id), `${label}: eligible 已标读事项在库中仍为未读 ${event.id}`);
          }
        }
        check(changedIds.size > 0, `${label}: 有效通知点击应至少标读已证旧项`);
      } else {
        check(changedIds.size === 0, `${label}: 本次访问不应新增标读: ${JSON.stringify([...changedIds])}`);
      }
      const pending = await pendingCardCounts();
      check(pending.approvalsPending === pending.approvalsTotal && pending.questionsPending === pending.questionsTotal,
        `${label}: 访问标读结清了审批/提问原卡: ${JSON.stringify(pending)}`);
      return {
        visitId: row.visit_id, lowerWatermark: row.lower_revision, upperRevision: row.upper_revision,
        candidateCount: row.candidate_count, changedCount: changedIds.size,
        changedIds: [...changedIds].sort(),
        batchCount: visitBatches.length, calls: calls.map((item) => `${item.method} ${item.path} ${item.status}`),
      };
    };

    // 1) 通知禁用：8 条突发事件零附加计数请求、零通知、零自动写。
    await resetCounters('denied');
    sendBatch('denied');
    await until(pendingCount, (count) => count >= 8, '禁用批次待办落库');
    await until(() => evaluate<number>('window.__requestedFrames'), (count) => count >= 8, '禁用批次实时帧');
    await delay(350);
    const denied = await evaluate<{ counts: number; notificationCounts: number; notifications: number; writes: string[] }>(`({
      counts: window.__countsRequests,
      notificationCounts: window.__notificationCountsRequests,
      notifications: window.__notifications.length,
      writes: window.__writes.slice(),
    })`);
    check(denied.notificationCounts === 0, `通知禁用时不应有通知附加计数请求，实际 ${denied.notificationCounts}`);
    check(denied.notifications === 0, `通知禁用时不应展示通知，实际 ${denied.notifications}`);
    check(denied.writes.length === 0, `通知禁用批次出现自动写: ${denied.writes.join(', ')}`);
    results.denied = denied;

    // 2) 权限切换为启用：8 条突发事件共享同一在途计数请求，输出固定摘要与不透明引用。
    await resetCounters('granted', true);
    sendBatch('granted');
    await until(pendingCount, (count) => count >= 16, '启用批次待办落库');
    await until(() => evaluate<number>('window.__requestedFrames'), (count) => count >= 8, '启用批次实时帧');
    await until(() => evaluate<number>('window.__countsRequests'), (count) => count >= 1, '首个通知计数请求');
    await delay(300);
    const gated = await evaluate<{ counts: number; notificationCounts: number; notifications: number }>(`({
      counts: window.__countsRequests,
      notificationCounts: window.__notificationCountsRequests,
      notifications: window.__notifications.length,
    })`);
    check(gated.notificationCounts === 1, `8 条突发事件应合并为 1 个通知在途计数请求，实际 ${gated.notificationCounts}`);
    check(gated.notifications === 0, '在途计数返回前不应提前发出通知');
    await evaluate(`(() => {
      window.__countsGate = false;
      const waiters = window.__countsWaiters.splice(0);
      waiters.forEach((resolve) => resolve());
    })()`);
    await until(() => evaluate<number>('window.__notifications.length'), (count) => count === 8, '启用批次 8 条通知');
    await delay(250);
    const finalCounts = await evaluate<{ total: number; notificationCounts: number }>(`({
      total: window.__countsRequests,
      notificationCounts: window.__notificationCountsRequests,
    })`);
    check(finalCounts.notificationCounts === 1, `启用批次通知计数请求应为 1，实际 ${finalCounts.notificationCounts}`);
    const notifications = await evaluate<NotificationSnapshot[]>(
      `window.__notifications.map((item) => ({ title: item.title, body: item.body, tag: item.tag, data: item.data }))`,
    );
    const fixed = {
      approval: { title: '有新的审批等待处理', body: '请打开 NBot 查看并处理这条审批。' },
      question: { title: '有新的提问等待回答', body: '请打开 NBot 查看并回答这条提问。' },
    } as const;
    const sensitive = ['SENS_', session.id, project.id, owner.user.id, 'approval-item', 'question-item'];
    for (const notification of notifications) {
      check(/^nt_[A-Za-z0-9_-]{8,64}$/.test(notification.tag), `通知引用不是不透明短引用: ${notification.tag}`);
      check(notification.data !== null && notification.data.targetRef === notification.tag, '通知 data.targetRef 与 tag 不一致');
      check(notification.data.kind === 'approval' || notification.data.kind === 'question', '通知 data.kind 不在白名单');
      const expected = fixed[notification.data.kind];
      check(notification.title === expected.title && notification.body === expected.body,
        `通知未使用固定摘要: ${notification.title} / ${notification.body}`);
      const serialized = JSON.stringify(notification);
      for (const marker of sensitive) {
        check(!serialized.includes(marker), `通知泄露敏感标记 ${marker}`);
      }
    }
    check(notifications.filter((item) => item.data?.kind === 'approval').length === 4 &&
      notifications.filter((item) => item.data?.kind === 'question').length === 4, '通知种类计数不符');
    const mapping = await readMappings();
    check(mapping.length === 8, `通知映射应保留 8 条，实际 ${mapping.length}`);
    check(new Set(mapping.map((entry) => entry.ref)).size === 8, '通知映射引用存在重复');
    check(mapping.every((entry) => notifications.some((item) => item.tag === entry.ref) &&
      entry.sessionId === session.id && typeof entry.revision === 'string' && /^\d+$/.test(entry.revision) &&
      entry.binding.userId === owner.user.id && entry.binding.role === 'owner' &&
      entry.binding.loginInstanceId.length > 0 && entry.binding.dataEpoch.length > 0 &&
      entry.binding.permissionGeneration.length > 0), '通知映射绑定或冻结版本不完整');
    const writesAfterBurst = await evaluate<string[]>('window.__writes.slice()');
    check(writesAfterBurst.length === 0, `启用批次出现自动写: ${writesAfterBurst.join(', ')}`);
    results.enabled = {
      countsRequests: finalCounts,
      notifications: notifications.length,
      kinds: notifications.map((item) => item.data?.kind),
      tagsOpaque: true,
      fixedSummary: true,
      sensitiveLeaks: 0,
      mappingCount: mapping.length,
      writes: writesAfterBurst,
    };

    // 3) 有效点击（热态）：精确来源 active 分类与 DOM 实际渲染被点中的原卡后才提示成功；
    //    S22 新协议下进入 /code 触发合法访问链，按真实网络与数据库核对，不得回退旧 read。
    await evaluate(`window.__notifications[0].onclick()`);
    await until(() => evaluate<string>('window.location.pathname'), (value) => value === '/code', '有效通知点击进入 /code');
    await until(() => evaluate<boolean>(`document.body.textContent.includes('已打开待处理事项') || document.body.textContent.includes('仅展示原事项')`),
      Boolean, '有效通知点击提示');
    await delay(600);
    const hotClickTarget = await evaluate<{ kind: string; itemId: string; sessionId: string }>(`(() => {
      const notification = window.__notifications[0];
      const list = JSON.parse(localStorage.getItem('nbot.codeAttention.notificationTargets') || '[]');
      const entry = list.find((item) => item.ref === notification.tag);
      return { kind: notification.data.kind, itemId: entry.itemId, sessionId: entry.sessionId };
    })()`);
    await waitExactCardInDom(hotClickTarget.kind, hotClickTarget.itemId);
    await waitVisitSettled('有效通知热态点击访问链收尾');
    // S22 第 32 轮 M2-BIZ-46：确有服务端确认的改读时，成功提示仍应声称已自动核对并标记已读。
    await waitToastDetail('已自动核对并标记已读');
    const validWrites = await evaluate<string[]>('window.__writes.slice()');
    const validRequests = await evaluate<string[]>('window.__requests.slice()');
    check(!validWrites.some((item) => item.includes('/api/v1/code/attention/events')),
      `有效点击出现旧版或单条 read 写: ${validWrites.join(', ')}`);
    check(validRequests.some((item) => item.includes('/lineage')), '有效点击未读取原会话 lineage');
    check(validRequests.some((item) => item.includes('/api/v1/code/approvals') && item.includes(`sourceId=${hotClickTarget.itemId}`)),
      '有效点击未按原事项 ID 读取精确原审批');
    const hotVisitSummary = await auditValidNotificationVisit({
      label: '有效通知热态点击', expectedBatchItems: 16, verifyGlobalReadState: true,
    });
    results.validClick = {
      path: await evaluate<string>('window.location.pathname'),
      kind: hotClickTarget.kind,
      itemIdRenderedInDom: true,
      successToastVisible: true,
      writes: validWrites,
      visit: hotVisitSummary,
      lineageRequested: true,
      exactSourceRequested: true,
    };

    // 4) 真实冷启重载（无 initialSession，从 IndexedDB 恢复同一登录）：恢复与等待权限代期间保留 nt_ 映射，
    //    重载后派发持久引用的点击仍能打开精确原卡并提示成功。
    const nonceBeforeReload = await evaluate<string>('window.__s24LoadNonce');
    await protocol.send('Page.navigate', { url: `${webUrl}/chat` }, page);
    await until(async () => {
      try {
        return await evaluate<boolean>(`window.__s24LoadNonce !== ${JSON.stringify(nonceBeforeReload)} && Boolean(window.__wsConnected)`);
      } catch {
        return false;
      }
    }, Boolean, '冷启重载并重新完成 WebSocket 鉴权');
    await until(() => evaluate<number>('window.__countsRequests'), (count) => count >= 1, '冷启重载后权限代确认请求');
    await delay(350);
    const mappingsAfterReload = await readMappings();
    check(mappingsAfterReload.length === 8, `冷启恢复后应保留 8 条同登录映射，实际 ${mappingsAfterReload.length}`);
    check(mappingsAfterReload.every((entry) => entry.binding.permissionGeneration === '1' || entry.binding.permissionGeneration.length > 0),
      '冷启后映射权限代被清空');
    const coldEntry = mappingsAfterReload.find((entry) => entry.kind === 'approval');
    check(coldEntry, '冷启后未找到可点击的审批映射');
    const readIdsBeforeCold = (await bundle.dbContext.query<{ id: string }>(
      `SELECT id::text AS id FROM code_attention_events WHERE code_session_id = $1::uuid AND read_at IS NOT NULL ORDER BY id`,
      [session.id])).map((row) => row.id);
    const visitCountsBeforeCold = await visitDbCounts();
    await evaluate(`window.dispatchEvent(new CustomEvent('nbot:notification-click', {
      detail: { targetRef: ${JSON.stringify(coldEntry.ref)}, kind: ${JSON.stringify(coldEntry.kind)} },
    }))`);
    await until(() => evaluate<string>('window.location.pathname'), (value) => value === '/code', '冷启点击进入 /code');
    await until(() => evaluate<boolean>(`document.body.textContent.includes('已打开待处理事项')`), Boolean, '冷启点击成功提示');
    await waitExactCardInDom(coldEntry.kind, coldEntry.itemId);
    await waitVisitSettled('冷启有效通知点击访问链收尾');
    // S22 第 32 轮 M2-BIZ-46：冷启时已读原卡候选为空（零批次无写完成），提示必须真实表达无变更，不声称本次已标读。
    await waitToastDetail('当前无未读变更，无需重复标记');
    const coldToastText = await evaluate<string>('document.body.textContent || ""');
    check(!coldToastText.includes('已自动核对并标记已读'), 'M2-BIZ-46 冷启零变更通知提示仍声称已标记已读');
    const coldWrites = await evaluate<string[]>('window.__writes.slice()');
    const coldRequests = await evaluate<string[]>('window.__requests.slice()');
    check(!coldWrites.some((item) => item.includes('/api/v1/code/attention/events')),
      `冷启点击出现旧版或单条 read 写: ${coldWrites.join(', ')}`);
    check(coldRequests.some((item) => item.includes('/lineage')), '冷启点击未读取 lineage');
    check(coldRequests.some((item) => item.includes(`sourceId=${coldEntry.itemId}`)), '冷启点击未读取精确原卡');
    const coldVisitSummary = await auditValidNotificationVisit({ label: '冷启有效通知点击', expectedBatchItems: 0 });
    const readIdsAfterCold = (await bundle.dbContext.query<{ id: string }>(
      `SELECT id::text AS id FROM code_attention_events WHERE code_session_id = $1::uuid AND read_at IS NOT NULL ORDER BY id`,
      [session.id])).map((row) => row.id);
    check(JSON.stringify(readIdsAfterCold) === JSON.stringify(readIdsBeforeCold),
      `冷启访问不应改变已读事项: ${JSON.stringify({ before: readIdsBeforeCold.length, after: readIdsAfterCold.length })}`);
    const visitCountsAfterCold = await visitDbCounts();
    check(visitCountsAfterCold.visits === visitCountsBeforeCold.visits + 1 &&
      visitCountsAfterCold.batches === visitCountsBeforeCold.batches &&
      visitCountsAfterCold.chunks === visitCountsBeforeCold.chunks &&
      visitCountsAfterCold.items === visitCountsBeforeCold.items &&
      visitCountsAfterCold.candidates === visitCountsBeforeCold.candidates &&
      visitCountsAfterCold.historyRefs === visitCountsBeforeCold.historyRefs,
    `冷启合法访问只应新增 1 条访问行且无批次/临时引用: ${JSON.stringify({ before: visitCountsBeforeCold, after: visitCountsAfterCold })}`);
    results.coldStart = {
      mappingsPreserved: mappingsAfterReload.length,
      clickedKind: coldEntry.kind,
      path: await evaluate<string>('window.location.pathname'),
      itemIdRenderedInDom: true,
      successToastVisible: true,
      toastNoChange: true,
      writes: coldWrites,
      visit: coldVisitSummary,
      lineageRequested: true,
    };

    // 5) 精确原卡失效但 lineage 仍可读：把切点推到当前时刻使旧 pending 卡失活，再在同一会话产生一张新的活动审批
    //    作为对照；点击旧通知必须退回 /code/attention 并提示「通知已失效」，绝不留在 /code 误报成功。
    await bundle.dbContext.query(
      `UPDATE code_sessions SET attention_archived_through_at = clock_timestamp() WHERE id = $1`,
      [session.id],
    );
    worker.send(JSON.stringify({
      type: 'code.approval.requested',
      payload: {
        ...base,
        workerReqId: randomUUID(),
        actionType: 'terminal_exec',
        commandText: 'SENS_TITLE_CMD_9f1-after-cutoff',
        targetPath: 'C:/SENS_PATH_C3/after-cutoff.ts',
        scope: 'inside',
      },
    }));
    const freshApprovalId = await until(async () => {
      const rows = await bundle!.dbContext.query<{ id: string }>(
        `SELECT a.id FROM code_approvals a JOIN code_sessions s ON s.id = a.code_session_id
         WHERE a.code_session_id = $1 AND a.status = 'pending' AND s.attention_archived_through_at IS NOT NULL
           AND a.created_at > s.attention_archived_through_at ORDER BY a.created_at DESC LIMIT 1`,
        [session.id],
      );
      return rows[0]?.id ?? '';
    }, Boolean, '同会话切点后新活动审批落库');
    const freshExact = await call<{ items: Array<{ id: string; cardClass?: string }> }>(
      'GET', `/api/v1/code/approvals?sessionId=${session.id}&sourceId=${freshApprovalId}`, undefined, token,
    );
    check(freshExact.items.length === 1 && freshExact.items[0]?.cardClass === 'active',
      '同会话切点后的新审批应为可见活动卡（反例对照）');
    const oldQuestion = mappingsAfterReload.find((entry) => entry.kind === 'question');
    check(oldQuestion, '未找到旧提问映射');
    const oldQuestionExact = await call<{ items: unknown[] }>(
      'GET', `/api/v1/code/sessions/${session.id}/questions?sourceId=${oldQuestion.itemId}`, undefined, token,
    );
    check(oldQuestionExact.items.length === 0, '失效旧提问的精确原卡查询应为空');
    const lineageStillReadable = await call<{ parent?: { id: string; archivedAt?: string | null } }>(
      'GET', `/api/v1/code/sessions/${session.id}/lineage`, undefined, token,
    );
    check(lineageStillReadable.parent?.id === session.id && !lineageStillReadable.parent?.archivedAt,
      '失效原卡场景下 lineage 应仍可读且会话未归档');
    const requestsBeforeInactive = await evaluate<number>('window.__requests.length');
    const writesBeforeInactive = await evaluate<number>('window.__writes.length');
    const visitCallsBeforeInactive = (await readVisitCalls()).length;
    const countsBeforeInactive = await visitDbCounts();
    await evaluate(`window.dispatchEvent(new CustomEvent('nbot:notification-click', {
      detail: { targetRef: ${JSON.stringify(oldQuestion.ref)}, kind: 'question' },
    }))`);
    await until(() => evaluate<string>('window.location.pathname'), (value) => value === '/code/attention',
      '精确原卡失效时安全退回 /code/attention');
    await until(() => evaluate<boolean>(`document.body.textContent.includes('通知已失效')`), Boolean, '精确原卡失效中文提示');
    await delay(350);
    const inactiveRequests = (await evaluate<string[]>('window.__requests.slice()')).slice(requestsBeforeInactive);
    const inactiveWrites = (await evaluate<string[]>('window.__writes.slice()')).slice(writesBeforeInactive);
    const inactiveVisitCalls = (await readVisitCalls()).slice(visitCallsBeforeInactive);
    check(inactiveWrites.length === 0 && inactiveVisitCalls.length === 0,
      `精确原卡失效点击触发自动写或访问: ${JSON.stringify({ writes: inactiveWrites, visits: inactiveVisitCalls })}`);
    check(!inactiveRequests.some((item) => item.includes('/api/v1/code/attention/visits')),
      `精确原卡失效点击出现 /visits* 请求: ${JSON.stringify(inactiveRequests.filter((item) => item.includes('/visits')))}`);
    const countsAfterInactive = await visitDbCounts();
    check(JSON.stringify(countsAfterInactive) === JSON.stringify(countsBeforeInactive),
      `精确原卡失效点击新增访问/批次/临时引用: ${JSON.stringify({ before: countsBeforeInactive, after: countsAfterInactive })}`);
    check(inactiveRequests.some((item) => item.includes('/lineage')), '精确原卡失效分支应先读取了 lineage');
    check(inactiveRequests.some((item) => item.includes(`sourceId=${oldQuestion.itemId}`)), '精确原卡失效分支未核实精确来源');
    results.inactiveClick = {
      path: await evaluate<string>('window.location.pathname'),
      staleToastVisible: true,
      sameSessionActiveCounterpartId: freshApprovalId,
      exactOldSourceEmpty: true,
      lineageStillReadable: true,
      writes: inactiveWrites,
      visitCalls: inactiveVisitCalls.length,
      dbVisits: countsAfterInactive,
      pageExceptions: protocol.exceptions.length,
    };

    // 6) 无映射旧引用：先等失效提示消失，再清空本机映射并点击旧引用；安全回到 /code/attention，零 lineage 读取、零写。
    await until(() => evaluate<boolean>(`document.body.textContent.includes('通知已失效')`), (value) => !value,
      '失效提示自动消失', 8_000);
    const staleRef = coldEntry.ref;
    const requestsBeforeStale = await evaluate<number>('window.__requests.length');
    const writesBeforeStale = await evaluate<number>('window.__writes.length');
    const visitCallsBeforeStale = (await readVisitCalls()).length;
    const countsBeforeStale = await visitDbCounts();
    await evaluate(`(() => {
      localStorage.removeItem('nbot.codeAttention.notificationTargets');
      window.dispatchEvent(new CustomEvent('nbot:notification-click', {
        detail: { targetRef: ${JSON.stringify(staleRef)}, kind: 'approval' },
      }));
    })()`);
    await until(() => evaluate<boolean>(`document.body.textContent.includes('通知已失效')`), Boolean, '无映射失效提示');
    await until(() => evaluate<string>('window.location.pathname'), (value) => value === '/code/attention', '无映射失效落点');
    await delay(250);
    const staleRequests = (await evaluate<string[]>('window.__requests.slice()')).slice(requestsBeforeStale);
    const staleWrites = (await evaluate<string[]>('window.__writes.slice()')).slice(writesBeforeStale);
    const staleVisitCalls = (await readVisitCalls()).slice(visitCallsBeforeStale);
    check(staleWrites.length === 0 && staleVisitCalls.length === 0,
      `失效点击触发自动写或访问: ${JSON.stringify({ writes: staleWrites, visits: staleVisitCalls })}`);
    check(!staleRequests.some((item) => item.includes('/api/v1/code/attention/visits')),
      `无映射失效点击出现 /visits* 请求: ${JSON.stringify(staleRequests.filter((item) => item.includes('/visits')))}`);
    const countsAfterStale = await visitDbCounts();
    check(JSON.stringify(countsAfterStale) === JSON.stringify(countsBeforeStale),
      `无映射失效点击新增访问/批次/临时引用: ${JSON.stringify({ before: countsBeforeStale, after: countsAfterStale })}`);
    check(!staleRequests.some((item) => item.includes('/lineage') || item.includes('sourceId=')),
      '无映射旧引用不应读取 lineage 或精确原卡');
    check(protocol.exceptions.length === 0, `页面出现未捕获异常: ${protocol.exceptions.map((item) => item.text).join(' | ')}`);
    results.staleClick = {
      path: await evaluate<string>('window.location.pathname'),
      toastVisible: true,
      writes: staleWrites,
      visitCalls: staleVisitCalls.length,
      dbVisits: countsAfterStale,
      sourceReads: 0,
      pageExceptions: protocol.exceptions.length,
    };
    // 7) S22 第 31 轮 M2-BIZ-44：通知点击在 lineage 前同步冻结点击前水位四字段；点击后提交新来源并推送更高水位，
    //    本次访问仍使用点击前四字段 L，新事项保持未读；成功提示跟随真实自动标读结果，不再固定声称未自动标读。
    const sendApprovalEvent = async (commandText: string) => {
      worker!.send(JSON.stringify({ type: 'code.approval.requested', payload: { ...base, workerReqId: randomUUID(),
        actionType: 'terminal_exec', commandText } }));
      return await until(async () => {
        const rows = await bundle!.dbContext.query<{ approval_id: string; event_id: string }>(
          `SELECT a.id::text AS approval_id, e.id::text AS event_id
             FROM code_approvals a JOIN code_attention_events e ON e.source_id = a.id
            WHERE a.code_session_id = $1::uuid AND a.command_text = $2
            ORDER BY a.created_at DESC LIMIT 1`, [session.id, commandText]);
        return rows[0] ?? null;
      }, Boolean, `审批事项落库 ${commandText}`, 15_000) as { approval_id: string; event_id: string };
    };
    const waitMappingFor = async (itemId: string) => {
      try {
        return await until(async () => {
          const entries = await readMappings();
          return entries.find((entry) => entry.itemId === itemId) ?? null;
        }, Boolean, `通知映射 ${itemId}`, 15_000) as TargetRecord;
      } catch (error) {
        const diag = await evaluate<Record<string, unknown>>(`({
          notifications: window.__notifications.length,
          permission: window.__notifPermission,
          mappings: localStorage.getItem('nbot.codeAttention.notificationTargets'),
          path: location.pathname,
          body: (document.body.innerText || '').slice(0, 300),
          wsConnected: Boolean(window.__wsConnected),
        })`);
        throw new Error(`${error instanceof Error ? error.message : String(error)} diag=${JSON.stringify(diag)}`);
      }
    };
    const readWatermarkEvidence = () => evaluate<Array<{
      watermark: string; watermarkSignature: string; watermarkSnapshotAt: string; watermarkValidUntil: string;
    }>>('window.__s24WatermarkEvidence.slice()');
    const waitWatermarkAtLeast = async (revision: string) => await until(async () => {
      const list = await readWatermarkEvidence();
      const hits = list.filter((item) => BigInt(item.watermark) >= BigInt(revision));
      return hits.length ? hits[hits.length - 1]! : null;
    }, Boolean, `水位响应到达 ${revision}`, 15_000) as {
      watermark: string; watermarkSignature: string; watermarkSnapshotAt: string; watermarkValidUntil: string;
    };
    const waitHigherWatermark = async (lower: string) => await until(async () => {
      const list = await readWatermarkEvidence();
      const hits = list.filter((item) => BigInt(item.watermark) > BigInt(lower));
      return hits.length ? hits[hits.length - 1]! : null;
    }, Boolean, `更高水位响应到达 > ${lower}`, 15_000) as {
      watermark: string; watermarkSignature: string; watermarkSnapshotAt: string; watermarkValidUntil: string;
    };
    const resetClientObservations = () => evaluate(`(() => {
      window.__visitCalls = []; window.__writes = []; window.__requests = [];
      return true;
    })()`);
    const releaseHeldLineage = () => evaluate(`(() => {
      window.__s24HoldLineage = false;
      const held = window.__s24HeldLineage.splice(0);
      held.forEach((item) => item.release());
      return held.length;
    })()`);
    const releaseHeldExactApprovals = () => evaluate(`(() => {
      window.__s24HoldExactApprovalFrom = 0;
      const held = window.__s24HeldExactApproval.splice(0);
      held.forEach((item) => item.release());
      return held.length;
    })()`);
    const readEventReadState = async (eventId: string) => (await bundle!.dbContext.query<{ read_at: string | null }>(
      `SELECT read_at::text AS read_at FROM code_attention_events WHERE id = $1::uuid`, [eventId]))[0]?.read_at ?? null;
    const decodeWatermarkSignature = (signature: string) => {
      const part = signature.split('.')[1] ?? '';
      const normalized = part.replace(/-/g, '+').replace(/_/g, '/');
      return JSON.parse(Buffer.from(normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '='), 'base64').toString('utf8')) as {
        wm?: string; sat?: string; vu?: string; pg?: string; ep?: string;
      };
    };

    // 冷启重载会重置页面通知替身权限；新场景显式恢复授权后再投递通知。
    await evaluate(`(() => { window.__notifPermission = 'granted'; window.__notifications = []; return true; })()`);
    const hotBefore = await sendApprovalEvent('S22_R31_44_HOT_BEFORE');
    const hotMapping = await waitMappingFor(hotBefore.approval_id);
    const hotPreClick = await waitWatermarkAtLeast(hotMapping.revision ?? '0');
    await resetClientObservations();
    await evaluate(`(() => {
      window.__s24HoldLineage = true; window.__s24HeldLineage = [];
      const notification = window.__notifications.find((item) => item.tag === ${JSON.stringify(hotMapping.ref)});
      if (notification && typeof notification.onclick === 'function') { notification.onclick(); return true; }
      window.dispatchEvent(new CustomEvent('nbot:notification-click', {
        detail: { targetRef: ${JSON.stringify(hotMapping.ref)}, kind: 'approval' },
      }));
      return false;
    })()`);
    await until(() => evaluate<number>('window.__s24HeldLineage.length'), (count) => count >= 1, 'M2-BIZ-44 热态 lineage 屏障', 15_000);
    const hotAfter = await sendApprovalEvent('S22_R31_44_HOT_AFTER');
    const hotHigher = await waitHigherWatermark(hotPreClick.watermark);
    check(BigInt(hotHigher.watermark) > BigInt(hotPreClick.watermark), '热态点击后未收到更高水位');
    await releaseHeldLineage();
    await until(() => evaluate<string>('window.location.pathname'), (value) => value === '/code', 'M2-BIZ-44 热态进入 /code');
    await waitExactCardInDom('approval', hotBefore.approval_id);
    await waitVisitSettled('M2-BIZ-44 热态访问链收尾');
    // 点击后新来源在本次访问中属 ambiguous，真实结果为部分未覆盖；提示必须跟随真实自动标读结果，
    // 不得继续固定声称「仅展示原事项，未自动标为已读」。
    await waitToastDetail('部分事项未能自动标为已读');
    const hotToastText = await evaluate<string>('document.body.textContent || ""');
    check(!hotToastText.includes('仅展示原事项，未自动标为已读'), 'M2-BIZ-44 自动标读发生时成功提示仍声称未自动标为已读');
    const hotCalls = await readVisitCalls();
    const hotCreate = hotCalls.find((item) => item.method === 'POST' && item.path === '/api/v1/code/attention/visits');
    check(Boolean(hotCreate && hotCreate.status === 200), `M2-BIZ-44 热态未成功登记访问: ${JSON.stringify(hotCalls)}`);
    const hotBody = hotCreate!.body as Record<string, unknown>;
    const hotSig = decodeWatermarkSignature(String(hotBody.watermarkSignature ?? ''));
    // 同水位在点击前可被更新签发/有效期的同版签名替换（M2-ENG-48）；关键是签名载荷水位仍为点击前 L，
    // 且绝不是点击后更高水位的签名。
    check(hotBody.lowerWatermark === hotPreClick.watermark && hotSig.wm === hotPreClick.watermark &&
      hotBody.watermarkSignature !== hotHigher.watermarkSignature &&
      String(hotBody.watermarkSnapshotAt) <= String(hotHigher.watermarkSnapshotAt) &&
      String(hotBody.watermarkValidUntil) <= String(hotHigher.watermarkValidUntil),
    `M2-BIZ-44 热态访问未使用点击前水位四字段: ${JSON.stringify({
      pre: { watermark: hotPreClick.watermark, snapshotAt: hotPreClick.watermarkSnapshotAt, validUntil: hotPreClick.watermarkValidUntil },
      higher: { watermark: hotHigher.watermark, snapshotAt: hotHigher.watermarkSnapshotAt, validUntil: hotHigher.watermarkValidUntil },
      body: { lower: hotBody.lowerWatermark, sigWm: hotSig.wm, snapshotAt: hotBody.watermarkSnapshotAt,
        validUntil: hotBody.watermarkValidUntil, usesHigherSignature: hotBody.watermarkSignature === hotHigher.watermarkSignature },
    })}`);
    check((await readEventReadState(hotBefore.event_id)) !== null, 'M2-BIZ-44 热态点击前旧项应自动标读');
    check((await readEventReadState(hotAfter.event_id)) === null, 'M2-BIZ-44 热态点击后新项被误标已读');
    const hotWrites = await evaluate<string[]>('window.__writes.slice()');
    check(!hotWrites.some((item) => item.includes('/api/v1/code/attention/events')),
      `M2-BIZ-44 热态出现旧版写: ${JSON.stringify(hotWrites)}`);
    results.biz44HotBarrier = {
      preClickWatermark: hotPreClick.watermark, higherWatermark: hotHigher.watermark,
      visitBody: { lowerWatermark: hotBody.lowerWatermark, signatureWm: hotSig.wm,
        watermarkSnapshotAt: hotBody.watermarkSnapshotAt, watermarkValidUntil: hotBody.watermarkValidUntil },
      beforeRead: true, afterRead: false, toastAutoReadVisible: true,
    };

    // 8) S22 第 31 轮 M2-BIZ-44 冷启屏障：重载 /chat 后绑定水位再点击，点击后新来源 + 更高水位，访问仍用点击前四字段。
    const nonceBefore44Cold = await evaluate<string>('window.__s24LoadNonce');
    await protocol.send('Page.navigate', { url: `${webUrl}/chat` }, page);
    await until(async () => {
      try {
        return await evaluate<boolean>(`window.__s24LoadNonce !== ${JSON.stringify(nonceBefore44Cold)} && Boolean(window.__wsConnected)`);
      } catch { return false; }
    }, Boolean, 'M2-BIZ-44 冷启重载并完成 WebSocket 鉴权', 25_000);
    await until(() => evaluate<number>('window.__countsRequests'), (count) => count >= 1, 'M2-BIZ-44 冷启权限代确认请求', 15_000);
    await delay(350);
    await until(() => evaluate<boolean>('window.__visitCalls.some((item) => item.path.endsWith("/visits/capability") && item.status === 200)'),
      Boolean, 'M2-BIZ-44 冷启能力探测就绪', 15_000);
    const coldMapping44 = await waitMappingFor(hotAfter.approval_id);
    const coldPreClick44 = await waitWatermarkAtLeast(coldMapping44.revision ?? '0');
    await resetClientObservations();
    await evaluate(`window.__s24HoldLineage = true; window.__s24HeldLineage = []; true`);
    await evaluate(`window.dispatchEvent(new CustomEvent('nbot:notification-click', {
      detail: { targetRef: ${JSON.stringify(coldMapping44.ref)}, kind: 'approval' },
    }))`);
    await until(() => evaluate<number>('window.__s24HeldLineage.length'), (count) => count >= 1, 'M2-BIZ-44 冷启 lineage 屏障', 15_000);
    const coldAfter44 = await sendApprovalEvent('S22_R31_44_COLD_AFTER');
    const coldHigher44 = await waitHigherWatermark(coldPreClick44.watermark);
    check(BigInt(coldHigher44.watermark) > BigInt(coldPreClick44.watermark), '冷启点击后未收到更高水位');
    await releaseHeldLineage();
    await until(() => evaluate<string>('window.location.pathname'), (value) => value === '/code', 'M2-BIZ-44 冷启进入 /code');
    await waitExactCardInDom('approval', hotAfter.approval_id);
    await waitVisitSettled('M2-BIZ-44 冷启访问链收尾');
    const coldCalls44 = await readVisitCalls();
    const coldCreate44 = coldCalls44.find((item) => item.method === 'POST' && item.path === '/api/v1/code/attention/visits');
    check(Boolean(coldCreate44 && coldCreate44.status === 200), `M2-BIZ-44 冷启未成功登记访问: ${JSON.stringify(coldCalls44)}`);
    const coldBody44 = coldCreate44!.body as Record<string, unknown>;
    const coldSig44 = decodeWatermarkSignature(String(coldBody44.watermarkSignature ?? ''));
    check(coldBody44.lowerWatermark === coldPreClick44.watermark && coldSig44.wm === coldPreClick44.watermark &&
      coldBody44.watermarkSignature !== coldHigher44.watermarkSignature &&
      String(coldBody44.watermarkSnapshotAt) <= String(coldHigher44.watermarkSnapshotAt) &&
      String(coldBody44.watermarkValidUntil) <= String(coldHigher44.watermarkValidUntil),
    `M2-BIZ-44 冷启访问未使用点击前水位四字段: ${JSON.stringify({
      pre: { watermark: coldPreClick44.watermark, snapshotAt: coldPreClick44.watermarkSnapshotAt, validUntil: coldPreClick44.watermarkValidUntil },
      higher: { watermark: coldHigher44.watermark, snapshotAt: coldHigher44.watermarkSnapshotAt, validUntil: coldHigher44.watermarkValidUntil },
      body: { lower: coldBody44.lowerWatermark, sigWm: coldSig44.wm, snapshotAt: coldBody44.watermarkSnapshotAt,
        validUntil: coldBody44.watermarkValidUntil, usesHigherSignature: coldBody44.watermarkSignature === coldHigher44.watermarkSignature },
    })}`);
    check((await readEventReadState(hotAfter.event_id)) !== null, 'M2-BIZ-44 冷启点击前旧项应自动标读');
    check((await readEventReadState(coldAfter44.event_id)) === null, 'M2-BIZ-44 冷启点击后新项被误标已读');
    results.biz44ColdBarrier = {
      preClickWatermark: coldPreClick44.watermark, higherWatermark: coldHigher44.watermark,
      visitBody: { lowerWatermark: coldBody44.lowerWatermark, signatureWm: coldSig44.wm,
        watermarkSnapshotAt: coldBody44.watermarkSnapshotAt, watermarkValidUntil: coldBody44.watermarkValidUntil },
      beforeRead: true, afterRead: false,
    };

    // 9) S22 第 31 轮 M2-BIZ-46：首次精确查询 active，工作台第二次查询为空/历史时零最终写，安全退回 /code/attention。
    await evaluate(`(() => { window.__notifPermission = 'granted'; return true; })()`);
    const target46 = await sendApprovalEvent('S22_R31_46_TARGET');
    const mapping46 = await waitMappingFor(target46.approval_id);
    await waitWatermarkAtLeast(mapping46.revision ?? '0');
    const runSecondQueryBarrier = async (mode: 'empty' | 'history') => {
      await resetClientObservations();
      const countsBefore = await visitDbCounts();
      await evaluate(`(() => {
        window.__s24ExactApprovalQueries = 0; window.__s24HoldExactApprovalFrom = 2;
        window.__s24HeldExactApproval = []; window.__s24ExactApprovalMode = ${JSON.stringify(mode)};
        window.dispatchEvent(new CustomEvent('nbot:notification-click', {
          detail: { targetRef: ${JSON.stringify(mapping46.ref)}, kind: 'approval' },
        }));
        return true;
      })()`);
      await until(() => evaluate<number>('window.__s24HeldExactApproval.length'), (count) => count >= 1,
        `M2-BIZ-46 ${mode} 第二次精确查询屏障`, 15_000);
      const heldQueryNo = await evaluate<number>('window.__s24HeldExactApproval[0].queryNo');
      check(heldQueryNo === 2, `M2-BIZ-46 ${mode} 应挂起第二次精确查询，实际第 ${heldQueryNo} 次`);
      await releaseHeldExactApprovals();
      await until(() => evaluate<string>('window.location.pathname'), (value) => value === '/code/attention',
        `M2-BIZ-46 ${mode} 安全退回 /code/attention`, 20_000);
      await until(() => evaluate<boolean>(`document.body.textContent.includes('通知已失效')`), Boolean,
        `M2-BIZ-46 ${mode} 通知已失效提示`, 15_000);
      await delay(300);
      const calls = await readVisitCalls();
      const writes = await evaluate<string[]>('window.__writes.slice()');
      const countsAfter = await visitDbCounts();
      check(calls.length === 0, `M2-BIZ-46 ${mode} 出现 /visits* 请求: ${JSON.stringify(calls)}`);
      check(writes.length === 0, `M2-BIZ-46 ${mode} 出现写入: ${JSON.stringify(writes)}`);
      check(JSON.stringify(countsAfter) === JSON.stringify(countsBefore),
        `M2-BIZ-46 ${mode} 新增访问库记录: ${JSON.stringify({ before: countsBefore, after: countsAfter })}`);
      check((await readEventReadState(target46.event_id)) === null, `M2-BIZ-46 ${mode} 原事项被误写已读`);
      return { mode, heldQueryNo, path: '/code/attention', staleToast: true, visitCalls: 0, writes: 0, dbVisits: countsAfter };
    };
    const biz46Empty = await runSecondQueryBarrier('empty');
    await until(() => evaluate<boolean>(`document.body.textContent.includes('通知已失效')`), (value) => !value,
      'M2-BIZ-46 empty 失效提示消失', 8_000);
    const biz46History = await runSecondQueryBarrier('history');
    results.biz46SecondQueryBarrier = { empty: biz46Empty, history: biz46History };

    // 10) S22 第 32 轮 M2-BIZ-46：有效通知原卡仍活动但已读、候选为空时走真实零批次无写 closed；
    //     提示必须真实表达无变更/已读，绝不声称本次已自动标读；保留有改读的 partial 正例（第 7 步）。
    const reloadFresh = async (label: string) => {
      const nonceBefore = await evaluate<string>('window.__s24LoadNonce');
      await protocol!.send('Page.navigate', { url: `${webUrl}/chat` }, page);
      await until(async () => {
        try {
          return await evaluate<boolean>(`window.__s24LoadNonce !== ${JSON.stringify(nonceBefore)} && Boolean(window.__wsConnected)`);
        } catch { return false; }
      }, Boolean, `${label} 冷启重载并完成 WebSocket 鉴权`, 25_000);
      await until(() => evaluate<number>('window.__countsRequests'), (count) => count >= 1, `${label} 权限代确认请求`, 15_000);
      await delay(350);
      await until(() => evaluate<boolean>('window.__visitCalls.some((item) => item.path.endsWith("/visits/capability") && item.status === 200)'),
        Boolean, `${label} 能力探测就绪`, 15_000);
    };
    await reloadFresh('M2-BIZ-46 零变更');
    await evaluate(`(() => { window.__notifPermission = 'granted'; return true; })()`);
    // 把本会话全部未读候选（未忽略、未结清）经真实手动单条入口标读，确保本次访问候选为空。
    const unreadCandidates = await bundle.dbContext.query<{ id: string }>(
      `SELECT id::text AS id FROM code_attention_events
        WHERE code_session_id = $1 AND read_at IS NULL AND ignored_at IS NULL AND settled_at IS NULL ORDER BY id`,
      [session.id]);
    for (const row of unreadCandidates) {
      await call('PATCH', `/api/v1/code/attention/events/${row.id}/read`, undefined, token);
    }
    const remainingUnread = await bundle.dbContext.query<{ id: string }>(
      `SELECT id::text AS id FROM code_attention_events
        WHERE code_session_id = $1 AND read_at IS NULL AND ignored_at IS NULL AND settled_at IS NULL`,
      [session.id]);
    check(remainingUnread.length === 0, `M2-BIZ-46 预置候选应为空: ${JSON.stringify(remainingUnread)}`);
    // 新建一张仍活动但提醒已读的审批原卡，点击其有效通知应进入零变更 closed 分支。
    const target46Read = await sendApprovalEvent('S22_R32_46_READ_TARGET');
    const mapping46Read = await waitMappingFor(target46Read.approval_id);
    await waitWatermarkAtLeast(mapping46Read.revision ?? '0');
    await call('PATCH', `/api/v1/code/attention/events/${target46Read.event_id}/read`, undefined, token);
    await until(async () => (await readEventReadState(target46Read.event_id)) !== null, Boolean,
      'M2-BIZ-46 目标事项手动标读落库', 15_000);
    const auditBeforeZero = await loadVisitAuditRows();
    const countsBeforeZero = await visitDbCounts();
    const writesBeforeZero = await evaluate<number>('window.__writes.length');
    await evaluate(`window.dispatchEvent(new CustomEvent('nbot:notification-click', {
      detail: { targetRef: ${JSON.stringify(mapping46Read.ref)}, kind: 'approval' },
    }))`);
    await until(() => evaluate<string>('window.location.pathname'), (value) => value === '/code', 'M2-BIZ-46 零变更点击进入 /code');
    await waitExactCardInDom('approval', target46Read.approval_id);
    await waitVisitSettled('M2-BIZ-46 零变更访问链收尾');
    await waitToastDetail('当前无未读变更，无需重复标记');
    await delay(200);
    const zeroToastText = await evaluate<string>('document.body.textContent || ""');
    check(!zeroToastText.includes('已自动核对并标记已读'), 'M2-BIZ-46 零变更通知提示仍声称已标记已读');
    const zeroWrites = (await evaluate<string[]>('window.__writes.slice()')).slice(writesBeforeZero);
    check(!zeroWrites.some((item) => item.includes('/api/v1/code/attention/events') || item.includes('/visits/read')),
      `M2-BIZ-46 零变更通知出现写请求: ${JSON.stringify(zeroWrites)}`);
    const zeroVisit = await auditValidNotificationVisit({ label: 'M2-BIZ-46 零变更通知', expectedBatchItems: 0 });
    check(zeroVisit.changedCount === 0 && zeroVisit.batchCount === 0,
      `M2-BIZ-46 零变更通知不应产生批次或改读: ${JSON.stringify(zeroVisit)}`);
    const auditAfterZero = await loadVisitAuditRows();
    check(JSON.stringify(auditAfterZero.events.map((e) => [e.id, e.read_at, e.ignored_at, e.settled_at])) ===
      JSON.stringify(auditBeforeZero.events.map((e) => [e.id, e.read_at, e.ignored_at, e.settled_at])),
      'M2-BIZ-46 零变更通知改变了库内读态/忽略/结清状态');
    const countsAfterZero = await visitDbCounts();
    check(countsAfterZero.visits === countsBeforeZero.visits + 1 &&
      countsAfterZero.batches === countsBeforeZero.batches && countsAfterZero.chunks === countsBeforeZero.chunks &&
      countsAfterZero.items === countsBeforeZero.items && countsAfterZero.candidates === countsBeforeZero.candidates,
      `M2-BIZ-46 零变更通知只应新增 1 条访问且零批次: ${JSON.stringify({ before: countsBeforeZero, after: countsAfterZero })}`);
    results.biz46NoChange = {
      path: await evaluate<string>('window.location.pathname'),
      toastNoChange: true, claimsMarkedRead: false,
      visit: zeroVisit, writes: zeroWrites, dbVisits: countsAfterZero,
    };

    // 11) S22 第 32 轮 M2-BIZ-48：当前绑定有效且持有有效签名水位、但 intake 已过期且无在途探测时，
    //     点击无映射/已失效通知必须先完成校验，全程零 /visits*（含 GET /visits/capability），安全退回 /code/attention。
    await reloadFresh('M2-BIZ-48 过期 intake');
    await evaluate(`(() => { window.__notifPermission = 'granted'; return true; })()`);
    const capabilityEvidence = await until(() => evaluate<{ intakeExpiresAt: string } | null>('window.__s24LastCapability || null'),
      Boolean, 'M2-BIZ-48 能力响应记录', 10_000) as { intakeExpiresAt: string };
    const latestWatermark = await until(async () => {
      const list = await readWatermarkEvidence();
      return list.length ? list[list.length - 1]! : null;
    }, Boolean, 'M2-BIZ-48 签名水位证据', 10_000) as { watermarkValidUntil: string };
    const realNow48 = Date.now();
    check(Date.parse(capabilityEvidence.intakeExpiresAt) - 5_000 <= realNow48 + 125_000,
      `M2-BIZ-48 预置：缓存 intake 应在 +125s 时过期: ${JSON.stringify(capabilityEvidence)}`);
    check(Date.parse(latestWatermark.watermarkValidUntil) > realNow48 + 125_000,
      `M2-BIZ-48 预置：签名水位应在 +125s 后仍有效: ${JSON.stringify(latestWatermark)}`);
    const clickWithExpiredIntake = (targetRef: string, kind: string) => evaluate(`(() => {
      const realNow = Date.now;
      Date.now = () => realNow() + 125000;
      try {
        window.dispatchEvent(new CustomEvent('nbot:notification-click', {
          detail: { targetRef: ${JSON.stringify(targetRef)}, kind: ${JSON.stringify(kind)} },
        }));
      } finally { Date.now = realNow; }
      return true;
    })()`);
    const runExpiredInvalidClick = async (label: string, targetRef: string, kind: string, expectVerificationRead: boolean) => {
      const requestsBefore = await evaluate<number>('window.__requests.length');
      const writesBefore = await evaluate<number>('window.__writes.length');
      const visitCallsBefore = (await readVisitCalls()).length;
      const auditBefore = await loadVisitAuditRows();
      const countsBefore = await visitDbCounts();
      await clickWithExpiredIntake(targetRef, kind);
      await until(() => evaluate<string>('window.location.pathname'), (value) => value === '/code/attention',
        `${label} 安全退回 /code/attention`, 20_000);
      await until(() => evaluate<boolean>(`document.body.textContent.includes('通知已失效')`), Boolean,
        `${label} 通知已失效提示`, 15_000);
      await delay(300);
      const requests = (await evaluate<string[]>('window.__requests.slice()')).slice(requestsBefore);
      const writes = (await evaluate<string[]>('window.__writes.slice()')).slice(writesBefore);
      const visitCalls = (await readVisitCalls()).slice(visitCallsBefore);
      check(visitCalls.length === 0, `${label} 出现 /visits* 请求: ${JSON.stringify(visitCalls)}`);
      check(!requests.some((item) => item.includes('/api/v1/code/attention/visits')),
        `${label} 出现 /visits* 网络请求: ${JSON.stringify(requests.filter((item) => item.includes('/visits')))}`);
      check(writes.length === 0, `${label} 出现写请求: ${JSON.stringify(writes)}`);
      const auditAfter = await loadVisitAuditRows();
      check(JSON.stringify(auditAfter.events.map((e) => [e.id, e.read_at, e.ignored_at, e.settled_at])) ===
        JSON.stringify(auditBefore.events.map((e) => [e.id, e.read_at, e.ignored_at, e.settled_at])),
        `${label} 改变了库内事项状态`);
      const countsAfter = await visitDbCounts();
      check(JSON.stringify(countsAfter) === JSON.stringify(countsBefore), `${label} 新增访问/批次/临时引用`);
      check(requests.some((item) => item.includes('/lineage')) === expectVerificationRead,
        `${label} lineage 读取不符合预期: ${JSON.stringify(requests)}`);
      check(requests.some((item) => item.includes('sourceId=')) === expectVerificationRead,
        `${label} 精确原卡读取不符合预期: ${JSON.stringify(requests)}`);
      await until(() => evaluate<boolean>(`document.body.textContent.includes('通知已失效')`), (value) => !value,
        `${label} 失效提示消失`, 8_000);
      return { label, path: '/code/attention', staleToast: true, visitCalls: 0, writes: 0,
        requestCount: requests.length, dbVisits: countsAfter };
    };
    const biz48Unmapped = await runExpiredInvalidClick('M2-BIZ-48 无映射', 'nt_s22r32_unmapped_00000001', 'approval', false);
    // 已失效：新建有效审批与映射后把切点推到当前时刻，原卡变历史/不可见，再以过期 intake 点击其通知。
    const target48 = await sendApprovalEvent('S22_R32_48_INACTIVE_TARGET');
    const mapping48 = await waitMappingFor(target48.approval_id);
    await waitWatermarkAtLeast(mapping48.revision ?? '0');
    await bundle.dbContext.query(`UPDATE code_sessions SET attention_archived_through_at = clock_timestamp() WHERE id = $1`, [session.id]);
    await delay(250);
    const biz48Inactive = await runExpiredInvalidClick('M2-BIZ-48 已失效', mapping48.ref, 'approval', true);
    results.biz48ExpiredIntake = {
      unmapped: biz48Unmapped, inactive: biz48Inactive,
      capabilityIntakeExpiresAt: capabilityEvidence.intakeExpiresAt,
      watermarkValidUntil: latestWatermark.watermarkValidUntil,
    };

    results.boundaries = '真实 Fastify Hub、隔离 PostgreSQL 16.13、真实 HTTP/WS 与无头 Chrome；通知与权限为浏览器替身；未验 Tauri/Android 真机、系统锁屏权限弹窗与通知冷起自动标读（留 S22/S26）';
    await writeFile(path.join(evidenceDir, 'browser-results.json'), `${JSON.stringify(results, null, 2)}\n`, 'utf8');
    console.log(JSON.stringify(results));
  } catch (error) {
    failure = error;
    await writeFile(path.join(evidenceDir, 'browser-failure.txt'),
      `${error instanceof Error ? error.stack ?? error.message : String(error)}\n`, 'utf8').catch(() => undefined);
  } finally {
    protocol?.close();
    // 先停浏览器释放页面到 Hub 的 WebSocket，再逐个限时关闭服务端资源；每个动作显式记录 closed / timeout / failed，
    // 任一失败只记录错误，继续完成其余资源清理。
    try { chromeStopped = await stopChrome(chrome); } catch (error) { cleanupErrors.push(`chrome stop: ${String(error)}`); }
    if (!chromeStopped) cleanupErrors.push('chrome stop: process still running');
    const resourceClose: Record<string, TimedCloseResult> = {};
    resourceClose.worker = await runBoundedClose('worker', () => {
      try { worker?.terminate(); } catch { /* ignore */ }
    });
    resourceClose.vite = await runBoundedClose('vite', () => vite?.close());
    resourceClose.hub = await runBoundedClose('hub', () => bundle?.close());
    for (const [name, result] of Object.entries(resourceClose)) {
      if (!result.ok) cleanupErrors.push(`${name} close: ${result.status}${result.error ? ` (${result.error})` : ''}`);
    }
    let databaseDropped = false;
    if (databaseName && adminUrl) {
      try {
        await dropScenarioDatabase(adminUrl, databaseName);
        databaseDropped = true;
      } catch (error) {
        cleanupErrors.push(`database drop: ${String(error)}`);
      }
    }
    const tempCleanup = await removeTempRoot(tempRoot);
    if (!tempCleanup.removed) cleanupErrors.push(`temp cleanup: ${tempCleanup.error ?? 'unknown'}`);
    const cleanup = {
      ok: cleanupErrors.length === 0,
      errors: cleanupErrors,
      resourceClose,
      injectedCloseStall: requestedStuck,
      tempRootRemoved: tempCleanup.removed,
      databaseDropped,
      chromeStopped,
    };
    await writeFile(path.join(evidenceDir, 'cleanup.json'), `${JSON.stringify(cleanup, null, 2)}\n`, 'utf8').catch(() => undefined);
    if (!failure && cleanupErrors.length) failure = new Error(`清理失败: ${cleanupErrors.join('; ')}`);
    if (failure) console.error('S24_CLEANUP_OR_RUN_FAILED', JSON.stringify(cleanup));
  }
  if (failure) throw failure;
}

main().then(
  () => process.exit(0),
  (error) => {
    console.error(error instanceof Error ? error.stack ?? error.message : String(error));
    process.exit(1);
  },
);
