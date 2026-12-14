/**
 * R1 断线恢复 / 事件幂等 / 队列回执拼接集成测试。
 * 使用真实 PGlite 落库与真实 WorkerHub 入口，不 mock 数据库与状态机。
 */
import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';

interface HubInternals {
  nodeId: string | null;
  nodeKey: string | null;
  online: boolean;
  connectionState: string;
  socket: {
    readyState: number;
    close: (...args: unknown[]) => void;
    send: (raw: string) => void;
  } | null;
  callWorkerRpc: (
    method: string,
    params: Record<string, unknown>,
    timeoutMs?: number
  ) => Promise<unknown>;
  handleWorkerOffline(
    reason: string,
    options?: { wasOnline?: boolean }
  ): Promise<void>;
  handleCodeStream(payload: Record<string, unknown>): Promise<void>;
  handleQueueAck(payload: Record<string, unknown>): Promise<void>;
}

async function setupBundle() {
  const bundle = await createApp({
    databaseUrl: 'pglite://memory',
    logger: false,
    masterKey: 'nbot-r1-integration-master-key-32!',
    jwtSecret: 'nbot-r1-integration-jwt-secret-32!',
    workerToken: 'nbot-r1-integration-worker-token!',
  });
  const ownerRes = await bundle.app.inject({
    method: 'POST',
    url: '/api/v1/auth/setup-owner',
    payload: {
      username: `owner_r1_${Math.random().toString(36).slice(2, 8)}`,
      displayName: '主人',
      password: 'Password#2026',
    },
  });
  const auth = {
    authorization: `Bearer ${ownerRes.json().data.accessToken as string}`,
  };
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
    [projectId, nodeId, `D:/r1/${projectId}`]
  );
  await bundle.dbContext.query(
    `INSERT INTO code_sessions
       (id, project_id, agent_id, title, status, permission_mode,
        external_session_ref, recovery_status, recovery_account_hash)
     VALUES ($1, $2, 'codex', 'R1 集成会话', 'running', 'approval',
             'thread-r1', 'none', 'hash-a')`,
    [sessionId, projectId]
  );

  const acks: Array<Record<string, unknown>> = [];
  const sent: Array<{ type: string; payload: Record<string, unknown> }> = [];
  const hub = bundle.workerHub as unknown as HubInternals;
  hub.nodeId = nodeId;
  hub.nodeKey = 'primary-pc';
  hub.online = true;
  hub.connectionState = 'online';
  hub.socket = {
    readyState: 1,
    close: () => undefined,
    send: (raw: string) => {
      const parsed = JSON.parse(raw) as {
        type?: string;
        payload?: Record<string, unknown>;
      };
      if (parsed.type === 'code.stream_ack') {
        acks.push(parsed.payload ?? {});
      } else if (parsed.type) {
        sent.push({ type: parsed.type, payload: parsed.payload ?? {} });
      }
    },
  };
  return { bundle, auth, nodeId, projectId, sessionId, hub, acks, sent };
}

describe('R1 断线恢复与事件幂等（真实落库）', () => {
  it('重放上一轮终态不重复写消息，也不结束新一轮', async () => {
    const { bundle, sessionId, nodeId, hub, acks } = await setupBundle();
    try {
      // 历史 Worker 的活动指针须可核对到同一安装、同一 runId 的运行快照。
      await bundle.dbContext.query(
        `INSERT INTO code_turn_runs (code_session_id, worker_node_id, run_id, status)
           VALUES ($1, $2, 'run-1', 'running')`, [sessionId, nodeId]
      );
      await bundle.dbContext.query(
        `UPDATE code_sessions SET active_run_id = 'run-1' WHERE id = $1`,
        [sessionId]
      );
      await hub.handleCodeStream({
        sessionId,
        eventId: 'evt-run1-done',
        kind: 'done',
        content: '第一轮正文完成',
        runId: 'run-1',
      });
      const first = await bundle.dbContext.query<{ status: string }>(
        `SELECT status FROM code_sessions WHERE id = $1`,
        [sessionId]
      );
      expect(first[0].status).toBe('idle');
      const messagesAfterFirst = await bundle.dbContext.query<{
        content: string;
      }>(
        `SELECT content FROM code_messages
          WHERE code_session_id = $1 AND sender_type = 'agent'`,
        [sessionId]
      );
      expect(messagesAfterFirst).toHaveLength(1);

      // 同会话已开始新一轮：先写一轮正文，再重放上一轮终态
      await bundle.dbContext.query(
        `INSERT INTO code_turn_runs (code_session_id, worker_node_id, run_id, status)
           VALUES ($1, $2, 'run-2', 'running')`, [sessionId, nodeId]
      );
      await bundle.dbContext.query(
        `UPDATE code_sessions
            SET status = 'running', active_run_id = 'run-2' WHERE id = $1`,
        [sessionId]
      );
      await hub.handleCodeStream({
        sessionId,
        eventId: 'evt-run2-text',
        kind: 'text',
        content: '第二轮正文',
        runId: 'run-2',
      });
      await hub.handleCodeStream({
        sessionId,
        eventId: 'evt-run1-done',
        kind: 'done',
        content: '第一轮正文完成',
        runId: 'run-1',
      });
      const afterReplay = await bundle.dbContext.query<{
        status: string;
        active_run_id: string | null;
      }>(
        `SELECT status, active_run_id FROM code_sessions WHERE id = $1`,
        [sessionId]
      );
      expect(afterReplay[0]).toMatchObject({
        status: 'running',
        active_run_id: 'run-2',
      });
      const messagesAfterReplay = await bundle.dbContext.query<{
        content: string;
      }>(
        `SELECT content FROM code_messages
          WHERE code_session_id = $1 AND sender_type = 'agent'`,
        [sessionId]
      );
      expect(messagesAfterReplay).toHaveLength(1);
      expect(acks.some((ack) => ack.eventId === 'evt-run1-done')).toBe(true);

      await hub.handleCodeStream({
        sessionId,
        eventId: 'evt-run2-done',
        kind: 'done',
        content: '第二轮正文已完成',
        runId: 'run-2',
      });
      const messages = await bundle.dbContext.query<{ content: string }>(
        `SELECT content FROM code_messages
          WHERE code_session_id = $1 AND sender_type = 'agent'
          ORDER BY created_at ASC`,
        [sessionId]
      );
      expect(messages).toHaveLength(2);
      expect(messages[1].content).toContain('第二轮正文');
    } finally {
      await bundle.close();
    }
  });

  it('断线立即进入待恢复门禁，直接发送与队列派发都被拦截（二次断线同样生效）', async () => {
    const { bundle, auth, sessionId, hub, sent } = await setupBundle();
    try {
      await hub.handleWorkerOffline('socket_closed', { wasOnline: true });
      const offline = await bundle.dbContext.query<{
        status: string;
        recovery_status: string;
        recovery_batch: string | number;
        active_run_id: string | null;
      }>(
        `SELECT status, recovery_status, recovery_batch, active_run_id
           FROM code_sessions WHERE id = $1`,
        [sessionId]
      );
      expect(offline[0]).toMatchObject({
        status: 'interrupted_offline',
        recovery_status: 'pending',
        active_run_id: null,
      });
      expect(Number(offline[0].recovery_batch)).toBeGreaterThan(0);

      // 模拟 Worker 已重连但尚未完成恢复对账
      hub.online = true;
      hub.socket = {
        readyState: 1,
        close: () => undefined,
        send: (raw: string) => {
          const parsed = JSON.parse(raw) as {
            type?: string;
            payload?: Record<string, unknown>;
          };
          if (parsed.type) {
            sent.push({ type: parsed.type, payload: parsed.payload ?? {} });
          }
        },
      };
      const sendRes = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/sessions/${sessionId}/messages`,
        headers: auth,
        payload: { content: '直接发送应被拦截', clientMsgId: 'r1-direct-1' },
      });
      expect(sendRes.statusCode).toBe(409);
      expect(sendRes.json().error?.userMessage).toContain('恢复');

      const queueRes = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/sessions/${sessionId}/send-queue`,
        headers: auth,
        payload: { content: '排队也应被拦截', clientMsgId: 'r1-queue-1' },
      });
      expect(queueRes.statusCode).toBe(201);
      const queueRows = await bundle.dbContext.query<{ status: string }>(
        `SELECT status FROM code_send_queue
          WHERE code_session_id = $1 AND client_msg_id = 'r1-queue-1'`,
        [sessionId]
      );
      expect(queueRows[0].status).toBe('queued');
      expect(sent.some((frame) => frame.type === 'code.run_turn')).toBe(false);

      // 历史上已恢复过的会话，再次断线必须重新进入 pending
      await bundle.dbContext.query(
        `UPDATE code_sessions
            SET status = 'running', recovery_status = 'recovered' WHERE id = $1`,
        [sessionId]
      );
      await hub.handleWorkerOffline('socket_closed_again', {
        wasOnline: true,
      });
      const again = await bundle.dbContext.query<{
        recovery_status: string;
      }>(`SELECT recovery_status FROM code_sessions WHERE id = $1`, [
        sessionId,
      ]);
      expect(again[0].recovery_status).toBe('pending');
    } finally {
      await bundle.close();
    }
  });

  it('恢复进行中点击放弃后，迟到的恢复结果不得覆盖 reset_required', async () => {
    const { bundle, auth, sessionId, hub } = await setupBundle();
    try {
      await bundle.dbContext.query(
        `UPDATE code_sessions
            SET status = 'interrupted_offline', recovery_status = 'pending'
          WHERE id = $1`,
        [sessionId]
      );
      await bundle.dbContext.query(
        `INSERT INTO code_messages (code_session_id, sender_type, content)
         VALUES ($1, 'owner', '放弃前请保留这段上下文')`,
        [sessionId]
      );
      const deferred: { resolve?: (value: unknown) => void } = {};
      const rpc = vi.fn(
        () =>
          new Promise((resolve) => {
            deferred.resolve = resolve;
          })
      );
      hub.callWorkerRpc = rpc as unknown as HubInternals['callWorkerRpc'];

      const retryPromise = bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/sessions/${sessionId}/recovery/retry`,
        headers: auth,
      });
      const deadline = Date.now() + 5000;
      while (rpc.mock.calls.length === 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(rpc).toHaveBeenCalledTimes(1);
      const abandonRes = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/sessions/${sessionId}/recovery/abandon`,
        headers: auth,
      });
      expect(abandonRes.statusCode).toBe(200);
      expect(abandonRes.json().data).toMatchObject({
        status: 'reset_required',
      });
      expect(abandonRes.json().data.handoffSummary).toBeTruthy();

      deferred.resolve?.({ status: 'recovered', accountHash: 'hash-b' });
      const retryRes = await retryPromise;
      expect(retryRes.statusCode).toBe(200);
      expect(retryRes.json().data.status).toBe('reset_required');
      const rows = await bundle.dbContext.query<{
        recovery_status: string;
      }>(`SELECT recovery_status FROM code_sessions WHERE id = $1`, [
        sessionId,
      ]);
      expect(rows[0].recovery_status).toBe('reset_required');
      expect(rpc).toHaveBeenCalledTimes(1);
    } finally {
      await bundle.close();
    }
  });

  it('双端同时点恢复只真正发起一次 resume', async () => {
    const { bundle, auth, sessionId, hub } = await setupBundle();
    try {
      await bundle.dbContext.query(
        `UPDATE code_sessions
            SET status = 'interrupted_offline', recovery_status = 'pending'
          WHERE id = $1`,
        [sessionId]
      );
      const deferred: { resolve?: (value: unknown) => void } = {};
      const rpc = vi.fn(
        () =>
          new Promise((resolve) => {
            deferred.resolve = resolve;
          })
      );
      hub.callWorkerRpc = rpc as unknown as HubInternals['callWorkerRpc'];
      const first = bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/sessions/${sessionId}/recovery/retry`,
        headers: auth,
      });
      const second = bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/sessions/${sessionId}/recovery/retry`,
        headers: auth,
      });
      const deadline = Date.now() + 5000;
      while (rpc.mock.calls.length === 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(rpc).toHaveBeenCalledTimes(1);
      deferred.resolve?.({ status: 'recovered', accountHash: 'hash-a' });
      const [a, b] = await Promise.all([first, second]);
      expect(a.statusCode).toBe(200);
      expect(b.statusCode).toBe(200);
      expect(rpc).toHaveBeenCalledTimes(1);
    } finally {
      await bundle.close();
    }
  });

  it('会话不属于当前在线安装时拒绝恢复', async () => {
    const { bundle, auth, sessionId, hub, projectId } = await setupBundle();
    try {
      const otherNodeId = randomUUID();
      await bundle.dbContext.query(
        `INSERT INTO worker_nodes (id, node_key, hostname, platform, online)
         VALUES ($1, 'other-pc', 'other-pc', 'linux', FALSE)`,
        [otherNodeId]
      );
      await bundle.dbContext.query(
        `UPDATE authorized_projects SET worker_node_id = $2 WHERE id = $1`,
        [projectId, otherNodeId]
      );
      await bundle.dbContext.query(
        `UPDATE code_sessions
            SET status = 'interrupted_offline', recovery_status = 'pending'
          WHERE id = $1`,
        [sessionId]
      );
      const rpc = vi.fn(async () => ({ status: 'recovered' }));
      hub.callWorkerRpc = rpc as unknown as HubInternals['callWorkerRpc'];
      const res = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/sessions/${sessionId}/recovery/retry`,
        headers: auth,
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().data.status).toBe('recovery_blocked');
      expect(res.json().data.error).toContain('不属于当前在线的电脑');
      expect(rpc).not.toHaveBeenCalled();
    } finally {
      await bundle.close();
    }
  });

  it('队列回执必须匹配同一租约，并写入消息与运行轮次绑定', async () => {
    const { bundle, sessionId, hub } = await setupBundle();
    try {
      await bundle.dbContext.query(
        `UPDATE code_sessions SET status = 'running' WHERE id = $1`,
        [sessionId]
      );
      await bundle.dbContext.query(
        `INSERT INTO code_send_queue
           (code_session_id, client_msg_id, content, workflow_skill, status,
            position, attempts, lease_token)
         VALUES ($1, 'r1-ack-1', '回执测试', 'auto', 'sending', 1, 1, 'lease-ok')`,
        [sessionId]
      );
      await hub.handleQueueAck({
        sessionId,
        clientMsgId: 'r1-ack-1',
        runId: 'run-ack',
        leaseToken: 'lease-wrong',
      });
      const wrong = await bundle.dbContext.query<{ status: string }>(
        `SELECT status FROM code_send_queue
          WHERE code_session_id = $1 AND client_msg_id = 'r1-ack-1'`,
        [sessionId]
      );
      expect(wrong[0].status).toBe('sending');

      await hub.handleQueueAck({
        sessionId,
        clientMsgId: 'r1-ack-1',
        runId: 'run-ack',
        leaseToken: 'lease-ok',
      });
      const right = await bundle.dbContext.query<{
        status: string;
        run_id: string | null;
        lease_token: string | null;
      }>(
        `SELECT status, run_id, lease_token FROM code_send_queue
          WHERE code_session_id = $1 AND client_msg_id = 'r1-ack-1'`,
        [sessionId]
      );
      expect(right[0]).toMatchObject({
        status: 'sent',
        run_id: 'run-ack',
        lease_token: null,
      });
      const runs = await bundle.dbContext.query<{ client_msg_id: string }>(
        `SELECT client_msg_id FROM code_turn_runs
          WHERE code_session_id = $1 AND run_id = 'run-ack'`,
        [sessionId]
      );
      expect(runs[0]?.client_msg_id).toBe('r1-ack-1');
    } finally {
      await bundle.close();
    }
  });
});
