import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import pg from 'pg';
import { createWorktree } from '../../../packages/worker/src/runtime/worktreeManager.js';
import { createApp } from '../src/app.js';
import type { DbContext, DbTx } from '../src/db/index.js';
import { CodeSendDispatcher, type ReconcileResult } from '../src/services/codeSendDispatcher.js';
import { computePermissionGeneration } from '../src/services/codeAttentionProtocol.js';
import { OWNERSHIP_INVALID_CANCEL_REASON } from '../src/services/workerDeviceDispatch.js';
import { listProjectRevocations, recordProjectRevocation } from '../src/services/codeProjectRevocations.js';
import { createSessionWorktree } from '../src/services/codeWorktree.js';
import { dispatchDatabaseUrl } from './dispatchDatabase.js';

type WireFrame = { type: string; payload?: Record<string, unknown>; reqId?: string; method?: string; params?: Record<string, unknown> };
const postgresOnly = it.runIf(Boolean(process.env.NBOT_DISPATCH_TEST_POSTGRES_URL));

function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((release) => { resolve = release; });
  return { promise, resolve };
}

let testHome: string;
beforeEach(async () => {
  testHome = await realpath(await mkdtemp(path.join(tmpdir(), 'nbot-dispatch-inbound-')));
  vi.stubEnv('NBOT_HOME', testHome);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(testHome, { recursive: true, force: true });
});

async function fixture(modern = true, controlledLease = false) {
  const workerToken = randomUUID();
  const databaseUrl = await dispatchDatabaseUrl();
  let startupSweep: Promise<ReconcileResult> | undefined;
  // P-01 手动推进租约时间。保留启动扫描，禁止定时器与显式扫描争抢，并等待启动扫描完成。
  const startup = controlledLease ? vi.spyOn(CodeSendDispatcher.prototype, 'start').mockImplementation(function (this: CodeSendDispatcher) {
    startupSweep = this.reconcileSweep();
  }) : undefined;
  const bundle = await createApp({ databaseUrl, logger: false, workerGraceMs: 80,
    masterKey: randomUUID(), jwtSecret: randomUUID(), workerToken }).finally(() => startup?.mockRestore());
  await startupSweep;
  const { dbContext: db, workerHub } = bundle;
  const receiptStoreId = randomUUID();
  const installId = randomUUID();
  const owner = await bundle.app.inject({ method: 'POST', url: '/api/v1/auth/setup-owner',
    payload: { username: `owner_${installId.slice(0, 8)}`, displayName: 'Owner', password: `Abc-${randomUUID()}` } });
  expect(owner.statusCode).toBe(201);
  const headers = { authorization: `Bearer ${owner.json().data.accessToken}` };
  const post = (endpoint: string, payload: Record<string, unknown> = {}) => bundle.app.inject({
    method: 'POST', url: `/api/v1/code/${endpoint}`, headers, payload,
  });
  const address = await bundle.app.listen({ host: '127.0.0.1', port: 0 });
  const frames: WireFrame[] = [];
  const rpcHandlers = new Map<string, (params: Record<string, unknown>) => unknown>();
  let pendingRecovery: (() => void) | undefined;
  let pauseRecovery = false;
  let socket: WebSocket | undefined;
  const connect = async (installation: string = installId, registration?: { nodeKey: string; ready?: boolean }) => {
    const previous = workerHub.captureCodeDispatchConnection()?.identity;
    const ws = new WebSocket(`${address.replace('http:', 'ws:')}/ws/worker`, { headers: { 'x-worker-token': workerToken } });
    socket = ws;
    ws.on('message', (raw) => {
      const frame = JSON.parse(raw.toString()) as WireFrame;
      frames.push(frame);
      const respond = (data: unknown) => {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'rpc.response', reqId: frame.reqId, ok: true, data }));
      };
      const reply = () => respond({ status: 'recovered' });
      const handler = frame.method && rpcHandlers.get(frame.method);
      const syncReply = () => respond({ authorizedDirs: frame.params?.authorizedDirs ?? [], authorizationApplied: true });
      if (frame.method === 'code.recovery.resume' && pauseRecovery) pendingRecovery = reply;
      else if (handler) {
        void Promise.resolve().then(() => handler(frame.params ?? {})).then(respond).catch((error: unknown) => {
          if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'rpc.response', reqId: frame.reqId, ok: false,
            error: error instanceof Error ? error.message : String(error) }));
        });
      }
      else if (frame.reqId) {
        if (frame.method === 'projects.sync_dirs') syncReply();
        else reply();
      }
    });
    await new Promise<void>((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
    ws.send(JSON.stringify({ type: 'worker.hello', payload: { installId: installation,
      nodeKey: registration?.nodeKey ?? `probe-${installation.slice(0, 8)}`,
      agents: { codex: { ready: true } }, authorizationSync: 3, ...(modern ? { dispatchProtocol: 1, receiptStoreId } : {}) } }));
    if (registration?.ready === false) return ws;
    await vi.waitFor(() => {
      expect(workerHub.captureCodeDispatchConnection()?.identity).not.toBe(previous);
      expect(workerHub.isQueueDispatchReady()).toBe(true);
    }, { timeout: 5000 });
    return ws;
  };
  await connect();
  const nodeId = workerHub.captureCodeDispatchConnection()!.nodeId;
  const project = await post('projects', { name: 'probe', absPath: testHome });
  expect(project.statusCode).toBe(201);
  expect(project.json().data.workerNodeId).toBe(nodeId);
  const projectId = project.json().data.id as string;
  const session = async (status = 'idle') => {
    const created = await post('sessions', { projectId, agentId: 'codex', permissionMode: 'approval', runtimeKind: 'acp' });
    expect(created.statusCode).toBe(201);
    const id = created.json().data.id as string;
    if (status !== 'idle') await db.query('UPDATE code_sessions SET status=$2 WHERE id=$1', [id, status]);
    return id;
  };
  const send = (type: string, payload: Record<string, unknown>) => socket!.send(JSON.stringify({ type, payload }));
  const stream = async (payload: Record<string, unknown>) => {
    const eventId = String(payload.eventId ?? randomUUID());
    send('code.stream', { ...payload, eventId });
    await vi.waitFor(() => expect(frames.some(({ type, payload }) => type === 'code.stream_ack' && payload?.eventId === eventId)).toBe(true),
      { timeout: 5000 });
    return eventId;
  };
  const disconnect = async () => {
    if (socket) {
      if (socket.readyState !== WebSocket.CLOSED) {
        const closed = new Promise<void>((resolve) => socket!.once('close', resolve));
        socket.close();
        await closed;
      }
      socket = undefined;
    }
  };
  const close = async () => {
    await disconnect();
    await bundle.close();
  };
  return { bundle, db, databaseUrl, address, workerToken, installId, nodeId, projectId, headers, receiptStoreId, connect, disconnect, session, post, send, stream, frames, workerHub, close, rpcHandlers,
    holdRecovery() { pauseRecovery = true; }, resumeRecovery() { pauseRecovery = false; pendingRecovery?.(); } };
}

async function setActive(db: DbContext, sessionId: string, clientMsgId: string, seq: string, runId: string | null = null) {
  await db.query(`UPDATE code_sessions SET status='running', dispatch_seq=$2, active_dispatch_seq=$2,
    active_dispatch_client_msg_id=$3, active_run_id=$4 WHERE id=$1`, [sessionId, seq, clientMsgId, runId]);
  await db.query(`INSERT INTO code_messages (code_session_id,sender_type,content,client_msg_id,dispatch_seq,
    dispatch_transport_state,dispatch_run_id) VALUES ($1,'owner','input',$2,$3,'invoked',$4)`,
    [sessionId, clientMsgId, seq, runId]);
}

describe('Code 派发入站所有权（真实 WebSocket）', () => {
  it('P-05 换安装登记期间的控制指令留待原安装重连处理', async () => {
    const h = await fixture();
    const gate = barrier();
    const reached = barrier();
    const query = h.db.query.bind(h.db);
    const spy = vi.spyOn(h.db, 'query').mockImplementation(async (sql, args) => {
      if (sql.includes('SELECT id, agents_status FROM worker_nodes')) {
        reached.resolve();
        await gate.promise;
      }
      return query(sql, args);
    });
    try {
      const id = await h.session();
      expect((await h.post(`sessions/${id}/messages`, { content: 'a', clientMsgId: 'a' })).statusCode).toBe(201);
      const switching = h.connect(randomUUID());
      await reached.promise;
      const duringRegistration = h.workerHub.captureCodeDispatchConnection();
      expect((await h.post(`sessions/${id}/abort`, { force: true })).statusCode).toBe(200);
      gate.resolve();
      await switching;
      expect(duringRegistration).toBeNull();
      expect(h.frames.some(({ type }) => type === 'code.abort_session')).toBe(false);
      expect((await h.post(`sessions/${id}/messages`, { content: 'b', clientMsgId: 'b' })).statusCode).toBe(409);
      const before = h.frames.filter(({ method }) => method === 'projects.add_dir').length;
      const prior = await h.post('projects', { name: 'probe', absPath: testHome });
      expect(prior.statusCode).toBe(200);
      expect(prior.json().data.workerNodeId).toBe(h.nodeId);
      expect(h.frames.filter(({ method }) => method === 'projects.add_dir')).toHaveLength(before);
      await h.connect();
      await vi.waitFor(() => expect(h.frames.find(({ type }) => type === 'code.abort_session')?.payload)
        .toMatchObject({ sessionId: id, stopEpoch: '1' }));
    } finally {
      gate.resolve();
      spy.mockRestore();
      await h.close();
    }
  });

  it('P-04 子任务发布确认丢失，保留接单对账资格，重连后只补派未开始的任务', async () => {
    const h = await fixture();
    const observer = h.db.driver === 'postgres' ? new pg.Client({ connectionString: h.databaseUrl }) : null;
    try {
      await observer?.connect();
      const parentSessionId = await h.session();
      await h.post(`sessions/${parentSessionId}/messages`, { content: 'parent', clientMsgId: 'parent' });
      const orchestrator = h.bundle.subagentOrchestrator;
      const create = (key: string) => orchestrator.createDelegatedTask({ parentSessionId, prompt: key, title: key,
        permissionMode: 'readonly', idempotencyKey: key });
      const transact = h.db.withTransaction.bind(h.db);
      let injected = false;
      const spy = vi.spyOn(h.db, 'withTransaction').mockImplementation(async (work) => {
        let publishing = false;
        const result = await transact((tx) => {
          const query: DbTx['query'] = (sql, args) => {
            if (sql.includes("dispatch_transport_state = 'call_pending'") && String(args?.[1]).startsWith('subagent-run:')) publishing = true;
            return tx.query(sql, args);
          };
          return work({ ...tx, query });
        });
        if (publishing) {
          injected = true;
          throw new Error('模拟子任务发布确认丢失');
        }
        return result;
      });
      const first = await create('first');
      await orchestrator.dispatchReadyChildren(parentSessionId);
      spy.mockRestore();
      expect(injected).toBe(true);
      const sql = `SELECT r.status,m.dispatch_transport_state,s.active_dispatch_client_msg_id FROM code_subagent_runs r
        JOIN code_sessions s ON s.id=r.child_session_id JOIN code_messages m ON m.code_session_id=s.id
        WHERE r.id=$1 AND m.client_msg_id=$2`;
      const args = [first.run.id, `subagent-run:${first.run.id}`];
      const rows = observer ? (await observer.query(sql, args)).rows : await h.db.query(sql, args);
      expect(rows).toEqual([{ status: 'running', dispatch_transport_state: 'call_pending', active_dispatch_client_msg_id: args[1] }]);
      const hold = vi.spyOn(h.workerHub, 'isRunDispatchReady').mockReturnValue(false);
      const queued = await create('queued');
      hold.mockRestore();
      await h.connect();
      const childRuns = () => h.frames.filter((f) => f.type === 'code.run_turn' && f.payload?.sessionId !== parentSessionId);
      await vi.waitFor(() => expect(childRuns().map((f) => f.payload?.sessionId)).toEqual([queued.childSessionId]));
      await h.bundle.codeSendDispatcher.reconcileSweep(Date.now() + 100_000);
      const probe = await vi.waitFor(() => {
        const request = h.frames.find((f) => f.type === 'code.queue_receipt_probe' && f.payload?.sessionId === first.childSessionId);
        expect(request).toBeDefined();
        return request!.payload!;
      });
      h.send('code.queue_receipt_result', { ...probe, found: false });
      await vi.waitFor(async () => expect((await orchestrator.listSubagents(parentSessionId)).find((run) => run.id === first.run.id)?.status)
        .toBe('interrupted_offline'));
      expect(childRuns()).toHaveLength(1);
    } finally {
      vi.restoreAllMocks();
      await observer?.end();
      await h.close();
    }
  });

  it('可写子任务发布回报与读回均丢失时保留真实 worktree，在线对账后复用', async () => {
    const h = await fixture();
    const transact = h.db.withTransaction.bind(h.db);
    const orchestrator = h.bundle.subagentOrchestrator;
    const worktreeEntered = barrier();
    const allowWorktree = barrier();
    try {
      execFileSync('git', ['init', '-q', '-b', 'fixture', testHome], { windowsHide: true });
      await writeFile(path.join(testHome, 'base.txt'), 'base');
      execFileSync('git', ['-C', testHome, 'add', '--', 'base.txt'], { windowsHide: true });
      execFileSync('git', ['-C', testHome, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
        '-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture'], { windowsHide: true });
      h.rpcHandlers.set('worktree.create', async ({ repoPath, sessionId }) => {
        worktreeEntered.resolve();
        await allowWorktree.promise;
        return createWorktree({ repoPath: String(repoPath), sessionId: String(sessionId), nbotHome: testHome });
      });
      const parentSessionId = await h.session('running');
      const child = await orchestrator.createDelegatedTask({ parentSessionId, prompt: 'write',
        permissionMode: 'approval', idempotencyKey: 'write-fault' });
      expect(child.run.writable).toBe(true);
      await h.db.query(`UPDATE code_sessions SET status='waiting_subagent' WHERE id=$1`, [parentSessionId]);
      const dispatch = orchestrator.dispatchReadyChildren(parentSessionId);
      await Promise.race([worktreeEntered.promise, dispatch.then(() => { throw new Error('未发起 worktree RPC'); })]);
      let lostPublication = false;
      let lostReadback = false;
      const injected = vi.spyOn(h.db, 'withTransaction').mockImplementation(<T>(work: (tx: DbTx) => Promise<T>) => transact((tx) => {
        const query: DbTx['query'] = async <R extends Record<string, unknown>>(sql: string, params?: unknown[]) => {
          const rows = await tx.query<R>(sql, params);
          const input = `subagent-run:${child.run.id}`;
          if (!lostPublication && sql.includes("dispatch_transport_state = 'call_pending'") && params?.[1] === input) {
            lostPublication = true;
            throw new Error('发布事务未提交，调用方未收到确认');
          }
          if (lostPublication && !lostReadback && sql.includes('FROM code_messages') && params?.[1] === input) {
            lostReadback = true;
            throw new Error('读回连接中断');
          }
          return rows;
        };
        return work({ ...tx, query });
      }));
      allowWorktree.resolve();
      await dispatch;
      injected.mockRestore();
      expect({ lostPublication, lostReadback }).toEqual({ lostPublication: true, lostReadback: true });
      const [retained] = await h.db.query<{ worktree_path: string; worktree_status: string; worktree_error: string | null; status: string }>(
        `SELECT s.worktree_path,s.worktree_status,s.worktree_error,r.status FROM code_sessions s JOIN code_subagent_runs r
          ON r.child_session_id=s.id WHERE r.id=$1`, [child.run.id]);
      expect(retained).toMatchObject({ worktree_status: 'ready', worktree_error: null, status: 'running' });
      expect(await readFile(path.join(retained.worktree_path, 'base.txt'), 'utf8')).toBe('base');
      expect(h.frames.filter((f) => f.type === 'code.run_turn')).toHaveLength(0);
      await h.db.query(`UPDATE code_subagent_runs SET updated_at=NOW()-INTERVAL '3 minutes' WHERE id=$1`, [child.run.id]);
      await orchestrator.reconcileDispatches();
      await vi.waitFor(() => expect(h.frames.filter((f) => f.type === 'code.run_turn').map((f) => f.payload?.cwd))
        .toEqual([retained.worktree_path]), { timeout: 5000 });
      expect(h.frames.filter((f) => f.method === 'worktree.create')).toHaveLength(1);
      expect(h.frames.filter((f) => f.method === 'worktree.remove')).toHaveLength(0);
    } finally {
      allowWorktree.resolve();
      vi.restoreAllMocks();
      await h.close();
    }
  });

  it('上线补派碰到慢 worktree 时共享子任务扫描，普通队首先发出', async () => {
    const h = await fixture();
    const orchestrator = h.bundle.subagentOrchestrator;
    const allowRpc = barrier();
    const entered = barrier();
    try {
      h.rpcHandlers.set('worktree.create', async () => {
        entered.resolve();
        await allowRpc.promise;
        return { path: testHome, branch: 'fixture-worktree' };
      });
      const parentSessionId = await h.session('running');
      const child = await orchestrator.createDelegatedTask({ parentSessionId, prompt: 'slow',
        permissionMode: 'approval', idempotencyKey: 'slow-child' });
      await h.db.query(`UPDATE code_sessions SET status='waiting_subagent' WHERE id=$1`, [parentSessionId]);
      const ordinary = await h.session();
      await h.disconnect();
      expect((await h.post(`sessions/${ordinary}/send-queue`, { content: 'ordinary', clientMsgId: 'ordinary' })).statusCode).toBe(201);
      await h.connect();
      const scan = orchestrator.dispatchQueuedChildren();
      await Promise.race([entered.promise, scan.then(() => { throw new Error('子任务扫描未进入慢 RPC'); })]);
      expect(orchestrator.dispatchQueuedChildren()).toBe(scan);
      await vi.waitFor(() => expect(h.frames.filter((f) => f.type === 'code.run_turn').map((f) => f.payload?.sessionId))
        .toEqual([ordinary]), { timeout: 5000 });
      expect(h.frames.filter((f) => f.method === 'worktree.create')).toHaveLength(1);
      allowRpc.resolve();
      await scan;
      await vi.waitFor(() => expect(h.frames.filter((f) => f.type === 'code.run_turn').map((f) => f.payload?.sessionId))
        .toEqual([ordinary, child.childSessionId]), { timeout: 5000 });
    } finally {
      allowRpc.resolve();
      await h.close();
    }
  });

  it('P-05 父停止提交后才创建的另一批子任务可继续运行', async () => {
    const h = await fixture();
    try {
      const parentSessionId = await h.session('running');
      const orchestrator = h.bundle.subagentOrchestrator;
      const create = (key: string) => orchestrator.createDelegatedTask({ parentSessionId, prompt: key, title: key,
        permissionMode: 'readonly', idempotencyKey: key });
      const old = await create('old-batch');
      await orchestrator.dispatchReadyChildren(parentSessionId);
      const transact = h.db.withTransaction.bind(h.db);
      let saved = false;
      const spy = vi.spyOn(h.db, 'withTransaction').mockImplementation(async (work) => {
        const result = await transact(work);
        if (!saved && (result as { sessionId?: string })?.sessionId === parentSessionId) {
          saved = true;
          // 在父事务提交和级联钩子之间插入新批次，模拟另一端已获准开始。
          await h.db.query(`UPDATE code_sessions SET status='running', dispatch_seq=dispatch_seq+1 WHERE id=$1`, [parentSessionId]);
          const fresh = await h.session();
          await h.db.query(`UPDATE code_sessions SET parent_session_id=$1 WHERE id=$2`, [parentSessionId, fresh]);
          await h.db.query(`INSERT INTO code_subagent_runs(parent_session_id,child_session_id,title,prompt,idempotency_key)
            VALUES ($1,$2,'new','new','new-batch')`, [parentSessionId, fresh]);
        }
        return result;
      });
      expect((await h.post(`sessions/${parentSessionId}/abort`, { force: true })).statusCode).toBe(200);
      spy.mockRestore();
      expect(saved).toBe(true);
      await orchestrator.dispatchReadyChildren(parentSessionId);
      const rows = await orchestrator.listSubagents(parentSessionId);
      expect(rows.find((r) => r.id === old.run.id)?.status).toBe('canceled');
      expect(rows.find((r) => r.title === 'new')?.status).toBe('running');
    } finally {
      vi.restoreAllMocks();
      await h.close();
    }
  });

  it('已结算的子会话通过消息发起独立新轮，根会话的旧停止不拦派生', async () => {
    const h = await fixture();
    try {
      const root = await h.session('running');
      const child = await h.session();
      await h.db.query('UPDATE code_sessions SET parent_session_id=$1,root_session_id=$1,depth=1 WHERE id=$2', [root, child]);
      await h.db.query(`INSERT INTO code_subagent_runs(parent_session_id,child_session_id,title,prompt,status,idempotency_key,awaited)
        VALUES ($1,$2,'completed child','original','done','closed-child',FALSE)`, [root, child]);
      expect((await h.post(`sessions/${root}/abort`, { force: true })).statusCode).toBe(200);
      expect(await h.db.query(`SELECT status,dispatch_stop_epoch=dispatch_stop_ack_epoch AS settled FROM code_sessions WHERE id=$1`, [root]))
        .toEqual([{ status: 'aborted', settled: true }]);
      expect((await h.post(`sessions/${child}/messages`, { content: 'follow-up', clientMsgId: 'fresh-child' })).statusCode).toBe(201);
      const orchestrator = h.bundle.subagentOrchestrator;
      const delegated = await orchestrator.createDelegatedTask({ parentSessionId: child, parentClientMsgId: 'fresh-child',
        prompt: 'new analysis', permissionMode: 'readonly', idempotencyKey: 'fresh-grandchild' });
      await orchestrator.dispatchReadyChildren(child);
      await vi.waitFor(() => expect(h.frames.filter((frame) => frame.type === 'code.run_turn' && frame.payload?.sessionId === delegated.childSessionId)).toHaveLength(1));
      expect((await orchestrator.listSubagents(child))[0].status).toBe('running');
    } finally {
      await h.close();
    }
  });

  it.each(['online', 'restart', 'notice-error'] as const)('子任务接收过期按批次汇总（%s）', async (scenario) => {
    const h = await fixture(true, true);
    try {
      const parent = await h.session('running');
      const orchestrator = h.bundle.subagentOrchestrator;
      const child = await orchestrator.createDelegatedTask({ parentSessionId: parent, prompt: 'unknown receipt',
        permissionMode: 'readonly', idempotencyKey: 'no-receipt' });
      const sibling = await orchestrator.createDelegatedTask({ parentSessionId: parent, prompt: 'sibling result',
        permissionMode: 'readonly', idempotencyKey: 'sibling' });
      await orchestrator.dispatchReadyChildren(parent);
      await h.db.query(`UPDATE code_sessions SET status='waiting_subagent' WHERE id=$1`, [parent]);
      const dispatched = () => h.frames.filter((f) => f.type === 'code.run_turn' && f.payload?.sessionId === child.childSessionId);
      await vi.waitFor(() => expect(dispatched()).toHaveLength(1));
      const siblingTurn = h.frames.find((f) => f.type === 'code.run_turn' && f.payload?.sessionId === sibling.childSessionId)!;
      expect(siblingTurn).toBeDefined();
      const siblingRunId = randomUUID();
      await h.stream({ sessionId: sibling.childSessionId, clientMsgId: siblingTurn.payload!.clientMsgId,
        dispatchSeq: siblingTurn.payload!.dispatchSeq, runId: siblingRunId, kind: 'text', content: '同批兄弟结果' });
      const now = Date.now();
      await h.bundle.codeSendDispatcher.reconcileSweep(now + 100_000);
      await vi.waitFor(() => expect(h.frames.filter((f) => f.type === 'code.queue_receipt_probe' && f.payload?.sessionId === child.childSessionId)).toHaveLength(1));
      expect((await orchestrator.listSubagents(parent))[0].status).toBe('running');
      if (scenario === 'restart') {
        // 扫描只登记后台结算；回调失败（模拟封口后 Hub 退出）不拖垮扫描，数据库封口证据保留给定时对账补偿。
        const disconnect = vi.spyOn(orchestrator, 'onSessionDispatchInterrupted').mockRejectedValueOnce(new Error('fixture: Hub exited after sealing input'));
        await h.bundle.codeSendDispatcher.reconcileSweep(now + 190_000);
        await h.bundle.codeSendDispatcher.drainPendingSettlements();
        expect(disconnect).toHaveBeenCalledTimes(1);
        disconnect.mockRestore();
        expect((await orchestrator.listSubagents(parent)).find(({ id }) => id === child.run.id)?.status).toBe('running');
        // 迟到的离线钩子和通用超时扫描都必须把已封口的输入交给精确对账。
        await h.db.query(`UPDATE code_subagent_runs SET started_at=NOW()-INTERVAL '31 minutes' WHERE id=$1`, [child.run.id]);
        await Promise.all([orchestrator.onWorkerOffline(h.nodeId), orchestrator.expireTimedOutRuns()]);
        expect((await orchestrator.listSubagents(parent)).find(({ id }) => id === child.run.id)?.status).toBe('running');
        expect(await h.db.query('SELECT status FROM code_sessions WHERE id=$1', [parent])).toEqual([{ status: 'waiting_subagent' }]);
        await Promise.all([orchestrator.reconcile(false), orchestrator.reconcileDispatches()]);
      } else if (scenario === 'notice-error') {
        const transaction = h.db.withTransaction.bind(h.db);
        let failed = false;
        const spy = vi.spyOn(h.db, 'withTransaction').mockImplementation((work) => transaction((tx) => work({
          ...tx, query: async (sql, args) => {
            if (!failed && args?.some((arg) => typeof arg === 'string' && arg.startsWith(`subagent-notice:${child.run.id}:`))) {
              failed = true;
              throw new Error('fixture: parent notice insert failed');
            }
            return tx.query(sql, args);
          },
        })));
        await h.bundle.codeSendDispatcher.reconcileSweep(now + 190_000);
        await h.bundle.codeSendDispatcher.drainPendingSettlements();
        expect(failed).toBe(true);
        spy.mockRestore();
        expect((await orchestrator.listSubagents(parent)).find(({ id }) => id === child.run.id)?.status).toBe('running');
        await Promise.all([orchestrator.reconcileDispatches(), orchestrator.reconcileDispatches()]);
      } else {
        await h.bundle.codeSendDispatcher.reconcileSweep(now + 190_000);
        await h.bundle.codeSendDispatcher.drainPendingSettlements();
      }
      expect((await orchestrator.listSubagents(parent)).find(({ id }) => id === child.run.id))
        .toMatchObject({ status: 'interrupted_offline', awaited: true });
      expect(await h.db.query('SELECT status FROM code_sessions WHERE id=$1', [parent])).toEqual([{ status: 'waiting_subagent' }]);
      expect(await h.db.query('SELECT content FROM code_messages WHERE code_session_id=$1 AND sender_type=$2', [parent, 'system']))
        .toContainEqual({ content: expect.stringContaining('接收对账已到期，子任务执行结果未知') });
      expect(await h.db.query(`SELECT dispatch_close_reason FROM code_messages WHERE code_session_id=$1 AND client_msg_id=$2`,
        [child.childSessionId, `subagent-run:${child.run.id}`])).toEqual([{ dispatch_close_reason: 'interrupted' }]);
      await h.bundle.codeSendDispatcher.reconcileSweep(now + 200_000);
      expect(dispatched()).toHaveLength(1);
      await Promise.all([
        h.stream({ sessionId: sibling.childSessionId, clientMsgId: siblingTurn.payload!.clientMsgId,
          dispatchSeq: siblingTurn.payload!.dispatchSeq, runId: siblingRunId, kind: 'done', content: '同批兄弟结果' }),
        orchestrator.reconcileDispatches(),
      ]);
      await vi.waitFor(() => expect(h.frames.filter((f) => f.type === 'code.run_turn' &&
        f.payload?.sessionId === parent && String(f.payload.clientMsgId).startsWith('subagent-wake:'))).toHaveLength(1));
      const summary = await h.db.query<{ content: string }>(`SELECT content FROM code_messages WHERE code_session_id=$1
        AND sender_type='system' AND client_msg_id LIKE 'subagent-wake:%'`, [parent]);
      expect(summary).toHaveLength(1);
      expect(summary[0].content).toContain('接收对账已到期，子任务执行结果未知');
      expect(summary[0].content).toContain('同批兄弟结果');
      expect((await orchestrator.listSubagents(parent)).map(({ awaited }) => awaited)).toEqual([false, false]);
      expect(dispatched()).toHaveLength(1);
    } finally {
      await h.close();
    }
  });

  postgresOnly('历史空 install_id 并发认领不把先提交行复用给另一安装', async () => {
    const h = await fixture();
    const observer = new pg.Client({ connectionString: h.databaseUrl });
    const selected = [barrier(), barrier()];
    const allowClaim = [barrier(), barrier()];
    const registrations: string[] = [randomUUID(), randomUUID()];
    const backends: number[] = [];
    const transact = h.db.withTransaction.bind(h.db);
    const registration = vi.spyOn(h.db, 'withTransaction');
    try {
      await observer.connect();
      await h.db.query(`INSERT INTO worker_nodes(node_key,hostname,platform,install_id,online)
        VALUES ('shared-legacy','legacy','linux',NULL,FALSE)`);
      const legacy = (await h.db.query<{ id: string }>(`SELECT id FROM worker_nodes WHERE node_key='shared-legacy'`))[0].id;
      registration.mockImplementation(<T>(work: (tx: DbTx) => Promise<T>) => transact((tx) => {
        const query: DbTx['query'] = async <R extends Record<string, unknown>>(sql: string, params?: unknown[]) => {
          const rows = await tx.query<R>(sql, params);
          const index = registrations.indexOf(String(params?.[1]));
          if (index >= 0 && sql.startsWith('SELECT id,install_id FROM worker_nodes')) {
            expect(rows).toEqual([{ id: legacy, install_id: null }]);
            backends[index] = (await tx.query<{ pid: number }>('SELECT pg_backend_pid() AS pid'))[0].pid;
            selected[index].resolve();
            await allowClaim[index].promise;
          }
          return rows;
        };
        return work({ ...tx, query });
      }));
      await h.connect(registrations[0], { nodeKey: 'shared-legacy', ready: false });
      await selected[0].promise;
      await h.connect(registrations[1], { nodeKey: 'shared-legacy', ready: false });
      await selected[1].promise;
      expect(new Set(backends).size).toBe(2);
      allowClaim[0].resolve();
      await vi.waitFor(async () => expect((await observer.query('SELECT install_id FROM worker_nodes WHERE id=$1', [legacy])).rows)
        .toEqual([{ install_id: registrations[0] }]), { timeout: 5000 });
      allowClaim[1].resolve();
      await vi.waitFor(() => expect(h.workerHub.isQueueDispatchReady()).toBe(true), { timeout: 5000 });
      const rows = await h.db.query<{ id: string; install_id: string }>(`SELECT id,install_id FROM worker_nodes WHERE node_key='shared-legacy'`);
      expect(rows).toHaveLength(2);
      expect(rows).toContainEqual({ id: legacy, install_id: registrations[0] });
      expect(rows).toContainEqual({ id: h.workerHub.captureCodeDispatchConnection()?.nodeId, install_id: registrations[1] });
    } finally {
      for (const release of allowClaim) release.resolve();
      registration.mockRestore();
      await observer.end();
      await h.close();
    }
  }, 30_000);

  postgresOnly('父停止与真实双连接孙任务创建交错时祖先锁拦截旧批次', async () => {
    const h = await fixture();
    const observer = new pg.Client({ connectionString: h.databaseUrl });
    const stopHasRootLock = barrier();
    const allowStopToCommit = barrier();
    const creationReadAncestors = barrier();
    let stopping: ReturnType<typeof h.post> | undefined;
    let delegated: ReturnType<typeof h.bundle.subagentOrchestrator.createDelegatedTask> | undefined;
    const transaction = h.db.withTransaction.bind(h.db);
    const original = vi.spyOn(h.db, 'withTransaction');
    const query = h.db.query.bind(h.db);
    const queries = vi.spyOn(h.db, 'query');
    try {
      await observer.connect();
      const root = await h.session('running');
      const child = await h.session('running');
      await h.db.query('UPDATE code_sessions SET parent_session_id=$1,root_session_id=$1,depth=1 WHERE id=$2', [root, child]);
      await h.db.query(`INSERT INTO code_subagent_runs(parent_session_id,child_session_id,title,prompt,status,idempotency_key)
        VALUES ($1,$2,'child','child','running','before-grandchild')`, [root, child]);
      queries.mockImplementation(async (sql, params) => {
        const result = await query(sql, params);
        if (sql.includes('WITH RECURSIVE lineage') && params?.[0] === child) creationReadAncestors.resolve();
        return result;
      });
      let rootStopPid = 0;
      original.mockImplementation(<T>(fn: (tx: DbTx) => Promise<T>) => transaction(async (tx) => {
        const result = await fn(tx);
        if (result && typeof result === 'object' && 'sessionId' in result && result.sessionId === root && 'canceledRunIds' in result) {
          const [backend] = await tx.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
          rootStopPid = backend.pid;
          stopHasRootLock.resolve();
          await allowStopToCommit.promise;
        }
        return result;
      }));
      // 另一条物理连接持根行锁。阻止创建请求的锁必须是根会话的派发锁，不能等到外键插入才卡住。
      await observer.query('BEGIN');
      await observer.query('SELECT id FROM code_sessions WHERE id=$1 FOR UPDATE', [root]);
      const observerPid = (await observer.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      stopping = h.post(`sessions/${root}/abort`, { force: true });
      await vi.waitFor(async () => {
        await observer.query('SELECT pg_stat_clear_snapshot()');
        const blocked = await observer.query(`SELECT pid FROM pg_stat_activity WHERE datname=current_database()
          AND $1=ANY(pg_blocking_pids(pid)) AND query LIKE '%FOR UPDATE OF s%'`, [observerPid]);
        expect(blocked.rowCount).toBe(1);
      }, { timeout: 5000 });
      await observer.query('COMMIT');
      await Promise.race([stopHasRootLock.promise, stopping.then(() => { throw new Error('未进入未提交的根停止事务'); })]);
      delegated = h.bundle.subagentOrchestrator.createDelegatedTask({ parentSessionId: child, prompt: 'grandchild',
        idempotencyKey: 'grandchild-race', permissionMode: 'readonly' });
      const rejected = expect(delegated).rejects.toMatchObject({ statusCode: 409, code: 'SESSION_BUSY' });
      void rejected.catch(() => undefined);
      await Promise.race([creationReadAncestors.promise, delegated.then(() => { throw new Error('孙任务越过未提交的根停止'); })]);
      // 读取真实事务的未提交状态与根锁持有者，再放行提交以保持确定的前后顺序。
      expect((await observer.query('SELECT status FROM code_sessions WHERE id=$1', [root])).rows).toEqual([{ status: 'running' }]);
      expect((await observer.query('SELECT pid FROM pg_stat_activity WHERE pid=$1 AND state=\'idle in transaction\'', [rootStopPid])).rowCount).toBe(1);
      allowStopToCommit.resolve();
      expect((await stopping).statusCode).toBe(200);
      await rejected;
      expect(await h.db.query(`SELECT id FROM code_subagent_runs WHERE idempotency_key='grandchild-race'`)).toEqual([]);
      expect(await h.db.query(`SELECT id FROM code_sessions WHERE parent_session_id=$1 AND depth=2`, [child])).toEqual([]);
      expect((await h.bundle.subagentOrchestrator.listSubagents(root)).find((row) => row.childSessionId === child)?.status).toBe('canceled');
    } finally {
      allowStopToCommit.resolve();
      await observer.query('ROLLBACK').catch(() => undefined);
      await Promise.allSettled([stopping, delegated]);
      original.mockRestore();
      queries.mockRestore();
      await observer.end();
      await h.close();
    }
  });

  it('恢复后单停子任务保留普通排队追问并后台取消级联后代', async () => {
    const h = await fixture();
    const ready = vi.spyOn(h.workerHub, 'isQueueDispatchReady').mockReturnValue(false);
    try {
      const root = await h.session('running');
      const child = await h.session('running');
      const grandchild = await h.session('running');
      await h.db.query('UPDATE code_sessions SET parent_session_id=$1,root_session_id=$2,depth=1 WHERE id=$3', [root, root, child]);
      await h.db.query('UPDATE code_sessions SET parent_session_id=$1,root_session_id=$2,depth=2 WHERE id=$3', [child, root, grandchild]);
      await h.db.query(`INSERT INTO code_subagent_runs(parent_session_id,child_session_id,title,prompt,status,idempotency_key)
        VALUES ($1,$2,'child','child','running','direct-stop-child')`, [root, child]);
      await h.db.query(`INSERT INTO code_subagent_runs(parent_session_id,child_session_id,title,prompt,status,idempotency_key)
        VALUES ($1,$2,'grandchild','grandchild','running','direct-stop-grandchild')`, [child, grandchild]);
      await h.db.query(`INSERT INTO code_send_queue(code_session_id,client_msg_id,content,position)
        VALUES ($1,'ordinary-question-1','follow-up',1),($1,'ordinary-question-2','follow-up',2),($2,'cascade-question','follow-up',1)`, [child, grandchild]);
      // 停止提交后模拟进程未执行路由钩子，后台只从库中恢复停止范围。
      const finish = vi.spyOn(h.bundle.subagentOrchestrator, 'finishStoppedRuns').mockResolvedValueOnce(undefined);
      const stopped = await h.post(`sessions/${child}/abort`, { force: true });
      expect(stopped.statusCode).toBe(200);
      expect(finish).toHaveBeenCalledTimes(1);
      finish.mockRestore();
      expect((await h.bundle.subagentOrchestrator.listSubagents(root))[0].status).toBe('running');
      await h.bundle.subagentOrchestrator.reconcile();
      expect(await h.db.query(`SELECT status,client_msg_id FROM code_send_queue WHERE code_session_id=$1 ORDER BY position`, [child]))
        .toEqual([{ status: 'queued', client_msg_id: 'ordinary-question-1' }, { status: 'queued', client_msg_id: 'ordinary-question-2' }]);
      expect(await h.db.query(`SELECT status FROM code_send_queue WHERE code_session_id=$1`, [grandchild])).toEqual([{ status: 'canceled' }]);
      expect((await h.bundle.subagentOrchestrator.listSubagents(root)).find((row) => row.title === 'child')?.status).toBe('canceled');
      expect((await h.bundle.subagentOrchestrator.listSubagents(child)).find((row) => row.title === 'grandchild')?.status).toBe('canceled');
    } finally {
      ready.mockRestore();
      await h.close();
    }
  });

  it('同轮持久前缀与恢复后缓冲只拼一次，接替后释放旧轮缓冲', async () => {
    const h = await fixture();
    try {
      const sessionId = await h.session();
      await h.post(`sessions/${sessionId}/messages`, { content: 'a', clientMsgId: 'a' });
      const a = { sessionId, clientMsgId: 'a', dispatchSeq: '1', runId: 'run-a' };
      await h.stream({ ...a, kind: 'text', content: '旧轮不能串入' });
      await h.post(`sessions/${sessionId}/messages`, { content: 'b', clientMsgId: 'b' });
      const b = { sessionId, clientMsgId: 'b', dispatchSeq: '2', runId: 'run-b' };
      await h.stream({ ...b, kind: 'text', content: '前段' });
      const memory = h.workerHub as unknown as { sessionBuffers: Map<string, unknown>; hubStreamOffsets: Map<string, number> };
      const oldRetained = memory.sessionBuffers.has(`${sessionId}:run-a`);
      // 模拟新 Hub 只有已提交事件，后续增量先于 done 到达。
      memory.sessionBuffers.clear();
      memory.hubStreamOffsets.clear();
      const delta = await h.stream({ ...b, kind: 'text', content: '后段' });
      h.send('code.stream', { ...b, kind: 'text', content: '后段', eventId: delta });
      await h.stream({ ...b, kind: 'status', content: '正在收尾' });
      await h.stream({ ...b, kind: 'done', content: '本轮完成' });
      expect(await h.db.query(`SELECT content FROM code_messages WHERE code_session_id=$1 AND sender_type='agent'`, [sessionId]))
        .toEqual([{ content: '前段后段' }]);
      expect(oldRetained).toBe(false);
      expect(memory.sessionBuffers.size).toBe(0);
      expect(memory.hubStreamOffsets.size).toBe(0);
    } finally {
      await h.close();
    }
  });

  it('长于 1024 条的同轮短增量连续补齐，正文腾退后仍保留实际偏移与摘要', async () => {
    const h = await fixture();
    try {
      const sessionId = await h.session();
      expect((await h.post(`sessions/${sessionId}/messages`, { content: 'long', clientMsgId: 'long-run' })).statusCode).toBe(201);
      const pieces = Array.from({ length: 1100 }, (_, index) => `p${String(index).padStart(4, '0')}`);
      const send = (payload: Record<string, unknown>) => h.send('code.stream', { sessionId, clientMsgId: 'long-run', dispatchSeq: '1', runId: 'long-run', ...payload });
      const waitForPersisted = async (expected: number) => vi.waitFor(async () => {
        const [row] = await h.db.query<{ count: number }>('SELECT count(*)::int AS count FROM code_session_events WHERE code_session_id=$1', [sessionId]);
        expect(row.count).toBe(expected);
      }, { timeout: 10000 });
      for (let index = 0; index < pieces.length; index += 1) {
        send({ kind: 'text', content: pieces[index], eventId: `long-${index}` });
        if (index % 64 === 63) await waitForPersisted(index + 1);
      }
      await waitForPersisted(pieces.length);
      await h.stream({ sessionId, clientMsgId: 'long-run', dispatchSeq: '1', runId: 'long-run',
        kind: 'thought', providerItemId: 'reasoning', content: '第一段思考' });
      // 一次建 128 个活动会话。它们通过同一条真实 Worker WS 写入并占满正文缓冲。
      const peers = await h.db.query<{ id: string }>(`INSERT INTO code_sessions
        (project_id,agent_id,title,status,dispatch_seq,active_dispatch_seq,active_dispatch_client_msg_id,active_run_id)
        SELECT project_id,agent_id,'peer','running',1,1,'peer','peer-run'
          FROM code_sessions CROSS JOIN generate_series(1,128) WHERE id=$1 RETURNING id`, [sessionId]);
      for (const { id } of peers) h.send('code.stream', { sessionId: id, clientMsgId: 'peer', dispatchSeq: '1',
        runId: 'peer-run', eventId: 'peer-delta', content: 'competing text', kind: 'text' });
      await vi.waitFor(async () => {
        const [row] = await h.db.query<{ count: number }>(`SELECT count(*)::int AS count FROM code_session_events WHERE event_id='peer-delta'`);
        expect(row.count).toBe(128);
      }, { timeout: 10_000 });
      const memory = h.workerHub as unknown as { sessionBuffers: Map<string, { text: string | null }> };
      expect(memory.sessionBuffers.get(`${sessionId}:long-run`)?.text).toBeNull();
      send({ kind: 'text', content: 'tail', eventId: 'long-tail' });
      send({ kind: 'thought', content: '第二段思考', providerItemId: 'reasoning', eventId: 'thought-tail' });
      await waitForPersisted(pieces.length + 3);
      expect(await h.db.query(`SELECT payload->>'offset' AS offset FROM code_session_events WHERE code_session_id=$1 AND event_id='long-tail'`, [sessionId]))
        .toEqual([{ offset: String(pieces.join('').length) }]);
      send({ kind: 'done', content: '', eventId: 'long-done' });
      await waitForPersisted(pieces.length + 4);
      const [message] = await h.db.query<{ content: string; events_json: Array<{ kind: string; detail: string }> }>(
        `SELECT content,events_json FROM code_messages WHERE code_session_id=$1 AND sender_type='agent' ORDER BY id DESC LIMIT 1`, [sessionId]);
      expect(message.content).toBe(pieces.join('') + 'tail');
      expect(message.events_json.filter((event) => event.kind === 'thought').map((event) => event.detail))
        .toEqual(['第一段思考', '第二段思考']);
    } finally {
      await h.close();
    }
  }, 90_000);

  it('P-05 停止后先回接单，保留同一轮首个终态并继续等待精确停止确认', async () => {
    const h = await fixture();
    try {
      const sessionId = await h.session();
      await h.post(`sessions/${sessionId}/messages`, { content: 'a', clientMsgId: 'a' });
      await h.post(`sessions/${sessionId}/abort`, { force: true });
      const target = { sessionId, clientMsgId: 'a', dispatchSeq: '1', runId: 'target', receiptStoreId: h.receiptStoreId };
      h.send('code.queue_ack', target);
      await h.stream({ ...target, kind: 'text', content: '停止后增量' });
      await h.stream({ ...target, kind: 'done', content: '停前真实结果' });
      h.send('code.abort_ack', { ...target, stopEpoch: '1', runId: 'other' });
      await h.stream({ ...target, kind: 'done', content: '重复结果' });
      expect(await h.db.query(`SELECT s.status, s.dispatch_stop_run_id, s.dispatch_stop_ack_epoch,
          r.status AS run_status, m.content FROM code_sessions s JOIN code_turn_runs r ON r.code_session_id=s.id
          JOIN code_messages m ON m.id=r.terminal_message_id WHERE s.id=$1`, [sessionId])).toEqual([
        { status: 'aborted', dispatch_stop_run_id: 'target', dispatch_stop_ack_epoch: null, run_status: 'aborted', content: '停前真实结果' },
      ]);
      h.send('code.abort_ack', { ...target, stopEpoch: '1' });
      await vi.waitFor(async () => expect(await h.db.query(`SELECT dispatch_stop_ack_epoch::text FROM code_sessions WHERE id=$1`,
        [sessionId])).toEqual([{ dispatch_stop_ack_epoch: '1' }]));
    } finally {
      await h.close();
    }
  });

  it('R8-BIZ-4 目录收紧证明到达后可派发同电脑其他项目，单个停止待确认与精确 ACK 独立收口', async () => {
    const h = await fixture();
    try {
      const sessionId = await h.session();
      await h.post(`sessions/${sessionId}/messages`, { content: 'old', clientMsgId: 'revoked-input' });
      await vi.waitFor(() => expect(h.frames.filter((f) => f.type === 'code.run_turn' && f.payload?.sessionId === sessionId)).toHaveLength(1));
      const keepDir = path.join(testHome, 'other-project');
      await mkdir(keepDir, { recursive: true });
      const keep = await h.post('projects', { name: 'retained', absPath: keepDir });
      expect(keep.statusCode).toBe(201);
      const keepId = keep.json().data.id as string;
      const other = await h.post('sessions', { projectId: keepId, agentId: 'codex' });
      expect(other.statusCode).toBe(201);
      const otherId = other.json().data.id as string;
      const revokeCalls: Array<Record<string, unknown>> = [];
      // 现行 Worker：先回报目录收紧证明，停止目标仍未确认（stoppedSessionIds 为空）。
      h.rpcHandlers.set('projects.revoke', async (params) => {
        revokeCalls.push(params);
        return { projectId: params.projectId, authorizationApplied: true, directoriesApplied: true,
          authorizedDirs: params.authorizedDirs, stoppedSessionIds: [] };
      });
      const deleted = await h.bundle.app.inject({ method: 'DELETE', url: `/api/v1/code/projects/${h.projectId}`, headers: h.headers });
      expect(deleted.statusCode).toBe(200);
      expect(deleted.json().data).toEqual({ deletedId: h.projectId, workerCleanupPending: true });
      // 被撤项目会话已删除并进入持久停止清单；目录收紧证明已落盘，停止仍待精确 stopEpoch ACK。
      expect(await h.db.query('SELECT id FROM code_sessions WHERE id=$1', [sessionId])).toEqual([]);
      const [revocation] = await listProjectRevocations(h.db, h.nodeId);
      expect(revocation).toMatchObject({ projectId: h.projectId, directoriesApplied: true,
        stops: [expect.objectContaining({ sessionId, stopEpoch: '1', needsAck: true })] });
      expect(revokeCalls[0]?.authorizedDirs).toEqual([keepDir]);
      // 目录收紧已证明：同电脑其他无关项目立即可派发，不被单个挂起停止阻塞。
      expect(h.workerHub.isRunDispatchReady()).toBe(true);
      expect((await h.post(`sessions/${otherId}/messages`, { content: 'other', clientMsgId: 'other-direct' })).statusCode).toBe(201);
      await vi.waitFor(() => expect(h.frames.filter((f) => f.type === 'code.run_turn' && f.payload?.sessionId === otherId)).toHaveLength(1));
      expect(h.frames.filter((f) => f.type === 'code.run_turn' && f.payload?.sessionId === sessionId)).toHaveLength(1);
      // 旧 stopEpoch 不确认新停止；精确 stopEpoch 才收口，期间其他项目仍可正常派发。
      const stop = revocation!.stops[0]!;
      h.send('code.abort_ack', { sessionId, stopEpoch: '0', receiptStoreId: h.receiptStoreId,
        ...(stop.runId ? { runId: stop.runId } : {}) });
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect((await listProjectRevocations(h.db, h.nodeId))[0]?.stops).toHaveLength(1);
      h.send('code.abort_ack', { sessionId, stopEpoch: stop.stopEpoch, receiptStoreId: h.receiptStoreId,
        ...(stop.runId ? { runId: stop.runId } : {}) });
      await vi.waitFor(async () => expect(await listProjectRevocations(h.db, h.nodeId)).toEqual([]));
      expect(h.workerHub.isRunDispatchReady()).toBe(true);
      expect((await h.post(`sessions/${otherId}/messages`, { content: 'again', clientMsgId: 'other-after-ack' })).statusCode).toBe(201);
    } finally {
      await h.close();
    }
  });

  it('停止确认不能替代目录收紧证明：快照证明到达前不标真 directoriesApplied 也不开放派发', async () => {
    const h = await fixture();
    const snapshotGate = barrier();
    try {
      const sessionId = await h.session();
      await h.post(`sessions/${sessionId}/messages`, { content: 'old', clientMsgId: 'no-proof-input' });
      await vi.waitFor(() => expect(h.frames.filter((f) => f.type === 'code.run_turn' && f.payload?.sessionId === sessionId)).toHaveLength(1));
      const keepDir = path.join(testHome, 'other-project');
      await mkdir(keepDir, { recursive: true });
      const keep = await h.post('projects', { name: 'retained', absPath: keepDir });
      expect(keep.statusCode).toBe(201);
      const keepId = keep.json().data.id as string;
      const otherId = (await h.post('sessions', { projectId: keepId, agentId: 'codex' })).json().data.id as string;
      // 撤销 RPC 不回报目录收紧证明；只能依赖本次连接上的权威授权快照。
      h.rpcHandlers.set('projects.revoke', async () => ({}));
      const beforeSync = h.frames.filter((f) => f.method === 'projects.sync_dirs').length;
      let snapshotCalls = 0;
      h.rpcHandlers.set('projects.sync_dirs', async (params) => {
        snapshotCalls += 1;
        if (snapshotCalls === 1) await snapshotGate.promise;
        return { authorizedDirs: params.authorizedDirs, authorizationApplied: true };
      });
      const deleted = await h.bundle.app.inject({ method: 'DELETE', url: `/api/v1/code/projects/${h.projectId}`, headers: h.headers });
      expect(deleted.statusCode).toBe(200);
      expect(deleted.json().data).toEqual({ deletedId: h.projectId, workerCleanupPending: true });
      await vi.waitFor(() => expect(h.frames.filter((f) => f.method === 'projects.sync_dirs').length).toBeGreaterThan(beforeSync));
      expect(h.workerHub.isRunDispatchReady()).toBe(false);
      const [pending] = await listProjectRevocations(h.db, h.nodeId);
      expect(pending).toMatchObject({ projectId: h.projectId,
        stops: [expect.objectContaining({ sessionId, stopEpoch: '1', needsAck: true })] });
      expect(pending?.directoriesApplied).not.toBe(true);
      const stop = pending!.stops[0]!;
      // 未收到目录收紧证明前，精确停止 ACK 已到也不得标真 directoriesApplied 或收口。
      h.send('code.abort_ack', { sessionId, stopEpoch: stop.stopEpoch, receiptStoreId: h.receiptStoreId,
        ...(stop.runId ? { runId: stop.runId } : {}) });
      await vi.waitFor(async () => expect((await listProjectRevocations(h.db, h.nodeId))[0]?.stops ?? []).toEqual([]));
      const [afterStop] = await listProjectRevocations(h.db, h.nodeId);
      expect(afterStop?.directoriesApplied).not.toBe(true);
      const raw = await h.db.query<{ revocation: Record<string, unknown> }>(
        `SELECT agents_status->'pendingCodeProjectRevocations'->$1 AS revocation FROM worker_nodes WHERE id=$2`, [h.projectId, h.nodeId]);
      expect(raw[0]?.revocation?.probeAfter).toBe(stop.sessionId);
      // 未证明目录收紧前不开放派发，排队输入不得下发。
      expect(h.workerHub.isRunDispatchReady()).toBe(false);
      expect((await h.post(`sessions/${otherId}/send-queue`, { content: 'queue', clientMsgId: 'blocked-queue' })).statusCode).toBe(201);
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(h.frames.filter((f) => f.type === 'code.run_turn' && f.payload?.sessionId === otherId)).toEqual([]);
      snapshotGate.resolve();
      await vi.waitFor(() => expect(h.workerHub.isRunDispatchReady()).toBe(true));
      await vi.waitFor(async () => expect(await listProjectRevocations(h.db, h.nodeId)).toEqual([]));
      await vi.waitFor(() => expect(h.frames.filter((f) => f.type === 'code.run_turn' && f.payload?.sessionId === otherId)).toHaveLength(1));
    } finally {
      snapshotGate.resolve();
      await h.close();
    }
  });

  it('P-03 宽限离线停止只认精确 stopEpoch ACK，旧版本/缺回执确认不得结清并恢复', async () => {
    const h = await fixture();
    try {
      const sessionId = await h.session();
      await h.post(`sessions/${sessionId}/messages`, { content: 'old', clientMsgId: 'grace-input' });
      const turn = await vi.waitFor(() => {
        const frame = h.frames.find((f) => f.type === 'code.run_turn' && f.payload?.sessionId === sessionId);
        if (!frame) throw new Error('等待派发帧');
        return frame;
      });
      await h.stream({ sessionId, clientMsgId: 'grace-input', dispatchSeq: turn.payload?.dispatchSeq,
        runId: 'grace-run', kind: 'text', content: '断线前' });
      await h.db.query(`UPDATE code_sessions SET external_session_ref='fixture-ref' WHERE id=$1`, [sessionId]);
      await h.disconnect();
      await vi.waitFor(async () => expect(await h.db.query(`SELECT status, dispatch_stop_epoch::text AS stop
        FROM code_sessions WHERE id=$1`, [sessionId])).toEqual([{ status: 'interrupted_offline', stop: '1' }]), { timeout: 5000 });
      await h.connect();
      const stop = await vi.waitFor(() => {
        const frame = h.frames.find((f) => f.type === 'code.abort_session' && f.payload?.sessionId === sessionId);
        if (!frame) throw new Error('等待停止帧');
        return frame.payload!;
      });
      expect(stop).toMatchObject({ sessionId, stopEpoch: '1' });
      // 旧 stopEpoch 或缺少回执账本身份的确认不得结清；也不得提前写入终态事件。
      h.send('code.abort_ack', { sessionId, stopEpoch: '0', receiptStoreId: h.receiptStoreId });
      h.send('code.abort_ack', { sessionId, stopEpoch: '1' });
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(await h.db.query(`SELECT dispatch_stop_ack_epoch::text AS ack FROM code_sessions WHERE id=$1`, [sessionId]))
        .toEqual([{ ack: null }]);
      expect(await h.db.query(`SELECT kind FROM code_session_events WHERE code_session_id=$1`, [sessionId])).toEqual([{ kind: 'text' }]);
      h.send('code.abort_ack', { ...stop, receiptStoreId: h.receiptStoreId });
      await vi.waitFor(async () => expect(await h.db.query(`SELECT dispatch_stop_ack_epoch::text AS ack
        FROM code_sessions WHERE id=$1`, [sessionId])).toEqual([{ ack: '1' }]), { timeout: 5000 });
      await vi.waitFor(async () => expect(await h.db.query('SELECT recovery_status FROM code_sessions WHERE id=$1', [sessionId]))
        .toEqual([{ recovery_status: 'recovered' }]), { timeout: 5000 });
      expect((await h.post(`sessions/${sessionId}/messages`, { content: 'fresh', clientMsgId: 'fresh' })).statusCode).toBe(201);
    } finally {
      await h.close();
    }
  });

  it('P-05 恢复 RPC 与停止重叠，漏收停止后重连先补确认，再按新版本恢复', async () => {
    const h = await fixture();
    try {
      const sessionId = await h.session('interrupted_offline');
      await h.db.query(`UPDATE code_sessions SET recovery_status='pending',external_session_ref='resume-ref' WHERE id=$1`, [sessionId]);
      h.holdRecovery();
      const recovering = h.post(`sessions/${sessionId}/recovery/retry`);
      const resumes = () => h.frames.filter((f) => f.method === 'code.recovery.resume');
      const stops = () => h.frames.filter(({ type }) => type === 'code.abort_session');
      await vi.waitFor(() => expect(resumes()).toHaveLength(1));
      await h.post(`sessions/${sessionId}/abort`, { force: true });
      h.resumeRecovery();
      await recovering;
      expect(await h.db.query('SELECT recovery_status, dispatch_stop_ack_epoch FROM code_sessions WHERE id=$1', [sessionId]))
        .toEqual([{ recovery_status: 'pending', dispatch_stop_ack_epoch: null }]);
      const before = stops().length;
      await h.connect();
      expect(stops().length).toBeGreaterThan(before);
      expect(resumes()).toHaveLength(1);
      h.send('code.abort_ack', { sessionId, stopEpoch: '1', receiptStoreId: h.receiptStoreId });
      await vi.waitFor(async () => expect(await h.db.query('SELECT recovery_status,status FROM code_sessions WHERE id=$1', [sessionId]))
        .toEqual([{ recovery_status: 'recovered', status: 'aborted' }]), { timeout: 5000 });
      expect(resumes().map((f) => f.params?.stopEpoch)).toEqual(['0', '1']);
    } finally {
      await h.close();
    }
  });

  it('恢复请求在实际 RPC 前遇停止，可以本地确认', async () => {
    const h = await fixture();
    const preparing = barrier();
    const release = barrier();
    const query = h.db.query.bind(h.db);
    const spy = vi.spyOn(h.db, 'query');
    let recovery: ReturnType<typeof h.post> | undefined;
    try {
      const sessionId = await h.session('interrupted_offline');
      await h.db.query(`UPDATE code_sessions SET recovery_status='pending',external_session_ref='resume-ref' WHERE id=$1`, [sessionId]);
      spy.mockImplementation(async (sql, params) => {
        if (params?.[0] === sessionId && sql.includes('s.active_workflow_skill') && sql.includes('s.project_id')) {
          preparing.resolve();
          await release.promise;
        }
        return query(sql, params);
      });
      recovery = h.post(`sessions/${sessionId}/recovery/retry`);
      await Promise.race([preparing.promise, recovery.then(() => { throw new Error('恢复未进入载荷准备窗口'); })]);
      expect((await h.post(`sessions/${sessionId}/abort`, { force: true })).statusCode).toBe(200);
      expect(await h.db.query(`SELECT dispatch_stop_epoch::text AS stop,dispatch_stop_ack_epoch::text AS ack
        FROM code_sessions WHERE id=$1`, [sessionId])).toEqual([{ stop: '1', ack: '1' }]);
      release.resolve();
      expect((await recovery).statusCode).toBe(200);
      expect(h.frames.filter((f) => f.method === 'code.recovery.resume')).toHaveLength(0);
      spy.mockRestore();
      expect((await h.post(`sessions/${sessionId}/recovery/retry`)).json().data.status).toBe('recovered');
      expect(h.frames.filter((f) => f.method === 'code.recovery.resume').map((f) => f.params?.stopEpoch)).toEqual(['1']);
    } finally {
      release.resolve();
      await recovery;
      spy.mockRestore();
      await h.close();
    }
  });

  it('恢复 RPC 先断线写失败再离线停止，重连后仍等待确认', async () => {
    const h = await fixture();
    try {
      const sessionId = await h.session('interrupted_offline');
      await h.db.query(`UPDATE code_sessions SET recovery_status='pending',external_session_ref='resume-ref',
        dispatch_stop_run_id=NULL WHERE id=$1`, [sessionId]);
      h.holdRecovery();
      const recovery = h.post(`sessions/${sessionId}/recovery/retry`);
      const rpcCount = () => h.frames.filter((f) => f.method === 'code.recovery.resume').length;
      await vi.waitFor(() => expect(rpcCount()).toBe(1));
      await h.disconnect();
      expect((await recovery).json().data.status).toBe('recovery_failed');
      expect((await h.post(`sessions/${sessionId}/abort`, { force: true })).statusCode).toBe(200);
      expect(await h.db.query(`SELECT dispatch_stop_epoch::text AS stop,COALESCE(dispatch_stop_ack_epoch,0)::text AS ack
        FROM code_sessions WHERE id=$1`, [sessionId])).toEqual([{ stop: '1', ack: '0' }]);
      await h.connect();
      const stop = h.frames.find((frame) => frame.type === 'code.abort_session')?.payload;
      expect(stop).toMatchObject({ sessionId, stopEpoch: '1' });
      expect(rpcCount()).toBe(1);
      h.resumeRecovery();
      h.send('code.abort_ack', { ...stop, receiptStoreId: h.receiptStoreId });
      await vi.waitFor(async () => expect(await h.db.query(`SELECT dispatch_stop_ack_epoch::text AS ack FROM code_sessions WHERE id=$1`, [sessionId]))
        .toEqual([{ ack: '1' }]), { timeout: 5000 });
      // 停止确认会触发自动恢复，手动重试也可能与该批次重叠。等待已提交终态再核对发送次数。
      const retried = await h.post(`sessions/${sessionId}/recovery/retry`);
      expect(retried.statusCode).toBe(200);
      expect(['recovering', 'recovered']).toContain(retried.json().data.status);
      await vi.waitFor(async () => expect(await h.db.query('SELECT recovery_status FROM code_sessions WHERE id=$1', [sessionId]))
        .toEqual([{ recovery_status: 'recovered' }]), { timeout: 5000 });
      expect(rpcCount()).toBe(2);
    } finally {
      await h.close();
    }
  });

  it('恢复被账号差异阻断时，停止可本地确认并继续恢复', async () => {
    const h = await fixture();
    try {
      const sessionId = await h.session('interrupted_offline');
      await h.db.query(`UPDATE code_sessions SET recovery_status='pending',external_session_ref='resume-ref' WHERE id=$1`, [sessionId]);
      h.rpcHandlers.set('code.recovery.resume', (params) => params.forceAccount
        ? { status: 'recovered' } : { status: 'blocked', reason: 'provider 账号与上次不一致' });
      expect((await h.post(`sessions/${sessionId}/recovery/retry`)).json().data.status).toBe('recovery_blocked');
      expect((await h.post(`sessions/${sessionId}/abort`, { force: true })).statusCode).toBe(200);
      expect(await h.db.query(`SELECT dispatch_stop_epoch::text AS stop,dispatch_stop_ack_epoch::text AS ack
        FROM code_sessions WHERE id=$1`, [sessionId])).toEqual([{ stop: '1', ack: '1' }]);
      expect((await h.post(`sessions/${sessionId}/recovery/confirm`)).json().data.status).toBe('recovered');
      expect(h.frames.filter((frame) => frame.method === 'code.recovery.resume').map(({ params }) => params?.forceAccount))
        .toEqual([false, true]);
    } finally {
      await h.close();
    }
  });

  it.each([false, true])('P-01 重领准备期间应用原轮终态并推进队首（bound=%s）', async (bound) => {
    const test = await fixture(true, true);
    let release: (() => void) | undefined;
    let restore: (() => void) | undefined;
    try {
      const sessionId = await test.session();
      await test.db.query(`INSERT INTO code_send_queue (code_session_id,client_msg_id,content,workflow_skill,position)
        VALUES ($1,'a','input a','auto',1),($1,'b','input b','auto',2)`, [sessionId]);
      const dispatcher = test.bundle.codeSendDispatcher;
      expect(await dispatcher.dispatchNext(sessionId)).toBe('dispatched');
      await vi.waitFor(() => expect(test.frames.some(({ type }) => type === 'code.run_turn')).toBe(true));
      const original = test.frames.find(({ type }) => type === 'code.run_turn')!.payload!;
      const defer = vi.spyOn(dispatcher, 'dispatchNext').mockResolvedValue('busy');
      const deferAll = vi.spyOn(dispatcher, 'dispatchAllIdle').mockResolvedValue(0);
      try {
        const [clock] = await test.db.query<{ expiry: number }>(`SELECT EXTRACT(EPOCH FROM last_attempt_at + INTERVAL '120 seconds') * 1000 AS expiry
          FROM code_send_queue WHERE code_session_id=$1 AND client_msg_id='a'`, [sessionId]);
        expect((await dispatcher.reconcileSweep(Number(clock.expiry))).retried).toBe(1);
      } finally {
        defer.mockRestore();
        deferAll.mockRestore();
      }
      if (bound) {
        // 预先存在的快照与输入身份可独立于丢失的队列回执。
        await test.db.query(`UPDATE code_sessions SET active_run_id='run-a' WHERE id=$1`, [sessionId]);
        await test.db.query(`UPDATE code_messages SET dispatch_run_id='run-a' WHERE code_session_id=$1`, [sessionId]);
        await test.db.query(`INSERT INTO code_turn_runs (code_session_id,worker_node_id,run_id,client_msg_id,status,dispatch_seq)
          VALUES ($1,$2,'run-a','a','running',1)`, [sessionId, test.nodeId]);
      }
      let reached!: () => void;
      const prepared = new Promise<void>((resolve) => { reached = resolve; });
      const paused = new Promise<void>((resolve) => { release = resolve; });
      const query = test.db.query.bind(test.db);
      let intercepted = false;
      const spy = vi.spyOn(test.db, 'query').mockImplementation(async (sql, params) => {
        if (!intercepted && sql.includes('WITH RECURSIVE chain AS')) {
          intercepted = true;
          reached();
          await paused;
        }
        return query(sql, params);
      });
      restore = () => spy.mockRestore();
      const second = dispatcher.dispatchNext(sessionId);
      await Promise.race([prepared, second.then(() => { throw new Error('未进入重领后准备窗口'); })]);
      const [{ lease_token: newLease }] = await query<{ lease_token: string }>(
        `SELECT lease_token FROM code_send_queue WHERE code_session_id=$1 AND client_msg_id='a'`, [sessionId]);
      expect(newLease).not.toBe(original.leaseToken);
      expect(await query(`SELECT status,active_dispatch_seq::text,active_dispatch_client_msg_id,active_run_id
        FROM code_sessions WHERE id=$1`, [sessionId])).toEqual([
        { status: 'running', active_dispatch_seq: '1', active_dispatch_client_msg_id: 'a', active_run_id: bound ? 'run-a' : null },
      ]);
      const terminal = await test.stream({ ...original, runId: 'run-a', kind: 'done', content: '原轮实际正文' });
      await vi.waitFor(async () => expect(await query(`SELECT terminal_processed_at IS NOT NULL AS processed
        FROM code_turn_runs WHERE code_session_id=$1 AND run_id='run-a'`, [sessionId])).toEqual([{ processed: true }]));
      expect(await query(`SELECT status,active_run_id,active_dispatch_seq,active_dispatch_client_msg_id
        FROM code_sessions WHERE id=$1`, [sessionId])).toEqual([
        { status: 'idle', active_run_id: null, active_dispatch_seq: null, active_dispatch_client_msg_id: null },
      ]);
      expect(await query(`SELECT payload->>'terminalApplied' AS applied FROM code_session_events
        WHERE code_session_id=$1 AND event_id=$2`, [sessionId, terminal])).toEqual([{ applied: 'true' }]);
      expect(await query(`SELECT status,lease_token FROM code_send_queue
        WHERE code_session_id=$1 AND client_msg_id='a'`, [sessionId])).toEqual([{ status: 'sent', lease_token: null }]);
      await test.stream({ ...original, runId: 'run-a', kind: 'done', content: '重复正文' });
      test.send('code.stream', { ...original, eventId: terminal, runId: 'run-a', kind: 'done', content: '重复正文' });
      restore();
      release?.();
      await second;
      await vi.waitFor(() => expect(test.frames.filter(({ type, payload }) =>
        type === 'code.run_turn' && payload?.clientMsgId === 'b')).toHaveLength(1));
      expect(test.frames.filter(({ type, payload }) => type === 'code.run_turn' && payload?.clientMsgId === 'a')).toHaveLength(1);
      expect(await query(`SELECT content FROM code_messages WHERE code_session_id=$1 AND sender_type='agent'`, [sessionId]))
        .toEqual([{ content: '原轮实际正文' }]);
      expect(await query(`SELECT status,dispatch_seq::text,terminal_seq IS NOT NULL AS terminal FROM code_turn_runs
        WHERE code_session_id=$1 AND run_id='run-a'`, [sessionId])).toEqual([{ status: 'done', dispatch_seq: '1', terminal: true }]);
      expect(test.frames.find(({ type, payload }) => type === 'code.run_turn' && payload?.clientMsgId === 'b')?.payload?.dispatchSeq).toBe('2');
    } finally {
      restore?.();
      release?.();
      await test.close();
    }
  }, 40_000);

  it('P-01 启动或定时扫描正在执行时，第二个扫描不抢租约', async () => {
    const h = await fixture(true, true);
    const entered = barrier();
    const release = barrier();
    const query = h.db.query.bind(h.db);
    let scan: Promise<ReconcileResult> | undefined;
    const spy = vi.spyOn(h.db, 'query').mockImplementation(async (sql, params) => {
      if (sql.includes("WHERE status = 'sending'") && sql.includes('last_attempt_at < $1')) {
        entered.resolve();
        await release.promise;
      }
      return query(sql, params);
    });
    try {
      const dispatcher = h.bundle.codeSendDispatcher;
      scan = dispatcher.reconcileSweep();
      await Promise.race([entered.promise, scan.then(() => { throw new Error('未进入租约扫描'); })]);
      expect(await dispatcher.reconcileSweep()).toEqual({ sent: 0, retried: 0, canceled: 0, dispatched: 0 });
    } finally {
      release.resolve();
      await scan;
      spy.mockRestore();
      await h.close();
    }
  });

  it('P-05 强制停止后旧终态与过期停止确认都不能放行队首', async () => {
    const test = await fixture();
    try {
      const sessionId = await test.session();
      const send = (endpoint: string, payload: Record<string, unknown>) => test.post(`sessions/${sessionId}/${endpoint}`, payload);
      expect((await send('messages', { content: 'first', clientMsgId: 'a' })).statusCode).toBe(201);
      const runs = () => test.frames.filter(({ type }) => type === 'code.run_turn');
      await vi.waitFor(() => expect(runs()).toHaveLength(1));
      const first = runs()[0].payload!;
      await test.stream({ ...first, kind: 'text', runId: 'run-a', content: 'partial' });
      expect((await send('abort', { force: true })).statusCode).toBe(200);
      await vi.waitFor(() => expect(test.frames.find(({ type }) => type === 'code.abort_session')?.payload)
        .toMatchObject({ sessionId, runId: 'run-a', stopEpoch: '1' }));
      expect((await send('send-queue', { content: 'next', clientMsgId: 'b' })).statusCode).toBe(201);
      await test.stream({ ...first, kind: 'done', runId: 'run-a', content: 'partial' });
      test.send('code.abort_ack', { sessionId, runId: 'run-a', stopEpoch: '0', receiptStoreId: test.receiptStoreId });
      await test.stream({ ...first, kind: 'done', runId: 'run-a', content: 'old' });
      expect(await test.bundle.codeSendDispatcher.dispatchNext(sessionId)).toBe('blocked');
      expect(runs()).toHaveLength(1);
      expect(await test.db.query(`SELECT status,dispatch_stop_epoch::text,dispatch_stop_ack_epoch::text,
        dispatch_stop_run_id FROM code_sessions WHERE id=$1`, [sessionId])).toEqual([
        { status: 'aborted', dispatch_stop_epoch: '1', dispatch_stop_ack_epoch: null, dispatch_stop_run_id: 'run-a' },
      ]);
      test.send('code.abort_ack', { sessionId, runId: 'run-a', stopEpoch: '1', receiptStoreId: test.receiptStoreId });
      await vi.waitFor(() => expect(runs()).toHaveLength(2), { timeout: 5000 });
      expect(runs()[1].payload).toMatchObject({ clientMsgId: 'b', dispatchSeq: '2', stopEpoch: '1' });
      await test.stream({ ...first, kind: 'done', runId: 'run-a', content: 'old again' });
      expect(await test.db.query(`SELECT status,active_dispatch_client_msg_id,dispatch_stop_ack_epoch::text
        FROM code_sessions WHERE id=$1`, [sessionId])).toEqual([
        { status: 'running', active_dispatch_client_msg_id: 'b', dispatch_stop_ack_epoch: '1' },
      ]);
    } finally {
      await test.close();
    }
  }, 40_000);

  it.each(['positive high-water', 'legacy fence only'])('P-03 恢复后旧首帧只结清原队列：%s', async (scenario) => {
    const test = await fixture();
    try {
      const sessionId = await test.session('interrupted_offline');
      const legacyId = 'old-input';
      await test.db.query(`UPDATE code_sessions SET recovery_status='pending', external_session_ref='native-probe',
        dispatch_seq=$2, legacy_dispatch_fenced_at=NOW() WHERE id=$1`, [sessionId, scenario === 'positive high-water' ? '1' : '0']);
      await test.db.query(`INSERT INTO code_messages (code_session_id,sender_type,content,client_msg_id)
        VALUES ($1,'owner','old',$2)`, [sessionId, legacyId]);
      await test.db.query(`INSERT INTO code_send_queue (code_session_id,client_msg_id,content,workflow_skill,position,status,lease_token)
        VALUES ($1,$2,'old','auto',1,'sending','old-lease')`, [sessionId, legacyId]);
      const recovered = await test.post(`sessions/${sessionId}/recovery/retry`);
      expect(recovered.json().data).toMatchObject({ status: 'recovered' });
      expect(test.frames.filter((frame) => 'method' in frame && frame.method === 'code.recovery.resume')).toHaveLength(1);
      await test.stream({ sessionId, clientMsgId: legacyId, runId: 'old-run', kind: 'text', content: 'old body' });
      await test.stream({ sessionId, clientMsgId: legacyId, runId: 'old-run', kind: 'error', content: 'old error' });
      expect(await test.db.query(`SELECT status,active_run_id,active_dispatch_seq,active_dispatch_client_msg_id
        FROM code_sessions WHERE id=$1`, [sessionId])).toEqual([
        { status: 'idle', active_run_id: null, active_dispatch_seq: null, active_dispatch_client_msg_id: null },
      ]);
      expect(await test.db.query(`SELECT status,run_id FROM code_send_queue WHERE code_session_id=$1`, [sessionId]))
        .toEqual([{ status: 'sent', run_id: 'old-run' }]);
      expect(await test.db.query(`SELECT kind FROM code_session_events WHERE code_session_id=$1`, [sessionId])).toEqual([]);
      expect(test.frames.filter(({ type, payload }) => type === 'code.run_turn' && payload?.sessionId === sessionId)).toHaveLength(0);
    } finally {
      await test.close();
    }
  }, 40_000);

  it('P-03 已明确绑定的历史活跃轮正常落终态', async () => {
    const test = await fixture();
    try {
      const sessionId = await test.session('running');
      await test.db.query(`UPDATE code_sessions SET active_run_id='legacy-run' WHERE id=$1`, [sessionId]);
      await test.db.query(`INSERT INTO code_turn_runs (code_session_id,worker_node_id,run_id,status)
        VALUES ($1,$2,'legacy-run','running')`, [sessionId, test.nodeId]);
      await test.connect();
      await test.stream({ sessionId, runId: 'legacy-run', kind: 'done', content: '已确认的历史结果' });
      expect(await test.db.query(`SELECT status,terminal_seq::text FROM code_turn_runs WHERE code_session_id=$1`, [sessionId]))
        .toEqual([{ status: 'done', terminal_seq: '1' }]);
      expect(await test.db.query(`SELECT payload->>'terminalApplied' AS applied FROM code_session_events WHERE code_session_id=$1`, [sessionId]))
        .toEqual([{ applied: 'true' }]);
    } finally {
      await test.close();
    }
  });

  it('P-02 新租约只结清被替换原轮，旧租约和冲突身份保持原状态', async () => {
    const test = await fixture();
    try {
      const sessionId = await test.session();
      await setActive(test.db, sessionId, 'current', '2', 'current-run');
      await test.db.query(`INSERT INTO code_turn_runs (code_session_id,worker_node_id,run_id,client_msg_id,status,dispatch_seq)
        VALUES ($1,$2,'current-run','current','running',2)`, [sessionId, test.nodeId]);
      await test.db.query(`INSERT INTO code_messages (code_session_id,sender_type,content,client_msg_id,dispatch_seq,
          dispatch_transport_state,dispatch_close_reason,dispatch_receipt_store_id)
        VALUES ($1,'owner','old','old',1,'invoked','superseded',$2)`, [sessionId, test.receiptStoreId]);
      await test.db.query(`INSERT INTO code_send_queue (code_session_id,client_msg_id,content,workflow_skill,position,status,
        lease_token,lease_mode,lease_transport_state) VALUES ($1,'old','old','auto',1,'sending','L2','receipt','invoked')`, [sessionId]);
      await test.connect();
      const ack = { sessionId, clientMsgId: 'old', runId: 'old-run', dispatchSeq: '1', leaseToken: 'L2',
        receiptStoreId: test.receiptStoreId };
      test.send('code.queue_ack', { ...ack, leaseToken: 'L1' });
      test.send('code.queue_ack', { ...ack, runId: 'current-run', dispatchSeq: '2' });
      await test.stream({ sessionId, clientMsgId: 'current', runId: 'current-run', dispatchSeq: '2', kind: 'text', content: 'current' });
      expect(await test.db.query(`SELECT status,lease_token FROM code_send_queue WHERE code_session_id=$1`, [sessionId]))
        .toEqual([{ status: 'sending', lease_token: 'L2' }]);
      test.send('code.queue_ack', ack);
      await test.stream({ sessionId, clientMsgId: 'current', runId: 'current-run', dispatchSeq: '2', kind: 'done', content: 'current result' });
      expect(await test.db.query(`SELECT status,run_id,lease_token FROM code_send_queue WHERE code_session_id=$1`, [sessionId]))
        .toEqual([{ status: 'sent', run_id: 'old-run', lease_token: null }]);
      expect(await test.db.query(`SELECT status,dispatch_seq::text FROM code_turn_runs WHERE code_session_id=$1 AND run_id='old-run'`, [sessionId]))
        .toEqual([{ status: 'superseded', dispatch_seq: '1' }]);
      expect(await test.db.query(`SELECT status,active_run_id,dispatch_seq::text FROM code_sessions WHERE id=$1`, [sessionId]))
        .toEqual([{ status: 'idle', active_run_id: null, dispatch_seq: '2' }]);
    } finally {
      await test.close();
    }
  });
});

describe('R8-ENG-2 撤权停止清单补齐 receipt_expired', () => {
  type Fixture = Awaited<ReturnType<typeof fixture>>;
  type RevocationReceipt = { projectId: string; stops: Array<Record<string, unknown>> };

  /** 真实派发后让直发回执超期封口：活动槽清空、消息为 receipt_expired/interrupted。 */
  async function expireDirectTasks(h: Fixture, clientMsgIds: string[]) {
    const created: Array<{ sessionId: string; clientMsgId: string; dispatchSeq: string }> = [];
    for (const clientMsgId of clientMsgIds) {
      const sessionId = await h.session();
      const response = await h.post(`sessions/${sessionId}/messages`, { content: `task ${clientMsgId}`, clientMsgId });
      expect(response.statusCode, JSON.stringify(response.json())).toBe(201);
      let frame: Record<string, unknown> | undefined;
      await vi.waitFor(() => {
        frame = h.frames.find((item) => item.type === 'code.run_turn' && item.payload?.clientMsgId === clientMsgId)?.payload;
        expect(frame?.dispatchSeq).toBe('1');
      });
      created.push({ sessionId, clientMsgId, dispatchSeq: String(frame!.dispatchSeq) });
    }
    await h.bundle.codeSendDispatcher.reconcileSweep(Date.now() + 200_000);
    for (const item of created) {
      expect(await h.db.query(
        `SELECT dispatch_transport_state, dispatch_close_reason, dispatch_seq::text
           FROM code_messages WHERE code_session_id=$1 AND client_msg_id=$2`,
        [item.sessionId, item.clientMsgId],
      )).toEqual([{ dispatch_transport_state: 'receipt_expired', dispatch_close_reason: 'interrupted', dispatch_seq: item.dispatchSeq }]);
      expect(await h.db.query(
        `SELECT status, active_dispatch_client_msg_id, active_run_id, dispatch_stop_epoch::text, dispatch_stop_ack_epoch::text
           FROM code_sessions WHERE id=$1`, [item.sessionId],
      )).toEqual([{
        status: 'interrupted_offline', active_dispatch_client_msg_id: null, active_run_id: null,
        dispatch_stop_epoch: null, dispatch_stop_ack_epoch: null,
      }]);
    }
    return created;
  }

  function usePreciseRevoke(h: Fixture, receipts: RevocationReceipt[]) {
    const socket = h.workerHub.captureCodeDispatchConnection()!.identity as WebSocket;
    (h.workerHub as unknown as { preciseAuthorizationSockets: WeakSet<WebSocket> }).preciseAuthorizationSockets.add(socket);
    h.rpcHandlers.set('projects.revoke', async (params) => {
      const stops = Array.isArray(params.stops) ? params.stops as Array<Record<string, unknown>> : [];
      receipts.push({ projectId: String(params.projectId), stops });
      return {
        projectId: params.projectId, authorizationApplied: true, directoriesApplied: true,
        authorizedDirs: params.authorizedDirs,
        stoppedSessionIds: stops.map((stop) => stop.sessionId),
      };
    });
  }

  it('过期未知送达输入纳入持久撤权清单，单一会话停止目标保留全部输入身份与 runId', async () => {
    const h = await fixture();
    try {
      const [first] = await expireDirectTasks(h, ['expired-direct']);
      // 同一会话残留两条过期未知送达输入；撤权只生成一个停止目标，且严格去重保留两项身份。
      await h.db.query(
        `INSERT INTO code_messages (code_session_id, sender_type, content, client_msg_id, dispatch_seq,
            dispatch_stop_epoch, dispatch_transport_state, dispatch_close_reason, dispatch_changed_at)
         VALUES ($1, 'owner', 'second expired', 'expired-direct-2', 2, 0, 'receipt_expired', 'interrupted', NOW())`,
        [first.sessionId],
      );
      // Worker 实际可能已在执行：只有运行中的轮次记录，不构成物理停止证明。
      await h.db.query(
        `INSERT INTO code_turn_runs (code_session_id, worker_node_id, run_id, client_msg_id, dispatch_seq, status)
         VALUES ($1, $2, 'expired-live-run', $3, 1, 'running')`,
        [first.sessionId, h.nodeId, first.clientMsgId],
      );
      const receipts: RevocationReceipt[] = [];
      usePreciseRevoke(h, receipts);
      const response = await h.bundle.app.inject({ method: 'DELETE', url: `/api/v1/code/projects/${h.projectId}`, headers: h.headers });
      expect(response.statusCode, JSON.stringify(response.json())).toBe(200);
      expect(response.json().data).toEqual({ deletedId: h.projectId });
      expect(receipts).toHaveLength(1);
      expect(receipts[0]!.stops).toHaveLength(1);
      const stop = receipts[0]!.stops[0]!;
      expect(stop).toMatchObject({
        sessionId: first.sessionId, stopEpoch: '1', runId: 'expired-live-run', needsAck: true,
        expiredInputs: expect.arrayContaining([
          expect.objectContaining({ clientMsgId: 'expired-direct', dispatchSeq: '1', runId: 'expired-live-run' }),
          expect.objectContaining({ clientMsgId: 'expired-direct-2', dispatchSeq: '2', runId: null }),
        ]),
      });
      expect(stop.expiredInputs).toHaveLength(2);
      expect(await h.db.query('SELECT id FROM code_sessions WHERE project_id=$1', [h.projectId])).toEqual([]);
      expect(await h.db.query('SELECT id FROM authorized_projects WHERE id=$1', [h.projectId])).toEqual([]);
      expect(await listProjectRevocations(h.db, h.nodeId)).toEqual([]);
    } finally {
      await h.close();
    }
  });

  it('撤权后旧 stopEpoch 或无匹配 runId 的 ACK 不得确认新停止版本', async () => {
    const h = await fixture();
    try {
      const [task] = await expireDirectTasks(h, ['expired-ack']);
      await h.db.query(
        `INSERT INTO code_turn_runs (code_session_id, worker_node_id, run_id, client_msg_id, dispatch_seq, status)
         VALUES ($1, $2, 'expired-ack-run', $3, 1, 'running')`,
        [task.sessionId, h.nodeId, task.clientMsgId],
      );
      const reconcile = vi.spyOn(h.workerHub, 'reconcileProjectRevocation').mockResolvedValue(false);
      const response = await h.bundle.app.inject({ method: 'DELETE', url: `/api/v1/code/projects/${h.projectId}`, headers: h.headers });
      expect(response.statusCode, JSON.stringify(response.json())).toBe(200);
      expect(response.json().data).toEqual({ deletedId: h.projectId, workerCleanupPending: true });
      expect(await listProjectRevocations(h.db, h.nodeId)).toMatchObject([{
        projectId: h.projectId,
        stops: [{ sessionId: task.sessionId, stopEpoch: '1', runId: 'expired-ack-run', needsAck: true }],
      }]);
      const socket = h.workerHub.captureCodeDispatchConnection()!.identity as WebSocket;
      const hub = h.workerHub as unknown as {
        handleAbortAck(payload: Record<string, unknown>, socket: WebSocket): Promise<void>;
      };
      const stops = async () => (await listProjectRevocations(h.db, h.nodeId))[0].stops;
      await hub.handleAbortAck({ sessionId: task.sessionId, stopEpoch: '0', runId: 'expired-ack-run', receiptStoreId: h.receiptStoreId }, socket);
      expect(await stops()).toHaveLength(1);
      await hub.handleAbortAck({ sessionId: task.sessionId, stopEpoch: '1', runId: 'other-run', receiptStoreId: h.receiptStoreId }, socket);
      expect(await stops()).toHaveLength(1);
      await hub.handleAbortAck({ sessionId: task.sessionId, stopEpoch: '1', runId: 'expired-ack-run', receiptStoreId: h.receiptStoreId }, socket);
      expect(await stops()).toEqual([]);
      reconcile.mockRestore();
    } finally {
      await h.close();
    }
  });

  it('已有匹配结束或物理停止证明的过期任务不重复停止，未证明与仅 interrupted 者仍纳入', async () => {
    const h = await fixture();
    try {
      const tasks = await expireDirectTasks(h, [
        'proof-terminal-run', 'proof-acked-stop', 'proof-blocked', 'unproven-live',
        'artifact-interrupted', 'still-running',
      ]);
      const byId = Object.fromEntries(tasks.map((task) => [task.clientMsgId, task]));
      await h.db.query(
        `INSERT INTO code_turn_runs (code_session_id, worker_node_id, run_id, client_msg_id, dispatch_seq,
            status, terminal_seq, ended_at)
         VALUES ($1, $2, 'terminal-run', $3, 1, 'done', 7, NOW())`,
        [byId['proof-terminal-run'].sessionId, h.nodeId, byId['proof-terminal-run'].clientMsgId],
      );
      await h.db.query(
        `UPDATE code_sessions SET dispatch_stop_epoch=2, dispatch_stop_ack_epoch=2, status='aborted' WHERE id=$1`,
        [byId['proof-acked-stop'].sessionId],
      );
      await h.db.query(
        `UPDATE code_messages SET context_delivery=$3::jsonb WHERE code_session_id=$1 AND client_msg_id=$2`,
        [byId['proof-blocked'].sessionId, byId['proof-blocked'].clientMsgId, JSON.stringify({
          state: 'blocked', reason: 'CONTEXT_SCOPE_CHANGED',
          notSubmittedToAssistant: { v: 1, notSubmittedToAssistant: true, reason: 'CONTEXT_SCOPE_CHANGED' },
        })],
      );
      // 过期封口自身写入的 interrupted 轮次不是物理停止证明；running 轮次也仍在执行。
      await h.db.query(
        `INSERT INTO code_turn_runs (code_session_id, worker_node_id, run_id, client_msg_id, dispatch_seq, status, ended_at)
         VALUES ($1, $2, 'expiry-artifact', $3, 1, 'interrupted', NOW())`,
        [byId['artifact-interrupted'].sessionId, h.nodeId, byId['artifact-interrupted'].clientMsgId],
      );
      await h.db.query(
        `INSERT INTO code_turn_runs (code_session_id, worker_node_id, run_id, client_msg_id, dispatch_seq, status)
         VALUES ($1, $2, 'live-run', $3, 1, 'running')`,
        [byId['still-running'].sessionId, h.nodeId, byId['still-running'].clientMsgId],
      );
      const receipts: RevocationReceipt[] = [];
      usePreciseRevoke(h, receipts);
      const response = await h.bundle.app.inject({ method: 'DELETE', url: `/api/v1/code/projects/${h.projectId}`, headers: h.headers });
      expect(response.statusCode, JSON.stringify(response.json())).toBe(200);
      expect(response.json().data).toEqual({ deletedId: h.projectId });
      expect(receipts).toHaveLength(1);
      const stopped = receipts[0]!.stops;
      expect(stopped.map((stop) => stop.sessionId).sort()).toEqual([
        byId['unproven-live'].sessionId, byId['artifact-interrupted'].sessionId, byId['still-running'].sessionId,
      ].sort());
      expect(stopped.find((stop) => stop.sessionId === byId['still-running'].sessionId)).toMatchObject({
        stopEpoch: '1', runId: 'live-run', needsAck: true,
      });
      expect(stopped.find((stop) => stop.sessionId === byId['artifact-interrupted'].sessionId)).toMatchObject({
        stopEpoch: '1', runId: 'expiry-artifact', needsAck: true,
      });
      expect(await listProjectRevocations(h.db, h.nodeId)).toEqual([]);
    } finally {
      await h.close();
    }
  });

  it('断线与重连后无停止证明的撤权待办保留可重放，确认停止后才收口', async () => {
    const h = await fixture();
    try {
      const [task] = await expireDirectTasks(h, ['expired-replay']);
      await h.disconnect();
      await vi.waitFor(() => expect(h.workerHub.isOnline()).toBe(false));
      const response = await h.bundle.app.inject({ method: 'DELETE', url: `/api/v1/code/projects/${h.projectId}`, headers: h.headers });
      expect(response.statusCode, JSON.stringify(response.json())).toBe(200);
      expect(response.json().data).toEqual({ deletedId: h.projectId, workerCleanupPending: true });
      expect(await listProjectRevocations(h.db, h.nodeId)).toMatchObject([{
        projectId: h.projectId,
        stops: [{
          sessionId: task.sessionId, stopEpoch: '1', needsAck: true,
          expiredInputs: [expect.objectContaining({ clientMsgId: 'expired-replay', dispatchSeq: '1' })],
        }],
      }]);
      const replayed = h.frames.length;
      const revokeCalls: Array<Record<string, unknown>> = [];
      h.rpcHandlers.set('projects.revoke', async (params) => {
        const stops = Array.isArray(params.stops) ? params.stops as Array<Record<string, unknown>> : [];
        revokeCalls.push({ projectId: params.projectId, stops });
        return { projectId: params.projectId, authorizationApplied: true, directoriesApplied: true,
          authorizedDirs: params.authorizedDirs, stoppedSessionIds: [] };
      });
      h.rpcHandlers.set('projects.sync_dirs', async (params) => (
        { authorizedDirs: params.authorizedDirs, authorizationApplied: true }));
      await h.connect();
      // 重连先重放撤销请求（目录收紧证明独立返回），未确认停止继续保留到精确 ACK。
      await vi.waitFor(() => expect(revokeCalls).toContainEqual(expect.objectContaining({
        projectId: h.projectId,
        stops: expect.arrayContaining([expect.objectContaining({ sessionId: task.sessionId, stopEpoch: '1' })]),
      })));
      expect(h.frames.slice(replayed).some((frame) => frame.method === 'projects.revoke')).toBe(true);
      expect(await listProjectRevocations(h.db, h.nodeId)).toMatchObject([{
        projectId: h.projectId, directoriesApplied: true,
        stops: [expect.objectContaining({ sessionId: task.sessionId, stopEpoch: '1', needsAck: true })],
      }]);
      h.send('code.abort_ack', { sessionId: task.sessionId, stopEpoch: '1', receiptStoreId: h.receiptStoreId });
      await vi.waitFor(async () => expect(await listProjectRevocations(h.db, h.nodeId)).toEqual([]));
    } finally {
      await h.close();
    }
  });

  it('过期未知送达输入的显式中止等待新停止版本确认，确认后撤权不追加重复停止', async () => {
    const h = await fixture();
    try {
      const [task] = await expireDirectTasks(h, ['expired-abort']);
      const before = h.frames.filter((frame) => frame.type === 'code.abort_session').length;
      const response = await h.post(`sessions/${task.sessionId}/abort`, { force: true });
      expect(response.statusCode, JSON.stringify(response.json())).toBe(200);
      expect(response.json().data).toMatchObject({ aborted: true, sessionId: task.sessionId });
      expect(await h.db.query(
        `SELECT status, dispatch_stop_epoch::text, dispatch_stop_ack_epoch::text, dispatch_stop_run_id
           FROM code_sessions WHERE id=$1`, [task.sessionId],
      )).toEqual([{ status: 'aborted', dispatch_stop_epoch: '1', dispatch_stop_ack_epoch: null, dispatch_stop_run_id: null }]);
      let stopFrame: Record<string, unknown> | undefined;
      await vi.waitFor(() => {
        stopFrame = h.frames.filter((frame) => frame.type === 'code.abort_session').slice(before)
          .find((frame) => frame.payload?.sessionId === task.sessionId)?.payload;
        expect(stopFrame).toMatchObject({ sessionId: task.sessionId, stopEpoch: '1' });
      });
      const socket = h.workerHub.captureCodeDispatchConnection()!.identity as WebSocket;
      const hub = h.workerHub as unknown as {
        handleAbortAck(payload: Record<string, unknown>, socket: WebSocket): Promise<void>;
      };
      await hub.handleAbortAck({ sessionId: task.sessionId, stopEpoch: '0', receiptStoreId: h.receiptStoreId }, socket);
      expect(await h.db.query(`SELECT dispatch_stop_ack_epoch::text FROM code_sessions WHERE id=$1`, [task.sessionId]))
        .toEqual([{ dispatch_stop_ack_epoch: null }]);
      await hub.handleAbortAck({ sessionId: task.sessionId, stopEpoch: '1', receiptStoreId: h.receiptStoreId }, socket);
      expect(await h.db.query(`SELECT dispatch_stop_ack_epoch::text FROM code_sessions WHERE id=$1`, [task.sessionId]))
        .toEqual([{ dispatch_stop_ack_epoch: '1' }]);
      const receipts: RevocationReceipt[] = [];
      usePreciseRevoke(h, receipts);
      const revoked = await h.bundle.app.inject({ method: 'DELETE', url: `/api/v1/code/projects/${h.projectId}`, headers: h.headers });
      expect(revoked.statusCode, JSON.stringify(revoked.json())).toBe(200);
      expect(receipts).toHaveLength(1);
      expect(receipts[0]!.stops).toEqual([]);
    } finally {
      await h.close();
    }
  });
  it('v3 撤权过期输入只认精确 stopEpoch ACK，迟到无版本终态不确认也不追加重复停止', async () => {
    const h = await fixture();
    try {
      const [task] = await expireDirectTasks(h, ['v3-expired-direct']);
      const response = await h.bundle.app.inject({ method: 'DELETE', url: `/api/v1/code/projects/${h.projectId}`, headers: h.headers });
      expect(response.statusCode, JSON.stringify(response.json())).toBe(200);
      expect(response.json().data).toEqual({ deletedId: h.projectId, workerCleanupPending: true });
      expect(await listProjectRevocations(h.db, h.nodeId)).toMatchObject([{
        projectId: h.projectId,
        stops: [{
          sessionId: task.sessionId, stopEpoch: '1', runId: null, needsAck: true,
          clientMsgId: 'v3-expired-direct', dispatchSeq: '1',
          expiredInputs: [expect.objectContaining({ clientMsgId: 'v3-expired-direct', dispatchSeq: '1', runId: null })],
        }],
      }]);
      // 迟到且无停止版本的旧终态帧不能确认撤权停止，也不得追加重复停止目标。
      h.send('code.stream', { sessionId: task.sessionId, clientMsgId: 'v3-expired-direct',
        runId: 'late-expired-run', dispatchSeq: '1', kind: 'aborted', eventId: 'late-expired-aborted' });
      await new Promise((resolve) => setTimeout(resolve, 80));
      const pending = await listProjectRevocations(h.db, h.nodeId);
      expect(pending[0].stops).toHaveLength(1);
      h.send('code.abort_ack', { sessionId: task.sessionId, stopEpoch: '1', receiptStoreId: h.receiptStoreId });
      await vi.waitFor(async () => expect(await listProjectRevocations(h.db, h.nodeId)).toEqual([]));
    } finally {
      await h.close();
    }
  });
});

describe('P-06 历史规模与索引计划', () => {
  it('2,000 和 20,000 条历史下活动帧固定 SQL 次数，旧轮精准回查', async () => {
    const test = await fixture();
    try {
      const samples: number[][] = [];
      const plans: string[] = [];
      for (const count of [2_000, 20_000]) {
        const sessionId = await test.session();
        await setActive(test.db, sessionId, 'current', '1', 'current-run');
        await test.db.query(`INSERT INTO code_session_events (code_session_id,seq,event_id,kind,run_id)
          SELECT $1,n,'history-' || n,(ARRAY['text','tool_call','status'])[1+n%3],'old-run'
          FROM generate_series(1,$2::integer) n`, [sessionId, count]);
        await test.db.query(`INSERT INTO code_session_events (code_session_id,seq,event_id,kind,run_id,payload)
          VALUES ($1,$2,'old-terminal','done','old-run','{"terminalApplied":true}')`, [sessionId, count + 1]);
        await test.db.exec('ANALYZE code_session_events');
        const statements: string[] = [];
        const transact = test.db.withTransaction.bind(test.db);
        const capture = vi.spyOn(test.db, 'withTransaction').mockImplementation((fn) => transact((tx) => {
          const query: DbTx['query'] = (sql, params) => {
            if (params?.[0] === sessionId) statements.push(sql);
            return tx.query(sql, params);
          };
          return fn({ ...tx, query });
        }));
        try {
          const perFrame: number[] = [];
          for (let index = 0; index < 100; index++) {
            const before = statements.length;
            await test.stream({ sessionId, clientMsgId: 'current', runId: 'current-run', dispatchSeq: '1',
              kind: ['text', 'thought', 'tool_call', 'status'][index % 4], content: 'current' });
            perFrame.push(statements.length - before);
          }
          samples.push(perFrame);
          const eventReads = statements.filter((sql) => /^\s*SELECT/i.test(sql) && sql.includes('code_session_events'));
          expect(eventReads).toHaveLength(200);
          expect(eventReads.every((sql) => sql.includes('event_id = $2') || sql.includes('ORDER BY e.seq DESC LIMIT 1'))).toBe(true);
          expect(statements.some((sql) => sql.includes('FROM code_messages') || sql.includes('FROM code_turn_runs'))).toBe(false);
        } finally {
          capture.mockRestore();
        }
        await test.stream({ sessionId, clientMsgId: 'old-input', runId: 'unbound-old', kind: 'text', content: 'old body' });
        await test.stream({ sessionId, clientMsgId: 'old-input', runId: 'old-run', kind: 'error', content: 'old error' });
        expect(await test.db.query(`SELECT count(*)::integer AS count FROM code_session_events WHERE code_session_id=$1`, [sessionId]))
          .toEqual([{ count: count + 101 }]);
        const explain = `EXPLAIN (ANALYZE, BUFFERS) SELECT seq FROM code_session_events
          WHERE code_session_id=$1 AND run_id=$2 AND run_id IS NOT NULL AND kind IN ('done','error')
            AND payload->>'terminalApplied' = 'true' ORDER BY seq DESC LIMIT 1`;
        for (const [runId, rows] of [['old-run', 1], ['missing-run', 0]] as const) {
          const plan = (await test.db.query<{ 'QUERY PLAN': string }>(explain, [sessionId, runId]))
            .map((entry) => entry['QUERY PLAN']).join('\n');
          expect(plan).toContain('idx_code_events_run_applied_terminal');
          expect(plan).toMatch(/Index Cond:.*code_session_id.*run_id/);
          expect(plan).toMatch(new RegExp(`actual time=[^\n]*rows=${rows} loops=1`));
          expect(plan).not.toMatch(/Seq Scan|Bitmap Heap Scan|\bSort\b/);
          plans.push(`${count} 行历史，终态返回 ${rows} 行\n${plan}`);
        }
        const tailPlan = (await test.db.query<{ 'QUERY PLAN': string }>(`EXPLAIN (ANALYZE, BUFFERS) SELECT seq
          FROM code_session_events WHERE code_session_id=$1 ORDER BY seq DESC LIMIT 1`, [sessionId]))
          .map((entry) => entry['QUERY PLAN']).join('\n');
        expect(tailPlan).toMatch(/Index (?:Only )?Scan Backward/);
        expect(tailPlan).toMatch(/actual time=[^\n]*rows=1 loops=1/);
        plans.push(`${count} 行历史，活动末游标\n${tailPlan}`);
        // 用前缀位于历史区间的恢复场景检验同轮索引，避免极短的会话尾部范围掩盖 run_id 的过滤价值。
        const prefixPlan = (await test.db.query<{ 'QUERY PLAN': string }>(`EXPLAIN (ANALYZE, BUFFERS) SELECT e.seq::text, e.payload->>'content'
          FROM code_session_events e WHERE e.code_session_id=$1 AND e.run_id=$2 AND e.seq > $3 AND e.seq < $4 AND e.kind='text'
            AND COALESCE(e.payload->>'contentKind', 'text')='text' ORDER BY e.seq LIMIT 128`, [sessionId, 'current-run', 0, count + 102]))
          .map((entry) => entry['QUERY PLAN']).join('\n');
        expect(prefixPlan).toContain('idx_code_events_run_replay');
        expect(prefixPlan).toMatch(/Index Cond:.*code_session_id.*run_id.*seq/);
        expect(prefixPlan).toMatch(/actual time=[^\n]*rows=25 loops=1/);
        expect(prefixPlan).toMatch(/(?:Rows Removed by Filter: 75|Bitmap Index Scan[^\n]*actual time=[^\n]*rows=100 loops=1)/);
        expect(prefixPlan).not.toMatch(/Seq Scan/);
        plans.push(`${count} 行历史，同轮前缀\n${prefixPlan}`);
      }
      expect(samples[0]).toEqual(samples[1]);
      expect(new Set(samples[0])).toEqual(new Set([5]));
      const planOutput = process.env.NBOT_DISPATCH_TEST_PLAN_FILE;
      if (test.db.driver === 'postgres' && planOutput) await writeFile(planOutput,
        `text/thought/tool_call/status 各 25 帧，每帧锁内 SQL 5 条\n${plans.join('\n\n')}\n`, 'utf8');
    } finally {
      await test.close();
    }
  }, 90_000);
});

describe('R8 批 C e1032 成套升级、目录解耦、游标轮转与快照关连接', () => {
  type Fixture = Awaited<ReturnType<typeof fixture>>;

  /** 绕过夹具的现行协议连接，发送指定（可能过旧的）hello 并收集回包与关闭事件。 */
  async function openRawWorker(h: Fixture) {
    const ws = new WebSocket(`${h.address.replace(/^http/, 'ws')}/ws/worker`, { headers: { 'x-worker-token': h.workerToken } });
    const received: Array<Record<string, unknown>> = [];
    ws.on('message', (raw) => received.push(JSON.parse(raw.toString()) as Record<string, unknown>));
    const closed = new Promise<{ code: number; reason: string }>((resolve) => {
      ws.once('close', (code, reason) => resolve({ code, reason: reason.toString() }));
    });
    await new Promise<void>((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
    return { ws, received, closed };
  }

  it('e1032 hello 严格拒绝缺字段 pre-v1、v1、v2，不覆盖当前在线连接、不把未决执行或待停止任务当作已停止', async () => {
    const h = await fixture();
    try {
      const sessionId = await h.session();
      await h.post(`sessions/${sessionId}/messages`, { content: 'old', clientMsgId: 'pending-exec' });
      await vi.waitFor(() => expect(h.frames.filter((f) => f.type === 'code.run_turn' && f.payload?.sessionId === sessionId)).toHaveLength(1));
      // 撤销 RPC 不回报目录证明；由连接上的权威快照补齐目录证明，留下待精确 ACK 的停止目标。
      h.rpcHandlers.set('projects.revoke', async () => ({}));
      const deleting = await h.bundle.app.inject({ method: 'DELETE', url: `/api/v1/code/projects/${h.projectId}`, headers: h.headers });
      expect(deleting.statusCode).toBe(200);
      expect(deleting.json().data).toEqual({ deletedId: h.projectId, workerCleanupPending: true });
      await vi.waitFor(async () => {
        const [entry] = await listProjectRevocations(h.db, h.nodeId);
        expect(entry).toMatchObject({ projectId: h.projectId, directoriesApplied: true,
          stops: [expect.objectContaining({ sessionId, stopEpoch: '1', needsAck: true })] });
      });
      // 另建保留项目与在途会话，验证拒绝旧 hello 不会中断正在执行的任务。
      const keepDir = path.join(testHome, 'keep-project');
      await mkdir(keepDir, { recursive: true });
      const keep = await h.post('projects', { name: 'keep', absPath: keepDir });
      expect(keep.statusCode).toBe(201);
      const liveSession = (await h.post('sessions', { projectId: keep.json().data.id, agentId: 'codex' })).json().data.id as string;
      await h.post(`sessions/${liveSession}/messages`, { content: 'live', clientMsgId: 'live-input' });
      await vi.waitFor(() => expect(h.frames.filter((f) => f.type === 'code.run_turn' && f.payload?.sessionId === liveSession)).toHaveLength(1));
      const identity = h.workerHub.captureCodeDispatchConnection()?.identity;
      expect(identity).toBeTruthy();
      const stopsBefore = (await listProjectRevocations(h.db, h.nodeId))[0].stops;
      const liveBefore = await h.db.query('SELECT status, active_dispatch_client_msg_id, dispatch_stop_epoch::text AS stop FROM code_sessions WHERE id=$1', [liveSession]);
      const frameCountBefore = h.frames.length;
      const variants: Array<Record<string, unknown>> = [
        { installId: h.installId, nodeKey: 'pre-v1-worker', dispatchProtocol: 1, receiptStoreId: randomUUID() },
        { installId: h.installId, nodeKey: 'v1-worker', dispatchProtocol: 1, receiptStoreId: randomUUID(), authorizationSync: 1 },
        { installId: h.installId, nodeKey: 'v2-worker', dispatchProtocol: 1, receiptStoreId: randomUUID(), authorizationSync: 2 },
      ];
      for (const payload of variants) {
        const raw = await openRawWorker(h);
        raw.ws.send(JSON.stringify({ type: 'worker.hello', payload }));
        const closeInfo = await raw.closed;
        expect(closeInfo.code).toBe(4003);
        expect(closeInfo.reason).toContain('请先成套升级 Worker');
        expect(raw.received).toContainEqual({ type: 'worker.error', payload: expect.objectContaining({
          code: 'WORKER_UPGRADE_REQUIRED', message: expect.stringContaining('请先成套升级 Worker'),
        }) });
        expect(h.workerHub.isOnline()).toBe(true);
        expect(h.workerHub.isQueueDispatchReady()).toBe(true);
        expect(h.workerHub.captureCodeDispatchConnection()?.identity).toBe(identity);
      }
      // 当前连接与未决执行/待停止任务保持原样；旧 socket 关闭未触发断线/离线状态机。
      expect(await h.db.query('SELECT status, active_dispatch_client_msg_id, dispatch_stop_epoch::text AS stop FROM code_sessions WHERE id=$1', [liveSession]))
        .toEqual(liveBefore);
      expect((await listProjectRevocations(h.db, h.nodeId))[0].stops).toEqual(stopsBefore);
      expect(h.frames.slice(frameCountBefore).filter((f) => f.type === 'code.abort_ack')).toEqual([]);
      expect(h.frames.slice(frameCountBefore).filter((f) => f.type === 'code.abort_session')).toEqual([]);
      expect(h.frames.slice(frameCountBefore).filter((f) => f.method === 'projects.revoke')).toEqual([]);
      // 新安装的旧协议 hello 也不登记节点。
      const unknownInstall = randomUUID();
      const extra = await openRawWorker(h);
      extra.ws.send(JSON.stringify({ type: 'worker.hello', payload: {
        installId: unknownInstall, nodeKey: 'unknown-old', dispatchProtocol: 1, receiptStoreId: randomUUID(), authorizationSync: 2,
      } }));
      expect((await extra.closed).code).toBe(4003);
      expect(await h.db.query('SELECT id FROM worker_nodes WHERE install_id=$1', [unknownInstall])).toEqual([]);
    } finally {
      await h.close();
    }
  });

  it('e1032 离线时旧协议 hello 不登记节点也不进入在线态', async () => {
    const h = await fixture();
    try {
      await h.disconnect();
      await vi.waitFor(() => expect(h.workerHub.isOnline()).toBe(false));
      const unknownInstall = randomUUID();
      const raw = await openRawWorker(h);
      raw.ws.send(JSON.stringify({ type: 'worker.hello', payload: {
        installId: unknownInstall, nodeKey: 'offline-old', dispatchProtocol: 1, receiptStoreId: randomUUID(),
      } }));
      expect((await raw.closed).code).toBe(4003);
      expect(await h.db.query('SELECT id FROM worker_nodes WHERE install_id=$1', [unknownInstall])).toEqual([]);
      expect(h.workerHub.isOnline()).toBe(false);
      expect(h.workerHub.captureCodeDispatchConnection()).toBeNull();
      expect(h.workerHub.getConnectionState()).not.toBe('online');
    } finally {
      await h.close();
    }
  });

  it('R8-ENG-5 撤权停止 RPC 超时/失败也推进持久探测游标，循环覆盖后续目标且不删未确认停止', async () => {
    const h = await fixture();
    try {
      await h.disconnect();
      await vi.waitFor(() => expect(h.workerHub.isOnline()).toBe(false));
      const projectId = randomUUID();
      const ids = Array.from({ length: 18 }, (_, index) => `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`);
      const stops = ids.map((sessionId) => ({ sessionId, stopEpoch: '1', runId: null, needsAck: true }));
      await recordProjectRevocation(h.db, h.nodeId, { projectId, stops });
      const revokeBatches: string[][] = [];
      h.rpcHandlers.set('projects.revoke', async (params) => {
        const batch = (Array.isArray(params.stops) ? params.stops : []) as Array<{ sessionId: string }>;
        revokeBatches.push(batch.map(({ sessionId }) => sessionId));
        throw new Error('fixture: revoke RPC timeout');
      });
      await h.connect(undefined, { nodeKey: 'cursor-worker' });
      // 停掉 1s 限速重放计时器并确认它已按限速排程；随后手动驱动各轮验证持久游标轮转。
      const timer = h.workerHub as unknown as { revocationRetryTimer: ReturnType<typeof setTimeout> | null };
      expect(timer.revocationRetryTimer).toBeTruthy();
      clearTimeout(timer.revocationRetryTimer!);
      timer.revocationRetryTimer = null;
      // 单次对账最多两轮：超时后每轮推进游标并保留全部 18 个未确认目标。
      expect(revokeBatches).toHaveLength(2);
      expect(revokeBatches[0]).toEqual(ids.slice(0, 16));
      expect(revokeBatches[1]).toEqual([...ids.slice(16), ...ids.slice(0, 14)]);
      expect(new Set(revokeBatches.flat())).toEqual(new Set(ids));
      const raw = await h.db.query<{ revocation: Record<string, unknown> }>(
        `SELECT agents_status->'pendingCodeProjectRevocations'->$1 AS revocation FROM worker_nodes WHERE id=$2`, [projectId, h.nodeId]);
      expect(raw[0]?.revocation).toMatchObject({ probeAfter: ids[13], directoriesApplied: true });
      expect((raw[0]?.revocation?.stops as unknown[]).length).toBe(18);
      // 快照证明已到且当前连接仍在线：目录收紧已证明即可开放派发，挂起停止不阻塞其他项目。
      expect(h.workerHub.isRunDispatchReady()).toBe(true);
      // 下一轮从持久游标继续轮转，覆盖后续目标，仍不删除任何未确认停止。
      await h.workerHub.retryProjectRevocations();
      if (timer.revocationRetryTimer) { clearTimeout(timer.revocationRetryTimer); timer.revocationRetryTimer = null; }
      expect(revokeBatches).toHaveLength(3);
      expect(revokeBatches[2]).toEqual([...ids.slice(14), ...ids.slice(0, 12)]);
      const rawAfter = await h.db.query<{ revocation: Record<string, unknown> }>(
        `SELECT agents_status->'pendingCodeProjectRevocations'->$1 AS revocation FROM worker_nodes WHERE id=$2`, [projectId, h.nodeId]);
      expect(rawAfter[0]?.revocation).toMatchObject({ probeAfter: ids[11] });
      expect((rawAfter[0]?.revocation?.stops as unknown[]).length).toBe(18);
      await h.workerHub.retryProjectRevocations();
      if (timer.revocationRetryTimer) { clearTimeout(timer.revocationRetryTimer); timer.revocationRetryTimer = null; }
      await h.workerHub.retryProjectRevocations();
      if (timer.revocationRetryTimer) { clearTimeout(timer.revocationRetryTimer); timer.revocationRetryTimer = null; }
      expect(new Set(revokeBatches.flat())).toEqual(new Set(ids));
      expect((await listProjectRevocations(h.db, h.nodeId))[0].stops).toHaveLength(18);
    } finally {
      await h.close();
    }
  });

  it.each(['rpc-error', 'invalid-proof'] as const)('R8-ENG-3 授权快照同步失败关闭当前 socket（%s），离线后不再接受旧目录 /read', async (mode) => {
    const h = await fixture();
    try {
      h.rpcHandlers.set('projects.sync_dirs', async (params) => {
        if (mode === 'rpc-error') throw new Error('fixture: snapshot sync failed');
        return { authorizedDirs: params.authorizedDirs };
      });
      const ws = await h.connect(undefined, { nodeKey: `bad-snapshot-${mode}`, ready: false });
      const closed = new Promise<{ code: number; reason: string }>((resolve) => {
        ws.once('close', (code, reason) => resolve({ code, reason: reason.toString() }));
      });
      const closeInfo = await closed;
      expect(closeInfo.code).toBe(1011);
      expect(closeInfo.reason).toContain('Authorization snapshot sync failed');
      await vi.waitFor(() => expect(h.workerHub.isOnline()).toBe(false));
      expect(h.workerHub.captureCodeDispatchConnection()).toBeNull();
      expect(h.workerHub.captureCodeControlConnection()).toBeNull();
      await expect(h.workerHub.callWorkerRpc('chat.read_file', { path: path.join(testHome, 'secret.txt') }))
        .rejects.toThrow(/offline/i);
    } finally {
      await h.close();
    }
  });

  it('R8-ENG-3 过期旧 socket 的授权同步失败绝不误关新连接', async () => {
    const h = await fixture();
    const firstSync = barrier();
    try {
      let syncCalls = 0;
      h.rpcHandlers.set('projects.sync_dirs', async (params) => {
        syncCalls += 1;
        if (syncCalls === 1) await firstSync.promise;
        return { authorizedDirs: params.authorizedDirs, authorizationApplied: true };
      });
      await h.disconnect();
      // 连接 A：授权快照 RPC 挂起，模拟迟到失败。
      const wsA = await h.connect(undefined, { nodeKey: 'stale-a', ready: false });
      const closedA = new Promise<{ code: number }>((resolve) => wsA.once('close', (code) => resolve({ code })));
      await vi.waitFor(() => expect(syncCalls).toBe(1));
      expect(h.workerHub.isQueueDispatchReady()).toBe(false);
      // 连接 B 替换 A 并完成自己的快照同步；A 的挂起失败/被替换不得误关 B。
      const wsB = await h.connect(undefined, { nodeKey: 'fresh-b' });
      const identityB = h.workerHub.captureCodeDispatchConnection()?.identity;
      expect(wsB.readyState).toBe(WebSocket.OPEN);
      expect(identityB).toBeTruthy();
      expect(await closedA).toMatchObject({ code: 4009 });
      expect(syncCalls).toBeGreaterThanOrEqual(2);
      expect(h.workerHub.isOnline()).toBe(true);
      expect(h.workerHub.captureCodeDispatchConnection()?.identity).toBe(identityB);
      expect(h.workerHub.isQueueDispatchReady()).toBe(true);
      firstSync.resolve();
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(wsB.readyState).toBe(WebSocket.OPEN);
      expect(h.workerHub.isOnline()).toBe(true);
      expect(h.workerHub.captureCodeDispatchConnection()?.identity).toBe(identityB);
      expect(await h.workerHub.callWorkerRpc('chat.read_file', { path: path.join(testHome, 'ok.txt') }))
        .toEqual({ status: 'recovered' });
    } finally {
      firstSync.resolve();
      await h.close();
    }
  });

  it('R8-BIZ-4 授权代际在快照期间变化时旧快照不开放派发，按新代际重取并确认后开放', async () => {
    const h = await fixture();
    const firstSnapshot = barrier();
    const secondSnapshot = barrier();
    try {
      const sessionId = await h.session();
      let syncCalls = 0;
      h.rpcHandlers.set('projects.sync_dirs', async (params) => {
        syncCalls += 1;
        if (syncCalls === 1) {
          await firstSnapshot.promise;
          return { authorizedDirs: ['stale-old-list'], authorizationApplied: true };
        }
        if (syncCalls === 2) await secondSnapshot.promise;
        return { authorizedDirs: params.authorizedDirs, authorizationApplied: true };
      });
      await h.disconnect();
      await h.connect(undefined, { nodeKey: 'generation-worker', ready: false });
      await vi.waitFor(() => expect(syncCalls).toBe(1));
      expect(h.workerHub.isRunDispatchReady()).toBe(false);
      expect(h.workerHub.captureCodeDispatchConnection()).toBeNull();
      // 模拟快照在途时授权代际被并发推进（真实授权入口同样串行推进代际），旧快照不得作为现行证明。
      (h.workerHub as unknown as { authorizationGeneration: number }).authorizationGeneration += 1;
      firstSnapshot.resolve();
      await vi.waitFor(() => expect(syncCalls).toBe(2));
      // 旧代际回包作废：不开放派发，也不把旧目录清单写入当前授权。
      expect(h.workerHub.isRunDispatchReady()).toBe(false);
      expect(h.workerHub.captureCodeDispatchConnection()).toBeNull();
      expect(h.workerHub.getActiveAuthorizedDirs()).not.toContain('stale-old-list');
      expect((await h.post(`sessions/${sessionId}/send-queue`, { content: 'queued', clientMsgId: 'gen-queue' })).statusCode).toBe(201);
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(h.frames.filter((f) => f.type === 'code.run_turn' && f.payload?.sessionId === sessionId)).toEqual([]);
      secondSnapshot.resolve();
      await vi.waitFor(() => expect(h.workerHub.isRunDispatchReady()).toBe(true));
      const identity = h.workerHub.captureCodeDispatchConnection()?.identity;
      expect(identity).toBeTruthy();
      const lastSync = h.frames.filter((f) => f.method === 'projects.sync_dirs').at(-1);
      expect(new Set(h.workerHub.getActiveAuthorizedDirs())).toEqual(new Set(lastSync?.params?.authorizedDirs as string[]));
      expect(h.workerHub.captureCodeDispatchConnection()?.identity).toBe(identity);
      await vi.waitFor(() => expect(h.frames.filter((f) => f.type === 'code.run_turn' && f.payload?.sessionId === sessionId)).toHaveLength(1));
    } finally {
      firstSnapshot.resolve();
      secondSnapshot.resolve();
      await h.close();
    }
  });

  it('R8-ENG-4 撤权先落围栏：在途 Git 准备回包后持久化清理意图，重连后安全重放', async () => {
    const h = await fixture();
    const createEntered = barrier();
    const releaseCreate = barrier();
    try {
      const sessionId = await h.session();
      const wtPath = path.join(testHome, 'worktrees', 'repo', sessionId);
      const branch = `nbot/${sessionId.slice(0, 8)}`;
      h.rpcHandlers.set('worktree.create', async () => {
        createEntered.resolve();
        await releaseCreate.promise;
        return { ok: true, created: true, path: wtPath, branch, baseRef: 'a'.repeat(40), baseBranch: 'main' };
      });
      h.rpcHandlers.set('projects.revoke', async (params) => ({
        projectId: params.projectId, authorizationApplied: true, directoriesApplied: true,
        authorizedDirs: params.authorizedDirs, stoppedSessionIds: [],
      }));
      const removeCalls: Array<Record<string, unknown>> = [];
      let removeAttempts = 0;
      h.rpcHandlers.set('worktree.remove', async (params) => {
        removeCalls.push(params);
        removeAttempts += 1;
        if (removeAttempts === 1) throw new Error('fixture: worker cleanup temporarily unavailable');
        return { removed: true, kept: false, reasons: [], authorizedDirs: [testHome] };
      });
      const creating = createSessionWorktree({ db: h.db, workerHub: h.workerHub, sessionId, repoPath: testHome });
      await createEntered.promise;
      const revokeStartedAt = Date.now();
      const deleted = await h.bundle.app.inject({
        method: 'DELETE', url: `/api/v1/code/projects/${h.projectId}`, headers: h.headers,
      });
      expect(deleted.statusCode).toBe(200);
      expect(Date.now() - revokeStartedAt).toBeLessThan(5000);
      expect(await h.db.query('SELECT id FROM code_sessions WHERE id=$1', [sessionId])).toEqual([]);
      releaseCreate.resolve();
      expect(await creating).toMatchObject({ status: 'none' });
      const readIntents = async () => {
        const rows = await h.db.query<{ intents: Record<string, Record<string, unknown>> | null }>(
          `SELECT agents_status->'pendingCodeWorktreeCleanups' AS intents FROM worker_nodes WHERE id=$1`,
          [h.nodeId]
        );
        return Object.values(rows[0]?.intents ?? {});
      };
      await vi.waitFor(async () => expect(await readIntents()).toContainEqual(expect.objectContaining({
        projectId: h.projectId, sessionId, path: wtPath, branch, created: true, state: 'pending',
      })), { timeout: 5000 });
      await vi.waitFor(() => expect(removeCalls.length).toBeGreaterThanOrEqual(1), { timeout: 5000 });
      expect(removeCalls[0]).toMatchObject({ worktreePath: wtPath, branch, sessionId, preparedOnly: true });
      // 等价进程重启后的安装重连：重放持久清理意图并收敛待办。
      await h.disconnect();
      await h.connect();
      await vi.waitFor(async () => expect(await readIntents()).toEqual([]), { timeout: 5000 });
      expect(removeCalls.filter((call) => call.worktreePath === wtPath && call.preparedOnly === true).length)
        .toBeGreaterThanOrEqual(2);
    } finally {
      releaseCreate.resolve();
      await h.close();
    }
  });

  it('R8-ENG-4 回包后保存归属失败仍保留可重放清理意图并安全清理', async () => {
    const h = await fixture();
    try {
      const sessionId = await h.session();
      const wtPath = path.join(testHome, 'worktrees', 'save-fail', sessionId);
      const branch = `nbot/${sessionId.slice(0, 8)}`;
      h.rpcHandlers.set('worktree.create', async () => ({
        ok: true, created: true, path: wtPath, branch, baseRef: 'a'.repeat(40), baseBranch: 'main',
      }));
      const removeCalls: Array<Record<string, unknown>> = [];
      h.rpcHandlers.set('worktree.remove', async (params) => {
        removeCalls.push(params);
        return { removed: true, kept: false, reasons: [] };
      });
      const originalQuery = h.db.query.bind(h.db);
      let failedSave = false;
      const querySpy = vi.spyOn(h.db, 'query').mockImplementation(async <T extends Record<string, unknown>>(
        sql: string, params?: unknown[]
      ) => {
        if (!failedSave && sql.includes('UPDATE code_sessions') && sql.includes('SET worktree_path=$2')) {
          failedSave = true;
          throw new Error('fixture: save ownership query failed');
        }
        return originalQuery<T>(sql, params);
      });
      let created: Awaited<ReturnType<typeof createSessionWorktree>>;
      try {
        created = await createSessionWorktree({ db: h.db, workerHub: h.workerHub, sessionId, repoPath: testHome });
      } finally {
        querySpy.mockRestore();
      }
      expect(failedSave).toBe(true);
      expect(created).toMatchObject({ status: 'failed', error: expect.stringContaining('save ownership query failed') });
      expect(removeCalls).toContainEqual(expect.objectContaining({
        worktreePath: wtPath, branch, sessionId, preparedOnly: true, repoPath: testHome,
      }));
      const rows = await h.db.query<{ intents: Record<string, unknown> | null }>(
        `SELECT agents_status->'pendingCodeWorktreeCleanups' AS intents FROM worker_nodes WHERE id=$1`, [h.nodeId]);
      expect(Object.values(rows[0]?.intents ?? {})).toEqual([]);
      expect(await h.db.query('SELECT worktree_status, worktree_path FROM code_sessions WHERE id=$1', [sessionId]))
        .toEqual([{ worktree_status: 'failed', worktree_path: null }]);
    } finally {
      await h.close();
    }
  });

  it('R8-ENG-4 授权失败或末事务失败时保留清理意图；非本次创建或含改动目录只保留并标记待人工处理', async () => {
    const h = await fixture();
    try {
      const injectFinalTransactionFailure = () => {
        const originalTx = h.db.withTransaction.bind(h.db);
        let injected = false;
        const spy = vi.spyOn(h.db, 'withTransaction').mockImplementation((work) => originalTx(async (tx) => work({
          ...tx,
          query: async <R extends Record<string, unknown>>(sql: string, params?: unknown[]) => {
            if (!injected && sql.includes("worktree_status='ready'") && sql.includes('RETURNING id')) {
              injected = true;
              throw new Error('fixture: final ownership transaction failed');
            }
            return tx.query<R>(sql, params);
          },
        })));
        return { spy, injected: () => injected };
      };
      const readIntents = async () => {
        const rows = await h.db.query<{ intents: Record<string, unknown> | null }>(
          `SELECT agents_status->'pendingCodeWorktreeCleanups' AS intents FROM worker_nodes WHERE id=$1`, [h.nodeId]);
        return Object.values(rows[0]?.intents ?? {});
      };
      // 1) 授信失败：结果不丢失，保留清理意图待重放，重连后清理收敛。
      const firstSession = await h.session();
      const firstPath = path.join(testHome, 'worktrees', 'grant-fail', firstSession);
      const firstBranch = `nbot/${firstSession.slice(0, 8)}`;
      h.rpcHandlers.set('worktree.create', async () => ({
        ok: true, created: true, path: firstPath, branch: firstBranch, baseRef: 'a'.repeat(40), baseBranch: 'main',
      }));
      const removeCalls: Array<Record<string, unknown>> = [];
      let firstRemoveAttempt = 0;
      h.rpcHandlers.set('worktree.remove', async (params) => {
        removeCalls.push(params);
        if (params.worktreePath === firstPath) {
          firstRemoveAttempt += 1;
          if (firstRemoveAttempt === 1) throw new Error('fixture: worker offline during cleanup');
        }
        return { removed: true, kept: false, reasons: [] };
      });
      const grantSpy = vi.spyOn(h.workerHub, 'grantProjectDirectory').mockRejectedValueOnce(new Error('fixture: grant failed'));
      let failedCreate: Awaited<ReturnType<typeof createSessionWorktree>>;
      try {
        failedCreate = await createSessionWorktree({ db: h.db, workerHub: h.workerHub, sessionId: firstSession, repoPath: testHome });
      } finally {
        grantSpy.mockRestore();
      }
      expect(failedCreate).toMatchObject({ status: 'failed', error: expect.stringContaining('grant failed') });
      await vi.waitFor(async () => expect(await readIntents()).toContainEqual(expect.objectContaining({
        sessionId: firstSession, path: firstPath, branch: firstBranch, created: true, state: 'pending',
      })), { timeout: 5000 });
      expect(removeCalls.some((call) => call.worktreePath === firstPath && call.preparedOnly === true)).toBe(true);
      await h.disconnect();
      await h.connect();
      await vi.waitFor(async () => expect(await readIntents()).toEqual([]), { timeout: 5000 });

      // 2) 非本次创建：即使末事务失败也不得盲删，保留目录并标记待人工处理。
      const secondSession = await h.session();
      const secondPath = path.join(testHome, 'worktrees', 'reused', secondSession);
      const secondBranch = `nbot/${secondSession.slice(0, 8)}`;
      await mkdir(secondPath, { recursive: true });
      const reusedFile = path.join(secondPath, 'user-notes.txt');
      await writeFile(reusedFile, 'keep reused');
      h.rpcHandlers.set('worktree.create', async () => ({
        ok: true, created: false, path: secondPath, branch: secondBranch, baseRef: 'a'.repeat(40), baseBranch: 'main',
      }));
      const txFailReused = injectFinalTransactionFailure();
      try {
        expect(await createSessionWorktree({
          db: h.db, workerHub: h.workerHub, sessionId: secondSession, repoPath: testHome,
        })).toMatchObject({ status: 'failed' });
      } finally {
        txFailReused.spy.mockRestore();
      }
      await vi.waitFor(async () => expect(await readIntents()).toContainEqual(expect.objectContaining({
        sessionId: secondSession, path: secondPath, branch: secondBranch, created: false, state: 'manual',
      })), { timeout: 5000 });
      expect(removeCalls.some((call) => call.worktreePath === secondPath)).toBe(false);
      expect(await readFile(reusedFile, 'utf8')).toBe('keep reused');

      // 3) 本次创建但目录含用户改动：清理被安全拒绝，保留目录并标记待人工处理。
      const thirdSession = await h.session();
      const thirdPath = path.join(testHome, 'worktrees', 'dirty', thirdSession);
      const thirdBranch = `nbot/${thirdSession.slice(0, 8)}`;
      await mkdir(thirdPath, { recursive: true });
      const dirtyFile = path.join(thirdPath, 'user-change.txt');
      await writeFile(dirtyFile, 'keep dirty');
      h.rpcHandlers.set('worktree.create', async () => ({
        ok: true, created: true, path: thirdPath, branch: thirdBranch, baseRef: 'a'.repeat(40), baseBranch: 'main',
      }));
      h.rpcHandlers.set('worktree.remove', async (params) => {
        removeCalls.push(params);
        return { removed: false, kept: true, reasons: ['有 1 个未提交文件'] };
      });
      const txFailDirty = injectFinalTransactionFailure();
      try {
        expect(await createSessionWorktree({
          db: h.db, workerHub: h.workerHub, sessionId: thirdSession, repoPath: testHome,
        })).toMatchObject({ status: 'failed' });
      } finally {
        txFailDirty.spy.mockRestore();
      }
      await vi.waitFor(async () => expect(await readIntents()).toContainEqual(expect.objectContaining({
        sessionId: thirdSession, path: thirdPath, branch: thirdBranch, created: true, state: 'manual',
        manualReasons: expect.arrayContaining([expect.stringContaining('未提交')]),
      })), { timeout: 5000 });
      expect(removeCalls).toContainEqual(expect.objectContaining({
        worktreePath: thirdPath, preparedOnly: true,
      }));
      expect(await readFile(dirtyFile, 'utf8')).toBe('keep dirty');
    } finally {
      await h.close();
    }
  });

  it('R8-ENG-4 创建回包失败但携带已保留目录信息时登记待人工处理意图，禁止丢弃或盲删', async () => {
    const h = await fixture();
    try {
      const sessionId = await h.session();
      const wtPath = path.join(testHome, 'worktrees', 'kept-on-revoke', sessionId);
      const branch = `nbot/${sessionId.slice(0, 8)}`;
      await mkdir(wtPath, { recursive: true });
      const keepFile = path.join(wtPath, 'dirty.txt');
      await writeFile(keepFile, 'keep on reply failure');
      const originalCall = h.workerHub.callWorkerRpc.bind(h.workerHub);
      const rpcSpy = vi.spyOn(h.workerHub, 'callWorkerRpc').mockImplementation(((method: string, params: Record<string, unknown>, timeout?: number, expected?: object) => {
        if (method === 'worktree.create') {
          return Promise.reject(Object.assign(new Error('已保留隔离目录：有未提交文件'), {
            data: { ok: false, created: true, path: wtPath, branch, baseRef: 'a'.repeat(40), baseBranch: 'main' },
          }));
        }
        return originalCall(method, params, timeout, expected);
      }) as typeof h.workerHub.callWorkerRpc);
      try {
        expect(await createSessionWorktree({
          db: h.db, workerHub: h.workerHub, sessionId, repoPath: testHome,
        })).toMatchObject({ status: 'failed' });
      } finally {
        rpcSpy.mockRestore();
      }
      const rows = await h.db.query<{ intents: Record<string, unknown> | null }>(
        `SELECT agents_status->'pendingCodeWorktreeCleanups' AS intents FROM worker_nodes WHERE id=$1`, [h.nodeId]);
      expect(Object.values(rows[0]?.intents ?? {})).toContainEqual(expect.objectContaining({
        sessionId, path: wtPath, branch, created: true, state: 'manual',
      }));
      expect(await readFile(keepFile, 'utf8')).toBe('keep on reply failure');
    } finally {
      await h.close();
    }
  });

  it('R8-ENG-6 隔离清理与全量授权快照串行，旧快照不得复装刚清理的隔离目录', async () => {
    const h = await fixture();
    const removeEntered = barrier();
    const releaseRemove = barrier();
    try {
      const sessionId = await h.session();
      const wtPath = path.join(testHome, 'worktrees', 'repo', sessionId);
      const branch = `nbot/${sessionId.slice(0, 8)}`;
      await h.db.query(
        `UPDATE code_sessions SET worktree_status='ready', worktree_path=$2, worktree_branch=$3,
            worktree_base_ref=$4, worktree_base_branch='main', worktree_base_path=$5 WHERE id=$1`,
        [sessionId, wtPath, branch, 'a'.repeat(40), testHome]
      );
      const removeCalls: Array<Record<string, unknown>> = [];
      h.rpcHandlers.set('worktree.remove', async (params) => {
        removeCalls.push(params);
        removeEntered.resolve();
        await releaseRemove.promise;
        return { removed: true, kept: false, reasons: [], authorizedDirs: [testHome] };
      });
      const cleanup = h.bundle.app.inject({
        method: 'POST', url: `/api/v1/code/sessions/${sessionId}/worktree/cleanup`,
        headers: h.headers, payload: { confirmed: true },
      });
      await removeEntered.promise;
      const dummyProjectId = randomUUID();
      await recordProjectRevocation(h.db, h.nodeId, { projectId: dummyProjectId, stops: [] });
      const revokeParams: Array<Record<string, unknown>> = [];
      h.rpcHandlers.set('projects.revoke', async (params) => {
        revokeParams.push(params);
        return {
          projectId: params.projectId, authorizationApplied: true, directoriesApplied: true,
          authorizedDirs: params.authorizedDirs, stoppedSessionIds: [],
        };
      });
      const replay = h.workerHub.retryProjectRevocations();
      await new Promise((resolve) => setTimeout(resolve, 150));
      // 串行门控：清理完成前，授权对账不得用仍含该隔离目录的旧清单调用撤销/快照。
      expect(revokeParams).toEqual([]);
      expect(h.frames.filter((f) => f.method === 'projects.sync_dirs' &&
        Array.isArray(f.params?.authorizedDirs) && (f.params.authorizedDirs as string[]).includes(wtPath))).toEqual([]);
      releaseRemove.resolve();
      const cleaned = await cleanup;
      expect(cleaned.statusCode).toBe(200);
      expect(cleaned.json().data).toMatchObject({ removed: true });
      await replay;
      expect(revokeParams).toHaveLength(1);
      expect(revokeParams[0]?.authorizedDirs).toContain(testHome);
      expect(revokeParams[0]?.authorizedDirs).not.toContain(wtPath);
      expect(removeCalls[0]?.authorizationVersion).toEqual(expect.any(Number));
      expect(h.workerHub.getActiveAuthorizedDirs()).not.toContain(wtPath);
      expect(h.workerHub.getActiveAuthorizedDirs()).toContain(testHome);
    } finally {
      releaseRemove.resolve();
      await h.close();
    }
  });
});

describe('S6 CLI 原通道冻结提交身份与旧权限代', () => {
  it('直发冻结服务端提交身份/CLI 目标节点；旧权限代取消排队项保留正文原键且零新运行帧', async () => {
    const h = await fixture();
    try {
      const sessionId = await h.session();
      const direct = await h.post(`sessions/${sessionId}/messages`, {
        content: 'CLI冻结直发', clientMsgId: 's6-cli-direct-1',
      });
      expect(direct.statusCode).toBe(201);
      await vi.waitFor(() => expect(h.frames.filter((f) =>
        f.type === 'code.run_turn' && f.payload?.clientMsgId === 's6-cli-direct-1')).toHaveLength(1));
      const me = await h.bundle.app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: h.headers });
      const ownerSid = me.json().data.sid as string;
      const [permission] = await h.db.query<{ epoch: string; base: string }>(
        `SELECT (SELECT data_epoch::text FROM backup_restore_data_epoch WHERE singleton) AS epoch,
                (SELECT generation::text FROM code_attention_permission_state WHERE singleton) AS base`
      );
      const [owned] = await h.db.query<Record<string, unknown>>(
        `SELECT origin_data_epoch::text AS origin_data_epoch, origin_owner_id::text AS origin_owner_id,
                origin_sid::text AS origin_sid, origin_permission_generation, target_project_id::text AS target_project_id,
                target_node_id::text AS target_node_id, target_channel, target_install_id::text AS target_install_id,
                target_revision, target_desktop_sid::text AS target_desktop_sid, target_login_generation::text AS target_login_generation
           FROM code_messages WHERE code_session_id = $1 AND client_msg_id = 's6-cli-direct-1'`, [sessionId]
      );
      expect(owned).toMatchObject({
        origin_data_epoch: permission!.epoch,
        origin_sid: ownerSid,
        origin_permission_generation: computePermissionGeneration(permission!.base, 1),
        target_project_id: h.projectId,
        target_node_id: h.nodeId,
        target_channel: 'cli',
        target_install_id: null,
        target_revision: null,
        target_desktop_sid: null,
        target_login_generation: null,
      });
      expect(owned!.origin_owner_id).toBeTruthy();
      // 活动轮占用时第二条排队冻结当前权限代；推进权限代后领取必须拒绝并保留正文/原键
      const queued = await h.post(`sessions/${sessionId}/send-queue`, {
        content: 'CLI旧权限排队正文', clientMsgId: 's6-cli-old-perm',
      });
      expect(queued.statusCode).toBe(201);
      await h.db.query('UPDATE code_attention_permission_state SET generation = generation + 1 WHERE singleton');
      await h.bundle.codeSendDispatcher.dispatchNext(sessionId);
      await vi.waitFor(async () => {
        const [row] = await h.db.query<Record<string, unknown>>(
          `SELECT status, error, content, client_msg_id, origin_permission_generation
             FROM code_send_queue WHERE code_session_id = $1 AND client_msg_id = 's6-cli-old-perm'`, [sessionId]
        );
        expect(row?.status).toBe('canceled');
        expect(row?.error).toBe(OWNERSHIP_INVALID_CANCEL_REASON);
        expect(row?.content).toBe('CLI旧权限排队正文');
        expect(row?.client_msg_id).toBe('s6-cli-old-perm');
        expect(row?.origin_permission_generation).toBe(computePermissionGeneration(permission!.base, 1));
      });
      expect(h.frames.filter((f) => f.type === 'code.run_turn' &&
        f.payload?.clientMsgId === 's6-cli-old-perm')).toHaveLength(0);
    } finally {
      await h.close();
    }
  });
});
