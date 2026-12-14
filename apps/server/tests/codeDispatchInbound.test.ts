import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { createApp } from '../src/app.js';
import type { DbContext, DbTx } from '../src/db/index.js';

type WireFrame = { type: string; payload?: Record<string, unknown>; reqId?: string };

let testHome: string;
beforeEach(async () => {
  testHome = await mkdtemp(path.join(tmpdir(), 'nbot-dispatch-inbound-'));
  vi.stubEnv('NBOT_HOME', testHome);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(testHome, { recursive: true, force: true });
});

async function fixture(databaseUrl = 'pglite://memory') {
  const workerToken = randomUUID();
  const bundle = await createApp({ databaseUrl, logger: false,
    masterKey: randomUUID(), jwtSecret: randomUUID(), workerToken });
  const { dbContext: db, workerHub } = bundle;
  const receiptStoreId = randomUUID();
  const installId = randomUUID();
  const nodeId = randomUUID();
  const projectId = randomUUID();
  await db.query(`INSERT INTO worker_nodes (id, install_id, node_key, hostname, platform) VALUES ($1,$2,$3,'test','win32')`,
    [nodeId, installId, `probe-${nodeId.slice(0, 8)}`]);
  await db.query(`INSERT INTO authorized_projects (id, worker_node_id, name, abs_path) VALUES ($1,$2,'probe',$3)`,
    [projectId, nodeId, testHome]);
  const address = await bundle.app.listen({ host: '127.0.0.1', port: 0 });
  const frames: WireFrame[] = [];
  let socket: WebSocket | undefined;
  const connect = async (modernProtocol = true) => {
    const ws = new WebSocket(`${address.replace('http:', 'ws:')}/ws/worker`, { headers: { 'x-worker-token': workerToken } });
    socket = ws;
    ws.on('message', (raw) => {
      const frame = JSON.parse(raw.toString()) as WireFrame;
      frames.push(frame);
      if (frame.reqId) ws.send(JSON.stringify({ type: 'rpc.response', reqId: frame.reqId, ok: true,
        data: { status: 'recovered' } }));
    });
    await new Promise<void>((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
    ws.send(JSON.stringify({ type: 'worker.hello', payload: { installId, nodeKey: `probe-${nodeId.slice(0, 8)}`,
      ...(modernProtocol ? { dispatchProtocol: 1, receiptStoreId } : {}) } }));
    await vi.waitFor(() => {
      expect(workerHub.captureCodeDispatchConnection()?.nodeId).toBe(nodeId);
      expect(workerHub.isQueueDispatchReady()).toBe(true);
    }, { timeout: 5000 });
  };
  const session = async (status = 'idle') => {
    const id = randomUUID();
    await db.query(`INSERT INTO code_sessions (id, project_id, agent_id, title, status, permission_mode, runtime_kind)
      VALUES ($1,$2,'codex','dispatch probe',$3,'approval','acp')`, [id, projectId, status]);
    return id;
  };
  const send = (type: string, payload: Record<string, unknown>) => socket!.send(JSON.stringify({ type, payload }));
  const stream = async (payload: Record<string, unknown>) => {
    const eventId = randomUUID();
    send('code.stream', { ...payload, eventId });
    await vi.waitFor(() => expect(frames.some(({ type, payload }) => type === 'code.stream_ack' && payload?.eventId === eventId)).toBe(true),
      { timeout: 5000 });
    return eventId;
  };
  const close = async () => {
    if (socket) {
      const closed = new Promise<void>((resolve) => socket!.once('close', resolve));
      socket.close();
      await closed;
    }
    await bundle.close();
  };
  return { bundle, db, nodeId, receiptStoreId, connect, session, send, stream, frames, workerHub, close };
}

async function setActive(db: DbContext, sessionId: string, clientMsgId: string, seq: string, runId: string | null = null) {
  await db.query(`UPDATE code_sessions SET status='running', dispatch_seq=$2, active_dispatch_seq=$2,
    active_dispatch_client_msg_id=$3, active_run_id=$4 WHERE id=$1`, [sessionId, seq, clientMsgId, runId]);
  await db.query(`INSERT INTO code_messages (code_session_id,sender_type,content,client_msg_id,dispatch_seq,
    dispatch_transport_state,dispatch_run_id) VALUES ($1,'owner','input',$2,$3,'invoked',$4)`,
    [sessionId, clientMsgId, seq, runId]);
}

describe('Code 派发入站所有权（真实 WebSocket）', () => {
  it.each([false, true])('P-01 重领准备期间应用原轮终态并推进队首（bound=%s）', async (bound) => {
    const test = await fixture();
    let release: (() => void) | undefined;
    let restore: (() => void) | undefined;
    try {
      await test.connect();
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
        expect((await dispatcher.reconcileSweep(Date.now() + 120_000)).retried).toBe(1);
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

  it('P-05 强制停止后旧终态与过期停止确认都不能放行队首', async () => {
    const test = await fixture();
    try {
      await test.connect();
      const sessionId = await test.session();
      const owner = await test.bundle.app.inject({ method: 'POST', url: '/api/v1/auth/setup-owner',
        payload: { username: `owner_${sessionId.slice(0, 8)}`, displayName: 'Owner', password: `Abc-${randomUUID()}` } });
      expect(owner.statusCode).toBe(201);
      const headers = { authorization: `Bearer ${owner.json().data.accessToken}` };
      const url = `/api/v1/code/sessions/${sessionId}`;
      const send = (endpoint: string, payload: Record<string, unknown>) => test.bundle.app.inject({
        method: 'POST', url: `${url}/${endpoint}`, headers, payload,
      });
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
      await test.connect(false);
      const sessionId = await test.session('interrupted_offline');
      const legacyId = 'old-input';
      await test.db.query(`UPDATE code_sessions SET recovery_status='pending', external_session_ref='native-probe',
        dispatch_seq=$2, legacy_dispatch_fenced_at=NOW() WHERE id=$1`, [sessionId, scenario === 'positive high-water' ? '1' : '0']);
      await test.db.query(`INSERT INTO code_messages (code_session_id,sender_type,content,client_msg_id)
        VALUES ($1,'owner','old',$2)`, [sessionId, legacyId]);
      await test.db.query(`INSERT INTO code_send_queue (code_session_id,client_msg_id,content,workflow_skill,position,status,lease_token)
        VALUES ($1,$2,'old','auto',1,'sending','old-lease')`, [sessionId, legacyId]);
      const owner = await test.bundle.app.inject({ method: 'POST', url: '/api/v1/auth/setup-owner',
        payload: { username: `owner_${sessionId.slice(0, 8)}`, displayName: 'Owner', password: `Abc-${randomUUID()}` } });
      expect(owner.statusCode).toBe(201);
      const recovered = await test.bundle.app.inject({ method: 'POST',
        url: `/api/v1/code/sessions/${sessionId}/recovery/retry`,
        headers: { authorization: `Bearer ${owner.json().data.accessToken}` } });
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
    const test = await fixture(process.env.NBOT_DISPATCH_TEST_POSTGRES_URL);
    try {
      await test.connect();
      const samples: number[][] = [];
      for (const count of [2_000, 20_000]) {
        const sessionId = await test.session();
        await setActive(test.db, sessionId, 'current', '1', 'current-run');
        await test.db.query(`INSERT INTO code_session_events (code_session_id,seq,event_id,kind,run_id)
          SELECT $1,n,'history-' || n,'text','old-run' FROM generate_series(1,$2::integer) n`, [sessionId, count]);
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
              kind: index % 2 === 0 ? 'text' : 'thought', content: 'current' });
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
        }
        const tailPlan = (await test.db.query<{ 'QUERY PLAN': string }>(`EXPLAIN (ANALYZE, BUFFERS) SELECT seq
          FROM code_session_events WHERE code_session_id=$1 ORDER BY seq DESC LIMIT 1`, [sessionId]))
          .map((entry) => entry['QUERY PLAN']).join('\n');
        expect(tailPlan).toMatch(/Index (?:Only )?Scan Backward/);
        expect(tailPlan).toMatch(/actual time=[^\n]*rows=1 loops=1/);
      }
      expect(samples[0]).toEqual(samples[1]);
      expect(new Set(samples[0])).toEqual(new Set([5]));
    } finally {
      await test.close();
    }
  }, 90_000);
});
