import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { CodeSessionCreateReqSchema } from '@nbot/shared';
import { createApp } from '../src/app.js';
import { loadCodeTurnSession } from '../src/services/codeTurnContext.js';

describe('B2-3 S1 worktree 数据模型与 cwd', () => {
  it('会话 DTO 返回 worktree 摘要，执行 cwd 优先 worktree 路径', async () => {
    const bundle = await createApp({
      databaseUrl: 'pglite://memory',
      logger: false,
      masterKey: 'nbot-b23-schema-master-key-32!',
      jwtSecret: 'nbot-b23-schema-jwt-secret-32!',
      workerToken: 'nbot-b23-schema-worker-token!',
    });
    try {
      const ownerRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/auth/setup-owner',
        payload: {
          username: 'owner_b23',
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
      const worktreePath = `D:/nbot-home/worktrees/${sessionId}`;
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
      await bundle.dbContext.query(
        `INSERT INTO code_sessions
           (id, project_id, agent_id, title, status, permission_mode,
            worktree_path, worktree_branch, worktree_base_ref,
            worktree_base_branch, worktree_status)
         VALUES ($1, $2, 'codex', '隔离会话', 'idle', 'approval',
                 $3, 'nbot/abcdef12', 'abc123', 'main', 'ready')`,
        [sessionId, projectId, worktreePath]
      );

      const listRes = await bundle.app.inject({
        method: 'GET',
        url: `/api/v1/code/sessions?projectId=${projectId}`,
        headers: auth,
      });
      expect(listRes.statusCode).toBe(200);
      const item = (
        listRes.json().data.items as Array<Record<string, unknown>>
      )[0];
      expect(item).toMatchObject({
        id: sessionId,
        worktreeStatus: 'ready',
        worktreePath,
        worktreeBranch: 'nbot/abcdef12',
        worktreeBaseBranch: 'main',
      });

      const session = await loadCodeTurnSession(bundle.dbContext, sessionId);
      expect(session?.project_abs_path).toBe(worktreePath);
    } finally {
      await bundle.close();
    }
  });

  it('新建会话请求接受 worktree 布尔值', () => {
    const parsed = CodeSessionCreateReqSchema.parse({
      projectId: '11111111-1111-4111-8111-111111111111',
      agentId: 'codex',
      worktree: true,
    });
    expect(parsed.worktree).toBe(true);
  });

  it('worktree 状态查询与安全清理路由', async () => {
    const bundle = await createApp({
      databaseUrl: 'pglite://memory',
      logger: false,
      masterKey: 'nbot-b23-route-master-key-32!',
      jwtSecret: 'nbot-b23-route-jwt-secret-32!',
      workerToken: 'nbot-b23-route-worker-token!',
    });
    try {
      const ownerRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/auth/setup-owner',
        payload: {
          username: 'owner_b23_route',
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
        [projectId, nodeId, `D:/repos/${projectId}`]
      );
      await bundle.dbContext.query(
        `INSERT INTO code_sessions
           (id, project_id, agent_id, title, status, permission_mode,
            worktree_path, worktree_branch, worktree_base_ref,
            worktree_base_branch, worktree_status)
         VALUES ($1, $2, 'codex', '隔离会话', 'idle', 'approval',
                 $3, 'nbot/abcdef12', 'abc123', 'main', 'ready')`,
        [sessionId, projectId, `D:/nbot-home/worktrees/${sessionId}`]
      );
      const hub = bundle.workerHub as unknown as {
        online: boolean;
        socket: { readyState: number } | null;
        callWorkerRpc: (
          method: string,
          params: Record<string, unknown>
        ) => Promise<unknown>;
      };
      hub.online = true;
      hub.socket = {
        readyState: 1,
        close: () => undefined,
        send: () => undefined,
      } as unknown as { readyState: number };
      hub.callWorkerRpc = async (method) => {
        if (method === 'worktree.status') {
          return {
            status: 'dirty',
            dirtyFiles: ['src/app.ts'],
            unpushedCommits: 1,
            merged: false,
          };
        }
        if (method === 'worktree.merge') {
          return {
            ok: true,
            merged: true,
            conflict: false,
            conflictFiles: [],
            mergeCommit: 'abc123',
          };
        }
        return { removed: true, kept: false, reasons: [] };
      };

      const statusRes = await bundle.app.inject({
        method: 'GET',
        url: `/api/v1/code/sessions/${sessionId}/worktree`,
        headers: auth,
      });
      expect(statusRes.statusCode).toBe(200);
      expect(statusRes.json().data).toMatchObject({
        status: 'dirty',
        dirtyFiles: ['src/app.ts'],
        branch: 'nbot/abcdef12',
      });

      const cleanupRes = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/sessions/${sessionId}/worktree/cleanup`,
        headers: auth,
        payload: { confirmed: true },
      });
      expect(cleanupRes.statusCode).toBe(200);
      expect(cleanupRes.json().data).toMatchObject({
        removed: true,
        kept: false,
      });
      const rows = await bundle.dbContext.query<{ worktree_status: string }>(
        `SELECT worktree_status FROM code_sessions WHERE id = $1`,
        [sessionId]
      );
      expect(rows[0].worktree_status).toBe('removed');

      const noConfirm = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/sessions/${sessionId}/worktree/merge`,
        headers: auth,
        payload: { confirm: false },
      });
      expect(noConfirm.statusCode).toBe(400);

      // R6/S-B16：已清理的隔离目录再次合并必须拒绝，绝不复活旧路径。
      const mergeRes = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/sessions/${sessionId}/worktree/merge`,
        headers: auth,
        payload: { confirm: true },
      });
      expect(mergeRes.statusCode).toBe(409);
      expect(mergeRes.json().error?.userMessage).toContain('有效隔离目录');
      const afterMerge = await bundle.dbContext.query<{
        worktree_status: string;
      }>(
        `SELECT worktree_status FROM code_sessions WHERE id = $1`,
        [sessionId]
      );
      expect(afterMerge[0].worktree_status).toBe('removed');
    } finally {
      await bundle.close();
    }
  });
});
