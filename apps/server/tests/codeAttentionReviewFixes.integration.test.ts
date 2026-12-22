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
        reply(frame.method === 'projects.sync_dirs'
          ? { authorizedDirs: frame.params?.authorizedDirs, authorizationApplied: true } : {});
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
          authorizationSync: 3,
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
      counts: { pendingCount: number; unreadCount: number; ignoredPendingCount: number };
    };
  };

  // 连接真实主人实时通道，用来观察合法写入产生的业务帧及失败分支零帧。
  const connectClient = async (token = ownerToken) => {
    const ws = new WebSocket(`${address}/ws/client`);
    sockets.push(ws);
    const frames: Frame[] = [];
    ws.on('message', (raw) => frames.push(JSON.parse(raw.toString()) as Frame));
    await new Promise<void>((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    ws.send(JSON.stringify({ type: 'auth', token }));
    await vi.waitFor(
      () => expect(frames).toContainEqual(expect.objectContaining({ type: 'ws.connected' })),
      { timeout: 5000 }
    );
    return { ws, frames };
  };

  return {
    get db() {
      return bundle.dbContext;
    },
    get bundle() {
      return bundle;
    },
    home,
    address,
    ownerToken,
    ownerId,
    familyToken,
    request,
    connectClient,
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

    // S17 合同：结清后不再是活动卡，但带原 UUID 的获权读取保留真实只读历史（真实状态、cardClass=history）。
    const decided = await f.request('POST', `/api/v1/code/approvals/${approvalId}/decision`, {
      decision: 'approve',
    });
    expect(decided.statusCode).toBe(200);
    const decidedExact = await f.request(
      'GET',
      `/api/v1/code/approvals?sessionId=${sessionId}&sourceId=${approvalId}`
    );
    expect(decidedExact.statusCode).toBe(200);
    expect(decidedExact.json().data.items).toEqual([
      expect.objectContaining({ id: approvalId, status: 'approved', cardClass: 'history' }),
    ]);
    expect((await f.request(
      'GET',
      `/api/v1/code/approvals?sessionId=${sessionId}&sourceId=${approvalId}&status=pending`
    )).json().data.items).toEqual([]);
    const answered = await f.request('POST', `/api/v1/code/questions/${questionId}/answer`, {
      answers: [{ questionId: 'q1', text: 'done' }],
    });
    expect(answered.statusCode).toBe(200);
    const answeredExact = await f.request(
      'GET',
      `/api/v1/code/sessions/${sessionId}/questions?sourceId=${questionId}`
    );
    expect(answeredExact.statusCode).toBe(200);
    expect(answeredExact.json().data.items).toEqual([
      expect.objectContaining({ id: questionId, status: 'answered', cardClass: 'history' }),
    ]);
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

/** S17：在真实 Fastify/数据库/回环 Worker 上核对活动原卡、只读历史、旧 pending 与权限边界。 */
it('S17 活动原卡、只读历史与三种原单跨读取、决议、回答、自动放行和收件箱共用资格', async () => {
  await withReviewFixture(async (f) => {
    const worker = await f.connectWorker(randomUUID());
    const owner = await f.connectClient();
    const { sessionId } = await f.createProjectAndSession(worker, 'S17 active sources');
    const target = await f.activate(sessionId, '1');
    const approvalIds = new Map<string, string>();
    const sendApproval = async (input: {
      workerReqId: string; actionType?: string; commandText?: string; scope?: 'inside' | 'outside';
    }) => {
      worker.send('code.approval.requested', {
        ...target,
        workerReqId: input.workerReqId,
        actionType: input.actionType ?? 'terminal_exec',
        commandText: input.commandText ?? `echo ${input.workerReqId}`,
        scope: input.scope ?? 'inside',
      });
      const id = await waitFor(async () => {
        const rows = await f.db.query<{ id: string }>(
          'SELECT id FROM code_approvals WHERE code_session_id = $1 AND worker_req_id = $2',
          [sessionId, input.workerReqId]
        );
        return rows[0]?.id ?? null;
      });
      approvalIds.set(input.workerReqId, id);
      return id;
    };
    const sendQuestion = async (reqId: string, title: string) => {
      worker.send('code.question.requested', {
        ...target, reqId, title, questions: [{ id: 'q1', title: '选择', options: [] }],
      });
      return waitFor(async () => {
        const rows = await f.db.query<{ id: string }>(
          'SELECT id FROM code_questions WHERE code_session_id = $1 AND req_id = $2',
          [sessionId, reqId]
        );
        return rows[0]?.id ?? null;
      });
    };

    const activeReq = `s17-active-${randomUUID()}`;
    const activeApprovalId = await sendApproval({ workerReqId: activeReq, commandText: 'echo s17-active' });
    const activeQuestionId = await sendQuestion(`s17-q-${randomUUID()}`, '活动提问');
    await vi.waitFor(async () => {
      const snap = await f.snapshot();
      expect(snap.pending.map(({ sourceId }) => sourceId).sort()).toEqual(
        [activeApprovalId, activeQuestionId].sort()
      );
      expect(snap.counts.pendingCount).toBe(2);
    }, { timeout: 5000 });

    // 合法路径：真实决议/回答各产生一次协议帧和主人业务帧，重复请求不得重复外发或广播。
    const workerStart = worker.frames.length;
    const ownerStart = owner.frames.length;
    const decided = await f.request('POST', `/api/v1/code/approvals/${activeApprovalId}/decision`, {
      decision: 'approve', optionId: 'allow-1',
    });
    expect(decided.statusCode).toBe(200);
    expect(decided.json().data).toMatchObject({ approvalId: activeApprovalId, status: 'approved' });
    await vi.waitFor(() => {
      expect(worker.frames.slice(workerStart).filter(({ type, payload }) =>
        type === 'code.approval_decision' && payload?.workerReqId === activeReq)).toHaveLength(1);
      expect(owner.frames.slice(ownerStart).filter(({ type, payload }) =>
        type === 'code.approval.resolved' && payload?.approvalId === activeApprovalId)).toHaveLength(1);
    }, { timeout: 5000 });
    const duplicateDecision = await f.request('POST', `/api/v1/code/approvals/${activeApprovalId}/decision`, {
      decision: 'reject',
    });
    expect(duplicateDecision.statusCode).toBe(409);
    expect(duplicateDecision.json().error.code).toBe('ALREADY_RESOLVED');
    expect(worker.frames.slice(workerStart).filter(({ type, payload }) =>
      type === 'code.approval_decision' && payload?.workerReqId === activeReq)).toHaveLength(1);
    expect(owner.frames.slice(ownerStart).filter(({ type, payload }) =>
      type === 'code.approval.resolved' && payload?.approvalId === activeApprovalId)).toHaveLength(1);

    const answered = await f.request('POST', `/api/v1/code/questions/${activeQuestionId}/answer`, {
      answers: [{ questionId: 'q1', text: '完成' }],
    });
    expect(answered.statusCode).toBe(200);
    expect(answered.json().data).toMatchObject({ id: activeQuestionId, status: 'answered', cardClass: 'history' });
    await vi.waitFor(() => {
      expect(worker.frames.slice(workerStart).filter(({ type, method, params }) =>
        type === 'rpc.request' && method === 'code.answer_question' && params?.reqId)).toHaveLength(1);
      expect(owner.frames.slice(ownerStart).filter(({ type, payload }) =>
        type === 'code.question.answered' && payload?.id === activeQuestionId)).toHaveLength(1);
    }, { timeout: 5000 });
    const duplicateAnswer = await f.request('POST', `/api/v1/code/questions/${activeQuestionId}/answer`, {
      answers: [{ questionId: 'q1', text: '再来一次' }],
    });
    expect(duplicateAnswer.statusCode).toBe(409);
    expect(duplicateAnswer.json().error.code).toBe('ALREADY_RESOLVED');
    expect(worker.frames.slice(workerStart).filter(({ type, method, params }) =>
      type === 'rpc.request' && method === 'code.answer_question' && params?.reqId)).toHaveLength(1);
    expect(owner.frames.slice(ownerStart).filter(({ type, payload }) =>
      type === 'code.question.answered' && payload?.id === activeQuestionId)).toHaveLength(1);
    await vi.waitFor(async () => {
      const snap = await f.snapshot();
      expect(snap.pending).toEqual([]);
      expect(snap.counts.pendingCount).toBe(0);
    }, { timeout: 5000 });

    // 普通/带 UUID 读取：真实已决结果保留为只读历史，活动直达按 status=pending 只收活动卡。
    for (const [url, expected] of [
      [`/api/v1/code/approvals?sessionId=${sessionId}&sourceId=${activeApprovalId}`,
        { id: activeApprovalId, status: 'approved', cardClass: 'history' }],
      [`/api/v1/code/sessions/${sessionId}/questions?sourceId=${activeQuestionId}`,
        { id: activeQuestionId, status: 'answered', cardClass: 'history' }],
    ] as const) {
      const read = await f.request('GET', url);
      expect(read.statusCode).toBe(200);
      expect(read.json().data.items).toEqual([expect.objectContaining(expected)]);
    }
    expect((await f.request('GET',
      `/api/v1/code/approvals?sessionId=${sessionId}&sourceId=${activeApprovalId}&status=pending`))
      .json().data.items).toEqual([]);
    expect((await f.request('GET',
      `/api/v1/code/sessions/${sessionId}/questions?sourceId=${activeQuestionId}&status=pending`))
      .json().data.items).toEqual([]);

    // 归档截止前与恰等于截止点的遗留 pending：先归档再取消归档，绝不修改原行真实状态。
    const { sessionId: legacySession } = await f.createProjectAndSession(worker, 'S17 legacy pending');
    const oldInside = randomUUID();
    const oldOutside = randomUUID();
    const oldQuestion = randomUUID();
    const cutoffApproval = randomUUID();
    const cutoffQuestion = randomUUID();
    await f.db.query(
      `INSERT INTO code_approvals (id, code_session_id, worker_req_id, action_type, status, scope, created_at)
       VALUES ($1, $2, $3, 'file_write', 'pending', 'inside', NOW() - INTERVAL '2 hours'),
              ($4, $2, $5, 'file_write', 'pending', 'outside', NOW() - INTERVAL '2 hours')`,
      [oldInside, legacySession, `s17-old-inside-${randomUUID()}`, oldOutside, `s17-old-outside-${randomUUID()}`]
    );
    await f.db.query(
      `INSERT INTO code_questions (id, code_session_id, req_id, title, questions_json, status, created_at)
       VALUES ($1, $2, $3, '归档前旧提问', '[]'::jsonb, 'pending', NOW() - INTERVAL '2 hours')`,
      [oldQuestion, legacySession, `s17-old-q-${randomUUID()}`]
    );
    await f.db.query(
      `INSERT INTO code_attention_events
         (owner_user_id, code_session_id, kind, source_key, source_id, occurred_at)
       SELECT $1::uuid, $2::uuid, 'approval', 'approval:' || a.id::text, a.id, a.created_at
         FROM code_approvals a WHERE a.id = ANY($3::uuid[])
       UNION ALL
       SELECT $1::uuid, $2::uuid, 'question', 'question:' || q.id::text, q.id, q.created_at
         FROM code_questions q WHERE q.id = $4`,
      [f.ownerId, legacySession, [oldInside, oldOutside], oldQuestion]
    );
    expect((await f.request('POST', `/api/v1/code/sessions/${legacySession}/archive`)).statusCode).toBe(200);
    expect(await f.db.query(
      'SELECT id, status FROM code_approvals WHERE id = ANY($1::uuid[]) ORDER BY id',
      [[oldInside, oldOutside]]
    )).toEqual(expect.arrayContaining([
      { id: oldInside, status: 'pending' }, { id: oldOutside, status: 'pending' },
    ]));
    expect(await f.db.query(
      'SELECT DISTINCT settled_reason FROM code_attention_events WHERE code_session_id = $1',
      [legacySession]
    )).toEqual([{ settled_reason: 'archived' }]);
    expect((await f.request('POST', `/api/v1/code/sessions/${legacySession}/unarchive`)).statusCode).toBe(200);
    await f.db.query(
      `INSERT INTO code_approvals (id, code_session_id, worker_req_id, action_type, status, scope, created_at)
       SELECT $1, s.id, $2, 'file_write', 'pending', 'inside', s.attention_archived_through_at
         FROM code_sessions s WHERE s.id = $3`,
      [cutoffApproval, `s17-cutoff-apv-${randomUUID()}`, legacySession]
    );
    await f.db.query(
      `INSERT INTO code_questions (id, code_session_id, req_id, title, questions_json, status, created_at)
       SELECT $1, s.id, $2, '恰等截止点提问', '[]'::jsonb, 'pending', s.attention_archived_through_at
         FROM code_sessions s WHERE s.id = $3`,
      [cutoffQuestion, `s17-cutoff-q-${randomUUID()}`, legacySession]
    );
    await f.db.query(
      `INSERT INTO code_attention_events
         (owner_user_id, code_session_id, kind, source_key, source_id, occurred_at)
       SELECT $1::uuid, $2::uuid, 'approval', 'approval:' || a.id::text, a.id, a.created_at
         FROM code_approvals a WHERE a.id = $3
       UNION ALL
       SELECT $1::uuid, $2::uuid, 'question', 'question:' || q.id::text, q.id, q.created_at
         FROM code_questions q WHERE q.id = $4`,
      [f.ownerId, legacySession, cutoffApproval, cutoffQuestion]
    );
    expect(await f.db.query(
      `SELECT a.id, a.created_at = s.attention_archived_through_at AS at_cutoff
         FROM code_approvals a JOIN code_sessions s ON s.id = a.code_session_id WHERE a.id = $1`,
      [cutoffApproval]
    )).toEqual([{ id: cutoffApproval, at_cutoff: true }]);

    // 取消归档后经真实 Worker 帧新建待办；旧 pending 的缓存事件仍在库中也不得进入活动/计数。
    const legacyTarget = await f.activate(legacySession, '1');
    const newReq = `s17-new-${randomUUID()}`;
    worker.send('code.approval.requested', {
      ...legacyTarget, workerReqId: newReq, actionType: 'terminal_exec', commandText: 'echo s17-new',
    });
    const newApprovalId = await waitFor(async () => {
      const rows = await f.db.query<{ id: string }>(
        `SELECT a.id FROM code_approvals a JOIN code_sessions s ON s.id = a.code_session_id
          WHERE a.code_session_id = $1 AND a.worker_req_id = $2
            AND a.created_at > s.attention_archived_through_at`,
        [legacySession, newReq]
      );
      return rows[0]?.id ?? null;
    });
    worker.send('code.question.requested', {
      ...legacyTarget, reqId: `s17-new-q-${randomUUID()}`, title: '取消归档后新提问', questions: [],
    });
    const newQuestionId = await waitFor(async () => {
      const rows = await f.db.query<{ id: string }>(
        `SELECT q.id FROM code_questions q JOIN code_sessions s ON s.id = q.code_session_id
          WHERE q.code_session_id = $1 AND q.status = 'pending'
            AND q.created_at > s.attention_archived_through_at`,
        [legacySession]
      );
      return rows[0]?.id ?? null;
    });
    let revisionBefore = '';
    await vi.waitFor(async () => {
      const snap = await f.snapshot();
      expect(snap.pending.map(({ sourceId }) => sourceId).sort()).toEqual(
        [newApprovalId, newQuestionId].sort()
      );
      expect(snap.counts.pendingCount).toBe(2);
      revisionBefore = snap.revision;
    }, { timeout: 5000 });
    // 等新待办对应的真实实时帧到达后，再以零帧为基线验证旧 pending 操作不产生任何新帧。
    await vi.waitFor(() => expect(owner.frames.some(({ type, payload }) =>
      type === 'code.attention.changed' && String(payload?.revision) === revisionBefore)).toBe(true), { timeout: 5000 });

    const approvalsRead = await f.request('GET', `/api/v1/code/approvals?sessionId=${legacySession}`);
    expect(approvalsRead.statusCode).toBe(200);
    const approvalItems = approvalsRead.json().data.items as Array<Record<string, unknown>>;
    expect(approvalItems[0]).toMatchObject({ id: newApprovalId, status: 'pending', cardClass: 'active' });
    expect(approvalItems[0].inactiveReason).toBeUndefined();
    for (const oldId of [oldInside, oldOutside, cutoffApproval]) {
      expect(approvalItems.find(({ id }) => id === oldId)).toMatchObject({
        id: oldId, status: 'pending', cardClass: 'history', inactiveReason: 'archived',
      });
    }
    expect((await f.request('GET', `/api/v1/code/approvals?sessionId=${legacySession}&status=pending`))
      .json().data.items.map(({ id }: { id: string }) => id)).toEqual([newApprovalId]);
    const questionsRead = await f.request('GET', `/api/v1/code/sessions/${legacySession}/questions`);
    expect(questionsRead.statusCode).toBe(200);
    const questionItems = questionsRead.json().data.items as Array<Record<string, unknown>>;
    expect(questionItems[0]).toMatchObject({ id: newQuestionId, status: 'pending', cardClass: 'active' });
    for (const oldId of [oldQuestion, cutoffQuestion]) {
      expect(questionItems.find(({ id }) => id === oldId)).toMatchObject({
        id: oldId, status: 'pending', cardClass: 'history', inactiveReason: 'archived',
      });
    }
    expect((await f.request('GET', `/api/v1/code/sessions/${legacySession}/questions?status=pending`))
      .json().data.items.map(({ id }: { id: string }) => id)).toEqual([newQuestionId]);
    expect((await f.request('GET', '/api/v1/code/questions')).json().data.items
      .map(({ id }: { id: string }) => id)).toEqual([newQuestionId]);

    // 精确活动直达：旧 pending 与恰等截止点必须排除；新待办可按原 UUID 精确到达。
    for (const [url, id] of [
      [`/api/v1/code/approvals?sessionId=${legacySession}&sourceId=${oldInside}`, oldInside],
      [`/api/v1/code/approvals?sessionId=${legacySession}&sourceId=${oldOutside}`, oldOutside],
      [`/api/v1/code/approvals?sessionId=${legacySession}&sourceId=${cutoffApproval}`, cutoffApproval],
      [`/api/v1/code/approvals?sessionId=${legacySession}&sourceId=${oldInside}&status=pending`, oldInside],
      [`/api/v1/code/sessions/${legacySession}/questions?sourceId=${oldQuestion}`, oldQuestion],
      [`/api/v1/code/sessions/${legacySession}/questions?sourceId=${cutoffQuestion}`, cutoffQuestion],
      [`/api/v1/code/sessions/${legacySession}/questions?sourceId=${oldQuestion}&status=pending`, oldQuestion],
    ] as const) {
      const res = await f.request('GET', url);
      expect(res.statusCode).toBe(200);
      expect(res.json().data.items.some((item: { id: string }) => item.id === id)).toBe(false);
    }
    expect((await f.request('GET',
      `/api/v1/code/approvals?sessionId=${legacySession}&sourceId=${newApprovalId}&status=pending`))
      .json().data.items).toEqual([expect.objectContaining({
        id: newApprovalId, status: 'pending', cardClass: 'active',
      })]);
    expect((await f.request('GET',
      `/api/v1/code/sessions/${legacySession}/questions?sourceId=${newQuestionId}&status=pending`))
      .json().data.items).toEqual([expect.objectContaining({
        id: newQuestionId, status: 'pending', cardClass: 'active',
      })]);

    const legacyState = await f.request('GET', `/api/v1/code/sessions/${legacySession}/state`);
    expect(legacyState.statusCode).toBe(200);
    expect(legacyState.json().data).toMatchObject({ pendingApprovals: 1, pendingQuestions: 1 });
    const workspaceStatus = await f.request('GET', '/api/v1/code/status');
    expect(workspaceStatus.json().data.pendingApprovalsCount).toBe(1);

    // 旧 pending 不可决议、不可回答、不可自动放行、不可中止会话或产生版本/通知/协议帧。
    const workerBefore = worker.frames.length;
    const ownerBefore = owner.frames.length;
    for (const [url, payload, code] of [
      [`/api/v1/code/approvals/${oldInside}/decision`, { decision: 'approve' }, 'VALIDATION_ERROR'],
      [`/api/v1/code/approvals/${oldInside}/decision`, { decision: 'reject' }, 'VALIDATION_ERROR'],
      [`/api/v1/code/approvals/${oldInside}/decision`, { decision: 'abort' }, 'VALIDATION_ERROR'],
      [`/api/v1/code/approvals/${oldOutside}/decision`, { decision: 'always_allow' }, 'VALIDATION_ERROR'],
      [`/api/v1/code/approvals/${cutoffApproval}/decision`, { decision: 'approve' }, 'VALIDATION_ERROR'],
      [`/api/v1/code/questions/${oldQuestion}/answer`, { answers: [{ questionId: 'q1', text: 'x' }] }, 'VALIDATION_ERROR'],
      [`/api/v1/code/questions/${cutoffQuestion}/answer`, { answers: [{ questionId: 'q1', text: 'x' }] }, 'VALIDATION_ERROR'],
    ] as const) {
      const res = await f.request('POST', url, payload);
      expect(res.statusCode, `${url} ${JSON.stringify(payload)}`).toBe(409);
      expect(res.json().error.code).toBe(code);
    }
    const oldRace = await Promise.all([
      f.request('POST', `/api/v1/code/approvals/${oldInside}/decision`, { decision: 'approve' }),
      f.request('POST', `/api/v1/code/approvals/${oldInside}/decision`, { decision: 'reject' }),
    ]);
    for (const res of oldRace) {
      expect(res.statusCode).toBe(409);
      expect(res.json().error.code).toBe('VALIDATION_ERROR');
    }
    expect(await f.db.query(
      'SELECT id, status FROM code_approvals WHERE id = ANY($1::uuid[]) ORDER BY id',
      [[oldInside, oldOutside, cutoffApproval]]
    )).toEqual([
      { id: oldInside, status: 'pending' },
      { id: oldOutside, status: 'pending' },
      { id: cutoffApproval, status: 'pending' },
    ].sort((a, b) => a.id.localeCompare(b.id)));
    expect(await f.db.query('SELECT status FROM code_questions WHERE id = ANY($1::uuid[]) ORDER BY id',
      [[oldQuestion, cutoffQuestion]])).toEqual([{ status: 'pending' }, { status: 'pending' }]);
    expect(await f.db.query('SELECT COUNT(*)::int AS count FROM code_permission_rules')).toEqual([{ count: 0 }]);
    expect((await f.snapshot()).revision).toBe(revisionBefore);
    const newWorkerFrames = worker.frames.slice(workerBefore);
    expect(newWorkerFrames.filter(({ type }) => type === 'code.approval_decision' || type === 'code.abort_session')).toEqual([]);
    expect(newWorkerFrames.filter(({ type, method }) => type === 'rpc.request' && method === 'code.answer_question')).toEqual([]);
    const newOwnerAttentionFrames = owner.frames.slice(ownerBefore);
    expect(newOwnerAttentionFrames.filter(({ type }) => type.startsWith('code.attention.'))).toEqual([]);
    expect(newOwnerAttentionFrames.filter(({ type }) => type === 'code.approval.resolved' || type === 'code.question.answered')).toEqual([]);
    expect(await f.db.query(
      'SELECT status FROM code_sessions WHERE id = $1', [legacySession]
    )).toEqual([{ status: 'waiting_approval' }]);

    // 家人先鉴权拒绝，零决议/零回答/零版本与协议副作用。
    const familyClient = await f.connectClient(f.familyToken);
    const familyStart = familyClient.frames.length;
    for (const [method, url, payload] of [
      ['GET', `/api/v1/code/approvals?sessionId=${legacySession}`, undefined],
      ['GET', `/api/v1/code/sessions/${legacySession}/questions`, undefined],
      ['GET', '/api/v1/code/attention', undefined],
      ['POST', `/api/v1/code/approvals/${newApprovalId}/decision`, { decision: 'approve' }],
      ['POST', `/api/v1/code/questions/${newQuestionId}/answer`, { answers: [{ questionId: 'q1', text: 'x' }] }],
    ] as const) {
      const res = await f.request(method, url, payload, f.familyToken);
      expect(res.statusCode).toBe(403);
    }
    expect((await f.snapshot()).revision).toBe(revisionBefore);
    expect(worker.frames.slice(workerBefore).filter(({ type }) =>
      type === 'code.approval_decision' || type === 'code.abort_session')).toEqual([]);
    expect(familyClient.frames.slice(familyStart).filter(({ type }) => type.startsWith('code.attention.'))).toEqual([]);

    // 真正新建且仍待处理的事项照常可并发决议/回答，保留真实结果与历史只读。
    const activeRaceWorkerStart = worker.frames.length;
    const activeRaceOwnerStart = owner.frames.length;
    const race = await Promise.all([
      f.request('POST', `/api/v1/code/approvals/${newApprovalId}/decision`, { decision: 'approve' }),
      f.request('POST', `/api/v1/code/approvals/${newApprovalId}/decision`, { decision: 'reject' }),
    ]);
    expect(race.map((res) => res.statusCode).sort()).toEqual([200, 409]);
    const loser = race.find((res) => res.statusCode === 409)!;
    expect(loser.json().error.code).toBe('ALREADY_RESOLVED');
    const raceStatus = await f.db.query<{ status: string }>(
      'SELECT status FROM code_approvals WHERE id = $1', [newApprovalId]
    );
    expect(['approved', 'rejected']).toContain(raceStatus[0]?.status);
    await vi.waitFor(() => {
      expect(worker.frames.slice(activeRaceWorkerStart).filter(({ type, payload }) =>
        type === 'code.approval_decision' && payload?.workerReqId === newReq)).toHaveLength(1);
      expect(owner.frames.slice(activeRaceOwnerStart).filter(({ type, payload }) =>
        type === 'code.approval.resolved' && payload?.approvalId === newApprovalId)).toHaveLength(1);
    }, { timeout: 5000 });
    const newAnswer = await f.request('POST', `/api/v1/code/questions/${newQuestionId}/answer`, {
      answers: [{ questionId: 'q1', text: '新回答' }],
    });
    expect(newAnswer.statusCode).toBe(200);
    expect(newAnswer.json().data).toMatchObject({ id: newQuestionId, status: 'answered' });
    expect((await f.request('POST', `/api/v1/code/questions/${newQuestionId}/answer`, {
      answers: [{ questionId: 'q1', text: '重复' }],
    })).statusCode).toBe(409);
    await vi.waitFor(async () => {
      const snap = await f.snapshot();
      expect(snap.pending).toEqual([]);
      expect(snap.counts.pendingCount).toBe(0);
    }, { timeout: 5000 });
    const newApprovalHistory = await f.request('GET',
      `/api/v1/code/approvals?sessionId=${legacySession}&sourceId=${newApprovalId}`);
    expect(newApprovalHistory.json().data.items).toEqual([expect.objectContaining({
      id: newApprovalId, status: raceStatus[0]?.status, cardClass: 'history',
    })]);

    // 令牌撤权后旧访问被拒且不返回历史内容。
    await f.db.query('UPDATE users SET token_version = token_version + 1 WHERE id = $1', [f.ownerId]);
    const revokedRead = await f.request('GET',
      `/api/v1/code/approvals?sessionId=${legacySession}&sourceId=${newApprovalId}`);
    expect(revokedRead.statusCode).toBe(401);
    expect(revokedRead.json().error.code).toBe('AUTH_REVOKED');
  });
}, 120_000);

/** S17 起点反例：归档截止前旧 pending 不得被自动放行/决议/回答或改写真实状态。 */
it('S17 起点反例：旧 pending 不获得自动放行、决定或回答，源行保持真实 pending', async () => {
  await withReviewFixture(async (f) => {
    const worker = await f.connectWorker(randomUUID());
    const { sessionId } = await f.createProjectAndSession(worker, 'S17 old pending counterexample');
    expect((await f.request('POST', `/api/v1/code/sessions/${sessionId}/archive`)).statusCode).toBe(200);
    expect((await f.request('POST', `/api/v1/code/sessions/${sessionId}/unarchive`)).statusCode).toBe(200);
    const oldApproval = randomUUID();
    const oldQuestion = randomUUID();
    await f.db.query(
      `INSERT INTO code_approvals (id, code_session_id, worker_req_id, action_type, status, scope, created_at)
       SELECT $1, s.id, $2, 'file_write', 'pending', 'outside', s.attention_archived_through_at - INTERVAL '1 hour'
         FROM code_sessions s WHERE s.id = $3`,
      [oldApproval, `s17-pre-always-${randomUUID()}`, sessionId]
    );
    await f.db.query(
      `INSERT INTO code_questions (id, code_session_id, req_id, title, questions_json, status, created_at)
       SELECT $1, s.id, $2, '旧提问', '[]'::jsonb, 'pending', s.attention_archived_through_at - INTERVAL '1 hour'
         FROM code_sessions s WHERE s.id = $3`,
      [oldQuestion, `s17-pre-q-${randomUUID()}`, sessionId]
    );
    const decision = await f.request('POST', `/api/v1/code/approvals/${oldApproval}/decision`, {
      decision: 'always_allow',
    });
    const answer = await f.request('POST', `/api/v1/code/questions/${oldQuestion}/answer`, {
      answers: [{ questionId: 'q1', text: '旧回答' }],
    });
    const source = await f.db.query<{ approval_status: string; question_status: string; rules: number }>(
      `SELECT (SELECT status FROM code_approvals WHERE id = $1) AS approval_status,
              (SELECT status FROM code_questions WHERE id = $2) AS question_status,
              (SELECT COUNT(*)::int FROM code_permission_rules) AS rules`,
      [oldApproval, oldQuestion]
    );
    expect({
      decisionStatus: decision.statusCode,
      answerStatus: answer.statusCode,
      approvalStatus: source[0]?.approval_status,
      questionStatus: source[0]?.question_status,
      rules: source[0]?.rules,
    }).toEqual({
      decisionStatus: 409,
      answerStatus: 409,
      approvalStatus: 'pending',
      questionStatus: 'pending',
      rules: 0,
    });
  });
}, 60_000);

/** S17：活动容量优先于已决历史和旧 pending，历史不得挤占活动卡额度。 */
it('S17 活动容量优先：满 100/50 活动事项时历史不挤占活动卡，空位时才补充只读历史', async () => {
  await withReviewFixture(async (f) => {
    const worker = await f.connectWorker(randomUUID());
    const { sessionId } = await f.createProjectAndSession(worker, 'S17 capacity');
    expect((await f.request('POST', `/api/v1/code/sessions/${sessionId}/archive`)).statusCode).toBe(200);
    expect((await f.request('POST', `/api/v1/code/sessions/${sessionId}/unarchive`)).statusCode).toBe(200);
    await f.db.query(
      `INSERT INTO code_approvals (code_session_id, worker_req_id, action_type, status, created_at)
       SELECT $1, 's17-cap-apv-' || g::text, 'file_write', 'pending',
              (SELECT attention_archived_through_at FROM code_sessions WHERE id = $1) + (g::text || ' seconds')::interval
         FROM generate_series(1, 100) g`,
      [sessionId]
    );
    await f.db.query(
      `INSERT INTO code_approvals (code_session_id, worker_req_id, action_type, status, created_at)
       SELECT $1, 's17-old-cap-apv-' || g::text, 'file_write', 'pending',
              (SELECT attention_archived_through_at FROM code_sessions WHERE id = $1) - INTERVAL '1 hour'
         FROM generate_series(1, 5) g`,
      [sessionId]
    );
    await f.db.query(
      `INSERT INTO code_questions (code_session_id, req_id, title, questions_json, status, created_at)
       SELECT $1, 's17-cap-q-' || g::text, '容量提问', '[]'::jsonb, 'pending',
              (SELECT attention_archived_through_at FROM code_sessions WHERE id = $1) + (g::text || ' seconds')::interval
         FROM generate_series(1, 50) g`,
      [sessionId]
    );
    await f.db.query(
      `INSERT INTO code_questions (code_session_id, req_id, title, questions_json, status, created_at)
       SELECT $1, 's17-old-cap-q-' || g::text, '旧容量提问', '[]'::jsonb, 'pending',
              (SELECT attention_archived_through_at FROM code_sessions WHERE id = $1) - INTERVAL '1 hour'
         FROM generate_series(1, 5) g`,
      [sessionId]
    );
    const fullApprovals = await f.request('GET', `/api/v1/code/approvals?sessionId=${sessionId}`);
    expect(fullApprovals.statusCode).toBe(200);
    const fullApprovalItems = fullApprovals.json().data.items as Array<{ id: string; cardClass: string; status: string }>;
    expect(fullApprovalItems).toHaveLength(100);
    expect(fullApprovalItems.every((item) => item.cardClass === 'active')).toBe(true);
    const fullQuestions = await f.request('GET', `/api/v1/code/sessions/${sessionId}/questions`);
    const fullQuestionItems = fullQuestions.json().data.items as Array<{ id: string; cardClass: string; status: string }>;
    expect(fullQuestionItems).toHaveLength(50);
    expect(fullQuestionItems.every((item) => item.cardClass === 'active')).toBe(true);
    // 空出活动位后已决历史先于旧 pending 补入，旧 pending 仍保持真实 pending 历史分类。
    await f.db.query(
      `UPDATE code_approvals SET status = 'approved', decided_at = NOW()
        WHERE code_session_id = $1 AND worker_req_id = 's17-cap-apv-1'`, [sessionId]
    );
    await f.db.query(
      `UPDATE code_questions SET status = 'answered', answered_at = NOW()
        WHERE code_session_id = $1 AND req_id = 's17-cap-q-1'`, [sessionId]
    );
    const afterApprovals = (await f.request('GET', `/api/v1/code/approvals?sessionId=${sessionId}`))
      .json().data.items as Array<{ id: string; cardClass: string; status: string; inactiveReason?: string }>;
    expect(afterApprovals.filter((item) => item.cardClass === 'active')).toHaveLength(99);
    expect(afterApprovals.filter((item) => item.cardClass === 'history' && item.status === 'approved')).toHaveLength(1);
    expect(afterApprovals.some((item) => item.cardClass === 'history' && item.status === 'pending')).toBe(false);
    const afterQuestions = (await f.request('GET', `/api/v1/code/sessions/${sessionId}/questions`))
      .json().data.items as Array<{ id: string; cardClass: string; status: string; inactiveReason?: string }>;
    expect(afterQuestions.filter((item) => item.cardClass === 'active')).toHaveLength(49);
    expect(afterQuestions.filter((item) => item.cardClass === 'history' && item.status === 'answered')).toHaveLength(1);
    expect(afterQuestions.some((item) => item.cardClass === 'history' && item.status === 'pending')).toBe(false);
  });
}, 60_000);

/** S17：真实发送链（直发/入队/领取/最终派发）与最终许可上的可控屏障，证明资格变化零 Worker 外发。 */
it('S17 两条发送链：旧待决不阻塞，新待答/恢复/归档/撤权屏障变化零 Worker 外发且队列保留待处理', async () => {
  await withReviewFixture(async (f) => {
    const worker = await f.connectWorker(randomUUID());
    const { sessionId: oldSession } = await f.createProjectAndSession(worker, 'S17 old pending send');
    expect((await f.request('POST', `/api/v1/code/sessions/${oldSession}/archive`)).statusCode).toBe(200);
    expect((await f.request('POST', `/api/v1/code/sessions/${oldSession}/unarchive`)).statusCode).toBe(200);
    await f.db.query(
      `INSERT INTO code_approvals (code_session_id, worker_req_id, action_type, status, created_at)
       SELECT $1, $2, 'file_write', 'pending', s.attention_archived_through_at - INTERVAL '1 hour'
         FROM code_sessions s WHERE s.id = $1`,
      [oldSession, `s17-send-old-apv-${randomUUID()}`]
    );
    await f.db.query(
      `INSERT INTO code_questions (code_session_id, req_id, title, questions_json, status, created_at)
       SELECT $1, $2, '旧待答', '[]'::jsonb, 'pending', s.attention_archived_through_at - INTERVAL '1 hour'
         FROM code_sessions s WHERE s.id = $1`,
      [oldSession, `s17-send-old-q-${randomUUID()}`]
    );
    // 旧审批遗留的 waiting_approval 派生状态不得继续阻挡直发。
    await f.db.query(`UPDATE code_sessions SET status = 'waiting_approval' WHERE id = $1`, [oldSession]);
    const oldMsgId = `s17-old-send-${randomUUID()}`;
    const oldSend = await f.request('POST', `/api/v1/code/sessions/${oldSession}/messages`, {
      content: '旧待决不阻塞新任务', clientMsgId: oldMsgId,
    });
    expect(oldSend.statusCode, JSON.stringify(oldSend.json())).toBe(201);
    await vi.waitFor(() => {
      expect(worker.frames.filter(({ type, payload }) =>
        type === 'code.run_turn' && payload?.clientMsgId === oldMsgId)).toHaveLength(1);
    }, { timeout: 5000 });
    expect(await f.db.query('SELECT status FROM code_approvals WHERE code_session_id = $1', [oldSession]))
      .toEqual([{ status: 'pending' }]);
    expect(await f.db.query('SELECT status FROM code_questions WHERE code_session_id = $1', [oldSession]))
      .toEqual([{ status: 'pending' }]);

    // 真正新待答/待审批仍执行直发与入队双门禁。
    const { sessionId: activeBlockSession } = await f.createProjectAndSession(worker, 'S17 active question gate');
    await f.db.query(
      `INSERT INTO code_questions (code_session_id, req_id, title, questions_json, status, created_at)
       VALUES ($1, $2, '新待答', '[]'::jsonb, 'pending', NOW())`,
      [activeBlockSession, `s17-active-q-${randomUUID()}`]
    );
    const blockedDirectId = `s17-block-direct-${randomUUID()}`;
    const blockedDirect = await f.request('POST', `/api/v1/code/sessions/${activeBlockSession}/messages`, {
      content: '应被新待答拦截', clientMsgId: blockedDirectId,
    });
    expect(blockedDirect.statusCode).toBe(409);
    expect(blockedDirect.json().error.code).toBe('PENDING_QUESTION');
    expect(worker.frames.filter(({ type, payload }) =>
      type === 'code.run_turn' && payload?.clientMsgId === blockedDirectId)).toHaveLength(0);
    const blockedQueue = await f.request('POST', `/api/v1/code/sessions/${activeBlockSession}/send-queue`, {
      content: '应被新待答拦截', clientMsgId: `s17-block-q-${randomUUID()}`,
    });
    expect(blockedQueue.statusCode).toBe(409);
    expect(blockedQueue.json().error.code).toBe('PENDING_QUESTION');
    expect(await f.db.query('SELECT id FROM code_send_queue WHERE code_session_id = $1', [activeBlockSession]))
      .toEqual([]);
    const { sessionId: activeApprovalSession } = await f.createProjectAndSession(worker, 'S17 active approval gate');
    await f.db.query(
      `INSERT INTO code_approvals (code_session_id, worker_req_id, action_type, status, created_at)
       VALUES ($1, $2, 'file_write', 'pending', NOW())`,
      [activeApprovalSession, `s17-active-apv-${randomUUID()}`]
    );
    await f.db.query(`UPDATE code_sessions SET status = 'waiting_approval' WHERE id = $1`, [activeApprovalSession]);
    const blockedApprovalId = `s17-block-apv-${randomUUID()}`;
    const blockedApproval = await f.request('POST', `/api/v1/code/sessions/${activeApprovalSession}/messages`, {
      content: '应被新审批拦截', clientMsgId: blockedApprovalId,
    });
    expect(blockedApproval.statusCode).toBe(409);
    expect(worker.frames.filter(({ type, payload }) =>
      type === 'code.run_turn' && payload?.clientMsgId === blockedApprovalId)).toHaveLength(0);

    // 入队后经真实 Worker 帧到达新待答：领取必须被拦截，队列保持 queued、领取次数为 0。
    const { sessionId: enqueuedSession } = await f.createProjectAndSession(worker, 'S17 enqueue then question');
    const enqTarget = await f.activate(enqueuedSession, '1');
    const enqClientId = `s17-enq-${randomUUID()}`;
    const enqRes = await f.request('POST', `/api/v1/code/sessions/${enqueuedSession}/send-queue`, {
      content: '先入队后待答', clientMsgId: enqClientId,
    });
    expect(enqRes.statusCode, JSON.stringify(enqRes.json())).toBe(201);
    worker.send('code.question.requested', {
      ...enqTarget, reqId: `s17-enq-q-${randomUUID()}`, title: '入队后新待答', questions: [],
    });
    await waitFor(async () => {
      const rows = await f.db.query<{ id: string }>(
        `SELECT q.id FROM code_questions q JOIN code_sessions s ON s.id = q.code_session_id
          WHERE q.code_session_id = $1 AND q.status = 'pending'
            AND (s.attention_archived_through_at IS NULL OR q.created_at > s.attention_archived_through_at)`,
        [enqueuedSession]
      );
      return rows[0]?.id ?? null;
    });
    await f.db.query(
      `UPDATE code_sessions SET status = 'idle', active_run_id = NULL, active_dispatch_seq = NULL,
         active_dispatch_client_msg_id = NULL WHERE id = $1`, [enqueuedSession]
    );
    const enqOutcome = await f.bundle.codeSendDispatcher.dispatchNext(enqueuedSession);
    expect(enqOutcome).toBe('blocked');
    expect(worker.frames.filter(({ type, payload }) =>
      type === 'code.run_turn' && payload?.clientMsgId === enqClientId)).toHaveLength(0);
    expect(await f.db.query(
      `SELECT status, attempts::int AS attempts, lease_token, lease_transport_state
         FROM code_send_queue WHERE code_session_id = $1 AND client_msg_id = $2`,
      [enqueuedSession, enqClientId]
    )).toEqual([{ status: 'queued', attempts: 0, lease_token: null, lease_transport_state: null }]);

    // 受控屏障：领取并准备载荷完成后、最终发布前插入新待答/恢复/归档，旧许可失效，零运行帧且队列保留。
    const barrierCase = async (
      label: string,
      change: (sessionId: string, clientMsgId: string, originalQuery: typeof f.db.query) => Promise<void>,
      expectedOutcome: string | null
    ) => {
      const { sessionId } = await f.createProjectAndSession(worker, `S17 barrier ${label}`);
      const clientMsgId = `s17-barrier-${label}-${randomUUID()}`;
      await f.db.query(
        `INSERT INTO code_send_queue (code_session_id, client_msg_id, content, workflow_skill, position)
         VALUES ($1, $2, $3, 'auto', 1)`,
        [sessionId, clientMsgId, `屏障 ${label}`]
      );
      const originalQuery = f.db.query.bind(f.db);
      let release!: () => void;
      let reached!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const hit = new Promise<void>((resolve) => { reached = resolve; });
      let paused = false;
      const spy = vi.spyOn(f.db, 'query').mockImplementation(((sql: string, params?: unknown[]) => {
        if (!paused && sql.includes('FROM code_session_handoffs') && params?.[0] === sessionId) {
          paused = true;
          reached();
          return gate.then(() => originalQuery(sql, params));
        }
        return originalQuery(sql, params);
      }) as typeof f.db.query);
      try {
        const pending = f.bundle.codeSendDispatcher.dispatchNext(sessionId);
        await Promise.race([
          hit,
          new Promise((_, reject) => setTimeout(() => reject(new Error(`${label} barrier timeout`)), 8000)),
        ]);
        expect(await f.db.query(
          'SELECT status, attempts::int AS attempts, lease_token FROM code_send_queue WHERE code_session_id = $1 AND client_msg_id = $2',
          [sessionId, clientMsgId]
        )).toEqual([{ status: 'sending', attempts: 1, lease_token: expect.any(String) }]);
        await change(sessionId, clientMsgId, originalQuery);
        release();
        const outcome = await pending;
        if (expectedOutcome) expect(outcome, label).toBe(expectedOutcome);
      } finally {
        release();
        spy.mockRestore();
      }
      expect(worker.frames.filter(({ type, payload }) =>
        type === 'code.run_turn' && payload?.clientMsgId === clientMsgId)).toHaveLength(0);
      const row = await f.db.query<{
        status: string; attempts: number; lease_token: string | null; lease_transport_state: string | null;
      }>(`SELECT status, attempts::int AS attempts, lease_token, lease_transport_state
            FROM code_send_queue WHERE code_session_id = $1 AND client_msg_id = $2`, [sessionId, clientMsgId]);
      expect(row, label).toEqual([{ status: 'queued', attempts: 0, lease_token: null, lease_transport_state: null }]);
    };
    await barrierCase('question', async (sessionId, _clientMsgId, originalQuery) => {
      await originalQuery(
        `INSERT INTO code_questions (code_session_id, req_id, title, questions_json, status, created_at)
         VALUES ($1, $2, '领取后新待答', '[]'::jsonb, 'pending', NOW())`,
        [sessionId, `s17-barrier-q-${randomUUID()}`]
      );
    }, 'blocked');
    await barrierCase('recovery', async (sessionId, _clientMsgId, originalQuery) => {
      await originalQuery(`UPDATE code_sessions SET recovery_status = 'pending' WHERE id = $1`, [sessionId]);
    }, 'blocked');
    await barrierCase('archive', async (sessionId) => {
      expect((await f.request('POST', `/api/v1/code/sessions/${sessionId}/archive`)).statusCode).toBe(200);
    }, 'blocked');

    // 受控屏障：直发预占并准备载荷后出现新待答或归档，最终复核拒绝且释放预占、零运行帧。
    const directBarrier = async (
      label: string,
      change: (sessionId: string, originalQuery: typeof f.db.query) => Promise<void>
    ) => {
      const { sessionId } = await f.createProjectAndSession(worker, `S17 direct barrier ${label}`);
      const clientMsgId = `s17-direct-barrier-${label}-${randomUUID()}`;
      const originalQuery = f.db.query.bind(f.db);
      let release!: () => void;
      let reached!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const hit = new Promise<void>((resolve) => { reached = resolve; });
      let paused = false;
      const spy = vi.spyOn(f.db, 'query').mockImplementation(((sql: string, params?: unknown[]) => {
        if (!paused && sql.includes('FROM code_session_handoffs') && params?.[0] === sessionId) {
          paused = true;
          reached();
          return gate.then(() => originalQuery(sql, params));
        }
        return originalQuery(sql, params);
      }) as typeof f.db.query);
      try {
        const pending = f.request('POST', `/api/v1/code/sessions/${sessionId}/messages`, {
          content: `直发屏障 ${label}`, clientMsgId,
        });
        await Promise.race([
          hit,
          new Promise((_, reject) => setTimeout(() => reject(new Error(`${label} direct barrier timeout`)), 8000)),
        ]);
        expect(await f.db.query(
          `SELECT dispatch_transport_state FROM code_messages WHERE code_session_id = $1 AND client_msg_id = $2`,
          [sessionId, clientMsgId]
        )).toEqual([{ dispatch_transport_state: 'reserved' }]);
        await change(sessionId, originalQuery);
        release();
        const res = await pending;
        expect(res.statusCode, JSON.stringify(res.json())).toBe(409);
      } finally {
        release();
        spy.mockRestore();
      }
      expect(worker.frames.filter(({ type, payload }) =>
        type === 'code.run_turn' && payload?.clientMsgId === clientMsgId)).toHaveLength(0);
      expect(await f.db.query(
        `SELECT dispatch_transport_state, dispatch_reservation_id, dispatch_seq
           FROM code_messages WHERE code_session_id = $1 AND client_msg_id = $2`,
        [sessionId, clientMsgId]
      )).toEqual([{ dispatch_transport_state: 'unstarted', dispatch_reservation_id: null, dispatch_seq: null }]);
    };
    await directBarrier('question', async (sessionId, originalQuery) => {
      await originalQuery(
        `INSERT INTO code_questions (code_session_id, req_id, title, questions_json, status, created_at)
         VALUES ($1, $2, '直发后新待答', '[]'::jsonb, 'pending', NOW())`,
        [sessionId, `s17-direct-barrier-q-${randomUUID()}`]
      );
    });
    await directBarrier('recovery', async (sessionId, originalQuery) => {
      await originalQuery(`UPDATE code_sessions SET recovery_status = 'recovering' WHERE id = $1`, [sessionId]);
    });
    await directBarrier('archive', async (sessionId) => {
      expect((await f.request('POST', `/api/v1/code/sessions/${sessionId}/archive`)).statusCode).toBe(200);
    });

    // 项目撤权：真实接口删除授权与关联会话，屏障后不得向 Worker 外发；重新授权新项目后正常可派发。
    const { sessionId: revokedSession, projectId: revokedProject } = await f.createProjectAndSession(worker, 'S17 revoke barrier');
    const revokedClientId = `s17-revoked-${randomUUID()}`;
    await f.db.query(
      `INSERT INTO code_send_queue (code_session_id, client_msg_id, content, workflow_skill, position)
       VALUES ($1, $2, '撤权屏障', 'auto', 1)`,
      [revokedSession, revokedClientId]
    );
    const originalQuery = f.db.query.bind(f.db);
    let releaseRevoke!: () => void;
    let reachedRevoke!: () => void;
    const revokeGate = new Promise<void>((resolve) => { releaseRevoke = resolve; });
    const revokeHit = new Promise<void>((resolve) => { reachedRevoke = resolve; });
    let revokedPaused = false;
    const revokeSpy = vi.spyOn(f.db, 'query').mockImplementation(((sql: string, params?: unknown[]) => {
      if (!revokedPaused && sql.includes('FROM code_session_handoffs') && params?.[0] === revokedSession) {
        revokedPaused = true;
        reachedRevoke();
        return revokeGate.then(() => originalQuery(sql, params));
      }
      return originalQuery(sql, params);
    }) as typeof f.db.query);
    try {
      const pending = f.bundle.codeSendDispatcher.dispatchNext(revokedSession);
      await Promise.race([
        revokeHit,
        new Promise((_, reject) => setTimeout(() => reject(new Error('revoke barrier timeout')), 8000)),
      ]);
      expect((await f.request('DELETE', `/api/v1/code/projects/${revokedProject}`)).statusCode).toBe(200);
      releaseRevoke();
      await pending;
    } finally {
      releaseRevoke();
      revokeSpy.mockRestore();
    }
    expect(worker.frames.filter(({ type, payload }) =>
      type === 'code.run_turn' && payload?.clientMsgId === revokedClientId)).toHaveLength(0);
    expect(await f.db.query('SELECT id FROM code_sessions WHERE id = $1', [revokedSession])).toEqual([]);

    // 重获权限：旧连接在撤权时可能被关闭；重新注册后授权新项目并建立新会话，新任务正常真实外发且仅一次。
    const workerAfter = await f.connectWorker(randomUUID());
    const newProjectPath = path.join(f.home, `project-readd-${randomUUID()}`);
    await mkdir(newProjectPath);
    const readdProject = await f.request('POST', '/api/v1/code/projects', {
      name: 'S17 reauthorized', absPath: newProjectPath,
    });
    expect(readdProject.statusCode, JSON.stringify(readdProject.json())).toBe(201);
    const readdSession = await f.request('POST', '/api/v1/code/sessions', {
      projectId: readdProject.json().data.id, agentId: 'codex', permissionMode: 'approval', runtimeKind: 'acp',
      title: 'S17 readded session',
    });
    expect(readdSession.statusCode, JSON.stringify(readdSession.json())).toBe(201);
    const readdId = readdSession.json().data.id as string;
    const readdClientId = `s17-readd-${randomUUID()}`;
    const readdSend = await f.request('POST', `/api/v1/code/sessions/${readdId}/messages`, {
      content: '重获权限后发送', clientMsgId: readdClientId,
    });
    expect(readdSend.statusCode, JSON.stringify(readdSend.json())).toBe(201);
    await vi.waitFor(() => {
      expect(workerAfter.frames.filter(({ type, payload }) =>
        type === 'code.run_turn' && payload?.clientMsgId === readdClientId)).toHaveLength(1);
    }, { timeout: 5000 });
  });
}, 180_000);
