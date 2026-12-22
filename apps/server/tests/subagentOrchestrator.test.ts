import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import {
  CodeSendDispatcher,
  type CodeSendDispatcherDeps,
} from '../src/services/codeSendDispatcher.js';
import { withCodeSessionDispatch, writeCodeDispatchStop } from '../src/services/codeDispatchState.js';
import {
  SubagentOrchestrator,
  parseReviewerVerdict,
  type SubagentOrchestratorDeps,
} from '../src/services/subagentOrchestrator.js';

interface Fixture {
  bundle: Awaited<ReturnType<typeof createApp>>;
  orchestrator: SubagentOrchestrator;
  workerHub: SubagentOrchestratorDeps['workerHub'];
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
  createDispatcher(
    overrides?: Partial<Pick<
      CodeSendDispatcherDeps,
      'onDispatchInterrupted' | 'interruptConcurrency' | 'interruptQueueLimit' | 'logger'
    >>
  ): CodeSendDispatcher;
  createOrchestrator(): SubagentOrchestrator;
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
  const clientHub = {
    broadcastToRole: (_role: 'owner', type: string, payload: unknown) => {
      broadcasts.push({ type, payload: payload as Record<string, unknown> });
    },
  };
  const logger = { warn: () => undefined, error: () => undefined };
  const requestDispatch = async (sessionId: string) => {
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
  };
  const createOrchestrator = () =>
    new SubagentOrchestrator({
      db: bundle.dbContext,
      workerHub,
      clientHub,
      logger,
      requestDispatch,
    });
  const orchestrator = createOrchestrator();
  const createDispatcher: Fixture['createDispatcher'] = (overrides = {}) =>
    new CodeSendDispatcher({
      db: bundle.dbContext,
      workerHub,
      clientHub,
      logger,
      onDispatchInterrupted: async (sessionId, clientMsgId) => {
        await orchestrator.onSessionDispatchInterrupted(sessionId, clientMsgId);
      },
      ...overrides,
    });

  return {
    bundle,
    orchestrator,
    workerHub,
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
    createDispatcher,
    createOrchestrator,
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

/**
 * 复现直发预占超期封口：精确输入封为 receipt_expired/interrupted、子会话置中断并待恢复、
 * 父会话置等待汇总（与 codeSendDispatcher.reconcileDirectReservations 的落库一致）。
 */
async function expireChildReceipt(
  fixture: Fixture,
  childSessionId: string,
  runId: string,
  options: { externalSessionRef?: string; recoveryStatus?: string } = {}
) {
  const db = fixture.bundle.dbContext;
  await db.query(
    `UPDATE code_messages SET dispatch_close_reason = 'interrupted', dispatch_transport_state = 'receipt_expired',
        dispatch_reservation_id = NULL, dispatch_changed_at = NOW()
      WHERE code_session_id = $1 AND client_msg_id = $2`,
    [childSessionId, `subagent-run:${runId}`]
  );
  await db.query(
    `UPDATE code_sessions SET status = 'interrupted_offline', active_dispatch_seq = NULL,
        active_dispatch_client_msg_id = NULL, active_run_id = NULL,
        legacy_dispatch_fenced_at = COALESCE(legacy_dispatch_fenced_at, NOW()),
        recovery_batch = recovery_batch + 1, recovery_status = $3,
        external_session_ref = COALESCE($2, external_session_ref), updated_at = NOW()
      WHERE id = $1`,
    [childSessionId, options.externalSessionRef ?? null, options.recoveryStatus ?? 'pending']
  );
  await db.query(
    `UPDATE code_sessions SET status = 'waiting_subagent', updated_at = NOW() WHERE id = $1`,
    [fixture.parentId]
  );
}

/** 向子会话插入未决追问（queued 或已领取未回执的 sending）。 */
async function insertChildFollowup(
  fixture: Fixture,
  childSessionId: string,
  clientMsgId: string,
  status: 'queued' | 'sending'
) {
  await fixture.bundle.dbContext.query(
    `INSERT INTO code_send_queue
       (code_session_id, client_msg_id, content, workflow_skill, position, status, attempts, last_attempt_at)
     VALUES ($1, $2, '补充检查测试', 'auto', 1, $3, $4, $5)`,
    [childSessionId, clientMsgId, status, status === 'sending' ? 1 : 0, status === 'sending' ? new Date() : null]
  );
}

/** 独立会话的一条超期直发预占，供扫描不阻塞与队列有界测试使用。 */
async function seedExpiredDirectReservation(fixture: Fixture, clientMsgId: string) {
  const db = fixture.bundle.dbContext;
  const sessionId = randomUUID();
  await db.query(
    `INSERT INTO code_sessions (id, project_id, agent_id, title, status, permission_mode, runtime_kind)
     VALUES ($1, $2, 'codex', $3, 'running', 'approval', 'acp')`,
    [sessionId, fixture.projectId, `直发-${clientMsgId}`]
  );
  await db.query(
    `UPDATE code_sessions SET dispatch_seq = 1, active_dispatch_seq = 1,
        active_dispatch_client_msg_id = $2, updated_at = NOW() WHERE id = $1`,
    [sessionId, clientMsgId]
  );
  await db.query(
    `INSERT INTO code_messages (code_session_id, sender_type, content, client_msg_id,
        dispatch_seq, dispatch_stop_epoch, dispatch_transport_state, dispatch_changed_at)
     VALUES ($1, 'owner', '直发输入', $2, 1, 0, 'invoked', NOW() - INTERVAL '10 minutes')`,
    [sessionId, clientMsgId]
  );
  return { sessionId, clientMsgId };
}

async function readParentWakeState(fixture: Fixture) {
  const db = fixture.bundle.dbContext;
  const [session] = await db.query<{ status: string; wake_client_msg_id: string | null }>(
    `SELECT status, wake_client_msg_id FROM code_sessions WHERE id = $1`,
    [fixture.parentId]
  );
  const notices = await db.query<{ client_msg_id: string | null; content: string }>(
    `SELECT client_msg_id, content FROM code_messages
      WHERE code_session_id = $1 AND sender_type = 'system' AND client_msg_id LIKE 'subagent-notice:%'`,
    [fixture.parentId]
  );
  const wakeMessages = await db.query<{ client_msg_id: string; content: string }>(
    `SELECT client_msg_id, content FROM code_messages
      WHERE code_session_id = $1 AND client_msg_id LIKE 'subagent-wake:%'`,
    [fixture.parentId]
  );
  const wakeQueue = await db.query<{ client_msg_id: string }>(
    `SELECT client_msg_id FROM code_send_queue
      WHERE code_session_id = $1 AND client_msg_id LIKE 'subagent-wake:%'`,
    [fixture.parentId]
  );
  return { session, notices, wakeMessages, wakeQueue };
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

  it.each(['queued', 'sending'] as const)(
    'R8-BIZ-1 接收超期子会话仍有 %s 追问时保留 awaited 与过期证据，不提前汇总父会话，追问结清后幂等收口',
    async (followStatus) => {
      const fixture = await createFixture();
      try {
        fixture.setOnline(true);
        const child = await createChild(fixture, `biz1-follow-${followStatus}`, 'readonly');
        await fixture.orchestrator.dispatchReadyChildren(fixture.parentId);
        expect(await fixture.orchestrator.listSubagents(fixture.parentId)).toMatchObject([
          { id: child.run.id, status: 'running' },
        ]);
        await insertChildFollowup(fixture, child.childSessionId, `follow-${followStatus}`, followStatus);
        await expireChildReceipt(fixture, child.childSessionId, child.run.id);
        const inputSql = `SELECT client_msg_id, dispatch_seq::text AS dispatch_seq,
            dispatch_stop_epoch::text AS dispatch_stop_epoch, dispatch_transport_state, dispatch_close_reason
          FROM code_messages WHERE code_session_id = $1 AND client_msg_id = $2`;
        const inputBefore = await fixture.bundle.dbContext.query(
          inputSql, [child.childSessionId, `subagent-run:${child.run.id}`]
        );

        await fixture.orchestrator.onSessionDispatchInterrupted(
          child.childSessionId, `subagent-run:${child.run.id}`
        );

        // 子队列仍有未决追问：run 保持运行与 awaited，过期证据可重放，父会话不被唤醒。
        expect(await fixture.orchestrator.listSubagents(fixture.parentId)).toMatchObject([
          { id: child.run.id, status: 'running', awaited: true },
        ]);
        let wake = await readParentWakeState(fixture);
        expect(wake.session).toEqual({ status: 'waiting_subagent', wake_client_msg_id: null });
        expect(wake.notices).toEqual([]);
        expect(wake.wakeMessages).toEqual([]);
        expect(wake.wakeQueue).toEqual([]);
        expect(fixture.sent.filter(
          (item) => item.type === 'code.run_turn' && item.payload.sessionId === fixture.parentId
        )).toHaveLength(0);

        // 迟到终态不能把未知执行标成已完成：仍保持运行并等待追问结清。
        const lateRunId = randomUUID();
        const [lateMessage] = await fixture.bundle.dbContext.query<{ id: string }>(
          `INSERT INTO code_messages (code_session_id, sender_type, content)
           VALUES ($1, 'agent', '迟到的结果') RETURNING id`,
          [child.childSessionId]
        );
        await fixture.bundle.dbContext.query(
          `INSERT INTO code_turn_runs (code_session_id, worker_node_id, run_id, client_msg_id,
             dispatch_seq, status, terminal_seq, terminal_message_id, ended_at)
           VALUES ($1, $2, $3, $4, 1, 'done', 1, $5, NOW())`,
          [child.childSessionId, fixture.nodeId, lateRunId, `subagent-run:${child.run.id}`, lateMessage.id]
        );
        await fixture.orchestrator.onTurnTerminal(
          child.childSessionId, 'done', `subagent-run:${child.run.id}`, lateRunId, '1'
        );
        expect(await fixture.orchestrator.listSubagents(fixture.parentId)).toMatchObject([
          { id: child.run.id, status: 'running', awaited: true },
        ]);
        wake = await readParentWakeState(fixture);
        expect(wake.notices).toEqual([]);
        expect(wake.wakeMessages).toEqual([]);

        // 追问结清后经队列复查幂等收口并唤醒父会话。
        await fixture.bundle.dbContext.query(
          `UPDATE code_send_queue SET status = 'canceled', error = '用户取消', updated_at = NOW()
            WHERE code_session_id = $1 AND client_msg_id = $2`,
          [child.childSessionId, `follow-${followStatus}`]
        );
        await fixture.orchestrator.onQueueChanged(child.childSessionId);
        expect(await fixture.orchestrator.listSubagents(fixture.parentId)).toMatchObject([
          {
            id: child.run.id,
            status: 'interrupted_offline',
            errorReason: '接收对账已到期，子任务执行结果未知',
            awaited: false,
          },
        ]);
        wake = await readParentWakeState(fixture);
        expect(wake.session.wake_client_msg_id).toMatch(/^subagent-wake:/);
        expect(wake.notices).toHaveLength(1);
        expect(wake.notices[0]?.content).toContain('接收对账已到期，子任务执行结果未知');
        expect(wake.wakeMessages).toHaveLength(1);
        expect(wake.wakeQueue).toHaveLength(1);
        expect(fixture.sent.filter(
          (item) => item.type === 'code.run_turn' && item.payload.sessionId === fixture.parentId
        )).toHaveLength(1);
        expect(await fixture.bundle.dbContext.query(
          inputSql, [child.childSessionId, `subagent-run:${child.run.id}`]
        )).toEqual(inputBefore);

        // 重复回调与重复定时对账幂等：通知、唤醒消息与队列各只保留一份。
        await fixture.orchestrator.onSessionDispatchInterrupted(
          child.childSessionId, `subagent-run:${child.run.id}`
        );
        await fixture.orchestrator.reconcileDispatches();
        await fixture.orchestrator.reconcileDispatches();
        wake = await readParentWakeState(fixture);
        expect(wake.notices).toHaveLength(1);
        expect(wake.wakeMessages).toHaveLength(1);
        expect(wake.wakeQueue).toHaveLength(1);
        expect(fixture.sent.filter(
          (item) => item.type === 'code.run_turn' && item.payload.sessionId === fixture.parentId
        )).toHaveLength(1);
      } finally {
        await fixture.bundle.close();
      }
    }
  );

  it('R8-BIZ-1 接收超期子会话有活动后代未终结时不提前汇总，后代终结后幂等收口', async () => {
    const fixture = await createFixture();
    try {
      fixture.setOnline(true);
      const child = await createChild(fixture, 'biz1-grandchild', 'readonly');
      await fixture.orchestrator.dispatchReadyChildren(fixture.parentId);
      const grandchild = await fixture.orchestrator.createDelegatedTask({
        parentSessionId: child.childSessionId,
        prompt: '孙任务',
        title: '孙任务',
        permissionMode: 'readonly',
        idempotencyKey: 'biz1-grandchild-run',
      });
      await vi.waitFor(async () => {
        const rows = await fixture.orchestrator.listSubagents(child.childSessionId);
        expect(rows.find((run) => run.id === grandchild.run.id)?.status).toMatch(/queued|running/);
      });
      await expireChildReceipt(fixture, child.childSessionId, child.run.id);
      await fixture.orchestrator.onSessionDispatchInterrupted(
        child.childSessionId, `subagent-run:${child.run.id}`
      );
      expect(await fixture.orchestrator.listSubagents(fixture.parentId)).toMatchObject([
        { id: child.run.id, status: 'running', awaited: true },
      ]);
      let wake = await readParentWakeState(fixture);
      expect(wake.session).toEqual({ status: 'waiting_subagent', wake_client_msg_id: null });
      expect(wake.notices).toEqual([]);
      expect(wake.wakeMessages).toEqual([]);

      await fixture.bundle.dbContext.query(
        `UPDATE code_subagent_runs SET status = 'done', result_summary = '孙任务完成',
            ended_at = NOW(), updated_at = NOW() WHERE id = $1`,
        [grandchild.run.id]
      );
      await fixture.orchestrator.onQueueChanged(child.childSessionId);
      expect(await fixture.orchestrator.listSubagents(fixture.parentId)).toMatchObject([
        {
          id: child.run.id,
          status: 'interrupted_offline',
          errorReason: '接收对账已到期，子任务执行结果未知',
        },
      ]);
      wake = await readParentWakeState(fixture);
      expect(wake.session.wake_client_msg_id).toMatch(/^subagent-wake:/);
      expect(wake.notices).toHaveLength(1);
      expect(wake.wakeMessages).toHaveLength(1);
    } finally {
      await fixture.bundle.close();
    }
  });

  it.each(['recovered', 'reset_required'] as const)(
    'R8-BIZ-1 可恢复子会话处于恢复门禁时不提前汇总，恢复或放弃后幂等收口（%s）',
    async (resolution) => {
      const fixture = await createFixture();
      try {
        fixture.setOnline(true);
        const child = await createChild(fixture, `biz1-recovery-${resolution}`, 'readonly');
        await fixture.orchestrator.dispatchReadyChildren(fixture.parentId);
        await expireChildReceipt(fixture, child.childSessionId, child.run.id, {
          externalSessionRef: 'native-child-ref',
        });
        await fixture.orchestrator.onSessionDispatchInterrupted(
          child.childSessionId, `subagent-run:${child.run.id}`
        );
        expect(await fixture.orchestrator.listSubagents(fixture.parentId)).toMatchObject([
          { id: child.run.id, status: 'running', awaited: true },
        ]);
        let wake = await readParentWakeState(fixture);
        expect(wake.session).toEqual({ status: 'waiting_subagent', wake_client_msg_id: null });
        expect(wake.notices).toEqual([]);
        expect(wake.wakeMessages).toEqual([]);

        // 定时对账重试仍被恢复门禁挡住，不提前改 run 也不汇总。
        await fixture.orchestrator.reconcileDispatches();
        expect(await fixture.orchestrator.listSubagents(fixture.parentId)).toMatchObject([
          { id: child.run.id, status: 'running', awaited: true },
        ]);

        if (resolution === 'recovered') {
          await fixture.bundle.dbContext.query(
            `UPDATE code_sessions SET recovery_status = 'recovered', status = 'idle', updated_at = NOW()
              WHERE id = $1`,
            [child.childSessionId]
          );
        } else {
          await fixture.bundle.dbContext.query(
            `UPDATE code_sessions SET recovery_status = 'reset_required', updated_at = NOW() WHERE id = $1`,
            [child.childSessionId]
          );
        }
        // onRecovered 以 onQueueChanged 通知编排器恢复完成；放弃恢复由定时对账补偿。
        if (resolution === 'recovered') {
          await fixture.orchestrator.onQueueChanged(child.childSessionId);
        } else {
          await fixture.orchestrator.reconcileDispatches();
        }
        expect(await fixture.orchestrator.listSubagents(fixture.parentId)).toMatchObject([
          {
            id: child.run.id,
            status: 'interrupted_offline',
            errorReason: '接收对账已到期，子任务执行结果未知',
          },
        ]);
        wake = await readParentWakeState(fixture);
        expect(wake.session.wake_client_msg_id).toMatch(/^subagent-wake:/);
        expect(wake.notices).toHaveLength(1);
        expect(wake.wakeMessages).toHaveLength(1);
      } finally {
        await fixture.bundle.close();
      }
    }
  );

  it('R8-BIZ-1 接收超期后重启对账按原消息收口，重复回调与迟到终态不重复汇总', async () => {
    const fixture = await createFixture();
    try {
      fixture.setOnline(true);
      const child = await createChild(fixture, 'biz1-restart', 'readonly');
      await fixture.orchestrator.dispatchReadyChildren(fixture.parentId);
      await insertChildFollowup(fixture, child.childSessionId, 'restart-follow', 'queued');
      await expireChildReceipt(fixture, child.childSessionId, child.run.id);
      await fixture.orchestrator.onSessionDispatchInterrupted(
        child.childSessionId, `subagent-run:${child.run.id}`
      );
      expect(await fixture.orchestrator.listSubagents(fixture.parentId)).toMatchObject([
        { id: child.run.id, status: 'running', awaited: true },
      ]);
      const inputSql = `SELECT client_msg_id, dispatch_seq::text AS dispatch_seq,
          dispatch_stop_epoch::text AS dispatch_stop_epoch, dispatch_transport_state, dispatch_close_reason
        FROM code_messages WHERE code_session_id = $1 AND client_msg_id = $2`;
      const inputBefore = await fixture.bundle.dbContext.query(
        inputSql, [child.childSessionId, `subagent-run:${child.run.id}`]
      );

      // 模拟重启：进程内状态清空后由全新编排实例执行启动对账。
      await fixture.bundle.dbContext.query(
        `UPDATE code_send_queue SET status = 'canceled', error = '重启前已取消', updated_at = NOW()
          WHERE code_session_id = $1 AND client_msg_id = 'restart-follow'`,
        [child.childSessionId]
      );
      const restarted = fixture.createOrchestrator();
      await restarted.reconcileDispatches();
      await restarted.reconcileDispatches();
      expect(await restarted.listSubagents(fixture.parentId)).toMatchObject([
        {
          id: child.run.id,
          status: 'interrupted_offline',
          errorReason: '接收对账已到期，子任务执行结果未知',
          awaited: false,
        },
      ]);
      let wake = await readParentWakeState(fixture);
      expect(wake.session.wake_client_msg_id).toMatch(/^subagent-wake:/);
      expect(wake.notices).toHaveLength(1);
      expect(wake.wakeMessages).toHaveLength(1);
      expect(wake.wakeQueue).toHaveLength(1);
      expect(await fixture.bundle.dbContext.query(
        inputSql, [child.childSessionId, `subagent-run:${child.run.id}`]
      )).toEqual(inputBefore);

      // 重复回调与迟到终态幂等：不重新打开已收口 run，也不重复通知或唤醒。
      await fixture.orchestrator.onSessionDispatchInterrupted(
        child.childSessionId, `subagent-run:${child.run.id}`
      );
      const lateRunId = randomUUID();
      const [lateMessage] = await fixture.bundle.dbContext.query<{ id: string }>(
        `INSERT INTO code_messages (code_session_id, sender_type, content)
         VALUES ($1, 'agent', '迟到终态') RETURNING id`,
        [child.childSessionId]
      );
      await fixture.bundle.dbContext.query(
        `INSERT INTO code_turn_runs (code_session_id, worker_node_id, run_id, client_msg_id,
           dispatch_seq, status, terminal_seq, terminal_message_id, ended_at)
         VALUES ($1, $2, $3, $4, 1, 'done', 1, $5, NOW())`,
        [child.childSessionId, fixture.nodeId, lateRunId, `subagent-run:${child.run.id}`, lateMessage.id]
      );
      await restarted.onTurnTerminal(
        child.childSessionId, 'done', `subagent-run:${child.run.id}`, lateRunId, '1'
      );
      wake = await readParentWakeState(fixture);
      expect(wake.notices).toHaveLength(1);
      expect(wake.wakeMessages).toHaveLength(1);
      expect(wake.wakeQueue).toHaveLength(1);
      expect(await restarted.listSubagents(fixture.parentId)).toMatchObject([
        {
          id: child.run.id,
          status: 'interrupted_offline',
          errorReason: '接收对账已到期，子任务执行结果未知',
        },
      ]);
    } finally {
      await fixture.bundle.close();
    }
  });

  it('R8-ENG-7 父锁被慢 worktree 准备占用时，过期结算不阻塞租约扫描且继续扫描其他会话', async () => {
    const fixture = await createFixture();
    let releaseWorktree: () => void = () => undefined;
    let slowDispatch: Promise<number> | null = null;
    let sweepPromise: Promise<unknown> | null = null;
    let dispatcher: CodeSendDispatcher | null = null;
    try {
      fixture.setOnline(true);
      const expired = await createChild(fixture, 'eng7-expired', 'readonly');
      const writable = await createChild(fixture, 'eng7-writable', 'approval');
      // 可写子任务需要父会话不在运行中才启动；派发它时父锁会在 worktree 准备（最长 45 秒）期间保持占用。
      await fixture.bundle.dbContext.query(
        `UPDATE code_sessions SET status = 'idle', updated_at = NOW() WHERE id = $1`,
        [fixture.parentId]
      );
      const worktreeGate = new Promise<void>((resolve) => {
        releaseWorktree = resolve;
      });
      fixture.setWorktreeGate(worktreeGate);
      slowDispatch = fixture.orchestrator.dispatchReadyChildren(fixture.parentId);
      await vi.waitFor(() => expect(fixture.getWorktreeStarted()).toBe(1));

      const other = await seedExpiredDirectReservation(fixture, 'eng7-other');
      await fixture.bundle.dbContext.query(
        `UPDATE code_messages SET dispatch_changed_at = NOW() - INTERVAL '10 minutes'
          WHERE code_session_id = $1 AND client_msg_id = $2`,
        [expired.childSessionId, `subagent-run:${expired.run.id}`]
      );
      await fixture.bundle.dbContext.query(
        `UPDATE code_sessions SET status = 'waiting_subagent', updated_at = NOW() WHERE id = $1`,
        [fixture.parentId]
      );
      dispatcher = fixture.createDispatcher();
      sweepPromise = dispatcher.reconcileSweep(Date.now());
      const swept = await Promise.race([
        sweepPromise.then(() => 'swept' as const),
        new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 1500)),
      ]);
      expect(swept).toBe('swept');

      // 同一次扫描里两条超期直发预占都已封口，证明扫描没有被父锁拖住并继续处理了其他会话。
      const sealed = await fixture.bundle.dbContext.query<{
        code_session_id: string;
        dispatch_transport_state: string;
        dispatch_close_reason: string;
      }>(
        `SELECT code_session_id, dispatch_transport_state, dispatch_close_reason FROM code_messages
          WHERE (code_session_id = $1 AND client_msg_id = $2)
             OR (code_session_id = $3 AND client_msg_id = $4)`,
        [expired.childSessionId, `subagent-run:${expired.run.id}`, other.sessionId, other.clientMsgId]
      );
      expect(sealed).toHaveLength(2);
      expect(sealed.every((row) =>
        row.dispatch_transport_state === 'receipt_expired' && row.dispatch_close_reason === 'interrupted'
      )).toBe(true);

      // 后台结算已落库 run 结果，但仍停在父锁内等待，父会话尚未被提前唤醒。
      await vi.waitFor(async () => {
        expect(await fixture.orchestrator.listSubagents(fixture.parentId)).toContainEqual(
          expect.objectContaining({ id: expired.run.id, status: 'interrupted_offline' })
        );
      });
      let wake = await readParentWakeState(fixture);
      expect(wake.wakeMessages).toHaveLength(0);

      releaseWorktree();
      await slowDispatch;
      await dispatcher.drainPendingSettlements();
      wake = await readParentWakeState(fixture);
      // 可写子任务仍在运行，父会话等待整批完成后再汇总。
      expect(wake.wakeMessages).toHaveLength(0);

      await completeChild(fixture, writable.childSessionId, '可写子任务完成');
      wake = await readParentWakeState(fixture);
      expect(wake.session.wake_client_msg_id).toMatch(/^subagent-wake:/);
      expect(wake.wakeMessages).toHaveLength(1);
      expect(wake.wakeMessages[0]?.content).toContain('接收对账已到期，子任务执行结果未知');
      expect(wake.wakeMessages[0]?.content).toContain('可写子任务完成');
      expect(await fixture.orchestrator.listSubagents(fixture.parentId)).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: expired.run.id, status: 'interrupted_offline', awaited: false }),
        expect.objectContaining({ id: writable.run.id, status: 'done', awaited: false }),
      ]));
    } finally {
      releaseWorktree();
      await Promise.allSettled([slowDispatch ?? Promise.resolve(), sweepPromise ?? Promise.resolve()]);
      if (dispatcher) await dispatcher.drainPendingSettlements().catch(() => undefined);
      await fixture.bundle.close();
    }
  });

  it('R8-ENG-7 超期结算队列有界去重、并发受限，失败保留证据并记录日志', async () => {
    const fixture = await createFixture();
    try {
      fixture.setOnline(true);
      const seeds = await Promise.all([
        seedExpiredDirectReservation(fixture, 'bounded-1'),
        seedExpiredDirectReservation(fixture, 'bounded-2'),
        seedExpiredDirectReservation(fixture, 'bounded-3'),
        seedExpiredDirectReservation(fixture, 'bounded-4'),
      ]);
      let releaseGate: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });
      const calls: Array<{ sessionId: string; clientMsgId: string }> = [];
      let active = 0;
      let peak = 0;
      let invocation = 0;
      const warnings: Array<{ message?: string }> = [];
      const dispatcher = fixture.createDispatcher({
        interruptConcurrency: 1,
        interruptQueueLimit: 2,
        logger: {
          warn: (_obj, message) => warnings.push({ message }),
          error: () => undefined,
        },
        onDispatchInterrupted: async (sessionId, clientMsgId) => {
          invocation += 1;
          calls.push({ sessionId, clientMsgId });
          active += 1;
          peak = Math.max(peak, active);
          try {
            await gate;
            if (invocation > 1) throw new Error('模拟结算失败');
          } finally {
            active -= 1;
          }
        },
      });
      const sweepResult = await Promise.race([
        dispatcher.reconcileSweep(Date.now()).then(() => 'swept' as const),
        new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 1500)),
      ]);
      try {
        expect(sweepResult).toBe('swept');
        await vi.waitFor(() => expect(calls).toHaveLength(1));
        // 并发 1 时仅一条在途；队列上限 2 排入两条，第四条超限不登记但数据库封口证据保留。
        expect(warnings.some((entry) => entry.message?.includes('直发超期结算队列已满'))).toBe(true);
        const inFlight = calls[0]!;
        const internals = dispatcher as unknown as {
          enqueueDispatchInterrupted(sessionId: string, clientMsgId: string): void;
        };
        internals.enqueueDispatchInterrupted(inFlight.sessionId, inFlight.clientMsgId);

        releaseGate();
        await dispatcher.drainPendingSettlements();
        expect(peak).toBe(1);
        expect(calls).toHaveLength(3);
        expect(new Set(calls.map((call) => call.sessionId)).size).toBe(3);
        expect(warnings.filter((entry) => entry.message?.includes('直发超期结算失败'))).toHaveLength(2);
        const sealed = await fixture.bundle.dbContext.query<{ count: string }>(
          `SELECT COUNT(*)::text AS count FROM code_messages
            WHERE code_session_id = ANY($1::uuid[]) AND dispatch_transport_state = 'receipt_expired'`,
          [seeds.map((seed) => seed.sessionId)]
        );
        expect(sealed[0]?.count).toBe('4');
      } finally {
        releaseGate();
        const drain = (dispatcher as unknown as { drainPendingSettlements?: () => Promise<void> })
          .drainPendingSettlements;
        await Promise.resolve(drain?.call(dispatcher)).catch(() => undefined);
      }
    } finally {
      await fixture.bundle.close();
    }
  });

  it('R8-ENG-7 关闭时安全中止未开始的超期结算，pauseAndDrain 有序排空在途任务', async () => {
    const fixture = await createFixture();
    try {
      fixture.setOnline(true);
      const seeds = await Promise.all([
        seedExpiredDirectReservation(fixture, 'close-1'),
        seedExpiredDirectReservation(fixture, 'close-2'),
        seedExpiredDirectReservation(fixture, 'close-3'),
      ]);
      let releaseGate: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });
      const calls: string[] = [];
      const warnings: Array<{ message?: string }> = [];
      const dispatcher = fixture.createDispatcher({
        interruptConcurrency: 1,
        logger: {
          warn: (_obj, message) => warnings.push({ message }),
          error: () => undefined,
        },
        onDispatchInterrupted: async (_sessionId, clientMsgId) => {
          calls.push(clientMsgId);
          await gate;
        },
      });
      const sweepPromise = dispatcher.reconcileSweep(Date.now());
      try {
        const swept = await Promise.race([
          sweepPromise.then(() => 'swept' as const),
          new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 1500)),
        ]);
        expect(swept).toBe('swept');
        await vi.waitFor(() => expect(calls).toHaveLength(1));
        let drained = false;
        const draining = dispatcher.pauseAndDrain().then(() => {
          drained = true;
        });
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(drained).toBe(false);

        // 关闭时安全中止尚未开始的排队任务；在途任务随排空收尾，错误照常记录。
        dispatcher.stop();
        dispatcher.stop();
        releaseGate();
        await draining;
        expect(drained).toBe(true);
        expect(calls).toHaveLength(1);
        expect(warnings.some((entry) => entry.message?.includes('关闭时中止未开始的直发超期结算'))).toBe(true);
        expect(warnings.some((entry) => entry.message?.includes('直发超期结算失败'))).toBe(false);
        const sealed = await fixture.bundle.dbContext.query<{ count: string }>(
          `SELECT COUNT(*)::text AS count FROM code_messages
            WHERE code_session_id = ANY($1::uuid[]) AND dispatch_transport_state = 'receipt_expired'`,
          [seeds.map((seed) => seed.sessionId)]
        );
        expect(sealed[0]?.count).toBe('3');
      } finally {
        releaseGate();
        await sweepPromise.catch(() => undefined);
        const drain = (dispatcher as unknown as { drainPendingSettlements?: () => Promise<void> })
          .drainPendingSettlements;
        await Promise.resolve(drain?.call(dispatcher)).catch(() => undefined);
      }
    } finally {
      await fixture.bundle.close();
    }
  });
});
