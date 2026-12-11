/**
 * ACP v1 事件归一（packages/worker）
 * 职责：把 ACP 的 session/update 通知、session/request_permission 与 elicitation/create
 * 映射为统一 AgentEvent；始终保留 toolCallId（providerItemId）、原生 optionId 与题目 ID。
 * 未知 sessionUpdate 降级为 status 载荷，绝不静默吞事件。
 */
import type {
  CodeApprovalActionType,
  CodePermissionMode,
} from '@nbot/shared';
import type {
  AgentEvent,
  NativeApprovalRequest,
  NativeQuestionItem,
  NativeQuestionRequest,
  QuestionAnswerInput,
} from './types.js';
import { createEventId, normalizeAgentEvent } from './eventNormalizer.js';

/** 归一上下文：runId 贯穿一轮，cwd 用于判断工作区内外 */
export interface AcpNormalizeContext {
  runId?: string | null;
  cwd?: string;
  permissionMode?: CodePermissionMode;
  sessionId?: string;
}

type AnyRecord = Record<string, unknown>;

function asRecord(value: unknown): AnyRecord | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as AnyRecord)
    : null;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

/** 从 ACP ContentBlock / 字符串中提取文本（兼容数组形式） */
export function extractAcpText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((item) => extractAcpText(item)).join('');
  }
  const record = asRecord(content);
  if (!record) return '';
  if (typeof record.text === 'string') return record.text;
  return '';
}

/** 提取 toolCall.content 中的 diff 文本（ACP 的 FileEdit/内容差异块） */
function extractDiff(content: unknown): {
  diffText?: string;
  targetPath?: string;
} {
  const items = Array.isArray(content) ? content : [content];
  const parts: string[] = [];
  let targetPath: string | undefined;
  for (const item of items) {
    const record = asRecord(item);
    if (!record || record.type !== 'diff') continue;
    if (typeof record.path === 'string') targetPath = record.path;
    const oldText = typeof record.oldText === 'string' ? record.oldText : '';
    const newText = typeof record.newText === 'string' ? record.newText : '';
    if (!oldText && !newText) continue;
    const label = targetPath ?? 'diff';
    parts.push(`--- ${label}\n+++ ${label}\n- ${oldText}\n+ ${newText}`);
  }
  return {
    diffText: parts.length > 0 ? parts.join('\n') : undefined,
    targetPath,
  };
}

/** 从 toolCall 中推断审批操作类型（优先原生 kind，其次 rawInput 提示） */
function inferActionType(toolCall: AnyRecord | null): CodeApprovalActionType {
  const kind = String(toolCall?.kind ?? '').toLowerCase();
  if (kind === 'delete') return 'file_delete';
  if (kind === 'execute' || kind === 'terminal') return 'terminal_exec';
  const rawInput = asRecord(toolCall?.rawInput);
  if (typeof rawInput?.command === 'string' || typeof rawInput?.cmd === 'string') {
    return 'terminal_exec';
  }
  return 'file_write';
}

function readTargetPath(toolCall: AnyRecord | null): string | undefined {
  const locations = Array.isArray(toolCall?.locations) ? toolCall.locations : [];
  for (const location of locations) {
    const record = asRecord(location);
    if (record && typeof record.path === 'string' && record.path.trim()) {
      return record.path;
    }
  }
  const rawInput = asRecord(toolCall?.rawInput);
  for (const key of ['path', 'file_path', 'filePath', 'targetPath']) {
    const value = rawInput?.[key];
    if (typeof value === 'string' && value.trim()) return value;
  }
  return undefined;
}

function readCommandText(toolCall: AnyRecord | null): string | undefined {
  const rawInput = asRecord(toolCall?.rawInput);
  for (const key of ['command', 'cmd', 'commandText']) {
    const value = rawInput?.[key];
    if (typeof value === 'string' && value.trim()) return value;
  }
  if (String(toolCall?.kind ?? '') === 'execute') {
    return asString(toolCall?.title);
  }
  return undefined;
}

/** 判断路径是否位于工作区内部；无法判断时返回 undefined */
function resolveScope(
  targetPath: string | undefined,
  cwd: string | undefined
): 'inside' | 'outside' | undefined {
  if (!targetPath || !cwd) return undefined;
  // 仅做字符串前缀判断，不解析符号链接；真正的安全边界由执行层 PathGuard 负责
  const normalizedCwd = cwd.replace(/[\\/]+$/, '');
  const normalizedTarget = targetPath.replace(/[\\/]+$/, '');
  return normalizedTarget === normalizedCwd ||
    normalizedTarget.startsWith(`${normalizedCwd}\\`) ||
    normalizedTarget.startsWith(`${normalizedCwd}/`)
    ? 'inside'
    : 'outside';
}

/** 把 tool_call / tool_call_update 映射为 tool_call 或 diff 事件 */
function normalizeToolCall(
  update: AnyRecord,
  context: AcpNormalizeContext
): AgentEvent {
  const nested = asRecord(update.toolCall);
  const toolCall = nested ?? update;
  const toolCallId = String(
    toolCall.toolCallId ?? update.toolCallId ?? ''
  );
  const title = asString(toolCall.title) ?? toolCallId ?? '工具调用';
  const diffInfo = extractDiff(toolCall.content);
  const targetPath = readTargetPath(toolCall) ?? diffInfo.targetPath;
  const commandText = readCommandText(toolCall);
  const diffText = diffInfo.diffText;

  return normalizeAgentEvent(
    {
      eventId: createEventId('acp'),
      kind: diffText ? 'diff' : 'tool_call',
      content: title,
      title,
      targetPath,
      diffText,
      commandText,
      providerItemId: toolCallId || null,
      payload: {
        sessionUpdate: String(update.sessionUpdate ?? 'tool_call'),
        toolCallId,
        status: toolCall.status,
        toolKind: toolCall.kind,
        rawInput: toolCall.rawInput,
        rawOutput: toolCall.rawOutput,
        locations: toolCall.locations,
        content: toolCall.content,
      },
    },
    { runId: context.runId ?? undefined }
  );
}

/**
 * 归一单条 session/update 通知。
 * 返回 null 表示该通知没有可展示内容（例如空文本块）。
 */
export function normalizeAcpSessionUpdate(
  params: Record<string, unknown>,
  context: AcpNormalizeContext = {}
): AgentEvent | null {
  const update = asRecord(params.update) ?? params;
  const sessionUpdate = String(
    update.sessionUpdate ?? params.sessionUpdate ?? ''
  );

  switch (sessionUpdate) {
    case 'agent_message_chunk': {
      const text = extractAcpText(update.content);
      if (!text) return null;
      return normalizeAgentEvent(
        {
          eventId: createEventId('acp'),
          kind: 'text',
          content: text,
          payload: { sessionUpdate },
        },
        { runId: context.runId ?? undefined }
      );
    }
    case 'agent_thought_chunk': {
      const text = extractAcpText(update.content);
      if (!text) return null;
      return normalizeAgentEvent(
        {
          eventId: createEventId('acp'),
          kind: 'thought',
          content: text,
          payload: { sessionUpdate },
        },
        { runId: context.runId ?? undefined }
      );
    }
    case 'tool_call':
    case 'tool_call_update':
      return normalizeToolCall(update, context);
    case 'plan': {
      const entries = Array.isArray(update.entries) ? update.entries : [];
      const rendered = entries
        .map((entry) => {
          const record = asRecord(entry) ?? {};
          return `[${String(record.status ?? 'pending')}] ${String(
            record.content ?? ''
          )}`;
        })
        .join('\n');
      return normalizeAgentEvent(
        {
          eventId: createEventId('acp'),
          kind: 'plan',
          title: '执行计划',
          content: rendered || undefined,
          payload: { sessionUpdate, entries },
        },
        { runId: context.runId ?? undefined }
      );
    }
    case 'usage_update': {
      const used = typeof update.used === 'number' ? update.used : undefined;
      const size = typeof update.size === 'number' ? update.size : undefined;
      return normalizeAgentEvent(
        {
          eventId: createEventId('acp'),
          kind: 'usage',
          // 缺失时保持 undefined，绝不补假 0
          content:
            used !== undefined && size !== undefined
              ? `已用 ${used} / ${size}`
              : undefined,
          payload: { sessionUpdate, used, size },
        },
        { runId: context.runId ?? undefined }
      );
    }
    case 'available_commands_update': {
      const commands = Array.isArray(update.commands) ? update.commands : [];
      return normalizeAgentEvent(
        {
          eventId: createEventId('acp'),
          kind: 'capability_update',
          title: '可用命令更新',
          payload: { sessionUpdate, commands },
        },
        { runId: context.runId ?? undefined }
      );
    }
    case 'current_mode_update': {
      return normalizeAgentEvent(
        {
          eventId: createEventId('acp'),
          kind: 'capability_update',
          title: '模式更新',
          payload: { sessionUpdate, modeId: update.modeId ?? update.currentModeId },
        },
        { runId: context.runId ?? undefined }
      );
    }
    case 'config_option_update': {
      return normalizeAgentEvent(
        {
          eventId: createEventId('acp'),
          kind: 'capability_update',
          title: '配置更新',
          payload: { sessionUpdate, configOptions: update.configOptions },
        },
        { runId: context.runId ?? undefined }
      );
    }
    default: {
      // 未知更新保留原始载荷，供排障与后续协议升级，不伪装成文本
      return normalizeAgentEvent(
        {
          eventId: createEventId('acp'),
          kind: 'status',
          content: sessionUpdate
            ? `未识别的 ACP 更新：${sessionUpdate}`
            : '收到未识别的 ACP 更新',
          payload: {
            update: sessionUpdate || 'unknown',
            params,
          },
        },
        { runId: context.runId ?? undefined }
      );
    }
  }
}

/**
 * 归一 session/request_permission 服务端请求。
 * 保留 provider 原生 optionId/kind/label，并转换为 NativeApprovalRequest。
 */
export function normalizeAcpPermissionRequest(
  params: Record<string, unknown>,
  context: AcpNormalizeContext & { reqId: string }
): { event: AgentEvent; request: NativeApprovalRequest } {
  const toolCall = asRecord(params.toolCall);
  const options = Array.isArray(params.options)
    ? params.options
        .map((option) => {
          const record = asRecord(option);
          if (!record) return null;
          const optionId = String(record.optionId ?? record.id ?? '');
          if (!optionId) return null;
          const kind = String(record.kind ?? 'other');
          return {
            kind,
            label: String(record.name ?? record.label ?? kind),
            optionId,
          };
        })
        .filter(
          (
            option
          ): option is { kind: string; label: string; optionId: string } =>
            option !== null
        )
    : [];

  const actionType = inferActionType(toolCall);
  const targetPath = readTargetPath(toolCall) ?? null;
  const commandText = readCommandText(toolCall) ?? null;
  const diffText = extractDiff(toolCall?.content).diffText ?? null;
  const scope = resolveScope(targetPath ?? undefined, context.cwd);
  const workerReqId = createEventId('apr');
  const reqId = context.reqId;
  const toolCallId = toolCall
    ? String(toolCall.toolCallId ?? '')
    : '';

  const request: NativeApprovalRequest = {
    reqId,
    actionType,
    targetPath,
    diffText,
    commandText,
    options,
    workerReqId,
    toolCallId: toolCallId || null,
    mcpServer: asString(toolCall?.mcpServer) ?? asString(toolCall?.server) ?? null,
    mcpTool: asString(toolCall?.mcpTool) ?? asString(toolCall?.tool) ?? null,
    scope,
    permissionMode: context.permissionMode,
    matchKey: null,
  };

  const event = normalizeAgentEvent(
    {
      eventId: createEventId('acp'),
      kind: 'approval_request',
      title: `需要审批：${actionType}`,
      content:
        commandText ??
        targetPath ??
        (toolCall ? asString(toolCall.title) : undefined) ??
        '外部助手请求敏感操作权限',
      targetPath: targetPath ?? undefined,
      commandText: commandText ?? undefined,
      diffText: diffText ?? undefined,
      providerItemId: toolCallId || null,
      payload: {
        reqId,
        workerReqId,
        actionType,
        options,
        scope,
        permissionMode: context.permissionMode,
        sessionId: context.sessionId,
      },
    },
    { runId: context.runId ?? undefined }
  );

  return { event, request };
}

/** 把 elicitation 的 requestedSchema 转换为 NBot 结构化题目 */
function questionsFromElicitation(
  params: Record<string, unknown>
): NativeQuestionItem[] {
  // 兼容直接携带 questions 数组的实现（部分 bridge / Mock）
  if (Array.isArray(params.questions)) {
    return params.questions
      .map<NativeQuestionItem | null>((item, index) => {
        const record = asRecord(item);
        if (!record) return null;
        const options: NativeQuestionItem['options'] = Array.isArray(record.options)
          ? record.options.flatMap((option) => {
              const opt = asRecord(option);
              if (!opt) return [];
              const id = String(opt.id ?? opt.value ?? '');
              if (!id) return [];
              const item: NativeQuestionItem['options'][number] = {
                id,
                label: String(opt.label ?? opt.name ?? id),
              };
              if (typeof opt.description === 'string') {
                item.description = opt.description;
              }
              return [item];
            })
          : [];
        return {
          id: String(record.id ?? `q${index + 1}`),
          title: String(record.title ?? record.message ?? `问题 ${index + 1}`),
          message:
            typeof record.message === 'string' ? record.message : undefined,
          required: record.required !== false,
          multiple: record.multiple === true,
          allowCustom: record.allowCustom !== false,
          options,
        } satisfies NativeQuestionItem;
      })
      .filter((item): item is NativeQuestionItem => item !== null);
  }

  // 标准 ACP elicitation：requestedSchema.properties
  const schema = asRecord(params.requestedSchema);
  const properties = asRecord(schema?.properties);
  if (properties) {
    const required = Array.isArray(schema?.required)
      ? schema.required.map((item) => String(item))
      : [];
    const items: NativeQuestionItem[] = [];
    for (const [key, value] of Object.entries(properties)) {
      const property = asRecord(value) ?? {};
      const enumValues = Array.isArray(property.enum)
        ? property.enum.map((item) => String(item))
        : [];
      const enumLabels = Array.isArray(property.enumNames)
        ? property.enumNames.map((item) => String(item))
        : [];
      items.push({
        id: key,
        title: String(property.title ?? key),
        message:
          typeof property.description === 'string'
            ? property.description
            : undefined,
        required: required.includes(key),
        multiple: property.type === 'array',
        allowCustom: enumValues.length === 0,
        options: enumValues.map((optionId, index) => ({
          id: optionId,
          label: enumLabels[index] ?? optionId,
        })),
      });
    }
    if (items.length > 0) return items;
  }

  // 什么都没有时给出一个自由文本题，避免提问卡空白
  return [
    {
      id: 'value',
      title: String(params.message ?? params.title ?? '需要补充信息'),
      required: true,
      multiple: false,
      allowCustom: true,
      options: [],
    },
  ];
}

/**
 * 归一 elicitation/create 服务端请求为 question 事件与 NativeQuestionRequest。
 */
export function normalizeAcpElicitationRequest(
  params: Record<string, unknown>,
  context: AcpNormalizeContext & { reqId: string }
): { event: AgentEvent; request: NativeQuestionRequest } {
  const questions = questionsFromElicitation(params);
  const title = String(
    params.title ?? params.message ?? '外部助手需要你补充信息'
  );
  const request: NativeQuestionRequest = {
    reqId: context.reqId,
    title,
    questions,
    responseMode: 'blocking',
  };
  const event = normalizeAgentEvent(
    {
      eventId: createEventId('acp'),
      kind: 'question',
      title,
      content: title,
      payload: {
        reqId: context.reqId,
        title,
        questions,
        responseMode: 'blocking',
        sessionId: context.sessionId,
        rawElicitation: params,
      },
    },
    { runId: context.runId ?? undefined }
  );
  return { event, request };
}

/**
 * 把 NBot 回答转换为 ACP elicitation 的 accept.content。
 * 选项 ID 原样回传（schema enum 值即选项 ID），自定义文本直接作为字段值。
 */
export function buildAcpElicitationResponse(
  answer: QuestionAnswerInput,
  questions: NativeQuestionItem[]
): { action: 'accept'; content: Record<string, unknown> } {
  const content: Record<string, unknown> = {};
  for (const question of questions) {
    const item = answer.answers.find(
      (entry) => entry.questionId === question.id
    );
    if (!item) continue;
    if (question.multiple) {
      if (Array.isArray(item.optionIds) && item.optionIds.length > 0) {
        content[question.id] = item.optionIds;
      } else if (typeof item.text === 'string' && item.text.trim()) {
        content[question.id] = [item.text];
      }
      continue;
    }
    if (Array.isArray(item.optionIds) && item.optionIds.length > 0) {
      content[question.id] = item.optionIds[0];
    } else if (typeof item.text === 'string' && item.text.trim()) {
      content[question.id] = item.text;
    }
  }
  return { action: 'accept', content };
}

/** 判断 elicited 的回答是否覆盖了全部必填项（未覆盖时按取消处理更安全） */
export function hasRequiredElicitationAnswers(
  answer: QuestionAnswerInput,
  questions: NativeQuestionItem[]
): boolean {
  return questions
    .filter((question) => question.required)
    .every((question) => {
      const item = answer.answers.find(
        (entry) => entry.questionId === question.id
      );
      if (!item) return false;
      const hasOption =
        Array.isArray(item.optionIds) && item.optionIds.length > 0;
      const hasText = typeof item.text === 'string' && item.text.trim().length > 0;
      return hasOption || hasText;
    });
}
