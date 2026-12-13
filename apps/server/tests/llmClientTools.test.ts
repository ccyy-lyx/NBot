import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  streamLlmReply,
  type ResolvedModelTarget,
} from '../src/services/llmClient.js';

const openAiTarget: ResolvedModelTarget = {
  providerId: 'provider-openai',
  providerName: 'OpenAI 兼容',
  kind: 'openai_compat',
  baseUrl: 'https://llm.example.com',
  apiKey: 'test-key',
  modelName: 'test-model',
};

const anthropicTarget: ResolvedModelTarget = {
  ...openAiTarget,
  providerId: 'provider-anthropic',
  providerName: 'Anthropic 兼容',
  kind: 'anthropic_compat',
};

function sseResponse(chunks: string[]): Response {
  return new Response(chunks.join(''), {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('B1-4 S5 LLM 工具调用协议', () => {
  it('OpenAI 兼容流式 tool_calls 按 index 聚合参数', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      sseResponse([
        'data: {"choices":[{"delta":{"content":"我来查一下。"}}]}\n\n',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"mcp_1","arguments":"{\\"city\\":"}}]}}]}\n\n',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"上海\\"}"}}]}}]}\n\n',
        'data: [DONE]\n\n',
      ])
    );

    const result = await streamLlmReply({
      target: openAiTarget,
      messages: [{ role: 'user', content: '查天气' }],
      tools: [
        {
          name: 'mcp_1',
          description: '查天气',
          parameters: { type: 'object' },
        },
      ],
    });

    expect(result.text).toBe('我来查一下。');
    expect(result.toolCalls).toEqual([
      { id: 'call_1', name: 'mcp_1', argumentsJson: '{"city":"上海"}' },
    ]);
    const body = JSON.parse(
      String((fetchMock.mock.calls[0]![1] as RequestInit).body)
    ) as {
      tools?: Array<{ function: { name: string } }>;
      tool_choice?: string;
    };
    expect(body.tools?.[0]?.function.name).toBe('mcp_1');
    expect(body.tool_choice).toBe('auto');
  });

  it('Anthropic 兼容流式 tool_use 聚合 partial_json', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      sseResponse([
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_1","name":"mcp_1"}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"city\\":\\"上海\\"}"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
        'data: [DONE]\n\n',
      ])
    );

    const result = await streamLlmReply({
      target: anthropicTarget,
      messages: [{ role: 'user', content: '查天气' }],
      tools: [
        {
          name: 'mcp_1',
          description: '查天气',
          parameters: { type: 'object' },
        },
      ],
    });

    expect(result.toolCalls).toEqual([
      { id: 'toolu_1', name: 'mcp_1', argumentsJson: '{"city":"上海"}' },
    ]);
  });

  it('Anthropic 请求带 tools/tool_choice，工具结果以 tool_result 回传', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      sseResponse([
        'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"上海晴"}}\n\n',
        'data: [DONE]\n\n',
      ])
    );
    const result = await streamLlmReply({
      target: anthropicTarget,
      messages: [
        { role: 'user', content: '查天气' },
        {
          role: 'assistant',
          content: '',
          toolCalls: [
            {
              id: 'toolu_1',
              name: 'mcp_1',
              argumentsJson: '{"city":"上海"}',
            },
          ],
        },
        {
          role: 'tool',
          content: '上海晴，25℃',
          toolCallId: 'toolu_1',
          name: 'mcp_1',
        },
      ],
      tools: [
        {
          name: 'mcp_1',
          description: '查天气',
          parameters: { type: 'object' },
        },
      ],
    });

    expect(result.text).toBe('上海晴');
    const body = JSON.parse(
      String((fetchMock.mock.calls[0]![1] as RequestInit).body)
    ) as {
      tools: Array<{ name: string; input_schema: unknown }>;
      tool_choice: { type: string };
      messages: Array<{ role: string; content: unknown }>;
    };
    expect(body.tools[0]).toMatchObject({
      name: 'mcp_1',
      input_schema: { type: 'object' },
    });
    expect(body.tool_choice).toEqual({ type: 'auto' });
    const assistant = body.messages.find(
      (message) => message.role === 'assistant'
    );
    const assistantBlocks = Array.isArray(assistant?.content)
      ? (assistant.content as Array<Record<string, unknown>>)
      : [];
    expect(
      assistantBlocks.some(
        (block) =>
          block.type === 'tool_use' &&
          block.id === 'toolu_1' &&
          block.name === 'mcp_1'
      )
    ).toBe(true);
    const allBlocks = body.messages.flatMap((message) =>
      Array.isArray(message.content)
        ? (message.content as Array<Record<string, unknown>>)
        : []
    );
    expect(
      allBlocks.some(
        (block) =>
          block.type === 'tool_result' && block.tool_use_id === 'toolu_1'
      )
    ).toBe(true);
  });

  it('非流式 Anthropic JSON 解析 tool_use', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          content: [
            {
              type: 'tool_use',
              id: 'toolu_json',
              name: 'mcp_1',
              input: { q: 'x' },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );
    const result = await streamLlmReply({
      target: anthropicTarget,
      messages: [{ role: 'user', content: '查一下' }],
      tools: [
        {
          name: 'mcp_1',
          description: '检索',
          parameters: { type: 'object' },
        },
      ],
    });
    expect(result.toolCalls).toEqual([
      {
        id: 'toolu_json',
        name: 'mcp_1',
        argumentsJson: '{"q":"x"}',
      },
    ]);
  });

  it('非流式 JSON 也解析 tool_calls', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: '',
                tool_calls: [
                  {
                    id: 'call_json',
                    function: {
                      name: 'mcp_1',
                      arguments: '{"q":"x"}',
                    },
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );
    const result = await streamLlmReply({
      target: openAiTarget,
      messages: [{ role: 'user', content: '查一下' }],
      tools: [
        {
          name: 'mcp_1',
          description: '检索',
          parameters: { type: 'object' },
        },
      ],
    });
    expect(result.toolCalls).toEqual([
      { id: 'call_json', name: 'mcp_1', argumentsJson: '{"q":"x"}' },
    ]);
  });
});
