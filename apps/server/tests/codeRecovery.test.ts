import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';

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
    online: boolean;
    socket: { readyState: number } | null;
    callWorkerRpc: ReturnType<typeof vi.fn>;
  };
  hub.online = true;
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
  input: { status?: string; accountHash?: string | null } = {}
) {
  const sessionId = randomUUID();
  await bundle.dbContext.query(
    `INSERT INTO code_sessions
       (id, project_id, agent_id, title, status, permission_mode,
        external_session_ref, recovery_status, recovery_account_hash)
     VALUES ($1, $2, 'codex', '可恢复会话', $3, 'approval',
             'thread-1', 'none', $4)`,
    [sessionId, projectId, input.status ?? 'interrupted_offline', input.accountHash ?? null]
  );
  return sessionId;
}

describe('B2-4 S2 原生会话恢复状态与确认', () => {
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

  it('账号不一致先阻断；确认强制继续后才恢复', async () => {
    const { bundle, auth, projectId, hub } = await setupBundle();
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
});
