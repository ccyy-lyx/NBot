/**
 * M2 第 1 轮审查回修定向回归（M2-ENG-04、M2-ENG-05、M2-BIZ-06）
 * 使用真实 Fastify Hub、隔离数据库与回环 WebSocket 协议 Worker，验证外部通知脱敏、
 * 跨安装/换连接提问答复归属，以及超出明细分页上限的有效待办精确查找。
 */
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { createApp } from '../src/app.js';
import { dispatchDatabaseUrl } from './dispatchDatabase.js';

type Frame = {
  type: string;
  reqId?: string;
  method?: string;
  params?: Record<string, unknown>;
  payload?: Record<string, unknown>;
  ok?: boolean;
  data?: unknown;
  error?: string;
};

type RpcHandler = (params: Record<string, unknown>, frame: Frame) => unknown | Promise<unknown>;

interface WorkerConnection {
  ws: WebSocket;
  frames: Frame[];
  installId: string;
  nodeKey: string;
  receiptStoreId: string;
  rpc: Map<string, RpcHandler>;
  send(type: string, payload: Record<string, unknown>): void;
}

async function waitFor<T>(fn: () => T | Promise<T | null | undefined>, timeoutMs = 8000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() >= deadline) throw new Error('等待条件超时');
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
}

async function withReviewFixture(
  run: (fixture: Awaited<ReturnType<typeof makeReviewFixture>>) => Promise<void>
) {
  const home = await mkdtemp(path.join(tmpdir(), 'nbot-review-fixes-'));
  vi.stubEnv('NBOT_HOME', home);
  const sockets: WebSocket[] = [];
  const bundles: Array<Awaited<ReturnType<typeof createApp>>> = [];
  try {
    await run(await makeReviewFixture(home, sockets, bundles));
  } finally {
    for (const ws of sockets) ws.terminate();
    for (const bundle of bundles.reverse()) await bundle.close();
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  }
}

async function makeReviewFixture(
  home: string,
  sockets: WebSocket[],
  bundles: Array<Awaited<ReturnType<typeof createApp>>>
) {
  const workerToken = randomUUID();
  const jwtSecret = randomUUID();
  const configured = await dispatchDatabaseUrl();
  const databaseUrl =
    configured === 'pglite://memory' ? `pglite://${path.join(home, 'db')}` : configured;
  const bundle = await createApp({
    databaseUrl,
    jwtSecret,
    workerToken,
    masterKey: randomUUID(),
    logger: false,
    enableBackupScheduler: false,
    workerGraceMs: 60,
  });
  bundles.push(bundle);
  const address = (await bundle.app.listen({ host: '127.0.0.1', port: 0 })).replace(/^http/, 'ws');

  const owner = await bundle.app.inject({
    method: 'POST',
    url: '/api/v1/auth/setup-owner',
    payload: {
      username: 'review_owner',
      displayName: 'Owner',
      password: `Test-${randomUUID()}`,
    },
  });
  expect(owner.statusCode).toBe(201);
  const ownerToken: string = owner.json().data.accessToken;
  const ownerId: string = owner.json().data.user.id;
  const request = (
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE' | 'PUT',
    url: string,
    payload?: object,
    token = ownerToken
  ) =>
    bundle.app.inject({
      method,
      url,
      payload,
      headers: { authorization: `Bearer ${token}` },
    });

  const invite = await request('POST', '/api/v1/family/invites', { maxUses: 1 });
  const family = await request('POST', '/api/v1/auth/join-invite', {
    username: 'review_family',
    displayName: 'Family',
    password: `Test-${randomUUID()}`,
    inviteCode: invite.json().data.code,
  });
  expect(family.statusCode).toBe(201);
  const familyToken: string = family.json().data.accessToken;

  async function connectWorker(
    installId: string,
    options?: { nodeKey?: string; receiptStoreId?: string; rpc?: Map<string, RpcHandler> }
  ): Promise<WorkerConnection> {
    const nodeKey = options?.nodeKey ?? 'primary-pc';
    const receiptStoreId = options?.receiptStoreId ?? randomUUID();
    const rpc = options?.rpc ?? new Map<string, RpcHandler>();
    const ws = new WebSocket(`${address}/ws/worker`, {
      headers: { 'x-worker-token': workerToken },
    });
    sockets.push(ws);
    const frames: Frame[] = [];
    ws.on('message', (raw) => {
      const frame = JSON.parse(raw.toString()) as Frame;
      frames.push(frame);
      if (frame.type !== 'rpc.request' || !frame.reqId) return;
      const handler = rpc.get(frame.method ?? '');
      const reply = (data: unknown, ok = true, error?: string) => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'rpc.response', reqId: frame.reqId, ok, data, error }));
        }
      };
      if (!handler) {
        reply({});
        return;
      }
      void Promise.resolve()
        .then(() => handler(frame.params ?? {}, frame))
        .then(
          (data) => reply(data),
          (error) => reply(undefined, false, error instanceof Error ? error.message : String(error))
        );
    });
    await new Promise<void>((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    ws.send(
      JSON.stringify({
        type: 'worker.hello',
        payload: {
          installId,
          nodeKey,
          agents: { codex: { ready: true } },
          dispatchProtocol: 1,
          receiptStoreId,
        },
      })
    );
    await vi.waitFor(
      async () => {
        const rows = await bundle.dbContext.query<{ id: string }>(
          'SELECT id FROM worker_nodes WHERE install_id = $1',
          [installId]
        );
        expect(rows[0]?.id).toBeTruthy();
        expect(bundle.workerHub.getActiveNodeId()).toBe(rows[0].id);
        // 同安装重连时 nodeId 不变，必须等到本次新连接已收到授权同步且 Hub 队列就绪。
        expect(frames.some((frame) => frame.type === 'rpc.request' && frame.method === 'projects.sync_dirs')).toBe(true);
        expect(bundle.workerHub.isQueueDispatchReady()).toBe(true);
      },
      { timeout: 5000 }
    );
    return {
      ws,
      frames,
      installId,
      nodeKey,
      receiptStoreId,
      rpc,
      send(type, payload) {
        ws.send(JSON.stringify({ type, payload }));
      },
    };
  }

  const createProjectAndSession = async (worker: WorkerConnection, title = 'Review session') => {
    const projectPath = path.join(home, `project-${randomUUID()}`);
    await mkdir(projectPath);
    const projectRes = await request('POST', '/api/v1/code/projects', {
      name: `Review project ${worker.installId.slice(0, 8)}`,
      absPath: projectPath,
    });
    expect(projectRes.statusCode).toBe(201);
    const projectId: string = projectRes.json().data.id;
    const sessionRes = await request('POST', '/api/v1/code/sessions', {
      projectId,
      agentId: 'codex',
      permissionMode: 'approval',
      runtimeKind: 'acp',
      title,
    });
    expect(sessionRes.statusCode).toBe(201);
    return { projectId, sessionId: sessionRes.json().data.id as string };
  };

  const activate = async (sessionId: string, dispatchSeq = '1') => {
    const clientMsgId = randomUUID();
    const runId = randomUUID();
    await bundle.dbContext.query(
      `UPDATE code_sessions SET status='running', dispatch_seq=$2, active_dispatch_seq=$2,
         active_dispatch_client_msg_id=$3, active_run_id=$4 WHERE id=$1`,
      [sessionId, dispatchSeq, clientMsgId, runId]
    );
    await bundle.dbContext.query(
      `INSERT INTO code_messages
         (code_session_id,sender_type,content,client_msg_id,dispatch_seq,dispatch_transport_state,dispatch_run_id)
       VALUES ($1,'owner','test',$2,$3,'invoked',$4)`,
      [sessionId, clientMsgId, dispatchSeq, runId]
    );
    return { sessionId, clientMsgId, runId, dispatchSeq };
  };

  const snapshot = async () => {
    const res = await request('GET', '/api/v1/code/attention');
    expect(res.statusCode).toBe(200);
    return res.json().data as {
      revision: string;
      pending: Array<{ id: string; kind: string; sourceId: string | null }>;
      counts: { pendingCount: number };
    };
  };

  return {
    get db() {
      return bundle.dbContext;
    },
    get bundle() {
      return bundle;
    },
    home,
    ownerToken,
    ownerId,
    familyToken,
    request,
    connectWorker,
    createProjectAndSession,
    activate,
    snapshot,
  };
}

it('M2-ENG-04 sends only fixed safe approval summaries to ntfy, Feishu, WeCom and generic webhooks', async () => {
  const synthetic = {
    sessionTitle: `SYNTH_SESSION_TITLE_${randomUUID()}`,
    projectName: `SYNTH_PROJECT_NAME_${randomUUID()}`,
    commandCredential: `SYNTH_COMMAND_CREDENTIAL_${randomUUID()}`,
    absPath: `C:/Synthetic/Users/SYNTH_PATH_${randomUUID()}/secret.txt`,
  };
  const received: Array<{
    path: string;
    method: string;
    headers: http.IncomingHttpHeaders;
    body: string;
  }> = [];
  const receiver = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    received.push({
      path: req.url ?? '',
      method: req.method ?? '',
      headers: req.headers,
      body: Buffer.concat(chunks).toString('utf8'),
    });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  const receiverPort = await new Promise<number>((resolve, reject) => {
    receiver.once('error', reject);
    receiver.listen(0, '127.0.0.1', () => {
      const addr = receiver.address();
      resolve(typeof addr === 'object' && addr ? addr.port : 0);
    });
  });

  try {
    await withReviewFixture(async (f) => {
      const ntfySecret = `SYNTH_NTFY_SECRET_${randomUUID()}`;
      const webhookSecret = `SYNTH_WEBHOOK_SECRET_${randomUUID()}`;
      const channels = [
        { channelType: 'ntfy', name: 'ntfy', endpoint: `http://127.0.0.1:${receiverPort}/ntfy`, secret: ntfySecret },
        { channelType: 'feishu_webhook', name: 'feishu', endpoint: `http://127.0.0.1:${receiverPort}/feishu` },
        { channelType: 'wecom_webhook', name: 'wecom', endpoint: `http://127.0.0.1:${receiverPort}/wecom` },
        { channelType: 'generic_webhook', name: 'generic', endpoint: `http://127.0.0.1:${receiverPort}/generic`, secret: webhookSecret },
      ] as const;
      for (const channel of channels) {
        const res = await f.request('PUT', '/api/v1/settings/notifications', { ...channel, enabled: true });
        expect(res.statusCode).toBe(201);
        expect(JSON.stringify(res.json())).not.toContain('secret');
      }

      // 配置鉴权保留：家人不可读或改通知配置，主人仍看到脱敏端点与 hasSecret。
      expect((await f.request('GET', '/api/v1/settings/notifications', undefined, f.familyToken)).statusCode).toBe(403);
      expect((await f.request('PUT', '/api/v1/settings/notifications', {
        channelType: 'generic_webhook', name: 'x', endpoint: `http://127.0.0.1:${receiverPort}/x`, enabled: true,
      }, f.familyToken)).statusCode).toBe(403);
      const configured = await f.request('GET', '/api/v1/settings/notifications');
      expect(configured.statusCode).toBe(200);
      expect(configured.json().data.items).toHaveLength(4);
      expect(JSON.stringify(configured.json())).not.toContain(ntfySecret);
      expect(JSON.stringify(configured.json())).not.toContain(webhookSecret);
      expect(configured.json().data.items.find((item: { channelType: string }) => item.channelType === 'generic_webhook').hasSecret).toBe(true);

      const installId = randomUUID();
      const worker = await f.connectWorker(installId);
      const { sessionId } = await f.createProjectAndSession(worker, synthetic.sessionTitle);
      // 项目名来自真实创建接口，同时带合成自由文本标记。
      await f.db.query('UPDATE authorized_projects SET name = $2 WHERE id = (SELECT project_id FROM code_sessions WHERE id = $1)', [sessionId, synthetic.projectName]);
      const target = await f.activate(sessionId);
      worker.send('code.approval.requested', {
        ...target,
        workerReqId: randomUUID(),
        actionType: 'terminal_exec',
        commandText: `node scripts/print-secret.js --token ${synthetic.commandCredential}`,
        targetPath: synthetic.absPath,
      });
      const approval = await waitFor(async () => {
        const rows = await f.db.query<{ id: string }>(
          `SELECT a.id FROM code_approvals a WHERE a.code_session_id = $1 AND a.status = 'pending'`,
          [sessionId]
        );
        return rows[0]?.id ? rows[0] : null;
      });
      await waitFor(() => (received.length >= 3 ? true : null), 5000);
      await f.bundle.backupNotifier.waitForIdle();
      expect(received).toHaveLength(4);
      expect(new Set(received.map(({ path: p }) => p))).toEqual(
        new Set(['/ntfy', '/feishu', '/wecom', '/generic'])
      );
      const forbidden = [
        synthetic.sessionTitle,
        synthetic.projectName,
        synthetic.commandCredential,
        synthetic.absPath,
        'C:/Synthetic',
        'print-secret.js',
        'sessionTitle',
        'projectName',
        'targetSummary',
        'commandText',
        'targetPath',
      ];
      for (const request of received) {
        expect(request.method).toBe('POST');
        const surface = JSON.stringify({ url: request.path, headers: request.headers, body: request.body });
        for (const marker of forbidden) expect(surface).not.toContain(marker);
      }
      const fixedTitle = 'NBot Code Approval';
      const ntfy = received.find(({ path: p }) => p === '/ntfy')!;
      expect(ntfy.headers.authorization).toBe(`Bearer ${ntfySecret}`);
      expect(ntfy.headers.title).toBe(fixedTitle);
      expect(ntfy.body).toContain('执行终端命令');
      expect(ntfy.body).toContain(approval.id);

      const feishu = JSON.parse(received.find(({ path: p }) => p === '/feishu')!.body);
      expect(feishu.msg_type).toBe('text');
      expect(feishu.content.text).toContain(fixedTitle);
      expect(feishu.content.text).toContain('执行终端命令');
      expect(feishu.content.text).toContain(approval.id);

      const wecom = JSON.parse(received.find(({ path: p }) => p === '/wecom')!.body);
      expect(wecom.msgtype).toBe('text');
      expect(wecom.text.content).toContain(fixedTitle);
      expect(wecom.text.content).toContain('执行终端命令');
      expect(wecom.text.content).toContain(approval.id);

      const genericReq = received.find(({ path: p }) => p === '/generic')!;
      expect(genericReq.headers['x-nbot-webhook-secret']).toBe(webhookSecret);
      const generic = JSON.parse(genericReq.body);
      expect(generic).toEqual({
        event: 'code.approval.requested',
        title: fixedTitle,
        message: expect.stringContaining('执行终端命令'),
        approvalId: approval.id,
        actionType: 'terminal_exec',
      });
      expect(generic.message).toContain(approval.id);

      // 原审批页权限与详情保留：主人仍可读原命令/路径，家人仍被拒绝。
      const ownerDetail = await f.request('GET', `/api/v1/code/approvals?sessionId=${sessionId}`);
      expect(ownerDetail.statusCode).toBe(200);
      expect(ownerDetail.json().data.items[0]).toMatchObject({
        id: approval.id,
        targetPath: synthetic.absPath,
        commandText: `node scripts/print-secret.js --token ${synthetic.commandCredential}`,
      });
      expect((await f.request('GET', `/api/v1/code/approvals?sessionId=${sessionId}`, undefined, f.familyToken)).statusCode).toBe(403);
    });
  } finally {
    await new Promise<void>((resolve) => {
      receiver.closeAllConnections();
      receiver.close(() => resolve());
    });
  }
}, 45_000);

it('M2-ENG-05 rejects answering an old session question on a foreign install with zero RPC frames and preserves the item', async () => {
  await withReviewFixture(async (f) => {
    const rpcA = new Map<string, RpcHandler>();
    const rpcB = new Map<string, RpcHandler>();
    const workerA1 = await f.connectWorker(randomUUID(), { rpc: rpcA });
    const { sessionId } = await f.createProjectAndSession(workerA1);
    const target = await f.activate(sessionId);
    const reqId = randomUUID();
    workerA1.send('code.question.requested', {
      ...target,
      reqId,
      title: '旧会话待回答',
      questions: [],
    });
    const question = await waitFor(async () => {
      const rows = await f.db.query<{ id: string }>(
        'SELECT id FROM code_questions WHERE code_session_id = $1 AND req_id = $2',
        [sessionId, reqId]
      );
      return rows[0]?.id ? rows[0] : null;
    });
    const before = await f.snapshot();
    expect(before.pending.some(({ sourceId }) => sourceId === question.id)).toBe(true);
    const revisionBefore = before.revision;

    // 另一安装先完成注册并接管在线连接。
    const workerB = await f.connectWorker(randomUUID(), { rpc: rpcB });
    const [ownerNode] = await f.db.query<{ worker_node_id: string }>(
      'SELECT worker_node_id FROM authorized_projects WHERE id = (SELECT project_id FROM code_sessions WHERE id = $1)',
      [sessionId]
    );
    const [nodeA] = await f.db.query<{ id: string }>(
      'SELECT id FROM worker_nodes WHERE install_id = $1',
      [workerA1.installId]
    );
    expect(ownerNode.worker_node_id).toBe(nodeA.id);
    expect(f.bundle.workerHub.getActiveNodeId()).not.toBe(nodeA.id);

    const blocked = await f.request('POST', `/api/v1/code/questions/${question.id}/answer`, {
      answers: [{ questionId: 'q1', text: 'wrong install answer' }],
    });
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json().error.code).toBe('VALIDATION_ERROR');
    expect(workerB.frames.filter((frame) => frame.method === 'code.answer_question')).toEqual([]);
    expect(workerA1.frames.filter((frame) => frame.method === 'code.answer_question')).toEqual([]);
    const afterBlocked = await f.db.query<{ status: string; answers_json: unknown }>(
      'SELECT status, answers_json FROM code_questions WHERE id = $1',
      [question.id]
    );
    expect(afterBlocked).toEqual([{ status: 'pending', answers_json: null }]);
    expect(await f.db.query(
      `SELECT settled_at, settled_reason FROM code_attention_events WHERE code_session_id = $1 AND source_id = $2`,
      [sessionId, question.id]
    )).toEqual([{ settled_at: null, settled_reason: null }]);
    expect((await f.snapshot()).revision).toBe(revisionBefore);
    expect((await f.snapshot()).pending.some(({ sourceId }) => sourceId === question.id)).toBe(true);

    // 原安装重连后可正常处理；成功只发一帧，重复答复不再下发也不重复结清。
    const rpcA2 = new Map<string, RpcHandler>([
      ['code.answer_question', () => ({ answered: true })],
    ]);
    const workerA2 = await f.connectWorker(workerA1.installId, { rpc: rpcA2 });
    const ok = await f.request('POST', `/api/v1/code/questions/${question.id}/answer`, {
      answers: [{ questionId: 'q1', text: 'original install answer' }],
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().data.status).toBe('answered');
    expect(workerA2.frames.filter((frame) => frame.method === 'code.answer_question')).toHaveLength(1);
    expect(workerB.frames.filter((frame) => frame.method === 'code.answer_question')).toEqual([]);
    const duplicate = await f.request('POST', `/api/v1/code/questions/${question.id}/answer`, {
      answers: [{ questionId: 'q1', text: 'duplicate' }],
    });
    expect(duplicate.statusCode).toBe(409);
    expect(duplicate.json().error.code).toBe('ALREADY_RESOLVED');
    expect(workerA2.frames.filter((frame) => frame.method === 'code.answer_question')).toHaveLength(1);
    expect(await f.db.query(
      `SELECT settled_reason FROM code_attention_events WHERE code_session_id = $1 AND source_id = $2`,
      [sessionId, question.id]
    )).toEqual([{ settled_reason: 'source_resolved' }]);
    expect((await f.snapshot()).revision).toBe(String(BigInt(revisionBefore) + 1n));
  });
}, 45_000);

it('M2-ENG-05 keeps the question pending across same-install connection replacement and still closes on genuine worker rejection', async () => {
  await withReviewFixture(async (f) => {
    let releaseAnswer: (() => void) | undefined;
    const answerGate = new Promise<void>((resolve) => {
      releaseAnswer = resolve;
    });
    const rpcA1 = new Map<string, RpcHandler>([
      [
        'code.answer_question',
        async () => {
          await answerGate;
          return { answered: true };
        },
      ],
    ]);
    const installId = randomUUID();
    const receiptStoreId = randomUUID();
    const workerA1 = await f.connectWorker(installId, { receiptStoreId, rpc: rpcA1 });
    const { sessionId } = await f.createProjectAndSession(workerA1);
    const target = await f.activate(sessionId);
    const reqId = randomUUID();
    workerA1.send('code.question.requested', {
      ...target,
      reqId,
      title: '同安装换线待回答',
      questions: [],
    });
    const question = await waitFor(async () => {
      const rows = await f.db.query<{ id: string }>(
        'SELECT id FROM code_questions WHERE code_session_id = $1 AND req_id = $2',
        [sessionId, reqId]
      );
      return rows[0]?.id ? rows[0] : null;
    });
    const revisionBefore = (await f.snapshot()).revision;

    // 同安装换线发生在答复 RPC 已发出但尚未回应时：新连接不得收到错误目标的答复帧，原问题仍待回答。
    const pendingAnswer = f.request('POST', `/api/v1/code/questions/${question.id}/answer`, {
      answers: [{ questionId: 'q1', text: 'in flight' }],
    });
    await vi.waitFor(
      () => expect(workerA1.frames.some((frame) => frame.method === 'code.answer_question')).toBe(true),
      { timeout: 5000 }
    );
    const rpcA2 = new Map<string, RpcHandler>([
      ['code.answer_question', () => ({ answered: true })],
    ]);
    const workerA2 = await f.connectWorker(installId, { receiptStoreId, rpc: rpcA2 });
    const failed = await pendingAnswer;
    expect(failed.statusCode).toBe(409);
    expect(workerA2.frames.filter((frame) => frame.method === 'code.answer_question')).toEqual([]);
    expect(await f.db.query('SELECT status, answers_json FROM code_questions WHERE id = $1', [question.id]))
      .toEqual([{ status: 'pending', answers_json: null }]);
    expect(await f.db.query(
      'SELECT settled_at, settled_reason FROM code_attention_events WHERE code_session_id = $1 AND source_id = $2',
      [sessionId, question.id]
    )).toEqual([{ settled_at: null, settled_reason: null }]);
    expect((await f.snapshot()).revision).toBe(revisionBefore);
    (releaseAnswer as (() => void) | undefined)?.();

    // 同安装新连接重试成功。
    const retry = await f.request('POST', `/api/v1/code/questions/${question.id}/answer`, {
      answers: [{ questionId: 'q1', text: 'after replacement' }],
    });
    expect(retry.statusCode).toBe(200);
    expect(workerA2.frames.filter((frame) => frame.method === 'code.answer_question')).toHaveLength(1);

    // 真正业务拒绝：Worker 明确返回 ok:false，沿用关闭原提问并结清提醒的既有语义。
    const reqId2 = randomUUID();
    workerA2.send('code.question.requested', {
      ...target,
      reqId: reqId2,
      title: '业务拒绝待回答',
      questions: [],
    });
    const question2 = await waitFor(async () => {
      const rows = await f.db.query<{ id: string }>(
        'SELECT id FROM code_questions WHERE code_session_id = $1 AND req_id = $2',
        [sessionId, reqId2]
      );
      return rows[0]?.id ? rows[0] : null;
    });
    rpcA2.set('code.answer_question', () => {
      throw new Error('该提问已关闭或不属于当前会话');
    });
    const rejected = await f.request('POST', `/api/v1/code/questions/${question2.id}/answer`, {
      answers: [{ questionId: 'q1', text: 'stale' }],
    });
    expect(rejected.statusCode).toBe(500);
    expect(workerA2.frames.filter((frame) => frame.method === 'code.answer_question')).toHaveLength(2);
    const [closed] = await f.db.query<{ status: string; closed_reason: string | null }>(
      'SELECT status, closed_reason FROM code_questions WHERE id = $1',
      [question2.id]
    );
    expect(closed.status).toBe('closed');
    expect(closed.closed_reason).toContain('该提问已关闭或不属于当前会话');
    expect(await f.db.query(
      'SELECT settled_reason FROM code_attention_events WHERE code_session_id = $1 AND source_id = $2',
      [sessionId, question2.id]
    )).toEqual([{ settled_reason: 'source_invalid' }]);
  });
}, 45_000);

it('M2-ENG-05 keeps the approval install guard, zero wrong-target decision frame and allows original install reconnect', async () => {
  await withReviewFixture(async (f) => {
    const workerA1 = await f.connectWorker(randomUUID());
    const { sessionId } = await f.createProjectAndSession(workerA1);
    const target = await f.activate(sessionId);
    const workerReqId = randomUUID();
    workerA1.send('code.approval.requested', {
      ...target,
      workerReqId,
      actionType: 'file_write',
      targetPath: 'C:/Synthetic/approval-target.txt',
    });
    const approval = await waitFor(async () => {
      const rows = await f.db.query<{ id: string }>(
        'SELECT id FROM code_approvals WHERE code_session_id = $1 AND worker_req_id = $2',
        [sessionId, workerReqId]
      );
      return rows[0]?.id ? rows[0] : null;
    });
    const revisionBefore = (await f.snapshot()).revision;

    const workerB = await f.connectWorker(randomUUID());
    const blocked = await f.request('POST', `/api/v1/code/approvals/${approval.id}/decision`, {
      decision: 'approve',
    });
    expect(blocked.statusCode).toBe(409);
    expect(workerB.frames.filter((frame) => frame.type === 'code.approval_decision')).toEqual([]);
    expect(await f.db.query('SELECT status FROM code_approvals WHERE id = $1', [approval.id]))
      .toEqual([{ status: 'pending' }]);
    expect(await f.db.query(
      'SELECT settled_at, settled_reason FROM code_attention_events WHERE code_session_id = $1 AND source_id = $2',
      [sessionId, approval.id]
    )).toEqual([{ settled_at: null, settled_reason: null }]);
    expect((await f.snapshot()).revision).toBe(revisionBefore);

    const workerA2 = await f.connectWorker(workerA1.installId);
    const ok = await f.request('POST', `/api/v1/code/approvals/${approval.id}/decision`, {
      decision: 'approve',
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().data.status).toBe('approved');
    await vi.waitFor(
      () => expect(workerA2.frames.filter((frame) => frame.type === 'code.approval_decision')).toHaveLength(1),
      { timeout: 5000 }
    );
    const duplicate = await f.request('POST', `/api/v1/code/approvals/${approval.id}/decision`, {
      decision: 'approve',
    });
    expect(duplicate.statusCode).toBe(409);
    expect(duplicate.json().error.code).toBe('ALREADY_RESOLVED');
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(workerA2.frames.filter((frame) => frame.type === 'code.approval_decision')).toHaveLength(1);
    expect(await f.db.query(
      'SELECT settled_reason FROM code_attention_events WHERE code_session_id = $1 AND source_id = $2',
      [sessionId, approval.id]
    )).toEqual([{ settled_reason: 'source_resolved' }]);
    expect((await f.snapshot()).revision).toBe(String(BigInt(revisionBefore) + 1n));
  });
}, 45_000);

it('M2-BIZ-06 exact sourceId lookup finds valid items beyond the 100/50 read limits while preserving old calls, paging and visibility', async () => {
  await withReviewFixture(async (f) => {
    const worker = await f.connectWorker(randomUUID());
    const { sessionId } = await f.createProjectAndSession(worker);
    const target = await f.activate(sessionId);
    worker.send('code.approval.requested', {
      ...target,
      workerReqId: randomUUID(),
      actionType: 'terminal_exec',
      commandText: 'echo oldest-approval',
    });
    const approvalId = await waitFor(async () => {
      const rows = await f.db.query<{ id: string }>(
        'SELECT id FROM code_approvals WHERE code_session_id = $1 AND status = $2',
        [sessionId, 'pending']
      );
      return rows[0]?.id ? rows[0].id : null;
    });
    const questionReqId = randomUUID();
    worker.send('code.question.requested', {
      ...target,
      reqId: questionReqId,
      title: 'oldest question',
      questions: [],
    });
    const questionId = await waitFor(async () => {
      const rows = await f.db.query<{ id: string }>(
        'SELECT id FROM code_questions WHERE code_session_id = $1 AND req_id = $2',
        [sessionId, questionReqId]
      );
      return rows[0]?.id ? rows[0].id : null;
    });
    // 将两个真实来源放到更早时间，再补足超出 100/50 明细页限的较新有效待办。
    await f.db.query(`UPDATE code_approvals SET created_at = NOW() - INTERVAL '2 hours' WHERE id = $1`, [approvalId]);
    await f.db.query(`UPDATE code_questions SET created_at = NOW() - INTERVAL '2 hours' WHERE id = $1`, [questionId]);
    await f.db.query(
      `INSERT INTO code_approvals (code_session_id, worker_req_id, action_type, status, created_at)
       SELECT $1, 'bulk-review-apv-' || g::text, 'file_write', 'pending', NOW() + (g::text || ' seconds')::interval
       FROM generate_series(1, 104) g`,
      [sessionId]
    );
    await f.db.query(
      `INSERT INTO code_questions (code_session_id, req_id, title, questions_json, status, created_at)
       SELECT $1, 'bulk-review-q-' || g::text, 'bulk', '[]'::jsonb, 'pending', NOW() + (g::text || ' seconds')::interval
       FROM generate_series(1, 54) g`,
      [sessionId]
    );

    // 旧调用与默认分页保持不变：审批仍最多 100 条、会话提问仍最多 50 条，最早的有效目标不在默认页内。
    const defaultApprovals = await f.request('GET', `/api/v1/code/approvals?sessionId=${sessionId}`);
    expect(defaultApprovals.statusCode).toBe(200);
    expect(defaultApprovals.json().data.items).toHaveLength(100);
    expect(defaultApprovals.json().data.items.some((item: { id: string }) => item.id === approvalId)).toBe(false);
    const defaultQuestions = await f.request('GET', `/api/v1/code/sessions/${sessionId}/questions?status=pending`);
    expect(defaultQuestions.statusCode).toBe(200);
    expect(defaultQuestions.json().data.items).toHaveLength(50);
    expect(defaultQuestions.json().data.items.some((item: { id: string }) => item.id === questionId)).toBe(false);

    // 按获权会话 + sourceId 精确找回原事项，响应信封与 DTO 类型不变。
    const exactApproval = await f.request(
      'GET',
      `/api/v1/code/approvals?sessionId=${sessionId}&sourceId=${approvalId}`
    );
    expect(exactApproval.statusCode).toBe(200);
    expect(exactApproval.json().ok).toBe(true);
    expect(exactApproval.json().data.items).toHaveLength(1);
    expect(exactApproval.json().data.items[0]).toMatchObject({
      id: approvalId,
      codeSessionId: sessionId,
      status: 'pending',
      actionType: 'terminal_exec',
      commandText: 'echo oldest-approval',
    });
    const exactQuestion = await f.request(
      'GET',
      `/api/v1/code/sessions/${sessionId}/questions?status=pending&sourceId=${questionId}`
    );
    expect(exactQuestion.statusCode).toBe(200);
    expect(exactQuestion.json().ok).toBe(true);
    expect(exactQuestion.json().data.items).toHaveLength(1);
    expect(exactQuestion.json().data.items[0]).toMatchObject({
      id: questionId,
      codeSessionId: sessionId,
      status: 'pending',
      title: 'oldest question',
    });

    // 错会话、缺会话参数与非法 UUID 不返回事项且不泄露存在性。
    const { sessionId: otherSessionId } = await f.createProjectAndSession(worker);
    const wrongSessionApproval = await f.request(
      'GET',
      `/api/v1/code/approvals?sessionId=${otherSessionId}&sourceId=${approvalId}`
    );
    expect(wrongSessionApproval.statusCode).toBe(200);
    expect(wrongSessionApproval.json().data.items).toEqual([]);
    const wrongSessionQuestion = await f.request(
      'GET',
      `/api/v1/code/sessions/${otherSessionId}/questions?sourceId=${questionId}`
    );
    expect(wrongSessionQuestion.statusCode).toBe(200);
    expect(wrongSessionQuestion.json().data.items).toEqual([]);
    const missingSession = await f.request('GET', `/api/v1/code/approvals?sourceId=${approvalId}`);
    expect(missingSession.statusCode).toBe(400);
    expect(missingSession.json().error.code).toBe('VALIDATION_ERROR');
    const badUuid = await f.request(
      'GET',
      `/api/v1/code/sessions/${sessionId}/questions?sourceId=not-a-uuid`
    );
    expect(badUuid.statusCode).toBe(400);
    expect(badUuid.json().error.code).toBe('VALIDATION_ERROR');

    // 家人无权读取精确事项。
    expect((await f.request(
      'GET',
      `/api/v1/code/approvals?sessionId=${sessionId}&sourceId=${approvalId}`,
      undefined,
      f.familyToken
    )).statusCode).toBe(403);
    expect((await f.request(
      'GET',
      `/api/v1/code/sessions/${sessionId}/questions?sourceId=${questionId}`,
      undefined,
      f.familyToken
    )).statusCode).toBe(403);

    // 归档会话及取消归档后（已过归档截止点）不再作为有效事项返回。
    const { sessionId: archivedSessionId } = await f.createProjectAndSession(worker);
    const archivedApproval = randomUUID();
    const archivedQuestion = randomUUID();
    await f.db.query(
      `INSERT INTO code_approvals (id, code_session_id, worker_req_id, action_type, status, created_at)
       VALUES ($1, $2, $3, 'file_write', 'pending', NOW() - INTERVAL '1 hour')`,
      [archivedApproval, archivedSessionId, `archived-apv-${randomUUID()}`]
    );
    await f.db.query(
      `INSERT INTO code_questions (id, code_session_id, req_id, title, questions_json, status, created_at)
       VALUES ($1, $2, $3, 'archived question', '[]'::jsonb, 'pending', NOW() - INTERVAL '1 hour')`,
      [archivedQuestion, archivedSessionId, `archived-q-${randomUUID()}`]
    );
    const archiveRes = await f.request('POST', `/api/v1/code/sessions/${archivedSessionId}/archive`);
    expect(archiveRes.statusCode).toBe(200);
    for (const [url, id] of [
      [`/api/v1/code/approvals?sessionId=${archivedSessionId}&sourceId=${archivedApproval}`, archivedApproval],
      [`/api/v1/code/sessions/${archivedSessionId}/questions?sourceId=${archivedQuestion}`, archivedQuestion],
    ] as const) {
      const res = await f.request('GET', url);
      expect(res.statusCode).toBe(200);
      expect(res.json().data.items).toEqual([]);
      expect(res.json().data.items.some((item: { id: string }) => item.id === id)).toBe(false);
    }
    expect((await f.request('POST', `/api/v1/code/sessions/${archivedSessionId}/unarchive`)).statusCode).toBe(200);
    expect((await f.request(
      'GET',
      `/api/v1/code/approvals?sessionId=${archivedSessionId}&sourceId=${archivedApproval}`
    )).json().data.items).toEqual([]);
    expect((await f.request(
      'GET',
      `/api/v1/code/sessions/${archivedSessionId}/questions?sourceId=${archivedQuestion}`
    )).json().data.items).toEqual([]);

    // 结清后不再作为有效事项精确返回：审批作出决定、提问回答成功。
    const decided = await f.request('POST', `/api/v1/code/approvals/${approvalId}/decision`, {
      decision: 'approve',
    });
    expect(decided.statusCode).toBe(200);
    expect((await f.request(
      'GET',
      `/api/v1/code/approvals?sessionId=${sessionId}&sourceId=${approvalId}`
    )).json().data.items).toEqual([]);
    const answered = await f.request('POST', `/api/v1/code/questions/${questionId}/answer`, {
      answers: [{ questionId: 'q1', text: 'done' }],
    });
    expect(answered.statusCode).toBe(200);
    expect((await f.request(
      'GET',
      `/api/v1/code/sessions/${sessionId}/questions?status=pending&sourceId=${questionId}`
    )).json().data.items).toEqual([]);
    expect(await f.db.query(
      `SELECT settled_reason FROM code_attention_events WHERE code_session_id = $1 AND source_id = ANY($2::uuid[]) ORDER BY settled_reason`,
      [sessionId, [approvalId, questionId]]
    )).toEqual([{ settled_reason: 'source_resolved' }, { settled_reason: 'source_resolved' }]);

    // 失权：项目撤权删除会话后不返回，令牌版本失效返回 401 AUTH_REVOKED。
    const { projectId: revokedProjectId, sessionId: revokedSessionId } = await f.createProjectAndSession(worker);
    const revokedApproval = randomUUID();
    await f.db.query(
      `INSERT INTO code_approvals (id, code_session_id, worker_req_id, action_type, status)
       VALUES ($1, $2, $3, 'file_write', 'pending')`,
      [revokedApproval, revokedSessionId, `revoked-apv-${randomUUID()}`]
    );
    expect((await f.request('DELETE', `/api/v1/code/projects/${revokedProjectId}`)).statusCode).toBe(200);
    const afterRevoke = await f.request(
      'GET',
      `/api/v1/code/approvals?sessionId=${revokedSessionId}&sourceId=${revokedApproval}`
    );
    expect(afterRevoke.statusCode).toBe(200);
    expect(afterRevoke.json().data.items).toEqual([]);
    await f.db.query('UPDATE users SET token_version = token_version + 1 WHERE id = $1', [f.ownerId]);
    const revokedToken = await f.request(
      'GET',
      `/api/v1/code/approvals?sessionId=${sessionId}&sourceId=${approvalId}`
    );
    expect(revokedToken.statusCode).toBe(401);
    expect(revokedToken.json().error.code).toBe('AUTH_REVOKED');
  });
}, 60_000);
