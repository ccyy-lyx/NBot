/**
 * S23 真实浏览器与真实 S21 恢复闭环联测（M2-BIZ-12/M2-ENG-12 第 1 次）。
 * 使用真实 Fastify Hub、隔离 PostgreSQL 16.13、真实 HTTP/WS 与 Chrome；Worker 为协议替身。
 * 覆盖：同 UUID 审批/提问真实结清 → 产品恢复成功 / 开始切换后回滚换代 → 同页重新登录不刷新 →
 * 普通与精确原卡入口打开并真实决定/回答；只读原卡与恢复重连期间零旧 PATCH/自动访问/批次写。
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import WebSocket from 'ws';
import { createServer as createViteServer, type ViteDevServer } from 'vite';

type Frame = { id?: number; method?: string; params?: Record<string, unknown>; result?: unknown; error?: { message: string } };
type AuthData = { user: { id: string; username?: string; displayName?: string; role: string }; accessToken: string; refreshToken: string };
type AppBundle = {
  app: { listen: (options: { host: string; port: number }) => Promise<string>; inject: (options: object) => Promise<unknown> };
  workerHub: { isQueueDispatchReady: () => boolean };
  backupService: { saveConfig: (body: object) => Promise<unknown> };
  dbContext: { query: <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]> };
  close: () => Promise<void>;
};
type BrowserRequest = { method: string; path: string; search: string; status: number | null; at: number; error?: boolean };
type BrowserWsFrame = {
  type: string; at: number; sid?: string; dataEpoch?: string; permissionGeneration?: string;
  revision?: string; refetchAll?: boolean; affectedCount?: number;
};
type BrowserState = {
  marker: string; loadedAt: number; requests: BrowserRequest[]; wsFrames: BrowserWsFrame[];
  wsCloses: Array<{ code: number; reason: string; at: number }>; phaseMarks: Record<string, number>;
  sockets: WebSocket[];
};
type Snapshot = Record<string, unknown>;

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
  private pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  private constructor(private readonly socket: WebSocket) {
    socket.on('message', (data) => {
      const frame = JSON.parse(data.toString()) as Frame;
      if (!frame.id) return;
      const call = this.pending.get(frame.id);
      if (!call) return;
      this.pending.delete(frame.id);
      if (frame.error) call.reject(new Error(frame.error.message));
      else call.resolve(frame.result);
    });
  }
  public static async connect(endpoint: string) {
    const socket = new WebSocket(endpoint);
    await once(socket, 'open');
    return new BrowserProtocol(socket);
  }
  public async send<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<T> {
    const id = ++this.next;
    const response = new Promise<T>((resolve, reject) => { this.pending.set(id, { resolve: (value) => resolve(value as T), reject }); });
    this.socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    return response;
  }
  public close() { this.socket.close(); }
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

async function main() {
  const adminUrl = process.env.NBOT_S23_ADMIN_DATABASE_URL ?? process.env.NBOT_DISPATCH_TEST_POSTGRES_URL;
  check(adminUrl, '必须提供隔离 PostgreSQL 16.13 管理连接（NBOT_DISPATCH_TEST_POSTGRES_URL 或 NBOT_S23_ADMIN_DATABASE_URL）');
  const evidenceRoot = process.env.NBOT_S23_EVIDENCE_DIR ?? path.join(
    process.env.NBOT_EVIDENCE_ROOT ?? path.resolve('tmp'), 'M2-R2', 'S23', `browser-${Date.now()}`,
  );
  const evidenceDir = await realpath(await mkdir(evidenceRoot, { recursive: true }).then(() => evidenceRoot));
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'nbot-s23-browser-'));
  const chromeDir = path.join(tempRoot, 'chrome');
  await mkdir(chromeDir, { recursive: true });

  const serverModule = pathToFileURL(path.resolve('apps/server/src/app.ts')).href;
  const { createApp } = await import(serverModule) as {
    createApp: (options: object) => Promise<AppBundle>;
  };
  const chromePath = 'C:/Users/Administrator/AppData/Local/Google/Chrome/Application/chrome.exe';
  const chrome: ChildProcess = spawn(chromePath, [
    '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${chromeDir}`, '--no-first-run',
    '--no-default-browser-check', '--disable-background-networking', '--disable-component-update', '--disable-sync',
    '--disable-extensions', '--host-resolver-rules=MAP * ~NOTFOUND,EXCLUDE 127.0.0.1', 'about:blank',
  ], { windowsHide: true, stdio: 'ignore' });
  let protocol: BrowserProtocol | undefined;
  try {
    const active = await until(async () => {
      try { return await readFile(path.join(chromeDir, 'DevToolsActivePort'), 'utf8'); } catch { return ''; }
    }, (value) => value.includes('\n'), '隔离浏览器启动');
    const port = Number(active.split('\n')[0]);
    const version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json() as { webSocketDebuggerUrl: string };
    protocol = await BrowserProtocol.connect(version.webSocketDebuggerUrl);

    const runScenario = async (label: 'restore-success' | 'restore-rollback', rollback: boolean) => {
      const database = await createScenarioDatabase(adminUrl, label);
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
            requests: [], wsFrames: [], wsCloses: [], phaseMarks: {}, sockets: [],
          };
          const originalFetch = window.fetch.bind(window);
          window.fetch = async (...args) => {
            const raw = String(args[0]);
            const method = String(args[1]?.method || 'GET').toUpperCase();
            const parsed = new URL(raw, location.href);
            const entry = { method, path: parsed.pathname, search: parsed.search,
              status: null, at: performance.timeOrigin + performance.now() };
            window.__s23.requests.push(entry);
            try {
              const response = await originalFetch(...args);
              entry.status = response.status;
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
              if (String(url).includes('/ws/client')) {
                window.__s23.sockets.push(this);
                this.addEventListener('message', (event) => {
                  try {
                    const frame = JSON.parse(String(event.data));
                    const payload = frame && frame.payload && typeof frame.payload === 'object' ? frame.payload : {};
                    window.__s23.wsFrames.push({
                      type: String(frame.type || ''),
                      at: performance.timeOrigin + performance.now(),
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
                  window.__s23.wsCloses.push({ code: event.code, reason: event.reason, at: performance.timeOrigin + performance.now() });
                });
              }
            }
          };
          window.__s23SetInput = (placeholder, value) => {
            const input = document.querySelector('input[placeholder="' + placeholder + '"]');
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
        await delay(500);
        const afterReconnect = await browserState();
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
        const allRequests = stateFinal.requests;
        check(!readonlyPhase.some(isOldReadPatch), '只读原卡阶段出现旧 PATCH /events');
        check(!readonlyPhase.some(isVisitWrite), '只读原卡阶段出现自动访问/批次写');
        check(!restorePhase.some(isOldReadPatch), '恢复重连期间出现旧 PATCH /events');
        check(!restorePhase.some(isVisitWrite), '恢复重连期间出现自动访问/批次写');
        check(!reconnectPhase.some(isOldReadPatch), '同代重连期间出现旧 PATCH /events');
        check(!reconnectPhase.some(isVisitWrite), '同代重连期间出现自动访问/批次写');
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
            afterRestore: afterRestoreSnapshot,
            final: finalSnapshot,
          },
          restore: {
            status: restoreResponse.status,
            errorCode: restoreResponse.json.error?.code ?? null,
            requestId: restoreRequestId,
          },
          browser: {
            marker: stateFinal.marker,
            loadedAt: stateFinal.loadedAt,
            noReload: stateFinal.marker === marker && stateFinal.loadedAt === noReload.loadedAt,
            phaseMarks: stateFinal.phaseMarks,
            requests: stateFinal.requests,
            wsFrames: stateFinal.wsFrames,
            wsCloses: stateFinal.wsCloses,
            readonlyPhase,
            restorePhase,
            reconnectPhase,
            ordinaryApprovalObserved: ordinaryApproval,
            exactQuestionObserved: exactQuestion,
            finalText: await bodyText(),
          },
          assertions: {
            zeroOldReadPatchInReadonlyPhase: true,
            zeroAutoVisitOrBatchWrites: true,
            ordinaryAndExactEntriesOpened: true,
            sameGenerationReconnectFrame: reconnectConnected,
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

    const success = await runScenario('restore-success', false);
    const rollback = await runScenario('restore-rollback', true);
    const evidence = {
      generatedAt: new Date().toISOString(),
      chain: '真实 Fastify Hub + 隔离 PostgreSQL 16.13 + 真实 HTTP/WS + Chrome；Worker 为协议替身；恢复经产品 HTTP 路由',
      success,
      rollback,
    };
    await writeFile(path.join(evidenceDir, 'browser-evidence.json'), JSON.stringify(evidence, null, 2), 'utf8');
    console.log(JSON.stringify({
      ok: true, evidenceDir,
      success: { restoreStatus: success.restore.status, restoreEpoch: success.restoreEpoch, newSid: success.newSid, noReload: success.browser.noReload },
      rollback: { restoreStatus: rollback.restore.status, restoreEpoch: rollback.restoreEpoch, newSid: rollback.newSid, noReload: rollback.browser.noReload },
    }));
  } finally {
    protocol?.close();
    chrome.kill();
    await rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  process.exitCode = 1;
});
