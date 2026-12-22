import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import {
  abandonRecovery,
  recoverPendingSessions,
} from '../src/services/codeRecovery.js';
import type { RecoveryWorkerHub } from '../src/services/codeRecovery.js';

async function setupBundle() {
  const bundle = await createApp({
    databaseUrl: 'pglite://memory',
    logger: false,
    masterKey: 'nbot-b24-recovery-master-key-32!',
    jwtSecret: 'nbot-b24-recovery-jwt-secret-32!',
    workerToken: 'nbot-b24-recovery-worker-token!',
  });
  const ownerRes = await bundle.app.inject({
    method: 'POST',
    url: '/api/v1/auth/setup-owner',
    payload: {
      username: `owner_b24_${Math.random().toString(36).slice(2, 8)}`,
      displayName: '主人',
      password: 'Password#2026',
    },
  });
  const auth = {
    authorization: `Bearer ${ownerRes.json().data.accessToken as string}`,
  };
  const nodeId = randomUUID();
  const projectId = randomUUID();
  await bundle.dbContext.query(
    `INSERT INTO worker_nodes (id, node_key, hostname, platform, online)
     VALUES ($1, 'primary-pc', 'test-pc', 'win32', TRUE)`,
    [nodeId]
  );
  await bundle.dbContext.query(
    `INSERT INTO authorized_projects (id, worker_node_id, name, abs_path)
     VALUES ($1, $2, 'demo', $3)`,
    [projectId, nodeId, `D:/repos/${projectId}`]
  );
  const hub = bundle.workerHub as unknown as {
    nodeId: string | null;
    online: boolean;
    socket: { readyState: number } | null;
    callWorkerRpc: ReturnType<typeof vi.fn>;
    getActiveNodeId: () => string | null;
  };
  hub.nodeId = nodeId;
  hub.online = true;
  hub.getActiveNodeId = () => nodeId;
  hub.socket = {
    readyState: 1,
    close: () => undefined,
    send: () => undefined,
  } as unknown as { readyState: number };
  return { bundle, auth, nodeId, projectId, hub };
}

async function insertSession(
  bundle: Awaited<ReturnType<typeof setupBundle>>['bundle'],
  projectId: string,
  input: {
    status?: string;
    accountHash?: string | null;
    externalRef?: string;
  } = {}
) {
  const sessionId = randomUUID();
  await bundle.dbContext.query(
    `INSERT INTO code_sessions
       (id, project_id, agent_id, title, status, permission_mode,
        external_session_ref, recovery_status, recovery_account_hash)
     VALUES ($1, $2, 'codex', '可恢复会话', $3, 'approval',
             $4, 'none', $5)`,
    [
      sessionId,
      projectId,
      input.status ?? 'interrupted_offline',
      input.externalRef ?? 'thread-1',
      input.accountHash ?? null,
    ]
  );
  return sessionId;
}

describe('B2-4 S2 原生会话恢复状态与确认', () => {
  it('P-03 恢复成功同时关闭原轮、封口并写入一条提示', async () => {
    const { bundle, auth, nodeId, projectId, hub } = await setupBundle();
    try {
      const sessionId = await insertSession(bundle, projectId);
      const db = bundle.dbContext;
      await db.query(`UPDATE code_sessions SET recovery_status = 'pending', dispatch_seq = 12,
        active_dispatch_seq = 12, active_dispatch_client_msg_id = 'interrupted-input', active_run_id = 'interrupted-run'
        WHERE id = $1`, [sessionId]);
      await db.query(`INSERT INTO code_messages (code_session_id, sender_type, content, client_msg_id,
        dispatch_seq, dispatch_transport_state, dispatch_run_id)
        VALUES ($1, 'owner', '中断前的任务', 'interrupted-input', 12, 'acknowledged', 'interrupted-run')`, [sessionId]);
      await db.query(`INSERT INTO code_turn_runs (code_session_id, worker_node_id, run_id, client_msg_id, dispatch_seq)
        VALUES ($1, $2, 'interrupted-run', 'interrupted-input', 12)`, [sessionId, nodeId]);
      hub.callWorkerRpc = vi.fn(async () => ({ status: 'recovered' }));

      const response = await bundle.app.inject({
        method: 'POST', url: `/api/v1/code/sessions/${sessionId}/recovery/retry`, headers: auth,
      });
      expect(response.statusCode).toBe(200);
      expect(response.json().data.status).toBe('recovered');
      expect(hub.callWorkerRpc).toHaveBeenCalledExactlyOnceWith('code.recovery.resume', expect.any(Object), 90_000);
      expect(await db.query(`SELECT s.status, s.dispatch_seq::text, s.active_dispatch_seq, s.active_dispatch_client_msg_id,
          s.active_run_id, s.legacy_dispatch_fenced_at IS NOT NULL AS fenced,
          m.dispatch_close_reason, r.status AS run_status
        FROM code_sessions s JOIN code_messages m ON m.code_session_id = s.id AND m.client_msg_id = 'interrupted-input'
        JOIN code_turn_runs r ON r.code_session_id = s.id WHERE s.id = $1`, [sessionId])).toEqual([{
        status: 'idle', dispatch_seq: '12', active_dispatch_seq: null, active_dispatch_client_msg_id: null,
        active_run_id: null, fenced: true, dispatch_close_reason: 'interrupted', run_status: 'interrupted',
      }]);
      expect(await db.query(`SELECT content FROM code_messages WHERE code_session_id = $1 AND sender_type = 'system'`, [sessionId]))
        .toEqual([{ content: expect.stringContaining('已恢复上次原生会话') }]);
    } finally {
      await bundle.close();
    }
  });

  it('P-05 恢复结果不能覆盖提交更晚的停止版本', async () => {
    const { bundle, auth, projectId, hub } = await setupBundle();
    try {
      const sessionId = await insertSession(bundle, projectId);
      const db = bundle.dbContext;
      let release!: () => void;
      const barrier = new Promise<void>((resolve) => { release = resolve; });
      let called!: () => void;
      const entered = new Promise<void>((resolve) => { called = resolve; });
      hub.callWorkerRpc = vi.fn(async () => {
        called();
        await barrier;
        return { status: 'recovered' };
      });
      const request = bundle.app.inject({
        method: 'POST', url: `/api/v1/code/sessions/${sessionId}/recovery/retry`, headers: auth,
      });
      await Promise.race([entered, request.then(() => { throw new Error('恢复 RPC 未启动'); })]);
      try {
        await db.query(`UPDATE code_sessions SET status = 'aborted', dispatch_stop_epoch = 1 WHERE id = $1`, [sessionId]);
      } finally {
        release();
      }
      const response = await request;
      expect(response.statusCode).toBe(200);
      expect(response.json().data.status).toBe('recovering');
      expect(await db.query(`SELECT status, recovery_status FROM code_sessions WHERE id = $1`, [sessionId]))
        .toEqual([{ status: 'aborted', recovery_status: 'recovering' }]);
      expect(await db.query(`SELECT content FROM code_messages WHERE code_session_id = $1 AND sender_type = 'system'`, [sessionId]))
        .toEqual([]);
    } finally {
      await bundle.close();
    }
  });

  it('retry 恢复成功写状态与系统消息；重复确认幂等', async () => {
    const { bundle, auth, projectId, hub } = await setupBundle();
    try {
      const sessionId = await insertSession(bundle, projectId, {
        accountHash: 'hash-a',
      });
      const rpc = vi.fn(async (method: string, params: Record<string, unknown>) => {
        expect(method).toBe('code.recovery.resume');
        expect(params).toMatchObject({
          externalRef: 'thread-1',
          expectedAccountHash: 'hash-a',
          forceAccount: false,
        });
        expect(params.mcpServers).toEqual([
          expect.objectContaining({ name: 'nbot-code' }),
        ]);
        return { status: 'recovered', accountHash: 'hash-b' };
      });
      hub.callWorkerRpc = rpc;

      const statusRes = await bundle.app.inject({
        method: 'GET',
        url: `/api/v1/code/sessions/${sessionId}/recovery`,
        headers: auth,
      });
      expect(statusRes.statusCode).toBe(200);
      expect(statusRes.json().data).toMatchObject({
        sessionId,
        status: 'none',
        accountHash: 'hash-a',
      });

      const retryRes = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/sessions/${sessionId}/recovery/retry`,
        headers: auth,
      });
      expect(retryRes.statusCode).toBe(200);
      expect(retryRes.json().data).toMatchObject({
        status: 'recovered',
        accountHash: 'hash-b',
      });
      const rows = await bundle.dbContext.query<{
        recovery_status: string;
        recovery_account_hash: string | null;
        status: string;
      }>(
        `SELECT recovery_status, recovery_account_hash, status
           FROM code_sessions WHERE id = $1`,
        [sessionId]
      );
      expect(rows[0]).toMatchObject({
        recovery_status: 'recovered',
        recovery_account_hash: 'hash-b',
        status: 'idle',
      });
      const messages = await bundle.dbContext.query<{ content: string }>(
        `SELECT content FROM code_messages WHERE code_session_id = $1`,
        [sessionId]
      );
      expect(messages).toHaveLength(1);
      expect(messages[0].content).toContain('不会自动重放');

      const confirmRes = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/sessions/${sessionId}/recovery/confirm`,
        headers: auth,
      });
      expect(confirmRes.statusCode).toBe(200);
      expect(confirmRes.json().data.status).toBe('recovered');
      expect(rpc).toHaveBeenCalledTimes(1);
    } finally {
      await bundle.close();
    }
  });

  it('恢复失败写最近摘要与工具未知提示，重复重试不重复写', async () => {
    const { bundle, auth, projectId, hub } = await setupBundle();
    try {
      const sessionId = await insertSession(bundle, projectId, {
        accountHash: 'hash-a',
      });
      await bundle.dbContext.query(
        `INSERT INTO code_messages (code_session_id, sender_type, content)
         VALUES ($1, 'owner', '请修改登录页'), ($1, 'agent', '正在执行测试')`,
        [sessionId]
      );
      hub.callWorkerRpc = vi.fn(async () => ({
        status: 'failed',
        reason: '原生线程已失效',
      }));

      const retryRes = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/sessions/${sessionId}/recovery/retry`,
        headers: auth,
      });
      expect(retryRes.statusCode).toBe(200);
      expect(retryRes.json().data).toMatchObject({
        status: 'recovery_failed',
        error: '原生线程已失效',
      });
      const systemMessages = await bundle.dbContext.query<{ content: string }>(
        `SELECT content FROM code_messages
          WHERE code_session_id = $1 AND sender_type = 'system'`,
        [sessionId]
      );
      expect(systemMessages).toHaveLength(1);
      expect(systemMessages[0].content).toContain('原生线程已失效');
      expect(systemMessages[0].content).toContain('工具结果未知');
      expect(systemMessages[0].content).toContain('请修改登录页');
      expect(systemMessages[0].content).toContain('正在执行测试');

      const repeatRes = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/sessions/${sessionId}/recovery/retry`,
        headers: auth,
      });
      expect(repeatRes.statusCode).toBe(200);
      const stillOne = await bundle.dbContext.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM code_messages
          WHERE code_session_id = $1 AND sender_type = 'system'`,
        [sessionId]
      );
      expect(stillOne[0].count).toBe('1');
    } finally {
      await bundle.close();
    }
  });

  it('账号不一致先阻断；确认强制继续后才恢复', async () => {    const { bundle, auth, projectId, hub } = await setupBundle();
    try {
      const sessionId = await insertSession(bundle, projectId, {
        accountHash: 'hash-a',
      });
      const rpc = vi.fn(
        async (_method: string, params: Record<string, unknown>) => {
          if (params.forceAccount === true) {
            return { status: 'recovered', accountHash: 'hash-b' };
          }
          return { status: 'blocked', reason: 'provider 账号与上次不一致' };
        }
      );
      hub.callWorkerRpc = rpc;

      const retryRes = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/sessions/${sessionId}/recovery/retry`,
        headers: auth,
      });
      expect(retryRes.statusCode).toBe(200);
      expect(retryRes.json().data).toMatchObject({
        status: 'recovery_blocked',
        error: 'provider 账号与上次不一致',
      });
      const blocked = await bundle.dbContext.query<{
        recovery_status: string;
        status: string;
      }>(`SELECT recovery_status, status FROM code_sessions WHERE id = $1`, [
        sessionId,
      ]);
      expect(blocked[0]).toMatchObject({
        recovery_status: 'recovery_blocked',
        status: 'interrupted_offline',
      });

      const sendRes = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/sessions/${sessionId}/messages`,
        headers: auth,
        payload: { content: '继续执行', clientMsgId: 'blocked-send-1' },
      });
      expect(sendRes.statusCode).toBe(409);
      expect(sendRes.json().error?.userMessage).toContain('恢复');
      expect(rpc).toHaveBeenCalledTimes(1);

      const confirmRes = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/sessions/${sessionId}/recovery/confirm`,
        headers: auth,
      });
      expect(confirmRes.statusCode).toBe(200);
      expect(confirmRes.json().data.status).toBe('recovered');
      expect(rpc).toHaveBeenCalledTimes(2);
      expect((rpc.mock.calls[1][1] as Record<string, unknown>).forceAccount).toBe(
        true
      );
    } finally {
      await bundle.close();
    }
  });

  it('放弃恢复写最近摘要且重复点击不重复写', async () => {
    const { bundle, auth, projectId } = await setupBundle();
    try {
      const sessionId = await insertSession(bundle, projectId);
      await bundle.dbContext.query(
        `INSERT INTO code_messages (code_session_id, sender_type, content)
         VALUES ($1, 'owner', '第一句'), ($1, 'agent', '第二句')`,
        [sessionId]
      );
      const abandonRes = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/sessions/${sessionId}/recovery/abandon`,
        headers: auth,
      });
      expect(abandonRes.statusCode).toBe(200);
      expect(abandonRes.json().data.status).toBe('reset_required');
      const messages = await bundle.dbContext.query<{ content: string }>(
        `SELECT content FROM code_messages
          WHERE code_session_id = $1 AND sender_type = 'system'`,
        [sessionId]
      );
      expect(messages).toHaveLength(1);
      expect(messages[0].content).toContain('第一句');
      expect(messages[0].content).toContain('第二句');

      const repeatRes = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/sessions/${sessionId}/recovery/abandon`,
        headers: auth,
      });
      expect(repeatRes.statusCode).toBe(200);
      const stillOne = await bundle.dbContext.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM code_messages
          WHERE code_session_id = $1 AND sender_type = 'system'`,
        [sessionId]
      );
      expect(stillOne[0].count).toBe('1');
    } finally {
      await bundle.close();
    }
  });

  it('Worker 上线后批量恢复中断会话，单条失败不影响其他会话', async () => {
    const { bundle, projectId, nodeId } = await setupBundle();
    try {
      const okSession = await insertSession(bundle, projectId, {
        externalRef: 'thread-ok',
      });
      const failedSession = await insertSession(bundle, projectId, {
        externalRef: 'thread-failed',
      });
      const callWorkerRpc = vi.fn(
        async (_method: string, params: Record<string, unknown>) => {
          if (params.externalRef === 'thread-ok') {
            return { status: 'recovered', accountHash: 'hash-ok' };
          }
          return { status: 'failed', reason: '线程不存在' };
        }
      );
      const onlineHub: RecoveryWorkerHub = {
        isOnline: () => true,
        getActiveNodeId: () => nodeId,
        callWorkerRpc:
          callWorkerRpc as unknown as RecoveryWorkerHub['callWorkerRpc'],
      };
      const offlineHub: RecoveryWorkerHub = {
        isOnline: () => false,
        getActiveNodeId: () => nodeId,
        callWorkerRpc:
          callWorkerRpc as unknown as RecoveryWorkerHub['callWorkerRpc'],
      };
      const recovered = await recoverPendingSessions(
        {
          db: bundle.dbContext,
          workerHub: onlineHub,
          clientHub: { broadcastToRole: () => undefined },
        },
        10
      );
      const rows = await bundle.dbContext.query<{
        id: string;
        recovery_status: string;
        recovery_error: string | null;
      }>(
        `SELECT id, recovery_status, recovery_error FROM code_sessions
          WHERE id = ANY($1::uuid[])`,
        [[okSession, failedSession]]
      );
      expect(
        rows.find((row) => row.id === okSession)
      ).toMatchObject({ recovery_status: 'recovered', recovery_error: null });
      expect(recovered).toBe(1);
      expect(
        rows.find((row) => row.id === failedSession)?.recovery_status
      ).toBe('recovery_failed');

      const offline = await recoverPendingSessions(
        {
          db: bundle.dbContext,
          workerHub: offlineHub,
          clientHub: { broadcastToRole: () => undefined },
        },
        10
      );
      expect(offline).toBe(0);
      expect(callWorkerRpc).toHaveBeenCalledTimes(2);
    } finally {
      await bundle.close();
    }
  });

  it('双端并发放弃返回同一 reset_required 最新态且只写一条摘要', async () => {
    const { bundle, projectId } = await setupBundle();
    try {
      const sessionId = await insertSession(bundle, projectId);
      await bundle.dbContext.query(
        `INSERT INTO code_messages (code_session_id, sender_type, content)
         VALUES ($1, 'owner', '并发放弃前的上下文')`,
        [sessionId]
      );
      const workerHub: RecoveryWorkerHub = {
        isOnline: () => true,
        callWorkerRpc: async <T>(): Promise<T> => ({}) as T,
      };
      const deps = {
        db: bundle.dbContext,
        workerHub,
        clientHub: { broadcastToRole: () => undefined },
      };
      const [first, second] = await Promise.all([
        abandonRecovery(deps, sessionId),
        abandonRecovery(deps, sessionId),
      ]);
      expect(first.status).toBe('reset_required');
      expect(second.status).toBe('reset_required');
      expect(first.handoffSummary).toContain('并发放弃前的上下文');
      expect(second.handoffSummary).toContain('并发放弃前的上下文');
      const messages = await bundle.dbContext.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM code_messages
          WHERE code_session_id = $1 AND sender_type = 'system'
            AND content LIKE '已放弃恢复上次原生会话。最近上下文摘要：%'`,
        [sessionId]
      );
      expect(messages[0].count).toBe('1');
      const repeat = await abandonRecovery(deps, sessionId);
      expect(repeat.status).toBe('reset_required');
      expect(repeat.handoffSummary).toContain('并发放弃前的上下文');
    } finally {
      await bundle.close();
    }
  });
});
