/**
 * Codex 官方 app-server 原生运行时（packages/worker）
 * 职责：启动 codex app-server，走 JSONL JSON-RPC；thread/start|resume、turn/start|interrupt、
 * 审批/提问回调、模型能力探测；失败显式报 CODEX_* 错误，绝不静默新建会话。
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  CodeAgentCapabilitiesDto,
  CodeAgentModelDto,
  CodeApprovalDecision,
  CodeModelOptionDescriptorDto,
  CodeModelOptionSelection,
  CodePermissionMode,
} from '@nbot/shared';
import { detectBinary } from '../adapters/acpBase.js';
import { createEventId, normalizeAgentEvent } from './eventNormalizer.js';
import {
  JsonlRpcClient,
  type JsonlServerRequest,
} from './jsonlRpc.js';
import { normalizeCodexNotification } from './codexEventNormalizer.js';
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
  type SessionOptions,
  type TurnInput,
} from './types.js';

const execFileAsync = promisify(execFile);
const PROVIDER_LABEL = 'Codex';
const WORKER_VERSION = '0.1.0';
const DEFAULT_EFFORTS = ['low', 'medium', 'high'];

export interface CodexAppServerRuntimeOptions {
  /** 显式指定 codex 可执行文件；缺省用 detectBinary(['codex']) 解析 */
  command?: string;
  /** 缺省 ['app-server'] */
  args?: string[];
  /** 追加到子进程的环境变量 */
  env?: Record<string, string>;
  /** 测试注入：直接指定可执行文件与参数（不探测本机 codex） */
  spawnForTest?: { command: string; args: string[] };
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((innerResolve) => {
    resolve = innerResolve;
  });
  return { promise, resolve };
}

function neverPromise<T>(): Promise<T> {
  return new Promise<T>(() => {
    // 永不决议：挂起审批/提问不设超时
  });
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null;
}

/** B2-4：从 account/read 结果提取稳定账号标识并哈希；无法确定账号返回 null */
function fingerprintAccountRead(
  result: Record<string, unknown>
): { fingerprint: string } | null {
  const account = asRecord(result.account);
  const identity = [
    asString(account?.email),
    asString(account?.accountId),
    asString(account?.id),
    asString(result.email),
    asString(result.accountId),
    asString(result.account_id),
  ].find((value) => Boolean(value));
  if (!identity) return null;
  return {
    fingerprint: createHash('sha256').update(identity).digest('hex').slice(0, 16),
  };
}

/** provider 的 id/optionId 可能是数字，统一转字符串以保留原始标识 */
function asId(value: unknown): string | null {
  if (typeof value === 'string' && value.trim()) return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

function commandToString(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    const parts = value.map((part) => String(part ?? '')).filter(Boolean);
    return parts.length ? parts.join(' ') : null;
  }
  const record = asRecord(value);
  if (record) {
    if (Array.isArray(record.argv)) return commandToString(record.argv);
    if (typeof record.command === 'string') return record.command;
  }
  return null;
}

/** NBot 权限模式 -> Codex 原生 approvalPolicy / sandbox */
export function mapCodexPermissionMode(
  mode: CodePermissionMode,
  providerMeta?: Record<string, unknown>
): { approvalPolicy: string; sandbox: string } {
  if (mode === 'full') {
    // full 默认限制在工作区 sandbox；仅显式声明 danger-full-access 时放开
    const danger = providerMeta?.dangerFullAccess === true;
    return {
      approvalPolicy: 'never',
      sandbox: danger ? 'danger-full-access' : 'workspace-write',
    };
  }
  if (mode === 'readonly') {
    return { approvalPolicy: 'never', sandbox: 'read-only' };
  }
  return { approvalPolicy: 'on-request', sandbox: 'workspace-write' };
}

function pickThreadId(result: Record<string, unknown>): string | null {
  const thread = asRecord(result.thread);
  return (
    asString(result.threadId) ??
    asString(result.thread_id) ??
    asString(thread?.id) ??
    null
  );
}

function pickTurnId(result: Record<string, unknown>): string | null {
  const turn = asRecord(result.turn);
  return (
    asString(result.turnId) ??
    asString(result.turn_id) ??
    asString(turn?.id) ??
    null
  );
}

function isApprovalMethod(method: string): boolean {
  const lower = method.toLowerCase();
  return (
    lower.includes('requestapproval') ||
    lower.includes('request_approval') ||
    lower.includes('approval/request') ||
    lower.includes('permissions/request')
  );
}

function isQuestionMethod(method: string): boolean {
  const lower = method.toLowerCase();
  return (
    lower.includes('requestuserinput') ||
    lower.includes('request_user_input') ||
    lower.includes('question') ||
    lower.includes('elicitation')
  );
}

function defaultApprovalOptions(): NativeApprovalRequest['options'] {
  return [
    { kind: 'allow_once', label: '允许本次', optionId: 'allow_once' },
    { kind: 'reject_once', label: '拒绝本次', optionId: 'reject_once' },
    { kind: 'cancel', label: '取消', optionId: 'cancel' },
  ];
}

/** 从 provider 审批请求构造统一审批单，保留原生 optionId/kind */
function buildNativeApprovalRequest(
  providerId: string,
  method: string,
  params: Record<string, unknown>,
  permissionMode: CodePermissionMode
): NativeApprovalRequest {
  const item = asRecord(params.item);
  const changes = Array.isArray(params.changes)
    ? params.changes
    : Array.isArray(item?.changes)
      ? item.changes
      : [];
  const firstChange = asRecord(changes[0]);
  const explicitAction = asString(params.actionType ?? params.action_type);
  const lowerMethod = method.toLowerCase();
  const typeHint = `${lowerMethod} ${String(
    params.type ?? params.kind ?? item?.type ?? item?.kind ?? ''
  ).toLowerCase()}`;
  const actionType =
    explicitAction === 'file_write' ||
    explicitAction === 'file_delete' ||
    explicitAction === 'terminal_exec'
      ? explicitAction
      : typeHint.includes('delete')
        ? 'file_delete'
        : lowerMethod.includes('filechange') || lowerMethod.includes('file_change')
          ? 'file_write'
          : lowerMethod.includes('command') || lowerMethod.includes('exec')
            ? 'terminal_exec'
            : commandToString(params.command)
              ? 'terminal_exec'
              : 'file_write';

  const commandText = commandToString(
    params.command ?? params.commandText ?? item?.command
  );
  const targetPath =
    asString(params.path) ??
    asString(params.filePath) ??
    asString(params.file_path) ??
    asString(params.targetPath) ??
    asString(params.target_path) ??
    asString(item?.path) ??
    asString(firstChange?.path) ??
    asString(params.grantRoot) ??
    null;
  const diffText =
    asString(params.diff) ??
    asString(params.diffText) ??
    asString(params.unifiedDiff) ??
    asString(firstChange?.diff) ??
    null;

  const rawOptions = Array.isArray(params.options)
    ? params.options
    : Array.isArray(params.approvalOptions)
      ? params.approvalOptions
      : [];
  const options =
    rawOptions.length > 0
      ? rawOptions.map((raw, index) => {
          const row = asRecord(raw) ?? {};
          const kind = asString(row.kind) ?? asString(row.type) ?? 'other';
          return {
            kind,
            label:
              asString(row.label) ??
              asString(row.name) ??
              asString(row.title) ??
              `选项 ${index + 1}`,
            optionId:
              asId(row.optionId) ??
              asId(row.option_id) ??
              asId(row.id) ??
              kind,
          };
        })
      : defaultApprovalOptions();

  return {
    reqId: providerId,
    workerReqId: `codex-${providerId}`,
    actionType,
    targetPath,
    diffText,
    commandText,
    options,
    scope: params.scope === 'outside' ? 'outside' : 'inside',
    permissionMode,
    matchKey: null,
  };
}

function decisionKind(decision: CodeApprovalDecision): string {
  switch (decision) {
    case 'approve':
    case 'allow_once':
      return 'allow_once';
    case 'always_allow':
      return 'allow_always';
    case 'reject':
    case 'deny':
      return 'reject_once';
    case 'abort':
      return 'cancel';
    default:
      return 'reject_once';
  }
}

/** 选项 kind 与决议方向是否一致，避免误把拒绝选项当作批准 */
function isOptionCompatible(kind: string, decision: CodeApprovalDecision): boolean {
  const lower = kind.toLowerCase();
  if (decision === 'abort') {
    return lower.includes('cancel') || lower.includes('abort');
  }
  if (
    decision === 'approve' ||
    decision === 'allow_once' ||
    decision === 'always_allow'
  ) {
    return lower.includes('allow') || lower.includes('accept') || lower.includes('approve');
  }
  return (
    lower.includes('reject') ||
    lower.includes('deny') ||
    lower.includes('decline') ||
    lower.includes('cancel')
  );
}

function selectApprovalOption(
  options: NativeApprovalRequest['options'],
  decision: ApprovalDecisionInput
): NativeApprovalRequest['options'][number] {
  if (decision.optionId) {
    const exact = options.find((option) => option.optionId === decision.optionId);
    if (exact && isOptionCompatible(exact.kind, decision.decision)) {
      return exact;
    }
  }
  const wanted = decisionKind(decision.decision);
  const matched = options.find((option) => {
    const kind = option.kind.toLowerCase();
    if (wanted === 'cancel') return kind.includes('cancel') || kind.includes('abort');
    return kind === wanted;
  });
  if (matched) return matched;
  if (wanted === 'allow_once') {
    // 批准只给一次性放行，绝不自动升级为 always
    return { kind: 'allow_once', label: '允许本次', optionId: 'allow_once' };
  }
  if (wanted === 'allow_always') {
    const allowOnce = options.find((option) => option.kind.toLowerCase() === 'allow_once');
    if (allowOnce) return allowOnce;
    return { kind: 'allow_once', label: '允许本次', optionId: 'allow_once' };
  }
  if (wanted === 'cancel') {
    return { kind: 'cancel', label: '取消', optionId: 'cancel' };
  }
  return { kind: 'reject_once', label: '拒绝本次', optionId: 'reject_once' };
}

/** 构造 provider 可识别的审批响应（同时携带 optionId 与 decision） */
function buildApprovalReply(
  request: NativeApprovalRequest,
  decision: ApprovalDecisionInput
): Record<string, unknown> {
  const selected = selectApprovalOption(request.options, decision);
  const kind = selected.kind.toLowerCase();
  const providerDecision =
    kind.includes('allow_once') || kind.includes('accept_once')
      ? 'accept'
      : kind.includes('allow_always') || kind.includes('accept_always')
        ? 'acceptForSession'
        : kind.includes('cancel') || kind.includes('abort')
          ? 'cancel'
          : 'decline';
  return {
    optionId: selected.optionId,
    decision: providerDecision,
    approved: providerDecision === 'accept' || providerDecision === 'acceptForSession',
    feedback: decision.feedback ?? undefined,
  };
}

/** 从 provider 提问请求构造结构化问题组，保留原生题目/选项 ID */
function buildNativeQuestionRequest(
  providerId: string,
  params: Record<string, unknown>
): NativeQuestionRequest {
  const rawQuestions = Array.isArray(params.questions)
    ? params.questions
    : Array.isArray(params.fields)
      ? params.fields
      : [];
  const questions: NativeQuestionItem[] = rawQuestions.map((raw, index) => {
    const row = asRecord(raw) ?? {};
    const id = String(row.id ?? row.questionId ?? row.key ?? `q-${index + 1}`);
    const rawOptions = Array.isArray(row.options)
      ? row.options
      : Array.isArray(row.choices)
        ? row.choices
        : [];
    return {
      id,
      title:
        asString(row.title) ??
        asString(row.header) ??
        asString(row.question) ??
        asString(row.label) ??
        `问题 ${index + 1}`,
      message: asString(row.message) ?? asString(row.description) ?? undefined,
      required: row.required !== false,
      multiple: row.multiple === true || row.multiSelect === true,
      allowCustom: row.allowCustom !== false,
      options: rawOptions.map((rawOption, optionIndex) => {
        const option = asRecord(rawOption) ?? {};
        return {
          id: String(option.id ?? option.value ?? option.optionId ?? optionIndex),
          label:
            asString(option.label) ??
            asString(option.name) ??
            asString(option.title) ??
            `选项 ${optionIndex + 1}`,
          description: asString(option.description) ?? undefined,
        };
      }),
    };
  });

  if (questions.length === 0) {
    questions.push({
      id: 'response',
      title:
        asString(params.title) ??
        asString(params.message) ??
        asString(params.prompt) ??
        'Codex 需要补充信息',
      required: true,
      multiple: false,
      allowCustom: true,
      options: [],
    });
  }

  return {
    reqId: providerId,
    title:
      asString(params.title) ??
      asString(params.message) ??
      asString(params.prompt) ??
      'Codex 提问',
    questions,
    responseMode: params.responseMode === 'followup' ? 'followup' : 'blocking',
  };
}

/** 思考强度展示名：xhigh/ultra 与 T3 文案对齐，未知值原样返回 */
function formatEffortLabel(value: string): string {
  const lower = value.toLowerCase();
  if (lower === 'xhigh') return 'Extra High';
  if (lower === 'ultra') return 'Ultra';
  if (lower === 'none') return 'None';
  if (lower === 'minimal') return 'Minimal';
  return lower.charAt(0).toUpperCase() + lower.slice(1);
}

/** 从 provider 返回的数组里提取去重后的字符串标识 */
function uniqueStrings(values: unknown[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    const id = asId(value);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    result.push(id);
  }
  return result;
}

/** 兼容 provider 的 supportedReasoningEfforts / 旧 reasoningEfforts 两种形状 */
function extractReasoningEfforts(row: Record<string, unknown>): string[] {
  const candidates = [
    row.supportedReasoningEfforts,
    row.supported_reasoning_efforts,
    row.reasoningEfforts,
    row.reasoning_efforts,
    row.efforts,
  ];
  const values: unknown[] = [];
  for (const candidate of candidates) {
    if (!Array.isArray(candidate)) continue;
    for (const entry of candidate) {
      const record = asRecord(entry);
      values.push(
        record?.reasoningEffort ??
          record?.effort ??
          record?.id ??
          record?.value ??
          entry
      );
    }
  }
  return uniqueStrings(values);
}

/** provider 的 serviceTiers / additionalSpeedTiers 统一成 {id,name,description} */
function extractServiceTiers(
  row: Record<string, unknown>
): Array<{ id: string; name: string; description?: string }> {
  const raw = Array.isArray(row.serviceTiers)
    ? row.serviceTiers
    : Array.isArray(row.service_tiers)
      ? row.service_tiers
      : Array.isArray(row.additionalSpeedTiers)
        ? row.additionalSpeedTiers
        : Array.isArray(row.additional_speed_tiers)
          ? row.additional_speed_tiers
          : [];
  const seen = new Set<string>();
  const tiers: Array<{ id: string; name: string; description?: string }> = [];
  for (const entry of raw) {
    const record = asRecord(entry);
    const id = asId(record?.id ?? record?.value ?? entry);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    tiers.push({
      id,
      name:
        asString(record?.name) ??
        asString(record?.label) ??
        (id === 'fast' ? '快速' : id === 'priority' ? '优先' : id),
      ...(asString(record?.description)
        ? { description: asString(record?.description) as string }
        : {}),
    });
  }
  return tiers;
}

/** 把 Codex model/list 的一行转成模型级档位描述符；没有声明就不生成 */
function buildCodexModelOptions(
  row: Record<string, unknown>,
  config: Record<string, unknown> | null
): CodeModelOptionDescriptorDto[] {
  const options: CodeModelOptionDescriptorDto[] = [];

  const efforts = extractReasoningEfforts(row);
  if (efforts.length > 0) {
    const defaultEffort =
      asString(row.defaultReasoningEffort) ??
      asString(row.default_reasoning_effort) ??
      asString(config?.model_reasoning_effort) ??
      null;
    const currentValue =
      defaultEffort && efforts.includes(defaultEffort) ? defaultEffort : efforts[0];
    options.push({
      id: 'reasoningEffort',
      label: 'Reasoning',
      kind: 'select',
      role: 'reasoning',
      values: efforts.map((value) => ({
        value,
        label: formatEffortLabel(value),
      })),
      currentValue,
      defaultValue: currentValue,
      source: 'provider',
      note: 'supportedReasoningEfforts',
    });
  }

  const tiers = extractServiceTiers(row);
  if (tiers.length > 0) {
    const values: Array<{ value: string; label: string; description?: string }> = [
      { value: 'standard', label: '标准' },
    ];
    for (const tier of tiers) {
      if (tier.id === 'standard') continue;
      values.push({
        value: tier.id,
        label: tier.name,
        ...(tier.description ? { description: tier.description } : {}),
      });
    }
    const defaultTier =
      asString(row.defaultServiceTier) ??
      asString(row.default_service_tier) ??
      'standard';
    const currentValue = values.some((value) => value.value === defaultTier)
      ? defaultTier
      : 'standard';
    options.push({
      id: 'speed',
      label: 'Fast',
      kind: 'select',
      role: 'speed',
      values,
      currentValue,
      defaultValue: currentValue,
      source: 'provider',
      note: 'serviceTiers',
    });
  }

  return options;
}

function parseModels(
  raw: unknown[],
  config: Record<string, unknown> | null
): CodeAgentModelDto[] {
  const models: CodeAgentModelDto[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (typeof entry === 'string') {
      if (!seen.has(entry)) {
        seen.add(entry);
        models.push({ id: entry, name: entry });
      }
      continue;
    }
    const row = asRecord(entry);
    if (!row) continue;
    const id =
      asString(row.id) ??
      asString(row.model) ??
      asString(row.slug) ??
      asString(row.name);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const options = buildCodexModelOptions(row, config);
    models.push({
      id,
      name:
        asString(row.displayName) ??
        asString(row.display_name) ??
        asString(row.name) ??
        asString(row.title) ??
        id,
      tag: asString(row.tag) ?? asString(row.provider) ?? undefined,
      ...(options.length > 0 ? { options } : {}),
    });
  }
  return models;
}

function parseEfforts(
  rawModels: unknown[],
  config: Record<string, unknown> | null
): string[] {
  const values = new Set<string>();
  const push = (raw: unknown) => {
    if (!Array.isArray(raw)) return;
    for (const value of raw) {
      if (typeof value === 'string' && value.trim()) {
        values.add(value);
        continue;
      }
      const record = asRecord(value);
      const id = asId(
        record?.reasoningEffort ??
          record?.effort ??
          record?.id ??
          record?.value
      );
      if (id) values.add(id);
    }
  };

  if (config) {
    push(config.supportedReasoningEfforts);
    push(config.supported_reasoning_efforts);
    push(config.reasoningEfforts);
    push(config.reasoning_efforts);
    push(config.efforts);
    push(config.reasoningEffortLevels);
  }
  for (const entry of rawModels) {
    const row = asRecord(entry);
    if (!row) continue;
    push(row.supportedReasoningEfforts);
    push(row.supported_reasoning_efforts);
    push(row.reasoningEfforts);
    push(row.reasoning_efforts);
    push(row.efforts);
  }
  return values.size > 0 ? [...values] : [...DEFAULT_EFFORTS];
}

/** Codex app-server 原生运行时实现 */
export class CodexAppServerRuntime implements AgentRuntime {
  public readonly id = 'codex' as const;
  public readonly runtimeKind = 'codex-app-server' as const;
  public readonly implementation = 'codex-app-server';
  private readonly options: CodexAppServerRuntimeOptions;
  /** 模型目录 TTL 缓存：60 秒内复用，refresh=true 强制重探 */
  private capabilityCache: {
    at: number;
    value: CodeAgentCapabilitiesDto;
  } | null = null;

  constructor(options: CodexAppServerRuntimeOptions = {}) {
    this.options = options;
  }

  /** 探测 codex 可执行文件；不可用时返回带 CODEX_APP_SERVER_UNAVAILABLE 的原因 */
  public async detect(): Promise<{ ready: boolean; version?: string; reason?: string }> {
    try {
      const launch = await this.resolveLaunch();
      return { ready: true, version: launch.version ?? 'unknown' };
    } catch (error) {
      return {
        ready: false,
        reason:
          error instanceof RuntimeError
            ? `${error.code}: ${error.message}`
            : `CODEX_APP_SERVER_UNAVAILABLE: ${errorText(error)}`,
      };
    }
  }

  public async openSession(options: SessionOptions): Promise<AgentSession> {
    const launch = await this.resolveLaunch();
    const rpc = this.createRpc(launch, options.cwd);
    const session = new CodexAppServerSession(this, rpc, options, null);

    try {
      await session.initialize();
      await session.startThread();
      if (options.onExternalRef) await options.onExternalRef(session.externalRef);
      return session;
    } catch (error) {
      await rpc.close();
      if (error instanceof RuntimeError) throw error;
      throw new RuntimeError(
        'CODEX_APP_SERVER_START_FAILED',
        `Codex app-server 启动失败：${errorText(error)}`
      );
    }
  }

  public async resumeSession(
    ref: string,
    options: SessionOptions
  ): Promise<AgentSession> {
    if (!ref.trim()) {
      throw new RuntimeError('CODEX_THREAD_NOT_FOUND', '缺少 Codex threadId，无法恢复线程');
    }
    const launch = await this.resolveLaunch();
    const rpc = this.createRpc(launch, options.cwd);
    const session = new CodexAppServerSession(this, rpc, options, ref);

    try {
      await session.initialize();
    } catch (error) {
      await rpc.close();
      throw new RuntimeError(
        'CODEX_APP_SERVER_UNAVAILABLE',
        `Codex app-server 初始化失败，无法恢复线程：${errorText(error)}`
      );
    }

    try {
      await session.resumeThread(ref);
      if (options.onExternalRef) await options.onExternalRef(session.externalRef);
      return session;
    } catch (error) {
      await rpc.close();
      throw new RuntimeError(
        'CODEX_THREAD_NOT_FOUND',
        `无法恢复 Codex 线程 ${ref}：${errorText(error)}`
      );
    }
  }

  /**
   * B2-4：读取 Codex 账号指纹。
   * 只对稳定账号标识做 SHA-256 截断，不保存邮箱/凭据明文；无法确定账号时返回 null。
   */
  public async getAccountFingerprint(): Promise<{
    fingerprint: string;
    label?: string;
  } | null> {
    let rpc: JsonlRpcClient | null = null;
    try {
      const launch = await this.resolveLaunch();
      rpc = this.createRpc(launch, process.cwd());
      await rpc.request(
        'initialize',
        {
          protocolVersion: 1,
          clientInfo: { name: 'nbot-worker', version: WORKER_VERSION },
        },
        5000
      );
      const result = await rpc.request<Record<string, unknown>>(
        'account/read',
        {},
        5000
      );
      return fingerprintAccountRead(result);
    } catch {
      return null;
    } finally {
      await rpc?.close().catch(() => undefined);
    }
  }

  /** 临时启动一个 app-server 查询 model/list + config；失败返回默认能力并附原因 */
  public async listCapabilities(options?: {
    cwd?: string;
    refresh?: boolean;
  }): Promise<CodeAgentCapabilitiesDto> {
    if (
      !options?.refresh &&
      this.capabilityCache &&
      Date.now() - this.capabilityCache.at < 60_000
    ) {
      return this.capabilityCache.value;
    }
    const base = {
      agentId: 'codex' as const,
      runtimeKind: 'codex-app-server' as const,
      implementation: 'codex-app-server',
      providerLabel: PROVIDER_LABEL,
      modes: ['full', 'approval', 'readonly'],
      actions: [
        { id: 'resume', label: '恢复 Codex 线程', kind: 'other' as const, support: 'supported' as const },
        { id: 'model', label: '切换模型与思考强度', kind: 'config' as const, support: 'supported' as const },
        { id: 'question', label: '回答中途提问', kind: 'question' as const, support: 'supported' as const },
      ],
      supportsQuestions: true,
      supportsFork: false,
      supportsResume: true,
    };

    let rpc: JsonlRpcClient | null = null;
    try {
      const launch = await this.resolveLaunch();
      rpc = this.createRpc(launch, options?.cwd ?? process.cwd());
      await rpc.request(
        'initialize',
        {
          protocolVersion: 1,
          clientInfo: { name: 'nbot-worker', version: WORKER_VERSION },
        },
        5000
      );

      const modelResult = await rpc.request<Record<string, unknown>>(
        'model/list',
        {},
        8000
      );
      const rawModels = Array.isArray(modelResult.models)
        ? modelResult.models
        : Array.isArray(modelResult.data)
          ? modelResult.data
          : Array.isArray(modelResult.items)
            ? modelResult.items
            : [];

      let config: Record<string, unknown> | null = null;
      try {
        const configResult = await rpc.request<Record<string, unknown>>(
          'config/read',
          {},
          3000
        );
        config = asRecord(configResult.config) ?? configResult;
      } catch {
        // config 读取失败不影响模型列表
      }

      const models = parseModels(rawModels, config);
      // model/list 不可用时用 config 的当前模型作为单模型目录，避免整页空白
      if (models.length === 0) {
        const currentModel = asString(config?.model);
        if (currentModel) {
          models.push({
            id: currentModel,
            name: currentModel,
            options: buildCodexModelOptions(
              { id: currentModel, ...config },
              config
            ),
          });
        }
      }
      const capabilities = buildDefaultCapabilities({
        ...base,
        models,
        efforts: parseEfforts(rawModels, config),
      });
      capabilities.catalog = {
        source: rawModels.length > 0 ? 'codex-model-list' : 'default',
        fetchedAt: capabilities.fetchedAt,
        stale: false,
        ...(rawModels.length === 0
          ? { note: 'model/list 为空，使用 config/read 的当前模型' }
          : {}),
      };
      this.capabilityCache = { at: Date.now(), value: capabilities };
      return capabilities;
    } catch (error) {
      return buildDefaultCapabilities({
        ...base,
        models: [],
        efforts: [],
        reason:
          error instanceof RuntimeError
            ? `${error.code}: ${error.message}`
            : `CODEX_APP_SERVER_UNAVAILABLE: ${errorText(error)}`,
      });
    } finally {
      await rpc?.close();
    }
  }

  private async resolveLaunch(): Promise<{
    command: string;
    args: string[];
    version?: string;
  }> {
    const injected = this.options.spawnForTest;
    if (injected) {
      return { command: injected.command, args: injected.args, version: 'test' };
    }

    const args = this.options.args ?? ['app-server'];
    const explicit = this.options.command;
    if (explicit) {
      const isPath = path.isAbsolute(explicit) || explicit.includes('\\') || explicit.includes('/');
      if (isPath) {
        if (!existsSync(explicit)) {
          throw new RuntimeError(
            'CODEX_APP_SERVER_UNAVAILABLE',
            `指定的 Codex 可执行文件不存在：${explicit}`
          );
        }
        return {
          command: explicit,
          args,
          version: await this.probeVersion(explicit),
        };
      }
      const hit = await detectBinary([explicit]);
      if (!hit.found || !hit.command) {
        throw new RuntimeError(
          'CODEX_APP_SERVER_UNAVAILABLE',
          hit.reason ?? `本机未检测到 ${explicit}`
        );
      }
      return { command: hit.command, args, version: hit.version };
    }

    const hit = await detectBinary(['codex']);
    if (!hit.found || !hit.command) {
      throw new RuntimeError(
        'CODEX_APP_SERVER_UNAVAILABLE',
        hit.reason ?? '本机未检测到 codex 命令'
      );
    }
    return { command: hit.command, args, version: hit.version };
  }

  /** Windows .cmd/.bat 经 cmd.exe 探测版本，避免 shell:true */
  private async probeVersion(command: string): Promise<string | undefined> {
    try {
      const isWinCmd =
        process.platform === 'win32' && /\.(cmd|bat)$/i.test(command);
      const result = isWinCmd
        ? await execFileAsync(
            'cmd.exe',
            ['/d', '/s', '/c', command, '--version'],
            { timeout: 3000, windowsHide: true }
          )
        : await execFileAsync(command, ['--version'], {
            timeout: 3000,
            windowsHide: true,
          });
      return (
        (result.stdout || result.stderr || '')
          .trim()
          .split(/\r?\n/)[0]
          ?.slice(0, 64) || 'installed'
      );
    } catch {
      return 'installed';
    }
  }

  private createRpc(
    launch: { command: string; args: string[] },
    cwd: string
  ): JsonlRpcClient {
    return new JsonlRpcClient({
      command: launch.command,
      args: launch.args,
      cwd,
      env: this.options.env,
    });
  }
}

interface PendingApproval {
  providerId: string;
  request: NativeApprovalRequest;
  deferred: Deferred<ApprovalDecisionInput>;
}

interface PendingQuestion {
  providerId: string;
  request: NativeQuestionRequest;
  deferred: Deferred<QuestionAnswerInput>;
}

interface ActiveTurnState {
  input: TurnInput;
  queue: AgentEvent[];
  wake: (() => void) | null;
  finished: boolean;
  doneQueued: boolean;
  turnId: string | null;
  cancelRequested: boolean;
  cancelDeferred: Deferred<boolean>;
  textByItem: Map<string, string>;
}

/** 单个 Codex 线程会话：turn 级回调、审批/提问挂起、取消与恢复 */
class CodexAppServerSession implements AgentSession {
  public readonly runtimeKind = 'codex-app-server' as const;
  public readonly implementation = 'codex-app-server';
  private threadId: string | null;
  private closed = false;
  private processExited = false;
  private activeTurn: ActiveTurnState | null = null;
  private readonly pendingApprovals = new Map<string, PendingApproval>();
  private readonly pendingQuestions = new Map<string, PendingQuestion>();
  private readonly closeDeferred = createDeferred<boolean>();
  /** O9：能力探测一轮只做一次；失败保留 reason，不阻塞后续消息 */
  private capabilityProbed = false;

  constructor(
    private readonly runtime: CodexAppServerRuntime,
    private readonly rpc: JsonlRpcClient,
    private options: SessionOptions,
    threadId: string | null
  ) {
    this.threadId = threadId;
    this.rpc.onNotification((notification) => {
      this.handleNotification(notification.method, notification.params);
    });
    this.rpc.onServerRequest((request) => this.handleServerRequest(request));
    this.rpc.onExit((reason) => this.handleExit(reason));
  }

  public get externalRef(): string {
    return this.threadId ?? '';
  }

  /** B2-4：向进程注册表提供真实 app-server 子进程 PID，崩溃后可对账停止 */
  public get processId(): number | null {
    return this.rpc.pid;
  }

  /** B2-4：复用当前 app-server 连接读取账号指纹；失败按 unknown 处理 */
  public async getAccountFingerprint(): Promise<{
    fingerprint: string;
  } | null> {
    try {
      const result = await this.rpc.request<Record<string, unknown>>(
        'account/read',
        {},
        5000
      );
      return fingerprintAccountRead(result);
    } catch {
      return null;
    }
  }

  public async initialize(): Promise<void> {
    await this.rpc.request(
      'initialize',
      {
        protocolVersion: 1,
        clientInfo: { name: 'nbot-worker', version: WORKER_VERSION },
      },
      10_000
    );
  }

  /** O9：探测本次 Codex 会话可用的技能与 MCP 服务；失败只返回 reason */
  private async probeCapabilitySnapshot(): Promise<Record<string, unknown> | null> {
    if (this.capabilityProbed) return null;
    this.capabilityProbed = true;
    const probedAt = new Date().toISOString();
    let reason: string | null = null;
    let skills: Array<{ name: string; source?: string }> = [];
    let mcpServers: Array<{ name: string; toolCount: number; enabled: boolean }> = [];
    try {
      const skillsResult = await this.rpc
        .request<Record<string, unknown>>('skills/list', {}, 5_000)
        .catch((error) => {
          reason = errorText(error);
          return null;
        });
      const rawSkills = Array.isArray(skillsResult?.skills)
        ? skillsResult.skills
        : Array.isArray(skillsResult?.items)
          ? skillsResult.items
          : [];
      skills = rawSkills
        .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
        .map((item) => ({
          name: typeof item.name === 'string' ? item.name.slice(0, 128) : '',
          ...(typeof item.source === 'string' ? { source: item.source.slice(0, 64) } : {}),
        }))
        .filter((item) => item.name);
    } catch (error) {
      reason = errorText(error);
    }
    try {
      const mcpResult = await this.rpc
        .request<Record<string, unknown>>('mcpServerStatus/list', {}, 5_000)
        .catch((error) => {
          reason = errorText(error);
          return null;
        });
      const rawServers = Array.isArray(mcpResult?.servers)
        ? mcpResult.servers
        : Array.isArray(mcpResult?.mcpServers)
          ? mcpResult.mcpServers
          : Array.isArray(mcpResult?.items)
            ? mcpResult.items
            : [];
      mcpServers = rawServers
        .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
        .map((item) => {
          const tools = Array.isArray(item.tools) ? item.tools.length : 0;
          return {
            name:
              typeof item.name === 'string'
                ? item.name.slice(0, 128)
                : typeof item.serverName === 'string'
                  ? item.serverName.slice(0, 128)
                  : '',
            toolCount:
              typeof item.toolCount === 'number' && item.toolCount >= 0
                ? item.toolCount
                : tools,
            enabled: item.enabled !== false,
          };
        })
        .filter((item) => item.name);
    } catch (error) {
      reason = errorText(error);
    }
    return {
      skills,
      mcpServers,
      webSearchSupported: null,
      ...(reason ? { reason: reason.slice(0, 300) } : {}),
      probedAt,
    };
  }

  public async startThread(): Promise<void> {
    const result = await this.rpc.request<Record<string, unknown>>(
      'thread/start',
      this.buildThreadParams(),
      15_000
    );    const threadId = pickThreadId(result);
    if (!threadId) {
      throw new RuntimeError(
        'CODEX_THREAD_START_FAILED',
        'Codex thread/start 未返回 threadId'
      );
    }
    this.threadId = threadId;
  }

  public async resumeThread(ref: string): Promise<void> {
    const result = await this.rpc.request<Record<string, unknown>>(
      'thread/resume',
      { ...this.buildThreadParams(), threadId: ref },
      15_000
    );
    this.threadId = pickThreadId(result) ?? ref;
  }

  /** 会话内改模型/档位：Codex 的 turn/start 支持按轮传参，原地更新即可 */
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

  public async *send(input: TurnInput): AsyncIterable<AgentEvent> {
    this.assertOpen();
    if (this.activeTurn) {
      throw new RuntimeError(
        'CODEX_TURN_IN_PROGRESS',
        '该 Codex 会话已有任务在运行，请先停止或等待完成'
      );
    }

    const state: ActiveTurnState = {
      input,
      queue: [],
      wake: null,
      finished: false,
      doneQueued: false,
      turnId: null,
      cancelRequested: false,
      cancelDeferred: createDeferred<boolean>(),
      textByItem: new Map(),
    };
    this.activeTurn = state;
    const onAbort = () => {
      void this.cancel();
    };
    input.signal?.addEventListener('abort', onAbort, { once: true });

    try {
      if (input.signal?.aborted) {
        yield normalizeAgentEvent(
          { kind: 'done', content: '已取消', payload: { stopReason: 'aborted' } },
          { runId: input.runId }
        );
        return;
      }

      // O9 / S8：每会话探测一次能力快照；失败带 reason，不影响本轮执行。
      const capability = await this.probeCapabilitySnapshot();
      if (capability) {
        yield normalizeAgentEvent(
          { kind: 'capability_update', payload: capability },
          { runId: input.runId }
        );
      }

      let accepted = false;
      try {
        const result = await this.rpc.request<Record<string, unknown>>(
          'turn/start',
          this.buildTurnParams(input),
          60_000
        );
        const turnId = pickTurnId(result);
        if (!turnId) {
          throw new RuntimeError('CODEX_TURN_START_FAILED', 'Codex turn/start 未返回 turnId');
        }
        state.turnId = turnId;
        accepted = true;
      } catch (error) {
        if (this.closed) return;
        yield normalizeAgentEvent(
          {
            kind: 'error',
            content: `Codex turn 启动失败：${errorText(error)}`,
          },
          { runId: input.runId }
        );
        yield normalizeAgentEvent(
          { kind: 'done', payload: { stopReason: 'error' } },
          { runId: input.runId }
        );
        return;
      }

      // 任务已被 Codex 接收；回执持久化或发送失败只保持 unknown，绝不能误判为启动失败并重跑。
      if (accepted) {
        try {
          await input.onAccepted?.();
        } catch {
          // 保持 unknown，按原派发身份对账补证。
        }
      }

      // 取消发生在 turn/start 等待期间时，拿到 turnId 后补发中断
      if (state.cancelRequested && state.turnId) {
        void this.interruptTurn(state.turnId);
      }

      while (true) {
        const next = state.queue.shift();
        if (next) {
          if (next.kind === 'done') {
            if (!next.content) next.content = this.mergedText(state);
            yield next;
            return;
          }
          yield next;
          continue;
        }
        if (state.finished) return;
        await new Promise<void>((resolve) => {
          state.wake = resolve;
        });
        state.wake = null;
      }
    } finally {
      input.signal?.removeEventListener('abort', onAbort);
      if (this.activeTurn === state) this.activeTurn = null;
      state.wake = null;
    }
  }

  public async respondApproval(
    reqId: string,
    decision: ApprovalDecisionInput
  ): Promise<void> {
    const pending =
      this.pendingApprovals.get(reqId) ??
      [...this.pendingApprovals.values()].find(
        (entry) => entry.request.workerReqId === reqId
      );
    if (!pending) {
      throw new RuntimeError(
        'CODEX_APPROVAL_NOT_FOUND',
        `未找到挂起的 Codex 审批请求：${reqId}`
      );
    }
    this.pendingApprovals.delete(pending.providerId);
    pending.deferred.resolve(decision);
  }

  public async respondQuestion(
    reqId: string,
    answer: QuestionAnswerInput
  ): Promise<void> {
    const pending =
      this.pendingQuestions.get(reqId) ??
      [...this.pendingQuestions.values()].find(
        (entry) => entry.request.reqId === reqId
      );
    if (!pending) {
      throw new RuntimeError(
        'CODEX_QUESTION_NOT_FOUND',
        `未找到挂起的 Codex 提问请求：${reqId}`
      );
    }
    this.pendingQuestions.delete(pending.providerId);
    pending.deferred.resolve(answer);
  }

  /** 只中断当前 turn，不杀整个 app-server */
  public async cancel(): Promise<void> {
    const state = this.activeTurn;
    if (!state || state.finished) return;
    state.cancelRequested = true;
    state.cancelDeferred.resolve(true);
    if (state.turnId) {
      await this.interruptTurn(state.turnId);
    }
  }

  public async close(): Promise<void> {
    if (this.closed) {
      await this.rpc.close();
      return;
    }
    this.closed = true;
    this.closeDeferred.resolve(true);
    const state = this.activeTurn;
    if (state) {
      state.cancelDeferred.resolve(true);
      if (!state.doneQueued) {
        state.finished = true;
        this.pushEvent(
          state,
          normalizeAgentEvent(
            { kind: 'done', content: this.mergedText(state), payload: { stopReason: 'closed' } },
            { runId: state.input.runId }
          )
        );
      }
    }

    // 关闭时所有挂起审批/提问 fail-closed，绝不留下可放行的请求
    for (const pending of [...this.pendingApprovals.values()]) {
      pending.deferred.resolve({ decision: 'abort' });
    }
    this.pendingApprovals.clear();
    for (const pending of [...this.pendingQuestions.values()]) {
      pending.deferred.resolve({ answers: [] });
    }
    this.pendingQuestions.clear();

    // externalRef 保留在 this.threadId，供下次 resumeSession 使用
    await this.rpc.close();
  }

  public async listCapabilities(): Promise<CodeAgentCapabilitiesDto> {
    return this.runtime.listCapabilities({ cwd: this.options.cwd });
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new RuntimeError('CODEX_SESSION_CLOSED', 'Codex 会话已关闭，请重新恢复线程');
    }
    if (this.processExited || !this.rpc.isAlive()) {
      throw new RuntimeError(
        'CODEX_SESSION_CLOSED',
        'Codex app-server 进程已退出，请恢复线程后重试'
      );
    }
  }

  /** 从模型级选择中取值；缺省回退到旧的 reasoningEffort 字段 */
  private optionValue(id: string): string | boolean | null {
    const match = (this.options.modelOptions ?? []).find(
      (option) => option.id === id
    );
    return match ? match.value : null;
  }

  /** Codex 的思考强度：模型级选择优先，其次旧字段 */
  private resolveReasoningEffort(): string | null {
    const value = this.optionValue('reasoningEffort');
    if (typeof value === 'string' && value.trim()) return value;
    return this.options.reasoningEffort ?? null;
  }

  /** Codex 服务档位：显式 standard 用 null 清除；未选择时省略表示沿用旧档 */
  private resolveServiceTier(): {
    present: boolean;
    value: string | null;
  } {
    const value = this.optionValue('speed');
    if (value === null || value === undefined) {
      return { present: false, value: null };
    }
    if (value === 'standard' || value === 'default' || value === false) {
      return { present: true, value: null };
    }
    if (value === true) return { present: true, value: 'fast' };
    if (typeof value === 'string' && value.trim()) {
      return { present: true, value };
    }
    return { present: false, value: null };
  }

  private buildThreadParams(): Record<string, unknown> {
    const permission = mapCodexPermissionMode(
      this.options.permissionMode,
      this.options.providerMeta
    );
    // 有排除项时不得把包含全部技能说明的工作流目录挂载给外部助手。
    const contextExcluded = (this.options.contextExclusion?.onceExcludedIds.length ?? 0) +
      (this.options.contextExclusion?.sessionExcludedIds.length ?? 0) > 0;
    const bundleDir = this.options.workflowBundleDir;
    const extraDirectories = [...(this.options.additionalDirectories ?? [])].filter((dir) =>
      !contextExcluded || !bundleDir || path.resolve(dir) !== path.resolve(bundleDir));
    if (bundleDir && !contextExcluded) {
      extraDirectories.push(bundleDir);
    }
    if (this.options.attachmentsDir) {
      extraDirectories.push(this.options.attachmentsDir);
    }
    const effort = this.resolveReasoningEffort();
    const serviceTier = this.resolveServiceTier();
    const config: Record<string, unknown> = {};
    if (effort) config.model_reasoning_effort = effort;
    // O9 / S6：联网三态；inherit 不写，避免覆盖用户本机配置。
    const webSearchMode = this.options.webSearchMode ?? 'inherit';
    if (webSearchMode === 'on' || webSearchMode === 'off') {
      config.tools = { web_search: webSearchMode === 'on' };
    }
    // O9 / S10：白名单外 MCP 服务显式 enabled=false；all 模式原样透传。
    const policy = this.options.mcpPolicy;
    const mcpServers = (this.options.mcpServers ?? []).map((server) => {
      if (
        server &&
        typeof server === 'object' &&
        !Array.isArray(server) &&
        (server as Record<string, unknown>).name === 'nbot-code'
      ) {
        // B2-1：nbot-code 是 NBot 内部工具，不受工作区 MCP 白名单禁用
        return { ...(server as Record<string, unknown>), enabled: true };
      }
      if (
        policy?.mode === 'allowlist' &&
        server &&
        typeof server === 'object' &&
        !Array.isArray(server)
      ) {
        const record = server as Record<string, unknown>;
        const name = typeof record.name === 'string' ? record.name : '';
        return { ...record, enabled: name ? policy.servers.includes(name) : false };
      }
      return server;
    });
    return {
      cwd: this.options.cwd,
      approvalPolicy: permission.approvalPolicy,
      sandbox: permission.sandbox,
      model: this.options.model ?? undefined,
      ...(Object.keys(config).length > 0 ? { config } : {}),
      ...(serviceTier.present ? { serviceTier: serviceTier.value } : {}),
      mcpServers,
      additionalDirectories: extraDirectories.length > 0 ? extraDirectories : undefined,
    };
  }

  private buildTurnParams(input: TurnInput): Record<string, unknown> {
    const promptParts: string[] = [];
    if (input.systemContext?.trim()) {
      promptParts.push(`[系统上下文]\n${input.systemContext.trim()}`);
    }
    promptParts.push(input.text);

    const items: Array<Record<string, unknown>> = [
      { type: 'text', text: promptParts.join('\n\n') },
    ];
    for (const attachment of input.attachments ?? []) {
      if (attachment.localPath) {
        items.push({
          type: 'mention',
          name: attachment.name,
          path: attachment.localPath,
        });
      }
    }

    const effort = this.resolveReasoningEffort();
    const serviceTier = this.resolveServiceTier();
    // O9 / S4：NBot 模式禁用冲突的 superpowers 插件；native/off 不注入也不禁用。
    const workflowMode = this.options.workflowMode ?? 'nbot';
    return {
      threadId: this.threadId,
      input: items,
      cwd: this.options.cwd,
      model: this.options.model ?? undefined,
      ...(effort ? { effort } : {}),
      ...(serviceTier.present ? { serviceTier: serviceTier.value } : {}),
      ...(workflowMode === 'nbot'
        ? { disabledPluginIds: ['superpowers@openai-api-curated'] }
        : { disabledPluginIds: [] }),
    };
  }

  private async interruptTurn(turnId: string): Promise<void> {
    try {
      await this.rpc.request(
        'turn/interrupt',
        { threadId: this.threadId, turnId },
        10_000
      );
    } catch {
      // 进程已退出或 provider 不支持 interrupt 时由退出/关闭路径收尾
    }
  }

  private handleServerRequest(request: JsonlServerRequest): Promise<unknown> | unknown {
    if (isApprovalMethod(request.method)) {
      return this.handleApprovalRequest(request);
    }
    if (isQuestionMethod(request.method)) {
      return this.handleQuestionRequest(request);
    }
    throw new RuntimeError(
      'CODEX_SERVER_REQUEST_UNSUPPORTED',
      `Codex app-server 请求暂不支持：${request.method}`
    );
  }

  private async handleApprovalRequest(
    request: JsonlServerRequest
  ): Promise<Record<string, unknown>> {
    const providerId = String(request.id);
    const approval = buildNativeApprovalRequest(
      providerId,
      request.method,
      request.params,
      this.options.permissionMode
    );
    const deferred = createDeferred<ApprovalDecisionInput>();
    this.pendingApprovals.set(providerId, {
      providerId,
      request: approval,
      deferred,
    });

    const state = this.activeTurn;
    if (state && !state.finished) {
      // 审批请求也进入事件流，供 Hub 落库与 UI 展示；决议仍只走回调/respondApproval
      this.pushEvent(
        state,
        normalizeAgentEvent(
          {
            eventId: createEventId('codex-approval'),
            kind: 'approval_request',
            title: `Codex 审批：${approval.actionType}`,
            targetPath: approval.targetPath ?? undefined,
            diffText: approval.diffText ?? undefined,
            commandText: approval.commandText ?? undefined,
            payload: {
              reqId: approval.reqId,
              workerReqId: approval.workerReqId,
              actionType: approval.actionType,
              options: approval.options,
              scope: approval.scope,
            },
            providerItemId: approval.reqId,
          },
          { runId: state.input.runId }
        )
      );
    }

    const turnInput = this.activeTurn?.input;
    if (turnInput?.requestApproval) {
      // 轮次级回调：审批等待不设超时，取消/关闭时由竞速分支 fail-closed 收尾
      void Promise.resolve()
        .then(() => turnInput.requestApproval!(approval))
        .then((decision) => deferred.resolve(decision))
        .catch(() => deferred.resolve({ decision: 'reject' }));
    } else if (this.options.onApprovalRequest) {
      try {
        this.options.onApprovalRequest(approval);
      } catch {
        // 回调异常不得放行，继续等待 respondApproval 或关闭
      }
    } else {
      // 没有任何审批通道时立即拒绝，仍不自动批准
      deferred.resolve({ decision: 'reject' });
    }

    const cancelPromise = this.activeTurn
      ? this.activeTurn.cancelDeferred.promise.then(() => ({
          decision: 'abort' as const,
        }))
      : neverPromise<ApprovalDecisionInput>();
    const closePromise = this.closeDeferred.promise.then(() => ({
      decision: 'abort' as const,
    }));
    const decision = await Promise.race([
      deferred.promise,
      cancelPromise,
      closePromise,
    ]);
    this.pendingApprovals.delete(providerId);
    return buildApprovalReply(approval, decision);
  }

  private async handleQuestionRequest(
    request: JsonlServerRequest
  ): Promise<Record<string, unknown>> {
    const providerId = String(request.id);
    const question = buildNativeQuestionRequest(providerId, request.params);
    const deferred = createDeferred<QuestionAnswerInput>();
    this.pendingQuestions.set(providerId, {
      providerId,
      request: question,
      deferred,
    });

    const state = this.activeTurn;
    if (state && !state.finished) {
      this.pushEvent(
        state,
        normalizeAgentEvent(
          {
            eventId: createEventId('codex-question'),
            kind: 'question',
            title: question.title,
            payload: {
              reqId: question.reqId,
              responseMode: question.responseMode,
              questions: question.questions,
            },
            providerItemId: question.reqId,
          },
          { runId: state.input.runId }
        )
      );
    }

    const turnInput = this.activeTurn?.input;
    if (turnInput?.requestQuestion) {
      void Promise.resolve()
        .then(() => turnInput.requestQuestion!(question))
        .then((answer) => deferred.resolve(answer))
        .catch(() => deferred.resolve({ answers: [] }));
    } else if (this.options.onQuestionRequest) {
      try {
        this.options.onQuestionRequest(question);
      } catch {
        // 回调异常时继续等待 respondQuestion
      }
    } else {
      deferred.resolve({ answers: [] });
    }

    const cancelPromise = this.activeTurn
      ? this.activeTurn.cancelDeferred.promise.then(() => ({
          answers: [],
        }))
      : neverPromise<QuestionAnswerInput>();
    const closePromise = this.closeDeferred.promise.then(() => ({ answers: [] }));
    const answer = await Promise.race([
      deferred.promise,
      cancelPromise,
      closePromise,
    ]);
    this.pendingQuestions.delete(providerId);
    return { answers: answer.answers };
  }

  private handleNotification(
    method: string,
    params: Record<string, unknown>
  ): void {
    if (this.closed) return;
    if (!this.belongsToSession(params)) return;
    const state = this.activeTurn;
    if (!state || state.finished) return;

    const event = normalizeCodexNotification(method, params, {
      runId: state.input.runId ?? null,
      parentId: this.threadId,
    });
    if (event.kind === 'text' && event.content) {
      this.mergeText(state, event);
    }
    this.pushEvent(state, event);
  }

  /** 主线程事件直接收；子线程事件仅在其 parentThreadId 指向当前线程时收 */
  private belongsToSession(params: Record<string, unknown>): boolean {
    const thread = asRecord(params.thread);
    const turn = asRecord(params.turn);
    const threadId =
      asString(params.threadId) ??
      asString(params.thread_id) ??
      asString(thread?.id) ??
      asString(turn?.threadId) ??
      asString(turn?.thread_id) ??
      null;
    if (!threadId) return true;
    if (threadId === this.threadId) return true;
    const parent =
      asString(params.parentThreadId) ??
      asString(params.parent_thread_id) ??
      asString(params.parentId) ??
      asString(thread?.parentThreadId) ??
      asString(thread?.parent_thread_id) ??
      null;
    return parent !== null && parent === this.threadId;
  }

  private pushEvent(state: ActiveTurnState, event: AgentEvent): void {
    if (event.kind === 'done') {
      state.doneQueued = true;
      if (!event.content) event.content = this.mergedText(state);
    }
    state.queue.push(event);
    const wake = state.wake;
    state.wake = null;
    wake?.();
  }

  private mergeText(state: ActiveTurnState, event: AgentEvent): void {
    const key = event.providerItemId ?? '__default';
    const previous = state.textByItem.get(key) ?? '';
    const next = event.content ?? '';
    let merged: string;
    if (!next) {
      merged = previous;
    } else if (!previous) {
      merged = next;
    } else if (next.startsWith(previous)) {
      // 追加式更新：provider 发送累计文本
      merged = next;
    } else if (previous.endsWith(next)) {
      // 重复帧：保持已有完整文本
      merged = previous;
    } else {
      // 增量片段：顺序拼接
      merged = previous + next;
    }
    state.textByItem.set(key, merged);
  }

  private mergedText(state: ActiveTurnState): string {
    return [...state.textByItem.values()]
      .filter((value) => value.trim().length > 0)
      .join('\n')
      .trim();
  }

  private handleExit(reason: string): void {
    this.processExited = true;
    const state = this.activeTurn;
    if (!state || state.finished) return;
    state.finished = true;
    if (!state.doneQueued) {
      this.pushEvent(
        state,
        normalizeAgentEvent(
          {
            kind: 'error',
            content: `Codex app-server 进程已退出：${reason}`,
          },
          { runId: state.input.runId }
        )
      );
      this.pushEvent(
        state,
        normalizeAgentEvent(
          {
            kind: 'done',
            content: this.mergedText(state),
            payload: { stopReason: 'process_exit' },
          },
          { runId: state.input.runId }
        )
      );
    }
  }
}
