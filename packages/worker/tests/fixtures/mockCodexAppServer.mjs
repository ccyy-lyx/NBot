/**
 * 最小 Codex app-server 模拟器（测试 fixture）
 * 职责：通过 stdin/stdout 交换 JSONL JSON-RPC 2.0，模拟 initialize、thread/start|resume、
 * turn/start|interrupt、审批/提问 server 请求、model/list 与 config；线程历史默认仅驻留内存，
 * 仅供 NBot Worker 契约测试使用，不连接任何网络或真实凭据。
 */
import { readFileSync, writeFileSync } from 'node:fs';
import readline from 'node:readline';

const stateFile = process.env.MOCK_CODEX_STATE_FILE ?? '';

/** threadId -> { id, history, model, effort, turnSeq, cwd, current } */
const threads = new Map();
let nextThreadId = 1;
let nextServerRequestId = 1000;

function send(payload) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...payload })}\n`);
}

function reply(id, result) {
  send({ id, result });
}

function replyError(id, code, message) {
  send({ id, error: { code, message } });
}

function notify(method, params) {
  send({ method, params });
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function loadState() {
  if (!stateFile) return;
  try {
    const data = JSON.parse(readFileSync(stateFile, 'utf8'));
    if (Number.isInteger(data?.nextThreadId)) {
      nextThreadId = data.nextThreadId;
    }
    for (const [id, row] of Object.entries(data?.threads ?? {})) {
      threads.set(id, {
        id,
        history: Array.isArray(row.history) ? row.history : [],
        model: row.model ?? 'gpt-mock-a',
        effort: row.effort ?? 'medium',
        turnSeq: Number(row.turnSeq ?? 0),
        cwd: row.cwd ?? process.cwd(),
        approvalPolicy: row.approvalPolicy ?? 'never',
        sandbox: row.sandbox ?? 'workspace-write',
        current: null,
      });
    }
  } catch {
    // 测试状态文件损坏时按空状态启动
  }
}

function saveState() {
  if (!stateFile) return;
  try {
    const data = { nextThreadId, threads: {} };
    for (const [id, thread] of threads) {
      data.threads[id] = {
        history: thread.history,
        model: thread.model,
        effort: thread.effort,
        turnSeq: thread.turnSeq,
        cwd: thread.cwd,
        approvalPolicy: thread.approvalPolicy,
        sandbox: thread.sandbox,
        additionalDirectories: thread.additionalDirectories,
      };
    }
    writeFileSync(stateFile, JSON.stringify(data));
  } catch {
    // 测试落盘失败不影响协议主流程
  }
}

function createThread(params = {}) {
  const id = `thread-${nextThreadId}`;
  nextThreadId += 1;
  const thread = {
    id,
    history: [],
    model: params.model ?? 'gpt-mock-a',
    // 兼容 0.175.0 的 config.model_reasoning_effort 与旧顶层字段
    effort:
      params.config?.model_reasoning_effort ??
      params.reasoningEffort ??
      'medium',
    serviceTier:
      params.serviceTier === null
        ? 'standard'
        : (params.serviceTier ?? 'standard'),
    turnSeq: 0,
    cwd: params.cwd ?? process.cwd(),
    approvalPolicy: params.approvalPolicy ?? 'never',
    sandbox: params.sandbox ?? 'workspace-write',
    additionalDirectories: params.additionalDirectories ?? [],
    current: null,
  };
  threads.set(id, thread);
  saveState();
  return thread;
}

function extractPrompt(params) {
  if (typeof params.prompt === 'string') return params.prompt;
  if (typeof params.text === 'string') return params.text;
  if (Array.isArray(params.input)) {
    return params.input
      .filter((item) => item && item.type === 'text')
      .map((item) => String(item.text ?? ''))
      .join('\n');
  }
  return '';
}

/** 向客户端发 server 请求并等待响应（审批/提问） */
function requestFromClient(method, params) {
  const id = nextServerRequestId;
  nextServerRequestId += 1;
  return new Promise((resolve) => {
    pendingServerRequests.set(id, resolve);
    send({ id, method, params });
  });
}

const pendingServerRequests = new Map();

function finishTurn(thread, turnId, stopReason) {
  if (thread.current?.turnId === turnId) {
    thread.current = null;
  }
  notify('turn/completed', {
    threadId: thread.id,
    turnId,
    turn: { id: turnId, status: stopReason },
    stopReason,
  });
  saveState();
}

async function runNormalTurn(thread, turnId, prompt) {
  const itemId = `item-${thread.id}-${thread.turnSeq}-msg`;
  const text = `history=${thread.history.length}; model=${thread.model}; effort=${thread.effort}; serviceTier=${thread.serviceTier ?? 'standard'}; serviceTierCleared=${thread.serviceTierCleared === true}; prompt=${prompt}`;
  notify('item/started', {
    threadId: thread.id,
    turnId,
    item: { id: itemId, type: 'agentMessage', text: '' },
  });
  notify('item/updated', {
    threadId: thread.id,
    turnId,
    item: { id: itemId, type: 'agentMessage', text: text.slice(0, 16) },
  });
  await delay(5);
  notify('item/completed', {
    threadId: thread.id,
    turnId,
    item: { id: itemId, type: 'agentMessage', text },
  });
  notify('thread/tokenUsage/updated', {
    threadId: thread.id,
    turnId,
    usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 },
  });
  finishTurn(thread, turnId, 'completed');
}

async function runApprovalTurn(thread, turnId, prompt) {
  const turnSeq = thread.turnSeq;
  const commandItemId = `item-${thread.id}-${turnSeq}-cmd`;
  const messageItemId = `item-${thread.id}-${turnSeq}-msg`;
  const command = ['powershell', '-NoProfile', '-Command', 'Write-Output approval-probe'];

  notify('item/started', {
    threadId: thread.id,
    turnId,
    item: {
      id: commandItemId,
      type: 'commandExecution',
      command,
      cwd: thread.cwd,
      status: 'inProgress',
    },
  });

  const result = await requestFromClient('item/commandExecution/requestApproval', {
    threadId: thread.id,
    turnId,
    itemId: commandItemId,
    command,
    cwd: thread.cwd,
    reason: '测试命令需要人工审批',
    actionType: 'terminal_exec',
    options: [
      { optionId: 'allow-once', kind: 'allow_once', label: '允许本次' },
      { optionId: 'always-allow', kind: 'allow_always', label: '始终允许' },
      { optionId: 'reject-once', kind: 'reject_once', label: '拒绝本次' },
      { optionId: 'cancel', kind: 'cancel', label: '取消' },
    ],
  });

  const optionId = String(result?.optionId ?? result?.decision ?? '');
  const allowed =
    result?.approved === true ||
    optionId === 'allow-once' ||
    optionId === 'always-allow' ||
    optionId === 'accept' ||
    optionId === 'acceptForSession';
  const cancelled = optionId === 'cancel';
  const outcome = allowed
    ? 'command executed'
    : cancelled
      ? 'command not executed (cancelled)'
      : 'command not executed (rejected)';

  notify('item/completed', {
    threadId: thread.id,
    turnId,
    item: {
      id: commandItemId,
      type: 'commandExecution',
      command,
      cwd: thread.cwd,
      status: allowed ? 'completed' : 'declined',
      aggregatedOutput: allowed ? 'approval-probe' : '',
    },
  });
  notify('item/completed', {
    threadId: thread.id,
    turnId,
    item: {
      id: messageItemId,
      type: 'agentMessage',
      text: `approval=${optionId || 'unknown'}; ${outcome}; prompt=${prompt}`,
    },
  });
  finishTurn(thread, turnId, allowed ? 'completed' : 'declined');
}

async function runQuestionTurn(thread, turnId, prompt) {
  const messageItemId = `item-${thread.id}-${thread.turnSeq}-question`;
  const result = await requestFromClient('item/tool/requestUserInput', {
    threadId: thread.id,
    turnId,
    title: '请选择部署目标',
    questions: [
      {
        id: 'q1',
        header: '选择环境',
        question: '本次部署到哪个环境？',
        required: true,
        multiple: false,
        options: [
          { id: 'staging', label: '预发' },
          { id: 'prod', label: '生产' },
        ],
      },
    ],
  });
  notify('item/completed', {
    threadId: thread.id,
    turnId,
    item: {
      id: messageItemId,
      type: 'agentMessage',
      text: `answer=${JSON.stringify(result?.answers ?? [])}; prompt=${prompt}`,
    },
  });
  finishTurn(thread, turnId, 'completed');
}

async function runSlowTurn(thread, turnId, prompt) {
  const itemId = `item-${thread.id}-${thread.turnSeq}-slow`;
  notify('item/started', {
    threadId: thread.id,
    turnId,
    item: { id: itemId, type: 'agentMessage', text: '' },
  });
  for (let index = 1; index <= 40; index += 1) {
    await delay(30);
    if (!thread.current || thread.current.turnId !== turnId || thread.current.interrupted) {
      notify('item/completed', {
        threadId: thread.id,
        turnId,
        item: { id: itemId, type: 'agentMessage', text: 'slow-interrupted' },
      });
      finishTurn(thread, turnId, 'interrupted');
      return;
    }
    notify('item/updated', {
      threadId: thread.id,
      turnId,
      item: { id: itemId, type: 'agentMessage', text: `slow-${index}` },
    });
  }
  notify('item/completed', {
    threadId: thread.id,
    turnId,
    item: { id: itemId, type: 'agentMessage', text: `slow-done; prompt=${prompt}` },
  });
  finishTurn(thread, turnId, 'completed');
}

async function runTurn(thread, turnId, prompt) {
  notify('turn/started', {
    threadId: thread.id,
    turnId,
    turn: { id: turnId, status: 'inProgress' },
  });
  notify('turn/plan/updated', {
    threadId: thread.id,
    turnId,
    plan: [
      { step: '读取上下文', status: 'completed' },
      { step: '生成回复', status: 'inProgress' },
    ],
  });
  await delay(5);

  if (thread.current?.interrupted) {
    finishTurn(thread, turnId, 'interrupted');
    return;
  }
  if (prompt.includes('needs-approval')) {
    await runApprovalTurn(thread, turnId, prompt);
    return;
  }
  if (prompt.includes('ask-question')) {
    await runQuestionTurn(thread, turnId, prompt);
    return;
  }
  if (prompt.includes('slow-turn')) {
    await runSlowTurn(thread, turnId, prompt);
    return;
  }
  await runNormalTurn(thread, turnId, prompt);
}

function handleRequest(id, method, params) {
  if (method === 'initialize') {
    reply(id, {
      protocolVersion: 1,
      serverInfo: { name: 'mock-codex-app-server', version: '0.0.1' },
      capabilities: { modelList: true, approvals: true, questions: true },
    });
    return;
  }

  if (method === 'thread/start') {
    const thread = createThread(params);
    reply(id, {
      threadId: thread.id,
      thread: {
        id: thread.id,
        cwd: thread.cwd,
        model: thread.model,
        reasoningEffort: thread.effort,
        serviceTier: thread.serviceTier,
        approvalPolicy: thread.approvalPolicy,
        sandbox: thread.sandbox,
      },
    });
    return;
  }

  if (method === 'thread/resume') {
    const threadId = String(params.threadId ?? '');
    const thread = threads.get(threadId);
    if (!thread) {
      replyError(id, -32004, `thread not found: ${threadId}`);
      return;
    }
    if (typeof params.model === 'string') thread.model = params.model;
    thread.additionalDirectories = params.additionalDirectories ?? [];
    // 0.175.0 用 config.model_reasoning_effort；旧字段保留兼容
    const nextEffort =
      params.config?.model_reasoning_effort ?? params.reasoningEffort;
    if (typeof nextEffort === 'string') {
      thread.effort = nextEffort;
    }
    if (Object.prototype.hasOwnProperty.call(params, 'serviceTier')) {
      thread.serviceTier =
        params.serviceTier === null ? 'standard' : String(params.serviceTier);
    }
    thread.cwd = params.cwd ?? thread.cwd;
    saveState();
    reply(id, {
      threadId: thread.id,
      thread: {
        id: thread.id,
        cwd: thread.cwd,
        model: thread.model,
        reasoningEffort: thread.effort,
        serviceTier: thread.serviceTier,
        approvalPolicy: thread.approvalPolicy,
        sandbox: thread.sandbox,
      },
    });
    return;
  }

  if (method === 'turn/start') {
    const turnMode = process.env.MOCK_CODEX_TURN_MODE ?? '';
    if (turnMode === 'error') {
      replyError(id, -32001, 'turn start rejected by mock');
      return;
    }
    if (turnMode === 'missing_turn_id') {
      reply(id, { turn: {} });
      return;
    }
    const threadId = String(params.threadId ?? '');
    const thread = threads.get(threadId);
    if (!thread) {
      replyError(id, -32004, `thread not found: ${threadId}`);
      return;
    }
    if (thread.current) {
      replyError(id, -32001, 'thread already has a running turn');
      return;
    }
    // 0.175.0 的 turn/start 用 effort + serviceTier；测试要能观察到真实透传
    if (typeof params.model === 'string') thread.model = params.model;
    if (typeof params.effort === 'string') thread.effort = params.effort;
    if (Object.prototype.hasOwnProperty.call(params, 'serviceTier')) {
      thread.serviceTierCleared = params.serviceTier === null;
      thread.serviceTier =
        params.serviceTier === null ? 'standard' : String(params.serviceTier);
    }
    const prompt = extractPrompt(params);
    thread.history.push(prompt);
    thread.turnSeq += 1;
    const turnId = `turn-${thread.id}-${thread.turnSeq}`;
    thread.current = { turnId, interrupted: false };
    saveState();
    reply(id, { turnId, turn: { id: turnId, status: 'inProgress' } });
    setTimeout(() => {
      void runTurn(thread, turnId, prompt);
    }, 0);
    return;
  }

  if (method === 'turn/interrupt') {
    const threadId = String(params.threadId ?? '');
    const thread = threads.get(threadId);
    if (thread?.current) {
      thread.current.interrupted = true;
    }
    reply(id, {});
    return;
  }

  if (method === 'account/read') {
    const email = process.env.MOCK_CODEX_ACCOUNT ?? 'mock@example.com';
    reply(id, {
      account: email ? { type: 'chatgpt', email } : null,
      requiresOpenaiAuth: false,
    });
    return;
  }

  if (method === 'model/list') {
    reply(id, {
      models: [
        {
          id: 'gpt-mock-a',
          displayName: 'GPT Mock A',
          // 0.175.0 真实形状：对象数组 + 默认档 + 服务档位 + 多档上下文
          supportedReasoningEfforts: [
            { reasoningEffort: 'low' },
            { reasoningEffort: 'medium' },
            { reasoningEffort: 'high' },
            { reasoningEffort: 'xhigh' },
            { reasoningEffort: 'max' },
            { reasoningEffort: 'ultra' },
          ],
          defaultReasoningEffort: 'medium',
          serviceTiers: [
            { id: 'fast', name: 'Fast' },
            { id: 'priority', name: 'Priority' },
          ],
          defaultServiceTier: 'fast',
          contextWindow: 272000,
          maxContextWindow: 1000000,
        },
        {
          id: 'gpt-mock-b',
          displayName: 'GPT Mock B',
          // 旧形状保留，验证解析器向前兼容
          reasoningEfforts: ['low', 'medium', 'high'],
        },
      ],
    });
    return;
  }

  if (method === 'config/read') {
    reply(id, {
      config: {
        model: 'gpt-mock-a',
        model_reasoning_effort: 'medium',
        reasoningEfforts: ['low', 'medium', 'high'],
      },
    });
    return;
  }

  replyError(id, -32601, `method not found: ${method}`);
}

function handleResponse(message) {
  if (message.id === undefined || message.id === null) return;
  const resolver = pendingServerRequests.get(Number(message.id));
  if (!resolver) return;
  pendingServerRequests.delete(Number(message.id));
  resolver(message.result ?? {});
}

loadState();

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

  if (typeof message.method === 'string' && message.id !== undefined) {
    try {
      handleRequest(message.id, message.method, message.params ?? {});
    } catch (error) {
      replyError(message.id, -32000, error instanceof Error ? error.message : String(error));
    }
    return;
  }
  if (message.id !== undefined && typeof message.method !== 'string') {
    handleResponse(message);
  }
});

rl.on('close', () => {
  process.exit(0);
});
