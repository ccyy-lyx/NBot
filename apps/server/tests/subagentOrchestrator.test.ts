import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { withCodeSessionDispatch, writeCodeDispatchStop } from '../src/services/codeDispatchState.js';
import {
  SubagentOrchestrator,
  parseReviewerVerdict,
  type SubagentOrchestratorDeps,
} from '../src/services/subagentOrchestrator.js';

interface Fixture {
  bundle: Awaited<ReturnType<typeof createApp>>;
  orchestrator: SubagentOrchestrator;
  nodeId: string;
  projectId: string;
  parentId: string;
  sent: Array<{ type: string; payload: Record<string, unknown> }>;
  broadcasts: Array<{ type: string; payload: Record<string, unknown> }>;
  setOnline(value: boolean): void;
  setWorktreeFail(value: boolean): void;
  setWorktreeGate(gate: Promise<void> | null): void;
  setSendFail(value: boolean): void;
  getWorktreeStarted(): number;
}

async function createFixture(): Promise<Fixture> {
  const bundle = await createApp({
    databaseUrl: 'pglite://memory',
    logger: false,
    masterKey: 'nbot-b21-orch-master-key-32!',
    jwtSecret: 'nbot-b21-orch-jwt-secret-32!',
    workerToken: 'nbot-b21-orch-worker-token!',
  });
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
    [projectId, nodeId, `D:/nbot-b21-orch/${projectId}`]
  );
  await bundle.dbContext.query(
    `INSERT INTO code_sessions
       (id, project_id, agent_id, title, status, permission_mode, runtime_kind)
     VALUES ($1, $2, 'codex', '父会话', 'running', 'approval', 'acp')`,
    [parentId, projectId]
  );

  const sent: Fixture['sent'] = [];
  const broadcasts: Fixture['broadcasts'] = [];
  let online = false;
  let sendFail = false;
  let worktreeFail = false;
  let worktreeGate: Promise<void> | null = null;
  let worktreeStarted = 0;
  const workerHub: SubagentOrchestratorDeps['workerHub'] = {
    isOnline: () => online,
    getActiveNodeId: () => (online ? nodeId : null),
    sendToWorker: (type, payload) => {
      if (!online) throw new Error('worker offline');
      if (sendFail) throw new Error('模拟发送中断');
      sent.push({ type, payload });
    },
    callWorkerRpc: async <T>(
      method: string,
      params: Record<string, unknown>
    ): Promise<T> => {
      if (method === 'worktree.create') {
        worktreeStarted += 1;
        if (worktreeGate) await worktreeGate;
        if (worktreeFail) {
          throw new Error('模拟 worktree 创建失败');
        }
        return {
          ok: true,
          path: `D:/nbot-b21-worktrees/${String(params.sessionId)}`,
          branch: `nbot/${String(params.sessionId).slice(0, 8)}`,
          baseRef: 'abc123',
          baseBranch: 'main',
        } as T;
      }
      throw new Error(`unexpected rpc: ${method}`);
    },
  };
  const orchestrator = new SubagentOrchestrator({
    db: bundle.dbContext,
    workerHub,
    clientHub: {
      broadcastToRole: (_role, type, payload) => {
        broadcasts.push({ type, payload: payload as Record<string, unknown> });
      },
    },
    logger: { warn: () => undefined, error: () => undefined },
    requestDispatch: async (sessionId) => {
      if (!online) return;
      const wake = await bundle.dbContext.query<{
        wake_client_msg_id: string | null;
      }>(
        `SELECT wake_client_msg_id FROM code_sessions WHERE id = $1`,
        [sessionId]
      );
      const clientMsgId = wake[0]?.wake_client_msg_id;
      if (!clientMsgId) return;
      const queueRows = await bundle.dbContext.query<{ content: string }>(
        `SELECT content FROM code_send_queue
          WHERE code_session_id = $1 AND client_msg_id = $2`,
        [sessionId, clientMsgId]
      );
      await bundle.dbContext.query(
        `UPDATE code_send_queue SET status = 'sent', worker_ack_at = NOW()
          WHERE code_session_id = $1 AND client_msg_id = $2`,
        [sessionId, clientMsgId]
      );
      await bundle.dbContext.query(
        `UPDATE code_sessions SET wake_delivered_at = NOW(), status = 'running'
          WHERE id = $1 AND wake_client_msg_id = $2`,
        [sessionId, clientMsgId]
      );
      sent.push({
        type: 'code.run_turn',
        payload: {
          sessionId,
          clientMsgId,
          prompt: queueRows[0]?.content ?? '',
        },
      });
    },
  });

  return {
    bundle,
    orchestrator,
    nodeId,
    projectId,
    parentId,
    sent,
    broadcasts,
    setOnline: (value) => {
      online = value;
    },
    setWorktreeFail: (value) => {
      worktreeFail = value;
    },
    setWorktreeGate: (gate) => {
      worktreeGate = gate;
    },
    setSendFail: (value) => {
      sendFail = value;
    },
    getWorktreeStarted: () => worktreeStarted,
  };
}

async function createChild(
  fixture: Fixture,
  key: string,
  permissionMode: 'readonly' | 'approval' | 'full' = 'readonly'
) {
  return fixture.orchestrator.createDelegatedTask({
    parentSessionId: fixture.parentId,
    prompt: `任务-${key}`,
    title: `子任务-${key}`,
    permissionMode,
    idempotencyKey: key,
  });
}

async function completeChild(fixture: Fixture, sessionId: string, content: string) {
  const db = fixture.bundle.dbContext;
  const runId = randomUUID();
  const [result] = await db.query<{ id: string }>(
    `INSERT INTO code_messages (code_session_id, sender_type, content) VALUES ($1, 'agent', $2) RETURNING id`,
    [sessionId, content]
  );
  const [slot] = await db.query<{ client_msg_id: string; dispatch_seq: string }>(
    `SELECT active_dispatch_client_msg_id AS client_msg_id, active_dispatch_seq::text AS dispatch_seq
       FROM code_sessions WHERE id = $1`, [sessionId]
  );
  expect(slot.client_msg_id).toMatch(/^subagent-run:/);
  await db.query(`INSERT INTO code_turn_runs (code_session_id, worker_node_id, run_id, client_msg_id, dispatch_seq,
    status, terminal_seq, terminal_message_id, ended_at) VALUES ($1, $2, $3, $4, $5, 'done', 1, $6, NOW())`,
    [sessionId, fixture.nodeId, runId, slot.client_msg_id, slot.dispatch_seq, result.id]);
  await db.query(`UPDATE code_messages SET dispatch_run_id = $3, dispatch_close_reason = 'done'
    WHERE code_session_id = $1 AND client_msg_id = $2`, [sessionId, slot.client_msg_id, runId]);
  await db.query(`UPDATE code_sessions SET active_dispatch_seq = NULL, active_dispatch_client_msg_id = NULL,
    active_run_id = NULL, status = 'idle' WHERE id = $1`, [sessionId]);
  await fixture.orchestrator.onTurnTerminal(sessionId, 'done', slot.client_msg_id, runId, '1');
}

describe('B2-1 S2 子智能体编排', () => {
  it('B2-6 reviewer 强制只读且只能审查同根会话', async () => {
    const fixture = await createFixture();
    try {
      const worker = await createChild(fixture, 'review-worker', 'approval');
      const reviewer = await fixture.orchestrator.createDelegatedTask({
        parentSessionId: fixture.parentId,
        prompt: '审查这次改动',
        title: '审查改动',
        role: 'reviewer',
        permissionMode: 'full',
        reviewOfSessionId: worker.childSessionId,
        idempotencyKey: 'review-1',
      });
      expect(reviewer.run).toMatchObject({
        role: 'reviewer',
        permissionMode: 'readonly',
        writable: false,
        reviewOfSessionId: worker.childSessionId,
        verdict: null,
      });
      const child = await fixture.bundle.dbContext.query<{
        permission_mode: string;
      }>(`SELECT permission_mode FROM code_sessions WHERE id = $1`, [
        reviewer.childSessionId,
      ]);
      expect(child[0].permission_mode).toBe('readonly');

      const otherRootId = randomUUID();
      await fixture.bundle.dbContext.query(
        `INSERT INTO code_sessions
           (id, project_id, agent_id, title, status, permission_mode)
         VALUES ($1, $2, 'codex', '其他根会话', 'idle', 'readonly')`,
        [otherRootId, fixture.projectId]
      );
      await expect(
        fixture.orchestrator.createDelegatedTask({
          parentSessionId: fixture.parentId,
          prompt: '越界审查',
          role: 'reviewer',
          reviewOfSessionId: otherRootId,
          idempotencyKey: 'review-cross-root',
        })
      ).rejects.toMatchObject({ statusCode: 409 });
    } finally {
      await fixture.bundle.close();
    }
  });

  it('创建子会话并继承父会话配置，权限不得高于父会话', async () => {
    const fixture = await createFixture();
    try {
      const created = await createChild(fixture, 'perm', 'full');
      const rows = await fixture.bundle.dbContext.query<{
        parent_session_id: string;
        root_session_id: string;
        relationship_to_parent: string;
        depth: number;
        permission_mode: string;
        status: string;
      }>(
        `SELECT parent_session_id, root_session_id, relationship_to_parent,
                depth, permission_mode, status
           FROM code_sessions WHERE id = $1`,
        [created.childSessionId]
      );
      expect(rows[0]).toMatchObject({
        parent_session_id: fixture.parentId,
        root_session_id: fixture.parentId,
        relationship_to_parent: 'subagent',
        depth: 1,
        permission_mode: 'approval',
        status: 'idle',
      });
      expect(created.run).toMatchObject({
        parentSessionId: fixture.parentId,
        childSessionId: created.childSessionId,
        status: 'queued',
        permissionMode: 'approval',
        writable: true,
      });

      const same = await createChild(fixture, 'perm', 'full');
      expect(same.childSessionId).toBe(created.childSessionId);
      expect(same.run.id).toBe(created.run.id);
    } finally {
      await fixture.bundle.close();
    }
  });

  it('只读子任务可并行；可写子任务等父会话结束后串行', async () => {
    const fixture = await createFixture();
    try {
      const readonly = await Promise.all([
        createChild(fixture, 'r1', 'readonly'),
        createChild(fixture, 'r2', 'readonly'),
        createChild(fixture, 'r3', 'readonly'),
        createChild(fixture, 'r4', 'readonly'),
      ]);
      fixture.setOnline(true);
      const readonlyCount = await fixture.orchestrator.dispatchReadyChildren(
        fixture.parentId
      );
      expect(readonlyCount).toBe(3);
      const readonlyRuns = await fixture.orchestrator.listSubagents(
        fixture.parentId
      );
      expect(readonlyRuns.filter((run) => run.status === 'running')).toHaveLength(
        3
      );
      expect(readonlyRuns.filter((run) => run.status === 'queued')).toHaveLength(
        1
      );
      expect(readonly.length).toBe(4);

      const writable = await Promise.all([
        createChild(fixture, 'w1', 'approval'),
        createChild(fixture, 'w2', 'approval'),
      ]);
      const whileRunning = await fixture.orchestrator.dispatchReadyChildren(
        fixture.parentId
      );
      expect(whileRunning).toBe(0);
      expect(writable).toHaveLength(2);

      await fixture.bundle.dbContext.query(
        `UPDATE code_sessions SET status = 'waiting_subagent' WHERE id = $1`,
        [fixture.parentId]
      );
      const writableCount = await fixture.orchestrator.dispatchReadyChildren(
        fixture.parentId
      );
      expect(writableCount).toBe(1);
      const writableRun = (
        await fixture.orchestrator.listSubagents(fixture.parentId)
      ).find((run) => run.writable && run.status === 'running');
      expect(writableRun).toBeTruthy();
      const worktreeRow = await fixture.bundle.dbContext.query<{
        worktree_status: string;
        worktree_path: string | null;
      }>(
        `SELECT worktree_status, worktree_path FROM code_sessions WHERE id = $1`,
        [writableRun!.childSessionId]
      );
      expect(worktreeRow[0].worktree_status).toBe('ready');
      expect(worktreeRow[0].worktree_path).toBe(
        `D:/nbot-b21-worktrees/${writableRun!.childSessionId}`
      );
      const runTurn = fixture.sent
        .filter((item) => item.type === 'code.run_turn')
        .at(-1);
      expect(runTurn?.payload.cwd).toBe(worktreeRow[0].worktree_path);
      const runs = await fixture.orchestrator.listSubagents(fixture.parentId);
      expect(
        runs.filter((run) => run.writable && run.status === 'running')
      ).toHaveLength(1);
      expect(
        runs.filter((run) => run.writable && run.status === 'queued')
      ).toHaveLength(1);
      expect(fixture.sent.filter((item) => item.type === 'code.run_turn').length).toBe(
        4
      );
    } finally {
      await fixture.bundle.close();
    }
  });

  it('子任务终态回灌父会话，全部结束后自动唤醒', async () => {
    const fixture = await createFixture();
    try {
      const first = await createChild(fixture, 'c1', 'readonly');
      const second = await createChild(fixture, 'c2', 'readonly');
      fixture.setOnline(true);
      await fixture.orchestrator.dispatchReadyChildren(fixture.parentId);
      await fixture.bundle.dbContext.query(
        `UPDATE code_sessions SET status = 'waiting_subagent' WHERE id = $1`,
        [fixture.parentId]
      );

      await completeChild(fixture, first.childSessionId, '第一个子任务结果');
      let runs = await fixture.orchestrator.listSubagents(fixture.parentId);
      expect(runs.find((run) => run.id === first.run.id)?.status).toBe('done');
      expect(
        fixture.sent.filter(
          (item) =>
            item.type === 'code.run_turn' &&
            item.payload.sessionId === fixture.parentId
        )
      ).toHaveLength(0);

      await completeChild(fixture, second.childSessionId, '第二个子任务结果');
      runs = await fixture.orchestrator.listSubagents(fixture.parentId);
      expect(runs.every((run) => run.status === 'done')).toBe(true);
      const wake = fixture.sent.find(
        (item) =>
          item.type === 'code.run_turn' &&
          item.payload.sessionId === fixture.parentId
      );
      expect(wake).toBeTruthy();
      expect(String(wake?.payload.prompt)).toContain('第一个子任务结果');
      expect(String(wake?.payload.prompt)).toContain('第二个子任务结果');
      const sessions = await fixture.bundle.dbContext.query<{ status: string }>(
        `SELECT status FROM code_sessions WHERE id = $1`,
        [fixture.parentId]
      );
      expect(sessions[0].status).toBe('running');
    } finally {
      await fixture.bundle.close();
    }
  });

  it('停父会话级联取消全部未终态子任务', async () => {
    const fixture = await createFixture();
    try {
      const a = await createChild(fixture, 'stop1', 'readonly');
      const b = await createChild(fixture, 'stop2', 'readonly');
      fixture.setOnline(true);
      await fixture.orchestrator.dispatchReadyChildren(fixture.parentId);
      const canceled = await fixture.orchestrator.cancelChildren(fixture.parentId);
      expect(canceled).toBe(2);
      const runs = await fixture.orchestrator.listSubagents(fixture.parentId);
      expect(runs.every((run) => run.status === 'canceled')).toBe(true);
      const aborts = fixture.sent.filter(
        (item) => item.type === 'code.abort_session'
      );
      expect(aborts.map((item) => item.payload.sessionId)).toEqual(
        expect.arrayContaining([a.childSessionId, b.childSessionId])
      );
    } finally {
      await fixture.bundle.close();
    }
  });

  it('Worker 掉线时子任务中断、父会话失败并留提示', async () => {
    const fixture = await createFixture();
    try {
      const child = await createChild(fixture, 'offline', 'readonly');
      fixture.setOnline(true);
      await fixture.orchestrator.dispatchReadyChildren(fixture.parentId);
      await fixture.bundle.dbContext.query(
        `UPDATE code_sessions SET status = 'waiting_subagent' WHERE id = $1`,
        [fixture.parentId]
      );
      await fixture.orchestrator.onWorkerOffline(fixture.nodeId);
      const runs = await fixture.orchestrator.listSubagents(fixture.parentId);
      expect(runs.find((run) => run.id === child.run.id)?.status).toBe(
        'interrupted_offline'
      );
      const sessions = await fixture.bundle.dbContext.query<{ status: string }>(
        `SELECT status FROM code_sessions WHERE id = $1`,
        [fixture.parentId]
      );
      expect(sessions[0].status).toBe('failed');
      const notices = await fixture.bundle.dbContext.query<{ content: string }>(
        `SELECT content FROM code_messages
          WHERE code_session_id = $1 AND sender_type = 'system'
            AND content LIKE '%掉线%'`,
        [fixture.parentId]
      );
      expect(notices.length).toBeGreaterThan(0);
    } finally {
      await fixture.bundle.close();
    }
  });

  it('重启对账：queued 子任务补派，running 无快照置中断', async () => {
    const fixture = await createFixture();
    try {
      const queued = await createChild(fixture, 'reconcile-queued', 'readonly');
      await fixture.bundle.dbContext.query(
        `UPDATE code_sessions SET status = 'idle' WHERE id = $1`,
        [fixture.parentId]
      );
      fixture.setOnline(true);
      await fixture.orchestrator.reconcile();
      let runs = await fixture.orchestrator.listSubagents(fixture.parentId);
      expect(runs.find((run) => run.id === queued.run.id)?.status).toBe(
        'running'
      );

      await fixture.bundle.dbContext.query(
        `UPDATE code_sessions SET status = 'running' WHERE id = $1`,
        [fixture.parentId]
      );
      const running = await createChild(fixture, 'reconcile-running', 'readonly');
      fixture.setOnline(false);
      await fixture.orchestrator.dispatchReadyChildren(fixture.parentId);
      await fixture.bundle.dbContext.query(
        `UPDATE code_subagent_runs
            SET status = 'running', updated_at = NOW() - INTERVAL '3 minutes'
          WHERE id IN ($1, $2)`,
        [running.run.id, queued.run.id]
      );
      await fixture.bundle.dbContext.query(
        `UPDATE code_sessions SET status = 'waiting_subagent' WHERE id = $1`,
        [fixture.parentId]
      );
      fixture.setOnline(true);
      await fixture.orchestrator.reconcile();
      runs = await fixture.orchestrator.listSubagents(fixture.parentId);
      // 前一次派发已取得持久世代，Worker 尚未建立 runId 快照，仍走运输对账。
      expect(runs.find((run) => run.id === queued.run.id)?.status).toBe('running');
      expect(runs.find((run) => run.id === running.run.id)?.status).toBe(
        'interrupted_offline'
      );
      const sessions = await fixture.bundle.dbContext.query<{ status: string }>(
        `SELECT status FROM code_sessions WHERE id = $1`,
        [fixture.parentId]
      );
      expect(sessions[0].status).toBe('failed');
    } finally {
      await fixture.bundle.close();
    }
  });

  it('超深度与超总数拒绝派发', async () => {
    const fixture = await createFixture();
    try {
      await fixture.bundle.dbContext.query(
        `UPDATE code_sessions SET depth = 2 WHERE id = $1`,
        [fixture.parentId]
      );
      await expect(createChild(fixture, 'depth')).rejects.toMatchObject({
        statusCode: 409,
      });
      await fixture.bundle.dbContext.query(
        `UPDATE code_sessions SET depth = 0 WHERE id = $1`,
        [fixture.parentId]
      );
      for (let i = 0; i < 10; i += 1) {
        await createChild(fixture, `many-${i}`);
      }
      await expect(createChild(fixture, 'many-11')).rejects.toMatchObject({
        statusCode: 409,
      });
    } finally {
      await fixture.bundle.close();
    }
  });

  it('reviewer 结论解析并写入父会话汇总', async () => {
    const fixture = await createFixture();
    try {
      fixture.setOnline(true);
      const reviewer = await fixture.orchestrator.createDelegatedTask({
        parentSessionId: fixture.parentId,
        prompt: '审查父会话改动',
        title: '审查改动',
        role: 'reviewer',
        reviewOfSessionId: fixture.parentId,
        idempotencyKey: 'review-verdict',
      });
      await fixture.orchestrator.dispatchReadyChildren(fixture.parentId);
      await completeChild(fixture, reviewer.childSessionId, 'VERDICT: NO-GO\n需要补测试');
      const run = (
        await fixture.orchestrator.listSubagents(fixture.parentId)
      ).find((item) => item.id === reviewer.run.id);
      expect(run).toMatchObject({ role: 'reviewer', verdict: 'no_go' });
      const notices = await fixture.bundle.dbContext.query<{
        content: string;
      }>(
        `SELECT content FROM code_messages
          WHERE code_session_id = $1 AND sender_type = 'system'
            AND content LIKE '%审查 NO-GO%'`,
        [fixture.parentId]
      );
      expect(notices).toHaveLength(1);

      expect(parseReviewerVerdict('VERDICT: GO\n无阻塞问题')).toBe('go');
      expect(
        parseReviewerVerdict('VERDICT: NO GO\n需要补测试')
      ).toBe('no_go');
      expect(parseReviewerVerdict('看起来可以')).toBeNull();
    } finally {
      await fixture.bundle.close();
    }
  });

  it('子会话有排队追问时父会话不提前结算', async () => {
    const fixture = await createFixture();
    try {
      fixture.setOnline(true);
      const created = await createChild(fixture, 'follow-up', 'readonly');
      await fixture.orchestrator.dispatchReadyChildren(fixture.parentId);
      await fixture.bundle.dbContext.query(
        `INSERT INTO code_send_queue
           (code_session_id, client_msg_id, content, workflow_skill, position)
         VALUES ($1, 'follow-up-1', '补充看下测试', 'auto', 1)`,
        [created.childSessionId]
      );
      await fixture.orchestrator.onTurnTerminal(
        created.childSessionId,
        'done'
      );
      let run = (
        await fixture.orchestrator.listSubagents(fixture.parentId)
      ).find((item) => item.id === created.run.id);
      expect(run?.status).toBe('running');

      await fixture.bundle.dbContext.query(
        `DELETE FROM code_send_queue
          WHERE code_session_id = $1 AND client_msg_id = 'follow-up-1'`,
        [created.childSessionId]
      );
      await fixture.orchestrator.onTurnTerminal(
        created.childSessionId,
        'done'
      );
      run = (await fixture.orchestrator.listSubagents(fixture.parentId)).find(
        (item) => item.id === created.run.id
      );
      expect(run?.status).toBe('done');
    } finally {
      await fixture.bundle.close();
    }
  });

  it('当前轮结束时已有排队追问与运行中的下层任务，会话保持空闲供追问派发', async () => {
    const fixture = await createFixture();
    try {
      const child = await createChild(fixture, 'running-child-followup', 'readonly');
      fixture.setOnline(true);
      await fixture.orchestrator.dispatchReadyChildren(fixture.parentId);
      await fixture.bundle.dbContext.query(
        `INSERT INTO code_send_queue (code_session_id, client_msg_id, content, workflow_skill, position)
           VALUES ($1, 'parent-followup', '先处理新的追问', 'auto', 1)`, [fixture.parentId]
      );
      await fixture.bundle.dbContext.query(`UPDATE code_sessions SET status = 'idle' WHERE id = $1`, [fixture.parentId]);
      await fixture.orchestrator.onParentTurnTerminal(fixture.parentId, 'done');
      const [session] = await fixture.bundle.dbContext.query<{ status: string }>(
        `SELECT status FROM code_sessions WHERE id = $1`, [fixture.parentId]
      );
      expect(session.status).toBe('idle');
      expect(await fixture.orchestrator.listSubagents(fixture.parentId)).toMatchObject([{ id: child.run.id, status: 'running' }]);
      const wakes = await fixture.bundle.dbContext.query(`SELECT id FROM code_send_queue
        WHERE code_session_id = $1 AND client_msg_id LIKE 'subagent-wake:%'`, [fixture.parentId]);
      expect(wakes).toHaveLength(0);
    } finally {
      await fixture.bundle.close();
    }
  });

  it('R6/S-B12 旧轮终态不得结算已启动的新追问轮次', async () => {
    const fixture = await createFixture();
    try {
      fixture.setOnline(true);
      const created = await createChild(fixture, 'r6-active-follow', 'readonly');
      await fixture.orchestrator.dispatchReadyChildren(fixture.parentId);
      await fixture.bundle.dbContext.query(
        `UPDATE code_sessions SET status = 'waiting_subagent' WHERE id = $1`,
        [fixture.parentId]
      );
      await fixture.bundle.dbContext.query(
        `UPDATE code_sessions
            SET status = 'running', active_run_id = 'new-follow-run'
          WHERE id = $1`,
        [created.childSessionId]
      );
      await fixture.orchestrator.onTurnTerminal(
        created.childSessionId,
        'done',
        'old-msg',
        'old-run'
      );
      let run = (
        await fixture.orchestrator.listSubagents(fixture.parentId)
      ).find((item) => item.id === created.run.id);
      expect(run?.status).toBe('running');
      let wakes = await fixture.bundle.dbContext.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM code_messages
          WHERE code_session_id = $1 AND client_msg_id LIKE 'subagent-wake:%'`,
        [fixture.parentId]
      );
      expect(wakes[0].count).toBe('0');

      await fixture.bundle.dbContext.query(
        `UPDATE code_sessions
            SET status = 'idle', active_run_id = NULL
          WHERE id = $1`,
        [created.childSessionId]
      );
      await fixture.orchestrator.onTurnTerminal(
        created.childSessionId,
        'done',
        'old-msg',
        'old-run'
      );
      run = (await fixture.orchestrator.listSubagents(fixture.parentId)).find(
        (item) => item.id === created.run.id
      );
      expect(run?.status).toBe('done');
      wakes = await fixture.bundle.dbContext.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM code_messages
          WHERE code_session_id = $1 AND client_msg_id LIKE 'subagent-wake:%'`,
        [fixture.parentId]
      );
      expect(wakes[0].count).toBe('1');
    } finally {
      await fixture.bundle.close();
    }
  });

  it('收件账本查无任务时级联结算子任务并唤醒等待中的父会话', async () => {
    const fixture = await createFixture();
    try {
      fixture.setOnline(true);
      const created = await createChild(fixture, 'receipt-missing-child', 'readonly');
      const db = fixture.bundle.dbContext;
      const childMessageId = `subagent-run:${created.run.id}`;
      await db.query(`UPDATE code_sessions SET status = 'waiting_subagent' WHERE id = $1`, [fixture.parentId]);
      await db.query(`UPDATE code_sessions SET status = 'interrupted_offline', dispatch_seq = 1,
        active_dispatch_seq = NULL, active_dispatch_client_msg_id = NULL, active_run_id = NULL,
        dispatch_stop_epoch = 1, dispatch_stop_ack_epoch = 1, recovery_status = 'none' WHERE id = $1`,
        [created.childSessionId]);
      await db.query(`INSERT INTO code_messages (code_session_id, sender_type, content, client_msg_id,
          dispatch_seq, dispatch_transport_state, dispatch_close_reason)
        VALUES ($1, 'owner', 'child prompt', $2, 1, 'invoked', 'interrupted')`, [created.childSessionId, childMessageId]);
      await db.query(`UPDATE code_subagent_runs SET status = 'running', started_at = NOW() WHERE id = $1`,
        [created.run.id]);

      await fixture.orchestrator.onSessionDispatchInterrupted(created.childSessionId);

      expect(await fixture.orchestrator.listSubagents(fixture.parentId)).toMatchObject([
        { id: created.run.id, status: 'interrupted_offline', errorReason: '本机没有该派发任务的接收记录' },
      ]);
      const parent = await db.query<{ status: string; wake_client_msg_id: string | null }>(
        `SELECT status, wake_client_msg_id FROM code_sessions WHERE id = $1`, [fixture.parentId]);
      expect(parent[0]).toMatchObject({ status: 'running', wake_client_msg_id: expect.stringMatching(/^subagent-wake:/) });
      expect(fixture.sent).toHaveLength(1);
      expect(fixture.sent[0]?.type).toBe('code.run_turn');
      expect(fixture.sent[0]?.payload.clientMsgId).toBe(parent[0]?.wake_client_msg_id);
    } finally {
      await fixture.bundle.close();
    }
  });

  it('R6/S-B11 达到上限取消的唤醒保持 canceled 且不复活', async () => {
    const fixture = await createFixture();
    try {
      fixture.setOnline(true);
      const created = await createChild(fixture, 'r6-canceled-wake', 'readonly');
      await fixture.orchestrator.dispatchReadyChildren(fixture.parentId);
      await fixture.bundle.dbContext.query(
        `UPDATE code_sessions SET status = 'waiting_subagent' WHERE id = $1`,
        [fixture.parentId]
      );
      await fixture.bundle.dbContext.query(
        `UPDATE code_subagent_runs
            SET status = 'done', result_summary = '已完成', awaited = TRUE,
                ended_at = NOW()
          WHERE id = $1`,
        [created.run.id]
      );
      await fixture.orchestrator.onQueueChanged(fixture.parentId);
      const wakeRows = await fixture.bundle.dbContext.query<{
        id: string;
        client_msg_id: string;
        status: string;
        attempts: number | string;
      }>(
        `SELECT id, client_msg_id, status, attempts FROM code_send_queue
          WHERE code_session_id = $1 AND client_msg_id LIKE 'subagent-wake:%'`,
        [fixture.parentId]
      );
      expect(wakeRows).toHaveLength(1);
      await fixture.bundle.dbContext.query(
        `UPDATE code_send_queue
            SET status = 'canceled', error = '排队任务派发超时，已取消',
                attempts = 3, lease_token = NULL
          WHERE id = $1`,
        [wakeRows[0]!.id]
      );
      await fixture.bundle.dbContext.query(
        `UPDATE code_subagent_runs SET awaited = TRUE WHERE id = $1`,
        [created.run.id]
      );
      fixture.setOnline(false);
      await fixture.orchestrator.onQueueChanged(fixture.parentId);
      const after = await fixture.bundle.dbContext.query<{
        status: string;
        attempts: number | string;
      }>(
        `SELECT status, attempts FROM code_send_queue WHERE id = $1`,
        [wakeRows[0]!.id]
      );
      expect(after[0].status).toBe('canceled');
      expect(Number(after[0].attempts)).toBe(3);
    } finally {
      await fixture.bundle.close();
    }
  });

  it('可写子任务 worktree 创建失败时回退主目录并继续派发', async () => {
    const fixture = await createFixture();
    try {
      fixture.setOnline(true);
      fixture.setWorktreeFail(true);
      const created = await createChild(fixture, 'wt-fail', 'approval');
      await fixture.bundle.dbContext.query(
        `UPDATE code_sessions SET status = 'waiting_subagent' WHERE id = $1`,
        [fixture.parentId]
      );
      const dispatched = await fixture.orchestrator.dispatchReadyChildren(
        fixture.parentId
      );
      expect(dispatched).toBe(1);
      const rows = await fixture.bundle.dbContext.query<{
        worktree_status: string;
        worktree_error: string | null;
      }>(
        `SELECT worktree_status, worktree_error FROM code_sessions WHERE id = $1`,
        [created.childSessionId]
      );
      expect(rows[0].worktree_status).toBe('failed');
      expect(rows[0].worktree_error).toContain('模拟 worktree 创建失败');
      const runTurn = fixture.sent.find(
        (item) => item.type === 'code.run_turn'
      );
      expect(String(runTurn?.payload.cwd)).not.toContain(
        'nbot-b21-worktrees'
      );
      const messages = await fixture.bundle.dbContext.query<{ content: string }>(
        `SELECT content FROM code_messages
          WHERE code_session_id = $1 AND sender_type = 'system'
            AND content LIKE '%回退主目录%'`,
        [created.childSessionId]
      );
      expect(messages).toHaveLength(1);
    } finally {
      await fixture.bundle.close();
    }
  });

  it('R5/S-B11 连续两批子任务各自唤醒一次且不复用送达标记', async () => {
    const fixture = await createFixture();
    try {
      fixture.setOnline(true);
      const first = await createChild(fixture, 'batch-1', 'readonly');
      await fixture.orchestrator.dispatchReadyChildren(fixture.parentId);
      await fixture.bundle.dbContext.query(
        `UPDATE code_sessions SET status = 'waiting_subagent' WHERE id = $1`,
        [fixture.parentId]
      );
      await completeChild(fixture, first.childSessionId, '第一批结果');
      const firstWakes = await fixture.bundle.dbContext.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM code_messages
          WHERE code_session_id = $1 AND client_msg_id LIKE 'subagent-wake:%'`,
        [fixture.parentId]
      );
      expect(firstWakes[0].count).toBe('1');

      await fixture.bundle.dbContext.query(
        `UPDATE code_sessions SET status = 'running' WHERE id = $1`,
        [fixture.parentId]
      );
      const second = await createChild(fixture, 'batch-2', 'readonly');
      await fixture.bundle.dbContext.query(
        `UPDATE code_sessions SET status = 'waiting_subagent' WHERE id = $1`,
        [fixture.parentId]
      );
      await fixture.orchestrator.dispatchReadyChildren(fixture.parentId);
      await completeChild(fixture, second.childSessionId, '第二批结果');
      const secondWakes = await fixture.bundle.dbContext.query<{
        count: string;
      }>(
        `SELECT COUNT(*)::text AS count FROM code_messages
          WHERE code_session_id = $1 AND client_msg_id LIKE 'subagent-wake:%'`,
        [fixture.parentId]
      );
      expect(secondWakes[0].count).toBe('2');
      // R6：第二批唤醒正文只能包含第二批结果，绝不复用第一批。
      const wakePrompts = fixture.sent
        .filter(
          (item) =>
            item.type === 'code.run_turn' &&
            String(item.payload.clientMsgId ?? '').startsWith(
              'subagent-wake:'
            )
        )
        .map((item) => String(item.payload.prompt ?? ''));
      const lastWake = wakePrompts.at(-1) ?? '';
      expect(lastWake).toContain('第二批结果');
      expect(lastWake).not.toContain('第一批结果');
    } finally {
      await fixture.bundle.close();
    }
  });

  it('R2/S-B10 30 分钟超时幂等结算并唤醒父会话', async () => {
    const fixture = await createFixture();
    try {
      fixture.setOnline(true);
      const created = await createChild(fixture, 'timeout-child', 'readonly');
      await fixture.orchestrator.dispatchReadyChildren(fixture.parentId);
      await fixture.bundle.dbContext.query(
        `UPDATE code_subagent_runs
            SET status = 'running', started_at = NOW() - INTERVAL '31 minutes'
          WHERE id = $1`,
        [created.run.id]
      );
      await fixture.bundle.dbContext.query(
        `UPDATE code_sessions SET status = 'waiting_subagent' WHERE id = $1`,
        [fixture.parentId]
      );
      const first = await fixture.orchestrator.expireTimedOutRuns();
      const second = await fixture.orchestrator.expireTimedOutRuns();
      expect(first).toBe(1);
      expect(second).toBe(0);
      const runs = await fixture.orchestrator.listSubagents(fixture.parentId);
      expect(runs.find((run) => run.id === created.run.id)).toMatchObject({
        status: 'timeout',
      });
      const notices = await fixture.bundle.dbContext.query<{ content: string }>(
        `SELECT content FROM code_messages
          WHERE code_session_id = $1 AND sender_type = 'system'
            AND content LIKE '%超时未完成%'`,
        [fixture.parentId]
      );
      expect(notices).toHaveLength(1);
    } finally {
      await fixture.bundle.close();
    }
  });

  it('R2/S-B11 单子取消后推进下一个排队子任务', async () => {
    const fixture = await createFixture();
    try {
      fixture.setOnline(true);
      const runs: Awaited<ReturnType<typeof createChild>>[] = [];
      for (const key of ['p1', 'p2', 'p3', 'p4']) {
        runs.push(await createChild(fixture, key, 'readonly'));
      }
      await fixture.orchestrator.dispatchReadyChildren(fixture.parentId);
      expect(fixture.sent.filter((item) => item.type === 'code.run_turn')).toHaveLength(3);
      const canceled = await fixture.orchestrator.cancelChildSession(
        runs[0].childSessionId
      );
      expect(canceled).toBe(true);
      const deadline = Date.now() + 5000;
      while (
        fixture.sent.filter((item) => item.type === 'code.run_turn').length < 4 &&
        Date.now() < deadline
      ) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      const sentAfter = fixture.sent.filter(
        (item) => item.type === 'code.run_turn'
      );
      expect(sentAfter).toHaveLength(4);
      const listed = await fixture.orchestrator.listSubagents(fixture.parentId);
      expect(listed.find((run) => run.id === runs[3].run.id)?.status).toBe(
        'running'
      );
    } finally {
      await fixture.bundle.close();
    }
  });

  it('R2/E-B09 取消发生在目录准备期间时绝不下发任务', async () => {
    const fixture = await createFixture();
    try {
      fixture.setOnline(true);
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      fixture.setWorktreeGate(gate);
      const created = await createChild(fixture, 'cancel-race', 'approval');
      await fixture.bundle.dbContext.query(
        `UPDATE code_sessions SET status = 'waiting_subagent' WHERE id = $1`,
        [fixture.parentId]
      );
      const dispatch = fixture.orchestrator.dispatchReadyChildren(
        fixture.parentId
      );
      const deadline = Date.now() + 5000;
      while (fixture.getWorktreeStarted() === 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(fixture.getWorktreeStarted()).toBe(1);
      expect(
        await fixture.orchestrator.cancelChildSession(created.childSessionId)
      ).toBe(true);
      release();
      await dispatch;
      expect(
        fixture.sent.some(
          (item) =>
            item.type === 'code.run_turn' &&
            item.payload.sessionId === created.childSessionId
        )
      ).toBe(false);
      const run = (
        await fixture.orchestrator.listSubagents(fixture.parentId)
      ).find((item) => item.id === created.run.id);
      expect(run?.status).toBe('canceled');
    } finally {
      await fixture.bundle.close();
    }
  });

  it('R2/S-B11 父唤醒失败后重启对账补发，不重复写汇总', async () => {
    const fixture = await createFixture();
    try {
      fixture.setOnline(true);
      const created = await createChild(fixture, 'wake-retry', 'readonly');
      await fixture.orchestrator.dispatchReadyChildren(fixture.parentId);
      await fixture.bundle.dbContext.query(
        `UPDATE code_sessions SET status = 'waiting_subagent' WHERE id = $1`,
        [fixture.parentId]
      );
      fixture.setOnline(false);
      await fixture.orchestrator.onTurnTerminal(created.childSessionId, 'done');
      const before = await fixture.bundle.dbContext.query<{
        wake_summary_written_at: Date | string | null;
        wake_delivered_at: Date | string | null;
      }>(
        `SELECT wake_summary_written_at, wake_delivered_at
           FROM code_sessions WHERE id = $1`,
        [fixture.parentId]
      );
      expect(before[0].wake_summary_written_at).toBeTruthy();
      expect(before[0].wake_delivered_at).toBeNull();

      fixture.setOnline(true);
      await fixture.orchestrator.reconcile();
      const after = await fixture.bundle.dbContext.query<{
        wake_delivered_at: Date | string | null;
      }>(
        `SELECT wake_delivered_at FROM code_sessions WHERE id = $1`,
        [fixture.parentId]
      );
      expect(after[0].wake_delivered_at).toBeTruthy();
      const summaries = await fixture.bundle.dbContext.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM code_messages
          WHERE code_session_id = $1 AND client_msg_id LIKE 'subagent-wake:%'`,
        [fixture.parentId]
      );
      expect(summaries[0].count).toBe('1');
    } finally {
      await fixture.bundle.close();
    }
  });

  it('R7 旧轮错误迟到不得取消新追问派出的孙任务', async () => {
    const fixture = await createFixture();
    try {
      fixture.setOnline(true);
      const child = await createChild(fixture, 'r7-stale-error', 'readonly');
      await fixture.orchestrator.dispatchReadyChildren(fixture.parentId);
      await fixture.bundle.dbContext.query(
        `UPDATE code_sessions
            SET status = 'running', active_run_id = 'new-follow-run'
          WHERE id = $1`,
        [child.childSessionId]
      );
      const grandChildId = randomUUID();
      await fixture.bundle.dbContext.query(
        `INSERT INTO code_sessions
           (id, project_id, agent_id, title, status, permission_mode,
            parent_session_id, root_session_id, relationship_to_parent, depth)
         VALUES ($1, $2, 'codex', '孙任务', 'running', 'readonly', $3, $3, 'subagent', 2)`,
        [grandChildId, fixture.projectId, child.childSessionId]
      );
      const grandRunId = randomUUID();
      await fixture.bundle.dbContext.query(
        `INSERT INTO code_subagent_runs
           (id, parent_session_id, child_session_id, title, prompt, status,
            permission_mode, writable, awaited, role, idempotency_key)
         VALUES ($1, $2, $3, '孙任务', '继续', 'running', 'readonly',
                 FALSE, TRUE, 'worker', $4)`,
        [grandRunId, child.childSessionId, grandChildId, `r7-grand-${grandRunId}`]
      );
      await fixture.orchestrator.onTurnTerminal(
        child.childSessionId,
        'error',
        'old-msg',
        'old-run'
      );
      const grand = await fixture.bundle.dbContext.query<{ status: string }>(
        `SELECT status FROM code_subagent_runs WHERE id = $1`,
        [grandRunId]
      );
      expect(grand[0].status).toBe('running');
      const childRun = (
        await fixture.orchestrator.listSubagents(fixture.parentId)
      ).find((item) => item.id === child.run.id);
      expect(childRun?.status).toBe('running');
    } finally {
      await fixture.bundle.close();
    }
  });

  it.each([false, true])('R8 调用发送后即使没有运行快照也保留取消输入（传输异常=%s）', async (sendFailed) => {
    const fixture = await createFixture();
    try {
      const child = await createChild(fixture, 'r7-cancel-atomic', 'readonly');
      fixture.setOnline(true);
      fixture.setSendFail(sendFailed);
      await fixture.orchestrator.dispatchReadyChildren(fixture.parentId);
      fixture.setSendFail(false);
      const before = await fixture.bundle.dbContext.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM code_messages
          WHERE code_session_id = $1 AND client_msg_id = $2`,
        [child.childSessionId, `subagent-run:${child.run.id}`]
      );
      expect(before[0].count).toBe('1');
      expect(await fixture.bundle.dbContext.query(
        'SELECT run_id FROM code_turn_runs WHERE code_session_id = $1',
        [child.childSessionId]
      )).toEqual([]);
      expect(
        await fixture.orchestrator.cancelChildSession(child.childSessionId)
      ).toBe(true);
      const run = await fixture.bundle.dbContext.query<{ status: string }>(
        `SELECT status FROM code_subagent_runs WHERE id = $1`,
        [child.run.id]
      );
      expect(run[0].status).toBe('canceled');
      const session = await fixture.bundle.dbContext.query<{ status: string }>(
        `SELECT status FROM code_sessions WHERE id = $1`,
        [child.childSessionId]
      );
      expect(session[0].status).toBe('aborted');
      const messages = await fixture.bundle.dbContext.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM code_messages
          WHERE code_session_id = $1 AND client_msg_id = $2`,
        [child.childSessionId, `subagent-run:${child.run.id}`]
      );
      expect(messages[0].count).toBe('1');
    } finally {
      await fixture.bundle.close();
    }
  });

  it('P-05 子任务预占提交后取消，旧轮不会发布或发帧', async () => {
    const fixture = await createFixture();
    try {
      fixture.setOnline(true);
      const child = await createChild(fixture, 'r7-cancel-after-activate', 'readonly');
      await fixture.bundle.dbContext.query(
        `UPDATE code_sessions SET status = 'waiting_subagent' WHERE id = $1`,
        [fixture.parentId]
      );
      const query = fixture.bundle.dbContext.query.bind(fixture.bundle.dbContext);
      let armed = true;
      const preparation = vi.spyOn(fixture.bundle.dbContext, 'query')
        .mockImplementation(async (sql, args) => {
          if (armed && sql.includes('COALESCE(NULLIF(s.worktree_path') && args?.[0] === child.childSessionId) {
            armed = false;
            await fixture.orchestrator.cancelChildSession(
              child.childSessionId
            );
          }
          return query(sql, args);
        });
      try {
        await fixture.orchestrator.dispatchReadyChildren(fixture.parentId);
      } finally {
        preparation.mockRestore();
      }
      expect(
        fixture.sent.some(
          (item) =>
            item.type === 'code.run_turn' &&
            item.payload.sessionId === child.childSessionId
        )
      ).toBe(false);
      const run = await fixture.bundle.dbContext.query<{ status: string }>(
        `SELECT status FROM code_subagent_runs WHERE id = $1`,
        [child.run.id]
      );
      expect(run[0].status).toBe('canceled');
      const session = await fixture.bundle.dbContext.query<{ status: string }>(
        `SELECT status FROM code_sessions WHERE id = $1`,
        [child.childSessionId]
      );
      expect(session[0].status).toBe('aborted');
      const messages = await fixture.bundle.dbContext.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM code_messages
          WHERE code_session_id = $1 AND client_msg_id = $2`,
        [child.childSessionId, `subagent-run:${child.run.id}`]
      );
      expect(messages[0].count).toBe('0');
    } finally {
      await fixture.bundle.close();
    }
  });

  it('P-05 父会话停止版本变化后，旧预占即使看见父会话空闲也不能发帧', async () => {
    const fixture = await createFixture();
    const db = fixture.bundle.dbContext;
    try {
      const child = await createChild(fixture, 'parent-stop-during-child-preparation', 'readonly');
      const query = db.query.bind(db);
      let paused = false;
      const preparation = vi.spyOn(db, 'query').mockImplementation(async (sql, args) => {
        if (!paused && sql.includes('COALESCE(NULLIF(s.worktree_path') && args?.[0] === child.childSessionId) {
          paused = true;
          await withCodeSessionDispatch(db, fixture.parentId, () => db.withTransaction(async (tx) => {
            await writeCodeDispatchStop(tx, fixture.parentId, true);
            await tx.query(`UPDATE code_sessions SET status = 'idle' WHERE id = $1`, [fixture.parentId]);
          }));
        }
        return query(sql, args);
      });
      try {
        fixture.setOnline(true);
        await fixture.orchestrator.dispatchReadyChildren(fixture.parentId);
      } finally {
        preparation.mockRestore();
      }
      expect(paused).toBe(true);
      expect(fixture.sent.filter(({ type }) => type === 'code.run_turn')).toHaveLength(0);
      expect(await fixture.orchestrator.listSubagents(fixture.parentId)).toMatchObject([{ id: child.run.id, status: 'queued' }]);
    } finally {
      await fixture.bundle.close();
    }
  });

  it('R7 发送前传输失败回退 queued，重连对账后自动补派', async () => {
    const fixture = await createFixture();
    try {
      const child = await createChild(fixture, 'r7-send-retry', 'readonly');
      await fixture.bundle.dbContext.query(
        `UPDATE code_sessions SET status = 'waiting_subagent' WHERE id = $1`,
        [fixture.parentId]
      );
      const originalTx = fixture.bundle.dbContext.withTransaction.bind(
        fixture.bundle.dbContext
      );
      const txSpy = vi.spyOn(fixture.bundle.dbContext, 'withTransaction')
        .mockImplementationOnce(async (fn) => {
          const result = await originalTx(fn);
          fixture.setOnline(false);
          return result;
        });
      fixture.setOnline(true);
      try {
        await fixture.orchestrator.dispatchReadyChildren(fixture.parentId);
      } finally {
        txSpy.mockRestore();
      }
      expect(
        fixture.sent.some(
          (item) =>
            item.type === 'code.run_turn' &&
            item.payload.sessionId === child.childSessionId
        )
      ).toBe(false);
      let run = await fixture.bundle.dbContext.query<{ status: string }>(
        `SELECT status FROM code_subagent_runs WHERE id = $1`,
        [child.run.id]
      );
      expect(run[0].status).toBe('queued');
      expect(await fixture.orchestrator.listSubagents(fixture.parentId)).toMatchObject([
        { id: child.run.id, errorReason: 'WORKER_OFFLINE_BEFORE_SEND' },
      ]);
      let session = await fixture.bundle.dbContext.query<{ status: string }>(
        `SELECT status FROM code_sessions WHERE id = $1`,
        [child.childSessionId]
      );
      expect(session[0].status).toBe('idle');
      let messages = await fixture.bundle.dbContext.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM code_messages
          WHERE code_session_id = $1 AND client_msg_id = $2`,
        [child.childSessionId, `subagent-run:${child.run.id}`]
      );
      // 首次门禁未调用传输也保留原输入行与派发身份，供后续补派复用冻结快照。
      expect(messages[0].count).toBe('1');
      expect(await fixture.bundle.dbContext.query(
        `SELECT dispatch_transport_state, dispatch_close_reason, dispatch_seq::text
           FROM code_messages WHERE code_session_id = $1 AND client_msg_id = $2`,
        [child.childSessionId, `subagent-run:${child.run.id}`]
      )).toEqual([{ dispatch_transport_state: 'not_called', dispatch_close_reason: null, dispatch_seq: '1' }]);

      fixture.setOnline(true);
      await fixture.orchestrator.reconcile();
      run = await fixture.bundle.dbContext.query<{ status: string }>(
        `SELECT status FROM code_subagent_runs WHERE id = $1`,
        [child.run.id]
      );
      expect(run[0].status).toBe('running');
      expect(await fixture.orchestrator.listSubagents(fixture.parentId)).toMatchObject([
        { id: child.run.id, errorReason: null },
      ]);
      session = await fixture.bundle.dbContext.query<{ status: string }>(
        `SELECT status FROM code_sessions WHERE id = $1`,
        [child.childSessionId]
      );
      expect(session[0].status).toBe('running');
      messages = await fixture.bundle.dbContext.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM code_messages
          WHERE code_session_id = $1 AND client_msg_id = $2`,
        [child.childSessionId, `subagent-run:${child.run.id}`]
      );
      expect(messages[0].count).toBe('1');
      expect(
        fixture.sent.some(
          (item) =>
            item.type === 'code.run_turn' &&
            item.payload.sessionId === child.childSessionId
        )
      ).toBe(true);

      // 模拟升级前已补派成功但仍带旧传输错误的记录。
      await fixture.bundle.dbContext.query(
        'UPDATE code_subagent_runs SET error_reason = $2 WHERE id = $1',
        [child.run.id, 'WORKER_OFFLINE_BEFORE_SEND']
      );
      await fixture.orchestrator.onTurnTerminal(child.childSessionId, 'done');
      expect(await fixture.orchestrator.listSubagents(fixture.parentId)).toMatchObject([
        { id: child.run.id, status: 'done', errorReason: null },
      ]);
    } finally {
      await fixture.bundle.close();
    }
  });
});
