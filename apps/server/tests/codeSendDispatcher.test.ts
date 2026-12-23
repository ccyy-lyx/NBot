import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import {
  CodeSendDispatcher,
  type CodeSendDispatcherDeps,
} from '../src/services/codeSendDispatcher.js';
import { computePermissionGeneration } from '../src/services/codeAttentionProtocol.js';
import {
  OWNERSHIP_INVALID_CANCEL_REASON,
  OWNERSHIP_POSSIBLY_SENT_REASON,
} from '../src/services/workerDeviceDispatch.js';

interface Fixture {
  bundle: Awaited<ReturnType<typeof createApp>>;
  dispatcher: CodeSendDispatcher;
  nodeId: string;
  projectId: string;
  sessionId: string;
  receiptStoreId: string;
  sent: Array<{ type: string; payload: Record<string, unknown> }>;
  broadcasts: Array<{ type: string; payload: Record<string, unknown> }>;
  setFail(value: boolean): void;
  setOnline(value: boolean): void;
  runCalls: string[];
}

async function createFixture(): Promise<Fixture> {
  const bundle = await createApp({
    databaseUrl: 'pglite://memory',
    logger: false,
    masterKey: 'nbot-b25-dispatcher-master-key-32!',
    jwtSecret: 'nbot-b25-dispatcher-jwt-secret-32!',
    workerToken: 'nbot-b25-dispatcher-worker-token!',
  });
  const nodeId = randomUUID();
  const projectId = randomUUID();
  const sessionId = randomUUID();
  const receiptStoreId = randomUUID();
  await bundle.dbContext.query(
    `INSERT INTO worker_nodes (id, node_key, hostname, platform, online)
     VALUES ($1, 'primary-pc', 'test-pc', 'win32', TRUE)`,
    [nodeId]
  );
  await bundle.dbContext.query(
    `INSERT INTO authorized_projects (id, worker_node_id, name, abs_path)
     VALUES ($1, $2, 'demo', $3)`,
    [projectId, nodeId, `D:/nbot-b25/${projectId}`]
  );
  await bundle.dbContext.query(
    `INSERT INTO code_sessions (id, project_id, agent_id, title, status, permission_mode)
     VALUES ($1, $2, 'codex', '测试会话', 'idle', 'approval')`,
    [sessionId, projectId]
  );

  const sent: Fixture['sent'] = [];
  const broadcasts: Fixture['broadcasts'] = [];
  const runCalls: string[] = [];
  const connection = { identity: {}, nodeId, receiptStoreId };
  let fail = false;
  let online = true;
  const workerHub: CodeSendDispatcherDeps['workerHub'] = {
    isOnline: () => online,
    getActiveNodeId: () => (online ? nodeId : null),
    captureCodeDispatchConnection: () => (online ? connection : null),
    sendToWorker: (type, payload) => {
      if (type === 'code.run_turn') {
        runCalls.push(String(payload.clientMsgId));
        if (fail) throw new Error('Worker 传输调用结果未知');
      }
      sent.push({ type, payload });
    },
  };
  const dispatcher = new CodeSendDispatcher({
    db: bundle.dbContext,
    workerHub,
    clientHub: {
      broadcastToRole: (_role, type, payload) => {
        broadcasts.push({
          type,
          payload: payload as Record<string, unknown>,
        });
      },
    },
    logger: { warn: () => undefined, error: () => undefined },
  });

  return {
    bundle,
    dispatcher,
    nodeId,
    projectId,
    sessionId,
    receiptStoreId,
    sent,
    runCalls,
    broadcasts,
    setFail: (value) => {
      fail = value;
    },
    setOnline: (value) => {
      online = value;
    },
  };
}

async function enqueue(
  fixture: Fixture,
  clientMsgId: string,
  position: number
): Promise<void> {
  await fixture.bundle.dbContext.query(
    `INSERT INTO code_send_queue
       (code_session_id, client_msg_id, content, workflow_skill, position)
     VALUES ($1, $2, $3, 'auto', $4)`,
    [fixture.sessionId, clientMsgId, `内容-${clientMsgId}`, position]
  );
}

async function queueRow(
  fixture: Fixture,
  clientMsgId: string
): Promise<{
  status: string;
  attempts: number | string;
  last_error: string | null;
  run_id: string | null;
  error: string | null;
  lease_token: string | null;
  lease_version: number;
  lease_transport_state: string | null;
}> {
  const rows = await fixture.bundle.dbContext.query<{
    status: string;
    attempts: number | string;
    last_error: string | null;
    run_id: string | null;
    error: string | null;
    lease_token: string | null;
    lease_version: number;
    lease_transport_state: string | null;
  }>(
    `SELECT status, attempts, last_error, run_id, error,
            lease_token, lease_version, lease_transport_state
       FROM code_send_queue
      WHERE code_session_id = $1 AND client_msg_id = $2`,
    [fixture.sessionId, clientMsgId]
  );
  return rows[0];
}

function expireLease(fixture: Fixture) {
  return fixture.dispatcher.reconcileSweep(Date.now() + 120_000);
}

async function sessionSlot(fixture: Fixture) {
  const [row] = await fixture.bundle.dbContext.query(
    `SELECT status, active_dispatch_seq::text, active_dispatch_client_msg_id, active_run_id,
            COALESCE(dispatch_stop_epoch, 0)::text AS stop_epoch,
            COALESCE(dispatch_stop_ack_epoch, 0)::text AS stop_ack_epoch
       FROM code_sessions WHERE id = $1`,
    [fixture.sessionId]
  );
  return row;
}

describe('B2-5 Hub 队列自动派活', () => {
  it.each(['unique', 'ambiguous', 'wrong-install', 'wrong-generation'])(
    '旧队首缺 run_id 时只用同安装同键唯一快照结清送达（%s）', async (mode) => {
      const fixture = await createFixture();
      try {
        const { sessionId, nodeId, dispatcher, bundle: { dbContext: db } } = fixture;
        await enqueue(fixture, 'history', 1);
        await db.query(`UPDATE code_send_queue SET status='sending', attempts=1,
          last_attempt_at=NOW()-INTERVAL '120 seconds' WHERE code_session_id=$1`, [sessionId]);
        await db.query(`INSERT INTO code_messages (code_session_id, sender_type, content, client_msg_id, dispatch_seq)
          VALUES ($1,'owner','history','history',7)`, [sessionId]);
        await db.query(`INSERT INTO code_turn_runs (code_session_id,worker_node_id,run_id,client_msg_id,status,dispatch_seq)
          VALUES ($1,$2,'legacy-run','history','done',$3)`, [sessionId, mode === 'wrong-install' ? randomUUID() : nodeId,
          mode === 'wrong-generation' ? 8 : 7]);
        if (mode === 'ambiguous') await db.query(`INSERT INTO code_turn_runs
          (code_session_id,worker_node_id,run_id,client_msg_id,status,dispatch_seq)
          VALUES ($1,$2,'legacy-other','history','done',7)`, [sessionId, nodeId]);
        const before = await sessionSlot(fixture);
        await dispatcher.reconcileSweep();
        expect(await queueRow(fixture, 'history')).toMatchObject(mode === 'unique'
          ? { status: 'sent', run_id: 'legacy-run' } : { status: 'canceled', run_id: null });
        expect(await sessionSlot(fixture)).toEqual(before);
        expect(fixture.sent).toHaveLength(0);
      } finally {
        await fixture.bundle.close();
      }
    }
  );

  it.each(['same', 'closed', 'stopped', 'newer'])(
    '历史封口后新队首明确未调用，仅原世代和停止版本均有效时可重领（%s）', async (mode) => {
      const fixture = await createFixture();
      try {
        const { sessionId, bundle: { dbContext: db } } = fixture;
        await enqueue(fixture, 'modern', 1);
        await db.query(`UPDATE code_sessions SET legacy_dispatch_fenced_at=NOW(), dispatch_seq=$2,
          dispatch_stop_epoch=$3, dispatch_stop_ack_epoch=$3 WHERE id=$1`, [sessionId, mode === 'newer' ? 9 : 8, mode === 'stopped' ? 2 : 1]);
        await db.query(`INSERT INTO code_messages (code_session_id,sender_type,content,client_msg_id,dispatch_seq,
            dispatch_stop_epoch,dispatch_transport_state,dispatch_close_reason)
          VALUES ($1,'owner','modern','modern',8,1,'not_called',$2)`, [sessionId, mode === 'closed' ? 'superseded' : null]);
        await fixture.dispatcher.dispatchNext(sessionId);
        expect(fixture.runCalls).toEqual(mode === 'same' ? ['modern'] : []);
        if (mode === 'same') {
          expect(fixture.sent[0].payload).toMatchObject({ dispatchSeq: '8', stopEpoch: '1' });
          expect(await sessionSlot(fixture)).toMatchObject({ active_dispatch_seq: '8', active_dispatch_client_msg_id: 'modern' });
        }
      } finally {
        await fixture.bundle.close();
      }
    }
  );

  it('空闲会话的队首自动派发并写用户消息', async () => {
    const fixture = await createFixture();
    try {
      await enqueue(fixture, 'm1', 1);
      const outcome = await fixture.dispatcher.dispatchNext(fixture.sessionId);
      expect(outcome).toBe('dispatched');
      expect(fixture.sent).toHaveLength(1);
      expect(fixture.sent[0].type).toBe('code.run_turn');
      expect(fixture.sent[0].payload).toMatchObject({
        sessionId: fixture.sessionId,
        prompt: '内容-m1',
        clientMsgId: 'm1',
      });

      const queued = await queueRow(fixture, 'm1');
      expect(queued.status).toBe('sending');
      expect(Number(queued.attempts)).toBe(1);
      expect(queued.last_error).toBeNull();

      const sessions = await fixture.bundle.dbContext.query<{
        status: string;
      }>(`SELECT status FROM code_sessions WHERE id = $1`, [fixture.sessionId]);
      expect(sessions[0].status).toBe('running');

      const messages = await fixture.bundle.dbContext.query<{
        content: string;
        client_msg_id: string;
      }>(
        `SELECT content, client_msg_id FROM code_messages
          WHERE code_session_id = $1 AND sender_type = 'owner'`,
        [fixture.sessionId]
      );
      expect(messages).toHaveLength(1);
      expect(messages[0]).toMatchObject({
        content: '内容-m1',
        client_msg_id: 'm1',
      });
      expect(fixture.broadcasts.at(-1)).toMatchObject({
        type: 'code.queue.updated',
        payload: { status: 'sending', clientMsgId: 'm1' },
      });
    } finally {
      await fixture.bundle.close();
    }
  });

  it('运行中不派发，终态后派发下一条', async () => {
    const fixture = await createFixture();
    try {
      await enqueue(fixture, 'm1', 1);
      await fixture.bundle.dbContext.query(
        `UPDATE code_sessions SET status = 'running' WHERE id = $1`,
        [fixture.sessionId]
      );
      expect(await fixture.dispatcher.dispatchNext(fixture.sessionId)).toBe(
        'busy'
      );
      expect(fixture.sent).toHaveLength(0);

      await fixture.bundle.dbContext.query(
        `UPDATE code_sessions SET status = 'idle' WHERE id = $1`,
        [fixture.sessionId]
      );
      expect(await fixture.dispatcher.dispatchNext(fixture.sessionId)).toBe(
        'dispatched'
      );
      expect(fixture.sent).toHaveLength(1);
      expect((await queueRow(fixture, 'm1')).status).toBe('sending');
    } finally {
      await fixture.bundle.close();
    }
  });

  it('并发派发只领取一次队首', async () => {
    const fixture = await createFixture();
    try {
      await enqueue(fixture, 'm1', 1);
      await enqueue(fixture, 'm2', 2);
      const outcomes = await Promise.all([
        fixture.dispatcher.dispatchNext(fixture.sessionId),
        fixture.dispatcher.dispatchNext(fixture.sessionId),
      ]);
      expect(outcomes.filter((outcome) => outcome === 'dispatched')).toHaveLength(
        1
      );
      expect(fixture.sent).toHaveLength(1);
      expect((await queueRow(fixture, 'm1')).status).toBe('sending');
      expect((await queueRow(fixture, 'm2')).status).toBe('queued');
    } finally {
      await fixture.bundle.close();
    }
  });

  it('传输调用抛错时保留已发布归属和在途租约', async () => {
    const fixture = await createFixture();
    try {
      await enqueue(fixture, 'm1', 1);
      await enqueue(fixture, 'm2', 2);
      fixture.setFail(true);
      expect(await fixture.dispatcher.dispatchNext(fixture.sessionId)).toBe(
        'failed'
      );
      expect(await queueRow(fixture, 'm1')).toMatchObject({
        status: 'sending', lease_token: expect.any(String), lease_transport_state: 'call_pending',
      });
      expect(await sessionSlot(fixture)).toMatchObject({
        status: 'running', active_dispatch_seq: '1', active_dispatch_client_msg_id: 'm1', active_run_id: null,
      });
      expect(await fixture.dispatcher.dispatchNext(fixture.sessionId)).toBe('empty');
      expect((await queueRow(fixture, 'm2')).status).toBe('queued');
      expect(fixture.runCalls).toEqual(['m1']);
    } finally {
      await fixture.bundle.close();
    }
  });

  it('Worker 离线时不派发并保留队列', async () => {
    const fixture = await createFixture();
    try {
      await enqueue(fixture, 'm1', 1);
      fixture.setOnline(false);
      expect(await fixture.dispatcher.dispatchNext(fixture.sessionId)).toBe(
        'offline'
      );
      expect(fixture.sent).toHaveLength(0);
      expect((await queueRow(fixture, 'm1')).status).toBe('queued');
    } finally {
      await fixture.bundle.close();
    }
  });

  it('未调用传输的超期预占归还额度并保留空闲会话', async () => {
    const fixture = await createFixture();
    try {
      await enqueue(fixture, 'm1', 1);
      await fixture.bundle.dbContext.query(
        `UPDATE code_send_queue
            SET status = 'sending', attempts = 3,
                lease_token = 'test-lease', lease_version = 1,
                lease_transport_state = 'reserved', lease_mode = 'run', last_attempt_at = NOW()
          WHERE code_session_id = $1 AND client_msg_id = 'm1'`,
        [fixture.sessionId]
      );
      fixture.setOnline(false);
      expect(await expireLease(fixture)).toEqual({ retried: 1, sent: 0, canceled: 0, dispatched: 0 });
      const row = await queueRow(fixture, 'm1');
      expect(row).toMatchObject({ status: 'queued', lease_token: null, lease_transport_state: null });
      expect(Number(row.attempts)).toBe(2);
      expect(await sessionSlot(fixture)).toMatchObject({ status: 'idle', active_dispatch_seq: null });
      expect(fixture.runCalls).toEqual([]);
    } finally {
      await fixture.bundle.close();
    }
  });

  it('同一账本下超期重领只发原收据查询，绝不重发运行帧', async () => {
    const fixture = await createFixture();
    try {
      await enqueue(fixture, 'm1', 1);
      expect(await fixture.dispatcher.dispatchNext(fixture.sessionId)).toBe('dispatched');
      const originalSlot = await sessionSlot(fixture);
      expect(originalSlot).toMatchObject({ status: 'running', active_dispatch_seq: '1', active_dispatch_client_msg_id: 'm1' });
      expect(await expireLease(fixture)).toEqual({ retried: 1, sent: 0, canceled: 0, dispatched: 1 });
      expect(fixture.sent).toHaveLength(2);
      expect(fixture.sent[1]).toMatchObject({ type: 'code.queue_receipt_probe', payload: {
        clientMsgId: 'm1', dispatchSeq: '1', receiptStoreId: fixture.receiptStoreId,
      } });
      expect(fixture.runCalls).toEqual(['m1']);
      expect(await sessionSlot(fixture)).toEqual(originalSlot);
      const queued = await queueRow(fixture, 'm1');
      expect(queued.status).toBe('sending');
      expect(Number(queued.attempts)).toBe(2);
    } finally {
      await fixture.bundle.close();
    }
  });

  it('收据查询超期后取消并写入会话系统提示', async () => {
    const fixture = await createFixture();
    try {
      await enqueue(fixture, 'm1', 1);
      expect(await fixture.dispatcher.dispatchNext(fixture.sessionId)).toBe('dispatched');
      expect(await expireLease(fixture)).toMatchObject({ retried: 1, dispatched: 1 });
      await enqueue(fixture, 'next', 2);
      expect(await expireLease(fixture)).toEqual({ retried: 0, sent: 0, canceled: 1, dispatched: 0 });
      expect(fixture.runCalls).toEqual(['m1']);
      expect(fixture.sent.find(({ type }) => type === 'code.abort_session')).toMatchObject({
        type: 'code.abort_session', payload: { stopEpoch: '1' },
      });
      const queued = await queueRow(fixture, 'm1');
      expect(queued.status).toBe('canceled');
      expect(queued.error).toContain('执行结果未知');
      expect(await sessionSlot(fixture)).toMatchObject({ status: 'aborted', stop_epoch: '1', stop_ack_epoch: '0' });
      expect(await fixture.dispatcher.dispatchNext(fixture.sessionId)).toBe('blocked');
      expect((await queueRow(fixture, 'next')).status).toBe('queued');
      const messages = await fixture.bundle.dbContext.query<{
        content: string;
      }>(
        `SELECT content FROM code_messages
          WHERE code_session_id = $1 AND sender_type = 'system'`,
        [fixture.sessionId]
      );
      expect(messages.some(({ content }) => content.includes('执行结果未知'))).toBe(true);
    } finally {
      await fixture.bundle.close();
    }
  });

  it('运行快照为 error 时也判 sent，绝不重派', async () => {
    const fixture = await createFixture();
    try {
      await enqueue(fixture, 'm-error', 1);
      expect(await fixture.dispatcher.dispatchNext(fixture.sessionId)).toBe('dispatched');
      fixture.sent.length = 0;
      await fixture.bundle.dbContext.query(
        `UPDATE code_send_queue
            SET run_id = 'run-error', last_attempt_at = NOW() - INTERVAL '120 seconds'
          WHERE code_session_id = $1 AND client_msg_id = 'm-error'`,
        [fixture.sessionId]
      );
      await fixture.bundle.dbContext.query(
        `INSERT INTO code_turn_runs
           (code_session_id, worker_node_id, run_id, client_msg_id, status, started_at)
         VALUES ($1, $2, 'run-error', 'm-error', 'error', NOW())`,
        [fixture.sessionId, fixture.nodeId]
      );
      const result = await fixture.dispatcher.reconcileSweep();
      expect(result.sent).toBe(1);
      expect(fixture.sent).toHaveLength(0);
      expect((await queueRow(fixture, 'm-error')).status).toBe('sent');
    } finally {
      await fixture.bundle.close();
    }
  });

  it('0044 升级前旧格式 sending 超租约不自动重派，安全取消', async () => {
    const fixture = await createFixture();
    try {
      await enqueue(fixture, 'm-legacy', 1);
      await fixture.bundle.dbContext.query(
        `UPDATE code_send_queue
            SET status = 'sending', attempts = 1, lease_token = NULL,
                lease_version = 0,
                last_attempt_at = NOW() - INTERVAL '120 seconds'
          WHERE code_session_id = $1 AND client_msg_id = 'm-legacy'`,
        [fixture.sessionId]
      );
      const result = await fixture.dispatcher.reconcileSweep();
      expect(result.canceled).toBe(1);
      expect(fixture.sent).toHaveLength(0);
      expect((await queueRow(fixture, 'm-legacy')).status).toBe('canceled');
      const messages = await fixture.bundle.dbContext.query<{ content: string }>(
        `SELECT content FROM code_messages
          WHERE code_session_id = $1 AND sender_type = 'system'`,
        [fixture.sessionId]
      );
      expect(messages[0]?.content).toContain('执行结果未知');
    } finally {
      await fixture.bundle.close();
    }
  });

  it('R6 唤醒回执丢失时按运行快照对账并补记送达', async () => {
    const fixture = await createFixture();
    try {
      const clientMsgId = 'subagent-wake:r6-lost-ack';
      await fixture.bundle.dbContext.query(
        `UPDATE code_sessions
            SET wake_summary_written_at = NOW(), wake_client_msg_id = $2,
                wake_delivered_at = NULL
          WHERE id = $1`,
        [fixture.sessionId, clientMsgId]
      );
      await enqueue(fixture, clientMsgId, 1);
      expect(await fixture.dispatcher.dispatchNext(fixture.sessionId)).toBe('dispatched');
      fixture.sent.length = 0;
      await fixture.bundle.dbContext.query(
        `UPDATE code_send_queue
            SET run_id = 'wake-run', last_attempt_at = NOW() - INTERVAL '120 seconds'
          WHERE code_session_id = $1 AND client_msg_id = $2`,
        [fixture.sessionId, clientMsgId]
      );
      await fixture.bundle.dbContext.query(
        `INSERT INTO code_turn_runs
           (code_session_id, worker_node_id, run_id, client_msg_id, status, started_at)
         VALUES ($1, $2, 'wake-run', $3, 'done', NOW())`,
        [fixture.sessionId, fixture.nodeId, clientMsgId]
      );
      const result = await fixture.dispatcher.reconcileSweep();
      expect(result.sent).toBe(1);
      expect((await queueRow(fixture, clientMsgId)).status).toBe('sent');
      const sessions = await fixture.bundle.dbContext.query<{
        wake_delivered_at: Date | string | null;
      }>(
        `SELECT wake_delivered_at FROM code_sessions WHERE id = $1`,
        [fixture.sessionId]
      );
      expect(sessions[0].wake_delivered_at).toBeTruthy();
    } finally {
      await fixture.bundle.close();
    }
  });

  it('R6 达到上限取消后的唤醒保持 canceled 且不清零重试次数', async () => {
    const fixture = await createFixture();
    try {
      const clientMsgId = 'subagent-wake:r6-canceled';
      await fixture.bundle.dbContext.query(
        `UPDATE code_sessions
            SET wake_summary_written_at = NOW(), wake_client_msg_id = $2,
                wake_delivered_at = NULL
          WHERE id = $1`,
        [fixture.sessionId, clientMsgId]
      );
      await enqueue(fixture, clientMsgId, 1);
      await fixture.bundle.dbContext.query(
        `UPDATE code_send_queue
            SET status = 'sending', attempts = 3,
                lease_token = 'wake-lease', lease_version = 1,
                last_attempt_at = NOW() - INTERVAL '120 seconds'
          WHERE code_session_id = $1 AND client_msg_id = $2`,
        [fixture.sessionId, clientMsgId]
      );
      expect((await fixture.dispatcher.reconcileSweep()).canceled).toBe(1);
      expect((await queueRow(fixture, clientMsgId)).status).toBe('canceled');
      const replay = await fixture.dispatcher.reconcileSweep();
      expect(replay.sent).toBe(0);
      expect(replay.retried).toBe(0);
      expect(await fixture.dispatcher.dispatchNext(fixture.sessionId)).toBe(
        'empty'
      );
      const row = await queueRow(fixture, clientMsgId);
      expect(row.status).toBe('canceled');
      expect(Number(row.attempts)).toBe(3);
    } finally {
      await fixture.bundle.close();
    }
  });

  it('发前失败补偿遇到已被接管的新租约时不改队列或会话', async () => {
    const fixture = await createFixture();
    try {
      await enqueue(fixture, 'm-lease', 1);
      const db = fixture.bundle.dbContext;
      const query = db.query.bind(db);
      let replaced = false;
      const spy = vi.spyOn(db, 'query').mockImplementation(async (sql, args) => {
        if (!replaced && sql.includes('WITH RECURSIVE chain AS')) {
          replaced = true;
          await query(`UPDATE code_send_queue SET lease_token = 'new-lease', lease_version = lease_version + 1,
            attempts = 2, lease_transport_state = 'invoked' WHERE code_session_id = $1`, [fixture.sessionId]);
          await query(`UPDATE code_sessions SET status = 'running', dispatch_seq = 7, active_dispatch_seq = 7,
            active_dispatch_client_msg_id = 'new-owner', active_run_id = 'new-run' WHERE id = $1`, [fixture.sessionId]);
          return query('SELECT 1 / 0');
        }
        return query(sql, args);
      });
      try {
        expect(await fixture.dispatcher.dispatchNext(fixture.sessionId)).toBe('failed');
      } finally {
        spy.mockRestore();
      }
      expect(replaced).toBe(true);
      expect(await queueRow(fixture, 'm-lease')).toMatchObject({
        status: 'sending', lease_token: 'new-lease', lease_version: 2, attempts: 2, lease_transport_state: 'invoked',
      });
      expect(await sessionSlot(fixture)).toMatchObject({ status: 'running', active_dispatch_seq: '7',
        active_dispatch_client_msg_id: 'new-owner', active_run_id: 'new-run' });
      expect(fixture.runCalls).toEqual([]);
    } finally {
      await fixture.bundle.close();
    }
  });

  it('有确切关联运行快照时直接判 sent，不重复派发', async () => {
    const fixture = await createFixture();
    try {
      await enqueue(fixture, 'm1', 1);
      expect(await fixture.dispatcher.dispatchNext(fixture.sessionId)).toBe('dispatched');
      fixture.sent.length = 0;
      await fixture.bundle.dbContext.query(
        `UPDATE code_send_queue
            SET run_id = 'run-recovered', last_attempt_at = NOW() - INTERVAL '120 seconds'
          WHERE code_session_id = $1 AND client_msg_id = 'm1'`,
        [fixture.sessionId]
      );
      await fixture.bundle.dbContext.query(
        `INSERT INTO code_turn_runs
           (code_session_id, worker_node_id, run_id, client_msg_id, status, started_at)
         VALUES ($1, $2, 'run-recovered', 'm1', 'running', NOW())`,
        [fixture.sessionId, fixture.nodeId]
      );
      const result = await fixture.dispatcher.reconcileSweep();
      expect(result.sent).toBe(1);
      expect(fixture.sent).toHaveLength(0);
      const queued = await queueRow(fixture, 'm1');
      expect(queued.status).toBe('sent');
      expect(queued.run_id).toBe('run-recovered');
    } finally {
      await fixture.bundle.close();
    }
  });

  it('B2-4 恢复未完成时队列不派发，恢复后才继续', async () => {
    const fixture = await createFixture();
    try {
      await enqueue(fixture, 'm1', 1);
      await fixture.bundle.dbContext.query(
        `UPDATE code_sessions SET recovery_status = 'recovery_blocked'
          WHERE id = $1`,
        [fixture.sessionId]
      );
      expect(
        await fixture.dispatcher.dispatchNext(fixture.sessionId)
      ).toBe('blocked');
      expect(fixture.sent).toHaveLength(0);
      expect((await queueRow(fixture, 'm1')).status).toBe('queued');

      await fixture.bundle.dbContext.query(
        `UPDATE code_sessions SET recovery_status = 'recovered'
          WHERE id = $1`,
        [fixture.sessionId]
      );
      expect(
        await fixture.dispatcher.dispatchNext(fixture.sessionId)
      ).toBe('dispatched');
      expect(fixture.sent).toHaveLength(1);
      expect((await queueRow(fixture, 'm1')).status).toBe('sending');
    } finally {
      await fixture.bundle.close();
    }
  });

  it('未知传输结果只查原收据，查询超期后停止并保留原世代', async () => {
    const fixture = await createFixture();
    try {
      await enqueue(fixture, 'm-fail', 1);
      fixture.setFail(true);
      expect(await fixture.dispatcher.dispatchNext(fixture.sessionId)).toBe('failed');
      expect(await expireLease(fixture)).toMatchObject({ retried: 1, canceled: 0, dispatched: 1 });
      expect(await expireLease(fixture)).toMatchObject({ retried: 0, canceled: 1 });
      const queued = await queueRow(fixture, 'm-fail');
      expect(queued.status).toBe('canceled');
      expect(Number(queued.attempts)).toBe(2);
      expect(queued.error).toContain('执行结果未知');
      expect(await sessionSlot(fixture)).toMatchObject({ status: 'aborted',
        active_dispatch_seq: '1', active_dispatch_client_msg_id: 'm-fail', stop_epoch: '1', stop_ack_epoch: '0' });
      expect(fixture.runCalls).toEqual(['m-fail']);
      expect(fixture.sent.filter(({ type }) => type === 'code.queue_receipt_probe')).toHaveLength(1);
      expect(await fixture.dispatcher.dispatchNext(fixture.sessionId)).toBe('blocked');
    } finally {
      await fixture.bundle.close();
    }
  });

  it('超过一页不可派发会话时，后续可派发项仍能推进', async () => {
    const fixture = await createFixture();
    try {
      // 25 个更早的会话都卡在待回答提问上，故意超过一页扫描上限
      const blocked = await fixture.bundle.dbContext.query<{ id: string }>(
        `INSERT INTO code_sessions
           (project_id, agent_id, title, status, permission_mode, updated_at)
         SELECT $1, 'codex', 'blocked', 'idle', 'approval',
                NOW() - INTERVAL '10 minutes'
           FROM generate_series(1, 25)
         RETURNING id`,
        [fixture.projectId]
      );
      await fixture.bundle.dbContext.query(
        `INSERT INTO code_send_queue
           (code_session_id, client_msg_id, content, workflow_skill, position)
         SELECT id, 'blocked-q', '阻塞内容', 'auto', 1 FROM code_sessions
          WHERE project_id = $1 AND title = 'blocked'`,
        [fixture.projectId]
      );
      await fixture.bundle.dbContext.query(
        `INSERT INTO code_questions
           (code_session_id, req_id, title, questions_json)
         SELECT id, 'q-blocked', '待回答', '[]'::jsonb FROM code_sessions
          WHERE project_id = $1 AND title = 'blocked'`,
        [fixture.projectId]
      );
      const target = await fixture.bundle.dbContext.query<{ id: string }>(
        `INSERT INTO code_sessions
           (project_id, agent_id, title, status, permission_mode, updated_at)
         VALUES ($1, 'codex', 'dispatchable', 'idle', 'approval', NOW())
         RETURNING id`,
        [fixture.projectId]
      );
      const targetId = target[0].id;
      await fixture.bundle.dbContext.query(
        `INSERT INTO code_send_queue
           (code_session_id, client_msg_id, content, workflow_skill, position)
         VALUES ($1, 'target-q', '可派发内容', 'auto', 1)`,
        [targetId]
      );
      const dispatched = await fixture.dispatcher.dispatchAllIdle(5);
      expect(dispatched).toBe(1);
      expect(fixture.sent).toHaveLength(1);
      expect(fixture.sent[0].payload.sessionId).toBe(targetId);
      const blockedLeft = await fixture.bundle.dbContext.query<{
        count: string;
      }>(
        `SELECT COUNT(*)::text AS count FROM code_send_queue
          WHERE code_session_id = ANY($1::uuid[]) AND status = 'queued'`,
        [blocked.map((row) => row.id)]
      );
      expect(blockedLeft[0].count).toBe('25');
    } finally {
      await fixture.bundle.close();
    }
  });

  it('S17 旧待决与遗留 waiting_approval 不阻挡领取，真实新待答/审批仍拦领取且零运行帧', async () => {
    const fixture = await createFixture();
    try {
      const db = fixture.bundle.dbContext;
      // 旧 pending 位于归档截止点之前，即使会话留有 waiting_approval 派生状态也可派发。
      await db.query(
        `UPDATE code_sessions SET attention_archived_through_at = NOW() - INTERVAL '1 hour',
           status = 'waiting_approval' WHERE id = $1`, [fixture.sessionId]
      );
      await db.query(
        `INSERT INTO code_approvals (code_session_id, worker_req_id, action_type, status, created_at)
         VALUES ($1, $2, 'file_write', 'pending', NOW() - INTERVAL '2 hours')`,
        [fixture.sessionId, `s17-old-dispatch-apv-${randomUUID()}`]
      );
      await db.query(
        `INSERT INTO code_questions (code_session_id, req_id, title, questions_json, status, created_at)
         VALUES ($1, $2, '旧待答', '[]'::jsonb, 'pending', NOW() - INTERVAL '2 hours')`,
        [fixture.sessionId, `s17-old-dispatch-q-${randomUUID()}`]
      );
      await enqueue(fixture, 'old-ok', 1);
      expect(await fixture.dispatcher.dispatchNext(fixture.sessionId)).toBe('dispatched');
      expect(fixture.runCalls).toEqual(['old-ok']);
      expect(await queueRow(fixture, 'old-ok')).toMatchObject({ status: 'sending', attempts: 1 });
      expect(await db.query(
        'SELECT status FROM code_approvals WHERE code_session_id = $1', [fixture.sessionId]
      )).toEqual([{ status: 'pending' }]);
      expect(await db.query(
        'SELECT status FROM code_questions WHERE code_session_id = $1', [fixture.sessionId]
      )).toEqual([{ status: 'pending' }]);
      expect(await sessionSlot(fixture)).toMatchObject({ status: 'running' });
    } finally {
      await fixture.bundle.close();
    }

    for (const kind of ['question', 'approval'] as const) {
      const blocked = await createFixture();
      try {
        const db = blocked.bundle.dbContext;
        if (kind === 'question') {
          await db.query(
            `INSERT INTO code_questions (code_session_id, req_id, title, questions_json, status, created_at)
             VALUES ($1, $2, '新待答', '[]'::jsonb, 'pending', NOW())`,
            [blocked.sessionId, `s17-active-dispatch-q-${randomUUID()}`]
          );
        } else {
          await db.query(
            `INSERT INTO code_approvals (code_session_id, worker_req_id, action_type, status, created_at)
             VALUES ($1, $2, 'file_write', 'pending', NOW())`,
            [blocked.sessionId, `s17-active-dispatch-apv-${randomUUID()}`]
          );
          await db.query(`UPDATE code_sessions SET status = 'waiting_approval' WHERE id = $1`, [blocked.sessionId]);
        }
        await enqueue(blocked, `active-${kind}`, 1);
        expect(await blocked.dispatcher.dispatchNext(blocked.sessionId)).toBe('blocked');
        expect(blocked.runCalls).toEqual([]);
        expect(await queueRow(blocked, `active-${kind}`)).toMatchObject({
          status: 'queued', attempts: 0, lease_token: null, lease_transport_state: null,
        });
      } finally {
        await blocked.bundle.close();
      }
    }
  });

  it('S17 领取后最终派发前出现新待答/恢复/归档/断线撤权时零运行帧、队列保留，重连后仅派发一次', async () => {
    type Change = (fixture: Fixture, originalQuery: Fixture['bundle']['dbContext']['query']) => Promise<void>;
    const cases: Array<{ label: string; expected: string; change: Change; afterOnline?: boolean }> = [
      {
        label: 'question',
        expected: 'blocked',
        change: async (fixture, originalQuery) => {
          await originalQuery(
            `INSERT INTO code_questions (code_session_id, req_id, title, questions_json, status, created_at)
             VALUES ($1, $2, '领取后新待答', '[]'::jsonb, 'pending', NOW())`,
            [fixture.sessionId, `s17-barrier-q-${randomUUID()}`]
          );
        },
      },
      {
        label: 'recovery',
        expected: 'blocked',
        change: async (fixture, originalQuery) => {
          await originalQuery(`UPDATE code_sessions SET recovery_status = 'pending' WHERE id = $1`, [fixture.sessionId]);
        },
      },
      {
        label: 'archive',
        expected: 'blocked',
        change: async (fixture, originalQuery) => {
          await originalQuery(`UPDATE code_sessions SET archived_at = NOW() WHERE id = $1`, [fixture.sessionId]);
        },
      },
      {
        label: 'offline',
        expected: 'offline',
        change: async (fixture) => { fixture.setOnline(false); },
        afterOnline: true,
      },
    ];
    for (const item of cases) {
      const fixture = await createFixture();
      try {
        const db = fixture.bundle.dbContext;
        const clientMsgId = `barrier-${item.label}`;
        await enqueue(fixture, clientMsgId, 1);
        const originalQuery = db.query.bind(db);
        let release!: () => void;
        let reached!: () => void;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        const hit = new Promise<void>((resolve) => { reached = resolve; });
        let paused = false;
        const spy = vi.spyOn(db, 'query').mockImplementation(((sql: string, params?: unknown[]) => {
          if (!paused && sql.includes('FROM code_session_handoffs') && params?.[0] === fixture.sessionId) {
            paused = true;
            reached();
            return gate.then(() => originalQuery(sql, params));
          }
          return originalQuery(sql, params);
        }) as typeof db.query);
        try {
          const pending = fixture.dispatcher.dispatchNext(fixture.sessionId);
          await Promise.race([
            hit,
            new Promise((_, reject) => setTimeout(() => reject(new Error(`${item.label} barrier timeout`)), 8000)),
          ]);
          expect(await queueRow(fixture, clientMsgId)).toMatchObject({
            status: 'sending', attempts: 1, lease_token: expect.any(String),
          });
          await item.change(fixture, originalQuery);
          release();
          expect(await pending, item.label).toBe(item.expected);
        } finally {
          release();
          spy.mockRestore();
        }
        expect(fixture.runCalls, item.label).toEqual([]);
        expect(await queueRow(fixture, clientMsgId), item.label).toMatchObject({
          status: 'queued', attempts: 0, lease_token: null, lease_transport_state: null,
        });
        if (item.afterOnline) {
          fixture.setOnline(true);
          expect(await fixture.dispatcher.dispatchNext(fixture.sessionId)).toBe('dispatched');
          expect(fixture.runCalls).toEqual([clientMsgId]);
          expect((await queueRow(fixture, clientMsgId)).status).toBe('sending');
        }
      } finally {
        await fixture.bundle.close();
      }
    }
  });
});

describe('S6 队列原归属与退出旧代', () => {
  async function seedOwnedCli(fixture: Fixture, permission: { base: string; epoch: string }) {
    const db = fixture.bundle.dbContext;
    const ownerId = randomUUID();
    const sid = randomUUID();
    await db.query(
      `INSERT INTO users (id, username, display_name, role, status, token_version)
       VALUES ($1, $2, 'Owner', 'owner', 'active', 1)`,
      [ownerId, `s6_${ownerId.slice(0, 8)}`]
    );
    await db.query(
      `INSERT INTO user_sessions (id, user_id, device_type, device_label, refresh_hash, data_epoch)
       VALUES ($1, $2, 'web', '', 's6-refresh', $3::uuid)`,
      [sid, ownerId, permission.epoch]
    );
    return {
      ownerId, sid, permissionGeneration: computePermissionGeneration(permission.base, 1),
    };
  }

  async function readPermission(db: Fixture['bundle']['dbContext']) {
    const [row] = await db.query<{ epoch: string; base: string }>(
      `SELECT (SELECT data_epoch::text FROM backup_restore_data_epoch WHERE singleton) AS epoch,
              (SELECT generation::text FROM code_attention_permission_state WHERE singleton) AS base`
    );
    expect(row?.epoch).toBeTruthy();
    expect(row?.base).toBeTruthy();
    return row!;
  }

  function ownershipValues(
    fixture: Fixture,
    permission: { epoch: string },
    submitter: { ownerId: string; sid: string; permissionGeneration: string }
  ): unknown[] {
    return [
      permission.epoch, submitter.ownerId, submitter.sid, submitter.permissionGeneration,
      fixture.projectId, fixture.nodeId, 'cli', null, null, null, null,
    ];
  }

  const OWNERSHIP_COLUMNS = `origin_data_epoch, origin_owner_id, origin_sid, origin_permission_generation,
    target_project_id, target_node_id, target_channel, target_install_id, target_revision,
    target_desktop_sid, target_login_generation`;
  const OWNERSHIP_CASTS = '$2::uuid, $3::uuid, $4::uuid, $5::text, $6::uuid, $7::uuid, $8::text, ' +
    '$9::uuid, $10::integer, $11::uuid, $12::bigint';

  it('有效原归属的 CLI 队列项照常领取并派发运行帧', async () => {
    const fixture = await createFixture();
    try {
      const db = fixture.bundle.dbContext;
      const permission = await readPermission(db);
      const submitter = await seedOwnedCli(fixture, permission);
      const values = ownershipValues(fixture, permission, submitter);
      await db.query(
        `INSERT INTO code_send_queue (code_session_id, client_msg_id, content, workflow_skill, position, ${OWNERSHIP_COLUMNS})
         VALUES ($1, 'owned-cli-ok', '合法归属任务', 'auto', 1, ${OWNERSHIP_CASTS})`,
        [fixture.sessionId, ...values]
      );
      expect(await fixture.dispatcher.dispatchNext(fixture.sessionId)).toBe('dispatched');
      expect(fixture.runCalls).toEqual(['owned-cli-ok']);
      expect((await queueRow(fixture, 'owned-cli-ok')).status).toBe('sending');
      const [owned] = await db.query<Record<string, unknown>>(
        `SELECT origin_sid::text AS origin_sid, target_channel FROM code_messages
          WHERE code_session_id = $1 AND client_msg_id = 'owned-cli-ok'`,
        [fixture.sessionId]
      );
      expect(owned).toMatchObject({ origin_sid: submitter.sid, target_channel: 'cli' });
    } finally {
      await fixture.bundle.close();
    }
  });

  it('旧权限代使未交接队列项条件取消一次，保留正文原键且零运行帧', async () => {
    const fixture = await createFixture();
    try {
      const db = fixture.bundle.dbContext;
      const permission = await readPermission(db);
      const submitter = await seedOwnedCli(fixture, permission);
      const values = ownershipValues(fixture, permission, submitter);
      await db.query(
        `INSERT INTO code_send_queue (code_session_id, client_msg_id, content, workflow_skill, position, ${OWNERSHIP_COLUMNS})
         VALUES ($1, 'owned-cli-old-perm', '旧权限代正文', 'auto', 1, ${OWNERSHIP_CASTS})`,
        [fixture.sessionId, ...values]
      );
      await db.query('UPDATE code_attention_permission_state SET generation = generation + 1 WHERE singleton');
      const outcome = await fixture.dispatcher.dispatchNext(fixture.sessionId);
      expect(outcome).not.toBe('dispatched');
      expect(fixture.runCalls).toEqual([]);
      const row = await db.query<Record<string, unknown>>(
        `SELECT status, error, content, client_msg_id, origin_permission_generation
           FROM code_send_queue WHERE code_session_id = $1 AND client_msg_id = 'owned-cli-old-perm'`,
        [fixture.sessionId]
      );
      expect(row[0]).toMatchObject({
        status: 'canceled', error: OWNERSHIP_INVALID_CANCEL_REASON,
        content: '旧权限代正文', client_msg_id: 'owned-cli-old-perm',
        origin_permission_generation: submitter.permissionGeneration,
      });
      expect(fixture.broadcasts.some(({ type, payload }) =>
        type === 'code.queue.updated' && payload.status === 'canceled')).toBe(true);
    } finally {
      await fixture.bundle.close();
    }
  });

  it('可能已发的失效归属禁止重派，保留正文、原键与 dispatchSeq/call_pending 证据', async () => {
    const fixture = await createFixture();
    try {
      const db = fixture.bundle.dbContext;
      const permission = await readPermission(db);
      const submitter = await seedOwnedCli(fixture, permission);
      const values = ownershipValues(fixture, permission, submitter);
      await db.query(
        `INSERT INTO code_send_queue (code_session_id, client_msg_id, content, workflow_skill, position, status,
                attempts, lease_token, lease_version, lease_mode, lease_transport_state, last_attempt_at, ${OWNERSHIP_COLUMNS})
         VALUES ($1, 'owned-cli-possible', '可能已发旧任务', 'auto', 1, 'sending', 1, 'lease-s6', 1, 'run',
                'call_pending', NOW() - INTERVAL '600 seconds', ${OWNERSHIP_CASTS})`,
        [fixture.sessionId, ...values]
      );
      await db.query(
        `INSERT INTO code_messages (code_session_id, sender_type, workflow_skill, workflow_mode, content, attachments,
                client_msg_id, dispatch_stop_epoch, dispatch_transport_state, dispatch_changed_at, dispatch_seq, ${OWNERSHIP_COLUMNS})
         VALUES ($1, 'owner', 'auto', 'nbot', '可能已发旧任务', '[]'::jsonb, 'owned-cli-possible', '0',
                'call_pending', NOW() - INTERVAL '600 seconds', 1, ${OWNERSHIP_CASTS})`,
        [fixture.sessionId, ...values]
      );
      await db.query('UPDATE code_attention_permission_state SET generation = generation + 1 WHERE singleton');
      const result = await fixture.dispatcher.reconcileSweep(Date.now() + 120_000);
      expect(result.canceled).toBe(1);
      expect(fixture.runCalls).toEqual([]);
      const [queue] = await db.query<Record<string, unknown>>(
        `SELECT status, error, content, client_msg_id FROM code_send_queue
          WHERE code_session_id = $1 AND client_msg_id = 'owned-cli-possible'`,
        [fixture.sessionId]
      );
      expect(queue).toMatchObject({
        status: 'canceled', error: OWNERSHIP_POSSIBLY_SENT_REASON,
        content: '可能已发旧任务', client_msg_id: 'owned-cli-possible',
      });
      const [message] = await db.query<Record<string, unknown>>(
        `SELECT dispatch_transport_state, dispatch_seq::text AS dispatch_seq, content, client_msg_id
           FROM code_messages WHERE code_session_id = $1 AND client_msg_id = 'owned-cli-possible'`,
        [fixture.sessionId]
      );
      expect(message).toMatchObject({
        dispatch_transport_state: 'call_pending', dispatch_seq: '1',
        content: '可能已发旧任务', client_msg_id: 'owned-cli-possible',
      });
    } finally {
      await fixture.bundle.close();
    }
  });
});
