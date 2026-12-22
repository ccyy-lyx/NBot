/**
 * Cursor SDK 独立子进程入口（packages/worker）
 * 职责：在独立 Node ESM 进程中动态加载 `@cursor/sdk`，把本地 Agent 的 open/resume/prompt/cancel/close
 * 与模型列表暴露为 stdio JSONL JSON-RPC 2.0；stdout 只输出协议帧，stderr 只输出限长诊断。
 * 安全：不读取、不转发任何凭据；SDK 未安装时 initialize 明确返回 CURSOR_SDK_UNAVAILABLE，调用方据此 fail-closed。
 * 说明：Cursor SDK 仍处公测，真实接口形状可能变化；本文件对无法确认的导出保持“不可用 + 原因”，绝不假装成功。
 */
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';

type JsonObject = Record<string, unknown>;

/** 本进程收到的任意帧：响应（含 id/result）或客户端主动通知 */
interface RpcIncoming {
  jsonrpc?: string;
  id?: number | string;
  method?: string;
  params?: JsonObject;
  result?: unknown;
  error?: { code?: number; message?: string; data?: JsonObject };
}

/** @cursor/sdk 本地 Agent 的最小结构（形状按公测版本探测，未知字段一律保留） */
interface SdkAgent {
  [key: string]: unknown;
  id?: unknown;
  sessionId?: unknown;
  agentId?: unknown;
  send?: unknown;
  prompt?: unknown;
  cancel?: unknown;
  close?: unknown;
}

interface TurnState {
  id: number;
  cancelled: boolean;
}

interface WorkerSession {
  id: string;
  cwd: string;
  permissionMode: string;
  model: string | null;
  agent: SdkAgent;
  history: string[];
  currentTurn: TurnState | null;
}

type SdkFunction = (...args: unknown[]) => unknown;
type SdkFactory = (options: JsonObject) => Promise<SdkAgent>;
type SdkResume = (ref: string, options: JsonObject) => Promise<SdkAgent>;

interface PendingServerRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

/** 协议级错误：code 走 JSON-RPC，dataCode 供上层映射稳定错误码 */
class RpcFailure extends Error {
  public readonly code: number;
  public readonly dataCode: string;

  constructor(code: number, dataCode: string, message: string) {
    super(message);
    this.name = 'RpcFailure';
    this.code = code;
    this.dataCode = dataCode;
  }
}

const sessions = new Map<string, WorkerSession>();
const pendingServerRequests = new Map<string, PendingServerRequest>();

let sdkFactory: SdkFactory | null = null;
let sdkResume: SdkResume | null = null;
let sdkModels: JsonObject | null = null;
let sdkVersion = 'unknown';
let sdkFailure = 'CURSOR_SDK_UNAVAILABLE';
let sdkProbed = false;
let sdkProbing: Promise<void> | null = null;

let sessionSeq = 0;
let turnSeq = 0;
let approvalSeq = 0;
let serverSeq = 0;

/** stderr 只保留限长诊断；绝不打印请求参数、附件或凭据 */
function diag(message: string): void {
  process.stderr.write(`[cursor-sdk-worker] ${message.slice(0, 2000)}\n`);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** SDK 的 Agent/Cursor 是 class（function），不能按普通 object 判断 */
function asNamespace(value: unknown): JsonObject | null {
  if (typeof value === 'function') return value as unknown as JsonObject;
  return isJsonObject(value) ? value : null;
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function pickFunction(source: JsonObject, names: string[]): SdkFunction | null {
  for (const name of names) {
    const value = source[name];
    if (typeof value === 'function') return value as SdkFunction;
  }
  return null;
}

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator] ===
      'function'
  );
}

/** 正常输出协议帧：stdout 全文件只允许经过此函数 */
function write(message: JsonObject): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

/** 探测 @cursor/sdk：未安装/导出不匹配一律保持 fail-closed */
async function probeSdk(): Promise<void> {
  if (sdkProbed) return;
  if (sdkProbing) return sdkProbing;
  sdkProbing = (async () => {
    try {
      // 动态拼接模块名：未安装时不让类型检查/打包静态解析到不存在的依赖；测试可注入本地替身 SDK。
      const testModule = process.env.NODE_ENV === 'test'
        ? process.env.NBOT_CURSOR_SDK_MODULE?.trim()
        : undefined;
      const moduleName = ['@cursor', 'sdk'].join('/');
      const imported = (testModule
        ? await import(pathToFileURL(testModule).href)
        : await import(moduleName)) as JsonObject;
      const root = isJsonObject(imported.default) ? imported.default : imported;
      const agentClass =
        asNamespace(root.Agent) ?? asNamespace(imported.Agent) ?? null;
      const cursorClass =
        asNamespace(root.Cursor) ?? asNamespace(imported.Cursor) ?? null;
      const rawFactory =
        agentClass && typeof agentClass.create === 'function'
          ? (agentClass.create as SdkFunction)
          : (pickFunction(root, ['createAgent', 'createLocalAgent', 'openAgent']) ??
            pickFunction(imported, ['createAgent', 'createLocalAgent', 'openAgent']));
      sdkVersion =
        readString(root.version) ?? readString(imported.version) ?? 'unknown';
      if (!rawFactory) {
        sdkFailure =
          'CURSOR_SDK_UNAVAILABLE: 当前 @cursor/sdk 未暴露可用的本地 Agent 构造入口';
        diag(sdkFailure);
        return;
      }
      sdkFactory = async (options) => {
        // SDK 1.5.x: Agent.create({ model: { id }, local: { cwd } })
        const model = readString(options.model);
        const cwd = readString(options.cwd);
        const createOptions: JsonObject = {
          ...(model ? { model: { id: model } } : {}),
          ...(cwd ? { local: { cwd } } : {}),
        };
        return (await rawFactory.call(agentClass ?? root, createOptions)) as SdkAgent;
      };
      const rawResume =
        agentClass && typeof agentClass.resume === 'function'
          ? (agentClass.resume as SdkFunction)
          : (pickFunction(root, ['resumeAgent', 'resumeSession', 'resume']) ??
            pickFunction(imported, ['resumeAgent', 'resumeSession', 'resume']));
      if (rawResume) {
        sdkResume = async (ref, options) => {
          const model = readString(options.model);
          const cwd = readString(options.cwd);
          return (await rawResume.call(agentClass ?? root, ref, {
            ...(model ? { model: { id: model } } : {}),
            ...(cwd ? { local: { cwd } } : {}),
          })) as SdkAgent;
        };
      }
      const cursorModels = cursorClass ? cursorClass.models : null;
      sdkModels = isJsonObject(cursorModels)
        ? cursorModels
        : isJsonObject(root.models)
          ? root.models
          : isJsonObject(imported.models)
            ? imported.models
            : null;
      sdkFailure = '';
    } catch (error) {
      // 真实 SDK 未安装是 S6 的预期路径：保持不可用，不伪造 ready
      sdkFailure = `CURSOR_SDK_UNAVAILABLE: ${errorMessage(error)}`;
      diag(sdkFailure);
    } finally {
      sdkProbed = true;
      sdkProbing = null;
    }
  })();
  return sdkProbing;
}

function mapPermissionMode(mode: string): string {
  // NBot 权限 -> Cursor 本地 Agent 权限；真实版本需按 S6 预检结论复核
  if (mode === 'full') return 'workspace-write';
  if (mode === 'readonly') return 'readonly';
  return 'ask';
}

function normalizeActionType(value: unknown): string {
  return value === 'file_delete' || value === 'terminal_exec'
    ? value
    : 'file_write';
}

function normalizeApprovalOptions(
  raw: unknown
): Array<{ kind: string; label: string; optionId: string }> {
  if (Array.isArray(raw)) {
    const mapped = raw.flatMap((option) => {
      if (!isJsonObject(option)) return [];
      const optionId =
        readString(option.optionId) ?? readString(option.id) ?? null;
      if (!optionId) return [];
      return [
        {
          kind: readString(option.kind) ?? 'other',
          label: readString(option.label) ?? optionId,
          optionId,
        },
      ];
    });
    if (mapped.length > 0) return mapped;
  }
  // SDK 未提供原生选项时只给出标准 kind；最终执行仍由 SDK 按 optionId 决定
  return [
    { kind: 'allow_once', label: '允许一次', optionId: 'allow_once' },
    { kind: 'allow_always', label: '总是允许', optionId: 'allow_always' },
    { kind: 'reject_once', label: '拒绝', optionId: 'reject_once' },
  ];
}

function isNotFoundMessage(message: string): boolean {
  return /not\s*found|不存在|找不到|unknown\s*session/i.test(message);
}

/** 向 runtime 发起 server -> client 请求，等待审批/回答；超时按失败关闭，绝不自动批准 */
function sendServerRequest(method: string, params: JsonObject): Promise<unknown> {
  const id = `srv-${++serverSeq}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingServerRequests.delete(id);
      reject(
        new RpcFailure(
          -32000,
          'CURSOR_SERVER_REQUEST_TIMEOUT',
          '等待前端审批/回答超时，按失败关闭处理'
        )
      );
    }, 10 * 60 * 1000);
    timer.unref?.();
    pendingServerRequests.set(id, { resolve, reject, timer });
    write({ jsonrpc: '2.0', id, method, params });
  });
}

function handleClientResponse(message: RpcIncoming): void {
  if (message.id === undefined || message.id === null) return;
  const key = String(message.id);
  const pending = pendingServerRequests.get(key);
  if (!pending) return;
  pendingServerRequests.delete(key);
  clearTimeout(pending.timer);
  if (message.error) {
    pending.reject(
      new RpcFailure(
        message.error.code ?? -32000,
        readString(message.error.data?.code) ?? 'CURSOR_CLIENT_ERROR',
        message.error.message ?? 'Cursor 运行时返回错误'
      )
    );
    return;
  }
  pending.resolve(message.result);
}

function emitEvent(
  session: WorkerSession,
  type: string,
  data: JsonObject = {}
): void {
  write({
    jsonrpc: '2.0',
    method: 'session.event',
    params: {
      sessionId: session.id,
      event: {
        type,
        eventId: `cursor-${session.id}-${turnSeq}-${Date.now()}-${Math.random()
          .toString(16)
          .slice(2)}`,
        ...data,
      },
    },
  });
}

/** 把 SDK 实时流条目翻译成统一通知；SDK 版本变化时在这里补齐映射 */
async function translateSdkItem(
  session: WorkerSession,
  item: unknown
): Promise<void> {
  if (typeof item === 'string') {
    emitEvent(session, 'text', { content: item });
    return;
  }
  if (!isJsonObject(item)) {
    emitEvent(session, 'status', { payload: item ?? null });
    return;
  }
  const type = readString(item.type) ?? readString(item.kind) ?? 'status';
  if (type === 'assistant' && isJsonObject(item.message)) {
    const content = Array.isArray(item.message.content)
      ? item.message.content
      : [];
    for (const block of content) {
      if (!isJsonObject(block)) continue;
      if (block.type === 'text' && readString(block.text)) {
        emitEvent(session, 'text', { content: readString(block.text) });
      } else if (block.type === 'tool_use') {
        emitEvent(session, 'tool_call', {
          title: readString(block.name) ?? '工具调用',
          payload: block,
        });
      }
    }
    return;
  }
  if (type === 'thinking' && readString(item.text)) {
    emitEvent(session, 'thought', { content: readString(item.text) });
    return;
  }
  if (type === 'tool_call') {
    emitEvent(session, 'tool_call', {
      title: readString(item.name) ?? '工具调用',
      payload: item,
    });
    return;
  }
  if (type === 'usage' && isJsonObject(item.usage)) {
    emitEvent(session, 'usage', { payload: item.usage });
    return;
  }
  switch (type) {
    case 'text':
    case 'message':
    case 'assistant':
    case 'assistant_message':
    case 'output_text':
    case 'text_delta':
    case 'content_block_delta': {
      // 兼容 SDK 1.5.x 多种正文形态：content / text / delta.text
      const delta = isJsonObject(item.delta) ? item.delta : null;
      const content =
        readString(item.content) ??
        readString(item.text) ??
        readString(item.delta) ??
        readString(delta?.text) ??
        null;
      if (content) emitEvent(session, 'text', { content });
      return;
    }
    case 'thought':
    case 'reasoning': {
      const content =
        readString(item.content) ?? readString(item.text) ?? readString(item.delta);
      if (content) emitEvent(session, 'thought', { content });
      return;
    }
    case 'tool_call':
    case 'toolCall':
    case 'tool':
      emitEvent(session, 'tool_call', {
        title:
          readString(item.name) ??
          readString(item.tool) ??
          readString(item.title) ??
          '工具调用',
        targetPath: readString(item.targetPath) ?? readString(item.path),
        commandText: readString(item.commandText) ?? readString(item.command),
        payload: item,
      });
      return;
    case 'diff':
    case 'file_change':
      emitEvent(session, 'diff', {
        targetPath: readString(item.targetPath) ?? readString(item.path),
        diffText: readString(item.diffText) ?? readString(item.diff),
        payload: item,
      });
      return;
    case 'usage':
      emitEvent(session, 'usage', { payload: item });
      return;
    case 'approval':
    case 'permission': {
      await askApproval(session, item);
      return;
    }
    case 'question':
    case 'ask':
      // 结构化提问为可选能力；当前只透传展示，真正阻塞式回答待实测后再开放
      emitEvent(session, 'question', {
        title: readString(item.title) ?? 'Cursor 提问',
        payload: item,
      });
      return;
    case 'error':
      emitEvent(session, 'error', {
        content: readString(item.content) ?? readString(item.message) ?? 'SDK 执行失败',
      });
      return;
    case 'done':
    case 'completed':
      // 轮次结束由 session.prompt 统一发送，避免重复 done
      return;
    default:
      emitEvent(session, 'status', { content: type, payload: item });
  }
}

async function askApproval(
  session: WorkerSession,
  item: JsonObject
): Promise<{ optionId: string | null; decision: string }> {
  const params: JsonObject = {
    sessionId: session.id,
    reqId: `cursor-approval-${++approvalSeq}`,
    actionType: normalizeActionType(item.actionType),
    targetPath: readString(item.targetPath) ?? readString(item.path) ?? null,
    diffText: readString(item.diffText) ?? readString(item.diff) ?? null,
    commandText:
      readString(item.commandText) ?? readString(item.command) ?? null,
    options: normalizeApprovalOptions(item.options),
    permissionMode: session.permissionMode,
  };
  emitEvent(session, 'approval', params);
  const response = await sendServerRequest('session.approval', params);
  if (!isJsonObject(response)) return { optionId: null, decision: 'reject' };
  return {
    optionId: readString(response.optionId) ?? null,
    decision: readString(response.decision) ?? 'reject',
  };
}

/** 流内明确错误/失败状态：即使本轮曾出现正文，也不得当作成功完成确认接收。 */
function isCursorErrorItem(item: unknown): boolean {
  if (!isJsonObject(item)) return false;
  const type = readString(item.type) ?? readString(item.kind) ?? '';
  if (type === 'error') return true;
  if (type === 'status') {
    const status = (readString(item.status) ?? '').toUpperCase();
    return status === 'ERROR' || status === 'FAILED' || status === 'CANCELLED' || status === 'CANCELED' || status === 'EXPIRED';
  }
  return false;
}

/** 只有带真实内容且绑定本轮 run_id 的 SDK 消息才算接收证据；状态/能力帧、空项、错误与合成完成都不算。 */
function isCursorAcceptanceItem(item: unknown, runId?: string): boolean {
  if (typeof item === 'string') return item.trim().length > 0;
  if (!isJsonObject(item)) return false;
  if (runId) {
    const boundRunId = readString(item.run_id) ?? readString(item.runId);
    if (boundRunId && boundRunId !== runId) return false;
  }
  const type = readString(item.type) ?? readString(item.kind) ?? '';
  if (!type || ['status', 'system', 'capability', 'capability_update', 'usage', 'summary', 'request', 'task', 'error'].includes(type)) {
    return false;
  }
  if (type === 'assistant' || type === 'assistant_message' || type === 'message') {
    const message = isJsonObject(item.message) ? item.message : item;
    const content = Array.isArray(message.content)
      ? message.content
      : Array.isArray(item.content)
        ? item.content
        : [];
    const hasBlock = content.some((block) => {
      if (typeof block === 'string') return block.trim().length > 0;
      if (!isJsonObject(block)) return false;
      const blockType = readString(block.type) ?? '';
      if (blockType === 'text') return Boolean(readString(block.text)?.trim());
      if (blockType === 'tool_use') return Boolean(readString(block.name) ?? readString(block.id));
      return false;
    });
    if (hasBlock) return true;
    const text = readString(item.text) ?? readString(item.content) ?? readString(message.text);
    return Boolean(text?.trim());
  }
  if (type === 'tool_call' || type === 'toolCall' || type === 'tool' || type === 'tool_use') {
    const status = (readString(item.status) ?? '').toLowerCase();
    if (status === 'error' || status === 'failed') return false;
    return Boolean(readString(item.name) ?? readString(item.title) ?? readString(item.tool) ?? readString(item.call_id) ?? readString(item.id));
  }
  if (type === 'thinking' || type === 'thought' || type === 'reasoning') {
    const text = readString(item.text) ?? readString(item.content) ?? readString(item.reasoning);
    return Boolean(text?.trim());
  }
  if (type === 'text' || type === 'text_delta' || type === 'output_text' || type === 'content_block_delta') {
    const delta = isJsonObject(item.delta) ? item.delta : null;
    const text = readString(item.text) ?? readString(item.content) ?? readString(item.delta) ?? readString(delta?.text);
    return Boolean(text?.trim());
  }
  return false;
}

/** 返回 SDK 是否为本次输入提供了本轮实际处理证据；对象、状态帧、空项或空流单独不算证据。 */
async function runSdkPrompt(
  session: WorkerSession,
  turn: TurnState,
  text: string,
  params: JsonObject
): Promise<boolean> {
  const agent = session.agent;
  const send = agent.send ?? agent.prompt ?? agent.chat;
  if (typeof send !== 'function') {
    throw new RpcFailure(
      -32003,
      'CURSOR_SDK_ERROR',
      '当前 @cursor/sdk 会话不支持发送消息'
    );
  }
  const modelSelection = isJsonObject(params.modelSelection)
    ? params.modelSelection
    : undefined;
  const output = await (send as SdkFunction).call(agent, text, {
    attachments: Array.isArray(params.attachments) ? params.attachments : [],
    workflowSkill: readString(params.workflowSkill) ?? 'auto',
    systemContext: readString(params.systemContext) ?? null,
    model: modelSelection ?? session.model ?? undefined,
  });
  const runId = isJsonObject(output)
    ? readString(output.run_id) ?? readString(output.runId) ?? readString(output.id)
    : undefined;
  let accepted = false;
  let sawItemError = false;
  const inspect = async (item: unknown): Promise<void> => {
    if (isCursorErrorItem(item)) sawItemError = true;
    if (isCursorAcceptanceItem(item, runId)) accepted = true;
    await translateSdkItem(session, item);
  };
  if (isAsyncIterable(output)) {
    for await (const item of output) {
      if (turn.cancelled || !sessions.has(session.id)) break;
      await inspect(item);
    }
    return accepted && !sawItemError && !turn.cancelled;
  }
  if (isJsonObject(output) && typeof output.stream === 'function') {
    // SDK 1.5.x: agent.send() 返回 Run；用 run.stream() 消费实时事件
    const stream = output.stream as SdkFunction;
    for await (const item of stream.call(output) as AsyncIterable<unknown>) {
      if (turn.cancelled || !sessions.has(session.id)) break;
      await inspect(item);
    }
    if (turn.cancelled || !sessions.has(session.id)) return false;
    if (sawItemError) return false;
    if (typeof output.wait === 'function') {
      const wait = output.wait as SdkFunction;
      let waitResult: unknown;
      try {
        waitResult = await Promise.resolve(wait.call(output));
      } catch (error) {
        throw new Error(`Cursor SDK 等待本轮结束失败：${errorMessage(error)}`);
      }
      if (!isJsonObject(waitResult)) {
        throw new Error('Cursor SDK 等待本轮结束时未返回有效结果');
      }
      const waitStatus = readString(waitResult.status);
      if (waitStatus && waitStatus !== 'finished') {
        throw new Error(`Cursor SDK 本轮未成功完成（${waitStatus}）`);
      }
      const resultId = readString(waitResult.id) ?? readString(waitResult.run_id);
      if (resultId && runId && resultId !== runId) {
        throw new Error('Cursor SDK 返回了其他轮次的结果');
      }
    }
    return accepted && !sawItemError && !turn.cancelled;
  }
  // 非流式兼容：非空字符串可作本轮输出证据；结构化单对象可能只是能力/状态帧，不足以确认接收。
  if (typeof output === 'string') {
    if (output.trim()) {
      emitEvent(session, 'text', { content: output });
      return true;
    }
    return false;
  }
  if (isJsonObject(output)) await translateSdkItem(session, output);
  return false;
}

async function handleInitialize(): Promise<JsonObject> {
  await probeSdk();
  if (!sdkFactory) {
    return {
      ready: false,
      version: sdkVersion,
      reason: sdkFailure || 'CURSOR_SDK_UNAVAILABLE',
    };
  }
  return { ready: true, version: sdkVersion };
}

async function handleSessionOpen(params: JsonObject): Promise<JsonObject> {
  const factory = sdkFactory;
  if (!factory) {
    throw new RpcFailure(-32002, 'CURSOR_SDK_UNAVAILABLE', 'Cursor SDK 不可用');
  }
  const cwd = readString(params.cwd) ?? process.cwd();
  const permissionMode = readString(params.permissionMode) ?? 'approval';
  const model = readString(params.model) ?? null;
  try {
    const agent = await factory({
      cwd,
      permissionMode: mapPermissionMode(permissionMode),
      model: model ?? undefined,
      resume: false,
    });
    const id =
      readString(agent.id) ??
      readString(agent.sessionId) ??
      readString(agent.agentId) ??
      `cursor-session-${process.pid}-${++sessionSeq}`;
    sessions.set(id, {
      id,
      cwd,
      permissionMode,
      model,
      agent,
      history: [],
      currentTurn: null,
    });
    return { sessionId: id };
  } catch (error) {
    if (error instanceof RpcFailure) throw error;
    throw new RpcFailure(
      -32001,
      'CURSOR_SDK_ERROR',
      `创建 Cursor 本地 Agent 失败：${errorMessage(error)}`
    );
  }
}

async function handleSessionResume(params: JsonObject): Promise<JsonObject> {
  const factory = sdkFactory;
  if (!factory) {
    throw new RpcFailure(-32002, 'CURSOR_SDK_UNAVAILABLE', 'Cursor SDK 不可用');
  }
  const ref = readString(params.ref);
  if (!ref) {
    throw new RpcFailure(-32602, 'INVALID_PARAMS', 'session.resume 缺少 ref');
  }
  const cwd = readString(params.cwd) ?? process.cwd();
  const permissionMode = readString(params.permissionMode) ?? 'approval';
  const model = readString(params.model) ?? null;
  const existing = sessions.get(ref);
  if (existing) {
    existing.cwd = cwd;
    existing.permissionMode = permissionMode;
    existing.model = model;
    return { sessionId: ref, resumed: true };
  }
  try {
    const agent = sdkResume
      ? await sdkResume(ref, {
          cwd,
          permissionMode: mapPermissionMode(permissionMode),
          model: model ?? undefined,
        })
      : await factory({
          cwd,
          permissionMode: mapPermissionMode(permissionMode),
          model: model ?? undefined,
          resumeSessionId: ref,
          resume: true,
        });
    const id =
      readString(agent.id) ?? readString(agent.sessionId) ?? ref;
    sessions.set(id, {
      id,
      cwd,
      permissionMode,
      model,
      agent,
      history: [],
      currentTurn: null,
    });
    return { sessionId: id, resumed: true };
  } catch (error) {
    if (error instanceof RpcFailure) throw error;
    if (isNotFoundMessage(errorMessage(error))) {
      throw new RpcFailure(
        -32004,
        'CURSOR_SESSION_NOT_FOUND',
        `找不到可续接的 Cursor 会话：${ref}`
      );
    }
    throw new RpcFailure(
      -32001,
      'CURSOR_SDK_ERROR',
      `续接 Cursor 会话失败：${errorMessage(error)}`
    );
  }
}

async function handleSessionPrompt(params: JsonObject): Promise<JsonObject> {
  const sessionId = readString(params.sessionId);
  if (!sessionId) {
    throw new RpcFailure(-32602, 'INVALID_PARAMS', 'session.prompt 缺少 sessionId');
  }
  const session = sessions.get(sessionId);
  if (!session) {
    throw new RpcFailure(
      -32004,
      'CURSOR_SESSION_NOT_FOUND',
      `找不到 Cursor 会话：${sessionId}`
    );
  }
  if (session.currentTurn) {
    throw new RpcFailure(
      -32005,
      'CURSOR_SESSION_BUSY',
      '该 Cursor 会话已有轮次在执行'
    );
  }
  const text = readString(params.text) ?? '';
  const requestId = readString(params.requestId);
  const turn: TurnState = { id: ++turnSeq, cancelled: false };
  session.currentTurn = turn;
  session.history.push(text);
  const binding = {
    sessionId: session.id,
    turnId: turn.id,
    ...(requestId ? { requestId } : {}),
  };
  try {
    const accepted = await runSdkPrompt(session, turn, text, params);
    if (turn.cancelled || session.currentTurn !== turn || sessions.get(sessionId) !== session) {
      if (!turn.cancelled) emitEvent(session, 'error', { content: 'Cursor 会话本轮已失效' });
      else emitEvent(session, 'done', { content: '本轮已取消', cancelled: true });
      return { cancelled: true, ...binding };
    }
    if (!accepted) {
      const message = 'Cursor SDK 未提供本轮接收证据，送达保持未确认';
      emitEvent(session, 'error', { content: message });
      emitEvent(session, 'done', { content: '本轮未确认接收' });
      return { ok: false, error: message, ...binding };
    }
    emitEvent(session, 'done', { content: '本轮完成' });
    return { ok: true, ...binding };
  } catch (error) {
    emitEvent(session, 'error', { content: errorMessage(error) });
    emitEvent(session, 'done', { content: '本轮失败' });
    return { ok: false, error: errorMessage(error), ...binding };
  } finally {
    if (session.currentTurn === turn) session.currentTurn = null;
  }
}

async function handleSessionCancel(params: JsonObject): Promise<JsonObject> {
  const session = sessions.get(readString(params.sessionId) ?? '');
  if (!session) return { cancelled: false };
  const turn = session.currentTurn;
  if (!turn) return { cancelled: false };
  turn.cancelled = true;
  const cancel = session.agent.cancel;
  if (typeof cancel === 'function') {
    try {
      await (cancel as SdkFunction).call(session.agent);
    } catch (error) {
      diag(`调用 SDK cancel 失败：${errorMessage(error)}`);
    }
  }
  return { cancelled: true };
}

async function handleSessionClose(params: JsonObject): Promise<JsonObject> {
  const id = readString(params.sessionId) ?? '';
  const session = sessions.get(id);
  if (!session) return { ok: true };
  if (session.currentTurn) session.currentTurn.cancelled = true;
  const close = session.agent.close;
  if (typeof close === 'function') {
    try {
      await (close as SdkFunction).call(session.agent);
    } catch (error) {
      diag(`调用 SDK close 失败：${errorMessage(error)}`);
    }
  }
  sessions.delete(id);
  return { ok: true };
}

function normalizeModels(raw: unknown): JsonObject[] {
  const list = Array.isArray(raw)
    ? raw
    : isJsonObject(raw) && Array.isArray(raw.models)
      ? raw.models
      : [];
  return list.flatMap((item) => {
    if (typeof item === 'string') return [{ id: item, name: item }];
    if (!isJsonObject(item)) return [];
    const id = readString(item.id) ?? readString(item.modelId);
    if (!id) return [];
    const tag = readString(item.tag);
    return [
      {
        id,
        name: readString(item.name) ?? readString(item.displayName) ?? id,
        ...(tag ? { tag } : {}),
        // 保留 SDK 原始能力声明，运行时按 parameters/variants 生成模型级档位
        ...(Array.isArray(item.parameters)
          ? { parameters: item.parameters }
          : {}),
        ...(Array.isArray(item.variants) ? { variants: item.variants } : {}),
        ...(Array.isArray(item.aliases) ? { aliases: item.aliases } : {}),
      },
    ];
  });
}

async function handleModelsList(): Promise<JsonObject> {
  if (!sdkModels || typeof sdkModels.list !== 'function') {
    return { models: [], reason: 'CURSOR_SDK_MODELS_UNSUPPORTED' };
  }
  try {
    const raw = await (sdkModels.list as SdkFunction).call(sdkModels, {});
    return { models: normalizeModels(raw) };
  } catch (error) {
    throw new RpcFailure(
      -32001,
      'CURSOR_SDK_ERROR',
      `读取 Cursor 模型列表失败：${errorMessage(error)}`
    );
  }
}

const handlers: Record<string, (params: JsonObject) => Promise<JsonObject>> = {
  initialize: handleInitialize,
  'session.open': handleSessionOpen,
  'session.resume': handleSessionResume,
  'session.prompt': handleSessionPrompt,
  'session.cancel': handleSessionCancel,
  'session.close': handleSessionClose,
  'models.list': handleModelsList,
};

async function dispatch(
  id: number | string,
  method: string,
  params: JsonObject
): Promise<void> {
  try {
    const handler = handlers[method];
    if (!handler) {
      throw new RpcFailure(-32601, 'METHOD_NOT_FOUND', `未知方法：${method}`);
    }
    const result = await handler(params);
    write({ jsonrpc: '2.0', id, result });
  } catch (error) {
    const failure =
      error instanceof RpcFailure
        ? error
        : new RpcFailure(-32000, 'CURSOR_WORKER_ERROR', errorMessage(error));
    diag(`${method} 失败：${failure.message}`);
    write({
      jsonrpc: '2.0',
      id,
      error: {
        code: failure.code,
        message: failure.message,
        data: { code: failure.dataCode },
      },
    });
  }
}

function shutdown(): void {
  for (const session of sessions.values()) {
    if (session.currentTurn) session.currentTurn.cancelled = true;
    const close = session.agent.close;
    if (typeof close === 'function') {
      void Promise.resolve((close as SdkFunction).call(session.agent)).catch(
        () => undefined
      );
    }
  }
  sessions.clear();
  for (const pending of pendingServerRequests.values()) {
    clearTimeout(pending.timer);
    pending.reject(
      new RpcFailure(-32000, 'CURSOR_WORKER_EXITED', 'Cursor SDK 子进程已关闭')
    );
  }
  pendingServerRequests.clear();
}

const reader = createInterface({ input: process.stdin, crlfDelay: Infinity });

reader.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let message: RpcIncoming;
  try {
    message = JSON.parse(trimmed) as RpcIncoming;
  } catch {
    diag('忽略非法 JSON 行');
    return;
  }
  if (!isJsonObject(message)) return;
  if (typeof message.method === 'string') {
    if (typeof message.id === 'string' || typeof message.id === 'number') {
      // 不 await：保证 session.cancel 等请求可与正在流式输出的 prompt 并发处理
      void dispatch(
        message.id,
        message.method,
        isJsonObject(message.params) ? message.params : {}
      );
    }
    // 客户端通知暂无处理语义，忽略
    return;
  }
  handleClientResponse(message);
});

reader.on('close', () => {
  shutdown();
});

process.on('SIGTERM', () => {
  shutdown();
  process.exitCode = 0;
});

process.on('SIGINT', () => {
  shutdown();
  process.exitCode = 0;
});
