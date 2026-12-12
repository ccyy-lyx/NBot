/**
 * B1-4：MCP Streamable HTTP 客户端（apps/server）
 * 仅做 JSON-RPC 2.0 over HTTP：initialize → tools/list → tools/call。
 * 本地 stdio 与模型驱动的多轮工具循环仍在后续切片。
 */
import type { ChatMcpToolDto } from '@nbot/shared';

const PROTOCOL_VERSION = '2025-03-26';
const TIMEOUT_MS = 15_000;
const MAX_BYTES = 1_000_000;

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: number | string | null;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

export interface McpHttpSession {
  url: string;
  sessionId: string | null;
  headers: Record<string, string>;
  nextId: number;
}

function buildHeaders(token?: string): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
}

function parseSse(text: string, id: number): JsonRpcResponse | null {
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;
    try {
      const parsed = JSON.parse(payload) as JsonRpcResponse;
      if (parsed.id === id || parsed.id === undefined) return parsed;
    } catch {
      // 忽略非 JSON 心跳
    }
  }
  return null;
}

/** 组合单次请求的 15 秒超时与调用方中止信号 */
function withMcpTimeout(signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  if (!signal) return timeout;
  if (signal.aborted || timeout.aborted) {
    const controller = new AbortController();
    controller.abort();
    return controller.signal;
  }
  const controller = new AbortController();
  const abort = () => controller.abort();
  timeout.addEventListener('abort', abort, { once: true });
  signal.addEventListener('abort', abort, { once: true });
  return controller.signal;
}

async function postJsonRpc(
  session: McpHttpSession,
  body: Record<string, unknown>,
  signal?: AbortSignal
): Promise<JsonRpcResponse> {
  const res = await fetch(session.url, {
    method: 'POST',
    headers: {
      ...session.headers,
      ...(session.sessionId
        ? { 'Mcp-Session-Id': session.sessionId }
        : {}),
    },
    body: JSON.stringify(body),
    redirect: 'error',
    signal: withMcpTimeout(signal),
  });
  if (!res.ok) {
    throw new Error(`MCP HTTP ${res.status}`);
  }
  const sessionId = res.headers.get('mcp-session-id');
  if (sessionId) session.sessionId = sessionId;
  const contentType = res.headers.get('content-type') ?? '';
  const text = await res.text();
  if (text.length > MAX_BYTES) throw new Error('MCP 响应过大');
  if (!text.trim()) {
    // 通知类请求允许空响应
    return {};
  }
  if (contentType.includes('text/event-stream')) {
    const parsed = parseSse(text, Number(body.id ?? 0));
    if (!parsed) throw new Error('MCP SSE 响应中没有 JSON-RPC 结果');
    return parsed;
  }
  return JSON.parse(text) as JsonRpcResponse;
}

function assertResult(response: JsonRpcResponse): unknown {
  if (response.error) {
    throw new Error(
      `MCP 错误 ${response.error.code ?? ''}: ${
        response.error.message ?? '未知错误'
      }`
    );
  }
  return response.result;
}

export async function openMcpHttpSession(
  url: string,
  token?: string,
  signal?: AbortSignal
): Promise<McpHttpSession> {
  const parsed = new URL(url);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('MCP 地址必须是 http(s)');
  }
  const session: McpHttpSession = {
    url: parsed.toString(),
    sessionId: null,
    headers: buildHeaders(token),
    nextId: 1,
  };
  const id = session.nextId++;
  const response = await postJsonRpc(session, {
    jsonrpc: '2.0',
    id,
    method: 'initialize',
    params: {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'NBot', version: '1.0.0' },
    },
  }, signal);
  assertResult(response);
  // initialized 通知不要求响应；失败不阻塞 tools/list
  await postJsonRpc(session, {
    jsonrpc: '2.0',
    method: 'notifications/initialized',
  }, signal).catch(() => undefined);
  return session;
}

export async function listMcpTools(
  session: McpHttpSession,
  signal?: AbortSignal
): Promise<ChatMcpToolDto[]> {
  const id = session.nextId++;
  const response = await postJsonRpc(session, {
    jsonrpc: '2.0',
    id,
    method: 'tools/list',
    params: {},
  }, signal);
  const result = assertResult(response) as {
    tools?: Array<{
      name?: unknown;
      description?: unknown;
      inputSchema?: unknown;
      annotations?: { readOnlyHint?: unknown } | null;
    }>;
  };
  return (result.tools ?? [])
    .filter((tool) => typeof tool.name === 'string')
    .map((tool) => ({
      name: tool.name as string,
      description:
        typeof tool.description === 'string' ? tool.description : '',
      inputSchema:
        tool.inputSchema && typeof tool.inputSchema === 'object'
          ? (tool.inputSchema as Record<string, unknown>)
          : {},
      readOnly: tool.annotations?.readOnlyHint === true,
    }));
}

export async function callMcpTool(
  session: McpHttpSession,
  tool: string,
  args: Record<string, unknown>,
  signal?: AbortSignal
): Promise<unknown> {
  const id = session.nextId++;
  const response = await postJsonRpc(session, {
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name: tool, arguments: args },
  }, signal);
  return assertResult(response);
}
