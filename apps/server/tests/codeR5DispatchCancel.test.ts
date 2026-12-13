/**
 * R5/E-B09：buildCodeRunTurnPayload 窗口内取消，绝不下发任务或留下 running 子会话。
 */
import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';

const gate = {
  started: false,
  release: null as (() => void) | null,
};

vi.mock('../src/services/codeTurnContext.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../src/services/codeTurnContext.js')>();
  return {
    ...actual,
    buildCodeRunTurnPayload: vi.fn(async (...args: Parameters<typeof actual.buildCodeRunTurnPayload>) => {
      gate.started = true;
      await new Promise<void>((resolve) => {
        gate.release = resolve;
      });
      return actual.buildCodeRunTurnPayload(...args);
    }),
  };
});

describe('R5/E-B09 构造载荷窗口取消', () => {
  it('取消发生后不置 running、不发送任务', async () => {
    const bundle = await createApp({
      databaseUrl: 'pglite://memory',
      logger: false,
      masterKey: 'nbot-r5-cancel-master-key-32bytes!',
      jwtSecret: 'nbot-r5-cancel-jwt-secret-32bytes!',
      workerToken: 'nbot-r5-cancel-worker-token-2026!',
    });
    try {
      const nodeId = randomUUID();
      const projectId = randomUUID();
      const parentId = randomUUID();
      await bundle.dbContext.query(
        `INSERT INTO worker_nodes (id, node_key, hostname, platform, online)
         VALUES ($1, 'primary-pc', 'test-pc', 'win32', TRUE)`,
        [nodeId]
      );
      await bundle.dbContext.query(
        `INSERT INTO authorized_projects (id, worker_node_id, name, abs_path)
         VALUES ($1, $2, 'demo', $3)`,
        [projectId, nodeId, `D:/r5-cancel/${projectId}`]
      );
      await bundle.dbContext.query(
        `INSERT INTO code_sessions
           (id, project_id, agent_id, title, status, permission_mode, runtime_kind)
         VALUES ($1, $2, 'codex', '父', 'running', 'approval', 'acp')`,
        [parentId, projectId]
      );
      const sent: Array<Record<string, unknown>> = [];
      const hub = bundle.workerHub as unknown as {
        nodeId: string;
        online: boolean;
        socket: {
          readyState: number;
          close: () => void;
          send: (raw: string) => void;
        };
      };
      hub.nodeId = nodeId;
      hub.online = true;
      hub.socket = {
        readyState: 1,
        close: () => undefined,
        send: (raw: string) => {
          const parsed = JSON.parse(raw) as {
            type?: string;
            payload?: Record<string, unknown>;
          };
          if (parsed.type === 'code.run_turn') {
            sent.push(parsed.payload ?? {});
          }
        },
      };

      const child = await bundle.subagentOrchestrator.createDelegatedTask({
        parentSessionId: parentId,
        prompt: '慢构造任务',
        permissionMode: 'readonly',
        idempotencyKey: 'r5-cancel-child',
      });
      await bundle.dbContext.query(
        `UPDATE code_sessions SET status = 'waiting_subagent' WHERE id = $1`,
        [parentId]
      );
      const dispatch = bundle.subagentOrchestrator.dispatchReadyChildren(
        parentId
      );
      const deadline = Date.now() + 5000;
      while (!gate.started && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(gate.started).toBe(true);
      await bundle.subagentOrchestrator.cancelChildSession(
        child.childSessionId
      );
      gate.release?.();
      await dispatch;
      expect(
        sent.some((payload) => payload.sessionId === child.childSessionId)
      ).toBe(false);
      const rows = await bundle.dbContext.query<{ status: string }>(
        `SELECT status FROM code_sessions WHERE id = $1`,
        [child.childSessionId]
      );
      expect(rows[0].status).toBe('idle');
      const runs = await bundle.dbContext.query<{ status: string }>(
        `SELECT status FROM code_subagent_runs WHERE child_session_id = $1`,
        [child.childSessionId]
      );
      expect(runs[0].status).toBe('canceled');
    } finally {
      await bundle.close();
    }
  });
});
