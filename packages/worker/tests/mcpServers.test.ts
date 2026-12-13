import { describe, expect, it } from 'vitest';
import { resolveMcpServerUrls } from '../src/runtime/mcpServers.js';

describe('B2-1 Worker MCP 配置', () => {
  it('把相对 URL 补成 Hub HTTP 地址，保留 token 头', () => {
    const resolved = resolveMcpServerUrls(
      [
        {
          name: 'nbot-code',
          type: 'http',
          transport: 'http',
          url: '/api/v1/code/mcp',
          headers: { Authorization: 'Bearer token-1' },
        },
      ],
      'wss://hub.example.com/ws/worker'
    ) as Array<Record<string, unknown>>;
    expect(resolved[0]).toMatchObject({
      name: 'nbot-code',
      url: 'https://hub.example.com/api/v1/code/mcp',
      headers: { Authorization: 'Bearer token-1' },
    });
  });

  it('绝对 URL 与非数组输入保持不变/返回空数组', () => {
    const absolute = [
      { name: 'other', url: 'http://127.0.0.1:3000/mcp' },
    ];
    expect(
      resolveMcpServerUrls(absolute, 'ws://127.0.0.1:3000/ws/worker')
    ).toEqual(absolute);
    expect(resolveMcpServerUrls(null, 'ws://x/ws/worker')).toEqual([]);
  });
});
