import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';

describe('S5 Code 会话归档、恢复与永久删除', () => {
  it('归档后移出主列表、可恢复；未归档不能删除；运行中拒绝；审计保留', async () => {
    const bundle = await createApp({
      databaseUrl: 'pglite://memory',
      logger: false,
      masterKey: 'nbot-s5-test-master-key-32bytes!!',
      jwtSecret: 'nbot-s5-test-jwt-secret-32bytes!!',
      workerToken: 'nbot-s5-test-worker-token-2026!',
    });
    try {
      const owner = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/auth/setup-owner',
        payload: {
          username: 'owner_s5',
          displayName: '主人',
          password: 'Password#2026',
        },
      });
      const auth = {
        authorization: `Bearer ${owner.json().data.accessToken as string}`,
      };
      const project = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/code/projects',
        headers: auth,
        payload: { name: 'lifecycle-demo', absPath: 'D:/lifecycle-demo' },
      });
      const projectId = project.json().data.id as string;
      const inserted = await bundle.dbContext.query<{ id: string }>(
        `INSERT INTO code_sessions (project_id, agent_id, title, status, permission_mode)
         VALUES ($1, 'codex', '归档测试会话', 'idle', 'full')
         RETURNING id`,
        [projectId]
      );
      const sessionId = inserted[0].id;

      const list = async (archived = false) => {
        const res = await bundle.app.inject({
          method: 'GET',
          url: `/api/v1/code/sessions${archived ? '?archived=1' : ''}`,
          headers: auth,
        });
        expect(res.statusCode).toBe(200);
        return res.json().data.items as Array<{ id: string; archivedAt?: string | null }>;
      };

      expect((await list()).some((item) => item.id === sessionId)).toBe(true);

      const archived = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/sessions/${sessionId}/archive`,
        headers: auth,
      });
      expect(archived.statusCode).toBe(200);
      expect(archived.json().data.archivedAt).toBeTruthy();
      expect((await list()).some((item) => item.id === sessionId)).toBe(false);
      expect((await list(true)).some((item) => item.id === sessionId)).toBe(true);

      // 未归档不能永久删除
      const restored = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/sessions/${sessionId}/unarchive`,
        headers: auth,
      });
      expect(restored.statusCode).toBe(200);
      expect(restored.json().data.archivedAt).toBeNull();
      const deleteUnarchived = await bundle.app.inject({
        method: 'DELETE',
        url: `/api/v1/code/sessions/${sessionId}`,
        headers: auth,
      });
      expect(deleteUnarchived.statusCode).toBe(409);

      // 运行中拒绝归档
      await bundle.dbContext.query(
        `UPDATE code_sessions SET status = 'running' WHERE id = $1`,
        [sessionId]
      );
      const archiveRunning = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/sessions/${sessionId}/archive`,
        headers: auth,
      });
      expect(archiveRunning.statusCode).toBe(409);
      expect(archiveRunning.json().error.userMessage).toContain('先停止');

      // 停止后归档并永久删除，审计保留
      await bundle.dbContext.query(
        `UPDATE code_sessions SET status = 'idle' WHERE id = $1`,
        [sessionId]
      );
      await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/sessions/${sessionId}/archive`,
        headers: auth,
      });
      await bundle.dbContext.query(
        `INSERT INTO code_messages (code_session_id, sender_type, content)
         VALUES ($1, 'owner', '级联测试')`,
        [sessionId]
      );
      await bundle.dbContext.query(
        `INSERT INTO code_session_events (code_session_id, seq, event_id, kind, payload)
         VALUES ($1, 1, 'cascade-event-1', 'text', '{}'::jsonb)`,
        [sessionId]
      );
      await bundle.dbContext.query(
        `INSERT INTO code_questions (code_session_id, req_id, title, questions_json)
         VALUES ($1, 'cascade-q-1', '级联提问', '[]'::jsonb)`,
        [sessionId]
      );
      await bundle.dbContext.query(
        `INSERT INTO code_approvals (code_session_id, worker_req_id, action_type)
         VALUES ($1, 'cascade-approval-1', 'file_write')`,
        [sessionId]
      );
      const deleted = await bundle.app.inject({
        method: 'DELETE',
        url: `/api/v1/code/sessions/${sessionId}`,
        headers: auth,
      });
      expect(deleted.statusCode).toBe(200);
      expect(deleted.json().data.deletedId).toBe(sessionId);
      expect((await list(true)).some((item) => item.id === sessionId)).toBe(false);

      for (const table of [
        'code_messages',
        'code_session_events',
        'code_questions',
        'code_approvals',
      ]) {
        const rows = await bundle.dbContext.query<{ cnt: string | number }>(
          `SELECT COUNT(*) AS cnt FROM ${table} WHERE code_session_id = $1`,
          [sessionId]
        );
        expect(Number(rows[0]?.cnt ?? 0)).toBe(0);
      }

      const audit = await bundle.dbContext.query<{ event_type: string }>(
        `SELECT event_type FROM code_permission_audit
         WHERE code_session_id = $1 ORDER BY created_at ASC`,
        [sessionId]
      );
      expect(audit.map((row) => row.event_type)).toEqual([
        'code_session.archive',
        'code_session.unarchive',
        'code_session.archive',
        'code_session.delete',
      ]);
    } finally {
      await bundle.close();
    }
  }, 20000);
});
