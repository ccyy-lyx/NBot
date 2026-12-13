/**
 * R2：权限锁定、有效目录、worktree keep/cleanup 与归档删除防级联。
 */
import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { resolveSessionWorkdir } from '../src/services/codeTurnContext.js';

async function setup() {
  const bundle = await createApp({
    databaseUrl: 'pglite://memory',
    logger: false,
    masterKey: 'nbot-r2-routes-master-key-32bytes!',
    jwtSecret: 'nbot-r2-routes-jwt-secret-32bytes!',
    workerToken: 'nbot-r2-routes-worker-token-2026!',
  });
  const ownerRes = await bundle.app.inject({
    method: 'POST',
    url: '/api/v1/auth/setup-owner',
    payload: {
      username: `owner_r2_${Math.random().toString(36).slice(2, 8)}`,
      displayName: '主人',
      password: 'Password#2026',
    },
  });
  const auth = {
    authorization: `Bearer ${ownerRes.json().data.accessToken as string}`,
  };
  const nodeId = randomUUID();
  const projectId = randomUUID();
  await bundle.dbContext.query(
    `INSERT INTO worker_nodes (id, node_key, hostname, platform, online)
     VALUES ($1, 'primary-pc', 'test-pc', 'win32', TRUE)`,
    [nodeId]
  );
  await bundle.dbContext.query(
    `INSERT INTO authorized_projects (id, worker_node_id, name, abs_path)
     VALUES ($1, $2, 'demo', $3)`,
    [projectId, nodeId, `D:/r2/${projectId}`]
  );
  const hub = bundle.workerHub as unknown as {
    online: boolean;
    socket: { readyState: number; close: () => void; send: () => void } | null;
    callWorkerRpc: ReturnType<typeof vi.fn>;
  };
  hub.online = true;
  hub.socket = { readyState: 1, close: () => undefined, send: () => undefined };
  hub.callWorkerRpc = vi.fn(async (method: string) => {
    if (method === 'worktree.merge') {
      return {
        ok: true,
        merged: true,
        conflict: false,
        conflictFiles: [],
        mergeCommit: 'abc123',
      };
    }
    if (method === 'worktree.remove') {
      return { removed: true, kept: false, reasons: [] };
    }
    return { ok: true };
  });
  return { bundle, auth, nodeId, projectId, hub };
}

async function insertSession(
  bundle: Awaited<ReturnType<typeof setup>>['bundle'],
  projectId: string,
  input: {
    title: string;
    permission?: string;
    parentId?: string | null;
    status?: string;
    archivedAt?: Date | null;
    worktreePath?: string | null;
    worktreeStatus?: string;
    worktreeBasePath?: string | null;
  }
) {
  const id = randomUUID();
  await bundle.dbContext.query(
    `INSERT INTO code_sessions
       (id, project_id, agent_id, title, status, permission_mode,
        parent_session_id, root_session_id, relationship_to_parent, depth,
        archived_at, worktree_path, worktree_branch, worktree_base_ref,
        worktree_base_branch, worktree_base_path, worktree_status)
     VALUES ($1, $2, 'codex', $3, $4, $5, $6, $6, $7, $8, $9,
             $10, $11, $12, $13, $14, $15)`,
    [
      id,
      projectId,
      input.title,
      input.status ?? 'idle',
      input.permission ?? 'approval',
      input.parentId ?? null,
      input.parentId ? 'subagent' : null,
      input.parentId ? 1 : 0,
      input.archivedAt ?? null,
      input.worktreePath ?? null,
      input.worktreePath ? `nbot/${id.slice(0, 8)}` : null,
      input.worktreePath ? 'abc123' : null,
      input.worktreePath ? 'main' : null,
      input.worktreeBasePath ?? null,
      input.worktreeStatus ?? 'none',
    ]
  );
  return id;
}

async function insertRun(
  bundle: Awaited<ReturnType<typeof setup>>['bundle'],
  parentId: string,
  childId: string,
  role: 'worker' | 'reviewer',
  reviewOf: string | null = null
) {
  const id = randomUUID();
  await bundle.dbContext.query(
    `INSERT INTO code_subagent_runs
       (id, parent_session_id, child_session_id, title, prompt, status,
        permission_mode, writable, awaited, role, review_of_session_id, idempotency_key)
     VALUES ($1, $2, $3, 'R2', '任务', 'running', 'readonly', FALSE, TRUE, $4, $5, $6)`,
    [id, parentId, childId, role, reviewOf, `r2-${id}`]
  );
  return id;
}

describe('R2 子任务权限与目录', () => {
  it('reviewer 与子任务设置提权被拒，降权可保存', async () => {
    const { bundle, auth, projectId } = await setup();
    try {
      const parentId = await insertSession(bundle, projectId, {
        title: '父',
        permission: 'approval',
      });
      const reviewerId = await insertSession(bundle, projectId, {
        title: '审查',
        permission: 'readonly',
        parentId,
      });
      await insertRun(bundle, parentId, reviewerId, 'reviewer', parentId);
      const childId = await insertSession(bundle, projectId, {
        title: '子任务',
        permission: 'approval',
        parentId,
      });
      await insertRun(bundle, parentId, childId, 'worker');

      const reviewerUp = await bundle.app.inject({
        method: 'PATCH',
        url: `/api/v1/code/sessions/${reviewerId}/settings`,
        headers: auth,
        payload: { permissionMode: 'full' },
      });
      expect(reviewerUp.statusCode).toBe(409);
      expect(reviewerUp.json().error?.userMessage).toContain('只读');

      const childUp = await bundle.app.inject({
        method: 'PATCH',
        url: `/api/v1/code/sessions/${childId}/settings`,
        headers: auth,
        payload: { permissionMode: 'full' },
      });
      expect(childUp.statusCode).toBe(409);
      expect(childUp.json().error?.userMessage).toContain('父会话');

      const childDown = await bundle.app.inject({
        method: 'PATCH',
        url: `/api/v1/code/sessions/${childId}/settings`,
        headers: auth,
        payload: { permissionMode: 'readonly' },
      });
      expect(childDown.statusCode).toBe(200);
      const rows = await bundle.dbContext.query<{ permission_mode: string }>(
        `SELECT permission_mode FROM code_sessions WHERE id = $1`,
        [childId]
      );
      expect(rows[0].permission_mode).toBe('readonly');
    } finally {
      await bundle.close();
    }
  });

  it('追问继承父 worktree，reviewer 跟随审查目标，已清理 worktree 被跳过', async () => {
    const { bundle, projectId } = await setup();
    try {
      const parentId = await insertSession(bundle, projectId, {
        title: '父',
        worktreePath: 'D:/nbot-home/worktrees/parent',
        worktreeStatus: 'ready',
        worktreeBasePath: `D:/r2/${projectId}`,
      });
      const childId = await insertSession(bundle, projectId, {
        title: '子',
        parentId,
      });
      await expect(resolveSessionWorkdir(bundle.dbContext, childId)).resolves.toBe(
        'D:/nbot-home/worktrees/parent'
      );
      const reviewerId = await insertSession(bundle, projectId, {
        title: '审查',
        parentId,
        permission: 'readonly',
      });
      await insertRun(bundle, parentId, reviewerId, 'reviewer', childId);
      await expect(
        resolveSessionWorkdir(bundle.dbContext, reviewerId)
      ).resolves.toBe('D:/nbot-home/worktrees/parent');

      await bundle.dbContext.query(
        `UPDATE code_sessions SET worktree_status = 'removed' WHERE id = $1`,
        [parentId]
      );
      await expect(resolveSessionWorkdir(bundle.dbContext, childId)).resolves.toBe(
        `D:/r2/${projectId}`
      );
    } finally {
      await bundle.close();
    }
  });

  it('worktree keep 跳过合并自动清理；手动清理必须确认且活动占用时保留', async () => {
    const { bundle, auth, projectId, hub } = await setup();
    try {
      const sessionId = await insertSession(bundle, projectId, {
        title: '隔离',
        worktreePath: 'D:/nbot-home/worktrees/r2-keep',
        worktreeStatus: 'ready',
        worktreeBasePath: 'D:/nbot-home/worktrees/parent',
      });
      const keepRes = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/sessions/${sessionId}/worktree/keep`,
        headers: auth,
        payload: { keep: true },
      });
      expect(keepRes.statusCode).toBe(200);
      expect(keepRes.json().data).toMatchObject({ keep: true });
      const keepRow = await bundle.dbContext.query<{ worktree_keep: boolean }>(
        `SELECT worktree_keep FROM code_sessions WHERE id = $1`,
        [sessionId]
      );
      expect(keepRow[0].worktree_keep).toBe(true);

      const mergeRes = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/sessions/${sessionId}/worktree/merge`,
        headers: auth,
        payload: { confirm: true },
      });
      expect(mergeRes.statusCode).toBe(200);
      expect(mergeRes.json().data.cleanup).toMatchObject({
        removed: false,
        kept: true,
      });
      const mergeCall = hub.callWorkerRpc.mock.calls.find(
        ([method]) => method === 'worktree.merge'
      );
      expect(mergeCall?.[1]).toMatchObject({
        repoPath: 'D:/nbot-home/worktrees/parent',
        sessionId,
      });
      expect(
        hub.callWorkerRpc.mock.calls.some(
          ([method]) => method === 'worktree.remove'
        )
      ).toBe(false);

      const noConfirm = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/sessions/${sessionId}/worktree/cleanup`,
        headers: auth,
      });
      expect(noConfirm.statusCode).toBe(400);

      await bundle.dbContext.query(
        `INSERT INTO code_send_queue
           (code_session_id, client_msg_id, content, workflow_skill, position)
         VALUES ($1, 'r2-active', '仍在排队', 'auto', 1)`,
        [sessionId]
      );
      const busy = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/sessions/${sessionId}/worktree/cleanup`,
        headers: auth,
        payload: { confirmed: true },
      });
      expect(busy.statusCode).toBe(200);
      expect(busy.json().data).toMatchObject({ removed: false, kept: true });
      expect(busy.json().data.reasons.join('；')).toContain('排队');

      await bundle.dbContext.query(
        `DELETE FROM code_send_queue WHERE code_session_id = $1`,
        [sessionId]
      );
      const removed = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/sessions/${sessionId}/worktree/cleanup`,
        headers: auth,
        payload: { confirmed: true },
      });
      expect(removed.statusCode).toBe(200);
      expect(removed.json().data).toMatchObject({ removed: true });
    } finally {
      await bundle.close();
    }
  });

  it('合并失败保留原隔离目录，不把状态降为 failed', async () => {
    const { bundle, auth, projectId, hub } = await setup();
    try {
      const sessionId = await insertSession(bundle, projectId, {
        title: '合并失败',
        worktreePath: 'D:/nbot-home/worktrees/r2-merge-fail',
        worktreeStatus: 'ready',
        worktreeBasePath: `D:/r2/${projectId}`,
      });
      hub.callWorkerRpc = vi.fn(async (method: string) =>
        method === 'worktree.merge'
          ? {
              ok: false,
              merged: false,
              conflict: false,
              conflictFiles: [],
              error: '主项目有未提交改动',
            }
          : { ok: true }
      ) as unknown as typeof hub.callWorkerRpc;
      const res = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/sessions/${sessionId}/worktree/merge`,
        headers: auth,
        payload: { confirm: true },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().data.merged).toBe(false);
      const rows = await bundle.dbContext.query<{
        worktree_status: string;
        worktree_error: string | null;
      }>(
        `SELECT worktree_status, worktree_error FROM code_sessions WHERE id = $1`,
        [sessionId]
      );
      expect(rows[0].worktree_status).toBe('ready');
      expect(rows[0].worktree_error).toContain('未提交改动');
    } finally {
      await bundle.close();
    }
  });

  it('Worktree 路由在另一安装在线时返回 409', async () => {
    const { bundle, auth, projectId, nodeId, hub } = await setup();
    try {
      (hub as unknown as { nodeId: string }).nodeId = nodeId;
      const sessionId = await insertSession(bundle, projectId, {
        title: '归属',
        worktreePath: 'D:/nbot-home/worktrees/r2-owner',
        worktreeStatus: 'ready',
        worktreeBasePath: `D:/r2/${projectId}`,
      });
      const otherNodeId = randomUUID();
      await bundle.dbContext.query(
        `INSERT INTO worker_nodes (id, node_key, hostname, platform, online)
         VALUES ($1, 'other-pc', 'other-pc', 'linux', TRUE)`,
        [otherNodeId]
      );
      await bundle.dbContext.query(
        `UPDATE authorized_projects SET worker_node_id = $2 WHERE id = $1`,
        [projectId, otherNodeId]
      );
      const res = await bundle.app.inject({
        method: 'GET',
        url: `/api/v1/code/sessions/${sessionId}/worktree`,
        headers: auth,
      });
      expect(res.statusCode).toBe(409);
      expect(res.json().error?.userMessage).toContain('另一台安装');
    } finally {
      await bundle.close();
    }
  });

  it('GET worktree 迟到结果不覆盖清理中/已清理状态', async () => {
    const { bundle, auth, projectId, hub } = await setup();
    try {
      const sessionId = await insertSession(bundle, projectId, {
        title: '迟到回写',
        worktreePath: 'D:/nbot-home/worktrees/r2-race',
        worktreeStatus: 'ready',
        worktreeBasePath: `D:/r2/${projectId}`,
      });
      const deferred: { resolve?: (value: unknown) => void } = {};
      hub.callWorkerRpc = vi.fn(
        (method: string) =>
          method === 'worktree.status'
            ? new Promise((resolve) => {
                deferred.resolve = resolve;
              })
            : Promise.resolve({ ok: true })
      ) as unknown as typeof hub.callWorkerRpc;
      const getPromise = bundle.app.inject({
        method: 'GET',
        url: `/api/v1/code/sessions/${sessionId}/worktree`,
        headers: auth,
      });
      const deadline = Date.now() + 5000;
      while (!deferred.resolve && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(deferred.resolve).toBeTruthy();
      await bundle.dbContext.query(
        `UPDATE code_sessions SET worktree_status = 'creating' WHERE id = $1`,
        [sessionId]
      );
      await bundle.dbContext.query(
        `UPDATE code_sessions SET worktree_status = 'removed' WHERE id = $1`,
        [sessionId]
      );
      deferred.resolve?.({
        status: 'ready',
        dirtyFiles: [],
        unpushedCommits: 0,
        merged: false,
      });
      const res = await getPromise;
      expect(res.statusCode).toBe(200);
      expect(res.json().data.status).toBe('removed');
      const rows = await bundle.dbContext.query<{ worktree_status: string }>(
        `SELECT worktree_status FROM code_sessions WHERE id = $1`,
        [sessionId]
      );
      expect(rows[0].worktree_status).toBe('removed');
    } finally {
      await bundle.close();
    }
  });

  it('删除最后一条排队追问后立即重新结算子任务', async () => {
    const { bundle, auth, projectId } = await setup();
    try {
      const parentId = await insertSession(bundle, projectId, {
        title: '父',
        permission: 'approval',
      });
      const childId = await insertSession(bundle, projectId, {
        title: '子',
        permission: 'readonly',
        parentId,
      });
      await insertRun(bundle, parentId, childId, 'worker');
      const queue = await bundle.dbContext.query<{ id: string }>(
        `INSERT INTO code_send_queue
           (code_session_id, client_msg_id, content, workflow_skill, position)
         VALUES ($1, 'r2-follow-up', '追问', 'auto', 1)
         RETURNING id`,
        [childId]
      );
      const res = await bundle.app.inject({
        method: 'DELETE',
        url: `/api/v1/code/sessions/${childId}/send-queue/${queue[0].id}`,
        headers: auth,
      });
      expect(res.statusCode).toBe(200);
      const runs = await bundle.dbContext.query<{ status: string }>(
        `SELECT status FROM code_subagent_runs WHERE child_session_id = $1`,
        [childId]
      );
      expect(runs[0].status).toBe('done');
    } finally {
      await bundle.close();
    }
  });

  it('删除已归档父会话：未归档或运行中子会话一律拒绝，全部归档空闲才删除整棵子树', async () => {
    const { bundle, auth, projectId } = await setup();
    try {
      const parentId = await insertSession(bundle, projectId, {
        title: '父',
        archivedAt: new Date(),
      });
      const childId = await insertSession(bundle, projectId, {
        title: '子',
        parentId,
      });

      const blockedUnarchived = await bundle.app.inject({
        method: 'DELETE',
        url: `/api/v1/code/sessions/${parentId}`,
        headers: auth,
      });
      expect(blockedUnarchived.statusCode).toBe(409);
      expect(blockedUnarchived.json().error?.userMessage).toContain('未归档');

      await bundle.dbContext.query(
        `UPDATE code_sessions SET archived_at = NOW(), status = 'running' WHERE id = $1`,
        [childId]
      );
      const blockedRunning = await bundle.app.inject({
        method: 'DELETE',
        url: `/api/v1/code/sessions/${parentId}`,
        headers: auth,
      });
      expect(blockedRunning.statusCode).toBe(409);
      expect(blockedRunning.json().error?.userMessage).toContain('运行中');

      await bundle.dbContext.query(
        `UPDATE code_sessions SET status = 'idle' WHERE id = $1`,
        [childId]
      );
      const deleted = await bundle.app.inject({
        method: 'DELETE',
        url: `/api/v1/code/sessions/${parentId}`,
        headers: auth,
      });
      expect(deleted.statusCode).toBe(200);
      const rows = await bundle.dbContext.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM code_sessions
          WHERE id = ANY($1::uuid[])`,
        [[parentId, childId]]
      );
      expect(rows[0].count).toBe('0');
    } finally {
      await bundle.close();
    }
  });

  it('R6 自动清理成功后写回 removed，不卡在 creating', async () => {
    const { bundle, auth, projectId } = await setup();
    try {
      const sessionId = await insertSession(bundle, projectId, {
        title: '自动清理',
        worktreePath: 'D:/nbot-home/worktrees/r6-auto-remove',
        worktreeStatus: 'ready',
        worktreeBasePath: `D:/r2/${projectId}`,
      });
      const res = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/sessions/${sessionId}/worktree/merge`,
        headers: auth,
        payload: { confirm: true },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().data.cleanup).toMatchObject({ removed: true });
      const rows = await bundle.dbContext.query<{ worktree_status: string }>(
        `SELECT worktree_status FROM code_sessions WHERE id = $1`,
        [sessionId]
      );
      expect(rows[0].worktree_status).toBe('removed');
    } finally {
      await bundle.close();
    }
  });

  it('R6 自动清理前在线安装切换时跳过删除 RPC', async () => {
    const { bundle, auth, projectId, nodeId, hub } = await setup();
    try {
      (hub as unknown as { nodeId: string }).nodeId = nodeId;
      const sessionId = await insertSession(bundle, projectId, {
        title: '安装切换',
        worktreePath: 'D:/nbot-home/worktrees/r6-install-switch',
        worktreeStatus: 'ready',
        worktreeBasePath: `D:/r2/${projectId}`,
      });
      const otherNodeId = randomUUID();
      hub.callWorkerRpc = vi.fn(async (method: string) => {
        if (method === 'worktree.merge') {
          (hub as unknown as { nodeId: string }).nodeId = otherNodeId;
          return {
            ok: true,
            merged: true,
            conflict: false,
            conflictFiles: [],
            mergeCommit: 'abc123',
          };
        }
        return { removed: true, kept: false, reasons: [] };
      }) as unknown as typeof hub.callWorkerRpc;
      const res = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/sessions/${sessionId}/worktree/merge`,
        headers: auth,
        payload: { confirm: true },
      });
      expect(res.statusCode).toBe(200);
      expect(
        hub.callWorkerRpc.mock.calls.some(
          ([method]) => method === 'worktree.remove'
        )
      ).toBe(false);
      expect(res.json().data.cleanup.reasons.join('；')).toContain('切换');
      const rows = await bundle.dbContext.query<{ worktree_status: string }>(
        `SELECT worktree_status FROM code_sessions WHERE id = $1`,
        [sessionId]
      );
      expect(rows[0].worktree_status).not.toBe('removed');
    } finally {
      await bundle.close();
    }
  });

  it('R6 合并 RPC 超时保留 ready 并继续使用原隔离目录', async () => {
    const { bundle, auth, projectId, hub } = await setup();
    try {
      const worktreePath = 'D:/nbot-home/worktrees/r6-merge-timeout';
      const sessionId = await insertSession(bundle, projectId, {
        title: '合并超时',
        worktreePath,
        worktreeStatus: 'ready',
        worktreeBasePath: `D:/r2/${projectId}`,
      });
      hub.callWorkerRpc = vi.fn(async () => {
        throw new Error('模拟合并 RPC 超时');
      }) as unknown as typeof hub.callWorkerRpc;
      const res = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/sessions/${sessionId}/worktree/merge`,
        headers: auth,
        payload: { confirm: true },
      });
      expect(res.statusCode).toBe(502);
      const rows = await bundle.dbContext.query<{
        worktree_status: string;
        worktree_error: string | null;
      }>(
        `SELECT worktree_status, worktree_error FROM code_sessions WHERE id = $1`,
        [sessionId]
      );
      expect(rows[0].worktree_status).toBe('ready');
      expect(rows[0].worktree_error).toContain('模拟合并 RPC 超时');
      expect(await resolveSessionWorkdir(bundle.dbContext, sessionId)).toBe(
        worktreePath
      );
    } finally {
      await bundle.close();
    }
  });

  it('R6 已清理的隔离目录再次合并返回 409 且不复活', async () => {
    const { bundle, auth, projectId } = await setup();
    try {
      const sessionId = await insertSession(bundle, projectId, {
        title: '已清理',
        worktreePath: 'D:/nbot-home/worktrees/r6-removed',
        worktreeStatus: 'removed',
        worktreeBasePath: `D:/r2/${projectId}`,
      });
      const res = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/sessions/${sessionId}/worktree/merge`,
        headers: auth,
        payload: { confirm: true },
      });
      expect(res.statusCode).toBe(409);
      expect(res.json().error?.userMessage).toContain('有效隔离目录');
      const rows = await bundle.dbContext.query<{ worktree_status: string }>(
        `SELECT worktree_status FROM code_sessions WHERE id = $1`,
        [sessionId]
      );
      expect(rows[0].worktree_status).toBe('removed');
    } finally {
      await bundle.close();
    }
  });

  it('R7 未取得清理权的并发合并不得覆写 creating 状态', async () => {
    const { bundle, auth, projectId, hub } = await setup();
    try {
      const worktreePath = 'D:/nbot-home/worktrees/r7-concurrent-merge';
      const sessionId = await insertSession(bundle, projectId, {
        title: '并发合并',
        worktreePath,
        worktreeStatus: 'ready',
        worktreeBasePath: `D:/r2/${projectId}`,
      });
      let mergeCalls = 0;
      let releaseMerge1: () => void = () => undefined;
      let releaseMerge2: () => void = () => undefined;
      const merge1Gate = new Promise<void>((resolve) => {
        releaseMerge1 = resolve;
      });
      const merge2Gate = new Promise<void>((resolve) => {
        releaseMerge2 = resolve;
      });
      let removeStartedResolve: () => void = () => undefined;
      const removeStarted = new Promise<void>((resolve) => {
        removeStartedResolve = resolve;
      });
      let releaseRemove: () => void = () => undefined;
      const removeGate = new Promise<void>((resolve) => {
        releaseRemove = resolve;
      });
      hub.callWorkerRpc = vi.fn(async (method: string) => {
        if (method === 'worktree.merge') {
          mergeCalls += 1;
          if (mergeCalls === 1) await merge2Gate;
          else if (mergeCalls === 2) await merge1Gate;
          return {
            ok: true,
            merged: true,
            conflict: false,
            conflictFiles: [],
            mergeCommit: 'abc123',
          };
        }
        if (method === 'worktree.remove') {
          removeStartedResolve();
          await removeGate;
          return { removed: true, kept: false, reasons: [] };
        }
        return { ok: true };
      }) as unknown as typeof hub.callWorkerRpc;

      let cleanupHeldResolve: () => void = () => undefined;
      const cleanupHeld = new Promise<void>((resolve) => {
        cleanupHeldResolve = resolve;
      });
      let releaseCleanup: () => void = () => undefined;
      const cleanupGate = new Promise<void>((resolve) => {
        releaseCleanup = resolve;
      });
      let holdFirstCleanup = true;
      const originalTx = bundle.dbContext.withTransaction.bind(bundle.dbContext);
      const txSpy = vi
        .spyOn(bundle.dbContext, 'withTransaction')
        .mockImplementation(async (fn) => {
          if (holdFirstCleanup) {
            holdFirstCleanup = false;
            cleanupHeldResolve();
            await cleanupGate;
          }
          return originalTx(fn);
        });

      const postMerge = () =>
        bundle.app.inject({
          method: 'POST',
          url: `/api/v1/code/sessions/${sessionId}/worktree/merge`,
          headers: auth,
          payload: { confirm: true },
        });
      try {
        const first = postMerge();
        const second = postMerge();
        const deadline = Date.now() + 5000;
        while (mergeCalls < 2 && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        expect(mergeCalls).toBe(2);
        // 第二请求先完成合并并进入（被挂起的）自动清理事务。
        releaseMerge1();
        await cleanupHeld;
        // 第一请求随后取得 creating 清理权并等待删除 RPC。
        releaseMerge2();
        await removeStarted;
        releaseCleanup();
        const secondRes = await second;
        expect(secondRes.statusCode).toBe(200);
        const mid = await bundle.dbContext.query<{ worktree_status: string }>(
          `SELECT worktree_status FROM code_sessions WHERE id = $1`,
          [sessionId]
        );
        expect(mid[0].worktree_status).toBe('creating');
        releaseRemove();
        const firstRes = await first;
        expect(firstRes.statusCode).toBe(200);
        expect(firstRes.json().data.cleanup).toMatchObject({ removed: true });
        const after = await bundle.dbContext.query<{ worktree_status: string }>(
          `SELECT worktree_status FROM code_sessions WHERE id = $1`,
          [sessionId]
        );
        expect(after[0].worktree_status).toBe('removed');
        expect(await resolveSessionWorkdir(bundle.dbContext, sessionId)).toBe(
          `D:/r2/${projectId}`
        );
      } finally {
        txSpy.mockRestore();
        releaseMerge1();
        releaseMerge2();
        releaseCleanup();
        releaseRemove();
      }
    } finally {
      await bundle.close();
    }
  });

  it('R6 直接发送在锁内复核 creating 并返回 409', async () => {
    const { bundle, auth, projectId } = await setup();
    try {
      const sessionId = await insertSession(bundle, projectId, {
        title: '清理中发送',
        worktreePath: 'D:/nbot-home/worktrees/r6-send-creating',
        worktreeStatus: 'ready',
        worktreeBasePath: `D:/r2/${projectId}`,
      });
      // 在预检读取之后、路由开启事务之前注入 creating，验证锁内复核。
      const originalTx = bundle.dbContext.withTransaction.bind(bundle.dbContext);
      const txSpy = vi
        .spyOn(bundle.dbContext, 'withTransaction')
        .mockImplementationOnce(async (fn) => {
          await bundle.dbContext.query(
            `UPDATE code_sessions SET worktree_status = 'creating' WHERE id = $1`,
            [sessionId]
          );
          return originalTx(fn);
        });
      try {
        const res = await bundle.app.inject({
          method: 'POST',
          url: `/api/v1/code/sessions/${sessionId}/messages`,
          headers: auth,
          payload: { content: '清理期间发送', clientMsgId: `r6-send-${randomUUID()}` },
        });
        expect(res.statusCode).toBe(409);
        expect(res.json().error?.userMessage).toContain('隔离目录');
      } finally {
        txSpy.mockRestore();
      }
    } finally {
      await bundle.close();
    }
  });
});
