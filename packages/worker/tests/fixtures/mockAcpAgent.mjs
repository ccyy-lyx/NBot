/**
 * Mock ACP v1 Agent（测试夹具，packages/worker/tests/fixtures）
 * 职责：以 JSONL 实现 initialize / session/new / session/prompt / session/resume /
 * session/load / session/cancel / session/close，以及 session/request_permission 与
 * elicitation/create 两个服务端请求；不联网、不写项目目录。
 *
 * 通过 MOCK_ACP_STORE 指定会话存储文件，使关闭进程后仍可按同一 sessionId 恢复上下文。
 */
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const storePath = process.env.MOCK_ACP_STORE || '';

function loadStore() {
  if (!storePath) return { sessions: {}, nextId: 1 };
  try {
    const parsed = JSON.parse(fs.readFileSync(storePath, 'utf8'));
    return {
      sessions:
        parsed && typeof parsed.sessions === 'object' && parsed.sessions
          ? parsed.sessions
          : {},
      nextId: Number.isFinite(parsed?.nextId) ? parsed.nextId : 1,
    };
  } catch {
    return { sessions: {}, nextId: 1 };
  }
}

const store = loadStore();
const sessions = store.sessions;

function persist() {
  if (!storePath) return;
  try {
    fs.mkdirSync(path.dirname(storePath), { recursive: true });
    fs.writeFileSync(storePath, JSON.stringify(store));
  } catch {
    // 测试环境下忽略持久化失败，内存态仍可用
  }
}

function send(payload) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...payload })}\n`);
}

function sendUpdate(sessionId, update) {
  send({
    method: 'session/update',
    params: { sessionId, update },
  });
}

function sendText(sessionId, text) {
  sendUpdate(sessionId, {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text },
  });
}

function sendThought(sessionId, text) {
  sendUpdate(sessionId, {
    sessionUpdate: 'agent_thought_chunk',
    content: { type: 'text', text },
  });
}

function sessionCapabilities(sessionId) {
  const modelId = process.env.MOCK_ACP_MODEL_ID ?? 'mock-model';
  return {
    sessionId,
    modes: {
      availableModes: [{ id: 'default', name: '默认' }],
      currentModeId: 'default',
    },
    models: {
      availableModels: [{ modelId, name: `Mock ${modelId}` }],
      currentModelId: modelId,
    },
    configOptions: [
      {
        id: 'model',
        name: '模型',
        category: 'model',
        type: 'select',
        options: [{ value: modelId, name: `Mock ${modelId}` }],
        currentValue: modelId,
      },
      {
        id: 'reasoning_effort',
        name: '思考强度',
        category: 'reasoning',
        type: 'select',
        options: [
          { value: 'low', name: '低' },
          { value: 'high', name: '高' },
        ],
        currentValue: 'low',
      },
      {
        id: 'fast',
        name: 'Fast',
        category: 'speed',
        type: 'select',
        options: [
          { value: 'off', name: 'Off' },
          { value: 'on', name: 'On' },
        ],
        currentValue: 'off',
      },
    ],
  };
}

function sendAvailableCommands(sessionId) {
  sendUpdate(sessionId, {
    sessionUpdate: 'available_commands_update',
    commands: [{ name: 'review', description: '代码审查' }],
  });
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 服务端发往客户端的请求（权限/提问），等待客户端 JSON-RPC 响应 */
const pendingClientRequests = new Map();
let nextServerRequestId = 1000;

function requestClient(sessionId, method, params, state) {
  const id = nextServerRequestId++;
  return new Promise((resolve) => {
    pendingClientRequests.set(id, { resolve, sessionId, state });
    if (state) state.pendingRequestIds.push(id);
    send({ id, method, params });
  });
}

/** 每轮 prompt 的活动状态 */
const activePrompts = new Map();

function completePrompt(state, stopReason, text) {
  if (state.done) return;
  state.done = true;
  activePrompts.delete(state.sessionId);
  if (text) sendText(state.sessionId, text);
  send({
    id: state.promptId,
    result: { stopReason, text: state.lastText },
  });
}

function handleCancel(sessionId) {
  const state = activePrompts.get(sessionId);
  if (!state || state.done) return;
  state.cancelled = true;
  for (const requestId of state.pendingRequestIds.splice(0)) {
    const pending = pendingClientRequests.get(requestId);
    if (pending) {
      pendingClientRequests.delete(requestId);
      pending.resolve({ __cancelled: true });
    }
  }
  state.cancelResolve?.();
  state.cancelResolve = null;
  completePrompt(state, 'cancelled', '本轮已取消');
}

async function handlePrompt(id, params) {
  const sessionId = String(params.sessionId ?? '');
  const session = sessions[sessionId];
  if (!session) {
    send({
      id,
      error: { code: -32002, message: `session not found: ${sessionId}` },
    });
    return;
  }
  if (activePrompts.has(sessionId)) {
    send({
      id,
      error: { code: -32000, message: 'session busy: 当前会话已有轮次在运行' },
    });
    return;
  }

  const blocks = Array.isArray(params.prompt) ? params.prompt : [];
  const text = blocks
    .filter((block) => block && block.type === 'text')
    .map((block) => String(block.text ?? ''))
    .join('\n');
  if (!Array.isArray(session.history)) session.history = [];
  session.history.push(text);
  persist();

  const state = {
    sessionId,
    promptId: id,
    done: false,
    cancelled: false,
    pendingRequestIds: [],
    cancelResolve: null,
    lastText: '',
  };
  activePrompts.set(sessionId, state);
  const cancelPromise = new Promise((resolve) => {
    state.cancelResolve = resolve;
  });

  await delay(10);
  if (state.done || state.cancelled) return;

  // 覆盖 tool_call / tool_call_update / plan / thought / usage 的事件归一
  sendThought(sessionId, '正在分析本轮上下文');
  sendUpdate(sessionId, {
    sessionUpdate: 'tool_call',
    toolCallId: 'tc-mock-1',
    title: '读取会话上下文',
    kind: 'read',
    status: 'in_progress',
    locations: [{ path: path.join(String(session.cwd ?? ''), 'README.md') }],
  });
  await delay(5);
  if (state.done || state.cancelled) return;
  sendUpdate(sessionId, {
    sessionUpdate: 'tool_call_update',
    toolCallId: 'tc-mock-1',
    title: '读取会话上下文',
    kind: 'read',
    status: 'completed',
    content: [{ type: 'text', text: 'ok' }],
  });
  sendUpdate(sessionId, {
    sessionUpdate: 'plan',
    entries: [
      { content: '回显会话上下文', priority: 'high', status: 'completed' },
      { content: '完成本轮', priority: 'medium', status: 'in_progress' },
    ],
  });
  sendUpdate(sessionId, {
    sessionUpdate: 'usage_update',
    used: session.history.length * 100,
    size: 10000,
  });

  const historyBefore = session.history.slice(0, -1);
  const chunks = [
    `第 ${session.history.length} 轮`,
    `cwd=${String(session.cwd ?? '')}`,
    `你刚才说：${text}`,
    historyBefore.length > 0
      ? `此前内容：${historyBefore.join(' | ')}`
      : '这是本会话第一轮',
  ];
  for (const chunk of chunks) {
    if (state.done || state.cancelled) return;
    state.lastText = state.lastText ? `${state.lastText}\n${chunk}` : chunk;
    sendText(sessionId, chunk);
    await delay(5);
  }
  if (state.done || state.cancelled) return;

  if (text.includes('needs-permission')) {
    const result = await Promise.race([
      requestClient(
        sessionId,
        'session/request_permission',
        {
          sessionId,
          toolCall: {
            toolCallId: 'tc-perm-1',
            title: '写入 perm.txt',
            kind: 'edit',
            status: 'pending',
            locations: [{ path: path.join(String(session.cwd ?? ''), 'perm.txt') }],
            content: [
              {
                type: 'diff',
                path: path.join(String(session.cwd ?? ''), 'perm.txt'),
                oldText: '',
                newText: '允许后才写入\n',
              },
            ],
          },
          options: [
            { kind: 'allow_once', optionId: 'opt-allow', label: '允许' },
            { kind: 'reject_once', optionId: 'opt-reject', label: '拒绝' },
          ],
        },
        state
      ),
      cancelPromise,
    ]);
    if (state.done || state.cancelled) return;
    const optionId =
      result?.outcome?.outcome === 'selected'
        ? String(result.outcome.optionId)
        : '';
    if (optionId === 'opt-allow') {
      completePrompt(state, 'end_turn', '已执行：本次允许写入 perm.txt');
    } else if (optionId === 'opt-reject') {
      completePrompt(state, 'end_turn', '未执行：用户拒绝写入 perm.txt');
    } else {
      completePrompt(state, 'end_turn', '未执行：未获得有效授权');
    }
    return;
  }

  if (text.includes('ask')) {
    const result = await Promise.race([
      requestClient(
        sessionId,
        'elicitation/create',
        {
          sessionId,
          message: '请选择方案',
          requestedSchema: {
            type: 'object',
            properties: {
              choice: {
                type: 'string',
                title: '选择方案',
                description: '请选择 A 或 B',
                enum: ['方案A', '方案B'],
              },
            },
            required: ['choice'],
          },
        },
        state
      ),
      cancelPromise,
    ]);
    if (state.done || state.cancelled) return;
    if (result?.action === 'accept') {
      completePrompt(
        state,
        'end_turn',
        `收到回答：${String(result.content?.choice ?? '（空）')}`
      );
    } else {
      completePrompt(state, 'end_turn', '提问已取消，未执行');
    }
    return;
  }

  if (text.includes('slow-cancel')) {
    await cancelPromise;
    if (!state.done) {
      completePrompt(state, 'cancelled', '本轮已取消');
    }
    return;
  }

  completePrompt(state, 'end_turn');
}

function handleRequest(id, method, params) {
  switch (method) {
    case 'initialize': {
      send({
        id,
        result: {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: true,
            sessionResume: true,
            promptCapabilities: {
              image: true,
              audio: false,
              embeddedContext: true,
            },
          },
          agentInfo: { name: 'mock-acp-agent', version: '1.0.0-test' },
          configOptions: sessionCapabilities('mock').configOptions,
        },
      });
      return;
    }
    case 'session/new': {
      const sessionId = `sess-${store.nextId++}`;
      sessions[sessionId] = {
        cwd: String(params.cwd ?? process.cwd()),
        history: [],
        createdAt: new Date().toISOString(),
      };
      persist();
      send({ id, result: sessionCapabilities(sessionId) });
      sendAvailableCommands(sessionId);
      return;
    }
    case 'session/set_config_option': {
      const sessionId = String(params.sessionId ?? '');
      const session = sessions[sessionId];
      if (!session) {
        send({
          id,
          error: { code: -32002, message: `session not found: ${sessionId}` },
        });
        return;
      }
      const configId = String(params.configId ?? '');
      const value = String(params.value ?? '');
      const declared = sessionCapabilities(sessionId).configOptions.some(
        (option) => option.id === configId
      );
      if (!declared) {
        send({
          id,
          error: {
            code: -32602,
            message: `unknown config option: ${configId}`,
          },
        });
        return;
      }
      session.lastConfig = { configId, value };
      session.configHistory = [
        ...(Array.isArray(session.configHistory) ? session.configHistory : []),
        { configId, value },
      ];
      const capabilities = sessionCapabilities(sessionId);
      for (const option of capabilities.configOptions) {
        if (option.id === configId) option.currentValue = value;
      }
      persist();
      send({ id, result: { configOptions: capabilities.configOptions } });
      sendUpdate(sessionId, {
        sessionUpdate: 'config_option_update',
        configOptions: capabilities.configOptions,
      });
      return;
    }
    case 'session/resume':
    case 'session/load': {
      const sessionId = String(params.sessionId ?? '');
      const session = sessions[sessionId];
      if (!session) {
        send({
          id,
          error: { code: -32002, message: `session not found: ${sessionId}` },
        });
        return;
      }
      if (!Array.isArray(session.history)) session.history = [];
      if (method === 'session/load') {
        for (const past of session.history) {
          sendText(sessionId, `[历史] ${past}`);
        }
      }
      send({ id, result: sessionCapabilities(sessionId) });
      sendAvailableCommands(sessionId);
      return;
    }
    case 'session/prompt': {
      void handlePrompt(id, params);
      return;
    }
    case 'session/close': {
      const sessionId = String(params.sessionId ?? '');
      if (!sessions[sessionId]) {
        send({
          id,
          error: { code: -32002, message: `session not found: ${sessionId}` },
        });
        return;
      }
      send({ id, result: {} });
      setTimeout(() => process.exit(0), 20);
      return;
    }
    default:
      send({
        id,
        error: { code: -32601, message: `method not found: ${method}` },
      });
  }
}

function handleClientResponse(message) {
  const pending = pendingClientRequests.get(message.id);
  if (!pending) return;
  pendingClientRequests.delete(message.id);
  const state = pending.state;
  if (state) {
    const index = state.pendingRequestIds.indexOf(message.id);
    if (index >= 0) state.pendingRequestIds.splice(index, 1);
  }
  pending.resolve(
    message.error ? { __error: message.error } : message.result ?? {}
  );
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let message;
  try {
    message = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (!message || typeof message !== 'object') return;
  if (message.method && message.id !== undefined) {
    handleRequest(message.id, String(message.method), message.params ?? {});
    return;
  }
  if (message.method === 'session/cancel') {
    handleCancel(String(message.params?.sessionId ?? ''));
    return;
  }
  if (message.method) {
    // 未声明的客户端通知直接忽略
    return;
  }
  if (message.id !== undefined) {
    handleClientResponse(message);
  }
});

rl.on('close', () => {
  process.exit(0);
});
