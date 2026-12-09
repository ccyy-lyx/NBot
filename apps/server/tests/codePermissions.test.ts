import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';

const testMasterKey = 'nbot-s2-test-master-key-32bytes!';
const testJwtSecret = 'nbot-s2-test-jwt-secret-32bytes!';
const testWorkerToken = 'nbot-s2-worker-secret-token-2026!';

describe('M9 S2：会话权限设置、按工作区规则列表与撤销审计', () => {
  it('PATCH 权限/模型/思考强度写入会话与审计；规则按项目列出、撤销后默认隐藏且保留历史', async () => {
    const bundle = await createApp({
      databaseUrl: 'pglite://memory',
      logger: false,
      masterKey: testMasterKey,
      jwtSecret: testJwtSecret,
      workerToken: testWorkerToken,
    });

    try {
      const ownerRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/auth/setup-owner',
        payload: {
          username: 'owner_s2',
          displayName: '主人',
          password: 'Password#2026',
        },
      });
      expect([200, 201]).toContain(ownerRes.statusCode);
      const ownerToken: string = ownerRes.json().data.accessToken;
      const ownerRows = await bundle.dbContext.query<{ id: string }>(
        `SELECT id FROM users WHERE username = 'owner_s2'`
      );
      const ownerId = ownerRows[0].id;

      const nodeRows = await bundle.dbContext.query<{ id: string }>(
        `INSERT INTO worker_nodes (node_key, hostname, platform, online, agents_status)
         VALUES ('s2-node', 's2-host', 'win32', FALSE, '{}'::jsonb)
         RETURNING id`
      );
      const nodeId = nodeRows[0].id;
      const projectRows = await bundle.dbContext.query<{ id: string }>(
        `INSERT INTO authorized_projects (worker_node_id, name, abs_path)
         VALUES ($1, 's2-demo', 'D:/s2-demo')
         RETURNING id`,
        [nodeId]
      );
      const projectId = projectRows[0].id;
      const sessionRows = await bundle.dbContext.query<{ id: string }>(
        `INSERT INTO code_sessions (project_id, agent_id, title, permission_mode, status)
         VALUES ($1, 'codex', 'S2 settings', 'approval', 'idle')
         RETURNING id`,
        [projectId]
      );
      const sessionId = sessionRows[0].id;

      const patchRes = await bundle.app.inject({
        method: 'PATCH',
        url: `/api/v1/code/sessions/${sessionId}/settings`,
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: {
          permissionMode: 'full',
          modelId: 'gpt-5.3-codex',
          reasoningEffort: 'High',
        },
      });
      expect(patchRes.statusCode).toBe(200);
      expect(patchRes.json().data.permissionMode).toBe('full');
      expect(patchRes.json().data.modelId).toBe('gpt-5.3-codex');
      expect(patchRes.json().data.reasoningEffort).toBe('High');

      const sessionAfter = await bundle.dbContext.query<{
        permission_mode: string;
        model_id: string | null;
        reasoning_effort: string | null;
      }>(
        `SELECT permission_mode, model_id, reasoning_effort
         FROM code_sessions WHERE id = $1`,
        [sessionId]
      );
      expect(sessionAfter[0]).toEqual({
        permission_mode: 'full',
        model_id: 'gpt-5.3-codex',
        reasoning_effort: 'High',
      });

      const auditRows = await bundle.dbContext.query<{
        event_type: string;
      }>(
        `SELECT event_type FROM code_permission_audit WHERE code_session_id = $1`,
        [sessionId]
      );
      expect(auditRows.map((r) => r.event_type)).toContain('permission_changed');

      const ruleRows = await bundle.dbContext.query<{ id: string }>(
        `INSERT INTO code_permission_rules
           (worker_node_id, project_id, action_type, match_key, target_path, created_by)
         VALUES ($1, $2, 'file_write', 's2-match-key', 'D:/shared/release.md', $3)
         RETURNING id`,
        [nodeId, projectId, ownerId]
      );
      const ruleId = ruleRows[0].id;

      const listRes = await bundle.app.inject({
        method: 'GET',
        url: `/api/v1/code/permission-rules?projectId=${projectId}`,
        headers: { authorization: `Bearer ${ownerToken}` },
      });
      expect(listRes.statusCode).toBe(200);
      expect(listRes.json().data.items).toHaveLength(1);
      expect(listRes.json().data.items[0].id).toBe(ruleId);
      expect(listRes.json().data.items[0].revokedAt).toBeNull();

      const revokeRes = await bundle.app.inject({
        method: 'DELETE',
        url: `/api/v1/code/permission-rules/${ruleId}`,
        headers: { authorization: `Bearer ${ownerToken}` },
      });
      expect(revokeRes.statusCode).toBe(200);
      expect(revokeRes.json().data.revokedId).toBe(ruleId);

      const activeRes = await bundle.app.inject({
        method: 'GET',
        url: `/api/v1/code/permission-rules?projectId=${projectId}`,
        headers: { authorization: `Bearer ${ownerToken}` },
      });
      expect(activeRes.json().data.items).toHaveLength(0);

      const allRes = await bundle.app.inject({
        method: 'GET',
        url: `/api/v1/code/permission-rules?projectId=${projectId}&includeRevoked=true`,
        headers: { authorization: `Bearer ${ownerToken}` },
      });
      expect(allRes.json().data.items).toHaveLength(1);
      expect(allRes.json().data.items[0].revokedAt).not.toBeNull();

      const ruleAudit = await bundle.dbContext.query<{ event_type: string }>(
        `SELECT event_type FROM code_permission_audit WHERE rule_id = $1`,
        [ruleId]
      );
      expect(ruleAudit.map((r) => r.event_type)).toContain('rule_revoked');
    } finally {
      await bundle.close();
    }
  });
});
