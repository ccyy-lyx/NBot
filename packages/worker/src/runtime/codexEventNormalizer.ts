/**
 * Codex app-server 原生事件归一（packages/worker）
 * 职责：把 item/*、turn/*、usage、子代理/子线程等通知映射为统一 AgentEvent；
 * 保留 item.id 作为 providerItemId、子线程父线程作为 parentId，未知通知降级为 status 不吞掉。
 */
import type { CodeToolMeta } from '@nbot/shared';
import type { AgentEvent, AgentEventKind } from './types.js';
import { createEventId, normalizeAgentEvent } from './eventNormalizer.js';

export interface CodexNormalizeContext {
  runId?: string | null;
  /** 当前主线程 ID；子线程/子代理事件用它补 parentId */
  parentId?: string | null;
}

export interface CodexNotificationInput {
  method: string;
  params?: Record<string, unknown> | null;
  runId?: string | null;
  parentId?: string | null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null;
}

/** provider 的 item id 可能是数字，统一转字符串以保留原始标识 */
function asId(value: unknown): string | null {
  if (typeof value === 'string' && value.trim()) return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

/** 兼容字符串、内容块数组与 { text } 对象三种文本形态 */
function asText(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    const parts = value
      .map((entry) => {
        if (typeof entry === 'string') return entry;
        const record = asRecord(entry);
        return (
          asString(record?.text) ??
          asString(record?.content) ??
          asString(record?.summary) ??
          ''
        );
      })
      .filter(Boolean);
    return parts.length ? parts.join('') : null;
  }
  const record = asRecord(value);
  if (record) {
    return (
      asString(record.text) ??
      asString(record.content) ??
      asString(record.summary) ??
      asString(record.message)
    );
  }
  return null;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function pickNumber(
  record: Record<string, unknown> | null,
  keys: string[]
): number | undefined {
  if (!record) return undefined;
  for (const key of keys) {
    const value = asNumber(record[key]);
    if (value !== undefined) return value;
  }
  return undefined;
}

/** 命令既可能是字符串，也可能是 argv 数组或对象 */
function asCommand(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    const parts = value
      .map((part) => (typeof part === 'string' ? part : String(part ?? '')))
      .filter(Boolean);
    return parts.length ? parts.join(' ') : null;
  }
  const record = asRecord(value);
  if (record) {
    if (Array.isArray(record.argv)) return asCommand(record.argv);
    if (typeof record.command === 'string') return record.command;
  }
  return null;
}

function pickThreadId(params: Record<string, unknown>): string | null {
  const thread = asRecord(params.thread);
  return (
    asString(params.threadId) ??
    asString(params.thread_id) ??
    asString(thread?.id) ??
    asString(params.sessionId) ??
    null
  );
}

function pickParentThreadId(params: Record<string, unknown>): string | null {
  const thread = asRecord(params.thread);
  return (
    asString(params.parentThreadId) ??
    asString(params.parent_thread_id) ??
    asString(params.parentId) ??
    asString(thread?.parentThreadId) ??
    asString(thread?.parent_thread_id) ??
    null
  );
}

function isSubagentMethod(method: string): boolean {
  return /subagent|child[_-]?thread|collab|agent[_-]?(started|completed|spawn)/i.test(
    method
  );
}

function normalizePlanEntries(value: unknown): Array<Record<string, unknown>> {
  const record = asRecord(value);
  const raw = Array.isArray(value)
    ? value
    : Array.isArray(record?.entries)
      ? record.entries
      : Array.isArray(record?.steps)
        ? record.steps
        : Array.isArray(record?.items)
          ? record.items
          : [];
  return raw.map((entry, index) => {
    if (typeof entry === 'string') {
      return { id: `step-${index + 1}`, content: entry };
    }
    const row = asRecord(entry) ?? {};
    const content =
      asString(row.content) ??
      asString(row.text) ??
      asString(row.title) ??
      asString(row.step) ??
      '';
    return {
      id: String(row.id ?? row.step ?? row.key ?? `step-${index + 1}`),
      content,
      status: asString(row.status) ?? undefined,
    };
  });
}

const ARG_PREVIEW_LIMIT = 2048;
const RESULT_PREVIEW_LIMIT = 4096;

/** 工具预览统一脱敏：常见 Bearer / sk- / ghp_ / AKIA 与 key=value 形态 */
function redactSensitiveText(text: string): string {
  return text
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[redacted]')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, 'sk-[redacted]')
    .replace(/\bghp_[A-Za-z0-9]{8,}\b/g, 'ghp_[redacted]')
    .replace(/\bAKIA[0-9A-Z]{12,}\b/g, 'AKIA[redacted]')
    .replace(
      /((?:api[_-]?key|token|secret|password)\s*[:=]\s*)[^\s,;]+/gi,
      '$1[redacted]'
    );
}

/** 把任意参数/结果转成可读预览，统一脱敏并截断 */
function makeToolPreview(
  value: unknown,
  limit: number
): { text?: string; truncated: boolean } {
  if (value === undefined || value === null || value === '') {
    return { truncated: false };
  }
  let raw: string;
  if (typeof value === 'string') {
    raw = value;
  } else {
    try {
      raw = JSON.stringify(value);
    } catch {
      raw = String(value);
    }
  }
  const redacted = redactSensitiveText(raw);
  if (redacted.length <= limit) {
    return { text: redacted, truncated: false };
  }
  return { text: `${redacted.slice(0, limit)}…[已截断]`, truncated: true };
}

function toolKindFromItemType(itemType: string): CodeToolMeta['kind'] {
  if (
    itemType.includes('commandexecution') ||
    itemType.includes('command') ||
    itemType.includes('shellexecution') ||
    itemType.includes('terminal')
  ) {
    return 'command';
  }
  if (
    itemType.includes('filechange') ||
    itemType.includes('file_change') ||
    itemType.includes('patch') ||
    itemType.includes('diff')
  ) {
    return 'file';
  }
  if (itemType.includes('mcp')) return 'mcp';
  if (itemType.includes('websearch') || itemType.includes('search')) return 'search';
  if (itemType.includes('subagent') || itemType.includes('collab') || itemType === 'agent') {
    return 'subagent';
  }
  return 'other';
}

function toolStatusFromItem(
  status: string | null,
  phase: 'started' | 'completed' | 'updated'
): CodeToolMeta['status'] {
  const normalized = (status ?? '').toLowerCase();
  if (normalized === 'in_progress' || normalized === 'running') return 'running';
  if (normalized === 'success' || normalized === 'completed' || normalized === 'finished') {
    return 'completed';
  }
  if (normalized === 'error' || normalized === 'failed') return 'failed';
  if (normalized === 'canceled' || normalized === 'cancelled' || normalized === 'aborted') {
    return 'cancelled';
  }
  if (phase === 'started') return 'running';
  if (phase === 'completed') return 'completed';
  return undefined;
}

/** 从 Codex item 提取工具元数据；缺失字段不伪造 0，只保留真实值 */
function buildToolMeta(params: {
  item: Record<string, unknown>;
  itemType: string;
  phase: 'started' | 'completed' | 'updated';
  status: string | null;
  text: string | null;
  commandText: string | null;
  diffText: string | null;
}): CodeToolMeta {
  const { item, itemType, phase, status, text, commandText, diffText } = params;
  const kind = toolKindFromItemType(itemType);
  const annotations = asRecord(item.annotations);
  const args = makeToolPreview(
    item.arguments ?? item.input ?? item.params ?? item.args,
    ARG_PREVIEW_LIMIT
  );
  const result = makeToolPreview(
    item.result ??
      item.output ??
      item.aggregatedOutput ??
      (kind === 'file' ? diffText : undefined) ??
      text,
    RESULT_PREVIEW_LIMIT
  );
  const server =
    asString(item.server) ?? asString(item.serverName) ?? asString(item.mcpServer) ?? undefined;
  const name =
    asString(item.tool) ??
    asString(item.toolName) ??
    asString(item.name) ??
    (kind === 'command' ? commandText?.split(/\r?\n/)[0]?.slice(0, 120) : undefined) ??
    (kind === 'search' ? asString(item.query) ?? undefined : undefined);
  const readOnly =
    item.readOnlyHint === true ||
    item.readOnly === true ||
    annotations?.readOnlyHint === true;
  const destructive =
    item.destructiveHint === true ||
    item.destructive === true ||
    annotations?.destructiveHint === true;
  const risk =
    readOnly ? 'read' : destructive ? 'write' : kind === 'mcp' ? 'unknown' : undefined;

  const tool: CodeToolMeta = { kind };
  if (server) tool.server = server;
  if (name) tool.name = name;
  const normalizedStatus = toolStatusFromItem(status, phase);
  if (normalizedStatus) tool.status = normalizedStatus;
  const duration = pickNumber(item, ['durationMs', 'duration_ms', 'duration']);
  if (duration !== undefined && duration >= 0) tool.durationMs = duration;
  if (risk) tool.risk = risk;
  if (args.text) tool.argumentsPreview = args.text;
  if (result.text) tool.resultPreview = result.text;
  if (args.truncated || result.truncated) tool.truncated = true;
  return tool;
}


function makeEvent(
  raw: Partial<AgentEvent> & { kind: AgentEventKind },
  context: CodexNormalizeContext
): AgentEvent {
  return normalizeAgentEvent(raw, {
    runId: context.runId ?? undefined,
    providerItemId: raw.providerItemId ?? undefined,
    parentId: raw.parentId ?? undefined,
  });
}

/** 归一 item/*：按 item.type 映射文本、思考、工具、diff、计划与子代理 */
function normalizeItemEvent(
  method: string,
  params: Record<string, unknown>,
  context: CodexNormalizeContext
): AgentEvent {
  const item = asRecord(params.item) ?? asRecord(params.message) ?? asRecord(params.toolCall) ?? {};
  const itemId =
    asId(item.id) ??
    asId(item.itemId) ??
    asId(item.item_id) ??
    asId(params.itemId) ??
    null;
  const phase = method.includes('started')
    ? 'started'
    : method.includes('completed')
      ? 'completed'
      : 'updated';
  const itemType = (
    asString(item.type) ??
    asString(item.itemType) ??
    asString(item.kind) ??
    ''
  ).toLowerCase();
  const status = asString(item.status);
  const threadId = pickThreadId(params);
  const explicitParent = pickParentThreadId(params);
  const childThread =
    threadId !== null &&
    context.parentId !== null &&
    context.parentId !== undefined &&
    threadId !== context.parentId;
  const subagentItem =
    itemType.includes('subagent') ||
    itemType.includes('collab') ||
    itemType === 'agent';
  const parentId =
    explicitParent ??
    (childThread || subagentItem ? (context.parentId ?? null) : null);
  const payload: Record<string, unknown> = {
    phase,
    itemType: itemType || 'unknown',
    itemId,
    status,
    threadId,
  };

  const text = asText(item.text ?? item.content ?? item.message);
  const title =
    asString(item.title) ??
    asString(item.name) ??
    asString(item.tool) ??
    asString(item.query) ??
    null;

  let kind: AgentEventKind = 'tool_call';
  let content: string | undefined;
  let targetPath: string | null = null;
  let diffText: string | null = null;
  let commandText: string | null = null;
  let eventTitle: string | undefined = title ?? undefined;

  if (itemType.includes('usermessage')) {
    // Codex 会把本轮用户输入（含 NBot 注入的工作流全文）作为 item 回传；
    // 它不是助手正文，必须降级为内部 status，避免把注入内容显示进会话。
    kind = 'status';
    content = undefined;
    payload.suppressed = true;
    eventTitle = undefined;
  } else if (
    itemType.includes('agentmessage') ||
    itemType === 'message' ||
    itemType.includes('assistant')
  ) {
    kind = 'text';
    content = text ?? undefined;
    eventTitle = title ?? undefined;
  } else if (itemType.includes('reasoning') || itemType.includes('thought')) {
    kind = 'thought';
    content = text ?? undefined;
  } else if (
    itemType.includes('commandexecution') ||
    itemType.includes('command') ||
    itemType.includes('shellexecution') ||
    itemType.includes('terminal')
  ) {
    kind = 'tool_call';
    commandText = asCommand(
      item.command ?? item.commandLine ?? item.commandText ?? params.command
    );
    content =
      asString(item.aggregatedOutput) ??
      asString(item.output) ??
      commandText ??
      text ??
      undefined;
    eventTitle = title ?? commandText?.slice(0, 120) ?? '命令执行';
    payload.status = status ?? (phase === 'completed' ? 'completed' : 'running');
  } else if (
    itemType.includes('filechange') ||
    itemType.includes('file_change') ||
    itemType.includes('patch') ||
    itemType.includes('diff')
  ) {
    kind = 'diff';
    const changes = Array.isArray(item.changes) ? item.changes : [];
    const firstChange = asRecord(changes[0]);
    diffText = asText(item.diff) ?? asText(firstChange?.diff);
    targetPath =
      asString(item.path) ??
      asString(firstChange?.path) ??
      asString(params.path) ??
      null;
    content = text ?? diffText ?? undefined;
    eventTitle = title ?? '文件变更';
  } else if (itemType.includes('plan') || itemType.includes('todo')) {
    kind = 'plan';
    const entries = normalizePlanEntries(
      item.plan ?? item.entries ?? item.items ?? item.steps ?? item.todos ?? item
    );
    payload.entries = entries;
    content =
      entries
        .map((entry) => String(entry.content ?? ''))
        .filter(Boolean)
        .join('\n') || text || undefined;
    eventTitle = title ?? '计划更新';
  } else if (subagentItem) {
    kind = 'subagent';
    content = text ?? title ?? undefined;
    payload.status = status ?? (phase === 'completed' ? 'finished' : 'started');
    payload.parentThreadId = context.parentId ?? null;
    eventTitle = title ?? '子代理';
  } else if (
    itemType.includes('tool') ||
    itemType.includes('function') ||
    itemType.includes('mcp') ||
    itemType.includes('websearch') ||
    itemType.includes('search')
  ) {
    kind = 'tool_call';
    content = text ?? title ?? undefined;
    payload.status = status ?? phase;
  } else {
    // 未知 item 类型：保留为 tool_call 诊断事件，避免吞掉 provider 新能力
    kind = text ? 'text' : 'tool_call';
    content = text ?? title ?? undefined;
    payload.status = status ?? phase;
  }

  // 工具/diff/子代理事件附统一元数据；text/thought/plan/status 不带
  if (kind === 'tool_call' || kind === 'diff' || kind === 'subagent') {
    const tool = buildToolMeta({
      item,
      itemType,
      phase,
      status,
      text,
      commandText,
      diffText,
    });
    payload.tool = tool;
    if (tool.status) payload.status = tool.status;
  }

  return makeEvent(
    {
      eventId: createEventId('codex'),
      kind,
      content,
      title: eventTitle,
      targetPath: targetPath ?? undefined,
      diffText: diffText ?? undefined,
      commandText: commandText ?? undefined,
      payload,
      providerItemId: itemId,
      parentId,
    },
    context
  );
}

function normalizeUsageEvent(
  method: string,
  params: Record<string, unknown>,
  context: CodexNormalizeContext
): AgentEvent {
  const usageRoot =
    asRecord(params.usage) ??
    asRecord(params.tokenUsage) ??
    asRecord(params.token_usage) ??
    asRecord(params.totalUsage) ??
    asRecord(params.total_usage) ??
    asRecord(params);
  // 真实 Codex 常用 tokenUsage.total / .last 嵌套结构，优先取累计值
  const usage =
    asRecord(usageRoot?.total) ??
    asRecord(usageRoot?.totalUsage) ??
    asRecord(usageRoot?.total_usage) ??
    usageRoot;
  const inputTokens = pickNumber(usage, [
    'inputTokens',
    'input_tokens',
    'promptTokens',
    'prompt_tokens',
  ]);
  const outputTokens = pickNumber(usage, [
    'outputTokens',
    'output_tokens',
    'completionTokens',
    'completion_tokens',
  ]);
  const totalTokens =
    pickNumber(usage, ['totalTokens', 'total_tokens']) ??
    (inputTokens !== undefined || outputTokens !== undefined
      ? (inputTokens ?? 0) + (outputTokens ?? 0)
      : undefined);
  const summary =
    inputTokens !== undefined || outputTokens !== undefined
      ? `tokens: ${inputTokens ?? 0}/${outputTokens ?? 0}`
      : 'token 用量更新';

  return makeEvent(
    {
      eventId: createEventId('codex'),
      kind: 'usage',
      content: summary,
      title: 'Token 用量',
      payload: {
        method,
        inputTokens,
        outputTokens,
        totalTokens,
        raw: usage,
      },
      providerItemId: null,
      parentId: null,
    },
    context
  );
}

function normalizeTurnEvent(
  method: string,
  params: Record<string, unknown>,
  context: CodexNormalizeContext
): AgentEvent {
  const turn = asRecord(params.turn);
  const threadId = pickThreadId(params);
  const turnId =
    asString(params.turnId) ??
    asString(params.turn_id) ??
    asString(turn?.id) ??
    null;

  if (method.includes('plan/updated') || method.includes('plan_updated')) {
    const entries = normalizePlanEntries(
      params.plan ?? params.entries ?? params.steps ?? turn?.plan ?? turn?.steps
    );
    return makeEvent(
      {
        eventId: createEventId('codex'),
        kind: 'plan',
        content:
          entries
            .map((entry) => String(entry.content ?? ''))
            .filter(Boolean)
            .join('\n') || asText(params.summary) || undefined,
        title: '计划更新',
        payload: { method, threadId, turnId, entries },
      },
      context
    );
  }

  if (method.includes('diff/updated') || method.includes('diff_updated')) {
    const diffText =
      asText(params.diff) ?? asText(params.diffText) ?? asText(params.unifiedDiff);
    return makeEvent(
      {
        eventId: createEventId('codex'),
        kind: 'diff',
        content: diffText ?? undefined,
        title: 'Turn Diff',
        diffText: diffText ?? undefined,
        targetPath: asString(params.path) ?? undefined,
        payload: { method, threadId, turnId },
      },
      context
    );
  }

  if (method.includes('started')) {
    return makeEvent(
      {
        eventId: createEventId('codex'),
        kind: 'status',
        content: 'Turn 开始',
        title: 'Turn 开始',
        payload: { method, threadId, turnId, status: asString(turn?.status) },
      },
      context
    );
  }

  // turn/completed 与 turn/failed 等统一收尾为 done，内容由运行时用最终文本补齐
  const stopReason =
    asString(params.stopReason) ??
    asString(params.stop_reason) ??
    asString(turn?.status) ??
    (method.includes('failed') ? 'failed' : 'completed');
  const summary =
    asText(params.summary) ??
    asText(params.text) ??
    asText(turn?.summary) ??
    asText(turn?.text);
  return makeEvent(
    {
      eventId: createEventId('codex'),
      kind: method.includes('error') || method.includes('failed') ? 'error' : 'done',
      content: summary ?? undefined,
      title: 'Turn 结束',
      payload: {
        method,
        threadId,
        turnId,
        stopReason,
        usage: params.usage ?? turn?.usage,
      },
    },
    context
  );
}

/**
 * 归一单条 Codex app-server 通知。
 * 同时支持位置参数与对象入参，便于运行时与单测复用。
 */
export function normalizeCodexNotification(
  method: string,
  params?: Record<string, unknown> | null,
  context?: CodexNormalizeContext
): AgentEvent;
export function normalizeCodexNotification(
  input: CodexNotificationInput
): AgentEvent;
export function normalizeCodexNotification(
  methodOrInput: string | CodexNotificationInput,
  params?: Record<string, unknown> | null,
  context?: CodexNormalizeContext
): AgentEvent {
  const input =
    typeof methodOrInput === 'string'
      ? {
          method: methodOrInput,
          params: params ?? {},
          runId: context?.runId,
          parentId: context?.parentId,
        }
      : methodOrInput;
  const method = input.method;
  const p = input.params ?? {};
  const ctx: CodexNormalizeContext = {
    runId: input.runId ?? null,
    parentId: input.parentId ?? null,
  };
  const threadId = pickThreadId(p);
  const childThread =
    threadId !== null &&
    ctx.parentId !== null &&
    ctx.parentId !== undefined &&
    threadId !== ctx.parentId;
  const explicitParent = pickParentThreadId(p);
  const parentId =
    explicitParent ??
    (childThread || isSubagentMethod(method) ? (ctx.parentId ?? null) : null);
  const item = asRecord(p.item) ?? asRecord(p.message) ?? asRecord(p.toolCall);
  const itemId =
    asId(item?.id) ??
    asId(item?.itemId) ??
    asId(item?.item_id) ??
    asId(p.itemId) ??
    null;

  // token/usage 通知优先识别，避免被通用 item 规则吞掉
  if (/usage|token_?usage/i.test(method)) {
    return normalizeUsageEvent(method, p, ctx);
  }

  if (method.startsWith('turn/') || method.startsWith('turn_')) {
    return normalizeTurnEvent(method, p, ctx);
  }

  if (method.startsWith('item/') || method.startsWith('item_')) {
    return normalizeItemEvent(method, p, {
      runId: ctx.runId ?? null,
      parentId: parentId ?? null,
    });
  }

  if (isSubagentMethod(method) || method.startsWith('thread/') || method.startsWith('thread_')) {
    const subagent = isSubagentMethod(method) || explicitParent !== null;
    if (subagent) {
      const statusRaw =
        asString(p.status) ??
        (method.includes('completed') || method.includes('finished')
          ? 'finished'
          : 'started');
      return makeEvent(
        {
          eventId: createEventId('codex'),
          kind: 'subagent',
          content:
            asText(p.title) ??
            asText(p.name) ??
            asText(p.prompt) ??
            asText(item?.title) ??
            undefined,
          title: '子代理',
          payload: {
            method,
            threadId,
            parentThreadId: parentId,
            status: statusRaw,
          },
          providerItemId: itemId ?? threadId,
          parentId,
        },
        ctx
      );
    }
    return makeEvent(
      {
        eventId: createEventId('codex'),
        kind: 'status',
        content: `线程事件：${method}`,
        title: method,
        payload: { method, threadId, parentId },
      },
      ctx
    );
  }

  // 未知通知：降级为 status 并完整保留 payload，绝不静默吞掉
  return makeEvent(
    {
      eventId: createEventId('codex'),
      kind: 'status',
      content: `未识别 Codex 通知：${method}`,
      title: method,
      payload: { method, params: p, threadId, parentId },
      providerItemId: itemId,
      parentId,
    },
    ctx
  );
}
