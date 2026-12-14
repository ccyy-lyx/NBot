import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import type { DbTx } from '../src/db/index.js';
import { retryCodeDispatchStops } from '../src/services/codeDispatchState.js';
import { CodeSendDispatcher, type ReconcileResult } from '../src/services/codeSendDispatcher.js';
import { dispatchDatabaseUrl } from './dispatchDatabase.js';

type Payload = Record<string, unknown>;

async function fixture() {
  let startupSweep: Promise<ReconcileResult> | undefined;
  const databaseUrl = await dispatchDatabaseUrl();
  // 故障注入用例显式推进租约时间，避免后台扫描占用同一轮对账。
  const startup = vi.spyOn(CodeSendDispatcher.prototype, 'start').mockImplementation(function (this: CodeSendDispatcher) {
    startupSweep = this.reconcileSweep();
  });
  const app = await createApp({ databaseUrl, logger: false,
    masterKey: randomUUID(), jwtSecret: randomUUID(), workerToken: randomUUID() }).finally(() => startup.mockRestore());
  await startupSweep;
  const owner = await app.app.inject({ method: 'POST', url: '/api/v1/auth/setup-owner',
    payload: { username: 'owner_dispatch', displayName: 'Owner', password: `Abc-${randomUUID()}` } });
  expect(owner.statusCode).toBe(201);
  const headers = { authorization: `Bearer ${owner.json().data.accessToken}` };
  const db = app.dbContext;
  const nodeId = randomUUID(), projectId = randomUUID(), sessionId = randomUUID(), receiptStoreId = randomUUID();
  await db.query("INSERT INTO worker_nodes (id,node_key,hostname,platform,online) VALUES ($1,'primary-pc','test','win32',true)", [nodeId]);
  await db.query("INSERT INTO authorized_projects (id,worker_node_id,name,abs_path) VALUES ($1,$2,'fixture','D:/dispatch-fixture')", [projectId, nodeId]);
  await db.query("INSERT INTO code_sessions (id,project_id,agent_id,title,status) VALUES ($1,$2,'codex','fixture','idle')", [sessionId, projectId]);
  const hub = app.workerHub as unknown as {
    nodeId: string; online: boolean; receiptStoreId: string;
    socket: { readyState: number; close(): void; send(raw: string): void };
    handleCodeStream(payload: Payload): Promise<void>; handleQueueAck(payload: Payload): Promise<void>;
  };
  const frames: Array<{ type: string; payload: Payload }> = [];
  Object.assign(hub, { nodeId, online: true, receiptStoreId, socket: {
    readyState: 1, close: () => undefined, send: (raw: string) => { frames.push(JSON.parse(raw)); },
  } });
  const url = `/api/v1/code/sessions/${sessionId}`;
  const post = (endpoint: string, payload: Payload) => app.app.inject({ method: 'POST', url: `${url}/${endpoint}`, headers, payload });
  const runFrames = () => frames.filter((frame) => frame.type === 'code.run_turn');
  const currentSlot = () => db.query<{
    active_run_id: string | null; active_dispatch_client_msg_id: string | null; active_dispatch_seq: string | null; status: string;
  }>(`SELECT status, active_run_id, active_dispatch_client_msg_id, active_dispatch_seq::text FROM code_sessions WHERE id = $1`, [sessionId]);
  const input = (clientMsgId: string) => db.query(
    `SELECT dispatch_seq::text, dispatch_transport_state, dispatch_close_reason FROM code_messages WHERE code_session_id = $1 AND client_msg_id = $2`,
    [sessionId, clientMsgId]
  );
  const stream = (frame: Payload, runId: string, kind: string, eventId: string, content?: string) =>
    hub.handleCodeStream({ sessionId, clientMsgId: frame.clientMsgId, dispatchSeq: frame.dispatchSeq, runId, kind, eventId, content });
  const ack = (frame: Payload, runId: string) => hub.handleQueueAck({ sessionId, receiptStoreId,
    clientMsgId: frame.clientMsgId, dispatchSeq: frame.dispatchSeq, leaseToken: frame.leaseToken, runId });
  return { app, db, hub, post, sessionId, stream, ack, runFrames, currentSlot, input, frames };
}

function deferred() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

function pausePreparation(db: Awaited<ReturnType<typeof fixture>>['db']) {
  const reached = deferred();
  const resume = deferred();
  const query = db.query.bind(db);
  let paused = false;
  const spy = vi.spyOn(db, 'query').mockImplementation(async (sql, args) => {
    if (!paused && sql.includes('WITH RECURSIVE chain AS')) {
      paused = true;
      reached.release();
      await resume.promise;
    }
    return query(sql, args);
  });
  return { reached: reached.promise, resume: () => { spy.mockRestore(); resume.release(); } };
}

/** 载荷查库位于预占提交之后、最终复验之前。 */
describe('R8 统一派发探针', () => {
  it('P-05 已发直发保留停止目标直到 Worker 确认', async () => {
    const f = await fixture();
    try {
      const prep = await f.post('messages', { content: 'prepared', clientMsgId: 'stop-direct' });
      expect(prep.statusCode, JSON.stringify(prep.json())).toBe(201);
      expect(f.runFrames()).toHaveLength(1);
      // 网络捕获在对端启动前即返回；停止应持久封口并发带版本的停止帧。
      await f.post('abort', { force: false });
      const abort = f.frames.find(({ type }) => type === 'code.abort_session')?.payload;
      expect(abort).toMatchObject({ sessionId: f.sessionId, stopEpoch: expect.any(String) });
      const input = await f.input('stop-direct');
      expect(input[0]).toMatchObject({ dispatch_seq: '1', dispatch_transport_state: 'invoked', dispatch_close_reason: null });
      expect(await f.currentSlot()).toEqual([{ status: 'aborted', active_run_id: null, active_dispatch_seq: '1', active_dispatch_client_msg_id: 'stop-direct' }]);
    } finally {
      await f.app.close();
    }
  });
  it('P-02 新查询租约只结清已替换原轮，迟到及身份冲突不能消费租约', async () => {
    const f = await fixture();
    try {
      const queued = await f.post('send-queue', { content: 'a', clientMsgId: 'a' });
      expect(queued.statusCode, JSON.stringify(queued.json())).toBe(201);
      const a = f.runFrames()[0].payload;
      expect((await f.post('messages', { content: 'b', clientMsgId: 'b' })).statusCode).toBe(201);
      const b = f.runFrames()[1].payload;
      await f.stream(b, 'run-b', 'done', 'done-b', '正文 B');
      await vi.waitFor(async () => expect(await f.currentSlot()).toEqual([
        { status: 'idle', active_run_id: null, active_dispatch_seq: null, active_dispatch_client_msg_id: null },
      ]));
      await f.app.workerHub.replayPendingCodeTerminals();
      await f.app.codeSendDispatcher.reconcileSweep(Date.now() + 120_000);
      const probe = f.frames.find(({ type }) => type === 'code.queue_receipt_probe')?.payload;
      expect(probe).toMatchObject({ clientMsgId: 'a', dispatchSeq: '1', leaseToken: expect.any(String) });
      expect(probe?.leaseToken).not.toBe(a.leaseToken);
      await f.ack(a, 'run-a');
      await f.ack({ ...probe, dispatchSeq: b.dispatchSeq }, 'run-b');
      expect(await f.db.query("SELECT status FROM code_send_queue WHERE code_session_id = $1 AND client_msg_id = 'a'", [f.sessionId]))
        .toEqual([{ status: 'sending' }]);
      await f.ack(probe!, 'run-a');
      expect(await f.db.query(`SELECT q.status, q.run_id, r.status AS run_status, r.dispatch_seq::text
        FROM code_send_queue q JOIN code_turn_runs r ON r.code_session_id = q.code_session_id AND r.run_id = q.run_id
        WHERE q.code_session_id = $1`, [f.sessionId]))
        .toEqual([{ status: 'sent', run_id: 'run-a', run_status: 'superseded', dispatch_seq: '1' }]);
      expect(f.runFrames()).toHaveLength(2);
      expect((await f.currentSlot())[0]).toMatchObject({ status: 'idle', active_dispatch_seq: null });
    } finally {
      await f.app.close();
    }
  });

  it.each(['rollback', 'invoked', 'commit-response-lost', 'socket-replaced'] as const)(
    'P-04 发布与外部发送分离（%s 故障）', async (fault) => {
    const f = await fixture();
    try {
      expect((await f.post('messages', { content: 'a', clientMsgId: 'a' })).statusCode).toBe(201);
      const a = f.runFrames()[0].payload;
      await f.ack(a, 'run-a');
      const transact = f.db.withTransaction.bind(f.db);
      const query = f.db.query.bind(f.db);
      let injected = false;
      const spy = fault !== 'invoked'
        ? vi.spyOn(f.db, 'withTransaction').mockImplementation(async (work) => {
          let publishing = false;
          const result = await transact((tx) => {
          const run: DbTx['query'] = async (sql, args) => {
            const rows = await tx.query(sql, args);
            if (sql.includes("dispatch_transport_state = 'call_pending'") && args?.[1] === 'b') {
              injected = true;
              publishing = true;
              if (fault === 'rollback') await tx.query('SELECT 1 / 0');
            }
            return rows as never;
          };
          return work({ ...tx, query: run });
          });
          if (publishing && fault === 'commit-response-lost') throw new Error('提交确认丢失');
          if (publishing && fault === 'socket-replaced') f.hub.socket = { ...f.hub.socket };
          return result;
        })
        : vi.spyOn(f.db, 'query').mockImplementation((sql, args) => {
          if (sql.includes("dispatch_transport_state = 'invoked'") && args?.[1] === 'b') {
            injected = true;
            return query('SELECT 1 / 0');
          }
          return query(sql, args);
        });
      const b = await f.post('messages', { content: 'b', clientMsgId: 'b' });
      spy.mockRestore();
      expect(injected).toBe(true);
      if (fault === 'rollback') {
        expect(b.statusCode).toBe(500);
        expect(f.runFrames()).toHaveLength(1);
        expect((await f.currentSlot())[0]).toMatchObject({ active_run_id: 'run-a', active_dispatch_seq: '1' });
        await f.stream(a, 'run-a', 'done', 'done-a', '正文 A');
      } else if (fault === 'invoked') {
        expect(b.statusCode).toBe(201);
        expect(f.runFrames()).toHaveLength(2);
        expect(await f.input('b')).toEqual([{ dispatch_seq: '2', dispatch_transport_state: 'call_pending', dispatch_close_reason: null }]);
        expect(await f.input('a')).toMatchObject([{ dispatch_seq: '1', dispatch_close_reason: 'superseded' }]);
        await f.stream(a, 'run-a', 'done', 'done-a', '过期正文 A');
        await f.stream(f.runFrames()[1].payload, 'run-b', 'done', 'done-b', '正文 B');
      } else {
        expect(b.statusCode).toBe(fault === 'socket-replaced' ? 409 : 500);
        expect(f.runFrames()).toHaveLength(1);
        expect(await f.input('a')).toMatchObject([{ dispatch_seq: '1', dispatch_close_reason: 'superseded' }]);
        await f.stream(a, 'run-a', 'done', 'done-a', '过期正文 A');
        if (fault === 'commit-response-lost') {
          expect(await f.input('b')).toEqual([{ dispatch_seq: '2', dispatch_transport_state: 'call_pending', dispatch_close_reason: null }]);
          expect((await f.currentSlot())[0]).toMatchObject({ active_dispatch_seq: '2', active_dispatch_client_msg_id: 'b' });
          await f.app.codeSendDispatcher.reconcileSweep(Date.now() + 120_000);
          expect(f.frames.find(({ type }) => type === 'code.queue_receipt_probe')?.payload)
            .toMatchObject({ clientMsgId: 'b', dispatchSeq: '2' });
        } else {
          expect(await f.input('b')).toEqual([{ dispatch_seq: '2', dispatch_transport_state: 'not_called', dispatch_close_reason: 'canceled' }]);
          expect((await f.currentSlot())[0]).toMatchObject({ status: 'interrupted_offline', active_dispatch_seq: null, active_run_id: null });
          expect(await f.db.query(`SELECT dispatch_stop_run_id, dispatch_stop_epoch::text, dispatch_stop_ack_epoch
            FROM code_sessions WHERE id=$1`, [f.sessionId])).toEqual([
            { dispatch_stop_run_id: 'run-a', dispatch_stop_epoch: '1', dispatch_stop_ack_epoch: null },
          ]);
          expect((await f.post('messages', { content: 'c', clientMsgId: 'c' })).statusCode).toBe(409);
          await retryCodeDispatchStops(f.db, f.app.workerHub);
          expect(f.frames.find(({ type }) => type === 'code.abort_session')?.payload).toMatchObject({ stopEpoch: '1', runId: 'run-a' });
        }
        expect(f.runFrames()).toHaveLength(1);
      }
      expect(await f.db.query("SELECT content FROM code_messages WHERE code_session_id = $1 AND sender_type = 'agent'", [f.sessionId]))
        .toEqual(fault === 'rollback' ? [{ content: '正文 A' }] : fault === 'invoked' ? [{ content: '正文 B' }] : []);
    } finally {
      await f.app.close();
    }
  });

  it.each([
    ['messages', false], ['messages', true], ['send-queue', false], ['send-queue', true],
  ] as const)('P-05 停止先提交压过 %s 的最后复验（force=%s）', async (endpoint, force) => {
    const f = await fixture();
    try {
      if (endpoint === 'send-queue') await f.db.query(
        `INSERT INTO code_send_queue (code_session_id,client_msg_id,content,workflow_skill,position,attempts)
         VALUES ($1,'stop-target','paused','auto',1,2)`, [f.sessionId]
      );
      if (endpoint === 'send-queue') await f.db.query(
        `INSERT INTO code_messages (code_session_id,client_msg_id,content,sender_type,dispatch_transport_state)
         VALUES ($1,'stop-target','paused','owner','unstarted')`, [f.sessionId]
      );
      const pause = pausePreparation(f.db);
      const request = endpoint === 'messages' ? f.post(endpoint, { content: 'paused', clientMsgId: 'stop-target' })
        : f.app.codeSendDispatcher.dispatchNext(f.sessionId);
      try {
        await Promise.race([pause.reached, request.then(() => { throw new Error('未进入发送准备暂停点'); })]);
        const stop = await f.post('abort', { force });
        expect(stop.statusCode).toBe(200);
        expect(stop.json().data.stopRequestedAt === null).toBe(force);
        expect((await f.currentSlot())[0]).toMatchObject({ status: 'aborted', active_dispatch_seq: null });
      } finally {
        pause.resume();
      }
      const result = await request;
      if (typeof result !== 'string') expect(result.statusCode).toBe(409);
      expect(f.runFrames()).toHaveLength(0);
      expect(await f.input('stop-target')).toMatchObject([{ dispatch_seq: null, dispatch_close_reason: 'aborted' }]);
      if (endpoint === 'send-queue') expect(await f.db.query(
        'SELECT attempts,status,lease_token FROM code_send_queue WHERE code_session_id = $1', [f.sessionId]
      )).toEqual([{ attempts: 2, status: 'canceled', lease_token: null }]);
    } finally {
      await f.app.close();
    }
  });
});
