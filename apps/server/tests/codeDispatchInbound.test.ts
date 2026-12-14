import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import pg from 'pg';
import { createApp } from '../src/app.js';
import type { DbContext, DbTx } from '../src/db/index.js';
import { CodeSendDispatcher, type ReconcileResult } from '../src/services/codeSendDispatcher.js';
import { dispatchDatabaseUrl } from './dispatchDatabase.js';

type WireFrame = { type: string; payload?: Record<string, unknown>; reqId?: string; method?: string; params?: Record<string, unknown> };

function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((release) => { resolve = release; });
  return { promise, resolve };
}

let testHome: string;
beforeEach(async () => {
  testHome = await mkdtemp(path.join(tmpdir(), 'nbot-dispatch-inbound-'));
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
  let pendingRecovery: (() => void) | undefined;
  let pauseRecovery = false;
  let socket: WebSocket | undefined;
  const connect = async (installation = installId) => {
    const previous = workerHub.captureCodeDispatchConnection()?.identity;
    const ws = new WebSocket(`${address.replace('http:', 'ws:')}/ws/worker`, { headers: { 'x-worker-token': workerToken } });
    socket = ws;
    ws.on('message', (raw) => {
      const frame = JSON.parse(raw.toString()) as WireFrame;
      frames.push(frame);
      const reply = () => ws.send(JSON.stringify({ type: 'rpc.response', reqId: frame.reqId, ok: true,
        data: { status: 'recovered' } }));
      if (frame.method === 'code.recovery.resume' && pauseRecovery) pendingRecovery = reply;
      else if (frame.reqId) reply();
    });
    await new Promise<void>((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
    ws.send(JSON.stringify({ type: 'worker.hello', payload: { installId: installation, nodeKey: `probe-${installation.slice(0, 8)}`,
      agents: { codex: { ready: true } }, ...(modern ? { dispatchProtocol: 1, receiptStoreId } : {}) } }));
    await vi.waitFor(() => {
      expect(workerHub.captureCodeDispatchConnection()?.identity).not.toBe(previous);
      expect(workerHub.isQueueDispatchReady()).toBe(true);
    }, { timeout: 5000 });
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
      const closed = new Promise<void>((resolve) => socket!.once('close', resolve));
      socket.close();
      await closed;
      socket = undefined;
    }
  };
  const close = async () => {
    await disconnect();
    await bundle.close();
  };
  return { bundle, db, databaseUrl, nodeId, receiptStoreId, connect, disconnect, session, post, send, stream, frames, workerHub, close,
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

  it('P-03 旧 Worker 宽限后仅以对应轮明确中止确认，封口正文隔离并可恢复继续', async () => {
    const h = await fixture(false);
    try {
      const sessionId = await h.session();
      await h.post(`sessions/${sessionId}/messages`, { content: 'old', clientMsgId: 'legacy' });
      const target = { sessionId, clientMsgId: 'legacy', runId: 'old-run' };
      await h.stream({ ...target, kind: 'text', content: '断线前' });
      await h.db.query(`UPDATE code_sessions SET external_session_ref='fixture-ref' WHERE id=$1`, [sessionId]);
      await h.disconnect();
      await vi.waitFor(async () => expect(await h.db.query('SELECT status FROM code_sessions WHERE id=$1', [sessionId]))
        .toEqual([{ status: 'interrupted_offline' }]), { timeout: 5000 });
      await h.connect();
      await h.stream({ ...target, kind: 'error', content: '普通错误' });
      await h.stream({ ...target, kind: 'aborted', runId: 'wrong' });
      await h.stream({ ...target, kind: 'aborted', stopEpoch: '0' });
      expect(h.frames.filter((f) => f.method === 'code.recovery.resume')).toHaveLength(0);
      await h.stream({ ...target, eventId: 'aborted-old-run', kind: 'error', content: '任务已被用户中止' });
      await vi.waitFor(async () => expect(await h.db.query(`SELECT status, recovery_status, dispatch_stop_ack_epoch::text
          FROM code_sessions WHERE id=$1`, [sessionId])).toEqual([{ status: 'idle', recovery_status: 'recovered', dispatch_stop_ack_epoch: '1' }]),
        { timeout: 5000 });
      expect(await h.db.query(`SELECT kind FROM code_session_events WHERE code_session_id=$1`, [sessionId])).toEqual([{ kind: 'text' }]);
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
    const test = await fixture(false);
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
