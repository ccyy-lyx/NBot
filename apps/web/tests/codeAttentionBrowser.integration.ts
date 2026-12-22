/**
 * S22 本机隔离浏览器联测：真实 Web、Fastify Hub、HTTP、WebSocket、隔离 PostgreSQL 16.13 与 Chrome；Worker 为协议替身。
 * 覆盖新版单条手动标读（S19）、点击冻结 L/U/K 与 visits/k-chunks/batches/accept/visits/read 因果链（S20）、
 * 点击后新项不标读、旧批次部分覆盖提示、真实旧 read 固定 422 负例与真实撤权/家人 403。
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import WebSocket from 'ws';
import { createServer as createViteServer, type Plugin, type ViteDevServer } from 'vite';

type Frame = { id?: number; sessionId?: string; method?: string; params?: Record<string, unknown>; result?: unknown; error?: { message: string } };
type Trace = { page: string; kind: string; tag: string; browserAt: number; at: number };
type AuthData = { user: { id: string }; accessToken: string; refreshToken: string };
type AttentionData = { revision: string; counts: { pendingCount: number };
  pending: Array<{ id: string; kind: string; sourceId: string; readAt: string | null }> };
type AppBundle = {
  app: { listen: (options: { host: string; port: number }) => Promise<string> };
  workerHub: { isQueueDispatchReady: () => boolean };
  dbContext: { query: <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]> };
  close: () => Promise<void>;
};
type TimedCloseResult = { ok: boolean; timedOut: boolean; error: string | null };

const PG_CONNECT_TIMEOUT_MS = 5_000;
const PG_STATEMENT_TIMEOUT_MS = 10_000;
const PG_QUERY_TIMEOUT_MS = 12_000;
const PG_CLOSE_TIMEOUT_MS = 5_000;
const RESOURCE_CLOSE_TIMEOUT_MS = 15_000;
const CHROME_GRACEFUL_EXIT_WAIT_MS = 5_000;

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

/** 跨端计时主流程和延迟负例共用同一五秒判定。 */
function checkSyncWithinFiveSeconds(elapsed: number[], label: string) {
  check(elapsed.every((ms) => ms <= 5_000), `${label} 对端显示超过五秒`);
}

async function until<T>(read: () => Promise<T> | T, accept: (value: T) => boolean, label: string, timeout = 20_000): Promise<T> {
  const started = performance.now();
  do {
    const result = await read();
    if (accept(result)) return result;
    await delay(80);
  } while (performance.now() - started < timeout);
  throw new Error(`等待 ${label} 超时`);
}

/** 只解码访问令牌载荷用于核对上下文；绝不打印或落盘令牌原文。 */
function decodeTokenClaims(token: string): { sub?: string; role?: string; tv?: number; sid?: string; ep?: string } {
  const part = token.split('.')[1] ?? '';
  const normalized = part.replace(/-/g, '+').replace(/_/g, '/');
  return JSON.parse(Buffer.from(normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '='), 'base64').toString('utf8'));
}

/* ------------------------------ 隔离 PG16.13 场景库与清理 ------------------------------ */

async function withAdminClient<T>(adminUrl: string, work: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({
    connectionString: adminUrl,
    connectionTimeoutMillis: PG_CONNECT_TIMEOUT_MS,
    statement_timeout: PG_STATEMENT_TIMEOUT_MS,
    query_timeout: PG_QUERY_TIMEOUT_MS,
  });
  const asyncErrors: string[] = [];
  client.on('error', (error: Error) => { asyncErrors.push(String(error)); });
  await client.connect();
  let result: T | undefined;
  let workError: Error | null = null;
  try {
    result = await work(client);
  } catch (error) {
    workError = error instanceof Error ? error : new Error(String(error));
  }
  try {
    await Promise.race([
      client.end(),
      delay(PG_CLOSE_TIMEOUT_MS).then(() => { throw new Error('pg client end timed out'); }),
    ]);
  } catch {
    try {
      const stream = (client as unknown as { connection?: { stream?: { destroy?: () => void } } }).connection?.stream;
      stream?.destroy?.();
    } catch { /* ignore */ }
  }
  if (asyncErrors.length > 0) throw new Error(`pg client async error: ${asyncErrors.join('; ')}`);
  if (workError) throw workError;
  return result as T;
}

async function createScenarioDatabase(adminUrl: string, label: string): Promise<{ url: string; name: string }> {
  const parsed = new URL(adminUrl);
  check(['postgres:', 'postgresql:'].includes(parsed.protocol) && ['127.0.0.1', '[::1]'].includes(parsed.hostname),
    '仅允许隔离回环 PostgreSQL 集群');
  const name = `s22_${label}_${randomUUID().replaceAll('-', '').slice(0, 10)}`;
  await withAdminClient(adminUrl, async (client) => { await client.query(`CREATE DATABASE ${name}`); });
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  return { url: url.toString(), name };
}

async function dropScenarioDatabase(adminUrl: string, name: string): Promise<boolean> {
  return withAdminClient(adminUrl, async (client) => {
    const existing = await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [name]);
    if ((existing.rowCount ?? 0) > 0) {
      await client.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      const again = await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [name]);
      return (again.rowCount ?? 0) === 0;
    }
    return true;
  });
}

async function runBoundedClose(label: string, work: () => unknown, timeoutMs = RESOURCE_CLOSE_TIMEOUT_MS): Promise<TimedCloseResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const settled = Promise.resolve().then(work).then(
      () => ({ kind: 'ok' as const }),
      (error) => ({ kind: 'error' as const, error }),
    );
    const result = await Promise.race([
      settled,
      new Promise<{ kind: 'timeout' }>((resolve) => { timer = setTimeout(() => resolve({ kind: 'timeout' }), timeoutMs); }),
    ]);
    if (result.kind === 'timeout') return { ok: false, timedOut: true, error: `${label} close timed out after ${timeoutMs}ms` };
    if (result.kind === 'error') {
      return { ok: false, timedOut: false, error: `${label} close failed: ${result.error instanceof Error ? result.error.message : String(result.error)}` };
    }
    return { ok: true, timedOut: false, error: null };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function stopOwnedChrome(proc: ChildProcess): Promise<{
  pid: number | null; exited: boolean; code: number | null; signal: string | null; forced: boolean;
}> {
  const pid = proc.pid ?? null;
  const exitedNow = () => proc.exitCode !== null || proc.signalCode !== null;
  let forced = false;
  if (!exitedNow()) {
    const exited = once(proc, 'exit').then(() => true);
    let natural = await Promise.race([exited, delay(CHROME_GRACEFUL_EXIT_WAIT_MS).then(() => false)]);
    if (!natural && !exitedNow()) {
      forced = true;
      try { proc.kill(); } catch { /* ignore */ }
      natural = await Promise.race([exited, delay(2_000).then(() => false)]);
      if (!natural && !exitedNow()) {
        try { proc.kill('SIGKILL'); } catch { /* ignore */ }
        await Promise.race([exited, delay(2_000).then(() => false)]);
      }
    }
  }
  return { pid, exited: exitedNow(), code: proc.exitCode, signal: proc.signalCode, forced };
}

async function removeAndVerify(target: string): Promise<{ removed: boolean; lastError: string | null }> {
  if (!target) return { removed: true, lastError: null };
  let lastError: string | null = null;
  for (let attempt = 0; attempt < 12; attempt += 1) {
    try { await rm(target, { recursive: true, force: true }); } catch (error) { lastError = `rm: ${String(error)}`; }
    try {
      await access(target);
      lastError = 'path still exists after rm';
      await delay(250);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') return { removed: true, lastError: null };
      lastError = `access ${code ?? 'unknown'}: ${String(error)}`;
      await delay(250);
    }
  }
  return { removed: false, lastError };
}

class BrowserProtocol {
  private next = 0;
  private pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  public readonly traces: Trace[] = [];
  private constructor(private readonly socket: WebSocket) {
    socket.on('message', (data) => {
      const frame = JSON.parse(data.toString()) as Frame;
      if (frame.id) {
        const call = this.pending.get(frame.id);
        if (!call) return;
        this.pending.delete(frame.id);
        if (frame.error) call.reject(new Error(frame.error.message));
        else call.resolve(frame.result);
      } else if (frame.method === 'Runtime.bindingCalled' && frame.params?.name === '__nbotTrace') {
        const trace = JSON.parse(String(frame.params.payload)) as Omit<Trace, 'at'>;
        this.traces.push({ ...trace, at: performance.now() });
      }
    });
  }

  public static async connect(endpoint: string) {
    const socket = new WebSocket(endpoint);
    await once(socket, 'open');
    return new BrowserProtocol(socket);
  }

  public async send<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<T> {
    const id = ++this.next;
    const response = new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: (value) => resolve(value as T), reject });
    });
    this.socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    return response;
  }

  public close() { this.socket.close(); }
}

/** 页面注入：IndexedDB 预置真实登录、网络/WS 观测、协议链路计数与受控屏障。绝不记录令牌。 */
function injectionFor(name: string): string {
  return `(() => {
    const pageName = ${JSON.stringify(name)};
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
    window.__s22SeedSession = async (apiBase, auth) => {
      const db = await openAuthDb();
      const iso = new Date().toISOString();
      const instance = (typeof crypto !== 'undefined' && crypto.randomUUID) ? crypto.randomUUID() : 'seed-' + Math.random().toString(16).slice(2);
      const claims = decodeToken(auth.accessToken) || { sid: null, ep: null };
      const record = { id: JSON.stringify([apiBase, instance]), apiBase, loginInstanceId: instance, credentialRevision: 1,
        accessToken: auth.accessToken, refreshToken: auth.refreshToken, user: auth.user,
        sid: claims.sid, dataEpoch: claims.ep, createdAt: iso, updatedAt: iso };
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
      return { apiBase, loginInstanceId: instance, credentialRevision: 1 };
    };
    window.__nbotSockets = [];
    const OriginalWebSocket = window.WebSocket;
    window.WebSocket = class extends OriginalWebSocket {
      constructor(url, protocols) { super(url, protocols); if (String(url).includes('/ws/client')) window.__nbotSockets.push(this); }
    };
    const original = window.fetch.bind(window);
    window.__delayAttention = 0; window.__failAttention = false; window.__captureWrite = '';
    window.__attentionGets = 0; window.__writes = 0;
    window.__legacyReadAttempts = []; window.__readCalls = []; window.__visitCalls = [];
    window.__holdVisitCreate = false; window.__visitCreateStarted = false; window.__releaseVisitCreate = null;
    window.__holdVisitClose = false; window.__visitCloseStarted = false; window.__releaseVisitClose = null;
    window.__holdVisitCreateAfter = false; window.__visitCreateAfterStarted = false; window.__releaseVisitCreateAfter = null;
    window.__holdVisitStatus = false; window.__visitStatusStarted = false; window.__releaseVisitStatus = null;
    window.__failVisitKChunks = false;
    window.fetch = async (...args) => {
      const url = String(args[0]); const method = String(args[1]?.method || 'GET').toUpperCase();
      const path = url.split('?')[0];
      if (method === 'GET' && url.includes('/code/attention')) window.__attentionGets += 1;
      if (method === 'PATCH' && url.includes('/code/attention/')) window.__writes += 1;
      if (method === 'PATCH' && path.endsWith('/code/attention/events')) {
        let body = null;
        try { body = JSON.parse(String(args[1]?.body || '{}')); } catch { body = null; }
        if (body && body.action === 'read') window.__legacyReadAttempts.push({ path, ids: Array.isArray(body.ids) ? body.ids : [] });
      }
      if (method === 'PATCH' && /\\/code\\/attention\\/events\\/[^/]+\\/read$/.test(path)) window.__readCalls.push(path);
      if (path.includes('/code/attention/visits')) window.__visitCalls.push({ method, path });
      if (method === 'POST' && path.endsWith('/code/attention/visits') && window.__holdVisitCreate) {
        const frozen = JSON.parse(String(args[1]?.body || '{}'));
        window.__visitCreateBody = {
          lowerWatermark: frozen.lowerWatermark ?? null, candidateCount: frozen.candidateCount ?? null,
          candidateChunkCount: frozen.candidateChunkCount ?? null,
          selectedIdCount: Array.isArray(frozen.selectedIds) ? frozen.selectedIds.length : null,
          hasSignature: typeof frozen.watermarkSignature === 'string' && frozen.watermarkSignature.length > 0,
          hasIntake: typeof frozen.intake === 'string' && frozen.intake.length >= 32,
          entrySeq: frozen.entrySeq ?? null,
        };
        window.__holdVisitCreate = false;
        window.__visitCreateStarted = true;
        await new Promise((resolve) => { window.__releaseVisitCreate = resolve; });
        window.__releaseVisitCreate = null;
      }
      if (method === 'POST' && path.endsWith('/code/attention/visits/close') && window.__holdVisitClose) {
        window.__holdVisitClose = false;
        window.__visitCloseStarted = true;
        await new Promise((resolve) => { window.__releaseVisitClose = resolve; });
        window.__releaseVisitClose = null;
      }
      if (method === 'POST' && path.endsWith('/code/attention/visits/k-chunks') && window.__failVisitKChunks) {
        return new Response(JSON.stringify({ ok: false, error: { code: 'INTERNAL_ERROR', message: 'k-chunks failed', userMessage: '分块提交失败' } }),
          { status: 500, headers: { 'content-type': 'application/json' } });
      }
      if (method === 'POST' && path.endsWith('/code/attention/visits') && window.__holdVisitCreateAfter) {
        window.__holdVisitCreateAfter = false;
        const heldCreateResponse = await original(...args);
        window.__visitCreateAfterStarted = true;
        await new Promise((resolve) => { window.__releaseVisitCreateAfter = resolve; });
        window.__releaseVisitCreateAfter = null;
        return heldCreateResponse;
      }
      if (method === 'POST' && path.endsWith('/code/attention/visits/status') && window.__holdVisitStatus) {
        window.__holdVisitStatus = false;
        window.__visitStatusStarted = true;
        await new Promise((resolve) => { window.__releaseVisitStatus = resolve; });
        window.__releaseVisitStatus = null;
      }
      if (window.__failAttention && method === 'GET' && url.includes('/code/attention/counts')) {
        window.__failAttention = false;
        return new Response(JSON.stringify({ ok: false, error: { code: 'INTERNAL_ERROR', message: 'test', userMessage: '测试故障' } }),
          { status: 500, headers: { 'content-type': 'application/json' } });
      }
      const response = await original(...args);
      if (method === 'GET' && url.includes('/code/attention') && url.includes('view=') && response.ok) {
        try {
          const proofHeader = response.headers.get('x-nbot-page-proof');
          const payload = await response.clone().json();
          const view = new URL(url, location.origin).searchParams.get('view') || 'unknown';
          window.__lastProofSeen = window.__lastProofSeen || {};
          window.__lastProofSeen[view] = {
            hasProof: Boolean(proofHeader && proofHeader.trim()),
            revision: payload && payload.data ? payload.data.revision : null,
            count: payload && payload.data && Array.isArray(payload.data[view]) ? payload.data[view].length : null,
          };
        } catch { /* 诊断观测失败不影响真实响应 */ }
      }
      if (method === 'GET' && url.includes('/code/attention') && window.__delayAttention) {
        await new Promise((resolve) => setTimeout(resolve, window.__delayAttention));
      }
      if (window.__captureWrite && response.ok && ((method === 'PATCH' && url.includes('/code/attention/')) ||
          (method === 'POST' && (url.includes('/decision') || url.includes('/answer'))))) {
        await response.clone().json();
        window.__nbotTrace(JSON.stringify({ page: pageName, kind: 'confirm', tag: window.__captureWrite,
          browserAt: performance.timeOrigin + performance.now() }));
        window.__captureWrite = '';
      }
      return response;
    };
    window.__watchText = (tag, text) => {
      const inspect = () => {
        const dialog = document.querySelector('dialog[aria-label="需要你"]');
        if (dialog && dialog.textContent && dialog.textContent.includes(text)) {
          observer.disconnect();
          window.__nbotTrace(JSON.stringify({ page: pageName, kind: 'dom', tag,
            browserAt: performance.timeOrigin + performance.now() }));
        }
      };
      const observer = new MutationObserver(inspect);
      observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
      inspect();
    };
  })();`;
}

async function main() {
  const tempParent = process.env.NBOT_M2_BROWSER_TEMP;
  const evidence = process.env.NBOT_M2_BROWSER_EVIDENCE;
  const evidenceLabel = process.env.NBOT_M2_BROWSER_LABEL ?? 'browser-final';
  const adminUrl = process.env.NBOT_S22_ADMIN_DATABASE_URL ?? process.env.NBOT_DISPATCH_TEST_POSTGRES_URL;
  check(tempParent && evidence, '必须提供本轮专用临时目录和证据目录');
  check(adminUrl, '必须提供隔离 PostgreSQL 16.13 管理连接（NBOT_DISPATCH_TEST_POSTGRES_URL 或 NBOT_S22_ADMIN_DATABASE_URL）');
  check(/^[a-z0-9-]+$/.test(evidenceLabel), '证据名称格式无效');
  const parent = await realpath(tempParent);
  await mkdir(evidence, { recursive: true });
  const evidenceDir = await realpath(evidence);
  const runDir = await mkdtemp(path.join(parent, 'browser-run-'));
  const chromeDir = path.join(runDir, 'chrome');
  const home = path.join(runDir, 'home');
  const projectPath = path.join(runDir, 'project');
  await Promise.all([mkdir(chromeDir), mkdir(home), mkdir(projectPath)]);
  process.env.NBOT_HOME = home;
  let bundle: AppBundle | undefined;
  let vite: ViteDevServer | undefined;
  let chrome: ChildProcess | undefined;
  let worker: WebSocket | undefined;
  let protocol: BrowserProtocol | undefined;
  const scenarioDatabases: string[] = [];
  const cleanupFailures: string[] = [];
  const cleanupWarnings: string[] = [];
  let runError: unknown = null;
  let cleanupOk = false;
  const results: Record<string, unknown> = {
    chain: '真实 Web/Hub、HTTP、WebSocket、隔离 PG16.13、Chrome；Worker 协议替身；运行态由隔离数据库夹具建立',
  };
  try {
    // 动态载入 Hub 供联测，避免前端 TypeScript 项目把服务端按浏览器库重新编译。
    const serverModule = pathToFileURL(path.resolve('apps/server/src/app.ts')).href;
    const { createApp } = await import(serverModule) as { createApp: (options: object) => Promise<AppBundle> };
    const database = await createScenarioDatabase(adminUrl, 'browser');
    scenarioDatabases.push(database.name);
    const workerToken = randomUUID();
    bundle = await createApp({ databaseUrl: database.url, jwtSecret: randomUUID(),
      workerToken, masterKey: 'nbot-s22-master-key-32bytes-safe!!', backupKey: 'nbot-s22-backup-enc-key-32bytes!!',
      logger: false, enableBackupScheduler: false, workerGraceMs: 60 });
    // 收尾 DROP DATABASE (FORCE) 会中断应用连接池的空闲连接；挂上 Pool 错误监听避免未处理 error 事件终止清理与落盘。
    const bundlePool = ((bundle.dbContext as unknown as {
      db?: { $client?: { on?: (event: string, listener: (...args: unknown[]) => void) => unknown } };
    }).db)?.$client;
    if (bundlePool?.on) bundlePool.on('error', () => undefined);
    const hubUrl = await bundle.app.listen({ host: '127.0.0.1', port: 0 });
    const call = async <T = unknown>(method: string, url: string, body?: object, token?: string): Promise<T> => {
      const response = await fetch(`${hubUrl}${url}`, { method, headers: { 'content-type': 'application/json',
        connection: 'close', 'x-nbot-attention-protocol': '1',
        ...(token ? { authorization: `Bearer ${token}` } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
      const data = await response.json() as { ok: boolean; data?: T };
      check(response.ok && data.ok, `隔离 Hub ${method} ${url.split('?')[0]} 返回 ${response.status}`);
      return data.data as T;
    };
    const owner = await call<AuthData>('POST', '/api/v1/auth/setup-owner', { username: 'test_owner', displayName: '测试主人', password: `Test-${randomUUID()}` });
    const token = owner.accessToken;
    const ownerClaims = decodeTokenClaims(token);
    check(typeof ownerClaims.sid === 'string' && ownerClaims.sid.length > 0 &&
      typeof ownerClaims.ep === 'string' && ownerClaims.ep.length > 0, '主人访问令牌缺少 sid/dataEpoch 声明');
    const ownerSid = ownerClaims.sid;
    const ownerDataEpoch = ownerClaims.ep;
    const invite = await call<{ code: string }>('POST', '/api/v1/family/invites', { maxUses: 1 }, token);
    const family = await call<AuthData>('POST', '/api/v1/auth/join-invite', { username: 'test_family', displayName: '测试家人',
      password: `Test-${randomUUID()}`, inviteCode: invite.code });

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
    worker.send(JSON.stringify({ type: 'worker.hello', payload: { installId: randomUUID(), nodeKey: 'test-worker',
      agents: { codex: { ready: true } }, dispatchProtocol: 1, authorizationSync: 3, receiptStoreId: randomUUID() } }));
    await until(() => bundle!.workerHub.isQueueDispatchReady(), Boolean, 'Worker 注册');
    const project = await call<{ id: string }>('POST', '/api/v1/code/projects', { name: '浏览器隔离测试', absPath: projectPath }, token);
    const session = await call<{ id: string }>('POST', '/api/v1/code/sessions', { projectId: project.id, agentId: 'codex',
      permissionMode: 'approval', runtimeKind: 'acp' }, token);
    const clientMsgId = randomUUID();
    const runId = randomUUID();
    await bundle.dbContext.query(`UPDATE code_sessions SET status='running', dispatch_seq='1', active_dispatch_seq='1',
      active_dispatch_client_msg_id=$2, active_run_id=$3 WHERE id=$1`, [session.id, clientMsgId, runId]);
    await bundle.dbContext.query(`INSERT INTO code_messages (code_session_id,sender_type,content,client_msg_id,dispatch_seq,
      dispatch_transport_state,dispatch_run_id) VALUES ($1,'owner','浏览器测试',$2,'1','invoked',$3)`, [session.id, clientMsgId, runId]);
    const base = { sessionId: session.id, clientMsgId, runId, dispatchSeq: '1' };
    worker.send(JSON.stringify({ type: 'code.approval.requested', payload: { ...base, workerReqId: randomUUID(),
      actionType: 'terminal_exec', commandText: '测试命令' } }));
    worker.send(JSON.stringify({ type: 'code.question.requested', payload: { ...base, reqId: randomUUID(),
      title: '测试提问', questions: [] } }));
    const snapshot = await until(() => call<AttentionData>('GET', '/api/v1/code/attention', undefined, token),
      (value) => value.counts.pendingCount === 2, '真实待办写入');

    const unmountHarnessVirtual = '\0s22-unmount-harness.tsx';
    const unmountHarnessSource = `
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from '/src/App.tsx';
const root = createRoot(document.getElementById('root'));
root.render(createElement(App, { initialPath: '/chat' }));
window.__s22UnmountApp = () => { root.unmount(); return true; };
`;
    const unmountHarnessHtml = `<!doctype html><html><head><meta charset="utf-8"><title>S22 unmount</title></head><body><div id="root"></div><script type="module" src="/__s22_unmount_harness.tsx"></script></body></html>`;
    const s22SeedPlugin: Plugin = {
      name: 's22-seed-helper',
      resolveId(id) {
        if (id.replace(/\\/g, '/') === '/__s22_unmount_harness.tsx') return unmountHarnessVirtual;
        return null;
      },
      load(id) {
        if (id === unmountHarnessVirtual) return unmountHarnessSource;
        return null;
      },
      configureServer(server) {
        server.middlewares.use((req, res, next) => {
          if (req.url && req.url.startsWith('/__s22.html')) {
            res.statusCode = 200;
            res.setHeader('content-type', 'text/html; charset=utf-8');
            res.end('<!doctype html><html><head><meta charset="utf-8"><title>S22 seed</title></head><body><div id="s22-seed"></div></body></html>');
            return;
          }
          if (req.url && req.url.startsWith('/__s22_unmount.html')) {
            void server.transformIndexHtml(req.url, unmountHarnessHtml).then((html) => {
              res.statusCode = 200;
              res.setHeader('content-type', 'text/html; charset=utf-8');
              res.end(html);
            }).catch(next);
            return;
          }
          next();
        });
      },
    };
    vite = await createViteServer({ root: path.resolve('apps/web'), configFile: path.resolve('apps/web/vite.config.ts'),
      logLevel: 'silent', plugins: [s22SeedPlugin], server: { host: '127.0.0.1', port: 0, proxy: {
        '/api': { target: hubUrl, changeOrigin: true }, '/ws': { target: hubUrl.replace(/^http/, 'ws'), ws: true },
      } } });
    await vite.listen();
    const address = vite.httpServer?.address();
    check(address && typeof address !== 'string', '隔离 Web 未监听');
    const webUrl = `http://127.0.0.1:${address.port}`;
    chrome = spawn('C:/Users/Administrator/AppData/Local/Google/Chrome/Application/chrome.exe', [
      '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${chromeDir}`, '--no-first-run',
      '--no-default-browser-check', '--disable-background-networking', '--disable-component-update', '--disable-sync',
      '--disable-extensions', '--host-resolver-rules=MAP * ~NOTFOUND,EXCLUDE 127.0.0.1', 'about:blank',
    ], { windowsHide: true, stdio: 'ignore' });
    const active = await until(async () => { try { return await readFile(path.join(chromeDir, 'DevToolsActivePort'), 'utf8'); } catch { return ''; } },
      (value) => value.includes('\n'), '隔离浏览器启动');
    const port = Number(active.split('\n')[0]);
    const version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json() as { webSocketDebuggerUrl: string };
    protocol = await BrowserProtocol.connect(version.webSocketDebuggerUrl);

    const evaluate = async <T>(sid: string, expression: string): Promise<T> => {
      const result = await protocol!.send<{ result: { value?: T }; exceptionDetails?: unknown }>('Runtime.evaluate',
        { expression, returnByValue: true, awaitPromise: true }, sid);
      check(!result.exceptionDetails, '浏览器脚本执行失败');
      return result.result.value as T;
    };
    /** 新浏览器上下文先在本地助手页预置 IndexedDB 真实登录，再导航目标路由；绝不写 localStorage 旧会话键。 */
    const page = async (name: string, auth: typeof owner, route = '/chat') => {
      const context = await protocol!.send<{ browserContextId: string }>('Target.createBrowserContext');
      const target = await protocol!.send<{ targetId: string }>('Target.createTarget', { url: 'about:blank', browserContextId: context.browserContextId });
      const attached = await protocol!.send<{ sessionId: string }>('Target.attachToTarget', { targetId: target.targetId, flatten: true });
      const sid = attached.sessionId;
      await protocol!.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false }, sid);
      await protocol!.send('Runtime.enable', {}, sid);
      await protocol!.send('Page.enable', {}, sid);
      await protocol!.send('Runtime.addBinding', { name: '__nbotTrace' }, sid);
      await protocol!.send('Page.addScriptToEvaluateOnNewDocument', { source: injectionFor(name) }, sid);
      await protocol!.send('Page.navigate', { url: `${webUrl}/__s22.html` }, sid);
      await until(async () => {
        try { return await evaluate<boolean>(sid, `typeof window.__s22SeedSession === 'function'`); } catch { return false; }
      }, Boolean, `预置助手 ${name}`, 20_000);
      await evaluate(sid, `window.__s22SeedSession('', ${JSON.stringify(auth)})`);
      await protocol!.send('Page.navigate', { url: `${webUrl}${route}` }, sid);
      return sid;
    };
    const pages = await Promise.all([page('发起端', owner), page('对端一', owner), page('对端二', owner)]);
    const [sender, peerA, peerB] = pages;
    const visible = (sid: string, text: string) => evaluate<boolean>(sid,
      `Boolean(document.querySelector('dialog[aria-label="需要你"]')?.textContent?.includes(${JSON.stringify(text)}))`);
    /** 等收件箱按钮真实可用（非 loading 禁用）再点击，避免在刷新进行中点到禁用态。 */
    const clickDialogButton = async (sid: string, label: string) => {
      await until(() => evaluate<boolean>(sid, `(() => { const dialog=document.querySelector('dialog[aria-label="需要你"]');
        if (!dialog) return false;
        const button=[...dialog.querySelectorAll('button')].find((x)=>x.textContent===${JSON.stringify(label)});
        return Boolean(button && !button.disabled); })()`), Boolean, `收件箱按钮可用 ${label}`, 15_000);
      await evaluate(sid, `[...document.querySelectorAll('dialog button')].find(x=>x.textContent===${JSON.stringify(label)}).click()`);
    };
    for (const sid of pages) {
      await until(() => evaluate<boolean>(sid, `Boolean(document.querySelector('button[aria-label^="打开「需要你」"]'))`), Boolean, '铃铛入口', 30_000);
      await evaluate(sid, `document.querySelector('button[aria-label^="打开「需要你」"]').click()`);
    }
    for (const sid of pages) await until(() => visible(sid, '2 条待处理'), Boolean, '三端正常清单', 20_000);
    await delay(700);
    const opened = await Promise.all(pages.map((sid) => evaluate<{ writes: number; visits: Array<{ method: string }>; legacy: unknown[]; reads: string[] }>(sid,
      `({ writes: window.__writes, visits: window.__visitCalls, legacy: window.__legacyReadAttempts, reads: window.__readCalls })`)));
    // 能力发现 GET /visits/capability 是只读探测；真正写入因果链只能由进入会话后的点击访问触发。
    check(opened.every((item) => item.writes === 0 && item.visits.every((call) => call.method === 'GET') &&
      item.legacy.length === 0 && item.reads.length === 0),
    `打开铃铛触发了标读/访问: ${JSON.stringify(opened)}`);
    const screenshot = async (sid: string, name: string) => {
      const image = await protocol!.send<{ data: string }>('Page.captureScreenshot', { format: 'png' }, sid);
      await writeFile(path.join(evidenceDir, name), Buffer.from(image.data, 'base64'));
    };
    await screenshot(peerA, `${evidenceLabel}-normal.png`);

    // S19：手动「标为已读」只走新版单条入口，不触发旧批量 read 或自动访问。
    const approval = snapshot.pending.find((item) => item.kind === 'approval');
    const question = snapshot.pending.find((item) => item.kind === 'question');
    check(approval && question, '缺少原审批或提问');
    await Promise.all([peerA, peerB].map((sid) => evaluate(sid, `window.__watchText('read','已读 · 仍待处理')`)));
    await evaluate(sender, `window.__captureWrite='read'; (() => { const dialog=document.querySelector('dialog[aria-label="需要你"]');
      const row=[...dialog.querySelectorAll('li')].find(item=>item.textContent.includes('待审批'));
      [...row.querySelectorAll('button')].find(button=>button.textContent.includes('标为已读')).click(); })()`);
    const findTrace = (kind: string, tag: string, name: string) => protocol!.traces.find((item) => item.kind === kind && item.tag === tag && item.page === name);
    await until(() => findTrace('confirm', 'read', '发起端'), Boolean, '发起端标读确认', 20_000);
    await until(() => [findTrace('dom', 'read', '对端一'), findTrace('dom', 'read', '对端二')],
      (items) => items.every(Boolean), '对端标读 DOM', 20_000);
    const readConfirmation = findTrace('confirm', 'read', '发起端')!;
    const readMs = ['对端一', '对端二'].map((name) => {
      const observed = findTrace('dom', 'read', name)!;
      return Math.max(0, observed.at - readConfirmation.at, observed.browserAt - readConfirmation.browserAt);
    });
    checkSyncWithinFiveSeconds(readMs, '真实页面标读');
    await delay(300);
    check((await Promise.all([peerA, peerB].map((sid) => visible(sid, '已读 · 仍待处理')))).every(Boolean), '标读 DOM 倒退');
    const manual = await evaluate<{ reads: string[]; legacy: unknown[]; visits: Array<{ method: string }>; writes: number }>(sender,
      `({ reads: window.__readCalls, legacy: window.__legacyReadAttempts, visits: window.__visitCalls, writes: window.__writes })`);
    check(manual.reads.length === 1 && manual.reads[0] === `/api/v1/code/attention/events/${approval.id}/read`,
      `手动标读应只走新版单条入口: ${JSON.stringify(manual.reads)}`);
    check(manual.legacy.length === 0 && manual.visits.every((call) => call.method === 'GET') && manual.writes === 1,
      `手动标读不得触发旧 read 或自动访问: ${JSON.stringify(manual)}`);
    const manualRows = await bundle.dbContext.query<{ id: string; read_at: string | null }>(
      `SELECT id::text AS id, read_at::text AS read_at FROM code_attention_events WHERE id = ANY($1::uuid[])`,
      [[approval.id, question.id]]);
    check(Boolean(manualRows.find((row) => row.id === approval.id)?.read_at) && !manualRows.find((row) => row.id === question.id)?.read_at,
      `手动标读落库应仅命中审批事项: ${JSON.stringify(manualRows)}`);
    results.readMs = readMs.map((ms) => Number(ms.toFixed(1)));
    results.manualRead = { eventId: approval.id, path: manual.reads[0], writes: manual.writes,
      legacyReadAttempts: 0, visits: 0, approvalRead: true, questionUnread: true };
    await writeFile(path.join(evidenceDir, `${evidenceLabel}-progress.json`), `${JSON.stringify(results, null, 2)}\n`);

    // 关闭真实连接并观察客户端重新建连；前台恢复使用显式事件注入。
    const sockets = await evaluate<number>(peerB, 'window.__nbotSockets.length');
    check(sockets > 0, '页面没有真实客户端连接');
    await evaluate(peerB, `window.__nbotSockets.at(-1).close(4000,'test reconnect')`);
    await until(() => evaluate<boolean>(peerB, `window.__nbotSockets.length>${sockets} && window.__nbotSockets.at(-1).readyState===1`),
      Boolean, '真实 WebSocket 重连', 20_000);
    await until(() => visible(peerB, '已读 · 仍待处理'), Boolean, '重连后已读状态', 20_000);
    const previousGets = await evaluate<number>(peerB, 'window.__attentionGets');
    await evaluate(peerB, `Object.defineProperty(document,'visibilityState',{configurable:true,value:'visible'});
      document.dispatchEvent(new Event('visibilitychange'))`);
    await until(() => evaluate<number>(peerB, 'window.__attentionGets'), (count) => count > previousGets, '前台事件重取');
    check(await visible(peerB, '已读 · 仍待处理'), '前台重取后读态倒退');
    results.reconnect = '关闭真实 WebSocket 后重新连接并重取；前台事件在浏览器中注入';

    // 隔离浏览器中延迟一个接收端的真实重取响应，确认五秒判定可以失败。
    await evaluate(peerB, 'window.__delayAttention=5300');
    await Promise.all([peerA, peerB].map((sid) => evaluate(sid, `window.__watchText('quiet','免打扰已开启')`)));
    await evaluate(sender, `window.__captureWrite='quiet'; document.querySelector('dialog[aria-label="需要你"] input[type="checkbox"]').click()`);
    await until(() => findTrace('confirm', 'quiet', '发起端'), Boolean, '免打扰确认');
    await until(() => findTrace('dom', 'quiet', '对端二'), Boolean, '延迟对端 DOM', 15_000);
    const delayed = findTrace('dom', 'quiet', '对端二')!;
    const quietConfirmation = findTrace('confirm', 'quiet', '发起端')!;
    const delayedMs = Math.max(delayed.at - quietConfirmation.at, delayed.browserAt - quietConfirmation.browserAt);
    let timeoutDetected = false;
    try { checkSyncWithinFiveSeconds([delayedMs], '延迟负例'); }
    catch { timeoutDetected = true; }
    check(timeoutDetected, '延迟负例没有触发同一五秒判定');
    await evaluate(peerB, 'window.__delayAttention=0');
    results.delayedNegativeMs = Number(delayedMs.toFixed(1));

    // 审批/回答由发起浏览器调用真实原 HTTP 入口结清；访问令牌来自运行期夹具而非旧 localStorage 会话键。
    const settle = async (tag: string, endpoint: string, body: object, text: string) => {
      await Promise.all([peerA, peerB].map((sid) => evaluate(sid, `window.__watchText(${JSON.stringify(tag)},${JSON.stringify(text)})`)));
      const status = await evaluate<number>(sender, `(async()=>{window.__captureWrite=${JSON.stringify(tag)};
        return (await fetch(${JSON.stringify(endpoint)},{method:'POST',headers:{'content-type':'application/json',
          authorization:'Bearer '+${JSON.stringify(owner.accessToken)}},body:JSON.stringify(${JSON.stringify(body)})})).status})()`);
      check(status === 200, `${tag} 原入口未成功`);
      await until(() => [findTrace('dom', tag, '对端一'), findTrace('dom', tag, '对端二')], (items) => items.every(Boolean), `${tag} 对端 DOM`);
      const confirmation = findTrace('confirm', tag, '发起端');
      check(confirmation, `${tag} 未观测到发起端确认`);
      const elapsed = ['对端一', '对端二'].map((name) => {
        const observed = findTrace('dom', tag, name)!;
        return Math.max(0, observed.at - confirmation.at, observed.browserAt - confirmation.browserAt);
      });
      checkSyncWithinFiveSeconds(elapsed, tag);
      await delay(300);
      check((await Promise.all([peerA, peerB].map((sid) => visible(sid, text)))).every(Boolean), `${tag} 对端显示倒退`);
      return elapsed.map((ms) => Number(ms.toFixed(1)));
    };
    results.approvalMs = await settle('approval', `/api/v1/code/approvals/${approval.sourceId}/decision`, { decision: 'approve' }, '1 条待处理');
    results.questionMs = await settle('question', `/api/v1/code/questions/${question.sourceId}/answer`,
      { answers: [{ questionId: 'q1', text: '测试回答' }] }, '没有待处理事项');
    for (const sid of [peerA, peerB]) await until(() => visible(sid, '没有待处理事项'), Boolean, '结清后空态');
    await screenshot(peerA, `${evidenceLabel}-empty.png`);
    await evaluate(peerA, 'window.__failAttention=true');
    await clickDialogButton(peerA, '刷新');
    await until(() => visible(peerA, '暂时无法读取收件箱'), Boolean, '模拟读取失败');
    await screenshot(peerA, `${evidenceLabel}-error.png`);
    await clickDialogButton(peerA, '重试');
    await until(() => visible(peerA, '没有待处理事项'), Boolean, '失败后重试');

    // S20 真 Hub 与 Worker 协议交错：点击时同步冻结 L/K 并登记访问；挂起 POST /visits 的发送，
    // 让新事项先提交后再放行登记 U——旧项 eligible 落库，点击后新项 ambiguous 继续提醒，绝不调用旧 read。
    worker.send(JSON.stringify({ type: 'code.approval.requested', payload: { ...base, workerReqId: randomUUID(),
      actionType: 'terminal_exec', commandText: '旧访问事项' } }));
    const beforeVisit = await until(() => call<AttentionData>('GET', '/api/v1/code/attention', undefined, token),
      (value) => value.counts.pendingCount === 1, '旧访问事项落库');
    const oldItem = beforeVisit.pending[0];
    check(oldItem && !oldItem.readAt, '旧事项不是未读');
    await until(() => visible(sender, '1 条待处理'), Boolean, '发起端看到旧事项');
    await until(() => evaluate<boolean>(sender, `(() => {
      const dialog = document.querySelector('dialog[aria-label="需要你"]');
      if (!dialog) return false;
      const row = [...dialog.querySelectorAll('li')].find((item) => item.textContent.includes('待审批'));
      return Boolean(row && [...row.querySelectorAll('button')].some((button) => button.textContent.includes('标为已读')));
    })()`), Boolean, '发起端旧事项行就绪', 20_000);
    await evaluate(sender, `(() => {
      window.__holdVisitCreate = true; window.__visitCreateStarted = false; window.__releaseVisitCreate = null;
      window.__holdVisitClose = true; window.__visitCloseStarted = false; window.__releaseVisitClose = null;
      window.__visitCalls = []; window.__legacyReadAttempts = []; window.__readCalls = [];
      const dialog = document.querySelector('dialog[aria-label="需要你"]');
      const row = [...dialog.querySelectorAll('li')].find((item) => item.textContent.includes('待审批'));
      row.querySelector('button').click();
    })()`);
    await until(() => evaluate<boolean>(sender, 'window.__visitCreateStarted === true'), Boolean, '访问登记请求进入屏障', 30_000);
    const visitCreateBody = await evaluate<Record<string, unknown>>(sender, 'window.__visitCreateBody || null');
    results.visitCreateBody = visitCreateBody;
    worker.send(JSON.stringify({ type: 'code.approval.requested', payload: { ...base, workerReqId: randomUUID(),
      actionType: 'terminal_exec', commandText: '访问后的新事项' } }));
    const afterInsert = await until(() => call<AttentionData>('GET', '/api/v1/code/attention', undefined, token),
      (value) => value.counts.pendingCount === 2, '新事项在屏障中提交');
    const newItem = afterInsert.pending.find((item) => item.id !== oldItem.id);
    check(newItem && !newItem.readAt && afterInsert.revision !== beforeVisit.revision, '新事项或版本未真实变化');
    await evaluate(sender, 'window.__releaseVisitCreate && window.__releaseVisitCreate()');
    const afterRead = await until(() => call<AttentionData>('GET', '/api/v1/code/attention', undefined, token),
      (value) => Boolean(value.pending.find((item) => item.id === oldItem.id)?.readAt), '旧事项真实已读', 30_000);
    check(!afterRead.pending.find((item) => item.id === newItem.id)?.readAt, '访问后的新事项被误标已读');
    await until(() => evaluate<boolean>(sender, `Boolean(document.body.textContent.includes('部分事项未能标为已读'))`),
      Boolean, '工作台显示部分事项未覆盖提示', 25_000);
    // 挂起客户端收尾关闭（POST /visits/close），在临时引用被回收前核对 K、固定候选、批次提交与逐项结果；随后放行并验证回收。
    await until(() => evaluate<boolean>(sender, 'window.__visitCloseStarted === true'), Boolean, '访问关闭请求进入屏障', 15_000);
    const raceVisits = await bundle.dbContext.query<{ visit_id: string; lower_revision: string; upper_revision: string;
      queue_state: string; sealed_at: string | null; candidate_count: number; candidate_chunk_count: number }>(
      `SELECT visit_id::text AS visit_id, lower_revision::text AS lower_revision, upper_revision::text AS upper_revision,
              queue_state, sealed_at::text AS sealed_at, candidate_count, candidate_chunk_count
         FROM code_attention_visits`);
    check(raceVisits.length === 1, `应恰有一次访问登记: ${JSON.stringify(raceVisits)}`);
    const raceVisit = raceVisits[0]!;
    const kItems = await bundle.dbContext.query<{ source_event_id: string }>(
      `SELECT source_event_id::text AS source_event_id FROM code_attention_visit_k_items WHERE visit_id = $1::uuid ORDER BY ordinal`,
      [raceVisit.visit_id]);
    const proofSeen = await evaluate<Record<string, unknown>>(sender, 'window.__lastProofSeen || null');
    check(kItems.length === 1 && kItems[0]!.source_event_id === oldItem.id,
      `K 应只含点击前已显示旧项: ${JSON.stringify({ kItems, raceVisit, visitCreateBody, proofSeen, oldId: oldItem.id })}`);
    const candidates = await bundle.dbContext.query<{ source_event_id: string; eligibility_outcome: string; from_k: boolean }>(
      `SELECT source_event_id::text AS source_event_id, eligibility_outcome, from_k FROM code_attention_visit_candidates
        WHERE visit_id = $1::uuid ORDER BY ordinal`, [raceVisit.visit_id]);
    const oldCandidate = candidates.find((row) => row.source_event_id === oldItem.id);
    const newCandidate = candidates.find((row) => row.source_event_id === newItem.id);
    check(oldCandidate?.eligibility_outcome === 'eligible', `旧项应判定 eligible: ${JSON.stringify(candidates)}`);
    check(newCandidate?.eligibility_outcome === 'ambiguous', `点击后新项应判定 ambiguous: ${JSON.stringify(candidates)}`);
    const batches = await bundle.dbContext.query<{ batch_no: number; state: string; result_summary: Record<string, unknown> | null }>(
      `SELECT batch_no, state, result_summary FROM code_attention_visit_batches WHERE visit_id = $1::uuid ORDER BY batch_no`,
      [raceVisit.visit_id]);
    check(batches.length >= 1 && batches.every((row) => row.state === 'committed'), `原访问批次应已提交: ${JSON.stringify(batches)}`);
    const perItem = (batches[0]?.result_summary?.perItemResult ?? []) as Array<{ sourceEventId: string; outcome: string; changed: boolean }>;
    const oldResult = perItem.find((item) => item.sourceEventId === oldItem.id);
    const newResult = perItem.find((item) => item.sourceEventId === newItem.id);
    check(oldResult?.outcome === 'eligible' && oldResult.changed === true &&
      newResult?.outcome === 'ambiguous' && newResult.changed === false,
      `批次逐项结果应只写入旧项: ${JSON.stringify(perItem)}`);
    const bornRows = await bundle.dbContext.query<{ id: string; born_revision: string; read_at: string | null }>(
      `SELECT id::text AS id, born_revision::text AS born_revision, read_at::text AS read_at
         FROM code_attention_events WHERE id = ANY($1::uuid[])`, [[oldItem.id, newItem.id]]);
    const oldBorn = bornRows.find((row) => row.id === oldItem.id);
    const newBorn = bornRows.find((row) => row.id === newItem.id);
    check(oldBorn && BigInt(oldBorn.born_revision) <= BigInt(raceVisit.lower_revision),
      `旧项应不晚于点击前水位 L: ${JSON.stringify({ oldBorn, lower: raceVisit.lower_revision })}`);
    check(newBorn && BigInt(newBorn.born_revision) > BigInt(raceVisit.lower_revision) &&
      BigInt(newBorn.born_revision) <= BigInt(raceVisit.upper_revision),
      `新项应落在 L 与 U 之间: ${JSON.stringify({ newBorn, lower: raceVisit.lower_revision, upper: raceVisit.upper_revision })}`);
    check(Boolean(oldBorn?.read_at) && !newBorn?.read_at, `真实读态应只落旧项: ${JSON.stringify(bornRows)}`);
    const visitCalls = await evaluate<Array<{ method: string; path: string }>>(sender, 'window.__visitCalls');
    const visitPaths = visitCalls.map((item) => `${item.method} ${item.path}`);
    for (const required of ['POST /api/v1/code/attention/visits', 'POST /api/v1/code/attention/visits/k-chunks',
      'POST /api/v1/code/attention/visits/status', 'POST /api/v1/code/attention/visits/batches/accept',
      'PATCH /api/v1/code/attention/visits/read', 'POST /api/v1/code/attention/visits/close']) {
      check(visitPaths.includes(required), `访问链路缺少 ${required}: ${JSON.stringify(visitPaths)}`);
    }
    const raceClient = await evaluate<{ legacy: unknown[]; reads: string[] }>(sender,
      `({ legacy: window.__legacyReadAttempts, reads: window.__readCalls })`);
    check(raceClient.legacy.length === 0 && raceClient.reads.length === 0,
      `真实访问链路不得发旧 read 或回退手动入口: ${JSON.stringify(raceClient)}`);
    await evaluate(sender, 'window.__releaseVisitClose && window.__releaseVisitClose()');
    const closeCleanup = await until(async () => {
      const rows = await bundle!.dbContext.query<{ k: number; c: number; h: number; state: string; closed: string | null }>(
        `SELECT (SELECT COUNT(*)::int FROM code_attention_visit_k_items WHERE visit_id = $1::uuid) AS k,
                (SELECT COUNT(*)::int FROM code_attention_visit_candidates WHERE visit_id = $1::uuid) AS c,
                (SELECT COUNT(*)::int FROM code_attention_visit_history_refs WHERE visit_id = $1::uuid) AS h,
                queue_state AS state, closed_at::text AS closed
           FROM code_attention_visits WHERE visit_id = $1::uuid`, [raceVisit.visit_id]);
      return rows[0] ?? null;
    }, (row) => row !== null && row.state === 'closed' && Boolean(row.closed) && row.k === 0 && row.c === 0 && row.h === 0,
      '访问关闭后回收临时引用', 15_000);

    // 真实 Hub 旧 read 负例：固定 422 ATTENTION_READ_CLIENT_UPGRADE，登记旧端模式且不产生读态写入。
    const legacyProbe = await fetch(`${hubUrl}/api/v1/code/attention/events`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', connection: 'close', authorization: `Bearer ${token}` },
      body: JSON.stringify({ action: 'read', ids: [newItem.id], dataEpoch: ownerDataEpoch }),
    });
    const legacyJson = await legacyProbe.json() as { ok: boolean; error?: { code?: string } };
    check(legacyProbe.status === 422 && legacyJson.error?.code === 'ATTENTION_READ_CLIENT_UPGRADE',
      `旧 read 应被真实 Hub 固定 422 拒绝: ${legacyProbe.status} ${legacyJson.error?.code}`);
    const legacyRows = await bundle.dbContext.query<{ legacy_mode: boolean; data_epoch: string }>(
      `SELECT legacy_mode, data_epoch::text AS data_epoch FROM code_attention_legacy_checkpoints
        WHERE owner_user_id = $1::uuid ORDER BY updated_at DESC LIMIT 1`, [owner.user.id]);
    check(legacyRows[0]?.legacy_mode === true && legacyRows[0]?.data_epoch === ownerDataEpoch,
      `旧 read 探针未登记当前数据代 legacy_mode: ${JSON.stringify(legacyRows)}`);
    const stillUnread = await bundle.dbContext.query<{ read_at: string | null }>(
      `SELECT read_at::text AS read_at FROM code_attention_events WHERE id = $1::uuid`, [newItem.id]);
    check(!stillUnread[0]?.read_at, '旧 read 被拒后新事项仍应未读');
    results.snapshotRace = { beforeRevision: beforeVisit.revision, afterInsertRevision: afterInsert.revision,
      oldId: oldItem.id, newId: newItem.id, visitId: raceVisit.visit_id,
      lower: raceVisit.lower_revision, upper: raceVisit.upper_revision, ownerSid, dataEpoch: ownerDataEpoch,
      visitCreateBody,
      kItemIds: kItems.map((row) => row.source_event_id),
      candidates: candidates.map((row) => ({ id: row.source_event_id, outcome: row.eligibility_outcome, fromK: row.from_k })),
      batches: batches.map((row) => ({ batchNo: row.batch_no, state: row.state })),
      perItemResult: perItem, closeCleanup, visitPaths, oldRead: true, newRead: false,
      legacyProbe: { status: legacyProbe.status, code: legacyJson.error?.code ?? null, legacyMode: legacyRows[0]?.legacy_mode ?? null },
      boundary: '真实 Web/Hub/PG16/Worker 协议及 Chrome；浏览器端挂起访问登记 POST /visits 与收尾 close，新事项先提交后再放行登记 U' };
    await writeFile(path.join(evidenceDir, `${evidenceLabel}-progress.json`), `${JSON.stringify(results, null, 2)}\n`);

    // S22 第 31 轮 M2-ENG-49：真实数据库屏障验证三类已登记访问关闭且零新增读态。
    const readIdsBefore49 = (await bundle!.dbContext.query<{ id: string }>(
      `SELECT id::text AS id FROM code_attention_events WHERE read_at IS NOT NULL ORDER BY id`)).map((row) => row.id);
    const latestVisitRow = async () => (await bundle!.dbContext.query<{
      visit_id: string; queue_state: string; closed_at: string | null; session_id: string;
    }>(`SELECT visit_id::text AS visit_id, queue_state, closed_at::text AS closed_at, session_id::text AS session_id
          FROM code_attention_visits ORDER BY created_at DESC, visit_id DESC LIMIT 1`))[0]!;
    const readIdsNow = async () => (await bundle!.dbContext.query<{ id: string }>(
      `SELECT id::text AS id FROM code_attention_events WHERE read_at IS NOT NULL ORDER BY id`)).map((row) => row.id);

    // (a) 分块失败提前返回：点击收件箱待处理行后 /visits/k-chunks 返回 500，客户端必须关闭已登记访问且不补发读态。
    const kFailPage = await page('访问分块失败端', owner, '/chat');
    await until(() => evaluate<boolean>(kFailPage, `Boolean(document.querySelector('button[aria-label^="打开「需要你」"]'))`),
      Boolean, '分块失败端铃铛入口', 30_000);
    await evaluate(kFailPage, `document.querySelector('button[aria-label^="打开「需要你」"]').click()`);
    await until(() => evaluate<boolean>(kFailPage, `(() => {
      const dialog = document.querySelector('dialog[aria-label="需要你"]');
      if (!dialog) return false;
      const row = [...dialog.querySelectorAll('li')].find((item) => item.textContent.includes('待审批'));
      return Boolean(row && row.querySelector('button'));
    })()`), Boolean, '分块失败端待审批行', 20_000);
    await evaluate(kFailPage, `(() => { window.__failVisitKChunks = true; window.__visitCalls = []; return true; })()`);
    await evaluate(kFailPage, `(() => {
      const dialog = document.querySelector('dialog[aria-label="需要你"]');
      const row = [...dialog.querySelectorAll('li')].find((item) => item.textContent.includes('待审批'));
      row.querySelector('button').click();
      return true;
    })()`);
    await until(async () => {
      const calls = await evaluate<Array<{ method: string; path: string }>>(kFailPage, 'window.__visitCalls.slice()');
      return calls.some((c) => c.method === 'POST' && c.path === '/api/v1/code/attention/visits') &&
        calls.some((c) => c.method === 'POST' && c.path.endsWith('/visits/k-chunks')) &&
        calls.some((c) => c.method === 'POST' && c.path.endsWith('/visits/close'));
    }, Boolean, 'M2-ENG-49 分块失败后关闭访问请求', 25_000);
    await delay(300);
    const kFailCalls = await evaluate<Array<{ method: string; path: string }>>(kFailPage, 'window.__visitCalls.slice()');
    const kFailRow = await latestVisitRow();
    check(kFailRow.queue_state === 'closed' && Boolean(kFailRow.closed_at),
      `M2-ENG-49 分块失败后访问未关闭: ${JSON.stringify(kFailRow)}`);
    check(!kFailCalls.some((c) => c.path.endsWith('/visits/read')),
      `M2-ENG-49 分块失败不得补发最终写: ${JSON.stringify(kFailCalls)}`);
    check(JSON.stringify(await readIdsNow()) === JSON.stringify(readIdsBefore49), 'M2-ENG-49 分块失败不得新增读态');
    results.biz49KChunkFailure = { visit: kFailRow, calls: kFailCalls.map((c) => `${c.method} ${c.path}`), newReadCount: 0 };

    // (b) 登记返回后真实卸载：状态查询屏障中卸载真实 App，必须关闭已登记访问且零新增读态。
    const unmountPageA = await page('卸载屏障一端', owner, '/__s22_unmount.html');
    await until(() => evaluate<boolean>(unmountPageA, `Boolean(document.querySelector('button[aria-label^="打开「需要你」"]'))`),
      Boolean, '卸载屏障一端真实 App 渲染', 30_000);
    await until(() => evaluate<boolean>(unmountPageA, `window.__visitCalls.some((item) => item.path.endsWith('/visits/capability'))`),
      Boolean, '卸载屏障一端能力探测', 20_000);
    await evaluate(unmountPageA, `(() => {
      window.__visitCalls = []; window.__holdVisitStatus = true; window.__visitStatusStarted = false;
      window.__releaseVisitStatus = null; return true;
    })()`);
    await evaluate(unmountPageA, `window.history.pushState({}, '', '/code'); window.dispatchEvent(new PopStateEvent('popstate')); true`);
    await until(() => evaluate<boolean>(unmountPageA, 'window.__visitStatusStarted === true'), Boolean,
      'M2-ENG-49 状态查询屏障', 30_000);
    await evaluate(unmountPageA, 'window.__s22UnmountApp()');
    await until(async () => {
      const calls = await evaluate<Array<{ method: string; path: string }>>(unmountPageA, 'window.__visitCalls.slice()');
      return calls.some((c) => c.method === 'POST' && c.path.endsWith('/visits/close'));
    }, Boolean, 'M2-ENG-49 卸载后关闭访问请求', 20_000);
    await delay(300);
    const unmountACalls = await evaluate<Array<{ method: string; path: string }>>(unmountPageA, 'window.__visitCalls.slice()');
    const unmountARow = await latestVisitRow();
    check(unmountARow.visit_id !== kFailRow.visit_id, 'M2-ENG-49 卸载场景应产生新的访问登记');
    check(unmountARow.queue_state === 'closed' && Boolean(unmountARow.closed_at),
      `M2-ENG-49 卸载后访问未关闭: ${JSON.stringify(unmountARow)}`);
    check(!unmountACalls.some((c) => c.path.endsWith('/visits/read')),
      `M2-ENG-49 卸载不得补发最终写: ${JSON.stringify(unmountACalls)}`);
    check(JSON.stringify(await readIdsNow()) === JSON.stringify(readIdsBefore49), 'M2-ENG-49 卸载不得新增读态');
    await evaluate(unmountPageA, 'window.__releaseVisitStatus && window.__releaseVisitStatus(); true');
    results.biz49UnmountAfterRegistration = {
      visit: unmountARow, calls: unmountACalls.map((c) => `${c.method} ${c.path}`), newReadCount: 0,
    };

    // (c) 登记请求已送达但回执未达时真实卸载：放行迟到回执后必须立即按身份关闭原访问，零新增读态。
    const unmountPageB = await page('卸载屏障二端', owner, '/__s22_unmount.html');
    await until(() => evaluate<boolean>(unmountPageB, `Boolean(document.querySelector('button[aria-label^="打开「需要你」"]'))`),
      Boolean, '卸载屏障二端真实 App 渲染', 30_000);
    await until(() => evaluate<boolean>(unmountPageB, `window.__visitCalls.some((item) => item.path.endsWith('/visits/capability'))`),
      Boolean, '卸载屏障二端能力探测', 20_000);
    await evaluate(unmountPageB, `(() => {
      window.__visitCalls = []; window.__holdVisitCreateAfter = true; window.__visitCreateAfterStarted = false;
      window.__releaseVisitCreateAfter = null; return true;
    })()`);
    await evaluate(unmountPageB, `window.history.pushState({}, '', '/code'); window.dispatchEvent(new PopStateEvent('popstate')); true`);
    await until(() => evaluate<boolean>(unmountPageB, 'window.__visitCreateAfterStarted === true'), Boolean,
      'M2-ENG-49 登记回执屏障', 30_000);
    const delayedCreateRow = await latestVisitRow();
    check(delayedCreateRow.visit_id !== unmountARow.visit_id && delayedCreateRow.queue_state !== 'closed',
      `M2-ENG-49 迟到回执场景应已登记且未关闭: ${JSON.stringify(delayedCreateRow)}`);
    await evaluate(unmountPageB, 'window.__s22UnmountApp()');
    await evaluate(unmountPageB, 'window.__releaseVisitCreateAfter && window.__releaseVisitCreateAfter(); true');
    await until(async () => {
      const row = await latestVisitRow();
      return row.visit_id === delayedCreateRow.visit_id && row.queue_state === 'closed' && Boolean(row.closed_at);
    }, Boolean, 'M2-ENG-49 迟到回执后关闭访问', 20_000);
    await delay(250);
    const unmountBCalls = await evaluate<Array<{ method: string; path: string }>>(unmountPageB, 'window.__visitCalls.slice()');
    const unmountBRow = await latestVisitRow();
    check(unmountBCalls.some((c) => c.method === 'POST' && c.path.endsWith('/visits/close')),
      `M2-ENG-49 迟到回执后未发关闭请求: ${JSON.stringify(unmountBCalls)}`);
    check(!unmountBCalls.some((c) => c.path.endsWith('/visits/read')),
      `M2-ENG-49 迟到回执关闭不得补发最终写: ${JSON.stringify(unmountBCalls)}`);
    check(JSON.stringify(await readIdsNow()) === JSON.stringify(readIdsBefore49), 'M2-ENG-49 迟到回执场景不得新增读态');
    results.biz49UnmountDelayedReceipt = {
      visit: unmountBRow, calls: unmountBCalls.map((c) => `${c.method} ${c.path}`), newReadCount: 0,
    };
    await writeFile(path.join(evidenceDir, `${evidenceLabel}-progress.json`), `${JSON.stringify(results, null, 2)}\n`);

    // 在临时数据库撤销主人角色，通过真实守卫 403 检查既有快照清空。
    await bundle.dbContext.query("UPDATE users SET role='family' WHERE id=$1", [owner.user.id]);
    await evaluate(peerA, 'window.__attentionGetsBeforeRevoke = window.__attentionGets');
    await clickDialogButton(peerA, '刷新');
    try {
      await until(() => visible(peerA, '无权查看收件箱'), Boolean, '真实撤权清空', 20_000);
    } catch (error) {
      const diag = await evaluate<Record<string, unknown>>(peerA, `({
        dialog: document.querySelector('dialog[aria-label="需要你"]')?.textContent?.slice(0, 220) ?? null,
        body: document.body?.textContent?.slice(0, 320) ?? null,
        alerts: [...document.querySelectorAll('[role=alert]')].map((el) => el.textContent?.slice(0, 120)),
        path: location.pathname, gets: window.__attentionGets, getsBefore: window.__attentionGetsBeforeRevoke,
      })`);
      throw new Error(`${error instanceof Error ? error.message : String(error)} 诊断: ${JSON.stringify(diag)}`);
    }
    check(!(await visible(peerA, '没有待处理事项')), '撤权后保留旧清单');
    await screenshot(peerA, `${evidenceLabel}-revoked.png`);
    const familyPage = await page('家人端', family, '/code/attention');
    const familyOutcome = await until(async () => evaluate<{ path: string; forbiddenText: boolean; dialog: boolean }>(familyPage, `({
      path: location.pathname,
      forbiddenText: Boolean(document.body?.textContent?.includes('无访问权限')),
      dialog: Boolean(document.querySelector('dialog[aria-label="需要你"]')),
    })`), (value) => value.path === '/' || value.forbiddenText, '家人无权落点/无权页', 30_000);
    // 当前产品对家人直访 /code/* 的既有守卫是首帧登录后回首页（或渲染无访问权限页），两种情况都不得看到主人收件箱。
    check(!familyOutcome.dialog, '家人看到主人收件箱');
    check(familyOutcome.path === '/' || familyOutcome.forbiddenText, `家人无权落点异常: ${JSON.stringify(familyOutcome)}`);
    await delay(250);
    check(!(await evaluate<boolean>(familyPage, `Boolean(document.querySelector('dialog[aria-label="需要你"]'))`)), '家人看到主人收件箱');
    const familyStatus = await evaluate<number>(familyPage,
      `(async()=>{return (await fetch('/api/v1/code/attention',{headers:{authorization:'Bearer '+${JSON.stringify(family.accessToken)}}})).status})()`);
    check(familyStatus === 403, '家人直接请求未被真实 Hub 拒绝');
    results.family = { landingPath: familyOutcome.path, forbiddenPage: familyOutcome.forbiddenText, dialog: false, directStatus: familyStatus };
    await screenshot(familyPage, `${evidenceLabel}-family-denied.png`);
    results.states = '真实页面正常和空态；一次浏览器注入 500 后重试；隔离数据库注入角色撤销后真实守卫拒绝与快照清空；家人直访 /code/attention 被既有守卫送回首页且无收件箱、直接请求真实 403';
    results.boundaries = '独立无头 Chrome；审批/回答由发起浏览器调用真实原 HTTP 入口；无 Tauri/安卓实机；延迟、前台事件、500 与访问登记屏障是浏览器端测试注入';
    results.timing = '发起端收到并解析写入确认与对端 DOM 实际变化时记录浏览器高精度时间及同一 Node 单调时钟接收 DevTools 信号时间，取较大差值；含桥接传递延迟';
    await writeFile(path.join(evidenceDir, `${evidenceLabel}-results.json`), `${JSON.stringify(results, null, 2)}\n`);
    console.log(JSON.stringify(results));
  } catch (error) {
    runError = error;
  } finally {
    const serviceClose: Record<string, TimedCloseResult> = {};
    if (protocol) {
      try {
        await Promise.race([protocol.send('Browser.close').catch(() => undefined), delay(3_000)]);
      } catch { /* ignore */ }
      try { protocol.close(); } catch { /* ignore */ }
    }
    try { worker?.terminate(); } catch { /* ignore */ }
    serviceClose.vite = await runBoundedClose('vite.close', () => vite?.close());
    if (!serviceClose.vite.ok) cleanupFailures.push(String(serviceClose.vite.error));
    if (bundle) {
      const hubApp = (bundle as unknown as {
        app: { server?: { closeAllConnections?: () => void }; websocketServer?: { clients?: Set<{ terminate: () => void }> } };
      }).app;
      // 先强制断开测试客户端/浏览器留下的服务端 WebSocket 与 HTTP 保活连接，避免 Fastify app.close 等待半开连接直到超时。
      try { for (const client of hubApp.websocketServer?.clients ?? []) client.terminate(); } catch { /* ignore */ }
      try { hubApp.server?.closeAllConnections?.(); } catch { /* ignore */ }
      await delay(150);
      serviceClose.hub = await runBoundedClose('hub.close', () => bundle?.close(), 15_000);
      if (!serviceClose.hub.ok) cleanupFailures.push(String(serviceClose.hub.error));
    }
    let chromeStop: Record<string, unknown> | null = null;
    if (chrome) {
      try {
        chromeStop = await stopOwnedChrome(chrome);
        if (chromeStop.exited !== true) cleanupFailures.push(`chrome still alive pid=${chrome.pid}`);
        else if (chromeStop.forced === true) cleanupWarnings.push(`chrome forced after graceful wait pid=${chrome.pid}`);
      } catch (error) { cleanupFailures.push(`chrome stop failed: ${String(error)}`); }
    }
    const databases: Array<{ name: string; removed: boolean }> = [];
    for (const name of scenarioDatabases) {
      try {
        const removed = await dropScenarioDatabase(adminUrl, name);
        databases.push({ name, removed });
        if (!removed) cleanupFailures.push(`database not removed: ${name}`);
      } catch (error) {
        databases.push({ name, removed: false });
        cleanupFailures.push(`database cleanup failed for ${name}: ${String(error)}`);
      }
    }
    const tempCleanup = await removeAndVerify(runDir);
    if (!tempCleanup.removed) cleanupFailures.push(`tempRoot not confirmed removed: ${tempCleanup.lastError ?? runDir}`);
    const cleanupResult: Record<string, unknown> = {
      ok: cleanupFailures.length === 0, chrome: chromeStop, tempRoot: tempCleanup, databases,
      serviceClose, warnings: cleanupWarnings, failures: cleanupFailures, recordedAt: new Date().toISOString(),
    };
    try {
      await writeFile(path.join(evidenceDir, 'cleanup.json'), JSON.stringify(cleanupResult, null, 2), 'utf8');
    } catch (error) {
      cleanupFailures.push(`cleanup.json write failed: ${String(error)}`);
      cleanupResult.ok = false;
    }
    cleanupOk = cleanupResult.ok === true;
    if (!cleanupOk) console.error('CLEANUP_FAILED', JSON.stringify(cleanupResult));
  }
  if (runError) {
    console.error('S22_BROWSER_FAILED', runError instanceof Error ? runError.message : String(runError));
    process.exitCode = 1;
    return;
  }
  if (!cleanupOk) process.exitCode = 1;
}

await main();
// 清理已逐项限时并落盘 cleanup.json；显式退出避免个别对端保活句柄拖延进程。
process.exit(process.exitCode ?? 0);
