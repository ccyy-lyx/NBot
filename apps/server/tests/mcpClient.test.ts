import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  callMcpTool,
  listMcpTools,
  openMcpHttpSession,
} from '../src/services/mcpClient.js';
import type { OutboundResponse } from '../src/services/outboundGuard.js';

function jsonOutbound(
  body: unknown,
  sessionId?: string
): OutboundResponse {
  return {
    status: 200,
    headers: {
      'content-type': 'application/json',
      ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
    },
    body: Buffer.from(JSON.stringify(body), 'utf8'),
    finalUrl: 'https://mcp.example.com/mcp',
  };
}

function sequenceOutbound(responses: OutboundResponse[]) {
  let index = 0;
  return vi.fn(async (_url: string, _options: unknown) => {
    const response = responses[index];
    index += 1;
    if (!response) throw new Error('no more outbound responses');
    return response;
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('B1-4 MCP Streamable HTTP 客户端', () => {
  it('initialize → tools/list → tools/call，并带上会话与 token', async () => {
    const requestImpl = sequenceOutbound([
      jsonOutbound(
        { jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-03-26' } },
        'session-1'
      ),
      { ...jsonOutbound({}), status: 202 },
      jsonOutbound({
        jsonrpc: '2.0',
        id: 2,
        result: {
          tools: [
            {
              name: 'get_weather',
              description: '查天气',
              inputSchema: { type: 'object' },
            },
          ],
        },
      }),
      jsonOutbound({
        jsonrpc: '2.0',
        id: 3,
        result: { content: [{ type: 'text', text: '晴' }] },
      }),
    ]);

    const session = await openMcpHttpSession(
      'https://mcp.example.com/mcp',
      'secret-token',
      undefined,
      false,
      requestImpl
    );
    const tools = await listMcpTools(session);
    expect(tools).toEqual([
      {
        name: 'get_weather',
        description: '查天气',
        inputSchema: { type: 'object' },
        readOnly: false,
      },
    ]);

    const result = await callMcpTool(session, 'get_weather', {
      city: '上海',
    });
    expect(result).toEqual({ content: [{ type: 'text', text: '晴' }] });

    const initCall = requestImpl.mock.calls[0]!;
    expect(initCall[0]).toBe('https://mcp.example.com/mcp');
    expect(
      (initCall[1] as { headers: Record<string, string> }).headers.Authorization
    ).toBe('Bearer secret-token');
    const toolsCall = requestImpl.mock.calls[2]!;
    expect(
      (toolsCall[1] as { headers: Record<string, string> }).headers
    ).toMatchObject({ 'Mcp-Session-Id': 'session-1' });  });

  it('解析 SSE 形式的 JSON-RPC 结果', async () => {
    const sse = (payload: string): OutboundResponse => ({
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
      body: Buffer.from(payload, 'utf8'),
      finalUrl: 'https://mcp.example.com/mcp',
    });
    const requestImpl = sequenceOutbound([
      sse('event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{}}\n\n'),
      { ...sse(''), status: 202 },
      sse('data: {"jsonrpc":"2.0","id":2,"result":{"tools":[]}}\n\n'),
    ]);
    const session = await openMcpHttpSession(
      'https://mcp.example.com/mcp',
      undefined,
      undefined,
      false,
      requestImpl
    );
    expect(await listMcpTools(session)).toEqual([]);
  });

  it('解析 MCP annotations.readOnlyHint', async () => {
    const requestImpl = sequenceOutbound([
      jsonOutbound({ jsonrpc: '2.0', id: 1, result: {} }),
      { ...jsonOutbound({}), status: 202 },
      jsonOutbound({
        jsonrpc: '2.0',
        id: 2,
        result: {
          tools: [
            {
              name: 'search_docs',
              description: '只读检索',
              inputSchema: { type: 'object' },
              annotations: { readOnlyHint: true },
            },
            {
              name: 'write_doc',
              description: '写入',
              inputSchema: { type: 'object' },
            },
          ],
        },
      }),
    ]);
    const session = await openMcpHttpSession(
      'https://mcp.example.com/mcp',
      undefined,
      undefined,
      false,
      requestImpl
    );
    const tools = await listMcpTools(session);
    expect(tools.map((tool) => [tool.name, tool.readOnly])).toEqual([
      ['search_docs', true],
      ['write_doc', false],
    ]);
  });

  it('拒绝非 http(s) 地址', async () => {
    await expect(openMcpHttpSession('file:///etc/passwd')).rejects.toThrow(
      /http/
    );
  });
});
