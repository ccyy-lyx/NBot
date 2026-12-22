import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';

/**
 * S4：停止会话 / 主力电脑断线时，审批卡与提问卡必须同时失效，
 * 后续再点回答返回 409，不允许「点一下才失效」。
 */
describe('S4 审批/提问卡生命周期收口', () => {
  it('中止会话与主力电脑断线同时关闭 pending 提问并拒绝后续回答', async () => {
    const bundle = await createApp({
      databaseUrl: 'pglite://memory',
      logger: false,
      masterKey: 'nbot-s4-test-master-key-32bytes!!',
      jwtSecret: 'nbot-s4-test-jwt-secret-32bytes!!',
      workerToken: 'nbot-s4-worker-token-2026!',
    });

    try {
      const ownerRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/auth/setup-owner',
        payload: {
          username: 'owner_s4',
          displayName: '主人',
          password: 'Password#2026',
        },
      });
      const ownerToken: string = ownerRes.json().data.accessToken;

      const node = await bundle.dbContext.query<{ id: string }>(
        `INSERT INTO worker_nodes (node_key, hostname, platform, online)
         VALUES ('s4-node', 's4-host', 'win32', true)
         RETURNING id`
      );
      const project = await bundle.dbContext.query<{ id: string }>(
        `INSERT INTO authorized_projects (worker_node_id, name, abs_path)
         VALUES ($1, 's4-repo', 'D:/repos/s4-repo')
         RETURNING id`,
        [node[0].id]
      );

      const seedQuestion = async (reqId: string) => {
        const session = await bundle.dbContext.query<{ id: string }>(
          `INSERT INTO code_sessions (project_id, agent_id, title, status)
           VALUES ($1, 'codex', 'S4 生命周期测试', 'running')
           RETURNING id`,
          [project[0].id]
        );
        const question = await bundle.dbContext.query<{ id: string }>(
          `INSERT INTO code_questions (code_session_id, req_id, title, questions_json)
           VALUES ($1, $2, '要继续吗？', '[]'::jsonb)
           RETURNING id`,
          [session[0].id, reqId]
        );
        return { sessionId: session[0].id, questionId: question[0].id };
      };

      // 1) 用户停止会话：提问必须与审批同步失效
      const aborted = await seedQuestion('req-abort');
      const abortRes = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/sessions/${aborted.sessionId}/abort`,
        headers: { authorization: `Bearer ${ownerToken}` },
      });
      expect(abortRes.statusCode).toBe(200);

      const abortedQuestion = await bundle.dbContext.query<{
        status: string;
        closed_reason: string | null;
      }>(
        `SELECT status, closed_reason FROM code_questions WHERE id = $1`,
        [aborted.questionId]
      );
      expect(abortedQuestion[0].status).toBe('closed');
      expect(abortedQuestion[0].closed_reason).toContain('中止');

      // 2) 主力电脑断线：Hub 事务关闭所属会话的 pending 提问。
      const offline = await seedQuestion('req-offline');
      const hub = bundle.workerHub as unknown as {
        nodeId: string; handleWorkerOffline(reason: string): Promise<void>;
      };
      hub.nodeId = node[0].id;
      await hub.handleWorkerOffline('socket_closed');

      const offlineQuestion = await bundle.dbContext.query<{
        status: string;
        closed_reason: string | null;
      }>(
        `SELECT status, closed_reason FROM code_questions WHERE id = $1`,
        [offline.questionId]
      );
      expect(offlineQuestion[0].status).toBe('closed');
      expect(offlineQuestion[0].closed_reason).toContain('离线');

      // 3) 已失效提问再回答必须 409，且不向 Worker 发起 RPC
      const answerRes = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/questions/${offline.questionId}/answer`,
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { answers: [{ questionId: 'q1', text: '好' }] },
      });
      expect(answerRes.statusCode).toBe(409);
    } finally {
      await bundle.close();
    }
  }, 30000);
});
