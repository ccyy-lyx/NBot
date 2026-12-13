import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';

describe('B2-1 S1 子智能体数据模型', () => {
  it('迁移新增父子字段与子任务表；主列表默认隐藏子会话', async () => {
    const bundle = await createApp({
      databaseUrl: 'pglite://memory',
      logger: false,
      masterKey: 'nbot-b21-schema-master-key-32!',
      jwtSecret: 'nbot-b21-schema-jwt-secret-32!',
      workerToken: 'nbot-b21-schema-worker-token!',
    });
    try {
      const ownerRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/auth/setup-owner',
        payload: {
          username: 'owner_b21',
          displayName: '主人',
          password: 'Password#2026',
        },
      });
      const auth = {
        authorization: `Bearer ${ownerRes.json().data.accessToken as string}`,
      };

      const nodeId = randomUUID();
      const projectId = randomUUID();
      const parentId = randomUUID();
      const childId = randomUUID();
      const runId = randomUUID();
      await bundle.dbContext.query(
        `INSERT INTO worker_nodes (id, node_key, hostname, platform, online)
         VALUES ($1, 'primary-pc', 'test-pc', 'win32', TRUE)`,
        [nodeId]
      );
      await bundle.dbContext.query(
        `INSERT INTO authorized_projects (id, worker_node_id, name, abs_path)
         VALUES ($1, $2, 'demo', $3)`,
        [projectId, nodeId, `D:/nbot-b21/${projectId}`]
      );
      await bundle.dbContext.query(
        `INSERT INTO code_sessions
           (id, project_id, agent_id, title, status, permission_mode)
         VALUES ($1, $2, 'codex', '父会话', 'waiting_subagent', 'approval')`,
        [parentId, projectId]
      );
      await bundle.dbContext.query(
        `INSERT INTO code_sessions
           (id, project_id, agent_id, title, status, permission_mode,
            parent_session_id, root_session_id, relationship_to_parent, depth)
         VALUES ($1, $2, 'codex', '子会话', 'idle', 'readonly', $3, $4, 'subagent', 1)`,
        [childId, projectId, parentId, parentId]
      );
      await bundle.dbContext.query(
        `INSERT INTO code_subagent_runs
           (id, parent_session_id, child_session_id, title, prompt, idempotency_key, status)
         VALUES ($1, $2, $3, '分析差异', '只读分析', 'b21-schema-1', 'running')`,
        [runId, parentId, childId]
      );

      const listRes = await bundle.app.inject({
        method: 'GET',
        url: `/api/v1/code/sessions?projectId=${projectId}`,
        headers: auth,
      });
      expect(listRes.statusCode).toBe(200);
      const items = listRes.json().data.items as Array<Record<string, unknown>>;
      expect(items.map((item) => item.id)).toEqual([parentId]);
      expect(items[0]).toMatchObject({
        id: parentId,
        status: 'waiting_subagent',
        rootSessionId: parentId,
        parentSessionId: null,
        subagentCount: 1,
        awaitingSubagentCount: 1,
      });

      const allRes = await bundle.app.inject({
        method: 'GET',
        url: `/api/v1/code/sessions?projectId=${projectId}&includeSubagents=1`,
        headers: auth,
      });
      const allItems = allRes.json().data.items as Array<Record<string, unknown>>;
      expect(allItems).toHaveLength(2);
      expect(allItems.find((item) => item.id === childId)).toMatchObject({
        parentSessionId: parentId,
        rootSessionId: parentId,
        relationshipToParent: 'subagent',
        depth: 1,
      });

      const projectsRes = await bundle.app.inject({
        method: 'GET',
        url: '/api/v1/code/status',
        headers: auth,
      });
      const projects = projectsRes.json().data.projects as Array<
        Record<string, unknown>
      >;
      expect(projects.find((item) => item.id === projectId)).toMatchObject({
        activeSessionCount: 1,
      });

      const runRows = await bundle.dbContext.query<{
        status: string;
        role: string;
        verdict: string | null;
        review_of_session_id: string | null;
      }>(
        `SELECT status, role, verdict, review_of_session_id
           FROM code_subagent_runs WHERE id = $1`,
        [runId]
      );
      expect(runRows[0]).toMatchObject({
        status: 'running',
        role: 'worker',
        verdict: null,
        review_of_session_id: null,
      });
    } finally {
      await bundle.close();
    }
  });
});
