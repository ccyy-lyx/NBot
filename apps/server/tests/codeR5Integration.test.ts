/**
 * R5 真实拼接：子任务追问 → 队列派发 → Worker 回执/终态 → 父汇总；agy 三种终态收口。
 */
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';

interface HubInternals {
  nodeId: string | null;
  online: boolean;
  socket: {
    readyState: number;
    close: () => void;
    send: (raw: string) => void;
  } | null;
  handleQueueAck(payload: Record<string, unknown>): Promise<void>;
  handleCodeStream(payload: Record<string, unknown>): Promise<void>;
}

async function setup() {
  const bundle = await createApp({
    databaseUrl: 'pglite://memory',
    logger: false,
    masterKey: 'nbot-r5-integration-master-key-32!',
    jwtSecret: 'nbot-r5-integration-jwt-secret-32!',
    workerToken: 'nbot-r5-integration-worker-token!',
  });
  const ownerRes = await bundle.app.inject({
    method: 'POST',
    url: '/api/v1/auth/setup-owner',
    payload: {
      username: `owner_r5_${Math.random().toString(36).slice(2, 8)}`,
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
  await bundle.dbContext.query(
    `INSERT INTO worker_nodes (id, node_key, hostname, platform, online)
     VALUES ($1, 'primary-pc', 'test-pc', 'win32', TRUE)`,
    [nodeId]
  );
  await bundle.dbContext.query(
    `INSERT INTO authorized_projects (id, worker_node_id, name, abs_path)
     VALUES ($1, $2, 'demo', $3)`,
    [projectId, nodeId, `D:/r5/${projectId}`]
  );
  await bundle.dbContext.query(
    `INSERT INTO code_sessions
       (id, project_id, agent_id, title, status, permission_mode, runtime_kind)
     VALUES ($1, $2, 'codex', '父会话', 'running', 'approval', 'acp')`,
    [parentId, projectId]
  );
  const sent: Array<{ type: string; payload: Record<string, unknown> }> = [];
  const hub = bundle.workerHub as unknown as HubInternals;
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
      if (parsed.type) {
        sent.push({ type: parsed.type, payload: parsed.payload ?? {} });
      }
    },
  };
  return { bundle, auth, nodeId, projectId, parentId, hub, sent };
}

async function waitFor<T>(
  fn: () => Promise<T | null | undefined> | T | null | undefined,
  timeoutMs = 5000
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('等待条件超时');
}

describe('R5 真实拼接（PGlite + WorkerHub + Dispatcher）', () => {
  it('子任务追问经真实队列派发并在终态后唤醒父会话一次', async () => {
    const { bundle, auth, parentId, hub, sent } = await setup();
    try {
      const child = await bundle.subagentOrchestrator.createDelegatedTask({
        parentSessionId: parentId,
        prompt: '子任务首轮',
        title: '子任务',
        permissionMode: 'readonly',
        idempotencyKey: 'r5-child',
      });
      await bundle.subagentOrchestrator.dispatchReadyChildren(parentId);
      expect(
        sent.some(
          (frame) => frame.payload.sessionId === child.childSessionId
        )
      ).toBe(true);

      const queueRes = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/sessions/${child.childSessionId}/send-queue`,
        headers: auth,
        payload: { content: '追问内容', clientMsgId: 'r5-follow' },
      });
      expect(queueRes.statusCode).toBe(201);

      await hub.handleCodeStream({
        sessionId: child.childSessionId,
        eventId: 'r5-child-done-1',
        kind: 'done',
        content: '首轮完成',
        runId: 'child-run-1',
      });
      const follow = await waitFor(() =>
        sent.find(
          (frame) =>
            frame.type === 'code.run_turn' &&
            frame.payload.clientMsgId === 'r5-follow'
        )
      );
      expect(follow).toBeTruthy();

      await hub.handleQueueAck({
        sessionId: child.childSessionId,
        clientMsgId: 'r5-follow',
        runId: 'child-run-2',
      });
      await bundle.dbContext.query(
        `UPDATE code_sessions SET status = 'waiting_subagent' WHERE id = $1`,
        [parentId]
      );
      await hub.handleCodeStream({
        sessionId: child.childSessionId,
        eventId: 'r5-child-done-2',
        kind: 'done',
        content: '追问完成',
        runId: 'child-run-2',
        clientMsgId: 'r5-follow',
      });
      const wake = await waitFor(() =>
        sent.find(
          (frame) =>
            frame.type === 'code.run_turn' &&
            String(frame.payload.clientMsgId ?? '').startsWith('subagent-wake:')
        )
      );
      expect(wake).toBeTruthy();
      expect(String(wake?.payload.prompt)).toContain('追问完成');
      const wakeRows = await bundle.dbContext.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM code_messages
          WHERE code_session_id = $1 AND client_msg_id LIKE 'subagent-wake:%'`,
        [parentId]
      );
      expect(wakeRows[0].count).toBe('1');
    } finally {
      await bundle.close();
    }
  });

  it('运行中删除最后一条追问不提前汇总，终态后才唤醒', async () => {
    const { bundle, auth, parentId, hub, sent } = await setup();
    try {
      const child = await bundle.subagentOrchestrator.createDelegatedTask({
        parentSessionId: parentId,
        prompt: '删除追问场景',
        permissionMode: 'readonly',
        idempotencyKey: 'r5-delete-running',
      });
      await bundle.subagentOrchestrator.dispatchReadyChildren(parentId);
      await bundle.dbContext.query(
        `UPDATE code_sessions SET status = 'waiting_subagent' WHERE id = $1`,
        [parentId]
      );
      await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/sessions/${child.childSessionId}/send-queue`,
        headers: auth,
        payload: { content: '会被删除的追问', clientMsgId: 'r5-delete' },
      });
      const queueRow = await bundle.dbContext.query<{ id: string }>(
        `SELECT id FROM code_send_queue
          WHERE code_session_id = $1 AND client_msg_id = 'r5-delete'`,
        [child.childSessionId]
      );
      await bundle.app.inject({
        method: 'DELETE',
        url: `/api/v1/code/sessions/${child.childSessionId}/send-queue/${queueRow[0]!.id}`,
        headers: auth,
      });
      await new Promise((resolve) => setTimeout(resolve, 150));
      const before = await bundle.dbContext.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM code_messages
          WHERE code_session_id = $1 AND client_msg_id LIKE 'subagent-wake:%'`,
        [parentId]
      );
      expect(before[0].count).toBe('0');

      await hub.handleCodeStream({
        sessionId: child.childSessionId,
        eventId: 'r5-delete-child-done',
        kind: 'done',
        content: '当前轮真正结束',
        runId: 'r5-delete-run-1',
      });
      const wake = await waitFor(() =>
        sent.find(
          (frame) =>
            frame.type === 'code.run_turn' &&
            String(frame.payload.clientMsgId ?? '').startsWith('subagent-wake:')
        )
      );
      expect(String(wake.payload.prompt)).toContain('当前轮真正结束');
    } finally {
      await bundle.close();
    }
  });

  it('R6 第一批唤醒丢回执时第二批汇绝不混入第一批结果', async () => {
    const { bundle, parentId, hub, sent } = await setup();
    try {
      const wakeFrames = () =>
        sent.filter(
          (frame) =>
            frame.type === 'code.run_turn' &&
            String(frame.payload.clientMsgId ?? '').startsWith(
              'subagent-wake:'
            )
        );
      const first = await bundle.subagentOrchestrator.createDelegatedTask({
        parentSessionId: parentId,
        prompt: '第一批任务',
        permissionMode: 'readonly',
        idempotencyKey: 'r6-batch-first',
      });
      await bundle.subagentOrchestrator.dispatchReadyChildren(parentId);
      await bundle.dbContext.query(
        `UPDATE code_sessions SET status = 'waiting_subagent' WHERE id = $1`,
        [parentId]
      );
      await hub.handleCodeStream({
        sessionId: first.childSessionId,
        eventId: 'r6-first-child-done',
        kind: 'done',
        content: '第一批完成',
        runId: 'r6-first-run',
      });
      const wake1 = await waitFor(() => wakeFrames()[0]);
      const wake1Id = String(wake1.payload.clientMsgId);
      // 模拟电脑已执行完这批唤醒但回执丢失，只到达终态帧。
      await hub.handleCodeStream({
        sessionId: parentId,
        eventId: 'r6-first-wake-done',
        kind: 'done',
        content: '第一批汇总完成',
        runId: 'r6-first-wake-run',
        clientMsgId: wake1Id,
      });

      await bundle.dbContext.query(
        `UPDATE code_sessions SET status = 'running' WHERE id = $1`,
        [parentId]
      );
      const second = await bundle.subagentOrchestrator.createDelegatedTask({
        parentSessionId: parentId,
        prompt: '第二批任务',
        permissionMode: 'readonly',
        idempotencyKey: 'r6-batch-second',
      });
      await bundle.subagentOrchestrator.dispatchReadyChildren(parentId);
      await bundle.dbContext.query(
        `UPDATE code_sessions SET status = 'waiting_subagent' WHERE id = $1`,
        [parentId]
      );
      await hub.handleCodeStream({
        sessionId: second.childSessionId,
        eventId: 'r6-second-child-done',
        kind: 'done',
        content: '第二批完成',
        runId: 'r6-second-run',
      });
      const wake2 = await waitFor(() => wakeFrames()[1]);
      const prompt2 = String(wake2.payload.prompt ?? '');
      expect(prompt2).toContain('第二批完成');
      expect(prompt2).not.toContain('第一批完成');
    } finally {
      await bundle.close();
    }
  });

  it('R6 第一批迟到回执不清掉第二批子任务的 awaited', async () => {
    const { bundle, parentId, hub, sent } = await setup();
    try {
      const first = await bundle.subagentOrchestrator.createDelegatedTask({
        parentSessionId: parentId,
        prompt: '迟到回执第一批',
        permissionMode: 'readonly',
        idempotencyKey: 'r6-late-ack-first',
      });
      await bundle.subagentOrchestrator.dispatchReadyChildren(parentId);
      await bundle.dbContext.query(
        `UPDATE code_sessions SET status = 'waiting_subagent' WHERE id = $1`,
        [parentId]
      );
      await hub.handleCodeStream({
        sessionId: first.childSessionId,
        eventId: 'r6-late-first-done',
        kind: 'done',
        content: '第一批结束',
        runId: 'r6-late-run-1',
      });
      const wake1 = await waitFor(() =>
        sent.find(
          (frame) =>
            frame.type === 'code.run_turn' &&
            String(frame.payload.clientMsgId ?? '').startsWith(
              'subagent-wake:'
            )
        )
      );
      const wake1Id = String(wake1.payload.clientMsgId);

      const second = await bundle.subagentOrchestrator.createDelegatedTask({
        parentSessionId: parentId,
        prompt: '第二批任务',
        permissionMode: 'readonly',
        idempotencyKey: 'r6-late-ack-second',
      });
      const before = await bundle.dbContext.query<{ awaited: boolean }>(
        `SELECT awaited FROM code_subagent_runs WHERE id = $1`,
        [second.run.id]
      );
      expect(before[0].awaited).toBe(true);

      await hub.handleQueueAck({
        sessionId: parentId,
        clientMsgId: wake1Id,
        runId: 'r6-late-wake-run',
      });
      const after = await bundle.dbContext.query<{ awaited: boolean }>(
        `SELECT awaited FROM code_subagent_runs WHERE id = $1`,
        [second.run.id]
      );
      expect(after[0].awaited).toBe(true);
    } finally {
      await bundle.close();
    }
  });

  it('R7 新旧批次唤醒各自保留在队列并按 FIFO 依次补发', async () => {
    const { bundle, parentId, hub, sent } = await setup();
    try {
      const first = await bundle.subagentOrchestrator.createDelegatedTask({
        parentSessionId: parentId,
        prompt: '第一批任务',
        permissionMode: 'readonly',
        idempotencyKey: 'r7-wake-first',
      });
      await bundle.subagentOrchestrator.dispatchReadyChildren(parentId);
      await bundle.dbContext.query(
        `UPDATE code_sessions SET status = 'waiting_subagent' WHERE id = $1`,
        [parentId]
      );
      // 发送端离线，第一批唤醒只能留在队列中。
      hub.online = false;
      await hub.handleCodeStream({
        sessionId: first.childSessionId,
        eventId: 'r7-wake-first-done',
        kind: 'done',
        content: '第一批完成',
        runId: 'r7-wake-run-1',
      });
      const wakeRows = async () =>
        bundle.dbContext.query<{
          client_msg_id: string;
          content: string;
          status: string;
        }>(
          `SELECT client_msg_id, content, status FROM code_send_queue
            WHERE code_session_id = $1
              AND client_msg_id LIKE 'subagent-wake:%'
            ORDER BY position ASC, created_at ASC`,
          [parentId]
        );
      let rows = await waitFor(async () => {
        const current = await wakeRows();
        return current.length > 0 ? current : null;
      });
      expect(rows).toHaveLength(1);
      expect(rows[0]!.status).toBe('queued');
      expect(rows[0]!.content).toContain('第一批完成');

      await bundle.dbContext.query(
        `UPDATE code_sessions SET status = 'running' WHERE id = $1`,
        [parentId]
      );
      const second = await bundle.subagentOrchestrator.createDelegatedTask({
        parentSessionId: parentId,
        prompt: '第二批任务',
        permissionMode: 'readonly',
        idempotencyKey: 'r7-wake-second',
      });
      await bundle.dbContext.query(
        `INSERT INTO code_messages (code_session_id, sender_type, content)
         VALUES ($1, 'agent', '第二批完成')`,
        [second.childSessionId]
      );
      await bundle.dbContext.query(
        `UPDATE code_subagent_runs
            SET status = 'done', result_summary = '第二批完成',
                awaited = TRUE, ended_at = NOW()
          WHERE id = $1`,
        [second.run.id]
      );
      await bundle.dbContext.query(
        `UPDATE code_sessions SET status = 'waiting_subagent' WHERE id = $1`,
        [parentId]
      );
      await bundle.subagentOrchestrator.onQueueChanged(parentId);
      rows = await wakeRows();
      expect(rows).toHaveLength(2);
      expect(rows[0]!.status).toBe('queued');
      expect(rows[0]!.content).toContain('第一批完成');
      expect(rows[1]!.content).toContain('第二批完成');

      hub.online = true;
      await bundle.subagentOrchestrator.reconcile();
      const dispatched = sent.filter(
        (frame) =>
          frame.type === 'code.run_turn' &&
          String(frame.payload.clientMsgId ?? '').startsWith('subagent-wake:')
      );
      expect(
        dispatched.some(
          (frame) => frame.payload.clientMsgId === rows[0]!.client_msg_id
        )
      ).toBe(true);
      const after = await wakeRows();
      expect(
        after.find(
          (row) => row.client_msg_id === rows[1]!.client_msg_id
        )?.status
      ).toBe('queued');
    } finally {
      await bundle.close();
    }
  });

  it('agy 队满、过期与正常 done 终态按同一 runId 收口活动轮次', async () => {
    const { bundle, parentId, hub } = await setup();
    try {
      for (const [index, terminal] of [
        { code: 'AGENT_QUEUE_FULL', kind: 'error' as const },
        { code: 'AGENT_QUEUE_EXPIRED', kind: 'error' as const },
        { code: 'AGENT_DONE', kind: 'done' as const },
      ].entries()) {
        const clientMsgId = `r5-agy-${index}`;
        const runId = `r5-agy-run-${index}`;
        await bundle.dbContext.query(
          `UPDATE code_sessions SET status = 'running', active_run_id = NULL
            WHERE id = $1`,
          [parentId]
        );
        await bundle.dbContext.query(
          `INSERT INTO code_send_queue
             (code_session_id, client_msg_id, content, workflow_skill, status,
              position, attempts, lease_token)
           VALUES ($1, $2, 'agy 内容', 'auto', 'sending', $3, 1, $4)`,
          [parentId, clientMsgId, index + 1, `lease-${index}`]
        );
        await hub.handleQueueAck({
          sessionId: parentId,
          clientMsgId,
          runId,
          leaseToken: `lease-${index}`,
        });
        await hub.handleCodeStream({
          sessionId: parentId,
          eventId: `r5-agy-event-${index}`,
          kind: terminal.kind,
          content: terminal.kind === 'done' ? '完成' : '排队失败',
          runId,
          clientMsgId,
          payload: { code: terminal.code, agentId: 'agy' },
        });
        const rows = await bundle.dbContext.query<{
          status: string;
          active_run_id: string | null;
        }>(
          `SELECT status, active_run_id FROM code_sessions WHERE id = $1`,
          [parentId]
        );
        expect(rows[0]).toMatchObject({
          status: terminal.kind === 'done' ? 'idle' : 'failed',
          active_run_id: null,
        });
      }
    } finally {
      await bundle.close();
    }
  });
});
