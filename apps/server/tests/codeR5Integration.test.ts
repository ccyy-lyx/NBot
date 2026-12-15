/**
 * R5 真实拼接：子任务追问 → 队列派发 → Worker 回执/终态 → 父汇总；agy 三种终态收口。
 */
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import type { DbContext, DbTx } from '../src/db/index.js';

interface HubInternals {
  nodeId: string | null;
  receiptStoreId: string | null;
  online: boolean;
  socket: {
    readyState: number;
    close: () => void;
    send: (raw: string) => void;
  } | null;
  handleQueueAck(payload: Record<string, unknown>): Promise<void>;
  handleCodeStream(payload: Record<string, unknown>): Promise<void>;
  reconcileWorkerConnection(socket: NonNullable<HubInternals['socket']>): Promise<void>;
}

async function setup(loggerStream?: PassThrough) {
  const bundle = await createApp({
    databaseUrl: 'pglite://memory',
    logger: Boolean(loggerStream),
    loggerStream,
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
  hub.receiptStoreId = randomUUID();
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
  // 测试 Worker 从实际收到的运行帧回显身份，既有 runId 始终沿用首次对应的输入。
  const runs = new Map<string, Record<string, unknown>>();
  const echoIdentity = (payload: Record<string, unknown>) => {
    const key = `${String(payload.sessionId)}:${String(payload.runId)}`;
    const known = runs.get(key);
    const delivered = [...sent].reverse().find(({ type, payload: frame }) => type === 'code.run_turn' &&
      frame.sessionId === payload.sessionId && (!payload.clientMsgId || frame.clientMsgId === payload.clientMsgId));
    const identity = known ?? delivered?.payload;
    if (!identity) return payload;
    if (!known) runs.set(key, identity);
    return { clientMsgId: identity.clientMsgId, dispatchSeq: identity.dispatchSeq,
      receiptStoreId: identity.receiptStoreId, leaseToken: identity.leaseToken, ...payload };
  };
  const stream = hub.handleCodeStream.bind(hub);
  hub.handleCodeStream = async (payload) => {
    await stream(echoIdentity(payload));
    if (bundle.workerHub.hooks.onTurnTerminal && ['done', 'error'].includes(String(payload.kind))) {
      await waitFor(async () => {
        const pending = await bundle.dbContext.query(`SELECT id FROM code_turn_runs
          WHERE code_session_id = $1 AND run_id = $2 AND terminal_seq IS NOT NULL AND terminal_processed_at IS NULL`,
        [payload.sessionId, payload.runId]);
        return pending.length === 0;
      });
    }
  };
  const ack = hub.handleQueueAck.bind(hub);
  hub.handleQueueAck = (payload) => ack(echoIdentity(payload));
  return { bundle, auth, nodeId, projectId, parentId, hub, sent };
}

async function publishFixture(db: DbContext, sessionId: string, clientMsgId: string, seq: number, runId: string | null = null) {
  await db.query(`INSERT INTO code_messages (code_session_id, sender_type, content, client_msg_id, dispatch_seq,
      dispatch_transport_state, dispatch_run_id, dispatch_stop_epoch)
    VALUES ($1, 'owner', 'fixture input', $2, $3, 'invoked', $4, 0)
    ON CONFLICT (code_session_id, client_msg_id) WHERE client_msg_id IS NOT NULL DO UPDATE
      SET dispatch_seq = $3, dispatch_transport_state = 'invoked', dispatch_run_id = $4, dispatch_stop_epoch = 0`,
  [sessionId, clientMsgId, seq, runId]);
  await db.query(`UPDATE code_sessions SET status = 'running', dispatch_seq = $3, active_dispatch_seq = $3,
    active_dispatch_client_msg_id = $2, active_run_id = $4 WHERE id = $1`, [sessionId, clientMsgId, seq, runId]);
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
  it('R8 逐值查询按一个 ID 返回含逗号的取消项', async () => {
    const { bundle, auth, parentId } = await setup();
    const url = `/api/v1/code/sessions/${parentId}/send-queue`;
    try {
      const queued = await bundle.app.inject({
        method: 'POST', url, headers: auth,
        payload: { content: '含逗号的任务', clientMsgId: 'review,fixture' },
      });
      expect(queued.statusCode).toBe(201);
      await bundle.dbContext.query(
        `UPDATE code_send_queue SET status = 'canceled', error = '任务已取消'
          WHERE code_session_id = $1 AND client_msg_id = 'review,fixture'`, [parentId]
      );
      const query = await bundle.app.inject({
        method: 'GET', url: `${url}?clientMsgId=review%2Cfixture&clientMsgId=%20review%2Cfixture%20&clientMsgIds=a,b`,
        headers: auth,
      });
      expect(query.statusCode).toBe(200);
      expect(query.json().data).toEqual({
        items: [], statuses: { 'review,fixture': { status: 'canceled', error: '任务已取消' },
          a: { status: 'not_found' }, b: { status: 'not_found' } },
      });
      const fifty = Array.from({ length: 50 }, (_, index) => `id-${index}`).join(',');
      for (const invalid of ['%20', '%00', 'a'.repeat(65), `extra&clientMsgIds=${fifty}`]) {
        const response = await bundle.app.inject({ method: 'GET', url: `${url}?clientMsgId=${invalid}`, headers: auth });
        expect(response.statusCode).toBe(400);
      }
    } finally {
      await bundle.close();
    }
  });

  it('R8 GET 队列只读区分五种持久状态，并保留原活动列表', async () => {
    const { bundle, auth, parentId, projectId, sent } = await setup();
    const dispatch = vi.spyOn(bundle.codeSendDispatcher, 'dispatchNext');
    try {
      const otherSessionId = randomUUID();
      await bundle.dbContext.query(
        `INSERT INTO code_sessions (id, project_id, agent_id, title)
         VALUES ($1, $2, 'codex', '另一会话')`, [otherSessionId, projectId]
      );
      await bundle.dbContext.query(
        `INSERT INTO code_send_queue (code_session_id, client_msg_id, content, workflow_skill, position, status, error, last_error)
         VALUES ($1, 'queued-input', '排队', 'auto', 2, 'queued', NULL, NULL),
                ($1, 'sending-input', '在途', 'auto', 1, 'sending', NULL, NULL),
                ($1, 'sent-input', '送达', 'auto', 3, 'sent', NULL, NULL),
                ($1, 'canceled-input', '取消', 'auto', 4, 'canceled', '已取消', '历史重试原因'),
                ($1, 'canceled-fallback', '取消', 'auto', 5, 'canceled', NULL, '重试耗尽'),
                ($1, 'canceled-no-error', '取消', 'auto', 6, 'canceled', NULL, NULL),
                ($2, 'other-input', '其他会话', 'auto', 1, 'sent', NULL, NULL)`, [parentId, otherSessionId]
      );
      await bundle.dbContext.query(
        `INSERT INTO code_messages (code_session_id, client_msg_id, sender_type, content)
         VALUES ($1, 'message-only', 'owner', '仅已写入消息')`, [parentId]
      );
      const url = `/api/v1/code/sessions/${parentId}/send-queue`;
      const legacy = await bundle.app.inject({ method: 'GET', url, headers: auth });
      expect(legacy.statusCode).toBe(200);
      const { items } = legacy.json().data;
      expect(legacy.json().data).toEqual({ items });
      expect(items).toMatchObject([
        { clientMsgId: 'sending-input', status: 'sending' },
        { clientMsgId: 'queued-input', status: 'queued' },
      ]);
      const lookup = await bundle.app.inject({
        method: 'GET', headers: auth,
        url: `${url}?clientMsgIds=queued-input,sending-input,sent-input&clientMsgIds=canceled-input,canceled-fallback,canceled-no-error,message-only,other-input,__proto__&clientMsgIds=queued-input`,
      });
      expect(lookup.statusCode).toBe(200);
      expect(lookup.json().data).toEqual({
        items,
        statuses: {
          'queued-input': { status: 'queued' },
          'sending-input': { status: 'sending' },
          'sent-input': { status: 'sent' },
          'canceled-input': { status: 'canceled', error: '已取消' },
          'canceled-fallback': { status: 'canceled', error: '重试耗尽' },
          'canceled-no-error': { status: 'canceled', error: null },
          'message-only': { status: 'not_found' },
          'other-input': { status: 'not_found' },
          ['__proto__']: { status: 'not_found' },
        },
      });
      expect(dispatch).not.toHaveBeenCalled();
      expect(sent).toEqual([]);
    } finally {
      dispatch.mockRestore();
      await bundle.close();
    }
  });

  it('R8 GET 队列按去重后的标识数量和发送契约校验查询', async () => {
    const { bundle, auth, parentId } = await setup();
    try {
      const url = `/api/v1/code/sessions/${parentId}/send-queue`;
      const query = (ids: string) => bundle.app.inject({
        method: 'GET', url: `${url}?clientMsgIds=${encodeURIComponent(ids)}`, headers: auth,
      });
      const ids = ['a'.repeat(64), ...Array.from({ length: 49 }, (_, i) => `lookup-${i}`)];
      const accepted = await query(`${ids.join(',')}, ${ids[0]} `);
      expect(accepted.statusCode).toBe(200);
      expect(Object.keys(accepted.json().data.statuses)).toEqual(ids);
      for (const invalid of [`${ids.join(',')},overflow`, 'a'.repeat(65), '', 'valid,  ', 'invalid\u0000id']) {
        expect((await query(invalid)).statusCode).toBe(400);
      }
    } finally {
      await bundle.close();
    }
  });

  it('R8 DELETE 队列只删 queued，返回其他四种权威结果并保留终态行', async () => {
    const { bundle, auth, parentId } = await setup();
    const queueChanged = vi.spyOn(bundle.subagentOrchestrator, 'onQueueChanged');
    try {
      const rows = await bundle.dbContext.query<{ id: string; status: string }>(
        `INSERT INTO code_send_queue (code_session_id, client_msg_id, content, workflow_skill, position, status, last_error)
         VALUES ($1, 'delete-queued', '排队', 'auto', 1, 'queued', NULL),
                ($1, 'keep-sending', '在途', 'auto', 2, 'sending', NULL),
                ($1, 'keep-sent', '送达', 'auto', 3, 'sent', NULL),
                ($1, 'keep-canceled', '取消', 'auto', 4, 'canceled', '取消原因')
         RETURNING id, status`, [parentId]
      );
      const url = `/api/v1/code/sessions/${parentId}/send-queue`;
      const missingId = randomUUID();
      for (const { id, status } of [...rows, { id: missingId, status: 'not_found' }]) {
        const result = await bundle.app.inject({ method: 'DELETE', url: `${url}/${id}`, headers: auth });
        expect(result.statusCode).toBe(200);
        expect(result.json().data).toEqual(status === 'queued'
          ? { deletedId: id, deleted: true, status: 'deleted' }
          : { deletedId: id, deleted: false, status, error: status === 'canceled' ? '取消原因' : null });
      }
      expect(queueChanged).toHaveBeenCalledExactlyOnceWith(parentId);
      expect(await bundle.dbContext.query(
        'SELECT id, status FROM code_send_queue WHERE code_session_id = $1 ORDER BY position', [parentId]
      )).toEqual(rows.filter(({ status }) => status !== 'queued'));
    } finally {
      queueChanged.mockRestore();
      await bundle.close();
    }
  });

  it('R8 三轮追问失败级联取消首轮孙任务并唤醒根会话', async () => {
    const { bundle, auth, parentId, hub, sent } = await setup();
    const broadcast = vi.spyOn(bundle.clientHub, 'broadcastToRole');
    try {
      const child = await bundle.subagentOrchestrator.createDelegatedTask({
        parentSessionId: parentId, prompt: '子任务', permissionMode: 'readonly', idempotencyKey: 'r8-r3-child',
      });
      await bundle.subagentOrchestrator.dispatchReadyChildren(parentId);
      await hub.handleCodeStream({
        sessionId: child.childSessionId, eventId: 'r8-r3-first-start',
        runId: 'r8-r3-first', kind: 'text', content: '首轮开始',
      });
      const grandchild = await bundle.subagentOrchestrator.createDelegatedTask({
        parentSessionId: child.childSessionId, parentRunId: 'r8-r3-first',
        prompt: '首轮孙任务', permissionMode: 'readonly', idempotencyKey: 'r8-r3-grandchild',
      });
      await bundle.subagentOrchestrator.dispatchReadyChildren(child.childSessionId);
      expect(await bundle.subagentOrchestrator.listSubagents(child.childSessionId))
        .toMatchObject([{ id: grandchild.run.id, status: 'running', parentRunId: 'r8-r3-first' }]);
      const grandchildQueue = await bundle.app.inject({
        method: 'POST', url: `/api/v1/code/sessions/${grandchild.childSessionId}/send-queue`,
        headers: auth, payload: { content: '孙任务尚未派发的追问', clientMsgId: 'r8-r3-grandchild-follow' },
      });
      expect(grandchildQueue.statusCode).toBe(201);
      const queued = await bundle.app.inject({
        method: 'POST', url: `/api/v1/code/sessions/${child.childSessionId}/send-queue`,
        headers: auth, payload: { content: '后续追问', clientMsgId: 'r8-r3-follow' },
      });
      expect(queued.statusCode).toBe(201);
      await bundle.dbContext.query("UPDATE code_sessions SET status = 'waiting_subagent' WHERE id = $1", [parentId]);
      await hub.handleCodeStream({
        sessionId: child.childSessionId, eventId: 'r8-r3-first-done', runId: 'r8-r3-first', kind: 'done',
      });
      const follow = await waitFor(() => sent.find(({ type, payload }) =>
        type === 'code.run_turn' && payload.clientMsgId === 'r8-r3-follow'));
      expect(follow.payload.leaseToken).toEqual(expect.any(String));
      await hub.handleQueueAck({
        sessionId: child.childSessionId, clientMsgId: 'r8-r3-follow',
        runId: 'r8-r3-second', leaseToken: follow.payload.leaseToken,
      });
      expect(await bundle.subagentOrchestrator.listSubagents(child.childSessionId))
        .toMatchObject([{ id: grandchild.run.id, status: 'running' }]);
      // 等真实终态回调跑完，避免靠后台轮询猜测编排是否已收口。
      const settled = vi.fn(bundle.workerHub.hooks.onTurnTerminal!);
      bundle.workerHub.hooks.onTurnTerminal = settled;
      await hub.handleCodeStream({
        sessionId: child.childSessionId, clientMsgId: 'r8-r3-follow', eventId: 'r8-r3-follow-failed',
        runId: 'r8-r3-second', kind: 'error', content: '追问失败',
      });
      expect(settled).toHaveBeenCalledOnce();
      await settled.mock.results[0]?.value;
      expect(await bundle.subagentOrchestrator.listSubagents(child.childSessionId))
        .toMatchObject([{ id: grandchild.run.id, status: 'canceled' }]);
      expect(sent).toContainEqual({ type: 'code.abort_session', payload: {
        sessionId: grandchild.childSessionId, stopEpoch: '1',
      } });
      const [canceled] = await bundle.dbContext.query<{ id: string; status: string; error: string }>(
        'SELECT id, status, error FROM code_send_queue WHERE code_session_id = $1', [grandchild.childSessionId]
      );
      expect(canceled).toMatchObject({ status: 'canceled', error: '父会话已停止' });
      expect(broadcast).toHaveBeenCalledWith('owner', 'code.queue.updated', expect.objectContaining({
        sessionId: grandchild.childSessionId, itemId: canceled.id, clientMsgId: 'r8-r3-grandchild-follow',
        status: 'canceled', error: canceled.error,
      }));
      await bundle.codeSendDispatcher.reconcileSweep();
      expect(sent.some(({ payload }) => payload.clientMsgId === 'r8-r3-grandchild-follow')).toBe(false);
      expect(await bundle.subagentOrchestrator.listSubagents(parentId))
        .toMatchObject([{ id: child.run.id, status: 'failed', errorReason: '追问失败' }]);
      const wakeFrames = sent.filter(({ type, payload }) => type === 'code.run_turn' && payload.sessionId === parentId);
      expect(wakeFrames).toHaveLength(1);
      expect(wakeFrames[0].payload.prompt).toEqual(expect.stringContaining('追问失败'));
    } finally {
      await bundle.close();
    }
  });

  it('R8 旧轮无快照，新轮恢复后迟到首帧只结清送达', async () => {
    const { bundle, auth, parentId, hub, sent } = await setup();
    const url = `/api/v1/code/sessions/${parentId}`;
    try {
      const db = bundle.dbContext;
      await db.query("UPDATE code_sessions SET status = 'idle' WHERE id = $1", [parentId]);
      expect((await bundle.app.inject({
        method: 'POST', url: `${url}/send-queue`, headers: auth,
        payload: { content: '旧轮', clientMsgId: 'queued-old' },
      })).statusCode).toBe(201);
      expect(await db.query('SELECT run_id FROM code_turn_runs WHERE code_session_id = $1', [parentId])).toEqual([]);
      // 直发可以替换旧轮，独立保留旧队列尚未确认的送达记录。
      expect((await bundle.app.inject({
        method: 'POST', url: `${url}/messages`, headers: auth,
        payload: { content: '新轮', clientMsgId: 'direct-new' },
      })).statusCode).toBe(201);
      await hub.handleCodeStream({ sessionId: parentId, clientMsgId: 'direct-new', runId: 'new-run',
        eventId: 'new-progress', kind: 'text', content: '新轮开始' });
      await db.query(`UPDATE code_sessions SET status = 'interrupted_offline', recovery_status = 'pending',
        external_session_ref = 'recovery-fixture' WHERE id = $1`, [parentId]);
      const resume = vi.spyOn(bundle.workerHub, 'callWorkerRpc').mockResolvedValue({ status: 'recovered' });
      const recovery = await bundle.app.inject({ method: 'POST', url: `${url}/recovery/retry`, headers: auth });
      expect(recovery.statusCode).toBe(200);
      expect(recovery.json().data.status).toBe('recovered');
      expect(resume).toHaveBeenCalledWith('code.recovery.resume', expect.any(Object), 90_000);
      expect(await db.query(`SELECT event_id FROM code_session_events WHERE code_session_id = $1
        AND kind IN ('done', 'error')`, [parentId])).toEqual([]);

      await hub.handleCodeStream({ sessionId: parentId, clientMsgId: 'queued-old', runId: 'old-run',
        eventId: 'old-first-late', kind: 'text', content: '旧轮首帧迟到' });
      await bundle.codeSendDispatcher.reconcileSweep(Date.now() + 120_000);
      expect(await db.query(`SELECT s.status, s.active_run_id, q.status AS queue_status, q.lease_token, q.run_id
        FROM code_sessions s JOIN code_send_queue q ON q.code_session_id = s.id WHERE s.id = $1`, [parentId]))
        .toEqual([{ status: 'idle', active_run_id: null, queue_status: 'sent', lease_token: null, run_id: 'old-run' }]);
      expect((await bundle.app.inject({
        method: 'POST', url: `${url}/send-queue`, headers: auth,
        payload: { content: '下个队首', clientMsgId: 'queued-next' },
      })).statusCode).toBe(201);
      expect(sent.filter(({ type }) => type === 'code.run_turn').map(({ payload }) => payload.clientMsgId))
        .toEqual(['queued-old', 'direct-new', 'queued-next']);
    } finally {
      await bundle.close();
    }
  });

  it('R8 发送前 SQL 失败后补派按真实发送顺序绑定并应用终态', async () => {
    const { bundle, auth, parentId, hub, sent } = await setup();
    const url = `/api/v1/code/sessions/${parentId}`;
    try {
      const db = bundle.dbContext;
      await db.query("UPDATE code_sessions SET status = 'idle' WHERE id = $1", [parentId]);
      const transact = db.withTransaction.bind(db);
      let sqlError: unknown;
      const fault = vi.spyOn(db, 'withTransaction').mockImplementation((fn) => transact((tx) => {
        const query: DbTx['query'] = async (sql, params) => {
          if (!sqlError && sql.includes("status = 'sending'") && sql.includes('lease_version = $3 FOR UPDATE')) {
            try {
              await tx.query('SELECT 1 / 0');
            } catch (error) {
              sqlError = error;
              throw error;
            }
          }
          return tx.query(sql, params);
        };
        return fn({ ...tx, query });
      }));
      try {
        expect((await bundle.app.inject({
          method: 'POST', url: `${url}/send-queue`, headers: auth,
          payload: { content: '先入库的队列输入', clientMsgId: 'queue-a' },
        })).statusCode).toBe(201);
      } finally {
        fault.mockRestore();
      }
      expect(sqlError).toMatchObject({ code: '22012' });
      expect(sent.filter(({ type }) => type === 'code.run_turn')).toHaveLength(0);
      expect((await bundle.app.inject({
        method: 'POST', url: `${url}/messages`, headers: auth,
        payload: { content: '先发出的直发输入', clientMsgId: 'direct-b' },
      })).statusCode).toBe(201);
      expect(await db.query(`SELECT client_msg_id FROM code_messages WHERE code_session_id = $1
        ORDER BY created_at`, [parentId])).toEqual([{ client_msg_id: 'queue-a' }, { client_msg_id: 'direct-b' }]);
      await hub.handleCodeStream({ sessionId: parentId, clientMsgId: 'direct-b', runId: 'direct-run',
        eventId: 'direct-done', kind: 'done' });
      await waitFor(() => sent.some(({ type, payload }) => type === 'code.run_turn' && payload.clientMsgId === 'queue-a'));
      const frames = sent.filter(({ type }) => type === 'code.run_turn');
      expect(frames.map(({ payload }) => payload.clientMsgId)).toEqual(['direct-b', 'queue-a']);
      const turn = { sessionId: parentId, clientMsgId: 'queue-a', runId: 'queue-run' };
      await hub.handleQueueAck({ ...turn, leaseToken: frames[1].payload.leaseToken });
      expect(await db.query('SELECT status, active_run_id FROM code_sessions WHERE id = $1', [parentId]))
        .toEqual([{ status: 'running', active_run_id: 'queue-run' }]);
      await hub.handleCodeStream({ ...turn, eventId: 'queue-done', kind: 'done', content: '队列任务完成' });
      expect(await db.query(`SELECT payload->>'terminalApplied' AS applied FROM code_session_events
        WHERE code_session_id = $1 AND event_id = 'queue-done'`, [parentId])).toEqual([{ applied: 'true' }]);
      expect(await db.query('SELECT status, active_run_id FROM code_sessions WHERE id = $1', [parentId]))
        .toEqual([{ status: 'idle', active_run_id: null }]);
    } finally {
      await bundle.close();
    }
  });

  it('R8 派发世代迁移可重复执行，历史租约与运行快照仍可结算', async () => {
    const { bundle, parentId, hub, nodeId } = await setup();
    try {
      const db = bundle.dbContext;
      hub.receiptStoreId = null;
      await db.query(`INSERT INTO code_messages (code_session_id, sender_type, content, client_msg_id)
        VALUES ($1, 'owner', '历史输入', 'legacy-input')`, [parentId]);
      await db.query(`INSERT INTO code_send_queue
        (code_session_id, client_msg_id, content, workflow_skill, position, status, lease_token)
        VALUES ($1, 'legacy-input', '历史输入', 'auto', 1, 'sending', 'legacy-lease')`, [parentId]);
      await db.query(`INSERT INTO code_turn_runs (code_session_id, worker_node_id, run_id, client_msg_id, status)
        VALUES ($1, $2, 'legacy-run', 'legacy-input', 'running')`, [parentId, nodeId]);
      await db.query("UPDATE code_sessions SET active_run_id = 'legacy-run' WHERE id = $1", [parentId]);
      await hub.handleCodeStream({ sessionId: parentId, clientMsgId: 'legacy-input', runId: 'legacy-run',
        eventId: 'legacy-progress', kind: 'text', content: '历史进度' });

      const migration = await readFile(new URL('../drizzle/0048_code_dispatch_generation.sql', import.meta.url), 'utf8');
      await db.exec(migration);
      await db.exec(migration);
      expect(await db.query(`SELECT s.dispatch_seq::text, s.active_dispatch_seq, m.dispatch_seq AS input_seq,
          r.dispatch_seq AS run_seq, r.status
        FROM code_sessions s JOIN code_messages m ON m.code_session_id = s.id
        JOIN code_turn_runs r ON r.code_session_id = s.id AND r.client_msg_id = m.client_msg_id
        WHERE s.id = $1`, [parentId])).toEqual([{
        dispatch_seq: '0', active_dispatch_seq: null, input_seq: null, run_seq: null, status: 'running',
      }]);
      await hub.handleQueueAck({ sessionId: parentId, clientMsgId: 'legacy-input', runId: 'legacy-run', leaseToken: 'legacy-lease' });
      expect(await db.query(`SELECT q.status AS queue_status, s.active_run_id FROM code_send_queue q
        JOIN code_sessions s ON s.id = q.code_session_id WHERE s.id = $1`, [parentId]))
        .toEqual([{ queue_status: 'sent', active_run_id: 'legacy-run' }]);
    } finally {
      await bundle.close();
    }
  });

  it('R8 三轮发送前 SQL 异常返还最后一次领取并保留队首', async () => {
    const { bundle, parentId, sent } = await setup();
    try {
      await bundle.dbContext.query("UPDATE code_sessions SET status = 'idle' WHERE id = $1", [parentId]);
      await bundle.dbContext.query(
        `INSERT INTO code_send_queue (code_session_id, client_msg_id, content, workflow_skill, position, attempts)
         VALUES ($1, 'r8-r3-head', '首项', 'auto', 1, 2), ($1, 'r8-r3-next', '次项', 'auto', 2, 0)`, [parentId]
      );
      const db = bundle.dbContext;
      await db.query(`INSERT INTO code_messages (code_session_id, sender_type, content, client_msg_id, dispatch_transport_state)
        VALUES ($1, 'owner', '首项', 'r8-r3-head', 'unstarted')`, [parentId]);
      const withTransaction = db.withTransaction.bind(db);
      let sqlError: unknown;
      const injectError: DbContext['withTransaction'] = (fn) => withTransaction((tx) => {
        const query: DbTx['query'] = async (sql, params) => {
          if (!sqlError && sql.includes("status = 'sending'") && sql.includes('lease_version = $3 FOR UPDATE')) {
            try {
              await tx.query('SELECT 1 / 0');
            } catch (error) {
              sqlError = error;
              throw error;
            }
          }
          return tx.query(sql, params);
        };
        return fn({ ...tx, query });
      });
      const fault = vi.spyOn(db, 'withTransaction').mockImplementation(injectError);
      try {
        expect(await bundle.codeSendDispatcher.dispatchNext(parentId)).toBe('failed');
      } finally {
        fault.mockRestore();
      }
      expect(sqlError).toMatchObject({ code: '22012' });
      expect(sent.filter(({ type }) => type === 'code.run_turn')).toHaveLength(0);
      expect(await db.query(
        'SELECT status, attempts, lease_token, position FROM code_send_queue WHERE code_session_id = $1 ORDER BY position', [parentId]
      )).toEqual([
        { status: 'queued', attempts: 2, lease_token: null, position: 1 },
        { status: 'queued', attempts: 0, lease_token: null, position: 2 },
      ]);
      expect(await bundle.codeSendDispatcher.dispatchNext(parentId)).toBe('dispatched');
      expect(sent.filter(({ type }) => type === 'code.run_turn').map(({ payload }) => payload.clientMsgId))
        .toEqual(['r8-r3-head']);
    } finally {
      await bundle.close();
    }
  });

  it.each(['terminal', 'recovered'] as const)(
    'R8 三轮旧快照的迟到进度只能证明送达，不能在新轮结束后重新占用会话（%s）', async (scenario) => {
    const { bundle, auth, parentId, hub, sent } = await setup();
    try {
      await bundle.dbContext.query("UPDATE code_sessions SET status = 'idle' WHERE id = $1", [parentId]);
      const queued = await bundle.app.inject({
        method: 'POST', url: `/api/v1/code/sessions/${parentId}/send-queue`, headers: auth,
        payload: { content: '旧轮', clientMsgId: 'r8-r3-old-input' },
      });
      expect(queued.statusCode).toBe(201);
      const oldRun = { sessionId: parentId, clientMsgId: 'r8-r3-old-input', runId: 'r8-r3-old-run' };
      await hub.handleCodeStream({ ...oldRun, eventId: 'r8-r3-old-progress', kind: 'text', content: '旧轮进度' });
      const replacement = await bundle.app.inject({
        method: 'POST', url: `/api/v1/code/sessions/${parentId}/messages`, headers: auth,
        payload: { content: '接管旧轮', clientMsgId: 'r8-r3-replacement' },
      });
      expect(replacement.statusCode).toBe(201);
      const newRun = { sessionId: parentId, clientMsgId: 'r8-r3-replacement', runId: 'r8-r3-new-run' };
      await hub.handleCodeStream({ ...newRun, eventId: 'r8-r3-new-progress', kind: 'text', content: '新轮接管' });
      if (scenario === 'terminal') {
        await hub.handleCodeStream({ ...newRun, eventId: 'r8-r3-new-done', kind: 'done' });
      } else {
        await bundle.dbContext.query(`UPDATE code_sessions SET status = 'interrupted_offline', recovery_status = 'pending',
          external_session_ref = 'recovery-fixture' WHERE id = $1`, [parentId]);
        vi.spyOn(bundle.workerHub, 'callWorkerRpc').mockResolvedValue({ status: 'recovered' });
        const recovery = await bundle.app.inject({ method: 'POST',
          url: `/api/v1/code/sessions/${parentId}/recovery/retry`, headers: auth });
        expect(recovery.json().data.status).toBe('recovered');
      }
      await hub.handleCodeStream({ ...oldRun, eventId: 'r8-r3-old-late-progress', kind: 'text', content: '旧轮迟到进度' });
      expect(await bundle.dbContext.query(
        `SELECT last_seq FROM code_turn_runs WHERE code_session_id = $1 AND run_id = $2`, [parentId, oldRun.runId]
      )).toEqual([{ last_seq: 1 }]);
      expect(await bundle.dbContext.query(`SELECT id FROM code_session_events WHERE code_session_id = $1
        AND event_id = 'r8-r3-old-late-progress'`, [parentId])).toEqual([]);
      await bundle.codeSendDispatcher.reconcileSweep(Date.now() + 120_000);
      expect(await bundle.dbContext.query(
        `SELECT q.status, q.lease_token, q.run_id, s.status AS session_status, s.active_run_id
           FROM code_send_queue q JOIN code_sessions s ON s.id = q.code_session_id WHERE s.id = $1`, [parentId]
      )).toEqual([{
        status: 'sent', lease_token: null, run_id: oldRun.runId, session_status: 'idle', active_run_id: null,
      }]);
      const next = await bundle.app.inject({
        method: 'POST', url: `/api/v1/code/sessions/${parentId}/send-queue`, headers: auth,
        payload: { content: '后续队首', clientMsgId: 'r8-r3-next-after-old' },
      });
      expect(next.statusCode).toBe(201);
      expect(sent.filter(({ type }) => type === 'code.run_turn').map(({ payload }) => payload.clientMsgId))
        .toEqual(['r8-r3-old-input', 'r8-r3-replacement', 'r8-r3-next-after-old']);
    } finally {
      await bundle.close();
    }
  });

  it('R8 三轮先前轮次的首帧终态晚到时仍能绑定新追问回执', async () => {
    const { bundle, auth, parentId, hub, sent } = await setup();
    try {
      await bundle.dbContext.query("UPDATE code_sessions SET status = 'idle' WHERE id = $1", [parentId]);
      const earlier = await bundle.app.inject({
        method: 'POST', url: `/api/v1/code/sessions/${parentId}/messages`, headers: auth,
        payload: { content: '早先直发', clientMsgId: 'r8-r3-earlier-input' },
      });
      expect(earlier.statusCode).toBe(201);
      // 恢复释放活动槽位，先前 Worker 的第一帧还没到，新追问已取得发送租约。
      await bundle.dbContext.query(`UPDATE code_sessions SET status = 'interrupted_offline', recovery_status = 'pending',
        external_session_ref = 'recovery-fixture' WHERE id = $1`, [parentId]);
      vi.spyOn(bundle.workerHub, 'callWorkerRpc').mockResolvedValue({ status: 'recovered' });
      const recovery = await bundle.app.inject({ method: 'POST',
        url: `/api/v1/code/sessions/${parentId}/recovery/retry`, headers: auth });
      expect(recovery.json().data.status).toBe('recovered');
      const follow = await bundle.app.inject({
        method: 'POST', url: `/api/v1/code/sessions/${parentId}/send-queue`, headers: auth,
        payload: { content: '新追问', clientMsgId: 'r8-r3-new-input' },
      });
      expect(follow.statusCode).toBe(201);
      const frame = sent.find(({ type, payload }) => type === 'code.run_turn' && payload.clientMsgId === 'r8-r3-new-input');
      expect(frame?.payload.leaseToken).toEqual(expect.any(String));
      await hub.handleCodeStream({
        sessionId: parentId, runId: 'r8-r3-earlier-run', clientMsgId: 'r8-r3-earlier-input',
        eventId: 'r8-r3-earlier-done', kind: 'done',
      });
      await hub.handleQueueAck({
        sessionId: parentId, runId: 'r8-r3-new-input-run', clientMsgId: 'r8-r3-new-input', leaseToken: frame?.payload.leaseToken,
      });
      expect(await bundle.dbContext.query(
        `SELECT q.status, s.active_run_id, s.status AS session_status
           FROM code_send_queue q JOIN code_sessions s ON s.id = q.code_session_id WHERE s.id = $1`, [parentId]
      )).toEqual([{ status: 'sent', active_run_id: 'r8-r3-new-input-run', session_status: 'running' }]);
    } finally {
      await bundle.close();
    }
  });

  it.each(['terminal', 'reconnecting'] as const)('R8 二轮发送前复查领取状态（%s）', async (scenario) => {
    const { bundle, parentId, hub, sent } = await setup();
    try {
      await bundle.dbContext.query("UPDATE code_sessions SET status = 'idle' WHERE id = $1", [parentId]);
      await bundle.dbContext.query(
        `INSERT INTO code_send_queue (code_session_id, client_msg_id, content, workflow_skill, position, attempts)
         VALUES ($1, 'subagent-wake:r8-r2-head', '首批', 'auto', 1, 2),
                ($1, 'subagent-wake:r8-r2-next', '次批', 'auto', 2, 0)`, [parentId]
      );
      const headId = 'subagent-wake:r8-r2-head';
      if (scenario === 'terminal') {
        await publishFixture(bundle.dbContext, parentId, headId, 1);
        await bundle.dbContext.query(`UPDATE code_messages SET dispatch_receipt_store_id = $3
          WHERE code_session_id = $1 AND client_msg_id = $2`, [parentId, headId, hub.receiptStoreId]);
      } else {
        await bundle.dbContext.query(`INSERT INTO code_messages (code_session_id, sender_type, content, client_msg_id,
          dispatch_transport_state) VALUES ($1, 'owner', '首批', $2, 'unstarted')`, [parentId, headId]);
      }
      const original = bundle.dbContext.query.bind(bundle.dbContext);
      let injected = false;
      let ready: ReturnType<typeof vi.spyOn> | undefined;
      const querySpy = vi.spyOn(bundle.dbContext, 'query').mockImplementation(async (sql, params) => {
        if (!injected && sql.includes('chain.worktree_status, p.abs_path') && params?.[0] === parentId) {
          injected = true;
          if (scenario === 'terminal') {
            await hub.handleCodeStream({
              sessionId: parentId, clientMsgId: headId, dispatchSeq: '1',
              eventId: 'r8-r2-late-terminal', runId: 'r8-r2-first', kind: 'done', content: '首批完成',
            });
          } else {
            ready = vi.spyOn(bundle.workerHub, 'isQueueDispatchReady').mockReturnValue(false);
          }
        }
        return original(sql, params);
      });
      try {
        await bundle.codeSendDispatcher.dispatchNext(parentId);
        if (scenario === 'terminal') await bundle.codeSendDispatcher.dispatchNext(parentId);
      } finally {
        ready?.mockRestore();
        querySpy.mockRestore();
      }
      const [head] = await bundle.dbContext.query(
        "SELECT status, attempts, lease_token FROM code_send_queue WHERE code_session_id = $1 AND position = 1", [parentId]
      );
      expect(injected).toBe(true);
      expect(head).toEqual(scenario === 'terminal'
        ? { status: 'sent', attempts: 3, lease_token: null }
        : { status: 'queued', attempts: 2, lease_token: null });
      expect(sent.filter(({ type }) => type === 'code.run_turn').map(({ payload }) => payload.clientMsgId))
        .toEqual(scenario === 'terminal' ? ['subagent-wake:r8-r2-next'] : []);
    } finally {
      await bundle.close();
    }
  });

  it('R8 二轮唤醒事务失败后保留重连门禁并重试，日志保留脱敏诊断', async () => {
    const stream = new PassThrough();
    let logs = '';
    stream.on('data', (chunk: Buffer) => { logs += chunk.toString(); });
    const { bundle, parentId, hub, sent } = await setup(stream);
    try {
      const child = await bundle.subagentOrchestrator.createDelegatedTask({
        parentSessionId: parentId, prompt: '等待恢复派发', permissionMode: 'readonly',
        idempotencyKey: 'r8-r2-wake-retry',
      });
      await bundle.subagentOrchestrator.dispatchReadyChildren(parentId);
      await bundle.dbContext.query("UPDATE code_subagent_runs SET status = 'done' WHERE id = $1", [child.run.id]);
      await bundle.dbContext.query("UPDATE code_sessions SET status = 'waiting_subagent' WHERE id = $1", [parentId]);
      const original = bundle.dbContext.withTransaction.bind(bundle.dbContext);
      let failed = false;
      const txSpy = vi.spyOn(bundle.dbContext, 'withTransaction').mockImplementation((fn) => original((tx) => fn({
        ...tx,
        async query(sql, params) {
          if (!failed && sql.includes('INSERT INTO code_send_queue') && String(params?.[1]).startsWith('subagent-wake:')) {
            failed = true;
            throw new Error('模拟唤醒入队异常 password=FakeR8Credential123');
          }
          return tx.query(sql, params);
        },
      })));
      try {
        await hub.reconcileWorkerConnection(hub.socket!);
      } finally {
        txSpy.mockRestore();
      }
      expect(failed).toBe(true);
      expect(bundle.workerHub.isQueueDispatchReady()).toBe(false);
      await bundle.codeSendDispatcher.reconcileSweep();
      const wake = await waitFor(() => sent.find(({ payload }) => String(payload.clientMsgId).startsWith('subagent-wake:')));
      expect(wake.type).toBe('code.run_turn');
      const diagnostic = logs.split('\n').find((line) => line.includes('Worker 上线对账失败'));
      expect(diagnostic).toContain('模拟唤醒入队异常');
      expect(diagnostic).toContain('[REDACTED]');
      expect(logs).not.toContain('FakeR8Credential123');
    } finally {
      await bundle.close();
    }
  });

  it.each(['occupied', 'waiting_subagent'] as const)('R8 二轮无法绑定回执时保留租约与 sending（%s）', async (scenario) => {
    const { bundle, parentId, hub } = await setup();
    try {
      await publishFixture(bundle.dbContext, parentId, 'r8-r2-follow', 1);
      await bundle.dbContext.query(
        'UPDATE code_sessions SET status = $2, active_run_id = $3 WHERE id = $1',
        [parentId, scenario === 'occupied' ? 'running' : 'waiting_subagent', scenario === 'occupied' ? 'existing-run' : null]
      );
      await bundle.dbContext.query(
        `INSERT INTO code_send_queue (code_session_id, client_msg_id, content, workflow_skill, position, status,
            lease_token, lease_mode, lease_transport_state)
         VALUES ($1, 'r8-r2-follow', '追问', 'auto', 1, 'sending', 'lease-follow', 'run', 'invoked')`, [parentId]
      );
      const failedAck = {
        sessionId: parentId, clientMsgId: 'r8-r2-follow', runId: 'another-run', leaseToken: 'lease-follow',
        dispatchSeq: '1', receiptStoreId: hub.receiptStoreId,
      };
      await hub.handleQueueAck(failedAck);
      expect(await bundle.dbContext.query(
        `SELECT status, lease_token, run_id FROM code_send_queue WHERE code_session_id = $1`, [parentId]
      )).toEqual([{ status: 'sending', lease_token: 'lease-follow', run_id: null }]);
      expect(await bundle.dbContext.query('SELECT run_id FROM code_turn_runs WHERE code_session_id = $1', [parentId])).toEqual([]);
      if (scenario === 'waiting_subagent') {
        await bundle.dbContext.query("UPDATE code_sessions SET status = 'running' WHERE id = $1", [parentId]);
      }
      await hub.handleQueueAck({
        ...failedAck, runId: 'existing-run',
      });
      expect(await bundle.dbContext.query('SELECT status FROM code_send_queue WHERE code_session_id = $1', [parentId]))
        .toEqual([{ status: 'sent' }]);
    } finally {
      await bundle.close();
    }
  });

  it('R8 二轮追问回执后由旧终态触发的等待写入不能让孙任务提前汇总', async () => {
    const { bundle, parentId, hub } = await setup();
    try {
      const child = await bundle.subagentOrchestrator.createDelegatedTask({
        parentSessionId: parentId, prompt: '子任务', permissionMode: 'readonly', idempotencyKey: 'r8-r2-child',
      });
      await bundle.subagentOrchestrator.dispatchReadyChildren(parentId);
      const grandchild = await bundle.subagentOrchestrator.createDelegatedTask({
        parentSessionId: child.childSessionId, prompt: '孙任务', permissionMode: 'readonly', idempotencyKey: 'r8-r2-grandchild',
      });
      await bundle.subagentOrchestrator.dispatchReadyChildren(child.childSessionId);
      await publishFixture(bundle.dbContext, child.childSessionId, 'r8-r2-nested-follow', 2);
      await bundle.dbContext.query(
        `INSERT INTO code_send_queue (code_session_id, client_msg_id, content, workflow_skill, position, status,
            lease_token, lease_mode, lease_transport_state)
         VALUES ($1, 'r8-r2-nested-follow', '追问', 'auto', 1, 'sending', 'nested-lease', 'run', 'invoked')`, [child.childSessionId]
      );
      const follow = { sessionId: child.childSessionId, clientMsgId: 'r8-r2-nested-follow', runId: 'new-follow',
        dispatchSeq: '2', leaseToken: 'nested-lease', receiptStoreId: hub.receiptStoreId };
      await hub.handleQueueAck(follow);
      await bundle.subagentOrchestrator.onParentTurnTerminal(child.childSessionId, 'error', 'old-terminal');
      expect(await bundle.subagentOrchestrator.listSubagents(child.childSessionId))
        .toMatchObject([{ id: grandchild.run.id, status: 'running' }]);
      await bundle.subagentOrchestrator.onParentTurnTerminal(child.childSessionId, 'done', 'old-terminal');
      await hub.handleCodeStream({ sessionId: grandchild.childSessionId, runId: 'grandchild-run',
        eventId: 'r8-r2-nested-done', kind: 'done', content: '孙任务完成' });
      expect(await bundle.dbContext.query(
        'SELECT status, active_run_id, wake_client_msg_id FROM code_sessions WHERE id = $1', [child.childSessionId]
      )).toEqual([{ status: 'running', active_run_id: 'new-follow', wake_client_msg_id: null }]);
      await hub.handleCodeStream({
        ...follow, eventId: 'r8-r2-follow-done', kind: 'done', content: '追问完成',
      });
      await waitFor(async () => (await bundle.dbContext.query<{ wake_client_msg_id: string | null }>(
        'SELECT wake_client_msg_id FROM code_sessions WHERE id = $1', [child.childSessionId]
      ))[0]?.wake_client_msg_id);
    } finally {
      await bundle.close();
    }
  });

  it('R8 二轮历史 done 子任务接口清空旧传输错误', async () => {
    const { bundle, auth, parentId } = await setup();
    try {
      const child = await bundle.subagentOrchestrator.createDelegatedTask({
        parentSessionId: parentId, prompt: '历史任务', permissionMode: 'readonly', idempotencyKey: 'r8-r2-historical',
      });
      await bundle.subagentOrchestrator.dispatchReadyChildren(parentId);
      await bundle.dbContext.query(
        "UPDATE code_subagent_runs SET status = 'done', error_reason = 'WORKER_OFFLINE_BEFORE_SEND' WHERE id = $1", [child.run.id]
      );
      const response = await bundle.app.inject({ url: `/api/v1/code/sessions/${parentId}/subagents`, headers: auth });
      expect(response.statusCode).toBe(200);
      expect(response.json().data.items).toMatchObject([{ id: child.run.id, status: 'done', errorReason: null }]);
      const migration = await readFile(
        new URL('../drizzle/0047_clear_completed_subagent_errors.sql', import.meta.url), 'utf8'
      );
      await bundle.dbContext.exec(migration);
      expect(await bundle.dbContext.query('SELECT error_reason FROM code_subagent_runs WHERE id = $1', [child.run.id]))
        .toEqual([{ error_reason: null }]);
    } finally {
      await bundle.close();
    }
  });

  it('R8 二轮已结束快照的回队项结清后继续发送次批', async () => {
    const { bundle, parentId, hub, sent } = await setup();
    try {
      await publishFixture(bundle.dbContext, parentId, 'r8-r2-snapshot', 1);
      await hub.handleCodeStream({
        sessionId: parentId, clientMsgId: 'r8-r2-snapshot', eventId: 'r8-r2-snapshot-done',
        runId: 'r8-r2-stored', dispatchSeq: '1', kind: 'done', content: '首批已完成',
      });
      await bundle.dbContext.query(
        `INSERT INTO code_send_queue (code_session_id, client_msg_id, content, workflow_skill, position, attempts)
         VALUES ($1, 'r8-r2-snapshot', '首批', 'auto', 1, 1), ($1, 'r8-r2-next-snapshot', '次批', 'auto', 2, 0)`, [parentId]
      );
      await bundle.codeSendDispatcher.dispatchNext(parentId);
      await waitFor(() => sent.find(({ type }) => type === 'code.run_turn'));
      expect(await bundle.dbContext.query(`SELECT status, run_id FROM code_send_queue
        WHERE code_session_id = $1 AND client_msg_id = 'r8-r2-snapshot'`, [parentId]))
        .toEqual([{ status: 'sent', run_id: 'r8-r2-stored' }]);
      expect(sent.filter(({ type }) => type === 'code.run_turn').map(({ payload }) => payload.clientMsgId))
        .toEqual(['r8-r2-next-snapshot']);
    } finally {
      await bundle.close();
    }
  });

  it('R8 二轮租约对账能结清确切历史快照且不替换活动轮', async () => {
    const { bundle, parentId, nodeId } = await setup();
    try {
      await bundle.dbContext.query("UPDATE code_sessions SET active_run_id = 'active-other-run' WHERE id = $1", [parentId]);
      await bundle.dbContext.query(
        `INSERT INTO code_send_queue (code_session_id, client_msg_id, content, workflow_skill,
            position, status, lease_token, last_attempt_at, run_id)
         VALUES ($1, 'r8-r2-unbound', '追问', 'auto', 1, 'sending', 'old-lease', NOW() - INTERVAL '3 minutes', 'r8-r2-unbound-run')`,
        [parentId]
      );
      await bundle.dbContext.query(`INSERT INTO code_turn_runs (code_session_id, worker_node_id, run_id, client_msg_id, status)
        VALUES ($1, $2, 'r8-r2-unbound-run', 'r8-r2-unbound', 'running')`, [parentId, nodeId]);
      await bundle.codeSendDispatcher.reconcileSweep();
      expect(await bundle.dbContext.query(
        `SELECT q.status, s.active_run_id FROM code_send_queue q JOIN code_sessions s ON s.id = q.code_session_id WHERE s.id = $1`,
        [parentId]
      )).toEqual([{ status: 'sent', active_run_id: 'active-other-run' }]);
    } finally {
      await bundle.close();
    }
  });

  it('R8 二轮旧错误回调延迟到新追问完成后不能抢先结算', async () => {
    const { bundle, parentId, hub } = await setup();
    try {
      const child = await bundle.subagentOrchestrator.createDelegatedTask({
        parentSessionId: parentId, prompt: '测试终态顺序', permissionMode: 'readonly', idempotencyKey: 'r8-r2-late-hook',
      });
      await bundle.subagentOrchestrator.dispatchReadyChildren(parentId);
      const hook = bundle.workerHub.hooks.onTurnTerminal;
      bundle.workerHub.hooks.onTurnTerminal = undefined;
      try {
        await hub.handleCodeStream({
          sessionId: child.childSessionId, eventId: 'r8-r2-old-error', runId: 'r8-r2-old', kind: 'error', content: '旧错误',
        });
        // 预置跨版本遗留的更新轮，检查延迟旧钩子不能结算它。
        await publishFixture(bundle.dbContext, child.childSessionId, 'r8-r2-new-input', 2);
        await hub.handleCodeStream({
          sessionId: child.childSessionId, clientMsgId: 'r8-r2-new-input', dispatchSeq: '2',
          eventId: 'r8-r2-new-done', runId: 'r8-r2-new', kind: 'done', content: '新追问完成',
        });
        await hook?.(child.childSessionId, 'error', null, 'r8-r2-old');
        expect(await bundle.subagentOrchestrator.listSubagents(parentId))
          .toMatchObject([{ id: child.run.id, status: 'running' }]);
        await hook?.(child.childSessionId, 'done', null, 'r8-r2-new');
        expect(await bundle.subagentOrchestrator.listSubagents(parentId))
          .toMatchObject([{ id: child.run.id, status: 'done', errorReason: null }]);
      } finally {
        bundle.workerHub.hooks.onTurnTerminal = hook;
      }
    } finally {
      await bundle.close();
    }
  });

  it('R8 二轮传输结果不确定时返回 202，并附带已落库的输入', async () => {
    const { bundle, auth, parentId, hub } = await setup();
    try {
      await bundle.dbContext.query("UPDATE code_sessions SET status = 'idle' WHERE id = $1", [parentId]);
      await bundle.dbContext.query(
        `INSERT INTO code_send_queue (code_session_id, client_msg_id, content, workflow_skill, position)
         VALUES ($1, 'r8-r2-send-fail', '待发送输入', 'auto', 1)`, [parentId]
      );
      const send = hub.socket!.send;
      hub.socket!.send = (raw) => {
        send(raw);
        throw new Error('模拟已调用传输但未收到确认');
      };
      const response = await bundle.app.inject({
        method: 'POST', url: `/api/v1/code/sessions/${parentId}/messages`, headers: auth,
        payload: { clientMsgId: 'r8-r2-send-fail', content: '待发送输入' },
      });
      expect(response.statusCode).toBe(202);
      expect(response.json().data).toMatchObject({
        queued: true, clientMsgId: 'r8-r2-send-fail', queueStatus: 'sending', message: { content: '待发送输入' },
      });
      expect(response.json().data).not.toHaveProperty('deduplicated');
      hub.socket!.send = send;
      const sending = await bundle.app.inject({
        method: 'POST', url: `/api/v1/code/sessions/${parentId}/messages`, headers: auth,
        payload: { clientMsgId: 'r8-r2-send-fail', content: '待发送输入' },
      });
      expect(sending.statusCode).toBe(202);
      expect(sending.json().data).toMatchObject({ queued: true, queueStatus: 'sending' });
      await hub.handleQueueAck({ sessionId: parentId, clientMsgId: 'r8-r2-send-fail', runId: 'r8-r2-retry' });
      const delivered = await bundle.app.inject({
        method: 'POST', url: `/api/v1/code/sessions/${parentId}/messages`, headers: auth,
        payload: { clientMsgId: 'r8-r2-send-fail', content: '待发送输入' },
      });
      expect(delivered.statusCode).toBe(200);
      expect(delivered.json().data).toMatchObject({ deduplicated: true });
    } finally {
      await bundle.close();
    }
  });

  it('R8 重连先对账编排，再补派空闲会话', async () => {
    const { bundle, hub, parentId, sent } = await setup();
    let finishReconcile!: () => void;
    const reconcileGate = new Promise<void>((resolve) => { finishReconcile = resolve; });
    let online: Promise<void> | undefined;
    try {
      await bundle.dbContext.query("UPDATE code_sessions SET status = 'idle' WHERE id = $1", [parentId]);
      await bundle.dbContext.query(
        `INSERT INTO code_send_queue (code_session_id, client_msg_id, content, workflow_skill, position)
         VALUES ($1, 'r8-reconnect-queued', '重连后补派', 'auto', 1)`,
        [parentId]
      );
      const reconcile = vi.spyOn(bundle.subagentOrchestrator, 'reconcile')
        .mockImplementationOnce(async () => {
          await reconcileGate;
          throw new Error('模拟上线对账暂时失败');
        });
      const dispatch = vi.spyOn(bundle.codeSendDispatcher, 'dispatchAllIdle');
      expect(hub.online).toBe(true);
      online = hub.reconcileWorkerConnection(hub.socket!);
      await waitFor(() => reconcile.mock.calls.length > 0);
      await bundle.codeSendDispatcher.reconcileSweep();
      expect(sent.filter(({ type }) => type === 'code.run_turn')).toHaveLength(0);
      finishReconcile();
      await online;
      expect(sent.filter(({ type }) => type === 'code.run_turn')).toHaveLength(0);
      expect(reconcile).toHaveBeenCalledTimes(1);
      await bundle.codeSendDispatcher.reconcileSweep();
      await waitFor(() => sent.find(({ type }) => type === 'code.run_turn'));
      expect(reconcile).toHaveBeenCalledTimes(2);
      expect(reconcile).toHaveBeenCalledBefore(dispatch);
      expect(sent.filter(({ type }) => type === 'code.run_turn')).toHaveLength(1);
    } finally {
      finishReconcile();
      await online;
      await bundle.close();
    }
  });

  it('R8 绑定追问活动轮次失败时回滚队列回执和运行快照', async () => {
    const { bundle, parentId, hub } = await setup();
    try {
      const child = await bundle.subagentOrchestrator.createDelegatedTask({
        parentSessionId: parentId,
        prompt: '测试追问回执',
        permissionMode: 'readonly',
        idempotencyKey: 'r8-follow-ack',
      });
      await bundle.subagentOrchestrator.dispatchReadyChildren(parentId);
      await publishFixture(bundle.dbContext, child.childSessionId, 'r8-follow', 2);
      await bundle.dbContext.query(
        `INSERT INTO code_send_queue
           (code_session_id, client_msg_id, content, workflow_skill, status, position,
            lease_token, lease_mode, lease_transport_state)
         VALUES ($1, 'r8-follow', '追问', 'auto', 'sending', 1, 'follow-lease', 'run', 'invoked')`,
        [child.childSessionId]
      );
      await bundle.dbContext.exec(`
        CREATE FUNCTION reject_r8_active_run() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.active_run_id = 'r8-follow-run' THEN
            RAISE EXCEPTION '模拟活动轮次写入失败';
          END IF;
          RETURN NEW;
        END;
        $$;
        CREATE TRIGGER reject_r8_active_run BEFORE UPDATE OF active_run_id ON code_sessions
          FOR EACH ROW EXECUTE FUNCTION reject_r8_active_run();
      `);

      const ack = {
        sessionId: child.childSessionId,
        clientMsgId: 'r8-follow',
        runId: 'r8-follow-run',
        dispatchSeq: '2',
        leaseToken: 'follow-lease',
        receiptStoreId: hub.receiptStoreId,
      };
      await expect(hub.handleQueueAck(ack)).rejects.toThrow('模拟活动轮次写入失败');
      const queueState = () => bundle.dbContext.query<{
        status: string;
        active_run_id: string | null;
        snapshot_run_id: string | null;
      }>(
        `SELECT q.status, s.active_run_id, r.run_id AS snapshot_run_id
           FROM code_send_queue q JOIN code_sessions s ON s.id = q.code_session_id
           LEFT JOIN code_turn_runs r ON r.code_session_id = s.id AND r.client_msg_id = q.client_msg_id
          WHERE s.id = $1 AND q.client_msg_id = 'r8-follow'`,
        [child.childSessionId]
      );
      expect(await queueState()).toEqual([
        { status: 'sending', active_run_id: null, snapshot_run_id: null },
      ]);
      await bundle.subagentOrchestrator.onTurnTerminal(child.childSessionId, 'done');
      expect(await bundle.subagentOrchestrator.listSubagents(parentId)).toMatchObject([
        { id: child.run.id, status: 'running' },
      ]);

      await bundle.dbContext.exec('DROP TRIGGER reject_r8_active_run ON code_sessions');
      await hub.handleQueueAck(ack);
      expect(await queueState()).toEqual([
        { status: 'sent', active_run_id: 'r8-follow-run', snapshot_run_id: 'r8-follow-run' },
      ]);
    } finally {
      await bundle.close();
    }
  });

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
      const originalTx = bundle.dbContext.withTransaction.bind(bundle.dbContext);
      const txSpy = vi.spyOn(bundle.dbContext, 'withTransaction')
        .mockImplementationOnce(async (fn) => {
          const result = await originalTx(fn);
          expect(await bundle.dbContext.query(
            'SELECT status FROM code_send_queue WHERE code_session_id = $1 AND client_msg_id = $2',
            [parentId, wake1Id]
          )).toEqual([{ status: 'sent' }]);
          return result;
        });
      try {
        await hub.handleCodeStream({
          sessionId: parentId,
          eventId: 'r6-first-wake-done',
          kind: 'done',
          content: '第一批汇总完成',
          runId: 'r6-first-wake-run',
          clientMsgId: wake1Id,
        });
      } finally {
        txSpy.mockRestore();
      }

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
      expect(await bundle.dbContext.query<{ status: string }>(
        `SELECT status FROM code_send_queue WHERE code_session_id = $1 AND client_msg_id = $2`,
        [parentId, wake1Id]
      )).toEqual([{ status: 'sent' }]);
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
    const { bundle, auth, parentId, hub, sent } = await setup();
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

      // 第一批尚未回执，重连时即使会话已回到 idle，也不能越过它发送第二批。
      hub.online = false;
      expect(await bundle.dbContext.query(`SELECT active_dispatch_client_msg_id FROM code_sessions WHERE id = $1`, [parentId]))
        .toEqual([{ active_dispatch_client_msg_id: rows[0]!.client_msg_id }]);
      hub.online = true;
      await hub.reconcileWorkerConnection(hub.socket!);
      const wakeFrames = () => sent.filter(
        ({ type, payload }) => type === 'code.run_turn' &&
          String(payload.clientMsgId ?? '').startsWith('subagent-wake:')
      ).map(({ payload }) => payload.clientMsgId);
      expect((await wakeRows()).map((row) => row.status)).toEqual(['sending', 'queued']);
      expect(wakeFrames()).toEqual([rows[0]!.client_msg_id]);

      await bundle.dbContext.query(
        `INSERT INTO code_send_queue (code_session_id, client_msg_id, content, workflow_skill, position)
         VALUES ($1, 'r8-web-queued', 'Web 端已有的排队消息', 'auto', 3)`,
        [parentId]
      );
      const flush = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/code/sessions/${parentId}/messages`,
        headers: auth,
        payload: { content: 'Web 端已有的排队消息', clientMsgId: 'r8-web-queued' },
      });
      expect(flush.statusCode).toBe(202);
      expect(flush.json().data).toMatchObject({ queued: true, clientMsgId: 'r8-web-queued', queueStatus: 'queued' });
      expect(flush.json().data).not.toHaveProperty('message');
      expect(await bundle.dbContext.query(
        `SELECT status FROM code_send_queue WHERE code_session_id = $1 AND client_msg_id = 'r8-web-queued'`,
        [parentId]
      )).toEqual([{ status: 'queued' }]);
      expect((await wakeRows()).map((row) => row.status)).toEqual(['sending', 'queued']);
      expect(wakeFrames()).toEqual([rows[0]!.client_msg_id]);

      await hub.handleQueueAck({
        sessionId: parentId,
        clientMsgId: rows[0]!.client_msg_id,
        runId: 'r8-first-wake',
      });
      await hub.handleCodeStream({
        sessionId: parentId,
        clientMsgId: rows[0]!.client_msg_id,
        eventId: 'r8-first-wake-done',
        runId: 'r8-first-wake',
        kind: 'done',
        content: '第一批唤醒终态',
      });
      await waitFor(() => wakeFrames().length === 2);
      expect(wakeFrames()).toEqual(rows.map((row) => row.client_msg_id));
    } finally {
      await bundle.close();
    }
  });

  it('R8 租约回队后收到首批终态，只补派下一批', async () => {
    const { bundle, parentId, hub, sent } = await setup();
    try {
      await publishFixture(bundle.dbContext, parentId, 'subagent-wake:r8-retry', 1);
      await bundle.dbContext.query(
        `INSERT INTO code_send_queue
           (code_session_id, client_msg_id, content, workflow_skill, position, attempts)
         VALUES ($1, 'subagent-wake:r8-retry', '首批', 'auto', 1, 1),
                ($1, 'subagent-wake:r8-next', '次批', 'auto', 2, 0)`,
        [parentId]
      );
      await hub.handleCodeStream({
        sessionId: parentId,
        clientMsgId: 'subagent-wake:r8-retry',
        eventId: 'r8-wake-after-requeue',
        runId: 'r8-requeued-run',
        dispatchSeq: '1',
        kind: 'done',
        content: '首批已完成',
      });
      await bundle.codeSendDispatcher.dispatchNext(parentId);
      expect(sent.filter(({ type }) => type === 'code.run_turn').map(({ payload }) => payload.clientMsgId))
        .toEqual(['subagent-wake:r8-next']);
      expect(await bundle.dbContext.query(
        `SELECT status FROM code_send_queue
          WHERE code_session_id = $1 AND client_msg_id = 'subagent-wake:r8-retry'`,
        [parentId]
      )).toEqual([{ status: 'sent' }]);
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
        await publishFixture(bundle.dbContext, parentId, clientMsgId, index + 1);
        await bundle.dbContext.query(
          `INSERT INTO code_send_queue
             (code_session_id, client_msg_id, content, workflow_skill, status,
              position, attempts, lease_token, lease_mode, lease_transport_state)
           VALUES ($1, $2, 'agy 内容', 'auto', 'sending', $3, 1, $4, 'run', 'invoked')`,
          [parentId, clientMsgId, index + 1, `lease-${index}`]
        );
        await hub.handleQueueAck({
          sessionId: parentId,
          clientMsgId,
          runId,
          leaseToken: `lease-${index}`,
          dispatchSeq: String(index + 1),
          receiptStoreId: hub.receiptStoreId,
        });
        await hub.handleCodeStream({
          sessionId: parentId,
          eventId: `r5-agy-event-${index}`,
          kind: terminal.kind,
          content: terminal.kind === 'done' ? '完成' : '排队失败',
          runId,
          clientMsgId,
          dispatchSeq: String(index + 1),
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

  it('R8 现代 Web 空排除请求走原三级级联并保留级联取消，非空/损坏存量双入口仍拦截', async () => {
    const { bundle, auth, parentId, projectId, hub, sent } = await setup();
    try {
      const scopeKey = async (sessionId: string) => {
        const context = await bundle.app.inject({
          method: 'GET', url: `/api/v1/code/sessions/${sessionId}/context`, headers: auth,
        });
        expect(context.statusCode, context.body).toBe(200);
        return context.json().data.scopeKey as string;
      };
      const child = await bundle.subagentOrchestrator.createDelegatedTask({
        parentSessionId: parentId, prompt: '现代空请求子任务', permissionMode: 'readonly', idempotencyKey: 'modern-r8-child',
      });
      await bundle.subagentOrchestrator.dispatchReadyChildren(parentId);
      await hub.handleCodeStream({
        sessionId: child.childSessionId, eventId: 'modern-r8-first-start',
        runId: 'modern-r8-first', kind: 'text', content: '首轮开始',
      });
      const grandchild = await bundle.subagentOrchestrator.createDelegatedTask({
        parentSessionId: child.childSessionId, parentRunId: 'modern-r8-first',
        prompt: '现代空请求孙任务', permissionMode: 'readonly', idempotencyKey: 'modern-r8-grandchild',
      });
      await bundle.subagentOrchestrator.dispatchReadyChildren(child.childSessionId);
      const grandchildScope = await scopeKey(grandchild.childSessionId);
      const grandchildQueue = await bundle.app.inject({
        method: 'POST', url: `/api/v1/code/sessions/${grandchild.childSessionId}/send-queue`, headers: auth,
        payload: { content: '孙任务追问', clientMsgId: 'modern-r8-grandchild-follow',
          contextExclusion: { scopeKey: grandchildScope, prefsRevision: '0', onceExcludedIds: [] } },
      });
      expect(grandchildQueue.statusCode, grandchildQueue.body).toBe(201);
      const childScope = await scopeKey(child.childSessionId);
      const queued = await bundle.app.inject({
        method: 'POST', url: `/api/v1/code/sessions/${child.childSessionId}/send-queue`, headers: auth,
        payload: { content: '后续追问', clientMsgId: 'modern-r8-follow',
          contextExclusion: { scopeKey: childScope, prefsRevision: '0', onceExcludedIds: [] } },
      });
      expect(queued.statusCode, queued.body).toBe(201);
      await bundle.dbContext.query("UPDATE code_sessions SET status = 'waiting_subagent' WHERE id = $1", [parentId]);
      await hub.handleCodeStream({
        sessionId: child.childSessionId, eventId: 'modern-r8-first-done', runId: 'modern-r8-first', kind: 'done',
      });
      const follow = await waitFor(() => sent.find(({ type, payload }) =>
        type === 'code.run_turn' && payload.clientMsgId === 'modern-r8-follow'));
      expect(follow.payload.contextExclusion).toBeUndefined();
      await hub.handleQueueAck({
        sessionId: child.childSessionId, clientMsgId: 'modern-r8-follow',
        runId: 'modern-r8-second', leaseToken: follow.payload.leaseToken,
      });
      expect(await bundle.subagentOrchestrator.listSubagents(child.childSessionId))
        .toMatchObject([{ id: grandchild.run.id, status: 'running' }]);
      const settled = vi.fn(bundle.workerHub.hooks.onTurnTerminal!);
      bundle.workerHub.hooks.onTurnTerminal = settled;
      await hub.handleCodeStream({
        sessionId: child.childSessionId, clientMsgId: 'modern-r8-follow', eventId: 'modern-r8-follow-failed',
        runId: 'modern-r8-second', kind: 'error', content: '追问失败',
      });
      expect(settled).toHaveBeenCalledOnce();
      await settled.mock.results[0]?.value;
      expect(await bundle.subagentOrchestrator.listSubagents(child.childSessionId))
        .toMatchObject([{ id: grandchild.run.id, status: 'canceled' }]);
      expect(sent).toContainEqual({ type: 'code.abort_session', payload: {
        sessionId: grandchild.childSessionId, stopEpoch: '1',
      } });

      // 非空排除与损坏存量仍拦截直发/队列。
      const nonEmpty = await bundle.app.inject({
        method: 'POST', url: `/api/v1/code/sessions/${parentId}/messages`, headers: auth,
        payload: { content: '非空排除', clientMsgId: 'modern-nonempty', workflowSkill: 'wf-execute',
          contextExclusion: { scopeKey: await scopeKey(parentId), prefsRevision: '0',
            onceExcludedIds: ['builtin.skill:wf-execute'] } },
      });
      expect(nonEmpty.statusCode).toBe(409);
      expect(nonEmpty.json().error.code).toBe('CONTEXT_EXCLUSION_UNSUPPORTED');
      const corruptId = randomUUID();
      await bundle.dbContext.query(`INSERT INTO code_messages (code_session_id, sender_type, workflow_skill,
          workflow_mode, content, client_msg_id, dispatch_transport_state, dispatch_changed_at, context_exclusion_snapshot)
        VALUES ($1, 'owner', 'wf-execute', 'nbot', '损坏存量', $2, 'unstarted', NOW(), '{"v":1,"scopeKey":"bad"}'::jsonb)`,
      [parentId, corruptId]);
      const corrupt = await bundle.app.inject({
        method: 'POST', url: `/api/v1/code/sessions/${parentId}/messages`, headers: auth,
        payload: { content: '损坏存量', clientMsgId: corruptId, workflowSkill: 'wf-execute' },
      });
      expect(corrupt.statusCode).toBe(409);
      expect(corrupt.json().error.code).toBe('CONTEXT_EXCLUSION_UNSUPPORTED');
      const corruptSessionId = randomUUID();
      await bundle.dbContext.query(`INSERT INTO code_sessions
          (id, project_id, agent_id, title, status, permission_mode, runtime_kind)
        VALUES ($1, $2, 'codex', '损坏队列会话', 'idle', 'approval', 'acp')`, [corruptSessionId, projectId]);
      const corruptQueueId = randomUUID();
      await bundle.dbContext.query(`INSERT INTO code_send_queue (code_session_id, client_msg_id, content,
          workflow_skill, status, position, context_exclusion_snapshot)
        VALUES ($1, $2, '损坏队列', 'wf-execute', 'queued', 1, '{"v":1,"scopeKey":"bad"}'::jsonb)`, [corruptSessionId, corruptQueueId]);
      const runsBefore = sent.filter(({ type }) => type === 'code.run_turn').length;
      expect(await bundle.codeSendDispatcher.dispatchNext(corruptSessionId)).toBe('blocked');
      expect(sent.filter(({ type }) => type === 'code.run_turn').length).toBe(runsBefore);
    } finally {
      await bundle.close();
    }
  });
});
