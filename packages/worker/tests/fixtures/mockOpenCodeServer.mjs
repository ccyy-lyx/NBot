/**
 * OpenCode server 运行时测试夹具（packages/worker/tests/fixtures）
 * 仅测试使用：纯 Node ESM + node:http，无第三方依赖，只监听 127.0.0.1 随机端口。
 * 提供 health/version、session create/get/fork、prompt SSE（text/usage/permission）、
 * permission reply、interrupt、models/agents/commands/skills 与测试状态查询。
 */
import http from 'node:http';

const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
};
const SSE_HEADERS = {
  'content-type': 'text/event-stream; charset=utf-8',
  'cache-control': 'no-cache',
  connection: 'keep-alive',
};

function sendJson(res, status, body) {
  if (res.writableEnded) return;
  res.writeHead(status, JSON_HEADERS);
  res.end(JSON.stringify(body));
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw.trim()) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

function stringValue(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return null;
}

function extractPrompt(body) {
  const parts = Array.isArray(body?.parts) ? body.parts : [];
  const texts = parts
    .map((part) => (part && typeof part === 'object' ? part.text : null))
    .filter((text) => typeof text === 'string' && text.length > 0);
  if (texts.length > 0) return texts.join('\n');
  return stringValue(body?.text, body?.prompt, body?.message);
}

/**
 * 启动 mock OpenCode server。
 * @param {{ version?: string }} [options]
 * @returns {Promise<{ url: string, port: number, version: string, getState: () => object, close: () => Promise<void> }>}
 */
export async function startMockOpenCodeServer(options = {}) {
  const version = options.version ?? '2.4.5';
  const sessions = new Map();
  const pendingPermissions = new Map();
  const sockets = new Set();
  let sessionSeq = 0;
  let partSeq = 0;
  let permissionSeq = 0;

  function createSession({ parentID = null, cwd = null, title = null } = {}) {
    const id = `ses_${++sessionSeq}`;
    const session = {
      id,
      parentID,
      cwd,
      title: title ?? id,
      history: [],
      messages: [],
      writes: [],
      permissionReplies: [],
      interrupts: 0,
      interruptWaiter: null,
      lastPrompt: null,
      lastModelSwitch: null,
    };
    sessions.set(id, session);
    return session;
  }

  function sessionSnapshot(session) {
    return {
      id: session.id,
      parentID: session.parentID,
      cwd: session.cwd,
      title: session.title,
      history: [...session.history],
      messages: session.messages.map((message) => ({ ...message })),
      writes: session.writes.map((write) => ({ ...write })),
      permissionReplies: session.permissionReplies.map((reply) => ({
        ...reply,
      })),
      interrupts: session.interrupts,
      lastPrompt: session.lastPrompt ? { ...session.lastPrompt } : null,
      lastModelSwitch: session.lastModelSwitch
        ? { ...session.lastModelSwitch }
        : null,
      children: [...sessions.values()]
        .filter((child) => child.parentID === session.id)
        .map((child) => child.id),
    };
  }

  function waitForPermission(permissionId, res) {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        pendingPermissions.delete(permissionId);
        resolve(value);
      };
      const timer = setTimeout(() => {
        finish({ allow: false, response: 'timeout' });
      }, 5000);
      pendingPermissions.set(permissionId, finish);
      res.once('close', () => {
        finish({ allow: false, response: 'disconnected' });
      });
    });
  }

  function waitForInterrupt(session, timeoutMs) {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (session.interruptWaiter === waiter) {
          session.interruptWaiter = null;
        }
        resolve(value);
      };
      const waiter = () => finish(true);
      session.interruptWaiter = waiter;
      const timer = setTimeout(() => finish(false), timeoutMs);
    });
  }

  async function handlePrompt(req, res, session) {
    const body = await readBody(req);
    const prompt = extractPrompt(body);
    if (!prompt) {
      sendJson(res, 400, { error: 'prompt required' });
      return;
    }
    const turn = session.history.length + 1;
    session.history.push(prompt);
    session.messages.push({ role: 'user', text: prompt });
    session.lastPrompt = {
      model: body?.model ?? null,
      reasoningEffort: body?.reasoningEffort ?? null,
    };

    res.writeHead(200, SSE_HEADERS);
    res.flushHeaders?.();
    let closed = false;
    const writeEvent = (event, payload) => {
      if (closed || res.writableEnded) return;
      res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
    };
    const writeComment = (text) => {
      if (closed || res.writableEnded) return;
      res.write(`: ${text}\n\n`);
    };
    const finish = () => {
      if (closed) return;
      closed = true;
      if (!res.writableEnded) res.end();
    };
    const promptPermissionIds = new Set();
    res.on('close', () => {
      closed = true;
      if (session.interruptWaiter) session.interruptWaiter();
      for (const permissionId of promptPermissionIds) {
        const resolve = pendingPermissions.get(permissionId);
        if (resolve) resolve({ allow: false, response: 'disconnected' });
      }
    });

    // keepalive 注释用于验证 SSE 解析器忽略注释
    writeComment('keepalive');
    const historyText = session.history
      .map((text, index) => `#${index + 1} ${text}`)
      .join('；');
    const replyText = `第 ${turn} 轮回复：已收到「${prompt}」；本会话历史 ${session.history.length} 条：${historyText}`;
    writeEvent('message.part.updated', {
      type: 'message.part.updated',
      properties: {
        sessionID: session.id,
        part: {
          id: `prt_${++partSeq}`,
          sessionID: session.id,
          type: 'text',
          text: replyText,
        },
      },
    });

    if (prompt.includes('needs-approval')) {
      const permissionId = `perm_${++permissionSeq}`;
      promptPermissionIds.add(permissionId);
      const targetPath = 'src/mock-approval.ts';
      const diffText =
        '--- a/src/mock-approval.ts\n+++ b/src/mock-approval.ts\n+// NBot mock permission\n';
      writeEvent('permission.asked', {
        type: 'permission.asked',
        properties: {
          id: permissionId,
          sessionID: session.id,
          permission: 'edit',
          patterns: [targetPath],
          metadata: { filepath: targetPath, diff: diffText },
          options: [
            { id: 'allow_once', kind: 'allow_once', label: '允许本次' },
            { id: 'reject', kind: 'reject_once', label: '拒绝' },
          ],
        },
      });
      const outcome = await waitForPermission(permissionId, res);
      promptPermissionIds.delete(permissionId);
      if (closed) return;
      if (outcome.allow) {
        session.writes.push({ path: targetPath, turn });
        writeEvent('message.part.updated', {
          type: 'message.part.updated',
          properties: {
            sessionID: session.id,
            part: {
              id: `prt_${++partSeq}`,
              sessionID: session.id,
              type: 'text',
              text: `审批已通过：已写入 ${targetPath}（仅本次）`,
            },
          },
        });
      } else {
        writeEvent('message.part.updated', {
          type: 'message.part.updated',
          properties: {
            sessionID: session.id,
            part: {
              id: `prt_${++partSeq}`,
              sessionID: session.id,
              type: 'text',
              text: '审批已拒绝：未执行任何写入',
            },
          },
        });
      }
    }

    if (prompt.includes('subagent')) {
      writeEvent('session.child', {
        type: 'session.child',
        properties: {
          sessionID: session.id,
          childSessionID: `ses_child_${turn}`,
          title: 'Mock 子会话',
        },
      });
    }

    if (prompt.includes('compaction')) {
      writeEvent('session.compacted', {
        type: 'session.compacted',
        properties: {
          sessionID: session.id,
          summary: 'mock 上下文已压缩',
        },
      });
    }

    if (prompt.includes('slow-turn')) {
      const interrupted = await waitForInterrupt(session, 8000);
      if (closed) return;
      if (interrupted) {
        writeEvent('session.interrupted', {
          type: 'session.interrupted',
          properties: { sessionID: session.id },
        });
        finish();
        return;
      }
    }

    // 带 no-usage 的 prompt 不发送用量，用于断言运行时绝不伪造 0
    if (!prompt.includes('no-usage')) {
      writeEvent('usage', {
        type: 'usage',
        properties: {
          sessionID: session.id,
          tokens: {
            input: 12,
            output: 34,
            reasoning: 3,
            cache: { read: 2, write: 0 },
          },
          cost: 0.001,
        },
      });
    }

    writeEvent('session.idle', {
      type: 'session.idle',
      properties: { sessionID: session.id },
    });
    finish();
  }

  async function route(req, res) {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = url.pathname;
    const segments = pathname.split('/').filter(Boolean);
    const method = req.method ?? 'GET';

    if (method === 'GET' && pathname === '/app') {
      sendJson(res, 200, { name: 'opencode', version, healthy: true });
      return;
    }
    if (method === 'GET' && pathname === '/global/health') {
      sendJson(res, 200, { healthy: true, version });
      return;
    }
    if (method === 'GET' && pathname === '/config') {
      sendJson(res, 200, { version, model: 'mock/mock-large' });
      return;
    }
    if (
      method === 'GET' &&
      (pathname === '/models' ||
        pathname === '/model' ||
        pathname === '/config/providers')
    ) {
      sendJson(res, 200, {
        providers: [
          {
            id: 'mock',
            name: 'Mock Provider',
            models: {
              'mock-large': {
                id: 'mock-large',
                name: 'Mock Large',
                limit: { context: 200000 },
                variants: [
                  { id: 'low', settings: { reasoningEffort: 'low' } },
                  { id: 'medium', settings: { reasoningEffort: 'medium' } },
                  { id: 'high', settings: { reasoningEffort: 'high' } },
                  { id: 'xhigh', settings: { reasoningEffort: 'xhigh' } },
                ],
              },
              'mock-small': {
                id: 'mock-small',
                name: 'Mock Small',
                limit: { context: 128000 },
                variants: [
                  { id: 'none', settings: { thinking: false } },
                  { id: 'thinking', settings: { thinking: true } },
                ],
              },
            },
          },
        ],
      });
      return;
    }
    if (
      method === 'GET' &&
      (pathname === '/agent' || pathname === '/agents')
    ) {
      sendJson(res, 200, [
        { name: 'build', description: '默认构建 Agent' },
        { name: 'plan', description: '只读规划 Agent' },
      ]);
      return;
    }
    if (
      method === 'GET' &&
      (pathname === '/command' || pathname === '/commands')
    ) {
      sendJson(res, 200, [
        { name: 'review', description: '代码审查命令' },
      ]);
      return;
    }
    if (
      method === 'GET' &&
      (pathname === '/skill' ||
        pathname === '/skills' ||
        pathname === '/experimental/skill')
    ) {
      sendJson(res, 200, [
        { name: 'coding-flow', description: '内置编码工作流' },
      ]);
      return;
    }
    if (method === 'GET' && pathname === '/__test/state') {
      sendJson(res, 200, {
        version,
        sessions: [...sessions.values()].map(sessionSnapshot),
      });
      return;
    }

    if (
      method === 'POST' &&
      (pathname === '/session' || pathname === '/session.create')
    ) {
      const body = await readBody(req);
      const session = createSession({
        cwd: stringValue(body.cwd, body.directory),
        title: stringValue(body.title),
      });
      sendJson(res, 200, sessionSnapshot(session));
      return;
    }
    if (method === 'GET' && pathname === '/session/get') {
      const id = url.searchParams.get('id') ?? '';
      const session = sessions.get(id);
      if (!session) {
        sendJson(res, 404, { error: 'session not found' });
        return;
      }
      sendJson(res, 200, sessionSnapshot(session));
      return;
    }

    const routeSegments = segments[0] === 'api' ? segments.slice(1) : segments;
    if (routeSegments[0] === 'session' && routeSegments.length >= 2) {
      const session = sessions.get(decodeURIComponent(routeSegments[1]));
      if (!session) {
        sendJson(res, 404, { error: 'session not found' });
        return;
      }

      if (method === 'GET' && routeSegments.length === 2) {
        sendJson(res, 200, sessionSnapshot(session));
        return;
      }

      if (method === 'POST' && routeSegments[2] === 'model') {
        const body = await readBody(req);
        session.lastModelSwitch = body?.model ?? null;
        res.writeHead(204);
        res.end();
        return;
      }

      if (
        method === 'POST' &&
        (routeSegments[2] === 'fork' || routeSegments[2] === 'branch')
      ) {
        const body = await readBody(req);
        const child = createSession({
          parentID: session.id,
          cwd: session.cwd,
          title: stringValue(body.title),
        });
        child.history = [...session.history];
        child.messages = session.messages.map((message) => ({ ...message }));
        sendJson(res, 200, sessionSnapshot(child));
        return;
      }

      if (
        method === 'POST' &&
        (routeSegments[2] === 'prompt' || routeSegments[2] === 'message')
      ) {
        await handlePrompt(req, res, session);
        return;
      }

      if (
        method === 'POST' &&
        (routeSegments[2] === 'interrupt' || routeSegments[2] === 'abort')
      ) {
        session.interrupts += 1;
        if (session.interruptWaiter) session.interruptWaiter();
        sendJson(res, 200, { ok: true });
        return;
      }

      if (
        method === 'POST' &&
        (routeSegments[2] === 'permission' ||
          routeSegments[2] === 'permissions') &&
        routeSegments[3] &&
        routeSegments[4] === 'reply'
      ) {
        await handlePermissionReply(req, res, session, routeSegments[3]);
        return;
      }
    }

    if (
      method === 'POST' &&
      segments[0] === 'permission' &&
      segments[1] &&
      segments[2] === 'reply'
    ) {
      await handlePermissionReply(req, res, null, segments[1]);
      return;
    }

    sendJson(res, 404, { error: 'not found' });
  }

  async function handlePermissionReply(req, res, session, permissionIdRaw) {
    const permissionId = decodeURIComponent(permissionIdRaw);
    const body = await readBody(req);
    const raw = stringValue(
      body.response,
      body.optionId,
      body.reply,
      body.option,
      body.decision
    );
    const response = raw ?? 'reject';
    const allow = /^(allow|once|always|approve|accept)/i.test(response);
    const record = {
      permissionId,
      sessionID: session?.id ?? null,
      response,
      allow,
      at: new Date().toISOString(),
    };
    session?.permissionReplies.push(record);
    const resolver = pendingPermissions.get(permissionId);
    if (resolver) resolver({ allow, response });
    sendJson(res, 200, { ok: true, response, allow });
  }

  const server = http.createServer((req, res) => {
    route(req, res).catch((error) => {
      if (res.writableEnded) return;
      sendJson(res, 500, {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;

  return {
    url: `http://127.0.0.1:${port}`,
    port,
    version,
    getState: () => ({
      version,
      sessions: [...sessions.values()].map(sessionSnapshot),
    }),
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
