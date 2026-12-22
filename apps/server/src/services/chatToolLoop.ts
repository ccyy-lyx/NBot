/**
 * B1-4 S5：Chat 有限轮次工具循环（apps/server）
 * 职责：按当前用户可见的只读 MCP 工具构建目录，串行执行工具调用，
 * 落库审计并把 running/result 事件交给调用方广播；最多 3 轮、8 次调用。
 */
import {
  redactSensitiveText,
  type ChatToolCallInfo,
  type ChatToolCallStatus,
  type ChatUsagePurpose,
} from '@nbot/shared';
import type { DbContext } from '../db/index.js';
import {
  getChatMcpServerExecutionConfig,
  listChatMcpServers,
  assertMcpUrlAllowed,
} from './chatMcpServers.js';
import {
  callMcpTool,
  McpHttpStatusError,
  openMcpHttpSession,
  type McpHttpSession,
} from './mcpClient.js';
import {
  streamLlmReply,
  type LlmMessage,
  type LlmToolDefinition,
  type ResolvedModelTarget,
  type StreamLlmResult,
} from './llmClient.js';

const MAX_TOOL_ROUNDS = 3;
const MAX_TOOL_CALLS = 8;
const MAX_CATALOG_TOOLS = 20;
const TOOL_TOTAL_TIMEOUT_MS = 60_000;
const RESULT_MAX_CHARS = 8000;
const PREVIEW_MAX_CHARS = 4000;
const ARGS_PREVIEW_MAX_CHARS = 2000;

export interface ChatToolCatalogEntry {
  definition: LlmToolDefinition;
  serverId: string;
  serverName: string;
  toolName: string;
}

export interface ChatToolCatalog {
  definitions: LlmToolDefinition[];
  byName: Map<string, ChatToolCatalogEntry>;
}

/** 只把启用、当前用户可见、只读且在白名单内的工具交给模型 */
export async function buildChatToolCatalog(
  db: DbContext,
  role: 'owner' | 'family',
  scope: 'dm' | 'group' = 'dm'
): Promise<ChatToolCatalog> {
  const servers = await listChatMcpServers(db);
  const definitions: LlmToolDefinition[] = [];
  const byName = new Map<string, ChatToolCatalogEntry>();

  outer: for (const server of servers) {
    if (!server.enabled) continue;
    // 群聊只允许共享工具；主人专属 MCP 绝不进入群聊
    if (scope === 'group' && server.ownerOnly) continue;
    if (scope === 'dm' && role !== 'owner' && server.ownerOnly) continue;
    const allowed = new Set(server.allowedTools);
    for (const tool of server.tools) {
      if (!tool.readOnly) continue;
      if (allowed.size > 0 && !allowed.has(tool.name)) continue;
      if (definitions.length >= MAX_CATALOG_TOOLS) break outer;
      const wireName = `mcp_${definitions.length + 1}`;
      const definition: LlmToolDefinition = {
        name: wireName,
        description: `[${server.name}] ${tool.description || tool.name}`,
        parameters: tool.inputSchema,
      };
      definitions.push(definition);
      byName.set(wireName, {
        definition,
        serverId: server.id,
        serverName: server.name,
        toolName: tool.name,
      });
    }
  }

  return { definitions, byName };
}

export interface ChatToolEvent {
  type: 'chat.tool_call' | 'chat.tool_result';
  payload: ChatToolCallInfo;
}

export interface RunChatToolLoopOptions {
  db: DbContext;
  masterKey?: string;
  role: 'owner' | 'family';
  /** 单聊或群聊；群聊只组装共享工具 */
  scope?: 'dm' | 'group';
  conversationId: string;
  target: ResolvedModelTarget;
  /** 已包含 system / history / 本轮用户消息 */
  messages: LlmMessage[];
  signal?: AbortSignal;
  /** PDF 轮只允许一次文字回答，即便模型回传工具请求也直接丢弃。 */
  toolsDisabled?: boolean;
  onDelta?: (delta: string) => void;
  onToolEvent?: (event: ChatToolEvent) => void;
  usageContext: {
    userId?: string | null;
    conversationId?: string | null;
    botId?: string | null;
    purpose: ChatUsagePurpose;
  };
}

export interface ChatToolLoopResult {
  text: string;
  aborted: boolean;
  toolCalls: ChatToolCallInfo[];
}

function safeParseArguments(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** MCP tools/call 的 content 数组拍平成文本；其它结构退回 JSON */
function mcpResultToText(result: unknown): string {
  if (result && typeof result === 'object') {
    const content = (result as { content?: unknown }).content;
    if (Array.isArray(content)) {
      const parts = content.map((item) => {
        if (!item || typeof item !== 'object') return '[content]';
        const row = item as { type?: unknown; text?: unknown };
        return row.type === 'text' && typeof row.text === 'string'
          ? row.text
          : `[${typeof row.type === 'string' ? row.type : 'content'}]`;
      });
      return parts.join('\n');
    }
  }
  try {
    return JSON.stringify(result);
  } catch {
    return String(result);
  }
}

/** R3：按当前 MCP 配置令牌原值做精确擦除，防止无前缀令牌被上游回显 */
export function scrubRuntimeSecrets(text: string, secrets: Array<string | undefined>): string {
  let output = redactSensitiveText(text);
  for (const secret of secrets) {
    const value = secret?.trim();
    if (!value || value.length < 4) continue;
    output = output.split(value).join('[REDACTED]');
  }
  return output;
}

function errorText(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return redactSensitiveText(raw).slice(0, 500);
}

/** E-B03：外部工具错误只返回通俗中文，技术诊断仅进受限日志 */
function mcpPublicError(error: unknown, timedOut: boolean): string {
  if (timedOut) return '工具响应超时，请稍后重试。';
  if (error instanceof McpHttpStatusError) {
    return '外部工具服务暂时不可用，请稍后重试。';
  }
  const message = error instanceof Error ? error.message : String(error);
  if (/MCP 错误|JSON-RPC/i.test(message)) {
    return '外部工具返回错误，未获取到结果。';
  }
  if (/SSE|JSON|解析|响应/i.test(message)) {
    return '外部工具响应格式异常，请稍后重试。';
  }
  if (/abort|cancel|取消/i.test(message)) return '工具调用已取消。';
  return '工具调用失败，请稍后重试。';
}

function isTimeoutError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const name = (error as { name?: unknown }).name;
  return name === 'TimeoutError' || name === 'AbortError';
}

/** 保守识别「上游不支持 tools/tool_choice」：只在明确 400 + 工具关键字时降级重试 */
function isToolProtocolUnsupported(error: unknown): boolean {
  const message =
    error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
  if (!message.includes('http 400')) return false;
  return (
    message.includes('tool_choice') ||
    message.includes('tool choice') ||
    message.includes('tools') ||
    message.includes('function calling')
  );
}

/** 合并调用方中止信号与工具窗口截止信号；任一触发即中止 */
function combineAbortSignals(
  signals: Array<AbortSignal | undefined>
): AbortSignal | undefined {
  const active = signals.filter(
    (signal): signal is AbortSignal => Boolean(signal)
  );
  if (active.length === 0) return undefined;
  if (active.length === 1) return active[0];
  const controller = new AbortController();
  for (const signal of active) {
    if (signal.aborted) {
      controller.abort();
      break;
    }
    signal.addEventListener('abort', () => controller.abort(), { once: true });
  }
  return controller.signal;
}

async function insertRunningToolCall(
  db: DbContext,
  params: {
    conversationId: string;
    serverId: string | null;
    serverName: string;
    toolName: string;
    argsJson: string;
  }
): Promise<string> {
  try {
    const rows = await db.query<{ id: string }>(
      `INSERT INTO chat_tool_calls
         (conversation_id, server_id, server_name, tool_name,
          arguments_preview, status)
       VALUES ($1, $2, $3, $4, $5::jsonb, 'running')
       RETURNING id`,
      [
        params.conversationId,
        params.serverId,
        params.serverName.slice(0, 80),
        params.toolName.slice(0, 200),
        JSON.stringify({
          text: redactSensitiveText(params.argsJson).slice(
            0,
            ARGS_PREVIEW_MAX_CHARS
          ),
        }),
      ]
    );
    return rows[0]!.id;
  } catch (error) {
    // 服务器在本轮开始后被删除时，保留调用审计但断开外键
    if (
      (error as { code?: string }).code === '23503' &&
      params.serverId !== null
    ) {
      return insertRunningToolCall(db, { ...params, serverId: null });
    }
    throw error;
  }
}

async function finishToolCall(
  db: DbContext,
  callId: string,
  params: {
    status: ChatToolCallStatus;
    resultText: string;
    errorCode?: string;
    durationMs: number;
  }
): Promise<void> {
  await db.query(
    `UPDATE chat_tool_calls
     SET status = $2, result_preview = $3, error_code = $4, duration_ms = $5
     WHERE id = $1`,
    [
      callId,
      params.status,
      redactSensitiveText(params.resultText).slice(0, PREVIEW_MAX_CHARS),
      params.errorCode ?? null,
      params.durationMs,
    ]
  );
}

/** 助手消息保存后回填 message_id，供刷新后按消息还原工具卡 */
export async function attachChatToolCallsToMessage(
  db: DbContext,
  callIds: string[],
  messageId: string
): Promise<void> {
  for (const callId of callIds) {
    await db.query(
      `UPDATE chat_tool_calls SET message_id = $2 WHERE id = $1`,
      [callId, messageId]
    );
  }
}

/**
 * 执行一轮用户消息的工具循环。
 * 注意：toolCalls 里的 callId 是数据库审计 ID；provider 的 tool_call_id 只用于回传模型。
 */
export async function runChatToolLoop(
  options: RunChatToolLoopOptions
): Promise<ChatToolLoopResult> {
  const {
    db,
    masterKey,
    role,
    scope = 'dm',
    conversationId,
    target,
    signal,
    onDelta,
    onToolEvent,
    usageContext,
  } = options;
  if (options.toolsDisabled) {
    const res = await streamLlmReply({ target, messages: options.messages, signal, dbContext: db, usageContext, onDelta });
    return { text: res.text, aborted: res.aborted, toolCalls: [] };
  }
  const catalog = await buildChatToolCatalog(db, role, scope);
  const messages: LlmMessage[] = [...options.messages];
  const sessions = new Map<string, McpHttpSession>();
  const toolCalls: ChatToolCallInfo[] = [];
  let text = '';
  let executedCalls = 0;
  let toolWindowStart: number | null = null;
  let activeTools: LlmToolDefinition[] | undefined =
    catalog.definitions.length > 0 ? catalog.definitions : undefined;

  const runModel = async (tools?: LlmToolDefinition[]) =>
    streamLlmReply({
      target,
      messages,
      signal,
      dbContext: db,
      usageContext,
      tools,
      toolChoice: tools?.length ? 'auto' : undefined,
      onDelta,
    });

  for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
    let res: StreamLlmResult;
    try {
      res = await runModel(activeTools);
    } catch (error) {
      if (
        activeTools &&
        isToolProtocolUnsupported(error) &&
        !messages.some(
          (message) =>
            message.role === 'assistant' && Boolean(message.toolCalls?.length)
        )
      ) {
        // 模型不支持 tool 协议：本轮降级为普通文本，避免整轮聊天失败
        activeTools = undefined;
        res = await runModel(undefined);
      } else {
        throw error;
      }
    }
    text += res.text;
    if (res.aborted) {
      return { text, aborted: true, toolCalls };
    }
    const requested = res.toolCalls ?? [];
    if (requested.length === 0) {
      return { text, aborted: false, toolCalls };
    }

    messages.push({
      role: 'assistant',
      content: res.text,
      toolCalls: requested,
    });

    for (const call of requested) {
      const entry = catalog.byName.get(call.name);
      const startedAt = Date.now();
      const callId = await insertRunningToolCall(db, {
        conversationId,
        serverId: entry?.serverId ?? null,
        serverName: entry?.serverName ?? '未授权工具',
        toolName: entry?.toolName ?? call.name,
        argsJson: call.argumentsJson,
      });
      const info: ChatToolCallInfo = {
        callId,
        serverName: entry?.serverName ?? '未授权工具',
        toolName: entry?.toolName ?? call.name,
        status: 'running',
        startedAt: new Date(startedAt).toISOString(),
      };
      toolCalls.push(info);
      onToolEvent?.({ type: 'chat.tool_call', payload: { ...info } });

      let status: ChatToolCallStatus = 'error';
      let resultText = '';
      let errorCode: string | undefined;

      if (!entry) {
        status = 'denied';
        errorCode = 'MCP_TOOL_NOT_ALLOWED';
        resultText = '该工具不在当前用户可用的只读工具目录中，未执行。';
      } else if (executedCalls >= MAX_TOOL_CALLS) {
        status = 'denied';
        errorCode = 'TOOL_LOOP_LIMIT';
        resultText = '本轮工具调用次数已达上限，未执行。';
      } else {
        const args = safeParseArguments(call.argumentsJson);
        if (!args) {
          status = 'denied';
          errorCode = 'MCP_INVALID_ARGUMENTS';
          resultText = '工具参数不是合法的 JSON 对象，未执行。';
        } else {
          executedCalls += 1;
          if (toolWindowStart === null) toolWindowStart = Date.now();
          const remaining =
            TOOL_TOTAL_TIMEOUT_MS - (Date.now() - toolWindowStart);
          if (remaining <= 0) {
            status = 'timeout';
            errorCode = 'TOOL_TOTAL_TIMEOUT';
            resultText = '本轮工具执行已超过 60 秒，未执行。';
          } else {
            const deadline = new AbortController();
            const timer = setTimeout(() => deadline.abort(), remaining);
            const callSignal = combineAbortSignals([signal, deadline.signal]);
            let mcpToken: string | undefined;
            try {
              const config = await getChatMcpServerExecutionConfig(
                db,
                entry.serverId,
                masterKey
              );
              if (!config) throw new Error('MCP 服务器配置已删除');
              mcpToken = config.token ?? undefined;
              await assertMcpUrlAllowed(
                config.url,
                config.allowPrivateNetwork
              );
              let session = sessions.get(entry.serverId);
              if (!session) {
                session = await openMcpHttpSession(
                  config.url,
                  config.token ?? undefined,
                  callSignal,
                  config.allowPrivateNetwork
                );
                sessions.set(entry.serverId, session);
              }
              const raw = await callMcpTool(
                session,
                entry.toolName,
                args,
                callSignal
              );
              resultText = mcpResultToText(raw);
              const toolIsError =
                Boolean(raw) &&
                typeof raw === 'object' &&
                (raw as { isError?: unknown }).isError === true;
              if (toolIsError) {
                // S-B02：MCP 工具层 isError 必须按失败落库与展示
                status = 'error';
                errorCode = 'MCP_TOOL_ERROR';
                resultText = '工具返回业务失败，未获取到有效结果。';
                console.warn('[chat.mcp] tool business error', {
                  serverId: entry.serverId,
                  toolName: entry.toolName,
                  errorCode: 'MCP_TOOL_ERROR',
                  message: 'upstream tool reported isError',
                });
              } else {
                status = 'ok';
              }
            } catch (error) {
              sessions.delete(entry.serverId);
              status = signal?.aborted
                ? 'cancelled'
                : isTimeoutError(error)
                  ? 'timeout'
                  : 'error';
              errorCode =
                status === 'cancelled'
                  ? 'CANCELLED'
                  : status === 'timeout'
                    ? deadline.signal.aborted
                      ? 'TOOL_TOTAL_TIMEOUT'
                      : 'MCP_TIMEOUT'
                    : 'MCP_TOOL_ERROR';
              resultText = `工具调用失败：${mcpPublicError(
                error,
                status === 'timeout'
              )}`;
              console.warn('[chat.mcp] tool call failed', {
                serverId: entry.serverId,
                toolName: entry.toolName,
                errorCode,
                diagnosis: scrubRuntimeSecrets(errorText(error), [
                  mcpToken,
                ]).slice(0, 300),
              });
            } finally {
              clearTimeout(timer);
            }
          }
        }
      }

      const resultForModel = resultText.slice(0, RESULT_MAX_CHARS);
      const durationMs = Date.now() - startedAt;
      await finishToolCall(db, callId, {
        status,
        resultText: resultForModel,
        errorCode,
        durationMs,
      });
      info.status = status;
      info.durationMs = durationMs;
      info.resultPreview = redactSensitiveText(resultForModel).slice(
        0,
        PREVIEW_MAX_CHARS
      );
      info.errorCode = errorCode;
      onToolEvent?.({ type: 'chat.tool_result', payload: { ...info } });

      messages.push({
        role: 'tool',
        content: resultForModel || '（工具没有返回文本内容）',
        toolCallId: call.id,
        name: call.name,
      });
      if (status === 'cancelled' || signal?.aborted) {
        return { text, aborted: true, toolCalls };
      }
    }
  }

  // 轮次用完：不再给工具，让模型基于已有结果收尾
  const finalRes = await runModel(undefined);
  text += finalRes.text;
  return { text, aborted: finalRes.aborted, toolCalls };
}
