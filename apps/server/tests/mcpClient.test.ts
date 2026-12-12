import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  callMcpTool,
  listMcpTools,
  openMcpHttpSession,
} from '../src/services/mcpClient.js';

function jsonResponse(body: unknown, sessionId?: string): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: {
      'Content-Type': 'application/json',
      ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
    },
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('B1-4 MCP Streamable HTTP 客户端', () => {
  it('initialize → tools/list → tools/call，并带上会话与 token', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        jsonResponse(
          { jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-03-26' } },
          'session-1'
        )
      )
      .mockResolvedValueOnce(new Response(null, { status: 202 }))
      .mockResolvedValueOnce(
        jsonResponse({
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
        })
      )
      .mockResolvedValueOnce(
        jsonResponse({
          jsonrpc: '2.0',
          id: 3,
          result: { content: [{ type: 'text', text: '晴' }] },
        })
      );

    const session = await openMcpHttpSession(
      'https://mcp.example.com/mcp',
      'secret-token'
    );
    const tools = await listMcpTools(session);
    expect(tools).toEqual([
      {
        name: 'get_weather',
        description: '查天气',
        inputSchema: { type: 'object' },
      },
    ]);

    const result = await callMcpTool(session, 'get_weather', {
      city: '上海',
    });
    expect(result).toEqual({ content: [{ type: 'text', text: '晴' }] });

    const initCall = fetchMock.mock.calls[0]!;
    expect(initCall[0]).toBe('https://mcp.example.com/mcp');
    const initInit = initCall[1] as RequestInit;
    expect((initInit.headers as Record<string, string>).Authorization).toBe(
      'Bearer secret-token'
    );
    const toolsCall = fetchMock.mock.calls[2]!;
    expect(
      (toolsCall[1] as RequestInit).headers as Record<string, string>
    ).toMatchObject({ 'Mcp-Session-Id': 'session-1' });
  });

  it('解析 SSE 形式的 JSON-RPC 结果', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(
          'event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{}}\n\n',
          { headers: { 'Content-Type': 'text/event-stream' } }
        )
      )
      .mockResolvedValueOnce(new Response(null, { status: 202 }))
      .mockResolvedValueOnce(
        new Response(
          'data: {"jsonrpc":"2.0","id":2,"result":{"tools":[]}}\n\n',
          { headers: { 'Content-Type': 'text/event-stream' } }
        )
      );
    const session = await openMcpHttpSession('https://mcp.example.com/mcp');
    expect(await listMcpTools(session)).toEqual([]);
  });

  it('拒绝非 http(s) 地址', async () => {
    await expect(openMcpHttpSession('file:///etc/passwd')).rejects.toThrow(
      /http/
    );
  });
});
