import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { createDbContext } from '../src/db/index.js';
import type { AuthGuards } from '../src/plugins/auth.js';
import { registerCodeRoutes } from '../src/routes/code.js';
import type { WorkerHub } from '../src/ws/workerHub.js';

describe('M9 S4a：Agent 中途切换、摘要交接、运行中/待审批拦截', () => {
  it('切换成功写 handoff 摘要与系统消息；running/pending/same agent 正确拦截', async () => {
    const db = await createDbContext({ databaseUrl: 'pglite://memory' });
    await db.runMigrations();
    const app = Fastify({ logger: false });
    const ownerId = '11111111-1111-4111-8111-111111111111';
    let nodeId = '';
    const guards = {
      requireAuth: async () => undefined,
      requireOwner: async (request: { authUser?: unknown }) => {
        request.authUser = {
          id: ownerId,
          username: 'owner',
          displayName: '主人',
          role: 'owner',
          status: 'active',
          avatarColor: 'slate',
          tokenVersion: 1,
        };
      },
    } as unknown as AuthGuards;
    const sent: Array<{ type: string; payload: unknown }> = [];
    const workerHub = {
      isOnline: () => true,
      getActiveNodeId: () => nodeId,
      sendToWorker: (type: string, payload: unknown) => {
        sent.push({ type, payload });
      },
    } as unknown as WorkerHub;

    try {
      const nodeRows = await db.query<{ id: string }>(
        `INSERT INTO worker_nodes (node_key, hostname, platform, online, agents_status)
         VALUES ('switch-node', 'switch-host', 'win32', TRUE, $1::jsonb)
         RETURNING id`,
        [
          JSON.stringify({
            codex: { id: 'codex', name: 'Codex', ready: true, transport: 'acp' },
            claude: {
              id: 'claude',
              name: 'Claude Code',
              ready: true,
              transport: 'acp',
            },
          }),
        ]
      );
      nodeId = nodeRows[0].id;
      const projectRows = await db.query<{ id: string }>(
        `INSERT INTO authorized_projects (worker_node_id, name, abs_path)
         VALUES ($1, 'switch-demo', 'D:/switch-demo') RETURNING id`,
        [nodeId]
      );
      const projectId = projectRows[0].id;
      const sessionRows = await db.query<{ id: string }>(
        `INSERT INTO code_sessions (project_id, agent_id, title, permission_mode, status, runtime_kind)
         VALUES ($1, 'codex', '登录修复', 'full', 'idle', 'codex-app-server') RETURNING id`,
        [projectId]
      );
      const sessionId = sessionRows[0].id;
      await db.query(
        `INSERT INTO code_messages (code_session_id, sender_type, content)
         VALUES ($1, 'owner', '修复登录接口 token 过期 500'), ($1, 'agent', '已定位到 session.ts')`,
        [sessionId]
      );
      await db.query(
        `INSERT INTO code_approvals
           (code_session_id, worker_req_id, action_type, target_path, status, decided_at)
         VALUES ($1, 'req-s4a', 'file_write', 'src/auth/session.ts', 'approved', NOW())`,
        [sessionId]
      );

      app.setErrorHandler((err, _request, reply) => {
        const e = err as Error & {
          statusCode?: number;
          code?: string;
          userMessage?: string;
        };
        reply.status(e.statusCode ?? 500).send({
          ok: false,
          error: {
            code: e.code ?? 'INTERNAL_ERROR',
            message: e.message,
            userMessage: e.userMessage,
          },
        });
      });
      registerCodeRoutes(app, db, guards, workerHub, {});
      await app.ready();

      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/code/sessions/${sessionId}/switch-agent`,
        payload: { agentId: 'claude' },
      });
      expect(res.statusCode).toBe(200);
      const data = res.json().data;
      expect(data.session.agentId).toBe('claude');
      expect(data.session.runtimeKind).toBe('acp');
      expect(data.session.status).toBe('idle');
      expect(data.systemMessage.content).toContain('已切换 Agent');
      expect(data.handoffId).toBeTruthy();
      expect(sent.some((s) => s.type === 'code.session_settings')).toBe(true);

      const handoff = await db.query<{ summary_text: string }>(
        `SELECT summary_text FROM code_session_handoffs WHERE code_session_id = $1`,
        [sessionId]
      );
      expect(handoff[0].summary_text).toContain('修复登录接口 token 过期 500');
      expect(handoff[0].summary_text).toContain('src/auth/session.ts');
      const audit = await db.query<{ event_type: string }>(
        `SELECT event_type FROM code_permission_audit WHERE code_session_id = $1`,
        [sessionId]
      );
      expect(audit.map((a) => a.event_type)).toContain('agent_switched');

      await db.query(
        `INSERT INTO code_approvals
           (code_session_id, worker_req_id, action_type, target_path, status)
         VALUES ($1, 'req-pending-s4a', 'file_write', 'README.md', 'pending')`,
        [sessionId]
      );
      const pendingRes = await app.inject({
        method: 'POST',
        url: `/api/v1/code/sessions/${sessionId}/switch-agent`,
        payload: { agentId: 'codex' },
      });
      expect(pendingRes.statusCode).toBe(409);
      expect(pendingRes.json().error.code).toBe('PENDING_APPROVAL');

      await db.query(
        `DELETE FROM code_approvals WHERE worker_req_id = 'req-pending-s4a'`
      );
      await db.query(
        `UPDATE code_sessions SET status = 'running' WHERE id = $1`,
        [sessionId]
      );
      const busyRes = await app.inject({
        method: 'POST',
        url: `/api/v1/code/sessions/${sessionId}/switch-agent`,
        payload: { agentId: 'codex' },
      });
      expect(busyRes.statusCode).toBe(409);
      expect(busyRes.json().error.code).toBe('SESSION_BUSY');

      await db.query(
        `UPDATE code_sessions SET status = 'idle' WHERE id = $1`,
        [sessionId]
      );
      const sameRes = await app.inject({
        method: 'POST',
        url: `/api/v1/code/sessions/${sessionId}/switch-agent`,
        payload: { agentId: 'claude' },
      });
      expect(sameRes.statusCode).toBe(400);
    } finally {
      await app.close();
      await db.close();
    }
  });
});
