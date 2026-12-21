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
    window.__requestedFrames = 0;
    window.__wsConnected = false;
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
      return originalFetch(...args);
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
      const frame = JSON.parse(raw.toString()) as { reqId?: string; method?: string };
      if (frame.reqId && frame.method && worker?.readyState === WebSocket.OPEN) {
        worker.send(JSON.stringify({ type: 'rpc.response', reqId: frame.reqId, ok: true, data: {} }));
      }
    });
    worker.send(JSON.stringify({
      type: 'worker.hello',
      payload: {
        installId: randomUUID(),
        nodeKey: 's24-test-worker',
        agents: { codex: { ready: true } },
        dispatchProtocol: 1,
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

    // 3) 有效点击（热态）：精确来源 active 分类与 DOM 实际渲染被点中的原卡后才提示成功，零自动写。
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
    const validWrites = await evaluate<string[]>('window.__writes.slice()');
    const validRequests = await evaluate<string[]>('window.__requests.slice()');
    check(validWrites.length === 0, `有效点击触发自动写: ${validWrites.join(', ')}`);
    check(validRequests.some((item) => item.includes('/lineage')), '有效点击未读取原会话 lineage');
    check(validRequests.some((item) => item.includes('/api/v1/code/approvals') && item.includes(`sourceId=${hotClickTarget.itemId}`)),
      '有效点击未按原事项 ID 读取精确原审批');
    results.validClick = {
      path: await evaluate<string>('window.location.pathname'),
      kind: hotClickTarget.kind,
      itemIdRenderedInDom: true,
      successToastVisible: true,
      writes: validWrites,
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
    await evaluate(`window.dispatchEvent(new CustomEvent('nbot:notification-click', {
      detail: { targetRef: ${JSON.stringify(coldEntry.ref)}, kind: ${JSON.stringify(coldEntry.kind)} },
    }))`);
    await until(() => evaluate<string>('window.location.pathname'), (value) => value === '/code', '冷启点击进入 /code');
    await until(() => evaluate<boolean>(`document.body.textContent.includes('已打开待处理事项')`), Boolean, '冷启点击成功提示');
    await waitExactCardInDom(coldEntry.kind, coldEntry.itemId);
    await delay(300);
    const coldWrites = await evaluate<string[]>('window.__writes.slice()');
    const coldRequests = await evaluate<string[]>('window.__requests.slice()');
    check(coldWrites.length === 0, `冷启点击触发自动写: ${coldWrites.join(', ')}`);
    check(coldRequests.some((item) => item.includes('/lineage')), '冷启点击未读取 lineage');
    check(coldRequests.some((item) => item.includes(`sourceId=${coldEntry.itemId}`)), '冷启点击未读取精确原卡');
    results.coldStart = {
      mappingsPreserved: mappingsAfterReload.length,
      clickedKind: coldEntry.kind,
      path: await evaluate<string>('window.location.pathname'),
      itemIdRenderedInDom: true,
      successToastVisible: true,
      writes: coldWrites,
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
    await evaluate(`window.dispatchEvent(new CustomEvent('nbot:notification-click', {
      detail: { targetRef: ${JSON.stringify(oldQuestion.ref)}, kind: 'question' },
    }))`);
    await until(() => evaluate<string>('window.location.pathname'), (value) => value === '/code/attention',
      '精确原卡失效时安全退回 /code/attention');
    await until(() => evaluate<boolean>(`document.body.textContent.includes('通知已失效')`), Boolean, '精确原卡失效中文提示');
    await delay(350);
    const inactiveRequests = (await evaluate<string[]>('window.__requests.slice()')).slice(requestsBeforeInactive);
    const inactiveWrites = await evaluate<string[]>('window.__writes.slice()');
    check(inactiveWrites.length === 0, `精确原卡失效点击触发自动写: ${inactiveWrites.join(', ')}`);
    check(inactiveRequests.some((item) => item.includes('/lineage')), '精确原卡失效分支应先读取了 lineage');
    check(inactiveRequests.some((item) => item.includes(`sourceId=${oldQuestion.itemId}`)), '精确原卡失效分支未核实精确来源');
    results.inactiveClick = {
      path: await evaluate<string>('window.location.pathname'),
      staleToastVisible: true,
      sameSessionActiveCounterpartId: freshApprovalId,
      exactOldSourceEmpty: true,
      lineageStillReadable: true,
      writes: inactiveWrites,
      pageExceptions: protocol.exceptions.length,
    };

    // 6) 无映射旧引用：先等失效提示消失，再清空本机映射并点击旧引用；安全回到 /code/attention，零 lineage 读取、零写。
    await until(() => evaluate<boolean>(`document.body.textContent.includes('通知已失效')`), (value) => !value,
      '失效提示自动消失', 8_000);
    const staleRef = coldEntry.ref;
    const requestsBeforeStale = await evaluate<number>('window.__requests.length');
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
    const staleWrites = await evaluate<string[]>('window.__writes.slice()');
    check(staleWrites.length === 0, `失效点击触发自动写: ${staleWrites.join(', ')}`);
    check(!staleRequests.some((item) => item.includes('/lineage') || item.includes('sourceId=')),
      '无映射旧引用不应读取 lineage 或精确原卡');
    check(protocol.exceptions.length === 0, `页面出现未捕获异常: ${protocol.exceptions.map((item) => item.text).join(' | ')}`);
    results.staleClick = {
      path: await evaluate<string>('window.location.pathname'),
      toastVisible: true,
      writes: staleWrites,
      sourceReads: 0,
      pageExceptions: protocol.exceptions.length,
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
