import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import {
  CodeSendDispatcher,
  type CodeSendDispatcherDeps,
} from '../src/services/codeSendDispatcher.js';

interface Fixture {
  bundle: Awaited<ReturnType<typeof createApp>>;
  dispatcher: CodeSendDispatcher;
  nodeId: string;
  projectId: string;
  sessionId: string;
  sent: Array<{ type: string; payload: Record<string, unknown> }>;
  broadcasts: Array<{ type: string; payload: Record<string, unknown> }>;
  setFail(value: boolean): void;
  setOnline(value: boolean): void;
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
  let fail = false;
  let online = true;
  const workerHub: CodeSendDispatcherDeps['workerHub'] = {
    isOnline: () => online,
    getActiveNodeId: () => (online ? nodeId : null),
    sendToWorker: (type, payload) => {
      if (fail) throw new Error('worker offline');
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
    sent,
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
}> {
  const rows = await fixture.bundle.dbContext.query<{
    status: string;
    attempts: number | string;
    last_error: string | null;
    run_id: string | null;
    error: string | null;
  }>(
    `SELECT status, attempts, last_error, run_id, error
       FROM code_send_queue
      WHERE code_session_id = $1 AND client_msg_id = $2`,
    [fixture.sessionId, clientMsgId]
  );
  return rows[0];
}

describe('B2-5 Hub 队列自动派活', () => {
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

  it('派发失败时队列回 queued 且不脏 running', async () => {
    const fixture = await createFixture();
    try {
      await enqueue(fixture, 'm1', 1);
      fixture.setFail(true);
      expect(await fixture.dispatcher.dispatchNext(fixture.sessionId)).toBe(
        'failed'
      );
      const queued = await queueRow(fixture, 'm1');
      expect(queued.status).toBe('queued');
      expect(queued.last_error).toContain('worker offline');
      const sessions = await fixture.bundle.dbContext.query<{
        status: string;
      }>(`SELECT status FROM code_sessions WHERE id = $1`, [fixture.sessionId]);
      expect(sessions[0].status).toBe('idle');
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

  it('超租约回队列时同步把无运行的 running 会话恢复为 idle', async () => {
    const fixture = await createFixture();
    try {
      await enqueue(fixture, 'm1', 1);
      await fixture.bundle.dbContext.query(
        `UPDATE code_send_queue
            SET status = 'sending', attempts = 1,
                lease_token = 'test-lease', lease_version = 1,
                last_attempt_at = NOW() - INTERVAL '120 seconds'
          WHERE code_session_id = $1 AND client_msg_id = 'm1'`,
        [fixture.sessionId]
      );
      await fixture.bundle.dbContext.query(
        `UPDATE code_sessions SET status = 'running' WHERE id = $1`,
        [fixture.sessionId]
      );
      fixture.setOnline(false);
      const result = await fixture.dispatcher.reconcileSweep();
      expect(result.retried).toBe(1);
      const queued = await queueRow(fixture, 'm1');
      expect(queued.status).toBe('queued');
      expect(queued.last_error).toContain('自动重试');
      const sessions = await fixture.bundle.dbContext.query<{
        status: string;
      }>(`SELECT status FROM code_sessions WHERE id = $1`, [fixture.sessionId]);
      expect(sessions[0].status).toBe('idle');
    } finally {
      await fixture.bundle.close();
    }
  });

  it('sending 超租约且无运行快照时自动重试', async () => {
    const fixture = await createFixture();
    try {
      await enqueue(fixture, 'm1', 1);
      await fixture.bundle.dbContext.query(
        `UPDATE code_send_queue
            SET status = 'sending', attempts = 1,
                lease_token = 'test-lease', lease_version = 1,
                last_attempt_at = NOW() - INTERVAL '120 seconds'
          WHERE code_session_id = $1 AND client_msg_id = 'm1'`,
        [fixture.sessionId]
      );
      const result = await fixture.dispatcher.reconcileSweep();
      expect(result.retried).toBe(1);
      expect(fixture.sent).toHaveLength(1);
      const queued = await queueRow(fixture, 'm1');
      expect(queued.status).toBe('sending');
      expect(Number(queued.attempts)).toBe(2);
    } finally {
      await fixture.bundle.close();
    }
  });

  it('重试耗尽后取消并写入会话系统提示', async () => {
    const fixture = await createFixture();
    try {
      await enqueue(fixture, 'm1', 1);
      await fixture.bundle.dbContext.query(
        `UPDATE code_send_queue
            SET status = 'sending', attempts = 3,
                lease_token = 'test-lease', lease_version = 1,
                last_attempt_at = NOW() - INTERVAL '120 seconds'
          WHERE code_session_id = $1 AND client_msg_id = 'm1'`,
        [fixture.sessionId]
      );
      await fixture.bundle.dbContext.query(
        `UPDATE code_sessions SET status = 'running' WHERE id = $1`,
        [fixture.sessionId]
      );
      const result = await fixture.dispatcher.reconcileSweep();
      expect(result.canceled).toBe(1);
      expect(fixture.sent).toHaveLength(0);
      const queued = await queueRow(fixture, 'm1');
      expect(queued.status).toBe('canceled');
      expect(queued.error).toContain('排队任务派发超时');
      const sessions = await fixture.bundle.dbContext.query<{
        status: string;
      }>(`SELECT status FROM code_sessions WHERE id = $1`, [fixture.sessionId]);
      expect(sessions[0].status).toBe('idle');
      const messages = await fixture.bundle.dbContext.query<{
        content: string;
      }>(
        `SELECT content FROM code_messages
          WHERE code_session_id = $1 AND sender_type = 'system'`,
        [fixture.sessionId]
      );
      expect(messages[0]?.content).toContain('排队任务派发超时');
    } finally {
      await fixture.bundle.close();
    }
  });

  it('运行快照为 error 时也判 sent，绝不重派', async () => {
    const fixture = await createFixture();
    try {
      await enqueue(fixture, 'm-error', 1);
      await fixture.bundle.dbContext.query(
        `UPDATE code_send_queue
            SET status = 'sending', attempts = 1,
                lease_token = 'test-lease', lease_version = 1,
                last_attempt_at = NOW() - INTERVAL '120 seconds'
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
      expect(messages[0]?.content).toContain('升级前在途');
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
      await fixture.bundle.dbContext.query(
        `UPDATE code_send_queue
            SET status = 'sending', attempts = 1,
                lease_token = 'wake-lease', lease_version = 1,
                last_attempt_at = NOW() - INTERVAL '120 seconds'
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

  it('失败回滚遇到已被接管的新租约时不改会话状态', async () => {
    const fixture = await createFixture();
    try {
      await enqueue(fixture, 'm-lease', 1);
      await fixture.bundle.dbContext.query(
        `UPDATE code_send_queue
            SET status = 'sending', lease_token = 'new-lease', lease_version = 2
          WHERE code_session_id = $1 AND client_msg_id = 'm-lease'`,
        [fixture.sessionId]
      );
      await fixture.bundle.dbContext.query(
        `UPDATE code_sessions SET status = 'running' WHERE id = $1`,
        [fixture.sessionId]
      );
      const rows = await fixture.bundle.dbContext.query<{
        id: string;
        code_session_id: string;
        client_msg_id: string;
      }>(
        `SELECT id, code_session_id, client_msg_id FROM code_send_queue
          WHERE code_session_id = $1 AND client_msg_id = 'm-lease'`,
        [fixture.sessionId]
      );
      await (
        fixture.dispatcher as unknown as {
          revertToQueued(
            item: {
              id: string;
              code_session_id: string;
              client_msg_id: string;
              attempts: number;
              lease_token: string;
            },
            message: string
          ): Promise<void>;
        }
      ).revertToQueued(
        {
          id: rows[0]!.id,
          code_session_id: rows[0]!.code_session_id,
          client_msg_id: rows[0]!.client_msg_id,
          attempts: 1,
          lease_token: 'stale-lease',
        },
        'late failure'
      );
      const queue = await fixture.bundle.dbContext.query<{ status: string }>(
        `SELECT status FROM code_send_queue WHERE id = $1`,
        [rows[0]!.id]
      );
      expect(queue[0].status).toBe('sending');
      const session = await fixture.bundle.dbContext.query<{ status: string }>(
        `SELECT status FROM code_sessions WHERE id = $1`,
        [fixture.sessionId]
      );
      expect(session[0].status).toBe('running');
    } finally {
      await fixture.bundle.close();
    }
  });

  it('有运行快照时直接判 sent，不重复派发', async () => {    const fixture = await createFixture();
    try {
      await enqueue(fixture, 'm1', 1);
      await fixture.bundle.dbContext.query(
        `UPDATE code_send_queue
            SET status = 'sending', attempts = 1,
                lease_token = 'test-lease', lease_version = 1,
                last_attempt_at = NOW() - INTERVAL '120 seconds'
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

  it('即时派发连续失败 3 次后取消，不再无限回队', async () => {
    const fixture = await createFixture();
    try {
      await enqueue(fixture, 'm-fail', 1);
      fixture.setFail(true);
      for (let i = 0; i < 3; i += 1) {
        expect(await fixture.dispatcher.dispatchNext(fixture.sessionId)).toBe(
          'failed'
        );
      }
      const queued = await queueRow(fixture, 'm-fail');
      expect(queued.status).toBe('canceled');
      expect(Number(queued.attempts)).toBe(3);
      expect(queued.error).toContain('排队任务派发超时');
      const sessions = await fixture.bundle.dbContext.query<{
        status: string;
      }>(`SELECT status FROM code_sessions WHERE id = $1`, [
        fixture.sessionId,
      ]);
      expect(sessions[0].status).toBe('idle');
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
});
