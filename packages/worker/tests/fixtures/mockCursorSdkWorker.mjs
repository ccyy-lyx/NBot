/**
 * Mock Cursor SDK 子进程（测试夹具，Node ESM）
 * 职责：用纯 stdio JSONL JSON-RPC 2.0 模拟 @cursor/sdk worker：
 * - initialize 返回 ready 与版本；`--unavailable` 模拟 SDK 未安装
 * - session.open/resume 维护内存（可选文件持久化）上下文，支持多会话
 * - session.prompt 流式返回 text/usage；文本含 needs-approval 时发起审批 server request
 * - 文本含 slow 时慢速流式输出，便于测试取消
 * - models.list / session.cancel / session.close
 * 约定：stdout 只输出协议帧；stderr 只输出诊断。
 */
import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';

const unavailable = process.argv.includes('--unavailable');
const stateFile = process.env.MOCK_CURSOR_STATE_FILE || '';
const sessions = new Map();
const pendingClientRequests = new Map();

let sessionSeq = 0;
let approvalSeq = 0;
let serverSeq = 0;
let eventSeq = 0;

/** 从 state 文件恢复会话：用于验证 SDK 进程重启后的 resume 上下文 */
function loadState() {
  if (!stateFile) return;
  try {
    const raw = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    for (const item of Array.isArray(raw?.sessions) ? raw.sessions : []) {
      if (!item || typeof item.id !== 'string') continue;
      sessions.set(item.id, {
        id: item.id,
        cwd: typeof item.cwd === 'string' ? item.cwd : process.cwd(),
        permissionMode:
          typeof item.permissionMode === 'string' ? item.permissionMode : 'full',
        model: typeof item.model === 'string' ? item.model : null,
        history: Array.isArray(item.history) ? item.history.slice(-50) : [],
        closed: false,
        currentTurn: null,
      });
    }
  } catch {
    // 首次运行没有状态文件属于正常情况
  }
}

function saveState() {
  if (!stateFile) return;
  try {
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(
      stateFile,
      JSON.stringify({
        sessions: [...sessions.values()].map((session) => ({
          id: session.id,
          cwd: session.cwd,
          permissionMode: session.permissionMode,
          model: session.model,
          history: session.history,
        })),
      })
    );
  } catch {
    // 测试状态持久化失败不应影响协议行为
  }
}

function write(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function diag(message) {
  process.stderr.write(`[mock-cursor-sdk-worker] ${String(message).slice(0, 1000)}\n`);
}

class RpcError extends Error {
  constructor(code, dataCode, message) {
    super(message);
    this.code = code;
    this.dataCode = dataCode;
  }
}

function failure(code, dataCode, message) {
  return new RpcError(code, dataCode, message);
}

function emitEvent(sessionId, type, data = {}) {
  eventSeq += 1;
  write({
    jsonrpc: '2.0',
    method: 'session.event',
    params: {
      sessionId,
      event: {
        type,
        eventId: `mock-${sessionId}-${eventSeq}`,
        ...data,
      },
    },
  });
}

/** 向 runtime 发起 server -> client 请求（审批） */
function requestFromClient(method, params) {
  serverSeq += 1;
  const id = `srv-${serverSeq}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingClientRequests.delete(id);
      reject(failure(-32000, 'MOCK_CLIENT_TIMEOUT', '等待前端响应超时'));
    }, 60_000);
    timer.unref?.();
    pendingClientRequests.set(id, { resolve, reject, timer });
    write({ jsonrpc: '2.0', id, method, params });
  });
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function findSession(params) {
  const id = typeof params?.sessionId === 'string' ? params.sessionId : '';
  return sessions.get(id) ?? null;
}

function finishTurn(session, turn, cancelled) {
  session.currentTurn = null;
  emitEvent(session.id, 'done', {
    content: cancelled ? '本轮已取消' : '本轮完成',
    cancelled,
  });
  turn.resolveCompleted?.();
  return cancelled
    ? { cancelled: true, sessionId: session.id }
    : { ok: true, sessionId: session.id, turnId: session.history.length };
}

async function handlePrompt(params) {
  const session = findSession(params);
  if (!session) {
    throw failure(-32004, 'CURSOR_SESSION_NOT_FOUND', '找不到模拟会话');
  }
  if (session.closed) {
    throw failure(-32004, 'CURSOR_SESSION_NOT_FOUND', '模拟会话已关闭，请先 resume');
  }
  if (session.currentTurn) {
    throw failure(-32005, 'CURSOR_SESSION_BUSY', '模拟会话已有轮次在执行');
  }
  const text = typeof params?.text === 'string' ? params.text : '';
  const turn = { cancelled: false, resolveCompleted: null };
  turn.completed = new Promise((resolve) => {
    turn.resolveCompleted = resolve;
  });
  session.currentTurn = turn;
  session.history.push(text);
  saveState();
  const round = session.history.length;
  const model = session.model ?? '默认模型';
  const context = session.history.join(' / ');

  // 测试用协议变体：拒绝、取消、无事件成功与伪造会话均必须由运行时保守处理。
  if (text.includes('mock-ok-false')) {
    session.currentTurn = null;
    emitEvent(session.id, 'error', { content: '模拟拒绝本轮' });
    emitEvent(session.id, 'done', { content: '本轮失败' });
    return { ok: false, error: '模拟拒绝本轮', sessionId: session.id, turnId: round };
  }
  if (text.includes('mock-cancel-result')) {
    session.currentTurn = null;
    emitEvent(session.id, 'done', { content: '本轮已取消', cancelled: true });
    return { cancelled: true, sessionId: session.id, turnId: round };
  }
  if (text.includes('mock-no-events')) {
    session.currentTurn = null;
    return { ok: true, sessionId: session.id, turnId: round };
  }
  if (text.includes('mock-wrong-session')) {
    session.currentTurn = null;
    emitEvent(session.id, 'text', { content: '伪造会话结果' });
    emitEvent(session.id, 'done', { content: '本轮完成' });
    return { ok: true, sessionId: 'other-session', turnId: round };
  }
  if (text.includes('mock-done-only')) {
    session.currentTurn = null;
    emitEvent(session.id, 'done', { content: '仅合成完成' });
    return { ok: true, sessionId: session.id, turnId: round };
  }
  if (text.includes('mock-error-only-ok')) {
    session.currentTurn = null;
    emitEvent(session.id, 'error', { content: '仅错误后结束' });
    emitEvent(session.id, 'done', { content: '本轮失败' });
    return { ok: true, sessionId: session.id, turnId: round };
  }

  emitEvent(session.id, 'thought', { content: `模拟思考：准备处理第 ${round} 轮` });
  await delay(5);
  if (turn.cancelled) return finishTurn(session, turn, true);

  // 测试“只有思考没有正文”的通道异常；真实 SDK 若形状变化也走同一兜底
  if (!text.includes('only-thought')) {
    emitEvent(session.id, 'text', {
      content: `第 ${round} 轮（模型：${model}）：${text}；上下文：${context}`,
    });
  }
  emitEvent(session.id, 'usage', {
    inputTokens: round * 10,
    outputTokens: 6,
    model,
  });

  if (text.includes('needs-approval')) {
    const diffText = [
      '--- a/mock-approval.txt',
      '+++ b/mock-approval.txt',
      '@@ -1 +1 @@',
      '-旧内容',
      '+新内容',
    ].join('\n');
    const options = [
      { kind: 'allow_once', label: '允许一次', optionId: 'opt-allow-once' },
      { kind: 'allow_always', label: '总是允许', optionId: 'opt-allow-always' },
      { kind: 'reject_once', label: '拒绝', optionId: 'opt-reject-once' },
    ];
    const approvalParams = {
      sessionId: session.id,
      reqId: `mock-approval-${++approvalSeq}`,
      actionType: 'file_write',
      targetPath: path.join(session.cwd, 'mock-approval.txt'),
      diffText,
      commandText: null,
      options,
      permissionMode: session.permissionMode,
    };
    emitEvent(session.id, 'approval', approvalParams);
    const response = await requestFromClient('session.approval', approvalParams);
    if (turn.cancelled) return finishTurn(session, turn, true);
    const optionId =
      response && typeof response.optionId === 'string' ? response.optionId : null;
    if (optionId === 'opt-allow-once' || optionId === 'opt-allow-always') {
      emitEvent(session.id, 'tool_call', {
        title: 'write_file',
        targetPath: approvalParams.targetPath,
        commandText: null,
        payload: { name: 'write_file', status: 'completed', optionId },
      });
      emitEvent(session.id, 'diff', {
        targetPath: approvalParams.targetPath,
        diffText,
      });
      emitEvent(session.id, 'text', { content: `审批通过（${optionId}），已模拟写入` });
    } else {
      emitEvent(session.id, 'text', {
        content: `审批被拒绝（${optionId ?? 'none'}），未执行任何写入`,
      });
    }
  }

  if (text.includes('slow')) {
    for (let index = 1; index <= 10; index += 1) {
      await delay(25);
      if (turn.cancelled) return finishTurn(session, turn, true);
      emitEvent(session.id, 'text', {
        content: `慢速输出 ${index}/10`,
        providerItemId: `slow-${index}`,
      });
    }
  }

  return finishTurn(session, turn, false);
}

const handlers = {
  initialize: async () =>
    unavailable
      ? {
          ready: false,
          version: 'mock-sdk-unavailable',
          reason: 'CURSOR_SDK_UNAVAILABLE: 模拟未安装 @cursor/sdk',
        }
      : { ready: true, version: 'mock-sdk-1.0' },

  'session.open': async (params) => {
    const cwd = typeof params?.cwd === 'string' ? params.cwd : process.cwd();
    sessionSeq += 1;
    const id = `mock-session-${process.pid}-${sessionSeq}`;
    sessions.set(id, {
      id,
      cwd,
      permissionMode:
        typeof params?.permissionMode === 'string'
          ? params.permissionMode
          : 'full',
      model: typeof params?.model === 'string' ? params.model : null,
      history: [],
      closed: false,
      currentTurn: null,
    });
    saveState();
    return { sessionId: id };
  },

  'session.resume': async (params) => {
    const ref = typeof params?.ref === 'string' ? params.ref : '';
    const session = sessions.get(ref);
    if (!session) {
      throw failure(
        -32004,
        'CURSOR_SESSION_NOT_FOUND',
        `找不到可续接的模拟会话：${ref}`
      );
    }
    session.closed = false;
    session.cwd =
      typeof params?.cwd === 'string' ? params.cwd : session.cwd;
    session.permissionMode =
      typeof params?.permissionMode === 'string'
        ? params.permissionMode
        : session.permissionMode;
    session.model =
      typeof params?.model === 'string' ? params.model : session.model;
    saveState();
    return { sessionId: ref, resumed: true };
  },

  'session.prompt': async (params) => handlePrompt(params),

  'session.cancel': async (params) => {
    const session = findSession(params);
    if (!session || !session.currentTurn) return { cancelled: false };
    const turn = session.currentTurn;
    turn.cancelled = true;
    // 等 prompt 流真正收尾后再回响应，避免下一轮与旧流交叉
    await turn.completed;
    return { cancelled: true };
  },

  'session.close': async (params) => {
    const session = findSession(params);
    if (!session) return { ok: true };
    if (session.currentTurn) session.currentTurn.cancelled = true;
    // 只关闭活动句柄，保留历史以便 resume 验证上下文恢复
    session.closed = true;
    session.currentTurn = null;
    saveState();
    return { ok: true };
  },

  'models.list': async () => ({
    models: [
      { id: 'mock-model-a', name: 'Mock Model A' },
      {
        id: 'mock-model-b',
        name: 'Mock Model B',
        tag: 'beta',
        parameters: [
          {
            id: 'context',
            displayName: 'Context',
            values: [
              { value: '272k', displayName: '272K' },
              { value: '1m', displayName: '1M' },
            ],
          },
          {
            id: 'fast',
            displayName: 'Fast',
            values: [
              { value: 'standard', displayName: '标准' },
              { value: 'fast', displayName: '快速' },
            ],
          },
        ],
        variants: [
          {
            params: [
              { id: 'context', value: '1m' },
              { id: 'fast', value: 'fast' },
            ],
            displayName: '1M Fast',
            isDefault: true,
          },
          {
            params: [{ id: 'context', value: '272k' }],
            displayName: '272K',
            isMaxMode: false,
          },
        ],
        aliases: ['mock-b'],
      },
    ],
    defaultModel: 'mock-model-a',
  }),
};

async function dispatch(id, method, params) {
  try {
    const handler = handlers[method];
    if (!handler) {
      throw failure(-32601, 'METHOD_NOT_FOUND', `未知方法：${method}`);
    }
    const result = await handler(params ?? {});
    write({ jsonrpc: '2.0', id, result });
  } catch (error) {
    const rpcError =
      error instanceof RpcError
        ? error
        : failure(-32000, 'MOCK_WORKER_ERROR', String(error?.message ?? error));
    diag(`${method} 失败：${rpcError.message}`);
    write({
      jsonrpc: '2.0',
      id,
      error: {
        code: rpcError.code,
        message: rpcError.message,
        data: { code: rpcError.dataCode },
      },
    });
  }
}

function handleClientResponse(message) {
  if (message.id === undefined || message.id === null) return;
  const key = String(message.id);
  const pending = pendingClientRequests.get(key);
  if (!pending) return;
  pendingClientRequests.delete(key);
  clearTimeout(pending.timer);
  if (message.error) {
    pending.reject(
      failure(
        message.error.code ?? -32000,
        'MOCK_CLIENT_ERROR',
        message.error.message ?? '客户端返回错误'
      )
    );
    return;
  }
  pending.resolve(message.result);
}

loadState();

const reader = createInterface({ input: process.stdin, crlfDelay: Infinity });

reader.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let message;
  try {
    message = JSON.parse(trimmed);
  } catch {
    diag('忽略非法 JSON 行');
    return;
  }
  if (!message || typeof message !== 'object') return;
  if (typeof message.method === 'string') {
    if (message.id !== undefined && message.id !== null) {
      // 不 await：保证 cancel 可打断正在流式输出的 prompt
      void dispatch(message.id, message.method, message.params ?? {});
    }
    return;
  }
  handleClientResponse(message);
});

reader.on('close', () => {
  for (const pending of pendingClientRequests.values()) {
    clearTimeout(pending.timer);
    pending.reject(failure(-32000, 'MOCK_WORKER_EXITED', '模拟子进程关闭'));
  }
  pendingClientRequests.clear();
  sessions.clear();
});
