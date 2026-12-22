/**
 * Cursor SDK 原生运行时（packages/worker）
 * 职责：把 `@cursor/sdk` 隔离在独立 Node 子进程中，通过 stdio JSONL JSON-RPC 2.0 交互；
 * 一个 runtime 复用同一个子进程承载多个会话，进程退出后按 externalRef 显式 resume，绝不静默新建。
 * 安全：stdout 只走协议；stderr 只保留限长诊断；不打印凭据、附件与请求正文。
 */
import {
  execFile,
  spawn,
  type ChildProcessWithoutNullStreams,
} from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { promisify } from 'node:util';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import {
  mapApprovalDecisionToOptionKind,
  type CodeAgentCapabilitiesDto,
  type CodeAgentModelDto,
  type CodeApprovalActionType,
  type CodeModelOptionDescriptorDto,
  type CodeModelOptionSelection,
  type CodeToolMeta,
} from '@nbot/shared';
import { createEventId, normalizeAgentEvent } from './eventNormalizer.js';
import {
  buildDefaultCapabilities,
  RuntimeError,
  type AgentEvent,
  type AgentRuntime,
  type AgentSession,
  type ApprovalDecisionInput,
  type NativeApprovalRequest,
  type NativeQuestionItem,
  type NativeQuestionRequest,
  type QuestionAnswerInput,
  type RuntimeStatus,
  type SessionOptions,
  type TurnInput,
} from './types.js';

/** 默认子进程入口：编译后与 cursorSdkRuntime.js 同目录 */
const DEFAULT_WORKER_SCRIPT = fileURLToPath(
  new URL('./cursorSdkWorker.js', import.meta.url)
);
/**
 * 随包单文件 `worker.mjs` 的固定 Cursor 子进程模式参数：用同一便携 Node 与同一 `worker.mjs`
 * 启动独立 JSON-RPC 子进程（由 `cli.ts` 在读取配对配置前分派），不依赖配对入口或独立 `cursorSdkWorker.js`。
 */
export const CURSOR_SDK_WORKER_SUBMODE = '--nbot-cursor-sdk-worker';

/** 当前模块位于随包单文件 `worker.mjs` 内时返回其绝对路径，否则返回 null（开发/单测态）。 */
function bundledWorkerEntry(): string | null {
  try {
    const selfPath = fileURLToPath(import.meta.url);
    return path.basename(selfPath).toLowerCase() === 'worker.mjs' ? selfPath : null;
  } catch {
    return null;
  }
}
const DEFAULT_RPC_TIMEOUT_MS = 15_000;
const DETECT_TIMEOUT_MS = 15_000;
const CLOSE_TIMEOUT_MS = 5_000;
const CAPABILITY_TTL_MS = 60_000;
const execFileAsync = promisify(execFile);

/** Cursor 参数 id -> 归一化角色；UI 与运行时按 role 识别 */
function cursorParameterRole(id: string): CodeModelOptionDescriptorDto['role'] {
  const lower = id.toLowerCase();
  if (/context|window|token/.test(lower)) return 'context';
  if (/fast|speed|service.?tier/.test(lower)) return 'speed';
  if (/reason|effort|thought/.test(lower)) return 'reasoning';
  return 'other';
}

/** Cursor parameter 的原始 id 保留在选择值里，回传 SDK 时可直接作为 params */
function readCursorParameters(raw: JsonObject): CodeModelOptionDescriptorDto[] {
  const parameters = Array.isArray(raw.parameters) ? raw.parameters : [];
  const variants = Array.isArray(raw.variants) ? raw.variants : [];
  const defaultVariant = variants.find(
    (variant) => isJsonObject(variant) && variant.isDefault === true
  );
  const defaultParams: Record<string, string> = {};
  if (isJsonObject(defaultVariant) && Array.isArray(defaultVariant.params)) {
    for (const param of defaultVariant.params) {
      if (!isJsonObject(param)) continue;
      const id = readString(param.id);
      const value = readString(param.value);
      if (id && value) defaultParams[id] = value;
    }
  }

  const options: CodeModelOptionDescriptorDto[] = [];
  for (const parameter of parameters) {
    if (!isJsonObject(parameter)) continue;
    const id = readString(parameter.id);
    if (!id) continue;
    const rawValues = Array.isArray(parameter.values) ? parameter.values : [];
    const role = cursorParameterRole(id);
    const values = rawValues.flatMap((value) => {
      const valueId = isJsonObject(value)
        ? readString(value.value) ?? readString(value.id)
        : readString(value);
      if (!valueId) return [];
      const rawLabel = isJsonObject(value)
        ? readString(value.displayName) ?? readString(value.label) ?? valueId
        : valueId;
      const label =
        role === 'speed' && /^(false|true)$/i.test(valueId)
          ? valueId.toLowerCase() === 'true'
            ? '快速'
            : '标准'
          : rawLabel;
      return [{ value: valueId, label }];
    });
    if (values.length === 0) continue;
    const defaultValue =
      defaultParams[id] ?? values[0]?.value ?? null;
    options.push({
      id,
      label:
        readString(parameter.displayName) ??
        readString(parameter.name) ??
        id,
      kind: 'select',
      role,
      values,
      currentValue: defaultValue,
      defaultValue,
      source: 'provider',
      note: `cursor parameter: ${id}`,
    });
  }

  // Max Mode 是 SDK 的布尔选择；仅当 variants 明确声明时展示
  const hasMaxMode = variants.some(
    (variant) => isJsonObject(variant) && typeof variant.isMaxMode === 'boolean'
  );
  if (hasMaxMode && !options.some((option) => option.id === 'maxMode')) {
    const defaultMaxMode =
      isJsonObject(defaultVariant) && defaultVariant.isMaxMode === true;
    options.push({
      id: 'maxMode',
      label: 'Max Mode',
      kind: 'boolean',
      role: 'other',
      currentValue: defaultMaxMode,
      defaultValue: defaultMaxMode,
      source: 'provider',
      note: 'cursor variants.isMaxMode',
    });
  }
  return options;
}

/** CLI 回退：解析 `cursor-agent models` 的 id/名称；认证失败显式返回未登录 */
function parseCursorCliModels(stdout: string): CodeAgentModelDto[] {
  const models: CodeAgentModelDto[] = [];
  const seen = new Set<string>();
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/authentication required|not logged in|unauthorized/i.test(trimmed)) {
      continue;
    }
    if (/^(usage|options|available|models|error)\b/i.test(trimmed)) continue;
    const match = trimmed.match(/^([^\s]+)\s+-\s+(.+)$/);
    const parts = trimmed.split(/\t+|\s{2,}/).map((part) => part.trim());
    const id = match?.[1] ?? parts[0];
    if (!id || seen.has(id)) continue;
    seen.add(id);
    models.push({
      id,
      name: (match?.[2] ?? parts.slice(1).join(' ')).trim() || id,
    });
  }
  return models;
}

function isCursorAuthError(error: unknown): boolean {
  const text = errorMessage(error);
  return /authentication required|not logged in|unauthorized|cursor_api_key|auth/i.test(
    text
  );
}

async function runCursorCliModels(
  cwd: string,
  commands: Array<{ command: string; args: string[] }> = [
    { command: 'cursor-agent', args: ['models'] },
    { command: 'agent', args: ['models'] },
  ]
): Promise<{
  models: CodeAgentModelDto[];
  reason?: string;
}> {
  let lastReason = 'Cursor CLI 不可用';
  for (const candidate of commands) {
    try {
      const useShell =
        process.platform === 'win32' &&
        !/\.exe$/i.test(candidate.command) &&
        !/[\\/]/.test(candidate.command);
      const result = await execFileAsync(candidate.command, candidate.args, {
        cwd,
        timeout: 8000,
        windowsHide: true,
        // 仅裸命令（cursor-agent 的 .cmd 垫片）需要 shell；node.exe 测试注入路径不能包 shell
        shell: useShell,
      });
      const models = parseCursorCliModels(
        `${result.stdout ?? ''}\n${result.stderr ?? ''}`
      );
      if (models.length > 0) return { models };
      lastReason = 'Cursor CLI 未返回模型，请确认已登录';
    } catch (error) {
      if (isCursorAuthError(error)) {
        return {
          models: [],
          reason: 'Cursor 未登录，无法获取模型；请先运行 cursor-agent login',
        };
      }
      lastReason = `Cursor CLI 不可用：${errorMessage(error).slice(0, 200)}`;
    }
  }
  return { models: [], reason: lastReason };
}

type JsonObject = Record<string, unknown>;

/** CursorSdkRuntime 构造参数；测试用 workerScript/args 注入 mock 子进程 */
export interface CursorSdkRuntimeOptions {
  /** 子进程入口脚本；默认取 import.meta.url 同目录 cursorSdkWorker.js（随包 worker.mjs 内改走固定子模式） */
  workerScript?: string;
  /** 启动命令；默认 process.execPath（nodePath 为兼容别名） */
  command?: string;
  /** 完整参数列表；缺省为 [workerScript] */
  args?: string[];
  /** 追加给子进程的环境变量（禁止放凭据日志） */
  env?: Record<string, string | undefined>;
  /** node 可执行文件别名 */
  nodePath?: string;
  /** CLI 回退命令（测试可注入；默认 cursor-agent / agent） */
  cliCommands?: Array<{ command: string; args: string[] }>;
}

interface JsonRpcError {
  code?: number;
  message?: string;
  data?: JsonObject;
}

interface JsonRpcIncoming {
  jsonrpc?: string;
  id?: number | string | null;
  method?: string;
  params?: JsonObject;
  result?: unknown;
  error?: JsonRpcError;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

/** 轮次内事件队列：子进程通知与审批回调都汇入同一异步迭代器 */
class EventQueue {
  private readonly items: AgentEvent[] = [];
  private readonly waiters: Array<() => void> = [];
  private finished = false;
  private failure: Error | null = null;

  public push(event: AgentEvent): void {
    if (this.finished) return;
    this.items.push(event);
    this.wake();
  }

  public isFinished(): boolean {
    return this.finished;
  }

  public finish(): void {
    if (this.finished) return;
    this.finished = true;
    this.wake();
  }

  public fail(error: Error): void {
    if (this.finished) return;
    this.failure = error;
    this.finished = true;
    this.wake();
  }

  public async next(): Promise<IteratorResult<AgentEvent>> {
    for (;;) {
      if (this.items.length > 0) {
        return { value: this.items.shift() as AgentEvent, done: false };
      }
      if (this.failure) throw this.failure;
      if (this.finished) return { value: undefined, done: true };
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
  }

  private wake(): void {
    for (const waiter of this.waiters.splice(0)) waiter();
  }
}

interface TurnContext {
  runId?: string;
  requestApproval?: TurnInput['requestApproval'];
  requestQuestion?: TurnInput['requestQuestion'];
  queue: EventQueue;
  /** 已发过 approval 事件的 provider 请求 ID，避免通知与 server request 重复展示 */
  approvalReqIds: Set<string>;
  /** 本轮是否出现过助手正文；只有思考没有正文时由运行时补明确错误 */
  sawText: boolean;
  /** 本轮是否已出现 error 事件，避免重复补错 */
  sawError: boolean;
  /** 本轮是否收到过子进程的实际事件（纯状态/能力帧不算接收证据） */
  sawEvidence: boolean;
  /** 原轮次被取消后即使迟到 ok 结果也不得确认送达 */
  cancelled: boolean;
  /** 固定接收回调仅允许触发一次 */
  acceptedNotified: boolean;
}

/** 把子进程原始通知映射为统一 AgentEvent */
function mapCursorNotification(
  type: string,
  event: JsonObject,
  runId?: string
): AgentEvent {
  const payload: JsonObject = {
    ...event,
    type,
  };
  delete payload.eventId;
  const shared = {
    eventId: readString(event.eventId) ?? createEventId('cursor'),
    title: readString(event.title),
    targetPath: readString(event.targetPath),
    diffText: readString(event.diffText),
    commandText: readString(event.commandText),
    payload,
    runId: runId ?? null,
    providerItemId: readString(event.providerItemId) ?? null,
  };
  switch (type) {
    case 'text':
      return normalizeAgentEvent(
        { ...shared, kind: 'text', content: readString(event.content) ?? '' },
        { runId }
      );
    case 'thought':
      return normalizeAgentEvent(
        { ...shared, kind: 'thought', content: readString(event.content) ?? '' },
        { runId }
      );
    case 'tool_call': {
      const name =
        readString(event.name) ??
        readString(event.title) ??
        readString(event.tool) ??
        '工具调用';
      const lower = name.toLowerCase();
      const kind: CodeToolMeta['kind'] = /command|shell|terminal|exec/.test(lower)
        ? 'command'
        : /mcp/.test(lower)
          ? 'mcp'
          : /search|web/.test(lower)
            ? 'search'
            : 'other';
      const statusRaw = readString(event.status);
      const tool: CodeToolMeta = {
        kind,
        name,
        status:
          statusRaw === 'failed' || statusRaw === 'error'
            ? 'failed'
            : statusRaw === 'running'
              ? 'running'
              : 'completed',
      };
      const duration =
        typeof event.durationMs === 'number' ? event.durationMs : undefined;
      if (duration !== undefined && duration >= 0) tool.durationMs = duration;
      return normalizeAgentEvent(
        {
          ...shared,
          kind: 'tool_call',
          title: shared.title ?? name,
          payload: { ...payload, tool },
        },
        { runId }
      );
    }
    case 'diff':
      return normalizeAgentEvent({ ...shared, kind: 'diff' }, { runId });
    case 'usage':
      return normalizeAgentEvent({ ...shared, kind: 'usage' }, { runId });
    case 'approval':
      return normalizeAgentEvent(
        {
          ...shared,
          kind: 'approval_request',
          title: shared.title ?? 'Cursor 审批请求',
        },
        { runId }
      );
    case 'question':
      return normalizeAgentEvent(
        { ...shared, kind: 'question', title: shared.title ?? 'Cursor 提问' },
        { runId }
      );
    case 'done':
      return normalizeAgentEvent(
        {
          ...shared,
          kind: 'done',
          content: readString(event.content) ?? '本轮完成',
        },
        { runId }
      );
    case 'error':
      return normalizeAgentEvent(
        {
          ...shared,
          kind: 'error',
          content: readString(event.content) ?? 'Cursor SDK 执行失败',
        },
        { runId }
      );
    default:
      return normalizeAgentEvent(
        { ...shared, kind: 'status', content: readString(event.content) ?? type },
        { runId }
      );
  }
}

function buildApprovalEvent(
  request: NativeApprovalRequest,
  runId?: string
): AgentEvent {
  return normalizeAgentEvent(
    {
      kind: 'approval_request',
      title: 'Cursor 审批请求',
      content: `审批请求：${request.actionType}`,
      targetPath: request.targetPath ?? undefined,
      diffText: request.diffText ?? undefined,
      commandText: request.commandText ?? undefined,
      payload: {
        reqId: request.reqId,
        workerReqId: request.workerReqId,
        actionType: request.actionType,
        options: request.options,
        permissionMode: request.permissionMode,
      },
      providerItemId: request.reqId,
    },
    { runId }
  );
}

function toNativeApprovalRequest(
  params: JsonObject,
  options: SessionOptions
): NativeApprovalRequest {
  const reqId = readString(params.reqId) ?? createEventId('cursor-approval');
  return {
    reqId,
    workerReqId: `cursor-${reqId}`,
    actionType: normalizeActionType(params.actionType),
    targetPath: readString(params.targetPath) ?? null,
    diffText: readString(params.diffText) ?? null,
    commandText: readString(params.commandText) ?? null,
    options: readApprovalOptions(params.options),
    permissionMode: options.permissionMode,
  };
}

function toNativeQuestionRequest(
  params: JsonObject
): NativeQuestionRequest {
  const reqId = readString(params.reqId) ?? createEventId('cursor-question');
  const questions: NativeQuestionItem[] = Array.isArray(params.questions)
    ? params.questions.flatMap((raw) => {
        if (!isJsonObject(raw)) return [];
        const id = readString(raw.id);
        const title = readString(raw.title);
        if (!id || !title) return [];
        const optionsList = Array.isArray(raw.options)
          ? raw.options.flatMap((option) => {
              if (!isJsonObject(option)) return [];
              const optionId = readString(option.id);
              if (!optionId) return [];
              return [
                {
                  id: optionId,
                  label: readString(option.label) ?? optionId,
                  description: readString(option.description),
                },
              ];
            })
          : [];
        return [
          {
            id,
            title,
            message: readString(raw.message),
            required: raw.required === true,
            multiple: raw.multiple === true,
            allowCustom: raw.allowCustom === true,
            options: optionsList,
          },
        ];
      })
    : [];
  return {
    reqId,
    title: readString(params.title) ?? 'Cursor 提问',
    questions,
    responseMode: params.responseMode === 'followup' ? 'followup' : 'blocking',
  };
}

/** provider 原生 optionId 选择：优先沿用前端回传的合法 optionId，否则按 kind 精确映射 */
function pickProviderOptionId(
  options: Array<{ kind: string; label: string; optionId: string }>,
  decision: ApprovalDecisionInput
): string | null {
  if (
    decision.optionId &&
    options.some((option) => option.optionId === decision.optionId)
  ) {
    return decision.optionId;
  }
  const kind = mapApprovalDecisionToOptionKind(decision.decision);
  const matched = options.find((option) => option.kind === kind);
  return matched?.optionId ?? null;
}

function normalizeActionType(value: unknown): CodeApprovalActionType {
  return value === 'file_delete' || value === 'terminal_exec'
    ? value
    : 'file_write';
}

function readApprovalOptions(
  value: unknown
): Array<{ kind: string; label: string; optionId: string }> {
  if (!Array.isArray(value)) return [];
  return value.flatMap((raw) => {
    if (!isJsonObject(raw)) return [];
    const optionId = readString(raw.optionId);
    if (!optionId) return [];
    return [
      {
        kind: readString(raw.kind) ?? 'other',
        label: readString(raw.label) ?? optionId,
        optionId,
      },
    ];
  });
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function toRuntimeError(
  error: unknown,
  fallbackCode: string
): RuntimeError {
  if (error instanceof RuntimeError) return error;
  return new RuntimeError(fallbackCode, errorMessage(error));
}

function rpcErrorToRuntime(error: JsonRpcError): RuntimeError {
  const data = isJsonObject(error.data) ? error.data : {};
  return new RuntimeError(
    readString(data.code) ?? 'CURSOR_RPC_ERROR',
    readString(error.message) ?? 'Cursor SDK 子进程调用失败'
  );
}

/** 单个 Cursor SDK 会话；send 单轮内的事件全部走 runtime 的子进程连接 */
class CursorSdkSession implements AgentSession {
  public readonly runtimeKind = 'cursor-sdk' as const;
  public readonly implementation = 'cursor-sdk-worker';

  private closed = false;
  private activeTurn: TurnContext | null = null;
  private readonly pendingApprovals = new Map<
    string,
    (decision: ApprovalDecisionInput) => void
  >();
  private readonly pendingQuestions = new Map<
    string,
    (answer: QuestionAnswerInput) => void
  >();

  constructor(
    private readonly runtime: CursorSdkRuntime,
    public readonly externalRef: string,
    private options: SessionOptions
  ) {}

  /** Cursor SDK 的 send 支持按轮选择 ModelSelection；这里只更新本地选项 */
  public async setOptions(input: {
    model?: string | null;
    reasoningEffort?: string | null;
    modelOptions?: CodeModelOptionSelection[];
  }): Promise<void> {
    this.options = {
      ...this.options,
      ...(input.model !== undefined ? { model: input.model } : {}),
      ...(input.reasoningEffort !== undefined
        ? { reasoningEffort: input.reasoningEffort }
        : {}),
      ...(input.modelOptions !== undefined
        ? { modelOptions: input.modelOptions }
        : {}),
    };
  }

  /** 把 NBot 归一化选择还原成 Cursor SDK 的 ModelSelection */
  private buildModelSelection(): Record<string, unknown> | null {
    const model = this.options.model;
    if (!model) return null;
    const maxMode = (this.options.modelOptions ?? []).find(
      (option) => option.id === 'maxMode'
    )?.value;
    const params = (this.options.modelOptions ?? [])
      .filter(
        (option) =>
          option.id !== 'maxMode' &&
          (typeof option.value === 'string' || typeof option.value === 'boolean')
      )
      .map((option) => ({ id: option.id, value: String(option.value) }));
    return {
      id: model,
      ...(params.length > 0 ? { params } : {}),
      ...(typeof maxMode === 'boolean' ? { maxMode } : {}),
    };
  }

  public async *send(input: TurnInput): AsyncIterable<AgentEvent> {
    if (this.closed) {
      throw new RuntimeError('CURSOR_SESSION_CLOSED', '该 Cursor SDK 会话已关闭');
    }
    if (this.activeTurn) {
      throw new RuntimeError(
        'CURSOR_SESSION_BUSY',
        '该 Cursor SDK 会话已有任务在运行，请先停止或等待完成'
      );
    }
    const queue = new EventQueue();
    const context: TurnContext = {
      runId: input.runId,
      requestApproval: input.requestApproval,
      requestQuestion: input.requestQuestion,
      queue,
      approvalReqIds: new Set<string>(),
      sawText: false,
      sawError: false,
      sawEvidence: false,
      cancelled: false,
      acceptedNotified: false,
    };
    this.activeTurn = context;
    const abortHandler = (): void => {
      void this.cancel();
    };
    input.signal?.addEventListener('abort', abortHandler, { once: true });
    const requestId = randomUUID();
    const notifyAccepted = async (): Promise<void> => {
      // 固定回调只对当前轮次触发一次；失败保持 unknown，由原派发身份补证。
      if (context.acceptedNotified) return;
      context.acceptedNotified = true;
      try {
        await input.onAccepted?.();
      } catch {
        // 保持未确认送达，不影响本轮收尾。
      }
    };

    const promptPromise = this.runtime
      .request(
        'session.prompt',
        {
          sessionId: this.externalRef,
          requestId,
          text: input.text,
          attachments: input.attachments ?? [],
          workflowSkill: input.workflowSkill,
          systemContext: input.systemContext ?? null,
          modelSelection: this.buildModelSelection(),
        },
        undefined
      )
      .then(async (result: unknown): Promise<RuntimeError | null> => {
        // 只有结构化 ok:true、绑定本轮身份且本轮确实收到事件时才确认接收。
        const record = isJsonObject(result) ? result : null;
        const boundToTurn = record !== null &&
          record.ok === true &&
          record.cancelled !== true &&
          record.accepted !== false &&
          record.error === undefined &&
          (record.requestId === undefined || record.requestId === requestId) &&
          (record.sessionId === undefined || record.sessionId === this.externalRef) &&
          !context.cancelled &&
          !input.signal?.aborted &&
          this.activeTurn === context &&
          context.sawEvidence;
        if (boundToTurn) await notifyAccepted();
        // 只有思考没有正文时补一条明确错误，避免把思考当最终答复
        if (!context.sawText && !context.sawError && !queue.isFinished()) {
          queue.push(
            normalizeAgentEvent(
              {
                kind: 'error',
                content:
                  '当前 Cursor 通道未返回助手正文，请重试或切换到 cursor-agent 通道',
                payload: {
                  code: 'CURSOR_NO_ASSISTANT_TEXT',
                  fallbackRuntime: 'acp',
                },
              },
              { runId: context.runId }
            )
          );
        }
        // 子进程若只回响应没发 done，也要保证迭代器正常收尾
        if (!queue.isFinished()) {
          queue.push(
            normalizeAgentEvent(
              { kind: 'done', content: '本轮完成' },
              { runId: context.runId }
            )
          );
          queue.finish();
        }
        return null;
      })
      .catch((error: unknown): RuntimeError => {
        const failure = toRuntimeError(error, 'CURSOR_PROMPT_FAILED');
        queue.push(
          normalizeAgentEvent(
            {
              kind: 'error',
              content: failure.message,
              payload: { code: failure.code },
            },
            { runId: context.runId }
          )
        );
        queue.finish();
        return failure;
      });

    try {
      for (;;) {
        const next = await queue.next();
        if (next.done) break;
        yield next.value;
        if (next.value.kind === 'done') {
          // done 已发出且队列会结束；继续 next 以结束迭代
          continue;
        }
      }
      const promptFailure = await promptPromise;
      if (promptFailure) throw promptFailure;
    } finally {
      input.signal?.removeEventListener('abort', abortHandler);
      this.rejectPendingApprovals('本轮已结束');
      this.rejectPendingQuestions('本轮已结束');
      // 消费方提前 break 时也结束队列，避免后续通知无限堆积
      context.queue.finish();
      if (this.activeTurn === context) this.activeTurn = null;
    }
  }

  public async respondApproval(
    reqId: string,
    decision: ApprovalDecisionInput
  ): Promise<void> {
    const resolver = this.pendingApprovals.get(reqId);
    if (!resolver) {
      throw new RuntimeError(
        'APPROVAL_NOT_FOUND',
        'Cursor 审批请求不存在或已处理'
      );
    }
    this.pendingApprovals.delete(reqId);
    resolver(decision);
  }

  public async respondQuestion(
    reqId: string,
    answer: QuestionAnswerInput
  ): Promise<void> {
    const resolver = this.pendingQuestions.get(reqId);
    if (!resolver) {
      throw new RuntimeError(
        'QUESTION_NOT_FOUND',
        'Cursor 提问不存在或已处理'
      );
    }
    this.pendingQuestions.delete(reqId);
    resolver(answer);
  }

  public async cancel(): Promise<void> {
    if (this.closed) return;
    try {
      await this.runtime.request(
        'session.cancel',
        { sessionId: this.externalRef },
        CLOSE_TIMEOUT_MS
      );
    } catch {
      // 子进程已退出时取消失败可忽略，下面仍会收尾本地流
    }
    const context = this.activeTurn;
    if (context) context.cancelled = true;
    if (context && !context.queue.isFinished()) {
      context.queue.push(
        normalizeAgentEvent(
          { kind: 'done', content: '本轮已取消', payload: { cancelled: true } },
          { runId: context.runId }
        )
      );
      context.queue.finish();
    }
    this.rejectPendingApprovals('本轮已取消');
    this.rejectPendingQuestions('本轮已取消');
  }

  public async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      await this.cancel();
    } catch {
      // 关闭阶段忽略取消失败
    }
    this.rejectPendingApprovals('会话已关闭');
    this.rejectPendingQuestions('会话已关闭');
    try {
      await this.runtime.request(
        'session.close',
        { sessionId: this.externalRef },
        CLOSE_TIMEOUT_MS
      );
    } catch {
      // 子进程已退出时 close 失败可忽略
    }
    await this.runtime.releaseSession(this);
  }

  public async listCapabilities(): Promise<CodeAgentCapabilitiesDto> {
    return this.runtime.listCapabilities({ cwd: this.options.cwd });
  }

  /** 子进程通知入口（由 runtime 按 sessionId 分发） */
  public handleNotification(params: JsonObject): void {
    const context = this.activeTurn;
    if (!context) return;
    const rawEvent = isJsonObject(params.event) ? params.event : {};
    const type = readString(rawEvent.type) ?? 'status';
    const reqId = readString(rawEvent.reqId);
    if (type === 'approval' && reqId) {
      if (context.approvalReqIds.has(reqId)) return;
      context.approvalReqIds.add(reqId);
    }
    // done 之前若只有思考没有正文，先补明确错误，避免把思考当最终答复
    if (type === 'done' && !context.sawText && !context.sawError) {
      context.sawError = true;
      context.queue.push(
        normalizeAgentEvent(
          {
            kind: 'error',
            content:
              '当前 Cursor 通道未返回助手正文，请重试或切换到 cursor-agent 通道',
            payload: {
              code: 'CURSOR_NO_ASSISTANT_TEXT',
              fallbackRuntime: 'acp',
            },
          },
          { runId: context.runId }
        )
      );
    }
    const mapped = mapCursorNotification(type, rawEvent, context.runId);
    if (mapped.kind === 'text' && mapped.content?.trim()) {
      context.sawText = true;
      context.sawEvidence = true;
    } else if (mapped.kind === 'thought' && mapped.content?.trim()) {
      context.sawEvidence = true;
    } else if (
      mapped.kind === 'tool_call' ||
      mapped.kind === 'diff' ||
      mapped.kind === 'approval_request' ||
      mapped.kind === 'question' ||
      mapped.kind === 'plan' ||
      mapped.kind === 'subagent'
    ) {
      context.sawEvidence = true;
    }
    if (mapped.kind === 'error') context.sawError = true;
    context.queue.push(mapped);
    if (type === 'done') context.queue.finish();
  }

  /** 子进程 server -> client 审批请求；必须等待人工决策后回传 provider optionId */
  public async handleServerApproval(
    params: JsonObject
  ): Promise<ApprovalDecisionInput> {
    const context = this.activeTurn;
    if (!context) {
      throw new RuntimeError(
        'CURSOR_APPROVAL_WITHOUT_TURN',
        'Cursor 审批请求到达时没有活动轮次'
      );
    }
    const request = toNativeApprovalRequest(params, this.options);
    if (!context.approvalReqIds.has(request.reqId)) {
      context.approvalReqIds.add(request.reqId);
      context.queue.push(buildApprovalEvent(request, context.runId));
    }
    if (context.requestApproval) {
      try {
        return await context.requestApproval(request);
      } catch (error) {
        return {
          decision: 'reject',
          feedback: `审批回调异常，已按拒绝处理：${errorMessage(error)}`,
        };
      }
    }
    if (this.options.onApprovalRequest) {
      this.options.onApprovalRequest(request);
      return await new Promise<ApprovalDecisionInput>((resolve) => {
        this.pendingApprovals.set(request.reqId, resolve);
      });
    }
    // 无任何人工接管通道时 fail-closed
    return { decision: 'reject', feedback: '没有可用的审批通道，已按拒绝处理' };
  }

  public async handleServerQuestion(
    params: JsonObject
  ): Promise<QuestionAnswerInput> {
    const context = this.activeTurn;
    if (!context) {
      throw new RuntimeError(
        'CURSOR_QUESTION_WITHOUT_TURN',
        'Cursor 提问到达时没有活动轮次'
      );
    }
    const request = toNativeQuestionRequest(params);
    if (context.requestQuestion) {
      try {
        return await context.requestQuestion(request);
      } catch {
        return { answers: [] };
      }
    }
    if (this.options.onQuestionRequest) {
      this.options.onQuestionRequest(request);
      return await new Promise<QuestionAnswerInput>((resolve) => {
        this.pendingQuestions.set(request.reqId, resolve);
      });
    }
    return { answers: [] };
  }

  /** 子进程退出：结束当前轮次，让消费者得到明确错误而不是永久挂起 */
  public handleWorkerExit(error: RuntimeError): void {
    if (this.activeTurn) this.activeTurn.queue.fail(error);
    this.rejectPendingApprovals(error.message);
    this.rejectPendingQuestions(error.message);
  }

  private rejectPendingApprovals(reason: string): void {
    for (const [reqId, resolve] of this.pendingApprovals) {
      resolve({ decision: 'reject', feedback: reason });
      this.pendingApprovals.delete(reqId);
    }
  }

  private rejectPendingQuestions(_reason: string): void {
    for (const [reqId, resolve] of this.pendingQuestions) {
      resolve({ answers: [] });
      this.pendingQuestions.delete(reqId);
    }
  }
}

export class CursorSdkRuntime implements AgentRuntime {
  public readonly id = 'cursor' as const;
  public readonly runtimeKind = 'cursor-sdk' as const;
  public readonly implementation = 'cursor-sdk-worker';

  private readonly options: CursorSdkRuntimeOptions;
  /** 模型目录 TTL 缓存：60 秒内复用，refresh=true 强制重探 */
  private capabilityCache: {
    at: number;
    value: CodeAgentCapabilitiesDto;
  } | null = null;
  private readonly workerScript: string;
  private child: ChildProcessWithoutNullStreams | null = null;
  private lastStatus: RuntimeStatus | null = null;
  private initializing: Promise<RuntimeStatus> | null = null;
  private closed = false;
  private nextRequestId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly sessions = new Map<string, CursorSdkSession>();

  constructor(options: CursorSdkRuntimeOptions = {}) {
    this.options = options;
    this.workerScript = options.workerScript ?? DEFAULT_WORKER_SCRIPT;
  }

  /** 探测 SDK：子进程 initialize 明确返回 ready/reason */
  public async detect(): Promise<RuntimeStatus> {
    if (this.closed) {
      return {
        ready: false,
        reason: 'CURSOR_SDK_UNAVAILABLE: 运行时已关闭',
      };
    }
    const status = await this.initializeChild();
    return { ...status };
  }

  public async openSession(options: SessionOptions): Promise<AgentSession> {
    await this.ensureReady();
    let result: unknown;
    try {
      result = await this.request(
        'session.open',
        {
          cwd: options.cwd,
          permissionMode: options.permissionMode,
          model: options.model ?? null,
          nbotSessionId: options.nbotSessionId,
        },
        DEFAULT_RPC_TIMEOUT_MS
      );
    } catch (error) {
      throw toRuntimeError(error, 'CURSOR_SESSION_OPEN_FAILED');
    }
    const record = isJsonObject(result) ? result : {};
    const ref = readString(record.sessionId);
    if (!ref) {
      throw new RuntimeError(
        'CURSOR_SESSION_OPEN_FAILED',
        'Cursor SDK 未返回可用的会话标识'
      );
    }
    const session = new CursorSdkSession(this, ref, options);
    this.sessions.set(ref, session);
    // 拿到原生 ID 立即回调，供 Hub 尽早持久化
    try {
      await options.onExternalRef?.(ref);
    } catch (error) {
      await this.releaseSession(session);
      throw toRuntimeError(error, 'CURSOR_SESSION_REF_PERSIST_FAILED');
    }
    return session;
  }

  public async resumeSession(
    ref: string,
    options: SessionOptions
  ): Promise<AgentSession> {
    if (!ref.trim()) {
      throw new RuntimeError(
        'SESSION_REF_REQUIRED',
        '缺少原生会话引用，无法续接；请新建会话或确认是否改用摘要交接'
      );
    }
    await this.ensureReady();
    let result: unknown;
    try {
      result = await this.request(
        'session.resume',
        {
          ref,
          cwd: options.cwd,
          permissionMode: options.permissionMode,
          model: options.model ?? null,
        },
        DEFAULT_RPC_TIMEOUT_MS
      );
    } catch (error) {
      if (
        error instanceof RuntimeError &&
        error.code === 'CURSOR_SESSION_NOT_FOUND'
      ) {
        throw new RuntimeError(
          'CURSOR_SESSION_NOT_FOUND',
          `Cursor SDK 找不到会话 ${ref}，请新建会话或改用摘要交接`
        );
      }
      throw toRuntimeError(error, 'CURSOR_SESSION_RESUME_FAILED');
    }
    const record = isJsonObject(result) ? result : {};
    // 明确要求 resumed=true，避免子进程误把 resume 做成静默新建
    if (record.resumed !== true) {
      throw new RuntimeError(
        'CURSOR_SESSION_NOT_FOUND',
        `Cursor SDK 未能续接会话 ${ref}，请新建会话或改用摘要交接`
      );
    }
    const sessionId = readString(record.sessionId) ?? ref;
    if (sessionId !== ref) {
      throw new RuntimeError(
        'CURSOR_SESSION_REF_MISMATCH',
        'Cursor SDK 返回的会话标识与原引用不一致，已拒绝复用'
      );
    }
    const session = new CursorSdkSession(this, ref, options);
    this.sessions.set(ref, session);
    try {
      await options.onExternalRef?.(ref);
    } catch (error) {
      await this.releaseSession(session);
      throw toRuntimeError(error, 'CURSOR_SESSION_REF_PERSIST_FAILED');
    }
    return session;
  }

  public async listCapabilities(options: {
    cwd?: string;
    refresh?: boolean;
  } = {}): Promise<CodeAgentCapabilitiesDto> {
    if (
      !options.refresh &&
      this.capabilityCache &&
      Date.now() - this.capabilityCache.at < CAPABILITY_TTL_MS
    ) {
      return this.capabilityCache.value;
    }
    const cwd = options.cwd ?? process.cwd();
    const base = {
      agentId: 'cursor' as const,
      runtimeKind: 'cursor-sdk' as const,
      implementation: this.implementation,
      providerLabel: 'Cursor',
    };
    try {
      const status = await this.initializeChild();
      if (!status.ready) {
        const cli = await runCursorCliModels(cwd, this.options.cliCommands);
        if (cli.models.length > 0) {
          const capabilities = buildDefaultCapabilities({
            ...base,
            models: cli.models,
            modes: ['full', 'approval', 'readonly'],
            supportsQuestions: true,
            supportsResume: true,
            reason: `Cursor SDK 不可用（${status.reason ?? '未安装/未登录'}）；仅显示 CLI 模型，无法读取 Context / Fast`,
          });
          capabilities.catalog = {
            source: 'cursor-cli',
            fetchedAt: capabilities.fetchedAt,
            stale: false,
            note: 'SDK 未就绪，仅显示 cursor-agent CLI 模型列表',
          };
          this.capabilityCache = { at: Date.now(), value: capabilities };
          return capabilities;
        }
        return buildDefaultCapabilities({
          ...base,
          reason: cli.reason
            ? `CURSOR_SDK_UNAVAILABLE: ${cli.reason}`
            : (status.reason ?? 'CURSOR_SDK_UNAVAILABLE'),
          supportsQuestions: true,
          supportsResume: true,
        });
      }
      const result = await this.request(
        'models.list',
        { cwd },
        // Cursor 首次拉取可能较慢（认证/团队目录），给 30s，避免误回退 CLI
        30_000
      );
      const record = isJsonObject(result) ? result : {};
      const models: CodeAgentModelDto[] = Array.isArray(record.models)
        ? record.models.flatMap((raw) => {
            if (!isJsonObject(raw)) return [];
            const id = readString(raw.id);
            if (!id) return [];
            const tag = readString(raw.tag);
            const options = readCursorParameters(raw);
            return [
              {
                id,
                name: readString(raw.name) ?? id,
                ...(tag ? { tag } : {}),
                ...(options.length > 0 ? { options } : {}),
              },
            ];
          })
        : [];
      if (models.length === 0) {
        const cli = await runCursorCliModels(cwd, this.options.cliCommands);
        if (cli.models.length > 0) {
          const capabilities = buildDefaultCapabilities({
            ...base,
            models: cli.models,
            modes: ['full', 'approval', 'readonly'],
            supportsQuestions: true,
            supportsResume: true,
            reason: `Cursor SDK 未返回模型（${readString(record.reason) ?? '未知原因'}）；仅显示 CLI 模型，无法读取 Context / Fast`,
          });
          capabilities.catalog = {
            source: 'cursor-cli',
            fetchedAt: capabilities.fetchedAt,
            stale: false,
            note: 'SDK 模型列表为空，回退 cursor-agent CLI',
          };
          this.capabilityCache = { at: Date.now(), value: capabilities };
          return capabilities;
        }
        return buildDefaultCapabilities({
          ...base,
          reason: cli.reason
            ? `CURSOR_SDK_UNAVAILABLE: ${cli.reason}`
            : (readString(record.reason) ?? 'Cursor 未返回模型'),
          supportsQuestions: true,
          supportsResume: true,
        });
      }
      const capabilities = buildDefaultCapabilities({
        ...base,
        models,
        // 已实测前先按 NBot 权限模式暴露；provider 实际兑现范围随 S6 真机结论收敛
        modes: ['full', 'approval', 'readonly'],
        supportsQuestions: true,
        supportsResume: true,
      });
      capabilities.catalog = {
        source: 'cursor-sdk',
        fetchedAt: capabilities.fetchedAt,
        stale: false,
      };
      this.capabilityCache = { at: Date.now(), value: capabilities };
      return capabilities;
    } catch (error) {
      const cli = await runCursorCliModels(cwd, this.options.cliCommands).catch(() => ({
        models: [] as CodeAgentModelDto[],
        reason: 'Cursor CLI 探测失败',
      }));
      if (cli.models.length > 0) {
        const capabilities = buildDefaultCapabilities({
          ...base,
          models: cli.models,
          modes: ['full', 'approval', 'readonly'],
          supportsQuestions: true,
          supportsResume: true,
          reason: `Cursor SDK 不可用（${errorMessage(error).slice(0, 200)}）；仅显示 CLI 模型，无法读取 Context / Fast`,
        });
        capabilities.catalog = {
          source: 'cursor-cli',
          fetchedAt: capabilities.fetchedAt,
          stale: false,
          note: 'SDK 不可用，回退 cursor-agent CLI',
        };
        this.capabilityCache = { at: Date.now(), value: capabilities };
        return capabilities;
      }
      return buildDefaultCapabilities({
        ...base,
        reason: cli.reason
          ? `CURSOR_SDK_UNAVAILABLE: ${cli.reason}`
          : `CURSOR_SDK_UNAVAILABLE: ${errorMessage(error).slice(0, 300)}`,
        supportsQuestions: true,
        supportsResume: true,
      });
    }
  }

  /** 供测试/生命周期管理：子进程是否存活 */
  public isRunning(): boolean {
    return (
      this.child !== null &&
      this.child.exitCode === null &&
      !this.child.killed
    );
  }

  /** 供测试/诊断：当前子进程 PID（不含任何凭据） */
  public get childPid(): number | null {
    return this.child?.pid ?? null;
  }

  /** 关闭子进程但保留 runtime 可用（下次 open/resume 重新拉起）；用于空闲回收/重启模拟 */
  public async shutdown(): Promise<void> {
    await this.terminateChild();
    this.sessions.clear();
  }

  /** 终止 runtime：之后再调用 open/resume 明确失败 */
  public async close(): Promise<void> {
    this.closed = true;
    this.sessions.clear();
    await this.terminateChild();
  }

  /** 会话关闭后从 runtime 注销；最后一个会话关闭时回收子进程 */
  public async releaseSession(session: CursorSdkSession): Promise<void> {
    if (this.sessions.get(session.externalRef) === session) {
      this.sessions.delete(session.externalRef);
    }
    if (this.sessions.size === 0) await this.terminateChild();
  }

  /** 子进程 JSON-RPC 请求（runtime -> worker） */
  public request(
    method: string,
    params: JsonObject,
    timeoutMs?: number
  ): Promise<unknown> {
    const child = this.child;
    if (!child || child.exitCode !== null || !child.stdin.writable) {
      return Promise.reject(
        new RuntimeError(
          'CURSOR_WORKER_EXITED',
          'Cursor SDK 子进程未启动或已退出'
        )
      );
    }
    const id = this.nextRequestId++;
    return new Promise<unknown>((resolve, reject) => {
      let timer: NodeJS.Timeout | null = null;
      if (timeoutMs && timeoutMs > 0) {
        timer = setTimeout(() => {
          this.pending.delete(id);
          reject(
            new RuntimeError(
              'CURSOR_RPC_TIMEOUT',
              `Cursor SDK 子进程响应超时：${method}`
            )
          );
        }, timeoutMs);
        timer.unref?.();
      }
      const settle = {
        resolve: (value: unknown): void => {
          if (timer) clearTimeout(timer);
          resolve(value);
        },
        reject: (error: Error): void => {
          if (timer) clearTimeout(timer);
          reject(error);
        },
      };
      this.pending.set(id, settle);
      try {
        this.writeMessage({ jsonrpc: '2.0', id, method, params });
      } catch (error) {
        this.pending.delete(id);
        settle.reject(
          new RuntimeError(
            'CURSOR_WORKER_EXITED',
            `写入 Cursor SDK 子进程失败：${errorMessage(error)}`
          )
        );
      }
    });
  }

  private async ensureReady(): Promise<RuntimeStatus> {
    const status = await this.initializeChild();
    if (!status.ready) {
      throw new RuntimeError(
        'CURSOR_SDK_UNAVAILABLE',
        status.reason ?? 'Cursor SDK 不可用'
      );
    }
    return status;
  }

  private async initializeChild(): Promise<RuntimeStatus> {
    if (this.closed) {
      return {
        ready: false,
        reason: 'CURSOR_SDK_UNAVAILABLE: 运行时已关闭',
      };
    }
    if (this.lastStatus?.ready && this.isRunning()) {
      return { ...this.lastStatus };
    }
    if (this.initializing) return this.initializing;
    const task = (async (): Promise<RuntimeStatus> => {
      try {
        if (!this.child) this.spawnChild();
      } catch (error) {
        const status: RuntimeStatus = {
          ready: false,
          reason: `CURSOR_SDK_UNAVAILABLE: 无法启动 Cursor SDK 子进程：${errorMessage(error)}`,
        };
        this.lastStatus = status;
        return status;
      }
      try {
        const result = await this.request(
          'initialize',
          { client: 'nbot-worker', protocolVersion: 1 },
          DETECT_TIMEOUT_MS
        );
        const record = isJsonObject(result) ? result : {};
        const ready = record.ready === true;
        const version = readString(record.version);
        const rawReason = readString(record.reason);
        const reason = ready
          ? undefined
          : rawReason?.includes('CURSOR_SDK_UNAVAILABLE')
            ? rawReason
            : `CURSOR_SDK_UNAVAILABLE: ${rawReason ?? 'Cursor SDK 未就绪'}`;
        const status: RuntimeStatus = {
          ready,
          ...(version ? { version } : {}),
          ...(reason ? { reason } : {}),
        };
        this.lastStatus = status;
        if (!ready) await this.terminateChild();
        return status;
      } catch (error) {
        const status: RuntimeStatus = {
          ready: false,
          reason: `CURSOR_SDK_UNAVAILABLE: ${errorMessage(error)}`,
        };
        this.lastStatus = status;
        await this.terminateChild();
        return status;
      }
    })();
    this.initializing = task;
    try {
      return await task;
    } finally {
      // 只清理自己持有的初始化 Promise，避免覆盖后续新一轮初始化
      if (this.initializing === task) this.initializing = null;
    }
  }

  private spawnChild(): void {
    const command =
      this.options.command ?? this.options.nodePath ?? process.execPath;
    // 测试或调用方显式指定 workerScript/args 时保持原语义；随包 worker.mjs 默认以固定子模式拉起自身。
    const explicitWorkerScript =
      typeof this.options.workerScript === 'string' && this.options.workerScript.length > 0;
    const bundleEntry = explicitWorkerScript ? null : bundledWorkerEntry();
    const args =
      this.options.args && this.options.args.length > 0
        ? this.options.args
        : bundleEntry
          ? [bundleEntry, CURSOR_SDK_WORKER_SUBMODE]
          : [this.workerScript];
    const child = spawn(command, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env, ...(this.options.env ?? {}) },
    });
    this.child = child;
    this.lastStatus = null;

    const reader = createInterface({ input: child.stdout, crlfDelay: Infinity });
    reader.on('line', (line) => {
      this.handleLine(line);
    });

    // stderr 只保留诊断，不把业务数据写入日志；默认静默，需要排障时显式开启
    let stderrBytes = 0;
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderrBytes > 8192) return;
      stderrBytes += chunk.length;
      if (process.env.NBOT_CURSOR_SDK_DEBUG === '1') {
        process.stderr.write(chunk);
      }
    });

    let gone = false;
    const onGone = (error: RuntimeError): void => {
      if (gone) return;
      gone = true;
      // 主动回收时 this.child 已置空，迟到的 exit 事件不得影响新子进程
      if (this.child !== child) return;
      this.child = null;
      this.lastStatus = null;
      this.rejectAllPending(error);
      for (const session of this.sessions.values()) {
        session.handleWorkerExit(error);
      }
    };
    child.on('error', (error) => {
      onGone(
        new RuntimeError(
          'CURSOR_WORKER_EXITED',
          `Cursor SDK 子进程错误：${errorMessage(error)}`
        )
      );
    });
    child.on('exit', (code, signal) => {
      onGone(
        new RuntimeError(
          'CURSOR_WORKER_EXITED',
          `Cursor SDK 子进程退出（code=${code ?? 'null'}, signal=${signal ?? 'null'}）`
        )
      );
    });
  }

  private handleLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      // stdout 只应是协议帧；非法行忽略，避免把脏数据当事件
      return;
    }
    if (!isJsonObject(parsed)) return;
    const message = parsed as JsonRpcIncoming;
    if (typeof message.method === 'string') {
      if (message.id !== undefined && message.id !== null) {
        void this.handleServerRequest(
          message.id,
          message.method,
          message.params ?? {}
        );
      } else {
        this.handleNotification(message.method, message.params ?? {});
      }
      return;
    }
    if (message.id !== undefined && message.id !== null) {
      this.handleResponse(message);
    }
  }

  private handleResponse(message: JsonRpcIncoming): void {
    const id = Number(message.id);
    if (!Number.isFinite(id)) return;
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    if (message.error) pending.reject(rpcErrorToRuntime(message.error));
    else pending.resolve(message.result);
  }

  private handleNotification(method: string, params: JsonObject): void {
    if (method === 'session.event') {
      const sessionId = readString(params.sessionId);
      if (!sessionId) return;
      this.sessions.get(sessionId)?.handleNotification(params);
      return;
    }
    if (method === 'session.closed') {
      const sessionId = readString(params.sessionId);
      if (sessionId) this.sessions.delete(sessionId);
    }
  }

  private async handleServerRequest(
    id: number | string,
    method: string,
    params: JsonObject
  ): Promise<void> {
    try {
      let result: unknown;
      if (method === 'session.approval') {
        const session = this.findSession(params);
        if (!session) {
          throw new RuntimeError(
            'CURSOR_SESSION_NOT_FOUND',
            '审批对应的 Cursor 会话不存在'
          );
        }
        const decision = await session.handleServerApproval(params);
        const options = readApprovalOptions(params.options);
        result = {
          optionId: pickProviderOptionId(options, decision),
          decision: decision.decision,
          feedback: decision.feedback ?? null,
        };
      } else if (method === 'session.question') {
        const session = this.findSession(params);
        if (!session) {
          throw new RuntimeError(
            'CURSOR_SESSION_NOT_FOUND',
            '提问对应的 Cursor 会话不存在'
          );
        }
        const answer = await session.handleServerQuestion(params);
        result = { answers: answer.answers };
      } else {
        throw new RuntimeError(
          'CURSOR_RPC_METHOD_NOT_FOUND',
          `未知的 Cursor SDK 子进程请求：${method}`
        );
      }
      this.writeMessage({ jsonrpc: '2.0', id, result });
    } catch (error) {
      const failure = toRuntimeError(
        error,
        'CURSOR_SERVER_REQUEST_FAILED'
      );
      try {
        this.writeMessage({
          jsonrpc: '2.0',
          id,
          error: {
            code: -32000,
            message: failure.message,
            data: { code: failure.code },
          },
        });
      } catch {
        // 子进程已退出：请求方会走 exit/timeout 路径，不在这里抛未处理异常
      }
    }
  }

  private findSession(params: JsonObject): CursorSdkSession | undefined {
    const sessionId = readString(params.sessionId);
    return sessionId ? this.sessions.get(sessionId) : undefined;
  }

  private writeMessage(message: JsonObject): void {
    const child = this.child;
    if (!child || !child.stdin.writable) {
      throw new RuntimeError(
        'CURSOR_WORKER_EXITED',
        'Cursor SDK 子进程未启动或已退出'
      );
    }
    child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private rejectAllPending(error: RuntimeError): void {
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
  }

  /** 回收子进程树：Windows 用 taskkill /T，其他平台先 SIGTERM 再 SIGKILL */
  private async terminateChild(): Promise<void> {
    const child = this.child;
    if (!child) return;
    this.child = null;
    const error = new RuntimeError(
      'CURSOR_WORKER_EXITED',
      'Cursor SDK 子进程已关闭'
    );
    this.rejectAllPending(error);
    for (const session of this.sessions.values()) {
      session.handleWorkerExit(error);
    }
    const exited = new Promise<void>((resolve) => {
      if (child.exitCode !== null) {
        resolve();
        return;
      }
      child.once('exit', () => resolve());
    });
    try {
      child.stdin.end();
    } catch {
      // 子进程可能已退出
    }
    if (process.platform === 'win32' && child.pid) {
      try {
        const killer = spawn(
          'taskkill',
          ['/pid', String(child.pid), '/T', '/F'],
          { stdio: 'ignore', windowsHide: true }
        );
        killer.unref();
      } catch {
        // 进程可能已退出
      }
    } else {
      try {
        child.kill('SIGTERM');
      } catch {
        // 进程可能已退出
      }
    }
    await Promise.race([
      exited,
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 3000);
        timer.unref?.();
      }),
    ]);
    if (child.exitCode === null) {
      try {
        child.kill('SIGKILL');
      } catch {
        // 尽力回收
      }
    }
  }
}
