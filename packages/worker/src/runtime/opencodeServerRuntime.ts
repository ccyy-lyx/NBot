/**
 * OpenCode server 原生运行时（packages/worker）
 * 职责：管理本机 `opencode serve` 生命周期或注入测试 baseUrl，基于 HTTP + SSE
 * 实现会话新建/恢复/分叉、prompt 事件流、权限审批、取消与能力发现。
 * 约束：server 密码只保存在内存，不写日志、不上传 Hub；拒绝一律 fail-closed。
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  CodeAgentActionDto,
  CodeAgentCapabilitiesDto,
  CodeAgentId,
  CodeAgentModelDto,
  CodeApprovalActionType,
  CodeModelOptionDescriptorDto,
  CodeModelOptionSelection,
} from '@nbot/shared';
import { mapApprovalDecisionToOptionKind } from '@nbot/shared';
import type {
  AgentEvent,
  AgentRuntime,
  AgentSession,
  ApprovalDecisionInput,
  NativeApprovalRequest,
  RuntimeStatus,
  SessionOptions,
  TurnInput,
} from './types.js';
import { RuntimeError, buildDefaultCapabilities } from './types.js';
import { createEventId } from './eventNormalizer.js';
import {
  parseOpenCodeSse,
  type OpenCodeSseMessage,
  type OpenCodeSseSource,
} from './opencodeSse.js';

const IMPLEMENTATION = 'opencode-server';
const PROVIDER_LABEL = 'OpenCode';
const MIN_MAJOR_VERSION = 2;
const execFileAsync = promisify(execFile);

/** 默认原生权限选项；真实事件带 options 时永远优先使用原生选项 */
const DEFAULT_PERMISSION_OPTIONS: NativeApprovalRequest['options'] = [
  { kind: 'allow_once', label: '允许本次', optionId: 'allow_once' },
  { kind: 'reject_once', label: '拒绝', optionId: 'reject' },
];

/** 运行时构造参数；测试通过 baseUrl 指向本机 mock server */
export interface OpenCodeServerRuntimeOptions {
  /** 已运行 server 的地址；提供时不 spawn，也不访问外网 */
  baseUrl?: string;
  /** opencode 可执行文件，默认 `opencode` */
  command?: string;
  /** server 密码；只保存在内存，绝不写日志 */
  password?: string;
  /** 测试注入 fetch；生产使用全局 fetch */
  fetchImpl?: typeof fetch;
  /** 仅测试：跳过二进制版本门禁，允许通过 command 注入启动脚本 */
  spawnServerForTest?: boolean;
  /** 仅测试/诊断：注入 `opencode models` 的输出获取器 */
  listModelsCli?: () => Promise<string>;
}

/** 归一后的权限请求（保留原生 permissionId 与选项） */
interface OpenCodePermissionPrompt {
  permissionId: string;
  options: NativeApprovalRequest['options'];
  request: NativeApprovalRequest;
}

/** 单条原生事件归一结果 */
interface NormalizedOpenCodeEvent {
  events: AgentEvent[];
  permission?: OpenCodePermissionPrompt;
  ended?: boolean;
}

function emptyEvent(): NormalizedOpenCodeEvent {
  return { events: [] };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return undefined;
}

function firstNumber(...values: unknown[]): number | undefined {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return undefined;
}

/** 嵌套记录中若携带请求标记必须与本次提交一致；旧版本不回传标记时不强行拒绝。 */
function requestMarkerCompatible(values: unknown[], requestId: string): boolean {
  const seen = new Set<unknown>();
  const visit = (value: unknown, depth: number): boolean => {
    if (depth > 4) return true;
    if (Array.isArray(value)) return value.every((item) => visit(item, depth + 1));
    const record = asRecord(value);
    if (!record || seen.has(record)) return true;
    seen.add(record);
    for (const key of ['nbotRequestId', 'requestId', 'request_id']) {
      const marker = record[key];
      if (typeof marker === 'string' && marker.length > 0 && marker !== requestId) return false;
    }
    for (const key of ['metadata', 'info', 'message', 'properties', 'part', 'parts', 'data']) {
      if (key in record && !visit(record[key], depth + 1)) return false;
    }
    return true;
  };
  return values.every((value) => visit(value, 0));
}

/** 回执中所有显式会话字段都必须指向同一会话；任何冲突都不得确认接收。 */
function sessionFieldsCompatible(sessionRef: string, values: unknown[]): boolean {
  for (const value of values) {
    const record = asRecord(value);
    if (!record) continue;
    for (const key of ['sessionID', 'sessionId']) {
      const raw = record[key];
      if (typeof raw === 'string' && raw.length > 0 && raw !== sessionRef) return false;
    }
  }
  return true;
}

/** 有效消息 part：需有类型，并有消息/part 标识或真实内容字段；空对象与空项不算。 */
function validMessagePart(part: Record<string, unknown>): boolean {
  if (!firstString(part.type)) return false;
  return Boolean(firstString(
    part.id,
    part.partID,
    part.messageID,
    part.messageId,
    part.text,
    part.content,
    part.delta,
    part.reasoning,
    part.tool,
    part.name,
    part.title,
    part.patch,
    part.diff
  ));
}

/** 上下文档位的短标签：200000 -> 200K，1048576 -> 1M */
function formatContextLabel(tokens: number): string {
  if (tokens >= 1_000_000) {
    const millions = tokens / 1_000_000;
    return `${Number.isInteger(millions) ? millions : millions.toFixed(1)}M`;
  }
  return `${Math.round(tokens / 1000)}K`;
}

/** 解析 OpenCode provider 元数据里的 limit.context（只读，不生成可写档位） */
function readModelContextTokens(
  model: Record<string, unknown> | null
): number | null {
  if (!model) return null;
  const limit = asRecord(model.limit);
  const raw = firstNumber(
    limit?.context,
    limit?.context_window,
    model.context,
    model.contextWindow,
    model.context_window
  );
  return raw && raw > 0 ? raw : null;
}

function contextDescriptor(
  tokens: number
): CodeModelOptionDescriptorDto {
  return {
    id: 'contextWindow',
    label: 'Context',
    kind: 'select',
    role: 'context',
    values: [{ value: String(tokens), label: formatContextLabel(tokens) }],
    currentValue: String(tokens),
    defaultValue: String(tokens),
    source: 'provider',
    note: 'OpenCode limit.context（固定，只读）',
  };
}

/** OpenCode variant 的展示名；未知值原样返回，不猜语义 */
function formatVariantLabel(value: string): string {
  const lower = value.toLowerCase();
  if (lower === 'xhigh') return 'Extra High';
  if (lower === 'ultra') return 'Ultra';
  if (lower === 'none') return 'None';
  if (lower === 'minimal') return 'Minimal';
  if (lower === 'max') return 'Max';
  if (lower === 'thinking') return 'Thinking';
  return lower.charAt(0).toUpperCase() + lower.slice(1);
}

/**
 * 把 OpenCode `/api/model` 的 variants 转为模型级 Reasoning 档位。
 * 值保留 provider 原始 variant id；默认优先 medium，其次 high，再取第一项。
 */
function variantDescriptor(
  rawVariants: unknown
): CodeModelOptionDescriptorDto | null {
  if (!Array.isArray(rawVariants)) return null;
  const seen = new Set<string>();
  const values: NonNullable<CodeModelOptionDescriptorDto['values']> = [];
  for (const raw of rawVariants) {
    const variant = asRecord(raw);
    const id = firstString(variant?.id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    values.push({ value: id, label: formatVariantLabel(id) });
  }
  if (values.length === 0) return null;
  const defaultValue =
    values.find((value) => value.value === 'medium')?.value ??
    values.find((value) => value.value === 'high')?.value ??
    values[0].value;
  return {
    id: 'reasoningEffort',
    label: 'Reasoning',
    kind: 'select',
    role: 'reasoning',
    values,
    currentValue: defaultValue,
    defaultValue,
    source: 'provider',
    note: 'OpenCode variants（值为 provider variant id）',
  };
}

/** `opencode models` 的每行一个 `provider/model`；只列 ID，不补档位 */
function parseCliModelIds(text: string): CodeAgentModelDto[] {
  const models: CodeAgentModelDto[] = [];
  const seen = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const id = line.split('\t')[0]?.trim();
    if (!id || /\s/.test(id) || id.startsWith('#')) continue;
    if (!id.includes('/') || seen.has(id)) continue;
    seen.add(id);
    models.push({ id, name: id });
  }
  return models;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 判断是否为本地 abort 引起的异常（取消轮次不算错误） */
function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const name = (error as { name?: unknown }).name;
  const code = (error as { code?: unknown }).code;
  return name === 'AbortError' || code === 'ABORT_ERR' || code === 20;
}

/** 从响应中提取会话 ID，兼容直出与 { session/info/data } 包装 */
function extractSessionId(data: unknown): string | null {
  const root = asRecord(data);
  if (!root) return null;
  const direct = firstString(
    root.id,
    root.sessionID,
    root.sessionId,
    root.session_id
  );
  if (direct) return direct;
  const nested =
    asRecord(root.session) ?? asRecord(root.info) ?? asRecord(root.data);
  if (!nested) return null;
  return (
    firstString(
      nested.id,
      nested.sessionID,
      nested.sessionId,
      nested.session_id
    ) ?? null
  );
}

/** 解析版本号；允许 v 前缀与预发布后缀 */
function parseVersion(
  value: string | undefined
): { major: number; minor: number; patch: number } | null {
  if (!value) return null;
  const match = value.match(/(\d+)\.(\d+)(?:\.(\d+))?/);
  if (!match) return null;
  return {
    major: Number.parseInt(match[1], 10),
    minor: Number.parseInt(match[2], 10),
    patch: match[3] ? Number.parseInt(match[3], 10) : 0,
  };
}

/** 权限名称到 NBot 敏感操作类型的保守映射 */
function mapPermissionActionType(
  permissionName: string,
  targetPath: string | null,
  commandText: string | null,
  diffText: string | null
): CodeApprovalActionType {
  const text = permissionName.toLowerCase();
  if (/(bash|shell|exec|command|terminal|process)/i.test(text)) {
    return 'terminal_exec';
  }
  if (/(delete|remove|unlink|rm\b)/i.test(text)) return 'file_delete';
  if (/(edit|write|patch|create|file|apply)/i.test(text)) return 'file_write';
  if (commandText) return 'terminal_exec';
  if (diffText || targetPath) return 'file_write';
  return 'file_write';
}

/** 将原生 option kind 归一为 NBot 认识的审批语义 */
function normalizeOptionKind(kind: string, label?: string): string {
  const text = `${kind} ${label ?? ''}`.toLowerCase();
  if (text.includes('always') && text.includes('allow')) return 'allow_always';
  if (text.includes('reject') || text.includes('deny')) return 'reject_once';
  if (
    text.includes('allow') ||
    text.includes('approve') ||
    text.includes('once') ||
    text.includes('accept')
  ) {
    return 'allow_once';
  }
  if (text.includes('abort')) return 'abort';
  return kind || 'other';
}

/** 解析 provider 原生审批选项；保留原始 optionId 与 kind */
function normalizeNativeOptions(
  value: unknown
): NativeApprovalRequest['options'] {
  const recordValue = asRecord(value);
  const list = Array.isArray(value)
    ? value
    : recordValue
      ? Object.values(recordValue)
      : [];
  const options: NativeApprovalRequest['options'] = [];
  for (const raw of list) {
    const record = asRecord(raw);
    if (!record) continue;
    const rawKind =
      firstString(record.kind, record.type, record.id, record.value) ?? 'other';
    const label =
      firstString(record.label, record.name, record.title) ?? rawKind;
    const kind = normalizeOptionKind(rawKind, label);
    const optionId =
      firstString(
        record.optionId,
        record.id,
        record.value,
        record.response,
        record.code
      ) ?? kind;
    options.push({ kind, label, optionId });
  }
  return options;
}

/** 选择回传的原生 optionId；显式 optionId 优先，缺失时按 kind 映射 */
function pickPermissionReplyOption(
  options: NativeApprovalRequest['options'],
  decision: ApprovalDecisionInput
): string {
  const explicit = decision.optionId?.trim();
  if (explicit) return explicit;
  const wantedKind = mapApprovalDecisionToOptionKind(decision.decision);
  const exact = options.find((option) => option.kind === wantedKind);
  if (exact) return exact.optionId;
  if (wantedKind === 'allow_once') {
    const allowAlternative = options.find(
      (option) => option.kind === 'allow_always'
    );
    if (allowAlternative) return allowAlternative.optionId;
  }
  if (wantedKind === 'reject_once') {
    const rejectAlternative = options.find(
      (option) => option.kind === 'reject_always'
    );
    if (rejectAlternative) return rejectAlternative.optionId;
  }
  // 找不到原生选项时按 fail-closed 选择：允许类才回 allow，其余一律 reject
  return wantedKind === 'allow_once' || wantedKind === 'allow_always'
    ? 'allow_once'
    : 'reject';
}

/** 计算权限作用域：相对路径视为工作区内，绝对路径按 cwd 前缀判断 */
function resolveApprovalScope(
  cwd: string,
  targetPath: string | null
): 'inside' | 'outside' {
  if (!targetPath) return 'inside';
  if (!path.isAbsolute(targetPath)) return 'inside';
  const relative = path.relative(path.resolve(cwd), path.resolve(targetPath));
  if (!relative) return 'inside';
  return relative.startsWith('..') || path.isAbsolute(relative)
    ? 'outside'
    : 'inside';
}

/** OpenCode server 运行时实现 */
export class OpenCodeServerRuntime implements AgentRuntime {
  public readonly id: CodeAgentId = 'opencode';
  public readonly runtimeKind = 'opencode-server' as const;
  public readonly implementation = IMPLEMENTATION;

  private readonly options: OpenCodeServerRuntimeOptions;
  private readonly fetchImpl: typeof fetch;
  private readonly sessions = new Set<OpenCodeAgentSession>();
  private readonly partTextCache = new Map<string, string>();
  private baseUrl?: string;
  private password?: string;
  private child: ChildProcess | null = null;
  private spawnPromise: Promise<string> | null = null;
  private closed = false;

  constructor(options: OpenCodeServerRuntimeOptions = {}) {
    this.options = options;
    this.fetchImpl = options.fetchImpl ?? fetch;
    const trimmed = options.baseUrl?.trim();
    if (trimmed) this.baseUrl = trimmed.replace(/\/+$/, '');
    if (options.password) this.password = options.password;
  }

  /** 探测 server 或本机二进制；低于 2.0.0 明确返回不可用原因 */
  public async detect(): Promise<RuntimeStatus> {
    try {
      if (this.baseUrl) {
        const probe = await this.probeHealth();
        return this.toVersionStatus(probe.version);
      }
      if (this.options.spawnServerForTest) {
        // 测试注入启动脚本时不做版本断言，真实就绪行由 spawnServer 校验
        return { ready: true, version: 'test-spawn' };
      }
      const version = await this.readBinaryVersion();
      return this.toVersionStatus(version);
    } catch (error) {
      return {
        ready: false,
        reason:
          error instanceof RuntimeError
            ? error.message
            : `OPENCODE_DETECT_FAILED: ${errorText(error)}`,
      };
    }
  }

  public async openSession(options: SessionOptions): Promise<AgentSession> {
    this.assertOpen();
    const body = {
      cwd: options.cwd,
      title: options.nbotSessionId,
    };
    const response = await this.requestFirst(
      'POST',
      [
        { path: '/session', body },
        { path: '/session.create', body },
      ],
      'OPENCODE_SESSION_CREATE_FAILED',
      { timeoutMs: 15000 }
    );
    const data = await this.readJsonResponse(
      response,
      'OPENCODE_SESSION_CREATE_FAILED'
    );
    const id = extractSessionId(data);
    if (!id) {
      throw new RuntimeError(
        'OPENCODE_SESSION_CREATE_FAILED',
        'OpenCode 未返回会话 ID'
      );
    }
    await options.onExternalRef?.(id);
    return this.bindSession(id, options);
  }

  /** 按原生 ref 恢复；404 显式报错，绝不静默新建 */
  public async resumeSession(
    ref: string,
    options: SessionOptions
  ): Promise<AgentSession> {
    this.assertOpen();
    if (!ref.trim()) {
      throw new RuntimeError(
        'OPENCODE_SESSION_REF_REQUIRED',
        '缺少 OpenCode 会话引用，无法续接'
      );
    }
    const data = await this.getSessionJson(ref);
    const id = extractSessionId(data) ?? ref;
    return this.bindSession(id, options);
  }

  /** 可选能力：分叉父子会话；父会话历史不受子会话后续消息影响 */
  public async forkSession(
    ref: string,
    options: SessionOptions
  ): Promise<AgentSession> {
    this.assertOpen();
    if (!ref.trim()) {
      throw new RuntimeError('OPENCODE_SESSION_REF_REQUIRED', '缺少待分叉的会话引用');
    }
    const encoded = encodeURIComponent(ref);
    const response = await this.requestFirst(
      'POST',
      [
        { path: `/session/${encoded}/fork`, body: {} },
        { path: `/session/${encoded}/branch`, body: {} },
      ],
      'OPENCODE_FORK_UNSUPPORTED',
      { timeoutMs: 15000 }
    );
    const data = await this.readJsonResponse(response, 'OPENCODE_FORK_FAILED');
    const id = extractSessionId(data);
    if (!id) {
      throw new RuntimeError('OPENCODE_FORK_FAILED', 'OpenCode 未返回分叉会话 ID');
    }
    await options.onExternalRef?.(id);
    return this.bindSession(id, options);
  }

  /** 能力目录：models/agents/commands/skills 失败时返回默认 + 原因，绝不伪造 */
  public async listCapabilities(
    options: { cwd?: string } = {}
  ): Promise<CodeAgentCapabilitiesDto> {
    void options;
    const reasons: string[] = [];
    const modelCatalog = await this.fetchModels(reasons);
    const models = modelCatalog.models;
    const modes = await this.fetchAgentModes(reasons);
    const actions: CodeAgentActionDto[] = [];

    const commands = await this.fetchNamedEntries(
      ['/command', '/commands'],
      'commands',
      reasons
    );
    for (const command of commands) {
      actions.push({
        id: command.name,
        label: command.label,
        kind: 'command',
        support: 'supported',
      });
    }

    const skills = await this.fetchNamedEntries(
      ['/skill', '/skills', '/experimental/skill'],
      'skills',
      reasons
    );
    for (const skill of skills) {
      actions.push({
        id: skill.name,
        label: skill.label,
        kind: 'skill',
        support: 'supported',
      });
    }

    actions.push({
      id: 'session.fork',
      label: '分叉会话',
      kind: 'fork',
      support: 'supported',
    });

    // buildDefaultCapabilities 在有 reason 时自动标记 source=default
    const capabilities = buildDefaultCapabilities({
      agentId: 'opencode',
      runtimeKind: 'opencode-server',
      implementation: IMPLEMENTATION,
      providerLabel: PROVIDER_LABEL,
      models,
      modes,
      actions,
      supportsFork: true,
      supportsResume: true,
      reason:
        reasons.length > 0
          ? `OPENCODE_CAPABILITIES_PARTIAL: ${reasons.join('；')}`
          : undefined,
    });
    capabilities.catalog = {
      source: modelCatalog.source,
      fetchedAt: capabilities.fetchedAt,
      stale: false,
      ...(modelCatalog.note ? { note: modelCatalog.note } : {}),
    };
    // 部分目录失败但模型是真实探测结果时，不降级成 default
    if (models.length > 0) capabilities.source = 'worker';
    return capabilities;
  }

  /** 关闭运行时与自建 server；注入的 baseUrl server 由调用方自行管理 */
  public async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const sessions = [...this.sessions];
    this.sessions.clear();
    for (const session of sessions) {
      try {
        await session.close();
      } catch {
        // 单个会话关闭失败不阻塞其余收尾
      }
    }
    await this.stopServer();
    this.partTextCache.clear();
  }

  /** 会话关闭时从运行时登记表移除（内部协作） */
  public releaseSession(session: OpenCodeAgentSession): void {
    this.sessions.delete(session);
  }

  /** 底层 HTTP 请求；密码只放在内存请求头中 */
  public async request(
    method: string,
    requestPath: string,
    init: {
      body?: unknown;
      signal?: AbortSignal;
      timeoutMs?: number;
      accept?: string;
    } = {}
  ): Promise<Response> {
    const base = await this.ensureBaseUrl();
    const headers: Record<string, string> = {
      accept: init.accept ?? 'application/json',
    };
    if (init.body !== undefined) headers['content-type'] = 'application/json';
    if (this.password) {
      headers.authorization = `Basic ${Buffer.from(
        `nbot:${this.password}`
      ).toString('base64')}`;
    }
    let signal = init.signal;
    if (!signal && init.timeoutMs && init.timeoutMs > 0) {
      signal = AbortSignal.timeout(init.timeoutMs);
    }
    const url = `${base}${requestPath.startsWith('/') ? requestPath : `/${requestPath}`}`;
    return this.fetchImpl(url, {
      method,
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal,
    });
  }

  /** 依次尝试版本化路径；404/405 视为该版本没有此接口并继续下一个 */
  public async requestFirst(
    method: string,
    candidates: Array<{ path: string; body?: unknown }>,
    errorCode: string,
    init: {
      signal?: AbortSignal;
      timeoutMs?: number;
      accept?: string;
    } = {}
  ): Promise<Response> {
    const failures: string[] = [];
    for (const candidate of candidates) {
      const response = await this.request(method, candidate.path, {
        body: candidate.body,
        signal: init.signal,
        timeoutMs: init.timeoutMs,
        accept: init.accept,
      });
      if (response.status === 404 || response.status === 405) {
        failures.push(`${candidate.path} -> HTTP ${response.status}`);
        await response.body?.cancel().catch(() => undefined);
        continue;
      }
      return response;
    }
    throw new RuntimeError(
      errorCode,
      `OpenCode 接口不可用：${failures.join('；')}`
    );
  }

  /** 缓存当前轮次文本增量，避免 message.part.updated 全量文本重复下发 */
  public consumePartDelta(cacheKey: string, fullText: string): string {
    const previous = this.partTextCache.get(cacheKey) ?? '';
    if (fullText === previous) return '';
    if (previous && fullText.startsWith(previous)) {
      this.partTextCache.set(cacheKey, fullText);
      return fullText.slice(previous.length);
    }
    this.partTextCache.set(cacheKey, fullText);
    return fullText;
  }

  /** 将 OpenCode SSE/JSON 事件归一为统一 AgentEvent */
  public normalizeEventMessage(
    message: OpenCodeSseMessage,
    sessionRef: string,
    options: SessionOptions,
    input: TurnInput
  ): NormalizedOpenCodeEvent {
    const payload = asRecord(message.payload);
    if (!payload) return emptyEvent();
    const props = asRecord(payload.properties) ?? payload;
    const type = firstString(payload.type, message.event) ?? '';
    const runId = input.runId ?? null;
    const baseId = firstString(
      props.eventID,
      props.eventId,
      props.id,
      payload.eventID,
      payload.eventId
    );
    const makeId = (kind: string): string =>
      baseId ? `oc-${kind}-${baseId}` : createEventId(`oc-${kind}`);

    const part = asRecord(props.part);
    if (
      part &&
      (type.startsWith('message.part') ||
        type === 'part.updated' ||
        type === '')
    ) {
      return this.normalizePart(part, sessionRef, runId, makeId);
    }

    switch (type) {
      case 'text':
      case 'text.delta':
      case 'message.text':
      case 'assistant.text': {
        const content = firstString(
          props.text,
          props.delta,
          payload.text,
          payload.delta
        );
        return content
          ? {
              events: [
                {
                  eventId: makeId('text'),
                  kind: 'text',
                  content,
                  runId,
                  providerItemId:
                    firstString(props.partID, props.partId) ?? null,
                },
              ],
            }
          : emptyEvent();
      }
      case 'reasoning':
      case 'reasoning.delta':
      case 'thought':
      case 'thinking':
      case 'message.reasoning': {
        const content = firstString(
          props.text,
          props.delta,
          props.reasoning,
          payload.text,
          payload.delta
        );
        return content
          ? {
              events: [
                {
                  eventId: makeId('thought'),
                  kind: 'thought',
                  content,
                  runId,
                  providerItemId:
                    firstString(props.partID, props.partId) ?? null,
                },
              ],
            }
          : emptyEvent();
      }
      case 'tool':
      case 'tool_call':
      case 'tool.call':
      case 'tool_use':
      case 'message.tool_call': {
        return {
          events: [this.buildToolEvent(props, runId, makeId('tool'))],
        };
      }
      case 'diff':
      case 'patch':
      case 'file.edit':
      case 'file_diff': {
        const event = this.buildDiffEvent(props, runId, makeId('diff'));
        return event ? { events: [event] } : emptyEvent();
      }
      case 'usage':
      case 'session.usage':
      case 'message.usage':
        return this.buildUsageEvent(
          { ...payload, ...props },
          runId,
          makeId('usage')
        );
      case 'session.compacted':
      case 'compaction':
      case 'compaction.updated':
      case 'context.compacted': {
        const summary = firstString(
          props.summary,
          props.message,
          props.text,
          payload.summary
        );
        return {
          events: [
            {
              eventId: makeId('status'),
              kind: 'status',
              title: 'OpenCode 上下文压缩',
              content: summary,
              payload: { event: 'compaction', summary: summary ?? null },
              runId,
            },
          ],
        };
      }
      case 'session.child':
      case 'subagent':
      case 'session.subagent':
      case 'agent.child': {
        const childSessionId = firstString(
          props.childSessionID,
          props.childSessionId,
          props.childID,
          props.childId,
          payload.childSessionID
        );
        return {
          events: [
            {
              eventId: makeId('subagent'),
              kind: 'subagent',
              title: firstString(props.title, props.name) ?? 'OpenCode 子会话',
              content: firstString(props.description, props.summary),
              payload: {
                childSessionId: childSessionId ?? null,
                parentSessionId: sessionRef,
              },
              parentId: sessionRef,
              runId,
            },
          ],
        };
      }
      case 'permission.asked':
      case 'permission.updated':
      case 'permission.request':
      case 'permission':
        return this.buildPermissionOutcome(
          props,
          payload,
          sessionRef,
          options,
          runId,
          makeId
        );
      case 'session.idle':
      case 'session.completed':
      case 'idle':
      case 'done':
      case 'turn.completed':
        return { events: [], ended: true };
      case 'session.interrupted':
      case 'session.aborted':
      case 'interrupted':
      case 'aborted':
        return {
          events: [
            {
              eventId: makeId('status'),
              kind: 'status',
              content: '本轮已中断',
              payload: { event: 'interrupted' },
              runId,
            },
          ],
          ended: true,
        };
      case 'session.error':
      case 'error': {
        return {
          events: [
            this.buildErrorEvent(props, payload, runId, makeId('error')),
          ],
          ended: true,
        };
      }
      case 'message.updated': {
        const info = asRecord(props.info) ?? asRecord(props.message);
        if (!info) return emptyEvent();
        const error = asRecord(info.error);
        if (error) {
          return {
            events: [
              this.buildErrorEvent(error, info, runId, makeId('error')),
            ],
            ended: true,
          };
        }
        return this.buildUsageEvent(info, runId, makeId('usage'));
      }
      default:
        if (props.tokens || props.usage) {
          return this.buildUsageEvent(props, runId, makeId('usage'));
        }
        return emptyEvent();
    }
  }

  /**
   * 同步 prompt 回执是否可证明本次提交已被 OpenCode 接收：
   * 必须是同一会话的非空消息结果（或带绑定标记），错误、空对象与伪造会话一律不确认。
   */
  public isPromptResultAccepted(
    data: unknown,
    sessionRef: string,
    requestId: string
  ): boolean {
    const root = asRecord(data);
    if (!root || Object.keys(root).length === 0) return false;
    const info = asRecord(root.info) ?? asRecord(root.message);
    if (root.error !== undefined && root.error !== null && root.error !== false) return false;
    if (info && info.error !== undefined && info.error !== null && info.error !== false) return false;
    if (!sessionFieldsCompatible(sessionRef, [root, info])) return false;
    if (!requestMarkerCompatible([root, info, root.parts, info?.parts], requestId)) return false;
    const candidate = info ?? root;
    const sessionId = firstString(
      candidate.sessionID,
      candidate.sessionId,
      root.sessionID,
      root.sessionId
    );
    if (sessionId !== sessionRef) return false;
    const messageId = firstString(
      candidate.id,
      candidate.messageID,
      candidate.messageId,
      root.id,
      root.messageID
    );
    const parts = Array.isArray(root.parts)
      ? root.parts
      : Array.isArray(candidate.parts)
        ? candidate.parts
        : [];
    let validParts = 0;
    for (const rawPart of parts) {
      const part = asRecord(rawPart);
      if (!part) continue;
      if (part.error !== undefined && part.error !== null && part.error !== false) return false;
      if (!sessionFieldsCompatible(sessionRef, [part])) return false;
      if (!requestMarkerCompatible([part], requestId)) return false;
      if (validMessagePart(part)) validParts += 1;
    }
    return messageId !== undefined || validParts > 0;
  }

  /** 直接 SSE 响应中首个明确绑定会话与本轮的消息事件才可作为接收证据。 */
  public isSseAcceptanceMessage(
    message: OpenCodeSseMessage,
    sessionRef: string,
    requestId: string
  ): boolean {
    const payload = asRecord(message.payload);
    if (!payload) return false;
    const props = asRecord(payload.properties) ?? payload;
    const type = firstString(payload.type, message.event) ?? '';
    if (!type || /(?:error|failed|interrupted|aborted|cancelled|canceled)/i.test(type)) return false;
    if (!sessionFieldsCompatible(sessionRef, [payload, props])) return false;
    if (!requestMarkerCompatible([payload, props], requestId)) return false;
    const part = asRecord(props.part);
    if (part && (type.startsWith('message.part') || type === 'part.updated' || type === 'part.created')) {
      if (part.error !== undefined && part.error !== null && part.error !== false) return false;
      if (!sessionFieldsCompatible(sessionRef, [part])) return false;
      if (!requestMarkerCompatible([part], requestId)) return false;
      const sessionId = firstString(
        part.sessionID,
        part.sessionId,
        props.sessionID,
        props.sessionId,
        payload.sessionID
      );
      if (sessionId !== sessionRef) return false;
      return validMessagePart(part);
    }
    const info = asRecord(props.info) ?? asRecord(props.message);
    if (info && (type === 'message.updated' || type === 'message.created' || type === 'message.received')) {
      if (info.error !== undefined && info.error !== null && info.error !== false) return false;
      if (!sessionFieldsCompatible(sessionRef, [info])) return false;
      if (!requestMarkerCompatible([info], requestId)) return false;
      const sessionId = firstString(info.sessionID, info.sessionId, props.sessionID, props.sessionId);
      if (sessionId !== sessionRef) return false;
      return Boolean(firstString(info.id, info.messageID, info.messageId));
    }
    if (
      type === 'text' ||
      type === 'text.delta' ||
      type === 'assistant.text' ||
      type === 'message' ||
      type === 'assistant_message'
    ) {
      const sessionId = firstString(
        props.sessionID,
        props.sessionId,
        payload.sessionID,
        payload.sessionId
      );
      if (sessionId !== sessionRef) return false;
      return Boolean(firstString(props.text, props.content, props.delta, payload.text, payload.delta));
    }
    return false;
  }

  /** JSON 回执兼容：从 assistant message 的 parts 投影事件 */
  public normalizePromptResult(
    data: unknown,
    sessionRef: string,
    input: TurnInput
  ): AgentEvent[] {
    const root = asRecord(data);
    if (!root) return [];
    const info = asRecord(root.info) ?? asRecord(root.message) ?? root;
    const runId = input.runId ?? null;
    const events: AgentEvent[] = [];
    const error = asRecord(root.error) ?? asRecord(info.error);
    if (error) {
      events.push(
        this.buildErrorEvent(error, info, runId, createEventId('oc-error'))
      );
    }
    const parts = Array.isArray(root.parts)
      ? root.parts
      : Array.isArray(info.parts)
        ? info.parts
        : [];
    for (const rawPart of parts) {
      const part = asRecord(rawPart);
      if (!part) continue;
      const outcome = this.normalizePart(
        part,
        sessionRef,
        runId,
        (kind) => createEventId(`oc-${kind}`)
      );
      events.push(...outcome.events);
    }
    const usage = this.buildUsageEvent(
      info,
      runId,
      createEventId('oc-usage')
    );
    events.push(...usage.events);
    return events;
  }

  /** JSON prompt 回执后的实时事件流/长轮询兜底；不支持时返回 null */
  public async tryOpenSessionEventStream(
    sessionRef: string,
    signal: AbortSignal
  ): Promise<OpenCodeSseSource | null> {
    const encoded = encodeURIComponent(sessionRef);
    const candidates = [
      `/event?sessionID=${encoded}`,
      `/session/${encoded}/event`,
      `/session/${encoded}/events`,
    ];
    for (const requestPath of candidates) {
      try {
        const response = await this.request('GET', requestPath, {
          signal,
          accept: 'text/event-stream',
        });
        if (response.status === 404 || response.status === 405) {
          await response.body?.cancel().catch(() => undefined);
          continue;
        }
        if (!response.ok || !response.body) {
          await response.body?.cancel().catch(() => undefined);
          return null;
        }
        const contentType = response.headers.get('content-type') ?? '';
        if (!contentType.includes('text/event-stream')) {
          await response.body.cancel().catch(() => undefined);
          return null;
        }
        return response.body;
      } catch (error) {
        if (isAbortError(error)) return null;
        return null;
      }
    }
    return null;
  }

  /** 回传权限决策；拒绝也必须走原生 reply，确保执行层不会继续 */
  public async replyPermission(
    sessionRef: string,
    permissionId: string,
    options: NativeApprovalRequest['options'],
    decision: ApprovalDecisionInput
  ): Promise<void> {
    const optionId = pickPermissionReplyOption(options, decision);
    const body = {
      response: optionId,
      optionId,
      decision: decision.decision,
      feedback: decision.feedback ?? undefined,
    };
    const session = encodeURIComponent(sessionRef);
    const permission = encodeURIComponent(permissionId);
    const response = await this.requestFirst(
      'POST',
      [
        {
          path: `/session/${session}/permission/${permission}/reply`,
          body,
        },
        {
          path: `/session/${session}/permissions/${permission}/reply`,
          body,
        },
        { path: `/permission/${permission}/reply`, body },
      ],
      'OPENCODE_PERMISSION_REPLY_FAILED',
      { timeoutMs: 10000 }
    );
    await response.body?.cancel().catch(() => undefined);
  }

  private async probeHealth(): Promise<{ version?: string }> {
    const probes: Array<{
      path: string;
      pick: (data: Record<string, unknown>) => string | undefined;
    }> = [
      {
        path: '/app',
        pick: (data) =>
          firstString(
            data.version,
            asRecord(data.app)?.version,
            asRecord(data.info)?.version
          ),
      },
      {
        path: '/config',
        pick: (data) =>
          firstString(
            data.version,
            asRecord(data.config)?.version,
            asRecord(data.info)?.version
          ),
      },
      {
        path: '/global/health',
        pick: (data) =>
          firstString(
            data.version,
            asRecord(data.health)?.version,
            asRecord(data.info)?.version
          ),
      },
    ];
    const failures: string[] = [];
    for (const probe of probes) {
      const response = await this.request('GET', probe.path, {
        timeoutMs: 10000,
      });
      if (response.status === 404 || response.status === 405) {
        failures.push(`${probe.path} -> HTTP ${response.status}`);
        await response.body?.cancel().catch(() => undefined);
        continue;
      }
      if (!response.ok) {
        const status = response.status;
        await response.body?.cancel().catch(() => undefined);
        throw new RuntimeError(
          'OPENCODE_HEALTH_FAILED',
          `OpenCode 健康检查失败（${probe.path} HTTP ${status}）`
        );
      }
      const data = (await response.json().catch(() => null)) as unknown;
      const record = asRecord(data);
      if (!record) {
        failures.push(`${probe.path} -> 非 JSON 响应`);
        continue;
      }
      return { version: probe.pick(record) };
    }
    throw new RuntimeError(
      'OPENCODE_HEALTH_FAILED',
      `OpenCode 健康检查不可用：${failures.join('；')}`
    );
  }

  private toVersionStatus(version?: string): RuntimeStatus {
    const parsed = parseVersion(version);
    if (parsed && parsed.major < MIN_MAJOR_VERSION) {
      return {
        ready: false,
        version,
        reason: `OPENCODE_VERSION_UNSUPPORTED: 需要 OpenCode >= ${MIN_MAJOR_VERSION}.0.0，当前版本 ${version ?? 'unknown'}（1.x 请走 ACP 回退）`,
      };
    }
    return { ready: true, version };
  }

  private async readBinaryVersion(): Promise<string> {
    const command = this.options.command?.trim() || 'opencode';
    return new Promise<string>((resolve, reject) => {
      execFile(
        command,
        ['--version'],
        {
          timeout: 8000,
          windowsHide: true,
          shell: process.platform === 'win32',
        },
        (error, stdout, stderr) => {
          if (error) {
            reject(
              new RuntimeError(
                'OPENCODE_NOT_INSTALLED',
                `未找到可用的 opencode 命令（${command} --version 失败），请先安装或改用 ACP 回退`
              )
            );
            return;
          }
          const text = `${stdout ?? ''}\n${stderr ?? ''}`.trim();
          const match = text.match(/\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?/);
          resolve(match?.[0] ?? firstString(text.split('\n')[0]) ?? 'unknown');
        }
      );
    });
  }

  private async getSessionJson(ref: string): Promise<unknown> {
    const encoded = encodeURIComponent(ref);
    const candidates = [`/session/${encoded}`, `/session/get?id=${encoded}`];
    for (const requestPath of candidates) {
      const response = await this.request('GET', requestPath, {
        timeoutMs: 10000,
      });
      if (response.status === 404) {
        await response.body?.cancel().catch(() => undefined);
        continue;
      }
      if (!response.ok) {
        const status = response.status;
        await response.body?.cancel().catch(() => undefined);
        throw new RuntimeError(
          'OPENCODE_SESSION_LOOKUP_FAILED',
          `读取 OpenCode 会话失败（HTTP ${status}）`
        );
      }
      const data = (await response.json().catch(() => null)) as unknown;
      if (data !== null) return data;
    }
    throw new RuntimeError(
      'OPENCODE_SESSION_NOT_FOUND',
      `OpenCode 会话 ${ref} 不存在；已停止续接，绝不静默新建`
    );
  }

  private async readJsonResponse(
    response: Response,
    errorCode: string
  ): Promise<unknown> {
    if (!response.ok) {
      const status = response.status;
      await response.body?.cancel().catch(() => undefined);
      throw new RuntimeError(
        errorCode,
        `OpenCode 请求失败（HTTP ${status}）`
      );
    }
    try {
      return (await response.json()) as unknown;
    } catch {
      throw new RuntimeError(errorCode, 'OpenCode 返回了无法解析的 JSON');
    }
  }

  private bindSession(
    ref: string,
    options: SessionOptions
  ): OpenCodeAgentSession {
    const session = new OpenCodeAgentSession(this, ref, options);
    this.sessions.add(session);
    return session;
  }

  private async ensureBaseUrl(): Promise<string> {
    if (this.baseUrl) return this.baseUrl;
    this.assertOpen();
    if (!this.spawnPromise) {
      this.spawnPromise = this.spawnServer().catch((error: unknown) => {
        this.spawnPromise = null;
        throw error;
      });
    }
    return this.spawnPromise;
  }

  /** 启动 `opencode serve` 并解析就绪行；密码仅通过环境变量注入 */
  private async spawnServer(): Promise<string> {
    const command = this.options.command?.trim() || 'opencode';
    const password = this.password ?? randomBytes(24).toString('hex');
    this.password = password;
    const child = spawn(
      command,
      ['serve', '--hostname', '127.0.0.1', '--port', '0'],
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          OPENCODE_SERVER_USERNAME: 'nbot',
          OPENCODE_SERVER_PASSWORD: password,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        detached: process.platform !== 'win32',
      }
    );
    this.child = child;
    return new Promise<string>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const finish = (action: () => void): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        action();
      };
      const scan = (chunk: Buffer | string): void => {
        const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        const match = text.match(
          /https?:\/\/(?:127\.0\.0\.1|localhost):(\d+)/i
        );
        if (!match) return;
        const url = `http://127.0.0.1:${match[1]}`;
        this.baseUrl = url;
        finish(() => resolve(url));
      };
      timer = setTimeout(() => {
        finish(() => {
          try {
            child.kill();
          } catch {
            // 进程可能已退出
          }
          reject(
            new RuntimeError(
              'OPENCODE_SERVER_START_TIMEOUT',
              'OpenCode server 启动超时'
            )
          );
        });
      }, 20000);
      timer.unref?.();
      child.stdout?.on('data', scan);
      child.stderr?.on('data', scan);
      child.once('error', (error) => {
        finish(() =>
          reject(
            new RuntimeError(
              'OPENCODE_SERVER_START_FAILED',
              `无法启动 OpenCode server：${errorText(error)}`
            )
          )
        );
      });
      child.once('exit', (code) => {
        finish(() =>
          reject(
            new RuntimeError(
              'OPENCODE_SERVER_START_FAILED',
              `OpenCode server 在就绪前退出（code=${code ?? 'unknown'}）`
            )
          )
        );
      });
    });
  }

  /** 关闭进程树；Windows 用 taskkill /T，POSIX 优先杀进程组 */
  private async stopServer(): Promise<void> {
    const child = this.child;
    this.child = null;
    this.spawnPromise = null;
    this.password = undefined;
    if (!child || child.exitCode !== null) return;
    const pid = child.pid;
    await new Promise<void>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolve();
      };
      child.once('exit', finish);
      timer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // 进程可能已退出
        }
        finish();
      }, 3000);
      timer.unref?.();
      try {
        if (process.platform === 'win32' && pid) {
          spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
            windowsHide: true,
            stdio: 'ignore',
          });
        } else if (pid) {
          try {
            process.kill(-pid, 'SIGTERM');
          } catch {
            child.kill('SIGTERM');
          }
        } else {
          child.kill('SIGTERM');
        }
      } catch {
        try {
          child.kill('SIGTERM');
        } catch {
          // 忽略终止失败
        }
      }
    });
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new RuntimeError(
        'OPENCODE_RUNTIME_CLOSED',
        'OpenCode 运行时已关闭，请重新创建运行时'
      );
    }
  }

  private async fetchJsonCandidates(
    paths: string[],
    label: string,
    reasons: string[]
  ): Promise<unknown | null> {
    try {
      const response = await this.requestFirst(
        'GET',
        paths.map((requestPath) => ({ path: requestPath })),
        'OPENCODE_CAPABILITIES_FAILED',
        { timeoutMs: 8000 }
      );
      if (!response.ok) {
        reasons.push(`${label} HTTP ${response.status}`);
        await response.body?.cancel().catch(() => undefined);
        return null;
      }
      return (await response.json().catch(() => null)) as unknown;
    } catch (error) {
      reasons.push(`${label}: ${errorText(error)}`);
      return null;
    }
  }

  private async fetchModels(reasons: string[]): Promise<{
    models: CodeAgentModelDto[];
    source: 'opencode-server' | 'opencode-cli';
    note?: string;
  }> {
    const data = await this.fetchJsonCandidates(
      ['/api/model', '/config/providers', '/models', '/model'],
      'models',
      reasons
    );
    const root = asRecord(data);
    const rootProviders = root?.providers;
    const rootDataModels = Array.isArray(root?.data) ? root.data : [];
    const rawProviders = Array.isArray(data)
      ? data
      : Array.isArray(rootProviders)
        ? rootProviders
        : [];
    const models: CodeAgentModelDto[] = [];
    const seen = new Set<string>();

    const pushModel = (
      providerId: string,
      providerName: string,
      modelKey: string,
      rawModel: unknown
    ): void => {
      const model = asRecord(rawModel);
      const modelId = firstString(model?.id, modelKey);
      if (!modelId) return;
      const id =
        providerId && providerId !== 'opencode' && !modelId.includes('/')
          ? `${providerId}/${modelId}`
          : modelId;
      if (seen.has(id)) return;
      seen.add(id);
      const contextTokens = readModelContextTokens(model);
      const variantOption = variantDescriptor(model?.variants);
      const options: CodeModelOptionDescriptorDto[] = [
        ...(contextTokens ? [contextDescriptor(contextTokens)] : []),
        ...(variantOption ? [variantOption] : []),
      ];
      models.push({
        id,
        name: firstString(model?.name, modelId) ?? id,
        tag: firstString(model?.tag, providerName),
        ...(options.length > 0 ? { options } : {}),
      });
    };

    for (const rawProvider of rawProviders) {
      const provider = asRecord(rawProvider);
      if (!provider) continue;
      const providerId = firstString(provider.id, provider.name) ?? 'opencode';
      const providerName =
        firstString(provider.name, provider.id) ?? providerId;
      if (Array.isArray(provider.models)) {
        for (const rawModel of provider.models) {
          const model = asRecord(rawModel);
          pushModel(providerId, providerName, firstString(model?.id) ?? '', rawModel);
        }
      } else {
        const modelMap = asRecord(provider.models);
        if (!modelMap) continue;
        for (const [modelKey, rawModel] of Object.entries(modelMap)) {
          pushModel(providerId, providerName, modelKey, rawModel);
        }
      }
    }

    // OpenCode v2 `/api/model` 直接返回扁平模型数组（含 limit.context）
    for (const rawModel of rootDataModels) {
      const model = asRecord(rawModel);
      if (!model) continue;
      const providerId =
        firstString(model.providerID, model.providerId, model.provider) ??
        'opencode';
      pushModel(
        providerId,
        providerId,
        firstString(model.id, model.modelID) ?? '',
        rawModel
      );
    }

    if (models.length === 0) {
      const rootModels = root?.models;
      if (Array.isArray(rootModels)) {
        for (const rawModel of rootModels) {
          const model = asRecord(rawModel);
          pushModel(
            'opencode',
            PROVIDER_LABEL,
            firstString(model?.id) ?? '',
            rawModel
          );
        }
      }
    }

    if (models.length > 0) {
      return { models, source: 'opencode-server' };
    }

    // 生产环境（非测试 baseUrl）优先用 `opencode api` 读取完整模型元数据；
    // OpenCode v2 的 /api/model 带 limit.context，CLI `opencode models` 只有 ID。
    if (!this.options.baseUrl) {
      try {
        const apiModels = await this.runCliModelMetadata();
        if (apiModels.length > 0) {
          const note =
            'HTTP provider 元数据不可用，已回退 opencode api（含 Context 元数据）';
          reasons.push(note);
          return { models: apiModels, source: 'opencode-cli', note };
        }
      } catch (error) {
        reasons.push(`opencode api 回退失败：${errorText(error)}`);
      }
    }

    // 最后回退 CLI：只列 ID，不伪造上下文/速度档位
    try {
      const text = this.options.listModelsCli
        ? await this.options.listModelsCli()
        : await this.runCliModels();
      const cliModels = parseCliModelIds(text);
      if (cliModels.length > 0) {
        const note =
          'provider 元数据未返回模型，已回退 opencode models（仅模型 ID，无档位）';
        reasons.push(note);
        return { models: cliModels, source: 'opencode-cli', note };
      }
    } catch (error) {
      reasons.push(`opencode models: ${errorText(error)}`);
    }
    return { models, source: 'opencode-server' };
  }

  /** 调用本机 `opencode models`；只取标准输出文本 */
  /** 通过本机 `opencode api GET /api/model` 读取含 limit.context 的模型元数据 */
  private async runCliModelMetadata(): Promise<CodeAgentModelDto[]> {
    const command = this.options.command?.trim() || 'opencode';
    const { stdout } = await execFileAsync(
      command,
      ['api', 'GET', '/api/model'],
      {
        timeout: 15000,
        windowsHide: true,
        shell: process.platform === 'win32',
      }
    );
    const text = stdout ?? '';
    const start = text.indexOf('{');
    if (start < 0) return [];
    const parsed = JSON.parse(text.slice(start)) as unknown;
    const root = asRecord(parsed);
    const list = Array.isArray(root?.data) ? root.data : [];
    const models: CodeAgentModelDto[] = [];
    const seen = new Set<string>();
    for (const entry of list) {
      const raw = asRecord(entry);
      if (!raw) continue;
      const modelId = firstString(raw.modelID, raw.id);
      if (!modelId) continue;
      const providerId =
        firstString(raw.providerID, raw.providerId) ?? 'opencode';
      const id =
        providerId !== 'opencode' && !modelId.includes('/')
          ? `${providerId}/${modelId}`
          : modelId;
      if (seen.has(id)) continue;
      seen.add(id);
      const contextTokens = readModelContextTokens(raw);
      models.push({
        id,
        name: firstString(raw.name, modelId) ?? id,
        tag: firstString(raw.name, providerId),
        ...(contextTokens
          ? { options: [contextDescriptor(contextTokens)] }
          : {}),
      });
    }
    return models;
  }

  private runCliModels(): Promise<string> {
    const command = this.options.command?.trim() || 'opencode';
    return new Promise<string>((resolve, reject) => {
      execFile(
        command,
        ['models'],
        {
          timeout: 15000,
          windowsHide: true,
          shell: process.platform === 'win32',
        },
        (error, stdout, stderr) => {
          if (error) {
            reject(
              new RuntimeError(
                'OPENCODE_MODELS_CLI_FAILED',
                `opencode models 执行失败（${command}）：${
                  firstString(stderr, error.message) ?? '未知错误'
                }`
              )
            );
            return;
          }
          resolve(stdout ?? '');
        }
      );
    });
  }

  private async fetchAgentModes(reasons: string[]): Promise<string[]> {
    const entries = await this.fetchNamedEntries(
      ['/agent', '/agents'],
      'agents',
      reasons
    );
    const modes: string[] = [];
    for (const entry of entries) {
      if (!modes.includes(entry.name)) modes.push(entry.name);
    }
    return modes;
  }

  private async fetchNamedEntries(
    paths: string[],
    label: string,
    reasons: string[]
  ): Promise<Array<{ name: string; label: string }>> {
    const data = await this.fetchJsonCandidates(paths, label, reasons);
    const root = asRecord(data);
    const rootItems = root?.items;
    const rootData = root?.data;
    const list = Array.isArray(data)
      ? data
      : Array.isArray(rootItems)
        ? rootItems
        : Array.isArray(rootData)
          ? rootData
          : [];
    const entries: Array<{ name: string; label: string }> = [];
    for (const raw of list) {
      const record = asRecord(raw);
      if (!record) continue;
      const name = firstString(record.name, record.id, record.command);
      if (!name) continue;
      entries.push({
        name,
        label:
          firstString(
            record.description,
            record.title,
            record.label,
            record.name,
            name
          ) ?? name,
      });
    }
    return entries;
  }

  private normalizePart(
    part: Record<string, unknown>,
    sessionRef: string,
    runId: string | null,
    makeId: (kind: string) => string
  ): NormalizedOpenCodeEvent {
    const partType = firstString(part.type) ?? '';
    const providerItemId = firstString(part.id) ?? null;
    const cacheKey = `${sessionRef}:${partType}:${providerItemId ?? 'anonymous'}`;
    switch (partType) {
      case 'text': {
        const fullText = firstString(part.text, part.content) ?? '';
        const delta = firstString(part.delta);
        const content =
          delta !== undefined
            ? delta
            : this.consumePartDelta(cacheKey, fullText);
        if (!content) return emptyEvent();
        return {
          events: [
            {
              eventId: makeId('text'),
              kind: 'text',
              content,
              runId,
              providerItemId,
            },
          ],
        };
      }
      case 'reasoning':
      case 'thinking':
      case 'thought': {
        const fullText = firstString(
          part.text,
          part.reasoning,
          part.content
        ) ?? '';
        const delta = firstString(part.delta, part.reasoningDelta);
        const content =
          delta !== undefined
            ? delta
            : this.consumePartDelta(cacheKey, fullText);
        if (!content) return emptyEvent();
        return {
          events: [
            {
              eventId: makeId('thought'),
              kind: 'thought',
              content,
              runId,
              providerItemId,
            },
          ],
        };
      }
      case 'tool':
      case 'tool_call':
      case 'tool_use': {
        return {
          events: [
            this.buildToolEvent(part, runId, makeId('tool'), providerItemId),
          ],
        };
      }
      case 'patch':
      case 'diff':
      case 'file':
      case 'edit': {
        const event = this.buildDiffEvent(
          part,
          runId,
          makeId('diff'),
          providerItemId
        );
        return event ? { events: [event] } : emptyEvent();
      }
      case 'step-finish':
      case 'step_finish':
      case 'usage': {
        return this.buildUsageEvent(part, runId, makeId('usage'));
      }
      case 'subtask':
      case 'subagent':
      case 'agent': {
        const childSessionId = firstString(
          part.sessionID,
          part.sessionId,
          part.childSessionID
        );
        return {
          events: [
            {
              eventId: makeId('subagent'),
              kind: 'subagent',
              title: firstString(part.name, part.title) ?? 'OpenCode 子会话',
              content: firstString(part.description, part.summary),
              payload: {
                childSessionId: childSessionId ?? null,
                parentSessionId: sessionRef,
              },
              parentId: sessionRef,
              runId,
              providerItemId,
            },
          ],
        };
      }
      case 'compaction':
      case 'summary': {
        const summary = firstString(part.summary, part.text);
        return {
          events: [
            {
              eventId: makeId('status'),
              kind: 'status',
              title: 'OpenCode 上下文压缩',
              content: summary,
              payload: { event: 'compaction', summary: summary ?? null },
              runId,
            },
          ],
        };
      }
      default:
        if (part.tokens || part.usage) {
          return this.buildUsageEvent(part, runId, makeId('usage'));
        }
        return emptyEvent();
    }
  }

  private buildToolEvent(
    props: Record<string, unknown>,
    runId: string | null,
    eventId: string,
    providerItemId?: string | null
  ): AgentEvent {
    const state = asRecord(props.state);
    const input =
      asRecord(props.input) ??
      asRecord(props.arguments) ??
      asRecord(state?.input);
    const tool = firstString(props.tool, props.name, props.title) ?? 'tool';
    return {
      eventId,
      kind: 'tool_call',
      title: tool,
      content: firstString(props.content, props.text, props.description),
      targetPath: firstString(
        input?.filePath,
        input?.path,
        input?.file,
        props.path
      ),
      commandText: firstString(input?.command, props.command),
      payload: { event: 'tool_call', tool, input: input ?? undefined },
      runId,
      providerItemId:
        providerItemId ??
        firstString(props.partID, props.partId) ??
        null,
    };
  }

  private buildDiffEvent(
    props: Record<string, unknown>,
    runId: string | null,
    eventId: string,
    providerItemId?: string | null
  ): AgentEvent | null {
    const metadata = asRecord(props.metadata);
    const diffText = firstString(
      props.diff,
      props.patch,
      props.text,
      metadata?.diff
    );
    const targetPath = firstString(
      props.path,
      props.file,
      props.filename,
      metadata?.filepath,
      metadata?.path
    );
    if (!diffText && !targetPath) return null;
    return {
      eventId,
      kind: 'diff',
      title: '文件变更',
      targetPath,
      diffText,
      payload: { event: 'diff' },
      runId,
      providerItemId: providerItemId ?? null,
    };
  }

  private buildUsageEvent(
    source: Record<string, unknown>,
    runId: string | null,
    eventId: string
  ): NormalizedOpenCodeEvent {
    const info = asRecord(source.info);
    const tokens =
      asRecord(source.tokens) ??
      asRecord(source.usage) ??
      asRecord(info?.tokens);
    const cache = asRecord(tokens?.cache);
    const inputTokens = firstNumber(
      tokens?.input,
      tokens?.inputTokens,
      source.inputTokens,
      tokens?.prompt
    );
    const outputTokens = firstNumber(
      tokens?.output,
      tokens?.outputTokens,
      source.outputTokens,
      tokens?.completion
    );
    const totalTokens =
      firstNumber(tokens?.total, source.totalTokens) ??
      (inputTokens !== undefined || outputTokens !== undefined
        ? (inputTokens ?? 0) + (outputTokens ?? 0)
        : undefined);
    const reasoningTokens = firstNumber(
      tokens?.reasoning,
      source.reasoningTokens
    );
    const cacheReadTokens = firstNumber(
      cache?.read,
      tokens?.cacheRead,
      source.cacheReadTokens
    );
    const cost =
      firstNumber(source.cost) ??
      firstNumber(asRecord(source.cost)?.total) ??
      firstNumber(tokens?.cost);

    // 全部字段都缺失时不产出事件，避免 UI 显示伪造的 0
    if (
      inputTokens === undefined &&
      outputTokens === undefined &&
      totalTokens === undefined &&
      reasoningTokens === undefined &&
      cacheReadTokens === undefined &&
      cost === undefined
    ) {
      return emptyEvent();
    }

    const payload: Record<string, unknown> = { event: 'usage' };
    if (inputTokens !== undefined) payload.inputTokens = inputTokens;
    if (outputTokens !== undefined) payload.outputTokens = outputTokens;
    if (totalTokens !== undefined) payload.totalTokens = totalTokens;
    if (reasoningTokens !== undefined) {
      payload.reasoningTokens = reasoningTokens;
    }
    if (cacheReadTokens !== undefined) {
      payload.cacheReadTokens = cacheReadTokens;
    }
    if (cost !== undefined) payload.cost = cost;
    return {
      events: [
        {
          eventId,
          kind: 'usage',
          title: 'OpenCode 用量',
          payload,
          runId,
        },
      ],
    };
  }

  private buildPermissionOutcome(
    props: Record<string, unknown>,
    payload: Record<string, unknown>,
    sessionRef: string,
    options: SessionOptions,
    runId: string | null,
    makeId: (kind: string) => string
  ): NormalizedOpenCodeEvent {
    const permissionId = firstString(
      props.id,
      props.permissionId,
      props.permissionID,
      props.requestId,
      payload.id
    );
    if (!permissionId) return emptyEvent();
    const metadata =
      asRecord(props.metadata) ?? asRecord(props.resource) ?? {};
    const patterns = Array.isArray(props.patterns)
      ? props.patterns.filter(
          (item): item is string => typeof item === 'string'
        )
      : [];
    const permissionName =
      firstString(props.permission, props.action, props.tool, props.name) ??
      'unknown';
    const targetPath =
      firstString(
        metadata.filepath,
        metadata.path,
        metadata.file,
        props.path,
        patterns[0]
      ) ?? null;
    const diffText =
      firstString(metadata.diff, metadata.patch, props.diff) ?? null;
    const commandText =
      firstString(metadata.command, props.command) ?? null;
    const actionType = mapPermissionActionType(
      permissionName,
      targetPath,
      commandText,
      diffText
    );
    const parsedOptions = normalizeNativeOptions(
      props.options ?? props.permissionOptions ?? props.actions
    );
    const nativeOptions =
      parsedOptions.length > 0
        ? parsedOptions
        : [...DEFAULT_PERMISSION_OPTIONS];
    const request: NativeApprovalRequest = {
      reqId: permissionId,
      workerReqId: `opencode-${permissionId}`,
      actionType,
      targetPath,
      diffText,
      commandText,
      options: nativeOptions,
      scope: resolveApprovalScope(options.cwd, targetPath),
      permissionMode: options.permissionMode,
      matchKey: null,
    };
    const event: AgentEvent = {
      eventId: makeId('approval'),
      kind: 'approval_request',
      title: `OpenCode 权限请求：${permissionName}`,
      targetPath: targetPath ?? undefined,
      diffText: diffText ?? undefined,
      commandText: commandText ?? undefined,
      payload: {
        event: 'permission',
        reqId: permissionId,
        actionType,
        options: nativeOptions,
      },
      runId,
      providerItemId: permissionId,
    };
    return {
      events: [event],
      permission: { permissionId, options: nativeOptions, request },
    };
  }

  private buildErrorEvent(
    source: Record<string, unknown>,
    fallback: Record<string, unknown>,
    runId: string | null,
    eventId: string
  ): AgentEvent {
    const nested = asRecord(source.error) ?? source;
    const content =
      firstString(
        nested.message,
        nested.content,
        fallback.message,
        fallback.content
      ) ?? 'OpenCode 返回错误';
    const code = firstString(nested.code, nested.name);
    return {
      eventId,
      kind: 'error',
      title: code ? `OpenCode 错误：${code}` : 'OpenCode 错误',
      content,
      payload: { event: 'error', code: code ?? null },
      runId,
    };
  }
}

/** 绑定到单个 OpenCode 原生会话的 AgentSession 实现 */
class OpenCodeAgentSession implements AgentSession {
  public readonly runtimeKind = 'opencode-server' as const;
  public readonly implementation = IMPLEMENTATION;

  private readonly pendingPermissions = new Map<
    string,
    OpenCodePermissionPrompt
  >();
  private active: { controller: AbortController; cancelled: boolean } | null =
    null;
  private closed = false;
  /** 已成功写入 OpenCode 会话的 model+variant，避免每轮重复切模型 */
  private lastAppliedModelKey: string | null = null;

  constructor(
    private readonly runtime: OpenCodeServerRuntime,
    public readonly externalRef: string,
    private options: SessionOptions
  ) {}

  /** 会话内切模型/档位：OpenCode 每次 prompt 都带 model，原地更新下一次即生效 */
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

  /** 当前选中的 OpenCode variant（兼容旧 reasoningEffort 字段） */
  private selectedVariant(): string | null {
    const option = this.options.modelOptions?.find(
      (item) => item.id === 'reasoningEffort' || item.id === 'variant'
    );
    if (typeof option?.value === 'string' && option.value.trim()) {
      return option.value.trim();
    }
    const legacy = this.options.reasoningEffort?.trim();
    return legacy || null;
  }

  /** 把 catalog 的 provider/model 拆成 OpenCode Model.Ref 需要的两部分 */
  private modelRefParts(): { providerID: string; id: string } | null {
    const model = this.options.model?.trim();
    if (!model) return null;
    const slash = model.indexOf('/');
    return slash > 0
      ? { providerID: model.slice(0, slash), id: model.slice(slash + 1) }
      : { providerID: 'opencode', id: model };
  }

  /**
   * OpenCode v2 用 Model.Ref.variant 表达思考强度；优先调用 session 切模型接口，
   * 旧 server 没有该接口时静默回退到 prompt body 里的 model/variant。
   */
  private async applyModelVariant(): Promise<void> {
    const ref = this.modelRefParts();
    const variant = this.selectedVariant();
    if (!ref || !variant) return;
    const key = `${ref.providerID}/${ref.id}#${variant}`;
    if (this.lastAppliedModelKey === key) return;
    const body = {
      model: { id: ref.id, providerID: ref.providerID, variant },
    };
    try {
      const response = await this.runtime.requestFirst(
        'POST',
        [
          {
            path: `/api/session/${encodeURIComponent(this.externalRef)}/model`,
            body,
          },
          {
            path: `/session/${encodeURIComponent(this.externalRef)}/model`,
            body,
          },
        ],
        'OPENCODE_MODEL_SWITCH_FAILED',
        { timeoutMs: 8000 }
      );
      await response.body?.cancel().catch(() => undefined);
      if (response.ok) this.lastAppliedModelKey = key;
    } catch {
      // 旧 server 没有切模型接口：继续用 prompt 里的 model/variant 兼容
    }
  }

  public async *send(input: TurnInput): AsyncIterable<AgentEvent> {
    if (this.closed) {
      throw new RuntimeError(
        'OPENCODE_SESSION_CLOSED',
        'OpenCode 会话已关闭，请重新续接或新建'
      );
    }
    if (this.active) {
      throw new RuntimeError(
        'OPENCODE_SESSION_BUSY',
        '该 OpenCode 会话已有任务在运行'
      );
    }
    const controller = new AbortController();
    const state = { controller, cancelled: false };
    this.active = state;
    const requestId = randomUUID();
    let accepted = false;
    const confirmAccepted = async (): Promise<void> => {
      // 每个派发轮次只允许一次性回调；回调异常保持 unknown，不影响本轮事件收尾。
      if (accepted || state.cancelled || controller.signal.aborted) return;
      accepted = true;
      try {
        await input.onAccepted?.();
      } catch {
        // 保持未确认送达，由原派发身份对账补证。
      }
    };
    try {
      await this.applyModelVariant();
      const body = this.buildPromptBody(input, requestId);
      const response = await this.runtime.requestFirst(
        'POST',
        [
          {
            path: `/session/${encodeURIComponent(this.externalRef)}/prompt`,
            body,
          },
          {
            path: `/session/${encodeURIComponent(this.externalRef)}/message`,
            body,
          },
        ],
        'OPENCODE_PROMPT_FAILED',
        {
          signal: controller.signal,
          accept: 'text/event-stream, application/json',
        }
      );
      if (!response.ok) {
        const status = response.status;
        await response.body?.cancel().catch(() => undefined);
        throw new RuntimeError(
          'OPENCODE_PROMPT_FAILED',
          `OpenCode prompt 失败（HTTP ${status}）`
        );
      }
      const contentType = response.headers.get('content-type') ?? '';
      if (contentType.includes('text/event-stream')) {
        if (!response.body) {
          throw new RuntimeError(
            'OPENCODE_PROMPT_FAILED',
            'OpenCode 未返回事件流'
          );
        }
        yield* this.consumeEvents(response.body, input, controller.signal, {
          requestId,
          confirm: confirmAccepted,
        });
      } else {
        const data = (await response
          .json()
          .catch(() => null)) as unknown;
        if (this.runtime.isPromptResultAccepted(data, this.externalRef, requestId)) {
          await confirmAccepted();
        }
        for (const event of this.runtime.normalizePromptResult(
          data,
          this.externalRef,
          input
        )) {
          yield event;
        }
        const feed = await this.runtime.tryOpenSessionEventStream(
          this.externalRef,
          controller.signal
        );
        if (feed) {
          // 通用会话事件流可能混入其他轮次，不作为本次提交的接收证据。
          yield* this.consumeEvents(feed, input, controller.signal);
        }
      }
    } catch (error) {
      if (!state.cancelled && !isAbortError(error)) {
        yield {
          eventId: createEventId('oc-error'),
          kind: 'error',
          content:
            error instanceof RuntimeError
              ? error.message
              : `OpenCode 运行失败：${errorText(error)}`,
          runId: input.runId ?? null,
        };
      }
    } finally {
      if (this.active === state) this.active = null;
    }
    yield {
      eventId: createEventId('oc-done'),
      kind: 'done',
      content: state.cancelled ? '本轮已中断' : '本轮完成',
      runId: input.runId ?? null,
    };
  }

  public async respondApproval(
    reqId: string,
    decision: ApprovalDecisionInput
  ): Promise<void> {
    const pending = this.pendingPermissions.get(reqId);
    if (!pending) {
      throw new RuntimeError(
        'OPENCODE_APPROVAL_NOT_FOUND',
        `未找到 OpenCode 审批请求 ${reqId}，拒绝按已失效处理`
      );
    }
    await this.runtime.replyPermission(
      this.externalRef,
      pending.permissionId,
      pending.options,
      decision
    );
    this.pendingPermissions.delete(reqId);
  }

  /** 取消仅停止当前轮次；会话仍可继续发送下一轮 */
  public async cancel(): Promise<void> {
    const active = this.active;
    if (!active) return;
    active.cancelled = true;
    // 先本地中止，确保挂起审批回调与事件读取立即退出；再通知原生 server
    active.controller.abort();
    try {
      const encoded = encodeURIComponent(this.externalRef);
      const response = await this.runtime.requestFirst(
        'POST',
        [
          { path: `/session/${encoded}/interrupt` },
          { path: `/session/${encoded}/abort` },
        ],
        'OPENCODE_INTERRUPT_FAILED',
        { timeoutMs: 5000 }
      );
      await response.body?.cancel().catch(() => undefined);
    } catch {
      // 原生中断失败时本地已 abort，避免挂死
    }
  }

  public async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const active = this.active;
    if (active) {
      active.cancelled = true;
      active.controller.abort();
    }
    this.pendingPermissions.clear();
    this.runtime.releaseSession(this);
  }

  public async listCapabilities(): Promise<CodeAgentCapabilitiesDto> {
    return this.runtime.listCapabilities({ cwd: this.options.cwd });
  }

  private async *consumeEvents(
    body: OpenCodeSseSource,
    input: TurnInput,
    signal: AbortSignal,
    acceptance?: { requestId: string; confirm: () => Promise<void> }
  ): AsyncGenerator<AgentEvent> {
    for await (const message of parseOpenCodeSse(body)) {
      if (acceptance &&
          this.runtime.isSseAcceptanceMessage(message, this.externalRef, acceptance.requestId)) {
        await acceptance.confirm();
      }
      const outcome = this.runtime.normalizeEventMessage(
        message,
        this.externalRef,
        this.options,
        input
      );
      for (const event of outcome.events) yield event;
      if (outcome.permission) {
        await this.respondToPermission(outcome.permission, input, signal);
      }
      if (outcome.ended) return;
    }
  }

  /** 调用 NBot 审批回调并回传原生选项；取消/缺失/异常一律拒绝 */
  private async respondToPermission(
    permission: OpenCodePermissionPrompt,
    input: TurnInput,
    signal: AbortSignal
  ): Promise<void> {
    this.pendingPermissions.set(permission.request.reqId, permission);
    const decision = await this.awaitApprovalDecision(
      permission,
      input,
      signal
    );
    try {
      await this.runtime.replyPermission(
        this.externalRef,
        permission.permissionId,
        permission.options,
        decision
      );
    } finally {
      this.pendingPermissions.delete(permission.request.reqId);
    }
  }

  /** 等待审批回调；当前轮次取消时以 abort 决议结束，避免挂死 */
  private async awaitApprovalDecision(
    permission: OpenCodePermissionPrompt,
    input: TurnInput,
    signal: AbortSignal
  ): Promise<ApprovalDecisionInput> {
    if (!input.requestApproval) {
      return {
        decision: 'reject',
        feedback: '缺少审批回调，按 fail-closed 拒绝',
      };
    }
    let onAbort: (() => void) | null = null;
    const aborted = new Promise<ApprovalDecisionInput>((resolve) => {
      onAbort = () => {
        resolve({ decision: 'abort', feedback: '本轮已取消，按规定拒绝' });
      };
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });
    try {
      return await Promise.race([
        input.requestApproval(permission.request),
        aborted,
      ]);
    } catch {
      return {
        decision: 'reject',
        feedback: '审批回调失败，按 fail-closed 拒绝',
      };
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort);
    }
  }

  private buildPromptBody(input: TurnInput, requestId: string): Record<string, unknown> {
    const body: Record<string, unknown> = {
      parts: [{ type: 'text', text: input.text }],
      metadata: {
        nbotSessionId: this.options.nbotSessionId,
        workflowSkill: input.workflowSkill,
        nbotRequestId: requestId,
      },
      permissionMode: this.options.permissionMode,
      agent: this.options.permissionMode === 'readonly' ? 'plan' : 'build',
    };
    const ref = this.modelRefParts();
    const variant = this.selectedVariant();
    if (ref) {
      const modelBody =
        ref.providerID === 'opencode'
          ? { modelID: ref.id }
          : { providerID: ref.providerID, modelID: ref.id };
      body.model = variant ? { ...modelBody, variant } : modelBody;
    }
    // v1 prompt 仍接受 reasoningEffort；variant 可能是 none/thinking 等非 effort 值，
    // 只在确实是标准 effort 时附带，避免把非法枚举发给旧通道。
    if (variant && /^(minimal|low|medium|high|xhigh|max|ultra)$/i.test(variant)) {
      body.reasoningEffort = variant;
    }
    if (input.systemContext) body.system = input.systemContext;
    if (input.attachments?.length) {
      body.attachments = input.attachments.map((attachment) => ({
        id: attachment.id,
        name: attachment.name,
        mime: attachment.mime,
        size: attachment.size,
        path: attachment.localPath ?? attachment.remoteRef ?? null,
      }));
    }
    return body;
  }
}
