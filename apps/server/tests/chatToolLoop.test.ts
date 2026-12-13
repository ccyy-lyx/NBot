import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import type { ResolvedModelTarget } from '../src/services/llmClient.js';
import {
  attachChatToolCallsToMessage,
  buildChatToolCatalog,
  runChatToolLoop,
  scrubRuntimeSecrets,
} from '../src/services/chatToolLoop.js';
import {
  callMcpTool,
  openMcpHttpSession,
} from '../src/services/mcpClient.js';
import { streamLlmReply } from '../src/services/llmClient.js';

vi.mock('../src/services/llmClient.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../src/services/llmClient.js')>();
  return { ...actual, streamLlmReply: vi.fn() };
});

vi.mock('../src/services/mcpClient.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../src/services/mcpClient.js')>();
  return {
    ...actual,
    openMcpHttpSession: vi.fn(),
    callMcpTool: vi.fn(),
  };
});

const target: ResolvedModelTarget = {
  providerId: 'provider-openai',
  providerName: 'OpenAI 兼容',
  kind: 'openai_compat',
  baseUrl: 'https://llm.example.com',
  apiKey: 'test-key',
  modelName: 'test-model',
};

const streamMock = vi.mocked(streamLlmReply);
const openSessionMock = vi.mocked(openMcpHttpSession);
const callToolMock = vi.mocked(callMcpTool);

async function createBase(options: {
  withTool: boolean;
  withSharedTool?: boolean;
}) {
  const bundle = await createApp({
    databaseUrl: 'pglite://memory',
    logger: false,
    masterKey: 'nbot-b14-tool-master-key-32bytes!',
    jwtSecret: 'nbot-b14-tool-jwt-secret-32bytes!!',
    workerToken: 'nbot-b14-tool-worker-token-2026!',
  });
  const owner = await bundle.dbContext.query<{ id: string }>(
    `INSERT INTO users (username, display_name, role)
     VALUES ('owner_b14_tool', '主人', 'owner') RETURNING id`
  );
  const ownerId = owner[0]!.id;
  const conversation = await bundle.dbContext.query<{ id: string }>(
    `INSERT INTO conversations (kind, title, created_by)
     VALUES ('dm', '工具测试', $1) RETURNING id`,
    [ownerId]
  );
  if (options.withTool) {
    await bundle.dbContext.query(
      `INSERT INTO chat_mcp_servers
         (name, url, enabled, owner_only, tools_json, allowed_tools, created_by)
       VALUES ('天气服务', 'https://8.8.8.8/mcp', TRUE, TRUE, $1::jsonb, '[]'::jsonb, $2)`,
      [
        JSON.stringify([
          {
            name: 'get_weather',
            description: '查天气',
            inputSchema: { type: 'object' },
            readOnly: true,
          },
          {
            name: 'write_weather',
            description: '写天气',
            inputSchema: { type: 'object' },
            readOnly: false,
          },
        ]),
        ownerId,
      ]
    );
  }
  if (options.withSharedTool) {
    await bundle.dbContext.query(
      `INSERT INTO chat_mcp_servers
         (name, url, enabled, owner_only, tools_json, allowed_tools, created_by)
       VALUES ('共享天气', 'https://8.8.4.4/mcp', TRUE, FALSE, $1::jsonb, '[]'::jsonb, $2)`,
      [
        JSON.stringify([
          {
            name: 'get_shared_weather',
            description: '共享查天气',
            inputSchema: { type: 'object' },
            readOnly: true,
          },
        ]),
        ownerId,
      ]
    );
  }
  return { bundle, ownerId, conversationId: conversation[0]!.id };
}

beforeEach(() => {
  streamMock.mockReset();
  openSessionMock.mockReset();
  callToolMock.mockReset();
  openSessionMock.mockResolvedValue({
    url: 'https://8.8.8.8/mcp',
    sessionId: null,
    headers: {},
    nextId: 1,
  });
  callToolMock.mockResolvedValue({
    content: [{ type: 'text', text: '上海晴，25℃' }],
  });
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('B1-4 S5 Chat 工具循环', () => {
  it('工具目录只暴露只读工具并生成稳定别名', async () => {
    const { bundle } = await createBase({ withTool: true });
    try {
      const catalog = await buildChatToolCatalog(bundle.dbContext, 'owner');
      expect(catalog.definitions).toHaveLength(1);
      expect(catalog.definitions[0]?.name).toBe('mcp_1');
      expect(catalog.byName.get('mcp_1')?.toolName).toBe('get_weather');
    } finally {
      await bundle.app.close();
    }
  });

  it('家人单聊只看到共享工具，群聊始终排除主人专属工具', async () => {
    const { bundle } = await createBase({
      withTool: true,
      withSharedTool: true,
    });
    try {
      const ownerDm = await buildChatToolCatalog(
        bundle.dbContext,
        'owner',
        'dm'
      );
      expect(
        ownerDm.definitions
          .map((definition) => ownerDm.byName.get(definition.name)?.toolName)
          .sort()
      ).toEqual(['get_shared_weather', 'get_weather']);

      const familyDm = await buildChatToolCatalog(
        bundle.dbContext,
        'family',
        'dm'
      );
      expect(familyDm.definitions).toHaveLength(1);
      expect(familyDm.byName.get('mcp_1')?.toolName).toBe(
        'get_shared_weather'
      );

      const group = await buildChatToolCatalog(
        bundle.dbContext,
        'owner',
        'group'
      );
      expect(group.definitions).toHaveLength(1);
      expect(group.byName.get('mcp_1')?.toolName).toBe('get_shared_weather');
    } finally {
      await bundle.app.close();
    }
  });

  it('家人可使用共享只读工具，但不能使用主人专属工具', async () => {
    const { bundle, conversationId } = await createBase({
      withTool: true,
      withSharedTool: true,
    });
    try {
      streamMock
        .mockResolvedValueOnce({
          text: '',
          aborted: false,
          usage: null,
          toolCalls: [
            { id: 'call_s', name: 'mcp_1', argumentsJson: '{}' },
          ],
        })
        .mockResolvedValueOnce({
          text: '共享工具结果。',
          aborted: false,
          usage: null,
          toolCalls: [],
        });
      const shared = await runChatToolLoop({
        db: bundle.dbContext,
        role: 'family',
        conversationId,
        target,
        messages: [{ role: 'user', content: '查共享天气' }],
        usageContext: { conversationId, purpose: 'chat' },
      });
      expect(shared.toolCalls[0]).toMatchObject({
        serverName: '共享天气',
        status: 'ok',
      });

      streamMock.mockReset();
      streamMock
        .mockResolvedValueOnce({
          text: '',
          aborted: false,
          usage: null,
          toolCalls: [
            { id: 'call_o', name: 'mcp_2', argumentsJson: '{}' },
          ],
        })
        .mockResolvedValueOnce({
          text: '没有这个工具。',
          aborted: false,
          usage: null,
          toolCalls: [],
        });
      const denied = await runChatToolLoop({
        db: bundle.dbContext,
        role: 'family',
        conversationId,
        target,
        messages: [{ role: 'user', content: '查主人天气' }],
        usageContext: { conversationId, purpose: 'chat' },
      });
      expect(denied.toolCalls[0]?.status).toBe('denied');
      expect(denied.toolCalls[0]?.errorCode).toBe('MCP_TOOL_NOT_ALLOWED');
    } finally {
      await bundle.app.close();
    }
  });

  it('群聊只执行共享工具，主人专属别名被拒绝', async () => {
    const { bundle, conversationId } = await createBase({
      withTool: true,
      withSharedTool: true,
    });
    try {
      streamMock
        .mockResolvedValueOnce({
          text: '',
          aborted: false,
          usage: null,
          toolCalls: [
            { id: 'call_g', name: 'mcp_2', argumentsJson: '{}' },
          ],
        })
        .mockResolvedValueOnce({
          text: '群聊没有这个工具。',
          aborted: false,
          usage: null,
          toolCalls: [],
        });
      const result = await runChatToolLoop({
        db: bundle.dbContext,
        role: 'owner',
        scope: 'group',
        conversationId,
        target,
        messages: [{ role: 'user', content: '群里查主人工具' }],
        usageContext: { conversationId, purpose: 'group_bot' },
      });
      expect(result.toolCalls[0]?.status).toBe('denied');
      expect(result.toolCalls[0]?.errorCode).toBe('MCP_TOOL_NOT_ALLOWED');
      expect(callToolMock).not.toHaveBeenCalled();
    } finally {
      await bundle.app.close();
    }
  });

  it('调用工具、落库审计、回填消息并广播事件', async () => {
    const { bundle, conversationId } = await createBase({ withTool: true });
    try {
      streamMock
        .mockResolvedValueOnce({
          text: '我查一下。',
          aborted: false,
          usage: null,
          toolCalls: [
            {
              id: 'call_1',
              name: 'mcp_1',
              argumentsJson: '{"city":"上海"}',
            },
          ],
        })
        .mockResolvedValueOnce({
          text: '上海晴，25℃。',
          aborted: false,
          usage: null,
          toolCalls: [],
        });
      const events: Array<{ type: string; status: string }> = [];
      const result = await runChatToolLoop({
        db: bundle.dbContext,
        masterKey: 'nbot-b14-tool-master-key-32bytes!',
        role: 'owner',
        conversationId,
        target,
        messages: [{ role: 'user', content: '上海天气' }],
        usageContext: { conversationId, purpose: 'chat' },
        onToolEvent: (event) => {
          events.push({ type: event.type, status: event.payload.status });
        },
      });

      expect(result.text).toBe('我查一下。上海晴，25℃。');
      expect(result.toolCalls).toHaveLength(1);
      expect(result.toolCalls[0]).toMatchObject({
        serverName: '天气服务',
        toolName: 'get_weather',
        status: 'ok',
      });
      expect(result.toolCalls[0]?.resultPreview).toContain('上海晴');
      expect(events).toEqual([
        { type: 'chat.tool_call', status: 'running' },
        { type: 'chat.tool_result', status: 'ok' },
      ]);
      expect(openSessionMock).toHaveBeenCalledTimes(1);
      expect(callToolMock).toHaveBeenCalledWith(
        expect.anything(),
        'get_weather',
        { city: '上海' },
        expect.any(AbortSignal)
      );

      const rows = await bundle.dbContext.query<{
        status: string;
        server_name: string;
        tool_name: string;
        result_preview: string;
        message_id: string | null;
      }>(
        `SELECT status, server_name, tool_name, result_preview, message_id
         FROM chat_tool_calls WHERE conversation_id = $1`,
        [conversationId]
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        status: 'ok',
        server_name: '天气服务',
        tool_name: 'get_weather',
      });
      expect(rows[0]!.result_preview).toContain('上海晴');
      expect(rows[0]!.message_id).toBeNull();

      const message = await bundle.dbContext.query<{ id: string }>(
        `INSERT INTO chat_messages (conversation_id, sender_type, content)
         VALUES ($1, 'bot', '上海晴') RETURNING id`,
        [conversationId]
      );
      await attachChatToolCallsToMessage(
        bundle.dbContext,
        result.toolCalls.map((call) => call.callId),
        message[0]!.id
      );
      const linked = await bundle.dbContext.query<{ message_id: string }>(
        `SELECT message_id FROM chat_tool_calls WHERE id = $1`,
        [result.toolCalls[0]!.callId]
      );
      expect(linked[0]!.message_id).toBe(message[0]!.id);
    } finally {
      await bundle.app.close();
    }
  });

  it('模型请求未授权工具时拒绝且不发起 MCP 调用', async () => {
    const { bundle, conversationId } = await createBase({ withTool: true });
    try {
      streamMock
        .mockResolvedValueOnce({
          text: '',
          aborted: false,
          usage: null,
          toolCalls: [
            { id: 'call_x', name: 'mcp_999', argumentsJson: '{}' },
          ],
        })
        .mockResolvedValueOnce({
          text: '没有可用工具。',
          aborted: false,
          usage: null,
          toolCalls: [],
        });
      const result = await runChatToolLoop({
        db: bundle.dbContext,
        role: 'owner',
        conversationId,
        target,
        messages: [{ role: 'user', content: '调用不存在的工具' }],
        usageContext: { conversationId, purpose: 'chat' },
      });
      expect(result.toolCalls[0]?.status).toBe('denied');
      expect(result.toolCalls[0]?.errorCode).toBe('MCP_TOOL_NOT_ALLOWED');
      expect(callToolMock).not.toHaveBeenCalled();
      expect(result.text).toBe('没有可用工具。');
    } finally {
      await bundle.app.close();
    }
  });

  it('工具超时返回明确状态并继续收尾', async () => {
    const { bundle, conversationId } = await createBase({ withTool: true });
    try {
      callToolMock.mockRejectedValueOnce(
        Object.assign(new Error('timed out'), { name: 'TimeoutError' })
      );
      streamMock
        .mockResolvedValueOnce({
          text: '',
          aborted: false,
          usage: null,
          toolCalls: [
            { id: 'call_t', name: 'mcp_1', argumentsJson: '{}' },
          ],
        })
        .mockResolvedValueOnce({
          text: '工具超时了。',
          aborted: false,
          usage: null,
          toolCalls: [],
        });
      const result = await runChatToolLoop({
        db: bundle.dbContext,
        role: 'owner',
        conversationId,
        target,
        messages: [{ role: 'user', content: '查天气' }],
        usageContext: { conversationId, purpose: 'chat' },
      });
      expect(result.toolCalls[0]?.status).toBe('timeout');
      expect(result.toolCalls[0]?.errorCode).toBe('MCP_TIMEOUT');
      expect(result.text).toBe('工具超时了。');
    } finally {
      await bundle.app.close();
    }
  });

  it('上游不支持 tool 协议时降级为普通文本', async () => {
    const { bundle, conversationId } = await createBase({ withTool: true });
    try {
      streamMock
        .mockRejectedValueOnce(
          new Error('LLM upstream HTTP 400: tool_choice is not supported')
        )
        .mockResolvedValueOnce({
          text: '这个问题我直接回答。',
          aborted: false,
          usage: null,
          toolCalls: [],
        });
      const result = await runChatToolLoop({
        db: bundle.dbContext,
        role: 'owner',
        conversationId,
        target,
        messages: [{ role: 'user', content: '你好' }],
        usageContext: { conversationId, purpose: 'chat' },
      });
      expect(result.text).toBe('这个问题我直接回答。');
      expect(result.toolCalls).toEqual([]);
      expect(streamMock).toHaveBeenCalledTimes(2);
      const secondBody = streamMock.mock.calls[1]?.[0];
      expect(secondBody?.tools).toBeUndefined();
    } finally {
      await bundle.app.close();
    }
  });

  it('达到轮次上限后强制收尾，不再执行第 4 轮', async () => {
    const { bundle, conversationId } = await createBase({ withTool: true });
    try {
      for (let i = 0; i < 3; i += 1) {
        streamMock.mockResolvedValueOnce({
          text: '',
          aborted: false,
          usage: null,
          toolCalls: [
            { id: `call_${i}`, name: 'mcp_1', argumentsJson: '{}' },
          ],
        });
      }
      streamMock.mockResolvedValueOnce({
        text: '按已有信息收尾。',
        aborted: false,
        usage: null,
        toolCalls: [],
      });
      const result = await runChatToolLoop({
        db: bundle.dbContext,
        role: 'owner',
        conversationId,
        target,
        messages: [{ role: 'user', content: '连续查' }],
        usageContext: { conversationId, purpose: 'chat' },
      });
      expect(result.toolCalls).toHaveLength(3);
      expect(result.text).toBe('按已有信息收尾。');
      expect(streamMock).toHaveBeenCalledTimes(4);
    } finally {
      await bundle.app.close();
    }
  });

  it('R3 日志脱敏会精确擦除当前 MCP 令牌与短 sk-/ghp_', () => {
    const scrubbed = scrubRuntimeSecrets(
      'upstream 500 secret sk-live-x ghp_abcd Bearer abc opaque-token-777',
      ['opaque-token-777']
    );
    expect(scrubbed).not.toContain('sk-live-x');
    expect(scrubbed).not.toContain('ghp_abcd');
    expect(scrubbed).not.toContain('Bearer abc');
    expect(scrubbed).not.toContain('opaque-token-777');
    expect(scrubbed).toContain('[REDACTED]');
  });

  it('R3 MCP 工具层 isError 按失败落库，界面只显示受控中文', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { bundle, conversationId } = await createBase({ withTool: true });
    try {
      streamMock
        .mockResolvedValueOnce({
          text: '',
          aborted: false,
          usage: null,
          toolCalls: [
            { id: 'call_e', name: 'mcp_1', argumentsJson: '{}' },
          ],
        })
        .mockResolvedValueOnce({
          text: '工具未成功。',
          aborted: false,
          usage: null,
          toolCalls: [],
        });
      callToolMock.mockResolvedValueOnce({
        isError: true,
        content: [{ type: 'text', text: 'upstream 500 secret sk-live-x' }],
      });      const result = await runChatToolLoop({
        db: bundle.dbContext,
        role: 'owner',
        conversationId,
        target,
        messages: [{ role: 'user', content: '查天气' }],
        usageContext: { conversationId, purpose: 'chat' },
      });
      expect(result.toolCalls[0]).toMatchObject({
        status: 'error',
        errorCode: 'MCP_TOOL_ERROR',
      });
      expect(result.toolCalls[0]?.resultPreview).toContain('业务失败');
      expect(result.toolCalls[0]?.resultPreview).not.toContain('upstream');
      expect(result.toolCalls[0]?.resultPreview).not.toContain('500');
      expect(result.toolCalls[0]?.resultPreview).not.toContain('sk-live');
      expect(JSON.stringify(warnSpy.mock.calls)).not.toContain('sk-live-x');
      expect(JSON.stringify(warnSpy.mock.calls)).not.toContain('upstream 500');
      warnSpy.mockRestore();
    } finally {
      await bundle.app.close();
    }
  });
});
